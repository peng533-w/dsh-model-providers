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
      }
      this._map.set(key, rec)
    }
    return rec
  }

  markSuccess (providerId, latencyMs = 0) {
    const rec = this._ensure(providerId)
    if (!rec) return
    rec.status = 'ok'
    rec.cooldownUntilMs = 0
    rec.lastError = ''
    rec.consecutiveFailures = 0
    rec.lastOkAt = new Date().toISOString()
    rec.latencyMs = Number.isFinite(Number(latencyMs)) && Number(latencyMs) > 0 ? Math.round(Number(latencyMs)) : 0
  }

  markFailure (providerId, { status = 0, kind = 'error', retryAfterSec = 0, message = '' } = {}) {
    const rec = this._ensure(providerId)
    if (!rec) return
    const now = Date.now()
    rec.consecutiveFailures += 1
    rec.lastError = sanitizeErrorText(message || (status ? `HTTP ${status}` : kind))
    const effKind = kind || (status ? classifyUpstreamStatus(status, message).kind : 'error')
    if (effKind === 'soft_rate') {
      const wait = clamp(Number.isFinite(Number(retryAfterSec)) && Number(retryAfterSec) > 0 ? Math.round(Number(retryAfterSec)) : 30, 5, 300)
      rec.status = 'rate_limited'
      rec.cooldownUntilMs = now + wait * 1000
    } else if (effKind === 'authentication') {
      rec.status = 'auth_error'
      rec.cooldownUntilMs = now + 15 * 1000
    } else if (effKind === 'hard_credit') {
      rec.status = 'quota_error'
      rec.cooldownUntilMs = now + 120 * 1000
    } else {
      rec.status = 'error'
      if (rec.consecutiveFailures >= 2) rec.cooldownUntilMs = now + 15 * 1000
    }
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
