// core/account-pool.js — N 账号临期优先轮询池 + 局部限流秒切 + 桌面凭据事件驱动监听/解密指纹缓存
//
// 安全与隐私约束：
//   · 额外账号凭据仅保存在 modelHome/account-pools.json（0600 原子写入）；
//   · getStatus() 对所有 key / sk / token 严格脱敏，绝不向前端返回明文；
//   · 遇 429 / [U002] / TM.00001041 仅冷却该单个账号并自动切同渠道下一健康账号。
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, statSync, watch } from 'node:fs'
import { join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from './store.js'

const POOL_FILE = 'account-pools.json'
const EXPIRING_PRIORITY_WINDOW_MS = 14 * 86400 * 1000
const MAX_DECRYPT_CACHE = 64

function maskSecret (v) {
  const s = String(v || '').trim()
  if (!s) return ''
  if (s.length <= 4) return '•'.repeat(s.length)
  if (s.length <= 8) return s.slice(0, 1) + '…' + s.slice(-1)
  return s.slice(0, 4) + '…' + s.slice(-4)
}

function normProviderId (id) {
  return String(id || '').trim().toLowerCase().replace(/^dsh-model-/i, '').replace(/[^a-z0-9_-]/g, '').slice(0, 48)
}

function normAccountId (id) {
  const s = String(id || '').trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48)
  return s || ('acc_' + randomBytes(4).toString('hex'))
}

function parseExpiryMs (raw) {
  if (!raw) return 0
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000
  }
  const s = String(raw).trim()
  if (/^\d{9,13}$/.test(s)) {
    const n = Number(s)
    return n > 1e12 ? n : n * 1000
  }
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : 0
}

export function createAccountPool ({ modelHome = '', eventBus = null } = {}) {
  const runtime = new Map() // `${pid}:${accId}` -> { cooldownUntilMs, consecutive429, lastUsedMs, calls, lastError }
  const filePath = modelHome ? join(modelHome, POOL_FILE) : ''

  async function readDoc () {
    if (!filePath) return { version: 1, providers: {} }
    const doc = await readJsonSafe(filePath, { version: 1, providers: {} })
    const providers = doc && typeof doc.providers === 'object' && doc.providers ? doc.providers : {}
    return { version: 1, providers }
  }

  async function saveDoc (doc) {
    if (!filePath) return doc
    await writeJsonAtomic(filePath, doc)
    return doc
  }

  function rtKey (providerId, accountId) {
    return `${normProviderId(providerId)}:${String(accountId || 'primary')}`
  }

  function ensureRt (providerId, accountId) {
    const k = rtKey(providerId, accountId)
    let r = runtime.get(k)
    if (!r) {
      r = { cooldownUntilMs: 0, consecutive429: 0, lastUsedMs: 0, calls: 0, lastError: '' }
      runtime.set(k, r)
    }
    return r
  }

  async function listRaw (providerId) {
    const doc = await readDoc()
    const pid = normProviderId(providerId)
    const list = Array.isArray(doc.providers[pid]) ? doc.providers[pid] : []
    return list.filter((a) => a && a.enabled !== false)
  }

  async function upsertAccount (providerId, raw = {}) {
    const pid = normProviderId(providerId)
    if (!pid) throw new Error('无效的 providerId')
    const doc = await readDoc()
    const list = Array.isArray(doc.providers[pid]) ? doc.providers[pid] : []
    const id = normAccountId(raw.id)
    const existingIdx = list.findIndex((x) => x && x.id === id)
    const prev = existingIdx >= 0 ? list[existingIdx] : {}
    const next = {
      id,
      label: String(raw.label ?? prev.label ?? id).trim().slice(0, 64) || id,
      key: raw.key !== undefined ? String(raw.key || '').trim() : String(prev.key || ''),
      ak: raw.ak !== undefined ? String(raw.ak || '').trim() : String(prev.ak || ''),
      sk: raw.sk !== undefined ? String(raw.sk || '').trim() : String(prev.sk || ''),
      token: raw.token !== undefined ? String(raw.token || '').trim() : String(prev.token || ''),
      baseUrl: raw.baseUrl !== undefined ? String(raw.baseUrl || '').trim() : String(prev.baseUrl || ''),
      expiring: raw.expiring !== undefined ? Math.max(0, Number(raw.expiring) || 0) : Math.max(0, Number(prev.expiring) || 0),
      expiry: raw.expiry !== undefined ? String(raw.expiry || '').trim().slice(0, 48) : String(prev.expiry || ''),
      enabled: raw.enabled !== undefined ? raw.enabled !== false : prev.enabled !== false,
      updatedAt: new Date().toISOString(),
    }
    if (!next.key && !next.ak && !next.token) {
      throw new Error('请至少填写 key、ak/sk 或 token 之一')
    }
    if (existingIdx >= 0) list[existingIdx] = next
    else {
      if (list.length >= 20) throw new Error('limit_reached')
      list.push(next)
    }
    doc.providers[pid] = list
    await saveDoc(doc)
    eventBus?.emit?.('pool', { provider: pid, action: 'upsert', count: doc.providers[pid].length })
    return {
      ok: true,
      provider: pid,
      account: {
        id: next.id,
        label: next.label,
        keyMasked: maskSecret(next.key),
        akMasked: maskSecret(next.ak),
        hasSk: !!next.sk,
        hasToken: !!next.token,
        expiring: next.expiring,
        expiry: next.expiry,
        enabled: next.enabled,
      },
    }
  }

  async function removeAccount (providerId, accountId) {
    const pid = normProviderId(providerId)
    const id = String(accountId || '').trim()
    const doc = await readDoc()
    const list = Array.isArray(doc.providers[pid]) ? doc.providers[pid] : []
    const filtered = list.filter((x) => x && x.id !== id)
    if (filtered.length) doc.providers[pid] = filtered
    else delete doc.providers[pid]
    runtime.delete(rtKey(pid, id))
    await saveDoc(doc)
    eventBus?.emit?.('pool', { provider: pid, action: 'remove', count: filtered.length })
    return { ok: true, provider: pid, removed: list.length - filtered.length }
  }

  async function getStatus (now = Date.now()) {
    const doc = await readDoc()
    const providers = {}
    let totalAccounts = 0
    for (const [pid, list] of Object.entries(doc.providers)) {
      if (!Array.isArray(list)) continue
      providers[pid] = list.map((a) => {
        totalAccounts += 1
        const rt = runtime.get(rtKey(pid, a.id)) || { cooldownUntilMs: 0, consecutive429: 0, lastUsedMs: 0, calls: 0, lastError: '' }
        const cooldownSec = rt.cooldownUntilMs > now ? Math.ceil((rt.cooldownUntilMs - now) / 1000) : 0
        return {
          id: a.id,
          label: a.label || a.id,
          keyMasked: maskSecret(a.key),
          akMasked: maskSecret(a.ak),
          hasSk: !!a.sk,
          hasToken: !!a.token,
          expiring: Number(a.expiring) || 0,
          expiry: a.expiry || '',
          enabled: a.enabled !== false,
          cooling: cooldownSec > 0,
          cooldownSec,
          calls: rt.calls,
          consecutive429: rt.consecutive429,
          lastError: rt.lastError,
        }
      })
    }
    return { ok: true, totalAccounts, providers }
  }

  function selectCandidates (providerId, baseCandidates = [], now = Date.now()) {
    const pid = normProviderId(providerId)
    const items = (Array.isArray(baseCandidates) ? baseCandidates : [])
      .filter((c) => c && c.enabled !== false)
      .map((c, idx) => {
        const id = String(c.id || `slot_${idx}`)
        const rt = runtime.get(rtKey(pid, id)) || { cooldownUntilMs: 0, lastUsedMs: 0 }
        const expMs = parseExpiryMs(c.expiry)
        const hasUrgentExpiry = Number(c.expiring) > 0 && expMs > now && (expMs - now) <= EXPIRING_PRIORITY_WINDOW_MS
        const cooling = rt.cooldownUntilMs > now
        return {
          ...c,
          id,
          cooling,
          cooldownUntilMs: rt.cooldownUntilMs || 0,
          lastUsedMs: rt.lastUsedMs || 0,
          hasUrgentExpiry,
          expMs,
          _idx: idx,
        }
      })
    const healthy = items.filter((x) => !x.cooling)
    const cooled = items.filter((x) => x.cooling).sort((a, b) => a.cooldownUntilMs - b.cooldownUntilMs)
    healthy.sort((a, b) => {
      if (a.hasUrgentExpiry !== b.hasUrgentExpiry) return a.hasUrgentExpiry ? -1 : 1
      if (a.hasUrgentExpiry && b.hasUrgentExpiry && a.expMs !== b.expMs) return a.expMs - b.expMs
      if (a.lastUsedMs !== b.lastUsedMs) return a.lastUsedMs - b.lastUsedMs
      return a._idx - b._idx
    })
    return [...healthy, ...cooled]
  }

  function markAccountSuccess (providerId, accountId, now = Date.now()) {
    const rt = ensureRt(providerId, accountId)
    rt.cooldownUntilMs = 0
    rt.consecutive429 = 0
    rt.lastError = ''
    rt.lastUsedMs = now
    rt.calls += 1
  }

  function markAccountRateLimited (providerId, accountId, { retryAfterSec = 15, error = '', now = Date.now() } = {}) {
    const pid = normProviderId(providerId)
    const rt = ensureRt(pid, accountId)
    rt.consecutive429 += 1
    rt.lastUsedMs = now
    rt.lastError = String(error || '429 rate limited').slice(0, 120)
    const wait = Math.max(5, Math.min(300, Math.round(Number(retryAfterSec) || 15)))
    rt.cooldownUntilMs = now + wait * 1000
    eventBus?.emit?.('health', { provider: pid, accountId: String(accountId || ''), cooling: true, cooldownSec: wait })
  }

  function clearCooldowns (providerId = '') {
    if (!providerId) {
      runtime.clear()
      return { ok: true, cleared: 'all' }
    }
    const prefix = normProviderId(providerId) + ':'
    for (const k of Array.from(runtime.keys())) {
      if (k.startsWith(prefix)) runtime.delete(k)
    }
    return { ok: true, cleared: normProviderId(providerId) }
  }

  return {
    listRaw,
    upsertAccount,
    removeAccount,
    getStatus,
    selectCandidates,
    markAccountSuccess,
    markAccountRateLimited,
    clearCooldowns,
  }
}

export function createCredentialWatcher ({ debounceMs = 350 } = {}) {
  const watchers = new Map()
  const timers = new Map()
  const decryptCache = new Map()

  function watchFiles (paths, onChange) {
    if (typeof onChange !== 'function') return () => {}
    const added = []
    const attachWatcher = (p) => {
      if (watchers.has(p) || !existsSync(p)) return false
      try {
        const w = watch(p, { persistent: false }, (eventType) => {
          const prev = timers.get(p)
          if (prev) clearTimeout(prev)
          const t = setTimeout(() => {
            timers.delete(p)
            // 文件变更时立即淘汰解密缓存
            for (const k of Array.from(decryptCache.keys())) {
              if (k.startsWith(p + '|')) decryptCache.delete(k)
            }
            if (eventType === 'rename') {
              const cur = watchers.get(p)
              if (cur) {
                try { cur.close() } catch { /* ignore */ }
                watchers.delete(p)
              }
              if (existsSync(p)) attachWatcher(p)
            }
            try { onChange(p) } catch { /* ignore */ }
          }, debounceMs)
          t.unref?.()
          timers.set(p, t)
        })
        w.on?.('error', () => {
          const t = timers.get(p)
          if (t) { clearTimeout(t); timers.delete(p) }
          watchers.delete(p)
          try { w.close() } catch { /* ignore */ }
        })
        w.unref?.()
        watchers.set(p, w)
        return true
      } catch {
        return false
      }
    }
    for (const rawPath of Array.isArray(paths) ? paths : [paths]) {
      const p = String(rawPath || '').trim()
      if (!p) continue
      if (attachWatcher(p)) added.push(p)
    }
    return () => {
      for (const p of added) {
        const w = watchers.get(p)
        if (w) {
          try { w.close() } catch { /* ignore */ }
          watchers.delete(p)
        }
        const t = timers.get(p)
        if (t) {
          clearTimeout(t)
          timers.delete(t)
        }
      }
    }
  }

  async function memoizeDecrypt (filePath, decryptFn, extraSeed = '') {
    const p = String(filePath || '').trim()
    let sig = 'nosig'
    try {
      const st = statSync(p)
      const seedHash = extraSeed ? createHash('sha256').update(String(extraSeed)).digest('hex').slice(0, 12) : ''
      sig = `${st.mtimeMs}:${st.size}:${seedHash}`
    } catch {
      return decryptFn()
    }
    const cacheKey = `${p}|${sig}`
    if (decryptCache.has(cacheKey)) {
      const val = decryptCache.get(cacheKey)
      decryptCache.delete(cacheKey)
      decryptCache.set(cacheKey, val)
      return val
    }
    const result = await decryptFn()
    if (decryptCache.size >= MAX_DECRYPT_CACHE) {
      const oldest = decryptCache.keys().next().value
      if (oldest !== undefined) decryptCache.delete(oldest)
    }
    decryptCache.set(cacheKey, result)
    return result
  }

  function clearCache () {
    decryptCache.clear()
  }

  function dispose () {
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
    for (const w of watchers.values()) {
      try { w.close() } catch { /* ignore */ }
    }
    watchers.clear()
    decryptCache.clear()
  }

  return {
    watchFiles,
    memoizeDecrypt,
    clearCache,
    dispose,
    watcherCount: () => watchers.size,
    cacheSize: () => decryptCache.size,
  }
}
