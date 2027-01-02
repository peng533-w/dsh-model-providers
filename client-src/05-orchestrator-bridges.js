    /* ───────── 双模型编排（Orchestrator · 可选） ───────── */
    function notifyOrchestratorChanged (enabled) {
      try {
        window.dispatchEvent(new CustomEvent('dmp:orchestrator-changed', { detail: { enabled: !!enabled } }))
      } catch { /* ignore */ }
    }

    function notifyVisionChanged (enabled) {
      try {
        window.dispatchEvent(new CustomEvent('dmp:vision-changed', { detail: { enabled: !!enabled } }))
      } catch { /* ignore */ }
    }

    function notifyWebChanged (enabled) {
      try {
        window.dispatchEvent(new CustomEvent('dmp:web-changed', { detail: { enabled: !!enabled } }))
      } catch { /* ignore */ }
    }

    function notifyTokenSaverChanged (enabled) {
      try {
        window.dispatchEvent(new CustomEvent('dmp:token-saver-changed', { detail: { enabled: !!enabled } }))
      } catch { /* ignore */ }
    }

    function fmtClock (ts) {
      if (!ts) return ''
      try {
        const d = ts instanceof Date ? ts : new Date(ts)
        const p = (n) => String(n).padStart(2, '0')
        return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
      } catch { return '' }
    }

    function renderSaveTag ({ dirty, busy, savedAt }) {
      if (busy) return h('span', { className: 'dmp-tag accent' }, L('保存中…', 'Saving…'))
      if (dirty) return h('span', { className: 'dmp-tag warn' }, L('● 未保存', '● Unsaved'))
      const t = savedAt ? ' ' + fmtClock(savedAt) : ''
      return h('span', { className: 'dmp-tag ok' }, L(`✓ 已保存${t}`, `✓ Saved${t}`))
    }

    function clonePreset (v) {
      return v == null ? null : JSON.parse(JSON.stringify(v))
    }

    function parseOrchRate (m) {
      if (!m || typeof m !== 'object') return 0
      const direct = Number(m.creditMultiplier || 0)
      if (Number.isFinite(direct) && direct > 0) return direct
      const txt = `${m.creditDisplay || ''} ${m.name || ''}`
      const hit = /(?:^|[\s·|])(?:[x×]\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*[x×])(?=$|[\s·|)])/i.exec(txt)
      if (!hit) return 0
      const v = Number(hit[1] || hit[2])
      return Number.isFinite(v) && v > 0 ? v : 0
    }

    function isFreeOrchModel (m) {
      return /免费|free/i.test(`${m?.billingDisplay || ''} ${m?.name || ''}`)
    }

    function rateTagTone (m) {
      if (isFreeOrchModel(m)) return 'ok'
      const r = parseOrchRate(m)
      if (!r) return ''
      if (r <= 0.2) return 'ok'
      if (r <= 0.5) return 'accent'
      return 'warn'
    }

    function formatOrchRateText (m) {
      if (!m) return ''
      if (m.creditDisplay) return m.creditDisplay
      const r = parseOrchRate(m)
      if (r > 0) return r + 'x'
      return m.billingDisplay || ''
    }

    function formatOrchRecEndpoint (m, fallbackId) {
      const rawName = String(m?.name || fallbackId || '').trim()
      const rate = formatOrchRateText(m)
      if (!rate) return rawName
      const normName = rawName.toLowerCase()
      const normRate = String(rate).trim().toLowerCase()
      if (normName.includes(normRate)) return rawName
      const numOnly = normRate.match(/(\d+(?:\.\d+)?x)/)
      if (numOnly && normName.includes(numOnly[1])) return rawName
      return `${rawName} (${rate})`
    }

    function pickEffortForModel (m, preferredList) {
      const efforts = Array.isArray(m?.efforts) ? m.efforts : []
      if (!efforts.length) return (preferredList && preferredList[0]) || ''
      const ids = new Set(efforts.map((e) => String(e?.id || '')))
      for (const want of (preferredList || [])) {
        if (ids.has(want)) return want
      }
      return ''
    }

    function effortDisplayLabel (id) {
      switch (String(id || '')) {
        case '': return L('默认', 'Default')
        case 'off': return L('关闭', 'Off')
        case 'minimal': return L('极低', 'Min')
        case 'low': return L('低', 'Low')
        case 'medium': return L('中', 'Med')
        case 'high': return L('高', 'High')
        case 'xhigh': return L('超高', 'XHigh')
        case 'max': return L('最大', 'Max')
        default: return String(id)
      }
    }

    function isTextOnlyOrchEndpoint (ep) {
      const prov = String(ep?.provider || '').toLowerCase()
      const model = String(ep?.model || '').toLowerCase()
      if (prov === 'dsh-model-trae-cdp' || model.startsWith('trae-cdp/')) return 'trae-cdp'
      if (prov === 'dsh-model-doubao-cdp' || model.startsWith('doubao-cdp/')) return 'doubao-cdp'
      if (model.includes('/account-agent') || model.includes('/account/')) return 'account-agent'
      return ''
    }

    function computeOrchestratorRecommendations (models) {
      const list = Array.isArray(models)
        ? models.filter((m) => m && m.provider && (m.id || m.model) && !isTextOnlyOrchEndpoint({ provider: m.provider, model: m.id || m.model }))
        : []
      if (list.length < 2) return []

      const plannerScore = (m) => {
        const s = `${m.name || ''} ${m.id || ''}`.toLowerCase()
        let score = 0
        if (/(opus|claude-4|o1|o3|o4|r1|reasoning|think|pro|max|ultra|gpt-5|gpt-4\.1|sonnet|glm-5\.[2-9]|qwen[34]-max|kimi-k[23])/i.test(s)) score += 30
        if (/(flash|mini|lite|haiku|fast|turbo|small|nano|8b|7b|4b)/i.test(s)) score -= 22
        if (Array.isArray(m.efforts) && m.efforts.some((e) => /^(high|xhigh|max)$/.test(String(e?.id || '')))) score += 16
        const ctx = Number(m.contextWindow || 0)
        if (ctx >= 180000) score += 12
        else if (ctx >= 100000) score += 7
        else if (ctx >= 32000) score += 3
        const r = parseOrchRate(m)
        if (r >= 0.4 && r <= 2) score += 8
        else if (r > 2) score += 4
        return score
      }

      const executorScore = (m) => {
        const s = `${m.name || ''} ${m.id || ''}`.toLowerCase()
        let score = 0
        if (/(flash|mini|lite|haiku|fast|turbo|coder|code|sonnet|deepseek-v|deepseek-chat)/i.test(s)) score += 22
        if (/(opus|o1-pro|o3-pro|ultra)/i.test(s)) score -= 18
        const r = parseOrchRate(m)
        if (isFreeOrchModel(m)) score += 36
        else if (r > 0 && r <= 0.1) score += 32
        else if (r > 0 && r <= 0.25) score += 24
        else if (r > 0 && r <= 0.5) score += 14
        else if (r > 0.8) score -= 12
        const ctx = Number(m.contextWindow || 0)
        if (ctx >= 100000) score += 10
        else if (ctx >= 32000) score += 5
        return score
      }

      const keyOf = (m) => `${m.provider}|${m.id || m.model}`
      const byPlanner = list.slice().sort((a, b) => plannerScore(b) - plannerScore(a) || parseOrchRate(b) - parseOrchRate(a))
      const byExecutor = list.slice().sort((a, b) => executorScore(b) - executorScore(a) || (parseOrchRate(a) || 99) - (parseOrchRate(b) || 99))

      const buildPair = (key, title, p, e) => {
        if (!p || !e || keyOf(p) === keyOf(e)) return null
        const pRate = parseOrchRate(p)
        const eRate = parseOrchRate(e)
        const savingsPct = pRate > 0 && eRate >= 0 && eRate < pRate && (eRate > 0 || isFreeOrchModel(e))
          ? Math.round(((pRate - eRate) / pRate) * 100)
          : 0
        return {
          key,
          title,
          planner: { provider: p.provider, model: p.id || p.model, effort: pickEffortForModel(p, ['high', 'xhigh', 'medium']) },
          executor: { provider: e.provider, model: e.id || e.model, effort: pickEffortForModel(e, ['medium', 'low']) },
          plannerMeta: p,
          executorMeta: e,
          pRate,
          eRate,
          savingsPct,
        }
      }

      const MAX_POOL = 8
      const addToPool = (pool, seenSet, key, title, p, e) => {
        if (pool.length >= MAX_POOL || !p || !e || keyOf(p) === keyOf(e)) return false
        const pairKey = `${keyOf(p)}=>${keyOf(e)}`
        if (seenSet.has(pairKey)) return false
        const item = buildPair(key, title, p, e)
        if (!item) return false
        seenSet.add(pairKey)
        pool.push(item)
        return true
      }

      const out = []
      const primarySeen = new Set()
      const finalizeBucket = (key, title, pool) => {
        if (!pool.length) return
        const first = pool[0]
        primarySeen.add(`${first.planner.provider}|${first.planner.model}=>${first.executor.provider}|${first.executor.model}`)
        out.push({ ...first, key, title, candidates: pool })
      }

      // 1. 性价比推荐：强规划 + 低倍率/快速执行（多组候选可轮换）
      const balTitle = L('性价比推荐', 'Best value')
      const balPool = []
      const balSeen = new Set()
      const balPlanners = byPlanner.slice(0, 6)
      const balExecutors = byExecutor.slice(0, 8)
      const topP = byPlanner[0]
      if (topP) {
        const topPRate = parseOrchRate(topP)
        const firstBalE = byExecutor.find((e) => keyOf(e) !== keyOf(topP) && (isFreeOrchModel(e) || !topPRate || (parseOrchRate(e) > 0 && parseOrchRate(e) < topPRate))) || byExecutor.find((e) => keyOf(e) !== keyOf(topP))
        addToPool(balPool, balSeen, 'balanced', balTitle, topP, firstBalE)
        for (let round = 0; round < balExecutors.length && balPool.length < MAX_POOL; round++) {
          for (let i = 0; i < balPlanners.length && balPool.length < MAX_POOL; i++) {
            const p = balPlanners[i]
            const pRate = parseOrchRate(p)
            const e = balExecutors[(round + i) % balExecutors.length]
            if (!e || keyOf(e) === keyOf(p)) continue
            if (pRate > 0 && !isFreeOrchModel(e) && parseOrchRate(e) >= pRate) continue
            addToPool(balPool, balSeen, 'balanced', balTitle, p, e)
          }
        }
        finalizeBucket('balanced', balTitle, balPool)
      }

      // 2. 极致省积分：强规划 + 最低倍率或免费执行（多组候选可轮换）
      const econTitle = L('极致省积分', 'Lowest cost')
      const econPool = []
      const econSeen = new Set()
      if (topP) {
        const econCandidates = list
          .filter((m) => (isFreeOrchModel(m) || parseOrchRate(m) > 0) && (!m.contextWindow || m.contextWindow >= 32000))
          .sort((a, b) => {
            const ra = isFreeOrchModel(a) ? 0 : parseOrchRate(a)
            const rb = isFreeOrchModel(b) ? 0 : parseOrchRate(b)
            return ra - rb || Number(b.contextWindow || 0) - Number(a.contextWindow || 0)
          })
        const firstEconE = econCandidates.find((e) => keyOf(e) !== keyOf(topP) && !primarySeen.has(`${keyOf(topP)}=>${keyOf(e)}`)) || econCandidates.find((e) => keyOf(e) !== keyOf(topP))
        if (firstEconE) addToPool(econPool, econSeen, 'economy', econTitle, topP, firstEconE)
        const econTopP = byPlanner.slice(0, 5)
        const econTopE = econCandidates.slice(0, 6)
        for (let ei = 0; ei < econTopE.length && econPool.length < MAX_POOL; ei++) {
          for (let pi = 0; pi < econTopP.length && econPool.length < MAX_POOL; pi++) {
            const p = econTopP[pi]
            const e = econTopE[ei]
            if (!p || !e || keyOf(p) === keyOf(e)) continue
            if (primarySeen.has(`${keyOf(p)}=>${keyOf(e)}`)) continue
            addToPool(econPool, econSeen, 'economy', econTitle, p, e)
          }
        }
        finalizeBucket('economy', econTitle, econPool)
      }

      // 3. 同供应商协同：单供应商内高低倍率组合（多组候选可轮换）
      const sameTitle = L('同供应商协同', 'Same provider')
      const byProv = {}
      for (const m of list) {
        if (!byProv[m.provider]) byProv[m.provider] = []
        byProv[m.provider].push(m)
      }
      const sameRanked = []
      for (const arr of Object.values(byProv)) {
        if (arr.length < 2) continue
        const pList = arr.slice().sort((a, b) => plannerScore(b) - plannerScore(a) || parseOrchRate(b) - parseOrchRate(a))
        const p = pList[0]
        const pRate = parseOrchRate(p)
        const eList = arr.filter((m) => keyOf(m) !== keyOf(p)).sort((a, b) => executorScore(b) - executorScore(a))
        for (let j = 0; j < Math.min(2, eList.length); j++) {
          const e = eList[j]
          if (!p || !e) continue
          const eRate = parseOrchRate(e)
          const spread = (pRate > 0 && (eRate > 0 || isFreeOrchModel(e)) && eRate < pRate) ? (pRate - eRate) / pRate : 0
          const combined = plannerScore(p) + executorScore(e) + Math.round(spread * 20)
          sameRanked.push({ p, e, combined, isPrimary: j === 0 })
        }
      }
      sameRanked.sort((a, b) => (b.combined - a.combined) || ((b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0)))
      const samePool = []
      const sameSeen = new Set()
      for (const cand of sameRanked) {
        if (samePool.length >= MAX_POOL) break
        const pairKey = `${keyOf(cand.p)}=>${keyOf(cand.e)}`
        if (primarySeen.has(pairKey)) continue
        addToPool(samePool, sameSeen, 'same-provider', sameTitle, cand.p, cand.e)
      }
      finalizeBucket('same-provider', sameTitle, samePool)

      return out.slice(0, 3)
    }

    function OrchIcon () {
      return h('svg', {
        width: 13,
        height: 13,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: { flex: 'none', display: 'block' },
      },
        h('circle', { cx: 3.5, cy: 4, r: 2 }),
        h('circle', { cx: 12.5, cy: 4, r: 2 }),
        h('circle', { cx: 8, cy: 12.5, r: 2 }),
        h('path', { d: 'M5.5 4h5M4.7 5.7l2.2 5M11.3 5.7l-2.2 5' }))
    }

    function OrchestratorTab () {
      const [cfg, setCfg] = useState(null)
      const [catalog, setCatalog] = useState({ providers: [], models: [], source: 'fallback' })
      const [runtimeReady, setRuntimeReady] = useState(false)
      const [runtimeMounted, setRuntimeMounted] = useState(false)
      const [selectedPresetId, setSelectedPresetId] = useState('')
      const [draft, setDraft] = useState(null)
      const [dirty, setDirty] = useState(false)
      const [newPresetName, setNewPresetName] = useState('')
      const [openPicker, setOpenPicker] = useState('')
      const [searchQuery, setSearchQuery] = useState({ planner: '', executor: '' })
      const [searchAllProv, setSearchAllProv] = useState({ planner: false, executor: false })
      const [busy, setBusy] = useState(false)
      const [savedAt, setSavedAt] = useState(null)
      const [msg, setMsg] = useState('')
      const [err, setErr] = useState('')
      const [riskConfirm, setRiskConfirm] = useState(null)
      const [recIndices, setRecIndices] = useState({ balanced: 0, economy: 0, 'same-provider': 0 })
      const pickerRefs = useRef({ planner: null, executor: null })

      const applyLoaded = useCallback((cfgRes, preferredId) => {
        const c = cfgRes?.config || cfgRes || null
        if (!c) return
        setCfg(c)
        setRuntimeReady(!!cfgRes?.runtimeReady)
        setRuntimeMounted(!!cfgRes?.runtimeMounted)
        const targetId = preferredId && (c.presets || []).some((p) => p.id === preferredId)
          ? preferredId
          : (c.activePresetId || c.presets?.[0]?.id || 'default')
        setSelectedPresetId(targetId)
        const hit = (c.presets || []).find((p) => p.id === targetId) || c.presets?.[0] || null
        setDraft(hit ? clonePreset(hit) : null)
        setDirty(false)
      }, [])

      const loadAll = useCallback(async (preferredId, forceRefresh = false) => {
        setErr('')
        try {
          const [cfgRes, modelRes] = await Promise.all([
            api('GET', '/orchestrator/config'),
            api('GET', '/orchestrator/models' + (forceRefresh ? '?refresh=1' : '')).catch(() => ({ providers: [], models: [], source: 'fallback' })),
          ])
          applyLoaded(cfgRes, preferredId)
          setCatalog({
            providers: Array.isArray(modelRes?.providers) ? modelRes.providers : [],
            models: Array.isArray(modelRes?.models) ? modelRes.models : [],
            source: modelRes?.source || 'fallback',
          })
        } catch (e) {
          setErr(e?.message || L('加载编排配置失败', 'Failed to load orchestrator config'))
        }
      }, [applyLoaded])

      useEffect(() => { void loadAll() }, [loadAll])

      useEffect(() => {
        if (!openPicker) return undefined
        const onDoc = (e) => {
          const node = pickerRefs.current && pickerRefs.current[openPicker]
          if (node && typeof node.contains === 'function' && !node.contains(e.target)) {
            setOpenPicker('')
          }
        }
        const onKey = (e) => {
          if (e.key === 'Escape') setOpenPicker('')
        }
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('mousedown', onDoc)
        }
        if (typeof window !== 'undefined' && window.addEventListener) {
          window.addEventListener('keydown', onKey)
        }
        return () => {
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('mousedown', onDoc)
          }
          if (typeof window !== 'undefined' && window.removeEventListener) {
            window.removeEventListener('keydown', onKey)
          }
        }
      }, [openPicker])

      const modelsByProvider = useMemo(() => {
        const map = {}
        const order = []
        const labels = {}
        for (const p of (catalog.providers || [])) {
          if (!p?.id) continue
          if (!map[p.id]) { map[p.id] = []; order.push(p.id) }
          labels[p.id] = p.name || p.id
        }
        for (const m of (catalog.models || [])) {
          const prov = m?.provider || ''
          if (!prov) continue
          if (!map[prov]) { map[prov] = []; order.push(prov); labels[prov] = m?.providerLabel || prov }
          map[prov].push(m)
        }
        return { order, map, labels }
      }, [catalog])

      const recommendations = useMemo(
        () => computeOrchestratorRecommendations(catalog.models || []),
        [catalog.models],
      )

      const findModelMeta = (provider, modelId) => {
        const list = modelsByProvider.map[provider] || []
        return list.find((m) => m.id === modelId || m.model === modelId) || null
      }

      const updateTopSwitch = async (patch) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await api('POST', '/orchestrator/config', patch)
          applyLoaded(r, selectedPresetId)
          if (typeof patch.enabled === 'boolean') {
            if (window.__dmpSetOrchestratorEnabled) window.__dmpSetOrchestratorEnabled(patch.enabled)
            else notifyOrchestratorChanged(patch.enabled)
          } else {
            notifyOrchestratorChanged(r?.config?.enabled === true)
          }
          setSavedAt(Date.now())
          setMsg(L('已保存设置。', 'Saved.'))
        } catch (e) {
          setErr(e?.message || L('保存失败', 'Save failed'))
        } finally {
          setBusy(false)
        }
      }

      const savePreset = async () => {
        if (!draft) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await api('POST', '/orchestrator/preset', { ...draft, setActive: true })
          applyLoaded({ config: r.config, runtimeReady, runtimeMounted }, r.preset?.id || draft.id)
          notifyOrchestratorChanged(cfg?.enabled === true)
          setSavedAt(Date.now())
          setMsg(L('已保存当前编排预设。', 'Preset saved.'))
        } catch (e) {
          setErr(e?.message || L('保存预设失败', 'Failed to save preset'))
        } finally {
          setBusy(false)
        }
      }

      const createPreset = async () => {
        const name = newPresetName.trim() || L('新预设', 'New preset')
        setBusy(true); setErr(''); setMsg('')
        try {
          const base = draft ? clonePreset(draft) : {}
          delete base.id
          const r = await api('POST', '/orchestrator/preset', { ...base, name, setActive: true })
          setNewPresetName('')
          applyLoaded({ config: r.config, runtimeReady, runtimeMounted }, r.preset?.id)
          notifyOrchestratorChanged(cfg?.enabled === true)
          setSavedAt(Date.now())
          setMsg(L('已创建新预设。', 'Preset created.'))
        } catch (e) {
          setErr(e?.message || L('创建预设失败', 'Failed to create preset'))
        } finally {
          setBusy(false)
        }
      }

      const removePreset = async () => {
        if (!draft?.id || (cfg?.presets || []).length <= 1) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const r = await api('DELETE', '/orchestrator/preset/' + encodeURIComponent(draft.id))
          applyLoaded({ config: r.config, runtimeReady, runtimeMounted }, r.config?.activePresetId)
          notifyOrchestratorChanged(cfg?.enabled === true)
          setSavedAt(Date.now())
          setMsg(L('已删除预设。', 'Preset deleted.'))
        } catch (e) {
          setErr(e?.message || L('删除预设失败', 'Failed to delete preset'))
        } finally {
          setBusy(false)
        }
      }

      const switchSelectedPreset = (id) => {
        setSelectedPresetId(id)
        setOpenPicker('')
        setDirty(false)
        const hit = (cfg?.presets || []).find((p) => p.id === id)
        if (hit) setDraft(clonePreset(hit))
      }

      const patchDraft = (updater) => {
        setDirty(true)
        setMsg('')
        setDraft((prev) => (typeof updater === 'function' ? updater(prev || {}) : { ...(prev || {}), ...updater }))
      }

      const applyRecommendation = (rec, idx, total) => {
        if (!rec) return
        patchDraft((prev) => ({
          ...prev,
          planner: { ...(rec.planner || {}) },
          executor: { ...(rec.executor || {}) },
        }))
        setOpenPicker('')
        setErr('')
        const suffix = total > 1 ? ` (${(idx || 0) + 1}/${total})` : ''
        setMsg(L(`已填入推荐配对「${rec.title}」${suffix}，点击下方「保存配置」生效。`, `Applied "${rec.title}"${suffix}. Click Save config to apply.`))
      }

      const isOrchRecActive = (rec) => !!(
        rec &&
        draft?.planner?.provider === rec.planner?.provider &&
        draft?.planner?.model === rec.planner?.model &&
        draft?.executor?.provider === rec.executor?.provider &&
        draft?.executor?.model === rec.executor?.model
      )

      const onClickOrchRec = (bucket) => {
        const pool = Array.isArray(bucket?.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
        const curIdx = (recIndices[bucket.key] || 0) % pool.length
        const curRec = pool[curIdx]
        if (pool.length > 1 && isOrchRecActive(curRec)) {
          const nextIdx = (curIdx + 1) % pool.length
          setRecIndices((prev) => ({ ...prev, [bucket.key]: nextIdx }))
          applyRecommendation(pool[nextIdx], nextIdx, pool.length)
        } else {
          applyRecommendation(curRec, curIdx, pool.length)
        }
      }

      const cycleAllOrchRecs = () => {
        setRecIndices((prev) => {
          const next = { ...prev }
          for (const bucket of recommendations) {
            const len = Array.isArray(bucket?.candidates) ? bucket.candidates.length : 1
            if (len > 1) next[bucket.key] = ((prev[bucket.key] || 0) + 1) % len
          }
          return next
        })
      }

      const swapEndpoints = () => {
        if (!draft) return
        patchDraft((prev) => ({
          ...prev,
          planner: clonePreset(prev.executor || { provider: '', model: '', effort: '' }),
          executor: clonePreset(prev.planner || { provider: '', model: '', effort: '' }),
        }))
        setOpenPicker('')
        setMsg(L('已互换规划与执行模型，点击「保存配置」生效。', 'Swapped Planner and Executor. Click Save config to apply.'))
      }

      const renderEndpointPicker = (roleKey, title, subtitle) => {
        const isExec = roleKey === 'executor'
        const ep = draft?.[roleKey] || { provider: '', model: '', effort: '' }
        const textOnlyKind = isTextOnlyOrchEndpoint(ep)
        const provOptions = modelsByProvider.order.slice()
        if (ep.provider && !provOptions.includes(ep.provider)) provOptions.unshift(ep.provider)
        const provModels = ep.provider ? (modelsByProvider.map[ep.provider] || []) : []
        const allModels = catalog.models || []
        const crossProv = Boolean(searchAllProv[roleKey]) || !ep.provider
        const query = String(searchQuery[roleKey] || '')
        const qNorm = query.trim().toLowerCase()
        const baseList = crossProv ? allModels : provModels
        const filtered = qNorm
          ? baseList.filter((m) => {
            const hay = `${m.name || ''} ${m.id || ''} ${m.providerLabel || ''} ${m.provider || ''} ${m.creditDisplay || ''} ${m.billingDisplay || ''}`.toLowerCase()
            return hay.includes(qNorm)
          })
          : baseList
        const selectedMeta = findModelMeta(ep.provider, ep.model)
        const selRate = formatOrchRateText(selectedMeta)
        const selTone = rateTagTone(selectedMeta)
        const selCtx = selectedMeta?.contextWindow > 0 ? fmtCtx(selectedMeta.contextWindow) : ''
        const rawEfforts = Array.isArray(selectedMeta?.efforts) && selectedMeta.efforts.length
          ? selectedMeta.efforts
          : [{ id: 'off', name: 'off' }, { id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }, { id: 'high', name: 'high' }]
        const curEffort = String(ep.effort || '')
        const effortUnsupported = curEffort !== '' && !rawEfforts.some((ef) => String(ef.id) === curEffort)
        const isOpen = openPicker === roleKey
        const setEp = (next) => patchDraft((prev) => ({ ...prev, [roleKey]: { ...(prev[roleKey] || {}), ...next } }))
        const pickModel = (m) => {
          if (!m) return
          const targetId = m.id || m.model
          const nextEffort = curEffort && Array.isArray(m.efforts) && m.efforts.some((ef) => String(ef.id) === curEffort)
            ? curEffort
            : ''
          setEp({ provider: m.provider, model: targetId, effort: nextEffort })
          setOpenPicker('')
        }

        return h('div', { className: 'dmp-orch-card ' + (isExec ? 'exec' : 'plan') },
          h('div', { className: 'dmp-orch-card-head' },
            h('span', { className: 'dmp-tag ' + (isExec ? 'ok' : 'accent') }, isExec ? L('执行', 'Exec') : L('规划', 'Plan')),
            h('span', { style: { fontWeight: 600 } }, title),
            h('span', { className: 'dmp-grow' }),
            selRate ? h('span', { className: 'dmp-tag ' + selTone }, selRate) : null,
            selCtx ? h('span', { className: 'dmp-tag' }, selCtx) : null),
          h('div', { className: 'dmp-note', style: { margin: 0 } }, subtitle),
          textOnlyKind ? h('div', { className: 'dmp-alert warn', style: { margin: '2px 0 0', fontSize: 11.5 } },
            textOnlyKind === 'trae-cdp'
              ? (isExec
                ? L('风险提示：Trae CDP 是纯文本 UI 桥，不支持 DSH 工具调用（读改文件、跑命令等），且受客户端「手动审批」影响易卡住。建议执行端换成支持工具调用的 API / 直连模型。',
                  'Warning: Trae CDP is a text-only UI bridge without DSH tool calls. Use a tool-capable API/direct model for Executor.')
                : L('风险提示：Trae CDP 仅支持纯文本，不支持 DSH 只读调研工具与 dmp_exit_plan_mode，也不支持并发；复杂任务建议换用支持工具调用的规划模型，并避免 Trae 客户端处于「手动审批」。',
                  'Warning: Trae CDP is text-only without DSH read-only tools or dmp_exit_plan_mode. Avoid manual approval mode in Trae.'))
              : textOnlyKind === 'doubao-cdp'
                ? (isExec
                  ? L('风险提示：豆包工作 CDP 默认已开启 Prompt 级工具调用仿真（tools-over-text），可处理只读调研与轻量工具调用，但稳定性与并发不及原生工具 API；重度多文件改代码建议执行端换成支持原生 tool_calls 的 API / 直连模型（如火山方舟等）。',
                    'Warning: Doubao Work CDP uses prompt-level tools-over-text emulation; for heavy multi-file coding use a native tool-calling API/direct model.')
                  : L('风险提示：豆包工作 CDP 通过 Prompt 级工具调用仿真（tools-over-text）支持只读调研与轻量工具调用，复杂规划/多文件代码任务仍建议优先使用原生工具调用模型。',
                    'Warning: Doubao Work CDP supports tools-over-text emulation for light tool use; native tool-calling planners are recommended for complex coding.'))
                : (isExec
                  ? L('风险提示：该账号对话通道仅支持纯文本，不支持 DSH 工具调用。建议执行端换成支持工具调用的 API / 直连模型。',
                    'Warning: This account chat route is text-only without DSH tool calls.')
                  : L('风险提示：该账号对话通道仅支持纯文本，不支持 DSH 只读工具与 dmp_exit_plan_mode。',
                    'Warning: This account chat route is text-only without DSH read-only tools.'))) : null,
          h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
            h('span', { className: 'dmp-sub' }, L('供应商', 'Provider')),
            h('select', {
              className: 'dmp-select',
              value: ep.provider || '',
              disabled: busy,
              onChange: (e) => {
                const nextProv = e.target.value
                const first = (modelsByProvider.map[nextProv] || [])[0]
                setEp({ provider: nextProv, model: first ? (first.id || first.model) : '', effort: '' })
                setSearchAllProv((prev) => ({ ...prev, [roleKey]: !nextProv }))
                setSearchQuery((prev) => ({ ...prev, [roleKey]: '' }))
              },
            },
              h('option', { value: '' }, L('— 选择供应商 —', '— Select provider —')),
              provOptions.map((pid) => {
                const cnt = (modelsByProvider.map[pid] || []).length
                return h('option', { key: pid, value: pid }, `${modelsByProvider.labels[pid] || pid}（${cnt}）`)
              }))),
          h('div', {
            ref: (el) => { if (pickerRefs.current) pickerRefs.current[roleKey] = el },
            style: { display: 'grid', gap: 4, fontSize: 12 },
          },
            h('span', { className: 'dmp-sub' }, L('模型（支持搜索）', 'Model (searchable)')),
            h('div', { className: 'dmp-combo' },
              h('button', {
                type: 'button',
                className: 'dmp-combo-btn',
                disabled: busy || (!allModels.length && !ep.provider),
                'aria-expanded': isOpen ? 'true' : 'false',
                onClick: () => setOpenPicker((cur) => (cur === roleKey ? '' : roleKey)),
              },
                h('span', { className: 'dmp-combo-label' },
                  selectedMeta ? (selectedMeta.name || selectedMeta.id) : (ep.model || L('— 选择或搜索模型 —', '— Select or search model —'))),
                selRate ? h('span', { className: 'dmp-tag ' + selTone }, selRate) : null,
                h('span', { className: 'dmp-sub', style: { flex: 'none' } }, isOpen ? '▴' : '▾')),
              isOpen ? h('div', { className: 'dmp-combo-menu' },
                h('div', { className: 'dmp-combo-search' },
                  h('input', {
                    type: 'text',
                    className: 'dmp-input',
                    autoFocus: true,
                    placeholder: L('搜索模型名 / ID / 供应商 / 倍率…', 'Search name / ID / provider / rate…'),
                    value: query,
                    onChange: (e) => setSearchQuery((prev) => ({ ...prev, [roleKey]: e.target.value })),
                    onKeyDown: (e) => {
                      if (e.key === 'Escape') setOpenPicker('')
                      else if (e.key === 'Enter' && filtered.length) {
                        e.preventDefault()
                        pickModel(filtered[0])
                      }
                    },
                  }),
                  query ? h('button', {
                    type: 'button',
                    className: 'dmp-btn sm',
                    title: L('清空搜索', 'Clear search'),
                    onClick: () => setSearchQuery((prev) => ({ ...prev, [roleKey]: '' })),
                  }, '×') : null),
                h('div', { className: 'dmp-inline', style: { justifyContent: 'space-between', padding: '4px 9px', borderBottom: '1px solid var(--dmp-line)', fontSize: 11 } },
                  h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
                    h('input', {
                      type: 'checkbox',
                      checked: crossProv,
                      onChange: (e) => setSearchAllProv((prev) => ({ ...prev, [roleKey]: e.target.checked })),
                    }),
                    h('span', null, L('搜索全部供应商', 'All providers'))),
                  h('span', { className: 'dmp-sub' }, L(`匹配 ${filtered.length} / ${baseList.length}`, `${filtered.length} / ${baseList.length}`))),
                h('div', { className: 'dmp-combo-list' },
                  filtered.length
                    ? filtered.slice(0, 120).map((m) => {
                      const mid = m.id || m.model
                      const activeItem = m.provider === ep.provider && mid === ep.model
                      const rate = formatOrchRateText(m)
                      const tone = rateTagTone(m)
                      const ctx = m.contextWindow > 0 ? fmtCtx(m.contextWindow) : ''
                      return h('button', {
                        key: m.provider + '|' + mid,
                        type: 'button',
                        className: 'dmp-combo-item' + (activeItem ? ' on' : ''),
                        onClick: () => pickModel(m),
                      },
                        h('span', { className: 'dmp-combo-item-main' },
                          h('span', { className: 'dmp-combo-item-name' }, m.name || mid),
                          h('span', { className: 'dmp-combo-item-id' }, crossProv ? `${m.providerLabel || m.provider} · ${mid}` : mid)),
                        rate ? h('span', { className: 'dmp-tag ' + tone }, rate) : null,
                        ctx ? h('span', { className: 'dmp-tag' }, ctx) : null)
                    })
                    : h('div', { className: 'dmp-empty', style: { padding: 12 } }, L('没有匹配的模型', 'No matching models')))) : null)),
          h('div', { style: { display: 'grid', gap: 5, fontSize: 12 } },
            h('span', { className: 'dmp-sub' }, L('思考强度', 'Reasoning effort')),
            h('div', { className: 'dmp-seg-group' },
              h('button', {
                type: 'button',
                className: 'dmp-seg-btn' + (curEffort === '' ? (' on' + (isExec ? ' exec' : '')) : ''),
                disabled: busy || !ep.model,
                onClick: () => setEp({ effort: '' }),
              }, L('默认', 'Default')),
              rawEfforts.map((ef) => {
                const eid = String(ef.id || '')
                const selected = curEffort === eid
                return h('button', {
                  key: eid,
                  type: 'button',
                  className: 'dmp-seg-btn' + (selected ? (' on' + (isExec ? ' exec' : '')) : ''),
                  disabled: busy || !ep.model,
                  title: ef.name || eid,
                  onClick: () => setEp({ effort: eid }),
                }, effortDisplayLabel(eid))
              }),
              effortUnsupported ? h('button', {
                type: 'button',
                className: 'dmp-seg-btn on' + (isExec ? ' exec' : ''),
                disabled: busy,
                title: L('当前模型可能不支持该档位，运行时会自动回退', 'May be unsupported by this model'),
                onClick: () => setEp({ effort: '' }),
              }, `${effortDisplayLabel(curEffort)}*`) : null)))
      }

      if (!cfg || !draft) {
        return h('div', { className: 'dmp-empty' }, err ? h('div', { className: 'dmp-alert err' }, err) : L('加载双模型编排配置中…', 'Loading orchestrator config…'))
      }

      const pMeta = findModelMeta(draft.planner?.provider, draft.planner?.model)
      const eMeta = findModelMeta(draft.executor?.provider, draft.executor?.model)
      const pRateVal = parseOrchRate(pMeta)
      const eRateVal = parseOrchRate(eMeta)
      const pRate = formatOrchRateText(pMeta)
      const eRate = formatOrchRateText(eMeta)
      const estSavings = pRateVal > 0 && eRateVal >= 0 && eRateVal < pRateVal && (eRateVal > 0 || isFreeOrchModel(eMeta))
        ? Math.round(((pRateVal - eRateVal) / pRateVal) * 100)
        : 0
      const chipPos = cfg.chipPosition === 'left' ? 'left' : 'right'
      const runtimeBadge = !cfg.enabled
        ? h('span', { className: 'dmp-tag' }, L('已关闭', 'Disabled'))
        : runtimeMounted
          ? h('span', { className: 'dmp-tag ok' }, L('宿主运行时已就绪', 'Runtime mounted'))
          : runtimeReady
            ? h('span', { className: 'dmp-tag warn' }, L('等待挂载', 'Pending mount'))
            : h('span', { className: 'dmp-tag warn' }, L('等待宿主重启激活', 'Restart host to activate'))

      return h('div', null,
        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' },
            h('span', null, L('双模型编排（Orchestrator）', 'Dual-Model Orchestrator')),
            runtimeBadge,
            renderSaveTag({ dirty, busy, savedAt }),
            pRate || eRate ? h('span', { className: 'dmp-tag accent' }, L(`规划 ${pRate || '默认'} → 执行 ${eRate || '默认'}`, `Plan ${pRate || 'def'} → Exec ${eRate || 'def'}`)) : null,
            h('span', { className: 'dmp-grow' }),
            h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void loadAll(selectedPresetId, true) }, L('刷新模型', 'Refresh models'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap' } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.enabled === true, onClick: () => void updateTopSwitch({ enabled: !cfg.enabled }) }),
                h('span', null, L('启用双模型编排（显示页签与对话框开关）', 'Enable orchestrator'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.defaultSessionActive === true, onClick: () => void updateTopSwitch({ defaultSessionActive: !cfg.defaultSessionActive }) }),
                h('span', null, L('新会话默认开启', 'Enable by default for new chats')))),
            h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap', alignItems: 'center' } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.showChip !== false, onClick: () => void updateTopSwitch({ showChip: cfg.showChip === false }) }),
                h('span', null, L('对话框底下显示「编排」', 'Show composer toggle'))),
              h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
                h('span', { className: 'dmp-sub' }, L('对话框开关位置：', 'Composer toggle position:')),
                h('div', { className: 'dmp-seg-group' },
                  h('button', {
                    type: 'button',
                    className: 'dmp-seg-btn' + (chipPos === 'right' ? ' on' : ''),
                    disabled: busy,
                    onClick: () => { if (chipPos !== 'right') void updateTopSwitch({ chipPosition: 'right' }) },
                  }, L('输入框右侧', 'Right side')),
                  h('button', {
                    type: 'button',
                    className: 'dmp-seg-btn' + (chipPos === 'left' ? ' on' : ''),
                    disabled: busy,
                    onClick: () => { if (chipPos !== 'left') void updateTopSwitch({ chipPosition: 'left' }) },
                  }, L('输入框左侧', 'Left side'))))),
            h('div', { className: 'dmp-note', style: { margin: 0 } },
              L('自适应两阶段协作：纯问答直接回复；小改动快速交接；复杂任务由强推理规划模型只读调研并产出方案，再交由低倍率执行模型写代码与验证，遇到连续失败或方案偏差时自动交回规划模型复核。',
                'Adaptive two-phase loop: pure Q&A answered directly, small follow-ups hand off concisely, complex tasks are planned read-only and executed by the faster/lower-rate model.')),
            h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
              h('span', { className: 'dmp-sub' }, L('当前预设：', 'Preset:')),
              h('select', {
                className: 'dmp-select',
                style: { width: 'auto', minWidth: 180 },
                value: selectedPresetId,
                disabled: busy,
                onChange: (e) => switchSelectedPreset(e.target.value),
              }, (cfg.presets || []).map((p) => h('option', { key: p.id, value: p.id }, p.name))),
              h('input', {
                className: 'dmp-input',
                style: { width: 150 },
                placeholder: L('重命名当前预设', 'Rename preset'),
                value: draft.name || '',
                onChange: (e) => patchDraft({ name: e.target.value }),
              }),
              h('input', {
                className: 'dmp-input',
                style: { width: 140 },
                placeholder: L('新预设名称…', 'New preset name…'),
                value: newPresetName,
                onChange: (e) => setNewPresetName(e.target.value),
              }),
              h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void createPreset() }, L('新建预设', 'New preset')),
              h('button', { type: 'button', className: 'dmp-btn sm danger', disabled: busy || (cfg.presets || []).length <= 1, onClick: () => void removePreset() }, L('删除预设', 'Delete preset'))))),
        h('section', { className: 'dmp-section dmp-overflow-visible' },
          h('div', { className: 'dmp-section-title' },
            h('span', null, L('模型分配', 'Model assignment')),
            h('span', { className: 'dmp-row-meta' }, catalog.source === 'live' ? L('来自宿主实时模型列表', 'Live host catalog') : L('来自插件已同步目录', 'Synced plugin catalog')),
            estSavings > 0 ? h('span', { className: 'dmp-tag ok' }, L(`预计执行省 ~${estSavings}%`, `Est. ~${estSavings}% lower exec rate`)) : null,
            renderSaveTag({ dirty, busy, savedAt }),
            h('span', { className: 'dmp-grow' }),
            dirty ? h('button', { type: 'button', className: 'dmp-btn sm primary', disabled: busy, onClick: () => void savePreset() }, L('保存配置', 'Save config')) : null,
            h('button', {
              type: 'button',
              className: 'dmp-btn sm',
              disabled: busy || (!draft.planner?.model && !draft.executor?.model),
              onClick: swapEndpoints,
            }, L('⇄ 互换规划/执行', '⇄ Swap'))),
          h('div', { className: 'dmp-section-body' },
            recommendations.length ? h('div', { style: { marginBottom: 10 } },
              h('div', { className: 'dmp-orch-rec-head' },
                h('div', { className: 'dmp-sub' }, L('一键推荐配对（连点同一卡片或点「换一批」切换候选，点保存生效）', 'Quick recommended pairs (click again or Shuffle to cycle)')),
                recommendations.some((b) => (b.candidates?.length || 1) > 1) ? h('button', {
                  type: 'button',
                  className: 'dmp-btn sm',
                  disabled: busy,
                  onClick: cycleAllOrchRecs,
                }, L('换一批', 'Shuffle')) : null),
              h('div', { className: 'dmp-orch-rec-bar' },
                recommendations.map((bucket) => {
                  const pool = Array.isArray(bucket.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
                  const curIdx = (recIndices[bucket.key] || 0) % pool.length
                  const rec = pool[curIdx]
                  const pairText = `${formatOrchRecEndpoint(rec.plannerMeta, rec.planner.model)} → ${formatOrchRecEndpoint(rec.executorMeta, rec.executor.model)}`
                  const active = isOrchRecActive(rec)
                  return h('button', {
                    key: bucket.key,
                    type: 'button',
                    className: 'dmp-orch-rec' + (active ? ' active' : ''),
                    disabled: busy,
                    title: pool.length > 1
                      ? L(`${pairText}\n再次点击切换到下一个推荐 (${curIdx + 1}/${pool.length})`, `${pairText}\nClick again for next pick (${curIdx + 1}/${pool.length})`)
                      : pairText,
                    onClick: () => onClickOrchRec(bucket),
                  },
                    h('span', { className: 'dmp-orch-rec-top' },
                      h('span', null, rec.title),
                      pool.length > 1 ? h('span', { className: 'dmp-orch-rec-idx' }, `${curIdx + 1}/${pool.length}`) : null,
                      h('span', { className: 'dmp-grow' }),
                      rec.savingsPct > 0 ? h('span', { className: 'dmp-tag ok' }, L(`省 ${rec.savingsPct}%`, `-${rec.savingsPct}%`)) : null),
                    h('span', { className: 'dmp-orch-rec-pair' }, pairText))
                }))) : null,
            h('div', { className: 'dmp-orch-grid' },
              renderEndpointPicker('planner', L('规划模型（Planner · 强推理 / 只读规划）', 'Planner model'), L('负责调研代码、做架构决策、写清步骤与验证标准；建议选强推理模型。', 'Inspects, decides, and produces actionable plans.')),
              renderEndpointPicker('executor', L('执行模型（Executor · 快速低倍率 / 编码执行）', 'Executor model'), L('负责按计划改代码、跑测试并汇报结果；建议选速度快或倍率低的模型。', 'Carries out edits and verification against the plan.'))),
            (() => {
              const pKind = isTextOnlyOrchEndpoint(draft.planner)
              const eKind = isTextOnlyOrchEndpoint(draft.executor)
              const isCdp = (k) => k === 'trae-cdp' || k === 'doubao-cdp'
              if (!isCdp(pKind) || !isCdp(eKind)) return null
              const labelOf = (k) => (k === 'doubao-cdp' ? '豆包工作 CDP' : 'Trae CDP')
              const sameLabel = pKind === eKind ? labelOf(pKind) : `${labelOf(pKind)} / ${labelOf(eKind)}`
              return h('div', { className: 'dmp-alert warn', style: { margin: '8px 0 0', fontSize: 12 } },
                L(`注意：当前规划与执行端同时选用了纯文本 CDP 桥（${sameLabel}），不支持 DSH 工具调用与 dmp_exit_plan_mode，仅建议用于纯问答体验；开发改代码请点击上方「一键推荐配对」切换为支持工具调用的 API / 直连模型。`,
                  `Note: Both Planner and Executor use text-only CDP bridges (${sameLabel}) without DSH tool calls. Click a recommended pair above for coding tasks.`))
            })())),
        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' }, h('span', null, L('策略与安全护栏', 'Guardrails & cache tuning'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap' } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: draft.readOnlyPlanner !== false, onClick: () => patchDraft((prev) => ({ ...prev, readOnlyPlanner: prev.readOnlyPlanner === false })) }),
                h('span', null, L('规划期只读保护（拦截写入/编辑/删除工具）', 'Read-only planner protection'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: draft.allowDirectQa !== false, onClick: () => patchDraft((prev) => ({ ...prev, allowDirectQa: prev.allowDirectQa === false })) }),
                h('span', null, L('纯问答由规划模型直接回复', 'Direct answers for pure Q&A'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, {
                  on: draft.qaDirectToExecutor === true,
                  onClick: () => {
                    if (draft.qaDirectToExecutor === true) patchDraft({ qaDirectToExecutor: false })
                    else {
                      const w = getTokenRiskWarning('orch_qa_direct')
                      setRiskConfirm({ ...w, onConfirm: () => { patchDraft({ qaDirectToExecutor: true }); setRiskConfirm(null) } })
                    }
                  },
                }),
                h('span', null, L('纯问答前置直连执行模型', 'Pre-route pure Q&A to executor')))),
            h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 } },
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('规划期终端命令策略', 'Planner shell mode')),
                h('select', {
                  className: 'dmp-select',
                  value: draft.plannerShellMode || 'readonly',
                  disabled: busy,
                  onChange: (e) => patchDraft({ plannerShellMode: e.target.value }),
                },
                  h('option', { value: 'readonly' }, L('仅允许只读命令（推荐）', 'Read-only commands only')),
                  h('option', { value: 'deny' }, L('禁止终端命令（最严）', 'Deny shell commands')),
                  h('option', { value: 'allow' }, L('全部允许', 'Allow all commands')))),
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('阶段复核步数间隔（0=关闭）', 'Progress review interval')),
                h('input', {
                  type: 'number',
                  min: 0,
                  max: 200,
                  className: 'dmp-input',
                  value: draft.reviewEverySteps ?? 25,
                  onChange: (e) => patchDraft({ reviewEverySteps: Number(e.target.value) }),
                })),
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('单轮最大重规划次数', 'Max replans per turn')),
                h('input', {
                  type: 'number',
                  min: 0,
                  max: 20,
                  className: 'dmp-input',
                  value: draft.maxReplans ?? 3,
                  onChange: (e) => patchDraft({ maxReplans: Number(e.target.value) }),
                }))),
            h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap', alignItems: 'center' } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, {
                  on: draft.autoTierRouting === true,
                  onClick: () => {
                    if (draft.autoTierRouting === true) patchDraft({ autoTierRouting: false })
                    else {
                      const w = getTokenRiskWarning('orch_auto_tier')
                      setRiskConfirm({ ...w, onConfirm: () => { patchDraft({ autoTierRouting: true }); setRiskConfirm(null) } })
                    }
                  },
                }),
                h('span', null, L('自动分级路由（简单改动少读直交）', 'Auto tier routing'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, { on: draft.compactHandoff !== false, onClick: () => patchDraft({ compactHandoff: draft.compactHandoff === false }) }),
                h('span', null, L('精简交接上下文（防重复读文件）', 'Compact handoff'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, { on: draft.structuredHandoff !== false, onClick: () => patchDraft({ structuredHandoff: draft.structuredHandoff === false }) }),
                h('span', null, L('结构化清单交接（省 ~40% 交接 Token）', 'Structured checklist handoff'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, { on: draft.verifyOnFailure !== false, onClick: () => patchDraft({ verifyOnFailure: draft.verifyOnFailure === false }) }),
                h('span', null, L('连续工具报错自动触发规划复盘纠偏', 'Auto-verify on repeated errors'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, { on: draft.alignSameProviderPrefix !== false, onClick: () => patchDraft({ alignSameProviderPrefix: draft.alignSameProviderPrefix === false }) }),
                h('span', null, L('同源服务商对齐静态前缀保 KV 缓存', 'Align KV prefix on same provider'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, {
                  on: draft.dynamicEffort === true,
                  onClick: () => {
                    if (draft.dynamicEffort === true) patchDraft({ dynamicEffort: false })
                    else {
                      const w = getTokenRiskWarning('orch_dynamic_effort')
                      setRiskConfirm({ ...w, onConfirm: () => { patchDraft({ dynamicEffort: true }); setRiskConfirm(null) } })
                    }
                  },
                }),
                h('span', null, L('短计划自动降执行思考强度', 'Dynamic exec effort'))),
              draft.dynamicEffort === true ? h('select', {
                className: 'dmp-select',
                style: { width: 'auto', minWidth: 90 },
                value: draft.simpleExecEffort || 'low',
                onChange: (e) => patchDraft({ simpleExecEffort: e.target.value }),
              },
                h('option', { value: 'low' }, L('低 (low)', 'low')),
                h('option', { value: 'medium' }, L('中 (medium)', 'medium')),
                h('option', { value: 'off' }, L('关闭思考', 'off'))) : null),
            h('div', { className: 'dmp-note', style: { margin: 0 } },
              L('成本提示：默认每 25 步触发一次阶段复核，避免过频切换打穿 KV 缓存；「规划/执行」分属不同模型时缓存不互通，因此双模型编排最适合多步改代码（整场纯问答直接关编排最省）。「精简交接」无额外缓存代价。',
                'Cost tip: default 25 steps balances oversight and KV-cache reuse; Plan/Exec models do not share KV cache, so orchestrator pays off on multi-step coding tasks.')),
            h('div', { className: 'dmp-note', style: { margin: 0, borderLeftColor: draft.qaDirectToExecutor === true ? '#f59e0b' : undefined } },
              draft.qaDirectToExecutor === true
                ? L('纯问答分流代价（已开启）：简单短问答在进入规划前由本地规则直接切给执行模型（跳过规划调用，省一次强模型费用）；拿不准的提问仍进规划模型（若上方「纯问答由规划模型直接回复」开启，则由规划模型直答不二次交接）。代价：① 规则偶有误判，暗含复杂排查的问题可能答得浅或需 dmp_enter_plan_mode 交回重跑（反多一轮）；② 同会话里「纯问答 ↔ 改代码」交替仍触发双模型 KV 缓存冷启动；③ 跳过规划期只读硬拦截（靠提示词约束）；④ 直答提示词与常规执行提示词前缀不同。',
                  'Direct Q&A pre-routing tradeoffs (ON): simple questions skip the planner and go straight to the executor; ambiguous ones stay in Plan mode. Costs: (1) local rule heuristics may misroute subtle tasks and trigger a handback retry; (2) alternating Q&A and coding in one session still hits separate KV caches; (3) bypasses hard read-only tool blocking; (4) uses a separate direct-Q&A prompt prefix.')
                : L('纯问答策略说明：默认「由规划模型直接回复」是因为请求已进入规划阶段，再转交执行模型反而要多花一次交接和缓存冷启动。若希望开着编排也让简单纯问答走低倍率执行模型，可开启「纯问答前置直连执行模型」——在进规划前用本地规则拦截直连执行，但需承担 4 项代价：偶有误判重跑、同会话问答/改代码切换仍冷启动 KV 缓存、跳过规划期只读硬拦截、直答提示词前缀不同。',
                  'Pure Q&A strategy: by default the planner answers directly because the request is already in Plan mode (handing off to executor adds an extra turn and cold cache). Enabling "Pre-route pure Q&A to executor" intercepts simple Q&A before planning to save cost, at 4 tradeoffs: occasional misrouting/handback, KV cache cold starts when alternating with coding, no hard read-only tool block, and a separate prompt prefix.')),
            err ? h('div', { className: 'dmp-alert err' }, err) : null,
            msg ? h('div', { className: 'dmp-alert ok' }, msg) : null)),
        h('div', { className: 'dmp-sticky-save' + (dirty ? ' dirty' : '') },
          h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void savePreset() }, busy ? L('保存中…', 'Saving…') : L('保存配置', 'Save config')),
          renderSaveTag({ dirty, busy, savedAt }),
          h('span', { className: 'dmp-sub' }, dirty
            ? L('修改尚未保存，点击「保存配置」生效', 'Unsaved changes — click Save config to apply')
            : L('当前配置已保存生效', 'All changes saved'))),
        riskConfirm ? h(ConfirmModal, {
          title: riskConfirm.title,
          message: riskConfirm.message,
          confirmText: riskConfirm.confirmText,
          danger: riskConfirm.danger,
          onConfirm: riskConfirm.onConfirm,
          onCancel: () => setRiskConfirm(null),
        }) : null)
    }

    /* ───────── 视觉桥接（Vision Bridge · 可选双层） ───────── */
    function stripVisionProviderPrefix (name, providerLabel) {
      let s = String(name || '').trim()
      if (!s) return ''
      const prefixes = [
        providerLabel,
        'WorkBuddy 国际站', 'WorkBuddy 国内站', 'WorkBuddy 国际', 'WorkBuddy 国内', 'WorkBuddy',
        '网易有道龙虾', '有道龙虾', 'CodeArts 码道', 'CodeArts', 'Qoder 国际站', 'Qoder 国内站', 'Qoder 国际', 'Qoder 国内', 'Qoder', '千问办公', 'Trae 国际站', 'Trae 国内站', 'Trae 国际', 'Trae 国内', 'Trae',
      ].filter(Boolean)
      for (const p of prefixes) {
        const re = new RegExp('^' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*[·•\\-–—:/]\\s*', 'i')
        if (re.test(s)) { s = s.replace(re, '').trim(); break }
      }
      // 去掉末尾重复的倍率后缀（如 "Hy4.1 flash · 0.03x"），保留纯模型名
      s = s.replace(/\s*[·•]\s*(?:免费|\d+(?:\.\d+)?x|按量\/赠额|按量计费|未标倍率)\s*$/i, '').trim()
      return s || String(name || '').trim()
    }

    function visionRateNumber (m) {
      if (!m || typeof m !== 'object') return null
      if (m.billingDisplay === '免费' || /^0(?:\.0+)?x$/i.test(String(m.creditDisplay || '').trim())) return 0
      if (typeof m.creditMultiplier === 'number' && Number.isFinite(m.creditMultiplier) && m.creditMultiplier > 0) {
        return m.creditMultiplier
      }
      return null
    }

    function classifyVisionModel (m) {
      if (!m || typeof m !== 'object') return null
      const idText = `${m.id || ''} ${m.name || ''}`
      const rateNum = visionRateNumber(m)
      const rateLabel = String(m.creditDisplay || m.billingDisplay || '').trim()
      const ctxLabel = m.contextWindow > 0 ? fmtCtx(m.contextWindow) : ''
      const shortName = stripVisionProviderPrefix(m.name || m.id, m.providerLabel)
      const prov = String(m.provider || '').toLowerCase()
      const isRestrictedChannel = prov === 'workbuddy-global'
      const isReliable = !isRestrictedChannel && (
        ['codearts', 'lobsterai', 'qoder', 'qoder-global', 'qwenwork', 'trae', 'trae-global'].includes(prov) ||
        m.providerKind === 'apikey'
      )
      let tier = 'balanced'
      let traitTag = L('均衡识图', 'Balanced')
      let traitTone = ''
      let traitDesc = L('精度与积分消耗兼顾，适合通用界面与报错截图', 'Balanced OCR accuracy and credit cost')
      const isFlagship = /(?:^|[-_/.\s])(max|pro|ultra|ultimate|opus|sonnet|gpt-5|gpt-4o(?!-mini)|gemini-2\.5-pro|gemini-3|glm-5\.4|kimi-k3(?!\.2-flash)|claude|qwen4-max|qwen3\.8-max)/i.test(idText) && !/flash|mini|lite|fast|efficient/i.test(idText)
      const isEconomy = (rateNum === 0) || (rateNum !== null && rateNum <= 0.12) || /(?:^|[-_/.\s])(flash|mini|lite|fast|efficient|nano|haiku|turbo)/i.test(idText)
      if (isFlagship && (rateNum === null || rateNum >= 0.25)) {
        tier = 'flagship'
        traitTag = L('高精旗舰', 'Flagship')
        traitTone = 'accent'
        traitDesc = L('高精度 OCR、复杂图表与长代码截图', 'High-accuracy OCR & complex UI/code')
      } else if (isEconomy) {
        tier = 'economy'
        traitTag = L('极速省积分', 'Fast & low cost')
        traitTone = 'ok'
        traitDesc = L('低倍率快速转写，适合日常截图与高频发图', 'Low-cost fast transcription for daily screenshots')
      }
      const suitBonus = isReliable ? 0 : (isRestrictedChannel ? 500 : 120)
      return {
        tier,
        traitTag,
        traitTone,
        traitDesc,
        rateNum,
        rateLabel,
        ctxLabel,
        shortName,
        isReliable,
        isRestrictedChannel,
        suitBonus,
      }
    }

    function computeVisionRecommendations (models) {
      const list = Array.isArray(models) ? models : []
      const multi = list
        .filter((m) => m && m.multimodal === true)
        .map((m) => ({ m, c: classifyVisionModel(m) }))
      if (!multi.length) return []

      const familyKey = (x) => {
        const bare = String(x.m.id || '').split('/').pop().toLowerCase()
        return bare.replace(/-(?:paid|sg|preview|latest|\d{4,})$/g, '')
      }
      const rateScore = (x) => (x.c.rateNum !== null ? x.c.rateNum : 99)
      const ctxVal = (x) => Number(x.m.contextWindow || 0)

      const byEconomy = multi.slice().sort((a, b) =>
        a.c.suitBonus - b.c.suitBonus ||
        (a.c.tier === 'economy' ? 0 : 1) - (b.c.tier === 'economy' ? 0 : 1) ||
        rateScore(a) - rateScore(b) ||
        ctxVal(b) - ctxVal(a))
      const byBalanced = multi.slice().sort((a, b) =>
        a.c.suitBonus - b.c.suitBonus ||
        (a.c.tier === 'balanced' ? 0 : (a.c.tier === 'economy' ? 1 : 2)) - (b.c.tier === 'balanced' ? 0 : (b.c.tier === 'economy' ? 1 : 2)) ||
        (a.c.rateNum !== null && a.c.rateNum >= 0.08 && a.c.rateNum <= 0.6 ? 0 : 1) - (b.c.rateNum !== null && b.c.rateNum >= 0.08 && b.c.rateNum <= 0.6 ? 0 : 1) ||
        ctxVal(b) - ctxVal(a) ||
        rateScore(a) - rateScore(b))
      const byFlagship = multi.slice().sort((a, b) =>
        a.c.suitBonus - b.c.suitBonus ||
        (a.c.tier === 'flagship' ? 0 : 1) - (b.c.tier === 'flagship' ? 0 : 1) ||
        ctxVal(b) - ctxVal(a) ||
        rateScore(a) - rateScore(b))

      const MAX_POOL = 8
      const makeVisionTriple = (key, title, badgePrefix, tone, desc, fastItem, deepItem, fbItem) => {
        if (!fastItem) return null
        const fastRate = fastItem.c.rateLabel || ''
        const deepRate = deepItem?.c?.rateLabel || ''
        const badge = key === 'flagship' && deepRate
          ? `${badgePrefix} · ${L('细', 'D')} ${deepRate}`
          : (fastRate ? `${badgePrefix} · ${fastRate}` : badgePrefix)
        return {
          key,
          title,
          badge,
          tone,
          desc,
          fast: fastItem.m,
          fastClass: fastItem.c,
          deep: deepItem?.m || null,
          deepClass: deepItem?.c || null,
          fallback: fbItem?.m || null,
          fallbackClass: fbItem?.c || null,
        }
      }

      const rankDeepPool = (fastItem, usedDeepIds) => multi
        .filter((x) => x.m.id !== fastItem.m.id && familyKey(x) !== familyKey(fastItem))
        .slice()
        .sort((a, b) => {
          if (a.c.suitBonus !== b.c.suitBonus) return a.c.suitBonus - b.c.suitBonus
          const tierRank = (t) => (t === 'flagship' ? 0 : (t === 'balanced' ? 1 : 2))
          if (tierRank(a.c.tier) !== tierRank(b.c.tier)) return tierRank(a.c.tier) - tierRank(b.c.tier)
          const usedA = usedDeepIds.has(a.m.id) ? 1 : 0
          const usedB = usedDeepIds.has(b.m.id) ? 1 : 0
          if (usedA !== usedB) return usedA - usedB
          return ctxVal(b) - ctxVal(a) || rateScore(a) - rateScore(b)
        })

      const rankFallbackPool = (fastItem, deepItem, usedFallbackIds) => {
        const excludeIds = new Set([fastItem.m.id, deepItem?.m?.id].filter(Boolean))
        const excludeFams = new Set([familyKey(fastItem), deepItem ? familyKey(deepItem) : ''].filter(Boolean))
        return multi
          .filter((x) => !excludeIds.has(x.m.id) && !excludeFams.has(familyKey(x)))
          .slice()
          .sort((a, b) => {
            const diffFastA = a.m.provider !== fastItem.m.provider ? 0 : 1
            const diffFastB = b.m.provider !== fastItem.m.provider ? 0 : 1
            if (diffFastA !== diffFastB) return diffFastA - diffFastB
            const diffDeepA = (deepItem && a.m.provider !== deepItem.m.provider) ? 0 : 1
            const diffDeepB = (deepItem && b.m.provider !== deepItem.m.provider) ? 0 : 1
            if (diffDeepA !== diffDeepB) return diffDeepA - diffDeepB
            if (a.c.suitBonus !== b.c.suitBonus) return a.c.suitBonus - b.c.suitBonus
            const usedA = usedFallbackIds.has(a.m.id) ? 1 : 0
            const usedB = usedFallbackIds.has(b.m.id) ? 1 : 0
            if (usedA !== usedB) return usedA - usedB
            return rateScore(a) - rateScore(b) || ctxVal(b) - ctxVal(a)
          })
      }

      const tripleKey = (f, d, b) => `${f?.m?.id || ''}|${d?.m?.id || ''}|${b?.m?.id || ''}`
      const out = []
      const usedPrimaryIds = new Set()
      const usedDeepIds = new Set()
      const usedFamilies = new Set()
      const usedFallbackIds = new Set()
      const pickUnique = (arr, preferDiffProvFrom) => {
        if (preferDiffProvFrom) {
          const hit = arr.find((x) => !usedPrimaryIds.has(x.m.id) && !usedFamilies.has(familyKey(x)) && x.m.provider !== preferDiffProvFrom)
          if (hit) return hit
        }
        return arr.find((x) => !usedPrimaryIds.has(x.m.id) && !usedFamilies.has(familyKey(x))) ||
          arr.find((x) => !usedPrimaryIds.has(x.m.id)) ||
          null
      }

      const addTriple = (pool, seen, key, title, badgePrefix, tone, desc, fastItem, deepItem, fbItem) => {
        if (pool.length >= MAX_POOL || !fastItem) return
        const k = tripleKey(fastItem, deepItem, fbItem)
        if (seen.has(k)) return
        const t = makeVisionTriple(key, title, badgePrefix, tone, desc, fastItem, deepItem, fbItem)
        if (!t) return
        seen.add(k)
        pool.push(t)
      }

      const ecoTitle = L('极致省积分', 'Lowest cost')
      const ecoBadge = L('最省', 'Low')
      const ecoDesc = L('粗读极速省钱 + 均衡细读 + 跨供应商备用', 'Ultra-fast coarse + balanced deep + cross-provider fallback')
      const ecoFast = pickUnique(byEconomy, '')
      if (ecoFast) {
        usedPrimaryIds.add(ecoFast.m.id)
        usedFamilies.add(familyKey(ecoFast))
        const balDeep = byBalanced.find((x) => x.m.id !== ecoFast.m.id && familyKey(x) !== familyKey(ecoFast)) || rankDeepPool(ecoFast, usedDeepIds)[0] || null
        if (balDeep) usedDeepIds.add(balDeep.m.id)
        const ecoFb = rankFallbackPool(ecoFast, balDeep, usedFallbackIds)[0] || null
        if (ecoFb) usedFallbackIds.add(ecoFb.m.id)
        const ecoPool = []
        const ecoSeen = new Set()
        addTriple(ecoPool, ecoSeen, 'economy', ecoTitle, ecoBadge, 'ok', ecoDesc, ecoFast, balDeep, ecoFb)
        for (const f of byEconomy.slice(0, 5)) {
          if (ecoPool.length >= MAX_POOL) break
          const dands = byBalanced.filter((x) => x.m.id !== f.m.id && familyKey(x) !== familyKey(f)).slice(0, 2)
          const fallbackPoolD = dands.length ? dands : rankDeepPool(f, new Set()).slice(0, 2)
          for (const d of (fallbackPoolD.length ? fallbackPoolD : [null])) {
            const fbs = rankFallbackPool(f, d, new Set()).slice(0, 2)
            addTriple(ecoPool, ecoSeen, 'economy', ecoTitle, ecoBadge, 'ok', ecoDesc, f, d, fbs[0] || null)
            if (ecoPool.length >= MAX_POOL) break
          }
        }
        out.push({ ...ecoPool[0], candidates: ecoPool })
      }

      const balTitle = L('均衡识图', 'Balanced')
      const balBadge = L('均衡', 'Bal')
      const balDesc = L('均衡粗读 + 旗舰细读 + 跨供应商秒切', 'Balanced coarse + flagship deep + instant fallback')
      const balFast = pickUnique(byBalanced, ecoFast?.m?.provider || '')
      if (balFast) {
        usedPrimaryIds.add(balFast.m.id)
        usedFamilies.add(familyKey(balFast))
        const flagDeep = byFlagship.find((x) => x.m.id !== balFast.m.id && familyKey(x) !== familyKey(balFast)) || rankDeepPool(balFast, usedDeepIds)[0] || null
        if (flagDeep) usedDeepIds.add(flagDeep.m.id)
        const balFb = rankFallbackPool(balFast, flagDeep, usedFallbackIds)[0] || null
        if (balFb) usedFallbackIds.add(balFb.m.id)
        const balPool = []
        const balSeen = new Set()
        addTriple(balPool, balSeen, 'balanced', balTitle, balBadge, '', balDesc, balFast, flagDeep, balFb)
        for (const f of byBalanced.slice(0, 5)) {
          if (balPool.length >= MAX_POOL) break
          const dands = byFlagship.filter((x) => x.m.id !== f.m.id && familyKey(x) !== familyKey(f)).slice(0, 2)
          const fallbackPoolD = dands.length ? dands : rankDeepPool(f, new Set()).slice(0, 2)
          for (const d of (fallbackPoolD.length ? fallbackPoolD : [null])) {
            const fbs = rankFallbackPool(f, d, new Set()).slice(0, 2)
            addTriple(balPool, balSeen, 'balanced', balTitle, balBadge, '', balDesc, f, d, fbs[0] || null)
            if (balPool.length >= MAX_POOL) break
          }
        }
        out.push({ ...balPool[0], candidates: balPool })
      }

      const flagTitle = L('高精旗舰', 'Flagship')
      const flagBadge = L('高精', 'Pro')
      const flagDesc = L('快模型粗扫 + 旗舰模型精读 + 异源兜底', 'Fast coarse + top flagship deep + diverse fallback')
      const flagMain = pickUnique(byFlagship, balFast?.m?.provider || '')
      if (flagMain) {
        usedPrimaryIds.add(flagMain.m.id)
        usedFamilies.add(familyKey(flagMain))
        const fastForFlag = byEconomy.find((x) => x.m.id !== flagMain.m.id && x.m.provider !== flagMain.m.provider) || byEconomy[0] || null
        const primaryFast = (fastForFlag && fastForFlag.m.id !== flagMain.m.id) ? fastForFlag : flagMain
        const flagFb = rankFallbackPool(primaryFast, flagMain, usedFallbackIds)[0] || null
        const flagPool = []
        const flagSeen = new Set()
        addTriple(flagPool, flagSeen, 'flagship', flagTitle, flagBadge, 'accent', flagDesc, primaryFast, flagMain, flagFb)
        for (const d of byFlagship.slice(0, 5)) {
          if (flagPool.length >= MAX_POOL) break
          const fastCands = byEconomy.filter((x) => x.m.id !== d.m.id && x.m.provider !== d.m.provider).slice(0, 2)
          const altFast = fastCands.length ? fastCands : [d]
          for (const f of altFast) {
            const fbs = rankFallbackPool(f, d, new Set()).slice(0, 2)
            addTriple(flagPool, flagSeen, 'flagship', flagTitle, flagBadge, 'accent', flagDesc, f, d, fbs[0] || null)
            if (flagPool.length >= MAX_POOL) break
          }
        }
        out.push({ ...flagPool[0], candidates: flagPool })
      }
      return out
    }

    function VisionBridgeTab () {
      const [status, setStatus] = useState(null)
      const [cfg, setCfg] = useState(null)
      const [selectedPresetId, setSelectedPresetId] = useState('')
      const [draft, setDraft] = useState(null)
      const [newPresetName, setNewPresetName] = useState('')
      const [models, setModels] = useState([])
      const [openPicker, setOpenPicker] = useState('')
      const [slotProvider, setSlotProvider] = useState({ fast: '', deep: '', fallback: '' })
      const [searchQ, setSearchQ] = useState({ fast: '', deep: '', fallback: '' })
      const [searchAllProv, setSearchAllProv] = useState({ fast: false, deep: false, fallback: false })
      const [onlyMultimodal, setOnlyMultimodal] = useState({ fast: true, deep: true, fallback: true })
      const [busy, setBusy] = useState(false)
      const [testingSlot, setTestingSlot] = useState('')
      const [engDraft, setEngDraft] = useState(null)
      const [engTesting, setEngTesting] = useState('')
      const [engTestOut, setEngTestOut] = useState(null)
      const [dirty, setDirty] = useState(false)
      const [savedAt, setSavedAt] = useState(null)
      const [err, setErr] = useState('')
      const [msg, setMsg] = useState('')
      const [testOut, setTestOut] = useState(null)
      const [riskConfirm, setRiskConfirm] = useState(null)
      const [recIndices, setRecIndices] = useState({ economy: 0, balanced: 0, flagship: 0 })
      const pickerRefs = useRef({ fast: null, deep: null, fallback: null })

      const syncProvidersFromPreset = (hit, curList) => {
        const fastId = hit?.primaryFastModel || hit?.primaryModel || ''
        const deepId = hit?.primaryDeepModel || ''
        const fbId = hit?.fallbackModel || ''
        const f1 = curList.find((m) => m.id === fastId)
        const f2 = curList.find((m) => m.id === deepId)
        const f3 = curList.find((m) => m.id === fbId)
        setSlotProvider({
          fast: f1?.provider || '',
          deep: f2?.provider || '',
          fallback: f3?.provider || '',
        })
      }

      const applyLoaded = useCallback((stRes, list, preferredId) => {
        const c = stRes?.config || null
        if (!c) return
        setStatus(stRes)
        setCfg(c)
        const presets = Array.isArray(c.presets) && c.presets.length
          ? c.presets
          : [{
              id: 'default',
              name: L('默认视觉识图', 'Default Vision'),
              primaryFastModel: c.primaryFastModel || c.primaryModel || '',
              primaryDeepModel: c.primaryDeepModel || '',
              primaryModel: c.primaryModel || '',
              fallbackModel: c.fallbackModel || '',
              autoDeepOnComplex: c.autoDeepOnComplex !== false,
              mode: c.mode || 'auto',
              maxConcurrency: c.maxConcurrency ?? 3,
              maxOutputTokens: c.maxOutputTokens ?? 1024,
              timeoutMs: c.timeoutMs ?? 45000,
              customPrompt: c.customPrompt || '',
            }]
        const targetId = preferredId && presets.some((p) => p.id === preferredId)
          ? preferredId
          : (c.activePresetId || presets[0].id)
        const hit = presets.find((p) => p.id === targetId) || presets[0]
        setSelectedPresetId(targetId)
        setDraft({
          ...hit,
          primaryFastModel: hit.primaryFastModel || hit.primaryModel || '',
          primaryDeepModel: hit.primaryDeepModel || '',
          autoDeepOnComplex: hit.autoDeepOnComplex !== false,
        })
        const initEngSettings = {}
        for (const e of (Array.isArray(stRes?.engines) ? stRes.engines : [])) {
          initEngSettings[e.id] = { url: e.url || '', model: e.model || '', apiKey: '', secretKey: '', clearKey: false, clearSecret: false }
        }
        setEngDraft({
          engineRoutingMode: c.engineRoutingMode || 'gateway-first',
          allowPrivateEndpoints: c.allowPrivateEndpoints === true,
          ocrFirstHybrid: c.ocrFirstHybrid === true,
          ocrMinChars: c.ocrMinChars ?? 24,
          compressImages: c.compressImages === true,
          maxImageDim: c.maxImageDim ?? 1600,
          perceptualCache: c.perceptualCache !== false,
          enabledEngines: Array.isArray(c.enabledEngines) ? c.enabledEngines.slice() : [],
          engineOrder: Array.isArray(c.engineOrder) ? c.engineOrder.slice() : (Array.isArray(stRes?.engines) ? stRes.engines.map((e) => e.id) : []),
          engineSettings: initEngSettings,
        })
        syncProvidersFromPreset(hit, Array.isArray(list) ? list : models)
        setDirty(false)
      }, [models])

      const loadAll = useCallback(async (preferredId) => {
        setErr('')
        try {
          const [st, cat] = await Promise.all([
            api('GET', '/vision-bridge/config'),
            api('GET', '/vision-bridge/models').catch(() => ({ models: [] })),
          ])
          const list = Array.isArray(cat?.models) ? cat.models : []
          setModels(list)
          applyLoaded(st, list, preferredId)
        } catch (e) {
          setErr(e?.message || L('加载视觉桥接配置失败', 'Failed to load vision bridge config'))
        }
      }, [applyLoaded])

      useEffect(() => { void loadAll() }, [])

      useEffect(() => {
        if (!openPicker) return undefined
        const onDoc = (e) => {
          const node = pickerRefs.current && pickerRefs.current[openPicker]
          if (node && typeof node.contains === 'function' && !node.contains(e.target)) {
            setOpenPicker('')
          }
        }
        const onKey = (e) => {
          if (e.key === 'Escape') setOpenPicker('')
        }
        if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('mousedown', onDoc)
        if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('keydown', onKey)
        return () => {
          if (typeof document !== 'undefined' && document.removeEventListener) document.removeEventListener('mousedown', onDoc)
          if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('keydown', onKey)
        }
      }, [openPicker])

      const patchDraft = (patch) => {
        setDraft((prev) => ({ ...(prev || {}), ...patch }))
        setDirty(true)
        setMsg('')
      }

      const updateTopSwitch = async (patch) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const res = await api('POST', '/vision-bridge/config', patch)
          if (patch.activePresetId !== undefined) {
            applyLoaded(res, models, patch.activePresetId)
          } else {
            setStatus(res)
            setCfg(res?.config || cfg)
          }
          if (typeof patch.enabled === 'boolean') {
            if (typeof window.__dmpSetVisionEnabled === 'function') window.__dmpSetVisionEnabled(patch.enabled)
            else notifyVisionChanged(patch.enabled)
          } else {
            notifyVisionChanged(res?.config?.enabled === true)
          }
          setSavedAt(Date.now())
          setMsg(L('已保存设置。', 'Saved.'))
        } catch (e) {
          setErr(e?.message || L('保存设置失败', 'Failed to save'))
        } finally {
          setBusy(false)
        }
      }

      const patchEngDraft = (patch) => {
        setEngDraft((prev) => ({ ...(prev || {}), ...patch }))
        setDirty(true)
        setMsg('')
      }

      const patchEngSetting = (id, patch) => {
        setEngDraft((prev) => {
          const cur = prev?.engineSettings || {}
          return {
            ...(prev || {}),
            engineSettings: {
              ...cur,
              [id]: { ...(cur[id] || {}), ...patch },
            },
          }
        })
        setDirty(true)
        setMsg('')
      }

      const toggleVisionEngine = (id) => {
        setEngDraft((prev) => {
          const cur = new Set(prev?.enabledEngines || [])
          if (cur.has(id)) cur.delete(id)
          else cur.add(id)
          return { ...(prev || {}), enabledEngines: Array.from(cur) }
        })
        setDirty(true)
        setMsg('')
      }

      const moveVisionEngine = (id, delta) => {
        setEngDraft((prev) => {
          const order = Array.isArray(prev?.engineOrder) ? prev.engineOrder.slice() : []
          const idx = order.indexOf(id)
          const nextIdx = idx + delta
          if (idx < 0 || nextIdx < 0 || nextIdx >= order.length) return prev
          const tmp = order[idx]
          order[idx] = order[nextIdx]
          order[nextIdx] = tmp
          return { ...(prev || {}), engineOrder: order }
        })
        setDirty(true)
        setMsg('')
      }

      const buildEngineSavePayload = () => {
        if (!engDraft) return null
        const settingsOut = {}
        for (const [id, s] of Object.entries(engDraft.engineSettings || {})) {
          if (!s || typeof s !== 'object') continue
          const entry = { url: String(s.url || '').trim(), model: String(s.model || '').trim() }
          if (s.clearKey) entry.clearKey = true
          else if (String(s.apiKey || '').trim()) entry.apiKey = String(s.apiKey).trim()
          if (s.clearSecret) entry.clearSecret = true
          else if (String(s.secretKey || '').trim()) entry.secretKey = String(s.secretKey).trim()
          settingsOut[id] = entry
        }
        return {
          engineRoutingMode: engDraft.engineRoutingMode || 'gateway-first',
          allowPrivateEndpoints: engDraft.allowPrivateEndpoints === true,
          ocrFirstHybrid: engDraft.ocrFirstHybrid === true,
          ocrMinChars: Number(engDraft.ocrMinChars) || 24,
          compressImages: engDraft.compressImages === true,
          maxImageDim: Number(engDraft.maxImageDim) || 1600,
          perceptualCache: engDraft.perceptualCache !== false,
          enabledEngines: Array.isArray(engDraft.enabledEngines) ? engDraft.enabledEngines : [],
          engineOrder: Array.isArray(engDraft.engineOrder) ? engDraft.engineOrder : [],
          engineSettings: settingsOut,
        }
      }

      const runVisionEngineTest = async (id) => {
        setEngTesting(id); setEngTestOut(null); setErr('')
        try {
          if (dirty) {
            const engPayload = buildEngineSavePayload()
            if (engPayload) {
              const saved = await api('POST', '/vision-bridge/config', engPayload)
              setStatus(saved)
              setCfg(saved?.config || cfg)
            }
          }
          const res = await api('POST', '/vision-bridge/test-engine', { engine: id, detail: 'fast' })
          setEngTestOut(res)
          if (res?.ok) {
            const st = await api('GET', '/vision-bridge/config').catch(() => null)
            if (st) { setStatus(st); setCfg(st?.config || cfg) }
          }
        } catch (e) {
          setEngTestOut({ ok: false, engine: id, ms: 0, error: e?.message || L('测试失败', 'Test failed') })
        } finally {
          setEngTesting('')
        }
      }

      const savePreset = async () => {
        if (!draft) return
        setBusy(true); setErr(''); setMsg('')
        try {
          await api('POST', '/vision-bridge/preset', { ...draft, setActive: true })
          const engPayload = buildEngineSavePayload()
          const res = engPayload
            ? await api('POST', '/vision-bridge/config', engPayload)
            : await api('GET', '/vision-bridge/config')
          applyLoaded(res, models, draft.id)
          notifyVisionChanged(res?.config?.enabled === true)
          setSavedAt(Date.now())
          setMsg(L('已保存视觉识别配置与分层引擎。', 'Vision bridge & engines saved.'))
        } catch (e) {
          setErr(e?.message || L('保存视觉配置失败', 'Failed to save vision config'))
        } finally {
          setBusy(false)
        }
      }

      const createPreset = async () => {
        const name = newPresetName.trim() || L('新视觉预设', 'New vision preset')
        setBusy(true); setErr(''); setMsg('')
        try {
          const base = draft ? { ...draft } : {}
          delete base.id
          const res = await api('POST', '/vision-bridge/preset', { ...base, name, setActive: true })
          setNewPresetName('')
          applyLoaded(res, models, res?.preset?.id)
          notifyVisionChanged(res?.config?.enabled === true)
          setSavedAt(Date.now())
          setMsg(L('已创建新视觉预设。', 'Vision preset created.'))
        } catch (e) {
          setErr(e?.message || L('创建视觉预设失败', 'Failed to create vision preset'))
        } finally {
          setBusy(false)
        }
      }

      const removePreset = async () => {
        if (!draft?.id || (cfg?.presets || []).length <= 1) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const res = await api('DELETE', '/vision-bridge/preset/' + encodeURIComponent(draft.id))
          applyLoaded(res, models, res?.config?.activePresetId)
          notifyVisionChanged(res?.config?.enabled === true)
          setSavedAt(Date.now())
          setMsg(L('已删除视觉预设。', 'Vision preset deleted.'))
        } catch (e) {
          setErr(e?.message || L('删除视觉预设失败', 'Failed to delete vision preset'))
        } finally {
          setBusy(false)
        }
      }

      const switchSelectedPreset = (id) => {
        setSelectedPresetId(id)
        setOpenPicker('')
        setDirty(false)
        const hit = (cfg?.presets || []).find((p) => p.id === id)
        if (hit) {
          setDraft({
            ...hit,
            primaryFastModel: hit.primaryFastModel || hit.primaryModel || '',
            primaryDeepModel: hit.primaryDeepModel || '',
            autoDeepOnComplex: hit.autoDeepOnComplex !== false,
          })
          syncProvidersFromPreset(hit, models)
        }
      }

      const runTest = async (which) => {
        const model = which === 'fallback'
          ? (draft?.fallbackModel || '')
          : (which === 'deep' ? (draft?.primaryDeepModel || '') : (draft?.primaryFastModel || draft?.primaryModel || ''))
        const detail = which === 'deep' ? 'deep' : 'fast'
        if (!model) {
          setErr(L('请先选择要测试的视觉模型。', 'Select a vision model first.'))
          return
        }
        setTestingSlot(which); setErr(''); setTestOut(null)
        try {
          const res = await api('POST', '/vision-bridge/test', { model, detail })
          setTestOut({ ...res, slot: which })
        } catch (e) {
          setTestOut({ ok: false, slot: which, model, ms: 0, error: e?.message || L('视觉模型测试异常', 'Vision model test error') })
        } finally {
          setTestingSlot('')
        }
      }

      const clearVisionCache = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const res = await api('POST', '/vision-bridge/cache/clear', {})
          setStatus(res)
          setMsg(L('已清空识图描述缓存与图片内存缓存。', 'Vision description and image caches cleared.'))
        } catch (e) {
          setErr(e?.message || L('清空缓存失败', 'Failed to clear cache'))
        } finally {
          setBusy(false)
        }
      }

      const providersInfo = useMemo(() => {
        const map = {}
        const mmCount = {}
        const order = []
        const labels = {}
        for (const m of models) {
          const pid = m?.provider || ''
          if (!pid) continue
          if (!map[pid]) { map[pid] = []; mmCount[pid] = 0; order.push(pid); labels[pid] = m.providerLabel || pid }
          map[pid].push(m)
          if (m.multimodal === true) mmCount[pid] += 1
        }
        order.sort((a, b) => (mmCount[b] - mmCount[a]) || String(labels[a] || a).localeCompare(String(labels[b] || b), 'zh'))
        return { order, map, mmCount, labels }
      }, [models])

      const recs = useMemo(() => computeVisionRecommendations(models), [models])
      const findMeta = (id) => models.find((m) => m.id === id) || null

      const applyRecommendation = (rec, idx, total) => {
        if (!rec?.fast) return
        const patch = {
          primaryFastModel: rec.fast.id,
          primaryModel: rec.fast.id,
          ...(rec.deep ? { primaryDeepModel: rec.deep.id } : {}),
          ...(rec.fallback ? { fallbackModel: rec.fallback.id } : {}),
        }
        patchDraft(patch)
        setSlotProvider({
          fast: rec.fast.provider || '',
          deep: rec.deep?.provider || '',
          fallback: rec.fallback?.provider || '',
        })
        setOpenPicker('')
        setErr('')
        const fastTxt = rec.fastClass?.shortName || rec.fast.id
        const deepTxt = rec.deep ? (rec.deepClass?.shortName || rec.deep.id) : '—'
        const fbTxt = rec.fallback ? (rec.fallbackClass?.shortName || rec.fallback.id) : '—'
        const suffix = total > 1 ? ` (${(idx || 0) + 1}/${total})` : ''
        setMsg(L(`已填入「${rec.title}」${suffix}：粗读 ${fastTxt} · 细读 ${deepTxt} → 备用 ${fbTxt}，点击下方「保存配置」生效。`, `Applied "${rec.title}"${suffix}: Fast ${fastTxt} · Deep ${deepTxt} → Fallback ${fbTxt}. Click Save config.`))
      }

      const isVisionRecActive = (rec) => !!(
        rec?.fast &&
        (draft?.primaryFastModel || draft?.primaryModel || '') === rec.fast.id &&
        (!rec.deep || (draft?.primaryDeepModel || '') === rec.deep.id) &&
        (!rec.fallback || (draft?.fallbackModel || '') === rec.fallback.id)
      )

      const onClickVisionRec = (bucket) => {
        const pool = Array.isArray(bucket?.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
        const curIdx = (recIndices[bucket.key] || 0) % pool.length
        const curRec = pool[curIdx]
        if (pool.length > 1 && isVisionRecActive(curRec)) {
          const nextIdx = (curIdx + 1) % pool.length
          setRecIndices((prev) => ({ ...prev, [bucket.key]: nextIdx }))
          applyRecommendation(pool[nextIdx], nextIdx, pool.length)
        } else {
          applyRecommendation(curRec, curIdx, pool.length)
        }
      }

      const cycleAllVisionRecs = () => {
        setRecIndices((prev) => {
          const next = { ...prev }
          for (const bucket of recs) {
            const len = Array.isArray(bucket?.candidates) ? bucket.candidates.length : 1
            if (len > 1) next[bucket.key] = ((prev[bucket.key] || 0) + 1) % len
          }
          return next
        })
      }

      const swapFastDeep = () => {
        const fastM = String(draft?.primaryFastModel || draft?.primaryModel || '')
        const deepM = String(draft?.primaryDeepModel || '')
        if (!fastM && !deepM) return
        patchDraft({ primaryFastModel: deepM, primaryDeepModel: fastM, primaryModel: deepM || fastM })
        setSlotProvider((prev) => ({ ...prev, fast: prev.deep || '', deep: prev.fast || '' }))
        setOpenPicker('')
        setMsg(L('已互换粗读与细读模型，点击「保存配置」生效。', 'Swapped Coarse and Fine models. Click Save config.'))
      }

      const slotMeta = (slotKey) => {
        if (slotKey === 'deep') return { field: 'primaryDeepModel', tag: L('主·细读', 'Deep'), tagCls: 'accent', cardCls: 'plan', testLabel: L('测试细读', 'Test') }
        if (slotKey === 'fallback') return { field: 'fallbackModel', tag: L('备用秒切', 'Fallback'), tagCls: 'ok', cardCls: 'exec', testLabel: L('测试备用', 'Test') }
        return { field: 'primaryFastModel', tag: L('主·粗读', 'Fast'), tagCls: 'accent', cardCls: 'plan', testLabel: L('测试粗读', 'Test') }
      }

      const renderModelSlot = (slotKey, title, subtitle) => {
        const sm = slotMeta(slotKey)
        const field = sm.field
        const val = String(draft?.[field] || (slotKey === 'fast' ? (draft?.primaryModel || '') : ''))
        const meta = val ? findMeta(val) : null
        const trait = meta ? classifyVisionModel(meta) : null
        const curProv = slotProvider[slotKey] !== undefined ? slotProvider[slotKey] : (meta?.provider || '')
        const isOpen = openPicker === slotKey
        const crossProv = Boolean(searchAllProv[slotKey]) || !curProv
        const mmOnly = onlyMultimodal[slotKey] !== false
        const qNorm = String(searchQ[slotKey] || '').trim().toLowerCase()
        const baseList = crossProv ? models : (providersInfo.map[curProv] || [])
        const scopedList = mmOnly ? baseList.filter((m) => m.multimodal === true) : baseList
        const filtered = qNorm
          ? scopedList.filter((m) => `${m.name || ''} ${m.id || ''} ${m.providerLabel || ''} ${m.creditDisplay || ''} ${m.billingDisplay || ''}`.toLowerCase().includes(qNorm))
          : scopedList
        const isTesting = testingSlot === slotKey
        const updateField = (nextId) => {
          patchDraft(slotKey === 'fast' ? { primaryFastModel: nextId, primaryModel: nextId } : { [field]: nextId })
        }
        const pickModel = (m) => {
          if (!m) return
          updateField(m.id)
          setSlotProvider((prev) => ({ ...prev, [slotKey]: m.provider || '' }))
          setOpenPicker('')
        }

        return h('div', { className: 'dmp-orch-card ' + sm.cardCls },
          h('div', { className: 'dmp-orch-card-head' },
            h('span', { className: 'dmp-tag ' + sm.tagCls }, sm.tag),
            h('span', { style: { fontWeight: 600 } }, title),
            h('span', { className: 'dmp-grow' }),
            trait ? h('span', { className: 'dmp-tag ' + (trait.traitTone || '') }, trait.traitTag) : null,
            meta && !meta.multimodal ? h('span', { className: 'dmp-tag warn' }, L('非多模态', 'Text')) : null,
            trait?.rateLabel ? h('span', { className: 'dmp-tag' }, trait.rateLabel) : null,
            trait?.ctxLabel ? h('span', { className: 'dmp-tag' }, trait.ctxLabel) : null),
          meta && trait
            ? h('div', { className: 'dmp-note', style: { margin: 0 } },
              L(`特点：${trait.traitTag} · ${trait.traitDesc}（${meta.providerLabel || meta.provider}${trait.rateLabel ? ' · ' + trait.rateLabel : ''}${trait.ctxLabel ? ' · ' + trait.ctxLabel : ''}）`,
                `Traits: ${trait.traitTag} · ${trait.traitDesc} (${meta.providerLabel || meta.provider})`),
              trait.isRestrictedChannel
                ? h('span', { style: { color: 'var(--dmp-warn)', display: 'block', marginTop: 2 } },
                  L('提示：该渠道可能触发 11128 客户端校验拦截，若测试报错请改选其他供应商。', 'Note: this channel may return 11128 verification errors.'))
                : null)
            : h('div', { className: 'dmp-note', style: { margin: 0 } }, subtitle),
          h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
            h('span', { className: 'dmp-sub' }, L('供应商', 'Provider')),
            h('select', {
              className: 'dmp-select',
              value: curProv,
              disabled: busy,
              onChange: (e) => {
                const nextProv = e.target.value
                setSlotProvider((prev) => ({ ...prev, [slotKey]: nextProv }))
                setSearchAllProv((prev) => ({ ...prev, [slotKey]: !nextProv }))
                setSearchQ((prev) => ({ ...prev, [slotKey]: '' }))
                if (nextProv) {
                  const arr = providersInfo.map[nextProv] || []
                  const topMm = arr.find((m) => m.multimodal === true) || arr[0]
                  if (topMm && (!meta || meta.provider !== nextProv)) {
                    updateField(topMm.id)
                  }
                }
              },
            },
              h('option', { value: '' }, L(`全部供应商（${models.filter((m) => m.multimodal === true).length} 个多模态）`, `All providers (${models.filter((m) => m.multimodal === true).length} vision)`)),
              providersInfo.order.map((pid) => h('option', { key: pid, value: pid },
                `${providersInfo.labels[pid] || pid}（${providersInfo.mmCount[pid]}/${providersInfo.map[pid].length} 多模态）`)))),
          h('div', {
            ref: (el) => { if (pickerRefs.current) pickerRefs.current[slotKey] = el },
            style: { display: 'grid', gap: 4, fontSize: 12 },
          },
            h('span', { className: 'dmp-sub' }, L('模型（支持搜索）', 'Model (searchable)')),
            h('div', { className: 'dmp-combo' },
              h('button', {
                type: 'button',
                className: 'dmp-combo-btn',
                disabled: busy,
                'aria-expanded': isOpen ? 'true' : 'false',
                onClick: () => setOpenPicker(isOpen ? '' : slotKey),
              },
                h('span', { className: 'dmp-combo-label' }, meta ? (trait?.shortName || meta.name || meta.id) : (val || L('— 选择多模态模型 —', '— Select vision model —'))),
                trait?.rateLabel ? h('span', { className: 'dmp-tag ' + (trait.traitTone || '') }, trait.rateLabel) : null,
                h('span', { className: 'dmp-sub', style: { flex: 'none' } }, isOpen ? '▲' : '▼')),
              isOpen ? h('div', { className: 'dmp-combo-menu' },
                h('div', { className: 'dmp-combo-search' },
                  h('input', {
                    type: 'text',
                    className: 'dmp-input',
                    autoFocus: true,
                    style: { flex: 1 },
                    placeholder: L('搜索多模态模型、供应商或倍率…', 'Search models, providers, rates…'),
                    value: searchQ[slotKey] || '',
                    onChange: (e) => setSearchQ((prev) => ({ ...prev, [slotKey]: e.target.value })),
                    onKeyDown: (e) => {
                      if (e.key === 'Escape') setOpenPicker('')
                      else if (e.key === 'Enter' && filtered.length) {
                        e.preventDefault()
                        pickModel(filtered[0])
                      }
                    },
                  }),
                  val ? h('button', {
                    type: 'button',
                    className: 'dmp-btn sm',
                    onClick: () => { updateField(''); setOpenPicker('') },
                  }, L('清空', 'Clear')) : null),
                h('div', { className: 'dmp-inline', style: { justifyContent: 'space-between', padding: '4px 9px', borderBottom: '1px solid var(--dmp-line)', fontSize: 11 } },
                  h('div', { className: 'dmp-inline', style: { gap: 10 } },
                    h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
                      h('input', {
                        type: 'checkbox',
                        checked: crossProv,
                        onChange: (e) => setSearchAllProv((prev) => ({ ...prev, [slotKey]: e.target.checked })),
                      }),
                      h('span', null, L('搜索全部供应商', 'All providers'))),
                    h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
                      h('input', {
                        type: 'checkbox',
                        checked: mmOnly,
                        onChange: (e) => setOnlyMultimodal((prev) => ({ ...prev, [slotKey]: e.target.checked })),
                      }),
                      h('span', null, L('仅看多模态', 'Vision only')))),
                  h('span', { className: 'dmp-sub' }, L(`${filtered.length} / ${scopedList.length}`, `${filtered.length} / ${scopedList.length}`))),
                h('div', { className: 'dmp-combo-list' },
                  filtered.length ? filtered.slice(0, 100).map((m) => {
                    const mc = classifyVisionModel(m)
                    return h('button', {
                      key: m.id,
                      type: 'button',
                      className: 'dmp-combo-item' + (m.id === val ? ' on' : ''),
                      onClick: () => pickModel(m),
                    },
                      h('span', { className: 'dmp-combo-item-main' },
                        h('span', { className: 'dmp-combo-item-name' }, mc?.shortName || m.name || m.id),
                        h('span', { className: 'dmp-combo-item-id' }, `${m.providerLabel || m.provider} · ${m.id}`)),
                      mc ? h('span', { className: 'dmp-tag ' + (mc.traitTone || '') }, mc.traitTag) : null,
                      m.multimodal ? h('span', { className: 'dmp-tag ok' }, L('多模态', 'V')) : null,
                      mc?.rateLabel ? h('span', { className: 'dmp-tag' }, mc.rateLabel) : null,
                      mc?.ctxLabel ? h('span', { className: 'dmp-tag' }, mc.ctxLabel) : null)
                  })
                    : h('div', { className: 'dmp-empty', style: { padding: 10 } }, L('无匹配模型', 'No matching models')))) : null)),
          h('div', { className: 'dmp-inline', style: { gap: 6 } },
            h('input', {
              type: 'text',
              className: 'dmp-input',
              style: { flex: 1, fontSize: 12 },
              placeholder: L('也可直接填模型别名（如 codearts/glm-5.3-flash）', 'Or enter model alias directly'),
              value: val,
              onChange: (e) => {
                const nextId = e.target.value
                updateField(nextId)
                const hit = findMeta(nextId)
                if (hit?.provider) setSlotProvider((prev) => ({ ...prev, [slotKey]: hit.provider }))
              },
            }),
            h('button', {
              type: 'button',
              className: 'dmp-btn sm',
              disabled: Boolean(testingSlot) || !val,
              onClick: () => void runTest(slotKey),
            }, isTesting ? L('测试中…', 'Testing…') : sm.testLabel)))
      }

      if (!cfg || !draft) {
        return h('div', { className: 'dmp-empty' }, err ? h('div', { className: 'dmp-alert err' }, err) : L('加载视觉桥接配置中…', 'Loading vision bridge config…'))
      }

      const st = status?.stats || {}
      const cache = status?.cache || {}
      const degraded = Array.isArray(status?.degradedModels) ? status.degradedModels : []
      const multiCount = models.filter((m) => m.multimodal === true).length
      const testSlotLabel = testOut?.slot === 'fallback'
        ? L('备用视觉模型', 'Fallback')
        : (testOut?.slot === 'deep' ? L('主·细读模型', 'Primary Deep') : L('主·粗读模型', 'Primary Fast'))
      const chipPos = cfg.chipPosition === 'left' ? 'left' : 'right'
      const fastMetaHead = (draft.primaryFastModel || draft.primaryModel) ? findMeta(draft.primaryFastModel || draft.primaryModel) : null
      const deepMetaHead = draft.primaryDeepModel ? findMeta(draft.primaryDeepModel) : null
      const fbMetaHead = draft.fallbackModel ? findMeta(draft.fallbackModel) : null
      const fastRateHead = fastMetaHead ? (fastMetaHead.creditDisplay || fastMetaHead.billingDisplay || '') : ''
      const deepRateHead = deepMetaHead ? (deepMetaHead.creditDisplay || deepMetaHead.billingDisplay || '') : ''
      const fbRateHead = fbMetaHead ? (fbMetaHead.creditDisplay || fbMetaHead.billingDisplay || '') : ''
      const runtimeBadge = !cfg.enabled
        ? h('span', { className: 'dmp-tag' }, L('已关闭', 'Disabled'))
        : cfg.active === false
          ? h('span', { className: 'dmp-tag warn' }, L('已暂停', 'Paused'))
          : degraded.length
            ? h('span', { className: 'dmp-tag warn' }, L('备用接管中', 'Failover active'))
            : status?.toolMounted
              ? h('span', { className: 'dmp-tag ok' }, L('追问工具已挂载', 'Tool mounted'))
              : h('span', { className: 'dmp-tag accent' }, L('仅网关第一层', 'Gateway only'))
      return h('div', null,
        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' },
            h('span', null, L('视觉桥接（Vision Bridge · 主粗细 + 备秒切）', 'Vision Bridge (Coarse/Fine + Instant Fallback)')),
            runtimeBadge,
            renderSaveTag({ dirty, busy, savedAt }),
            (fastRateHead || deepRateHead || fbRateHead) ? h('span', { className: 'dmp-tag accent' }, L(`粗 ${fastRateHead || '—'} · 细 ${deepRateHead || '—'} → 备 ${fbRateHead || '—'}`, `F ${fastRateHead || '—'} · D ${deepRateHead || '—'} → B ${fbRateHead || '—'}`)) : null,
            h('span', { className: 'dmp-grow' }),
            h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void loadAll(selectedPresetId) }, L('刷新模型', 'Refresh models'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap' } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.enabled === true, onClick: () => void updateTopSwitch({ enabled: !cfg.enabled }) }),
                h('span', null, L('启用视觉桥接（显示页签与对话框开关）', 'Enable Vision Bridge'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.active !== false, onClick: () => void updateTopSwitch({ active: cfg.active === false }) }),
                h('span', null, L('开启识图桥接', 'Bridge active'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.enableTool !== false, onClick: () => void updateTopSwitch({ enableTool: cfg.enableTool === false }) }),
                h('span', null, L('启用按需追问工具 (dmp_inspect_image)', 'Enable follow-up tool'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.exposeImageToDsh !== false, onClick: () => void updateTopSwitch({ exposeImageToDsh: cfg.exposeImageToDsh === false }) }),
                h('span', null, L('向 DSH 放行纯文本模型发图入口', 'Expose image input in DSH')))),
            h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap', alignItems: 'center' } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.showChip !== false, onClick: () => void updateTopSwitch({ showChip: cfg.showChip === false }) }),
                h('span', null, L('对话框底下显示「识图」', 'Show composer toggle'))),
              h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
                h('span', { className: 'dmp-sub' }, L('对话框开关位置：', 'Composer toggle position:')),
                h('div', { className: 'dmp-seg-group' },
                  h('button', {
                    type: 'button',
                    className: 'dmp-seg-btn' + (chipPos === 'right' ? ' on' : ''),
                    disabled: busy,
                    onClick: () => { if (chipPos !== 'right') void updateTopSwitch({ chipPosition: 'right' }) },
                  }, L('输入框右侧', 'Right side')),
                  h('button', {
                    type: 'button',
                    className: 'dmp-seg-btn' + (chipPos === 'left' ? ' on' : ''),
                    disabled: busy,
                    onClick: () => { if (chipPos !== 'left') void updateTopSwitch({ chipPosition: 'left' }) },
                  }, L('输入框左侧', 'Left side'))))),
            h('div', { className: 'dmp-note', style: { margin: 0 } },
              L('主用拆为「粗读（快）」与「细读（慢）」：平时发图优先用粗读快速扫出要点；遇复杂 OCR/代码追问（或 dmp_inspect_image 默认）切到细读精提取；一旦主用报错、限流或超时，备用模型立刻接上并进入短时冷却避免重复浪费。',
                'Primary splits into Coarse (fast overview) and Fine (slow precise OCR). If a primary model fails or times out, Fallback takes over immediately and cools down the failing model.')),
            h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
              h('span', { className: 'dmp-sub' }, L('当前预设：', 'Preset:')),
              h('select', {
                className: 'dmp-select',
                style: { width: 'auto', minWidth: 180 },
                value: selectedPresetId,
                disabled: busy,
                onChange: (e) => switchSelectedPreset(e.target.value),
              }, (cfg.presets || []).map((p) => h('option', { key: p.id, value: p.id }, p.name))),
              h('input', {
                className: 'dmp-input',
                style: { width: 150 },
                placeholder: L('重命名当前预设', 'Rename preset'),
                value: draft.name || '',
                onChange: (e) => patchDraft({ name: e.target.value }),
              }),
              h('input', {
                className: 'dmp-input',
                style: { width: 140 },
                placeholder: L('新预设名称…', 'New preset name…'),
                value: newPresetName,
                onChange: (e) => setNewPresetName(e.target.value),
              }),
              h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void createPreset() }, L('新建预设', 'New preset')),
              h('button', { type: 'button', className: 'dmp-btn sm danger', disabled: busy || (cfg.presets || []).length <= 1, onClick: () => void removePreset() }, L('删除预设', 'Delete preset'))),
            h('div', { className: 'dmp-cards' },
              h('div', { className: 'dmp-stat' }, h('b', null, String(multiCount)), h('span', null, L('可选多模态模型', 'Vision models'))),
              h('div', { className: 'dmp-stat' }, h('b', null, `${st.fastCalls || 0} / ${st.deepCalls || 0}`), h('span', null, L('粗读 / 细读次数', 'Coarse / Fine calls'))),
              h('div', { className: 'dmp-stat' }, h('b', null, String(st.fallbacks || 0)), h('span', null, L('备用接管次数', 'Failovers'))),
              h('div', { className: 'dmp-stat' }, h('b', null, `${st.cacheHits || 0} / ${cache.entries || 0}`), h('span', null, L('缓存命中 / 条数', 'Hits / cached')))))),
        h('section', { className: 'dmp-section dmp-overflow-visible' },
          h('div', { className: 'dmp-section-title' },
            h('span', null, L('视觉模型分配（主用粗细 + 备用秒切）', 'Vision model assignment')),
            h('span', { className: 'dmp-row-meta' }, L('来自本机网关多模态目录', 'Local gateway catalog')),
            renderSaveTag({ dirty, busy, savedAt }),
            h('span', { className: 'dmp-grow' }),
            dirty ? h('button', { type: 'button', className: 'dmp-btn sm primary', disabled: busy, onClick: () => void savePreset() }, L('保存配置', 'Save config')) : null,
            h('button', {
              type: 'button',
              className: 'dmp-btn sm',
              disabled: busy || (!(draft.primaryFastModel || draft.primaryModel) && !draft.primaryDeepModel),
              onClick: swapFastDeep,
            }, L('⇄ 互换粗/细', '⇄ Swap Fast/Deep'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            degraded.length ? h('div', { className: 'dmp-alert warn', style: { margin: 0, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('span', null, L(`冷却中（正由备用接管）：${degraded.map((d) => `${d.model} (${d.remainingSec}s)`).join('，')}`, `Cooling down (fallback active): ${degraded.map((d) => `${d.model} (${d.remainingSec}s)`).join(', ')}`)),
              h('span', { className: 'dmp-grow' }),
              h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void clearVisionCache() }, L('重置冷却', 'Reset cooldown'))) : null,
            recs.length ? h('div', null,
              h('div', { className: 'dmp-orch-rec-head' },
                h('div', { className: 'dmp-sub' }, L('一键推荐配对（连点同一卡片或点「换一批」切换候选，点保存生效）', 'Quick recommended triples (click again or Shuffle to cycle)')),
                recs.some((b) => (b.candidates?.length || 1) > 1) ? h('button', {
                  type: 'button',
                  className: 'dmp-btn sm',
                  disabled: busy,
                  onClick: cycleAllVisionRecs,
                }, L('换一批', 'Shuffle')) : null),
              h('div', { className: 'dmp-orch-rec-bar' },
                recs.map((bucket) => {
                  const pool = Array.isArray(bucket.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
                  const curIdx = (recIndices[bucket.key] || 0) % pool.length
                  const rec = pool[curIdx]
                  const pairText = L(
                    `粗：${rec.fastClass?.shortName || rec.fast.id} · 细：${rec.deepClass?.shortName || rec.deep?.id || '—'} → 备：${rec.fallbackClass?.shortName || rec.fallback?.id || '—'}`,
                    `F: ${rec.fastClass?.shortName || rec.fast.id} · D: ${rec.deepClass?.shortName || rec.deep?.id || '—'} → B: ${rec.fallbackClass?.shortName || rec.fallback?.id || '—'}`,
                  )
                  const active = isVisionRecActive(rec)
                  return h('button', {
                    key: bucket.key,
                    type: 'button',
                    className: 'dmp-orch-rec' + (active ? ' active' : ''),
                    disabled: busy,
                    title: pool.length > 1
                      ? L(`${pairText}\n再次点击切换到下一个推荐 (${curIdx + 1}/${pool.length})`, `${pairText}\nClick again for next pick (${curIdx + 1}/${pool.length})`)
                      : pairText,
                    onClick: () => onClickVisionRec(bucket),
                  },
                    h('span', { className: 'dmp-orch-rec-top' },
                      h('span', null, rec.title),
                      pool.length > 1 ? h('span', { className: 'dmp-orch-rec-idx' }, `${curIdx + 1}/${pool.length}`) : null,
                      h('span', { className: 'dmp-grow' }),
                      h('span', { className: 'dmp-tag ' + (rec.tone || '') }, rec.badge)),
                    h('span', { className: 'dmp-sub', style: { fontSize: 11 } }, rec.desc),
                    h('span', { className: 'dmp-orch-rec-pair' }, pairText))
                }))) : null,
            h('div', { className: 'dmp-orch-grid' },
              renderModelSlot('fast', L('主 · 粗读（快）', 'Primary · Coarse (Fast)'), L('日常发图第一眼快速概览，低倍率、响应快、短超时。', 'Fast low-rate overview for routine screenshots.')),
              renderModelSlot('deep', L('主 · 细读（慢）', 'Primary · Fine (Deep)'), L('复杂 OCR、逐字代码/行号/报错与追问工具默认使用。', 'Precise OCR & code extraction for details and follow-ups.'))),
            renderModelSlot('fallback', L('备用视觉模型（Fallback · 主用故障立刻接上）', 'Fallback VLM (Instant Failover)'), L('粗读或细读任一报错、限流或超时时立即接管，建议选跨供应商稳定低倍率模型。', 'Takes over immediately if Coarse or Fine fails; prefer another provider.')),
            testOut ? h('div', { className: 'dmp-alert ' + (testOut.ok ? 'ok' : 'err') },
              testOut.ok
                ? L(`${testSlotLabel}测试通过（${testOut.model} · ${testOut.ms}ms）：${String(testOut.answer || '').slice(0, 160)}`, `${testSlotLabel} OK (${testOut.model} · ${testOut.ms}ms): ${String(testOut.answer || '').slice(0, 160)}`)
                : L(`${testSlotLabel}测试失败（${testOut.model}${testOut.ms ? ` · ${testOut.ms}ms` : ''}）：${testOut.error || '未知错误'}`, `${testSlotLabel} failed (${testOut.model}): ${testOut.error || 'unknown error'}`)) : null)),
        (() => {
          const rawEngines = Array.isArray(status?.engines) ? status.engines : []
          if (!rawEngines.length || !engDraft) return null
          const byId = Object.fromEntries(rawEngines.map((e) => [e.id, e]))
          const ordered = (Array.isArray(engDraft.engineOrder) && engDraft.engineOrder.length
            ? engDraft.engineOrder
            : rawEngines.map((e) => e.id)).map((id) => byId[id]).filter(Boolean)
          const enabledSet = new Set(engDraft.enabledEngines || [])
          const groups = [
            { key: 'local-free', title: L('第 1 层 · 本机 / 免 Key OCR', 'Layer 1 · Local / Keyless OCR') },
            { key: 'self-hosted', title: L('第 2 层 · 自建 / 通用视觉与 OCR 接口', 'Layer 2 · Self-hosted / Generic') },
            { key: 'api-key', title: L('第 3 层 · 独立 API Key 视觉 / OCR 提供商', 'Layer 3 · API Key Providers') },
          ]
          const renderEngRow = (e) => {
            const idx = ordered.findIndex((x) => x.id === e.id)
            const s = engDraft.engineSettings?.[e.id] || {}
            const isOn = enabledSet.has(e.id)
            const tag = e.cooldownRemainingSec > 0
              ? { cls: 'warn', text: L(`冷却 ${e.cooldownRemainingSec}s`, `Cooldown ${e.cooldownRemainingSec}s`) }
              : (e.reusedFrom && !e.hasOwnKey
                ? { cls: 'accent', text: L(`复用 ${e.reusedFrom}`, `Reused ${e.reusedFrom}`) }
                : (e.ready ? { cls: 'ok', text: L('已就绪', 'Ready') } : { cls: '', text: e.reason || L('未配置', 'Unconfigured') }))
            return h('div', {
              key: e.id,
              style: { border: '1px solid var(--dmp-line)', borderRadius: 9, padding: '8px 10px', display: 'grid', gap: 6, background: 'var(--dmp-card)' },
            },
              h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                h(Switch, { on: isOn, onClick: () => toggleVisionEngine(e.id) }),
                h('strong', { style: { fontSize: 12.5 } }, e.label),
                h('span', { className: 'dmp-tag ' + (e.kind === 'ocr' ? 'accent' : 'ok') }, e.kind === 'ocr' ? 'OCR' : 'VLM'),
                h('span', { className: 'dmp-tag ' + tag.cls }, tag.text),
                h('span', { className: 'dmp-sub', style: { fontSize: 11 } }, e.hint),
                h('span', { className: 'dmp-grow' }),
                h('button', { type: 'button', className: 'dmp-btn sm', disabled: idx <= 0, onClick: () => moveVisionEngine(e.id, -1), title: L('上移优先级', 'Move up') }, '↑'),
                h('button', { type: 'button', className: 'dmp-btn sm', disabled: idx < 0 || idx >= ordered.length - 1, onClick: () => moveVisionEngine(e.id, 1), title: L('下移优先级', 'Move down') }, '↓'),
                h('button', {
                  type: 'button',
                  className: 'dmp-btn sm',
                  disabled: Boolean(engTesting) || (!e.ready && !s.apiKey && !s.url),
                  onClick: () => void runVisionEngineTest(e.id),
                }, engTesting === e.id ? L('测试中…', 'Testing…') : L('测试', 'Test'))),
              (e.needsUrl || e.needsModel || e.needsKey || e.optionalKey || e.needsSecret) ? h('div', {
                style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 6 },
              },
                e.needsUrl ? h('input', {
                  className: 'dmp-input',
                  value: s.url ?? '',
                  placeholder: e.urlPlaceholder || e.defaultUrl || 'https://...',
                  onChange: (ev) => patchEngSetting(e.id, { url: ev.target.value }),
                }) : null,
                (e.needsModel || e.id === 'win_ocr' || e.id === 'tesseract' || e.id === 'ocr_space' || e.id === 'tencent_ocr') ? h('input', {
                  className: 'dmp-input',
                  value: s.model ?? '',
                  placeholder: e.modelPlaceholder || (e.defaultModel ? L(`默认：${e.defaultModel}`, `Default: ${e.defaultModel}`) : L('模型名', 'Model ID')),
                  onChange: (ev) => patchEngSetting(e.id, { model: ev.target.value }),
                }) : null,
                (e.needsKey || e.optionalKey) ? h('div', { className: 'dmp-inline', style: { gap: 4 } },
                  h('input', {
                    type: 'password',
                    className: 'dmp-input',
                    style: { flex: 1, minWidth: 0 },
                    value: s.apiKey ?? '',
                    placeholder: s.clearKey
                      ? L('将清除已存 Key（可填新值）', 'Key will be cleared')
                      : (e.hasOwnKey ? L('已保存 Key（留空保持）', 'Saved (blank keeps)') : (e.reusedFrom ? L(`自动复用 ${e.reusedFrom} Key`, `Reusing ${e.reusedFrom}`) : (e.keyPlaceholder || 'API Key'))),
                    onChange: (ev) => patchEngSetting(e.id, { apiKey: ev.target.value, clearKey: false }),
                  }),
                  e.hasOwnKey && !s.clearKey ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => patchEngSetting(e.id, { apiKey: '', clearKey: true }) }, L('清', 'Clr')) : null) : null,
                e.needsSecret ? h('div', { className: 'dmp-inline', style: { gap: 4 } },
                  h('input', {
                    type: 'password',
                    className: 'dmp-input',
                    style: { flex: 1, minWidth: 0 },
                    value: s.secretKey ?? '',
                    placeholder: s.clearSecret
                      ? L('将清除已存 Secret', 'Secret will be cleared')
                      : (e.hasSecret ? L('已保存 Secret（留空保持）', 'Saved (blank keeps)') : (e.secretPlaceholder || 'Secret Key')),
                    onChange: (ev) => patchEngSetting(e.id, { secretKey: ev.target.value, clearSecret: false }),
                  }),
                  e.hasSecret && !s.clearSecret ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => patchEngSetting(e.id, { secretKey: '', clearSecret: true }) }, L('清', 'Clr')) : null) : null) : null)
          }
          return h('section', { className: 'dmp-section' },
            h('div', { className: 'dmp-section-title' },
              h('span', null, L('分层识图引擎与提供商（第 1 / 2 / 3 层）', 'Layered Vision & OCR Engines (L1 / L2 / L3)')),
              h('span', { className: 'dmp-grow' }),
              h('span', { className: 'dmp-tag ' + (enabledSet.size ? 'ok' : '') }, L(`已开 ${enabledSet.size} / ${ordered.length}`, `${enabledSet.size}/${ordered.length} on`))),
            h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
              h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                h('div', { className: 'dmp-seg-group' },
                  [
                    ['gateway-first', L('主备网关优先（失败转引擎）', 'Gateway → Engines')],
                    ['engines-first', L('分层引擎优先', 'Engines → Gateway')],
                    ['engines-only', L('仅分层引擎', 'Engines only')],
                  ].map(([k, lbl]) => h('button', {
                    key: k,
                    type: 'button',
                    className: 'dmp-seg-btn' + ((engDraft.engineRoutingMode || 'gateway-first') === k ? ' on' : ''),
                    onClick: () => patchEngDraft({ engineRoutingMode: k }),
                  }, lbl))),
                h('span', { className: 'dmp-grow' }),
                h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                  h(Switch, { on: engDraft.allowPrivateEndpoints === true, onClick: () => patchEngDraft({ allowPrivateEndpoints: !(engDraft.allowPrivateEndpoints === true) }) }),
                  h('span', null, L('允许第 2 层自建服务使用本机/内网地址', 'Allow local/LAN for L2')))),
              groups.map((g) => {
                const items = ordered.filter((e) => e.layer === g.key)
                if (!items.length) return null
                return h('div', { key: g.key, style: { display: 'grid', gap: 6 } },
                  h('div', { className: 'dmp-sub', style: { fontWeight: 600, fontSize: 11.5 } }, g.title),
                  items.map(renderEngRow))
              }),
              engTestOut ? h('div', { className: 'dmp-alert ' + (engTestOut.ok ? 'ok' : 'err') },
                engTestOut.ok
                  ? L(`引擎 ${engTestOut.label || engTestOut.engine} 测试通过（${engTestOut.ms}ms）：${String(engTestOut.answer || '').slice(0, 160)}`, `${engTestOut.label || engTestOut.engine} OK (${engTestOut.ms}ms): ${String(engTestOut.answer || '').slice(0, 160)}`)
                  : L(`引擎 ${engTestOut.label || engTestOut.engine} 测试失败：${engTestOut.error || '未知错误'}`, `${engTestOut.label || engTestOut.engine} failed: ${engTestOut.error || 'unknown error'}`)) : null))
        })(),
        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' }, h('span', null, L('运行参数与缓存', 'Parameters & cache'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
              h(Switch, { on: draft.autoDeepOnComplex !== false, onClick: () => patchDraft({ autoDeepOnComplex: draft.autoDeepOnComplex === false }) }),
              h('span', null, L('复杂 OCR / 逐字代码 / 细节提问自动升为细读（否则先粗读，需要再追问细读）', 'Auto-escalate complex OCR/detail prompts to Fine (Deep)'))),
            engDraft ? h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
              h(Switch, { on: engDraft.perceptualCache !== false, onClick: () => patchEngDraft({ perceptualCache: engDraft.perceptualCache === false }) }),
              h('span', null, L('64-bit 感知哈希（dHash）相似截图零 Token 缓存复用', '64-bit perceptual hash (dHash) near-duplicate cache'))) : null,
            engDraft ? h('div', { className: 'dmp-inline', style: { gap: 12, flexWrap: 'wrap', alignItems: 'center' } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, {
                  on: engDraft.ocrFirstHybrid === true,
                  onClick: () => {
                    if (engDraft.ocrFirstHybrid === true) patchEngDraft({ ocrFirstHybrid: false })
                    else {
                      const w = getTokenRiskWarning('vision_ocr_hybrid')
                      setRiskConfirm({ ...w, onConfirm: () => { patchEngDraft({ ocrFirstHybrid: true }); setRiskConfirm(null) } })
                    }
                  },
                }),
                h('span', null, L('OCR 优先混合模式（文字截图先走本机 0 Token OCR）', 'OCR-first hybrid (0-token local OCR)'))),
              engDraft.ocrFirstHybrid === true ? h('input', {
                type: 'number', min: 8, max: 500, className: 'dmp-input', style: { width: 92 },
                title: L('OCR 最少有效字符数', 'Min OCR chars'),
                value: engDraft.ocrMinChars ?? 24,
                onChange: (e) => patchEngDraft({ ocrMinChars: Number(e.target.value) || 24 }),
              }) : null,
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
                h(Switch, { on: engDraft.compressImages === true, onClick: () => patchEngDraft({ compressImages: !(engDraft.compressImages === true) }) }),
                h('span', null, L('入站大图自动缩放压缩（省 image token）', 'Compress oversized images'))),
              engDraft.compressImages === true ? h('input', {
                type: 'number', min: 512, max: 4096, className: 'dmp-input', style: { width: 96 },
                title: L('最大边长像素', 'Max dimension px'),
                value: engDraft.maxImageDim ?? 1600,
                onChange: (e) => patchEngDraft({ maxImageDim: Number(e.target.value) || 1600 }),
              }) : null) : null,
            engDraft ? h('div', { className: 'dmp-note', style: { margin: 0 } },
              L('成本提示：大图缩放按原图 SHA-256 键缓存，不破坏对话前缀；「OCR 优先」对文字/报错截图可做到 0 Token，但图表/颜色/UI 提问若被误走 OCR 反而会引发多轮追问重试（提问含相关词时已自动回退 VLM）。',
                'Cost tip: image compression preserves original SHA-256 cache keys. OCR-first is 0-token for text/errors; visual chart/color questions fall back to VLM to avoid retry waste.')) : null,
            h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 } },
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('桥接模式', 'Mode')),
                h('select', {
                  className: 'dmp-select',
                  value: draft.mode || 'auto',
                  onChange: (e) => patchDraft({ mode: e.target.value }),
                },
                  h('option', { value: 'auto' }, L('自动（仅纯文本桥接，推荐）', 'Auto (text-only only)')),
                  h('option', { value: 'always' }, L('强制全部桥接（调试）', 'Always bridge all')))),
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('多图并发数 (1–6)', 'Max concurrency (1–6)')),
                h('input', {
                  type: 'number', min: 1, max: 6, className: 'dmp-input',
                  value: draft.maxConcurrency ?? 3,
                  onChange: (e) => patchDraft({ maxConcurrency: Number(e.target.value) }),
                })),
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('单图最大输出 Token', 'Max output tokens')),
                h('input', {
                  type: 'number', min: 256, max: 4096, className: 'dmp-input',
                  value: draft.maxOutputTokens ?? 1024,
                  onChange: (e) => patchDraft({ maxOutputTokens: Number(e.target.value) }),
                })),
              h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
                h('span', { className: 'dmp-sub' }, L('超时时间（秒）', 'Timeout (sec)')),
                h('input', {
                  type: 'number', min: 5, max: 120, className: 'dmp-input',
                  value: Math.round((draft.timeoutMs || 45000) / 1000),
                  onChange: (e) => patchDraft({ timeoutMs: Math.max(5, Math.min(120, Number(e.target.value) || 45)) * 1000 }),
                }))),
            h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
              h('span', { className: 'dmp-sub' }, L('自定义视觉解析提示词（留空使用内置结构化 OCR 提示词）', 'Custom vision prompt (optional)')),
              h('textarea', {
                className: 'dmp-textarea', rows: 2,
                value: draft.customPrompt || '',
                placeholder: L('留空使用默认高精度 OCR + UI 布局提示词…', 'Leave blank for default structured OCR prompt…'),
                onChange: (e) => patchDraft({ customPrompt: e.target.value }),
              })),
            err ? h('div', { className: 'dmp-alert err' }, err) : null,
            msg ? h('div', { className: 'dmp-alert ok' }, msg) : null)),
        h('div', { className: 'dmp-sticky-save' + (dirty ? ' dirty' : '') },
          h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void savePreset() }, busy ? L('保存中…', 'Saving…') : L('保存配置', 'Save config')),
          h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => void clearVisionCache() }, L('清空识图缓存', 'Clear cache')),
          renderSaveTag({ dirty, busy, savedAt }),
          h('span', { className: 'dmp-sub' }, dirty
            ? L('修改尚未保存，点击「保存配置」生效', 'Unsaved changes — click Save config to apply')
            : L('当前配置已保存生效', 'All changes saved'))),
        riskConfirm ? h(ConfirmModal, {
          title: riskConfirm.title,
          message: riskConfirm.message,
          confirmText: riskConfirm.confirmText,
          danger: riskConfirm.danger,
          onConfirm: riskConfirm.onConfirm,
          onCancel: () => setRiskConfirm(null),
        }) : null)
    }

    /* ───────── 联网搜索（Web Search · 可选 4 层多引擎 + 省积分摘要） ───────── */
    function computeWebSummaryRecs (models) {
      const list = Array.isArray(models) ? models : []
      if (!list.length) return []
      const scored = list
        .map((m) => {
          const r = visionRateNumber(m)
          const id = `${m.id || ''} ${m.name || ''}`
          const isFast = /(?:^|[-_/.\s])(flash|mini|lite|air|nano|haiku|turbo|small|8b|4b)/i.test(id)
          const prov = String(m.provider || '').toLowerCase()
          const penalty = prov === 'workbuddy-global' ? 500 : 0
          const rateRank = r !== null ? r : 10
          return { m, r, isFast, score: penalty + rateRank + (isFast ? -0.05 : 0.2) }
        })
        .sort((a, b) => a.score - b.score || String(a.m.id).localeCompare(String(b.m.id)))
      const MAX_POOL = 6
      const buildPool = (key, title, tone, baseList, fallbackBadge) => {
        const pool = []
        const seen = new Set()
        for (const item of baseList.slice(0, MAX_POOL)) {
          const primary = item.m
          const fallback = (scored.find((x) => x.m.id !== primary.id && x.m.provider !== primary.provider) || scored.find((x) => x.m.id !== primary.id))?.m || null
          const k = `${primary.id}|${fallback?.id || ''}`
          if (seen.has(k)) continue
          seen.add(k)
          pool.push({
            key,
            title,
            badge: (primary.creditDisplay || primary.billingDisplay || fallbackBadge),
            tone,
            primary,
            fallback,
          })
        }
        return pool.length ? { ...pool[0], candidates: pool } : null
      }
      const out = []
      const cheapBucket = buildPool('cheapest', L('最省积分组合', 'Lowest cost'), 'ok', scored, L('推荐', 'Pick'))
      if (cheapBucket) out.push(cheapBucket)
      const fastList = scored.filter((x) => x.isFast)
      if (fastList.length && fastList[0].m.id !== cheapBucket?.primary?.id) {
        const fastBucket = buildPool('fast', L('轻量高速组合', 'Fast summarizer'), 'accent', fastList, 'Fast')
        if (fastBucket) out.push(fastBucket)
      }
      return out
    }

    function WebBridgeTab () {
      const [status, setStatus] = useState(null)
      const [models, setModels] = useState([])
      const [draft, setDraft] = useState(null)
      const [keyDrafts, setKeyDrafts] = useState({})
      const [clearKeys, setClearKeys] = useState({})
      const [dirty, setDirty] = useState(false)
      const [busy, setBusy] = useState(false)
      const [savedAt, setSavedAt] = useState(0)
      const [err, setErr] = useState('')
      const [msg, setMsg] = useState('')
      const [modelFilter, setModelFilter] = useState('')
      const [testQuery, setTestQuery] = useState('DeepSeek Harness plugin')
      const [testPlatform, setTestPlatform] = useState('general')
      const [testUrl, setTestUrl] = useState('https://example.com')
      const [testFocus, setTestFocus] = useState('')
      const [searchOut, setSearchOut] = useState(null)
      const [fetchOut, setFetchOut] = useState(null)
      const [testing, setTesting] = useState('')
      const [recIndices, setRecIndices] = useState({ cheapest: 0, fast: 0 })
      const seqRef = useRef(0)
      const aliveRef = useRef(true)

      useEffect(() => {
        aliveRef.current = true
        return () => { aliveRef.current = false }
      }, [])

      const applyServerStatus = useCallback((res) => {
        setStatus(res)
        if (res?.config) setDraft({ ...res.config })
      }, [])

      const loadAll = useCallback(async () => {
        const seq = ++seqRef.current
        setErr('')
        try {
          const [stRes, modRes] = await Promise.all([
            api('GET', '/web-bridge/config'),
            api('GET', '/web-bridge/models').catch(() => ({ models: [] })),
          ])
          if (!aliveRef.current || seq !== seqRef.current) return
          applyServerStatus(stRes)
          setModels(Array.isArray(modRes?.models) ? modRes.models : [])
          setKeyDrafts({})
          setClearKeys({})
          setDirty(false)
        } catch (e) {
          if (!aliveRef.current || seq !== seqRef.current) return
          setErr(e?.message || L('加载联网搜索配置失败', 'Failed to load web search config'))
        }
      }, [applyServerStatus])

      useEffect(() => { void loadAll() }, [loadAll])

      const patchDraft = (partial) => {
        setDraft((prev) => ({ ...(prev || {}), ...partial }))
        setDirty(true)
        setMsg('')
      }

      const updateTopSwitch = async (patch) => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const res = await api('POST', '/web-bridge/config', patch)
          if (!aliveRef.current) return
          setStatus(res)
          setDraft((prev) => ({ ...(prev || {}), ...patch }))
          setSavedAt(Date.now())
          if ('enabled' in patch && window.__dmpSetWebEnabled) window.__dmpSetWebEnabled(patch.enabled)
          else notifyWebChanged(res?.config?.enabled === true)
        } catch (e) {
          if (aliveRef.current) setErr(e?.message || L('更新开关失败', 'Failed to update toggle'))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const saveAll = async () => {
        if (!draft) return
        setBusy(true); setErr(''); setMsg('')
        try {
          const apiKeys = {}
          for (const [k, v] of Object.entries(keyDrafts)) {
            if (typeof v === 'string' && v.trim()) apiKeys[k] = v.trim()
          }
          const toClear = Object.keys(clearKeys).filter((k) => clearKeys[k])
          const payload = {
            ...draft,
            ...(Object.keys(apiKeys).length ? { apiKeys } : {}),
            ...(toClear.length ? { clearKeys: toClear } : {}),
          }
          const res = await api('POST', '/web-bridge/config', payload)
          if (!aliveRef.current) return
          applyServerStatus(res)
          setKeyDrafts({})
          setClearKeys({})
          setDirty(false)
          setSavedAt(Date.now())
          notifyWebChanged(res?.config?.enabled === true)
          setMsg(L('已保存联网搜索配置。', 'Web search config saved.'))
        } catch (e) {
          if (aliveRef.current) setErr(e?.message || L('保存联网搜索配置失败', 'Failed to save web search config'))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const clearCache = async () => {
        setBusy(true); setErr(''); setMsg('')
        try {
          const res = await api('POST', '/web-bridge/cache/clear', {})
          if (!aliveRef.current) return
          setStatus(res)
          setMsg(L('已清空搜索/抓取缓存并重置引擎与摘要模型冷却。', 'Caches and cooldowns cleared.'))
        } catch (e) {
          if (aliveRef.current) setErr(e?.message || L('清空缓存失败', 'Failed to clear cache'))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const runTestSearch = async () => {
        setTesting('search'); setErr(''); setSearchOut(null)
        try {
          const res = await api('POST', '/web-bridge/test-search', { query: testQuery, platform: testPlatform })
          if (aliveRef.current) setSearchOut(res)
        } catch (e) {
          if (aliveRef.current) setSearchOut({ ok: false, error: e?.message || L('测试搜索异常', 'Search test error') })
        } finally {
          if (aliveRef.current) setTesting('')
        }
      }

      const runTestFetch = async () => {
        setTesting('fetch'); setErr(''); setFetchOut(null)
        try {
          const res = await api('POST', '/web-bridge/test-fetch', { url: testUrl, query: testFocus })
          if (aliveRef.current) setFetchOut(res)
        } catch (e) {
          if (aliveRef.current) setFetchOut({ ok: false, error: e?.message || L('测试抓取异常', 'Fetch test error') })
        } finally {
          if (aliveRef.current) setTesting('')
        }
      }

      const moveEngine = (idx, delta) => {
        const order = [...(draft?.engineOrder || [])]
        const target = idx + delta
        if (target < 0 || target >= order.length) return
        const tmp = order[idx]
        order[idx] = order[target]
        order[target] = tmp
        patchDraft({ engineOrder: order })
      }

      const toggleEngine = (id) => {
        const cur = new Set(draft?.enabledEngines || [])
        if (cur.has(id)) cur.delete(id)
        else cur.add(id)
        patchDraft({ enabledEngines: [...cur] })
      }

      const isWebRecActive = (rec) => !!(
        rec?.primary &&
        (draft?.summaryPrimaryModel || '') === rec.primary.id &&
        (draft?.summaryFallbackModel || '') === (rec.fallback ? rec.fallback.id : '')
      )

      const onClickWebRec = (bucket) => {
        const pool = Array.isArray(bucket?.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
        const curIdx = (recIndices[bucket.key] || 0) % pool.length
        const nextIdx = (pool.length > 1 && isWebRecActive(pool[curIdx])) ? (curIdx + 1) % pool.length : curIdx
        const rec = pool[nextIdx]
        if (nextIdx !== curIdx) setRecIndices((prev) => ({ ...prev, [bucket.key]: nextIdx }))
        patchDraft({
          summaryPrimaryModel: rec.primary.id,
          summaryFallbackModel: rec.fallback ? rec.fallback.id : '',
        })
        const suffix = pool.length > 1 ? ` (${nextIdx + 1}/${pool.length})` : ''
        setMsg(L(`已填入「${rec.title}」${suffix}，点击下方「保存配置」生效。`, `Applied "${rec.title}"${suffix}. Click Save config.`))
      }

      const cycleAllWebRecs = () => {
        setRecIndices((prev) => {
          const next = { ...prev }
          for (const bucket of recs) {
            const len = Array.isArray(bucket?.candidates) ? bucket.candidates.length : 1
            if (len > 1) next[bucket.key] = ((prev[bucket.key] || 0) + 1) % len
          }
          return next
        })
      }

      const recs = useMemo(() => computeWebSummaryRecs(models), [models])
      const filteredModels = useMemo(() => {
        const q = modelFilter.trim().toLowerCase()
        const base = q
          ? models.filter((m) => `${m.id} ${m.name} ${m.providerLabel}`.toLowerCase().includes(q))
          : models
        return base.slice(0, 120)
      }, [models, modelFilter])

      if (!status || !draft) {
        return h('div', { className: 'dmp-empty' }, err ? h('div', { className: 'dmp-alert err' }, err) : L('加载联网搜索配置中…', 'Loading web search config…'))
      }

      const cfg = status.config || {}
      const engines = Array.isArray(status.engines) ? status.engines : []
      const engineMap = {}
      for (const e of engines) engineMap[e.id] = e
      const st = status.stats || {}
      const cache = status.cache || {}
      const degEng = Array.isArray(status.degradedEngines) ? status.degradedEngines : []
      const degMod = Array.isArray(status.degradedModels) ? status.degradedModels : []
      const chipPos = cfg.chipPosition === 'left' ? 'left' : 'right'
      const orderedIds = Array.isArray(draft.engineOrder) && draft.engineOrder.length ? draft.engineOrder : engines.map((e) => e.id)

      const runtimeBadge = !cfg.enabled
        ? h('span', { className: 'dmp-tag' }, L('已关闭', 'Disabled'))
        : cfg.active === false
          ? h('span', { className: 'dmp-tag warn' }, L('已暂停', 'Paused'))
          : (status.webMounted && status.toolsMounted)
            ? h('span', { className: 'dmp-tag ok' }, L('ctx.web + 工具已挂载', 'ctx.web + tools'))
            : status.webMounted
              ? h('span', { className: 'dmp-tag ok' }, L('ctx.web 已挂载', 'ctx.web mounted'))
              : status.toolsMounted
                ? h('span', { className: 'dmp-tag accent' }, L('仅工具已挂载', 'Tools mounted'))
                : h('span', { className: 'dmp-tag' }, L('未挂载服务', 'Standby'))

      const renderModelOption = (m) => {
        const rate = m.creditDisplay || m.billingDisplay || ''
        const ctx = m.contextWindow > 0 ? fmtCtx(m.contextWindow) : ''
        return h('option', { key: m.id, value: m.id }, `${m.providerLabel || m.provider} · ${stripVisionProviderPrefix(m.name || m.id, m.providerLabel)}${rate ? ` · ${rate}` : ''}${ctx ? ` · ${ctx}` : ''}`)
      }

      const renderEngineRow = (id) => {
        const idx = orderedIds.indexOf(id)
        const info = engineMap[id] || { id, label: id, tier: 'api-key', configured: false, source: 'none', keyHint: '', docsHint: '', needsUrl: id === 'searxng', needsMcp: id === 'custom_mcp', keyless: false }
        const enabled = (draft.enabledEngines || []).includes(id)
        const willClear = !!clearKeys[id]
        const badge = info.source.startsWith('reused:')
          ? h('span', { className: 'dmp-tag ok' }, L(`已复用 ${info.source.slice(7)} Key`, `Reused ${info.source.slice(7)}`))
          : info.source === 'override'
            ? (willClear ? h('span', { className: 'dmp-tag warn' }, L('保存后清除', 'Will clear')) : h('span', { className: 'dmp-tag ok' }, L('已配独立 Key', 'Custom key')))
            : info.source === 'url'
              ? h('span', { className: 'dmp-tag ok' }, L('已配实例', 'URL set'))
              : info.source === 'mcp'
                ? h('span', { className: 'dmp-tag ok' }, L('已配 MCP', 'MCP set'))
                : info.source === 'keyless'
                  ? h('span', { className: 'dmp-tag accent' }, L('免 Key 就绪', 'Keyless ready'))
                  : h('span', { className: 'dmp-tag' }, L('未配置', 'Not set'))
        return h('div', { key: id, style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '6px 8px', border: '1px solid var(--dsh-border, #e5e7eb)', borderRadius: 8 } },
          h(Switch, { on: enabled, onClick: () => toggleEngine(id) }),
          h('span', { style: { minWidth: 155, fontWeight: 500 } }, info.label),
          badge,
          info.needsUrl
            ? h('input', {
                className: 'dmp-input',
                style: { flex: 1, minWidth: 200 },
                placeholder: id === 'whoogle'
                  ? 'https://whoogle1.example.com, https://whoogle2.example.com'
                  : (id === 'librex'
                    ? 'https://librex1.example.com, https://librex2.example.com'
                    : (id === 'fourget'
                      ? 'https://4get1.example.com, https://4get2.example.com'
                      : 'https://searx1.example.com, https://searx2.example.com')),
                value: id === 'whoogle'
                  ? (draft.whoogleUrl || '')
                  : (id === 'librex'
                    ? (draft.librexUrl || '')
                    : (id === 'fourget' ? (draft.fourgetUrl || '') : (draft.searxngUrl || ''))),
                onChange: (e) => patchDraft(id === 'whoogle'
                  ? { whoogleUrl: e.target.value }
                  : (id === 'librex'
                    ? { librexUrl: e.target.value }
                    : (id === 'fourget' ? { fourgetUrl: e.target.value } : { searxngUrl: e.target.value }))),
              })
            : info.needsMcp
              ? h(React.Fragment, null,
                  h('input', {
                    className: 'dmp-input',
                    style: { flex: 2, minWidth: 180 },
                    placeholder: 'https://mcp.example.com/mcp',
                    value: id === 'custom_mcp_3'
                      ? (draft.customMcp3Url || '')
                      : (id === 'custom_mcp_2' ? (draft.customMcp2Url || '') : (draft.customMcpUrl || '')),
                    onChange: (e) => patchDraft(id === 'custom_mcp_3'
                      ? { customMcp3Url: e.target.value }
                      : (id === 'custom_mcp_2' ? { customMcp2Url: e.target.value } : { customMcpUrl: e.target.value })),
                  }),
                  h('input', {
                    className: 'dmp-input',
                    style: { width: 115 },
                    placeholder: L('工具名 search', 'tool name'),
                    value: id === 'custom_mcp_3'
                      ? (draft.customMcp3Tool || '')
                      : (id === 'custom_mcp_2' ? (draft.customMcp2Tool || '') : (draft.customMcpTool || '')),
                    onChange: (e) => patchDraft(id === 'custom_mcp_3'
                      ? { customMcp3Tool: e.target.value }
                      : (id === 'custom_mcp_2' ? { customMcp2Tool: e.target.value } : { customMcpTool: e.target.value })),
                  }),
                  h('input', {
                    className: 'dmp-input',
                    type: 'password',
                    style: { width: 130 },
                    placeholder: L('Bearer Token（可选）', 'Token (optional)'),
                    value: keyDrafts[id] || '',
                    onChange: (e) => {
                      setKeyDrafts((prev) => ({ ...prev, [id]: e.target.value }))
                      setClearKeys((prev) => ({ ...prev, [id]: false }))
                      setDirty(true)
                    },
                  }))
              : h('input', {
                  className: 'dmp-input',
                  type: 'password',
                  style: { flex: 1, minWidth: 180 },
                  placeholder: info.keyHint
                    ? L(`留空保持当前（${info.keyHint}）`, `Keep current (${info.keyHint})`)
                    : (info.docsHint || L('填写 API Key（可选）', 'API key (optional)')),
                  value: keyDrafts[id] || '',
                  onChange: (e) => {
                    setKeyDrafts((prev) => ({ ...prev, [id]: e.target.value }))
                    setClearKeys((prev) => ({ ...prev, [id]: false }))
                    setDirty(true)
                  },
                }),
          info.source === 'override' ? h('button', {
            type: 'button',
            className: 'dmp-btn sm',
            onClick: () => {
              setClearKeys((prev) => ({ ...prev, [id]: !prev[id] }))
              setKeyDrafts((prev) => ({ ...prev, [id]: '' }))
              setDirty(true)
            },
          }, willClear ? L('撤销清除', 'Undo') : L('清除 Key', 'Clear')) : null,
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: idx <= 0, onClick: () => moveEngine(idx, -1) }, '↑'),
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: idx < 0 || idx >= orderedIds.length - 1, onClick: () => moveEngine(idx, 1) }, '↓'))
      }

      const layerGroups = [
        ['keyless-web', L('第 1 层 · 免 Key 网页引擎（开箱主力，遇验证码自动冷却）', 'Layer 1 · Keyless Web HTML (out of the box)')],
        ['open-api', L('第 2 层 · 官方免 Key 开放 API（最稳、支持 platform 定向检索）', 'Layer 2 · Official Keyless APIs (platform search)')],
        ['meta-mcp', L('第 3 层 · 元搜索 / 免费公开 MCP 通道', 'Layer 3 · Metasearch / Public MCP')],
        ['api-key', L('第 4 层 · BYOK 商业 API（填 Key 默认优先于免 Key 层）', 'Layer 4 · BYOK Commercial APIs (auto-prioritized)')],
      ]

      return h('div', { style: { paddingBottom: 16 } },
        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' },
            h('span', null, L('联网搜索（Web Search · 4 层多引擎 + 省积分摘要）', 'Web Search (4-Layer Multi-Engine + Credit-Saving)')),
            runtimeBadge,
            renderSaveTag({ dirty, busy, savedAt }),
            h('span', { className: 'dmp-grow' }),
            h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void loadAll() }, L('刷新状态', 'Refresh'))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap' } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.enabled === true, onClick: () => void updateTopSwitch({ enabled: !cfg.enabled }) }),
                h('span', null, L('启用联网搜索（显示页签与对话框开关）', 'Enable Web Search'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.active !== false, onClick: () => void updateTopSwitch({ active: cfg.active === false }) }),
                h('span', null, L('开启联网搜索/抓取', 'Active'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.registerCtxWeb !== false, onClick: () => void updateTopSwitch({ registerCtxWeb: cfg.registerCtxWeb === false }) }),
                h('span', null, L('注册 ctx.web 原生 Provider', 'Register ctx.web provider'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.enableTools !== false, onClick: () => void updateTopSwitch({ enableTools: cfg.enableTools === false }) }),
                h('span', null, L('挂载工具 (dmp_web_search / dmp_web_fetch)', 'Enable read-only tools')))),
            h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap', alignItems: 'center' } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: cfg.showChip !== false, onClick: () => void updateTopSwitch({ showChip: cfg.showChip === false }) }),
                h('span', null, L('对话框底下显示「搜索」', 'Show composer toggle'))),
              h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
                h('span', { className: 'dmp-sub' }, L('对话框开关位置：', 'Composer toggle position:')),
                h('div', { className: 'dmp-seg-group' },
                  h('button', {
                    type: 'button',
                    className: 'dmp-seg-btn' + (chipPos === 'right' ? ' on' : ''),
                    disabled: busy,
                    onClick: () => { if (chipPos !== 'right') void updateTopSwitch({ chipPosition: 'right' }) },
                  }, L('输入框右侧', 'Right side')),
                  h('button', {
                    type: 'button',
                    className: 'dmp-seg-btn' + (chipPos === 'left' ? ' on' : ''),
                    disabled: busy,
                    onClick: () => { if (chipPos !== 'left') void updateTopSwitch({ chipPosition: 'left' }) },
                  }, L('输入框左侧', 'Left side'))))),
            h('div', { className: 'dmp-note', style: { margin: 0 } },
              L('已内置 4 层 77 个搜索引擎（开箱默认只开少数主力保持快速：Bing / DuckDuckGo / Exa 公开 MCP / Wikipedia / GitHub + 已填 Key 自动优先）：第 1 层 18 个免 Key 网页引擎；第 2 层 37 个官方开放 API（全部默认关但随时可经 platform 定向直达）；第 3 层 8 个元搜索/MCP；第 4 层 14 个 BYOK 商业 API。抓网页逐跳防 SSRF，长网页可交低倍率模型压缩省积分。',
                '4 layers / 77 engines (lean default chain: Bing, DDG, Exa MCP, Wikipedia, GitHub + auto-prioritized BYOK keys): L1 18 keyless web engines; L2 37 official JSON/Atom APIs (off by default, directly callable via platform); L3 8 meta-search/MCP slots; L4 14 BYOK APIs. SSRF-guarded fetch + low-cost summarizer.')),
            h('div', { className: 'dmp-cards' },
              h('div', { className: 'dmp-stat' }, h('b', null, `${status.readyEngines || 0} / ${engines.length}`), h('span', null, L('就绪搜索引擎', 'Ready engines'))),
              h('div', { className: 'dmp-stat' }, h('b', null, `${st.searchCalls || 0} / ${st.fetchCalls || 0}`), h('span', null, L('搜索 / 抓取次数', 'Search / Fetch'))),
              h('div', { className: 'dmp-stat' }, h('b', null, `${(st.searchCacheHits || 0) + (st.fetchCacheHits || 0)} / ${(cache.searchEntries || 0) + (cache.fetchEntries || 0)}`), h('span', null, L('缓存命中 / 条目', 'Hits / cached'))),
              h('div', { className: 'dmp-stat' }, h('b', null, st.savedCharsTotal > 0 ? `${st.savedRatio || 0}%` : '—'), h('span', null, st.savedCharsTotal > 0 ? L(`累计省 ${st.savedCharsTotal} 字`, `Saved ${st.savedCharsTotal} chars`) : L('省积分压缩率', 'Credit savings')))))),

        (degEng.length || degMod.length) ? h('div', { className: 'dmp-alert warn', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', null, L(
            `冷却中：${[...degEng.map((d) => `引擎 ${d.id} (${d.remainingSec}s)`), ...degMod.map((d) => `模型 ${d.id} (${d.remainingSec}s)`)].join('，')}`,
            `Cooling down: ${[...degEng.map((d) => `engine ${d.id} (${d.remainingSec}s)`), ...degMod.map((d) => `model ${d.id} (${d.remainingSec}s)`)].join(', ')}`,
          )),
          h('span', { className: 'dmp-grow' }),
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void clearCache() }, L('重置冷却', 'Reset cooldown'))) : null,

        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' },
            h('span', null, L('搜索引擎（4 层多引擎 · 开箱即用 + Key 复用）', 'Search engines (4 layers · keyless + BYOK)')),
            h('span', { className: 'dmp-grow' }),
            h('div', { className: 'dmp-seg-group' },
              h('button', {
                type: 'button',
                className: 'dmp-seg-btn' + (draft.searchMode === 'failover' ? ' on' : ''),
                onClick: () => patchDraft({ searchMode: 'failover' }),
              }, L('优先回退', 'Failover')),
              h('button', {
                type: 'button',
                className: 'dmp-seg-btn' + (draft.searchMode === 'fanout' ? ' on' : ''),
                onClick: () => patchDraft({ searchMode: 'fanout' }),
              }, L('并发 RRF 融合', 'Fan-out RRF')))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
              h(Switch, { on: draft.preferApiKeys !== false, onClick: () => patchDraft({ preferApiKeys: draft.preferApiKeys === false }) }),
              h('span', { className: 'dmp-sub' }, L('自动优先顺序：BYOK 商业 API → 元搜索/公开 MCP → 免 Key 网页 → 官方开放 API（关闭后严格按上下排序）', 'Auto-prioritize API keys > MCP/SearXNG > Keyless web > Open APIs'))),
            layerGroups.map(([tierKey, title]) => {
              const ids = orderedIds.filter((id) => (engineMap[id]?.tier || 'api-key') === tierKey)
              if (!ids.length) return null
              return h('div', { key: tierKey, style: { display: 'grid', gap: 6 } },
                h('div', { className: 'dmp-sub', style: { fontWeight: 600, marginTop: 4 } }, title),
                ids.map(renderEngineRow))
            }),
            h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap', marginTop: 4 } },
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: draft.allowPrivateSearxng === true, onClick: () => patchDraft({ allowPrivateSearxng: !draft.allowPrivateSearxng }) }),
                h('span', { className: 'dmp-sub' }, L('允许 SearXNG 使用内网地址', 'Allow local SearXNG URL'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: draft.allowPrivateMcp === true, onClick: () => patchDraft({ allowPrivateMcp: !draft.allowPrivateMcp }) }),
                h('span', { className: 'dmp-sub' }, L('允许自定义 MCP 使用内网地址', 'Allow local custom MCP URL'))),
              h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
                h(Switch, { on: draft.useJinaFallback === true, onClick: () => patchDraft({ useJinaFallback: !draft.useJinaFallback }) }),
                h('span', { className: 'dmp-sub' }, L('直连失败或 JS 空壳页回退 Jina Reader（抓取始终禁内网）', 'Fallback to Jina Reader on failure/SPA')))),
            h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap', marginTop: 6 } },
              h('select', { className: 'dmp-select', style: { width: 'auto', minWidth: 120 }, value: testPlatform, onChange: (e) => setTestPlatform(e.target.value) },
                h('option', { value: 'general' }, L('通用多引擎', 'General')),
                h('option', { value: 'wikipedia' }, 'Wikipedia'),
                h('option', { value: 'wiktionary' }, 'Wiktionary'),
                h('option', { value: 'github' }, 'GitHub'),
                h('option', { value: 'gitee' }, 'Gitee'),
                h('option', { value: 'gitlab' }, 'GitLab'),
                h('option', { value: 'codeberg' }, 'Codeberg'),
                h('option', { value: 'bilibili' }, L('B站视频', 'Bilibili')),
                h('option', { value: 'bilibili_article' }, L('B站专栏', 'Bilibili Article')),
                h('option', { value: 'huggingface' }, 'HuggingFace'),
                h('option', { value: 'hf_datasets' }, 'HF Datasets'),
                h('option', { value: 'mdn' }, 'MDN'),
                h('option', { value: 'wikidata' }, 'Wikidata'),
                h('option', { value: 'stackoverflow' }, 'StackOverflow'),
                h('option', { value: 'askubuntu' }, 'AskUbuntu'),
                h('option', { value: 'mathoverflow' }, 'MathOverflow'),
                h('option', { value: 'hn' }, 'Hacker News'),
                h('option', { value: 'devto' }, 'DEV.to'),
                h('option', { value: 'npm' }, 'npm'),
                h('option', { value: 'pypi' }, 'PyPI'),
                h('option', { value: 'nuget' }, 'NuGet'),
                h('option', { value: 'crates' }, 'Crates.io'),
                h('option', { value: 'pub_dev' }, 'pub.dev'),
                h('option', { value: 'hex' }, 'Hex.pm'),
                h('option', { value: 'rubygems' }, 'RubyGems'),
                h('option', { value: 'dockerhub' }, 'Docker Hub'),
                h('option', { value: 'maven' }, 'Maven'),
                h('option', { value: 'packagist' }, 'Packagist'),
                h('option', { value: 'openlibrary' }, 'Open Library'),
                h('option', { value: 'arxiv' }, 'arXiv'),
                h('option', { value: 'openalex' }, 'OpenAlex'),
                h('option', { value: 'crossref' }, 'Crossref'),
                h('option', { value: 'semanticscholar' }, 'Semantic Scholar'),
                h('option', { value: 'pubmed' }, 'PubMed'),
                h('option', { value: 'dblp' }, 'DBLP'),
                h('option', { value: 'europepmc' }, 'Europe PMC'),
                h('option', { value: 'doaj' }, 'DOAJ'),
                h('option', { value: 'internet_archive' }, 'Internet Archive')),
              h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 180 }, value: testQuery, placeholder: L('输入测试搜索词…', 'Test search query…'), onChange: (e) => setTestQuery(e.target.value) }),
              h('button', { type: 'button', className: 'dmp-btn sm', disabled: testing === 'search' || !testQuery.trim(), onClick: () => void runTestSearch() }, testing === 'search' ? L('搜索中…', 'Searching…') : L('测试搜索', 'Test search'))),
            searchOut ? h('div', { className: 'dmp-alert ' + (searchOut.ok ? 'ok' : 'err'), style: { margin: 0 } },
              searchOut.ok
                ? h('div', null,
                    h('div', { style: { fontWeight: 500, marginBottom: 4 } }, L(`成功（${(searchOut.enginesUsed || []).join('+')} · ${searchOut.results?.length || 0} 条 · ${searchOut.ms || 0}ms）`, `OK (${(searchOut.enginesUsed || []).join('+')} · ${searchOut.results?.length || 0} results · ${searchOut.ms || 0}ms)`)),
                    (searchOut.results || []).slice(0, 3).map((r, i) => h('div', { key: i, style: { fontSize: 12, marginTop: 2 } }, `${i + 1}. ${r.title} — ${r.url}`)))
                : String(searchOut.error || L('搜索失败', 'Search failed'))) : null,
            h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap', marginTop: 4 } },
              h('input', { className: 'dmp-input', style: { flex: 2, minWidth: 180 }, value: testUrl, placeholder: 'https://example.com', onChange: (e) => setTestUrl(e.target.value) }),
              h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 140 }, value: testFocus, placeholder: L('关注问题（可选）', 'Focus query (optional)'), onChange: (e) => setTestFocus(e.target.value) }),
              h('button', { type: 'button', className: 'dmp-btn sm', disabled: testing === 'fetch' || !testUrl.trim(), onClick: () => void runTestFetch() }, testing === 'fetch' ? L('抓取中…', 'Fetching…') : L('测试抓取', 'Test fetch'))),
            fetchOut ? h('div', { className: 'dmp-alert ' + (fetchOut.ok ? 'ok' : 'err'), style: { margin: 0 } },
              fetchOut.ok
                ? h('div', null,
                    h('div', { style: { fontWeight: 500, marginBottom: 4 } },
                      L(`抓取成功（${fetchOut.source || 'direct'} · 原文 ${fetchOut.rawChars || 0} 字 → 输出 ${fetchOut.outputChars || 0} 字${fetchOut.summarized ? ` · 摘要模型 ${fetchOut.summaryModel}` : ''} · ${fetchOut.ms || 0}ms）`,
                        `OK (${fetchOut.source || 'direct'} · ${fetchOut.rawChars || 0} → ${fetchOut.outputChars || 0} chars${fetchOut.summarized ? ` · ${fetchOut.summaryModel}` : ''} · ${fetchOut.ms || 0}ms)`)),
                    h('div', { style: { fontSize: 12, whiteSpace: 'pre-wrap', maxHeight: 140, overflow: 'auto' } }, String(fetchOut.content || '').slice(0, 600)))
                : String(fetchOut.error || L('抓取失败', 'Fetch failed'))) : null)),

        h('section', { className: 'dmp-section' },
          h('div', { className: 'dmp-section-title' },
            h('span', null, L('省积分摘要模型（把长网页压短再喂主模型）', 'Credit-saving summarizer (condense long pages)')),
            h('span', { className: 'dmp-grow' }),
            h('div', { className: 'dmp-seg-group' },
              h('button', { type: 'button', className: 'dmp-seg-btn' + (draft.summaryMode === 'auto' ? ' on' : ''), onClick: () => patchDraft({ summaryMode: 'auto' }) }, L('超阈值自动压缩', 'Auto')),
              h('button', { type: 'button', className: 'dmp-seg-btn' + (draft.summaryMode === 'always' ? ' on' : ''), onClick: () => patchDraft({ summaryMode: 'always' }) }, L('始终压缩', 'Always')),
              h('button', { type: 'button', className: 'dmp-seg-btn' + (draft.summaryMode === 'off' ? ' on' : ''), onClick: () => patchDraft({ summaryMode: 'off' }) }, L('仅原文', 'Raw only')))),
          h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
            recs.length ? h('div', null,
              h('div', { className: 'dmp-orch-rec-head' },
                h('div', { className: 'dmp-sub' }, L('摘要模型推荐（连点同一卡片或点「换一批」切换，点保存生效）', 'Summarizer recommendations (click again or Shuffle to cycle)')),
                recs.some((b) => (b.candidates?.length || 1) > 1) ? h('button', {
                  type: 'button',
                  className: 'dmp-btn sm',
                  disabled: busy,
                  onClick: cycleAllWebRecs,
                }, L('换一批', 'Shuffle')) : null),
              h('div', { className: 'dmp-orch-rec-bar' },
                recs.map((bucket) => {
                  const pool = Array.isArray(bucket.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
                  const curIdx = (recIndices[bucket.key] || 0) % pool.length
                  const rec = pool[curIdx]
                  const pairText = `主：${stripVisionProviderPrefix(rec.primary.name || rec.primary.id, rec.primary.providerLabel)} → 备：${rec.fallback ? stripVisionProviderPrefix(rec.fallback.name || rec.fallback.id, rec.fallback.providerLabel) : '—'}`
                  const active = isWebRecActive(rec)
                  return h('button', {
                    key: bucket.key,
                    type: 'button',
                    className: 'dmp-orch-rec' + (active ? ' active' : ''),
                    disabled: busy,
                    title: pool.length > 1
                      ? L(`${pairText}\n再次点击切换到下一个推荐 (${curIdx + 1}/${pool.length})`, `${pairText}\nClick again for next pick (${curIdx + 1}/${pool.length})`)
                      : pairText,
                    onClick: () => onClickWebRec(bucket),
                  },
                    h('span', { className: 'dmp-orch-rec-top' },
                      h('span', null, rec.title),
                      pool.length > 1 ? h('span', { className: 'dmp-orch-rec-idx' }, `${curIdx + 1}/${pool.length}`) : null,
                      h('span', { className: 'dmp-grow' }),
                      h('span', { className: 'dmp-tag ' + (rec.tone || '') }, rec.badge)),
                    h('span', { className: 'dmp-orch-rec-pair' }, pairText))
                }))) : null,
            h('input', {
              className: 'dmp-input',
              placeholder: L('筛选模型名或供应商（可选）…', 'Filter models or providers…'),
              value: modelFilter,
              onChange: (e) => setModelFilter(e.target.value),
            }),
            h('div', { className: 'dmp-orch-grid' },
              h('label', { style: { display: 'grid', gap: 4 } },
                h('span', { className: 'dmp-sub' }, L('主摘要模型（推荐低倍率/免费模型）', 'Primary summarizer (low-cost)')),
                h('select', { className: 'dmp-select', value: draft.summaryPrimaryModel || '', onChange: (e) => patchDraft({ summaryPrimaryModel: e.target.value }) },
                  h('option', { value: '' }, L('— 不使用摘要模型 —', '— Disabled —')),
                  draft.summaryPrimaryModel && !filteredModels.some((m) => m.id === draft.summaryPrimaryModel) ? h('option', { value: draft.summaryPrimaryModel }, draft.summaryPrimaryModel) : null,
                  filteredModels.map(renderModelOption))),
              h('label', { style: { display: 'grid', gap: 4 } },
                h('span', { className: 'dmp-sub' }, L('备用摘要模型（主用报错时自动接管）', 'Fallback summarizer')),
                h('select', { className: 'dmp-select', value: draft.summaryFallbackModel || '', onChange: (e) => patchDraft({ summaryFallbackModel: e.target.value }) },
                  h('option', { value: '' }, L('— 无备用 —', '— None —')),
                  draft.summaryFallbackModel && !filteredModels.some((m) => m.id === draft.summaryFallbackModel) ? h('option', { value: draft.summaryFallbackModel }, draft.summaryFallbackModel) : null,
                  filteredModels.map(renderModelOption)))),
            h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 } },
              h('label', { style: { display: 'grid', gap: 4 } },
                h('span', { className: 'dmp-sub' }, L('自动压缩阈值（字）', 'Summary threshold (chars)')),
                h('input', { className: 'dmp-input', type: 'number', min: 500, max: 30000, value: draft.summaryThresholdChars ?? 3500, onChange: (e) => patchDraft({ summaryThresholdChars: Number(e.target.value) || 3500 }) })),
              h('label', { style: { display: 'grid', gap: 4 } },
                h('span', { className: 'dmp-sub' }, L('摘要最大 Token', 'Summary max tokens')),
                h('input', { className: 'dmp-input', type: 'number', min: 200, max: 4096, value: draft.summaryMaxOutputTokens ?? 900, onChange: (e) => patchDraft({ summaryMaxOutputTokens: Number(e.target.value) || 900 }) })),
              h('label', { style: { display: 'grid', gap: 4 } },
                h('span', { className: 'dmp-sub' }, L('原文裁剪上限（字）', 'Max raw chars')),
                h('input', { className: 'dmp-input', type: 'number', min: 1500, max: 50000, value: draft.maxRawChars ?? 12000, onChange: (e) => patchDraft({ maxRawChars: Number(e.target.value) || 12000 }) })),
              h('label', { style: { display: 'grid', gap: 4 } },
                h('span', { className: 'dmp-sub' }, L('默认搜索条数（1–15）', 'Max results (1–15)')),
                h('input', { className: 'dmp-input', type: 'number', min: 1, max: 15, value: draft.maxResults ?? 6, onChange: (e) => patchDraft({ maxResults: Number(e.target.value) || 6 }) })),
              h('label', { style: { display: 'grid', gap: 4 } },
                h('span', { className: 'dmp-sub' }, L('本地预压缩上限（字）', 'Precompress max chars')),
                h('input', { className: 'dmp-input', type: 'number', min: 1200, max: 30000, value: draft.precompressMaxChars ?? 6000, onChange: (e) => patchDraft({ precompressMaxChars: Number(e.target.value) || 6000 }) }))),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h(Switch, { on: draft.extractivePrecompress !== false, onClick: () => patchDraft({ extractivePrecompress: draft.extractivePrecompress === false }) }),
              h('span', null, L('启用本地 BM25 段落预压缩（送摘要模型前先砍掉 60%–80% 无关段落；批量 urls 支持合并一次摘要）', 'Local BM25 pre-compression before summarizer (plus batch urls single-summary)'))),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h(Switch, { on: draft.parallelRrf !== false, onClick: () => patchDraft({ parallelRrf: draft.parallelRrf === false }) }),
              h('span', null, L('多引擎并发 RRF 倒数排名融合去重', 'Parallel multi-engine RRF rank fusion'))),
            h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
              h(Switch, { on: draft.preferLlmsTxt === true, onClick: () => patchDraft({ preferLlmsTxt: draft.preferLlmsTxt !== true }) }),
              h('span', null, L('文档站优先探测 /llms.txt 纯净 Markdown（省 ~70% 阅读 Token）', 'Probe /llms.txt on doc roots (saves ~70% tokens)'))),
            h('div', { className: 'dmp-note', style: { margin: 0 } },
              L('成本说明：本项「零缓存反噬」——网页是在进聊天记录之前先在本地压缩、再送摘要模型的，绝不会修改已有对话前缀缓存。仅当你需要保留整页原样代码/表格时再关闭。',
                'Cost note: zero KV-cache break risk — pages are compressed locally before entering summary or chat history.')),
            err ? h('div', { className: 'dmp-alert err' }, err) : null,
            msg ? h('div', { className: 'dmp-alert ok' }, msg) : null)),

        h('div', { className: 'dmp-sticky-save' + (dirty ? ' dirty' : ''), style: { marginTop: 18 } },
          h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void saveAll() }, busy ? L('保存中…', 'Saving…') : L('保存配置', 'Save config')),
          h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => void clearCache() }, L('清空缓存与冷却', 'Clear cache & cooldowns')),
          renderSaveTag({ dirty, busy, savedAt }),
          h('span', { className: 'dmp-sub' }, dirty
            ? L('修改尚未保存，点击「保存配置」生效', 'Unsaved changes — click Save config to apply')
            : L('当前配置已保存生效', 'All changes saved'))))
    }

