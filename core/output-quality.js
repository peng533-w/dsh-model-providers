// core/output-quality.js — 输出质量守卫 + 帕累托策略档位选型 + 声明式规则中间件钩子（零 eval、零第三方依赖）
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from './store.js'

/* ───────── 1) 输出质量守卫（检测伪成功：空响应 / 复读死循环 / 损坏 JSON / 未闭合代码块） ───────── */

function detectNgramLoop (text) {
  const s = String(text || '')
  if (s.length < 120) return null
  // 检查连续重复片段（如 "abcde...abcde...abcde...abcde..."）
  const tail = s.slice(-400)
  const repeatMatch = /(.{12,80}?)\1{3,}/s.exec(tail)
  if (repeatMatch) {
    return { detail: `检测到连续重复片段（长度 ${repeatMatch[1].length} 字 × 4+ 次）` }
  }
  // 检查 16-char n-gram 唯一率过低
  if (s.length >= 260) {
    const step = 8
    const grams = new Map()
    let total = 0
    for (let i = 0; i <= s.length - 16; i += step) {
      const g = s.slice(i, i + 16)
      if (!g.trim()) continue
      total += 1
      grams.set(g, (grams.get(g) || 0) + 1)
    }
    if (total >= 20 && (grams.size / total) < 0.35) {
      return { detail: `内容重复率异常（唯一片段比 ${Math.round((grams.size / total) * 100)}%）` }
    }
  }
  return null
}

function stripJsonFence (text) {
  const t = String(text || '').trim()
  const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t)
  return m ? m[1].trim() : t
}

export function inspectModelOutput (text, { expectJson = false, finishReason = '', allowEmptyWithToolCalls = false } = {}) {
  if (allowEmptyWithToolCalls) return { ok: true, issue: '', detail: '' }
  const s = String(text ?? '')
  if (!s.trim()) {
    return { ok: false, issue: 'empty_response', detail: '上游返回 200 但回复正文为空' }
  }
  const loop = detectNgramLoop(s)
  if (loop) {
    return { ok: false, issue: 'ngram_loop', detail: loop.detail }
  }
  if (expectJson) {
    try {
      JSON.parse(stripJsonFence(s))
    } catch {
      return { ok: false, issue: 'invalid_json', detail: '要求 JSON 输出但返回内容无法解析为合法 JSON' }
    }
  }
  if (finishReason === 'stop' && s.length >= 40) {
    const fences = (s.match(/```/g) || []).length
    if (fences % 2 === 1) {
      return { ok: false, issue: 'unclosed_code_fence', detail: '回复结束但存在未闭合的 Markdown 代码块' }
    }
  }
  return { ok: true, issue: '', detail: '' }
}

export function isJsonExpected (payload) {
  if (!payload || typeof payload !== 'object') return false
  const rt = payload.response_format?.type
  return rt === 'json_object' || rt === 'json_schema'
}

/* ───────── 2) 帕累托策略档位选型（省钱 / 均衡 / 质量） ───────── */

export const STRATEGY_PROFILES = Object.freeze({
  saver: { id: 'saver', label: '极度省钱', weights: { cost: 0.50, speed: 0.20, reliability: 0.15, capability: 0.15 } },
  balanced: { id: 'balanced', label: '均衡推荐', weights: { cost: 0.25, speed: 0.25, reliability: 0.25, capability: 0.25 } },
  quality: { id: 'quality', label: '极致质量', weights: { cost: 0.05, speed: 0.15, reliability: 0.30, capability: 0.50 } },
})

const TOP_CAP_RE = /(?:opus|sonnet-4|gpt-5|gpt-4\.1|o3|o4|deepseek-r1|deepseek-v4-pro|deepseek-v3|glm-5|qwen4-max|qwen3\.8-max|kimi-k2)/i
const MID_CAP_RE = /(?:coder|flash|turbo|mini|deepseek-v4|qwen3|glm-4)/i

export function computeParetoRanking ({ entries = [], healthSnapshot = {}, arenaResults = [], strategy = 'balanced' } = {}) {
  const prof = STRATEGY_PROFILES[strategy] || STRATEGY_PROFILES.balanced
  const arenaMap = new Map()
  for (const r of Array.isArray(arenaResults) ? arenaResults : []) {
    if (r?.model && r.ok) arenaMap.set(r.model, r)
  }
  const ranked = []
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || e.isSmartRouter || !Array.isArray(e.models)) continue
    const h = healthSnapshot?.[e.name] || null
    const cooling = Number(h?.cooldownSec) > 0
    const relScore = cooling ? 10 : Math.round((Number(h?.ewmaSuccessRate ?? 0.95)) * 100)
    for (const m of e.models) {
      if (!m || !m.alias) continue
      const rawMult = m.creditMultiplier
      const parsedMult = (rawMult !== undefined && rawMult !== null && rawMult !== '' && typeof rawMult !== 'boolean') ? Number(rawMult) : NaN
      const mult = Number.isFinite(parsedMult) ? parsedMult : -1
      const isFree = mult === 0 || /:free$|-free/i.test(String(m.raw || m.alias))
      const costScore = isFree ? 100 : (mult > 0 ? Math.max(5, Math.round(100 - Math.min(95, mult * 80))) : 55)
      const arena = arenaMap.get(m.alias)
      const ttft = arena?.ttftMs || Number(h?.ewmaTtftMs) || Number(h?.latencyMs) || 1200
      const tps = arena?.tokPerSec || Number(h?.ewmaTokPerSec) || 40
      const speedScore = Math.max(10, Math.min(100, Math.round(60 * Math.max(0, 1 - ttft / 6000) + 40 * Math.min(1, tps / 80))))
      let capScore = 58
      if (TOP_CAP_RE.test(m.alias)) capScore = 95
      else if (MID_CAP_RE.test(m.alias)) capScore = 76
      if (m.multimodal) capScore = Math.min(100, capScore + 4)
      if (Number(m.contextWindow) >= 128000) capScore = Math.min(100, capScore + 3)

      const w = prof.weights
      const score = Math.round(costScore * w.cost + speedScore * w.speed + relScore * w.reliability + capScore * w.capability)
      ranked.push({
        alias: m.alias,
        provider: e.name,
        isFree,
        creditMultiplier: mult >= 0 ? mult : null,
        score,
        costScore,
        speedScore,
        reliabilityScore: relScore,
        capabilityScore: capScore,
        cooling,
      })
    }
  }
  ranked.sort((a, b) => (Number(a.cooling) - Number(b.cooling)) || (b.score - a.score) || a.alias.localeCompare(b.alias))
  const freeModels = ranked.filter((x) => x.isFree && !x.cooling).slice(0, 6).map((x) => x.alias)
  const codingCandidates = ranked.filter((x) => !x.cooling).slice(0, 6).map((x) => x.alias)
  const plannerPick = [...ranked].filter((x) => !x.cooling).sort((a, b) => (b.capabilityScore - a.capabilityScore) || (b.reliabilityScore - a.reliabilityScore))[0]?.alias || ''
  const executorPick = [...ranked].filter((x) => !x.cooling).sort((a, b) => (b.costScore * 0.6 + b.speedScore * 0.4) - (a.costScore * 0.6 + a.speedScore * 0.4))[0]?.alias || ''
  return {
    ok: true,
    strategy: prof.id,
    label: prof.label,
    weights: prof.weights,
    recommendedGroups: {
      coding: codingCandidates,
      daily: (strategy === 'saver' && freeModels.length ? freeModels : codingCandidates).slice(0, 6),
      free: freeModels,
    },
    recommendedOrchestrator: {
      planner: plannerPick,
      executor: executorPick,
    },
    topModels: ranked.slice(0, 12),
  }
}

/* ───────── 3) 轻量化声明式规则中间件钩子（modelHome/hooks/rules.json，零 eval） ───────── */

const FORBIDDEN_HEADERS = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'authorization', 'x-api-key',
  'cookie', 'set-cookie', 'keep-alive', 'upgrade', 'te', 'trailer',
])
const DROP_ALLOWED_FIELDS = new Set([
  'reasoning_effort', 'reasoning', 'stream_options', 'frequency_penalty', 'presence_penalty',
  'top_p', 'seed', 'logit_bias', 'parallel_tool_calls', 'store', 'user',
])

function globToRegex (pattern) {
  const s = String(pattern || '').trim()
  if (!s) return null
  const esc = s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${esc}$`, 'i')
}

export function normalizeHookRule (raw, idx = 0) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const id = String(s.id || `rule-${idx + 1}`).trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 48) || `rule-${idx + 1}`
  const dropFields = Array.isArray(s.dropFields)
    ? [...new Set(s.dropFields.map((x) => String(x || '').trim()).filter((x) => DROP_ALLOWED_FIELDS.has(x)))]
    : []
  const addHeaders = {}
  if (s.addHeaders && typeof s.addHeaders === 'object') {
    let n = 0
    for (const [k, v] of Object.entries(s.addHeaders)) {
      if (n >= 8) break
      const lk = String(k || '').trim().toLowerCase()
      if (!/^[a-z0-9-]+$/.test(lk) || FORBIDDEN_HEADERS.has(lk)) continue
      addHeaders[lk] = String(v ?? '').replace(/[\r\n]/g, '').slice(0, 200)
      n += 1
    }
  }
  const temp = s.setTemperature !== undefined && s.setTemperature !== null && s.setTemperature !== ''
    ? Math.max(0, Math.min(2, Number(s.setTemperature)))
    : null
  const maxTok = s.setMaxTokens !== undefined && s.setMaxTokens !== null && s.setMaxTokens !== ''
    ? Math.max(16, Math.min(131072, Math.round(Number(s.setMaxTokens))))
    : null
  return {
    id,
    enabled: s.enabled !== false,
    matchProvider: String(s.matchProvider || '').trim().slice(0, 64),
    matchModel: String(s.matchModel || '').trim().slice(0, 120),
    rewriteModel: String(s.rewriteModel || '').trim().slice(0, 160),
    setTemperature: Number.isFinite(temp) ? temp : null,
    setMaxTokens: Number.isFinite(maxTok) ? maxTok : null,
    dropFields,
    addHeaders,
    stripSystemSubstring: String(s.stripSystemSubstring || '').slice(0, 120),
  }
}

const STAT_THROTTLE_MS = 2000

export function createHookEngine ({ modelHome = '' } = {}) {
  const rulesPath = modelHome ? join(modelHome, 'hooks', 'rules.json') : ''
  let lastSig = ''
  let lastStatCheckAt = 0
  let rules = []
  let compiledRules = []
  let loadPromise = null

  function setRules (rawList, sig) {
    rules = rawList.slice(0, 32).map((r, i) => normalizeHookRule(r, i))
    compiledRules = rules.map((rule) => ({
      rule,
      providerRx: rule.matchProvider ? globToRegex(rule.matchProvider) : null,
      modelRx: rule.matchModel ? globToRegex(rule.matchModel) : null,
    }))
    lastSig = sig
    lastStatCheckAt = Date.now()
  }

  function reloadIfNeeded () {
    if (!rulesPath) {
      setRules([], '')
      return rules
    }
    const now = Date.now()
    if (lastStatCheckAt > 0 && (now - lastStatCheckAt) < STAT_THROTTLE_MS) return rules
    lastStatCheckAt = now
    if (!existsSync(rulesPath)) {
      setRules([], '')
      return rules
    }
    try {
      const st = statSync(rulesPath)
      const sig = `${st.mtimeMs}:${st.size}`
      if (sig === lastSig) return rules
      const doc = JSON.parse(readFileSync(rulesPath, 'utf8'))
      const rawList = Array.isArray(doc) ? doc : (Array.isArray(doc?.rules) ? doc.rules : [])
      setRules(rawList, sig)
    } catch { /* keep previous valid rules */ }
    return rules
  }

  async function ensureLoaded () {
    if (!rulesPath || !existsSync(rulesPath)) {
      setRules([], '')
      return rules
    }
    let sig = ''
    try {
      const st = statSync(rulesPath)
      sig = `${st.mtimeMs}:${st.size}`
      lastStatCheckAt = Date.now()
      if (sig === lastSig) return rules
    } catch {
      return rules
    }
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const doc = await readJsonSafe(rulesPath, [])
          const rawList = Array.isArray(doc) ? doc : (Array.isArray(doc?.rules) ? doc.rules : [])
          setRules(rawList, sig)
        } catch { /* keep previous valid rules */ } finally {
          loadPromise = null
        }
        return rules
      })()
    }
    return loadPromise
  }

  function applyHooks (payload, { provider = '', model = '' } = {}) {
    reloadIfNeeded()
    if (!compiledRules.length || !payload || typeof payload !== 'object') {
      return { payload, extraHeaders: {}, appliedRuleIds: [], rewrittenModel: '' }
    }
    let cur = payload
    const extraHeaders = {}
    const appliedRuleIds = []
    let rewrittenModel = ''
    for (const { rule, providerRx, modelRx } of compiledRules) {
      if (!rule.enabled) continue
      if (providerRx && !providerRx.test(String(provider || ''))) continue
      if (modelRx && !modelRx.test(String(model || cur.model || ''))) continue
      appliedRuleIds.push(rule.id)
      let cloned = cur === payload ? { ...cur } : cur
      if (rule.rewriteModel) {
        cloned.model = rule.rewriteModel
        rewrittenModel = rule.rewriteModel
      }
      if (rule.setTemperature !== null) cloned.temperature = rule.setTemperature
      if (rule.setMaxTokens !== null) cloned.max_tokens = rule.setMaxTokens
      for (const f of rule.dropFields) delete cloned[f]
      if (rule.stripSystemSubstring && Array.isArray(cloned.messages)) {
        cloned.messages = cloned.messages.map((m) => {
          if (m?.role === 'system' && typeof m.content === 'string' && m.content.includes(rule.stripSystemSubstring)) {
            return { ...m, content: m.content.split(rule.stripSystemSubstring).join('') }
          }
          return m
        })
      }
      Object.assign(extraHeaders, rule.addHeaders)
      cur = cloned
    }
    return { payload: cur, extraHeaders, appliedRuleIds, rewrittenModel }
  }

  async function upsertRule (raw) {
    await ensureLoaded()
    const norm = normalizeHookRule(raw, rules.length)
    const next = [...rules]
    const idx = next.findIndex((r) => r.id === norm.id)
    if (idx >= 0) next[idx] = norm
    else next.push(norm)
    const trimmed = next.slice(0, 32)
    let sig = ''
    if (rulesPath) {
      await writeJsonAtomic(rulesPath, { version: 1, rules: trimmed })
      try {
        const st = statSync(rulesPath)
        sig = `${st.mtimeMs}:${st.size}`
      } catch { sig = '' }
    }
    setRules(trimmed, sig)
    return { ok: true, rule: norm, rules }
  }

  async function deleteRule (id) {
    await ensureLoaded()
    const clean = String(id || '').trim()
    const before = rules.length
    const trimmed = rules.filter((r) => r.id !== clean)
    let sig = ''
    if (rulesPath) {
      await writeJsonAtomic(rulesPath, { version: 1, rules: trimmed })
      try {
        const st = statSync(rulesPath)
        sig = `${st.mtimeMs}:${st.size}`
      } catch { sig = '' }
    }
    setRules(trimmed, sig)
    return { ok: true, removed: before - rules.length, rules }
  }

  async function listRules () {
    await ensureLoaded()
    return { ok: true, path: rulesPath, rules }
  }

  return { ensureLoaded, applyHooks, upsertRule, deleteRule, listRules }
}
