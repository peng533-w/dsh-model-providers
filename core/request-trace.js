// core/request-trace.js — 网关最近请求实时诊断流水（零隐私纯内存环形队列）
//
// 硬约束：
//   · 仅保存于进程内存，绝不落盘，重启即清；
//   · 绝不接收或保存 messages / prompt / response 正文与密钥；
//   · error 字段统一经 sanitizeErrorText 脱敏并截断。
import { sanitizeErrorText } from './providers/resilience.js'

const clamp = (n, min, max) => Math.max(min, Math.min(max, n))

export function createRequestTracer ({ capacity = 30 } = {}) {
  const cap = clamp(Math.round(Number(capacity) || 30), 5, 100)
  const ring = []
  let seq = 0

  function record (ev = {}) {
    seq += 1
    const ts = Number.isFinite(Number(ev.ts)) && Number(ev.ts) > 0 ? Math.round(Number(ev.ts)) : Date.now()
    const status = Number.isFinite(Number(ev.status)) ? Math.round(Number(ev.status)) : 0
    const ok = typeof ev.ok === 'boolean' ? ev.ok : (status >= 200 && status < 300)
    const promptTokens = Math.max(0, Math.round(Number(ev.promptTokens) || 0))
    const cachedTokens = Math.min(promptTokens, Math.max(0, Math.round(Number(ev.cachedTokens) || 0)))
    const outputTokens = Math.max(0, Math.round(Number(ev.outputTokens) || 0))
    const ttftMs = Number.isFinite(Number(ev.ttftMs)) && Number(ev.ttftMs) >= 0 ? Math.round(Number(ev.ttftMs)) : null
    const totalMs = Math.max(0, Math.round(Number(ev.totalMs) || 0))
    const failoverFrom = Array.isArray(ev.failoverFrom)
      ? ev.failoverFrom.map((x) => sanitizeErrorText(x).slice(0, 64)).filter(Boolean).slice(0, 8)
      : []
    const item = {
      id: seq,
      ts,
      at: new Date(ts).toISOString(),
      route: String(ev.route || '/v1/chat/completions').slice(0, 40),
      requestedModel: String(ev.requestedModel || '').slice(0, 120),
      provider: String(ev.provider || '').slice(0, 64),
      model: String(ev.model || '').slice(0, 120),
      failoverFrom,
      stickyHit: !!ev.stickyHit,
      creditUrgencyRouted: !!ev.creditUrgencyRouted,
      status,
      ok,
      ttftMs,
      totalMs,
      stream: !!ev.stream,
      promptTokens,
      cachedTokens,
      outputTokens,
      savedChars: Math.max(0, Math.round(Number(ev.savedChars) || 0)),
      lazyTools: Math.max(0, Math.round(Number(ev.lazyTools) || 0)),
      visionBridged: Math.max(0, Math.round(Number(ev.visionBridged) || 0)),
      anthropicCache: Math.max(0, Math.round(Number(ev.anthropicCache) || 0)),
      error: ev.error ? sanitizeErrorText(ev.error).slice(0, 160) : '',
    }
    ring.push(item)
    if (ring.length > cap) ring.splice(0, ring.length - cap)
    return item
  }

  function list ({ limit = cap } = {}) {
    const n = clamp(Math.round(Number(limit) || cap), 1, cap)
    const items = ring.slice(-n).reverse()
    let okCount = 0
    let failCount = 0
    let failoverCount = 0
    let ttftSum = 0
    let ttftCount = 0
    let totalPromptTokens = 0
    let totalCachedTokens = 0
    for (const it of ring) {
      if (it.ok) okCount += 1
      else failCount += 1
      if (it.failoverFrom.length > 0) failoverCount += 1
      if (it.ttftMs !== null && it.ttftMs >= 0) {
        ttftSum += it.ttftMs
        ttftCount += 1
      }
      totalPromptTokens += it.promptTokens
      totalCachedTokens += it.cachedTokens
    }
    const cacheHitPct = totalPromptTokens > 0
      ? Math.min(100, Math.round((totalCachedTokens / totalPromptTokens) * 1000) / 10)
      : 0
    return {
      capacity: cap,
      items,
      summary: {
        total: ring.length,
        okCount,
        failCount,
        failoverCount,
        avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : 0,
        totalPromptTokens,
        totalCachedTokens,
        cacheHitPct,
      },
    }
  }

  function clear () {
    ring.length = 0
    return { cleared: true }
  }

  return { record, list, clear }
}
