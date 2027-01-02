    /* ───────── 浏览器登录弹窗（本地浏览器 + 独立受控浏览器） ───────── */
    function BrowserLogin ({ ch, mode, defaultTarget = 'primary', onClose, onSaved }) {
      const meta = WEB_LOGIN[ch.id]
      const [url, setUrl] = useState(meta ? meta.url : '')
      const [targetSlot, setTargetSlot] = useState(defaultTarget === 'secondary' ? 'secondary' : 'primary')
      const [region, setRegion] = useState(meta?.regions?.[0]?.[0] || 'cn')
      const [label, setLabel] = useState('')
      const [vals, setVals] = useState({})
      const [err, setErr] = useState('')
      const [msg, setMsg] = useState('')
      const [captureMeta, setCaptureMeta] = useState(null)
      const [saving, setSaving] = useState(false)
      const [sess, setSess] = useState(null)
      const [busy, setBusy] = useState(false)
      const sessRef = useRef(null)
      sessRef.current = sess

      const closeSessRemote = useCallback((sObj) => {
        if (sObj && sObj.id) {
          void api('POST', '/channels/' + encodeURIComponent(ch.id) + '/web-login/auto/' + encodeURIComponent(sObj.id) + '/close', {}).catch(() => {})
        }
      }, [ch.id])

      useEffect(() => () => {
        if (sessRef.current) {
          closeSessRemote(sessRef.current)
          sessRef.current = null
        }
      }, [closeSessRemote])

      if (!meta) return null
      const first = meta.fields[0]
      const handleClose = () => {
        if (sessRef.current) { closeSessRemote(sessRef.current); sessRef.current = null }
        onClose()
      }
      const openLocal = () => {
        try {
          const targetUrl = region === 'ai' && ch.id === 'trae' && url === 'https://www.trae.cn' ? 'https://www.trae.ai' : (url || meta.url)
          openSafeUrl(targetUrl)
        } catch (e) { setErr(e.message) }
      }
      const pasteClip = async () => {
        try {
          const t = await navigator.clipboard.readText()
          if (t && first) {
            setVals((v) => ({ ...v, [first.key]: t.trim() }))
            setMsg(L('已从剪贴板读取（' + t.trim().length + ' 字符）。', 'Pasted from clipboard (' + t.trim().length + ' chars).'))
          } else {
            setMsg(L('剪贴板为空，请先复制凭据。', 'Clipboard is empty.'))
          }
        } catch { setErr(L('读不到剪贴板，请直接粘贴到输入框。', 'Cannot read clipboard; please paste manually.')) }
      }
      const startControlled = async () => {
        setErr(''); setCaptureMeta(null); setBusy(true); setMsg(L('正在唤起独立浏览器…', 'Launching a dedicated browser…'))
        if (sessRef.current) { closeSessRemote(sessRef.current); sessRef.current = null; setSess(null) }
        try {
          const targetUrl = region === 'ai' && ch.id === 'trae' && url === 'https://www.trae.cn' ? 'https://www.trae.ai' : (url || meta.url)
          const r = await api('POST', '/channels/' + encodeURIComponent(ch.id) + '/web-login/auto/start', { url: targetUrl })
          const s = (r && r.session) || r || {}
          if (!s.id) throw new Error(L('没有拿到浏览器会话。', 'No browser session returned.'))
          setSess(s)
          setMsg(L('独立浏览器已打开，请在窗口里完成登录后点「抓取凭据」。', 'Browser launched. Sign in there, then click Capture.'))
        } catch (e) { setErr(e.message); setMsg('') } finally { setBusy(false) }
      }
      const readLocal = async () => {
        setErr(''); setBusy(true); setMsg(L('正在读取本机浏览器 / 客户端登录态…', 'Reading local browser / client credentials…'))
        try {
          const raw = await api('POST', '/channel/action', { id: ch.id, action: 'read-local', region })
          const r = (raw && raw.data && typeof raw.data === 'object') ? raw.data : raw
          if (r && r.ok && r.fields && Object.keys(r.fields).length) {
            setVals((v) => ({ ...v, ...r.fields }))
            if (r.label && !/^(Edge|Chrome|Brave|Chromium)\s+(Default|Profile\s*\d+)$/i.test(String(r.label).trim()) && !label.trim()) setLabel(String(r.label))
            setMsg(L('已直接读取（' + (r.source || ch.label) + '），请核对后点「保存并启用」。', 'Loaded from ' + (r.source || ch.label) + '.'))
          } else {
            setMsg('')
            setErr((r && r.hint) || L('未在本机 Edge / Chrome 浏览器或客户端里检测到有效登录态，请使用「唤起浏览器登录」或手动粘贴。', 'No local browser/client credential found.'))
          }
        } catch (e) { setMsg(''); setErr(e.message) }
        finally { setBusy(false) }
      }
      const capture = async () => {
        if (!sess || !sess.id) return
        setErr(''); setBusy(true); setMsg(L('正在读取浏览器登录信息…', 'Reading browser session…'))
        try {
          const d = await api('POST', '/channels/' + encodeURIComponent(ch.id) + '/web-login/auto/' + encodeURIComponent(sess.id) + '/capture', {})
          setCaptureMeta(d)
          let filled = ''
          if (meta.cookieName && d?.cookieMap?.[meta.cookieName]) filled = d.cookieMap[meta.cookieName]
          else if (first && first.key === 'cookie' && d?.cookieHeader) filled = d.cookieHeader
          else filled = (d && (d.tokenGuess || d.cookieHeader)) || ''
          if (filled && first && ch.id !== 'codearts') setVals((v) => ({ ...v, [first.key]: filled }))
          else if (ch.id === 'codearts' && filled) setVals((v) => ({ ...v, token: v.token || filled }))
          setMsg(filled
            ? (ch.id === 'codearts'
              ? L('已检测到会话令牌；华为云 AK/SK 仍需在控制台「访问密钥」里创建并填入。', 'Session token detected; AK/SK still needs to be created in Access Keys.')
              : L('已抓取到凭据，请核对后点「保存并启用」。', 'Captured. Review and click Save & enable.'))
            : L('没抓到可用凭据（站点：' + ((d && d.host) || '?') + '）。请确认已登录并停留在登录后的页面再重试，或手动粘贴。', 'No credential found on ' + ((d && d.host) || '?') + '. Make sure you are signed in, then retry or paste manually.'))
        } catch (e) { setErr(e.message); setMsg('') } finally { setBusy(false) }
      }
      const save = async () => {
        setErr('')
        const method = targetSlot === 'secondary' && ch.id === 'xiaohuanxiong' ? 'slot2' : meta.method
        const body = { method }
        if (meta.hasRegion) body.region = region
        if (label.trim()) body.label = label.trim()
        for (const f of meta.fields) {
          const v = String(vals[f.key] || '').trim()
          const fl = tv(f.label)
          if (!v && !f.optional) { setErr(L('请填写「' + fl + '」', 'Please fill in ' + fl)); return }
          if (v) body[f.key] = v
        }
        setSaving(true)
        try {
          const endpoint = '/channels/' + encodeURIComponent(ch.id) + '/auth-methods/' + (targetSlot === 'secondary' ? 'secondary' : 'primary-method')
          await api('POST', endpoint, body)
          if (sessRef.current) { closeSessRemote(sessRef.current); sessRef.current = null }
          onSaved?.(); onClose()
        } catch (e) { setErr(e.message) } finally { setSaving(false) }
      }
      const title = (mode === 'local' ? L('本地浏览器登录 · ', 'Local browser sign-in · ') : L('唤起浏览器登录 · ', 'Dedicated browser sign-in · ')) + ch.label
      return h(Modal, { title, onClose: handleClose },
        h('p', { style: { margin: '0 0 10px', fontSize: 12, opacity: 0.82, lineHeight: 1.55 } }, tv(meta.hint)),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
          h('select', { className: 'dmp-select', style: { flex: '0 0 130px' }, value: targetSlot, onChange: (e) => setTargetSlot(e.target.value) },
            h('option', { value: 'primary' }, L('存为主用凭据', 'Save as primary')),
            h('option', { value: 'secondary' }, L('存为备用凭据', 'Save as secondary'))),
          meta.hasRegion ? h('select', { className: 'dmp-select', style: { flex: '0 0 160px' }, value: region, onChange: (e) => {
            const next = e.target.value
            setRegion(next)
            if (ch.id === 'trae') setUrl(next === 'ai' ? 'https://www.trae.ai' : 'https://www.trae.cn')
          } }, meta.regions.map(([rv, rl]) => h('option', { key: rv, value: rv }, tv(rl)))) : null,
          h('input', { className: 'dmp-input', style: { flex: '1 1 200px' }, value: label, placeholder: L('备注名（可选）', 'Label (optional)'), onChange: (e) => setLabel(e.target.value) })),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
          h('input', { className: 'dmp-input', value: url, onChange: (e) => setUrl(e.currentTarget.value), placeholder: meta.url, style: { flex: '1 1 240px' } }),
          mode === 'local'
            ? h('button', { type: 'button', className: 'dmp-btn primary', onClick: openLocal }, L('打开登录页', 'Open login page'))
            : h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void startControlled() }, sess ? L('重新唤起', 'Relaunch') : L('唤起浏览器', 'Launch browser'))),
        mode === 'local'
          ? h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 } },
            h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void readLocal() }, L('直接读取', 'Read local')),
            h('button', { type: 'button', className: 'dmp-btn', onClick: () => void pasteClip() }, L('读剪贴板', 'Paste clipboard')),
            h('span', { style: { opacity: 0.72, fontSize: 12 } }, '直接读取本机 Edge / Chrome 浏览器登录态（未命中时回退读取本机客户端凭据）；也可复制后点「读剪贴板」。'))
          : h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 } },
            h('button', { type: 'button', className: 'dmp-btn', disabled: busy || !sess, onClick: () => void capture() }, L('抓取凭据', 'Capture credential')),
            h('span', { style: { opacity: 0.72, fontSize: 12 } }, L('独立临时浏览器窗口，不动你日常浏览器的登录态。', 'Isolated temporary profile.'))),
        msg ? h('div', { className: 'dmp-alert ok', style: { color: '#166534' } }, msg) : null,
        captureMeta ? h('div', { style: { fontSize: 11, opacity: 0.72, marginBottom: 8 } },
          L('站点：', 'Host: ') + (captureMeta.host || '—') +
          ' · Cookie: ' + ((captureMeta.cookieNames || []).join(', ') || L('无', 'none')) +
          ((captureMeta.storageKeys || []).length ? ' · Storage: ' + captureMeta.storageKeys.join(', ') : '')) : null,
        meta.fields.map((f) => h('div', { key: f.key, style: { marginBottom: 8 } },
          h('div', { style: { fontSize: 12, opacity: 0.78, marginBottom: 4 } }, tv(f.label)),
          f.multiline
            ? h('textarea', { className: 'dmp-textarea', rows: 3, value: vals[f.key] || '', placeholder: f.placeholder || '', onChange: (e) => setVals((v) => ({ ...v, [f.key]: e.currentTarget.value })) })
            : h('input', { className: 'dmp-input', type: f.secret ? 'password' : 'text', value: vals[f.key] || '', placeholder: f.placeholder || '', onChange: (e) => setVals((v) => ({ ...v, [f.key]: e.currentTarget.value })) }))),
        err ? h('div', { className: 'dmp-alert err', role: 'alert' }, err) : null,
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 } },
          h('button', { type: 'button', className: 'dmp-btn', disabled: saving, onClick: handleClose }, L('取消', 'Cancel')),
          h('button', { type: 'button', className: 'dmp-btn primary', disabled: saving, onClick: () => void save() }, saving ? L('保存中…', 'Saving…') : L('保存并启用', 'Save & enable'))))
    }

    /* ───────── 凭据槽位卡片（支持全部 API / Engine / Channel 一主一备） ───────── */
    function channelFieldSpecs (channelId, method) {
      if (!method || method.startsWith('local_') || method === 'scan_cookie') return []
      if (channelId === 'trae') {
        return [
          { key: 'accessToken', label: 'Access Token / JWT', secret: true, multiline: true },
          { key: 'deviceId', label: L('设备 ID（可选）', 'Device ID (optional)'), optional: true },
        ]
      }
      if (channelId === 'codearts') {
        return [
          { key: 'accessKeyId', label: 'Access Key ID' },
          { key: 'secretAccessKey', label: 'Secret Access Key', secret: true },
          { key: 'token', label: L('Security Token（可选）', 'Security Token (optional)'), secret: true, optional: true },
        ]
      }
      if (channelId === 'qoder') return [{ key: 'pat', label: 'PAT', secret: true, multiline: true }]
      if (channelId === 'officeace' || channelId === 'doubao') return [{ key: 'cookie', label: 'Cookie', secret: true, multiline: true }]
      if (channelId === 'xiaohuanxiong') return [{ key: 'token', label: 'xhx_token', secret: true, multiline: true }]
      if (channelId === 'meoo') {
        return [
          { key: 'token', label: 'Access Token', secret: true, multiline: true },
          { key: 'baseUrl', label: L('官方地址（可选，默认 https://meoo.com）', 'Base URL (optional)'), optional: true, placeholder: 'https://meoo.com' },
        ]
      }
      if (channelId === 'qwenwork') {
        return [
          { key: 'token', label: 'Access Token', secret: true, multiline: true },
          { key: 'apiOrigin', label: L('API 地址（可选，默认 https://gateway.qwenwork.cn）', 'API Origin (optional)'), optional: true, placeholder: 'https://gateway.qwenwork.cn' },
          { key: 'deviceId', label: L('设备 ID（可选）', 'Device ID (optional)'), optional: true },
        ]
      }
      if (channelId === 'lobsterai') {
        return [
          { key: 'token', label: 'Access Token', secret: true, multiline: true },
          { key: 'refreshToken', label: L('Refresh Token（可选）', 'Refresh Token (optional)'), secret: true, optional: true, multiline: true },
          { key: 'apiOrigin', label: L('API 地址（可选，默认 https://lobsterai-server.youdao.com）', 'API Origin (optional)'), optional: true, placeholder: 'https://lobsterai-server.youdao.com' },
        ]
      }
      return [{ key: 'token', label: 'Token', secret: true, multiline: true }]
    }

    function AccountSlot ({ id, slot, slotId, active, kind, busy, officialUrl, allowEmptyKey, allowLoopback, onSave, onSwitch, onClear, onOAuth, onImportOAuth }) {
      const options = (slot?.availableMethods || []).filter((o) => o && typeof o.method === 'string')
      const [expanded, setExpanded] = useState(false)
      const [method, setMethod] = useState(slot?.method || options[0]?.method || '')
      const [secret, setSecret] = useState('')
      const [base, setBase] = useState('')
      const [label, setLabel] = useState('')
      const [region, setRegion] = useState(slot?.region || (id === 'trae' || id === 'qoder' ? 'cn' : ''))
      const [chVals, setChVals] = useState({})
      const [oauthJson, setOauthJson] = useState('')
      const [showImport, setShowImport] = useState(false)
      const fileRef = useRef(null)

      useEffect(() => {
        setMethod(slot?.method || options[0]?.method || '')
        if (slot?.region) setRegion(slot.region)
      }, [slot?.method, slot?.region])

      const isChannel = kind === 'channel'
      const isAutoChannel = isChannel && (method.startsWith('local_') || method === 'scan_cookie')
      const isSourceKey = !isChannel && ['key', 'apikey', 'token', 'remote'].includes(method)
      const isSourceOAuth = !isChannel && method === 'oauth'
      const isLocalNoKey = !isChannel && (method === 'local' || method === 'vault')
      const chFields = isChannel ? channelFieldSpecs(id, method) : []

      const configured = slot?.configured === true
      const isActive = active === slotId
      const title = slotId === 'primary' ? L('主用凭据', 'Primary credential') : L('备用凭据', 'Secondary credential')
      const safeOfficialUrl = typeof officialUrl === 'string' && /^https?:\/\//i.test(officialUrl) ? officialUrl : ''
      const showOfficialBtn = !!safeOfficialUrl && (slotId === 'primary' || (expanded && isSourceKey))
      const officialLabel = isChannel
        ? L('官方 API / 文档', 'Official docs')
        : (kind === 'apikey' || kind === 'opencode' ? L('官方 API 页面', 'Official API page') : L('打开官网', 'Official site'))

      const submitSource = () => {
        if (isLocalNoKey) {
          onSave(slotId, { method }).then((ok) => { if (ok) setExpanded(false) })
          return
        }
        const body = { method, key: secret.trim() }
        if (base.trim()) body.baseUrl = base.trim()
        else if (slot?.baseUrl && method === 'remote') body.baseUrl = slot.baseUrl
        if (label.trim()) body.label = label.trim()
        onSave(slotId, body).then((ok) => {
          if (ok) { setSecret(''); setBase(''); setLabel(''); setExpanded(false) }
        })
      }

      const submitChannel = () => {
        const body = { method }
        if (label.trim()) body.label = label.trim()
        if (id === 'trae' || id === 'qoder') body.region = region || 'cn'
        if (!isAutoChannel) {
          for (const f of chFields) {
            const v = String(chVals[f.key] || '').trim()
            if (v) body[f.key] = v
          }
        }
        onSave(slotId, body).then((ok) => {
          if (ok) { setChVals({}); setLabel(''); setExpanded(false) }
        })
      }

      const submitImport = () => {
        const txt = oauthJson.trim()
        if (!txt) return
        onImportOAuth(txt, label.trim()).then((ok) => {
          if (ok) { setOauthJson(''); setShowImport(false); setExpanded(false) }
        })
      }

      const pickJsonFile = (ev) => {
        const file = ev.target.files && ev.target.files[0]
        if (!file) return
        const reader = new FileReader()
        reader.onload = () => setOauthJson(String(reader.result || ''))
        reader.readAsText(file)
      }

      const chMissingRequired = isChannel && !isAutoChannel && chFields.some((f) => !f.optional && !String(chVals[f.key] || '').trim())
      const srcMissingRequired = isSourceKey && ((method !== 'remote' && !allowEmptyKey && !secret.trim()) || ((method === 'remote' || allowLoopback) && !(base.trim() || slot?.baseUrl)))

      return h('div', { className: 'dmp-slot-card' + (isActive ? ' active' : '') },
        h('div', { className: 'dmp-slot-head' },
          h('b', { style: { fontSize: 13 } }, title),
          h('span', { className: 'dmp-grow' }),
          isActive ? h(Tag, { text: L('当前生效', 'Active'), tone: 'accent' }) : h(Tag, { text: L('未启用', 'Standby') }),
          h(Tag, { text: configured ? L('已配置', 'Configured') : L('未配置', 'Not set'), tone: configured ? 'ok' : 'warn' })),
        h('dl', { className: 'dmp-slot-rows' },
          h('dt', null, L('登录方式', 'Method')), h('dd', null, slot?.methodLabel || '—'),
          h('dt', null, L('账户 / 凭据', 'Account')), h('dd', null, slot?.maskedAccount || slot?.maskedKey || '—'),
          slot?.region ? [h('dt', { key: 'rl' }, L('区域', 'Region')), h('dd', { key: 'rv' }, regionLabel(slot.region))] : null,
          slot?.baseUrl ? [h('dt', { key: 'bl' }, L('地址', 'Endpoint')), h('dd', { key: 'bv' }, slot.baseUrl)] : null,
          h('dt', null, L('验证记录', 'Verified')), h('dd', null, slot?.verifiedAt ? fmtTime(slot.verifiedAt) : L('暂无记录', 'Not recorded'))),
        slot?.detail ? h('p', { className: 'dmp-note', style: { margin: 0 } }, slot.detail) : null,
        h('div', { className: 'dmp-detail-actions', style: { marginTop: 'auto', paddingTop: 4 } },
          isActive
            ? h(Tag, { text: L('正在使用', 'In use'), tone: 'ok' })
            : h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy || !configured, onClick: () => onSwitch(slotId) }, L('切换至此账户', 'Use this slot')),
          options.length ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => setExpanded((v) => !v) }, expanded ? L('收起配置', 'Hide') : (configured ? L('修改 / 换方式', 'Edit') : L('配置凭据', 'Configure'))) : null,
          showOfficialBtn ? h('button', { type: 'button', className: 'dmp-btn sm', title: safeOfficialUrl, onClick: () => { try { openSafeUrl(safeOfficialUrl) } catch { /* ignore */ } } }, officialLabel) : null,
          slotId === 'secondary' && configured ? h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: busy, onClick: onClear }, L('移除备用', 'Remove')) : null),
        expanded ? h('div', { className: 'dmp-slot-drawer' },
          h('label', null, L('登录方式', 'Method'),
            h('select', { className: 'dmp-select', value: method, disabled: busy, onChange: (e) => { setMethod(e.target.value); setSecret(''); setBase(''); setChVals({}) } },
              options.map((o) => h('option', { key: o.method, value: o.method }, o.label || o.method)))),
          h('label', null, L('备注名（可选）', 'Label (optional)'),
            h('input', { className: 'dmp-input', value: label, placeholder: slot?.label || '', disabled: busy, onChange: (e) => setLabel(e.target.value) })),
          isChannel ? h(React.Fragment, null,
            (id === 'trae' || id === 'qoder') && !isAutoChannel ? h('label', null, L('站点区域', 'Region'),
              h('select', { className: 'dmp-select', value: region || 'cn', disabled: busy, onChange: (e) => setRegion(e.target.value) },
                h('option', { value: 'cn' }, L('国内站', 'China')),
                h('option', { value: id === 'trae' ? 'ai' : 'global' }, L('国际站', 'Global')))) : null,
            chFields.map((f) => h('label', { key: f.key }, f.label,
              f.secret
                ? h(SecretInput, { value: chVals[f.key] || '', placeholder: f.placeholder || '', disabled: busy, multiline: f.multiline, onChange: (e) => setChVals((v) => ({ ...v, [f.key]: e.target.value })) })
                : h('input', { className: 'dmp-input', value: chVals[f.key] || '', placeholder: f.placeholder || '', disabled: busy, onChange: (e) => setChVals((v) => ({ ...v, [f.key]: e.target.value })) }))),
            h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy || chMissingRequired, onClick: submitChannel },
              isAutoChannel ? L('切回本机自动读取', 'Switch to local auto-read') : L('保存渠道凭据', 'Save credential'))) : null,
          !isChannel && isSourceKey ? h(React.Fragment, null,
            h('label', null, allowEmptyKey ? L('API Key / 令牌（免 Key 服务可留空）', 'API key / token (optional for no-key service)') : L('API Key / 令牌（不回显已有密钥）', 'API key / token'),
              h(SecretInput, { value: secret, placeholder: allowEmptyKey ? L('免 Key（可留空）', 'Optional (leave empty)') : '', disabled: busy, onChange: (e) => setSecret(e.target.value) })),
            h('label', null, allowLoopback ? L('本机代理地址（必填，绝不自动扫端口）', 'Local proxy endpoint (required, never auto-scanned)') : L('接口地址（可选；远程兼容服务必填）', 'Endpoint (required for remote)'),
              h('input', { className: 'dmp-input', value: base, placeholder: slot?.baseUrl || (allowLoopback ? 'http://127.0.0.1:8317/v1' : 'https://…'), disabled: busy, onChange: (e) => setBase(e.target.value) })),
            h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy || srcMissingRequired, onClick: submitSource }, L('验证并保存', 'Verify & save'))) : null,
          !isChannel && isLocalNoKey ? h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: submitSource }, L('切换为此方式', 'Switch to this method')) : null,
          isSourceOAuth ? h('div', { style: { display: 'grid', gap: 6 } },
            h('div', { className: 'dmp-detail-actions' },
              h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => onOAuth(slotId) }, slotId === 'secondary' ? L('发起备用网页授权', 'Start secondary OAuth') : L('发起网页授权', 'Start OAuth')),
              slotId === 'secondary' ? h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => setShowImport((v) => !v) }, L('导入 OAuth JSON', 'Import OAuth JSON')) : null),
            showImport && slotId === 'secondary' ? h('div', { style: { display: 'grid', gap: 6 } },
              h('div', { className: 'dmp-inline' },
                h('input', { ref: fileRef, type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: pickJsonFile }),
                h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => fileRef.current && fileRef.current.click() }, L('选择 JSON 文件', 'Choose JSON file'))),
              h('textarea', { className: 'dmp-textarea', rows: 4, value: oauthJson, placeholder: L('粘贴包含 access_token / refresh_token 的 OAuth JSON…', 'Paste OAuth JSON…'), onChange: (e) => setOauthJson(e.target.value) }),
              h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy || !oauthJson.trim(), onClick: submitImport }, L('导入并保存为备用', 'Import as secondary'))) : null) : null) : null)
    }

    /* ───────── OAuth 授权会话面板（设备码 + 回调粘贴完整支持） ───────── */
    function OAuthSessionCard ({ session, busy, onCheck, onSubmitCallback, onCancel }) {
      const [paste, setPaste] = useState('')
      if (!session) return null
      const statusTone = session.status === 'ok' ? 'ok' : (session.status === 'error' || session.status === 'cancelled' ? 'bad' : 'accent')
      return h('div', { className: 'dmp-oauth-box' },
        h('div', { className: 'dmp-inline' },
          h('strong', null, session.secondary ? L('备用 OAuth 授权进行中', 'Secondary OAuth session') : L('OAuth 网页授权进行中', 'OAuth session')),
          h(Tag, { text: session.status || 'pending', tone: statusTone }),
          h('span', { className: 'dmp-grow' }),
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: onCheck }, L('查询状态', 'Check')),
          h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: busy, onClick: onCancel }, L('取消', 'Cancel'))),
        session.instructions ? h('p', { className: 'dmp-note', style: { margin: 0 } }, session.instructions) : null,
        session.userCode ? h('div', { className: 'dmp-inline' },
          h('span', { className: 'dmp-sub' }, L('设备授权码：', 'Device code:')),
          h('span', { className: 'dmp-code-pill' }, session.userCode),
          h(CopyBtn, { text: session.userCode, label: L('复制授权码', 'Copy code') })) : null,
        session.url ? h('div', { className: 'dmp-inline' },
          h('button', { type: 'button', className: 'dmp-btn primary sm', onClick: () => { try { openSafeUrl(session.url) } catch { /* ignore */ } } }, L('再次打开授权页', 'Open auth page')),
          h('span', { className: 'dmp-row-meta', style: { overflowWrap: 'anywhere' } }, session.url)) : null,
        session.needsPaste ? h('div', { style: { display: 'grid', gap: 6 } },
          h('input', {
            className: 'dmp-input',
            value: paste,
            placeholder: session.pasteAny
              ? L('粘贴授权码或完整跳转链接…', 'Paste code or redirect URL…')
              : L('粘贴包含 code= 的完整回调链接（如 http://localhost:…）', 'Paste full redirect URL containing code=…'),
            onChange: (e) => setPaste(e.target.value),
          }),
          h('div', { className: 'dmp-inline' },
            h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy || !paste.trim(), onClick: () => onSubmitCallback(paste.trim()).then((ok) => { if (ok) setPaste('') }) }, L('提交授权回调', 'Submit callback')))) : null,
        session.error ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, session.error) : null)
    }

    /* ───────── 详情页 · 账号 / 登录 ───────── */
    function LoginPane ({ id, kind, onChanged, info, reloadVersion }) {
      const [am, setAm] = useState(null)
      const [msg, setMsg] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [reloadKey, setReloadKey] = useState(0)
      const [session, setSession] = useState(null)
      const [webMode, setWebMode] = useState('')
      const [acct, setAcct] = useState(null)
      const [quota, setQuota] = useState(null)
      const [quotaBusy, setQuotaBusy] = useState(false)
      const [pendingConfirm, setPendingConfirm] = useState(null)
      const path = '/' + (kind === 'channel' ? 'channels' : 'sources') + '/' + encodeURIComponent(id) + '/auth-methods'
      const ch = CHANNEL_MAP[id]

      useEffect(() => {
        let alive = true
        setError('')
        api('GET', path).then((r) => { if (alive) setAm(r) }).catch((e) => { if (alive) setError(e.message) })
        if (kind === 'channel') {
          api('POST', '/channel/load', { id }).then((r) => { if (alive) setAcct(r) }).catch(() => {})
        } else {
          api('GET', '/sources/' + encodeURIComponent(id) + '/quota' + (reloadKey > 0 ? '?refresh=1' : '')).then((r) => { if (alive) setQuota(r) }).catch(() => {})
        }
        return () => { alive = false }
      }, [path, reloadKey, reloadVersion, id, kind])

      const refreshQuota = async () => {
        if (quotaBusy || kind === 'channel') return
        setQuotaBusy(true)
        try {
          const r = await api('GET', '/sources/' + encodeURIComponent(id) + '/quota?refresh=1')
          setQuota(r)
        } catch { /* keep old quota */ }
        finally { setQuotaBusy(false) }
      }

      // OAuth 会话自动轮询
      useEffect(() => {
        if (!session || !session.id || session.status !== 'pending') return undefined
        let alive = true
        const timer = setInterval(async () => {
          try {
            const next = await api('GET', '/login/' + encodeURIComponent(session.id))
            if (!alive) return
            setSession((prev) => ({ ...(prev || {}), ...next }))
            if (next.status === 'ok') {
              setMsg(next.secondarySaved ? L('备用 OAuth 账号已保存。', 'Secondary OAuth account saved.') : L('网页授权登录成功。', 'OAuth sign-in complete.'))
              setReloadKey((k) => k + 1); onChanged?.()
            } else if (next.status === 'error' || next.status === 'cancelled') {
              if (next.error) setError(next.error)
            }
          } catch { /* retry next tick */ }
        }, 2500)
        return () => { alive = false; clearInterval(timer) }
      }, [session?.id, session?.status, onChanged])

      const run = async (fn, success, refresh = true) => {
        if (busy) return false
        setBusy(true); setError(''); setMsg('')
        try {
          await fn()
          if (success) setMsg(success)
          if (refresh) { setReloadKey((k) => k + 1); onChanged?.() }
          return true
        } catch (e) { setError(e.hint ? `${e.message}（${e.hint}）` : e.message); return false }
        finally { setBusy(false) }
      }

      const saveSlot = (slotId, body) => run(
        () => api('POST', path + (slotId === 'primary' ? '/primary-method' : '/secondary'), body),
        L('凭据已保存，正在刷新状态…', 'Credential saved; reloading…'),
      )
      const switchSlot = (slotId) => run(
        () => api('POST', path + '/active', { active: slotId }),
        L('已切换生效槽位。', 'Switched active slot.'),
      )
      const clearSecondary = () => {
        setPendingConfirm({
          title: L('移除备用凭据', 'Remove backup credential'),
          message: L('确定移除当前备用凭据？移除后只保留主用凭据。', 'Remove the backup credential?'),
          confirmText: L('确认移除', 'Remove'),
          onConfirm: () => {
            setPendingConfirm(null)
            void run(() => api('POST', path + '/secondary/logout', {}), L('已移除备用凭据。', 'Secondary removed.'))
          },
        })
      }
      const startOAuth = (slotId) => run(async () => {
        const endpoint = slotId === 'secondary'
          ? '/sources/' + encodeURIComponent(id) + '/auth-methods/secondary/oauth'
          : '/sources/' + encodeURIComponent(id) + '/login'
        const r = await api('POST', endpoint, {})
        if (!r?.login?.id || !r.login.url) throw new Error(L('未返回有效授权会话。', 'No authorization session returned.'))
        setSession({ ...r.login, secondary: slotId === 'secondary' })
        try { openSafeUrl(r.login.url) } catch { /* ignore */ }
      }, L('已发起官方授权，请完成登录。', 'Authorization started.'), false)
      const importOAuth = (content, label) => run(
        () => api('POST', '/sources/' + encodeURIComponent(id) + '/auth-methods/secondary/oauth-import', { content, label }),
        L('备用 OAuth JSON 已导入。', 'Secondary OAuth JSON imported.'),
      )
      const checkSession = () => run(async () => {
        const r = await api('GET', '/login/' + encodeURIComponent(session.id))
        setSession((prev) => ({ ...(prev || {}), ...r }))
        if (r.status === 'ok') { setReloadKey((k) => k + 1); onChanged?.() }
        if (r.status === 'error') throw new Error(r.error || L('授权失败或已过期。', 'Authorization failed or expired.'))
      }, L('已刷新授权状态。', 'Authorization status updated.'), false)
      const submitCallback = (redirectUrl) => run(async () => {
        const r = await api('POST', '/login/' + encodeURIComponent(session.id) + '/callback', { redirectUrl })
        setSession((prev) => ({ ...(prev || {}), ...r }))
        if (r.status === 'ok') { setReloadKey((k) => k + 1); onChanged?.() }
      }, L('授权回调已提交，正在更新状态…', 'Callback submitted.'), false)
      const cancelOAuth = () => run(async () => {
        await api('DELETE', '/login/' + encodeURIComponent(session.id))
        setSession(null)
      }, L('已取消授权。', 'Authorization cancelled.'), false)

      const accKeyOf = (a) => ((a.region === 'ai' || a.region === 'intl') ? 'global' : (a.region || 'cn')) + '::' + a.id
      const setAccounts = (nextKeys, note) => run(async () => {
        await api('POST', '/channel/action', { id, action: 'set-accounts', accounts: nextKeys })
      }, note || L('已更新使用账号设置，正在重新读取…', 'Account selection updated; reloading…'), true)
      const toggleAccount = (a) => {
        const cur = new Set(accList.filter((x) => x.active).map(accKeyOf))
        const k = accKeyOf(a)
        if (cur.has(k)) cur.delete(k)
        else cur.add(k)
        return setAccounts(Array.from(cur))
      }
      const handleAddAccount = () => {
        const ext = findExternalChannelSettingsItem(id)
        if (ext && typeof ext.click === 'function') {
          ext.click()
          return
        }
        if (WEB_LOGIN[id]) {
          setWebMode('local')
          return
        }
        setMsg(L('请在下方「一主一备凭据」中配置新账号凭据。', 'Add credentials in the Primary / Secondary panel below.'))
      }
      const removeAccount = (a) => {
        const regText = a.region ? `（${regionLabel(a.region)}）` : ''
        setPendingConfirm({
          title: L('删除账号确认', 'Delete account'),
          message: L(`确定删除账号「${a.name}」${regText}？删除前会自动备份原文件（或仅在本插件内隐藏），不影响其他账号。`, `Remove account "${a.name}"? A backup is kept.`),
          confirmText: L('确认删除', 'Delete'),
          onConfirm: () => {
            setPendingConfirm(null)
            if (a.sourceSlot === 'secondary' || a.sourceSlot === 'primary' || /^manual-|^xhx-|^doubao-/.test(String(a.id || ''))) {
              const isSec = a.sourceSlot === 'secondary' || (!a.sourceSlot && (active === 'secondary' || String(a.id).endsWith('-secondary')))
              if (isSec) {
                void run(() => api('POST', path + '/secondary/logout', {}), L('已移除浏览器/手动备用账号。', 'Removed manual secondary account.'))
              } else {
                const defMethod = (am?.primary?.availableMethods || []).find((m) => m?.method && (m.method.startsWith('local_') || m.method === 'scan_cookie'))
                if (defMethod) {
                  void run(() => api('POST', path + '/primary-method', { method: defMethod.method }), L('已移除浏览器/手动主账号并切回本机自动读取。', 'Removed manual account.'))
                } else {
                  void run(() => api('POST', '/channel/action', { id, action: 'remove-account', accountId: a.id, region: a.region || 'cn' }), L('已移除账号。', 'Account removed.'))
                }
              }
              return
            }
            void run(
              () => api('POST', '/channel/action', { id, action: 'remove-account', accountId: a.id, region: a.region || 'cn' }),
              L('已删除账号「' + a.name + '」（已自动备份原文件）。', 'Account removed.'),
              true,
            )
          },
        })
      }

      const active = am?.active === 'secondary' ? 'secondary' : 'primary'
      const activeSlot = am?.[active]
      const creditNum = info?.credits?.amount ?? (typeof info?.credits === 'number' ? info.credits : null) ?? (kind === 'channel' ? channelCredit(acct) : null)
      const statusText = !am ? L('读取中…', 'Loading…')
        : kind === 'channel'
          ? (info?.loggedIn === true ? L('已登录', 'Signed in') : info?.loggedIn === false ? L('未登录', 'Signed out') : L('待检测', 'Pending'))
          : activeSlot?.configured ? L('已配置', 'Configured') : L('未配置', 'Not set')
      const regions = kind === 'channel' ? channelRegionsSummary(acct) : []
      const accList = kind === 'channel' ? channelAccounts(acct) : []

      const section = (title, extra, ...children) => h('section', { className: 'dmp-section' },
        h('div', { className: 'dmp-section-title' }, h('span', null, title), h('span', { className: 'dmp-grow' }), extra),
        h('div', { className: 'dmp-section-body' }, ...children))

      const creditExpiry = kind === 'channel' ? channelCreditExpiry(acct, info?.credits) : null
      const expiryColor = creditExpiry?.hoursLeft != null
        ? (creditExpiry.hoursLeft <= 24 ? 'var(--dmp-bad)' : creditExpiry.hoursLeft <= 168 ? 'var(--dmp-warn)' : undefined)
        : undefined
      const fmtMoney = (amt, cur) => {
        if (amt == null || !Number.isFinite(Number(amt))) return '—'
        const sym = cur === 'CNY' ? '¥' : cur === 'USD' ? '$' : ''
        return sym + Number(amt).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + (sym ? '' : (cur ? ' ' + cur : ''))
      }
      const statItems = [
        { lb: L('登录状态', 'Status'), val: statusText },
        { lb: L('生效槽位', 'Active slot'), val: active === 'secondary' ? L('备用', 'Secondary') : L('主用', 'Primary') },
        { lb: L('登录方式', 'Method'), val: activeSlot?.methodLabel || '—' },
        { lb: L('账号数量', 'Accounts'), val: fmt(info?.accounts ?? (accList.length || (activeSlot?.configured ? 1 : 0))) },
        { lb: L('可用模型', 'Models'), val: fmt(info?.models) },
        { lb: L('剩余积分', 'Credits'), val: creditNum != null ? fmt(creditNum) : '—' },
      ]
      if (creditExpiry && (creditExpiry.amount != null || creditExpiry.expiryMs > 0)) {
        statItems.push({
          lb: L('即将到期积分', 'Expiring credits'),
          val: creditExpiry.amount != null ? fmt(creditExpiry.amount) : '—',
          color: expiryColor,
          title: creditExpiry.tooltip || '',
        })
        statItems.push({
          lb: L('到期时间', 'Expires at'),
          val: creditExpiry.expiryMs > 0 ? formatExpiryShort(creditExpiry.expiryMs) : '—',
          color: expiryColor,
          title: creditExpiry.tooltip || '',
        })
      }
      if (kind !== 'channel' && quota) {
        if (quota.balance != null) {
          const tipParts = []
          if (quota.cashBalance != null) tipParts.push(L(`充值余额 ${fmtMoney(quota.cashBalance, quota.currency)}`, `Cash ${fmtMoney(quota.cashBalance, quota.currency)}`))
          if (quota.voucherBalance != null) tipParts.push(L(`赠送/代金券 ${fmtMoney(quota.voucherBalance, quota.currency)}`, `Grant ${fmtMoney(quota.voucherBalance, quota.currency)}`))
          if (quota.limit != null) tipParts.push(L(`上限 ${fmtMoney(quota.limit, quota.currency)}`, `Limit ${fmtMoney(quota.limit, quota.currency)}`))
          if (quota.used != null) tipParts.push(L(`已用 ${fmtMoney(quota.used, quota.currency)}`, `Used ${fmtMoney(quota.used, quota.currency)}`))
          statItems.push({
            lb: L('账户余额', 'Balance'),
            val: fmtMoney(quota.balance, quota.currency),
            title: tipParts.join(' · ') || quota.note || '',
          })
        } else if (quota.isFreeTier) {
          statItems.push({
            lb: L('套餐层级', 'Tier'),
            val: L('免费层级', 'Free tier'),
            title: quota.note || '',
          })
        }
        const rl = quota.rateLimit
        if (rl?.remainingRequests != null) {
          statItems.push({
            lb: L('剩余请求次数', 'Remaining reqs'),
            val: `${fmt(rl.remainingRequests)}${rl.limitRequests != null ? ' / ' + fmt(rl.limitRequests) : ''}${rl.resetRequests ? `（${rl.resetRequests} 后重置）` : ''}`,
            title: rl.updatedAt ? L(`捕获于 ${new Date(rl.updatedAt).toLocaleTimeString()}`, `Captured ${new Date(rl.updatedAt).toLocaleTimeString()}`) : '',
          })
        }
        if (rl?.remainingTokens != null) {
          statItems.push({
            lb: L('剩余 Token 额度', 'Remaining tokens'),
            val: `${fmt(rl.remainingTokens)}${rl.limitTokens != null ? ' / ' + fmt(rl.limitTokens) : ''}${rl.resetTokens ? `（${rl.resetTokens} 后重置）` : ''}`,
            title: rl.updatedAt ? L(`捕获于 ${new Date(rl.updatedAt).toLocaleTimeString()}`, `Captured ${new Date(rl.updatedAt).toLocaleTimeString()}`) : '',
          })
        }
      }
      const quotaNote = (kind !== 'channel' && quota)
        ? (quota.error ? L(`余额查询失败：${quota.error}`, `Balance error: ${quota.error}`) : (quota.note || ''))
        : ''

      return h('div', { className: 'dmp-account-page' },
        section(L('状态与用量', 'Status & usage'),
          h('div', { className: 'dmp-inline', style: { gap: 6 } },
            kind !== 'channel' && quota?.supported ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: quotaBusy, onClick: () => void refreshQuota() }, quotaBusy ? L('查询中…', 'Checking…') : L('查余额', 'Check balance')) : null,
            h(Tag, { text: active === 'secondary' ? L('当前：备用', 'Active: Secondary') : L('当前：主用', 'Active: Primary'), tone: 'accent' })),
          h('div', { className: 'dmp-feat-grid' }, statItems.map((it) => h('div', { key: it.lb, className: 'dmp-feat-item', title: it.title || undefined },
            h('span', { className: 'dmp-feat-label' }, it.lb),
            h('span', { className: 'dmp-feat-value', style: it.color ? { color: it.color } : undefined }, it.val)))),
          quotaNote ? h('p', { className: 'dmp-note', style: { marginTop: 8, marginBottom: 0, color: quota?.error ? 'var(--dmp-bad)' : undefined } }, quotaNote) : null,
          info?.pricing?.text ? h('p', { className: 'dmp-note', style: { marginTop: 8, marginBottom: 0 } }, info.pricing.text) : null),

        kind === 'channel' ? section(L('账号与登录', 'Accounts & sign-in'),
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => { setReloadKey((k) => k + 1); onChanged?.() } }, L('重新读取', 'Reload')),
          h('div', { className: 'dmp-detail-actions' },
            ch?.client && ch.clientSync === 'direct' ? h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void run(() => api('POST', '/checkin/open-app', { channel: id }), L('已请求打开客户端，请在窗口里完成登录后点「重新读取」。', 'Client launch requested; sign in then click Reload.'), false) }, L('打开客户端登录', 'Open client')) : null,
            WEB_LOGIN[id] ? h('button', { type: 'button', className: 'dmp-btn' + (ch?.clientSync === 'manual' ? ' primary' : ''), disabled: busy, onClick: () => setWebMode('controlled') }, L('唤起浏览器登录', 'Dedicated browser sign-in')) : null,
            WEB_LOGIN[id] ? h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => setWebMode('local') }, L('本地浏览器登录', 'Local browser sign-in')) : null,
            ch?.client && ch.clientSync === 'manual' ? h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => void run(() => api('POST', '/checkin/open-app', { channel: id }), L('已打开客户端（注意：此客户端登录态不会自动同步给插件，请用浏览器登录或在下方填凭据）。', 'Client opened (credentials do not auto-sync; use browser login or fill credentials below).'), false) }, L('打开客户端（仅启动）', 'Launch client')) : null,
            ch?.web ? h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => { try { openSafeUrl(ch.web) } catch (e) { setError(e.message) } } }, L('打开官网', 'Official site')) : null,
            id === 'meoo' ? h('button', {
              type: 'button',
              className: 'dmp-btn',
              disabled: busy,
              title: L('打开秒悟项目页（云服务面板可解冻冻结的项目）', 'Open the Meoo project page (unfreeze frozen projects in its cloud panel)'),
              onClick: () => {
                const u = (accList.find((a) => a.unfreezeUrl) || {}).unfreezeUrl || 'https://meoo.com/chat'
                try { openSafeUrl(u) } catch (e) { setError(e.message) }
              },
            }, L('解冻项目（网页端）', 'Unfreeze project')) : null),
          ch?.loginHint ? h('div', { className: 'dmp-alert ' + (ch.clientSync === 'manual' ? 'warn' : 'ok'), style: { marginTop: 8, marginBottom: 4 } }, ch.loginHint) : null,
          regions.length ? h('div', { className: 'dmp-region-grid' }, regions.map((rg) => h('div', { key: rg.region, className: 'dmp-region-card' },
            h('div', { className: 'dmp-inline' },
              h('span', { className: 'dmp-dot' + (rg.signedIn ? '' : ' err') }),
              h('strong', { style: { fontSize: 12.5 } }, regionLabel(rg.region) + L('站', ' site')),
              h('span', { className: 'dmp-grow' }),
              h(Tag, { text: rg.signedIn ? L('已登录', 'Signed in') : L('未登录', 'Signed out'), tone: rg.signedIn ? 'ok' : 'warn' })),
            rg.signedIn
              ? h('div', { className: 'dmp-row-meta' },
                [rg.accountName || L('已登录账号', 'Account'), L('模型 ', 'Models ') + rg.models, rg.credits != null ? L('积分 ', 'Credits ') + fmt(rg.credits) : '', rg.checkedIn === true ? L('今日已签', 'Checked in') : rg.checkedIn === false ? L('今日未签', 'Not checked in') : ''].filter(Boolean).join(' · '))
              : h('div', { className: 'dmp-row-meta', style: { color: 'var(--dmp-warn)' } }, rg.error || L('未登录该区域', 'Not signed in'))))) : null,
          accList.length ? h('div', { className: 'dmp-acct-list' },
            h('div', { className: 'dmp-inline', style: { gap: 6 } },
              h('div', { className: 'dmp-sub' }, L('全部账号（共 ' + accList.length + ' 个 · 已选用 ' + accList.filter((x) => x.active).length + ' 个，可多选或全不选）', 'All accounts (' + accList.length + ' total · ' + accList.filter((x) => x.active).length + ' selected)')),
              h('span', { className: 'dmp-grow' }),
              h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: handleAddAccount }, L('+ 添加账号', '+ Add account')),
              h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void setAccounts(accList.map(accKeyOf), L('已全部选用。', 'Selected all accounts.')) }, L('全选', 'Select all')),
              h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void setAccounts([], L('已取消全部账号选用。', 'Cleared account selection.')) }, L('全不选', 'Clear all'))),
            accList.map((a) => h('div', { key: (a.region || '') + '::' + a.id, className: 'dmp-acct-item' + (a.active ? ' active' : '') },
              h('span', { className: 'dmp-dot' + (a.status === 'error' ? ' err' : '') }),
              h('div', { style: { flex: 1, minWidth: 0 } },
                h('div', { className: 'dmp-name', style: { fontSize: 12.5 } },
                  a.name,
                  a.region ? h(Tag, { text: regionLabel(a.region) }) : null,
                  a.fromManual ? h(Tag, { text: a.sourceSlot === 'secondary' ? L('浏览器/备用', 'Browser/2nd') : L('浏览器/主用', 'Browser/1st'), tone: 'accent' }) : h(Tag, { text: L('本机', 'Local') }),
                  a.active ? h(Tag, { text: L('使用中', 'In use'), tone: 'ok' }) : h(Tag, { text: L('未选用', 'Off') })),
                a.error ? h('div', { className: 'dmp-row-meta', style: { color: 'var(--dmp-bad)' } },
                  a.error,
                  a.unfreezeUrl ? h('button', {
                    type: 'button',
                    className: 'dmp-btn sm',
                    style: { marginLeft: 8, padding: '1px 8px', fontSize: 12 },
                    onClick: () => { try { openSafeUrl(a.unfreezeUrl) } catch (e) { setError(e.message) } },
                  }, L('前往解冻', 'Unfreeze')) : null) : null),
              h('span', { className: 'dmp-row-meta dmp-num' }, a.credit != null ? L('剩余 ', 'Credits ') + fmt(a.credit) : L('积分未知', 'Credits N/A')),
              h(Switch, { on: !!a.active, disabled: busy, title: a.active ? L('点击停用此账号', 'Disable account') : L('点击启用此账号', 'Enable account'), onClick: () => void toggleAccount(a) }),
              h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: busy, onClick: () => removeAccount(a) }, L('删除', 'Delete')))))
            : h('div', { className: 'dmp-inline', style: { marginTop: 8 } },
              h('p', { className: 'dmp-note', style: { margin: 0 } }, L('暂未检测到已登录账号；可使用上方客户端登录或浏览器登录接入。', 'No signed-in accounts found yet; sign in above.')),
              h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: handleAddAccount }, L('+ 添加账号', '+ Add account')))) : null,

        error ? h('div', { className: 'dmp-alert err', role: 'alert' }, error) : null,
        msg ? h('div', { className: 'dmp-alert ok', role: 'status' }, msg) : null,
        h(OAuthSessionCard, { session, busy, onCheck: () => void checkSession(), onSubmitCallback: submitCallback, onCancel: () => void cancelOAuth() }),

        section(L('一主一备凭据', 'Primary / secondary credentials'),
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => setReloadKey((k) => k + 1) }, L('刷新', 'Refresh')),
          am ? h(React.Fragment, null,
            h('div', { className: 'dmp-account-grid' }, ['primary', 'secondary'].map((slotId) =>
              h(AccountSlot, {
                key: id + ':' + slotId,
                id,
                slot: am[slotId],
                slotId,
                active,
                kind,
                busy,
                allowEmptyKey: !!am?.allowEmptyKey,
                allowLoopback: !!am?.allowLoopback,
                officialUrl: am?.subscribeUrl || info?.subscribeUrl || OFFICIAL_DOCS[id]?.doc || ch?.web || '',
                onSave: saveSlot,
                onSwitch: switchSlot,
                onClear: clearSecondary,
                onOAuth: (s) => void startOAuth(s),
                onImportOAuth: importOAuth,
              }))),
            h('div', { className: 'dmp-inline', style: { marginTop: 10 } },
              kind !== 'channel'
                ? h('label', { className: 'dmp-inline', style: { cursor: 'pointer', fontSize: 12 } },
                  h('input', {
                    type: 'checkbox',
                    checked: am.autoFailover === true,
                    disabled: busy,
                    onChange: (e) => { const on = e.target.checked; void run(() => api('POST', path + '/auto-failover', { on }), L('已更新主备自动切换设置。', 'Failover setting updated.')) },
                  }),
                  L('模型测试失败时自动切到备用（非后台实时监控）', 'Auto-switch to secondary on failed model test'))
                : h('span', { className: 'dmp-note', style: { margin: 0 } }, L('渠道类支持主备双槽位手动切换；点击「配置凭据」可直接在卡片内填 Token / AK-SK / PAT / Cookie。', 'Supports manual primary/secondary switching directly inside each card.')),
              am.lastSwitchReason ? h('span', { className: 'dmp-row-meta' },
                ' · ' + L('上次切换：', 'Last switch: ') + (tv(SWITCH_REASON_TEXT[am.lastSwitchReason]) || am.lastSwitchReason) +
                (am.lastSwitchedAt ? ' (' + fmtTime(am.lastSwitchedAt) + ')' : '')) : null))
            : h('p', { className: 'dmp-note' }, L('正在读取主备凭据配置…', 'Loading credentials…'))),

        id === 'trae' ? h(TraeAcpCard, { reloadVersion, onChanged }) : null,
        id === 'github-copilot' ? h(CopilotDeviceCard, { onChanged: () => { setReloadKey((k) => k + 1); onChanged?.() } }) : null,
        id === 'xiaohuanxiong' ? h(RaccoonLoopbackCard, { onChanged: () => { setReloadKey((k) => k + 1); onChanged?.() } }) : null,

        kind === 'channel' && OFFICIAL_DOCS[id] ? section(L('其他接入方式（官方开发者文档）', 'Other access methods (official docs)'),
          null,
          h('p', { className: 'dmp-note', style: { marginTop: 0 } }, tv(OFFICIAL_DOCS[id].note)),
          h('div', { className: 'dmp-detail-actions' },
            h('button', { type: 'button', className: 'dmp-btn', onClick: () => { try { openSafeUrl(OFFICIAL_DOCS[id].doc) } catch { /* ignore */ } } }, L('打开开发者文档', 'Open docs')),
            OFFICIAL_DOCS[id].copy ? h(CopyBtn, { text: OFFICIAL_DOCS[id].copy, label: L('复制接口地址', 'Copy API base') }) : null)) : null,

        webMode && WEB_LOGIN[id] ? h(BrowserLogin, {
          ch,
          mode: webMode,
          defaultTarget: active === 'secondary' ? 'secondary' : 'primary',
          onClose: () => setWebMode(''),
          onSaved: () => { setReloadKey((k) => k + 1); onChanged?.() },
        }) : null,
        pendingConfirm ? h(ConfirmModal, {
          title: pendingConfirm.title,
          message: pendingConfirm.message,
          confirmText: pendingConfirm.confirmText,
          danger: true,
          busy,
          onConfirm: pendingConfirm.onConfirm,
          onCancel: () => setPendingConfirm(null),
        }) : null)
    }

    /* ───────── 详情页 · 诊断（含连接方式链 + 设为首选 + 网关接管） ───────── */
    function normalizeFailures (payload) {
      if (Array.isArray(payload)) return payload
      if (payload && Array.isArray(payload.items)) return payload.items
      return []
    }

    function DiagPane ({ id, kind }) {
      return h('div', null,
        h(DirectForwardCard, { id }),
        h(DiagInner, { id, kind }))
    }

    /* Trae 官方 CLI（ACP v1）对话通道卡片 */
    function TraeAcpCard ({ reloadVersion, onChanged }) {
      const [src, setSrc] = useState(null)
      const [exePath, setExePath] = useState('')
      const [installedExe, setInstalledExe] = useState('')
      const [catalog, setCatalog] = useState(null)
      const [chosen, setChosen] = useState([])
      const [busy, setBusy] = useState('')
      const [msg, setMsg] = useState('')
      const [err, setErr] = useState('')
      const [notFound, setNotFound] = useState(false)
      const [testRes, setTestRes] = useState(null)
      const [pendingAction, setPendingAction] = useState(null)
      const installCmd = 'irm https://trae.cn/trae-cli/install.ps1 | iex'

      const load = useCallback(async () => {
        try {
          const doc = await api('GET', '/original-accounts/status')
          const row = Array.isArray(doc?.sources) ? doc.sources.find((s) => s.id === 'trae') : null
          if (row) {
            setSrc(row)
            if (row.exePath) setExePath((prev) => prev || row.exePath)
            if (Array.isArray(row.selected)) {
              setChosen((prev) => (prev.length ? prev : row.selected.map((m) => m.id)))
            }
          }
        } catch { /* ignore */ }
      }, [])

      useEffect(() => {
        void load()
        api('POST', '/original-accounts/trae/acp-detect', {})
          .then((r) => { if (r?.exePath) setInstalledExe(r.exePath) })
          .catch(() => {})
      }, [load, reloadVersion])

      const detect = async () => {
        setBusy('detect'); setErr(''); setMsg(''); setNotFound(false)
        try {
          const r = await api('POST', '/original-accounts/trae/acp-detect', {})
          if (r?.exePath) {
            setInstalledExe(r.exePath)
            setExePath(r.exePath)
            setMsg(L('已检测到官方 Trae CLI：' + r.exePath, 'Detected official Trae CLI: ' + r.exePath))
          } else {
            setInstalledExe('')
            setNotFound(true)
            setMsg(L('未检测到 traex.exe，可点「安装官方 CLI」或在 PowerShell 运行下方命令。', 'traex.exe not found; click Install CLI or run the command below.'))
          }
        } catch (e) { setErr(e.message) }
        finally { setBusy('') }
      }

      const doInstall = async () => {
        setPendingAction(null)
        setBusy('install'); setErr(''); setMsg(''); setNotFound(false)
        try {
          const r = await api('POST', '/original-accounts/trae/acp-install', {})
          if (r?.exePath) {
            setInstalledExe(r.exePath)
            setExePath(r.exePath)
          }
          setMsg(L(
            `已安装官方 Trae CLI${r?.version ? ' v' + r.version : ''}（${r?.exePath || ''}）。提示：官方 CLI 要求会员权益才能发送对话，请登录会员账号后再点「保存并启用 ACP」。`,
            `Installed official Trae CLI${r?.version ? ' v' + r.version : ''}. Note: membership is required to chat.`,
          ))
          await load()
          onChanged?.()
        } catch (e) { setErr(e.message) }
        finally { setBusy('') }
      }

      const doUninstall = async () => {
        setPendingAction(null)
        setBusy('uninstall'); setErr(''); setMsg(''); setCatalog(null); setChosen([]); setTestRes(null)
        try {
          await api('POST', '/original-accounts/trae/acp-uninstall', {})
          setExePath('')
          setInstalledExe('')
          setMsg(L('已卸载官方 Trae CLI 并清除 ACP 配置。', 'Uninstalled official Trae CLI and cleared ACP config.'))
          await load()
          onChanged?.()
        } catch (e) { setErr(e.message) }
        finally { setBusy('') }
      }

      const save = async () => {
        setBusy('save'); setErr(''); setMsg('')
        try {
          const r = await api('POST', '/original-accounts/trae/acp-config', { exePath: exePath.trim(), enabled: true })
          setMsg(L('已保存并启用 ACP 通道' + (r?.syncWarning ? '（同步提醒：' + r.syncWarning + '）' : '。'), 'Saved and enabled ACP route.'))
          await load()
          onChanged?.()
        } catch (e) { setErr(e.message) }
        finally { setBusy('') }
      }

      const clear = async () => {
        setBusy('clear'); setErr(''); setMsg(''); setCatalog(null); setChosen([]); setTestRes(null)
        try {
          await api('POST', '/original-accounts/trae/acp-config', { clear: true })
          setExePath('')
          setMsg(L('已停用并清除 Trae ACP 配置。', 'Disabled and cleared Trae ACP config.'))
          await load()
          onChanged?.()
        } catch (e) { setErr(e.message) }
        finally { setBusy('') }
      }

      const pullModels = async () => {
        setBusy('models'); setErr(''); setMsg('')
        try {
          const r = await api('POST', '/original-accounts/trae/models', {})
          const list = Array.isArray(r?.models) ? r.models : []
          setCatalog(list)
          const prevIds = new Set((src?.selected || []).map((m) => m.id))
          const next = list.filter((m) => prevIds.has(m.id)).map((m) => m.id)
          setChosen(next.length ? next : list.map((m) => m.id))
          setMsg(L('已拉取 ' + list.length + ' 个官方 CLI 模型。', 'Loaded ' + list.length + ' official CLI models.'))
        } catch (e) { setErr(e.message) }
        finally { setBusy('') }
      }

      const saveModels = async () => {
        setBusy('select'); setErr(''); setMsg('')
        try {
          const r = await api('POST', '/original-accounts/trae/select', { models: chosen })
          setMsg(L('已保存 ' + chosen.length + ' 个模型并尝试同步 DSH' + (r?.syncWarning ? '（同步提醒：' + r.syncWarning + '）' : '。'), 'Saved ' + chosen.length + ' models.'))
          await load()
          onChanged?.()
        } catch (e) { setErr(e.message) }
        finally { setBusy('') }
      }

      const runTest = async () => {
        setBusy('test'); setErr(''); setMsg(''); setTestRes(null)
        try {
          const model = chosen[0] || src?.selected?.[0]?.id || ''
          const r = await api('POST', '/original-accounts/trae/test', { confirm: true, model })
          setTestRes({ ok: true, ms: r?.ms || 0, model: r?.model || model, reply: String(r?.answer || '').slice(0, 120) })
        } catch (e) {
          setTestRes({ ok: false, message: e.message })
        } finally { setBusy('') }
      }

      const toggleModel = (mid) => {
        setChosen((prev) => prev.includes(mid) ? prev.filter((x) => x !== mid) : [...prev, mid])
      }

      const configured = !!src?.configured
      const hasCli = !!(installedExe || configured || src?.exePath || exePath.trim())
      return h('section', { className: 'dmp-section' },
        h('div', { className: 'dmp-section-title' },
          h('strong', null, L('官方 CLI（ACP）对话通道', 'Official CLI (ACP) Chat Route')),
          h(Tag, { text: configured ? L('已启用 ACP', 'ACP enabled') : L('未配置', 'Not configured'), tone: configured ? 'ok' : 'warn' }),
          h(Tag, { text: L('官方 CLI 要求会员权益才能发送对话', 'Official CLI requires paid membership to chat'), tone: 'warn' })),
        h('div', { className: 'dmp-section-body' },
          h('p', { className: 'dmp-note', style: { marginTop: 0 } },
            L(
              'Trae CN 直连接口当前易触发上游 4011；安装官方 Trae CLI（traex.exe）后，可通过标准 ACP v1 协议在 DSH 内进行只读纯文本对话（不转发工具或图片，不影响现有签到与积分查询）。免费账号无法通过官方 CLI 发送对话，无需安装；会员账号可在终端执行 traex login --from-app（复用本机 Trae IDE 登录态）或 traex login --personal。',
              'Trae CN direct API may hit upstream 4011. Using official Trae CLI (traex.exe) via standard ACP v1 enables read-only text chat inside DSH without forwarding tools or images, keeping check-ins and credits intact. Free accounts cannot send chat via the official CLI.',
            )),
          h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
            h('input', {
              type: 'text',
              className: 'dmp-input',
              style: { flex: '1 1 320px', width: 'auto' },
              value: exePath,
              onChange: (e) => setExePath(e.target.value),
              placeholder: 'C:\\Users\\...\\AppData\\Local\\Programs\\TraeCLI\\bin\\traex.exe',
            }),
            h('button', { type: 'button', className: 'dmp-btn', disabled: !!busy, onClick: () => void detect() },
              busy === 'detect' ? L('检测中…', 'Detecting…') : L('自动检测 CLI', 'Auto-detect CLI')),
            h('button', { type: 'button', className: 'dmp-btn', disabled: !!busy, onClick: () => setPendingAction('install') },
              busy === 'install' ? L('安装中…', 'Installing…') : L('安装官方 CLI', 'Install CLI')),
            hasCli ? h('button', { type: 'button', className: 'dmp-btn danger', disabled: !!busy, onClick: () => setPendingAction('uninstall') },
              busy === 'uninstall' ? L('卸载中…', 'Uninstalling…') : L('卸载官方 CLI', 'Uninstall CLI')) : null,
            h('button', { type: 'button', className: 'dmp-btn primary', disabled: !!busy || !exePath.trim(), onClick: () => void save() },
              busy === 'save' ? L('保存中…', 'Saving…') : L('保存并启用 ACP', 'Save & enable ACP')),
            (configured || src?.exePath) ? h('button', { type: 'button', className: 'dmp-btn danger', disabled: !!busy, onClick: () => void clear() },
              busy === 'clear' ? L('清除中…', 'Clearing…') : L('停用并清除', 'Disable & clear')) : null),
          notFound ? h('div', { className: 'dmp-inline', style: { gap: 8, marginBottom: 8, flexWrap: 'wrap' } },
            h('code', { style: { fontSize: 12 } }, installCmd),
            h(CopyBtn, { text: installCmd, label: L('复制安装命令', 'Copy install command') })) : null,
          configured ? h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', marginTop: 6 } },
            h('button', { type: 'button', className: 'dmp-btn', disabled: !!busy, onClick: () => void pullModels() },
              busy === 'models' ? L('拉取中…', 'Loading…') : L('拉取官方 CLI 模型', 'Fetch CLI models')),
            h('button', { type: 'button', className: 'dmp-btn', disabled: !!busy, onClick: () => void runTest() },
              busy === 'test' ? L('测试中…', 'Testing…') : L('发送测试消息（OK）', 'Send test (OK)')),
            src?.selected?.length ? h('span', { className: 'dmp-row-meta' },
              L('当前已选 ' + src.selected.length + ' 个 CLI 模型', src.selected.length + ' CLI models selected')) : null) : null,
          Array.isArray(catalog) ? h('div', { style: { marginTop: 8 } },
            catalog.length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 8 } },
              catalog.map((m) => h('label', { key: m.id, className: 'dmp-inline', style: { gap: 4, cursor: 'pointer', fontSize: 12 } },
                h('input', { type: 'checkbox', checked: chosen.includes(m.id), onChange: () => toggleModel(m.id) }),
                h('span', null, m.name || m.id))))
              : h('p', { className: 'dmp-note' }, L('未返回可选模型；可直接使用默认助手 trae/account-agent。', 'No models listed; default trae/account-agent can still be used.')),
            catalog.length ? h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: !!busy, onClick: () => void saveModels() },
              busy === 'select' ? L('保存中…', 'Saving…') : L('保存模型并同步 DSH', 'Save models & sync DSH')) : null) : null,
          err ? h('div', { className: 'dmp-alert err', style: { marginTop: 8 } }, err) : null,
          msg ? h('div', { className: 'dmp-alert ok', style: { marginTop: 8 } }, msg) : null,
          testRes ? h('div', { className: 'dmp-alert ' + (testRes.ok ? 'ok' : 'err'), style: { marginTop: 8 } },
            testRes.ok
              ? L(`测试通过 · ${testRes.ms}ms` + (testRes.reply ? ` · 回复：${testRes.reply}` : ''), `Passed · ${testRes.ms}ms`)
              : L(`测试失败：${testRes.message}`, `Failed: ${testRes.message}`)) : null,
          pendingAction === 'install' ? h(ConfirmModal, {
            title: L('安装官方 Trae CLI', 'Install official Trae CLI'),
            message: L('将从字节官方 CDN 下载并校验 Trae CLI（约 220 MB）到 %LOCALAPPDATA%\\Programs\\TraeCLI。注意：官方 CLI 要求会员权益才能发送对话，免费账号无需安装。是否继续？', 'Download and verify Trae CLI (~220 MB) from official CDN. Note: paid membership is required to chat; free accounts do not need it. Continue?'),
            confirmText: L('确认安装', 'Install'),
            busy: !!busy,
            onConfirm: () => void doInstall(),
            onCancel: () => setPendingAction(null),
          }) : null,
          pendingAction === 'uninstall' ? h(ConfirmModal, {
            title: L('卸载官方 Trae CLI', 'Uninstall official Trae CLI'),
            message: L('确定卸载 %LOCALAPPDATA%\\Programs\\TraeCLI 与 %LOCALAPPDATA%\\TraeCLI，并清除本插件的 Trae ACP 配置？（不影响 Trae IDE 桌面端及签到/积分）', 'Remove TraeCLI directories and clear plugin ACP config? (Does not affect Trae IDE desktop app or check-ins.)'),
            confirmText: L('确认卸载', 'Uninstall'),
            danger: true,
            busy: !!busy,
            onConfirm: () => void doUninstall(),
            onCancel: () => setPendingAction(null),
          }) : null))
    }

    /* GitHub Copilot 官方 RFC 8628 设备码登录卡片 */
    function CopilotDeviceCard ({ onChanged }) {
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const aliveRef = useRef(true)
      const onChangedRef = useRef(onChanged)
      onChangedRef.current = onChanged
      const notifiedDoneRef = useRef(false)
      useEffect(() => () => { aliveRef.current = false }, [])

      useEffect(() => {
        api('GET', '/channels/github-copilot/device-login/status')
          .then((s) => { if (aliveRef.current) setStatus(s) })
          .catch(() => {})
      }, [])

      useEffect(() => {
        if (!status?.running) return undefined
        const ms = Math.max(5000, (Number(status.interval) || 5) * 1000)
        const id = setInterval(() => {
          api('POST', '/channels/github-copilot/device-login/poll', {})
            .then((s) => {
              if (!aliveRef.current) return
              setStatus(s)
              if (s?.phase === 'done' && !notifiedDoneRef.current) {
                notifiedDoneRef.current = true
                onChangedRef.current?.()
              }
            })
            .catch(() => {})
        }, ms)
        return () => clearInterval(id)
      }, [status?.running, status?.interval])

      const startLogin = async () => {
        setBusy(true); setErr(''); notifiedDoneRef.current = false
        try {
          const s = await api('POST', '/channels/github-copilot/device-login/start', {})
          if (aliveRef.current) setStatus(s)
        } catch (e) {
          if (aliveRef.current) setErr(e?.message || L('发起设备码登录失败', 'Failed to start device login'))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const cancelLogin = async () => {
        setBusy(true); setErr('')
        try {
          const s = await api('POST', '/channels/github-copilot/device-login/cancel', {})
          if (aliveRef.current) setStatus(s)
        } catch (e) {
          if (aliveRef.current) setErr(e?.message || L('取消失败', 'Failed to cancel'))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const phase = status?.phase || 'idle'
      const tone = phase === 'done' ? 'ok' : (phase === 'error' || phase === 'expired') ? 'bad' : status?.running ? 'accent' : ''
      const phaseText = phase === 'waiting' ? L('等待浏览器授权…', 'Waiting for authorization…')
        : phase === 'exchanging' ? L('换票与拉取模型中…', 'Exchanging token…')
          : phase === 'done' ? L('已登录并保存', 'Signed in')
            : phase === 'expired' ? L('已超时', 'Expired')
              : phase === 'cancelled' ? L('已取消', 'Cancelled')
                : phase === 'error' ? L('失败', 'Error')
                  : L('就绪', 'Ready')

      return h('section', { className: 'dmp-section', style: { marginTop: 12 } },
        h('div', { className: 'dmp-section-title' },
          h('span', null, L('一键设备码登录（RFC 8628 Device Code）', 'One-click Device Code Sign-in')),
          h(Tag, { text: phaseText, tone })),
        h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
          h('p', { className: 'dmp-note', style: { margin: 0 } },
            L('点击下方按钮获取 8 位设备码，在浏览器打开 GitHub 授权页输入设备码完成登录，完成后自动保存并拉取可用模型（无需手工查找 hosts.json）。',
              'Click below to get an 8-char device code, authorize on GitHub in your browser, and models will sync automatically.')),
          status?.userCode ? h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', padding: '8px 10px', border: '1px solid var(--dmp-line)', borderRadius: 6 } },
            h('span', { style: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 18, fontWeight: 700, letterSpacing: '0.12em' } }, status.userCode),
            h(CopyBtn, { text: status.userCode, label: L('复制设备码', 'Copy code') }),
            status.verificationUri ? h('button', { type: 'button', className: 'dmp-btn primary sm', onClick: () => { try { openSafeUrl(status.verificationUri) } catch (e) { setErr(e.message) } } }, L('打开 github.com/login/device', 'Open GitHub Device Page')) : null) : null,
          h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
            !status?.running
              ? h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void startLogin() }, L('发起设备码登录', 'Start device sign-in'))
              : h('button', { type: 'button', className: 'dmp-btn danger', disabled: busy, onClick: () => void cancelLogin() }, L('取消等待', 'Cancel'))),
          status?.message ? h('div', { className: 'dmp-alert ' + (phase === 'error' || phase === 'expired' ? 'err' : 'ok'), style: { margin: 0 } }, status.message) : null,
          (err || status?.error) ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, err || status.error) : null))
    }

    /* 商汤小浣熊官方 desktop_callback=loopback 本地回环网页授权登录（免 DevTools，拿双令牌） */
    function RaccoonLoopbackCard ({ onChanged }) {
      const [status, setStatus] = useState(null)
      const [slot, setSlot] = useState('primary')
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const aliveRef = useRef(true)
      const onChangedRef = useRef(onChanged)
      onChangedRef.current = onChanged
      const notifiedDoneRef = useRef(false)
      useEffect(() => () => { aliveRef.current = false }, [])

      const poll = useCallback(async () => {
        try {
          const s = await api('GET', '/channels/xiaohuanxiong/loopback-login/status')
          if (!aliveRef.current) return
          setStatus(s)
          if (s?.phase === 'done' && !notifiedDoneRef.current) {
            notifiedDoneRef.current = true
            onChangedRef.current?.()
          }
        } catch { /* ignore transient poll error */ }
      }, [])

      useEffect(() => {
        void poll()
      }, [poll])

      useEffect(() => {
        if (!status?.running) return undefined
        const id = setInterval(() => { void poll() }, 1800)
        return () => clearInterval(id)
      }, [status?.running, poll])

      const startLogin = async () => {
        setBusy(true); setErr(''); notifiedDoneRef.current = false
        try {
          const s = await api('POST', '/channels/xiaohuanxiong/loopback-login/start', { slot })
          if (!aliveRef.current) return
          setStatus(s)
        } catch (e) {
          if (aliveRef.current) setErr(e?.message || L('发起网页授权登录失败', 'Failed to start loopback login'))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const cancelLogin = async () => {
        setBusy(true); setErr('')
        try {
          const s = await api('POST', '/channels/xiaohuanxiong/loopback-login/cancel', {})
          if (aliveRef.current) setStatus(s)
        } catch (e) {
          if (aliveRef.current) setErr(e?.message || L('取消失败', 'Failed to cancel'))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const phase = status?.phase || 'idle'
      const tone = phase === 'done' ? 'ok' : (phase === 'error' || phase === 'expired') ? 'bad' : status?.running ? 'accent' : ''
      const phaseText = phase === 'waiting' ? L('等待浏览器授权…', 'Waiting for browser…')
        : phase === 'exchanging' ? L('换取令牌中…', 'Exchanging token…')
          : phase === 'validating' ? L('校验模型目录…', 'Validating catalog…')
            : phase === 'done' ? L('已登录并保存', 'Signed in')
              : phase === 'expired' ? L('已超时', 'Expired')
                : phase === 'cancelled' ? L('已取消', 'Cancelled')
                  : phase === 'error' ? L('失败', 'Error')
                    : L('就绪', 'Ready')

      return h('section', { className: 'dmp-section', style: { marginTop: 12 } },
        h('div', { className: 'dmp-section-title' },
          h('span', null, L('网页授权登录（免 DevTools · 官方回环回调）', 'Loopback web sign-in (no DevTools)')),
          h(Tag, { text: phaseText, tone })),
        h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
          h('p', { className: 'dmp-note', style: { margin: 0 } },
            L('通过官方授权页 desktop_callback=loopback 将授权码直接回传至本机 127.0.0.1 随机端口，自动换取 access_token 与 refresh_token 并保存（无需打开客户端或复制 Cookie）。',
              'Uses official desktop_callback=loopback to receive the auth code on localhost and obtain both access_token and refresh_token automatically.')),
          h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
            h('select', {
              className: 'dmp-select',
              style: { width: 'auto', minWidth: 110 },
              value: slot,
              disabled: busy || !!status?.running,
              onChange: (e) => setSlot(e.target.value),
            },
              h('option', { value: 'primary' }, L('保存到主用槽位', 'Primary slot')),
              h('option', { value: 'secondary' }, L('保存到备用槽位', 'Secondary slot'))),
            !status?.running
              ? h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void startLogin() }, L('发起网页授权登录', 'Start web sign-in'))
              : h('button', { type: 'button', className: 'dmp-btn danger', disabled: busy, onClick: () => void cancelLogin() }, L('取消等待', 'Cancel')),
            status?.running && status?.url
              ? h('button', { type: 'button', className: 'dmp-btn', onClick: () => { try { openSafeUrl(status.url) } catch (e) { setErr(e.message) } } }, L('重新打开授权页', 'Open auth page'))
              : null),
          status?.message ? h('div', { className: 'dmp-alert ' + (phase === 'error' || phase === 'expired' ? 'err' : 'ok'), style: { margin: 0 } }, status.message) : null,
          err ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, err) : null))
    }

    /* 豆包工作（Doubao Work）官方 OpenAPI OAuth 对话面板（与网页 Cookie 签到互不干扰） */
    function DoubaoWorkCard ({ onChanged }) {
      const STORE_KEY = 'dmp-doubao-work-form'
      const DEFAULT_LOOPBACK_URI = 'http://127.0.0.1:19836/oauth/doubao/callback'
      const OPEN_PLATFORM_URL = 'https://open.doubao.com/'
      const OPENAPI_DOC_URL = 'https://open.doubao.com/document/doubao-developer-guide/openapi-call-flow'
      const savedForm = (() => { try { return JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {} } catch { return {} } })()
      const [src, setSrc] = useState(null)
      const [appId, setAppId] = useState(savedForm.appId || '')
      const [appSecret, setAppSecret] = useState('')
      const [redirectUri, setRedirectUri] = useState(savedForm.redirectUri || '')
      const [autoLoopback, setAutoLoopback] = useState(savedForm.autoLoopback !== false)
      const [catalog, setCatalog] = useState(true)
      const [offline, setOffline] = useState(false)
      const [authUrl, setAuthUrl] = useState('')
      const [callbackUrl, setCallbackUrl] = useState('')
      const [catalogModels, setCatalogModels] = useState(null)
      const [chosen, setChosen] = useState([])
      const [testModel, setTestModel] = useState('')
      const [testRes, setTestRes] = useState(null)
      const [pendingConfirm, setPendingConfirm] = useState('')
      const [busy, setBusy] = useState('')
      const [err, setErr] = useState('')
      const [msg, setMsg] = useState('')
      const prevConfiguredRef = useRef(false)
      const onChangedRef = useRef(onChanged)
      onChangedRef.current = onChanged

      const load = useCallback(async () => {
        try {
          const st = await api('GET', '/original-accounts/status')
          const row = (st?.sources || []).find((s) => s.id === 'doubao') || null
          if (row?.configured && !prevConfiguredRef.current && row?.loopback?.phase === 'done') {
            setAppSecret(''); setCallbackUrl(''); setAuthUrl(''); setCatalogModels(null); setTestRes(null)
            setMsg(L('官方 OAuth 授权已自动完成，现在可以刷新模型目录或测试默认助手了。', 'Doubao Work authorized automatically.'))
            onChangedRef.current?.()
          }
          prevConfiguredRef.current = Boolean(row?.configured)
          setSrc(row)
          setChosen((row?.selected || []).map((m) => m.id))
        } catch (e) { setErr(e.message || String(e)) }
      }, [])
      useEffect(() => { void load() }, [load])
      useEffect(() => {
        try { localStorage.setItem(STORE_KEY, JSON.stringify({ appId, redirectUri, autoLoopback })) } catch { /* ignore */ }
      }, [appId, redirectUri, autoLoopback])
      useEffect(() => {
        if (!src?.loopback?.running || typeof setInterval !== 'function') return undefined
        const id = setInterval(() => { void load() }, 1800)
        return () => { if (typeof clearInterval === 'function') clearInterval(id) }
      }, [src?.loopback?.running, load])

      const run = async (name, fn) => {
        setBusy(name); setErr(''); setMsg('')
        try { await fn() } catch (e) { setErr(e.message || String(e)) } finally { setBusy('') }
      }
      const doAuthorize = () => run('authorize', async () => {
        if (!appId.trim() || !appSecret.trim() || !redirectUri.trim()) throw new Error(L('请先填写 App ID、App Secret 和已登记的回调地址', 'Fill App ID, App Secret and redirect URI first'))
        const r = await api('POST', '/original-accounts/doubao/authorize', { appId: appId.trim(), appSecret: appSecret.trim(), redirectUri: redirectUri.trim(), catalog, offline, loopback: autoLoopback })
        if (!r?.url) throw new Error(L('未返回授权链接', 'No authorize URL returned'))
        if (r.redirectUri && r.redirectUri !== redirectUri.trim()) setRedirectUri(r.redirectUri)
        setAuthUrl(r.url)
        try { openSafeUrl(r.url) } catch { /* ignore */ }
        await load()
        setMsg(r.loopback
          ? L('已在本机监听回调并打开官方授权页，在浏览器点同意后将自动完成换票（无需手工粘贴跳转网址）。', 'Listening locally and opened auth page; token exchange completes automatically.')
          : (r.loopbackError || L('已生成授权链接并尝试打开授权页；若未自动打开，请点击下方链接。授权后请把浏览器地址栏完整网址粘贴回来。', 'Authorize URL generated. After authorizing, paste the full redirected URL below.')))
      })
      const doCancelLoopback = () => run('cancel', async () => {
        await api('POST', '/original-accounts/doubao/cancel', {})
        setAuthUrl('')
        await load()
        setMsg(L('已取消等待本机授权回调。', 'Loopback listener cancelled.'))
      })
      const doCallback = () => run('callback', async () => {
        if (!callbackUrl.trim()) throw new Error(L('请粘贴浏览器跳转后的完整回调网址（含 code 和 state）', 'Paste the full callback URL'))
        await api('POST', '/original-accounts/doubao/callback', { redirectUrl: callbackUrl.trim() })
        setAppSecret(''); setCallbackUrl(''); setAuthUrl(''); setCatalogModels(null); setTestRes(null)
        await load()
        setMsg(L('豆包工作授权成功，现在可以刷新模型目录或测试默认助手了。', 'Doubao Work authorized successfully.'))
        onChanged?.()
      })
      const doDisconnect = () => run('disconnect', async () => {
        await api('POST', '/original-accounts/doubao/disconnect', {})
        setCatalogModels(null); setTestRes(null); setPendingConfirm('')
        await load()
        setMsg(L('已断开豆包工作授权并清空所选模型（不影响上方网页 Cookie 签到）。', 'Doubao Work authorization disconnected.'))
        onChanged?.()
      })
      const doModels = () => run('models', async () => {
        const r = await api('POST', '/original-accounts/doubao/models', {})
        const rows = Array.isArray(r?.models) ? r.models : []
        setCatalogModels(rows)
        if (!rows.length) setMsg(L('官方目录返回 0 个模型；默认助手 doubao/account-agent 仍可直接使用与测试。', 'Catalog is empty; default assistant doubao/account-agent is still available.'))
      })
      const doSelect = () => run('select', async () => {
        await api('POST', '/original-accounts/doubao/select', { models: chosen })
        await load()
        setMsg(L('已保存所选模型（' + chosen.length + ' 个）。若开启了自动同步 DSH 已自动写入；否则点下方「同步到 DSH 模型选择器」。', 'Saved selected models.'))
        onChanged?.()
      })
      const doSync = () => run('sync', async () => {
        await api('POST', '/dsh/sync', {})
        setMsg(L('已同步到 DSH 模型选择器（DSH 模型 ID 前缀为 doubao/account-agent 或 doubao/account/...）。', 'Synced to DSH model selector.'))
      })
      const doTest = () => run('test', async () => {
        setTestRes(null)
        try {
          const r = await api('POST', '/original-accounts/doubao/test', { confirm: true, model: testModel })
          setTestRes(r)
        } catch (e) { setTestRes({ ok: false, message: e.message || String(e) }) }
      })

      const channelDisabled = src?.disabled === true
      const expiresText = src?.expiresAt ? new Date(src.expiresAt).toLocaleString() : ''
      const testChoices = [{ id: '', name: L('默认助手（doubao/account-agent）', 'Default assistant (doubao/account-agent)') },
        ...((src?.selected || []).map((m) => ({ id: m.id, name: (m.name || m.id) + '（' + m.id + '）' })))]

      return h('section', { className: 'dmp-section', style: { marginBottom: 12, border: '1px solid var(--dmp-line)' }, 'data-doubao-work': '1' },
        h('div', { className: 'dmp-row', style: { alignItems: 'center', flexWrap: 'wrap', gap: 6 } },
          h('strong', null, L('豆包工作（官方 OpenAPI）', 'Doubao Work (Official OpenAPI)')),
          src ? h(Tag, { text: src.configured ? L('已授权', 'Authorized') : L('未授权', 'Not authorized'), tone: src.configured ? 'ok' : '' }) : null,
          src?.renewable ? h('span', { className: 'dmp-row-meta' }, L('可自动刷新令牌', 'Refreshable')) : null,
          h('span', { className: 'dmp-grow' }),
          h('button', { type: 'button', className: 'dmp-btn sm', title: L('打开豆包开放平台创建应用、获取 App ID / App Secret、登记回调地址与权限', 'Open Doubao Open Platform console'), onClick: () => { try { openSafeUrl(OPEN_PLATFORM_URL) } catch (e) { setErr(e?.message || String(e)) } } }, L('打开开放平台', 'Open platform')),
          h('button', { type: 'button', className: 'dmp-btn sm', title: L('查看豆包开放平台 OpenAPI 接入流程文档', 'Open Doubao OpenAPI guide'), onClick: () => { try { openSafeUrl(OPENAPI_DOC_URL) } catch (e) { setErr(e?.message || String(e)) } } }, L('接入文档', 'Docs')),
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => void run('load', load) }, L('刷新状态', 'Refresh'))),
        h('p', { className: 'dmp-note', style: { marginTop: 6 } },
          L('走豆包开放平台官方 Agent OpenAPI，与上方网页 Cookie 签到完全独立（授权存于 ~/.dsh/dsh-model/account-oauth/doubao/）。每次对话会在你的豆包工作里创建可见会话。', 'Uses official Doubao Open Platform Agent OpenAPI, independent of web-cookie check-in above.')),
        src?.fromEnv
          ? h('p', { className: 'dmp-note' }, L('当前正在使用启动环境变量 DSH_DOUBAO_USER_ACCESS_TOKEN 中的用户令牌（如失效请在启动环境中更换）。', 'Using DSH_DOUBAO_USER_ACCESS_TOKEN from environment.'))
          : null,
        src?.configured
          ? h('div', { className: 'dmp-inline', style: { marginTop: 8, flexWrap: 'wrap' } },
            h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => void doModels() }, busy === 'models' ? L('拉取中…', 'Loading…') : L('刷新官方模型目录', 'Refresh official models')),
            h('select', { value: testModel, onChange: (e) => setTestModel(e.target.value), style: { maxWidth: 280 } },
              testChoices.map((m) => h('option', { key: m.id, value: m.id }, m.name))),
            h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => void doTest() }, busy === 'test' ? L('测试中（豆包可能需数十秒）…', 'Testing…') : L('测试所选助手', 'Test')),
            h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => void doSync() }, busy === 'sync' ? L('同步中…', 'Syncing…') : L('同步到 DSH 模型选择器', 'Sync to DSH')),
            src.fromEnv ? null : h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: !!busy, onClick: () => setPendingConfirm('disconnect') }, L('断开授权', 'Disconnect')))
          : null,
        src?.configured && expiresText ? h('div', { className: 'dmp-row-meta', style: { marginTop: 4 } }, L('令牌有效期至：', 'Token expires at: ') + expiresText) : null,
        !src?.configured && !src?.fromEnv
          ? h('div', { style: { marginTop: 8, display: 'grid', gap: 8 } },
            h('div', { className: 'dmp-row', style: { gap: 8, flexWrap: 'wrap' } },
              h('input', { placeholder: 'App ID（client_id）', value: appId, onChange: (e) => setAppId(e.target.value), style: { minWidth: 200, flex: 1 } }),
              h('input', { type: 'password', placeholder: offline ? L('App Secret（勾选自动刷新时随令牌存本机）', 'App Secret (saved locally for offline refresh)') : L('App Secret（仅内存换票使用，不保存）', 'App Secret (in-memory only, not saved)'), value: appSecret, onChange: (e) => setAppSecret(e.target.value), style: { minWidth: 220, flex: 1 }, autoComplete: 'off' })),
            h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
              h('input', { placeholder: L('已登记的回调地址（HTTPS 或本机 http://127.0.0.1，不含查询参数）', 'Registered redirect URI (no query / hash)'), value: redirectUri, onChange: (e) => setRedirectUri(e.target.value), style: { flex: 1, minWidth: 240 } }),
              h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => setRedirectUri(DEFAULT_LOOPBACK_URI) }, L('填入默认本机回调', 'Use default localhost callback')),
              h(CopyBtn, { text: redirectUri.trim() || DEFAULT_LOOPBACK_URI, label: L('复制回调地址', 'Copy redirect URI') })),
            h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', fontSize: 12 } },
              h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
                h('input', { type: 'checkbox', checked: catalog, onChange: (e) => setCatalog(e.target.checked) }), L('包含模型目录读取权限 doubao:model:read', 'Request model catalog scope')),
              h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
                h('input', { type: 'checkbox', checked: offline, onChange: (e) => setOffline(e.target.checked) }), L('申请自动刷新权限 offline_access（需应用已开通）', 'Request offline_access')),
              h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
                h('input', { type: 'checkbox', checked: autoLoopback, onChange: (e) => setAutoLoopback(e.target.checked) }), L('本机自动接收授权回调（127.0.0.1 临时监听，免手工粘贴跳转网址）', 'Auto-receive localhost callback')),
              h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: !!busy, onClick: () => void doAuthorize() }, busy === 'authorize' ? L('生成中…', 'Generating…') : L('生成并打开官方授权页', 'Generate & open authorization'))),
            src?.loopback?.running
              ? h('div', { className: 'dmp-alert ok', style: { margin: 0, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h('span', null, src.loopback.message || L('正在等待本机授权回调…', 'Waiting for localhost callback…')),
                h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: !!busy, onClick: () => void doCancelLoopback() }, L('取消等待', 'Cancel')))
              : null,
            authUrl
              ? h('div', { className: 'dmp-inline', style: { gap: 6, fontSize: 12 } },
                h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => { try { openSafeUrl(authUrl) } catch { /* ignore */ } } }, L('打开授权链接', 'Open auth link')),
                h(CopyBtn, { text: authUrl, label: L('复制授权链接', 'Copy auth link') }))
              : null,
            authUrl || src
              ? h('div', { className: 'dmp-inline', style: { gap: 6 } },
                h('input', { placeholder: L('粘贴授权后跳转的完整网址（需含 code 与 state，10 分钟内有效）', 'Paste full redirected URL with code & state'), value: callbackUrl, onChange: (e) => setCallbackUrl(e.target.value), style: { flex: 1, minWidth: 240 } }),
                h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: !!busy || !callbackUrl.trim(), onClick: () => void doCallback() }, busy === 'callback' ? L('换取令牌中…', 'Exchanging…') : L('完成授权', 'Complete auth')))
              : null,
            h('p', { className: 'dmp-note', style: { margin: 0 } },
              L('应用需在豆包开放平台开通并已发布：doubao:session:create、doubao:session.event:read、doubao:session.event:write（拉模型目录另需 doubao:model:read）。回调地址须与应用后台登记完全一致，无预设查询参数、无 # 片段；遇到 403 请检查应用版本或 IP 白名单。', 'Requires published app scopes and matching redirect URI.')))
          : null,
        Array.isArray(catalogModels)
          ? h('div', { style: { marginTop: 8 } },
            catalogModels.length
              ? h('div', null,
                h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 10, marginBottom: 6 } },
                  catalogModels.map((m) => h('label', { key: m.id, className: 'dmp-inline', style: { gap: 4, cursor: 'pointer', fontSize: 12 } },
                    h('input', { type: 'checkbox', checked: chosen.includes(m.id), onChange: () => setChosen((old) => old.includes(m.id) ? old.filter((x) => x !== m.id) : [...old, m.id]) }),
                    h('span', null, (m.name || m.id) + (m.name && m.name !== m.id ? '（' + m.id + '）' : ''))))),
                h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: !!busy, onClick: () => void doSelect() }, busy === 'select' ? L('保存中…', 'Saving…') : L('保存所选模型', 'Save selected')))
              : null)
          : null,
        src?.selected?.length
          ? h('div', { className: 'dmp-row-meta', style: { marginTop: 6 } },
            L('DSH 中可用模型 ID：doubao/account-agent（默认助手）' + src.selected.map((m) => '、doubao/account/' + m.id).join(''), 'Models in DSH: doubao/account-agent + selected'))
          : null,
        channelDisabled
          ? h('div', { className: 'dmp-alert err', style: { marginTop: 8 } }, L('「豆包」渠道当前已停用（右上角开关关闭时后端同样禁用豆包工作），请先开启右上角开关再拉模型或测试。', 'Doubao channel is disabled; turn on the top-right switch first.'))
          : null,
        src?.last && !src.last.ok && src.last.message ? h('div', { className: 'dmp-row-meta', style: { marginTop: 6 } }, L('上次请求失败：', 'Last request failed: ') + src.last.message) : null,
        err ? h('div', { className: 'dmp-alert err', style: { marginTop: 8 } }, err) : null,
        msg ? h('div', { className: 'dmp-alert ok', style: { marginTop: 8 } }, msg) : null,
        testRes ? h('div', { className: 'dmp-alert ' + (testRes.ok ? 'ok' : 'err'), style: { marginTop: 8, whiteSpace: 'pre-wrap' } },
          testRes.ok
            ? L('测试通过 · ' + (testRes.ms || 0) + 'ms\n回复：' + String(testRes.answer || testRes.reply || '').slice(0, 600), 'Passed · ' + (testRes.ms || 0) + 'ms\n' + String(testRes.answer || '').slice(0, 600))
            : L('测试失败：' + (testRes.message || ''), 'Failed: ' + (testRes.message || ''))) : null,
        pendingConfirm === 'disconnect' ? h(ConfirmModal, {
          title: L('断开豆包工作授权', 'Disconnect Doubao Work'),
          message: L('确定删除本插件保存的豆包工作 OAuth 令牌与所选模型？（不影响上方网页 Cookie 登录态与签到）', 'Remove saved Doubao Work OAuth token and selected models? (Web-cookie check-in is not affected.)'),
          confirmText: L('确认断开', 'Disconnect'),
          danger: true,
          busy: busy === 'disconnect',
          onConfirm: () => void doDisconnect(),
          onCancel: () => setPendingConfirm(''),
        }) : null)
    }

    /* 豆包工作 CDP 桥面板（纯 CDP 驱动网页工作模式，无需桌面端设备签名） */
    function DoubaoCdpPanel () {
      const [st, setSt] = useState(null)
      const [busy, setBusy] = useState(false)
      const [busyLabel, setBusyLabel] = useState('')
      const [msg, setMsg] = useState('')
      const [sel, setSel] = useState([])
      const [pick, setPick] = useState('')
      const [testBusy, setTestBusy] = useState(false)
      const [testRes, setTestRes] = useState(null)

      const apply = (doc) => {
        if (!doc) return
        setSt(doc)
        if (Array.isArray(doc.models)) setSel(doc.models.filter((m) => m.selectedForDsh).map((m) => m.name))
      }
      useEffect(() => {
        let alive = true
        api('GET', '/providers/doubao-cdp/status')
          .then((doc) => { if (alive) apply(doc) })
          .catch(() => {})
        return () => { alive = false }
      }, [])
      const refreshStatus = async () => {
        const s = await api('GET', '/providers/doubao-cdp/status').catch(() => null)
        if (s) apply(s)
        return s
      }
      const openBrowser = async (opts) => {
        const wantHeadless = typeof opts?.headless === 'boolean' ? opts.headless : Boolean(st?.headless)
        const relaunch = opts?.relaunch === true
        setBusy(true); setBusyLabel(relaunch ? (wantHeadless ? '切到无头模式…' : '切回有头窗口…') : '正在打开浏览器…'); setMsg('')
        try {
          const r = await api('POST', '/providers/doubao-cdp/open', { headless: wantHeadless, relaunch })
          setMsg(r?.message || (r?.ok ? '已打开。' : '打开失败。'))
          if (r?.ok && r?.already) {
            const mr = await api('POST', '/providers/doubao-cdp/models/refresh', {}).catch(() => null)
            if (mr) apply(mr)
          }
          await refreshStatus()
        } catch (e) { setMsg(e.message) } finally { setBusy(false); setBusyLabel('') }
      }
      const toggleHeadless = async (checked) => {
        setBusy(true); setBusyLabel('保存无头设置…'); setMsg('')
        try {
          const r = await api('POST', '/providers/doubao-cdp/config', { headless: checked })
          apply(r)
          setMsg(r?.message || '已保存无头设置')
        } catch (e) { setMsg(e.message) } finally { setBusy(false); setBusyLabel('') }
        if (st?.running) await openBrowser({ headless: checked, relaunch: true })
      }
      const refreshModels = async () => {
        setBusy(true); setBusyLabel('读取档位/模型…'); setMsg('')
        try {
          const r = await api('POST', '/providers/doubao-cdp/models/refresh', {})
          apply(r)
          setMsg(r?.message || '')
        } catch (e) { setMsg(e.message) } finally { setBusy(false); setBusyLabel('') }
      }
      const switchModel = async () => {
        if (!pick) return
        setBusy(true); setBusyLabel('切换中…'); setMsg('')
        try {
          const r = await api('POST', '/providers/doubao-cdp/model', { model: pick })
          setMsg(r?.message || (r?.ok ? '已切换' : '切换失败'))
          await refreshStatus()
        } catch (e) { setMsg(e.message) } finally { setBusy(false); setBusyLabel('') }
      }
      const saveConfig = async (patch) => {
        setBusy(true); setBusyLabel('保存并同步…'); setMsg('')
        try {
          const r = await api('POST', '/providers/doubao-cdp/config', { models: sel, ...(patch || {}) })
          apply(r)
          setMsg(r?.message || '已保存')
        } catch (e) { setMsg(e.message) } finally { setBusy(false); setBusyLabel('') }
      }
      const toggleModel = (name, checked) => {
        setSel((prev) => {
          const s = new Set(prev)
          if (checked) s.add(name)
          else s.delete(name)
          return [...s]
        })
      }
      const runSelftest = async () => {
        setTestBusy(true); setTestRes(null)
        try { setTestRes(await api('POST', '/providers/selftest', { id: 'doubao-cdp' })) }
        catch (e) { setTestRes({ ok: false, message: e.message }) } finally { setTestBusy(false) }
      }
      const modeText = st?.running
        ? (st.headlessRunning ? '无头静默运行中 · ' : '有头窗口运行中 · ')
        : ''
      const liveText = st?.live
        ? ('已登录' + (st.live.loggedIn ? '' : '（未登录）') + ' · 界面当前：' + (st.live.speedChip || st.current || '未知') + (st.live.busy ? ' · 生成中' : ''))
        : (st?.current ? ('缓存档位：' + st.current) : '')
      return h('div', { style: { marginTop: 12, paddingTop: 12, borderTop: '1px dashed var(--dmp-line)' } },
        h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h('span', { className: 'dmp-note' },
            st == null ? '正在读取豆包 CDP 状态…' : (st.running
              ? ('豆包浏览器 CDP 端口 ' + st.port + ' 在线' + (st.served ? '，通道已注册' : '') + '。' + modeText + liveText)
              : '豆包 CDP 浏览器未运行（可点击下方按钮拉起，独立 profile，不影响日常浏览器）')),
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => openBrowser({}) },
            busy && busyLabel.includes('浏览器') ? busyLabel : '打开豆包 CDP 浏览器'),
          (st?.headless || st?.headlessRunning || st?.live?.loggedIn === false)
            ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => openBrowser({ headless: false, relaunch: true }) },
              busy && busyLabel.includes('有头') ? busyLabel : '切回有头窗口登录/验证')
            : null,
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy || testBusy, onClick: runSelftest },
            testBusy ? '测试中…' : '真发一次试试'),
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: refreshModels },
            busy && busyLabel.includes('读取') ? busyLabel : '读取档位/模型')),
        testRes ? h('p', { className: testRes.ok ? 'dmp-note' : 'dmp-alert warn', style: { marginTop: 6 } },
          (testRes.ok ? '成功' : '失败') + (testRes.ms ? ' · ' + testRes.ms + 'ms' : '') + '：' + String(testRes.message || testRes.reply || '')) : null,
        h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: st ? st.enabled !== false : true, disabled: busy || !st, onChange: (e) => saveConfig({ enabled: e.target.checked }) }),
          h('span', null, '启用豆包工作 CDP 桥通道（关闭后网关不再挂载 doubao-cdp）')),
        h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: Boolean(st?.headless), disabled: busy || !st, onChange: (e) => void toggleHeadless(e.target.checked) }),
          h('span', null, '静默无头模式（--headless=new，首次有头登录豆包后可开启，后台零窗口运行）')),
        h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: st ? st.emulateTools !== false : true, disabled: busy || !st, onChange: (e) => saveConfig({ emulateTools: e.target.checked }) }),
          h('span', null, '启用 Prompt 级工具调用仿真（tools-over-text，将 OpenAI tools 编译为 <tool_call> 协议）')),
        h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 10 } },
          h('span', { className: 'dmp-note' }, '豆包当前档位/模型：'),
          h('select', {
            className: 'dmp-input dmp-select',
            style: { maxWidth: 260 },
            value: pick,
            disabled: busy,
            onChange: (e) => setPick(e.target.value),
          },
            h('option', { value: '' }, '选择要切换到的档位或模型…'),
            (st?.models || []).filter((m) => m.name !== 'doubao-work').map((m) => h('option', { key: m.name, value: m.name }, m.name + (m.rate ? '（' + m.rate + '）' : '')))),
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy || !pick, onClick: switchModel }, '切换')),
        h('div', { style: { marginTop: 10 } },
          h('div', { className: 'dmp-note', style: { marginBottom: 4 } }, '同步到 DSH 模型选择器的模型/档位（已选 ' + sel.length + ' 个）：'),
          h('div', { style: { maxHeight: 200, overflowY: 'auto', border: '1px solid var(--dmp-line)', borderRadius: 6, padding: '4px 10px' } },
            (st?.models || []).map((m) => h('label', {
              key: m.name,
              style: { display: 'flex', alignItems: 'center', gap: 6, padding: '3px 0', fontSize: 13, cursor: 'pointer' },
            },
              h('input', { type: 'checkbox', checked: sel.includes(m.name), disabled: busy, onChange: (e) => toggleModel(m.name, e.target.checked) }),
              h('span', null, m.name === 'doubao-work' ? 'doubao-work（跟随界面当前档位）' : m.name),
              m.rate ? h('span', { className: 'dmp-note' }, m.rate) : null,
              m.badge ? h('span', { className: 'dmp-note' }, '· ' + m.badge) : null))),
          h('div', { className: 'dmp-inline', style: { gap: 8, marginTop: 8, flexWrap: 'wrap' } },
            h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => saveConfig(null) },
              busy && busyLabel.includes('同步') ? busyLabel : '保存勾选并同步到 DSH'))),
        h('p', { className: 'dmp-note', style: { marginTop: 6 } },
          '用法：DSH 里选 doubao-cdp/doubao-work 跟随豆包界面当前档位；选 doubao-cdp/较快 或其他具体模型会先自动切到该档位/模型再提问。已支持 tools-over-text 工具仿真、多模态图片/附件自动注入（DOM.setFileInputFiles）、多标签页并发与可选 --headless=new 静默无头模式。若无头模式提示未登录或安全验证，点击「切回有头窗口登录/验证」完成即可。' + (msg ? ' ' + msg : '')))
    }

    /* 直连转发：是否已接管 + 一键真发一次请求自测 */
    function DirectForwardCard ({ id }) {
      const [info, setInfo] = useState(null)
      const [busy, setBusy] = useState(false)
      const [res, setRes] = useState(null)
      const [cdp, setCdp] = useState(null)
      const [cdpBusy, setCdpBusy] = useState(false)
      const [cdpBusyLabel, setCdpBusyLabel] = useState('')
      const [cdpMsg, setCdpMsg] = useState('')
      const [cdpSel, setCdpSel] = useState([])
      const [cdpPick, setCdpPick] = useState('')
      const relevant = ['qwenwork', 'trae', 'qoder', 'doubao'].includes(id)
      useEffect(() => {
        if (!relevant) return
        let alive = true
        api('GET', '/providers/status')
          .then((doc) => { if (alive) setInfo((doc?.items || []).find((x) => x.id === id) || null) })
          .catch(() => {})
        return () => { alive = false }
      }, [id, relevant])
      useEffect(() => {
        if (!relevant || id !== 'trae') return
        let alive = true
        api('GET', '/providers/trae-cdp/status')
          .then((doc) => {
            if (!alive || !doc) return
            setCdp(doc)
            setCdpSel((doc.models || []).filter((m) => m.selectedForDsh).map((m) => m.name))
          })
          .catch(() => {})
        return () => { alive = false }
      }, [id, relevant])
      if (!relevant) return null
      const test = async () => {
        setBusy(true); setRes(null)
        try { setRes(await api('POST', '/providers/selftest', { id })) } catch (e) { setRes({ ok: false, message: e.message }) } finally { setBusy(false) }
      }
      const applyCdpPayload = (doc) => {
        if (!doc) return
        setCdp(doc)
        if (Array.isArray(doc.models)) setCdpSel(doc.models.filter((m) => m.selectedForDsh).map((m) => m.name))
      }
      const refreshCdpState = async () => {
        const st = await api('GET', '/providers/trae-cdp/status').catch(() => null)
        if (st) applyCdpPayload(st)
        const doc = await api('GET', '/providers/status').catch(() => null)
        if (doc) setInfo((doc?.items || []).find((x) => x.id === id) || null)
        return st
      }
      const openCdp = async () => {
        setCdpBusy(true); setCdpBusyLabel('正在拉起 Trae…'); setCdpMsg('')
        try {
          const r = await api('POST', '/providers/trae-cdp/open', {})
          setCdpMsg(r?.message || (r?.ok ? '已开启。' : '开启失败。'))
          if (r?.ok) {
            const mr = await api('POST', '/providers/trae-cdp/models/refresh', {}).catch(() => null)
            if (mr) applyCdpPayload(mr)
          }
          await refreshCdpState()
        } catch (e) { setCdpMsg(e.message) } finally { setCdpBusy(false); setCdpBusyLabel('') }
      }
      const refreshCdpModels = async () => {
        setCdpBusy(true); setCdpBusyLabel('读取中…'); setCdpMsg('')
        try {
          const r = await api('POST', '/providers/trae-cdp/models/refresh', {})
          applyCdpPayload(r)
          setCdpMsg(r?.message || '')
        } catch (e) { setCdpMsg(e.message) } finally { setCdpBusy(false); setCdpBusyLabel('') }
      }
      const switchCdpModel = async () => {
        if (!cdpPick) return
        setCdpBusy(true); setCdpBusyLabel('切换中…'); setCdpMsg('')
        try {
          const r = await api('POST', '/providers/trae-cdp/model', { model: cdpPick })
          setCdpMsg(r?.message || (r?.ok ? '已切换当前模型' : '切换失败'))
          await refreshCdpState()
        } catch (e) { setCdpMsg(e.message) } finally { setCdpBusy(false); setCdpBusyLabel('') }
      }
      const saveCdpConfig = async (patch, label) => {
        setCdpBusy(true); setCdpBusyLabel(label || '保存中…'); setCdpMsg('')
        try {
          const body = { models: cdpSel, ...(patch || {}) }
          const r = await api('POST', '/providers/trae-cdp/config', body)
          setCdpMsg(r?.message || '已保存')
          await refreshCdpState()
        } catch (e) { setCdpMsg(e.message) } finally { setCdpBusy(false); setCdpBusyLabel('') }
      }
      const toggleCdpModel = (name, checked) => {
        setCdpSel((prev) => {
          const s = new Set(prev)
          if (checked) s.add(name)
          else s.delete(name)
          return [...s]
        })
      }
      return h('div', { className: 'dmp-section' },
        h('div', { className: 'dmp-section-title' },
          h('span', null, L('直连转发', 'Direct forwarding')),
          h('span', { className: 'dmp-grow' }),
          h('button', { type: 'button', className: 'dmp-btn', disabled: busy || !info?.direct, onClick: test },
            busy ? L('测试中…', 'Testing…') : L('真发一次试试', 'Send a test request'))),
        h('div', { className: 'dmp-section-body' },
          h('p', { className: 'dmp-note' },
            info == null
              ? L('正在读取…', 'Loading…')
              : (info.direct
                ? L('已接管，模型前缀 ' + info.modelPrefix + '，共 ' + info.models + ' 个模型。' + (info.hint || ''), 'Served via prefix ' + info.modelPrefix + ' (' + info.models + ' models).')
                : L('未接管：' + (info.hint || '需要先登录或填凭据'), 'Not served: ' + (info.hint || 'log in or add credentials first')))),
          res
            ? h('p', { className: res.ok ? 'dmp-note' : 'dmp-alert warn' },
              (res.ok ? L('成功', 'OK') : L('失败', 'Failed')) + (res.status ? ' HTTP ' + res.status : '') + (res.ms ? ' · ' + res.ms + 'ms' : '') + '：' + String(res.message || res.reply || ''))
            : null,
          id === 'doubao' ? h(DoubaoCdpPanel) : null,
          id === 'trae' ? h('div', { style: { marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--dmp-line)' } },
            h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
              h('span', { className: 'dmp-note' },
                cdp == null ? '正在读取 CDP 状态…' : (cdp.running ? ('CDP 端口 ' + cdp.port + ' 已就绪' + (cdp.served ? '，通道已注册' : '') + '，当前模型：' + (cdp.current || '未知')) : 'CDP 未开启（点击按钮拉起，或下方请求会自动拉起）')),
              h('button', { type: 'button', className: 'dmp-btn sm', disabled: cdpBusy, onClick: openCdp },
                cdpBusy && cdpBusyLabel.includes('拉起') ? cdpBusyLabel : '一键拉起 Trae 并开启 CDP')),
            h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: !!(cdp && cdp.exposeTraeDirect),
                disabled: cdpBusy || !cdp,
                onChange: (e) => saveCdpConfig({ exposeTraeDirect: e.target.checked }, '更新直连开关…'),
              }),
              h('span', null, L('同时露出 trae/* 直连模型（默认收起，仅用 trae-cdp/*）', 'Also expose direct trae/* models'))),
            h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: !!(cdp && cdp.traeEnableEnterprise),
                disabled: cdpBusy || !cdp,
                onChange: (e) => saveCdpConfig({ traeEnableEnterprise: e.target.checked }, '更新企业版开关…'),
              }),
              h('span', null, L('启用 Trae 企业版通道（trae-enterprise · 默认关闭）', 'Enable Trae Enterprise channel (default off)'))),
            h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: !!(cdp && cdp.traeBackfillCacheUsage),
                disabled: cdpBusy || !cdp,
                onChange: (e) => saveCdpConfig({ traeBackfillCacheUsage: e.target.checked }, '更新缓存回填开关…'),
              }),
              h('span', null, L('启用 CN 缓存用量回填（get_session_usage · 默认关闭）', 'Enable CN cache usage backfill (default off)'))),
            h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 10 } },
              h('span', { className: 'dmp-note' }, 'Trae 当前模型：'),
              h('select', {
                className: 'dmp-input dmp-select',
                style: { maxWidth: 240 },
                value: cdpPick,
                disabled: cdpBusy,
                onChange: (e) => setCdpPick(e.target.value),
              },
                h('option', { value: '' }, '选择要切换到的模型…'),
                (cdp?.models || []).filter((m) => m.name !== 'trae-solo').map((m) => h('option', { key: m.name, value: m.name, disabled: !m.selectable && cdpPick !== m.name }, m.name + (m.rate ? '（' + m.rate + '）' : '') + (!m.selectable ? ' · 不可选' : '')))),
              h('button', { type: 'button', className: 'dmp-btn sm', disabled: cdpBusy || !cdpPick, onClick: switchCdpModel },
                cdpBusy && cdpBusyLabel.includes('切换') ? cdpBusyLabel : '切换当前模型'),
              h('button', { type: 'button', className: 'dmp-btn sm', disabled: cdpBusy, onClick: refreshCdpModels },
                cdpBusy && cdpBusyLabel.includes('读取') ? cdpBusyLabel : '读取模型列表')),
            h('div', { style: { marginTop: 10 } },
              h('div', { className: 'dmp-note', style: { marginBottom: 4 } },
                '同步到 DSH 模型选择器的 CDP 模型（已选 ' + cdpSel.length + ' 个）：'),
              h('div', { style: { maxHeight: 180, overflowY: 'auto', border: '1px solid var(--dmp-line)', borderRadius: 6, padding: '4px 10px' } },
                (cdp?.models || []).map((m) => h('label', {
                  key: m.name,
                  style: { display: 'flex', alignItems: 'center', gap: 6, padding: '3px 0', fontSize: 13, cursor: 'pointer', opacity: m.selectable || m.selectedForDsh ? 1 : 0.55 },
                },
                  h('input', {
                    type: 'checkbox',
                    checked: cdpSel.includes(m.name),
                    disabled: cdpBusy || (!m.selectable && !m.selectedForDsh),
                    onChange: (e) => toggleCdpModel(m.name, e.target.checked),
                  }),
                  h('span', null, m.name === 'trae-solo' ? 'trae-solo（跟随界面当前模型）' : m.name),
                  m.rate ? h('span', { className: 'dmp-note' }, m.rate) : null,
                  m.badge ? h('span', { className: 'dmp-note' }, m.badge) : null,
                  !m.selectable ? h('span', { className: 'dmp-note' }, '（当前账号不可选）') : null))),
              h('div', { className: 'dmp-inline', style: { gap: 8, marginTop: 8, flexWrap: 'wrap' } },
                h('button', { type: 'button', className: 'dmp-btn sm', disabled: cdpBusy, onClick: () => saveCdpConfig(null, '同步到 DSH…') },
                  cdpBusy && cdpBusyLabel.includes('同步到') ? cdpBusyLabel : '保存勾选并同步到 DSH'))),
            h('p', { className: 'dmp-note', style: { marginTop: 6 } },
              '用法：DSH 里选 trae-cdp/<模型名> 会在发消息前自动把 Trae 切到该模型；选 trae-cdp/trae-solo 则跟随界面当前模型。每次提问会在 Trae 留下真实会话记录。' + (cdpMsg ? ' ' + cdpMsg : ''))) : null))
    }

    function DiagInner ({ id, kind }) {
      const [c, setC] = useState(null)
      const [f, setF] = useState(null)
      const [probeMsg, setProbeMsg] = useState('')
      const [probeTone, setProbeTone] = useState('ok')
      const [busy, setBusy] = useState(false)
      const [loadError, setLoadError] = useState('')
      const [refresh, setRefresh] = useState(0)

      useEffect(() => {
        let active = true
        setLoadError('')
        Promise.allSettled([
          api('GET', '/sources/' + encodeURIComponent(id) + '/connectivity'),
          api('GET', '/failures?limit=30'),
        ]).then(([conn, failures]) => {
          if (!active) return
          if (conn.status === 'fulfilled') setC(conn.value)
          if (failures.status === 'fulfilled') setF(failures.value)
          if (conn.status === 'rejected' || failures.status === 'rejected') {
            setLoadError(L('部分诊断数据读取失败。', 'Some diagnostics could not be loaded.'))
          }
        })
        return () => { active = false }
      }, [id, refresh])

      const probe = async () => {
        setBusy(true); setProbeMsg('')
        try {
          const r = await api('POST', '/sources/' + encodeURIComponent(id) + '/connectivity/probe', {})
          setC((old) => ({ ...(old || {}), last: r, recommended: r?.recommended || old?.recommended }))
          setProbeTone(Array.isArray(r?.methods) && r.methods.some((m) => m.ok === true) ? 'ok' : 'warn')
          setProbeMsg(r?.advice || L('检测完成。', 'Probe finished.'))
        } catch (e) { setProbeTone('err'); setProbeMsg(e.message) }
        finally { setBusy(false) }
      }
      const setPrefer = async (method) => {
        setBusy(true); setProbeMsg('')
        try {
          await api('POST', '/sources/' + encodeURIComponent(id) + '/connectivity/prefer', { method })
          setC((old) => ({ ...(old || {}), prefer: method }))
          setProbeTone('ok')
          setProbeMsg(L('已记录首选连接方式。', 'Preferred method saved.'))
        } catch (e) { setProbeTone('err'); setProbeMsg(e.message) }
        finally { setBusy(false) }
      }
      const takeover = async () => {
        setBusy(true); setProbeMsg('')
        try {
          const r = await api('POST', '/sources/' + encodeURIComponent(id) + '/gateway/takeover', {})
          setProbeTone('ok')
          setProbeMsg(r?.note || L('已切换为网关路由。', 'Gateway route enabled.'))
          setRefresh((x) => x + 1)
        } catch (e) { setProbeTone('err'); setProbeMsg(e.message) }
        finally { setBusy(false) }
      }
      const release = async () => {
        setBusy(true); setProbeMsg('')
        try {
          await api('POST', '/sources/' + encodeURIComponent(id) + '/gateway/release', {})
          setProbeTone('ok')
          setProbeMsg(L('已取消网关接管记录。', 'Gateway takeover released.'))
          setRefresh((x) => x + 1)
        } catch (e) { setProbeTone('err'); setProbeMsg(e.message) }
        finally { setBusy(false) }
      }

      const mine = normalizeFailures(f).filter((x) => x.provider === id || x.source === id || x.k === id)
      const methods = c?.last?.methods || c?.plan || []
      const displayMsg = probeMsg || c?.last?.advice || ''
      const displayTone = probeMsg
        ? probeTone
        : (Array.isArray(c?.last?.methods) && c.last.methods.some((m) => m.ok === true) ? 'ok' : 'warn')
      return h('div', null,
        h('div', { className: 'dmp-inline', style: { marginBottom: 8 } },
          h('strong', null, L('连接方式链', 'Connection methods')),
          h('span', { className: 'dmp-grow' }),
          h('button', { className: 'dmp-btn primary', disabled: busy || !c, onClick: () => void probe() }, busy ? L('检测中…', 'Testing…') : L('测试全部方式', 'Test all')),
          h('button', { className: 'dmp-btn', disabled: busy, onClick: () => setRefresh((x) => x + 1) }, L('重新读取', 'Reload'))),
        loadError ? h('div', { className: 'dmp-alert err', role: 'alert' }, loadError) : null,
        displayMsg ? h('div', { className: 'dmp-alert ' + displayTone }, displayMsg) : null,
        !c && !loadError ? h('p', { className: 'dmp-note' }, L('正在读取连接方式…', 'Loading connection methods…')) : null,
        c?.last?.testedAt ? h('p', { className: 'dmp-note' }, L('上次检测：', 'Last test: ') + fmtTime(c.last.testedAt)) : null,
        h('div', { className: 'dmp-cards' }, methods.map((m) => h('div', { key: m.id, className: 'dmp-stat' },
          h('div', { className: 'dmp-inline' },
            h('b', { style: { fontSize: 13 } }, m.label || m.id),
            h('span', { className: 'dmp-grow' }),
            c?.prefer === m.id ? h(Tag, { text: L('首选', 'Preferred'), tone: 'accent' }) : null),
          h(Tag, { text: m.ok === true ? L('已连通', 'OK') : m.ok === false ? L('未通过', 'Failed') : m.standby ? L('未启动（可选）', 'Standby') : L('未测', 'Untested'), tone: m.ok === true ? 'ok' : m.ok === false ? 'bad' : m.standby ? '' : 'warn' }),
          h('span', null, m.detail || m.note || m.desc || ''),
          m.ms != null ? h('span', { className: 'dmp-num' }, m.ms + ' ms') : null,
          c?.prefer !== m.id ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, style: { marginTop: 4, alignSelf: 'flex-start' }, onClick: () => void setPrefer(m.id) }, L('设为首选', 'Set preferred')) : null))),
        kind !== 'channel' ? h('div', { className: 'dmp-gw-bar' },
          h('span', { className: 'dmp-sub' }, c?.route
            ? L('当前已记录本机网关接管（前缀 ' + (c.route.aliasPrefix || id + '/') + '）', 'Gateway takeover active (' + (c.route.aliasPrefix || id + '/') + ')')
            : L('直连不通时，可校验并让本机网关接管该来源', 'Use local gateway takeover as fallback')),
          h('span', { className: 'dmp-grow' }),
          c?.route
            ? h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: busy, onClick: () => void release() }, L('取消网关接管', 'Release gateway'))
            : h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void takeover() }, L('用网关接管', 'Takeover via gateway'))) : null,
        h('div', { className: 'dmp-sub', style: { marginTop: 12, marginBottom: 4 } }, L('最近失败请求', 'Recent failures')),
        mine.length ? h('table', { className: 'dmp-table' },
          h('tbody', null, mine.slice(0, 10).map((x, i) => h('tr', { key: i },
            h('td', null, fmtTime(x.t || x.at)),
            h('td', null, x.model || x.m || ''),
            h('td', null, String(x.message || x.error || x.e || '').slice(0, 90))))))
          : h('div', { className: 'dmp-note' }, f ? L('没有该供应商的失败记录。', 'No failures for this provider.') : L('失败记录尚未读取。', 'Failure history not loaded.')))
    }

    /* ───────── 供应商详情容器 ───────── */
    function Detail ({ id, onBack, onOpen }) {
      const [tab, setTab] = useState('login')
      const [info, setInfo] = useState(null)
      const [models, setModels] = useState([])
      const [selected, setSelected] = useState([])
      const [contextOverrides, setContextOverrides] = useState({})
      const [msg, setMsg] = useState('')
      const [ver, setVer] = useState(0)
      const [toggling, setToggling] = useState(false)
      const kind = CHANNEL_MAP[id] ? 'channel' : 'source'

      useEffect(() => {
        let gone = false
        ;(async () => {
          let channelFacts = null
          try {
            if (kind === 'channel') {
              const st = await api('POST', '/channel/load', { id })
              const ms = modelsFromChannel(st)
              channelFacts = channelAccountFacts(st, ms)
              if (!gone) {
                setModels(ms)
                setInfo((old) => ({
                  ...(old || {}),
                  ...channelFacts,
                  ...((old?.credits || channelFacts.credits) ? { credits: { ...(old?.credits && typeof old.credits === 'object' ? old.credits : {}), ...(channelFacts.credits && typeof channelFacts.credits === 'object' ? channelFacts.credits : {}) } } : {}),
                  region: old?.region || 'cn',
                }))
              }
            } else if (kind === 'source') {
              const r = await api('GET', '/sources/' + encodeURIComponent(id) + '/models')
              if (!gone) {
                setModels(modelsFromSource(r))
                setSelected((r?.models || []).filter((m) => m?.selected === true).map((m) => m.id))
                if (r?.contextOverrides && typeof r.contextOverrides === 'object') setContextOverrides(r.contextOverrides)
              }
            }
          } catch (e) { if (!gone) setMsg(e.message) }
          try {
            const ov = await api('GET', '/overview')
            const row = ov && Array.isArray(ov.rows) ? ov.rows.find((x) => x.id === id) : null
            if (!gone) {
              setInfo(channelFacts ? {
                region: 'cn',
                ...(row || {}),
                ...channelFacts,
                ...((row?.credits || channelFacts.credits) ? { credits: { ...(row?.credits && typeof row.credits === 'object' ? row.credits : {}), ...(channelFacts.credits && typeof channelFacts.credits === 'object' ? channelFacts.credits : {}) } } : {}),
              } : (row || null))
              if (kind === 'channel') setSelected((row && row.selectedIds) || [])
              if (ov?.dshModelContext && typeof ov.dshModelContext === 'object') setContextOverrides((prev) => ({ ...ov.dshModelContext, ...(prev || {}) }))
            }
          } catch { /* ignore */ }
        })()
        return () => { gone = true }
      }, [id, kind, ver])

      const toggle = async () => {
        setToggling(true); setMsg('')
        try {
          const want = info?.enabled === false
          const res = await toggleSourceWithNotice(id, want)
          if (res.cancelled) return
          if (res.message) setMsg(res.message)
          setVer((v) => v + 1)
        } catch (e) { setMsg(e.message) }
        finally { setToggling(false) }
      }
      const saveSel = async (ids, ctxOverrides, metaList) => {
        try {
          const payload = {
            models: ids,
            ...(ctxOverrides && typeof ctxOverrides === 'object' ? { contextOverrides: ctxOverrides } : {}),
            ...(Array.isArray(metaList) && metaList.length ? { modelMeta: metaList } : {}),
          }
          await api('POST', '/sources/' + encodeURIComponent(id) + '/models', payload)
          setSelected(ids)
          if (ctxOverrides && typeof ctxOverrides === 'object') {
            setContextOverrides((prev) => {
              const next = { ...(prev || {}) }
              for (const [k, v] of Object.entries(ctxOverrides)) {
                if (v == null || v === 0 || v === '') delete next[k]
                else next[k] = Number(v)
              }
              return next
            })
          }
          setMsg(L('已保存模型选择与上下文设置（' + ids.length + ' 个）', 'Saved selection (' + ids.length + ')'))
        } catch (e) { setMsg(e.message) }
      }
      const tabs = [
        ['login', L('账号 / 登录', 'Account')],
        ['models', L('模型', 'Models')],
        ['usage', L('用量', 'Usage')],
        ['diag', L('诊断', 'Diagnostics')],
      ]
      return h('div', null,
        h('div', { className: 'dmp-inline', style: { marginBottom: 10 } },
          h('button', { className: 'dmp-btn', onClick: onBack }, '← ' + L('返回', 'Back')),
          h(Avatar, { name: (info && info.label) || id, id }),
          h('b', { style: { fontSize: 15 } }, (info && info.label) || (CHANNEL_MAP[id] && CHANNEL_MAP[id].label) || id),
          isExperimentalProvider(info || { id }) ? h('span', { style: { fontSize: 12, color: 'var(--dmp-warn)' } }, L('（测试中）', ' (Beta)')) : null,
          info ? h(Tag, { text: info.region === 'cn' ? L('国内', 'China') : L('国外', 'Global') }) : null,
          h('span', { className: 'dmp-grow' }),
          h('span', { className: 'dmp-row-meta' }, info?.enabled === false ? L('已停用', 'Disabled') : L('已启用', 'Enabled')),
          h(Switch, { on: info?.enabled !== false, disabled: toggling, onClick: () => void toggle() }),
          h('button', { className: 'dmp-btn', onClick: () => setVer((v) => v + 1) }, L('刷新', 'Refresh'))),
        h('div', { className: 'dmp-tabs' }, tabs.map(([k, lb]) => h('button', { key: k, className: 'dmp-tab' + (tab === k ? ' on' : ''), onClick: () => setTab(k) }, lb))),
        msg ? h('div', { className: 'dmp-alert ok' }, msg) : null,
        id === 'doubao' && (tab === 'login' || tab === 'models') ? h(DoubaoWorkCard, { onChanged: () => setVer((v) => v + 1) }) : null,
        h('div', { className: 'dmp-detail' },
          tab === 'login' ? h(LoginPane, { key: id, id, kind, info, reloadVersion: ver, onChanged: () => setVer((v) => v + 1) }) : null,
          tab === 'models' ? h(ModelTable, { sourceId: id, models, selected, contextOverrides, onSelect: saveSel, searchable: true, onOpenProvider: onOpen }) : null,
          tab === 'usage' ? h(UsagePane, { provider: id, credits: info?.credits }) : null,
          tab === 'diag' ? h(DiagPane, { id, kind }) : null))
    }

    /* ───────── 第三方添加 ───────── */
    function ThirdPartyTab ({ onOpen, reloadKey }) {
      const [rows, setRows] = useState(null)
      const [form, setForm] = useState({ name: '', baseUrl: '', key: '', free: false, cycle: 'forever' })
      const [msg, setMsg] = useState('')
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState(false)
      const [pendingRemove, setPendingRemove] = useState(null)
      const load = useCallback(async () => {
        try {
          const ov = await api('GET', '/overview')
          setRows((ov.rows || []).filter((r) => r.kind === 'custom' || String(r.id).startsWith('custom-')))
        } catch (e) { setErr(e.message) }
      }, [])
      useEffect(() => { void load() }, [load, reloadKey])
      const submit = async () => {
        setBusy(true); setMsg(''); setErr('')
        try {
          const r = await api('POST', '/custom-sources', form)
          setMsg(L('已添加，读取到 ' + (r?.models || 0) + ' 个模型。', 'Added with ' + (r?.models || 0) + ' models.'))
          setForm({ name: '', baseUrl: '', key: '', free: false, cycle: 'forever' })
          await load()
        } catch (e) { setErr(e.message) } finally { setBusy(false) }
      }
      const remove = (r) => setPendingRemove(r)
      const confirmRemove = async () => {
        const r = pendingRemove
        if (!r) return
        setBusy(true)
        try { await api('POST', '/sources/' + encodeURIComponent(r.id) + '/logout', {}); setPendingRemove(null); await load() }
        catch (e) { setErr(e.message) } finally { setBusy(false) }
      }
      return h('div', null,
        h('div', { className: 'dmp-detail', style: { marginBottom: 12 } },
          h('div', { className: 'dmp-sub', style: { marginBottom: 8 } }, L('接入任意 OpenAI 兼容 HTTPS 接口', 'Add any OpenAI-compatible HTTPS endpoint')),
          h('div', { className: 'dmp-field' }, h('label', null, L('名称', 'Name')), h('input', { className: 'dmp-input', value: form.name, onChange: (e) => setForm((f) => ({ ...f, name: e.target.value })) })),
          h('div', { className: 'dmp-field' }, h('label', null, L('接口地址', 'Base URL')), h('input', { className: 'dmp-input', value: form.baseUrl, placeholder: 'https://api.example.com/v1', onChange: (e) => setForm((f) => ({ ...f, baseUrl: e.target.value })) })),
          h('div', { className: 'dmp-field' }, h('label', null, 'API Key'), h(SecretInput, { value: form.key, onChange: (e) => setForm((f) => ({ ...f, key: e.target.value })) })),
          h('div', { className: 'dmp-field' }, h('label', null, L('循环', 'Cycle')), h('select', { className: 'dmp-select', value: form.cycle, onChange: (e) => setForm((f) => ({ ...f, cycle: e.target.value })) },
            h('option', { value: 'forever' }, L('永久', 'Forever')),
            h('option', { value: 'daily' }, L('每天', 'Daily')),
            h('option', { value: 'monthly' }, L('每月', 'Monthly')),
            h('option', { value: 'once' }, L('一次性', 'Once')))),
          h('div', { className: 'dmp-field' }, h('label', null, ''), h('label', { className: 'dmp-inline', style: { width: 'auto' } },
            h('input', { type: 'checkbox', checked: form.free, onChange: (e) => setForm((f) => ({ ...f, free: e.target.checked })) }),
            L('标记为免费额度', 'Mark as free'))),
          h('div', { className: 'dmp-field' }, h('label', null, ''), h('button', { className: 'dmp-btn primary', disabled: busy, onClick: () => void submit() }, busy ? L('验证中…', 'Verifying…') : L('添加并验证', 'Add & verify')))),
        err ? h('div', { className: 'dmp-alert err' }, err) : null,
        msg ? h('div', { className: 'dmp-alert ok' }, msg) : null,
        h('div', { className: 'dmp-sub', style: { marginBottom: 6 } }, L('已添加的第三方来源', 'Added sources')),
        !rows ? h('div', { className: 'dmp-empty' }, L('读取中…', 'Loading…'))
          : rows.length ? rows.map((r) => h('div', { key: r.id, className: 'dmp-row' },
            h(Avatar, { name: r.label, id: r.id }),
            h('div', { className: 'dmp-main', onClick: () => onOpen(r.id) },
              h('div', { className: 'dmp-name' }, r.label),
              h('div', { className: 'dmp-meta' }, h('span', null, r.pricing?.text || ''), h('span', null, L('模型 ', 'Models ') + fmt(r.models)))),
            h('button', { className: 'dmp-btn sm', onClick: () => onOpen(r.id) }, L('管理', 'Manage')),
            h('button', { className: 'dmp-btn danger sm', onClick: () => remove(r) }, L('删除', 'Remove'))))
            : h('div', { className: 'dmp-empty' }, L('还没有自定义来源。', 'No custom sources yet.')),
        pendingRemove ? h(ConfirmModal, {
          title: L('删除第三方来源', 'Remove custom provider'),
          message: L(`确定删除「${pendingRemove.label}」及其保存的 Key？`, `Remove "${pendingRemove.label}" and its saved key?`),
          confirmText: L('确认删除', 'Delete'),
          danger: true,
          busy,
          onConfirm: () => void confirmRemove(),
          onCancel: () => setPendingRemove(null),
        }) : null)
    }

