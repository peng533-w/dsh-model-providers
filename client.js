window.__ModuleLoader__.load({id: 'dsh-model-providers',factory: (require) => {const module = { exports: {} }
const React = require('react')
const { useCallback, useEffect, useMemo, useRef, useState } = React
const h = React.createElement
const PLUGIN_VERSION = '1.25.0'
const isPageHidden = () => typeof document !== 'undefined' && document.hidden === true
const openRequest = { provider: '', tab: '' }
const openListeners = new Set()
const pendingOpenTimers = new Set()
let hostCtx = null
function clearPendingOpenTimers () {for (const id of pendingOpenTimers) clearTimeout(id)
pendingOpenTimers.clear()}
function scheduleOpenTimer (fn, ms) {const id = setTimeout(() => {pendingOpenTimers.delete(id)
try { fn() } catch {   }}, ms)
pendingOpenTimers.add(id)
return id
}
function requestOpenProvider (id) {if (!id) return
openRequest.provider = id
openRequest.tab = ''
for (const fn of openListeners) {try { fn({ provider: id, tab: '' }) } catch {   }}
openSettingsPanel()}
function requestOpenTab (tabName) {if (!tabName) return
openRequest.provider = ''
openRequest.tab = tabName
for (const fn of openListeners) {try { fn({ provider: '', tab: tabName }) } catch {   }}
openSettingsPanel()}
function consumeOpenProvider () {const want = openRequest.provider
openRequest.provider = ''
return want
}
function consumeOpenTab () {const want = openRequest.tab
openRequest.tab = ''
return want
}
function openSettingsPanel (sectionId = 'dsh-model-providers') {clearPendingOpenTimers()
if (typeof document === 'undefined') return
const inOurRoot = (el) => Boolean(el && typeof el.closest === 'function' && el.closest('.dmp-root'))
const textOf = (el) => String((el && (el.innerText || el.textContent)) || '').trim()
const isOurSettingsMounted = () => Boolean(document.querySelector('.dmp-root'))
const isSettingsDialogOpen = () => {if (document.querySelector('[data-shortcut-modal="settings"], .bt-settings-item')) return true
const dialogs = Array.prototype.slice.call(document.querySelectorAll('[role="dialog"]'))
return dialogs.some((d) => /模型提供商中心|Model provider hub/.test(textOf(d)))}
const clickOurSettingsSection = () => {if (isOurSettingsMounted()) return true
const dialogs = Array.prototype.slice.call(document.querySelectorAll('[data-shortcut-modal="settings"], [role="dialog"]'))
const candidates = []
for (const dlg of dialogs) {if (!dlg || typeof dlg.querySelectorAll !== 'function') continue
const nodes = Array.prototype.slice.call(dlg.querySelectorAll('nav button, [role="tab"], [role="menuitem"], aside button, button'))
for (const el of nodes) {if (!el || inOurRoot(el)) continue
const txt = textOf(el)
if (txt) candidates.push({ el, txt })}}
const exact = candidates.find((c) => /^(模型提供商中心|Model provider hub)$/.test(c.txt))
if (exact && typeof exact.el.click === 'function') { exact.el.click(); return true }
const fuzzy = candidates.find((c) => /模型提供商中心|Model provider hub/.test(c.txt) && c.txt.length <= 40)
if (fuzzy && typeof fuzzy.el.click === 'function') { fuzzy.el.click(); return true }
const legacyItems = Array.prototype.slice.call(document.querySelectorAll('.bt-settings-item'))
const legacyHit = legacyItems.find((e) => !inOurRoot(e) && /模型提供商中心|Model provider hub/.test(textOf(e)))
if (legacyHit && typeof legacyHit.click === 'function') { legacyHit.click(); return true }
return false
}
const openViaHostSlot = (targetId) => {try {if (!hostCtx || !hostCtx.slots || typeof hostCtx.slots.entries !== 'function') return false
const entries = hostCtx.slots.entries('sidebar.settings')
if (!Array.isArray(entries)) return false
for (const entry of entries) {const store = entry && entry.options && entry.options.store
if (!store) continue
const inst = typeof store.create === 'function' ? store.create() : store
const actions = inst && inst.actions
if (!actions) continue
if (typeof actions.openSection === 'function') {actions.openSection(targetId)
return true
}
if (typeof actions.open === 'function') {actions.open()
if (typeof actions.select === 'function') actions.select(targetId)
return true
}}} catch {   }
return false
}
const tryClickSettingsMenuItem = () => {if (isOurSettingsMounted() || isSettingsDialogOpen()) return true
const menuItems = Array.prototype.slice.call(document.querySelectorAll('[role="menuitem"]'))
for (const item of menuItems) {if (!item || inOurRoot(item)) continue
const leafNodes = typeof item.querySelectorAll === 'function'
? Array.prototype.slice.call(item.querySelectorAll('span, div'))
: []
const leafHit = leafNodes.some((n) => (!n.children || n.children.length === 0) && /^(设置|Settings)$/i.test(textOf(n)))
const firstLine = textOf(item).split(/\r?\n/).map((s) => s.trim()).find(Boolean) || ''
if (leafHit || /^(设置|Settings)$/i.test(firstLine)) {if (typeof item.click === 'function') { item.click(); return true }}}
const all = Array.prototype.slice.call(document.querySelectorAll('button, li, span, div'))
const hit = all.find((e) => !inOurRoot(e) && (!e.children || e.children.length === 0) && /^(设置|Settings)$/.test(textOf(e)))
if (!hit) return false
const btn = (typeof hit.closest === 'function' && hit.closest('button, [role="menuitem"]')) || hit.parentElement || hit
if (btn && typeof btn.click === 'function') { btn.click(); return true }
return false
}
const findDirectSettingsTrigger = () => {const nodes = Array.prototype.slice.call(document.querySelectorAll('button[aria-haspopup="dialog"][aria-label="设置"], button[aria-haspopup="dialog"][aria-label="Settings"], button[aria-label="打开设置"], button[aria-label="Open settings"]'
))
return nodes.find((el) => !inOurRoot(el) && !(typeof el.closest === 'function' && el.closest('[role="dialog"]'))) || null
}
const findAccountLauncher = () => {const nodes = Array.prototype.slice.call(document.querySelectorAll(
'.bt-account, button[aria-haspopup="menu"][aria-label*="账户"], button[aria-haspopup="menu"][aria-label*="账号"], button[aria-haspopup="menu"][aria-label*="Account"], [aria-label="账户菜单"], [aria-label="Account menu"], [aria-label="账户"], [aria-label="Account"]'
))
return nodes.find((el) => !inOurRoot(el)) || null
}
const runDomFallback = () => {try {if (isOurSettingsMounted()) { clearPendingOpenTimers(); return }
if (isSettingsDialogOpen()) {clickOurSettingsSection()
;[60, 180, 400].forEach((ms) => scheduleOpenTimer(() => {if (isOurSettingsMounted()) clearPendingOpenTimers()
else clickOurSettingsSection()}, ms))
return
}
const direct = findDirectSettingsTrigger()
if (direct && typeof direct.click === 'function') {direct.click()} else {const acct = findAccountLauncher()
if (acct && typeof acct.click === 'function' && (typeof acct.getAttribute !== 'function' || acct.getAttribute('aria-expanded') !== 'true')) {acct.click()}
;[60, 200, 480].forEach((ms) => scheduleOpenTimer(() => {if (isOurSettingsMounted() || isSettingsDialogOpen()) return
tryClickSettingsMenuItem()}, ms))}
scheduleOpenTimer(() => {if (isOurSettingsMounted() || isSettingsDialogOpen() || document.querySelector('[role="menu"]')) return
if (typeof KeyboardEvent !== 'function') return
const isMac = typeof navigator !== 'undefined' && /mac/i.test(String(navigator.platform || navigator.userAgent || ''))
const ev = new KeyboardEvent('keydown', { key: ',', code: 'Comma', ctrlKey: !isMac, metaKey: isMac, bubbles: true, cancelable: true })
if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') window.dispatchEvent(ev)
else if (typeof document.dispatchEvent === 'function') document.dispatchEvent(ev)}, 220)
;[80, 220, 450, 800, 1300].forEach((ms) => scheduleOpenTimer(() => {if (isOurSettingsMounted()) clearPendingOpenTimers()
else clickOurSettingsSection()}, ms))} catch {   }}
if (isOurSettingsMounted()) return
if (openViaHostSlot(sectionId)) {scheduleOpenTimer(() => {if (!isOurSettingsMounted()) runDomFallback()}, 120)
return
}
runDomFallback()}
const isZh = () => {const l = (document.documentElement.lang || navigator.language || 'zh').toLowerCase()
return l.startsWith('zh')}
const L = (zh, en) => (isZh() ? zh : en)
const tv = (v) => (typeof v === 'function' ? v() : v)
let token = window.__DSH_MODEL_PROVIDERS_TOKEN__ || ''
async function refreshToken () {const r = await fetch('/api-model-providers/token', {method: 'POST',headers: { 'content-type': 'application/json' },body: '{}',credentials: 'same-origin',})
const j = await r.json().catch(() => ({}))
if (j && j.token) token = j.token
}
async function api (method, path, body, retried) {const envelope = { method, path, lang: isZh() ? 'zh' : 'en' }
if (body !== undefined) envelope.body = body
const r = await fetch('/api-model-providers/call', {method: 'POST',headers: { 'content-type': 'application/json', 'x-model-providers-token': token },credentials: 'same-origin',body: JSON.stringify(envelope),})
const j = await r.json().catch(() => ({}))
if (!retried && r.status === 403 && j?.error?.code === 'refused' && j.error.message === 'wrong token') {await refreshToken()
return api(method, path, body, true)}
if (!r.ok || (j && j.error && typeof j.error === 'object')) {const msg = (typeof j?.error === 'string' ? j.error : j?.error?.message) || ('HTTP ' + r.status)
const e = new Error(msg)
e.code = (j && typeof j.error === 'object' && j.error.code) || ''
e.hint = (j && typeof j.error === 'object' && j.error.hint) || ''
throw e
}
return j
}
const dmpSseSubs = new Set()
let dmpSseAbort = null
let dmpSseRunning = false
let dmpSseRetryTimer = null
let dmpSse403Count = 0
function canUseDmpSse () {return typeof window !== 'undefined'
&& typeof fetch === 'function'
&& typeof AbortController !== 'undefined'
&& typeof ReadableStream !== 'undefined'
&& typeof TextDecoder !== 'undefined'
&& typeof setInterval === 'function'
&& !window.__DMP_DISABLE_SSE__
}
function stopDmpSse () {if (dmpSseRetryTimer) { clearTimeout(dmpSseRetryTimer); dmpSseRetryTimer = null }
if (dmpSseAbort) { try { dmpSseAbort.abort() } catch {   } dmpSseAbort = null }
dmpSseRunning = false
dmpSse403Count = 0
}
function startDmpSse () {if (!canUseDmpSse() || dmpSseRunning || dmpSseSubs.size === 0) return
dmpSseRunning = true
let quickRetry = false
const ctrl = new AbortController()
dmpSseAbort = ctrl
fetch('/api-model-providers/events', {method: 'POST',headers: { 'content-type': 'application/json', 'x-model-providers-token': token },credentials: 'same-origin',body: '{}',signal: ctrl.signal,}).then(async (resp) => {if (resp && resp.status === 403) {if (dmpSse403Count < 3) {dmpSse403Count += 1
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
while (dmpSseSubs.size > 0 && !ctrl.signal.aborted) {const { value, done } = await reader.read()
if (done) break
buf += dec.decode(value, { stream: true })
const lines = buf.split(/\r?\n/)
buf = lines.pop() || ''
for (const line of lines) {const t = line.trim()
if (!t.startsWith('data:')) continue
const raw = t.slice(5).trim()
if (!raw) continue
try {const evt = JSON.parse(raw)
if (!evt || !evt.topic || evt.topic === 'connected') continue
for (const sub of Array.from(dmpSseSubs)) {if (!sub.topics || sub.topics.has(evt.topic)) {try { sub.handler(evt) } catch {   }}}} catch {   }}}}).catch(() => {}).finally(() => {if (dmpSseAbort === ctrl) dmpSseAbort = null
dmpSseRunning = false
if (dmpSseSubs.size > 0 && canUseDmpSse()) {if (dmpSseRetryTimer) clearTimeout(dmpSseRetryTimer)
dmpSseRetryTimer = setTimeout(() => {dmpSseRetryTimer = null
if (dmpSseSubs.size > 0) startDmpSse()}, quickRetry ? 250 : 5000)}})}
function subscribeDmpEvents (topics, handler) {if (typeof handler !== 'function') return () => {}
const topicSet = Array.isArray(topics) && topics.length ? new Set(topics) : null
const sub = { topics: topicSet, handler }
dmpSseSubs.add(sub)
if (canUseDmpSse()) startDmpSse()
return () => {dmpSseSubs.delete(sub)
if (dmpSseSubs.size === 0) stopDmpSse()}}
const CSS = `.dmp-root,.dmp-chip-wrap,.dmp-pop,.dmp-modal-backdrop{--dmp-line:rgba(127,127,127,.22);--dmp-dim:rgba(127,127,127,.78);--dmp-bg:transparent;--dmp-card:rgba(127,127,127,.05);--dmp-card-strong:rgba(127,127,127,.09);--dmp-accent:#2563eb;--dmp-ok:#16a34a;--dmp-warn:#d97706;--dmp-bad:#dc2626}.dmp-root{color:inherit;font-size:13px;line-height:1.5;max-width:100%;min-width:0}.dmp-root *{box-sizing:border-box}.dmp-head{display:flex;align-items:center;gap:10px;margin-bottom:12px}.dmp-title{font-size:16px;font-weight:600}.dmp-sub{font-size:12px;color:var(--dmp-dim)}.dmp-grow{flex:1}.dmp-tabs{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid var(--dmp-line);padding-bottom:8px;margin-bottom:12px}.dmp-tab{border:1px solid var(--dmp-line);background:transparent;color:inherit;border-radius:8px;padding:5px 12px;font-size:13px;cursor:pointer;transition:.12s}.dmp-tab:hover{background:var(--dmp-card)}.dmp-tab.on{background:var(--dmp-accent);border-color:var(--dmp-accent);color:#fff}.dmp-chip-wrap{position:relative;display:inline-flex}.dmp-chip{display:inline-flex;align-items:center;gap:3px;border:1px solid var(--dmp-line);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--dmp-dim);white-space:nowrap;background:transparent}.dmp-chip-btn{cursor:pointer;font:inherit}.dmp-chip-btn:hover{background:var(--dmp-card)}.dmp-chip-x{color:var(--dmp-accent);font-weight:600}.dmp-chip-sub{border-color:transparent;background:transparent;color:#9ca3af;padding:1px 6px;gap:4px;font-weight:500}.dmp-chip-sub:hover{background:rgba(127,127,127,.08)}.dmp-chip-orch-plan{border-color:transparent;background:transparent;color:#2563eb}.dmp-chip-orch-exec{border-color:transparent;background:transparent;color:#16a34a}.dmp-chip-orch-warn{border-color:transparent;background:transparent;color:#d97706}.dmp-pop{position:absolute;bottom:26px;right:0;z-index:80;min-width:296px;max-width:360px;background:#fff !important;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 12px 32px rgba(15,23,42,.18);padding:10px;color:#1f2329 !important;font-size:12px;color-scheme:light;opacity:1 !important}.dmp-pop *{color:inherit}.dmp-pop .dmp-seg-btn{border-color:#d1d5db;color:#374151;background:#fff}.dmp-pop .dmp-seg-btn:hover:not([disabled]){background:#f3f4f6;border-color:#93c5fd}.dmp-pop .dmp-seg-btn.on{background:#2563eb;border-color:#2563eb;color:#fff !important;font-weight:600}.dmp-pop .dmp-seg-btn.on.exec{background:#16a34a;border-color:#16a34a;color:#fff !important}.dmp-pop .dmp-switch{background:#d1d5db;border-color:#cbd5e1}.dmp-pop .dmp-switch.on{background:#2563eb;border-color:#2563eb}.dmp-pop .dmp-tag.ok{color:#15803d;border-color:rgba(22,163,74,.35);background:rgba(22,163,74,.1)}.dmp-pop .dmp-tag.warn{color:#b45309;border-color:rgba(217,119,6,.35);background:rgba(217,119,6,.1)}.dmp-pop .dmp-tag.accent{color:#1d4ed8;border-color:rgba(59,130,246,.35);background:rgba(59,130,246,.1)}.dmp-pop .dmp-btn{border-color:#d1d5db;color:#1f2329;background:#fff}.dmp-pop .dmp-btn:hover:not([disabled]){background:#f3f4f6}.dmp-pop .dmp-select{border-color:#d1d5db;color:#1f2329;background:#fff}.dmp-creditcard{background:#fff !important;color:#1f2329 !important}.dmp-pop .dmp-credit-row,.dmp-pop .dmp-credit-foot{border-color:#eef0f3}.dmp-pop .dmp-credit-row:hover{background:#f6f8fa}.dmp-pop .dmp-row-meta,.dmp-pop .dmp-credit-sub,.dmp-pop .dmp-credit-foot{color:#6b7280}.dmp-credit-head{display:flex;align-items:center;gap:6px;padding:2px 4px 8px}.dmp-credit-title{font-size:14px;font-weight:700}.dmp-credit-row{padding:8px 6px;border-top:1px solid #eef0f3;border-radius:6px}.dmp-credit-top{display:flex;align-items:center;gap:6px}.dmp-credit-dot{width:7px;height:7px;border-radius:50%;background:#22c55e;flex:none}.dmp-credit-name{flex:1;min-width:0;font-size:12px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dmp-credit-amt{font-size:14px;font-weight:700;font-variant-numeric:tabular-nums}.dmp-credit-sub{font-size:11px;margin-top:3px;margin-left:13px}.dmp-credit-warn{font-size:11px;color:#d97706 !important;margin:6px 0 0 13px;line-height:1.45}.dmp-credit-foot{padding-top:8px;font-size:11px;border-top:1px solid #eef0f3;margin-top:4px;display:flex;align-items:center;gap:6px}.dmp-section{border:1px solid var(--dmp-line);border-radius:12px;margin:10px 0;background:var(--dmp-card);overflow:hidden}.dmp-section-title{display:flex;align-items:center;gap:8px;padding:9px 12px;font-size:13px;font-weight:600;border-bottom:1px solid var(--dmp-line);flex-wrap:wrap}.dmp-section-body{padding:12px}.dmp-row-meta{font-size:11px;color:var(--dmp-dim)}.dmp-detail-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.dmp-btn{border:1px solid var(--dmp-line);background:transparent;color:inherit;border-radius:7px;padding:4px 10px;font-size:12px;cursor:pointer;white-space:nowrap;transition:.12s}.dmp-btn:hover:not([disabled]){background:var(--dmp-card-strong)}.dmp-btn[disabled]{opacity:.45;cursor:default}.dmp-btn.primary{background:var(--dmp-accent);border-color:var(--dmp-accent);color:#fff}.dmp-btn.primary:hover:not([disabled]){filter:brightness(1.06)}.dmp-btn.danger{color:var(--dmp-bad);border-color:rgba(220,38,38,.45)}.dmp-btn.sm{padding:2px 8px;font-size:11px}.dmp-input,.dmp-select,.dmp-textarea{border:1px solid var(--dmp-line);background:transparent;color:inherit;border-radius:7px;padding:5px 9px;font-size:12px;width:100%;min-width:0}.dmp-input:focus,.dmp-select:focus,.dmp-textarea:focus{outline:none;border-color:var(--dmp-accent)}.dmp-textarea{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;resize:vertical}.dmp-group{margin:6px 0 14px}.dmp-group-title{font-size:12px;font-weight:600;color:var(--dmp-dim);margin:10px 2px 6px}.dmp-row{display:flex;align-items:center;gap:10px;padding:9px 11px;border:1px solid var(--dmp-line);border-radius:10px;margin-bottom:6px;background:var(--dmp-card);transition:.12s}.dmp-row:hover{border-color:rgba(59,130,246,.5)}.dmp-avatar{width:28px;height:28px;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#fff;flex:none;letter-spacing:.02em}.dmp-main{flex:1;min-width:0;cursor:pointer}.dmp-name{font-size:13px;font-weight:600;display:flex;align-items:center;gap:6px;flex-wrap:wrap}.dmp-tags{display:flex;gap:4px;flex-wrap:wrap;margin-top:3px}.dmp-tag{display:inline-flex;align-items:center;gap:3px;font-size:11px;border:1px solid var(--dmp-line);border-radius:5px;padding:0 6px;color:var(--dmp-dim);white-space:nowrap}.dmp-tag.ok{color:var(--dmp-ok);border-color:rgba(22,163,74,.4);background:rgba(22,163,74,.08)}.dmp-tag.warn{color:var(--dmp-warn);border-color:rgba(217,119,6,.4);background:rgba(217,119,6,.08)}.dmp-tag.bad{color:var(--dmp-bad);border-color:rgba(220,38,38,.4);background:rgba(220,38,38,.08)}.dmp-tag.accent{color:var(--dmp-accent);border-color:rgba(59,130,246,.45);background:rgba(59,130,246,.08)}.dmp-meta{font-size:11.5px;color:var(--dmp-dim);margin-top:3px;display:flex;gap:10px;flex-wrap:wrap}.dmp-switch{width:36px;height:20px;border-radius:10px;border:1px solid var(--dmp-line);background:rgba(127,127,127,.22);position:relative;cursor:pointer;flex:none;transition:.15s}.dmp-switch::after{content:'';position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;transition:.15s;box-shadow:0 1px 2px rgba(0,0,0,.2)}.dmp-switch.on{background:var(--dmp-accent);border-color:var(--dmp-accent)}.dmp-switch.on::after{left:18px}.dmp-empty{padding:22px;text-align:center;color:var(--dmp-dim);font-size:12px}.dmp-note{font-size:11.5px;color:var(--dmp-dim);margin:6px 0;line-height:1.5}.dmp-alert{padding:8px 10px;border-radius:8px;font-size:12px;margin:8px 0;border:1px solid var(--dmp-line);background:var(--dmp-card)}.dmp-alert.ok{border-color:rgba(22,163,74,.4);background:rgba(22,163,74,.08);color:var(--dmp-ok)}.dmp-alert.err{border-color:rgba(220,38,38,.4);background:rgba(220,38,38,.08);color:var(--dmp-bad)}.dmp-alert.warn{border-color:rgba(217,119,6,.4);background:rgba(217,119,6,.08);color:var(--dmp-warn)}.dmp-table{width:100%;border-collapse:collapse;font-size:12px}.dmp-table th{text-align:left;font-weight:500;color:var(--dmp-dim);padding:6px 6px;border-bottom:1px solid var(--dmp-line);white-space:nowrap}.dmp-table td{padding:6px 6px;border-bottom:1px solid rgba(127,127,127,.12);vertical-align:middle}[data-dmp-widen="dialog"]{width:min(1180px,94vw) !important;max-width:min(1180px,94vw) !important;height:min(860px,90vh) !important;max-height:min(860px,90vh) !important}[data-dmp-widen="content"]{max-width:100% !important;min-width:0 !important}.dmp-root.dmp-wide .dmp-scroll{max-height:min(56vh,540px)}.dmp-table tr:hover td{background:var(--dmp-card)}.dmp-num{font-variant-numeric:tabular-nums}.dmp-detail{border:1px solid var(--dmp-line);border-radius:12px;padding:12px}.dmp-field{display:flex;align-items:center;gap:8px;margin:6px 0}.dmp-field label{width:96px;color:var(--dmp-dim);font-size:12px;flex:none}.dmp-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:8px;margin:8px 0}.dmp-stat{border:1px solid var(--dmp-line);border-radius:10px;padding:10px;background:var(--dmp-card);display:flex;flex-direction:column;gap:4px}.dmp-stat b{font-size:15px;display:block}.dmp-stat span{font-size:11px;color:var(--dmp-dim)}.dmp-bar{height:6px;border-radius:3px;background:rgba(127,127,127,.2);overflow:hidden;margin-top:4px}.dmp-bar>i{display:block;height:100%;background:var(--dmp-accent)}.dmp-inline{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.dmp-scroll{max-height:360px;overflow:auto}.dmp-pre{font-size:11px;background:rgba(127,127,127,.08);border-radius:8px;padding:8px;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}.dmp-feat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px 14px}.dmp-feat-item{display:flex;flex-direction:column;gap:2px;min-width:0}.dmp-feat-label{font-size:11px;color:var(--dmp-dim)}.dmp-feat-value{font-size:13.5px;font-weight:600;overflow-wrap:anywhere}.dmp-region-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:8px;margin:8px 0 10px}.dmp-region-card{border:1px solid var(--dmp-line);border-radius:9px;padding:8px 10px;background:var(--dmp-bg);display:flex;flex-direction:column;gap:3px}.dmp-acct-list{display:flex;flex-direction:column;gap:6px;margin-top:8px}.dmp-acct-item{display:flex;align-items:center;gap:8px;padding:7px 10px;border:1px solid var(--dmp-line);border-radius:9px;background:var(--dmp-bg)}.dmp-acct-item.active{border-color:rgba(59,130,246,.55);background:rgba(59,130,246,.05)}.dmp-dot{width:8px;height:8px;border-radius:50%;flex:none;background:#22c55e}.dmp-dot.err{background:var(--dmp-bad)}.dmp-account-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,285px),1fr));gap:12px}.dmp-slot-card{min-width:0;border:1px solid var(--dmp-line);border-radius:11px;padding:12px;background:var(--dmp-bg);display:flex;flex-direction:column;gap:8px;transition:.15s}.dmp-slot-card.active{border-color:rgba(59,130,246,.65);box-shadow:0 0 0 1px rgba(59,130,246,.18) inset;background:rgba(59,130,246,.035)}.dmp-slot-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.dmp-slot-rows{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:5px 12px;margin:0;font-size:12px}.dmp-slot-rows dt{color:var(--dmp-dim)}.dmp-slot-rows dd{margin:0;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}.dmp-slot-drawer{border-top:1px dashed var(--dmp-line);padding-top:10px;display:grid;gap:8px}.dmp-slot-drawer label{display:grid;gap:4px;font-size:11.5px;color:var(--dmp-dim)}.dmp-secret-row{display:flex;gap:6px;align-items:center}.dmp-oauth-box{border:1px solid rgba(59,130,246,.45);background:rgba(59,130,246,.06);border-radius:10px;padding:10px 12px;margin-top:10px;display:grid;gap:8px}.dmp-code-pill{display:inline-flex;align-items:center;gap:8px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:16px;font-weight:700;letter-spacing:.12em;padding:4px 10px;border-radius:8px;border:1px solid rgba(59,130,246,.4);background:rgba(255,255,255,.7);color:#1e3a8a}.dmp-gw-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border:1px solid var(--dmp-line);border-radius:10px;padding:10px 12px;margin-top:10px;background:var(--dmp-card)}.dmp-modal-backdrop{position:fixed;inset:0;background:rgba(15,23,42,.48);z-index:12000;display:flex;align-items:center;justify-content:center;padding:16px}.dmp-modal-card{width:min(640px,96vw);max-height:88vh;overflow:auto;background:#fff;color:#1f2329;border:1px solid #e5e7eb;border-radius:14px;padding:16px 18px;box-shadow:0 20px 60px rgba(0,0,0,.35);color-scheme:light}.dmp-modal-card .dmp-input,.dmp-modal-card .dmp-select,.dmp-modal-card .dmp-textarea{border-color:#d1d5db;color:#1f2329;background:#fff}.dmp-modal-card .dmp-btn{border-color:#d1d5db;color:#1f2329}.dmp-modal-card .dmp-btn.primary{color:#fff;border-color:#3b82f6}.dmp-range{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}.dmp-range-btn{padding:6px 14px;border-radius:999px;border:1px solid var(--dmp-line);background:transparent;color:inherit;font-size:13px;cursor:pointer}.dmp-range-btn.on{background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,#1f2329);box-shadow:0 1px 3px rgba(0,0,0,.1);font-weight:600}.dmp-quota{border:1px solid var(--dmp-line);border-radius:12px;padding:14px 16px;margin-bottom:12px}.dmp-quota-title{font-size:12px;color:var(--dmp-dim);margin-bottom:4px}.dmp-quota-name{font-size:15px;font-weight:600}.dmp-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));border:1px solid var(--dmp-line);border-radius:12px;overflow:hidden;margin-bottom:12px}.dmp-metric{padding:14px 16px;border-right:1px solid var(--dmp-line)}.dmp-metric:last-child{border-right:none}.dmp-metric-label{font-size:12px;color:var(--dmp-dim);margin-bottom:6px}.dmp-metric-value{font-size:24px;font-weight:700;line-height:1.15;font-variant-numeric:tabular-nums}.dmp-metric-unit{font-size:12px;color:var(--dmp-dim);margin-left:4px;font-weight:400}.dmp-chart{border:1px solid var(--dmp-line);border-radius:12px;padding:14px 16px}.dmp-chart-head{display:flex;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap}.dmp-chart-scroll{overflow-x:auto;padding-bottom:6px}.dmp-chart-bars{display:flex;align-items:flex-end;gap:6px;height:184px;min-width:100%}.dmp-chart-col{flex:1 0 36px;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:4px;cursor:pointer;padding:2px 2px 0;border-radius:6px;transition:.12s}.dmp-chart-col.week{flex:1 0 68px}.dmp-chart-col:hover{background:rgba(59,130,246,.08)}.dmp-chart-col.selected{background:rgba(59,130,246,.14);outline:1px solid rgba(59,130,246,.45)}.dmp-chart-col.selected .dmp-chart-bar{opacity:1;filter:brightness(1.08)}.dmp-chart-bar{width:100%;max-width:28px;background:var(--dmp-accent);opacity:.82;border-radius:3px 3px 0 0;transition:.15s}.dmp-chart-bar.zero{opacity:.22;background:var(--dmp-dim)}.dmp-chart-bar:hover{opacity:1}.dmp-chart-x{font-size:10.5px;color:var(--dmp-dim);white-space:nowrap}.dmp-bucket-detail{margin-top:10px;padding:10px 12px;border:1px solid rgba(59,130,246,.35);border-radius:9px;background:rgba(59,130,246,.05);display:flex;flex-direction:column;gap:6px}.dmp-date-input{border:1px solid var(--dmp-line);background:transparent;color:inherit;border-radius:7px;padding:3px 8px;font-size:12px}.dmp-legend{display:flex;gap:14px;flex-wrap:wrap;margin-top:10px;font-size:12px;color:var(--dmp-dim)}.dmp-legend-item{display:flex;align-items:center;gap:6px}.dmp-legend-dot{width:8px;height:8px;border-radius:50%}.dmp-section.dmp-overflow-visible{overflow:visible}.dmp-section.dmp-overflow-visible>.dmp-section-title{border-radius:12px 12px 0 0}.dmp-orch-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:12px;align-items:stretch}.dmp-orch-card{border:1px solid var(--dmp-line);border-radius:11px;padding:12px;background:var(--dmp-bg);display:flex;flex-direction:column;gap:10px;min-width:0}.dmp-orch-card.plan{border-top:3px solid var(--dmp-accent)}.dmp-orch-card.exec{border-top:3px solid var(--dmp-ok)}.dmp-orch-card-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.dmp-orch-rec-bar{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));gap:8px;margin-bottom:10px}.dmp-orch-rec-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px}.dmp-orch-rec{border:1px solid var(--dmp-line);border-radius:9px;padding:8px 10px;background:var(--dmp-bg);text-align:left;cursor:pointer;color:inherit;display:flex;flex-direction:column;gap:3px;transition:.12s;min-width:0}.dmp-orch-rec:hover:not([disabled]){border-color:var(--dmp-accent);background:rgba(59,130,246,.05)}.dmp-orch-rec.active{border-color:var(--dmp-accent);background:rgba(59,130,246,.08)}.dmp-orch-rec[disabled]{opacity:.5;cursor:default}.dmp-orch-rec-top{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;flex-wrap:wrap}.dmp-orch-rec-idx{font-size:10px;font-weight:500;color:var(--dmp-dim);padding:0 5px;border-radius:999px;border:1px solid var(--dmp-line);line-height:1.5}.dmp-orch-rec-pair{font-size:11px;color:var(--dmp-dim);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;white-space:normal;line-height:1.4;word-break:break-word}.dmp-combo{position:relative;width:100%;min-width:0}.dmp-combo-btn{display:flex;align-items:center;gap:6px;width:100%;min-width:0;border:1px solid var(--dmp-line);border-radius:7px;padding:6px 9px;background:transparent;color:inherit;font-size:12px;cursor:pointer;text-align:left;transition:.12s}.dmp-combo-btn:hover:not([disabled]){border-color:rgba(59,130,246,.55)}.dmp-combo-btn[disabled]{opacity:.48;cursor:default}.dmp-combo-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dmp-combo-menu{position:absolute;top:calc(100% + 4px);left:0;right:0;z-index:70;border:1px solid var(--dmp-line);border-radius:10px;background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,#1f2329);box-shadow:0 12px 32px rgba(15,23,42,.22);overflow:hidden}.dmp-combo-search{display:flex;align-items:center;gap:6px;padding:7px 8px;border-bottom:1px solid var(--dmp-line)}.dmp-combo-list{max-height:240px;overflow-y:auto;padding:4px}.dmp-combo-item{display:flex;align-items:center;gap:6px;width:100%;border:0;background:transparent;color:inherit;border-radius:7px;padding:6px 8px;font-size:12px;cursor:pointer;text-align:left}.dmp-combo-item:hover{background:rgba(59,130,246,.08)}.dmp-combo-item.on{background:rgba(59,130,246,.14);font-weight:600}.dmp-combo-item-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}.dmp-combo-item-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dmp-combo-item-id{font-size:10.5px;color:var(--dmp-dim);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dmp-seg-group{display:flex;flex-wrap:wrap;gap:4px}.dmp-seg-btn{border:1px solid var(--dmp-line);background:transparent;color:inherit;border-radius:7px;padding:4px 9px;font-size:11.5px;cursor:pointer;transition:.12s;line-height:1.25}.dmp-seg-btn:hover:not([disabled]){background:var(--dmp-card-strong);border-color:rgba(59,130,246,.45)}.dmp-seg-btn[disabled]{opacity:.45;cursor:default}.dmp-seg-btn.on{background:var(--dmp-accent);border-color:var(--dmp-accent);color:#fff;font-weight:600}.dmp-seg-btn.on.exec{background:var(--dmp-ok);border-color:var(--dmp-ok);color:#fff}.dmp-pop-left{left:0;right:auto}.dmp-sticky-save{position:sticky;bottom:0;z-index:25;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 12px;margin-top:10px;border:1px solid var(--dmp-line);border-radius:10px;background:var(--dsw-alias-bg-elevated,#fff);box-shadow:0 -4px 16px rgba(15,23,42,.08)}.dmp-sticky-save.dirty{border-color:rgba(217,119,6,.55);box-shadow:0 -4px 18px rgba(217,119,6,.16)}.dmp-chip-dot{width:6px;height:6px;border-radius:50%;flex:none;background:currentColor;opacity:.65}.dmp-chip-orch-plan .dmp-chip-dot,.dmp-chip-orch-exec .dmp-chip-dot,.dmp-chip-orch-warn .dmp-chip-dot{opacity:1}.dmp-orch-pipe{display:grid;grid-template-columns:1fr auto 1fr;gap:6px;align-items:stretch;margin:6px 0}.dmp-orch-pipe-box{border:1px solid #e5e7eb;border-radius:8px;padding:6px 8px;background:#f8fafc;min-width:0;display:flex;flex-direction:column;gap:2px}.dmp-orch-pipe-box.plan.now{border-color:#3b82f6;background:rgba(59,130,246,.08)}.dmp-orch-pipe-box.exec.now{border-color:#16a34a;background:rgba(22,163,74,.08)}.dmp-orch-pipe-role{font-size:10.5px;font-weight:700;color:#6b7280}.dmp-orch-pipe-box.plan.now .dmp-orch-pipe-role{color:#2563eb}.dmp-orch-pipe-box.exec.now .dmp-orch-pipe-role{color:#15803d}.dmp-orch-pipe-model{font-size:11.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dmp-orch-pipe-meta{font-size:10.5px;color:#6b7280;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dmp-orch-pipe-arrow{display:flex;align-items:center;color:#9ca3af;font-weight:700;font-size:12px}.dmp-term{display:inline-flex;align-items:center;gap:3px;cursor:help;border-bottom:1px dashed rgba(59,130,246,.55);transition:color .12s}.dmp-term:hover{color:var(--dmp-accent)}.dmp-term-q{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border-radius:999px;font-size:10px;font-weight:700;line-height:1;border:1px solid rgba(59,130,246,.45);color:var(--dmp-accent);background:rgba(59,130,246,.08);flex:none;cursor:pointer}.dmp-seg-btn .dmp-term-q{margin-left:4px;vertical-align:middle}.dmp-seg-btn.on .dmp-term-q{border-color:rgba(255,255,255,.65);color:#fff;background:rgba(255,255,255,.18)}.dmp-tip-card{position:fixed;z-index:12500;width:min(340px,calc(100vw - 24px));padding:11px 13px;border-radius:11px;border:1px solid var(--dmp-line);background:var(--dsw-alias-bg-elevated,#fff);color:var(--dsw-alias-label-primary,#1f2329);box-shadow:0 14px 36px rgba(15,23,42,.24);font-size:12px;line-height:1.55;display:grid;gap:6px;text-align:left}.dmp-tip-head{display:flex;align-items:center;gap:6px;font-weight:700;font-size:12.5px}.dmp-tip-close{border:0;background:transparent;color:var(--dmp-dim);cursor:pointer;font-size:14px;line-height:1;padding:0 4px}.dmp-tip-advice{font-size:11.5px;padding:6px 8px;border-radius:7px;background:rgba(59,130,246,.07);color:inherit}.dmp-occ-bar{display:flex;height:12px;border-radius:999px;overflow:hidden;background:rgba(127,127,127,.14);border:1px solid var(--dmp-line)}.dmp-occ-seg{height:100%;min-width:2px;transition:width .2s ease}.dmp-occ-legend{display:flex;flex-wrap:wrap;gap:8px 14px;font-size:11.5px}.dmp-occ-dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;vertical-align:middle}.dmp-rec-item{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--dmp-line);border-radius:9px;background:var(--dmp-bg)}`
function ensureCss () {try {if (typeof document === 'undefined') return
if (!document.getElementById('dmp-css')) {const st = document.createElement('style')
st.id = 'dmp-css'
st.textContent = CSS
document.head.appendChild(st)}
const stale = document.getElementById('dmp-css2')
if (stale && stale.parentNode) stale.parentNode.removeChild(stale)} catch {   }}
ensureCss()
const fmt = (n) => (n === null || n === undefined || n === '' || !Number.isFinite(Number(n)) ? '—' : Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 }))
const fmtTokens = (n) => {const v = Number(n || 0)
if (v >= 1e8) return (v / 1e8).toFixed(2) + (isZh() ? ' 亿' : '00M')
if (v >= 1e4) return (v / 1e4).toFixed(1) + (isZh() ? ' 万' : '0K')
return String(Math.round(v))}
const fmtCtx = (n) => {const v = Number(n || 0)
if (!v) return '—'
if (v >= 1e6) return (v / 1e6).toFixed(v % 1e6 === 0 ? 0 : 1) + 'M'
if (v >= 1000) return Math.round(v / 1000) + 'K'
return String(v)}
const fmtTime = (t) => {if (!t) return '—'
const d = new Date(t)
return Number.isNaN(d.getTime()) ? String(t) : d.toLocaleString()}
const normRegion = (r) => {const s = String(r || '').toLowerCase()
if (s === 'ai' || s === 'global' || s === 'intl') return 'global'
if (s === 'cn' || s === 'china') return 'cn'
return 'unknown'
}
const regionLabel = (r) => {const k = normRegion(r)
return k === 'global' ? L('国际', 'Global') : k === 'cn' ? L('国内', 'China') : L('未知', 'Unknown')}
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
const WEB_LOGIN = {trae: {
url: 'https://www.trae.cn', method: 'manual_token', title: 'Trae',
hasRegion: true, regions: [['cn', () => L('国内站 (trae.cn)', 'China (trae.cn)')], ['ai', () => L('国际站 (trae.ai)', 'Global (trae.ai)')]],
hint: () => L('登录后在开发者工具 Network 任选一个 api 请求，复制 Authorization 头（或 Local Storage 的 accessToken，JWT 以 eyJ 开头）。', 'After signing in, copy the Authorization header from an api request in DevTools → Network.'),fields: [{ key: 'accessToken', label: 'Access Token / JWT', secret: true, multiline: true },
{ key: 'deviceId', label: () => L('设备 ID（可选，签到用）', 'Device ID (optional)'), optional: true },],},workbuddy: {
url: 'https://www.workbuddy.cn', method: 'manual_token', title: 'WorkBuddy',
hasRegion: true, regions: [['cn', () => L('国内站', 'China')], ['global', () => L('国际站', 'Global')]],hint: () => L('登录后在开发者工具里复制令牌。', 'Sign in, then copy the token from DevTools.'),fields: [{ key: 'token', label: 'Token', secret: true, multiline: true }],},codearts: {
url: 'https://codearts.huaweicloud.com', method: 'manual_aks', title: 'CodeArts',
hint: () => L('登录码道/华为云后，在「我的凭证 → 访问密钥」新建 AK/SK 填入；临时凭证可同时填 Security Token。', 'Sign in to CodeArts/Huawei Cloud and create AK/SK under My Credentials → Access Keys.'),fields: [{ key: 'accessKeyId', label: 'Access Key ID' },{ key: 'secretAccessKey', label: 'Secret Access Key', secret: true },
{ key: 'token', label: () => L('Security Token（可选）', 'Security Token (optional)'), secret: true, multiline: true, optional: true },],},qoder: {
url: 'https://qoder.com', method: 'manual_pat', title: 'Qoder',
hasRegion: true, regions: [['cn', () => L('中国区', 'China')], ['global', () => L('国际区', 'Global')]],hint: () => L('登录后在 Qoder 账号设置中生成 Personal Access Token（PAT）填入。', 'Sign in and generate a Personal Access Token (PAT) in Qoder settings.'),fields: [{ key: 'pat', label: 'PAT', secret: true, multiline: true }],},
officeace: {
url: 'https://officeclaw.huaweicloud.com', method: 'manual_cookie', title: () => L('果办', 'OfficeAce'),
hint: () => L('登录果办后，在开发者工具 Network 任一请求里复制 Cookie 整串。', 'Sign in to OfficeAce, then copy the full Cookie header from DevTools → Network.'),fields: [{ key: 'cookie', label: 'Cookie', secret: true, multiline: true }],},doubao: {
url: 'https://www.doubao.com', method: 'manual_cookie', cookieName: 'sessionid', title: () => L('豆包', 'Doubao'),
hint: () => L('登录豆包网页后，开发者工具 Application → Cookies 复制整串（含 sessionid）。', 'Sign in to Doubao and copy the full Cookie string including sessionid.'),fields: [{ key: 'cookie', label: 'Cookie', secret: true, multiline: true }],},xiaohuanxiong: {
url: 'https://www.xiaohuanxiong.com', method: 'slot1', cookieName: 'xhx_token', title: () => L('商汤小浣熊', 'Raccoon'),
hint: () => L('登录小浣熊网页后，Cookies 中复制 xhx_token（eyJ 开头，30 天有效、到期需重新复制）。', 'Sign in to SenseChat Raccoon and copy xhx_token from Cookies (valid 30 days).'),fields: [{ key: 'token', label: 'xhx_token', secret: true, multiline: true }],},meoo: {
url: 'https://meoo.com', method: 'manual_token', title: '秒悟 Meoo',
hint: () => L('可粘贴 meoo Access Token、meoo_ak_ 开放平台密钥，或项目 meoo_project_service_v1.* 密钥（后者可直连 OpenAI 兼容对话端点，支持 Qwen/Kimi/DeepSeek/GLM/MiniMax）。', 'Paste a meoo Access Token, a meoo_ak_ OpenAPI key, or a project meoo_project_service_v1.* key (the latter enables the OpenAI-compatible chat endpoint with Qwen/Kimi/DeepSeek/GLM/MiniMax).'),
fields: [{ key: 'token', label: 'Access Token / API Key', secret: true, multiline: true },
{ key: 'baseUrl', label: () => L('官方地址（可选，默认 https://meoo.com）', 'Official base URL (optional)'), optional: true, placeholder: 'https://meoo.com' },
],},qwenwork: {
url: 'https://qwenwork.cn', method: 'manual_token', title: '千问办公',
hint: () => L('登录千问办公控制台后获取 Access Token 粘贴。', 'Sign in to QwenWork console and paste its Access Token.'),fields: [{ key: 'token', label: 'Access Token', secret: true, multiline: true },
{ key: 'apiOrigin', label: () => L('API 地址（可选，默认 https://gateway.qwenwork.cn）', 'API Origin (optional)'), optional: true, placeholder: 'https://gateway.qwenwork.cn' },
{ key: 'deviceId', label: () => L('设备 ID（可选）', 'Device ID (optional)'), optional: true },],},lobsterai: {
url: 'https://lobsterai.youdao.com', method: 'manual_token', title: '网易有道龙虾',
hint: () => L('可直接点「直接读取」读取本机 LobsterAI 桌面端（lobsterai.sqlite）登录态，或打开官网登录后粘贴 accessToken（及可选 refreshToken）。', 'Click Direct read for local lobsterai.sqlite, or paste accessToken and optional refreshToken.'),fields: [{ key: 'token', label: 'Access Token', secret: true, multiline: true },
{ key: 'refreshToken', label: () => L('Refresh Token（可选）', 'Refresh Token (optional)'), secret: true, optional: true, multiline: true },
{ key: 'apiOrigin', label: () => L('API 地址（可选，默认 https://lobsterai-server.youdao.com）', 'API Origin (optional)'), optional: true, placeholder: 'https://lobsterai-server.youdao.com' },
],},}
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
const SWITCH_REASON_TEXT = {manual: () => L('手动切换', 'Manual switch'),'auto:401': () => L('鉴权失败自动切换', 'Auto-switched on auth failure'),'auto:quota': () => L('额度不足自动切换', 'Auto-switched on quota limit'),}
const EXTERNAL_CHANNEL_MATCH = {trae: /trae/i,workbuddy: /workbuddy|codebuddy/i,codearts: /codearts|码道/i,qoder: /qoder/i,qwenwork: /qwenwork|千问办公/i,lobsterai: /lobsterai|有道龙虾|网易龙虾/i,doubao: /doubao|豆包/i,officeace: /officeace|果办/i,meoo: /meoo|秒悟/i,}
function findExternalChannelSettingsItem (channelId) {try {const re = EXTERNAL_CHANNEL_MATCH[channelId]
if (!re || typeof document === 'undefined') return null
const items = Array.prototype.slice.call(document.querySelectorAll('.bt-settings-item'))
return items.find((el) => {const text = String(el.innerText || '').trim()
if (!text || /模型提供商中心|Model provider hub/i.test(text)) return false
return re.test(text)}) || null
} catch {return null
}}
function modelsFromChannel (payload) {const list = []
const walk = (node, hint) => {if (!node) return
if (Array.isArray(node)) { node.forEach((n) => walk(n, hint)); return }
if (typeof node !== 'object') return
const nextHint = node.region
? normRegion(node.region)
: node.platform === 'officeace'
? 'cn'
: (hint || 'cn')
if (Array.isArray(node.models)) {for (const m of node.models) {list.push({ ...m, region: normRegion(m.region || nextHint) })}}
if (Array.isArray(node.platforms)) {node.platforms.forEach((p) => walk(p, p.region ? normRegion(p.region) : (p.platform === 'officeace' ? 'cn' : nextHint)))}
if (node.data) walk(node.data, nextHint)}
walk(payload, null)
const seen = new Set()
const out = []
for (const m of list) {const id = m.id || m.name || m.model
if (!id) continue
const reg = normRegion(m.region)
const dedupeKey = reg + '::' + String(id)
if (seen.has(dedupeKey)) continue
seen.add(dedupeKey)
out.push({id: String(id),name: m.name || String(id),contextWindow: m.contextWindow || m.context || m.maxTokens || 0,maxOutputTokens: m.maxOutputTokens || 0,creditMultiplier: m.creditMultiplier || m.multiplier || 0,creditDisplay: m.creditDisplay || '',reasoning: !!(m.reasoning || m.thinking),
multimodal: !!(m.multimodal || m.vision),toolCall: !!m.toolCall,textCap: !!m.textCap,fastMode: !!m.fastMode,paid: typeof m.paid === 'boolean' ? m.paid : null,group: m.group || '',desc: m.desc || '',health: m.health || null,region: reg === 'unknown' ? 'cn' : reg,})}
return out
}
function channelCredit (payload) {let total = 0
let found = false
const add = (v) => { if (typeof v === 'number' && Number.isFinite(v)) { total += v; found = true } }
const take = (c) => {if (!c || typeof c !== 'object') return
if (typeof c.remain === 'number') return add(c.remain)
if (typeof c.available === 'number') return add(c.available)
if (typeof c.balance === 'number') return add(c.balance)
if (typeof c.remaining === 'number') return add(c.remaining)
if (typeof c.total === 'number') return add(c.total)
if (c.total && typeof c.total === 'object') {if (typeof c.total.remain === 'number') return add(c.total.remain)
if (typeof c.total.total === 'number') return add(c.total.total)}}
const walk = (n) => {if (!n || typeof n !== 'object') return
if (Array.isArray(n)) { n.forEach(walk); return }
take(n.credits || n.credit)
if (n.data) walk(n.data)
if (n.platforms) walk(n.platforms)}
walk(payload)
return found ? Math.round(total * 100) / 100 : null
}
function formatExpiryShort (expMs) {if (!expMs || !Number.isFinite(expMs)) return ''
const d = new Date(expMs)
const p2 = (n) => String(n).padStart(2, '0')
const dateStr = `${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
const diffMs = expMs - Date.now()
if (diffMs <= 0) return L(`${dateStr}（已到期）`, `${dateStr} (expired)`)
const hours = diffMs / 3600000
if (hours < 1) {const mins = Math.max(1, Math.round(diffMs / 60000))
return L(`${dateStr}（剩 ${mins} 分钟）`, `${dateStr} (${mins}m left)`)
}
if (hours < 48) return L(`${dateStr}（剩 ${Math.round(hours * 10) / 10} 小时）`, `${dateStr} (${Math.round(hours * 10) / 10}h left)`)
const days = Math.round((hours / 24) * 10) / 10
return L(`${dateStr}（剩 ${days} 天）`, `${dateStr} (${days}d left)`)
}
function channelCreditExpiry (acctPayload, fallbackCredits) {const now = Date.now()
const pkgs = []
const nodeFallbacks = []
const dayKey = (ms) => {const d = new Date(ms)
return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}
const parseMs = (v) => {if (typeof v === 'number' && Number.isFinite(v) && v > 1e12) return v
if (typeof v === 'string' && v.trim()) {const t = Date.parse(v)
if (Number.isFinite(t) && t > 0) return t
}
return 0
}
const collectNode = (node, regionLabel) => {if (!node || typeof node !== 'object') return
if (node.status && node.status !== 'signed-in') return
const c = node.credits && typeof node.credits === 'object' ? node.credits : null
if (!c) return
const rawPkgs = Array.isArray(c.packages) ? c.packages : []
let gotPkg = false
for (const p of rawPkgs) {if (!p || typeof p !== 'object') continue
const rem = Number(p.remain ?? p.remaining)
const expMs = parseMs(p.expiresAtMs ?? p.expiry ?? p.expiresAt)
if (!Number.isFinite(rem) || rem <= 0 || !expMs || expMs <= now) continue
gotPkg = true
pkgs.push({name: String(p.packageName || p.name || (p.monthly ? L('月度积分', 'Monthly credits') : L('积分包', 'Credits'))),remain: Math.round(rem * 100) / 100,expiresAtMs: expMs,region: regionLabel || '',})}
if (!gotPkg) {const totalObj = c.total && typeof c.total === 'object' ? c.total : null
const expAmt = Number(c.expiring ?? totalObj?.expiring ?? c.expiringSoon)
const expMs = parseMs(c.periodEnd ?? c.expiresAt ?? c.expiry ?? node.periodEnd ?? node.expiresAt)
const hasAmt = Number.isFinite(expAmt) && expAmt > 0
if (hasAmt || (expMs && expMs > now)) {nodeFallbacks.push({amount: hasAmt ? Math.round(expAmt * 100) / 100 : null,expiresAtMs: (expMs && expMs > now) ? expMs : 0,region: regionLabel || '',})}}}
const root = (acctPayload && typeof acctPayload === 'object' && !Array.isArray(acctPayload) && acctPayload.data && typeof acctPayload.data === 'object')
? acctPayload.data
: acctPayload
if (Array.isArray(root)) {for (const item of root) {if (item && typeof item === 'object') collectNode(item.data || item, item.region || '')}} else if (Array.isArray(root?.platforms)) {for (const item of root.platforms) collectNode(item, item?.region || '')} else if (root?.regions && typeof root.regions === 'object') {
for (const [reg, item] of Object.entries(root.regions)) {if (item && typeof item === 'object') collectNode(item.data || item, reg)}} else if (root && typeof root === 'object') {collectNode(root, '')}
if (!pkgs.length && !nodeFallbacks.length && fallbackCredits && typeof fallbackCredits === 'object') {collectNode({ status: 'signed-in', credits: fallbackCredits }, '')}
if (pkgs.length) {pkgs.sort((a, b) => a.expiresAtMs - b.expiresAtMs)
const earliestMs = pkgs[0].expiresAtMs
const earliestDay = dayKey(earliestMs)
let amt = 0
for (const p of pkgs) {if (dayKey(p.expiresAtMs) === earliestDay) amt += p.remain
}
const hoursLeft = (earliestMs - now) / 3600000
const tooltip = pkgs.slice(0, 6).map((p) => `${p.region ? '[' + p.region + '] ' : ''}${p.name}: ${fmt(p.remain)} · ${formatExpiryShort(p.expiresAtMs)}`).join('\n')
return {amount: Math.round(amt * 100) / 100,expiryMs: earliestMs,hoursLeft,tooltip,packages: pkgs.slice(0, 6),}}
if (nodeFallbacks.length) {nodeFallbacks.sort((a, b) => (a.expiresAtMs || Infinity) - (b.expiresAtMs || Infinity))
const first = nodeFallbacks[0]
const hoursLeft = first.expiresAtMs ? (first.expiresAtMs - now) / 3600000 : null
return {amount: first.amount,expiryMs: first.expiresAtMs || 0,hoursLeft,tooltip: first.expiryMs ? formatExpiryShort(first.expiresAtMs) : '',packages: [],}}
return null
}
function channelRegionsSummary (payload) {const out = []
const arr = Array.isArray(payload?.data) ? payload.data : (Array.isArray(payload) ? payload : [])
for (const item of arr) {if (!item || typeof item !== 'object' || !item.region) continue
const d = item.data || null
out.push({region: item.region,signedIn: !!(d && d.status === 'signed-in'),accountName: d?.accountName || '',models: Array.isArray(d?.models) ? d.models.length : 0,credits: channelCredit(d),checkedIn: d?.checkin ? (d.checkin.checkedIn ?? d.checkin.todayCheckedIn ?? (d.checkIn?.claimable === false)) : null,
error: item.error || '',})}
return out
}
function channelAccounts (payload) {const out = []
const push = (a, region) => {if (!a || typeof a !== 'object') return
const id = a.id || a.accountId || a.userId || a.accountName || a.userName
if (!id) return
const rawCredit = typeof a.total === 'number' ? a.total
: (typeof a.available === 'number' ? a.available
: (typeof a.generalAvailable === 'number' ? a.generalAvailable + (Number(a.workAvailable) || 0)
: (typeof a.credits === 'number' ? a.credits : null)))
out.push({id: String(id),name: a.accountName || a.userName || a.label || String(id),credit: rawCredit !== null && Number.isFinite(rawCredit) ? Math.round(rawCredit * 100) / 100 : null,region: a.region || region || '',active: typeof a.selected === 'boolean' ? a.selected : a.active === true,
hasExplicitSel: typeof a.selected === 'boolean',primaryActive: a.primaryActive === true,fromManual: a.fromManual === true,sourceSlot: a.sourceSlot || '',status: a.error ? 'error' : 'ok',error: a.error || '',
unfreezeUrl: typeof a.unfreezeUrl === 'string' && /^https:\/\//.test(a.unfreezeUrl) ? a.unfreezeUrl : '',
})}
const walk = (n, region) => {if (!n || typeof n !== 'object') return
if (Array.isArray(n)) { n.forEach((x) => walk(x, region)); return }
const r = n.region || region
if (Array.isArray(n.accounts)) n.accounts.forEach((a) => push(a, r))
else if (n.accountName && typeof n.accountName === 'string') push({ accountName: n.accountName, id: n.accountName, region: r, active: true }, r)
if (Array.isArray(n.platforms)) n.platforms.forEach((p) => walk(p, p.region || (p.platform === 'officeace' ? 'cn' : r)))
if (n.data) walk(n.data, r)}
walk(payload, '')
const seen = new Set()
const deduped = out.filter((a) => {const key = (a.region || '') + '::' + a.id
if (seen.has(key)) return false
seen.add(key)
return true
})
if (deduped.some((a) => a.hasExplicitSel)) {return deduped
}
if (deduped.some((a) => a.primaryActive === true)) {for (const a of deduped) a.active = a.primaryActive === true
} else {let picked = false
for (const a of deduped) {if (!picked && a.active === true) { picked = true }
else { a.active = false }}}
return deduped
}
function channelAccountFacts (payload, models) {const statuses = []
const accounts = channelAccounts(payload)
const walk = (node) => {if (!node) return
if (Array.isArray(node)) { node.forEach(walk); return }
if (typeof node !== 'object') return
if (typeof node.status === 'string') statuses.push(node.status.toLowerCase())
walk(node.data); walk(node.platforms)}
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
function modelsFromSource (payload) {const arr = (payload && (payload.models || (payload.data && payload.data.models))) || []
const out = []
const seen = new Set()
for (const m of arr) {const id = typeof m === 'string' ? m : (m.id || m.name || m.model)
if (!id || seen.has(id)) continue
seen.add(id)
out.push({id: String(id),name: (m && (m.name || m.id)) || String(id),contextWindow: (m && (m.contextWindow || m.context || m.maxTokens)) || 0,maxOutputTokens: (m && m.maxOutputTokens) || 0,creditMultiplier: (m && (m.creditMultiplier || m.multiplier)) || 0,creditDisplay: (m && m.creditDisplay) || '',
reasoning: !!(m && (m.reasoning || m.thinking)),multimodal: !!(m && (m.multimodal || m.vision)),toolCall: !!(m && m.toolCall),textCap: !!(m && m.textCap),fastMode: !!(m && m.fastMode),group: (m && m.group) || '',desc: (m && m.desc) || '',health: (m && m.health) || null,region: normRegion(m && m.region),
paid: typeof m?.paid === 'boolean' ? m.paid : null,})}
return out
}
function avatarHue (seed) {let x = 0
for (const c of String(seed || '')) x = (x * 31 + c.charCodeAt(0)) % 360
return x
}
function Avatar ({ name, id }) {const ch = String(name || '?').replace(/[^\p{L}\p{N}]/gu, '').slice(0, 1).toUpperCase() || '?'
const hue = avatarHue(id || name)
return h('span', {className: 'dmp-avatar',
style: { background: `linear-gradient(135deg, hsl(${hue} 62% 54%), hsl(${(hue + 36) % 360} 62% 42%))` },
}, ch)}
function Tag ({ text, tone }) {return h('span', { className: 'dmp-tag' + (tone ? ' ' + tone : '') }, text)}
function Switch ({ on, onClick, disabled, title }) {return h('div', {className: 'dmp-switch' + (on ? ' on' : ''),role: 'switch','aria-checked': !!on,title: title || '',style: disabled ? { opacity: 0.5, cursor: 'default' } : undefined,onClick: disabled ? undefined : onClick,})}
function CopyBtn ({ text, label }) {const [done, setDone] = useState(false)
const copy = () => {try {navigator.clipboard.writeText(String(text || '')).then(() => {setDone(true)
setTimeout(() => setDone(false), 1500)}).catch(() => {})} catch {   }}
return h('button', { type: 'button', className: 'dmp-btn sm', onClick: copy }, done ? L('已复制 ✓', 'Copied ✓') : (label || L('复制', 'Copy')))}
function SecretInput ({ value, onChange, placeholder, disabled, multiline }) {const [show, setShow] = useState(false)
if (multiline) {return h('textarea', {className: 'dmp-textarea',rows: 3,value,placeholder: placeholder || '',disabled,spellCheck: false,autoComplete: 'off',onChange,})}
return h('div', { className: 'dmp-secret-row' },h('input', {className: 'dmp-input',type: show ? 'text' : 'password',value,placeholder: placeholder || '',disabled,autoComplete: 'off',spellCheck: false,onChange,}),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setShow((v) => !v) }, show ? L('隐藏', 'Hide') : L('显示', 'Show')))}
function Modal ({ title, onClose, children }) {useEffect(() => {const onKey = (e) => { if (e.key === 'Escape') onClose?.() }
window.addEventListener('keydown', onKey)
return () => window.removeEventListener('keydown', onKey)}, [onClose])
return h('div', {className: 'dmp-modal-backdrop',onClick: (e) => { if (e.target === e.currentTarget) onClose?.() },},h('div', { className: 'dmp-modal-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },h('div', { style: { display: 'flex', alignItems: 'center', marginBottom: 12, gap: 8 } },
h('strong', { style: { fontSize: 15 } }, title),h('span', { style: { flex: 1 } }),h('button', { type: 'button', className: 'dmp-btn', onClick: onClose }, L('关闭', 'Close'))),children))}
function ConfirmModal ({ title, message, confirmText, cancelText, danger, busy, onConfirm, onCancel }) {return h(Modal, { title: title || L('请确认', 'Confirm'), onClose: busy ? () => {} : onCancel },h('p', { style: { margin: '0 0 14px', fontSize: 13, lineHeight: 1.6 } }, message),
h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: onCancel }, cancelText || L('取消', 'Cancel')),h('button', {type: 'button',className: 'dmp-btn ' + (danger ? 'danger' : 'primary'),
style: danger ? { background: '#dc2626', color: '#fff', borderColor: '#dc2626' } : undefined,disabled: busy,onClick: onConfirm,}, busy ? L('处理中…', 'Working…') : (confirmText || L('确认', 'Confirm')))))}
let cachedRiskMap = null
function getTokenRiskWarning (kind) {if (!cachedRiskMap) cachedRiskMap = {cache_guard_off: {danger: true,title: L('警告：关闭前缀缓存盈亏保护可能反而多花钱', 'Warning: disabling cache guard can spike costs'),message: L(
'关闭保护后，系统会不计代价地追溯改写旧消息。在 95% 高缓存命中的长对话里（假设输入 $1/1M、缓存读 $0.10/1M、上下文 100K）：不改写只需约 $0.0118；为省 30% 字数打穿前缀缓存，本轮直接飙升至约 $0.0700（贵近 6 倍！）。确定关闭吗？',
'Without this guard, retroactive history rewrites can break KV prefix caching and spike costs 4x–6x on long cached sessions (e.g. $0.0118 vs $0.0700 at 95% hit rate). Disable anyway?',),confirmText: L('确认关闭保护', 'Disable guard'),},obs_mask_on: {danger: false,
title: L('开启 Observation Masking（折叠旧工具输出）前提示', 'Before enabling Observation Masking'),message: L('折叠旧输出可显著缩短超长上下文，但一旦追溯修改已经进入缓存的历史消息，会导致本轮前缀缓存失效。建议保持「分块锚点」+「前缀缓存盈亏保护」同时开启，并知悉极少数情况下模型可能需要重新定向读取被折叠的旧文件或日志。',
'Folding old outputs shrinks long contexts, but retroactive edits break KV cache for the tail. Keep Block Anchoring + Cache Guard enabled. Rarely, the model may re-read folded outputs.',),confirmText: L('了解并开启', 'Enable anyway'),},obs_sliding: {danger: true,
title: L('警告：「滑窗」模式容易每轮打穿前缀缓存', 'Warning: Sliding mode thrashes prefix cache'),message: L('「滑窗」会在每轮对话后不断把更早一条消息改写为折叠摘要，使高缓存命中会话的前缀每轮都在变化。强烈建议使用默认的「分块锚点」模式（攒满一批才折一次）。仍要切到滑窗吗？',
'Sliding mode rewrites older messages nearly every turn, invalidating cached prefixes repeatedly. Block Anchoring is strongly recommended. Switch to Sliding anyway?',),confirmText: L('切到滑窗', 'Use Sliding'),},cli_compress_on: {danger: false,title: L('开启 RTK 风格日志预压缩前提示', 'Before enabling RTK log compression'),message: L(
'首次到达的新工具日志会零缓存代价压缩一次，并在后续轮次逐字重放（不会反复破缓存）。但对于非标准格式的异常输出，极少数冷门上下文行可能被省略，若发现排查缺信息请临时关闭或定向重读。','Fresh tool logs compress once with zero cache break and replay verbatim. Rarely, unusual lines in non-standard logs may be trimmed.',),confirmText: L('了解并开启', 'Enable'),},extractive_on: {danger: false,
title: L('开启 LLMLingua 式提取压缩前提示', 'Before enabling extractive compression'),message: L('零 LLM 提取压缩适合长篇文档、网页正文与冗余文本；用于代码或精细调试输出时，可能丢掉没有报错关键字但仍重要的关联行，导致模型额外多跑 1–2 轮重读（反而更费 Token）。新尾部首次到达压缩，旧历史仍受缓存盈亏保护。',
'Extractive compression excels on prose/docs, but on code/debugging it may omit subtle non-error lines and cause extra re-read turns. Fresh tail only unless prefix resets.',),confirmText: L('了解并开启', 'Enable'),},tool_prune_on: {danger: true,
title: L('高风险：修改/过滤工具表会打穿整段 KV 缓存', 'Caution: modifying tool schemas resets full KV cache'),message: L('工具定义（payload.tools）位于提示词最前方！如果在长对话中途开启或调整「压缩顶层描述 / 深度无损瘦身 / 按前缀过滤 MCP」，会导致后面整段系统提示与全部历史缓存一次性全部失效。正确用法：只在「开新会话前」调整并保持固定；该能力仅对经本插件本机网关转发的模型生效。',
'Tool definitions sit at the very front of the prompt. Changing them mid-session invalidates the ENTIRE KV cache. Only adjust before starting a new session; applies to local-gateway-routed models only.',),confirmText: L('了解并应用', 'Apply'),},tool_lazy_on: {danger: true,
title: L('开启「工具按需休眠代理（Deferred Tools）」前提示', 'Before enabling deferred lazy tool proxy'),message: L('开启后仅保留核心工具常驻完整 Schema，其余工具会收敛成静态清单并经 dmp_tool_search（按需查 Schema）与 dmp_tool_call（网关透明还原成原生调用）使用，通常可把 170 个工具从 ~48K 压到 ~4–6K 且不打穿后续 KV 缓存。注意：① 建议在「新开会话前」开启并固定；② 仅对经本插件本机网关转发的模型生效；③ 极少数严格校验工具名的模型若异常可切回「深度无损瘦身」或关闭。',
'Keeps only core tools in full schema; hibernated tools live in a static catalog and use dmp_tool_search + transparent gateway dmp_tool_call (~85% smaller on cold start without breaking subsequent KV cache). Best enabled before a new session; gateway-routed models only.',),confirmText: L('了解并开启', 'Enable'),},
compact_auto_on: {danger: false,title: L('开启「超阈值自动 Compact 检查点」前提示', 'Before enabling auto Compact checkpoint'),message: L('达到 Token 阈值后会在后台异步生成一次锚定摘要检查点（不阻塞当前回复，下一轮生效），相当于一次前缀重置，并可通过「撤销压缩」随时恢复原文。若偏好完全手动控制，建议保持关闭并用「预览并压缩」按钮。',
'Generates a one-time anchored summary checkpoint in background once the threshold is reached (takes effect next turn, undoable anytime).',),confirmText: L('了解并开启', 'Enable'),},concise_style_on: {danger: false,title: L('切换表达/思考模式前提示（改系统提示前缀）', 'Before changing output/thinking style'),message: L(
'修改表达模式会改动系统提示词前缀，在已有长对话中途切换会产生一次前缀缓存失效。建议在「新开会话前」固定下来。此外 Caveman 极简与 CoD 草稿思考会刻意压短解释，涉及复杂方案评审或教学时建议切回关闭或精简模式。','Switching style alters the system prompt prefix (1-time cache reset if done mid-session). Best chosen before a new session; Caveman/CoD may be too terse for teaching or deep design reviews.',),
confirmText: L('了解并切换', 'Switch'),},mount_tool_on: {danger: false,title: L('挂载/卸载扩展工具前提示', 'Before toggling extra host tools'),message: L('启用或停用 dmp_repo_map / dmp_fact_memo 会改变工具列表前缀（若在已有长对话中途操作会引发一次缓存重建），并增加少量每轮固定工具 Schema 占用（约 150–250 Token/轮）。建议新开会话前定好。',
'Adding/removing tools changes the tool prefix once if done mid-session and adds a small per-turn schema cost (~150–250 tok/turn).',),confirmText: L('了解并切换', 'Continue'),},orch_auto_tier: {danger: false,title: L('开启双模型自动分级路由前提示', 'Before enabling auto tier routing'),message: L(
'双模型编排在规划/执行模型之间切换时，两个模型各自维护独立 KV 缓存，不能互通复用。简单问答开启编排反而可能多一次规划开销；该模式最适合「多步改代码、读文件较多」的复杂任务。','Switching between Plan and Exec models does not share KV cache across models. Best for multi-step coding tasks rather than short Q&A.',),confirmText: L('了解并开启', 'Enable'),},orch_qa_direct: {danger: false,
title: L('开启「纯问答前置直连执行模型」前提示', 'Before enabling direct Q&A pre-routing'),message: L('开启后，系统会在请求进入规划模型前用本地轻量规则识别简单纯问答（不含改文件/命令/排错/路径/代码/附件），直接发给低倍率执行模型回复。请先了解以下代价：\n' +
'1) 误判与重跑代价：规则分流可能把看似简短但暗含深层排查或设计的问题误送执行模型，导致回答深度不够，或需调用 dmp_enter_plan_mode 交回规划模型重跑（反而多花一轮）；\n' +
'2) KV 缓存冷启动：同一会话里「纯问答 ↔ 改代码」交替进行时，规划与执行模型各自维护独立 KV 缓存、不能互通，切换仍会打穿冷启动（整场都是纯问答时直接关闭「编排」更省）；\n' +
'3) 硬拦截差异：直连执行阶段不会经过规划期只读工具护栏（仅靠提示词约束不要改文件，复杂任务交回规划）；\n' +
'4) 提示词前缀差异：直答模式使用精简问答提示词，与常规执行阶段提示词不同。','Simple Q&A messages bypass the planner via local rules and go straight to the cheaper execution model. Tradeoffs:\n' +
'1) Misrouting / extra turn: subtle debugging or design questions may be routed to the weaker executor and need a handback via dmp_enter_plan_mode;\n' +
'2) KV cache cold start: alternating between Q&A and coding tasks in one session still hits separate model caches (disabling Orchestrator is cheaper for pure Q&A sessions);\n' +
'3) Guardrail gap: direct Q&A skips planner read-only tool interception (relies on prompt discipline);\n' +
'4) Prompt prefix difference: uses a lightweight direct-Q&A prompt distinct from regular execution mode.',),confirmText: L('了解代价并开启', 'Accept tradeoffs & enable'),},orch_dynamic_effort: {danger: false,title: L('开启短计划自动降执行思考强度前提示', 'Before enabling dynamic exec effort'),message: L(
'短计划并不总是简单任务（例如只写了两行但涉及竞态或复杂类型）。如果执行阶段思考档位降得过低导致改错重试，多出的重试轮数可能抵消省下的 Token。建议先用 low/medium 观察实际通过率。','Short plans can still hide tricky bugs. Over-lowering execution effort may trigger retries that erase token savings.',),confirmText: L('了解并开启', 'Enable'),},vision_ocr_hybrid: {danger: false,
title: L('开启 OCR 优先混合模式前提示', 'Before enabling OCR-first hybrid'),message: L('纯文字/报错截图走本机 OCR 可做到 0 Token；但遇到界面布局、颜色状态、图表趋势时 OCR 无法理解（提问含图表/颜色等关键词时会自动回退 VLM）。若发现模型反复追问图片细节导致多轮重试，请切回常规 VLM 模式。',
'Local OCR saves 100% tokens on text/error screenshots, but misses layout/charts/colors (auto-falls back when prompted). Disable if it causes follow-up retries.',),confirmText: L('了解并开启', 'Enable'),},}
return cachedRiskMap[kind] || null
}
let cachedGlossary = null
function getTokenSaverGlossary () {if (!cachedGlossary) cachedGlossary = {kv_cache: {title: L('KV 缓存 / 前缀缓存', 'KV / Prefix Cache'),tag: L('省钱核心', 'Core'),tagTone: 'ok',
summary: L('模型服务商把对话开头「一字不差」的那段内容临时记住，下一轮不用重算、通常只收约 1/10 的价格。', 'Providers cache the unchanged beginning of your prompt and charge ~1/10 price on subsequent turns.'),
detail: L('请求从前往后的顺序大致是：工具定义 → 系统提示词 → 早期对话 → 最新提问。只要前面任意一个字改了（或换了模型），它后面的缓存就会全部作废。', 'Order: tools → system prompt → older turns → latest message. Editing anything early invalidates everything after it.'),
advice: L('工具表、表达模式尽量在「开新会话前」一次选好，中途别乱切。', 'Pick tools and style before starting a new session and keep them fixed.'),},compact: {title: L('Compact 历史压缩检查点', 'Compact Checkpoint'),tag: L('长对话救星', 'Long chats'),tagTone: 'accent',
summary: L('把很长对话里早期的冗长过程浓缩成一段简短摘要，只保留最近几轮原文继续聊。', 'Summarizes early verbose history into a short checkpoint while keeping the last few turns verbatim.'),
detail: L('聊天越久，每轮都要把全部旧内容重新发给模型。插件自带的网关 Compact 会把摘要固定成锚点，之后每轮稳定重放，不依赖宿主原生 /compact（即使被其他插件禁用也能用）。', 'Gateway Compact anchors the summary so it replays identically each turn, even when native /compact is disabled.'),
advice: L('轮数多或输入超过 60K Token 时用一次；随时可以点「撤销压缩」恢复原文。仅对经本插件网关转发的模型生效。', 'Use when turns or tokens grow large; undoable anytime. Applies to gateway-routed models only.'),},concise: {title: L('精简模式（Concise）', 'Concise Mode'),tag: L('省输出字数', 'Output'),tagTone: 'ok',
summary: L('告诉模型「少说客套话、别重复问题，直接给结论和关键点」。', 'Asks the model to skip filler and give concise bullets and exact paths.'),detail: L('在系统提示词末尾固定加几行简短要求，每轮字节完全一致，不会反复破坏缓存。', 'Appends a fixed static system rule without thrashing cache.'),
advice: L('日常改代码、查问题很适合；在「开新会话前」开启效果最好。', 'Great for daily coding; best enabled before starting a new session.'),},caveman: {title: L('Caveman 极简模式', 'Caveman Mode'),tag: L('极短输出', 'Ultra-terse'),tagTone: 'warn',
summary: L('让模型像发电报一样只回最核心的 3～5 条要点，几乎不写解释和过渡句。', 'Telegraphic style: only core decision, file:line, command, and result.'),detail: L('比「精简模式」压得更狠，主要节省模型生成答案时消耗的输出 Token（输出通常比输入更贵）。', 'Saves output tokens aggressively—useful when output pricing is high.'),
advice: L('适合老手快速排查；如果是学习原理或要看详细讲解，建议切回关闭或精简模式。', 'Best for quick debugging; turn off for tutorials or detailed explanations.'),},cod: {title: L('CoD 草稿思考（Chain of Draft）', 'Chain of Draft (CoD)'),tag: L('精简推理', 'Reasoning'),tagTone: 'accent',
summary: L('让模型打草稿思考时别写长篇小作文，每一步只留简短关键词、公式或事实。', 'Keeps intermediate reasoning steps brief (<=10 words per step).'),detail: L('在尽量保留推理正确率的同时，大幅缩短「思考过程」的字数和等待时间。', 'Reduces thinking token usage and latency while keeping accuracy.'),
advice: L('适合日常开发和数学/逻辑题；特别复杂的方案评审可按需关闭。', 'Good for routine coding and analysis; turn off for deep architectural reviews if needed.'),},orch_link: {title: L('双模型编排联动', 'Orchestrator Link'),tag: L('推荐常开', 'Recommended'),tagTone: 'ok',
summary: L('规划模型和执行模型本来就会来回切换，打开后插件不会再把它误报成「前缀变动」。', 'Tracks KV cache lanes per model so planned Plan↔Exec switches stop triggering false warnings.'),
detail: L('按每个模型分别记录缓存指纹：正常编排切换不告警，但同一个模型中途改了规则或工具表仍会提醒；第一次进入执行模型冷轨时还能顺带折叠旧输出。', 'Maintains separate hashes per model lane and piggybacks pending folding on cold-lane entry.'),advice: L('只要用了「双模型编排」就建议保持开启。', 'Keep ON whenever Dual-Model Orchestrator is enabled.'),},route_hint: {
title: L('轻量复杂度路由建议', 'Complexity Routing Hint'),tag: L('仅提示', 'Advisory'),tagTone: '',summary: L('判断你这次提问是简单还是复杂，简单问题就提醒你「其实用便宜的小模型就够了」。', 'Scores prompt complexity and suggests a lighter effort/model for simple questions.'),
detail: L('参考 RouteLLM 的思路在本地做轻量规则判断，只展示提示，绝不会偷偷帮你切换模型。', 'Local rule-based heuristic; never switches models automatically.'),advice: L('担心额度花太快可以打开，不想看提示就关掉。', 'Helpful for saving quota; optional and read-only.'),},rtk_cli: {title: L('RTK 风格日志预压缩', 'RTK CLI Log Compression'),tag: L('安全推荐', 'Safe'),tagTone: 'ok',
summary: L('把命令行跑出来的又长又乱的日志（进度条、颜色代码、重复刷屏行）先清干净再发给模型。', 'Strips ANSI color codes, progress noise, and repeated lines while preserving errors and test summaries.'),detail: L('只在新日志刚到达的那一刻压缩一次，后面每轮原样重放，不会破坏前面已有对话的缓存，同时完整保留报错、文件路径和测试汇总。', 'Compresses fresh tool logs once and replays verbatim—zero cache break.'),
advice: L('经常跑编译/测试命令时非常实用，建议开启。仅对本机网关转发的模型生效。', 'Very useful for build/test runs. Gateway-routed models only.'),},obs_mask: {title: L('Observation Masking（折叠旧工具输出）', 'Observation Masking'),tag: L('省长上下文', 'Long context'),tagTone: 'warn',
summary: L('把好几轮之前已经看完的超大工具返回内容，折叠成一行摘要（保留开头和关键报错），只留最近几轮原文。', 'Replaces old oversized tool outputs with compact one-line placeholders while keeping recent turns intact.'),detail: L('避免几万字的旧文件内容或日志一直霸占上下文，每轮反复计费；如果模型真的需要，仍然可以重新读对应文件。', 'Prevents old large outputs from being re-billed every turn.'),
advice: L('一定要配合「分块锚点」和「前缀缓存盈亏保护」一起用，否则可能反而多花钱。仅对本机网关生效。', 'Always pair with Block Anchoring and Cache Guard. Gateway-routed models only.'),},obs_block: {title: L('分块锚点（Block Anchoring）', 'Block Anchoring'),tag: L('推荐', 'Recommended'),tagTone: 'ok',
summary: L('等旧的超大输出「攒够几条」再一次性打包折叠，而不是每轮都改历史。', 'Batches old tool outputs and folds them together once a block fills up.'),detail: L('相比滑窗每轮都变动前缀，分块锚点大幅减少缓存失效次数，折叠结果也会锁定重放。', 'Far fewer cache invalidations than per-turn sliding rewrites.'),advice: L('使用旧输出折叠时优先选这个模式。', 'Preferred strategy for Observation Masking.'),},
obs_sliding: {title: L('滑窗折叠（Sliding）', 'Sliding Window'),tag: L('易破缓存', 'Cache risk'),tagTone: 'warn',summary: L('每多聊一轮，就立刻把更早一条超长输出折叠掉。', 'Folds newly aged outputs on almost every turn.'),detail: L('虽然字数降得最快，但在高缓存命中的对话里容易每轮都改写历史前缀，导致缓存反复失效。', 'Shrinks text immediately but frequently breaks KV prefix cache.'),
advice: L('除非你的上游完全不收缓存差价，否则建议改用「分块锚点」。', 'Prefer Block Anchoring unless your provider has no cache discount.'),},cache_guard: {title: L('前缀缓存盈亏保护', 'Prefix Cache Break-Even Guard'),tag: L('强烈建议常开', 'Keep ON'),tagTone: 'ok',
summary: L('改写旧历史之前先帮你算笔账：如果省的字数抵不上「缓存作废」多花的钱，就自动拦下来不改。', 'Calculates whether folding old history saves more than invalidating cached tokens; blocks unprofitable rewrites.'),
detail: L('很多 API 命中缓存只要 1/10 价格；为了省 30% 字数强行打破缓存，本轮可能反而贵好几倍。这个保护就是防「越省越贵」。', 'Prevents the classic trap where shrinking prompt size makes the turn 4x–6x more expensive.'),advice: L('强烈建议始终保持开启，不要随便关掉。', 'Strongly recommended to keep enabled at all times.'),},llmlingua: {
title: L('LLMLingua 式零 LLM 提取压缩', 'Extractive Compression'),tag: L('可能漏细节', 'May omit lines'),tagTone: 'warn',summary: L('不额外花钱调用大模型，直接用本地算法挑出长文本里最关键的段落，删掉重复和废话。', 'Uses local keyword/density scoring (no extra LLM call) to keep key paragraphs and drop boilerplate.'),
detail: L('对长文章、网页说明文档效果很好；但用于代码或细节调试日志时，可能会删掉没有报错词却很重要的上下文行。', 'Great for docs/articles, but may drop subtle context lines in code or debug logs.'),advice: L('只看文档/长报告时可开；改代码排查 Bug 时建议关闭。仅对本机网关生效。', 'Use for long prose/docs; keep off for delicate code debugging. Gateway-routed models only.'),},mcp_tools: {
title: L('MCP 工具表精简 & 宿主工具', 'MCP Tool Pruning & Tools'),tag: L('大户省流', 'High impact'),tagTone: 'accent',summary: L('你装的插件和外部工具（MCP）每次对话都要附带一份「说明书」（Schema），工具越多越费 Token。', 'Every installed tool/MCP sends its JSON schema definition on every turn; 170 tools can cost ~48K tokens/turn.'),
detail: L('「Schema」就是告诉模型这个工具叫什么、有什么参数、怎么填的 JSON 说明书。工具定义排在请求最前面，一旦变动就会让后面缓存全部失效。', 'Schemas sit at the very front of the request, so changing them mid-session resets the entire cache.'),advice: L('工具超过 30 个时非常值得精简或休眠，记得在「开新会话前」调整好。', 'Worth tuning when you have many tools; adjust before starting a new session.'),},
tool_safe_strip: {title: L('压缩顶层描述', 'Trim Top Description'),tag: L('温和瘦身', 'Mild'),tagTone: 'ok',summary: L('只把每个工具最外层超过 180 字的长篇介绍截短成第一句话，参数完全不动。', 'Shortens only long top-level tool descriptions (>180 chars) without touching parameter schemas.'),
detail: L('改动最小、最稳妥，但通常只能省掉一部分说明文字，参数内部的冗长注释还在。', 'Safest light option, though nested parameter descriptions remain untouched.'),advice: L('担心影响模型调用准确率时，可以先从这个温和选项开始试。仅对本机网关生效。', 'Good conservative starting option. Gateway-routed models only.'),},tool_deep_strip: {title: L('深度无损瘦身', 'Deep Schema Slimming'),
tag: L('省 30%–55%', '-30% to -55%'),tagTone: 'accent',summary: L('保留所有参数名、类型、必填项和枚举值，删掉示例、标题、内部注释等模型用不着的啰嗦字段。', 'Removes title/examples/$comment and trims verbose nested descriptions while keeping types, required, and enums.'),
detail: L('170 个工具通常可立减 30%～55% 的工具定义体积（比如 ~48K → ~22–33K），正常传参基本不受影响。', 'Typically cuts 170-tool schema overhead by 30%–55% with intact parameter structure.'),advice: L('性价比很高，建议「开新会话前」开启并固定。仅对本机网关生效。', 'High value; enable before a new session. Gateway-routed models only.'),},tool_filter_prefix: {
title: L('按前缀过滤 MCP', 'Filter by Prefix'),tag: L('彻底隐藏', 'Exclude'),tagTone: 'warn',summary: L('把某组当前根本用不到的外部工具直接移出发送列表（例如暂时不用的 mcp__figma__）。', 'Completely strips matching tool prefixes from outbound requests.'),
detail: L('被过滤掉的工具模型完全看不到也无法调用，省 Token 最彻底。', 'Filtered tools consume 0 tokens and cannot be called by the model.'),advice: L('适合长期挂着很多不用 MCP 插件的情况，注意别误删当前任务要用的前缀。', 'Great for disabling unused MCP packs; avoid filtering tools you need.'),},tool_lazy_proxy: {title: L('按需休眠代理（Deferred Tools）', 'Lazy Tool Proxy'),
tag: L('省 85%+', '-85%+'),tagTone: 'ok',summary: L('平时只给模型保留常用核心工具；其余上百个工具先「休眠」成一份极简名字清单，模型真的要用时再按需查说明书并调用。', 'Keeps core tools active and hibernates the rest into a tiny name catalog, loaded on demand via search + proxy call.'),
detail: L('网关会自动把模型的代理调用（dmp_tool_search / dmp_tool_call）透明还原成原生工具调用，软件照常执行和弹窗审批；170 个工具冷启动可从 ~48K 压到 ~4–6K，且前缀全程稳定。', 'Transparently unwraps proxy calls back to native tool_calls inside the local gateway; keeps prefix stable.'),
advice: L('工具非常多（比如 50～200 个）时最推荐！同样建议新开会话前开启，且仅对本机网关转发的模型生效。', 'Best option for large tool catalogs; enable before a new session. Gateway-routed models only.'),},repo_map: {title: L('dmp_repo_map（代码结构地图）', 'Repo Map Tool'),tag: L('省读文件', 'Code nav'),tagTone: 'accent',
summary: L('帮模型先生成一张「哪个文件里有哪些函数和类」的目录地图，不用为了找代码把几十个文件全读一遍。', 'Generates a compact symbol outline (files, functions, classes) so the model reads fewer full files.'),detail: L('作为宿主级只读工具挂载，所有渠道模型都能用；会额外占一点点固定工具说明空间。', 'Host-level read-only tool available to all channels with a tiny fixed schema cost.'),
advice: L('项目文件比较多时建议开启；小项目可以关掉省一点固定开销。', 'Great for medium/large repos; optional for tiny projects.'),},fact_memo: {title: L('dmp_fact_memo（事实型外部记忆）', 'Fact Memo Tool'),tag: L('跨轮记忆', 'Memory'),tagTone: 'accent',
summary: L('提供一个本地小本本，让模型把确认过的重要结论记下来；以后不用背着几万字聊天记录，也能随时查回来。', 'Local key-value memo tool so verified facts survive across turns or fresh sessions without huge history.'),detail: L('数据保存在本机 JSON 文件里，支持写入、搜索和删除，所有渠道模型通用。', 'Stored locally in JSON; works across all channels.'),
advice: L('适合长期项目或经常需要开新会话接力干活的场景。', 'Useful for long-running projects across multiple sessions.'),},memory_audit: {title: L('MEMORY.md / 全局规则体积审计', 'Context & Rules Audit'),tag: L('只读检查', 'Read-only'),tagTone: '',
summary: L('帮你扫描每次发消息都会自动带上的规则和记忆文件，看看是不是写得太长在偷偷烧 Token。', 'Scans always-injected rule and memory files to spot bloated context.'),detail: L('只读取统计行数、字节和估算 Token，绝对不会自动修改或删除你的文件。', 'Strictly read-only; never edits or deletes your files.'),
advice: L('建议这些自动注入的文件尽量精简到 50～100 行以内。', 'Try to keep always-injected rule files concise (50–100 lines).'),},occupancy_profile: {title: L('历史占用率分析（零原文）', 'Occupancy Profiler (Zero-Content)'),tag: L('隐私安全', 'Privacy-safe'),tagTone: 'ok',
summary: L('只统计「工具说明书 / 日志 / 历史对话 / 系统规则 / 图片」各自占了多少百分比，绝不读取或保存任何聊天文字。', 'Counts only numeric token shares by category and tool group—never stores message text or tool arguments.'),
detail: L('数据存在本机 token-saver-stats.json 里，用来找出「长期占空间却几乎没用过」的 MCP 分组，并按真实痛点给你排序优化建议。', 'Persisted locally as numbers only to spot unused MCP packs and rank optimization tips.'),advice: L('聊几十轮后回来看一眼占比条，优先处理排第一的大户，省得最明显。', 'Check after a few dozen turns and optimize the largest category first.'),},}
return cachedGlossary
}
function openSafeUrl (url) {const u = new URL(url)
if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(L('不支持的链接协议。', 'Unsupported URL scheme.'))
if (u.username || u.password) throw new Error(L('链接不能包含用户名或密码。', 'URL must not include credentials.'))
window.open(u.href, '_blank', 'noopener,noreferrer')}
async function toggleSourceWithNotice (id, enable) {let res = await api('POST', '/sources/' + encodeURIComponent(id) + '/' + (enable ? 'enable' : 'disable'), {})
if (enable && res && res.riskNotice) {if (!window.confirm(res.riskNotice)) return { cancelled: true, message: '' }
res = await api('POST', '/sources/' + encodeURIComponent(id) + '/enable', { acceptRisk: true })}
return res || {}}
    const TESTING_PROVIDERS = new Set([
      'codearts', 'workbuddy', 'officeace', 'lobsterai', 'qwenwork',
      'qoder', 'meoo', 'trae', 'doubao', 'xiaohuanxiong',
    ])
const isExperimentalProvider = (r) => Boolean(r && (r.stage === 'experimental' || TESTING_PROVIDERS.has(r.id)))
const COLLAPSE_UNCONFIGURED_LIMIT = 8
const providersCache = { ov: null, chan: {} }
function ProvidersTab ({ onOpen, reloadKey }) {const [ov, setOv] = useState(() => providersCache.ov)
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
const [showHidden, setShowHidden] = useState(() => {try { return window.localStorage?.getItem('dmp:showHiddenTesting') === '1' } catch { return false }})
const toggleShowHidden = () => {setShowHidden((prev) => {const next = !prev
try { window.localStorage?.setItem('dmp:showHiddenTesting', next ? '1' : '0') } catch {   }
return next
})}
useEffect(() => {const timer = setTimeout(() => setDebouncedQ(q), 120)
return () => clearTimeout(timer)}, [q])
const sourceModelsRef = useRef({})
const [sourceModelsVer, setSourceModelsVer] = useState(0)
const load = useCallback(async (force = false) => {try {setErr('')
const nextOv = await api('GET', '/overview')
providersCache.ov = nextOv
setOv(nextOv)} catch (e) { setErr(e.message) }
try {const batch = await api('POST', '/channels/load-batch', { ids: CHANNELS.map((c) => c.id), force: force === true })
if (batch && batch.results && typeof batch.results === 'object') {providersCache.chan = { ...providersCache.chan, ...batch.results }
setChan((prev) => ({ ...prev, ...batch.results }))
return
}} catch {   }
await Promise.all(CHANNELS.map(async (c) => {let res
try { res = await api('POST', '/channel/load', { id: c.id }) }
catch (e) { res = { __error: e.message } }
providersCache.chan = { ...providersCache.chan, [c.id]: res }
setChan((prev) => ({ ...prev, [c.id]: res }))}))}, [])
useEffect(() => { void load(false) }, [load, reloadKey])
useEffect(() => {const term = debouncedQ.trim()
if (!term || !ov || !Array.isArray(ov.rows)) return
let gone = false
const need = ov.rows.filter((r) => !CHANNEL_MAP[r.id] && !sourceModelsRef.current[r.id] && (r.models > 0 || r.loggedIn))
if (!need.length) return
Promise.all(need.slice(0, 30).map(async (r) => {try {const res = await api('GET', '/sources/' + encodeURIComponent(r.id) + '/models')
sourceModelsRef.current[r.id] = modelsFromSource(res)} catch {sourceModelsRef.current[r.id] = []
}})).then(() => { if (!gone) setSourceModelsVer((v) => v + 1) })
return () => { gone = true }}, [debouncedQ, ov])
const rows = useMemo(() => {if (!ov || !Array.isArray(ov.rows)) return []
const list = ov.rows.map((r) => ({ ...r }))
const have = new Set(list.map((r) => r.id))
for (const c of CHANNELS) {if (have.has(c.id)) continue
list.push({id: c.id, label: c.label, kind: 'channel', region: 'cn', stage: 'experimental',network: 'cn_direct', authKind: 'gateway', highlight: '', tags: {},accounts: 0, models: 0, selectedModels: 0, credits: null, available: null,enabled: true, loggedIn: null, hasClient: !!c.client,
hasCheckin: ['trae', 'workbuddy', 'codearts', 'qoder', 'officeace', 'lobsterai'].includes(c.id),canWebLogin: true, pricing: null,})}
for (const r of list) {const st = chan[r.id]
if (st !== undefined) {if (st && st.__error) { r.__error = st.__error }
else {const ms = modelsFromChannel(st)
if (ms.length) r.models = Math.max(r.models || 0, ms.length)
const facts = channelAccountFacts(st, ms)
if (facts.accounts) r.accounts = Math.max(r.accounts || 0, facts.accounts)
if (typeof facts.loggedIn === 'boolean') r.loggedIn = facts.loggedIn
if (facts.loggedIn === true && r.enabled !== false && r.available === false) r.available = null
if (facts.credits) r.credits = { ...(r.credits || {}), ...facts.credits }}} else if (CHANNEL_MAP[r.id]) {r.__loading = true
}
r._searchText = [r.label, r.id, r.highlight, r.pricing?.text,r.tags?.method, r.tags?.cost, r.authKind, r.network,].filter(Boolean).join(' ').toLowerCase()}
return list
}, [ov, chan])
const toggle = async (r, on) => {setBusy((b) => ({ ...b, [r.id]: true }))
setNotice(''); setErr('')
try {const res = await toggleSourceWithNotice(r.id, on)
if (res.cancelled) return
if (res.message) setNotice(res.message)
if (res.needsKey) setNotice((res.message || L('请先填写 API Key', 'Add an API key first')) + ' → ' + L('点击「管理」前往登录页', 'Click Manage to sign in'))
if (res.login?.url) onOpen(r.id)
await load()} catch (e) { setErr(e.message) }
finally { setBusy((b) => ({ ...b, [r.id]: false })) }}
const runQuickTest = async (e, r) => {if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
setQuickTest((m) => ({ ...m, [r.id]: { state: 'testing' } }))
try {if (CHANNEL_MAP[r.id] || ['comate', 'github-copilot', 'kiro'].includes(r.id)) {const res = await api('POST', '/providers/selftest', { id: r.id })
if (res?.ok) setQuickTest((m) => ({ ...m, [r.id]: { state: 'ok', text: (res.ms ? res.ms + 'ms' : 'OK') } }))
else setQuickTest((m) => ({ ...m, [r.id]: { state: 'fail', text: String(res?.message || L('失败', 'Fail')).slice(0, 18) } }))
return
}
const pick = (Array.isArray(r.selectedIds) && r.selectedIds[0]) || ''
let modelId = pick
if (!modelId) {const ms = await api('GET', '/sources/' + encodeURIComponent(r.id) + '/models').catch(() => null)
modelId = (modelsFromSource(ms)[0]?.id) || ''
}
if (!modelId) {setQuickTest((m) => ({ ...m, [r.id]: { state: 'fail', text: L('无可用模型', 'No model') } }))
return
}
const res = await api('POST', '/models/test', { model: modelId, sourceId: r.id })
if (res?.ok) setQuickTest((m) => ({ ...m, [r.id]: { state: 'ok', text: (res.ms ? res.ms + 'ms' : 'OK') } }))
else setQuickTest((m) => ({ ...m, [r.id]: { state: 'fail', text: String(res?.message || L('失败', 'Fail')).slice(0, 18) } }))} catch (err2) {setQuickTest((m) => ({ ...m, [r.id]: { state: 'fail', text: String(err2?.message || L('失败', 'Fail')).slice(0, 18) } }))}}
const configured = (r) => !!(r.loggedIn === true || (r.accounts || 0) > 0)
const byRank = (a, b) => Number(configured(b)) - Number(configured(a)) || (b.requests30d || 0) - (a.requests30d || 0) || String(a.label || a.id).localeCompare(String(b.label || b.id), 'zh')
const hiddenCount = rows.filter(isExperimentalProvider).length
const visibleRows = (showHidden || filter === 'experimental') ? rows : rows.filter((r) => !isExperimentalProvider(r))
const term = debouncedQ.trim().toLowerCase()
const modelHits = useMemo(() => {if (!term) return []
const out = []
for (const r of visibleRows) {const ms = CHANNEL_MAP[r.id] ? modelsFromChannel(chan[r.id]) : (sourceModelsRef.current[r.id] || [])
const hits = ms.filter((m) => String(m.name || '').toLowerCase().includes(term) || String(m.id || '').toLowerCase().includes(term))
if (hits.length) out.push({ row: r, models: hits })}
return out
}, [term, visibleRows, chan, sourceModelsVer])
const matchesFilter = (r) => {if (filter === 'connected') return configured(r)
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
const splitSection = (arr, expanded) => {if (!shouldCollapse || expanded) return { items: arr, hidden: 0 }
const cfgItems = arr.filter(configured)
const uncfgItems = arr.filter((r) => !configured(r))
const keepUncfg = uncfgItems.slice(0, COLLAPSE_UNCONFIGURED_LIMIT)
return { items: cfgItems.concat(keepUncfg), hidden: Math.max(0, uncfgItems.length - keepUncfg.length) }}
const cnPart = splitSection(cnAll, expandCn)
const glPart = splitSection(glAll, expandGl)
const authBadgeOf = (r) => {if (r.authKind === 'official_api') return { text: L('官方 API', 'Official'), tone: 'ok' }
if (r.authKind === 'oauth') return { text: 'OAuth', tone: 'accent' }
if (r.authKind === 'unofficial') return { text: L('高风控', 'High risk'), tone: 'warn' }
if (r.authKind === 'gateway') return { text: L('兼容网关', 'Gateway'), tone: '' }
return null
}
const netBadgeOf = (r) => {if (r.network === 'cn_direct') return L('国内直连', 'CN Direct')
if (r.network === 'proxy') return L('需代理', 'Proxy')
if (r.network === 'local') return L('本机', 'Local')
return ''
}
const healthBadgeOf = (r) => {const hInfo = r.health
if (!hInfo) return null
if (hInfo.cooldownSec > 0 && hInfo.status === 'rate_limited') return { text: L(`限流冷却 ${hInfo.cooldownSec}s`, `Cooldown ${hInfo.cooldownSec}s`), tone: 'warn' }
if (hInfo.status === 'auth_error') return { text: L('需重登', 'Re-auth'), tone: 'bad' }
if (hInfo.status === 'quota_error') return { text: L('额度不足', 'No quota'), tone: 'bad' }
if (hInfo.cooldownSec > 0) return { text: L(`冷却 ${hInfo.cooldownSec}s`, `Retry ${hInfo.cooldownSec}s`), tone: 'warn' }
return null
}
const creditExpiryBadge = (c) => {if (!c) return null
if (c.hoursLeft != null && c.hoursLeft <= 24) return { text: L('≤24h到期', '≤24h exp'), tone: 'bad' }
if ((c.expiring != null && c.expiring > 0) || (c.hoursLeft != null && c.hoursLeft <= 168)) return { text: L('临期作废', 'Expiring'), tone: 'warn' }
return null
}
const rowEl = (r) => {const ab = authBadgeOf(r)
const netText = netBadgeOf(r)
const hb = healthBadgeOf(r)
const expBadge = creditExpiryBadge(r.credits)
const qt = quickTest[r.id]
const fetchedTip = r.credits?.fetchedAt
? L('抓取时间：' + fmtTime(r.credits.fetchedAt), 'Fetched: ' + fmtTime(r.credits.fetchedAt))
: ''
return h('div', { key: r.id, className: 'dmp-row' },h(Avatar, { name: r.label || r.id, id: r.id }),h('div', { className: 'dmp-main', onClick: () => onOpen(r.id) },h('div', { className: 'dmp-name' },r.label || r.id,r.hasClient ? h(Tag, { text: L('本机客户端', 'Client') }) : null,
isExperimentalProvider(r) ? h('span', { style: { fontWeight: 400, fontSize: 12, color: 'var(--dmp-warn)' } }, L('（测试中）', ' (Beta)')) : null),h('div', { className: 'dmp-tags' },r.highlight ? h(Tag, { text: r.highlight, tone: 'accent' }) : null,
h(Tag, { text: r.allowEmptyKey ? L('免 Key 直连', 'No key') : ((r.tags && r.tags.method) || L('直连 API Key', 'API key')) }),ab ? h(Tag, { text: ab.text, tone: ab.tone }) : null,netText ? h(Tag, { text: netText }) : null,h(Tag, {
text: r.loggedIn === true ? L('已登录', 'Signed in') : r.loggedIn === false ? L('未登录', 'Not signed in') : (r.accounts > 0 ? L('已配置', 'Configured') : L('未配置', 'Not set')),tone: r.loggedIn === true || r.accounts > 0 ? 'ok' : 'warn',}),
h(Tag, { text: r.tags?.cost || L('免费/付费未知', 'Pricing unknown'), tone: r.pricing?.tier === 'free' ? 'ok' : '' }),hb ? h(Tag, { text: hb.text, tone: hb.tone }) : null,expBadge ? h(Tag, { text: expBadge.text, tone: expBadge.tone }) : null),h('div', { className: 'dmp-meta' },
h('span', null, L('账号 ', 'Accounts ') + (r.__loading && !r.accounts ? '…' : fmt(r.accounts))),h('span', null, L('模型 ', 'Models ') + (r.__loading && !r.models ? '…' : fmt(r.models))),
h('span', { title: fetchedTip || undefined }, L('积分 ', 'Credits ') + (r.credits && r.credits.amount !== undefined ? fmt(r.credits.amount) : '—')),
h('span', null, r.__error ? L('读取失败', 'Read failed') : r.enabled === false ? L('已停用', 'Disabled') : r.available === true ? L('可用', 'Available') : r.available === false ? L('当前不可用', 'Unavailable') : (r.loggedIn ? L('已接入', 'Ready') : L('待登录', 'Sign-in needed'))),
qt ? h('span', { style: { color: qt.state === 'ok' ? 'var(--dmp-ok, #16a34a)' : qt.state === 'fail' ? 'var(--dmp-bad, #dc2626)' : 'inherit' } },qt.state === 'testing' ? L('测速中…', 'Testing…') : (qt.state === 'ok' ? '✓ ' + qt.text : '✗ ' + qt.text)) : null)),configured(r) && r.enabled !== false
? h('button', { type: 'button', className: 'dmp-btn sm', disabled: qt?.state === 'testing', onClick: (e) => void runQuickTest(e, r) }, L('测一下', 'Test'))
: (r.subscribeUrl ? h('button', { type: 'button', className: 'dmp-btn sm', title: r.subscribeUrl, onClick: (e) => { e.stopPropagation(); try { openSafeUrl(r.subscribeUrl) } catch {   } } }, L('官网 / Key', 'Get Key')) : null),h('button', { className: 'dmp-btn', onClick: () => onOpen(r.id) }, L('管理', 'Manage')),
h(Switch, { on: r.enabled !== false, disabled: !!busy[r.id], onClick: () => void toggle(r, r.enabled === false) }))}
const toggleAutoSync = async () => {const next = !(ov && ov.autoSyncDsh)
setSyncBusy(true); setErr(''); setNotice('')
try {const r = await api('POST', '/dsh/auto-sync', { on: next })
const updatedOv = { ...(ov || {}), autoSyncDsh: next }
providersCache.ov = updatedOv
setOv(updatedOv)
if (next) {const added = r?.sync?.added || 0
setNotice(L(
added ? `已开启自动写回并同步 ${added} 个服务商到 DSH（重启 DSH 后生效）。` : '已开启自动写回 DSH 服务商（后续变更将自动同步；当前无新增项）。',
added ? `Auto-sync ON: synced ${added} provider(s) to DSH.` : 'Auto-sync ON.',
))} else {const rm = r?.unsync?.removed || 0
setNotice(L(
rm ? `已关闭自动写回并自动删除本插件写入的 ${rm} 个服务商（已备份原文件，重启 DSH 后生效）。` : '已关闭自动写回（当前 DSH 中无本插件写入的 dsh-model-* 服务商）。',
rm ? `Auto-sync OFF: removed ${rm} provider(s).` : 'Auto-sync OFF.',
))}} catch (e) { setErr(e.message) }
finally { setSyncBusy(false) }}
if (err && !ov) return h('div', { className: 'dmp-empty' }, err)
if (!ov) return h('div', { className: 'dmp-empty' }, L('正在读取提供商…', 'Loading…'))
return h('div', null,err ? h('div', { className: 'dmp-alert err' }, err) : null,notice ? h('div', { className: 'dmp-alert warn' }, notice) : null,h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 8 } },h('span', { className: 'dmp-sub' },
L('共 ', 'Total ') + visibleRows.length + L(' 个提供商', ' providers') +
(!showHidden && hiddenCount > 0 ? L('（已隐藏 ' + hiddenCount + ' 个测试中）', ' (' + hiddenCount + ' beta hidden)') : '')),h('span', {className: 'dmp-inline',style: { gap: 6, marginLeft: 8 },
title: L('开启后自动把本插件已配置服务商写回 DSH；关闭时自动删除本插件写入的 dsh-model-* 条目（不影响其他插件和手动添加的服务商）', 'When ON, auto-syncs dsh-model-* providers to DSH; when OFF, removes them.'),},h(Switch, { on: !!ov.autoSyncDsh, disabled: syncBusy, onClick: () => void toggleAutoSync() }),
h('span', { className: 'dmp-sub' }, L('自动写回 DSH 服务商', 'Auto-sync to DSH'))),h('span', { className: 'dmp-grow' }),h('input', {className: 'dmp-input',style: { maxWidth: 250 },placeholder: L('搜索提供商或模型…', 'Search provider or model…'),value: q,onChange: (e) => setQ(e.target.value),}),
h('button', { className: 'dmp-btn', onClick: () => void load(true) }, L('刷新', 'Refresh'))),h('div', { className: 'dmp-inline', style: { marginBottom: 10, gap: 6, flexWrap: 'wrap' } },[['all', L('全部', 'All')],['connected', L('已接入', 'Connected')],['free', L('免费 · 免 Key', 'Free / No-Key')],
['cn_direct', L('国内直连', 'CN Direct')],['official_api', L('官方 API', 'Official API')],['experimental', L('实验性', 'Beta')],].map(([k, lb]) => h('button', {key: k,type: 'button',className: 'dmp-btn sm' + (filter === k ? ' primary' : ''),onClick: () => setFilter(k),}, lb))),
term && modelHits.length ? h('div', { className: 'dmp-group', style: { marginBottom: 10 } },h('div', { className: 'dmp-group-title' }, L('模型匹配', 'Matching models') + ' · ' + modelHits.reduce((a, x) => a + x.models.length, 0)),
modelHits.map((x) => h('div', { key: x.row.id, className: 'dmp-row', style: { alignItems: 'flex-start' } },h('div', { className: 'dmp-main', onClick: () => onOpen(x.row.id) },h('div', { className: 'dmp-name' },x.row.label || x.row.id,
isExperimentalProvider(x.row) ? h('span', { style: { fontWeight: 400, fontSize: 12, color: 'var(--dmp-warn)' } }, L('（测试中）', ' (Beta)')) : null),h('div', { className: 'dmp-tags' }, x.models.slice(0, 12).map((m) => h(Tag, { key: m.region + ':' + m.id, text: m.name }))),
x.models.length > 12 ? h('div', { className: 'dmp-sub', style: { marginTop: 4 } }, L('还有 ', 'and ') + (x.models.length - 12) + L(' 个…', ' more…')) : null),h('button', { className: 'dmp-btn', onClick: () => onOpen(x.row.id) }, L('管理', 'Manage'))))) : null,h('div', { className: 'dmp-group' },
h('div', { className: 'dmp-group-title', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },h('span', null, L('国内供应商', 'China') + ' · ' + cnAll.length),hiddenCount > 0 ? h('span', {className: 'dmp-inline',style: { gap: 6, fontWeight: 400, cursor: 'pointer' },
title: L('打开显示测试中的供应商，关闭隐藏', 'Turn on to show beta providers, off to hide'),onClick: toggleShowHidden,},h('span', { className: 'dmp-sub' }, L('已隐藏', 'Hidden') + '（' + hiddenCount + '）'),h(Switch, {on: showHidden,
onClick: (e) => { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); toggleShowHidden() },})) : null),cnPart.items.length ? cnPart.items.map(rowEl) : h('div', { className: 'dmp-note' }, L('没有匹配的国内供应商', 'No matching China providers')),
cnPart.hidden > 0 ? h('div', { style: { padding: '8px 12px', textAlign: 'center' } },
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setExpandCn(true) }, L(`展开更多未接入服务商（还有 ${cnPart.hidden} 个）`, `Show ${cnPart.hidden} more providers`))) : (shouldCollapse && expandCn && cnAll.filter((r) => !configured(r)).length > COLLAPSE_UNCONFIGURED_LIMIT ? h('div', { style: { padding: '8px 12px', textAlign: 'center' } },
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setExpandCn(false) }, L('收起未接入列表', 'Collapse list'))) : null)),h('div', { className: 'dmp-group' },h('div', { className: 'dmp-group-title' }, L('国外供应商', 'Global') + ' · ' + glAll.length),
glPart.items.length ? glPart.items.map(rowEl) : h('div', { className: 'dmp-note' }, L('没有匹配的国外供应商', 'No matching Global providers')),glPart.hidden > 0 ? h('div', { style: { padding: '8px 12px', textAlign: 'center' } },
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setExpandGl(true) }, L(`展开更多未接入服务商（还有 ${glPart.hidden} 个）`, `Show ${glPart.hidden} more providers`))) : (shouldCollapse && expandGl && glAll.filter((r) => !configured(r)).length > COLLAPSE_UNCONFIGURED_LIMIT ? h('div', { style: { padding: '8px 12px', textAlign: 'center' } },
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setExpandGl(false) }, L('收起未接入列表', 'Collapse list'))) : null)))}
const NO_CATALOG_GUIDANCE = {doubao: {
text: () => L('上方「豆包工作（官方 OpenAPI）」面板可授权并使用豆包工作对话模型（默认助手 doubao/account-agent）；网页 Cookie 仅用于签到，不提供模型直连。如需按量 API Key 直连豆包大模型，可使用内置「火山方舟」。', 'Use the Doubao Work (Official OpenAPI) panel above for Doubao Work chat models (default doubao/account-agent). Web cookies are only for check-in.'),},xiaohuanxiong: {
text: () => L('支持直读本机桌面端 ~/.box-agent/config/auth.json 或通过下方「网页授权登录（免 DevTools）」接入多个账号；已挂载标准 OpenAI 对话转发、模型目录、积分查询与 429 限流多账号自动切换。注意：官方生产场景建议使用内置「商汤日日新 SenseNova」。', 'Reads local desktop auth.json or loopback web login for multi-account OpenAI chat forwarding with 429 failover. For production, use official SenseNova API.'),
targetId: 'sensenova',targetLabel: () => L('前往「商汤日日新 SenseNova」 →', 'Open SenseNova →'),},meoo: {
text: () => L('本插件已内置秒悟 Meoo 项目密钥对话：meoo 项目（meoo cloud pull-env 生成的 .env）里的 meoo_project_service_v1.* 密钥可直连 https://api.meoo.host/meoo-ai/compatible-mode/v1/chat/completions（OpenAI 兼容，生产网关；pre-api.meoo.host 为预发环境不可用），模型以 GET /models 动态返回为准（2026-12 实测：qwen3.8-flash / qwen4-max / qwen3.8-max / deepseek-v4.1-flash-1017 / deepseek-v4-pro-0813，默认 qwen3.8-flash）。若对话返回 403「项目不存在或未处于可用状态」，请到秒悟网页端解冻项目。meoo_ak_ 密钥仍仅限开放平台 OpenAPI（建站/应用生成），不支持标准对话。', 'Meoo project keys (meoo_project_service_v1.* from a project .env) connect to the OpenAI-compatible production gateway https://api.meoo.host/meoo-ai/compatible-mode/v1; available models come from GET /models dynamically. If chat returns 403 "project unavailable", unfreeze the project on the Meoo web console. meoo_ak_ keys remain OpenAPI-only.'),
targetId: 'meoo',targetLabel: () => L('前往「秒悟 Meoo」控制台解冻项目 →', 'Open Meoo console →'),},'github-copilot': {
text: () => L('推荐使用「账号 / 登录」页的官方设备码 OAuth 登录（免找 hosts.json），也支持自动复用本机 ~/.config/github-copilot/hosts.json 或 GITHUB_COPILOT_TOKEN；短期推理 JWT 自动交换与刷新。', 'Use the official Device Code OAuth login on the Account tab, or reuse local hosts.json / GITHUB_COPILOT_TOKEN. Short-lived JWTs refresh automatically.'),},kiro: {
text: () => L('自动读取本机 ~/.aws/sso/cache 登录缓存或 kiro-auth.json。因原生 AWS Q EventStream 协议尚未内置直连，对话需在接口地址填入您的 OpenAI 兼容网关（如自建 kiro2api）。', 'Reads local ~/.aws/sso/cache or kiro-auth.json. Pair with your own OpenAI-compatible gateway URL (e.g. kiro2api) for chat forwarding.'),},comate: {
text: () => L('实验性通道（高风控）：仅读取用户显式填入的 License JWT（comate-auth.json / COMATE_LICENSE），不内置任何第三方密钥。非官方调用可能触犯服务条款，请谨慎使用。', 'Experimental (high risk): only uses user-supplied License JWT with no embedded vendor keys. Unofficial access may violate ToS.'),},'local-proxy': {
text: () => L('手动填写您本机运行的 OpenAI 兼容代理地址（如 http://127.0.0.1:8317/v1），密钥可选留空。本插件绝不静默扫描本机端口，也不读取任何第三方代理配置文件。', 'Manually enter your local OpenAI-compatible proxy URL (e.g. http://127.0.0.1:8317/v1). Never scans ports or reads external proxy configs.'),
},}
const CTX_PRESETS = [32768, 65536, 131072, 200000, 262144, 524288, 1000000]
function contextOptionsFor (m, savedVal) {const maxCtx = Number(m?.contextWindow || 0) || 0
const vals = []
const seen = new Set()
for (const p of CTX_PRESETS) {if (maxCtx > 0 && p >= maxCtx) continue
if (seen.has(p)) continue
seen.add(p)
vals.push(p)}
const sv = Number(savedVal || 0) || 0
if (sv > 0 && sv !== maxCtx && !seen.has(sv)) {vals.push(sv)
vals.sort((a, b) => a - b)}
return { maxCtx, vals }}
function ModelTable ({ sourceId, models, selected, contextOverrides, onSelect, searchable, onOpenProvider }) {const [q, setQ] = useState('')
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
useEffect(() => {const nextCtx = {}
const ov = contextOverrides && typeof contextOverrides === 'object' ? contextOverrides : {}
const ovLower = {}
for (const [k, v] of Object.entries(ov)) {const n = Number(v)
if (Number.isFinite(n) && n >= 1024) ovLower[String(k).toLowerCase()] = Math.floor(n)}
for (const m of models) {const idStr = String(m.id || '')
const bare = idStr.replace(/^[^/]+\//, '')
const full = sourceId ? `${sourceId}/${bare}` : idStr
const hit = ovLower[idStr.toLowerCase()] ?? ovLower[full.toLowerCase()] ?? ovLower[bare.toLowerCase()]
if (hit) nextCtx[m.id] = hit
}
setCtxMap(nextCtx)}, [contextOverrides, models, sourceId])
useEffect(() => {const exact = new Set()
const lower = new Set()
for (const s of (selected || [])) {const str = String(s || '').trim()
if (!str) continue
const bare = str.replace(/^[^/]+\//, '')
exact.add(str); exact.add(bare)
lower.add(str.toLowerCase()); lower.add(bare.toLowerCase())}
setSel(new Set(models.filter((m) => {const idStr = String(m.id || '')
const bare = idStr.replace(/^[^/]+\//, '')
return exact.has(idStr) || exact.has(bare) || (sourceId && exact.has(sourceId + '/' + bare)) || lower.has(bare.toLowerCase())}).map((m) => m.id)))}, [selected, models, sourceId])
useEffect(() => () => { stopBatchRef.current = true }, [])
const rowKey = (m) => m.region + '::' + m.id
const isRowPassed = (m) => {const tr = tests[rowKey(m)]
return tr ? tr.state === 'ok' : m.health?.status === 'ok'
}
const classifyFailReason = (msg) => {const s = String(msg || '')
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
return s.replace(/^直连测试失败（|）$/g, '').slice(0, 18)}
const regionShown = models.filter((m) => {const r = normRegion(m.region)
if (region !== 'all' && r !== region) return false
if (!q) return true
const ql = q.toLowerCase()
return m.name.toLowerCase().includes(ql) || m.id.toLowerCase().includes(ql) || String(m.group || '').toLowerCase().includes(ql) || String(m.desc || '').toLowerCase().includes(ql)})
const passedInView = regionShown.filter(isRowPassed)
const shown = onlyPassed ? passedInView : regionShown
const flip = (id) => setSel((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
const failBreakdown = useMemo(() => {const counts = {}
for (const m of regionShown) {const tr = tests[rowKey(m)]
if (tr?.state !== 'fail') continue
const r = classifyFailReason(tr.message) || L('其他失败', 'Other')
counts[r] = (counts[r] || 0) + 1
}
return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 4)}, [tests, regionShown])
const testOne = async (m) => {const k = rowKey(m)
setTests((prev) => ({ ...prev, [k]: { state: 'testing', message: L('测试中…', 'Testing…') } }))
try {const r = await api('POST', '/models/test', {model: m.id,sourceId: sourceId || '',region: m.region === 'global' && sourceId === 'trae' ? 'ai' : (m.region || 'cn'),})
const ok = r?.ok === true
const message = r?.message || (ok ? L('连通正常', 'OK') : L('未通过', 'Failed'))
const next = { state: ok ? 'ok' : 'fail', ms: r?.ms ?? null, via: r?.via || '', message }
setTests((prev) => ({ ...prev, [k]: next }))
return { ok, message }} catch (e) {const message = e.message || String(e)
setTests((prev) => ({ ...prev, [k]: { state: 'fail', ms: null, via: '', message } }))
return { ok: false, message }}}
const testBatch = async () => {const picked = shown.filter((m) => sel.has(m.id))
const queue = picked.length ? picked : shown
if (!queue.length) return
stopBatchRef.current = false
setBatchState({ running: true, done: 0, total: queue.length, ok: 0, fail: 0, stopReason: '' })
let okCount = 0
let failCount = 0
let streakReject = 0
let stopReason = ''
for (let i = 0; i < queue.length; i++) {if (stopBatchRef.current) break
const { ok, message } = await testOne(queue[i])
if (ok) {okCount++
streakReject = 0
} else {failCount++
if (/access_rejected|unapproved channel|渠道拒绝|未检测到.*可用凭据/i.test(String(message || ''))) {streakReject++
if (streakReject >= 2 && i + 1 < queue.length) {stopReason = L('检测到上游渠道拒绝访问，已提前停止剩余测试', 'Upstream channel rejection detected; stopped remaining tests early')
setBatchState({ running: false, done: i + 1, total: queue.length, ok: okCount, fail: failCount, stopReason })
return
}} else {streakReject = 0
}}
setBatchState({ running: !stopBatchRef.current && i + 1 < queue.length, done: i + 1, total: queue.length, ok: okCount, fail: failCount, stopReason })}
setBatchState((prev) => ({ ...prev, running: false, stopReason }))}
const renderCaps = (m) => {const tags = []
if (m.reasoning) tags.push(h(Tag, { key: 'r', text: L('推理', 'Reasoning'), tone: 'accent' }))
if (m.multimodal) tags.push(h(Tag, { key: 'v', text: L('多模态', 'Vision'), tone: 'ok' }))
if (m.toolCall) tags.push(h(Tag, { key: 't', text: L('工具', 'Tools'), tone: 'accent' }))
if (m.fastMode) tags.push(h(Tag, { key: 'fm', text: L('极速', 'Fast'), tone: 'ok' }))
if (!tags.length && m.textCap) tags.push(h(Tag, { key: 'tx', text: L('文本', 'Text') }))
if (m.paid === false) tags.push(h(Tag, { key: 'f', text: L('免费', 'Free'), tone: 'ok' }))
else if (m.paid === true) tags.push(h(Tag, { key: 'p', text: L('计费', 'Paid') }))
return tags.length ? h('div', { className: 'dmp-tags' }, tags) : null
}
const renderRate = (m) => {if (m.creditDisplay) return m.creditDisplay
if (m.creditMultiplier) return '×' + m.creditMultiplier
return ''
}
const renderConn = (m) => {const k = rowKey(m)
const tr = tests[k]
let badge
if (tr?.state === 'testing') {badge = h(Tag, { text: L('测试中…', 'Testing…'), tone: 'accent' })} else if (tr?.state === 'ok') {const prefix = tr.via === 'channel-catalog' ? L('接口可用', 'Available') : L('连通', 'OK')
badge = h('span', { title: tr.message }, h(Tag, { text: prefix + (tr.ms != null ? ' ' + tr.ms + 'ms' : ''), tone: 'ok' }))} else if (tr?.state === 'fail') {const shortReason = classifyFailReason(tr.message)
badge = h('span', { title: tr.message, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },h(Tag, { text: L('失败', 'Failed'), tone: 'bad' }),
shortReason ? h('span', { className: 'dmp-row-meta', style: { fontSize: 11, maxWidth: 96, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, shortReason) : null)} else if (m.health?.status === 'ok') {
badge = h('span', { title: L('上次验证：', 'Verified: ') + fmtTime(m.health.at) }, h(Tag, { text: L('已验证', 'Verified'), tone: 'ok' }))} else if (m.health?.status === 'broken') {badge = h('span', { title: m.health.message || m.health.reason || '' }, h(Tag, { text: L('异常', 'Broken'), tone: 'bad' }))} else {
badge = h(Tag, { text: L('未测', 'Untested') })}
return h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'nowrap' } },badge,h('button', {type: 'button',className: 'dmp-btn sm',disabled: tr?.state === 'testing' || batchState.running,onClick: () => void testOne(m),}, L('测一下', 'Test')))}
return h('div', null,h('div', { className: 'dmp-inline', style: { marginBottom: 8 } },searchable ? h('input', { className: 'dmp-input', style: { maxWidth: 200 }, placeholder: L('搜索模型…', 'Search models'), value: q, onChange: (e) => setQ(e.target.value) }) : null,
h('button', { className: 'dmp-btn' + (region === 'all' ? ' primary' : ''), onClick: () => setRegion('all') }, L('全部', 'All')),h('button', { className: 'dmp-btn' + (region === 'cn' ? ' primary' : ''), onClick: () => setRegion('cn') }, L('国内', 'China')),
h('button', { className: 'dmp-btn' + (region === 'global' ? ' primary' : ''), onClick: () => setRegion('global') }, L('国际', 'Global')),h('span', { className: 'dmp-grow' }),h('span', { className: 'dmp-row-meta' }, L('已选 ', 'Selected ') + sel.size),batchState.running
? h('button', { className: 'dmp-btn danger', onClick: () => { stopBatchRef.current = true } }, L('停止测试', 'Stop') + ` (${batchState.done}/${batchState.total})`)
: h('button', { className: 'dmp-btn', disabled: !shown.length, onClick: () => void testBatch() }, sel.size ? L('测试已选', 'Test selected') : L('测试全部', 'Test all')),h('button', {className: 'dmp-btn' + (onlyPassed ? ' primary' : ''),disabled: !passedInView.length && !onlyPassed,
title: L('仅显示当前区域中已测试通过或已验证的模型', 'Filter to show only passed/verified models'),onClick: () => setOnlyPassed((v) => !v),
}, L(`仅看通过 (${passedInView.length})`, `Passed only (${passedInView.length})`)),
h('button', {className: 'dmp-btn',disabled: !passedInView.length,title: L('把当前区域勾选状态更新为：只勾选测试通过 / 已验证的模型', 'Select only passed/verified models in the current view'),onClick: () => setSel((prev) => {const next = new Set(prev)
for (const m of regionShown) {if (isRowPassed(m)) next.add(m.id)
else next.delete(m.id)}
return next
}),
}, L(`选择已通过 (${passedInView.length})`, `Select passed (${passedInView.length})`)),
h('button', { className: 'dmp-btn', onClick: () => setSel((prev) => new Set([...prev, ...shown.map((m) => m.id)])) }, L('全选当前', 'Select shown')),
h('button', { className: 'dmp-btn', onClick: () => setSel((prev) => { const next = new Set(prev); for (const m of shown) next.delete(m.id); return next }) }, L('取消当前', 'Deselect shown')),h('button', { className: 'dmp-btn', onClick: () => setSel(new Set()) }, L('全部取消', 'Clear all')),h('button', {
className: 'dmp-btn primary',onClick: () => {const overridesPayload = {}
const metaList = []
for (const m of models) {
const bare = String(m.id || '').replace(/^[^/]+\//, '')
const normKey = sourceId ? `${sourceId}/${bare}` : String(m.id || '')
overridesPayload[normKey] = ctxMap[m.id] ? Number(ctxMap[m.id]) : null
const hasFriendlyName = !!(m.name && String(m.name).trim() && String(m.name).trim().toLowerCase() !== bare.toLowerCase())
if (hasFriendlyName || m.contextWindow || m.maxOutputTokens || m.creditDisplay || m.creditMultiplier || m.multimodal || m.reasoning) {metaList.push({id: bare,...(hasFriendlyName ? { name: String(m.name).trim() } : {}),...(m.contextWindow > 0 ? { contextWindow: Number(m.contextWindow) } : {}),
...(m.maxOutputTokens > 0 ? { maxOutputTokens: Number(m.maxOutputTokens) } : {}),...(m.creditDisplay ? { creditDisplay: m.creditDisplay } : {}),...(m.creditMultiplier > 0 ? { creditMultiplier: Number(m.creditMultiplier) } : {}),...(m.multimodal ? { multimodal: true } : {}),...(m.reasoning ? { reasoning: true } : {}),})
}}
onSelect(Array.from(sel), overridesPayload, metaList)},}, L('保存选择', 'Save'))),batchState.total > 0 ? h('div', { className: 'dmp-note', style: { marginTop: 0, marginBottom: 6 } },
L(`连通性测试进度：${batchState.done}/${batchState.total} · 通过 ${batchState.ok} · 失败 ${batchState.fail}`,
`Connectivity test: ${batchState.done}/${batchState.total} · OK ${batchState.ok} · Failed ${batchState.fail}`) +
(failBreakdown.length ? '（' + failBreakdown.map(([k, n]) => `${k} ${n}`).join(' · ') + '）' : '') +
(batchState.stopReason ? ' · ' + batchState.stopReason : '')) : null,h('div', {className: 'dmp-scroll',onScroll: (e) => {const el = e?.currentTarget
if (el && renderLimit < shown.length && el.scrollTop + el.clientHeight >= el.scrollHeight - 120) {setRenderLimit((n) => Math.min(shown.length, n + MODEL_RENDER_STEP))}},}, h('table', { className: 'dmp-table' },h('thead', null, h('tr', null,h('th', { style: { width: 32 } }, ''),h('th', null, L('模型', 'Model')),
h('th', null, L('上下文', 'Context')),h('th', null, L('倍率', 'Rate')),h('th', null, L('能力', 'Capability')),h('th', null, L('区域', 'Region')),h('th', null, L('连通性', 'Connectivity')))),h('tbody', null, (() => {if (!shown.length) return h('tr', null, h('td', { colSpan: 7, className: 'dmp-empty' }, L('暂无模型数据', 'No models')))
const visibleModels = shown.length > renderLimit ? shown.slice(0, renderLimit) : shown
const rows = visibleModels.map((m) => h('tr', { key: rowKey(m) },h('td', null, h('input', { type: 'checkbox', checked: sel.has(m.id), onChange: () => flip(m.id) })),(() => {
const bareId = String(m.id || '').replace(/^[^/]+\//, '')
const showId = bareId && m.name && bareId.toLowerCase() !== String(m.name).trim().toLowerCase()
const subText = [showId ? bareId : '', m.desc || m.group || ''].filter(Boolean).join(' · ')
const tipText = [m.name, showId ? `(${bareId})` : '', m.desc || ''].filter(Boolean).join(' ')
return h('td', { title: tipText || m.id },h('div', { style: { fontWeight: 500, whiteSpace: 'normal', wordBreak: 'break-word' } }, m.name),
subText ? h('div', { className: 'dmp-sub', style: { maxWidth: 'clamp(160px, 28vw, 340px)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: subText }, subText) : null)})(),h('td', {className: 'dmp-num',
title: (m.contextWindow ? L('最大上下文：', 'Max context: ') + fmt(m.contextWindow) : '') + (m.maxOutputTokens ? L(' · 最大输出：', ' · Max out: ') + fmt(m.maxOutputTokens) : ''),},(() => {const { maxCtx, vals } = contextOptionsFor(m, ctxMap[m.id])
return h('select', {className: 'dmp-input',style: { padding: '2px 6px', fontSize: 12, minWidth: 88, maxWidth: 120 },'aria-label': L('上下文长度', 'Context window'),value: ctxMap[m.id] ? String(ctxMap[m.id]) : '',onChange: (e) => {const val = e.target.value ? Number(e.target.value) : 0
setCtxMap((prev) => {const next = { ...(prev || {}) }
if (val > 0) next[m.id] = val
else delete next[m.id]
return next
})},},h('option', { value: '' }, maxCtx > 0 ? L('最大 (' + fmtCtx(maxCtx) + ')', 'Max (' + fmtCtx(maxCtx) + ')') : L('默认', 'Default')),vals.map((v) => h('option', { key: v, value: String(v) }, fmtCtx(v))))})(),
m.maxOutputTokens ? h('div', { className: 'dmp-row-meta' }, L('出 ', 'Out ') + fmtCtx(m.maxOutputTokens)) : null),h('td', { className: 'dmp-num', style: { whiteSpace: 'nowrap' } }, renderRate(m)),h('td', null, renderCaps(m)),h('td', { style: { whiteSpace: 'nowrap' } }, regionLabel(m.region)),
h('td', { style: { whiteSpace: 'nowrap' } }, renderConn(m))))
if (visibleModels.length < shown.length) {rows.push(h('tr', { key: '__dmp_more_models__' },h('td', { colSpan: 7, style: { textAlign: 'center', padding: '10px 8px' } },
h('span', { className: 'dmp-sub', style: { marginRight: 10 } }, L(`已渲染 ${visibleModels.length} / ${shown.length} 个模型`, `Rendered ${visibleModels.length} / ${shown.length}`)),
h('button', { type: 'button', className: 'dmp-btn sm', style: { marginRight: 6 }, onClick: () => setRenderLimit((n) => Math.min(shown.length, n + MODEL_RENDER_STEP)) }, L(`加载更多 (+${MODEL_RENDER_STEP})`, `Load more (+${MODEL_RENDER_STEP})`)),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setRenderLimit(shown.length) }, L(`展开全部 (${shown.length})`, `Show all (${shown.length})`)))))
}
return rows
})()))),!models.length && NO_CATALOG_GUIDANCE[sourceId] ? h('div', { className: 'dmp-alert warn', style: { marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' } },h('span', null, NO_CATALOG_GUIDANCE[sourceId].text()),NO_CATALOG_GUIDANCE[sourceId].targetId && onOpenProvider
? h('button', {type: 'button',className: 'dmp-btn primary sm',onClick: () => onOpenProvider(NO_CATALOG_GUIDANCE[sourceId].targetId),}, NO_CATALOG_GUIDANCE[sourceId].targetLabel())
: null) : null)}
function toYmd (ts) {const d = new Date(ts)
return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')}
const USAGE_AUTO_REFRESH_MS = 15000
const USAGE_FOCUS_THROTTLE_MS = 5000
const USAGE_PROVIDER_LABELS = {codearts: 'CodeArts',officeace: '果办 OfficeAce',workbuddy: 'WorkBuddy','workbuddy-global': 'WorkBuddy 国际站','workbuddy-ai': 'WorkBuddy 国际站',trae: 'Trae','trae-global': 'Trae Global','trae-ai': 'Trae Global','trae-cdp': 'Trae CDP',qoder: 'Qoder','qoder-global': 'Qoder Global',
qwenwork: '千问办公','qwenwork-global': '千问办公国际站',lobsterai: '网易有道龙虾',meoo: '秒悟 Meoo',doubao: '豆包','doubao-cdp': '豆包 CDP',xiaohuanxiong: '商汤小浣熊',dashscope: '阿里云百炼',siliconflow: '硅基流动',deepseek: 'DeepSeek','deepseek-account': 'DeepSeek 账号',zhipu: '智谱',moonshot: 'Moonshot / Kimi',minimax: 'MiniMax',
modelscope: '魔搭 ModelScope',openrouter: 'OpenRouter',scnet: '国家超算',}
function usageProviderLabel (raw) {const k = String(raw || '').replace(/^dsh-model-/i, '')
return USAGE_PROVIDER_LABELS[k] || k || raw
}
function UsagePane ({ provider, credits }) {const [range, setRange] = useState('7d')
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
const loadCredits = useCallback(() => {return api('GET', '/credit/lines').then((r) => setLines((r && r.lines) || [])).catch(() => {})}, [])
const loadUsage = useCallback(({ silent = false, refreshCredits = false } = {}) => {const seq = ++reqSeqRef.current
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
.then((r) => {if (seq !== reqSeqRef.current) return
setErr('')
setD(r)
setUpdatedAt(new Date())
if (range !== 'custom' && !silent && r?.from && r?.to) {setFromDate(toYmd(r.from))
setToDate(toYmd(r.to))}})
.catch((e) => {if (seq !== reqSeqRef.current) return
if (e?.code === 'invalid_range' && range === 'custom') {setErr(L('不支持的用量时间段（后端服务尚未重启到最新代码，请完全退出并重新启动 DSH 后再试）。', 'Unsupported range (backend still running old version; restart DSH).'))} else {setErr(e.message)}})
.finally(() => {if (seq === reqSeqRef.current) setLoading(false)})}, [range, provider, groupBy, customQuery.from, customQuery.to, loadCredits])
useEffect(() => {if (prevProviderRef.current !== provider) {prevProviderRef.current = provider
setD(null)}
void loadUsage({ silent: false })
return () => { reqSeqRef.current++ }}, [loadUsage, provider])
useEffect(() => { void loadCredits() }, [loadCredits])
useEffect(() => {const timer = setInterval(() => {if (!isPageHidden()) void loadUsage({ silent: true, refreshCredits: true })}, USAGE_AUTO_REFRESH_MS)
const onVisible = () => {if (isPageHidden()) return
if (Date.now() - lastFetchRef.current >= USAGE_FOCUS_THROTTLE_MS) {void loadUsage({ silent: true, refreshCredits: true })}}
const unsubSse = typeof subscribeDmpEvents === 'function'
? subscribeDmpEvents(['usage', 'credit'], onVisible)
: () => {}
window.addEventListener('focus', onVisible)
if (typeof document !== 'undefined' && document.addEventListener) {document.addEventListener('visibilitychange', onVisible)}
return () => {unsubSse()
clearInterval(timer)
window.removeEventListener('focus', onVisible)
if (typeof document !== 'undefined' && document.removeEventListener) {document.removeEventListener('visibilitychange', onVisible)}}}, [loadUsage])
useEffect(() => {if (scrollRef.current && d?.series?.length) {scrollRef.current.scrollLeft = scrollRef.current.scrollWidth
}}, [d?.series?.length, range, groupBy])
const selectPreset = (k) => {setSelectedSlot(null)
setCustomQuery({ from: '', to: '' })
setRange(k)
if (k === '1d') setGroupBy('hour')
else if (k === '12w' || k === '12m') setGroupBy('week')
else setGroupBy('day')}
const applyCustomDates = (nextFrom, nextTo) => {const f = nextFrom != null ? nextFrom : fromDate
const t = nextTo != null ? nextTo : toDate
if (!f || !t) return
setSelectedSlot(null)
setRange('custom')
setCustomQuery({ from: f, to: t })
const spanDays = Math.abs(Date.parse(t) - Date.parse(f)) / 86400000
if (spanDays <= 2 && groupBy !== 'hour') setGroupBy('day')
else if (spanDays > 90 && groupBy === 'hour') setGroupBy('week')}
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
const fmtShortDay = (ts) => {const x = new Date(ts)
return (x.getMonth() + 1) + '/' + x.getDate()}
const bucketLabel = (b) => {const x = new Date(b.t)
if (effGroup === 'hour') return fmtShortDay(b.t) + ' ' + String(x.getHours()).padStart(2, '0') + ':00'
if (effGroup === 'week') return fmtShortDay(b.t) + '~' + fmtShortDay(b.endT || (b.t + 6 * 86400000))
return fmtShortDay(b.t)}
const bucketAxisLabel = (b) => {const x = new Date(b.t)
if (effGroup === 'hour') return String(x.getHours()).padStart(2, '0') + ':00'
if (effGroup === 'week') return fmtShortDay(b.t) + '~' + fmtShortDay(b.endT || (b.t + 6 * 86400000))
return fmtShortDay(b.t)}
const activeBucket = selectedSlot != null ? series.find((x) => x.t === selectedSlot) || null : null
const activeHit = activeBucket && activeBucket.promptTokens > 0
? Math.min(100, Math.round(((activeBucket.cached || 0) / activeBucket.promptTokens) * 1000) / 10)
: 0
const tableModels = activeBucket ? (activeBucket.models || []) : (d?.byModel || [])
const canShowHour = range === '1d' || (range === 'custom' && fromDate && toDate && Math.abs(Date.parse(toDate) - Date.parse(fromDate)) <= 13 * 86400000)
return h('div', null,h('div', { className: 'dmp-inline', style: { marginBottom: 8 } },h('div', { className: 'dmp-range', style: { marginBottom: 0 } },RANGES.map(([k, lb]) => h('button', { key: k, className: 'dmp-range-btn' + (range === k ? ' on' : ''), onClick: () => selectPreset(k) }, lb))),
h('span', { className: 'dmp-grow' }),updatedAt ? h('span', { className: 'dmp-row-meta' }, L('更新于 ' + updatedAt.toLocaleTimeString('zh-CN', { hour12: false }) + ' · 每 15 秒自动更新', 'Updated ' + updatedAt.toLocaleTimeString('en-US', { hour12: false }) + ' · auto 15s')) : null,
h('button', { type: 'button', className: 'dmp-btn sm', disabled: loading, onClick: () => void loadUsage({ silent: true, refreshCredits: true }) }, loading ? L('刷新中…', 'Refreshing…') : L('刷新', 'Refresh')),d?.source ? h(Tag, {text: d.source === 'ledger+gateway'
? L('来源：调用账本 + 实时网关', 'Source: Ledger + Live')
: d.source === 'ledger'
? L('来源：调用账本', 'Source: Ledger')
: L('来源：本机网关统计', 'Source: Local gateway'),}) : null),h('div', { className: 'dmp-inline', style: { marginBottom: 10, fontSize: 12 } },h('span', { className: 'dmp-row-meta' }, L('开始', 'From')),h('input', {type: 'date',className: 'dmp-date-input',value: fromDate,max: toDate || undefined,
onChange: (e) => { const v = e.target.value; setFromDate(v); if (v && toDate) applyCustomDates(v, toDate) },}),h('span', { className: 'dmp-row-meta' }, L('截至', 'To')),h('input', {type: 'date',className: 'dmp-date-input',value: toDate,min: fromDate || undefined,
onChange: (e) => { const v = e.target.value; setToDate(v); if (fromDate && v) applyCustomDates(fromDate, v) },}),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => applyCustomDates() }, L('查看', 'Apply')),
range === 'custom' ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => selectPreset('7d') }, L('重置', 'Reset')) : null),err ? h('div', { className: 'dmp-alert err' }, err) : null,h('div', { className: 'dmp-quota' },h('div', { className: 'dmp-quota-title' }, L('额度', 'Quota')),
h('div', { className: 'dmp-quota-name' }, (line && (line.label || line.id)) || provider || L('全部供应商', 'All providers')),h('div', { className: 'dmp-row-meta', style: { marginTop: 4 } },liveCredit != null
? L('剩余积分 ' + fmtTokens(liveCredit), 'Credits ' + fmtTokens(liveCredit))
: provider
? L('该供应商暂无可统计积分', 'No recorded credits for this provider')
: (lines.length ? L('合计剩余 ' + fmtTokens(lines.reduce((a, b) => a + (Number(b.amount) || 0), 0)), 'Total ' + fmtTokens(lines.reduce((a, b) => a + (Number(b.amount) || 0), 0))) : L('还没有可统计的积分线路', 'No credit lines yet')))),h('div', { className: 'dmp-metrics' },
h('div', { className: 'dmp-metric' }, h('div', { className: 'dmp-metric-label' }, rangeLabel), h('div', { className: 'dmp-metric-value' }, d ? fmtTokens(t.tokens) : '—', h('span', { className: 'dmp-metric-unit' }, 'Token'))),
h('div', { className: 'dmp-metric' }, h('div', { className: 'dmp-metric-label' }, L('缓存命中率', 'Cache hit')), h('div', { className: 'dmp-metric-value' }, String(hit), h('span', { className: 'dmp-metric-unit' }, '%'))),
h('div', { className: 'dmp-metric' }, h('div', { className: 'dmp-metric-label' }, L('输出', 'Output')), h('div', { className: 'dmp-metric-value' }, d ? fmtTokens(t.output) : '—')),
h('div', { className: 'dmp-metric' }, h('div', { className: 'dmp-metric-label' }, L('调用次数', 'Requests')), h('div', { className: 'dmp-metric-value' }, d ? fmt(t.requests) : '—'))),!d
? h('div', { className: 'dmp-note' }, err ? L('读取失败', 'Load failed') : L('正在读取用量…', 'Loading usage…'))
: series.length
? h('div', { className: 'dmp-chart' },h('div', { className: 'dmp-chart-head' },h('b', null, L('Token 走势', 'Token trend')),h('span', { className: 'dmp-row-meta' },(effGroup === 'hour' ? L('按小时', 'by hour') : effGroup === 'week' ? L('按周', 'by week') : L('按天', 'by day')) +
' · ' + series.length + (effGroup === 'hour' ? L(' 小时', 'h') : effGroup === 'week' ? L(' 周', 'w') : L(' 天', 'd')) +
L('（点击柱子看详情，多时可左右滑动）', ' (click bar for details; scroll horizontally)')),h('span', { className: 'dmp-grow' }),canShowHour ? h('button', { type: 'button', className: 'dmp-btn sm' + (effGroup === 'hour' ? ' primary' : ''), onClick: () => { setSelectedSlot(null); setGroupBy('hour') } }, L('按小时', 'Hour')) : null,
h('button', { type: 'button', className: 'dmp-btn sm' + (effGroup === 'day' ? ' primary' : ''), onClick: () => { setSelectedSlot(null); setGroupBy('day') } }, L('按天', 'Day')),
h('button', { type: 'button', className: 'dmp-btn sm' + (effGroup === 'week' ? ' primary' : ''), onClick: () => { setSelectedSlot(null); setGroupBy('week') } }, L('按周', 'Week'))),h('div', { ref: scrollRef, className: 'dmp-chart-scroll' },
h('div', { className: 'dmp-chart-bars', style: { minWidth: Math.max(100, series.length * (effGroup === 'week' ? 74 : 42)) + 'px' } },series.map((x) => {const isSel = selectedSlot === x.t
const zero = !(x.tokens > 0)
return h('div', {key: x.t,className: 'dmp-chart-col' + (effGroup === 'week' ? ' week' : '') + (isSel ? ' selected' : ''),title: bucketLabel(x) + ' · ' + fmtTokens(x.tokens || 0) + (x.requests ? ' · ' + fmt(x.requests) + ' req' : ''),onClick: () => setSelectedSlot((prev) => (prev === x.t ? null : x.t)),},h('div', {
className: 'dmp-chart-bar' + (zero ? ' zero' : ''),style: { height: zero ? 3 : Math.max(5, (x.tokens / maxTok) * 148) },}),h('div', { className: 'dmp-chart-x' }, bucketAxisLabel(x)))}))),activeBucket ? h('div', { className: 'dmp-bucket-detail' },h('div', { className: 'dmp-inline' },
h('strong', { style: { fontSize: 12.5 } }, L('已选时段：', 'Selected: ') + bucketLabel(activeBucket)),h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setSelectedSlot(null) }, L('查看全部', 'Show all'))),h('div', { className: 'dmp-meta', style: { marginTop: 0 } },
h('span', null, 'Token ' + fmtTokens(activeBucket.tokens || 0)),h('span', null, L('输入 ', 'In ') + fmtTokens(activeBucket.input || 0)),h('span', null, L('缓存读 ', 'Cache ') + fmtTokens(activeBucket.cached || 0) + ' (' + activeHit + '%)'),h('span', null, L('输出 ', 'Out ') + fmtTokens(activeBucket.output || 0)),
h('span', null, L('请求 ', 'Req ') + fmt(activeBucket.requests || 0)))) : null,d.byProvider?.length ? h('div', { className: 'dmp-legend' }, d.byProvider.slice(0, 6).map((x, i) => {const cc = ['#3b82f6', '#22c55e', '#f59e0b', '#a855f7', '#ef4444', '#06b6d4'][i % 6]
return h('div', { key: x.provider, className: 'dmp-legend-item' }, h('span', { className: 'dmp-legend-dot', style: { background: cc } }), (x.label || usageProviderLabel(x.provider)) + ' · ' + fmtTokens(x.tokens) + (x.share != null ? ' · ' + x.share + '%' : ''))})) : null)
: h('div', { className: 'dmp-note' }, L('这段时间没有用量记录。', 'No usage in this range.')),(tableModels.length > 0 || activeBucket) ? h('div', { style: { marginTop: 12 } },h('div', { className: 'dmp-sub', style: { marginBottom: 4 } }, activeBucket
? L('按模型明细（已筛选：' + bucketLabel(activeBucket) + '）', 'By model (' + bucketLabel(activeBucket) + ')')
: L('按模型明细', 'By model')),tableModels.length
? h('table', { className: 'dmp-table' },h('thead', null, h('tr', null, h('th', null, L('模型', 'Model')), h('th', null, L('请求', 'Req')), h('th', null, L('输入', 'In')), h('th', null, L('缓存读', 'Cache')), h('th', null, L('输出', 'Out')), h('th', null, 'Token'))),
h('tbody', null, tableModels.slice(0, 25).map((m) => h('tr', { key: JSON.stringify([m.provider, m.model]) },h('td', null, provider ? m.model : usageProviderLabel(m.provider || '') + ' / ' + m.model),h('td', { className: 'dmp-num' }, fmt(m.requests)),h('td', { className: 'dmp-num' }, fmtTokens(m.input)),
h('td', { className: 'dmp-num' }, fmtTokens(m.cached || 0)),h('td', { className: 'dmp-num' }, fmtTokens(m.output)),h('td', { className: 'dmp-num' }, fmtTokens(m.tokens))))))
: h('div', { className: 'dmp-note' }, L('该时段没有调用记录。', 'No calls in this period.'))) : null)}
function BrowserLogin ({ ch, mode, defaultTarget = 'primary', onClose, onSaved }) {const meta = WEB_LOGIN[ch.id]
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
const closeSessRemote = useCallback((sObj) => {if (sObj && sObj.id) {void api('POST', '/channels/' + encodeURIComponent(ch.id) + '/web-login/auto/' + encodeURIComponent(sObj.id) + '/close', {}).catch(() => {})}}, [ch.id])
useEffect(() => () => {if (sessRef.current) {closeSessRemote(sessRef.current)
sessRef.current = null
}}, [closeSessRemote])
if (!meta) return null
const first = meta.fields[0]
const handleClose = () => {if (sessRef.current) { closeSessRemote(sessRef.current); sessRef.current = null }
onClose()}
const openLocal = () => {try {
const targetUrl = region === 'ai' && ch.id === 'trae' && url === 'https://www.trae.cn' ? 'https://www.trae.ai' : (url || meta.url)
openSafeUrl(targetUrl)} catch (e) { setErr(e.message) }}
const pasteClip = async () => {try {const t = await navigator.clipboard.readText()
if (t && first) {setVals((v) => ({ ...v, [first.key]: t.trim() }))
setMsg(L('已从剪贴板读取（' + t.trim().length + ' 字符）。', 'Pasted from clipboard (' + t.trim().length + ' chars).'))} else {setMsg(L('剪贴板为空，请先复制凭据。', 'Clipboard is empty.'))}} catch { setErr(L('读不到剪贴板，请直接粘贴到输入框。', 'Cannot read clipboard; please paste manually.')) }}
const startControlled = async () => {setErr(''); setCaptureMeta(null); setBusy(true); setMsg(L('正在唤起独立浏览器…', 'Launching a dedicated browser…'))
if (sessRef.current) { closeSessRemote(sessRef.current); sessRef.current = null; setSess(null) }
try {
const targetUrl = region === 'ai' && ch.id === 'trae' && url === 'https://www.trae.cn' ? 'https://www.trae.ai' : (url || meta.url)
const r = await api('POST', '/channels/' + encodeURIComponent(ch.id) + '/web-login/auto/start', { url: targetUrl })
const s = (r && r.session) || r || {}
if (!s.id) throw new Error(L('没有拿到浏览器会话。', 'No browser session returned.'))
setSess(s)
setMsg(L('独立浏览器已打开，请在窗口里完成登录后点「抓取凭据」。', 'Browser launched. Sign in there, then click Capture.'))} catch (e) { setErr(e.message); setMsg('') } finally { setBusy(false) }}
const readLocal = async () => {setErr(''); setBusy(true); setMsg(L('正在读取本机浏览器 / 客户端登录态…', 'Reading local browser / client credentials…'))
try {const raw = await api('POST', '/channel/action', { id: ch.id, action: 'read-local', region })
const r = (raw && raw.data && typeof raw.data === 'object') ? raw.data : raw
if (r && r.ok && r.fields && Object.keys(r.fields).length) {setVals((v) => ({ ...v, ...r.fields }))
if (r.label && !/^(Edge|Chrome|Brave|Chromium)\s+(Default|Profile\s*\d+)$/i.test(String(r.label).trim()) && !label.trim()) setLabel(String(r.label))
setMsg(L('已直接读取（' + (r.source || ch.label) + '），请核对后点「保存并启用」。', 'Loaded from ' + (r.source || ch.label) + '.'))} else {setMsg('')
setErr((r && r.hint) || L('未在本机 Edge / Chrome 浏览器或客户端里检测到有效登录态，请使用「唤起浏览器登录」或手动粘贴。', 'No local browser/client credential found.'))}} catch (e) { setMsg(''); setErr(e.message) }
finally { setBusy(false) }}
const capture = async () => {if (!sess || !sess.id) return
setErr(''); setBusy(true); setMsg(L('正在读取浏览器登录信息…', 'Reading browser session…'))
try {const d = await api('POST', '/channels/' + encodeURIComponent(ch.id) + '/web-login/auto/' + encodeURIComponent(sess.id) + '/capture', {})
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
: L('没抓到可用凭据（站点：' + ((d && d.host) || '?') + '）。请确认已登录并停留在登录后的页面再重试，或手动粘贴。', 'No credential found on ' + ((d && d.host) || '?') + '. Make sure you are signed in, then retry or paste manually.'))} catch (e) { setErr(e.message); setMsg('') } finally { setBusy(false) }}
const save = async () => {setErr('')
const method = targetSlot === 'secondary' && ch.id === 'xiaohuanxiong' ? 'slot2' : meta.method
const body = { method }
if (meta.hasRegion) body.region = region
if (label.trim()) body.label = label.trim()
for (const f of meta.fields) {const v = String(vals[f.key] || '').trim()
const fl = tv(f.label)
if (!v && !f.optional) { setErr(L('请填写「' + fl + '」', 'Please fill in ' + fl)); return }
if (v) body[f.key] = v
}
setSaving(true)
try {const endpoint = '/channels/' + encodeURIComponent(ch.id) + '/auth-methods/' + (targetSlot === 'secondary' ? 'secondary' : 'primary-method')
await api('POST', endpoint, body)
if (sessRef.current) { closeSessRemote(sessRef.current); sessRef.current = null }
onSaved?.(); onClose()} catch (e) { setErr(e.message) } finally { setSaving(false) }}
const title = (mode === 'local' ? L('本地浏览器登录 · ', 'Local browser sign-in · ') : L('唤起浏览器登录 · ', 'Dedicated browser sign-in · ')) + ch.label
return h(Modal, { title, onClose: handleClose },h('p', { style: { margin: '0 0 10px', fontSize: 12, opacity: 0.82, lineHeight: 1.55 } }, tv(meta.hint)),h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
h('select', { className: 'dmp-select', style: { flex: '0 0 130px' }, value: targetSlot, onChange: (e) => setTargetSlot(e.target.value) },h('option', { value: 'primary' }, L('存为主用凭据', 'Save as primary')),h('option', { value: 'secondary' }, L('存为备用凭据', 'Save as secondary'))),
meta.hasRegion ? h('select', { className: 'dmp-select', style: { flex: '0 0 160px' }, value: region, onChange: (e) => {const next = e.target.value
setRegion(next)
if (ch.id === 'trae') setUrl(next === 'ai' ? 'https://www.trae.ai' : 'https://www.trae.cn')
} }, meta.regions.map(([rv, rl]) => h('option', { key: rv, value: rv }, tv(rl)))) : null,h('input', { className: 'dmp-input', style: { flex: '1 1 200px' }, value: label, placeholder: L('备注名（可选）', 'Label (optional)'), onChange: (e) => setLabel(e.target.value) })),
h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },h('input', { className: 'dmp-input', value: url, onChange: (e) => setUrl(e.currentTarget.value), placeholder: meta.url, style: { flex: '1 1 240px' } }),mode === 'local'
? h('button', { type: 'button', className: 'dmp-btn primary', onClick: openLocal }, L('打开登录页', 'Open login page'))
: h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void startControlled() }, sess ? L('重新唤起', 'Relaunch') : L('唤起浏览器', 'Launch browser'))),mode === 'local'
? h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 } },h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void readLocal() }, L('直接读取', 'Read local')),
h('button', { type: 'button', className: 'dmp-btn', onClick: () => void pasteClip() }, L('读剪贴板', 'Paste clipboard')),h('span', { style: { opacity: 0.72, fontSize: 12 } }, '直接读取本机 Edge / Chrome 浏览器登录态（未命中时回退读取本机客户端凭据）；也可复制后点「读剪贴板」。'))
: h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 } },h('button', { type: 'button', className: 'dmp-btn', disabled: busy || !sess, onClick: () => void capture() }, L('抓取凭据', 'Capture credential')),
h('span', { style: { opacity: 0.72, fontSize: 12 } }, L('独立临时浏览器窗口，不动你日常浏览器的登录态。', 'Isolated temporary profile.'))),msg ? h('div', { className: 'dmp-alert ok', style: { color: '#166534' } }, msg) : null,captureMeta ? h('div', { style: { fontSize: 11, opacity: 0.72, marginBottom: 8 } },
L('站点：', 'Host: ') + (captureMeta.host || '—') +
' · Cookie: ' + ((captureMeta.cookieNames || []).join(', ') || L('无', 'none')) +
((captureMeta.storageKeys || []).length ? ' · Storage: ' + captureMeta.storageKeys.join(', ') : '')) : null,meta.fields.map((f) => h('div', { key: f.key, style: { marginBottom: 8 } },h('div', { style: { fontSize: 12, opacity: 0.78, marginBottom: 4 } }, tv(f.label)),f.multiline
? h('textarea', { className: 'dmp-textarea', rows: 3, value: vals[f.key] || '', placeholder: f.placeholder || '', onChange: (e) => setVals((v) => ({ ...v, [f.key]: e.currentTarget.value })) })
: h('input', { className: 'dmp-input', type: f.secret ? 'password' : 'text', value: vals[f.key] || '', placeholder: f.placeholder || '', onChange: (e) => setVals((v) => ({ ...v, [f.key]: e.currentTarget.value })) }))),err ? h('div', { className: 'dmp-alert err', role: 'alert' }, err) : null,
h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 12 } },h('button', { type: 'button', className: 'dmp-btn', disabled: saving, onClick: handleClose }, L('取消', 'Cancel')),
h('button', { type: 'button', className: 'dmp-btn primary', disabled: saving, onClick: () => void save() }, saving ? L('保存中…', 'Saving…') : L('保存并启用', 'Save & enable'))))}
function channelFieldSpecs (channelId, method) {if (!method || method.startsWith('local_') || method === 'scan_cookie') return []
if (channelId === 'trae') {return [{ key: 'accessToken', label: 'Access Token / JWT', secret: true, multiline: true },{ key: 'deviceId', label: L('设备 ID（可选）', 'Device ID (optional)'), optional: true },]
}
if (channelId === 'codearts') {return [{ key: 'accessKeyId', label: 'Access Key ID' },{ key: 'secretAccessKey', label: 'Secret Access Key', secret: true },{ key: 'token', label: L('Security Token（可选）', 'Security Token (optional)'), secret: true, optional: true },]
}
if (channelId === 'qoder') return [{ key: 'pat', label: 'PAT', secret: true, multiline: true }]
if (channelId === 'officeace' || channelId === 'doubao') return [{ key: 'cookie', label: 'Cookie', secret: true, multiline: true }]
if (channelId === 'xiaohuanxiong') return [{ key: 'token', label: 'xhx_token', secret: true, multiline: true }]
if (channelId === 'meoo') {return [{ key: 'token', label: 'Access Token', secret: true, multiline: true },
{ key: 'baseUrl', label: L('官方地址（可选，默认 https://meoo.com）', 'Base URL (optional)'), optional: true, placeholder: 'https://meoo.com' },
]
}
if (channelId === 'qwenwork') {return [{ key: 'token', label: 'Access Token', secret: true, multiline: true },
{ key: 'apiOrigin', label: L('API 地址（可选，默认 https://gateway.qwenwork.cn）', 'API Origin (optional)'), optional: true, placeholder: 'https://gateway.qwenwork.cn' },
{ key: 'deviceId', label: L('设备 ID（可选）', 'Device ID (optional)'), optional: true },]
}
if (channelId === 'lobsterai') {return [{ key: 'token', label: 'Access Token', secret: true, multiline: true },{ key: 'refreshToken', label: L('Refresh Token（可选）', 'Refresh Token (optional)'), secret: true, optional: true, multiline: true },
{ key: 'apiOrigin', label: L('API 地址（可选，默认 https://lobsterai-server.youdao.com）', 'API Origin (optional)'), optional: true, placeholder: 'https://lobsterai-server.youdao.com' },
]
}
return [{ key: 'token', label: 'Token', secret: true, multiline: true }]
}
function AccountSlot ({ id, slot, slotId, active, kind, busy, officialUrl, allowEmptyKey, allowLoopback, onSave, onSwitch, onClear, onOAuth, onImportOAuth }) {const options = (slot?.availableMethods || []).filter((o) => o && typeof o.method === 'string')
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
useEffect(() => {setMethod(slot?.method || options[0]?.method || '')
if (slot?.region) setRegion(slot.region)}, [slot?.method, slot?.region])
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
const submitSource = () => {if (isLocalNoKey) {onSave(slotId, { method }).then((ok) => { if (ok) setExpanded(false) })
return
}
const body = { method, key: secret.trim() }
if (base.trim()) body.baseUrl = base.trim()
else if (slot?.baseUrl && method === 'remote') body.baseUrl = slot.baseUrl
if (label.trim()) body.label = label.trim()
onSave(slotId, body).then((ok) => {if (ok) { setSecret(''); setBase(''); setLabel(''); setExpanded(false) }})}
const submitChannel = () => {const body = { method }
if (label.trim()) body.label = label.trim()
if (id === 'trae' || id === 'qoder') body.region = region || 'cn'
if (!isAutoChannel) {for (const f of chFields) {const v = String(chVals[f.key] || '').trim()
if (v) body[f.key] = v
}}
onSave(slotId, body).then((ok) => {if (ok) { setChVals({}); setLabel(''); setExpanded(false) }})}
const submitImport = () => {const txt = oauthJson.trim()
if (!txt) return
onImportOAuth(txt, label.trim()).then((ok) => {if (ok) { setOauthJson(''); setShowImport(false); setExpanded(false) }})}
const pickJsonFile = (ev) => {const file = ev.target.files && ev.target.files[0]
if (!file) return
const reader = new FileReader()
reader.onload = () => setOauthJson(String(reader.result || ''))
reader.readAsText(file)}
const chMissingRequired = isChannel && !isAutoChannel && chFields.some((f) => !f.optional && !String(chVals[f.key] || '').trim())
const srcMissingRequired = isSourceKey && ((method !== 'remote' && !allowEmptyKey && !secret.trim()) || ((method === 'remote' || allowLoopback) && !(base.trim() || slot?.baseUrl)))
return h('div', { className: 'dmp-slot-card' + (isActive ? ' active' : '') },h('div', { className: 'dmp-slot-head' },h('b', { style: { fontSize: 13 } }, title),h('span', { className: 'dmp-grow' }),isActive ? h(Tag, { text: L('当前生效', 'Active'), tone: 'accent' }) : h(Tag, { text: L('未启用', 'Standby') }),
h(Tag, { text: configured ? L('已配置', 'Configured') : L('未配置', 'Not set'), tone: configured ? 'ok' : 'warn' })),h('dl', { className: 'dmp-slot-rows' },h('dt', null, L('登录方式', 'Method')), h('dd', null, slot?.methodLabel || '—'),
h('dt', null, L('账户 / 凭据', 'Account')), h('dd', null, slot?.maskedAccount || slot?.maskedKey || '—'),slot?.region ? [h('dt', { key: 'rl' }, L('区域', 'Region')), h('dd', { key: 'rv' }, regionLabel(slot.region))] : null,
slot?.baseUrl ? [h('dt', { key: 'bl' }, L('地址', 'Endpoint')), h('dd', { key: 'bv' }, slot.baseUrl)] : null,h('dt', null, L('验证记录', 'Verified')), h('dd', null, slot?.verifiedAt ? fmtTime(slot.verifiedAt) : L('暂无记录', 'Not recorded'))),
slot?.detail ? h('p', { className: 'dmp-note', style: { margin: 0 } }, slot.detail) : null,h('div', { className: 'dmp-detail-actions', style: { marginTop: 'auto', paddingTop: 4 } },isActive
? h(Tag, { text: L('正在使用', 'In use'), tone: 'ok' })
: h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy || !configured, onClick: () => onSwitch(slotId) }, L('切换至此账户', 'Use this slot')),
options.length ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => setExpanded((v) => !v) }, expanded ? L('收起配置', 'Hide') : (configured ? L('修改 / 换方式', 'Edit') : L('配置凭据', 'Configure'))) : null,
showOfficialBtn ? h('button', { type: 'button', className: 'dmp-btn sm', title: safeOfficialUrl, onClick: () => { try { openSafeUrl(safeOfficialUrl) } catch {   } } }, officialLabel) : null,
slotId === 'secondary' && configured ? h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: busy, onClick: onClear }, L('移除备用', 'Remove')) : null),expanded ? h('div', { className: 'dmp-slot-drawer' },h('label', null, L('登录方式', 'Method'),
h('select', { className: 'dmp-select', value: method, disabled: busy, onChange: (e) => { setMethod(e.target.value); setSecret(''); setBase(''); setChVals({}) } },options.map((o) => h('option', { key: o.method, value: o.method }, o.label || o.method)))),h('label', null, L('备注名（可选）', 'Label (optional)'),
h('input', { className: 'dmp-input', value: label, placeholder: slot?.label || '', disabled: busy, onChange: (e) => setLabel(e.target.value) })),isChannel ? h(React.Fragment, null,(id === 'trae' || id === 'qoder') && !isAutoChannel ? h('label', null, L('站点区域', 'Region'),
h('select', { className: 'dmp-select', value: region || 'cn', disabled: busy, onChange: (e) => setRegion(e.target.value) },h('option', { value: 'cn' }, L('国内站', 'China')),h('option', { value: id === 'trae' ? 'ai' : 'global' }, L('国际站', 'Global')))) : null,chFields.map((f) => h('label', { key: f.key }, f.label,f.secret
? h(SecretInput, { value: chVals[f.key] || '', placeholder: f.placeholder || '', disabled: busy, multiline: f.multiline, onChange: (e) => setChVals((v) => ({ ...v, [f.key]: e.target.value })) })
: h('input', { className: 'dmp-input', value: chVals[f.key] || '', placeholder: f.placeholder || '', disabled: busy, onChange: (e) => setChVals((v) => ({ ...v, [f.key]: e.target.value })) }))),h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy || chMissingRequired, onClick: submitChannel },
isAutoChannel ? L('切回本机自动读取', 'Switch to local auto-read') : L('保存渠道凭据', 'Save credential'))) : null,!isChannel && isSourceKey ? h(React.Fragment, null,h('label', null, allowEmptyKey ? L('API Key / 令牌（免 Key 服务可留空）', 'API key / token (optional for no-key service)') : L('API Key / 令牌（不回显已有密钥）', 'API key / token'),
h(SecretInput, { value: secret, placeholder: allowEmptyKey ? L('免 Key（可留空）', 'Optional (leave empty)') : '', disabled: busy, onChange: (e) => setSecret(e.target.value) })),
h('label', null, allowLoopback ? L('本机代理地址（必填，绝不自动扫端口）', 'Local proxy endpoint (required, never auto-scanned)') : L('接口地址（可选；远程兼容服务必填）', 'Endpoint (required for remote)'),
h('input', { className: 'dmp-input', value: base, placeholder: slot?.baseUrl || (allowLoopback ? 'http://127.0.0.1:8317/v1' : 'https://…'), disabled: busy, onChange: (e) => setBase(e.target.value) })),
h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy || srcMissingRequired, onClick: submitSource }, L('验证并保存', 'Verify & save'))) : null,
!isChannel && isLocalNoKey ? h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: submitSource }, L('切换为此方式', 'Switch to this method')) : null,isSourceOAuth ? h('div', { style: { display: 'grid', gap: 6 } },h('div', { className: 'dmp-detail-actions' },
h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => onOAuth(slotId) }, slotId === 'secondary' ? L('发起备用网页授权', 'Start secondary OAuth') : L('发起网页授权', 'Start OAuth')),
slotId === 'secondary' ? h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => setShowImport((v) => !v) }, L('导入 OAuth JSON', 'Import OAuth JSON')) : null),showImport && slotId === 'secondary' ? h('div', { style: { display: 'grid', gap: 6 } },h('div', { className: 'dmp-inline' },
h('input', { ref: fileRef, type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: pickJsonFile }),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => fileRef.current && fileRef.current.click() }, L('选择 JSON 文件', 'Choose JSON file'))),
h('textarea', { className: 'dmp-textarea', rows: 4, value: oauthJson, placeholder: L('粘贴包含 access_token / refresh_token 的 OAuth JSON…', 'Paste OAuth JSON…'), onChange: (e) => setOauthJson(e.target.value) }),
h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy || !oauthJson.trim(), onClick: submitImport }, L('导入并保存为备用', 'Import as secondary'))) : null) : null) : null)}
function OAuthSessionCard ({ session, busy, onCheck, onSubmitCallback, onCancel }) {const [paste, setPaste] = useState('')
if (!session) return null
const statusTone = session.status === 'ok' ? 'ok' : (session.status === 'error' || session.status === 'cancelled' ? 'bad' : 'accent')
return h('div', { className: 'dmp-oauth-box' },h('div', { className: 'dmp-inline' },h('strong', null, session.secondary ? L('备用 OAuth 授权进行中', 'Secondary OAuth session') : L('OAuth 网页授权进行中', 'OAuth session')),h(Tag, { text: session.status || 'pending', tone: statusTone }),h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: onCheck }, L('查询状态', 'Check')),h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: busy, onClick: onCancel }, L('取消', 'Cancel'))),
session.instructions ? h('p', { className: 'dmp-note', style: { margin: 0 } }, session.instructions) : null,session.userCode ? h('div', { className: 'dmp-inline' },h('span', { className: 'dmp-sub' }, L('设备授权码：', 'Device code:')),h('span', { className: 'dmp-code-pill' }, session.userCode),
h(CopyBtn, { text: session.userCode, label: L('复制授权码', 'Copy code') })) : null,session.url ? h('div', { className: 'dmp-inline' },h('button', { type: 'button', className: 'dmp-btn primary sm', onClick: () => { try { openSafeUrl(session.url) } catch {   } } }, L('再次打开授权页', 'Open auth page')),
h('span', { className: 'dmp-row-meta', style: { overflowWrap: 'anywhere' } }, session.url)) : null,session.needsPaste ? h('div', { style: { display: 'grid', gap: 6 } },h('input', {className: 'dmp-input',value: paste,placeholder: session.pasteAny
? L('粘贴授权码或完整跳转链接…', 'Paste code or redirect URL…')
: L('粘贴包含 code= 的完整回调链接（如 http://localhost:…）', 'Paste full redirect URL containing code=…'),
onChange: (e) => setPaste(e.target.value),}),h('div', { className: 'dmp-inline' },h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy || !paste.trim(), onClick: () => onSubmitCallback(paste.trim()).then((ok) => { if (ok) setPaste('') }) }, L('提交授权回调', 'Submit callback')))) : null,
session.error ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, session.error) : null)}
function LoginPane ({ id, kind, onChanged, info, reloadVersion }) {const [am, setAm] = useState(null)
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
useEffect(() => {let alive = true
setError('')
api('GET', path).then((r) => { if (alive) setAm(r) }).catch((e) => { if (alive) setError(e.message) })
if (kind === 'channel') {api('POST', '/channel/load', { id }).then((r) => { if (alive) setAcct(r) }).catch(() => {})} else {api('GET', '/sources/' + encodeURIComponent(id) + '/quota' + (reloadKey > 0 ? '?refresh=1' : '')).then((r) => { if (alive) setQuota(r) }).catch(() => {})}
return () => { alive = false }}, [path, reloadKey, reloadVersion, id, kind])
const refreshQuota = async () => {if (quotaBusy || kind === 'channel') return
setQuotaBusy(true)
try {const r = await api('GET', '/sources/' + encodeURIComponent(id) + '/quota?refresh=1')
setQuota(r)} catch {   }
finally { setQuotaBusy(false) }}
useEffect(() => {if (!session || !session.id || session.status !== 'pending') return undefined
let alive = true
const timer = setInterval(async () => {try {const next = await api('GET', '/login/' + encodeURIComponent(session.id))
if (!alive) return
setSession((prev) => ({ ...(prev || {}), ...next }))
if (next.status === 'ok') {setMsg(next.secondarySaved ? L('备用 OAuth 账号已保存。', 'Secondary OAuth account saved.') : L('网页授权登录成功。', 'OAuth sign-in complete.'))
setReloadKey((k) => k + 1); onChanged?.()} else if (next.status === 'error' || next.status === 'cancelled') {if (next.error) setError(next.error)}} catch {   }}, 2500)
return () => { alive = false; clearInterval(timer) }}, [session?.id, session?.status, onChanged])
const run = async (fn, success, refresh = true) => {if (busy) return false
setBusy(true); setError(''); setMsg('')
try {await fn()
if (success) setMsg(success)
if (refresh) { setReloadKey((k) => k + 1); onChanged?.() }
return true
} catch (e) { setError(e.hint ? `${e.message}（${e.hint}）` : e.message); return false }
finally { setBusy(false) }}
const saveSlot = (slotId, body) => run(() => api('POST', path + (slotId === 'primary' ? '/primary-method' : '/secondary'), body),L('凭据已保存，正在刷新状态…', 'Credential saved; reloading…'),)
const switchSlot = (slotId) => run(() => api('POST', path + '/active', { active: slotId }),L('已切换生效槽位。', 'Switched active slot.'),)
const clearSecondary = () => {setPendingConfirm({title: L('移除备用凭据', 'Remove backup credential'),message: L('确定移除当前备用凭据？移除后只保留主用凭据。', 'Remove the backup credential?'),confirmText: L('确认移除', 'Remove'),onConfirm: () => {setPendingConfirm(null)
void run(() => api('POST', path + '/secondary/logout', {}), L('已移除备用凭据。', 'Secondary removed.'))},})}
const startOAuth = (slotId) => run(async () => {const endpoint = slotId === 'secondary'
? '/sources/' + encodeURIComponent(id) + '/auth-methods/secondary/oauth'
: '/sources/' + encodeURIComponent(id) + '/login'
const r = await api('POST', endpoint, {})
if (!r?.login?.id || !r.login.url) throw new Error(L('未返回有效授权会话。', 'No authorization session returned.'))
setSession({ ...r.login, secondary: slotId === 'secondary' })
try { openSafeUrl(r.login.url) } catch {   }}, L('已发起官方授权，请完成登录。', 'Authorization started.'), false)
const importOAuth = (content, label) => run(() => api('POST', '/sources/' + encodeURIComponent(id) + '/auth-methods/secondary/oauth-import', { content, label }),L('备用 OAuth JSON 已导入。', 'Secondary OAuth JSON imported.'),)
const checkSession = () => run(async () => {const r = await api('GET', '/login/' + encodeURIComponent(session.id))
setSession((prev) => ({ ...(prev || {}), ...r }))
if (r.status === 'ok') { setReloadKey((k) => k + 1); onChanged?.() }
if (r.status === 'error') throw new Error(r.error || L('授权失败或已过期。', 'Authorization failed or expired.'))}, L('已刷新授权状态。', 'Authorization status updated.'), false)
const submitCallback = (redirectUrl) => run(async () => {const r = await api('POST', '/login/' + encodeURIComponent(session.id) + '/callback', { redirectUrl })
setSession((prev) => ({ ...(prev || {}), ...r }))
if (r.status === 'ok') { setReloadKey((k) => k + 1); onChanged?.() }}, L('授权回调已提交，正在更新状态…', 'Callback submitted.'), false)
const cancelOAuth = () => run(async () => {await api('DELETE', '/login/' + encodeURIComponent(session.id))
setSession(null)}, L('已取消授权。', 'Authorization cancelled.'), false)
const accKeyOf = (a) => ((a.region === 'ai' || a.region === 'intl') ? 'global' : (a.region || 'cn')) + '::' + a.id
const setAccounts = (nextKeys, note) => run(async () => {await api('POST', '/channel/action', { id, action: 'set-accounts', accounts: nextKeys })}, note || L('已更新使用账号设置，正在重新读取…', 'Account selection updated; reloading…'), true)
const toggleAccount = (a) => {const cur = new Set(accList.filter((x) => x.active).map(accKeyOf))
const k = accKeyOf(a)
if (cur.has(k)) cur.delete(k)
else cur.add(k)
return setAccounts(Array.from(cur))}
const handleAddAccount = () => {const ext = findExternalChannelSettingsItem(id)
if (ext && typeof ext.click === 'function') {ext.click()
return
}
if (WEB_LOGIN[id]) {setWebMode('local')
return
}
setMsg(L('请在下方「一主一备凭据」中配置新账号凭据。', 'Add credentials in the Primary / Secondary panel below.'))}
const removeAccount = (a) => {
const regText = a.region ? `（${regionLabel(a.region)}）` : ''
setPendingConfirm({title: L('删除账号确认', 'Delete account'),
message: L(`确定删除账号「${a.name}」${regText}？删除前会自动备份原文件（或仅在本插件内隐藏），不影响其他账号。`, `Remove account "${a.name}"? A backup is kept.`),
confirmText: L('确认删除', 'Delete'),onConfirm: () => {setPendingConfirm(null)
if (a.sourceSlot === 'secondary' || a.sourceSlot === 'primary' || /^manual-|^xhx-|^doubao-/.test(String(a.id || ''))) {const isSec = a.sourceSlot === 'secondary' || (!a.sourceSlot && (active === 'secondary' || String(a.id).endsWith('-secondary')))
if (isSec) {void run(() => api('POST', path + '/secondary/logout', {}), L('已移除浏览器/手动备用账号。', 'Removed manual secondary account.'))} else {const defMethod = (am?.primary?.availableMethods || []).find((m) => m?.method && (m.method.startsWith('local_') || m.method === 'scan_cookie'))
if (defMethod) {void run(() => api('POST', path + '/primary-method', { method: defMethod.method }), L('已移除浏览器/手动主账号并切回本机自动读取。', 'Removed manual account.'))} else {void run(() => api('POST', '/channel/action', { id, action: 'remove-account', accountId: a.id, region: a.region || 'cn' }), L('已移除账号。', 'Account removed.'))}
}
return
}
void run(() => api('POST', '/channel/action', { id, action: 'remove-account', accountId: a.id, region: a.region || 'cn' }),L('已删除账号「' + a.name + '」（已自动备份原文件）。', 'Account removed.'),true,)},})}
const active = am?.active === 'secondary' ? 'secondary' : 'primary'
const activeSlot = am?.[active]
const creditNum = info?.credits?.amount ?? (typeof info?.credits === 'number' ? info.credits : null) ?? (kind === 'channel' ? channelCredit(acct) : null)
const statusText = !am ? L('读取中…', 'Loading…')
: kind === 'channel'
? (info?.loggedIn === true ? L('已登录', 'Signed in') : info?.loggedIn === false ? L('未登录', 'Signed out') : L('待检测', 'Pending'))
: activeSlot?.configured ? L('已配置', 'Configured') : L('未配置', 'Not set')
const regions = kind === 'channel' ? channelRegionsSummary(acct) : []
const accList = kind === 'channel' ? channelAccounts(acct) : []
const section = (title, extra, ...children) => h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' }, h('span', null, title), h('span', { className: 'dmp-grow' }), extra),h('div', { className: 'dmp-section-body' }, ...children))
const creditExpiry = kind === 'channel' ? channelCreditExpiry(acct, info?.credits) : null
const expiryColor = creditExpiry?.hoursLeft != null
? (creditExpiry.hoursLeft <= 24 ? 'var(--dmp-bad)' : creditExpiry.hoursLeft <= 168 ? 'var(--dmp-warn)' : undefined)
: undefined
const fmtMoney = (amt, cur) => {if (amt == null || !Number.isFinite(Number(amt))) return '—'
const sym = cur === 'CNY' ? '¥' : cur === 'USD' ? '$' : ''
return sym + Number(amt).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + (sym ? '' : (cur ? ' ' + cur : ''))}
const statItems = [{ lb: L('登录状态', 'Status'), val: statusText },{ lb: L('生效槽位', 'Active slot'), val: active === 'secondary' ? L('备用', 'Secondary') : L('主用', 'Primary') },{ lb: L('登录方式', 'Method'), val: activeSlot?.methodLabel || '—' },
{ lb: L('账号数量', 'Accounts'), val: fmt(info?.accounts ?? (accList.length || (activeSlot?.configured ? 1 : 0))) },{ lb: L('可用模型', 'Models'), val: fmt(info?.models) },{ lb: L('剩余积分', 'Credits'), val: creditNum != null ? fmt(creditNum) : '—' },]
if (creditExpiry && (creditExpiry.amount != null || creditExpiry.expiryMs > 0)) {statItems.push({lb: L('即将到期积分', 'Expiring credits'),val: creditExpiry.amount != null ? fmt(creditExpiry.amount) : '—',color: expiryColor,title: creditExpiry.tooltip || '',})
statItems.push({lb: L('到期时间', 'Expires at'),val: creditExpiry.expiryMs > 0 ? formatExpiryShort(creditExpiry.expiryMs) : '—',color: expiryColor,title: creditExpiry.tooltip || '',})}
if (kind !== 'channel' && quota) {if (quota.balance != null) {const tipParts = []
if (quota.cashBalance != null) tipParts.push(L(`充值余额 ${fmtMoney(quota.cashBalance, quota.currency)}`, `Cash ${fmtMoney(quota.cashBalance, quota.currency)}`))
if (quota.voucherBalance != null) tipParts.push(L(`赠送/代金券 ${fmtMoney(quota.voucherBalance, quota.currency)}`, `Grant ${fmtMoney(quota.voucherBalance, quota.currency)}`))
if (quota.limit != null) tipParts.push(L(`上限 ${fmtMoney(quota.limit, quota.currency)}`, `Limit ${fmtMoney(quota.limit, quota.currency)}`))
if (quota.used != null) tipParts.push(L(`已用 ${fmtMoney(quota.used, quota.currency)}`, `Used ${fmtMoney(quota.used, quota.currency)}`))
statItems.push({lb: L('账户余额', 'Balance'),val: fmtMoney(quota.balance, quota.currency),title: tipParts.join(' · ') || quota.note || '',})} else if (quota.isFreeTier) {statItems.push({lb: L('套餐层级', 'Tier'),val: L('免费层级', 'Free tier'),title: quota.note || '',})}
const rl = quota.rateLimit
if (rl?.remainingRequests != null) {statItems.push({lb: L('剩余请求次数', 'Remaining reqs'),
val: `${fmt(rl.remainingRequests)}${rl.limitRequests != null ? ' / ' + fmt(rl.limitRequests) : ''}${rl.resetRequests ? `（${rl.resetRequests} 后重置）` : ''}`,
title: rl.updatedAt ? L(`捕获于 ${new Date(rl.updatedAt).toLocaleTimeString()}`, `Captured ${new Date(rl.updatedAt).toLocaleTimeString()}`) : '',
})}
if (rl?.remainingTokens != null) {statItems.push({lb: L('剩余 Token 额度', 'Remaining tokens'),
val: `${fmt(rl.remainingTokens)}${rl.limitTokens != null ? ' / ' + fmt(rl.limitTokens) : ''}${rl.resetTokens ? `（${rl.resetTokens} 后重置）` : ''}`,
title: rl.updatedAt ? L(`捕获于 ${new Date(rl.updatedAt).toLocaleTimeString()}`, `Captured ${new Date(rl.updatedAt).toLocaleTimeString()}`) : '',
})}}
const quotaNote = (kind !== 'channel' && quota)
? (quota.error ? L(`余额查询失败：${quota.error}`, `Balance error: ${quota.error}`) : (quota.note || ''))
: ''
return h('div', { className: 'dmp-account-page' },section(L('状态与用量', 'Status & usage'),h('div', { className: 'dmp-inline', style: { gap: 6 } },
kind !== 'channel' && quota?.supported ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: quotaBusy, onClick: () => void refreshQuota() }, quotaBusy ? L('查询中…', 'Checking…') : L('查余额', 'Check balance')) : null,
h(Tag, { text: active === 'secondary' ? L('当前：备用', 'Active: Secondary') : L('当前：主用', 'Active: Primary'), tone: 'accent' })),h('div', { className: 'dmp-feat-grid' }, statItems.map((it) => h('div', { key: it.lb, className: 'dmp-feat-item', title: it.title || undefined },h('span', { className: 'dmp-feat-label' }, it.lb),
h('span', { className: 'dmp-feat-value', style: it.color ? { color: it.color } : undefined }, it.val)))),quotaNote ? h('p', { className: 'dmp-note', style: { marginTop: 8, marginBottom: 0, color: quota?.error ? 'var(--dmp-bad)' : undefined } }, quotaNote) : null,
info?.pricing?.text ? h('p', { className: 'dmp-note', style: { marginTop: 8, marginBottom: 0 } }, info.pricing.text) : null),kind === 'channel' ? section(L('账号与登录', 'Accounts & sign-in'),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => { setReloadKey((k) => k + 1); onChanged?.() } }, L('重新读取', 'Reload')),h('div', { className: 'dmp-detail-actions' },
ch?.client && ch.clientSync === 'direct' ? h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void run(() => api('POST', '/checkin/open-app', { channel: id }), L('已请求打开客户端，请在窗口里完成登录后点「重新读取」。', 'Client launch requested; sign in then click Reload.'), false) }, L('打开客户端登录', 'Open client')) : null,
WEB_LOGIN[id] ? h('button', { type: 'button', className: 'dmp-btn' + (ch?.clientSync === 'manual' ? ' primary' : ''), disabled: busy, onClick: () => setWebMode('controlled') }, L('唤起浏览器登录', 'Dedicated browser sign-in')) : null,
WEB_LOGIN[id] ? h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => setWebMode('local') }, L('本地浏览器登录', 'Local browser sign-in')) : null,
ch?.client && ch.clientSync === 'manual' ? h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => void run(() => api('POST', '/checkin/open-app', { channel: id }), L('已打开客户端（注意：此客户端登录态不会自动同步给插件，请用浏览器登录或在下方填凭据）。', 'Client opened (credentials do not auto-sync; use browser login or fill credentials below).'), false) }, L('打开客户端（仅启动）', 'Launch client')) : null,
ch?.web ? h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => { try { openSafeUrl(ch.web) } catch (e) { setError(e.message) } } }, L('打开官网', 'Official site')) : null,id === 'meoo' ? h('button', {type: 'button',className: 'dmp-btn',disabled: busy,
title: L('打开秒悟项目页（云服务面板可解冻冻结的项目）', 'Open the Meoo project page (unfreeze frozen projects in its cloud panel)'),onClick: () => {
const u = (accList.find((a) => a.unfreezeUrl) || {}).unfreezeUrl || 'https://meoo.com/chat'
try { openSafeUrl(u) } catch (e) { setError(e.message) }},}, L('解冻项目（网页端）', 'Unfreeze project')) : null),ch?.loginHint ? h('div', { className: 'dmp-alert ' + (ch.clientSync === 'manual' ? 'warn' : 'ok'), style: { marginTop: 8, marginBottom: 4 } }, ch.loginHint) : null,
regions.length ? h('div', { className: 'dmp-region-grid' }, regions.map((rg) => h('div', { key: rg.region, className: 'dmp-region-card' },h('div', { className: 'dmp-inline' },h('span', { className: 'dmp-dot' + (rg.signedIn ? '' : ' err') }),
h('strong', { style: { fontSize: 12.5 } }, regionLabel(rg.region) + L('站', ' site')),h('span', { className: 'dmp-grow' }),h(Tag, { text: rg.signedIn ? L('已登录', 'Signed in') : L('未登录', 'Signed out'), tone: rg.signedIn ? 'ok' : 'warn' })),rg.signedIn
? h('div', { className: 'dmp-row-meta' },[rg.accountName || L('已登录账号', 'Account'), L('模型 ', 'Models ') + rg.models, rg.credits != null ? L('积分 ', 'Credits ') + fmt(rg.credits) : '', rg.checkedIn === true ? L('今日已签', 'Checked in') : rg.checkedIn === false ? L('今日未签', 'Not checked in') : ''].filter(Boolean).join(' · '))
: h('div', { className: 'dmp-row-meta', style: { color: 'var(--dmp-warn)' } }, rg.error || L('未登录该区域', 'Not signed in'))))) : null,accList.length ? h('div', { className: 'dmp-acct-list' },h('div', { className: 'dmp-inline', style: { gap: 6 } },
h('div', { className: 'dmp-sub' }, L('全部账号（共 ' + accList.length + ' 个 · 已选用 ' + accList.filter((x) => x.active).length + ' 个，可多选或全不选）', 'All accounts (' + accList.length + ' total · ' + accList.filter((x) => x.active).length + ' selected)')),h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: handleAddAccount }, L('+ 添加账号', '+ Add account')),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void setAccounts(accList.map(accKeyOf), L('已全部选用。', 'Selected all accounts.')) }, L('全选', 'Select all')),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void setAccounts([], L('已取消全部账号选用。', 'Cleared account selection.')) }, L('全不选', 'Clear all'))),accList.map((a) => h('div', { key: (a.region || '') + '::' + a.id, className: 'dmp-acct-item' + (a.active ? ' active' : '') },
h('span', { className: 'dmp-dot' + (a.status === 'error' ? ' err' : '') }),h('div', { style: { flex: 1, minWidth: 0 } },h('div', { className: 'dmp-name', style: { fontSize: 12.5 } },a.name,a.region ? h(Tag, { text: regionLabel(a.region) }) : null,
a.fromManual ? h(Tag, { text: a.sourceSlot === 'secondary' ? L('浏览器/备用', 'Browser/2nd') : L('浏览器/主用', 'Browser/1st'), tone: 'accent' }) : h(Tag, { text: L('本机', 'Local') }),a.active ? h(Tag, { text: L('使用中', 'In use'), tone: 'ok' }) : h(Tag, { text: L('未选用', 'Off') })),
a.error ? h('div', { className: 'dmp-row-meta', style: { color: 'var(--dmp-bad)' } },a.error,a.unfreezeUrl ? h('button', {type: 'button',className: 'dmp-btn sm',style: { marginLeft: 8, padding: '1px 8px', fontSize: 12 },onClick: () => { try { openSafeUrl(a.unfreezeUrl) } catch (e) { setError(e.message) } },
}, L('前往解冻', 'Unfreeze')) : null) : null),h('span', { className: 'dmp-row-meta dmp-num' }, a.credit != null ? L('剩余 ', 'Credits ') + fmt(a.credit) : L('积分未知', 'Credits N/A')),
h(Switch, { on: !!a.active, disabled: busy, title: a.active ? L('点击停用此账号', 'Disable account') : L('点击启用此账号', 'Enable account'), onClick: () => void toggleAccount(a) }),h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: busy, onClick: () => removeAccount(a) }, L('删除', 'Delete')))))
: h('div', { className: 'dmp-inline', style: { marginTop: 8 } },h('p', { className: 'dmp-note', style: { margin: 0 } }, L('暂未检测到已登录账号；可使用上方客户端登录或浏览器登录接入。', 'No signed-in accounts found yet; sign in above.')),
h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: handleAddAccount }, L('+ 添加账号', '+ Add account')))) : null,error ? h('div', { className: 'dmp-alert err', role: 'alert' }, error) : null,msg ? h('div', { className: 'dmp-alert ok', role: 'status' }, msg) : null,
h(OAuthSessionCard, { session, busy, onCheck: () => void checkSession(), onSubmitCallback: submitCallback, onCancel: () => void cancelOAuth() }),section(L('一主一备凭据', 'Primary / secondary credentials'),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => setReloadKey((k) => k + 1) }, L('刷新', 'Refresh')),am ? h(React.Fragment, null,h('div', { className: 'dmp-account-grid' }, ['primary', 'secondary'].map((slotId) =>
h(AccountSlot, {key: id + ':' + slotId,id,slot: am[slotId],slotId,active,kind,busy,allowEmptyKey: !!am?.allowEmptyKey,allowLoopback: !!am?.allowLoopback,officialUrl: am?.subscribeUrl || info?.subscribeUrl || OFFICIAL_DOCS[id]?.doc || ch?.web || '',onSave: saveSlot,onSwitch: switchSlot,onClear: clearSecondary,
onOAuth: (s) => void startOAuth(s),onImportOAuth: importOAuth,}))),h('div', { className: 'dmp-inline', style: { marginTop: 10 } },kind !== 'channel'
? h('label', { className: 'dmp-inline', style: { cursor: 'pointer', fontSize: 12 } },h('input', {type: 'checkbox',checked: am.autoFailover === true,disabled: busy,
onChange: (e) => { const on = e.target.checked; void run(() => api('POST', path + '/auto-failover', { on }), L('已更新主备自动切换设置。', 'Failover setting updated.')) },}),L('模型测试失败时自动切到备用（非后台实时监控）', 'Auto-switch to secondary on failed model test'))
: h('span', { className: 'dmp-note', style: { margin: 0 } }, L('渠道类支持主备双槽位手动切换；点击「配置凭据」可直接在卡片内填 Token / AK-SK / PAT / Cookie。', 'Supports manual primary/secondary switching directly inside each card.')),am.lastSwitchReason ? h('span', { className: 'dmp-row-meta' },
' · ' + L('上次切换：', 'Last switch: ') + (tv(SWITCH_REASON_TEXT[am.lastSwitchReason]) || am.lastSwitchReason) +
(am.lastSwitchedAt ? ' (' + fmtTime(am.lastSwitchedAt) + ')' : '')) : null))
: h('p', { className: 'dmp-note' }, L('正在读取主备凭据配置…', 'Loading credentials…'))),id === 'trae' ? h(TraeAcpCard, { reloadVersion, onChanged }) : null,id === 'github-copilot' ? h(CopilotDeviceCard, { onChanged: () => { setReloadKey((k) => k + 1); onChanged?.() } }) : null,
id === 'xiaohuanxiong' ? h(RaccoonLoopbackCard, { onChanged: () => { setReloadKey((k) => k + 1); onChanged?.() } }) : null,kind === 'channel' && OFFICIAL_DOCS[id] ? section(L('其他接入方式（官方开发者文档）', 'Other access methods (official docs)'),null,
h('p', { className: 'dmp-note', style: { marginTop: 0 } }, tv(OFFICIAL_DOCS[id].note)),h('div', { className: 'dmp-detail-actions' },h('button', { type: 'button', className: 'dmp-btn', onClick: () => { try { openSafeUrl(OFFICIAL_DOCS[id].doc) } catch {   } } }, L('打开开发者文档', 'Open docs')),
OFFICIAL_DOCS[id].copy ? h(CopyBtn, { text: OFFICIAL_DOCS[id].copy, label: L('复制接口地址', 'Copy API base') }) : null)) : null,webMode && WEB_LOGIN[id] ? h(BrowserLogin, {ch,mode: webMode,defaultTarget: active === 'secondary' ? 'secondary' : 'primary',onClose: () => setWebMode(''),
onSaved: () => { setReloadKey((k) => k + 1); onChanged?.() },}) : null,pendingConfirm ? h(ConfirmModal, {title: pendingConfirm.title,message: pendingConfirm.message,confirmText: pendingConfirm.confirmText,danger: true,busy,onConfirm: pendingConfirm.onConfirm,onCancel: () => setPendingConfirm(null),}) : null)}
function normalizeFailures (payload) {if (Array.isArray(payload)) return payload
if (payload && Array.isArray(payload.items)) return payload.items
return []
}
function DiagPane ({ id, kind }) {return h('div', null,h(DirectForwardCard, { id }),h(DiagInner, { id, kind }))}
function TraeAcpCard ({ reloadVersion, onChanged }) {const [src, setSrc] = useState(null)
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
const load = useCallback(async () => {try {const doc = await api('GET', '/original-accounts/status')
const row = Array.isArray(doc?.sources) ? doc.sources.find((s) => s.id === 'trae') : null
if (row) {setSrc(row)
if (row.exePath) setExePath((prev) => prev || row.exePath)
if (Array.isArray(row.selected)) {setChosen((prev) => (prev.length ? prev : row.selected.map((m) => m.id)))}}} catch {   }}, [])
useEffect(() => {void load()
api('POST', '/original-accounts/trae/acp-detect', {})
.then((r) => { if (r?.exePath) setInstalledExe(r.exePath) })
.catch(() => {})}, [load, reloadVersion])
const detect = async () => {setBusy('detect'); setErr(''); setMsg(''); setNotFound(false)
try {const r = await api('POST', '/original-accounts/trae/acp-detect', {})
if (r?.exePath) {setInstalledExe(r.exePath)
setExePath(r.exePath)
setMsg(L('已检测到官方 Trae CLI：' + r.exePath, 'Detected official Trae CLI: ' + r.exePath))} else {setInstalledExe('')
setNotFound(true)
setMsg(L('未检测到 traex.exe，可点「安装官方 CLI」或在 PowerShell 运行下方命令。', 'traex.exe not found; click Install CLI or run the command below.'))}} catch (e) { setErr(e.message) }
finally { setBusy('') }}
const doInstall = async () => {setPendingAction(null)
setBusy('install'); setErr(''); setMsg(''); setNotFound(false)
try {const r = await api('POST', '/original-accounts/trae/acp-install', {})
if (r?.exePath) {setInstalledExe(r.exePath)
setExePath(r.exePath)}
setMsg(L(
`已安装官方 Trae CLI${r?.version ? ' v' + r.version : ''}（${r?.exePath || ''}）。提示：官方 CLI 要求会员权益才能发送对话，请登录会员账号后再点「保存并启用 ACP」。`,
`Installed official Trae CLI${r?.version ? ' v' + r.version : ''}. Note: membership is required to chat.`,
))
await load()
onChanged?.()} catch (e) { setErr(e.message) }
finally { setBusy('') }}
const doUninstall = async () => {setPendingAction(null)
setBusy('uninstall'); setErr(''); setMsg(''); setCatalog(null); setChosen([]); setTestRes(null)
try {await api('POST', '/original-accounts/trae/acp-uninstall', {})
setExePath('')
setInstalledExe('')
setMsg(L('已卸载官方 Trae CLI 并清除 ACP 配置。', 'Uninstalled official Trae CLI and cleared ACP config.'))
await load()
onChanged?.()} catch (e) { setErr(e.message) }
finally { setBusy('') }}
const save = async () => {setBusy('save'); setErr(''); setMsg('')
try {const r = await api('POST', '/original-accounts/trae/acp-config', { exePath: exePath.trim(), enabled: true })
setMsg(L('已保存并启用 ACP 通道' + (r?.syncWarning ? '（同步提醒：' + r.syncWarning + '）' : '。'), 'Saved and enabled ACP route.'))
await load()
onChanged?.()} catch (e) { setErr(e.message) }
finally { setBusy('') }}
const clear = async () => {setBusy('clear'); setErr(''); setMsg(''); setCatalog(null); setChosen([]); setTestRes(null)
try {await api('POST', '/original-accounts/trae/acp-config', { clear: true })
setExePath('')
setMsg(L('已停用并清除 Trae ACP 配置。', 'Disabled and cleared Trae ACP config.'))
await load()
onChanged?.()} catch (e) { setErr(e.message) }
finally { setBusy('') }}
const pullModels = async () => {setBusy('models'); setErr(''); setMsg('')
try {const r = await api('POST', '/original-accounts/trae/models', {})
const list = Array.isArray(r?.models) ? r.models : []
setCatalog(list)
const prevIds = new Set((src?.selected || []).map((m) => m.id))
const next = list.filter((m) => prevIds.has(m.id)).map((m) => m.id)
setChosen(next.length ? next : list.map((m) => m.id))
setMsg(L('已拉取 ' + list.length + ' 个官方 CLI 模型。', 'Loaded ' + list.length + ' official CLI models.'))} catch (e) { setErr(e.message) }
finally { setBusy('') }}
const saveModels = async () => {setBusy('select'); setErr(''); setMsg('')
try {const r = await api('POST', '/original-accounts/trae/select', { models: chosen })
setMsg(L('已保存 ' + chosen.length + ' 个模型并尝试同步 DSH' + (r?.syncWarning ? '（同步提醒：' + r.syncWarning + '）' : '。'), 'Saved ' + chosen.length + ' models.'))
await load()
onChanged?.()} catch (e) { setErr(e.message) }
finally { setBusy('') }}
const runTest = async () => {setBusy('test'); setErr(''); setMsg(''); setTestRes(null)
try {const model = chosen[0] || src?.selected?.[0]?.id || ''
const r = await api('POST', '/original-accounts/trae/test', { confirm: true, model })
setTestRes({ ok: true, ms: r?.ms || 0, model: r?.model || model, reply: String(r?.answer || '').slice(0, 120) })} catch (e) {setTestRes({ ok: false, message: e.message })} finally { setBusy('') }}
const toggleModel = (mid) => {setChosen((prev) => prev.includes(mid) ? prev.filter((x) => x !== mid) : [...prev, mid])}
const configured = !!src?.configured
const hasCli = !!(installedExe || configured || src?.exePath || exePath.trim())
return h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },h('strong', null, L('官方 CLI（ACP）对话通道', 'Official CLI (ACP) Chat Route')),h(Tag, { text: configured ? L('已启用 ACP', 'ACP enabled') : L('未配置', 'Not configured'), tone: configured ? 'ok' : 'warn' }),
h(Tag, { text: L('官方 CLI 要求会员权益才能发送对话', 'Official CLI requires paid membership to chat'), tone: 'warn' })),h('div', { className: 'dmp-section-body' },h('p', { className: 'dmp-note', style: { marginTop: 0 } },L(
'Trae CN 直连接口当前易触发上游 4011；安装官方 Trae CLI（traex.exe）后，可通过标准 ACP v1 协议在 DSH 内进行只读纯文本对话（不转发工具或图片，不影响现有签到与积分查询）。免费账号无法通过官方 CLI 发送对话，无需安装；会员账号可在终端执行 traex login --from-app（复用本机 Trae IDE 登录态）或 traex login --personal。',
'Trae CN direct API may hit upstream 4011. Using official Trae CLI (traex.exe) via standard ACP v1 enables read-only text chat inside DSH without forwarding tools or images, keeping check-ins and credits intact. Free accounts cannot send chat via the official CLI.',)),
h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', marginBottom: 8 } },h('input', {type: 'text',className: 'dmp-input',style: { flex: '1 1 320px', width: 'auto' },value: exePath,onChange: (e) => setExePath(e.target.value),
placeholder: 'C:\\Users\\...\\AppData\\Local\\Programs\\TraeCLI\\bin\\traex.exe',}),h('button', { type: 'button', className: 'dmp-btn', disabled: !!busy, onClick: () => void detect() },busy === 'detect' ? L('检测中…', 'Detecting…') : L('自动检测 CLI', 'Auto-detect CLI')),
h('button', { type: 'button', className: 'dmp-btn', disabled: !!busy, onClick: () => setPendingAction('install') },busy === 'install' ? L('安装中…', 'Installing…') : L('安装官方 CLI', 'Install CLI')),
hasCli ? h('button', { type: 'button', className: 'dmp-btn danger', disabled: !!busy, onClick: () => setPendingAction('uninstall') },busy === 'uninstall' ? L('卸载中…', 'Uninstalling…') : L('卸载官方 CLI', 'Uninstall CLI')) : null,
h('button', { type: 'button', className: 'dmp-btn primary', disabled: !!busy || !exePath.trim(), onClick: () => void save() },busy === 'save' ? L('保存中…', 'Saving…') : L('保存并启用 ACP', 'Save & enable ACP')),
(configured || src?.exePath) ? h('button', { type: 'button', className: 'dmp-btn danger', disabled: !!busy, onClick: () => void clear() },busy === 'clear' ? L('清除中…', 'Clearing…') : L('停用并清除', 'Disable & clear')) : null),
notFound ? h('div', { className: 'dmp-inline', style: { gap: 8, marginBottom: 8, flexWrap: 'wrap' } },h('code', { style: { fontSize: 12 } }, installCmd),h(CopyBtn, { text: installCmd, label: L('复制安装命令', 'Copy install command') })) : null,
configured ? h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', marginTop: 6 } },h('button', { type: 'button', className: 'dmp-btn', disabled: !!busy, onClick: () => void pullModels() },busy === 'models' ? L('拉取中…', 'Loading…') : L('拉取官方 CLI 模型', 'Fetch CLI models')),
h('button', { type: 'button', className: 'dmp-btn', disabled: !!busy, onClick: () => void runTest() },busy === 'test' ? L('测试中…', 'Testing…') : L('发送测试消息（OK）', 'Send test (OK)')),src?.selected?.length ? h('span', { className: 'dmp-row-meta' },
L('当前已选 ' + src.selected.length + ' 个 CLI 模型', src.selected.length + ' CLI models selected')) : null) : null,Array.isArray(catalog) ? h('div', { style: { marginTop: 8 } },catalog.length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 8 } },
catalog.map((m) => h('label', { key: m.id, className: 'dmp-inline', style: { gap: 4, cursor: 'pointer', fontSize: 12 } },h('input', { type: 'checkbox', checked: chosen.includes(m.id), onChange: () => toggleModel(m.id) }),h('span', null, m.name || m.id))))
: h('p', { className: 'dmp-note' }, L('未返回可选模型；可直接使用默认助手 trae/account-agent。', 'No models listed; default trae/account-agent can still be used.')),catalog.length ? h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: !!busy, onClick: () => void saveModels() },
busy === 'select' ? L('保存中…', 'Saving…') : L('保存模型并同步 DSH', 'Save models & sync DSH')) : null) : null,err ? h('div', { className: 'dmp-alert err', style: { marginTop: 8 } }, err) : null,msg ? h('div', { className: 'dmp-alert ok', style: { marginTop: 8 } }, msg) : null,
testRes ? h('div', { className: 'dmp-alert ' + (testRes.ok ? 'ok' : 'err'), style: { marginTop: 8 } },testRes.ok
? L(`测试通过 · ${testRes.ms}ms` + (testRes.reply ? ` · 回复：${testRes.reply}` : ''), `Passed · ${testRes.ms}ms`)
: L(`测试失败：${testRes.message}`, `Failed: ${testRes.message}`)) : null,
pendingAction === 'install' ? h(ConfirmModal, {title: L('安装官方 Trae CLI', 'Install official Trae CLI'),
message: L('将从字节官方 CDN 下载并校验 Trae CLI（约 220 MB）到 %LOCALAPPDATA%\\Programs\\TraeCLI。注意：官方 CLI 要求会员权益才能发送对话，免费账号无需安装。是否继续？', 'Download and verify Trae CLI (~220 MB) from official CDN. Note: paid membership is required to chat; free accounts do not need it. Continue?'),confirmText: L('确认安装', 'Install'),busy: !!busy,
onConfirm: () => void doInstall(),onCancel: () => setPendingAction(null),}) : null,pendingAction === 'uninstall' ? h(ConfirmModal, {title: L('卸载官方 Trae CLI', 'Uninstall official Trae CLI'),
message: L('确定卸载 %LOCALAPPDATA%\\Programs\\TraeCLI 与 %LOCALAPPDATA%\\TraeCLI，并清除本插件的 Trae ACP 配置？（不影响 Trae IDE 桌面端及签到/积分）', 'Remove TraeCLI directories and clear plugin ACP config? (Does not affect Trae IDE desktop app or check-ins.)'),confirmText: L('确认卸载', 'Uninstall'),danger: true,busy: !!busy,
onConfirm: () => void doUninstall(),onCancel: () => setPendingAction(null),}) : null))}
function CopilotDeviceCard ({ onChanged }) {const [status, setStatus] = useState(null)
const [busy, setBusy] = useState(false)
const [err, setErr] = useState('')
const aliveRef = useRef(true)
const onChangedRef = useRef(onChanged)
onChangedRef.current = onChanged
const notifiedDoneRef = useRef(false)
useEffect(() => () => { aliveRef.current = false }, [])
useEffect(() => {api('GET', '/channels/github-copilot/device-login/status')
.then((s) => { if (aliveRef.current) setStatus(s) })
.catch(() => {})}, [])
useEffect(() => {if (!status?.running) return undefined
const ms = Math.max(5000, (Number(status.interval) || 5) * 1000)
const id = setInterval(() => {api('POST', '/channels/github-copilot/device-login/poll', {})
.then((s) => {if (!aliveRef.current) return
setStatus(s)
if (s?.phase === 'done' && !notifiedDoneRef.current) {notifiedDoneRef.current = true
onChangedRef.current?.()}})
.catch(() => {})}, ms)
return () => clearInterval(id)}, [status?.running, status?.interval])
const startLogin = async () => {setBusy(true); setErr(''); notifiedDoneRef.current = false
try {const s = await api('POST', '/channels/github-copilot/device-login/start', {})
if (aliveRef.current) setStatus(s)} catch (e) {if (aliveRef.current) setErr(e?.message || L('发起设备码登录失败', 'Failed to start device login'))} finally {if (aliveRef.current) setBusy(false)}}
const cancelLogin = async () => {setBusy(true); setErr('')
try {const s = await api('POST', '/channels/github-copilot/device-login/cancel', {})
if (aliveRef.current) setStatus(s)} catch (e) {if (aliveRef.current) setErr(e?.message || L('取消失败', 'Failed to cancel'))} finally {if (aliveRef.current) setBusy(false)}}
const phase = status?.phase || 'idle'
const tone = phase === 'done' ? 'ok' : (phase === 'error' || phase === 'expired') ? 'bad' : status?.running ? 'accent' : ''
const phaseText = phase === 'waiting' ? L('等待浏览器授权…', 'Waiting for authorization…')
: phase === 'exchanging' ? L('换票与拉取模型中…', 'Exchanging token…')
: phase === 'done' ? L('已登录并保存', 'Signed in')
: phase === 'expired' ? L('已超时', 'Expired')
: phase === 'cancelled' ? L('已取消', 'Cancelled')
: phase === 'error' ? L('失败', 'Error')
: L('就绪', 'Ready')
return h('section', { className: 'dmp-section', style: { marginTop: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('一键设备码登录（RFC 8628 Device Code）', 'One-click Device Code Sign-in')),h(Tag, { text: phaseText, tone })),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
h('p', { className: 'dmp-note', style: { margin: 0 } },L('点击下方按钮获取 8 位设备码，在浏览器打开 GitHub 授权页输入设备码完成登录，完成后自动保存并拉取可用模型（无需手工查找 hosts.json）。','Click below to get an 8-char device code, authorize on GitHub in your browser, and models will sync automatically.')),
status?.userCode ? h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', padding: '8px 10px', border: '1px solid var(--dmp-line)', borderRadius: 6 } },h('span', { style: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 18, fontWeight: 700, letterSpacing: '0.12em' } }, status.userCode),
h(CopyBtn, { text: status.userCode, label: L('复制设备码', 'Copy code') }),
status.verificationUri ? h('button', { type: 'button', className: 'dmp-btn primary sm', onClick: () => { try { openSafeUrl(status.verificationUri) } catch (e) { setErr(e.message) } } }, L('打开 github.com/login/device', 'Open GitHub Device Page')) : null) : null,
h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },!status?.running
? h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void startLogin() }, L('发起设备码登录', 'Start device sign-in'))
: h('button', { type: 'button', className: 'dmp-btn danger', disabled: busy, onClick: () => void cancelLogin() }, L('取消等待', 'Cancel'))),status?.message ? h('div', { className: 'dmp-alert ' + (phase === 'error' || phase === 'expired' ? 'err' : 'ok'), style: { margin: 0 } }, status.message) : null,
(err || status?.error) ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, err || status.error) : null))}
function RaccoonLoopbackCard ({ onChanged }) {const [status, setStatus] = useState(null)
const [slot, setSlot] = useState('primary')
const [busy, setBusy] = useState(false)
const [err, setErr] = useState('')
const aliveRef = useRef(true)
const onChangedRef = useRef(onChanged)
onChangedRef.current = onChanged
const notifiedDoneRef = useRef(false)
useEffect(() => () => { aliveRef.current = false }, [])
const poll = useCallback(async () => {try {const s = await api('GET', '/channels/xiaohuanxiong/loopback-login/status')
if (!aliveRef.current) return
setStatus(s)
if (s?.phase === 'done' && !notifiedDoneRef.current) {notifiedDoneRef.current = true
onChangedRef.current?.()}} catch {   }}, [])
useEffect(() => {void poll()}, [poll])
useEffect(() => {if (!status?.running) return undefined
const id = setInterval(() => { void poll() }, 1800)
return () => clearInterval(id)}, [status?.running, poll])
const startLogin = async () => {setBusy(true); setErr(''); notifiedDoneRef.current = false
try {const s = await api('POST', '/channels/xiaohuanxiong/loopback-login/start', { slot })
if (!aliveRef.current) return
setStatus(s)} catch (e) {if (aliveRef.current) setErr(e?.message || L('发起网页授权登录失败', 'Failed to start loopback login'))} finally {if (aliveRef.current) setBusy(false)}}
const cancelLogin = async () => {setBusy(true); setErr('')
try {const s = await api('POST', '/channels/xiaohuanxiong/loopback-login/cancel', {})
if (aliveRef.current) setStatus(s)} catch (e) {if (aliveRef.current) setErr(e?.message || L('取消失败', 'Failed to cancel'))} finally {if (aliveRef.current) setBusy(false)}}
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
return h('section', { className: 'dmp-section', style: { marginTop: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('网页授权登录（免 DevTools · 官方回环回调）', 'Loopback web sign-in (no DevTools)')),h(Tag, { text: phaseText, tone })),
h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },h('p', { className: 'dmp-note', style: { margin: 0 } },L('通过官方授权页 desktop_callback=loopback 将授权码直接回传至本机 127.0.0.1 随机端口，自动换取 access_token 与 refresh_token 并保存（无需打开客户端或复制 Cookie）。',
'Uses official desktop_callback=loopback to receive the auth code on localhost and obtain both access_token and refresh_token automatically.')),h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },h('select', {className: 'dmp-select',style: { width: 'auto', minWidth: 110 },value: slot,
disabled: busy || !!status?.running,onChange: (e) => setSlot(e.target.value),},h('option', { value: 'primary' }, L('保存到主用槽位', 'Primary slot')),h('option', { value: 'secondary' }, L('保存到备用槽位', 'Secondary slot'))),!status?.running
? h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void startLogin() }, L('发起网页授权登录', 'Start web sign-in'))
: h('button', { type: 'button', className: 'dmp-btn danger', disabled: busy, onClick: () => void cancelLogin() }, L('取消等待', 'Cancel')),status?.running && status?.url
? h('button', { type: 'button', className: 'dmp-btn', onClick: () => { try { openSafeUrl(status.url) } catch (e) { setErr(e.message) } } }, L('重新打开授权页', 'Open auth page'))
: null),status?.message ? h('div', { className: 'dmp-alert ' + (phase === 'error' || phase === 'expired' ? 'err' : 'ok'), style: { margin: 0 } }, status.message) : null,err ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, err) : null))}
function DoubaoWorkCard ({ onChanged }) {const STORE_KEY = 'dmp-doubao-work-form'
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
const load = useCallback(async () => {try {const st = await api('GET', '/original-accounts/status')
const row = (st?.sources || []).find((s) => s.id === 'doubao') || null
if (row?.configured && !prevConfiguredRef.current && row?.loopback?.phase === 'done') {setAppSecret(''); setCallbackUrl(''); setAuthUrl(''); setCatalogModels(null); setTestRes(null)
setMsg(L('官方 OAuth 授权已自动完成，现在可以刷新模型目录或测试默认助手了。', 'Doubao Work authorized automatically.'))
onChangedRef.current?.()}
prevConfiguredRef.current = Boolean(row?.configured)
setSrc(row)
setChosen((row?.selected || []).map((m) => m.id))} catch (e) { setErr(e.message || String(e)) }}, [])
useEffect(() => { void load() }, [load])
useEffect(() => {try { localStorage.setItem(STORE_KEY, JSON.stringify({ appId, redirectUri, autoLoopback })) } catch {   }}, [appId, redirectUri, autoLoopback])
useEffect(() => {if (!src?.loopback?.running || typeof setInterval !== 'function') return undefined
const id = setInterval(() => { void load() }, 1800)
return () => { if (typeof clearInterval === 'function') clearInterval(id) }}, [src?.loopback?.running, load])
const run = async (name, fn) => {setBusy(name); setErr(''); setMsg('')
try { await fn() } catch (e) { setErr(e.message || String(e)) } finally { setBusy('') }}
const doAuthorize = () => run('authorize', async () => {if (!appId.trim() || !appSecret.trim() || !redirectUri.trim()) throw new Error(L('请先填写 App ID、App Secret 和已登记的回调地址', 'Fill App ID, App Secret and redirect URI first'))
const r = await api('POST', '/original-accounts/doubao/authorize', { appId: appId.trim(), appSecret: appSecret.trim(), redirectUri: redirectUri.trim(), catalog, offline, loopback: autoLoopback })
if (!r?.url) throw new Error(L('未返回授权链接', 'No authorize URL returned'))
if (r.redirectUri && r.redirectUri !== redirectUri.trim()) setRedirectUri(r.redirectUri)
setAuthUrl(r.url)
try { openSafeUrl(r.url) } catch {   }
await load()
setMsg(r.loopback
? L('已在本机监听回调并打开官方授权页，在浏览器点同意后将自动完成换票（无需手工粘贴跳转网址）。', 'Listening locally and opened auth page; token exchange completes automatically.')
: (r.loopbackError || L('已生成授权链接并尝试打开授权页；若未自动打开，请点击下方链接。授权后请把浏览器地址栏完整网址粘贴回来。', 'Authorize URL generated. After authorizing, paste the full redirected URL below.')))})
const doCancelLoopback = () => run('cancel', async () => {await api('POST', '/original-accounts/doubao/cancel', {})
setAuthUrl('')
await load()
setMsg(L('已取消等待本机授权回调。', 'Loopback listener cancelled.'))})
const doCallback = () => run('callback', async () => {if (!callbackUrl.trim()) throw new Error(L('请粘贴浏览器跳转后的完整回调网址（含 code 和 state）', 'Paste the full callback URL'))
await api('POST', '/original-accounts/doubao/callback', { redirectUrl: callbackUrl.trim() })
setAppSecret(''); setCallbackUrl(''); setAuthUrl(''); setCatalogModels(null); setTestRes(null)
await load()
setMsg(L('豆包工作授权成功，现在可以刷新模型目录或测试默认助手了。', 'Doubao Work authorized successfully.'))
onChanged?.()})
const doDisconnect = () => run('disconnect', async () => {await api('POST', '/original-accounts/doubao/disconnect', {})
setCatalogModels(null); setTestRes(null); setPendingConfirm('')
await load()
setMsg(L('已断开豆包工作授权并清空所选模型（不影响上方网页 Cookie 签到）。', 'Doubao Work authorization disconnected.'))
onChanged?.()})
const doModels = () => run('models', async () => {const r = await api('POST', '/original-accounts/doubao/models', {})
const rows = Array.isArray(r?.models) ? r.models : []
setCatalogModels(rows)
if (!rows.length) setMsg(L('官方目录返回 0 个模型；默认助手 doubao/account-agent 仍可直接使用与测试。', 'Catalog is empty; default assistant doubao/account-agent is still available.'))})
const doSelect = () => run('select', async () => {await api('POST', '/original-accounts/doubao/select', { models: chosen })
await load()
setMsg(L('已保存所选模型（' + chosen.length + ' 个）。若开启了自动同步 DSH 已自动写入；否则点下方「同步到 DSH 模型选择器」。', 'Saved selected models.'))
onChanged?.()})
const doSync = () => run('sync', async () => {await api('POST', '/dsh/sync', {})
setMsg(L('已同步到 DSH 模型选择器（DSH 模型 ID 前缀为 doubao/account-agent 或 doubao/account/...）。', 'Synced to DSH model selector.'))})
const doTest = () => run('test', async () => {setTestRes(null)
try {const r = await api('POST', '/original-accounts/doubao/test', { confirm: true, model: testModel })
setTestRes(r)} catch (e) { setTestRes({ ok: false, message: e.message || String(e) }) }})
const channelDisabled = src?.disabled === true
const expiresText = src?.expiresAt ? new Date(src.expiresAt).toLocaleString() : ''
const testChoices = [{ id: '', name: L('默认助手（doubao/account-agent）', 'Default assistant (doubao/account-agent)') },...((src?.selected || []).map((m) => ({ id: m.id, name: (m.name || m.id) + '（' + m.id + '）' })))]
return h('section', { className: 'dmp-section', style: { marginBottom: 12, border: '1px solid var(--dmp-line)' }, 'data-doubao-work': '1' },h('div', { className: 'dmp-row', style: { alignItems: 'center', flexWrap: 'wrap', gap: 6 } },h('strong', null, L('豆包工作（官方 OpenAPI）', 'Doubao Work (Official OpenAPI)')),
src ? h(Tag, { text: src.configured ? L('已授权', 'Authorized') : L('未授权', 'Not authorized'), tone: src.configured ? 'ok' : '' }) : null,src?.renewable ? h('span', { className: 'dmp-row-meta' }, L('可自动刷新令牌', 'Refreshable')) : null,h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', title: L('打开豆包开放平台创建应用、获取 App ID / App Secret、登记回调地址与权限', 'Open Doubao Open Platform console'), onClick: () => { try { openSafeUrl(OPEN_PLATFORM_URL) } catch (e) { setErr(e?.message || String(e)) } } }, L('打开开放平台', 'Open platform')),
h('button', { type: 'button', className: 'dmp-btn sm', title: L('查看豆包开放平台 OpenAPI 接入流程文档', 'Open Doubao OpenAPI guide'), onClick: () => { try { openSafeUrl(OPENAPI_DOC_URL) } catch (e) { setErr(e?.message || String(e)) } } }, L('接入文档', 'Docs')),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => void run('load', load) }, L('刷新状态', 'Refresh'))),h('p', { className: 'dmp-note', style: { marginTop: 6 } },
L('走豆包开放平台官方 Agent OpenAPI，与上方网页 Cookie 签到完全独立（授权存于 ~/.dsh/dsh-model/account-oauth/doubao/）。每次对话会在你的豆包工作里创建可见会话。', 'Uses official Doubao Open Platform Agent OpenAPI, independent of web-cookie check-in above.')),src?.fromEnv
? h('p', { className: 'dmp-note' }, L('当前正在使用启动环境变量 DSH_DOUBAO_USER_ACCESS_TOKEN 中的用户令牌（如失效请在启动环境中更换）。', 'Using DSH_DOUBAO_USER_ACCESS_TOKEN from environment.'))
: null,src?.configured
? h('div', { className: 'dmp-inline', style: { marginTop: 8, flexWrap: 'wrap' } },h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => void doModels() }, busy === 'models' ? L('拉取中…', 'Loading…') : L('刷新官方模型目录', 'Refresh official models')),
h('select', { value: testModel, onChange: (e) => setTestModel(e.target.value), style: { maxWidth: 280 } },testChoices.map((m) => h('option', { key: m.id, value: m.id }, m.name))),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => void doTest() }, busy === 'test' ? L('测试中（豆包可能需数十秒）…', 'Testing…') : L('测试所选助手', 'Test')),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => void doSync() }, busy === 'sync' ? L('同步中…', 'Syncing…') : L('同步到 DSH 模型选择器', 'Sync to DSH')),
src.fromEnv ? null : h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: !!busy, onClick: () => setPendingConfirm('disconnect') }, L('断开授权', 'Disconnect')))
: null,src?.configured && expiresText ? h('div', { className: 'dmp-row-meta', style: { marginTop: 4 } }, L('令牌有效期至：', 'Token expires at: ') + expiresText) : null,!src?.configured && !src?.fromEnv
? h('div', { style: { marginTop: 8, display: 'grid', gap: 8 } },h('div', { className: 'dmp-row', style: { gap: 8, flexWrap: 'wrap' } },h('input', { placeholder: 'App ID（client_id）', value: appId, onChange: (e) => setAppId(e.target.value), style: { minWidth: 200, flex: 1 } }),
h('input', { type: 'password', placeholder: offline ? L('App Secret（勾选自动刷新时随令牌存本机）', 'App Secret (saved locally for offline refresh)') : L('App Secret（仅内存换票使用，不保存）', 'App Secret (in-memory only, not saved)'), value: appSecret, onChange: (e) => setAppSecret(e.target.value), style: { minWidth: 220, flex: 1 }, autoComplete: 'off' })),
h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
h('input', { placeholder: L('已登记的回调地址（HTTPS 或本机 http://127.0.0.1，不含查询参数）', 'Registered redirect URI (no query / hash)'), value: redirectUri, onChange: (e) => setRedirectUri(e.target.value), style: { flex: 1, minWidth: 240 } }),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => setRedirectUri(DEFAULT_LOOPBACK_URI) }, L('填入默认本机回调', 'Use default localhost callback')),h(CopyBtn, { text: redirectUri.trim() || DEFAULT_LOOPBACK_URI, label: L('复制回调地址', 'Copy redirect URI') })),
h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', fontSize: 12 } },h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
h('input', { type: 'checkbox', checked: catalog, onChange: (e) => setCatalog(e.target.checked) }), L('包含模型目录读取权限 doubao:model:read', 'Request model catalog scope')),h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
h('input', { type: 'checkbox', checked: offline, onChange: (e) => setOffline(e.target.checked) }), L('申请自动刷新权限 offline_access（需应用已开通）', 'Request offline_access')),h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
h('input', { type: 'checkbox', checked: autoLoopback, onChange: (e) => setAutoLoopback(e.target.checked) }), L('本机自动接收授权回调（127.0.0.1 临时监听，免手工粘贴跳转网址）', 'Auto-receive localhost callback')),
h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: !!busy, onClick: () => void doAuthorize() }, busy === 'authorize' ? L('生成中…', 'Generating…') : L('生成并打开官方授权页', 'Generate & open authorization'))),src?.loopback?.running
? h('div', { className: 'dmp-alert ok', style: { margin: 0, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },h('span', null, src.loopback.message || L('正在等待本机授权回调…', 'Waiting for localhost callback…')),
h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: !!busy, onClick: () => void doCancelLoopback() }, L('取消等待', 'Cancel')))
: null,authUrl
? h('div', { className: 'dmp-inline', style: { gap: 6, fontSize: 12 } },h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => { try { openSafeUrl(authUrl) } catch {   } } }, L('打开授权链接', 'Open auth link')),h(CopyBtn, { text: authUrl, label: L('复制授权链接', 'Copy auth link') }))
: null,authUrl || src
? h('div', { className: 'dmp-inline', style: { gap: 6 } },h('input', { placeholder: L('粘贴授权后跳转的完整网址（需含 code 与 state，10 分钟内有效）', 'Paste full redirected URL with code & state'), value: callbackUrl, onChange: (e) => setCallbackUrl(e.target.value), style: { flex: 1, minWidth: 240 } }),
h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: !!busy || !callbackUrl.trim(), onClick: () => void doCallback() }, busy === 'callback' ? L('换取令牌中…', 'Exchanging…') : L('完成授权', 'Complete auth')))
: null,h('p', { className: 'dmp-note', style: { margin: 0 } },L('应用需在豆包开放平台开通并已发布：doubao:session:create、doubao:session.event:read、doubao:session.event:write（拉模型目录另需 doubao:model:read）。回调地址须与应用后台登记完全一致，无预设查询参数、无 # 片段；遇到 403 请检查应用版本或 IP 白名单。', 'Requires published app scopes and matching redirect URI.')))
: null,Array.isArray(catalogModels)
? h('div', { style: { marginTop: 8 } },catalogModels.length
? h('div', null,h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 10, marginBottom: 6 } },catalogModels.map((m) => h('label', { key: m.id, className: 'dmp-inline', style: { gap: 4, cursor: 'pointer', fontSize: 12 } },
h('input', { type: 'checkbox', checked: chosen.includes(m.id), onChange: () => setChosen((old) => old.includes(m.id) ? old.filter((x) => x !== m.id) : [...old, m.id]) }),h('span', null, (m.name || m.id) + (m.name && m.name !== m.id ? '（' + m.id + '）' : ''))))),
h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: !!busy, onClick: () => void doSelect() }, busy === 'select' ? L('保存中…', 'Saving…') : L('保存所选模型', 'Save selected')))
: null)
: null,src?.selected?.length
? h('div', { className: 'dmp-row-meta', style: { marginTop: 6 } },L('DSH 中可用模型 ID：doubao/account-agent（默认助手）' + src.selected.map((m) => '、doubao/account/' + m.id).join(''), 'Models in DSH: doubao/account-agent + selected'))
: null,channelDisabled
? h('div', { className: 'dmp-alert err', style: { marginTop: 8 } }, L('「豆包」渠道当前已停用（右上角开关关闭时后端同样禁用豆包工作），请先开启右上角开关再拉模型或测试。', 'Doubao channel is disabled; turn on the top-right switch first.'))
: null,src?.last && !src.last.ok && src.last.message ? h('div', { className: 'dmp-row-meta', style: { marginTop: 6 } }, L('上次请求失败：', 'Last request failed: ') + src.last.message) : null,err ? h('div', { className: 'dmp-alert err', style: { marginTop: 8 } }, err) : null,
msg ? h('div', { className: 'dmp-alert ok', style: { marginTop: 8 } }, msg) : null,testRes ? h('div', { className: 'dmp-alert ' + (testRes.ok ? 'ok' : 'err'), style: { marginTop: 8, whiteSpace: 'pre-wrap' } },testRes.ok
? L('测试通过 · ' + (testRes.ms || 0) + 'ms\n回复：' + String(testRes.answer || testRes.reply || '').slice(0, 600), 'Passed · ' + (testRes.ms || 0) + 'ms\n' + String(testRes.answer || '').slice(0, 600))
: L('测试失败：' + (testRes.message || ''), 'Failed: ' + (testRes.message || ''))) : null,pendingConfirm === 'disconnect' ? h(ConfirmModal, {title: L('断开豆包工作授权', 'Disconnect Doubao Work'),
message: L('确定删除本插件保存的豆包工作 OAuth 令牌与所选模型？（不影响上方网页 Cookie 登录态与签到）', 'Remove saved Doubao Work OAuth token and selected models? (Web-cookie check-in is not affected.)'),confirmText: L('确认断开', 'Disconnect'),danger: true,busy: busy === 'disconnect',onConfirm: () => void doDisconnect(),onCancel: () => setPendingConfirm(''),
}) : null)}
function DoubaoCdpPanel () {const [st, setSt] = useState(null)
const [busy, setBusy] = useState(false)
const [busyLabel, setBusyLabel] = useState('')
const [msg, setMsg] = useState('')
const [sel, setSel] = useState([])
const [pick, setPick] = useState('')
const [testBusy, setTestBusy] = useState(false)
const [testRes, setTestRes] = useState(null)
const apply = (doc) => {if (!doc) return
setSt(doc)
if (Array.isArray(doc.models)) setSel(doc.models.filter((m) => m.selectedForDsh).map((m) => m.name))}
useEffect(() => {let alive = true
api('GET', '/providers/doubao-cdp/status')
.then((doc) => { if (alive) apply(doc) })
.catch(() => {})
return () => { alive = false }}, [])
const refreshStatus = async () => {const s = await api('GET', '/providers/doubao-cdp/status').catch(() => null)
if (s) apply(s)
return s
}
const openBrowser = async (opts) => {const wantHeadless = typeof opts?.headless === 'boolean' ? opts.headless : Boolean(st?.headless)
const relaunch = opts?.relaunch === true
setBusy(true); setBusyLabel(relaunch ? (wantHeadless ? '切到无头模式…' : '切回有头窗口…') : '正在打开浏览器…'); setMsg('')
try {const r = await api('POST', '/providers/doubao-cdp/open', { headless: wantHeadless, relaunch })
setMsg(r?.message || (r?.ok ? '已打开。' : '打开失败。'))
if (r?.ok && r?.already) {const mr = await api('POST', '/providers/doubao-cdp/models/refresh', {}).catch(() => null)
if (mr) apply(mr)}
await refreshStatus()} catch (e) { setMsg(e.message) } finally { setBusy(false); setBusyLabel('') }}
const toggleHeadless = async (checked) => {setBusy(true); setBusyLabel('保存无头设置…'); setMsg('')
try {const r = await api('POST', '/providers/doubao-cdp/config', { headless: checked })
apply(r)
setMsg(r?.message || '已保存无头设置')} catch (e) { setMsg(e.message) } finally { setBusy(false); setBusyLabel('') }
if (st?.running) await openBrowser({ headless: checked, relaunch: true })}
const refreshModels = async () => {setBusy(true); setBusyLabel('读取档位/模型…'); setMsg('')
try {const r = await api('POST', '/providers/doubao-cdp/models/refresh', {})
apply(r)
setMsg(r?.message || '')} catch (e) { setMsg(e.message) } finally { setBusy(false); setBusyLabel('') }}
const switchModel = async () => {if (!pick) return
setBusy(true); setBusyLabel('切换中…'); setMsg('')
try {const r = await api('POST', '/providers/doubao-cdp/model', { model: pick })
setMsg(r?.message || (r?.ok ? '已切换' : '切换失败'))
await refreshStatus()} catch (e) { setMsg(e.message) } finally { setBusy(false); setBusyLabel('') }}
const saveConfig = async (patch) => {setBusy(true); setBusyLabel('保存并同步…'); setMsg('')
try {const r = await api('POST', '/providers/doubao-cdp/config', { models: sel, ...(patch || {}) })
apply(r)
setMsg(r?.message || '已保存')} catch (e) { setMsg(e.message) } finally { setBusy(false); setBusyLabel('') }}
const toggleModel = (name, checked) => {setSel((prev) => {const s = new Set(prev)
if (checked) s.add(name)
else s.delete(name)
return [...s]
})}
const runSelftest = async () => {setTestBusy(true); setTestRes(null)
try { setTestRes(await api('POST', '/providers/selftest', { id: 'doubao-cdp' })) }
catch (e) { setTestRes({ ok: false, message: e.message }) } finally { setTestBusy(false) }}
const modeText = st?.running
? (st.headlessRunning ? '无头静默运行中 · ' : '有头窗口运行中 · ')
: ''
const liveText = st?.live
? ('已登录' + (st.live.loggedIn ? '' : '（未登录）') + ' · 界面当前：' + (st.live.speedChip || st.current || '未知') + (st.live.busy ? ' · 生成中' : ''))
: (st?.current ? ('缓存档位：' + st.current) : '')
return h('div', { style: { marginTop: 12, paddingTop: 12, borderTop: '1px dashed var(--dmp-line)' } },h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },h('span', { className: 'dmp-note' },st == null ? '正在读取豆包 CDP 状态…' : (st.running
? ('豆包浏览器 CDP 端口 ' + st.port + ' 在线' + (st.served ? '，通道已注册' : '') + '。' + modeText + liveText)
: '豆包 CDP 浏览器未运行（可点击下方按钮拉起，独立 profile，不影响日常浏览器）')),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => openBrowser({}) },busy && busyLabel.includes('浏览器') ? busyLabel : '打开豆包 CDP 浏览器'),(st?.headless || st?.headlessRunning || st?.live?.loggedIn === false)
? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => openBrowser({ headless: false, relaunch: true }) },busy && busyLabel.includes('有头') ? busyLabel : '切回有头窗口登录/验证')
: null,h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy || testBusy, onClick: runSelftest },testBusy ? '测试中…' : '真发一次试试'),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: refreshModels },busy && busyLabel.includes('读取') ? busyLabel : '读取档位/模型')),
testRes ? h('p', { className: testRes.ok ? 'dmp-note' : 'dmp-alert warn', style: { marginTop: 6 } },(testRes.ok ? '成功' : '失败') + (testRes.ms ? ' · ' + testRes.ms + 'ms' : '') + '：' + String(testRes.message || testRes.reply || '')) : null,
h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, cursor: 'pointer' } },h('input', { type: 'checkbox', checked: st ? st.enabled !== false : true, disabled: busy || !st, onChange: (e) => saveConfig({ enabled: e.target.checked }) }),
h('span', null, '启用豆包工作 CDP 桥通道（关闭后网关不再挂载 doubao-cdp）')),h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, cursor: 'pointer' } },
h('input', { type: 'checkbox', checked: Boolean(st?.headless), disabled: busy || !st, onChange: (e) => void toggleHeadless(e.target.checked) }),h('span', null, '静默无头模式（--headless=new，首次有头登录豆包后可开启，后台零窗口运行）')),
h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, cursor: 'pointer' } },h('input', { type: 'checkbox', checked: st ? st.emulateTools !== false : true, disabled: busy || !st, onChange: (e) => saveConfig({ emulateTools: e.target.checked }) }),
h('span', null, '启用 Prompt 级工具调用仿真（tools-over-text，将 OpenAI tools 编译为 <tool_call> 协议）')),h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 10 } },h('span', { className: 'dmp-note' }, '豆包当前档位/模型：'),h('select', {className: 'dmp-input dmp-select',
style: { maxWidth: 260 },value: pick,disabled: busy,onChange: (e) => setPick(e.target.value),},h('option', { value: '' }, '选择要切换到的档位或模型…'),(st?.models || []).filter((m) => m.name !== 'doubao-work').map((m) => h('option', { key: m.name, value: m.name }, m.name + (m.rate ? '（' + m.rate + '）' : '')))),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy || !pick, onClick: switchModel }, '切换')),h('div', { style: { marginTop: 10 } },h('div', { className: 'dmp-note', style: { marginBottom: 4 } }, '同步到 DSH 模型选择器的模型/档位（已选 ' + sel.length + ' 个）：'),
h('div', { style: { maxHeight: 200, overflowY: 'auto', border: '1px solid var(--dmp-line)', borderRadius: 6, padding: '4px 10px' } },(st?.models || []).map((m) => h('label', {key: m.name,style: { display: 'flex', alignItems: 'center', gap: 6, padding: '3px 0', fontSize: 13, cursor: 'pointer' },},
h('input', { type: 'checkbox', checked: sel.includes(m.name), disabled: busy, onChange: (e) => toggleModel(m.name, e.target.checked) }),h('span', null, m.name === 'doubao-work' ? 'doubao-work（跟随界面当前档位）' : m.name),m.rate ? h('span', { className: 'dmp-note' }, m.rate) : null,
m.badge ? h('span', { className: 'dmp-note' }, '· ' + m.badge) : null))),h('div', { className: 'dmp-inline', style: { gap: 8, marginTop: 8, flexWrap: 'wrap' } },h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => saveConfig(null) },
busy && busyLabel.includes('同步') ? busyLabel : '保存勾选并同步到 DSH'))),h('p', { className: 'dmp-note', style: { marginTop: 6 } },
'用法：DSH 里选 doubao-cdp/doubao-work 跟随豆包界面当前档位；选 doubao-cdp/较快 或其他具体模型会先自动切到该档位/模型再提问。已支持 tools-over-text 工具仿真、多模态图片/附件自动注入（DOM.setFileInputFiles）、多标签页并发与可选 --headless=new 静默无头模式。若无头模式提示未登录或安全验证，点击「切回有头窗口登录/验证」完成即可。' + (msg ? ' ' + msg : '')))}
function DirectForwardCard ({ id }) {const [info, setInfo] = useState(null)
const [busy, setBusy] = useState(false)
const [res, setRes] = useState(null)
const [cdp, setCdp] = useState(null)
const [cdpBusy, setCdpBusy] = useState(false)
const [cdpBusyLabel, setCdpBusyLabel] = useState('')
const [cdpMsg, setCdpMsg] = useState('')
const [cdpSel, setCdpSel] = useState([])
const [cdpPick, setCdpPick] = useState('')
const relevant = ['qwenwork', 'trae', 'qoder', 'doubao'].includes(id)
useEffect(() => {if (!relevant) return
let alive = true
api('GET', '/providers/status')
.then((doc) => { if (alive) setInfo((doc?.items || []).find((x) => x.id === id) || null) })
.catch(() => {})
return () => { alive = false }}, [id, relevant])
useEffect(() => {if (!relevant || id !== 'trae') return
let alive = true
api('GET', '/providers/trae-cdp/status')
.then((doc) => {if (!alive || !doc) return
setCdp(doc)
setCdpSel((doc.models || []).filter((m) => m.selectedForDsh).map((m) => m.name))})
.catch(() => {})
return () => { alive = false }}, [id, relevant])
if (!relevant) return null
const test = async () => {setBusy(true); setRes(null)
try { setRes(await api('POST', '/providers/selftest', { id })) } catch (e) { setRes({ ok: false, message: e.message }) } finally { setBusy(false) }}
const applyCdpPayload = (doc) => {if (!doc) return
setCdp(doc)
if (Array.isArray(doc.models)) setCdpSel(doc.models.filter((m) => m.selectedForDsh).map((m) => m.name))}
const refreshCdpState = async () => {const st = await api('GET', '/providers/trae-cdp/status').catch(() => null)
if (st) applyCdpPayload(st)
const doc = await api('GET', '/providers/status').catch(() => null)
if (doc) setInfo((doc?.items || []).find((x) => x.id === id) || null)
return st
}
const openCdp = async () => {setCdpBusy(true); setCdpBusyLabel('正在拉起 Trae…'); setCdpMsg('')
try {const r = await api('POST', '/providers/trae-cdp/open', {})
setCdpMsg(r?.message || (r?.ok ? '已开启。' : '开启失败。'))
if (r?.ok) {const mr = await api('POST', '/providers/trae-cdp/models/refresh', {}).catch(() => null)
if (mr) applyCdpPayload(mr)}
await refreshCdpState()} catch (e) { setCdpMsg(e.message) } finally { setCdpBusy(false); setCdpBusyLabel('') }}
const refreshCdpModels = async () => {setCdpBusy(true); setCdpBusyLabel('读取中…'); setCdpMsg('')
try {const r = await api('POST', '/providers/trae-cdp/models/refresh', {})
applyCdpPayload(r)
setCdpMsg(r?.message || '')} catch (e) { setCdpMsg(e.message) } finally { setCdpBusy(false); setCdpBusyLabel('') }}
const switchCdpModel = async () => {if (!cdpPick) return
setCdpBusy(true); setCdpBusyLabel('切换中…'); setCdpMsg('')
try {const r = await api('POST', '/providers/trae-cdp/model', { model: cdpPick })
setCdpMsg(r?.message || (r?.ok ? '已切换当前模型' : '切换失败'))
await refreshCdpState()} catch (e) { setCdpMsg(e.message) } finally { setCdpBusy(false); setCdpBusyLabel('') }}
const saveCdpConfig = async (patch, label) => {setCdpBusy(true); setCdpBusyLabel(label || '保存中…'); setCdpMsg('')
try {const body = { models: cdpSel, ...(patch || {}) }
const r = await api('POST', '/providers/trae-cdp/config', body)
setCdpMsg(r?.message || '已保存')
await refreshCdpState()} catch (e) { setCdpMsg(e.message) } finally { setCdpBusy(false); setCdpBusyLabel('') }}
const toggleCdpModel = (name, checked) => {setCdpSel((prev) => {const s = new Set(prev)
if (checked) s.add(name)
else s.delete(name)
return [...s]
})}
return h('div', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },h('span', null, L('直连转发', 'Direct forwarding')),h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn', disabled: busy || !info?.direct, onClick: test },
busy ? L('测试中…', 'Testing…') : L('真发一次试试', 'Send a test request'))),h('div', { className: 'dmp-section-body' },h('p', { className: 'dmp-note' },info == null
? L('正在读取…', 'Loading…')
: (info.direct
? L('已接管，模型前缀 ' + info.modelPrefix + '，共 ' + info.models + ' 个模型。' + (info.hint || ''), 'Served via prefix ' + info.modelPrefix + ' (' + info.models + ' models).')
: L('未接管：' + (info.hint || '需要先登录或填凭据'), 'Not served: ' + (info.hint || 'log in or add credentials first')))),res
? h('p', { className: res.ok ? 'dmp-note' : 'dmp-alert warn' },(res.ok ? L('成功', 'OK') : L('失败', 'Failed')) + (res.status ? ' HTTP ' + res.status : '') + (res.ms ? ' · ' + res.ms + 'ms' : '') + '：' + String(res.message || res.reply || ''))
: null,id === 'doubao' ? h(DoubaoCdpPanel) : null,id === 'trae' ? h('div', { style: { marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--dmp-line)' } },h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },h('span', { className: 'dmp-note' },
cdp == null ? '正在读取 CDP 状态…' : (cdp.running ? ('CDP 端口 ' + cdp.port + ' 已就绪' + (cdp.served ? '，通道已注册' : '') + '，当前模型：' + (cdp.current || '未知')) : 'CDP 未开启（点击按钮拉起，或下方请求会自动拉起）')),h('button', { type: 'button', className: 'dmp-btn sm', disabled: cdpBusy, onClick: openCdp },
cdpBusy && cdpBusyLabel.includes('拉起') ? cdpBusyLabel : '一键拉起 Trae 并开启 CDP')),h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 10, cursor: 'pointer' } },h('input', {type: 'checkbox',checked: !!(cdp && cdp.exposeTraeDirect),disabled: cdpBusy || !cdp,
onChange: (e) => saveCdpConfig({ exposeTraeDirect: e.target.checked }, '更新直连开关…'),}),
h('span', null, L('同时露出 trae/* 直连模型（默认收起，仅用 trae-cdp/*）', 'Also expose direct trae/* models'))),
h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, cursor: 'pointer' } },h('input', {type: 'checkbox',checked: !!(cdp && cdp.traeEnableEnterprise),disabled: cdpBusy || !cdp,onChange: (e) => saveCdpConfig({ traeEnableEnterprise: e.target.checked }, '更新企业版开关…'),}),
h('span', null, L('启用 Trae 企业版通道（trae-enterprise · 默认关闭）', 'Enable Trae Enterprise channel (default off)'))),h('label', { className: 'dmp-note', style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, cursor: 'pointer' } },h('input', {type: 'checkbox',checked: !!(cdp && cdp.traeBackfillCacheUsage),
disabled: cdpBusy || !cdp,onChange: (e) => saveCdpConfig({ traeBackfillCacheUsage: e.target.checked }, '更新缓存回填开关…'),}),h('span', null, L('启用 CN 缓存用量回填（get_session_usage · 默认关闭）', 'Enable CN cache usage backfill (default off)'))),
h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 10 } },h('span', { className: 'dmp-note' }, 'Trae 当前模型：'),h('select', {className: 'dmp-input dmp-select',style: { maxWidth: 240 },value: cdpPick,disabled: cdpBusy,onChange: (e) => setCdpPick(e.target.value),},
h('option', { value: '' }, '选择要切换到的模型…'),(cdp?.models || []).filter((m) => m.name !== 'trae-solo').map((m) => h('option', { key: m.name, value: m.name, disabled: !m.selectable && cdpPick !== m.name }, m.name + (m.rate ? '（' + m.rate + '）' : '') + (!m.selectable ? ' · 不可选' : '')))),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: cdpBusy || !cdpPick, onClick: switchCdpModel },cdpBusy && cdpBusyLabel.includes('切换') ? cdpBusyLabel : '切换当前模型'),h('button', { type: 'button', className: 'dmp-btn sm', disabled: cdpBusy, onClick: refreshCdpModels },
cdpBusy && cdpBusyLabel.includes('读取') ? cdpBusyLabel : '读取模型列表')),h('div', { style: { marginTop: 10 } },h('div', { className: 'dmp-note', style: { marginBottom: 4 } },'同步到 DSH 模型选择器的 CDP 模型（已选 ' + cdpSel.length + ' 个）：'),
h('div', { style: { maxHeight: 180, overflowY: 'auto', border: '1px solid var(--dmp-line)', borderRadius: 6, padding: '4px 10px' } },(cdp?.models || []).map((m) => h('label', {key: m.name,
style: { display: 'flex', alignItems: 'center', gap: 6, padding: '3px 0', fontSize: 13, cursor: 'pointer', opacity: m.selectable || m.selectedForDsh ? 1 : 0.55 },},h('input', {type: 'checkbox',checked: cdpSel.includes(m.name),disabled: cdpBusy || (!m.selectable && !m.selectedForDsh),
onChange: (e) => toggleCdpModel(m.name, e.target.checked),}),h('span', null, m.name === 'trae-solo' ? 'trae-solo（跟随界面当前模型）' : m.name),m.rate ? h('span', { className: 'dmp-note' }, m.rate) : null,m.badge ? h('span', { className: 'dmp-note' }, m.badge) : null,
!m.selectable ? h('span', { className: 'dmp-note' }, '（当前账号不可选）') : null))),h('div', { className: 'dmp-inline', style: { gap: 8, marginTop: 8, flexWrap: 'wrap' } },h('button', { type: 'button', className: 'dmp-btn sm', disabled: cdpBusy, onClick: () => saveCdpConfig(null, '同步到 DSH…') },
cdpBusy && cdpBusyLabel.includes('同步到') ? cdpBusyLabel : '保存勾选并同步到 DSH'))),h('p', { className: 'dmp-note', style: { marginTop: 6 } },'用法：DSH 里选 trae-cdp/<模型名> 会在发消息前自动把 Trae 切到该模型；选 trae-cdp/trae-solo 则跟随界面当前模型。每次提问会在 Trae 留下真实会话记录。' + (cdpMsg ? ' ' + cdpMsg : ''))) : null))}
function DiagInner ({ id, kind }) {const [c, setC] = useState(null)
const [f, setF] = useState(null)
const [probeMsg, setProbeMsg] = useState('')
const [probeTone, setProbeTone] = useState('ok')
const [busy, setBusy] = useState(false)
const [loadError, setLoadError] = useState('')
const [refresh, setRefresh] = useState(0)
useEffect(() => {let active = true
setLoadError('')
Promise.allSettled([api('GET', '/sources/' + encodeURIComponent(id) + '/connectivity'),api('GET', '/failures?limit=30'),]).then(([conn, failures]) => {if (!active) return
if (conn.status === 'fulfilled') setC(conn.value)
if (failures.status === 'fulfilled') setF(failures.value)
if (conn.status === 'rejected' || failures.status === 'rejected') {setLoadError(L('部分诊断数据读取失败。', 'Some diagnostics could not be loaded.'))}})
return () => { active = false }}, [id, refresh])
const probe = async () => {setBusy(true); setProbeMsg('')
try {const r = await api('POST', '/sources/' + encodeURIComponent(id) + '/connectivity/probe', {})
setC((old) => ({ ...(old || {}), last: r, recommended: r?.recommended || old?.recommended }))
setProbeTone(Array.isArray(r?.methods) && r.methods.some((m) => m.ok === true) ? 'ok' : 'warn')
setProbeMsg(r?.advice || L('检测完成。', 'Probe finished.'))} catch (e) { setProbeTone('err'); setProbeMsg(e.message) }
finally { setBusy(false) }}
const setPrefer = async (method) => {setBusy(true); setProbeMsg('')
try {await api('POST', '/sources/' + encodeURIComponent(id) + '/connectivity/prefer', { method })
setC((old) => ({ ...(old || {}), prefer: method }))
setProbeTone('ok')
setProbeMsg(L('已记录首选连接方式。', 'Preferred method saved.'))} catch (e) { setProbeTone('err'); setProbeMsg(e.message) }
finally { setBusy(false) }}
const takeover = async () => {setBusy(true); setProbeMsg('')
try {const r = await api('POST', '/sources/' + encodeURIComponent(id) + '/gateway/takeover', {})
setProbeTone('ok')
setProbeMsg(r?.note || L('已切换为网关路由。', 'Gateway route enabled.'))
setRefresh((x) => x + 1)} catch (e) { setProbeTone('err'); setProbeMsg(e.message) }
finally { setBusy(false) }}
const release = async () => {setBusy(true); setProbeMsg('')
try {await api('POST', '/sources/' + encodeURIComponent(id) + '/gateway/release', {})
setProbeTone('ok')
setProbeMsg(L('已取消网关接管记录。', 'Gateway takeover released.'))
setRefresh((x) => x + 1)} catch (e) { setProbeTone('err'); setProbeMsg(e.message) }
finally { setBusy(false) }}
const mine = normalizeFailures(f).filter((x) => x.provider === id || x.source === id || x.k === id)
const methods = c?.last?.methods || c?.plan || []
const displayMsg = probeMsg || c?.last?.advice || ''
const displayTone = probeMsg
? probeTone
: (Array.isArray(c?.last?.methods) && c.last.methods.some((m) => m.ok === true) ? 'ok' : 'warn')
return h('div', null,h('div', { className: 'dmp-inline', style: { marginBottom: 8 } },h('strong', null, L('连接方式链', 'Connection methods')),h('span', { className: 'dmp-grow' }),
h('button', { className: 'dmp-btn primary', disabled: busy || !c, onClick: () => void probe() }, busy ? L('检测中…', 'Testing…') : L('测试全部方式', 'Test all')),h('button', { className: 'dmp-btn', disabled: busy, onClick: () => setRefresh((x) => x + 1) }, L('重新读取', 'Reload'))),
loadError ? h('div', { className: 'dmp-alert err', role: 'alert' }, loadError) : null,displayMsg ? h('div', { className: 'dmp-alert ' + displayTone }, displayMsg) : null,!c && !loadError ? h('p', { className: 'dmp-note' }, L('正在读取连接方式…', 'Loading connection methods…')) : null,
c?.last?.testedAt ? h('p', { className: 'dmp-note' }, L('上次检测：', 'Last test: ') + fmtTime(c.last.testedAt)) : null,h('div', { className: 'dmp-cards' }, methods.map((m) => h('div', { key: m.id, className: 'dmp-stat' },h('div', { className: 'dmp-inline' },h('b', { style: { fontSize: 13 } }, m.label || m.id),
h('span', { className: 'dmp-grow' }),c?.prefer === m.id ? h(Tag, { text: L('首选', 'Preferred'), tone: 'accent' }) : null),
h(Tag, { text: m.ok === true ? L('已连通', 'OK') : m.ok === false ? L('未通过', 'Failed') : m.standby ? L('未启动（可选）', 'Standby') : L('未测', 'Untested'), tone: m.ok === true ? 'ok' : m.ok === false ? 'bad' : m.standby ? '' : 'warn' }),h('span', null, m.detail || m.note || m.desc || ''),
m.ms != null ? h('span', { className: 'dmp-num' }, m.ms + ' ms') : null,c?.prefer !== m.id ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, style: { marginTop: 4, alignSelf: 'flex-start' }, onClick: () => void setPrefer(m.id) }, L('设为首选', 'Set preferred')) : null))),
kind !== 'channel' ? h('div', { className: 'dmp-gw-bar' },h('span', { className: 'dmp-sub' }, c?.route
? L('当前已记录本机网关接管（前缀 ' + (c.route.aliasPrefix || id + '/') + '）', 'Gateway takeover active (' + (c.route.aliasPrefix || id + '/') + ')')
: L('直连不通时，可校验并让本机网关接管该来源', 'Use local gateway takeover as fallback')),h('span', { className: 'dmp-grow' }),c?.route
? h('button', { type: 'button', className: 'dmp-btn danger sm', disabled: busy, onClick: () => void release() }, L('取消网关接管', 'Release gateway'))
: h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void takeover() }, L('用网关接管', 'Takeover via gateway'))) : null,h('div', { className: 'dmp-sub', style: { marginTop: 12, marginBottom: 4 } }, L('最近失败请求', 'Recent failures')),mine.length ? h('table', { className: 'dmp-table' },
h('tbody', null, mine.slice(0, 10).map((x, i) => h('tr', { key: i },h('td', null, fmtTime(x.t || x.at)),h('td', null, x.model || x.m || ''),h('td', null, String(x.message || x.error || x.e || '').slice(0, 90))))))
: h('div', { className: 'dmp-note' }, f ? L('没有该供应商的失败记录。', 'No failures for this provider.') : L('失败记录尚未读取。', 'Failure history not loaded.')))}
function Detail ({ id, onBack, onOpen }) {const [tab, setTab] = useState('login')
const [info, setInfo] = useState(null)
const [models, setModels] = useState([])
const [selected, setSelected] = useState([])
const [contextOverrides, setContextOverrides] = useState({})
const [msg, setMsg] = useState('')
const [ver, setVer] = useState(0)
const [toggling, setToggling] = useState(false)
const kind = CHANNEL_MAP[id] ? 'channel' : 'source'
useEffect(() => {let gone = false
;(async () => {let channelFacts = null
try {if (kind === 'channel') {const st = await api('POST', '/channel/load', { id })
const ms = modelsFromChannel(st)
channelFacts = channelAccountFacts(st, ms)
if (!gone) {setModels(ms)
setInfo((old) => ({...(old || {}),...channelFacts,...((old?.credits || channelFacts.credits) ? { credits: { ...(old?.credits && typeof old.credits === 'object' ? old.credits : {}), ...(channelFacts.credits && typeof channelFacts.credits === 'object' ? channelFacts.credits : {}) } } : {}),region: old?.region || 'cn',}))
}} else if (kind === 'source') {const r = await api('GET', '/sources/' + encodeURIComponent(id) + '/models')
if (!gone) {setModels(modelsFromSource(r))
setSelected((r?.models || []).filter((m) => m?.selected === true).map((m) => m.id))
if (r?.contextOverrides && typeof r.contextOverrides === 'object') setContextOverrides(r.contextOverrides)}}} catch (e) { if (!gone) setMsg(e.message) }
try {const ov = await api('GET', '/overview')
const row = ov && Array.isArray(ov.rows) ? ov.rows.find((x) => x.id === id) : null
if (!gone) {setInfo(channelFacts ? {region: 'cn',...(row || {}),...channelFacts,...((row?.credits || channelFacts.credits) ? { credits: { ...(row?.credits && typeof row.credits === 'object' ? row.credits : {}), ...(channelFacts.credits && typeof channelFacts.credits === 'object' ? channelFacts.credits : {}) } } : {}),
} : (row || null))
if (kind === 'channel') setSelected((row && row.selectedIds) || [])
if (ov?.dshModelContext && typeof ov.dshModelContext === 'object') setContextOverrides((prev) => ({ ...ov.dshModelContext, ...(prev || {}) }))}} catch {   }})()
return () => { gone = true }}, [id, kind, ver])
const toggle = async () => {setToggling(true); setMsg('')
try {const want = info?.enabled === false
const res = await toggleSourceWithNotice(id, want)
if (res.cancelled) return
if (res.message) setMsg(res.message)
setVer((v) => v + 1)} catch (e) { setMsg(e.message) }
finally { setToggling(false) }}
const saveSel = async (ids, ctxOverrides, metaList) => {try {const payload = {models: ids,...(ctxOverrides && typeof ctxOverrides === 'object' ? { contextOverrides: ctxOverrides } : {}),...(Array.isArray(metaList) && metaList.length ? { modelMeta: metaList } : {}),}
await api('POST', '/sources/' + encodeURIComponent(id) + '/models', payload)
setSelected(ids)
if (ctxOverrides && typeof ctxOverrides === 'object') {setContextOverrides((prev) => {const next = { ...(prev || {}) }
for (const [k, v] of Object.entries(ctxOverrides)) {if (v == null || v === 0 || v === '') delete next[k]
else next[k] = Number(v)}
return next
})}
setMsg(L('已保存模型选择与上下文设置（' + ids.length + ' 个）', 'Saved selection (' + ids.length + ')'))} catch (e) { setMsg(e.message) }}
const tabs = [['login', L('账号 / 登录', 'Account')],['models', L('模型', 'Models')],['usage', L('用量', 'Usage')],['diag', L('诊断', 'Diagnostics')],]
return h('div', null,h('div', { className: 'dmp-inline', style: { marginBottom: 10 } },h('button', { className: 'dmp-btn', onClick: onBack }, '← ' + L('返回', 'Back')),h(Avatar, { name: (info && info.label) || id, id }),
h('b', { style: { fontSize: 15 } }, (info && info.label) || (CHANNEL_MAP[id] && CHANNEL_MAP[id].label) || id),isExperimentalProvider(info || { id }) ? h('span', { style: { fontSize: 12, color: 'var(--dmp-warn)' } }, L('（测试中）', ' (Beta)')) : null,
info ? h(Tag, { text: info.region === 'cn' ? L('国内', 'China') : L('国外', 'Global') }) : null,h('span', { className: 'dmp-grow' }),h('span', { className: 'dmp-row-meta' }, info?.enabled === false ? L('已停用', 'Disabled') : L('已启用', 'Enabled')),
h(Switch, { on: info?.enabled !== false, disabled: toggling, onClick: () => void toggle() }),h('button', { className: 'dmp-btn', onClick: () => setVer((v) => v + 1) }, L('刷新', 'Refresh'))),
h('div', { className: 'dmp-tabs' }, tabs.map(([k, lb]) => h('button', { key: k, className: 'dmp-tab' + (tab === k ? ' on' : ''), onClick: () => setTab(k) }, lb))),msg ? h('div', { className: 'dmp-alert ok' }, msg) : null,
id === 'doubao' && (tab === 'login' || tab === 'models') ? h(DoubaoWorkCard, { onChanged: () => setVer((v) => v + 1) }) : null,h('div', { className: 'dmp-detail' },tab === 'login' ? h(LoginPane, { key: id, id, kind, info, reloadVersion: ver, onChanged: () => setVer((v) => v + 1) }) : null,
tab === 'models' ? h(ModelTable, { sourceId: id, models, selected, contextOverrides, onSelect: saveSel, searchable: true, onOpenProvider: onOpen }) : null,tab === 'usage' ? h(UsagePane, { provider: id, credits: info?.credits }) : null,tab === 'diag' ? h(DiagPane, { id, kind }) : null))}
function ThirdPartyTab ({ onOpen, reloadKey }) {const [rows, setRows] = useState(null)
const [form, setForm] = useState({ name: '', baseUrl: '', key: '', free: false, cycle: 'forever' })
const [msg, setMsg] = useState('')
const [err, setErr] = useState('')
const [busy, setBusy] = useState(false)
const [pendingRemove, setPendingRemove] = useState(null)
const load = useCallback(async () => {try {const ov = await api('GET', '/overview')
setRows((ov.rows || []).filter((r) => r.kind === 'custom' || String(r.id).startsWith('custom-')))} catch (e) { setErr(e.message) }}, [])
useEffect(() => { void load() }, [load, reloadKey])
const submit = async () => {setBusy(true); setMsg(''); setErr('')
try {const r = await api('POST', '/custom-sources', form)
setMsg(L('已添加，读取到 ' + (r?.models || 0) + ' 个模型。', 'Added with ' + (r?.models || 0) + ' models.'))
setForm({ name: '', baseUrl: '', key: '', free: false, cycle: 'forever' })
await load()} catch (e) { setErr(e.message) } finally { setBusy(false) }}
const remove = (r) => setPendingRemove(r)
const confirmRemove = async () => {const r = pendingRemove
if (!r) return
setBusy(true)
try { await api('POST', '/sources/' + encodeURIComponent(r.id) + '/logout', {}); setPendingRemove(null); await load() }
catch (e) { setErr(e.message) } finally { setBusy(false) }}
return h('div', null,h('div', { className: 'dmp-detail', style: { marginBottom: 12 } },h('div', { className: 'dmp-sub', style: { marginBottom: 8 } }, L('接入任意 OpenAI 兼容 HTTPS 接口', 'Add any OpenAI-compatible HTTPS endpoint')),
h('div', { className: 'dmp-field' }, h('label', null, L('名称', 'Name')), h('input', { className: 'dmp-input', value: form.name, onChange: (e) => setForm((f) => ({ ...f, name: e.target.value })) })),
h('div', { className: 'dmp-field' }, h('label', null, L('接口地址', 'Base URL')), h('input', { className: 'dmp-input', value: form.baseUrl, placeholder: 'https://api.example.com/v1', onChange: (e) => setForm((f) => ({ ...f, baseUrl: e.target.value })) })),
h('div', { className: 'dmp-field' }, h('label', null, 'API Key'), h(SecretInput, { value: form.key, onChange: (e) => setForm((f) => ({ ...f, key: e.target.value })) })),
h('div', { className: 'dmp-field' }, h('label', null, L('循环', 'Cycle')), h('select', { className: 'dmp-select', value: form.cycle, onChange: (e) => setForm((f) => ({ ...f, cycle: e.target.value })) },h('option', { value: 'forever' }, L('永久', 'Forever')),h('option', { value: 'daily' }, L('每天', 'Daily')),
h('option', { value: 'monthly' }, L('每月', 'Monthly')),h('option', { value: 'once' }, L('一次性', 'Once')))),h('div', { className: 'dmp-field' }, h('label', null, ''), h('label', { className: 'dmp-inline', style: { width: 'auto' } },
h('input', { type: 'checkbox', checked: form.free, onChange: (e) => setForm((f) => ({ ...f, free: e.target.checked })) }),L('标记为免费额度', 'Mark as free'))),
h('div', { className: 'dmp-field' }, h('label', null, ''), h('button', { className: 'dmp-btn primary', disabled: busy, onClick: () => void submit() }, busy ? L('验证中…', 'Verifying…') : L('添加并验证', 'Add & verify')))),err ? h('div', { className: 'dmp-alert err' }, err) : null,
msg ? h('div', { className: 'dmp-alert ok' }, msg) : null,h('div', { className: 'dmp-sub', style: { marginBottom: 6 } }, L('已添加的第三方来源', 'Added sources')),!rows ? h('div', { className: 'dmp-empty' }, L('读取中…', 'Loading…'))
: rows.length ? rows.map((r) => h('div', { key: r.id, className: 'dmp-row' },h(Avatar, { name: r.label, id: r.id }),h('div', { className: 'dmp-main', onClick: () => onOpen(r.id) },h('div', { className: 'dmp-name' }, r.label),
h('div', { className: 'dmp-meta' }, h('span', null, r.pricing?.text || ''), h('span', null, L('模型 ', 'Models ') + fmt(r.models)))),h('button', { className: 'dmp-btn sm', onClick: () => onOpen(r.id) }, L('管理', 'Manage')),h('button', { className: 'dmp-btn danger sm', onClick: () => remove(r) }, L('删除', 'Remove'))))
: h('div', { className: 'dmp-empty' }, L('还没有自定义来源。', 'No custom sources yet.')),pendingRemove ? h(ConfirmModal, {title: L('删除第三方来源', 'Remove custom provider'),
message: L(`确定删除「${pendingRemove.label}」及其保存的 Key？`, `Remove "${pendingRemove.label}" and its saved key?`),
confirmText: L('确认删除', 'Delete'),danger: true,busy,onConfirm: () => void confirmRemove(),onCancel: () => setPendingRemove(null),}) : null)}
function CheckinTab () {const [autoState, setAutoState] = useState(null)
const [msg, setMsg] = useState('')
const [msgTone, setMsgTone] = useState('ok')
const [busy, setBusy] = useState('')
const [riskConfirm, setRiskConfirm] = useState(null)
const say = (text, tone = 'ok') => { setMsg(text); setMsgTone(tone) }
const load = useCallback(async () => {try {const j = await api('GET', '/automation')
setAutoState(j)} catch {try {const ck = await api('GET', '/checkin')
setAutoState({ checkin: ck, growth: null, renew: null })} catch {setAutoState(null)
say(L('自动化与签到状态读取失败，请重新读取。', 'Unable to load automation status.'), 'err')}}}, [])
useEffect(() => { void load() }, [load])
const stateText = (s) => (s === 'signed' || s === 'done' ? L('已签', 'signed')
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
const stateTone = (s) => (s === 'signed' || s === 'done' || s === 'already' || s === 'redeemed' || s === 'refreshed' || s === 'fresh' ? 'ok'
: s === 'skipped' || s === 'pending_acp' || s === 'busy' || s === 'unsupported' || s === 'no_refresh_token' || s === 'client_required' || s === 'needs_verification' ? 'warn'
: s === 'failed' || s === 'needs_relogin' || s === 'transient_error' ? 'bad'
: ''
)
const fmtRem = (ms) => {if (ms == null || !Number.isFinite(ms)) return '—'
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
const saveCheckinGlobal = async () => {setBusy('ck-global'); setMsg('')
try { await api('POST', '/checkin/auto', { on: d.auto === false }); await load(); say(L('已更新自动签到总开关。', 'Updated global check-in switch.')) }
catch (e) { say(e.message || L('保存失败。', 'Save failed.'), 'err') }
finally { setBusy('') }}
const saveCheckinProv = async (pid, patch) => {setBusy('ck-cfg-' + pid); setMsg('')
try { await api('POST', '/checkin/auto', { provider: pid, ...patch }); await load() }
catch (e) { say(e.message || L('保存失败。', 'Save failed.'), 'err') }
finally { setBusy('') }}
const runOpenApp = async (channelId) => {setBusy('open-' + channelId); setMsg('')
try {const r = await api('POST', '/checkin/open-app', { channel: channelId })
say(L(`已拉起 ${r?.app || channelId} 官方客户端，请在客户端内完成操作。`, `Opened ${r?.app || channelId}.`))
} catch (e) { say(e.message || L('打开客户端失败。', 'Failed to open app.'), 'err') } finally { setBusy('') }}
const runOneCheckin = async (id) => {setBusy('ck-' + id); setMsg('')
try {const r = await api('POST', '/checkin/' + encodeURIComponent(id))
const detail = Array.isArray(r?.accounts) && r.accounts.length
? r.accounts.map((x) => `${x.label || x.accountId}${x.region === 'global' ? '(国际)' : ''}: ${stateText(x.state)}${x.message ? '（' + x.message + '）' : ''}`).join('；')
: (r?.message || '')
say((r?.state === 'signed' ? L('签到成功', 'Signed in') : r?.state === 'already' ? L('今日已签过', 'Already done') : r?.state === 'unsupported' ? L('不支持', 'Unsupported') : r?.state === 'failed' ? L('签到失败', 'Failed') : L('签到完成', 'Done')) + (detail ? '：' + detail : ''), r?.state === 'failed' ? 'err' : 'ok')
await load()} catch (e) { say(e.message, 'err') } finally { setBusy('') }}
const runAllCheckin = async () => {setBusy('ck-all'); setMsg('')
try { await api('POST', '/checkin', {}); say(L('已执行全部签到。', 'Executed all check-ins.')); await load() }
catch (e) { say(e.message, 'err') } finally { setBusy('') }}
const saveGrowthCfg = async (patch) => {setBusy('wb-cfg'); setMsg('')
try { await api('POST', '/automation/config', { growth: { workbuddy: patch } }); await load() }
catch (e) { say(e.message || L('成长配置保存失败。', 'Failed to save growth settings.'), 'err') }
finally { setBusy('') }}
const runGrowth = async (act) => {setBusy('wb-' + act); setMsg('')
try {const r = await api('POST', '/automation/growth/run', { action: act })
const cnt = act === 'status' ? (r?.statusResults?.length || 0) : act === 'redeem' ? (r?.redeemResults?.length || 0) : (r?.activityResults?.length || 0)
say(L(`WorkBuddy 成长任务（${act}）已完成，共处理 ${cnt} 个账号。`, `WorkBuddy growth (${act}) done for ${cnt} account(s).`))
await load()} catch (e) { say(e.message, 'err') } finally { setBusy('') }}
const saveRenewCfg = async (patch) => {setBusy('rn-cfg'); setMsg('')
try { await api('POST', '/automation/config', { renew: patch }); await load() }
catch (e) { say(e.message || L('续期配置保存失败。', 'Failed to save renew settings.'), 'err') }
finally { setBusy('') }}
const runRenew = async (force) => {setBusy(force ? 'rn-force' : 'rn-run'); setMsg('')
try {const r = await api('POST', '/automation/renew/run', { force: !!force })
const list = Array.isArray(r?.results) ? r.results : []
const refreshed = list.filter((x) => x.status === 'refreshed').length
say(L(`已检查 ${list.length} 个本机 OAuth 凭据，成功续期 ${refreshed} 个。`, `Checked ${list.length} OAuth file(s), refreshed ${refreshed}.`))
await load()} catch (e) { say(e.message, 'err') } finally { setBusy('') }}
const results = Array.isArray(d?.results) ? d.results : []
const supportedIds = ['trae', 'workbuddy', 'codearts', 'qoder', 'doubao', 'lobsterai']
const growthRows = wbGrowth ? (wbGrowth.statusResults?.length ? wbGrowth.statusResults : []) : []
const redeemMap = new Map((wbGrowth?.redeemResults || []).map((x) => [`${x.region}:${x.accountId}`, x]))
const actMap = new Map((wbGrowth?.activityResults || []).map((x) => [`${x.region}:${x.accountId}`, x]))
const renewMap = new Map((renew?.results || []).map((x) => [x.file, x]))
const renewLabels = { codex: 'Codex', kimi: 'Kimi', xai: 'Grok (xAI)', claude: 'Claude', antigravity: 'Antigravity' }
return h('div', null,msg ? h('div', { className: 'dmp-alert ' + (msgTone === 'err' ? 'err' : 'ok'), style: { marginTop: 0, marginBottom: 10 } }, msg) : null,h('div', { className: 'dmp-card' },h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 8 } },
h('strong', null, L('每日自动签到', 'Daily auto check-in')),h('span', { className: 'dmp-sub' }, (d && d.date) || ''),d ? h('span', { className: 'dmp-inline', style: { gap: 6 } },
h(Switch, { on: d.auto !== false, disabled: !!busy || d.running, onClick: () => void saveCheckinGlobal(), title: L('自动签到总开关', 'Global auto check-in switch') }),h('span', { className: 'dmp-sub' }, d.auto === false ? L('总开关已关', 'Global OFF') : L('总开关已开', 'Global ON'))) : null,
d?.lastRunAt ? h('span', { className: 'dmp-note', style: { margin: 0 } }, L('上次：', 'Last: ') + fmtTime(d.lastRunAt)) : null,d?.running ? h(Tag, { text: L('签到进行中', 'Running'), tone: 'accent' }) : null,h('span', { className: 'dmp-grow' }),
h('button', { className: 'dmp-btn', disabled: !!busy, onClick: () => void load() }, L('重新读取', 'Reload')),h('button', { className: 'dmp-btn primary', disabled: !!busy || d?.running, onClick: () => void runAllCheckin() }, L('全部签到', 'Check in all'))),!d ? h('div', { className: 'dmp-empty' }, L('读取中…', 'Loading…'))
: h('table', { className: 'dmp-table' },h('thead', null, h('tr', null,h('th', null, L('提供商', 'Provider')),h('th', null, L('自动 / 定时', 'Auto / Time')),h('th', null, L('状态', 'State')),h('th', null, L('奖励', 'Reward')),h('th', null, L('说明与账号明细', 'Details')),h('th', null, ''))),
h('tbody', null, results.length ? results.map((r, i) => {const isSup = supportedIds.includes(r.id)
const pc = provCfg[r.id] || {}
const accts = Array.isArray(r.accounts) ? r.accounts : []
return h('tr', { key: r.id || i },h('td', null,h('strong', { style: { fontWeight: 600 } }, r.label || r.id),r.id === 'lobsterai' ? h('span', { style: { marginLeft: 6 } }, h(Tag, { text: L('高风控', 'High risk'), tone: 'warn' })) : null),
h('td', null, isSup ? h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },h(Switch, {on: pc.enabled !== false,disabled: !!busy,onClick: () => {const turningOn = pc.enabled === false
if (r.id === 'lobsterai' && turningOn) {setRiskConfirm({title: L('开启「有道龙虾」自动签到高风险提醒', 'High-risk warning: LobsterAI auto check-in'),message: L(
'官方仓库 netease-youdao/LobsterAI 已有大量用户反馈第三方自动/定时签到会触发网易有道风控，导致账号被限制或封禁（accountAccess.state=DISABLED）。\n插件虽会在每次签到前先检查账号状态、发现受限立即跳过，但仍无法保证不触发风控。建议优先在官方 LobsterAI 桌面端手动领取；确定要开启自动签到吗？',
'Multiple users reported account bans/restrictions (accountAccess.state=DISABLED) on netease-youdao/LobsterAI when using third-party auto check-ins. Even with pre-check skipping, risk remains. Manual claiming in the official desktop app is safer. Enable auto check-in anyway?',),
confirmText: L('了解封号风险并开启', 'Accept ban risk & enable'),danger: true,onConfirm: () => { setRiskConfirm(null); void saveCheckinProv('lobsterai', { enabled: true }) },})
return
}
void saveCheckinProv(r.id, { enabled: turningOn })},title: L('该提供商独立自动签到开关', 'Per-provider auto check-in'),}),h('input', {type: 'time',value: pc.time || '09:15',disabled: !!busy,
style: { fontSize: 12, padding: '2px 4px', borderRadius: 6, border: '1px solid var(--dmp-line)', background: 'transparent', color: 'inherit' },onChange: (e) => { const v = e.target.value; if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)) void saveCheckinProv(r.id, { time: v }) },}),
r.id === 'trae' ? h('label', { className: 'dmp-sub', style: { display: 'inline-flex', alignItems: 'center', gap: 3, cursor: 'pointer' }, title: L('仅签到请求按账号派生独立 16 位设备号，降低多账号共用本机触发 9095 概率', 'Use per-account derived device ID for Trae check-in requests only') },
h('input', { type: 'checkbox', checked: pc.distinctDevice === true, disabled: !!busy, onChange: (e) => void saveCheckinProv('trae', { distinctDevice: e.target.checked }) }),L('独立设备号', 'Per-acct ID')) : null)
: h('span', { className: 'dmp-sub' }, '—')),h('td', null, r.state === 'already' ? h(Tag, { text: L('已签过', 'Already'), tone: 'ok' })
: r.state === 'unsupported' ? h(Tag, { text: L('不支持', 'Unsupported'), tone: 'warn' })
: r.ok === true || r.state === 'signed' ? h(Tag, { text: L('已签', 'Done'), tone: 'ok' })
: r.state === 'skipped' ? h(Tag, { text: L('已跳过', 'Skipped'), tone: 'warn' })
: r.state === 'busy' ? h(Tag, { text: L('繁忙', 'Busy'), tone: 'warn' })
: r.state === 'client_required' ? h(Tag, { text: L('需客户端', 'Client only'), tone: 'warn' })
: r.state === 'needs_verification' ? h(Tag, { text: L('需人工验证', 'Verify'), tone: 'warn' })
: r.state === 'needs_relogin' ? h(Tag, { text: L('需重登', 'Relogin'), tone: 'bad' })
: r.ok === false || r.state === 'failed' ? h(Tag, { text: L('失败', 'Failed'), tone: 'bad' })
: h(Tag, { text: r.state || L('待执行', 'Pending') })),h('td', { className: 'dmp-num' }, (r.reward ?? r.credit ?? r.amount) ? '+' + String(r.reward ?? r.credit ?? r.amount) : '—'),h('td', { className: 'dmp-row-meta' },h('div', null, r.message || '—'),
accts.length > 0 ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 } },accts.map((a, idx) => h(Tag, {key: (a.accountId || idx) + ':' + (a.region || ''),
text: `${a.label || a.accountId}${a.region === 'global' ? '·国际' : ''} ${stateText(a.state)}${a.amount ? ' +' + a.amount : ''}`,
tone: stateTone(a.state),}))) : null),h('td', null, h('div', { className: 'dmp-inline', style: { gap: 4 } },(r.id === 'doubao' || r.id === 'lobsterai') ? h('button', { className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runOpenApp(r.id) }, L('打开客户端', 'Open app')) : null,
h('button', { className: 'dmp-btn sm', disabled: !!busy || d.running || !isSup, onClick: () => void runOneCheckin(r.id) }, L('签到', 'Check in')))))}) : h('tr', null, h('td', { colSpan: 6, className: 'dmp-empty' }, L('没有可签到的提供商。', 'Nothing to check in.')))))),
wbGrowth ? h('div', { className: 'dmp-card', style: { marginTop: 12 } },h('div', { className: 'dmp-inline', style: { marginBottom: 6, flexWrap: 'wrap', gap: 8 } },h('strong', null, L('WorkBuddy 成长中心（默认关闭）', 'WorkBuddy Growth Center (OFF by default)')),
wbGrowth.lastRunAt ? h('span', { className: 'dmp-note', style: { margin: 0 } }, L('上次：', 'Last: ') + fmtTime(wbGrowth.lastRunAt)) : null,h('span', { className: 'dmp-grow' }),h('button', { className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runGrowth('status') }, L('查成长状态', 'Refresh status')),
h('button', { className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runGrowth('activity') }, L('检查/点亮活跃', 'Check/light activity')),h('button', { className: 'dmp-btn sm primary', disabled: !!busy, onClick: () => void runGrowth('redeem') }, L('立即兑换奖励', 'Redeem rewards'))),
h('div', { className: 'dmp-sub', style: { marginBottom: 8 } }, L('两项默认关闭，避免重复执行。自动执行时先点亮活跃再兑换奖励；桌面只读凭据自动跳过。', 'Disabled by default to avoid duplicate runs. Desktop read-only credentials are skipped.')),h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 14 } },
h('span', { className: 'dmp-inline', style: { gap: 6 } },h(Switch, { on: wbGrowth.autoRedeem === true, disabled: !!busy, onClick: () => void saveGrowthCfg({ autoRedeem: !wbGrowth.autoRedeem }) }),h('span', null, L('自动兑换连签奖励', 'Auto redeem streak tiers'))),h('span', { className: 'dmp-inline', style: { gap: 6 } },
h(Switch, { on: wbGrowth.autoActivity === true, disabled: !!busy, onClick: () => void saveGrowthCfg({ autoActivity: !wbGrowth.autoActivity }) }),h('span', null, L('自动点亮今日活跃', 'Auto light daily activity'))),h('span', { className: 'dmp-inline', style: { gap: 6 } },h('span', { className: 'dmp-sub' }, L('每日时刻', 'Time')),
h('input', {type: 'time',value: wbGrowth.time || '09:30',disabled: !!busy,style: { fontSize: 12, padding: '2px 4px', borderRadius: 6, border: '1px solid var(--dmp-line)', background: 'transparent', color: 'inherit' },
onChange: (e) => { const v = e.target.value; if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v)) void saveGrowthCfg({ time: v }) },}))),growthRows.length ? h('table', { className: 'dmp-table' },h('thead', null, h('tr', null,h('th', null, L('账号', 'Account')),h('th', null, L('区', 'Region')),h('th', null, L('连签', 'Streak')),
h('th', null, L('档位', 'Tiers')),h('th', null, L('今日活跃', 'Today')),h('th', null, L('最近执行', 'Last action')))),h('tbody', null, growthRows.map((g, i) => {
const rk = `${g.region}:${g.accountId}`
const rd = redeemMap.get(rk)
const ac = actMap.get(rk)
const tiers = Array.isArray(g.tiers) ? g.tiers : []
return h('tr', { key: rk + ':' + i },h('td', null, g.label || g.accountId, g.readOnly ? h(Tag, { text: L('只读', 'RO'), tone: 'warn' }) : null),h('td', null, g.region === 'global' ? L('国际', 'Global') : L('国内', 'CN')),
h('td', { className: 'dmp-num' }, g.state === 'ok' ? L(`${g.streakDays} 天`, `${g.streakDays}d`) : '—'),
h('td', null, tiers.length ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },tiers.map((t) => h(Tag, {key: t.tier,
text: `${t.tier}:${t.status === 'claimed' ? L('已领', 'claimed') : t.status === 'available' ? L('可兑', 'ready') : L('未达', 'locked')}`,
tone: t.status === 'claimed' ? 'ok' : t.status === 'available' ? 'accent' : '',}))) : '—'),h('td', null, g.state === 'ok'
? h(Tag, { text: g.todayActive ? L(`已点亮 (${g.todayScore})`, `Active (${g.todayScore})`) : L('未点亮', 'Inactive'), tone: g.todayActive ? 'ok' : 'warn' })
: h(Tag, { text: L('查询失败', 'Failed'), tone: 'bad' })),h('td', { className: 'dmp-row-meta' }, [ac?.message, rd?.message].filter(Boolean).join('；') || g.message || '—'))
}))) : h('div', { className: 'dmp-sub' }, L('点击右上角「查成长状态」读取国内/国际账号的连签档位与今日活跃度（纯只读）。', 'Click "Refresh status" to read CN/Global streak tiers and daily activity (read-only).'))) : null,renew ? h('div', { className: 'dmp-card', style: { marginTop: 12 } },
h('div', { className: 'dmp-inline', style: { marginBottom: 6, flexWrap: 'wrap', gap: 8 } },h('strong', null, L('安全自动登录续期（默认关闭）', 'Safe OAuth auto-renewal (OFF by default)')),h(Switch, { on: renew.enabled === true, disabled: !!busy, onClick: () => void saveRenewCfg({ enabled: !renew.enabled }) }),
h('span', { className: 'dmp-sub' }, renew.enabled ? L('已开启后台检查', 'Background ON') : L('已关闭', 'OFF')),renew.lastRunAt ? h('span', { className: 'dmp-note', style: { margin: 0 } }, L('上次：', 'Last: ') + fmtTime(renew.lastRunAt)) : null,h('span', { className: 'dmp-grow' }),
h('button', { className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runRenew(false) }, L('立即检查并续期', 'Check & renew')),h('button', { className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runRenew(true) }, L('强制刷新', 'Force refresh'))),
h('div', { className: 'dmp-sub', style: { marginBottom: 8 } }, L('仅续期本插件独占 auth/ 目录下的 OAuth 凭据（Codex / Kimi / Grok / Claude / Antigravity），绝不触碰与其他插件或桌面端共用的渠道凭据文件，避免一次性 refresh_token 冲突失效。', 'Only renews plugin-owned OAuth files under auth/ (Codex/Kimi/Grok/Claude/Antigravity). Never touches shared channel credentials.')),
h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 10 } },Object.entries(renewLabels).map(([pid, lb]) => h('label', { key: pid, className: 'dmp-sub', style: { display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer' } },h('input', {type: 'checkbox',
checked: renew.providers?.[pid] !== false,disabled: !!busy,onChange: (e) => void saveRenewCfg({ providers: { ...(renew.providers || {}), [pid]: e.target.checked } }),}),lb))),Array.isArray(renew.authFiles) && renew.authFiles.length ? h('table', { className: 'dmp-table' },h('thead', null, h('tr', null,
h('th', null, L('提供商', 'Provider')),h('th', null, L('账号 / 文件', 'Account / File')),h('th', null, L('剩余有效期', 'Remaining')),h('th', null, L('续期状态', 'Status')))),h('tbody', null, renew.authFiles.map((f) => {const rr = renewMap.get(f.file)
return h('tr', { key: f.file },h('td', null, renewLabels[f.type] || f.type || '—'),h('td', { className: 'dmp-row-meta' }, f.account || f.file),h('td', { className: 'dmp-num' }, fmtRem(f.remainingMs)),h('td', null, rr
? h('span', { className: 'dmp-inline', style: { gap: 6 } }, h(Tag, { text: stateText(rr.status) || rr.status, tone: stateTone(rr.status) }), h('span', { className: 'dmp-sub' }, rr.message || ''))
: h(Tag, { text: !f.supportsRefresh ? L('免续期', 'N/A') : !f.hasRefreshToken ? L('无刷新令牌', 'No RT') : L('待检查', 'Idle'), tone: f.supportsRefresh && f.hasRefreshToken ? '' : 'warn' })))}))) : h('div', { className: 'dmp-sub' }, L('本插件 auth/ 目录下暂无可管理的引擎 OAuth 凭据文件。', 'No engine OAuth files found under auth/.'))) : null,
riskConfirm ? h(ConfirmModal, {title: riskConfirm.title,message: riskConfirm.message,confirmText: riskConfirm.confirmText,danger: riskConfirm.danger,onConfirm: riskConfirm.onConfirm,onCancel: () => setRiskConfirm(null),}) : null)}
function UsageTab () { return h(UsagePane, { provider: '' }) }
function CreditTab () {const [d, setD] = useState(null)
const [msg, setMsg] = useState('')
const [syncing, setSyncing] = useState(false)
const [filter, setFilter] = useState('all')
const [hideEmpty, setHideEmpty] = useState(true)
const [sortBy, setSortBy] = useState('urgency')
const [expanded, setExpanded] = useState(() => new Set())
const load = useCallback(async (force = false) => {if (force) setSyncing(true)
setMsg('')
try {const url = force ? '/credit/lines?refresh=1' : '/credit/lines'
setD(await api('GET', url))} catch (e) { setMsg(e.message) }
finally { if (force) setSyncing(false) }}, [])
useEffect(() => { void load(false) }, [load])
const setCfg = async (patch) => {try { await api('POST', '/credit/config', patch); await load(false) } catch (e) { setMsg(e.message) }}
const toggleExpand = (id) => setExpanded((prev) => {const next = new Set(prev)
if (next.has(id)) next.delete(id)
else next.add(id)
return next
})
const fmtCountdown = (hrs) => {if (hrs == null) return L('无到期限制', 'No expiry')
if (hrs <= 0) return L('即将过期', 'Expiring')
if (hrs < 1) return L('< 1 小时', '< 1h')
if (hrs < 48) return Math.round(hrs) + L(' 小时', 'h')
const days = Math.floor(hrs / 24)
const remH = Math.round(hrs - days * 24)
return remH > 0 ? L(`${days} 天 ${remH} 小时`, `${days}d ${remH}h`) : L(`${days} 天`, `${days}d`)
}
const riskMeta = (r) => {if (r === 'high') return { text: L('高风险', 'High'), tone: 'bad' }
if (r === 'medium') return { text: L('中风险', 'Medium'), tone: 'warn' }
if (r === 'low') return { text: L('低风险', 'Low'), tone: 'ok' }
if (r === 'none') return { text: L('无过期', 'No expiry'), tone: 'ok' }
return { text: L('已耗尽', 'Empty'), tone: '' }}
const allLines = (d && Array.isArray(d.lines)) ? d.lines : []
const summary = (d && d.summary) || {}
const emptyCount = allLines.filter((l) => (Number(l.amount) || 0) <= 0).length
const visible = useMemo(() => {let list = allLines.filter((l) => {if (hideEmpty && (Number(l.amount) || 0) <= 0) return false
if (filter === 'risk') return l.riskLevel === 'high' || l.riskLevel === 'medium' || (Number(l.expiring7d) || 0) > 0
if (filter === 'cn') return l.region === 'cn'
if (filter === 'global') return l.region === 'global'
return true
})
list = [...list].sort((a, b) => {if (sortBy === 'waste') return (Number(b.projectedWaste) || 0) - (Number(a.projectedWaste) || 0)
if (sortBy === 'expiry') {const ah = a.hoursLeft == null ? Infinity : a.hoursLeft
const bh = b.hoursLeft == null ? Infinity : b.hoursLeft
return ah - bh
}
if (sortBy === 'amount') return (Number(b.amount) || 0) - (Number(a.amount) || 0)
return (Number(b.urgencyScore) || 0) - (Number(a.urgencyScore) || 0) || (Number(b.projectedWaste) || 0) - (Number(a.projectedWaste) || 0)})
return list
}, [allLines, filter, hideEmpty, sortBy])
const maxAmount = Math.max(1, ...visible.map((l) => Number(l.amount) || 0))
const topRec = summary.topRecommendation
const statCard = (label, value, sub) => h('div', { className: 'dmp-stat' },h('span', null, label),h('b', null, value),sub ? h('div', { className: 'dmp-sub', style: { marginTop: 2 } }, sub) : null)
return h('div', null,h('div', { className: 'dmp-inline', style: { marginBottom: 10, flexWrap: 'wrap', gap: 8 } },h('span', { className: 'dmp-sub' }, L('按真实积分包到期节点与实测消耗估算浪费风险（不自动切换模型）', 'Expiry-package & real burn-rate waste forecast')),
d?.updatedAt ? h('span', { className: 'dmp-row-meta' }, L('更新于 ', 'Updated ') + fmtTime(d.updatedAt)) : null,h('span', { className: 'dmp-grow' }),h('button', { className: 'dmp-btn primary', disabled: syncing, onClick: () => void load(true) }, syncing ? L('同步中…', 'Syncing…') : L('实时同步全部积分', 'Sync all credits')),
h('button', { className: 'dmp-btn', disabled: syncing, onClick: () => void load(false) }, L('刷新', 'Refresh'))),msg ? h('div', { className: 'dmp-alert err', style: { marginBottom: 8 } }, msg) : null,d ? h('div', { className: 'dmp-cards', style: { marginBottom: 10 } },
statCard(L('总可用积分', 'Total credits'), fmt(summary.totalCredits || 0), L(`${summary.activeLineCount || 0} 条有余额线路`, `${summary.activeLineCount || 0} active`)),
statCard(L('7 天内将过期', 'Expiring in 7d'), fmt(summary.expiring7dTotal || 0), (summary.expiring24hTotal || 0) > 0 ? L(`其中 24h 内 ${fmt(summary.expiring24hTotal)}`, `${fmt(summary.expiring24hTotal)} in 24h`) : L(`${summary.expiringLineCount || 0} 条临期线路`, `${summary.expiringLineCount || 0} expiring`)),
statCard(L('预计浪费积分', 'Projected waste'), fmt(summary.projectedWasteTotal || 0), (summary.highRiskCount || 0) > 0 ? L(`${summary.highRiskCount} 条高风险`, `${summary.highRiskCount} high risk`) : L('暂无高风险线路', 'No high risk')),
statCard(L('优先推荐线路', 'Top priority'), topRec ? topRec.label : L('暂无急迫项', 'None urgent'), topRec ? L(`需日耗 ${fmt(Math.round(topRec.needPerDay || 0))} · ${fmtCountdown(topRec.hoursLeft)}`, `Need ${fmt(Math.round(topRec.needPerDay || 0))}/d`) : L('当前无需赶进度', 'All balanced'))) : null,
h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 6 } },[['all', L('全部', 'All')], ['risk', L('有过期风险', 'Expiring')], ['cn', L('国内', 'China')], ['global', L('国际', 'Global')]].map(([k, lb]) =>
h('button', { key: k, className: 'dmp-btn sm' + (filter === k ? ' primary' : ''), onClick: () => setFilter(k) }, lb)),h('label', { className: 'dmp-inline', style: { gap: 4, marginLeft: 8, fontSize: 12, cursor: 'pointer' } },
h('input', { type: 'checkbox', checked: hideEmpty, onChange: (e) => setHideEmpty(e.target.checked) }),
L(`隐藏零余额${emptyCount ? ` (${emptyCount})` : ''}`, `Hide zero${emptyCount ? ` (${emptyCount})` : ''}`)),
h('span', { className: 'dmp-grow' }),h('select', { className: 'dmp-input', style: { width: 'auto', minWidth: 120, padding: '3px 8px', fontSize: 12 }, value: sortBy, onChange: (e) => setSortBy(e.target.value) },h('option', { value: 'urgency' }, L('按紧迫度', 'By urgency')),
h('option', { value: 'waste' }, L('按预计浪费', 'By waste')),h('option', { value: 'expiry' }, L('按最快到期', 'By expiry')),h('option', { value: 'amount' }, L('按剩余积分', 'By balance')))),!d ? h('div', { className: 'dmp-empty' }, L('读取中…', 'Loading…'))
: h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },h('thead', null, h('tr', null,h('th', null, L('线路', 'Line')),h('th', null, L('剩余积分', 'Credits')),h('th', null, L('到期倒计时', 'Expiry')),h('th', null, L('日需 / 实测日耗', 'Need / Burn per day')),h('th', null, L('风险与预计浪费', 'Risk & waste')),
h('th', null, L('操作', 'Actions')))),h('tbody', null, visible.length ? visible.flatMap((l) => {const rm = riskMeta(l.riskLevel)
const hasDetail = (Array.isArray(l.packages) && l.packages.length > 0) || (Array.isArray(l.accounts) && l.accounts.length > 1)
const isOpen = expanded.has(l.id)
const subText = (Array.isArray(l.accounts) && l.accounts.length > 1)
? L(`${l.accounts.length} 个账号`, `${l.accounts.length} accounts`)
: (l.account || l.planName || '')
const rows = [h('tr', { key: l.id },h('td', null,h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },h('span', { style: { fontWeight: 500 } }, l.label || l.id),h(Tag, { text: l.region === 'global' ? L('国际', 'Global') : L('国内', 'China') }),
l.pinned ? h(Tag, { text: L('常用', 'Pinned'), tone: 'accent' }) : null),subText ? h('div', { className: 'dmp-sub', style: { marginTop: 2 } }, subText) : null),h('td', { className: 'dmp-num' },h('div', { style: { fontWeight: 500 } }, fmt(l.amount)),
h('div', { className: 'dmp-bar' }, h('i', { style: { width: Math.round(((Number(l.amount) || 0) / maxAmount) * 100) + '%' } }))),h('td', null,h('div', { style: { fontWeight: l.hoursLeft != null && l.hoursLeft <= 48 ? 600 : 400 } }, fmtCountdown(l.hoursLeft)),
l.expiry ? h('div', { className: 'dmp-sub' }, fmtTime(l.expiry)) : null),h('td', { className: 'dmp-num' },
h('div', null, l.needPerDay > 0 ? L(`需 ${fmt(Math.round(l.needPerDay))}/天`, `${fmt(Math.round(l.needPerDay))}/d`) : '—'),
h('div', { className: 'dmp-sub' }, l.burnPerDay > 0 ? L(`实测 ${fmt(Math.round(l.burnPerDay))}/天`, `burn ${fmt(Math.round(l.burnPerDay))}/d`) : L('采样中', 'sampling'))),
h('td', null,h('div', { className: 'dmp-inline', style: { gap: 6 } },h(Tag, { text: rm.text, tone: rm.tone }),
l.projectedWaste > 0 ? h('span', { className: 'dmp-num', style: { fontSize: 12 } }, L(`约废 ${fmt(Math.round(l.projectedWaste))}`, `~${fmt(Math.round(l.projectedWaste))}`)) : null),
l.advice ? h('div', { className: 'dmp-sub', style: { marginTop: 2, maxWidth: 220 } }, l.advice) : null),h('td', null,h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'nowrap' } },
hasDetail ? h('button', { className: 'dmp-btn sm', onClick: () => toggleExpand(l.id) }, isOpen ? L('收起', 'Hide') : L('详情', 'Details')) : null,h('button', { className: 'dmp-btn sm', onClick: () => void setCfg({ pin: l.id, on: !l.pinned }) }, l.pinned ? L('取消常用', 'Unpin') : L('设为常用', 'Pin')))))]
if (hasDetail && isOpen) {rows.push(h('tr', { key: l.id + ':detail' },h('td', { colSpan: 6, style: { background: 'var(--bg-soft, rgba(127,127,127,0.06))', padding: '10px 14px' } },Array.isArray(l.accounts) && l.accounts.length > 1 ? h('div', { style: { marginBottom: (l.packages || []).length ? 8 : 0 } },
h('div', { className: 'dmp-sub', style: { fontWeight: 600, marginBottom: 4 } }, L('多账号余额明细', 'Account balances')),h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },l.accounts.map((a, idx) => h(Tag, {key: idx,
text: a.error ? `${a.name} · ${L('异常', 'Error')}` : `${a.name}: ${fmt(a.amount)}`,
tone: a.error ? 'bad' : (a.active ? 'accent' : ''),})))) : null,Array.isArray(l.packages) && l.packages.length > 0 ? h('div', null,
h('div', { className: 'dmp-sub', style: { fontWeight: 600, marginBottom: 4 } }, L(`积分包到期明细（共 ${l.packages.length} 个未过期）`, `Expiring packages (${l.packages.length})`)),
h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 6 } },l.packages.map((pkg, idx) => h('div', { key: idx, style: { fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border, rgba(127,127,127,0.2))' } },
h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 6 } },h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, pkg.name),h('b', { className: 'dmp-num' }, fmt(pkg.remain))),
h('div', { className: 'dmp-sub' }, `${fmtCountdown(pkg.hoursLeft)} · ${fmtTime(pkg.expiry)}`))))) : null)))
}
return rows
}) : [h('tr', { key: 'empty' }, h('td', { colSpan: 6, className: 'dmp-empty' }, L('当前筛选下没有可显示的积分线路，点击「实时同步全部积分」获取最新余额。', 'No matching credit lines. Click "Sync all credits" to fetch live balances.')))]))))}
function EngineTab () {const [info, setInfo] = useState(null)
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
const loadKeys = useCallback(async () => {try { const r = await api('GET', '/keys?all=1'); if (Array.isArray(r)) setKeys(r) } catch {}}, [])
const load = useCallback(async () => {setBusy(true); setError('')
try { setInfo(await api('GET', '/engine')); void loadKeys() }
catch { setInfo(null); setError(L('网关配置读取失败，请重试。', 'Unable to read gateway config.')) }
finally { setBusy(false) }}, [loadKeys])
useEffect(() => { void load() }, [load])
const rotateKey = async () => {setBusy(true); setError(''); setMsg(''); setRotConfirm(false)
try {const r = await api('POST', '/engine/gateway-key/rotate', {})
setInfo((prev) => (prev ? { ...prev, gatewayKeyMasked: r.masked || prev.gatewayKeyMasked } : prev))
if (navigator.clipboard?.writeText && r?.key) await navigator.clipboard.writeText(r.key).catch(() => {})
setMsg(L('已轮换主 Key（' + (r.masked || '') + '），旧主 Key 已失效。', 'Rotated primary key; old key revoked.'))} catch (e) { setError(e?.message || 'rotate failed') } finally { setBusy(false) }}
const issueKey = async () => {const name = kName.trim()
if (!name) return setError(L('请输入 Key 名称', 'Enter key name'))
setBusy(true); setError(''); setNewKey('')
try {const payload = { name, expiresInDays: Number(kDays) || 0, scopes: kScopes.trim() || null }
const rpm = parseInt(kRpm, 10)
const dr = parseInt(kDayReq, 10)
const dt = parseInt(kDayTok, 10)
if (rpm > 0) payload.rpmLimit = rpm
if (dr > 0) payload.dailyReqLimit = dr
if (dt > 0) payload.dailyTokenLimit = dt
const r = await api('POST', '/keys', payload)
setNewKey(r.key || ''); setKName(''); setKDays(''); setKScopes(''); setKRpm(''); setKDayReq(''); setKDayTok('')
await loadKeys()} catch (e) { setError(e?.message || 'issue failed') } finally { setBusy(false) }}
const revokeKey = async (id) => {setBusy(true); setError(''); setMsg('')
try {const r = await api('POST', '/keys/' + encodeURIComponent(id) + '/revoke', { cleanEngineYaml: true })
if (r?.cleanedEngineYaml > 0) setMsg(L(`已吊销并清理 engine.yaml 中 ${r.cleanedEngineYaml} 条残留`, `Revoked and cleaned ${r.cleanedEngineYaml} engine.yaml leftover(s)`))
await loadKeys()}
catch (e) { setError(e?.message || 'revoke failed') } finally { setBusy(false) }}
const copyGatewayKey = async () => {setBusy(true); setError(''); setMsg('')
try {const r = await api('POST', '/engine/gateway-key', {})
if (!r?.key) throw new Error('empty_key')
if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {await navigator.clipboard.writeText(r.key)
setMsg(L('已复制内置网关 Key（' + (r.masked || '') + '），可在 DSH「模型 → 服务商」任意 dsh-model-* 的 API key 框粘贴替换。', 'Copied built-in gateway key.'))} else {setMsg(L('当前环境不支持自动剪贴板写入，请打开 ~/.dsh/dsh-model/secrets.json 复制 gatewayKey（' + (r.masked || '') + '）。', 'Clipboard unavailable; copy gatewayKey from secrets.json.'))}
setInfo((prev) => (prev ? { ...prev, gatewayKeyMasked: r.masked || prev.gatewayKeyMasked } : prev))} catch (e) { setError(L('读取本机网关 Key 失败：', 'Failed to read gateway key: ') + (e?.message || e)) }
finally { setBusy(false) }}
const regenerate = async () => {setBusy(true); setError(''); setMsg(''); setConfirm(false)
try {const result = await api('POST', '/engine/regenerate', {})
setInfo(result)
setMsg(result.changed ? L('已接管配置归属并备份原文件。', 'Ownership updated with backup.') : L('配置已归属本插件，无需变更。', 'Already owned by this plugin.'))} catch { setError(L('配置更新失败，请检查原文件。', 'Update failed; check original file.')) }
finally { setBusy(false) }}
const checkSync = async () => {setBusy(true); setSyncMsg('')
try { setSync(await api('GET', '/dsh/models')) } catch (e) { setSyncMsg(e.message) } finally { setBusy(false) }}
const doSync = async () => {setBusy(true); setSyncMsg('')
try {const r = await api('POST', '/dsh/sync', {})
setSync(r)
setSyncMsg((r.added || r.reconciled || r.applied) ? L('已对账写入 DSH 配置并备份原文件；重启 DSH 后生效。', 'Reconciled into DSH config with backup; restart DSH to apply.') : L('DSH 已是最新，无需写入。', 'Already up to date.'))} catch (e) { setSyncMsg(e.message) } finally { setBusy(false) }}
const toggleAutoSync = async () => {const next = !(info?.autoSyncDsh ?? sync?.autoSyncDsh)
setBusy(true); setSyncMsg('')
try {const r = await api('POST', '/dsh/auto-sync', { on: next })
setInfo((prev) => (prev ? { ...prev, autoSyncDsh: next, ...(r?.builtinGateway ? { builtinGateway: r.builtinGateway } : {}) } : prev))
if (r?.sync) setSync({ ...r.sync, autoSyncDsh: next, ...(r?.builtinGateway ? { builtinGateway: r.builtinGateway } : {}) })
if (next) {const added = r?.sync?.added || 0
setSyncMsg(added ? L(`已开启自动写回并同步 ${added} 个服务商（重启 DSH 后生效）。`, `Auto-sync ON: synced ${added}.`) : L('已开启自动写回 DSH 服务商。', 'Auto-sync ON.'))
} else {const rm = r?.unsync?.removed || 0
setSyncMsg(rm ? L(`已关闭自动写回并删除本插件写入的 ${rm} 个服务商（已备份，重启 DSH 后生效）。`, `Auto-sync OFF: removed ${rm}.`) : L('已关闭自动写回（DSH 中无本插件写入的 dsh-model-* 条目）。', 'Auto-sync OFF.'))
}} catch (e) { setSyncMsg(e.message) } finally { setBusy(false) }}
return h('div', null,info ? h('div', { className: 'dmp-cards' }, [[L('生成者', 'Generator'), info.owned ? L('本插件', 'This plugin') : (info.generator || '—')],[L('来源条目', 'Entries'), info.entries ?? '—'],[L('模型数', 'Models'), info.models ?? '—'],[L('文件大小', 'Size'), info.bytes == null ? '—' : info.bytes + ' B'],
].map(([lb, val]) => h('div', { key: lb, className: 'dmp-stat' }, h('b', null, String(val)), h('span', null, lb)))) : null,error ? h('div', { className: 'dmp-alert err' }, error) : null,msg ? h('div', { className: 'dmp-alert ok' }, msg) : null,
h('div', { className: 'dmp-inline', style: { marginBottom: 10, flexWrap: 'wrap' } },h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void load() }, L('重新读取', 'Reload')),h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void copyGatewayKey() }, L('复制本机网关 Key', 'Copy gateway key')),
info?.gatewayKeyMasked ? h('span', { className: 'dmp-sub' }, L('当前 Key：', 'Key: ') + info.gatewayKeyMasked) : null,!rotConfirm
? h('button', { className: 'dmp-btn', disabled: busy, onClick: () => setRotConfirm(true) }, L('轮换主 Key', 'Rotate key'))
: h('span', { className: 'dmp-inline' },h('button', { className: 'dmp-btn primary sm', disabled: busy, onClick: () => void rotateKey() }, L('确认轮换', 'Confirm')),h('button', { className: 'dmp-btn sm', onClick: () => setRotConfirm(false) }, L('取消', 'Cancel'))),!confirm
? h('button', { className: 'dmp-btn', disabled: busy || !info || info.exists === false || info.owned === true, onClick: () => setConfirm(true) }, L('接管配置文件', 'Adopt config file'))
: h('span', { className: 'dmp-inline' },h('span', { className: 'dmp-sub' }, L('确认接管并备份？', 'Confirm adopt?')),h('button', { className: 'dmp-btn primary sm', disabled: busy, onClick: () => void regenerate() }, L('确认', 'Confirm')),
h('button', { className: 'dmp-btn sm', onClick: () => setConfirm(false) }, L('取消', 'Cancel')))),info?.builtinGateway ? h('div', { className: 'dmp-alert ' + (info.builtinGateway.running || info.builtinGateway.external ? 'ok' : 'warn'), style: { marginBottom: 8 } },info.builtinGateway.running
? L(`内置免外部网关直连：运行中（127.0.0.1:${info.builtinGateway.port} · ${info.builtinGateway.providers} 家服务商 / ${info.builtinGateway.models} 个模型）`, `Built-in loopback gateway running on 127.0.0.1:${info.builtinGateway.port}`)
: info.builtinGateway.external
? L(`检测到外部网关已监听 127.0.0.1:${info.builtinGateway.port}，本插件自动复用。`, `External gateway detected on 127.0.0.1:${info.builtinGateway.port}.`)
: L(`内置免外部网关直连：未启动（打开下方「自动写回 DSH 服务商」后自动启动）。`, `Built-in loopback gateway stopped.`)) : null,
info?.builtinGateway?.providerNames?.length ? h('div', { className: 'dmp-note', style: { marginTop: -4, marginBottom: 8 } }, L('内置直连已接入服务商：', 'Active built-in providers: ') + info.builtinGateway.providerNames.join('、')) : null,h('div', { className: 'dmp-inline', style: { marginBottom: 8, gap: 8, flexWrap: 'wrap' } },
h(Switch, { on: !!(info?.autoSyncDsh ?? sync?.autoSyncDsh), disabled: busy, onClick: () => void toggleAutoSync() }),h('strong', { style: { fontWeight: 600 } }, L('自动写回 DSH 服务商', 'Auto-sync providers to DSH')),
h('span', { className: 'dmp-sub' }, L('打开时自动启动内置直连网关并在「模型 → 服务商」注册 dsh-model-*（含 API Key 与已直连渠道）；关闭时自动清除并停网关（不影响其他服务商和手动添加项）', 'ON: start built-in gateway and register dsh-model-* entries; OFF: remove and stop.'))),
h('div', { className: 'dmp-sub', style: { marginBottom: 4 } }, L('同步到 DSH 模型列表（cordis.patch.yml）', 'Sync to DSH model list')),h('div', { className: 'dmp-inline' },h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void checkSync() }, L('检查差异', 'Check diff')),
h('button', { className: 'dmp-btn primary', disabled: busy || !(sync?.missing?.length || sync?.modelDiffs?.length || sync?.needsReconcile), onClick: () => void doSync() }, L('同步到 DSH', 'Sync to DSH'))),sync ? h('p', { className: 'dmp-note' },
L('可注册服务商 ' + (sync.providers ?? sync.engineProviders) + ' 个 · DSH 已有 ' + sync.dshProviders + ' 个 · 待补 ' + (sync.missing || []).length + ' 个','Registrable ' + (sync.providers ?? sync.engineProviders) + ' · DSH ' + sync.dshProviders + ' · Missing ' + (sync.missing || []).length) +
((sync.modelDiffs || []).length ? L(' · 另有 ' + sync.modelDiffs.length + ' 家供应商有新增模型', ' · ' + sync.modelDiffs.length + ' providers have new models') : '') +
(sync.needsReconcile && !(sync.missing || []).length && !(sync.modelDiffs || []).length ? L(' · 另有上下文/倍率或展示名待更新', ' · Context/rate metadata updates available') : '')) : null,
sync && sync.gatewayListening === false && !info?.builtinGateway?.running ? h('div', { className: 'dmp-alert warn', style: { marginTop: 6 } }, L(`当前本机网关端口 127.0.0.1:${sync.port || 9934} 未启动：点击「同步到 DSH」或开启「自动写回 DSH 服务商」即可自动拉起内置直连网关。`, `Local gateway 127.0.0.1:${sync.port || 9934} is not listening.`)) : null,
sync?.channelModelsPending?.length ? h('div', { className: 'dmp-note' }, L('说明：以下渠道暂未开放标准 OpenAI 兼容对话接口，暂不写入服务商列表：', 'Channels without a standard OpenAI-compatible chat endpoint yet: ') + sync.channelModelsPending.map((x) => `${x.id}(${x.count})`).join('、')) : null,
sync?.missing?.length ? h('div', { className: 'dmp-pre' }, sync.missing.map((m) => m.key + '（' + m.models + L(' 个模型）', ' models)')).join('\n')) : null,syncMsg ? h('div', { className: 'dmp-alert ok' }, syncMsg) : null,h('details', { style: { marginTop: 10 } },
h('summary', { className: 'dmp-sub', style: { cursor: 'pointer' } }, L('多 Key 签发与吊销（' + keys.length + '）', 'Managed Keys (' + keys.length + ')')),h('div', { className: 'dmp-inline', style: { marginTop: 6, gap: 6, flexWrap: 'wrap' } },
h('input', { className: 'dmp-input', style: { width: 120 }, placeholder: L('名称', 'Name'), value: kName, onChange: (e) => setKName(e.target.value) }),h('input', { className: 'dmp-input', style: { width: 76 }, placeholder: L('有效天', 'Days'), value: kDays, onChange: (e) => setKDays(e.target.value) }),
h('input', { className: 'dmp-input', style: { width: 140 }, placeholder: L('作用域(逗号分隔)', 'Scopes'), value: kScopes, onChange: (e) => setKScopes(e.target.value) }),
h('input', { className: 'dmp-input', style: { width: 64 }, type: 'number', min: 0, placeholder: 'RPM', value: kRpm, onChange: (e) => setKRpm(e.target.value) }),
h('input', { className: 'dmp-input', style: { width: 70 }, type: 'number', min: 0, placeholder: L('日次', 'DayReq'), value: kDayReq, onChange: (e) => setKDayReq(e.target.value) }),
h('input', { className: 'dmp-input', style: { width: 78 }, type: 'number', min: 0, placeholder: L('日Tok', 'DayTok'), value: kDayTok, onChange: (e) => setKDayTok(e.target.value) }),h('button', { className: 'dmp-btn sm primary', disabled: busy, onClick: () => void issueKey() }, L('签发', 'Issue'))),
newKey ? h('div', { className: 'dmp-alert ok', style: { marginTop: 6, wordBreak: 'break-all' } },L('仅显示一次：', 'Shown once: ') + newKey,h('button', { className: 'dmp-btn sm', style: { marginLeft: 6 }, onClick: () => void navigator.clipboard?.writeText?.(newKey) }, L('复制', 'Copy'))) : null,
keys.length ? h('div', { style: { marginTop: 6 } }, keys.map((k) => h('div', { key: k.id || k.name, className: 'dmp-inline', style: { gap: 8, padding: '3px 0', fontSize: 12, flexWrap: 'wrap' } },h('strong', null, k.name),h('span', { className: 'dmp-sub' }, k.key),
h('span', { className: 'dmp-sub' }, k.status || 'active'),k.scopes?.length ? h('span', { className: 'dmp-sub' }, '[' + k.scopes.join(',') + ']') : null,k.rpmLimit > 0 ? h(Tag, { text: 'RPM:' + k.rpmLimit }) : null,k.dailyReqLimit > 0 ? h(Tag, { text: L('日次:', 'Req:') + k.dailyReqLimit }) : null,
k.dailyTokenLimit > 0 ? h(Tag, { text: L('日Tok:', 'Tok:') + (k.dailyTokenLimit >= 1000 ? (k.dailyTokenLimit / 1000).toFixed(k.dailyTokenLimit % 1000 === 0 ? 0 : 1) + 'k' : k.dailyTokenLimit) }) : null,h('span', { className: 'dmp-sub' }, (k.stats?.d1?.requests ?? k.stats?.requests ?? 0) + L(' 次', ' req')),
k.status === 'active' ? h('button', { className: 'dmp-btn sm', disabled: busy, onClick: () => void revokeKey(k.id || k.name) }, L('吊销', 'Revoke')) : null))) : null))}
function CodexImportCard ({ standalone = false } = {}) {const [st, setSt] = useState(null)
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
const load = useCallback(async () => {try {const r = await api('GET', '/codex/status')
setSt(r)
setSlotMap(r?.codexModelMap && typeof r.codexModelMap === 'object' ? r.codexModelMap : {})
setReasoningMap(r?.codexReasoningMap && typeof r.codexReasoningMap === 'object' ? r.codexReasoningMap : {})
if (typeof r?.codexAliasToDefault === 'boolean') setAliasToDefault(r.codexAliasToDefault)
if (r?.loopbackProxy?.systemProxyEnabled && !r?.loopbackProxy?.noProxyOk) setFixNoProxy(true)
setModel((prev) => {if (prev && (r.models || []).some((m) => m.id === prev)) return prev
if (r.codexDefaultModel && (r.models || []).some((m) => m.id === r.codexDefaultModel)) return r.codexDefaultModel
if (r.isActive && r.activeModel && (r.models || []).some((m) => m.id === r.activeModel)) return r.activeModel
return r.models?.[0]?.id || ''
})} catch (e) { setErr(e?.message || L('读取 Codex 配置状态失败', 'Failed to load Codex status')) }}, [])
useEffect(() => { void load() }, [load])
const copyText = async (val, okText) => {try {if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {await navigator.clipboard.writeText(val)
setMsg(okText); setErr('')} else {setErr(L('当前环境不支持自动剪贴板写入。', 'Clipboard unavailable.'))}} catch (e) { setErr(String(e?.message || e)) }}
const doImport = async () => {setBusy(true); setMsg(''); setErr('')
try {const r = await api('POST', '/codex/sync', { model, switchActive, ensureNoProxy: fixNoProxy, aliasToDefault })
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
finally { setBusy(false) }}
const doFixNoProxy = async () => {setBusy(true); setMsg(''); setErr('')
try {const r = await api('POST', '/codex/no-proxy', {})
setSt((prev) => (prev ? { ...prev, loopbackProxy: r.loopbackProxy || prev.loopbackProxy } : prev))
setFixNoProxy(false)
setMsg(r.changed
? L(`已写入用户环境变量 NO_PROXY=${r.value}（新增：${(r.added || []).join(', ')}）。请完全退出并重启 Codex 后生效。`, 'Updated NO_PROXY.')
: L(`已包含本机回环直连（NO_PROXY=${r.value}），无需重复写入。`, 'NO_PROXY already configured.'))
} catch (e) { setErr(e?.message || L('补全 NO_PROXY 失败', 'Failed to update NO_PROXY')) }
finally { setBusy(false) }}
const doRestore = async () => {setBusy(true); setMsg(''); setErr('')
try {const r = await api('POST', '/codex/unsync', {})
setSt(r)
setMsg(r.applied
? L(`已移除本插件 Codex 条目并恢复原配置${r.activeProvider ? `（${r.activeProvider}）` : ''}。重启 Codex 后生效。`, 'Restored previous Codex config.')
: L('Codex 配置中暂无本插件条目。', 'Nothing to remove.'))} catch (e) { setErr(e?.message || L('恢复 Codex 配置失败', 'Codex restore failed')) }
finally { setBusy(false) }}
const copyKey = async () => {try {const r = await api('POST', '/engine/gateway-key', {})
if (!r?.key) throw new Error('empty_key')
await copyText(r.key, L('已复制网关 Key（' + (r.masked || '') + '）。', 'Copied gateway key.'))} catch (e) { setErr(String(e?.message || e)) }}
const saveSlotMap = async (nextMapOverride) => {setBusy(true); setMsg(''); setErr('')
try {const payloadMap = nextMapOverride || slotMap
const r = await api('POST', '/codex/model-map', { map: payloadMap })
setSlotMap(r?.codexModelMap || {})
setSt((prev) => (prev ? { ...prev, codexModelMap: r?.codexModelMap || {}, codexSlots: r?.codexSlots || prev.codexSlots } : prev))
const cnt = Object.keys(r?.codexModelMap || {}).length
setMsg(L(`已保存 Codex 槽位映射（共 ${cnt} 项），实时生效，无需重启 Codex 或 DSH。`, `Saved ${cnt} Codex slot mappings.`))
} catch (e) { setErr(e?.message || L('保存槽位映射失败', 'Failed to save slot map')) }
finally { setBusy(false) }}
const saveReasoningMap = async (nextMapOverride) => {setBusy(true); setMsg(''); setErr('')
try {const payloadMap = nextMapOverride || reasoningMap
const r = await api('POST', '/codex/reasoning-map', { map: payloadMap })
setReasoningMap(r?.codexReasoningMap || {})
setSt((prev) => (prev ? { ...prev, codexReasoningMap: r?.codexReasoningMap || {} } : prev))
const cnt = Object.keys(r?.codexReasoningMap || {}).length
setMsg(cnt
? L(`已保存思考强度映射（自定义 ${cnt} 档），实时生效，无需重启 Codex 或 DSH。`, `Saved ${cnt} reasoning effort overrides.`)
: L('已恢复默认思考强度映射，实时生效。', 'Reset reasoning effort mapping to defaults.'))} catch (e) { setErr(e?.message || L('保存思考强度映射失败', 'Failed to save reasoning map')) }
finally { setBusy(false) }}
const addCustomSlot = () => {const s = String(customSlot || '').trim()
if (!s || s.includes('/')) { setErr(L('请输入不带 / 的 Codex 槽位名（如 gpt-5.6-sol）。', 'Enter a slot slug without /.')); return }
setErr('')
setSt((prev) => {if (!prev) return prev
const cur = Array.isArray(prev.codexSlots) ? prev.codexSlots : []
if (cur.some((x) => x.slug === s)) return prev
return { ...prev, codexSlots: [...cur, { slug: s, displayName: s, custom: true }] }})
setCustomSlot('')}
if (!st) return null
const lp = st.loopbackProxy
const slots = Array.isArray(st.codexSlots) ? st.codexSlots : []
const mappedCount = Object.values(slotMap || {}).filter((v) => String(v || '').trim()).length
const groupedModels = (() => {const order = []
const byProv = {}
const provMeta = {}
for (const m of (st.models || [])) {const id = String(m?.id || '').trim()
if (!id) continue
const prov = String(m?.provider || (id.includes('/') ? id.split('/')[0] : '')).trim() || 'other'
if (!byProv[prov]) {byProv[prov] = []
order.push(prov)
provMeta[prov] = {label: String(m?.providerLabel || prov).trim() || prov,kind: String(m?.providerKind || '').trim(),ratedCount: 0,billingCounts: {},}}
const shortName = id.startsWith(prov + '/') ? id.slice(prov.length + 1) : id
const creditDisplay = m?.creditDisplay || ''
const creditMultiplier = Number(m?.creditMultiplier) || 0
const billingDisplay = m?.billingDisplay || ''
if (creditDisplay || creditMultiplier > 0) {provMeta[prov].ratedCount++
} else if (billingDisplay) {provMeta[prov].billingCounts[billingDisplay] = (provMeta[prov].billingCounts[billingDisplay] || 0) + 1
}
byProv[prov].push({id,shortName,label: m?.label || shortName,creditDisplay,creditMultiplier,billingDisplay,contextWindow: Number(m?.contextWindow) || 0,})}
for (const prov of order) {const list = byProv[prov]
const pm = provMeta[prov]
if (pm.ratedCount > 0 && pm.ratedCount < list.length) {const rated = []
const unrated = []
for (const item of list) {if (item.creditDisplay || item.creditMultiplier > 0) rated.push(item)
else unrated.push(item)}
byProv[prov] = [...rated, ...unrated]
}
const entries = Object.entries(pm.billingCounts).sort((a, b) => b[1] - a[1])
pm.billingSummary = entries[0]?.[0] || ''
}
return { order, byProv, provMeta }})()
const splitProvModel = (fullId) => {const id = String(fullId || '').trim()
if (!id) return { prov: '', id: '' }
const found = (st.models || []).find((m) => m.id === id)
if (found?.provider) return { prov: found.provider, id }
if (id.includes('/')) return { prov: id.split('/')[0], id }
return { prov: groupedModels.order[0] || '', id }}
const renderProvModelPicker = ({ value, onChange, allowEmpty = false, emptyLabel = '', minModelWidth = 220 }) => {const cur = splitProvModel(value)
const activeProv = allowEmpty && !value ? '' : (cur.prov || groupedModels.order[0] || '')
const provModels = activeProv ? (groupedModels.byProv[activeProv] || []) : []
const provOptions = groupedModels.order.slice()
if (activeProv && !provOptions.includes(activeProv)) provOptions.unshift(activeProv)
return h('span', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },h('select', {className: 'dmp-input',style: { minWidth: 165, maxWidth: 250 },'aria-label': L('选择供应商', 'Provider'),value: activeProv,disabled: busy || !groupedModels.order.length,onChange: (e) => {const nextProv = e.target.value
if (!nextProv) { onChange(''); return }
const first = groupedModels.byProv[nextProv]?.[0]?.id || ''
onChange(first)},},allowEmpty ? h('option', { value: '' }, emptyLabel || L('（跟随默认 / 不映射）', '(Follow default)')) : null,provOptions.map((prov) => {const list = groupedModels.byProv[prov] || []
const total = list.length
const pm = groupedModels.provMeta[prov] || { label: prov, ratedCount: 0, billingSummary: '' }
const provLabel = pm.label || prov
let optText = `${provLabel}（${total}）`
if (pm.ratedCount > 0) {
optText = `${provLabel}（${total} · ${pm.ratedCount === total ? L('含倍率', 'rated') : `${pm.ratedCount}/${total}${L('含倍率', ' rated')}`}）`
} else if (pm.billingSummary) {
optText = `${provLabel}（${total} · ${pm.billingSummary}）`
}
return h('option', { key: prov, value: prov }, optText)})),h('select', {className: 'dmp-input',style: { minWidth: minModelWidth, maxWidth: 340, flex: '1 1 ' + minModelWidth + 'px' },'aria-label': L('选择模型', 'Model'),value: value || '',disabled: busy || !activeProv || (!provModels.length && !value),
onChange: (e) => onChange(e.target.value),},!activeProv ? h('option', { value: '' }, L('— 先选供应商 —', '— Select provider —')) : null,value && !provModels.some((m) => m.id === value) ? h('option', { key: value, value }, value) : null,provModels.map((m) => {
const rate = m.creditDisplay || (m.creditMultiplier > 0 ? m.creditMultiplier + 'x' : '') || m.billingDisplay || ''
const ctx = m.contextWindow > 0 ? fmtCtx(m.contextWindow) : ''
let displayLabel = String(m.label || '').trim()
const baseParts = [m.shortName, rate, ctx].filter(Boolean)
if (displayLabel) {const segs = displayLabel.split(/\s*·\s*/).filter(Boolean)
const coreName = segs.length >= 2 ? segs.slice(1).filter((s) => !/^\d+(?:\.\d+)?x$/i.test(s)).join(' · ') : displayLabel
if (coreName && coreName.toLowerCase() !== String(m.shortName || '').toLowerCase()) {
baseParts[0] = `${coreName} (${m.shortName})`
}}
const text = baseParts.join(' · ')
return h('option', { key: m.id, value: m.id, title: m.label || m.id }, text)})))}
const rLevels = Array.isArray(st.codexReasoningLevels) ? st.codexReasoningLevels : ['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent', 'max', 'minimal']
const rDefaults = st.codexReasoningDefaults && typeof st.codexReasoningDefaults === 'object' ? st.codexReasoningDefaults : { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', ultra: 'high', persistent: 'high', max: 'high', minimal: 'low' }
const rLabels = { low: L('low（低）', 'low'), medium: L('medium（中）', 'medium'), high: L('high（高）', 'high'), xhigh: L('xhigh（极高）', 'xhigh'), ultra: L('ultra（超高）', 'ultra'), persistent: L('persistent（持续）', 'persistent'), max: L('max（最大）', 'max'), minimal: L('minimal（极简）', 'minimal') }
const customReasoningCount = Object.keys(reasoningMap || {}).length
return h('div', { style: standalone ? undefined : { marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border, #e5e7eb)' } },h('div', { className: 'dmp-inline', style: { marginBottom: 6, flexWrap: 'wrap', gap: 8 } },
h('strong', { style: { fontWeight: 600 } }, L('导入到 Codex（单 API 聚合全部供应商）', 'Import all providers into Codex (single API)')),h('span', { className: 'dmp-badge ' + (st.isActive ? 'ok' : (st.imported ? 'warn' : '')) },
st.isActive ? L('已接入并设为默认', 'Active in Codex') : (st.imported ? L('已写入（未设默认）', 'Added') : L('未导入', 'Not imported')))),h('div', { className: 'dmp-note', style: { marginBottom: 8 } },
L(`统一接口：${st.baseURL}（wire_api = "responses"，内置网关自动把 /v1/responses 转为各家 /chat/completions，含流式 SSE 与工具调用）· 已聚合 ${st.providersCount || 0} 家服务商 / ${st.modelsCount || 0} 个模型`,
`Unified endpoint: ${st.baseURL} (wire_api = "responses")`)),
lp?.systemProxyEnabled && !lp.noProxyOk ? h('div', { className: 'dmp-alert warn', style: { marginBottom: 8 } },
L(`检测到 Windows 系统代理（${lp.systemProxyServer || '已开启'}），且用户环境变量 NO_PROXY 缺少 ${(lp.noProxyMissing || []).join('、')}；Codex 可能将 127.0.0.1 请求发给代理并报 502。可勾选下方选项或点「一键修复回环直连」。`,
'Windows system proxy detected without loopback NO_PROXY.')) : null,lp?.noProxyOk ? h('div', { className: 'dmp-note', style: { marginTop: -4, marginBottom: 8 } },
L(`本机回环直连：已配置（NO_PROXY=${lp.noProxy}）`, `Loopback direct: NO_PROXY=${lp.noProxy}`)) : null,
st.codexAliasToDefault && st.codexDefaultModel ? h('div', { className: 'dmp-note', style: { marginTop: -4, marginBottom: 8 } },
L(`Codex 无前缀模型重定向：已开启（如 gpt-6.3-astra → ${st.codexDefaultModel}；带前缀如 workbuddy/... 仍按原路由转发）`, `Unprefixed Codex requests redirected to ${st.codexDefaultModel}.`)) : null,
st.previousProvider && st.isActive ? h('div', { className: 'dmp-note', style: { marginTop: -4, marginBottom: 8 } },
L(`原 Codex 服务商「${st.previousProvider}」已保留，点击「恢复原 Codex 配置」可随时切回。`, `Previous provider "${st.previousProvider}" preserved.`)) : null,
h('div', { className: 'dmp-inline', style: { marginBottom: 8, flexWrap: 'wrap', gap: 8 } },h('span', { className: 'dmp-sub' }, L('默认模型：', 'Default model:')),renderProvModelPicker({ value: model, onChange: setModel, allowEmpty: false, minModelWidth: 220 }),
h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },h('input', { type: 'checkbox', checked: switchActive, onChange: (e) => setSwitchActive(e.target.checked) }),h('span', { className: 'dmp-sub' }, L('同时设为 Codex 当前默认服务商', 'Set as active Codex provider'))),
h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },h('input', { type: 'checkbox', checked: aliasToDefault, onChange: (e) => setAliasToDefault(e.target.checked) }),
h('span', { className: 'dmp-sub' }, L('将未带 / 前缀的 Codex 模型（如 gpt-6.3-astra）重定向到上述默认模型', 'Redirect unprefixed Codex models to default'))),lp && !lp.noProxyOk && lp.platform === 'win32' ? h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },
h('input', { type: 'checkbox', checked: fixNoProxy, onChange: (e) => setFixNoProxy(e.target.checked) }),h('span', { className: 'dmp-sub' }, L('补全本机回环直连 NO_PROXY', 'Ensure loopback NO_PROXY'))) : null),h('div', { className: 'dmp-note', style: { marginTop: -4, marginBottom: 8 } },
L('倍率说明：积分渠道（CodeArts / 网易有道龙虾 / WorkBuddy 等）展示官方积分倍率（已标倍率优先排前）；API Key 服务商（如阿里云百炼）按 Token 计费无积分倍率；WorkBuddy 国内站部分模型上游未下发倍率字段。','Rate note: credit channels show official credit multipliers (rated first); API key providers are token-billed; some WorkBuddy CN models omit upstream multipliers.')),
h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 6, marginBottom: 8 } },h('button', { className: 'dmp-btn primary', disabled: busy || !(st.models || []).length, onClick: () => void doImport() }, L('一键导入到 Codex', 'Import to Codex')),
lp && !lp.noProxyOk && lp.platform === 'win32' ? h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void doFixNoProxy() }, L('一键修复回环直连', 'Fix loopback NO_PROXY')) : null,
st.imported ? h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void doRestore() }, L('恢复原 Codex 配置', 'Restore Codex')) : null,
h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void copyText(st.baseURL, L('已复制统一 API 地址：' + st.baseURL, 'Copied base URL.')) }, L('复制 API 地址', 'Copy Base URL')),h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void copyKey() }, L('复制网关 Key', 'Copy Key')),
h('button', { className: 'dmp-btn', disabled: busy, onClick: () => void copyText(st.snippet || '', L('已复制 Codex TOML 配置片段。', 'Copied TOML snippet.')) }, L('复制 TOML 配置', 'Copy TOML'))),h('div', { style: { marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--border, #e5e7eb)' } },
h('div', { className: 'dmp-inline', style: { marginBottom: 6, flexWrap: 'wrap', gap: 8 } },h('strong', { style: { fontWeight: 600, fontSize: 13 } }, L('Codex 槽位映射', 'Codex slot mapping')),
h('span', { className: 'dmp-badge ' + (mappedCount ? 'ok' : '') }, L(`已映射 ${mappedCount} 个槽位`, `${mappedCount} mapped`)),
h('span', { className: 'dmp-sub' }, L('把 Codex 右下角下拉框里的槽位直接映射到插件内不同模型（保存后实时生效，优先于上方默认重定向）；思考强度滑块自动映射为 reasoning_effort（minimal/low→low、medium→medium、high/xhigh/ultra/persistent/max→high，上游不支持时自动降级重试）', 'Map Codex dropdown slots to plugin models and forward reasoning effort'))),
slots.length ? h('div', { style: { display: 'grid', gap: 6, marginBottom: 8 } },slots.map((slot) => h('div', { key: slot.slug, className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 8 } },h('span', { style: { minWidth: 185, fontSize: 12.5 } },h('strong', { style: { fontWeight: 500 } }, slot.displayName || slot.slug),
slot.displayName && slot.displayName !== slot.slug ? h('span', { className: 'dmp-sub', style: { marginLeft: 6 } }, slot.slug) : null),h('span', { className: 'dmp-sub' }, '→'),renderProvModelPicker({value: slotMap[slot.slug] || '',allowEmpty: true,emptyLabel: L('（跟随默认 / 不映射）', '(Follow default)'),minModelWidth: 200,
onChange: (val) => {setSlotMap((prev) => {const next = { ...(prev || {}) }
if (val) next[slot.slug] = val
else delete next[slot.slug]
return next
})},}),slotMap[slot.slug] ? h('button', {type: 'button',className: 'dmp-btn sm',disabled: busy,onClick: () => setSlotMap((prev) => { const n = { ...(prev || {}) }; delete n[slot.slug]; return n }),}, L('清空', 'Clear')) : null)))
: h('div', { className: 'dmp-note', style: { marginBottom: 8 } }, L('未检测到 Codex 模型缓存（models_cache.json），可手动添加槽位名。', 'No Codex slots found; add one manually.')),h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 6, marginBottom: 8 } },h('input', {className: 'dmp-input',style: { width: 190 },
placeholder: L('自定义槽位名，如 gpt-5.6-sol', 'Custom slot slug'),value: customSlot,onChange: (e) => setCustomSlot(e.target.value),onKeyDown: (e) => { if (e.key === 'Enter') addCustomSlot() },}),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: addCustomSlot }, L('添加槽位', 'Add slot')),
h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: () => void saveSlotMap() }, L('保存槽位映射', 'Save slot map')),mappedCount ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void saveSlotMap({}) }, L('全部清空', 'Clear all')) : null)),
h('div', { style: { marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--border, #e5e7eb)' } },h('div', { className: 'dmp-inline', style: { marginBottom: 6, flexWrap: 'wrap', gap: 8 } },h('strong', { style: { fontWeight: 600, fontSize: 13 } }, L('思考强度映射', 'Reasoning effort mapping')),
h('span', { className: 'dmp-badge ' + (customReasoningCount ? 'ok' : '') }, customReasoningCount ? L(`自定义 ${customReasoningCount} 档`, `${customReasoningCount} custom`) : L('默认规则', 'Defaults')),
h('span', { className: 'dmp-sub' }, L('可手动指定 Codex 各档思考强度透传给上游的值；兼容上游不支持该参数时仍会自动降级重试', 'Override how Codex reasoning.effort levels map upstream'))),h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 6, marginBottom: 8 } },rLevels.map((lv) => {
const defVal = rDefaults[lv] || 'medium'
return h('div', { key: lv, className: 'dmp-inline', style: { gap: 6, justifyContent: 'space-between' } },h('span', { style: { fontSize: 12.5, minWidth: 100 } }, rLabels[lv] || lv),h('select', {className: 'dmp-input',style: { minWidth: 120, flex: '1 1 120px' },'aria-label': L('思考强度映射 ' + lv, 'Reasoning effort ' + lv),
value: reasoningMap[lv] || '',disabled: busy,onChange: (e) => {const val = e.target.value
setReasoningMap((prev) => {const next = { ...(prev || {}) }
if (val) next[lv] = val
else delete next[lv]
return next
})},},
h('option', { value: '' }, L(`默认（→ ${defVal}）`, `Default (→ ${defVal})`)),
h('option', { value: 'minimal' }, 'minimal'),h('option', { value: 'low' }, 'low'),h('option', { value: 'medium' }, 'medium'),h('option', { value: 'high' }, 'high'),h('option', { value: 'xhigh' }, 'xhigh'),h('option', { value: 'off' }, L('不传参数（off）', 'Omit (off)'))))})),
h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 6, marginBottom: 8 } },h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: () => void saveReasoningMap() }, L('保存思考强度映射', 'Save reasoning map')),
customReasoningCount ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void saveReasoningMap({}) }, L('恢复默认映射', 'Reset defaults')) : null)),err ? h('div', { className: 'dmp-alert err' }, err) : null,msg ? h('div', { className: 'dmp-alert ok' }, msg) : null)}
function EcosystemSyncCard () {const [st, setSt] = useState(null)
const [model, setModel] = useState('smart/coding')
const [showSnippets, setShowSnippets] = useState(false)
const [busy, setBusy] = useState('')
const [msg, setMsg] = useState('')
const [err, setErr] = useState('')
const load = useCallback(async () => {try {const r = await api('GET', '/ecosystem/status')
setSt(r)} catch (e) { setErr(e.message) }}, [])
useEffect(() => { void load() }, [load])
const runTool = async (tool, action) => {setBusy(tool + ':' + action); setMsg(''); setErr('')
try {if (action === 'sync') {await api('POST', '/ecosystem/sync', { tool, model: model.trim() || 'smart/coding' })
setMsg(L(`已将 ${tool} 接入本机网关（原配置已自动 0600 备份）。`, `Synced ${tool} to local gateway.`))
} else {await api('POST', '/ecosystem/unsync', { tool })
setMsg(L(`已恢复 ${tool} 原有配置。`, `Restored ${tool} configuration.`))
}
await load()} catch (e) { setErr(e.message) }
finally { setBusy('') }}
const copyText = (txt) => {try {navigator?.clipboard?.writeText?.(String(txt || ''))
setMsg(L('配置片段已复制到剪贴板。', 'Snippet copied.'))} catch { setMsg(L('请手动选中复制下方片段。', 'Select and copy below.')) }}
const tools = Array.isArray(st?.tools) ? st.tools : []
const snips = st?.snippets || null
return h('section', { className: 'dmp-section', style: { marginTop: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('全生态 AI 工具一键共享网关（Claude Code / Continue / Aider / Cline）', 'Share gateway with Claude Code / Continue / Aider / Cline')),h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void load() }, L('刷新', 'Refresh'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
h('span', { className: 'dmp-sub' }, L('默认写入模型：', 'Default model:')),h('input', { className: 'dmp-input', style: { maxWidth: 220 }, value: model, onChange: (e) => setModel(e.target.value), placeholder: 'smart/coding' }),h('span', { className: 'dmp-row-meta' }, st?.gatewayUrl || '')),
tools.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },h('thead', null, h('tr', null,h('th', null, L('工具', 'Tool')),h('th', null, L('状态', 'Status')),h('th', null, L('配置文件', 'Config path')),h('th', null, L('操作', 'Action')))),h('tbody', null, tools.map((t) => h('tr', { key: t.id },
h('td', { style: { fontWeight: 500 } }, t.label),h('td', null, h(Tag, { text: t.synced ? L('已接入', 'Synced') : L('未接入', 'Not synced'), tone: t.synced ? 'ok' : '' })),h('td', { className: 'dmp-sub' }, t.path),h('td', null, h('div', { className: 'dmp-inline', style: { gap: 6 } },
h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: !!busy, onClick: () => void runTool(t.id, 'sync') }, L('一键接入', 'Sync')),
(t.synced || t.hasBackup) ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: !!busy, onClick: () => void runTool(t.id, 'unsync') }, L('恢复原配置', 'Restore')) : null))))))) : null,h('div', { className: 'dmp-inline', style: { gap: 8 } },
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setShowSnippets((v) => !v) },showSnippets ? L('收起 Cline / Cursor / 终端片段', 'Hide snippets') : L('查看 Cline / Roo / Cursor / 终端环境变量片段', 'Show Cline / Cursor / shell snippets'))),showSnippets && snips ? h('div', { style: { display: 'grid', gap: 8 } },
h('div', null,h('div', { className: 'dmp-inline', style: { marginBottom: 4 } },h('span', { className: 'dmp-sub' }, 'Cline / Roo Code (JSON)'),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => copyText(snips.clineRoo) }, L('复制', 'Copy'))),h('div', { className: 'dmp-pre' }, snips.clineRoo)),
h('div', null,h('div', { className: 'dmp-inline', style: { marginBottom: 4 } },h('span', { className: 'dmp-sub' }, 'PowerShell'),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => copyText(snips.powershell) }, L('复制', 'Copy'))),h('div', { className: 'dmp-pre' }, snips.powershell)),h('div', null,
h('div', { className: 'dmp-inline', style: { marginBottom: 4 } },h('span', { className: 'dmp-sub' }, 'Bash / Zsh'),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => copyText(snips.bash) }, L('复制', 'Copy'))),h('div', { className: 'dmp-pre' }, snips.bash))) : null,
msg ? h('div', { className: 'dmp-alert ok', style: { margin: 0 } }, msg) : null,err ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, err) : null))}
function CodexTab () {return h('div', null,h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' }, h('span', null, L('导入到 Codex（单 API 聚合全部供应商）', 'Import to Codex (single API)'))),h('div', { className: 'dmp-section-body' }, h(CodexImportCard, { standalone: true }))),h(EcosystemSyncCard))}
function notifyOrchestratorChanged (enabled) {try {window.dispatchEvent(new CustomEvent('dmp:orchestrator-changed', { detail: { enabled: !!enabled } }))} catch {   }}
function notifyVisionChanged (enabled) {try {window.dispatchEvent(new CustomEvent('dmp:vision-changed', { detail: { enabled: !!enabled } }))} catch {   }}
function notifyWebChanged (enabled) {try {window.dispatchEvent(new CustomEvent('dmp:web-changed', { detail: { enabled: !!enabled } }))} catch {   }}
function notifyTokenSaverChanged (enabled) {try {window.dispatchEvent(new CustomEvent('dmp:token-saver-changed', { detail: { enabled: !!enabled } }))} catch {   }}
function fmtClock (ts) {if (!ts) return ''
try {const d = ts instanceof Date ? ts : new Date(ts)
const p = (n) => String(n).padStart(2, '0')
return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
} catch { return '' }}
function renderSaveTag ({ dirty, busy, savedAt }) {if (busy) return h('span', { className: 'dmp-tag accent' }, L('保存中…', 'Saving…'))
if (dirty) return h('span', { className: 'dmp-tag warn' }, L('● 未保存', '● Unsaved'))
const t = savedAt ? ' ' + fmtClock(savedAt) : ''
return h('span', { className: 'dmp-tag ok' }, L(`✓ 已保存${t}`, `✓ Saved${t}`))
}
function clonePreset (v) {return v == null ? null : JSON.parse(JSON.stringify(v))}
function parseOrchRate (m) {if (!m || typeof m !== 'object') return 0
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
function rateTagTone (m) {if (isFreeOrchModel(m)) return 'ok'
const r = parseOrchRate(m)
if (!r) return ''
if (r <= 0.2) return 'ok'
if (r <= 0.5) return 'accent'
return 'warn'
}
function formatOrchRateText (m) {if (!m) return ''
if (m.creditDisplay) return m.creditDisplay
const r = parseOrchRate(m)
if (r > 0) return r + 'x'
return m.billingDisplay || ''
}
function formatOrchRecEndpoint (m, fallbackId) {const rawName = String(m?.name || fallbackId || '').trim()
const rate = formatOrchRateText(m)
if (!rate) return rawName
const normName = rawName.toLowerCase()
const normRate = String(rate).trim().toLowerCase()
if (normName.includes(normRate)) return rawName
const numOnly = normRate.match(/(\d+(?:\.\d+)?x)/)
if (numOnly && normName.includes(numOnly[1])) return rawName
return `${rawName} (${rate})`
}
function pickEffortForModel (m, preferredList) {const efforts = Array.isArray(m?.efforts) ? m.efforts : []
if (!efforts.length) return (preferredList && preferredList[0]) || ''
const ids = new Set(efforts.map((e) => String(e?.id || '')))
for (const want of (preferredList || [])) {if (ids.has(want)) return want
}
return ''
}
function effortDisplayLabel (id) {switch (String(id || '')) {case '': return L('默认', 'Default')
case 'off': return L('关闭', 'Off')
case 'minimal': return L('极低', 'Min')
case 'low': return L('低', 'Low')
case 'medium': return L('中', 'Med')
case 'high': return L('高', 'High')
case 'xhigh': return L('超高', 'XHigh')
case 'max': return L('最大', 'Max')
default: return String(id)}}
function isTextOnlyOrchEndpoint (ep) {const prov = String(ep?.provider || '').toLowerCase()
const model = String(ep?.model || '').toLowerCase()
if (prov === 'dsh-model-trae-cdp' || model.startsWith('trae-cdp/')) return 'trae-cdp'
if (prov === 'dsh-model-doubao-cdp' || model.startsWith('doubao-cdp/')) return 'doubao-cdp'
if (model.includes('/account-agent') || model.includes('/account/')) return 'account-agent'
return ''
}
function computeOrchestratorRecommendations (models) {const list = Array.isArray(models)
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
const buildPair = (key, title, p, e) => {if (!p || !e || keyOf(p) === keyOf(e)) return null
const pRate = parseOrchRate(p)
const eRate = parseOrchRate(e)
const savingsPct = pRate > 0 && eRate >= 0 && eRate < pRate && (eRate > 0 || isFreeOrchModel(e))
? Math.round(((pRate - eRate) / pRate) * 100)
: 0
return {key,title,planner: { provider: p.provider, model: p.id || p.model, effort: pickEffortForModel(p, ['high', 'xhigh', 'medium']) },executor: { provider: e.provider, model: e.id || e.model, effort: pickEffortForModel(e, ['medium', 'low']) },plannerMeta: p,executorMeta: e,pRate,eRate,savingsPct,}}
const MAX_POOL = 8
const addToPool = (pool, seenSet, key, title, p, e) => {if (pool.length >= MAX_POOL || !p || !e || keyOf(p) === keyOf(e)) return false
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
const finalizeBucket = (key, title, pool) => {if (!pool.length) return
const first = pool[0]
primarySeen.add(`${first.planner.provider}|${first.planner.model}=>${first.executor.provider}|${first.executor.model}`)
out.push({ ...first, key, title, candidates: pool })}
const balTitle = L('性价比推荐', 'Best value')
const balPool = []
const balSeen = new Set()
const balPlanners = byPlanner.slice(0, 6)
const balExecutors = byExecutor.slice(0, 8)
const topP = byPlanner[0]
if (topP) {const topPRate = parseOrchRate(topP)
const firstBalE = byExecutor.find((e) => keyOf(e) !== keyOf(topP) && (isFreeOrchModel(e) || !topPRate || (parseOrchRate(e) > 0 && parseOrchRate(e) < topPRate))) || byExecutor.find((e) => keyOf(e) !== keyOf(topP))
addToPool(balPool, balSeen, 'balanced', balTitle, topP, firstBalE)
for (let round = 0; round < balExecutors.length && balPool.length < MAX_POOL; round++) {for (let i = 0; i < balPlanners.length && balPool.length < MAX_POOL; i++) {const p = balPlanners[i]
const pRate = parseOrchRate(p)
const e = balExecutors[(round + i) % balExecutors.length]
if (!e || keyOf(e) === keyOf(p)) continue
if (pRate > 0 && !isFreeOrchModel(e) && parseOrchRate(e) >= pRate) continue
addToPool(balPool, balSeen, 'balanced', balTitle, p, e)}}
finalizeBucket('balanced', balTitle, balPool)}
const econTitle = L('极致省积分', 'Lowest cost')
const econPool = []
const econSeen = new Set()
if (topP) {const econCandidates = list
.filter((m) => (isFreeOrchModel(m) || parseOrchRate(m) > 0) && (!m.contextWindow || m.contextWindow >= 32000))
.sort((a, b) => {const ra = isFreeOrchModel(a) ? 0 : parseOrchRate(a)
const rb = isFreeOrchModel(b) ? 0 : parseOrchRate(b)
return ra - rb || Number(b.contextWindow || 0) - Number(a.contextWindow || 0)})
const firstEconE = econCandidates.find((e) => keyOf(e) !== keyOf(topP) && !primarySeen.has(`${keyOf(topP)}=>${keyOf(e)}`)) || econCandidates.find((e) => keyOf(e) !== keyOf(topP))
if (firstEconE) addToPool(econPool, econSeen, 'economy', econTitle, topP, firstEconE)
const econTopP = byPlanner.slice(0, 5)
const econTopE = econCandidates.slice(0, 6)
for (let ei = 0; ei < econTopE.length && econPool.length < MAX_POOL; ei++) {for (let pi = 0; pi < econTopP.length && econPool.length < MAX_POOL; pi++) {const p = econTopP[pi]
const e = econTopE[ei]
if (!p || !e || keyOf(p) === keyOf(e)) continue
if (primarySeen.has(`${keyOf(p)}=>${keyOf(e)}`)) continue
addToPool(econPool, econSeen, 'economy', econTitle, p, e)}}
finalizeBucket('economy', econTitle, econPool)}
const sameTitle = L('同供应商协同', 'Same provider')
const byProv = {}
for (const m of list) {if (!byProv[m.provider]) byProv[m.provider] = []
byProv[m.provider].push(m)}
const sameRanked = []
for (const arr of Object.values(byProv)) {if (arr.length < 2) continue
const pList = arr.slice().sort((a, b) => plannerScore(b) - plannerScore(a) || parseOrchRate(b) - parseOrchRate(a))
const p = pList[0]
const pRate = parseOrchRate(p)
const eList = arr.filter((m) => keyOf(m) !== keyOf(p)).sort((a, b) => executorScore(b) - executorScore(a))
for (let j = 0; j < Math.min(2, eList.length); j++) {const e = eList[j]
if (!p || !e) continue
const eRate = parseOrchRate(e)
const spread = (pRate > 0 && (eRate > 0 || isFreeOrchModel(e)) && eRate < pRate) ? (pRate - eRate) / pRate : 0
const combined = plannerScore(p) + executorScore(e) + Math.round(spread * 20)
sameRanked.push({ p, e, combined, isPrimary: j === 0 })}}
sameRanked.sort((a, b) => (b.combined - a.combined) || ((b.isPrimary ? 1 : 0) - (a.isPrimary ? 1 : 0)))
const samePool = []
const sameSeen = new Set()
for (const cand of sameRanked) {if (samePool.length >= MAX_POOL) break
const pairKey = `${keyOf(cand.p)}=>${keyOf(cand.e)}`
if (primarySeen.has(pairKey)) continue
addToPool(samePool, sameSeen, 'same-provider', sameTitle, cand.p, cand.e)}
finalizeBucket('same-provider', sameTitle, samePool)
return out.slice(0, 3)}
function OrchIcon () {return h('svg', {width: 13,height: 13,viewBox: '0 0 16 16',fill: 'none',stroke: 'currentColor',strokeWidth: 1.6,strokeLinecap: 'round',strokeLinejoin: 'round','aria-hidden': 'true',style: { flex: 'none', display: 'block' },},h('circle', { cx: 3.5, cy: 4, r: 2 }),
h('circle', { cx: 12.5, cy: 4, r: 2 }),h('circle', { cx: 8, cy: 12.5, r: 2 }),h('path', { d: 'M5.5 4h5M4.7 5.7l2.2 5M11.3 5.7l-2.2 5' }))}
function OrchestratorTab () {const [cfg, setCfg] = useState(null)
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
const applyLoaded = useCallback((cfgRes, preferredId) => {const c = cfgRes?.config || cfgRes || null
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
setDirty(false)}, [])
const loadAll = useCallback(async (preferredId, forceRefresh = false) => {setErr('')
try {const [cfgRes, modelRes] = await Promise.all([api('GET', '/orchestrator/config'),api('GET', '/orchestrator/models' + (forceRefresh ? '?refresh=1' : '')).catch(() => ({ providers: [], models: [], source: 'fallback' })),])
applyLoaded(cfgRes, preferredId)
setCatalog({providers: Array.isArray(modelRes?.providers) ? modelRes.providers : [],models: Array.isArray(modelRes?.models) ? modelRes.models : [],source: modelRes?.source || 'fallback',})} catch (e) {setErr(e?.message || L('加载编排配置失败', 'Failed to load orchestrator config'))}}, [applyLoaded])
useEffect(() => { void loadAll() }, [loadAll])
useEffect(() => {if (!openPicker) return undefined
const onDoc = (e) => {const node = pickerRefs.current && pickerRefs.current[openPicker]
if (node && typeof node.contains === 'function' && !node.contains(e.target)) {setOpenPicker('')}}
const onKey = (e) => {if (e.key === 'Escape') setOpenPicker('')}
if (typeof document !== 'undefined' && document.addEventListener) {document.addEventListener('mousedown', onDoc)}
if (typeof window !== 'undefined' && window.addEventListener) {window.addEventListener('keydown', onKey)}
return () => {if (typeof document !== 'undefined' && document.removeEventListener) {document.removeEventListener('mousedown', onDoc)}
if (typeof window !== 'undefined' && window.removeEventListener) {window.removeEventListener('keydown', onKey)}}}, [openPicker])
const modelsByProvider = useMemo(() => {const map = {}
const order = []
const labels = {}
for (const p of (catalog.providers || [])) {if (!p?.id) continue
if (!map[p.id]) { map[p.id] = []; order.push(p.id) }
labels[p.id] = p.name || p.id
}
for (const m of (catalog.models || [])) {const prov = m?.provider || ''
if (!prov) continue
if (!map[prov]) { map[prov] = []; order.push(prov); labels[prov] = m?.providerLabel || prov }
map[prov].push(m)}
return { order, map, labels }}, [catalog])
const recommendations = useMemo(() => computeOrchestratorRecommendations(catalog.models || []),[catalog.models],)
const findModelMeta = (provider, modelId) => {const list = modelsByProvider.map[provider] || []
return list.find((m) => m.id === modelId || m.model === modelId) || null
}
const updateTopSwitch = async (patch) => {setBusy(true); setErr(''); setMsg('')
try {const r = await api('POST', '/orchestrator/config', patch)
applyLoaded(r, selectedPresetId)
if (typeof patch.enabled === 'boolean') {if (window.__dmpSetOrchestratorEnabled) window.__dmpSetOrchestratorEnabled(patch.enabled)
else notifyOrchestratorChanged(patch.enabled)} else {notifyOrchestratorChanged(r?.config?.enabled === true)}
setSavedAt(Date.now())
setMsg(L('已保存设置。', 'Saved.'))} catch (e) {setErr(e?.message || L('保存失败', 'Save failed'))} finally {setBusy(false)}}
const savePreset = async () => {if (!draft) return
setBusy(true); setErr(''); setMsg('')
try {const r = await api('POST', '/orchestrator/preset', { ...draft, setActive: true })
applyLoaded({ config: r.config, runtimeReady, runtimeMounted }, r.preset?.id || draft.id)
notifyOrchestratorChanged(cfg?.enabled === true)
setSavedAt(Date.now())
setMsg(L('已保存当前编排预设。', 'Preset saved.'))} catch (e) {setErr(e?.message || L('保存预设失败', 'Failed to save preset'))} finally {setBusy(false)}}
const createPreset = async () => {const name = newPresetName.trim() || L('新预设', 'New preset')
setBusy(true); setErr(''); setMsg('')
try {const base = draft ? clonePreset(draft) : {}
delete base.id
const r = await api('POST', '/orchestrator/preset', { ...base, name, setActive: true })
setNewPresetName('')
applyLoaded({ config: r.config, runtimeReady, runtimeMounted }, r.preset?.id)
notifyOrchestratorChanged(cfg?.enabled === true)
setSavedAt(Date.now())
setMsg(L('已创建新预设。', 'Preset created.'))} catch (e) {setErr(e?.message || L('创建预设失败', 'Failed to create preset'))} finally {setBusy(false)}}
const removePreset = async () => {if (!draft?.id || (cfg?.presets || []).length <= 1) return
setBusy(true); setErr(''); setMsg('')
try {const r = await api('DELETE', '/orchestrator/preset/' + encodeURIComponent(draft.id))
applyLoaded({ config: r.config, runtimeReady, runtimeMounted }, r.config?.activePresetId)
notifyOrchestratorChanged(cfg?.enabled === true)
setSavedAt(Date.now())
setMsg(L('已删除预设。', 'Preset deleted.'))} catch (e) {setErr(e?.message || L('删除预设失败', 'Failed to delete preset'))} finally {setBusy(false)}}
const switchSelectedPreset = (id) => {setSelectedPresetId(id)
setOpenPicker('')
setDirty(false)
const hit = (cfg?.presets || []).find((p) => p.id === id)
if (hit) setDraft(clonePreset(hit))}
const patchDraft = (updater) => {setDirty(true)
setMsg('')
setDraft((prev) => (typeof updater === 'function' ? updater(prev || {}) : { ...(prev || {}), ...updater }))}
const applyRecommendation = (rec, idx, total) => {if (!rec) return
patchDraft((prev) => ({...prev,planner: { ...(rec.planner || {}) },executor: { ...(rec.executor || {}) },}))
setOpenPicker('')
setErr('')
const suffix = total > 1 ? ` (${(idx || 0) + 1}/${total})` : ''
setMsg(L(`已填入推荐配对「${rec.title}」${suffix}，点击下方「保存配置」生效。`, `Applied "${rec.title}"${suffix}. Click Save config to apply.`))
}
const isOrchRecActive = (rec) => !!(rec &&
draft?.planner?.provider === rec.planner?.provider &&
draft?.planner?.model === rec.planner?.model &&
draft?.executor?.provider === rec.executor?.provider &&
draft?.executor?.model === rec.executor?.model
)
const onClickOrchRec = (bucket) => {const pool = Array.isArray(bucket?.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
const curIdx = (recIndices[bucket.key] || 0) % pool.length
const curRec = pool[curIdx]
if (pool.length > 1 && isOrchRecActive(curRec)) {const nextIdx = (curIdx + 1) % pool.length
setRecIndices((prev) => ({ ...prev, [bucket.key]: nextIdx }))
applyRecommendation(pool[nextIdx], nextIdx, pool.length)} else {applyRecommendation(curRec, curIdx, pool.length)}}
const cycleAllOrchRecs = () => {setRecIndices((prev) => {const next = { ...prev }
for (const bucket of recommendations) {const len = Array.isArray(bucket?.candidates) ? bucket.candidates.length : 1
if (len > 1) next[bucket.key] = ((prev[bucket.key] || 0) + 1) % len
}
return next
})}
const swapEndpoints = () => {if (!draft) return
patchDraft((prev) => ({...prev,planner: clonePreset(prev.executor || { provider: '', model: '', effort: '' }),executor: clonePreset(prev.planner || { provider: '', model: '', effort: '' }),}))
setOpenPicker('')
setMsg(L('已互换规划与执行模型，点击「保存配置」生效。', 'Swapped Planner and Executor. Click Save config to apply.'))}
const renderEndpointPicker = (roleKey, title, subtitle) => {const isExec = roleKey === 'executor'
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
return hay.includes(qNorm)})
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
const pickModel = (m) => {if (!m) return
const targetId = m.id || m.model
const nextEffort = curEffort && Array.isArray(m.efforts) && m.efforts.some((ef) => String(ef.id) === curEffort)
? curEffort
: ''
setEp({ provider: m.provider, model: targetId, effort: nextEffort })
setOpenPicker('')}
return h('div', { className: 'dmp-orch-card ' + (isExec ? 'exec' : 'plan') },h('div', { className: 'dmp-orch-card-head' },h('span', { className: 'dmp-tag ' + (isExec ? 'ok' : 'accent') }, isExec ? L('执行', 'Exec') : L('规划', 'Plan')),h('span', { style: { fontWeight: 600 } }, title),h('span', { className: 'dmp-grow' }),
selRate ? h('span', { className: 'dmp-tag ' + selTone }, selRate) : null,selCtx ? h('span', { className: 'dmp-tag' }, selCtx) : null),h('div', { className: 'dmp-note', style: { margin: 0 } }, subtitle),textOnlyKind ? h('div', { className: 'dmp-alert warn', style: { margin: '2px 0 0', fontSize: 11.5 } },
textOnlyKind === 'trae-cdp'
? (isExec
? L('风险提示：Trae CDP 是纯文本 UI 桥，不支持 DSH 工具调用（读改文件、跑命令等），且受客户端「手动审批」影响易卡住。建议执行端换成支持工具调用的 API / 直连模型。','Warning: Trae CDP is a text-only UI bridge without DSH tool calls. Use a tool-capable API/direct model for Executor.')
: L('风险提示：Trae CDP 仅支持纯文本，不支持 DSH 只读调研工具与 dmp_exit_plan_mode，也不支持并发；复杂任务建议换用支持工具调用的规划模型，并避免 Trae 客户端处于「手动审批」。','Warning: Trae CDP is text-only without DSH read-only tools or dmp_exit_plan_mode. Avoid manual approval mode in Trae.'))
: textOnlyKind === 'doubao-cdp'
? (isExec
? L('风险提示：豆包工作 CDP 默认已开启 Prompt 级工具调用仿真（tools-over-text），可处理只读调研与轻量工具调用，但稳定性与并发不及原生工具 API；重度多文件改代码建议执行端换成支持原生 tool_calls 的 API / 直连模型（如火山方舟等）。','Warning: Doubao Work CDP uses prompt-level tools-over-text emulation; for heavy multi-file coding use a native tool-calling API/direct model.')
: L('风险提示：豆包工作 CDP 通过 Prompt 级工具调用仿真（tools-over-text）支持只读调研与轻量工具调用，复杂规划/多文件代码任务仍建议优先使用原生工具调用模型。','Warning: Doubao Work CDP supports tools-over-text emulation for light tool use; native tool-calling planners are recommended for complex coding.'))
: (isExec
? L('风险提示：该账号对话通道仅支持纯文本，不支持 DSH 工具调用。建议执行端换成支持工具调用的 API / 直连模型。','Warning: This account chat route is text-only without DSH tool calls.')
: L('风险提示：该账号对话通道仅支持纯文本，不支持 DSH 只读工具与 dmp_exit_plan_mode。','Warning: This account chat route is text-only without DSH read-only tools.'))) : null,h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('供应商', 'Provider')),h('select', {className: 'dmp-select',
value: ep.provider || '',disabled: busy,onChange: (e) => {const nextProv = e.target.value
const first = (modelsByProvider.map[nextProv] || [])[0]
setEp({ provider: nextProv, model: first ? (first.id || first.model) : '', effort: '' })
setSearchAllProv((prev) => ({ ...prev, [roleKey]: !nextProv }))
setSearchQuery((prev) => ({ ...prev, [roleKey]: '' }))},},h('option', { value: '' }, L('— 选择供应商 —', '— Select provider —')),provOptions.map((pid) => {const cnt = (modelsByProvider.map[pid] || []).length
return h('option', { key: pid, value: pid }, `${modelsByProvider.labels[pid] || pid}（${cnt}）`)
}))),h('div', {ref: (el) => { if (pickerRefs.current) pickerRefs.current[roleKey] = el },style: { display: 'grid', gap: 4, fontSize: 12 },},h('span', { className: 'dmp-sub' }, L('模型（支持搜索）', 'Model (searchable)')),h('div', { className: 'dmp-combo' },h('button', {type: 'button',className: 'dmp-combo-btn',
disabled: busy || (!allModels.length && !ep.provider),'aria-expanded': isOpen ? 'true' : 'false',onClick: () => setOpenPicker((cur) => (cur === roleKey ? '' : roleKey)),},h('span', { className: 'dmp-combo-label' },
selectedMeta ? (selectedMeta.name || selectedMeta.id) : (ep.model || L('— 选择或搜索模型 —', '— Select or search model —'))),selRate ? h('span', { className: 'dmp-tag ' + selTone }, selRate) : null,h('span', { className: 'dmp-sub', style: { flex: 'none' } }, isOpen ? '▴' : '▾')),
isOpen ? h('div', { className: 'dmp-combo-menu' },h('div', { className: 'dmp-combo-search' },h('input', {type: 'text',className: 'dmp-input',autoFocus: true,placeholder: L('搜索模型名 / ID / 供应商 / 倍率…', 'Search name / ID / provider / rate…'),value: query,
onChange: (e) => setSearchQuery((prev) => ({ ...prev, [roleKey]: e.target.value })),onKeyDown: (e) => {if (e.key === 'Escape') setOpenPicker('')
else if (e.key === 'Enter' && filtered.length) {e.preventDefault()
pickModel(filtered[0])}},}),query ? h('button', {type: 'button',className: 'dmp-btn sm',title: L('清空搜索', 'Clear search'),onClick: () => setSearchQuery((prev) => ({ ...prev, [roleKey]: '' })),}, '×') : null),
h('div', { className: 'dmp-inline', style: { justifyContent: 'space-between', padding: '4px 9px', borderBottom: '1px solid var(--dmp-line)', fontSize: 11 } },h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },h('input', {type: 'checkbox',checked: crossProv,
onChange: (e) => setSearchAllProv((prev) => ({ ...prev, [roleKey]: e.target.checked })),}),h('span', null, L('搜索全部供应商', 'All providers'))),
h('span', { className: 'dmp-sub' }, L(`匹配 ${filtered.length} / ${baseList.length}`, `${filtered.length} / ${baseList.length}`))),
h('div', { className: 'dmp-combo-list' },filtered.length
? filtered.slice(0, 120).map((m) => {const mid = m.id || m.model
const activeItem = m.provider === ep.provider && mid === ep.model
const rate = formatOrchRateText(m)
const tone = rateTagTone(m)
const ctx = m.contextWindow > 0 ? fmtCtx(m.contextWindow) : ''
return h('button', {key: m.provider + '|' + mid,type: 'button',className: 'dmp-combo-item' + (activeItem ? ' on' : ''),onClick: () => pickModel(m),},h('span', { className: 'dmp-combo-item-main' },h('span', { className: 'dmp-combo-item-name' }, m.name || mid),
h('span', { className: 'dmp-combo-item-id' }, crossProv ? `${m.providerLabel || m.provider} · ${mid}` : mid)),
rate ? h('span', { className: 'dmp-tag ' + tone }, rate) : null,ctx ? h('span', { className: 'dmp-tag' }, ctx) : null)})
: h('div', { className: 'dmp-empty', style: { padding: 12 } }, L('没有匹配的模型', 'No matching models')))) : null)),h('div', { style: { display: 'grid', gap: 5, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('思考强度', 'Reasoning effort')),h('div', { className: 'dmp-seg-group' },h('button', {type: 'button',
className: 'dmp-seg-btn' + (curEffort === '' ? (' on' + (isExec ? ' exec' : '')) : ''),disabled: busy || !ep.model,onClick: () => setEp({ effort: '' }),}, L('默认', 'Default')),rawEfforts.map((ef) => {const eid = String(ef.id || '')
const selected = curEffort === eid
return h('button', {key: eid,type: 'button',className: 'dmp-seg-btn' + (selected ? (' on' + (isExec ? ' exec' : '')) : ''),disabled: busy || !ep.model,title: ef.name || eid,onClick: () => setEp({ effort: eid }),}, effortDisplayLabel(eid))}),effortUnsupported ? h('button', {type: 'button',
className: 'dmp-seg-btn on' + (isExec ? ' exec' : ''),disabled: busy,title: L('当前模型可能不支持该档位，运行时会自动回退', 'May be unsupported by this model'),onClick: () => setEp({ effort: '' }),
}, `${effortDisplayLabel(curEffort)}*`) : null)))
}
if (!cfg || !draft) {return h('div', { className: 'dmp-empty' }, err ? h('div', { className: 'dmp-alert err' }, err) : L('加载双模型编排配置中…', 'Loading orchestrator config…'))}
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
return h('div', null,h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },h('span', null, L('双模型编排（Orchestrator）', 'Dual-Model Orchestrator')),runtimeBadge,renderSaveTag({ dirty, busy, savedAt }),
pRate || eRate ? h('span', { className: 'dmp-tag accent' }, L(`规划 ${pRate || '默认'} → 执行 ${eRate || '默认'}`, `Plan ${pRate || 'def'} → Exec ${eRate || 'def'}`)) : null,
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void loadAll(selectedPresetId, true) }, L('刷新模型', 'Refresh models'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap' } },h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: cfg.enabled === true, onClick: () => void updateTopSwitch({ enabled: !cfg.enabled }) }),
h('span', null, L('启用双模型编排（显示页签与对话框开关）', 'Enable orchestrator'))),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: cfg.defaultSessionActive === true, onClick: () => void updateTopSwitch({ defaultSessionActive: !cfg.defaultSessionActive }) }),
h('span', null, L('新会话默认开启', 'Enable by default for new chats')))),h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap', alignItems: 'center' } },h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
h(Switch, { on: cfg.showChip !== false, onClick: () => void updateTopSwitch({ showChip: cfg.showChip === false }) }),h('span', null, L('对话框底下显示「编排」', 'Show composer toggle'))),h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
h('span', { className: 'dmp-sub' }, L('对话框开关位置：', 'Composer toggle position:')),h('div', { className: 'dmp-seg-group' },h('button', {type: 'button',className: 'dmp-seg-btn' + (chipPos === 'right' ? ' on' : ''),disabled: busy,onClick: () => { if (chipPos !== 'right') void updateTopSwitch({ chipPosition: 'right' }) },
}, L('输入框右侧', 'Right side')),h('button', {type: 'button',className: 'dmp-seg-btn' + (chipPos === 'left' ? ' on' : ''),disabled: busy,onClick: () => { if (chipPos !== 'left') void updateTopSwitch({ chipPosition: 'left' }) },}, L('输入框左侧', 'Left side'))))),h('div', { className: 'dmp-note', style: { margin: 0 } },
L('自适应两阶段协作：纯问答直接回复；小改动快速交接；复杂任务由强推理规划模型只读调研并产出方案，再交由低倍率执行模型写代码与验证，遇到连续失败或方案偏差时自动交回规划模型复核。','Adaptive two-phase loop: pure Q&A answered directly, small follow-ups hand off concisely, complex tasks are planned read-only and executed by the faster/lower-rate model.')),
h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },h('span', { className: 'dmp-sub' }, L('当前预设：', 'Preset:')),h('select', {className: 'dmp-select',style: { width: 'auto', minWidth: 180 },value: selectedPresetId,disabled: busy,onChange: (e) => switchSelectedPreset(e.target.value),
}, (cfg.presets || []).map((p) => h('option', { key: p.id, value: p.id }, p.name))),h('input', {className: 'dmp-input',style: { width: 150 },placeholder: L('重命名当前预设', 'Rename preset'),value: draft.name || '',onChange: (e) => patchDraft({ name: e.target.value }),}),h('input', {className: 'dmp-input',
style: { width: 140 },placeholder: L('新预设名称…', 'New preset name…'),value: newPresetName,onChange: (e) => setNewPresetName(e.target.value),}),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void createPreset() }, L('新建预设', 'New preset')),
h('button', { type: 'button', className: 'dmp-btn sm danger', disabled: busy || (cfg.presets || []).length <= 1, onClick: () => void removePreset() }, L('删除预设', 'Delete preset'))))),h('section', { className: 'dmp-section dmp-overflow-visible' },h('div', { className: 'dmp-section-title' },
h('span', null, L('模型分配', 'Model assignment')),h('span', { className: 'dmp-row-meta' }, catalog.source === 'live' ? L('来自宿主实时模型列表', 'Live host catalog') : L('来自插件已同步目录', 'Synced plugin catalog')),
estSavings > 0 ? h('span', { className: 'dmp-tag ok' }, L(`预计执行省 ~${estSavings}%`, `Est. ~${estSavings}% lower exec rate`)) : null,
renderSaveTag({ dirty, busy, savedAt }),h('span', { className: 'dmp-grow' }),dirty ? h('button', { type: 'button', className: 'dmp-btn sm primary', disabled: busy, onClick: () => void savePreset() }, L('保存配置', 'Save config')) : null,h('button', {type: 'button',className: 'dmp-btn sm',
disabled: busy || (!draft.planner?.model && !draft.executor?.model),onClick: swapEndpoints,}, L('⇄ 互换规划/执行', '⇄ Swap'))),h('div', { className: 'dmp-section-body' },recommendations.length ? h('div', { style: { marginBottom: 10 } },h('div', { className: 'dmp-orch-rec-head' },
h('div', { className: 'dmp-sub' }, L('一键推荐配对（连点同一卡片或点「换一批」切换候选，点保存生效）', 'Quick recommended pairs (click again or Shuffle to cycle)')),recommendations.some((b) => (b.candidates?.length || 1) > 1) ? h('button', {type: 'button',className: 'dmp-btn sm',disabled: busy,onClick: cycleAllOrchRecs,
}, L('换一批', 'Shuffle')) : null),h('div', { className: 'dmp-orch-rec-bar' },recommendations.map((bucket) => {const pool = Array.isArray(bucket.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
const curIdx = (recIndices[bucket.key] || 0) % pool.length
const rec = pool[curIdx]
const pairText = `${formatOrchRecEndpoint(rec.plannerMeta, rec.planner.model)} → ${formatOrchRecEndpoint(rec.executorMeta, rec.executor.model)}`
const active = isOrchRecActive(rec)
return h('button', {key: bucket.key,type: 'button',className: 'dmp-orch-rec' + (active ? ' active' : ''),disabled: busy,title: pool.length > 1
? L(`${pairText}\n再次点击切换到下一个推荐 (${curIdx + 1}/${pool.length})`, `${pairText}\nClick again for next pick (${curIdx + 1}/${pool.length})`)
: pairText,onClick: () => onClickOrchRec(bucket),},h('span', { className: 'dmp-orch-rec-top' },h('span', null, rec.title),
pool.length > 1 ? h('span', { className: 'dmp-orch-rec-idx' }, `${curIdx + 1}/${pool.length}`) : null,
h('span', { className: 'dmp-grow' }),
rec.savingsPct > 0 ? h('span', { className: 'dmp-tag ok' }, L(`省 ${rec.savingsPct}%`, `-${rec.savingsPct}%`)) : null),
h('span', { className: 'dmp-orch-rec-pair' }, pairText))}))) : null,h('div', { className: 'dmp-orch-grid' },renderEndpointPicker('planner', L('规划模型（Planner · 强推理 / 只读规划）', 'Planner model'), L('负责调研代码、做架构决策、写清步骤与验证标准；建议选强推理模型。', 'Inspects, decides, and produces actionable plans.')),
renderEndpointPicker('executor', L('执行模型（Executor · 快速低倍率 / 编码执行）', 'Executor model'), L('负责按计划改代码、跑测试并汇报结果；建议选速度快或倍率低的模型。', 'Carries out edits and verification against the plan.'))),(() => {const pKind = isTextOnlyOrchEndpoint(draft.planner)
const eKind = isTextOnlyOrchEndpoint(draft.executor)
const isCdp = (k) => k === 'trae-cdp' || k === 'doubao-cdp'
if (!isCdp(pKind) || !isCdp(eKind)) return null
const labelOf = (k) => (k === 'doubao-cdp' ? '豆包工作 CDP' : 'Trae CDP')
const sameLabel = pKind === eKind ? labelOf(pKind) : `${labelOf(pKind)} / ${labelOf(eKind)}`
return h('div', { className: 'dmp-alert warn', style: { margin: '8px 0 0', fontSize: 12 } },
L(`注意：当前规划与执行端同时选用了纯文本 CDP 桥（${sameLabel}），不支持 DSH 工具调用与 dmp_exit_plan_mode，仅建议用于纯问答体验；开发改代码请点击上方「一键推荐配对」切换为支持工具调用的 API / 直连模型。`,
`Note: Both Planner and Executor use text-only CDP bridges (${sameLabel}) without DSH tool calls. Click a recommended pair above for coding tasks.`))
})())),h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' }, h('span', null, L('策略与安全护栏', 'Guardrails & cache tuning'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap' } },
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: draft.readOnlyPlanner !== false, onClick: () => patchDraft((prev) => ({ ...prev, readOnlyPlanner: prev.readOnlyPlanner === false })) }),h('span', null, L('规划期只读保护（拦截写入/编辑/删除工具）', 'Read-only planner protection'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: draft.allowDirectQa !== false, onClick: () => patchDraft((prev) => ({ ...prev, allowDirectQa: prev.allowDirectQa === false })) }),h('span', null, L('纯问答由规划模型直接回复', 'Direct answers for pure Q&A'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, {on: draft.qaDirectToExecutor === true,onClick: () => {if (draft.qaDirectToExecutor === true) patchDraft({ qaDirectToExecutor: false })
else {const w = getTokenRiskWarning('orch_qa_direct')
setRiskConfirm({ ...w, onConfirm: () => { patchDraft({ qaDirectToExecutor: true }); setRiskConfirm(null) } })}},}),h('span', null, L('纯问答前置直连执行模型', 'Pre-route pure Q&A to executor')))),h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 } },
h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('规划期终端命令策略', 'Planner shell mode')),h('select', {className: 'dmp-select',value: draft.plannerShellMode || 'readonly',disabled: busy,onChange: (e) => patchDraft({ plannerShellMode: e.target.value }),},
h('option', { value: 'readonly' }, L('仅允许只读命令（推荐）', 'Read-only commands only')),h('option', { value: 'deny' }, L('禁止终端命令（最严）', 'Deny shell commands')),h('option', { value: 'allow' }, L('全部允许', 'Allow all commands')))),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
h('span', { className: 'dmp-sub' }, L('阶段复核步数间隔（0=关闭）', 'Progress review interval')),h('input', {type: 'number',min: 0,max: 200,className: 'dmp-input',value: draft.reviewEverySteps ?? 25,onChange: (e) => patchDraft({ reviewEverySteps: Number(e.target.value) }),})),
h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('单轮最大重规划次数', 'Max replans per turn')),h('input', {type: 'number',min: 0,max: 20,className: 'dmp-input',value: draft.maxReplans ?? 3,onChange: (e) => patchDraft({ maxReplans: Number(e.target.value) }),}))),
h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap', alignItems: 'center' } },h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h(Switch, {on: draft.autoTierRouting === true,onClick: () => {
if (draft.autoTierRouting === true) patchDraft({ autoTierRouting: false })
else {const w = getTokenRiskWarning('orch_auto_tier')
setRiskConfirm({ ...w, onConfirm: () => { patchDraft({ autoTierRouting: true }); setRiskConfirm(null) } })}},}),h('span', null, L('自动分级路由（简单改动少读直交）', 'Auto tier routing'))),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
h(Switch, { on: draft.compactHandoff !== false, onClick: () => patchDraft({ compactHandoff: draft.compactHandoff === false }) }),h('span', null, L('精简交接上下文（防重复读文件）', 'Compact handoff'))),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
h(Switch, { on: draft.structuredHandoff !== false, onClick: () => patchDraft({ structuredHandoff: draft.structuredHandoff === false }) }),h('span', null, L('结构化清单交接（省 ~40% 交接 Token）', 'Structured checklist handoff'))),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
h(Switch, { on: draft.verifyOnFailure !== false, onClick: () => patchDraft({ verifyOnFailure: draft.verifyOnFailure === false }) }),h('span', null, L('连续工具报错自动触发规划复盘纠偏', 'Auto-verify on repeated errors'))),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
h(Switch, { on: draft.alignSameProviderPrefix !== false, onClick: () => patchDraft({ alignSameProviderPrefix: draft.alignSameProviderPrefix === false }) }),h('span', null, L('同源服务商对齐静态前缀保 KV 缓存', 'Align KV prefix on same provider'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h(Switch, {on: draft.dynamicEffort === true,onClick: () => {if (draft.dynamicEffort === true) patchDraft({ dynamicEffort: false })
else {const w = getTokenRiskWarning('orch_dynamic_effort')
setRiskConfirm({ ...w, onConfirm: () => { patchDraft({ dynamicEffort: true }); setRiskConfirm(null) } })}},}),h('span', null, L('短计划自动降执行思考强度', 'Dynamic exec effort'))),draft.dynamicEffort === true ? h('select', {className: 'dmp-select',style: { width: 'auto', minWidth: 90 },value: draft.simpleExecEffort || 'low',
onChange: (e) => patchDraft({ simpleExecEffort: e.target.value }),},h('option', { value: 'low' }, L('低 (low)', 'low')),h('option', { value: 'medium' }, L('中 (medium)', 'medium')),h('option', { value: 'off' }, L('关闭思考', 'off'))) : null),h('div', { className: 'dmp-note', style: { margin: 0 } },
L('成本提示：默认每 25 步触发一次阶段复核，避免过频切换打穿 KV 缓存；「规划/执行」分属不同模型时缓存不互通，因此双模型编排最适合多步改代码（整场纯问答直接关编排最省）。「精简交接」无额外缓存代价。','Cost tip: default 25 steps balances oversight and KV-cache reuse; Plan/Exec models do not share KV cache, so orchestrator pays off on multi-step coding tasks.')),
h('div', { className: 'dmp-note', style: { margin: 0, borderLeftColor: draft.qaDirectToExecutor === true ? '#f59e0b' : undefined } },draft.qaDirectToExecutor === true
? L('纯问答分流代价（已开启）：简单短问答在进入规划前由本地规则直接切给执行模型（跳过规划调用，省一次强模型费用）；拿不准的提问仍进规划模型（若上方「纯问答由规划模型直接回复」开启，则由规划模型直答不二次交接）。代价：① 规则偶有误判，暗含复杂排查的问题可能答得浅或需 dmp_enter_plan_mode 交回重跑（反多一轮）；② 同会话里「纯问答 ↔ 改代码」交替仍触发双模型 KV 缓存冷启动；③ 跳过规划期只读硬拦截（靠提示词约束）；④ 直答提示词与常规执行提示词前缀不同。',
'Direct Q&A pre-routing tradeoffs (ON): simple questions skip the planner and go straight to the executor; ambiguous ones stay in Plan mode. Costs: (1) local rule heuristics may misroute subtle tasks and trigger a handback retry; (2) alternating Q&A and coding in one session still hits separate KV caches; (3) bypasses hard read-only tool blocking; (4) uses a separate direct-Q&A prompt prefix.')
: L('纯问答策略说明：默认「由规划模型直接回复」是因为请求已进入规划阶段，再转交执行模型反而要多花一次交接和缓存冷启动。若希望开着编排也让简单纯问答走低倍率执行模型，可开启「纯问答前置直连执行模型」——在进规划前用本地规则拦截直连执行，但需承担 4 项代价：偶有误判重跑、同会话问答/改代码切换仍冷启动 KV 缓存、跳过规划期只读硬拦截、直答提示词前缀不同。',
'Pure Q&A strategy: by default the planner answers directly because the request is already in Plan mode (handing off to executor adds an extra turn and cold cache). Enabling "Pre-route pure Q&A to executor" intercepts simple Q&A before planning to save cost, at 4 tradeoffs: occasional misrouting/handback, KV cache cold starts when alternating with coding, no hard read-only tool block, and a separate prompt prefix.')),
err ? h('div', { className: 'dmp-alert err' }, err) : null,msg ? h('div', { className: 'dmp-alert ok' }, msg) : null)),h('div', { className: 'dmp-sticky-save' + (dirty ? ' dirty' : '') },
h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void savePreset() }, busy ? L('保存中…', 'Saving…') : L('保存配置', 'Save config')),renderSaveTag({ dirty, busy, savedAt }),h('span', { className: 'dmp-sub' }, dirty
? L('修改尚未保存，点击「保存配置」生效', 'Unsaved changes — click Save config to apply')
: L('当前配置已保存生效', 'All changes saved'))),riskConfirm ? h(ConfirmModal, {title: riskConfirm.title,message: riskConfirm.message,confirmText: riskConfirm.confirmText,danger: riskConfirm.danger,onConfirm: riskConfirm.onConfirm,onCancel: () => setRiskConfirm(null),}) : null)}
function stripVisionProviderPrefix (name, providerLabel) {let s = String(name || '').trim()
if (!s) return ''
const prefixes = [providerLabel,'WorkBuddy 国际站', 'WorkBuddy 国内站', 'WorkBuddy 国际', 'WorkBuddy 国内', 'WorkBuddy','网易有道龙虾', '有道龙虾', 'CodeArts 码道', 'CodeArts', 'Qoder 国际站', 'Qoder 国内站', 'Qoder 国际', 'Qoder 国内', 'Qoder', '千问办公', 'Trae 国际站', 'Trae 国内站', 'Trae 国际', 'Trae 国内', 'Trae',].filter(Boolean)
for (const p of prefixes) {const re = new RegExp('^' + p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*[·•\\-–—:/]\\s*', 'i')
if (re.test(s)) { s = s.replace(re, '').trim(); break }}
s = s.replace(/\s*[·•]\s*(?:免费|\d+(?:\.\d+)?x|按量\/赠额|按量计费|未标倍率)\s*$/i, '').trim()
return s || String(name || '').trim()}
function visionRateNumber (m) {if (!m || typeof m !== 'object') return null
if (m.billingDisplay === '免费' || /^0(?:\.0+)?x$/i.test(String(m.creditDisplay || '').trim())) return 0
if (typeof m.creditMultiplier === 'number' && Number.isFinite(m.creditMultiplier) && m.creditMultiplier > 0) {return m.creditMultiplier
}
return null
}
function classifyVisionModel (m) {if (!m || typeof m !== 'object') return null
const idText = `${m.id || ''} ${m.name || ''}`
const rateNum = visionRateNumber(m)
const rateLabel = String(m.creditDisplay || m.billingDisplay || '').trim()
const ctxLabel = m.contextWindow > 0 ? fmtCtx(m.contextWindow) : ''
const shortName = stripVisionProviderPrefix(m.name || m.id, m.providerLabel)
const prov = String(m.provider || '').toLowerCase()
const isRestrictedChannel = prov === 'workbuddy-global'
const isReliable = !isRestrictedChannel && (['codearts', 'lobsterai', 'qoder', 'qoder-global', 'qwenwork', 'trae', 'trae-global'].includes(prov) ||
m.providerKind === 'apikey'
)
let tier = 'balanced'
let traitTag = L('均衡识图', 'Balanced')
let traitTone = ''
let traitDesc = L('精度与积分消耗兼顾，适合通用界面与报错截图', 'Balanced OCR accuracy and credit cost')
const isFlagship = /(?:^|[-_/.\s])(max|pro|ultra|ultimate|opus|sonnet|gpt-5|gpt-4o(?!-mini)|gemini-2\.5-pro|gemini-3|glm-5\.4|kimi-k3(?!\.2-flash)|claude|qwen4-max|qwen3\.8-max)/i.test(idText) && !/flash|mini|lite|fast|efficient/i.test(idText)
const isEconomy = (rateNum === 0) || (rateNum !== null && rateNum <= 0.12) || /(?:^|[-_/.\s])(flash|mini|lite|fast|efficient|nano|haiku|turbo)/i.test(idText)
if (isFlagship && (rateNum === null || rateNum >= 0.25)) {tier = 'flagship'
traitTag = L('高精旗舰', 'Flagship')
traitTone = 'accent'
traitDesc = L('高精度 OCR、复杂图表与长代码截图', 'High-accuracy OCR & complex UI/code')} else if (isEconomy) {tier = 'economy'
traitTag = L('极速省积分', 'Fast & low cost')
traitTone = 'ok'
traitDesc = L('低倍率快速转写，适合日常截图与高频发图', 'Low-cost fast transcription for daily screenshots')}
const suitBonus = isReliable ? 0 : (isRestrictedChannel ? 500 : 120)
return {tier,traitTag,traitTone,traitDesc,rateNum,rateLabel,ctxLabel,shortName,isReliable,isRestrictedChannel,suitBonus,}}
function computeVisionRecommendations (models) {const list = Array.isArray(models) ? models : []
const multi = list
.filter((m) => m && m.multimodal === true)
.map((m) => ({ m, c: classifyVisionModel(m) }))
if (!multi.length) return []
const familyKey = (x) => {const bare = String(x.m.id || '').split('/').pop().toLowerCase()
return bare.replace(/-(?:paid|sg|preview|latest|\d{4,})$/g, '')}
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
const makeVisionTriple = (key, title, badgePrefix, tone, desc, fastItem, deepItem, fbItem) => {if (!fastItem) return null
const fastRate = fastItem.c.rateLabel || ''
const deepRate = deepItem?.c?.rateLabel || ''
const badge = key === 'flagship' && deepRate
? `${badgePrefix} · ${L('细', 'D')} ${deepRate}`
: (fastRate ? `${badgePrefix} · ${fastRate}` : badgePrefix)
return {key,title,badge,tone,desc,fast: fastItem.m,fastClass: fastItem.c,deep: deepItem?.m || null,deepClass: deepItem?.c || null,fallback: fbItem?.m || null,fallbackClass: fbItem?.c || null,}}
const rankDeepPool = (fastItem, usedDeepIds) => multi
.filter((x) => x.m.id !== fastItem.m.id && familyKey(x) !== familyKey(fastItem))
.slice()
.sort((a, b) => {if (a.c.suitBonus !== b.c.suitBonus) return a.c.suitBonus - b.c.suitBonus
const tierRank = (t) => (t === 'flagship' ? 0 : (t === 'balanced' ? 1 : 2))
if (tierRank(a.c.tier) !== tierRank(b.c.tier)) return tierRank(a.c.tier) - tierRank(b.c.tier)
const usedA = usedDeepIds.has(a.m.id) ? 1 : 0
const usedB = usedDeepIds.has(b.m.id) ? 1 : 0
if (usedA !== usedB) return usedA - usedB
return ctxVal(b) - ctxVal(a) || rateScore(a) - rateScore(b)})
const rankFallbackPool = (fastItem, deepItem, usedFallbackIds) => {const excludeIds = new Set([fastItem.m.id, deepItem?.m?.id].filter(Boolean))
const excludeFams = new Set([familyKey(fastItem), deepItem ? familyKey(deepItem) : ''].filter(Boolean))
return multi
.filter((x) => !excludeIds.has(x.m.id) && !excludeFams.has(familyKey(x)))
.slice()
.sort((a, b) => {const diffFastA = a.m.provider !== fastItem.m.provider ? 0 : 1
const diffFastB = b.m.provider !== fastItem.m.provider ? 0 : 1
if (diffFastA !== diffFastB) return diffFastA - diffFastB
const diffDeepA = (deepItem && a.m.provider !== deepItem.m.provider) ? 0 : 1
const diffDeepB = (deepItem && b.m.provider !== deepItem.m.provider) ? 0 : 1
if (diffDeepA !== diffDeepB) return diffDeepA - diffDeepB
if (a.c.suitBonus !== b.c.suitBonus) return a.c.suitBonus - b.c.suitBonus
const usedA = usedFallbackIds.has(a.m.id) ? 1 : 0
const usedB = usedFallbackIds.has(b.m.id) ? 1 : 0
if (usedA !== usedB) return usedA - usedB
return rateScore(a) - rateScore(b) || ctxVal(b) - ctxVal(a)})}
const tripleKey = (f, d, b) => `${f?.m?.id || ''}|${d?.m?.id || ''}|${b?.m?.id || ''}`
const out = []
const usedPrimaryIds = new Set()
const usedDeepIds = new Set()
const usedFamilies = new Set()
const usedFallbackIds = new Set()
const pickUnique = (arr, preferDiffProvFrom) => {if (preferDiffProvFrom) {const hit = arr.find((x) => !usedPrimaryIds.has(x.m.id) && !usedFamilies.has(familyKey(x)) && x.m.provider !== preferDiffProvFrom)
if (hit) return hit
}
return arr.find((x) => !usedPrimaryIds.has(x.m.id) && !usedFamilies.has(familyKey(x))) ||
arr.find((x) => !usedPrimaryIds.has(x.m.id)) ||
null
}
const addTriple = (pool, seen, key, title, badgePrefix, tone, desc, fastItem, deepItem, fbItem) => {if (pool.length >= MAX_POOL || !fastItem) return
const k = tripleKey(fastItem, deepItem, fbItem)
if (seen.has(k)) return
const t = makeVisionTriple(key, title, badgePrefix, tone, desc, fastItem, deepItem, fbItem)
if (!t) return
seen.add(k)
pool.push(t)}
const ecoTitle = L('极致省积分', 'Lowest cost')
const ecoBadge = L('最省', 'Low')
const ecoDesc = L('粗读极速省钱 + 均衡细读 + 跨供应商备用', 'Ultra-fast coarse + balanced deep + cross-provider fallback')
const ecoFast = pickUnique(byEconomy, '')
if (ecoFast) {usedPrimaryIds.add(ecoFast.m.id)
usedFamilies.add(familyKey(ecoFast))
const balDeep = byBalanced.find((x) => x.m.id !== ecoFast.m.id && familyKey(x) !== familyKey(ecoFast)) || rankDeepPool(ecoFast, usedDeepIds)[0] || null
if (balDeep) usedDeepIds.add(balDeep.m.id)
const ecoFb = rankFallbackPool(ecoFast, balDeep, usedFallbackIds)[0] || null
if (ecoFb) usedFallbackIds.add(ecoFb.m.id)
const ecoPool = []
const ecoSeen = new Set()
addTriple(ecoPool, ecoSeen, 'economy', ecoTitle, ecoBadge, 'ok', ecoDesc, ecoFast, balDeep, ecoFb)
for (const f of byEconomy.slice(0, 5)) {if (ecoPool.length >= MAX_POOL) break
const dands = byBalanced.filter((x) => x.m.id !== f.m.id && familyKey(x) !== familyKey(f)).slice(0, 2)
const fallbackPoolD = dands.length ? dands : rankDeepPool(f, new Set()).slice(0, 2)
for (const d of (fallbackPoolD.length ? fallbackPoolD : [null])) {const fbs = rankFallbackPool(f, d, new Set()).slice(0, 2)
addTriple(ecoPool, ecoSeen, 'economy', ecoTitle, ecoBadge, 'ok', ecoDesc, f, d, fbs[0] || null)
if (ecoPool.length >= MAX_POOL) break
}}
out.push({ ...ecoPool[0], candidates: ecoPool })}
const balTitle = L('均衡识图', 'Balanced')
const balBadge = L('均衡', 'Bal')
const balDesc = L('均衡粗读 + 旗舰细读 + 跨供应商秒切', 'Balanced coarse + flagship deep + instant fallback')
const balFast = pickUnique(byBalanced, ecoFast?.m?.provider || '')
if (balFast) {usedPrimaryIds.add(balFast.m.id)
usedFamilies.add(familyKey(balFast))
const flagDeep = byFlagship.find((x) => x.m.id !== balFast.m.id && familyKey(x) !== familyKey(balFast)) || rankDeepPool(balFast, usedDeepIds)[0] || null
if (flagDeep) usedDeepIds.add(flagDeep.m.id)
const balFb = rankFallbackPool(balFast, flagDeep, usedFallbackIds)[0] || null
if (balFb) usedFallbackIds.add(balFb.m.id)
const balPool = []
const balSeen = new Set()
addTriple(balPool, balSeen, 'balanced', balTitle, balBadge, '', balDesc, balFast, flagDeep, balFb)
for (const f of byBalanced.slice(0, 5)) {if (balPool.length >= MAX_POOL) break
const dands = byFlagship.filter((x) => x.m.id !== f.m.id && familyKey(x) !== familyKey(f)).slice(0, 2)
const fallbackPoolD = dands.length ? dands : rankDeepPool(f, new Set()).slice(0, 2)
for (const d of (fallbackPoolD.length ? fallbackPoolD : [null])) {const fbs = rankFallbackPool(f, d, new Set()).slice(0, 2)
addTriple(balPool, balSeen, 'balanced', balTitle, balBadge, '', balDesc, f, d, fbs[0] || null)
if (balPool.length >= MAX_POOL) break
}}
out.push({ ...balPool[0], candidates: balPool })}
const flagTitle = L('高精旗舰', 'Flagship')
const flagBadge = L('高精', 'Pro')
const flagDesc = L('快模型粗扫 + 旗舰模型精读 + 异源兜底', 'Fast coarse + top flagship deep + diverse fallback')
const flagMain = pickUnique(byFlagship, balFast?.m?.provider || '')
if (flagMain) {usedPrimaryIds.add(flagMain.m.id)
usedFamilies.add(familyKey(flagMain))
const fastForFlag = byEconomy.find((x) => x.m.id !== flagMain.m.id && x.m.provider !== flagMain.m.provider) || byEconomy[0] || null
const primaryFast = (fastForFlag && fastForFlag.m.id !== flagMain.m.id) ? fastForFlag : flagMain
const flagFb = rankFallbackPool(primaryFast, flagMain, usedFallbackIds)[0] || null
const flagPool = []
const flagSeen = new Set()
addTriple(flagPool, flagSeen, 'flagship', flagTitle, flagBadge, 'accent', flagDesc, primaryFast, flagMain, flagFb)
for (const d of byFlagship.slice(0, 5)) {if (flagPool.length >= MAX_POOL) break
const fastCands = byEconomy.filter((x) => x.m.id !== d.m.id && x.m.provider !== d.m.provider).slice(0, 2)
const altFast = fastCands.length ? fastCands : [d]
for (const f of altFast) {const fbs = rankFallbackPool(f, d, new Set()).slice(0, 2)
addTriple(flagPool, flagSeen, 'flagship', flagTitle, flagBadge, 'accent', flagDesc, f, d, fbs[0] || null)
if (flagPool.length >= MAX_POOL) break
}}
out.push({ ...flagPool[0], candidates: flagPool })}
return out
}
function VisionBridgeTab () {const [status, setStatus] = useState(null)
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
const syncProvidersFromPreset = (hit, curList) => {const fastId = hit?.primaryFastModel || hit?.primaryModel || ''
const deepId = hit?.primaryDeepModel || ''
const fbId = hit?.fallbackModel || ''
const f1 = curList.find((m) => m.id === fastId)
const f2 = curList.find((m) => m.id === deepId)
const f3 = curList.find((m) => m.id === fbId)
setSlotProvider({fast: f1?.provider || '',deep: f2?.provider || '',fallback: f3?.provider || '',})}
const applyLoaded = useCallback((stRes, list, preferredId) => {const c = stRes?.config || null
if (!c) return
setStatus(stRes)
setCfg(c)
const presets = Array.isArray(c.presets) && c.presets.length
? c.presets
: [{id: 'default',name: L('默认视觉识图', 'Default Vision'),primaryFastModel: c.primaryFastModel || c.primaryModel || '',primaryDeepModel: c.primaryDeepModel || '',primaryModel: c.primaryModel || '',fallbackModel: c.fallbackModel || '',autoDeepOnComplex: c.autoDeepOnComplex !== false,mode: c.mode || 'auto',
maxConcurrency: c.maxConcurrency ?? 3,maxOutputTokens: c.maxOutputTokens ?? 1024,timeoutMs: c.timeoutMs ?? 45000,customPrompt: c.customPrompt || '',}]
const targetId = preferredId && presets.some((p) => p.id === preferredId)
? preferredId
: (c.activePresetId || presets[0].id)
const hit = presets.find((p) => p.id === targetId) || presets[0]
setSelectedPresetId(targetId)
setDraft({...hit,primaryFastModel: hit.primaryFastModel || hit.primaryModel || '',primaryDeepModel: hit.primaryDeepModel || '',autoDeepOnComplex: hit.autoDeepOnComplex !== false,})
const initEngSettings = {}
for (const e of (Array.isArray(stRes?.engines) ? stRes.engines : [])) {initEngSettings[e.id] = { url: e.url || '', model: e.model || '', apiKey: '', secretKey: '', clearKey: false, clearSecret: false }}
setEngDraft({engineRoutingMode: c.engineRoutingMode || 'gateway-first',allowPrivateEndpoints: c.allowPrivateEndpoints === true,ocrFirstHybrid: c.ocrFirstHybrid === true,ocrMinChars: c.ocrMinChars ?? 24,compressImages: c.compressImages === true,maxImageDim: c.maxImageDim ?? 1600,
perceptualCache: c.perceptualCache !== false,enabledEngines: Array.isArray(c.enabledEngines) ? c.enabledEngines.slice() : [],engineOrder: Array.isArray(c.engineOrder) ? c.engineOrder.slice() : (Array.isArray(stRes?.engines) ? stRes.engines.map((e) => e.id) : []),engineSettings: initEngSettings,})
syncProvidersFromPreset(hit, Array.isArray(list) ? list : models)
setDirty(false)}, [models])
const loadAll = useCallback(async (preferredId) => {setErr('')
try {const [st, cat] = await Promise.all([api('GET', '/vision-bridge/config'),api('GET', '/vision-bridge/models').catch(() => ({ models: [] })),])
const list = Array.isArray(cat?.models) ? cat.models : []
setModels(list)
applyLoaded(st, list, preferredId)} catch (e) {setErr(e?.message || L('加载视觉桥接配置失败', 'Failed to load vision bridge config'))}}, [applyLoaded])
useEffect(() => { void loadAll() }, [])
useEffect(() => {if (!openPicker) return undefined
const onDoc = (e) => {const node = pickerRefs.current && pickerRefs.current[openPicker]
if (node && typeof node.contains === 'function' && !node.contains(e.target)) {setOpenPicker('')}}
const onKey = (e) => {if (e.key === 'Escape') setOpenPicker('')}
if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('mousedown', onDoc)
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('keydown', onKey)
return () => {if (typeof document !== 'undefined' && document.removeEventListener) document.removeEventListener('mousedown', onDoc)
if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('keydown', onKey)}}, [openPicker])
const patchDraft = (patch) => {setDraft((prev) => ({ ...(prev || {}), ...patch }))
setDirty(true)
setMsg('')}
const updateTopSwitch = async (patch) => {setBusy(true); setErr(''); setMsg('')
try {const res = await api('POST', '/vision-bridge/config', patch)
if (patch.activePresetId !== undefined) {applyLoaded(res, models, patch.activePresetId)} else {setStatus(res)
setCfg(res?.config || cfg)}
if (typeof patch.enabled === 'boolean') {if (typeof window.__dmpSetVisionEnabled === 'function') window.__dmpSetVisionEnabled(patch.enabled)
else notifyVisionChanged(patch.enabled)} else {notifyVisionChanged(res?.config?.enabled === true)}
setSavedAt(Date.now())
setMsg(L('已保存设置。', 'Saved.'))} catch (e) {setErr(e?.message || L('保存设置失败', 'Failed to save'))} finally {setBusy(false)}}
const patchEngDraft = (patch) => {setEngDraft((prev) => ({ ...(prev || {}), ...patch }))
setDirty(true)
setMsg('')}
const patchEngSetting = (id, patch) => {setEngDraft((prev) => {const cur = prev?.engineSettings || {}
return {...(prev || {}),engineSettings: {...cur,[id]: { ...(cur[id] || {}), ...patch },},}})
setDirty(true)
setMsg('')}
const toggleVisionEngine = (id) => {setEngDraft((prev) => {const cur = new Set(prev?.enabledEngines || [])
if (cur.has(id)) cur.delete(id)
else cur.add(id)
return { ...(prev || {}), enabledEngines: Array.from(cur) }})
setDirty(true)
setMsg('')}
const moveVisionEngine = (id, delta) => {setEngDraft((prev) => {const order = Array.isArray(prev?.engineOrder) ? prev.engineOrder.slice() : []
const idx = order.indexOf(id)
const nextIdx = idx + delta
if (idx < 0 || nextIdx < 0 || nextIdx >= order.length) return prev
const tmp = order[idx]
order[idx] = order[nextIdx]
order[nextIdx] = tmp
return { ...(prev || {}), engineOrder: order }})
setDirty(true)
setMsg('')}
const buildEngineSavePayload = () => {if (!engDraft) return null
const settingsOut = {}
for (const [id, s] of Object.entries(engDraft.engineSettings || {})) {if (!s || typeof s !== 'object') continue
const entry = { url: String(s.url || '').trim(), model: String(s.model || '').trim() }
if (s.clearKey) entry.clearKey = true
else if (String(s.apiKey || '').trim()) entry.apiKey = String(s.apiKey).trim()
if (s.clearSecret) entry.clearSecret = true
else if (String(s.secretKey || '').trim()) entry.secretKey = String(s.secretKey).trim()
settingsOut[id] = entry
}
return {engineRoutingMode: engDraft.engineRoutingMode || 'gateway-first',allowPrivateEndpoints: engDraft.allowPrivateEndpoints === true,ocrFirstHybrid: engDraft.ocrFirstHybrid === true,ocrMinChars: Number(engDraft.ocrMinChars) || 24,compressImages: engDraft.compressImages === true,
maxImageDim: Number(engDraft.maxImageDim) || 1600,perceptualCache: engDraft.perceptualCache !== false,enabledEngines: Array.isArray(engDraft.enabledEngines) ? engDraft.enabledEngines : [],engineOrder: Array.isArray(engDraft.engineOrder) ? engDraft.engineOrder : [],engineSettings: settingsOut,}}
const runVisionEngineTest = async (id) => {setEngTesting(id); setEngTestOut(null); setErr('')
try {if (dirty) {const engPayload = buildEngineSavePayload()
if (engPayload) {const saved = await api('POST', '/vision-bridge/config', engPayload)
setStatus(saved)
setCfg(saved?.config || cfg)}}
const res = await api('POST', '/vision-bridge/test-engine', { engine: id, detail: 'fast' })
setEngTestOut(res)
if (res?.ok) {const st = await api('GET', '/vision-bridge/config').catch(() => null)
if (st) { setStatus(st); setCfg(st?.config || cfg) }}} catch (e) {setEngTestOut({ ok: false, engine: id, ms: 0, error: e?.message || L('测试失败', 'Test failed') })} finally {setEngTesting('')}}
const savePreset = async () => {if (!draft) return
setBusy(true); setErr(''); setMsg('')
try {await api('POST', '/vision-bridge/preset', { ...draft, setActive: true })
const engPayload = buildEngineSavePayload()
const res = engPayload
? await api('POST', '/vision-bridge/config', engPayload)
: await api('GET', '/vision-bridge/config')
applyLoaded(res, models, draft.id)
notifyVisionChanged(res?.config?.enabled === true)
setSavedAt(Date.now())
setMsg(L('已保存视觉识别配置与分层引擎。', 'Vision bridge & engines saved.'))} catch (e) {setErr(e?.message || L('保存视觉配置失败', 'Failed to save vision config'))} finally {setBusy(false)}}
const createPreset = async () => {const name = newPresetName.trim() || L('新视觉预设', 'New vision preset')
setBusy(true); setErr(''); setMsg('')
try {const base = draft ? { ...draft } : {}
delete base.id
const res = await api('POST', '/vision-bridge/preset', { ...base, name, setActive: true })
setNewPresetName('')
applyLoaded(res, models, res?.preset?.id)
notifyVisionChanged(res?.config?.enabled === true)
setSavedAt(Date.now())
setMsg(L('已创建新视觉预设。', 'Vision preset created.'))} catch (e) {setErr(e?.message || L('创建视觉预设失败', 'Failed to create vision preset'))} finally {setBusy(false)}}
const removePreset = async () => {if (!draft?.id || (cfg?.presets || []).length <= 1) return
setBusy(true); setErr(''); setMsg('')
try {const res = await api('DELETE', '/vision-bridge/preset/' + encodeURIComponent(draft.id))
applyLoaded(res, models, res?.config?.activePresetId)
notifyVisionChanged(res?.config?.enabled === true)
setSavedAt(Date.now())
setMsg(L('已删除视觉预设。', 'Vision preset deleted.'))} catch (e) {setErr(e?.message || L('删除视觉预设失败', 'Failed to delete vision preset'))} finally {setBusy(false)}}
const switchSelectedPreset = (id) => {setSelectedPresetId(id)
setOpenPicker('')
setDirty(false)
const hit = (cfg?.presets || []).find((p) => p.id === id)
if (hit) {setDraft({...hit,primaryFastModel: hit.primaryFastModel || hit.primaryModel || '',primaryDeepModel: hit.primaryDeepModel || '',autoDeepOnComplex: hit.autoDeepOnComplex !== false,})
syncProvidersFromPreset(hit, models)}}
const runTest = async (which) => {const model = which === 'fallback'
? (draft?.fallbackModel || '')
: (which === 'deep' ? (draft?.primaryDeepModel || '') : (draft?.primaryFastModel || draft?.primaryModel || ''))
const detail = which === 'deep' ? 'deep' : 'fast'
if (!model) {setErr(L('请先选择要测试的视觉模型。', 'Select a vision model first.'))
return
}
setTestingSlot(which); setErr(''); setTestOut(null)
try {const res = await api('POST', '/vision-bridge/test', { model, detail })
setTestOut({ ...res, slot: which })} catch (e) {setTestOut({ ok: false, slot: which, model, ms: 0, error: e?.message || L('视觉模型测试异常', 'Vision model test error') })} finally {setTestingSlot('')}}
const clearVisionCache = async () => {setBusy(true); setErr(''); setMsg('')
try {const res = await api('POST', '/vision-bridge/cache/clear', {})
setStatus(res)
setMsg(L('已清空识图描述缓存与图片内存缓存。', 'Vision description and image caches cleared.'))} catch (e) {setErr(e?.message || L('清空缓存失败', 'Failed to clear cache'))} finally {setBusy(false)}}
const providersInfo = useMemo(() => {const map = {}
const mmCount = {}
const order = []
const labels = {}
for (const m of models) {const pid = m?.provider || ''
if (!pid) continue
if (!map[pid]) { map[pid] = []; mmCount[pid] = 0; order.push(pid); labels[pid] = m.providerLabel || pid }
map[pid].push(m)
if (m.multimodal === true) mmCount[pid] += 1
}
order.sort((a, b) => (mmCount[b] - mmCount[a]) || String(labels[a] || a).localeCompare(String(labels[b] || b), 'zh'))
return { order, map, mmCount, labels }}, [models])
const recs = useMemo(() => computeVisionRecommendations(models), [models])
const findMeta = (id) => models.find((m) => m.id === id) || null
const applyRecommendation = (rec, idx, total) => {if (!rec?.fast) return
const patch = {primaryFastModel: rec.fast.id,primaryModel: rec.fast.id,...(rec.deep ? { primaryDeepModel: rec.deep.id } : {}),...(rec.fallback ? { fallbackModel: rec.fallback.id } : {}),}
patchDraft(patch)
setSlotProvider({fast: rec.fast.provider || '',deep: rec.deep?.provider || '',fallback: rec.fallback?.provider || '',})
setOpenPicker('')
setErr('')
const fastTxt = rec.fastClass?.shortName || rec.fast.id
const deepTxt = rec.deep ? (rec.deepClass?.shortName || rec.deep.id) : '—'
const fbTxt = rec.fallback ? (rec.fallbackClass?.shortName || rec.fallback.id) : '—'
const suffix = total > 1 ? ` (${(idx || 0) + 1}/${total})` : ''
setMsg(L(`已填入「${rec.title}」${suffix}：粗读 ${fastTxt} · 细读 ${deepTxt} → 备用 ${fbTxt}，点击下方「保存配置」生效。`, `Applied "${rec.title}"${suffix}: Fast ${fastTxt} · Deep ${deepTxt} → Fallback ${fbTxt}. Click Save config.`))
}
const isVisionRecActive = (rec) => !!(rec?.fast &&
(draft?.primaryFastModel || draft?.primaryModel || '') === rec.fast.id &&
(!rec.deep || (draft?.primaryDeepModel || '') === rec.deep.id) &&
(!rec.fallback || (draft?.fallbackModel || '') === rec.fallback.id))
const onClickVisionRec = (bucket) => {const pool = Array.isArray(bucket?.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
const curIdx = (recIndices[bucket.key] || 0) % pool.length
const curRec = pool[curIdx]
if (pool.length > 1 && isVisionRecActive(curRec)) {const nextIdx = (curIdx + 1) % pool.length
setRecIndices((prev) => ({ ...prev, [bucket.key]: nextIdx }))
applyRecommendation(pool[nextIdx], nextIdx, pool.length)} else {applyRecommendation(curRec, curIdx, pool.length)}}
const cycleAllVisionRecs = () => {setRecIndices((prev) => {const next = { ...prev }
for (const bucket of recs) {const len = Array.isArray(bucket?.candidates) ? bucket.candidates.length : 1
if (len > 1) next[bucket.key] = ((prev[bucket.key] || 0) + 1) % len
}
return next
})}
const swapFastDeep = () => {const fastM = String(draft?.primaryFastModel || draft?.primaryModel || '')
const deepM = String(draft?.primaryDeepModel || '')
if (!fastM && !deepM) return
patchDraft({ primaryFastModel: deepM, primaryDeepModel: fastM, primaryModel: deepM || fastM })
setSlotProvider((prev) => ({ ...prev, fast: prev.deep || '', deep: prev.fast || '' }))
setOpenPicker('')
setMsg(L('已互换粗读与细读模型，点击「保存配置」生效。', 'Swapped Coarse and Fine models. Click Save config.'))}
const slotMeta = (slotKey) => {if (slotKey === 'deep') return { field: 'primaryDeepModel', tag: L('主·细读', 'Deep'), tagCls: 'accent', cardCls: 'plan', testLabel: L('测试细读', 'Test') }
if (slotKey === 'fallback') return { field: 'fallbackModel', tag: L('备用秒切', 'Fallback'), tagCls: 'ok', cardCls: 'exec', testLabel: L('测试备用', 'Test') }
return { field: 'primaryFastModel', tag: L('主·粗读', 'Fast'), tagCls: 'accent', cardCls: 'plan', testLabel: L('测试粗读', 'Test') }}
const renderModelSlot = (slotKey, title, subtitle) => {const sm = slotMeta(slotKey)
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
const updateField = (nextId) => {patchDraft(slotKey === 'fast' ? { primaryFastModel: nextId, primaryModel: nextId } : { [field]: nextId })}
const pickModel = (m) => {if (!m) return
updateField(m.id)
setSlotProvider((prev) => ({ ...prev, [slotKey]: m.provider || '' }))
setOpenPicker('')}
return h('div', { className: 'dmp-orch-card ' + sm.cardCls },h('div', { className: 'dmp-orch-card-head' },h('span', { className: 'dmp-tag ' + sm.tagCls }, sm.tag),h('span', { style: { fontWeight: 600 } }, title),h('span', { className: 'dmp-grow' }),
trait ? h('span', { className: 'dmp-tag ' + (trait.traitTone || '') }, trait.traitTag) : null,meta && !meta.multimodal ? h('span', { className: 'dmp-tag warn' }, L('非多模态', 'Text')) : null,trait?.rateLabel ? h('span', { className: 'dmp-tag' }, trait.rateLabel) : null,
trait?.ctxLabel ? h('span', { className: 'dmp-tag' }, trait.ctxLabel) : null),meta && trait
? h('div', { className: 'dmp-note', style: { margin: 0 } },
L(`特点：${trait.traitTag} · ${trait.traitDesc}（${meta.providerLabel || meta.provider}${trait.rateLabel ? ' · ' + trait.rateLabel : ''}${trait.ctxLabel ? ' · ' + trait.ctxLabel : ''}）`,
`Traits: ${trait.traitTag} · ${trait.traitDesc} (${meta.providerLabel || meta.provider})`),
trait.isRestrictedChannel
? h('span', { style: { color: 'var(--dmp-warn)', display: 'block', marginTop: 2 } },L('提示：该渠道可能触发 11128 客户端校验拦截，若测试报错请改选其他供应商。', 'Note: this channel may return 11128 verification errors.'))
: null)
: h('div', { className: 'dmp-note', style: { margin: 0 } }, subtitle),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('供应商', 'Provider')),h('select', {className: 'dmp-select',value: curProv,disabled: busy,onChange: (e) => {const nextProv = e.target.value
setSlotProvider((prev) => ({ ...prev, [slotKey]: nextProv }))
setSearchAllProv((prev) => ({ ...prev, [slotKey]: !nextProv }))
setSearchQ((prev) => ({ ...prev, [slotKey]: '' }))
if (nextProv) {const arr = providersInfo.map[nextProv] || []
const topMm = arr.find((m) => m.multimodal === true) || arr[0]
if (topMm && (!meta || meta.provider !== nextProv)) {updateField(topMm.id)}}},},
h('option', { value: '' }, L(`全部供应商（${models.filter((m) => m.multimodal === true).length} 个多模态）`, `All providers (${models.filter((m) => m.multimodal === true).length} vision)`)),
providersInfo.order.map((pid) => h('option', { key: pid, value: pid },
`${providersInfo.labels[pid] || pid}（${providersInfo.mmCount[pid]}/${providersInfo.map[pid].length} 多模态）`)))),
h('div', {ref: (el) => { if (pickerRefs.current) pickerRefs.current[slotKey] = el },style: { display: 'grid', gap: 4, fontSize: 12 },},h('span', { className: 'dmp-sub' }, L('模型（支持搜索）', 'Model (searchable)')),h('div', { className: 'dmp-combo' },h('button', {type: 'button',className: 'dmp-combo-btn',disabled: busy,
'aria-expanded': isOpen ? 'true' : 'false',onClick: () => setOpenPicker(isOpen ? '' : slotKey),},h('span', { className: 'dmp-combo-label' }, meta ? (trait?.shortName || meta.name || meta.id) : (val || L('— 选择多模态模型 —', '— Select vision model —'))),
trait?.rateLabel ? h('span', { className: 'dmp-tag ' + (trait.traitTone || '') }, trait.rateLabel) : null,h('span', { className: 'dmp-sub', style: { flex: 'none' } }, isOpen ? '▲' : '▼')),isOpen ? h('div', { className: 'dmp-combo-menu' },h('div', { className: 'dmp-combo-search' },h('input', {type: 'text',
className: 'dmp-input',autoFocus: true,style: { flex: 1 },placeholder: L('搜索多模态模型、供应商或倍率…', 'Search models, providers, rates…'),value: searchQ[slotKey] || '',onChange: (e) => setSearchQ((prev) => ({ ...prev, [slotKey]: e.target.value })),onKeyDown: (e) => {if (e.key === 'Escape') setOpenPicker('')
else if (e.key === 'Enter' && filtered.length) {e.preventDefault()
pickModel(filtered[0])}},}),val ? h('button', {type: 'button',className: 'dmp-btn sm',onClick: () => { updateField(''); setOpenPicker('') },}, L('清空', 'Clear')) : null),
h('div', { className: 'dmp-inline', style: { justifyContent: 'space-between', padding: '4px 9px', borderBottom: '1px solid var(--dmp-line)', fontSize: 11 } },h('div', { className: 'dmp-inline', style: { gap: 10 } },h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },h('input', {
type: 'checkbox',checked: crossProv,onChange: (e) => setSearchAllProv((prev) => ({ ...prev, [slotKey]: e.target.checked })),}),h('span', null, L('搜索全部供应商', 'All providers'))),h('label', { className: 'dmp-inline', style: { gap: 4, cursor: 'pointer' } },h('input', {type: 'checkbox',checked: mmOnly,
onChange: (e) => setOnlyMultimodal((prev) => ({ ...prev, [slotKey]: e.target.checked })),}),h('span', null, L('仅看多模态', 'Vision only')))),
h('span', { className: 'dmp-sub' }, L(`${filtered.length} / ${scopedList.length}`, `${filtered.length} / ${scopedList.length}`))),
h('div', { className: 'dmp-combo-list' },filtered.length ? filtered.slice(0, 100).map((m) => {const mc = classifyVisionModel(m)
return h('button', {key: m.id,type: 'button',className: 'dmp-combo-item' + (m.id === val ? ' on' : ''),onClick: () => pickModel(m),},h('span', { className: 'dmp-combo-item-main' },h('span', { className: 'dmp-combo-item-name' }, mc?.shortName || m.name || m.id),
h('span', { className: 'dmp-combo-item-id' }, `${m.providerLabel || m.provider} · ${m.id}`)),
mc ? h('span', { className: 'dmp-tag ' + (mc.traitTone || '') }, mc.traitTag) : null,m.multimodal ? h('span', { className: 'dmp-tag ok' }, L('多模态', 'V')) : null,mc?.rateLabel ? h('span', { className: 'dmp-tag' }, mc.rateLabel) : null,mc?.ctxLabel ? h('span', { className: 'dmp-tag' }, mc.ctxLabel) : null)})
: h('div', { className: 'dmp-empty', style: { padding: 10 } }, L('无匹配模型', 'No matching models')))) : null)),h('div', { className: 'dmp-inline', style: { gap: 6 } },h('input', {type: 'text',className: 'dmp-input',style: { flex: 1, fontSize: 12 },
placeholder: L('也可直接填模型别名（如 codearts/glm-5.3-flash）', 'Or enter model alias directly'),value: val,onChange: (e) => {const nextId = e.target.value
updateField(nextId)
const hit = findMeta(nextId)
if (hit?.provider) setSlotProvider((prev) => ({ ...prev, [slotKey]: hit.provider }))},}),h('button', {type: 'button',className: 'dmp-btn sm',disabled: Boolean(testingSlot) || !val,onClick: () => void runTest(slotKey),}, isTesting ? L('测试中…', 'Testing…') : sm.testLabel)))}
if (!cfg || !draft) {return h('div', { className: 'dmp-empty' }, err ? h('div', { className: 'dmp-alert err' }, err) : L('加载视觉桥接配置中…', 'Loading vision bridge config…'))}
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
return h('div', null,h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },h('span', null, L('视觉桥接（Vision Bridge · 主粗细 + 备秒切）', 'Vision Bridge (Coarse/Fine + Instant Fallback)')),runtimeBadge,renderSaveTag({ dirty, busy, savedAt }),
(fastRateHead || deepRateHead || fbRateHead) ? h('span', { className: 'dmp-tag accent' }, L(`粗 ${fastRateHead || '—'} · 细 ${deepRateHead || '—'} → 备 ${fbRateHead || '—'}`, `F ${fastRateHead || '—'} · D ${deepRateHead || '—'} → B ${fbRateHead || '—'}`)) : null,
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void loadAll(selectedPresetId) }, L('刷新模型', 'Refresh models'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap' } },h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: cfg.enabled === true, onClick: () => void updateTopSwitch({ enabled: !cfg.enabled }) }),
h('span', null, L('启用视觉桥接（显示页签与对话框开关）', 'Enable Vision Bridge'))),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: cfg.active !== false, onClick: () => void updateTopSwitch({ active: cfg.active === false }) }),h('span', null, L('开启识图桥接', 'Bridge active'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: cfg.enableTool !== false, onClick: () => void updateTopSwitch({ enableTool: cfg.enableTool === false }) }),h('span', null, L('启用按需追问工具 (dmp_inspect_image)', 'Enable follow-up tool'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: cfg.exposeImageToDsh !== false, onClick: () => void updateTopSwitch({ exposeImageToDsh: cfg.exposeImageToDsh === false }) }),h('span', null, L('向 DSH 放行纯文本模型发图入口', 'Expose image input in DSH')))),
h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap', alignItems: 'center' } },h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: cfg.showChip !== false, onClick: () => void updateTopSwitch({ showChip: cfg.showChip === false }) }),
h('span', null, L('对话框底下显示「识图」', 'Show composer toggle'))),h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },h('span', { className: 'dmp-sub' }, L('对话框开关位置：', 'Composer toggle position:')),h('div', { className: 'dmp-seg-group' },h('button', {type: 'button',
className: 'dmp-seg-btn' + (chipPos === 'right' ? ' on' : ''),disabled: busy,onClick: () => { if (chipPos !== 'right') void updateTopSwitch({ chipPosition: 'right' }) },}, L('输入框右侧', 'Right side')),h('button', {type: 'button',className: 'dmp-seg-btn' + (chipPos === 'left' ? ' on' : ''),disabled: busy,
onClick: () => { if (chipPos !== 'left') void updateTopSwitch({ chipPosition: 'left' }) },}, L('输入框左侧', 'Left side'))))),h('div', { className: 'dmp-note', style: { margin: 0 } },L('主用拆为「粗读（快）」与「细读（慢）」：平时发图优先用粗读快速扫出要点；遇复杂 OCR/代码追问（或 dmp_inspect_image 默认）切到细读精提取；一旦主用报错、限流或超时，备用模型立刻接上并进入短时冷却避免重复浪费。',
'Primary splits into Coarse (fast overview) and Fine (slow precise OCR). If a primary model fails or times out, Fallback takes over immediately and cools down the failing model.')),h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },h('span', { className: 'dmp-sub' }, L('当前预设：', 'Preset:')),
h('select', {className: 'dmp-select',style: { width: 'auto', minWidth: 180 },value: selectedPresetId,disabled: busy,onChange: (e) => switchSelectedPreset(e.target.value),}, (cfg.presets || []).map((p) => h('option', { key: p.id, value: p.id }, p.name))),h('input', {className: 'dmp-input',style: { width: 150 },
placeholder: L('重命名当前预设', 'Rename preset'),value: draft.name || '',onChange: (e) => patchDraft({ name: e.target.value }),}),h('input', {className: 'dmp-input',style: { width: 140 },placeholder: L('新预设名称…', 'New preset name…'),value: newPresetName,onChange: (e) => setNewPresetName(e.target.value),}),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void createPreset() }, L('新建预设', 'New preset')),h('button', { type: 'button', className: 'dmp-btn sm danger', disabled: busy || (cfg.presets || []).length <= 1, onClick: () => void removePreset() }, L('删除预设', 'Delete preset'))),
h('div', { className: 'dmp-cards' },h('div', { className: 'dmp-stat' }, h('b', null, String(multiCount)), h('span', null, L('可选多模态模型', 'Vision models'))),
h('div', { className: 'dmp-stat' }, h('b', null, `${st.fastCalls || 0} / ${st.deepCalls || 0}`), h('span', null, L('粗读 / 细读次数', 'Coarse / Fine calls'))),
h('div', { className: 'dmp-stat' }, h('b', null, String(st.fallbacks || 0)), h('span', null, L('备用接管次数', 'Failovers'))),
h('div', { className: 'dmp-stat' }, h('b', null, `${st.cacheHits || 0} / ${cache.entries || 0}`), h('span', null, L('缓存命中 / 条数', 'Hits / cached')))))),
h('section', { className: 'dmp-section dmp-overflow-visible' },h('div', { className: 'dmp-section-title' },h('span', null, L('视觉模型分配（主用粗细 + 备用秒切）', 'Vision model assignment')),h('span', { className: 'dmp-row-meta' }, L('来自本机网关多模态目录', 'Local gateway catalog')),renderSaveTag({ dirty, busy, savedAt }),
h('span', { className: 'dmp-grow' }),dirty ? h('button', { type: 'button', className: 'dmp-btn sm primary', disabled: busy, onClick: () => void savePreset() }, L('保存配置', 'Save config')) : null,h('button', {type: 'button',className: 'dmp-btn sm',
disabled: busy || (!(draft.primaryFastModel || draft.primaryModel) && !draft.primaryDeepModel),onClick: swapFastDeep,}, L('⇄ 互换粗/细', '⇄ Swap Fast/Deep'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
degraded.length ? h('div', { className: 'dmp-alert warn', style: { margin: 0, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
h('span', null, L(`冷却中（正由备用接管）：${degraded.map((d) => `${d.model} (${d.remainingSec}s)`).join('，')}`, `Cooling down (fallback active): ${degraded.map((d) => `${d.model} (${d.remainingSec}s)`).join(', ')}`)),
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void clearVisionCache() }, L('重置冷却', 'Reset cooldown'))) : null,recs.length ? h('div', null,h('div', { className: 'dmp-orch-rec-head' },
h('div', { className: 'dmp-sub' }, L('一键推荐配对（连点同一卡片或点「换一批」切换候选，点保存生效）', 'Quick recommended triples (click again or Shuffle to cycle)')),recs.some((b) => (b.candidates?.length || 1) > 1) ? h('button', {type: 'button',className: 'dmp-btn sm',disabled: busy,onClick: cycleAllVisionRecs,}, L('换一批', 'Shuffle')) : null),
h('div', { className: 'dmp-orch-rec-bar' },recs.map((bucket) => {const pool = Array.isArray(bucket.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
const curIdx = (recIndices[bucket.key] || 0) % pool.length
const rec = pool[curIdx]
const pairText = L(
`粗：${rec.fastClass?.shortName || rec.fast.id} · 细：${rec.deepClass?.shortName || rec.deep?.id || '—'} → 备：${rec.fallbackClass?.shortName || rec.fallback?.id || '—'}`,
`F: ${rec.fastClass?.shortName || rec.fast.id} · D: ${rec.deepClass?.shortName || rec.deep?.id || '—'} → B: ${rec.fallbackClass?.shortName || rec.fallback?.id || '—'}`,
)
const active = isVisionRecActive(rec)
return h('button', {key: bucket.key,type: 'button',className: 'dmp-orch-rec' + (active ? ' active' : ''),disabled: busy,title: pool.length > 1
? L(`${pairText}\n再次点击切换到下一个推荐 (${curIdx + 1}/${pool.length})`, `${pairText}\nClick again for next pick (${curIdx + 1}/${pool.length})`)
: pairText,onClick: () => onClickVisionRec(bucket),},h('span', { className: 'dmp-orch-rec-top' },h('span', null, rec.title),
pool.length > 1 ? h('span', { className: 'dmp-orch-rec-idx' }, `${curIdx + 1}/${pool.length}`) : null,
h('span', { className: 'dmp-grow' }),h('span', { className: 'dmp-tag ' + (rec.tone || '') }, rec.badge)),h('span', { className: 'dmp-sub', style: { fontSize: 11 } }, rec.desc),h('span', { className: 'dmp-orch-rec-pair' }, pairText))}))) : null,h('div', { className: 'dmp-orch-grid' },
renderModelSlot('fast', L('主 · 粗读（快）', 'Primary · Coarse (Fast)'), L('日常发图第一眼快速概览，低倍率、响应快、短超时。', 'Fast low-rate overview for routine screenshots.')),renderModelSlot('deep', L('主 · 细读（慢）', 'Primary · Fine (Deep)'), L('复杂 OCR、逐字代码/行号/报错与追问工具默认使用。', 'Precise OCR & code extraction for details and follow-ups.'))),
renderModelSlot('fallback', L('备用视觉模型（Fallback · 主用故障立刻接上）', 'Fallback VLM (Instant Failover)'), L('粗读或细读任一报错、限流或超时时立即接管，建议选跨供应商稳定低倍率模型。', 'Takes over immediately if Coarse or Fine fails; prefer another provider.')),testOut ? h('div', { className: 'dmp-alert ' + (testOut.ok ? 'ok' : 'err') },testOut.ok
? L(`${testSlotLabel}测试通过（${testOut.model} · ${testOut.ms}ms）：${String(testOut.answer || '').slice(0, 160)}`, `${testSlotLabel} OK (${testOut.model} · ${testOut.ms}ms): ${String(testOut.answer || '').slice(0, 160)}`)
: L(`${testSlotLabel}测试失败（${testOut.model}${testOut.ms ? ` · ${testOut.ms}ms` : ''}）：${testOut.error || '未知错误'}`, `${testSlotLabel} failed (${testOut.model}): ${testOut.error || 'unknown error'}`)) : null)),
(() => {const rawEngines = Array.isArray(status?.engines) ? status.engines : []
if (!rawEngines.length || !engDraft) return null
const byId = Object.fromEntries(rawEngines.map((e) => [e.id, e]))
const ordered = (Array.isArray(engDraft.engineOrder) && engDraft.engineOrder.length
? engDraft.engineOrder
: rawEngines.map((e) => e.id)).map((id) => byId[id]).filter(Boolean)
const enabledSet = new Set(engDraft.enabledEngines || [])
const groups = [{ key: 'local-free', title: L('第 1 层 · 本机 / 免 Key OCR', 'Layer 1 · Local / Keyless OCR') },{ key: 'self-hosted', title: L('第 2 层 · 自建 / 通用视觉与 OCR 接口', 'Layer 2 · Self-hosted / Generic') },{ key: 'api-key', title: L('第 3 层 · 独立 API Key 视觉 / OCR 提供商', 'Layer 3 · API Key Providers') },]
const renderEngRow = (e) => {const idx = ordered.findIndex((x) => x.id === e.id)
const s = engDraft.engineSettings?.[e.id] || {}
const isOn = enabledSet.has(e.id)
const tag = e.cooldownRemainingSec > 0
? { cls: 'warn', text: L(`冷却 ${e.cooldownRemainingSec}s`, `Cooldown ${e.cooldownRemainingSec}s`) }
: (e.reusedFrom && !e.hasOwnKey
? { cls: 'accent', text: L(`复用 ${e.reusedFrom}`, `Reused ${e.reusedFrom}`) }
: (e.ready ? { cls: 'ok', text: L('已就绪', 'Ready') } : { cls: '', text: e.reason || L('未配置', 'Unconfigured') }))
return h('div', {key: e.id,style: { border: '1px solid var(--dmp-line)', borderRadius: 9, padding: '8px 10px', display: 'grid', gap: 6, background: 'var(--dmp-card)' },},h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
h(Switch, { on: isOn, onClick: () => toggleVisionEngine(e.id) }),h('strong', { style: { fontSize: 12.5 } }, e.label),h('span', { className: 'dmp-tag ' + (e.kind === 'ocr' ? 'accent' : 'ok') }, e.kind === 'ocr' ? 'OCR' : 'VLM'),h('span', { className: 'dmp-tag ' + tag.cls }, tag.text),
h('span', { className: 'dmp-sub', style: { fontSize: 11 } }, e.hint),h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', disabled: idx <= 0, onClick: () => moveVisionEngine(e.id, -1), title: L('上移优先级', 'Move up') }, '↑'),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: idx < 0 || idx >= ordered.length - 1, onClick: () => moveVisionEngine(e.id, 1), title: L('下移优先级', 'Move down') }, '↓'),h('button', {type: 'button',className: 'dmp-btn sm',disabled: Boolean(engTesting) || (!e.ready && !s.apiKey && !s.url),
onClick: () => void runVisionEngineTest(e.id),}, engTesting === e.id ? L('测试中…', 'Testing…') : L('测试', 'Test'))),(e.needsUrl || e.needsModel || e.needsKey || e.optionalKey || e.needsSecret) ? h('div', {style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 6 },},
e.needsUrl ? h('input', {className: 'dmp-input',value: s.url ?? '',
placeholder: e.urlPlaceholder || e.defaultUrl || 'https://...',
onChange: (ev) => patchEngSetting(e.id, { url: ev.target.value }),}) : null,(e.needsModel || e.id === 'win_ocr' || e.id === 'tesseract' || e.id === 'ocr_space' || e.id === 'tencent_ocr') ? h('input', {className: 'dmp-input',value: s.model ?? '',
placeholder: e.modelPlaceholder || (e.defaultModel ? L(`默认：${e.defaultModel}`, `Default: ${e.defaultModel}`) : L('模型名', 'Model ID')),
onChange: (ev) => patchEngSetting(e.id, { model: ev.target.value }),}) : null,(e.needsKey || e.optionalKey) ? h('div', { className: 'dmp-inline', style: { gap: 4 } },h('input', {type: 'password',className: 'dmp-input',style: { flex: 1, minWidth: 0 },value: s.apiKey ?? '',placeholder: s.clearKey
? L('将清除已存 Key（可填新值）', 'Key will be cleared')
: (e.hasOwnKey ? L('已保存 Key（留空保持）', 'Saved (blank keeps)') : (e.reusedFrom ? L(`自动复用 ${e.reusedFrom} Key`, `Reusing ${e.reusedFrom}`) : (e.keyPlaceholder || 'API Key'))),
onChange: (ev) => patchEngSetting(e.id, { apiKey: ev.target.value, clearKey: false }),}),e.hasOwnKey && !s.clearKey ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => patchEngSetting(e.id, { apiKey: '', clearKey: true }) }, L('清', 'Clr')) : null) : null,
e.needsSecret ? h('div', { className: 'dmp-inline', style: { gap: 4 } },h('input', {type: 'password',className: 'dmp-input',style: { flex: 1, minWidth: 0 },value: s.secretKey ?? '',placeholder: s.clearSecret
? L('将清除已存 Secret', 'Secret will be cleared')
: (e.hasSecret ? L('已保存 Secret（留空保持）', 'Saved (blank keeps)') : (e.secretPlaceholder || 'Secret Key')),onChange: (ev) => patchEngSetting(e.id, { secretKey: ev.target.value, clearSecret: false }),}),
e.hasSecret && !s.clearSecret ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => patchEngSetting(e.id, { secretKey: '', clearSecret: true }) }, L('清', 'Clr')) : null) : null) : null)}
return h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },h('span', null, L('分层识图引擎与提供商（第 1 / 2 / 3 层）', 'Layered Vision & OCR Engines (L1 / L2 / L3)')),h('span', { className: 'dmp-grow' }),
h('span', { className: 'dmp-tag ' + (enabledSet.size ? 'ok' : '') }, L(`已开 ${enabledSet.size} / ${ordered.length}`, `${enabledSet.size}/${ordered.length} on`))),
h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },h('div', { className: 'dmp-seg-group' },[['gateway-first', L('主备网关优先（失败转引擎）', 'Gateway → Engines')],
['engines-first', L('分层引擎优先', 'Engines → Gateway')],['engines-only', L('仅分层引擎', 'Engines only')],].map(([k, lbl]) => h('button', {key: k,type: 'button',className: 'dmp-seg-btn' + ((engDraft.engineRoutingMode || 'gateway-first') === k ? ' on' : ''),onClick: () => patchEngDraft({ engineRoutingMode: k }),}, lbl))),
h('span', { className: 'dmp-grow' }),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h(Switch, { on: engDraft.allowPrivateEndpoints === true, onClick: () => patchEngDraft({ allowPrivateEndpoints: !(engDraft.allowPrivateEndpoints === true) }) }),
h('span', null, L('允许第 2 层自建服务使用本机/内网地址', 'Allow local/LAN for L2')))),groups.map((g) => {const items = ordered.filter((e) => e.layer === g.key)
if (!items.length) return null
return h('div', { key: g.key, style: { display: 'grid', gap: 6 } },h('div', { className: 'dmp-sub', style: { fontWeight: 600, fontSize: 11.5 } }, g.title),items.map(renderEngRow))}),engTestOut ? h('div', { className: 'dmp-alert ' + (engTestOut.ok ? 'ok' : 'err') },engTestOut.ok
? L(`引擎 ${engTestOut.label || engTestOut.engine} 测试通过（${engTestOut.ms}ms）：${String(engTestOut.answer || '').slice(0, 160)}`, `${engTestOut.label || engTestOut.engine} OK (${engTestOut.ms}ms): ${String(engTestOut.answer || '').slice(0, 160)}`)
: L(`引擎 ${engTestOut.label || engTestOut.engine} 测试失败：${engTestOut.error || '未知错误'}`, `${engTestOut.label || engTestOut.engine} failed: ${engTestOut.error || 'unknown error'}`)) : null))
})(),h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' }, h('span', null, L('运行参数与缓存', 'Parameters & cache'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
h(Switch, { on: draft.autoDeepOnComplex !== false, onClick: () => patchDraft({ autoDeepOnComplex: draft.autoDeepOnComplex === false }) }),h('span', null, L('复杂 OCR / 逐字代码 / 细节提问自动升为细读（否则先粗读，需要再追问细读）', 'Auto-escalate complex OCR/detail prompts to Fine (Deep)'))),
engDraft ? h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: engDraft.perceptualCache !== false, onClick: () => patchEngDraft({ perceptualCache: engDraft.perceptualCache === false }) }),
h('span', null, L('64-bit 感知哈希（dHash）相似截图零 Token 缓存复用', '64-bit perceptual hash (dHash) near-duplicate cache'))) : null,engDraft ? h('div', { className: 'dmp-inline', style: { gap: 12, flexWrap: 'wrap', alignItems: 'center' } },h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
h(Switch, {on: engDraft.ocrFirstHybrid === true,onClick: () => {if (engDraft.ocrFirstHybrid === true) patchEngDraft({ ocrFirstHybrid: false })
else {const w = getTokenRiskWarning('vision_ocr_hybrid')
setRiskConfirm({ ...w, onConfirm: () => { patchEngDraft({ ocrFirstHybrid: true }); setRiskConfirm(null) } })}},}),h('span', null, L('OCR 优先混合模式（文字截图先走本机 0 Token OCR）', 'OCR-first hybrid (0-token local OCR)'))),engDraft.ocrFirstHybrid === true ? h('input', {
type: 'number', min: 8, max: 500, className: 'dmp-input', style: { width: 92 },title: L('OCR 最少有效字符数', 'Min OCR chars'),value: engDraft.ocrMinChars ?? 24,onChange: (e) => patchEngDraft({ ocrMinChars: Number(e.target.value) || 24 }),}) : null,
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h(Switch, { on: engDraft.compressImages === true, onClick: () => patchEngDraft({ compressImages: !(engDraft.compressImages === true) }) }),h('span', null, L('入站大图自动缩放压缩（省 image token）', 'Compress oversized images'))),
engDraft.compressImages === true ? h('input', {type: 'number', min: 512, max: 4096, className: 'dmp-input', style: { width: 96 },title: L('最大边长像素', 'Max dimension px'),value: engDraft.maxImageDim ?? 1600,onChange: (e) => patchEngDraft({ maxImageDim: Number(e.target.value) || 1600 }),}) : null) : null,
engDraft ? h('div', { className: 'dmp-note', style: { margin: 0 } },L('成本提示：大图缩放按原图 SHA-256 键缓存，不破坏对话前缀；「OCR 优先」对文字/报错截图可做到 0 Token，但图表/颜色/UI 提问若被误走 OCR 反而会引发多轮追问重试（提问含相关词时已自动回退 VLM）。',
'Cost tip: image compression preserves original SHA-256 cache keys. OCR-first is 0-token for text/errors; visual chart/color questions fall back to VLM to avoid retry waste.')) : null,h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 } },
h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('桥接模式', 'Mode')),h('select', {className: 'dmp-select',value: draft.mode || 'auto',onChange: (e) => patchDraft({ mode: e.target.value }),},h('option', { value: 'auto' }, L('自动（仅纯文本桥接，推荐）', 'Auto (text-only only)')),
h('option', { value: 'always' }, L('强制全部桥接（调试）', 'Always bridge all')))),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('多图并发数 (1–6)', 'Max concurrency (1–6)')),h('input', {type: 'number', min: 1, max: 6, className: 'dmp-input',value: draft.maxConcurrency ?? 3,
onChange: (e) => patchDraft({ maxConcurrency: Number(e.target.value) }),})),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('单图最大输出 Token', 'Max output tokens')),h('input', {type: 'number', min: 256, max: 4096, className: 'dmp-input',
value: draft.maxOutputTokens ?? 1024,onChange: (e) => patchDraft({ maxOutputTokens: Number(e.target.value) }),})),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('超时时间（秒）', 'Timeout (sec)')),h('input', {type: 'number', min: 5, max: 120, className: 'dmp-input',
value: Math.round((draft.timeoutMs || 45000) / 1000),onChange: (e) => patchDraft({ timeoutMs: Math.max(5, Math.min(120, Number(e.target.value) || 45)) * 1000 }),}))),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
h('span', { className: 'dmp-sub' }, L('自定义视觉解析提示词（留空使用内置结构化 OCR 提示词）', 'Custom vision prompt (optional)')),h('textarea', {className: 'dmp-textarea', rows: 2,value: draft.customPrompt || '',placeholder: L('留空使用默认高精度 OCR + UI 布局提示词…', 'Leave blank for default structured OCR prompt…'),
onChange: (e) => patchDraft({ customPrompt: e.target.value }),})),err ? h('div', { className: 'dmp-alert err' }, err) : null,msg ? h('div', { className: 'dmp-alert ok' }, msg) : null)),h('div', { className: 'dmp-sticky-save' + (dirty ? ' dirty' : '') },
h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void savePreset() }, busy ? L('保存中…', 'Saving…') : L('保存配置', 'Save config')),h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => void clearVisionCache() }, L('清空识图缓存', 'Clear cache')),
renderSaveTag({ dirty, busy, savedAt }),h('span', { className: 'dmp-sub' }, dirty
? L('修改尚未保存，点击「保存配置」生效', 'Unsaved changes — click Save config to apply')
: L('当前配置已保存生效', 'All changes saved'))),riskConfirm ? h(ConfirmModal, {title: riskConfirm.title,message: riskConfirm.message,confirmText: riskConfirm.confirmText,danger: riskConfirm.danger,onConfirm: riskConfirm.onConfirm,onCancel: () => setRiskConfirm(null),}) : null)}
function computeWebSummaryRecs (models) {const list = Array.isArray(models) ? models : []
if (!list.length) return []
const scored = list
.map((m) => {const r = visionRateNumber(m)
const id = `${m.id || ''} ${m.name || ''}`
const isFast = /(?:^|[-_/.\s])(flash|mini|lite|air|nano|haiku|turbo|small|8b|4b)/i.test(id)
const prov = String(m.provider || '').toLowerCase()
const penalty = prov === 'workbuddy-global' ? 500 : 0
const rateRank = r !== null ? r : 10
return { m, r, isFast, score: penalty + rateRank + (isFast ? -0.05 : 0.2) }})
.sort((a, b) => a.score - b.score || String(a.m.id).localeCompare(String(b.m.id)))
const MAX_POOL = 6
const buildPool = (key, title, tone, baseList, fallbackBadge) => {const pool = []
const seen = new Set()
for (const item of baseList.slice(0, MAX_POOL)) {const primary = item.m
const fallback = (scored.find((x) => x.m.id !== primary.id && x.m.provider !== primary.provider) || scored.find((x) => x.m.id !== primary.id))?.m || null
const k = `${primary.id}|${fallback?.id || ''}`
if (seen.has(k)) continue
seen.add(k)
pool.push({key,title,badge: (primary.creditDisplay || primary.billingDisplay || fallbackBadge),tone,primary,fallback,})}
return pool.length ? { ...pool[0], candidates: pool } : null
}
const out = []
const cheapBucket = buildPool('cheapest', L('最省积分组合', 'Lowest cost'), 'ok', scored, L('推荐', 'Pick'))
if (cheapBucket) out.push(cheapBucket)
const fastList = scored.filter((x) => x.isFast)
if (fastList.length && fastList[0].m.id !== cheapBucket?.primary?.id) {const fastBucket = buildPool('fast', L('轻量高速组合', 'Fast summarizer'), 'accent', fastList, 'Fast')
if (fastBucket) out.push(fastBucket)}
return out
}
function WebBridgeTab () {const [status, setStatus] = useState(null)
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
useEffect(() => {aliveRef.current = true
return () => { aliveRef.current = false }}, [])
const applyServerStatus = useCallback((res) => {setStatus(res)
if (res?.config) setDraft({ ...res.config })}, [])
const loadAll = useCallback(async () => {const seq = ++seqRef.current
setErr('')
try {const [stRes, modRes] = await Promise.all([api('GET', '/web-bridge/config'),api('GET', '/web-bridge/models').catch(() => ({ models: [] })),])
if (!aliveRef.current || seq !== seqRef.current) return
applyServerStatus(stRes)
setModels(Array.isArray(modRes?.models) ? modRes.models : [])
setKeyDrafts({})
setClearKeys({})
setDirty(false)} catch (e) {if (!aliveRef.current || seq !== seqRef.current) return
setErr(e?.message || L('加载联网搜索配置失败', 'Failed to load web search config'))}}, [applyServerStatus])
useEffect(() => { void loadAll() }, [loadAll])
const patchDraft = (partial) => {setDraft((prev) => ({ ...(prev || {}), ...partial }))
setDirty(true)
setMsg('')}
const updateTopSwitch = async (patch) => {setBusy(true); setErr(''); setMsg('')
try {const res = await api('POST', '/web-bridge/config', patch)
if (!aliveRef.current) return
setStatus(res)
setDraft((prev) => ({ ...(prev || {}), ...patch }))
setSavedAt(Date.now())
if ('enabled' in patch && window.__dmpSetWebEnabled) window.__dmpSetWebEnabled(patch.enabled)
else notifyWebChanged(res?.config?.enabled === true)} catch (e) {if (aliveRef.current) setErr(e?.message || L('更新开关失败', 'Failed to update toggle'))} finally {if (aliveRef.current) setBusy(false)}}
const saveAll = async () => {if (!draft) return
setBusy(true); setErr(''); setMsg('')
try {const apiKeys = {}
for (const [k, v] of Object.entries(keyDrafts)) {if (typeof v === 'string' && v.trim()) apiKeys[k] = v.trim()}
const toClear = Object.keys(clearKeys).filter((k) => clearKeys[k])
const payload = {...draft,...(Object.keys(apiKeys).length ? { apiKeys } : {}),...(toClear.length ? { clearKeys: toClear } : {}),}
const res = await api('POST', '/web-bridge/config', payload)
if (!aliveRef.current) return
applyServerStatus(res)
setKeyDrafts({})
setClearKeys({})
setDirty(false)
setSavedAt(Date.now())
notifyWebChanged(res?.config?.enabled === true)
setMsg(L('已保存联网搜索配置。', 'Web search config saved.'))} catch (e) {if (aliveRef.current) setErr(e?.message || L('保存联网搜索配置失败', 'Failed to save web search config'))} finally {if (aliveRef.current) setBusy(false)}}
const clearCache = async () => {setBusy(true); setErr(''); setMsg('')
try {const res = await api('POST', '/web-bridge/cache/clear', {})
if (!aliveRef.current) return
setStatus(res)
setMsg(L('已清空搜索/抓取缓存并重置引擎与摘要模型冷却。', 'Caches and cooldowns cleared.'))} catch (e) {if (aliveRef.current) setErr(e?.message || L('清空缓存失败', 'Failed to clear cache'))} finally {if (aliveRef.current) setBusy(false)}}
const runTestSearch = async () => {setTesting('search'); setErr(''); setSearchOut(null)
try {const res = await api('POST', '/web-bridge/test-search', { query: testQuery, platform: testPlatform })
if (aliveRef.current) setSearchOut(res)} catch (e) {if (aliveRef.current) setSearchOut({ ok: false, error: e?.message || L('测试搜索异常', 'Search test error') })} finally {if (aliveRef.current) setTesting('')}}
const runTestFetch = async () => {setTesting('fetch'); setErr(''); setFetchOut(null)
try {const res = await api('POST', '/web-bridge/test-fetch', { url: testUrl, query: testFocus })
if (aliveRef.current) setFetchOut(res)} catch (e) {if (aliveRef.current) setFetchOut({ ok: false, error: e?.message || L('测试抓取异常', 'Fetch test error') })} finally {if (aliveRef.current) setTesting('')}}
const moveEngine = (idx, delta) => {const order = [...(draft?.engineOrder || [])]
const target = idx + delta
if (target < 0 || target >= order.length) return
const tmp = order[idx]
order[idx] = order[target]
order[target] = tmp
patchDraft({ engineOrder: order })}
const toggleEngine = (id) => {const cur = new Set(draft?.enabledEngines || [])
if (cur.has(id)) cur.delete(id)
else cur.add(id)
patchDraft({ enabledEngines: [...cur] })}
const isWebRecActive = (rec) => !!(rec?.primary &&
(draft?.summaryPrimaryModel || '') === rec.primary.id &&
(draft?.summaryFallbackModel || '') === (rec.fallback ? rec.fallback.id : ''))
const onClickWebRec = (bucket) => {const pool = Array.isArray(bucket?.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
const curIdx = (recIndices[bucket.key] || 0) % pool.length
const nextIdx = (pool.length > 1 && isWebRecActive(pool[curIdx])) ? (curIdx + 1) % pool.length : curIdx
const rec = pool[nextIdx]
if (nextIdx !== curIdx) setRecIndices((prev) => ({ ...prev, [bucket.key]: nextIdx }))
patchDraft({summaryPrimaryModel: rec.primary.id,summaryFallbackModel: rec.fallback ? rec.fallback.id : '',})
const suffix = pool.length > 1 ? ` (${nextIdx + 1}/${pool.length})` : ''
setMsg(L(`已填入「${rec.title}」${suffix}，点击下方「保存配置」生效。`, `Applied "${rec.title}"${suffix}. Click Save config.`))
}
const cycleAllWebRecs = () => {setRecIndices((prev) => {const next = { ...prev }
for (const bucket of recs) {const len = Array.isArray(bucket?.candidates) ? bucket.candidates.length : 1
if (len > 1) next[bucket.key] = ((prev[bucket.key] || 0) + 1) % len
}
return next
})}
const recs = useMemo(() => computeWebSummaryRecs(models), [models])
const filteredModels = useMemo(() => {const q = modelFilter.trim().toLowerCase()
const base = q
? models.filter((m) => `${m.id} ${m.name} ${m.providerLabel}`.toLowerCase().includes(q))
: models
return base.slice(0, 120)}, [models, modelFilter])
if (!status || !draft) {return h('div', { className: 'dmp-empty' }, err ? h('div', { className: 'dmp-alert err' }, err) : L('加载联网搜索配置中…', 'Loading web search config…'))}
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
const renderModelOption = (m) => {const rate = m.creditDisplay || m.billingDisplay || ''
const ctx = m.contextWindow > 0 ? fmtCtx(m.contextWindow) : ''
return h('option', { key: m.id, value: m.id }, `${m.providerLabel || m.provider} · ${stripVisionProviderPrefix(m.name || m.id, m.providerLabel)}${rate ? ` · ${rate}` : ''}${ctx ? ` · ${ctx}` : ''}`)
}
const renderEngineRow = (id) => {const idx = orderedIds.indexOf(id)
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
return h('div', { key: id, style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '6px 8px', border: '1px solid var(--dsh-border, #e5e7eb)', borderRadius: 8 } },h(Switch, { on: enabled, onClick: () => toggleEngine(id) }),h('span', { style: { minWidth: 155, fontWeight: 500 } }, info.label),
badge,info.needsUrl
? h('input', {className: 'dmp-input',style: { flex: 1, minWidth: 200 },placeholder: id === 'whoogle'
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
: (id === 'fourget' ? (draft.fourgetUrl || '') : (draft.searxngUrl || ''))),onChange: (e) => patchDraft(id === 'whoogle'
? { whoogleUrl: e.target.value }
: (id === 'librex'
? { librexUrl: e.target.value }
: (id === 'fourget' ? { fourgetUrl: e.target.value } : { searxngUrl: e.target.value }))),})
: info.needsMcp
? h(React.Fragment, null,h('input', {className: 'dmp-input',style: { flex: 2, minWidth: 180 },
placeholder: 'https://mcp.example.com/mcp',
value: id === 'custom_mcp_3'
? (draft.customMcp3Url || '')
: (id === 'custom_mcp_2' ? (draft.customMcp2Url || '') : (draft.customMcpUrl || '')),onChange: (e) => patchDraft(id === 'custom_mcp_3'
? { customMcp3Url: e.target.value }
: (id === 'custom_mcp_2' ? { customMcp2Url: e.target.value } : { customMcpUrl: e.target.value })),}),h('input', {className: 'dmp-input',style: { width: 115 },placeholder: L('工具名 search', 'tool name'),value: id === 'custom_mcp_3'
? (draft.customMcp3Tool || '')
: (id === 'custom_mcp_2' ? (draft.customMcp2Tool || '') : (draft.customMcpTool || '')),onChange: (e) => patchDraft(id === 'custom_mcp_3'
? { customMcp3Tool: e.target.value }
: (id === 'custom_mcp_2' ? { customMcp2Tool: e.target.value } : { customMcpTool: e.target.value })),}),h('input', {className: 'dmp-input',type: 'password',style: { width: 130 },placeholder: L('Bearer Token（可选）', 'Token (optional)'),value: keyDrafts[id] || '',onChange: (e) => {
setKeyDrafts((prev) => ({ ...prev, [id]: e.target.value }))
setClearKeys((prev) => ({ ...prev, [id]: false }))
setDirty(true)},}))
: h('input', {className: 'dmp-input',type: 'password',style: { flex: 1, minWidth: 180 },placeholder: info.keyHint
? L(`留空保持当前（${info.keyHint}）`, `Keep current (${info.keyHint})`)
: (info.docsHint || L('填写 API Key（可选）', 'API key (optional)')),value: keyDrafts[id] || '',onChange: (e) => {setKeyDrafts((prev) => ({ ...prev, [id]: e.target.value }))
setClearKeys((prev) => ({ ...prev, [id]: false }))
setDirty(true)},}),info.source === 'override' ? h('button', {type: 'button',className: 'dmp-btn sm',onClick: () => {setClearKeys((prev) => ({ ...prev, [id]: !prev[id] }))
setKeyDrafts((prev) => ({ ...prev, [id]: '' }))
setDirty(true)},}, willClear ? L('撤销清除', 'Undo') : L('清除 Key', 'Clear')) : null,h('button', { type: 'button', className: 'dmp-btn sm', disabled: idx <= 0, onClick: () => moveEngine(idx, -1) }, '↑'),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: idx < 0 || idx >= orderedIds.length - 1, onClick: () => moveEngine(idx, 1) }, '↓'))}
const layerGroups = [['keyless-web', L('第 1 层 · 免 Key 网页引擎（开箱主力，遇验证码自动冷却）', 'Layer 1 · Keyless Web HTML (out of the box)')],['open-api', L('第 2 层 · 官方免 Key 开放 API（最稳、支持 platform 定向检索）', 'Layer 2 · Official Keyless APIs (platform search)')],
['meta-mcp', L('第 3 层 · 元搜索 / 免费公开 MCP 通道', 'Layer 3 · Metasearch / Public MCP')],['api-key', L('第 4 层 · BYOK 商业 API（填 Key 默认优先于免 Key 层）', 'Layer 4 · BYOK Commercial APIs (auto-prioritized)')],]
return h('div', { style: { paddingBottom: 16 } },h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },h('span', null, L('联网搜索（Web Search · 4 层多引擎 + 省积分摘要）', 'Web Search (4-Layer Multi-Engine + Credit-Saving)')),runtimeBadge,renderSaveTag({ dirty, busy, savedAt }),
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void loadAll() }, L('刷新状态', 'Refresh'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap' } },
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: cfg.enabled === true, onClick: () => void updateTopSwitch({ enabled: !cfg.enabled }) }),h('span', null, L('启用联网搜索（显示页签与对话框开关）', 'Enable Web Search'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: cfg.active !== false, onClick: () => void updateTopSwitch({ active: cfg.active === false }) }),h('span', null, L('开启联网搜索/抓取', 'Active'))),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
h(Switch, { on: cfg.registerCtxWeb !== false, onClick: () => void updateTopSwitch({ registerCtxWeb: cfg.registerCtxWeb === false }) }),h('span', null, L('注册 ctx.web 原生 Provider', 'Register ctx.web provider'))),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },
h(Switch, { on: cfg.enableTools !== false, onClick: () => void updateTopSwitch({ enableTools: cfg.enableTools === false }) }),h('span', null, L('挂载工具 (dmp_web_search / dmp_web_fetch)', 'Enable read-only tools')))),h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap', alignItems: 'center' } },
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: cfg.showChip !== false, onClick: () => void updateTopSwitch({ showChip: cfg.showChip === false }) }),h('span', null, L('对话框底下显示「搜索」', 'Show composer toggle'))),
h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },h('span', { className: 'dmp-sub' }, L('对话框开关位置：', 'Composer toggle position:')),h('div', { className: 'dmp-seg-group' },h('button', {type: 'button',className: 'dmp-seg-btn' + (chipPos === 'right' ? ' on' : ''),disabled: busy,
onClick: () => { if (chipPos !== 'right') void updateTopSwitch({ chipPosition: 'right' }) },}, L('输入框右侧', 'Right side')),h('button', {type: 'button',className: 'dmp-seg-btn' + (chipPos === 'left' ? ' on' : ''),disabled: busy,onClick: () => { if (chipPos !== 'left') void updateTopSwitch({ chipPosition: 'left' }) },
}, L('输入框左侧', 'Left side'))))),h('div', { className: 'dmp-note', style: { margin: 0 } },
L('已内置 4 层 77 个搜索引擎（开箱默认只开少数主力保持快速：Bing / DuckDuckGo / Exa 公开 MCP / Wikipedia / GitHub + 已填 Key 自动优先）：第 1 层 18 个免 Key 网页引擎；第 2 层 37 个官方开放 API（全部默认关但随时可经 platform 定向直达）；第 3 层 8 个元搜索/MCP；第 4 层 14 个 BYOK 商业 API。抓网页逐跳防 SSRF，长网页可交低倍率模型压缩省积分。',
'4 layers / 77 engines (lean default chain: Bing, DDG, Exa MCP, Wikipedia, GitHub + auto-prioritized BYOK keys): L1 18 keyless web engines; L2 37 official JSON/Atom APIs (off by default, directly callable via platform); L3 8 meta-search/MCP slots; L4 14 BYOK APIs. SSRF-guarded fetch + low-cost summarizer.')),
h('div', { className: 'dmp-cards' },
h('div', { className: 'dmp-stat' }, h('b', null, `${status.readyEngines || 0} / ${engines.length}`), h('span', null, L('就绪搜索引擎', 'Ready engines'))),
h('div', { className: 'dmp-stat' }, h('b', null, `${st.searchCalls || 0} / ${st.fetchCalls || 0}`), h('span', null, L('搜索 / 抓取次数', 'Search / Fetch'))),
h('div', { className: 'dmp-stat' }, h('b', null, `${(st.searchCacheHits || 0) + (st.fetchCacheHits || 0)} / ${(cache.searchEntries || 0) + (cache.fetchEntries || 0)}`), h('span', null, L('缓存命中 / 条目', 'Hits / cached'))),
h('div', { className: 'dmp-stat' }, h('b', null, st.savedCharsTotal > 0 ? `${st.savedRatio || 0}%` : '—'), h('span', null, st.savedCharsTotal > 0 ? L(`累计省 ${st.savedCharsTotal} 字`, `Saved ${st.savedCharsTotal} chars`) : L('省积分压缩率', 'Credit savings')))))),
(degEng.length || degMod.length) ? h('div', { className: 'dmp-alert warn', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },h('span', null, L(
`冷却中：${[...degEng.map((d) => `引擎 ${d.id} (${d.remainingSec}s)`), ...degMod.map((d) => `模型 ${d.id} (${d.remainingSec}s)`)].join('，')}`,
`Cooling down: ${[...degEng.map((d) => `engine ${d.id} (${d.remainingSec}s)`), ...degMod.map((d) => `model ${d.id} (${d.remainingSec}s)`)].join(', ')}`,
)),h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void clearCache() }, L('重置冷却', 'Reset cooldown'))) : null,h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },
h('span', null, L('搜索引擎（4 层多引擎 · 开箱即用 + Key 复用）', 'Search engines (4 layers · keyless + BYOK)')),h('span', { className: 'dmp-grow' }),h('div', { className: 'dmp-seg-group' },h('button', {type: 'button',className: 'dmp-seg-btn' + (draft.searchMode === 'failover' ? ' on' : ''),
onClick: () => patchDraft({ searchMode: 'failover' }),}, L('优先回退', 'Failover')),h('button', {type: 'button',className: 'dmp-seg-btn' + (draft.searchMode === 'fanout' ? ' on' : ''),onClick: () => patchDraft({ searchMode: 'fanout' }),}, L('并发 RRF 融合', 'Fan-out RRF')))),
h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: draft.preferApiKeys !== false, onClick: () => patchDraft({ preferApiKeys: draft.preferApiKeys === false }) }),
h('span', { className: 'dmp-sub' }, L('自动优先顺序：BYOK 商业 API → 元搜索/公开 MCP → 免 Key 网页 → 官方开放 API（关闭后严格按上下排序）', 'Auto-prioritize API keys > MCP/SearXNG > Keyless web > Open APIs'))),layerGroups.map(([tierKey, title]) => {const ids = orderedIds.filter((id) => (engineMap[id]?.tier || 'api-key') === tierKey)
if (!ids.length) return null
return h('div', { key: tierKey, style: { display: 'grid', gap: 6 } },h('div', { className: 'dmp-sub', style: { fontWeight: 600, marginTop: 4 } }, title),ids.map(renderEngineRow))}),h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap', marginTop: 4 } },
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: draft.allowPrivateSearxng === true, onClick: () => patchDraft({ allowPrivateSearxng: !draft.allowPrivateSearxng }) }),h('span', { className: 'dmp-sub' }, L('允许 SearXNG 使用内网地址', 'Allow local SearXNG URL'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: draft.allowPrivateMcp === true, onClick: () => patchDraft({ allowPrivateMcp: !draft.allowPrivateMcp }) }),h('span', { className: 'dmp-sub' }, L('允许自定义 MCP 使用内网地址', 'Allow local custom MCP URL'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer' } },h(Switch, { on: draft.useJinaFallback === true, onClick: () => patchDraft({ useJinaFallback: !draft.useJinaFallback }) }),
h('span', { className: 'dmp-sub' }, L('直连失败或 JS 空壳页回退 Jina Reader（抓取始终禁内网）', 'Fallback to Jina Reader on failure/SPA')))),h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap', marginTop: 6 } },
h('select', { className: 'dmp-select', style: { width: 'auto', minWidth: 120 }, value: testPlatform, onChange: (e) => setTestPlatform(e.target.value) },h('option', { value: 'general' }, L('通用多引擎', 'General')),h('option', { value: 'wikipedia' }, 'Wikipedia'),h('option', { value: 'wiktionary' }, 'Wiktionary'),
h('option', { value: 'github' }, 'GitHub'),h('option', { value: 'gitee' }, 'Gitee'),h('option', { value: 'gitlab' }, 'GitLab'),h('option', { value: 'codeberg' }, 'Codeberg'),h('option', { value: 'bilibili' }, L('B站视频', 'Bilibili')),h('option', { value: 'bilibili_article' }, L('B站专栏', 'Bilibili Article')),
h('option', { value: 'huggingface' }, 'HuggingFace'),h('option', { value: 'hf_datasets' }, 'HF Datasets'),h('option', { value: 'mdn' }, 'MDN'),h('option', { value: 'wikidata' }, 'Wikidata'),h('option', { value: 'stackoverflow' }, 'StackOverflow'),h('option', { value: 'askubuntu' }, 'AskUbuntu'),
h('option', { value: 'mathoverflow' }, 'MathOverflow'),h('option', { value: 'hn' }, 'Hacker News'),h('option', { value: 'devto' }, 'DEV.to'),h('option', { value: 'npm' }, 'npm'),h('option', { value: 'pypi' }, 'PyPI'),h('option', { value: 'nuget' }, 'NuGet'),h('option', { value: 'crates' }, 'Crates.io'),
h('option', { value: 'pub_dev' }, 'pub.dev'),h('option', { value: 'hex' }, 'Hex.pm'),h('option', { value: 'rubygems' }, 'RubyGems'),h('option', { value: 'dockerhub' }, 'Docker Hub'),h('option', { value: 'maven' }, 'Maven'),h('option', { value: 'packagist' }, 'Packagist'),
h('option', { value: 'openlibrary' }, 'Open Library'),h('option', { value: 'arxiv' }, 'arXiv'),h('option', { value: 'openalex' }, 'OpenAlex'),h('option', { value: 'crossref' }, 'Crossref'),h('option', { value: 'semanticscholar' }, 'Semantic Scholar'),h('option', { value: 'pubmed' }, 'PubMed'),
h('option', { value: 'dblp' }, 'DBLP'),h('option', { value: 'europepmc' }, 'Europe PMC'),h('option', { value: 'doaj' }, 'DOAJ'),h('option', { value: 'internet_archive' }, 'Internet Archive')),
h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 180 }, value: testQuery, placeholder: L('输入测试搜索词…', 'Test search query…'), onChange: (e) => setTestQuery(e.target.value) }),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: testing === 'search' || !testQuery.trim(), onClick: () => void runTestSearch() }, testing === 'search' ? L('搜索中…', 'Searching…') : L('测试搜索', 'Test search'))),
searchOut ? h('div', { className: 'dmp-alert ' + (searchOut.ok ? 'ok' : 'err'), style: { margin: 0 } },searchOut.ok
? h('div', null,
h('div', { style: { fontWeight: 500, marginBottom: 4 } }, L(`成功（${(searchOut.enginesUsed || []).join('+')} · ${searchOut.results?.length || 0} 条 · ${searchOut.ms || 0}ms）`, `OK (${(searchOut.enginesUsed || []).join('+')} · ${searchOut.results?.length || 0} results · ${searchOut.ms || 0}ms)`)),
(searchOut.results || []).slice(0, 3).map((r, i) => h('div', { key: i, style: { fontSize: 12, marginTop: 2 } }, `${i + 1}. ${r.title} — ${r.url}`)))
: String(searchOut.error || L('搜索失败', 'Search failed'))) : null,h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap', marginTop: 4 } },
h('input', { className: 'dmp-input', style: { flex: 2, minWidth: 180 }, value: testUrl, placeholder: 'https://example.com', onChange: (e) => setTestUrl(e.target.value) }),
h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 140 }, value: testFocus, placeholder: L('关注问题（可选）', 'Focus query (optional)'), onChange: (e) => setTestFocus(e.target.value) }),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: testing === 'fetch' || !testUrl.trim(), onClick: () => void runTestFetch() }, testing === 'fetch' ? L('抓取中…', 'Fetching…') : L('测试抓取', 'Test fetch'))),fetchOut ? h('div', { className: 'dmp-alert ' + (fetchOut.ok ? 'ok' : 'err'), style: { margin: 0 } },
fetchOut.ok
? h('div', null,h('div', { style: { fontWeight: 500, marginBottom: 4 } },
L(`抓取成功（${fetchOut.source || 'direct'} · 原文 ${fetchOut.rawChars || 0} 字 → 输出 ${fetchOut.outputChars || 0} 字${fetchOut.summarized ? ` · 摘要模型 ${fetchOut.summaryModel}` : ''} · ${fetchOut.ms || 0}ms）`,
`OK (${fetchOut.source || 'direct'} · ${fetchOut.rawChars || 0} → ${fetchOut.outputChars || 0} chars${fetchOut.summarized ? ` · ${fetchOut.summaryModel}` : ''} · ${fetchOut.ms || 0}ms)`)),
h('div', { style: { fontSize: 12, whiteSpace: 'pre-wrap', maxHeight: 140, overflow: 'auto' } }, String(fetchOut.content || '').slice(0, 600)))
: String(fetchOut.error || L('抓取失败', 'Fetch failed'))) : null)),h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },h('span', null, L('省积分摘要模型（把长网页压短再喂主模型）', 'Credit-saving summarizer (condense long pages)')),h('span', { className: 'dmp-grow' }),h('div', { className: 'dmp-seg-group' },
h('button', { type: 'button', className: 'dmp-seg-btn' + (draft.summaryMode === 'auto' ? ' on' : ''), onClick: () => patchDraft({ summaryMode: 'auto' }) }, L('超阈值自动压缩', 'Auto')),
h('button', { type: 'button', className: 'dmp-seg-btn' + (draft.summaryMode === 'always' ? ' on' : ''), onClick: () => patchDraft({ summaryMode: 'always' }) }, L('始终压缩', 'Always')),
h('button', { type: 'button', className: 'dmp-seg-btn' + (draft.summaryMode === 'off' ? ' on' : ''), onClick: () => patchDraft({ summaryMode: 'off' }) }, L('仅原文', 'Raw only')))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },recs.length ? h('div', null,
h('div', { className: 'dmp-orch-rec-head' },h('div', { className: 'dmp-sub' }, L('摘要模型推荐（连点同一卡片或点「换一批」切换，点保存生效）', 'Summarizer recommendations (click again or Shuffle to cycle)')),recs.some((b) => (b.candidates?.length || 1) > 1) ? h('button', {type: 'button',className: 'dmp-btn sm',disabled: busy,
onClick: cycleAllWebRecs,}, L('换一批', 'Shuffle')) : null),h('div', { className: 'dmp-orch-rec-bar' },recs.map((bucket) => {const pool = Array.isArray(bucket.candidates) && bucket.candidates.length ? bucket.candidates : [bucket]
const curIdx = (recIndices[bucket.key] || 0) % pool.length
const rec = pool[curIdx]
const pairText = `主：${stripVisionProviderPrefix(rec.primary.name || rec.primary.id, rec.primary.providerLabel)} → 备：${rec.fallback ? stripVisionProviderPrefix(rec.fallback.name || rec.fallback.id, rec.fallback.providerLabel) : '—'}`
const active = isWebRecActive(rec)
return h('button', {key: bucket.key,type: 'button',className: 'dmp-orch-rec' + (active ? ' active' : ''),disabled: busy,title: pool.length > 1
? L(`${pairText}\n再次点击切换到下一个推荐 (${curIdx + 1}/${pool.length})`, `${pairText}\nClick again for next pick (${curIdx + 1}/${pool.length})`)
: pairText,onClick: () => onClickWebRec(bucket),},h('span', { className: 'dmp-orch-rec-top' },h('span', null, rec.title),
pool.length > 1 ? h('span', { className: 'dmp-orch-rec-idx' }, `${curIdx + 1}/${pool.length}`) : null,
h('span', { className: 'dmp-grow' }),h('span', { className: 'dmp-tag ' + (rec.tone || '') }, rec.badge)),h('span', { className: 'dmp-orch-rec-pair' }, pairText))}))) : null,h('input', {className: 'dmp-input',placeholder: L('筛选模型名或供应商（可选）…', 'Filter models or providers…'),value: modelFilter,
onChange: (e) => setModelFilter(e.target.value),}),h('div', { className: 'dmp-orch-grid' },h('label', { style: { display: 'grid', gap: 4 } },h('span', { className: 'dmp-sub' }, L('主摘要模型（推荐低倍率/免费模型）', 'Primary summarizer (low-cost)')),
h('select', { className: 'dmp-select', value: draft.summaryPrimaryModel || '', onChange: (e) => patchDraft({ summaryPrimaryModel: e.target.value }) },h('option', { value: '' }, L('— 不使用摘要模型 —', '— Disabled —')),
draft.summaryPrimaryModel && !filteredModels.some((m) => m.id === draft.summaryPrimaryModel) ? h('option', { value: draft.summaryPrimaryModel }, draft.summaryPrimaryModel) : null,filteredModels.map(renderModelOption))),h('label', { style: { display: 'grid', gap: 4 } },
h('span', { className: 'dmp-sub' }, L('备用摘要模型（主用报错时自动接管）', 'Fallback summarizer')),h('select', { className: 'dmp-select', value: draft.summaryFallbackModel || '', onChange: (e) => patchDraft({ summaryFallbackModel: e.target.value }) },h('option', { value: '' }, L('— 无备用 —', '— None —')),
draft.summaryFallbackModel && !filteredModels.some((m) => m.id === draft.summaryFallbackModel) ? h('option', { value: draft.summaryFallbackModel }, draft.summaryFallbackModel) : null,filteredModels.map(renderModelOption)))),
h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 } },h('label', { style: { display: 'grid', gap: 4 } },h('span', { className: 'dmp-sub' }, L('自动压缩阈值（字）', 'Summary threshold (chars)')),
h('input', { className: 'dmp-input', type: 'number', min: 500, max: 30000, value: draft.summaryThresholdChars ?? 3500, onChange: (e) => patchDraft({ summaryThresholdChars: Number(e.target.value) || 3500 }) })),h('label', { style: { display: 'grid', gap: 4 } },
h('span', { className: 'dmp-sub' }, L('摘要最大 Token', 'Summary max tokens')),h('input', { className: 'dmp-input', type: 'number', min: 200, max: 4096, value: draft.summaryMaxOutputTokens ?? 900, onChange: (e) => patchDraft({ summaryMaxOutputTokens: Number(e.target.value) || 900 }) })),
h('label', { style: { display: 'grid', gap: 4 } },h('span', { className: 'dmp-sub' }, L('原文裁剪上限（字）', 'Max raw chars')),h('input', { className: 'dmp-input', type: 'number', min: 1500, max: 50000, value: draft.maxRawChars ?? 12000, onChange: (e) => patchDraft({ maxRawChars: Number(e.target.value) || 12000 }) })),
h('label', { style: { display: 'grid', gap: 4 } },h('span', { className: 'dmp-sub' }, L('默认搜索条数（1–15）', 'Max results (1–15)')),h('input', { className: 'dmp-input', type: 'number', min: 1, max: 15, value: draft.maxResults ?? 6, onChange: (e) => patchDraft({ maxResults: Number(e.target.value) || 6 }) })),
h('label', { style: { display: 'grid', gap: 4 } },h('span', { className: 'dmp-sub' }, L('本地预压缩上限（字）', 'Precompress max chars')),
h('input', { className: 'dmp-input', type: 'number', min: 1200, max: 30000, value: draft.precompressMaxChars ?? 6000, onChange: (e) => patchDraft({ precompressMaxChars: Number(e.target.value) || 6000 }) }))),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
h(Switch, { on: draft.extractivePrecompress !== false, onClick: () => patchDraft({ extractivePrecompress: draft.extractivePrecompress === false }) }),h('span', null, L('启用本地 BM25 段落预压缩（送摘要模型前先砍掉 60%–80% 无关段落；批量 urls 支持合并一次摘要）', 'Local BM25 pre-compression before summarizer (plus batch urls single-summary)'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h(Switch, { on: draft.parallelRrf !== false, onClick: () => patchDraft({ parallelRrf: draft.parallelRrf === false }) }),h('span', null, L('多引擎并发 RRF 倒数排名融合去重', 'Parallel multi-engine RRF rank fusion'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h(Switch, { on: draft.preferLlmsTxt === true, onClick: () => patchDraft({ preferLlmsTxt: draft.preferLlmsTxt !== true }) }),
h('span', null, L('文档站优先探测 /llms.txt 纯净 Markdown（省 ~70% 阅读 Token）', 'Probe /llms.txt on doc roots (saves ~70% tokens)'))),h('div', { className: 'dmp-note', style: { margin: 0 } },L('成本说明：本项「零缓存反噬」——网页是在进聊天记录之前先在本地压缩、再送摘要模型的，绝不会修改已有对话前缀缓存。仅当你需要保留整页原样代码/表格时再关闭。',
'Cost note: zero KV-cache break risk — pages are compressed locally before entering summary or chat history.')),err ? h('div', { className: 'dmp-alert err' }, err) : null,msg ? h('div', { className: 'dmp-alert ok' }, msg) : null)),
h('div', { className: 'dmp-sticky-save' + (dirty ? ' dirty' : ''), style: { marginTop: 18 } },h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void saveAll() }, busy ? L('保存中…', 'Saving…') : L('保存配置', 'Save config')),
h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => void clearCache() }, L('清空缓存与冷却', 'Clear cache & cooldowns')),renderSaveTag({ dirty, busy, savedAt }),h('span', { className: 'dmp-sub' }, dirty
? L('修改尚未保存，点击「保存配置」生效', 'Unsaved changes — click Save config to apply')
: L('当前配置已保存生效', 'All changes saved'))))}
function TokenSaverTab () {const [status, setStatus] = useState(null)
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
useEffect(() => {aliveRef.current = true
return () => { aliveRef.current = false }}, [])
const glossary = useMemo(() => getTokenSaverGlossary(), [])
const occMeta = useMemo(() => ({tools: { label: L('工具 Schema', 'Tools schema'), color: '#3b82f6' },toolOutputs: { label: L('工具返回日志', 'Tool outputs'), color: '#f59e0b' },history: { label: L('历史对话', 'Dialogue history'), color: '#10b981' },system: { label: L('系统规则', 'System prompt'), color: '#8b5cf6' },
images: { label: L('图片输入', 'Images'), color: '#ec4899' },}), [])
const cancelCloseTip = useCallback(() => {if (tipTimerRef.current) { clearTimeout(tipTimerRef.current); tipTimerRef.current = null }}, [])
const computeTipPos = (el) => {const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1024
const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 768
const rect = el && typeof el.getBoundingClientRect === 'function'
? el.getBoundingClientRect()
: { left: 24, top: 80, bottom: 100 }
const width = Math.min(340, vw - 24)
const left = Math.max(12, Math.min(rect.left, vw - width - 12))
if (rect.bottom + 210 < vh) return { left, top: Math.max(12, rect.bottom + 8), bottom: 'auto' }
return { left, top: 'auto', bottom: Math.max(12, vh - rect.top + 8) }}
const openTermTip = useCallback((key, el, pinned = false) => {if (!glossary[key]) return
cancelCloseTip()
const pos = computeTipPos(el)
setTipState((prev) => {if (!pinned && prev?.pinned && prev.key !== key) return prev
return { key, pinned: pinned || (prev?.pinned && prev.key === key) || false, ...pos }})}, [glossary, cancelCloseTip])
const scheduleCloseTip = useCallback(() => {cancelCloseTip()
tipTimerRef.current = setTimeout(() => {tipTimerRef.current = null
setTipState((prev) => (prev && !prev.pinned ? null : prev))}, 160)}, [cancelCloseTip])
const togglePinTip = useCallback((key, el, e) => {if (e) { e.preventDefault?.(); e.stopPropagation?.() }
if (!glossary[key]) return
cancelCloseTip()
const pos = computeTipPos(el)
setTipState((prev) => (prev && prev.pinned && prev.key === key ? null : { key, pinned: true, ...pos }))}, [glossary, cancelCloseTip])
useEffect(() => () => cancelCloseTip(), [cancelCloseTip])
useEffect(() => {if (!tipState) return undefined
const onDoc = (e) => {const t = e?.target
if (tipCardRef.current && typeof tipCardRef.current.contains === 'function' && tipCardRef.current.contains(t)) return
if (t && typeof t.closest === 'function' && (t.closest('.dmp-term') || t.closest('.dmp-term-q'))) return
setTipState(null)}
const onKey = (e) => { if (e?.key === 'Escape') setTipState(null) }
if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('mousedown', onDoc)
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('keydown', onKey)
return () => {if (typeof document !== 'undefined' && document.removeEventListener) document.removeEventListener('mousedown', onDoc)
if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('keydown', onKey)}}, [tipState])
const renderTerm = (key, label, extraStyle) => h('span', {className: 'dmp-term',role: 'button',tabIndex: 0,style: extraStyle,title: L('悬停或点击查看通俗解释', 'Hover or click for plain explanation'),onMouseEnter: (e) => openTermTip(key, e.currentTarget, false),onMouseLeave: scheduleCloseTip,
onClick: (e) => togglePinTip(key, e.currentTarget, e),onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') togglePinTip(key, e.currentTarget, e) },}, label, h('span', { className: 'dmp-term-q', 'aria-hidden': 'true' }, '?'))
const renderSegBtnWithTip = (tipKey, isOn, label, onSelect) => h('button', {key: tipKey || label,type: 'button',className: 'dmp-seg-btn' + (isOn ? ' on' : ''),onMouseEnter: tipKey ? (e) => openTermTip(tipKey, e.currentTarget, false) : undefined,onMouseLeave: tipKey ? scheduleCloseTip : undefined,onClick: onSelect,},
label,tipKey ? h('span', {className: 'dmp-term-q',title: L('点击固定解释', 'Click to pin explanation'),onClick: (e) => togglePinTip(tipKey, e.currentTarget?.parentElement || e.currentTarget, e),}, '?') : null)
const confirmRisk = (kind, onConfirm) => {const w = getTokenRiskWarning(kind)
if (!w) { onConfirm(); return }
setRiskConfirm({ ...w, onConfirm: () => { onConfirm(); setRiskConfirm(null) } })}
const applyLoaded = (st) => {if (!st?.config) return
setStatus(st)
setDraft({ ...st.config })
setPrefixText((st.config.disabledToolPrefixes || []).join(', '))
setCoreToolsText((st.config.lazyCoreTools || []).join(', '))
setDirty(false)}
const loadCompactPreview = useCallback(async (sessKey = '') => {try {
const qs = sessKey ? `?session=${encodeURIComponent(sessKey)}` : ''
const pv = await api('GET', '/token-saver/compact/preview' + qs)
if (!aliveRef.current) return
setCompactPreview(pv)
if (pv?.sessionKey && !sessKey) setCompactSession(pv.sessionKey)} catch {   }}, [])
const loadAll = useCallback(async () => {setErr('')
try {const [st, memoRes, pvRes, modRes] = await Promise.all([api('GET', '/token-saver/config'),api('GET', '/token-saver/memo').catch(() => ({ items: [] })),api('GET', '/token-saver/compact/preview').catch(() => null),api('GET', '/web-bridge/models').catch(() => ({ models: [] })),])
if (!aliveRef.current) return
applyLoaded(st)
setMemos(Array.isArray(memoRes?.items) ? memoRes.items : [])
if (pvRes) {setCompactPreview(pvRes)
if (pvRes.sessionKey) setCompactSession(pvRes.sessionKey)}
setGwModels(Array.isArray(modRes?.models) ? modRes.models.slice(0, 120) : [])} catch (e) {if (!aliveRef.current) return
setErr(e?.message || L('加载 Token 节省配置失败', 'Failed to load Token Saver config'))}}, [])
useEffect(() => { void loadAll() }, [loadAll])
const patchDraft = (patch) => {setDraft((prev) => ({ ...(prev || {}), ...patch }))
setDirty(true)
setMsg('')}
const saveConfig = async () => {if (!draft) return
setBusy(true); setErr(''); setMsg('')
try {const disabledToolPrefixes = prefixText.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)
const lazyCoreTools = coreToolsText.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)
const res = await api('POST', '/token-saver/config', { ...draft, disabledToolPrefixes, lazyCoreTools })
if (!aliveRef.current) return
applyLoaded(res)
if (typeof window.__dmpSetTokenSaverEnabled === 'function') window.__dmpSetTokenSaverEnabled(res?.config?.enabled === true)
else notifyTokenSaverChanged(res?.config?.enabled === true)
setSavedAt(Date.now())
setMsg(L('已保存 Token 节省配置。', 'Token Saver config saved.'))} catch (e) {if (!aliveRef.current) return
setErr(e?.message || L('保存失败', 'Save failed'))} finally {if (aliveRef.current) setBusy(false)}}
const executeCompactNow = async () => {setCompactBusy(true); setErr(''); setMsg('')
try {const res = await api('POST', '/token-saver/compact/run', {sessionKey: compactSession || compactPreview?.sessionKey || '',summaryModel: draft?.compactSummaryModel || '',keepRecentTurns: draft?.compactKeepRecentTurns || 6,})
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
: L('已生成 Compact 检查点。', 'Compact checkpoint created.'))} catch (e) {if (!aliveRef.current) return
setErr(e?.message || L('执行 Compact 压缩失败', 'Compact failed'))} finally {if (aliveRef.current) setCompactBusy(false)}}
const confirmAndCompact = () => {const pv = compactPreview
if (!pv?.canCompact) {setErr(L('当前会话可压缩的早期历史不足，或尚未经过本机网关转发。', 'Not enough earlier gateway-routed history to compact yet.'))
return
}
const sumModel = draft?.compactSummaryModel || pv.summaryModel || L('当前会话模型', 'Current model')
setRiskConfirm({danger: false,title: L('确认执行网关 Compact 历史压缩？', 'Run gateway Compact checkpoint?'),message: L(
`会话：${pv.sessionKey}\n将压缩早期 ${pv.earlyCount} 条消息（保留最近 ${draft?.compactKeepRecentTurns || pv.keepRecentTurns} 轮原文）\n摘要模型：${sumModel}（失败自动回退本地提取兜底）\n当前约 ~${fmtTokens(pv.beforeTokens)} → 预计压缩至 ~${fmtTokens(pv.estAfterTokens)}（预计省 ~${fmtTokens(pv.estSavedTokens)}）\n需重算 1 次前缀缓存（~${fmtTokens(pv.recomputeTokens)}），按当前折扣预计约 ${pv.paybackTurns} 轮回本。\n压缩后可随时点击「撤销压缩」恢复原文。`,
`Session: ${pv.sessionKey}\nCompress ${pv.earlyCount} early messages (keep last ${draft?.compactKeepRecentTurns || pv.keepRecentTurns} turns)\nSummary model: ${sumModel}\nEst: ~${fmtTokens(pv.beforeTokens)} → ~${fmtTokens(pv.estAfterTokens)} (save ~${fmtTokens(pv.estSavedTokens)})\n1x prefix recompute, est. payback ~${pv.paybackTurns} turns. Undoable anytime.`,
),confirmText: L('立即压缩', 'Compact now'),onConfirm: () => { setRiskConfirm(null); void executeCompactNow() },})}
const undoCompact = async () => {setCompactBusy(true); setErr(''); setMsg('')
try {const res = await api('POST', '/token-saver/compact/clear', { sessionKey: compactSession || compactPreview?.sessionKey || '' })
if (!aliveRef.current) return
if (res?.preview) setCompactPreview(res.preview)
const st = await api('GET', '/token-saver/config').catch(() => null)
if (!aliveRef.current) return
if (st) setStatus(st)
setShowCompactSummary(false)
setMsg(L('已撤销 Compact 检查点，下轮请求将恢复完整原文。', 'Compact checkpoint removed; full history restored next turn.'))} catch (e) {if (!aliveRef.current) return
setErr(e?.message || L('撤销失败', 'Undo failed'))} finally {if (aliveRef.current) setCompactBusy(false)}}
const runAudit = async () => {setBusy(true); setErr('')
try {const res = await api('GET', '/token-saver/audit')
if (!aliveRef.current) return
setAudit(res)} catch (e) {if (!aliveRef.current) return
setErr(e?.message || L('审计失败', 'Audit failed'))} finally {if (aliveRef.current) setBusy(false)}}
const dismissAlerts = async (id = 'all') => {try {const res = await api('POST', '/token-saver/alert/dismiss', { id })
if (!aliveRef.current) return
setStatus(res)
notifyTokenSaverChanged(res?.config?.enabled === true)} catch {   }}
const resetCounters = async () => {try {const res = await api('POST', '/token-saver/stats/reset', {})
if (!aliveRef.current) return
setStatus(res)
setMsg(L('已清零统计计数。', 'Counters reset.'))} catch {   }}
const clearProfileData = async () => {try {const res = await api('POST', '/token-saver/profile/clear', {})
if (!aliveRef.current) return
setStatus(res)
setMsg(L('已清空历史占用率画像（节省统计已保留）。', 'Occupancy profile cleared (savings stats kept).'))} catch {   }}
const appendPrefixes = (toAdd) => {const cur = prefixText.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)
const set = new Set(cur)
for (const p of (toAdd || [])) if (p) set.add(String(p).trim())
setPrefixText([...set].join(', '))
patchDraft({ toolFilterEnabled: true })}
const addUnusedPrefix = (prefix) => {if (!prefix) return
confirmRisk('tool_prune_on', () => {appendPrefixes([prefix])
setMsg(L(`已将「${prefix}」加入过滤草稿，点击底部「保存配置」生效。`, `Added "${prefix}" to filter draft. Click Save config.`))
})}
const applyOptimizerRec = (rec) => {if (!rec) return
if (rec.actionType === 'run_audit') {void runAudit()
return
}
if (rec.actionType === 'hint') {setMsg(L('请前往「视觉桥接」页签开启 OCR 优先与原图压缩。', 'Open the Vision Bridge tab to enable OCR-first hybrid and image compression.'))
return
}
const doApply = () => {if (rec.actionType === 'add_prefixes' && Array.isArray(rec.prefixes)) {appendPrefixes(rec.prefixes)} else if (rec.patch && typeof rec.patch === 'object') {patchDraft(rec.patch)}
setMsg(L(`已将建议「${rec.title}」填入草稿，点击底部「保存配置」生效。`, `Applied "${rec.title}" to draft. Click Save config.`))
}
if (rec.riskKind) confirmRisk(rec.riskKind, doApply)
else doApply()}
const addMemo = async () => {if (!newMemoKey.trim() || !newMemoVal.trim()) return
setBusy(true); setErr('')
try {await api('POST', '/token-saver/memo', { action: 'save', key: newMemoKey.trim(), value: newMemoVal.trim() })
if (!aliveRef.current) return
setNewMemoKey(''); setNewMemoVal('')
const m = await api('GET', '/token-saver/memo')
if (!aliveRef.current) return
setMemos(Array.isArray(m?.items) ? m.items : [])} catch (e) {if (!aliveRef.current) return
setErr(e?.message || L('保存记忆失败', 'Failed to save memo'))} finally {if (aliveRef.current) setBusy(false)}}
const delMemo = async (key) => {try {await api('POST', '/token-saver/memo', { action: 'delete', key })
if (!aliveRef.current) return
setMemos((prev) => prev.filter((x) => x.key !== key))} catch {   }}
if (!draft) return h('div', { className: 'dmp-note' }, err || L('正在加载 Token 节省配置…', 'Loading Token Saver…'))
const st = status?.stats || {}
const alerts = Array.isArray(status?.alerts) ? status.alerts : []
const groups = Array.isArray(st.lastTopToolGroups) ? st.lastTopToolGroups : []
const orchInfo = status?.orchestrator || {}
const pvSessions = Array.isArray(compactPreview?.sessions) ? compactPreview.sessions : []
const activeCp = compactPreview?.checkpoint || null
const report = status?.profileReport || null
return h('div', { style: { display: 'grid', gap: 12, paddingBottom: 16 } },h('div', { className: 'dmp-cards' },h('div', {className: 'dmp-stat',title: L(
`累计估算输入 ~${fmtTokens(st.inputTokensBeforeEst || 0)} · 累计节省 ~${fmtTokens(st.savedTokensEst || 0)}（${st.savedRatioPct || 0}%）· 已持久化防重启清零`,
`Est. input ~${fmtTokens(st.inputTokensBeforeEst || 0)} · saved ~${fmtTokens(st.savedTokensEst || 0)} (${st.savedRatioPct || 0}%) · persisted across restarts`,
),},
h('b', null, `${fmtTokens(st.savedTokensEst || 0)} (${st.savedRatioPct || 0}%)`),
h('span', null, st.lastSavedRatioPct > 0
? L(`累计估算节省（最近一轮 ${st.lastSavedRatioPct}%）`, `Est. saved (last turn ${st.lastSavedRatioPct}%)`)
: L('累计估算节省 Token / 节省率', 'Est. tokens saved / ratio'))),
h('div', { className: 'dmp-stat' }, h('b', null, `${st.lastToolsCount || 0} / ~${fmtTokens(st.lastToolsTokensEst || 0)}`), h('span', null, L('最近工具数 / Schema 占用', 'Tools / Schema est.'))),
h('div', { className: 'dmp-stat' }, h('b', null, String(st.prefixChanges || 0)), h('span', null, L('前缀变动次数', 'Prefix churns'))),h('div', { className: 'dmp-stat' }, h('b', null, String(st.compactCount || 0)), h('span', null, L('Compact 检查点次数', 'Compact runs')))),
h('div', { className: 'dmp-note', style: { margin: 0, borderLeft: '3px solid var(--dmp-accent)' } },h('strong', null, L('生效范围说明：', 'Scope notice: ')),
L('深度 Schema 瘦身、工具按需休眠代理（dmp_tool_search / dmp_tool_call）、RTK 日志压缩、旧输出折叠与网关 Compact 检查点仅对「经本插件本机网关转发」的模型生效；绕过本网关的独立插件直连模型不会经过这些改写（静态表达模式提示词与 dmp_repo_map / dmp_fact_memo 工具为宿主级挂载，全渠道通用）。',
'Deep schema slimming, lazy tool proxy, RTK compression, Observation Masking, and gateway Compact checkpoints apply only to requests routed through this plugin’s local gateway. Direct third-party plugins bypass these rewrites (static style prompts and host tools apply globally).'),
h('div', { style: { marginTop: 4, fontSize: 11.5, color: 'var(--dmp-dim)' } },L('提示：页面中带蓝色虚线或「?」的名词，鼠标悬停或点击即可弹出通俗解释。','Tip: hover or click any dashed term or "?" badge for a plain explanation.'))),alerts.length ? h('div', { className: 'dmp-alert warn', style: { display: 'grid', gap: 6 } },
h('div', { className: 'dmp-inline', style: { justifyContent: 'space-between' } },
h('strong', null, L(`待处理省流提醒（${alerts.length}）`, `Token-saving alerts (${alerts.length})`)),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void dismissAlerts('all') }, L('全部忽略', 'Dismiss all'))),alerts.slice(0, 4).map((a) => h('div', { key: a.id, style: { fontSize: 12 } },
`${a.message} — ${a.hint}`))) : null,
h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },renderTerm('occupancy_profile', L('历史占用率分析 & 针对性优化', 'Occupancy Profiler & Targeted Optimizer')),h('span', { className: 'dmp-tag ok' }, L('零原文 · 仅统计占比', 'Zero-content · numbers only')),
report?.samples > 0 ? h('span', { className: 'dmp-tag' }, L(`样本 ${report.samples} 次`, `${report.samples} samples`)) : null,
h('span', { className: 'dmp-grow' }),h('label', { className: 'dmp-inline', style: { gap: 5, cursor: 'pointer', fontSize: 11.5 } },h(Switch, { on: draft.telemetryEnabled !== false, onClick: () => patchDraft({ telemetryEnabled: draft.telemetryEnabled === false }) }),h('span', null, L('记录画像', 'Profile'))),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy || !report?.samples, onClick: () => void clearProfileData() }, L('清空画像', 'Clear'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },report && report.samples > 0 ? h(React.Fragment, null,
h('div', { className: 'dmp-occ-bar', title: L('各部分历史累计估算 Token 占比（不含任何原文）', 'Historical share by token category (zero text stored)') },(report.breakdown || []).filter((b) => b.pct > 0).map((b) => h('div', {key: b.key,className: 'dmp-occ-seg',
style: { width: `${b.pct}%`, background: occMeta[b.key]?.color || '#64748b' },
title: `${occMeta[b.key]?.label || b.key}: ${b.pct}% (均 ~${fmtTokens(b.avgPerReq)}/次)`,
}))),h('div', { className: 'dmp-occ-legend' },(report.breakdown || []).map((b) => h('span', { key: b.key },h('span', { className: 'dmp-occ-dot', style: { background: occMeta[b.key]?.color || '#64748b' } }),
`${occMeta[b.key]?.label || b.key} ${b.pct}%（均 ~${fmtTokens(b.avgPerReq)}）`)),
h('span', { className: 'dmp-sub' }, L(`· 平均 ${report.avgTurns || 0} 轮 · 长对话占比 ${report.longSessionRatioPct || 0}%`, `· Avg ${report.avgTurns || 0} turns · Long ${report.longSessionRatioPct || 0}%`))),
report.unusedMcpGroups?.length ? h('div', { style: { display: 'grid', gap: 6 } },h('div', { className: 'dmp-sub', style: { fontWeight: 600 } }, L('高占用 · 几乎零使用的 MCP 分组（只统计分组名与调用次数）：', 'High-cost, rarely-used MCP groups:')),h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
h('thead', null, h('tr', null,h('th', null, L('MCP 分组', 'Group')),h('th', null, L('每轮均占', 'Avg/req')),h('th', null, L('总占比', 'Share')),h('th', null, L('历史调用/出现', 'Calls/seen')),h('th', null, L('操作', 'Action')))),h('tbody', null, report.unusedMcpGroups.map((g) => h('tr', { key: g.group },h('td', null, g.group),
h('td', null, `~${fmtTokens(g.avgTokensPerReq)}`),
h('td', null, `${g.sharePct}%`),
h('td', null, `${g.callsCount} / ${g.seenReqs}`),
h('td', null, g.alreadyFiltered
? h('span', { className: 'dmp-tag ok' }, L('已过滤', 'Filtered'))
: h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => addUnusedPrefix(g.prefix) }, L('一键加入过滤', 'Filter'))))))))) : null,report.recommendations?.length ? h('div', { style: { display: 'grid', gap: 6 } },
h('div', { className: 'dmp-sub', style: { fontWeight: 600 } }, L('针对性优化建议（按预计省流比例排序，点击只改草稿需点保存）：', 'Targeted recommendations (updates draft only):')),report.recommendations.map((rec) => h('div', { key: rec.id, className: 'dmp-rec-item' },h('div', { style: { flex: 1, minWidth: 200, display: 'grid', gap: 2 } },
h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },h('strong', { style: { fontSize: 12.5 } }, rec.title),
h('span', { className: 'dmp-tag ok' }, L(`预计省 ~${rec.estSavePct}%`, `Est. -${rec.estSavePct}%`))),
h('div', { className: 'dmp-sub', style: { fontSize: 11.5 } }, rec.reason)),rec.actionType !== 'hint' ? h('button', {type: 'button',className: 'dmp-btn sm primary',onClick: () => applyOptimizerRec(rec),
}, rec.actionType === 'run_audit' ? L('立即扫描', 'Scan') : L('一键应用到草稿', 'Apply to draft')) : null))) : h('div', { className: 'dmp-note', style: { margin: 0 } }, L('当前各模块配置已较均衡，暂无明显可优化大户。', 'No major unoptimized bottlenecks detected right now.')))
: h('div', { className: 'dmp-note', style: { margin: 0 } }, L('暂无历史画像样本；通过本机网关正常对话几轮后，这里会自动展示 Token 占比条与针对性优化建议（只统计数字占比，绝不保存任何聊天文字）。', 'No samples yet. After a few gateway-routed turns, occupancy shares and targeted tips will appear here (numbers only, zero text stored).')))),
h('section', { className: 'dmp-section', style: { borderColor: 'rgba(245,158,11,.45)' } },h('div', { className: 'dmp-section-title' },h('span', null, L('成本分析：当心「省了字数，反而多花钱」（必读）', 'Cost warning: fewer chars can cost MORE (read first)')),h('span', { className: 'dmp-tag warn' }, L('高缓存会话必看', 'Cache-aware'))),
h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8, fontSize: 12, lineHeight: 1.6 } },h('div', null,L('大多数云端 API（DeepSeek / Anthropic / OpenAI）的「缓存命中读价」只有正常输入价的 1/10（如 $0.10/1M vs $1/1M）。以第 20 轮 100K 上下文为例：',
'Cached reads cost ~10% of uncached input ($0.10/1M vs $1/1M). On a 100K-token, 95%-cached session:')),h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },h('thead', null, h('tr', null,h('th', null, L('做法', 'Strategy')),h('th', null, L('实际计费明细', 'Billing math')),
h('th', null, L('本轮估算费用', 'Turn cost')))),h('tbody', null,h('tr', null,h('td', null, L('不动旧历史（保缓存命中）', 'Keep history untouched')),h('td', null, L('命中 98K × $0.10 + 新增 2K × $1.00', '98K cached × $0.10 + 2K new × $1.00')),h('td', null, h('span', { className: 'dmp-tag ok' }, '$0.0118'))),h('tr', null,
h('td', null, L('强改靠前旧消息（省 30% 字数 → 70K）', 'Rewrite early msg (-30% → 70K)')),h('td', null, L('前缀断裂：70K × $1.00（缓存全废）', 'Prefix invalidated: 70K × $1.00')),h('td', null, h('span', { className: 'dmp-tag warn' }, L('$0.0700（贵近 6 倍！）', '$0.0700 (~6x more!)'))))))),
h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 8 } },h('div', { style: { padding: '6px 9px', border: '1px solid var(--dmp-line)', borderRadius: 7 } },h('strong', { style: { color: '#15803d' } }, L('安全 · 零缓存反噬：', 'Safe (zero cache break): ')),
L('新尾部工具输出首次到达压缩并重放、网页 BM25 预压缩、原图缓存缩放、只提示不改请求的提醒开关。', 'Fresh-tail compression with replay, web BM25 precompress, image compression, read-only alerts.')),h('div', { style: { padding: '6px 9px', border: '1px solid var(--dmp-line)', borderRadius: 7 } },
h('strong', { style: { color: '#b45309' } }, L('高风险 · 改前缀需谨慎：', 'Risky (mutates prefix): ')),L('中途改 MCP 工具表/精简描述、滑窗折叠旧历史、关闭缓存盈亏保护、中途切表达模式（建议开新会话前固定）。', 'Mid-session tool edits, sliding masking, turning off cache guard, mid-session style switch.'))),h('div', { className: 'dmp-sub' },
L('三条铁律：① 保持「前缀缓存盈亏保护」+「分块锚点」常开；② 工具表、系统提示与表达模式只在「开新会话前」调整并固定；③ 宁可在长对话里用 /compact 或新开会话，也别每轮滑窗篡改旧历史。','3 rules: (1) Keep Cache Guard + Block Anchoring ON; (2) Lock tools/style before starting a session; (3) Prefer /compact or a new session over per-turn sliding rewrites.')))),h('section', { className: 'dmp-section' },
h('div', { className: 'dmp-section-title' },h('span', null, L('低打扰提醒与表达风格（保 KV 缓存 · 可关可调频）', 'Gentle alerts & concise style')),h('span', { className: 'dmp-grow' }),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
h(Switch, { on: draft.enabled === true, onClick: () => patchDraft({ enabled: !(draft.enabled === true) }) }),h('span', null, draft.enabled ? L('已启用', 'On') : L('已关闭', 'Off')))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
h('div', { className: 'dmp-inline', style: { gap: 12, flexWrap: 'wrap', alignItems: 'center' } },h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
h(Switch, { on: draft.sessionAlertEnabled !== false, onClick: () => patchDraft({ sessionAlertEnabled: draft.sessionAlertEnabled === false }) }),h('span', null, L('长对话提醒（建议新开会话或执行 ', 'Long-session alert (new chat or '), renderTerm('compact', '/compact'), L('）', ')'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h(Switch, { on: draft.prefixAlertEnabled !== false, onClick: () => patchDraft({ prefixAlertEnabled: draft.prefixAlertEnabled === false }) }),
h('span', null, L('前缀变动提醒（保护 ', 'Prefix-change alert (protect '), renderTerm('kv_cache', L('KV 缓存', 'KV cache')), L('命中率）', ' hit rate)')))),h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 } },h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
h('span', { className: 'dmp-sub' }, L('提醒冷却间隔（分钟）', 'Alert cooldown (min)')),h('input', { type: 'number', min: 2, max: 180, className: 'dmp-input', value: draft.alertCooldownMin ?? 15, onChange: (e) => patchDraft({ alertCooldownMin: Number(e.target.value) || 15 }) })),
h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('长对话轮次阈值', 'Turn threshold')),
h('input', { type: 'number', min: 6, max: 200, className: 'dmp-input', value: draft.sessionAlertTurnThreshold ?? 20, onChange: (e) => patchDraft({ sessionAlertTurnThreshold: Number(e.target.value) || 20 }) })),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
h('span', { className: 'dmp-sub' }, L('单轮输入估算阈值（Token）', 'Input token threshold')),h('input', { type: 'number', min: 8000, max: 300000, className: 'dmp-input', value: draft.sessionAlertTokenThreshold ?? 60000, onChange: (e) => patchDraft({ sessionAlertTokenThreshold: Number(e.target.value) || 60000 }) })),
h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('对话胶囊位置', 'Chip position')),h('select', { className: 'dmp-select', value: draft.chipPosition || 'right', onChange: (e) => patchDraft({ chipPosition: e.target.value }) },
h('option', { value: 'right' }, L('右侧', 'Right')),h('option', { value: 'left' }, L('左侧', 'Left'))))),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h(Switch, { on: draft.showChip === true, onClick: () => patchDraft({ showChip: !(draft.showChip === true) }) }),
h('span', null, L('对话框底下显示「省流」', 'Show composer toggle'))),h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },h('span', { className: 'dmp-sub' }, L('表达模式（前缀字节级稳定，含 CoD）：', 'Output style (static prefix):')),h('div', { className: 'dmp-seg-group' },
[['off', L('关闭', 'Off'), ''], ['concise', L('精简模式', 'Concise'), 'concise'], ['caveman', L('Caveman 极简', 'Caveman'), 'caveman'], ['cod', L('CoD 草稿思考', 'CoD Draft'), 'cod']].map(([k, lb, tk]) =>
renderSegBtnWithTip(tk, (draft.conciseMode || 'off') === k, lb, () => {const cur = draft.conciseMode || 'off'
if (k === cur) return
if (k === 'off') patchDraft({ conciseMode: 'off' })
else confirmRisk('concise_style_on', () => patchDraft({ conciseMode: k }))})))),h('div', { className: 'dmp-inline', style: { gap: 12, flexWrap: 'wrap', alignItems: 'center', padding: '6px 8px', border: '1px solid var(--dmp-line)', borderRadius: 7 } },
h(Switch, { on: draft.orchLinkEnabled !== false, onClick: () => patchDraft({ orchLinkEnabled: draft.orchLinkEnabled === false }) }),renderTerm('orch_link', L('双模型编排联动（Plan↔Exec 按模型分轨追踪 KV 缓存）', 'Orchestrator link (per-model KV lanes)'), { fontSize: 12.5, fontWeight: 500 }),
h('span', { className: 'dmp-tag ' + (orchInfo.enabled ? 'ok' : '') },
orchInfo.enabled ? L(`已联动 · 忽略预期切换 ${st.orchSwitchesSuppressed || 0} 次`, `Linked · ${st.orchSwitchesSuppressed || 0} suppressed`) : L('未开启编排', 'Orch off')),
h('span', { className: 'dmp-sub', style: { fontSize: 11.5, width: '100%' } },L('规划/执行模型各自维护独立 KV 缓存，不再把正常编排切换误报为「前缀变动」；首次进入冷轨时自动顺带执行待处理的旧输出折叠（零额外破缓存）。配合编排页「精简交接」与本页「按需休眠代理」，可让双模型冷启动均从 ~48K 降至 ~4–6K。',
'Plan and Exec models maintain separate KV cache lanes, eliminating false prefix-churn warnings and piggybacking pending masking on cold-lane entry. Pairs with Orchestrator compact handoff + lazy tool proxy.'))),h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
h(Switch, { on: draft.routeHintEnabled === true, onClick: () => patchDraft({ routeHintEnabled: !(draft.routeHintEnabled === true) }) }),renderTerm('route_hint', L('轻量复杂度路由建议（仿 RouteLLM · 只提示不自动切模型）', 'Complexity routing hint (advisory only)'), { fontSize: 12.5, fontWeight: 500 }),
st.lastRouteHint ? h('span', { className: 'dmp-tag ' + (st.lastRouteHint.tier === 'simple' ? 'ok' : (st.lastRouteHint.tier === 'complex' ? 'warn' : '')) },
L(`最近：${st.lastRouteHint.tier === 'simple' ? '简单' : (st.lastRouteHint.tier === 'complex' ? '复杂' : '标准')} · 建议 ${st.lastRouteHint.suggestedEffort}`,
`Last: ${st.lastRouteHint.tier} · suggest ${st.lastRouteHint.suggestedEffort}`)) : null))),
h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },renderTerm('compact', L('会话历史压缩（网关 Compact 检查点）', 'Session Compact Checkpoint (Gateway)')),
activeCp ? h('span', { className: 'dmp-tag ok' }, L(`已锚定 ~${fmtTokens(activeCp.beforeTokens)} → ~${fmtTokens(activeCp.afterTokens)}`, `Anchored ~${fmtTokens(activeCp.beforeTokens)} → ~${fmtTokens(activeCp.afterTokens)}`)) : null,
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', disabled: compactBusy, onClick: () => void loadCompactPreview(compactSession) }, L('刷新预览', 'Refresh'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
h('div', { className: 'dmp-note', style: { margin: 0 } },L('独立于宿主原生 /compact（即使 billion-context 等插件禁用了原生 /compact 也可用）。把早期对话浓缩为固定锚点摘要，后续每轮稳定重放，不重复摘要抖动缓存，并可随时「撤销压缩」恢复原文。',
'Works even when native /compact is disabled by plugins like billion-context. Anchors early history into a stable summary checkpoint replayed verbatim every turn, undoable anytime.')),h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },h('select', {className: 'dmp-select',
style: { minWidth: 220, flex: 1 },value: compactSession || compactPreview?.sessionKey || '',onChange: (e) => { setCompactSession(e.target.value); void loadCompactPreview(e.target.value) },},pvSessions.length
? pvSessions.map((s) => h('option', { key: s.sessionKey, value: s.sessionKey },
`${s.sessionKey} · ${s.model || '—'} · ${s.turns} 轮 · ~${fmtTokens(s.estTokens)}${s.hasCheckpoint ? ' [已压缩]' : ''}`))
: h('option', { value: '' }, L('（暂无经本机网关转发的活跃会话）', '(No gateway-routed sessions yet)'))),h('button', {type: 'button',className: 'dmp-btn primary sm',disabled: compactBusy || !compactPreview?.canCompact,onClick: confirmAndCompact,}, compactBusy ? L('压缩中…', 'Compacting…') : L('预览并压缩 (Compact)', 'Preview & Compact')),
activeCp ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: compactBusy, onClick: () => setShowCompactSummary((v) => !v) },showCompactSummary ? L('收起摘要', 'Hide summary') : L('查看摘要', 'View summary')) : null,
activeCp ? h('button', { type: 'button', className: 'dmp-btn sm danger', disabled: compactBusy, onClick: () => void undoCompact() }, L('撤销压缩（恢复原文）', 'Undo')) : null),compactPreview?.canCompact ? h('div', { className: 'dmp-sub', style: { fontSize: 12 } },
L(`预计：当前 ~${fmtTokens(compactPreview.beforeTokens)} → 压缩后 ~${fmtTokens(compactPreview.estAfterTokens)}（省 ~${fmtTokens(compactPreview.estSavedTokens)} · 早期 ${compactPreview.earlyCount} 条消息 · 保留最近 ${draft.compactKeepRecentTurns || compactPreview.keepRecentTurns} 轮）· 需重算 1 次前缀缓存，预计约 ${compactPreview.paybackTurns} 轮回本。`,
`Est: ~${fmtTokens(compactPreview.beforeTokens)} → ~${fmtTokens(compactPreview.estAfterTokens)} (save ~${fmtTokens(compactPreview.estSavedTokens)}) · 1x prefix recompute, payback ~${compactPreview.paybackTurns} turns.`)) : null,
activeCp && showCompactSummary ? h('pre', { style: { margin: 0, padding: '8px 10px', border: '1px solid var(--dmp-line)', borderRadius: 7, fontSize: 11.5, whiteSpace: 'pre-wrap', maxHeight: 200, overflow: 'auto', background: 'var(--dmp-bg)' } }, activeCp.summaryText) : null,
h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8, alignItems: 'end' } },h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('摘要模型（留空=沿用当前模型）', 'Summary model (blank=current)')),
h('select', { className: 'dmp-select', value: draft.compactSummaryModel || '', onChange: (e) => patchDraft({ compactSummaryModel: e.target.value }) },h('option', { value: '' }, L('自动沿用当前会话模型', 'Auto (current session model)')),
draft.compactSummaryModel && !gwModels.some((m) => m.id === draft.compactSummaryModel) ? h('option', { value: draft.compactSummaryModel }, draft.compactSummaryModel) : null,
gwModels.map((m) => h('option', { key: m.id, value: m.id }, `${m.providerLabel || m.provider} · ${m.name || m.id}`)))),
h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },h('span', { className: 'dmp-sub' }, L('保留最近轮数', 'Keep recent turns')),
h('input', { type: 'number', min: 2, max: 20, className: 'dmp-input', value: draft.compactKeepRecentTurns ?? 6, onChange: (e) => patchDraft({ compactKeepRecentTurns: Number(e.target.value) || 6 }) })),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
h('span', { className: 'dmp-sub' }, L('自动压缩阈值（Token）', 'Auto threshold (tokens)')),h('input', { type: 'number', min: 20000, max: 250000, step: 5000, className: 'dmp-input', value: draft.compactAutoThresholdTokens ?? 80000, onChange: (e) => patchDraft({ compactAutoThresholdTokens: Number(e.target.value) || 80000 }) })),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12, paddingBottom: 6 } },h(Switch, {on: draft.compactAutoEnabled === true,onClick: () => {if (draft.compactAutoEnabled === true) patchDraft({ compactAutoEnabled: false })
else confirmRisk('compact_auto_on', () => patchDraft({ compactAutoEnabled: true }))},}),h('span', null, L('超阈值自动压缩', 'Auto-compact')))))),h('section', { className: 'dmp-section' },
h('div', { className: 'dmp-section-title' }, h('span', null, L('网关动态压缩（RTK / LLMLingua / 旧输出折叠）', 'Dynamic compression (RTK / Extractive / Masking)'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },
h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },h(Switch, {on: draft.cliCompressMode === 'smart',onClick: () => {if (draft.cliCompressMode === 'smart') patchDraft({ cliCompressMode: 'off' })
else confirmRisk('cli_compress_on', () => patchDraft({ cliCompressMode: 'smart' }))},}),renderTerm('rtk_cli', L('RTK 风格工具/终端日志预压缩', 'RTK-style CLI log compression'), { fontSize: 12.5, fontWeight: 500 }),h('span', { className: 'dmp-tag ok' }, L('新尾部零代价', '0-break tail')),
h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('去 ANSI、合并重复行、保留报错与测试摘要；阈值(字)：', 'Threshold:')),
h('input', { type: 'number', min: 600, max: 40000, className: 'dmp-input', style: { width: 92 }, value: draft.cliCompressThresholdChars ?? 2500, onChange: (e) => patchDraft({ cliCompressThresholdChars: Number(e.target.value) || 2500 }) })),
h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },h(Switch, { on: draft.fileReadDedupEnabled === true, onClick: () => patchDraft({ fileReadDedupEnabled: draft.fileReadDedupEnabled !== true }) }),
h('span', { style: { fontSize: 12.5, fontWeight: 500 } }, L('重复读文件智能去重（磁盘未改动自动折叠）', 'File-read deduplication (fold unchanged re-reads)')),h('span', { className: 'dmp-tag ok' }, L('零破缓存', '0-break')),
h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L(`已去重 ${st.fileReadDedupCount || 0} 次`, `Deduped ${st.fileReadDedupCount || 0}`))),
h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },h(Switch, {on: draft.obsMaskMode === 'fold-old',onClick: () => {if (draft.obsMaskMode === 'fold-old') patchDraft({ obsMaskMode: 'off' })
else confirmRisk('obs_mask_on', () => patchDraft({ obsMaskMode: 'fold-old' }))},}),renderTerm('obs_mask', L('Observation Masking（折叠旧工具输出）', 'Observation Masking'), { fontSize: 12.5, fontWeight: 500 }),h('span', { className: 'dmp-tag warn' }, L('受缓存保护', 'Guarded')),h('div', { className: 'dmp-seg-group' },
[['block', L('分块锚点', 'Block'), 'obs_block'], ['sliding', L('滑窗', 'Sliding'), 'obs_sliding']].map(([k, lb, tk]) =>
renderSegBtnWithTip(tk, (draft.obsMaskStrategy || 'block') === k, lb, () => {const cur = draft.obsMaskStrategy || 'block'
if (k === cur) return
if (k === 'sliding') confirmRisk('obs_sliding', () => patchDraft({ obsMaskStrategy: 'sliding' }))
else patchDraft({ obsMaskStrategy: 'block' })}))),(draft.obsMaskStrategy || 'block') === 'block' ? h('label', { className: 'dmp-inline', style: { gap: 4, fontSize: 11.5 } },h('span', { className: 'dmp-sub' }, L('攒满条数：', 'Block:')),
h('input', { type: 'number', min: 1, max: 20, className: 'dmp-input', style: { width: 58 }, value: draft.obsBlockSize ?? 4, onChange: (e) => patchDraft({ obsBlockSize: Number(e.target.value) || 4 }) })) : null,h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('保留最近：', 'Keep:')),
h('input', { type: 'number', min: 1, max: 12, className: 'dmp-input', style: { width: 58 }, value: draft.obsKeepRecentTurns ?? 3, onChange: (e) => patchDraft({ obsKeepRecentTurns: Number(e.target.value) || 3 }) }),h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('阈值(字)：', 'Min:')),
h('input', { type: 'number', min: 400, max: 30000, className: 'dmp-input', style: { width: 84 }, value: draft.obsMaskThresholdChars ?? 2000, onChange: (e) => patchDraft({ obsMaskThresholdChars: Number(e.target.value) || 2000 }) })),
h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center', padding: '6px 8px', border: '1px solid var(--dmp-line)', borderRadius: 7 } },h(Switch, {on: draft.cacheGuardEnabled !== false,onClick: () => {if (draft.cacheGuardEnabled === false) patchDraft({ cacheGuardEnabled: true })
else confirmRisk('cache_guard_off', () => patchDraft({ cacheGuardEnabled: false }))},}),renderTerm('cache_guard', L('前缀缓存盈亏保护（防改写反噬 · Don’t Break the Cache）', 'Prefix cache break-even guard'), { fontSize: 12.5, fontWeight: 500 }),h('span', { className: 'dmp-tag ok' }, L('强烈建议常开', 'Recommended')),
h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('命中折扣价比：', 'Read ratio:')),
h('input', { type: 'number', step: '0.05', min: 0.05, max: 1, className: 'dmp-input', style: { width: 68 }, value: draft.cacheHitDiscountRatio ?? 0.1, onChange: (e) => patchDraft({ cacheHitDiscountRatio: Number(e.target.value) || 0.1 }) }),
h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('最大回本轮数：', 'Max payback:')),h('input', { type: 'number', min: 1, max: 30, className: 'dmp-input', style: { width: 58 }, value: draft.cachePaybackTurns ?? 4, onChange: (e) => patchDraft({ cachePaybackTurns: Number(e.target.value) || 4 }) })),
h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },h(Switch, {on: draft.extractiveCompressEnabled === true,onClick: () => {if (draft.extractiveCompressEnabled === true) patchDraft({ extractiveCompressEnabled: false })
else confirmRisk('extractive_on', () => patchDraft({ extractiveCompressEnabled: true }))},}),renderTerm('llmlingua', L('LLMLingua 式零 LLM 提取压缩（仅作用于动态工具返回）', 'Extractive compression (tool outputs only)'), { fontSize: 12.5, fontWeight: 500 }),h('span', { className: 'dmp-tag warn' }, L('可能漏细节', 'May omit lines')),
h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('上限(字)：', 'Max chars:')),h('input', { type: 'number', min: 800, max: 20000, className: 'dmp-input', style: { width: 88 }, value: draft.extractiveMaxChars ?? 3200, onChange: (e) => patchDraft({ extractiveMaxChars: Number(e.target.value) || 3200 }) })),
h('div', { className: 'dmp-note', style: { margin: 0 } },
L(`已累计：RTK 压缩 ${st.cliCompressed || 0} 次 · 折叠旧输出 ${st.obsFolded || 0} 次（分块 ${st.blocksFolded || 0} 批）· 提取压缩 ${st.extractiveCompressed || 0} 次 · Schema 瘦身省 ~${fmtTokens(Math.ceil((st.schemaSlimSavedChars || 0) * 0.28))} · 休眠代理 ${st.lazyProxyActiveCount || 0} 次（查 Schema ${st.lazyToolSearches || 0} / 还原调用 ${st.lazyProxyCalls || 0}）· 缓存保护拦截 ${st.cacheGuardBlocked || 0} 次（避免浪费 ~${fmtTokens(st.cacheSavedEstTokens || 0)} Token）· 过滤工具 ${st.toolsRemoved || 0} 个 · 累计节省率 ${st.savedRatioPct || 0}%${st.lastSavedRatioPct > 0 ? `（最近一轮 ${st.lastSavedRatioPct}%）` : ''}。`,
`Stats: RTK ${st.cliCompressed || 0} · Mask ${st.obsFolded || 0} (blocks ${st.blocksFolded || 0}) · Slim ~${fmtTokens(Math.ceil((st.schemaSlimSavedChars || 0) * 0.28))} · Lazy ${st.lazyProxyActiveCount || 0} (search ${st.lazyToolSearches || 0}/call ${st.lazyProxyCalls || 0}) · Guard ${st.cacheGuardBlocked || 0} · Saved ${st.savedRatioPct || 0}%.`)),
st.lastCacheDecision ? h('div', { className: 'dmp-inline', style: { gap: 6, fontSize: 11.5 } },h('span', { className: 'dmp-tag ' + (st.lastCacheDecision.action === 'block' ? 'warn' : 'ok') },
st.lastCacheDecision.action === 'block' ? L('最近决策：保护拦截', 'Last: guard blocked') : (st.lastCacheDecision.action === 'wait' ? L('最近决策：攒块等待中', 'Last: waiting block') : L('最近决策：已放行', 'Last: allowed'))),
h('span', { className: 'dmp-sub' }, `${st.lastCacheDecision.reason || ''}${st.lastCacheDecision.paybackTurns ? ` · 回本约 ${st.lastCacheDecision.paybackTurns} 轮` : ''}`)) : null)),
h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' }, renderTerm('mcp_tools', L('MCP 工具表精简 & 可选宿主工具（Repo Map / 事实记忆）', 'MCP pruning, Repo Map & Fact Memo'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 10 } },h('div', { style: { display: 'grid', gap: 8 } },
h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },h(Switch, {on: draft.toolFilterEnabled === true,onClick: () => {if (draft.toolFilterEnabled === true) patchDraft({ toolFilterEnabled: false })
else confirmRisk('tool_prune_on', () => patchDraft({ toolFilterEnabled: true }))},}),renderTerm('tool_filter_prefix', L('按前缀过滤 MCP', 'Filter prefixes'), { fontSize: 12.5, fontWeight: 500 }),h('span', { className: 'dmp-tag warn' }, L('彻底隐藏', 'Exclude')),
h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('优先级高于休眠白名单，先整组剔除', 'Runs first; strips matching prefixes'))),draft.toolFilterEnabled === true ? h('input', {className: 'dmp-input',placeholder: L('停用的工具名前缀，逗号分隔（如 mcp__unused__, mcp__figma__）', 'Disabled prefixes, comma-separated (e.g. mcp__unused__)'),
value: prefixText,onChange: (e) => { setPrefixText(e.target.value); setDirty(true) },}) : null,h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap', alignItems: 'center' } },h(Switch, {on: draft.toolLazyEnabled === true,onClick: () => {
if (draft.toolLazyEnabled === true) patchDraft({ toolLazyEnabled: false })
else confirmRisk('tool_lazy_on', () => patchDraft({ toolLazyEnabled: true }))},}),renderTerm('tool_lazy_proxy', L('按需休眠代理', 'Lazy proxy'), { fontSize: 12.5, fontWeight: 500 }),h('span', { className: 'dmp-tag ok' }, L('省 85%+', '-85%+')),
h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('工具多时自动收纳为目录，可与过滤/瘦身叠加', 'Hibernates extra tools; stacks with filter & slim'))),draft.toolLazyEnabled === true ? h('div', { style: { display: 'grid', gap: 8, padding: '8px 10px', border: '1px solid var(--dmp-line)', borderRadius: 7 } },
h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
h('span', { className: 'dmp-tag ok' }, L(`当前休眠 ${st.lazyDeferredCount || 0} 个工具`, `${st.lazyDeferredCount || 0} hibernated`)),
h('span', { className: 'dmp-sub', style: { fontSize: 11.5 } }, L('仅在工具总数 ≥ 阈值时启用：', 'Enable when tools ≥')),h('input', { type: 'number', min: 5, max: 200, className: 'dmp-input', style: { width: 72 }, value: draft.lazyThreshold ?? 25, onChange: (e) => patchDraft({ lazyThreshold: Number(e.target.value) || 25 }) })),
h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },h(Switch, { on: draft.pinToolOrder !== false, onClick: () => patchDraft({ pinToolOrder: draft.pinToolOrder === false }) }),
h('span', { style: { fontSize: 12 } }, L('锁定工具前缀顺序 + 激活工具尾部追加（防 MCP 抖动打穿 KV 缓存）', 'Pin core tool prefix & append promoted tools at tail'))),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } },
h('span', { className: 'dmp-sub' }, L('常驻核心工具白名单（逗号分隔，支持 xxx* 前缀；dmp_* 始终保留）：', 'Core tools always kept in full schema (comma-separated, * prefix allowed):')),h('textarea', { className: 'dmp-input', rows: 2, value: coreToolsText, onChange: (e) => { setCoreToolsText(e.target.value); setDirty(true) } })),
h('div', { className: 'dmp-sub', style: { fontSize: 11.5 } },L('原理：其余工具收敛为静态极简清单，模型需要时经 dmp_tool_search 查 Schema、经 dmp_tool_call 调用并由本机网关透明还原成原生 tool_calls，tools[] 前缀全程不变，不打穿 KV 缓存（仅经本机网关转发的模型生效）。',
'Deferred tools live in a static catalog; dmp_tool_search loads schemas on demand and dmp_tool_call is transparently unwrapped by the local gateway back to native tool_calls.'))) : null,h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
h('span', { className: 'dmp-sub' }, L('Schema 说明书瘦身（互斥三选一，可与上方叠加）：', 'Schema slimming (pick one; stacks above):')),h('span', { className: 'dmp-tag warn' }, L('改最前前缀', 'Front prefix')),h('div', { className: 'dmp-seg-group' },[['off', L('关闭', 'Off'), ''],['safe-strip', L('压缩顶层描述', 'Trim desc'), 'tool_safe_strip'],
['deep-strip', L('深度无损瘦身', 'Deep slim'), 'tool_deep_strip'],].map(([k, lb, tk]) =>
renderSegBtnWithTip(tk, (draft.toolSlimMode || 'off') === k, lb, () => {const cur = draft.toolSlimMode || 'off'
if (k === cur) return
if (k === 'off') patchDraft({ toolSlimMode: 'off' })
else confirmRisk('tool_prune_on', () => patchDraft({ toolSlimMode: k }))}))))),groups.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
h('thead', null, h('tr', null, h('th', null, L('工具分组', 'Group')), h('th', null, L('数量', 'Count')), h('th', null, L('每轮估算 Token', 'Est. tokens/turn')))),h('tbody', null, groups.map((g) => h('tr', { key: g.group },
h('td', null, g.group), h('td', null, String(g.count)), h('td', null, `~${fmtTokens(g.tokensEst)}`)))))) : null,
h('div', { className: 'dmp-inline', style: { gap: 14, flexWrap: 'wrap' } },h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },
h(Switch, { on: draft.enableRepoMapTool === true, onClick: () => confirmRisk('mount_tool_on', () => patchDraft({ enableRepoMapTool: !(draft.enableRepoMapTool === true) })) }),h('span', null, L('挂载 ', 'Mount '), renderTerm('repo_map', 'dmp_repo_map'), L('（代码结构地图，避免盲读整库）', ' (lightweight symbol map)'))),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h(Switch, { on: draft.enableFactMemoTool === true, onClick: () => confirmRisk('mount_tool_on', () => patchDraft({ enableFactMemoTool: !(draft.enableFactMemoTool === true) })) }),
h('span', null, L('挂载 ', 'Mount '), renderTerm('fact_memo', 'dmp_fact_memo'), L('（事实型外部记忆，替代背长历史）', ' (external fact memory)')))))),h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },renderTerm('memory_audit', L('MEMORY.md / 全局规则文件体积审计（只读检查）', 'Context & rules bloat audit')),
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void runAudit() }, L('立即扫描', 'Scan now'))),h('div', { className: 'dmp-section-body' },audit ? (audit.files?.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
h('thead', null, h('tr', null, h('th', null, L('文件', 'File')), h('th', null, L('行数', 'Lines')), h('th', null, L('大小', 'Bytes')), h('th', null, L('估算 Token/轮', 'Est. tok/turn')), h('th', null, L('状态', 'Status')))),h('tbody', null, audit.files.map((f) => h('tr', { key: f.path },h('td', { title: f.path }, f.label),
h('td', null, String(f.lines)),
h('td', null, `${f.bytes} B`),
h('td', null, `~${f.tokensEst}`),
h('td', null, h('span', { className: 'dmp-tag ' + (f.bloat ? 'warn' : 'ok') }, f.bloat ? L('偏长建议精简', 'Bloated') : L('紧凑', 'Lean'))))))))
: h('div', { className: 'dmp-note' }, L('未检测到常见规则或记忆文件。', 'No rules or memory files found.')))
: h('div', { className: 'dmp-note' }, L('点击「立即扫描」检查每轮固定注入的 MEMORY.md / prompt-inject.md 等文件大小（建议控制在 50–100 行内）。', 'Click Scan now to inspect always-injected rules & memory files.')))),h('section', { className: 'dmp-section' },
h('div', { className: 'dmp-section-title' }, h('span', null, L('事实型外部记忆条目', 'External fact memos'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
h('input', { className: 'dmp-input', style: { width: 160 }, placeholder: L('键名 key', 'Key'), value: newMemoKey, onChange: (e) => setNewMemoKey(e.target.value) }),
h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 180 }, placeholder: L('精炼事实内容…', 'Concise fact…'), value: newMemoVal, onChange: (e) => setNewMemoVal(e.target.value) }),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy || !newMemoKey.trim() || !newMemoVal.trim(), onClick: () => void addMemo() }, L('添加', 'Add'))),
memos.length ? h('div', { style: { display: 'grid', gap: 4 } }, memos.slice(0, 15).map((m) => h('div', { key: m.key, className: 'dmp-inline', style: { gap: 8, border: '1px solid var(--dmp-line)', borderRadius: 7, padding: '5px 8px', fontSize: 12 } },h('strong', null, m.key),
h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: m.value }, m.value),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void delMemo(m.key) }, L('删', 'Del')))))
: h('div', { className: 'dmp-note', style: { margin: 0 } }, L('暂无条目；开启 dmp_fact_memo 后模型也可按需写入和检索。', 'No memos yet.')))),err ? h('div', { className: 'dmp-alert err' }, err) : null,msg ? h('div', { className: 'dmp-alert ok' }, msg) : null,h('div', { className: 'dmp-sticky-save' + (dirty ? ' dirty' : '') },
h('button', { type: 'button', className: 'dmp-btn primary', disabled: busy, onClick: () => void saveConfig() }, busy ? L('保存中…', 'Saving…') : L('保存配置', 'Save config')),h('button', { type: 'button', className: 'dmp-btn', disabled: busy, onClick: () => void resetCounters() }, L('重置统计', 'Reset stats')),
renderSaveTag({ dirty, busy, savedAt }),h('span', { className: 'dmp-sub' }, dirty
? L('修改尚未保存，点击「保存配置」生效', 'Unsaved changes — click Save config to apply')
: L('当前配置已保存生效', 'All changes saved'))),tipState && glossary[tipState.key] ? h('div', {ref: tipCardRef,className: 'dmp-tip-card',role: 'tooltip',style: {left: tipState.left,...(tipState.top !== 'auto' ? { top: tipState.top } : { bottom: tipState.bottom }),},onMouseEnter: cancelCloseTip,onMouseLeave: scheduleCloseTip,},
h('div', { className: 'dmp-tip-head' },h('span', null, glossary[tipState.key].title),glossary[tipState.key].tag ? h('span', { className: 'dmp-tag ' + (glossary[tipState.key].tagTone || '') }, glossary[tipState.key].tag) : null,h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-tip-close', title: L('关闭', 'Close'), onClick: () => setTipState(null) }, '×')),h('div', null, glossary[tipState.key].summary),
glossary[tipState.key].detail ? h('div', { className: 'dmp-sub', style: { fontSize: 11.5, lineHeight: 1.5 } }, glossary[tipState.key].detail) : null,glossary[tipState.key].advice ? h('div', { className: 'dmp-tip-advice' }, h('strong', null, L('建议：', 'Tip: ')), glossary[tipState.key].advice) : null) : null,
riskConfirm ? h(ConfirmModal, {title: riskConfirm.title,message: riskConfirm.message,confirmText: riskConfirm.confirmText,danger: riskConfirm.danger,onConfirm: riskConfirm.onConfirm,onCancel: () => setRiskConfirm(null),}) : null)}
function GatewayTraceCard () {const [trace, setTrace] = useState(null)
const [busy, setBusy] = useState(false)
const load = useCallback(async () => {try {const r = await api('GET', '/gateway/traces?limit=30')
setTrace(r)} catch {   }}, [])
useEffect(() => { void load() }, [load])
useEffect(() => subscribeDmpEvents(['trace'], () => { if (!isPageHidden()) void load() }), [load])
const clear = async () => {setBusy(true)
try { await api('POST', '/gateway/traces/clear', {}); await load() }
finally { setBusy(false) }}
const sum = trace?.summary || {}
const items = Array.isArray(trace?.items) ? trace.items : []
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('最近 30 次网关请求实时流水（零隐私纯内存环形队列）', 'Live gateway trace (last 30 requests, memory-only)')),h('span', { className: 'dmp-grow' }),h('span', { className: 'dmp-row-meta' },
L(`共 ${sum.total || 0} · 成功 ${sum.okCount || 0} · 切流 ${sum.failoverCount || 0} · 均值 TTFT ${sum.avgTtftMs || 0}ms · 缓存命中 ${sum.cacheHitPct || 0}%`,
`Total ${sum.total || 0} · OK ${sum.okCount || 0} · Failover ${sum.failoverCount || 0} · TTFT ${sum.avgTtftMs || 0}ms · Hit ${sum.cacheHitPct || 0}%`)),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void load() }, L('刷新', 'Refresh')),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void clear() }, L('清空', 'Clear'))),h('div', { className: 'dmp-section-body' },
items.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },h('thead', null, h('tr', null,h('th', null, L('时间', 'Time')),h('th', null, L('协议 / 模型', 'Route / Model')),h('th', null, L('状态', 'Status')),h('th', null, L('耗时', 'Latency')),h('th', null, L('Token (入/缓/出)', 'Tokens')),
h('th', null, L('优化 / 切流', 'Tags')))),h('tbody', null, items.map((x) => h('tr', { key: x.id },h('td', null, fmtTime(x.ts || x.at)),
h('td', null, String(x.route || '') + ' · ' + String(x.requestedModel && x.requestedModel !== x.model ? `${x.requestedModel} → ${x.model}` : (x.model || x.provider || '—'))),
h('td', null, h(Tag, { text: String(x.status || (x.ok ? 'OK' : 'ERR')), tone: x.ok ? 'ok' : 'bad' })),
h('td', null, (x.ttftMs != null ? `TTFT ${x.ttftMs}ms / ` : '') + `${x.totalMs || 0}ms`),
h('td', null, `${x.promptTokens || 0} / ${x.cachedTokens || 0} / ${x.outputTokens || 0}`),
h('td', null, [x.stickyHit ? h(Tag, { key: 'st', text: L('粘性', 'Sticky'), tone: 'accent' }) : null,x.creditUrgencyRouted ? h(Tag, { key: 'cr', text: L('临期优先', 'Expiring'), tone: 'warn' }) : null,x.failoverFrom?.length ? h(Tag, { key: 'fo', text: L('切流 ', 'FO ') + x.failoverFrom.length, tone: 'warn' }) : null,
x.savedChars > 0 ? h(Tag, { key: 'sv', text: L(`省${x.savedChars}字`, `-${x.savedChars}c`), tone: 'ok' }) : null,
x.anthropicCache > 0 ? h(Tag, { key: 'ac', text: L(`断点${x.anthropicCache}`, `BP${x.anthropicCache}`), tone: 'accent' }) : null,
x.error ? h('span', { key: 'er', className: 'dmp-row-meta' }, ' ' + String(x.error).slice(0, 60)) : null,]))))))
: h('div', { className: 'dmp-note', style: { margin: 0 } }, L('暂无请求记录；通过本机网关发起对话后会实时显示（重启即清，不记录正文）。', 'No gateway requests yet (memory-only, no message bodies).'))))}
function SmartRouterCard () {const [st, setSt] = useState(null)
const [draft, setDraft] = useState(null)
const [busy, setBusy] = useState(false)
const [msg, setMsg] = useState('')
const load = useCallback(async () => {try {const r = await api('GET', '/smart-router/status')
setSt(r)
setDraft(r?.config || null)} catch {   }}, [])
useEffect(() => { void load() }, [load])
const save = async (patch) => {if (!draft) return
setBusy(true); setMsg('')
try {const next = { ...draft, ...(patch || {}) }
const r = await api('POST', '/smart-router/config', next)
setDraft(r?.config || next)
setMsg(L('虚拟兜底路由配置已保存。', 'Smart router configuration saved.'))
await load()} catch (e) { setMsg(e.message) }
finally { setBusy(false) }}
const applySynergy = async () => {setBusy(true); setMsg('')
try {const r = await api('POST', '/smart-router/apply-synergy', { target: 'orchestrator' })
setMsg(L(`已将编排执行模型联动为：${r?.appliedModel || ''}`, `Linked orchestrator executor to: ${r?.appliedModel || ''}`))
} catch (e) { setMsg(e.message) }
finally { setBusy(false) }}
const updateGroupCandidates = (gid, text) => {const list = String(text || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean)
setDraft((prev) => prev ? ({...prev,groups: (prev.groups || []).map((g) => (g.id === gid ? { ...g, candidates: list } : g)),}) : prev)}
if (!draft) return null
const syn = st?.synergy
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },
h('span', null, L('虚拟兜底模型组（smart/*）& 临期积分联动路由', 'Smart fallback router & expiring credit synergy')),
h('span', { className: 'dmp-grow' }),h(Switch, { on: !!draft.enabled, disabled: busy, onClick: () => void save({ enabled: !draft.enabled }) })),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },h('div', { className: 'dmp-inline', style: { flexWrap: 'wrap', gap: 12 } },
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h('input', { type: 'checkbox', checked: draft.stickyEnabled !== false, onChange: (e) => setDraft({ ...draft, stickyEnabled: e.target.checked }) }),L('会话粘性（保 KV 缓存不乱跳）', 'Session stickiness (preserve KV cache)')),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h('input', { type: 'checkbox', checked: draft.preferExpiringCredits !== false, onChange: (e) => setDraft({ ...draft, preferExpiringCredits: e.target.checked }) }),L('优先消耗临期积分池', 'Prefer expiring credits')),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h('input', { type: 'checkbox', checked: draft.freeFallbackOnSafe !== false, onChange: (e) => setDraft({ ...draft, freeFallbackOnSafe: e.target.checked }) }),L('无临期压力优先 0x 免费模型', 'Prefer 0x/free when safe')),
h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h('input', { type: 'checkbox', checked: draft.anthropicCacheBreakpoints === true, onChange: (e) => setDraft({ ...draft, anthropicCacheBreakpoints: e.target.checked }) }),
L('兼容源注入显式 cache_control 断点', 'Inject cache_control breakpoints')),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h('input', { type: 'checkbox', checked: draft.subTaskCacheEnabled === true, onChange: (e) => setDraft({ ...draft, subTaskCacheEnabled: e.target.checked }) }),
L('temperature=0 确定性子任务本地秒回缓存', 'Deterministic temp=0 local cache')),h('label', { className: 'dmp-inline', style: { gap: 6, cursor: 'pointer', fontSize: 12 } },h('input', { type: 'checkbox', checked: draft.qualityGuardEnabled === true, onChange: (e) => setDraft({ ...draft, qualityGuardEnabled: e.target.checked }) }),
L('输出质量守卫（空回复/复读/坏 JSON 自动重跑）', 'Output quality gate (auto-retry bad responses)')),h('label', { className: 'dmp-inline', style: { gap: 6, fontSize: 12 } },L('首包超时切流 (ms)', 'TTFT stall failover (ms)'),h('input', {type: 'number', min: 0, max: 120000, step: 1000,className: 'dmp-input', style: { width: 92 },
value: draft.ttftTimeoutMs ?? 15000,onChange: (e) => setDraft({ ...draft, ttftTimeoutMs: Math.max(0, Math.min(120000, Number(e.target.value) || 0)) }),}))),h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
h('span', { className: 'dmp-sub', style: { fontSize: 12 } }, L('帕累托一键策略档位：', 'Strategy profile:')),[['saver', L('极度省钱', 'Saver')], ['balanced', L('均衡推荐', 'Balanced')], ['quality', L('极致质量', 'Quality')]].map(([sid, lbl]) =>
h('button', {key: sid, type: 'button',className: 'dmp-btn sm' + ((draft.strategyProfile || 'balanced') === sid ? ' primary' : ''),disabled: busy,onClick: async () => {setBusy(true); setMsg('')
try {await api('POST', '/strategy/apply', { strategy: sid })
setMsg(L(`已应用「${lbl}」全局策略档位。`, `Applied ${lbl} strategy.`))
await load()} catch (e) { setMsg(e.message) }
finally { setBusy(false) }},}, lbl))),syn?.recommendedModel ? h('div', { className: 'dmp-alert ok', style: { margin: 0, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },h('span', null, syn.reason),h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void applySynergy() }, L('一键联动至编排执行轨', 'Apply to orchestrator'))) : null,(draft.groups || []).map((g) => h('div', { key: g.id, className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },
h('span', { style: { minWidth: 110, fontSize: 12, fontWeight: 600 } }, `smart/${g.id}`),
h('input', {className: 'dmp-input',style: { flex: 1, minWidth: 220 },placeholder: L('留空自动跨商挑选，或填逗号分隔 provider/model', 'Leave blank to auto-pick, or comma-separated provider/model'),value: (g.candidates || []).join(', '),onChange: (e) => updateGroupCandidates(g.id, e.target.value),}))),
h('div', { className: 'dmp-inline', style: { gap: 8 } },h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: () => void save() }, L('保存路由配置', 'Save routing config')),
h('span', { className: 'dmp-row-meta' }, L(`当前粘性会话：${st?.stickyCount || 0}`, `Sticky sessions: ${st?.stickyCount || 0}`)),
msg ? h('span', { className: 'dmp-row-meta' }, msg) : null)))}
function ConfigBackupCard () {const MAX_BACKUP_BYTES = 2 * 1024 * 1024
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
const applyBackupText = (txt, pickedName = '') => {setErr(''); setMsg('')
if (byteSize(txt) > MAX_BACKUP_BYTES) {setErr(L('备份文件超出 2 MB 上限。', 'Backup file exceeds 2 MB limit.'))
return
}
setRawJson(txt)
setFileName(pickedName)
let parsed = null
try { parsed = txt.trim() ? JSON.parse(txt) : null } catch { parsed = null }
if (parsed && typeof parsed === 'object' && parsed.format === 'dmp-backup-v1') {if (parsed.mode === 'encrypted_full') {setMode('encrypted_full')
if (pickedName) setMsg(L(`已加载加密备份「${pickedName}」，请输入口令后点击「校验预览」或「导入恢复」。`, `Loaded encrypted backup "${pickedName}". Enter passphrase to preview or restore.`))
return
}
if (parsed.mode === 'settings_only') {setMode('settings_only')
if (pickedName) setMsg(L(`已加载纯设置备份「${pickedName}」，可点击「校验预览」或「导入恢复」。`, `Loaded settings backup "${pickedName}". Ready to preview or restore.`))
return
}}
if (pickedName) {if (!parsed || typeof parsed !== 'object') {
setErr(L(`文件「${pickedName}」不是有效的 JSON。`, `"${pickedName}" is not valid JSON.`))
} else {
setMsg(L(`已读取文件「${pickedName}」，可点击「校验预览」校验格式。`, `Loaded "${pickedName}". Click Preview to validate.`))
}}}
const readBackupFile = (file) => {if (!file) return
setErr(''); setMsg('')
if (file.size > MAX_BACKUP_BYTES) {
setErr(L(`文件「${file.name}」超过 2 MB 上限（当前 ${(file.size / 1024 / 1024).toFixed(2)} MB）。`, `File "${file.name}" exceeds 2 MB limit.`))
return
}
try {const reader = new FileReader()
reader.onload = () => applyBackupText(String(reader.result || ''), file.name || 'backup.json')
reader.onerror = () => setErr(L('读取备份文件失败，请重试。', 'Failed to read backup file.'))
reader.readAsText(file, 'utf-8')} catch (e) {setErr(e?.message || L('当前环境不支持读取本地文件。', 'Local file reading is not supported here.'))}}
const onPickFile = (e) => {const file = e?.target?.files?.[0]
if (e?.target) e.target.value = ''
readBackupFile(file)}
const onDropFile = (e) => {e.preventDefault(); e.stopPropagation()
setDragging(false)
const file = e?.dataTransfer?.files?.[0]
readBackupFile(file)}
const doExport = async () => {setBusy(true); setErr(''); setMsg('')
try {const bundle = await api('POST', '/backup/export', { mode, passphrase })
const txt = JSON.stringify(bundle, null, 2)
setRawJson(txt)
setFileName('')
try {const blob = new Blob([txt], { type: 'application/json' })
const url = URL.createObjectURL(blob)
const a = document.createElement('a')
a.href = url
a.download = `dmp-backup-${mode === 'encrypted_full' ? 'full' : 'settings'}-${new Date().toISOString().slice(0, 10)}.json`
a.click()
setTimeout(() => URL.revokeObjectURL(url), 1000)} catch {   }
setMsg(L('备份已导出（同时已填入下方预览框）。', 'Backup exported.'))} catch (e) { setErr(e.message) }
finally { setBusy(false) }}
const doImport = async (dryRun) => {setBusy(true); setErr(''); setMsg('')
try {if (byteSize(rawJson || '') > MAX_BACKUP_BYTES) {setErr(L('备份内容超出 2 MB 上限。', 'Backup payload exceeds 2 MB limit.'))
return
}
let bundle
try {bundle = JSON.parse(rawJson || '{}')} catch {setErr(L('备份 JSON 格式不正确，请检查内容或重新选择文件。', 'Invalid JSON format.'))
return
}
const res = await api('POST', '/backup/import', { bundle, passphrase, dryRun })
const s = res?.summary || {}
setMsg(dryRun
? L(`校验通过：模块 [${(s.modules || []).join(', ')}]，含密钥：${s.includesSecrets ? '是' : '否'}`, `Valid backup: [${(s.modules || []).join(', ')}]`)
: L(`恢复成功（${s.includesSecrets ? '含密钥全量' : '纯设置'}，保留本机 gatewayKey）；重启 DSH 后完全生效。`, 'Restored successfully. Restart DSH to fully apply.'))
} catch (e) { setErr(e.message) }
finally { setBusy(false) }}
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' }, h('span', null, L('配置导出 / 加密备份与恢复', 'Config export & encrypted backup'))),h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },h('select', { className: 'dmp-select', style: { width: 'auto' }, value: mode, onChange: (e) => setMode(e.target.value) },h('option', { value: 'settings_only' }, L('纯设置包（不含任何密钥）', 'Settings only (no secrets)')),
h('option', { value: 'encrypted_full' }, L('AES-256-GCM 加密全量包', 'Encrypted full backup'))),mode === 'encrypted_full' ? h('input', {type: 'password', className: 'dmp-input', style: { maxWidth: 220 },placeholder: L('输入口令（至少 8 位）', 'Passphrase (min 8 chars)'),
value: passphrase, onChange: (e) => setPassphrase(e.target.value),}) : null,h('input', { ref: fileRef, type: 'file', accept: '.json,application/json', style: { display: 'none' }, onChange: onPickFile }),
h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: () => void doExport() }, L('导出 JSON', 'Export JSON')),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => fileRef.current && fileRef.current.click() }, L('选择 JSON 文件', 'Choose JSON file')),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy || !rawJson.trim(), onClick: () => void doImport(true) }, L('校验预览', 'Preview')),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy || !rawJson.trim(), onClick: () => void doImport(false) }, L('导入恢复', 'Restore')),
fileName ? h('span', { className: 'dmp-sub', style: { fontSize: 12 } }, L(`已选文件：${fileName}`, `File: ${fileName}`)) : null),
h('div', {onDragOver: (e) => { e.preventDefault(); e.stopPropagation(); if (!dragging) setDragging(true) },onDragLeave: (e) => { e.preventDefault(); e.stopPropagation(); setDragging(false) },onDrop: onDropFile,
style: dragging ? { borderRadius: 8, outline: '2px dashed var(--dmp-accent, #2563eb)', outlineOffset: 2 } : undefined,},h('textarea', {className: 'dmp-input',rows: 3,placeholder: L('拖拽或选择 .json 备份文件，粘贴 JSON 内容，或点击「导出 JSON」生成（上限 2 MB）…', 'Drop/choose a .json backup file, paste JSON, or click Export (max 2 MB)…'),
value: rawJson,onChange: (e) => applyBackupText(e.target.value, ''),})),msg ? h('div', { className: 'dmp-alert ok', style: { margin: 0 } }, msg) : null,err ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, err) : null))}
function BudgetGuardCard () {const [open, setOpen] = useState(false)
const [st, setSt] = useState(null)
const [draft, setDraft] = useState(null)
const [msg, setMsg] = useState('')
const [busy, setBusy] = useState(false)
const load = useCallback(async () => {try {const r = await api('GET', '/gateway/budget')
setSt(r); setDraft(r?.config || null)} catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const save = async (patch) => {if (!draft) return
setBusy(true); setMsg('')
try {const r = await api('POST', '/gateway/budget/config', { ...draft, ...(patch || {}) })
setDraft(r?.config || draft)
setMsg(L('预算护栏配置已保存。', 'Budget guard saved.'))
await load()} catch (e) { setMsg(e.message) }
finally { setBusy(false) }}
const reset = async () => {setBusy(true)
try { await api('POST', '/gateway/budget/reset', {}); await load(); setMsg(L('今日与会话计数已清零。', 'Counters reset.')) }
finally { setBusy(false) }}
const u = st?.usage || {}
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('预算护栏与异常烧钱自动熔断（Budget Guard）', 'Budget guard & burn-rate breaker')),st?.config?.enabled ? h(Tag, { text: L('已开启', 'ON'), tone: 'ok' }) : h(Tag, { text: L('默认关', 'OFF') }),
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开配置', 'Configure'))),open && draft ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap' } },h(Switch, { on: draft.enabled === true, disabled: busy, onClick: () => void save({ enabled: draft.enabled !== true }) }),
h('span', { className: 'dmp-sub' }, L(`今日估算：${u.dailyCredits || 0} · 分钟速率：${u.burnLastMin || 0}/min · 活跃会话：${u.activeSessions || 0}`, `Today: ${u.dailyCredits || 0} · Rate: ${u.burnLastMin || 0}/min`))),
h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 } },h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('日上限', 'Daily limit'),
h('input', { type: 'number', className: 'dmp-input', value: draft.dailyLimitCredits ?? 500, onChange: (e) => setDraft({ ...draft, dailyLimitCredits: Number(e.target.value) || 500 }) })),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('单会话上限', 'Session limit'),
h('input', { type: 'number', className: 'dmp-input', value: draft.sessionLimitCredits ?? 100, onChange: (e) => setDraft({ ...draft, sessionLimitCredits: Number(e.target.value) || 100 }) })),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('分钟速率阈值', 'Burn/min'),
h('input', { type: 'number', className: 'dmp-input', value: draft.burnRatePerMinCredits ?? 60, onChange: (e) => setDraft({ ...draft, burnRatePerMinCredits: Number(e.target.value) || 60 }) })),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('死循环重试次数', 'Loop storm N'),
h('input', { type: 'number', className: 'dmp-input', value: draft.loopStormThreshold ?? 5, onChange: (e) => setDraft({ ...draft, loopStormThreshold: Number(e.target.value) || 5 }) })),h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('超限动作', 'Action'),
h('select', { className: 'dmp-select', value: draft.actionOnExceed || 'downgrade_free', onChange: (e) => setDraft({ ...draft, actionOnExceed: e.target.value }) },h('option', { value: 'downgrade_free' }, L('自动降级 0x 免费模型', 'Downgrade to free')),h('option', { value: 'block' }, L('直接拦截并返回 429', 'Block with 429')))),
h('label', { style: { display: 'grid', gap: 4, fontSize: 12 } }, L('降级目标模型', 'Fallback model'),h('input', { className: 'dmp-input', value: draft.fallbackModel || 'smart/free', onChange: (e) => setDraft({ ...draft, fallbackModel: e.target.value }) }))),h('div', { className: 'dmp-inline', style: { gap: 8 } },
h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: () => void save() }, L('保存护栏', 'Save')),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void reset() }, L('清零计数', 'Reset counters')),msg ? h('span', { className: 'dmp-row-meta' }, msg) : null),
(st?.alerts || []).length ? h('div', { className: 'dmp-note', style: { margin: 0 } },
(st.alerts || []).slice(0, 3).map((a, i) => h('div', { key: i }, `${fmtTime(a.ts)} · ${a.action} · ${a.reason}`))) : null) : null)
}
function KvCacheInspectorCard () {const [open, setOpen] = useState(false)
const [data, setData] = useState(null)
const load = useCallback(async () => {try { setData(await api('GET', '/gateway/kv-inspector?limit=20')) } catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const items = Array.isArray(data?.items) ? data.items : []
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('KV 缓存打穿定位器（零正文分段哈希）', 'KV cache breakpoint inspector')),h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开诊断', 'Inspect'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },h('div', { className: 'dmp-inline', style: { gap: 8 } },
h('span', { className: 'dmp-sub' }, L(`跟踪会话轨道：${data?.trackedSessions || 0} · 打穿记录：${items.length}`, `Tracked: ${data?.trackedSessions || 0} · Events: ${items.length}`)),
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void load() }, L('刷新', 'Refresh')),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void api('POST', '/gateway/kv-inspector/clear', {}).then(load) }, L('清空', 'Clear'))),
items.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },h('thead', null, h('tr', null, h('th', null, L('时间', 'Time')), h('th', null, L('模型', 'Model')), h('th', null, L('打穿位置与诊断', 'Diagnosis')), h('th', null, L('修复建议', 'Fix tip')))),
h('tbody', null, items.map((x, i) => h('tr', { key: i },h('td', null, fmtTime(x.ts)),h('td', null, x.model || ''),h('td', null, x.diagnosis || ''),h('td', { className: 'dmp-sub' }, x.fixTip || ''))))))
: h('div', { className: 'dmp-note', style: { margin: 0 } }, L('暂未检测到 KV 缓存前缀打穿事件。', 'No KV cache break events recorded.'))) : null)}
function ModelArenaCard () {const [open, setOpen] = useState(false)
const [presets, setPresets] = useState([])
const [presetId, setPresetId] = useState('bugfix-js')
const [modelsText, setModelsText] = useState('')
const [prompt, setPrompt] = useState('')
const [res, setRes] = useState(null)
const [busy, setBusy] = useState(false)
const [msg, setMsg] = useState('')
const [err, setErr] = useState('')
useEffect(() => {if (!open) return
api('GET', '/arena/presets').then((r) => {const list = Array.isArray(r?.presets) ? r.presets : []
setPresets(list)
if (list.length && !prompt) setPrompt(list[0].prompt)}).catch(() => {})}, [open])
const runBench = async () => {setBusy(true); setErr(''); setMsg('')
try {const models = String(modelsText || '').split(/[\n,]+/).map((s) => s.trim()).filter(Boolean)
const r = await api('POST', '/arena/run', { models, presetId, prompt })
setRes(r)} catch (e) { setErr(e.message) }
finally { setBusy(false) }}
const applyWinner = async (model, target) => {try {await api('POST', '/arena/apply', { model, target })
setMsg(L(`已将 ${model} 应用到 ${target}。`, `Applied ${model} to ${target}.`))
} catch (e) { setErr(e.message) }}
const rows = Array.isArray(res?.results) ? res.results : []
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('本机模型赛马场 / 同屏基准测试台（Model Arena）', 'Side-by-side model arena')),h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开对比', 'Open arena'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },h('select', {
className: 'dmp-select', style: { width: 'auto' }, value: presetId,onChange: (e) => {const id = e.target.value; setPresetId(id)
const hit = presets.find((p) => p.id === id)
if (hit) setPrompt(hit.prompt)},}, presets.map((p) => h('option', { key: p.id, value: p.id }, p.label))),h('input', {className: 'dmp-input', style: { flex: 1, minWidth: 220 },placeholder: L('填入 2–4 个已接入模型别名（逗号分隔）', 'Enter 2-4 model aliases, comma-separated'),
value: modelsText, onChange: (e) => setModelsText(e.target.value),}),h('button', { type: 'button', className: 'dmp-btn primary sm', disabled: busy, onClick: () => void runBench() }, busy ? L('并发测速中…', 'Running…') : L('开始同屏测试', 'Run benchmark'))),
h('textarea', { className: 'dmp-input', rows: 2, value: prompt, onChange: (e) => setPrompt(e.target.value), placeholder: L('输入测试题目…', 'Benchmark prompt…') }),rows.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
h('thead', null, h('tr', null, h('th', null, L('模型', 'Model')), h('th', null, 'TTFT'), h('th', null, L('速度', 'Speed')), h('th', null, L('总耗时', 'Total')), h('th', null, L('预览', 'Preview')), h('th', null, L('应用', 'Apply')))),h('tbody', null, rows.map((r) => h('tr', { key: r.model },
h('td', null, h('div', { style: { fontWeight: 500 } }, r.model), r.ok ? null : h('div', { className: 'dmp-row-meta' }, r.error)),
h('td', null, `${r.ttftMs}ms`),
h('td', null, `${r.tokPerSec} tok/s`),
h('td', null, `${r.totalMs}ms`),
h('td', { className: 'dmp-sub', style: { maxWidth: 240, whiteSpace: 'pre-wrap' } }, String(r.preview || '').slice(0, 140)),h('td', null, r.ok ? h('div', { className: 'dmp-inline', style: { gap: 4 } },
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void applyWinner(r.model, 'smart-coding') }, 'smart/coding'),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void applyWinner(r.model, 'orchestrator-executor') }, L('编排执行', 'Exec'))) : '—')))))) : null,
msg ? h('div', { className: 'dmp-alert ok', style: { margin: 0 } }, msg) : null,err ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, err) : null) : null)}
function AccountPoolCard () {const [open, setOpen] = useState(false)
const [st, setSt] = useState(null)
const [provider, setProvider] = useState('')
const [label, setLabel] = useState('')
const [keyVal, setKeyVal] = useState('')
const [expiring, setExpiring] = useState('')
const [expiry, setExpiry] = useState('')
const [msg, setMsg] = useState('')
const [err, setErr] = useState('')
const load = useCallback(async () => {try { setSt(await api('GET', '/account-pool/status')) } catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const add = async () => {setErr(''); setMsg('')
try {await api('POST', '/account-pool/upsert', { providerId: provider, label, key: keyVal, expiring: Number(expiring) || 0, expiry })
setKeyVal(''); setLabel(''); setExpiring(''); setExpiry('')
setMsg(L('已加入多账号临期轮询池。', 'Added to account pool.'))
await load()} catch (e) { setErr(e.message) }}
const remove = async (pid, id) => {await api('POST', '/account-pool/remove', { providerId: pid, id }).catch(() => {})
await load()}
const rows = []
for (const [pid, list] of Object.entries(st?.providers || {})) {for (const a of (Array.isArray(list) ? list : [])) rows.push({ pid, ...a })}
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('多账号临期优先轮询池（Account Pool）', 'Multi-account rotation pool')),h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开管理', 'Manage pool'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
h('input', { className: 'dmp-input', style: { width: 120 }, placeholder: 'provider (如 deepseek)', value: provider, onChange: (e) => setProvider(e.target.value) }),h('input', { className: 'dmp-input', style: { width: 110 }, placeholder: L('别名', 'Label'), value: label, onChange: (e) => setLabel(e.target.value) }),
h('input', { type: 'password', className: 'dmp-input', style: { flex: 1, minWidth: 160 }, placeholder: 'API Key', value: keyVal, onChange: (e) => setKeyVal(e.target.value) }),
h('input', { className: 'dmp-input', style: { width: 85 }, placeholder: L('临期分', 'Expiring'), value: expiring, onChange: (e) => setExpiring(e.target.value) }),h('input', { className: 'dmp-input', style: { width: 120 }, placeholder: 'YYYY-MM-DD', value: expiry, onChange: (e) => setExpiry(e.target.value) }),
h('button', { type: 'button', className: 'dmp-btn primary sm', onClick: () => void add() }, L('添加', 'Add')),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void api('POST', '/account-pool/cooldown/clear', {}).then(load) }, L('清冷却', 'Clear cooldown'))),
rows.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },h('thead', null, h('tr', null, h('th', null, L('渠道', 'Provider')), h('th', null, L('账号', 'Account')), h('th', null, L('凭据(脱敏)', 'Masked')), h('th', null, L('临期 / 状态', 'Expiry / State')), h('th', null, ''))),
h('tbody', null, rows.map((r) => h('tr', { key: r.pid + ':' + r.id },h('td', null, r.pid),h('td', null, r.label),h('td', { className: 'dmp-sub' }, r.keyMasked || r.akMasked || (r.hasToken ? 'token' : '—')),
h('td', null, r.cooling ? h(Tag, { text: L(`冷却 ${r.cooldownSec}s`, `Cool ${r.cooldownSec}s`), tone: 'warn' }) : (r.expiring > 0 ? `${r.expiring} (${r.expiry || ''})` : h(Tag, { text: L('健康', 'OK'), tone: 'ok' }))),
h('td', null, h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void remove(r.pid, r.id) }, L('移除', 'Remove'))))))))
: h('div', { className: 'dmp-note', style: { margin: 0 } }, L('尚未添加额外轮询账号；主账号限流 429 时会自动切池内下一个健康账号。', 'No extra pool accounts yet.')),msg ? h('div', { className: 'dmp-alert ok', style: { margin: 0 } }, msg) : null,err ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, err) : null) : null)}
function WebCdpProfilesCard () {const [open, setOpen] = useState(false)
const [profiles, setProfiles] = useState([])
const [msg, setMsg] = useState('')
const [err, setErr] = useState('')
const load = useCallback(async () => {try {const r = await api('GET', '/web-cdp/profiles')
setProfiles(Array.isArray(r?.profiles) ? r.profiles : [])} catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const toggle = async (prof) => {setErr(''); setMsg('')
try {await api('POST', '/web-cdp/profiles/upsert', { ...prof, enabled: !prof.enabled })
setMsg(L(`已${prof.enabled ? '停用' : '启用'} ${prof.label}。`, `Updated ${prof.label}.`))
await load()} catch (e) { setErr(e.message) }}
const probe = async (port) => {setErr(''); setMsg('')
try {const r = await api('POST', '/web-cdp/profiles/test', { port })
if (r?.ok) setMsg(L(`端口 ${port} 已就绪：${r.browser || 'CDP OK'}`, `Port ${port} ready: ${r.browser || 'OK'}`))
else setErr(L(`端口 ${port} 未检测到 CDP：${r?.error || ''}`, `Port ${port} unreachable: ${r?.error || ''}`))
} catch (e) { setErr(e.message) }}
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('声明式通用网页 CDP 模板（Declarative Web-CDP Profiles）', 'Declarative Web-CDP profiles')),h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开模板', 'View profiles'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
h('div', { className: 'dmp-note', style: { margin: 0 } }, L('仅允许 CSS 选择器（零任意脚本注入）并严格连接 127.0.0.1 回环端口；默认全关，启用后注册为 webcdp-<id>/<model>。', 'CSS selectors only over loopback CDP; disabled by default.')),profiles.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
h('thead', null, h('tr', null, h('th', null, L('名称', 'Label')), h('th', null, L('端口 / 域名', 'Port / Origin')), h('th', null, L('模型', 'Models')), h('th', null, L('操作', 'Action')))),h('tbody', null, profiles.map((p) => h('tr', { key: p.id },h('td', null, p.label),
h('td', { className: 'dmp-sub' }, `${p.port} · ${p.urlOrigin}`),
h('td', { className: 'dmp-sub' }, (p.models || []).join(', ')),h('td', null, h('div', { className: 'dmp-inline', style: { gap: 6 } },h(Switch, { on: p.enabled === true, onClick: () => void toggle(p) }),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void probe(p.port) }, L('测端口', 'Probe'))))))))) : null,msg ? h('div', { className: 'dmp-alert ok', style: { margin: 0 } }, msg) : null,err ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, err) : null) : null)}
function PrivacyGuardCard () {const [open, setOpen] = useState(false)
const [st, setSt] = useState(null)
const [draft, setDraft] = useState(null)
const [msg, setMsg] = useState('')
const load = useCallback(async () => {try { const r = await api('GET', '/gateway/privacy'); setSt(r); setDraft(r?.config || null) } catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const save = async (patch) => {try {const r = await api('POST', '/gateway/privacy/config', { ...(draft || {}), ...(patch || {}) })
setDraft(r?.config || draft); setMsg(L('隐私脱敏配置已保存。', 'Saved.')); await load()} catch (e) { setMsg(e.message) }}
const stats = st?.stats || {}
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('出站隐私脱敏护栏（Secret / PII Redaction）', 'Outbound secret / PII redaction')),st?.config?.enabled ? h(Tag, { text: L('已开启', 'ON'), tone: 'ok' }) : h(Tag, { text: L('默认关', 'OFF') }),
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开配置', 'Configure'))),open && draft ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap' } },h(Switch, { on: draft.enabled === true, onClick: () => void save({ enabled: draft.enabled !== true }) }),
h('span', { className: 'dmp-sub' }, L(`累计脱敏 ${stats.totalRedacted || 0} 处 · 覆盖 ${stats.requestsTouched || 0} 请求 · 仅本机内存可逆还原，绝不落盘原文`, `Redacted ${stats.totalRedacted || 0} items across ${stats.requestsTouched || 0} requests`))),
h('div', { className: 'dmp-inline', style: { gap: 12, flexWrap: 'wrap', fontSize: 12 } },h('label', { className: 'dmp-inline', style: { gap: 6 } }, h('input', { type: 'checkbox', checked: draft.redactApiKeys !== false, onChange: (e) => void save({ redactApiKeys: e.target.checked }) }), 'API Key / JWT'),
h('label', { className: 'dmp-inline', style: { gap: 6 } }, h('input', { type: 'checkbox', checked: draft.redactPrivateKeys !== false, onChange: (e) => void save({ redactPrivateKeys: e.target.checked }) }), L('PEM 私钥', 'Private keys')),
h('label', { className: 'dmp-inline', style: { gap: 6 } }, h('input', { type: 'checkbox', checked: draft.redactConnectionStrings !== false, onChange: (e) => void save({ redactConnectionStrings: e.target.checked }) }), L('数据库连接串', 'DB URLs')),
h('label', { className: 'dmp-inline', style: { gap: 6 } }, h('input', { type: 'checkbox', checked: draft.redactPii === true, onChange: (e) => void save({ redactPii: e.target.checked }) }), L('手机/身份证号', 'CN PII')),
h('label', { className: 'dmp-inline', style: { gap: 6 } }, h('input', { type: 'checkbox', checked: draft.skipLocalHosts !== false, onChange: (e) => void save({ skipLocalHosts: e.target.checked }) }), L('跳过本机模型', 'Skip localhost'))),msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)}
function CatalogRadarCard () {const [open, setOpen] = useState(false)
const [st, setSt] = useState(null)
const [msg, setMsg] = useState('')
const load = useCallback(async () => {try { setSt(await api('GET', '/catalog-radar/status')) } catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const scan = async () => {const r = await api('POST', '/catalog-radar/scan', {})
setMsg(r?.baselineInitialized ? L(`已建立基线（${r.modelCount} 个模型）。`, 'Baseline initialized.') : L(`巡检完成：发现 ${r?.changes?.length || 0} 项变动。`, `Found ${r?.changes?.length || 0} changes.`))
await load()}
const events = Array.isArray(st?.events) ? st.events : []
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('模型倍率 / 上下架变更雷达（Catalog Radar）', 'Rate drift & catalog radar')),
(st?.demotedFromFree?.length || 0) > 0 ? h(Tag, { text: L(`拦截变收费 ${st.demotedFromFree.length}`, `Demoted ${st.demotedFromFree.length}`), tone: 'bad' }) : null,
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开巡检', 'Inspect'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
h('div', { className: 'dmp-inline', style: { gap: 8 } },
h('span', { className: 'dmp-sub' }, L(`基线模型数：${st?.baselineModels || 0} · 变收费自动剔除：${(st?.demotedFromFree || []).join(', ') || '无'}`, `Baseline: ${st?.baselineModels || 0}`)),
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn primary sm', onClick: () => void scan() }, L('立即对比巡检', 'Scan now')),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void api('POST', '/catalog-radar/clear', {}).then(load) }, L('清空告警', 'Clear'))),
msg ? h('div', { className: 'dmp-row-meta' }, msg) : null,events.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },h('tbody', null, events.slice(0, 15).map((e, i) => h('tr', { key: i },h('td', null, fmtTime(e.ts)),
h('td', null, h(Tag, { text: e.kind, tone: e.severity === 'critical' ? 'bad' : (e.severity === 'warn' ? 'warn' : 'ok') })),h('td', null, e.detail)))))) : h('div', { className: 'dmp-note', style: { margin: 0 } }, L('暂无倍率或上下架变动记录。', 'No drift events.'))) : null)}
function HooksRulesCard () {const [open, setOpen] = useState(false)
const [data, setData] = useState(null)
const [matchModel, setMatchModel] = useState('')
const [rewriteModel, setRewriteModel] = useState('')
const [dropCsv, setDropCsv] = useState('')
const [msg, setMsg] = useState('')
const load = useCallback(async () => {try { setData(await api('GET', '/hooks/rules')) } catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const add = async () => {if (!matchModel.trim()) return
await api('POST', '/hooks/upsert', {matchModel: matchModel.trim(),rewriteModel: rewriteModel.trim(),dropFields: dropCsv.split(',').map((s) => s.trim()).filter(Boolean),})
setMatchModel(''); setRewriteModel(''); setDropCsv('')
setMsg(L('规则已保存。', 'Rule saved.'))
await load()}
const rules = Array.isArray(data?.rules) ? data.rules : []
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('轻量化声明式规则中间件钩子（hooks/rules.json）', 'Declarative middleware hooks')),h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开规则', 'Manage rules'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
h('input', { className: 'dmp-input', style: { width: 160 }, placeholder: L('匹配模型(支持*)', 'Match model (*)'), value: matchModel, onChange: (e) => setMatchModel(e.target.value) }),
h('input', { className: 'dmp-input', style: { width: 160 }, placeholder: L('重定向模型(可选)', 'Rewrite model'), value: rewriteModel, onChange: (e) => setRewriteModel(e.target.value) }),
h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 160 }, placeholder: L('剔除字段(如 reasoning_effort)', 'Drop fields'), value: dropCsv, onChange: (e) => setDropCsv(e.target.value) }),h('button', { type: 'button', className: 'dmp-btn primary sm', onClick: () => void add() }, L('添加', 'Add'))),
rules.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },h('tbody', null, rules.map((r) => h('tr', { key: r.id },h('td', null, r.matchModel || r.matchProvider || '*'),
h('td', null, [r.rewriteModel ? `→ ${r.rewriteModel}` : '', (r.dropFields || []).length ? `drop:${r.dropFields.join(',')}` : ''].filter(Boolean).join(' · ')),
h('td', null, h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void api('POST', '/hooks/delete', { id: r.id }).then(load) }, L('删', 'Del'))))))))
: h('div', { className: 'dmp-note', style: { margin: 0 } }, L('暂无自定义钩子规则；零 eval 安全执行。', 'No rules yet.')),msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)}
function CostAttributionCard () {const [open, setOpen] = useState(false)
const [data, setData] = useState(null)
const load = useCallback(async () => {try { setData(await api('GET', '/attribution/report')) } catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const bySrc = Array.isArray(data?.bySource) ? data.bySource : []
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('按来源 / 工作区成本归因账单（Cost Attribution）', 'Source & workspace attribution')),h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开账单', 'View report'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },h('div', { className: 'dmp-inline', style: { gap: 8 } },
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void load() }, L('刷新', 'Refresh')),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void api('POST', '/attribution/clear', {}).then(load) }, L('清零', 'Clear'))),
bySrc.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },h('thead', null, h('tr', null, h('th', null, L('来源', 'Source')), h('th', null, L('请求', 'Req')), h('th', null, L('入/缓/出 Token', 'Tokens')), h('th', null, L('估算消耗', 'Est.')))),
h('tbody', null, bySrc.map((r) => h('tr', { key: r.key },h('td', null, r.key),
h('td', null, `${r.requests}`),
h('td', null, `${r.promptTokens} / ${r.cachedTokens} / ${r.outputTokens}`),
h('td', null, `${r.estCredits}`)))))) : h('div', { className: 'dmp-note', style: { margin: 0 } }, L('暂无归因统计数据。', 'No attribution data yet.'))) : null)
}
function TraceReplayCard () {const [open, setOpen] = useState(false)
const [st, setSt] = useState(null)
const [replayOut, setReplayOut] = useState(null)
const [overrideModels, setOverrideModels] = useState('')
const load = useCallback(async () => {try { setSt(await api('GET', '/replay/status')) } catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const toggle = async () => {await api('POST', '/replay/config', { enabled: !(st?.enabled === true) })
await load()}
const runReplay = async (id) => {const models = overrideModels.split(',').map((s) => s.trim()).filter(Boolean)
try { setReplayOut(await api('POST', '/replay/run', { id, models })) } catch (e) { setReplayOut({ error: e.message }) }}
const items = Array.isArray(st?.items) ? st.items : []
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('临时内存请求回放沙盒（默认关 · 最多 5 条 · 重启即清）', 'In-memory trace replay sandbox')),st?.enabled ? h(Tag, { text: L('录制中', 'REC'), tone: 'warn' }) : h(Tag, { text: L('默认关', 'OFF') }),
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开沙盒', 'Open sandbox'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },h(Switch, { on: st?.enabled === true, onClick: () => void toggle() }),
h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 180 }, placeholder: L('回放对比模型(逗号分隔，留空用原模型)', 'Replay models (comma-separated)'), value: overrideModels, onChange: (e) => setOverrideModels(e.target.value) }),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void load() }, L('刷新', 'Refresh')),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void api('POST', '/replay/clear', {}).then(load) }, L('清空', 'Clear'))),
items.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },h('tbody', null, items.map((x) => h('tr', { key: x.id },h('td', null, fmtTime(x.ts)),
h('td', null, `${x.model} (${x.status})`),
h('td', null, h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void runReplay(x.id) }, L('回放', 'Replay'))))))))
: h('div', { className: 'dmp-note', style: { margin: 0 } }, L('当前无临时回放样本（仅在开关开启期间于纯内存记录）。', 'No replay samples.')),replayOut ? h('div', { className: 'dmp-pre' }, JSON.stringify(replayOut, null, 2).slice(0, 1500)) : null) : null)}
function NotificationsCard () {const [open, setOpen] = useState(false)
const [st, setSt] = useState(null)
const [msg, setMsg] = useState('')
const load = useCallback(async () => {try { setSt(await api('GET', '/notifications/status')) } catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const cfg = st?.config || {}
const save = async (patch) => {await api('POST', '/notifications/config', patch)
await load()}
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('Windows 原生低打扰通知（Toast Alerts）', 'Native Toast alerts')),cfg.enabled ? h(Tag, { text: L('已开启', 'ON'), tone: 'ok' }) : h(Tag, { text: L('默认关', 'OFF') }),
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开配置', 'Configure'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
h('div', { className: 'dmp-inline', style: { gap: 10, flexWrap: 'wrap' } },h(Switch, { on: cfg.enabled === true, onClick: () => void save({ enabled: cfg.enabled !== true }) }),h('span', { className: 'dmp-sub' }, L('临期积分 <24h、预算熔断、免费变收费、验证提醒（按冷却限频）', 'Throttled alerts for expiry, budget, drift & verify')),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: async () => { const r = await api('POST', '/notifications/test', {}); setMsg(r?.sent ? L('已发送测试通知。', 'Test sent.') : String(r?.error || r?.reason || '')) } }, L('发测试通知', 'Send test'))),msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)}
function LanGatewayCard () {const [open, setOpen] = useState(false)
const [st, setSt] = useState(null)
const [label, setLabel] = useState('')
const [newToken, setNewToken] = useState('')
const [err, setErr] = useState('')
const load = useCallback(async () => {try { setSt(await api('GET', '/lan-gateway/status')) } catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const toggle = async () => {setErr('')
try { await api('POST', '/lan-gateway/config', { enabled: !(st?.enabled === true) }); await load() }
catch (e) { setErr(e.message) }}
const createTok = async () => {setErr('')
try {const r = await api('POST', '/lan-gateway/token/create', { label: label || 'LAN Device' })
setNewToken(r?.token || ''); setLabel(''); await load()} catch (e) { setErr(e.message) }}
const tokens = Array.isArray(st?.tokens) ? st.tokens : []
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('受控局域网共享网关（独立端口 · 默认严格关）', 'Controlled LAN gateway')),
st?.running ? h(Tag, { text: L(`监听 :${st.port}`, `:${st.port}`), tone: 'warn' }) : h(Tag, { text: L('已关闭', 'OFF') }),
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开配置', 'Configure'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },
h('div', { className: 'dmp-inline', style: { gap: 8, flexWrap: 'wrap' } },h(Switch, { on: st?.enabled === true, onClick: () => void toggle() }),
h('span', { className: 'dmp-sub' }, L('仅转发 /v1/* 推理端点，绝不暴露管理后台；每设备独立哈希令牌 + IP 白名单 + RPM 限流', 'Proxies /v1/* only with scoped hashed tokens, IP allowlist & RPM caps'))),
h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },h('input', { className: 'dmp-input', style: { width: 180 }, placeholder: L('设备名（如 Laptop）', 'Device label'), value: label, onChange: (e) => setLabel(e.target.value) }),
h('button', { type: 'button', className: 'dmp-btn primary sm', onClick: () => void createTok() }, L('签发设备令牌', 'Issue token'))),newToken ? h('div', { className: 'dmp-alert ok', style: { margin: 0, wordBreak: 'break-all' } }, L('仅显示一次，请立即复制保存：', 'Shown once — copy now: ') + newToken) : null,
tokens.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },h('tbody', null, tokens.map((t) => h('tr', { key: t.id },h('td', null, t.label),
h('td', { className: 'dmp-sub' }, `${t.tokenPrefix} · ${t.rpmLimit}/m · ${t.dailyRequestLimit}/d`),
h('td', null, h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void api('POST', '/lan-gateway/token/revoke', { id: t.id }).then(load) }, L('吊销', 'Revoke')))))))) : null,err ? h('div', { className: 'dmp-alert err', style: { margin: 0 } }, err) : null) : null)}
function QuotaDrainerCard () {const [open, setOpen] = useState(false)
const [st, setSt] = useState(null)
const [label, setLabel] = useState('')
const [model, setModel] = useState('smart/coding')
const [prompt, setPrompt] = useState('')
const [msg, setMsg] = useState('')
const load = useCallback(async () => {try { setSt(await api('GET', '/quota-drainer/status')) } catch {   }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const enqueue = async () => {if (!prompt.trim()) return
await api('POST', '/quota-drainer/enqueue', { label, model, prompt })
setLabel(''); setPrompt(''); setMsg(L('已加入闲时队列。', 'Queued.')); await load()}
const runNow = async () => {const r = await api('POST', '/quota-drainer/run', { force: true })
setMsg(r?.ran ? L(`执行完成：${r.job?.status}`, `Done: ${r.job?.status}`) : String(r?.reason || ''))
await load()}
const jobs = Array.isArray(st?.jobs) ? st.jobs : []
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('临期额度闲时批处理排空器（Quota Drainer）', 'Idle-time quota drainer')),h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Collapse') : L('展开队列', 'Open queue'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 8 } },h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
h('input', { className: 'dmp-input', style: { width: 130 }, placeholder: L('任务名称', 'Label'), value: label, onChange: (e) => setLabel(e.target.value) }),h('input', { className: 'dmp-input', style: { width: 150 }, placeholder: 'smart/coding', value: model, onChange: (e) => setModel(e.target.value) }),
h('button', { type: 'button', className: 'dmp-btn primary sm', onClick: () => void enqueue() }, L('入队', 'Enqueue')),h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void runNow() }, L('立即跑一条', 'Run next'))),
h('textarea', { className: 'dmp-input', rows: 2, placeholder: L('低优先级批处理提示词…', 'Low-priority batch prompt…'), value: prompt, onChange: (e) => setPrompt(e.target.value) }),jobs.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
h('tbody', null, jobs.slice(0, 10).map((j) => h('tr', { key: j.id },h('td', null, j.label),h('td', null, h(Tag, { text: j.status, tone: j.status === 'done' ? 'ok' : (j.status === 'failed' ? 'bad' : '') })),h('td', { className: 'dmp-sub' }, String(j.resultPreview || j.error || '').slice(0, 80)),
h('td', null, h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void api('POST', '/quota-drainer/remove', { id: j.id }).then(load) }, L('删', 'Del')))))))) : null,msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)}
function HealthCheckCard () {const [open, setOpen] = useState(false)
const [data, setData] = useState(null)
const [busy, setBusy] = useState(false)
const [msg, setMsg] = useState('')
const [probeModel, setProbeModel] = useState('')
const [probeBusy, setProbeBusy] = useState(false)
const [probeRes, setProbeRes] = useState(null)
const run = useCallback(async () => {setOpen(true); setBusy(true); setMsg('')
try { setData(await api('GET', '/diagnostics/health-check')) }
catch (e) { setMsg(e?.message || L('体检失败', 'Check failed')) }
finally { setBusy(false) }}, [])
const cleanRevoked = async () => {setBusy(true); setMsg('')
try {const r = await api('POST', '/diagnostics/health-check/clean-revoked', {})
setMsg(L(`已清理 ${r?.cleaned ?? r?.removed ?? 0} 条残留`, `Cleaned ${r?.cleaned ?? r?.removed ?? 0}`))
setData(await api('GET', '/diagnostics/health-check'))} catch (e) { setMsg(e?.message || L('清理失败', 'Clean failed')) }
finally { setBusy(false) }}
const copyBundle = async () => {setOpen(true); setBusy(true); setMsg('')
try {const txt = JSON.stringify(await api('GET', '/diagnostics/bundle'), null, 2)
if (navigator.clipboard?.writeText) {
try { await navigator.clipboard.writeText(txt); setMsg(L(`已复制脱敏诊断报告（${txt.length} B）`, `Copied (${txt.length} B)`)) }
catch { setMsg(L('剪贴板写入失败，请手动调用 GET /diagnostics/bundle', 'Clipboard unavailable')) }} else {setMsg(L('当前环境剪贴板不可用，请调用 GET /diagnostics/bundle', 'Clipboard unavailable'))}} catch (e) { setMsg(e?.message || L('导出失败', 'Export failed')) }
finally { setBusy(false) }}
const probeCap = async () => {const m = probeModel.trim()
if (!m) return
setProbeBusy(true); setProbeRes(null); setMsg('')
try { setProbeRes(await api('POST', '/models/probe-capabilities', { model: m })) }
catch (e) { setMsg(e?.message || L('探针失败', 'Probe failed')) }
finally { setProbeBusy(false) }}
const sc = data?.score
const scTone = sc >= 80 ? 'ok' : (sc >= 50 ? 'warn' : 'bad')
const checks = Array.isArray(data?.checks) ? data.checks : []
const cap = probeRes?.capabilities || probeRes
const capTone = (v) => (v === true ? 'ok' : (v === false ? 'bad' : ''))
const ttft = probeRes?.ttftMs ?? cap?.ttftMs ?? probeRes?.ttft
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('健康体检', 'Health Check')),
sc != null ? h(Tag, { text: `${sc}/100`, tone: scTone }) : null,
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void copyBundle() }, L('复制脱敏诊断报告', 'Copy report')),h('button', { type: 'button', className: 'dmp-btn sm primary', disabled: busy, onClick: () => void run() }, L('立即体检', 'Check now')),
data ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Hide') : L('展开', 'Show')) : null),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 6 } },
busy && !checks.length ? h('div', { className: 'dmp-sub' }, L('体检中…', 'Checking…')) : null,checks.map((c) => h('div', { key: c.id, className: 'dmp-inline', style: { gap: 8, fontSize: 12, flexWrap: 'wrap' } },h(Tag, { text: c.status, tone: c.status === 'fail' ? 'bad' : c.status }),h('strong', null, c.label),
h('span', { className: 'dmp-sub' }, c.message),c.id === 'revoked_keys_in_engine' && c.status === 'fail'
? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void cleanRevoked() }, L('一键清理残留', 'Clean leftovers'))
: null)),h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap', paddingTop: 4, borderTop: '1px solid var(--dmp-line)' } },h('span', { className: 'dmp-sub', style: { fontSize: 12 } }, L('模型能力实测探针', 'Capability Probe')),
h('input', { className: 'dmp-input', style: { width: 180 }, placeholder: 'provider/model', value: probeModel, onChange: (e) => setProbeModel(e.target.value) }),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: probeBusy || !probeModel.trim(), onClick: () => void probeCap() }, probeBusy ? L('实测中…', 'Probing…') : L('实测能力', 'Probe')),cap ? h('span', { className: 'dmp-inline', style: { gap: 4, flexWrap: 'wrap' } },
h(Tag, { text: 'Tools', tone: capTone(cap.tools ?? cap.toolCalling) }),h(Tag, { text: 'JSON', tone: capTone(cap.json ?? cap.jsonMode) }),h(Tag, { text: 'StreamUsage', tone: capTone(cap.streamUsage) }),h(Tag, { text: 'Reasoning', tone: capTone(cap.reasoning ?? cap.thinking) }),
ttft != null ? h(Tag, { text: `TTFT:${Math.round(Number(ttft))}ms` }) : null) : null),
msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)}
function ModelAliasesCard () {const [open, setOpen] = useState(false)
const [items, setItems] = useState([])
const [alias, setAlias] = useState('')
const [targetsInput, setTargetsInput] = useState('')
const [busy, setBusy] = useState(false)
const [msg, setMsg] = useState('')
const load = useCallback(async () => {try {const r = await api('GET', '/aliases')
setItems(Array.isArray(r?.aliases) ? r.aliases : (Array.isArray(r?.items) ? r.items : (Array.isArray(r) ? r : [])))} catch (e) { setMsg(e?.message || L('加载别名失败', 'Failed to load aliases')) }}, [])
useEffect(() => { if (open) void load() }, [open, load])
const save = async () => {const a = alias.trim()
const targets = targetsInput.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean)
if (!a || !targets.length) return
setBusy(true); setMsg('')
try {await api('POST', '/aliases/upsert', { alias: a, targets })
setAlias(''); setTargetsInput(''); setMsg(L('已保存别名。', 'Alias saved.')); await load()} catch (e) { setMsg(e?.message || L('保存失败', 'Save failed')) }
finally { setBusy(false) }}
const del = async (a) => {setBusy(true); setMsg('')
try {await api('POST', '/aliases/delete', { alias: a })
await load()} catch (e) { setMsg(e?.message || L('删除失败', 'Delete failed')) }
finally { setBusy(false) }}
return h('section', { className: 'dmp-section', style: { marginBottom: 12 } },h('div', { className: 'dmp-section-title' },h('span', null, L('模型别名与通配映射', 'Model Aliases')),items.length ? h(Tag, { text: String(items.length) }) : null,h('span', { className: 'dmp-grow' }),
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => setOpen((v) => !v) }, open ? L('收起', 'Hide') : L('展开配置', 'Configure'))),open ? h('div', { className: 'dmp-section-body', style: { display: 'grid', gap: 6 } },h('div', { className: 'dmp-inline', style: { gap: 6, flexWrap: 'wrap' } },
h('input', { className: 'dmp-input', style: { width: 140 }, placeholder: 'gpt-4o* / alias/daily', value: alias, onChange: (e) => setAlias(e.target.value) }),
h('input', { className: 'dmp-input', style: { flex: 1, minWidth: 160 }, placeholder: 'p1/m1,p2/m2', value: targetsInput, onChange: (e) => setTargetsInput(e.target.value) }),
h('button', { type: 'button', className: 'dmp-btn sm primary', disabled: busy || !alias.trim() || !targetsInput.trim(), onClick: () => void save() }, L('保存', 'Save'))),items.length ? items.map((x) => {const tg = Array.isArray(x?.targets) ? x.targets : (x?.target ? [x.target] : [])
return h('div', { key: x.alias, className: 'dmp-inline', style: { gap: 6, fontSize: 12, flexWrap: 'wrap' } },h('strong', null, x.alias),x.isWildcard ? h(Tag, { text: L('通配', 'wildcard'), tone: 'warn' }) : null,
h('span', { className: 'dmp-sub' }, `-> ${tg.join(' → ')}`),
h('span', { className: 'dmp-grow' }),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void del(x.alias) }, L('删除', 'Delete')))}) : h('div', { className: 'dmp-sub', style: { fontSize: 12 } }, L('暂无别名映射。', 'No aliases configured.')),
msg ? h('div', { className: 'dmp-row-meta' }, msg) : null) : null)}
function DiagTab () {const [f, setF] = useState(null)
const [hl, setHl] = useState(null)
const [ep, setEp] = useState(null)
const [showWaste, setShowWaste] = useState(true)
const [showCodex, setShowCodex] = useState(false)
const [showOrch, setShowOrch] = useState(false)
const [showVision, setShowVision] = useState(false)
const [showWeb, setShowWeb] = useState(false)
const [showTokenSaver, setShowTokenSaver] = useState(true)
const [showRawHealth, setShowRawHealth] = useState(false)
useEffect(() => {let alive = true
api('GET', '/failures?limit=50').then((r) => { if (alive) setF(r) }).catch(() => { if (alive) setF(null) })
api('GET', '/models/health').then((r) => { if (alive) setHl(r) }).catch(() => { if (alive) setHl(null) })
api('GET', '/endpoints').then((r) => { if (alive) setEp(r) }).catch(() => { if (alive) setEp(null) })
api('GET', '/credit/current').then((r) => {if (!alive) return
setShowWaste(!r || r.showWasteTab !== false)
setShowCodex(r?.showCodexTab === true)}).catch(() => {})
api('GET', '/orchestrator/config').then((r) => { if (alive) setShowOrch(r?.config?.enabled === true) }).catch(() => {})
api('GET', '/vision-bridge/config').then((r) => { if (alive) setShowVision(r?.config?.enabled === true) }).catch(() => {})
api('GET', '/web-bridge/config').then((r) => { if (alive) setShowWeb(r?.config?.enabled === true) }).catch(() => {})
api('GET', '/token-saver/config').then((r) => { if (alive) setShowTokenSaver(r?.config?.enabled !== false) }).catch(() => {})
return () => { alive = false }}, [])
const toggleWaste = async (on) => {setShowWaste(on)
try { await api('POST', '/credit/config', { showWasteTab: on }) } catch {   }
if (window.__dmpHideWaste) window.__dmpHideWaste(!on)}
const toggleCodex = async (on) => {setShowCodex(on)
try {await api('POST', '/credit/config', { showCodexTab: on })
if (window.__dmpSetCodexEnabled) window.__dmpSetCodexEnabled(on)} catch {setShowCodex(!on)}}
const toggleOrch = async (on) => {setShowOrch(on)
try {await api('POST', '/orchestrator/config', { enabled: on })
if (window.__dmpSetOrchestratorEnabled) window.__dmpSetOrchestratorEnabled(on)
else notifyOrchestratorChanged(on)} catch {setShowOrch(!on)}}
const toggleVision = async (on) => {setShowVision(on)
try {await api('POST', '/vision-bridge/config', { enabled: on })
if (window.__dmpSetVisionEnabled) window.__dmpSetVisionEnabled(on)
else notifyVisionChanged(on)} catch {setShowVision(!on)}}
const toggleWeb = async (on) => {setShowWeb(on)
try {await api('POST', '/web-bridge/config', { enabled: on })
if (window.__dmpSetWebEnabled) window.__dmpSetWebEnabled(on)
else notifyWebChanged(on)} catch {setShowWeb(!on)}}
const toggleTokenSaver = async (on) => {setShowTokenSaver(on)
try {await api('POST', '/token-saver/config', { enabled: on })
if (window.__dmpSetTokenSaverEnabled) window.__dmpSetTokenSaverEnabled(on)
else notifyTokenSaverChanged(on)} catch {setShowTokenSaver(!on)}}
const items = normalizeFailures(f)
const brokenCount = hl?.broken ? Object.keys(hl.broken).length : 0
const proofCount = hl?.proof ? Object.keys(hl.proof).length : 0
return h('div', null,h('div', { className: 'dmp-cards' },h('div', { className: 'dmp-stat' }, h('b', null, ep?.local ? L('本机网关', 'Local gateway') : '—'), h('span', null, ep?.local || '')),h('div', { className: 'dmp-stat' }, h('b', null, String(items.length)), h('span', null, L('最近失败', 'Recent failures'))),
h('div', { className: 'dmp-stat' }, h('b', null, String(brokenCount)), h('span', null, L('异常模型', 'Broken models'))),h('div', { className: 'dmp-stat' }, h('b', null, String(proofCount)), h('span', null, L('健康记录', 'Health records')))),h(HealthCheckCard),h(ModelAliasesCard),h(GatewayTraceCard),h(SmartRouterCard),
h(BudgetGuardCard),h(PrivacyGuardCard),h(CatalogRadarCard),h(KvCacheInspectorCard),h(ModelArenaCard),h(HooksRulesCard),h(CostAttributionCard),h(TraceReplayCard),h(AccountPoolCard),h(WebCdpProfilesCard),h(NotificationsCard),h(LanGatewayCard),h(QuotaDrainerCard),h(ConfigBackupCard),
h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' }, h('span', null, L('最近失败请求', 'Recent failures'))),h('div', { className: 'dmp-section-body' },items.length ? h('div', { className: 'dmp-scroll' }, h('table', { className: 'dmp-table' },
h('thead', null, h('tr', null, h('th', null, L('时间', 'Time')), h('th', null, L('来源', 'Provider')), h('th', null, L('模型', 'Model')), h('th', null, L('错误', 'Error')))),h('tbody', null, items.slice(0, 25).map((x, i) => h('tr', { key: i },h('td', null, fmtTime(x.t || x.at)),
h('td', null, x.provider || x.source || x.k || ''),h('td', null, x.model || x.m || ''),h('td', null, String(x.message || x.error || x.e || '').slice(0, 100)))))))
: h('div', { className: 'dmp-note' }, L('没有失败记录。', 'No failures.')))),h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' },h('span', null, L('模型健康明细', 'Model health')),h('span', { className: 'dmp-grow' }),
h('button', { className: 'dmp-btn sm', onClick: () => setShowRawHealth((v) => !v) }, showRawHealth ? L('收起 JSON', 'Hide JSON') : L('查看 JSON', 'View JSON'))),showRawHealth ? h('div', { className: 'dmp-section-body' },h('div', { className: 'dmp-pre' }, hl ? JSON.stringify(hl, null, 2).slice(0, 3000) : '—')) : null),
h('section', { className: 'dmp-section' },h('div', { className: 'dmp-section-title' }, h('span', null, L('网关配置与同步', 'Gateway config & sync'))),h('div', { className: 'dmp-section-body' }, h(EngineTab))),h('div', { className: 'dmp-inline', style: { marginTop: 12 } },
h(Switch, { on: showWaste, onClick: () => void toggleWaste(!showWaste) }),h('span', { className: 'dmp-note', style: { margin: 0 } }, L('显示「减少积分浪费」页签（可选功能）', 'Show the "Save credits" tab (optional)'))),h('div', { className: 'dmp-inline', style: { marginTop: 10, flexWrap: 'wrap' } },
h(Switch, { on: showCodex, onClick: () => void toggleCodex(!showCodex) }),h('span', { className: 'dmp-note', style: { margin: 0 } }, L('显示「导入到 Codex」页签（可选功能，开启后可将已接入供应商导入到 Codex；关闭仅隐藏页签）', 'Show the "Import to Codex" tab (optional; hiding does not unsync Codex)')),
showCodex ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => requestOpenTab('codex') }, L('前往导入 Codex', 'Open Codex import')) : null),h('div', { className: 'dmp-inline', style: { marginTop: 10, flexWrap: 'wrap' } },h(Switch, { on: showOrch, onClick: () => void toggleOrch(!showOrch) }),
h('span', { className: 'dmp-note', style: { margin: 0 } }, L('启用「双模型编排 Orchestrator」（可选功能，开启后显示配置页签与对话框开关）', 'Enable Dual-Model Orchestrator (optional; shows config tab & chat toggle)')),
showOrch ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => requestOpenTab('orchestrator') }, L('前往配置模型', 'Configure models')) : null),h('div', { className: 'dmp-inline', style: { marginTop: 10, flexWrap: 'wrap' } },h(Switch, { on: showVision, onClick: () => void toggleVision(!showVision) }),
h('span', { className: 'dmp-note', style: { margin: 0 } }, L('启用「视觉桥接 Vision Bridge」（让纯文本模型识图：网关透明转写 + dmp_inspect_image 追问工具）', 'Enable Vision Bridge (gateway image rewriting + dmp_inspect_image follow-up tool)')),
showVision ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => requestOpenTab('vision') }, L('前往配置视觉模型', 'Configure vision model')) : null),h('div', { className: 'dmp-inline', style: { marginTop: 10, flexWrap: 'wrap' } },h(Switch, { on: showWeb, onClick: () => void toggleWeb(!showWeb) }),
h('span', { className: 'dmp-note', style: { margin: 0 } }, L('启用「联网搜索 Web Search」（4 层多引擎搜索与抓取 + 低倍率模型摘要省积分）', 'Enable Web Search (4-layer multi-engine search/fetch + credit-saving summary)')),
showWeb ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => requestOpenTab('web') }, L('前往配置联网搜索', 'Configure web search')) : null),h('div', { className: 'dmp-inline', style: { marginTop: 10, flexWrap: 'wrap' } },
h(Switch, { on: showTokenSaver, onClick: () => void toggleTokenSaver(!showTokenSaver) }),h('span', { className: 'dmp-note', style: { margin: 0 } }, L('启用「Token节省」（RTK 日志压缩 / 旧输出折叠 / Repo Map / 事实记忆 / 低频 /compact 与缓存提醒）', 'Enable Token Saver (RTK / masking / Repo Map / fact memo / gentle alerts)')),
showTokenSaver ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => requestOpenTab('tokensaver') }, L('前往配置 Token 节省', 'Configure Token Saver')) : null))}
const ICON_DATA_URL = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCIgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0Ij4KICA8ZGVmcz4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0iZyIgeDE9IjAiIHkxPSIwIiB4Mj0iMSIgeTI9IjEiPgogICAgICA8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiM1YjdjZmEiLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjM2I0YmM4Ii8+CiAgICA8L2xpbmVhckdyYWRpZW50PgogIDwvZGVmcz4KICA8cmVjdCB4PSIyIiB5PSIyIiB3aWR0aD0iNjAiIGhlaWdodD0iNjAiIHJ4PSIxNCIgZmlsbD0idXJsKCNnKSIvPgogIDxwYXRoIGQ9Ik0xOCAzOGwxMC0xMiA3IDggMTEtMTQiIGZpbGw9Im5vbmUiIHN0cm9rZT0iI2ZmZiIgc3Ryb2tlLXdpZHRoPSI0LjUiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPgogIDxjaXJjbGUgY3g9IjE4IiBjeT0iMzgiIHI9IjMuNSIgZmlsbD0iI2ZmZiIvPgogIDxjaXJjbGUgY3g9IjI4IiBjeT0iMjYiIHI9IjMuNSIgZmlsbD0iI2ZmZiIvPgogIDxjaXJjbGUgY3g9IjM1IiBjeT0iMzQiIHI9IjMuNSIgZmlsbD0iI2ZmZiIvPgogIDxjaXJjbGUgY3g9IjQ2IiBjeT0iMjAiIHI9IjMuNSIgZmlsbD0iI2ZmZiIvPgo8L3N2Zz4K'
class SettingsBoundary extends React.Component {constructor (props) { super(props); this.state = { failed: false } }
static getDerivedStateFromError () { return { failed: true } }
render () {if (!this.state.failed) return this.props.children
return h('div', { className: 'dmp-root', role: 'alert' },h('p', null, L('供应商设置页加载异常，其他页面不受影响。', 'Provider settings could not render.')),h('button', { className: 'dmp-btn', onClick: () => this.setState({ failed: false }) }, L('重试', 'Retry')))}}
function SafeSettings () { return h(SettingsBoundary, null, h(SettingsSection)) }
function SettingsSection () {const rootRef = useRef(null)
const [tab, setTab] = useState('providers')
const [detailId, setDetailId] = useState(() => consumeOpenProvider() || null)
const [reloadKey, setReloadKey] = useState(0)
const [showWaste, setShowWaste] = useState(true)
const [showCodex, setShowCodex] = useState(false)
const [showOrchestrator, setShowOrchestrator] = useState(false)
const [showVision, setShowVision] = useState(false)
const [showWeb, setShowWeb] = useState(false)
const [showTokenSaver, setShowTokenSaver] = useState(true)
const [backendVer, setBackendVer] = useState('')
const [wide, setWide] = useState(() => {try { return window.localStorage?.getItem('dmp:wideLayout') !== '0' } catch { return true }})
const toggleWide = () => {setWide((prev) => {const next = !prev
try { window.localStorage?.setItem('dmp:wideLayout', next ? '1' : '0') } catch {   }
return next
})}
useEffect(() => {if (!wide || typeof document === 'undefined' || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function' || !rootRef.current) return undefined
const tagged = []
const clearTags = () => {for (const el of tagged) {try { el.removeAttribute('data-dmp-widen') } catch {   }}
tagged.length = 0
}
const applyWide = () => {clearTags()
const rootEl = rootRef.current
if (!rootEl || typeof rootEl.getBoundingClientRect !== 'function') return
const rootRect = rootEl.getBoundingClientRect()
if (rootRect.width <= 0) return
if (rootRect.width >= 760) return
const vw = window.innerWidth || 1280
const vh = window.innerHeight || 800
const targetW = Math.min(1140, Math.floor(vw * 0.92))
const contentCandidates = []
let dialogEl = null
let el = rootEl.parentElement
for (let hops = 0; el && hops < 18 && el !== document.body && el !== document.documentElement; hops++, el = el.parentElement) {if (el.id === 'root' || el.id === 'app') break
const rect = el.getBoundingClientRect()
if (rect.width >= vw * 0.96 && rect.height >= vh * 0.96) continue
const cs = window.getComputedStyle(el)
const maxW = cs && cs.maxWidth && cs.maxWidth.endsWith('px') ? parseFloat(cs.maxWidth) : NaN
const parentRect = el.parentElement && typeof el.parentElement.getBoundingClientRect === 'function'
? el.parentElement.getBoundingClientRect()
: null
const isTopModalChild = !!(parentRect && parentRect.width >= vw * 0.94 && parentRect.height >= vh * 0.94)
const isDialog = rect.width >= 520 && rect.width < targetW && rect.height >= 360 && (el.getAttribute('role') === 'dialog' ||
el.getAttribute('aria-modal') === 'true' ||
isTopModalChild
)
if (isDialog) {dialogEl = el
break
}
if (Number.isFinite(maxW) && maxW > 0 && maxW < 1000 && rect.width <= rootRect.width + 160) {contentCandidates.push(el)}}
if (dialogEl) {dialogEl.setAttribute('data-dmp-widen', 'dialog')
tagged.push(dialogEl)}
for (const c of contentCandidates) {c.setAttribute('data-dmp-widen', 'content')
tagged.push(c)}
if (tagged.length) {const afterRoot = rootEl.getBoundingClientRect()
const boundRight = dialogEl ? dialogEl.getBoundingClientRect().right : vw
if (afterRoot.right > Math.min(boundRight, vw) + 2 || afterRoot.left < -2) {clearTags()}}}
applyWide()
const timer = setTimeout(applyWide, 80)
window.addEventListener('resize', applyWide)
return () => {clearTimeout(timer)
window.removeEventListener('resize', applyWide)
clearTags()}}, [wide])
useEffect(() => {ensureCss()
const onOpenReq = (req) => {if (req && typeof req === 'object') {if (req.provider) { setDetailId(req.provider); openRequest.provider = '' }
else if (req.tab) {setDetailId(null)
if (req.tab === 'codex') setShowCodex(true)
if (req.tab === 'orchestrator') setShowOrchestrator(true)
if (req.tab === 'vision') setShowVision(true)
if (req.tab === 'web') setShowWeb(true)
if (req.tab === 'tokensaver') setShowTokenSaver(true)
setTab(req.tab)
openRequest.tab = ''
}} else if (typeof req === 'string' && req) {setDetailId(req)
openRequest.provider = ''
}}
openListeners.add(onOpenReq)
const pending = consumeOpenProvider()
const pendingTab = consumeOpenTab()
if (pending) setDetailId(pending)
else if (pendingTab) {if (pendingTab === 'codex') setShowCodex(true)
if (pendingTab === 'orchestrator') setShowOrchestrator(true)
if (pendingTab === 'vision') setShowVision(true)
if (pendingTab === 'web') setShowWeb(true)
if (pendingTab === 'tokensaver') setShowTokenSaver(true)
setTab(pendingTab)}
api('GET', '/credit/current').then((r) => {setShowWaste(!r || r.showWasteTab !== false)
setShowCodex(r?.showCodexTab === true)}).catch(() => {})
api('GET', '/orchestrator/config').then((r) => setShowOrchestrator(r?.config?.enabled === true)).catch(() => {})
api('GET', '/vision-bridge/config').then((r) => setShowVision(r?.config?.enabled === true)).catch(() => {})
api('GET', '/web-bridge/config').then((r) => setShowWeb(r?.config?.enabled === true)).catch(() => {})
api('GET', '/token-saver/config').then((r) => setShowTokenSaver(r?.config?.enabled !== false)).catch(() => {})
api('GET', '/overview').then((r) => setBackendVer(r?.backendVersion || 'old')).catch(() => {})
window.__dmpHideWaste = (hide) => setShowWaste(!hide)
window.__dmpSetCodexEnabled = (on) => {setShowCodex(!!on)
if (!on) setTab((cur) => (cur === 'codex' ? 'providers' : cur))}
window.__dmpSetOrchestratorEnabled = (on) => {setShowOrchestrator(!!on)
if (!on) setTab((cur) => (cur === 'orchestrator' ? 'providers' : cur))
notifyOrchestratorChanged(!!on)}
window.__dmpSetVisionEnabled = (on) => {setShowVision(!!on)
if (!on) setTab((cur) => (cur === 'vision' ? 'providers' : cur))
notifyVisionChanged(!!on)}
window.__dmpSetWebEnabled = (on) => {setShowWeb(!!on)
if (!on) setTab((cur) => (cur === 'web' ? 'providers' : cur))
notifyWebChanged(!!on)}
window.__dmpSetTokenSaverEnabled = (on) => {setShowTokenSaver(!!on)
if (!on) setTab((cur) => (cur === 'tokensaver' ? 'providers' : cur))
notifyTokenSaverChanged(!!on)}
return () => {openListeners.delete(onOpenReq)
try { delete window.__dmpHideWaste } catch {   }
try { delete window.__dmpSetCodexEnabled } catch {   }
try { delete window.__dmpSetOrchestratorEnabled } catch {   }
try { delete window.__dmpSetVisionEnabled } catch {   }
try { delete window.__dmpSetWebEnabled } catch {   }
try { delete window.__dmpSetTokenSaverEnabled } catch {   }}}, [])
const tabs = [['providers', L('提供商', 'Providers')],['third', L('第三方添加', 'Add provider')],['checkin', L('签到与自动化', 'Check-in & Auto')],['usage', L('用量', 'Usage')],['credit', L('减少积分浪费', 'Save credits')],['codex', L('导入到 Codex', 'Import to Codex')],['orchestrator', L('双模型编排', 'Orchestrator')],
['vision', L('视觉桥接', 'Vision Bridge')],['web', L('联网搜索', 'Web Search')],['tokensaver', L('Token节省', 'Token Saver')],['diag', L('诊断', 'Diagnostics')],
].filter(([k]) => (k !== 'credit' || showWaste) && (k !== 'codex' || showCodex) && (k !== 'orchestrator' || showOrchestrator) && (k !== 'vision' || showVision) && (k !== 'web' || showWeb) && (k !== 'tokensaver' || showTokenSaver))
const cmpSemver = (a, b) => {if (a === 'old') return -1
if (b === 'old') return 1
const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0)
const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0)
const len = Math.max(pa.length, pb.length)
for (let i = 0; i < len; i++) {const d = (pa[i] || 0) - (pb[i] || 0)
if (d !== 0) return d < 0 ? -1 : 1
}
return 0
}
const verCmp = backendVer && backendVer !== PLUGIN_VERSION ? cmpSemver(backendVer, PLUGIN_VERSION) : 0
const verMismatch = verCmp !== 0
return h('div', { ref: rootRef, className: 'dmp-root' + (wide ? ' dmp-wide' : '') },h('div', { className: 'dmp-head' },h('div', { className: 'dmp-title' },'dsh-model-providers',h('span', { className: 'dmp-sub', style: { marginLeft: 8, fontWeight: 400 } }, 'v' + PLUGIN_VERSION)),h('div', { className: 'dmp-grow' }),
h('button', {type: 'button',className: 'dmp-btn',title: wide ? L('恢复默认窗口宽度', 'Restore default window width') : L('加宽设置窗口以完整显示表格', 'Widen settings window to fit full table'),onClick: toggleWide,}, wide ? L('紧凑窗口', 'Compact') : L('宽屏窗口', 'Wide view')),
h('button', { className: 'dmp-btn', onClick: () => setReloadKey((k) => k + 1) }, L('刷新数据', 'Reload'))),verMismatch ? h('div', { className: 'dmp-alert warn', style: { marginTop: 0, marginBottom: 10 } },verCmp > 0
? L(
`检测到界面缓存仍是旧版本（v${PLUGIN_VERSION}），后端服务已是 v${backendVer}；请按 Ctrl+Shift+R 强制刷新页面。`,
`UI cache is still v${PLUGIN_VERSION} while backend is v${backendVer}; press Ctrl+Shift+R to hard-refresh.`,
)
: L(
`检测到后端服务仍在运行旧版本（${backendVer === 'old' ? '<1.6.7' : 'v' + backendVer}），当前界面已是 v${PLUGIN_VERSION}；请完全退出并重新启动 DSH（仅按 Ctrl+Shift+R 刷新页面不会重启后端）。`,
`Backend is still running ${backendVer === 'old' ? '<1.6.7' : 'v' + backendVer} while UI is v${PLUGIN_VERSION}; please fully restart DSH.`,
)) : null,detailId
? h(Detail, { key: detailId + ':' + reloadKey, id: detailId, onBack: () => { setDetailId(null); setReloadKey((k) => k + 1) }, onOpen: (pid) => setDetailId(pid) })
: h(React.Fragment, null,h('div', { className: 'dmp-tabs' }, tabs.map(([k, lb]) => h('button', { key: k, className: 'dmp-tab' + (tab === k ? ' on' : ''), onClick: () => setTab(k) }, lb))),tab === 'providers' ? h(ProvidersTab, { onOpen: (pid) => setDetailId(pid), reloadKey }) : null,
tab === 'third' ? h(ThirdPartyTab, { onOpen: (pid) => setDetailId(pid), reloadKey }) : null,tab === 'checkin' ? h(CheckinTab, { key: reloadKey }) : null,tab === 'usage' ? h(UsageTab, { key: reloadKey }) : null,tab === 'credit' ? h(CreditTab, { key: reloadKey }) : null,
tab === 'codex' ? h(CodexTab, { key: reloadKey }) : null,tab === 'orchestrator' ? h(OrchestratorTab, { key: reloadKey }) : null,tab === 'vision' ? h(VisionBridgeTab, { key: reloadKey }) : null,tab === 'web' ? h(WebBridgeTab, { key: reloadKey }) : null,tab === 'tokensaver' ? h(TokenSaverTab, { key: reloadKey }) : null,
tab === 'diag' ? h(DiagTab, { key: reloadKey }) : null))}
function modelMultiplier (m) {if (!m || typeof m !== 'object') return null
for (const k of ['creditMultiplier', 'multiplier', 'priceMultiplier', 'rateMultiplier', 'billingMultiplier', 'creditRate', 'rate']) {const v = m[k]
if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
}
return null
}
const liveSelection = { provider: '', model: '', updatedAt: 0 }
function reportActiveModelSelection (providerId, modelId) {const p = String(providerId || '').trim()
const m = String(modelId || '').trim()
if (!p && !m) return
if (liveSelection.provider === p && liveSelection.model === m) return
liveSelection.provider = p
liveSelection.model = m
liveSelection.updatedAt = Date.now()
try {window.dispatchEvent(new CustomEvent('dmp:active-model-changed', { detail: { provider: p, model: m } }))} catch {   }}
function ModelBadge (props) {const model = (props && props.model) || {}
const provider = (props && props.provider) || {}
const placement = String((props && props.placement) || '').toLowerCase()
const isMenu = placement === 'menu'
const isPickerItem = isMenu || placement === 'option' || placement === 'item' || placement === 'list' || placement === 'picker'
const livePid = provider.id || provider.provider || ''
const liveMid = model.id || model.model || ''
useEffect(() => {if (!isPickerItem && (livePid || liveMid)) reportActiveModelSelection(livePid, liveMid)}, [isPickerItem, livePid, liveMid])
if (isMenu) return null
const name = model.name || model.label || model.id || ''
if (!name) return null
const mult = modelMultiplier(model)
return h('span', { className: 'dmp-chip', title: (provider.name || '') + ' · ' + name + (mult ? ' ×' + mult : '') },h('span', null, name),mult ? h('span', { className: 'dmp-chip-x' }, ' ×' + mult) : null)}
let _cachedModelEl = null
function readModelText () {try {if (_cachedModelEl && _cachedModelEl.isConnected) {const ct = (_cachedModelEl.textContent || '').trim()
if (ct && ct.length <= 90) return ct
}
const direct = document.querySelector('[class*="triggerLabel"],[class*="triggerText"],[class*="modelTrigger"],[class*="modelName"]')
if (direct) {const t = (direct.textContent || '').trim()
if (t) { _cachedModelEl = direct; return t }}
const buttons = document.querySelectorAll('button,[role="button"]')
let best = ''
let bestEl = null
for (const el of buttons) {const t = (el.textContent || '').trim()
if (!t || t.length > 90) continue
if (/[·|]\s*[x×]\s*0?\.\d+/.test(t) || /[·|]\s*\d+(?:\.\d+)?\s*[x×]/i.test(t) || /^[^·|\n]{2,40}\s*·\s*[x×]/.test(t)) {if (!best || t.length < best.length) { best = t; bestEl = el }}}
_cachedModelEl = bestEl
return best
} catch { return '' }}
function ModelRateChip () {const [text, setText] = useState(() => readModelText())
useEffect(() => {const tick = () => { if (!isPageHidden()) setText(readModelText() || '') }
const onVis = () => { if (!isPageHidden()) setText(readModelText() || '') }
tick()
const t = setInterval(tick, 15000)
if (typeof document !== 'undefined' && document.addEventListener) {document.addEventListener('visibilitychange', onVis)}
return () => {clearInterval(t)
if (typeof document !== 'undefined' && document.removeEventListener) {document.removeEventListener('visibilitychange', onVis)}}}, [])
if (!text) return null
const parts = text.split(/\s*·\s*/).filter(Boolean)
const name = parts[0] || text
const rate = parts.slice(1).join(' · ')
return h('span', { className: 'dmp-chip', title: text },h('span', null, name.replace(/\s+/g, ' ').slice(0, 42)),rate ? h('span', { className: 'dmp-chip-x' }, ' ' + rate) : null)}
function readCurrentSessionId () {try {const v = JSON.parse(localStorage.getItem('dsh.sessions.current') || '{}')
return String(v.sessionId || '').trim()} catch {return ''
}}
function OrchestratorChipBody ({ sessionIdProp, slot }) {ensureCss()
const [status, setStatus] = useState(null)
const [open, setOpen] = useState(false)
const [busy, setBusy] = useState(false)
const [err, setErr] = useState('')
const wrapRef = useRef(null)
const reqSeq = useRef(0)
const resolveSid = useCallback(() => String(sessionIdProp || readCurrentSessionId() || '').trim(), [sessionIdProp])
const load = useCallback(() => {const sid = resolveSid()
const seq = ++reqSeq.current
const qs = sid ? '?session=' + encodeURIComponent(sid) : ''
return api('GET', '/orchestrator/status' + qs).then((res) => {if (seq === reqSeq.current) setStatus(res)}).catch(() => {if (seq === reqSeq.current) setStatus((prev) => prev || { enabled: false })})}, [resolveSid])
useEffect(() => {void load()
const unsubSse = typeof subscribeDmpEvents === 'function'
? subscribeDmpEvents(['trace'], () => { if (!isPageHidden()) void load() })
: () => {}
const onChanged = () => { void load() }
const onVis = () => { if (!isPageHidden()) void load() }
window.addEventListener('dmp:orchestrator-changed', onChanged)
window.addEventListener('focus', onChanged)
if (typeof document !== 'undefined' && document.addEventListener) {document.addEventListener('visibilitychange', onVis)}
return () => {unsubSse()
window.removeEventListener('dmp:orchestrator-changed', onChanged)
window.removeEventListener('focus', onChanged)
if (typeof document !== 'undefined' && document.removeEventListener) {document.removeEventListener('visibilitychange', onVis)}
reqSeq.current++
}}, [load])
const wantPos = status?.chipPosition === 'left' ? 'left' : 'right'
const showChip = status?.showChip !== false
const slotMatch = !slot || wantPos === slot
useEffect(() => {if (!status || status.enabled !== true || !showChip || !slotMatch) return undefined
const timer = setInterval(() => { if (!isPageHidden()) void load() }, 10000)
return () => clearInterval(timer)}, [status && status.enabled === true, showChip, slotMatch, load])
useEffect(() => {if (!open) return undefined
void load()
const onDoc = (e) => { if (wrapRef.current && typeof wrapRef.current.contains === 'function' && !wrapRef.current.contains(e.target)) setOpen(false) }
const onEsc = (e) => { if (e.key === 'Escape') setOpen(false) }
document.addEventListener('mousedown', onDoc)
window.addEventListener('keydown', onEsc)
return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onEsc) }}, [open, load])
if (!status || status.enabled !== true || !showChip || !slotMatch) return null
const sess = status.session || {}
const presets = Array.isArray(status.presets) ? status.presets : []
const activePreset = presets.find((p) => p.id === (sess.presetId || status.activePresetId)) || presets[0] || null
const active = sess.active === true
const phase = sess.phase === 'execute' ? 'execute' : 'plan'
const configured = sess.configured === true
const updateSession = async (patch) => {const sid = resolveSid()
if (!sid) {setErr(L('当前未检测到会话 ID，请先发送一条消息或切换会话。', 'No active session ID detected.'))
return
}
const seq = ++reqSeq.current
setBusy(true); setErr('')
try {const res = await api('POST', '/orchestrator/session', { sessionId: sid, ...patch })
if (seq === reqSeq.current) setStatus(res)} catch (e) {if (seq === reqSeq.current) setErr(e?.message || L('切换编排状态失败', 'Failed to update orchestrator state'))} finally {setBusy(false)}}
const moveChip = async (nextPos) => {++reqSeq.current
setBusy(true); setErr('')
try {await api('POST', '/orchestrator/config', { chipPosition: nextPos })
setOpen(false)
notifyOrchestratorChanged(true)} catch (e) {setErr(e?.message || L('调整开关位置失败', 'Failed to move toggle'))} finally {setBusy(false)}}
const shortEpLabel = (ep, label) => {if (label) return label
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
const pop = open ? h('div', { className: popCls },h('div', { className: 'dmp-credit-head' },h(OrchIcon),h('span', { className: 'dmp-credit-title' }, L('双模型编排', 'Orchestrator')),h('span', { className: 'dmp-tag ' + tagCls }, tagText),h('span', { className: 'dmp-grow' }),
h(Switch, { on: active, onClick: () => { if (!busy) void updateSession({ active: !active }) } })),presets.length ? h('div', { style: { marginBottom: 6 } },h('select', {className: 'dmp-select',value: activePreset?.id || '',disabled: busy,onChange: (e) => void updateSession({ presetId: e.target.value }),
}, presets.map((p) => h('option', { key: p.id, value: p.id }, p.name)))) : null,h('div', { className: 'dmp-orch-pipe' },h('div', { className: 'dmp-orch-pipe-box plan' + (active && phase === 'plan' ? ' now' : '') },h('span', { className: 'dmp-orch-pipe-role' }, L('规划 · Plan', 'Plan')),
h('span', { className: 'dmp-orch-pipe-model', title: pName }, pName),h('span', { className: 'dmp-orch-pipe-meta' }, [pRate, pEffort ? effortDisplayLabel(pEffort) : ''].filter(Boolean).join(' · ') || L('默认档位', 'Default'))),h('span', { className: 'dmp-orch-pipe-arrow' }, '→'),
h('div', { className: 'dmp-orch-pipe-box exec' + (active && phase === 'execute' ? ' now' : '') },h('span', { className: 'dmp-orch-pipe-role' }, L('执行 · Exec', 'Exec')),h('span', { className: 'dmp-orch-pipe-model', title: eName }, eName),
h('span', { className: 'dmp-orch-pipe-meta' }, [eRate, eEffort ? effortDisplayLabel(eEffort) : ''].filter(Boolean).join(' · ') || L('默认档位', 'Default')))),active ? h('div', { className: 'dmp-credit-sub', style: { marginLeft: 2, marginTop: 4 } },
L(`已执行 ${sess.execSteps || 0} 步 · 重规划 ${sess.replanCount || 0}/${sess.maxReplans || 0}`,
`Steps ${sess.execSteps || 0} · Replans ${sess.replanCount || 0}/${sess.maxReplans || 0}`)) : null,
sess.lastWarning ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2 } }, sess.lastWarning) : null,!configured ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2 } }, L('请先配置规划模型与执行模型。', 'Configure Planner and Executor models first.')) : null,
err ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2, color: '#dc2626' } }, err) : null,h('div', { className: 'dmp-credit-foot', style: { flexWrap: 'wrap' } },
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => { setOpen(false); requestOpenTab('orchestrator') } }, L('配置模型', 'Configure')),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void moveChip(wantPos === 'left' ? 'right' : 'left') },
wantPos === 'left' ? L('移到右侧', 'Move right') : L('移到左侧', 'Move left')),active && phase === 'execute'
? h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void updateSession({ resetPhase: true }) }, L('回到规划', 'Back to Plan'))
: null)) : null
return h('span', { ref: wrapRef, className: 'dmp-chip-wrap' },h('button', {type: 'button',className: chipCls,title: tipText,onClick: () => setOpen((v) => !v),}, h(OrchIcon), h('span', { className: 'dmp-chip-dot' }), h('span', null, chipText)),pop)}
function OrchestratorChipWithHook ({ useSession, sessionIdProp, slot }) {const sid = useSession((s) => (s && (s.id || s.sessionId)) || '')
return h(OrchestratorChipBody, { sessionIdProp: sid || sessionIdProp || '', slot })}
function OrchestratorChip (props) {const slot = props && props.slot ? props.slot : ''
if (props && typeof props.useSession === 'function') {return h(OrchestratorChipWithHook, { useSession: props.useSession, sessionIdProp: props.sessionId || '', slot })}
return h(OrchestratorChipBody, { sessionIdProp: (props && props.sessionId) || '', slot })}
function OrchestratorChipRight (props) {return h(OrchestratorChip, { ...(props || {}), slot: 'right' })}
function OrchestratorChipLeft (props) {return h(OrchestratorChip, { ...(props || {}), slot: 'left' })}
function VisionIcon () {return h('svg', {width: 13,height: 13,viewBox: '0 0 16 16',fill: 'none',stroke: 'currentColor',strokeWidth: 1.5,strokeLinecap: 'round',strokeLinejoin: 'round','aria-hidden': 'true',style: { flex: 'none', display: 'block' },},
h('path', { d: 'M1.5 8s2.6-4.5 6.5-4.5S14.5 8 14.5 8s-2.6 4.5-6.5 4.5S1.5 8 1.5 8Z' }),h('circle', { cx: 8, cy: 8, r: 2 }))}
function VisionChipBody ({ slot }) {ensureCss()
const [status, setStatus] = useState(null)
const [models, setModels] = useState([])
const [open, setOpen] = useState(false)
const [busy, setBusy] = useState(false)
const [err, setErr] = useState('')
const wrapRef = useRef(null)
const reqSeq = useRef(0)
const load = useCallback((withModels = false) => {const seq = ++reqSeq.current
const pCfg = api('GET', '/vision-bridge/config')
const pMod = withModels ? api('GET', '/vision-bridge/models').catch(() => ({ models: [] })) : Promise.resolve(null)
return Promise.all([pCfg, pMod]).then(([res, cat]) => {if (seq !== reqSeq.current) return
setStatus(res)
if (cat && Array.isArray(cat.models)) setModels(cat.models)}).catch(() => {if (seq === reqSeq.current) setStatus((prev) => prev || { config: { enabled: false } })})}, [])
useEffect(() => {void load(false)
const onChanged = () => { void load(false) }
const onVis = () => { if (!isPageHidden()) void load(false) }
window.addEventListener('dmp:vision-changed', onChanged)
window.addEventListener('focus', onChanged)
if (typeof document !== 'undefined' && document.addEventListener) {document.addEventListener('visibilitychange', onVis)}
return () => {window.removeEventListener('dmp:vision-changed', onChanged)
window.removeEventListener('focus', onChanged)
if (typeof document !== 'undefined' && document.removeEventListener) {document.removeEventListener('visibilitychange', onVis)}
reqSeq.current++
}}, [load])
const cfg = status?.config || null
const wantPos = cfg?.chipPosition === 'left' ? 'left' : 'right'
const showChip = cfg?.showChip !== false
const slotMatch = !slot || wantPos === slot
useEffect(() => {if (!open) return undefined
void load(true)
const onDoc = (e) => { if (wrapRef.current && typeof wrapRef.current.contains === 'function' && !wrapRef.current.contains(e.target)) setOpen(false) }
const onEsc = (e) => { if (e.key === 'Escape') setOpen(false) }
document.addEventListener('mousedown', onDoc)
window.addEventListener('keydown', onEsc)
return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onEsc) }}, [open, load])
if (!cfg || cfg.enabled !== true || !showChip || !slotMatch) return null
const presets = Array.isArray(cfg.presets) ? cfg.presets : []
const activePreset = presets.find((p) => p.id === cfg.activePresetId) || presets[0] || null
const active = cfg.active !== false
const mode = cfg.mode === 'always' ? 'always' : 'auto'
const readyEngines = (Array.isArray(status?.engines) ? status.engines : []).filter((e) => e && e.enabled && e.ready)
const configured = Boolean(cfg.primaryFastModel || cfg.primaryDeepModel || cfg.primaryModel || cfg.fallbackModel || readyEngines.length)
const st = status?.stats || {}
const degraded = Array.isArray(status?.degradedModels) ? status.degradedModels : []
const patchConfig = async (patch, closeAfter = false) => {++reqSeq.current
setBusy(true); setErr('')
try {const res = await api('POST', '/vision-bridge/config', patch)
setStatus(res)
if (closeAfter) setOpen(false)
notifyVisionChanged(res?.config?.enabled === true)} catch (e) {setErr(e?.message || L('更新视觉桥接状态失败', 'Failed to update vision bridge'))} finally {setBusy(false)}}
const shortInfo = (id) => {if (!id) return { name: L('未配置', 'Unconfigured'), meta: '' }
const hit = models.find((m) => m.id === id)
if (!hit) {const bare = String(id).includes('/') ? String(id).split('/').slice(1).join('/') : String(id)
return { name: bare, meta: '' }}
const mc = classifyVisionModel(hit)
const meta = [mc?.rateLabel || '', mc?.ctxLabel || ''].filter(Boolean).join(' · ')
return { name: mc?.shortName || hit.name || id, meta }}
const fastInfo = shortInfo(cfg.primaryFastModel || cfg.primaryModel)
const deepInfo = shortInfo(cfg.primaryDeepModel)
const fInfo = shortInfo(cfg.fallbackModel)
const chipText = L('识图', 'Vision')
const chipCls = 'dmp-chip dmp-chip-sub dmp-chip-btn' + (active ? (degraded.length ? ' dmp-chip-orch-warn' : (mode === 'always' ? ' dmp-chip-orch-exec' : ' dmp-chip-orch-plan')) : '')
const popCls = 'dmp-pop dmp-creditcard' + ((slot === 'left' || (!slot && wantPos === 'left')) ? ' dmp-pop-left' : '')
const tipText = activePreset
? L(`视觉桥接（${activePreset.name}）：粗 ${fastInfo.name} · 细 ${deepInfo.name} → 备 ${fInfo.name}`, `Vision Bridge (${activePreset.name}): F ${fastInfo.name} · D ${deepInfo.name} → B ${fInfo.name}`)
: L('切换视觉桥接（让纯文本模型识图）', 'Toggle Vision Bridge')
const pop = open ? h('div', { className: popCls },h('div', { className: 'dmp-credit-head' },h(VisionIcon),h('span', { className: 'dmp-credit-title' }, L('视觉桥接', 'Vision Bridge')),h('span', { className: 'dmp-tag ' + (!active ? '' : (degraded.length ? 'warn' : (mode === 'always' ? 'ok' : 'accent'))) },
!active ? L('已暂停', 'Off') : (degraded.length ? L('备用接管', 'Fallback') : (mode === 'always' ? L('强制', 'Always') : L('自动', 'Auto')))),h('span', { className: 'dmp-grow' }),h(Switch, { on: active, onClick: () => { if (!busy) void patchConfig({ active: !active }) } })),
presets.length ? h('div', { style: { marginBottom: 6 } },h('select', {className: 'dmp-select',value: activePreset?.id || '',disabled: busy,onChange: (e) => void patchConfig({ activePresetId: e.target.value }),}, presets.map((p) => h('option', { key: p.id, value: p.id }, p.name)))) : null,
h('div', { className: 'dmp-orch-pipe' },h('div', { className: 'dmp-orch-pipe-box plan' + (active && !degraded.length ? ' now' : '') },h('span', { className: 'dmp-orch-pipe-role' }, L('主用 · 粗读 / 细读', 'Primary · F / D')),
h('span', { className: 'dmp-orch-pipe-model', title: cfg.primaryFastModel || cfg.primaryModel || '' }, L(`粗：${fastInfo.name}`, `F: ${fastInfo.name}`)),
h('span', { className: 'dmp-orch-pipe-meta', title: cfg.primaryDeepModel || '' }, L(`细：${deepInfo.name}`, `D: ${deepInfo.name}`))),
h('span', { className: 'dmp-orch-pipe-arrow' }, '→'),h('div', { className: 'dmp-orch-pipe-box exec' + (active && degraded.length ? ' now' : '') },h('span', { className: 'dmp-orch-pipe-role' }, L('备用 · 秒切', 'Fallback')),h('span', { className: 'dmp-orch-pipe-model', title: cfg.fallbackModel || '' }, fInfo.name),
h('span', { className: 'dmp-orch-pipe-meta' }, fInfo.meta || L('自动接管', 'Failover')))),degraded.length ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2, color: '#d97706' } },
L(`主用暂不可用（${degraded[0].model} 冷却 ${degraded[0].remainingSec}s），正由备用接管。`, `Primary cooling down (${degraded[0].remainingSec}s); fallback active.`)) : null,
h('div', { className: 'dmp-inline', style: { gap: 6, marginTop: 6, alignItems: 'center' } },h('div', { className: 'dmp-seg-group' },h('button', {type: 'button',className: 'dmp-seg-btn' + (mode === 'auto' ? ' on' : ''),disabled: busy,onClick: () => { if (mode !== 'auto') void patchConfig({ mode: 'auto' }) },
}, L('自动', 'Auto')),h('button', {type: 'button',className: 'dmp-seg-btn' + (mode === 'always' ? ' on exec' : ''),disabled: busy,onClick: () => { if (mode !== 'always') void patchConfig({ mode: 'always' }) },}, L('强制', 'Always'))),h('span', { className: 'dmp-grow' }),
h('span', { className: 'dmp-credit-sub', style: { margin: 0 } },
L(`粗 ${st.fastCalls || 0} · 细 ${st.deepCalls || 0} · 兜底 ${st.fallbacks || 0} · 命中 ${st.cacheHits || 0}`, `F ${st.fastCalls || 0} · D ${st.deepCalls || 0} · FB ${st.fallbacks || 0} · H ${st.cacheHits || 0}`))),
!configured ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2 } }, L('请先配置主视觉模型。', 'Configure Primary VLM first.')) : null,err ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2, color: '#dc2626' } }, err) : null,h('div', { className: 'dmp-credit-foot', style: { flexWrap: 'wrap' } },
h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => { setOpen(false); requestOpenTab('vision') } }, L('配置模型', 'Configure')),h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void patchConfig({ chipPosition: wantPos === 'left' ? 'right' : 'left' }, true) },
wantPos === 'left' ? L('移到右侧', 'Move right') : L('移到左侧', 'Move left')))) : null
return h('span', { ref: wrapRef, className: 'dmp-chip-wrap' },h('button', {type: 'button',className: chipCls,title: tipText,onClick: () => setOpen((v) => !v),}, h(VisionIcon), h('span', { className: 'dmp-chip-dot' }), h('span', null, chipText)),pop)}
function VisionChipRight (props) {return h(VisionChipBody, { ...(props || {}), slot: 'right' })}
function VisionChipLeft (props) {return h(VisionChipBody, { ...(props || {}), slot: 'left' })}
function WebIcon () {return h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', style: { flex: 'none' } },h('circle', { cx: 8, cy: 8, r: 6.2 }),
h('path', { d: 'M1.8 8h12.4M8 1.8c1.8 2 1.8 10.4 0 12.4M8 1.8c-1.8 2-1.8 10.4 0 12.4' }))}
function WebBridgeChipBody ({ slot }) {ensureCss()
const [status, setStatus] = useState(null)
const [open, setOpen] = useState(false)
const [busy, setBusy] = useState(false)
const [err, setErr] = useState('')
const wrapRef = useRef(null)
const reqSeq = useRef(0)
const load = useCallback(() => {const seq = ++reqSeq.current
return api('GET', '/web-bridge/config').then((res) => {if (seq === reqSeq.current) setStatus(res)}).catch(() => {if (seq === reqSeq.current) setStatus((prev) => prev || { config: { enabled: false } })})}, [])
useEffect(() => {void load()
const onChanged = () => { void load() }
const onVis = () => { if (!isPageHidden()) void load() }
window.addEventListener('dmp:web-changed', onChanged)
window.addEventListener('focus', onChanged)
if (typeof document !== 'undefined' && document.addEventListener) {document.addEventListener('visibilitychange', onVis)}
return () => {window.removeEventListener('dmp:web-changed', onChanged)
window.removeEventListener('focus', onChanged)
if (typeof document !== 'undefined' && document.removeEventListener) {document.removeEventListener('visibilitychange', onVis)}
reqSeq.current++
}}, [load])
const cfg = status?.config || null
const wantPos = cfg?.chipPosition === 'left' ? 'left' : 'right'
const showChip = cfg?.showChip !== false
const slotMatch = !slot || wantPos === slot
useEffect(() => {if (!open) return undefined
void load()
const onDoc = (e) => { if (wrapRef.current && typeof wrapRef.current.contains === 'function' && !wrapRef.current.contains(e.target)) setOpen(false) }
const onEsc = (e) => { if (e.key === 'Escape') setOpen(false) }
document.addEventListener('mousedown', onDoc)
window.addEventListener('keydown', onEsc)
return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onEsc) }}, [open, load])
if (!cfg || cfg.enabled !== true || !showChip || !slotMatch) return null
const active = cfg.active !== false
const summaryMode = cfg.summaryMode || 'auto'
const st = status?.stats || {}
const patchConfig = async (patch, closeAfter = false) => {++reqSeq.current
setBusy(true); setErr('')
try {const res = await api('POST', '/web-bridge/config', patch)
setStatus(res)
if (closeAfter) setOpen(false)
notifyWebChanged(res?.config?.enabled === true)} catch (e) {setErr(e?.message || L('更新联网搜索状态失败', 'Failed to update web search'))} finally {setBusy(false)}}
const chipText = L('搜索', 'Search')
const chipCls = 'dmp-chip dmp-chip-sub dmp-chip-btn' + (active ? (summaryMode === 'off' ? ' dmp-chip-orch-exec' : ' dmp-chip-orch-plan') : '')
const popCls = 'dmp-pop dmp-creditcard' + ((slot === 'left' || (!slot && wantPos === 'left')) ? ' dmp-pop-left' : '')
const pop = open ? h('div', { className: popCls },h('div', { className: 'dmp-credit-head' },h(WebIcon),h('span', { className: 'dmp-credit-title' }, L('联网搜索', 'Web Search')),
h('span', { className: 'dmp-tag ' + (!active ? '' : 'ok') }, !active ? L('已暂停', 'Off') : L(`引擎 ${status.readyEngines || 0}`, `Engines ${status.readyEngines || 0}`)),
h('span', { className: 'dmp-grow' }),h(Switch, { on: active, onClick: () => { if (!busy) void patchConfig({ active: !active }) } })),h('div', { className: 'dmp-inline', style: { gap: 6, marginTop: 4, alignItems: 'center' } },h('div', { className: 'dmp-seg-group' },
h('button', { type: 'button', className: 'dmp-seg-btn' + (summaryMode === 'auto' ? ' on' : ''), disabled: busy, onClick: () => void patchConfig({ summaryMode: 'auto' }) }, L('自动压缩', 'Auto')),
h('button', { type: 'button', className: 'dmp-seg-btn' + (summaryMode === 'always' ? ' on' : ''), disabled: busy, onClick: () => void patchConfig({ summaryMode: 'always' }) }, L('始终压缩', 'Always')),
h('button', { type: 'button', className: 'dmp-seg-btn' + (summaryMode === 'off' ? ' on exec' : ''), disabled: busy, onClick: () => void patchConfig({ summaryMode: 'off' }) }, L('仅原文', 'Raw'))),h('span', { className: 'dmp-grow' }),
h('span', { className: 'dmp-credit-sub', style: { margin: 0 } }, L(`搜 ${st.searchCalls || 0} · 抓 ${st.fetchCalls || 0}${st.savedCharsTotal ? ` · 省 ${st.savedRatio || 0}%` : ''}`, `S ${st.searchCalls || 0} · F ${st.fetchCalls || 0}${st.savedCharsTotal ? ` · -${st.savedRatio || 0}%` : ''}`))),
err ? h('div', { className: 'dmp-credit-warn', style: { marginLeft: 2, color: '#dc2626' } }, err) : null,h('div', { className: 'dmp-credit-foot', style: { flexWrap: 'wrap' } },h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => { setOpen(false); requestOpenTab('web') } }, L('配置联网搜索', 'Configure')),
h('button', { type: 'button', className: 'dmp-btn sm', disabled: busy, onClick: () => void patchConfig({ chipPosition: wantPos === 'left' ? 'right' : 'left' }, true) },wantPos === 'left' ? L('移到右侧', 'Move right') : L('移到左侧', 'Move left')))) : null
return h('span', { ref: wrapRef, className: 'dmp-chip-wrap' },h('button', {type: 'button',className: chipCls,title: L(
`联网搜索（${!active ? '已关闭' : (summaryMode === 'off' ? '仅原文' : '省积分')} · 就绪 ${status.readyEngines || 0} 引擎）`,
`Web Search (${!active ? 'Off' : (summaryMode === 'off' ? 'Raw' : 'Credit-saving')} · ${status.readyEngines || 0} engines)`,
),onClick: () => setOpen((v) => !v),}, h(WebIcon), h('span', { className: 'dmp-chip-dot' }), h('span', null, chipText)),pop)}
function WebBridgeChipRight (props) {return h(WebBridgeChipBody, { ...(props || {}), slot: 'right' })}
function WebBridgeChipLeft (props) {return h(WebBridgeChipBody, { ...(props || {}), slot: 'left' })}
function TokenSaverChipBody ({ slot }) {ensureCss()
const [status, setStatus] = useState(null)
const [open, setOpen] = useState(false)
const [cpPv, setCpPv] = useState(null)
const [cpBusy, setCpBusy] = useState(false)
const [cpMsg, setCpMsg] = useState('')
const wrapRef = useRef(null)
const load = useCallback(() => {return api('GET', '/token-saver/config').then((res) => setStatus(res)).catch(() => {})}, [])
useEffect(() => {void load()
const unsubSse = typeof subscribeDmpEvents === 'function'
? subscribeDmpEvents(['trace', 'kv-cache'], () => { if (!isPageHidden()) void load() })
: () => {}
const onChanged = () => { void load() }
const onVis = () => { if (!isPageHidden()) void load() }
window.addEventListener('dmp:token-saver-changed', onChanged)
window.addEventListener('focus', onChanged)
if (typeof document !== 'undefined' && document.addEventListener) {document.addEventListener('visibilitychange', onVis)}
return () => {unsubSse()
window.removeEventListener('dmp:token-saver-changed', onChanged)
window.removeEventListener('focus', onChanged)
if (typeof document !== 'undefined' && document.removeEventListener) {document.removeEventListener('visibilitychange', onVis)}}}, [load])
const cfg = status?.config || null
const wantPos = cfg?.chipPosition === 'left' ? 'left' : 'right'
const showChip = cfg?.showChip === true
const slotMatch = !slot || wantPos === slot
useEffect(() => {if (!cfg || cfg.enabled !== true || !showChip || !slotMatch) return undefined
const timer = setInterval(() => { if (!isPageHidden()) void load() }, 60000)
return () => clearInterval(timer)}, [cfg && cfg.enabled === true, showChip, slotMatch, load])
useEffect(() => {if (!open) { setCpMsg(''); return undefined }
void load()
api('GET', '/token-saver/compact/preview').then(setCpPv).catch(() => {})
const onDoc = (e) => { if (wrapRef.current && typeof wrapRef.current.contains === 'function' && !wrapRef.current.contains(e.target)) setOpen(false) }
const onEsc = (e) => { if (e.key === 'Escape') setOpen(false) }
document.addEventListener('mousedown', onDoc)
window.addEventListener('keydown', onEsc)
return () => { document.removeEventListener('mousedown', onDoc); window.removeEventListener('keydown', onEsc) }}, [open, load])
if (!cfg || cfg.enabled !== true || !showChip || !slotMatch) return null
const alerts = Array.isArray(status?.alerts) ? status.alerts : []
const st = status?.stats || {}
const chipCls = 'dmp-chip dmp-chip-sub dmp-chip-btn' + (alerts.length ? ' dmp-chip-orch-warn' : ' dmp-chip-orch-plan')
const popCls = 'dmp-pop dmp-creditcard' + ((slot === 'left' || (!slot && wantPos === 'left')) ? ' dmp-pop-left' : '')
const runQuickCompact = async () => {setCpBusy(true); setCpMsg('')
try {const res = await api('POST', '/token-saver/compact/run', { sessionKey: cpPv?.sessionKey || '' })
if (res?.preview) setCpPv(res.preview)
void load()
setCpMsg(res?.checkpoint ? L(`已压缩 ~${fmtTokens(res.checkpoint.beforeTokens)}→~${fmtTokens(res.checkpoint.afterTokens)}`, `Compacted ~${fmtTokens(res.checkpoint.beforeTokens)}→~${fmtTokens(res.checkpoint.afterTokens)}`) : L('已完成', 'Done'))
} catch (e) {setCpMsg(e?.message || L('压缩失败', 'Failed'))} finally {setCpBusy(false)}}
const undoQuickCompact = async () => {setCpBusy(true); setCpMsg('')
try {const res = await api('POST', '/token-saver/compact/clear', { sessionKey: cpPv?.sessionKey || '' })
if (res?.preview) setCpPv(res.preview)
void load()
setCpMsg(L('已撤销压缩', 'Undone'))} catch (e) {setCpMsg(e?.message || L('撤销失败', 'Failed'))} finally {setCpBusy(false)}}
const dismissAll = async () => {try {const res = await api('POST', '/token-saver/alert/dismiss', { id: 'all' })
setStatus(res)} catch {   }}
const pop = open ? h('div', { className: popCls },h('div', { className: 'dmp-credit-head' },h('span', { className: 'dmp-credit-title' }, L('Token 节省', 'Token Saver')),
h('span', { className: 'dmp-tag ' + (alerts.length ? 'warn' : 'ok') }, alerts.length ? L(`提醒 ${alerts.length}`, `${alerts.length} alert`) : L('正常', 'OK')),
h('span', { className: 'dmp-grow' })),h('div', { className: 'dmp-credit-sub', style: { marginLeft: 0 } },
L(`已省 ~${fmtTokens(st.savedTokensEst || 0)} (${st.savedRatioPct || 0}%) · 缓存拦截 ${st.cacheGuardBlocked || 0} · 工具 ${st.lastToolsCount || 0} (~${fmtTokens(st.lastToolsTokensEst || 0)}) · 前缀变动 ${st.prefixChanges || 0}${st.orchSwitchesSuppressed ? ` · 编排忽略 ${st.orchSwitchesSuppressed}` : ''}`,
`Saved ~${fmtTokens(st.savedTokensEst || 0)} (${st.savedRatioPct || 0}%) · Guard ${st.cacheGuardBlocked || 0} · Tools ${st.lastToolsCount || 0} · Churn ${st.prefixChanges || 0}`)),
st.lastRouteHint ? h('div', { className: 'dmp-credit-sub', style: { marginLeft: 0 } },
L(`最近提问复杂度：${st.lastRouteHint.tier === 'simple' ? '简单' : (st.lastRouteHint.tier === 'complex' ? '复杂' : '标准')} · 建议 ${st.lastRouteHint.suggestedEffort} 档`,
`Last complexity: ${st.lastRouteHint.tier} · suggest ${st.lastRouteHint.suggestedEffort}`)) : null,
cpMsg ? h('div', { className: 'dmp-credit-sub', style: { marginLeft: 0, color: '#15803d' } }, cpMsg) : null,alerts.length ? h('div', { style: { display: 'grid', gap: 4, marginTop: 6 } },
alerts.slice(0, 2).map((a) => h('div', { key: a.id, className: 'dmp-credit-warn', style: { marginLeft: 0, color: '#b45309' } }, `${a.message} · ${a.hint}`))) : null,
h('div', { className: 'dmp-credit-foot', style: { flexWrap: 'wrap' } },h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => { setOpen(false); requestOpenTab('tokensaver') } }, L('配置 Token 节省', 'Configure')),
cpPv?.canCompact ? h('button', { type: 'button', className: 'dmp-btn sm primary', disabled: cpBusy, onClick: () => void runQuickCompact() }, cpBusy ? L('压缩中…', '…') : L('压缩历史', 'Compact')) : null,
cpPv?.checkpoint ? h('button', { type: 'button', className: 'dmp-btn sm', disabled: cpBusy, onClick: () => void undoQuickCompact() }, L('撤销压缩', 'Undo')) : null,alerts.length ? h('button', { type: 'button', className: 'dmp-btn sm', onClick: () => void dismissAll() }, L('知道了', 'Dismiss')) : null)) : null
const saveIcon = h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },h('path', { d: 'M13 2 3 14h9l-1 8 10-12h-9l1-8z' }))
return h('span', { ref: wrapRef, className: 'dmp-chip-wrap' },h('button', {type: 'button',className: chipCls,
title: alerts.length ? alerts[0].message : L(`Token 节省（已省 ~${fmtTokens(st.savedTokensEst || 0)} · ${st.savedRatioPct || 0}%）`, `Token Saver (~${fmtTokens(st.savedTokensEst || 0)} / ${st.savedRatioPct || 0}% saved)`),
onClick: () => setOpen((v) => !v),}, saveIcon, h('span', { className: 'dmp-chip-dot' }), h('span', null, L('省流', 'Save'))),pop)}
function TokenSaverChipRight (props) { return h(TokenSaverChipBody, { ...(props || {}), slot: 'right' }) }
function TokenSaverChipLeft (props) { return h(TokenSaverChipBody, { ...(props || {}), slot: 'left' }) }
function CreditChipBody ({ sessionIdProp, liveProviderProp, liveModelProp }) {ensureCss()
const NAMES = {codearts: 'CodeArts',officeace: 'OfficeAce',workbuddy: 'WorkBuddy','workbuddy-global': 'WorkBuddy 国际站','workbuddy-ai': 'WorkBuddy 国际站',trae: 'Trae','trae-global': 'Trae Global','trae-ai': 'Trae Global',agy: 'AGY',qoder: 'Qoder','qoder-global': 'Qoder Global',qwenwork: '千问办公',lobsterai: '网易有道龙虾',
meoo: '秒悟 Meoo',doubao: '豆包',xiaohuanxiong: '商汤小浣熊',}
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
const load = useCallback((forceRefresh = false, overrideSel = null) => {const sid = String(sessionIdProp || readCurrentSessionId() || '').trim()
const hasSessionSel = Boolean(liveProviderProp)
const wantProv = String(liveProviderProp || (!sid ? (overrideSel?.provider || liveSelection.provider) : '') || '').trim()
const wantModel = String((hasSessionSel ? liveModelProp : '') || (!sid ? (overrideSel?.model || liveSelection.model) : '') || '').trim()
const nextNorm = normProv(wantProv)
if (nextNorm && curProviderRef.current && nextNorm !== curProviderRef.current) {setSwitching(true)}
const seq = ++requestSeq.current
const qs = []
if (sid) qs.push('session=' + encodeURIComponent(sid))
if (wantProv) qs.push('provider=' + encodeURIComponent(wantProv))
if (wantModel) qs.push('model=' + encodeURIComponent(wantModel))
if (forceRefresh === true) qs.push('refresh=1')
if (forceRefresh === true) setRefreshing(true)
return api('GET', '/credit/current' + (qs.length ? '?' + qs.join('&') : '')).then((result) => {if (seq === requestSeq.current) {curProviderRef.current = normProv(result?.provider || result?.selectionProvider || wantProv)
setData(result)
const fAt = result?.fetchedAt || result?.line?.fetchedAt || null
if (fAt) {const dt = new Date(fAt)
setAt(Number.isFinite(dt.getTime()) ? dt : null)} else if (forceRefresh === true) {setAt(new Date())} else {setAt(null)}
setSwitching(false)}}).catch(() => {if (seq === requestSeq.current) {setData((prev) => prev || {})
setSwitching(false)}}).finally(() => {if (forceRefresh === true) setRefreshing(false)})}, [sessionIdProp, liveProviderProp, liveModelProp])
useEffect(() => {void load(false)
const unsubSse = subscribeDmpEvents(['credit', 'usage'], () => {if (!isPageHidden()) void load(false)})
let lastModel = readModelText()
const pendingTimers = new Set()
const scheduleReload = (ms) => {const id = setTimeout(() => {pendingTimers.delete(id)
if (!isPageHidden()) void load(false)}, ms)
pendingTimers.add(id)}
const tick = () => {if (isPageHidden()) return
const now = readModelText()
if (now && now !== lastModel) { lastModel = now; void load(false) }}
const onActiveModel = (ev) => {if (liveProviderProp || sessionIdProp) return
const d = (ev && ev.detail) || null
if (!isPageHidden()) void load(false, d)}
const onStorage = (ev) => {if (!ev || !ev.key || ev.key === 'dsh.sessions.current') {if (!isPageHidden()) void load(false)}}
const onDocClick = (ev) => {const el = ev && ev.target
if (!el || typeof el.closest !== 'function') return
if (wrapRef.current && typeof wrapRef.current.contains === 'function' && wrapRef.current.contains(el)) return
if (el.closest('[role="menu"],[role="listbox"],[role="option"],[data-radix-collection-item]')) {scheduleReload(120)
scheduleReload(450)}}
const onFocus = () => { if (!isPageHidden()) void load(false) }
const t = setInterval(() => { if (!isPageHidden()) { if (!liveProviderProp) tick(); void load(false) } }, 60000)
const t2 = !liveProviderProp ? setInterval(tick, 10000) : null
window.addEventListener('dmp:active-model-changed', onActiveModel)
window.addEventListener('storage', onStorage)
window.addEventListener('focus', onFocus)
if (typeof document !== 'undefined' && document.addEventListener) {document.addEventListener('visibilitychange', onFocus)
document.addEventListener('click', onDocClick, true)}
return () => {unsubSse()
clearInterval(t)
if (t2) clearInterval(t2)
for (const id of pendingTimers) clearTimeout(id)
pendingTimers.clear()
window.removeEventListener('dmp:active-model-changed', onActiveModel)
window.removeEventListener('storage', onStorage)
window.removeEventListener('focus', onFocus)
if (typeof document !== 'undefined' && document.removeEventListener) {document.removeEventListener('visibilitychange', onFocus)
document.removeEventListener('click', onDocClick, true)}
requestSeq.current++
}}, [load])
useEffect(() => {if (!open) { refreshUsageRef.current = null; return undefined }
let gone = false
const fetchUsageAndOverview = () => Promise.all([api('GET', '/usage/query?range=1d').catch(() => null),api('GET', '/overview').catch(() => null),]).then(([u, o]) => {if (gone) return
const m = {}
for (const x of ((u && u.byProvider) || [])) {const k = String(x.provider || x.id || '').replace(/^dsh-model-/i, '')
if (k) m[k] = x
}
setUsage(m)
const mt = {}
for (const r of ((o && o.rows) || [])) mt[r.id] = r
setMeta(mt)})
refreshUsageRef.current = fetchUsageAndOverview
void fetchUsageAndOverview()
const timer = setInterval(() => { if (!isPageHidden()) void fetchUsageAndOverview() }, 15000)
const onDoc = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false) }
const onEsc = (e) => { if (e.key === 'Escape') setOpen(false) }
document.addEventListener('mousedown', onDoc)
window.addEventListener('keydown', onEsc)
return () => {gone = true
refreshUsageRef.current = null
clearInterval(timer)
document.removeEventListener('mousedown', onDoc)
window.removeEventListener('keydown', onEsc)}}, [open])
const fmtT = (n) => {const v = Number(n) || 0
if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M'
if (v >= 1e3) return (v / 1e3).toFixed(1) + 'k'
return String(Math.round(v))}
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
const pop = open ? h('div', { className: 'dmp-pop dmp-creditcard' },h('div', { className: 'dmp-credit-head' },h('span', { className: 'dmp-credit-title' }, label),h('span', { className: 'dmp-grow' }),h('button', {type: 'button', className: 'dmp-btn',
onClick: () => { setOpen(false); const target = pid || cur?.id || ''; if (target) requestOpenProvider(target) },}, L('设置', 'Settings')),
h('button', { type: 'button', className: 'dmp-btn', disabled: refreshing, onClick: () => { void load(true); void refreshUsageRef.current?.() } }, refreshing ? L('刷新中…', 'Refreshing…') : L('刷新积分', 'Refresh'))),h('div', { className: 'dmp-credit-row' },h('div', { className: 'dmp-credit-top' },
h('span', { className: 'dmp-credit-dot' }),h('span', { className: 'dmp-credit-name' }, account || label),h('span', { className: 'dmp-credit-amt' }, cur ? fmt(cur.amount !== undefined ? cur.amount : cur.remain) : '—')),data?.accountChat ? null : h('div', { className: 'dmp-credit-sub' },
subLabel + fmtT(inTok) + L(' · 出 ', ' · Out ') + fmtT(outTok) + L(' · 命中 ', ' · Hit ') + hitVal + '%' + L(' · ', ' · ') + fmt(reqN) + L(' 条', ' req')),warn ? h('div', { className: 'dmp-credit-warn' }, warn) : null),h('div', { className: 'dmp-credit-foot' },
h('span', null, L('最近刷新 ', 'Updated ') + (at ? at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '—')))) : null
const btn = h('button', {type: 'button',className: 'dmp-chip dmp-chip-sub dmp-chip-btn',title: (!cur && data && pid)
? L(`${label} 暂未返回积分余额接口（当前模型所在供应商）`, `${label} did not report a credit balance`)
: L('当前模型的供应商剩余积分（随模型切换自动更新）', 'Credits of the provider serving the current model'),onClick: () => { const next = !open; setOpen(next); if (next) void load() },}, L('积分 ', 'Credits '), switching ? '…' : ((cur && fmt(cur.amount !== undefined ? cur.amount : cur.remain)) || (data ? '—' : '…')))
return h('span', { ref: wrapRef, className: 'dmp-chip-wrap' }, btn, pop)}
function CreditChipWithHook ({ useSession, sessionIdProp }) {const selKey = useSession((s) => {if (!s || typeof s !== 'object') return ''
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
return h(CreditChipBody, {sessionIdProp: parts[0] || sessionIdProp || '',liveProviderProp: parts[1] || '',liveModelProp: parts[2] || '',})}
function CreditChip (props) {if (props && typeof props.useSession === 'function') {return h(CreditChipWithHook, { useSession: props.useSession, sessionIdProp: props.sessionId || '' })}
return h(CreditChipBody, { sessionIdProp: (props && props.sessionId) || '', liveProviderProp: '', liveModelProp: '' })}
const name = 'dsh-model-providers'
const inject = ['slots']
function apply (ctx) {hostCtx = ctx
try {ctx.slots.inject('settings.section', () => {const disposers = []
try {disposers.push(ctx.slots.register({name: 'settings.section',id: 'dsh-model-providers',order: 26,label: () => L('模型提供商中心', 'Model provider hub'),}, SafeSettings))
try {disposers.push(ctx.slots.inject('settings.section.icon', () => ctx.slots.register({name: 'settings.section.icon',id: 'dsh-model-providers',}, function SettingsSectionIcon (props) {const size = props && typeof props.size === 'number' ? props.size : 16
return h('img', { src: ICON_DATA_URL, width: size, height: size, alt: '', style: { display: 'block', borderRadius: 4 } })})))} catch (e) { console.warn('[dsh-model-providers] settings nav icon failed:', e) }} catch (e) {for (const d of disposers) try { d() } catch {   }
throw e
}
return () => { for (const d of disposers) try { if (typeof d === 'function') d() } catch {   } }})} catch (e) { console.warn('[dsh-model-providers] 设置页注册失败', e) }
try {ctx.slots.inject('conversation.input.left', () => ctx.slots.register({name: 'conversation.input.left',id: 'dsh-model-providers-model',order: 5,label: () => L('模型与倍率', 'Model & rate'),}, ModelRateChip))} catch (e) { console.warn('[dsh-model-providers] 模型倍率注册失败', e) }
try {ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({name: 'conversation.input.model.label',id: 'dsh-model-providers-mult',}, ModelBadge))} catch (e) { console.warn('[dsh-model-providers] 模型倍率标签注册失败', e) }
try {ctx.slots.inject('conversation.input.left', () => ctx.slots.register({name: 'conversation.input.left',id: 'dsh-model-providers-orchestrator-left',order: 25,label: () => L('双模型编排', 'Orchestrator'),}, OrchestratorChipLeft))} catch (e) { console.warn('[dsh-model-providers] 双模型编排左侧开关注册失败', e) }
try {ctx.slots.inject('conversation.input.left', () => ctx.slots.register({name: 'conversation.input.left',id: 'dsh-model-providers-vision-left',order: 26,label: () => L('视觉桥接', 'Vision Bridge'),}, VisionChipLeft))} catch (e) { console.warn('[dsh-model-providers] 视觉桥接左侧开关注册失败', e) }
try {ctx.slots.inject('conversation.input.left', () => ctx.slots.register({name: 'conversation.input.left',id: 'dsh-model-providers-web-left',order: 27,label: () => L('联网搜索', 'Web Search'),}, WebBridgeChipLeft))} catch (e) { console.warn('[dsh-model-providers] 联网搜索左侧开关注册失败', e) }
try {ctx.slots.inject('conversation.input.right', () => ctx.slots.register({name: 'conversation.input.right',id: 'dsh-model-providers-orchestrator',order: 35,label: () => L('双模型编排', 'Orchestrator'),}, OrchestratorChipRight))} catch (e) { console.warn('[dsh-model-providers] 双模型编排开关注册失败', e) }
try {ctx.slots.inject('conversation.input.right', () => ctx.slots.register({name: 'conversation.input.right',id: 'dsh-model-providers-vision',order: 36,label: () => L('视觉桥接', 'Vision Bridge'),}, VisionChipRight))} catch (e) { console.warn('[dsh-model-providers] 视觉桥接开关注册失败', e) }
try {ctx.slots.inject('conversation.input.left', () => ctx.slots.register({name: 'conversation.input.left',id: 'dsh-model-providers-tokensaver-left',order: 28,label: () => L('Token 节省', 'Token Saver'),}, TokenSaverChipLeft))} catch (e) { console.warn('[dsh-model-providers] Token 节省左侧开关注册失败', e) }
try {ctx.slots.inject('conversation.input.right', () => ctx.slots.register({name: 'conversation.input.right',id: 'dsh-model-providers-web',order: 37,label: () => L('联网搜索', 'Web Search'),}, WebBridgeChipRight))} catch (e) { console.warn('[dsh-model-providers] 联网搜索开关注册失败', e) }
try {ctx.slots.inject('conversation.input.right', () => ctx.slots.register({name: 'conversation.input.right',id: 'dsh-model-providers-tokensaver',order: 38,label: () => L('Token 节省', 'Token Saver'),}, TokenSaverChipRight))} catch (e) { console.warn('[dsh-model-providers] Token 节省开关注册失败', e) }
try {ctx.slots.inject('conversation.input.right', () => ctx.slots.register({name: 'conversation.input.right',id: 'dsh-model-providers-credit',order: 40,label: () => L('积分', 'Credits'),}, CreditChip))} catch (e) { console.warn('[dsh-model-providers] 输入框积分注册失败', e) }}
module.exports = { name, inject, apply }
return module.exports
},})
