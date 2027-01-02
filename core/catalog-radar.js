// core/catalog-radar.js — 模型倍率 / 上下文 / 上下架变更雷达（Rate Drift & Catalog Radar）
//
// 作用：
//   · 对比上次基线与当前各渠道模型目录、contextWindow 和 creditMultiplier；
//   · 一旦发现 0x 免费模型变成收费（free_to_paid），立即告警并自动加入 demotedFromFree 集合，
//     配合 smart-router 自动剔除出 smart/free 候选池，避免误耗积分。
import { join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from './store.js'

const RADAR_FILE = 'catalog-radar.json'
const MAX_EVENTS = 60

function parseOptMult (raw) {
  return (raw !== undefined && raw !== null && raw !== '' && typeof raw !== 'boolean') ? Number(raw) : NaN
}

function isModelFree (entry, model) {
  const mult = parseOptMult(model?.creditMultiplier)
  if (Number.isFinite(mult) && mult === 0) return true
  const rawId = String(model?.raw || model?.alias || '').toLowerCase()
  if (rawId.endsWith(':free') || rawId.includes('-free')) return true
  const pname = String(entry?.name || '').toLowerCase()
  if (['pollinations', 'puter', 'gitee-ai', 'ollama', 'lmstudio'].includes(pname)) return true
  return false
}

export function buildCatalogSnapshot (entries) {
  const snap = {}
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || e.isSmartRouter || !Array.isArray(e.models)) continue
    for (const m of e.models) {
      if (!m || !m.alias) continue
      snap[m.alias] = {
        provider: String(e.name || ''),
        raw: String(m.raw || m.alias),
        contextWindow: Number(m.contextWindow) || 0,
        creditMultiplier: Number.isFinite(parseOptMult(m.creditMultiplier)) ? parseOptMult(m.creditMultiplier) : -1,
        isFree: isModelFree(e, m),
      }
    }
  }
  return snap
}

export function diffCatalogSnapshots (prevSnap = {}, curSnap = {}, now = Date.now()) {
  const changes = []
  const demotedFromFree = []
  for (const [alias, cur] of Object.entries(curSnap)) {
    const prev = prevSnap[alias]
    if (!prev) {
      changes.push({ ts: now, severity: 'info', kind: 'model_added', alias, provider: cur.provider, detail: `新增模型 ${alias}${cur.isFree ? '（免费）' : ''}` })
      continue
    }
    if (prev.isFree && !cur.isFree) {
      demotedFromFree.push(alias)
      changes.push({
        ts: now,
        severity: 'critical',
        kind: 'free_to_paid',
        alias,
        provider: cur.provider,
        prevMultiplier: prev.creditMultiplier,
        curMultiplier: cur.creditMultiplier,
        detail: `${alias} 已由免费变为计费${cur.creditMultiplier > 0 ? `（${cur.creditMultiplier}x）` : ''}，已自动移出 smart/free`,
      })
    } else if (prev.creditMultiplier >= 0 && cur.creditMultiplier >= 0 && Math.abs(prev.creditMultiplier - cur.creditMultiplier) >= 0.001) {
      const up = cur.creditMultiplier > prev.creditMultiplier
      changes.push({
        ts: now,
        severity: up ? 'warn' : 'ok',
        kind: up ? 'rate_increased' : 'rate_decreased',
        alias,
        provider: cur.provider,
        prevMultiplier: prev.creditMultiplier,
        curMultiplier: cur.creditMultiplier,
        detail: `${alias} 倍率从 ${prev.creditMultiplier}x 变为 ${cur.creditMultiplier}x`,
      })
    }
    if (prev.contextWindow > 0 && cur.contextWindow > 0 && cur.contextWindow < prev.contextWindow * 0.9) {
      changes.push({
        ts: now,
        severity: 'warn',
        kind: 'context_shrunk',
        alias,
        provider: cur.provider,
        prevContext: prev.contextWindow,
        curContext: cur.contextWindow,
        detail: `${alias} 上下文窗口从 ${prev.contextWindow} 缩减为 ${cur.contextWindow}`,
      })
    }
  }
  for (const [alias, prev] of Object.entries(prevSnap)) {
    if (!curSnap[alias]) {
      changes.push({ ts: now, severity: 'warn', kind: 'model_removed', alias, provider: prev.provider, detail: `模型 ${alias} 已下线或被移除` })
    }
  }
  return { changes, demotedFromFree }
}

export function createCatalogRadar ({ modelHome = '', eventBus = null } = {}) {
  const filePath = modelHome ? join(modelHome, RADAR_FILE) : ''
  let loaded = false
  let loadPromise = null
  let baseline = null
  let events = []
  let demotedFreeSet = new Set()
  let lastScanAt = 0

  async function ensureLoaded () {
    if (loaded || !filePath) return
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const doc = await readJsonSafe(filePath, null)
          if (doc && typeof doc === 'object') {
            if (doc.baseline && typeof doc.baseline === 'object') baseline = doc.baseline
            if (Array.isArray(doc.events)) events = doc.events.slice(0, MAX_EVENTS)
            if (Array.isArray(doc.demotedFromFree)) demotedFreeSet = new Set(doc.demotedFromFree)
            lastScanAt = Number(doc.lastScanAt) || 0
          }
          loaded = true
        } catch { /* retry next call */ } finally {
          loadPromise = null
        }
      })()
    }
    return loadPromise
  }

  async function persist () {
    if (!filePath) return
    await writeJsonAtomic(filePath, {
      version: 1,
      baseline: baseline || {},
      events: events.slice(0, MAX_EVENTS),
      demotedFromFree: Array.from(demotedFreeSet),
      lastScanAt,
    })
  }

  async function scan (entries, { acceptBaseline = true, now = Date.now() } = {}) {
    await ensureLoaded()
    const curSnap = buildCatalogSnapshot(entries)
    if (Object.keys(curSnap).length === 0) {
      return { ok: true, skippedEmpty: true, baselineInitialized: false, modelCount: 0, changes: [], demotedFromFree: Array.from(demotedFreeSet) }
    }
    lastScanAt = now
    if (!baseline || !Object.keys(baseline).length) {
      baseline = curSnap
      await persist()
      return { ok: true, baselineInitialized: true, modelCount: Object.keys(curSnap).length, changes: [], demotedFromFree: [] }
    }
    const { changes, demotedFromFree } = diffCatalogSnapshots(baseline, curSnap, now)
    for (const a of demotedFromFree) demotedFreeSet.add(a)
    // 如果某个模型恢复免费，移出 demotedFreeSet
    for (const a of Array.from(demotedFreeSet)) {
      if (curSnap[a]?.isFree) demotedFreeSet.delete(a)
    }
    if (changes.length > 0) {
      events = [...changes, ...events].slice(0, MAX_EVENTS)
      const critical = changes.filter((c) => c.severity === 'critical')
      if (critical.length > 0) {
        eventBus?.emit?.('radar', {
          severity: 'critical',
          count: critical.length,
          summary: critical.map((c) => c.detail).slice(0, 2).join('；'),
          demotedFromFree: Array.from(demotedFreeSet),
        })
      } else {
        eventBus?.emit?.('radar', { severity: 'info', count: changes.length })
      }
    }
    if (acceptBaseline) baseline = curSnap
    await persist()
    return {
      ok: true,
      baselineInitialized: false,
      modelCount: Object.keys(curSnap).length,
      changes,
      demotedFromFree: Array.from(demotedFreeSet),
    }
  }

  async function clearAlerts () {
    await ensureLoaded()
    events = []
    await persist()
    return { ok: true, cleared: true }
  }

  async function resetDemoted (alias = '') {
    await ensureLoaded()
    if (alias) demotedFreeSet.delete(alias)
    else demotedFreeSet.clear()
    await persist()
    return { ok: true, demotedFromFree: Array.from(demotedFreeSet) }
  }

  async function getStatus () {
    await ensureLoaded()
    return {
      ok: true,
      lastScanAt,
      baselineModels: baseline ? Object.keys(baseline).length : 0,
      demotedFromFree: Array.from(demotedFreeSet),
      events: events.slice(0, 30),
    }
  }

  return {
    ensureLoaded,
    scan,
    clearAlerts,
    resetDemoted,
    getStatus,
    isDemotedFromFree: (alias) => demotedFreeSet.has(String(alias || '')),
    getDemotedFreeSet: () => demotedFreeSet,
  }
}
