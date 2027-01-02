// core/gateway-keys.js — 统一网关鉴权源与多 Key 生命周期管理（零依赖）
//
// 职责：
//   · 统一 secrets.json.gatewayKey（主 Key）、keys.json（多管理 Key：兼容旧明文 + 新签发纯 SHA-256 哈希零明文落盘）、
//     以及 engine.yaml access.api-keys 的鉴权与归因逻辑；
//   · 吊销/过期优先：keys.json 中已吊销或已过期的 Key 即使残留于 engine.yaml 也立即拒绝；
//   · 主 Key 热轮换：磁盘 secrets.json.gatewayKey 非空时优先替代内存 activeKey；
//   · 作用域隔离：支持按提供商（scopes）限制管理 Key 可访问的模型与路由；
//   · 集中封装 /keys 与 /engine/gateway-key/rotate 控制面路由，避免膨胀 core/control.js。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonSafe, withFileLock, writeJsonAtomic } from './store.js'
import { pruneEngineAccessKeys } from './engine-config.js'

const MAX_MANAGED_KEYS = 50
const DEFAULT_KEY_PREFIX = 'dmpk_'
const PRIMARY_KEY_PREFIX = 'dmp-'
const MAX_RPM_LIMIT = 6000
const MAX_DAILY_REQ_LIMIT = 100_000
const MAX_DAILY_TOKEN_LIMIT = 100_000_000

function normLimit (raw, max) {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return 0
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.min(max, Math.round(n))
}

export function hashGatewayKey (raw) {
  return createHash('sha256').update(String(raw || ''), 'utf8').digest('hex')
}

export function safeEqStr (a, b) {
  const sa = String(a || '')
  const sb = String(b || '')
  if (!sa || !sb) return false
  const ha = createHash('sha256').update(sa, 'utf8').digest()
  const hb = createHash('sha256').update(sb, 'utf8').digest()
  return timingSafeEqual(ha, hb)
}

export function maskGatewayKeyDisplay (raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s.length <= 6) return '•'.repeat(s.length)
  if (s.length <= 12) return `${s.slice(0, 2)}••••${s.slice(-2)}`
  return `${s.slice(0, 5)}••••${s.slice(-4)}`
}

function normProviderScope (val) {
  return String(val || '').trim().toLowerCase().replace(/^dsh-model-/i, '')
}

function normalizeScopes (raw) {
  if (!raw) return null
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[\s,;]+/)
      : []
  const out = [...new Set(list.map(normProviderScope).filter((x) => x && (x === '*' || /^[a-z0-9._-]{1,48}$/.test(x))))].slice(0, 32)
  return out.length ? out : null
}

function parseTs (raw) {
  if (!raw) return 0
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw < 1e12 ? raw * 1000 : raw
  const t = Date.parse(String(raw))
  return Number.isFinite(t) && t > 0 ? t : 0
}

export function normalizeKeyRecord (raw) {
  if (!raw || typeof raw !== 'object') return null
  const plain = typeof raw.key === 'string' ? raw.key.trim() : ''
  const keyHash = typeof raw.keyHash === 'string' ? raw.keyHash.trim().toLowerCase() : ''
  if (!plain && !/^[a-f0-9]{64}$/.test(keyHash)) return null
  const name = String(raw.name || 'key').trim().slice(0, 48) || 'key'
  const id = String(raw.id || '').trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64)
    || ('k_' + createHash('sha256').update(`${name}:${keyHash || plain}`).digest('hex').slice(0, 12))
  const keyPrefix = typeof raw.keyPrefix === 'string' && raw.keyPrefix.trim()
    ? raw.keyPrefix.trim().slice(0, 24)
    : (plain ? maskGatewayKeyDisplay(plain) : 'dmpk_••••')
  const createdAt = raw.createdAt ? String(raw.createdAt) : ''
  const revokedAt = raw.revokedAt ? String(raw.revokedAt) : null
  const expiresAt = raw.expiresAt ? String(raw.expiresAt) : null
  const scopes = normalizeScopes(raw.scopes)
  const rpmLimit = normLimit(raw.rpmLimit, MAX_RPM_LIMIT)
  const dailyReqLimit = normLimit(raw.dailyReqLimit, MAX_DAILY_REQ_LIMIT)
  const dailyTokenLimit = normLimit(raw.dailyTokenLimit, MAX_DAILY_TOKEN_LIMIT)
  return {
    id,
    name,
    ...(plain ? { key: plain } : {}),
    ...(keyHash ? { keyHash } : {}),
    keyPrefix,
    createdAt,
    revokedAt,
    expiresAt,
    scopes,
    rpmLimit,
    dailyReqLimit,
    dailyTokenLimit,
  }
}

export function loadManagedKeysSync (modelHome, readJsonSyncFn) {
  if (!modelHome || typeof readJsonSyncFn !== 'function') return []
  const doc = readJsonSyncFn(join(modelHome, 'keys.json'), null)
  const list = Array.isArray(doc?.keys) ? doc.keys : []
  return list.map(normalizeKeyRecord).filter(Boolean)
}

function matchManagedKey (token, tokenHash, rec) {
  if (!rec) return false
  if (rec.key && safeEqStr(token, rec.key)) return true
  if (rec.keyHash && safeEqStr(tokenHash, rec.keyHash)) return true
  return false
}

export function isKeyExpired (rec, now = Date.now()) {
  const expMs = parseTs(rec?.expiresAt)
  return expMs > 0 && expMs <= now
}

export function authenticateGatewayToken (token, {
  activeKey = '',
  gatewayKey = '',
  envKey = '',
  accessKeys = [],
  managedKeys = [],
  now = Date.now(),
} = {}) {
  const tok = String(token || '').trim()
  if (!tok) return { ok: false, reason: 'missing_token' }
  const tokHash = hashGatewayKey(tok)

  // 1) 管理 Key（吊销/过期优先，即使 engine.yaml 残留同明文也直接拒）
  const list = Array.isArray(managedKeys) ? managedKeys : []
  for (const raw of list) {
    const rec = raw && (raw.keyHash || raw.key) ? raw : normalizeKeyRecord(raw)
    if (!rec || !matchManagedKey(tok, tokHash, rec)) continue
    if (rec.revokedAt) return { ok: false, reason: 'key_revoked', keyId: rec.id, keyName: rec.name }
    if (isKeyExpired(rec, now)) return { ok: false, reason: 'key_expired', keyId: rec.id, keyName: rec.name }
    return {
      ok: true,
      keyId: rec.id,
      keyName: rec.name,
      keyType: 'managed',
      scopes: rec.scopes || null,
      rpmLimit: rec.rpmLimit || 0,
      dailyReqLimit: rec.dailyReqLimit || 0,
      dailyTokenLimit: rec.dailyTokenLimit || 0,
    }
  }

  // 2) 主 Key：磁盘 secrets.json.gatewayKey 非空时仅使用磁盘主 Key，不接受陈旧 envKey（确保热轮换即时失效旧主 Key）
  const diskPrimary = String(gatewayKey || '').trim()
  if (diskPrimary) {
    if (safeEqStr(tok, diskPrimary)) {
      return { ok: true, keyId: 'primary', keyName: 'gateway', keyType: 'primary', scopes: null }
    }
  } else {
    const primary = String(activeKey || '').trim()
    if (primary && safeEqStr(tok, primary)) {
      return { ok: true, keyId: 'primary', keyName: 'gateway', keyType: 'primary', scopes: null }
    }
    const envTok = String(envKey || '').trim()
    if (envTok && safeEqStr(tok, envTok)) {
      return { ok: true, keyId: 'primary', keyName: 'gateway', keyType: 'primary', scopes: null }
    }
  }

  // 3) 兼容 engine.yaml access.api-keys
  const legacy = Array.isArray(accessKeys) ? accessKeys : []
  for (const k of legacy) {
    const s = String(k || '').trim()
    if (s && safeEqStr(tok, s)) {
      return { ok: true, keyId: 'legacy', keyName: 'engine', keyType: 'legacy', scopes: null }
    }
  }

  return { ok: false, reason: 'invalid_token' }
}

export function isGatewayScopeAllowed (auth, providerName) {
  const scopes = auth?.scopes
  if (!Array.isArray(scopes) || !scopes.length) return true
  if (scopes.includes('*')) return true
  const norm = normProviderScope(providerName)
  if (!norm) return false
  return scopes.includes(norm)
}

/**
 * 供 control.js 本机回环探活/模型测试/接管校验使用：
 * 优先 secrets.gatewayKey -> keys.json 中未吊销未过期明文 Key -> 未被吊销的 accessKeys 首项。
 * 不读取 process.env.DSH_MODEL_API_KEY，确保隔离测试目录缺密钥时精确返回 409 gateway_key_missing。
 */
export function resolveInternalGatewayKey ({ secrets = null, keyItems = [], accessKeys = [], now = Date.now() } = {}) {
  const gwKey = String(secrets?.gatewayKey || '').trim()
  if (gwKey) return gwKey
  const items = Array.isArray(keyItems) ? keyItems.map(normalizeKeyRecord).filter(Boolean) : []
  for (const rec of items) {
    if (rec.key && !rec.revokedAt && !isKeyExpired(rec, now)) return rec.key
  }
  const legacy = Array.isArray(accessKeys) ? accessKeys : []
  for (const raw of legacy) {
    const s = String(raw || '').trim()
    if (!s) continue
    const h = hashGatewayKey(s)
    const blocked = items.some((rec) => matchManagedKey(s, h, rec) && (rec.revokedAt || isKeyExpired(rec, now)))
    if (!blocked) return s
  }
  return ''
}

function keyFilePath (modelHome) {
  return join(modelHome, 'keys.json')
}

export async function issueManagedKey (modelHome, { name = '', expiresInDays = 0, scopes = null, rpmLimit = 0, dailyReqLimit = 0, dailyTokenLimit = 0 } = {}) {
  if (!modelHome) throw new Error('modelHome required')
  const cleanName = String(name || '').trim().slice(0, 48)
  if (!cleanName) throw new Error('key_name_required')
  const days = Number(expiresInDays)
  const expiresAt = Number.isFinite(days) && days > 0
    ? new Date(Date.now() + Math.min(3650, days) * 86_400_000).toISOString()
    : null
  const normScopes = normalizeScopes(scopes)
  const normRpm = normLimit(rpmLimit, MAX_RPM_LIMIT)
  const normDailyReq = normLimit(dailyReqLimit, MAX_DAILY_REQ_LIMIT)
  const normDailyTok = normLimit(dailyTokenLimit, MAX_DAILY_TOKEN_LIMIT)
  const plainKey = DEFAULT_KEY_PREFIX + randomBytes(24).toString('hex')
  const keyHash = hashGatewayKey(plainKey)
  const keyPrefix = maskGatewayKeyDisplay(plainKey)
  const id = 'k_' + randomBytes(6).toString('hex')
  const createdAt = new Date().toISOString()
  const record = {
    id,
    name: cleanName,
    keyHash,
    keyPrefix,
    createdAt,
    revokedAt: null,
    expiresAt,
    scopes: normScopes,
    rpmLimit: normRpm,
    dailyReqLimit: normDailyReq,
    dailyTokenLimit: normDailyTok,
  }
  await withFileLock(modelHome, async () => {
    const doc = (await readJsonSafe(keyFilePath(modelHome), { keys: [] })) || { keys: [] }
    const list = Array.isArray(doc.keys) ? [...doc.keys] : []
    if (list.length >= MAX_MANAGED_KEYS) {
      throw new Error('keys_limit_reached')
    }
    list.push(record)
    await writeJsonAtomic(keyFilePath(modelHome), { version: 2, keys: list }, { keepBak: false })
  })
  return {
    id,
    name: cleanName,
    key: plainKey,
    keyPrefix,
    createdAt,
    expiresAt,
    scopes: normScopes,
    rpmLimit: normRpm,
    dailyReqLimit: normDailyReq,
    dailyTokenLimit: normDailyTok,
    hashed: true,
  }
}

export async function cleanRevokedEngineKeys (modelHome) {
  if (!modelHome) return { ok: true, removed: 0 }
  return await withFileLock(modelHome, async () => {
    const doc = (await readJsonSafe(keyFilePath(modelHome), { keys: [] })) || { keys: [] }
    const revokedRecs = (Array.isArray(doc.keys) ? doc.keys : [])
      .map(normalizeKeyRecord)
      .filter((r) => r && r.revokedAt)
    if (!revokedRecs.length) return { ok: true, removed: 0 }
    const pr = await pruneEngineAccessKeys(
      join(modelHome, 'engine.yaml'),
      (k) => revokedRecs.some((r) => (r.key && r.key === k) || (r.keyHash && r.keyHash === hashGatewayKey(k))),
    )
    return { ok: Boolean(pr?.ok), removed: Number(pr?.removed) || 0, ...(pr?.reason ? { reason: pr.reason } : {}) }
  })
}

export async function revokeManagedKey (modelHome, idOrName, { cleanEngineYaml = false } = {}) {
  const target = String(idOrName || '').trim()
  if (!modelHome || !target) return { ok: false, found: false }
  let hit = null
  await withFileLock(modelHome, async () => {
    const doc = (await readJsonSafe(keyFilePath(modelHome), { keys: [] })) || { keys: [] }
    const list = Array.isArray(doc.keys) ? [...doc.keys] : []
    for (let i = 0; i < list.length; i += 1) {
      const rec = normalizeKeyRecord(list[i])
      if (!rec) continue
      if (rec.id === target || rec.name === target) {
        const next = { ...list[i], id: rec.id, name: rec.name, revokedAt: list[i].revokedAt || new Date().toISOString() }
        list[i] = next
        hit = next
        break
      }
    }
    if (hit) {
      await writeJsonAtomic(keyFilePath(modelHome), { version: 2, keys: list }, { keepBak: false })
    }
  })
  if (!hit) return { ok: false, found: false }
  if (cleanEngineYaml === true) {
    let cleanedEngineYaml = 0
    const hitRec = normalizeKeyRecord(hit)
    if (hitRec) {
      try {
        const pr = await pruneEngineAccessKeys(
          join(modelHome, 'engine.yaml'),
          (k) => (hitRec.key && hitRec.key === k) || (hitRec.keyHash && hitRec.keyHash === hashGatewayKey(k)),
        )
        cleanedEngineYaml = Number(pr?.removed) || 0
      } catch { /* ignore */ }
    }
    return { ok: true, found: true, id: hit.id, name: hit.name, revokedAt: hit.revokedAt, cleanedEngineYaml }
  }
  let staleInEngineYaml = false
  if (hit.key) {
    try {
      const engPath = join(modelHome, 'engine.yaml')
      if (existsSync(engPath)) {
        const engText = readFileSync(engPath, 'utf8')
        if (/(?:^|\n)\s*access\s*:|api-keys\s*:/i.test(engText) && engText.includes(hit.key)) {
          staleInEngineYaml = true
        }
      }
    } catch { /* ignore */ }
  }
  return { ok: true, found: true, id: hit.id, name: hit.name, revokedAt: hit.revokedAt, ...(staleInEngineYaml ? { staleInEngineYaml: true } : {}) }
}

export async function deleteManagedKey (modelHome, idOrName) {
  const target = String(idOrName || '').trim()
  if (!modelHome || !target) return { ok: false, found: false }
  let removed = false
  await withFileLock(modelHome, async () => {
    const doc = (await readJsonSafe(keyFilePath(modelHome), { keys: [] })) || { keys: [] }
    const list = Array.isArray(doc.keys) ? doc.keys : []
    const next = list.filter((raw) => {
      const rec = normalizeKeyRecord(raw)
      if (!rec) return false
      if (!removed && (rec.id === target || rec.name === target)) {
        removed = true
        return false
      }
      return true
    })
    if (removed) {
      await writeJsonAtomic(keyFilePath(modelHome), { version: 2, keys: next }, { keepBak: false })
    }
  })
  return { ok: removed, found: removed }
}

export async function rotatePrimaryGatewayKey (modelHome, { applyEnv = false } = {}) {
  if (!modelHome) throw new Error('modelHome required')
  const secPath = join(modelHome, 'secrets.json')
  const nextKey = PRIMARY_KEY_PREFIX + randomBytes(24).toString('hex')
  let oldKey = ''
  await withFileLock(modelHome, async () => {
    const sec = (await readJsonSafe(secPath, {})) || {}
    oldKey = String(sec.gatewayKey || '').trim()
    sec.gatewayKey = nextKey
    await writeJsonAtomic(secPath, sec, { keepBak: false })
  })
  if (applyEnv && oldKey && process.env.DSH_MODEL_API_KEY === oldKey) {
    process.env.DSH_MODEL_API_KEY = nextKey
  }
  return { ok: true, key: nextKey, masked: maskGatewayKeyDisplay(nextKey), rotatedAt: new Date().toISOString() }
}

export function formatManagedKeysList (keyItems, recs = [], { includeAll = false, now = Date.now(), statsBucketFn = null } = {}) {
  const normalized = (Array.isArray(keyItems) ? keyItems : []).map(normalizeKeyRecord).filter(Boolean)
  const list = includeAll
    ? normalized
    : normalized.filter((k) => !k.revokedAt && !isKeyExpired(k, now))
  return list.map((k) => {
    const expired = isKeyExpired(k, now)
    const status = k.revokedAt ? 'revoked' : (expired ? 'expired' : 'active')
    const matched = Array.isArray(recs) ? recs.filter((r) => r && r.k === k.name) : []
    return {
      id: k.id,
      name: k.name,
      key: k.key ? maskGatewayKeyDisplay(k.key) : k.keyPrefix,
      createdAt: k.createdAt,
      expiresAt: k.expiresAt,
      revokedAt: k.revokedAt,
      status,
      scopes: k.scopes,
      rpmLimit: k.rpmLimit || 0,
      dailyReqLimit: k.dailyReqLimit || 0,
      dailyTokenLimit: k.dailyTokenLimit || 0,
      hashed: !!k.keyHash && !k.key,
      stats: typeof statsBucketFn === 'function' ? statsBucketFn(matched, now) : { requests: matched.length },
    }
  })
}

export function createKeyQuotaGuard () {
  const rpmBuckets = new Map() // keyId -> number[] timestamps
  const dayReqs = new Map()    // `${day}:${keyId}` -> number
  const dayTokens = new Map()  // `${day}:${keyId}` -> number
  let lastDay = ''

  function rollDay (now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10)
    if (day !== lastDay) {
      lastDay = day
      const prefix = `${day}:`
      for (const k of dayReqs.keys()) {
        if (!k.startsWith(prefix)) dayReqs.delete(k)
      }
      for (const k of dayTokens.keys()) {
        if (!k.startsWith(prefix)) dayTokens.delete(k)
      }
    }
    return day
  }

  function secsUntilNextUtcDay (now = Date.now()) {
    const d = new Date(now)
    const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
    return Math.max(1, Math.ceil((next - now) / 1000))
  }

  function check (auth, now = Date.now()) {
    if (!auth || auth.keyType !== 'managed') return { ok: true }
    const rpmLimit = Number(auth.rpmLimit) || 0
    const dailyReqLimit = Number(auth.dailyReqLimit) || 0
    const dailyTokenLimit = Number(auth.dailyTokenLimit) || 0
    if (rpmLimit <= 0 && dailyReqLimit <= 0 && dailyTokenLimit <= 0) return { ok: true }
    const keyId = String(auth.keyId || auth.keyName || '')
    if (!keyId) return { ok: true }
    const day = rollDay(now)
    const dk = `${day}:${keyId}`
    const cutoff = now - 60_000
    let bucket = null
    if (rpmLimit > 0) {
      bucket = (rpmBuckets.get(keyId) || []).filter((ts) => ts > cutoff)
      if (bucket.length >= rpmLimit) {
        rpmBuckets.set(keyId, bucket)
        const oldest = bucket[0] ?? now
        const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000))
        return { ok: false, reason: 'key_rate_limited', retryAfterSec }
      }
    }
    if (dailyReqLimit > 0 && (dayReqs.get(dk) || 0) >= dailyReqLimit) {
      return { ok: false, reason: 'key_daily_quota_exceeded', retryAfterSec: secsUntilNextUtcDay(now) }
    }
    if (dailyTokenLimit > 0 && (dayTokens.get(dk) || 0) >= dailyTokenLimit) {
      return { ok: false, reason: 'key_daily_quota_exceeded', retryAfterSec: secsUntilNextUtcDay(now) }
    }
    if (rpmLimit > 0) {
      bucket.push(now)
      rpmBuckets.set(keyId, bucket)
    }
    if (dailyReqLimit > 0) {
      dayReqs.set(dk, (dayReqs.get(dk) || 0) + 1)
    }
    return { ok: true }
  }

  function recordTokens (auth, tokens, now = Date.now()) {
    if (!auth || auth.keyType !== 'managed') return
    const n = Number(tokens)
    if (!Number.isFinite(n) || n <= 0) return
    const keyId = String(auth.keyId || auth.keyName || '')
    if (!keyId) return
    const day = rollDay(now)
    const dk = `${day}:${keyId}`
    dayTokens.set(dk, (dayTokens.get(dk) || 0) + Math.round(n))
  }

  return { check, recordTokens }
}

export async function handleGatewayKeyRoutes ({
  method,
  p,
  seg,
  query,
  body,
  modelHome,
  loadHomeData,
  buildStatsBucket,
  onKeysChanged,
  ok,
  fail,
}) {
  if (method === 'GET' && p === '/keys') {
    const data = await loadHomeData()
    const includeAll = query?.get?.('all') === '1'
    return ok(formatManagedKeysList(data.keyItems, data.recs, { includeAll, statsBucketFn: buildStatsBucket }))
  }
  if (method === 'POST' && p === '/keys') {
    try {
      const issued = await issueManagedKey(modelHome, {
        name: body?.name,
        expiresInDays: body?.expiresInDays,
        scopes: body?.scopes,
        rpmLimit: body?.rpmLimit,
        dailyReqLimit: body?.dailyReqLimit,
        dailyTokenLimit: body?.dailyTokenLimit,
      })
      onKeysChanged?.()
      return ok({ ok: true, ...issued }, 201)
    } catch (e) {
      const code = String(e?.message || 'key_issue_failed')
      const status = code === 'key_name_required' ? 400 : (code === 'keys_limit_reached' ? 409 : 500)
      const msg = code === 'key_name_required' ? '请输入 Key 名称' : (code === 'keys_limit_reached' ? '最多保留 50 个管理 Key，请先删除旧项' : code)
      return fail(status, code, msg)
    }
  }
  if (method === 'POST' && seg[0] === 'keys' && seg.length === 3 && seg[2] === 'revoke') {
    const r = await revokeManagedKey(modelHome, seg[1], { cleanEngineYaml: body?.cleanEngineYaml === true })
    if (!r.found) return fail(404, 'key_not_found', '未找到对应 Key')
    onKeysChanged?.()
    return ok(r)
  }
  if (method === 'DELETE' && seg[0] === 'keys' && seg.length === 2) {
    const r = await deleteManagedKey(modelHome, seg[1])
    if (!r.found) return fail(404, 'key_not_found', '未找到对应 Key')
    onKeysChanged?.()
    return ok(r)
  }
  if (method === 'POST' && p === '/engine/gateway-key/rotate') {
    const r = await rotatePrimaryGatewayKey(modelHome, { applyEnv: true })
    onKeysChanged?.()
    return ok(r)
  }
  return undefined
}
