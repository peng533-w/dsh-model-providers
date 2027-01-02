// core/prometheus-metrics.js — 零依赖 Prometheus 文本指标暴露（GET /metrics）
//
// 安全与基数控制：
//   · 最多追踪 200 组 (provider, model, status, protocol) 序列，超出折叠为 other，防内存膨胀；
//   · 零正文、零密钥，仅暴露耗时直方图、Token 吞吐、缓存命中率、熔断状态与成本估算。

const DUR_BUCKETS = [100, 500, 1000, 3000, 10000, 30000]
const TTFT_BUCKETS = [100, 300, 800, 2000, 5000, 15000]
const MAX_SERIES = 200

function escLabel (val) {
  return String(val ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
}

function makeHistogram (buckets) {
  return {
    buckets: buckets.map((le) => ({ le, count: 0 })),
    sum: 0,
    count: 0,
  }
}

function observeHistogram (hist, value) {
  const v = Number(value)
  if (!Number.isFinite(v) || v < 0) return
  hist.count += 1
  hist.sum += v
  for (const b of hist.buckets) {
    if (v <= b.le) b.count += 1
  }
}

function renderHistogram (name, help, hist) {
  const lines = [
    `# HELP ${name} ${help}`,
    `# TYPE ${name} histogram`,
  ]
  for (const b of hist.buckets) {
    lines.push(`${name}_bucket{le="${b.le}"} ${b.count}`)
  }
  lines.push(`${name}_bucket{le="+Inf"} ${hist.count}`)
  lines.push(`${name}_sum ${Math.round(hist.sum * 100) / 100}`)
  lines.push(`${name}_count ${hist.count}`)
  return lines
}

export function createPrometheusMetrics () {
  const requests = new Map() // key -> { provider, model, status, protocol, count }
  const durHist = makeHistogram(DUR_BUCKETS)
  const ttftHist = makeHistogram(TTFT_BUCKETS)
  const tokens = { input: 0, output: 0, cache_read: 0, saved: 0 }
  let totalRequests = 0
  let totalFailures = 0

  function recordRequest ({
    provider = 'unknown',
    model = 'unknown',
    status = 200,
    protocol = 'openai',
    durationMs = 0,
    ttftMs = null,
    promptTokens = 0,
    outputTokens = 0,
    cachedTokens = 0,
    savedTokens = 0,
    failed = false,
  } = {}) {
    totalRequests += 1
    if (failed || Number(status) >= 400) totalFailures += 1

    let p = String(provider || 'unknown').slice(0, 48)
    let m = String(model || 'unknown').slice(0, 96)
    const st = String(Number(status) || (failed ? 500 : 200))
    const proto = String(protocol || 'openai').slice(0, 24)
    let key = `${p}\0${m}\0${st}\0${proto}`
    if (!requests.has(key) && requests.size >= MAX_SERIES) {
      p = 'other'
      m = 'other'
      key = `${p}\0${m}\0${st}\0${proto}`
    }
    const rec = requests.get(key)
    if (rec) rec.count += 1
    else requests.set(key, { provider: p, model: m, status: st, protocol: proto, count: 1 })

    observeHistogram(durHist, durationMs)
    if (ttftMs !== null && ttftMs !== undefined && Number.isFinite(Number(ttftMs))) {
      observeHistogram(ttftHist, ttftMs)
    }
    tokens.input += Math.max(0, Number(promptTokens) || 0)
    tokens.output += Math.max(0, Number(outputTokens) || 0)
    tokens.cache_read += Math.max(0, Number(cachedTokens) || 0)
    tokens.saved += Math.max(0, Number(savedTokens) || 0)
  }

  function addSavedTokens (n) {
    tokens.saved += Math.max(0, Number(n) || 0)
  }

  function getSummary () {
    const cacheHitRatio = tokens.input > 0 ? Math.min(1, tokens.cache_read / tokens.input) : 0
    return {
      ok: true,
      totalRequests,
      totalFailures,
      seriesCount: requests.size,
      avgDurationMs: durHist.count > 0 ? Math.round(durHist.sum / durHist.count) : 0,
      avgTtftMs: ttftHist.count > 0 ? Math.round(ttftHist.sum / ttftHist.count) : 0,
      tokens: { ...tokens },
      cacheHitRatio: Math.round(cacheHitRatio * 10000) / 10000,
      uptimeSec: Math.round(process.uptime()),
      rssBytes: process.memoryUsage?.().rss || 0,
    }
  }

  function renderText ({ providerMetrics = null, subTaskCacheStats = null, pricingTotals = null } = {}) {
    const lines = []
    lines.push('# HELP dmp_requests_total Total HTTP requests processed by the local gateway.')
    lines.push('# TYPE dmp_requests_total counter')
    for (const r of requests.values()) {
      lines.push(`dmp_requests_total{provider="${escLabel(r.provider)}",model="${escLabel(r.model)}",status="${escLabel(r.status)}",protocol="${escLabel(r.protocol)}"} ${r.count}`)
    }

    lines.push(...renderHistogram('dmp_request_duration_ms', 'Gateway request duration in milliseconds.', durHist))
    lines.push(...renderHistogram('dmp_ttft_ms', 'Gateway time to first token in milliseconds.', ttftHist))

    lines.push('# HELP dmp_tokens_total Total tokens processed by type.')
    lines.push('# TYPE dmp_tokens_total counter')
    for (const [t, v] of Object.entries(tokens)) {
      lines.push(`dmp_tokens_total{type="${t}"} ${v}`)
    }

    const ratio = tokens.input > 0 ? Math.min(1, tokens.cache_read / tokens.input) : 0
    lines.push('# HELP dmp_cache_hit_ratio Ratio of cached input tokens to total input tokens.')
    lines.push('# TYPE dmp_cache_hit_ratio gauge')
    lines.push(`dmp_cache_hit_ratio ${ratio.toFixed(6)}`)

    lines.push('# HELP dmp_provider_circuit_state Provider circuit breaker state (0=closed, 1=half_open, 2=open).')
    lines.push('# TYPE dmp_provider_circuit_state gauge')
    if (providerMetrics && typeof providerMetrics === 'object') {
      for (const [pid, rec] of Object.entries(providerMetrics)) {
        if (!rec || typeof rec !== 'object') continue
        const state = (Number(rec.cooldownSec) > 0) ? 2 : ((rec.halfOpenPending || rec.halfOpenInFlight) ? 1 : 0)
        lines.push(`dmp_provider_circuit_state{provider="${escLabel(pid)}"} ${state}`)
      }
    }

    const stc = subTaskCacheStats && typeof subTaskCacheStats === 'object' ? subTaskCacheStats : {}
    lines.push('# HELP dmp_subtask_cache_hits_total Local sub-task cache hits by tier.')
    lines.push('# TYPE dmp_subtask_cache_hits_total counter')
    lines.push(`dmp_subtask_cache_hits_total{tier="exact"} ${Math.max(0, Number(stc.exactHits ?? stc.hits) || 0)}`)
    lines.push(`dmp_subtask_cache_hits_total{tier="norm"} ${Math.max(0, Number(stc.normHits) || 0)}`)
    lines.push(`dmp_subtask_cache_hits_total{tier="simhash"} ${Math.max(0, Number(stc.simhashHits) || 0)}`)
    lines.push(`dmp_subtask_cache_hits_total{tier="coalesced"} ${Math.max(0, Number(stc.coalesced) || 0)}`)

    const pt = pricingTotals && typeof pricingTotals === 'object' ? pricingTotals : {}
    lines.push('# HELP dmp_estimated_cost_usd_total Estimated cumulative API spend in USD.')
    lines.push('# TYPE dmp_estimated_cost_usd_total counter')
    lines.push(`dmp_estimated_cost_usd_total ${(Number(pt.spendUsd) || 0).toFixed(6)}`)
    lines.push('# HELP dmp_estimated_savings_usd_total Estimated cumulative savings in USD.')
    lines.push('# TYPE dmp_estimated_savings_usd_total counter')
    lines.push(`dmp_estimated_savings_usd_total ${(Number(pt.totalSavingsUsd ?? ((Number(pt.cacheSavingsUsd) || 0) + (Number(pt.freePoolSavingsUsd) || 0))) || 0).toFixed(6)}`)

    lines.push('# HELP dmp_process_uptime_seconds Process uptime in seconds.')
    lines.push('# TYPE dmp_process_uptime_seconds gauge')
    lines.push(`dmp_process_uptime_seconds ${Math.round(process.uptime())}`)

    lines.push('# HELP dmp_memory_rss_bytes Resident set size memory usage in bytes.')
    lines.push('# TYPE dmp_memory_rss_bytes gauge')
    lines.push(`dmp_memory_rss_bytes ${process.memoryUsage?.().rss || 0}`)

    return lines.join('\n') + '\n'
  }

  return { recordRequest, addSavedTokens, getSummary, renderText }
}
