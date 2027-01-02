// core/routes/v126-routes.js — v1.26.0 新功能控制面子路由
// 包含：/gateway/keepalive*、/pricing/*、/gateway/inbound-guard*、/cloud-sync/*、/gateway/metrics/summary

import { getUiGlossary } from '../ui-glossary.js'

export async function handleV126Routes (reqInfo, deps) {
  const { method, p, body, en, ok, fail } = reqInfo
  const { localGateway, tokenSaver } = deps

  // ---- Prompt Cache 温热保活器 ----
  if (method === 'GET' && p === '/gateway/keepalive') {
    if (!localGateway?.cacheKeepAlive) return fail(503, 'keepalive_unavailable', '缓存保活模块不可用')
    return ok(await localGateway.cacheKeepAlive.getStatus())
  }
  if (method === 'POST' && p === '/gateway/keepalive/config') {
    if (!localGateway?.cacheKeepAlive) return fail(503, 'keepalive_unavailable', '缓存保活模块不可用')
    return ok({ ok: true, config: await localGateway.cacheKeepAlive.updateConfig(body || {}) })
  }
  if (method === 'POST' && p === '/gateway/keepalive/clear') {
    if (!localGateway?.cacheKeepAlive) return fail(503, 'keepalive_unavailable', '缓存保活模块不可用')
    return ok(localGateway.cacheKeepAlive.clear())
  }

  // ---- 真实法币定价表与省钱账单 ----
  if (method === 'GET' && p === '/pricing/report') {
    if (!localGateway?.pricingEngine) return fail(503, 'pricing_unavailable', '定价引擎不可用')
    const tsSaved = Number(tokenSaver?.getStats?.()?.savedTokensTotal ?? 0) || 0
    const stc = localGateway?.subTaskCache?.status?.() || null
    return ok(await localGateway.pricingEngine.getReport({ tokenSaverSavedTokens: tsSaved, subTaskCacheStats: stc }))
  }
  if (method === 'POST' && p === '/pricing/config') {
    if (!localGateway?.pricingEngine) return fail(503, 'pricing_unavailable', '定价引擎不可用')
    try {
      return ok({ ok: true, config: await localGateway.pricingEngine.updateConfig(body || {}) })
    } catch (e) {
      return fail(400, 'pricing_config_failed', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/pricing/sync') {
    if (!localGateway?.pricingEngine) return fail(503, 'pricing_unavailable', '定价引擎不可用')
    try {
      return ok(await localGateway.pricingEngine.syncPublicPricing({ source: body?.source || 'openrouter', url: body?.url || '' }))
    } catch (e) {
      return fail(400, 'pricing_sync_failed', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/pricing/reset') {
    if (!localGateway?.pricingEngine) return fail(503, 'pricing_unavailable', '定价引擎不可用')
    return ok(await localGateway.pricingEngine.resetStats())
  }

  // ---- 入站工具输出注入护栏 ----
  if (method === 'GET' && p === '/gateway/inbound-guard') {
    if (!localGateway?.inboundGuard) return fail(503, 'inbound_guard_unavailable', '入站护栏模块不可用')
    return ok(await localGateway.inboundGuard.getStatus())
  }
  if (method === 'POST' && p === '/gateway/inbound-guard/config') {
    if (!localGateway?.inboundGuard) return fail(503, 'inbound_guard_unavailable', '入站护栏模块不可用')
    return ok({ ok: true, config: await localGateway.inboundGuard.updateConfig(body || {}) })
  }
  if (method === 'POST' && p === '/gateway/inbound-guard/reset') {
    if (!localGateway?.inboundGuard) return fail(503, 'inbound_guard_unavailable', '入站护栏模块不可用')
    return ok(localGateway.inboundGuard.resetStats())
  }

  // ---- 跨设备加密云盘目录同步 ----
  if (method === 'GET' && p === '/cloud-sync/status') {
    if (!localGateway?.cloudFolderSync) return fail(503, 'cloud_sync_unavailable', '云目录同步模块不可用')
    return ok(await localGateway.cloudFolderSync.getStatus())
  }
  if (method === 'POST' && p === '/cloud-sync/config') {
    if (!localGateway?.cloudFolderSync) return fail(503, 'cloud_sync_unavailable', '云目录同步模块不可用')
    try {
      return ok({ ok: true, config: await localGateway.cloudFolderSync.updateConfig(body || {}) })
    } catch (e) {
      return fail(400, 'cloud_sync_config_failed', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/cloud-sync/push') {
    if (!localGateway?.cloudFolderSync) return fail(503, 'cloud_sync_unavailable', '云目录同步模块不可用')
    try {
      return ok(await localGateway.cloudFolderSync.push({ passphrase: body?.passphrase || '', mode: body?.mode || '' }))
    } catch (e) {
      return fail(400, 'cloud_sync_push_failed', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/cloud-sync/pull') {
    if (!localGateway?.cloudFolderSync) return fail(503, 'cloud_sync_unavailable', '云目录同步模块不可用')
    try {
      return ok(await localGateway.cloudFolderSync.pull({ passphrase: body?.passphrase || '', dryRun: body?.dryRun === true }))
    } catch (e) {
      return fail(400, 'cloud_sync_pull_failed', e?.message || String(e))
    }
  }

  // ---- Prometheus 指标摘要 ----
  if (method === 'GET' && p === '/gateway/metrics/summary') {
    return ok(localGateway?.prometheusMetrics?.getSummary?.() || { ok: true, totalRequests: 0, totalFailures: 0, tokens: {} })
  }

  // ---- 设置中心统一术语浮窗词库 ----
  if (method === 'GET' && p === '/ui/glossary') {
    return ok({ ok: true, items: getUiGlossary(Boolean(en)) })
  }

  return undefined
}
