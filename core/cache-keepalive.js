// core/cache-keepalive.js — 可选 Prompt Cache 温热保活器（默认严格关闭）
//
// 隐私与成本护栏：
//   · 仅持久化配置到 cache-keepalive.json，绝不将对话正文/前缀落盘；
//   · 内存中最多保留 16 个活跃会话前缀（单条上限 512 KB），stop() 立即清空并销毁全部定时器；
//   · 仅对超过 minPromptTokens 且位于白名单/支持缓存渠道的会话发 max_tokens: 1 微型保活，
//     每次空闲最多触发 maxPingsPerIdle 次（上限 3 次），遇 401/402/429 或异常立即停止该会话。
import { join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from './store.js'

const CONFIG_FILE = 'cache-keepalive.json'
const MAX_SESSIONS = 16
const MAX_PAYLOAD_BYTES = 512 * 1024

export const CACHE_CAPABLE_PROVIDERS = new Set([
  'anthropic', 'claude', 'deepseek', 'openai', 'openrouter',
  'dashscope', 'zhipu', 'minimax', 'moonshot', 'kimi',
])

function clampInt (val, def, min, max) {
  const n = Number(val)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : def
}

function normProvider (name) {
  return String(name || '').trim().toLowerCase().replace(/^dsh-model-/i, '')
}

export function normalizeKeepAliveConfig (raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const allowed = Array.isArray(s.allowedProviders)
    ? [...new Set(s.allowedProviders.map(normProvider).filter(Boolean))].slice(0, 32)
    : []
  return {
    enabled: s.enabled === true,
    minPromptTokens: clampInt(s.minPromptTokens, 30000, 4000, 500000),
    ttlSec: clampInt(s.ttlSec, 270, 60, 3600),
    maxPingsPerIdle: clampInt(s.maxPingsPerIdle, 2, 1, 3),
    allowedProviders: allowed,
  }
}

export function createCacheKeepAlive ({ modelHome = '', pingFn = null, eventBus = null, ttlMsOverride = null } = {}) {
  const filePath = modelHome ? join(modelHome, CONFIG_FILE) : ''
  let config = normalizeKeepAliveConfig({})
  let loaded = false
  let loadPromise = null
  const sessions = new Map() // sessionKey -> { provider, model, promptTokens, pingPayload, pingsInIdle, timer, lastPingAt }
  const stats = { pingsSent: 0, estPreservedTokens: 0, errors: 0, lastPingAt: 0, lastError: '' }

  async function ensureLoaded () {
    if (loaded || !filePath) return config
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const doc = await readJsonSafe(filePath, {})
          config = normalizeKeepAliveConfig(doc)
          loaded = true
        } catch { /* retry next call */ } finally {
          loadPromise = null
        }
        return config
      })()
    }
    return loadPromise
  }

  function clearSessionTimer (rec) {
    if (rec?.timer) {
      clearTimeout(rec.timer)
      rec.timer = null
    }
  }

  function cancelSession (sessionKey) {
    const sk = String(sessionKey || '').trim().slice(0, 96)
    if (!sk) return
    const rec = sessions.get(sk)
    if (rec) {
      clearSessionTimer(rec)
      rec.pingPayload = null
      sessions.delete(sk)
    }
  }

  function isProviderAllowed (provider) {
    const p = normProvider(provider)
    if (!p) return false
    if (config.allowedProviders.length > 0) return config.allowedProviders.includes(p)
    return CACHE_CAPABLE_PROVIDERS.has(p)
  }

  function effectiveDelayMs () {
    if (Number.isFinite(ttlMsOverride) && ttlMsOverride > 0) return ttlMsOverride
    return config.ttlSec * 1000
  }

  function schedulePing (sk, rec) {
    clearSessionTimer(rec)
    if (!config.enabled || rec.pingsInIdle >= config.maxPingsPerIdle || typeof pingFn !== 'function') return
    const timer = setTimeout(async () => {
      rec.timer = null
      if (!config.enabled || sessions.get(sk) !== rec) return
      try {
        const res = await pingFn({
          provider: rec.provider,
          model: rec.model,
          payload: rec.pingPayload,
          sessionKey: sk,
        })
        const status = Number(res?.status) || 200
        if (status === 401 || status === 402 || status === 429 || status >= 500) {
          stats.errors += 1
          stats.lastError = `HTTP ${status} (${rec.provider})`
          cancelSession(sk)
          return
        }
        rec.pingsInIdle += 1
        rec.lastPingAt = Date.now()
        stats.pingsSent += 1
        stats.estPreservedTokens += rec.promptTokens
        stats.lastPingAt = rec.lastPingAt
        eventBus?.emit?.('keepalive', { provider: rec.provider, model: rec.model, promptTokens: rec.promptTokens, ping: rec.pingsInIdle })
        if (rec.pingsInIdle < config.maxPingsPerIdle && sessions.get(sk) === rec) {
          schedulePing(sk, rec)
        } else {
          cancelSession(sk)
        }
      } catch (e) {
        stats.errors += 1
        stats.lastError = String(e?.message || e).slice(0, 120)
        cancelSession(sk)
      }
    }, effectiveDelayMs())
    timer.unref?.()
    rec.timer = timer
  }

  function noteActiveTurn ({ sessionKey = '', provider = '', model = '', promptTokens = 0, payload = null } = {}) {
    const sk = String(sessionKey || '').trim().slice(0, 96)
    if (!sk) return false
    // Always reset previous timer for this session first
    cancelSession(sk)
    if (!config.enabled || typeof pingFn !== 'function') return false
    const pt = Number(promptTokens) || 0
    if (pt < config.minPromptTokens) return false
    if (!isProviderAllowed(provider)) return false
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.messages) || !payload.messages.length) return false

    let pingPayload = null
    try {
      const cloned = { ...payload, max_tokens: 1, stream: false }
      delete cloned.stream_options
      const raw = JSON.stringify(cloned)
      if (Buffer.byteLength(raw, 'utf8') > MAX_PAYLOAD_BYTES) return false
      pingPayload = JSON.parse(raw)
    } catch {
      return false
    }

    while (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value
      if (oldestKey !== undefined) cancelSession(oldestKey)
      else break
    }
    const rec = {
      provider: normProvider(provider),
      model: String(model || ''),
      promptTokens: Math.round(pt),
      pingPayload,
      pingsInIdle: 0,
      lastPingAt: 0,
      timer: null,
    }
    sessions.set(sk, rec)
    schedulePing(sk, rec)
    return true
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    config = normalizeKeepAliveConfig({ ...config, ...(patch && typeof patch === 'object' ? patch : {}) })
    if (!config.enabled) clear()
    if (filePath) await writeJsonAtomic(filePath, config)
    return config
  }

  function clear () {
    for (const sk of [...sessions.keys()]) cancelSession(sk)
    return { ok: true, cleared: true }
  }

  function stop () {
    clear()
  }

  async function getStatus () {
    await ensureLoaded()
    return {
      ok: true,
      config,
      activeSessions: sessions.size,
      stats: { ...stats },
      sessions: [...sessions.entries()].map(([k, v]) => ({
        key: k.slice(0, 16),
        provider: v.provider,
        model: v.model,
        promptTokens: v.promptTokens,
        pingsInIdle: v.pingsInIdle,
      })),
    }
  }

  return {
    ensureLoaded,
    noteActiveTurn,
    cancelSession,
    updateConfig,
    getStatus,
    clear,
    stop,
    getConfig: () => config,
    getStats: () => ({ ...stats }),
  }
}
