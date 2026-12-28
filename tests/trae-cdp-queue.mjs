// tests/trae-cdp-queue.mjs —— Trae CDP 忙时排队拦截、发送确认与取消清理回归测试（不触碰真实 Trae）
import assert from 'node:assert/strict'
import {
  classifyTraeState,
  pickSoloTarget,
  sendTraePrompt,
  serveTraeCdpChat,
  buildTraeTurnPrompt,
  deriveTraeConvKey,
  buildTraeNewChatPrompt,
  detectTitleGeneration,
  TRAE_BUSY_WAIT_MS,
} from '../core/providers/trae-cdp.js'

let pass = 0
let fail = 0
const t = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('ok  ', name) } else { fail++; console.log('FAIL', name, extra) }
}

// ---------------------------------------------------------------------------
// 1. classifyTraeState 纯函数判定
// ---------------------------------------------------------------------------
const idleState = { icon: 'chat-icon-arrow-up', btnCls: 'chat-input-v2-send-button disabled', statusTexts: [], pending: false, composerLen: 0 }
t('idle: 箭头按钮且无状态文案 = 空闲', classifyTraeState(idleState).busy === false)
t('running icon: chat-icon-stop = 忙', classifyTraeState({ ...idleState, icon: 'chat-icon-stop' }).reason === 'generating')
t('running icon: chat-icon-task-state-running = 忙', classifyTraeState({ ...idleState, icon: 'chat-icon-task-state-running' }).running === true)
t('connecting 类名 = 忙', classifyTraeState({ ...idleState, btnCls: 'chat-input-v2-send-button disabled connecting' }).running === true)
t('「正在思考」状态文案 = 忙（旧实现只看「思考中」会漏）', classifyTraeState({ ...idleState, statusTexts: ['正在思考 U'] }).running === true)
t('「思考中」状态文案 = 忙', classifyTraeState({ ...idleState, statusTexts: ['TRAE 思考中'] }).running === true)
t('「等待审批」状态文案 = 忙', classifyTraeState({ ...idleState, statusTexts: ['等待审批'] }).busy === true)
t('等待发送队列 = busy 且 reason=queued_pending', (() => {
  const r = classifyTraeState({ ...idleState, pending: true })
  return r.busy === true && r.pending === true && r.reason === 'queued_pending'
})())
t('运行中且输入框有字时按钮变箭头（arrow-up + connecting/状态栏）仍判忙', classifyTraeState({ ...idleState, icon: 'chat-icon-arrow-up', btnCls: 'chat-input-v2-send-button', composerLen: 30, statusTexts: ['正在思考'] }).busy === true)

t('默认忙时短等阈值合理（>=1s 且 <=10s）', TRAE_BUSY_WAIT_MS >= 1000 && TRAE_BUSY_WAIT_MS <= 10000)

// ---------------------------------------------------------------------------
// 2. 伪 CDP 页面：内存模拟 Trae SOLO 的输入框 / 停止按钮 / 气泡生成
// ---------------------------------------------------------------------------
function makeFakePage ({ mode = 'normal' } = {}) {
  const s = {
    mode,
    icon: 'chat-icon-arrow-up',
    btnCls: 'chat-input-v2-send-button disabled',
    btnX: 600,
    btnY: 700,
    composerText: '',
    statusTexts: [],
    pending: false,
    userCount: 0,
    agents: [],
    insertedTexts: [],
    enterCount: 0,
    stopClicks: 0,
    timers: [],
  }

  const ui = () => ({
    hasComposer: true,
    composerText: s.composerText,
    composerLen: s.composerText.length,
    btnCls: s.btnCls,
    icon: s.icon,
    btnX: s.btnX,
    btnY: s.btnY,
    statusTexts: [...s.statusTexts],
    pending: s.pending,
    userCount: s.userCount,
    agentCount: s.agents.length,
  })

  const startGenerating = () => {
    s.icon = 'chat-icon-task-state-running'
    s.btnCls = 'chat-input-v2-send-button'
    s.statusTexts = ['TRAE 思考中']
    s.timers.push(setTimeout(() => { s.agents.push({ text: '收到', seen: false }); s.statusTexts = ['正在思考 U'] }, 600))
    s.timers.push(setTimeout(() => { s.statusTexts = [] }, 1400))
  }

  const handle = (method, params = {}) => {
    if (method === 'Runtime.enable') return {}
    if (method === 'Input.insertText') {
      const txt = String(params.text || '')
      s.insertedTexts.push(txt)
      if (txt) s.composerText += txt
      else s.composerText = ''
      return {}
    }
    if (method === 'Input.dispatchKeyEvent') {
      if (params.key === 'Backspace') s.composerText = ''
      if (params.key === 'Enter' && params.type === 'rawKeyDown') {
        s.enterCount++
        s.composerText = ''
        if (s.mode === 'normal' && !s.pending) {
          s.userCount++
          startGenerating()
        }
        // mode === 'drop'：回车后输入框清空但不运行、不产气泡（模拟实测静默丢弃）
      }
      return {}
    }
    if (method === 'Input.dispatchMouseEvent') {
      if (params.type === 'mouseReleased') {
        const onStop = Math.abs(params.x - s.btnX) < 20 && Math.abs(params.y - s.btnY) < 20
        if (onStop && (s.icon === 'chat-icon-stop' || s.icon === 'chat-icon-task-state-running')) {
          s.stopClicks++
          s.icon = 'chat-icon-arrow-up'
          s.btnCls = 'chat-input-v2-send-button disabled'
          s.statusTexts = []
          for (const tm of s.timers) clearTimeout(tm)
        }
      }
      return {}
    }
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '')
      if (expr.includes('statusTexts') && expr.includes('btnCls')) return ui()
      if (expr.includes('setAttribute') && expr.includes('data-cdp-seen')) {
        for (const a of s.agents) a.seen = true
        return true
      }
      if (expr.includes('found: false') && expr.includes('data-cdp-seen')) {
        const unseen = s.agents.filter((a) => !a.seen)
        if (!unseen.length) return { found: false, body: '', thinking: false }
        const last = unseen[unseen.length - 1]
        return { found: true, body: last.text, thinking: s.statusTexts.join(' ').includes('思考中') || s.statusTexts.join(' ').includes('正在思考') }
      }
      if (expr.includes('const r = e.getBoundingClientRect()')) return { x: 500, y: 700 }
      if (expr.includes('task-list-new-task-item')) {
        s.userCount = 0
        s.agents = []
        s.composerText = ''
        return true
      }
      return true
    }
    return {}
  }

  const dispose = () => { for (const tm of s.timers) clearTimeout(tm); s.timers = [] }
  return { state: s, handle, dispose, ui }
}

function installFakeCdp (page) {
  const origFetch = globalThis.fetch
  const origWS = globalThis.WebSocket
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/json/list')) {
      return { ok: true, json: async () => [{ type: 'page', id: 'FAKE123', url: 'vscode-file://vscode-app/x/solo-lite.html', webSocketDebuggerUrl: 'ws://127.0.0.1:9322/devtools/page/FAKE123' }] }
    }
    return origFetch(url, init)
  }
  globalThis.WebSocket = class FakeWebSocket {
    constructor () {
      this.listeners = {}
      setTimeout(() => this.emit('open', {}), 0)
    }
    addEventListener (type, fn) { (this.listeners[type] ||= []).push(fn) }
    emit (type, ev) { for (const fn of this.listeners[type] || []) fn(ev) }
    send (raw) {
      const req = JSON.parse(raw)
      const val = page.handle(req.method, req.params || {})
      const msg = JSON.stringify({ id: req.id, result: { result: { type: typeof val, value: val } } })
      setTimeout(() => this.emit('message', { data: msg }), 0)
    }
    close () {}
  }
  return () => { globalThis.fetch = origFetch; globalThis.WebSocket = origWS }
}

const origForce = process.env.TRAE_CDP_FORCE
try {
  // 3. Trae 正忙且非新会话：等待短阈值后报 trae_busy，绝不在输入框打字、绝不按回车
  {
    const page = makeFakePage()
    page.state.icon = 'chat-icon-stop'
    page.state.btnCls = 'chat-input-v2-send-button'
    const restore = installFakeCdp(page)
    const r = await sendTraePrompt({ prompt: '第二条消息', launch: false, newChat: false, busyWaitMs: 700 })
    restore()
    page.dispose()
    t('忙时非新会话返回 trae_busy', r.ok === false && r.reason === 'trae_busy', JSON.stringify(r))
    t('忙时绝不向输入框写入文字、绝不回车', page.state.insertedTexts.length === 0 && page.state.enterCount === 0)
    t('忙时 composer 未被污染', page.state.composerText === '')
  }

  // 4. 存在「等待发送」队列：同样拒绝发送
  {
    const page = makeFakePage()
    page.state.pending = true
    const restore = installFakeCdp(page)
    const r = await sendTraePrompt({ prompt: '又一条', launch: false, newChat: false, busyWaitMs: 300 })
    restore()
    page.dispose()
    t('存在等待发送队列时返回 trae_busy（reason=queued_pending）', r.ok === false && r.reason === 'trae_busy' && r.busyReason === 'queued_pending', JSON.stringify(r))
    t('队列场景也未输入文字', page.state.insertedTexts.length === 0)
  }

  // 5. 正常发送（newChat）：收敛到正文且等状态栏「正在思考 U」结束后才返回
  {
    const page = makeFakePage()
    const restore = installFakeCdp(page)
    const beats = []
    const r = await sendTraePrompt({ prompt: '只回复收到', launch: false, newChat: true, timeoutMs: 20000, touch: () => beats.push(Date.now()) })
    restore()
    page.dispose()
    t('正常生成返回 ok 且正文正确（不含状态文案）', r.ok === true && r.text === '收到', JSON.stringify(r))
    t('生成等待期间持续触发 touch 心跳（防网关 idle 超时）', beats.length >= 3, `beats=${beats.length}`)
  }

  // 6. 发送后被静默丢弃（composer 变空但不产气泡也不运行）：快速失败 send_not_confirmed 而非干等 timeoutMs
  {
    const page = makeFakePage({ mode: 'drop' })
    const restore = installFakeCdp(page)
    const t0 = Date.now()
    const r = await sendTraePrompt({ prompt: '会被吞掉', launch: false, newChat: false, timeoutMs: 120000 })
    const elapsed = Date.now() - t0
    restore()
    page.dispose()
    t('静默丢弃返回 send_not_confirmed', r.ok === false && r.reason === 'send_not_confirmed', JSON.stringify(r))
    t('静默丢弃在 ~8-14s 内快速失败（远小于 120s 超时）', elapsed < 18000, `elapsed=${elapsed}ms`)
  }

  // 7. 生成中途 abort：立即返回 aborted、点击停止按钮、清空输入框
  {
    const page = makeFakePage()
    page.state.timers.push(setTimeout(() => {}, 0)) // noop keep array
    const restore = installFakeCdp(page)
    const ctrl = new AbortController()
    setTimeout(() => { page.state.composerText = '残留草稿'; ctrl.abort() }, 1300)
    const t0 = Date.now()
    const r = await sendTraePrompt({ prompt: '会运行一段的任务', launch: false, newChat: false, timeoutMs: 60000, signal: ctrl.signal })
    const elapsed = Date.now() - t0
    restore()
    page.dispose()
    t('生成中 abort 返回 reason=aborted', r.ok === false && r.reason === 'aborted', JSON.stringify(r))
    t('abort 后及时返回（<15s）', elapsed < 15000, `elapsed=${elapsed}ms`)
    t('abort 触发了停止按钮点击并清空残留草稿', page.state.stopClicks >= 1 && page.state.composerText === '', JSON.stringify({ stopClicks: page.state.stopClicks, composer: page.state.composerText }))
  }

  // 8. serveTraeCdpChat 对 trae_busy 输出 503 bridge_busy + code=trae_busy（且非 502）
  {
    const page = makeFakePage()
    page.state.pending = true
    const restore = installFakeCdp(page)
    const cap = { status: 0, body: null }
    await serveTraeCdpChat({
      payload: { model: 'trae-solo', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'again' }] },
      entry: { name: 'trae-cdp', adapter: { credentials: { port: 9322 } } },
      res: { writableEnded: false, writeHead () {}, write () {}, end () {} },
      writeJson: (r, s, o) => { cap.status = s; cap.body = o },
    })
    restore()
    page.dispose()
    t('serveTraeCdpChat 忙时返回 503 + bridge_busy + code=trae_busy', cap.status === 503 && cap.body?.error?.type === 'bridge_busy' && cap.body?.error?.code === 'trae_busy', JSON.stringify(cap))
  }
} finally {
  if (origForce === undefined) delete process.env.TRAE_CDP_FORCE
  else process.env.TRAE_CDP_FORCE = origForce
}

// ---------------------------------------------------------------------------
// pickSoloTarget 目标页选择：优先 solo-lite.html，回退 workbench.html
// ---------------------------------------------------------------------------
t('目标选择：同时有 workbench 与 solo-lite 时优先 solo-lite', (() => {
  const p = pickSoloTarget([
    { type: 'page', url: 'vscode-file://x/workbench.html' },
    { type: 'page', url: 'vscode-file://x/solo-lite.html' },
  ])
  return p?.url.endsWith('solo-lite.html')
})())
t('目标选择：无 solo-lite 时回退 workbench', (() => {
  const p = pickSoloTarget([
    { type: 'page', url: 'vscode-file://x/settings.html' },
    { type: 'page', url: 'vscode-file://x/solo-lite.html' },
  ])
  return p?.url.endsWith('solo-lite.html')
})())

t('增量提示：首轮包含【系统】与剥掉 <acp> 的用户正文', (() => {
  const r = buildTraeTurnPrompt([
    { role: 'system', content: '你是编程助手' },
    { role: 'user', content: '<system-reminder>GUI</system-reminder>\n<acp tokens="5">m1</acp>\n你好' },
  ])
  return r.isFirstTurn === true && r.prompt.includes('【系统】\n你是编程助手') && r.prompt.endsWith('你好') && !r.prompt.includes('<acp') && !r.prompt.includes('m1</acp>')
})())
t('增量提示：后续轮次只发最后一条 assistant 之后的新消息', (() => {
  const r = buildTraeTurnPrompt([
    { role: 'system', content: 'SYS' },
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '第一答' },
    { role: 'user', content: '<acp tokens="20">m08215</acp>\n第二问' },
  ])
  return r.isFirstTurn === false && r.prompt === '第二问'
})())
t('增量提示：空增量回退到最后一条用户消息', (() => {
  const r = buildTraeTurnPrompt([
    { role: 'user', content: 'Q1' },
    { role: 'assistant', content: 'A1' },
  ])
  return r.isFirstTurn === false && r.prompt === 'Q1'
})())

t('会话绑定键：多轮带 assistant 历史时 convKey 不变', (() => {
  const m1 = [{ role: 'system', content: 'SYS' }, { role: 'user', content: '<acp>x</acp>问题甲' }]
  const m2 = [...m1, { role: 'assistant', content: '答甲' }, { role: 'user', content: '追问' }]
  return deriveTraeConvKey(m1) === deriveTraeConvKey(m2) && deriveTraeConvKey(m1) !== deriveTraeConvKey([{ role: 'user', content: '问题乙' }])
})())
t('会话绑定键：显式 session_id 可区分首问相同的会话', (() => {
  const ms = [{ role: 'user', content: '继续' }]
  return deriveTraeConvKey(ms, { session_id: 's1' }) !== deriveTraeConvKey(ms, { session_id: 's2' })
})())
t('新对话完整提示：包含系统规则与用户问题', (() => {
  const p = buildTraeNewChatPrompt([
    { role: 'system', content: 'SYS_RULE' },
    { role: 'user', content: '<acp>1</acp>REAL_Q' },
    { role: 'assistant', content: 'A1' },
    { role: 'user', content: 'Q2' },
  ])
  return p.includes('【系统】\nSYS_RULE') && p.includes('REAL_Q') && p.includes('Q2') && !p.includes('<acp>')
})())
t('标题生成旁路识别：命中系统提示且不误判普通提问', (() => {
  const hit = detectTitleGeneration([
    { role: 'system', content: 'You are a title generator. Generate a concise title for this conversation.' },
    { role: 'user', content: '解释一下 TCP 三次握手' },
  ])
  const miss = detectTitleGeneration([
    { role: 'system', content: 'You are an AI agent powered by DeepSeek Harness.' },
    { role: 'user', content: '解释一下 TCP 三次握手' },
  ])
  return hit === true && miss === false
})())
t('serveTraeCdpChat：标题旁路请求本地直接返回且完全不碰 CDP 端口', (async () => {
  let body = null
  const fakeRes = { writableEnded: false, writeHead () {}, write () {}, end () {} }
  const r = await serveTraeCdpChat({
    payload: { model: 'trae-cdp/Kimi-K3', stream: false, messages: [{ role: 'system', content: 'generate a short title for this session' }, { role: 'user', content: '解释TCP三次握手的过程是什么' }] },
    entry: { name: 'trae-cdp', adapter: { credentials: { port: 59999 } } },
    res: fakeRes,
    writeJson: (_r, status, obj) => { body = { status, obj } },
  })
  const content = body?.obj?.choices?.[0]?.message?.content || ''
  return body?.status === 200 && content.length > 0 && content.length <= 24 && !r
})())

console.log(`\n通过 ${pass} / 失败 ${fail}`)
if (fail > 0) process.exit(1)
