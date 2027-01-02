// core/token-saver.js — 全链路省 Token 引擎（零第三方依赖、纯 Node.js ESM）
//
// 覆盖 6 大社区主流方法与对话级省流 + 低打扰提醒：
//   1) RTK 风格 CLI/工具输出预压缩（去 ANSI、重复行合并、保留报错/测试摘要/退出码）
//   2) Repo Map 轻量符号索引工具（dmp_repo_map，避免盲读几十个源文件）
//   3) LLMLingua 风格零 LLM 提取式预压缩（BM25/信息密度段落打分，不破坏静态前缀）
//   4) Observation Masking 旧工具输出折叠（仅折叠 N 轮之前的超长 role=tool 输出）
//   5) 精简表达模式（off / concise / caveman 静态字节稳定系统提示词）
//   6) 事实型外部记忆（dmp_fact_memo 本地 JSON 按需存取，替代背负超长历史）
//   + 工具 Schema 占用分析与按 MCP 前缀/描述精简、长对话(/compact)与前缀变动(KV 缓存)低频提醒、
//     以及 MEMORY.md / 全局规则文件只读审计。

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { withFileLock, readJsonSafe, writeJsonAtomic } from './store.js'

export const REPO_MAP_TOOL = 'dmp_repo_map'
export const FACT_MEMO_TOOL = 'dmp_fact_memo'
export const LAZY_SEARCH_TOOL = 'dmp_tool_search'
export const LAZY_CALL_TOOL = 'dmp_tool_call'
const PROMPT_SECTION_NAME = 'dsh-model-providers:token-saver'
const CONFIG_FILE = 'token-saver.json'
const MEMO_FILE = 'fact-memo.json'
const CHECKPOINTS_FILE = 'compact-checkpoints.json'
const STATS_FILE = 'token-saver-stats.json'
const MAX_MEMO_ITEMS = 200
const MAX_CHECKPOINTS = 20
const MAX_RAW_SNAPSHOTS = 8
const MAX_RAW_SNAPSHOT_CHARS = 1500000
const MAX_REPO_FILES = 400
const MAX_FILE_READ_BYTES = 200 * 1024
const CHECKPOINT_USER_PREFIX = '[会话历史检查点摘要'
const DEFAULT_LAZY_CORE_TOOLS = [
  'read', 'write', 'edit', 'str_replace_editor', 'bash', 'pwsh', 'shell', 'run_command',
  'glob', 'grep', 'ask_user_question', 'dmp_exit_plan_mode', 'dmp_enter_plan_mode',
  'dmp_inspect_image', 'dmp_web_search', 'dmp_web_fetch', 'dmp_repo_map', 'dmp_fact_memo',
]
const deepSlimCache = new WeakMap()

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', '.next', '.nuxt',
  'coverage', '__pycache__', '.venv', 'venv', 'target', '.cache', '.turbo', '.idea', '.vscode',
])

const CODE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.cs'])
const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'had',
  'not', 'but', 'you', 'your', 'can', 'will', 'would', 'should', 'could', 'into', 'about', 'there',
  'their', 'been', 'being', 'more', 'some', 'when', 'what', 'which', 'also', 'than', 'then', 'just',
  '的', '了', '和', '是', '在', '有', '我', '你', '他', '她', '它', '们', '这', '那', '就', '也', '都', '很', '为', '与', '或',
])

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g
const IMPORTANT_LOG_RE = /(?:error|err!|fail(?:ed|ure)?|exception|traceback|panic|fatal|assert|warn(?:ing)?|syntaxerror|typeerror|referenceerror|enoent|exit\s*code|timed?\s*out|passed|failed|total:|tests?:|✓|✗|×|✔|PASS|FAIL|ERR|WARN)/i
const PATH_HINT_RE = /(?:[A-Za-z]:\\|\/)?[\w.-]+(?:[\\/][\w.-]+)+\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|cs|json|ya?ml|md)(?::\d+(?::\d+)?)?/
const PATH_HINT_GLOBAL_RE = new RegExp(PATH_HINT_RE.source, 'g')
const MCP_GROUP_RE = /^mcp__([^_]+)__/
const GROUP_KEY_RE = /^[a-zA-Z0-9_.:-]{1,64}$/
const MAX_SESSIONS = 64
const toolSizeCache = new WeakMap()
const analyzeToolsCache = new Map()
const lazyProxyCache = new Map()
const TOOL_CACHE_MAX = 16

const CONCISE_PROMPT = [
  '## Output Efficiency (Concise Mode)',
  '- Skip greetings, filler, and restating the question.',
  '- Prefer bullet points, exact file paths, and unified diffs over long prose.',
  '- Read only targeted files/line ranges when paths or symbols are already named.',
].join('\n')

const CAVEMAN_PROMPT = [
  '## Output Efficiency (Ultra-Compact Mode)',
  '- Telegraphic style. Zero fluff, zero recap, no courtesy lines.',
  '- Output only: decision/root cause, exact file:line, diff/command, verification result.',
  '- Max 3–5 terse bullets unless code or full plan is requested.',
].join('\n')

const COD_PROMPT = [
  '## Thinking & Output Efficiency (Chain of Draft)',
  '- Keep intermediate reasoning drafts minimal: concise equations, symbols, or facts (<= 10 words per step).',
  '- Skip narrative filler, greetings, and restating the question.',
  '- Provide the final answer cleanly with exact file:line, diff/command, and verification outcome.',
].join('\n')

const COMPLEX_TASK_RE = /(?:architect|design|refactor|migrat|security|vuln|race\s*condition|deadlock|memory\s*leak|root\s*cause|traceback|stack\s*trace|typeerror|syntaxerror|referenceerror|exception|重构|架构|排查|根因|竞态|死锁|安全审计|内存泄漏|性能优化|多文件|全链路|设计方案)/i
const COMPLEX_TASK_GLOBAL_RE = new RegExp(COMPLEX_TASK_RE.source, 'gi')
const SIMPLE_TASK_RE = /(?:translate|翻译|润色|拼写|错别字|什么意思|怎么读|正则|regex|format|格式化|json|yaml|转成|汇总一句话|总结一句话|简短回答|你好|hi|hello)/i

function clampNum (raw, fallback, min, max) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function clampInt (raw, fallback, min, max) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function sha256Short (val) {
  return createHash('sha256').update(String(val || ''), 'utf8').digest('hex').slice(0, 16)
}

export function estimateTokens (text) {
  const s = String(text || '')
  if (!s) return 0
  let cjk = 0
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x2e80) cjk++
  }
  const ascii = s.length - cjk
  return Math.ceil(cjk * 0.75 + ascii * 0.27)
}

function cleanStringList (raw, max = 40) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const x of raw) {
    const s = String(x || '').trim().slice(0, 80)
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= max) break
  }
  return out
}

export function normalizeTokenSaverConfig (raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const conciseRaw = String(src.conciseMode || 'off').toLowerCase()
  const conciseMode = ['off', 'concise', 'caveman', 'cod'].includes(conciseRaw) ? conciseRaw : 'off'
  const cliRaw = String(src.cliCompressMode || 'off').toLowerCase()
  const cliCompressMode = cliRaw === 'smart' ? 'smart' : 'off'
  const obsRaw = String(src.obsMaskMode || 'off').toLowerCase()
  const obsMaskMode = obsRaw === 'fold-old' ? 'fold-old' : 'off'
  const obsStrategyRaw = String(src.obsMaskStrategy || 'block').toLowerCase()
  const obsMaskStrategy = obsStrategyRaw === 'sliding' ? 'sliding' : 'block'
  const toolPruneRaw = String(src.toolPruneMode || 'off').toLowerCase()
  const hasExplicitNew = src.toolFilterEnabled !== undefined || src.toolLazyEnabled !== undefined || src.toolSlimMode !== undefined
  const toolFilterEnabled = hasExplicitNew
    ? src.toolFilterEnabled === true
    : toolPruneRaw === 'filter-prefix'
  const toolLazyEnabled = hasExplicitNew
    ? src.toolLazyEnabled === true
    : toolPruneRaw === 'lazy-proxy'
  const slimRaw = String(src.toolSlimMode || 'off').toLowerCase()
  const toolSlimMode = hasExplicitNew
    ? (['off', 'safe-strip', 'deep-strip'].includes(slimRaw) ? slimRaw : 'off')
    : ((toolPruneRaw === 'safe-strip' || toolPruneRaw === 'deep-strip') ? toolPruneRaw : 'off')
  const toolPruneMode = toolLazyEnabled ? 'lazy-proxy' : (toolFilterEnabled ? 'filter-prefix' : toolSlimMode)
  const rawCore = Array.isArray(src.lazyCoreTools) ? cleanStringList(src.lazyCoreTools, 60) : []
  return {
    enabled: src.enabled !== undefined ? src.enabled === true : true,
    showChip: src.showChip === true,
    chipPosition: src.chipPosition === 'left' ? 'left' : 'right',
    conciseMode,
    cliCompressMode,
    cliCompressThresholdChars: clampInt(src.cliCompressThresholdChars, 2500, 600, 40000),
    obsMaskMode,
    obsMaskStrategy,
    obsBlockSize: clampInt(src.obsBlockSize, 4, 1, 20),
    obsKeepRecentTurns: clampInt(src.obsKeepRecentTurns, 3, 1, 12),
    obsMaskThresholdChars: clampInt(src.obsMaskThresholdChars, 2000, 400, 30000),
    cacheGuardEnabled: src.cacheGuardEnabled !== undefined ? src.cacheGuardEnabled !== false : true,
    cacheHitDiscountRatio: Number(clampNum(src.cacheHitDiscountRatio, 0.1, 0.05, 1.0).toFixed(2)),
    cachePaybackTurns: clampInt(src.cachePaybackTurns, 4, 1, 30),
    extractiveCompressEnabled: src.extractiveCompressEnabled === true,
    extractiveMaxChars: clampInt(src.extractiveMaxChars, 3200, 800, 20000),
    fileReadDedupEnabled: src.fileReadDedupEnabled === true,
    toolFilterEnabled,
    toolLazyEnabled,
    toolSlimMode,
    toolPruneMode,
    disabledToolPrefixes: cleanStringList(src.disabledToolPrefixes),
    lazyCoreTools: rawCore.length ? rawCore : DEFAULT_LAZY_CORE_TOOLS.slice(),
    lazyThreshold: clampInt(src.lazyThreshold, 25, 5, 200),
    pinToolOrder: src.pinToolOrder !== false,
    compactKeepRecentTurns: clampInt(src.compactKeepRecentTurns, 6, 2, 20),
    compactSummaryModel: String(src.compactSummaryModel || '').trim().slice(0, 160),
    compactAutoEnabled: src.compactAutoEnabled === true,
    compactAutoThresholdTokens: clampInt(src.compactAutoThresholdTokens, 80000, 20000, 250000),
    orchLinkEnabled: src.orchLinkEnabled !== undefined ? src.orchLinkEnabled !== false : true,
    telemetryEnabled: src.telemetryEnabled !== undefined ? src.telemetryEnabled !== false : true,
    enableRepoMapTool: src.enableRepoMapTool === true,
    enableFactMemoTool: src.enableFactMemoTool === true,
    routeHintEnabled: src.routeHintEnabled === true,
    sessionAlertEnabled: src.sessionAlertEnabled !== undefined ? src.sessionAlertEnabled !== false : true,
    sessionAlertTurnThreshold: clampInt(src.sessionAlertTurnThreshold, 20, 6, 200),
    sessionAlertTokenThreshold: clampInt(src.sessionAlertTokenThreshold, 60000, 8000, 300000),
    prefixAlertEnabled: src.prefixAlertEnabled !== undefined ? src.prefixAlertEnabled !== false : true,
    alertCooldownMin: clampInt(src.alertCooldownMin, 15, 2, 180),
  }
}

/* ───────── 1) RTK 风格 CLI / 工具输出预压缩 ───────── */

export function compressCliOutput (text, { thresholdChars = 2500, headLines = 12, tailLines = 16, maxImportant = 40 } = {}) {
  const raw = String(text || '')
  if (raw.length < thresholdChars) return { text: raw, changed: false, savedChars: 0 }

  // 去 ANSI 控制符、回车覆盖进度条
  const stripped = raw
    .replace(ANSI_RE, '')
    .split('\n')
    .map((line) => (line.includes('\r') ? line.split('\r').pop() : line))

  // 合并连续重复行
  const deduped = []
  let prev = null
  let repeat = 0
  const flushRepeat = () => {
    if (repeat > 0 && deduped.length) {
      deduped[deduped.length - 1] = `${prev}  ...(repeated ${repeat} more times)`
    }
    repeat = 0
  }
  for (const line of stripped) {
    const trimmed = line.replace(/\s+$/g, '')
    if (!trimmed && deduped.length && !deduped[deduped.length - 1]) continue
    if (trimmed === prev && trimmed.length > 0) {
      repeat++
      continue
    }
    flushRepeat()
    deduped.push(trimmed)
    prev = trimmed
  }
  flushRepeat()

  const joined = deduped.join('\n')
  if (deduped.length <= headLines + tailLines + 8) {
    const saved = Math.max(0, raw.length - joined.length)
    return { text: joined, changed: saved > 200, savedChars: saved }
  }

  const head = deduped.slice(0, headLines)
  const tailStart = Math.max(headLines, deduped.length - tailLines)
  const tail = deduped.slice(tailStart)
  const middle = deduped.slice(headLines, tailStart)
  const important = []
  for (let i = 0; i < middle.length && important.length < maxImportant; i++) {
    const line = middle[i]
    if (IMPORTANT_LOG_RE.test(line) || PATH_HINT_RE.test(line)) {
      important.push(line.slice(0, 260))
    }
  }
  const omitted = Math.max(0, middle.length - important.length)
  const parts = [
    ...head,
    ...(important.length ? ['', `[RTK 保留关键行 ${important.length} 条，省略噪音 ${omitted} 行]`, ...important] : ['', `[RTK 省略中间冗余输出 ${omitted} 行]`]),
    '',
    ...tail,
  ]
  const out = parts.join('\n')
  if (out.length >= raw.length - 120) return { text: raw, changed: false, savedChars: 0 }
  return { text: out, changed: true, savedChars: raw.length - out.length }
}

/* ───────── 2) LLMLingua 风格零 LLM 提取式预压缩（BM25/信息密度） ───────── */

function tokenizeForScore (text) {
  const s = String(text || '').toLowerCase()
  const words = s.match(/[a-z0-9_.-]{2,}|[\u4e00-\u9fff]{2,}/g) || []
  const out = []
  for (const w of words) {
    if (STOPWORDS.has(w)) continue
    out.push(w)
    if (/^[\u4e00-\u9fff]{4,}$/.test(w)) {
      for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2))
    }
  }
  return out
}

export function extractiveCompressText (text, query = '', maxChars = 3200) {
  const raw = String(text || '').trim()
  if (!raw || raw.length <= maxChars) return { text: raw, changed: false, savedChars: 0 }

  // 按双换行或 Markdown 标题切段，保留代码块完整性
  const chunks = []
  const parts = raw.split(/\n{2,}/)
  let inCode = false
  let buf = []
  for (const p of parts) {
    const t = p.trim()
    if (!t) continue
    const fences = (t.match(/```/g) || []).length
    if (inCode || fences % 2 === 1) {
      buf.push(t)
      if (fences % 2 === 1) inCode = !inCode
      if (!inCode) { chunks.push(buf.join('\n\n')); buf = [] }
      continue
    }
    chunks.push(t)
  }
  if (buf.length) chunks.push(buf.join('\n\n'))

  // 去重完全重复或高相似装饰段
  const seenHash = new Set()
  const uniq = []
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]
    const norm = c.toLowerCase().replace(/\s+/g, ' ').trim()
    if (norm.length < 4) continue
    const h = sha256Short(norm)
    if (seenHash.has(h)) continue
    seenHash.add(h)
    uniq.push({ idx: i, text: c, tokens: tokenizeForScore(c) })
  }
  if (!uniq.length) return { text: raw.slice(0, maxChars), changed: true, savedChars: raw.length - Math.min(raw.length, maxChars) }

  // 计算 IDF 与 BM25/信息密度得分
  const df = new Map()
  let totalLen = 0
  for (const u of uniq) {
    totalLen += u.tokens.length || 1
    for (const tok of new Set(u.tokens)) df.set(tok, (df.get(tok) || 0) + 1)
  }
  const avgDl = totalLen / Math.max(1, uniq.length)
  const qToks = [...new Set(tokenizeForScore(query))]
  const N = uniq.length

  const scored = uniq.map((u) => {
    let score = 0
    const tfMap = new Map()
    for (const t of u.tokens) tfMap.set(t, (tfMap.get(t) || 0) + 1)
    if (qToks.length) {
      for (const qt of qToks) {
        const tf = tfMap.get(qt) || 0
        if (!tf) continue
        const nq = df.get(qt) || 1
        const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5))
        const k1 = 1.2
        const b = 0.75
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (u.tokens.length / avgDl))))
      }
    } else {
      // 无 query 时按独特实词密度 + 信息标记打分
      score += (new Set(u.tokens).size / Math.sqrt(Math.max(1, u.text.length / 40)))
    }
    if (/^#{1,3}\s/.test(u.text)) score += 1.8
    if (/```|`[^`]+`/.test(u.text)) score += 1.2
    if (/\d+(?:\.\d+)?/.test(u.text)) score += 0.6
    if (/https?:\/\//i.test(u.text)) score += 0.4
    if (u.idx === 0) score += 1.5
    if (IMPORTANT_LOG_RE.test(u.text)) score += 1.0
    // 惩罚过长样板/版权/免责声明
    if (/copyright|all rights reserved|cookie policy|privacy policy|免责声明|版权所有/i.test(u.text)) score -= 4
    return { ...u, score }
  })

  const picked = []
  let used = 0
  const byScore = [...scored].sort((a, b) => b.score - a.score || a.idx - b.idx)
  for (const s of byScore) {
    const piece = s.text.length > Math.floor(maxChars * 0.65)
      ? s.text.slice(0, Math.floor(maxChars * 0.65)) + '…'
      : s.text
    if (used > 0 && used + piece.length + 2 > maxChars) continue
    picked.push({ idx: s.idx, text: piece })
    used += piece.length + 2
    if (used >= maxChars) break
  }
  picked.sort((a, b) => a.idx - b.idx)
  const out = picked.map((p) => p.text).join('\n\n')
  if (out.length >= raw.length - 80) return { text: raw, changed: false, savedChars: 0 }
  return { text: out, changed: true, savedChars: raw.length - out.length }
}

/* ───────── 2b) 重复读文件智能去重（零破前缀缓存，仅折叠尾部未改动重复读取） ───────── */

const FILE_READ_TOOL_RE = /^(?:read|read_file|view_file|cat|fs_read)$/i
const FILE_STAT_TTL_MS = 2000
const FILE_STAT_CACHE_MAX = 512
const fileStatCache = new Map()

export function extractReadFilePathsByCallId (messages) {
  const byCallId = new Map()
  for (const m of Array.isArray(messages) ? messages : []) {
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue
    for (const tc of m.tool_calls) {
      const id = String(tc?.id || '').trim()
      const name = String(tc?.function?.name || '').trim()
      if (!id || !FILE_READ_TOOL_RE.test(name)) continue
      try {
        const args = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : (tc.function.arguments || {})
        const fp = String(args.file_path || args.Path || args.path || args.filepath || '').trim()
        if (fp) byCallId.set(id, fp)
      } catch { /* ignore */ }
    }
  }
  return byCallId
}

export function deduplicateFileReadMessages (messages, { minChars = 600, statFn = statSync, skipBeforeIdx = 0 } = {}) {
  const list = Array.isArray(messages) ? messages : []
  if (list.length < 2) return { messages: list, changed: false, savedChars: 0, dedupCount: 0 }
  const callPaths = extractReadFilePathsByCallId(list)
  const seen = new Map() // hash -> { idx, path, sig }
  const seenByPath = new Map() // path -> { idx, hash, sig }
  let changed = false
  let savedChars = 0
  let dedupCount = 0

  const useCache = statFn === statSync
  const statSigSafe = (fp) => {
    if (!fp) return ''
    if (useCache) {
      const hit = fileStatCache.get(fp)
      if (hit && (Date.now() - hit.ts) < FILE_STAT_TTL_MS) {
        fileStatCache.delete(fp)
        fileStatCache.set(fp, hit)
        return hit.sig
      }
    }
    let sig = ''
    try {
      const st = statFn(fp)
      sig = `${st.mtimeMs}:${st.size}`
    } catch {
      sig = ''
    }
    if (useCache) {
      if (fileStatCache.has(fp)) fileStatCache.delete(fp)
      else if (fileStatCache.size >= FILE_STAT_CACHE_MAX) {
        const oldest = fileStatCache.keys().next().value
        if (oldest !== undefined) fileStatCache.delete(oldest)
      }
      fileStatCache.set(fp, { sig, ts: Date.now() })
    }
    return sig
  }

  const out = list.map((m, idx) => {
    if (!m || m.role !== 'tool') return m
    const txt = extractMessageText(m.content)
    if (!txt || txt.length < minChars || txt.startsWith('[与第 ') || txt.startsWith('[已折叠旧工具输出 ·')) return m
    const hash = sha256Short(txt)
    const callId = String(m.tool_call_id || '').trim()
    const filePath = callId ? (callPaths.get(callId) || '') : ''
    const curSig = filePath ? statSigSafe(filePath) : ''
    const prevByHash = seen.get(hash)
    const prevByPath = filePath ? seenByPath.get(filePath) : null
    // 判定：仅在内容哈希完全一致且（若磁盘路径可 stat）mtime+size 与此前一致时去重
    const diskUnchanged = !filePath || !curSig || !prevByHash?.sig || curSig === prevByHash.sig
    const canFold = idx >= skipBeforeIdx && prevByHash && diskUnchanged
      && (!prevByPath || prevByPath.hash === hash)

    if (canFold) {
      const placeholder = `[与第 ${prevByHash.idx + 1} 条消息${filePath ? `读取的 ${filePath}` : '工具输出'}内容完全一致，磁盘未修改 · 省 ${txt.length} 字]`
      if (placeholder.length < txt.length - 40) {
        savedChars += txt.length - placeholder.length
        dedupCount += 1
        changed = true
        return { ...m, content: placeholder }
      }
    }
    if (!prevByHash) seen.set(hash, { idx, path: filePath, sig: curSig })
    if (filePath) seenByPath.set(filePath, { idx, hash, sig: curSig })
    return m
  })
  return { messages: changed ? out : list, changed, savedChars, dedupCount }
}

/* ───────── 3) Observation Masking 旧工具输出折叠 ───────── */

function extractMessageText (content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n')
  }
  return ''
}

function makeFoldPlaceholder (txt) {
  const lines = txt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const firstLine = (lines[0] || '').slice(0, 120)
  const keyLine = lines.find((l, li) => li > 0 && (IMPORTANT_LOG_RE.test(l) || PATH_HINT_RE.test(l)))
  const digest = [firstLine, keyLine && keyLine !== firstLine ? keyLine.slice(0, 120) : ''].filter(Boolean).join(' | ')
  const hash = sha256Short(txt)
  return `[已折叠旧工具输出 · ${txt.length} 字符 · #${hash.slice(0, 6)}] ${digest || '(长文本已省略，如需原文请重新定向读取)'}`
}

export function foldOldToolOutputs (messages, {
  keepRecentTurns = 3,
  thresholdChars = 2000,
  strategy = 'sliding',
  blockSize = 4,
  anchoredMap = null,
} = {}) {
  if (!Array.isArray(messages) || !messages.length) {
    return { messages, folded: 0, savedChars: 0, newlyAnchored: [], blockTriggered: false, waitingCount: 0 }
  }
  const toolIndices = []
  const toolGroups = []
  let curGroup = null
  let hasToolCallIds = false
  for (let i = 0; i < messages.length; i++) {
    const role = messages[i]?.role
    if (role === 'tool') {
      toolIndices.push(i)
      if (messages[i]?.tool_call_id) hasToolCallIds = true
      if (!curGroup) {
        curGroup = []
        toolGroups.push(curGroup)
      }
      curGroup.push(i)
    } else if (role === 'user' || role === 'assistant') {
      curGroup = null
    }
  }
  let cutoffIdx = -1
  if (toolGroups.length > keepRecentTurns) {
    cutoffIdx = toolGroups[toolGroups.length - keepRecentTurns][0]
  } else if (toolGroups.length === 1 && !hasToolCallIds && toolIndices.length > keepRecentTurns) {
    // 兼容无 assistant/user 分隔且无 tool_call_id 的平铺测试输入
    cutoffIdx = toolIndices[toolIndices.length - keepRecentTurns]
  }
  if (cutoffIdx < 0) {
    return { messages, folded: 0, savedChars: 0, newlyAnchored: [], blockTriggered: false, waitingCount: 0 }
  }

  let folded = 0
  let savedChars = 0
  let replayed = 0
  const newlyAnchored = []
  const eligible = []
  let next = null

  for (const idx of toolIndices) {
    if (idx >= cutoffIdx) break
    const msg = messages[idx]
    const txt = extractMessageText(msg.content)
    if (!txt || txt.startsWith('[已折叠旧工具输出 ·')) continue
    const h = sha256Short(txt)
    if (anchoredMap && anchoredMap.has(h)) {
      const placeholder = anchoredMap.get(h)
      savedChars += Math.max(0, txt.length - placeholder.length)
      if (!next) next = messages.slice()
      next[idx] = { ...msg, content: placeholder }
      replayed += 1
      continue
    }
    if (txt.length >= thresholdChars) eligible.push({ idx, txt, hash: h })
  }

  const isBlock = strategy === 'block'
  const minBatch = Math.max(1, Number(blockSize) || 4)
  const shouldFoldNew = eligible.length > 0 && (!isBlock || eligible.length >= minBatch)
  if (shouldFoldNew) {
    if (!next) next = messages.slice()
    for (const item of eligible) {
      const placeholder = makeFoldPlaceholder(item.txt)
      savedChars += Math.max(0, item.txt.length - placeholder.length)
      folded += 1
      newlyAnchored.push({ hash: item.hash, placeholder })
      next[item.idx] = { ...next[item.idx], content: placeholder }
    }
  }
  const changed = replayed > 0 || folded > 0
  return {
    messages: changed ? next : messages,
    folded,
    savedChars,
    newlyAnchored,
    blockTriggered: isBlock && folded > 0,
    waitingCount: isBlock && !shouldFoldNew ? eligible.length : 0,
  }
}

export function evaluateCacheBreakEven ({
  prevMsgHashes = [],
  candidateMessages = [],
  discountRatio = 0.1,
  maxPaybackTurns = 4,
  cacheAlreadyBroken = false,
} = {}) {
  const prev = Array.isArray(prevMsgHashes) ? prevMsgHashes : []
  const cand = Array.isArray(candidateMessages) ? candidateMessages : []
  const r = clampNum(discountRatio, 0.1, 0.05, 1.0)
  const limitTurns = Math.max(1, Number(maxPaybackTurns) || 4)
  const candEntries = cand.map((m) => {
    const txt = extractMessageText(m?.content)
    return { role: String(m?.role || ''), hash: sha256Short(`${m?.role || ''}\0${txt}`), chars: txt.length }
  })
  let firstDiffIdx = prev.length
  const minLen = Math.min(prev.length, candEntries.length)
  for (let i = 0; i < minLen; i++) {
    if (prev[i].hash !== candEntries[i].hash) {
      firstDiffIdx = i
      break
    }
  }
  if (firstDiffIdx >= prev.length) {
    return {
      allow: true,
      retroactive: false,
      firstDiffIdx,
      breakTokens: 0,
      savedTokens: 0,
      penaltyTokens: 0,
      paybackTurns: 0,
      reason: 'new-tail-zero-break',
      nextHashes: candEntries,
    }
  }
  let prevTailChars = 0
  let candTailChars = 0
  for (let i = firstDiffIdx; i < prev.length; i++) prevTailChars += prev[i].chars || 0
  for (let i = firstDiffIdx; i < Math.min(candEntries.length, prev.length); i++) candTailChars += candEntries[i].chars || 0
  const savedChars = Math.max(0, prevTailChars - candTailChars)
  const breakTokens = Math.ceil(prevTailChars * 0.28)
  const savedTokens = Math.ceil(savedChars * 0.28)
  if (cacheAlreadyBroken) {
    return {
      allow: true,
      retroactive: true,
      firstDiffIdx,
      breakTokens,
      savedTokens,
      penaltyTokens: 0,
      paybackTurns: 0,
      reason: 'piggyback-prefix-reset',
      nextHashes: candEntries,
    }
  }
  // 本轮若强改历史：一次性失效成本 (U - S) - U * r = U * (1 - r) - S；后续每轮缓存节省 S * r
  const penaltyTokens = Math.round(breakTokens * (1 - r) - savedTokens)
  if (penaltyTokens <= 0) {
    return {
      allow: true,
      retroactive: true,
      firstDiffIdx,
      breakTokens,
      savedTokens,
      penaltyTokens: 0,
      paybackTurns: 0,
      reason: 'immediate-net-gain',
      nextHashes: candEntries,
    }
  }
  const perTurnSave = savedTokens * r
  const paybackTurns = perTurnSave > 0 ? Number((penaltyTokens / perTurnSave).toFixed(1)) : Infinity
  const allow = paybackTurns <= limitTurns
  return {
    allow,
    retroactive: true,
    firstDiffIdx,
    breakTokens,
    savedTokens,
    penaltyTokens,
    paybackTurns,
    reason: allow ? `payback-${paybackTurns}t` : `guard-blocked-${paybackTurns}t>${limitTurns}t`,
    nextHashes: candEntries,
  }
}

export function classifyPromptComplexity (text = '') {
  const s = String(text || '').trim()
  if (!s) return { tier: 'simple', score: 0, reasons: ['empty'], suggestedEffort: 'low' }
  let score = 0
  const reasons = []
  if (s.length > 600) { score += 2; reasons.push('long-prompt') }
  else if (s.length > 220) { score += 1; reasons.push('medium-prompt') }
  if (/```[\s\S]*```/.test(s)) { score += 2; reasons.push('code-block') }
  const paths = s.match(PATH_HINT_GLOBAL_RE) || []
  if (paths.length >= 2) { score += 2; reasons.push('multi-file') }
  else if (paths.length === 1) { score += 1; reasons.push('single-file') }
  const complexMatches = s.match(COMPLEX_TASK_GLOBAL_RE) || []
  const uniqueComplex = new Set(complexMatches.map((x) => x.toLowerCase()))
  if (uniqueComplex.size > 0) {
    score += Math.min(4, 2 + (uniqueComplex.size - 1))
    reasons.push(uniqueComplex.size > 1 ? `complex-keywords(${uniqueComplex.size})` : 'complex-keyword')
  }
  if (IMPORTANT_LOG_RE.test(s) && s.includes('\n')) { score += 2; reasons.push('error-log') }
  if (SIMPLE_TASK_RE.test(s) && s.length < 180) { score -= 2; reasons.push('simple-intent') }
  if (score <= 1) return { tier: 'simple', score, reasons, suggestedEffort: 'low' }
  if (score >= 4) return { tier: 'complex', score, reasons, suggestedEffort: 'high' }
  return { tier: 'standard', score, reasons, suggestedEffort: 'medium' }
}

/* ───────── 4) 工具 Schema 分析与安全精简 ───────── */

function lruGet (map, key) {
  if (!map.has(key)) return undefined
  const v = map.get(key)
  map.delete(key)
  map.set(key, v)
  return v
}

function lruSet (map, key, val, max = TOOL_CACHE_MAX) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, val)
}

function estimateJsonChars (val, depth = 0) {
  if (val === null || val === undefined) return 4
  const ty = typeof val
  if (ty === 'string') return val.length + 2
  if (ty === 'boolean') return val ? 4 : 5
  if (ty === 'number') return Number.isFinite(val) ? String(val).length : 4
  if (ty !== 'object' || depth > 16) return 2
  if (Array.isArray(val)) {
    let n = 2
    const len = val.length
    for (let i = 0; i < len; i++) {
      if (i > 0) n += 1
      n += estimateJsonChars(val[i], depth + 1)
    }
    return n
  }
  let n = 2
  let first = true
  for (const k in val) {
    if (!Object.prototype.hasOwnProperty.call(val, k)) continue
    const v = val[k]
    if (v === undefined || typeof v === 'function') continue
    if (!first) n += 1
    first = false
    n += k.length + 3 + estimateJsonChars(v, depth + 1)
  }
  return n
}

function hashJsonFast (val) {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  const mix = (code) => {
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= (code + 0x9e3779b9) | 0
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  const mixStr = (s) => {
    mix(s.length)
    for (let i = 0; i < s.length; i++) mix(s.charCodeAt(i))
  }
  const walk = (v, depth) => {
    if (v === null) { mix(11); return }
    if (v === undefined) { mix(12); return }
    const ty = typeof v
    if (ty === 'string') { mix(21); mixStr(v); return }
    if (ty === 'number') { mix(31); mixStr(String(v)); return }
    if (ty === 'boolean') { mix(v ? 41 : 42); return }
    if (ty !== 'object' || depth > 16) { mix(51); return }
    if (Array.isArray(v)) {
      mix(61); mix(v.length)
      for (let i = 0; i < v.length; i++) walk(v[i], depth + 1)
      mix(62)
      return
    }
    mix(71)
    for (const k in v) {
      if (!Object.prototype.hasOwnProperty.call(v, k)) continue
      const cv = v[k]
      if (cv === undefined || typeof cv === 'function') continue
      mixStr(k)
      walk(cv, depth + 1)
    }
    mix(72)
  }
  walk(val, 0)
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

function cachedToolSize (t) {
  if (!t || typeof t !== 'object') return 2
  const hit = toolSizeCache.get(t)
  if (hit !== undefined) return hit
  const sz = estimateJsonChars(t)
  toolSizeCache.set(t, sz)
  return sz
}

export function analyzeTools (tools) {
  const list = Array.isArray(tools) ? tools : []
  if (!list.length) return { count: 0, chars: 0, tokensEst: 0, topGroups: [] }
  const useCache = list.length >= 8
  const cacheKey = useCache ? hashJsonFast(list) : ''
  if (useCache) {
    const hit = lruGet(analyzeToolsCache, cacheKey)
    if (hit) return { ...hit, topGroups: hit.topGroups.slice() }
  }
  let totalChars = 0
  const groups = new Map()
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    const fn = t?.function || t
    const name = String(fn?.name || t?.name || 'unknown')
    const sz = cachedToolSize(t)
    totalChars += sz
    const mcpMatch = MCP_GROUP_RE.exec(name)
    const group = mcpMatch ? `mcp:${mcpMatch[1]}` : (name.startsWith('dmp_') ? 'dsh-model-providers' : 'builtin')
    let prev = groups.get(group)
    if (!prev) { prev = { group, count: 0, chars: 0 }; groups.set(group, prev) }
    prev.count += 1
    prev.chars += sz
  }
  const topGroups = Array.from(groups.values())
    .map((g) => ({ ...g, tokensEst: Math.ceil(g.chars * 0.28) }))
    .sort((a, b) => b.tokensEst - a.tokensEst)
    .slice(0, 12)
  const out = {
    count: list.length,
    chars: totalChars,
    tokensEst: Math.ceil(totalChars * 0.28),
    topGroups,
  }
  if (useCache) lruSet(analyzeToolsCache, cacheKey, out)
  return { ...out, topGroups: out.topGroups.slice() }
}

function trimDescShort (desc, maxLen = 140) {
  const s = String(desc || '').trim()
  if (!s) return ''
  if (s.length <= maxLen) return s
  const firstSent = s.split(/(?<=[。；.!?\n])\s*/)[0] || ''
  if (firstSent.length >= 16 && firstSent.length <= maxLen) return firstSent.trim()
  return s.slice(0, Math.max(20, maxLen - 1)).trim() + '…'
}

const STRIP_SCHEMA_KEYS = new Set(['title', 'examples', '$comment', '$schema', 'deprecated', 'readOnly', 'writeOnly'])

export function slimJsonSchemaNode (node, depth = 0, propName = '') {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) {
    let changed = false
    const arr = node.map((x) => {
      const next = slimJsonSchemaNode(x, depth + 1)
      if (next !== x) changed = true
      return next
    })
    return changed ? arr : node
  }
  let changed = false
  const out = {}
  for (const [k, v] of Object.entries(node)) {
    if (STRIP_SCHEMA_KEYS.has(k)) {
      changed = true
      continue
    }
    if (k === 'description' && typeof v === 'string') {
      const trimmed = v.trim()
      if (!trimmed) { changed = true; continue }
      const lowerP = String(propName || '').toLowerCase()
      const lowerD = trimmed.toLowerCase().replace(/[.\s]+$/g, '')
      if (depth > 0 && lowerP && (lowerD === lowerP || lowerD === `the ${lowerP}` || lowerD === `the ${lowerP} parameter`)) {
        changed = true
        continue
      }
      const nextDesc = trimDescShort(trimmed, depth === 0 ? 140 : 72)
      if (nextDesc !== v) changed = true
      out[k] = nextDesc
      continue
    }
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      let pChanged = false
      const nextProps = {}
      for (const [pk, pv] of Object.entries(v)) {
        const nextV = slimJsonSchemaNode(pv, depth + 1, pk)
        if (nextV !== pv) pChanged = true
        nextProps[pk] = nextV
      }
      if (pChanged) changed = true
      out[k] = pChanged ? nextProps : v
      continue
    }
    if (k === 'items' || k === 'anyOf' || k === 'oneOf' || k === 'allOf') {
      const nextV = slimJsonSchemaNode(v, depth + 1)
      if (nextV !== v) changed = true
      out[k] = nextV
      continue
    }
    out[k] = v
  }
  return changed ? out : node
}

function slimToolDeep (t) {
  if (!t || typeof t !== 'object') return { tool: t, savedChars: 0 }
  const cached = deepSlimCache.get(t)
  if (cached) return cached
  const origSz = cachedToolSize(t)
  let next = t
  if (t.function && typeof t.function === 'object') {
    const fn = t.function
    const nextDesc = typeof fn.description === 'string' ? trimDescShort(fn.description, 140) : fn.description
    const nextParams = fn.parameters ? slimJsonSchemaNode(fn.parameters, 0) : fn.parameters
    if (nextDesc !== fn.description || nextParams !== fn.parameters) {
      next = {
        ...t,
        function: {
          ...fn,
          ...(nextDesc !== undefined ? { description: nextDesc } : {}),
          ...(nextParams !== undefined ? { parameters: nextParams } : {}),
        },
      }
    }
  } else {
    const nextDesc = typeof t.description === 'string' ? trimDescShort(t.description, 140) : t.description
    const pKey = t.input_schema ? 'input_schema' : (t.parameters ? 'parameters' : '')
    const nextParams = pKey ? slimJsonSchemaNode(t[pKey], 0) : undefined
    if (nextDesc !== t.description || (pKey && nextParams !== t[pKey])) {
      next = {
        ...t,
        ...(nextDesc !== undefined ? { description: nextDesc } : {}),
        ...(pKey ? { [pKey]: nextParams } : {}),
      }
    }
  }
  const savedChars = next === t ? 0 : Math.max(0, origSz - estimateJsonChars(next))
  const res = { tool: next, savedChars }
  deepSlimCache.set(t, res)
  return res
}

export function pruneToolDefinitions (tools, { mode = 'off', disabledPrefixes = [] } = {}) {
  const list = Array.isArray(tools) ? tools : []
  if (mode === 'off' || mode === 'lazy-proxy' || !list.length) return { tools: list, removed: 0, savedChars: 0 }
  const prefixes = (Array.isArray(disabledPrefixes) ? disabledPrefixes : []).filter(Boolean)
  let removed = 0
  let savedChars = 0
  const out = []
  for (const t of list) {
    const fn = t?.function || t
    const name = String(fn?.name || t?.name || '')
    const isProxyBuiltin = name === LAZY_SEARCH_TOOL || name === LAZY_CALL_TOOL
    if (mode === 'filter-prefix' && !isProxyBuiltin && prefixes.some((p) => name.startsWith(p))) {
      removed += 1
      savedChars += cachedToolSize(t) + 1
      continue
    }
    if (mode === 'deep-strip' && !isProxyBuiltin) {
      const s = slimToolDeep(t)
      savedChars += s.savedChars
      out.push(s.tool)
      continue
    }
    if (mode === 'safe-strip' && !isProxyBuiltin && t && typeof t === 'object') {
      const srcTarget = t.function || t
      const desc = srcTarget?.description
      if (typeof desc === 'string' && desc.length > 180) {
        const firstSent = desc.split(/(?<=[。；.!?\n])\s*/)[0] || ''
        const nextDesc = (firstSent.length >= 24 && firstSent.length < 180 ? firstSent : desc.slice(0, 160) + '…').trim()
        if (nextDesc.length < desc.length) {
          savedChars += desc.length - nextDesc.length
          out.push(t.function ? { ...t, function: { ...t.function, description: nextDesc } } : { ...t, description: nextDesc })
          continue
        }
      }
    }
    out.push(t)
  }
  return { tools: out, removed, savedChars: Math.max(0, savedChars) }
}

/* ───────── 4b) Deferred Tools 延迟加载 + 网关透明代理 ───────── */

function getToolNameAndDesc (t) {
  const fn = t?.function || t
  return {
    name: String(fn?.name || t?.name || '').trim(),
    description: String(fn?.description || t?.description || '').trim(),
    parameters: fn?.parameters || t?.input_schema || t?.parameters || { type: 'object', properties: {} },
  }
}

export function buildLazyToolProxy (tools, { coreTools = DEFAULT_LAZY_CORE_TOOLS, threshold = 25, pinOrder = null, promotedTailNames = null } = {}) {
  const list = Array.isArray(tools) ? tools : []
  if (list.length < threshold) {
    return { active: false, tools: list, deferredMap: new Map(), catalogText: '', savedChars: 0, deferredCount: 0, coreCount: list.length }
  }
  const rawCores = (Array.isArray(coreTools) && coreTools.length ? coreTools : DEFAULT_LAZY_CORE_TOOLS).map((s) => String(s).trim()).filter(Boolean)
  const usePinning = (Array.isArray(pinOrder) && pinOrder.length > 0) || (Array.isArray(promotedTailNames) && promotedTailNames.length > 0)
  const cacheKey = usePinning ? '' : `${threshold}|${rawCores.join(',')}|${hashJsonFast(list)}`
  if (cacheKey) {
    const cached = lruGet(lazyProxyCache, cacheKey)
    if (cached) return cached
  }
  const coreSet = new Set(rawCores)
  const promotedSet = new Set(Array.isArray(promotedTailNames) ? promotedTailNames : [])
  const corePrefixes = []
  for (let i = 0; i < rawCores.length; i++) {
    const p = rawCores[i]
    if (p.endsWith('*')) corePrefixes.push(p.slice(0, -1))
  }
  const coreList = []
  const promotedMap = new Map()
  const deferredList = []
  const deferredMap = new Map()
  let origChars = 0
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    const info = getToolNameAndDesc(t)
    if (!info.name || info.name === LAZY_SEARCH_TOOL || info.name === LAZY_CALL_TOOL) continue
    origChars += cachedToolSize(t) + 1
    let isCore = info.name.startsWith('dmp_') || coreSet.has(info.name)
    if (!isCore && corePrefixes.length) {
      for (let j = 0; j < corePrefixes.length; j++) {
        if (info.name.startsWith(corePrefixes[j])) { isCore = true; break }
      }
    }
    if (isCore) {
      coreList.push(t)
    } else if (promotedSet.has(info.name)) {
      promotedMap.set(info.name, t)
    } else {
      deferredList.push({ info, raw: t })
      deferredMap.set(info.name, {
        name: info.name,
        description: trimDescShort(info.description, 160),
        parameters: slimJsonSchemaNode(info.parameters, 0),
        summary: trimDescShort(info.description, 40),
      })
    }
  }
  if (deferredList.length < 3) {
    const inactive = { active: false, tools: list, deferredMap: new Map(), catalogText: '', savedChars: 0, deferredCount: 0, coreCount: list.length }
    if (cacheKey) lruSet(lazyProxyCache, cacheKey, inactive)
    return inactive
  }
  if (Array.isArray(pinOrder) && pinOrder.length > 0) {
    const orderIdx = new Map(pinOrder.map((n, i) => [n, i]))
    coreList.sort((a, b) => {
      const ia = orderIdx.has(getToolNameAndDesc(a).name) ? orderIdx.get(getToolNameAndDesc(a).name) : 9999
      const ib = orderIdx.has(getToolNameAndDesc(b).name) ? orderIdx.get(getToolNameAndDesc(b).name) : 9999
      return ia - ib
    })
  }
  const promotedTail = []
  if (Array.isArray(promotedTailNames) && promotedTailNames.length > 0) {
    for (const nm of promotedTailNames) {
      if (promotedMap.has(nm)) promotedTail.push(promotedMap.get(nm))
    }
  }
  deferredList.sort((a, b) => a.info.name.localeCompare(b.info.name))
  const grouped = new Map()
  for (const d of deferredList) {
    const mcpMatch = /^mcp__([^_]+)__(.+)$/.exec(d.info.name)
    const grp = mcpMatch ? `mcp:${mcpMatch[1]}` : 'other'
    const shortName = mcpMatch ? mcpMatch[2] : d.info.name
    if (!grouped.has(grp)) grouped.set(grp, [])
    grouped.get(grp).push({ full: d.info.name, shortName, sum: trimDescShort(d.info.description, 32) })
  }
  const catLines = [
    `[Deferred Tool Catalog — ${deferredList.length} tools hibernated to save tokens]`,
    `To use any tool listed below: (1) call ${LAZY_SEARCH_TOOL}({ query }) first to inspect its exact parameter schema, then (2) call ${LAZY_CALL_TOOL}({ name, arguments }) with the FULL tool name.`,
  ]
  for (const [grp, items] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (grp.startsWith('mcp:')) {
      const prefix = `mcp__${grp.slice(4)}__`
      catLines.push(`- ${grp} (prefix "${prefix}", ${items.length}): ${items.map((x) => x.shortName).join(', ')}`)
    } else {
      catLines.push(`- other (${items.length}): ${items.map((x) => x.full).join(', ')}`)
    }
  }
  const catalogText = catLines.join('\n')
  const searchToolDef = {
    type: 'function',
    function: {
      name: LAZY_SEARCH_TOOL,
      description: 'Search hibernated tools by keyword or MCP prefix and return their full JSON Schema parameters before invoking them via dmp_tool_call.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: 'Tool name, prefix, or capability keywords.' },
          limit: { type: 'integer', description: 'Max schemas to return (default 6, max 12).' },
        },
        required: ['query'],
      },
    },
  }
  const callToolDef = {
    type: 'function',
    function: {
      name: LAZY_CALL_TOOL,
      description: 'Invoke a hibernated tool from the Deferred Tool Catalog by exact full name and JSON arguments object.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', description: 'Exact full name of the hibernated tool.' },
          arguments: { type: 'object', description: 'Arguments object matching the tool schema.' },
        },
        required: ['name', 'arguments'],
      },
    },
  }
  const proxyTools = [...coreList, searchToolDef, callToolDef, ...promotedTail]
  let newChars = catalogText.length
  for (let i = 0; i < proxyTools.length; i++) newChars += cachedToolSize(proxyTools[i]) + 1
  const out = {
    active: true,
    tools: proxyTools,
    deferredMap,
    catalogText,
    savedChars: Math.max(0, origChars - newChars),
    deferredCount: deferredList.length,
    coreCount: coreList.length,
    promotedCount: promotedTail.length,
  }
  if (cacheKey) lruSet(lazyProxyCache, cacheKey, out)
  return out
}

export function searchDeferredTools (deferredMap, query = '', limit = 6) {
  if (!(deferredMap instanceof Map) || !deferredMap.size) return { ok: true, tools: [] }
  const q = String(query || '').trim().toLowerCase()
  const maxN = Math.max(1, Math.min(12, Number(limit) || 6))
  const toks = tokenizeForScore(q)
  const scored = []
  for (const item of deferredMap.values()) {
    const nameL = item.name.toLowerCase()
    const hay = `${nameL} ${item.description.toLowerCase()}`
    let score = 0
    if (!q) score = 1
    else {
      if (nameL === q) score += 20
      else if (nameL.includes(q)) score += 10
      else if (hay.includes(q)) score += 5
      for (const tok of toks) {
        if (nameL.includes(tok)) score += 4
        else if (hay.includes(tok)) score += 1
      }
    }
    if (score > 0) scored.push({ item, score })
  }
  scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
  return {
    ok: true,
    tools: scored.slice(0, maxN).map((x) => ({
      name: x.item.name,
      description: x.item.description,
      parameters: x.item.parameters,
    })),
  }
}

export function foldDeferredHistoryCalls (messages, deferredMap) {
  if (!Array.isArray(messages) || !(deferredMap instanceof Map) || !deferredMap.size) return messages
  let changed = false
  const out = messages.map((m) => {
    if (!m || m.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) return m
    let tcChanged = false
    const nextCalls = m.tool_calls.map((tc) => {
      const fnName = tc?.function?.name
      if (!fnName || !deferredMap.has(fnName)) return tc
      tcChanged = true
      let parsedArgs = {}
      try {
        const raw = tc.function.arguments
        parsedArgs = typeof raw === 'string' ? (raw.trim() ? JSON.parse(raw) : {}) : (raw || {})
      } catch { parsedArgs = {} }
      return {
        ...tc,
        function: {
          name: LAZY_CALL_TOOL,
          arguments: JSON.stringify({ name: fnName, arguments: parsedArgs }),
        },
      }
    })
    if (!tcChanged) return m
    changed = true
    return { ...m, tool_calls: nextCalls }
  })
  return changed ? out : messages
}

function unwrapProxyToolCall (rawArgsStr, deferredMap) {
  try {
    const obj = typeof rawArgsStr === 'string' ? JSON.parse(rawArgsStr || '{}') : (rawArgsStr || {})
    const realName = String(obj?.name || '').trim()
    if (!realName || !deferredMap.has(realName)) return null
    const argsObj = (obj?.arguments && typeof obj.arguments === 'object') ? obj.arguments : {}
    return { name: realName, arguments: JSON.stringify(argsObj) }
  } catch {
    return null
  }
}

export function translateLazyToolCallsJson (jsonObj, deferredMap) {
  if (!jsonObj || typeof jsonObj !== 'object' || !(deferredMap instanceof Map) || !deferredMap.size) {
    return { body: jsonObj, searchCalls: [], translated: 0 }
  }
  const choice = Array.isArray(jsonObj.choices) ? jsonObj.choices[0] : null
  const tcs = choice?.message?.tool_calls
  if (!Array.isArray(tcs) || !tcs.length) return { body: jsonObj, searchCalls: [], translated: 0 }
  const searchCalls = []
  let translated = 0
  const nextCalls = tcs.map((tc) => {
    const fnName = tc?.function?.name
    if (fnName === LAZY_SEARCH_TOOL) {
      let args = {}
      try { args = JSON.parse(tc.function.arguments || '{}') } catch { args = {} }
      searchCalls.push({ id: tc.id || `call_${sha256Short(Math.random())}`, args })
      return tc
    }
    if (fnName === LAZY_CALL_TOOL) {
      const real = unwrapProxyToolCall(tc.function.arguments, deferredMap)
      if (real) {
        translated += 1
        return { ...tc, function: { name: real.name, arguments: real.arguments } }
      }
    }
    return tc
  })
  if (!translated && !searchCalls.length) return { body: jsonObj, searchCalls: [], translated: 0 }
  const nextBody = {
    ...jsonObj,
    choices: jsonObj.choices.map((c, idx) => idx === 0 ? { ...c, message: { ...c.message, tool_calls: nextCalls } } : c),
  }
  return { body: nextBody, searchCalls, translated }
}

export function createLazyToolStreamTranslator (deferredMap) {
  const slots = new Map() // index -> { id, type, name, argsBuf, buffered, heldChunks }
  const searchCalls = []
  let translated = 0
  let baseMeta = { id: '', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: '' }
  let pendingFinish = null

  const materializeBuffered = () => {
    const out = []
    for (const [idx, s] of [...slots.entries()].sort((a, b) => a[0] - b[0])) {
      if (!s.buffered) continue
      if (s.name === LAZY_SEARCH_TOOL) {
        let args = {}
        try { args = JSON.parse(s.argsBuf || '{}') } catch { args = {} }
        searchCalls.push({ id: s.id || `call_search_${idx}`, args })
        s.buffered = false
        s.heldChunks.length = 0
        continue
      }
      if (s.name === LAZY_CALL_TOOL) {
        const real = unwrapProxyToolCall(s.argsBuf, deferredMap)
        if (real) {
          translated += 1
          out.push(`data: ${JSON.stringify({
            ...baseMeta,
            choices: [{ index: 0, delta: { tool_calls: [{ index: idx, id: s.id, type: s.type || 'function', function: { name: real.name, arguments: real.arguments } }] }, finish_reason: null }],
          })}\n\n`)
          s.buffered = false
          s.heldChunks.length = 0
          continue
        }
      }
      // Fallback: flush raw held chunks if unparseable / unknown tool
      out.push(`data: ${JSON.stringify({
        ...baseMeta,
        choices: [{ index: 0, delta: { tool_calls: [{ index: idx, id: s.id, type: s.type || 'function', function: { name: s.name, arguments: s.argsBuf } }] }, finish_reason: null }],
      })}\n\n`)
      s.buffered = false
      s.heldChunks.length = 0
    }
    return out
  }

  return {
    pushChunk (chunk) {
      if (!chunk || typeof chunk !== 'object') return []
      if (chunk.id) baseMeta.id = chunk.id
      if (chunk.created) baseMeta.created = chunk.created
      if (chunk.model) baseMeta.model = chunk.model
      const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null
      if (!choice) return [`data: ${JSON.stringify(chunk)}\n\n`]
      const deltaTcs = choice.delta?.tool_calls
      let passthrough = true
      if (Array.isArray(deltaTcs) && deltaTcs.length) {
        const keepTcs = []
        for (const tc of deltaTcs) {
          const idx = Number.isInteger(tc.index) ? tc.index : 0
          let s = slots.get(idx)
          if (!s) {
            s = { id: '', type: 'function', name: '', argsBuf: '', buffered: false, heldChunks: [] }
            slots.set(idx, s)
          }
          if (tc.id) s.id = tc.id
          if (tc.type) s.type = tc.type
          if (tc.function?.name) s.name += tc.function.name
          if (tc.function?.arguments) s.argsBuf += tc.function.arguments
          const couldBeLazy = s.name.length > 0 && (LAZY_CALL_TOOL.startsWith(s.name) || LAZY_SEARCH_TOOL.startsWith(s.name))
          if (couldBeLazy) {
            s.buffered = true
            s.heldChunks.push(tc)
          } else {
            if (s.buffered) {
              s.buffered = false
              if (s.heldChunks.length) {
                keepTcs.push(...s.heldChunks)
                s.heldChunks.length = 0
              }
            }
            keepTcs.push(tc)
          }
        }
        if (keepTcs.length !== deltaTcs.length) {
          const hasOtherDelta = choice.delta?.content || choice.delta?.reasoning_content || choice.delta?.role
          if (!keepTcs.length && !hasOtherDelta && !choice.finish_reason) passthrough = false
          else {
            const nextDelta = { ...choice.delta }
            if (keepTcs.length) nextDelta.tool_calls = keepTcs
            else delete nextDelta.tool_calls
            chunk = { ...chunk, choices: [{ ...choice, delta: nextDelta }] }
          }
        }
      }
      const frames = []
      if (choice.finish_reason) {
        if (passthrough && (choice.delta && Object.keys(choice.delta).length)) {
          frames.push(`data: ${JSON.stringify({ ...chunk, choices: [{ ...choice, finish_reason: null }] })}\n\n`)
        }
        const materialized = materializeBuffered()
        if (searchCalls.length) {
          pendingFinish = choice.finish_reason
          return frames
        }
        frames.push(...materialized)
        frames.push(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }] })}\n\n`)
        return frames
      }
      if (passthrough) frames.push(`data: ${JSON.stringify(chunk)}\n\n`)
      return frames
    },
    finish () {
      const frames = materializeBuffered()
      if (pendingFinish && !searchCalls.length) {
        frames.push(`data: ${JSON.stringify({ ...baseMeta, choices: [{ index: 0, delta: {}, finish_reason: pendingFinish }] })}\n\n`)
        pendingFinish = null
      }
      return frames
    },
    getSearchCalls: () => searchCalls.slice(),
    getTranslatedCount: () => translated,
  }
}

/* ───────── 4c) 网关级 Compact 检查点切分与本地兜底摘要 ───────── */

export function splitMessagesForCompact (messages, keepRecentTurns = 6) {
  const list = Array.isArray(messages) ? messages : []
  let sysEnd = 0
  while (sysEnd < list.length && (list[sysEnd]?.role === 'system' || list[sysEnd]?.role === 'developer')) {
    sysEnd += 1
  }
  const body = list.slice(sysEnd)
  const userIndices = []
  for (let i = 0; i < body.length; i++) {
    if (body[i]?.role === 'user') userIndices.push(i)
  }
  const keepCount = Math.max(2, Number(keepRecentTurns) || 6)
  if (userIndices.length <= keepCount) {
    return { canCompact: false, systemMessages: list.slice(0, sysEnd), earlyMessages: [], keptMessages: body, cutCount: sysEnd }
  }
  const splitInBody = userIndices[userIndices.length - keepCount]
  const early = body.slice(0, splitInBody)
  const kept = body.slice(splitInBody)
  return {
    canCompact: early.length >= 2,
    systemMessages: list.slice(0, sysEnd),
    earlyMessages: early,
    keptMessages: kept,
    cutCount: sysEnd + splitInBody,
  }
}

export function buildLocalExtractiveCheckpoint (earlyMessages, maxChars = 2400) {
  const userReqs = []
  const filePaths = new Set()
  const keyLines = []
  for (const m of (Array.isArray(earlyMessages) ? earlyMessages : [])) {
    const txt = extractMessageText(m?.content).trim()
    if (!txt) continue
    const paths = txt.match(PATH_HINT_GLOBAL_RE) || []
    for (const p of paths) if (filePaths.size < 20) filePaths.add(p)
    if (m.role === 'user' && !txt.startsWith(CHECKPOINT_USER_PREFIX)) {
      userReqs.push(`- ${txt.replace(/\s+/g, ' ').slice(0, 140)}`)
    } else if (m.role === 'assistant' || m.role === 'tool') {
      for (const ln of txt.split(/\r?\n/)) {
        const t = ln.trim()
        if (t && t.length > 10 && IMPORTANT_LOG_RE.test(t) && keyLines.length < 18) {
          keyLines.push(`- ${t.slice(0, 140)}`)
        }
      }
    }
  }
  const parts = ['### 早期对话摘要检查点（本地提取兜底）']
  if (userReqs.length) parts.push('**历史用户需求：**\n' + userReqs.slice(-10).join('\n'))
  if (filePaths.size) parts.push('**涉及文件：**\n' + [...filePaths].map((p) => `- \`${p}\``).join('\n'))
  if (keyLines.length) parts.push('**关键报错 / 结论线索：**\n' + keyLines.slice(-10).join('\n'))
  const out = parts.join('\n\n')
  return out.length > maxChars ? out.slice(0, maxChars) + '…' : out
}

function normModelToken (m) {
  return String(m || '').trim().toLowerCase().replace(/^dsh-model-/i, '')
}

function matchesEndpointModel (reqModel, ep) {
  if (!reqModel || !ep?.model) return false
  const r = normModelToken(reqModel)
  const m = normModelToken(ep.model)
  const p = normModelToken(ep.provider)
  if (!r || !m) return false
  if (r === m || r === `${p}/${m}`) return true
  const rTail = r.includes('/') ? r.split('/').pop() : r
  const mTail = m.includes('/') ? m.split('/').pop() : m
  if (rTail === mTail) {
    if (!p || !r.includes('/')) return true
    const rProv = r.split('/')[0]
    if (rProv === p || p.startsWith(rProv) || rProv.startsWith(p)) return true
  }
  return false
}

/* ───────── 5) Repo Map 轻量符号索引（零依赖） ───────── */

const SYMBOL_RES = [
  /^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/,
  /^\s*export\s+(?:default\s+)?class\s+([A-Za-z0-9_$]+)/,
  /^\s*export\s+(?:const|let|var|type|interface|enum)\s+([A-Za-z0-9_$]+)/,
  /^\s*(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/,
  /^\s*class\s+([A-Za-z0-9_$]+)\b/,
  /^\s*def\s+([A-Za-z0-9_]+)\s*\(/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z0-9_]+)\s*\(/,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)/,
  /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z0-9_]+)/,
]

const repoScanCache = new Map()
const MAX_REPO_SCAN_CACHE = 2000
const REL_IMPORT_RE = /(?:from\s+['"](\.[^'"]+)['"]|require\s*\(\s*['"](\.[^'"]+)['"]\s*\))/g

export function clearRepoMapCache () {
  repoScanCache.clear()
}

function resolveRelImport (fromRel, spec, relSet) {
  const clean = String(spec || '').split('?')[0].split('#')[0]
  if (!clean.startsWith('.')) return ''
  const parts = fromRel.split('/')
  parts.pop()
  for (const seg of clean.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  const base = parts.join('/')
  const cands = [base, `${base}.js`, `${base}.mjs`, `${base}.ts`, `${base}.tsx`, `${base}.jsx`, `${base}/index.js`, `${base}/index.ts`]
  for (const c of cands) {
    if (relSet.has(c)) return c
  }
  return ''
}

export function buildRepoMap (rootDir, { maxFiles = 120, maxSymbolsPerFile = 12, maxChars = 6000 } = {}) {
  const root = resolve(String(rootDir || '.'))
  if (!existsSync(root)) return { ok: false, error: `目录不存在：${root}`, map: '', files: 0, symbols: 0, cachedFiles: 0 }
  const limitFiles = Math.max(10, Math.min(MAX_REPO_FILES, Number(maxFiles) || 120))
  const collected = []
  let cachedFiles = 0

  const walk = (dir) => {
    if (collected.length >= limitFiles * 2) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { return }
    for (const ent of entries) {
      if (collected.length >= limitFiles * 2) return
      if (ent.name.startsWith('.') && ent.name !== '.env.example') continue
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue
        walk(full)
        continue
      }
      if (!ent.isFile()) continue
      const ext = extname(ent.name).toLowerCase()
      if (!CODE_EXTS.has(ext)) continue
      let st
      try { st = statSync(full) } catch { continue }
      if (st.size > MAX_FILE_READ_BYTES) continue
      const rel = relative(root, full).split(sep).join('/')
      const cached = repoScanCache.get(full)
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        cachedFiles += 1
        collected.push({ full, rel, syms: cached.syms, relImports: cached.relImports })
        continue
      }
      let text = ''
      try { text = readFileSync(full, 'utf8') } catch { continue }
      const syms = []
      const seen = new Set()
      for (const line of text.split(/\r?\n/)) {
        for (const rx of SYMBOL_RES) {
          const m = rx.exec(line)
          if (m && m[1] && !seen.has(m[1])) {
            seen.add(m[1])
            syms.push(m[1])
            break
          }
        }
        if (syms.length >= maxSymbolsPerFile) break
      }
      const relImports = []
      const seenImp = new Set()
      REL_IMPORT_RE.lastIndex = 0
      let im
      while ((im = REL_IMPORT_RE.exec(text)) !== null) {
        const spec = im[1] || im[2] || ''
        if (spec && !seenImp.has(spec)) {
          seenImp.add(spec)
          relImports.push(spec)
        }
      }
      if (repoScanCache.size >= MAX_REPO_SCAN_CACHE) {
        const oldest = repoScanCache.keys().next().value
        if (oldest !== undefined) repoScanCache.delete(oldest)
      }
      repoScanCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, syms, relImports })
      collected.push({ full, rel, syms, relImports })
    }
  }
  walk(root)

  // 计算 import-graph 被引用中心度（PageRank 轻量近似：in-degree 提权）
  const relSet = new Set(collected.map((c) => c.rel))
  const inDegree = new Map()
  for (const item of collected) {
    for (const spec of item.relImports) {
      const target = resolveRelImport(item.rel, spec, relSet)
      if (target && target !== item.rel) {
        inDegree.set(target, (inDegree.get(target) || 0) + 1)
      }
    }
  }
  collected.sort((a, b) => {
    const da = (inDegree.get(a.rel) || 0) * 10 + (/(?:^|\/)(?:index|main|app|core)\.[a-z]+$/i.test(a.rel) ? 3 : 0) - a.rel.split('/').length
    const db = (inDegree.get(b.rel) || 0) * 10 + (/(?:^|\/)(?:index|main|app|core)\.[a-z]+$/i.test(b.rel) ? 3 : 0) - b.rel.split('/').length
    return (db - da) || a.rel.localeCompare(b.rel)
  })

  const lines = []
  let fileCount = 0
  let symCount = 0
  let usedChars = 0
  for (const item of collected) {
    if (fileCount >= limitFiles || usedChars >= maxChars) break
    const entry = item.syms.length ? `${item.rel}: ${item.syms.join(', ')}` : item.rel
    if (usedChars + entry.length + 1 > maxChars) break
    lines.push(entry)
    usedChars += entry.length + 1
    fileCount += 1
    symCount += item.syms.length
  }
  return { ok: true, root, map: lines.join('\n'), files: fileCount, symbols: symCount, cachedFiles }
}

/* ───────── 6) MEMORY.md / 全局规则文件只读审计 ───────── */

export async function auditContextFiles ({ dshHome = '', workspaceDir = '' } = {}) {
  const candidates = []
  if (dshHome) {
    candidates.push({ label: 'prompt-inject.md', path: join(dshHome, 'prompt-inject.md') })
    candidates.push({ label: 'memories/USER.md', path: join(dshHome, 'memories', 'USER.md') })
    candidates.push({ label: 'memories/MEMORY.md', path: join(dshHome, 'memories', 'MEMORY.md') })
    candidates.push({ label: 'AGENTS.md', path: join(dshHome, 'AGENTS.md') })
  }
  if (workspaceDir) {
    for (const f of ['AGENTS.md', 'CLAUDE.md', 'MEMORY.md', '.cursorrules']) {
      candidates.push({ label: `workspace/${f}`, path: join(workspaceDir, f) })
    }
  }
  const files = []
  const seen = new Set()
  for (const c of candidates) {
    const full = resolve(c.path)
    if (seen.has(full) || !existsSync(full)) continue
    seen.add(full)
    try {
      const content = await readFile(full, 'utf8')
      const lineCount = content ? content.split(/\r?\n/).length : 0
      const bytes = Buffer.byteLength(content, 'utf8')
      const tokensEst = estimateTokens(content)
      files.push({
        label: c.label,
        path: full,
        lines: lineCount,
        bytes,
        tokensEst,
        bloat: lineCount > 100 || bytes > 4096,
      })
    } catch { /* ignore unreadable */ }
  }
  const totalTokens = files.reduce((s, f) => s + f.tokensEst, 0)
  return { ok: true, files, totalTokens, bloatedCount: files.filter((f) => f.bloat).length }
}

/* ───────── 控制器工厂 ───────── */

export function toolGroupOfName (name) {
  const s = String(name || 'unknown')
  const mcpMatch = MCP_GROUP_RE.exec(s)
  if (mcpMatch) return `mcp:${mcpMatch[1]}`
  if (s.startsWith('dmp_')) return 'dsh-model-providers'
  return 'builtin'
}

export function createEmptyProfile () {
  return {
    samples: 0,
    tokens: { tools: 0, system: 0, toolOutputs: 0, history: 0, images: 0 },
    totalTurnsSum: 0,
    longSessions: 0,
    longToolOutputMsgs: 0,
    noisyToolOutputMsgs: 0,
    imageBlocks: 0,
    toolGroups: {},
    updatedAt: 0,
  }
}

export function buildOptimizationReport (profile, config = {}, stats = {}) {
  const p = profile && typeof profile === 'object' ? profile : createEmptyProfile()
  const tok = p.tokens && typeof p.tokens === 'object' ? p.tokens : {}
  const tTools = Number(tok.tools) || 0
  const tSys = Number(tok.system) || 0
  const tOut = Number(tok.toolOutputs) || 0
  const tHist = Number(tok.history) || 0
  const tImg = Number(tok.images) || 0
  const totalTokens = tTools + tSys + tOut + tHist + tImg
  const samples = Number(p.samples) || 0
  const pctOf = (v) => (totalTokens > 0 ? Number(((v / totalTokens) * 100).toFixed(1)) : 0)
  const avgOf = (v) => (samples > 0 ? Math.round(v / samples) : 0)

  const breakdown = [
    { key: 'tools', tokens: tTools, avgPerReq: avgOf(tTools), pct: pctOf(tTools) },
    { key: 'toolOutputs', tokens: tOut, avgPerReq: avgOf(tOut), pct: pctOf(tOut) },
    { key: 'history', tokens: tHist, avgPerReq: avgOf(tHist), pct: pctOf(tHist) },
    { key: 'system', tokens: tSys, avgPerReq: avgOf(tSys), pct: pctOf(tSys) },
    { key: 'images', tokens: tImg, avgPerReq: avgOf(tImg), pct: pctOf(tImg) },
  ]
  const avgTurns = samples > 0 ? Number(((Number(p.totalTurnsSum) || 0) / samples).toFixed(1)) : 0
  const longSessionRatioPct = samples > 0 ? Math.round(((Number(p.longSessions) || 0) / samples) * 100) : 0
  const disabledSet = new Set(Array.isArray(config.disabledToolPrefixes) ? config.disabledToolPrefixes : [])

  const unusedMcpGroups = []
  for (const [group, rawG] of Object.entries(p.toolGroups || {})) {
    if (!group.startsWith('mcp:') || !rawG || typeof rawG !== 'object') continue
    const seenReqs = Number(rawG.seenReqs) || 0
    const tokensSum = Number(rawG.tokensSum) || 0
    const callsCount = Number(rawG.callsCount) || 0
    if (seenReqs < 1) continue
    const avgTokensPerReq = Math.round(tokensSum / seenReqs)
    if (avgTokensPerReq < 200) continue
    if (!(callsCount === 0 || callsCount / seenReqs < 0.05)) continue
    const prefix = `mcp__${group.slice(4)}__`
    unusedMcpGroups.push({
      group,
      prefix,
      avgTokensPerReq,
      lastCount: Number(rawG.lastCount) || 0,
      seenReqs,
      callsCount,
      sharePct: pctOf(tokensSum),
      alreadyFiltered: disabledSet.has(prefix),
    })
  }
  unusedMcpGroups.sort((a, b) => (b.avgTokensPerReq * b.seenReqs) - (a.avgTokensPerReq * a.seenReqs))
  const topUnused = unusedMcpGroups.slice(0, 8)

  const recommendations = []
  if (samples > 0 && totalTokens > 0) {
    const toolsPct = pctOf(tTools)
    const toolOutputsPct = pctOf(tOut)
    const historyPct = pctOf(tHist)
    const systemPct = pctOf(tSys)
    const imagesPct = pctOf(tImg)
    const avgToolsTokens = avgOf(tTools)
    const avgSysTokens = avgOf(tSys)

    if (toolsPct >= 25 || avgToolsTokens >= 8000) {
      if (!config.toolLazyEnabled && (stats.lastToolsCount || 0) >= 25) {
        recommendations.push({
          id: 'enable_lazy_deep',
          title: '开启「按需休眠代理」+「深度无损瘦身」',
          reason: `工具 Schema 占总输入 ${toolsPct}%（均 ~${avgToolsTokens} Token/次），非核心工具可休眠成极简清单。`,
          estSavePct: Math.min(75, Math.max(10, Math.round(toolsPct * 0.8))),
          riskKind: 'tool_lazy_on',
          actionType: 'patch',
          patch: { toolLazyEnabled: true, toolSlimMode: 'deep-strip' },
        })
      } else if (config.toolSlimMode !== 'deep-strip') {
        recommendations.push({
          id: 'enable_deep_slim',
          title: '开启工具「深度无损瘦身」',
          reason: `工具 Schema 占总输入 ${toolsPct}%（均 ~${avgToolsTokens} Token/次），剔除冗长示例与重复注释可立减约 35%–50%。`,
          estSavePct: Math.min(45, Math.max(8, Math.round(toolsPct * 0.42))),
          riskKind: 'tool_prune_on',
          actionType: 'patch',
          patch: { toolSlimMode: 'deep-strip' },
        })
      }
    }

    const unfiltered = topUnused.filter((g) => !g.alreadyFiltered)
    const unusedShare = unfiltered.reduce((s, g) => s + g.sharePct, 0)
    const unusedAvg = unfiltered.reduce((s, g) => s + g.avgTokensPerReq, 0)
    if (unfiltered.length > 0 && (unusedShare >= 8 || unusedAvg >= 1500)) {
      recommendations.push({
        id: 'filter_unused_mcp',
        title: `过滤 ${unfiltered.length} 个零使用高占用 MCP 分组`,
        reason: `历史样本中几乎未调用，但合计每轮占用约 ~${unusedAvg} Token（占 ${unusedShare.toFixed(1)}%）。`,
        estSavePct: Math.min(60, Math.max(5, Math.round(unusedShare))),
        riskKind: 'tool_prune_on',
        actionType: 'add_prefixes',
        prefixes: unfiltered.slice(0, 5).map((g) => g.prefix),
        patch: { toolFilterEnabled: true },
      })
    }

    if (toolOutputsPct >= 25 || (Number(p.longToolOutputMsgs) || 0) >= 3) {
      if (config.cliCompressMode !== 'smart' || config.obsMaskMode !== 'fold-old') {
        recommendations.push({
          id: 'enable_rtk_obs',
          title: '开启「RTK 日志预压缩」+「分块锚点旧输出折叠」',
          reason: `工具返回占 ${toolOutputsPct}%（累计长输出 ${p.longToolOutputMsgs || 0} 条 / 噪音日志 ${p.noisyToolOutputMsgs || 0} 条）。`,
          estSavePct: Math.min(50, Math.max(8, Math.round(toolOutputsPct * 0.55))),
          riskKind: 'obs_mask_on',
          actionType: 'patch',
          patch: { cliCompressMode: 'smart', obsMaskMode: 'fold-old', obsMaskStrategy: 'block', cacheGuardEnabled: true },
        })
      }
    }

    if (historyPct >= 42 || avgTurns >= 16 || longSessionRatioPct >= 30) {
      if (!config.enableFactMemoTool || (config.sessionAlertTurnThreshold || 20) > 16) {
        recommendations.push({
          id: 'tune_long_history',
          title: '长对话优化：启用 dmp_fact_memo 并提前提醒 Compact',
          reason: `历史对话占 ${historyPct}%（平均 ${avgTurns} 轮，长对话占比 ${longSessionRatioPct}%）。`,
          estSavePct: Math.min(45, Math.max(8, Math.round(historyPct * 0.45))),
          riskKind: 'mount_tool_on',
          actionType: 'patch',
          patch: { sessionAlertEnabled: true, sessionAlertTurnThreshold: 16, enableFactMemoTool: true },
        })
      }
    }

    if (systemPct >= 14 || avgSysTokens >= 3500) {
      recommendations.push({
        id: 'audit_system_rules',
        title: '扫描并精简 MEMORY.md / 全局规则文件',
        reason: `系统提示与固定规则占 ${systemPct}%（均 ~${avgSysTokens} Token/次），建议控制在 50–100 行。`,
        estSavePct: Math.min(25, Math.max(5, Math.round(systemPct * 0.45))),
        riskKind: '',
        actionType: 'run_audit',
        patch: null,
      })
    }

    if (imagesPct >= 10 || (Number(p.imageBlocks) || 0) >= 3) {
      recommendations.push({
        id: 'vision_ocr_tip',
        title: '发图较频繁：建议在「视觉桥接」开启 OCR 优先 + 原图压缩',
        reason: `累计检测到 ${p.imageBlocks || 0} 次图片输入块，文字截图走本机 OCR 可大幅省 Token。`,
        estSavePct: Math.min(30, Math.max(5, Math.round(imagesPct * 0.6))),
        riskKind: '',
        actionType: 'hint',
        patch: null,
      })
    }

    recommendations.sort((a, b) => b.estSavePct - a.estSavePct)
  }

  return {
    samples,
    totalTokens,
    breakdown,
    avgTurns,
    longSessionRatioPct,
    longToolOutputMsgs: Number(p.longToolOutputMsgs) || 0,
    noisyToolOutputMsgs: Number(p.noisyToolOutputMsgs) || 0,
    imageBlocks: Number(p.imageBlocks) || 0,
    unusedMcpGroups: topUnused,
    recommendations: recommendations.slice(0, 4),
    updatedAt: Number(p.updatedAt) || 0,
  }
}

export function createTokenSaver ({
  modelHome,
  dshHome = '',
  getGatewayTarget = null,
  getOrchestratorContext = null,
  getOrchestratorSummary = null,
} = {}) {
  const cfgPath = modelHome ? join(modelHome, CONFIG_FILE) : ''
  const memoPath = modelHome ? join(modelHome, MEMO_FILE) : ''
  const cpPath = modelHome ? join(modelHome, CHECKPOINTS_FILE) : ''
  const statsPath = modelHome ? join(modelHome, STATS_FILE) : ''
  let config = normalizeTokenSaverConfig({})
  let loaded = false
  let memoLoaded = false
  let cpLoaded = false
  let memoItems = []
  const checkpoints = new Map() // sessionKey -> checkpoint object
  let disposed = false
  let statsDirty = false
  let statsSaveTimer = null
  let profile = createEmptyProfile()

  let rtCtx = null
  let promptMounted = false
  let repoMapMounted = false
  let factMemoMounted = false
  const mountedDisposers = []

  const sessions = new Map() // sessionKey -> { turns, prefixHash, modelLaneHashes, lastModel, lastToolsCount, prevMsgHashes, foldedMap, compressedCache, deferredMap, lastRawMessages, lastEstTokens, lastToolsTokensEst, autoCompactInFlight, lastAlertAt }
  const stats = {
    requestsSeen: 0,
    inputTokensBeforeEst: 0,
    savedCharsTotal: 0,
    savedTokensEst: 0,
    savedRatioPct: 0,
    lastInputTokensBeforeEst: 0,
    lastSavedTokensEst: 0,
    lastSavedRatioPct: 0,
    cliCompressed: 0,
    obsFolded: 0,
    blocksFolded: 0,
    cacheGuardBlocked: 0,
    cacheSavedEstTokens: 0,
    lastCacheDecision: null,
    lastRouteHint: null,
    extractiveCompressed: 0,
    fileReadDedupCount: 0,
    toolsRemoved: 0,
    schemaSlimSavedChars: 0,
    lazyProxyActiveCount: 0,
    lazyDeferredCount: 0,
    lazyToolSearches: 0,
    lazyProxyCalls: 0,
    orchSwitchesSuppressed: 0,
    compactCount: 0,
    lastToolsCount: 0,
    lastToolsTokensEst: 0,
    lastTopToolGroups: [],
    prefixChanges: 0,
    sessionAlerts: 0,
    prefixAlerts: 0,
    lastAt: 0,
  }
  const activeAlerts = [] // { id, kind: 'session'|'prefix'|'route', message, hint, sessionKey, ts, dismissed }

  const PERSISTED_STAT_KEYS = [
    'requestsSeen', 'inputTokensBeforeEst', 'savedCharsTotal', 'savedTokensEst',
    'cliCompressed', 'obsFolded', 'blocksFolded', 'cacheGuardBlocked', 'cacheSavedEstTokens',
    'extractiveCompressed', 'fileReadDedupCount', 'toolsRemoved', 'schemaSlimSavedChars',
    'lazyProxyActiveCount', 'lazyDeferredCount', 'lazyToolSearches', 'lazyProxyCalls',
    'orchSwitchesSuppressed', 'compactCount', 'lastToolsCount', 'lastToolsTokensEst',
    'lastInputTokensBeforeEst', 'lastSavedTokensEst', 'lastSavedRatioPct',
    'prefixChanges', 'sessionAlerts', 'prefixAlerts', 'lastAt',
  ]

  function computeSavedRatioPct (saved, before) {
    if (!saved || !before || before <= 0) return 0
    return Number(Math.min(99.9, (saved / Math.max(before, saved)) * 100).toFixed(1))
  }

  function hydrateStatsSync () {
    if (!statsPath || !existsSync(statsPath)) return
    try {
      const doc = JSON.parse(readFileSync(statsPath, 'utf8'))
      const src = doc?.stats
      if (!src || typeof src !== 'object') return
      for (const k of PERSISTED_STAT_KEYS) {
        const v = Number(src[k])
        if (Number.isFinite(v) && v >= 0) stats[k] = v
      }
      if (Array.isArray(src.lastTopToolGroups)) stats.lastTopToolGroups = src.lastTopToolGroups.slice(0, 12)
      if (src.lastCacheDecision && typeof src.lastCacheDecision === 'object') stats.lastCacheDecision = src.lastCacheDecision
      if (src.lastRouteHint && typeof src.lastRouteHint === 'object') stats.lastRouteHint = src.lastRouteHint
      stats.savedRatioPct = computeSavedRatioPct(stats.savedTokensEst, stats.inputTokensBeforeEst)
      const prof = doc?.profile
      if (prof && typeof prof === 'object') {
        const nextP = createEmptyProfile()
        const numOr0 = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0)
        nextP.samples = numOr0(prof.samples)
        nextP.totalTurnsSum = numOr0(prof.totalTurnsSum)
        nextP.longSessions = numOr0(prof.longSessions)
        nextP.longToolOutputMsgs = numOr0(prof.longToolOutputMsgs)
        nextP.noisyToolOutputMsgs = numOr0(prof.noisyToolOutputMsgs)
        nextP.imageBlocks = numOr0(prof.imageBlocks)
        nextP.updatedAt = numOr0(prof.updatedAt)
        if (prof.tokens && typeof prof.tokens === 'object') {
          for (const tk of ['tools', 'system', 'toolOutputs', 'history', 'images']) {
            nextP.tokens[tk] = numOr0(prof.tokens[tk])
          }
        }
        if (prof.toolGroups && typeof prof.toolGroups === 'object') {
          for (const [gk, gv] of Object.entries(prof.toolGroups).slice(0, 40)) {
            if (!gv || typeof gv !== 'object' || !GROUP_KEY_RE.test(gk)) continue
            nextP.toolGroups[gk] = {
              tokensSum: numOr0(gv.tokensSum),
              seenReqs: numOr0(gv.seenReqs),
              lastCount: numOr0(gv.lastCount),
              lastTokensEst: numOr0(gv.lastTokensEst),
              callsCount: numOr0(gv.callsCount),
            }
          }
        }
        profile = nextP
      }
    } catch { /* ignore unreadable/corrupt stats file */ }
  }

  function snapshotStats () {
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      stats: {
        ...stats,
        savedRatioPct: computeSavedRatioPct(stats.savedTokensEst, stats.inputTokensBeforeEst),
        lastTopToolGroups: stats.lastTopToolGroups.slice(0, 12),
      },
      profile: {
        ...profile,
        tokens: { ...profile.tokens },
        toolGroups: { ...profile.toolGroups },
      },
    }
  }

  async function persistStatsNow () {
    if (statsSaveTimer) { clearTimeout(statsSaveTimer); statsSaveTimer = null }
    if (!statsPath || !modelHome) return
    statsDirty = false
    try {
      if (!existsSync(modelHome)) return
      await withFileLock(modelHome, async () => {
        if (!existsSync(modelHome)) return
        await writeJsonAtomic(statsPath, snapshotStats(), { keepBak: false, indent: 0 })
      })
    } catch { /* ignore write errors if home removed */ }
  }

  function persistStatsSync () {
    if (!statsPath || !modelHome || !statsDirty) return
    statsDirty = false
    try {
      if (!existsSync(modelHome)) return
      const tmp = `${statsPath}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(snapshotStats()), 'utf8')
      renameSync(tmp, statsPath)
    } catch { /* ignore */ }
  }

  function scheduleSaveStats () {
    statsDirty = true
    if (!statsPath || !modelHome || disposed) return
    if (statsSaveTimer) return
    statsSaveTimer = setTimeout(() => {
      statsSaveTimer = null
      void persistStatsNow().catch(() => {})
    }, 1500)
    statsSaveTimer.unref?.()
  }

  hydrateStatsSync()

  function disposeList (list) {
    while (list.length) {
      const d = list.pop()
      try {
        if (typeof d === 'function') d()
        else d?.dispose?.()
      } catch { /* ignore */ }
    }
  }

  async function ensureLoaded () {
    if (loaded) return config
    if (cfgPath) {
      const doc = await readJsonSafe(cfgPath, null)
      if (doc && typeof doc === 'object') config = normalizeTokenSaverConfig(doc)
    }
    loaded = true
    await ensureCheckpointsLoaded()
    syncRuntime()
    return config
  }

  async function ensureCheckpointsLoaded () {
    if (cpLoaded) return checkpoints
    if (cpPath) {
      const doc = await readJsonSafe(cpPath, null)
      if (doc && typeof doc === 'object' && doc.items && typeof doc.items === 'object') {
        for (const [k, v] of Object.entries(doc.items).slice(0, MAX_CHECKPOINTS)) {
          if (v && typeof v === 'object' && v.summaryText) checkpoints.set(k, v)
        }
      }
    }
    cpLoaded = true
    return checkpoints
  }

  async function persistCheckpoints () {
    if (!cpPath || !modelHome) return
    const items = {}
    const entries = [...checkpoints.entries()].sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0)).slice(0, MAX_CHECKPOINTS)
    for (const [k, v] of entries) items[k] = v
    await withFileLock(modelHome, async () => {
      await writeJsonAtomic(cpPath, { version: 1, updatedAt: new Date().toISOString(), items }, { keepBak: false, indent: 0 })
    })
  }

  async function ensureMemoLoaded () {
    if (memoLoaded) return memoItems
    if (memoPath) {
      const doc = await readJsonSafe(memoPath, null)
      memoItems = Array.isArray(doc?.items) ? doc.items.slice(0, MAX_MEMO_ITEMS) : []
    }
    memoLoaded = true
    return memoItems
  }

  async function persistMemo () {
    if (!memoPath || !modelHome) return
    await withFileLock(modelHome, async () => {
      await writeJsonAtomic(memoPath, { version: 1, updatedAt: new Date().toISOString(), items: memoItems }, { keepBak: false })
    })
  }

  async function saveMemo ({ key, value, tags = [] } = {}) {
    await ensureMemoLoaded()
    const k = String(key || '').trim().slice(0, 80)
    const v = String(value || '').trim().slice(0, 1200)
    if (!k || !v) return { ok: false, error: 'key 与 value 不能为空' }
    const cleanTags = cleanStringList(tags, 8)
    const now = Date.now()
    const idx = memoItems.findIndex((x) => x.key === k)
    const item = { key: k, value: v, tags: cleanTags, updatedAt: now }
    if (idx >= 0) memoItems[idx] = item
    else {
      memoItems.unshift(item)
      if (memoItems.length > MAX_MEMO_ITEMS) memoItems = memoItems.slice(0, MAX_MEMO_ITEMS)
    }
    await persistMemo()
    return { ok: true, item, count: memoItems.length }
  }

  async function searchMemo (query = '', limit = 8) {
    await ensureMemoLoaded()
    const q = String(query || '').trim().toLowerCase()
    if (!q) return { ok: true, items: memoItems.slice(0, limit) }
    const toks = tokenizeForScore(q)
    const scored = memoItems.map((it) => {
      const hay = `${it.key} ${it.value} ${(it.tags || []).join(' ')}`.toLowerCase()
      let s = hay.includes(q) ? 5 : 0
      for (const tok of toks) if (hay.includes(tok)) s += 1
      return { it, s }
    }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s || b.it.updatedAt - a.it.updatedAt)
    return { ok: true, items: scored.slice(0, limit).map((x) => x.it) }
  }

  async function deleteMemo (key) {
    await ensureMemoLoaded()
    const k = String(key || '').trim()
    const before = memoItems.length
    memoItems = memoItems.filter((x) => x.key !== k)
    if (memoItems.length !== before) await persistMemo()
    return { ok: true, removed: before - memoItems.length, count: memoItems.length }
  }

  function ensureSession (sessionKey) {
    let st = sessions.get(sessionKey)
    if (st) {
      // LRU refresh
      sessions.delete(sessionKey)
      sessions.set(sessionKey, st)
      return st
    }
    st = {
      turns: 0,
      prefixHash: '',
      modelLaneHashes: new Map(),
      lastModel: '',
      lastToolsCount: 0,
      lastToolsTokensEst: 0,
      lastEstTokens: 0,
      lastRawMessages: null,
      lastCheckpointId: '',
      prevMsgHashes: [],
      foldedMap: new Map(),
      compressedCache: new Map(),
      deferredMap: new Map(),
      pinnedCoreOrder: null,
      promotedTailTools: [],
      seenToolCallIds: new Set(),
      autoCompactInFlight: false,
      lastAlertAt: { session: 0, prefix: 0, route: 0 },
      updatedAt: Date.now(),
    }
    sessions.set(sessionKey, st)
    if (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value
      if (oldest !== undefined) sessions.delete(oldest)
    }
    return st
  }

  function isPlannedOrchestratorSwitch (sessionKey, fromModel, toModel) {
    if (!config.orchLinkEnabled || !fromModel || !toModel || fromModel === toModel) return null
    try {
      const ctxInfo = typeof getOrchestratorContext === 'function' ? getOrchestratorContext(sessionKey) : null
      if (ctxInfo?.active) {
        const matchPair = (matchesEndpointModel(fromModel, ctxInfo.planner) && matchesEndpointModel(toModel, ctxInfo.executor)) ||
          (matchesEndpointModel(fromModel, ctxInfo.executor) && matchesEndpointModel(toModel, ctxInfo.planner))
        if (matchPair) {
          return {
            presetName: ctxInfo.presetName || '',
            direction: matchesEndpointModel(toModel, ctxInfo.executor) ? 'plan->exec' : 'exec->plan',
            exact: true,
          }
        }
      }
      const sum = typeof getOrchestratorSummary === 'function' ? getOrchestratorSummary() : null
      if (sum?.enabled && Array.isArray(sum.presets)) {
        for (const p of sum.presets) {
          const hit = (matchesEndpointModel(fromModel, p.planner) && matchesEndpointModel(toModel, p.executor)) ||
            (matchesEndpointModel(fromModel, p.executor) && matchesEndpointModel(toModel, p.planner))
          if (hit) {
            return {
              presetName: p.name || '',
              direction: matchesEndpointModel(toModel, p.executor) ? 'plan->exec' : 'exec->plan',
              exact: false,
            }
          }
        }
      }
    } catch { /* ignore */ }
    return null
  }

  function pushAlert (kind, sessionKey, message, hint) {
    const now = Date.now()
    const cooldownMs = (config.alertCooldownMin || 15) * 60 * 1000
    const st = ensureSession(sessionKey)
    if (now - (st.lastAlertAt[kind] || 0) < cooldownMs) return null
    st.lastAlertAt[kind] = now
    const id = `${kind}-${sha256Short(`${sessionKey}|${now}`).slice(0, 8)}`
    const alert = { id, kind, sessionKey, message, hint, ts: now, dismissed: false }
    activeAlerts.unshift(alert)
    if (activeAlerts.length > 20) activeAlerts.length = 20
    if (kind === 'session') stats.sessionAlerts += 1
    if (kind === 'prefix') stats.prefixAlerts += 1
    return alert
  }

  function buildMessageMetaSuffix (m) {
    if (!m || typeof m !== 'object') return ''
    const extras = []
    if (m.tool_call_id) extras.push(`tcid:${m.tool_call_id}`)
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      extras.push(`tcs:${JSON.stringify(m.tool_calls)}`)
    }
    if (Array.isArray(m.content)) {
      const nonText = []
      for (const p of m.content) {
        if (!p || typeof p !== 'object' || p.type === 'text') continue
        const u = typeof p.image_url === 'string' ? p.image_url : (p.image_url?.url || p.url || '')
        const src = p.source?.data ? `b64:${p.source.media_type || ''}:${p.source.data.length}:${sha256Short(p.source.data)}` : ''
        nonText.push(`${p.type || 'part'}:${u ? sha256Short(u) : src}`)
      }
      if (nonText.length) extras.push(`nt:${nonText.join(',')}`)
    }
    return extras.length ? `\0${extras.join('|')}` : ''
  }

  function hashMessages (msgs) {
    return (Array.isArray(msgs) ? msgs : []).map((m) => {
      const txt = extractMessageText(m?.content)
      const meta = buildMessageMetaSuffix(m)
      return { role: String(m?.role || ''), hash: sha256Short(`${m?.role || ''}\0${txt}${meta}`), chars: txt.length }
    })
  }

  function analyzeAndRewriteChatPayload (payload, { sessionKey = 'default' } = {}) {
    if (!payload || typeof payload !== 'object') return { payload, modified: false, savedChars: 0, alerts: [], lazyActive: false }
    if (!config.enabled) return { payload, modified: false, savedChars: 0, alerts: [], lazyActive: false }
    const messages = Array.isArray(payload.messages) ? payload.messages : []
    stats.requestsSeen += 1
    stats.lastAt = Date.now()

    // 工具 Schema 统计
    const toolStats = analyzeTools(payload.tools)
    stats.lastToolsCount = toolStats.count
    stats.lastToolsTokensEst = toolStats.tokensEst
    stats.lastTopToolGroups = toolStats.topGroups

    // 估算当前输入规模 & 检测长对话 / 前缀变动 / 最新用户提问复杂度
    let totalMsgChars = 0
    let sysChars = 0
    let toolOutChars = 0
    let historyChars = 0
    let imageCount = 0
    let longToolOuts = 0
    let noisyToolOuts = 0
    let sysText = ''
    let turns = 0
    let lastUserText = ''
    const seenCallList = []
    for (const m of messages) {
      if (!m) continue
      const t = extractMessageText(m.content)
      totalMsgChars += t.length
      if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part && (part.type === 'image_url' || part.type === 'input_image' || part.type === 'image')) {
            imageCount += 1
          }
        }
      }
      if (m.role === 'system' || m.role === 'developer') {
        sysText += t + '\n'
        sysChars += t.length
      } else if (m.role === 'tool') {
        toolOutChars += t.length
        if (t.length >= 2000) longToolOuts += 1
        if (t.length >= 1200 && (t.includes('\x1b[') || t.includes('\r') || IMPORTANT_LOG_RE.test(t))) noisyToolOuts += 1
      } else {
        historyChars += t.length
      }
      if (m.role === 'user') { turns += 1; lastUserText = t }
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const id = String(tc?.id || '').trim()
          let calledName = String(tc?.function?.name || '').trim()
          if (calledName === LAZY_CALL_TOOL && tc?.function?.arguments) {
            try {
              const parsed = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function.arguments
              if (parsed?.name) calledName = String(parsed.name).trim()
            } catch { /* ignore */ }
          }
          if (calledName) seenCallList.push({ id, name: calledName })
        }
      }
    }
    const estInputTokens = Math.ceil(totalMsgChars * 0.28) + toolStats.tokensEst
    const modelId = String(payload.model || '')
    const toolNamesSig = (Array.isArray(payload.tools) ? payload.tools : []).map((t) => t?.function?.name || t?.name || '').join(',')
    const lanePrefixHash = sha256Short(`${sysText}\0${toolNamesSig}`)
    const prefixHash = sha256Short(`${modelId}\0${lanePrefixHash}`)

    const sKey = String(sessionKey || 'default').slice(0, 120)
    const isNewSession = !sessions.has(sKey)
    const sess = ensureSession(sKey)
    if (config.telemetryEnabled !== false) {
      profile.samples += 1
      profile.tokens.tools += toolStats.tokensEst
      profile.tokens.system += Math.ceil(sysChars * 0.28)
      profile.tokens.toolOutputs += Math.ceil(toolOutChars * 0.28)
      profile.tokens.history += Math.ceil(historyChars * 0.28)
      profile.tokens.images += imageCount * 765
      profile.totalTurnsSum += turns
      if (turns >= 20 || estInputTokens >= 60000) profile.longSessions += 1
      profile.longToolOutputMsgs += longToolOuts
      profile.noisyToolOutputMsgs += noisyToolOuts
      profile.imageBlocks += imageCount
      profile.updatedAt = Date.now()
      for (const g of toolStats.topGroups) {
        if (!g?.group || !GROUP_KEY_RE.test(g.group)) continue
        let rec = profile.toolGroups[g.group]
        if (!rec) {
          const keys = Object.keys(profile.toolGroups)
          if (keys.length >= 40) {
            keys.sort((a, b) => (profile.toolGroups[a].tokensSum || 0) - (profile.toolGroups[b].tokensSum || 0))
            delete profile.toolGroups[keys[0]]
          }
          rec = { tokensSum: 0, seenReqs: 0, lastCount: 0, lastTokensEst: 0, callsCount: 0 }
          profile.toolGroups[g.group] = rec
        }
        rec.tokensSum += Number(g.tokensEst) || 0
        rec.seenReqs += 1
        rec.lastCount = Number(g.count) || 0
        rec.lastTokensEst = Number(g.tokensEst) || 0
      }
      for (const call of seenCallList) {
        const dedupeKey = call.id || `${call.name}|${turns}`
        if (sess.seenToolCallIds.has(dedupeKey)) continue
        if (sess.seenToolCallIds.size >= 500) sess.seenToolCallIds.clear()
        sess.seenToolCallIds.add(dedupeKey)
        const grp = toolGroupOfName(call.name)
        if (!profile.toolGroups[grp]) {
          profile.toolGroups[grp] = { tokensSum: 0, seenReqs: 0, lastCount: 0, lastTokensEst: 0, callsCount: 0 }
        }
        profile.toolGroups[grp].callsCount += 1
      }
    }
    const prevToolsCount = sess.lastToolsCount
    sess.updatedAt = Date.now()
    sess.lastToolsCount = toolStats.count
    sess.lastToolsTokensEst = toolStats.tokensEst
    sess.lastEstTokens = estInputTokens
    // 保留最近有限个会话的原始消息引用用于 Compact 检查点预览/压缩
    if (totalMsgChars <= MAX_RAW_SNAPSHOT_CHARS && messages.length) {
      sess.lastRawMessages = messages
      let snapCount = 0
      for (const [, v] of [...sessions.entries()].reverse()) {
        if (v.lastRawMessages) {
          snapCount += 1
          if (snapCount > MAX_RAW_SNAPSHOTS) v.lastRawMessages = null
        }
      }
    }

    const prevModel = sess.lastModel
    const prevLaneHash = modelId ? sess.modelLaneHashes.get(modelId) : undefined
    const orchSwitch = (!isNewSession && prevModel && modelId && prevModel !== modelId)
      ? isPlannedOrchestratorSwitch(sKey, prevModel, modelId)
      : null
    const isColdModelLane = Boolean(orchSwitch && !prevLaneHash)

    if (isNewSession) {
      sess.prefixHash = prefixHash
      sess.lastModel = modelId
      if (modelId) sess.modelLaneHashes.set(modelId, lanePrefixHash)
    }

    let prefixChanged = false
    const createdAlerts = []
    if (orchSwitch) {
      // 双模型编排 Plan<->Exec 预期切换：按模型分轨维护 KV 缓存哈希，不误报前缀变动
      stats.orchSwitchesSuppressed += 1
      if (prevLaneHash && prevLaneHash !== lanePrefixHash) {
        prefixChanged = true
        if (config.prefixAlertEnabled) {
          stats.prefixChanges += 1
          const a = pushAlert('prefix', sKey, `编排轨道 ${modelId} 自身提示词/工具表发生变动`, '规划/执行切换已自动分轨保护；但同一模型内尽量勿改全局规则或 MCP 工具表。')
          if (a) createdAlerts.push(a)
        }
      }
    } else {
      prefixChanged = Boolean(!isNewSession && sess.prefixHash && sess.prefixHash !== prefixHash)
      if (config.prefixAlertEnabled && prefixChanged) {
        stats.prefixChanges += 1
        const reason = sess.lastModel !== modelId
          ? `模型从 ${sess.lastModel} 切至 ${modelId}`
          : (prevToolsCount !== toolStats.count
            ? `工具数从 ${prevToolsCount} 变为 ${toolStats.count}`
            : '系统提示词前缀发生变动')
        const a = pushAlert('prefix', sKey, `前缀变动（${reason}），可能打穿 KV 缓存`, '尽量固定模型与 MCP 工具表，避免中途修改全局规则；若正在使用双模型编排可在编排页确认当前预设。')
        if (a) createdAlerts.push(a)
      }
    }
    sess.prefixHash = prefixHash
    sess.lastModel = modelId
    if (modelId) sess.modelLaneHashes.set(modelId, lanePrefixHash)
    sess.turns = turns

    if (config.routeHintEnabled && lastUserText) {
      const hint = classifyPromptComplexity(lastUserText)
      stats.lastRouteHint = { ...hint, model: modelId, ts: Date.now() }
      if (hint.tier === 'simple' && estInputTokens < 16000) {
        const a = pushAlert('route', sKey, `当前提问偏简单（建议 ${hint.suggestedEffort} 档 / 轻量模型）`, '如非必要可切至低倍率或 Flash 模型节省额度（插件不会自动切模型）。')
        if (a) createdAlerts.push(a)
      }
    }

    if (config.sessionAlertEnabled && (turns >= config.sessionAlertTurnThreshold || estInputTokens >= config.sessionAlertTokenThreshold)) {
      const a = pushAlert(
        'session',
        sKey,
        `当前对话已 ${turns} 轮 · 约 ${Math.round(estInputTokens / 1000)}K Token`,
        '可在「Token 节省」页点击「立即压缩历史 (Compact)」或开启新会话节省重复输入成本。',
      )
      if (a) createdAlerts.push(a)
    }

    // 请求体省 Token 改写（默认全关，按用户开关确定性生效；仅经本机网关转发时生效）
    let nextPayload = payload
    let savedChars = 0
    let modified = false
    let lazyActive = false
    let workingMsgs = nextPayload.messages

    // 阶段 0：应用已锚定的网关 Compact 检查点（严格校验前缀哈希，零重复摘要）
    const cp = checkpoints.get(sKey)
    let appliedCpId = ''
    let cpShrinkDelta = 0
    if (cp && Array.isArray(workingMsgs) && workingMsgs.length > cp.cutCount) {
      const earlySlice = workingMsgs.slice(cp.sysEnd || 0, cp.cutCount)
      const sliceHash = sha256Short(earlySlice.map((m) => `${m?.role || ''}\0${extractMessageText(m?.content)}`).join('\n'))
      if (sliceHash === cp.cutMsgHash) {
        const beforeChars = earlySlice.reduce((sum, m) => sum + extractMessageText(m?.content).length, 0)
        const ckptUser = {
          role: 'user',
          content: `${CHECKPOINT_USER_PREFIX} · 已压缩 ${earlySlice.length} 条早期消息 · 模型 ${cp.model || 'local'}]\n${cp.summaryText}`,
        }
        const ckptAsst = {
          role: 'assistant',
          content: '收到，已载入上述会话检查点摘要，我将基于它继续处理后续请求。',
        }
        workingMsgs = [
          ...workingMsgs.slice(0, cp.sysEnd || 0),
          ckptUser,
          ckptAsst,
          ...workingMsgs.slice(cp.cutCount),
        ]
        appliedCpId = cp.id
        cpShrinkDelta = earlySlice.length - 2
        savedChars += Math.max(0, beforeChars - cp.summaryText.length)
        modified = true
      }
    }
    const checkpointInvalidated = sess.lastCheckpointId !== appliedCpId
    const prevCheckpointId = sess.lastCheckpointId
    sess.lastCheckpointId = appliedCpId

    // 可选：超过阈值自动异步触发 Compact 检查点（不阻塞当前请求）
    if (
      config.compactAutoEnabled &&
      !cp &&
      !sess.autoCompactInFlight &&
      estInputTokens >= config.compactAutoThresholdTokens &&
      typeof getGatewayTarget === 'function' &&
      splitMessagesForCompact(messages, config.compactKeepRecentTurns).canCompact
    ) {
      sess.autoCompactInFlight = true
      void runCompactCheckpoint({ sessionKey: sKey, auto: true })
        .catch(() => {})
        .finally(() => { sess.autoCompactInFlight = false })
    }

    // 工具定义 3 阶段可叠加流水线：1) 按前缀过滤 → 2) 按需休眠代理 → 3) Schema 瘦身（互斥三选一）
    if (Array.isArray(payload.tools) && payload.tools.length) {
      let workingTools = payload.tools
      // Stage 1: 按前缀彻底过滤停用的 MCP 工具（优先级高于休眠白名单）
      if (config.toolFilterEnabled && config.disabledToolPrefixes.length) {
        const pr = pruneToolDefinitions(workingTools, {
          mode: 'filter-prefix',
          disabledPrefixes: config.disabledToolPrefixes,
        })
        if (pr.removed > 0) {
          workingTools = pr.tools
          savedChars += pr.savedChars
          stats.toolsRemoved += pr.removed
          modified = true
        }
      }
      // Stage 2: 按需休眠代理（工具数 >= 阈值时将非核心工具收敛为极简目录）
      if (config.toolLazyEnabled) {
        const lz = buildLazyToolProxy(workingTools, {
          coreTools: config.lazyCoreTools,
          threshold: config.lazyThreshold,
          pinOrder: config.pinToolOrder !== false ? sess.pinnedCoreOrder : null,
          promotedTailNames: config.pinToolOrder !== false ? sess.promotedTailTools : null,
        })
        if (lz.active) {
          if (config.pinToolOrder !== false && !sess.pinnedCoreOrder) {
            sess.pinnedCoreOrder = lz.tools.slice(0, lz.coreCount).map((t) => getToolNameAndDesc(t).name).filter(Boolean)
          }
          sess.deferredMap = lz.deferredMap
          workingTools = lz.tools
          savedChars += lz.savedChars
          stats.lazyProxyActiveCount += 1
          stats.lazyDeferredCount = lz.deferredCount
          lazyActive = true
          modified = true
          // 历史里的休眠工具调用折回 dmp_tool_call，确保工具表前缀字节级稳定
          workingMsgs = foldDeferredHistoryCalls(workingMsgs, lz.deferredMap)
          // 把极简静态工具目录稳定注入第一条 system 消息末尾（若无则前置一条）
          if (lz.catalogText) {
            const sysIdx = workingMsgs.findIndex((m) => m && m.role === 'system')
            if (sysIdx >= 0) {
              const curSys = workingMsgs[sysIdx]
              const sysContent = extractMessageText(curSys.content)
              if (!sysContent.includes('[Deferred Tool Catalog')) {
                const nextSysContent = `${sysContent}\n\n${lz.catalogText}`.trim()
                workingMsgs = workingMsgs.slice()
                workingMsgs[sysIdx] = { ...curSys, content: nextSysContent }
              }
            } else {
              workingMsgs = [{ role: 'system', content: lz.catalogText }, ...workingMsgs]
            }
          }
        } else {
          sess.deferredMap = new Map()
        }
      } else {
        sess.deferredMap = new Map()
      }
      // Stage 3: 对留下来直接发给模型的工具做 Schema 瘦身（互斥：safe-strip / deep-strip）
      if (config.toolSlimMode === 'safe-strip' || config.toolSlimMode === 'deep-strip') {
        const pr = pruneToolDefinitions(workingTools, { mode: config.toolSlimMode })
        if (pr.savedChars > 0) {
          workingTools = pr.tools
          savedChars += pr.savedChars
          stats.schemaSlimSavedChars += pr.savedChars
          modified = true
        }
      }
      if (workingTools !== payload.tools) {
        nextPayload = { ...nextPayload, tools: workingTools }
      }
    } else {
      sess.deferredMap = new Map()
    }

    // 阶段 A：RTK / 提取压缩（重放已压缩缓存以保证前缀字节级稳定；新尾部工具消息零缓存代价压一次）
    let freshSavedChars = 0
    let freshCliCount = 0
    let freshExtCount = 0
    const prevLen = (appliedCpId && prevCheckpointId !== appliedCpId)
      ? Math.max(0, sess.prevMsgHashes.length - cpShrinkDelta)
      : (checkpointInvalidated ? 0 : sess.prevMsgHashes.length)
    const cacheAlreadyBroken = prefixChanged || isColdModelLane || checkpointInvalidated
    if ((config.cliCompressMode === 'smart' || config.extractiveCompressEnabled) && Array.isArray(workingMsgs) && workingMsgs.length) {
      let msgChanged = false
      const mapped = workingMsgs.map((m, idx) => {
        if (!m || m.role !== 'tool') return m
        const txt = extractMessageText(m.content)
        if (!txt || txt.startsWith('[已折叠旧工具输出 ·')) return m
        const origHash = sha256Short(txt)
        if (sess.compressedCache.has(origHash)) {
          const cached = sess.compressedCache.get(origHash)
          sess.compressedCache.delete(origHash)
          sess.compressedCache.set(origHash, cached)
          if (cached !== txt) {
            freshSavedChars += Math.max(0, txt.length - cached.length)
            msgChanged = true
            return { ...m, content: cached }
          }
          return m
        }
        // 已在历史前缀里且未经压缩的旧工具输出：留给阶段 B 的缓存盈亏保护来决策，不偷改前缀
        if (config.cacheGuardEnabled && idx < prevLen && !cacheAlreadyBroken) return m
        let cur = txt
        let localSaved = 0
        if (config.cliCompressMode === 'smart' && cur.length >= config.cliCompressThresholdChars) {
          const r = compressCliOutput(cur, { thresholdChars: config.cliCompressThresholdChars })
          if (r.changed) { cur = r.text; localSaved += r.savedChars; freshCliCount += 1 }
        }
        if (config.extractiveCompressEnabled && cur.length > config.extractiveMaxChars) {
          const r = extractiveCompressText(cur, '', config.extractiveMaxChars)
          if (r.changed) { cur = r.text; localSaved += r.savedChars; freshExtCount += 1 }
        }
        if (sess.compressedCache.has(origHash)) sess.compressedCache.delete(origHash)
        else if (sess.compressedCache.size >= 300) {
          const oldest = sess.compressedCache.keys().next().value
          if (oldest !== undefined) sess.compressedCache.delete(oldest)
        }
        sess.compressedCache.set(origHash, cur)
        if (localSaved > 0) {
          freshSavedChars += localSaved
          msgChanged = true
          return { ...m, content: cur }
        }
        return m
      })
      if (msgChanged) {
        workingMsgs = mapped
        savedChars += freshSavedChars
        stats.cliCompressed += freshCliCount
        stats.extractiveCompressed += freshExtCount
        modified = true
      }
    }

    // 阶段 A2：重复读文件智能去重（仅对尾部新消息生效，零破前缀缓存）
    if (config.fileReadDedupEnabled && Array.isArray(workingMsgs) && workingMsgs.length >= 2) {
      const skipBefore = (config.cacheGuardEnabled && !cacheAlreadyBroken) ? prevLen : 0
      const dd = deduplicateFileReadMessages(workingMsgs, { skipBeforeIdx: skipBefore })
      if (dd.changed) {
        workingMsgs = dd.messages
        savedChars += dd.savedChars
        stats.fileReadDedupCount = (Number(stats.fileReadDedupCount) || 0) + dd.dedupCount
        modified = true
      }
    }

    // 阶段 B：Observation Masking（分块锚点 / 滑窗）+ 缓存盈亏保护（Don't Break the Cache）
    let nextMessages = workingMsgs
    let precomputedHashes = null
    if (config.obsMaskMode === 'fold-old' && Array.isArray(nextMessages) && nextMessages.length) {
      const fm = foldOldToolOutputs(nextMessages, {
        keepRecentTurns: config.obsKeepRecentTurns,
        thresholdChars: config.obsMaskThresholdChars,
        strategy: config.obsMaskStrategy,
        blockSize: config.obsBlockSize,
        anchoredMap: sess.foldedMap,
      })
      if (fm.newlyAnchored.length > 0) {
        const decision = evaluateCacheBreakEven({
          prevMsgHashes: sess.prevMsgHashes,
          candidateMessages: fm.messages,
          discountRatio: config.cacheHitDiscountRatio,
          maxPaybackTurns: config.cachePaybackTurns,
          cacheAlreadyBroken,
        })
        stats.lastCacheDecision = {
          action: (config.cacheGuardEnabled && !decision.allow) ? 'block' : 'allow',
          savedTokens: decision.savedTokens,
          breakTokens: decision.breakTokens,
          penaltyTokens: decision.penaltyTokens,
          paybackTurns: Number.isFinite(decision.paybackTurns) ? decision.paybackTurns : 999,
          reason: isColdModelLane ? 'piggyback-orch-cold-lane' : decision.reason,
          ts: Date.now(),
        }
        if (config.cacheGuardEnabled && !decision.allow) {
          // 缓存盈亏不划算：拦截本次追溯折叠，仅保留已锚定的旧折叠项，绝不打穿前缀缓存
          stats.cacheGuardBlocked += 1
          stats.cacheSavedEstTokens += Math.max(0, decision.penaltyTokens)
          if (sess.foldedMap.size > 0) {
            const replayedOnly = foldOldToolOutputs(nextMessages, {
              keepRecentTurns: config.obsKeepRecentTurns,
              thresholdChars: config.obsMaskThresholdChars,
              strategy: 'block',
              blockSize: 999999,
              anchoredMap: sess.foldedMap,
            })
            if (replayedOnly.messages !== nextMessages) {
              nextMessages = replayedOnly.messages
              savedChars += replayedOnly.savedChars
              modified = true
            }
          }
        } else {
          for (const a of fm.newlyAnchored) {
            if (sess.foldedMap.size < 300) sess.foldedMap.set(a.hash, a.placeholder)
          }
          nextMessages = fm.messages
          precomputedHashes = decision.nextHashes
          savedChars += fm.savedChars
          stats.obsFolded += fm.folded
          if (fm.blockTriggered) stats.blocksFolded += 1
          modified = true
        }
      } else if (fm.messages !== nextMessages) {
        nextMessages = fm.messages
        savedChars += fm.savedChars
        modified = true
      } else if (fm.waitingCount > 0) {
        stats.lastCacheDecision = {
          action: 'wait',
          savedTokens: 0,
          breakTokens: 0,
          penaltyTokens: 0,
          paybackTurns: 0,
          reason: `block-wait-${fm.waitingCount}/${config.obsBlockSize}`,
          ts: Date.now(),
        }
      }
    }

    if (nextMessages !== nextPayload.messages) {
      nextPayload = { ...nextPayload, messages: nextMessages }
    }
    const needMsgHashes = config.obsMaskMode === 'fold-old' || config.cliCompressMode === 'smart' || config.extractiveCompressEnabled || config.fileReadDedupEnabled
    if (needMsgHashes) {
      sess.prevMsgHashes = precomputedHashes || hashMessages(nextMessages)
    } else if (sess.prevMsgHashes.length) {
      sess.prevMsgHashes = []
    }
    const reqSavedTokens = savedChars > 0 ? Math.ceil(savedChars * 0.28) : 0
    stats.inputTokensBeforeEst += Math.max(estInputTokens, reqSavedTokens)
    stats.lastInputTokensBeforeEst = estInputTokens
    stats.lastSavedTokensEst = reqSavedTokens
    stats.lastSavedRatioPct = computeSavedRatioPct(reqSavedTokens, estInputTokens)
    if (savedChars > 0) {
      stats.savedCharsTotal += savedChars
      stats.savedTokensEst += reqSavedTokens
    }
    stats.savedRatioPct = computeSavedRatioPct(stats.savedTokensEst, stats.inputTokensBeforeEst)
    scheduleSaveStats()
    return { payload: nextPayload, modified, savedChars, alerts: createdAlerts, lazyActive, sessionKey: sKey }
  }

  function buildRepoMapTool () {
    return {
      name: REPO_MAP_TOOL,
      description: 'Generate a compact structural symbol map (files, exported functions, classes, types) for a workspace directory to locate relevant code without reading dozens of full files. Read-only.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dir: { type: 'string', description: 'Directory path to scan.' },
          max_files: { type: 'integer', description: 'Maximum code files to scan (default 120).' },
        },
        required: ['dir'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            summary: { type: 'string' },
          },
          required: ['ok', 'summary'],
        },
        render: (_args, val) => [{ type: 'text', text: String(val?.summary || '') }],
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `生成代码地图：${String(args?.dir || '.').slice(0, 60)}`,
        kind: 'read',
        content: [{ type: 'text', text: String(args?.dir || '.') }],
      }),
      presentResult: (_args, result) => ({
        card: 'generic',
        title: '代码结构地图（省 Token）',
        content: result?.content || [],
      }),
      async execute (args) {
        const res = buildRepoMap(args?.dir || '.', { maxFiles: Number(args?.max_files) || 120 })
        if (!res.ok) return { ok: false, summary: res.error }
        return { ok: true, summary: `[Repo Map · ${res.files} files · ${res.symbols} symbols]\n${res.map}` }
      },
    }
  }

  function buildFactMemoTool () {
    return {
      name: FACT_MEMO_TOOL,
      description: 'Save, search, list, or delete concise verified facts in local external memory so long sessions can drop raw history and recall facts on demand.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['save', 'search', 'list', 'delete'], description: 'Operation to perform.' },
          key: { type: 'string', description: 'Short unique fact key (for save/delete).' },
          value: { type: 'string', description: 'Concise factual content (for save).' },
          query: { type: 'string', description: 'Search keywords (for search).' },
        },
        required: ['action'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            text: { type: 'string' },
          },
          required: ['ok', 'text'],
        },
        render: (_args, val) => [{ type: 'text', text: String(val?.text || '') }],
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `事实记忆 · ${String(args?.action || '')}${args?.key ? `: ${args.key}` : ''}`,
        kind: args?.action === 'search' || args?.action === 'list' ? 'read' : 'other',
        content: [{ type: 'text', text: String(args?.value || args?.query || args?.key || '') }],
      }),
      presentResult: (_args, result) => ({
        card: 'generic',
        title: '事实记忆结果',
        content: result?.content || [],
      }),
      async execute (args) {
        const act = String(args?.action || '')
        if (act === 'save') {
          const r = await saveMemo({ key: args?.key, value: args?.value })
          return { ok: r.ok, text: r.ok ? `已保存事实记忆「${r.item.key}」（共 ${r.count} 条）` : r.error }
        }
        if (act === 'delete') {
          const r = await deleteMemo(args?.key)
          return { ok: r.ok, text: `已删除 ${r.removed} 条（剩余 ${r.count} 条）` }
        }
        const r = await searchMemo(act === 'list' ? '' : (args?.query || args?.key || ''))
        if (!r.items.length) return { ok: true, text: '未找到匹配的事实记忆。' }
        return { ok: true, text: r.items.map((x) => `- ${x.key}: ${x.value}`).join('\n') }
      },
    }
  }

  function unmountRuntime () {
    disposeList(mountedDisposers)
    promptMounted = false
    repoMapMounted = false
    factMemoMounted = false
  }

  function syncRuntime () {
    unmountRuntime()
    if (disposed || !rtCtx || !config.enabled) return
    const keep = (d) => { if (d) mountedDisposers.push(d) }
    if (config.conciseMode !== 'off' && rtCtx.systemPrompt?.section) {
      keep(rtCtx.systemPrompt.section({
        name: PROMPT_SECTION_NAME,
        order: 540,
        interpolate: false,
        text: () => {
          if (!config.enabled || config.conciseMode === 'off') return ''
          if (config.conciseMode === 'caveman') return CAVEMAN_PROMPT
          if (config.conciseMode === 'cod') return COD_PROMPT
          return CONCISE_PROMPT
        },
      }))
      promptMounted = true
    }
    if (config.enableRepoMapTool && rtCtx.tools?.register) {
      keep(rtCtx.tools.register(buildRepoMapTool()))
      repoMapMounted = true
    }
    if (config.enableFactMemoTool && rtCtx.tools?.register) {
      keep(rtCtx.tools.register(buildFactMemoTool()))
      factMemoMounted = true
    }
  }

  function attachHost (ctx) {
    if (!ctx || typeof ctx.inject !== 'function') return
    void ensureLoaded().catch(() => {})
    try {
      ctx.inject(['tools', 'systemPrompt'], (tCtx) => {
        rtCtx = tCtx
        syncRuntime()
        try {
          tCtx.effect?.(() => () => {
            unmountRuntime()
            if (rtCtx === tCtx) rtCtx = null
          }, 'dsh-model-providers: token-saver-runtime')
        } catch { /* ignore */ }
      })
    } catch { /* ignore */ }
  }

  function getDeferredTools (sessionKey = 'default') {
    const sess = sessions.get(String(sessionKey || 'default').slice(0, 120))
    return sess?.deferredMap instanceof Map ? sess.deferredMap : new Map()
  }

  function recordLazyActivity ({ searches = 0, translated = 0 } = {}) {
    if (searches > 0) stats.lazyToolSearches += searches
    if (translated > 0) stats.lazyProxyCalls += translated
    if (searches > 0 || translated > 0) scheduleSaveStats()
  }

  function listCompactSessions () {
    const out = []
    for (const [k, s] of [...sessions.entries()].sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))) {
      const cp = checkpoints.get(k)
      if (!s.lastRawMessages && !cp) continue
      const orch = typeof getOrchestratorContext === 'function' ? getOrchestratorContext(k) : null
      out.push({
        sessionKey: k,
        turns: s.turns || 0,
        model: s.lastModel || cp?.model || '',
        estTokens: s.lastEstTokens || cp?.beforeTokens || 0,
        toolsTokensEst: s.lastToolsTokensEst || 0,
        hasSnapshot: Boolean(s.lastRawMessages),
        hasCheckpoint: Boolean(cp),
        orchestratorActive: Boolean(orch?.active),
        updatedAt: s.updatedAt || cp?.createdAt || 0,
      })
    }
    return out
  }

  function getCompactPreview (sessionKey = '') {
    const list = listCompactSessions()
    const targetKey = sessionKey && (sessions.has(sessionKey) || checkpoints.has(sessionKey))
      ? sessionKey
      : (list[0]?.sessionKey || '')
    const sess = targetKey ? sessions.get(targetKey) : null
    const cp = targetKey ? checkpoints.get(targetKey) : null
    if (!targetKey || !sess?.lastRawMessages) {
      return {
        ok: true,
        sessionKey: targetKey,
        sessions: list,
        canCompact: false,
        reason: cp ? 'already-compacted-no-new-snapshot' : 'no-gateway-session-yet',
        checkpoint: cp || null,
        summaryModel: config.compactSummaryModel || sess?.lastModel || '',
        keepRecentTurns: config.compactKeepRecentTurns,
      }
    }
    const split = splitMessagesForCompact(sess.lastRawMessages, config.compactKeepRecentTurns)
    const toolsTok = sess.lastToolsTokensEst || 0
    const sysTok = estimateTokens(split.systemMessages.map((m) => extractMessageText(m?.content)).join('\n'))
    const earlyTok = estimateTokens(split.earlyMessages.map((m) => extractMessageText(m?.content)).join('\n'))
    const keptTok = estimateTokens(split.keptMessages.map((m) => extractMessageText(m?.content)).join('\n'))
    const beforeTokens = sysTok + earlyTok + keptTok + toolsTok
    const estSummaryTok = split.canCompact ? Math.min(800, Math.max(180, Math.ceil(earlyTok * 0.14))) : 0
    const estAfterTokens = sysTok + estSummaryTok + keptTok + toolsTok
    const savedTokens = Math.max(0, beforeTokens - estAfterTokens)
    const r = clampNum(config.cacheHitDiscountRatio, 0.1, 0.05, 1.0)
    const recomputeTokens = estAfterTokens
    const penalty = Math.max(0, Math.round(recomputeTokens * (1 - r) - savedTokens))
    const perTurnSave = savedTokens * r
    const paybackTurns = penalty <= 0 ? 0 : (perTurnSave > 0 ? Number((penalty / perTurnSave).toFixed(1)) : 999)
    return {
      ok: true,
      sessionKey: targetKey,
      sessions: list,
      canCompact: split.canCompact,
      earlyCount: split.earlyMessages.length,
      keptCount: split.keptMessages.length,
      turns: sess.turns || 0,
      model: sess.lastModel || '',
      summaryModel: config.compactSummaryModel || sess.lastModel || '',
      keepRecentTurns: config.compactKeepRecentTurns,
      beforeTokens,
      earlyTokens: earlyTok,
      estAfterTokens,
      estSavedTokens: savedTokens,
      recomputeTokens,
      paybackTurns,
      checkpoint: cp || null,
    }
  }

  async function runCompactCheckpoint ({ sessionKey = '', summaryModel = '', keepRecentTurns = 0, auto = false } = {}) {
    await ensureCheckpointsLoaded()
    const list = listCompactSessions()
    const targetKey = sessionKey && sessions.has(sessionKey) ? sessionKey : (list.find((x) => x.hasSnapshot)?.sessionKey || '')
    const sess = targetKey ? sessions.get(targetKey) : null
    if (!targetKey || !sess?.lastRawMessages) {
      return { ok: false, error: '当前暂无经本机网关转发的会话快照，请先发送至少几轮对话后再压缩。' }
    }
    const keepN = keepRecentTurns ? clampInt(keepRecentTurns, config.compactKeepRecentTurns, 2, 20) : config.compactKeepRecentTurns
    const split = splitMessagesForCompact(sess.lastRawMessages, keepN)
    if (!split.canCompact) {
      return { ok: false, error: `早期可压缩历史不足（当前保留最近 ${keepN} 轮后无可压缩轮次）。` }
    }
    const earlyText = split.earlyMessages.map((m) => {
      const role = String(m?.role || 'unknown').toUpperCase()
      const t = extractMessageText(m?.content).trim()
      return t ? `[${role}]\n${t.slice(0, 3500)}` : ''
    }).filter(Boolean).join('\n\n')
    const cappedInput = earlyText.length > 48000 ? (earlyText.slice(0, 12000) + '\n\n...[middle omitted]...\n\n' + earlyText.slice(-34000)) : earlyText
    const targetModel = String(summaryModel || config.compactSummaryModel || sess.lastModel || '').trim()
    let summaryText = ''
    let mode = 'local-extractive'
    let usedModel = 'local-extractive'
    if (typeof getGatewayTarget === 'function' && targetModel) {
      try {
        const gw = await getGatewayTarget()
        if (gw?.baseURL && gw?.apiKey) {
          const resp = await fetch(`${gw.baseURL.replace(/\/+$/, '')}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${gw.apiKey}`,
              'X-Dmp-Token-Saver-Internal': '1',
            },
            body: JSON.stringify({
              model: targetModel,
              stream: false,
              max_tokens: 900,
              temperature: 0.1,
              messages: [
                {
                  role: 'system',
                  content: 'Compress the earlier coding session into a concise, factual Markdown checkpoint under 550 words. Preserve: (1) Goal & constraints, (2) Key decisions/conclusions, (3) Exact file paths & edits made, (4) Open errors/blockers, (5) Next steps. Output ONLY the checkpoint.',
                },
                { role: 'user', content: cappedInput },
              ],
            }),
            signal: AbortSignal.timeout(45000),
          })
          if (resp.ok) {
            const j = await resp.json().catch(() => null)
            const txt = String(j?.choices?.[0]?.message?.content || '').trim()
            if (txt.length >= 24) {
              summaryText = txt.slice(0, 4000)
              mode = 'llm-summary'
              usedModel = targetModel
            }
          }
        }
      } catch { /* fall back to deterministic local extractive checkpoint */ }
    }
    if (!summaryText) {
      summaryText = buildLocalExtractiveCheckpoint(split.earlyMessages, 2400)
    }
    const sysTok = estimateTokens(split.systemMessages.map((m) => extractMessageText(m?.content)).join('\n'))
    const earlyTok = estimateTokens(split.earlyMessages.map((m) => extractMessageText(m?.content)).join('\n'))
    const keptTok = estimateTokens(split.keptMessages.map((m) => extractMessageText(m?.content)).join('\n'))
    const toolsTok = sess.lastToolsTokensEst || 0
    const beforeTokens = sysTok + earlyTok + keptTok + toolsTok
    const afterTokens = sysTok + estimateTokens(summaryText) + keptTok + toolsTok
    const cutMsgHash = sha256Short(split.earlyMessages.map((m) => `${m?.role || ''}\0${extractMessageText(m?.content)}`).join('\n'))
    const cp = {
      id: `cp-${sha256Short(`${targetKey}|${Date.now()}`).slice(0, 8)}`,
      sessionKey: targetKey,
      sysEnd: split.systemMessages.length,
      cutCount: split.cutCount,
      cutMsgHash,
      summaryText,
      mode,
      model: usedModel,
      earlyCount: split.earlyMessages.length,
      beforeTokens,
      afterTokens,
      savedTokens: Math.max(0, beforeTokens - afterTokens),
      auto: auto === true,
      createdAt: Date.now(),
    }
    checkpoints.set(targetKey, cp)
    await persistCheckpoints()
    stats.compactCount += 1
    scheduleSaveStats()
    if (auto) {
      pushAlert('session', targetKey, `已自动生成 Compact 检查点（~${Math.round(beforeTokens / 1000)}K → ~${Math.round(afterTokens / 1000)}K）`, '可在「Token 节省」页查看摘要或一键撤销恢复原文。')
    }
    return { ok: true, checkpoint: cp, preview: getCompactPreview(targetKey) }
  }

  async function clearCompactCheckpoint (sessionKey = '') {
    await ensureCheckpointsLoaded()
    let removed = 0
    if (!sessionKey || sessionKey === 'all') {
      removed = checkpoints.size
      checkpoints.clear()
    } else if (checkpoints.delete(sessionKey)) {
      removed = 1
    }
    if (removed > 0) await persistCheckpoints()
    return { ok: true, removed, preview: getCompactPreview(sessionKey === 'all' ? '' : sessionKey) }
  }

  function getStatus () {
    const visibleAlerts = activeAlerts.filter((a) => !a.dismissed).slice(0, 8)
    let orchInfo = { enabled: false, activeSessions: 0, presets: [] }
    try {
      if (typeof getOrchestratorSummary === 'function') orchInfo = getOrchestratorSummary() || orchInfo
    } catch { /* ignore */ }
    return {
      ok: true,
      config: {
        ...config,
        disabledToolPrefixes: [...config.disabledToolPrefixes],
        lazyCoreTools: [...config.lazyCoreTools],
      },
      stats: {
        ...stats,
        savedRatioPct: computeSavedRatioPct(stats.savedTokensEst, stats.inputTokensBeforeEst),
        lastTopToolGroups: stats.lastTopToolGroups.slice(),
      },
      profileReport: buildOptimizationReport(profile, config, stats),
      alerts: visibleAlerts,
      memoCount: memoItems.length,
      checkpointCount: checkpoints.size,
      orchestrator: {
        enabled: orchInfo.enabled === true,
        activeSessions: orchInfo.activeSessions || 0,
        presetCount: Array.isArray(orchInfo.presets) ? orchInfo.presets.length : 0,
      },
      mounted: { prompt: promptMounted, repoMap: repoMapMounted, factMemo: factMemoMounted },
    }
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    const rawPatch = patch && typeof patch === 'object' ? { ...patch } : {}
    if (
      rawPatch.toolPruneMode !== undefined &&
      rawPatch.toolFilterEnabled === undefined &&
      rawPatch.toolLazyEnabled === undefined &&
      rawPatch.toolSlimMode === undefined
    ) {
      const legacy = String(rawPatch.toolPruneMode || 'off').toLowerCase()
      rawPatch.toolFilterEnabled = legacy === 'filter-prefix'
      rawPatch.toolLazyEnabled = legacy === 'lazy-proxy'
      rawPatch.toolSlimMode = (legacy === 'safe-strip' || legacy === 'deep-strip') ? legacy : 'off'
    }
    const next = normalizeTokenSaverConfig({ ...config, ...rawPatch })
    config = next
    if (cfgPath && modelHome) {
      await withFileLock(modelHome, async () => {
        await writeJsonAtomic(cfgPath, next, { keepBak: false })
      })
    }
    syncRuntime()
    return getStatus()
  }

  function dismissAlert (id = '') {
    if (!id || id === 'all') {
      for (const a of activeAlerts) a.dismissed = true
    } else {
      const hit = activeAlerts.find((a) => a.id === id)
      if (hit) hit.dismissed = true
    }
    return getStatus()
  }

  function clearProfile () {
    profile = createEmptyProfile()
    statsDirty = true
    void persistStatsNow().catch(() => {})
    return getStatus()
  }

  function resetStats () {
    if (statsSaveTimer) { clearTimeout(statsSaveTimer); statsSaveTimer = null }
    stats.requestsSeen = 0
    stats.inputTokensBeforeEst = 0
    stats.savedCharsTotal = 0
    stats.savedTokensEst = 0
    stats.savedRatioPct = 0
    stats.lastInputTokensBeforeEst = 0
    stats.lastSavedTokensEst = 0
    stats.lastSavedRatioPct = 0
    stats.cliCompressed = 0
    stats.obsFolded = 0
    stats.blocksFolded = 0
    stats.cacheGuardBlocked = 0
    stats.cacheSavedEstTokens = 0
    stats.lastCacheDecision = null
    stats.lastRouteHint = null
    stats.extractiveCompressed = 0
    stats.fileReadDedupCount = 0
    stats.toolsRemoved = 0
    stats.schemaSlimSavedChars = 0
    stats.lazyProxyActiveCount = 0
    stats.lazyDeferredCount = 0
    stats.lazyToolSearches = 0
    stats.lazyProxyCalls = 0
    stats.orchSwitchesSuppressed = 0
    stats.compactCount = 0
    stats.lastToolsCount = 0
    stats.lastToolsTokensEst = 0
    stats.lastTopToolGroups = []
    stats.prefixChanges = 0
    stats.sessionAlerts = 0
    stats.prefixAlerts = 0
    stats.lastAt = 0
    statsDirty = true
    void persistStatsNow().catch(() => {})
    return getStatus()
  }

  async function listMemo () {
    await ensureMemoLoaded()
    return { ok: true, items: memoItems.slice() }
  }

  function dispose () {
    disposed = true
    if (statsSaveTimer) { clearTimeout(statsSaveTimer); statsSaveTimer = null }
    if (statsDirty) persistStatsSync()
    unmountRuntime()
  }

  return {
    ensureLoaded,
    getStatus,
    updateConfig,
    dismissAlert,
    resetStats,
    clearProfile,
    flushStats: persistStatsNow,
    saveMemo,
    searchMemo,
    deleteMemo,
    listMemo,
    getDeferredTools,
    searchDeferredTools: (sessionKey, query, limit) => {
      const res = searchDeferredTools(getDeferredTools(sessionKey), query, limit)
      if (config.pinToolOrder !== false && Array.isArray(res?.tools) && res.tools.length) {
        const st = ensureSession(String(sessionKey || 'default').slice(0, 120))
        for (const t of res.tools) {
          const nm = String(t?.name || '').trim()
          if (nm && !st.promotedTailTools.includes(nm) && st.promotedTailTools.length < 12) {
            st.promotedTailTools.push(nm)
          }
        }
      }
      return res
    },
    recordLazyActivity,
    getCompactPreview,
    runCompactCheckpoint,
    clearCompactCheckpoint,
    listCompactSessions,
    auditContextFiles: ({ workspaceDir = '' } = {}) => auditContextFiles({ dshHome, workspaceDir }),
    analyzeAndRewriteChatPayload,
    buildRepoMapTool,
    buildFactMemoTool,
    attachHost,
    dispose,
  }
}
