    /* ───────── 签到 ───────── */
    function CheckinTab () {
      const [autoState, setAutoState] = useState(null)
      const [msg, setMsg] = useState('')
      const [msgTone, setMsgTone] = useState('ok')
      const [busy, setBusy] = useState('')
      const [riskConfirm, setRiskConfirm] = useState(null)
      const say = (text, tone = 'ok') => { setMsg(text); setMsgTone(tone) }
      const load = useCallback(async () => {
        try {
          const j = await api('GET', '/automation')
          setAutoState(j)
        } catch {
          try {
            const ck = await api('GET', '/checkin')
            setAutoState({ checkin: ck, growth: null, renew: null })
          } catch {
            setAutoState(null)
            say(L('自动化与签到状态读取失败，请重新读取。', 'Unable to load automation status.'), 'err')
          }
        }
      }, [])
      useEffect(() => { void load() }, [load])

      const stateText = (s) => (
        s === 'signed' || s === 'done' ? L('已签', 'signed')
          : s === 'already' ? L('已就绪', 'already')
            : s === 'redeemed' ? L('已兑换', 'redeemed')
              : s === 'pending_acp' ? L('待活跃对话', 'pending')
                : s === 'needs_verification' ? L('需人工验证', 'verify')
                  : s === 'client_required' ? L('需客户端', 'client only')
                    : s === 'needs_relogin' ? L('需重登', 'relogin')
                      : s === 'busy' ? L('繁忙', 'busy')
                        : s === 'skipped' ? L('已跳过', 'skipped')
                          : s === 'failed' ? L('失败', 'failed')
                            : s || '—'
      )
      const stateTone = (s) => (
        s === 'signed' || s === 'done' || s === 'already' || s === 'redeemed' || s === 'refreshed' || s === 'fresh' ? 'ok'
          : s === 'skipped' || s === 'pending_acp' || s === 'busy' || s === 'unsupported' || s === 'no_refresh_token' || s === 'client_required' || s === 'needs_verification' ? 'warn'
            : s === 'failed' || s === 'needs_relogin' || s === 'transient_error' ? 'bad'
              : ''
      )
      const fmtRem = (ms) => {
        if (ms == null || !Number.isFinite(ms)) return '—'
        if (ms <= 0) return L('已过期', 'Expired')
        const h2 = Math.floor(ms / 3600000)
        const d2 = Math.floor(h2 / 24)
        if (d2 >= 1) return L(`${d2} 天 ${h2 % 24} 小时`, `${d2}d ${h2 % 24}h`)
        const m2 = Math.max(1, Math.floor(ms / 60000))
        return h2 >= 1 ? L(`${h2} 小时 ${m2 % 60} 分`, `${h2}h ${m2 % 60}m`) : L(`${m2} 分钟`, `${m2}m`)
      }

      const d = autoState?.checkin || null
      const provCfg = d?.providers || {}
      const wbGrowth = autoState?.growth?.workbuddy || null
      const renew = autoState?.renew || null

      const saveCheckinGlobal = async () => {
        setBusy('ck-global'); setMsg('')
        try { await api('POST', '/checkin/auto', { on: d.auto === false }); await load(); say(L('已更新自动签到总开关。', 'Updated global check-in switch.')) }
        catch (e) { say(e.message || L('保存失败。', 'Save failed.'), 'err') }
        finally { setBusy('') }
      }
      const saveCheckinProv = async (pid, patch) => {
        setBusy('ck-cfg-' + pid); setMsg('')
        try { await api('POST', '/checkin/auto', { provider: pid, ...patch }); await load() }
        catch (e) { say(e.message || L('保存失败。', 'Save failed.'), 'err') }
        finally { setBusy('') }
      }
      const runOpenApp = async (channelId) => {
        setBusy('open-' + channelId); setMsg('')
        try {
          const r = await api('POST', '/checkin/open-app', { channel: channelId })
          say(L(`已拉起 ${r?.app || channelId} 官方客户端，请在客户端内完成操作。`, `Opened ${r?.app || channelId}.`))
        } catch (e) { say(e.message || L('打开客户端失败。', 'Failed to open app.'), 'err') } finally { setBusy('') }
      }
      const runOneCheckin = async (id) => {
        setBusy('ck-' + id); setMsg('')
        try {
          const r = await api('POST', '/checkin/' + encodeURIComponent(id))
          const detail = Array.isArray(r?.accounts) && r.accounts.length
            ? r.accounts.map((x) => `${x.label || x.accountId}${x.region === 'global' ? '(国际)' : ''}: ${stateText(x.state)}${x.message ? '（' + x.message + '）' : ''}`).join('；')
            : (r?.message || '')
          say((r?.state === 'signed' ? L('签到成功', 'Signed in') : r?.state === 'already' ? L('今日已签过', 'Already done') : r?.state === 'unsupported' ? L('不支持', 'Unsupported') : r?.state === 'failed' ? L('签到失败', 'Failed') : L('签到完成', 'Done')) + (detail ? '：' + detail : ''), r?.state === 'failed' ? 'err' : 'ok')
          await load()
        } catch (e) { say(e.message, 'err') } finally { setBusy('') }
      }
      const runAllCheckin = async () => {
        setBusy('ck-all'); setMsg('')
        try { await api('POST', '/checkin', {}); say(L('已执行全部签到。', 'Executed all check-ins.')); await load() }
        catch (e) { say(e.message, 'err') } finally { setBusy('') }
      }
      const saveGrowthCfg = async (patch) => {
        setBusy('wb-cfg'); setMsg('')
        try { await api('POST', '/automation/config', { growth: { workbuddy: patch } }); await load() }
        catch (e) { say(e.message || L('成长配置保存失败。', 'Failed to save growth settings.'), 'err') }
        finally { setBusy('') }
      }
      const runGrowth = async (act) => {
        setBusy('wb-' + act); setMsg('')
        try {
          const r = await api('POST', '/automation/growth/run', { action: act })
          const cnt = act === 'status' ? (r?.statusResults?.length || 0) : act === 'redeem' ? (r?.redeemResults?.length || 0) : (r?.activityResults?.length || 0)
          say(L(`WorkBuddy 成长任务（${act}）已完成，共处理 ${cnt} 个账号。`, `WorkBuddy growth (${act}) done for ${cnt} account(s).`))
          await load()
        } catch (e) { say(e.message, 'err') } finally { setBusy('') }
      }
      const saveRenewCfg = async (patch) => {
        setBusy('rn-cfg'); setMsg('')
        try { await api('POST', '/automation/config', { renew: patch }); await load() }
        catch (e) { say(e.message || L('续期配置保存失败。', 'Failed to save renew settings.'), 'err') }
        finally { setBusy('') }
      }
      const runRenew = async (force) => {
        setBusy(force ? 'rn-force' : 'rn-run'); setMsg('')
        try {
          const r = await api('POST', '/automation/renew/run', { force: !!force })
          const list = Array.isArray(r?.results) ? r.results : []
          const refreshed = list.filter((x) => x.status === 'refreshed').length
          say(L(`已检查 ${list.length} 个本机 OAuth 凭据，成功续期 ${refreshed} 个。`, `Checked ${list.length} OAuth file(s), refreshed ${refreshed}.`))
          await load()
        } catch (e) { say(e.message, 'err') } finally { setBusy('') }
      }

      const results = Array.isArray(d?.results) ? d.results : []
      const supportedIds = ['trae', 'workbuddy', 'codearts', 'qoder', 'doubao', 'lobsterai']
      const growthRows = wbGrowth ? (wbGrowth.statusResults?.length ? wbGrowth.statusResults : []) : []
      const redeemMap = new Map((wbGrowth?.redeemResults || []).map((x) => [`${x.region}:${x.accountId}`, x]))
      const actMap = new Map((wbGrowth?.activityResults || []).map((x) => [`${x.region}:${x.accountId}`, x]))
      const renewMap = new Map((renew?.results || []).map((x) => [x.file, x]))
      const renewLabels = { codex: 'Codex', kimi: 'Kimi', xai: 'Grok (xAI)', claude: 'Claude', antigravity: 'Antigravity' }

      return h('div', null,
        msg ? h('div', { className: 'dmp-alert ' + (msgTone === 'err' ? 'err' : 'ok'), style: { marginTop: 0, marginBottom: 10 } }, msg) : null,

        // 卡片 1：每日自动签到（按供应商独立开关与定时）
        h('div', { className: 'dmp-card' },
          h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 8 } },
            h('strong', null, L('每日自动签到', 'Daily auto check-in')),
            h('span', { className: 'dmp-sub' }, (d && d.date) || ''),
            d ? h('span', { className: 'dmp-inline', style: { gap: 6 } },
              h(Switch, { on: d.auto !== false, disabled: !!busy || d.running, onClick: () => void saveCheckinGlobal(), title: L('自动签到总开关', 'Global auto check-in switch') }),
              h('span', { className: 'dmp-sub' }, d.auto === false ? L('总开关已关', 'Global OFF') : L('总开关已开', 'Global ON'))) : null,
            d?.lastRunAt ? h('span', { className: 'dmp-note', style: { margin: 0 } }, L('上次：', 'Last: ') + fmtTime(d.lastRunAt)) : null,
            d?.running ? h(Tag, { text: L('签到进行中', 'Running'), tone: 'accent' }) : null,
            h('span', { className: 'dmp-grow' }),
            h('button', { className: 'dmp-btn', disabled: !!busy, onClick: () => void load() }, L('重新读取', 'Reload')),
            h('button', { className: 'dmp-btn primary', disabled: !!busy || d?.running, onClick: () => void runAllCheckin() }, L('全部签到', 'Check in all'))),
          !d ? h('div', { className: 'dmp-empty' }, L('读取中…', 'Loading…'))
            : h('table', { className: 'dmp-table' },
              h('thead', null, h('tr', null,
                h('th', null, L('提供商', 'Provider')),
                h('th', null, L('自动 / 定时', 'Auto / Time')),
                h('th', null, L('状态', 'State')),
                h('th', null, L('奖励', 'Reward')),
                h('th', null, L('说明与账号明细', 'Details')),
                h('th', null, ''))),
              h('tbody', null, results.length ? results.map((r, i) => {
                const isSup = supportedIds.includes(r.id)
                const pc = provCfg[r.id] || {}
                const accts = Array.isArray(r.accounts) ? r.accounts : []
                return h('tr', { key: r.id || i },
                  h('td', null,
                    h('strong', { style: { fontWeight: 600 } }, r.label || r.id),
                    r.id === 'lobsterai' ? h('span', { style: { marginLeft: 6 } }, h(Tag, { text: L('高风控', 'High risk'), tone: 'warn' })) : null),
                  h('td', null, isSup ? h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
                    h(Switch, {
                      on: pc.enabled !== false,
                      disabled: !!busy,
                      onClick: () => {
                        const turningOn = pc.enabled === false
                        if (r.id === 'lobsterai' && turningOn) {
                          setRiskConfirm({
                            title: L('开启「有道龙虾」自动签到高风险提醒', 'High-risk warning: LobsterAI auto check-in'),
                            message: L(
                              '官方仓库 netease-youdao/LobsterAI 已有大量用户反馈第三方自动/定时签到会触发网易有道风控，导致账号被限制或封禁（accountAccess.state=DISABLED）。\n插件虽会在每次签到前先检查账号状态、发现受限立即跳过，但仍无法保证不触发风控。建议优先在官方 LobsterAI 桌面端手动领取；确定要开启自动签到吗？',
                              'Multiple users reported account bans/restrictions (accountAccess.state=DISABLED) on netease-youdao/LobsterAI when using third-party auto check-ins. Even with pre-check skipping, risk remains. Manual claiming in the official desktop app is safer. Enable auto check-in anyway?',
                            ),
                            confirmText: L('了解封号风险并开启', 'Accept ban risk & enable'),
                            danger: true,
                            onConfirm: () => { setRiskConfirm(null); void saveCheckinProv('lobsterai', { enabled: true }) },
                          })
                          return
                        }
                        void saveCheckinProv(r.id, { enabled: turningOn })
                      },
                      title: L('该提供商独立自动签到开关', 'Per-provider auto check-in'),
                    }),
                    h('input', {
                      type: 'time',
                      value: pc.time || '09:15',
                      disabled: !!busy,
                      style: { fontSize: 12, padding: '2px 4px', borderRadius: 6, border: '1px solid var(--dmp-line)', background: 'transparent', color: 'inherit' },
                      onChange: (e) => { const v = e.target.value; if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)) void saveCheckinProv(r.id, { time: v }) },
                    }),
                    r.id === 'trae' ? h('label', { className: 'dmp-sub', style: { display: 'inline-flex', alignItems: 'center', gap: 3, cursor: 'pointer' }, title: L('仅签到请求按账号派生独立 16 位设备号，降低多账号共用本机触发 9095 概率', 'Use per-account derived device ID for Trae check-in requests only') },
                      h('input', { type: 'checkbox', checked: pc.distinctDevice === true, disabled: !!busy, onChange: (e) => void saveCheckinProv('trae', { distinctDevice: e.target.checked }) }),
                      L('独立设备号', 'Per-acct ID')) : null)
                    : h('span', { className: 'dmp-sub' }, '—')),
                  h('td', null, r.state === 'already' ? h(Tag, { text: L('已签过', 'Already'), tone: 'ok' })
                    : r.state === 'unsupported' ? h(Tag, { text: L('不支持', 'Unsupported'), tone: 'warn' })
                      : r.ok === true || r.state === 'signed' ? h(Tag, { text: L('已签', 'Done'), tone: 'ok' })
                        : r.state === 'skipped' ? h(Tag, { text: L('已跳过', 'Skipped'), tone: 'warn' })
                          : r.state === 'busy' ? h(Tag, { text: L('繁忙', 'Busy'), tone: 'warn' })
                            : r.state === 'client_required' ? h(Tag, { text: L('需客户端', 'Client only'), tone: 'warn' })
                              : r.state === 'needs_verification' ? h(Tag, { text: L('需人工验证', 'Verify'), tone: 'warn' })
                                : r.state === 'needs_relogin' ? h(Tag, { text: L('需重登', 'Relogin'), tone: 'bad' })
                                  : r.ok === false || r.state === 'failed' ? h(Tag, { text: L('失败', 'Failed'), tone: 'bad' })
                                    : h(Tag, { text: r.state || L('待执行', 'Pending') })),
                  h('td', { className: 'dmp-num' }, (r.reward ?? r.credit ?? r.amount) ? '+' + String(r.reward ?? r.credit ?? r.amount) : '—'),
                  h('td', { className: 'dmp-row-meta' },
                    h('div', null, r.message || '—'),
                    accts.length > 0 ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 } },
                      accts.map((a, idx) => h(Tag, {
                        key: (a.accountId || idx) + ':' + (a.region || ''),
                        text: `${a.label || a.accountId}${a.region === 'global' ? '·国际' : ''} ${stateText(a.state)}${a.amount ? ' +' + a.amount : ''}`,
                        tone: stateTone(a.state),
                      }))) : null),
                  h('td', null, h('div', { className: 'dmp-inline', style: { gap: 4 } },
                    (r.id === 'doubao' || r.id === 'lobsterai') ? h('button', { className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runOpenApp(r.id) }, L('打开客户端', 'Open app')) : null,
                    h('button', { className: 'dmp-btn sm', disabled: !!busy || d.running || !isSup, onClick: () => void runOneCheckin(r.id) }, L('签到', 'Check in')))))
              }) : h('tr', null, h('td', { colSpan: 6, className: 'dmp-empty' }, L('没有可签到的提供商。', 'Nothing to check in.')))))),

        // 卡片 2：WorkBuddy 成长中心（默认关闭）
        wbGrowth ? h('div', { className: 'dmp-card', style: { marginTop: 12 } },
          h('div', { className: 'dmp-inline', style: { marginBottom: 6, flexWrap: 'wrap', gap: 8 } },
            h('strong', null, L('WorkBuddy 成长中心（默认关闭）', 'WorkBuddy Growth Center (OFF by default)')),
            wbGrowth.lastRunAt ? h('span', { className: 'dmp-note', style: { margin: 0 } }, L('上次：', 'Last: ') + fmtTime(wbGrowth.lastRunAt)) : null,
            h('span', { className: 'dmp-grow' }),
            h('button', { className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runGrowth('status') }, L('查成长状态', 'Refresh status')),
            h('button', { className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runGrowth('activity') }, L('检查/点亮活跃', 'Check/light activity')),
            h('button', { className: 'dmp-btn sm primary', disabled: !!busy, onClick: () => void runGrowth('redeem') }, L('立即兑换奖励', 'Redeem rewards'))),
          h('div', { className: 'dmp-sub', style: { marginBottom: 8 } }, L('两项默认关闭，避免重复执行。自动执行时先点亮活跃再兑换奖励；桌面只读凭据自动跳过。', 'Disabled by default to avoid duplicate runs. Desktop read-only credentials are skipped.')),
          h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 14 } },
            h('span', { className: 'dmp-inline', style: { gap: 6 } },
              h(Switch, { on: wbGrowth.autoRedeem === true, disabled: !!busy, onClick: () => void saveGrowthCfg({ autoRedeem: !wbGrowth.autoRedeem }) }),
              h('span', null, L('自动兑换连签奖励', 'Auto redeem streak tiers'))),
            h('span', { className: 'dmp-inline', style: { gap: 6 } },
              h(Switch, { on: wbGrowth.autoActivity === true, disabled: !!busy, onClick: () => void saveGrowthCfg({ autoActivity: !wbGrowth.autoActivity }) }),
              h('span', null, L('自动点亮今日活跃', 'Auto light daily activity'))),
            h('span', { className: 'dmp-inline', style: { gap: 6 } },
              h('span', { className: 'dmp-sub' }, L('每日时刻', 'Time')),
              h('input', {
                type: 'time',
                value: wbGrowth.time || '09:30',
                disabled: !!busy,
                style: { fontSize: 12, padding: '2px 4px', borderRadius: 6, border: '1px solid var(--dmp-line)', background: 'transparent', color: 'inherit' },
                onChange: (e) => { const v = e.target.value; if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)) void saveGrowthCfg({ time: v }) },
              }))),
          growthRows.length ? h('table', { className: 'dmp-table' },
            h('thead', null, h('tr', null,
              h('th', null, L('账号', 'Account')),
              h('th', null, L('区', 'Region')),
              h('th', null, L('连签', 'Streak')),
              h('th', null, L('档位', 'Tiers')),
              h('th', null, L('今日活跃', 'Today')),
              h('th', null, L('最近执行', 'Last action')))),
            h('tbody', null, growthRows.map((g, i) => {
              const rk = `${g.region}:${g.accountId}`
              const rd = redeemMap.get(rk)
              const ac = actMap.get(rk)
              const tiers = Array.isArray(g.tiers) ? g.tiers : []
              return h('tr', { key: rk + ':' + i },
                h('td', null, g.label || g.accountId, g.readOnly ? h(Tag, { text: L('只读', 'RO'), tone: 'warn' }) : null),
                h('td', null, g.region === 'global' ? L('国际', 'Global') : L('国内', 'CN')),
                h('td', { className: 'dmp-num' }, g.state === 'ok' ? L(`${g.streakDays} 天`, `${g.streakDays}d`) : '—'),
                h('td', null, tiers.length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
                  tiers.map((t) => h(Tag, {
                    key: t.tier,
                    text: `${t.tier}:${t.status === 'claimed' ? L('已领', 'claimed') : t.status === 'available' ? L('可兑', 'ready') : L('未达', 'locked')}`,
                    tone: t.status === 'claimed' ? 'ok' : t.status === 'available' ? 'accent' : '',
                  }))) : '—'),
                h('td', null, g.state === 'ok'
                  ? h(Tag, { text: g.todayActive ? L(`已点亮 (${g.todayScore})`, `Active (${g.todayScore})`) : L('未点亮', 'Inactive'), tone: g.todayActive ? 'ok' : 'warn' })
                  : h(Tag, { text: L('查询失败', 'Failed'), tone: 'bad' })),
                h('td', { className: 'dmp-row-meta' }, [ac?.message, rd?.message].filter(Boolean).join('；') || g.message || '—'))
            }))) : h('div', { className: 'dmp-sub' }, L('点击右上角「查成长状态」读取国内/国际账号的连签档位与今日活跃度（纯只读）。', 'Click "Refresh status" to read CN/Global streak tiers and daily activity (read-only).'))) : null,

        // 卡片 3：安全自动登录续期（默认关闭，仅限本插件 auth/ 目录）
        renew ? h('div', { className: 'dmp-card', style: { marginTop: 12 } },
          h('div', { className: 'dmp-inline', style: { marginBottom: 6, flexWrap: 'wrap', gap: 8 } },
            h('strong', null, L('安全自动登录续期（默认关闭）', 'Safe OAuth auto-renewal (OFF by default)')),
            h(Switch, { on: renew.enabled === true, disabled: !!busy, onClick: () => void saveRenewCfg({ enabled: !renew.enabled }) }),
            h('span', { className: 'dmp-sub' }, renew.enabled ? L('已开启后台检查', 'Background ON') : L('已关闭', 'OFF')),
            renew.lastRunAt ? h('span', { className: 'dmp-note', style: { margin: 0 } }, L('上次：', 'Last: ') + fmtTime(renew.lastRunAt)) : null,
            h('span', { className: 'dmp-grow' }),
            h('button', { className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runRenew(false) }, L('立即检查并续期', 'Check & renew')),
            h('button', { className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runRenew(true) }, L('强制刷新', 'Force refresh'))),
          h('div', { className: 'dmp-sub', style: { marginBottom: 8 } }, L('仅续期本插件独占 auth/ 目录下的 OAuth 凭据（Codex / Kimi / Grok / Claude / Antigravity），绝不触碰与其他插件或桌面端共用的渠道凭据文件，避免一次性 refresh_token 冲突失效。', 'Only renews plugin-owned OAuth files under auth/ (Codex/Kimi/Grok/Claude/Antigravity). Never touches shared channel credentials.')),
          h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 10 } },
            Object.entries(renewLabels).map(([pid, lb]) => h('label', { key: pid, className: 'dmp-sub', style: { display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: renew.providers?.[pid] !== false,
                disabled: !!busy,
                onChange: (e) => void saveRenewCfg({ providers: { ...(renew.providers || {}), [pid]: e.target.checked } }),
              }),
              lb))),
          Array.isArray(renew.authFiles) && renew.authFiles.length ? h('table', { className: 'dmp-table' },
            h('thead', null, h('tr', null,
              h('th', null, L('提供商', 'Provider')),
              h('th', null, L('账号 / 文件', 'Account / File')),
              h('th', null, L('剩余有效期', 'Remaining')),
              h('th', null, L('续期状态', 'Status')))),
            h('tbody', null, renew.authFiles.map((f) => {
              const rr = renewMap.get(f.file)
              return h('tr', { key: f.file },
                h('td', null, renewLabels[f.type] || f.type || '—'),
                h('td', { className: 'dmp-row-meta' }, f.account || f.file),
                h('td', { className: 'dmp-num' }, fmtRem(f.remainingMs)),
                h('td', null, rr
                  ? h('span', { className: 'dmp-inline', style: { gap: 6 } }, h(Tag, { text: stateText(rr.status) || rr.status, tone: stateTone(rr.status) }), h('span', { className: 'dmp-sub' }, rr.message || ''))
                  : h(Tag, { text: !f.supportsRefresh ? L('免续期', 'N/A') : !f.hasRefreshToken ? L('无刷新令牌', 'No RT') : L('待检查', 'Idle'), tone: f.supportsRefresh && f.hasRefreshToken ? '' : 'warn' })))
            }))) : h('div', { className: 'dmp-sub' }, L('本插件 auth/ 目录下暂无可管理的引擎 OAuth 凭据文件。', 'No engine OAuth files found under auth/.'))) : null,
        riskConfirm ? h(ConfirmModal, {
          title: riskConfirm.title,
          message: riskConfirm.message,
          confirmText: riskConfirm.confirmText,
          danger: riskConfirm.danger,
          onConfirm: riskConfirm.onConfirm,
          onCancel: () => setRiskConfirm(null),
        }) : null)
    }

    function UsageTab () { return h(UsagePane, { provider: '' }) }

    /* ───────── 减少积分浪费 ───────── */
    function CreditTab () {
      const [d, setD] = useState(null)
      const [msg, setMsg] = useState('')
      const [syncing, setSyncing] = useState(false)
      const [filter, setFilter] = useState('all')
      const [hideEmpty, setHideEmpty] = useState(true)
      const [sortBy, setSortBy] = useState('urgency')
      const [expanded, setExpanded] = useState(() => new Set())

      const load = useCallback(async (force = false) => {
        if (force) setSyncing(true)
        setMsg('')
        try {
          const url = force ? '/credit/lines?refresh=1' : '/credit/lines'
          setD(await api('GET', url))
        } catch (e) { setMsg(e.message) }
        finally { if (force) setSyncing(false) }
      }, [])
      useEffect(() => { void load(false) }, [load])

      const setCfg = async (patch) => {
        try { await api('POST', '/credit/config', patch); await load(false) } catch (e) { setMsg(e.message) }
      }
      const toggleExpand = (id) => setExpanded((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })

      const fmtCountdown = (hrs) => {
        if (hrs == null) return L('无到期限制', 'No expiry')
        if (hrs <= 0) return L('即将过期', 'Expiring')
        if (hrs < 1) return L('< 1 小时', '< 1h')
        if (hrs < 48) return Math.round(hrs) + L(' 小时', 'h')
        const days = Math.floor(hrs / 24)
        const remH = Math.round(hrs - days * 24)
        return remH > 0 ? L(`${days} 天 ${remH} 小时`, `${days}d ${remH}h`) : L(`${days} 天`, `${days}d`)
      }
      const riskMeta = (r) => {
        if (r === 'high') return { text: L('高风险', 'High'), tone: 'bad' }
        if (r === 'medium') return { text: L('中风险', 'Medium'), tone: 'warn' }
        if (r === 'low') return { text: L('低风险', 'Low'), tone: 'ok' }
        if (r === 'none') return { text: L('无过期', 'No expiry'), tone: 'ok' }
        return { text: L('已耗尽', 'Empty'), tone: '' }
      }

      const allLines = (d && Array.isArray(d.lines)) ? d.lines : []
      const summary = (d && d.summary) || {}
      const emptyCount = allLines.filter((l) => (Number(l.amount) || 0) <= 0).length
      const visible = useMemo(() => {
        let list = allLines.filter((l) => {
          if (hideEmpty && (Number(l.amount) || 0) <= 0) return false
          if (filter === 'risk') return l.riskLevel === 'high' || l.riskLevel === 'medium' || (Number(l.expiring7d) || 0) > 0
          if (filter === 'cn') return l.region === 'cn'
          if (filter === 'global') return l.region === 'global'
          return true
        })
        list = [...list].sort((a, b) => {
          if (sortBy === 'waste') return (Number(b.projectedWaste) || 0) - (Number(a.projectedWaste) || 0)
          if (sortBy === 'expiry') {
            const ah = a.hoursLeft == null ? Infinity : a.hoursLeft
            const bh = b.hoursLeft == null ? Infinity : b.hoursLeft
            return ah - bh
          }
          if (sortBy === 'amount') return (Number(b.amount) || 0) - (Number(a.amount) || 0)
          return (Number(b.urgencyScore) || 0) - (Number(a.urgencyScore) || 0) || (Number(b.projectedWaste) || 0) - (Number(a.projectedWaste) || 0)
        })
        return list
      }, [allLines, filter, hideEmpty, sortBy])

      const maxAmount = Math.max(1, ...visible.map((l) => Number(l.amount) || 0))
      const topRec = summary.topRecommendation
      const statCard = (label, value, sub) => h('div', { className: 'dmp-stat' },
        h('span', null, label),
        h('b', null, value),
        sub ? h('div', { className: 'dmp-sub', style: { marginTop: 2 } }, sub) : null)

      return h('div', null,
        h('div', { className: 'dmp-inline', style: { marginBottom: 10, flexWrap: 'wrap', gap: 8 } },
          h('span', { className: 'dmp-sub' }, L('按真实积分包到期节点与实测消耗估算浪费风险（不自动切换模型）', 'Expiry-package & real burn-rate waste forecast')),
          d?.updatedAt ? h('span', { className: 'dmp-row-meta' }, L('更新于 ', 'Updated ') + fmtTime(d.updatedAt)) : null,
          h('span', { className: 'dmp-grow' }),
          h('button', { className: 'dmp-btn primary', disabled: syncing, onClick: () => void load(true) }, syncing ? L('同步中…', 'Syncing…') : L('实时同步全部积分', 'Sync all credits')),
          h('button', { className: 'dmp-btn', disabled: syncing, onClick: () => void load(false) }, L('刷新', 'Refresh'))),
        msg ? h('div', { className: 'dmp-alert err', style: { marginBottom: 8 } }, msg) : null,
        d ? h('div', { className: 'dmp-cards', style: { marginBottom: 10 } },
          statCard(L('总可用积分', 'Total credits'), fmt(summary.totalCredits || 0), L(`${summary.activeLineCount || 0} 条有余额线路`, `${summary.activeLineCount || 0} active`)),
          statCard(L('7 天内将过期', 'Expiring in 7d'), fmt(summary.expiring7dTotal || 0), (summary.expiring24hTotal || 0) > 0 ? L(`其中 24h 内 ${fmt(summary.expiring24hTotal)}`, `${fmt(summary.expiring24hTotal)} in 24h`) : L(`${summary.expiringLineCount || 0} 条临期线路`, `${summary.expiringLineCount || 0} expiring`)),
          statCard(L('预计浪费积分', 'Projected waste'), fmt(summary.projectedWasteTotal || 0), (summary.highRiskCount || 0) > 0 ? L(`${summary.highRiskCount} 条高风险`, `${summary.highRiskCount} high risk`) : L('暂无高风险线路', 'No high risk')),
          statCard(L('优先推荐线路', 'Top priority'), topRec ? topRec.label : L('暂无急迫项', 'None urgent'), topRec ? L(`需日耗 ${fmt(Math.round(topRec.needPerDay || 0))} · ${fmtCountdown(topRec.hoursLeft)}`, `Need ${fmt(Math.round(topRec.needPerDay || 0))}/d`) : L('当前无需赶进度', 'All balanced'))) : null,
        h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 6 } },
          [['all', L('全部', 'All')], ['risk', L('有过期风险', 'Expiring')], ['cn', L('国内', 'China')], ['global', L('国际', 'Global')]].map(([k, lb]) =>
            h('button', { key: k, className: 'dmp-btn sm' + (filter === k ? ' primary' : ''), onClick: () => setFilter(k) }, lb)),
          h('label', { className: 'dmp-inline', style: { gap: 4, marginLeft: 8, fontSize: 12, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: hideEmpty, onChange: (e) => setHideEmpty(e.target.checked) }),
            L(`隐藏零余额${emptyCount ? ` (${emptyCount})` : ''}`, `Hide zero${emptyCount ? ` (${emptyCount})` : ''}`)),
          h('span', { className: 'dmp-grow' }),
          h('select', { className: 'dmp-input', style: { width: 'auto', minWidth: 120, padding: '3px 8px', fontSize: 12 }, value: sortBy, onChange: (e) => setSortBy(e.target.value) },
            h('option', { value: 'urgency' }, L('按紧迫度', 'By urgency')),
            h('option', { value: 'waste' }, L('按预计浪费', 'By waste')),
            h('option', { value: 'expiry' }, L('按最快到期', 'By expiry')),
            h('option', { value: 'amount' }, L('按剩余积分', 'By balance')))),
        !d ? h('div', { className: 'dmp-empty' }, L('读取中…', 'Loading…'))
          : h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('thead', null, h('tr', null,
              h('th', null, L('线路', 'Line')),
              h('th', null, L('剩余积分', 'Credits')),
              h('th', null, L('到期倒计时', 'Expiry')),
              h('th', null, L('日需 / 实测日耗', 'Need / Burn per day')),
              h('th', null, L('风险与预计浪费', 'Risk & waste')),
              h('th', null, L('操作', 'Actions')))),
            h('tbody', null, visible.length ? visible.flatMap((l) => {
              const rm = riskMeta(l.riskLevel)
              const hasDetail = (Array.isArray(l.packages) && l.packages.length > 0) || (Array.isArray(l.accounts) && l.accounts.length > 1)
              const isOpen = expanded.has(l.id)
              const subText = (Array.isArray(l.accounts) && l.accounts.length > 1)
                ? L(`${l.accounts.length} 个账号`, `${l.accounts.length} accounts`)
                : (l.account || l.planName || '')
              const rows = [h('tr', { key: l.id },
                h('td', null,
                  h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
                    h('span', { style: { fontWeight: 500 } }, l.label || l.id),
                    h(Tag, { text: l.region === 'global' ? L('国际', 'Global') : L('国内', 'China') }),
                    l.pinned ? h(Tag, { text: L('常用', 'Pinned'), tone: 'accent' }) : null),
                  subText ? h('div', { className: 'dmp-sub', style: { marginTop: 2 } }, subText) : null),
                h('td', { className: 'dmp-num' },
                  h('div', { style: { fontWeight: 500 } }, fmt(l.amount)),
                  h('div', { className: 'dmp-bar' }, h('i', { style: { width: Math.round(((Number(l.amount) || 0) / maxAmount) * 100) + '%' } }))),
                h('td', null,
                  h('div', { style: { fontWeight: l.hoursLeft != null && l.hoursLeft <= 48 ? 600 : 400 } }, fmtCountdown(l.hoursLeft)),
                  l.expiry ? h('div', { className: 'dmp-sub' }, fmtTime(l.expiry)) : null),
                h('td', { className: 'dmp-num' },
                  h('div', null, l.needPerDay > 0 ? L(`需 ${fmt(Math.round(l.needPerDay))}/天`, `${fmt(Math.round(l.needPerDay))}/d`) : '—'),
                  h('div', { className: 'dmp-sub' }, l.burnPerDay > 0 ? L(`实测 ${fmt(Math.round(l.burnPerDay))}/天`, `burn ${fmt(Math.round(l.burnPerDay))}/d`) : L('采样中', 'sampling'))),
                h('td', null,
                  h('div', { className: 'dmp-inline', style: { gap: 6 } },
                    h(Tag, { text: rm.text, tone: rm.tone }),
                    l.projectedWaste > 0 ? h('span', { className: 'dmp-num', style: { fontSize: 12 } }, L(`约废 ${fmt(Math.round(l.projectedWaste))}`, `~${fmt(Math.round(l.projectedWaste))}`)) : null),
                  l.advice ? h('div', { className: 'dmp-sub', style: { marginTop: 2, maxWidth: 220 } }, l.advice) : null),
                h('td', null,
                  h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'nowrap' } },
                    hasDetail ? h('button', { className: 'dmp-btn sm', onClick: () => toggleExpand(l.id) }, isOpen ? L('收起', 'Hide') : L('详情', 'Details')) : null,
                    h('button', { className: 'dmp-btn sm', onClick: () => void setCfg({ pin: l.id, on: !l.pinned }) }, l.pinned ? L('取消常用', 'Unpin') : L('设为常用', 'Pin')))))]
              if (hasDetail && isOpen) {
                rows.push(h('tr', { key: l.id + ':detail' },
                  h('td', { colSpan: 6, style: { background: 'var(--bg-soft, rgba(127,127,127,0.06))', padding: '10px 14px' } },
                    Array.isArray(l.accounts) && l.accounts.length > 1 ? h('div', { style: { marginBottom: (l.packages || []).length ? 8 : 0 } },
                      h('div', { className: 'dmp-sub', style: { fontWeight: 600, marginBottom: 4 } }, L('多账号余额明细', 'Account balances')),
                      h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
                        l.accounts.map((a, idx) => h(Tag, {
                          key: idx,
                          text: a.error ? `${a.name} · ${L('异常', 'Error')}` : `${a.name}: ${fmt(a.amount)}`,
                          tone: a.error ? 'bad' : (a.active ? 'accent' : ''),
                        })))) : null,
                    Array.isArray(l.packages) && l.packages.length > 0 ? h('div', null,
                      h('div', { className: 'dmp-sub', style: { fontWeight: 600, marginBottom: 4 } }, L(`积分包到期明细（共 ${l.packages.length} 个未过期）`, `Expiring packages (${l.packages.length})`)),
                      h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 6 } },
                        l.packages.map((pkg, idx) => h('div', { key: idx, style: { fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border, rgba(127,127,127,0.2))' } },
                          h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 6 } },
                            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, pkg.name),
                            h('b', { className: 'dmp-num' }, fmt(pkg.remain))),
                          h('div', { className: 'dmp-sub' }, `${fmtCountdown(pkg.hoursLeft)} · ${fmtTime(pkg.expiry)}`))))) : null)))
              }
              return rows
            }) : [h('tr', { key: 'empty' }, h('td', { colSpan: 6, className: 'dmp-empty' }, L('当前筛选下没有可显示的积分线路，点击「实时同步全部积分」获取最新余额。', 'No matching credit lines. Click "Sync all credits" to fetch live balances.')))]))))
    }

    /* ───────── 网关配置与 DSH 同步 ───────── */
    function EngineTab () {
      const [info, setInfo] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [confirm, setConfirm] = useState(false)
      const [msg, setMsg] = useState('')
      const [sync, setSync] = useState(null)
      const [syncMsg, setSyncMsg] = useState('')
      const [keys, setKeys] = useState([])
      const [kName, setKName] = useState('')
      const [kDays, setKDays] = useState('')
      const [kScopes, setKScopes] = useState('')
      const [kRpm, setKRpm] = useState('')
      const [kDayReq, setKDayReq] = useState('')
      const [kDayTok, setKDayTok] = useState('')
      const [newKey, setNewKey] = useState('')
      const [rotConfirm, setRotConfirm] = useState(false)
      const loadKeys = useCallback(async () => {
        try { const r = await api('GET', '/keys?all=1'); if (Array.isArray(r)) setKeys(r) } catch {}
      }, [])
      const load = useCallback(async () => {
        setBusy(true); setError('')
        try { setInfo(await api('GET', '/engine')); void loadKeys() }
        catch { setInfo(null); setError(L('网关配置读取失败，请重试。', 'Unable to read gateway config.')) }
        finally { setBusy(false) }
      }, [loadKeys])
      useEffect(() => { void load() }, [load])
      const rotateKey = async () => {
        setBusy(true); setError(''); setMsg(''); setRotConfirm(false)
        try {
          const r = await api('POST', '/engine/gateway-key/rotate', {})
          setInfo((prev) => (prev ? { ...prev, gatewayKeyMasked: r.masked || prev.gatewayKeyMasked } : prev))
          if (navigator.clipboard?.writeText && r?.key) await navigator.clipboard.writeText(r.key).catch(() => {})
          setMsg(L('已轮换主 Key（' + (r.masked || '') + '），旧主 Key 已失效。', 'Rotated primary key; old key revoked.'))
        } catch (e) { setError(e?.message || 'rotate failed') } finally { setBusy(false) }
      }
      const issueKey = async () => {
        const name = kName.trim()
        if (!name) return setError(L('请输入 Key 名称', 'Enter key name'))
        setBusy(true); setError(''); setNewKey('')
        try {
          const payload = { name, expiresInDays: Number(kDays) || 0, scopes: kScopes.trim() || null }
          const rpm = parseInt(kRpm, 10)
          const dr = parseInt(kDayReq, 10)
          const dt = parseInt(kDayTok, 10)
          if (rpm > 0) payload.rpmLimit = rpm
          if (dr > 0) payload.dailyReqLimit = dr
          if (dt > 0) payload.dailyTokenLimit = dt
          const r = await api('POST', '/keys', payload)
          setNewKey(r.key || ''); setKName(''); setKDays(''); setKScopes(''); setKRpm(''); setKDayReq(''); setKDayTok('')
          await loadKeys()
        } catch (e) { setError(e?.message || 'issue failed') } finally { setBusy(false) }
      }
      const revokeKey = async (id) => {
        setBusy(true); setError(''); setMsg('')
        try {
          const r = await api('POST', '/keys/' + encodeURIComponent(id) + '/revoke', { cleanEngineYaml: true })
          if (r?.cleanedEngineYaml > 0) setMsg(L(`已吊销并清理 engine.yaml 中 ${r.cleanedEngineYaml} 条残留`, `Revoked and cleaned ${r.cleanedEngineYaml} engine.yaml leftover(s)`))
          await loadKeys()
        }
        catch (e) { setError(e?.message || 'revoke failed') } finally { setBusy(false) }
      }
      const copyGatewayKey = async () => {
        setBusy(true); setError(''); setMsg('')
        try {
          const r = await api('POST', '/engine/gateway-key', {})
          if (!r?.key) throw new Error('empty_key')
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(r.key)
            setMsg(L('已复制内置网关 Key（' + (r.masked || '') + '），可在 DSH「模型 → 服务商」任意 dsh-model-* 的 API key 框粘贴替换。', 'Copied built-in gateway key.'))
          } else {
            setMsg(L('当前环境不支持自动剪贴板写入，请打开 ~/.dsh/dsh-model/secrets.json 复制 gatewayKey（' + (r.masked || '') + '）。', 'Clipboard unavailable; copy gatewayKey from secrets.json.'))
          }
          setInfo((prev) => (prev ? { ...prev, gatewayKeyMasked: r.masked || prev.gatewayKeyMasked } : prev))
        } catch (e) { setError(L('读取本机网关 Key 失败：', 'Failed to read gateway key: ') + (e?.message || e)) }
        finally { setBusy(false) }
      }
      const regenerate = async () => {
        setBusy(true); setError(''); setMsg(''); setConfirm(false)
        try {
          const result = await api('POST', '/engine/regenerate', {})
          setInfo(result)
          setMsg(result.changed ? L('已接管配置归属并备份原文件。', 'Ownership updated with backup.') : L('配置已归属本插件，无需变更。', 'Already owned by this plugin.'))
        } catch { setError(L('配置更新失败，请检查原文件。', 'Update failed; check original file.')) }
        finally { setBusy(false) }
      }
      const checkSync = async () => {
        setBusy(true); setSyncMsg('')
        try { setSync(await api('GET', '/dsh/models')) } catch (e) { setSyncMsg(e.message) } finally { setBusy(false) }
      }
      const doSync = async () => {
        setBusy(true); setSyncMsg('')
        try {
          const r = await api('POST', '/dsh/sync', {})
          setSync(r)
          setSyncMsg((r.added || r.reconciled || r.applied) ? L('已对账写入 DSH 配置并备份原文件；重启 DSH 后生效。', 'Reconciled into DSH config with backup; restart DSH to apply.') : L('DSH 已是最新，无需写入。', 'Already up to date.'))
        } catch (e) { setSyncMsg(e.message) } finally { setBusy(false) }
      }
      const toggleAutoSync = async () => {
        const next = !(info?.autoSyncDsh ?? sync?.autoSyncDsh)
        setBusy(true); setSyncMsg('')
        try {
          const r = await api('POST', '/dsh/auto-sync', { on: next })
          setInfo((prev) => (prev ? { ...prev, autoSyncDsh: next, ...(r?.builtinGateway ? { builtinGateway: r.builtinGateway } : {}) } : prev))
          if (r?.sync) setSync({ ...r.sync, autoSyncDsh: next, ...(r?.builtinGateway ? { builtinGateway: r.builtinGateway } : {}) })
          if (next) {
            const added = r?.sync?.added || 0
            setSyncMsg(added ? L(`已开启自动写回并同步 ${added} 个服务商（重启 DSH 后生效）。`, `Auto-sync ON: synced ${added}.`) : L('已开启自动写回 DSH 服务商。', 'Auto-sync ON.'))
          } else {
            const rm = r?.unsync?.removed || 0
            setSyncMsg(rm ? L(`已关闭自动写回并删除本插件写入的 ${rm} 个服务商（已备份，重启 DSH 后生效）。`, `Auto-sync OFF: removed ${rm}.`) : L('已关闭自动写回（DSH 中无本插件写入的 dsh-model-* 条目）。', 'Auto-sync OFF.'))
          }
        } catch (e) { setSyncMsg(e.message) } finally { setBusy(false) }
      }
      return h('div', null,
        info ? h('div', { className: 'dmp-cards' }, [
          [L('生成者', 'Generator'), info.owned ? L('本插件', 'This plugin') : (info.generator || '—')],
          [L('来源条目', 'Entries'), info.entries ?? '—'],
          [L('模型数', 'Models'), info.models ?? '—'],
          [L('文件大小', 'Size'), info.bytes == null ? '—' : info.bytes + ' B'],
        ].map(([lb, val]) => h('div', { key: lb, className: 'dmp-stat' }, h('b', null, String(val)), h('span', null, lb)))) : null,
        error ? h('div', { className: 'dmp-alert err' }, error) : null,
        msg ? h('div', { className: 'dmp-alert ok' }, msg) : null,
        h('div', { className: 'dmp-inline', style: { marginBottom: 10, flexWrap: 'wrap' } },
          h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void load() }, L('重新读取', 'Reload')),
          h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void copyGatewayKey() }, L('复制本机网关 Key', 'Copy gateway key')),
          info?.gatewayKeyMasked ? h('span', { className: 'dmp-sub' }, L('当前 Key：', 'Key: ') + info.gatewayKeyMasked) : null,
          !rotConfirm
            ? h('button', { className: 'dmp-btn', disabled: busy, onClick: () => setRotConfirm(true) }, L('轮换主 Key', 'Rotate key'))
            : h('span', { className: 'dmp-inline' },
              h('button', { className: 'dmp-btn primary sm', disabled: busy, onClick: () => void rotateKey() }, L('确认轮换', 'Confirm')),
              h('button', { className: 'dmp-btn sm', onClick: () => setRotConfirm(false) }, L('取消', 'Cancel'))),
          !confirm
            ? h('button', { className: 'dmp-btn', disabled: busy || !info || info.exists === false || info.owned === true, onClick: () => setConfirm(true) }, L('接管配置文件', 'Adopt config file'))
            : h('span', { className: 'dmp-inline' },
              h('span', { className: 'dmp-sub' }, L('确认接管并备份？', 'Confirm adopt?')),
              h('button', { className: 'dmp-btn primary sm', disabled: busy, onClick: () => void regenerate() }, L('确认', 'Confirm')),
              h('button', { className: 'dmp-btn sm', onClick: () => setConfirm(false) }, L('取消', 'Cancel')))),
        info?.builtinGateway ? h('div', { className: 'dmp-alert ' + (info.builtinGateway.running || info.builtinGateway.external ? 'ok' : 'warn'), style: { marginBottom: 8 } },
          info.builtinGateway.running
            ? L(`内置免外部网关直连：运行中（127.0.0.1:${info.builtinGateway.port} · ${info.builtinGateway.providers} 家服务商 / ${info.builtinGateway.models} 个模型）`, `Built-in loopback gateway running on 127.0.0.1:${info.builtinGateway.port}`)
            : info.builtinGateway.external
              ? L(`检测到外部网关已监听 127.0.0.1:${info.builtinGateway.port}，本插件自动复用。`, `External gateway detected on 127.0.0.1:${info.builtinGateway.port}.`)
              : L(`内置免外部网关直连：未启动（打开下方「自动写回 DSH 服务商」后自动启动）。`, `Built-in loopback gateway stopped.`)) : null,
        info?.builtinGateway?.providerNames?.length ? h('div', { className: 'dmp-note', style: { marginTop: -4, marginBottom: 8 } }, L('内置直连已接入服务商：', 'Active built-in providers: ') + info.builtinGateway.providerNames.join('、')) : null,
        h('div', { className: 'dmp-inline', style: { marginBottom: 8, gap: 8, flexWrap: 'wrap' } },
          h(Switch, { on: !!(info?.autoSyncDsh ?? sync?.autoSyncDsh), disabled: busy, onClick: () => void toggleAutoSync() }),
          h('strong', { style: { fontWeight: 600 } }, L('自动写回 DSH 服务商', 'Auto-sync providers to DSH')),
          h('span', { className: 'dmp-sub' }, L('打开时自动启动内置直连网关并在「模型 → 服务商」注册 dsh-model-*（含 API Key 与已直连渠道）；关闭时自动清除并停网关（不影响其他服务商和手动添加项）', 'ON: start built-in gateway and register dsh-model-* entries; OFF: remove and stop.'))),
        h('div', { className: 'dmp-sub', style: { marginBottom: 4 } }, L('同步到 DSH 模型列表（cordis.patch.yml）', 'Sync to DSH model list')),
        h('div', { className: 'dmp-inline' },
          h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void checkSync() }, L('检查差异', 'Check diff')),
          h('button', { className: 'dmp-btn primary', disabled: busy || !(sync?.missing?.length || sync?.modelDiffs?.length || sync?.needsReconcile), onClick: () => void doSync() }, L('同步到 DSH', 'Sync to DSH'))),
        sync ? h('p', { className: 'dmp-note' },
          L('可注册服务商 ' + (sync.providers ?? sync.engineProviders) + ' 个 · DSH 已有 ' + sync.dshProviders + ' 个 · 待补 ' + (sync.missing || []).length + ' 个',
            'Registrable ' + (sync.providers ?? sync.engineProviders) + ' · DSH ' + sync.dshProviders + ' · Missing ' + (sync.missing || []).length) +
          ((sync.modelDiffs || []).length ? L(' · 另有 ' + sync.modelDiffs.length + ' 家供应商有新增模型', ' · ' + sync.modelDiffs.length + ' providers have new models') : '') +
          (sync.needsReconcile && !(sync.missing || []).length && !(sync.modelDiffs || []).length ? L(' · 另有上下文/倍率或展示名待更新', ' · Context/rate metadata updates available') : '')) : null,
        sync && sync.gatewayListening === false && !info?.builtinGateway?.running ? h('div', { className: 'dmp-alert warn', style: { marginTop: 6 } }, L(`当前本机网关端口 127.0.0.1:${sync.port || 9934} 未启动：点击「同步到 DSH」或开启「自动写回 DSH 服务商」即可自动拉起内置直连网关。`, `Local gateway 127.0.0.1:${sync.port || 9934} is not listening.`)) : null,
        sync?.channelModelsPending?.length ? h('div', { className: 'dmp-note' }, L('说明：以下渠道暂未开放标准 OpenAI 兼容对话接口，暂不写入服务商列表：', 'Channels without a standard OpenAI-compatible chat endpoint yet: ') + sync.channelModelsPending.map((x) => `${x.id}(${x.count})`).join('、')) : null,
        sync?.missing?.length ? h('div', { className: 'dmp-pre' }, sync.missing.map((m) => m.key + '（' + m.models + L(' 个模型）', ' models)')).join('\n')) : null,
        syncMsg ? h('div', { className: 'dmp-alert ok' }, syncMsg) : null,
        h('details', { style: { marginTop: 10 } },
          h('summary', { className: 'dmp-sub', style: { cursor: 'pointer' } }, L('多 Key 签发与吊销（' + keys.length + '）', 'Managed Keys (' + keys.length + ')')),
          h('div', { className: 'dmp-inline', style: { marginTop: 6, gap: 6, flexWrap: 'wrap' } },
            h('input', { className: 'dmp-input', style: { width: 120 }, placeholder: L('名称', 'Name'), value: kName, onChange: (e) => setKName(e.target.value) }),
            h('input', { className: 'dmp-input', style: { width: 76 }, placeholder: L('有效天', 'Days'), value: kDays, onChange: (e) => setKDays(e.target.value) }),
            h('input', { className: 'dmp-input', style: { width: 140 }, placeholder: L('作用域(逗号分隔)', 'Scopes'), value: kScopes, onChange: (e) => setKScopes(e.target.value) }),
            h('input', { className: 'dmp-input', style: { width: 64 }, type: 'number', min: 0, placeholder: 'RPM', value: kRpm, onChange: (e) => setKRpm(e.target.value) }),
            h('input', { className: 'dmp-input', style: { width: 70 }, type: 'number', min: 0, placeholder: L('日次', 'DayReq'), value: kDayReq, onChange: (e) => setKDayReq(e.target.value) }),
            h('input', { className: 'dmp-input', style: { width: 78 }, type: 'number', min: 0, placeholder: L('日Tok', 'DayTok'), value: kDayTok, onChange: (e) => setKDayTok(e.target.value) }),
            h('button', { className: 'dmp-btn sm primary', disabled: busy, onClick: () => void issueKey() }, L('签发', 'Issue'))),
          newKey ? h('div', { className: 'dmp-alert ok', style: { marginTop: 6, wordBreak: 'break-all' } },
            L('仅显示一次：', 'Shown once: ') + newKey,
            h('button', { className: 'dmp-btn sm', style: { marginLeft: 6 }, onClick: () => void navigator.clipboard?.writeText?.(newKey) }, L('复制', 'Copy'))) : null,
          keys.length ? h('div', { style: { marginTop: 6 } }, keys.map((k) => h('div', { key: k.id || k.name, className: 'dmp-inline', style: { gap: 8, padding: '3px 0', fontSize: 12, flexWrap: 'wrap' } },
            h('strong', null, k.name),
            h('span', { className: 'dmp-sub' }, k.key),
            h('span', { className: 'dmp-sub' }, k.status || 'active'),
            k.scopes?.length ? h('span', { className: 'dmp-sub' }, '[' + k.scopes.join(',') + ']') : null,
            k.rpmLimit > 0 ? h(Tag, { text: 'RPM:' + k.rpmLimit }) : null,
            k.dailyReqLimit > 0 ? h(Tag, { text: L('日次:', 'Req:') + k.dailyReqLimit }) : null,
            k.dailyTokenLimit > 0 ? h(Tag, { text: L('日Tok:', 'Tok:') + (k.dailyTokenLimit >= 1000 ? (k.dailyTokenLimit / 1000).toFixed(k.dailyTokenLimit % 1000 === 0 ? 0 : 1) + 'k' : k.dailyTokenLimit) }) : null,
            h('span', { className: 'dmp-sub' }, (k.stats?.d1?.requests ?? k.stats?.requests ?? 0) + L(' 次', ' req')),
            k.status === 'active' ? h('button', { className: 'dmp-btn sm', disabled: busy, onClick: () => void revokeKey(k.id || k.name) }, L('吊销', 'Revoke')) : null))) : null))
    }

    function CodexImportCard ({ standalone = false } = {}) {
      const [st, setSt] = useState(null)
      const [model, setModel] = useState('')
      const [switchActive, setSwitchActive] = useState(true)
      const [aliasToDefault, setAliasToDefault] = useState(true)
      const [fixNoProxy, setFixNoProxy] = useState(false)
      const [slotMap, setSlotMap] = useState({})
      const [reasoningMap, setReasoningMap] = useState({})
      const [customSlot, setCustomSlot] = useState('')
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const [err, setErr] = useState('')
      const load = useCallback(async () => {
        try {
          const r = await api('GET', '/codex/status')
          setSt(r)
          setSlotMap(r?.codexModelMap && typeof r.codexModelMap === 'object' ? r.codexModelMap : {})
          setReasoningMap(r?.codexReasoningMap && typeof r.codexReasoningMap === 'object' ? r.codexReasoningMap : {})
          if (typeof r?.codexAliasToDefault === 'boolean') setAliasToDefault(r.codexAliasToDefault)
          if (r?.loopbackProxy?.systemProxyEnabled && !r?.loopbackProxy?.noProxyOk) setFixNoProxy(true)
          setModel((prev) => {
            if (prev && (r.models || []).some((m) => m.id === prev)) return prev
            if (r.codexDefaultModel && (r.models || []).some((m) => m.id === r.codexDefaultModel)) return r.codexDefaultModel
            if (r.isActive && r.activeModel && (r.models || []).some((m) => m.id === r.activeModel)) return r.activeModel
            return r.models?.[0]?.id || ''
          })
        } catch (e) { setErr(e?.message || L('读取 Codex 配置状态失败', 'Failed to load Codex status')) }
      }, [])
      useEffect(() => { void load() }, [load])
      const copyText = async (val, okText) => {
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(val)
            setMsg(okText); setErr('')
          } else {
            setErr(L('当前环境不支持自动剪贴板写入。', 'Clipboard unavailable.'))
          }
        } catch (e) { setErr(String(e?.message || e)) }
      }
      const doImport = async () => {
        setBusy(true); setMsg(''); setErr('')
        try {
          const r = await api('POST', '/codex/sync', { model, switchActive, ensureNoProxy: fixNoProxy, aliasToDefault })
          setSt(r)
          const aliasNote = r.codexAliasToDefault && r.codexDefaultModel
            ? L(`（无前缀 Codex 请求 → ${r.codexDefaultModel}）`, '')
            : ''
          const npNote = r.noProxyResult?.changed
            ? L('，并已补全本机回环直连 NO_PROXY', ' and updated NO_PROXY')
            : (r.noProxyResult && !r.noProxyResult.ok ? L('（NO_PROXY 补全失败：' + (r.noProxyResult.message || '') + '）', '') : '')
          setMsg(switchActive
            ? L(`已导入并设为 Codex 默认服务商（${r.providersCount} 家 / ${r.modelsCount} 个模型，默认模型：${r.activeModel || model}，已备份原配置）${aliasNote}${npNote}。完全退出并重启 Codex 后生效。`, 'Imported and activated in Codex.')
            : L(`已写入 [model_providers.dsh_model_providers]（未修改当前默认服务商，已备份原配置）${aliasNote}${npNote}。完全退出并重启 Codex 后生效。`, 'Added to Codex config.'))
        } catch (e) { setErr(e?.message || L('导入 Codex 失败', 'Codex import failed')) }
        finally { setBusy(false) }
      }
      const doFixNoProxy = async () => {
        setBusy(true); setMsg(''); setErr('')
        try {
          const r = await api('POST', '/codex/no-proxy', {})
          setSt((prev) => (prev ? { ...prev, loopbackProxy: r.loopbackProxy || prev.loopbackProxy } : prev))
          setFixNoProxy(false)
          setMsg(r.changed
            ? L(`已写入用户环境变量 NO_PROXY=${r.value}（新增：${(r.added || []).join(', ')}）。请完全退出并重启 Codex 后生效。`, 'Updated NO_PROXY.')
            : L(`已包含本机回环直连（NO_PROXY=${r.value}），无需重复写入。`, 'NO_PROXY already configured.'))
        } catch (e) { setErr(e?.message || L('补全 NO_PROXY 失败', 'Failed to update NO_PROXY')) }
        finally { setBusy(false) }
      }
      const doRestore = async () => {
        setBusy(true); setMsg(''); setErr('')
        try {
          const r = await api('POST', '/codex/unsync', {})
          setSt(r)
          setMsg(r.applied
            ? L(`已移除本插件 Codex 条目并恢复原配置${r.activeProvider ? `（${r.activeProvider}）` : ''}。重启 Codex 后生效。`, 'Restored previous Codex config.')
            : L('Codex 配置中暂无本插件条目。', 'Nothing to remove.'))
        } catch (e) { setErr(e?.message || L('恢复 Codex 配置失败', 'Codex restore failed')) }
        finally { setBusy(false) }
      }
      const copyKey = async () => {
        try {
          const r = await api('POST', '/engine/gateway-key', {})
          if (!r?.key) throw new Error('empty_key')
          await copyText(r.key, L('已复制网关 Key（' + (r.masked || '') + '）。', 'Copied gateway key.'))
        } catch (e) { setErr(String(e?.message || e)) }
      }
      const saveSlotMap = async (nextMapOverride) => {
        setBusy(true); setMsg(''); setErr('')
        try {
          const payloadMap = nextMapOverride || slotMap
          const r = await api('POST', '/codex/model-map', { map: payloadMap })
          setSlotMap(r?.codexModelMap || {})
          setSt((prev) => (prev ? { ...prev, codexModelMap: r?.codexModelMap || {}, codexSlots: r?.codexSlots || prev.codexSlots } : prev))
          const cnt = Object.keys(r?.codexModelMap || {}).length
          setMsg(L(`已保存 Codex 槽位映射（共 ${cnt} 项），实时生效，无需重启 Codex 或 DSH。`, `Saved ${cnt} Codex slot mappings.`))
        } catch (e) { setErr(e?.message || L('保存槽位映射失败', 'Failed to save slot map')) }
        finally { setBusy(false) }
      }
      const saveReasoningMap = async (nextMapOverride) => {
        setBusy(true); setMsg(''); setErr('')
        try {
          const payloadMap = nextMapOverride || reasoningMap
          const r = await api('POST', '/codex/reasoning-map', { map: payloadMap })
          setReasoningMap(r?.codexReasoningMap || {})
          setSt((prev) => (prev ? { ...prev, codexReasoningMap: r?.codexReasoningMap || {} } : prev))
          const cnt = Object.keys(r?.codexReasoningMap || {}).length
          setMsg(cnt
            ? L(`已保存思考强度映射（自定义 ${cnt} 档），实时生效，无需重启 Codex 或 DSH。`, `Saved ${cnt} reasoning effort overrides.`)
            : L('已恢复默认思考强度映射，实时生效。', 'Reset reasoning effort mapping to defaults.'))
        } catch (e) { setErr(e?.message || L('保存思考强度映射失败', 'Failed to save reasoning map')) }
        finally { setBusy(false) }
      }
      const addCustomSlot = () => {
        const s = String(customSlot || '').trim()
        if (!s || s.includes('/')) { setErr(L('请输入不带 / 的 Codex 槽位名（如 gpt-5.6-sol）。', 'Enter a slot slug without /.')); return }
        setErr('')
        setSt((prev) => {
          if (!prev) return prev
          const cur = Array.isArray(prev.codexSlots) ? prev.codexSlots : []
          if (cur.some((x) => x.slug === s)) return prev
          return { ...prev, codexSlots: [...cur, { slug: s, displayName: s, custom: true }] }
        })
        setCustomSlot('')
      }
      if (!st) return null
      const lp = st.loopbackProxy
      const slots = Array.isArray(st.codexSlots) ? st.codexSlots : []
      const mappedCount = Object.values(slotMap || {}).filter((v) => String(v || '').trim()).length
      const groupedModels = (() => {
        const order = []
        const byProv = {}
        const provMeta = {}
        for (const m of (st.models || [])) {
          const id = String(m?.id || '').trim()
          if (!id) continue
          const prov = String(m?.provider || (id.includes('/') ? id.split('/')[0] : '')).trim() || 'other'
          if (!byProv[prov]) {
            byProv[prov] = []
            order.push(prov)
            provMeta[prov] = {
              label: String(m?.providerLabel || prov).trim() || prov,
              kind: String(m?.providerKind || '').trim(),
              ratedCount: 0,
              billingCounts: {},
            }
          }
          const shortName = id.startsWith(prov + '/') ? id.slice(prov.length + 1) : id
          const creditDisplay = m?.creditDisplay || ''
          const creditMultiplier = Number(m?.creditMultiplier) || 0
          const billingDisplay = m?.billingDisplay || ''
          if (creditDisplay || creditMultiplier > 0) {
            provMeta[prov].ratedCount++
          } else if (billingDisplay) {
            provMeta[prov].billingCounts[billingDisplay] = (provMeta[prov].billingCounts[billingDisplay] || 0) + 1
          }
          byProv[prov].push({
            id,
            shortName,
            label: m?.label || shortName,
            creditDisplay,
            creditMultiplier,
            billingDisplay,
            contextWindow: Number(m?.contextWindow) || 0,
          })
        }
        for (const prov of order) {
          const list = byProv[prov]
          const pm = provMeta[prov]
          if (pm.ratedCount > 0 && pm.ratedCount < list.length) {
            const rated = []
            const unrated = []
            for (const item of list) {
              if (item.creditDisplay || item.creditMultiplier > 0) rated.push(item)
              else unrated.push(item)
            }
            byProv[prov] = [...rated, ...unrated]
          }
          const entries = Object.entries(pm.billingCounts).sort((a, b) => b[1] - a[1])
          pm.billingSummary = entries[0]?.[0] || ''
        }
        return { order, byProv, provMeta }
      })()
      const splitProvModel = (fullId) => {
        const id = String(fullId || '').trim()
        if (!id) return { prov: '', id: '' }
        const found = (st.models || []).find((m) => m.id === id)
        if (found?.provider) return { prov: found.provider, id }
        if (id.includes('/')) return { prov: id.split('/')[0], id }
        return { prov: groupedModels.order[0] || '', id }
      }
      const renderProvModelPicker = ({ value, onChange, allowEmpty = false, emptyLabel = '', minModelWidth = 220 }) => {
        const cur = splitProvModel(value)
        const activeProv = allowEmpty && !value ? '' : (cur.prov || groupedModels.order[0] || '')
        const provModels = activeProv ? (groupedModels.byProv[activeProv] || []) : []
        const provOptions = groupedModels.order.slice()
        if (activeProv && !provOptions.includes(activeProv)) provOptions.unshift(activeProv)
        return h('span', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
          h('select', {
            className: 'dmp-input',
            style: { minWidth: 165, maxWidth: 250 },
            'aria-label': L('选择供应商', 'Provider'),
            value: activeProv,
            disabled: busy || !groupedModels.order.length,
            onChange: (e) => {
              const nextProv = e.target.value
              if (!nextProv) { onChange(''); return }
              const first = groupedModels.byProv[nextProv]?.[0]?.id || ''
              onChange(first)
            },
          },
            allowEmpty ? h('option', { value: '' }, emptyLabel || L('（跟随默认 / 不映射）', '(Follow default)')) : null,
            provOptions.map((prov) => {
              const list = groupedModels.byProv[prov] || []
              const total = list.length
              const pm = groupedModels.provMeta[prov] || { label: prov, ratedCount: 0, billingSummary: '' }
              const provLabel = pm.label || prov
              let optText = `${provLabel}（${total}）`
              if (pm.ratedCount > 0) {
                optText = `${provLabel}（${total} · ${pm.ratedCount === total ? L('含倍率', 'rated') : `${pm.ratedCount}/${total}${L('含倍率', ' rated')}`}）`
              } else if (pm.billingSummary) {
                optText = `${provLabel}（${total} · ${pm.billingSummary}）`
              }
              return h('option', { key: prov, value: prov }, optText)
            })),
          h('select', {
            className: 'dmp-input',
            style: { minWidth: minModelWidth, maxWidth: 340, flex: '1 1 ' + minModelWidth + 'px' },
            'aria-label': L('选择模型', 'Model'),
            value: value || '',
            disabled: busy || !activeProv || (!provModels.length && !value),
            onChange: (e) => onChange(e.target.value),
          },
            !activeProv ? h('option', { value: '' }, L('— 先选供应商 —', '— Select provider —')) : null,
            value && !provModels.some((m) => m.id === value) ? h('option', { key: value, value }, value) : null,
            provModels.map((m) => {
              const rate = m.creditDisplay || (m.creditMultiplier > 0 ? m.creditMultiplier + 'x' : '') || m.billingDisplay || ''
              const ctx = m.contextWindow > 0 ? fmtCtx(m.contextWindow) : ''
              let displayLabel = String(m.label || '').trim()
              const baseParts = [m.shortName, rate, ctx].filter(Boolean)
              if (displayLabel) {
                const segs = displayLabel.split(/\s*·\s*/).filter(Boolean)
                const coreName = segs.length >= 2 ? segs.slice(1).filter((s) => !/^\d+(?:\.\d+)?x$/i.test(s)).join(' · ') : displayLabel
                if (coreName && coreName.toLowerCase() !== String(m.shortName || '').toLowerCase()) {
                  baseParts[0] = `${coreName} (${m.shortName})`
                }
              }
              const text = baseParts.join(' · ')
              return h('option', { key: m.id, value: m.id, title: m.label || m.id }, text)
            })))
      }
      const rLevels = Array.isArray(st.codexReasoningLevels) ? st.codexReasoningLevels : ['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent', 'max', 'minimal']
      const rDefaults = st.codexReasoningDefaults && typeof st.codexReasoningDefaults === 'object' ? st.codexReasoningDefaults : { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', ultra: 'high', persistent: 'high', max: 'high', minimal: 'low' }
      const rLabels = { low: L('low（低）', 'low'), medium: L('medium（中）', 'medium'), high: L('high（高）', 'high'), xhigh: L('xhigh（极高）', 'xhigh'), ultra: L('ultra（超高）', 'ultra'), persistent: L('persistent（持续）', 'persistent'), max: L('max（最大）', 'max'), minimal: L('minimal（极简）', 'minimal') }
      const customReasoningCount = Object.keys(reasoningMap || {}).length
      return h('div', { style: standalone ? undefined : { marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border, #e5e7eb)' } },
        h('div', { className: 'dmp-inline', style: { marginBottom: 6, flexWrap: 'wrap', gap: 8 } },
          h('strong', { style: { fontWeight: 600 } }, L('导入到 Codex（单 API 聚合全部供应商）', 'Import all providers into Codex (single API)')),
          h('span', { className: 'dmp-badge ' + (st.isActive ? 'ok' : (st.imported ? 'warn' : '')) },
            st.isActive ? L('已接入并设为默认', 'Active in Codex') : (st.imported ? L('已写入（未设默认）', 'Added') : L('未导入', 'Not imported')))),
        h('div', { className: 'dmp-note', style: { marginBottom: 8 } },
          L(`统一接口：${st.baseURL}（wire_api = "responses"，内置网关自动把 /v1/responses 转为各家 /chat/completions，含流式 SSE 与工具调用）· 已聚合 ${st.providersCount || 0} 家服务商 / ${st.modelsCount || 0} 个模型`,
            `Unified endpoint: ${st.baseURL} (wire_api = "responses")`)),
        lp?.systemProxyEnabled && !lp.noProxyOk ? h('div', { className: 'dmp-alert warn', style: { marginBottom: 8 } },
          L(`检测到 Windows 系统代理（${lp.systemProxyServer || '已开启'}），且用户环境变量 NO_PROXY 缺少 ${(lp.noProxyMissing || []).join('、')}；Codex 可能将 127.0.0.1 请求发给代理并报 502。可勾选下方选项或点「一键修复回环直连」。`,
            'Windows system proxy detected without loopback NO_PROXY.')) : null,
        lp?.noProxyOk ? h('div', { className: 'dmp-note', style: { marginTop: -4, marginBottom: 8 } },
          L(`本机回环直连：已配置（NO_PROXY=${lp.noProxy}）`, `Loopback direct: NO_PROXY=${lp.noProxy}`)) : null,
        st.codexAliasToDefault && st.codexDefaultModel ? h('div', { className: 'dmp-note', style: { marginTop: -4, marginBottom: 8 } },
          L(`Codex 无前缀模型重定向：已开启（如 gpt-6.3-astra → ${st.codexDefaultModel}；带前缀如 workbuddy/... 仍按原路由转发）`, `Unprefixed Codex requests redirected to ${st.codexDefaultModel}.`)) : null,
        st.previousProvider && st.isActive ? h('div', { className: 'dmp-note', style: { marginTop: -4, marginBottom: 8 } },
          L(`原 Codex 服务商「${st.previousProvider}」已保留，点击「恢复原 Codex 配置」可随时切回。`, `Previous provider "${st.previousProvider}" preserved.`)) : null,
        h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 8 } },
          h('span', { className: 'dmp-sub' }, L('默认模型：', 'Default model:')),
          renderProvModelPicker({ value: model, onChange: setModel, allowEmpty: false, minModelWidth: 220 }),
          h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: switchActive, onChange: (e) => setSwitchActive(e.target.checked) }),
            h('span', { className: 'dmp-sub' }, L('同时设为 Codex 当前默认服务商', 'Set as active Codex provider'))),
          h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: aliasToDefault, onChange: (e) => setAliasToDefault(e.target.checked) }),
            h('span', { className: 'dmp-sub' }, L('将未带 / 前缀的 Codex 模型（如 gpt-6.3-astra）重定向到上述默认模型', 'Redirect unprefixed Codex models to default'))),
          lp && !lp.noProxyOk && lp.platform === 'win32' ? h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: fixNoProxy, onChange: (e) => setFixNoProxy(e.target.checked) }),
            h('span', { className: 'dmp-sub' }, L('补全本机回环直连 NO_PROXY', 'Ensure loopback NO_PROXY'))) : null),
        h('div', { className: 'dmp-note', style: { marginTop: -4, marginBottom: 8 } },
          L('倍率说明：积分渠道（CodeArts / 网易有道龙虾 / WorkBuddy 等）展示官方积分倍率（已标倍率优先排前）；API Key 服务商（如阿里云百炼）按 Token 计费无积分倍率；WorkBuddy 国内站部分模型上游未下发倍率字段。',
            'Rate note: credit channels show official credit multipliers (rated first); API key providers are token-billed; some WorkBuddy CN models omit upstream multipliers.')),
        h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 6, marginBottom: 8 } },
          h('button', { className: 'dmp-btn primary', disabled: busy || !(st.models || []).length, onClick: () => void doImport() }, L('一键导入到 Codex', 'Import to Codex')),
          lp && !lp.noProxyOk && lp.platform === 'win32' ? h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void doFixNoProxy() }, L('一键修复回环直连', 'Fix loopback NO_PROXY')) : null,
          st.imported ? h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void doRestore() }, L('恢复原 Codex 配置', 'Restore Codex')) : null,
          h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void copyText(st.baseURL, L('已复制统一 API 地址：' + st.baseURL, 'Copied base URL.')) }, L('复制 API 地址', 'Copy Base URL')),
          h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void copyKey() }, L('复制网关 Key', 'Copy Key')),
          h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void copyText(st.snippet || '', L('已复制 Codex TOML 配置片段。', 'Copied TOML snippet.')) }, L('复制 TOML 配置', 'Copy TOML'))),
        h('div', { style: { marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--border, #e5e7eb)' } },
          h('div', { className: 'dmp-inline', style: { marginBottom: 6, flexWrap: 'wrap', gap: 8 } },
            h('strong', { style: { fontWeight: 600, fontSize: 13 } }, L('Codex 槽位映射', 'Codex slot mapping')),
            h('span', { className: 'dmp-badge ' + (mappedCount ? 'ok' : '') }, L(`已映射 ${mappedCount} 个槽位`, `${mappedCount} mapped`)),
            h('span', { className: 'dmp-sub' }, L('把 Codex 右下角下拉框里的槽位直接映射到插件内不同模型（保存后实时生效，优先于上方默认重定向）；思考强度滑块自动映射为 reasoning_effort（minimal/low→low、medium→medium、high/xhigh/ultra/persistent/max→high，上游不支持时自动降级重试）', 'Map Codex dropdown slots to plugin models and forward reasoning effort'))),
          slots.length ? h('div', { style: { display: 'grid', gap: 6, marginBottom: 8 } },
            slots.map((slot) => h('div', { key: slot.slug, className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 8 } },
              h('span', { style: { minWidth: 185, fontSize: 12.5 } },
                h('strong', { style: { fontWeight: 500 } }, slot.displayName || slot.slug),
                slot.displayName && slot.displayName !== slot.slug ? h('span', { className: 'dmp-sub', style: { marginLeft: 6 } }, slot.slug) : null),
              h('span', { className: 'dmp-sub' }, '→'),
              renderProvModelPicker({
                value: slotMap[slot.slug] || '',
                allowEmpty: true,
                emptyLabel: L('（跟随默认 / 不映射）', '(Follow default)'),
                minModelWidth: 200,
                onChange: (val) => {
                  setSlotMap((prev) => {
                    const next = { ...(prev || {}) }
                    if (val) next[slot.slug] = val
                    else delete next[slot.slug]
                    return next
                  })
                },
              }),
              slotMap[slot.slug] ? h('button', {
                type: 'button',
                className: 'dmp-btn sm',
                disabled: busy,
                onClick: () => setSlotMap((prev) => { const n = { ...(prev || {}) }; delete n[slot.slug]; return n }),
              }, L('清空', 'Clear')) : null)))
            : h('div', { className: 'dmp-note', style: { marginBottom: 8 } }, L('未检测到 Codex 模型缓存（models_cache.json），可手动添加槽位名。', 'No Codex slots found; add one manually.')),
          h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 6, marginBottom: 8 } },
            h('input', {
              className: 'dmp-input',
              style: { width: 190 },
              placeholder: L('自定义槽位名，如 gpt-5.6-sol', 'Custom slot slug'),
              value: customSlot,
              onChange: (e) => setCustomSlot(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') addCustomSlot() },
            }),
            h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: addCustomSlot }, L('添加槽位', 'Add slot')),
            h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: () => void saveSlotMap() }, L('保存槽位映射', 'Save slot map')),
            mappedCount ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void saveSlotMap({}) }, L('全部清空', 'Clear all')) : null)),
        h('div', { style: { marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--border, #e5e7eb)' } },
          h('div', { className: 'dmp-inline', style: { marginBottom: 6, flexWrap: 'wrap', gap: 8 } },
            h('strong', { style: { fontWeight: 600, fontSize: 13 } }, L('思考强度映射', 'Reasoning effort mapping')),
            h('span', { className: 'dmp-badge ' + (customReasoningCount ? 'ok' : '') }, customReasoningCount ? L(`自定义 ${customReasoningCount} 档`, `${customReasoningCount} custom`) : L('默认规则', 'Defaults')),
            h('span', { className: 'dmp-sub' }, L('可手动指定 Codex 各档思考强度透传给上游的值；兼容上游不支持该参数时仍会自动降级重试', 'Override how Codex reasoning.effort levels map upstream'))),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 6, marginBottom: 8 } },
            rLevels.map((lv) => {
              const defVal = rDefaults[lv] || 'medium'
              return h('div', { key: lv, className: 'dmp-inline', style: { gap: 6, justifyContent: 'space-between' } },
                h('span', { style: { fontSize: 12.5, minWidth: 100 } }, rLabels[lv] || lv),
                h('select', {
                  className: 'dmp-input',
                  style: { minWidth: 120, flex: '1 1 120px' },
                  'aria-label': L('思考强度映射 ' + lv, 'Reasoning effort ' + lv),
                  value: reasoningMap[lv] || '',
                  disabled: busy,
                  onChange: (e) => {
                    const val = e.target.value
                    setReasoningMap((prev) => {
                      const next = { ...(prev || {}) }
                      if (val) next[lv] = val
                      else delete next[lv]
                      return next
                    })
                  },
                },
                  h('option', { value: '' }, L(`默认（→ ${defVal}）`, `Default (→ ${defVal})`)),
                  h('option', { value: 'minimal' }, 'minimal'),
                  h('option', { value: 'low' }, 'low'),
                  h('option', { value: 'medium' }, 'medium'),
                  h('option', { value: 'high' }, 'high'),
                  h('option', { value: 'xhigh' }, 'xhigh'),
                  h('option', { value: 'off' }, L('不传参数（off）', 'Omit (off)'))))
            })),
          h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 6, marginBottom: 8 } },
            h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: () => void saveReasoningMap() }, L('保存思考强度映射', 'Save reasoning map')),
            customReasoningCount ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void saveReasoningMap({}) }, L('恢复默认映射', 'Reset defaults')) : null)),
        err ? h('div', { className: 'dmp-alert err' }, err) : null,
        msg ? h('div', { className: 'dmp-alert ok' }, msg) : null)
    }

    function EcosystemSyncCard () {
      const [st, setSt] = useState(null)
      const [model, setModel] = useState('smart/coding')
      const [showSnippets, setShowSnippets] = useState(false)
      const [busy, setBusy] = useState('')
      const [msg, setMsg] = useState('')
      const [err, setErr] = useState('')
      const load = useCallback(async () => {
        try {
          const r = await api('GET', '/ecosystem/status')
          setSt(r)
        } catch (e) { setErr(e.message) }
      }, [])
      useEffect(() => { void load() }, [load])
      const runTool = async (tool, action) => {
        setBusy(tool + ':' + action); setMsg(''); setErr('')
        try {
          if (action === 'sync') {
            const res = await api('POST', '/ecosystem/sync', { tool, model: model.trim() || 'smart/coding' })
            setMsg(L(`已将 ${tool} 接入本机网关（开箱即用，原配置已备份）${res?.autoEnabledSmartRouter ? '，已自动开启 smart/* 兜底路由' : ''}${res?.warning ? '；' + res.warning : ''}。`, `Synced ${tool} to local gateway.`))
          } else {
            await api('POST', '/ecosystem/unsync', { tool })
            setMsg(L(`已恢复 ${tool} 原有配置。`, `Restored ${tool} configuration.`))
          }
          await load()
        } catch (e) { setErr(e.message) }
        finally { setBusy('') }
      }
      const copyText = (txt) => {
        try {
          navigator?.clipboard?.writeText?.(String(txt || ''))
          setMsg(L('配置片段已复制到剪贴板。', 'Snippet copied.'))
        } catch { setMsg(L('请手动选中复制下方片段。', 'Select and copy below.')) }
      }
      const tools = Array.isArray(st?.tools) ? st.tools : []
      const snips = st?.snippets || null
      return h('section', { className: 'dmp-section', style: { marginTop: 12 } },
        h('div', { className: 'dmp-section-title' },
          h('span', null, L('全生态 AI 工具一键共享网关（Claude Code / Continue / Aider / Cline）', 'Share gateway with Claude Code / Continue / Aider / Cline')),
          h('span', { className: 'dmp-grow' }),
          h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void load() }, L('刷新', 'Refresh'))),
        h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
          h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
            h('span', { className: 'dmp-sub' }, L('默认写入模型：', 'Default model:')),
            h('input', { className: 'dmp-input', style: { maxWidth: 220 }, value: model, onChange: (e) => setModel(e.target.value), placeholder: 'smart/coding' }),
            h('span', { className: 'dmp-row-meta' }, st?.gatewayUrl || '')),
          tools.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('thead', null, h('tr', null,
              h('th', null, L('工具', 'Tool')),
              h('th', null, L('状态', 'Status')),
              h('th', null, L('配置文件', 'Config path')),
              h('th', null, L('操作', 'Action')))),
            h('tbody', null, tools.map((t) => h('tr', { key: t.id },
              h('td', { style: { fontWeight: 500 } }, t.label),
              h('td', null, h(Tag, { text: t.synced ? L('已接入', 'Synced') : L('未接入', 'Not synced'), tone: t.synced ? 'ok' : '' })),
              h('td', { className: 'dmp-sub' }, t.path),
              h('td', null, h('div', { className: 'dmp-inline', style: { gap: 6 } },
                h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: !!busy, onClick: () => void runTool(t.id, 'sync') }, L('一键接入', 'Sync')),
                (t.synced || t.hasBackup) ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runTool(t.id, 'unsync') }, L('恢复原配置', 'Restore')) : null))))))) : null,
          h('div', { className: 'dmp-inline', style: { gap: 8 } },
            h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setShowSnippets((v) => !v) },
              showSnippets ? L('收起 Cline / Cursor / 终端片段', 'Hide snippets') : L('查看 Cline / Roo / Cursor / 终端环境变量片段', 'Show Cline / Cursor / shell snippets'))),
          showSnippets && snips ? h('div', { style: { display: 'grid', gap: 8 } },
            h('div', null,
              h('div', { className: 'dmp-inline', style: { marginBottom: 4 } },
                h('span', { className: 'dmp-sub' }, 'Cline / Roo Code (JSON)'),
                h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => copyText(snips.clineRoo) }, L('复制', 'Copy'))),
              h('div', { className: 'dmp-pre' }, snips.clineRoo)),
            h('div', null,
              h('div', { className: 'dmp-inline', style: { marginBottom: 4 } },
                h('span', { className: 'dmp-sub' }, 'PowerShell'),
                h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => copyText(snips.powershell) }, L('复制', 'Copy'))),
              h('div', { className: 'dmp-pre' }, snips.powershell)),
            h('div', null,
              h('div', { className: 'dmp-inline', style: { marginBottom: 4 } },
                h('span', { className: 'dmp-sub' }, 'Bash / Zsh'),
                h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => copyText(snips.bash) }, L('复制', 'Copy'))),
              h('div', { className: 'dmp-pre' }, snips.bash))) : null,
          msg ? h('div', { className: 'dmp-alert ok', style: { margin: 0 } }, msg) : null,
          err ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, err) : null))
    }

    function CodexTab () {
      const [open, setOpen] = useState(true)
      return h('div', null,
        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' },
            h('span', null, L('导入到 Codex（单 API 聚合全部供应商）', 'Import to Codex (single API)')),
            h('span', { className: 'dmp-grow' }),
            h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开配置', 'Configure'))),
          open ? h('div', { className: 'dmp-section-body' }, h(CodexImportCard, { standalone: true })) : null),
        h(EcosystemSyncCard))
    }

