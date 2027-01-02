// Verify the four direct-adapter / check-in providers (trae, qoder, qwenwork, doubao)
// no longer show the removed "账号对话" tab or "客户端目录" restriction, and load normally via /channel/load.
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { setImmediate as idle } from 'node:timers/promises'
import assert from 'node:assert/strict'
import test from 'node:test'

const source = (await readFile(new URL('../client.js', import.meta.url), 'utf8'))
  .replace('module.exports = { name, inject, apply }', 'module.exports = { Detail, ProvidersTab }')
const ids = ['trae', 'qoder', 'qwenwork', 'doubao']

function host (id) {
  let ui, tree, cursor
  const calls = [], state = [], effects = []
  const react = {
    Component: class {}, Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useMemo: fn => fn(), useCallback: fn => fn, useRef: current => ({ current }),
    useState (initial) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
    useEffect (fn) { if (state[cursor++] == null) { state[cursor - 1] = true; effects.push(fn) } },
  }
  const window = { __ModuleLoader__: { load ({ factory }) { ui = factory(() => react) } } }
  async function fetch (url, init) {
    assert.equal(url, '/api-model-providers/call')
    const call = JSON.parse(init.body)
    calls.push(call)
    if (call.path === '/overview') {
      return Response.json({
        rows: ids.map(k => ({ id: k, region: 'cn', label: k, loggedIn: true, enabled: true })),
        accountChat: Object.fromEntries(ids.map(k => [k, { models: [], configured: false }])),
      })
    }
    if (call.path === '/channels/load-batch') {
      const wantIds = Array.isArray(call.body?.ids) ? call.body.ids : ids
      const results = Object.fromEntries(wantIds.map(k => [k, { status: 'signed-in', accounts: [{ id: 'a1', accountName: 'demo' }], models: [{ id: 'm1', name: 'M1' }], credits: { remain: 100 } }]))
      return Response.json({ results, fromCache: false, stale: false, cachedAt: new Date().toISOString() })
    }
    if (call.path === '/channel/load') {
      return Response.json({ status: 'signed-in', accounts: [{ id: 'a1', accountName: 'demo' }], models: [{ id: 'm1', name: 'M1' }], credits: { remain: 100 } })
    }
    return Response.json({ ok: true })
  }
  runInNewContext(source, { window, document: { documentElement: { lang: 'zh' } }, fetch, console, URL, setTimeout: (fn) => { fn(); return 0 }, clearTimeout: () => {} })
  function render (component = 'Detail') {
    cursor = 0
    tree = ui[component]({ id, onBack: () => {}, onOpen: () => {}, reloadKey: 0 })
    while (effects.length) effects.shift()()
  }
  function nodes (el) {
    return el && typeof el === 'object' ? [el, ...el.children.flatMap(nodes)] : [el]
  }
  const all = () => nodes(tree)
  return { render, all, calls }
}

for (const id of ids) await test(id + ' Detail uses normal Account/Models tabs and loads via /channel/load', async () => {
  const h = host(id)
  h.render('Detail')
  await idle()
  h.render('Detail')
  const texts = h.all().filter(n => typeof n === 'string')
  assert.ok(texts.includes('账号 / 登录'))
  assert.ok(texts.includes('模型'))
  assert.ok(!texts.includes('账号对话'))
  assert.ok(!texts.includes('客户端目录'))
  assert.ok(!texts.some(t => t.includes('仅供参考')))
  assert.ok(h.calls.some(c => c.path === '/channel/load' && c.body?.id === id))
})

await test('ProvidersTab loads all four via /channel/load without legacy chat-setup badges', async () => {
  const h = host('trae')
  h.render('ProvidersTab')
  await idle()
  h.render('ProvidersTab')
  assert.equal(h.all().filter(n => n?.props?.text === '对话待配置').length, 0)
  assert.equal(h.all().filter(n => n === '积分未核验').length, 0)
  for (const id of ids) {
    assert.ok(
      h.calls.some(c => (c.path === '/channel/load' && c.body?.id === id) || (c.path === '/channels/load-batch' && (!c.body?.ids || c.body.ids.includes(id)))),
      'missing /channels/load-batch or /channel/load for ' + id
    )
  }
})

await test('DoubaoWorkCard panel is mounted on Doubao Detail (login & models tabs) and only Doubao', async () => {
  const h = host('doubao')
  h.render('Detail')
  await idle()
  h.render('Detail')
  assert.ok(h.all().some(n => n?.type?.name === 'DoubaoWorkCard'), 'missing DoubaoWorkCard on Account tab')
  const modelsTab = h.all().find(n => n && typeof n.type === 'string' && n.children.includes('模型'))
  assert.ok(modelsTab, 'models tab button not found')
  modelsTab.props.onClick()
  h.render('Detail')
  assert.ok(h.all().some(n => n?.type?.name === 'DoubaoWorkCard'), 'missing DoubaoWorkCard on Models tab')
  for (const id of ['trae', 'qoder', 'qwenwork']) {
    const other = host(id)
    other.render('Detail')
    await idle()
    other.render('Detail')
    assert.ok(!other.all().some(n => n?.type?.name === 'DoubaoWorkCard'), 'unexpected DoubaoWorkCard on ' + id)
  }
})

await test('DoubaoWorkCard renders safe jump buttons for Doubao Open Platform and OpenAPI docs', async () => {
  const opened = []
  let ui, tree, cursor
  const state = [], effects = [], storage = {}
  const react = {
    Component: class {}, Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useMemo: fn => fn(), useCallback: fn => fn, useRef: current => ({ current }),
    useState (initial) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
    useEffect (fn) { if (state[cursor++] == null) { state[cursor - 1] = true; effects.push(fn) } },
  }
  const window = {
    open: (url, target, features) => { opened.push({ url, target, features }) },
    localStorage: { getItem: k => storage[k] ?? null, setItem: (k, v) => { storage[k] = String(v) } },
    __ModuleLoader__: { load ({ factory }) { ui = factory(() => react) } },
  }
  async function fetch () { return Response.json({ sources: [{ id: 'doubao', configured: false, selected: [] }] }) }
  const doubaoSource = source.replace('module.exports = { Detail, ProvidersTab }', 'module.exports = { DoubaoWorkCard }')
  runInNewContext(doubaoSource, { window, document: { documentElement: { lang: 'zh' } }, fetch, console, URL, setTimeout: (fn) => { fn(); return 0 }, clearTimeout: () => {} })
  const render = () => {
    cursor = 0
    tree = ui.DoubaoWorkCard({ onChanged: () => {} })
    while (effects.length) effects.shift()()
  }
  const nodes = (el) => el && typeof el === 'object' ? [el, ...el.children.flatMap(nodes)] : [el]
  render()
  await idle()
  render()
  const btnPlatform = nodes(tree).find(n => n?.type === 'button' && n.children.includes('打开开放平台'))
  const btnDocs = nodes(tree).find(n => n?.type === 'button' && n.children.includes('接入文档'))
  const btnDefaultCb = nodes(tree).find(n => n?.type === 'button' && n.children.includes('填入默认本机回调'))
  assert.ok(btnPlatform, 'missing 打开开放平台 button')
  assert.ok(btnDocs, 'missing 接入文档 button')
  assert.ok(btnDefaultCb, 'missing 填入默认本机回调 button')
  btnDefaultCb.props.onClick()
  render()
  const cbInput = nodes(tree).find(n => n?.type === 'input' && String(n?.props?.placeholder || '').includes('已登记的回调地址'))
  assert.equal(cbInput?.props?.value, 'http://127.0.0.1:19836/oauth/doubao/callback')
  btnPlatform.props.onClick()
  btnDocs.props.onClick()
  assert.deepEqual(opened, [
    { url: 'https://open.doubao.com/', target: '_blank', features: 'noopener,noreferrer' },
    { url: 'https://open.doubao.com/document/doubao-developer-guide/openapi-call-flow', target: '_blank', features: 'noopener,noreferrer' },
  ])
})

await test('ProvidersTab defaults 已隐藏 ON, puts CN non-API in hidden, and toggles cleanly', async () => {
  const betaIds = ['codearts', 'workbuddy', 'officeace', 'lobsterai', 'qwenwork', 'qoder', 'meoo', 'trae', 'doubao', 'xiaohuanxiong']
  const rows = [
    ...betaIds.map(k => ({ id: k, region: 'cn', kind: k === 'workbuddy' ? 'workbuddy' : 'channel', label: k, loggedIn: true, enabled: true })),
    { id: 'ollama', region: 'cn', kind: 'local', label: 'Ollama', loggedIn: false, enabled: true },
    { id: 'deepseek', region: 'cn', kind: 'apikey', label: 'DeepSeek', loggedIn: false, enabled: true },
  ]
  let ui, tree, cursor
  const state = [], effects = [], storage = {}
  const react = {
    Component: class {}, Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useMemo: fn => fn(), useCallback: fn => fn, useRef: current => ({ current }),
    useState (initial) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
    useEffect (fn) { if (state[cursor++] == null) { state[cursor - 1] = true; effects.push(fn) } },
  }
  const window = {
    localStorage: { getItem: k => storage[k] ?? null, setItem: (k, v) => { storage[k] = String(v) } },
    __ModuleLoader__: { load ({ factory }) { ui = factory(() => react) } },
  }
  async function fetch () { return Response.json({ rows, accountChat: {} }) }
  runInNewContext(source, { window, document: { documentElement: { lang: 'zh' } }, fetch, console, URL, setTimeout: (fn) => { fn(); return 0 }, clearTimeout: () => {} })
  function render () {
    cursor = 0
    tree = ui.ProvidersTab({ onOpen: () => {}, reloadKey: 0 })
    while (effects.length) effects.shift()()
  }
  function nodes (el) { return el && typeof el === 'object' ? [el, ...el.children.flatMap(nodes)] : [el] }
  render()
  await idle()
  render()
  const shownTexts = nodes(tree).filter(n => typeof n === 'string')
  assert.ok(shownTexts.some(t => t.includes('已隐藏（11）')), 'should count 10 beta + 1 CN non-API')
  for (const id of betaIds) assert.ok(shownTexts.includes(id), 'missing beta provider by default: ' + id)
  assert.ok(shownTexts.includes('Ollama'), 'CN non-API visible when toggle defaults ON')
  assert.ok(shownTexts.includes('DeepSeek'), 'CN API provider visible by default')
  assert.equal(shownTexts.filter(t => t === '（测试中）').length, 10)
  const hiddenWrap = nodes(tree).find(n => n?.props?.title === '打开显示测试中及国内非 API 接入供应商，关闭隐藏')
  assert.ok(hiddenWrap, 'missing 已隐藏 toggle')
  hiddenWrap.props.onClick()
  render()
  const hiddenTexts = nodes(tree).filter(n => typeof n === 'string')
  assert.equal(storage['dmp:showHiddenTesting'], '0')
  assert.ok(hiddenTexts.includes('DeepSeek'), 'CN API provider should stay visible')
  assert.ok(!hiddenTexts.includes('codearts') && !hiddenTexts.includes('doubao') && !hiddenTexts.includes('Ollama'), 'beta and CN non-API providers should hide when toggled off')
})
