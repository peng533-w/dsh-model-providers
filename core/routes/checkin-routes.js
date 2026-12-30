// core/routes/checkin-routes.js — 从 core/control.js 抽离的 /checkin* 与 /automation* 子路由模块
// 未命中返回 undefined，由主分发器继续处理。

export async function handleCheckinRoutes (reqInfo, deps) {
  const { method, p, body, en, ok, fail } = reqInfo
  const {
    modelHome,
    fp,
    openChannelApp,
    channelForId,
    appForChannel,
    readCheckinDoc,
    localDateYMD,
    isCheckinRunning,
    runLocalCheckin,
    readAutomationDoc,
    inspectEngineAuthFiles,
    validHHMM,
    writeAutomationDoc,
    ENGINE_REFRESH_PROVIDERS,
    runWorkbuddyGrowth,
    runEngineAutoRenew,
    loadHomeData,
    MANUAL_CHECKIN_PRESETS,
    DEFAULT_CHECKIN_PROVIDERS,
    normalizeCheckinProviders,
    withFileLock,
    readJsonSafe,
    writeBatchAtomic,
  } = deps

  if (p === '/checkin/open-app' && method === 'POST') {
    const ch = body?.channel ? String(body.channel) : channelForId(body?.id)
    if (!ch || !appForChannel(ch)) {
      return fail(404, 'no_app', en
        ? 'No desktop client can be opened for this provider; sign in with its key/token instead.'
        : '这个渠道没有可直接打开的本机客户端，请改用 API Key / 令牌或手动登录。')
    }
    try {
      const opened = await openChannelApp(ch)
      return ok({ opened, app: opened, channel: ch })
    } catch (e) {
      return fail(e?.code === 'no_app' ? 404 : 400, 'open_app_failed', e?.message || String(e))
    }
  }
  if (p === '/checkin' && method === 'GET') {
    const ck = await readCheckinDoc()
    return ok({ auto: ck.auto !== false, providers: ck.providers, date: ck.date || localDateYMD(), lastRunAt: ck.lastRunAt || '', running: !!isCheckinRunning?.(), results: Array.isArray(ck.results) ? ck.results : [] })
  }
  if (p === '/checkin' && method === 'POST') {
    const onlyProvider = body?.provider ? String(body.provider) : ''
    const ck = await runLocalCheckin({ force: true, onlyProvider })
    return ok(ck)
  }
  if (p === '/automation' && method === 'GET') {
    const [ck, autoDoc, authFiles] = await Promise.all([
      readCheckinDoc(),
      readAutomationDoc(),
      inspectEngineAuthFiles(fp('auth')),
    ])
    return ok({
      checkin: {
        auto: ck.auto !== false,
        providers: ck.providers,
        date: ck.date || localDateYMD(),
        lastRunAt: ck.lastRunAt || '',
        running: !!isCheckinRunning?.(),
        results: Array.isArray(ck.results) ? ck.results : [],
      },
      growth: autoDoc.growth,
      renew: { ...autoDoc.renew, authFiles },
    })
  }
  if (p === '/automation/config' && method === 'POST') {
    const wbPatch = body?.growth?.workbuddy
    const renewPatch = body?.renew
    if (wbPatch && wbPatch.time !== undefined && !validHHMM(wbPatch.time)) {
      return fail(400, 'bad_time', '时间格式应为 HH:MM（00:00~23:59）')
    }
    if (renewPatch && renewPatch.skewMin !== undefined) {
      const sm = Number(renewPatch.skewMin)
      if (!Number.isFinite(sm) || sm < 5 || sm > 1440) {
        return fail(400, 'bad_skew', '提前续期窗口需在 5~1440 分钟之间')
      }
    }
    const next = await writeAutomationDoc((doc) => {
      if (wbPatch && typeof wbPatch === 'object') {
        if (typeof wbPatch.autoRedeem === 'boolean') doc.growth.workbuddy.autoRedeem = wbPatch.autoRedeem
        if (typeof wbPatch.autoActivity === 'boolean') doc.growth.workbuddy.autoActivity = wbPatch.autoActivity
        if (typeof wbPatch.time === 'string' && validHHMM(wbPatch.time)) doc.growth.workbuddy.time = wbPatch.time
      }
      if (renewPatch && typeof renewPatch === 'object') {
        if (typeof renewPatch.enabled === 'boolean') doc.renew.enabled = renewPatch.enabled
        if (renewPatch.skewMin !== undefined) doc.renew.skewMin = Math.round(Number(renewPatch.skewMin))
        if (renewPatch.providers && typeof renewPatch.providers === 'object') {
          for (const pid of ENGINE_REFRESH_PROVIDERS) {
            if (typeof renewPatch.providers[pid] === 'boolean') doc.renew.providers[pid] = renewPatch.providers[pid]
          }
        }
      }
    })
    const authFiles = await inspectEngineAuthFiles(fp('auth'))
    return ok({ growth: next.growth, renew: { ...next.renew, authFiles } })
  }
  if (p === '/automation/growth/run' && method === 'POST') {
    const act = String(body?.action || 'status')
    if (!['status', 'redeem', 'activity', 'all'].includes(act)) {
      return fail(400, 'bad_action', '不支持的成长动作：' + act)
    }
    const region = body?.region === 'cn' || body?.region === 'global' ? body.region : undefined
    const out = await runWorkbuddyGrowth({ action: act, region })
    return ok(out)
  }
  if (p === '/automation/renew/run' && method === 'POST') {
    const force = body?.force === true
    const provider = body?.provider ? String(body.provider).toLowerCase() : ''
    const out = await runEngineAutoRenew({ force, provider })
    const authFiles = await inspectEngineAuthFiles(fp('auth'))
    return ok({ ...out, authFiles })
  }
  if (method === 'GET' && p === '/checkin/manual') {
    const secrets = (await loadHomeData()).secrets
    const manualSaved = secrets.checkin?.manual || {}
    return ok(MANUAL_CHECKIN_PRESETS.map((preset) => {
      const entry = manualSaved[preset.id]
      let accounts = []
      if (Array.isArray(entry)) {
        accounts = entry.map((a) => ({ id: String(a.id || ''), label: String(a.name || a.label || a.id || '') })).filter((a) => a.id)
      } else if (entry && Array.isArray(entry.accounts)) {
        accounts = entry.accounts.map((a) => ({ id: String(a.id || ''), label: String(a.name || a.label || a.id || '') })).filter((a) => a.id)
      } else if (entry && typeof entry === 'object') {
        accounts = Object.keys(entry).map((aid) => ({ id: aid, label: entry[aid]?.label || entry[aid]?.name || aid }))
      }
      return { ...preset, accounts }
    }))
  }
  if (p.startsWith('/checkin')) {
    if (p === '/checkin/auto' && method === 'POST') {
      if (body?.provider !== undefined) {
        const pid = String(body.provider || '')
        if (!Object.prototype.hasOwnProperty.call(DEFAULT_CHECKIN_PROVIDERS, pid)) {
          return fail(400, 'bad_provider', '该提供商不支持自动签到设置：' + pid)
        }
        if (body.time !== undefined && !validHHMM(body.time)) {
          return fail(400, 'bad_time', '签到时间格式应为 HH:MM（00:00~23:59）')
        }
      }
      let saved = null
      await withFileLock(modelHome, async () => {
        const ck = await readJsonSafe(fp('checkin.json'), {})
        if (typeof body?.on === 'boolean') ck.auto = body.on
        const providers = normalizeCheckinProviders(ck.providers)
        if (body?.provider !== undefined) {
          const pid = String(body.provider)
          const cur = { ...providers[pid] }
          if (typeof body.enabled === 'boolean') cur.enabled = body.enabled
          if (typeof body.time === 'string' && validHHMM(body.time)) cur.time = body.time
          if (pid === 'trae' && typeof body.distinctDevice === 'boolean') cur.distinctDevice = body.distinctDevice
          providers[pid] = cur
        }
        ck.providers = providers
        await writeBatchAtomic(modelHome, [[fp('checkin.json'), ck]])
        saved = { auto: ck.auto !== false, providers }
      })
      return ok(saved)
    }
    const m = /^\/checkin\/([A-Za-z][A-Za-z0-9_-]{1,31})(?:\/.*)?$/.exec(p)
    if (m && method === 'POST') {
      const cid = m[1]
      if (Object.prototype.hasOwnProperty.call(DEFAULT_CHECKIN_PROVIDERS, cid)) {
        try {
          const doc = await runLocalCheckin({ force: true, onlyProvider: cid })
          const row = (doc.results || []).find((x) => x && x.id === cid) || { state: 'none', amount: 0, message: '' }
          return ok({
            state: row.state,
            amount: row.amount || 0,
            message: row.message || '',
            ok: row.state === 'signed' || row.state === 'already',
            accounts: Array.isArray(row.accounts) ? row.accounts : [],
          })
        } catch (e) {
          return fail(400, 'checkin_failed', e?.message || String(e))
        }
      }
      const unsupportedReasons = {
        officeace: '果办 OfficeAce 官方暂未提供每日签到接口。',
        xiaohuanxiong: '商汤小浣熊官方暂未开放稳定签到接口。',
      }
      return ok({ ok: false, state: 'unsupported', message: unsupportedReasons[cid] || `「${cid}」的签到需要页面 Cookie/令牌直连，插件内暂未启用。` })
    }
    if (method === 'GET') return ok({})
    return ok({ ok: false, results: [], message: en ? 'Unsupported check-in action.' : '该签到动作不受支持；不影响模型与密钥管理。' })
  }
  return undefined
}
