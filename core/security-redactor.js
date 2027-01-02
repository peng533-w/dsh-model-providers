// core/security-redactor.js — 出站隐私脱敏护栏（Outbound Secret / PII Redaction Guard）
//
// 设计原则：
//   · 默认关闭（enabled: false），用户一键开启后在网关发往公网模型前扫描敏感密钥与可选 PII；
//   · 仅在单次请求的纯内存 Map 中记录占位符映射，响应返回后（含跨 chunk 流式 SSE）立即还原，绝不落盘任何原文；
//   · 对本机模型（127.0.0.1 / localhost / ::1）默认自动跳过（skipLocalHosts: true）；
//   · 统计信息仅保存类别计数，绝不记录匹配值或上下文片段。
import { join } from 'node:path'
import { readJsonSafe, writeJsonAtomic, withFileLock } from './store.js'

const CONFIG_FILE = 'privacy-guard.json'
const PLACEHOLDER_PREFIX = '__DMP_SECRET_'
const PLACEHOLDER_RE = /__DMP_SECRET_(\d+)__/g

const SECRET_PATTERNS = [
  { category: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,8192}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { category: 'conn_str', re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp):\/\/[^\s:@"'`]*:[^\s@"'`]+@[^\s"'`]+/gi },
  { category: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { category: 'api_key', re: /\b(?:sk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{16,}|gh[opus]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{22,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{32,}|xox[baprs]-[0-9A-Za-z-]{16,})\b/g },
]

const PII_PATTERNS = [
  { category: 'cn_id', re: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g },
  { category: 'cn_phone', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
]

export function normalizePrivacyConfig (raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: s.enabled === true,
    redactApiKeys: s.redactApiKeys !== false,
    redactPrivateKeys: s.redactPrivateKeys !== false,
    redactConnectionStrings: s.redactConnectionStrings !== false,
    redactPii: s.redactPii === true,
    skipLocalHosts: s.skipLocalHosts !== false,
  }
}

export function isLocalHostUrl (baseUrl) {
  try {
    const u = new URL(String(baseUrl || '').trim())
    const h = u.hostname.toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
  } catch {
    return false
  }
}

export function redactText (input, { config, reverseMap, valueToToken, statsMap }) {
  const src = String(input ?? '')
  if (!src) return { text: src, count: 0 }
  const active = []
  for (const p of SECRET_PATTERNS) {
    if (p.category === 'private_key' && config.redactPrivateKeys === false) continue
    if (p.category === 'conn_str' && config.redactConnectionStrings === false) continue
    if ((p.category === 'api_key' || p.category === 'jwt') && config.redactApiKeys === false) continue
    active.push(p)
  }
  if (config.redactPii === true) active.push(...PII_PATTERNS)

  let out = src
  let count = 0
  for (const pat of active) {
    pat.re.lastIndex = 0
    out = out.replace(pat.re, (match) => {
      let tok = valueToToken.get(match)
      if (!tok) {
        tok = `${PLACEHOLDER_PREFIX}${reverseMap.size + 1}__`
        valueToToken.set(match, tok)
        reverseMap.set(tok, match)
      }
      count += 1
      statsMap[pat.category] = (statsMap[pat.category] || 0) + 1
      return tok
    })
  }
  return { text: out, count }
}

export function restoreText (text, reverseMap) {
  const src = String(text ?? '')
  if (!src || !(reverseMap instanceof Map) || reverseMap.size === 0) return src
  if (!src.includes(PLACEHOLDER_PREFIX)) return src
  PLACEHOLDER_RE.lastIndex = 0
  return src.replace(PLACEHOLDER_RE, (full) => (reverseMap.has(full) ? reverseMap.get(full) : full))
}

export function createStreamRestorer (reverseMap) {
  let pending = ''
  const hasMap = reverseMap instanceof Map && reverseMap.size > 0
  const maxPrefixLen = PLACEHOLDER_PREFIX.length + 12

  function longestPartialPlaceholderSuffix (s) {
    // 1) 若末尾已是完整闭合的占位符（如 "__DMP_SECRET_1__"），绝不能把其结尾的 "__" 误判为新占位符前缀
    if (/__DMP_SECRET_\d+__$/.test(s)) return 0
    // 2) 检查是否包含未闭合的 "__DMP_SECRET_12" 或 "__DMP_SECRET_12_"
    const idx = s.lastIndexOf(PLACEHOLDER_PREFIX)
    if (idx >= 0) {
      const tail = s.slice(idx)
      if (tail.length <= maxPrefixLen && /^__DMP_SECRET_\d*_?$/.test(tail)) {
        return tail.length
      }
    }
    // 3) 检查是否以 "__DMP_SECRET_" 的前缀结尾（如 "__DMP_"）
    const maxCheck = Math.min(s.length, PLACEHOLDER_PREFIX.length - 1)
    for (let len = maxCheck; len >= 1; len -= 1) {
      if (PLACEHOLDER_PREFIX.startsWith(s.slice(-len))) return len
    }
    return 0
  }

  return {
    push (chunkText) {
      const s = pending + String(chunkText || '')
      pending = ''
      if (!hasMap || !s) return s
      PLACEHOLDER_RE.lastIndex = 0
      let lastCompleteEnd = 0
      let m
      while ((m = PLACEHOLDER_RE.exec(s)) !== null) {
        lastCompleteEnd = m.index + m[0].length
      }
      const hold = longestPartialPlaceholderSuffix(s.slice(lastCompleteEnd))
      if (hold > 0) {
        pending = s.slice(-hold)
        return restoreText(s.slice(0, -hold), reverseMap)
      }
      return restoreText(s, reverseMap)
    },
    flush () {
      const tail = pending
      pending = ''
      return hasMap ? restoreText(tail, reverseMap) : tail
    },
  }
}

export function createSecretRedactor ({ modelHome = '', eventBus = null } = {}) {
  const filePath = modelHome ? join(modelHome, CONFIG_FILE) : ''
  let config = normalizePrivacyConfig({})
  let loaded = false
  let loadPromise = null
  const stats = {
    totalRedacted: 0,
    requestsTouched: 0,
    skippedLocal: 0,
    byCategory: {},
    lastAt: 0,
  }

  async function ensureLoaded () {
    if (loaded || !filePath) return config
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const doc = await readJsonSafe(filePath, {})
          config = normalizePrivacyConfig(doc)
          loaded = true
        } catch { /* retry next call */ } finally {
          loadPromise = null
        }
        return config
      })()
    }
    return loadPromise
  }

  function redactPayload (payload, { baseUrl = '' } = {}) {
    if (!config.enabled || !payload || typeof payload !== 'object') {
      return { payload, map: null, count: 0, categories: {} }
    }
    if (config.skipLocalHosts && baseUrl && isLocalHostUrl(baseUrl)) {
      stats.skippedLocal += 1
      return { payload, map: null, count: 0, categories: {}, skippedLocal: true }
    }
    const reverseMap = new Map()
    const valueToToken = new Map()
    const categories = {}
    let total = 0

    const scanStr = (s) => {
      const r = redactText(s, { config, reverseMap, valueToToken, statsMap: categories })
      total += r.count
      return r.text
    }

    const scanContent = (content) => {
      if (typeof content === 'string') return scanStr(content)
      if (Array.isArray(content)) {
        let arrChanged = false
        const next = content.map((part) => {
          if (typeof part === 'string') {
            const np = scanStr(part)
            if (np !== part) arrChanged = true
            return np
          }
          if (part && typeof part === 'object' && typeof part.text === 'string') {
            const nt = scanStr(part.text)
            if (nt !== part.text) {
              arrChanged = true
              return { ...part, text: nt }
            }
          }
          return part
        })
        return arrChanged ? next : content
      }
      return content
    }

    let nextPayload = payload
    if (typeof payload.system === 'string') {
      const ns = scanStr(payload.system)
      if (ns !== payload.system) nextPayload = { ...nextPayload, system: ns }
    } else if (Array.isArray(payload.system)) {
      const ns = scanContent(payload.system)
      if (ns !== payload.system) nextPayload = { ...nextPayload, system: ns }
    }
    if (typeof payload.instructions === 'string') {
      const ni = scanStr(payload.instructions)
      if (ni !== payload.instructions) nextPayload = { ...nextPayload, instructions: ni }
    }
    if (typeof payload.input === 'string') {
      const ni = scanStr(payload.input)
      if (ni !== payload.input) nextPayload = { ...nextPayload, input: ni }
    } else if (Array.isArray(payload.input)) {
      let inChanged = false
      const nextInput = payload.input.map((item) => {
        if (typeof item === 'string') {
          const ni = scanStr(item)
          if (ni !== item) inChanged = true
          return ni
        }
        if (!item || typeof item !== 'object') return item
        let nextItem = item
        if (item.content !== undefined) {
          const nc = scanContent(item.content)
          if (nc !== item.content) { nextItem = { ...nextItem, content: nc }; inChanged = true }
        }
        if (typeof item.text === 'string') {
          const nt = scanStr(item.text)
          if (nt !== item.text) { nextItem = { ...nextItem, text: nt }; inChanged = true }
        }
        if (typeof item.output === 'string') {
          const no = scanStr(item.output)
          if (no !== item.output) { nextItem = { ...nextItem, output: no }; inChanged = true }
        }
        return nextItem
      })
      if (inChanged) nextPayload = { ...nextPayload, input: nextInput }
    }
    if (Array.isArray(payload.messages)) {
      let changed = false
      const msgs = payload.messages.map((m) => {
        if (!m || typeof m !== 'object') return m
        let nm = m
        if (m.content !== undefined) {
          const nc = scanContent(m.content)
          if (nc !== m.content) { nm = { ...nm, content: nc }; changed = true }
        }
        if (Array.isArray(m.tool_calls)) {
          let tcChanged = false
          const ntc = m.tool_calls.map((tc) => {
            const args = tc?.function?.arguments
            if (typeof args === 'string') {
              const na = scanStr(args)
              if (na !== args) {
                tcChanged = true
                return { ...tc, function: { ...tc.function, arguments: na } }
              }
            }
            return tc
          })
          if (tcChanged) { nm = { ...nm, tool_calls: ntc }; changed = true }
        }
        return nm
      })
      if (changed) nextPayload = { ...nextPayload, messages: msgs }
    }

    if (total > 0) {
      stats.totalRedacted += total
      stats.requestsTouched += 1
      stats.lastAt = Date.now()
      for (const [k, v] of Object.entries(categories)) {
        stats.byCategory[k] = (stats.byCategory[k] || 0) + v
      }
      eventBus?.emit?.('privacy', { redactedCount: total, categories })
    }
    return {
      payload: nextPayload,
      map: reverseMap.size > 0 ? reverseMap : null,
      count: total,
      categories,
    }
  }

  function restoreResponseJson (bodyObj, reverseMap) {
    if (!bodyObj || typeof bodyObj !== 'object' || !(reverseMap instanceof Map) || reverseMap.size === 0) return bodyObj
    if (!Array.isArray(bodyObj.choices)) return bodyObj
    let changed = false
    const choices = bodyObj.choices.map((c) => {
      const msg = c?.message
      if (!msg || typeof msg !== 'object') return c
      let nm = msg
      if (typeof msg.content === 'string') {
        const rc = restoreText(msg.content, reverseMap)
        if (rc !== msg.content) { nm = { ...nm, content: rc }; changed = true }
      }
      if (typeof msg.reasoning_content === 'string') {
        const rr = restoreText(msg.reasoning_content, reverseMap)
        if (rr !== msg.reasoning_content) { nm = { ...nm, reasoning_content: rr }; changed = true }
      }
      if (typeof msg.refusal === 'string') {
        const rf = restoreText(msg.refusal, reverseMap)
        if (rf !== msg.refusal) { nm = { ...nm, refusal: rf }; changed = true }
      }
      if (Array.isArray(msg.tool_calls)) {
        let tcChanged = false
        const ntc = msg.tool_calls.map((tc) => {
          const args = tc?.function?.arguments
          if (typeof args === 'string') {
            const ra = restoreText(args, reverseMap)
            if (ra !== args) {
              tcChanged = true
              return { ...tc, function: { ...tc.function, arguments: ra } }
            }
          }
          return tc
        })
        if (tcChanged) { nm = { ...nm, tool_calls: ntc }; changed = true }
      }
      return nm === msg ? c : { ...c, message: nm }
    })
    return changed ? { ...bodyObj, choices } : bodyObj
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    const apply = async () => {
      if (filePath) {
        try {
          const doc = await readJsonSafe(filePath, config)
          config = normalizePrivacyConfig(doc)
        } catch { /* keep current in-memory config */ }
      }
      config = normalizePrivacyConfig({ ...config, ...(patch && typeof patch === 'object' ? patch : {}) })
      loaded = true
      if (filePath) await writeJsonAtomic(filePath, config)
      return config
    }
    return (modelHome && filePath) ? withFileLock(modelHome, apply) : apply()
  }

  function resetStats () {
    stats.totalRedacted = 0
    stats.requestsTouched = 0
    stats.skippedLocal = 0
    stats.byCategory = {}
    stats.lastAt = 0
    return { ok: true }
  }

  async function getStatus () {
    await ensureLoaded()
    return { ok: true, config, stats: { ...stats, byCategory: { ...stats.byCategory } } }
  }

  return {
    ensureLoaded,
    getConfig: () => config,
    isEnabled: () => config.enabled === true,
    updateConfig,
    redactPayload,
    restoreResponseJson,
    restoreText,
    createStreamRestorer,
    resetStats,
    getStatus,
  }
}
