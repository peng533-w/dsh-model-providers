// core/pricing-engine.js — 实时法币定价表、OpenRouter/LiteLLM 公开价格同步与省钱账单（零外部依赖）
//
// 隐私与安全约束：
//   · 内置常见模型离线 USD/1M Token 单价表（无网络也能估算真实花费与省钱金额）；
//   · 公网价格同步严格走 guardOutboundUrl() + redirect: 'error'，拒绝 SSRF/内网地址；
//   · 仅持久化模型名与纯数值累计账单，绝不保存任何正文或密钥。
import { join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from './store.js'
import { guardOutboundUrl } from './net-guard.js'

const CONFIG_FILE = 'pricing-config.json'
const SYNCED_FILE = 'pricing-synced.json'
const STATS_FILE = 'pricing-stats.json'
const MAX_SYNCED = 600
const MAX_MODELS = 100
const SYNC_URL_OPENROUTER = 'https://openrouter.ai/api/v1/models'
const SYNC_URL_LITELLM = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'

// Built-in offline prices in USD per 1M tokens
export const BUILTIN_MODEL_PRICES = Object.freeze({
  'claude-opus-4': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-sonnet-4': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-7-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-5-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-5-haiku': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  'gpt-5': { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 2.5 },
  'gpt-4.1': { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
  'o3': { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 },
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheRead: 0.3125, cacheWrite: 1.25 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cacheRead: 0.075, cacheWrite: 0.3 },
  'deepseek-r1': { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  'deepseek-v4': { input: 0.4, output: 1.2, cacheRead: 0.08, cacheWrite: 0.4 },
  'deepseek-v3': { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
  'deepseek-chat': { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 },
  'deepseek-reasoner': { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  'qwen3-coder': { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.3 },
  'qwen3': { input: 0.25, output: 1.0, cacheRead: 0.05, cacheWrite: 0.25 },
  'qwen-max': { input: 1.6, output: 6.4, cacheRead: 0.32, cacheWrite: 1.6 },
  'qwen-plus': { input: 0.4, output: 1.2, cacheRead: 0.08, cacheWrite: 0.4 },
  'glm-5': { input: 0.5, output: 2.0, cacheRead: 0.1, cacheWrite: 0.5 },
  'glm-4': { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.3 },
  'kimi-k2': { input: 0.55, output: 2.2, cacheRead: 0.14, cacheWrite: 0.55 },
  'minimax': { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.3 },
  'doubao-seed': { input: 0.15, output: 0.6, cacheRead: 0.03, cacheWrite: 0.15 },
  'llama-4': { input: 0.2, output: 0.8, cacheRead: 0.05, cacheWrite: 0.2 },
  'llama-3': { input: 0.15, output: 0.6, cacheRead: 0.04, cacheWrite: 0.15 },
})

const CONSERVATIVE_BASELINE = Object.freeze({ input: 0.5, output: 1.5, cacheRead: 0.1, cacheWrite: 0.5 })

function round6 (n) {
  return Math.round((Number(n) || 0) * 1_000_000) / 1_000_000
}

function round4 (n) {
  return Math.round((Number(n) || 0) * 10_000) / 10_000
}

function cleanPriceEntry (raw) {
  if (!raw || typeof raw !== 'object') return null
  const input = Number(raw.input)
  const output = Number(raw.output)
  if (!Number.isFinite(input) || input < 0 || !Number.isFinite(output) || output < 0) return null
  const cacheReadRaw = Number(raw.cacheRead)
  const cacheWriteRaw = Number(raw.cacheWrite)
  return {
    input: Math.min(500, input),
    output: Math.min(1000, output),
    cacheRead: Number.isFinite(cacheReadRaw) && cacheReadRaw >= 0 ? Math.min(500, cacheReadRaw) : input * 0.25,
    cacheWrite: Number.isFinite(cacheWriteRaw) && cacheWriteRaw >= 0 ? Math.min(500, cacheWriteRaw) : input,
  }
}

export function normalizePricingConfig (raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const fx = Number(s.usdToCny)
  const usdToCny = Number.isFinite(fx) && fx >= 1 && fx <= 20 ? Math.round(fx * 1000) / 1000 : 7.25
  const overrides = {}
  if (s.overrides && typeof s.overrides === 'object' && !Array.isArray(s.overrides)) {
    for (const [k, v] of Object.entries(s.overrides)) {
      const ck = String(k || '').trim().toLowerCase().slice(0, 96)
      if (!ck || ck === '__proto__' || ck === 'constructor' || ck === 'prototype') continue
      const pe = cleanPriceEntry(v)
      if (pe) overrides[ck] = pe
    }
  }
  return {
    usdToCny,
    overrides,
    lastSyncAt: typeof s.lastSyncAt === 'string' ? s.lastSyncAt : '',
    lastSyncSource: typeof s.lastSyncSource === 'string' ? s.lastSyncSource.slice(0, 32) : '',
  }
}

function normalizeModelKey (modelId) {
  let s = String(modelId || '').trim().toLowerCase()
  const slash = s.lastIndexOf('/')
  if (slash >= 0) s = s.slice(slash + 1)
  s = s.replace(/:free$/i, '').replace(/:[a-z0-9_-]+$/i, '')
  return s
}

export function createPricingEngine ({ modelHome = '', fetchFn = fetch, guardUrlFn = guardOutboundUrl } = {}) {
  const cfgPath = modelHome ? join(modelHome, CONFIG_FILE) : ''
  const syncPath = modelHome ? join(modelHome, SYNCED_FILE) : ''
  const statsPath = modelHome ? join(modelHome, STATS_FILE) : ''

  let config = normalizePricingConfig({})
  let synced = {}
  let totals = {
    spendUsd: 0,
    cacheSavingsUsd: 0,
    freePoolSavingsUsd: 0,
    promptTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
  }
  const byModel = new Map() // key -> { model, requests, promptTokens, outputTokens, cachedTokens, spendUsd, cacheSavingsUsd, freePoolSavingsUsd }
  let loaded = false
  let loadPromise = null
  let dirty = false
  let saveTimer = null

  async function ensureLoaded () {
    if (loaded || !modelHome) return
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const [cfgDoc, syncDoc, stDoc] = await Promise.all([
            readJsonSafe(cfgPath, {}),
            readJsonSafe(syncPath, {}),
            readJsonSafe(statsPath, null),
          ])
          config = normalizePricingConfig(cfgDoc)
          if (syncDoc && typeof syncDoc === 'object' && syncDoc.prices && typeof syncDoc.prices === 'object') {
            const clean = {}
            let count = 0
            for (const [k, v] of Object.entries(syncDoc.prices)) {
              if (count >= MAX_SYNCED) break
              const pe = cleanPriceEntry(v)
              if (pe) { clean[String(k).toLowerCase()] = pe; count += 1 }
            }
            synced = clean
          }
          if (stDoc && typeof stDoc === 'object') {
            if (stDoc.totals && typeof stDoc.totals === 'object') {
              totals = {
                spendUsd: Math.max(0, Number(stDoc.totals.spendUsd) || 0),
                cacheSavingsUsd: Math.max(0, Number(stDoc.totals.cacheSavingsUsd) || 0),
                freePoolSavingsUsd: Math.max(0, Number(stDoc.totals.freePoolSavingsUsd) || 0),
                promptTokens: Math.max(0, Number(stDoc.totals.promptTokens) || 0),
                outputTokens: Math.max(0, Number(stDoc.totals.outputTokens) || 0),
                cachedTokens: Math.max(0, Number(stDoc.totals.cachedTokens) || 0),
              }
            }
            for (const r of (Array.isArray(stDoc.byModel) ? stDoc.byModel : [])) {
              if (!r?.model) continue
              const mk = String(r.model).slice(0, 96)
              byModel.set(mk, {
                model: mk,
                requests: Math.max(0, Number(r.requests) || 0),
                promptTokens: Math.max(0, Number(r.promptTokens) || 0),
                outputTokens: Math.max(0, Number(r.outputTokens) || 0),
                cachedTokens: Math.max(0, Number(r.cachedTokens) || 0),
                spendUsd: Math.max(0, Number(r.spendUsd) || 0),
                cacheSavingsUsd: Math.max(0, Number(r.cacheSavingsUsd) || 0),
                freePoolSavingsUsd: Math.max(0, Number(r.freePoolSavingsUsd) || 0),
              })
            }
          }
          loaded = true
        } catch { /* retry next call */ } finally {
          loadPromise = null
        }
      })()
    }
    return loadPromise
  }

  function matchTable (table, fullLower, normKey) {
    if (!table || typeof table !== 'object') return null
    if (fullLower && table[fullLower]) return { key: fullLower, price: table[fullLower] }
    if (normKey && table[normKey]) return { key: normKey, price: table[normKey] }
    let bestKey = ''
    for (const k of Object.keys(table)) {
      if ((normKey.startsWith(k) || normKey.includes(k)) && k.length > bestKey.length) {
        bestKey = k
      }
    }
    return bestKey ? { key: bestKey, price: table[bestKey] } : null
  }

  function lookupPrice (modelId) {
    const fullLower = String(modelId || '').trim().toLowerCase()
    const normKey = normalizeModelKey(modelId)
    const ov = matchTable(config.overrides, fullLower, normKey)
    if (ov) return { matchedKey: ov.key, ...ov.price, source: 'override' }
    const sy = matchTable(synced, fullLower, normKey)
    if (sy) return { matchedKey: sy.key, ...sy.price, source: 'synced' }
    const bi = matchTable(BUILTIN_MODEL_PRICES, fullLower, normKey)
    if (bi) return { matchedKey: bi.key, ...bi.price, source: 'builtin' }
    return null
  }

  function estimateCost ({ model = '', promptTokens = 0, outputTokens = 0, cachedTokens = 0, isFree = false } = {}) {
    const pt = Math.max(0, Number(promptTokens) || 0)
    const ot = Math.max(0, Number(outputTokens) || 0)
    const ct = Math.min(pt, Math.max(0, Number(cachedTokens) || 0))
    const uncachedPt = Math.max(0, pt - ct)
    const hit = lookupPrice(model)
    const rate = hit || CONSERVATIVE_BASELINE
    const source = hit ? hit.source : 'fallback'

    const uncachedCost = (uncachedPt / 1_000_000) * rate.input
    const cachedCost = (ct / 1_000_000) * rate.cacheRead
    const outputCost = (ot / 1_000_000) * rate.output
    const fullCost = (pt / 1_000_000) * rate.input + outputCost

    if (isFree) {
      return {
        usd: 0,
        cny: 0,
        cacheSavingsUsd: 0,
        freePoolSavingsUsd: round6(fullCost),
        source,
        matchedKey: hit?.matchedKey || '',
      }
    }

    const actualUsd = uncachedCost + cachedCost + outputCost
    const cacheSavingsUsd = Math.max(0, (ct / 1_000_000) * (rate.input - rate.cacheRead))
    return {
      usd: round6(actualUsd),
      cny: round6(actualUsd * config.usdToCny),
      cacheSavingsUsd: round6(cacheSavingsUsd),
      freePoolSavingsUsd: 0,
      source,
      matchedKey: hit?.matchedKey || '',
    }
  }

  async function flushStats () {
    if (!dirty || !statsPath) return
    dirty = false
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    await writeJsonAtomic(statsPath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      totals,
      byModel: Array.from(byModel.values()),
    }).catch(() => {})
  }

  function scheduleFlush () {
    dirty = true
    if (saveTimer || !statsPath) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      void flushStats()
    }, 3000)
    saveTimer.unref?.()
  }

  function recordUsage ({ model = '', promptTokens = 0, outputTokens = 0, cachedTokens = 0, isFree = false } = {}) {
    const pt = Math.max(0, Number(promptTokens) || 0)
    const ot = Math.max(0, Number(outputTokens) || 0)
    const ct = Math.min(pt, Math.max(0, Number(cachedTokens) || 0))
    if (pt === 0 && ot === 0) return null
    const est = estimateCost({ model, promptTokens: pt, outputTokens: ot, cachedTokens: ct, isFree })
    totals.spendUsd = round6(totals.spendUsd + est.usd)
    totals.cacheSavingsUsd = round6(totals.cacheSavingsUsd + est.cacheSavingsUsd)
    totals.freePoolSavingsUsd = round6(totals.freePoolSavingsUsd + est.freePoolSavingsUsd)
    totals.promptTokens += pt
    totals.outputTokens += ot
    totals.cachedTokens += ct

    const mk = String(model || 'unknown').slice(0, 96)
    let row = byModel.get(mk)
    if (!row) {
      if (byModel.size >= MAX_MODELS) {
        const oldest = byModel.keys().next().value
        if (oldest !== undefined) byModel.delete(oldest)
      }
      row = { model: mk, requests: 0, promptTokens: 0, outputTokens: 0, cachedTokens: 0, spendUsd: 0, cacheSavingsUsd: 0, freePoolSavingsUsd: 0 }
      byModel.set(mk, row)
    }
    row.requests += 1
    row.promptTokens += pt
    row.outputTokens += ot
    row.cachedTokens += ct
    row.spendUsd = round6(row.spendUsd + est.usd)
    row.cacheSavingsUsd = round6(row.cacheSavingsUsd + est.cacheSavingsUsd)
    row.freePoolSavingsUsd = round6(row.freePoolSavingsUsd + est.freePoolSavingsUsd)
    scheduleFlush()
    return est
  }

  function parseOpenRouterModels (json) {
    const out = {}
    const list = Array.isArray(json?.data) ? json.data : []
    for (const item of list) {
      if (!item || typeof item.id !== 'string' || !item.pricing) continue
      const pIn = Number(item.pricing.prompt) * 1_000_000
      const pOut = Number(item.pricing.completion) * 1_000_000
      if (!Number.isFinite(pIn) || !Number.isFinite(pOut) || pIn < 0 || pOut < 0) continue
      if (pIn === 0 && pOut === 0) continue
      const pCache = Number(item.pricing.input_cache_read) * 1_000_000
      const key = normalizeModelKey(item.id)
      if (!key) continue
      out[key] = cleanPriceEntry({
        input: pIn,
        output: pOut,
        cacheRead: Number.isFinite(pCache) && pCache >= 0 ? pCache : pIn * 0.25,
        cacheWrite: pIn,
      })
      if (Object.keys(out).length >= MAX_SYNCED) break
    }
    return out
  }

  function parseLiteLLMPrices (json) {
    const out = {}
    if (!json || typeof json !== 'object' || Array.isArray(json)) return out
    for (const [rawId, meta] of Object.entries(json)) {
      if (!meta || typeof meta !== 'object') continue
      const pIn = Number(meta.input_cost_per_token) * 1_000_000
      const pOut = Number(meta.output_cost_per_token) * 1_000_000
      if (!Number.isFinite(pIn) || !Number.isFinite(pOut) || pIn < 0 || pOut < 0) continue
      if (pIn === 0 && pOut === 0) continue
      const pCache = Number(meta.cache_read_input_token_cost) * 1_000_000
      const key = normalizeModelKey(rawId)
      if (!key) continue
      out[key] = cleanPriceEntry({
        input: pIn,
        output: pOut,
        cacheRead: Number.isFinite(pCache) && pCache >= 0 ? pCache : pIn * 0.25,
        cacheWrite: pIn,
      })
      if (Object.keys(out).length >= MAX_SYNCED) break
    }
    return out
  }

  async function syncPublicPricing ({ source = 'openrouter', url = '' } = {}) {
    await ensureLoaded()
    const effSource = source === 'litellm' ? 'litellm' : 'openrouter'
    const targetUrl = String(url || (effSource === 'litellm' ? SYNC_URL_LITELLM : SYNC_URL_OPENROUTER)).trim()
    const guard = await guardUrlFn(targetUrl, { allowPrivate: false })
    if (!guard?.ok) {
      throw new Error(guard?.message || '价格同步地址未通过安全校验')
    }
    const resp = await fetchFn(guard.url.href, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!resp.ok) {
      throw new Error(`拉取公开定价表失败（HTTP ${resp.status}）`)
    }
    const json = await resp.json()
    const parsed = effSource === 'litellm' ? parseLiteLLMPrices(json) : parseOpenRouterModels(json)
    const count = Object.keys(parsed).length
    if (!count) throw new Error('未从定价表响应中解析到有效模型单价')
    synced = parsed
    const syncedAt = new Date().toISOString()
    config = { ...config, lastSyncAt: syncedAt, lastSyncSource: effSource }
    if (syncPath) await writeJsonAtomic(syncPath, { version: 1, source: effSource, syncedAt, prices: synced })
    if (cfgPath) await writeJsonAtomic(cfgPath, config)
    return { ok: true, source: effSource, syncedCount: count, lastSyncAt: syncedAt }
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    config = normalizePricingConfig({
      ...config,
      ...(patch && typeof patch === 'object' ? patch : {}),
      overrides: patch?.overrides !== undefined ? patch.overrides : config.overrides,
    })
    if (cfgPath) await writeJsonAtomic(cfgPath, config)
    return config
  }

  async function resetStats () {
    await ensureLoaded()
    totals = { spendUsd: 0, cacheSavingsUsd: 0, freePoolSavingsUsd: 0, promptTokens: 0, outputTokens: 0, cachedTokens: 0 }
    byModel.clear()
    dirty = true
    await flushStats()
    return { ok: true, reset: true }
  }

  function getCachedTotals () {
    return {
      ...totals,
      totalSavingsUsd: round6(totals.cacheSavingsUsd + totals.freePoolSavingsUsd),
    }
  }

  async function getReport ({ tokenSaverSavedTokens = 0, subTaskCacheStats = null } = {}) {
    await ensureLoaded()
    const tsSavedTok = Math.max(0, Number(tokenSaverSavedTokens) || 0)
    const stcSavedTok = Math.max(0, Number(subTaskCacheStats?.savedPromptTokens) || 0) + Math.max(0, Number(subTaskCacheStats?.savedOutputTokens) || 0)
    const tokenSaverSavingsUsd = round6((tsSavedTok / 1_000_000) * CONSERVATIVE_BASELINE.input)
    const subTaskCacheSavingsUsd = round6((stcSavedTok / 1_000_000) * CONSERVATIVE_BASELINE.input)
    const totalSavingsUsd = round6(totals.cacheSavingsUsd + totals.freePoolSavingsUsd + tokenSaverSavingsUsd + subTaskCacheSavingsUsd)
    const spendUsd = round6(totals.spendUsd)
    const rows = Array.from(byModel.values())
      .sort((a, b) => (b.spendUsd - a.spendUsd) || ((b.promptTokens + b.outputTokens) - (a.promptTokens + a.outputTokens)))
      .slice(0, 30)
      .map((r) => ({ ...r, spendCny: round4(r.spendUsd * config.usdToCny) }))
    return {
      ok: true,
      usdToCny: config.usdToCny,
      config,
      totals: {
        ...totals,
        spendUsd,
        spendCny: round4(spendUsd * config.usdToCny),
        tokenSaverSavingsUsd,
        subTaskCacheSavingsUsd,
        totalSavingsUsd,
        totalSavingsCny: round4(totalSavingsUsd * config.usdToCny),
      },
      byModel: rows,
      syncedCount: Object.keys(synced).length,
      builtinCount: Object.keys(BUILTIN_MODEL_PRICES).length,
      lastSyncAt: config.lastSyncAt,
      lastSyncSource: config.lastSyncSource,
    }
  }

  function dispose () {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    if (dirty && statsPath) return flushStats()
    return Promise.resolve()
  }

  return {
    ensureLoaded,
    lookupPrice,
    estimateCost,
    recordUsage,
    syncPublicPricing,
    updateConfig,
    resetStats,
    getCachedTotals,
    getReport,
    dispose,
  }
}
