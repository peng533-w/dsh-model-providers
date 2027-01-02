// core/routes/doubao-cdp-routes.js —— 豆包工作 CDP 桥管理子路由
// 包含：/providers/doubao-cdp/{status,open,models/refresh,model,config}
import { readFile } from 'node:fs/promises'
import { doubaoCdpStatus, openDoubaoCdp, listDoubaoSpeeds, selectDoubaoSpeed } from '../providers/doubao-cdp.js'

export async function handleDoubaoCdpRoutes (reqInfo, deps) {
  const { method, p, body, lang, ok, fail } = reqInfo
  const { modelHome, fp, readJsonSafe, syncEngineAndHome, refreshDirectProviders, handle, resetProviderRefresh } = deps
  const isDbRoute = p.startsWith('/providers/doubao-cdp/')
  if (!isDbRoute) return null

  const readConfiguredPort = async (cfgDoc) => {
    const cfg = cfgDoc || (await readJsonSafe(fp('config.json'), {})) || {}
    const n = Number(cfg.doubaoCdpPort || process.env.DOUBAO_CDP_PORT || 0)
    return (Number.isInteger(n) && n >= 1024 && n <= 65535) ? n : undefined
  }

  const buildStatusPayload = async () => {
    const cfg = (await readJsonSafe(fp('config.json'), {})) || {}
    const configuredPort = await readConfiguredPort(cfg)
    let st = { port: configuredPort || 9333, running: false, models: [], current: '' }
    try { st = await doubaoCdpStatus({ modelHome, ...(configuredPort ? { port: configuredPort } : {}) }) } catch (e) { st.error = String(e?.message || e) }
    let served = false
    try {
      const doc = JSON.parse(await readFile(fp('channel-providers.json'), 'utf8'))
      const list = Array.isArray(doc) ? doc : (Array.isArray(doc?.entries) ? doc.entries : [])
      served = list.some((e) => String(e.name) === 'doubao-cdp')
    } catch { served = false }
    const rawSel = cfg.dshModels && Array.isArray(cfg.dshModels['doubao-cdp'])
      ? cfg.dshModels['doubao-cdp'].map((x) => String(x).startsWith('doubao-cdp/') ? String(x).slice('doubao-cdp/'.length) : String(x))
      : null
    const selSet = new Set(rawSel || [])
    const knownNames = new Set(['doubao-work'])
    const listItems = (st.models || []).map((m) => {
      knownNames.add(m.name)
      return { ...m, selectedForDsh: rawSel ? selSet.has(m.name) : true }
    })
    const followItem = { name: 'doubao-work', badge: '跟随界面', rate: '', selectedForDsh: rawSel ? selSet.has('doubao-work') : true }
    const extraSel = rawSel ? rawSel.filter((n) => !knownNames.has(n)).map((n) => ({ name: n, badge: '已选未列出', rate: '', selectedForDsh: true })) : []
    return {
      ...st,
      served,
      enabled: cfg.doubaoCdpEnabled !== false,
      headless: cfg.doubaoCdpHeadless === true,
      emulateTools: cfg.doubaoCdpEmulateTools !== false,
      dshModels: rawSel,
      models: [followItem, ...listItems, ...extraSel],
    }
  }

  if (method === 'GET' && p === '/providers/doubao-cdp/status') {
    return ok(await buildStatusPayload())
  }
  if (method === 'POST' && p === '/providers/doubao-cdp/open') {
    const curCfg = (await readJsonSafe(fp('config.json'), {})) || {}
    const configuredPort = await readConfiguredPort(curCfg)
    const wantHeadless = typeof body?.headless === 'boolean' ? body.headless : curCfg.doubaoCdpHeadless === true
    const relaunch = body?.relaunch === true
    let r = null
    try { r = await openDoubaoCdp({ ...(configuredPort ? { port: configuredPort } : {}), headless: wantHeadless, relaunch }) } catch (e) { r = { ok: false, reason: String(e?.message || e) } }
    if (r?.ok) {
      await syncEngineAndHome(({ config }) => {
        config.doubaoCdpEnabled = true
        if (typeof body?.headless === 'boolean') config.doubaoCdpHeadless = body.headless
      }).catch(() => {})
      await refreshDirectProviders({ force: true }).catch(() => {})
      if ((await readJsonSafe(fp('config.json'), {}))?.autoSyncDsh === true) await handle('POST', '/dsh/sync', {}, lang).catch(() => {})
      return ok({
        ok: true,
        already: !!r.already,
        launched: !!r.launched,
        headless: !!r.headless,
        port: r.port,
        url: r.url || '',
        message: r.already
          ? (r.headless ? '豆包 CDP 无头浏览器已在运行，可直接使用。' : '豆包 CDP 浏览器已在运行，可直接使用。')
          : (r.headless
            ? '已切换为静默无头模式（--headless=new）在后台运行豆包工作 CDP。'
            : '已拉起豆包专用浏览器并开启通道。首次使用请在弹出的浏览器窗口登录豆包并切到「工作」标签。'),
      })
    }
    const reason = r?.reason || 'unknown'
    const text = reason === 'browser_exe_not_found'
      ? '没找到 Chrome / Edge 浏览器，请先安装 Chrome 或 Edge。'
      : ('启动失败：' + reason + (r?.hint ? '（' + r.hint + '）' : ''))
    return ok({ ok: false, code: reason, port: r?.port || 0, message: text })
  }
  if (method === 'POST' && p === '/providers/doubao-cdp/models/refresh') {
    const configuredPort = await readConfiguredPort()
    const r = await listDoubaoSpeeds({ ...(configuredPort ? { port: configuredPort } : {}), modelHome }).catch((e) => ({ ok: false, reason: String(e?.message || e), models: [] }))
    await refreshDirectProviders({ force: true }).catch(() => {})
    const payload = await buildStatusPayload()
    return ok({
      ...payload,
      refreshOk: !!r.ok,
      reason: r.reason || '',
      message: r.ok
        ? ('已读取到 ' + (r.models?.length || 0) + ' 个档位/模型，当前界面：' + (r.current || '未知'))
        : ('未读取到档位列表（' + (r.reason || '请确认豆包已登录并切到「工作」标签') + '），已使用缓存列表'),
    })
  }
  if (method === 'POST' && p === '/providers/doubao-cdp/model') {
    const model = String(body?.model || '').trim()
    if (!model || model.length >= 120) return fail(400, 'bad_model', '请提供有效的档位或模型名')
    const configuredPort = await readConfiguredPort()
    const r = await selectDoubaoSpeed({ model, ...(configuredPort ? { port: configuredPort } : {}) }).catch((e) => ({ ok: false, reason: String(e?.message || e) }))
    const { ok: bok, ...fields } = r || {}
    return ok({ ...fields, ok: bok === true, message: r?.message || (bok ? ('已切换豆包当前档位/模型为：' + (r.current || model)) : ('切换失败：' + (r?.reason || '未知原因'))) })
  }
  if (method === 'POST' && p === '/providers/doubao-cdp/config') {
    const nextEnabled = typeof body?.enabled === 'boolean' ? body.enabled : undefined
    const nextHeadless = typeof body?.headless === 'boolean' ? body.headless : undefined
    const nextEmulateTools = typeof body?.emulateTools === 'boolean' ? body.emulateTools : undefined
    let nextModels
    if (body?.models === null) nextModels = null
    else if (Array.isArray(body?.models)) {
      nextModels = [...new Set(body.models.map((x) => String(x || '').trim()).filter((x) => x && x.length < 120))]
        .map((x) => x.startsWith('doubao-cdp/') ? x : `doubao-cdp/${x}`)
    } else if (body?.models !== undefined) {
      return fail(400, 'bad_models', 'models 应为字符串数组或 null（恢复默认）')
    }
    resetProviderRefresh?.()
    await syncEngineAndHome(({ config }) => {
      if (nextEnabled !== undefined) config.doubaoCdpEnabled = nextEnabled
      if (nextHeadless !== undefined) config.doubaoCdpHeadless = nextHeadless
      if (nextEmulateTools !== undefined) config.doubaoCdpEmulateTools = nextEmulateTools
      if (!config.dshModels || typeof config.dshModels !== 'object') config.dshModels = {}
      if (nextModels !== undefined) {
        if (nextModels === null) delete config.dshModels['doubao-cdp']
        else config.dshModels['doubao-cdp'] = nextModels
      }
    })
    resetProviderRefresh?.()
    await refreshDirectProviders({ force: true }).catch(() => {})
    const sr = await handle('POST', '/dsh/sync', {}, lang).catch((e) => ({ error: 'sync_exception', message: String(e?.message || e) }))
    const payload = await buildStatusPayload()
    return ok({
      ...payload,
      ok: !sr?.error,
      sync: sr,
      message: sr?.error
        ? ('已保存设置，但同步 DSH 模型清单失败：' + (sr.message || sr.error))
        : '已保存并同步到 DSH 模型选择器（重启 DSH 后模型列表完全生效）。',
    })
  }
  return null
}
