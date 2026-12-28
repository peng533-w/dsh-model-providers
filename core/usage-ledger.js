// usage-ledger.js — 用量账本：从本机调用账本（usage.sqlite）按区间聚合，并可选合并实时网关记录。
// 以「每次模型调用」为最小记录（time、provider、model、input/cache_read/cache_write/output、calls），
// 按文件 mtime+size（含 -wal/-shm）与最大缓存时长缓存原始记录，再按区间汇总为总量、按供应商、按模型与时间序列；
// 找不到账本或 Node 不支持 node:sqlite 时返回 null，由调用方回退到 stats.json。
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { resolveUsageWindow, bucketStartLocal, fillUsageSeries, normalizeUsageProvider, matchesUsageProvider } from './insights.js'

const require = createRequire(import.meta.url)

const HOUR = 3600000
const VALID_RANGES = new Set(['1h', '1d', '7d', '30d', '12w', '12m', 'all', 'custom'])
const ROWS_CACHE_MAX_AGE_MS = 30000
const DEDUP_WINDOW_MS = 180000

let cached = { key: '', rows: null, loadedAt: 0 }
let sqliteModule
const QUERY_CACHE_MAX = 16
const QUERY_CACHE_TTL_MS = 5000
const queryCache = new Map()

export function clearLedgerCache () {
  cached = { key: '', rows: null, loadedAt: 0 }
  queryCache.clear()
}

function loadSqlite () {
  if (sqliteModule !== undefined) return sqliteModule
  try { sqliteModule = require('node:sqlite') } catch { sqliteModule = null }
  return sqliteModule
}

export function ledgerPath (dshHome) {
  if (!dshHome) return ''
  const p = join(dshHome, 'bot', 'usage.sqlite')
  return existsSync(p) ? p : ''
}

function sidecarStamp (file) {
  try {
    const wst = statSync(file)
    return `${wst.mtimeMs}:${wst.size}`
  } catch {
    return '0:0'
  }
}

function dbFingerprint (file) {
  const st = statSync(file)
  const walKey = sidecarStamp(file + '-wal')
  const shmKey = sidecarStamp(file + '-shm')
  return `${file}:${st.mtimeMs}:${st.size}:${walKey}:${shmKey}`
}

function loadAllRows (file) {
  let key
  try { key = dbFingerprint(file) } catch { return null }
  const now = Date.now()
  if (cached.key === key && Array.isArray(cached.rows) && (now - cached.loadedAt) < ROWS_CACHE_MAX_AGE_MS) {
    return { key, rows: cached.rows }
  }
  const sqlite = loadSqlite()
  if (!sqlite || !sqlite.DatabaseSync) return null
  const db = new sqlite.DatabaseSync(file, { readOnly: true })
  try {
    // 仅查询 calls 明细表（call_slots 是按 slot 聚合的镜像表，无 time 列且与 calls 等量，不可重复累加）
    const rows = db.prepare(
      'SELECT time, provider, model, input, cache_read, cache_write, output, calls FROM calls'
    ).all()
    cached = { key, rows, loadedAt: Date.now() }
    queryCache.clear()
    return { key, rows }
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

const posNum = (v) => {
  const x = Number(v)
  return Number.isFinite(x) && x > 0 ? x : 0
}

function normModelKey (provider, model) {
  const p = String(provider || '').toLowerCase()
  const m = String(model || '').toLowerCase()
  if (p && m.startsWith(p + '/')) return m.slice(p.length + 1)
  return m
}

function extraRecsFingerprint (extraRecs) {
  if (!Array.isArray(extraRecs) || !extraRecs.length) return '0'
  const last = extraRecs[extraRecs.length - 1]
  if (!last || typeof last !== 'object') return String(extraRecs.length)
  return `${extraRecs.length}:${Number(last.t) || 0}:${posNum(last.i)}:${posNum(last.o)}`
}

export function ledgerUsage ({ dshHome, range = '7d', provider = '', model = '', from = '', to = '', groupBy = '', extraRecs = null } = {}) {
  const hasCustom = !!(String(from || '').trim() || String(to || '').trim())
  if (!hasCustom && !VALID_RANGES.has(range)) return null
  const file = ledgerPath(dshHome)
  if (!file) return null
  let loaded
  try {
    loaded = loadAllRows(file)
    if (!loaded) return null
  } catch {
    return null
  }
  const { key: dbKey, rows } = loaded
  const extraKey = extraRecsFingerprint(extraRecs)
  const qKey = `${dbKey}|${extraKey}|${hasCustom ? 'custom' : range}|${provider}|${model}|${from}|${to}|${groupBy}`
  const qHit = queryCache.get(qKey)
  if (qHit && (Date.now() - qHit.ts) < QUERY_CACHE_TTL_MS) {
    queryCache.delete(qKey)
    queryCache.set(qKey, qHit)
    return structuredClone(qHit.result)
  }

  const now = Date.now()
  const win = resolveUsageWindow({ range: hasCustom ? 'custom' : range, from, to, groupBy, now })
  const upperBound = win.until + (win.range === '1h' || win.range === '1d' ? HOUR : 0)
  const totals = { requests: 0, input: 0, output: 0, cached: 0, cacheWrite: 0, promptTokens: 0, tokens: 0, failed: 0, cacheHitRate: 0 }
  const byProvider = new Map()
  const byModel = new Map()
  const bySlot = new Map()
  const hasExtra = Array.isArray(extraRecs) && extraRecs.length > 0
  const ledgerIndex = hasExtra ? new Map() : null
  const dedupMin = win.since > 0 ? win.since - DEDUP_WINDOW_MS : 0
  const dedupMax = upperBound + DEDUP_WINDOW_MS
  let latestCallAt = 0
  let mergedGatewayCount = 0

  const addRecord = (t, p, m, input, cachedTok, cw, output, calls) => {
    const prompt = input + cachedTok + cw
    const tokens = prompt + output
    totals.requests += calls
    totals.input += input
    totals.output += output
    totals.cached += cachedTok
    totals.cacheWrite += cw
    totals.promptTokens += prompt
    totals.tokens += tokens
    if (t > latestCallAt) latestCallAt = t

    const bp = byProvider.get(p) || { provider: p, requests: 0, input: 0, output: 0, cached: 0, cacheWrite: 0, promptTokens: 0, tokens: 0 }
    bp.requests += calls; bp.input += input; bp.output += output; bp.cached += cachedTok; bp.cacheWrite += cw; bp.promptTokens += prompt; bp.tokens += tokens
    byProvider.set(p, bp)

    const mk = `${p}\0${m}`
    const bm = byModel.get(mk) || { model: m, provider: p, requests: 0, input: 0, output: 0, cached: 0, cacheWrite: 0, promptTokens: 0, tokens: 0 }
    bm.requests += calls; bm.input += input; bm.output += output; bm.cached += cachedTok; bm.cacheWrite += cw; bm.promptTokens += prompt; bm.tokens += tokens
    byModel.set(mk, bm)

    const slotKey = bucketStartLocal(t, win.groupBy)
    const s = bySlot.get(slotKey) || { t: slotKey, tokens: 0, input: 0, output: 0, cached: 0, promptTokens: 0, requests: 0, models: new Map() }
    s.tokens += tokens; s.input += input; s.output += output; s.cached += cachedTok; s.promptTokens += prompt; s.requests += calls
    const sm = s.models.get(mk) || { model: m, provider: p, requests: 0, input: 0, output: 0, cached: 0, tokens: 0 }
    sm.requests += calls; sm.input += input; sm.output += output; sm.cached += cachedTok; sm.tokens += tokens
    s.models.set(mk, sm)
    bySlot.set(slotKey, s)
  }

  for (const r of rows) {
    const t = Number(r.time) || 0
    if (t < dedupMin || t > dedupMax) continue
    const p = normalizeUsageProvider(r.provider)
    const m = String(r.model || 'unknown')
    if (provider && !matchesUsageProvider(p, provider)) continue
    if (model && m !== model) continue

    const input = posNum(r.input)
    const cachedTok = posNum(r.cache_read)
    const cw = posNum(r.cache_write)
    const output = posNum(r.output)
    const calls = Math.max(1, Math.round(posNum(r.calls) || 1))
    const prompt = input + cachedTok + cw

    if (ledgerIndex) {
      const ik = `${p.toLowerCase()}\0${prompt}\0${output}`
      let bucket = ledgerIndex.get(ik)
      if (!bucket) { bucket = []; ledgerIndex.set(ik, bucket) }
      bucket.push({ t, modelNorm: normModelKey(p, m), remaining: calls })
    }

    if (t < win.since || t > upperBound) continue
    addRecord(t, p, m, input, cachedTok, cw, output, calls)
  }

  if (hasExtra && ledgerIndex) {
    for (const rec of extraRecs) {
      if (!rec || typeof rec !== 'object') continue
      const t = Number(rec.t) || 0
      if (!Number.isFinite(t) || t <= 0 || t < win.since || t > upperBound) continue
      const p = normalizeUsageProvider(rec.p)
      const m = String(rec.m || 'unknown')
      if (provider && !matchesUsageProvider(p, provider)) continue
      if (model && m !== model) continue

      const prompt = posNum(rec.i)
      const cachedTok = Math.min(prompt, posNum(rec.c))
      const cw = Math.min(Math.max(0, prompt - cachedTok), posNum(rec.cw))
      const inputUncached = Math.max(0, prompt - cachedTok - cw)
      const output = posNum(rec.o)

      const ik = `${p.toLowerCase()}\0${prompt}\0${output}`
      const bucket = ledgerIndex.get(ik)
      let matched = null
      if (bucket && bucket.length) {
        const recModelNorm = normModelKey(p, m)
        let bestScore = Infinity
        for (const entry of bucket) {
          if (entry.remaining <= 0) continue
          const dt = Math.abs(entry.t - t)
          if (dt > DEDUP_WINDOW_MS) continue
          const exactModel = entry.modelNorm === recModelNorm ? 0 : 1
          const score = exactModel * (DEDUP_WINDOW_MS + 1) + dt
          if (score < bestScore) {
            bestScore = score
            matched = entry
          }
        }
      }
      if (matched) {
        matched.remaining -= 1
        continue
      }
      if (rec.f && prompt === 0 && output === 0) {
        totals.failed += 1
        continue
      }
      if (rec.f) totals.failed += 1
      addRecord(t, p, m, inputUncached, cachedTok, cw, output, 1)
      mergedGatewayCount += 1
    }
  }

  totals.cacheHitRate = totals.promptTokens > 0
    ? Math.min(100, Math.round((totals.cached / totals.promptTokens) * 1000) / 10)
    : 0
  const pct = (v) => (totals.tokens ? Math.round((v / totals.tokens) * 1000) / 10 : 0)

  const result = {
    range: win.range,
    groupBy: win.groupBy,
    source: mergedGatewayCount > 0 ? 'ledger+gateway' : 'ledger',
    updatedAt: new Date(now).toISOString(),
    latestCallAt,
    bucketMs: win.bucketMs,
    from: win.since,
    to: win.until,
    totals,
    byProvider: [...byProvider.values()].sort((a, b) => b.tokens - a.tokens).map((x) => ({ ...x, share: pct(x.tokens) })),
    byModel: [...byModel.values()].sort((a, b) => b.tokens - a.tokens).map((x) => ({ ...x, share: pct(x.tokens) })),
    series: fillUsageSeries({ bySlot, since: win.since, until: win.until, groupBy: win.groupBy }),
  }
  if (queryCache.has(qKey)) queryCache.delete(qKey)
  while (queryCache.size >= QUERY_CACHE_MAX) {
    const oldest = queryCache.keys().next().value
    if (oldest !== undefined) queryCache.delete(oldest)
    else break
  }
  queryCache.set(qKey, { ts: Date.now(), result })
  return structuredClone(result)
}
