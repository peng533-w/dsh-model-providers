// tests/doubao-cdp.mjs —— 豆包工作 CDP 桥离线回归测试（不连接宿主机 9333 端口，不触碰真实浏览器）
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOUBAO_WORK_ALIAS,
  DOUBAO_CONFIRM_ABORT_MS,
  DOUBAO_MAX_TABS,
  buildDoubaoCdpEntries,
  classifyDoubaoState,
  sanitizeDoubaoSystemText,
  buildDoubaoTurnPrompt,
  buildDoubaoNewChatPrompt,
  deriveDoubaoConvKey,
  detectTitleGeneration,
  detectUnsupportedToolRequest,
  estimateDoubaoTokens,
  normalizeDoubaoAnswerText,
  parseDoubaoChatUrl,
  parseDoubaoCreditsNum,
  formatAsciiElapsed,
  parseDoubaoSseFrame,
  createDoubaoSseTap,
  computeStreamRemaining,
  isValidCdpPort,
  pickDoubaoTarget,
  doubaoCdpStatus,
  closeDoubaoCdpBrowser,
  stageDoubaoAttachments,
  serveDoubaoCdpChat,
  _resetDoubaoConvStateForTest,
} from '../core/providers/doubao-cdp.js'
import { parseEmulatedToolCalls, createToolAwareDeltaFilter, createMutexQueue } from '../core/providers/cdp-bridge-common.js'
import { createSmartRouter, normalizeSmartRouterConfig } from '../core/smart-router.js'
import { createControlCore } from '../core/index.js'

let pass = 0
let fail = 0
async function test (name, fn) {
  try {
    await fn()
    pass += 1
    console.log('ok   ' + name)
  } catch (e) {
    fail += 1
    console.error('FAIL ' + name + ': ' + (e?.stack || e?.message || e))
  }
}

const root = mkdtempSync(join(tmpdir(), 'dmp-doubao-cdp-'))
const origFetch = globalThis.fetch
const origNodeEnv = process.env.NODE_ENV
const origModelHome = process.env.DSH_MODEL_HOME
process.env.DSH_MODEL_HOME = join(root, 'default-model-home')
mkdirSync(process.env.DSH_MODEL_HOME, { recursive: true })
delete process.env.NODE_ENV
delete process.env.DOUBAO_CDP_FORCE

try {
  await test('静态安全：spawn 参数绑定 127.0.0.1 且不启用 remote-allow-origins', () => {
    const src = readFileSync(fileURLToPath(new URL('../core/providers/doubao-cdp.js', import.meta.url)), 'utf8')
    const m = src.match(/spawn\(exePath,\s*\[([^\]]*)\]/)
    assert.ok(m, 'spawn args block missing')
    assert.ok(!m[1].includes('allow-origins'))
    assert.ok(m[1].includes('--remote-debugging-address=127.0.0.1'))
    // 后台/最小化标签 visibility=hidden 会卡住首页模式切换，驱动前必须拉起到前台
    assert.ok(src.includes('activateDoubaoTarget') && src.includes('Page.bringToFront'))
  })

  await test('classifyDoubaoState 识别生成中各信号与空闲态', () => {
    assert.equal(classifyDoubaoState(null).running, false)
    assert.equal(classifyDoubaoState({ breakBtn: { visible: true } }).reason, 'generating_break_visible')
    assert.equal(classifyDoubaoState({ recvInfo: { preambleVisible: true } }).reason, 'thinking_or_streaming')
    assert.equal(classifyDoubaoState({ recvInfo: { loadingTexts: ['正在工作中'] } }).busy, true)
    assert.equal(classifyDoubaoState({ sendBtn: { action: 'stop' } }).running, true)
    assert.equal(classifyDoubaoState({ breakBtn: { visible: false }, recvInfo: { preambleVisible: false, loadingTexts: [] } }).running, false)
  })

  await test('pickDoubaoTarget 优先选豆包 chat 页', () => {
    const list = [
      { type: 'page', id: '1', url: 'https://example.com/' },
      { type: 'page', id: '2', url: 'https://www.doubao.com/' },
      { type: 'page', id: '3', url: 'https://www.doubao.com/chat/123' },
    ]
    assert.equal(pickDoubaoTarget(list).id, '3')
    assert.equal(pickDoubaoTarget([]), null)
  })

  await test('sanitizeDoubaoSystemText 剥离 reminder 并给 DSH 宿主提示词加纯文本桥说明', () => {
    const clean = sanitizeDoubaoSystemText('请用中文回答\n<system-reminder>secret internal</system-reminder>')
    assert.equal(clean, '请用中文回答')
    const hostSys = 'You are a coding agent\n\n# Tool policy\nAlways call tools\n\nKeep answers short'
    const out = sanitizeDoubaoSystemText(hostSys)
    assert.ok(out.includes('Keep answers short'))
    assert.ok(out.length < hostSys.length + 300)
  })

  await test('buildDoubaoTurnPrompt / buildDoubaoNewChatPrompt 首轮与增量轮次区分', () => {
    const first = buildDoubaoTurnPrompt([
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '第一轮问题' },
    ])
    assert.equal(first.isFirstTurn, true)
    assert.ok(first.prompt.includes('【系统】') && first.prompt.includes('第一轮问题'))
    const second = buildDoubaoTurnPrompt([
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '第一轮问题' },
      { role: 'assistant', content: '第一轮回答' },
      { role: 'user', content: '第二轮追问' },
    ])
    assert.equal(second.isFirstTurn, false)
    assert.equal(second.prompt, '第二轮追问')
    assert.ok(buildDoubaoNewChatPrompt([{ role: 'user', content: 'hi' }]).includes('hi'))
  })

  await test('deriveDoubaoConvKey 稳定且区分不同首条用户消息', () => {
    const a1 = deriveDoubaoConvKey([{ role: 'user', content: 'hello' }])
    const a2 = deriveDoubaoConvKey([{ role: 'user', content: 'hello' }])
    const b = deriveDoubaoConvKey([{ role: 'user', content: 'world' }])
    assert.equal(a1, a2)
    assert.notEqual(a1, b)
  })

  await test('detectTitleGeneration 与 detectUnsupportedToolRequest', () => {
    assert.equal(detectTitleGeneration([{ role: 'system', content: 'Generate a short title for this session' }, { role: 'user', content: '解释量子计算' }]), true)
    assert.equal(detectTitleGeneration([{ role: 'user', content: '请帮我写一段代码' }]), false)
    assert.equal(detectUnsupportedToolRequest({ tools: [{ type: 'function' }], tool_choice: 'required' }).unsupported, true)
    assert.equal(detectUnsupportedToolRequest({ messages: [{ role: 'tool', content: 'x' }] }).reason, 'tool_history_present')
    assert.equal(detectUnsupportedToolRequest({ tools: [{ type: 'function' }], messages: [{ role: 'user', content: 'hi' }] }).unsupported, false)
    assert.ok(estimateDoubaoTokens('你好世界') > 0)
  })

  await test('serveDoubaoCdpChat 本地拦截标题生成与强制工具调用（不连 CDP）', async () => {
    const out = []
    const fakeRes = {}
    const writeJson = (r, status, obj) => out.push({ status, obj })
    await serveDoubaoCdpChat({
      payload: { model: 'doubao-cdp/doubao-work', stream: false, messages: [{ role: 'system', content: 'generate a short title for this session' }, { role: 'user', content: '解释 TCP 三次握手' }] },
      entry: { name: 'doubao-cdp', adapter: { credentials: { port: 59999 } } },
      res: fakeRes, writeJson,
    })
    assert.equal(out[0].status, 200)
    assert.ok(out[0].obj.choices[0].message.content.length > 0)

    out.length = 0
    await serveDoubaoCdpChat({
      payload: { model: 'doubao-cdp', tools: [{ type: 'function' }], tool_choice: 'required', messages: [{ role: 'user', content: '改代码' }] },
      entry: { name: 'doubao-cdp', adapter: { credentials: { port: 59999 } } },
      res: fakeRes, writeJson,
    })
    assert.equal(out[0].status, 400)
    assert.equal(out[0].obj.error.code, 'tools_not_supported')
  })

  await test('沙箱 modelHome 隔离：零宿主端口探测，显式开启才读取沙箱缓存挂载', async () => {
    let fetchCalls = 0
    globalThis.fetch = (...args) => { fetchCalls++; return origFetch(...args) }
    try {
      const sb = join(root, 'sb-model')
      const entries = await buildDoubaoCdpEntries({ modelHome: sb })
      assert.deepEqual(entries, [])
      const st = await doubaoCdpStatus({ modelHome: sb })
      assert.equal(st.sandboxed, true)
      assert.equal(st.running, false)
      assert.equal(fetchCalls, 0)

      const optIn = join(root, 'optin-model')
      mkdirSync(optIn, { recursive: true })
      writeFileSync(join(optIn, 'config.json'), JSON.stringify({ doubaoCdpEnabled: true }))
      writeFileSync(join(optIn, 'doubao-cdp-models.json'), JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        current: '较快',
        models: [{ name: '较快', rate: '0.01x' }, { name: '均衡', rate: '0.25x' }],
      }))
      const optEntries = await buildDoubaoCdpEntries({ modelHome: optIn })
      assert.equal(optEntries.length, 1)
      assert.equal(optEntries[0].name, 'doubao-cdp')
      assert.equal(optEntries[0].adapterName, 'doubao-cdp')
      assert.equal(typeof optEntries[0].adapter.serve, 'function')
      const aliases = optEntries[0].models.map((m) => m.alias)
      assert.ok(aliases.includes(`doubao-cdp/${DOUBAO_WORK_ALIAS}`))
      assert.ok(aliases.includes('doubao-cdp/较快'))
      assert.equal(fetchCalls, 0)

      process.env.NODE_ENV = 'test'
      const suppressed = await buildDoubaoCdpEntries({ modelHome: join(root, 'sb2') })
      assert.deepEqual(suppressed, [])
      delete process.env.NODE_ENV

      const disHome = join(root, 'disabled-model')
      mkdirSync(disHome, { recursive: true })
      writeFileSync(join(disHome, 'config.json'), JSON.stringify({ doubaoCdpEnabled: true }))
      const disabledBySet = await buildDoubaoCdpEntries({ modelHome: disHome, disabled: new Set(['doubao-cdp']) })
      assert.deepEqual(disabledBySet, [])
    } finally {
      globalThis.fetch = origFetch
      if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv
      else delete process.env.NODE_ENV
    }
  })

  await test('control 路由：doubao-cdp status/config/models 持久化与概览透出', async () => {
    const modelHome = join(root, 'ctrl-model')
    const dshHome = join(root, 'ctrl-dsh')
    mkdirSync(modelHome, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    writeFileSync(join(modelHome, 'config.json'), JSON.stringify({ doubaoCdpEnabled: true, autoSyncDsh: false }))
    writeFileSync(join(modelHome, 'doubao-cdp-models.json'), JSON.stringify({
      version: 1, updatedAt: new Date().toISOString(), current: '均衡',
      models: [{ name: '较快', rate: '0.01x' }, { name: '均衡', rate: '0.25x' }],
    }))
    const ctrl = createControlCore({ modelHome, dshHome, lang: 'zh' })
    const st0 = await ctrl.handle('GET', '/providers/doubao-cdp/status', undefined, 'zh')
    assert.equal(st0.status, 200)
    assert.equal(st0.body.sandboxed, true)
    assert.equal(st0.body.current, '均衡')
    assert.ok(st0.body.models.some((m) => m.name === 'doubao-work'))

    const cfg = await ctrl.handle('POST', '/providers/doubao-cdp/config', { enabled: true, models: ['doubao-work', '均衡'] }, 'zh')
    assert.equal(cfg.status, 200)
    const saved = JSON.parse(readFileSync(join(modelHome, 'config.json'), 'utf8'))
    assert.equal(saved.doubaoCdpEnabled, true)
    assert.deepEqual(saved.dshModels['doubao-cdp'], ['doubao-cdp/doubao-work', 'doubao-cdp/均衡'])

    const entries = await buildDoubaoCdpEntries({ modelHome })
    const aliases = entries[0].models.map((m) => m.alias)
    assert.ok(aliases.includes('doubao-cdp/均衡') && !aliases.includes('doubao-cdp/较快'))

    const badModel = await ctrl.handle('POST', '/providers/doubao-cdp/model', { model: '' }, 'zh')
    assert.equal(badModel.status, 400)

    const provStatus = await ctrl.handle('GET', '/providers/status', undefined, 'zh')
    assert.ok(provStatus.body.items.some((x) => x.id === 'doubao-cdp'))
  })

  // ---------------------------------------------------------------------------
  // Tiers 1-3 新增回归测试（纯离线 Mock CDP / WebSocket，绝不连接宿主机 9333）
  // ---------------------------------------------------------------------------
  function makeMockDoubaoEnv ({ tabs = [{ id: 'TAB1', url: 'https://www.doubao.com/chat/' }], allowCreateTab = false, onEval, onSend } = {}) {
    const pages = new Map()
    let tabSeq = 1
    const commands = []
    const makePageState = (id, url) => ({
      id,
      url,
      title: '豆包工作',
      visibilityState: 'visible',
      loggedIn: true,
      verifyRequired: false,
      waitingConfirm: false,
      rateLimitText: '',
      workTabVisible: true,
      workTabActive: true,
      composerText: '',
      userCount: 0,
      recvs: [],
      breakVisible: false,
      breakClicks: 0,
      speedChip: '较快',
      timers: [],
      sockets: new Set(),
      sendBehavior: null,
    })
    for (const tb of tabs) pages.set(tb.id, makePageState(tb.id, tb.url))

    const emitCdpEvent = (page, method, params) => {
      const raw = JSON.stringify({ method, params })
      for (const sock of page.sockets) {
        setTimeout(() => sock.emit('message', { data: raw }), 0)
      }
    }

    const origFetchLocal = globalThis.fetch
    const origWsLocal = globalThis.WebSocket
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/json/list')) {
        return {
          ok: true,
          json: async () => [...pages.values()].map((p) => ({
            type: 'page',
            id: p.id,
            url: p.url,
            webSocketDebuggerUrl: `ws://127.0.0.1:9333/devtools/page/${p.id}`,
          })),
        }
      }
      return origFetchLocal(url, init)
    }

    globalThis.WebSocket = class FakeDoubaoWs {
      constructor (wsUrl) {
        const m = String(wsUrl).match(/\/devtools\/page\/([^/?]+)/)
        this.pageId = m ? m[1] : [...pages.keys()][0]
        this.listeners = {}
        const pg = pages.get(this.pageId)
        if (pg) pg.sockets.add(this)
        setTimeout(() => this.emit('open', {}), 0)
      }
      addEventListener (type, fn) { (this.listeners[type] ||= []).push(fn) }
      emit (type, ev) { for (const fn of [...(this.listeners[type] || [])]) fn(ev) }
      send (raw) {
        const req = JSON.parse(raw)
        const pg = pages.get(this.pageId)
        commands.push({ pageId: this.pageId, method: req.method, params: req.params || {} })
        if (typeof onSend === 'function') onSend(req, pg, emitCdpEvent)
        const reply = (val) => {
          const msg = JSON.stringify({ id: req.id, result: { result: { type: typeof val, value: val } } })
          setTimeout(() => this.emit('message', { data: msg }), 0)
        }
        const replyRaw = (resObj) => {
          setTimeout(() => this.emit('message', { data: JSON.stringify({ id: req.id, result: resObj }) }), 0)
        }
        if (req.method === 'Target.createTarget') {
          if (allowCreateTab) {
            const newId = `TAB${++tabSeq}`
            pages.set(newId, makePageState(newId, req.params?.url || 'https://www.doubao.com/chat/'))
            replyRaw({ targetId: newId })
          } else {
            replyRaw({})
          }
          return
        }
        if (req.method === 'Input.insertText') {
          if (pg) pg.composerText = String(req.params?.text || '')
          return replyRaw({})
        }
        if (req.method === 'Input.dispatchMouseEvent') {
          if (pg && req.params?.type === 'mouseReleased' && pg.breakVisible && Math.abs(req.params.x - 620) < 20 && Math.abs(req.params.y - 700) < 20) {
            pg.breakClicks++
            pg.breakVisible = false
            pg.waitingConfirm = false
            for (const tm of pg.timers) clearTimeout(tm)
          }
          return replyRaw({})
        }
        if (req.method === 'Input.dispatchKeyEvent') {
          if (pg && req.params?.key === 'Enter' && req.params?.type === 'keyDown') {
            pg.composerText = ''
            pg.userCount++
            if (typeof pg.sendBehavior === 'function') {
              pg.sendBehavior(pg, emitCdpEvent)
            } else {
              pg.breakVisible = true
              pg.timers.push(setTimeout(() => {
                pg.recvs.push({ text: '第一行\n\n```js\n    const x = 1;\n    console.log(x);\n```', preVisible: false, actionBar: true, consume: '消耗 6', elapsed: '共用时 1 分 5 秒', loading: [], seen: false })
                pg.breakVisible = false
                if (!/\/chat\/.+/.test(pg.url)) {
                  pg.url = `https://www.doubao.com/chat/${pg.id}_chat_001`
                  pg.title = `会话_${pg.id}`
                }
              }, 200))
            }
          }
          return replyRaw({})
        }
        if (req.method === 'Runtime.evaluate') {
          const expr = String(req.params?.expression || '')
          if (typeof onEval === 'function') {
            const custom = onEval(expr, pg, emitCdpEvent)
            if (custom !== undefined) return reply(custom)
          }
          if (expr === 'document.visibilityState') return reply(pg?.visibilityState || 'visible')
          if (expr.includes('location.href =')) {
            const m = expr.match(/location\.href\s*=\s*("[^"]+")/)
            if (m && pg) pg.url = JSON.parse(m[1])
            return reply(true)
          }
          if (expr.includes('setAttribute') && expr.includes('data-cdp-seen')) {
            if (pg) for (const r of pg.recvs) r.seen = true
            return reply(true)
          }
          if (expr.includes('document.activeElement === el')) return reply({ ok: true })
          if (expr.includes('filter((n) => !n.hasAttribute(\'data-cdp-seen\')).length')) {
            return reply(pg ? pg.recvs.filter((r) => !r.seen).length : 0)
          }
          if (expr.includes('const nodes = [...document.querySelectorAll(\'[data-testid="receive_message"]\')]')) {
            const unseen = (pg?.recvs || []).filter((r) => !r.seen)
            if (!unseen.length) {
              return reply({ found: false, text: '', preVisible: false, actionBar: false, consume: '', elapsed: '', loading: [], verifyRequired: !!pg?.verifyRequired, waitingConfirm: !!pg?.waitingConfirm, rateLimitText: pg?.rateLimitText || '' })
            }
            const last = unseen[unseen.length - 1]
            return reply({ found: true, text: last.text, preVisible: !!last.preVisible, actionBar: !!last.actionBar, consume: last.consume || '', elapsed: last.elapsed || '', loading: last.loading || [], verifyRequired: !!pg?.verifyRequired, waitingConfirm: !!pg?.waitingConfirm, rateLimitText: pg?.rateLimitText || '' })
          }
          if (expr.includes('workToolbar:') && pg) {
            const lastRecv = pg.recvs.length ? pg.recvs[pg.recvs.length - 1] : null
            return reply({
              href: pg.url,
              loggedIn: pg.loggedIn,
              hasComposer: true,
              composerText: pg.composerText,
              composerPlaceholder: '',
              composerLen: pg.composerText.length,
              composerGeo: { x: 500, y: 700 },
              sendBtn: { action: pg.breakVisible ? 'stop' : 'send', aria: '', disabled: false, visible: true, geo: { x: 600, y: 700 } },
              breakBtn: { visible: pg.breakVisible, geo: { x: 620, y: 700 } },
              workTabVisible: pg.workTabVisible,
              workTabActive: pg.workTabActive,
              workToolbar: ['工作', '云端运行'],
              recvCount: pg.recvs.length,
              recvInfo: lastRecv ? { textLen: lastRecv.text.length, text: lastRecv.text, preambleVisible: !!lastRecv.preVisible, actionBarVisible: !!lastRecv.actionBar, loadingTexts: lastRecv.loading || [], consumeText: lastRecv.consume || '', elapsedText: lastRecv.elapsed || '' } : null,
              verifyRequired: !!pg.verifyRequired,
              waitingConfirm: !!pg.waitingConfirm,
              rateLimitText: pg.rateLimitText || '',
              title: pg.title,
              speedChip: pg.speedChip,
              userCount: pg.userCount,
            })
          }
          if (expr.includes('const r = el.getBoundingClientRect()') && !expr.includes('conversation-list-v2-item')) return reply({ x: 500, y: 700 })
          return reply(true)
        }
        return replyRaw({})
      }
      close () {
        const pg = pages.get(this.pageId)
        if (pg) pg.sockets.delete(this)
      }
    }

    return {
      pages,
      commands,
      emitCdpEvent,
      dispose () {
        globalThis.fetch = origFetchLocal
        globalThis.WebSocket = origWsLocal
        for (const p of pages.values()) {
          for (const tm of p.timers) clearTimeout(tm)
          p.timers.length = 0
        }
        _resetDoubaoConvStateForTest()
      },
    }
  }

  await test('Item 1: normalizeDoubaoAnswerText 保留换行与代码块缩进', () => {
    const raw = '说明第一行   \r\n\r\n\r\n第二行\r\n```python\ndef foo():\n    return 1\n```\r\n\r\n结尾   '
    const out = normalizeDoubaoAnswerText(raw)
    assert.ok(out.includes('说明第一行\n\n第二行'))
    assert.ok(out.includes('```python\ndef foo():\n    return 1\n```'))
    assert.ok(!out.includes('\r'))
    assert.ok(out.endsWith('结尾'))
  })

  await test('Item 2 & 5: parseDoubaoChatUrl 严格校验与防伪造', () => {
    const ok1 = parseDoubaoChatUrl('https://www.doubao.com/chat/abc_12345')
    assert.equal(ok1.chatId, 'abc_12345')
    assert.equal(ok1.url, 'https://www.doubao.com/chat/abc_12345')
    assert.ok(parseDoubaoChatUrl('https://doubao.com/workspace/ws_9876/'))
    assert.equal(parseDoubaoChatUrl('https://www.doubao.com/chat/'), null)
    assert.equal(parseDoubaoChatUrl('http://www.doubao.com/chat/abc_12345'), null)
    assert.equal(parseDoubaoChatUrl('https://user:pass@www.doubao.com/chat/abc_12345'), null)
    assert.equal(parseDoubaoChatUrl('https://evil.example/chat/abc_12345'), null)
  })

  await test('Item 4: modelMeta 倍率透出、消耗/耗时 ASCII 转换与 classifyDoubaoState 早停', async () => {
    assert.equal(parseDoubaoCreditsNum('消耗 6'), 6)
    assert.equal(parseDoubaoCreditsNum('消耗 0.5'), 0.5)
    assert.equal(parseDoubaoCreditsNum('无消耗'), null)
    assert.equal(formatAsciiElapsed('共用时 1 分 5 秒'), '65s')
    assert.equal(formatAsciiElapsed('共用时 6.5 秒'), '6.5s')
    assert.equal(formatAsciiElapsed('共用时 8s'), '8s')
    assert.equal(formatAsciiElapsed(''), '')
    assert.equal(DOUBAO_CONFIRM_ABORT_MS >= 2000 && DOUBAO_CONFIRM_ABORT_MS <= 10000, true)
    assert.equal(DOUBAO_MAX_TABS >= 2 && DOUBAO_MAX_TABS <= 4, true)
    assert.equal(classifyDoubaoState({ verifyRequired: true }).reason, 'verify_required')
    assert.equal(classifyDoubaoState({ waitingConfirm: true }).reason, 'waiting_confirmation')

    const mHome = join(root, 'meta-model')
    mkdirSync(mHome, { recursive: true })
    writeFileSync(join(mHome, 'config.json'), JSON.stringify({ doubaoCdpEnabled: true }))
    writeFileSync(join(mHome, 'doubao-cdp-models.json'), JSON.stringify({
      version: 1, updatedAt: new Date().toISOString(), current: '均衡',
      models: [{ name: '免费档', rate: '0x' }, { name: '均衡', rate: '0.25x' }],
    }))
    const entries = await buildDoubaoCdpEntries({ modelHome: mHome })
    assert.deepEqual(entries[0].modelMeta['均衡'], { name: '均衡', multimodal: true, creditDisplay: '0.25x', creditMultiplier: 0.25 })
    assert.deepEqual(entries[0].modelMeta['免费档'], { name: '免费档', multimodal: true, creditDisplay: '0x', creditMultiplier: 0 })
  })

  await test('Item 8: parseDoubaoSseFrame 解析 Samantha / delta / 跳过 2002 与 2008', () => {
    assert.equal(parseDoubaoSseFrame('[DONE]'), null)
    assert.equal(parseDoubaoSseFrame('{"event_type":2002,"event_data":"{\\"text\\":\\"建议问题\\"}"}'), null)
    assert.equal(parseDoubaoSseFrame('{"event_type":2001,"event_data":"{\\"content_type\\":2008,\\"message\\":{\\"content\\":\\"{\\\\\\"text\\\\\\":\\\\\\"思考\\\\\\"}\\"}}"}'), null)
    const f1 = parseDoubaoSseFrame(JSON.stringify({ event_type: 2001, event_data: JSON.stringify({ message: { role: 'assistant', content: JSON.stringify({ text: '你好' }) } }) }))
    assert.deepEqual(f1, { kind: 'delta', text: '你好', done: false })
    const f2 = parseDoubaoSseFrame(JSON.stringify({ choices: [{ delta: { content: '世界' } }], is_finish: true }))
    assert.deepEqual(f2, { kind: 'delta', text: '世界', done: true })
  })

  await test('Item 1/4/5/6: 保留代码块换行、ASCII 消耗/耗时头、URL 落盘且不抢焦点', async () => {
    _resetDoubaoConvStateForTest()
    const env = makeMockDoubaoEnv()
    const mHome = join(root, 'full-mock-model')
    mkdirSync(mHome, { recursive: true })
    try {
      const headers = {}
      let cap = null
      await serveDoubaoCdpChat({
        payload: { model: 'doubao-work', session_id: 's_demo_1', stream: false, messages: [{ role: 'user', content: '敏感测试正文不应该落盘' }] },
        entry: { name: 'doubao-cdp', adapter: { modelHome: mHome, credentials: { port: 9333 } } },
        res: {
          writableEnded: false,
          headersSent: false,
          setHeader (k, v) { headers[k] = v },
        },
        writeJson: (_r, status, obj) => { cap = { status, obj } },
      })
      assert.equal(cap.status, 200)
      const content = cap.obj.choices[0].message.content
      assert.ok(content.includes('```js\n    const x = 1;\n    console.log(x);\n```'), content)
      assert.equal(headers['X-Dmp-Doubao-Credits'], '6')
      assert.equal(headers['X-Dmp-Doubao-Elapsed'], '65s')
      assert.deepEqual(cap.obj.usage.doubao_meta, { credits: 6, elapsed: '共用时 1 分 5 秒' })

      // 验证不抢前台焦点
      assert.ok(env.commands.some((c) => c.method === 'Emulation.setFocusEmulationEnabled'))
      assert.ok(!env.commands.some((c) => c.method === 'Page.bringToFront'))

      // 验证 URL/chatId 落盘且不含正文
      const sessRaw = readFileSync(join(mHome, 'doubao-cdp-sessions.json'), 'utf8')
      assert.ok(!sessRaw.includes('敏感测试正文不应该落盘'))
      const sess = JSON.parse(sessRaw)
      const first = Object.values(sess.bindings)[0]
      assert.equal(first.chatId, 'TAB1_chat_001')
      assert.equal(first.url, 'https://www.doubao.com/chat/TAB1_chat_001')
    } finally {
      env.dispose()
    }
  })

  await test('Item 4: 安全验证立即退出 (verify_required) 且等待确认早停 (waiting_confirmation)', async () => {
    // 1) verify_required 立即退出，不点击页面
    _resetDoubaoConvStateForTest()
    const env1 = makeMockDoubaoEnv()
    env1.pages.get('TAB1').verifyRequired = true
    try {
      let cap = null
      await serveDoubaoCdpChat({
        payload: { model: 'doubao-work', messages: [{ role: 'user', content: 'hi' }] },
        entry: { name: 'doubao-cdp', adapter: { credentials: { port: 9333 } } },
        res: { writableEnded: false },
        writeJson: (_r, status, obj) => { cap = { status, obj } },
      })
      assert.equal(cap.status, 503)
      assert.equal(cap.obj.error.type, 'bridge_verify_required')
      assert.ok(!env1.commands.some((c) => c.method === 'Input.dispatchMouseEvent'))
    } finally {
      env1.dispose()
    }

    // 2) waiting_confirmation 在 ~4-10s 内主动中断早退
    _resetDoubaoConvStateForTest()
    const env2 = makeMockDoubaoEnv()
    env2.pages.get('TAB1').sendBehavior = (pg) => {
      pg.breakVisible = true
      pg.waitingConfirm = true
    }
    try {
      const t0 = Date.now()
      let cap = null
      await serveDoubaoCdpChat({
        payload: { model: 'doubao-work', messages: [{ role: 'user', content: '执行' }] },
        entry: { name: 'doubao-cdp', adapter: { credentials: { port: 9333 } } },
        res: { writableEnded: false },
        writeJson: (_r, status, obj) => { cap = { status, obj } },
      })
      const elapsed = Date.now() - t0
      assert.equal(cap.status, 503)
      assert.equal(cap.obj.error.type, 'bridge_waiting_confirmation')
      assert.ok(elapsed < 15000, `elapsed=${elapsed}`)
      assert.ok(env2.pages.get('TAB1').breakClicks >= 1)
    } finally {
      env2.dispose()
    }
  })

  await test('Item 7: 多标签页并发池自动新建后台 tab 并行执行并粘性复用', async () => {
    _resetDoubaoConvStateForTest()
    const env = makeMockDoubaoEnv({ allowCreateTab: true })
    try {
      let cap1 = null
      let cap2 = null
      const p1 = serveDoubaoCdpChat({
        payload: { model: 'doubao-work', session_id: 'sess_a', messages: [{ role: 'user', content: 'A' }] },
        entry: { name: 'doubao-cdp', adapter: { credentials: { port: 9333 } } },
        res: { writableEnded: false },
        writeJson: (_r, status, obj) => { cap1 = { status, obj } },
      })
      const p2 = serveDoubaoCdpChat({
        payload: { model: 'doubao-work', session_id: 'sess_b', messages: [{ role: 'user', content: 'B' }] },
        entry: { name: 'doubao-cdp', adapter: { credentials: { port: 9333 } } },
        res: { writableEnded: false },
        writeJson: (_r, status, obj) => { cap2 = { status, obj } },
      })
      await Promise.all([p1, p2])
      assert.equal(cap1.status, 200)
      assert.equal(cap2.status, 200)
      assert.ok(env.commands.some((c) => c.method === 'Target.createTarget' && c.params?.background === true))
      assert.equal(env.pages.size, 2)

      // 再次向 sess_a 发消息应粘性复用，不再新建第 3 个 tab
      let cap3 = null
      await serveDoubaoCdpChat({
        payload: { model: 'doubao-work', session_id: 'sess_a', messages: [{ role: 'user', content: 'A' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'A2' }] },
        entry: { name: 'doubao-cdp', adapter: { credentials: { port: 9333 } } },
        res: { writableEnded: false },
        writeJson: (_r, status, obj) => { cap3 = { status, obj } },
      })
      assert.equal(cap3.status, 200)
      assert.equal(env.pages.size, 2)
    } finally {
      env.dispose()
    }
  })

  await test('Item 8: 被动 Network SSE 旁听实时推送分片且收尾无重复', async () => {
    _resetDoubaoConvStateForTest()
    const env = makeMockDoubaoEnv()
    env.pages.get('TAB1').sendBehavior = (pg, emitEvent) => {
      pg.breakVisible = true
      emitEvent(pg, 'Network.responseReceived', { requestId: 'req-sse-1', response: { url: 'https://www.doubao.com/samantha/chat/completion', mimeType: 'text/event-stream' } })
      pg.timers.push(setTimeout(() => {
        emitEvent(pg, 'Network.eventSourceMessageReceived', {
          requestId: 'req-sse-1',
          eventName: 'message',
          data: JSON.stringify({ event_type: 2001, event_data: JSON.stringify({ message: { role: 'assistant', content: JSON.stringify({ text: '流式' }) } }) }),
        })
      }, 60))
      pg.timers.push(setTimeout(() => {
        emitEvent(pg, 'Network.eventSourceMessageReceived', {
          requestId: 'req-sse-1',
          eventName: 'message',
          data: JSON.stringify({ event_type: 2001, event_data: JSON.stringify({ message: { role: 'assistant', content: JSON.stringify({ text: '输出完成' }) }, is_finish: true }) }),
        })
        emitEvent(pg, 'Network.loadingFinished', { requestId: 'req-sse-1' })
      }, 150))
      pg.timers.push(setTimeout(() => {
        pg.recvs.push({ text: '流式输出完成', preVisible: false, actionBar: true, consume: '消耗 2', elapsed: '共用时 2 秒', loading: [], seen: false })
        pg.breakVisible = false
      }, 220))
    }
    try {
      const chunks = []
      let headStatus = 0
      let ended = false
      await serveDoubaoCdpChat({
        payload: { model: 'doubao-work', stream: true, messages: [{ role: 'user', content: '流式测试' }] },
        entry: { name: 'doubao-cdp', adapter: { credentials: { port: 9333 } } },
        res: {
          get writableEnded () { return ended },
          writeHead (s) { headStatus = s },
          write (c) { chunks.push(String(c)) },
          end () { ended = true },
        },
      })
      assert.equal(headStatus, 200)
      assert.equal(ended, true)
      const dataLines = chunks.join('').split('\n').filter((l) => l.startsWith('data: ') && !l.includes('[DONE]')).map((l) => JSON.parse(l.slice(6)))
      const content = dataLines.map((d) => d.choices?.[0]?.delta?.content || '').join('')
      assert.equal(content, '流式输出完成')
      assert.ok(dataLines.filter((d) => d.choices?.[0]?.delta?.content).length >= 2)
    } finally {
      env.dispose()
    }
  })

  await test('Item 2: 回归验证 — 旧会话 userCount>0 且标题不匹配绝不误判为切换成功', async () => {
    _resetDoubaoConvStateForTest()
    const env = makeMockDoubaoEnv({ tabs: [{ id: 'TAB1', url: 'https://www.doubao.com/chat/old_chat_99' }] })
    const pg = env.pages.get('TAB1')
    pg.title = '旧会话标题'
    pg.userCount = 3
    pg.recvs.push({ text: '旧消息', preVisible: false, actionBar: true, seen: true })
    const mHome = join(root, 'switch-guard-model')
    mkdirSync(mHome, { recursive: true })
    writeFileSync(join(mHome, 'doubao-cdp-sessions.json'), JSON.stringify({
      version: 2,
      bindings: {
        [deriveDoubaoConvKey([{ role: 'user', content: '回到目标' }])]: { title: '目标会话标题', updatedAt: Date.now() },
      },
    }))
    const origEvalHook = (expr) => {
      if (expr.includes('conversation-list-v2-item')) return { x: 100, y: 200 }
      return undefined
    }
    env.dispose()
    // 使用自定义 onEval 重新挂载（点击侧栏后标题仍为旧会话标题且 URL 未变）
    const env2 = makeMockDoubaoEnv({
      tabs: [{ id: 'TAB1', url: 'https://www.doubao.com/chat/old_chat_99' }],
      onEval: (expr, p) => {
        if (expr.includes('conversation-list-v2-item')) return { x: 100, y: 200 }
        if (expr.includes("location.href = 'https://www.doubao.com/chat/'")) {
          p.url = 'https://www.doubao.com/chat/'
          p.recvs = []
          p.userCount = 0
          return true
        }
        return undefined
      },
    })
    const pg2 = env2.pages.get('TAB1')
    pg2.title = '旧会话标题'
    pg2.userCount = 3
    pg2.recvs.push({ text: '旧消息', preVisible: false, actionBar: true, seen: true })
    try {
      let cap = null
      const t0 = Date.now()
      await serveDoubaoCdpChat({
        payload: { model: 'doubao-work', messages: [{ role: 'user', content: '回到目标' }] },
        entry: { name: 'doubao-cdp', adapter: { modelHome: mHome, credentials: { port: 9333 } } },
        res: { writableEnded: false },
        writeJson: (_r, status, obj) => { cap = { status, obj } },
      })
      const elapsed = Date.now() - t0
      // 未误判切换成功 → 等待超过 6s 后回退新建会话，而不是秒级把新消息发进旧会话
      assert.equal(cap.status, 200)
      assert.ok(elapsed >= 5500, `expected sidebar check to reject stale chat and time out before creating new chat, elapsed=${elapsed}`)
      assert.ok(env2.commands.some((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes("location.href = 'https://www.doubao.com/chat/'")))
    } finally {
      env2.dispose()
    }
  })

  // ---------------------------------------------------------------------------
  // 4 大进阶能力离线回归测试
  // ---------------------------------------------------------------------------
  await test('Feature 1: tools-over-text 非流式与流式工具调用解析、历史回传及幻觉名过滤', async () => {
    // 幻觉工具名过滤
    const halluc = parseEmulatedToolCalls('<tool_call>{"name":"evil_tool","arguments":{}}</tool_call>', new Set(['read_file']))
    assert.equal(halluc.toolCalls.length, 0)

    // 多轮 role=tool 历史格式化
    const turn2 = buildDoubaoTurnPrompt([
      { role: 'user', content: '查文件' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.md"}' } }] },
      { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: 'FILE_CONTENT_OK' },
    ], { emulateTools: true, tools: [{ type: 'function', function: { name: 'read_file', description: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }] })
    assert.ok(turn2.prompt.includes('【工具结果 · read_file (c1)】'))
    assert.ok(turn2.prompt.includes('FILE_CONTENT_OK'))

    const tools = [{
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    }, {
      type: 'function',
      function: {
        name: 'dmp_exit_plan_mode',
        description: 'Exit plan',
        parameters: { type: 'object', properties: { plan: { type: 'string' } } },
      },
    }]

    // 非流式 tool_choice=required
    _resetDoubaoConvStateForTest()
    const env1 = makeMockDoubaoEnv()
    env1.pages.get('TAB1').sendBehavior = (pg) => {
      pg.breakVisible = true
      pg.timers.push(setTimeout(() => {
        pg.recvs.push({ text: '先看文件\n<tool_call>{"name":"read_file","arguments":{"path":"README.md"}}</tool_call>', preVisible: false, actionBar: true, loading: [], seen: false })
        pg.breakVisible = false
      }, 150))
    }
    try {
      let cap = null
      await serveDoubaoCdpChat({
        payload: { model: 'doubao-work', stream: false, tools, tool_choice: 'required', messages: [{ role: 'user', content: '读 README' }] },
        entry: { name: 'doubao-cdp', adapter: { emulateTools: true, credentials: { port: 9333 } } },
        res: { writableEnded: false },
        writeJson: (_r, status, obj) => { cap = { status, obj } },
      })
      assert.equal(cap.status, 200)
      assert.equal(cap.obj.choices[0].finish_reason, 'tool_calls')
      assert.equal(cap.obj.choices[0].message.content, '先看文件')
      assert.equal(cap.obj.choices[0].message.tool_calls[0].function.name, 'read_file')
      assert.equal(JSON.parse(cap.obj.choices[0].message.tool_calls[0].function.arguments).path, 'README.md')
    } finally {
      env1.dispose()
    }

    // 流式 SSE 不泄漏 <tool_call> 标签
    _resetDoubaoConvStateForTest()
    const env2 = makeMockDoubaoEnv()
    env2.pages.get('TAB1').sendBehavior = (pg, emitEvent) => {
      pg.breakVisible = true
      emitEvent(pg, 'Network.responseReceived', { requestId: 'req-tc-1', response: { url: 'https://www.doubao.com/samantha/chat/completion', mimeType: 'text/event-stream' } })
      pg.timers.push(setTimeout(() => {
        emitEvent(pg, 'Network.eventSourceMessageReceived', {
          requestId: 'req-tc-1',
          eventName: 'message',
          data: JSON.stringify({ event_type: 2001, event_data: JSON.stringify({ message: { role: 'assistant', content: JSON.stringify({ text: '思考完毕\n<tool_call>{"name":"dmp_exit_plan_mode"' }) } }) }),
        })
      }, 60))
      pg.timers.push(setTimeout(() => {
        emitEvent(pg, 'Network.eventSourceMessageReceived', {
          requestId: 'req-tc-1',
          eventName: 'message',
          data: JSON.stringify({ event_type: 2001, event_data: JSON.stringify({ message: { role: 'assistant', content: JSON.stringify({ text: ',"arguments":{"plan":"step 1"}}</tool_call>' }) }, is_finish: true }) }),
        })
      }, 130))
      pg.timers.push(setTimeout(() => {
        pg.recvs.push({ text: '思考完毕\n<tool_call>{"name":"dmp_exit_plan_mode","arguments":{"plan":"step 1"}}</tool_call>', preVisible: false, actionBar: true, loading: [], seen: false })
        pg.breakVisible = false
      }, 210))
    }
    try {
      const chunks = []
      let ended = false
      await serveDoubaoCdpChat({
        payload: { model: 'doubao-work', stream: true, tools, tool_choice: 'auto', messages: [{ role: 'user', content: '规划一下' }] },
        entry: { name: 'doubao-cdp', adapter: { emulateTools: true, credentials: { port: 9333 } } },
        res: {
          get writableEnded () { return ended },
          writeHead () {},
          write (c) { chunks.push(String(c)) },
          end () { ended = true },
        },
      })
      const dataLines = chunks.join('').split('\n').filter((l) => l.startsWith('data: ') && !l.includes('[DONE]')).map((l) => JSON.parse(l.slice(6)))
      const joinedContent = dataLines.map((d) => d.choices?.[0]?.delta?.content || '').join('')
      assert.ok(!joinedContent.includes('<tool_call'), `leaked XML in content: ${joinedContent}`)
      assert.ok(joinedContent.includes('思考完毕'), joinedContent)
      const tcChunk = dataLines.find((d) => Array.isArray(d.choices?.[0]?.delta?.tool_calls))
      assert.ok(tcChunk, 'missing tool_calls SSE delta chunk')
      assert.equal(tcChunk.choices[0].delta.tool_calls[0].function.name, 'dmp_exit_plan_mode')
      assert.ok(dataLines.some((d) => d.choices?.[0]?.finish_reason === 'tool_calls'))
    } finally {
      env2.dispose()
    }
  })

  await test('Feature 2: --headless=new 配置持久化、Browser.close 关闭与无头提示文案', async () => {
    const modelHome = join(root, 'headless-ctrl-model')
    const dshHome = join(root, 'headless-ctrl-dsh')
    mkdirSync(modelHome, { recursive: true })
    mkdirSync(dshHome, { recursive: true })
    writeFileSync(join(modelHome, 'config.json'), JSON.stringify({ doubaoCdpEnabled: true, autoSyncDsh: false }))
    const ctrl = createControlCore({ modelHome, dshHome, lang: 'zh' })
    const savedRes = await ctrl.handle('POST', '/providers/doubao-cdp/config', { headless: true, emulateTools: false }, 'zh')
    assert.equal(savedRes.status, 200)
    const st = await ctrl.handle('GET', '/providers/doubao-cdp/status', undefined, 'zh')
    assert.equal(st.body.headless, true)
    assert.equal(st.body.emulateTools, false)
    const entries = await buildDoubaoCdpEntries({ modelHome })
    assert.equal(entries[0].adapter.headless, true)
    assert.equal(entries[0].adapter.emulateTools, false)

    // closeDoubaoCdpBrowser 发送 Browser.close
    _resetDoubaoConvStateForTest()
    let closedOnce = false
    const env = makeMockDoubaoEnv({
      onSend: (req) => { if (req.method === 'Browser.close') closedOnce = true },
    })
    const prevFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/json/version')) {
        return { ok: true, json: async () => ({ Browser: 'HeadlessChrome/130', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/TAB1' }) }
      }
      if (String(url).includes('/json/list') && closedOnce) {
        return { ok: true, json: async () => [] }
      }
      return prevFetch(url, init)
    }
    try {
      const cr = await closeDoubaoCdpBrowser({ port: 9333 })
      assert.equal(cr.ok, true)
      assert.equal(closedOnce, true)
    } finally {
      globalThis.fetch = prevFetch
      env.dispose()
    }

    // 无头模式触发 not_logged_in / verify_required 返回切回有头窗口指引
    _resetDoubaoConvStateForTest()
    const env2 = makeMockDoubaoEnv()
    env2.pages.get('TAB1').loggedIn = false
    try {
      let cap = null
      await serveDoubaoCdpChat({
        payload: { model: 'doubao-work', messages: [{ role: 'user', content: 'hi' }] },
        entry: { name: 'doubao-cdp', adapter: { headless: true, credentials: { port: 9333 } } },
        res: { writableEnded: false },
        writeJson: (_r, status, obj) => { cap = { status, obj } },
      })
      assert.equal(cap.status, 503)
      assert.ok(String(cap.obj.error.message).includes('切回有头窗口登录/验证'))
    } finally {
      env2.dispose()
    }
  })

  await test('Feature 3: 多模态图片/附件安全校验、DOM.setFileInputFiles 注入与临时目录清理', async () => {
    const mHome = join(root, 'mm-model')
    mkdirSync(mHome, { recursive: true })
    writeFileSync(join(mHome, 'config.json'), JSON.stringify({ doubaoCdpEnabled: true }))
    writeFileSync(join(mHome, 'doubao-cdp-models.json'), JSON.stringify({
      version: 1, updatedAt: new Date().toISOString(), current: '较快',
      models: [{ name: '较快', rate: '0.1x' }],
    }))
    const entries = await buildDoubaoCdpEntries({ modelHome: mHome })
    assert.equal(entries[0].models[0].multimodal, true)
    assert.equal(entries[0].modelMeta['较快'].multimodal, true)

    // 拒绝 file:// 和内网 SSRF 地址
    await assert.rejects(() => stageDoubaoAttachments([{ kind: 'image', url: 'file:///C:/Windows/win.ini' }]))
    await assert.rejects(() => stageDoubaoAttachments([{ kind: 'image', url: 'http://127.0.0.1:8080/x.png' }]))

    // 端到端 mock 注入（纯图片消息无文字）
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
    _resetDoubaoConvStateForTest()
    let injectedFiles = []
    const env = makeMockDoubaoEnv({
      onSend: (req) => {
        if (req.method === 'DOM.setFileInputFiles') injectedFiles = req.params?.files || []
      },
    })
    const prevSend = env.commands
    // Intercept Runtime.evaluate for input[type="file"] objectId
    const origWs = globalThis.WebSocket
    globalThis.WebSocket = class FileInputFakeWs extends origWs {
      send (raw) {
        const req = JSON.parse(raw)
        if (req.method === 'Runtime.evaluate' && String(req.params?.expression || '').includes('input[type="file"]') && req.params?.returnByValue === false) {
          env.commands.push({ pageId: this.pageId, method: req.method, params: req.params })
          setTimeout(() => this.emit('message', { data: JSON.stringify({ id: req.id, result: { result: { objectId: 'obj-file-1' } } }) }), 0)
          return
        }
        return super.send(raw)
      }
    }
    try {
      let cap = null
      await serveDoubaoCdpChat({
        payload: {
          model: 'doubao-work',
          stream: false,
          messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } }] }],
        },
        entry: { name: 'doubao-cdp', adapter: { credentials: { port: 9333 } } },
        res: { writableEnded: false },
        writeJson: (_r, status, obj) => { cap = { status, obj } },
      })
      assert.equal(cap.status, 200)
      assert.ok(prevSend.some((c) => c.method === 'DOM.enable'))
      assert.equal(injectedFiles.length, 1)
      assert.ok(injectedFiles[0].endsWith('.png'))
      // 返回后临时目录必须已清理
      assert.equal(existsSync(injectedFiles[0]), false)
    } finally {
      globalThis.WebSocket = origWs
      env.dispose()
    }
  })

  await test('P0/P1 全量回归：SSE 去重/尾差/fence 过滤/端口校验/限流下载/空勾选/已取消信号/smart-router 禁工具', async () => {
    // 1) computeStreamRemaining 不因空白/换行规范化差异吞掉末尾
    assert.equal(computeStreamRemaining('第一行\n\n结尾内容', '第一行\r\n\r\n'), '结尾内容')
    assert.equal(computeStreamRemaining('你好世界结束', '你好世界 '), '结束')

    // 2) createDoubaoSseTap 兼容累计快照帧且忽略非 SSE JSON 响应
    const fakeHandlers = {}
    const fakeCdp = {
      on (m, fn) { fakeHandlers[m] = fn; return () => { delete fakeHandlers[m] } },
      async send () { return {} },
    }
    const tap = createDoubaoSseTap(fakeCdp)
    await tap.start()
    tap.resetTurn()
    fakeHandlers['Network.responseReceived']({ requestId: 'json-1', response: { url: 'https://www.doubao.com/chat/history', mimeType: 'application/json' } })
    fakeHandlers['Network.responseReceived']({ requestId: 'sse-1', response: { url: 'https://www.doubao.com/samantha/chat/completion', mimeType: 'text/event-stream' } })
    fakeHandlers['Network.eventSourceMessageReceived']({ requestId: 'sse-1', data: JSON.stringify({ event_type: 2001, event_data: JSON.stringify({ message: { role: 'assistant', content: JSON.stringify({ text: '你好' }) } }) }) })
    fakeHandlers['Network.eventSourceMessageReceived']({ requestId: 'sse-1', data: JSON.stringify({ event_type: 2001, event_data: JSON.stringify({ message: { role: 'assistant', content: JSON.stringify({ text: '你好世界' }) } }) }) })
    assert.equal(tap.getText(), '你好世界')
    fakeHandlers['Network.eventSourceMessageReceived']({ requestId: 'json-1', data: JSON.stringify({ event_type: 2001, event_data: JSON.stringify({ message: { role: 'assistant', content: JSON.stringify({ text: '不应混入' }) } }) }) })
    assert.equal(tap.getText(), '你好世界')
    await tap.stop()

    // 3) createToolAwareDeltaFilter 拦截 ```json\n<tool_call 不泄漏围栏
    const emitted = []
    const flt = createToolAwareDeltaFilter((p) => emitted.push(p))
    flt.push('先说明\n```json')
    flt.push('先说明\n```json\n<tool_call>{"name":"x","arguments":{}}</tool_call>')
    assert.equal(emitted.join(''), '先说明\n')
    assert.equal(flt.isFrozen(), true)

    // 4) createMutexQueue 对已 abort 信号立即 reject
    const mq = createMutexQueue()
    let releaseBlocker = null
    const blocker = mq.withLock(() => new Promise((r) => { releaseBlocker = r }))
    const preAborted = new AbortController()
    preAborted.abort()
    const t0 = Date.now()
    await assert.rejects(() => mq.withLock(async () => 'never', preAborted.signal))
    assert.ok(Date.now() - t0 < 100)
    releaseBlocker()
    await blocker

    // 5) stageDoubaoAttachments 拒绝明文 HTTP、超大 Content-Length 与超限流体
    await assert.rejects(() => stageDoubaoAttachments([{ kind: 'image', url: 'http://example.com/a.png' }]), /HTTPS/)
    await assert.rejects(() => stageDoubaoAttachments([{ kind: 'image', url: 'https://example.com/a.png' }], {
      maxBytes: 1024,
      fetchImpl: async () => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'image/png', 'content-length': '9999' }), body: null }),
    }), /超出限制/)
    await assert.rejects(() => stageDoubaoAttachments([{ kind: 'image', url: 'https://example.com/a.png' }], {
      maxBytes: 10,
      fetchImpl: async () => ({
        ok: true, status: 200, headers: new Headers({ 'content-type': 'image/png' }),
        body: new ReadableStream({ start (c) { c.enqueue(new Uint8Array(20)); c.close() } }),
      }),
    }), /超出限制/)

    // 6) isValidCdpPort & 静态参数去重 & DOUBAO_CDP_PROFILE
    assert.equal(isValidCdpPort(9333), true)
    assert.equal(isValidCdpPort(80), false)
    assert.equal(isValidCdpPort(70000), false)
    assert.equal(isValidCdpPort('bad'), false)
    const src = readFileSync(fileURLToPath(new URL('../core/providers/doubao-cdp.js', import.meta.url)), 'utf8')
    const spawnBlock = src.match(/spawn\(exePath,\s*\[([^\]]*)\]/)[1]
    assert.equal((spawnBlock.match(/'--no-first-run'/g) || []).length, 1)
    const domSrc = readFileSync(fileURLToPath(new URL('../core/providers/doubao-dom.js', import.meta.url)), 'utf8')
    assert.ok(domSrc.includes('MutationObserver') && domSrc.includes('window.__dmpDoubao') && domSrc.includes('!inBody(el)'))
    const origProf = process.env.DOUBAO_CDP_PROFILE
    process.env.DOUBAO_CDP_PROFILE = 'C:\\CustomProfile\\doubao'
    try {
      const stP = await doubaoCdpStatus({ modelHome: join(root, 'sb-prof') })
      assert.equal(stP.profile, 'C:\\CustomProfile\\doubao')
    } finally {
      if (origProf === undefined) delete process.env.DOUBAO_CDP_PROFILE
      else process.env.DOUBAO_CDP_PROFILE = origProf
    }

    // 7) 显式保存空勾选 [] 不被静默还原为全部模型
    const emptySelHome = join(root, 'empty-sel')
    mkdirSync(emptySelHome, { recursive: true })
    writeFileSync(join(emptySelHome, 'config.json'), JSON.stringify({ doubaoCdpEnabled: true, dshModels: { 'doubao-cdp': [] } }))
    assert.deepEqual(await buildDoubaoCdpEntries({ modelHome: emptySelHome }), [])

    // 8) smart-router 在 emulateTools===false 时对带 tools 请求排除 doubao-cdp
    const sr = createSmartRouter()
    const srRes = sr.resolveCandidates({
      requestedModel: 'smart/coding',
      entries: [
        { name: 'doubao-cdp', adapterName: 'doubao-cdp', adapter: { emulateTools: false }, models: [{ raw: 'doubao-work', alias: 'doubao-cdp/doubao-work' }] },
        { name: 'api-p', models: [{ raw: 'gpt-5', alias: 'api-p/gpt-5' }] },
      ],
      cfg: normalizeSmartRouterConfig({ enabled: true }),
      payload: { tools: [{ type: 'function', function: { name: 'read' } }], messages: [{ role: 'user', content: 'hi' }] },
      resolveFn: () => null,
    })
    assert.equal(srRes.candidates[0].alias, 'api-p/gpt-5')
  })
} finally {
  globalThis.fetch = origFetch
  if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv
  else delete process.env.NODE_ENV
  if (origModelHome !== undefined) process.env.DSH_MODEL_HOME = origModelHome
  else delete process.env.DSH_MODEL_HOME
  try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
}

console.log(`RESULT: pass ${pass} / fail ${fail}`)
process.exit(fail ? 1 : 0)
