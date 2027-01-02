    /* ───────── 渠道响应解析 ───────── */
    function modelsFromChannel (payload) {
      const list = []
      const walk = (node, hint) => {
        if (!node) return
        if (Array.isArray(node)) { node.forEach((n) => walk(n, hint)); return }
        if (typeof node !== 'object') return
        const nextHint = node.region
          ? normRegion(node.region)
          : node.platform === 'officeace'
            ? 'cn'
            : (hint || 'cn')
        if (Array.isArray(node.models)) {
          for (const m of node.models) {
            list.push({ ...m, region: normRegion(m.region || nextHint) })
          }
        }
        if (Array.isArray(node.platforms)) {
          node.platforms.forEach((p) => walk(p, p.region ? normRegion(p.region) : (p.platform === 'officeace' ? 'cn' : nextHint)))
        }
        if (node.data) walk(node.data, nextHint)
      }
      walk(payload, null)
      const seen = new Set()
      const out = []
      for (const m of list) {
        const id = m.id || m.name || m.model
        if (!id) continue
        const reg = normRegion(m.region)
        const dedupeKey = reg + '::' + String(id)
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        out.push({
          id: String(id),
          name: m.name || String(id),
          contextWindow: m.contextWindow || m.context || m.maxTokens || 0,
          maxOutputTokens: m.maxOutputTokens || 0,
          creditMultiplier: m.creditMultiplier || m.multiplier || 0,
          creditDisplay: m.creditDisplay || '',
          reasoning: !!(m.reasoning || m.thinking),
          multimodal: !!(m.multimodal || m.vision),
          toolCall: !!m.toolCall,
          textCap: !!m.textCap,
          fastMode: !!m.fastMode,
          paid: typeof m.paid === 'boolean' ? m.paid : null,
          group: m.group || '',
          desc: m.desc || '',
          health: m.health || null,
          region: reg === 'unknown' ? 'cn' : reg,
        })
      }
      return out
    }

    function channelCredit (payload) {
      let total = 0
      let found = false
      const add = (v) => { if (typeof v === 'number' && Number.isFinite(v)) { total += v; found = true } }
      const take = (c) => {
        if (!c || typeof c !== 'object') return
        if (typeof c.remain === 'number') return add(c.remain)
        if (typeof c.available === 'number') return add(c.available)
        if (typeof c.balance === 'number') return add(c.balance)
        if (typeof c.remaining === 'number') return add(c.remaining)
        if (typeof c.total === 'number') return add(c.total)
        if (c.total && typeof c.total === 'object') {
          if (typeof c.total.remain === 'number') return add(c.total.remain)
          if (typeof c.total.total === 'number') return add(c.total.total)
        }
      }
      const walk = (n) => {
        if (!n || typeof n !== 'object') return
        if (Array.isArray(n)) { n.forEach(walk); return }
        take(n.credits || n.credit)
        if (n.data) walk(n.data)
        if (n.platforms) walk(n.platforms)
      }
      walk(payload)
      return found ? Math.round(total * 100) / 100 : null
    }

    function formatExpiryShort (expMs) {
      if (!expMs || !Number.isFinite(expMs)) return ''
      const d = new Date(expMs)
      const p2 = (n) => String(n).padStart(2, '0')
      const dateStr = `${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
      const diffMs = expMs - Date.now()
      if (diffMs <= 0) return L(`${dateStr}（已到期）`, `${dateStr} (expired)`)
      const hours = diffMs / 3600000
      if (hours < 1) {
        const mins = Math.max(1, Math.round(diffMs / 60000))
        return L(`${dateStr}（剩 ${mins} 分钟）`, `${dateStr} (${mins}m left)`)
      }
      if (hours < 48) return L(`${dateStr}（剩 ${Math.round(hours * 10) / 10} 小时）`, `${dateStr} (${Math.round(hours * 10) / 10}h left)`)
      const days = Math.round((hours / 24) * 10) / 10
      return L(`${dateStr}（剩 ${days} 天）`, `${dateStr} (${days}d left)`)
    }

    function channelCreditExpiry (acctPayload, fallbackCredits) {
      const now = Date.now()
      const pkgs = []
      const nodeFallbacks = []
      const dayKey = (ms) => {
        const d = new Date(ms)
        return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
      }
      const parseMs = (v) => {
        if (typeof v === 'number' && Number.isFinite(v) && v > 1e12) return v
        if (typeof v === 'string' && v.trim()) {
          const t = Date.parse(v)
          if (Number.isFinite(t) && t > 0) return t
        }
        return 0
      }
      const collectNode = (node, regionLabel) => {
        if (!node || typeof node !== 'object') return
        if (node.status && node.status !== 'signed-in') return
        const c = node.credits && typeof node.credits === 'object' ? node.credits : null
        if (!c) return
        const rawPkgs = Array.isArray(c.packages) ? c.packages : []
        let gotPkg = false
        for (const p of rawPkgs) {
          if (!p || typeof p !== 'object') continue
          const rem = Number(p.remain ?? p.remaining)
          const expMs = parseMs(p.expiresAtMs ?? p.expiry ?? p.expiresAt)
          if (!Number.isFinite(rem) || rem <= 0 || !expMs || expMs <= now) continue
          gotPkg = true
          pkgs.push({
            name: String(p.packageName || p.name || (p.monthly ? L('月度积分', 'Monthly credits') : L('积分包', 'Credits'))),
            remain: Math.round(rem * 100) / 100,
            expiresAtMs: expMs,
            region: regionLabel || '',
          })
        }
        if (!gotPkg) {
          const totalObj = c.total && typeof c.total === 'object' ? c.total : null
          const expAmt = Number(c.expiring ?? totalObj?.expiring ?? c.expiringSoon)
          const expMs = parseMs(c.periodEnd ?? c.expiresAt ?? c.expiry ?? node.periodEnd ?? node.expiresAt)
          const hasAmt = Number.isFinite(expAmt) && expAmt > 0
          if (hasAmt || (expMs && expMs > now)) {
            nodeFallbacks.push({
              amount: hasAmt ? Math.round(expAmt * 100) / 100 : null,
              expiresAtMs: (expMs && expMs > now) ? expMs : 0,
              region: regionLabel || '',
            })
          }
        }
      }
      const root = (acctPayload && typeof acctPayload === 'object' && !Array.isArray(acctPayload) && acctPayload.data && typeof acctPayload.data === 'object')
        ? acctPayload.data
        : acctPayload
      if (Array.isArray(root)) {
        for (const item of root) {
          if (item && typeof item === 'object') collectNode(item.data || item, item.region || '')
        }
      } else if (Array.isArray(root?.platforms)) {
        for (const item of root.platforms) collectNode(item, item?.region || '')
      } else if (root?.regions && typeof root.regions === 'object') {
        for (const [reg, item] of Object.entries(root.regions)) {
          if (item && typeof item === 'object') collectNode(item.data || item, reg)
        }
      } else if (root && typeof root === 'object') {
        collectNode(root, '')
      }
      // 无渠道详情时回退至 /overview 缓存字段（不重复叠加）
      if (!pkgs.length && !nodeFallbacks.length && fallbackCredits && typeof fallbackCredits === 'object') {
        collectNode({ status: 'signed-in', credits: fallbackCredits }, '')
      }
      if (pkgs.length) {
        pkgs.sort((a, b) => a.expiresAtMs - b.expiresAtMs)
        const earliestMs = pkgs[0].expiresAtMs
        const earliestDay = dayKey(earliestMs)
        let amt = 0
        for (const p of pkgs) {
          if (dayKey(p.expiresAtMs) === earliestDay) amt += p.remain
        }
        const hoursLeft = (earliestMs - now) / 3600000
        const tooltip = pkgs.slice(0, 6).map((p) => `${p.region ? '[' + p.region + '] ' : ''}${p.name}: ${fmt(p.remain)} · ${formatExpiryShort(p.expiresAtMs)}`).join('\n')
        return {
          amount: Math.round(amt * 100) / 100,
          expiryMs: earliestMs,
          hoursLeft,
          tooltip,
          packages: pkgs.slice(0, 6),
        }
      }
      if (nodeFallbacks.length) {
        nodeFallbacks.sort((a, b) => (a.expiresAtMs || Infinity) - (b.expiresAtMs || Infinity))
        const first = nodeFallbacks[0]
        const hoursLeft = first.expiresAtMs ? (first.expiresAtMs - now) / 3600000 : null
        return {
          amount: first.amount,
          expiryMs: first.expiresAtMs || 0,
          hoursLeft,
          tooltip: first.expiryMs ? formatExpiryShort(first.expiresAtMs) : '',
          packages: [],
        }
      }
      return null
    }

    function channelRegionsSummary (payload) {
      const out = []
      const arr = Array.isArray(payload?.data) ? payload.data : (Array.isArray(payload) ? payload : [])
      for (const item of arr) {
        if (!item || typeof item !== 'object' || !item.region) continue
        const d = item.data || null
        out.push({
          region: item.region,
          signedIn: !!(d && d.status === 'signed-in'),
          accountName: d?.accountName || '',
          models: Array.isArray(d?.models) ? d.models.length : 0,
          credits: channelCredit(d),
          checkedIn: d?.checkin ? (d.checkin.checkedIn ?? d.checkin.todayCheckedIn ?? (d.checkIn?.claimable === false)) : null,
          error: item.error || '',
        })
      }
      return out
    }

    function channelAccounts (payload) {
      const out = []
      const push = (a, region) => {
        if (!a || typeof a !== 'object') return
        const id = a.id || a.accountId || a.userId || a.accountName || a.userName
        if (!id) return
        const rawCredit = typeof a.total === 'number' ? a.total
          : (typeof a.available === 'number' ? a.available
            : (typeof a.generalAvailable === 'number' ? a.generalAvailable + (Number(a.workAvailable) || 0)
              : (typeof a.credits === 'number' ? a.credits : null)))
        out.push({
          id: String(id),
          name: a.accountName || a.userName || a.label || String(id),
          credit: rawCredit !== null && Number.isFinite(rawCredit) ? Math.round(rawCredit * 100) / 100 : null,
          region: a.region || region || '',
          active: typeof a.selected === 'boolean' ? a.selected : a.active === true,
          hasExplicitSel: typeof a.selected === 'boolean',
          primaryActive: a.primaryActive === true,
          fromManual: a.fromManual === true,
          sourceSlot: a.sourceSlot || '',
          status: a.error ? 'error' : 'ok',
          error: a.error || '',
          unfreezeUrl: typeof a.unfreezeUrl === 'string' && /^https:\/\//.test(a.unfreezeUrl) ? a.unfreezeUrl : '',
        })
      }
      const walk = (n, region) => {
        if (!n || typeof n !== 'object') return
        if (Array.isArray(n)) { n.forEach((x) => walk(x, region)); return }
        const r = n.region || region
        if (Array.isArray(n.accounts)) n.accounts.forEach((a) => push(a, r))
        else if (n.accountName && typeof n.accountName === 'string') push({ accountName: n.accountName, id: n.accountName, region: r, active: true }, r)
        if (Array.isArray(n.platforms)) n.platforms.forEach((p) => walk(p, p.region || (p.platform === 'officeace' ? 'cn' : r)))
        if (n.data) walk(n.data, r)
      }
      walk(payload, '')
      const seen = new Set()
      const deduped = out.filter((a) => {
        const key = (a.region || '') + '::' + a.id
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      if (deduped.some((a) => a.hasExplicitSel)) {
        // 支持多选与全不选（selected 为布尔值时严格按后端状态）
        return deduped
      }
      if (deduped.some((a) => a.primaryActive === true)) {
        for (const a of deduped) a.active = a.primaryActive === true
      } else {
        let picked = false
        for (const a of deduped) {
          if (!picked && a.active === true) { picked = true }
          else { a.active = false }
        }
      }
      return deduped
    }

    function channelAccountFacts (payload, models) {
      const statuses = []
      const accounts = channelAccounts(payload)
      const walk = (node) => {
        if (!node) return
        if (Array.isArray(node)) { node.forEach(walk); return }
        if (typeof node !== 'object') return
        if (typeof node.status === 'string') statuses.push(node.status.toLowerCase())
        walk(node.data); walk(node.platforms)
      }
      walk(payload)
      const signedIn = statuses.some((s) => /^(signed[_ -]?in|logged[_ -]?in)$/.test(s))
      const signedOut = statuses.some((s) => /^(signed[_ -]?out|logged[_ -]?out|not[_ -]?logged[_ -]?in)$/.test(s))
      const cr = channelCredit(payload)
      const facts = { models: models.length }
      if (accounts.length) facts.accounts = accounts.length
      if (cr != null) facts.credits = { amount: cr }
      if (signedIn || signedOut) facts.loggedIn = signedIn
      return facts
    }

    function modelsFromSource (payload) {
      const arr = (payload && (payload.models || (payload.data && payload.data.models))) || []
      const out = []
      const seen = new Set()
      for (const m of arr) {
        const id = typeof m === 'string' ? m : (m.id || m.name || m.model)
        if (!id || seen.has(id)) continue
        seen.add(id)
        out.push({
          id: String(id),
          name: (m && (m.name || m.id)) || String(id),
          contextWindow: (m && (m.contextWindow || m.context || m.maxTokens)) || 0,
          maxOutputTokens: (m && m.maxOutputTokens) || 0,
          creditMultiplier: (m && (m.creditMultiplier || m.multiplier)) || 0,
          creditDisplay: (m && m.creditDisplay) || '',
          reasoning: !!(m && (m.reasoning || m.thinking)),
          multimodal: !!(m && (m.multimodal || m.vision)),
          toolCall: !!(m && m.toolCall),
          textCap: !!(m && m.textCap),
          fastMode: !!(m && m.fastMode),
          group: (m && m.group) || '',
          desc: (m && m.desc) || '',
          health: (m && m.health) || null,
          region: normRegion(m && m.region),
          paid: typeof m?.paid === 'boolean' ? m.paid : null,
        })
      }
      return out
    }

    /* ───────── 基础原子组件 ───────── */
    function avatarHue (seed) {
      let x = 0
      for (const c of String(seed || '')) x = (x * 31 + c.charCodeAt(0)) % 360
      return x
    }
    function Avatar ({ name, id }) {
      const ch = String(name || '?').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 1).toUpperCase() || '?'
      const hue = avatarHue(id || name)
      return h('span', {
        className: 'dmp-avatar',
        style: { background: `linear-gradient(135deg, hsl(${hue} 62% 54%), hsl(${(hue + 36) % 360} 62% 42%))` },
      }, ch)
    }
    function Tag ({ text, tone }) {
      return h('span', { className: 'dmp-tag' + (tone ? ' ' + tone : '') }, text)
    }
    function Switch ({ on, onClick, disabled, title }) {
      return h('div', {
        className: 'dmp-switch' + (on ? ' on' : ''),
        role: 'switch',
        'aria-checked': !!on,
        title: title || '',
        style: disabled ? { opacity: 0.5, cursor: 'default' } : undefined,
        onClick: disabled ? undefined : onClick,
      })
    }
    function CopyBtn ({ text, label }) {
      const [done, setDone] = useState(false)
      const copy = () => {
        try {
          navigator.clipboard.writeText(String(text || '')).then(() => {
            setDone(true)
            setTimeout(() => setDone(false), 1500)
          }).catch(() => {})
        } catch { /* ignore */ }
      }
      return h('button', { type: 'button', className: 'dmp-btn sm', onClick: copy }, done ? L('已复制 ✓', 'Copied ✓') : (label || L('复制', 'Copy')))
    }
    function SecretInput ({ value, onChange, placeholder, disabled, multiline }) {
      const [show, setShow] = useState(false)
      if (multiline) {
        return h('textarea', {
          className: 'dmp-textarea',
          rows: 3,
          value,
          placeholder: placeholder || '',
          disabled,
          spellCheck: false,
          autoComplete: 'off',
          onChange,
        })
      }
      return h('div', { className: 'dmp-secret-row' },
        h('input', {
          className: 'dmp-input',
          type: show ? 'text' : 'password',
          value,
          placeholder: placeholder || '',
          disabled,
          autoComplete: 'off',
          spellCheck: false,
          onChange,
        }),
        h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setShow((v) => !v) }, show ? L('隐藏', 'Hide') : L('显示', 'Show')))
    }

    function Modal ({ title, onClose, children }) {
      useEffect(() => {
        const onKey = (e) => { if (e.key === 'Escape') onClose?.() }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onClose])
      return h('div', {
        className: 'dmp-modal-backdrop',
        onClick: (e) => { if (e.target === e.currentTarget) onClose?.() },
      },
      h('div', { className: 'dmp-modal-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        h('div', { style: { display: 'flex', alignItems: 'center', marginBottom: 12, gap: 8 } },
          h('strong', { style: { fontSize: 15 } }, title),
          h('span', { style: { flex: 1 } }),
          h('button', { type: 'button', className: 'dmp-btn', onClick: onClose }, L('关闭', 'Close'))),
        children))
    }

    function ConfirmModal ({ title, message, confirmText, cancelText, danger, busy, onConfirm, onCancel }) {
      return h(Modal, { title: title || L('请确认', 'Confirm'), onClose: busy ? () => {} : onCancel },
        h('p', { style: { margin: '0 0 14px', fontSize: 13, lineHeight: 1.6 } }, message),
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
          h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: onCancel }, cancelText || L('取消', 'Cancel')),
          h('button', {
            type: 'button',
            className: 'dmp-btn ' + (danger ? 'danger' : 'primary'),
            style: danger ? { background: '#dc2626', color: '#fff', borderColor: '#dc2626' } : undefined,
            disabled: busy,
            onClick: onConfirm,
          }, busy ? L('处理中…', 'Working…') : (confirmText || L('确认', 'Confirm')))))
    }

    let cachedRiskMap = null
    function getTokenRiskWarning (kind) {
      if (!cachedRiskMap) cachedRiskMap = {
        cache_guard_off: {
          danger: true,
          title: L('警告：关闭前缀缓存盈亏保护可能反而多花钱', 'Warning: disabling cache guard can spike costs'),
          message: L(
            '关闭保护后，系统会不计代价地追溯改写旧消息。在 95% 高缓存命中的长对话里（假设输入 $1/1M、缓存读 $0.10/1M、上下文 100K）：不改写只需约 $0.0118；为省 30% 字数打穿前缀缓存，本轮直接飙升至约 $0.0700（贵近 6 倍！）。确定关闭吗？',
            'Without this guard, retroactive history rewrites can break KV prefix caching and spike costs 4x–6x on long cached sessions (e.g. $0.0118 vs $0.0700 at 95% hit rate). Disable anyway?',
          ),
          confirmText: L('确认关闭保护', 'Disable guard'),
        },
        obs_mask_on: {
          danger: false,
          title: L('开启 Observation Masking（折叠旧工具输出）前提示', 'Before enabling Observation Masking'),
          message: L(
            '折叠旧输出可显著缩短超长上下文，但一旦追溯修改已经进入缓存的历史消息，会导致本轮前缀缓存失效。建议保持「分块锚点」+「前缀缓存盈亏保护」同时开启，并知悉极少数情况下模型可能需要重新定向读取被折叠的旧文件或日志。',
            'Folding old outputs shrinks long contexts, but retroactive edits break KV cache for the tail. Keep Block Anchoring + Cache Guard enabled. Rarely, the model may re-read folded outputs.',
          ),
          confirmText: L('了解并开启', 'Enable anyway'),
        },
        obs_sliding: {
          danger: true,
          title: L('警告：「滑窗」模式容易每轮打穿前缀缓存', 'Warning: Sliding mode thrashes prefix cache'),
          message: L(
            '「滑窗」会在每轮对话后不断把更早一条消息改写为折叠摘要，使高缓存命中会话的前缀每轮都在变化。强烈建议使用默认的「分块锚点」模式（攒满一批才折一次）。仍要切到滑窗吗？',
            'Sliding mode rewrites older messages nearly every turn, invalidating cached prefixes repeatedly. Block Anchoring is strongly recommended. Switch to Sliding anyway?',
          ),
          confirmText: L('切到滑窗', 'Use Sliding'),
        },
        cli_compress_on: {
          danger: false,
          title: L('开启 RTK 风格日志预压缩前提示', 'Before enabling RTK log compression'),
          message: L(
            '首次到达的新工具日志会零缓存代价压缩一次，并在后续轮次逐字重放（不会反复破缓存）。但对于非标准格式的异常输出，极少数冷门上下文行可能被省略，若发现排查缺信息请临时关闭或定向重读。',
            'Fresh tool logs compress once with zero cache break and replay verbatim. Rarely, unusual lines in non-standard logs may be trimmed.',
          ),
          confirmText: L('了解并开启', 'Enable'),
        },
        extractive_on: {
          danger: false,
          title: L('开启 LLMLingua 式提取压缩前提示', 'Before enabling extractive compression'),
          message: L(
            '零 LLM 提取压缩适合长篇文档、网页正文与冗余文本；用于代码或精细调试输出时，可能丢掉没有报错关键字但仍重要的关联行，导致模型额外多跑 1–2 轮重读（反而更费 Token）。新尾部首次到达压缩，旧历史仍受缓存盈亏保护。',
            'Extractive compression excels on prose/docs, but on code/debugging it may omit subtle non-error lines and cause extra re-read turns. Fresh tail only unless prefix resets.',
          ),
          confirmText: L('了解并开启', 'Enable'),
        },
        tool_prune_on: {
          danger: true,
          title: L('高风险：修改/过滤工具表会打穿整段 KV 缓存', 'Caution: modifying tool schemas resets full KV cache'),
          message: L(
            '工具定义（payload.tools）位于提示词最前方！如果在长对话中途开启或调整「压缩顶层描述 / 深度无损瘦身 / 按前缀过滤 MCP」，会导致后面整段系统提示与全部历史缓存一次性全部失效。正确用法：只在「开新会话前」调整并保持固定；该能力仅对经本插件本机网关转发的模型生效。',
            'Tool definitions sit at the very front of the prompt. Changing them mid-session invalidates the ENTIRE KV cache. Only adjust before starting a new session; applies to local-gateway-routed models only.',
          ),
          confirmText: L('了解并应用', 'Apply'),
        },
        tool_lazy_on: {
          danger: true,
          title: L('开启「工具按需休眠代理（Deferred Tools）」前提示', 'Before enabling deferred lazy tool proxy'),
          message: L(
            '开启后仅保留核心工具常驻完整 Schema，其余工具会收敛成静态清单并经 dmp_tool_search（按需查 Schema）与 dmp_tool_call（网关透明还原成原生调用）使用，通常可把 170 个工具从 ~48K 压到 ~4–6K 且不打穿后续 KV 缓存。注意：① 建议在「新开会话前」开启并固定；② 仅对经本插件本机网关转发的模型生效；③ 极少数严格校验工具名的模型若异常可切回「深度无损瘦身」或关闭。',
            'Keeps only core tools in full schema; hibernated tools live in a static catalog and use dmp_tool_search + transparent gateway dmp_tool_call (~85% smaller on cold start without breaking subsequent KV cache). Best enabled before a new session; gateway-routed models only.',
          ),
          confirmText: L('了解并开启', 'Enable'),
        },
        compact_auto_on: {
          danger: false,
          title: L('开启「超阈值自动 Compact 检查点」前提示', 'Before enabling auto Compact checkpoint'),
          message: L(
            '达到 Token 阈值后会在后台异步生成一次锚定摘要检查点（不阻塞当前回复，下一轮生效），相当于一次前缀重置，并可通过「撤销压缩」随时恢复原文。若偏好完全手动控制，建议保持关闭并用「预览并压缩」按钮。',
            'Generates a one-time anchored summary checkpoint in background once the threshold is reached (takes effect next turn, undoable anytime).',
          ),
          confirmText: L('了解并开启', 'Enable'),
        },
        concise_style_on: {
          danger: false,
          title: L('切换表达/思考模式前提示（改系统提示前缀）', 'Before changing output/thinking style'),
          message: L(
            '修改表达模式会改动系统提示词前缀，在已有长对话中途切换会产生一次前缀缓存失效。建议在「新开会话前」固定下来。此外 Caveman 极简与 CoD 草稿思考会刻意压短解释，涉及复杂方案评审或教学时建议切回关闭或精简模式。',
            'Switching style alters the system prompt prefix (1-time cache reset if done mid-session). Best chosen before a new session; Caveman/CoD may be too terse for teaching or deep design reviews.',
          ),
          confirmText: L('了解并切换', 'Switch'),
        },
        mount_tool_on: {
          danger: false,
          title: L('挂载/卸载扩展工具前提示', 'Before toggling extra host tools'),
          message: L(
            '启用或停用 dmp_repo_map / dmp_fact_memo 会改变工具列表前缀（若在已有长对话中途操作会引发一次缓存重建），并增加少量每轮固定工具 Schema 占用（约 150–250 Token/轮）。建议新开会话前定好。',
            'Adding/removing tools changes the tool prefix once if done mid-session and adds a small per-turn schema cost (~150–250 tok/turn).',
          ),
          confirmText: L('了解并切换', 'Continue'),
        },
        orch_auto_tier: {
          danger: false,
          title: L('开启双模型自动分级路由前提示', 'Before enabling auto tier routing'),
          message: L(
            '双模型编排在规划/执行模型之间切换时，两个模型各自维护独立 KV 缓存，不能互通复用。简单问答开启编排反而可能多一次规划开销；该模式最适合「多步改代码、读文件较多」的复杂任务。',
            'Switching between Plan and Exec models does not share KV cache across models. Best for multi-step coding tasks rather than short Q&A.',
          ),
          confirmText: L('了解并开启', 'Enable'),
        },
        orch_qa_direct: {
          danger: false,
          title: L('开启「纯问答前置直连执行模型」前提示', 'Before enabling direct Q&A pre-routing'),
          message: L(
            '开启后，系统会在请求进入规划模型前用本地轻量规则识别简单纯问答（不含改文件/命令/排错/路径/代码/附件），直接发给低倍率执行模型回复。请先了解以下代价：\n' +
            '1) 误判与重跑代价：规则分流可能把看似简短但暗含深层排查或设计的问题误送执行模型，导致回答深度不够，或需调用 dmp_enter_plan_mode 交回规划模型重跑（反而多花一轮）；\n' +
            '2) KV 缓存冷启动：同一会话里「纯问答 ↔ 改代码」交替进行时，规划与执行模型各自维护独立 KV 缓存、不能互通，切换仍会打穿冷启动（整场都是纯问答时直接关闭「编排」更省）；\n' +
            '3) 硬拦截差异：直连执行阶段不会经过规划期只读工具护栏（仅靠提示词约束不要改文件，复杂任务交回规划）；\n' +
            '4) 提示词前缀差异：直答模式使用精简问答提示词，与常规执行阶段提示词不同。',
            'Simple Q&A messages bypass the planner via local rules and go straight to the cheaper execution model. Tradeoffs:\n' +
            '1) Misrouting / extra turn: subtle debugging or design questions may be routed to the weaker executor and need a handback via dmp_enter_plan_mode;\n' +
            '2) KV cache cold start: alternating between Q&A and coding tasks in one session still hits separate model caches (disabling Orchestrator is cheaper for pure Q&A sessions);\n' +
            '3) Guardrail gap: direct Q&A skips planner read-only tool interception (relies on prompt discipline);\n' +
            '4) Prompt prefix difference: uses a lightweight direct-Q&A prompt distinct from regular execution mode.',
          ),
          confirmText: L('了解代价并开启', 'Accept tradeoffs & enable'),
        },
        orch_dynamic_effort: {
          danger: false,
          title: L('开启短计划自动降执行思考强度前提示', 'Before enabling dynamic exec effort'),
          message: L(
            '短计划并不总是简单任务（例如只写了两行但涉及竞态或复杂类型）。如果执行阶段思考档位降得过低导致改错重试，多出的重试轮数可能抵消省下的 Token。建议先用 low/medium 观察实际通过率。',
            'Short plans can still hide tricky bugs. Over-lowering execution effort may trigger retries that erase token savings.',
          ),
          confirmText: L('了解并开启', 'Enable'),
        },
        vision_ocr_hybrid: {
          danger: false,
          title: L('开启 OCR 优先混合模式前提示', 'Before enabling OCR-first hybrid'),
          message: L(
            '纯文字/报错截图走本机 OCR 可做到 0 Token；但遇到界面布局、颜色状态、图表趋势时 OCR 无法理解（提问含图表/颜色等关键词时会自动回退 VLM）。若发现模型反复追问图片细节导致多轮重试，请切回常规 VLM 模式。',
            'Local OCR saves 100% tokens on text/error screenshots, but misses layout/charts/colors (auto-falls back when prompted). Disable if it causes follow-up retries.',
          ),
          confirmText: L('了解并开启', 'Enable'),
        },
      }
      return cachedRiskMap[kind] || null
    }

    let cachedGlossary = null
    function getTokenSaverGlossary () {
      if (!cachedGlossary) cachedGlossary = {
        kv_cache: {
          title: L('KV 缓存 / 前缀缓存', 'KV / Prefix Cache'),
          tag: L('省钱核心', 'Core'),
          tagTone: 'ok',
          summary: L('模型服务商把对话开头「一字不差」的那段内容临时记住，下一轮不用重算、通常只收约 1/10 的价格。', 'Providers cache the unchanged beginning of your prompt and charge ~1/10 price on subsequent turns.'),
          detail: L('请求从前往后的顺序大致是：工具定义 → 系统提示词 → 早期对话 → 最新提问。只要前面任意一个字改了（或换了模型），它后面的缓存就会全部作废。', 'Order: tools → system prompt → older turns → latest message. Editing anything early invalidates everything after it.'),
          advice: L('工具表、表达模式尽量在「开新会话前」一次选好，中途别乱切。', 'Pick tools and style before starting a new session and keep them fixed.'),
        },
        compact: {
          title: L('Compact 历史压缩检查点', 'Compact Checkpoint'),
          tag: L('长对话救星', 'Long chats'),
          tagTone: 'accent',
          summary: L('把很长对话里早期的冗长过程浓缩成一段简短摘要，只保留最近几轮原文继续聊。', 'Summarizes early verbose history into a short checkpoint while keeping the last few turns verbatim.'),
          detail: L('聊天越久，每轮都要把全部旧内容重新发给模型。插件自带的网关 Compact 会把摘要固定成锚点，之后每轮稳定重放，不依赖宿主原生 /compact（即使被其他插件禁用也能用）。', 'Gateway Compact anchors the summary so it replays identically each turn, even when native /compact is disabled.'),
          advice: L('轮数多或输入超过 60K Token 时用一次；随时可以点「撤销压缩」恢复原文。仅对经本插件网关转发的模型生效。', 'Use when turns or tokens grow large; undoable anytime. Applies to gateway-routed models only.'),
        },
        concise: {
          title: L('精简模式（Concise）', 'Concise Mode'),
          tag: L('省输出字数', 'Output'),
          tagTone: 'ok',
          summary: L('告诉模型「少说客套话、别重复问题，直接给结论和关键点」。', 'Asks the model to skip filler and give concise bullets and exact paths.'),
          detail: L('在系统提示词末尾固定加几行简短要求，每轮字节完全一致，不会反复破坏缓存。', 'Appends a fixed static system rule without thrashing cache.'),
          advice: L('日常改代码、查问题很适合；在「开新会话前」开启效果最好。', 'Great for daily coding; best enabled before starting a new session.'),
        },
        caveman: {
          title: L('Caveman 极简模式', 'Caveman Mode'),
          tag: L('极短输出', 'Ultra-terse'),
          tagTone: 'warn',
          summary: L('让模型像发电报一样只回最核心的 3～5 条要点，几乎不写解释和过渡句。', 'Telegraphic style: only core decision, file:line, command, and result.'),
          detail: L('比「精简模式」压得更狠，主要节省模型生成答案时消耗的输出 Token（输出通常比输入更贵）。', 'Saves output tokens aggressively—useful when output pricing is high.'),
          advice: L('适合老手快速排查；如果是学习原理或要看详细讲解，建议切回关闭或精简模式。', 'Best for quick debugging; turn off for tutorials or detailed explanations.'),
        },
        cod: {
          title: L('CoD 草稿思考（Chain of Draft）', 'Chain of Draft (CoD)'),
          tag: L('精简推理', 'Reasoning'),
          tagTone: 'accent',
          summary: L('让模型打草稿思考时别写长篇小作文，每一步只留简短关键词、公式或事实。', 'Keeps intermediate reasoning steps brief (<=10 words per step).'),
          detail: L('在尽量保留推理正确率的同时，大幅缩短「思考过程」的字数和等待时间。', 'Reduces thinking token usage and latency while keeping accuracy.'),
          advice: L('适合日常开发和数学/逻辑题；特别复杂的方案评审可按需关闭。', 'Good for routine coding and analysis; turn off for deep architectural reviews if needed.'),
        },
        orch_link: {
          title: L('双模型编排联动', 'Orchestrator Link'),
          tag: L('推荐常开', 'Recommended'),
          tagTone: 'ok',
          summary: L('规划模型和执行模型本来就会来回切换，打开后插件不会再把它误报成「前缀变动」。', 'Tracks KV cache lanes per model so planned Plan↔Exec switches stop triggering false warnings.'),
          detail: L('按每个模型分别记录缓存指纹：正常编排切换不告警，但同一个模型中途改了规则或工具表仍会提醒；第一次进入执行模型冷轨时还能顺带折叠旧输出。', 'Maintains separate hashes per model lane and piggybacks pending folding on cold-lane entry.'),
          advice: L('只要用了「双模型编排」就建议保持开启。', 'Keep ON whenever Dual-Model Orchestrator is enabled.'),
        },
        route_hint: {
          title: L('轻量复杂度路由建议', 'Complexity Routing Hint'),
          tag: L('仅提示', 'Advisory'),
          tagTone: '',
          summary: L('判断你这次提问是简单还是复杂，简单问题就提醒你「其实用便宜的小模型就够了」。', 'Scores prompt complexity and suggests a lighter effort/model for simple questions.'),
          detail: L('参考 RouteLLM 的思路在本地做轻量规则判断，只展示提示，绝不会偷偷帮你切换模型。', 'Local rule-based heuristic; never switches models automatically.'),
          advice: L('担心额度花太快可以打开，不想看提示就关掉。', 'Helpful for saving quota; optional and read-only.'),
        },
        file_read_dedup: {
          title: L('重复读文件智能去重', 'File-read Deduplication'),
          tag: L('零破缓存', 'Zero break'),
          tagTone: 'ok',
          summary: L('AI 短时间内反复读取同一个没改过的文件时，自动把重复内容折叠成一句引用提示。', 'When the model re-reads an unchanged file in the same session, collapses the duplicate text into a short reference.'),
          detail: L('仅比对文件 SHA-256 与磁盘修改时间，文件只要被修改过就会照常发送完整最新内容，不碰历史前缀。', 'Compares content hash and disk state; any edited file is always sent in full without breaking earlier cache.'),
          advice: L('写代码时能省掉不少重复读盘 Token，推荐保持开启。', 'Saves redundant file-read tokens during coding; safe to keep ON.'),
        },
        rtk_cli: {
          title: L('RTK 风格日志预压缩', 'RTK CLI Log Compression'),
          tag: L('安全推荐', 'Safe'),
          tagTone: 'ok',
          summary: L('把命令行跑出来的又长又乱的日志（进度条、颜色代码、重复刷屏行）先清干净再发给模型。', 'Strips ANSI color codes, progress noise, and repeated lines while preserving errors and test summaries.'),
          detail: L('只在新日志刚到达的那一刻压缩一次，后面每轮原样重放，不会破坏前面已有对话的缓存，同时完整保留报错、文件路径和测试汇总。', 'Compresses fresh tool logs once and replays verbatim—zero cache break.'),
          advice: L('经常跑编译/测试命令时非常实用，建议开启。仅对本机网关转发的模型生效。', 'Very useful for build/test runs. Gateway-routed models only.'),
        },
        obs_mask: {
          title: L('Observation Masking（折叠旧工具输出）', 'Observation Masking'),
          tag: L('省长上下文', 'Long context'),
          tagTone: 'warn',
          summary: L('把好几轮之前已经看完的超大工具返回内容，折叠成一行摘要（保留开头和关键报错），只留最近几轮原文。', 'Replaces old oversized tool outputs with compact one-line placeholders while keeping recent turns intact.'),
          detail: L('避免几万字的旧文件内容或日志一直霸占上下文，每轮反复计费；如果模型真的需要，仍然可以重新读对应文件。', 'Prevents old large outputs from being re-billed every turn.'),
          advice: L('一定要配合「分块锚点」和「前缀缓存盈亏保护」一起用，否则可能反而多花钱。仅对本机网关生效。', 'Always pair with Block Anchoring and Cache Guard. Gateway-routed models only.'),
        },
        obs_block: {
          title: L('分块锚点（Block Anchoring）', 'Block Anchoring'),
          tag: L('推荐', 'Recommended'),
          tagTone: 'ok',
          summary: L('等旧的超大输出「攒够几条」再一次性打包折叠，而不是每轮都改历史。', 'Batches old tool outputs and folds them together once a block fills up.'),
          detail: L('相比滑窗每轮都变动前缀，分块锚点大幅减少缓存失效次数，折叠结果也会锁定重放。', 'Far fewer cache invalidations than per-turn sliding rewrites.'),
          advice: L('使用旧输出折叠时优先选这个模式。', 'Preferred strategy for Observation Masking.'),
        },
        obs_sliding: {
          title: L('滑窗折叠（Sliding）', 'Sliding Window'),
          tag: L('易破缓存', 'Cache risk'),
          tagTone: 'warn',
          summary: L('每多聊一轮，就立刻把更早一条超长输出折叠掉。', 'Folds newly aged outputs on almost every turn.'),
          detail: L('虽然字数降得最快，但在高缓存命中的对话里容易每轮都改写历史前缀，导致缓存反复失效。', 'Shrinks text immediately but frequently breaks KV prefix cache.'),
          advice: L('除非你的上游完全不收缓存差价，否则建议改用「分块锚点」。', 'Prefer Block Anchoring unless your provider has no cache discount.'),
        },
        cache_guard: {
          title: L('前缀缓存盈亏保护', 'Prefix Cache Break-Even Guard'),
          tag: L('强烈建议常开', 'Keep ON'),
          tagTone: 'ok',
          summary: L('改写旧历史之前先帮你算笔账：如果省的字数抵不上「缓存作废」多花的钱，就自动拦下来不改。', 'Calculates whether folding old history saves more than invalidating cached tokens; blocks unprofitable rewrites.'),
          detail: L('很多 API 命中缓存只要 1/10 价格；为了省 30% 字数强行打破缓存，本轮可能反而贵好几倍。这个保护就是防「越省越贵」。', 'Prevents the classic trap where shrinking prompt size makes the turn 4x–6x more expensive.'),
          advice: L('强烈建议始终保持开启，不要随便关掉。', 'Strongly recommended to keep enabled at all times.'),
        },
        llmlingua: {
          title: L('LLMLingua 式零 LLM 提取压缩', 'Extractive Compression'),
          tag: L('可能漏细节', 'May omit lines'),
          tagTone: 'warn',
          summary: L('不额外花钱调用大模型，直接用本地算法挑出长文本里最关键的段落，删掉重复和废话。', 'Uses local keyword/density scoring (no extra LLM call) to keep key paragraphs and drop boilerplate.'),
          detail: L('对长文章、网页说明文档效果很好；但用于代码或细节调试日志时，可能会删掉没有报错词却很重要的上下文行。', 'Great for docs/articles, but may drop subtle context lines in code or debug logs.'),
          advice: L('只看文档/长报告时可开；改代码排查 Bug 时建议关闭。仅对本机网关生效。', 'Use for long prose/docs; keep off for delicate code debugging. Gateway-routed models only.'),
        },
        mcp_tools: {
          title: L('MCP 工具表精简 & 宿主工具', 'MCP Tool Pruning & Tools'),
          tag: L('大户省流', 'High impact'),
          tagTone: 'accent',
          summary: L('你装的插件和外部工具（MCP）每次对话都要附带一份「说明书」（Schema），工具越多越费 Token。', 'Every installed tool/MCP sends its JSON schema definition on every turn; 170 tools can cost ~48K tokens/turn.'),
          detail: L('「Schema」就是告诉模型这个工具叫什么、有什么参数、怎么填的 JSON 说明书。工具定义排在请求最前面，一旦变动就会让后面缓存全部失效。', 'Schemas sit at the very front of the request, so changing them mid-session resets the entire cache.'),
          advice: L('工具超过 30 个时非常值得精简或休眠，记得在「开新会话前」调整好。', 'Worth tuning when you have many tools; adjust before starting a new session.'),
        },
        tool_safe_strip: {
          title: L('压缩顶层描述', 'Trim Top Description'),
          tag: L('温和瘦身', 'Mild'),
          tagTone: 'ok',
          summary: L('只把每个工具最外层超过 180 字的长篇介绍截短成第一句话，参数完全不动。', 'Shortens only long top-level tool descriptions (>180 chars) without touching parameter schemas.'),
          detail: L('改动最小、最稳妥，但通常只能省掉一部分说明文字，参数内部的冗长注释还在。', 'Safest light option, though nested parameter descriptions remain untouched.'),
          advice: L('担心影响模型调用准确率时，可以先从这个温和选项开始试。仅对本机网关生效。', 'Good conservative starting option. Gateway-routed models only.'),
        },
        tool_deep_strip: {
          title: L('深度无损瘦身', 'Deep Schema Slimming'),
          tag: L('省 30%–55%', '-30% to -55%'),
          tagTone: 'accent',
          summary: L('保留所有参数名、类型、必填项和枚举值，删掉示例、标题、内部注释等模型用不着的啰嗦字段。', 'Removes title/examples/$comment and trims verbose nested descriptions while keeping types, required, and enums.'),
          detail: L('170 个工具通常可立减 30%～55% 的工具定义体积（比如 ~48K → ~22–33K），正常传参基本不受影响。', 'Typically cuts 170-tool schema overhead by 30%–55% with intact parameter structure.'),
          advice: L('性价比很高，建议「开新会话前」开启并固定。仅对本机网关生效。', 'High value; enable before a new session. Gateway-routed models only.'),
        },
        tool_filter_prefix: {
          title: L('按前缀过滤 MCP', 'Filter by Prefix'),
          tag: L('彻底隐藏', 'Exclude'),
          tagTone: 'warn',
          summary: L('把某组当前根本用不到的外部工具直接移出发送列表（例如暂时不用的 mcp__figma__）。', 'Completely strips matching tool prefixes from outbound requests.'),
          detail: L('被过滤掉的工具模型完全看不到也无法调用，省 Token 最彻底。', 'Filtered tools consume 0 tokens and cannot be called by the model.'),
          advice: L('适合长期挂着很多不用 MCP 插件的情况，注意别误删当前任务要用的前缀。', 'Great for disabling unused MCP packs; avoid filtering tools you need.'),
        },
        tool_lazy_proxy: {
          title: L('按需休眠代理（Deferred Tools）', 'Lazy Tool Proxy'),
          tag: L('省 85%+', '-85%+'),
          tagTone: 'ok',
          summary: L('平时只给模型保留常用核心工具；其余上百个工具先「休眠」成一份极简名字清单，模型真的要用时再按需查说明书并调用。', 'Keeps core tools active and hibernates the rest into a tiny name catalog, loaded on demand via search + proxy call.'),
          detail: L('网关会自动把模型的代理调用（dmp_tool_search / dmp_tool_call）透明还原成原生工具调用，软件照常执行和弹窗审批；170 个工具冷启动可从 ~48K 压到 ~4–6K，且前缀全程稳定。', 'Transparently unwraps proxy calls back to native tool_calls inside the local gateway; keeps prefix stable.'),
          advice: L('工具非常多（比如 50～200 个）时最推荐！同样建议新开会话前开启，且仅对本机网关转发的模型生效。', 'Best option for large tool catalogs; enable before a new session. Gateway-routed models only.'),
        },
        repo_map: {
          title: L('dmp_repo_map（代码结构地图）', 'Repo Map Tool'),
          tag: L('省读文件', 'Code nav'),
          tagTone: 'accent',
          summary: L('帮模型先生成一张「哪个文件里有哪些函数和类」的目录地图，不用为了找代码把几十个文件全读一遍。', 'Generates a compact symbol outline (files, functions, classes) so the model reads fewer full files.'),
          detail: L('作为宿主级只读工具挂载，所有渠道模型都能用；会额外占一点点固定工具说明空间。', 'Host-level read-only tool available to all channels with a tiny fixed schema cost.'),
          advice: L('项目文件比较多时建议开启；小项目可以关掉省一点固定开销。', 'Great for medium/large repos; optional for tiny projects.'),
        },
        fact_memo: {
          title: L('dmp_fact_memo（事实型外部记忆）', 'Fact Memo Tool'),
          tag: L('跨轮记忆', 'Memory'),
          tagTone: 'accent',
          summary: L('提供一个本地小本本，让模型把确认过的重要结论记下来；以后不用背着几万字聊天记录，也能随时查回来。', 'Local key-value memo tool so verified facts survive across turns or fresh sessions without huge history.'),
          detail: L('数据保存在本机 JSON 文件里，支持写入、搜索和删除，所有渠道模型通用。', 'Stored locally in JSON; works across all channels.'),
          advice: L('适合长期项目或经常需要开新会话接力干活的场景。', 'Useful for long-running projects across multiple sessions.'),
        },
        memory_audit: {
          title: L('MEMORY.md / 全局规则体积审计', 'Context & Rules Audit'),
          tag: L('只读检查', 'Read-only'),
          tagTone: '',
          summary: L('帮你扫描每次发消息都会自动带上的规则和记忆文件，看看是不是写得太长在偷偷烧 Token。', 'Scans always-injected rule and memory files to spot bloated context.'),
          detail: L('只读取统计行数、字节和估算 Token，绝对不会自动修改或删除你的文件。', 'Strictly read-only; never edits or deletes your files.'),
          advice: L('建议这些自动注入的文件尽量精简到 50～100 行以内。', 'Try to keep always-injected rule files concise (50–100 lines).'),
        },
        occupancy_profile: {
          title: L('历史占用率分析（零原文）', 'Occupancy Profiler (Zero-Content)'),
          tag: L('隐私安全', 'Privacy-safe'),
          tagTone: 'ok',
          summary: L('只统计「工具说明书 / 日志 / 历史对话 / 系统规则 / 图片」各自占了多少百分比，绝不读取或保存任何聊天文字。', 'Counts only numeric token shares by category and tool group—never stores message text or tool arguments.'),
          detail: L('数据存在本机 token-saver-stats.json 里，用来找出「长期占空间却几乎没用过」的 MCP 分组，并按真实痛点给你排序优化建议。', 'Persisted locally as numbers only to spot unused MCP packs and rank optimization tips.'),
          advice: L('聊几十轮后回来看一眼占比条，优先处理排第一的大户，省得最明显。', 'Check after a few dozen turns and optimize the largest category first.'),
        },
      }
      return cachedGlossary
    }

    function openSafeUrl (url) {
      const u = new URL(url)
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(L('不支持的链接协议。', 'Unsupported URL scheme.'))
      if (u.username || u.password) throw new Error(L('链接不能包含用户名或密码。', 'URL must not include credentials.'))
      window.open(u.href, '_blank', 'noopener,noreferrer')
    }

    /* ───────── 统一启用/停用（处理 riskNotice 与 needsKey） ───────── */
    async function toggleSourceWithNotice (id, enable) {
      let res = await api('POST', '/sources/' + encodeURIComponent(id) + '/' + (enable ? 'enable' : 'disable'), {})
      if (enable && res && res.riskNotice) {
        if (!window.confirm(res.riskNotice)) return { cancelled: true, message: '' }
        res = await api('POST', '/sources/' + encodeURIComponent(id) + '/enable', { acceptRisk: true })
      }
      return res || {}
    }

    /* ───────── 提供商列表 ───────── */
    const TESTING_PROVIDERS = new Set([
      'codearts', 'workbuddy', 'officeace', 'lobsterai', 'qwenwork',
      'qoder', 'meoo', 'trae', 'doubao', 'xiaohuanxiong',
    ])
    const isExperimentalProvider = (r) => Boolean(r && (r.stage === 'experimental' || TESTING_PROVIDERS.has(r.id)))
    const isHiddenProvider = (r) => Boolean(r && (isExperimentalProvider(r) || (r.region === 'cn' && r.kind && r.kind !== 'apikey')))
    const COLLAPSE_UNCONFIGURED_LIMIT = 8
    const providersCache = { ov: null, chan: {} }

    function ProvidersTab ({ onOpen, reloadKey }) {
      const [ov, setOv] = useState(() => providersCache.ov)
      const [chan, setChan] = useState(() => providersCache.chan)
      const [err, setErr] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState({})
      const [quickTest, setQuickTest] = useState({})
      const [q, setQ] = useState('')
      const [debouncedQ, setDebouncedQ] = useState('')
      const [filter, setFilter] = useState('all')
      const [expandCn, setExpandCn] = useState(false)
      const [expandGl, setExpandGl] = useState(false)
      const [syncBusy, setSyncBusy] = useState(false)
      const [showHidden, setShowHidden] = useState(() => {
        try { return window.localStorage?.getItem('dmp:showHiddenTesting') !== '0' } catch { return true }
      })
      const toggleShowHidden = () => {
        setShowHidden((prev) => {
          const next = !prev
          try { window.localStorage?.setItem('dmp:showHiddenTesting', next ? '1' : '0') } catch { /* ignore */ }
          return next
        })
      }
      useEffect(() => {
        const timer = setTimeout(() => setDebouncedQ(q), 120)
        return () => clearTimeout(timer)
      }, [q])
      const sourceModelsRef = useRef({})
      const [sourceModelsVer, setSourceModelsVer] = useState(0)

      const load = useCallback(async (force = false) => {
        try {
          setErr('')
          const nextOv = await api('GET', '/overview')
          providersCache.ov = nextOv
          setOv(nextOv)
        } catch (e) { setErr(e.message) }
        try {
          const batch = await api('POST', '/channels/load-batch', { ids: CHANNELS.map((c) => c.id), force: force === true })
          if (batch && batch.results && typeof batch.results === 'object') {
            providersCache.chan = { ...providersCache.chan, ...batch.results }
            setChan((prev) => ({ ...prev, ...batch.results }))
            return
          }
        } catch { /* 旧后端未提供 load-batch 时回退逐条读取 */ }
        await Promise.all(CHANNELS.map(async (c) => {
          let res
          try { res = await api('POST', '/channel/load', { id: c.id }) }
          catch (e) { res = { __error: e.message } }
          providersCache.chan = { ...providersCache.chan, [c.id]: res }
          setChan((prev) => ({ ...prev, [c.id]: res }))
        }))
      }, [])

      useEffect(() => { void load(false) }, [load, reloadKey])

      // 输入搜索词时，懒加载非渠道来源的模型池（仅拉一次并缓存）
      useEffect(() => {
        const term = debouncedQ.trim()
        if (!term || !ov || !Array.isArray(ov.rows)) return
        let gone = false
        const need = ov.rows.filter((r) => !CHANNEL_MAP[r.id] && !sourceModelsRef.current[r.id] && (r.models > 0 || r.loggedIn))
        if (!need.length) return
        Promise.all(need.slice(0, 30).map(async (r) => {
          try {
            const res = await api('GET', '/sources/' + encodeURIComponent(r.id) + '/models')
            sourceModelsRef.current[r.id] = modelsFromSource(res)
          } catch {
            sourceModelsRef.current[r.id] = []
          }
        })).then(() => { if (!gone) setSourceModelsVer((v) => v + 1) })
        return () => { gone = true }
      }, [debouncedQ, ov])

      const rows = useMemo(() => {
        if (!ov || !Array.isArray(ov.rows)) return []
        const list = ov.rows.map((r) => ({ ...r }))
        const have = new Set(list.map((r) => r.id))
        for (const c of CHANNELS) {
          if (have.has(c.id)) continue
          list.push({
            id: c.id, label: c.label, kind: 'channel', region: 'cn', stage: 'experimental',
            network: 'cn_direct', authKind: 'gateway', highlight: '', tags: {},
            accounts: 0, models: 0, selectedModels: 0, credits: null, available: null,
            enabled: true, loggedIn: null, hasClient: !!c.client,
            hasCheckin: ['trae', 'workbuddy', 'codearts', 'qoder', 'officeace', 'lobsterai'].includes(c.id),
            canWebLogin: true, pricing: null,
          })
        }
        for (const r of list) {
          const st = chan[r.id]
          if (st !== undefined) {
            if (st && st.__error) { r.__error = st.__error }
            else {
              const ms = modelsFromChannel(st)
              if (ms.length) r.models = Math.max(r.models || 0, ms.length)
              const facts = channelAccountFacts(st, ms)
              if (facts.accounts) r.accounts = Math.max(r.accounts || 0, facts.accounts)
              if (typeof facts.loggedIn === 'boolean') r.loggedIn = facts.loggedIn
              if (facts.loggedIn === true && r.enabled !== false && r.available === false) r.available = null
              if (facts.credits) r.credits = { ...(r.credits || {}), ...facts.credits }
            }
          } else if (CHANNEL_MAP[r.id]) {
            r.__loading = true
          }
          r._searchText = [
            r.label, r.id, r.highlight, r.pricing?.text,
            r.tags?.method, r.tags?.cost, r.authKind, r.network,
          ].filter(Boolean).join(' ').toLowerCase()
        }
        return list
      }, [ov, chan])

      const toggle = async (r, on) => {
        setBusy((b) => ({ ...b, [r.id]: true }))
        setNotice(''); setErr('')
        try {
          const res = await toggleSourceWithNotice(r.id, on)
          if (res.cancelled) return
          if (res.message) setNotice(res.message)
          if (res.needsKey) setNotice((res.message || L('请先填写 API Key', 'Add an API key first')) + ' → ' + L('点击「管理」前往登录页', 'Click Manage to sign in'))
          if (res.login?.url) onOpen(r.id)
          await load()
        } catch (e) { setErr(e.message) }
        finally { setBusy((b) => ({ ...b, [r.id]: false })) }
      }

      const runQuickTest = async (e, r) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
        setQuickTest((m) => ({ ...m, [r.id]: { state: 'testing' } }))
        try {
          if (CHANNEL_MAP[r.id] || ['comate', 'github-copilot', 'kiro'].includes(r.id)) {
            const res = await api('POST', '/providers/selftest', { id: r.id })
            if (res?.ok) setQuickTest((m) => ({ ...m, [r.id]: { state: 'ok', text: (res.ms ? res.ms + 'ms' : 'OK') } }))
            else setQuickTest((m) => ({ ...m, [r.id]: { state: 'fail', text: String(res?.message || L('失败', 'Fail')).slice(0, 18) } }))
            return
          }
          const pick = (Array.isArray(r.selectedIds) && r.selectedIds[0]) || ''
          let modelId = pick
          if (!modelId) {
            const ms = await api('GET', '/sources/' + encodeURIComponent(r.id) + '/models').catch(() => null)
            modelId = (modelsFromSource(ms)[0]?.id) || ''
          }
          if (!modelId) {
            setQuickTest((m) => ({ ...m, [r.id]: { state: 'fail', text: L('无可用模型', 'No model') } }))
            return
          }
          const res = await api('POST', '/models/test', { model: modelId, sourceId: r.id })
          if (res?.ok) setQuickTest((m) => ({ ...m, [r.id]: { state: 'ok', text: (res.ms ? res.ms + 'ms' : 'OK') } }))
          else setQuickTest((m) => ({ ...m, [r.id]: { state: 'fail', text: String(res?.message || L('失败', 'Fail')).slice(0, 18) } }))
        } catch (err2) {
          setQuickTest((m) => ({ ...m, [r.id]: { state: 'fail', text: String(err2?.message || L('失败', 'Fail')).slice(0, 18) } }))
        }
      }

      const configured = (r) => !!(r.loggedIn === true || (r.accounts || 0) > 0)
      const byRank = (a, b) => Number(configured(b)) - Number(configured(a)) || (b.requests30d || 0) - (a.requests30d || 0) || String(a.label || a.id).localeCompare(String(b.label || b.id), 'zh')
      const hiddenCount = rows.filter(isHiddenProvider).length
      const visibleRows = (showHidden || filter === 'experimental') ? rows : rows.filter((r) => !isHiddenProvider(r))
      const term = debouncedQ.trim().toLowerCase()
      const modelHits = useMemo(() => {
        if (!term) return []
        const out = []
        for (const r of visibleRows) {
          const ms = CHANNEL_MAP[r.id] ? modelsFromChannel(chan[r.id]) : (sourceModelsRef.current[r.id] || [])
          const hits = ms.filter((m) => String(m.name || '').toLowerCase().includes(term) || String(m.id || '').toLowerCase().includes(term))
          if (hits.length) out.push({ row: r, models: hits })
        }
        return out
      }, [term, visibleRows, chan, sourceModelsVer])

      const matchesFilter = (r) => {
        if (filter === 'connected') return configured(r)
        if (filter === 'free') return r.pricing?.tier === 'free' || r.allowEmptyKey === true
        if (filter === 'cn_direct') return r.network === 'cn_direct'
        if (filter === 'official_api') return r.authKind === 'official_api'
        if (filter === 'experimental') return isExperimentalProvider(r)
        return true
      }

      const filteredRows = visibleRows.filter(matchesFilter)
      const shown = term
        ? filteredRows.filter((r) => (r._searchText && r._searchText.includes(term)) || modelHits.some((x) => x.row.id === r.id))
        : filteredRows
      const cnAll = shown.filter((r) => r.region === 'cn').sort(byRank)
      const glAll = shown.filter((r) => r.region !== 'cn').sort(byRank)
      const shouldCollapse = !term && filter === 'all'
      const splitSection = (arr, expanded) => {
        if (!shouldCollapse || expanded) return { items: arr, hidden: 0 }
        const cfgItems = arr.filter(configured)
        const uncfgItems = arr.filter((r) => !configured(r))
        const keepUncfg = uncfgItems.slice(0, COLLAPSE_UNCONFIGURED_LIMIT)
        return { items: cfgItems.concat(keepUncfg), hidden: Math.max(0, uncfgItems.length - keepUncfg.length) }
      }
      const cnPart = splitSection(cnAll, expandCn)
      const glPart = splitSection(glAll, expandGl)

      const authBadgeOf = (r) => {
        if (r.authKind === 'official_api') return { text: L('官方 API', 'Official'), tone: 'ok' }
        if (r.authKind === 'oauth') return { text: 'OAuth', tone: 'accent' }
        if (r.authKind === 'unofficial') return { text: L('高风控', 'High risk'), tone: 'warn' }
        if (r.authKind === 'gateway') return { text: L('兼容网关', 'Gateway'), tone: '' }
        return null
      }
      const netBadgeOf = (r) => {
        if (r.network === 'cn_direct') return L('国内直连', 'CN Direct')
        if (r.network === 'proxy') return L('需代理', 'Proxy')
        if (r.network === 'local') return L('本机', 'Local')
        return ''
      }
      const healthBadgeOf = (r) => {
        const hInfo = r.health
        if (!hInfo) return null
        if (hInfo.cooldownSec > 0 && hInfo.status === 'rate_limited') return { text: L(`限流冷却 ${hInfo.cooldownSec}s`, `Cooldown ${hInfo.cooldownSec}s`), tone: 'warn' }
        if (hInfo.status === 'auth_error') return { text: L('需重登', 'Re-auth'), tone: 'bad' }
        if (hInfo.status === 'quota_error') return { text: L('额度不足', 'No quota'), tone: 'bad' }
        if (hInfo.cooldownSec > 0) return { text: L(`冷却 ${hInfo.cooldownSec}s`, `Retry ${hInfo.cooldownSec}s`), tone: 'warn' }
        return null
      }
      const creditExpiryBadge = (c) => {
        if (!c) return null
        if (c.hoursLeft != null && c.hoursLeft <= 24) return { text: L('≤24h到期', '≤24h exp'), tone: 'bad' }
        if ((c.expiring != null && c.expiring > 0) || (c.hoursLeft != null && c.hoursLeft <= 168)) return { text: L('临期作废', 'Expiring'), tone: 'warn' }
        return null
      }

      const rowEl = (r) => {
        const ab = authBadgeOf(r)
        const netText = netBadgeOf(r)
        const hb = healthBadgeOf(r)
        const expBadge = creditExpiryBadge(r.credits)
        const qt = quickTest[r.id]
        const fetchedTip = r.credits?.fetchedAt
          ? L('抓取时间：' + fmtTime(r.credits.fetchedAt), 'Fetched: ' + fmtTime(r.credits.fetchedAt))
          : ''
        return h('div', { key: r.id, className: 'dmp-row' },
          h(Avatar, { name: r.label || r.id, id: r.id }),
          h('div', { className: 'dmp-main', onClick: () => onOpen(r.id) },
            h('div', { className: 'dmp-name' },
              r.label || r.id,
              r.hasClient ? h(Tag, { text: L('本机客户端', 'Client') }) : null,
              isExperimentalProvider(r) ? h('span', { style: { fontWeight: 400, fontSize: 12, color: 'var(--dmp-warn)' } }, L('（测试中）', ' (Beta)')) : null),
            h('div', { className: 'dmp-tags' },
              r.highlight ? h(Tag, { text: r.highlight, tone: 'accent' }) : null,
              h(Tag, { text: r.allowEmptyKey ? L('免 Key 直连', 'No key') : ((r.tags && r.tags.method) || L('直连 API Key', 'API key')) }),
              ab ? h(Tag, { text: ab.text, tone: ab.tone }) : null,
              netText ? h(Tag, { text: netText }) : null,
              h(Tag, {
                text: r.loggedIn === true ? L('已登录', 'Signed in') : r.loggedIn === false ? L('未登录', 'Not signed in') : (r.accounts > 0 ? L('已配置', 'Configured') : L('未配置', 'Not set')),
                tone: r.loggedIn === true || r.accounts > 0 ? 'ok' : 'warn',
              }),
              h(Tag, { text: r.tags?.cost || L('免费/付费未知', 'Pricing unknown'), tone: r.pricing?.tier === 'free' ? 'ok' : '' }),
              hb ? h(Tag, { text: hb.text, tone: hb.tone }) : null,
              expBadge ? h(Tag, { text: expBadge.text, tone: expBadge.tone }) : null),
            h('div', { className: 'dmp-meta' },
              h('span', null, L('账号 ', 'Accounts ') + (r.__loading && !r.accounts ? '…' : fmt(r.accounts))),
              h('span', null, L('模型 ', 'Models ') + (r.__loading && !r.models ? '…' : fmt(r.models))),
              h('span', { title: fetchedTip || undefined }, L('积分 ', 'Credits ') + (r.credits && r.credits.amount !== undefined ? fmt(r.credits.amount) : '—')),
              h('span', null, r.__error ? L('读取失败', 'Read failed') : r.enabled === false ? L('已停用', 'Disabled') : r.available === true ? L('可用', 'Available') : r.available === false ? L('当前不可用', 'Unavailable') : (r.loggedIn ? L('已接入', 'Ready') : L('待登录', 'Sign-in needed'))),
              qt ? h('span', { style: { color: qt.state === 'ok' ? 'var(--dmp-ok, #16a34a)' : qt.state === 'fail' ? 'var(--dmp-bad, #dc2626)' : 'inherit' } },
                qt.state === 'testing' ? L('测速中…', 'Testing…') : (qt.state === 'ok' ? '✓ ' + qt.text : '✗ ' + qt.text)) : null)),
          configured(r) && r.enabled !== false
            ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: qt?.state === 'testing', onClick: (e) => void runQuickTest(e, r) }, L('测一下', 'Test'))
            : (r.subscribeUrl ? h('button', { type: 'button', className: 'dmp-btn sm', title: r.subscribeUrl, onClick: (e) => { e.stopPropagation(); try { openSafeUrl(r.subscribeUrl) } catch { /* ignore */ } } }, L('官网 / Key', 'Get Key')) : null),
          h('button', { className: 'dmp-btn', onClick: () => onOpen(r.id) }, L('管理', 'Manage')),
          h(Switch, { on: r.enabled !== false, disabled: !!busy[r.id], onClick: () => void toggle(r, r.enabled === false) }))
      }

      const toggleAutoSync = async () => {
        const next = !(ov && ov.autoSyncDsh)
        setSyncBusy(true); setErr(''); setNotice('')
        try {
          const r = await api('POST', '/dsh/auto-sync', { on: next })
          const updatedOv = { ...(ov || {}), autoSyncDsh: next }
          providersCache.ov = updatedOv
          setOv(updatedOv)
          if (next) {
            const added = r?.sync?.added || 0
            setNotice(L(
              added ? `已开启自动写回并同步 ${added} 个服务商到 DSH（重启 DSH 后生效）。` : '已开启自动写回 DSH 服务商（后续变更将自动同步；当前无新增项）。',
              added ? `Auto-sync ON: synced ${added} provider(s) to DSH.` : 'Auto-sync ON.',
            ))
          } else {
            const rm = r?.unsync?.removed || 0
            setNotice(L(
              rm ? `已关闭自动写回并自动删除本插件写入的 ${rm} 个服务商（已备份原文件，重启 DSH 后生效）。` : '已关闭自动写回（当前 DSH 中无本插件写入的 dsh-model-* 服务商）。',
              rm ? `Auto-sync OFF: removed ${rm} provider(s).` : 'Auto-sync OFF.',
            ))
          }
        } catch (e) { setErr(e.message) }
        finally { setSyncBusy(false) }
      }
      if (err && !ov) return h('div', { className: 'dmp-empty' }, err)
      if (!ov) return h('div', { className: 'dmp-empty' }, L('正在读取提供商…', 'Loading…'))
      return h('div', null,
        err ? h('div', { className: 'dmp-alert err' }, err) : null,
        notice ? h('div', { className: 'dmp-alert warn' }, notice) : null,
        h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 8 } },
          h('span', { className: 'dmp-sub' },
            L('共 ', 'Total ') + visibleRows.length + L(' 个提供商', ' providers') +
            (!showHidden && hiddenCount > 0 ? L('（已隐藏 ' + hiddenCount + ' 个）', ' (' + hiddenCount + ' hidden)') : '')),
          h('span', {
            className: 'dmp-inline',
            style: { gap: 6, marginLeft: 8 },
            title: L('开启后自动把本插件已配置服务商写回 DSH；关闭时自动删除本插件写入的 dsh-model-* 条目（不影响其他插件和手动添加的服务商）', 'When ON, auto-syncs dsh-model-* providers to DSH; when OFF, removes them.'),
          },
          h(Switch, { on: !!ov.autoSyncDsh, disabled: syncBusy, onClick: () => void toggleAutoSync() }),
          h('span', { className: 'dmp-sub' }, L('自动写回 DSH 服务商', 'Auto-sync to DSH'))),
          h('span', { className: 'dmp-grow' }),
          h('input', {
            className: 'dmp-input',
            style: { maxWidth: 250 },
            placeholder: L('搜索提供商或模型…', 'Search provider or model…'),
            value: q,
            onChange: (e) => setQ(e.target.value),
          }),
          h('button', { className: 'dmp-btn', onClick: () => void load(true) }, L('刷新', 'Refresh'))),
        h('div', { className: 'dmp-inline', style: { marginBottom: 10, gap: 6, flexWrap: 'wrap' } },
          [
            ['all', L('全部', 'All')],
            ['connected', L('已接入', 'Connected')],
            ['free', L('免费 · 免 Key', 'Free / No-Key')],
            ['cn_direct', L('国内直连', 'CN Direct')],
            ['official_api', L('官方 API', 'Official API')],
            ['experimental', L('实验性', 'Beta')],
          ].map(([k, lb]) => h('button', {
            key: k,
            type: 'button',
            className: 'dmp-btn sm' + (filter === k ? ' primary' : ''),
            onClick: () => setFilter(k),
          }, lb))),
        term && modelHits.length ? h('div', { className: 'dmp-group', style: { marginBottom: 10 } },
          h('div', { className: 'dmp-group-title' }, L('模型匹配', 'Matching models') + ' · ' + modelHits.reduce((a, x) => a + x.models.length, 0)),
          modelHits.map((x) => h('div', { key: x.row.id, className: 'dmp-row', style: { alignItems: 'flex-start' } },
            h('div', { className: 'dmp-main', onClick: () => onOpen(x.row.id) },
              h('div', { className: 'dmp-name' },
                x.row.label || x.row.id,
                isExperimentalProvider(x.row) ? h('span', { style: { fontWeight: 400, fontSize: 12, color: 'var(--dmp-warn)' } }, L('（测试中）', ' (Beta)')) : null),
              h('div', { className: 'dmp-tags' }, x.models.slice(0, 12).map((m) => h(Tag, { key: m.region + ':' + m.id, text: m.name }))),
              x.models.length > 12 ? h('div', { className: 'dmp-sub', style: { marginTop: 4 } }, L('还有 ', 'and ') + (x.models.length - 12) + L(' 个…', ' more…')) : null),
            h('button', { className: 'dmp-btn', onClick: () => onOpen(x.row.id) }, L('管理', 'Manage'))))) : null,
        h('div', { className: 'dmp-group' },
          h('div', { className: 'dmp-group-title', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
            h('span', null, L('国内供应商', 'China') + ' · ' + cnAll.length),
            hiddenCount > 0 ? h('span', {
              className: 'dmp-inline',
              style: { gap: 6, fontWeight: 400, cursor: 'pointer' },
              title: L('打开显示测试中及国内非 API 接入供应商，关闭隐藏', 'Turn on to show beta and China non-API providers, off to hide'),
              onClick: toggleShowHidden,
            },
            h('span', { className: 'dmp-sub' }, L('已隐藏', 'Hidden') + '（' + hiddenCount + '）'),
            h(Switch, {
              on: showHidden,
              onClick: (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); toggleShowHidden() },
            })) : null),
          cnPart.items.length ? cnPart.items.map(rowEl) : h('div', { className: 'dmp-note' }, L('没有匹配的国内供应商', 'No matching China providers')),
          cnPart.hidden > 0 ? h('div', { style: { padding: '8px 12px', textAlign: 'center' } },
            h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setExpandCn(true) }, L(`展开更多未接入服务商（还有 ${cnPart.hidden} 个）`, `Show ${cnPart.hidden} more providers`))) : (shouldCollapse && expandCn && cnAll.filter((r) => !configured(r)).length > COLLAPSE_UNCONFIGURED_LIMIT ? h('div', { style: { padding: '8px 12px', textAlign: 'center' } },
            h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setExpandCn(false) }, L('收起未接入列表', 'Collapse list'))) : null)),
        h('div', { className: 'dmp-group' },
          h('div', { className: 'dmp-group-title' }, L('国外供应商', 'Global') + ' · ' + glAll.length),
          glPart.items.length ? glPart.items.map(rowEl) : h('div', { className: 'dmp-note' }, L('没有匹配的国外供应商', 'No matching Global providers')),
          glPart.hidden > 0 ? h('div', { style: { padding: '8px 12px', textAlign: 'center' } },
            h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setExpandGl(true) }, L(`展开更多未接入服务商（还有 ${glPart.hidden} 个）`, `Show ${glPart.hidden} more providers`))) : (shouldCollapse && expandGl && glAll.filter((r) => !configured(r)).length > COLLAPSE_UNCONFIGURED_LIMIT ? h('div', { style: { padding: '8px 12px', textAlign: 'center' } },
            h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setExpandGl(false) }, L('收起未接入列表', 'Collapse list'))) : null)))
    }

    /* ───────── 模型表（统一 Trae 排版 + 实时连通性检测） ───────── */
    const NO_CATALOG_GUIDANCE = {
      doubao: {
        text: () => L('上方「豆包工作（官方 OpenAPI）」面板可授权并使用豆包工作对话模型（默认助手 doubao/account-agent）；网页 Cookie 仅用于签到，不提供模型直连。如需按量 API Key 直连豆包大模型，可使用内置「火山方舟」。', 'Use the Doubao Work (Official OpenAPI) panel above for Doubao Work chat models (default doubao/account-agent). Web cookies are only for check-in.'),
      },
      xiaohuanxiong: {
        text: () => L('支持直读本机桌面端 ~/.box-agent/config/auth.json 或通过下方「网页授权登录（免 DevTools）」接入多个账号；已挂载标准 OpenAI 对话转发、模型目录、积分查询与 429 限流多账号自动切换。注意：官方生产场景建议使用内置「商汤日日新 SenseNova」。', 'Reads local desktop auth.json or loopback web login for multi-account OpenAI chat forwarding with 429 failover. For production, use official SenseNova API.'),
        targetId: 'sensenova',
        targetLabel: () => L('前往「商汤日日新 SenseNova」 →', 'Open SenseNova →'),
      },
      meoo: {
        text: () => L('本插件已内置秒悟 Meoo 项目密钥对话：meoo 项目（meoo cloud pull-env 生成的 .env）里的 meoo_project_service_v1.* 密钥可直连 https://api.meoo.host/meoo-ai/compatible-mode/v1/chat/completions（OpenAI 兼容，生产网关；pre-api.meoo.host 为预发环境不可用），模型以 GET /models 动态返回为准（2026-12 实测：qwen3.8-flash / qwen4-max / qwen3.8-max / deepseek-v4.1-flash-1017 / deepseek-v4-pro-0813，默认 qwen3.8-flash）。若对话返回 403「项目不存在或未处于可用状态」，请到秒悟网页端解冻项目。meoo_ak_ 密钥仍仅限开放平台 OpenAPI（建站/应用生成），不支持标准对话。', 'Meoo project keys (meoo_project_service_v1.* from a project .env) connect to the OpenAI-compatible production gateway https://api.meoo.host/meoo-ai/compatible-mode/v1; available models come from GET /models dynamically. If chat returns 403 "project unavailable", unfreeze the project on the Meoo web console. meoo_ak_ keys remain OpenAPI-only.'),
        targetId: 'meoo',
        targetLabel: () => L('前往「秒悟 Meoo」控制台解冻项目 →', 'Open Meoo console →'),
      },
      'github-copilot': {
        text: () => L('推荐使用「账号 / 登录」页的官方设备码 OAuth 登录（免找 hosts.json），也支持自动复用本机 ~/.config/github-copilot/hosts.json 或 GITHUB_COPILOT_TOKEN；短期推理 JWT 自动交换与刷新。', 'Use the official Device Code OAuth login on the Account tab, or reuse local hosts.json / GITHUB_COPILOT_TOKEN. Short-lived JWTs refresh automatically.'),
      },
      kiro: {
        text: () => L('自动读取本机 ~/.aws/sso/cache 登录缓存或 kiro-auth.json。因原生 AWS Q EventStream 协议尚未内置直连，对话需在接口地址填入您的 OpenAI 兼容网关（如自建 kiro2api）。', 'Reads local ~/.aws/sso/cache or kiro-auth.json. Pair with your own OpenAI-compatible gateway URL (e.g. kiro2api) for chat forwarding.'),
      },
      comate: {
        text: () => L('实验性通道（高风控）：仅读取用户显式填入的 License JWT（comate-auth.json / COMATE_LICENSE），不内置任何第三方密钥。非官方调用可能触犯服务条款，请谨慎使用。', 'Experimental (high risk): only uses user-supplied License JWT with no embedded vendor keys. Unofficial access may violate ToS.'),
      },
      'local-proxy': {
        text: () => L('手动填写您本机运行的 OpenAI 兼容代理地址（如 http://127.0.0.1:8317/v1），密钥可选留空。本插件绝不静默扫描本机端口，也不读取任何第三方代理配置文件。', 'Manually enter your local OpenAI-compatible proxy URL (e.g. http://127.0.0.1:8317/v1). Never scans ports or reads external proxy configs.'),
      },
    }

    const CTX_PRESETS = [32768, 65536, 131072, 200000, 262144, 524288, 1000000]
    function contextOptionsFor (m, savedVal) {
      const maxCtx = Number(m?.contextWindow || 0) || 0
      const vals = []
      const seen = new Set()
      for (const p of CTX_PRESETS) {
        if (maxCtx > 0 && p >= maxCtx) continue
        if (seen.has(p)) continue
        seen.add(p)
        vals.push(p)
      }
      const sv = Number(savedVal || 0) || 0
      if (sv > 0 && sv !== maxCtx && !seen.has(sv)) {
        vals.push(sv)
        vals.sort((a, b) => a - b)
      }
      return { maxCtx, vals }
    }

    function ModelTable ({ sourceId, models, selected, contextOverrides, onSelect, searchable, onOpenProvider }) {
      const [q, setQ] = useState('')
      const [region, setRegion] = useState('all')
      const [onlyPassed, setOnlyPassed] = useState(false)
      const [sel, setSel] = useState(() => new Set(selected || []))
      const [ctxMap, setCtxMap] = useState({})
      const [tests, setTests] = useState({})
      const [batchState, setBatchState] = useState({ running: false, done: 0, total: 0, ok: 0, fail: 0 })
      const MODEL_RENDER_STEP = 60
      const [renderLimit, setRenderLimit] = useState(MODEL_RENDER_STEP)
      useEffect(() => { setRenderLimit(MODEL_RENDER_STEP) }, [q, region, onlyPassed, sourceId])
      const stopBatchRef = useRef(false)
      useEffect(() => {
        const nextCtx = {}
        const ov = contextOverrides && typeof contextOverrides === 'object' ? contextOverrides : {}
        const ovLower = {}
        for (const [k, v] of Object.entries(ov)) {
          const n = Number(v)
          if (Number.isFinite(n) && n >= 1024) ovLower[String(k).toLowerCase()] = Math.floor(n)
        }
        for (const m of models) {
          const idStr = String(m.id || '')
          const bare = idStr.replace(/^[^/]+\//, '')
          const full = sourceId ? `${sourceId}/${bare}` : idStr
          const hit = ovLower[idStr.toLowerCase()] ?? ovLower[full.toLowerCase()] ?? ovLower[bare.toLowerCase()]
          if (hit) nextCtx[m.id] = hit
        }
        setCtxMap(nextCtx)
      }, [contextOverrides, models, sourceId])
      useEffect(() => {
        const exact = new Set()
        const lower = new Set()
        for (const s of (selected || [])) {
          const str = String(s || '').trim()
          if (!str) continue
          const bare = str.replace(/^[^/]+\//, '')
          exact.add(str); exact.add(bare)
          lower.add(str.toLowerCase()); lower.add(bare.toLowerCase())
        }
        setSel(new Set(models.filter((m) => {
          const idStr = String(m.id || '')
          const bare = idStr.replace(/^[^/]+\//, '')
          return exact.has(idStr) || exact.has(bare) || (sourceId && exact.has(sourceId + '/' + bare)) || lower.has(bare.toLowerCase())
        }).map((m) => m.id)))
      }, [selected, models, sourceId])
      useEffect(() => () => { stopBatchRef.current = true }, [])

      const rowKey = (m) => m.region + '::' + m.id
      const isRowPassed = (m) => {
        const tr = tests[rowKey(m)]
        return tr ? tr.state === 'ok' : m.health?.status === 'ok'
      }
      const classifyFailReason = (msg) => {
        const s = String(msg || '')
        if (!s) return ''
        if (/access_rejected|unapproved channel|渠道校验|渠道拒绝/i.test(s)) return L('上游渠道拒绝', 'Channel rejected')
        if (/Free quota exhausted|free tier only/i.test(s)) return L('免费额度已尽', 'Quota exhausted')
        if (/not activated|activate/i.test(s)) return L('模型未开通', 'Not activated')
        if (/Unsupported model|model_not_supported|does not support/i.test(s)) return L('接口不支持', 'Unsupported')
        if (/insufficient_quota|quota|balance|credit/i.test(s)) return L('额度/余额不足', 'Low quota')
        if (/\b429\b|\b4011\b|rate.?limit|too many|限流|排队/i.test(s)) return L('触发限流', 'Rate limited')
        if (/\b401\b|invalid.*key|unauthorized|鉴权失败/i.test(s)) return L('鉴权失败', 'Auth error')
        if (/\b403\b|forbidden|permission/i.test(s)) return L('无权限', 'Forbidden')
        if (/\b404\b|not found/i.test(s)) return L('未找到/不支持', 'Not found')
        if (/timeout|timed out|abort/i.test(s)) return L('超时', 'Timeout')
        return s.replace(/^直连测试失败（|）$/g, '').slice(0, 18)
      }

      const regionShown = models.filter((m) => {
        const r = normRegion(m.region)
        if (region !== 'all' && r !== region) return false
        if (!q) return true
        const ql = q.toLowerCase()
        return m.name.toLowerCase().includes(ql) || m.id.toLowerCase().includes(ql) || String(m.group || '').toLowerCase().includes(ql) || String(m.desc || '').toLowerCase().includes(ql)
      })
      const passedInView = regionShown.filter(isRowPassed)
      const shown = onlyPassed ? passedInView : regionShown
      const flip = (id) => setSel((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
      const failBreakdown = useMemo(() => {
        const counts = {}
        for (const m of regionShown) {
          const tr = tests[rowKey(m)]
          if (tr?.state !== 'fail') continue
          const r = classifyFailReason(tr.message) || L('其他失败', 'Other')
          counts[r] = (counts[r] || 0) + 1
        }
        return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 4)
      }, [tests, regionShown])

      const testOne = async (m) => {
        const k = rowKey(m)
        setTests((prev) => ({ ...prev, [k]: { state: 'testing', message: L('测试中…', 'Testing…') } }))
        try {
          const r = await api('POST', '/models/test', {
            model: m.id,
            sourceId: sourceId || '',
            region: m.region === 'global' && sourceId === 'trae' ? 'ai' : (m.region || 'cn'),
          })
          const ok = r?.ok === true
          const message = r?.message || (ok ? L('连通正常', 'OK') : L('未通过', 'Failed'))
          const next = { state: ok ? 'ok' : 'fail', ms: r?.ms ?? null, via: r?.via || '', message }
          setTests((prev) => ({ ...prev, [k]: next }))
          return { ok, message }
        } catch (e) {
          const message = e.message || String(e)
          setTests((prev) => ({ ...prev, [k]: { state: 'fail', ms: null, via: '', message } }))
          return { ok: false, message }
        }
      }

      const testBatch = async () => {
        const picked = shown.filter((m) => sel.has(m.id))
        const queue = picked.length ? picked : shown
        if (!queue.length) return
        stopBatchRef.current = false
        setBatchState({ running: true, done: 0, total: queue.length, ok: 0, fail: 0, stopReason: '' })
        let okCount = 0
        let failCount = 0
        let streakReject = 0
        let stopReason = ''
        for (let i = 0; i < queue.length; i++) {
          if (stopBatchRef.current) break
          const { ok, message } = await testOne(queue[i])
          if (ok) {
            okCount++
            streakReject = 0
          } else {
            failCount++
            if (/access_rejected|unapproved channel|渠道拒绝|未检测到.*可用凭据/i.test(String(message || ''))) {
              streakReject++
              if (streakReject >= 2 && i + 1 < queue.length) {
                stopReason = L('检测到上游渠道拒绝访问，已提前停止剩余测试', 'Upstream channel rejection detected; stopped remaining tests early')
                setBatchState({ running: false, done: i + 1, total: queue.length, ok: okCount, fail: failCount, stopReason })
                return
              }
            } else {
              streakReject = 0
            }
          }
          setBatchState({ running: !stopBatchRef.current && i + 1 < queue.length, done: i + 1, total: queue.length, ok: okCount, fail: failCount, stopReason })
        }
        setBatchState((prev) => ({ ...prev, running: false, stopReason }))
      }

      const renderCaps = (m) => {
        const tags = []
        if (m.reasoning) tags.push(h(Tag, { key: 'r', text: L('推理', 'Reasoning'), tone: 'accent' }))
        if (m.multimodal) tags.push(h(Tag, { key: 'v', text: L('多模态', 'Vision'), tone: 'ok' }))
        if (m.toolCall) tags.push(h(Tag, { key: 't', text: L('工具', 'Tools'), tone: 'accent' }))
        if (m.fastMode) tags.push(h(Tag, { key: 'fm', text: L('极速', 'Fast'), tone: 'ok' }))
        if (!tags.length && m.textCap) tags.push(h(Tag, { key: 'tx', text: L('文本', 'Text') }))
        if (m.paid === false) tags.push(h(Tag, { key: 'f', text: L('免费', 'Free'), tone: 'ok' }))
        else if (m.paid === true) tags.push(h(Tag, { key: 'p', text: L('计费', 'Paid') }))
        return tags.length ? h('div', { className: 'dmp-tags' }, tags) : null
      }

      const renderRate = (m) => {
        if (m.creditDisplay) return m.creditDisplay
        if (m.creditMultiplier) return '×' + m.creditMultiplier
        return ''
      }

      const renderConn = (m) => {
        const k = rowKey(m)
        const tr = tests[k]
        let badge
        if (tr?.state === 'testing') {
          badge = h(Tag, { text: L('测试中…', 'Testing…'), tone: 'accent' })
        } else if (tr?.state === 'ok') {
          const prefix = tr.via === 'channel-catalog' ? L('接口可用', 'Available') : L('连通', 'OK')
          badge = h('span', { title: tr.message }, h(Tag, { text: prefix + (tr.ms != null ? ' ' + tr.ms + 'ms' : ''), tone: 'ok' }))
        } else if (tr?.state === 'fail') {
          const shortReason = classifyFailReason(tr.message)
          badge = h('span', { title: tr.message, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
            h(Tag, { text: L('失败', 'Failed'), tone: 'bad' }),
            shortReason ? h('span', { className: 'dmp-row-meta', style: { fontSize: 11, maxWidth: 96, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, shortReason) : null)
        } else if (m.health?.status === 'ok') {
          badge = h('span', { title: L('上次验证：', 'Verified: ') + fmtTime(m.health.at) }, h(Tag, { text: L('已验证', 'Verified'), tone: 'ok' }))
        } else if (m.health?.status === 'broken') {
          badge = h('span', { title: m.health.message || m.health.reason || '' }, h(Tag, { text: L('异常', 'Broken'), tone: 'bad' }))
        } else {
          badge = h(Tag, { text: L('未测', 'Untested') })
        }
        return h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'nowrap' } },
          badge,
          h('button', {
            type: 'button',
            className: 'dmp-btn sm',
            disabled: tr?.state === 'testing' || batchState.running,
            onClick: () => void testOne(m),
          }, L('测一下', 'Test')))
      }

      return h('div', null,
        h('div', { className: 'dmp-inline', style: { marginBottom: 8 } },
          searchable ? h('input', { className: 'dmp-input', style: { maxWidth: 200 }, placeholder: L('搜索模型…', 'Search models'), value: q, onChange: (e) => setQ(e.target.value) }) : null,
          h('button', { className: 'dmp-btn' + (region === 'all' ? ' primary' : ''), onClick: () => setRegion('all') }, L('全部', 'All')),
          h('button', { className: 'dmp-btn' + (region === 'cn' ? ' primary' : ''), onClick: () => setRegion('cn') }, L('国内', 'China')),
          h('button', { className: 'dmp-btn' + (region === 'global' ? ' primary' : ''), onClick: () => setRegion('global') }, L('国际', 'Global')),
          h('span', { className: 'dmp-grow' }),
          h('span', { className: 'dmp-row-meta' }, L('已选 ', 'Selected ') + sel.size),
          batchState.running
            ? h('button', { className: 'dmp-btn danger', onClick: () => { stopBatchRef.current = true } }, L('停止测试', 'Stop') + ` (${batchState.done}/${batchState.total})`)
            : h('button', { className: 'dmp-btn', disabled: !shown.length, onClick: () => void testBatch() }, sel.size ? L('测试已选', 'Test selected') : L('测试全部', 'Test all')),
          h('button', {
            className: 'dmp-btn' + (onlyPassed ? ' primary' : ''),
            disabled: !passedInView.length && !onlyPassed,
            title: L('仅显示当前区域中已测试通过或已验证的模型', 'Filter to show only passed/verified models'),
            onClick: () => setOnlyPassed((v) => !v),
          }, L(`仅看通过 (${passedInView.length})`, `Passed only (${passedInView.length})`)),
          h('button', {
            className: 'dmp-btn',
            disabled: !passedInView.length,
            title: L('把当前区域勾选状态更新为：只勾选测试通过 / 已验证的模型', 'Select only passed/verified models in the current view'),
            onClick: () => setSel((prev) => {
              const next = new Set(prev)
              for (const m of regionShown) {
                if (isRowPassed(m)) next.add(m.id)
                else next.delete(m.id)
              }
              return next
            }),
          }, L(`选择已通过 (${passedInView.length})`, `Select passed (${passedInView.length})`)),
          h('button', { className: 'dmp-btn', onClick: () => setSel((prev) => new Set([...prev, ...shown.map((m) => m.id)])) }, L('全选当前', 'Select shown')),
          h('button', { className: 'dmp-btn', onClick: () => setSel((prev) => { const next = new Set(prev); for (const m of shown) next.delete(m.id); return next }) }, L('取消当前', 'Deselect shown')),
          h('button', { className: 'dmp-btn', onClick: () => setSel(new Set()) }, L('全部取消', 'Clear all')),
          h('button', {
            className: 'dmp-btn primary',
            onClick: () => {
              const overridesPayload = {}
              const metaList = []
              for (const m of models) {
                const bare = String(m.id || '').replace(/^[^/]+\//, '')
                const normKey = sourceId ? `${sourceId}/${bare}` : String(m.id || '')
                overridesPayload[normKey] = ctxMap[m.id] ? Number(ctxMap[m.id]) : null
                const hasFriendlyName = !!(m.name && String(m.name).trim() && String(m.name).trim().toLowerCase() !== bare.toLowerCase())
                if (hasFriendlyName || m.contextWindow || m.maxOutputTokens || m.creditDisplay || m.creditMultiplier || m.multimodal || m.reasoning) {
                  metaList.push({
                    id: bare,
                    ...(hasFriendlyName ? { name: String(m.name).trim() } : {}),
                    ...(m.contextWindow > 0 ? { contextWindow: Number(m.contextWindow) } : {}),
                    ...(m.maxOutputTokens > 0 ? { maxOutputTokens: Number(m.maxOutputTokens) } : {}),
                    ...(m.creditDisplay ? { creditDisplay: m.creditDisplay } : {}),
                    ...(m.creditMultiplier > 0 ? { creditMultiplier: Number(m.creditMultiplier) } : {}),
                    ...(m.multimodal ? { multimodal: true } : {}),
                    ...(m.reasoning ? { reasoning: true } : {}),
                  })
                }
              }
              onSelect(Array.from(sel), overridesPayload, metaList)
            },
          }, L('保存选择', 'Save'))),
        batchState.total > 0 ? h('div', { className: 'dmp-note', style: { marginTop: 0, marginBottom: 6 } },
          L(`连通性测试进度：${batchState.done}/${batchState.total} · 通过 ${batchState.ok} · 失败 ${batchState.fail}`,
            `Connectivity test: ${batchState.done}/${batchState.total} · OK ${batchState.ok} · Failed ${batchState.fail}`) +
          (failBreakdown.length ? '（' + failBreakdown.map(([k, n]) => `${k} ${n}`).join(' · ') + '）' : '') +
          (batchState.stopReason ? ' · ' + batchState.stopReason : '')) : null,
        h('div', {
          className: 'dmp-scroll',
          onScroll: (e) => {
            const el = e?.currentTarget
            if (el && renderLimit < shown.length && el.scrollTop + el.clientHeight >= el.scrollHeight - 120) {
              setRenderLimit((n) => Math.min(shown.length, n + MODEL_RENDER_STEP))
            }
          },
        }, h('table', { className: 'dmp-table' },
          h('thead', null, h('tr', null,
            h('th', { style: { width: 32 } }, ''),
            h('th', null, L('模型', 'Model')),
            h('th', null, L('上下文', 'Context')),
            h('th', null, L('倍率', 'Rate')),
            h('th', null, L('能力', 'Capability')),
            h('th', null, L('区域', 'Region')),
            h('th', null, L('连通性', 'Connectivity')))),
          h('tbody', null, (() => {
            if (!shown.length) return h('tr', null, h('td', { colSpan: 7, className: 'dmp-empty' }, L('暂无模型数据', 'No models')))
            const visibleModels = shown.length > renderLimit ? shown.slice(0, renderLimit) : shown
            const rows = visibleModels.map((m) => h('tr', { key: rowKey(m) },
              h('td', null, h('input', { type: 'checkbox', checked: sel.has(m.id), onChange: () => flip(m.id) })),
              (() => {
                const bareId = String(m.id || '').replace(/^[^/]+\//, '')
                const showId = bareId && m.name && bareId.toLowerCase() !== String(m.name).trim().toLowerCase()
                const subText = [showId ? bareId : '', m.desc || m.group || ''].filter(Boolean).join(' · ')
                const tipText = [m.name, showId ? `(${bareId})` : '', m.desc || ''].filter(Boolean).join(' ')
                return h('td', { title: tipText || m.id },
                  h('div', { style: { fontWeight: 500, whiteSpace: 'normal', wordBreak: 'break-word' } }, m.name),
                  subText ? h('div', { className: 'dmp-sub', style: { maxWidth: 'clamp(160px, 28vw, 340px)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: subText }, subText) : null)
              })(),
              h('td', {
                className: 'dmp-num',
                title: (m.contextWindow ? L('最大上下文：', 'Max context: ') + fmt(m.contextWindow) : '') + (m.maxOutputTokens ? L(' · 最大输出：', ' · Max out: ') + fmt(m.maxOutputTokens) : ''),
              },
                (() => {
                  const { maxCtx, vals } = contextOptionsFor(m, ctxMap[m.id])
                  return h('select', {
                    className: 'dmp-input',
                    style: { padding: '2px 6px', fontSize: 12, minWidth: 88, maxWidth: 120 },
                    'aria-label': L('上下文长度', 'Context window'),
                    value: ctxMap[m.id] ? String(ctxMap[m.id]) : '',
                    onChange: (e) => {
                      const val = e.target.value ? Number(e.target.value) : 0
                      setCtxMap((prev) => {
                        const next = { ...(prev || {}) }
                        if (val > 0) next[m.id] = val
                        else delete next[m.id]
                        return next
                      })
                    },
                  },
                    h('option', { value: '' }, maxCtx > 0 ? L('最大 (' + fmtCtx(maxCtx) + ')', 'Max (' + fmtCtx(maxCtx) + ')') : L('默认', 'Default')),
                    vals.map((v) => h('option', { key: v, value: String(v) }, fmtCtx(v))))
                })(),
                m.maxOutputTokens ? h('div', { className: 'dmp-row-meta' }, L('出 ', 'Out ') + fmtCtx(m.maxOutputTokens)) : null),
              h('td', { className: 'dmp-num', style: { whiteSpace: 'nowrap' } }, renderRate(m)),
              h('td', null, renderCaps(m)),
              h('td', { style: { whiteSpace: 'nowrap' } }, regionLabel(m.region)),
              h('td', { style: { whiteSpace: 'nowrap' } }, renderConn(m))))
            if (visibleModels.length < shown.length) {
              rows.push(h('tr', { key: '__dmp_more_models__' },
                h('td', { colSpan: 7, style: { textAlign: 'center', padding: '10px 8px' } },
                  h('span', { className: 'dmp-sub', style: { marginRight: 10 } }, L(`已渲染 ${visibleModels.length} / ${shown.length} 个模型`, `Rendered ${visibleModels.length} / ${shown.length}`)),
                  h('button', { type: 'button', className: 'dmp-btn sm', style: { marginRight: 6 }, onClick: () => setRenderLimit((n) => Math.min(shown.length, n + MODEL_RENDER_STEP)) }, L(`加载更多 (+${MODEL_RENDER_STEP})`, `Load more (+${MODEL_RENDER_STEP})`)),
                  h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setRenderLimit(shown.length) }, L(`展开全部 (${shown.length})`, `Show all (${shown.length})`)))))
            }
            return rows
          })()))),
        !models.length && NO_CATALOG_GUIDANCE[sourceId] ? h('div', { className: 'dmp-alert warn', style: { marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' } },
          h('span', null, NO_CATALOG_GUIDANCE[sourceId].text()),
          NO_CATALOG_GUIDANCE[sourceId].targetId && onOpenProvider
            ? h('button', {
              type: 'button',
              className: 'dmp-btn primary sm',
              onClick: () => onOpenProvider(NO_CATALOG_GUIDANCE[sourceId].targetId),
            }, NO_CATALOG_GUIDANCE[sourceId].targetLabel())
            : null) : null)
    }

    /* ───────── 用量面板（支持本地日历对齐、补零、周视图、自定义日期、柱状图点击筛选） ───────── */
    function toYmd (ts) {
      const d = new Date(ts)
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
    }

    const USAGE_AUTO_REFRESH_MS = 15000
    const USAGE_FOCUS_THROTTLE_MS = 5000
    const USAGE_PROVIDER_LABELS = {
      codearts: 'CodeArts',
      officeace: '果办 OfficeAce',
      workbuddy: 'WorkBuddy',
      'workbuddy-global': 'WorkBuddy 国际站',
      'workbuddy-ai': 'WorkBuddy 国际站',
      trae: 'Trae',
      'trae-global': 'Trae Global',
      'trae-ai': 'Trae Global',
      'trae-cdp': 'Trae CDP',
      qoder: 'Qoder',
      'qoder-global': 'Qoder Global',
      qwenwork: '千问办公',
      'qwenwork-global': '千问办公国际站',
      lobsterai: '网易有道龙虾',
      meoo: '秒悟 Meoo',
      doubao: '豆包',
      'doubao-cdp': '豆包 CDP',
      xiaohuanxiong: '商汤小浣熊',
      dashscope: '阿里云百炼',
      siliconflow: '硅基流动',
      deepseek: 'DeepSeek',
      'deepseek-account': 'DeepSeek 账号',
      zhipu: '智谱',
      moonshot: 'Moonshot / Kimi',
      minimax: 'MiniMax',
      modelscope: '魔搭 ModelScope',
      openrouter: 'OpenRouter',
      scnet: '国家超算',
    }
    function usageProviderLabel (raw) {
      const k = String(raw || '').replace(/^dsh-model-/i, '')
      return USAGE_PROVIDER_LABELS[k] || k || raw
    }

    function UsagePane ({ provider, credits }) {
      const [range, setRange] = useState('7d')
      const [groupBy, setGroupBy] = useState('day')
      const [fromDate, setFromDate] = useState(() => toYmd(Date.now() - 6 * 86400000))
      const [toDate, setToDate] = useState(() => toYmd(Date.now()))
      const [customQuery, setCustomQuery] = useState({ from: '', to: '' })
      const [selectedSlot, setSelectedSlot] = useState(null)
      const [d, setD] = useState(null)
      const [lines, setLines] = useState([])
      const [err, setErr] = useState('')
      const [loading, setLoading] = useState(false)
      const [updatedAt, setUpdatedAt] = useState(null)
      const scrollRef = useRef(null)
      const reqSeqRef = useRef(0)
      const lastFetchRef = useRef(0)
      const prevProviderRef = useRef(provider)

      const loadCredits = useCallback(() => {
        return api('GET', '/credit/lines').then((r) => setLines((r && r.lines) || [])).catch(() => {})
      }, [])

      const loadUsage = useCallback(({ silent = false, refreshCredits = false } = {}) => {
        const seq = ++reqSeqRef.current
        lastFetchRef.current = Date.now()
        setLoading(true)
        if (!silent) setErr('')
        if (refreshCredits) void loadCredits()
        const qs = new URLSearchParams()
        qs.set('range', range)
        if (provider) qs.set('provider', provider)
        if (groupBy) qs.set('groupBy', groupBy)
        if (range === 'custom' && customQuery.from) qs.set('from', customQuery.from)
        if (range === 'custom' && customQuery.to) qs.set('to', customQuery.to)
        return api('GET', '/usage/query?' + qs.toString())
          .then((r) => {
            if (seq !== reqSeqRef.current) return
            setErr('')
            setD(r)
            setUpdatedAt(new Date())
            if (range !== 'custom' && !silent && r?.from && r?.to) {
              setFromDate(toYmd(r.from))
              setToDate(toYmd(r.to))
            }
          })
          .catch((e) => {
            if (seq !== reqSeqRef.current) return
            if (e?.code === 'invalid_range' && range === 'custom') {
              setErr(L('不支持的用量时间段（后端服务尚未重启到最新代码，请完全退出并重新启动 DSH 后再试）。', 'Unsupported range (backend still running old version; restart DSH).'))
            } else {
              setErr(e.message)
            }
          })
          .finally(() => {
            if (seq === reqSeqRef.current) setLoading(false)
          })
      }, [range, provider, groupBy, customQuery.from, customQuery.to, loadCredits])

      useEffect(() => {
        if (prevProviderRef.current !== provider) {
          prevProviderRef.current = provider
          setD(null)
        }
        void loadUsage({ silent: false })
        return () => { reqSeqRef.current++ }
      }, [loadUsage, provider])

      useEffect(() => { void loadCredits() }, [loadCredits])

      useEffect(() => {
        const timer = setInterval(() => {
          if (!isPageHidden()) void loadUsage({ silent: true, refreshCredits: true })
        }, USAGE_AUTO_REFRESH_MS)
        const onVisible = () => {
          if (isPageHidden()) return
          if (Date.now() - lastFetchRef.current >= USAGE_FOCUS_THROTTLE_MS) {
            void loadUsage({ silent: true, refreshCredits: true })
          }
        }
        const unsubSse = typeof subscribeDmpEvents === 'function'
          ? subscribeDmpEvents(['usage', 'credit'], onVisible)
          : () => {}
        window.addEventListener('focus', onVisible)
        if (typeof document !== 'undefined' && document.addEventListener) {
          document.addEventListener('visibilitychange', onVisible)
        }
        return () => {
          unsubSse()
          clearInterval(timer)
          window.removeEventListener('focus', onVisible)
          if (typeof document !== 'undefined' && document.removeEventListener) {
            document.removeEventListener('visibilitychange', onVisible)
          }
        }
      }, [loadUsage])

      useEffect(() => {
        if (scrollRef.current && d?.series?.length) {
          scrollRef.current.scrollLeft = scrollRef.current.scrollWidth
        }
      }, [d?.series?.length, range, groupBy])

      const selectPreset = (k) => {
        setSelectedSlot(null)
        setCustomQuery({ from: '', to: '' })
        setRange(k)
        if (k === '1d') setGroupBy('hour')
        else if (k === '12w' || k === '12m') setGroupBy('week')
        else setGroupBy('day')
      }

      const applyCustomDates = (nextFrom, nextTo) => {
        const f = nextFrom != null ? nextFrom : fromDate
        const t = nextTo != null ? nextTo : toDate
        if (!f || !t) return
        setSelectedSlot(null)
        setRange('custom')
        setCustomQuery({ from: f, to: t })
        const spanDays = Math.abs(Date.parse(t) - Date.parse(f)) / 86400000
        if (spanDays <= 2 && groupBy !== 'hour') setGroupBy('day')
        else if (spanDays > 90 && groupBy === 'hour') setGroupBy('week')
      }

      const RANGES = [['1d', L('24 小时', '24h')], ['7d', L('7 天', '7d')], ['30d', L('30 天', '30d')], ['12w', L('12 周', '12w')], ['12m', L('12 个月', '12m')]]
      const t = (d && d.totals) || {}
      const series = (d && d.series) || []
      const effGroup = d?.groupBy || groupBy
      const maxTok = Math.max(1, ...series.map((x) => x.tokens || 0))
      const hit = !d ? '—'
        : typeof t.cacheHitRate === 'number' ? t.cacheHitRate
          : (t.promptTokens || t.input) ? Math.min(100, Math.round(((t.cached || 0) / (t.promptTokens || t.input)) * 1000) / 10) : 0
      const rangeLabel = range === 'custom'
        ? `${fromDate} ~ ${toDate}`
        : (range === '1d' ? L('最近 24 小时', 'Last 24h') : range === '7d' ? L('最近 7 天', 'Last 7d') : range === '30d' ? L('最近 30 天', 'Last 30d') : range === '12w' ? L('最近 12 周', 'Last 12w') : L('最近 12 个月', 'Last 12m'))
      const line = provider ? lines.find((x) => (x.sourceId || x.id) === provider) : null
      const liveCredit = line && line.amount != null ? line.amount : (credits && credits.amount != null ? credits.amount : null)
      const fmtShortDay = (ts) => {
        const x = new Date(ts)
        return (x.getMonth() + 1) + '/' + x.getDate()
      }
      const bucketLabel = (b) => {
        const x = new Date(b.t)
        if (effGroup === 'hour') return fmtShortDay(b.t) + ' ' + String(x.getHours()).padStart(2, '0') + ':00'
        if (effGroup === 'week') return fmtShortDay(b.t) + '~' + fmtShortDay(b.endT || (b.t + 6 * 86400000))
        return fmtShortDay(b.t)
      }
      const bucketAxisLabel = (b) => {
        const x = new Date(b.t)
        if (effGroup === 'hour') return String(x.getHours()).padStart(2, '0') + ':00'
        if (effGroup === 'week') return fmtShortDay(b.t) + '~' + fmtShortDay(b.endT || (b.t + 6 * 86400000))
        return fmtShortDay(b.t)
      }
      const activeBucket = selectedSlot != null ? series.find((x) => x.t === selectedSlot) || null : null
      const activeHit = activeBucket && activeBucket.promptTokens > 0
        ? Math.min(100, Math.round(((activeBucket.cached || 0) / activeBucket.promptTokens) * 1000) / 10)
        : 0
      const tableModels = activeBucket ? (activeBucket.models || []) : (d?.byModel || [])
      const canShowHour = range === '1d' || (range === 'custom' && fromDate && toDate && Math.abs(Date.parse(toDate) - Date.parse(fromDate)) <= 13 * 86400000)

      return h('div', null,
        h('div', { className: 'dmp-inline', style: { marginBottom: 8 } },
          h('div', { className: 'dmp-range', style: { marginBottom: 0 } },
            RANGES.map(([k, lb]) => h('button', { key: k, className: 'dmp-range-btn' + (range === k ? ' on' : ''), onClick: () => selectPreset(k) }, lb))),
          h('span', { className: 'dmp-grow' }),
          updatedAt ? h('span', { className: 'dmp-row-meta' }, L('更新于 ' + updatedAt.toLocaleTimeString('zh-CN', { hour12: false }) + ' · 每 15 秒自动更新', 'Updated ' + updatedAt.toLocaleTimeString('en-US', { hour12: false }) + ' · auto 15s')) : null,
          h('button', { type: 'button', className: 'dmp-btn sm', disabled: loading, onClick: () => void loadUsage({ silent: true, refreshCredits: true }) }, loading ? L('刷新中…', 'Refreshing…') : L('刷新', 'Refresh')),
          d?.source ? h(Tag, {
            text: d.source === 'ledger+gateway'
              ? L('来源：调用账本 + 实时网关', 'Source: Ledger + Live')
              : d.source === 'ledger'
                ? L('来源：调用账本', 'Source: Ledger')
                : L('来源：本机网关统计', 'Source: Local gateway'),
          }) : null),
        h('div', { className: 'dmp-inline', style: { marginBottom: 10, fontSize: 12 } },
          h('span', { className: 'dmp-row-meta' }, L('开始', 'From')),
          h('input', {
            type: 'date',
            className: 'dmp-date-input',
            value: fromDate,
            max: toDate || undefined,
            onChange: (e) => { const v = e.target.value; setFromDate(v); if (v && toDate) applyCustomDates(v, toDate) },
          }),
          h('span', { className: 'dmp-row-meta' }, L('截至', 'To')),
          h('input', {
            type: 'date',
            className: 'dmp-date-input',
            value: toDate,
            min: fromDate || undefined,
            onChange: (e) => { const v = e.target.value; setToDate(v); if (fromDate && v) applyCustomDates(fromDate, v) },
          }),
          h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => applyCustomDates() }, L('查看', 'Apply')),
          range === 'custom' ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => selectPreset('7d') }, L('重置', 'Reset')) : null),
        err ? h('div', { className: 'dmp-alert err' }, err) : null,
        h('div', { className: 'dmp-quota' },
          h('div', { className: 'dmp-quota-title' }, L('额度', 'Quota')),
          h('div', { className: 'dmp-quota-name' }, (line && (line.label || line.id)) || provider || L('全部供应商', 'All providers')),
          h('div', { className: 'dmp-row-meta', style: { marginTop: 4 } },
            liveCredit != null
              ? L('剩余积分 ' + fmtTokens(liveCredit), 'Credits ' + fmtTokens(liveCredit))
              : provider
                ? L('该供应商暂无可统计积分', 'No recorded credits for this provider')
                : (lines.length ? L('合计剩余 ' + fmtTokens(lines.reduce((a, b) => a + (Number(b.amount) || 0), 0)), 'Total ' + fmtTokens(lines.reduce((a, b) => a + (Number(b.amount) || 0), 0))) : L('还没有可统计的积分线路', 'No credit lines yet')))),
        h('div', { className: 'dmp-metrics' },
          h('div', { className: 'dmp-metric' }, h('div', { className: 'dmp-metric-label' }, rangeLabel), h('div', { className: 'dmp-metric-value' }, d ? fmtTokens(t.tokens) : '—', h('span', { className: 'dmp-metric-unit' }, 'Token'))),
          h('div', { className: 'dmp-metric' }, h('div', { className: 'dmp-metric-label' }, L('缓存命中率', 'Cache hit')), h('div', { className: 'dmp-metric-value' }, String(hit), h('span', { className: 'dmp-metric-unit' }, '%'))),
          h('div', { className: 'dmp-metric' }, h('div', { className: 'dmp-metric-label' }, L('输出', 'Output')), h('div', { className: 'dmp-metric-value' }, d ? fmtTokens(t.output) : '—')),
          h('div', { className: 'dmp-metric' }, h('div', { className: 'dmp-metric-label' }, L('调用次数', 'Requests')), h('div', { className: 'dmp-metric-value' }, d ? fmt(t.requests) : '—'))),
        !d
          ? h('div', { className: 'dmp-note' }, err ? L('读取失败', 'Load failed') : L('正在读取用量…', 'Loading usage…'))
          : series.length
            ? h('div', { className: 'dmp-chart' },
              h('div', { className: 'dmp-chart-head' },
                h('b', null, L('Token 走势', 'Token trend')),
                h('span', { className: 'dmp-row-meta' },
                  (effGroup === 'hour' ? L('按小时', 'by hour') : effGroup === 'week' ? L('按周', 'by week') : L('按天', 'by day')) +
                  ' · ' + series.length + (effGroup === 'hour' ? L(' 小时', 'h') : effGroup === 'week' ? L(' 周', 'w') : L(' 天', 'd')) +
                  L('（点击柱子看详情，多时可左右滑动）', ' (click bar for details; scroll horizontally)')),
                h('span', { className: 'dmp-grow' }),
                canShowHour ? h('button', { type: 'button', className: 'dmp-btn sm' + (effGroup === 'hour' ? ' primary' : ''), onClick: () => { setSelectedSlot(null); setGroupBy('hour') } }, L('按小时', 'Hour')) : null,
                h('button', { type: 'button', className: 'dmp-btn sm' + (effGroup === 'day' ? ' primary' : ''), onClick: () => { setSelectedSlot(null); setGroupBy('day') } }, L('按天', 'Day')),
                h('button', { type: 'button', className: 'dmp-btn sm' + (effGroup === 'week' ? ' primary' : ''), onClick: () => { setSelectedSlot(null); setGroupBy('week') } }, L('按周', 'Week'))),
              h('div', { ref: scrollRef, className: 'dmp-chart-scroll' },
                h('div', { className: 'dmp-chart-bars', style: { minWidth: Math.max(100, series.length * (effGroup === 'week' ? 74 : 42)) + 'px' } },
                  series.map((x) => {
                    const isSel = selectedSlot === x.t
                    const zero = !(x.tokens > 0)
                    return h('div', {
                      key: x.t,
                      className: 'dmp-chart-col' + (effGroup === 'week' ? ' week' : '') + (isSel ? ' selected' : ''),
                      title: bucketLabel(x) + ' · ' + fmtTokens(x.tokens || 0) + (x.requests ? ' · ' + fmt(x.requests) + ' req' : ''),
                      onClick: () => setSelectedSlot((prev) => (prev === x.t ? null : x.t)),
                    },
                    h('div', {
                      className: 'dmp-chart-bar' + (zero ? ' zero' : ''),
                      style: { height: zero ? 3 : Math.max(5, (x.tokens / maxTok) * 148) },
                    }),
                    h('div', { className: 'dmp-chart-x' }, bucketAxisLabel(x)))
                  }))),
              activeBucket ? h('div', { className: 'dmp-bucket-detail' },
                h('div', { className: 'dmp-inline' },
                  h('strong', { style: { fontSize: 12.5 } }, L('已选时段：', 'Selected: ') + bucketLabel(activeBucket)),
                  h('span', { className: 'dmp-grow' }),
                  h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setSelectedSlot(null) }, L('查看全部', 'Show all'))),
                h('div', { className: 'dmp-meta', style: { marginTop: 0 } },
                  h('span', null, 'Token ' + fmtTokens(activeBucket.tokens || 0)),
                  h('span', null, L('输入 ', 'In ') + fmtTokens(activeBucket.input || 0)),
                  h('span', null, L('缓存读 ', 'Cache ') + fmtTokens(activeBucket.cached || 0) + ' (' + activeHit + '%)'),
                  h('span', null, L('输出 ', 'Out ') + fmtTokens(activeBucket.output || 0)),
                  h('span', null, L('请求 ', 'Req ') + fmt(activeBucket.requests || 0)))) : null,
              d.byProvider?.length ? h('div', { className: 'dmp-legend' }, d.byProvider.slice(0, 6).map((x, i) => {
                const cc = ['#3b82f6', '#22c55e', '#f59e0b', '#a855f7', '#ef4444', '#06b6d4'][i % 6]
                return h('div', { key: x.provider, className: 'dmp-legend-item' }, h('span', { className: 'dmp-legend-dot', style: { background: cc } }), (x.label || usageProviderLabel(x.provider)) + ' · ' + fmtTokens(x.tokens) + (x.share != null ? ' · ' + x.share + '%' : ''))
              })) : null)
            : h('div', { className: 'dmp-note' }, L('这段时间没有用量记录。', 'No usage in this range.')),
        (tableModels.length > 0 || activeBucket) ? h('div', { style: { marginTop: 12 } },
          h('div', { className: 'dmp-sub', style: { marginBottom: 4 } }, activeBucket
            ? L('按模型明细（已筛选：' + bucketLabel(activeBucket) + '）', 'By model (' + bucketLabel(activeBucket) + ')')
            : L('按模型明细', 'By model')),
          tableModels.length
            ? h('table', { className: 'dmp-table' },
              h('thead', null, h('tr', null, h('th', null, L('模型', 'Model')), h('th', null, L('请求', 'Req')), h('th', null, L('输入', 'In')), h('th', null, L('缓存读', 'Cache')), h('th', null, L('输出', 'Out')), h('th', null, 'Token'))),
              h('tbody', null, tableModels.slice(0, 25).map((m) => h('tr', { key: JSON.stringify([m.provider, m.model]) },
                h('td', null, provider ? m.model : usageProviderLabel(m.provider || '') + ' / ' + m.model),
                h('td', { className: 'dmp-num' }, fmt(m.requests)),
                h('td', { className: 'dmp-num' }, fmtTokens(m.input)),
                h('td', { className: 'dmp-num' }, fmtTokens(m.cached || 0)),
                h('td', { className: 'dmp-num' }, fmtTokens(m.output)),
                h('td', { className: 'dmp-num' }, fmtTokens(m.tokens))))))
            : h('div', { className: 'dmp-note' }, L('该时段没有调用记录。', 'No calls in this period.'))) : null)
    }

