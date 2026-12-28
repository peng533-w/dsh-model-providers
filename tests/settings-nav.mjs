// tests/settings-nav.mjs — 设置页跳转回归测试（OrchestratorChip「配置模型」/ 积分「设置」）
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

let pass = 0
let fail = 0
const t = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra) }
}

const clientCode = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function createHarness ({ queryMap = {}, slotEntries = () => [], onCreateCtx } = {}) {
  const registered = new Map()
  const listeners = new Map()
  const dispatched = []

  const doc = {
    documentElement: { lang: 'zh-CN' },
    hidden: false,
    head: { appendChild () {} },
    getElementById () { return null },
    createElement () { return { id: '', textContent: '', setAttribute () {}, appendChild () {} } },
    querySelector (sel) {
      for (const s of sel.split(',').map((x) => x.trim())) {
        const arr = queryMap[s]
        if (Array.isArray(arr) && arr.length) return arr[0]
      }
      return null
    },
    querySelectorAll (sel) {
      const out = []
      const seen = new Set()
      for (const s of sel.split(',').map((x) => x.trim())) {
        const arr = queryMap[s]
        if (!Array.isArray(arr)) continue
        for (const el of arr) {
          if (el && !seen.has(el)) { seen.add(el); out.push(el) }
        }
      }
      return out
    },
    addEventListener () {},
    removeEventListener () {},
    dispatchEvent (ev) { dispatched.push(ev); return true },
  }

  const win = {
    __DSH_MODEL_PROVIDERS_TOKEN__: 'tok-test',
    __ModuleLoader__: {
      load (def) {
        this._def = def
      },
    },
    addEventListener () {},
    removeEventListener () {},
    dispatchEvent (ev) { dispatched.push(ev); return true },
  }

  const reactStub = {
    Fragment: Symbol('Fragment'),
    Component: class Component { constructor (props) { this.props = props } },
    createElement (type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  }

  const ctx = {
    slots: {
      inject (_name, fn) { return fn() },
      register (opts, comp) { registered.set(opts.id || opts.name, { opts, comp }); return () => {} },
      entries: slotEntries,
    },
  }
  if (onCreateCtx) onCreateCtx(ctx)

  const sandbox = {
    window: win,
    document: doc,
    navigator: { language: 'zh-CN', platform: 'Win32', userAgent: 'Mozilla/5.0 Windows' },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URLSearchParams,
    URL,
    Date,
    Math,
    JSON,
    Object,
    Array,
    Set,
    Map,
    RegExp,
    Error,
    Number,
    String,
    Boolean,
    Promise,
    parseInt,
    parseFloat,
    isNaN,
    encodeURIComponent,
    decodeURIComponent,
    localStorage: { getItem: () => null, setItem () {}, removeItem () {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    KeyboardEvent: class KeyboardEvent { constructor (type, init) { this.type = type; Object.assign(this, init) } },
    Event: class Event { constructor (type) { this.type = type } },
  }
  vm.createContext(sandbox)
  vm.runInContext(clientCode, sandbox)
  const mod = win.__ModuleLoader__._def.factory((id) => {
    if (id === 'react') return reactStub
    throw new Error('unexpected require: ' + id)
  })
  mod.apply(ctx)
  return { sandbox, doc, win, registered, listeners, dispatched, queryMap }
}

function findButtonByText (node, label) {
  if (!node) return null
  if (Array.isArray(node)) {
    for (const c of node) {
      const hit = findButtonByText(c, label)
      if (hit) return hit
    }
    return null
  }
  if (typeof node !== 'object') return null
  if (node.type === 'button' && node.children?.some((c) => c === label)) return node
  if (node.children) {
    for (const c of node.children) {
      const hit = findButtonByText(c, label)
      if (hit) return hit
    }
  }
  return null
}

function renderOrchestratorOpenBtn (registered) {
  const entry = registered.get('dsh-model-providers-orchestrator')
  const comp = entry?.comp
  // 模拟 OrchestratorChipBody 在 open=true、enabled=true、slot=right 下的渲染树：直接提取 openSettingsPanel 行为验证
  // 通过替换 React useState 返回 [true] 让 pop 渲染出「配置模型」按钮
  return { comp }
}

// 直接从 client.js 的模块上下文中提取 requestOpenTab / requestOpenProvider / openSettingsPanel 进行精确验证
function extractNavApi (sandbox, extraSetup = {}) {
  const src = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const patched = src.replace(
    'module.exports = { name, inject, apply }',
    'module.exports = { name, inject, apply, _nav: { requestOpenTab, requestOpenProvider, consumeOpenTab, consumeOpenProvider, openSettingsPanel, openListeners } }'
  )
  const win = sandbox.window
  win.__ModuleLoader__._def = null
  vm.runInContext(patched, sandbox)
  const stateMap = new Map()
  const reactStub = {
    Fragment: Symbol('Fragment'),
    Component: class Component { constructor (props) { this.props = props } },
    createElement (type, props, ...children) { return { type, props: props || {}, children } },
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (init) => ({ current: init }),
    useState: (init) => {
      const k = stateMap.size
      const val = typeof extraSetup.useState === 'function' ? extraSetup.useState(init, k) : (typeof init === 'function' ? init() : init)
      stateMap.set(k, val)
      return [val, () => {}]
    },
  }
  const mod = win.__ModuleLoader__._def.factory((id) => {
    if (id === 'react') return reactStub
    throw new Error('unexpected require: ' + id)
  })
  return mod
}

/* ── 1. DSH Desktop 原生 sidebar.settings slot store 直达跳转 ── */
{
  const calls = []
  const h = createHarness({
    slotEntries: (name) => name === 'sidebar.settings'
      ? [{ options: { store: { create: () => ({ actions: { openSection: (id) => calls.push(['openSection', id]) } }) } } }]
      : [],
  })
  const mod = extractNavApi(h.sandbox)
  mod.apply({
    slots: {
      inject: (_n, fn) => fn(),
      register: () => () => {},
      entries: (name) => name === 'sidebar.settings'
        ? [{ options: { store: { create: () => ({ actions: { openSection: (id) => calls.push(['openSection', id]) } }) } } }]
        : [],
    },
  })
  // 模拟 Settings 面板打开后挂载 .dmp-root
  mod._nav.requestOpenTab('orchestrator')
  t('原生 sidebar.settings store 立即调用 openSection("dsh-model-providers")',
    calls.length === 1 && calls[0][0] === 'openSection' && calls[0][1] === 'dsh-model-providers',
    JSON.stringify(calls))
  t('requestOpenTab 设置 pending tab 为 orchestrator',
    mod._nav.consumeOpenTab() === 'orchestrator')
  h.queryMap['.dmp-root'] = [{}]
  await sleep(160)
  t('原生跳转挂载 .dmp-root 后不触发 DOM 兜底点击', h.dispatched.length === 0)
}

/* ── 2. DSH Desktop [data-shortcut-modal="settings"] + AccountMenu（含 Ctrl , 徽章）DOM 兜底 ── */
{
  const clicked = []
  const h = createHarness({ slotEntries: () => [] })
  const mod = extractNavApi(h.sandbox)
  mod.apply({ slots: { inject: (_n, fn) => fn(), register: () => () => {}, entries: () => [] } })

  const settingsMenuItem = {
    innerText: '设置\nCtrl ,',
    children: [{ children: [], innerText: '设置' }, { children: [], innerText: 'Ctrl ,' }],
    querySelectorAll: (s) => s.includes('span') ? [{ children: [], innerText: '设置' }, { children: [], innerText: 'Ctrl ,' }] : [],
    click () {
      clicked.push('menuitem:settings')
      delete h.queryMap['[role="menu"]']
      h.queryMap['[data-shortcut-modal="settings"]'] = [modal]
      h.queryMap['[role="dialog"]'] = [modal]
    },
  }
  const navBtn = {
    innerText: '模型提供商中心',
    children: [{ children: [], innerText: '模型提供商中心' }],
    click () {
      clicked.push('nav:dmp')
      h.queryMap['.dmp-root'] = [{}]
    },
  }
  const modal = {
    innerText: '设置 模型提供商中心',
    querySelectorAll: () => [navBtn],
  }
  const launcher = {
    getAttribute: (k) => (k === 'aria-expanded' ? 'false' : null),
    click () {
      clicked.push('launcher:account-menu')
      h.queryMap['[role="menu"]'] = [{}]
      h.queryMap['[role="menuitem"]'] = [settingsMenuItem]
    },
  }
  h.queryMap['[aria-label="账户菜单"]'] = [launcher]

  mod._nav.requestOpenTab('orchestrator')
  await sleep(600)
  t('DOM 兜底：点击「账户菜单」→ 点击含快捷键徽章的「设置」菜单项 → 点击「模型提供商中心」',
    clicked.includes('launcher:account-menu') &&
    clicked.includes('menuitem:settings') &&
    clicked.includes('nav:dmp'),
    JSON.stringify(clicked))
  t('挂载 .dmp-root 后不再派发多余快捷键或重复点击',
    h.dispatched.length === 0 && clicked.filter((x) => x === 'nav:dmp').length === 1,
    JSON.stringify({ dispatched: h.dispatched.length, clicked }))
}

/* ── 3. DS Bot 旧版 .bt-account + .bt-settings-item 兜底 ── */
{
  const clicked = []
  const h = createHarness({ slotEntries: () => [] })
  const mod = extractNavApi(h.sandbox)
  mod.apply({ slots: { inject: (_n, fn) => fn(), register: () => () => {}, entries: () => [] } })

  const legacyItem = {
    innerText: '模型提供商中心',
    click () {
      clicked.push('bt-settings-item:dmp')
      h.queryMap['.dmp-root'] = [{}]
    },
  }
  const legacySettingsBtn = {
    innerText: '设置',
    children: [],
    closest: () => null,
    parentElement: { click () { clicked.push('legacy:settings'); h.queryMap['.bt-settings-item'] = [legacyItem] } },
    click () { clicked.push('legacy:settings'); h.queryMap['.bt-settings-item'] = [legacyItem] },
  }
  const btAccount = {
    getAttribute: () => null,
    click () {
      clicked.push('bt-account')
      h.queryMap['button'] = [legacySettingsBtn]
    },
  }
  h.queryMap['.bt-account'] = [btAccount]

  mod._nav.requestOpenProvider('meoo')
  await sleep(600)
  t('旧版 DS Bot 兜底：点击 .bt-account → 点击设置 → 点击 .bt-settings-item',
    clicked.includes('bt-account') &&
    clicked.includes('legacy:settings') &&
    clicked.includes('bt-settings-item:dmp'),
    JSON.stringify(clicked))
  t('requestOpenProvider 设置 pending provider 为 meoo',
    mod._nav.consumeOpenProvider() === 'meoo')
}

/* ── 4. .dmp-root 已挂载时不重复点击打开器也不调 openSection ── */
{
  let openSectionCalls = 0
  let launcherClicks = 0
  const received = []
  const h = createHarness({ slotEntries: () => [] })
  const mod = extractNavApi(h.sandbox)
  mod.apply({
    slots: {
      inject: (_n, fn) => fn(),
      register: () => () => {},
      entries: (name) => name === 'sidebar.settings'
        ? [{ options: { store: { create: () => ({ actions: { openSection: () => { openSectionCalls++ } } }) } } }]
        : [],
    },
  })
  mod._nav.openListeners.add((req) => received.push(req))
  h.queryMap['.dmp-root'] = [{}]
  h.queryMap['.bt-account'] = [{ click () { launcherClicks++ } }]

  mod._nav.requestOpenTab('orchestrator')
  await sleep(100)
  t('.dmp-root 已挂载时直接通知 openListeners 切页且不触发打开器/openSection',
    received.length === 1 && received[0].tab === 'orchestrator' && openSectionCalls === 0 && launcherClicks === 0,
    JSON.stringify({ received, openSectionCalls, launcherClicks }))
}

console.log(`SETTINGS-NAV RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
