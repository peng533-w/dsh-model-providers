// core/routes/ops-routes.js — 运维与智能路由子路由模块
// 包含：/gateway/traces*、/smart-router/*、/backup/*、/channels/load-batch
import { normalizeSmartRouterConfig, createSmartRouter } from '../smart-router.js'
import { exportConfigBundle, importConfigBundle } from '../config-backup.js'
import { loadGatewaySnapshot, resolveUpstreamModel } from '../local-gateway.js'
import { creditLines } from '../insights.js'
import { PROVIDER_CATALOG } from '../catalog-data.js'
import { queryProviderBalance, apiQuotaTracker } from '../api-quota.js'

const CATALOG_BASE_BY_ID = new Map(PROVIDER_CATALOG.map((m) => [m.id, m.base || '']))

const FALLBACK_ROUTER = createSmartRouter()

export async function handleOpsRoutes (reqInfo, deps) {
  const { method, p, u, body, ok, fail } = reqInfo
  const {
    modelHome,
    dshHome,
    fp,
    localGateway,
    channelBatch,
    readJsonSafe,
    readCreditSamples,
    buildLiveCreditEntries,
    syncEngineAndHome,
    syncDshIfEnabled,
    refreshDirectProviders,
    orchestrator,
    visionBridge,
  } = deps

  // ---- 最近 30 次网关请求实时诊断流水（零隐私纯内存环形队列） ----
  if (method === 'GET' && p === '/gateway/traces') {
    const limit = Math.max(1, Math.min(100, Number(u?.searchParams?.get('limit')) || 30))
    const data = localGateway?.getTraces?.({ limit }) || {
      capacity: 30,
      items: [],
      summary: { total: 0, okCount: 0, failCount: 0, failoverCount: 0, avgTtftMs: 0, totalPromptTokens: 0, totalCachedTokens: 0, cacheHitPct: 0 },
    }
    return ok(data)
  }
  if (method === 'POST' && p === '/gateway/traces/clear') {
    const res = localGateway?.clearTraces?.() || { cleared: true }
    return ok(res)
  }

  // ---- 虚拟兜底模型组（smart/*）+ 临期积分优先联动 ----
  if (method === 'GET' && p === '/smart-router/status') {
    const cfgDoc = (await readJsonSafe(fp('config.json'), {})) || {}
    const config = normalizeSmartRouterConfig(cfgDoc.smartRouter)
    const snap = loadGatewaySnapshot(modelHome, dshHome, localGateway?.accounts, { bypassCache: false })
    const router = localGateway?.smartRouter || FALLBACK_ROUTER
    const st = await readCreditSamples()
    const wasteSnap = await readJsonSafe(fp('credit-waste-snapshot.json'), { entries: {} })
    const cOut = creditLines({ dshHome, samples: st.samples, liveEntries: buildLiveCreditEntries(wasteSnap) })
    const synergy = router.computeSynergyRecommendation({ entries: snap.entries, creditLines: cOut.lines })
    const groupsPreview = config.groups.map((g) => {
      const r = router.resolveCandidates({
        requestedModel: `smart/${g.id}`,
        entries: snap.entries,
        cfg: config,
        creditUrgencyMap: snap.creditUrgencyMap,
        resolveFn: resolveUpstreamModel,
        peek: true,
        readOnly: true,
      })
      return {
        id: g.id,
        label: g.label,
        candidates: g.candidates,
        resolved: r.candidates.slice(0, 6).map((c) => ({
          alias: c.alias,
          provider: c.provider,
          cooling: c.cooling,
          creditUrgencyRouted: c.creditUrgencyRouted,
          isFree: c.isFree,
        })),
      }
    })
    return ok({
      config,
      stickyCount: router.stickyCount(),
      groupsPreview,
      synergy,
    })
  }
  if (method === 'POST' && p === '/smart-router/config') {
    const curDoc = (await readJsonSafe(fp('config.json'), {})) || {}
    const merged = normalizeSmartRouterConfig({
      ...(curDoc.smartRouter && typeof curDoc.smartRouter === 'object' ? curDoc.smartRouter : {}),
      ...(body && typeof body === 'object' ? body : {}),
    })
    await syncEngineAndHome(({ config }) => {
      config.smartRouter = merged
    })
    localGateway?.smartRouter?.clearSticky?.()
    if (curDoc.autoSyncDsh === true) {
      await syncDshIfEnabled?.({ forceRefresh: false }).catch(() => {})
    }
    return ok({ ok: true, config: merged })
  }
  if (method === 'POST' && p === '/smart-router/apply-synergy') {
    const target = body?.target === 'vision' ? 'vision' : 'orchestrator'
    const cfgDoc = (await readJsonSafe(fp('config.json'), {})) || {}
    const snap = loadGatewaySnapshot(modelHome, dshHome, localGateway?.accounts, { bypassCache: false })
    const router = localGateway?.smartRouter || FALLBACK_ROUTER
    const st = await readCreditSamples()
    const wasteSnap = await readJsonSafe(fp('credit-waste-snapshot.json'), { entries: {} })
    const cOut = creditLines({ dshHome, samples: st.samples, liveEntries: buildLiveCreditEntries(wasteSnap) })
    const synergy = router.computeSynergyRecommendation({ entries: snap.entries, creditLines: cOut.lines })
    const chosenModel = typeof body?.model === 'string' && body.model.trim()
      ? body.model.trim()
      : (normalizeSmartRouterConfig(cfgDoc.smartRouter).enabled ? 'smart/coding' : synergy.recommendedModel)
    if (!chosenModel) {
      return fail(400, 'no_recommendation', '当前没有可用的推荐模型可联动')
    }
    if (target === 'vision') {
      if (!visionBridge?.updateConfig) return fail(501, 'vision_unavailable', '视觉桥接模块不可用')
      const updated = await visionBridge.updateConfig({ fallbackModel: chosenModel })
      return ok({ ok: true, target, appliedModel: chosenModel, synergy, updated })
    }
    if (!orchestrator?.updateConfig) return fail(501, 'orchestrator_unavailable', '双模型编排模块不可用')
    await orchestrator.ensureLoaded?.()
    const curOrch = await orchestrator.getConfig?.()
    const activeId = curOrch?.activePresetId || curOrch?.presets?.[0]?.id
    const activePreset = curOrch?.presets?.find((x) => x.id === activeId) || curOrch?.presets?.[0] || {}
    const prevExec = activePreset.executor && typeof activePreset.executor === 'object' ? activePreset.executor : {}
    const slashIdx = chosenModel.indexOf('/')
    const execProvider = slashIdx > 0 ? chosenModel.slice(0, slashIdx) : (prevExec.provider || 'dsh-model-providers')
    const updated = await orchestrator.updateConfig({
      preset: {
        id: activeId,
        executor: {
          ...prevExec,
          provider: execProvider,
          model: chosenModel,
        },
      },
    })
    return ok({ ok: true, target, appliedModel: chosenModel, synergy, updated })
  }

  // ---- 配置导出 / 加密备份与原子恢复 ----
  if (method === 'POST' && p === '/backup/export') {
    const mode = body?.mode === 'encrypted_full' ? 'encrypted_full' : 'settings_only'
    const passphrase = typeof body?.passphrase === 'string' ? body.passphrase : ''
    try {
      const bundle = await exportConfigBundle({ modelHome, mode, passphrase })
      return ok(bundle)
    } catch (e) {
      return fail(400, e?.code || 'backup_export_failed', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/backup/import') {
    const bundle = body?.bundle
    const passphrase = typeof body?.passphrase === 'string' ? body.passphrase : ''
    const dryRun = body?.dryRun === true
    try {
      const result = await importConfigBundle({ modelHome, bundle, passphrase, dryRun })
      if (!dryRun) {
        channelBatch?.invalidate?.()
        await refreshDirectProviders?.({ force: true }).catch(() => {})
      }
      return ok(result)
    } catch (e) {
      return fail(400, e?.code || 'backup_import_failed', e?.message || String(e))
    }
  }

  // ---- API 服务商余额 / 积分 / 剩余免费次数（含被动限流响应头） ----
  if (method === 'GET' && /^\/sources\/[a-z0-9-]{2,40}\/quota$/.test(p)) {
    const sid = p.split('/')[2]
    const force = u?.searchParams?.get('refresh') === '1'
    const [secDoc, cfgDoc] = await Promise.all([
      readJsonSafe(fp('secrets.json'), {}),
      readJsonSafe(fp('config.json'), {}),
    ])
    const ak = secDoc?.apikeys?.[sid]
    const key = typeof ak === 'string' ? ak.trim() : String(ak?.key || '').trim()
    const baseUrl = String(ak?.base || cfgDoc?.bases?.[sid] || CATALOG_BASE_BY_ID.get(sid) || '').trim()
    const res = await queryProviderBalance({ providerId: sid, key, baseUrl, force })
    return ok({ ok: true, provider: sid, ...res, rateLimit: res.rateLimit || apiQuotaTracker.getRateLimit(sid) })
  }

  // ---- 渠道批量状态加载（30s 缓存 + 5m SWR，替代前端 9+ 并发 /channel/load） ----
  if (method === 'POST' && p === '/channels/load-batch') {
    if (!channelBatch) return fail(503, 'batch_unavailable', '批量渠道加载器不可用')
    const out = await channelBatch.loadBatch({
      ids: Array.isArray(body?.ids) ? body.ids : undefined,
      force: body?.force === true,
    })
    return ok(out)
  }

  return undefined
}
