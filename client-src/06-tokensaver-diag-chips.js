    const SB = { type: 'button', className: 'dmp-btn sm' }
    const PB = { type: 'button', className: 'dmp-btn primary sm' }
    const NM = { className: 'dmp-note', style: { margin: 0 } }
    const AOK = { className: 'dmp-alert ok', style: { margin: 0 } }
    const AER = { className: 'dmp-alert err', style: { margin: 0 } }
    let _gDict = null
    let _gLoad = null
    let _tipFn = null
    const ensureGlossary = () => {
      if (_gDict) return Promise.resolve(_gDict)
      if (!_gLoad) _gLoad = api('GET', '/ui/glossary').then((r) => { _gDict = r?.items || {}; return _gDict }).catch(() => { _gLoad = null; return {} })
      return _gLoad
    }
    const gTerm = (k, lb) => h('span', {
      className: 'dmp-term', role: 'button', tabIndex: 0,
      onMouseEnter: (e) => _tipFn?.('open', k, e.currentTarget),
      onMouseLeave: () => _tipFn?.('close'),
      onClick: (e) => { e.preventDefault?.(); e.stopPropagation?.(); _tipFn?.('pin', k, e.currentTarget) },
      onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault?.(); _tipFn?.('pin', k, e.currentTarget) } },
    }, lb, h('span', { className: 'dmp-term-q', 'aria-hidden': 'true' }, '?'))
    function GlobalTipCard () {
      const [tip, setTip] = useState(null)
      const [dict, setDict] = useState(() => _gDict || {})
      const tmRef = useRef(null)
      const cardRef = useRef(null)
      useEffect(() => {
        let on = true
        void ensureGlossary().then((d) => { if (on) setDict(d) })
        const clr = () => { if (tmRef.current) { clearTimeout(tmRef.current); tmRef.current = null } }
        _tipFn = (act, k, el) => {
          if (act === 'close') { clr(); tmRef.current = setTimeout(() => { tmRef.current = null; setTip((p) => (p && !p.pinned ? null : p)) }, 160); return }
          if (!_gDict) void ensureGlossary().then((d) => { if (on) setDict((p) => (p === d ? p : d)) })
          clr()
          const vw = (typeof window !== 'undefined' && window.innerWidth) || 1024
          const vh = (typeof window !== 'undefined' && window.innerHeight) || 768
          const r = el?.getBoundingClientRect?.() || { left: 24, top: 80, bottom: 100 }
          const left = Math.max(12, Math.min(r.left, vw - Math.min(340, vw - 24) - 12))
          const xy = r.bottom + 210 < vh ? { left, top: Math.max(12, r.bottom + 8), bottom: 'auto' } : { left, top: 'auto', bottom: Math.max(12, vh - r.top + 8) }
          setTip((p) => (act === 'pin' ? (p && p.pinned && p.key === k ? null : { key: k, pinned: true, ...xy }) : (!p?.pinned || p.key === k ? { key: k, pinned: Boolean(p?.pinned), ...xy } : p)))
        }
        return () => { on = false; clr(); _tipFn = null }
      }, [])
      useEffect(() => {
        if (!tip) return undefined
        const onDoc = (e) => { const t = e?.target; if (!cardRef.current?.contains?.(t) && !t?.closest?.('.dmp-term,.dmp-term-q')) setTip(null) }
        const onKey = (e) => { if (e?.key === 'Escape') setTip(null) }
        document?.addEventListener?.('mousedown', onDoc); window?.addEventListener?.('keydown', onKey)
        return () => { document?.removeEventListener?.('mousedown', onDoc); window?.removeEventListener?.('keydown', onKey) }
      }, [tip])
      const it = tip ? (dict[tip.key] || getTokenSaverGlossary()[tip.key]) : null
      if (!tip || !it) return null
      return h('div', {
        ref: cardRef, className: 'dmp-tip-card', role: 'tooltip',
        style: { left: tip.left, ...(tip.top !== 'auto' ? { top: tip.top } : { bottom: tip.bottom }) },
        onMouseEnter: () => { if (tmRef.current) { clearTimeout(tmRef.current); tmRef.current = null } },
        onMouseLeave: () => _tipFn?.('close'),
      },
      h('div', { className: 'dmp-tip-head' }, h('span', null, it.title), it.tag ? h('span', { className: 'dmp-tag ' + (it.tagTone || '') }, it.tag) : null, h('span', GRW), h('button', { type: 'button', className: 'dmp-tip-close', onClick: () => setTip(null) }, '×')),
      h('div', null, it.summary),
      it.detail ? h('div', { className: 'dmp-sub', style: { fontSize: 11.5, lineHeight: 1.5 } }, it.detail) : null,
      it.advice ? h('div', { className: 'dmp-tip-advice' }, h('strong', null, L('建议：', 'Tip: ')), it.advice) : null)
    }
    /* ───────── Token节省（全链路省流 + 低频提醒） ───────── */
    function TokenSaverTab () {
      const [status, setStatus] = useState(null)
      const [draft, setDraft] = useState(null)
      const [audit, setAudit] = useState(null)
      const [memos, setMemos] = useState([])
      const [newMemoKey, setNewMemoKey] = useState('')
      const [newMemoVal, setNewMemoVal] = useState('')
      const [prefixText, setPrefixText] = useState('')
      const [coreToolsText, setCoreToolsText] = useState('')
      const [compactPreview, setCompactPreview] = useState(null)
      const [compactSession, setCompactSession] = useState('')
      const [compactBusy, setCompactBusy] = useState(false)
      const [showCompactSummary, setShowCompactSummary] = useState(false)
      const [gwModels, setGwModels] = useState([])
      const [dirty, setDirty] = useState(false)
      const [savedAt, setSavedAt] = useState(null)
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const [msg, setMsg] = useState('')
      const [riskConfirm, setRiskConfirm] = useState(null)
      const [tipState, setTipState] = useState(null)
      const tipTimerRef = useRef(null)
      const tipCardRef = useRef(null)
      const aliveRef = useRef(true)
      useEffect(() => {
        aliveRef.current = true
        return () => { aliveRef.current = false }
      }, [])
      const glossary = useMemo(() => getTokenSaverGlossary(), [])
      const occMeta = useMemo(() => ({
        tools: { label: L('工具 Schema', 'Tools schema'), color: '#3b82f6' },
        toolOutputs: { label: L('工具返回日志', 'Tool outputs'), color: '#f59e0b' },
        history: { label: L('历史对话', 'Dialogue history'), color: '#10b981' },
        system: { label: L('系统规则', 'System prompt'), color: '#8b5cf6' },
        images: { label: L('图片输入', 'Images'), color: '#ec4899' },
      }), [])

      const cancelCloseTip = useCallback(() => {
        if (tipTimerRef.current) { clearTimeout(tipTimerRef.current); tipTimerRef.current = null }
      }, [])

      const computeTipPos = (el) => {
        const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1024
        const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 768
        const rect = el && typeof el.getBoundingClientRect === 'function'
          ? el.getBoundingClientRect()
          : { left: 24, top: 80, bottom: 100 }
        const width = Math.min(340, vw - 24)
        const left = Math.max(12, Math.min(rect.left, vw - width - 12))
        if (rect.bottom + 210 < vh) return { left, top: Math.max(12, rect.bottom + 8), bottom: 'auto' }
        return { left, top: 'auto', bottom: Math.max(12, vh - rect.top + 8) }
      }

      const openTermTip = useCallback((key, el, pinned = false) => {
        if (!glossary[key]) return
        cancelCloseTip()
        const pos = computeTipPos(el)
        setTipState((prev) => {
          if (!pinned && prev?.pinned && prev.key !== key) return prev
          return { key, pinned: pinned || (prev?.pinned && prev.key === key) || false, ...pos }
        })
      }, [glossary, cancelCloseTip])

      const scheduleCloseTip = useCallback(() => {
        cancelCloseTip()
        tipTimerRef.current = setTimeout(() => {
          tipTimerRef.current = null
          setTipState((prev) => (prev && !prev.pinned ? null : prev))
        }, 160)
      }, [cancelCloseTip])

      const togglePinTip = useCallback((key, el, e) => {
        if (e) { e.preventDefault?.(); e.stopPropagation?.() }
        if (!glossary[key]) return
        cancelCloseTip()
        const pos = computeTipPos(el)
        setTipState((prev) => (prev && prev.pinned && prev.key === key ? null : { key, pinned: true, ...pos }))
      }, [glossary, cancelCloseTip])

      useEffect(() => () => cancelCloseTip(), [cancelCloseTip])

      useEffect(() => {
        if (!tipState) return undefined
        const onDoc = (e) => {
          const t = e?.target
          if (tipCardRef.current && typeof tipCardRef.current.contains === 'function' && tipCardRef.current.contains(t)) return
          if (t && typeof t.closest === 'function' && (t.closest('.dmp-term') || t.closest('.dmp-term-q'))) return
          setTipState(null)
        }
        const onKey = (e) => { if (e?.key === 'Escape') setTipState(null) }
        if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('mousedown', onDoc)
        if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('keydown', onKey)
        return () => {
          if (typeof document !== 'undefined' && document.removeEventListener) document.removeEventListener('mousedown', onDoc)
          if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('keydown', onKey)
        }
      }, [tipState])

      const renderTerm = (key, label, extraStyle) => h('span', {
        className: 'dmp-term',
        role: 'button',
        tabIndex: 0,
        style: extraStyle,
        title: L('悬停或点击查看通俗解释', 'Hover or click for plain explanation'),
        onMouseEnter: (e) => openTermTip(key, e.currentTarget, false),
        onMouseLeave: scheduleCloseTip,
        onClick: (e) => togglePinTip(key, e.currentTarget, e),
        onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') togglePinTip(key, e.currentTarget, e) },
      }, label, h('span', { className: 'dmp-term-q', 'aria-hidden': 'true' }, '?'))

      const renderSegBtnWithTip = (tipKey, isOn, label, onSelect) => h('button', {
        key: tipKey || label,
        type: 'button',
        className: 'dmp-seg-btn' + (isOn ? ' on' : ''),
        onMouseEnter: tipKey ? (e) => openTermTip(tipKey, e.currentTarget, false) : undefined,
        onMouseLeave: tipKey ? scheduleCloseTip : undefined,
        onClick: onSelect,
      },
      label,
      tipKey ? h('span', {
        className: 'dmp-term-q',
        title: L('点击固定解释', 'Click to pin explanation'),
        onClick: (e) => togglePinTip(tipKey, e.currentTarget?.parentElement || e.currentTarget, e),
      }, '?') : null)

      const confirmRisk = (kind, onConfirm) => {
        const w = getTokenRiskWarning(kind)
        if (!w) { onConfirm(); return }
        setRiskConfirm({ ...w, onConfirm: () => { onConfirm(); setRiskConfirm(null) } })
      }

      const applyLoaded = (st) => {
        if (!st?.config) return
        setStatus(st)
        setDraft({ ...st.config })
        setPrefixText((st.config.disabledToolPrefixes || []).join(', '))
        setCoreToolsText((st.config.lazyCoreTools || []).join(', '))
        setDirty(false)
      }

      const loadCompactPreview = useCallback(async (sessKey = '') => {
        try {
          const qs = sessKey ? `?session=${encodeURIComponent(sessKey)}` : ''
          const pv = await api('GET', '/token-saver/compact/preview' + qs)
          if (!aliveRef.current) return
          setCompactPreview(pv)
          if (pv?.sessionKey && !sessKey) setCompactSession(pv.sessionKey)
        } catch { /* ignore */ }
      }, [])

      const loadAll = useCallback(async () => {
        setErr('')
        try {
          const [st, memoRes, pvRes, modRes] = await Promise.all([
            api('GET', '/token-saver/config'),
            api('GET', '/token-saver/memo').catch(() => ({ items: [] })),
            api('GET', '/token-saver/compact/preview').catch(() => null),
            api('GET', '/web-bridge/models').catch(() => ({ models: [] })),
          ])
          if (!aliveRef.current) return
          applyLoaded(st)
          setMemos(Array.isArray(memoRes?.items) ? memoRes.items : [])
          if (pvRes) {
            setCompactPreview(pvRes)
            if (pvRes.sessionKey) setCompactSession(pvRes.sessionKey)
          }
          setGwModels(Array.isArray(modRes?.models) ? modRes.models.slice(0, 120) : [])
        } catch (e) {
          if (!aliveRef.current) return
          setErr(e?.message || L('加载 Token 节省配置失败', 'Failed to load Token Saver config'))
        }
      }, [])

      useEffect(() => { void loadAll() }, [loadAll])

      const patchDraft = (patch) => {
        setDraft((prev) => ({ ...(prev || {}), ...patch }))
        setDirty(true)
        setMsg('')
      }

      const saveConfig = async () => {
        if (!draft) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const disabledToolPrefixes = prefixText.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)
          const lazyCoreTools = coreToolsText.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)
          const res = await api('POST', '/token-saver/config', { ...draft, disabledToolPrefixes, lazyCoreTools })
          if (!aliveRef.current) return
          applyLoaded(res)
          if (typeof window.__dmpSetTokenSaverEnabled === 'function') window.__dmpSetTokenSaverEnabled(res?.config?.enabled === true)
          else notifyTokenSaverChanged(res?.config?.enabled === true)
          setSavedAt(Date.now())
          setMsg(L('已保存 Token 节省配置。', 'Token Saver config saved.'))
        } catch (e) {
          if (!aliveRef.current) return
          setErr(e?.message || L('保存失败', 'Save failed'))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const executeCompactNow = async () => {
        setCompactBusy(true); setErr(''); setMsg('')
        try {
          const res = await api('POST', '/token-saver/compact/run', {
            sessionKey: compactSession || compactPreview?.sessionKey || '',
            summaryModel: draft?.compactSummaryModel || '',
            keepRecentTurns: draft?.compactKeepRecentTurns || 6,
          })
          if (!aliveRef.current) return
          if (res?.preview) setCompactPreview(res.preview)
          const st = await api('GET', '/token-saver/config').catch(() => null)
          if (!aliveRef.current) return
          if (st) setStatus(st)
          setShowCompactSummary(true)
          const cp = res?.checkpoint
          setMsg(cp
            ? L(`已生成 Compact 检查点（${cp.mode === 'llm-summary' ? cp.model : '本地提取兜底'}）：~${fmtTokens(cp.beforeTokens)} → ~${fmtTokens(cp.afterTokens)}。下轮对话自动重放，可随时撤销。`,
                `Compact checkpoint created (~${fmtTokens(cp.beforeTokens)} → ~${fmtTokens(cp.afterTokens)}). Replays next turn; undoable anytime.`)
            : L('已生成 Compact 检查点。', 'Compact checkpoint created.'))
        } catch (e) {
          if (!aliveRef.current) return
          setErr(e?.message || L('执行 Compact 压缩失败', 'Compact failed'))
        } finally {
          if (aliveRef.current) setCompactBusy(false)
        }
      }

      const confirmAndCompact = () => {
        const pv = compactPreview
        if (!pv?.canCompact) {
          setErr(L('当前会话可压缩的早期历史不足，或尚未经过本机网关转发。', 'Not enough earlier gateway-routed history to compact yet.'))
          return
        }
        const sumModel = draft?.compactSummaryModel || pv.summaryModel || L('当前会话模型', 'Current model')
        setRiskConfirm({
          danger: false,
          title: L('确认执行网关 Compact 历史压缩？', 'Run gateway Compact checkpoint?'),
          message: L(
            `会话：${pv.sessionKey}\n将压缩早期 ${pv.earlyCount} 条消息（保留最近 ${draft?.compactKeepRecentTurns || pv.keepRecentTurns} 轮原文）\n摘要模型：${sumModel}（失败自动回退本地提取兜底）\n当前约 ~${fmtTokens(pv.beforeTokens)} → 预计压缩至 ~${fmtTokens(pv.estAfterTokens)}（预计省 ~${fmtTokens(pv.estSavedTokens)}）\n需重算 1 次前缀缓存（~${fmtTokens(pv.recomputeTokens)}），按当前折扣预计约 ${pv.paybackTurns} 轮回本。\n压缩后可随时点击「撤销压缩」恢复原文。`,
            `Session: ${pv.sessionKey}\nCompress ${pv.earlyCount} early messages (keep last ${draft?.compactKeepRecentTurns || pv.keepRecentTurns} turns)\nSummary model: ${sumModel}\nEst: ~${fmtTokens(pv.beforeTokens)} → ~${fmtTokens(pv.estAfterTokens)} (save ~${fmtTokens(pv.estSavedTokens)})\n1x prefix recompute, est. payback ~${pv.paybackTurns} turns. Undoable anytime.`,
          ),
          confirmText: L('立即压缩', 'Compact now'),
          onConfirm: () => { setRiskConfirm(null); void executeCompactNow() },
        })
      }

      const undoCompact = async () => {
        setCompactBusy(true); setErr(''); setMsg('')
        try {
          const res = await api('POST', '/token-saver/compact/clear', { sessionKey: compactSession || compactPreview?.sessionKey || '' })
          if (!aliveRef.current) return
          if (res?.preview) setCompactPreview(res.preview)
          const st = await api('GET', '/token-saver/config').catch(() => null)
          if (!aliveRef.current) return
          if (st) setStatus(st)
          setShowCompactSummary(false)
          setMsg(L('已撤销 Compact 检查点，下轮请求将恢复完整原文。', 'Compact checkpoint removed; full history restored next turn.'))
        } catch (e) {
          if (!aliveRef.current) return
          setErr(e?.message || L('撤销失败', 'Undo failed'))
        } finally {
          if (aliveRef.current) setCompactBusy(false)
        }
      }

      const runAudit = async () => {
        setBusy(true); setErr('')
        try {
          const res = await api('GET', '/token-saver/audit')
          if (!aliveRef.current) return
          setAudit(res)
        } catch (e) {
          if (!aliveRef.current) return
          setErr(e?.message || L('审计失败', 'Audit failed'))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const dismissAlerts = async (id = 'all') => {
        try {
          const res = await api('POST', '/token-saver/alert/dismiss', { id })
          if (!aliveRef.current) return
          setStatus(res)
          notifyTokenSaverChanged(res?.config?.enabled === true)
        } catch { /* ignore */ }
      }

      const resetCounters = async () => {
        try {
          const res = await api('POST', '/token-saver/stats/reset', {})
          if (!aliveRef.current) return
          setStatus(res)
          setMsg(L('已清零统计计数。', 'Counters reset.'))
        } catch { /* ignore */ }
      }

      const clearProfileData = async () => {
        try {
          const res = await api('POST', '/token-saver/profile/clear', {})
          if (!aliveRef.current) return
          setStatus(res)
          setMsg(L('已清空历史占用率画像（节省统计已保留）。', 'Occupancy profile cleared (savings stats kept).'))
        } catch { /* ignore */ }
      }

      const appendPrefixes = (toAdd) => {
        const cur = prefixText.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)
        const set = new Set(cur)
        for (const p of (toAdd || [])) if (p) set.add(String(p).trim())
        setPrefixText([...set].join(', '))
        patchDraft({ toolFilterEnabled: true })
      }

      const addUnusedPrefix = (prefix) => {
        if (!prefix) return
        confirmRisk('tool_prune_on', () => {
          appendPrefixes([prefix])
          setMsg(L(`已将「${prefix}」加入过滤草稿，点击底部「保存配置」生效。`, `Added "${prefix}" to filter draft. Click Save config.`))
        })
      }

      const applyOptimizerRec = (rec) => {
        if (!rec) return
        if (rec.actionType === 'run_audit') {
          void runAudit()
          return
        }
        if (rec.actionType === 'hint') {
          setMsg(L('请前往「视觉桥接」页签开启 OCR 优先与原图压缩。', 'Open the Vision Bridge tab to enable OCR-first hybrid and image compression.'))
          return
        }
        const doApply = () => {
          if (rec.actionType === 'add_prefixes' && Array.isArray(rec.prefixes)) {
            appendPrefixes(rec.prefixes)
          } else if (rec.patch && typeof rec.patch === 'object') {
            patchDraft(rec.patch)
          }
          setMsg(L(`已将建议「${rec.title}」填入草稿，点击底部「保存配置」生效。`, `Applied "${rec.title}" to draft. Click Save config.`))
        }
        if (rec.riskKind) confirmRisk(rec.riskKind, doApply)
        else doApply()
      }

      const addMemo = async () => {
        if (!newMemoKey.trim() || !newMemoVal.trim()) return
        setBusy(true); setErr('')
        try {
          await api('POST', '/token-saver/memo', { action: 'save', key: newMemoKey.trim(), value: newMemoVal.trim() })
          if (!aliveRef.current) return
          setNewMemoKey(''); setNewMemoVal('')
          const m = await api('GET', '/token-saver/memo')
          if (!aliveRef.current) return
          setMemos(Array.isArray(m?.items) ? m.items : [])
        } catch (e) {
          if (!aliveRef.current) return
          setErr(e?.message || L('保存记忆失败', 'Failed to save memo'))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const delMemo = async (key) => {
        try {
          await api('POST', '/token-saver/memo', { action: 'delete', key })
          if (!aliveRef.current) return
          setMemos((prev) => prev.filter((x) => x.key !== key))
        } catch { /* ignore */ }
      }

      if (!draft) return h('div', { className: 'dmp-note' }, err || L('正在加载 Token 节省配置…', 'Loading Token Saver…'))
      const st = status?.stats || {}
      const alerts = Array.isArray(status?.alerts) ? status.alerts : []
      const groups = Array.isArray(st.lastTopToolGroups) ? st.lastTopToolGroups : []
      const orchInfo = status?.orchestrator || {}
      const pvSessions = Array.isArray(compactPreview?.sessions) ? compactPreview.sessions : []
      const activeCp = compactPreview?.checkpoint || null
      const report = status?.profileReport || null

      return h('div', { style: { display: 'grid', gap: 12, paddingBottom: 16 } },
        h('div', { className: 'dmp-cards' },
          h('div', {
            className: 'dmp-stat',
            title: L(
              `累计估算输入 ~${fmtTokens(st.inputTokensBeforeEst || 0)} · 累计节省 ~${fmtTokens(st.savedTokensEst || 0)}（${st.savedRatioPct || 0}%）· 已持久化防重启清零`,
              `Est. input ~${fmtTokens(st.inputTokensBeforeEst || 0)} · saved ~${fmtTokens(st.savedTokensEst || 0)} (${st.savedRatioPct || 0}%) · persisted across restarts`,
            ),
          },
          h('b', null, `${fmtTokens(st.savedTokensEst || 0)} (${st.savedRatioPct || 0}%)`),
          h('span', null, st.lastSavedRatioPct > 0
            ? L(`累计估算节省（最近一轮 ${st.lastSavedRatioPct}%）`, `Est. saved (last turn ${st.lastSavedRatioPct}%)`)
            : L('累计估算节省 Token / 节省率', 'Est. tokens saved / ratio'))),
          h('div', { className: 'dmp-stat' }, h('b', null, `${st.lastToolsCount || 0} / ~${fmtTokens(st.lastToolsTokensEst || 0)}`), h('span', null, L('最近工具数 / Schema 占用', 'Tools / Schema est.'))),
          h('div', { className: 'dmp-stat' }, h('b', null, String(st.prefixChanges || 0)), h('span', null, L('前缀变动次数', 'Prefix churns'))),
          h('div', { className: 'dmp-stat' }, h('b', null, String(st.compactCount || 0)), h('span', null, L('Compact 检查点次数', 'Compact runs')))),

        h('div', { className: 'dmp-note', style: { margin: 0, borderLeft: '3px solid var(--dmp-accent)' } },
          h('strong', null, L('生效范围说明：', 'Scope notice: ')),
          L('深度 Schema 瘦身、工具按需休眠代理（dmp_tool_search / dmp_tool_call）、RTK 日志压缩、旧输出折叠与网关 Compact 检查点仅对「经本插件本机网关转发」的模型生效；绕过本网关的独立插件直连模型不会经过这些改写（静态表达模式提示词与 dmp_repo_map / dmp_fact_memo 工具为宿主级挂载，全渠道通用）。',
            'Deep schema slimming, lazy tool proxy, RTK compression, Observation Masking, and gateway Compact checkpoints apply only to requests routed through this plugin’s local gateway. Direct third-party plugins bypass these rewrites (static style prompts and host tools apply globally).'),
          h('div', { style: { marginTop: 4, fontSize: 11.5, color: 'var(--dmp-dim)' } },
            L('提示：页面中带蓝色虚线或「?」的名词，鼠标悬停或点击即可弹出通俗解释。',
              'Tip: hover or click any dashed term or "?" badge for a plain explanation.'))),

        alerts.length ? h('div', { className: 'dmp-alert warn', style: { display: 'grid', gap: 6 } },
          h('div', { className: 'dmp-inline', style: { justifyContent: 'space-between' } },
            h('strong', null, L(`待处理省流提醒（${alerts.length}）`, `Token-saving alerts (${alerts.length})`)),
            h('button', { ...SB, onClick: () => void dismissAlerts('all') }, L('全部忽略', 'Dismiss all'))),
          alerts.slice(0, 4).map((a) => h('div', { key: a.id, style: { fontSize: 12 } },
            `${a.message} — ${a.hint}`))) : null,

        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' },
            renderTerm('occupancy_profile', L('历史占用率分析 & 针对性优化', 'Occupancy Profiler & Targeted Optimizer')),
            h('span', { className: 'dmp-tag ok' }, L('零原文 · 仅统计占比', 'Zero-content · numbers only')),
            report?.samples > 0 ? h('span', { className: 'dmp-tag' }, L(`样本 ${report.samples} 次`, `${report.samples} samples`)) : null,
            h('span', { className: 'dmp-grow' }),
            h('label', { className: 'dmp-inline', style: { gap: 5, cursor: 'pointer', fontSize: 11.5 } },
              h(Switch, { on: draft.telemetryEnabled !== false, onClick: () => patchDraft({ telemetryEnabled: draft.telemetryEnabled === false }) }),
              h('span', null, L('记录画像', 'Profile'))),
            h('button', { ...SB, disabled: busy || !report?.samples, onClick: () => void clearProfileData() }, L('清空画像', 'Clear'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            report && report.samples > 0 ? h(React.Fragment, null,
              h('div', { className: 'dmp-occ-bar', title: L('各部分历史累计估算 Token 占比（不含任何原文）', 'Historical share by token category (zero text stored)') },
                (report.breakdown || []).filter((b) => b.pct > 0).map((b) => h('div', {
                  key: b.key,
                  className: 'dmp-occ-seg',
                  style: { width: `${b.pct}%`, background: occMeta[b.key]?.color || '#64748b' },
                  title: `${occMeta[b.key]?.label || b.key}: ${b.pct}% (均 ~${fmtTokens(b.avgPerReq)}/次)`,
                }))),
              h('div', { className: 'dmp-occ-legend' },
                (report.breakdown || []).map((b) => h('span', { key: b.key },
                  h('span', { className: 'dmp-occ-dot', style: { background: occMeta[b.key]?.color || '#64748b' } }),
                  `${occMeta[b.key]?.label || b.key} ${b.pct}%（均 ~${fmtTokens(b.avgPerReq)}）`)),
                h('span', { className: 'dmp-sub' }, L(`· 平均 ${report.avgTurns || 0} 轮 · 长对话占比 ${report.longSessionRatioPct || 0}%`, `· Avg ${report.avgTurns || 0} turns · Long ${report.longSessionRatioPct || 0}%`))),
              report.unusedMcpGroups?.length ? h('div', { style: { display: 'grid', gap: 6 } },
                h('div', { className: 'dmp-sub', style: { fontWeight: 600 } }, L('高占用 · 几乎零使用的 MCP 分组（只统计分组名与调用次数）：', 'High-cost, rarely-used MCP groups:')),
                h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
                  h('thead', null, h('tr', null,
                    h('th', null, L('MCP 分组', 'Group')),
                    h('th', null, L('每轮均占', 'Avg/req')),
                    h('th', null, L('总占比', 'Share')),
                    h('th', null, L('历史调用/出现', 'Calls/seen')),
                    h('th', null, L('操作', 'Action')))),
                  h('tbody', null, report.unusedMcpGroups.map((g) => h('tr', { key: g.group },
                    h('td', null, g.group),
                    h('td', null, `~${fmtTokens(g.avgTokensPerReq)}`),
                    h('td', null, `${g.sharePct}%`),
                    h('td', null, `${g.callsCount} / ${g.seenReqs}`),
                    h('td', null, g.alreadyFiltered
                      ? h('span', { className: 'dmp-tag ok' }, L('已过滤', 'Filtered'))
                      : h('button', { ...SB, onClick: () => addUnusedPrefix(g.prefix) }, L('一键加入过滤', 'Filter'))))))))) : null,
              report.recommendations?.length ? h('div', { style: { display: 'grid', gap: 6 } },
                h('div', { className: 'dmp-sub', style: { fontWeight: 600 } }, L('针对性优化建议（按预计省流比例排序，点击只改草稿需点保存）：', 'Targeted recommendations (updates draft only):')),
                report.recommendations.map((rec) => h('div', { key: rec.id, className: 'dmp-rec-item' },
                  h('div', { style: { flex: 1, minWidth: 200, display: 'grid', gap: 2 } },
                    h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
                      h('strong', { style: { fontSize: 12.5 } }, rec.title),
                      h('span', { className: 'dmp-tag ok' }, L(`预计省 ~${rec.estSavePct}%`, `Est. -${rec.estSavePct}%`))),
                    h('div', { className: 'dmp-sub', style: { fontSize: 11.5 } }, rec.reason)),
                  rec.actionType !== 'hint' ? h('button', {
                    type: 'button',
                    className: 'dmp-btn sm primary',
                    onClick: () => applyOptimizerRec(rec),
                  }, rec.actionType === 'run_audit' ? L('立即扫描', 'Scan') : L('一键应用到草稿', 'Apply to draft')) : null))) : h('div', NM, L('当前各模块配置已较均衡，暂无明显可优化大户。', 'No major unoptimized bottlenecks detected right now.')))
              : h('div', NM, L('暂无历史画像样本；通过本机网关正常对话几轮后，这里会自动展示 Token 占比条与针对性优化建议（只统计数字占比，绝不保存任何聊天文字）。', 'No samples yet. After a few gateway-routed turns, occupancy shares and targeted tips will appear here (numbers only, zero text stored).')))),

        h('section', { className: 'dmp-section', style: { borderColor: 'rgba(245,158,11,.45)' } },
          h('div', { className: 'dmp-section-title' },
            h('span', null, L('成本分析：当心「省了字数，反而多花钱」（必读）', 'Cost warning: fewer chars can cost MORE (read first)')),
            h('span', { className: 'dmp-tag warn' }, L('高缓存会话必看', 'Cache-aware'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8, fontSize: 12, lineHeight: 1.6 } },
            h('div', null,
              L('大多数云端 API（DeepSeek / Anthropic / OpenAI）的「缓存命中读价」只有正常输入价的 1/10（如 $0.10/1M vs $1/1M）。以第 20 轮 100K 上下文为例：',
                'Cached reads cost ~10% of uncached input ($0.10/1M vs $1/1M). On a 100K-token, 95%-cached session:')),
            h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
              h('thead', null, h('tr', null,
                h('th', null, L('做法', 'Strategy')),
                h('th', null, L('实际计费明细', 'Billing math')),
                h('th', null, L('本轮估算费用', 'Turn cost')))),
              h('tbody', null,
                h('tr', null,
                  h('td', null, L('不动旧历史（保缓存命中）', 'Keep history untouched')),
                  h('td', null, L('命中 98K × $0.10 + 新增 2K × $1.00', '98K cached × $0.10 + 2K new × $1.00')),
                  h('td', null, h('span', { className: 'dmp-tag ok' }, '$0.0118'))),
                h('tr', null,
                  h('td', null, L('强改靠前旧消息（省 30% 字数 → 70K）', 'Rewrite early msg (-30% → 70K)')),
                  h('td', null, L('前缀断裂：70K × $1.00（缓存全废）', 'Prefix invalidated: 70K × $1.00')),
                  h('td', null, h('span', { className: 'dmp-tag warn' }, L('$0.0700（贵近 6 倍！）', '$0.0700 (~6x more!)'))))))),
            h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 } },
              h('div', { style: { padding: '6px 9px', border: '1px solid var(--dmp-line)', borderRadius: 7 } },
                h('strong', { style: { color: '#15803d' } }, L('安全 · 零缓存反噬：', 'Safe (zero cache break): ')),
                L('新尾部工具输出首次到达压缩并重放、网页 BM25 预压缩、原图缓存缩放、只提示不改请求的提醒开关。', 'Fresh-tail compression with replay, web BM25 precompress, image compression, read-only alerts.')),
              h('div', { style: { padding: '6px 9px', border: '1px solid var(--dmp-line)', borderRadius: 7 } },
                h('strong', { style: { color: '#b45309' } }, L('高风险 · 改前缀需谨慎：', 'Risky (mutates prefix): ')),
                L('中途改 MCP 工具表/精简描述、滑窗折叠旧历史、关闭缓存盈亏保护、中途切表达模式（建议开新会话前固定）。', 'Mid-session tool edits, sliding masking, turning off cache guard, mid-session style switch.'))),
            h('div', { className: 'dmp-sub' },
              L('三条铁律：① 保持「前缀缓存盈亏保护」+「分块锚点」常开；② 工具表、系统提示与表达模式只在「开新会话前」调整并固定；③ 宁可在长对话里用 /compact 或新开会话，也别每轮滑窗篡改旧历史。',
                '3 rules: (1) Keep Cache Guard + Block Anchoring ON; (2) Lock tools/style before starting a session; (3) Prefer /compact or a new session over per-turn sliding rewrites.')))),

        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' },
            h('span', null, L('低打扰提醒与表达风格（保 KV 缓存 · 可关可调频）', 'Gentle alerts & concise style')),
            h('span', { className: 'dmp-grow' }),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h(Switch, { on: draft.enabled === true, onClick: () => patchDraft({ enabled: !(draft.enabled === true) }) }),
              h('span', null, draft.enabled ? L('已启用', 'On') : L('已关闭', 'Off')))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            h('div', { className: 'dmp-inline', style: { gap: 12, flexWrap: 'wrap', alignItems: 'center' } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, { on: draft.sessionAlertEnabled !== false, onClick: () => patchDraft({ sessionAlertEnabled: draft.sessionAlertEnabled === false }) }),
                h('span', null, L('长对话提醒（建议新开会话或执行 ', 'Long-session alert (new chat or '), renderTerm('compact', '/compact'), L('）', ')'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, { on: draft.prefixAlertEnabled !== false, onClick: () => patchDraft({ prefixAlertEnabled: draft.prefixAlertEnabled === false }) }),
                h('span', null, L('前缀变动提醒（保护 ', 'Prefix-change alert (protect '), renderTerm('kv_cache', L('KV 缓存', 'KV cache')), L('命中率）', ' hit rate)')))),
            h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 } },
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('提醒冷却间隔（分钟）', 'Alert cooldown (min)')),
                h('input', { type: 'number', min: 2, max: 180, className: 'dmp-input', value: draft.alertCooldownMin ?? 15, onChange: (e) => patchDraft({ alertCooldownMin: Number(e.target.value) || 15 }) })),
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('长对话轮次阈值', 'Turn threshold')),
                h('input', { type: 'number', min: 6, max: 200, className: 'dmp-input', value: draft.sessionAlertTurnThreshold ?? 20, onChange: (e) => patchDraft({ sessionAlertTurnThreshold: Number(e.target.value) || 20 }) })),
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('单轮输入估算阈值（Token）', 'Input token threshold')),
                h('input', { type: 'number', min: 8000, max: 300000, className: 'dmp-input', value: draft.sessionAlertTokenThreshold ?? 60000, onChange: (e) => patchDraft({ sessionAlertTokenThreshold: Number(e.target.value) || 60000 }) })),
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('对话胶囊位置', 'Chip position')),
                h('select', { className: 'dmp-select', value: draft.chipPosition || 'right', onChange: (e) => patchDraft({ chipPosition: e.target.value }) },
                  h('option', { value: 'right' }, L('右侧', 'Right')),
                  h('option', { value: 'left' }, L('左侧', 'Left'))))),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h(Switch, { on: draft.showChip === true, onClick: () => patchDraft({ showChip: !(draft.showChip === true) }) }),
              h('span', null, L('对话框底下显示「省流」', 'Show composer toggle'))),
            h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
              h('span', { className: 'dmp-sub' }, L('表达模式（前缀字节级稳定，含 CoD）：', 'Output style (static prefix):')),
              h('div', { className: 'dmp-seg-group' },
                [['off', L('关闭', 'Off'), ''], ['concise', L('精简模式', 'Concise'), 'concise'], ['caveman', L('Caveman 极简', 'Caveman'), 'caveman'], ['cod', L('CoD 草稿思考', 'CoD Draft'), 'cod']].map(([k, lb, tk]) =>
                  renderSegBtnWithTip(tk, (draft.conciseMode || 'off') === k, lb, () => {
                    const cur = draft.conciseMode || 'off'
                    if (k === cur) return
                    if (k === 'off') patchDraft({ conciseMode: 'off' })
                    else confirmRisk('concise_style_on', () => patchDraft({ conciseMode: k }))
                  })))),
            h('div', { className: 'dmp-inline', style: { gap: 12, flexWrap: 'wrap', alignItems: 'center', padding: '6px 8px', border: '1px solid var(--dmp-line)', borderRadius: 7 } },
              h(Switch, { on: draft.orchLinkEnabled !== false, onClick: () => patchDraft({ orchLinkEnabled: draft.orchLinkEnabled === false }) }),
              renderTerm('orch_link', L('双模型编排联动（Plan↔Exec 按模型分轨追踪 KV 缓存）', 'Orchestrator link (per-model KV lanes)'), { fontSize: 12.5, fontWeight: 500 }),
              h('span', { className: 'dmp-tag ' + (orchInfo.enabled ? 'ok' : '') },
                orchInfo.enabled ? L(`已联动 · 忽略预期切换 ${st.orchSwitchesSuppressed || 0} 次`, `Linked · ${st.orchSwitchesSuppressed || 0} suppressed`) : L('未开启编排', 'Orch off')),
              h('span', { className: 'dmp-sub', style: { fontSize: 11.5, width: '100%' } },
                L('规划/执行模型各自维护独立 KV 缓存，不再把正常编排切换误报为「前缀变动」；首次进入冷轨时自动顺带执行待处理的旧输出折叠（零额外破缓存）。配合编排页「精简交接」与本页「按需休眠代理」，可让双模型冷启动均从 ~48K 降至 ~4–6K。',
                  'Plan and Exec models maintain separate KV cache lanes, eliminating false prefix-churn warnings and piggybacking pending masking on cold-lane entry. Pairs with Orchestrator compact handoff + lazy tool proxy.'))),
            h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
              h(Switch, { on: draft.routeHintEnabled === true, onClick: () => patchDraft({ routeHintEnabled: !(draft.routeHintEnabled === true) }) }),
              renderTerm('route_hint', L('轻量复杂度路由建议（仿 RouteLLM · 只提示不自动切模型）', 'Complexity routing hint (advisory only)'), { fontSize: 12.5, fontWeight: 500 }),
              st.lastRouteHint ? h('span', { className: 'dmp-tag ' + (st.lastRouteHint.tier === 'simple' ? 'ok' : (st.lastRouteHint.tier === 'complex' ? 'warn' : '')) },
                L(`最近：${st.lastRouteHint.tier === 'simple' ? '简单' : (st.lastRouteHint.tier === 'complex' ? '复杂' : '标准')} · 建议 ${st.lastRouteHint.suggestedEffort}`,
                  `Last: ${st.lastRouteHint.tier} · suggest ${st.lastRouteHint.suggestedEffort}`)) : null))),

        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' },
            renderTerm('compact', L('会话历史压缩（网关 Compact 检查点）', 'Session Compact Checkpoint (Gateway)')),
            activeCp ? h('span', { className: 'dmp-tag ok' }, L(`已锚定 ~${fmtTokens(activeCp.beforeTokens)} → ~${fmtTokens(activeCp.afterTokens)}`, `Anchored ~${fmtTokens(activeCp.beforeTokens)} → ~${fmtTokens(activeCp.afterTokens)}`)) : null,
            h('span', { className: 'dmp-grow' }),
            h('button', { ...SB, disabled: compactBusy, onClick: () => void loadCompactPreview(compactSession) }, L('刷新预览', 'Refresh'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            h('div', NM,
              L('独立于宿主原生 /compact（即使 billion-context 等插件禁用了原生 /compact 也可用）。把早期对话浓缩为固定锚点摘要，后续每轮稳定重放，不重复摘要抖动缓存，并可随时「撤销压缩」恢复原文。',
                'Works even when native /compact is disabled by plugins like billion-context. Anchors early history into a stable summary checkpoint replayed verbatim every turn, undoable anytime.')),
            h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
              h('select', {
                className: 'dmp-select',
                style: { minWidth: 220, flex: 1 },
                value: compactSession || compactPreview?.sessionKey || '',
                onChange: (e) => { setCompactSession(e.target.value); void loadCompactPreview(e.target.value) },
              },
                pvSessions.length
                  ? pvSessions.map((s) => h('option', { key: s.sessionKey, value: s.sessionKey },
                      `${s.sessionKey} · ${s.model || '—'} · ${s.turns} 轮 · ~${fmtTokens(s.estTokens)}${s.hasCheckpoint ? ' [已压缩]' : ''}`))
                  : h('option', { value: '' }, L('（暂无经本机网关转发的活跃会话）', '(No gateway-routed sessions yet)'))),
              h('button', {
                type: 'button',
                className: 'dmp-btn primary sm',
                disabled: compactBusy || !compactPreview?.canCompact,
                onClick: confirmAndCompact,
              }, compactBusy ? L('压缩中…', 'Compacting…') : L('预览并压缩 (Compact)', 'Preview & Compact')),
              activeCp ? h('button', { ...SB, disabled: compactBusy, onClick: () => setShowCompactSummary((v) => !v) },
                showCompactSummary ? L('收起摘要', 'Hide summary') : L('查看摘要', 'View summary')) : null,
              activeCp ? h('button', { type: 'button', className: 'dmp-btn sm danger', disabled: compactBusy, onClick: () => void undoCompact() }, L('撤销压缩（恢复原文）', 'Undo')) : null),
            compactPreview?.canCompact ? h('div', { className: 'dmp-sub', style: { fontSize: 12 } },
              L(`预计：当前 ~${fmtTokens(compactPreview.beforeTokens)} → 压缩后 ~${fmtTokens(compactPreview.estAfterTokens)}（省 ~${fmtTokens(compactPreview.estSavedTokens)} · 早期 ${compactPreview.earlyCount} 条消息 · 保留最近 ${draft.compactKeepRecentTurns || compactPreview.keepRecentTurns} 轮）· 需重算 1 次前缀缓存，预计约 ${compactPreview.paybackTurns} 轮回本。`,
                `Est: ~${fmtTokens(compactPreview.beforeTokens)} → ~${fmtTokens(compactPreview.estAfterTokens)} (save ~${fmtTokens(compactPreview.estSavedTokens)}) · 1x prefix recompute, payback ~${compactPreview.paybackTurns} turns.`)) : null,
            activeCp && showCompactSummary ? h('pre', { style: { margin: 0, padding: '8px 10px', border: '1px solid var(--dmp-line)', borderRadius: 7, fontSize: 11.5, whiteSpace: 'pre-wrap', maxHeight: 200, overflow: 'auto', background: 'var(--dmp-bg)' } }, activeCp.summaryText) : null,
            h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8, alignItems: 'end' } },
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('摘要模型（留空=沿用当前模型）', 'Summary model (blank=current)')),
                h('select', { className: 'dmp-select', value: draft.compactSummaryModel || '', onChange: (e) => patchDraft({ compactSummaryModel: e.target.value }) },
                  h('option', { value: '' }, L('自动沿用当前会话模型', 'Auto (current session model)')),
                  draft.compactSummaryModel && !gwModels.some((m) => m.id === draft.compactSummaryModel) ? h('option', { value: draft.compactSummaryModel }, draft.compactSummaryModel) : null,
                  gwModels.map((m) => h('option', { key: m.id, value: m.id }, `${m.providerLabel || m.provider} · ${m.name || m.id}`)))),
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('保留最近轮数', 'Keep recent turns')),
                h('input', { type: 'number', min: 2, max: 20, className: 'dmp-input', value: draft.compactKeepRecentTurns ?? 6, onChange: (e) => patchDraft({ compactKeepRecentTurns: Number(e.target.value) || 6 }) })),
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('自动压缩阈值（Token）', 'Auto threshold (tokens)')),
                h('input', { type: 'number', min: 20000, max: 250000, step: 5000, className: 'dmp-input', value: draft.compactAutoThresholdTokens ?? 80000, onChange: (e) => patchDraft({ compactAutoThresholdTokens: Number(e.target.value) || 80000 }) })),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12, paddingBottom: 6 } },
                h(Switch, {
                  on: draft.compactAutoEnabled === true,
                  onClick: () => {
                    if (draft.compactAutoEnabled === true) patchDraft({ compactAutoEnabled: false })
                    else confirmRisk('compact_auto_on', () => patchDraft({ compactAutoEnabled: true }))
                  },
                }),
                h('span', null, L('超阈值自动压缩', 'Auto-compact')))))),

        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' }, h('span', null, L('网关动态压缩（RTK / LLMLingua / 旧输出折叠）', 'Dynamic compression (RTK / Extractive / Masking)'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
              h(Switch, {
                on: draft.cliCompressMode === 'smart',
                onClick: () => {
                  if (draft.cliCompressMode === 'smart') patchDraft({ cliCompressMode: 'off' })
                  else confirmRisk('cli_compress_on', () => patchDraft({ cliCompressMode: 'smart' }))
                },
              }),
              renderTerm('rtk_cli', L('RTK 风格工具/终端日志预压缩', 'RTK-style CLI log compression'), { fontSize: 12.5, fontWeight: 500 }),
              h('span', { className: 'dmp-tag ok' }, L('新尾部零代价', '0-break tail')),
              h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('去 ANSI、合并重复行、保留报错与测试摘要；阈值(字)：', 'Threshold:')),
              h('input', { type: 'number', min: 600, max: 40000, className: 'dmp-input', style: { width: 92 }, value: draft.cliCompressThresholdChars ?? 2500, onChange: (e) => patchDraft({ cliCompressThresholdChars: Number(e.target.value) || 2500 }) })),
            h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
              h(Switch, { on: draft.fileReadDedupEnabled === true, onClick: () => patchDraft({ fileReadDedupEnabled: draft.fileReadDedupEnabled !== true }) }),
              renderTerm('file_read_dedup', L('重复读文件智能去重（磁盘未改动自动折叠）', 'File-read deduplication (fold unchanged re-reads)'), { fontSize: 12.5, fontWeight: 500 }),
              h('span', { className: 'dmp-tag ok' }, L('零破缓存', '0-break')),
              h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L(`已去重 ${st.fileReadDedupCount || 0} 次`, `Deduped ${st.fileReadDedupCount || 0}`))),
            h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
              h(Switch, {
                on: draft.obsMaskMode === 'fold-old',
                onClick: () => {
                  if (draft.obsMaskMode === 'fold-old') patchDraft({ obsMaskMode: 'off' })
                  else confirmRisk('obs_mask_on', () => patchDraft({ obsMaskMode: 'fold-old' }))
                },
              }),
              renderTerm('obs_mask', L('Observation Masking（折叠旧工具输出）', 'Observation Masking'), { fontSize: 12.5, fontWeight: 500 }),
              h('span', { className: 'dmp-tag warn' }, L('受缓存保护', 'Guarded')),
              h('div', { className: 'dmp-seg-group' },
                [['block', L('分块锚点', 'Block'), 'obs_block'], ['sliding', L('滑窗', 'Sliding'), 'obs_sliding']].map(([k, lb, tk]) =>
                  renderSegBtnWithTip(tk, (draft.obsMaskStrategy || 'block') === k, lb, () => {
                    const cur = draft.obsMaskStrategy || 'block'
                    if (k === cur) return
                    if (k === 'sliding') confirmRisk('obs_sliding', () => patchDraft({ obsMaskStrategy: 'sliding' }))
                    else patchDraft({ obsMaskStrategy: 'block' })
                  }))),
              (draft.obsMaskStrategy || 'block') === 'block' ? h('label', { className: 'dmp-inline', style: { gap: 4, fontSize: 11.5 } },
                h('span', { className: 'dmp-sub' }, L('攒满条数：', 'Block:')),
                h('input', { type: 'number', min: 1, max: 20, className: 'dmp-input', style: { width: 58 }, value: draft.obsBlockSize ?? 4, onChange: (e) => patchDraft({ obsBlockSize: Number(e.target.value) || 4 }) })) : null,
              h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('保留最近：', 'Keep:')),
              h('input', { type: 'number', min: 1, max: 12, className: 'dmp-input', style: { width: 58 }, value: draft.obsKeepRecentTurns ?? 3, onChange: (e) => patchDraft({ obsKeepRecentTurns: Number(e.target.value) || 3 }) }),
              h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('阈值(字)：', 'Min:')),
              h('input', { type: 'number', min: 400, max: 30000, className: 'dmp-input', style: { width: 84 }, value: draft.obsMaskThresholdChars ?? 2000, onChange: (e) => patchDraft({ obsMaskThresholdChars: Number(e.target.value) || 2000 }) })),
            h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center', padding: '6px 8px', border: '1px solid var(--dmp-line)', borderRadius: 7 } },
              h(Switch, {
                on: draft.cacheGuardEnabled !== false,
                onClick: () => {
                  if (draft.cacheGuardEnabled === false) patchDraft({ cacheGuardEnabled: true })
                  else confirmRisk('cache_guard_off', () => patchDraft({ cacheGuardEnabled: false }))
                },
              }),
              renderTerm('cache_guard', L('前缀缓存盈亏保护（防改写反噬 · Don’t Break the Cache）', 'Prefix cache break-even guard'), { fontSize: 12.5, fontWeight: 500 }),
              h('span', { className: 'dmp-tag ok' }, L('强烈建议常开', 'Recommended')),
              h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('命中折扣价比：', 'Read ratio:')),
              h('input', { type: 'number', step: '0.05', min: 0.05, max: 1, className: 'dmp-input', style: { width: 68 }, value: draft.cacheHitDiscountRatio ?? 0.1, onChange: (e) => patchDraft({ cacheHitDiscountRatio: Number(e.target.value) || 0.1 }) }),
              h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('最大回本轮数：', 'Max payback:')),
              h('input', { type: 'number', min: 1, max: 30, className: 'dmp-input', style: { width: 58 }, value: draft.cachePaybackTurns ?? 4, onChange: (e) => patchDraft({ cachePaybackTurns: Number(e.target.value) || 4 }) })),
            h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
              h(Switch, {
                on: draft.extractiveCompressEnabled === true,
                onClick: () => {
                  if (draft.extractiveCompressEnabled === true) patchDraft({ extractiveCompressEnabled: false })
                  else confirmRisk('extractive_on', () => patchDraft({ extractiveCompressEnabled: true }))
                },
              }),
              renderTerm('llmlingua', L('LLMLingua 式零 LLM 提取压缩（仅作用于动态工具返回）', 'Extractive compression (tool outputs only)'), { fontSize: 12.5, fontWeight: 500 }),
              h('span', { className: 'dmp-tag warn' }, L('可能漏细节', 'May omit lines')),
              h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('上限(字)：', 'Max chars:')),
              h('input', { type: 'number', min: 800, max: 20000, className: 'dmp-input', style: { width: 88 }, value: draft.extractiveMaxChars ?? 3200, onChange: (e) => patchDraft({ extractiveMaxChars: Number(e.target.value) || 3200 }) })),
            h('div', NM,
              L(`已累计：RTK 压缩 ${st.cliCompressed || 0} 次 · 折叠旧输出 ${st.obsFolded || 0} 次（分块 ${st.blocksFolded || 0} 批）· 提取压缩 ${st.extractiveCompressed || 0} 次 · Schema 瘦身省 ~${fmtTokens(Math.ceil((st.schemaSlimSavedChars || 0) * 0.28))} · 休眠代理 ${st.lazyProxyActiveCount || 0} 次（查 Schema ${st.lazyToolSearches || 0} / 还原调用 ${st.lazyProxyCalls || 0}）· 缓存保护拦截 ${st.cacheGuardBlocked || 0} 次（避免浪费 ~${fmtTokens(st.cacheSavedEstTokens || 0)} Token）· 过滤工具 ${st.toolsRemoved || 0} 个 · 累计节省率 ${st.savedRatioPct || 0}%${st.lastSavedRatioPct > 0 ? `（最近一轮 ${st.lastSavedRatioPct}%）` : ''}。`,
                `Stats: RTK ${st.cliCompressed || 0} · Mask ${st.obsFolded || 0} (blocks ${st.blocksFolded || 0}) · Slim ~${fmtTokens(Math.ceil((st.schemaSlimSavedChars || 0) * 0.28))} · Lazy ${st.lazyProxyActiveCount || 0} (search ${st.lazyToolSearches || 0}/call ${st.lazyProxyCalls || 0}) · Guard ${st.cacheGuardBlocked || 0} · Saved ${st.savedRatioPct || 0}%.`)),
            st.lastCacheDecision ? h('div', { className: 'dmp-inline', style: { gap: 6, fontSize: 11.5 } },
              h('span', { className: 'dmp-tag ' + (st.lastCacheDecision.action === 'block' ? 'warn' : 'ok') },
                st.lastCacheDecision.action === 'block' ? L('最近决策：保护拦截', 'Last: guard blocked') : (st.lastCacheDecision.action === 'wait' ? L('最近决策：攒块等待中', 'Last: waiting block') : L('最近决策：已放行', 'Last: allowed'))),
              h('span', { className: 'dmp-sub' }, `${st.lastCacheDecision.reason || ''}${st.lastCacheDecision.paybackTurns ? ` · 回本约 ${st.lastCacheDecision.paybackTurns} 轮` : ''}`)) : null)),

        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' }, renderTerm('mcp_tools', L('MCP 工具表精简 & 可选宿主工具（Repo Map / 事实记忆）', 'MCP pruning, Repo Map & Fact Memo'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            h('div', { style: { display: 'grid', gap: 8 } },
              h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
                h(Switch, {
                  on: draft.toolFilterEnabled === true,
                  onClick: () => {
                    if (draft.toolFilterEnabled === true) patchDraft({ toolFilterEnabled: false })
                    else confirmRisk('tool_prune_on', () => patchDraft({ toolFilterEnabled: true }))
                  },
                }),
                renderTerm('tool_filter_prefix', L('按前缀过滤 MCP', 'Filter prefixes'), { fontSize: 12.5, fontWeight: 500 }),
                h('span', { className: 'dmp-tag warn' }, L('彻底隐藏', 'Exclude')),
                h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('优先级高于休眠白名单，先整组剔除', 'Runs first; strips matching prefixes'))),
              draft.toolFilterEnabled === true ? h('input', {
                className: 'dmp-input',
                placeholder: L('停用的工具名前缀，逗号分隔（如 mcp__unused__, mcp__figma__）', 'Disabled prefixes, comma-separated (e.g. mcp__unused__)'),
                value: prefixText,
                onChange: (e) => { setPrefixText(e.target.value); setDirty(true) },
              }) : null,
              h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
                h(Switch, {
                  on: draft.toolLazyEnabled === true,
                  onClick: () => {
                    if (draft.toolLazyEnabled === true) patchDraft({ toolLazyEnabled: false })
                    else confirmRisk('tool_lazy_on', () => patchDraft({ toolLazyEnabled: true }))
                  },
                }),
                renderTerm('tool_lazy_proxy', L('按需休眠代理', 'Lazy proxy'), { fontSize: 12.5, fontWeight: 500 }),
                h('span', { className: 'dmp-tag ok' }, L('省 85%+', '-85%+')),
                h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('工具多时自动收纳为目录，可与过滤/瘦身叠加', 'Hibernates extra tools; stacks with filter & slim'))),
              draft.toolLazyEnabled === true ? h('div', { style: { display: 'grid', gap: 8, padding: '8px 10px', border: '1px solid var(--dmp-line)', borderRadius: 7 } },
                h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                  h('span', { className: 'dmp-tag ok' }, L(`当前休眠 ${st.lazyDeferredCount || 0} 个工具`, `${st.lazyDeferredCount || 0} hibernated`)),
                  h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('仅在工具总数 ≥ 阈值时启用：', 'Enable when tools ≥')),
                  h('input', { type: 'number', min: 5, max: 200, className: 'dmp-input', style: { width: 72 }, value: draft.lazyThreshold ?? 25, onChange: (e) => patchDraft({ lazyThreshold: Number(e.target.value) || 25 }) })),
                h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                  h(Switch, { on: draft.pinToolOrder !== false, onClick: () => patchDraft({ pinToolOrder: draft.pinToolOrder === false }) }),
                  h('span', { style: { fontSize: 12 } }, L('锁定工具前缀顺序 + 激活工具尾部追加（防 MCP 抖动打穿 KV 缓存）', 'Pin core tool prefix & append promoted tools at tail'))),
                h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                  h('span', { className: 'dmp-sub' }, L('常驻核心工具白名单（逗号分隔，支持 xxx* 前缀；dmp_* 始终保留）：', 'Core tools always kept in full schema (comma-separated, * prefix allowed):')),
                  h('textarea', { className: 'dmp-input', rows: 2, value: coreToolsText, onChange: (e) => { setCoreToolsText(e.target.value); setDirty(true) } })),
                h('div', { className: 'dmp-sub', style: { fontSize: 11.5 } },
                  L('原理：其余工具收敛为静态极简清单，模型需要时经 dmp_tool_search 查 Schema、经 dmp_tool_call 调用并由本机网关透明还原成原生 tool_calls，tools[] 前缀全程不变，不打穿 KV 缓存（仅经本机网关转发的模型生效）。',
                    'Deferred tools live in a static catalog; dmp_tool_search loads schemas on demand and dmp_tool_call is transparently unwrapped by the local gateway back to native tool_calls.'))) : null,
              h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                h('span', { className: 'dmp-sub' }, L('Schema 说明书瘦身（互斥三选一，可与上方叠加）：', 'Schema slimming (pick one; stacks above):')),
                h('span', { className: 'dmp-tag warn' }, L('改最前前缀', 'Front prefix')),
                h('div', { className: 'dmp-seg-group' },
                  [
                    ['off', L('关闭', 'Off'), ''],
                    ['safe-strip', L('压缩顶层描述', 'Trim desc'), 'tool_safe_strip'],
                    ['deep-strip', L('深度无损瘦身', 'Deep slim'), 'tool_deep_strip'],
                  ].map(([k, lb, tk]) =>
                    renderSegBtnWithTip(tk, (draft.toolSlimMode || 'off') === k, lb, () => {
                      const cur = draft.toolSlimMode || 'off'
                      if (k === cur) return
                      if (k === 'off') patchDraft({ toolSlimMode: 'off' })
                      else confirmRisk('tool_prune_on', () => patchDraft({ toolSlimMode: k }))
                    }))))),
            groups.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
              h('thead', null, h('tr', null, h('th', null, L('工具分组', 'Group')), h('th', null, L('数量', 'Count')), h('th', null, L('每轮估算 Token', 'Est. tokens/turn')))),
              h('tbody', null, groups.map((g) => h('tr', { key: g.group },
                h('td', null, g.group), h('td', null, String(g.count)), h('td', null, `~${fmtTokens(g.tokensEst)}`)))))) : null,
            h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap' } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, { on: draft.enableRepoMapTool === true, onClick: () => confirmRisk('mount_tool_on', () => patchDraft({ enableRepoMapTool: !(draft.enableRepoMapTool === true) })) }),
                h('span', null, L('挂载 ', 'Mount '), renderTerm('repo_map', 'dmp_repo_map'), L('（代码结构地图，避免盲读整库）', ' (lightweight symbol map)'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, { on: draft.enableFactMemoTool === true, onClick: () => confirmRisk('mount_tool_on', () => patchDraft({ enableFactMemoTool: !(draft.enableFactMemoTool === true) })) }),
                h('span', null, L('挂载 ', 'Mount '), renderTerm('fact_memo', 'dmp_fact_memo'), L('（事实型外部记忆，替代背长历史）', ' (external fact memory)')))))),

        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' },
            renderTerm('memory_audit', L('MEMORY.md / 全局规则文件体积审计（只读检查）', 'Context & rules bloat audit')),
            h('span', { className: 'dmp-grow' }),
            h('button', { ...SB, disabled: busy, onClick: () => void runAudit() }, L('立即扫描', 'Scan now'))),
          h('div', { className: 'dmp-section-body' },
            audit ? (audit.files?.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
              h('thead', null, h('tr', null, h('th', null, L('文件', 'File')), h('th', null, L('行数', 'Lines')), h('th', null, L('大小', 'Bytes')), h('th', null, L('估算 Token/轮', 'Est. tok/turn')), h('th', null, L('状态', 'Status')))),
              h('tbody', null, audit.files.map((f) => h('tr', { key: f.path },
                h('td', { title: f.path }, f.label),
                h('td', null, String(f.lines)),
                h('td', null, `${f.bytes} B`),
                h('td', null, `~${f.tokensEst}`),
                h('td', null, h('span', { className: 'dmp-tag ' + (f.bloat ? 'warn' : 'ok') }, f.bloat ? L('偏长建议精简', 'Bloated') : L('紧凑', 'Lean'))))))))
              : h('div', { className: 'dmp-note' }, L('未检测到常见规则或记忆文件。', 'No rules or memory files found.')))
              : h('div', { className: 'dmp-note' }, L('点击「立即扫描」检查每轮固定注入的 MEMORY.md / prompt-inject.md 等文件大小（建议控制在 50–100 行内）。', 'Click Scan now to inspect always-injected rules & memory files.')))),

        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' }, h('span', null, L('事实型外部记忆条目', 'External fact memos'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
            h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
              h('input', { className: 'dmp-input', style: { width: 160 }, placeholder: L('键名 key', 'Key'), value: newMemoKey, onChange: (e) => setNewMemoKey(e.target.value) }),
              h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 180 }, placeholder: L('精炼事实内容…', 'Concise fact…'), value: newMemoVal, onChange: (e) => setNewMemoVal(e.target.value) }),
              h('button', { ...SB, disabled: busy || !newMemoKey.trim() || !newMemoVal.trim(), onClick: () => void addMemo() }, L('添加', 'Add'))),
            memos.length ? h('div', { style: { display: 'grid', gap: 4 } }, memos.slice(0, 15).map((m) => h('div', { key: m.key, className: 'dmp-inline', style: { gap: 8, border: '1px solid var(--dmp-line)', borderRadius: 7, padding: '5px 8px', fontSize: 12 } },
              h('strong', null, m.key),
              h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: m.value }, m.value),
              h('button', { ...SB, onClick: () => void delMemo(m.key) }, L('删', 'Del')))))
              : h('div', NM, L('暂无条目；开启 dmp_fact_memo 后模型也可按需写入和检索。', 'No memos yet.')))),

        h(KvCacheInspectorCard),

        err ? h('div', { className: 'dmp-alert err' }, err) : null,
        msg ? h('div', { className: 'dmp-alert ok' }, msg) : null,

        h('div', { className: 'dmp-sticky-save' + (dirty ? ' dirty' : '') },
          h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void saveConfig() }, busy ? L('保存中…', 'Saving…') : L('保存配置', 'Save config')),
          h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => void resetCounters() }, L('重置统计', 'Reset stats')),
          renderSaveTag({ dirty, busy, savedAt }),
          h('span', { className: 'dmp-sub' }, dirty
            ? L('修改尚未保存，点击「保存配置」生效', 'Unsaved changes — click Save config to apply')
            : L('当前配置已保存生效', 'All changes saved'))),
        tipState && glossary[tipState.key] ? h('div', {
          ref: tipCardRef,
          className: 'dmp-tip-card',
          role: 'tooltip',
          style: {
            left: tipState.left,
            ...(tipState.top !== 'auto' ? { top: tipState.top } : { bottom: tipState.bottom }),
          },
          onMouseEnter: cancelCloseTip,
          onMouseLeave: scheduleCloseTip,
        },
          h('div', { className: 'dmp-tip-head' },
            h('span', null, glossary[tipState.key].title),
            glossary[tipState.key].tag ? h('span', { className: 'dmp-tag ' + (glossary[tipState.key].tagTone || '') }, glossary[tipState.key].tag) : null,
            h('span', { className: 'dmp-grow' }),
            h('button', { type: 'button', className: 'dmp-tip-close', title: L('关闭', 'Close'), onClick: () => setTipState(null) }, '×')),
          h('div', null, glossary[tipState.key].summary),
          glossary[tipState.key].detail ? h('div', { className: 'dmp-sub', style: { fontSize: 11.5, lineHeight: 1.5 } }, glossary[tipState.key].detail) : null,
          glossary[tipState.key].advice ? h('div', { className: 'dmp-tip-advice' }, h('strong', null, L('建议：', 'Tip: ')), glossary[tipState.key].advice) : null) : null,
        riskConfirm ? h(ConfirmModal, {
          title: riskConfirm.title,
          message: riskConfirm.message,
          confirmText: riskConfirm.confirmText,
          danger: riskConfirm.danger,
          onConfirm: riskConfirm.onConfirm,
          onCancel: () => setRiskConfirm(null),
        }) : null)
    }

    /* ───────── 诊断（全局） ───────── */
    function GatewayTraceCard () {
      const [trace, setTrace] = useState(null)
      const [busy, setBusy] = useState(false)
      const load = useCallback(async () => {
        try {
          const r = await api('GET', '/gateway/traces?limit=30')
          setTrace(r)
        } catch { /* ignore */ }
      }, [])
      useEffect(() => { void load() }, [load])
      useEffect(() => subscribeDmpEvents(['trace'], () => { if (!isPageHidden()) void load() }), [load])
      const clear = async () => {
        setBusy(true)
        try { await api('POST', '/gateway/traces/clear', {}); await load() }
        finally { setBusy(false) }
      }
      const sum = trace?.summary || {}
      const items = Array.isArray(trace?.items) ? trace.items : []
      return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },
        h('div', { className: 'dmp-section-title' },
          gTerm('gateway_trace', L('最近 30 次网关请求实时流水（零隐私纯内存环形队列）', 'Live gateway trace (last 30 requests, memory-only)')),
          h('span', { className: 'dmp-grow' }),
          h('span', { className: 'dmp-row-meta' },
            L(`共 ${sum.total || 0} · 成功 ${sum.okCount || 0} · 切流 ${sum.failoverCount || 0} · 均值 TTFT ${sum.avgTtftMs || 0}ms · 缓存命中 ${sum.cacheHitPct || 0}%`,
              `Total ${sum.total || 0} · OK ${sum.okCount || 0} · Failover ${sum.failoverCount || 0} · TTFT ${sum.avgTtftMs || 0}ms · Hit ${sum.cacheHitPct || 0}%`)),
          h('button', { ...SB, onClick: () => void load() }, L('刷新', 'Refresh')),
          h('button', { ...SB, disabled: busy, onClick: () => void clear() }, L('清空', 'Clear'))),
        h('div', { className: 'dmp-section-body' },
          items.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('thead', null, h('tr', null,
              h('th', null, L('时间', 'Time')),
              h('th', null, L('协议 / 模型', 'Route / Model')),
              h('th', null, L('状态', 'Status')),
              h('th', null, L('耗时', 'Latency')),
              h('th', null, L('Token (入/缓/出)', 'Tokens')),
              h('th', null, L('优化 / 切流', 'Tags')))),
            h('tbody', null, items.map((x) => h('tr', { key: x.id },
              h('td', null, fmtTime(x.ts || x.at)),
              h('td', null, String(x.route || '') + ' · ' + String(x.requestedModel && x.requestedModel !== x.model ? `${x.requestedModel} → ${x.model}` : (x.model || x.provider || '—'))),
              h('td', null, h(Tag, { text: String(x.status || (x.ok ? 'OK' : 'ERR')), tone: x.ok ? 'ok' : 'bad' })),
              h('td', null, (x.ttftMs != null ? `TTFT ${x.ttftMs}ms / ` : '') + `${x.totalMs || 0}ms`),
              h('td', null, `${x.promptTokens || 0} / ${x.cachedTokens || 0} / ${x.outputTokens || 0}`),
              h('td', null, [
                x.stickyHit ? h(Tag, { key: 'st', text: L('粘性', 'Sticky'), tone: 'accent' }) : null,
                x.creditUrgencyRouted ? h(Tag, { key: 'cr', text: L('临期优先', 'Expiring'), tone: 'warn' }) : null,
                x.failoverFrom?.length ? h(Tag, { key: 'fo', text: L('切流 ', 'FO ') + x.failoverFrom.length, tone: 'warn' }) : null,
                x.savedChars > 0 ? h(Tag, { key: 'sv', text: L(`省${x.savedChars}字`, `-${x.savedChars}c`), tone: 'ok' }) : null,
                x.anthropicCache > 0 ? h(Tag, { key: 'ac', text: L(`断点${x.anthropicCache}`, `BP${x.anthropicCache}`), tone: 'accent' }) : null,
                x.error ? h('span', { key: 'er', className: 'dmp-row-meta' }, ' ' + String(x.error).slice(0, 60)) : null,
              ]))))))
            : h('div', NM, L('暂无请求记录；通过本机网关发起对话后会实时显示（重启即清，不记录正文）。', 'No gateway requests yet (memory-only, no message bodies).'))))
    }

    function SmartRouterCard () {
      const [st, setSt] = useState(null)
      const [draft, setDraft] = useState(null)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => {
        try {
          const r = await api('GET', '/smart-router/status')
          setSt(r)
          setDraft(r?.config || null)
        } catch { /* ignore */ }
      }, [])
      useEffect(() => { void load() }, [load])
      const save = async (patch) => {
        if (!draft) return
        setBusy(true); setMsg('')
        try {
          const next = { ...draft, ...(patch || {}) }
          const r = await api('POST', '/smart-router/config', next)
          setDraft(r?.config || next)
          setMsg(L('虚拟兜底路由配置已保存。', 'Smart router configuration saved.'))
          await load()
        } catch (e) { setMsg(e.message) }
        finally { setBusy(false) }
      }
      const applySynergy = async () => {
        setBusy(true); setMsg('')
        try {
          const r = await api('POST', '/smart-router/apply-synergy', { target: 'orchestrator' })
          setMsg(L(`已将编排执行模型联动为：${r?.appliedModel || ''}`, `Linked orchestrator executor to: ${r?.appliedModel || ''}`))
        } catch (e) { setMsg(e.message) }
        finally { setBusy(false) }
      }
      const updateGroupCandidates = (gid, text) => {
        const list = String(text || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean)
        setDraft((prev) => prev ? ({
          ...prev,
          groups: (prev.groups || []).map((g) => (g.id === gid ? { ...g, candidates: list } : g)),
        }) : prev)
      }
      if (!draft) return null
      const syn = st?.synergy
      return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },
        h('div', { className: 'dmp-section-title' },
          gTerm('smart_router', L('虚拟兜底模型组（smart/*）& 临期积分联动路由', 'Smart fallback router & expiring credit synergy')),
          h('span', { className: 'dmp-grow' }),
          h(Switch, { on: !!draft.enabled, disabled: busy, onClick: () => void save({ enabled: !draft.enabled }) })),
        h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
          h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 12 } },
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h('input', { type: 'checkbox', checked: draft.stickyEnabled !== false, onChange: (e) => setDraft({ ...draft, stickyEnabled: e.target.checked }) }),
              gTerm('sticky_session', L('会话粘性（保 KV 缓存不乱跳）', 'Session stickiness (preserve KV cache)'))),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h('input', { type: 'checkbox', checked: draft.preferExpiringCredits !== false, onChange: (e) => setDraft({ ...draft, preferExpiringCredits: e.target.checked }) }),
              gTerm('prefer_expiring', L('优先消耗临期积分池', 'Prefer expiring credits'))),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h('input', { type: 'checkbox', checked: draft.freeFallbackOnSafe !== false, onChange: (e) => setDraft({ ...draft, freeFallbackOnSafe: e.target.checked }) }),
              gTerm('free_on_safe', L('无临期压力优先 0x 免费模型', 'Prefer 0x/free when safe'))),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h('input', { type: 'checkbox', checked: draft.anthropicCacheBreakpoints === true, onChange: (e) => setDraft({ ...draft, anthropicCacheBreakpoints: e.target.checked }) }),
              gTerm('cache_control_bp', L('兼容源注入显式 cache_control 断点', 'Inject cache_control breakpoints'))),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h('input', { type: 'checkbox', checked: draft.subTaskCacheEnabled === true, onChange: (e) => setDraft({ ...draft, subTaskCacheEnabled: e.target.checked }) }),
              gTerm('subtask_cache', L('temperature=0 确定性子任务本地秒回缓存', 'Deterministic temp=0 local cache'))),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h('input', { type: 'checkbox', checked: draft.semanticSubTaskCacheEnabled === true, onChange: (e) => setDraft({ ...draft, semanticSubTaskCacheEnabled: e.target.checked }) }),
              gTerm('simhash_cache', L('归一化/SimHash 近似子任务缓存', 'Normalized/SimHash cache'))),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h('input', { type: 'checkbox', checked: draft.cacheAwareFailoverEnabled !== false, onChange: (e) => setDraft({ ...draft, cacheAwareFailoverEnabled: e.target.checked }) }),
              gTerm('cache_failover', L('缓存感知故障转移（热缓存优先同渠退避）', 'Cache-aware failover'))),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h('input', { type: 'checkbox', checked: draft.qualityGuardEnabled === true, onChange: (e) => setDraft({ ...draft, qualityGuardEnabled: e.target.checked }) }),
              gTerm('quality_guard', L('输出质量守卫（空回复/复读/坏 JSON 自动重跑）', 'Output quality gate (auto-retry bad responses)'))),
            h('label', { className: 'dmp-inline', style: { gap: 6, fontSize: 12 } },
              L('首包超时切流 (ms)', 'TTFT stall failover (ms)'),
              h('input', {
                type: 'number', min: 0, max: 120000, step: 1000,
                className: 'dmp-input', style: { width: 92 },
                value: draft.ttftTimeoutMs ?? 15000,
                onChange: (e) => setDraft({ ...draft, ttftTimeoutMs: Math.max(0, Math.min(120000, Number(e.target.value) || 0)) }),
              }))),
          h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
            h('span', { className: 'dmp-sub', style: { fontSize: 12 } }, L('帕累托一键策略档位：', 'Strategy profile:')),
            [['saver', L('极度省钱', 'Saver')], ['balanced', L('均衡推荐', 'Balanced')], ['quality', L('极致质量', 'Quality')]].map(([sid, lbl]) =>
              h('button', {
                key: sid, type: 'button',
                className: 'dmp-btn sm' + ((draft.strategyProfile || 'balanced') === sid ? ' primary' : ''),
                disabled: busy,
                onClick: async () => {
                  setBusy(true); setMsg('')
                  try {
                    await api('POST', '/strategy/apply', { strategy: sid })
                    setMsg(L(`已应用「${lbl}」全局策略档位。`, `Applied ${lbl} strategy.`))
                    await load()
                  } catch (e) { setMsg(e.message) }
                  finally { setBusy(false) }
                },
              }, lbl))),
          syn?.recommendedModel ? h('div', { className: 'dmp-alert ok', style: { margin: 0, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('span', null, syn.reason),
            h('span', { className: 'dmp-grow' }),
            h('button', { ...SB, disabled: busy, onClick: () => void applySynergy() }, L('一键联动至编排执行轨', 'Apply to orchestrator'))) : null,
          (draft.groups || []).map((g) => h('div', { key: g.id, className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
            h('span', { style: { minWidth: 110, fontSize: 12, fontWeight: 600 } }, gTerm('smart_' + g.id, `smart/${g.id}`)),
            h('input', {
              className: 'dmp-input',
              style: { flex: 1, minWidth: 220 },
              placeholder: L('留空自动跨商挑选，或填逗号分隔 provider/model', 'Leave blank to auto-pick, or comma-separated provider/model'),
              value: (g.candidates || []).join(', '),
              onChange: (e) => updateGroupCandidates(g.id, e.target.value),
            }))),
          h('div', { className: 'dmp-inline', style: { gap: 8 } },
            h('button', { ...PB, disabled: busy, onClick: () => void save() }, L('保存路由配置', 'Save routing config')),
            h('span', { className: 'dmp-row-meta' }, L(`当前粘性会话：${st?.stickyCount || 0}`, `Sticky sessions: ${st?.stickyCount || 0}`)),
            msg ? h('span', { className: 'dmp-row-meta' }, msg) : null)))
    }

    function ConfigBackupCard () {
      const MAX_BACKUP_BYTES = 2 * 1024 * 1024
      const [mode, setMode] = useState('settings_only')
      const [passphrase, setPassphrase] = useState('')
      const [rawJson, setRawJson] = useState('')
      const [fileName, setFileName] = useState('')
      const [dragging, setDragging] = useState(false)
      const [msg, setMsg] = useState('')
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState(false)
      const fileRef = useRef(null)
      const byteSize = (txt) => (typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(txt).length : txt.length)
      const applyBackupText = (txt, pickedName = '') => {
        setErr(''); setMsg('')
        if (byteSize(txt) > MAX_BACKUP_BYTES) {
          setErr(L('备份文件超出 2 MB 上限。', 'Backup file exceeds 2 MB limit.'))
          return
        }
        setRawJson(txt)
        setFileName(pickedName)
        let parsed = null
        try { parsed = txt.trim() ? JSON.parse(txt) : null } catch { parsed = null }
        if (parsed && typeof parsed === 'object' && parsed.format === 'dmp-backup-v1') {
          if (parsed.mode === 'encrypted_full') {
            setMode('encrypted_full')
            if (pickedName) setMsg(L(`已加载加密备份「${pickedName}」，请输入口令后点击「校验预览」或「导入恢复」。`, `Loaded encrypted backup "${pickedName}". Enter passphrase to preview or restore.`))
            return
          }
          if (parsed.mode === 'settings_only') {
            setMode('settings_only')
            if (pickedName) setMsg(L(`已加载纯设置备份「${pickedName}」，可点击「校验预览」或「导入恢复」。`, `Loaded settings backup "${pickedName}". Ready to preview or restore.`))
            return
          }
        }
        if (pickedName) {
          if (!parsed || typeof parsed !== 'object') {
            setErr(L(`文件「${pickedName}」不是有效的 JSON。`, `"${pickedName}" is not valid JSON.`))
          } else {
            setMsg(L(`已读取文件「${pickedName}」，可点击「校验预览」校验格式。`, `Loaded "${pickedName}". Click Preview to validate.`))
          }
        }
      }
      const readBackupFile = (file) => {
        if (!file) return
        setErr(''); setMsg('')
        if (file.size > MAX_BACKUP_BYTES) {
          setErr(L(`文件「${file.name}」超过 2 MB 上限（当前 ${(file.size / 1024 / 1024).toFixed(2)} MB）。`, `File "${file.name}" exceeds 2 MB limit.`))
          return
        }
        try {
          const reader = new FileReader()
          reader.onload = () => applyBackupText(String(reader.result || ''), file.name || 'backup.json')
          reader.onerror = () => setErr(L('读取备份文件失败，请重试。', 'Failed to read backup file.'))
          reader.readAsText(file, 'utf-8')
        } catch (e) {
          setErr(e?.message || L('当前环境不支持读取本地文件。', 'Local file reading is not supported here.'))
        }
      }
      const onPickFile = (e) => {
        const file = e?.target?.files?.[0]
        if (e?.target) e.target.value = ''
        readBackupFile(file)
      }
      const onDropFile = (e) => {
        e.preventDefault(); e.stopPropagation()
        setDragging(false)
        const file = e?.dataTransfer?.files?.[0]
        readBackupFile(file)
      }
      const doExport = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const bundle = await api('POST', '/backup/export', { mode, passphrase })
          const txt = JSON.stringify(bundle, null, 2)
          setRawJson(txt)
          setFileName('')
          try {
            const blob = new Blob([txt], { type: 'application/json' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = `dmp-backup-${mode === 'encrypted_full' ? 'full' : 'settings'}-${new Date().toISOString().slice(0, 10)}.json`
            a.click()
            setTimeout(() => URL.revokeObjectURL(url), 1000)
          } catch { /* ignore download error in restricted hosts */ }
          setMsg(L('备份已导出（同时已填入下方预览框）。', 'Backup exported.'))
        } catch (e) { setErr(e.message) }
        finally { setBusy(false) }
      }
      const doImport = async (dryRun) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          if (byteSize(rawJson || '') > MAX_BACKUP_BYTES) {
            setErr(L('备份内容超出 2 MB 上限。', 'Backup payload exceeds 2 MB limit.'))
            return
          }
          let bundle
          try {
            bundle = JSON.parse(rawJson || '{}')
          } catch {
            setErr(L('备份 JSON 格式不正确，请检查内容或重新选择文件。', 'Invalid JSON format.'))
            return
          }
          const res = await api('POST', '/backup/import', { bundle, passphrase, dryRun })
          const s = res?.summary || {}
          setMsg(dryRun
            ? L(`校验通过：模块 [${(s.modules || []).join(', ')}]，含密钥：${s.includesSecrets ? '是' : '否'}`, `Valid backup: [${(s.modules || []).join(', ')}]`)
            : L(`恢复成功（${s.includesSecrets ? '含密钥全量' : '纯设置'}，保留本机 gatewayKey）；重启 DSH 后完全生效。`, 'Restored successfully. Restart DSH to fully apply.'))
        } catch (e) { setErr(e.message) }
        finally { setBusy(false) }
      }
      return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },
        h('div', { className: 'dmp-section-title' }, h('span', null, L('配置导出 / 加密备份与恢复', 'Config export & encrypted backup'))),
        h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
          h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
            h('select', { className: 'dmp-select', style: { width: 'auto' }, value: mode, onChange: (e) => setMode(e.target.value) },
              h('option', { value: 'settings_only' }, L('纯设置包（不含任何密钥）', 'Settings only (no secrets)')),
              h('option', { value: 'encrypted_full' }, L('AES-256-GCM 加密全量包', 'Encrypted full backup'))),
            mode === 'encrypted_full' ? h('input', {
              type: 'password', className: 'dmp-input', style: { maxWidth: 220 },
              placeholder: L('输入口令（至少 8 位）', 'Passphrase (min 8 chars)'),
              value: passphrase, onChange: (e) => setPassphrase(e.target.value),
            }) : null,
            h('input', { ref: fileRef, type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: onPickFile }),
            h('button', { ...PB, disabled: busy, onClick: () => void doExport() }, L('导出 JSON', 'Export JSON')),
            h('button', { ...SB, disabled: busy, onClick: () => fileRef.current && fileRef.current.click() }, L('选择 JSON 文件', 'Choose JSON file')),
            h('button', { ...SB, disabled: busy || !rawJson.trim(), onClick: () => void doImport(true) }, L('校验预览', 'Preview')),
            h('button', { ...SB, disabled: busy || !rawJson.trim(), onClick: () => void doImport(false) }, L('导入恢复', 'Restore')),
            fileName ? h('span', { className: 'dmp-sub', style: { fontSize: 12 } }, L(`已选文件：${fileName}`, `File: ${fileName}`)) : null),
          h('div', {
            onDragOver: (e) => { e.preventDefault(); e.stopPropagation(); if (!dragging) setDragging(true) },
            onDragLeave: (e) => { e.preventDefault(); e.stopPropagation(); setDragging(false) },
            onDrop: onDropFile,
            style: dragging ? { borderRadius: 8, outline: '2px dashed var(--dmp-accent, #2563eb)', outlineOffset: 2 } : undefined,
          },
            h('textarea', {
              className: 'dmp-input',
              rows: 3,
              placeholder: L('拖拽或选择 .json 备份文件，粘贴 JSON 内容，或点击「导出 JSON」生成（上限 2 MB）…', 'Drop/choose a .json backup file, paste JSON, or click Export (max 2 MB)…'),
              value: rawJson,
              onChange: (e) => applyBackupText(e.target.value, ''),
            })),
          msg ? h('div', AOK, msg) : null,
          err ? h('div', AER, err) : null))
    }

    const S12 = { className: 'dmp-section', style: { marginBottom: 12 } }
    const ST = { className: 'dmp-section-title' }
    const SBG = { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } }
    const GRW = { className: 'dmp-grow' }

    function BudgetGuardCard () {
      const [open, setOpen] = useState(false)
      const [st, setSt] = useState(null)
      const [draft, setDraft] = useState(null)
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState(false)
      const load = useCallback(async () => {
        try {
          const r = await api('GET', '/gateway/budget')
          setSt(r); setDraft(r?.config || null)
        } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const save = async (patch) => {
        if (!draft) return
        setBusy(true); setMsg('')
        try {
          const r = await api('POST', '/gateway/budget/config', { ...draft, ...(patch || {}) })
          setDraft(r?.config || draft)
          setMsg(L('预算护栏配置已保存。', 'Budget guard saved.'))
          await load()
        } catch (e) { setMsg(e.message) }
        finally { setBusy(false) }
      }
      const reset = async () => {
        setBusy(true)
        try { await api('POST', '/gateway/budget/reset', {}); await load(); setMsg(L('今日与会话计数已清零。', 'Counters reset.')) }
        finally { setBusy(false) }
      }
      const u = st?.usage || {}
      return h('section', S12,
        h('div', ST,
          gTerm('budget_guard', L('预算护栏与异常烧钱自动熔断（Budget Guard）', 'Budget guard & burn-rate breaker')),
          st?.config?.enabled ? h(Tag, { text: L('已开启', 'ON'), tone: 'ok' }) : h(Tag, { text: L('默认关', 'OFF') }),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开配置', 'Configure'))),
        open && draft ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap' } },
            h(Switch, { on: draft.enabled === true, disabled: busy, onClick: () => void save({ enabled: draft.enabled !== true }) }),
            h('span', { className: 'dmp-sub' }, L(`今日估算：${u.dailyCredits || 0} · 分钟速率：${u.burnLastMin || 0}/min · 活跃会话：${u.activeSessions || 0}`, `Today: ${u.dailyCredits || 0} · Rate: ${u.burnLastMin || 0}/min`))),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 } },
            h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('日上限', 'Daily limit'),
              h('input', { type: 'number', className: 'dmp-input', value: draft.dailyLimitCredits ?? 500, onChange: (e) => setDraft({ ...draft, dailyLimitCredits: Number(e.target.value) || 500 }) })),
            h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('单会话上限', 'Session limit'),
              h('input', { type: 'number', className: 'dmp-input', value: draft.sessionLimitCredits ?? 100, onChange: (e) => setDraft({ ...draft, sessionLimitCredits: Number(e.target.value) || 100 }) })),
            h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('分钟速率阈值', 'Burn/min'),
              h('input', { type: 'number', className: 'dmp-input', value: draft.burnRatePerMinCredits ?? 60, onChange: (e) => setDraft({ ...draft, burnRatePerMinCredits: Number(e.target.value) || 60 }) })),
            h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('死循环重试次数', 'Loop storm N'),
              h('input', { type: 'number', className: 'dmp-input', value: draft.loopStormThreshold ?? 5, onChange: (e) => setDraft({ ...draft, loopStormThreshold: Number(e.target.value) || 5 }) })),
            h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('超限动作', 'Action'),
              h('select', { className: 'dmp-select', value: draft.actionOnExceed || 'downgrade_free', onChange: (e) => setDraft({ ...draft, actionOnExceed: e.target.value }) },
                h('option', { value: 'downgrade_free' }, L('自动降级 0x 免费模型', 'Downgrade to free')),
                h('option', { value: 'block' }, L('直接拦截并返回 429', 'Block with 429')))),
            h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('降级目标模型', 'Fallback model'),
              h('input', { className: 'dmp-input', value: draft.fallbackModel || 'smart/free', onChange: (e) => setDraft({ ...draft, fallbackModel: e.target.value }) }))),
          h('div', { className: 'dmp-inline', style: { gap: 8 } },
            h('button', { ...PB, disabled: busy, onClick: () => void save() }, L('保存护栏', 'Save')),
            h('button', { ...SB, disabled: busy, onClick: () => void reset() }, L('清零计数', 'Reset counters')),
            msg ? h('span', { className: 'dmp-row-meta' }, msg) : null),
          (st?.alerts || []).length ? h('div', NM,
            (st.alerts || []).slice(0, 3).map((a, i) => h('div', { key: i }, `${fmtTime(a.ts)} · ${a.action} · ${a.reason}`))) : null) : null)
    }

    function KvCacheInspectorCard () {
      const [open, setOpen] = useState(false)
      const [data, setData] = useState(null)
      const load = useCallback(async () => {
        try { setData(await api('GET', '/gateway/kv-inspector?limit=20')) } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const items = Array.isArray(data?.items) ? data.items : []
      return h('section', S12,
        h('div', ST,
          gTerm('kv_inspector', L('KV 缓存打穿定位器（零正文分段哈希）', 'KV cache breakpoint inspector')),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开诊断', 'Inspect'))),
        open ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 8 } },
            h('span', { className: 'dmp-sub' }, L(`跟踪会话轨道：${data?.trackedSessions || 0} · 打穿记录：${items.length}`, `Tracked: ${data?.trackedSessions || 0} · Events: ${items.length}`)),
            h('span', { className: 'dmp-grow' }),
            h('button', { ...SB, onClick: () => void load() }, L('刷新', 'Refresh')),
            h('button', { ...SB, onClick: () => void api('POST', '/gateway/kv-inspector/clear', {}).then(load) }, L('清空', 'Clear'))),
          items.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('thead', null, h('tr', null, h('th', null, L('时间', 'Time')), h('th', null, L('模型', 'Model')), h('th', null, L('打穿位置与诊断', 'Diagnosis')), h('th', null, L('修复建议', 'Fix tip')))),
            h('tbody', null, items.map((x, i) => h('tr', { key: i },
              h('td', null, fmtTime(x.ts)),
              h('td', null, x.model || ''),
              h('td', null, x.diagnosis || ''),
              h('td', { className: 'dmp-sub' }, x.fixTip || ''))))))
            : h('div', NM, L('暂未检测到 KV 缓存前缀打穿事件。', 'No KV cache break events recorded.'))) : null)
    }

    function ModelArenaCard () {
      const [open, setOpen] = useState(false)
      const [presets, setPresets] = useState([])
      const [presetId, setPresetId] = useState('bugfix-js')
      const [modelsText, setModelsText] = useState('')
      const [prompt, setPrompt] = useState('')
      const [res, setRes] = useState(null)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const [err, setErr] = useState('')
      useEffect(() => {
        if (!open) return
        api('GET', '/arena/presets').then((r) => {
          const list = Array.isArray(r?.presets) ? r.presets : []
          setPresets(list)
          if (list.length && !prompt) setPrompt(list[0].prompt)
        }).catch(() => {})
      }, [open])
      const runBench = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const models = String(modelsText || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean)
          const r = await api('POST', '/arena/run', { models, presetId, prompt })
          setRes(r)
        } catch (e) { setErr(e.message) }
        finally { setBusy(false) }
      }
      const applyWinner = async (model, target) => {
        try {
          await api('POST', '/arena/apply', { model, target })
          setMsg(L(`已将 ${model} 应用到 ${target}。`, `Applied ${model} to ${target}.`))
        } catch (e) { setErr(e.message) }
      }
      const rows = Array.isArray(res?.results) ? res.results : []
      return h('section', S12,
        h('div', ST,
          gTerm('model_arena', L('本机模型赛马场 / 同屏基准测试台（Model Arena）', 'Side-by-side model arena')),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开对比', 'Open arena'))),
        open ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
            h('select', {
              className: 'dmp-select', style: { width: 'auto' }, value: presetId,
              onChange: (e) => {
                const id = e.target.value; setPresetId(id)
                const hit = presets.find((p) => p.id === id)
                if (hit) setPrompt(hit.prompt)
              },
            }, presets.map((p) => h('option', { key: p.id, value: p.id }, p.label))),
            h('input', {
              className: 'dmp-input', style: { flex: 1, minWidth: 220 },
              placeholder: L('填入 2–4 个已接入模型别名（逗号分隔）', 'Enter 2-4 model aliases, comma-separated'),
              value: modelsText, onChange: (e) => setModelsText(e.target.value),
            }),
            h('button', { ...PB, disabled: busy, onClick: () => void runBench() }, busy ? L('并发测速中…', 'Running…') : L('开始同屏测试', 'Run benchmark'))),
          h('textarea', { className: 'dmp-input', rows: 2, value: prompt, onChange: (e) => setPrompt(e.target.value), placeholder: L('输入测试题目…', 'Benchmark prompt…') }),
          rows.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('thead', null, h('tr', null, h('th', null, L('模型', 'Model')), h('th', null, 'TTFT'), h('th', null, L('速度', 'Speed')), h('th', null, L('总耗时', 'Total')), h('th', null, L('预览', 'Preview')), h('th', null, L('应用', 'Apply')))),
            h('tbody', null, rows.map((r) => h('tr', { key: r.model },
              h('td', null, h('div', { style: { fontWeight: 500 } }, r.model), r.ok ? null : h('div', { className: 'dmp-row-meta' }, r.error)),
              h('td', null, `${r.ttftMs}ms`),
              h('td', null, `${r.tokPerSec} tok/s`),
              h('td', null, `${r.totalMs}ms`),
              h('td', { className: 'dmp-sub', style: { maxWidth: 240, whiteSpace: 'pre-wrap' } }, String(r.preview || '').slice(0, 140)),
              h('td', null, r.ok ? h('div', { className: 'dmp-inline', style: { gap: 4 } },
                h('button', { ...SB, onClick: () => void applyWinner(r.model, 'smart-coding') }, 'smart/coding'),
                h('button', { ...SB, onClick: () => void applyWinner(r.model, 'orchestrator-executor') }, L('编排执行', 'Exec'))) : '—')))))) : null,
          msg ? h('div', AOK, msg) : null,
          err ? h('div', AER, err) : null) : null)
    }

    function AccountPoolCard () {
      const [open, setOpen] = useState(false)
      const [st, setSt] = useState(null)
      const [provider, setProvider] = useState('')
      const [label, setLabel] = useState('')
      const [keyVal, setKeyVal] = useState('')
      const [expiring, setExpiring] = useState('')
      const [expiry, setExpiry] = useState('')
      const [msg, setMsg] = useState('')
      const [err, setErr] = useState('')
      const load = useCallback(async () => {
        try { setSt(await api('GET', '/account-pool/status')) } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const add = async () => {
        setErr(''); setMsg('')
        try {
          await api('POST', '/account-pool/upsert', { providerId: provider, label, key: keyVal, expiring: Number(expiring) || 0, expiry })
          setKeyVal(''); setLabel(''); setExpiring(''); setExpiry('')
          setMsg(L('已加入多账号临期轮询池。', 'Added to account pool.'))
          await load()
        } catch (e) { setErr(e.message) }
      }
      const remove = async (pid, id) => {
        await api('POST', '/account-pool/remove', { providerId: pid, id }).catch(() => {})
        await load()
      }
      const rows = []
      for (const [pid, list] of Object.entries(st?.providers || {})) {
        for (const a of (Array.isArray(list) ? list : [])) rows.push({ pid, ...a })
      }
      return h('section', S12,
        h('div', ST,
          gTerm('account_pool', L('多账号临期优先轮询池（Account Pool）', 'Multi-account rotation pool')),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开管理', 'Manage pool'))),
        open ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
            h('input', { className: 'dmp-input', style: { width: 120 }, placeholder: 'provider (如 deepseek)', value: provider, onChange: (e) => setProvider(e.target.value) }),
            h('input', { className: 'dmp-input', style: { width: 110 }, placeholder: L('别名', 'Label'), value: label, onChange: (e) => setLabel(e.target.value) }),
            h('input', { type: 'password', className: 'dmp-input', style: { flex: 1, minWidth: 160 }, placeholder: 'API Key', value: keyVal, onChange: (e) => setKeyVal(e.target.value) }),
            h('input', { className: 'dmp-input', style: { width: 85 }, placeholder: L('临期分', 'Expiring'), value: expiring, onChange: (e) => setExpiring(e.target.value) }),
            h('input', { className: 'dmp-input', style: { width: 120 }, placeholder: 'YYYY-MM-DD', value: expiry, onChange: (e) => setExpiry(e.target.value) }),
            h('button', { ...PB, onClick: () => void add() }, L('添加', 'Add')),
            h('button', { ...SB, onClick: () => void api('POST', '/account-pool/cooldown/clear', {}).then(load) }, L('清冷却', 'Clear cooldown'))),
          rows.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('thead', null, h('tr', null, h('th', null, L('渠道', 'Provider')), h('th', null, L('账号', 'Account')), h('th', null, L('凭据(脱敏)', 'Masked')), h('th', null, L('临期 / 状态', 'Expiry / State')), h('th', null, ''))),
            h('tbody', null, rows.map((r) => h('tr', { key: r.pid + ':' + r.id },
              h('td', null, r.pid),
              h('td', null, r.label),
              h('td', { className: 'dmp-sub' }, r.keyMasked || r.akMasked || (r.hasToken ? 'token' : '—')),
              h('td', null, r.cooling ? h(Tag, { text: L(`冷却 ${r.cooldownSec}s`, `Cool ${r.cooldownSec}s`), tone: 'warn' }) : (r.expiring > 0 ? `${r.expiring} (${r.expiry || ''})` : h(Tag, { text: L('健康', 'OK'), tone: 'ok' }))),
              h('td', null, h('button', { ...SB, onClick: () => void remove(r.pid, r.id) }, L('移除', 'Remove'))))))))
            : h('div', NM, L('尚未添加额外轮询账号；主账号限流 429 时会自动切池内下一个健康账号。', 'No extra pool accounts yet.')),
          msg ? h('div', AOK, msg) : null,
          err ? h('div', AER, err) : null) : null)
    }

    function WebCdpProfilesCard () {
      const [open, setOpen] = useState(false)
      const [profiles, setProfiles] = useState([])
      const [port, setPort] = useState('9222')
      const [tabs, setTabs] = useState([])
      const [draft, setDraft] = useState(null)
      const [msg, setMsg] = useState('')
      const [err, setErr] = useState('')
      const load = useCallback(async () => {
        try { setProfiles((await api('GET', '/web-cdp/profiles'))?.profiles || []) } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const run = async (fn) => { setErr(''); setMsg(''); try { await fn() } catch (e) { setErr(e.message) } }
      const scanTabs = () => run(async () => {
        const r = await api('POST', '/web-cdp/profiles/tabs', { port: Number(port) })
        if (!r?.ok) return setErr(r?.error || L('未检测到端口', 'Port unreachable'))
        setTabs(r.tabs || [])
        setMsg(r.tabs?.length ? L(`发现 ${r.tabs.length} 个网页`, `Found ${r.tabs.length} tabs`) : L('无可用公网网页标签', 'No public tabs'))
      })
      const detect = (t) => run(async () => {
        const r = await api('POST', '/web-cdp/profiles/detect', { port: Number(port), targetId: t?.id || '', targetOrigin: t?.origin || '' })
        setDraft({ ...r.profile, modelsText: (r.profile.models || []).join(',') })
        setMsg(L('已自动生成模板（未保存）' + (r.warning ? '：' + r.warning : ''), 'Template generated'))
      })
      const saveDraft = () => run(async () => {
        const p = { ...draft, port: Number(draft.port), models: String(draft.modelsText || draft.id).split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean) }
        delete p.modelsText
        await api('POST', '/web-cdp/profiles/upsert', p)
        setDraft(null); setMsg(L('已保存模板', 'Saved')); await load()
      })
      const del = (id) => run(async () => { await api('POST', '/web-cdp/profiles/delete', { id }); await load() })
      const toggle = (prof) => run(async () => { await api('POST', '/web-cdp/profiles/upsert', { ...prof, enabled: !prof.enabled }); await load() })
      const probe = (p2) => run(async () => {
        const r = await api('POST', '/web-cdp/profiles/test', { port: p2 })
        if (r?.ok) setMsg(L(`端口 ${p2} 就绪：${r.browser || 'OK'}`, `Port ${p2} ready`))
        else setErr(L(`端口 ${p2} 不可达：${r?.error || ''}`, `Port ${p2} unreachable`))
      })
      const dInp = (ph, v, fn, w) => h('input', { className: 'dmp-input', style: w ? { width: w } : { flex: 1, minWidth: 140 }, placeholder: ph, value: v || '', onChange: (e) => fn(e.target.value) })
      return h('section', S12,
        h('div', ST,
          gTerm('web_cdp', L('声明式通用网页 CDP 模板（Declarative Web-CDP Profiles）', 'Declarative Web-CDP profiles')),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开模板', 'View profiles'))),
        open ? h('div', SBG,
          h('div', NM, L('小贴士：先让网页里有至少 1 条 AI 回复再点「自动生成」更准；stopBtn 仅在输出中出现，静息态会填通用兜底。', 'Tip: have at least 1 AI reply visible before Auto-detect; stopBtn falls back to a generic selector when idle.')),
          h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
            dInp(L('CDP端口', 'Port'), port, setPort, 84),
            h('button', { ...PB, onClick: () => void scanTabs() }, L('扫描网页', 'Scan tabs')),
            h('button', { ...SB, onClick: () => setDraft({ id: '', label: '', enabled: false, port: Number(port) || 9222, urlOrigin: '', modelsText: '', emulateTools: true, selectors: { input: '', sendBtn: '', stopBtn: '', assistantMsg: '', verifyModal: '[class*="captcha"], iframe[src*="captcha"]' } }) }, L('新增模板', 'New'))),
          tabs.length ? h('div', { style: { display: 'grid', gap: 4 } }, tabs.map((t) => h('div', { key: t.id || t.origin, className: 'dmp-inline', style: { gap: 6, fontSize: 12 } },
            h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: t.url }, `${t.title} (${t.origin})`),
            h('button', { ...SB, onClick: () => void detect(t) }, L('自动生成', 'Auto-detect'))))) : null,
          draft ? h('div', { style: { display: 'grid', gap: 6, padding: 8, border: '1px dashed var(--dmp-line)', borderRadius: 8 } },
            h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
              dInp('id', draft.id, (v) => setDraft({ ...draft, id: v }), 110),
              dInp(L('名称', 'Label'), draft.label, (v) => setDraft({ ...draft, label: v })),
              dInp(L('端口', 'Port'), String(draft.port || ''), (v) => setDraft({ ...draft, port: v }), 74)),
            h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
              dInp('https://example.com', draft.urlOrigin, (v) => setDraft({ ...draft, urlOrigin: v })),
              dInp(L('模型名', 'Models'), draft.modelsText, (v) => setDraft({ ...draft, modelsText: v }), 150)),
            ...['input', 'sendBtn', 'stopBtn', 'assistantMsg', 'verifyModal'].map((k) => h('div', { key: k, className: 'dmp-inline', style: { gap: 6 } },
              h('span', { className: 'dmp-sub', style: { width: 88, fontSize: 11.5 } }, k),
              dInp(k, draft.selectors?.[k], (v) => setDraft({ ...draft, selectors: { ...(draft.selectors || {}), [k]: v } })))),
            h('div', { className: 'dmp-inline', style: { gap: 6 } },
              h('button', { ...PB, onClick: () => void saveDraft() }, L('保存模板', 'Save')),
              h('button', { ...SB, onClick: () => setDraft(null) }, L('取消', 'Cancel')))) : null,
          profiles.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('thead', null, h('tr', null, h('th', null, L('名称', 'Label')), h('th', null, L('端口 / 域名', 'Port / Origin')), h('th', null, L('模型', 'Models')), h('th', null, L('操作', 'Action')))),
            h('tbody', null, profiles.map((p) => h('tr', { key: p.id },
              h('td', null, p.label),
              h('td', { className: 'dmp-sub' }, `${p.port} · ${p.urlOrigin}`),
              h('td', { className: 'dmp-sub' }, (p.models || []).join(', ')),
              h('td', null, h('div', { className: 'dmp-inline', style: { gap: 4 } },
                h(Switch, { on: p.enabled === true, onClick: () => void toggle(p) }),
                h('button', { ...SB, onClick: () => void probe(p.port) }, L('测', 'Ping')),
                h('button', { ...SB, onClick: () => setDraft({ ...p, modelsText: (p.models || []).join(',') }) }, L('改', 'Edit')),
                h('button', { ...SB, onClick: () => void del(p.id) }, L('删', 'Del'))))))))) : null,
          msg ? h('div', AOK, msg) : null,
          err ? h('div', AER, err) : null) : null)
    }

    function PrivacyGuardCard () {
      const [open, setOpen] = useState(false)
      const [st, setSt] = useState(null)
      const [draft, setDraft] = useState(null)
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => {
        try { const r = await api('GET', '/gateway/privacy'); setSt(r); setDraft(r?.config || null) } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const save = async (patch) => {
        try {
          const r = await api('POST', '/gateway/privacy/config', { ...(draft || {}), ...(patch || {}) })
          setDraft(r?.config || draft); setMsg(L('隐私脱敏配置已保存。', 'Saved.')); await load()
        } catch (e) { setMsg(e.message) }
      }
      const stats = st?.stats || {}
      return h('section', S12,
        h('div', ST,
          gTerm('privacy_guard', L('出站隐私脱敏护栏（Secret / PII Redaction）', 'Outbound secret / PII redaction')),
          st?.config?.enabled ? h(Tag, { text: L('已开启', 'ON'), tone: 'ok' }) : h(Tag, { text: L('默认关', 'OFF') }),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开配置', 'Configure'))),
        open && draft ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap' } },
            h(Switch, { on: draft.enabled === true, onClick: () => void save({ enabled: draft.enabled !== true }) }),
            h('span', { className: 'dmp-sub' }, L(`累计脱敏 ${stats.totalRedacted || 0} 处 · 覆盖 ${stats.requestsTouched || 0} 请求 · 仅本机内存可逆还原，绝不落盘原文`, `Redacted ${stats.totalRedacted || 0} items across ${stats.requestsTouched || 0} requests`))),
          h('div', { className: 'dmp-inline', style: { gap: 12, flexWrap: 'wrap', fontSize: 12 } },
            h('label', { className: 'dmp-inline', style: { gap: 6 } }, h('input', { type: 'checkbox', checked: draft.redactApiKeys !== false, onChange: (e) => void save({ redactApiKeys: e.target.checked }) }), gTerm('redact_apikey', 'API Key / JWT')),
            h('label', { className: 'dmp-inline', style: { gap: 6 } }, h('input', { type: 'checkbox', checked: draft.redactPrivateKeys !== false, onChange: (e) => void save({ redactPrivateKeys: e.target.checked }) }), gTerm('redact_pem', L('PEM 私钥', 'Private keys'))),
            h('label', { className: 'dmp-inline', style: { gap: 6 } }, h('input', { type: 'checkbox', checked: draft.redactConnectionStrings !== false, onChange: (e) => void save({ redactConnectionStrings: e.target.checked }) }), gTerm('redact_db', L('数据库连接串', 'DB URLs'))),
            h('label', { className: 'dmp-inline', style: { gap: 6 } }, h('input', { type: 'checkbox', checked: draft.redactPii === true, onChange: (e) => void save({ redactPii: e.target.checked }) }), L('手机/身份证号', 'CN PII')),
            h('label', { className: 'dmp-inline', style: { gap: 6 } }, h('input', { type: 'checkbox', checked: draft.skipLocalHosts !== false, onChange: (e) => void save({ skipLocalHosts: e.target.checked }) }), gTerm('redact_skip_local', L('跳过本机模型', 'Skip localhost')))),
          msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)
    }

    function CatalogRadarCard () {
      const [open, setOpen] = useState(false)
      const [st, setSt] = useState(null)
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => {
        try { setSt(await api('GET', '/catalog-radar/status')) } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const scan = async () => {
        const r = await api('POST', '/catalog-radar/scan', {})
        setMsg(r?.baselineInitialized ? L(`已建立基线（${r.modelCount} 个模型）。`, 'Baseline initialized.') : L(`巡检完成：发现 ${r?.changes?.length || 0} 项变动。`, `Found ${r?.changes?.length || 0} changes.`))
        await load()
      }
      const events = Array.isArray(st?.events) ? st.events : []
      return h('section', S12,
        h('div', ST,
          gTerm('catalog_radar', L('模型倍率 / 上下架变更雷达（Catalog Radar）', 'Rate drift & catalog radar')),
          (st?.demotedFromFree?.length || 0) > 0 ? h(Tag, { text: L(`拦截变收费 ${st.demotedFromFree.length}`, `Demoted ${st.demotedFromFree.length}`), tone: 'bad' }) : null,
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开巡检', 'Inspect'))),
        open ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 8 } },
            h('span', { className: 'dmp-sub' }, L(`基线模型数：${st?.baselineModels || 0} · 变收费自动剔除：${(st?.demotedFromFree || []).join(', ') || '无'}`, `Baseline: ${st?.baselineModels || 0}`)),
            h('span', { className: 'dmp-grow' }),
            h('button', { ...PB, onClick: () => void scan() }, L('立即对比巡检', 'Scan now')),
            h('button', { ...SB, onClick: () => void api('POST', '/catalog-radar/clear', {}).then(load) }, L('清空告警', 'Clear'))),
          msg ? h('div', { className: 'dmp-row-meta' }, msg) : null,
          events.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('tbody', null, events.slice(0, 15).map((e, i) => h('tr', { key: i },
              h('td', null, fmtTime(e.ts)),
              h('td', null, h(Tag, { text: e.kind, tone: e.severity === 'critical' ? 'bad' : (e.severity === 'warn' ? 'warn' : 'ok') })),
              h('td', null, e.detail)))))) : h('div', NM, L('暂无倍率或上下架变动记录。', 'No drift events.'))) : null)
    }

    function HooksRulesCard () {
      const [open, setOpen] = useState(false)
      const [data, setData] = useState(null)
      const [matchModel, setMatchModel] = useState('')
      const [rewriteModel, setRewriteModel] = useState('')
      const [dropCsv, setDropCsv] = useState('')
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => {
        try { setData(await api('GET', '/hooks/rules')) } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const add = async () => {
        if (!matchModel.trim()) return
        await api('POST', '/hooks/upsert', {
          matchModel: matchModel.trim(),
          rewriteModel: rewriteModel.trim(),
          dropFields: dropCsv.split(',').map((s) => s.trim()).filter(Boolean),
        })
        setMatchModel(''); setRewriteModel(''); setDropCsv('')
        setMsg(L('规则已保存。', 'Rule saved.'))
        await load()
      }
      const rules = Array.isArray(data?.rules) ? data.rules : []
      return h('section', S12,
        h('div', ST,
          gTerm('hooks_rules', L('轻量化声明式规则中间件钩子（hooks/rules.json）', 'Declarative middleware hooks')),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开规则', 'Manage rules'))),
        open ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
            h('input', { className: 'dmp-input', style: { width: 160 }, placeholder: L('匹配模型(支持*)', 'Match model (*)'), value: matchModel, onChange: (e) => setMatchModel(e.target.value) }),
            h('input', { className: 'dmp-input', style: { width: 160 }, placeholder: L('重定向模型(可选)', 'Rewrite model'), value: rewriteModel, onChange: (e) => setRewriteModel(e.target.value) }),
            h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 160 }, placeholder: L('剔除字段(如 reasoning_effort)', 'Drop fields'), value: dropCsv, onChange: (e) => setDropCsv(e.target.value) }),
            h('button', { ...PB, onClick: () => void add() }, L('添加', 'Add'))),
          rules.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('tbody', null, rules.map((r) => h('tr', { key: r.id },
              h('td', null, r.matchModel || r.matchProvider || '*'),
              h('td', null, [r.rewriteModel ? `→ ${r.rewriteModel}` : '', (r.dropFields || []).length ? `drop:${r.dropFields.join(',')}` : ''].filter(Boolean).join(' · ')),
              h('td', null, h('button', { ...SB, onClick: () => void api('POST', '/hooks/delete', { id: r.id }).then(load) }, L('删', 'Del'))))))))
            : h('div', NM, L('暂无自定义钩子规则；零 eval 安全执行。', 'No rules yet.')),
          msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)
    }

    function CostAttributionCard () {
      const [open, setOpen] = useState(false)
      const [data, setData] = useState(null)
      const load = useCallback(async () => {
        try { setData(await api('GET', '/attribution/report')) } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const bySrc = Array.isArray(data?.bySource) ? data.bySource : []
      return h('section', S12,
        h('div', ST,
          gTerm('cost_attribution', L('按来源 / 工作区成本归因账单（Cost Attribution）', 'Source & workspace attribution')),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开账单', 'View report'))),
        open ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 8 } },
            h('span', { className: 'dmp-grow' }),
            h('button', { ...SB, onClick: () => void load() }, L('刷新', 'Refresh')),
            h('button', { ...SB, onClick: () => void api('POST', '/attribution/clear', {}).then(load) }, L('清零', 'Clear'))),
          bySrc.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('thead', null, h('tr', null, h('th', null, L('来源', 'Source')), h('th', null, L('请求', 'Req')), h('th', null, L('入/缓/出 Token', 'Tokens')), h('th', null, L('估算消耗', 'Est.')))),
            h('tbody', null, bySrc.map((r) => h('tr', { key: r.key },
              h('td', null, r.key),
              h('td', null, `${r.requests}`),
              h('td', null, `${r.promptTokens} / ${r.cachedTokens} / ${r.outputTokens}`),
              h('td', null, `${r.estCredits}`)))))) : h('div', NM, L('暂无归因统计数据。', 'No attribution data yet.'))) : null)
    }

    function TraceReplayCard () {
      const [open, setOpen] = useState(false)
      const [st, setSt] = useState(null)
      const [replayOut, setReplayOut] = useState(null)
      const [overrideModels, setOverrideModels] = useState('')
      const load = useCallback(async () => {
        try { setSt(await api('GET', '/replay/status')) } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const toggle = async () => {
        await api('POST', '/replay/config', { enabled: !(st?.enabled === true) })
        await load()
      }
      const runReplay = async (id) => {
        const models = overrideModels.split(',').map((s) => s.trim()).filter(Boolean)
        try { setReplayOut(await api('POST', '/replay/run', { id, models })) } catch (e) { setReplayOut({ error: e.message }) }
      }
      const items = Array.isArray(st?.items) ? st.items : []
      return h('section', S12,
        h('div', ST,
          gTerm('trace_replay', L('临时内存请求回放沙盒（默认关 · 最多 5 条 · 重启即清）', 'In-memory trace replay sandbox')),
          st?.enabled ? h(Tag, { text: L('录制中', 'REC'), tone: 'warn' }) : h(Tag, { text: L('默认关', 'OFF') }),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开沙盒', 'Open sandbox'))),
        open ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
            h(Switch, { on: st?.enabled === true, onClick: () => void toggle() }),
            h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 180 }, placeholder: L('回放对比模型(逗号分隔，留空用原模型)', 'Replay models (comma-separated)'), value: overrideModels, onChange: (e) => setOverrideModels(e.target.value) }),
            h('button', { ...SB, onClick: () => void load() }, L('刷新', 'Refresh')),
            h('button', { ...SB, onClick: () => void api('POST', '/replay/clear', {}).then(load) }, L('清空', 'Clear'))),
          items.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('tbody', null, items.map((x) => h('tr', { key: x.id },
              h('td', null, fmtTime(x.ts)),
              h('td', null, `${x.model} (${x.status})`),
              h('td', null, h('button', { ...SB, onClick: () => void runReplay(x.id) }, L('回放', 'Replay'))))))))
            : h('div', NM, L('当前无临时回放样本（仅在开关开启期间于纯内存记录）。', 'No replay samples.')),
          replayOut ? h('div', { className: 'dmp-pre' }, JSON.stringify(replayOut, null, 2).slice(0, 1500)) : null) : null)
    }

    function NotificationsCard () {
      const [open, setOpen] = useState(false)
      const [st, setSt] = useState(null)
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => {
        try { setSt(await api('GET', '/notifications/status')) } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const cfg = st?.config || {}
      const save = async (patch) => {
        await api('POST', '/notifications/config', patch)
        await load()
      }
      return h('section', S12,
        h('div', ST,
          gTerm('toast_alerts', L('Windows 原生低打扰通知（Toast Alerts）', 'Native Toast alerts')),
          cfg.enabled ? h(Tag, { text: L('已开启', 'ON'), tone: 'ok' }) : h(Tag, { text: L('默认关', 'OFF') }),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开配置', 'Configure'))),
        open ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap' } },
            h(Switch, { on: cfg.enabled === true, onClick: () => void save({ enabled: cfg.enabled !== true }) }),
            h('span', { className: 'dmp-sub' }, L('临期积分 <24h、预算熔断、免费变收费、验证提醒（按冷却限频）', 'Throttled alerts for expiry, budget, drift & verify')),
            h('button', { ...SB, onClick: async () => { const r = await api('POST', '/notifications/test', {}); setMsg(r?.sent ? L('已发送测试通知。', 'Test sent.') : String(r?.error || r?.reason || '')) } }, L('发测试通知', 'Send test'))),
          msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)
    }

    function LanGatewayCard () {
      const [open, setOpen] = useState(false)
      const [st, setSt] = useState(null)
      const [label, setLabel] = useState('')
      const [newToken, setNewToken] = useState('')
      const [err, setErr] = useState('')
      const load = useCallback(async () => {
        try { setSt(await api('GET', '/lan-gateway/status')) } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const toggle = async () => {
        setErr('')
        try { await api('POST', '/lan-gateway/config', { enabled: !(st?.enabled === true) }); await load() }
        catch (e) { setErr(e.message) }
      }
      const createTok = async () => {
        setErr('')
        try {
          const r = await api('POST', '/lan-gateway/token/create', { label: label || 'LAN Device' })
          setNewToken(r?.token || ''); setLabel(''); await load()
        } catch (e) { setErr(e.message) }
      }
      const tokens = Array.isArray(st?.tokens) ? st.tokens : []
      return h('section', S12,
        h('div', ST,
          gTerm('lan_gateway', L('受控局域网共享网关（独立端口 · 默认严格关）', 'Controlled LAN gateway')),
          st?.running ? h(Tag, { text: L(`监听 :${st.port}`, `:${st.port}`), tone: 'warn' }) : h(Tag, { text: L('已关闭', 'OFF') }),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开配置', 'Configure'))),
        open ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
            h(Switch, { on: st?.enabled === true, onClick: () => void toggle() }),
            h('span', { className: 'dmp-sub' }, L('仅转发 /v1/* 推理端点，绝不暴露管理后台；每设备独立哈希令牌 + IP 白名单 + RPM 限流', 'Proxies /v1/* only with scoped hashed tokens, IP allowlist & RPM caps'))),
          h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
            h('input', { className: 'dmp-input', style: { width: 180 }, placeholder: L('设备名（如 Laptop）', 'Device label'), value: label, onChange: (e) => setLabel(e.target.value) }),
            h('button', { ...PB, onClick: () => void createTok() }, L('签发设备令牌', 'Issue token'))),
          newToken ? h('div', { className: 'dmp-alert ok', style: { margin: 0, wordBreak: 'break-all' } }, L('仅显示一次，请立即复制保存：', 'Shown once — copy now: ') + newToken) : null,
          tokens.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('tbody', null, tokens.map((t) => h('tr', { key: t.id },
              h('td', null, t.label),
              h('td', { className: 'dmp-sub' }, `${t.tokenPrefix} · ${t.rpmLimit}/m · ${t.dailyRequestLimit}/d`),
              h('td', null, h('button', { ...SB, onClick: () => void api('POST', '/lan-gateway/token/revoke', { id: t.id }).then(load) }, L('吊销', 'Revoke')))))))) : null,
          err ? h('div', AER, err) : null) : null)
    }

    function QuotaDrainerCard () {
      const [open, setOpen] = useState(false)
      const [st, setSt] = useState(null)
      const [label, setLabel] = useState('')
      const [model, setModel] = useState('smart/coding')
      const [prompt, setPrompt] = useState('')
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => {
        try { setSt(await api('GET', '/quota-drainer/status')) } catch { /* ignore */ }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const enqueue = async () => {
        if (!prompt.trim()) return
        await api('POST', '/quota-drainer/enqueue', { label, model, prompt })
        setLabel(''); setPrompt(''); setMsg(L('已加入闲时队列。', 'Queued.')); await load()
      }
      const runNow = async () => {
        const r = await api('POST', '/quota-drainer/run', { force: true })
        setMsg(r?.ran ? L(`执行完成：${r.job?.status}`, `Done: ${r.job?.status}`) : String(r?.reason || ''))
        await load()
      }
      const jobs = Array.isArray(st?.jobs) ? st.jobs : []
      return h('section', S12,
        h('div', ST,
          gTerm('quota_drainer', L('临期额度闲时批处理排空器（Quota Drainer）', 'Idle-time quota drainer')),
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开队列', 'Open queue'))),
        open ? h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
            h('input', { className: 'dmp-input', style: { width: 130 }, placeholder: L('任务名称', 'Label'), value: label, onChange: (e) => setLabel(e.target.value) }),
            h('input', { className: 'dmp-input', style: { width: 150 }, placeholder: 'smart/coding', value: model, onChange: (e) => setModel(e.target.value) }),
            h('button', { ...PB, onClick: () => void enqueue() }, L('入队', 'Enqueue')),
            h('button', { ...SB, onClick: () => void runNow() }, L('立即跑一条', 'Run next'))),
          h('textarea', { className: 'dmp-input', rows: 2, placeholder: L('低优先级批处理提示词…', 'Low-priority batch prompt…'), value: prompt, onChange: (e) => setPrompt(e.target.value) }),
          jobs.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
            h('tbody', null, jobs.slice(0, 10).map((j) => h('tr', { key: j.id },
              h('td', null, j.label),
              h('td', null, h(Tag, { text: j.status, tone: j.status === 'done' ? 'ok' : (j.status === 'failed' ? 'bad' : '') })),
              h('td', { className: 'dmp-sub' }, String(j.resultPreview || j.error || '').slice(0, 80)),
              h('td', null, h('button', { ...SB, onClick: () => void api('POST', '/quota-drainer/remove', { id: j.id }).then(load) }, L('删', 'Del')))))))) : null,
          msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)
    }

    function HealthCheckCard () {
      const [open, setOpen] = useState(false)
      const [data, setData] = useState(null)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const [probeModel, setProbeModel] = useState('')
      const [probeBusy, setProbeBusy] = useState(false)
      const [probeRes, setProbeRes] = useState(null)
      const run = useCallback(async () => {
        setOpen(true); setBusy(true); setMsg('')
        try { setData(await api('GET', '/diagnostics/health-check')) }
        catch (e) { setMsg(e?.message || L('体检失败', 'Check failed')) }
        finally { setBusy(false) }
      }, [])
      const cleanRevoked = async () => {
        setBusy(true); setMsg('')
        try {
          const r = await api('POST', '/diagnostics/health-check/clean-revoked', {})
          setMsg(L(`已清理 ${r?.cleaned ?? r?.removed ?? 0} 条残留`, `Cleaned ${r?.cleaned ?? r?.removed ?? 0}`))
          setData(await api('GET', '/diagnostics/health-check'))
        } catch (e) { setMsg(e?.message || L('清理失败', 'Clean failed')) }
        finally { setBusy(false) }
      }
      const copyBundle = async () => {
        setOpen(true); setBusy(true); setMsg('')
        try {
          const txt = JSON.stringify(await api('GET', '/diagnostics/bundle'), null, 2)
          if (navigator.clipboard?.writeText) {
            try { await navigator.clipboard.writeText(txt); setMsg(L(`已复制脱敏诊断报告（${txt.length} B）`, `Copied (${txt.length} B)`)) }
            catch { setMsg(L('剪贴板写入失败，请手动调用 GET /diagnostics/bundle', 'Clipboard unavailable')) }
          } else {
            setMsg(L('当前环境剪贴板不可用，请调用 GET /diagnostics/bundle', 'Clipboard unavailable'))
          }
        } catch (e) { setMsg(e?.message || L('导出失败', 'Export failed')) }
        finally { setBusy(false) }
      }
      const probeCap = async () => {
        const m = probeModel.trim()
        if (!m) return
        setProbeBusy(true); setProbeRes(null); setMsg('')
        try { setProbeRes(await api('POST', '/models/probe-capabilities', { model: m })) }
        catch (e) { setMsg(e?.message || L('探针失败', 'Probe failed')) }
        finally { setProbeBusy(false) }
      }
      const sc = data?.score
      const scTone = sc >= 80 ? 'ok' : (sc >= 50 ? 'warn' : 'bad')
      const checks = Array.isArray(data?.checks) ? data.checks : []
      const cap = probeRes?.capabilities || probeRes
      const capTone = (v) => (v === true ? 'ok' : (v === false ? 'bad' : ''))
      const ttft = probeRes?.ttftMs ?? cap?.ttftMs ?? probeRes?.ttft
      return h('section', S12,
        h('div', ST,
          gTerm('health_check', L('健康体检', 'Health Check')),
          sc != null ? h(Tag, { text: `${sc}/100`, tone: scTone }) : null,
          h('span', GRW),
          h('button', { ...SB, disabled: busy, onClick: () => void copyBundle() }, L('复制脱敏诊断报告', 'Copy report')),
          h('button', { ...PB, disabled: busy, onClick: () => void run() }, L('立即体检', 'Check now')),
          data ? h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Hide') : L('展开', 'Show')) : null),
        open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 6 } },
          busy && !checks.length ? h('div', { className: 'dmp-sub' }, L('体检中…', 'Checking…')) : null,
          checks.map((c) => h('div', { key: c.id, className: 'dmp-inline', style: { gap: 8, fontSize: 12, flexWrap: 'wrap' } },
            h(Tag, { text: c.status, tone: c.status === 'fail' ? 'bad' : c.status }),
            h('strong', null, c.label),
            h('span', { className: 'dmp-sub' }, c.message),
            c.id === 'revoked_keys_in_engine' && c.status === 'fail'
              ? h('button', { ...SB, disabled: busy, onClick: () => void cleanRevoked() }, L('一键清理残留', 'Clean leftovers'))
              : null)),
          h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap', paddingTop: 4, borderTop: '1px solid var(--dmp-line)' } },
            h('span', { className: 'dmp-sub', style: { fontSize: 12 } }, L('模型能力实测探针', 'Capability Probe')),
            h('input', { className: 'dmp-input', style: { width: 180 }, placeholder: 'provider/model', value: probeModel, onChange: (e) => setProbeModel(e.target.value) }),
            h('button', { ...SB, disabled: probeBusy || !probeModel.trim(), onClick: () => void probeCap() }, probeBusy ? L('实测中…', 'Probing…') : L('实测能力', 'Probe')),
            cap ? h('span', { className: 'dmp-inline', style: { gap: 4, flexWrap: 'wrap' } },
              h(Tag, { text: 'Tools', tone: capTone(cap.tools ?? cap.toolCalling) }),
              h(Tag, { text: 'JSON', tone: capTone(cap.json ?? cap.jsonMode) }),
              h(Tag, { text: 'StreamUsage', tone: capTone(cap.streamUsage) }),
              h(Tag, { text: 'Reasoning', tone: capTone(cap.reasoning ?? cap.thinking) }),
              ttft != null ? h(Tag, { text: `TTFT:${Math.round(Number(ttft))}ms` }) : null) : null),
          msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)
    }

    function ModelAliasesCard () {
      const [open, setOpen] = useState(false)
      const [items, setItems] = useState([])
      const [alias, setAlias] = useState('')
      const [targetsInput, setTargetsInput] = useState('')
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => {
        try {
          const r = await api('GET', '/aliases')
          setItems(Array.isArray(r?.aliases) ? r.aliases : (Array.isArray(r?.items) ? r.items : (Array.isArray(r) ? r : [])))
        } catch (e) { setMsg(e?.message || L('加载别名失败', 'Failed to load aliases')) }
      }, [])
      useEffect(() => { if (open) void load() }, [open, load])
      const save = async () => {
        const a = alias.trim()
        const targets = targetsInput.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean)
        if (!a || !targets.length) return
        setBusy(true); setMsg('')
        try {
          await api('POST', '/aliases/upsert', { alias: a, targets })
          setAlias(''); setTargetsInput(''); setMsg(L('已保存别名。', 'Alias saved.')); await load()
        } catch (e) { setMsg(e?.message || L('保存失败', 'Save failed')) }
        finally { setBusy(false) }
      }
      const del = async (a) => {
        setBusy(true); setMsg('')
        try {
          await api('POST', '/aliases/delete', { alias: a })
          await load()
        } catch (e) { setMsg(e?.message || L('删除失败', 'Delete failed')) }
        finally { setBusy(false) }
      }
      return h('section', S12,
        h('div', ST,
          gTerm('model_aliases', L('模型别名与通配映射', 'Model Aliases')),
          items.length ? h(Tag, { text: String(items.length) }) : null,
          h('span', GRW),
          h('button', { ...SB, onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Hide') : L('展开配置', 'Configure'))),
        open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 6 } },
          h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
            h('input', { className: 'dmp-input', style: { width: 140 }, placeholder: 'gpt-4o* / alias/daily', value: alias, onChange: (e) => setAlias(e.target.value) }),
            h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 160 }, placeholder: 'p1/m1@70,p2/m2@30', value: targetsInput, onChange: (e) => setTargetsInput(e.target.value) }),
            h('button', { ...PB, disabled: busy || !alias.trim() || !targetsInput.trim(), onClick: () => void save() }, L('保存', 'Save'))),
          items.length ? items.map((x) => {
            const tg = Array.isArray(x?.targets) ? x.targets : (x?.target ? [x.target] : [])
            return h('div', { key: x.alias, className: 'dmp-inline', style: { gap: 6, fontSize: 12, flexWrap: 'wrap' } },
              h('strong', null, x.alias),
              x.isWildcard ? h(Tag, { text: L('通配', 'wildcard'), tone: 'warn' }) : null,
              h('span', { className: 'dmp-sub' }, `-> ${tg.join(' → ')}`),
              h('span', { className: 'dmp-grow' }),
              h('button', { ...SB, disabled: busy, onClick: () => void del(x.alias) }, L('删除', 'Delete')))
          }) : h('div', { className: 'dmp-sub', style: { fontSize: 12 } }, L('暂无别名映射。', 'No aliases configured.')),
          msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)
    }

    function CacheKeepAliveCard () {
      const [ka, setKa] = useState(null)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => { api('GET', '/gateway/keepalive').then(setKa).catch(() => {}) }, [])
      useEffect(() => { void load() }, [load])
      const toggle = async () => {
        setBusy(true); setMsg('')
        try { await api('POST', '/gateway/keepalive/config', { enabled: !ka?.config?.enabled }); setMsg(L('已更新保活开关', 'Updated')); await load() }
        catch (e) { setMsg(e?.message || L('操作失败', 'Failed')) }
        finally { setBusy(false) }
      }
      return h('section', S12,
        h('div', ST, gTerm('cache_keepalive', L('Prompt Cache 保活（默认关）', 'Prompt Cache Keep-Alive')), ka?.config?.enabled ? h(Tag, { text: L('已开启', 'ON'), tone: 'ok' }) : h(Tag, { text: L('默认关', 'OFF') }), h('span', GRW), h(Switch, { on: !!ka?.config?.enabled, disabled: busy, onClick: () => void toggle() })),
        h('div', SBG,
          h('div', { className: 'dmp-sub', style: { fontSize: 12 } }, L(`已发:${ka?.stats?.pingsSent || 0} · 活跃会话:${ka?.activeSessions || 0}`, `pings:${ka?.stats?.pingsSent || 0} · active:${ka?.activeSessions || 0}`)),
          msg ? h('div', { className: 'dmp-row-meta' }, msg) : null))
    }

    function PricingCard () {
      const [pr, setPr] = useState(null)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => { api('GET', '/pricing/report').then(setPr).catch(() => {}) }, [])
      useEffect(() => { void load() }, [load])
      const act = async (fn, okTxt) => {
        setBusy(true); setMsg('')
        try { await fn(); setMsg(okTxt); await load() }
        catch (e) { setMsg(e?.message || L('操作失败', 'Failed')) }
        finally { setBusy(false) }
      }
      const tot = pr?.totals || {}
      return h('section', S12,
        h('div', ST, gTerm('pricing_fiat', L('法币账单与省钱估算', 'Fiat Pricing & Savings')), h('span', GRW),
          h('button', { ...SB, disabled: busy, onClick: () => void act(() => api('POST', '/pricing/sync', { source: 'openrouter' }), L('已同步 OpenRouter 价格', 'Synced')) }, L('同步价格', 'Sync')),
          h('button', { ...SB, disabled: busy, onClick: () => void act(() => api('POST', '/pricing/reset', {}), L('已重置账单', 'Reset')) }, L('重置', 'Reset'))),
        h('div', SBG,
          h('div', { className: 'dmp-sub', style: { fontSize: 12 } }, `$${Number(tot.spendUsd || 0).toFixed(4)} / ¥${Number(tot.spendCny || 0).toFixed(4)} · ${L('累计省', 'saved')}: $${Number(tot.totalSavingsUsd || 0).toFixed(4)}`),
          msg ? h('div', { className: 'dmp-row-meta' }, msg) : null))
    }

    function InboundGuardCard () {
      const [ig, setIg] = useState(null)
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => { api('GET', '/gateway/inbound-guard').then(setIg).catch(() => {}) }, [])
      useEffect(() => { void load() }, [load])
      const save = async (patch) => {
        setBusy(true); setMsg('')
        try { await api('POST', '/gateway/inbound-guard/config', patch); setMsg(L('已更新入站护栏', 'Updated')); await load() }
        catch (e) { setMsg(e?.message || L('操作失败', 'Failed')) }
        finally { setBusy(false) }
      }
      return h('section', S12,
        h('div', ST, gTerm('inbound_guard', L('入站工具输出注入护栏', 'Inbound Injection Guard')), ig?.config?.enabled ? h(Tag, { text: L('已开启', 'ON'), tone: 'ok' }) : h(Tag, { text: L('默认关', 'OFF') }), h('span', GRW), h(Switch, { on: !!ig?.config?.enabled, disabled: busy, onClick: () => void save({ enabled: !ig?.config?.enabled }) })),
        h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
            h('select', { className: 'dmp-input', style: { width: 92 }, value: ig?.config?.mode || 'warn', onChange: (e) => void save({ mode: e.target.value }) },
              h('option', { value: 'warn' }, 'warn'), h('option', { value: 'wrap' }, 'wrap'), h('option', { value: 'block' }, 'block')),
            h('span', { className: 'dmp-sub', style: { fontSize: 12 } }, L(`命中:${ig?.stats?.flagged || 0} · 阻断:${ig?.stats?.blocked || 0}`, `flag:${ig?.stats?.flagged || 0} · block:${ig?.stats?.blocked || 0}`))),
          msg ? h('div', { className: 'dmp-row-meta' }, msg) : null))
    }

    function ProtocolMetricsCard () {
      const [ms, setMs] = useState(null)
      useEffect(() => { api('GET', '/gateway/metrics/summary').then(setMs).catch(() => {}) }, [])
      return h('section', S12,
        h('div', ST, gTerm('protocol_metrics', L('扩展协议端点与 Prometheus 指标', 'Protocols & Metrics'))),
        h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
            h(Tag, { text: '/v1beta/models/*:generateContent', tone: 'ok' }),
            h(Tag, { text: '/v1/audio/transcriptions' }),
            h(Tag, { text: '/v1/images/generations' }),
            h(Tag, { text: `GET /metrics (${ms?.totalRequests || 0} req)` }))))
    }

    function CloudSyncCard () {
      const [cs, setCs] = useState(null)
      const [folder, setFolder] = useState('')
      const [pw, setPw] = useState('')
      const [busy, setBusy] = useState(false)
      const [msg, setMsg] = useState('')
      const load = useCallback(async () => {
        try {
          const d = await api('GET', '/cloud-sync/status')
          setCs(d)
          if (d?.config?.folderPath) setFolder((prev) => prev || d.config.folderPath)
        } catch { /* ignore */ }
      }, [])
      useEffect(() => { void load() }, [load])
      const act = async (fn, okTxt) => {
        setBusy(true); setMsg('')
        try { await fn(); setMsg(okTxt); await load() }
        catch (e) { setMsg(e?.message || L('操作失败', 'Failed')) }
        finally { setBusy(false) }
      }
      return h('section', S12,
        h('div', ST, gTerm('cloud_sync', L('加密云目录同步（OneDrive / Syncthing）', 'Encrypted Cloud Sync')), cs?.remoteNewer ? h(Tag, { text: L('远端有更新', 'Remote newer'), tone: 'warn' }) : null),
        h('div', SBG,
          h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
            h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 160 }, placeholder: L('同步文件夹路径', 'Sync folder path'), value: folder, onChange: (e) => setFolder(e.target.value) }),
            h('input', { type: 'password', className: 'dmp-input', style: { width: 120 }, placeholder: L('口令(≥8位)', 'Passphrase'), value: pw, onChange: (e) => setPw(e.target.value) }),
            h('button', { ...SB, disabled: busy || !folder.trim(), onClick: () => void act(() => api('POST', '/cloud-sync/config', { enabled: true, folderPath: folder.trim() }), L('已保存目录', 'Saved')) }, L('保存目录', 'Save')),
            h('button', { ...PB, disabled: busy, onClick: () => void act(() => api('POST', '/cloud-sync/push', { passphrase: pw }), L('已加密推送', 'Pushed')) }, L('推送', 'Push')),
            h('button', { ...SB, disabled: busy, onClick: () => void act(() => api('POST', '/cloud-sync/pull', { passphrase: pw }), L('已拉取恢复', 'Pulled')) }, L('拉取', 'Pull'))),
          msg ? h('div', { className: 'dmp-row-meta' }, msg) : null))
    }

    function RoutingTab () {
      return h('div', null, h(SmartRouterCard), h(ModelArenaCard), h(ModelAliasesCard), h(CacheKeepAliveCard), h(HooksRulesCard), h(AccountPoolCard), h(QuotaDrainerCard))
    }
    function GuardTab () {
      return h('div', null, h(BudgetGuardCard), h(PricingCard), h(CostAttributionCard), h(CatalogRadarCard), h(PrivacyGuardCard), h(InboundGuardCard))
    }
    function GatewayExtTab () {
      return h('div', null,
        h(ProtocolMetricsCard),
        h(GatewayTraceCard),
        h('section', S12, h('div', ST, h('span', null, L('网关配置与同步', 'Gateway config & sync'))), h('div', { className: 'dmp-section-body' }, h(EngineTab))),
        h(ConfigBackupCard), h(CloudSyncCard), h(LanGatewayCard), h(WebCdpProfilesCard), h(NotificationsCard))
    }

    function DiagTab () {
      const [f, setF] = useState(null)
      const [hl, setHl] = useState(null)
      const [ep, setEp] = useState(null)
      const [showWaste, setShowWaste] = useState(true)
      const [showCodex, setShowCodex] = useState(true)
      const [showOrch, setShowOrch] = useState(true)
      const [showVision, setShowVision] = useState(true)
      const [showWeb, setShowWeb] = useState(true)
      const [showTokenSaver, setShowTokenSaver] = useState(true)
      const [showRouting, setShowRouting] = useState(true)
      const [showGuard, setShowGuard] = useState(true)
      const [showGateway, setShowGateway] = useState(true)
      const [showRawHealth, setShowRawHealth] = useState(false)
      useEffect(() => {
        let alive = true
        api('GET', '/failures?limit=50').then((r) => { if (alive) setF(r) }).catch(() => { if (alive) setF(null) })
        api('GET', '/models/health').then((r) => { if (alive) setHl(r) }).catch(() => { if (alive) setHl(null) })
        api('GET', '/endpoints').then((r) => { if (alive) setEp(r) }).catch(() => { if (alive) setEp(null) })
        api('GET', '/credit/current').then((r) => {
          if (!alive) return
          setShowWaste(!r || r.showWasteTab !== false)
          setShowCodex(!r || r.showCodexTab !== false)
          setShowRouting(!r || r.showRoutingTab !== false)
          setShowGuard(!r || r.showGuardTab !== false)
          setShowGateway(!r || r.showGatewayTab !== false)
        }).catch(() => {})
        for (const [ep2, set] of [['/orchestrator/config', setShowOrch], ['/vision-bridge/config', setShowVision], ['/web-bridge/config', setShowWeb], ['/token-saver/config', setShowTokenSaver]]) {
          api('GET', ep2).then((r) => { if (alive) set(r?.config?.enabled !== false) }).catch(() => {})
        }
        return () => { alive = false }
      }, [])
      const togUi = async (set, key, on, winFn) => {
        set(on)
        try { await api('POST', '/credit/config', { [key]: on }); if (window[winFn]) window[winFn](winFn === '__dmpHideWaste' ? !on : on) } catch { set(!on) }
      }
      const togMod = async (set, ep2, on, winFn, nFn) => {
        set(on)
        try { await api('POST', ep2, { enabled: on }); if (window[winFn]) window[winFn](on); else nFn(on) } catch { set(!on) }
      }
      const tRow = (on, fn, zh, en, goFn, gZh, gEn) => h('div', { className: 'dmp-inline', style: { marginTop: 10, flexWrap: 'wrap' } },
        h(Switch, { on, onClick: () => void fn(!on) }),
        h('span', NM, L(zh, en)),
        on && goFn ? h('button', { ...SB, onClick: goFn }, L(gZh, gEn)) : null)
      const items = normalizeFailures(f)
      const brokenCount = hl?.broken ? Object.keys(hl.broken).length : 0
      const proofCount = hl?.proof ? Object.keys(hl.proof).length : 0
      return h('div', null,
        h('div', { className: 'dmp-cards' },
          h('div', { className: 'dmp-stat' }, h('b', null, ep?.local ? L('本机网关', 'Local gateway') : '—'), h('span', null, ep?.local || '')),
          h('div', { className: 'dmp-stat' }, h('b', null, String(items.length)), h('span', null, L('最近失败', 'Recent failures'))),
          h('div', { className: 'dmp-stat' }, h('b', null, String(brokenCount)), h('span', null, L('异常模型', 'Broken models'))),
          h('div', { className: 'dmp-stat' }, h('b', null, String(proofCount)), h('span', null, L('健康记录', 'Health records')))),
        h(HealthCheckCard),
        h(TraceReplayCard),
        h('section', { className: 'dmp-section' },
          h('div', ST, h('span', null, L('最近失败请求', 'Recent failures'))),
          h('div', { className: 'dmp-section-body' },
            items.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
              h('thead', null, h('tr', null, h('th', null, L('时间', 'Time')), h('th', null, L('来源', 'Provider')), h('th', null, L('模型', 'Model')), h('th', null, L('错误', 'Error')))),
              h('tbody', null, items.slice(0, 25).map((x, i) => h('tr', { key: i },
                h('td', null, fmtTime(x.t || x.at)),
                h('td', null, x.provider || x.source || x.k || ''),
                h('td', null, x.model || x.m || ''),
                h('td', null, String(x.message || x.error || x.e || '').slice(0, 100)))))))
              : h('div', { className: 'dmp-note' }, L('没有失败记录。', 'No failures.')))),
        h('section', { className: 'dmp-section' },
          h('div', ST,
            h('span', null, L('模型健康明细', 'Model health')),
            h('span', GRW),
            h('button', { className: 'dmp-btn sm', onClick: () => setShowRawHealth((v) => !v) }, showRawHealth ? L('收起 JSON', 'Hide JSON') : L('查看 JSON', 'View JSON'))),
          showRawHealth ? h('div', { className: 'dmp-section-body' },
            h('div', { className: 'dmp-pre' }, hl ? JSON.stringify(hl, null, 2).slice(0, 3000) : '—')) : null),
        tRow(showWaste, (on) => togUi(setShowWaste, 'showWasteTab', on, '__dmpHideWaste'), '显示「减少积分浪费」页签（可选功能）', 'Show the "Save credits" tab (optional)'),
        tRow(showCodex, (on) => togUi(setShowCodex, 'showCodexTab', on, '__dmpSetCodexEnabled'), '显示「外部工具接入」页签（含 Codex / Claude Code / Continue 等；关闭仅隐藏页签）', 'Show the "External Tools" tab (Codex, Claude Code, etc.)', () => requestOpenTab('codex'), '前往外部工具接入', 'Open External Tools'),
        tRow(showOrch, (on) => togMod(setShowOrch, '/orchestrator/config', on, '__dmpSetOrchestratorEnabled', notifyOrchestratorChanged), '启用「双模型编排」（显示配置页签与对话框开关）', 'Enable Dual-Model Orchestrator (tab & chat toggle)', () => requestOpenTab('orchestrator'), '前往配置模型', 'Configure models'),
        tRow(showVision, (on) => togMod(setShowVision, '/vision-bridge/config', on, '__dmpSetVisionEnabled', notifyVisionChanged), '启用「视觉桥接」（网关透明转写 + dmp_inspect_image）', 'Enable Vision Bridge (image rewrite & inspect tool)', () => requestOpenTab('vision'), '前往配置视觉模型', 'Configure vision model'),
        tRow(showWeb, (on) => togMod(setShowWeb, '/web-bridge/config', on, '__dmpSetWebEnabled', notifyWebChanged), '启用「联网搜索」（多引擎搜索抓取 + 低倍率摘要）', 'Enable Web Search (multi-engine search & summary)', () => requestOpenTab('web'), '前往配置联网搜索', 'Configure web search'),
        tRow(showTokenSaver, (on) => togMod(setShowTokenSaver, '/token-saver/config', on, '__dmpSetTokenSaverEnabled', notifyTokenSaverChanged), '启用「Token节省」（RTK / 折叠 / Repo Map / 记忆 / /compact）', 'Enable Token Saver (RTK / masking / Repo Map / memo / /compact)', () => requestOpenTab('tokensaver'), '前往配置 Token 节省', 'Configure Token Saver'),
        tRow(showRouting, (on) => togUi(setShowRouting, 'showRoutingTab', on, '__dmpSetRoutingEnabled'), '显示「路由」页签（智能路由 / 别名 / 保活 / 钩子 / 账号池 / 排空器）', 'Show the "Routing" tab (smart routing, aliases, keep-alive, pool)', () => requestOpenTab('routing'), '前往路由', 'Open Routing'),
        tRow(showGuard, (on) => togUi(setShowGuard, 'showGuardTab', on, '__dmpSetGuardEnabled'), '显示「成本安全」页签（预算 / 账单 / 归因 / 雷达 / 脱敏 / 注入护栏）', 'Show the "Cost & Guard" tab (budget, pricing, privacy, guards)', () => requestOpenTab('guard'), '前往成本安全', 'Open Cost & Guard'),
        tRow(showGateway, (on) => togUi(setShowGateway, 'showGatewayTab', on, '__dmpSetGatewayEnabled'), '显示「网关增强」页签（协议指标 / 同步 / 备份 / 云同步 / 局域网 / 通知）', 'Show the "Gateway" tab (protocols, sync, backup, LAN, alerts)', () => requestOpenTab('gateway'), '前往网关增强', 'Open Gateway'))
    }

    /* ───────── 品牌图标与错误边界 ───────── */
    const ICON_DATA_URL = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCIgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0Ij4KICA8ZGVmcz4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0iZyIgeDE9IjAiIHkxPSIwIiB4Mj0iMSIgeTI9IjEiPgogICAgICA8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiM1YjdjZmEiLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjM2I0YmM4Ii8+CiAgICA8L2xpbmVhckdyYWRpZW50PgogIDwvZGVmcz4KICA8cmVjdCB4PSIyIiB5PSIyIiB3aWR0aD0iNjAiIGhlaWdodD0iNjAiIHJ4PSIxNCIgZmlsbD0idXJsKCNnKSIvPgogIDxwYXRoIGQ9Ik0xOCAzOGwxMC0xMiA3IDggMTEtMTQiIGZpbGw9Im5vbmUiIHN0cm9rZT0iI2ZmZiIgc3Ryb2tlLXdpZHRoPSI0LjUiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPgogIDxjaXJjbGUgY3g9IjE4IiBjeT0iMzgiIHI9IjMuNSIgZmlsbD0iI2ZmZiIvPgogIDxjaXJjbGUgY3g9IjI4IiBjeT0iMjYiIHI9IjMuNSIgZmlsbD0iI2ZmZiIvPgogIDxjaXJjbGUgY3g9IjM1IiBjeT0iMzQiIHI9IjMuNSIgZmlsbD0iI2ZmZiIvPgogIDxjaXJjbGUgY3g9IjQ2IiBjeT0iMjAiIHI9IjMuNSIgZmlsbD0iI2ZmZiIvPgo8L3N2Zz4K'

    class SettingsBoundary extends React.Component {
      constructor (props) { super(props); this.state = { failed: false } }
      static getDerivedStateFromError () { return { failed: true } }
      render () {
        if (!this.state.failed) return this.props.children
        return h('div', { className: 'dmp-root', role: 'alert' },
          h('p', null, L('供应商设置页加载异常，其他页面不受影响。', 'Provider settings could not render.')),
          h('button', { className: 'dmp-btn', onClick: () => this.setState({ failed: false }) }, L('重试', 'Retry')))
      }
    }
    function SafeSettings () { return h(SettingsBoundary, null, h(SettingsSection)) }

    function SettingsSection () {
      const rootRef = useRef(null)
      const [tab, setTab] = useState('providers')
      const [detailId, setDetailId] = useState(() => consumeOpenProvider() || null)
      const [reloadKey, setReloadKey] = useState(0)
      const [showWaste, setShowWaste] = useState(true)
      const [showCodex, setShowCodex] = useState(true)
      const [showOrchestrator, setShowOrchestrator] = useState(true)
      const [showVision, setShowVision] = useState(true)
      const [showWeb, setShowWeb] = useState(true)
      const [showTokenSaver, setShowTokenSaver] = useState(true)
      const [showRouting, setShowRouting] = useState(true)
      const [showGuard, setShowGuard] = useState(true)
      const [showGateway, setShowGateway] = useState(true)
      const [backendVer, setBackendVer] = useState('')
      const [wide, setWide] = useState(() => {
        try { return window.localStorage?.getItem('dmp:wideLayout') !== '0' } catch { return true }
      })
      const toggleWide = () => {
        setWide((prev) => {
          const next = !prev
          try { window.localStorage?.setItem('dmp:wideLayout', next ? '1' : '0') } catch { /* ignore */ }
          return next
        })
      }

      useEffect(() => {
        if (!wide || typeof document === 'undefined' || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function' || !rootRef.current) return undefined
        const tagged = []
        const clearTags = () => {
          for (const el of tagged) {
            try { el.removeAttribute('data-dmp-widen') } catch { /* ignore */ }
          }
          tagged.length = 0
        }
        const applyWide = () => {
          clearTags()
          const rootEl = rootRef.current
          if (!rootEl || typeof rootEl.getBoundingClientRect !== 'function') return
          const rootRect = rootEl.getBoundingClientRect()
          if (rootRect.width <= 0) return
          // 宿主（如 DS Bot / DSH 0.4 新版设置窗）已提供充足宽度时不再改写宿主 DOM，防止误扩内层容器导致裁切
          if (rootRect.width >= 760) return
          const vw = window.innerWidth || 1280
          const vh = window.innerHeight || 800
          const targetW = Math.min(1140, Math.floor(vw * 0.92))
          const contentCandidates = []
          let dialogEl = null
          let el = rootEl.parentElement
          for (let hops = 0; el && hops < 18 && el !== document.body && el !== document.documentElement; hops++, el = el.parentElement) {
            if (el.id === 'root' || el.id === 'app') break
            const rect = el.getBoundingClientRect()
            if (rect.width >= vw * 0.96 && rect.height >= vh * 0.96) continue
            const cs = window.getComputedStyle(el)
            const maxW = cs && cs.maxWidth && cs.maxWidth.endsWith('px') ? parseFloat(cs.maxWidth) : NaN
            const parentRect = el.parentElement && typeof el.parentElement.getBoundingClientRect === 'function'
              ? el.parentElement.getBoundingClientRect()
              : null
            const isTopModalChild = !!(parentRect && parentRect.width >= vw * 0.94 && parentRect.height >= vh * 0.94)
            const isDialog = rect.width >= 520 && rect.width < targetW && rect.height >= 360 && (
              el.getAttribute('role') === 'dialog' ||
              el.getAttribute('aria-modal') === 'true' ||
              isTopModalChild
            )
            if (isDialog) {
              dialogEl = el
              break
            }
            if (Number.isFinite(maxW) && maxW > 0 && maxW < 1000 && rect.width <= rootRect.width + 160) {
              contentCandidates.push(el)
            }
          }
          if (dialogEl) {
            dialogEl.setAttribute('data-dmp-widen', 'dialog')
            tagged.push(dialogEl)
          }
          for (const c of contentCandidates) {
            c.setAttribute('data-dmp-widen', 'content')
            tagged.push(c)
          }
          if (tagged.length) {
            const afterRoot = rootEl.getBoundingClientRect()
            const boundRight = dialogEl ? dialogEl.getBoundingClientRect().right : vw
            if (afterRoot.right > Math.min(boundRight, vw) + 2 || afterRoot.left < -2) {
              clearTags()
            }
          }
        }
        applyWide()
        const timer = setTimeout(applyWide, 80)
        window.addEventListener('resize', applyWide)
        return () => {
          clearTimeout(timer)
          window.removeEventListener('resize', applyWide)
          clearTags()
        }
      }, [wide])

      useEffect(() => {
        ensureCss()
        const visSet = { codex: setShowCodex, orchestrator: setShowOrchestrator, vision: setShowVision, web: setShowWeb, tokensaver: setShowTokenSaver, routing: setShowRouting, guard: setShowGuard, gateway: setShowGateway }
        const onOpenReq = (req) => {
          if (req && typeof req === 'object') {
            if (req.provider) { setDetailId(req.provider); openRequest.provider = '' }
            else if (req.tab) { setDetailId(null); visSet[req.tab]?.(true); setTab(req.tab); openRequest.tab = '' }
          } else if (typeof req === 'string' && req) {
            setDetailId(req); openRequest.provider = ''
          }
        }
        openListeners.add(onOpenReq)
        const pending = consumeOpenProvider()
        const pendingTab = consumeOpenTab()
        if (pending) setDetailId(pending)
        else if (pendingTab) { visSet[pendingTab]?.(true); setTab(pendingTab) }
        api('GET', '/credit/current').then((r) => {
          setShowWaste(!r || r.showWasteTab !== false)
          setShowCodex(!r || r.showCodexTab !== false)
          setShowRouting(!r || r.showRoutingTab !== false)
          setShowGuard(!r || r.showGuardTab !== false)
          setShowGateway(!r || r.showGatewayTab !== false)
        }).catch(() => {})
        for (const [ep2, set] of [['/orchestrator/config', setShowOrchestrator], ['/vision-bridge/config', setShowVision], ['/web-bridge/config', setShowWeb], ['/token-saver/config', setShowTokenSaver]]) {
          api('GET', ep2).then((r) => set(r?.config?.enabled !== false)).catch(() => {})
        }
        api('GET', '/overview').then((r) => setBackendVer(r?.backendVersion || 'old')).catch(() => {})
        const bindVis = (k, nFn) => (on) => { visSet[k](!!on); if (!on) setTab((c) => (c === k ? 'providers' : c)); nFn?.(!!on) }
        window.__dmpHideWaste = (hide) => setShowWaste(!hide)
        window.__dmpSetCodexEnabled = bindVis('codex')
        window.__dmpSetOrchestratorEnabled = bindVis('orchestrator', notifyOrchestratorChanged)
        window.__dmpSetVisionEnabled = bindVis('vision', notifyVisionChanged)
        window.__dmpSetWebEnabled = bindVis('web', notifyWebChanged)
        window.__dmpSetTokenSaverEnabled = bindVis('tokensaver', notifyTokenSaverChanged)
        window.__dmpSetRoutingEnabled = bindVis('routing')
        window.__dmpSetGuardEnabled = bindVis('guard')
        window.__dmpSetGatewayEnabled = bindVis('gateway')
        return () => {
          openListeners.delete(onOpenReq)
          for (const k of ['__dmpHideWaste', '__dmpSetCodexEnabled', '__dmpSetOrchestratorEnabled', '__dmpSetVisionEnabled', '__dmpSetWebEnabled', '__dmpSetTokenSaverEnabled', '__dmpSetRoutingEnabled', '__dmpSetGuardEnabled', '__dmpSetGatewayEnabled']) {
            try { delete window[k] } catch { /* ignore */ }
          }
        }
      }, [])

      const visMap = { credit: showWaste, codex: showCodex, orchestrator: showOrchestrator, vision: showVision, web: showWeb, tokensaver: showTokenSaver, routing: showRouting, guard: showGuard, gateway: showGateway }
      const tabs = [
        ['providers', L('提供商', 'Providers')],
        ['third', L('第三方添加', 'Add provider')],
        ['checkin', L('签到与自动化', 'Check-in & Auto')],
        ['usage', L('用量', 'Usage')],
        ['credit', L('减少积分浪费', 'Save credits')],
        ['codex', L('外部工具接入', 'External Tools')],
        ['orchestrator', L('双模型编排', 'Orchestrator')],
        ['vision', L('视觉桥接', 'Vision Bridge')],
        ['web', L('联网搜索', 'Web Search')],
        ['tokensaver', L('Token节省', 'Token Saver')],
        ['routing', L('路由', 'Routing')],
        ['guard', L('成本安全', 'Cost & Guard')],
        ['gateway', L('网关增强', 'Gateway')],
        ['diag', L('诊断', 'Diagnostics')],
      ].filter(([k]) => (k !== 'codex' || showCodex) && visMap[k] !== false)

      const cmpSemver = (a, b) => {
        if (a === 'old') return -1
        if (b === 'old') return 1
        const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0)
        const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0)
        const len = Math.max(pa.length, pb.length)
        for (let i = 0; i < len; i++) {
          const d = (pa[i] || 0) - (pb[i] || 0)
          if (d !== 0) return d < 0 ? -1 : 1
        }
        return 0
      }
      const verCmp = backendVer && backendVer !== PLUGIN_VERSION ? cmpSemver(backendVer, PLUGIN_VERSION) : 0
      const verMismatch = verCmp !== 0
      return h('div', { ref: rootRef, className: 'dmp-root' + (wide ? ' dmp-wide' : '') },
        h('div', { className: 'dmp-head' },
          h('div', { className: 'dmp-title' },
            'dsh-model-providers',
            h('span', { className: 'dmp-sub', style: { marginLeft: 8, fontWeight: 400 } }, 'v' + PLUGIN_VERSION)),
          h('div', { className: 'dmp-grow' }),
          h('button', {
            type: 'button',
            className: 'dmp-btn',
            title: wide ? L('恢复默认窗口宽度', 'Restore default window width') : L('加宽设置窗口以完整显示表格', 'Widen settings window to fit full table'),
            onClick: toggleWide,
          }, wide ? L('紧凑窗口', 'Compact') : L('宽屏窗口', 'Wide view')),
          h('button', { className: 'dmp-btn', onClick: () => setReloadKey((k) => k + 1) }, L('刷新数据', 'Reload'))),
        verMismatch ? h('div', { className: 'dmp-alert warn', style: { marginTop: 0, marginBottom: 10 } },
          verCmp > 0
            ? L(
              `检测到界面缓存仍是旧版本（v${PLUGIN_VERSION}），后端服务已是 v${backendVer}；请按 Ctrl+Shift+R 强制刷新页面。`,
              `UI cache is still v${PLUGIN_VERSION} while backend is v${backendVer}; press Ctrl+Shift+R to hard-refresh.`,
            )
            : L(
              `检测到后端服务仍在运行旧版本（${backendVer === 'old' ? '<1.6.7' : 'v' + backendVer}），当前界面已是 v${PLUGIN_VERSION}；请完全退出并重新启动 DSH（仅按 Ctrl+Shift+R 刷新页面不会重启后端）。`,
              `Backend is still running ${backendVer === 'old' ? '<1.6.7' : 'v' + backendVer} while UI is v${PLUGIN_VERSION}; please fully restart DSH.`,
            )) : null,
        detailId
          ? h(Detail, { key: detailId + ':' + reloadKey, id: detailId, onBack: () => { setDetailId(null); setReloadKey((k) => k + 1) }, onOpen: (pid) => setDetailId(pid) })
          : h(React.Fragment, null,
            h('div', { className: 'dmp-tabs' }, tabs.map(([k, lb]) => h('button', { key: k, className: 'dmp-tab' + (tab === k ? ' on' : ''), onClick: () => setTab(k) }, lb))),
            tab === 'providers' ? h(ProvidersTab, { onOpen: (pid) => setDetailId(pid), reloadKey }) : null,
            tab === 'third' ? h(ThirdPartyTab, { onOpen: (pid) => setDetailId(pid), reloadKey }) : null,
            tab === 'checkin' ? h(CheckinTab, { key: reloadKey }) : null,
            tab === 'usage' ? h(UsageTab, { key: reloadKey }) : null,
            tab === 'credit' ? h(CreditTab, { key: reloadKey }) : null,
            tab === 'codex' ? h(CodexTab, { key: reloadKey }) : null,
            tab === 'orchestrator' ? h(OrchestratorTab, { key: reloadKey }) : null,
            tab === 'vision' ? h(VisionBridgeTab, { key: reloadKey }) : null,
            tab === 'web' ? h(WebBridgeTab, { key: reloadKey }) : null,
            tab === 'tokensaver' ? h(TokenSaverTab, { key: reloadKey }) : null,
            tab === 'routing' ? h(RoutingTab, { key: reloadKey }) : null,
            tab === 'guard' ? h(GuardTab, { key: reloadKey }) : null,
            tab === 'gateway' ? h(GatewayExtTab, { key: reloadKey }) : null,
            tab === 'diag' ? h(DiagTab, { key: reloadKey }) : null),
        h(GlobalTipCard))
    }

    /* ───────── 输入框两侧胶囊：模型与倍率（左）、剩余积分（右） ───────── */
    function modelMultiplier (m) {
      if (!m || typeof m !== 'object') return null
      for (const k of ['creditMultiplier', 'multiplier', 'priceMultiplier', 'rateMultiplier', 'billingMultiplier', 'creditRate', 'rate']) {
        const v = m[k]
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
      }
      return null
    }
    const liveSelection = { provider: '', model: '', updatedAt: 0 }
    function reportActiveModelSelection (providerId, modelId) {
      const p = String(providerId || '').trim()
      const m = String(modelId || '').trim()
      if (!p && !m) return
      if (liveSelection.provider === p && liveSelection.model === m) return
      liveSelection.provider = p
      liveSelection.model = m
      liveSelection.updatedAt = Date.now()
      try {
        window.dispatchEvent(new CustomEvent('dmp:active-model-changed', { detail: { provider: p, model: m } }))
      } catch { /* ignore */ }
    }
    function ModelBadge (props) {
      const model = (props && props.model) || {}
      const provider = (props && props.provider) || {}
      const placement = String((props && props.placement) || '').toLowerCase()
      const isMenu = placement === 'menu'
      const isPickerItem = isMenu || placement === 'option' || placement === 'item' || placement === 'list' || placement === 'picker'
      const livePid = provider.id || provider.provider || ''
      const liveMid = model.id || model.model || ''
      useEffect(() => {
        if (!isPickerItem && (livePid || liveMid)) reportActiveModelSelection(livePid, liveMid)
      }, [isPickerItem, livePid, liveMid])
      if (isMenu) return null
      const name = model.name || model.label || model.id || ''
      if (!name) return null
      const mult = modelMultiplier(model)
      return h('span', { className: 'dmp-chip', title: (provider.name || '') + ' · ' + name + (mult ? ' ×' + mult : '') },
        h('span', null, name),
        mult ? h('span', { className: 'dmp-chip-x' }, ' ×' + mult) : null)
    }
    let _cachedModelEl = null
    function readModelText () {
      try {
        if (_cachedModelEl && _cachedModelEl.isConnected) {
          const ct = (_cachedModelEl.textContent || '').trim()
          if (ct && ct.length <= 90) return ct
        }
        const direct = document.querySelector('[class*="triggerLabel"],[class*="triggerText"],[class*="modelTrigger"],[class*="modelName"]')
        if (direct) {
          const t = (direct.textContent || '').trim()
          if (t) { _cachedModelEl = direct; return t }
        }
        // 仅扫描按钮控件，避免在长对话里每秒遍历上万个 div/span 造成卡顿
        const buttons = document.querySelectorAll('button,[role="button"]')
        let best = ''
        let bestEl = null
        for (const el of buttons) {
          const t = (el.textContent || '').trim()
          if (!t || t.length > 90) continue
          if (/[·|]\s*[x×]\s*0?\.\d+/.test(t) || /[·|]\s*\d+(?:\.\d+)?\s*[x×]/i.test(t) || /^[^·|\n]{2,40}\s*·\s*[x×]/.test(t)) {
            if (!best || t.length < best.length) { best = t; bestEl = el }
          }
        }
        _cachedModelEl = bestEl
        return best
      } catch { return '' }
    }
    function ModelRateChip () {
      const [text, setText] = useState(() => readModelText())
      useEffect(() => {
        const tick = () => { if (!isPageHidden()) setText(readModelText() || '') }
        const onVis = () => { if (!isPageHidden()) setText(readModelText() || '') }
        tick()
        const t = setInterval(tick, 15000)
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('visibilitychange', onVis)
        }
        return () => {
          clearInterval(t)
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('visibilitychange', onVis)
          }
        }
      }, [])
      if (!text) return null
      const parts = text.split(/\s*·\s*/).filter(Boolean)
      const name = parts[0] || text
      const rate = parts.slice(1).join(' · ')
      return h('span', { className: 'dmp-chip', title: text },
        h('span', null, name.replace(/\s+/g, ' ').slice(0, 42)),
        rate ? h('span', { className: 'dmp-chip-x' }, ' ' + rate) : null)
    }
    function readCurrentSessionId () {
      try {
        const v = JSON.parse(localStorage.getItem('dsh.sessions.current') || '{}')
        return String(v.sessionId || '').trim()
      } catch {
        return ''
      }
    }
    function OrchestratorChipBody ({ sessionIdProp, slot }) {
      ensureCss()
      const [status, setStatus] = useState(null)
      const [open, setOpen] = useState(false)
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const wrapRef = useRef(null)
      const reqSeq = useRef(0)

      const resolveSid = useCallback(() => String(sessionIdProp || readCurrentSessionId() || '').trim(), [sessionIdProp])

      const load = useCallback(() => {
        const sid = resolveSid()
        const seq = ++reqSeq.current
        const qs = sid ? '?session=' + encodeURIComponent(sid) : ''
        return api('GET', '/orchestrator/status' + qs).then((res) => {
          if (seq === reqSeq.current) setStatus(res)
        }).catch(() => {
          if (seq === reqSeq.current) setStatus((prev) => prev || { enabled: false })
        })
      }, [resolveSid])

      useEffect(() => {
        void load()
        const unsubSse = typeof subscribeDmpEvents === 'function'
          ? subscribeDmpEvents(['trace'], () => { if (!isPageHidden()) void load() })
          : () => {}
        const onChanged = () => { void load() }
        const onVis = () => { if (!isPageHidden()) void load() }
        window.addEventListener('dmp:orchestrator-changed', onChanged)
        window.addEventListener('focus', onChanged)
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('visibilitychange', onVis)
        }
        return () => {
          unsubSse()
          window.removeEventListener('dmp:orchestrator-changed', onChanged)
          window.removeEventListener('focus', onChanged)
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('visibilitychange', onVis)
          }
          reqSeq.current++
        }
      }, [load])

      const wantPos = status?.chipPosition === 'left' ? 'left' : 'right'
      const showChip = status?.showChip !== false
      const slotMatch = !slot || wantPos === slot

      useEffect(() => {
        // 未启用、隐藏胶囊或非当前激活槽位时不启动后台轮询定时器；启用后经 SSE 实时驱动，仅保留 10s 兜底轮询
        if (!status || status.enabled !== true || !showChip || !slotMatch) return undefined
        const timer = setInterval(() => { if (!isPageHidden()) void load() }, 10000)
        return () => clearInterval(timer)
      }, [status && status.enabled === true, showChip, slotMatch, load])

      useEffect(() => {
        if (!open) return undefined
        void load()
        const onDoc = (e) => { if (wrapRef.current && typeof wrapRef.current.contains === 'function' && !wrapRef.current.contains(e.target)) setOpen(false) }
        const onEsc = (e) => { if (e.key === 'Escape') setOpen(false) }
        document.addEventListener('mousedown', onDoc)
        window.addEventListener('keydown', onEsc)
        return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onEsc) }
      }, [open, load])

      if (!status || status.enabled !== true || !showChip || !slotMatch) return null

      const sess = status.session || {}
      const presets = Array.isArray(status.presets) ? status.presets : []
      const activePreset = presets.find((p) => p.id === (sess.presetId || status.activePresetId)) || presets[0] || null
      const active = sess.active === true
      const phase = sess.phase === 'execute' ? 'execute' : 'plan'
      const configured = sess.configured === true

      const updateSession = async (patch) => {
        const sid = resolveSid()
        if (!sid) {
          setErr(L('当前未检测到会话 ID，请先发送一条消息或切换会话。', 'No active session ID detected.'))
          return
        }
        const seq = ++reqSeq.current
        setBusy(true); setErr('')
        try {
          const res = await api('POST', '/orchestrator/session', { sessionId: sid, ...patch })
          if (seq === reqSeq.current) setStatus(res)
        } catch (e) {
          if (seq === reqSeq.current) setErr(e?.message || L('切换编排状态失败', 'Failed to update orchestrator state'))
        } finally {
          setBusy(false)
        }
      }

      const moveChip = async (nextPos) => {
        ++reqSeq.current
        setBusy(true); setErr('')
        try {
          await api('POST', '/orchestrator/config', { chipPosition: nextPos })
          setOpen(false)
          notifyOrchestratorChanged(true)
        } catch (e) {
          setErr(e?.message || L('调整开关位置失败', 'Failed to move toggle'))
        } finally {
          setBusy(false)
        }
      }

      const shortEpLabel = (ep, label) => {
        if (label) return label
        if (!ep?.provider || !ep?.model) return L('未配置', 'Unconfigured')
        const bare = String(ep.provider).replace(/^dsh-model-/i, '')
        const m = String(ep.model)
        return m.startsWith(bare + '/') ? m.slice(bare.length + 1) : m
      }

      const pName = shortEpLabel(activePreset?.planner, activePreset?.plannerLabel)
      const eName = shortEpLabel(activePreset?.executor, activePreset?.executorLabel)
      const pRate = activePreset?.plannerRate || ''
      const eRate = activePreset?.executorRate || ''
      const pEffort = activePreset?.planner?.effort || ''
      const eEffort = activePreset?.executor?.effort || ''
      const hasWarning = active && (!configured || Boolean(sess.lastWarning))
      const isReview = active && !hasWarning && phase === 'plan' && (Boolean(sess.reviewReason) || Number(sess.replanCount || 0) > 0)
      const isWarn = hasWarning || isReview
      const stateCls = !active ? '' : (isWarn ? ' dmp-chip-orch-warn' : (phase === 'execute' ? ' dmp-chip-orch-exec' : ' dmp-chip-orch-plan'))
      const tagCls = !active ? '' : (isWarn ? 'warn' : (phase === 'execute' ? 'ok' : 'accent'))
      const isQaDirect = active && !hasWarning && phase === 'execute' && sess.reviewReason === 'qa-direct'
      const tagText = !active
        ? L('未开启', 'Off')
        : (!configured
          ? L('未配置', 'Setup')
          : (sess.lastWarning
            ? L('告警', 'Warn')
            : (isReview
              ? L('复核', 'Review')
              : (isQaDirect
                ? L('直答', 'QA')
                : (phase === 'execute' ? L('执行', 'Exec') : L('规划', 'Plan'))))))
      const chipText = L('编排', 'Orch')
      const chipCls = 'dmp-chip dmp-chip-sub dmp-chip-btn' + stateCls
      const popCls = 'dmp-pop dmp-creditcard' + ((slot === 'left' || (!slot && wantPos === 'left')) ? ' dmp-pop-left' : '')
      const tipText = activePreset
        ? L(`双模型编排（${activePreset.name} · ${tagText}）：${pName} → ${eName}`, `Orchestrator (${activePreset.name} · ${tagText}): ${pName} → ${eName}`)
        : L(`切换双模型编排（${tagText}）`, `Toggle Dual-Model Orchestrator (${tagText})`)

      const pop = open ? h('div', { className: popCls },
        h('div', { className: 'dmp-credit-head' },
          h(OrchIcon),
          h('span', { className: 'dmp-credit-title' }, L('双模型编排', 'Orchestrator')),
          h('span', { className: 'dmp-tag ' + tagCls }, tagText),
          h('span', { className: 'dmp-grow' }),
          h(Switch, { on: active, onClick: () => { if (!busy) void updateSession({ active: !active }) } })),
        presets.length ? h('div', { style: { marginBottom: 6 } },
          h('select', {
            className: 'dmp-select',
            value: activePreset?.id || '',
            disabled: busy,
            onChange: (e) => void updateSession({ presetId: e.target.value }),
          }, presets.map((p) => h('option', { key: p.id, value: p.id }, p.name)))) : null,
        h('div', { className: 'dmp-orch-pipe' },
          h('div', { className: 'dmp-orch-pipe-box plan' + (active && phase === 'plan' ? ' now' : '') },
            h('span', { className: 'dmp-orch-pipe-role' }, L('规划 · Plan', 'Plan')),
            h('span', { className: 'dmp-orch-pipe-model', title: pName }, pName),
            h('span', { className: 'dmp-orch-pipe-meta' }, [pRate, pEffort ? effortDisplayLabel(pEffort) : ''].filter(Boolean).join(' · ') || L('默认档位', 'Default'))),
          h('span', { className: 'dmp-orch-pipe-arrow' }, '→'),
          h('div', { className: 'dmp-orch-pipe-box exec' + (active && phase === 'execute' ? ' now' : '') },
            h('span', { className: 'dmp-orch-pipe-role' }, L('执行 · Exec', 'Exec')),
            h('span', { className: 'dmp-orch-pipe-model', title: eName }, eName),
            h('span', { className: 'dmp-orch-pipe-meta' }, [eRate, eEffort ? effortDisplayLabel(eEffort) : ''].filter(Boolean).join(' · ') || L('默认档位', 'Default')))),
        active ? h('div', { className: 'dmp-credit-sub', style: { marginLeft: 2, marginTop: 4 } },
          L(`已执行 ${sess.execSteps || 0} 步 · 重规划 ${sess.replanCount || 0}/${sess.maxReplans || 0}`,
            `Steps ${sess.execSteps || 0} · Replans ${sess.replanCount || 0}/${sess.maxReplans || 0}`)) : null,
        sess.lastWarning ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2 } }, sess.lastWarning) : null,
        !configured ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2 } }, L('请先配置规划模型与执行模型。', 'Configure Planner and Executor models first.')) : null,
        err ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2, color: '#dc2626' } }, err) : null,
        h('div', { className: 'dmp-credit-foot', style: { flexWrap: 'wrap' } },
          h('button', { ...SB, onClick: () => { setOpen(false); requestOpenTab('orchestrator') } }, L('配置模型', 'Configure')),
          h('button', { ...SB, disabled: busy, onClick: () => void moveChip(wantPos === 'left' ? 'right' : 'left') },
            wantPos === 'left' ? L('移到右侧', 'Move right') : L('移到左侧', 'Move left')),
          active && phase === 'execute'
            ? h('button', { ...SB, disabled: busy, onClick: () => void updateSession({ resetPhase: true }) }, L('回到规划', 'Back to Plan'))
            : null)) : null

      return h('span', { ref: wrapRef, className: 'dmp-chip-wrap' },
        h('button', {
          type: 'button',
          className: chipCls,
          title: tipText,
          onClick: () => setOpen((v) => !v),
        }, h(OrchIcon), h('span', { className: 'dmp-chip-dot' }), h('span', null, chipText)),
        pop)
    }
    function OrchestratorChipWithHook ({ useSession, sessionIdProp, slot }) {
      const sid = useSession((s) => (s && (s.id || s.sessionId)) || '')
      return h(OrchestratorChipBody, { sessionIdProp: sid || sessionIdProp || '', slot })
    }
    function OrchestratorChip (props) {
      const slot = props && props.slot ? props.slot : ''
      if (props && typeof props.useSession === 'function') {
        return h(OrchestratorChipWithHook, { useSession: props.useSession, sessionIdProp: props.sessionId || '', slot })
      }
      return h(OrchestratorChipBody, { sessionIdProp: (props && props.sessionId) || '', slot })
    }
    function OrchestratorChipRight (props) {
      return h(OrchestratorChip, { ...(props || {}), slot: 'right' })
    }
    function OrchestratorChipLeft (props) {
      return h(OrchestratorChip, { ...(props || {}), slot: 'left' })
    }

    function VisionIcon () {
      return h('svg', {
        width: 13,
        height: 13,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: { flex: 'none', display: 'block' },
      },
        h('path', { d: 'M1.5 8s2.6-4.5 6.5-4.5S14.5 8 14.5 8s-2.6 4.5-6.5 4.5S1.5 8 1.5 8Z' }),
        h('circle', { cx: 8, cy: 8, r: 2 }))
    }

    function VisionChipBody ({ slot }) {
      ensureCss()
      const [status, setStatus] = useState(null)
      const [models, setModels] = useState([])
      const [open, setOpen] = useState(false)
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const wrapRef = useRef(null)
      const reqSeq = useRef(0)

      const load = useCallback((withModels = false) => {
        const seq = ++reqSeq.current
        const pCfg = api('GET', '/vision-bridge/config')
        const pMod = withModels ? api('GET', '/vision-bridge/models').catch(() => ({ models: [] })) : Promise.resolve(null)
        return Promise.all([pCfg, pMod]).then(([res, cat]) => {
          if (seq !== reqSeq.current) return
          setStatus(res)
          if (cat && Array.isArray(cat.models)) setModels(cat.models)
        }).catch(() => {
          if (seq === reqSeq.current) setStatus((prev) => prev || { config: { enabled: false } })
        })
      }, [])

      useEffect(() => {
        void load(false)
        const onChanged = () => { void load(false) }
        const onVis = () => { if (!isPageHidden()) void load(false) }
        window.addEventListener('dmp:vision-changed', onChanged)
        window.addEventListener('focus', onChanged)
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('visibilitychange', onVis)
        }
        return () => {
          window.removeEventListener('dmp:vision-changed', onChanged)
          window.removeEventListener('focus', onChanged)
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('visibilitychange', onVis)
          }
          reqSeq.current++
        }
      }, [load])

      const cfg = status?.config || null
      const wantPos = cfg?.chipPosition === 'left' ? 'left' : 'right'
      const showChip = cfg?.showChip !== false
      const slotMatch = !slot || wantPos === slot

      useEffect(() => {
        if (!open) return undefined
        void load(true)
        const onDoc = (e) => { if (wrapRef.current && typeof wrapRef.current.contains === 'function' && !wrapRef.current.contains(e.target)) setOpen(false) }
        const onEsc = (e) => { if (e.key === 'Escape') setOpen(false) }
        document.addEventListener('mousedown', onDoc)
        window.addEventListener('keydown', onEsc)
        return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onEsc) }
      }, [open, load])

      if (!cfg || cfg.enabled !== true || !showChip || !slotMatch) return null

      const presets = Array.isArray(cfg.presets) ? cfg.presets : []
      const activePreset = presets.find((p) => p.id === cfg.activePresetId) || presets[0] || null
      const active = cfg.active !== false
      const mode = cfg.mode === 'always' ? 'always' : 'auto'
      const readyEngines = (Array.isArray(status?.engines) ? status.engines : []).filter((e) => e && e.enabled && e.ready)
      const configured = Boolean(cfg.primaryFastModel || cfg.primaryDeepModel || cfg.primaryModel || cfg.fallbackModel || readyEngines.length)
      const st = status?.stats || {}
      const degraded = Array.isArray(status?.degradedModels) ? status.degradedModels : []

      const patchConfig = async (patch, closeAfter = false) => {
        ++reqSeq.current
        setBusy(true); setErr('')
        try {
          const res = await api('POST', '/vision-bridge/config', patch)
          setStatus(res)
          if (closeAfter) setOpen(false)
          notifyVisionChanged(res?.config?.enabled === true)
        } catch (e) {
          setErr(e?.message || L('更新视觉桥接状态失败', 'Failed to update vision bridge'))
        } finally {
          setBusy(false)
        }
      }

      const shortInfo = (id) => {
        if (!id) return { name: L('未配置', 'Unconfigured'), meta: '' }
        const hit = models.find((m) => m.id === id)
        if (!hit) {
          const bare = String(id).includes('/') ? String(id).split('/').slice(1).join('/') : String(id)
          return { name: bare, meta: '' }
        }
        const mc = classifyVisionModel(hit)
        const meta = [mc?.rateLabel || '', mc?.ctxLabel || ''].filter(Boolean).join(' · ')
        return { name: mc?.shortName || hit.name || id, meta }
      }

      const fastInfo = shortInfo(cfg.primaryFastModel || cfg.primaryModel)
      const deepInfo = shortInfo(cfg.primaryDeepModel)
      const fInfo = shortInfo(cfg.fallbackModel)
      const chipText = L('识图', 'Vision')
      const chipCls = 'dmp-chip dmp-chip-sub dmp-chip-btn' + (active ? (degraded.length ? ' dmp-chip-orch-warn' : (mode === 'always' ? ' dmp-chip-orch-exec' : ' dmp-chip-orch-plan')) : '')
      const popCls = 'dmp-pop dmp-creditcard' + ((slot === 'left' || (!slot && wantPos === 'left')) ? ' dmp-pop-left' : '')
      const tipText = activePreset
        ? L(`视觉桥接（${activePreset.name}）：粗 ${fastInfo.name} · 细 ${deepInfo.name} → 备 ${fInfo.name}`, `Vision Bridge (${activePreset.name}): F ${fastInfo.name} · D ${deepInfo.name} → B ${fInfo.name}`)
        : L('切换视觉桥接（让纯文本模型识图）', 'Toggle Vision Bridge')

      const pop = open ? h('div', { className: popCls },
        h('div', { className: 'dmp-credit-head' },
          h(VisionIcon),
          h('span', { className: 'dmp-credit-title' }, L('视觉桥接', 'Vision Bridge')),
          h('span', { className: 'dmp-tag ' + (!active ? '' : (degraded.length ? 'warn' : (mode === 'always' ? 'ok' : 'accent'))) },
            !active ? L('已暂停', 'Off') : (degraded.length ? L('备用接管', 'Fallback') : (mode === 'always' ? L('强制', 'Always') : L('自动', 'Auto')))),
          h('span', { className: 'dmp-grow' }),
          h(Switch, { on: active, onClick: () => { if (!busy) void patchConfig({ active: !active }) } })),
        presets.length ? h('div', { style: { marginBottom: 6 } },
          h('select', {
            className: 'dmp-select',
            value: activePreset?.id || '',
            disabled: busy,
            onChange: (e) => void patchConfig({ activePresetId: e.target.value }),
          }, presets.map((p) => h('option', { key: p.id, value: p.id }, p.name)))) : null,
        h('div', { className: 'dmp-orch-pipe' },
          h('div', { className: 'dmp-orch-pipe-box plan' + (active && !degraded.length ? ' now' : '') },
            h('span', { className: 'dmp-orch-pipe-role' }, L('主用 · 粗读 / 细读', 'Primary · F / D')),
            h('span', { className: 'dmp-orch-pipe-model', title: cfg.primaryFastModel || cfg.primaryModel || '' }, L(`粗：${fastInfo.name}`, `F: ${fastInfo.name}`)),
            h('span', { className: 'dmp-orch-pipe-meta', title: cfg.primaryDeepModel || '' }, L(`细：${deepInfo.name}`, `D: ${deepInfo.name}`))),
          h('span', { className: 'dmp-orch-pipe-arrow' }, '→'),
          h('div', { className: 'dmp-orch-pipe-box exec' + (active && degraded.length ? ' now' : '') },
            h('span', { className: 'dmp-orch-pipe-role' }, L('备用 · 秒切', 'Fallback')),
            h('span', { className: 'dmp-orch-pipe-model', title: cfg.fallbackModel || '' }, fInfo.name),
            h('span', { className: 'dmp-orch-pipe-meta' }, fInfo.meta || L('自动接管', 'Failover')))),
        degraded.length ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2, color: '#d97706' } },
          L(`主用暂不可用（${degraded[0].model} 冷却 ${degraded[0].remainingSec}s），正由备用接管。`, `Primary cooling down (${degraded[0].remainingSec}s); fallback active.`)) : null,
        h('div', { className: 'dmp-inline', style: { gap: 6, marginTop: 6, alignItems: 'center' } },
          h('div', { className: 'dmp-seg-group' },
            h('button', {
              type: 'button',
              className: 'dmp-seg-btn' + (mode === 'auto' ? ' on' : ''),
              disabled: busy,
              onClick: () => { if (mode !== 'auto') void patchConfig({ mode: 'auto' }) },
            }, L('自动', 'Auto')),
            h('button', {
              type: 'button',
              className: 'dmp-seg-btn' + (mode === 'always' ? ' on exec' : ''),
              disabled: busy,
              onClick: () => { if (mode !== 'always') void patchConfig({ mode: 'always' }) },
            }, L('强制', 'Always'))),
          h('span', { className: 'dmp-grow' }),
          h('span', { className: 'dmp-credit-sub', style: { margin: 0 } },
            L(`粗 ${st.fastCalls || 0} · 细 ${st.deepCalls || 0} · 兜底 ${st.fallbacks || 0} · 命中 ${st.cacheHits || 0}`, `F ${st.fastCalls || 0} · D ${st.deepCalls || 0} · FB ${st.fallbacks || 0} · H ${st.cacheHits || 0}`))),
        !configured ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2 } }, L('请先配置主视觉模型。', 'Configure Primary VLM first.')) : null,
        err ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2, color: '#dc2626' } }, err) : null,
        h('div', { className: 'dmp-credit-foot', style: { flexWrap: 'wrap' } },
          h('button', { ...SB, onClick: () => { setOpen(false); requestOpenTab('vision') } }, L('配置模型', 'Configure')),
          h('button', { ...SB, disabled: busy, onClick: () => void patchConfig({ chipPosition: wantPos === 'left' ? 'right' : 'left' }, true) },
            wantPos === 'left' ? L('移到右侧', 'Move right') : L('移到左侧', 'Move left')))) : null

      return h('span', { ref: wrapRef, className: 'dmp-chip-wrap' },
        h('button', {
          type: 'button',
          className: chipCls,
          title: tipText,
          onClick: () => setOpen((v) => !v),
        }, h(VisionIcon), h('span', { className: 'dmp-chip-dot' }), h('span', null, chipText)),
        pop)
    }
    function VisionChipRight (props) {
      return h(VisionChipBody, { ...(props || {}), slot: 'right' })
    }
    function VisionChipLeft (props) {
      return h(VisionChipBody, { ...(props || {}), slot: 'left' })
    }

    function WebIcon () {
      return h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', style: { flex: 'none' } },
        h('circle', { cx: 8, cy: 8, r: 6.2 }),
        h('path', { d: 'M1.8 8h12.4M8 1.8c1.8 2 1.8 10.4 0 12.4M8 1.8c-1.8 2-1.8 10.4 0 12.4' }))
    }

    function WebBridgeChipBody ({ slot }) {
      ensureCss()
      const [status, setStatus] = useState(null)
      const [open, setOpen] = useState(false)
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const wrapRef = useRef(null)
      const reqSeq = useRef(0)

      const load = useCallback(() => {
        const seq = ++reqSeq.current
        return api('GET', '/web-bridge/config').then((res) => {
          if (seq === reqSeq.current) setStatus(res)
        }).catch(() => {
          if (seq === reqSeq.current) setStatus((prev) => prev || { config: { enabled: false } })
        })
      }, [])

      useEffect(() => {
        void load()
        const onChanged = () => { void load() }
        const onVis = () => { if (!isPageHidden()) void load() }
        window.addEventListener('dmp:web-changed', onChanged)
        window.addEventListener('focus', onChanged)
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('visibilitychange', onVis)
        }
        return () => {
          window.removeEventListener('dmp:web-changed', onChanged)
          window.removeEventListener('focus', onChanged)
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('visibilitychange', onVis)
          }
          reqSeq.current++
        }
      }, [load])

      const cfg = status?.config || null
      const wantPos = cfg?.chipPosition === 'left' ? 'left' : 'right'
      const showChip = cfg?.showChip !== false
      const slotMatch = !slot || wantPos === slot

      useEffect(() => {
        if (!open) return undefined
        void load()
        const onDoc = (e) => { if (wrapRef.current && typeof wrapRef.current.contains === 'function' && !wrapRef.current.contains(e.target)) setOpen(false) }
        const onEsc = (e) => { if (e.key === 'Escape') setOpen(false) }
        document.addEventListener('mousedown', onDoc)
        window.addEventListener('keydown', onEsc)
        return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onEsc) }
      }, [open, load])

      if (!cfg || cfg.enabled !== true || !showChip || !slotMatch) return null

      const active = cfg.active !== false
      const summaryMode = cfg.summaryMode || 'auto'
      const st = status?.stats || {}

      const patchConfig = async (patch, closeAfter = false) => {
        ++reqSeq.current
        setBusy(true); setErr('')
        try {
          const res = await api('POST', '/web-bridge/config', patch)
          setStatus(res)
          if (closeAfter) setOpen(false)
          notifyWebChanged(res?.config?.enabled === true)
        } catch (e) {
          setErr(e?.message || L('更新联网搜索状态失败', 'Failed to update web search'))
        } finally {
          setBusy(false)
        }
      }

      const chipText = L('搜索', 'Search')
      const chipCls = 'dmp-chip dmp-chip-sub dmp-chip-btn' + (active ? (summaryMode === 'off' ? ' dmp-chip-orch-exec' : ' dmp-chip-orch-plan') : '')
      const popCls = 'dmp-pop dmp-creditcard' + ((slot === 'left' || (!slot && wantPos === 'left')) ? ' dmp-pop-left' : '')

      const pop = open ? h('div', { className: popCls },
        h('div', { className: 'dmp-credit-head' },
          h(WebIcon),
          h('span', { className: 'dmp-credit-title' }, L('联网搜索', 'Web Search')),
          h('span', { className: 'dmp-tag ' + (!active ? '' : 'ok') }, !active ? L('已暂停', 'Off') : L(`引擎 ${status.readyEngines || 0}`, `Engines ${status.readyEngines || 0}`)),
          h('span', { className: 'dmp-grow' }),
          h(Switch, { on: active, onClick: () => { if (!busy) void patchConfig({ active: !active }) } })),
        h('div', { className: 'dmp-inline', style: { gap: 6, marginTop: 4, alignItems: 'center' } },
          h('div', { className: 'dmp-seg-group' },
            h('button', { type: 'button', className: 'dmp-seg-btn' + (summaryMode === 'auto' ? ' on' : ''), disabled: busy, onClick: () => void patchConfig({ summaryMode: 'auto' }) }, L('自动压缩', 'Auto')),
            h('button', { type: 'button', className: 'dmp-seg-btn' + (summaryMode === 'always' ? ' on' : ''), disabled: busy, onClick: () => void patchConfig({ summaryMode: 'always' }) }, L('始终压缩', 'Always')),
            h('button', { type: 'button', className: 'dmp-seg-btn' + (summaryMode === 'off' ? ' on exec' : ''), disabled: busy, onClick: () => void patchConfig({ summaryMode: 'off' }) }, L('仅原文', 'Raw'))),
          h('span', { className: 'dmp-grow' }),
          h('span', { className: 'dmp-credit-sub', style: { margin: 0 } }, L(`搜 ${st.searchCalls || 0} · 抓 ${st.fetchCalls || 0}${st.savedCharsTotal ? ` · 省 ${st.savedRatio || 0}%` : ''}`, `S ${st.searchCalls || 0} · F ${st.fetchCalls || 0}${st.savedCharsTotal ? ` · -${st.savedRatio || 0}%` : ''}`))),
        err ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2, color: '#dc2626' } }, err) : null,
        h('div', { className: 'dmp-credit-foot', style: { flexWrap: 'wrap' } },
          h('button', { ...SB, onClick: () => { setOpen(false); requestOpenTab('web') } }, L('配置联网搜索', 'Configure')),
          h('button', { ...SB, disabled: busy, onClick: () => void patchConfig({ chipPosition: wantPos === 'left' ? 'right' : 'left' }, true) },
            wantPos === 'left' ? L('移到右侧', 'Move right') : L('移到左侧', 'Move left')))) : null

      return h('span', { ref: wrapRef, className: 'dmp-chip-wrap' },
        h('button', {
          type: 'button',
          className: chipCls,
          title: L(
            `联网搜索（${!active ? '已关闭' : (summaryMode === 'off' ? '仅原文' : '省积分')} · 就绪 ${status.readyEngines || 0} 引擎）`,
            `Web Search (${!active ? 'Off' : (summaryMode === 'off' ? 'Raw' : 'Credit-saving')} · ${status.readyEngines || 0} engines)`,
          ),
          onClick: () => setOpen((v) => !v),
        }, h(WebIcon), h('span', { className: 'dmp-chip-dot' }), h('span', null, chipText)),
        pop)
    }
    function WebBridgeChipRight (props) {
      return h(WebBridgeChipBody, { ...(props || {}), slot: 'right' })
    }
    function WebBridgeChipLeft (props) {
      return h(WebBridgeChipBody, { ...(props || {}), slot: 'left' })
    }

    function TokenSaverChipBody ({ slot }) {
      ensureCss()
      const [status, setStatus] = useState(null)
      const [open, setOpen] = useState(false)
      const [cpPv, setCpPv] = useState(null)
      const [cpBusy, setCpBusy] = useState(false)
      const [cpMsg, setCpMsg] = useState('')
      const wrapRef = useRef(null)
      const load = useCallback(() => {
        return api('GET', '/token-saver/config').then((res) => setStatus(res)).catch(() => {})
      }, [])
      useEffect(() => {
        void load()
        const unsubSse = typeof subscribeDmpEvents === 'function'
          ? subscribeDmpEvents(['trace', 'kv-cache'], () => { if (!isPageHidden()) void load() })
          : () => {}
        const onChanged = () => { void load() }
        const onVis = () => { if (!isPageHidden()) void load() }
        window.addEventListener('dmp:token-saver-changed', onChanged)
        window.addEventListener('focus', onChanged)
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('visibilitychange', onVis)
        }
        return () => {
          unsubSse()
          window.removeEventListener('dmp:token-saver-changed', onChanged)
          window.removeEventListener('focus', onChanged)
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('visibilitychange', onVis)
          }
        }
      }, [load])
      const cfg = status?.config || null
      const wantPos = cfg?.chipPosition === 'left' ? 'left' : 'right'
      const showChip = cfg?.showChip === true
      const slotMatch = !slot || wantPos === slot
      useEffect(() => {
        if (!cfg || cfg.enabled !== true || !showChip || !slotMatch) return undefined
        const timer = setInterval(() => { if (!isPageHidden()) void load() }, 60000)
        return () => clearInterval(timer)
      }, [cfg && cfg.enabled === true, showChip, slotMatch, load])
      useEffect(() => {
        if (!open) { setCpMsg(''); return undefined }
        void load()
        api('GET', '/token-saver/compact/preview').then(setCpPv).catch(() => {})
        const onDoc = (e) => { if (wrapRef.current && typeof wrapRef.current.contains === 'function' && !wrapRef.current.contains(e.target)) setOpen(false) }
        const onEsc = (e) => { if (e.key === 'Escape') setOpen(false) }
        document.addEventListener('mousedown', onDoc)
        window.addEventListener('keydown', onEsc)
        return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onEsc) }
      }, [open, load])
      if (!cfg || cfg.enabled !== true || !showChip || !slotMatch) return null
      const alerts = Array.isArray(status?.alerts) ? status.alerts : []
      const st = status?.stats || {}
      const chipCls = 'dmp-chip dmp-chip-sub dmp-chip-btn' + (alerts.length ? ' dmp-chip-orch-warn' : ' dmp-chip-orch-plan')
      const popCls = 'dmp-pop dmp-creditcard' + ((slot === 'left' || (!slot && wantPos === 'left')) ? ' dmp-pop-left' : '')
      const runQuickCompact = async () => {
        setCpBusy(true); setCpMsg('')
        try {
          const res = await api('POST', '/token-saver/compact/run', { sessionKey: cpPv?.sessionKey || '' })
          if (res?.preview) setCpPv(res.preview)
          void load()
          setCpMsg(res?.checkpoint ? L(`已压缩 ~${fmtTokens(res.checkpoint.beforeTokens)}→~${fmtTokens(res.checkpoint.afterTokens)}`, `Compacted ~${fmtTokens(res.checkpoint.beforeTokens)}→~${fmtTokens(res.checkpoint.afterTokens)}`) : L('已完成', 'Done'))
        } catch (e) {
          setCpMsg(e?.message || L('压缩失败', 'Failed'))
        } finally {
          setCpBusy(false)
        }
      }
      const undoQuickCompact = async () => {
        setCpBusy(true); setCpMsg('')
        try {
          const res = await api('POST', '/token-saver/compact/clear', { sessionKey: cpPv?.sessionKey || '' })
          if (res?.preview) setCpPv(res.preview)
          void load()
          setCpMsg(L('已撤销压缩', 'Undone'))
        } catch (e) {
          setCpMsg(e?.message || L('撤销失败', 'Failed'))
        } finally {
          setCpBusy(false)
        }
      }
      const dismissAll = async () => {
        try {
          const res = await api('POST', '/token-saver/alert/dismiss', { id: 'all' })
          setStatus(res)
        } catch { /* ignore */ }
      }
      const pop = open ? h('div', { className: popCls },
        h('div', { className: 'dmp-credit-head' },
          h('span', { className: 'dmp-credit-title' }, L('Token 节省', 'Token Saver')),
          h('span', { className: 'dmp-tag ' + (alerts.length ? 'warn' : 'ok') }, alerts.length ? L(`提醒 ${alerts.length}`, `${alerts.length} alert`) : L('正常', 'OK')),
          h('span', { className: 'dmp-grow' })),
        h('div', { className: 'dmp-credit-sub', style: { marginLeft: 0 } },
          L(`已省 ~${fmtTokens(st.savedTokensEst || 0)} (${st.savedRatioPct || 0}%) · 缓存拦截 ${st.cacheGuardBlocked || 0} · 工具 ${st.lastToolsCount || 0} (~${fmtTokens(st.lastToolsTokensEst || 0)}) · 前缀变动 ${st.prefixChanges || 0}${st.orchSwitchesSuppressed ? ` · 编排忽略 ${st.orchSwitchesSuppressed}` : ''}`,
            `Saved ~${fmtTokens(st.savedTokensEst || 0)} (${st.savedRatioPct || 0}%) · Guard ${st.cacheGuardBlocked || 0} · Tools ${st.lastToolsCount || 0} · Churn ${st.prefixChanges || 0}`)),
        st.lastRouteHint ? h('div', { className: 'dmp-credit-sub', style: { marginLeft: 0 } },
          L(`最近提问复杂度：${st.lastRouteHint.tier === 'simple' ? '简单' : (st.lastRouteHint.tier === 'complex' ? '复杂' : '标准')} · 建议 ${st.lastRouteHint.suggestedEffort} 档`,
            `Last complexity: ${st.lastRouteHint.tier} · suggest ${st.lastRouteHint.suggestedEffort}`)) : null,
        cpMsg ? h('div', { className: 'dmp-credit-sub', style: { marginLeft: 0, color: '#15803d' } }, cpMsg) : null,
        alerts.length ? h('div', { style: { display: 'grid', gap: 4, marginTop: 6 } },
          alerts.slice(0, 2).map((a) => h('div', { key: a.id, className: 'dmp-credit-warn', style: { marginLeft: 0, color: '#b45309' } }, `${a.message} · ${a.hint}`))) : null,
        h('div', { className: 'dmp-credit-foot', style: { flexWrap: 'wrap' } },
          h('button', { ...SB, onClick: () => { setOpen(false); requestOpenTab('tokensaver') } }, L('配置 Token 节省', 'Configure')),
          cpPv?.canCompact ? h('button', { ...PB, disabled: cpBusy, onClick: () => void runQuickCompact() }, cpBusy ? L('压缩中…', '…') : L('压缩历史', 'Compact')) : null,
          cpPv?.checkpoint ? h('button', { ...SB, disabled: cpBusy, onClick: () => void undoQuickCompact() }, L('撤销压缩', 'Undo')) : null,
          alerts.length ? h('button', { ...SB, onClick: () => void dismissAll() }, L('知道了', 'Dismiss')) : null)) : null
      const saveIcon = h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M13 2 3 14h9l-1 8 10-12h-9l1-8z' }))
      return h('span', { ref: wrapRef, className: 'dmp-chip-wrap' },
        h('button', {
          type: 'button',
          className: chipCls,
          title: alerts.length ? alerts[0].message : L(`Token 节省（已省 ~${fmtTokens(st.savedTokensEst || 0)} · ${st.savedRatioPct || 0}%）`, `Token Saver (~${fmtTokens(st.savedTokensEst || 0)} / ${st.savedRatioPct || 0}% saved)`),
          onClick: () => setOpen((v) => !v),
        }, saveIcon, h('span', { className: 'dmp-chip-dot' }), h('span', null, L('省流', 'Save'))),
        pop)
    }
    function TokenSaverChipRight (props) { return h(TokenSaverChipBody, { ...(props || {}), slot: 'right' }) }
    function TokenSaverChipLeft (props) { return h(TokenSaverChipBody, { ...(props || {}), slot: 'left' }) }

    function CreditChipBody ({ sessionIdProp, liveProviderProp, liveModelProp }) {
      ensureCss()
      const NAMES = {
        codearts: 'CodeArts',
        officeace: 'OfficeAce',
        workbuddy: 'WorkBuddy',
        'workbuddy-global': 'WorkBuddy 国际站',
        'workbuddy-ai': 'WorkBuddy 国际站',
        trae: 'Trae',
        'trae-global': 'Trae Global',
        'trae-ai': 'Trae Global',
        agy: 'AGY',
        qoder: 'Qoder',
        'qoder-global': 'Qoder Global',
        qwenwork: '千问办公',
        lobsterai: '网易有道龙虾',
        meoo: '秒悟 Meoo',
        doubao: '豆包',
        xiaohuanxiong: '商汤小浣熊',
      }
      const [data, setData] = useState(null)
      const [open, setOpen] = useState(false)
      const [usage, setUsage] = useState({})
      const [meta, setMeta] = useState({})
      const [at, setAt] = useState(null)
      const [refreshing, setRefreshing] = useState(false)
      const [switching, setSwitching] = useState(false)
      const wrapRef = useRef(null)
      const requestSeq = useRef(0)
      const refreshUsageRef = useRef(null)
      const curProviderRef = useRef('')

      const normProv = (v) => String(v || '').trim().replace(/^dsh-model-/i, '').toLowerCase()

      const load = useCallback((forceRefresh = false, overrideSel = null) => {
        const sid = String(sessionIdProp || readCurrentSessionId() || '').trim()
        // 严格以当前会话 reactive hook (liveProviderProp) 为第一权威；
        // 有 sessionId 时不回退全局 liveSelection，避免识图/切会话/下拉渲染把其它供应商（如 local-qoder）串到当前会话。
        const hasSessionSel = Boolean(liveProviderProp)
        const wantProv = String(liveProviderProp || (!sid ? (overrideSel?.provider || liveSelection.provider) : '') || '').trim()
        const wantModel = String((hasSessionSel ? liveModelProp : '') || (!sid ? (overrideSel?.model || liveSelection.model) : '') || '').trim()
        const nextNorm = normProv(wantProv)
        if (nextNorm && curProviderRef.current && nextNorm !== curProviderRef.current) {
          setSwitching(true)
        }
        const seq = ++requestSeq.current
        const qs = []
        if (sid) qs.push('session=' + encodeURIComponent(sid))
        if (wantProv) qs.push('provider=' + encodeURIComponent(wantProv))
        if (wantModel) qs.push('model=' + encodeURIComponent(wantModel))
        if (forceRefresh === true) qs.push('refresh=1')
        if (forceRefresh === true) setRefreshing(true)
        // 静默刷新：仅切换供应商瞬间展示加载态，其余 6 秒轮询不闪烁
        return api('GET', '/credit/current' + (qs.length ? '?' + qs.join('&') : '')).then((result) => {
          if (seq === requestSeq.current) {
            curProviderRef.current = normProv(result?.provider || result?.selectionProvider || wantProv)
            setData(result)
            const fAt = result?.fetchedAt || result?.line?.fetchedAt || null
            if (fAt) {
              const dt = new Date(fAt)
              setAt(Number.isFinite(dt.getTime()) ? dt : null)
            } else if (forceRefresh === true) {
              setAt(new Date())
            } else {
              setAt(null)
            }
            setSwitching(false)
          }
        }).catch(() => {
          if (seq === requestSeq.current) {
            setData((prev) => prev || {})
            setSwitching(false)
          }
        }).finally(() => {
          if (forceRefresh === true) setRefreshing(false)
        })
      }, [sessionIdProp, liveProviderProp, liveModelProp])

      useEffect(() => {
        void load(false)
        const unsubSse = subscribeDmpEvents(['credit', 'usage'], () => {
          if (!isPageHidden()) void load(false)
        })
        let lastModel = readModelText()
        const pendingTimers = new Set()
        const scheduleReload = (ms) => {
          const id = setTimeout(() => {
            pendingTimers.delete(id)
            if (!isPageHidden()) void load(false)
          }, ms)
          pendingTimers.add(id)
        }
        const tick = () => {
          if (isPageHidden()) return
          const now = readModelText()
          if (now && now !== lastModel) { lastModel = now; void load(false) }
        }
        const onActiveModel = (ev) => {
          if (liveProviderProp || sessionIdProp) return
          const d = (ev && ev.detail) || null
          if (!isPageHidden()) void load(false, d)
        }
        const onStorage = (ev) => {
          if (!ev || !ev.key || ev.key === 'dsh.sessions.current') {
            if (!isPageHidden()) void load(false)
          }
        }
        const onDocClick = (ev) => {
          const el = ev && ev.target
          if (!el || typeof el.closest !== 'function') return
          if (wrapRef.current && typeof wrapRef.current.contains === 'function' && wrapRef.current.contains(el)) return
          if (el.closest('[role="menu"],[role="listbox"],[role="option"],[data-radix-collection-item]')) {
            scheduleReload(120)
            scheduleReload(450)
          }
        }
        const onFocus = () => { if (!isPageHidden()) void load(false) }
        // 模型切换已由 dmp:active-model-changed / 点击 / storage / SSE 事件即时驱动，降低兜底轮询与 DOM 扫描频率
        const t = setInterval(() => { if (!isPageHidden()) { if (!liveProviderProp) tick(); void load(false) } }, 60000)
        const t2 = !liveProviderProp ? setInterval(tick, 10000) : null
        window.addEventListener('dmp:active-model-changed', onActiveModel)
        window.addEventListener('storage', onStorage)
        window.addEventListener('focus', onFocus)
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('visibilitychange', onFocus)
          document.addEventListener('click', onDocClick, true)
        }
        return () => {
          unsubSse()
          clearInterval(t)
          if (t2) clearInterval(t2)
          for (const id of pendingTimers) clearTimeout(id)
          pendingTimers.clear()
          window.removeEventListener('dmp:active-model-changed', onActiveModel)
          window.removeEventListener('storage', onStorage)
          window.removeEventListener('focus', onFocus)
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('visibilitychange', onFocus)
            document.removeEventListener('click', onDocClick, true)
          }
          requestSeq.current++
        }
      }, [load])

      useEffect(() => {
        if (!open) { refreshUsageRef.current = null; return undefined }
        let gone = false
        const fetchUsageAndOverview = () => Promise.all([
          api('GET', '/usage/query?range=1d').catch(() => null),
          api('GET', '/overview').catch(() => null),
        ]).then(([u, o]) => {
          if (gone) return
          const m = {}
          for (const x of ((u && u.byProvider) || [])) {
            const k = String(x.provider || x.id || '').replace(/^dsh-model-/i, '')
            if (k) m[k] = x
          }
          setUsage(m)
          const mt = {}
          for (const r of ((o && o.rows) || [])) mt[r.id] = r
          setMeta(mt)
        })
        refreshUsageRef.current = fetchUsageAndOverview
        void fetchUsageAndOverview()
        const timer = setInterval(() => { if (!isPageHidden()) void fetchUsageAndOverview() }, 15000)
        const onDoc = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false) }
        const onEsc = (e) => { if (e.key === 'Escape') setOpen(false) }
        document.addEventListener('mousedown', onDoc)
        window.addEventListener('keydown', onEsc)
        return () => {
          gone = true
          refreshUsageRef.current = null
          clearInterval(timer)
          document.removeEventListener('mousedown', onDoc)
          window.removeEventListener('keydown', onEsc)
        }
      }, [open])

      const fmtT = (n) => {
        const v = Number(n) || 0
        if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M'
        if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k'
        return String(Math.round(v))
      }
      const cur = data?.line || null
      const rawPid = data?.provider || data?.selectionProvider || ''
      const pid = String(rawPid).replace(/^dsh-model-/i, '')
      const mt = meta[pid] || {}
      const u = data?.accountChat ? {} : usage[pid] || {}
      const td = data?.today || null
      const useTd = !!(td && td.source && td.source !== 'officeace-usage' && (Number(td.requests) > 0 || !(Number(u.requests) > 0)))
      const promptTok = Number(u.promptTokens || u.input) || 0
      const hitPct = promptTok > 0 ? Math.min(100, Math.round(((Number(u.cached) || 0) / promptTok) * 100)) : 0
      const inTok = useTd ? Number(td.input) || 0 : promptTok
      const outTok = useTd ? Number(td.output) || 0 : Number(u.output) || 0
      const reqN = useTd ? Number(td.requests) || 0 : Number(u.requests) || 0
      const hitVal = useTd ? Number(td.hit) || 0 : hitPct
      const subLabel = useTd ? L('今日入 ', 'Today in ') : L('近24小时入 ', '24h in ')
      const label = NAMES[pid] || mt.label || (pid ? pid.charAt(0).toUpperCase() + pid.slice(1) : L('积分', 'Credits'))
      const account = data?.accountChat ? '' : data?.account || cur?.account || mt?.account || ''
      const warn = data?.accountChat
        ? L('当前对话的积分消耗尚未核验。请查看服务商账单。', 'Credit use is unverified. Check the provider billing page.')
        : (!cur && data && pid)
          ? L(`当前供应商（${label}）暂未返回积分余额接口，切回有余额的供应商会自动显示。`, `${label} did not report a credit balance.`)
          : cur && Number(cur.expiring) > 0
        ? (account ? account + L('：', ': ') : '') + fmt(cur.expiring) + L(' 积分将在本周期结束时作废', ' credits expire this period')
        : ''
      const pop = open ? h('div', { className: 'dmp-pop dmp-creditcard' },
        h('div', { className: 'dmp-credit-head' },
          h('span', { className: 'dmp-credit-title' }, label),
          h('span', { className: 'dmp-grow' }),
          h('button', {
            type: 'button', className: 'dmp-btn',
            onClick: () => { setOpen(false); const target = pid || cur?.id || ''; if (target) requestOpenProvider(target) },
          }, L('设置', 'Settings')),
          h('button', { type: 'button', className: 'dmp-btn', disabled: refreshing, onClick: () => { void load(true); void refreshUsageRef.current?.() } }, refreshing ? L('刷新中…', 'Refreshing…') : L('刷新积分', 'Refresh'))),
        h('div', { className: 'dmp-credit-row' },
          h('div', { className: 'dmp-credit-top' },
            h('span', { className: 'dmp-credit-dot' }),
            h('span', { className: 'dmp-credit-name' }, account || label),
            h('span', { className: 'dmp-credit-amt' }, cur ? fmt(cur.amount !== undefined ? cur.amount : cur.remain) : '—')),
          data?.accountChat ? null : h('div', { className: 'dmp-credit-sub' },
            subLabel + fmtT(inTok) + L(' · 出 ', ' · Out ') + fmtT(outTok) + L(' · 命中 ', ' · Hit ') + hitVal + '%' + L(' · ', ' · ') + fmt(reqN) + L(' 条', ' req')),
          warn ? h('div', { className: 'dmp-credit-warn' }, warn) : null),
        h('div', { className: 'dmp-credit-foot' },
          h('span', null, L('最近刷新 ', 'Updated ') + (at ? at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '—')))) : null

      const btn = h('button', {
        type: 'button',
        className: 'dmp-chip dmp-chip-sub dmp-chip-btn',
        title: (!cur && data && pid)
          ? L(`${label} 暂未返回积分余额接口（当前模型所在供应商）`, `${label} did not report a credit balance`)
          : L('当前模型的供应商剩余积分（随模型切换自动更新）', 'Credits of the provider serving the current model'),
        onClick: () => { const next = !open; setOpen(next); if (next) void load() },
      }, L('积分 ', 'Credits '), switching ? '…' : ((cur && fmt(cur.amount !== undefined ? cur.amount : cur.remain)) || (data ? '—' : '…')))
      return h('span', { ref: wrapRef, className: 'dmp-chip-wrap' }, btn, pop)
    }
    function CreditChipWithHook ({ useSession, sessionIdProp }) {
      const selKey = useSession((s) => {
        if (!s || typeof s !== 'object') return ''
        const sid = String(s.id || s.sessionId || '')
        const ms = s.modelSelection || null
        const pick = (ms && ms.pending && ms.pending.provider)
          ? ms.pending
          : ((ms && ms.lastUsed && ms.lastUsed.provider) ? ms.lastUsed : (s.model && typeof s.model === 'object' ? s.model : null))
        const p = String((pick && (pick.provider || pick.providerId)) || s.provider || '')
        const m = String((pick && (pick.model || pick.id)) || (typeof s.model === 'string' ? s.model : '') || '')
        return `${sid}|${p}|${m}`
      })
      const parts = String(selKey || '').split('|')
      return h(CreditChipBody, {
        sessionIdProp: parts[0] || sessionIdProp || '',
        liveProviderProp: parts[1] || '',
        liveModelProp: parts[2] || '',
      })
    }
    function CreditChip (props) {
      if (props && typeof props.useSession === 'function') {
        return h(CreditChipWithHook, { useSession: props.useSession, sessionIdProp: props.sessionId || '' })
      }
      return h(CreditChipBody, { sessionIdProp: (props && props.sessionId) || '', liveProviderProp: '', liveModelProp: '' })
    }

    /* ───────── 插件注册 ───────── */
    const name = 'dsh-model-providers'
    const inject = ['slots']
    function apply (ctx) {
      hostCtx = ctx
      try {
        ctx.slots.inject('settings.section', () => {
          const disposers = []
          try {
            disposers.push(ctx.slots.register({
              name: 'settings.section',
              id: 'dsh-model-providers',
              order: 26,
              label: () => L('模型提供商中心', 'Model provider hub'),
            }, SafeSettings))
            try {
              disposers.push(ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
                name: 'settings.section.icon',
                id: 'dsh-model-providers',
              }, function SettingsSectionIcon (props) {
                const size = props && typeof props.size === 'number' ? props.size : 16
                return h('img', { src: ICON_DATA_URL, width: size, height: size, alt: '', style: { display: 'block', borderRadius: 4 } })
              })))
            } catch (e) { console.warn('[dsh-model-providers] settings nav icon failed:', e) }
          } catch (e) {
            for (const d of disposers) try { d() } catch { /* ignore */ }
            throw e
          }
          return () => { for (const d of disposers) try { if (typeof d === 'function') d() } catch { /* ignore */ } }
        })
      } catch (e) { console.warn('[dsh-model-providers] 设置页注册失败', e) }

      try {
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'dsh-model-providers-model',
          order: 5,
          label: () => L('模型与倍率', 'Model & rate'),
        }, ModelRateChip))
      } catch (e) { console.warn('[dsh-model-providers] 模型倍率注册失败', e) }
      try {
        ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({
          name: 'conversation.input.model.label',
          id: 'dsh-model-providers-mult',
        }, ModelBadge))
      } catch (e) { console.warn('[dsh-model-providers] 模型倍率标签注册失败', e) }
      try {
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'dsh-model-providers-orchestrator-left',
          order: 25,
          label: () => L('双模型编排', 'Orchestrator'),
        }, OrchestratorChipLeft))
      } catch (e) { console.warn('[dsh-model-providers] 双模型编排左侧开关注册失败', e) }
      try {
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'dsh-model-providers-vision-left',
          order: 26,
          label: () => L('视觉桥接', 'Vision Bridge'),
        }, VisionChipLeft))
      } catch (e) { console.warn('[dsh-model-providers] 视觉桥接左侧开关注册失败', e) }
      try {
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'dsh-model-providers-web-left',
          order: 27,
          label: () => L('联网搜索', 'Web Search'),
        }, WebBridgeChipLeft))
      } catch (e) { console.warn('[dsh-model-providers] 联网搜索左侧开关注册失败', e) }
      try {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'dsh-model-providers-orchestrator',
          order: 35,
          label: () => L('双模型编排', 'Orchestrator'),
        }, OrchestratorChipRight))
      } catch (e) { console.warn('[dsh-model-providers] 双模型编排开关注册失败', e) }
      try {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'dsh-model-providers-vision',
          order: 36,
          label: () => L('视觉桥接', 'Vision Bridge'),
        }, VisionChipRight))
      } catch (e) { console.warn('[dsh-model-providers] 视觉桥接开关注册失败', e) }
      try {
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'dsh-model-providers-tokensaver-left',
          order: 28,
          label: () => L('Token 节省', 'Token Saver'),
        }, TokenSaverChipLeft))
      } catch (e) { console.warn('[dsh-model-providers] Token 节省左侧开关注册失败', e) }
      try {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'dsh-model-providers-web',
          order: 37,
          label: () => L('联网搜索', 'Web Search'),
        }, WebBridgeChipRight))
      } catch (e) { console.warn('[dsh-model-providers] 联网搜索开关注册失败', e) }
      try {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'dsh-model-providers-tokensaver',
          order: 38,
          label: () => L('Token 节省', 'Token Saver'),
        }, TokenSaverChipRight))
      } catch (e) { console.warn('[dsh-model-providers] Token 节省开关注册失败', e) }
      try {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'dsh-model-providers-credit',
          order: 40,
          label: () => L('积分', 'Credits'),
        }, CreditChip))
      } catch (e) { console.warn('[dsh-model-providers] 输入框积分注册失败', e) }
    }

    module.exports = { name, inject, apply }
    return module.exports
  },
})
