/* global window, document, fetch, navigator, setTimeout, clearTimeout, setInterval, clearInterval, FileReader */
// dsh-model-providers/client.js — 模型提供商中心（v1.6.0）
// 100% 自研实现，保留熟悉的双分区/双槽位观感与白底积分弹窗；
// 所有接口仅经同源 /api-model-providers/call 访问宿主控制核心。
window.__ModuleLoader__.load({
  id: 'dsh-model-providers',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const h = React.createElement

    const PLUGIN_VERSION = '1.26.1'
    const isPageHidden = () => typeof document !== 'undefined' && document.hidden === true

    /* ───────── 跨组件跳转（积分/编排弹窗 → 设置详情页） ───────── */
    const openRequest = { provider: '', tab: '' }
    const openListeners = new Set()
    const pendingOpenTimers = new Set()
    let hostCtx = null
    function clearPendingOpenTimers () {
      for (const id of pendingOpenTimers) clearTimeout(id)
      pendingOpenTimers.clear()
    }
    function scheduleOpenTimer (fn, ms) {
      const id = setTimeout(() => {
        pendingOpenTimers.delete(id)
        try { fn() } catch { /* ignore */ }
      }, ms)
      pendingOpenTimers.add(id)
      return id
    }
    function requestOpenProvider (id) {
      if (!id) return
      openRequest.provider = id
      openRequest.tab = ''
      for (const fn of openListeners) {
        try { fn({ provider: id, tab: '' }) } catch { /* ignore */ }
      }
      openSettingsPanel()
    }
    function requestOpenTab (tabName) {
      if (!tabName) return
      openRequest.provider = ''
      openRequest.tab = tabName
      for (const fn of openListeners) {
        try { fn({ provider: '', tab: tabName }) } catch { /* ignore */ }
      }
      openSettingsPanel()
    }
    function consumeOpenProvider () {
      const want = openRequest.provider
      openRequest.provider = ''
      return want
    }
    function consumeOpenTab () {
      const want = openRequest.tab
      openRequest.tab = ''
      return want
    }
    function openSettingsPanel (sectionId = 'dsh-model-providers') {
      clearPendingOpenTimers()
      if (typeof document === 'undefined') return
      const inOurRoot = (el) => Boolean(el && typeof el.closest === 'function' && el.closest('.dmp-root'))
      const textOf = (el) => String((el && (el.innerText || el.textContent)) || '').trim()
      const isOurSettingsMounted = () => Boolean(document.querySelector('.dmp-root'))
      const isSettingsDialogOpen = () => {
        if (document.querySelector('[data-shortcut-modal="settings"], .bt-settings-item')) return true
        const dialogs = Array.prototype.slice.call(document.querySelectorAll('[role="dialog"]'))
        return dialogs.some((d) => /模型提供商中心|Model provider hub/.test(textOf(d)))
      }
      const clickOurSettingsSection = () => {
        if (isOurSettingsMounted()) return true
        const dialogs = Array.prototype.slice.call(document.querySelectorAll('[data-shortcut-modal="settings"], [role="dialog"]'))
        const candidates = []
        for (const dlg of dialogs) {
          if (!dlg || typeof dlg.querySelectorAll !== 'function') continue
          const nodes = Array.prototype.slice.call(dlg.querySelectorAll('nav button, [role="tab"], [role="menuitem"], aside button, button'))
          for (const el of nodes) {
            if (!el || inOurRoot(el)) continue
            const txt = textOf(el)
            if (txt) candidates.push({ el, txt })
          }
        }
        const exact = candidates.find((c) => /^(模型提供商中心|Model provider hub)$/.test(c.txt))
        if (exact && typeof exact.el.click === 'function') { exact.el.click(); return true }
        const fuzzy = candidates.find((c) => /模型提供商中心|Model provider hub/.test(c.txt) && c.txt.length <= 40)
        if (fuzzy && typeof fuzzy.el.click === 'function') { fuzzy.el.click(); return true }
        const legacyItems = Array.prototype.slice.call(document.querySelectorAll('.bt-settings-item'))
        const legacyHit = legacyItems.find((e) => !inOurRoot(e) && /模型提供商中心|Model provider hub/.test(textOf(e)))
        if (legacyHit && typeof legacyHit.click === 'function') { legacyHit.click(); return true }
        return false
      }
      const openViaHostSlot = (targetId) => {
        try {
          if (!hostCtx || !hostCtx.slots || typeof hostCtx.slots.entries !== 'function') return false
          const entries = hostCtx.slots.entries('sidebar.settings')
          if (!Array.isArray(entries)) return false
          for (const entry of entries) {
            const store = entry && entry.options && entry.options.store
            if (!store) continue
            const inst = typeof store.create === 'function' ? store.create() : store
            const actions = inst && inst.actions
            if (!actions) continue
            if (typeof actions.openSection === 'function') {
              actions.openSection(targetId)
              return true
            }
            if (typeof actions.open === 'function') {
              actions.open()
              if (typeof actions.select === 'function') actions.select(targetId)
              return true
            }
          }
        } catch { /* fallback to DOM */ }
        return false
      }
      const tryClickSettingsMenuItem = () => {
        if (isOurSettingsMounted() || isSettingsDialogOpen()) return true
        const menuItems = Array.prototype.slice.call(document.querySelectorAll('[role="menuitem"]'))
        for (const item of menuItems) {
          if (!item || inOurRoot(item)) continue
          const leafNodes = typeof item.querySelectorAll === 'function'
            ? Array.prototype.slice.call(item.querySelectorAll('span, div'))
            : []
          const leafHit = leafNodes.some((n) => (!n.children || n.children.length === 0) && /^(设置|Settings)$/i.test(textOf(n)))
          const firstLine = textOf(item).split(/\r?\n/).map((s) => s.trim()).find(Boolean) || ''
          if (leafHit || /^(设置|Settings)$/i.test(firstLine)) {
            if (typeof item.click === 'function') { item.click(); return true }
          }
        }
        const all = Array.prototype.slice.call(document.querySelectorAll('button, li, span, div'))
        const hit = all.find((e) => !inOurRoot(e) && (!e.children || e.children.length === 0) && /^(设置|Settings)$/.test(textOf(e)))
        if (!hit) return false
        const btn = (typeof hit.closest === 'function' && hit.closest('button, [role="menuitem"]')) || hit.parentElement || hit
        if (btn && typeof btn.click === 'function') { btn.click(); return true }
        return false
      }
      const findDirectSettingsTrigger = () => {
        const nodes = Array.prototype.slice.call(document.querySelectorAll(
          'button[aria-haspopup="dialog"][aria-label="设置"], button[aria-haspopup="dialog"][aria-label="Settings"], button[aria-label="打开设置"], button[aria-label="Open settings"]'
        ))
        return nodes.find((el) => !inOurRoot(el) && !(typeof el.closest === 'function' && el.closest('[role="dialog"]'))) || null
      }
      const findAccountLauncher = () => {
        const nodes = Array.prototype.slice.call(document.querySelectorAll(
          '.bt-account, button[aria-haspopup="menu"][aria-label*="账户"], button[aria-haspopup="menu"][aria-label*="账号"], button[aria-haspopup="menu"][aria-label*="Account"], [aria-label="账户菜单"], [aria-label="Account menu"], [aria-label="账户"], [aria-label="Account"]'
        ))
        return nodes.find((el) => !inOurRoot(el)) || null
      }
      const runDomFallback = () => {
        try {
          if (isOurSettingsMounted()) { clearPendingOpenTimers(); return }
          if (isSettingsDialogOpen()) {
            clickOurSettingsSection()
            ;[60, 180, 400].forEach((ms) => scheduleOpenTimer(() => {
              if (isOurSettingsMounted()) clearPendingOpenTimers()
              else clickOurSettingsSection()
            }, ms))
            return
          }
          const direct = findDirectSettingsTrigger()
          if (direct && typeof direct.click === 'function') {
            direct.click()
          } else {
            const acct = findAccountLauncher()
            if (acct && typeof acct.click === 'function' && (typeof acct.getAttribute !== 'function' || acct.getAttribute('aria-expanded') !== 'true')) {
              acct.click()
            }
            ;[60, 200, 480].forEach((ms) => scheduleOpenTimer(() => {
              if (isOurSettingsMounted() || isSettingsDialogOpen()) return
              tryClickSettingsMenuItem()
            }, ms))
          }
          scheduleOpenTimer(() => {
            if (isOurSettingsMounted() || isSettingsDialogOpen() || document.querySelector('[role="menu"]')) return
            if (typeof KeyboardEvent !== 'function') return
            const isMac = typeof navigator !== 'undefined' && /mac/i.test(String(navigator.platform || navigator.userAgent || ''))
            const ev = new KeyboardEvent('keydown', { key: ',', code: 'Comma', ctrlKey: !isMac, metaKey: isMac, bubbles: true, cancelable: true })
            if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') window.dispatchEvent(ev)
            else if (typeof document.dispatchEvent === 'function') document.dispatchEvent(ev)
          }, 220)
          ;[80, 220, 450, 800, 1300].forEach((ms) => scheduleOpenTimer(() => {
            if (isOurSettingsMounted()) clearPendingOpenTimers()
            else clickOurSettingsSection()
          }, ms))
        } catch { /* ignore */ }
      }
      if (isOurSettingsMounted()) return
      if (openViaHostSlot(sectionId)) {
        scheduleOpenTimer(() => {
          if (!isOurSettingsMounted()) runDomFallback()
        }, 120)
        return
      }
      runDomFallback()
    }

    /* ───────── 语言与传输层 ───────── */
    const isZh = () => {
      const l = (document.documentElement.lang || navigator.language || 'zh').toLowerCase()
      return l.startsWith('zh')
    }
    const L = (zh, en) => (isZh() ? zh : en)
    const tv = (v) => (typeof v === 'function' ? v() : v)

    let token = window.__DSH_MODEL_PROVIDERS_TOKEN__ || ''
    async function refreshToken () {
      const r = await fetch('/api-model-providers/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        credentials: 'same-origin',
      })
      const j = await r.json().catch(() => ({}))
      if (j && j.token) token = j.token
    }
    async function api (method, path, body, retried) {
      const envelope = { method, path, lang: isZh() ? 'zh' : 'en' }
      if (body !== undefined) envelope.body = body
      const r = await fetch('/api-model-providers/call', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-model-providers-token': token },
        credentials: 'same-origin',
        body: JSON.stringify(envelope),
      })
      const j = await r.json().catch(() => ({}))
      if (!retried && r.status === 403 && j?.error?.code === 'refused' && j.error.message === 'wrong token') {
        await refreshToken()
        return api(method, path, body, true)
      }
      if (!r.ok || (j && j.error && typeof j.error === 'object')) {
        const msg = (typeof j?.error === 'string' ? j.error : j?.error?.message) || ('HTTP ' + r.status)
        const e = new Error(msg)
        e.code = (j && typeof j.error === 'object' && j.error.code) || ''
        e.hint = (j && typeof j.error === 'object' && j.error.hint) || ''
        throw e
      }
      return j
    }

    /* ───────── 单流 SSE 实时事件总线（VM 安全降级） ───────── */
    const dmpSseSubs = new Set()
    let dmpSseAbort = null
    let dmpSseRunning = false
    let dmpSseRetryTimer = null
    let dmpSse403Count = 0
    function canUseDmpSse () {
      return typeof window !== 'undefined'
        && typeof fetch === 'function'
        && typeof AbortController !== 'undefined'
        && typeof ReadableStream !== 'undefined'
        && typeof TextDecoder !== 'undefined'
        && typeof setInterval === 'function'
        && !window.__DMP_DISABLE_SSE__
    }
    function stopDmpSse () {
      if (dmpSseRetryTimer) { clearTimeout(dmpSseRetryTimer); dmpSseRetryTimer = null }
      if (dmpSseAbort) { try { dmpSseAbort.abort() } catch { /* ignore */ } dmpSseAbort = null }
      dmpSseRunning = false
      dmpSse403Count = 0
    }
    function startDmpSse () {
      if (!canUseDmpSse() || dmpSseRunning || dmpSseSubs.size === 0) return
      dmpSseRunning = true
      let quickRetry = false
      const ctrl = new AbortController()
      dmpSseAbort = ctrl
      fetch('/api-model-providers/events', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-model-providers-token': token },
        credentials: 'same-origin',
        body: '{}',
        signal: ctrl.signal,
      }).then(async (resp) => {
        if (resp && resp.status === 403) {
          if (dmpSse403Count < 3) {
            dmpSse403Count += 1
            await refreshToken().catch(() => {})
            quickRetry = true
          }
          return
        }
        if (!resp || !resp.ok || !resp.body || typeof resp.body.getReader !== 'function') throw new Error('sse_unavailable')
        dmpSse403Count = 0
        const reader = resp.body.getReader()
        const dec = new TextDecoder()
        let buf = ''
        while (dmpSseSubs.size > 0 && !ctrl.signal.aborted) {
          const { value, done } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          const lines = buf.split(/\r?\n/)
          buf = lines.pop() || ''
          for (const line of lines) {
            const t = line.trim()
            if (!t.startsWith('data:')) continue
            const raw = t.slice(5).trim()
            if (!raw) continue
            try {
              const evt = JSON.parse(raw)
              if (!evt || !evt.topic || evt.topic === 'connected') continue
              for (const sub of Array.from(dmpSseSubs)) {
                if (!sub.topics || sub.topics.has(evt.topic)) {
                  try { sub.handler(evt) } catch { /* ignore */ }
                }
              }
            } catch { /* ignore malformed frame */ }
          }
        }
      }).catch(() => {}).finally(() => {
        if (dmpSseAbort === ctrl) dmpSseAbort = null
        dmpSseRunning = false
        if (dmpSseSubs.size > 0 && canUseDmpSse()) {
          if (dmpSseRetryTimer) clearTimeout(dmpSseRetryTimer)
          dmpSseRetryTimer = setTimeout(() => {
            dmpSseRetryTimer = null
            if (dmpSseSubs.size > 0) startDmpSse()
          }, quickRetry ? 250 : 5000)
        }
      })
    }
    function subscribeDmpEvents (topics, handler) {
      if (typeof handler !== 'function') return () => {}
      const topicSet = Array.isArray(topics) && topics.length ? new Set(topics) : null
      const sub = { topics: topicSet, handler }
      dmpSseSubs.add(sub)
      if (canUseDmpSse()) startDmpSse()
      return () => {
        dmpSseSubs.delete(sub)
        if (dmpSseSubs.size === 0) stopDmpSse()
      }
    }

    /* ───────── 样式表 ───────── */
    const CSS = `
.dmp-root,.dmp-chip-wrap,.dmp-pop,.dmp-modal-backdrop{--dmp-line:rgba(127,127,127,.22);--dmp-dim:rgba(127,127,127,.78);--dmp-bg:transparent;--dmp-card:rgba(127,127,127,.05);--dmp-card-strong:rgba(127,127,127,.09);--dmp-accent:#2563eb;--dmp-ok:#16a34a;--dmp-warn:#d97706;--dmp-bad:#dc2626}
.dmp-root{color:inherit;font-size:13px;line-height:1.5;max-width:100%;min-width:0}
.dmp-root *{box-sizing:border-box}
.dmp-head{display:flex;align-items:center;gap:10px;margin-bottom:12px}
.dmp-title{font-size:16px;font-weight:600}
.dmp-sub{font-size:12px;color:var(--dmp-dim)}
.dmp-grow{flex:1}
.dmp-tabs{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid var(--dmp-line);padding-bottom:8px;margin-bottom:12px}
.dmp-tab{border:1px solid var(--dmp-line);background:transparent;color:inherit;border-radius:8px;padding:5px 12px;font-size:13px;cursor:pointer;transition:.12s}
.dmp-tab:hover{background:var(--dmp-card)}
.dmp-tab.on{background:var(--dmp-accent);border-color:var(--dmp-accent);color:#fff}
.dmp-chip-wrap{position:relative;display:inline-flex}
.dmp-chip{display:inline-flex;align-items:center;gap:3px;border:1px solid var(--dmp-line);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--dmp-dim);white-space:nowrap;background:transparent}
.dmp-chip-btn{cursor:pointer;font:inherit}
.dmp-chip-btn:hover{background:var(--dmp-card)}
.dmp-chip-x{color:var(--dmp-accent);font-weight:600}
.dmp-chip-sub{border-color:transparent;background:transparent;color:#9ca3af;padding:1px 6px;gap:4px;font-weight:500}
.dmp-chip-sub:hover{background:rgba(127,127,127,.08)}
.dmp-chip-orch-plan{border-color:transparent;background:transparent;color:#2563eb}
.dmp-chip-orch-exec{border-color:transparent;background:transparent;color:#16a34a}
.dmp-chip-orch-warn{border-color:transparent;background:transparent;color:#d97706}
.dmp-pop{position:absolute;bottom:26px;right:0;z-index:80;min-width:296px;max-width:360px;background:#fff !important;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 12px 32px rgba(15,23,42,.18);padding:10px;color:#1f2329 !important;font-size:12px;color-scheme:light;opacity:1 !important}
.dmp-pop *{color:inherit}
.dmp-pop .dmp-seg-btn{border-color:#d1d5db;color:#374151;background:#fff}
.dmp-pop .dmp-seg-btn:hover:not([disabled]){background:#f3f4f6;border-color:#93c5fd}
.dmp-pop .dmp-seg-btn.on{background:#2563eb;border-color:#2563eb;color:#fff !important;font-weight:600}
.dmp-pop .dmp-seg-btn.on.exec{background:#16a34a;border-color:#16a34a;color:#fff !important}
.dmp-pop .dmp-switch{background:#d1d5db;border-color:#cbd5e1}
.dmp-pop .dmp-switch.on{background:#2563eb;border-color:#2563eb}
.dmp-pop .dmp-tag.ok{color:#15803d;border-color:rgba(22,163,74,.35);background:rgba(22,163,74,.1)}
.dmp-pop .dmp-tag.warn{color:#b45309;border-color:rgba(217,119,6,.35);background:rgba(217,119,6,.1)}
.dmp-pop .dmp-tag.accent{color:#1d4ed8;border-color:rgba(59,130,246,.35);background:rgba(59,130,246,.1)}
.dmp-pop .dmp-btn{border-color:#d1d5db;color:#1f2329;background:#fff}
.dmp-pop .dmp-btn:hover:not([disabled]){background:#f3f4f6}
.dmp-pop .dmp-select{border-color:#d1d5db;color:#1f2329;background:#fff}
.dmp-creditcard{background:#fff !important;color:#1f2329 !important}
.dmp-pop .dmp-credit-row,.dmp-pop .dmp-credit-foot{border-color:#eef0f3}
.dmp-pop .dmp-credit-row:hover{background:#f6f8fa}
.dmp-pop .dmp-row-meta,.dmp-pop .dmp-credit-sub,.dmp-pop .dmp-credit-foot{color:#6b7280}
.dmp-credit-head{display:flex;align-items:center;gap:6px;padding:2px 4px 8px}
.dmp-credit-title{font-size:14px;font-weight:700}
.dmp-credit-row{padding:8px 6px;border-top:1px solid #eef0f3;border-radius:6px}
.dmp-credit-top{display:flex;align-items:center;gap:6px}
.dmp-credit-dot{width:7px;height:7px;border-radius:50%;background:#22c55e;flex:none}
.dmp-credit-name{flex:1;min-width:0;font-size:12px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dmp-credit-amt{font-size:14px;font-weight:700;font-variant-numeric:tabular-nums}
.dmp-credit-sub{font-size:11px;margin-top:3px;margin-left:13px}
.dmp-credit-warn{font-size:11px;color:#d97706 !important;margin:6px 0 0 13px;line-height:1.45}
.dmp-credit-foot{padding-top:8px;font-size:11px;border-top:1px solid #eef0f3;margin-top:4px;display:flex;align-items:center;gap:6px}
.dmp-section{border:1px solid var(--dmp-line);border-radius:12px;margin:10px 0;background:var(--dmp-card);overflow:hidden}
.dmp-section-title{display:flex;align-items:center;gap:8px;padding:9px 12px;font-size:13px;font-weight:600;border-bottom:1px solid var(--dmp-line);flex-wrap:wrap}
.dmp-section-body{padding:12px}
.dmp-row-meta{font-size:11px;color:var(--dmp-dim)}
.dmp-detail-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.dmp-btn{border:1px solid var(--dmp-line);background:transparent;color:inherit;border-radius:7px;padding:4px 10px;font-size:12px;cursor:pointer;white-space:nowrap;transition:.12s}
.dmp-btn:hover:not([disabled]){background:var(--dmp-card-strong)}
.dmp-btn[disabled]{opacity:.45;cursor:default}
.dmp-btn.primary{background:var(--dmp-accent);border-color:var(--dmp-accent);color:#fff}
.dmp-btn.primary:hover:not([disabled]){filter:brightness(1.06)}
.dmp-btn.danger{color:var(--dmp-bad);border-color:rgba(220,38,38,.45)}
.dmp-btn.sm{padding:2px 8px;font-size:11px}
.dmp-input,.dmp-select,.dmp-textarea{border:1px solid var(--dmp-line);background:transparent;color:inherit;border-radius:7px;padding:5px 9px;font-size:12px;width:100%;min-width:0}
.dmp-input:focus,.dmp-select:focus,.dmp-textarea:focus{outline:none;border-color:var(--dmp-accent)}
.dmp-textarea{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;resize:vertical}
.dmp-group{margin:6px 0 14px}
.dmp-group-title{font-size:12px;font-weight:600;color:var(--dmp-dim);margin:10px 2px 6px}
.dmp-row{display:flex;align-items:center;gap:10px;padding:9px 11px;border:1px solid var(--dmp-line);border-radius:10px;margin-bottom:6px;background:var(--dmp-card);transition:.12s}
.dmp-row:hover{border-color:rgba(59,130,246,.5)}
.dmp-avatar{width:28px;height:28px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#fff;flex:none;letter-spacing:.02em}
.dmp-main{flex:1;min-width:0;cursor:pointer}
.dmp-name{font-size:13px;font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dmp-tags{display:flex;gap:4px;flex-wrap:wrap;margin-top:3px}
.dmp-tag{display:inline-flex;align-items:center;gap:3px;font-size:11px;border:1px solid var(--dmp-line);border-radius:5px;padding:0 6px;color:var(--dmp-dim);white-space:nowrap}
.dmp-tag.ok{color:var(--dmp-ok);border-color:rgba(22,163,74,.4);background:rgba(22,163,74,.08)}
.dmp-tag.warn{color:var(--dmp-warn);border-color:rgba(217,119,6,.4);background:rgba(217,119,6,.08)}
.dmp-tag.bad{color:var(--dmp-bad);border-color:rgba(220,38,38,.4);background:rgba(220,38,38,.08)}
.dmp-tag.accent{color:var(--dmp-accent);border-color:rgba(59,130,246,.45);background:rgba(59,130,246,.08)}
.dmp-meta{font-size:11.5px;color:var(--dmp-dim);margin-top:3px;display:flex;gap:10px;flex-wrap:wrap}
.dmp-switch{width:36px;height:20px;border-radius:10px;border:1px solid var(--dmp-line);background:rgba(127,127,127,.22);position:relative;cursor:pointer;flex:none;transition:.15s}
.dmp-switch::after{content:'';position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;transition:.15s;box-shadow:0 1px 2px rgba(0,0,0,.2)}
.dmp-switch.on{background:var(--dmp-accent);border-color:var(--dmp-accent)}
.dmp-switch.on::after{left:18px}
.dmp-empty{padding:22px;text-align:center;color:var(--dmp-dim);font-size:12px}
.dmp-note{font-size:11.5px;color:var(--dmp-dim);margin:6px 0;line-height:1.5}
.dmp-alert{padding:8px 10px;border-radius:8px;font-size:12px;margin:8px 0;border:1px solid var(--dmp-line);background:var(--dmp-card)}
.dmp-alert.ok{border-color:rgba(22,163,74,.4);background:rgba(22,163,74,.08);color:var(--dmp-ok)}
.dmp-alert.err{border-color:rgba(220,38,38,.4);background:rgba(220,38,38,.08);color:var(--dmp-bad)}
.dmp-alert.warn{border-color:rgba(217,119,6,.4);background:rgba(217,119,6,.08);color:var(--dmp-warn)}
.dmp-table{width:100%;border-collapse:collapse;font-size:12px}
.dmp-table th{text-align:left;font-weight:500;color:var(--dmp-dim);padding:6px 6px;border-bottom:1px solid var(--dmp-line);white-space:nowrap}
.dmp-table td{padding:6px 6px;border-bottom:1px solid rgba(127,127,127,.12);vertical-align:middle}
[data-dmp-widen="dialog"]{width:min(1180px,94vw) !important;max-width:min(1180px,94vw) !important;height:min(860px,90vh) !important;max-height:min(860px,90vh) !important}
[data-dmp-widen="content"]{max-width:100% !important;min-width:0 !important}
.dmp-root.dmp-wide .dmp-scroll{max-height:min(56vh,540px)}
.dmp-table tr:hover td{background:var(--dmp-card)}
.dmp-num{font-variant-numeric:tabular-nums}
.dmp-detail{border:1px solid var(--dmp-line);border-radius:12px;padding:12px}
.dmp-field{display:flex;align-items:center;gap:8px;margin:6px 0}
.dmp-field label{width:96px;color:var(--dmp-dim);font-size:12px;flex:none}
.dmp-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:8px;margin:8px 0}
.dmp-stat{border:1px solid var(--dmp-line);border-radius:10px;padding:10px;background:var(--dmp-card);display:flex;flex-direction:column;gap:4px}
.dmp-stat b{font-size:15px;display:block}
.dmp-stat span{font-size:11px;color:var(--dmp-dim)}
.dmp-bar{height:6px;border-radius:3px;background:rgba(127,127,127,.2);overflow:hidden;margin-top:4px}
.dmp-bar>i{display:block;height:100%;background:var(--dmp-accent)}
.dmp-inline{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dmp-scroll{max-height:360px;overflow:auto}
.dmp-pre{font-size:11px;background:rgba(127,127,127,.08);border-radius:8px;padding:8px;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.dmp-feat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px 14px}
.dmp-feat-item{display:flex;flex-direction:column;gap:2px;min-width:0}
.dmp-feat-label{font-size:11px;color:var(--dmp-dim)}
.dmp-feat-value{font-size:13.5px;font-weight:600;overflow-wrap:anywhere}
.dmp-region-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:8px;margin:8px 0 10px}
.dmp-region-card{border:1px solid var(--dmp-line);border-radius:9px;padding:8px 10px;background:var(--dmp-bg);display:flex;flex-direction:column;gap:3px}
.dmp-acct-list{display:flex;flex-direction:column;gap:6px;margin-top:8px}
.dmp-acct-item{display:flex;align-items:center;gap:8px;padding:7px 10px;border:1px solid var(--dmp-line);border-radius:9px;background:var(--dmp-bg)}
.dmp-acct-item.active{border-color:rgba(59,130,246,.55);background:rgba(59,130,246,.05)}
.dmp-dot{width:8px;height:8px;border-radius:50%;flex:none;background:#22c55e}
.dmp-dot.err{background:var(--dmp-bad)}
.dmp-account-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,285px),1fr));gap:12px}
.dmp-slot-card{min-width:0;border:1px solid var(--dmp-line);border-radius:11px;padding:12px;background:var(--dmp-bg);display:flex;flex-direction:column;gap:8px;transition:.15s}
.dmp-slot-card.active{border-color:rgba(59,130,246,.65);box-shadow:0 0 0 1px rgba(59,130,246,.18) inset;background:rgba(59,130,246,.035)}
.dmp-slot-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dmp-slot-rows{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:5px 12px;margin:0;font-size:12px}
.dmp-slot-rows dt{color:var(--dmp-dim)}
.dmp-slot-rows dd{margin:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.dmp-slot-drawer{border-top:1px dashed var(--dmp-line);padding-top:10px;display:grid;gap:8px}
.dmp-slot-drawer label{display:grid;gap:4px;font-size:11.5px;color:var(--dmp-dim)}
.dmp-secret-row{display:flex;gap:6px;align-items:center}
.dmp-oauth-box{border:1px solid rgba(59,130,246,.45);background:rgba(59,130,246,.06);border-radius:10px;padding:10px 12px;margin-top:10px;display:grid;gap:8px}
.dmp-code-pill{display:inline-flex;align-items:center;gap:8px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:16px;font-weight:700;letter-spacing:.12em;padding:4px 10px;border-radius:8px;border:1px solid rgba(59,130,246,.4);background:rgba(255,255,255,.7);color:#1e3a8a}
.dmp-gw-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border:1px solid var(--dmp-line);border-radius:10px;padding:10px 12px;margin-top:10px;background:var(--dmp-card)}
.dmp-modal-backdrop{position:fixed;inset:0;background:rgba(15,23,42,.48);z-index:12000;display:flex;align-items:center;justify-content:center;padding:16px}
.dmp-modal-card{width:min(640px,96vw);max-height:88vh;overflow:auto;background:#fff;color:#1f2329;border:1px solid #e5e7eb;border-radius:14px;padding:16px 18px;box-shadow:0 20px 60px rgba(0,0,0,.35);color-scheme:light}
.dmp-modal-card .dmp-input,.dmp-modal-card .dmp-select,.dmp-modal-card .dmp-textarea{border-color:#d1d5db;color:#1f2329;background:#fff}
.dmp-modal-card .dmp-btn{border-color:#d1d5db;color:#1f2329}
.dmp-modal-card .dmp-btn.primary{color:#fff;border-color:#3b82f6}
.dmp-range{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}
.dmp-range-btn{padding:6px 14px;border-radius:999px;border:1px solid var(--dmp-line);background:transparent;color:inherit;font-size:13px;cursor:pointer}
.dmp-range-btn.on{background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,#1f2329);box-shadow:0 1px 3px rgba(0,0,0,.1);font-weight:600}
.dmp-quota{border:1px solid var(--dmp-line);border-radius:12px;padding:14px 16px;margin-bottom:12px}
.dmp-quota-title{font-size:12px;color:var(--dmp-dim);margin-bottom:4px}
.dmp-quota-name{font-size:15px;font-weight:600}
.dmp-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));border:1px solid var(--dmp-line);border-radius:12px;overflow:hidden;margin-bottom:12px}
.dmp-metric{padding:14px 16px;border-right:1px solid var(--dmp-line)}
.dmp-metric:last-child{border-right:none}
.dmp-metric-label{font-size:12px;color:var(--dmp-dim);margin-bottom:6px}
.dmp-metric-value{font-size:24px;font-weight:700;line-height:1.15;font-variant-numeric:tabular-nums}
.dmp-metric-unit{font-size:12px;color:var(--dmp-dim);margin-left:4px;font-weight:400}
.dmp-chart{border:1px solid var(--dmp-line);border-radius:12px;padding:14px 16px}
.dmp-chart-head{display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap}
.dmp-chart-scroll{overflow-x:auto;padding-bottom:6px}
.dmp-chart-bars{display:flex;align-items:flex-end;gap:6px;height:184px;min-width:100%}
.dmp-chart-col{flex:1 0 36px;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:4px;cursor:pointer;padding:2px 2px 0;border-radius:6px;transition:.12s}
.dmp-chart-col.week{flex:1 0 68px}
.dmp-chart-col:hover{background:rgba(59,130,246,.08)}
.dmp-chart-col.selected{background:rgba(59,130,246,.14);outline:1px solid rgba(59,130,246,.45)}
.dmp-chart-col.selected .dmp-chart-bar{opacity:1;filter:brightness(1.08)}
.dmp-chart-bar{width:100%;max-width:28px;background:var(--dmp-accent);opacity:.82;border-radius:3px 3px 0 0;transition:.15s}
.dmp-chart-bar.zero{opacity:.22;background:var(--dmp-dim)}
.dmp-chart-bar:hover{opacity:1}
.dmp-chart-x{font-size:10.5px;color:var(--dmp-dim);white-space:nowrap}
.dmp-bucket-detail{margin-top:10px;padding:10px 12px;border:1px solid rgba(59,130,246,.35);border-radius:9px;background:rgba(59,130,246,.05);display:flex;flex-direction:column;gap:6px}
.dmp-date-input{border:1px solid var(--dmp-line);background:transparent;color:inherit;border-radius:7px;padding:3px 8px;font-size:12px}
.dmp-legend{display:flex;gap:14px;flex-wrap:wrap;margin-top:10px;font-size:12px;color:var(--dmp-dim)}
.dmp-legend-item{display:flex;align-items:center;gap:6px}
.dmp-legend-dot{width:8px;height:8px;border-radius:50%}
.dmp-section.dmp-overflow-visible{overflow:visible}
.dmp-section.dmp-overflow-visible>.dmp-section-title{border-radius:12px 12px 0 0}
.dmp-orch-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:12px;align-items:stretch}
.dmp-orch-card{border:1px solid var(--dmp-line);border-radius:11px;padding:12px;background:var(--dmp-bg);display:flex;flex-direction:column;gap:10px;min-width:0}
.dmp-orch-card.plan{border-top:3px solid var(--dmp-accent)}
.dmp-orch-card.exec{border-top:3px solid var(--dmp-ok)}
.dmp-orch-card-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dmp-orch-rec-bar{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));gap:8px;margin-bottom:10px}
.dmp-orch-rec-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px}
.dmp-orch-rec{border:1px solid var(--dmp-line);border-radius:9px;padding:8px 10px;background:var(--dmp-bg);text-align:left;cursor:pointer;color:inherit;display:flex;flex-direction:column;gap:3px;transition:.12s;min-width:0}
.dmp-orch-rec:hover:not([disabled]){border-color:var(--dmp-accent);background:rgba(59,130,246,.05)}
.dmp-orch-rec.active{border-color:var(--dmp-accent);background:rgba(59,130,246,.08)}
.dmp-orch-rec[disabled]{opacity:.5;cursor:default}
.dmp-orch-rec-top{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;flex-wrap:wrap}
.dmp-orch-rec-idx{font-size:10px;font-weight:500;color:var(--dmp-dim);padding:0 5px;border-radius:999px;border:1px solid var(--dmp-line);line-height:1.5}
.dmp-orch-rec-pair{font-size:11px;color:var(--dmp-dim);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:normal;line-height:1.4;word-break:break-word}
.dmp-combo{position:relative;width:100%;min-width:0}
.dmp-combo-btn{display:flex;align-items:center;gap:6px;width:100%;min-width:0;border:1px solid var(--dmp-line);border-radius:7px;padding:6px 9px;background:transparent;color:inherit;font-size:12px;cursor:pointer;text-align:left;transition:.12s}
.dmp-combo-btn:hover:not([disabled]){border-color:rgba(59,130,246,.55)}
.dmp-combo-btn[disabled]{opacity:.48;cursor:default}
.dmp-combo-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dmp-combo-menu{position:absolute;top:calc(100% + 4px);left:0;right:0;z-index:70;border:1px solid var(--dmp-line);border-radius:10px;background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,#1f2329);box-shadow:0 12px 32px rgba(15,23,42,.22);overflow:hidden}
.dmp-combo-search{display:flex;align-items:center;gap:6px;padding:7px 8px;border-bottom:1px solid var(--dmp-line)}
.dmp-combo-list{max-height:240px;overflow-y:auto;padding:4px}
.dmp-combo-item{display:flex;align-items:center;gap:6px;width:100%;border:0;background:transparent;color:inherit;border-radius:7px;padding:6px 8px;font-size:12px;cursor:pointer;text-align:left}
.dmp-combo-item:hover{background:rgba(59,130,246,.08)}
.dmp-combo-item.on{background:rgba(59,130,246,.14);font-weight:600}
.dmp-combo-item-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.dmp-combo-item-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dmp-combo-item-id{font-size:10.5px;color:var(--dmp-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dmp-seg-group{display:flex;flex-wrap:wrap;gap:4px}
.dmp-seg-btn{border:1px solid var(--dmp-line);background:transparent;color:inherit;border-radius:7px;padding:4px 9px;font-size:11.5px;cursor:pointer;transition:.12s;line-height:1.25}
.dmp-seg-btn:hover:not([disabled]){background:var(--dmp-card-strong);border-color:rgba(59,130,246,.45)}
.dmp-seg-btn[disabled]{opacity:.45;cursor:default}
.dmp-seg-btn.on{background:var(--dmp-accent);border-color:var(--dmp-accent);color:#fff;font-weight:600}
.dmp-seg-btn.on.exec{background:var(--dmp-ok);border-color:var(--dmp-ok);color:#fff}
.dmp-pop-left{left:0;right:auto}
.dmp-sticky-save{position:sticky;bottom:0;z-index:25;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 12px;margin-top:10px;border:1px solid var(--dmp-line);border-radius:10px;background:var(--dsw-alias-bg-elevated,#fff);box-shadow:0 -4px 16px rgba(15,23,42,.08)}
.dmp-sticky-save.dirty{border-color:rgba(217,119,6,.55);box-shadow:0 -4px 18px rgba(217,119,6,.16)}
.dmp-chip-dot{width:6px;height:6px;border-radius:50%;flex:none;background:currentColor;opacity:.65}
.dmp-chip-orch-plan .dmp-chip-dot,.dmp-chip-orch-exec .dmp-chip-dot,.dmp-chip-orch-warn .dmp-chip-dot{opacity:1}
.dmp-orch-pipe{display:grid;grid-template-columns:1fr auto 1fr;gap:6px;align-items:stretch;margin:6px 0}
.dmp-orch-pipe-box{border:1px solid #e5e7eb;border-radius:8px;padding:6px 8px;background:#f8fafc;min-width:0;display:flex;flex-direction:column;gap:2px}
.dmp-orch-pipe-box.plan.now{border-color:#3b82f6;background:rgba(59,130,246,.08)}
.dmp-orch-pipe-box.exec.now{border-color:#16a34a;background:rgba(22,163,74,.08)}
.dmp-orch-pipe-role{font-size:10.5px;font-weight:700;color:#6b7280}
.dmp-orch-pipe-box.plan.now .dmp-orch-pipe-role{color:#2563eb}
.dmp-orch-pipe-box.exec.now .dmp-orch-pipe-role{color:#15803d}
.dmp-orch-pipe-model{font-size:11.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dmp-orch-pipe-meta{font-size:10.5px;color:#6b7280;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dmp-orch-pipe-arrow{display:flex;align-items:center;color:#9ca3af;font-weight:700;font-size:12px}
.dmp-term{display:inline-flex;align-items:center;gap:3px;cursor:help;border-bottom:1px dashed rgba(59,130,246,.55);transition:color .12s}
.dmp-term:hover{color:var(--dmp-accent)}
.dmp-term-q{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border-radius:999px;font-size:10px;font-weight:700;line-height:1;border:1px solid rgba(59,130,246,.45);color:var(--dmp-accent);background:rgba(59,130,246,.08);flex:none;cursor:pointer}
.dmp-seg-btn .dmp-term-q{margin-left:4px;vertical-align:middle}
.dmp-seg-btn.on .dmp-term-q{border-color:rgba(255,255,255,.65);color:#fff;background:rgba(255,255,255,.18)}
.dmp-tip-card{position:fixed;z-index:12500;width:min(340px,calc(100vw - 24px));padding:11px 13px;border-radius:11px;border:1px solid var(--dmp-line);background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,#1f2329);box-shadow:0 14px 36px rgba(15,23,42,.24);font-size:12px;line-height:1.55;display:grid;gap:6px;text-align:left}
.dmp-tip-head{display:flex;align-items:center;gap:6px;font-weight:700;font-size:12.5px}
.dmp-tip-close{border:0;background:transparent;color:var(--dmp-dim);cursor:pointer;font-size:14px;line-height:1;padding:0 4px}
.dmp-tip-advice{font-size:11.5px;padding:6px 8px;border-radius:7px;background:rgba(59,130,246,.07);color:inherit}
.dmp-occ-bar{display:flex;height:12px;border-radius:999px;overflow:hidden;background:rgba(127,127,127,.14);border:1px solid var(--dmp-line)}
.dmp-occ-seg{height:100%;min-width:2px;transition:width .2s ease}
.dmp-occ-legend{display:flex;flex-wrap:wrap;gap:8px 14px;font-size:11.5px}
.dmp-occ-dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;vertical-align:middle}
.dmp-rec-item{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--dmp-line);border-radius:9px;background:var(--dmp-bg)}
`
    function ensureCss () {
      try {
        if (typeof document === 'undefined') return
        if (!document.getElementById('dmp-css')) {
          const st = document.createElement('style')
          st.id = 'dmp-css'
          st.textContent = CSS
          document.head.appendChild(st)
        }
        const stale = document.getElementById('dmp-css2')
        if (stale && stale.parentNode) stale.parentNode.removeChild(stale)
      } catch { /* ignore */ }
    }
    ensureCss()

    /* ───────── 通用格式化与数据工具 ───────── */
    const fmt = (n) => (n === null || n === undefined || n === '' || !Number.isFinite(Number(n)) ? '—' : Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 }))
    const fmtTokens = (n) => {
      const v = Number(n || 0)
      if (v >= 1e8) return (v / 1e8).toFixed(2) + (isZh() ? ' 亿' : '00M')
      if (v >= 1e4) return (v / 1e4).toFixed(1) + (isZh() ? ' 万' : '0K')
      return String(Math.round(v))
    }
    const fmtCtx = (n) => {
      const v = Number(n || 0)
      if (!v) return '—'
      if (v >= 1e6) return (v / 1e6).toFixed(v % 1e6 === 0 ? 0 : 1) + 'M'
      if (v >= 1000) return Math.round(v / 1000) + 'K'
      return String(v)
    }
    const fmtTime = (t) => {
      if (!t) return '—'
      const d = new Date(t)
      return Number.isNaN(d.getTime()) ? String(t) : d.toLocaleString()
    }
    const normRegion = (r) => {
      const s = String(r || '').toLowerCase()
      if (s === 'ai' || s === 'global' || s === 'intl') return 'global'
      if (s === 'cn' || s === 'china') return 'cn'
      return 'unknown'
    }
    const regionLabel = (r) => {
      const k = normRegion(r)
      return k === 'global' ? L('国际', 'Global') : k === 'cn' ? L('国内', 'China') : L('未知', 'Unknown')
    }

    const CHANNELS = [
      { id: 'trae', label: 'Trae', client: 'Trae CN', clientSync: 'manual', web: 'https://www.trae.cn', loginHint: '支持直读 Trae 桌面端登录态（国内/国际双区）与手动 Token 覆盖；登录并勾选模型后，通过内置本机网关自动接入 DSH 与 Codex。' },
      { id: 'workbuddy', label: 'WorkBuddy', client: 'WorkBuddy', clientSync: 'direct', web: 'https://www.workbuddy.cn', loginHint: '支持直读 WorkBuddy 桌面端登录态（~/.workbuddy/auth/workbuddy-desktop.info）；登录后点「重新读取」即可。' },
      { id: 'codearts', label: 'CodeArts', client: 'CodeArts Agent', clientSync: 'manual', web: 'https://codearts.huaweicloud.com', loginHint: '提示：打开 CodeArts Agent 客户端不会自动把登录态同步给插件（若客户端弹出 codebot.getConfig 等错误属客户端自身问题）。推荐在下方「一主一备凭据」直接填华为云 AK/SK，或点「本地浏览器登录」。' },
      { id: 'qoder', label: 'Qoder', client: 'Qoder', clientSync: 'manual', web: 'https://qoder.com', loginHint: '支持读取 Qoder 国内/国际双区 PAT（也可在下方「一主一备」手动粘贴 PAT）；保存并勾选模型后自动接入 DSH 与 Codex。' },
      { id: 'officeace', label: '果办 OfficeAce', client: 'OfficeAce', clientSync: 'direct', web: 'https://officeclaw.huaweicloud.com', loginHint: '支持直读果办本机 Cookie（~/.office-claw/session.cookie）；也可通过浏览器登录手动粘贴 Cookie。' },
      { id: 'doubao', label: '豆包', client: '豆包', clientSync: 'manual', web: 'https://www.doubao.com', loginHint: '支持通过「唤起浏览器登录」或下方「一主一备」保存豆包 Cookie，用于多账号无头浏览器原生点击签到。' },
      { id: 'xiaohuanxiong', label: '商汤小浣熊', client: '商汤小浣熊', clientSync: 'direct', web: 'https://xiaohuanxiong.com', loginHint: '支持直读本机桌面端 ~/.box-agent/config/auth.json（含令牌单飞续期与原子写回），或使用下方「网页授权登录（免 DevTools）」添加多账号；已接入标准 OpenAI 对话转发与 429 多账号自动切换。' },
      { id: 'meoo', label: '秒悟 Meoo', client: '', clientSync: 'direct', web: 'https://meoo.aliyun.com', loginHint: '支持直读本机 ~/.meoo/credentials.json 与 meoo 项目 .env（meoo cloud pull-env 生成）；粘贴 meoo_project_service_v1.* 项目密钥可直连 OpenAI 兼容对话端点。' },
      { id: 'qwenwork', label: '千问办公', client: 'QwenWork', clientSync: 'direct', web: 'https://qwenwork.aliyun.com', loginHint: '支持直读千问办公桌面端登录态（国内/国际双区）或手动填入令牌/PAT；已支持多协议（OpenAI / Anthropic / Responses / Gemini）直连转发。' },
      { id: 'lobsterai', label: '网易有道龙虾', client: 'LobsterAI', clientSync: 'direct', web: 'https://lobsterai.youdao.com', loginHint: '支持多种方式接入：① 打开 LobsterAI 桌面端登录后直读 lobsterai.sqlite；② 「唤起浏览器登录」自动抓取；③ 「本地浏览器登录」一键直接读取或粘贴 accessToken / refreshToken；④ 下方「一主一备」配置双账号。提示：若账号提示请勿在第三方使用，请优先在官方客户端使用并避免多插件同时轮询。' },
    ]
    const CHANNEL_MAP = Object.fromEntries(CHANNELS.map((c) => [c.id, c]))

    // 浏览器登录定义（文本均延迟求值，避免模块加载早于 lang 初始化导致冻结成英文）
    const WEB_LOGIN = {
      trae: {
        url: 'https://www.trae.cn', method: 'manual_token', title: 'Trae',
        hasRegion: true, regions: [['cn', () => L('国内站 (trae.cn)', 'China (trae.cn)')], ['ai', () => L('国际站 (trae.ai)', 'Global (trae.ai)')]],
        hint: () => L('登录后在开发者工具 Network 任选一个 api 请求，复制 Authorization 头（或 Local Storage 的 accessToken，JWT 以 eyJ 开头）。', 'After signing in, copy the Authorization header from an api request in DevTools → Network.'),
        fields: [
          { key: 'accessToken', label: 'Access Token / JWT', secret: true, multiline: true },
          { key: 'deviceId', label: () => L('设备 ID（可选，签到用）', 'Device ID (optional)'), optional: true },
        ],
      },
      workbuddy: {
        url: 'https://www.workbuddy.cn', method: 'manual_token', title: 'WorkBuddy',
        hasRegion: true, regions: [['cn', () => L('国内站', 'China')], ['global', () => L('国际站', 'Global')]],
        hint: () => L('登录后在开发者工具里复制令牌。', 'Sign in, then copy the token from DevTools.'),
        fields: [{ key: 'token', label: 'Token', secret: true, multiline: true }],
      },
      codearts: {
        url: 'https://codearts.huaweicloud.com', method: 'manual_aks', title: 'CodeArts',
        hint: () => L('登录码道/华为云后，在「我的凭证 → 访问密钥」新建 AK/SK 填入；临时凭证可同时填 Security Token。', 'Sign in to CodeArts/Huawei Cloud and create AK/SK under My Credentials → Access Keys.'),
        fields: [
          { key: 'accessKeyId', label: 'Access Key ID' },
          { key: 'secretAccessKey', label: 'Secret Access Key', secret: true },
          { key: 'token', label: () => L('Security Token（可选）', 'Security Token (optional)'), secret: true, multiline: true, optional: true },
        ],
      },
      qoder: {
        url: 'https://qoder.com', method: 'manual_pat', title: 'Qoder',
        hasRegion: true, regions: [['cn', () => L('中国区', 'China')], ['global', () => L('国际区', 'Global')]],
        hint: () => L('登录后在 Qoder 账号设置中生成 Personal Access Token（PAT）填入。', 'Sign in and generate a Personal Access Token (PAT) in Qoder settings.'),
        fields: [{ key: 'pat', label: 'PAT', secret: true, multiline: true }],
      },
      officeace: {
        url: 'https://officeclaw.huaweicloud.com', method: 'manual_cookie', title: () => L('果办', 'OfficeAce'),
        hint: () => L('登录果办后，在开发者工具 Network 任一请求里复制 Cookie 整串。', 'Sign in to OfficeAce, then copy the full Cookie header from DevTools → Network.'),
        fields: [{ key: 'cookie', label: 'Cookie', secret: true, multiline: true }],
      },
      doubao: {
        url: 'https://www.doubao.com', method: 'manual_cookie', cookieName: 'sessionid', title: () => L('豆包', 'Doubao'),
        hint: () => L('登录豆包网页后，开发者工具 Application → Cookies 复制整串（含 sessionid）。', 'Sign in to Doubao and copy the full Cookie string including sessionid.'),
        fields: [{ key: 'cookie', label: 'Cookie', secret: true, multiline: true }],
      },
      xiaohuanxiong: {
        url: 'https://www.xiaohuanxiong.com', method: 'slot1', cookieName: 'xhx_token', title: () => L('商汤小浣熊', 'Raccoon'),
        hint: () => L('登录小浣熊网页后，Cookies 中复制 xhx_token（eyJ 开头，30 天有效、到期需重新复制）。', 'Sign in to SenseChat Raccoon and copy xhx_token from Cookies (valid 30 days).'),
        fields: [{ key: 'token', label: 'xhx_token', secret: true, multiline: true }],
      },
      meoo: {
        url: 'https://meoo.com', method: 'manual_token', title: '秒悟 Meoo',
        hint: () => L('可粘贴 meoo Access Token、meoo_ak_ 开放平台密钥，或项目 meoo_project_service_v1.* 密钥（后者可直连 OpenAI 兼容对话端点，支持 Qwen/Kimi/DeepSeek/GLM/MiniMax）。', 'Paste a meoo Access Token, a meoo_ak_ OpenAPI key, or a project meoo_project_service_v1.* key (the latter enables the OpenAI-compatible chat endpoint with Qwen/Kimi/DeepSeek/GLM/MiniMax).'),
        fields: [
          { key: 'token', label: 'Access Token / API Key', secret: true, multiline: true },
          { key: 'baseUrl', label: () => L('官方地址（可选，默认 https://meoo.com）', 'Official base URL (optional)'), optional: true, placeholder: 'https://meoo.com' },
        ],
      },
      qwenwork: {
        url: 'https://qwenwork.cn', method: 'manual_token', title: '千问办公',
        hint: () => L('登录千问办公控制台后获取 Access Token 粘贴。', 'Sign in to QwenWork console and paste its Access Token.'),
        fields: [
          { key: 'token', label: 'Access Token', secret: true, multiline: true },
          { key: 'apiOrigin', label: () => L('API 地址（可选，默认 https://gateway.qwenwork.cn）', 'API Origin (optional)'), optional: true, placeholder: 'https://gateway.qwenwork.cn' },
          { key: 'deviceId', label: () => L('设备 ID（可选）', 'Device ID (optional)'), optional: true },
        ],
      },
      lobsterai: {
        url: 'https://lobsterai.youdao.com', method: 'manual_token', title: '网易有道龙虾',
        hint: () => L('可直接点「直接读取」读取本机 LobsterAI 桌面端（lobsterai.sqlite）登录态，或打开官网登录后粘贴 accessToken（及可选 refreshToken）。', 'Click Direct read for local lobsterai.sqlite, or paste accessToken and optional refreshToken.'),
        fields: [
          { key: 'token', label: 'Access Token', secret: true, multiline: true },
          { key: 'refreshToken', label: () => L('Refresh Token（可选）', 'Refresh Token (optional)'), secret: true, optional: true, multiline: true },
          { key: 'apiOrigin', label: () => L('API 地址（可选，默认 https://lobsterai-server.youdao.com）', 'API Origin (optional)'), optional: true, placeholder: 'https://lobsterai-server.youdao.com' },
        ],
      },
    }

    const OFFICIAL_DOCS = {
      trae: { doc: 'https://www.trae.cn', note: () => L('支持直读 Trae 桌面端登录态（国内/国际双区）与手动 Token 覆盖，经内置本机网关直连转发。', 'Supports local Trae desktop credentials (CN/Global) and manual token override via local gateway.') },
      workbuddy: { doc: 'https://www.codebuddy.cn/profile/keys', note: () => L('个人可用 CodeBuddy CLI Key（CODEBUDDY_API_KEY）；企业 REST 仅企业版，非标准 Chat Completions。', 'Personal CodeBuddy CLI key available; enterprise REST only; not standard chat API.') },
      codearts: { doc: 'https://support.huaweicloud.com/usermanual-cli/codeartsagent_cli_0026.html', note: () => L('官方 CLI 支持网页登录与华为云 AK/SK；仅提供用量/统计接口，无公开模型 API。', 'CLI supports web login and Huawei AK/SK; usage APIs only.') },
      qoder: { doc: 'https://qoder.com', note: () => L('支持国内/国际双区 PAT 与本机目录，经内置本机网关直连转发。', 'Supports CN/Global PATs and local catalog via local gateway.') },
      officeace: { doc: 'https://support.huaweicloud.com/usermanual-officeace/officeace_02_0018.html', note: () => L('无官方 API/CLI，仅桌面客户端内 BYOK 模型配置可用。', 'No official API/CLI; only in-client BYOK.') },
      doubao: { doc: 'https://www.doubao.com', note: () => L('支持保存 Cookie 进行无头浏览器原生点击签到；暂不提供模型直连转发。', 'Supports headless browser native-click check-in via saved Cookie; direct model chat is not supported.') },
      xiaohuanxiong: { doc: 'https://platform.sensenova.cn/console', note: () => L('已支持直读本机小浣熊桌面端 auth.json、官方回环网页登录（免 DevTools）与 OpenAI 对话转发；生产环境推荐商汤日日新 SenseNova 官方 API。', 'Supports local desktop auth.json, loopback web login, and OpenAI chat forwarding; use official SenseNova API for production.'), copy: 'https://api.sensenova.cn/compatible-mode/v2' },
      meoo: { doc: 'https://docs.meoo.com/open/authentication', note: () => L('个人 API Key（meoo_ak_）为 Agent OpenAPI；项目密钥（meoo_project_service_v1.*）为 OpenAI 兼容对话端点，本插件已内置接入。', 'meoo_ak_ keys are Agent OpenAPI; project meoo_project_service_v1.* keys use the OpenAI-compatible chat endpoint, which this plugin supports.') },
      qwenwork: { doc: 'https://qwenwork.aliyun.com', note: () => L('支持直读千问办公桌面端登录态（国内/国际双区）或手动填入令牌/PAT，自动按模型协议直连转发。', 'Supports local QwenWork desktop credentials (CN/Global) or manual token/PAT with multi-protocol routing.') },
      lobsterai: { doc: 'https://lobsterai.youdao.com', note: () => L('支持桌面端 lobsterai.sqlite 直读、浏览器抓取与手动 Token。若账号触发风控提示请勿在第三方使用，建议切回官方客户端并关闭多插件并发轮询。', 'Supports local lobsterai.sqlite, browser capture, and manual token. Stop and use official client if restricted.') },
    }

    const SWITCH_REASON_TEXT = {
      manual: () => L('手动切换', 'Manual switch'),
      'auto:401': () => L('鉴权失败自动切换', 'Auto-switched on auth failure'),
      'auto:quota': () => L('额度不足自动切换', 'Auto-switched on quota limit'),
    }

    // 探测 DSH 设置侧栏里是否已存在对应渠道的独立插件页（有则直接跳转，不重复造轮子）
    const EXTERNAL_CHANNEL_MATCH = {
      trae: /trae/i,
      workbuddy: /workbuddy|codebuddy/i,
      codearts: /codearts|码道/i,
      qoder: /qoder/i,
      qwenwork: /qwenwork|千问办公/i,
      lobsterai: /lobsterai|有道龙虾|网易龙虾/i,
      doubao: /doubao|豆包/i,
      officeace: /officeace|果办/i,
      meoo: /meoo|秒悟/i,
    }
    function findExternalChannelSettingsItem (channelId) {
      try {
        const re = EXTERNAL_CHANNEL_MATCH[channelId]
        if (!re || typeof document === 'undefined') return null
        const items = Array.prototype.slice.call(document.querySelectorAll('.bt-settings-item'))
        return items.find((el) => {
          const text = String(el.innerText || '').trim()
          if (!text || /模型提供商中心|Model provider hub/i.test(text)) return false
          return re.test(text)
        }) || null
      } catch {
        return null
      }
    }

