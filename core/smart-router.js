// core/smart-router.js — 虚拟兜底模型组（smart/*）+ 会话粘性保 KV 缓存 + 临期积分优先 / 0x 免费兜底
//
// 设计原则：
//   · 首包前无感故障转移：遇到 429/401/402/5xx 且尚未向客户端发送首包时，自动切下一候选；
//   · 会话粘性保 KV 缓存：同一会话只要当前上游未冷却，就固定走同一模型，绝不中途乱跳打穿 KV 缓存；
//   · 临期积分优先联动：仅在「新会话首轮」或「原粘性上游已冷却」时，优先消耗高紧迫度临期积分池，
//     无临期压力时可自动偏好 0x 免费模型池；
//   · 零正文留存：会话指纹仅保存首条 system/user 的 sha256 前 16 位 hex。
import { createHash } from 'node:crypto'
import { providerHealth } from './providers/resilience.js'

const FREE_PROVIDER_IDS = new Set(['pollinations', 'puter', 'gitee-ai', 'ollama', 'lmstudio'])
const CODING_MODEL_RE = /(?:coder|claude|glm|deepseek|gpt-4|gpt-5|qwen.*coder|qwen3|qwen4|o3|o4|sonnet|opus)/i
const FLAGSHIP_MODEL_RE = /(?:opus|sonnet|gpt-5|o3|o4|r1|reasoner|pro|reasoning|glm-5|deepseek-v4|max)/i
const FAST_MODEL_RE = /(?:flash|lite|mini|haiku|nano|turbo|small|fast|0x)/i
const COMPLEX_KW_RE = /(?:架构|重构|优化|排查|设计方案|并发|安全审计|内存泄漏|死锁|性能调优|refactor|architect|benchmark|algorithm|concurrency|deadlock|security\s+audit|debug)/i
const STACK_DIFF_RE = /(?:at\s+[\w.<>]+\s*\([^)]+:\d+:\d+\)|Traceback\s+\(most recent call last\)|^@@\s+-\d+,\d+\s+\+\d+,\d+\s+@@)/m
const TEXT_ONLY_ADAPTERS = new Set(['trae-cdp'])

export function classifyComplexity (payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const msgs = Array.isArray(p.messages) ? p.messages : (Array.isArray(p.input) ? p.input : [])
  const tools = Array.isArray(p.tools) ? p.tools : []
  let totalChars = 0
  let userText = ''
  let codeFences = 0
  let hasStack = false
  let turns = 0
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue
    if (m.role === 'user' || m.role === 'assistant') turns += 1
    const c = typeof m.content === 'string'
      ? m.content
      : (Array.isArray(m.content) ? m.content.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('\n') : '')
    totalChars += c.length
    if (m.role === 'user') userText += (userText ? '\n' : '') + c
    const fc = c.match(/```/g)
    if (fc) codeFences += Math.floor(fc.length / 2)
    if (!hasStack && STACK_DIFF_RE.test(c)) hasStack = true
  }
  let score = 0
  const reasons = []
  if (totalChars >= 12000) { score += 4; reasons.push('long_context') }
  else if (totalChars >= 3000) { score += 2; reasons.push('medium_context') }
  if (codeFences >= 2) { score += 2; reasons.push('multi_code_blocks') }
  else if (codeFences === 1) { score += 1; reasons.push('code_block') }
  if (hasStack) { score += 2; reasons.push('stack_or_diff') }
  if (tools.length >= 6) { score += 2; reasons.push('many_tools') }
  else if (tools.length > 0) { score += 1; reasons.push('has_tools') }
  if (turns >= 10) { score += 2; reasons.push('deep_turns') }
  else if (turns >= 4) { score += 1; reasons.push('multi_turn') }
  const kwMatches = userText.match(new RegExp(COMPLEX_KW_RE.source, 'gi')) || []
  const uniqueKws = new Set(kwMatches.map((s) => s.toLowerCase()))
  if (uniqueKws.size >= 2) { score += 4; reasons.push('complex_keywords') }
  else if (uniqueKws.size === 1) { score += 3; reasons.push('complex_keywords') }
  if (turns <= 2 && totalChars < 240 && codeFences === 0 && !hasStack && tools.length === 0 && uniqueKws.size === 0) {
    score = 0
    reasons.push('trivial_qa')
  }
  const tier = score >= 6 ? 'complex' : (score >= 2 ? 'medium' : 'simple')
  return { tier, score, reasons }
}

function entrySupportsTools (entry, model = null) {
  if (!entry || entry.account) return false
  if (model?.verifiedCapabilities?.tools === false) return false
  const ad = String(entry.adapterName || '')
  if (TEXT_ONLY_ADAPTERS.has(ad)) return false
  if (ad === 'doubao-cdp' && (entry.adapter?.emulateTools === false || entry.adapterConfig?.emulateTools === false)) return false
  return true
}

function modelSupportsVision (model) {
  if (model?.verifiedCapabilities?.vision === true) return true
  if (model?.verifiedCapabilities?.vision === false) return false
  return model?.multimodal === true
}
const MAX_STICKY_ENTRIES = 256

export function inspectRequestCapabilities (payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const msgs = Array.isArray(p.messages) ? p.messages : (Array.isArray(p.input) ? p.input : [])
  let needsVision = false
  let chars = 0
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue
    const c = m.content
    if (typeof c === 'string') {
      chars += c.length
    } else if (Array.isArray(c)) {
      for (const blk of c) {
        if (!blk || typeof blk !== 'object') continue
        if (blk.type === 'image_url' || blk.type === 'input_image' || blk.type === 'image') needsVision = true
        else if (typeof blk.text === 'string') chars += blk.text.length
      }
    }
    if (Array.isArray(m.tool_calls)) chars += JSON.stringify(m.tool_calls).length
  }
  const hasToolsArr = Array.isArray(p.tools) && p.tools.length > 0
  const hasToolChoiceObj = Boolean(p.tool_choice && typeof p.tool_choice === 'object')
  const needsTools = hasToolsArr || hasToolChoiceObj
  if (hasToolsArr) {
    try { chars += JSON.stringify(p.tools).length } catch { /* ignore */ }
  }
  return {
    needsVision,
    needsTools,
    estPromptTokens: Math.ceil(chars * 0.3),
  }
}

export const DEFAULT_SMART_GROUPS = [
  { id: 'auto', label: '动态复杂度自动路由', candidates: [] },
  { id: 'coding', label: '智能编程兜底组', candidates: [] },
  { id: 'daily', label: '日常对话省流组', candidates: [] },
  { id: 'free', label: '零成本免费兜底组', candidates: [] },
]

function sanitizeGroupId (raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
  return s.slice(0, 32)
}

export function normalizeSmartRouterConfig (raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const ttlRaw = Number(src.stickyTtlMs)
  const stickyTtlMs = Number.isFinite(ttlRaw) && ttlRaw >= 60_000 ? Math.min(24 * 3600_000, Math.round(ttlRaw)) : 1_800_000
  const byId = new Map()
  if (Array.isArray(src.groups)) {
    for (const g of src.groups) {
      if (!g || typeof g !== 'object') continue
      const id = sanitizeGroupId(g.id)
      if (!id) continue
      const label = String(g.label || id).trim().slice(0, 48) || id
      const candidates = Array.isArray(g.candidates)
        ? [...new Set(g.candidates.map((x) => String(x || '').trim()).filter((x) => x && x.length < 180 && !x.startsWith('smart/')))].slice(0, 12)
        : []
      byId.set(id, { id, label, candidates })
    }
  }
  const groups = DEFAULT_SMART_GROUPS.map((def) => {
    const ov = byId.get(def.id)
    if (ov) {
      byId.delete(def.id)
      return { id: def.id, label: ov.label || def.label, candidates: ov.candidates }
    }
    return { id: def.id, label: def.label, candidates: [] }
  })
  for (const extra of byId.values()) {
    if (groups.length >= 10) break
    groups.push(extra)
  }
  const ttftRaw = Number(src.ttftTimeoutMs)
  const ttftTimeoutMs = Number.isFinite(ttftRaw) ? Math.max(0, Math.min(120_000, Math.round(ttftRaw))) : 15_000
  const caThreshRaw = Number(src.cacheAwareThresholdTokens)
  const cacheAwareThresholdTokens = Number.isFinite(caThreshRaw) ? Math.max(1000, Math.min(500_000, Math.round(caThreshRaw))) : 20_000
  return {
    enabled: src.enabled === true,
    stickyEnabled: src.stickyEnabled !== false,
    stickyTtlMs,
    preferExpiringCredits: src.preferExpiringCredits !== false,
    freeFallbackOnSafe: src.freeFallbackOnSafe !== false,
    anthropicCacheBreakpoints: src.anthropicCacheBreakpoints === true,
    ttftTimeoutMs,
    subTaskCacheEnabled: src.subTaskCacheEnabled === true,
    semanticSubTaskCacheEnabled: src.semanticSubTaskCacheEnabled === true,
    cacheAwareFailoverEnabled: src.cacheAwareFailoverEnabled !== false,
    cacheAwareThresholdTokens,
    qualityGuardEnabled: src.qualityGuardEnabled === true,
    responseRepairEnabled: src.responseRepairEnabled !== false,
    strategyProfile: ['saver', 'balanced', 'quality', 'custom'].includes(String(src.strategyProfile || '')) ? String(src.strategyProfile) : 'balanced',
    groups,
  }
}

function extractMsgText (msg) {
  if (!msg || typeof msg !== 'object') return ''
  const c = msg.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    return c.filter((x) => x && x.type === 'text').map((x) => String(x.text || '')).join('\n')
  }
  return ''
}

export function deriveSessionStickyKey (payload, headers = {}) {
  const h = headers && typeof headers === 'object' ? headers : {}
  const explicit = String(
    h['x-session-id'] || h['x-dsh-session-id'] || payload?.session_id || ''
  ).trim()
  if (explicit) return explicit.slice(0, 96)
  const msgs = Array.isArray(payload?.messages) ? payload.messages : []
  let sys = ''
  let usr = ''
  for (const m of msgs) {
    if (!sys && (m?.role === 'system' || m?.role === 'developer')) sys = extractMsgText(m).slice(0, 512)
    if (!usr && m?.role === 'user') usr = extractMsgText(m).slice(0, 512)
    if (sys && usr) break
  }
  if (!sys && !usr) return ''
  return 'h:' + createHash('sha256').update(`${sys}\0${usr}`).digest('hex').slice(0, 16)
}

function isFreeModel (entry, model) {
  const raw = model?.creditMultiplier
  const mult = (raw !== undefined && raw !== null && raw !== '' && typeof raw !== 'boolean') ? Number(raw) : NaN
  if (Number.isFinite(mult) && mult === 0) return true
  const rawId = String(model?.raw || model?.alias || '').toLowerCase()
  if (rawId.endsWith(':free') || rawId.includes('-free')) return true
  const pname = String(entry?.name || '').toLowerCase()
  if (FREE_PROVIDER_IDS.has(pname)) return true
  return false
}

function baseProviderKey (name) {
  return String(name || '').toLowerCase().replace(/^dsh-model-/i, '')
}

function urgencyOf (creditUrgencyMap, providerName) {
  if (!creditUrgencyMap) return { urgencyScore: 0, expiring: 0, hoursLeft: null }
  const k = baseProviderKey(providerName)
  const hit = creditUrgencyMap instanceof Map ? creditUrgencyMap.get(k) : creditUrgencyMap[k]
  if (!hit || typeof hit !== 'object') return { urgencyScore: 0, expiring: 0, hoursLeft: null }
  return {
    urgencyScore: Number(hit.urgencyScore) || 0,
    expiring: Number(hit.expiring) || 0,
    hoursLeft: hit.hoursLeft == null ? null : Number(hit.hoursLeft),
  }
}

export function buildCreditUrgencyMap (snapEntriesObj, now = Date.now()) {
  const map = new Map()
  if (!snapEntriesObj || typeof snapEntriesObj !== 'object') return map
  for (const [rawKey, item] of Object.entries(snapEntriesObj)) {
    if (!item || typeof item !== 'object') continue
    const k = baseProviderKey(item.sourceId || item.id || rawKey)
    const amount = Number(item.amount ?? item.remain) || 0
    const expiring = Number(item.expiring) || 0
    let hoursLeft = null
    if (item.expiry) {
      const expMs = Date.parse(String(item.expiry))
      if (Number.isFinite(expMs) && expMs > now) hoursLeft = Math.round(((expMs - now) / 3_600_000) * 10) / 10
    }
    let urgencyScore = Number(item.urgencyScore) || 0
    if (!urgencyScore && amount > 0 && expiring > 0 && hoursLeft !== null && hoursLeft <= 336) {
      const timeFactor = hoursLeft <= 24 ? 50 : hoursLeft <= 72 ? 38 : hoursLeft <= 168 ? 26 : 14
      const wasteFactor = Math.min(35, Math.round(Math.log10(expiring + 1) * 9))
      urgencyScore = Math.min(100, timeFactor + wasteFactor)
    }
    map.set(k, { amount, expiring, hoursLeft, urgencyScore })
  }
  return map
}

export function createSmartRouter ({ health = providerHealth } = {}) {
  const stickyMap = new Map()
  const warmCacheMap = new Map() // `${sessionKey}|${provider}` -> { model, cachedTokens, ts }
  const WARM_CACHE_TTL_MS = 10 * 60_000

  function buildGatewayEntry (entries, rawCfg) {
    const cfg = normalizeSmartRouterConfig(rawCfg)
    if (!cfg.enabled) return null
    const realEntries = (Array.isArray(entries) ? entries : []).filter((e) => e && !e.isSmartRouter && !e.unconfigured && Array.isArray(e.models) && e.models.length > 0)
    if (!realEntries.length) return null
    return {
      name: 'smart',
      label: '智能兜底路由',
      displayPrefix: '智能路由',
      isSmartRouter: true,
      baseUrl: 'http://127.0.0.1/smart',
      key: '',
      models: cfg.groups.map((g) => ({
        raw: g.id,
        alias: `smart/${g.id}`,
        displayName: `智能路由 · ${g.label}`,
      })),
    }
  }

  function autoPickCandidates (entries, groupId, reqCaps = null, opts = {}) {
    const pool = []
    const needVisionDirect = Boolean(reqCaps?.needsVision && !opts.visionBridgeEnabled)
    const needTools = Boolean(reqCaps?.needsTools)
    const minCtx = reqCaps?.estPromptTokens > 0 ? Math.ceil(reqCaps.estPromptTokens * 1.05) : 0
    for (const e of (Array.isArray(entries) ? entries : [])) {
      if (!e || e.isSmartRouter || !Array.isArray(e.models)) continue
      if (needTools && !entrySupportsTools(e)) continue
      for (const m of e.models) {
        if (!m || !m.alias) continue
        if (needTools && !entrySupportsTools(e, m)) continue
        const free = isFreeModel(e, m)
        const rawLabel = String(m.raw || m.alias)
        const coding = CODING_MODEL_RE.test(rawLabel)
        const flagship = FLAGSHIP_MODEL_RE.test(rawLabel)
        const fast = FAST_MODEL_RE.test(rawLabel)
        const multimodalOk = !needVisionDirect || modelSupportsVision(m)
        const ctxOk = !minCtx || !(Number(m.contextWindow) > 0) || Number(m.contextWindow) >= minCtx
        pool.push({
          target: { entry: e, upstreamModel: m.raw, model: m },
          alias: m.alias,
          provider: e.name,
          isFree: free,
          isCoding: coding,
          isFlagship: flagship,
          isFast: fast,
          multimodalOk,
          ctxOk,
        })
      }
    }
    let filtered = pool
    const capMatched = pool.filter((x) => x.multimodalOk && x.ctxOk)
    if (capMatched.length) filtered = capMatched
    if (groupId === 'free') {
      const freeOnly = filtered.filter((x) => x.isFree)
      if (freeOnly.length) filtered = freeOnly
    } else if (groupId === 'coding') {
      const codingOnly = filtered.filter((x) => x.isCoding)
      if (codingOnly.length) filtered = codingOnly
    } else if (groupId === 'auto') {
      const tier = opts.autoTier || 'medium'
      if (tier === 'simple') {
        const light = filtered.filter((x) => x.isFree || x.isFast)
        if (light.length) filtered = light
      } else if (tier === 'complex') {
        const strong = filtered.filter((x) => x.isFlagship)
        if (strong.length) filtered = strong
      } else {
        const codingOnly = filtered.filter((x) => x.isCoding)
        if (codingOnly.length) filtered = codingOnly
      }
    }
    // 尽量跨供应商分散，每个供应商先取 1 个代表模型，最多 6 个
    const byProv = new Set()
    const picked = []
    for (const item of filtered) {
      if (picked.length >= 6) break
      if (byProv.has(item.provider)) continue
      byProv.add(item.provider)
      picked.push(item)
    }
    if (picked.length < 6) {
      for (const item of filtered) {
        if (picked.length >= 6) break
        if (picked.some((p) => p.alias === item.alias)) continue
        picked.push(item)
      }
    }
    return picked
  }

  function resolveCandidates ({ requestedModel, entries, cfg: rawCfg, creditUrgencyMap, sessionKey = '', resolveFn, payload = null, visionBridgeEnabled = false, demotedFreeSet = null, peek = false, readOnly = false, now = Date.now() }) {
    const cfg = normalizeSmartRouterConfig(rawCfg)
    const isPeek = peek === true || readOnly === true
    const req = String(requestedModel || '').trim()
    const rawGroupId = req.startsWith('smart/') ? req.slice(6) : req
    const group = cfg.groups.find((g) => g.id === sanitizeGroupId(rawGroupId)) || cfg.groups[0]
    if (!group) return { groupId: '', candidates: [] }
    const reqCaps = payload ? inspectRequestCapabilities(payload) : null
    const complexity = (group.id === 'auto' && payload) ? classifyComplexity(payload) : null
    const autoTier = complexity?.tier || ''
    const complexityScore = complexity?.score ?? 0

    let baseList = []
    if (group.candidates.length > 0 && typeof resolveFn === 'function') {
      const realEntries = (Array.isArray(entries) ? entries : []).filter((e) => e && !e.isSmartRouter && !e.unconfigured)
      const seen = new Set()
      for (const cand of group.candidates) {
        const t = resolveFn(realEntries, cand)
        if (!t || !t.entry || t.entry.isSmartRouter) continue
        const alias = t.model?.alias || cand
        if (seen.has(alias)) continue
        seen.add(alias)
        baseList.push({
          target: t,
          alias,
          provider: t.entry.name,
          isFree: isFreeModel(t.entry, t.model),
        })
      }
      if (reqCaps && baseList.length > 1) {
        const needVisionDirect = reqCaps.needsVision && !visionBridgeEnabled
        const minCtx = reqCaps.estPromptTokens > 0 ? Math.ceil(reqCaps.estPromptTokens * 1.05) : 0
        const filtered = baseList.filter((it) => {
          const e = it.target?.entry
          const m = it.target?.model
          if (reqCaps.needsTools && !entrySupportsTools(e, m)) return false
          if (needVisionDirect && !modelSupportsVision(m)) return false
          if (minCtx > 0 && Number(m?.contextWindow) > 0 && Number(m.contextWindow) < minCtx) return false
          return true
        })
        if (filtered.length > 0) baseList = filtered
      }
    }
    if (!baseList.length) {
      baseList = autoPickCandidates(entries, group.id, reqCaps, { visionBridgeEnabled, autoTier })
    }
    if (group.id === 'free' && demotedFreeSet instanceof Set && demotedFreeSet.size > 0) {
      const safeFree = baseList.filter((item) => !demotedFreeSet.has(item.alias))
      if (!safeFree.length) return { groupId: group.id, candidates: [] }
      baseList = safeFree
    }
    const annotated = baseList.map((item, idx) => {
      const cooling = !!health?.isCooling?.(item.provider, now)
      const probeAllowed = cooling
        ? false
        : (typeof health?.canAttemptProbe === 'function'
            ? health.canAttemptProbe(item.provider, now)
            : !(health?.getHealth?.(item.provider, now)?.halfOpenInFlight === true))
      const expScore = typeof health?.computeExperienceScore === 'function' ? health.computeExperienceScore(item.provider, now) : 75
      const urg = urgencyOf(creditUrgencyMap, item.provider)
      return {
        target: item.target,
        alias: item.alias,
        provider: item.provider,
        cooling: cooling || !probeAllowed,
        experienceScore: expScore,
        stickyHit: false,
        creditUrgencyRouted: false,
        urgencyScore: urg.urgencyScore,
        expiring: urg.expiring,
        hoursLeft: urg.hoursLeft,
        isFree: !!item.isFree,
        isFlagship: FLAGSHIP_MODEL_RE.test(String(item.alias || '')),
        isFast: FAST_MODEL_RE.test(String(item.alias || '')),
        isCoding: CODING_MODEL_RE.test(String(item.alias || '')),
        _origIdx: idx,
      }
    })

    const healthy = annotated.filter((c) => !c.cooling)
    const cooled = annotated.filter((c) => c.cooling)

    // 2) 检查会话粘性（仅在健康候选中置顶，绝不打穿 KV 缓存）
    let stickyAlias = ''
    if (cfg.stickyEnabled && sessionKey) {
      const sk = `${group.id}:${sessionKey}`
      const rec = stickyMap.get(sk)
      if (rec && (now - rec.ts) < cfg.stickyTtlMs) {
        stickyAlias = rec.alias
        if (!isPeek) {
          // LRU touch
          stickyMap.delete(sk)
          stickyMap.set(sk, rec)
        }
      }
    }
    const stickyHitItem = stickyAlias ? healthy.find((c) => c.alias === stickyAlias) : null
    const shouldUpgradeFromSticky = Boolean(
      group.id === 'auto' &&
      stickyHitItem &&
      complexityScore >= 7 &&
      (stickyHitItem.isFree || stickyHitItem.isFast) &&
      !stickyHitItem.isFlagship &&
      healthy.some((c) => c.isFlagship)
    )
    if (stickyHitItem && !shouldUpgradeFromSticky) {
      stickyHitItem.stickyHit = true
      const rest = healthy.filter((c) => c !== stickyHitItem)
      return { groupId: group.id, candidates: [stickyHitItem, ...rest, ...cooled], ...(autoTier ? { autoTier, complexityScore } : {}) }
    }

    // 3) 新会话首轮、原粘性上游已冷却，或复杂度突升：应用 auto 分档 / 临期积分优先 / 0x 免费兜底 / EWMA 体验评分
    let orderedHealthy = [...healthy]
    if (group.id === 'auto' && autoTier) {
      if (autoTier === 'simple') {
        orderedHealthy.sort((a, b) =>
          ((Number(b.isFree || b.isFast) - Number(a.isFree || a.isFast))) ||
          (Number(b.isFree) - Number(a.isFree)) ||
          (b.experienceScore - a.experienceScore) ||
          (a._origIdx - b._origIdx)
        )
      } else if (autoTier === 'complex') {
        orderedHealthy.sort((a, b) =>
          (Number(b.isFlagship) - Number(a.isFlagship)) ||
          (Number(b.isCoding) - Number(a.isCoding)) ||
          (b.experienceScore - a.experienceScore) ||
          (a._origIdx - b._origIdx)
        )
      } else {
        orderedHealthy.sort((a, b) =>
          (Number(b.isCoding) - Number(a.isCoding)) ||
          (b.experienceScore - a.experienceScore) ||
          (a._origIdx - b._origIdx)
        )
      }
      return { groupId: group.id, candidates: [...orderedHealthy, ...cooled], autoTier, complexityScore }
    }
    if (group.id !== 'free' && cfg.preferExpiringCredits) {
      const hasUrgent = orderedHealthy.some((c) => c.urgencyScore >= 25 || (c.expiring > 0 && c.hoursLeft !== null && c.hoursLeft <= 168))
      if (hasUrgent) {
        orderedHealthy.sort((a, b) => (b.urgencyScore - a.urgencyScore) || (b.experienceScore - a.experienceScore) || (a._origIdx - b._origIdx))
        const top = orderedHealthy[0]
        if (top && (top.urgencyScore >= 25 || (top.expiring > 0 && top.hoursLeft !== null && top.hoursLeft <= 168))) {
          top.creditUrgencyRouted = true
        }
        return { groupId: group.id, candidates: [...orderedHealthy, ...cooled] }
      }
    }
    if (group.id === 'free' || cfg.freeFallbackOnSafe) {
      const hasFree = orderedHealthy.some((c) => c.isFree)
      if (hasFree) {
        orderedHealthy.sort((a, b) => (Number(b.isFree) - Number(a.isFree)) || (b.experienceScore - a.experienceScore) || (a._origIdx - b._origIdx))
        return { groupId: group.id, candidates: [...orderedHealthy, ...cooled] }
      }
    }
    orderedHealthy.sort((a, b) => (b.experienceScore - a.experienceScore) || (a._origIdx - b._origIdx))
    return { groupId: group.id, candidates: [...orderedHealthy, ...cooled], ...(autoTier ? { autoTier, complexityScore } : {}) }
  }

  function commitSticky (groupId, sessionKey, alias, now = Date.now()) {
    if (!groupId || !sessionKey || !alias) return
    const sk = `${sanitizeGroupId(groupId)}:${String(sessionKey).slice(0, 96)}`
    if (stickyMap.has(sk)) stickyMap.delete(sk)
    while (stickyMap.size >= MAX_STICKY_ENTRIES) {
      const oldest = stickyMap.keys().next().value
      if (oldest !== undefined) stickyMap.delete(oldest)
      else break
    }
    stickyMap.set(sk, { alias: String(alias), ts: now })
  }

  function clearSticky () {
    stickyMap.clear()
    warmCacheMap.clear()
  }

  function noteWarmCache (sessionKey, { provider = '', model = '', cachedTokens = 0, now = Date.now() } = {}) {
    const sk = String(sessionKey || '').trim().slice(0, 96)
    const prov = String(provider || '').trim()
    const ct = Number(cachedTokens) || 0
    if (!sk || !prov || ct <= 0) return
    const key = `${sk}|${prov}`
    if (warmCacheMap.has(key)) warmCacheMap.delete(key)
    while (warmCacheMap.size >= MAX_STICKY_ENTRIES) {
      const oldest = warmCacheMap.keys().next().value
      if (oldest !== undefined) warmCacheMap.delete(oldest)
      else break
    }
    warmCacheMap.set(key, { model: String(model || ''), cachedTokens: ct, ts: now })
  }

  function hasWarmCache (sessionKey, provider, { threshold = 20000, now = Date.now() } = {}) {
    const sk = String(sessionKey || '').trim().slice(0, 96)
    const prov = String(provider || '').trim()
    if (!sk || !prov) return false
    const rec = warmCacheMap.get(`${sk}|${prov}`)
    if (!rec || (now - rec.ts) > WARM_CACHE_TTL_MS) return false
    return rec.cachedTokens >= (Number(threshold) || 20000)
  }

  function shouldPreferCacheAwareRetry (sessionKey, provider, status, { threshold = 20000, now = Date.now() } = {}) {
    if (status !== 429 && status !== 503) return { preferRetry: false, cachedTokens: 0, backoffMs: 0 }
    const sk = String(sessionKey || '').trim().slice(0, 96)
    const prov = String(provider || '').trim()
    if (!sk || !prov) return { preferRetry: false, cachedTokens: 0, backoffMs: 0 }
    const rec = warmCacheMap.get(`${sk}|${prov}`)
    if (!rec || (now - rec.ts) > WARM_CACHE_TTL_MS) return { preferRetry: false, cachedTokens: 0, backoffMs: 0 }
    if (rec.cachedTokens < (Number(threshold) || 20000)) return { preferRetry: false, cachedTokens: rec.cachedTokens, backoffMs: 0 }
    return { preferRetry: true, cachedTokens: rec.cachedTokens, backoffMs: 600 }
  }

  function stickyCount () {
    return stickyMap.size
  }

  function computeSynergyRecommendation ({ entries = [], creditLines = [] } = {}) {
    const realEntries = (Array.isArray(entries) ? entries : []).filter((e) => e && !e.isSmartRouter && !e.account && Array.isArray(e.models) && e.models.length > 0)
    const entryByKey = new Map()
    for (const e of realEntries) {
      entryByKey.set(baseProviderKey(e.name), e)
    }
    const sortedLines = [...(Array.isArray(creditLines) ? creditLines : [])]
      .filter((l) => l && l.id && Number(l.amount) > 0)
      .sort((a, b) => (Number(b.urgencyScore) || 0) - (Number(a.urgencyScore) || 0) || (Number(b.projectedWaste) || 0) - (Number(a.projectedWaste) || 0))
    for (const line of sortedLines) {
      const u = Number(line.urgencyScore) || 0
      const exp = Number(line.expiring) || 0
      const h = line.hoursLeft == null ? null : Number(line.hoursLeft)
      if (u < 25 && !(exp > 0 && h !== null && h <= 168)) continue
      const ent = entryByKey.get(baseProviderKey(line.sourceId || line.id))
      if (!ent) continue
      const model = ent.models.find((m) => CODING_MODEL_RE.test(String(m?.raw || m?.alias))) || ent.models[0]
      if (!model?.alias) continue
      return {
        mode: 'expiring_credit',
        provider: ent.name,
        recommendedModel: model.alias,
        urgencyScore: u,
        expiring: exp,
        hoursLeft: h,
        reason: `检测到 ${line.label || ent.name} 有临期积分（紧迫度 ${u}${exp > 0 ? `，待作废 ${exp}` : ''}${h !== null ? `，剩余 ${h}h` : ''}），建议优先消耗`,
      }
    }
    // 无临期积分压力：优先推荐 0x 免费模型
    for (const e of realEntries) {
      const freeModel = e.models.find((m) => isFreeModel(e, m))
      if (freeModel?.alias) {
        return {
          mode: 'free_fallback',
          provider: e.name,
          recommendedModel: freeModel.alias,
          urgencyScore: 0,
          expiring: 0,
          hoursLeft: null,
          reason: `当前无高风险临期积分，建议优先使用 0x / 免费模型 ${freeModel.alias} 节省额度`,
        }
      }
    }
    return {
      mode: 'none',
      provider: '',
      recommendedModel: '',
      urgencyScore: 0,
      expiring: 0,
      hoursLeft: null,
      reason: '当前没有可推荐的临期积分线路或 0x 免费模型',
    }
  }

  return {
    buildGatewayEntry,
    resolveCandidates,
    commitSticky,
    clearSticky,
    stickyCount,
    computeSynergyRecommendation,
    noteWarmCache,
    hasWarmCache,
    shouldPreferCacheAwareRetry,
  }
}
