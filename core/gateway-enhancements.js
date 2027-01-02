// core/gateway-enhancements.js — 本机网关进阶能力聚合模块（零第三方依赖）
//
// 包含：
//   1) normalizeRequestToIr()    — 单次遍历统一内部消息表示（IR），仅存分段哈希与 token 估算，零正文留存；
//   2) createTtftWatchdog()      — 首包前假死超时 AbortController 看门狗（配合无感故障转移）；
//   3) createBudgetGuard()       — 预算护栏与异常烧钱/死循环重试自动熔断降级（默认关闭，可按需启用）；
//   4) createKvCacheInspector()  — KV 缓存打穿定位器（精确指出 system / tools / messages 变动段与估算损失）；
//   5) createSubTaskCache()      — temperature=0 确定性子任务本地 TTL 缓存（默认关闭，0ms 秒回）；
//   6) handleEmbeddingsOrRerank()— /v1/embeddings 与 /v1/rerank 原生路由透传。
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from './store.js'
import { resolveModelAlias } from './model-aliases.js'

function sha16 (text) {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16)
}

export function normalizeTextForSemanticHash (text) {
  return String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|\s)\/\/[^\n]*/g, '$1 ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function fnv1a64 (str) {
  let h = 0xcbf29ce484222325n
  const mask = 0xffffffffffffffffn
  const prime = 0x100000001b3n
  for (let i = 0; i < str.length; i += 1) {
    h ^= BigInt(str.charCodeAt(i))
    h = (h * prime) & mask
  }
  return h
}

export function computeSimHash64 (text) {
  const norm = normalizeTextForSemanticHash(text)
  if (!norm) return ''
  const tokens = norm.match(/[a-z0-9_]+|[\u4e00-\u9fff]/g) || []
  if (!tokens.length) return ''
  const shingles = []
  for (const tok of tokens) shingles.push(`u:${tok}`)
  for (let i = 0; i < tokens.length - 1; i += 1) {
    shingles.push(`b:${tokens[i]} ${tokens[i + 1]}`)
  }
  const vec = new Int32Array(64)
  for (const sh of shingles.slice(0, 2000)) {
    const hv = fnv1a64(sh)
    for (let b = 0; b < 64; b += 1) {
      if ((hv >> BigInt(b)) & 1n) vec[b] += 1
      else vec[b] -= 1
    }
  }
  let out = 0n
  for (let b = 0; b < 64; b += 1) {
    if (vec[b] > 0) out |= (1n << BigInt(b))
  }
  return out.toString(16).padStart(16, '0')
}

export function hammingDistance64 (hexA, hexB) {
  if (!hexA || !hexB || hexA.length !== 16 || hexB.length !== 16) return 64
  try {
    let x = BigInt('0x' + hexA) ^ BigInt('0x' + hexB)
    let dist = 0
    while (x !== 0n) {
      x &= x - 1n
      dist += 1
    }
    return dist
  } catch {
    return 64
  }
}

function estTokensFromChars (chars) {
  return Math.max(0, Math.ceil((Number(chars) || 0) * 0.28))
}

function textOfContent (c) {
  if (typeof c === 'string') return { text: c, hasImage: false }
  if (Array.isArray(c)) {
    let text = ''
    let hasImage = false
    for (const blk of c) {
      if (!blk || typeof blk !== 'object') continue
      if (blk.type === 'image_url' || blk.type === 'input_image' || blk.type === 'image') hasImage = true
      else if (typeof blk.text === 'string') text += (text ? '\n' : '') + blk.text
    }
    return { text, hasImage }
  }
  return { text: '', hasImage: false }
}

function localDateKey (now = Date.now()) {
  const d = new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/* ───────── 1) 统一轻量请求 IR（零正文留存） ───────── */

export function normalizeRequestToIr (payload, routeKind = 'chat') {
  const p = payload && typeof payload === 'object' ? payload : {}
  const msgs = Array.isArray(p.messages) ? p.messages : (Array.isArray(p.input) ? p.input : [])
  const tools = Array.isArray(p.tools) ? p.tools : []
  const systemSegments = []
  const toolSegments = []
  const messageSegments = []
  let needsVision = false
  let hasToolHistory = false
  let totalChars = 0

  if (typeof p.system === 'string' && p.system) {
    systemSegments.push({ idx: 0, hash: sha16(p.system), estTokens: estTokensFromChars(p.system.length) })
    totalChars += p.system.length
  } else if (Array.isArray(p.system)) {
    p.system.forEach((blk, idx) => {
      const t = typeof blk === 'string' ? blk : String(blk?.text || '')
      systemSegments.push({ idx, hash: sha16(t), estTokens: estTokensFromChars(t.length) })
      totalChars += t.length
    })
  }

  for (let i = 0; i < tools.length; i += 1) {
    const t = tools[i]
    const name = String(t?.function?.name || t?.name || `tool_${i}`).slice(0, 64)
    let raw = ''
    try { raw = JSON.stringify(t) } catch { raw = name }
    toolSegments.push({ idx: i, name, hash: sha16(raw), estTokens: estTokensFromChars(raw.length) })
    totalChars += raw.length
  }

  let lastUserHash = ''
  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i]
    if (!m || typeof m !== 'object') continue
    const role = String(m.role || 'user')
    const { text, hasImage } = textOfContent(m.content)
    if (hasImage) needsVision = true
    if (role === 'tool' || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0)) hasToolHistory = true
    const tcRaw = Array.isArray(m.tool_calls) ? JSON.stringify(m.tool_calls) : ''
    const len = text.length + tcRaw.length
    totalChars += len
    const h = sha16(`${role}\0${text}\0${tcRaw}`)
    if (role === 'system' || role === 'developer') {
      systemSegments.push({ idx: systemSegments.length, hash: h, estTokens: estTokensFromChars(len) })
    } else {
      messageSegments.push({ idx: messageSegments.length, role, hash: h, estTokens: estTokensFromChars(len) })
      if (role === 'user') lastUserHash = h
    }
  }

  const hasToolChoiceObj = Boolean(p.tool_choice && typeof p.tool_choice === 'object')
  const needsTools = tools.length > 0 || hasToolChoiceObj
  const temperature = p.temperature === undefined || p.temperature === null ? null : Number(p.temperature)
  const sysSig = systemSegments.map((s) => s.hash).join('|')
  const toolSig = toolSegments.map((t) => `${t.name}:${t.hash}`).join('|')
  const msgSig = messageSegments.map((m) => m.hash).join('|')
  const promptFingerprint = sha16(`${routeKind}\0${p.model || ''}\0${sysSig}\0${lastUserHash}\0${msgs.length}`)
  const exactCacheKey = sha16(`${routeKind}\0${p.model || ''}\0${temperature ?? 'def'}\0${p.max_tokens ?? ''}\0${sysSig}\0${toolSig}\0${msgSig}`)
  const isDeterministicSubTask = temperature === 0 && !hasToolHistory && !needsVision && !needsTools && totalChars <= 64_000
  const systemHash = sha16(sysSig)
  let normalizedCacheKey = ''
  let simHash64 = ''
  if (isDeterministicSubTask) {
    const userMsgNorm = msgs
      .filter((m) => m && m.role !== 'system' && m.role !== 'developer')
      .map((m) => `${m.role}:${normalizeTextForSemanticHash(textOfContent(m.content).text)}`)
      .join('\n')
    normalizedCacheKey = sha16(`${routeKind}\0${p.model || ''}\0${systemHash}\0${userMsgNorm}`)
    simHash64 = computeSimHash64(userMsgNorm)
  }

  return {
    routeKind,
    model: String(p.model || ''),
    stream: p.stream === true,
    temperature,
    systemSegments,
    toolSegments,
    messageSegments,
    estPromptTokens: estTokensFromChars(totalChars),
    needsVision,
    needsTools,
    promptFingerprint,
    exactCacheKey,
    systemHash,
    normalizedCacheKey,
    simHash64,
    isDeterministicSubTask,
  }
}

/* ───────── 2) 首字假死超时看门狗（TTFT Stall Failover） ───────── */

export function createTtftWatchdog ({ timeoutMs = 0, parentSignal = null, isCommitted = () => false, onStall = null } = {}) {
  const ctrl = new AbortController()
  let timer = null
  let disarmed = false
  let stalled = false

  const onParentAbort = () => {
    if (!ctrl.signal.aborted) ctrl.abort(parentSignal?.reason)
  }
  if (parentSignal) {
    if (parentSignal.aborted) onParentAbort()
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }

  const ms = Number(timeoutMs)
  if (Number.isFinite(ms) && ms > 0) {
    timer = setTimeout(() => {
      timer = null
      if (disarmed || isCommitted() || ctrl.signal.aborted) return
      stalled = true
      const err = new Error(`TTFT stall timeout after ${ms}ms`)
      err.name = 'AbortError'
      err.code = 'TTFT_STALL_TIMEOUT'
      ctrl.abort(err)
      if (typeof onStall === 'function') {
        try { onStall(ms) } catch { /* ignore */ }
      }
    }, ms)
    timer.unref?.()
  }

  return {
    signal: ctrl.signal,
    didStall: () => stalled,
    disarm () {
      disarmed = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
    dispose () {
      disarmed = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (parentSignal) {
        try { parentSignal.removeEventListener('abort', onParentAbort) } catch { /* ignore */ }
      }
    },
  }
}

/* ───────── 3) 预算护栏与异常烧钱自动熔断（Budget Guard） ───────── */

const BUDGET_FILE = 'budget-guard.json'

export function normalizeBudgetConfig (raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const num = (v, def, min, max) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def
  }
  return {
    enabled: s.enabled === true,
    dailyLimitCredits: num(s.dailyLimitCredits, 500, 1, 1_000_000),
    sessionLimitCredits: num(s.sessionLimitCredits, 100, 1, 100_000),
    burnRatePerMinCredits: num(s.burnRatePerMinCredits, 60, 1, 100_000),
    loopStormThreshold: Math.round(num(s.loopStormThreshold, 5, 2, 50)),
    actionOnExceed: s.actionOnExceed === 'block' ? 'block' : 'downgrade_free',
    fallbackModel: String(s.fallbackModel || 'smart/free').trim().slice(0, 120) || 'smart/free',
  }
}

export function createBudgetGuard ({ modelHome = '', eventBus = null } = {}) {
  const filePath = modelHome ? join(modelHome, BUDGET_FILE) : ''
  let config = normalizeBudgetConfig({})
  let loaded = false
  let loadPromise = null
  let dayKey = localDateKey()
  let dailyCredits = 0
  const sessionCredits = new Map() // sessionKey -> credits
  const minuteEvents = [] // { ts, credits }
  const fpEvents = new Map() // `${sessionKey}:${fp}` -> number[] timestamps
  const alerts = []

  async function ensureLoaded () {
    if (loaded || !filePath) return config
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const saved = await readJsonSafe(filePath, {})
          config = normalizeBudgetConfig(saved)
          loaded = true
        } catch { /* retry next call */ } finally {
          loadPromise = null
        }
        return config
      })()
    }
    return loadPromise
  }

  function rollDay (now = Date.now()) {
    const k = localDateKey(now)
    if (k !== dayKey) {
      dayKey = k
      dailyCredits = 0
      sessionCredits.clear()
      fpEvents.clear()
    }
    const cutoff = now - 60_000
    while (minuteEvents.length && minuteEvents[0].ts < cutoff) minuteEvents.shift()
  }

  function recordAlert (reason, action, targetModel = '') {
    const item = { ts: Date.now(), reason, action, targetModel }
    alerts.unshift(item)
    if (alerts.length > 20) alerts.pop()
    eventBus?.emit?.('budget', item)
  }

  function evaluatePreRequest ({ sessionKey = 'default', ir, isFree = false, now = Date.now() } = {}) {
    if (!config.enabled) return { allowed: true, downgrade: false }
    rollDay(now)
    const sk = String(sessionKey || 'default').slice(0, 96)
    const fp = ir?.promptFingerprint || ''

    // 检测分钟级死循环风暴（重复发送完全相同的 prompt 指纹）
    let loopCount = 0
    if (fp) {
      const fpk = `${sk}:${fp}`
      const cutoff = now - 60_000
      const list = (fpEvents.get(fpk) || []).filter((t) => t >= cutoff)
      list.push(now)
      fpEvents.set(fpk, list)
      if (fpEvents.size > 256) {
        const oldest = fpEvents.keys().next().value
        if (oldest !== undefined) fpEvents.delete(oldest)
      }
      loopCount = list.length
    }

    if (isFree) return { allowed: true, downgrade: false }

    const burnLastMin = minuteEvents.reduce((s, e) => s + e.credits, 0)
    const sessTotal = sessionCredits.get(sk) || 0
    let reason = ''
    if (loopCount >= config.loopStormThreshold) {
      reason = `检测到死循环重试风暴（60 秒内相同请求 ${loopCount} 次）`
    } else if (dailyCredits >= config.dailyLimitCredits) {
      reason = `今日估算消耗（${dailyCredits.toFixed(2)}）已达上限（${config.dailyLimitCredits}）`
    } else if (sessTotal >= config.sessionLimitCredits) {
      reason = `当前会话估算消耗（${sessTotal.toFixed(2)}）已达上限（${config.sessionLimitCredits}）`
    } else if (burnLastMin >= config.burnRatePerMinCredits) {
      reason = `分钟级烧钱速率（${burnLastMin.toFixed(2)}/min）超出阈值（${config.burnRatePerMinCredits}/min）`
    }
    if (!reason) return { allowed: true, downgrade: false }

    if (config.actionOnExceed === 'block') {
      recordAlert(reason, 'block', '')
      return { allowed: false, downgrade: false, reason }
    }
    recordAlert(reason, 'downgrade_free', config.fallbackModel)
    return { allowed: true, downgrade: true, reason, targetModel: config.fallbackModel }
  }

  function recordPostRequest ({ sessionKey = 'default', promptTokens = 0, outputTokens = 0, creditMultiplier = 1, isFree = false, now = Date.now() } = {}) {
    rollDay(now)
    const hasCm = creditMultiplier !== null && creditMultiplier !== undefined && creditMultiplier !== '' && typeof creditMultiplier !== 'boolean'
    const cm = hasCm ? Number(creditMultiplier) : NaN
    if (isFree || (Number.isFinite(cm) && cm === 0)) return
    const mult = Number.isFinite(cm) && cm > 0 ? cm : 1
    // 保守估算：每 100K 折算 Token ≈ 1 基础倍率积分（用于护栏相对阈值比较）
    const totalTokens = (Number(promptTokens) || 0) + (Number(outputTokens) || 0) * 3
    const estCredits = Math.round(((totalTokens / 100_000) * mult) * 1000) / 1000
    if (estCredits <= 0) return
    dailyCredits = Math.round((dailyCredits + estCredits) * 1000) / 1000
    const sk = String(sessionKey || 'default').slice(0, 96)
    const nextSess = Math.round(((sessionCredits.get(sk) || 0) + estCredits) * 1000) / 1000
    sessionCredits.set(sk, nextSess)
    if (sessionCredits.size > 128) {
      const oldest = sessionCredits.keys().next().value
      if (oldest !== undefined) sessionCredits.delete(oldest)
    }
    minuteEvents.push({ ts: now, credits: estCredits })
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    config = normalizeBudgetConfig({ ...config, ...(patch && typeof patch === 'object' ? patch : {}) })
    if (filePath) await writeJsonAtomic(filePath, config)
    eventBus?.emit?.('budget', { action: 'config_updated', enabled: config.enabled })
    return config
  }

  function resetCounters () {
    dailyCredits = 0
    sessionCredits.clear()
    minuteEvents.length = 0
    fpEvents.clear()
    alerts.length = 0
    return { ok: true }
  }

  async function getStatus () {
    await ensureLoaded()
    rollDay()
    const burnLastMin = Math.round(minuteEvents.reduce((s, e) => s + e.credits, 0) * 1000) / 1000
    return {
      ok: true,
      config,
      usage: {
        dayKey,
        dailyCredits,
        burnLastMin,
        activeSessions: sessionCredits.size,
      },
      alerts: alerts.slice(0, 10),
    }
  }

  return {
    ensureLoaded,
    evaluatePreRequest,
    recordPostRequest,
    updateConfig,
    resetCounters,
    getStatus,
    getConfig: () => config,
  }
}

/* ───────── 4) KV 缓存打穿定位器（零正文，仅分段哈希与估算 token） ───────── */

export function createKvCacheInspector ({ capacity = 40, maxSessions = 128, eventBus = null } = {}) {
  const sessions = new Map() // `${sessionKey}|${model}` -> { systemSegments, toolSegments, messageSegments, hitPct, promptTokens, ts }
  const events = []

  function findDivergence (prevSegs, curSegs, stage) {
    const n = Math.min(prevSegs.length, curSegs.length)
    for (let i = 0; i < n; i += 1) {
      if (prevSegs[i].hash !== curSegs[i].hash) {
        return {
          stage,
          index: i,
          name: curSegs[i].name || prevSegs[i].name || '',
          kind: 'modified',
          prefixTokens: prevSegs.slice(0, i).reduce((s, x) => s + (x.estTokens || 0), 0),
          lostEstTokens: prevSegs.slice(i).reduce((s, x) => s + (x.estTokens || 0), 0),
        }
      }
    }
    if (prevSegs.length !== curSegs.length) {
      const added = curSegs.length > prevSegs.length
      if (stage === 'messages' && added) return null // 正常多轮追加消息不视为前缀打穿
      const targetSeg = added ? curSegs[n] : prevSegs[n]
      return {
        stage,
        index: n,
        name: targetSeg?.name || '',
        kind: added ? 'added' : 'removed',
        prefixTokens: prevSegs.slice(0, n).reduce((s, x) => s + (x.estTokens || 0), 0),
        lostEstTokens: prevSegs.slice(n).reduce((s, x) => s + (x.estTokens || 0), 0),
      }
    }
    return null
  }

  function buildTip (stage, name) {
    if (stage === 'system') return '请避免在 system 提示词中插入动态时间戳或每轮变化的随机字段。'
    if (stage === 'tools') return `工具 ${name || ''} 发生变动导致前缀失效；建议在「Token 节省」开启「锁定工具前缀顺序 / 尾部追加」。`
    return '早期历史消息被改写或截断；建议启用「缓存盈亏保护」或固定分块折叠策略。'
  }

  function inspectTurn ({ sessionKey = 'default', model = '', ir, promptTokens = 0, cachedTokens = 0, now = Date.now() } = {}) {
    if (!ir || !model) return null
    const sk = `${String(sessionKey || 'default').slice(0, 64)}|${String(model).slice(0, 96)}`
    const pt = Number(promptTokens) || ir.estPromptTokens || 0
    const ct = Number(cachedTokens) || 0
    const hitPct = pt > 0 ? Math.min(100, Math.round((ct / pt) * 100)) : 0
    const prev = sessions.get(sk)
    const cur = {
      model,
      systemSegments: ir.systemSegments || [],
      toolSegments: ir.toolSegments || [],
      messageSegments: ir.messageSegments || [],
      hitPct,
      promptTokens: pt,
      ts: now,
    }
    if (sessions.has(sk)) sessions.delete(sk)
    sessions.set(sk, cur)
    while (sessions.size > maxSessions) {
      const oldest = sessions.keys().next().value
      if (oldest !== undefined) sessions.delete(oldest)
      else break
    }
    if (!prev) return null

    const diff = findDivergence(prev.systemSegments, cur.systemSegments, 'system')
      || findDivergence(prev.toolSegments, cur.toolSegments, 'tools')
      || findDivergence(prev.messageSegments, cur.messageSegments, 'messages')

    const hitDrop = prev.hitPct - hitPct
    if (!diff && !(pt >= 1500 && hitDrop >= 25)) return null

    const stage = diff?.stage || 'unknown'
    const sysTok = cur.systemSegments.reduce((s, x) => s + x.estTokens, 0)
    const toolTok = cur.toolSegments.reduce((s, x) => s + x.estTokens, 0)
    const lost = diff
      ? (diff.stage === 'system'
          ? Math.max(diff.lostEstTokens, sysTok + toolTok)
          : diff.stage === 'tools'
            ? Math.max(diff.lostEstTokens, toolTok)
            : diff.lostEstTokens)
      : Math.max(0, Math.round(pt * (hitDrop / 100)))
    const item = {
      ts: now,
      model,
      stage,
      index: diff?.index ?? -1,
      name: diff?.name || '',
      kind: diff?.kind || 'hit_drop',
      prevHitPct: prev.hitPct,
      hitPct,
      lostEstTokens: lost,
      diagnosis: diff
        ? `${stage}[${diff.index}]${diff.name ? ` (${diff.name})` : ''} ${diff.kind === 'added' ? '新增' : diff.kind === 'removed' ? '移除' : '内容变动'}，估算影响约 ${lost} token 缓存`
        : `上游缓存命中率从 ${prev.hitPct}% 骤降至 ${hitPct}%`,
      fixTip: buildTip(stage, diff?.name || ''),
    }
    events.unshift(item)
    if (events.length > capacity) events.pop()
    eventBus?.emit?.('kv-cache', { model, stage, hitPct, lostEstTokens: lost })
    return item
  }

  function list ({ limit = 30 } = {}) {
    const n = Math.max(1, Math.min(capacity, Number(limit) || 30))
    return { ok: true, trackedSessions: sessions.size, items: events.slice(0, n) }
  }

  function clear () {
    events.length = 0
    sessions.clear()
    return { ok: true, cleared: true }
  }

  return { inspectTurn, list, clear }
}

/* ───────── 5) 确定性子任务本地 TTL 缓存（temperature=0） ───────── */

export function makeChatSseFromJson (bodyObj) {
  const id = bodyObj?.id || ('chatcmpl-cache-' + Date.now())
  const model = bodyObj?.model || ''
  const created = bodyObj?.created || Math.floor(Date.now() / 1000)
  const msg = bodyObj?.choices?.[0]?.message || {}
  const content = typeof msg.content === 'string' ? msg.content : ''
  const reasoning = typeof msg.reasoning_content === 'string' && msg.reasoning_content ? msg.reasoning_content : ''
  const frame1 = {
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta: { role: 'assistant', content, ...(reasoning ? { reasoning_content: reasoning } : {}) }, finish_reason: null }],
  }
  const frame2 = {
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta: {}, finish_reason: bodyObj?.choices?.[0]?.finish_reason || 'stop' }],
    ...(bodyObj?.usage ? { usage: bodyObj.usage } : {}),
  }
  return `data: ${JSON.stringify(frame1)}\n\ndata: ${JSON.stringify(frame2)}\n\ndata: [DONE]\n\n`
}

export function createSubTaskCache ({ maxEntries = 128, ttlMs = 600_000, maxHammingDistance = 3 } = {}) {
  let enabled = false
  let semanticEnabled = false
  const store = new Map() // exactCacheKey -> { bodyObj, model, usage, expiresAt, systemHash, normalizedCacheKey, simHash64 }
  const inflight = new Map() // exactKey -> Promise
  const INFLIGHT_CAP = 64
  const stats = { hits: 0, exactHits: 0, normHits: 0, simhashHits: 0, misses: 0, coalesced: 0, savedPromptTokens: 0, savedOutputTokens: 0 }

  function setEnabled (val) {
    enabled = val === true
    return enabled
  }

  function setSemanticEnabled (val) {
    semanticEnabled = val === true
    return semanticEnabled
  }

  function irKey (ir) {
    return ir?.exactCacheKey || ir?.exactKey || ''
  }

  function cloneObj (val) {
    if (!val || typeof val !== 'object') return val
    try { return structuredClone(val) } catch { return JSON.parse(JSON.stringify(val)) }
  }

  function recordHit (hitKey, hit, ir, matchKind) {
    store.delete(hitKey)
    store.set(hitKey, hit)
    stats.hits += 1
    if (matchKind === 'NORM') stats.normHits += 1
    else if (matchKind === 'SIMHASH') stats.simhashHits += 1
    else stats.exactHits += 1
    stats.savedPromptTokens += Number(hit.usage?.prompt_tokens || ir.estPromptTokens || 0)
    stats.savedOutputTokens += Number(hit.usage?.completion_tokens || 0)
    return { ...hit, matchKind, bodyObj: cloneObj(hit.bodyObj), usage: hit.usage ? cloneObj(hit.usage) : null }
  }

  function get (ir, now = Date.now()) {
    const key = irKey(ir)
    if (!enabled || !ir?.isDeterministicSubTask || !key) return null
    const exact = store.get(key)
    if (exact) {
      if (exact.expiresAt <= now) store.delete(key)
      else return recordHit(key, exact, ir, 'EXACT')
    }
    if (semanticEnabled) {
      const targetModel = String(ir.model || '')
      const targetSys = String(ir.systemHash || '')
      if (ir.normalizedCacheKey) {
        for (const [k, rec] of store.entries()) {
          if (rec.expiresAt <= now) { store.delete(k); continue }
          if (rec.model === targetModel && rec.systemHash === targetSys && rec.normalizedCacheKey === ir.normalizedCacheKey) {
            return recordHit(k, rec, ir, 'NORM')
          }
        }
      }
      if (ir.simHash64) {
        for (const [k, rec] of store.entries()) {
          if (rec.expiresAt <= now) { store.delete(k); continue }
          if (rec.model === targetModel && rec.systemHash === targetSys && rec.simHash64 && hammingDistance64(rec.simHash64, ir.simHash64) <= maxHammingDistance) {
            return recordHit(k, rec, ir, 'SIMHASH')
          }
        }
      }
    }
    stats.misses += 1
    return null
  }

  function put (ir, bodyObj, now = Date.now()) {
    const key = irKey(ir)
    if (!enabled || !ir?.isDeterministicSubTask || !key || !bodyObj || typeof bodyObj !== 'object') return false
    if (!Array.isArray(bodyObj.choices) || !bodyObj.choices.length) return false
    if (store.has(key)) store.delete(key)
    while (store.size >= maxEntries) {
      const oldest = store.keys().next().value
      if (oldest !== undefined) store.delete(oldest)
      else break
    }
    store.set(key, {
      bodyObj: cloneObj(bodyObj),
      model: String(ir.model || bodyObj.model || ''),
      usage: bodyObj.usage ? cloneObj(bodyObj.usage) : null,
      systemHash: String(ir.systemHash || ''),
      normalizedCacheKey: String(ir.normalizedCacheKey || ''),
      simHash64: String(ir.simHash64 || ''),
      expiresAt: now + ttlMs,
    })
    return true
  }

  async function runCoalesced (ir, producerFn) {
    const key = irKey(ir)
    if (!enabled || !ir?.isDeterministicSubTask || !key) {
      return await producerFn()
    }
    const hit = get(ir)
    if (hit) {
      return { hit: true, coalesced: false, value: cloneObj(hit.bodyObj) }
    }
    if (inflight.has(key)) {
      const val = await inflight.get(key)
      stats.coalesced += 1
      return { hit: false, coalesced: true, value: cloneObj(val) }
    }
    if (inflight.size >= INFLIGHT_CAP) {
      const value = await producerFn()
      return { hit: false, coalesced: false, value }
    }
    const p = Promise.resolve().then(() => producerFn())
    inflight.set(key, p)
    try {
      const value = await p
      return { hit: false, coalesced: false, value }
    } finally {
      if (inflight.get(key) === p) inflight.delete(key)
    }
  }

  function status () {
    return {
      ok: true,
      enabled,
      semanticEnabled,
      entries: store.size,
      maxEntries,
      ttlMs,
      ...stats,
    }
  }

  function clear () {
    store.clear()
    inflight.clear()
    return { ok: true, cleared: true }
  }

  return { isEnabled: () => enabled, setEnabled, setSemanticEnabled, get, put, runCoalesced, status, clear }
}

/* ───────── 6) /v1/embeddings 与 /v1/rerank 原生透传 ───────── */

export async function handleEmbeddingsOrRerank ({
  req,
  res,
  pathname,
  snap,
  readReqBody,
  resolveUpstreamModel,
  buildUpstreamHeaders,
  writeJson,
  recordCall,
  apiQuotaTracker,
  resolveCallVia,
}) {
  const startedAt = Date.now()
  let rawBuf
  let payload
  try {
    rawBuf = await readReqBody(req)
  } catch {
    return writeJson(res, 413, { error: { message: 'Request body too large', type: 'invalid_request_error' } })
  }
  try {
    payload = JSON.parse(rawBuf.toString('utf8'))
  } catch {
    return writeJson(res, 400, { error: { message: 'Invalid JSON body', type: 'invalid_request_error' } })
  }
  let requestedModel = String(payload?.model || '')
  let aliasHeader = ''
  if (Array.isArray(snap.modelAliases) && snap.modelAliases.length > 0) {
    const aliasHit = resolveModelAlias(requestedModel, snap.modelAliases)
    if (aliasHit && Array.isArray(aliasHit.targets)) {
      for (const tName of aliasHit.targets) {
        const cand = resolveUpstreamModel(snap.entries, tName)
        if (cand && cand.entry && !cand.entry.isSmartRouter) {
          const resolvedName = cand.model?.alias || tName
          aliasHeader = `${aliasHit.alias} -> ${resolvedName}`
          requestedModel = resolvedName
          break
        }
      }
    }
  }
  const target = resolveUpstreamModel(snap.entries, requestedModel)
  if (!target || !target.entry?.baseUrl) {
    return writeJson(res, 404, { error: { message: `Model not found: ${requestedModel}`, type: 'not_found_error' } })
  }
  if (target.entry.isSmartRouter) {
    return writeJson(res, 400, { error: { message: `Smart router models are not supported for ${pathname}`, type: 'invalid_request_error' } })
  }
  if (Array.isArray(req?._dmpAuth?.scopes) && req._dmpAuth.scopes.length > 0 && !req._dmpAuth.scopes.includes('*')) {
    const norm = String(target.entry.name || '').trim().toLowerCase().replace(/^dsh-model-/i, '')
    if (!req._dmpAuth.scopes.includes(norm)) {
      return writeJson(res, 403, { error: { code: 'key_scope_denied', message: '当前网关 Key 无权访问该提供商', type: 'permission_error' } })
    }
  }
  const suffix = pathname === '/v1/rerank' ? '/rerank' : '/embeddings'
  const outBody = JSON.stringify({ ...payload, model: target.upstreamModel })
  const url = `${target.entry.baseUrl}${suffix}`
  const headers = buildUpstreamHeaders(target.entry, outBody, url, false)
  const abortCtrl = new AbortController()
  const timer = setTimeout(() => {
    if (!abortCtrl.signal.aborted) abortCtrl.abort(new Error('Upstream request timeout (60s)'))
  }, 60_000)
  timer.unref?.()
  const onClientClose = () => {
    if (!res.writableFinished && !abortCtrl.signal.aborted) abortCtrl.abort()
  }
  req.on('aborted', onClientClose)
  res.on('close', onClientClose)
  const baseVia = suffix === '/rerank' ? 'gateway-rerank' : 'gateway-embeddings'
  const callVia = typeof resolveCallVia === 'function' ? resolveCallVia(req, baseVia) : baseVia
  let failed = false
  try {
    const up = await fetch(url, { method: 'POST', headers, body: outBody, signal: abortCtrl.signal })
    apiQuotaTracker?.recordHeaders?.(target.entry.name, up.headers)
    const ctype = up.headers.get('content-type') || 'application/json; charset=utf-8'
    const text = await up.text()
    failed = !up.ok
    let parsed = null
    try { parsed = JSON.parse(text) } catch { parsed = null }
    recordCall?.({
      entry: target.entry,
      modelAlias: target.model?.alias || requestedModel,
      usage: parsed?.usage ? { prompt: parsed.usage.prompt_tokens || parsed.usage.total_tokens || 0, output: 0, cached: 0 } : null,
      startedAt,
      failed,
      via: callVia,
    })
    if (res.destroyed || res.writableEnded) return undefined
    res.writeHead(up.status, {
      'Content-Type': ctype,
      'Cache-Control': 'no-store',
      ...(aliasHeader ? { 'X-Dmp-Model-Alias': aliasHeader } : {}),
    })
    res.end(text)
  } catch (e) {
    recordCall?.({ entry: target.entry, modelAlias: target.model?.alias || requestedModel, startedAt, failed: true, via: callVia })
    if (res.destroyed || res.writableEnded) return undefined
    return writeJson(res, 502, { error: { message: String(e?.message || e), type: 'upstream_error' } })
  } finally {
    clearTimeout(timer)
    req.off('aborted', onClientClose)
    res.off('close', onClientClose)
  }
}
