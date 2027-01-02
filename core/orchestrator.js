// core/orchestrator.js — 可选双模型编排（Plan-Execute）核心状态机、配置存储与宿主运行时挂载
// 100% 自研实现，不强依赖任何 @deepseek-ai/* 运行时包；所有宿主能力均经可选 ctx.inject 接入。

import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { withFileLock, readJsonSafe, writeBatchAtomic } from './store.js'

export const EXIT_PLAN_TOOL = 'dmp_exit_plan_mode'
export const ENTER_PLAN_TOOL = 'dmp_enter_plan_mode'
const PROMPT_SECTION_NAME = 'dsh-model-providers:orchestrator'
const NOTICE_SOURCE_KIND = 'dsh-model-orchestrator'
const EXIT_ORCHESTRATOR_NOTICE =
  '[orchestrator disabled] Dual-Model Orchestrator and read-only Plan Mode are now OFF for this session. ' +
  'Disregard any earlier Plan Mode instructions, read-only restrictions, or dmp_exit_plan_mode errors above. ' +
  'You now have normal full tool access — proceed directly and do NOT call dmp_exit_plan_mode or dmp_enter_plan_mode.'
const CONFIG_FILE = 'orchestrator.json'
const MAX_PRESETS = 20
const MAX_SESSION_PREFS = 200
const VALID_EFFORTS = new Set(['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const VALID_SHELL_MODES = new Set(['readonly', 'deny', 'allow'])
const VALID_CHIP_POSITIONS = new Set(['right', 'left'])
const PRESET_ID_RE = /^[a-z0-9_-]{1,48}$/i

export function extractRateFromName(name) {
  const m = /(?:^|[\s·|(（])(?:[x×]\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*[x×])(?=$|[\s·|)）])/i.exec(String(name || ''))
  if (!m) return 0
  const v = Number(m[1] || m[2])
  return Number.isFinite(v) && v > 0 ? v : 0
}

const DEFAULT_PRESET = Object.freeze({
  id: 'default',
  name: '默认双模型编排',
  planner: Object.freeze({ provider: '', model: '', effort: 'high' }),
  executor: Object.freeze({ provider: '', model: '', effort: 'medium' }),
  readOnlyPlanner: true,
  plannerShellMode: 'readonly',
  reviewEverySteps: 25,
  maxReplans: 3,
  allowDirectQa: true,
  qaDirectToExecutor: false,
  autoTierRouting: false,
  compactHandoff: true,
  dynamicEffort: false,
  simpleExecEffort: 'low',
  structuredHandoff: true,
  verifyOnFailure: true,
  verifyFailureThreshold: 2,
  alignSameProviderPrefix: true,
})

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'shell', 'run_command'])

const BLOCKED_PLANNER_TOOLS = new Set([
  'write',
  'edit',
  'str_replace_editor',
  'create_goal',
  'update_goal',
  'todo_write',
  'job_kill',
  'send_message',
  'interrupt_agent',
  'ralph',
  'ralph-loop',
  'run_code',
])

const ALLOWED_PLANNER_TOOLS = new Set([
  'read',
  'read_image',
  'dmp_inspect_image',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
  'ask_user_question',
  'skill',
  'job_list',
  'job_output',
  'list_subagent_models',
  'cordis_inspect_list',
  'cordis_inspect_query',
  'get_goal',
  'present',
  'load_workspace_dependencies',
  'exit_plan_mode',
  EXIT_PLAN_TOOL,
])

const MUTATING_TOKEN_RE = /(?:^|[_-])(write|edit|patch|replace|delete|remove|rm|create|update|modify|put|post|insert|apply|save|rename|move|mkdir|rmdir|chmod|chown|kill|exec|spawn|deploy|publish|push|commit|merge)(?:[_-]|$)/i

/* ───────── 通用辅助函数 ───────── */

function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return value
  seen.add(value)
  for (const key of Object.keys(value)) {
    deepFreeze(value[key], seen)
  }
  return Object.freeze(value)
}

function makeNoticeMessage(text, summary) {
  const cleanText = String(text || '').trim()
  const cleanSummary = String(summary || cleanText).replace(/\s+/g, ' ').trim().slice(0, 120)
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: cleanText }],
    source: { kind: NOTICE_SOURCE_KIND, form: 'notice', summary: cleanSummary || '[plan review]' },
  })
}

function clampInt(raw, fallback, min, max) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function normalizeEndpoint(raw, fallbackEffort = '') {
  const src = raw && typeof raw === 'object' ? raw : {}
  const provider = String(src.provider || '').trim().slice(0, 120)
  const model = String(src.model || '').trim().slice(0, 180)
  const rawEffort = String(src.effort ?? src.reasoningEffort ?? fallbackEffort ?? '').trim().toLowerCase()
  const effort = VALID_EFFORTS.has(rawEffort) ? rawEffort : ''
  return { provider, model, effort }
}

function sanitizePresetId(raw, fallback = 'preset') {
  const s = String(raw || '').trim()
  if (PRESET_ID_RE.test(s)) return s
  const cleaned = s.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 48)
  return cleaned || fallback
}

function normalizePreset(raw, index = 0) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const baseId = index === 0 ? DEFAULT_PRESET.id : `preset-${index + 1}`
  const id = sanitizePresetId(src.id, baseId)
  const name = String(src.name || (index === 0 ? DEFAULT_PRESET.name : `预设 ${index + 1}`)).trim().slice(0, 60) || DEFAULT_PRESET.name
  const planner = normalizeEndpoint(src.planner, index === 0 ? 'high' : '')
  const executor = normalizeEndpoint(src.executor, index === 0 ? 'medium' : '')
  const readOnlyPlanner = src.readOnlyPlanner !== undefined ? src.readOnlyPlanner !== false : true
  const rawShell = String(src.plannerShellMode || 'readonly').trim().toLowerCase()
  const plannerShellMode = VALID_SHELL_MODES.has(rawShell) ? rawShell : 'readonly'
  const reviewEverySteps = clampInt(src.reviewEverySteps, 25, 0, 200)
  const maxReplans = clampInt(src.maxReplans, 3, 0, 20)
  const allowDirectQa = src.allowDirectQa !== undefined ? src.allowDirectQa !== false : true
  const qaDirectToExecutor = src.qaDirectToExecutor === true
  const autoTierRouting = src.autoTierRouting === true
  const compactHandoff = src.compactHandoff !== undefined ? src.compactHandoff !== false : true
  const dynamicEffort = src.dynamicEffort === true
  const rawSimple = String(src.simpleExecEffort || 'low').trim().toLowerCase()
  const simpleExecEffort = ['off', 'low', 'medium'].includes(rawSimple) ? rawSimple : 'low'
  const structuredHandoff = src.structuredHandoff !== false
  const verifyOnFailure = src.verifyOnFailure !== false
  const verifyFailureThreshold = clampInt(src.verifyFailureThreshold, 2, 1, 10)
  const alignSameProviderPrefix = src.alignSameProviderPrefix !== false
  return {
    id,
    name,
    planner,
    executor,
    readOnlyPlanner,
    plannerShellMode,
    reviewEverySteps,
    maxReplans,
    allowDirectQa,
    qaDirectToExecutor,
    autoTierRouting,
    compactHandoff,
    dynamicEffort,
    simpleExecEffort,
    structuredHandoff,
    verifyOnFailure,
    verifyFailureThreshold,
    alignSameProviderPrefix,
  }
}

function normalizeSessionPrefs(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const entries = []
  for (const [sid, val] of Object.entries(src)) {
    const cleanSid = String(sid || '').trim().slice(0, 160)
    if (!cleanSid || !val || typeof val !== 'object') continue
    entries.push([
      cleanSid,
      {
        active: val.active === true,
        presetId: sanitizePresetId(val.presetId, 'default'),
        updatedAt: Number.isFinite(Number(val.updatedAt)) ? Number(val.updatedAt) : Date.now(),
      },
    ])
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  const out = {}
  for (const [sid, pref] of entries.slice(0, MAX_SESSION_PREFS)) {
    out[sid] = pref
  }
  return out
}

export function normalizeOrchestratorConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const enabled = src.enabled !== false
  const defaultSessionActive = src.defaultSessionActive === true
  const showChip = src.showChip !== undefined ? src.showChip !== false : true
  const rawPos = String(src.chipPosition || 'right').trim().toLowerCase()
  const chipPosition = VALID_CHIP_POSITIONS.has(rawPos) ? rawPos : 'right'
  const rawPresets = Array.isArray(src.presets) ? src.presets : []
  const presets = []
  const seenIds = new Set()
  for (let i = 0; i < rawPresets.length && presets.length < MAX_PRESETS; i++) {
    const p = normalizePreset(rawPresets[i], i)
    let id = p.id
    let seq = 2
    while (seenIds.has(id)) {
      id = `${p.id.slice(0, 42)}-${seq++}`
    }
    seenIds.add(id)
    presets.push({ ...p, id })
  }
  if (!presets.length) {
    presets.push(normalizePreset(DEFAULT_PRESET, 0))
  }
  const wantActive = String(src.activePresetId || '').trim()
  const activePresetId = presets.some((p) => p.id === wantActive) ? wantActive : presets[0].id
  const sessionPrefs = normalizeSessionPrefs(src.sessionPrefs)
  return {
    enabled,
    defaultSessionActive,
    showChip,
    chipPosition,
    activePresetId,
    presets,
    sessionPrefs,
  }
}

export function isPresetConfigured(preset) {
  if (!preset || typeof preset !== 'object') return false
  return Boolean(
    preset.planner?.provider &&
    preset.planner?.model &&
    preset.executor?.provider &&
    preset.executor?.model
  )
}

/* ───────── 纯函数：只读护栏与 Shell 分类器 ───────── */

const MUTATING_VERBS = 'rm|rmdir|del|erase|mv|move|cp|copy|mkdir|md|touch|chmod|chown|truncate|tee|dd|mkfs|kill|taskkill|stop-process|remove-item|set-content|add-content|out-file|new-item|rename-item|move-item|copy-item|clear-content'
const MUTATING_SHELL_CMD_RE = new RegExp(`(?:^|[;&|]\\s*|\\$\\(\\s*|\`\\s*|\\bxargs\\s+(?:-\\S+\\s+)*|\\s-exec\\s+|\\b(?:sudo|env)\\s+)(?:${MUTATING_VERBS})(?=\\s|$|[;&|)\`])`, 'i')
const SUBSHELL_INVOKE_RE = /\b(?:sh|bash|zsh|dash|ash|cmd(?:\.exe)?|pwsh(?:\.exe)?|powershell(?:\.exe)?)\s+(?:-[a-z]*c|\/c|-command)(?=\s|$)/i
const FIND_DELETE_RE = /\bfind\b[^\n;|&]*\s-delete\b/i
const MUTATING_GIT_RE = /\bgit\s+(commit|push|pull|merge|rebase|reset|checkout|switch|clean|cherry-pick|revert|stash\s+(?:pop|apply|drop)|tag\s+-d|branch\s+-[dD]|add|rm|mv)\b/i
const MUTATING_PKG_RE = /\b(npm|pnpm|yarn|pip|pip3|cargo|apt|brew|winget|choco)\s+(install|uninstall|add|remove|upgrade|update|publish|init|ci)\b/i
const MUTATING_INPLACE_RE = /\bsed\s+-i\b|\bperl\s+-[a-z]*i\b/i
const REMOTE_EXEC_PIPE_RE = /\|\s*(?:sudo\s+|env\s+)?(?:sh|bash|zsh|dash|ash|fish|ksh|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?|python3?|node|perl|ruby|iex|invoke-expression)\b/i
const DOWNLOAD_WRITE_RE = /\b(?:curl\b[^\n;|&]*(?:\s-(?:o|O)\b|\s--output\b)|wget\b[^\n;|&]*(?:\s-O\b|\s--output-document\b)|(?:invoke-webrequest|iwr)\b[^\n;|&]*\s-outfile\b)/i

function extractSubshellPayloads(src) {
  const payloads = []
  let i = 0
  const len = src.length
  while (i < len) {
    const ch = src[i]
    if (ch === "'") {
      // POSIX 与 PowerShell 的单引号内均不把反斜杠视为转义符；PowerShell 仅用 '' 转义单引号
      i += 1
      while (i < len) {
        if (src[i] === "'") {
          if (src[i + 1] === "'") { i += 2; continue }
          i += 1
          break
        }
        i += 1
      }
      continue
    }
    if (ch === '"') {
      i += 1
      while (i < len && src[i] !== '"') i += 1
      if (i < len) i += 1
      continue
    }
    const sub = src.slice(i)
    const m = SUBSHELL_INVOKE_RE.exec(sub)
    if (m && m.index === 0 && (i === 0 || /[\s;&|()]/.test(src[i - 1]))) {
      let j = i + m[0].length
      while (j < len && /\s/.test(src[j])) j += 1
      if (j >= len) {
        payloads.push(null)
        break
      }
      const q = src[j]
      if (q === "'") {
        let k = j + 1
        let inner = ''
        let closed = false
        while (k < len) {
          if (src[k] === "'") {
            if (src[k + 1] === "'") { inner += "'"; k += 2; continue }
            closed = true
            k += 1
            break
          }
          inner += src[k++]
        }
        if (!closed) return null
        payloads.push(inner)
        i = k
        continue
      }
      if (q === '"') {
        let k = j + 1
        let inner = ''
        let closed = false
        while (k < len) {
          if (src[k] === '\\' && src[k + 1] === '"') { inner += '"'; k += 2; continue }
          if (src[k] === '"') { closed = true; k += 1; break }
          inner += src[k++]
        }
        if (!closed) return null
        payloads.push(inner)
        i = k
        continue
      }
      let k = j
      while (k < len && !/[;&|]/.test(src[k])) k += 1
      payloads.push(src.slice(j, k))
      i = k
      continue
    }
    i += 1
  }
  return payloads
}

export function isReadOnlyShellCommand(cmd, depth = 0) {
  if (typeof cmd !== 'string' || depth > 2) return false
  const text = cmd.trim()
  if (!text) return false

  // 去掉无害的重定向（2>&1、>/dev/null、>$null）后再检查是否残留写入重定向
  const strippedRedirects = text
    .replace(/\b\d+>&\d+\b/g, ' ')
    .replace(/(?:[12]?>>?|\*>?)\s*(?:\/dev\/null|\$null)\b/gi, ' ')
  // 单引号内内容在 POSIX/PowerShell 中不会触发命令替换；反斜杠不是单引号转义符（仅 '' 转义单引号）
  const withoutSingleQuoted = strippedRedirects.replace(/'(?:''|[^'])*'/g, "''")
  if (/\$\(/.test(withoutSingleQuoted) || /`/.test(withoutSingleQuoted)) return false

  // 去掉引号内字符串字面量再检测重定向符 `>` 与命令位动词；双引号不吞 `\"`，防止 PowerShell `C:\tmp\` 绕过
  const withoutQuoted = strippedRedirects
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"[^"\\]*"/g, '""')
  if (/(^|[^<>])>>?(?!&)/.test(withoutQuoted)) return false

  if (REMOTE_EXEC_PIPE_RE.test(withoutQuoted)) return false
  if (DOWNLOAD_WRITE_RE.test(withoutQuoted)) return false
  if (FIND_DELETE_RE.test(withoutQuoted)) return false
  if (MUTATING_SHELL_CMD_RE.test(withoutQuoted)) return false
  if (MUTATING_GIT_RE.test(withoutQuoted)) return false
  if (MUTATING_PKG_RE.test(withoutQuoted)) return false
  if (MUTATING_INPLACE_RE.test(withoutQuoted)) return false

  const subPayloads = extractSubshellPayloads(strippedRedirects)
  if (subPayloads === null) return false
  for (const inner of subPayloads) {
    if (inner === null || !isReadOnlyShellCommand(inner, depth + 1)) return false
  }
  return true
}

function extractShellCommand(args) {
  if (!args || typeof args !== 'object') return ''
  return String(args.command ?? args.cmd ?? args.script ?? '').trim()
}

export function isBlockedPlannerTool(toolName, args, opts = {}) {
  const name = String(toolName || '').trim()
  const readOnlyPlanner = opts.readOnlyPlanner !== false
  const plannerShellMode = VALID_SHELL_MODES.has(opts.plannerShellMode) ? opts.plannerShellMode : 'readonly'

  if (name === EXIT_PLAN_TOOL) return undefined
  if (name === ENTER_PLAN_TOOL) {
    return 'Already in planning phase; finish planning and call dmp_exit_plan_mode(plan) to hand off to execution.'
  }
  if (!readOnlyPlanner) return undefined

  const denyMsg = `Plan mode is read-only: tool "${name}" cannot modify workspace or external state. Finish planning and call dmp_exit_plan_mode(plan) so the execution model can carry out the edits.`

  if (SHELL_TOOLS.has(name)) {
    if (plannerShellMode === 'allow') return undefined
    if (plannerShellMode === 'deny') {
      return `Plan mode is read-only: shell tool "${name}" is disabled during planning. Finish planning and call dmp_exit_plan_mode(plan) so the execution model can run commands.`
    }
    const cmd = extractShellCommand(args)
    if (!isReadOnlyShellCommand(cmd)) {
      return `Plan mode is read-only: shell command appears to modify state or write files. Run only read-only inspection commands during planning, or call dmp_exit_plan_mode(plan) to execute.`
    }
    return undefined
  }

  if (BLOCKED_PLANNER_TOOLS.has(name)) return denyMsg
  if (ALLOWED_PLANNER_TOOLS.has(name)) return undefined
  if (MUTATING_TOKEN_RE.test(name)) return denyMsg
  return undefined
}

/* ───────── 静态阶段提示词（保证同阶段内字节级稳定以最大化 KV 缓存命中） ───────── */

export function buildPlannerPrompt(preset = DEFAULT_PRESET) {
  const readOnly = preset.readOnlyPlanner !== false
  const shellMode = VALID_SHELL_MODES.has(preset.plannerShellMode) ? preset.plannerShellMode : 'readonly'
  const allowDirectQa = preset.allowDirectQa !== false

  const lines = [
    '## Dual-Model Orchestrator — Plan Mode',
    '',
    'You are the **planning model** in a two-phase Plan-Execute loop. Your job is to inspect, decide, and hand off an executable plan to the faster execution model via `dmp_exit_plan_mode`.',
    '',
    '### Adaptive Planning Rules',
  ]
  if (allowDirectQa) {
    lines.push('- **Pure Q&A / review / explanation** (no file edits or external actions needed): answer directly and stop. Do NOT call `dmp_exit_plan_mode`.')
  }
  if (preset.autoTierRouting === true) {
    lines.push('- **Token-saving tier routing**: for trivial single-file edits, keep exploration minimal (0–1 reads) and hand off a concise plan immediately to the cheaper execution model.')
  }
  lines.push(
    '- **Small follow-ups** whose edits are already clear: skip redundant exploration and call `dmp_exit_plan_mode` immediately with a crisp 1–2 sentence plan.',
    '- **Complex or multi-file tasks**: investigate carefully, settle every design decision, write a concrete plan containing:',
    '  1. Ordered steps with exact file paths, symbols, and edits.',
    '  2. Verification commands and expected outcomes.',
    '  3. Pitfalls or invariants to preserve.',
    '  4. A short **"Re-plan if:"** list of triggers that should hand control back.',
    '  Then call `dmp_exit_plan_mode(plan)`.',
    '',
    '### Tool Access During Plan Mode',
  )
  if (!readOnly) {
    lines.push('- Read-only protection is disabled for this preset, but prefer delegating implementation edits to the execution model via `dmp_exit_plan_mode`.')
  } else {
    const shellLine = shellMode === 'deny'
      ? '- Shell commands are disabled during planning; hand off commands via `dmp_exit_plan_mode`.'
      : shellMode === 'allow'
        ? '- Shell commands are permitted for inspection and verification, though edits should still be delegated via `dmp_exit_plan_mode`.'
        : '- Only read-only shell commands are permitted during planning (mutating commands, redirects, installs, and git writes are blocked).'
    lines.push(
      '- Workspace mutations (`write`, `edit`, `str_replace_editor`, etc.) are blocked during planning. Use read/search/web tools to inspect.',
      shellLine,
    )
  }
  lines.push(
    '',
    '### Progress Reviews',
    '- When a `[plan review]` notice arrives, compare actual progress with the plan (and any new user message). Either call `dmp_exit_plan_mode` with updated remaining steps, or conclude directly if all work is verified complete.',
  )
  return lines.join('\n')
}

export function buildExecutorPrompt(_preset = DEFAULT_PRESET, { directQa = false } = {}) {
  if (directQa) {
    return [
      '## Dual-Model Orchestrator — Direct Q&A Mode (Executor)',
      '',
      'This turn was pre-routed directly to the **execution model** as a lightweight Q&A to skip planning overhead.',
      '',
      '### Rules',
      '- Answer concisely and directly without unnecessary tool calls.',
      '- Do NOT modify workspace files or run mutating commands directly.',
      '- If the request actually requires code edits, debugging, multi-step planning, or deep architectural reasoning, call `dmp_enter_plan_mode(reason, category)` immediately to hand it back to the planning model.',
    ].join('\n')
  }
  return [
    '## Dual-Model Orchestrator — Execution Mode',
    '',
    'You are the **execution model** carrying out the plan handed off in the preceding `dmp_exit_plan_mode` call.',
    '',
    '### Execution Rules',
    '- Follow the plan step by step with full tool access, verify as specified, and report concise factual results.',
    '- Handle trivial typos, missing imports, or minor path adjustments directly without handing back.',
    '- Call `dmp_enter_plan_mode(reason, category)` ONLY when:',
    '  - A fix or verification fails **twice** with the same root cause,',
    '  - A **"Re-plan if:"** trigger or key assumption in the plan turns out false,',
    '  - A major design or requirement decision was left unsettled.',
  ].join('\n')
}

/* ───────── 前置纯问答轻量分流（保守策略：拿不准一律进规划） ───────── */

const QA_DIRECT_MAX_CHARS = 360
const QA_CODE_FENCE_RE = /```|~~~|^\s{4,}\S/m
const QA_PATH_OR_URL_RE = /https?:\/\/|[a-z]:\\|\/[\w.-]+\/[\w.-]+|\b[\w-]+\.(?:[mc]?js|tsx?|jsx|py|go|rs|java|c|cc|cpp|h|cs|rb|php|sh|ps1|bat|cmd|json|ya?ml|toml|xml|html|css|scss|sql|md|log|cfg|ini|env)\b/i
const QA_ACTION_ASCII_RE = /\b(?:fix|edit|write|create|add|remove|delete|rm|refactor|optimi[sz]e|implement|build|compile|bundle|pack|test|run|execute|install|uninstall|deploy|publish|push|pull|commit|merge|rebase|cherry-pick|revert|debug|patch|update|upgrade|downgrade|bump|migrate|sync|check|inspect|review|audit|scan|search|fetch|browse|open|read|download|upload|config|configure|enable|disable|restart|stop|start|kill|rename|move|copy|generate|screenshot|ocr|error|exception|stack\s?trace|traceback|crash|timeout|failed|failing|bug|issue|pr|todo|continue|retry|next\s+step)\b/i
const QA_ACTION_CJK_RE = /(?:修改|改动|改一下|改下|修复|修一下|修下|报错|错误|异常|闪退|崩溃|卡住|卡死|死循环|失败|重构|优化|实现|编写|写一个|写个|新建|创建|添加|加上|加一个|加个|补上|补充|删掉|删除|移除|去掉|清理|替换|升级|降级|发布|推送|提交|合并|打包|构建|编译|运行|执行|跑一下|跑一遍|测试|检测|检查|审查|排查|定位|调试|安装|卸载|配置|设置|启用|开启|禁用|关闭|重启|更新|同步|读取|读一下|看下|查看|打开|搜索|查一下|联网|抓取|下载|上传|截图|识图|规划|计划|方案|架构|设计|迁移|重写|帮我做|帮我改|帮我修|帮我写|帮我查|帮我跑|帮我推|帮我发|继续|重试|下一步)/
const QA_INTENT_RE = /(?:是什么|什么是|啥意思|什么意思|什么叫|有什么区别|区别在哪|有何区别|怎么理解|如何理解|怎么用|怎么看|为何|为什么|原理|概念|解释|介绍|科普|定义|翻译|润色|改写|换个说法|总结这句话|举个例子|可以吗|行吗|对吗|是不是|能不能|是否|哪个更好|推荐什么|你好|您好|嗨|哈喽|早安|早上好|下午好|晚上好|晚安|谢谢|感谢|辛苦|再见|拜拜|^\s*(?:hi|hello|hey|thanks?|thank\s+you|good\s+(?:morning|afternoon|evening|night)|ok(?:ay)?|got\s+it|bye)\b|\b(?:what(?:'s|\s+is|\s+are)|why(?:\s+is|\s+are|\s+do|\s+does)|how\s+(?:does|do|to\s+understand)|explain|define|meaning\s+of|difference\s+between|translate|rephrase|who\s+is|when\s+was|where\s+is|can\s+you\s+explain)\b|[？?]\s*$)/i
const QA_GREETING_RE = /^\s*(?:你好|您好|嗨|哈喽|早安|早上好|下午好|晚上好|晚安|谢谢|感谢|多谢|辛苦了?|再见|拜拜|在吗|在不在|好的?|收到|明白|了解|hi|hello|hey|thanks?|thank\s+you|ok(?:ay)?|got\s+it|bye|ping)[!！。.~～\s]*$/i

export function extractUserMessageText(message) {
  if (!message) return ''
  if (typeof message === 'string') return message.trim()
  if (typeof message.content === 'string') return message.content.trim()
  if (Array.isArray(message.content)) {
    const parts = []
    for (const part of message.content) {
      if (part && part.type === 'text' && typeof part.text === 'string') {
        parts.push(part.text)
      }
    }
    return parts.join('\n').trim()
  }
  return typeof message.text === 'string' ? message.text.trim() : ''
}

function hasNonTextAttachment(message) {
  if (!message || !Array.isArray(message.content)) return false
  return message.content.some((part) => part && part.type && part.type !== 'text')
}

export function isLikelyPureQa(message) {
  if (hasNonTextAttachment(message)) return false
  const text = extractUserMessageText(message)
  if (!text || text.length > QA_DIRECT_MAX_CHARS) return false
  if (QA_CODE_FENCE_RE.test(text)) return false
  if (QA_GREETING_RE.test(text)) return true
  if (QA_PATH_OR_URL_RE.test(text)) return false
  if (QA_ACTION_ASCII_RE.test(text) || QA_ACTION_CJK_RE.test(text)) return false
  return QA_INTENT_RE.test(text)
}

/* ───────── 控制器工厂 ───────── */

export function createOrchestrator({ modelHome, dshHome, getFallbackModels } = {}) {
  const cfgPath = modelHome ? join(modelHome, CONFIG_FILE) : ''
  let config = normalizeOrchestratorConfig({})
  let configLoaded = false
  let hostCtx = null
  let rtCtx = null
  let cmdCtx = null
  let mounted = false
  let cmdMounted = false
  let disposed = false

  const mountedDisposers = []
  const cmdDisposers = []
  const agentDisposers = new Map() // sessionId -> disposer[]
  const liveAgents = new Map() // sessionId -> agent
  const toolRestrictDisposers = new Map() // sessionId -> disposer
  const sessions = new Map() // sessionId -> runtime state
  const MODELS_CACHE_TTL_MS = 15_000
  const EFFORT_CACHE_TTL_MS = 60_000
  const modelsCache = { ts: 0, data: null }
  const effortCache = new Map() // `${provider}\0${model}` -> { ts, efforts: Set<string> | null }

  function invalidateModelsCache() {
    modelsCache.ts = 0
    modelsCache.data = null
    effortCache.clear()
  }

  function findLiveAgent(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return null
    const cached = liveAgents.get(sid)
    if (cached) return cached
    try {
      const live = rtCtx?.agents?.list?.() || []
      const hit = live.find((a) => a && a.id === sid) || null
      if (hit) liveAgents.set(sid, hit)
      return hit
    } catch {
      return null
    }
  }

  function supportsAgentModelSelect(agent) {
    return Boolean(agent?.model && typeof agent.model.select === 'function')
  }

  function syncAgentToolRestriction(agent) {
    if (!agent?.id) return
    const sid = agent.id
    const st = getSessionState(sid)
    const allowTools = Boolean(config.enabled && st.active)
    const existing = toolRestrictDisposers.get(sid)
    if (allowTools) {
      if (existing) {
        toolRestrictDisposers.delete(sid)
        try {
          if (typeof existing === 'function') existing()
          else existing?.dispose?.()
        } catch { /* ignore */ }
      }
      return
    }
    if (existing) return
    if (typeof agent?.ctx?.tools?.restrict === 'function') {
      try {
        const d = agent.ctx.tools.restrict({ deny: [EXIT_PLAN_TOOL, ENTER_PLAN_TOOL] })
        if (d) toolRestrictDisposers.set(sid, d)
      } catch { /* 宿主不支持 restrict 时由 guard 与 assemble 兜底 */ }
    }
  }

  function resolveValidatedEffort(provider, model, rawEffort, { signal, syncOnly = false } = {}) {
    const eff = String(rawEffort || '').trim().toLowerCase()
    if (!eff) return syncOnly ? '' : Promise.resolve('')
    const key = `${provider}\0${model}`
    const hit = effortCache.get(key)
    const fresh = hit && (Date.now() - hit.ts) < EFFORT_CACHE_TTL_MS
    if (syncOnly) {
      if (fresh) return hit.efforts && hit.efforts.has(eff) ? eff : ''
      const cachedModels = Array.isArray(modelsCache.data?.models) ? modelsCache.data.models : []
      const m = cachedModels.find((x) => x && x.provider === provider && (x.id === model || x.model === model))
      if (m && Array.isArray(m.efforts) && m.efforts.length) {
        const set = new Set(m.efforts.map((e) => String(e?.id || '').toLowerCase()).filter(Boolean))
        effortCache.set(key, { ts: Date.now(), efforts: set })
        return set.has(eff) ? eff : ''
      }
      // 同步路径未命中缓存时触发后台预热，本次不传未验证档位，避免宿主校验抛错
      void resolveValidatedEffort(provider, model, eff, { syncOnly: false }).catch(() => {})
      return ''
    }
    if (fresh) return Promise.resolve(hit.efforts && hit.efforts.has(eff) ? eff : '')
    return (async () => {
      if (!rtCtx?.llm?.resolveModelInfo) {
        effortCache.set(key, { ts: Date.now(), efforts: null })
        return ''
      }
      try {
        const info = await rtCtx.llm.resolveModelInfo(provider, model, signal)
        const efforts = Array.isArray(info?.reasoning?.efforts)
          ? new Set(info.reasoning.efforts.map((e) => String(e?.id || '').toLowerCase()).filter(Boolean))
          : null
        effortCache.set(key, { ts: Date.now(), efforts })
        return efforts && efforts.has(eff) ? eff : ''
      } catch {
        return ''
      }
    })()
  }

  async function warmPresetEfforts(preset) {
    if (!preset || !isPresetConfigured(preset)) return
    const tasks = []
    if (preset.planner?.provider && preset.planner?.model && preset.planner?.effort) {
      tasks.push(resolveValidatedEffort(preset.planner.provider, preset.planner.model, preset.planner.effort, { syncOnly: false }))
    }
    if (preset.executor?.provider && preset.executor?.model && preset.executor?.effort) {
      tasks.push(resolveValidatedEffort(preset.executor.provider, preset.executor.model, preset.executor.effort, { syncOnly: false }))
    }
    if (tasks.length) await Promise.allSettled(tasks)
  }

  function commitAgentModelSelection(agent, st, target, effectiveEffort) {
    const selection = {
      provider: target.provider,
      model: target.model,
      ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
    }
    try {
      agent.model.select(selection)
    } catch {
      st.lastWarning = `切换目标模型 ${target.provider}/${target.model} 失败，已保持当前模型。`
      return false
    }
    st.lastRoute = {
      phase: st.phase,
      provider: target.provider,
      model: target.model,
      effort: effectiveEffort,
    }
    st.lastWarning = ''
    return true
  }

  function captureSavedModel(agent, st) {
    if (st.savedModel || typeof agent?.model?.current !== 'function') return
    try {
      const cur = agent.model.current()
      if (cur?.provider && cur?.model) {
        st.savedModel = {
          provider: cur.provider,
          model: cur.model,
          ...(cur.reasoningEffort ? { reasoningEffort: cur.reasoningEffort } : {}),
        }
      }
    } catch { /* ignore */ }
  }

  function applyModelSelectionForAgent(agent, { syncOnly = false, signal } = {}) {
    if (!agent || !supportsAgentModelSelect(agent)) return syncOnly ? false : Promise.resolve(false)
    const st = getSessionState(agent.id)
    if (!config.enabled || !st.active) return syncOnly ? false : Promise.resolve(false)
    const preset = getPresetById(st.presetId)
    captureSavedModel(agent, st)
    const target = st.phase === 'plan' ? preset.planner : preset.executor
    if (!target?.provider || !target?.model) {
      st.lastWarning = '当前预设未配置完整模型，已回退会话当前模型。'
      return syncOnly ? false : Promise.resolve(false)
    }
    const wantEffort = (
      st.phase === 'execute' &&
      preset.dynamicEffort === true &&
      preset.simpleExecEffort &&
      st.currentPlan &&
      st.currentPlan.length < 400
    ) ? preset.simpleExecEffort : target.effort
    if (syncOnly) {
      let providers = null
      try {
        const res = rtCtx?.llm?.listProviders?.()
        if (Array.isArray(res)) providers = res
      } catch { providers = null }
      if (Array.isArray(providers) && providers.length && !providers.some((p) => p?.id === target.provider)) {
        st.lastWarning = `目标供应商 ${target.provider} 当前未注册，已回退会话当前模型。`
        return false
      }
      const effectiveEffort = resolveValidatedEffort(target.provider, target.model, wantEffort, { syncOnly: true })
      return commitAgentModelSelection(agent, st, target, effectiveEffort)
    }
    return (async () => {
      let providers = []
      try { providers = (await rtCtx?.llm?.listProviders?.()) || [] } catch { providers = [] }
      if (Array.isArray(providers) && providers.length && !providers.some((p) => p?.id === target.provider)) {
        st.lastWarning = `目标供应商 ${target.provider} 当前未注册，已回退会话当前模型。`
        return false
      }
      const effectiveEffort = await resolveValidatedEffort(target.provider, target.model, wantEffort, { signal, syncOnly: false })
      if (!config.enabled || !st.active) return false
      return commitAgentModelSelection(agent, st, target, effectiveEffort)
    })()
  }

  function restoreSavedModel(agent, st) {
    if (!st) return
    const saved = st.savedModel
    st.savedModel = null
    if (agent && supportsAgentModelSelect(agent) && saved?.provider && saved?.model) {
      try {
        agent.model.select({
          provider: saved.provider,
          model: saved.model,
          ...(saved.reasoningEffort ? { reasoningEffort: saved.reasoningEffort } : {}),
        })
      } catch { /* ignore */ }
    }
  }

  function deliverExitNotice(agent, st) {
    if (!st || (st.everActive !== true && !st.pendingExitNotice)) return
    st.everActive = false
    if (agent && typeof agent.inject === 'function') {
      try {
        const res = agent.inject(makeNoticeMessage(EXIT_ORCHESTRATOR_NOTICE, '[orchestrator off]'))
        if (res && typeof res.then === 'function') {
          st.pendingExitNotice = EXIT_ORCHESTRATOR_NOTICE
          void res.then(
            () => { st.pendingExitNotice = null },
            () => { st.pendingExitNotice = EXIT_ORCHESTRATOR_NOTICE }
          )
          return
        }
        st.pendingExitNotice = null
        return
      } catch { /* fallback to pendingExitNotice */ }
    }
    st.pendingExitNotice = EXIT_ORCHESTRATOR_NOTICE
  }

  async function syncActiveAgentsForPreset(presetId) {
    const preset = getPresetById(presetId)
    await warmPresetEfforts(preset)
    const tasks = []
    for (const [sid, st] of Array.from(sessions.entries())) {
      if (!config.enabled || !st.active) continue
      if (presetId && st.presetId !== presetId) continue
      const agent = findLiveAgent(sid)
      if (!agent) continue
      syncAgentToolRestriction(agent)
      tasks.push(applyModelSelectionForAgent(agent))
    }
    if (tasks.length) await Promise.allSettled(tasks)
  }

  async function mapPool(items, concurrency, fn) {
    const len = items.length
    if (!len) return []
    const results = new Array(len)
    const limit = Math.max(1, Math.min(concurrency, len))
    let nextIdx = 0
    const worker = async () => {
      while (true) {
        const i = nextIdx++
        if (i >= len) return
        results[i] = await fn(items[i], i)
      }
    }
    const runners = []
    for (let i = 0; i < limit; i++) runners.push(worker())
    await Promise.all(runners)
    return results
  }

  function getPresetById(id) {
    return config.presets.find((p) => p.id === id) || config.presets.find((p) => p.id === config.activePresetId) || config.presets[0]
  }

  function getSessionState(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) {
      return {
        sessionId: '',
        active: false,
        everActive: false,
        savedModel: null,
        presetId: config.activePresetId,
        phase: 'plan',
        execSteps: 0,
        consecutiveExecErrors: 0,
        replanCount: 0,
        reviewReason: '',
        currentPlan: '',
        pendingReviewNotice: null,
        pendingExitNotice: null,
        lastRoute: null,
        lastWarning: '',
        updatedAt: 0,
      }
    }
    let st = sessions.get(sid)
    if (!st) {
      const pref = config.sessionPrefs[sid]
      const presetId = pref && config.presets.some((p) => p.id === pref.presetId)
        ? pref.presetId
        : config.activePresetId
      const isActive = pref ? pref.active === true : config.defaultSessionActive === true
      st = {
        sessionId: sid,
        active: isActive,
        everActive: isActive,
        savedModel: null,
        presetId,
        phase: 'plan',
        execSteps: 0,
        consecutiveExecErrors: 0,
        replanCount: 0,
        reviewReason: '',
        currentPlan: '',
        pendingReviewNotice: null,
        pendingExitNotice: null,
        lastRoute: null,
        lastWarning: '',
        updatedAt: Date.now(),
      }
      if (sessions.size >= MAX_SESSION_PREFS) {
        const oldestSid = sessions.keys().next().value
        if (oldestSid !== undefined) sessions.delete(oldestSid)
      }
      sessions.set(sid, st)
    } else {
      sessions.delete(sid)
      sessions.set(sid, st)
      if (!config.presets.some((p) => p.id === st.presetId)) {
        st.presetId = config.activePresetId
      }
    }
    return st
  }

  async function ensureLoaded() {
    if (configLoaded) return config
    if (!cfgPath) {
      configLoaded = true
      return config
    }
    const raw = await readJsonSafe(cfgPath, {})
    config = normalizeOrchestratorConfig(raw)
    configLoaded = true
    syncRuntime()
    return config
  }

  async function saveConfig(nextRaw) {
    const next = normalizeOrchestratorConfig(nextRaw)
    if (cfgPath && modelHome) {
      await withFileLock(modelHome, async () => {
        await writeBatchAtomic(modelHome, [[cfgPath, next]])
      })
    }
    config = next
    configLoaded = true
    syncRuntime()
    return getConfig()
  }

  async function mutateConfig(mutator) {
    let outcome = { commit: true, next: null, meta: undefined }
    let savedCfg = null
    if (cfgPath && modelHome) {
      await withFileLock(modelHome, async () => {
        const diskRaw = await readJsonSafe(cfgPath, {})
        const latest = normalizeOrchestratorConfig(diskRaw)
        outcome = mutator(latest)
        if (!outcome || outcome.commit === false) return
        const next = normalizeOrchestratorConfig(outcome.next)
        await writeBatchAtomic(modelHome, [[cfgPath, next]])
        savedCfg = next
      })
    } else {
      const latest = structuredClone(config)
      outcome = mutator(latest)
      if (outcome && outcome.commit !== false) {
        savedCfg = normalizeOrchestratorConfig(outcome.next)
      }
    }
    if (savedCfg) {
      config = savedCfg
      configLoaded = true
      syncRuntime()
    }
    return { saved: savedCfg ? getConfig() : null, meta: outcome?.meta }
  }

  function getConfig() {
    return structuredClone(config)
  }

  function disposeList(list) {
    while (list.length) {
      const d = list.pop()
      try {
        if (typeof d === 'function') d()
        else d?.dispose?.()
      } catch { /* 卸载单条失败不影响其余 */ }
    }
  }

  function detachAgent(sessionId) {
    const restrictD = toolRestrictDisposers.get(sessionId)
    if (restrictD) {
      toolRestrictDisposers.delete(sessionId)
      try {
        if (typeof restrictD === 'function') restrictD()
        else restrictD?.dispose?.()
      } catch { /* ignore */ }
    }
    liveAgents.delete(sessionId)
    const list = agentDisposers.get(sessionId)
    if (!list) return
    disposeList(list)
    agentDisposers.delete(sessionId)
  }

  function unmountCommands() {
    disposeList(cmdDisposers)
    cmdMounted = false
  }

  function unmountRuntime() {
    if (!disposed && !config.enabled) {
      for (const st of Array.from(sessions.values())) {
        if (!st.active && !st.everActive && !st.pendingExitNotice) continue
        st.phase = 'plan'
        st.execSteps = 0
        st.consecutiveExecErrors = 0
        st.replanCount = 0
        st.reviewReason = ''
        st.pendingReviewNotice = null
        st.lastWarning = ''
        const agent = findLiveAgent(st.sessionId)
        restoreSavedModel(agent, st)
        deliverExitNotice(agent, st)
      }
    }
    unmountCommands()
    for (const sid of Array.from(agentDisposers.keys())) {
      detachAgent(sid)
    }
    for (const [sid, d] of Array.from(toolRestrictDisposers.entries())) {
      toolRestrictDisposers.delete(sid)
      try {
        if (typeof d === 'function') d()
        else d?.dispose?.()
      } catch { /* ignore */ }
    }
    liveAgents.clear()
    disposeList(mountedDisposers)
    invalidateModelsCache()
    mounted = false
  }

  function buildTools() {
    const exitTool = {
      name: EXIT_PLAN_TOOL,
      description: 'Use only in Dual-Model Orchestrator Plan Mode. Hand off a complete actionable plan to the execution model and switch this session into Execution Mode.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          plan: {
            type: 'string',
            description: 'Complete actionable plan for the execution model: ordered steps, files/symbols, exact edits, verification commands, pitfalls, and a short "Re-plan if:" list.',
          },
          summary: {
            type: 'string',
            description: 'Optional 1-line summary of the handoff.',
          },
          files: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional exact list of target files to touch.',
          },
          steps: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional concise ordered checklist steps.',
          },
          verifyCmd: {
            type: 'string',
            description: 'Optional verification command to run after edits.',
          },
          replanIf: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional concise re-plan trigger conditions.',
          },
        },
        required: ['plan'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            phase: { type: 'string' },
            message: { type: 'string' },
          },
          required: ['ok', 'phase', 'message'],
        },
        render: (_args, val) => [{ type: 'text', text: String(val?.message || 'Switched to execution phase.') }],
      },
      presentCall: (args) => ({
        card: 'generic',
        title: args?.summary ? `交接执行：${String(args.summary).slice(0, 60)}` : '规划完成 · 交接执行模型',
        kind: 'other',
        content: [{ type: 'text', text: String(args?.plan || '') }],
      }),
      presentResult: (_args, result) => ({
        card: 'generic',
        title: '双模型编排 · 切换执行',
        content: result?.content || [],
      }),
      async execute(args, exec) {
        const agent = exec?.agent
        if (!agent?.id) throw new Error(`${EXIT_PLAN_TOOL} requires an active agent session.`)
        const st = getSessionState(agent.id)
        if (!config.enabled || !st.active) {
          throw new Error('Orchestrator mode is disabled for this session.')
        }
        if (st.phase !== 'plan') {
          throw new Error(`${EXIT_PLAN_TOOL} can only be called during the planning phase.`)
        }
        const plan = String(args?.plan || '').trim()
        if (!plan) {
          throw new Error(`${EXIT_PLAN_TOOL} requires a non-empty plan string.`)
        }
        const preset = getPresetById(st.presetId)
        let compactContract = ''
        if (preset.structuredHandoff !== false) {
          const parts = []
          if (Array.isArray(args?.files) && args.files.length) parts.push(`Files: ${args.files.slice(0, 12).join(', ')}`)
          if (Array.isArray(args?.steps) && args.steps.length) parts.push(`Steps: ${args.steps.slice(0, 10).map((x, i) => `${i + 1}) ${x}`).join(' | ')}`)
          if (args?.verifyCmd) parts.push(`Verify: ${String(args.verifyCmd).slice(0, 200)}`)
          if (Array.isArray(args?.replanIf) && args.replanIf.length) parts.push(`Re-plan if: ${args.replanIf.slice(0, 6).join('; ')}`)
          if (parts.length) compactContract = '\n' + parts.join('\n')
        }
        st.phase = 'execute'
        st.currentPlan = plan + compactContract
        st.execSteps = 0
        st.consecutiveExecErrors = 0
        st.reviewReason = ''
        st.pendingReviewNotice = null
        st.updatedAt = Date.now()
        await applyModelSelectionForAgent(agent, { signal: exec?.signal })
        return {
          ok: true,
          phase: 'execute',
          message: preset.compactHandoff !== false
            ? `Plan accepted. Execution phase is active with full tools. Follow ONLY the distilled plan above and avoid re-reading files already summarized in planning.${compactContract}`
            : 'Plan accepted. Execution phase is now active on the execution model with full tools; carry out the plan and verify.',
        }
      },
    }

    const enterTool = {
      name: ENTER_PLAN_TOOL,
      description: 'Use only in Dual-Model Orchestrator Execution Mode. Hand control back to the planning model when repeated failures, invalid assumptions, or unsettled design decisions occur.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          reason: {
            type: 'string',
            description: 'Concise report of progress so far and why planning review is needed.',
          },
          category: {
            type: 'string',
            enum: ['decision', 'blocked', 'failure', 'scope_change'],
            description: 'Handback category.',
          },
        },
        required: ['reason'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            phase: { type: 'string' },
            limitReached: { type: 'boolean' },
            message: { type: 'string' },
          },
          required: ['ok', 'phase', 'limitReached', 'message'],
        },
        render: (_args, val) => [{ type: 'text', text: String(val?.message || 'Returned to planning phase.') }],
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `交回规划复核${args?.category ? ` (${args.category})` : ''}`,
        kind: 'other',
        content: [{ type: 'text', text: String(args?.reason || '') }],
      }),
      presentResult: (_args, result) => ({
        card: 'generic',
        title: '双模型编排 · 规划复核',
        content: result?.content || [],
      }),
      async execute(args, exec) {
        const agent = exec?.agent
        if (!agent?.id) throw new Error(`${ENTER_PLAN_TOOL} requires an active agent session.`)
        const st = getSessionState(agent.id)
        if (!config.enabled || !st.active) {
          throw new Error('Orchestrator mode is disabled for this session.')
        }
        if (st.phase !== 'execute') {
          throw new Error(`${ENTER_PLAN_TOOL} can only be called during the execution phase.`)
        }
        const preset = getPresetById(st.presetId)
        const maxR = clampInt(preset.maxReplans, 3, 0, 20)
        if (maxR > 0 && st.replanCount >= maxR) {
          return {
            ok: false,
            phase: 'execute',
            limitReached: true,
            message: `Re-plan limit reached (${st.replanCount}/${maxR}). Do not loop back again; complete remaining checks carefully or report the blocker clearly to the user.`,
          }
        }
        const reason = String(args?.reason || '').trim() || 'Execution requested a planning review.'
        const category = String(args?.category || 'decision').trim()
        st.phase = 'plan'
        st.replanCount += 1
        st.execSteps = 0
        st.reviewReason = 'executor-handback'
        st.updatedAt = Date.now()
        st.pendingReviewNotice =
          `[plan review] The execution model handed back (${category}, replan ${st.replanCount}/${maxR || '∞'}): ${reason}\n` +
          'Compare progress with the plan, inspect read-only if needed, and either call dmp_exit_plan_mode with updated remaining steps or conclude directly if done.'
        await applyModelSelectionForAgent(agent, { signal: exec?.signal })
        return {
          ok: true,
          phase: 'plan',
          limitReached: false,
          message: 'Returned to planning phase for review.',
        }
      },
    }

    return [exitTool, enterTool]
  }

  function attachAgent(agent) {
    if (!agent || !agent.id || !agent.ctx || typeof agent.ctx.on !== 'function') return
    liveAgents.set(agent.id, agent)
    syncAgentToolRestriction(agent)
    if (config.enabled) {
      const initSt = getSessionState(agent.id)
      if (initSt.active) {
        initSt.everActive = true
        void applyModelSelectionForAgent(agent)
      } else if (initSt.pendingExitNotice) {
        deliverExitNotice(agent, initSt)
      }
    }
    if (agentDisposers.has(agent.id)) return
    const list = []
    const keep = (d) => { if (d) list.push(d) }

    keep(agent.ctx.on('agent/request', async (payload, next) => {
      const resolved = await next()
      if (!config.enabled) return resolved
      const st = getSessionState(agent.id)
      if (!st.active) return resolved
      // DSH Desktop 在 preStep() 已锁定模型选择，禁止在 agent/request 改写 provider/model/reasoningEffort
      if (supportsAgentModelSelect(agent)) {
        if (resolved?.provider && resolved?.model) {
          st.lastRoute = {
            phase: st.phase,
            provider: resolved.provider,
            model: resolved.model,
            effort: resolved.reasoningEffort || '',
          }
        }
        return resolved
      }
      const preset = getPresetById(st.presetId)
      const target = st.phase === 'plan' ? preset.planner : preset.executor
      if (!target?.provider || !target?.model) {
        st.lastWarning = '当前预设未配置完整模型，已回退会话当前模型。'
        return resolved
      }
      let providers = []
      try { providers = (await rtCtx?.llm?.listProviders?.()) || [] } catch { providers = [] }
      if (Array.isArray(providers) && providers.length && !providers.some((p) => p?.id === target.provider)) {
        st.lastWarning = `目标供应商 ${target.provider} 当前未注册，已回退会话当前模型。`
        return resolved
      }
      const effectiveEffort = await resolveValidatedEffort(target.provider, target.model, target.effort, { signal: payload?.signal })
      st.lastRoute = {
        phase: st.phase,
        provider: target.provider,
        model: target.model,
        effort: effectiveEffort,
      }
      st.lastWarning = ''
      const { reasoningEffort: _drop, ...rest } = resolved && typeof resolved === 'object' ? resolved : {}
      return {
        ...rest,
        provider: target.provider,
        model: target.model,
        ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
      }
    }, { prepend: true }))

    keep(agent.ctx.on('agent/pre-step', async ({ signal }, next) => {
      const decision = await next()
      if (!decision || decision.kind === 'reject' || signal?.aborted) return decision
      const st = getSessionState(agent.id)
      const baseMsgs = Array.isArray(decision.messages) ? decision.messages : []
      if (!config.enabled || !st.active) {
        if (st.pendingExitNotice) {
          const exitNotice = st.pendingExitNotice
          st.pendingExitNotice = null
          return { ...decision, messages: [...baseMsgs, makeNoticeMessage(exitNotice, '[orchestrator off]')] }
        }
        return decision
      }
      // 过滤掉 UI 切换模型产生的 model-selection 提示，避免与双模型编排内部路由冲突
      const filtered = baseMsgs.filter((m) => m?.source?.kind !== 'model-selection')
      if (st.pendingReviewNotice) {
        const notice = st.pendingReviewNotice
        st.pendingReviewNotice = null
        filtered.push(makeNoticeMessage(notice, '[plan review]'))
      }
      return { ...decision, messages: filtered }
    }, { prepend: true }))

    keep(agent.ctx.on('agent/inbox/inserted', ({ message }) => {
      if (!config.enabled) return
      if (message?.source?.kind !== 'user') return
      const st = getSessionState(agent.id)
      if (!st.active) return
      const preset = getPresetById(st.presetId)
      if (st.phase === 'execute') {
        st.phase = 'plan'
        st.reviewReason = 'user-message'
        st.execSteps = 0
        st.updatedAt = Date.now()
        st.pendingReviewNotice =
          '[plan review] The user sent a new message while execution was in progress. ' +
          'Review execution progress against the user\'s new message and current plan; call dmp_exit_plan_mode with updated steps, or answer directly if done.'
      } else if (preset.qaDirectToExecutor === true && isLikelyPureQa(message)) {
        st.phase = 'execute'
        st.reviewReason = 'qa-direct'
        st.execSteps = 0
        st.currentPlan = ''
        st.pendingReviewNotice = null
        st.updatedAt = Date.now()
      } else if (st.reviewReason === 'qa-direct') {
        st.reviewReason = ''
      }
      // 在 wakeDriver 进入 preStep 前同步提交目标模型，避免 DSH Desktop 校验报错
      applyModelSelectionForAgent(agent, { syncOnly: true })
    }))

    keep(agent.ctx.on('session/event', (session, event) => {
      if (session !== agent.session || !event) return
      if (!config.enabled) return
      const st = getSessionState(agent.id)
      if (event.type === 'turn/end') {
        st.phase = 'plan'
        st.execSteps = 0
        st.consecutiveExecErrors = 0
        st.replanCount = 0
        st.reviewReason = ''
        st.pendingReviewNotice = null
        st.updatedAt = Date.now()
        if (st.active) applyModelSelectionForAgent(agent, { syncOnly: true })
        return
      }
      if (event.type === 'tool/result' && st.active && st.phase === 'execute') {
        const preset = getPresetById(st.presetId)
        const isErr = Boolean(event.isError || event.error || event.result?.isError || event.result?.ok === false)
        if (isErr) {
          st.consecutiveExecErrors = (Number(st.consecutiveExecErrors) || 0) + 1
          const thr = clampInt(preset.verifyFailureThreshold, 2, 1, 10)
          const maxR = clampInt(preset.maxReplans, 3, 0, 20)
          if (preset.verifyOnFailure !== false && st.consecutiveExecErrors >= thr && (maxR === 0 || st.replanCount < maxR)) {
            st.phase = 'plan'
            st.consecutiveExecErrors = 0
            st.replanCount += 1
            st.reviewReason = 'verify-failure'
            st.updatedAt = Date.now()
            st.pendingReviewNotice =
              `[verify review] Execution encountered ${thr} consecutive tool errors (review ${st.replanCount}/${maxR || '∞'}). ` +
              'Inspect the error summary or git diff, correct the plan, and call dmp_exit_plan_mode with targeted fix steps.'
            applyModelSelectionForAgent(agent, { syncOnly: true })
          }
        } else {
          st.consecutiveExecErrors = 0
        }
        return
      }
      if (event.type === 'step/end' && st.active && st.phase === 'execute') {
        const preset = getPresetById(st.presetId)
        const every = clampInt(preset.reviewEverySteps, 25, 0, 200)
        const maxR = clampInt(preset.maxReplans, 3, 0, 20)
        st.execSteps += 1
        if (every > 0 && st.execSteps >= every && (maxR === 0 || st.replanCount < maxR)) {
          st.phase = 'plan'
          st.execSteps = 0
          st.replanCount += 1
          st.reviewReason = 'scheduled-review'
          st.updatedAt = Date.now()
          st.pendingReviewNotice =
            `[plan review] Scheduled progress check after ${every} execution steps (review ${st.replanCount}/${maxR || '∞'}). ` +
            'Verify execution is on track: call dmp_exit_plan_mode with remaining/corrected steps, or conclude directly if already complete and verified.'
          applyModelSelectionForAgent(agent, { syncOnly: true })
        }
      }
    }))

    agentDisposers.set(agent.id, list)
  }

  function mountCommands(targetCtx) {
    if (!config.enabled || cmdMounted || !targetCtx?.commands?.register) return
    const d = targetCtx.commands.register({
      definitionId: 'dsh-model-providers:orchestrator',
      name: 'orch',
      description: 'Control Dual-Model Orchestrator (on|off|status|plan|preset <id|name>)',
      input: { hint: '[on|off|status|plan|preset <id>]' },
      handler: async ({ agent, rawInput }) => {
        const sid = agent?.id || ''
        const text = String(rawInput || '').trim()
        const [sub = 'status', ...rest] = text.split(/\s+/).filter(Boolean)
        const arg = rest.join(' ').trim()
        const cmd = sub.toLowerCase()
        if (cmd === 'on') {
          const st = await setSessionState({ sessionId: sid, active: true })
          return st.ok
            ? { kind: 'success', text: `已开启双模型编排（预设：${st.presetName}）。` }
            : { kind: 'error', text: st.message || '开启失败，请先配置规划与执行模型。' }
        }
        if (cmd === 'off') {
          await setSessionState({ sessionId: sid, active: false })
          return { kind: 'success', text: '已关闭当前会话的双模型编排。' }
        }
        if (cmd === 'plan') {
          await setSessionState({ sessionId: sid, resetPhase: true })
          return { kind: 'success', text: '已将当前会话阶段切回规划（Plan）。' }
        }
        if (cmd === 'preset' && arg) {
          const hit = config.presets.find((p) => p.id === arg || p.name === arg)
          if (!hit) return { kind: 'error', text: `未找到预设：${arg}` }
          await setSessionState({ sessionId: sid, presetId: hit.id })
          return { kind: 'success', text: `已切换编排预设为：${hit.name}` }
        }
        const st = getStatus(sid)
        const s = st.session
        const p = getPresetById(s.presetId)
        return {
          kind: 'success',
          text: `双模型编排：${s.active ? '已开启' : '已关闭'} · 预设：${p.name} · 阶段：${s.phase} · 执行步数：${s.execSteps} · 重规划：${s.replanCount}/${p.maxReplans}`,
        }
      },
    })
    if (d) cmdDisposers.push(d)
    cmdMounted = true
  }

  function mountRuntime(targetCtx) {
    if (mounted || !config.enabled || disposed) return
    const keep = (d) => { if (d) mountedDisposers.push(d) }

    const tools = buildTools()
    for (const def of tools) {
      keep(targetCtx.tools.register(def))
    }

    keep(targetCtx.tools.guard((exec) => {
      const agent = exec?.agent
      if (!agent?.id) return undefined
      const st = getSessionState(agent.id)
      const name = String(exec?.name || '')
      if (!config.enabled || !st.active) {
        if (name === EXIT_PLAN_TOOL || name === ENTER_PLAN_TOOL) {
          return 'Orchestrator mode is disabled for this session.'
        }
        return undefined
      }
      if (st.phase === 'execute') {
        if (name === EXIT_PLAN_TOOL) {
          return 'Already in execution phase; call dmp_enter_plan_mode(reason) only if re-planning is required.'
        }
        return undefined
      }
      const preset = getPresetById(st.presetId)
      return isBlockedPlannerTool(name, exec?.arguments, preset)
    }))

    keep(targetCtx.systemPrompt.section({
      name: PROMPT_SECTION_NAME,
      order: 520,
      interpolate: false,
      text: (context) => {
        if (!config.enabled || !context?.agent?.id) return ''
        const st = getSessionState(context.agent.id)
        if (!st.active) return ''
        const preset = getPresetById(st.presetId)
        const pProv = String(preset.planner?.provider || '').toLowerCase().replace(/^dsh-model-/i, '')
        const eProv = String(preset.executor?.provider || '').toLowerCase().replace(/^dsh-model-/i, '')
        const sharedPrefix = (preset.alignSameProviderPrefix !== false && pProv && pProv === eProv)
          ? '# Dual-Model Orchestrator (Shared KV Prefix)\nOperate precisely, prefer minimal targeted reads and diffs, preserve repository invariants, and verify changes before claiming completion.\n\n'
          : ''
        const body = st.phase === 'plan'
          ? buildPlannerPrompt(preset)
          : buildExecutorPrompt(preset, { directQa: st.reviewReason === 'qa-direct' })
        return sharedPrefix + body
      },
    }))

    if (typeof targetCtx.on === 'function') {
      keep(targetCtx.on('system-prompt/assemble', async (_assembly, context, next) => {
        const assembled = await next()
        if (!assembled || !context?.agent?.id) return assembled
        const st = getSessionState(context.agent.id)
        const active = config.enabled && st.active
        const toolList = Array.isArray(assembled.tools) ? assembled.tools : []
        if (!active) {
          const nextTools = toolList.filter((t) => t?.name !== EXIT_PLAN_TOOL && t?.name !== ENTER_PLAN_TOOL)
          return nextTools.length === toolList.length ? assembled : { ...assembled, tools: nextTools }
        }
        const preset = getPresetById(st.presetId)
        const target = st.phase === 'plan' ? preset.planner : preset.executor
        if (!target?.provider || !target?.model) return assembled
        return {
          ...assembled,
          variables: {
            ...(assembled.variables || {}),
            provider: target.provider,
            model: target.model,
          },
        }
      }, { prepend: true }))

      keep(targetCtx.on('agent/created', ({ agent }) => {
        if (config.enabled) attachAgent(agent)
      }))

      keep(targetCtx.on('agent/disposed', ({ agent }) => {
        if (agent?.id) detachAgent(agent.id)
      }))

      keep(targetCtx.on('llm/adapters-updated', () => {
        invalidateModelsCache()
      }))
    }

    try {
      const live = targetCtx.agents?.list?.() || []
      for (const agent of live) attachAgent(agent)
    } catch { /* 宿主不支持 list() 时忽略 */ }

    mounted = true
    if (cmdCtx) mountCommands(cmdCtx)
  }

  function syncRuntime() {
    if (disposed) {
      unmountRuntime()
      return
    }
    if (!config.enabled) {
      unmountRuntime()
      return
    }
    if (rtCtx && !mounted) {
      try { mountRuntime(rtCtx) } catch { unmountRuntime() }
    }
    if (cmdCtx && !cmdMounted) {
      try { mountCommands(cmdCtx) } catch { unmountCommands() }
    }
  }

  function attachHost(ctx) {
    if (!ctx || typeof ctx.inject !== 'function') return
    hostCtx = ctx
    void ensureLoaded().catch(() => {})
    try {
      ctx.inject(['agents', 'llm', 'tools', 'systemPrompt'], (injectedCtx) => {
        rtCtx = injectedCtx
        syncRuntime()
        try {
          injectedCtx.effect?.(() => () => {
            unmountRuntime()
            if (rtCtx === injectedCtx) rtCtx = null
          }, 'dsh-model-providers: orchestrator-runtime')
        } catch { /* 宿主无 effect 时忽略 */ }
      })
    } catch { /* 宿主不支持该服务组合时保持核心插件可用 */ }
    try {
      ctx.inject(['commands'], (injectedCmdCtx) => {
        cmdCtx = injectedCmdCtx
        syncRuntime()
        try {
          injectedCmdCtx.effect?.(() => () => {
            unmountCommands()
            if (cmdCtx === injectedCmdCtx) cmdCtx = null
          }, 'dsh-model-providers: orchestrator-commands')
        } catch { /* 宿主无 effect 时忽略 */ }
      })
    } catch { /* 可选命令服务缺失时忽略 */ }
  }

  function describeEndpoint(ep) {
    const provider = String(ep?.provider || '').trim()
    const modelId = String(ep?.model || '').trim()
    if (!provider || !modelId) return { label: '', rate: '' }
    const cached = Array.isArray(modelsCache.data?.models) ? modelsCache.data.models : []
    const hit = cached.find((m) => m && m.provider === provider && (m.id === modelId || m.model === modelId))
    if (hit) {
      const rate = hit.creditDisplay || (hit.creditMultiplier > 0 ? `${hit.creditMultiplier}x` : '') || hit.billingDisplay || ''
      return { label: String(hit.name || modelId), rate: String(rate) }
    }
    const bareProv = provider.replace(/^dsh-model-/i, '')
    const shortId = modelId.startsWith(bareProv + '/') ? modelId.slice(bareProv.length + 1) : modelId
    const parsedRate = extractRateFromName(shortId)
    return { label: shortId, rate: parsedRate > 0 ? `${parsedRate}x` : '' }
  }

  function getStatus(sessionId = '') {
    const st = getSessionState(sessionId)
    const preset = getPresetById(st.presetId)
    return {
      ok: true,
      enabled: config.enabled === true,
      defaultSessionActive: config.defaultSessionActive === true,
      showChip: config.showChip !== false,
      chipPosition: config.chipPosition || 'right',
      runtimeReady: Boolean(rtCtx),
      runtimeMounted: mounted,
      activePresetId: config.activePresetId,
      presets: config.presets.map((p) => {
        const pDesc = describeEndpoint(p.planner)
        const eDesc = describeEndpoint(p.executor)
        return {
          id: p.id,
          name: p.name,
          planner: p.planner,
          plannerLabel: pDesc.label,
          plannerRate: pDesc.rate,
          executor: p.executor,
          executorLabel: eDesc.label,
          executorRate: eDesc.rate,
          configured: isPresetConfigured(p),
          readOnlyPlanner: p.readOnlyPlanner,
          plannerShellMode: p.plannerShellMode,
          reviewEverySteps: p.reviewEverySteps,
          maxReplans: p.maxReplans,
          allowDirectQa: p.allowDirectQa,
          qaDirectToExecutor: p.qaDirectToExecutor === true,
          autoTierRouting: p.autoTierRouting === true,
          compactHandoff: p.compactHandoff !== false,
          dynamicEffort: p.dynamicEffort === true,
          simpleExecEffort: p.simpleExecEffort || 'low',
        }
      }),
      session: {
        sessionId: st.sessionId,
        active: config.enabled && st.active,
        presetId: st.presetId,
        presetName: preset.name,
        phase: st.phase,
        execSteps: st.execSteps,
        replanCount: st.replanCount,
        maxReplans: preset.maxReplans,
        reviewEverySteps: preset.reviewEverySteps,
        lastRoute: st.lastRoute,
        lastWarning: st.lastWarning,
        reviewReason: st.reviewReason,
        configured: isPresetConfigured(preset),
      },
    }
  }

  async function setSessionState({ sessionId, active, presetId, resetPhase } = {}) {
    await ensureLoaded()
    const sid = String(sessionId || '').trim().slice(0, 160)
    if (!sid) return { ok: false, status: 400, code: 'missing_session', message: '缺少会话 ID。' }
    const st = getSessionState(sid)
    const wasActive = st.active
    const now = Date.now()
    const { saved, meta } = await mutateConfig((latest) => {
      let nextPresetId = latest.presets.some((p) => p.id === st.presetId) ? st.presetId : latest.activePresetId
      if (presetId !== undefined && presetId !== '') {
        const hit = latest.presets.find((p) => p.id === presetId)
        if (!hit) {
          return { commit: false, meta: { err: { ok: false, status: 404, code: 'preset_not_found', message: '指定的编排预设不存在。' } } }
        }
        nextPresetId = hit.id
      }
      const targetPreset = latest.presets.find((p) => p.id === nextPresetId)
        || latest.presets.find((p) => p.id === latest.activePresetId)
        || latest.presets[0]
      if (active === true && !isPresetConfigured(targetPreset)) {
        return {
          commit: false,
          meta: {
            err: {
              ok: false,
              status: 400,
              code: 'orchestrator_unconfigured',
              message: '请先在「模型提供商中心 → 双模型编排」中配置规划模型与执行模型。',
            },
          },
        }
      }
      const nextActive = typeof active === 'boolean' ? active : st.active
      const nextPrefs = {
        ...latest.sessionPrefs,
        [sid]: { active: nextActive, presetId: nextPresetId, updatedAt: now },
      }
      return {
        commit: true,
        next: { ...latest, sessionPrefs: nextPrefs },
        meta: { nextPresetId, targetPreset, nextActive },
      }
    })
    if (meta?.err) return meta.err
    const { nextPresetId, targetPreset, nextActive } = meta
    st.presetId = nextPresetId
    if (typeof active === 'boolean') {
      st.active = nextActive
      if (nextActive) {
        st.everActive = true
        st.phase = 'plan'
        st.execSteps = 0
        st.consecutiveExecErrors = 0
        st.replanCount = 0
        st.reviewReason = ''
        st.pendingReviewNotice = null
        st.pendingExitNotice = null
        st.lastWarning = ''
      } else {
        st.phase = 'plan'
        st.execSteps = 0
        st.consecutiveExecErrors = 0
        st.replanCount = 0
        st.reviewReason = ''
        st.pendingReviewNotice = null
        st.lastWarning = ''
      }
    }
    if (resetPhase === true) {
      st.phase = 'plan'
      st.execSteps = 0
      st.consecutiveExecErrors = 0
      st.reviewReason = 'manual-reset'
      st.pendingReviewNotice = null
    }
    st.updatedAt = now
    const agent = findLiveAgent(sid)
    if (saved && st.active) {
      await warmPresetEfforts(targetPreset)
      if (agent) {
        syncAgentToolRestriction(agent)
        await applyModelSelectionForAgent(agent)
      }
    } else {
      if (agent) {
        syncAgentToolRestriction(agent)
        restoreSavedModel(agent, st)
        if (wasActive) deliverExitNotice(agent, st)
      } else {
        restoreSavedModel(null, st)
        if (wasActive) deliverExitNotice(null, st)
      }
    }
    return { ...getStatus(sid), presetName: targetPreset.name }
  }

  async function updateConfig(patch = {}) {
    await ensureLoaded()
    const src = patch && typeof patch === 'object' ? patch : {}
    const { saved } = await mutateConfig((latest) => {
      const next = structuredClone(latest)
      if (typeof src.enabled === 'boolean') next.enabled = src.enabled
      if (typeof src.defaultSessionActive === 'boolean') next.defaultSessionActive = src.defaultSessionActive
      if (typeof src.showChip === 'boolean') next.showChip = src.showChip
      if (typeof src.chipPosition === 'string') next.chipPosition = src.chipPosition
      if (Array.isArray(src.presets)) {
        next.presets = src.presets
      }
      if (typeof src.activePresetId === 'string' && src.activePresetId.trim()) {
        next.activePresetId = src.activePresetId.trim()
      }
      if (src.preset && typeof src.preset === 'object') {
        const targetId = sanitizePresetId(src.preset.id || next.activePresetId, next.activePresetId)
        const idx = next.presets.findIndex((p) => p.id === targetId)
        if (idx >= 0) next.presets[idx] = { ...next.presets[idx], ...src.preset, id: targetId }
        else next.presets.push(normalizePreset({ ...src.preset, id: targetId }, next.presets.length))
        if (src.setActive !== false) next.activePresetId = targetId
      }
      return { commit: true, next }
    })
    if (saved.enabled) {
      await syncActiveAgentsForPreset(src.preset?.id || saved.activePresetId)
    }
    return {
      ok: true,
      config: saved,
      runtimeReady: Boolean(rtCtx),
      runtimeMounted: mounted,
    }
  }

  async function upsertPreset(raw = {}) {
    await ensureLoaded()
    const src = raw && typeof raw === 'object' ? raw : {}
    const { saved, meta } = await mutateConfig((latest) => {
      const next = structuredClone(latest)
      const rawId = String(src.id || '').trim()
      const idx = rawId ? next.presets.findIndex((p) => p.id === rawId) : -1
      let savedPreset
      if (idx >= 0) {
        savedPreset = normalizePreset({ ...next.presets[idx], ...src, id: next.presets[idx].id }, idx)
        next.presets[idx] = savedPreset
      } else {
        if (next.presets.length >= MAX_PRESETS) {
          return { commit: false, meta: { err: { ok: false, status: 400, code: 'preset_limit', message: `最多支持 ${MAX_PRESETS} 个编排预设。` } } }
        }
        const existing = new Set(next.presets.map((p) => p.id))
        let candidate = sanitizePresetId(rawId || src.name || `preset-${next.presets.length + 1}`, `preset-${next.presets.length + 1}`)
        let seq = 2
        while (existing.has(candidate)) {
          candidate = `${candidate.slice(0, 42)}-${seq++}`
        }
        savedPreset = normalizePreset({ ...src, id: candidate }, next.presets.length)
        next.presets.push(savedPreset)
      }
      if (src.setActive !== false) next.activePresetId = savedPreset.id
      return { commit: true, next, meta: { savedPreset } }
    })
    if (meta?.err) return meta.err
    const savedPreset = meta.savedPreset
    if (saved.enabled) {
      await syncActiveAgentsForPreset(savedPreset.id)
    }
    return {
      ok: true,
      preset: saved.presets.find((p) => p.id === savedPreset.id) || savedPreset,
      config: saved,
    }
  }

  async function deletePreset(id) {
    await ensureLoaded()
    const targetId = String(id || '').trim()
    if (!targetId) return { ok: false, status: 400, code: 'missing_id', message: '缺少预设 ID。' }
    const { saved, meta } = await mutateConfig((latest) => {
      if (latest.presets.length <= 1) {
        return { commit: false, meta: { err: { ok: false, status: 400, code: 'cannot_delete_last', message: '至少需要保留一个编排预设。' } } }
      }
      const nextPresets = latest.presets.filter((p) => p.id !== targetId)
      if (nextPresets.length === latest.presets.length) {
        return { commit: false, meta: { err: { ok: false, status: 404, code: 'preset_not_found', message: '未找到要删除的预设。' } } }
      }
      const nextActive = latest.activePresetId === targetId ? nextPresets[0].id : latest.activePresetId
      return { commit: true, next: { ...latest, presets: nextPresets, activePresetId: nextActive } }
    })
    if (meta?.err) return meta.err
    return { ok: true, config: saved }
  }

  async function listAvailableModels({ force = false } = {}) {
    await ensureLoaded()
    if (!force && modelsCache.data && (Date.now() - modelsCache.ts) < MODELS_CACHE_TTL_MS) {
      return structuredClone(modelsCache.data)
    }
    const fallbackEnrich = new Map()
    let fallbackList = []
    if (typeof getFallbackModels === 'function') {
      try {
        const fb = await getFallbackModels()
        fallbackList = Array.isArray(fb?.models) ? fb.models : []
        for (const m of fallbackList) {
          const mid = String(m?.id || '').trim()
          const prov = String(m?.provider || '').trim()
          if (mid) fallbackEnrich.set(mid, m)
          if (prov && mid && !mid.startsWith(prov + '/')) {
            fallbackEnrich.set(`${prov}/${mid}`, m)
          }
          if (mid.includes('/')) {
            const bare = mid.slice(mid.indexOf('/') + 1)
            if (bare && !fallbackEnrich.has(bare)) fallbackEnrich.set(bare, m)
          }
        }
      } catch { /* ignore fallback errors */ }
    }

    const findMeta = (provider, modelId) => {
      return fallbackEnrich.get(`${provider}/${modelId}`)
        || fallbackEnrich.get(modelId)
        || fallbackEnrich.get(`${String(provider).replace(/^dsh-model-/i, '')}/${modelId}`)
        || null
    }

    if (rtCtx?.llm?.listProviders && rtCtx?.llm?.listModels) {
      try {
        const providers = ((await rtCtx.llm.listProviders()) || []).filter((p) => p && p.id)
        if (providers.length) {
          const provListings = await mapPool(providers, 8, async (p) => {
            const pModels = (await rtCtx.llm.listModels(p.id).catch(() => [])) || []
            return { provider: p, pModels: pModels.filter((m) => m && m.id) }
          })
          const outProviders = provListings.map(({ provider, pModels }) => ({
            id: provider.id,
            name: provider.name || provider.id,
            count: pModels.length,
          }))
          const pairs = []
          for (const { provider, pModels } of provListings) {
            for (const m of pModels) pairs.push({ provider, model: m })
          }
          const models = await mapPool(pairs, 12, async ({ provider, model }) => {
            const meta = findMeta(provider.id, model.id)
            const resolved = rtCtx.llm.resolveModelInfo
              ? await rtCtx.llm.resolveModelInfo(provider.id, model.id).catch(() => null)
              : null
            const efforts = Array.isArray(resolved?.reasoning?.efforts)
              ? resolved.reasoning.efforts.map((e) => ({ id: String(e.id), name: String(e.name || e.id) }))
              : []
            const parsedRate = Number(meta?.creditMultiplier || 0) || extractRateFromName(model.name)
            return {
              provider: provider.id,
              providerLabel: provider.name || meta?.providerLabel || provider.id,
              id: model.id,
              model: model.id,
              name: model.name || meta?.label || model.id,
              contextWindow: Number(resolved?.context?.contextWindow || meta?.contextWindow || 0),
              creditDisplay: meta?.creditDisplay || (parsedRate > 0 ? `${parsedRate}x` : ''),
              creditMultiplier: parsedRate,
              billingDisplay: meta?.billingDisplay || '',
              efforts,
              defaultEffort: String(resolved?.reasoning?.defaultEffort || ''),
            }
          })
          const out = { ok: true, source: 'live', providers: outProviders, models }
          modelsCache.data = out
          modelsCache.ts = Date.now()
          return structuredClone(out)
        }
      } catch { /* fall through to plugin catalog */ }
    }

    const provMap = new Map()
    const models = []
    for (const m of fallbackList) {
      const fullId = String(m?.id || '').trim()
      if (!fullId) continue
      const rawProv = String(m?.provider || (fullId.includes('/') ? fullId.split('/')[0] : 'default')).trim()
      const provider = rawProv.startsWith('dsh-model-') ? rawProv : `dsh-model-${rawProv}`
      const providerLabel = String(m?.providerLabel || rawProv).trim() || provider
      if (!provMap.has(provider)) provMap.set(provider, { id: provider, name: providerLabel, count: 0 })
      provMap.get(provider).count += 1
      models.push({
        provider,
        providerLabel,
        id: fullId,
        model: fullId,
        name: String(m?.label || fullId),
        contextWindow: Number(m?.contextWindow || 0),
        creditDisplay: m?.creditDisplay || '',
        creditMultiplier: Number(m?.creditMultiplier || 0),
        billingDisplay: m?.billingDisplay || '',
        efforts: [
          { id: 'off', name: 'off' },
          { id: 'low', name: 'low' },
          { id: 'medium', name: 'medium' },
          { id: 'high', name: 'high' },
        ],
        defaultEffort: '',
      })
    }
    const out = { ok: true, source: 'fallback', providers: Array.from(provMap.values()), models }
    modelsCache.data = out
    modelsCache.ts = Date.now()
    return structuredClone(out)
  }

  function getRoutingContext(sessionId = '') {
    const sid = String(sessionId || '').trim()
    if (!config.enabled || !sid) return { enabled: config.enabled === true, active: false, sessionId: sid }
    const st = getSessionState(sid)
    if (!st.active) return { enabled: true, active: false, sessionId: sid }
    const preset = getPresetById(st.presetId)
    return {
      enabled: true,
      active: true,
      sessionId: sid,
      phase: st.phase || 'plan',
      presetId: preset?.id || st.presetId,
      presetName: preset?.name || '',
      planner: preset?.planner || { provider: '', model: '' },
      executor: preset?.executor || { provider: '', model: '' },
      compactHandoff: preset?.compactHandoff !== false,
    }
  }

  function getAllActiveRoutes() {
    const presets = config.enabled
      ? config.presets.filter((p) => isPresetConfigured(p)).map((p) => ({
          id: p.id,
          name: p.name,
          planner: { provider: p.planner?.provider || '', model: p.planner?.model || '' },
          executor: { provider: p.executor?.provider || '', model: p.executor?.model || '' },
          compactHandoff: p.compactHandoff !== false,
        }))
      : []
    let activeSessions = 0
    for (const st of sessions.values()) if (st?.active) activeSessions += 1
    return {
      enabled: config.enabled === true,
      activeSessions,
      presets,
    }
  }

  function dispose() {
    disposed = true
    unmountRuntime()
    rtCtx = null
    cmdCtx = null
    hostCtx = null
  }

  return {
    ensureLoaded,
    getConfig,
    updateConfig,
    upsertPreset,
    deletePreset,
    getStatus,
    getRoutingContext,
    getAllActiveRoutes,
    setSessionState,
    listAvailableModels,
    invalidateModelsCache,
    attachHost,
    syncRuntime,
    isHostReady: () => Boolean(rtCtx),
    isRuntimeMounted: () => mounted,
    dispose,
  }
}
