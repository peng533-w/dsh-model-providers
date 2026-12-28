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
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import { withFileLock, readJsonSafe, writeJsonAtomic } from './store.js'

export const REPO_MAP_TOOL = 'dmp_repo_map'
export const FACT_MEMO_TOOL = 'dmp_fact_memo'
const PROMPT_SECTION_NAME = 'dsh-model-providers:token-saver'
const CONFIG_FILE = 'token-saver.json'
const MEMO_FILE = 'fact-memo.json'
const MAX_MEMO_ITEMS = 200
const MAX_REPO_FILES = 400
const MAX_FILE_READ_BYTES = 200 * 1024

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
const MAX_SESSIONS = 64
const toolSizeCache = new WeakMap()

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
  const toolPruneMode = ['off', 'safe-strip', 'filter-prefix'].includes(toolPruneRaw) ? toolPruneRaw : 'off'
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
    toolPruneMode,
    disabledToolPrefixes: cleanStringList(src.disabledToolPrefixes),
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
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'tool') toolIndices.push(i)
  }
  const cutoffIdx = toolIndices.length > keepRecentTurns
    ? toolIndices[toolIndices.length - keepRecentTurns]
    : -1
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

function cachedToolSize (t) {
  if (!t || typeof t !== 'object') return 2
  const hit = toolSizeCache.get(t)
  if (hit !== undefined) return hit
  const sz = JSON.stringify(t).length
  toolSizeCache.set(t, sz)
  return sz
}

export function analyzeTools (tools) {
  const list = Array.isArray(tools) ? tools : []
  let totalChars = 0
  const groups = new Map()
  for (const t of list) {
    const fn = t?.function || t
    const name = String(fn?.name || t?.name || 'unknown')
    const sz = cachedToolSize(t)
    totalChars += sz
    const mcpMatch = /^mcp__([^_]+)__/.exec(name)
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
  return {
    count: list.length,
    chars: totalChars,
    tokensEst: Math.ceil(totalChars * 0.28),
    topGroups,
  }
}

export function pruneToolDefinitions (tools, { mode = 'off', disabledPrefixes = [] } = {}) {
  const list = Array.isArray(tools) ? tools : []
  if (mode === 'off' || !list.length) return { tools: list, removed: 0, savedChars: 0 }
  const prefixes = (Array.isArray(disabledPrefixes) ? disabledPrefixes : []).filter(Boolean)
  let removed = 0
  let savedChars = 0
  const out = []
  for (const t of list) {
    const fn = t?.function || t
    const name = String(fn?.name || t?.name || '')
    if (mode === 'filter-prefix' && prefixes.some((p) => name.startsWith(p))) {
      removed += 1
      savedChars += cachedToolSize(t) + 1
      continue
    }
    if (mode === 'safe-strip' && t && typeof t === 'object') {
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

export function buildRepoMap (rootDir, { maxFiles = 120, maxSymbolsPerFile = 12, maxChars = 6000 } = {}) {
  const root = resolve(String(rootDir || '.'))
  if (!existsSync(root)) return { ok: false, error: `目录不存在：${root}`, map: '', files: 0, symbols: 0 }
  const limitFiles = Math.max(10, Math.min(MAX_REPO_FILES, Number(maxFiles) || 120))
  const lines = []
  let fileCount = 0
  let symCount = 0
  let usedChars = 0

  const walk = (dir) => {
    if (fileCount >= limitFiles || usedChars >= maxChars) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { return }
    for (const ent of entries) {
      if (fileCount >= limitFiles || usedChars >= maxChars) return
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
      const rel = relative(root, full).split(sep).join('/')
      const entry = syms.length ? `${rel}: ${syms.join(', ')}` : rel
      if (usedChars + entry.length + 1 > maxChars) break
      lines.push(entry)
      usedChars += entry.length + 1
      fileCount += 1
      symCount += syms.length
    }
  }
  walk(root)
  return { ok: true, root, map: lines.join('\n'), files: fileCount, symbols: symCount }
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

export function createTokenSaver ({ modelHome, dshHome = '' } = {}) {
  const cfgPath = modelHome ? join(modelHome, CONFIG_FILE) : ''
  const memoPath = modelHome ? join(modelHome, MEMO_FILE) : ''
  let config = normalizeTokenSaverConfig({})
  let loaded = false
  let memoLoaded = false
  let memoItems = []
  let disposed = false

  let rtCtx = null
  let promptMounted = false
  let repoMapMounted = false
  let factMemoMounted = false
  const mountedDisposers = []

  const sessions = new Map() // sessionKey -> { turns, prefixHash, lastModel, lastToolsCount, prevMsgHashes, foldedMap, compressedCache, lastAlertAt }
  const stats = {
    requestsSeen: 0,
    savedCharsTotal: 0,
    savedTokensEst: 0,
    cliCompressed: 0,
    obsFolded: 0,
    blocksFolded: 0,
    cacheGuardBlocked: 0,
    cacheSavedEstTokens: 0,
    lastCacheDecision: null,
    lastRouteHint: null,
    extractiveCompressed: 0,
    toolsRemoved: 0,
    lastToolsCount: 0,
    lastToolsTokensEst: 0,
    lastTopToolGroups: [],
    prefixChanges: 0,
    sessionAlerts: 0,
    prefixAlerts: 0,
    lastAt: 0,
  }
  const activeAlerts = [] // { id, kind: 'session'|'prefix'|'route', message, hint, sessionKey, ts, dismissed }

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
    syncRuntime()
    return config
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
      lastModel: '',
      lastToolsCount: 0,
      prevMsgHashes: [],
      foldedMap: new Map(),
      compressedCache: new Map(),
      lastAlertAt: { session: 0, prefix: 0, route: 0 },
    }
    sessions.set(sessionKey, st)
    if (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value
      if (oldest !== undefined) sessions.delete(oldest)
    }
    return st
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

  function hashMessages (msgs) {
    return (Array.isArray(msgs) ? msgs : []).map((m) => {
      const txt = extractMessageText(m?.content)
      return { role: String(m?.role || ''), hash: sha256Short(`${m?.role || ''}\0${txt}`), chars: txt.length }
    })
  }

  function analyzeAndRewriteChatPayload (payload, { sessionKey = 'default' } = {}) {
    if (!payload || typeof payload !== 'object') return { payload, modified: false, savedChars: 0, alerts: [] }
    if (!config.enabled) return { payload, modified: false, savedChars: 0, alerts: [] }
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
    let sysText = ''
    let turns = 0
    let lastUserText = ''
    for (const m of messages) {
      if (!m) continue
      const t = extractMessageText(m.content)
      totalMsgChars += t.length
      if (m.role === 'system' || m.role === 'developer') sysText += t + '\n'
      if (m.role === 'user') { turns += 1; lastUserText = t }
    }
    const estInputTokens = Math.ceil(totalMsgChars * 0.28) + toolStats.tokensEst
    const modelId = String(payload.model || '')
    const toolNamesSig = (Array.isArray(payload.tools) ? payload.tools : []).map((t) => t?.function?.name || t?.name || '').join(',')
    const prefixHash = sha256Short(`${modelId}\0${sysText}\0${toolNamesSig}`)

    const sKey = String(sessionKey || 'default').slice(0, 120)
    const isNewSession = !sessions.has(sKey)
    const sess = ensureSession(sKey)
    if (isNewSession) {
      sess.prefixHash = prefixHash
      sess.lastModel = modelId
      sess.lastToolsCount = toolStats.count
    }
    const prefixChanged = Boolean(!isNewSession && sess.prefixHash && sess.prefixHash !== prefixHash)
    const createdAlerts = []
    if (config.prefixAlertEnabled && prefixChanged) {
      stats.prefixChanges += 1
      const reason = sess.lastModel !== modelId
        ? `模型从 ${sess.lastModel} 切至 ${modelId}`
        : (sess.lastToolsCount !== toolStats.count
          ? `工具数从 ${sess.lastToolsCount} 变为 ${toolStats.count}`
          : '系统提示词前缀发生变动')
      const a = pushAlert('prefix', sKey, `前缀变动（${reason}），可能打穿 KV 缓存`, '尽量固定模型与 MCP 工具表，避免中途修改全局规则。')
      if (a) createdAlerts.push(a)
    }
    sess.prefixHash = prefixHash
    sess.lastModel = modelId
    sess.lastToolsCount = toolStats.count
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
        '建议执行 /compact 压缩早期探索噪音，或开启新会话节省重复输入成本。',
      )
      if (a) createdAlerts.push(a)
    }

    // 请求体省 Token 改写（默认全关，按用户开关确定性生效）
    let nextPayload = payload
    let savedChars = 0
    let modified = false

    // 工具定义精简 / MCP 前缀过滤
    if (config.toolPruneMode !== 'off' && Array.isArray(payload.tools) && payload.tools.length) {
      const pr = pruneToolDefinitions(payload.tools, {
        mode: config.toolPruneMode,
        disabledPrefixes: config.disabledToolPrefixes,
      })
      if (pr.removed > 0 || pr.savedChars > 0) {
        nextPayload = { ...nextPayload, tools: pr.tools }
        savedChars += pr.savedChars
        stats.toolsRemoved += pr.removed
        modified = true
      }
    }

    // 阶段 A：RTK / 提取压缩（重放已压缩缓存以保证前缀字节级稳定；新尾部工具消息零缓存代价压一次）
    let workingMsgs = nextPayload.messages
    let freshSavedChars = 0
    let freshCliCount = 0
    let freshExtCount = 0
    const prevLen = sess.prevMsgHashes.length
    if ((config.cliCompressMode === 'smart' || config.extractiveCompressEnabled) && Array.isArray(workingMsgs) && workingMsgs.length) {
      let msgChanged = false
      const mapped = workingMsgs.map((m, idx) => {
        if (!m || m.role !== 'tool') return m
        const txt = extractMessageText(m.content)
        if (!txt || txt.startsWith('[已折叠旧工具输出 ·')) return m
        const origHash = sha256Short(txt)
        if (sess.compressedCache.has(origHash)) {
          const cached = sess.compressedCache.get(origHash)
          if (cached !== txt) {
            freshSavedChars += Math.max(0, txt.length - cached.length)
            msgChanged = true
            return { ...m, content: cached }
          }
          return m
        }
        // 已在历史前缀里且未经压缩的旧工具输出：留给阶段 B 的缓存盈亏保护来决策，不偷改前缀
        if (config.cacheGuardEnabled && idx < prevLen && !prefixChanged) return m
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
        if (sess.compressedCache.size < 300) sess.compressedCache.set(origHash, cur)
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
          cacheAlreadyBroken: prefixChanged,
        })
        stats.lastCacheDecision = {
          action: (config.cacheGuardEnabled && !decision.allow) ? 'block' : 'allow',
          savedTokens: decision.savedTokens,
          breakTokens: decision.breakTokens,
          penaltyTokens: decision.penaltyTokens,
          paybackTurns: Number.isFinite(decision.paybackTurns) ? decision.paybackTurns : 999,
          reason: decision.reason,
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
    const needMsgHashes = config.obsMaskMode === 'fold-old' || config.cliCompressMode === 'smart' || config.extractiveCompressEnabled
    if (needMsgHashes) {
      sess.prevMsgHashes = precomputedHashes || hashMessages(nextMessages)
    } else if (sess.prevMsgHashes.length) {
      sess.prevMsgHashes = []
    }
    if (savedChars > 0) {
      stats.savedCharsTotal += savedChars
      stats.savedTokensEst += Math.ceil(savedChars * 0.28)
    }
    return { payload: nextPayload, modified, savedChars, alerts: createdAlerts }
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

  function getStatus () {
    const visibleAlerts = activeAlerts.filter((a) => !a.dismissed).slice(0, 8)
    return {
      ok: true,
      config: { ...config, disabledToolPrefixes: [...config.disabledToolPrefixes] },
      stats: { ...stats, lastTopToolGroups: stats.lastTopToolGroups.slice() },
      alerts: visibleAlerts,
      memoCount: memoItems.length,
      mounted: { prompt: promptMounted, repoMap: repoMapMounted, factMemo: factMemoMounted },
    }
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    const next = normalizeTokenSaverConfig({ ...config, ...(patch && typeof patch === 'object' ? patch : {}) })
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

  function resetStats () {
    stats.requestsSeen = 0
    stats.savedCharsTotal = 0
    stats.savedTokensEst = 0
    stats.cliCompressed = 0
    stats.obsFolded = 0
    stats.blocksFolded = 0
    stats.cacheGuardBlocked = 0
    stats.cacheSavedEstTokens = 0
    stats.lastCacheDecision = null
    stats.lastRouteHint = null
    stats.extractiveCompressed = 0
    stats.toolsRemoved = 0
    stats.prefixChanges = 0
    stats.sessionAlerts = 0
    stats.prefixAlerts = 0
    return getStatus()
  }

  async function listMemo () {
    await ensureMemoLoaded()
    return { ok: true, items: memoItems.slice() }
  }

  function dispose () {
    disposed = true
    unmountRuntime()
  }

  return {
    ensureLoaded,
    getStatus,
    updateConfig,
    dismissAlert,
    resetStats,
    saveMemo,
    searchMemo,
    deleteMemo,
    listMemo,
    auditContextFiles: ({ workspaceDir = '' } = {}) => auditContextFiles({ dshHome, workspaceDir }),
    analyzeAndRewriteChatPayload,
    buildRepoMapTool,
    buildFactMemoTool,
    attachHost,
    dispose,
  }
}
