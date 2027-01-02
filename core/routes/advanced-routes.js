// core/routes/advanced-routes.js — 进阶能力与新生态子路由模块
// 包含：/events/poll、/gateway/budget*、/gateway/kv-inspector*、/gateway/subtask-cache*、
//       /account-pool/*、/ecosystem/*、/arena/*、/web-cdp/*
import { loadGatewaySnapshot, ensureGatewayKey, invalidateGatewaySnapshotCache } from '../local-gateway.js'
import { normalizeSmartRouterConfig } from '../smart-router.js'
import { providerHealth } from '../providers/resilience.js'
import { computeParetoRanking, STRATEGY_PROFILES } from '../output-quality.js'
import { creditLines } from '../insights.js'
import { hashGatewayKey, normalizeKeyRecord, cleanRevokedEngineKeys } from '../gateway-keys.js'
import { readEngine } from '../engine-config.js'
import { parseYaml } from '../yaml-lite.js'
import { getEcosystemStatus, syncEcosystemTool, unsyncEcosystemTool } from '../ecosystem-sync.js'
import { ARENA_PRESETS, runArenaBenchmark } from '../model-arena.js'
import { listModelAliases, upsertModelAlias, deleteModelAlias } from '../model-aliases.js'
import { probeModelCapabilities, saveModelCapabilities } from '../capability-probe.js'
import {
  readWebCdpProfiles,
  upsertWebCdpProfile,
  deleteWebCdpProfile,
  testWebCdpPort,
  listWebCdpTabs,
  detectWebCdpProfile,
} from '../providers/declarative-cdp.js'

export async function handleAdvancedRoutes (reqInfo, deps) {
  const { method, p, u, body, ok, fail } = reqInfo
  const {
    modelHome,
    dshHome,
    fp,
    localGateway,
    eventBus,
    readJsonSafe,
    syncEngineAndHome,
    syncDshIfEnabled,
    orchestrator,
    readCreditSamples,
    buildLiveCreditEntries,
    getHealthMetrics,
    getDshDiff,
    pluginVersion,
    getRecentFailures,
  } = deps
  const readHealthMetrics = () => (getHealthMetrics ? getHealthMetrics() : (providerHealth.snapshotMetrics?.() || providerHealth.snapshotAll()))

  // ---- 单流 SSE 降级轮询 ----
  if (method === 'GET' && p === '/events/poll') {
    const since = Number(u?.searchParams?.get('since')) || 0
    return ok(eventBus ? eventBus.poll(since) : { seq: 0, events: [] })
  }

  // ---- 预算护栏与异常烧钱自动熔断 ----
  if (method === 'GET' && p === '/gateway/budget') {
    if (!localGateway?.budgetGuard) return fail(503, 'budget_unavailable', '预算护栏模块不可用')
    return ok(await localGateway.budgetGuard.getStatus())
  }
  if (method === 'POST' && p === '/gateway/budget/config') {
    if (!localGateway?.budgetGuard) return fail(503, 'budget_unavailable', '预算护栏模块不可用')
    const cfg = await localGateway.budgetGuard.updateConfig(body || {})
    return ok({ ok: true, config: cfg })
  }
  if (method === 'POST' && p === '/gateway/budget/reset') {
    if (!localGateway?.budgetGuard) return fail(503, 'budget_unavailable', '预算护栏模块不可用')
    return ok(localGateway.budgetGuard.resetCounters())
  }

  // ---- KV 缓存打穿定位器 ----
  if (method === 'GET' && p === '/gateway/kv-inspector') {
    const limit = Math.max(1, Math.min(40, Number(u?.searchParams?.get('limit')) || 30))
    return ok(localGateway?.kvCacheInspector?.list?.({ limit }) || { ok: true, trackedSessions: 0, items: [] })
  }
  if (method === 'POST' && p === '/gateway/kv-inspector/clear') {
    return ok(localGateway?.kvCacheInspector?.clear?.() || { ok: true, cleared: true })
  }

  // ---- 确定性子任务本地 TTL 缓存 ----
  if (method === 'GET' && p === '/gateway/subtask-cache') {
    return ok(localGateway?.subTaskCache?.status?.() || { ok: true, enabled: false, entries: 0, hits: 0, misses: 0 })
  }
  if (method === 'POST' && p === '/gateway/subtask-cache/config') {
    const enabled = body?.enabled === true
    const hasSem = body?.semanticEnabled !== undefined
    const semanticEnabled = hasSem ? (body.semanticEnabled === true) : undefined
    if (localGateway?.subTaskCache) {
      localGateway.subTaskCache.setEnabled(enabled)
      if (hasSem) localGateway.subTaskCache.setSemanticEnabled?.(semanticEnabled)
    }
    await syncEngineAndHome(({ config }) => {
      const cur = normalizeSmartRouterConfig(config.smartRouter)
      config.smartRouter = {
        ...cur,
        subTaskCacheEnabled: enabled,
        ...(hasSem ? { semanticSubTaskCacheEnabled: semanticEnabled } : {}),
      }
    })
    return ok({ ok: true, enabled, ...(hasSem ? { semanticEnabled } : {}) })
  }
  if (method === 'POST' && p === '/gateway/subtask-cache/clear') {
    return ok(localGateway?.subTaskCache?.clear?.() || { ok: true, cleared: true })
  }

  // ---- 多账号临期优先轮询池 ----
  if (method === 'GET' && p === '/account-pool/status') {
    if (!localGateway?.accountPool) return fail(503, 'pool_unavailable', '多账号池模块不可用')
    return ok(await localGateway.accountPool.getStatus())
  }
  if (method === 'POST' && p === '/account-pool/upsert') {
    if (!localGateway?.accountPool) return fail(503, 'pool_unavailable', '多账号池模块不可用')
    try {
      return ok(await localGateway.accountPool.upsertAccount(body?.providerId || body?.provider, body?.account || body || {}))
    } catch (e) {
      return fail(400, 'pool_upsert_failed', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/account-pool/remove') {
    if (!localGateway?.accountPool) return fail(503, 'pool_unavailable', '多账号池模块不可用')
    return ok(await localGateway.accountPool.removeAccount(body?.providerId || body?.provider, body?.id || body?.accountId))
  }
  if (method === 'POST' && p === '/account-pool/cooldown/clear') {
    if (!localGateway?.accountPool) return fail(503, 'pool_unavailable', '多账号池模块不可用')
    return ok(localGateway.accountPool.clearCooldowns(body?.providerId || body?.provider || ''))
  }

  // ---- 全生态外部 CLI / IDE 一键共享网关 ----
  if (method === 'GET' && p === '/ecosystem/status') {
    const gwSt = localGateway?.status?.() || {}
    const port = Number(gwSt.port) || 9934
    const key = await ensureGatewayKey(modelHome, { applyEnv: false }).catch(() => '')
    return ok(await getEcosystemStatus({ modelHome, port, gatewayKey: key }))
  }
  if (method === 'POST' && p === '/ecosystem/sync') {
    const gwSt = localGateway?.status?.() || {}
    const port = Number(gwSt.port) || 9934
    const key = await ensureGatewayKey(modelHome, { applyEnv: false }).catch(() => '')
    const model = String(body?.model || 'smart/coding').trim() || 'smart/coding'
    const tool = String(body?.tool || '').trim().toLowerCase()
    try {
      let autoEnabledSmartRouter = false
      if (model.startsWith('smart/') || tool === 'roo-code' || tool === 'opencode') {
        const curDoc = (await readJsonSafe(fp('config.json'), {})) || {}
        if (curDoc?.smartRouter?.enabled !== true) {
          const merged = normalizeSmartRouterConfig({ ...(curDoc.smartRouter || {}), enabled: true })
          await syncEngineAndHome(({ config }) => { config.smartRouter = merged })
          autoEnabledSmartRouter = true
        }
      }
      const res = await syncEcosystemTool({ tool, modelHome, port, gatewayKey: key, model })
      return ok({ ...res, ...(autoEnabledSmartRouter ? { autoEnabledSmartRouter: true } : {}) })
    } catch (e) {
      return fail(400, 'ecosystem_sync_failed', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/ecosystem/unsync') {
    try {
      return ok(await unsyncEcosystemTool({ tool: body?.tool, modelHome }))
    } catch (e) {
      return fail(400, 'ecosystem_unsync_failed', e?.message || String(e))
    }
  }

  // ---- 本机模型赛马场 / 基准对比台 ----
  if (method === 'GET' && p === '/arena/presets') {
    return ok({ ok: true, presets: ARENA_PRESETS })
  }
  if (method === 'POST' && p === '/arena/run') {
    const gwSt = localGateway?.status?.() || {}
    if (!gwSt.running) {
      return fail(503, 'gateway_not_running', '请先启动本机回环网关再运行模型对比测试')
    }
    const key = await ensureGatewayKey(modelHome, { applyEnv: false }).catch(() => '')
    const snap = loadGatewaySnapshot(modelHome, dshHome, localGateway?.accounts, { bypassCache: false })
    try {
      const out = await runArenaBenchmark({
        models: body?.models,
        prompt: body?.prompt,
        presetId: body?.presetId,
        maxTokens: body?.maxTokens,
        temperature: body?.temperature,
        gatewayPort: gwSt.port,
        gatewayKey: key,
        entries: snap.entries,
        timeoutMs: body?.timeoutMs,
      })
      return ok(out)
    } catch (e) {
      return fail(400, 'arena_failed', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/arena/apply') {
    const model = String(body?.model || '').trim()
    const target = String(body?.target || 'smart-coding').trim()
    if (!model) return fail(400, 'missing_model', '请指定要应用的胜出模型')
    if (target === 'smart-coding') {
      const curDoc = (await readJsonSafe(fp('config.json'), {})) || {}
      const cfg = normalizeSmartRouterConfig(curDoc.smartRouter)
      const groups = cfg.groups.map((g) => {
        if (g.id !== 'coding') return g
        const rest = (g.candidates || []).filter((c) => c !== model)
        return { ...g, candidates: [model, ...rest].slice(0, 12) }
      })
      await syncEngineAndHome(({ config }) => { config.smartRouter = { ...cfg, groups } })
      return ok({ ok: true, target, model })
    }
    if ((target === 'orchestrator-planner' || target === 'orchestrator-executor') && orchestrator?.updateConfig) {
      await orchestrator.ensureLoaded?.()
      const curOrch = await orchestrator.getConfig?.()
      const activeId = curOrch?.activePresetId || curOrch?.presets?.[0]?.id
      const activePreset = curOrch?.presets?.find((x) => x.id === activeId) || curOrch?.presets?.[0] || {}
      const slotKey = target === 'orchestrator-planner' ? 'planner' : 'executor'
      const prevSlot = activePreset[slotKey] && typeof activePreset[slotKey] === 'object' ? activePreset[slotKey] : {}
      const slash = model.indexOf('/')
      const prov = slash > 0 ? model.slice(0, slash) : (prevSlot.provider || 'dsh-model-providers')
      await orchestrator.updateConfig({
        preset: { id: activeId, [slotKey]: { ...prevSlot, provider: prov, model } },
      })
      return ok({ ok: true, target, model })
    }
    return fail(400, 'invalid_target', '不支持的应用目标')
  }

  // ---- 声明式通用网页 CDP Profile 管理 ----
  if (method === 'GET' && p === '/web-cdp/profiles') {
    const profiles = await readWebCdpProfiles(modelHome)
    return ok({ ok: true, profiles })
  }
  if (method === 'POST' && p === '/web-cdp/profiles/upsert') {
    try {
      const res = await upsertWebCdpProfile(modelHome, body?.profile || body || {})
      if (syncDshIfEnabled) await syncDshIfEnabled({ forceRefresh: false }).catch(() => {})
      return ok(res)
    } catch (e) {
      return fail(400, 'profile_invalid', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/web-cdp/profiles/delete') {
    const res = await deleteWebCdpProfile(modelHome, body?.id)
    if (syncDshIfEnabled) await syncDshIfEnabled({ forceRefresh: false }).catch(() => {})
    return ok(res)
  }
  if (method === 'POST' && p === '/web-cdp/profiles/test') {
    return ok(await testWebCdpPort(body?.port))
  }
  if (method === 'POST' && p === '/web-cdp/profiles/tabs') {
    return ok(await listWebCdpTabs(body?.port))
  }
  if (method === 'POST' && p === '/web-cdp/profiles/detect') {
    const res = await detectWebCdpProfile({ port: body?.port, targetId: body?.targetId, targetOrigin: body?.targetOrigin })
    return res.ok ? ok(res) : fail(res.code === 'verify_required' ? 503 : 400, res.code || 'detect_failed', res.error || '自动识别失败')
  }

  // ---- 出站隐私脱敏护栏 ----
  if (method === 'GET' && p === '/gateway/privacy') {
    if (!localGateway?.secretRedactor) return fail(503, 'privacy_unavailable', '隐私脱敏模块不可用')
    return ok(await localGateway.secretRedactor.getStatus())
  }
  if (method === 'POST' && p === '/gateway/privacy/config') {
    if (!localGateway?.secretRedactor) return fail(503, 'privacy_unavailable', '隐私脱敏模块不可用')
    const cfg = await localGateway.secretRedactor.updateConfig(body || {})
    return ok({ ok: true, config: cfg })
  }
  if (method === 'POST' && p === '/gateway/privacy/reset') {
    return ok(localGateway?.secretRedactor?.resetStats?.() || { ok: true })
  }

  // ---- 模型倍率 / 上下架变更雷达 ----
  if (method === 'GET' && p === '/catalog-radar/status') {
    if (!localGateway?.catalogRadar) return fail(503, 'radar_unavailable', '变更雷达模块不可用')
    return ok(await localGateway.catalogRadar.getStatus())
  }
  if (method === 'POST' && p === '/catalog-radar/scan') {
    if (!localGateway?.catalogRadar) return fail(503, 'radar_unavailable', '变更雷达模块不可用')
    const snap = loadGatewaySnapshot(modelHome, dshHome, localGateway?.accounts, { bypassCache: false })
    return ok(await localGateway.catalogRadar.scan(snap.entries, { acceptBaseline: body?.acceptBaseline !== false }))
  }
  if (method === 'POST' && p === '/catalog-radar/clear') {
    return ok(await localGateway?.catalogRadar?.clearAlerts?.() || { ok: true })
  }

  // ---- 帕累托策略档位一键选型（省钱 / 均衡 / 质量） ----
  if (method === 'GET' && p === '/strategy/status') {
    const curDoc = (await readJsonSafe(fp('config.json'), {})) || {}
    const cfg = normalizeSmartRouterConfig(curDoc.smartRouter)
    const snap = loadGatewaySnapshot(modelHome, dshHome, localGateway?.accounts, { bypassCache: false })
    const ranking = computeParetoRanking({
      entries: snap.entries,
      healthSnapshot: readHealthMetrics(),
      strategy: cfg.strategyProfile || 'balanced',
    })
    return ok({ ok: true, profiles: Object.values(STRATEGY_PROFILES), current: cfg.strategyProfile || 'balanced', qualityGuardEnabled: cfg.qualityGuardEnabled === true, ranking })
  }
  if (method === 'POST' && p === '/strategy/apply') {
    const strategy = ['saver', 'balanced', 'quality'].includes(String(body?.strategy || '')) ? String(body.strategy) : 'balanced'
    const snap = loadGatewaySnapshot(modelHome, dshHome, localGateway?.accounts, { bypassCache: false })
    const ranking = computeParetoRanking({ entries: snap.entries, healthSnapshot: readHealthMetrics(), strategy })
    const curDoc = (await readJsonSafe(fp('config.json'), {})) || {}
    const cfg = normalizeSmartRouterConfig(curDoc.smartRouter)
    const nextGroups = cfg.groups.map((g) => {
      const rec = ranking.recommendedGroups[g.id]
      return Array.isArray(rec) && rec.length ? { ...g, candidates: rec } : g
    })
    await syncEngineAndHome(({ config }) => {
      config.smartRouter = {
        ...cfg,
        strategyProfile: strategy,
        freeFallbackOnSafe: strategy === 'saver' ? true : (strategy === 'quality' ? false : cfg.freeFallbackOnSafe),
        preferExpiringCredits: strategy !== 'quality',
        groups: nextGroups,
      }
    })
    localGateway?.smartRouter?.clearSticky?.()
    return ok({ ok: true, strategy, ranking })
  }

  // ---- 声明式规则中间件钩子 ----
  if (method === 'GET' && p === '/hooks/rules') {
    if (!localGateway?.hookEngine) return fail(503, 'hooks_unavailable', '规则钩子模块不可用')
    return ok(await localGateway.hookEngine.listRules())
  }
  if (method === 'POST' && p === '/hooks/upsert') {
    if (!localGateway?.hookEngine) return fail(503, 'hooks_unavailable', '规则钩子模块不可用')
    return ok(await localGateway.hookEngine.upsertRule(body?.rule || body || {}))
  }
  if (method === 'POST' && p === '/hooks/delete') {
    if (!localGateway?.hookEngine) return fail(503, 'hooks_unavailable', '规则钩子模块不可用')
    return ok(await localGateway.hookEngine.deleteRule(body?.id))
  }

  // ---- 项目 / 来源成本归因账单 ----
  if (method === 'GET' && p === '/attribution/report') {
    if (!localGateway?.costAttribution) return fail(503, 'attr_unavailable', '成本归因模块不可用')
    return ok(await localGateway.costAttribution.getReport())
  }
  if (method === 'POST' && p === '/attribution/clear') {
    return ok(await localGateway?.costAttribution?.clear?.() || { ok: true })
  }

  // ---- 临时内存请求回放与 Prompt Diff 沙盒 ----
  if (method === 'GET' && p === '/replay/status') {
    return ok(localGateway?.replaySandbox?.list?.() || { ok: true, enabled: false, capacity: 5, items: [] })
  }
  if (method === 'POST' && p === '/replay/config') {
    if (!localGateway?.replaySandbox) return fail(503, 'replay_unavailable', '回放沙盒不可用')
    return ok(localGateway.replaySandbox.setEnabled(body?.enabled === true))
  }
  if (method === 'POST' && p === '/replay/run') {
    if (!localGateway?.replaySandbox) return fail(503, 'replay_unavailable', '回放沙盒不可用')
    const gwSt = localGateway?.status?.() || {}
    if (!gwSt.running) return fail(503, 'gateway_not_running', '请先启动本机回环网关再执行回放')
    const key = await ensureGatewayKey(modelHome, { applyEnv: false }).catch(() => '')
    try {
      return ok(await localGateway.replaySandbox.replay({
        id: body?.id,
        models: body?.models,
        systemOverride: body?.systemOverride,
        temperatureOverride: body?.temperatureOverride,
        maxTokensOverride: body?.maxTokensOverride,
        gatewayPort: gwSt.port,
        gatewayKey: key,
      }))
    } catch (e) {
      return fail(400, 'replay_failed', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/replay/clear') {
    return ok(localGateway?.replaySandbox?.clear?.() || { ok: true })
  }

  // ---- 系统原生低打扰通知（Windows Toast） ----
  if (method === 'GET' && p === '/notifications/status') {
    if (!localGateway?.nativeNotifier) return fail(503, 'notify_unavailable', '通知模块不可用')
    return ok(await localGateway.nativeNotifier.getStatus())
  }
  if (method === 'POST' && p === '/notifications/config') {
    if (!localGateway?.nativeNotifier) return fail(503, 'notify_unavailable', '通知模块不可用')
    const cfg = await localGateway.nativeNotifier.updateConfig(body || {})
    return ok({ ok: true, config: cfg })
  }
  if (method === 'POST' && p === '/notifications/test') {
    if (!localGateway?.nativeNotifier) return fail(503, 'notify_unavailable', '通知模块不可用')
    return ok(await localGateway.nativeNotifier.notify({
      kind: 'general',
      title: 'DSH Model Providers 测试通知',
      body: '低打扰原生通知通道已就绪。',
      force: true,
    }))
  }

  // ---- 受控局域网共享网关 ----
  if (method === 'GET' && p === '/lan-gateway/status') {
    if (!localGateway?.lanGateway) return fail(503, 'lan_unavailable', '局域网网关不可用')
    return ok(await localGateway.lanGateway.getStatus())
  }
  if (method === 'POST' && p === '/lan-gateway/config') {
    if (!localGateway?.lanGateway) return fail(503, 'lan_unavailable', '局域网网关不可用')
    return ok(await localGateway.lanGateway.updateConfig(body || {}))
  }
  if (method === 'POST' && p === '/lan-gateway/token/create') {
    if (!localGateway?.lanGateway) return fail(503, 'lan_unavailable', '局域网网关不可用')
    return ok(await localGateway.lanGateway.createToken(body || {}))
  }
  if (method === 'POST' && p === '/lan-gateway/token/revoke') {
    if (!localGateway?.lanGateway) return fail(503, 'lan_unavailable', '局域网网关不可用')
    return ok(await localGateway.lanGateway.revokeToken(body?.id))
  }

  // ---- 临期额度闲时批处理排空器 ----
  if (method === 'GET' && p === '/quota-drainer/status') {
    if (!localGateway?.quotaDrainer) return fail(503, 'drainer_unavailable', '额度排空器不可用')
    return ok(await localGateway.quotaDrainer.getStatus())
  }
  if (method === 'POST' && p === '/quota-drainer/config') {
    if (!localGateway?.quotaDrainer) return fail(503, 'drainer_unavailable', '额度排空器不可用')
    return ok(await localGateway.quotaDrainer.updateConfig(body || {}))
  }
  if (method === 'POST' && p === '/quota-drainer/enqueue') {
    if (!localGateway?.quotaDrainer) return fail(503, 'drainer_unavailable', '额度排空器不可用')
    try {
      return ok(await localGateway.quotaDrainer.enqueueJob(body || {}))
    } catch (e) {
      return fail(400, 'enqueue_failed', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/quota-drainer/remove') {
    return ok(await localGateway.quotaDrainer.removeJob(body?.id))
  }
  if (method === 'POST' && p === '/quota-drainer/run') {
    if (!localGateway?.quotaDrainer) return fail(503, 'drainer_unavailable', '额度排空器不可用')
    const force = body?.force === true
    let urgentLines
    if (!force) {
      const drStatus = await localGateway.quotaDrainer.getStatus?.()
      if (drStatus && drStatus.enabled === false) {
        return ok({ ok: false, ran: false, reason: 'disabled' })
      }
      const pendingJob = Array.isArray(drStatus?.jobs)
        ? [...drStatus.jobs].reverse().find((j) => j && j.status === 'pending')
        : null
      if (!pendingJob) {
        return ok({ ok: true, ran: false, reason: 'queue_empty' })
      }
      const minUrgency = Number(drStatus?.minUrgencyScore) || 25
      const st = readCreditSamples ? await readCreditSamples() : { samples: {} }
      const wasteSnap = await readJsonSafe(fp('credit-waste-snapshot.json'), { entries: {} })
      const cOut = buildLiveCreditEntries ? creditLines({ dshHome, samples: st.samples, liveEntries: buildLiveCreditEntries(wasteSnap) }) : { lines: [] }
      urgentLines = cOut.lines.filter((l) =>
        (Number(l?.urgencyScore) || 0) >= minUrgency &&
        (!pendingJob.targetProvider || l.id === pendingJob.targetProvider || l.sourceId === pendingJob.targetProvider)
      )
      if (!urgentLines.length) {
        return ok({ ok: true, ran: false, reason: 'no_urgent_credits' })
      }
    }
    return ok(await localGateway.quotaDrainer.runNext(force ? { force: true } : { force: false, urgentLines }))
  }

  // ---- 纯本地零计费健康体检 ----
  async function runHealthCheck () {
    const checks = []
    const addCheck = (id, label, status, message, extra = {}) => {
      checks.push({ id, label, status, message, ...extra })
    }
    // 1) Local gateway running status & port
    const gwSt = localGateway?.status?.() || null
    if (gwSt?.running) {
      addCheck('gateway', '本机回环网关', 'ok', `运行中（端口 ${gwSt.port || 9934}）`, { running: true, port: gwSt.port || 9934 })
    } else if (gwSt?.external) {
      addCheck('gateway', '本机回环网关', 'warn', `检测到外部网关（端口 ${gwSt.port || 9934}）`, { running: false, external: true, port: gwSt.port || 9934 })
    } else {
      addCheck('gateway', '本机回环网关', 'fail', '未运行，部分聚合与账号对话不可用', { running: false, port: gwSt?.port || 0 })
    }
    // 2) Primary key consistency (secrets.json.gatewayKey vs process.env.DSH_MODEL_API_KEY)
    const [secDoc, keysDoc, wasteSnap, creditSamples] = await Promise.all([
      readJsonSafe(fp('secrets.json'), {}),
      readJsonSafe(fp('keys.json'), { keys: [] }),
      readJsonSafe(fp('credit-waste-snapshot.json'), { entries: {} }),
      readCreditSamples ? readCreditSamples().catch(() => ({ samples: {} })) : Promise.resolve({ samples: {} }),
    ])
    const diskKey = String(secDoc?.gatewayKey || '').trim()
    const envKey = String(process.env.DSH_MODEL_API_KEY || '').trim()
    if (!diskKey && !envKey) {
      addCheck('primary_key', '主网关密钥一致性', 'warn', '尚未生成主网关密钥')
    } else if (diskKey && envKey && diskKey !== envKey) {
      addCheck('primary_key', '主网关密钥一致性', 'warn', 'secrets.json 与 DSH_MODEL_API_KEY 不一致，建议轮换或重启同步')
    } else {
      addCheck('primary_key', '主网关密钥一致性', 'ok', '主网关密钥一致')
    }
    // 3) Revoked managed keys leaked into engine.yaml
    const revokedRecs = (Array.isArray(keysDoc?.keys) ? keysDoc.keys : []).map(normalizeKeyRecord).filter((r) => r && r.revokedAt)
    const engineText = await readEngine(fp('engine.yaml')).catch(() => '')
    const leaked = []
    if (engineText && revokedRecs.length) {
      let accessKeys = []
      try {
        const parsed = parseYaml(engineText)
        if (Array.isArray(parsed?.access?.['api-keys'])) accessKeys = parsed.access['api-keys'].map((x) => String(x || '').trim()).filter(Boolean)
      } catch { /* ignore */ }
      for (const k of accessKeys) {
        const h = hashGatewayKey(k)
        const hit = revokedRecs.find((r) => (r.key && r.key === k) || (r.keyHash && r.keyHash === h))
        if (hit && !leaked.includes(hit.id || hit.name)) leaked.push(hit.id || hit.name)
      }
      for (const r of revokedRecs) {
        if (r.key && engineText.includes(r.key) && !leaked.includes(r.id || r.name)) leaked.push(r.id || r.name)
      }
    }
    if (leaked.length) {
      addCheck('revoked_keys_in_engine', '已吊销密钥残留检查', 'fail', `engine.yaml 残留 ${leaked.length} 个已吊销密钥`, { count: leaked.length, ids: leaked })
    } else {
      addCheck('revoked_keys_in_engine', '已吊销密钥残留检查', 'ok', '无已吊销密钥残留', { count: 0 })
    }
    // 4) Cooling / half-open providers
    const hm = readHealthMetrics() || {}
    const troubled = []
    for (const [pid, rec] of Object.entries(hm)) {
      if (!rec || typeof rec !== 'object') continue
      const isCooling = Number(rec.cooldownSec) > 0
      const isHalfOpen = Boolean(rec.halfOpenPending || rec.halfOpenInFlight)
      if (isCooling || isHalfOpen || (rec.status && rec.status !== 'ok')) {
        troubled.push({ id: pid, status: rec.status || (isHalfOpen ? 'half_open' : 'cooling'), cooldownSec: Number(rec.cooldownSec) || 0, halfOpen: isHalfOpen })
      }
    }
    if (troubled.length) {
      addCheck('provider_health', '服务商健康状态', 'warn', `${troubled.length} 个服务商冷却或半开中：${troubled.map((t) => t.id).slice(0, 5).join(', ')}`, { count: troubled.length, providers: troubled })
    } else {
      addCheck('provider_health', '服务商健康状态', 'ok', '所有追踪中的服务商状态正常', { count: 0 })
    }
    // 5) Expiring credits within 72h
    const cOut = buildLiveCreditEntries ? creditLines({ dshHome, samples: creditSamples?.samples || {}, liveEntries: buildLiveCreditEntries(wasteSnap) }) : { lines: [] }
    const nowMs = Date.now()
    const expiring = (cOut.lines || []).filter((l) => {
      if (!l) return false
      const rem = Number(l.remaining ?? l.balance ?? l.left ?? l.amount)
      if (Number.isFinite(rem) && rem <= 0) return false
      if (l.hoursLeft != null && Number.isFinite(Number(l.hoursLeft)) && Number(l.hoursLeft) >= 0 && Number(l.hoursLeft) <= 72) return true
      if (l.daysLeft != null && Number.isFinite(Number(l.daysLeft)) && Number(l.daysLeft) >= 0 && Number(l.daysLeft) <= 3) return true
      const rawExp = l.expiry || l.expiresAt
      const expMs = rawExp ? Date.parse(String(rawExp)) : 0
      return Number.isFinite(expMs) && expMs > nowMs && (expMs - nowMs) <= 72 * 3600 * 1000
    })
    if (expiring.length) {
      addCheck('expiring_credits', '72 小时内到期积分', 'warn', `${expiring.length} 条线路将在 72h 内到期`, { count: expiring.length, ids: expiring.map((l) => l.id || l.sourceId).filter(Boolean) })
    } else {
      addCheck('expiring_credits', '72 小时内到期积分', 'ok', '暂无 72h 内到期积分', { count: 0 })
    }
    // 6) DSH cordis.patch.yml sync status
    if (typeof getDshDiff === 'function') {
      const diff = await getDshDiff().catch(() => null)
      if (!diff || !diff.ok) {
        addCheck('dsh_sync', 'DSH 配置同步状态', 'warn', diff?.message || '无法读取 DSH cordis.patch.yml 差异')
      } else if (diff.empty) {
        addCheck('dsh_sync', 'DSH 配置同步状态', 'ok', '暂无待同步服务商')
      } else if ((Array.isArray(diff.missing) && diff.missing.length > 0) || diff.needsReconcile || Number(diff.missingModels) > 0) {
        addCheck('dsh_sync', 'DSH 配置同步状态', 'warn', 'DSH cordis.patch.yml 存在待同步变更', { missing: Array.isArray(diff.missing) ? diff.missing.length : 0, missingModels: Number(diff.missingModels) || 0, needsReconcile: !!diff.needsReconcile })
      } else {
        addCheck('dsh_sync', 'DSH 配置同步状态', 'ok', 'DSH cordis.patch.yml 已与本地同步')
      }
    }
    const penalty = checks.reduce((sum, c) => sum + (c.status === 'fail' ? 20 : (c.status === 'warn' ? 10 : 0)), 0)
    const score = Math.max(0, Math.min(100, 100 - penalty))
    return { ok: true, score, checks }
  }

  if (method === 'GET' && p === '/diagnostics/health-check') {
    return ok(await runHealthCheck())
  }
  if (method === 'POST' && p === '/diagnostics/health-check/clean-revoked') {
    const r = await cleanRevokedEngineKeys(modelHome)
    invalidateGatewaySnapshotCache()
    return ok({ ok: true, removed: r.removed })
  }
  if (method === 'GET' && p === '/diagnostics/bundle') {
    const [healthCheck, curDoc, rawFailures] = await Promise.all([
      runHealthCheck(),
      readJsonSafe(fp('config.json'), {}),
      typeof getRecentFailures === 'function' ? Promise.resolve().then(() => getRecentFailures()).catch(() => []) : Promise.resolve([]),
    ])
    const sr = normalizeSmartRouterConfig(curDoc?.smartRouter)
    const smartRouterSummary = {
      enabled: sr.enabled === true,
      strategyProfile: sr.strategyProfile || 'balanced',
      stickyEnabled: sr.stickyEnabled !== false,
      preferExpiringCredits: sr.preferExpiringCredits !== false,
      freeFallbackOnSafe: sr.freeFallbackOnSafe !== false,
      subTaskCacheEnabled: sr.subTaskCacheEnabled === true,
      groups: sr.groups.map((g) => ({ id: g.id, count: Array.isArray(g.candidates) ? g.candidates.length : 0 })),
    }
    const recentFailures = (Array.isArray(rawFailures) ? rawFailures : []).slice(-10).map((r) => ({
      t: Number(r?.t) || 0,
      p: String(r?.p || '').slice(0, 64),
      m: String(r?.m || '').slice(0, 128),
      l: Number(r?.l) || 0,
      k: String(r?.k || '').replace(/^(?:sk-|dmp-|dmpk_).*/i, '<redacted>').slice(0, 48),
    }))
    return ok({
      ok: true,
      generatedAt: new Date().toISOString(),
      pluginVersion: pluginVersion || '',
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
      healthCheck,
      gateway: localGateway?.status?.() || null,
      providerMetrics: readHealthMetrics() || {},
      smartRouterSummary,
      recentFailures,
    })
  }

  // ---- 模型别名与能力探测 ----
  if (method === 'GET' && p === '/aliases') {
    return ok(await listModelAliases(modelHome))
  }
  if (method === 'POST' && p === '/aliases/upsert') {
    try {
      const payload = body?.alias && typeof body.alias === 'object' ? body.alias : (body || {})
      const r = await upsertModelAlias(modelHome, payload)
      if (r && r.ok === false) return fail(400, 'alias_invalid', r.error || r.message || '别名参数无效')
      invalidateGatewaySnapshotCache()
      return ok(r)
    } catch (e) {
      return fail(400, 'alias_invalid', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/aliases/delete') {
    try {
      const r = await deleteModelAlias(modelHome, body?.id || body?.alias)
      invalidateGatewaySnapshotCache()
      return ok(r)
    } catch (e) {
      return fail(400, 'alias_delete_failed', e?.message || String(e))
    }
  }
  if (method === 'POST' && p === '/models/probe-capabilities') {
    const model = String(body?.model || '').trim()
    if (!model) return fail(400, 'missing_model', '请指定要探测能力的模型')
    const gwSt = localGateway?.status?.() || {}
    if (!gwSt.running) return fail(503, 'gateway_not_running', '请先启动本机回环网关再执行能力探测')
    const port = Number(gwSt.port) || 9934
    const gatewayKey = await ensureGatewayKey(modelHome, { applyEnv: false }).catch(() => '')
    try {
      const res = await probeModelCapabilities({
        gatewayBaseUrl: `http://127.0.0.1:${port}/v1`,
        gatewayKey,
        model,
        includeVision: body?.includeVision === true,
      })
      if (res?.capabilities) {
        await saveModelCapabilities(modelHome, model, res.capabilities)
        invalidateGatewaySnapshotCache()
      }
      return ok(res)
    } catch (e) {
      return fail(500, 'probe_failed', e?.message || String(e))
    }
  }

  return undefined
}
