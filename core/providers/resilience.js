// core/providers/resilience.js — 公共上游弹性层（错误分类 / 冷却追踪 / 脱敏 / 目录 TTL 判断）
//
// 纯 Node.js 零外部依赖，供各适配器与控制层共享：
//   · sanitizeErrorText()     — 脱敏 JWT / GitHub token / API Key / Bearer / tid
//   · parseRetryAfterSec()    — 解析 Retry-After（秒数或 HTTP-date），钳位 [5, 300]
//   · classifyUpstreamStatus()— 统一 HTTP 状态到 kind 分类
//   · CooldownTracker         — 冷却状态与延迟追踪器
//   · providerHealth          — 进程级共享实例
//   · isCatalogFresh()        — 模型目录 6 小时 TTL 判断

export const MODEL_CATALOG_TTL_MS = 6 * 3600 * 1000
export const HALF_OPEN_PROBE_TTL_MS = 60_000

const clamp = (n, min, max) => Math.max(min, Math.min(max, n))

export function sanitizeErrorText (err) {
  const raw = err && typeof err === 'object' && 'message' in err ? String(err.message || '') : String(err ?? '')
  return raw
    .replace(/\beyJ[\w-]{10,}(?:\.[\w-]+){0,2}\b/g, '<jwt>')
    .replace(/\bgh[opus]_[A-Za-z0-9_]{16,}\b/g, '<gh_token>')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '<api_key>')
    .replace(/\bBearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/\btid=[^;\s]+/gi, 'tid=<redacted>')
    .slice(0, 300)
}

export function parseRetryAfterSec (headers, fallback = 30) {
  const def = clamp(Number.isFinite(Number(fallback)) ? Math.round(Number(fallback)) : 30, 5, 300)
  if (!headers) return def
  let raw = ''
  try {
    if (typeof headers.get === 'function') raw = String(headers.get('retry-after') || headers.get('Retry-After') || '').trim()
    else if (typeof headers === 'object') raw = String(headers['retry-after'] || headers['Retry-After'] || '').trim()
  } catch {
    return def
  }
  if (!raw) return def
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const sec = Math.ceil(Number(raw))
    return Number.isFinite(sec) ? clamp(sec, 5, 300) : def
  }
  const ts = Date.parse(raw)
  if (Number.isFinite(ts)) {
    const sec = Math.ceil((ts - Date.now()) / 1000)
    return sec > 0 ? clamp(sec, 5, 300) : 5
  }
  return def
}

export function classifyUpstreamStatus (status, bodyText = '') {
  const st = Number(status) || 0
  if (st === 401) return { status: 401, kind: 'authentication' }
  if (st === 402) return { status: 402, kind: 'hard_credit' }
  if (st === 429) return { status: 429, kind: 'soft_rate' }
  if (st === 404) return { status: 404, kind: 'not_found' }
  if (st >= 500) return { status: st, kind: 'server' }
  if (st === 403 && /quota|insufficient|credit/i.test(String(bodyText || ''))) {
    return { status: 402, kind: 'hard_credit' }
  }
  return { status: st || 502, kind: 'client' }
}

export class CooldownTracker {
  constructor () {
    this._map = new Map()
  }

  _ensure (providerId) {
    const key = String(providerId || '').trim()
    if (!key) return null
    let rec = this._map.get(key)
    if (!rec) {
      rec = {
        status: 'ok',
        cooldownUntilMs: 0,
        lastError: '',
        lastOkAt: null,
        latencyMs: 0,
        consecutiveFailures: 0,
        ewmaLatencyMs: 0,
        ewmaTtftMs: 0,
        ewmaTokPerSec: 0,
        ewmaSuccessRate: 1,
        totalCalls: 0,
        halfOpenPending: false,
        halfOpenInFlight: false,
        halfOpenProbeSince: 0,
      }
      this._map.set(key, rec)
    }
    return rec
  }

  markSuccess (providerId, latencyMs = 0, meta = {}) {
    const rec = this._ensure(providerId)
    if (!rec) return
    const lat = Number.isFinite(Number(latencyMs)) && Number(latencyMs) > 0 ? Math.round(Number(latencyMs)) : 0
    const ttft = Number.isFinite(Number(meta?.ttftMs)) && Number(meta.ttftMs) > 0 ? Math.round(Number(meta.ttftMs)) : 0
    const tps = Number.isFinite(Number(meta?.tokPerSec)) && Number(meta.tokPerSec) > 0 ? Math.round(Number(meta.tokPerSec) * 10) / 10 : 0
    rec.status = 'ok'
    rec.cooldownUntilMs = 0
    rec.lastError = ''
    rec.consecutiveFailures = 0
    rec.lastOkAt = new Date().toISOString()
    rec.latencyMs = lat
    rec.totalCalls += 1
    rec.halfOpenPending = false
    rec.halfOpenInFlight = false
    rec.halfOpenProbeSince = 0
    rec.ewmaSuccessRate = rec.ewmaSuccessRate * 0.8 + 0.2
    if (lat > 0) rec.ewmaLatencyMs = rec.ewmaLatencyMs > 0 ? Math.round(rec.ewmaLatencyMs * 0.7 + lat * 0.3) : lat
    if (ttft > 0) rec.ewmaTtftMs = rec.ewmaTtftMs > 0 ? Math.round(rec.ewmaTtftMs * 0.7 + ttft * 0.3) : ttft
    if (tps > 0) rec.ewmaTokPerSec = rec.ewmaTokPerSec > 0 ? Math.round((rec.ewmaTokPerSec * 0.7 + tps * 0.3) * 10) / 10 : tps
  }

  markFailure (providerId, { status = 0, kind = 'error', retryAfterSec = 0, message = '' } = {}) {
    const rec = this._ensure(providerId)
    if (!rec) return
    const now = Date.now()
    const hadCooldown = rec.cooldownUntilMs > 0
    const failedProbe = rec.halfOpenInFlight || (rec.halfOpenPending && rec.cooldownUntilMs <= now)
    rec.consecutiveFailures += 1
    rec.totalCalls += 1
    rec.ewmaSuccessRate = rec.ewmaSuccessRate * 0.8
    rec.halfOpenInFlight = false
    rec.halfOpenProbeSince = 0
    rec.lastError = sanitizeErrorText(message || (status ? `HTTP ${status}` : kind))
    const effKind = kind || (status ? classifyUpstreamStatus(status, message).kind : 'error')
    const backoffMul = failedProbe ? Math.min(4, Math.pow(1.6, Math.max(0, rec.consecutiveFailures - 1))) : 1
    if (effKind === 'soft_rate') {
      const baseWait = clamp(Number.isFinite(Number(retryAfterSec)) && Number(retryAfterSec) > 0 ? Math.round(Number(retryAfterSec)) : 30, 5, 300)
      const wait = clamp(Math.round(baseWait * backoffMul), 5, 300)
      rec.status = 'rate_limited'
      rec.cooldownUntilMs = now + wait * 1000
      rec.halfOpenPending = true
    } else if (effKind === 'authentication') {
      rec.status = 'auth_error'
      rec.cooldownUntilMs = now + Math.round(15 * 1000 * backoffMul)
      rec.halfOpenPending = true
    } else if (effKind === 'hard_credit') {
      rec.status = 'quota_error'
      rec.cooldownUntilMs = now + Math.round(120 * 1000 * Math.min(2.5, backoffMul))
      rec.halfOpenPending = true
    } else {
      rec.status = 'error'
      if (rec.consecutiveFailures >= 2) {
        rec.cooldownUntilMs = now + Math.round(15 * 1000 * backoffMul)
        rec.halfOpenPending = true
      } else if (!hadCooldown) {
        rec.halfOpenPending = false
      }
    }
  }

  canAttemptProbe (providerId, now = Date.now()) {
    const rec = this._map.get(String(providerId || '').trim())
    if (!rec) return true
    if (rec.cooldownUntilMs > now) return false
    if (rec.status !== 'ok' && rec.halfOpenPending) {
      if (rec.halfOpenInFlight) {
        if (rec.halfOpenProbeSince > 0 && (now - rec.halfOpenProbeSince) >= HALF_OPEN_PROBE_TTL_MS) {
          return true
        }
        return false
      }
      return true
    }
    return true
  }

  releaseProbe (providerId) {
    const rec = this._map.get(String(providerId || '').trim())
    if (!rec) return
    rec.halfOpenInFlight = false
    rec.halfOpenProbeSince = 0
  }

  tryAcquireProbe (providerId, now = Date.now()) {
    const rec = this._map.get(String(providerId || '').trim())
    if (!rec) return true
    if (rec.cooldownUntilMs > now) return false
    if (rec.status !== 'ok' && rec.halfOpenPending) {
      if (rec.halfOpenInFlight) {
        if (rec.halfOpenProbeSince > 0 && (now - rec.halfOpenProbeSince) >= HALF_OPEN_PROBE_TTL_MS) {
          rec.halfOpenProbeSince = now
          return true
        }
        return false
      }
      rec.halfOpenInFlight = true
      rec.halfOpenProbeSince = now
      return true
    }
    return true
  }

  computeExperienceScore (providerId, now = Date.now()) {
    const rec = this._map.get(String(providerId || '').trim())
    if (!rec || rec.totalCalls === 0) return 75
    if (rec.cooldownUntilMs > now) return 0
    const sr = Math.max(0, Math.min(1, rec.ewmaSuccessRate))
    const ttftBase = rec.ewmaTtftMs > 0 ? rec.ewmaTtftMs : rec.ewmaLatencyMs
    const ttftPart = ttftBase > 0 ? Math.max(0, Math.min(1, 1 - (ttftBase - 300) / 8000)) : 0.7
    const tpsPart = rec.ewmaTokPerSec > 0 ? Math.max(0, Math.min(1, rec.ewmaTokPerSec / 80)) : 0.6
    return Math.round(sr * 60 + ttftPart * 25 + tpsPart * 15)
  }

  isCooling (providerId, now = Date.now()) {
    const rec = this._map.get(String(providerId || '').trim())
    return !!(rec && rec.cooldownUntilMs > now)
  }

  getHealth (providerId, now = Date.now()) {
    const rec = this._map.get(String(providerId || '').trim())
    if (!rec) return null
    const cooldownSec = rec.cooldownUntilMs > now ? Math.ceil((rec.cooldownUntilMs - now) / 1000) : 0
    return {
      status: rec.status,
      cooldownSec,
      lastError: rec.lastError,
      lastOkAt: rec.lastOkAt,
      latencyMs: rec.latencyMs,
      consecutiveFailures: rec.consecutiveFailures,
      ewmaLatencyMs: rec.ewmaLatencyMs,
      ewmaTtftMs: rec.ewmaTtftMs,
      ewmaTokPerSec: rec.ewmaTokPerSec,
      ewmaSuccessRate: Math.round(rec.ewmaSuccessRate * 1000) / 1000,
      experienceScore: this.computeExperienceScore(providerId, now),
      halfOpenPending: rec.halfOpenPending,
      halfOpenInFlight: rec.halfOpenInFlight,
    }
  }

  snapshotAll (now = Date.now()) {
    const out = {}
    for (const [id, rec] of this._map.entries()) {
      const cooldownSec = rec.cooldownUntilMs > now ? Math.ceil((rec.cooldownUntilMs - now) / 1000) : 0
      if (rec.status === 'ok' && cooldownSec === 0) continue
      out[id] = {
        status: rec.status,
        cooldownSec,
        lastError: rec.lastError,
        lastOkAt: rec.lastOkAt,
        latencyMs: rec.latencyMs,
        consecutiveFailures: rec.consecutiveFailures,
      }
    }
    return out
  }

  snapshotMetrics (now = Date.now()) {
    const out = {}
    for (const [id, rec] of this._map.entries()) {
      const cooldownSec = rec.cooldownUntilMs > now ? Math.ceil((rec.cooldownUntilMs - now) / 1000) : 0
      out[id] = {
        status: rec.status,
        cooldownSec,
        ewmaSuccessRate: Math.round(rec.ewmaSuccessRate * 1000) / 1000,
        ewmaTtftMs: rec.ewmaTtftMs,
        ewmaTokPerSec: rec.ewmaTokPerSec,
        ewmaLatencyMs: rec.ewmaLatencyMs,
        experienceScore: this.computeExperienceScore(id, now),
        halfOpenPending: rec.halfOpenPending,
        halfOpenInFlight: rec.halfOpenInFlight,
      }
    }
    return out
  }

  clear (providerId) {
    if (providerId === undefined || providerId === null || providerId === '') {
      this._map.clear()
      return
    }
    this._map.delete(String(providerId).trim())
  }
}

export const providerHealth = new CooldownTracker()

export function isCatalogFresh (updatedAt, ttlMs = MODEL_CATALOG_TTL_MS, now = Date.now()) {
  if (!updatedAt) return false
  const ms = typeof updatedAt === 'number' ? updatedAt : Date.parse(String(updatedAt))
  if (!Number.isFinite(ms) || ms <= 0) return false
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : MODEL_CATALOG_TTL_MS
  return (now - ms) < ttl && ms <= now + 60_000
}
