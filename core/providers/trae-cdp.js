// core/providers/trae-cdp.js —— Trae「CDP 桥」可选通道
// 背景：
//   Trae 的对话请求由 native ai-agent（TTNet）发出，扩展宿主的 node http 层看不到，
//   复刻 HTTP 时缺少 native 侧身份/签名（icube-dc 设备密钥），远端返回 403 4011 access_rejected[U002]。
//   本通道的做法是「借壳」：通过 CDP 驱动已登录的 Trae 窗口（SOLO 页），把输入写进输入框并回车，
//   再从页面 DOM 收敛出助手回复，转成 OpenAI 兼容响应。
//
// 依赖（必须满足）：
//   1) 用户本机已登录 Trae CN；
//   2) Trae 以 `--remote-debugging-port=<port>` 启动（本模块可代为拉起）；
//   3) 窗口停在 SOLO 页（solo-lite.html）。
// 已知限制：
//   - 非流式感知：只能等页面气泡稳定后整体返回，首字延迟取决于 UI 渲染；
//   - 单会话串行：多个请求同时打进来会抢同一个输入框，因此这里内置全局互斥；
//   - 模型可通过 CDP 切换界面下拉框：传具体模型名（如 trae-cdp/GLM-5.3-Flash）会先切模型再提问；
//     传 trae-solo 则跟随界面当前模型、不改动选择。

import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { writeJsonAtomic } from '../store.js'

export const TRAE_CDP_DEFAULT_PORT = 9322
export const TRAE_CDP_TIMEOUT_MS = 180000
export const TRAE_SOLO_ALIAS = 'trae-solo'
/** 发送前若 Trae 正忙，最多等待其自然结束的毫秒数；仍忙则报错而不把消息塞进输入框。 */
export const TRAE_BUSY_WAIT_MS = 5000
const POLL_INTERVAL_MS = 700
const STABLE_ROUNDS = 3
const MODELS_CACHE_FILE = 'trae-cdp-models.json'
const SEND_CONFIRM_TIMEOUT_MS = 8000
// 实测 Trae SOLO 点击停止后后台任务收尾（落「手动终止输出」、图标恢复 arrow-up）可能需 10~15s，4s 会误判仍在运行并提前返回
const STOP_WAIT_MS = 18000
/** 页面状态栏/按钮里出现这些字样时，说明 Trae 正在生成或等待人工处理，此时键入的消息会被排进「等待发送」。 */
export const TRAE_BUSY_STATUS_RE = /(思考中|正在思考|运行中|正在运行|执行中|正在执行|生成中|正在生成|处理中|正在处理|连接中|正在连接|排队中|等待发送|等待审批|等待确认|等待批准|待审批|待确认|等待你的|需要你确认|Thinking|Running|Generating|Working)/i

/**
 * 只读探测 SOLO 页：发送按钮图标/类名、输入框文本、最后一个助手节点的状态栏、是否存在「等待发送」队列。
 * 不点击、不写入，任何时候都可安全调用。
 */
export const TRAE_UI_STATE_EXPR = `(() => {
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim()
  const btn = document.querySelector('.chat-input-v2-send-button')
  const iconEl = btn && btn.querySelector('[data-testid]')
  const icon = iconEl ? String(iconEl.getAttribute('data-testid') || '') : ''
  const btnCls = btn ? String(btn.className || '') : ''
  const composerEls = [...document.querySelectorAll('[contenteditable="true"]')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
  const preferred = composerEls.filter((el) => String(el.className || '').includes('chat-input'))
  const pool = preferred.length ? preferred : composerEls
  const composer = pool[pool.length - 1] || null
  const composerText = composer ? clean(composer.innerText) : ''
  const agents = [...document.querySelectorAll('.turn__agent-message')]
  const lastAgent = agents[agents.length - 1] || null
  const statusTexts = []
  if (lastAgent) {
    for (const e of [...lastAgent.querySelectorAll('.status-text')].slice(-3)) {
      const t = clean(e.innerText || e.textContent)
      if (t) statusTexts.push(t)
    }
    // 刚出现、尚未渲染正文的助手节点：整段文字就是状态提示（如「TRAE 思考中」）
    if (!lastAgent.querySelector('.status-text') && !lastAgent.querySelector('.markdown-renderer')) {
      const t = clean(lastAgent.innerText).slice(-160)
      if (t) statusTexts.push(t)
    }
  }
  // 「等待发送」只在消息气泡之外才算排队提示，避免把对话正文里的同名词误判成队列
  let pending = false
  try {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node
    while ((node = walker.nextNode())) {
      if (String(node.nodeValue || '').indexOf('等待发送') < 0) continue
      const pe = node.parentElement
      if (pe && pe.closest('.turn__user-message, .turn__agent-message, .markdown-renderer')) continue
      pending = true
      break
    }
  } catch { /* 探测失败按无队列处理 */ }
  const r = btn ? btn.getBoundingClientRect() : null
  return {
    hasComposer: !!composer,
    composerText,
    composerLen: composerText.length,
    btnCls,
    icon,
    btnX: r ? r.x + r.width / 2 : 0,
    btnY: r ? r.y + r.height / 2 : 0,
    statusTexts,
    pending,
    userCount: document.querySelectorAll('.turn__user-message').length,
    agentCount: agents.length,
  }
})()`

/**
 * 把页面探测结果归类为 运行中 / 排队等待 / 空闲（纯函数，便于单测）。
 * 注意：Trae 在「运行中且输入框已有文字」时发送按钮会变回箭头，所以不能只看按钮图标，还要看助手节点状态栏。
 */
export function classifyTraeState (state) {
  const s = state || {}
  const icon = String(s.icon || '').toLowerCase()
  const cls = String(s.btnCls || '').toLowerCase()
  const statusText = Array.isArray(s.statusTexts) ? s.statusTexts.join(' | ') : ''
  const pending = s.pending === true || /等待发送/.test(statusText)
  const stopIcon = icon.includes('stop') || icon.includes('task-state-running')
  const connecting = /(?:^|\s)connecting(?:\s|$)/.test(cls)
  const statusMatch = TRAE_BUSY_STATUS_RE.exec(statusText)
  const running = stopIcon || connecting || !!statusMatch
  let reason = ''
  if (pending) reason = 'queued_pending'
  else if (statusMatch) reason = 'waiting_or_running'
  else if (stopIcon) reason = 'generating'
  else if (connecting) reason = 'connecting'
  return { running, pending, busy: running || pending, reason }
}

function defaultModelHome () {
  if (process.env.DSH_MODEL_HOME) return process.env.DSH_MODEL_HOME
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const primary = join(dshHome, 'dsh-model')
  const legacy = join(homedir(), '.dsh-model')
  return (existsSync(primary) || !existsSync(legacy)) ? primary : legacy
}

/**
 * 判断是否为临时/沙箱 modelHome（非本插件默认数据目录）。
 * 沙箱环境下严禁探测宿主机 CDP 端口，避免测试或隔离配置受到本机正在运行的 Trae 干扰。
 */
function isIsolatedModelHome (modelHome) {
  try {
    const target = String(modelHome || '').trim()
    if (!target) return true
    return resolve(target).toLowerCase() !== resolve(defaultModelHome()).toLowerCase()
  } catch {
    return true
  }
}

export function readCachedTraeModels (modelHome = defaultModelHome()) {
  try {
    const doc = JSON.parse(readFileSync(join(modelHome, MODELS_CACHE_FILE), 'utf8'))
    return {
      current: String(doc?.current || ''),
      updatedAt: String(doc?.updatedAt || ''),
      models: Array.isArray(doc?.models) ? doc.models.filter((m) => m && typeof m.name === 'string' && m.name) : [],
    }
  } catch {
    return { current: '', updatedAt: '', models: [] }
  }
}

async function writeCachedTraeModels (modelHome, data) {
  if (!modelHome || !Array.isArray(data?.models) || !data.models.length) return
  try {
    await writeJsonAtomic(join(modelHome, MODELS_CACHE_FILE), {
      version: 1,
      updatedAt: new Date().toISOString(),
      current: String(data.current || ''),
      models: data.models,
    }, { keepBak: false })
  } catch { /* 缓存失败不影响功能 */ }
}

function parseRateNum (rate) {
  const m = /(\d+(?:\.\d+)?)\s*x/i.exec(String(rate || ''))
  return m ? Number(m[1]) : 0
}

// 页面尾部固定 UI 文案，用于裁剪回复
const TAIL_MARKERS = [
  '@ 添加上下文，/ 使用命令和技能',
  '手动审批',
  '@ 添加',
]

function safeErr (e) {
  return String(e && e.message ? e.message : e)
}

function sleep (ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function defaultTraeExe () {
  const candidates = [
    process.env.TRAE_EXE || '',
    join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'Trae CN', 'Trae CN.exe'),
    join(homedir(), 'AppData', 'Local', 'Programs', 'Trae CN', 'Trae CN.exe'),
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p)) || ''
}

// ---------------------------------------------------------------------------
// CDP 基础
// ---------------------------------------------------------------------------
export async function cdpList (port = TRAE_CDP_DEFAULT_PORT, timeoutMs = 1500) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: ctrl.signal })
    if (!r.ok) return []
    const list = await r.json()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 选择驱动用的 Trae 对话页面：优先 SOLO 独立窗口（solo-lite.html），其次 workbench.html，再回退任意 page。
 * 原因：solo-lite 使用标准 chat-icon-* data-testid 状态图标，且 Enter/停止按钮均可靠触发；
 * workbench 的 IDE 侧边栏会被全局快捷键拦截按键且图标无 data-testid，仅作兜底。
 */
export function pickSoloTarget (list) {
  const arr = Array.isArray(list) ? list : []
  return arr.find((t) => t?.type === 'page' && /solo-lite\.html/.test(t.url || '')) ||
    arr.find((t) => t?.type === 'page' && /workbench\.html/.test(t.url || '')) ||
    arr.find((t) => t?.type === 'page') || null
}

/**
 * 将 /json/list 返回的调试目标规范化为固定本机回环地址的 WS URL，
 * 防止伪造的 /json/list 响应把 WebSocket 指向非本机地址。
 */
function cdpTargetWsUrl (target, port = TRAE_CDP_DEFAULT_PORT) {
  const p = Number(port || TRAE_CDP_DEFAULT_PORT)
  let pathname = ''
  try {
    const u = new URL(String(target?.webSocketDebuggerUrl || ''))
    if (u.protocol === 'ws:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) pathname = u.pathname + u.search
  } catch { /* fall through */ }
  if (!pathname) {
    const id = String(target?.id || '')
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('cdp_invalid_target')
    pathname = `/devtools/page/${id}`
  }
  return `ws://127.0.0.1:${p}${pathname}`
}

function connectCdp (wsUrl) {
  const parsed = new URL(String(wsUrl || ''))
  if (parsed.protocol !== 'ws:' || (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')) {
    throw new Error('cdp_non_loopback_ws_rejected')
  }
  const ws = new WebSocket(wsUrl)
  let seq = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  })
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve())
    ws.addEventListener('error', () => reject(new Error('cdp_ws_error')))
    setTimeout(() => reject(new Error('cdp_ws_timeout')), 5000)
  })
  const send = (method, params = {}, timeoutMs = 8000) => new Promise((resolve, reject) => {
    const id = ++seq
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`cdp_timeout:${method}`)) }, timeoutMs)
    pending.set(id, (m) => { clearTimeout(timer); resolve(m) })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r?.error) throw new Error(`cdp_eval:${r.error.message || 'error'}`)
    const ex = r?.result?.exceptionDetails
    if (ex) throw new Error(`cdp_eval_exception:${String(ex.text || '').slice(0, 200)}`)
    return r?.result?.result?.value
  }
  return { ws, ready, send, evaluate, close: () => { try { ws.close() } catch {} } }
}

function traeImageName (exePath) {
  return String(exePath || '').split(/[\\/]/).pop() || 'Trae CN.exe'
}

/** 检测本机是否已有 Trae 进程在跑（不区分是否带调试端口）。 */
async function isTraeProcessRunning (exePath) {
  const image = traeImageName(exePath)
  try {
    const out = await new Promise((resolve, reject) => {
      execFile('tasklist', ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
        if (err) reject(err)
        else resolve(String(stdout || ''))
      })
    })
    return out.includes(image)
  } catch {
    return false
  }
}

/** 结束全部 Trae 进程（ best effort，用于“已运行但无调试端口”的自动重启）。 */
async function killTraeProcesses (exePath) {
  const image = traeImageName(exePath)
  try {
    await new Promise((resolve) => {
      execFile('taskkill', ['/IM', image, '/F', '/T'], { timeout: 8000, windowsHide: true }, () => resolve())
    })
  } catch { /* ignore */ }
}

/**
 * 拉起 Trae（带调试端口）。已运行返回 existing。
 * 已运行但未带调试端口时：Electron 单实例机制会让新 spawn 并入现有进程、永远开不出 CDP，
 * 因此默认自动重启 Trae（TRAE_CDP_AUTORESTART=0 可关闭）。
 */
export async function ensureTraeRunning ({ port = TRAE_CDP_DEFAULT_PORT, exe = '', log = () => {} } = {}) {
  const alive = pickSoloTarget(await cdpList(port))
  if (alive) return { ok: true, launched: false, target: alive }
  const exePath = exe || defaultTraeExe()
  if (!exePath) return { ok: false, launched: false, reason: 'trae_exe_not_found' }
  const env = { ...process.env }
  // 关键：父进程若带 ELECTRON_RUN_AS_NODE=1，Electron 会把 --remote-debugging-port 当 node 参数
  delete env.ELECTRON_RUN_AS_NODE
  if (await isTraeProcessRunning(exePath)) {
    if (process.env.TRAE_CDP_AUTORESTART === '0') {
      log('[trae-cdp] Trae 已运行但无调试端口（自动重启已禁用）')
      return { ok: false, launched: false, reason: 'trae_running_without_cdp', hint: '关闭 Trae 后重试，或移除 TRAE_CDP_AUTORESTART=0 允许自动重启' }
    }
    log('[trae-cdp] Trae 已运行但无调试端口，自动重启以启用 CDP')
    await killTraeProcesses(exePath)
    await sleep(2000)
  }
  log('[trae-cdp] launching Trae with remote debugging')
  // 安全：显式只绑定回环地址，且绝不传 --remote-allow-origins。
  // Chromium 在缺省 allow-origins 时会拒绝一切携带 Origin 头的 WS 握手（网页跨站劫持返回 403），
  // 而本模块使用的 Node/undici WebSocket 不发送 Origin 头，可正常连接。
  const child = spawn(exePath, [
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ], {
    detached: true,
    stdio: 'ignore',
    env,
  })
  child.unref()
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    await sleep(1500)
    const t = pickSoloTarget(await cdpList(port))
    if (t) return { ok: true, launched: true, target: t }
  }
  return { ok: false, launched: true, reason: 'cdp_not_ready' }
}

// ---------------------------------------------------------------------------
// DOM 驱动：发一条消息并收敛回复
// ---------------------------------------------------------------------------
function commonPrefixLen (a, b) {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++
  return i
}

function stripTail (text) {
  let out = String(text || '')
  for (const m of TAIL_MARKERS) {
    const i = out.indexOf(m)
    if (i >= 0) out = out.slice(0, i)
  }
  // 去掉结尾的时间戳行（如 "15:04"）与孤立模型名行
  return out.replace(/\n\s*\d{1,2}:\d{2}\s*$/g, '').trim()
}

// 全局互斥：同一时刻只驱动一个输入框
let chain = Promise.resolve()
function makeAbortError (message = 'The operation was aborted') {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

/** 可被 signal 提前唤醒的 sleep：返回 true 表示自然到时，false 表示被中止。 */
function sleepAbort (ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false)
    let onAbort = null
    const t = setTimeout(() => {
      if (onAbort && signal) signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    onAbort = () => { clearTimeout(t); resolve(false) }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 串行互斥锁；传入 signal 时，排队等待锁的过程中被取消则立即拒绝（不再占锁），
 * 拿到锁后 fn 内也会看到 signal.aborted。
 */
function withLock (fn, signal) {
  const task = async () => {
    if (signal?.aborted) throw makeAbortError()
    return fn()
  }
  const run = signal
    ? new Promise((resolve, reject) => {
        const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(makeAbortError()) }
        signal.addEventListener('abort', onAbort, { once: true })
        const step = () => {
          signal.removeEventListener('abort', onAbort)
          task().then(resolve, reject)
        }
        chain.then(step, step)
      })
    : chain.then(task, task)
  chain = run.catch(() => {})
  return run
}

// ---------------------------------------------------------------------------
// 模型下拉框：CDP 可信鼠标事件读取与切换（与页面原生点击一致）
// ---------------------------------------------------------------------------
const TRIGGER_INFO_EXPR = `(() => {
  const b = document.querySelector('.core-model-select-trigger') || document.querySelector('button.icd-model-select-trigger') || document.querySelector('.icd-model-select-trigger')
  if (!b) return null
  const v = b.querySelector('.core-model-select-trigger-value, .icd-model-select-trigger-value') || b
  const t = ((v && v.innerText) || b.innerText || '').trim().replace(/\\s+/g, ' ')
  const r = b.getBoundingClientRect()
  const hasOpenOptions = [...document.querySelectorAll('[role="option"]')].some((o) => o.getBoundingClientRect().height > 0)
  return { text: t, expanded: b.getAttribute('aria-expanded') === 'true' || hasOpenOptions, x: r.x + r.width / 2, y: r.y + r.height / 2 }
})()`

const READ_OPTIONS_EXPR = `[...document.querySelectorAll('[role="option"]')].filter((o) => o.getBoundingClientRect().height > 0).map((o) => {
  const name = (o.querySelector('.core-model-select-model-item-name')?.innerText || (o.innerText || '').split('\\n')[0] || '').trim()
  const badge = (o.querySelector('.core-model-select-badge, [class*="model-item-badge"]')?.innerText || '').trim()
  const rate = (o.querySelector('.core-model-select-consumption-rate, [class*="consumption-rate"]')?.innerText || '').trim()
  const cls = String(o.className || '')
  const disabled = o.getAttribute('aria-disabled') === 'true' || o.getAttribute('disabled') === 'true' || /\\brestricted\\b/.test(cls)
  return { name, badge, rate, selectable: !disabled, selected: o.getAttribute('aria-selected') === 'true' || o.getAttribute('aria-checked') === 'true' }
}).filter((x) => x.name)`

async function clickPoint (cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}

async function readUiState (cdp) {
  return (await cdp.evaluate(TRAE_UI_STATE_EXPR).catch(() => null)) || null
}

const COMPOSER_PICK_EXPR = `(() => {
  const all = [...document.querySelectorAll('[contenteditable="true"]')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
  const pref = all.filter((el) => String(el.className || '').includes('chat-input'))
  const pool = pref.length ? pref : (all.length ? all : [...document.querySelectorAll('[contenteditable="true"]')])
  return pool[pool.length - 1] || null
})()`

async function clearComposer (cdp) {
  const geo = await cdp.evaluate(`(() => {
    const e = ${COMPOSER_PICK_EXPR}
    if (!e) return null
    const r = e.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`).catch(() => null)
  if (geo && geo.x > 0 && geo.y > 0) await clickPoint(cdp, geo.x, geo.y)
  const key = (type, keyName, code, vk, ctrl = false) => cdp.send('Input.dispatchKeyEvent', {
    type, key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
    ...(ctrl ? { modifiers: 2 } : {}),
  }).catch(() => {})
  await key('rawKeyDown', 'Control', 'ControlLeft', 17, true)
  await key('keyDown', 'a', 'KeyA', 65, true)
  await key('keyUp', 'a', 'KeyA', 65, true)
  await key('keyUp', 'Control', 'ControlLeft', 17)
  await key('rawKeyDown', 'Backspace', 'Backspace', 8)
  await key('keyUp', 'Backspace', 'Backspace', 8)
  await sleep(120)
  const readLeft = () => cdp.evaluate(`(() => { const e = ${COMPOSER_PICK_EXPR}; return e ? (e.innerText || '').trim() : '' })()`).catch(() => '')
  if (await readLeft()) {
    // 键盘未清干净时用 DOM Selection 全选 + insertText 替换为空，触发 Lexical beforeinput 同步内部状态
    await cdp.evaluate(`(() => {
      const e = ${COMPOSER_PICK_EXPR}
      if (!e) return false
      e.focus()
      const r = document.createRange()
      r.selectNodeContents(e)
      const s = window.getSelection()
      s.removeAllRanges()
      s.addRange(r)
      return true
    })()`).catch(() => {})
    await cdp.send('Input.insertText', { text: '' }).catch(() => {})
    await sleep(80)
  }
}

function isStopButtonState (st) {
  if (!st || !st.icon) return false
  const icon = String(st.icon).toLowerCase()
  if (!(icon.includes('stop') || icon.includes('task-state-running'))) return false
  return st.btnX > 0 && st.btnY > 0
}

/**
 * 点击停止按钮并清空输入框里未发送的文字，用于请求取消/超时后回收 Trae 状态，
 * 避免上游任务继续烧积分或后续请求落进「等待发送」队列。
 */
export async function abortTraeTaskOnCdp (cdp, { log = () => {} } = {}) {
  const st0 = await readUiState(cdp)
  let clickedStop = false
  if (isStopButtonState(st0)) {
    await clickPoint(cdp, st0.btnX, st0.btnY)
    clickedStop = true
    await sleep(200)
  }
  await clearComposer(cdp)
  const deadline = Date.now() + STOP_WAIT_MS
  let stopClicks = clickedStop ? 1 : 0
  while (Date.now() < deadline) {
    const st = await readUiState(cdp)
    const cls = classifyTraeState(st)
    if (!cls.running) break
    // 若仍是停止图标且可点（最多再补一次），再点一次，避免循环狂点
    if (isStopButtonState(st) && stopClicks < 2) {
      await clickPoint(cdp, st.btnX, st.btnY).catch(() => {})
      stopClicks++
      await sleep(200)
    } else {
      await sleep(300)
    }
  }
  const after = await readUiState(cdp)
  log(`[trae-cdp] 已执行停止/清理（clickedStop=${clickedStop}, remainingRunning=${classifyTraeState(after).running}, composerLen=${after?.composerLen ?? -1}）`)
  return { clickedStop, composerLen: after?.composerLen ?? -1 }
}

async function pressEscape (cdp) {
  for (const type of ['keyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => {})
  }
}

function escapeRegExp (s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function labelMatches (label, target) {
  const l = String(label || '').trim().toLowerCase()
  const t = String(target || '').trim().toLowerCase()
  if (!l || !t) return false
  if (l === t) return true
  const re = new RegExp('(^|[^a-z0-9_.\\-])' + escapeRegExp(t) + '($|[^a-z0-9_.\\-])', 'i')
  return re.test(l)
}

async function readTrigger (cdp) {
  return (await cdp.evaluate(TRIGGER_INFO_EXPR).catch(() => null)) || { text: '', expanded: false, x: 0, y: 0 }
}

async function ensureDropdownOpen (cdp, timeoutMs = 2500) {
  const t0 = await readTrigger(cdp)
  if (!t0.x && !t0.y) return { ok: false, reason: 'model_trigger_not_found' }
  if (t0.expanded) {
    const has = await cdp.evaluate(`!!document.querySelector('[role="option"]')`).catch(() => false)
    if (has) return { ok: true, openedByUs: false }
  }
  await clickPoint(cdp, t0.x, t0.y)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await sleep(120)
    const ok = await cdp.evaluate(`!!document.querySelector('[role="option"]')`).catch(() => false)
    if (ok) return { ok: true, openedByUs: true }
  }
  await pressEscape(cdp)
  return { ok: false, reason: 'model_dropdown_open_timeout' }
}

async function closeDropdown (cdp, openedByUs) {
  if (!openedByUs) return
  const t = await readTrigger(cdp)
  if (t.expanded) {
    await pressEscape(cdp)
    await sleep(250)
  }
}

async function readOptionsMerged (cdp) {
  const first = await cdp.evaluate(READ_OPTIONS_EXPR).catch(() => [])
  const byName = new Map()
  for (const m of (Array.isArray(first) ? first : [])) if (m?.name) byName.set(m.name.toLowerCase(), m)
  // 若列表是虚拟滚动，滚到底部再补一次
  try {
    await cdp.evaluate(`(() => { const lb = document.querySelector('[role="listbox"]'); const vp = document.querySelector('[data-radix-select-viewport]') || document.querySelector('.icube-model-select-portal-content') || lb?.parentElement; if (vp) vp.scrollTop = vp.scrollHeight })()`)
    await sleep(180)
    const more = await cdp.evaluate(READ_OPTIONS_EXPR).catch(() => [])
    for (const m of (Array.isArray(more) ? more : [])) if (m?.name) byName.set(m.name.toLowerCase(), m)
  } catch { /* ignore */ }
  return [...byName.values()]
}

async function listModelsOnCdp (cdp) {
  const open = await ensureDropdownOpen(cdp)
  if (!open.ok) return { ok: false, reason: open.reason || 'model_dropdown_failed', models: [] }
  const models = await readOptionsMerged(cdp)
  await closeDropdown(cdp, open.openedByUs)
  if (!models.length) return { ok: false, reason: 'model_list_empty', models: [] }
  const sel = models.find((m) => m.selected)
  const trig = await readTrigger(cdp)
  const current = sel?.name || trig.text.split(/\s+/)[0] || trig.text
  return { ok: true, current, models: models.map(({ selected, ...m }) => m) }
}

/** 在已连接的 cdp 会话上切换到指定模型（调用方须已持有 withLock，本函数不再加锁）。 */
async function selectTraeModelOnCdp (cdp, model) {
  const raw = String(model || '').trim()
  const target = raw.startsWith('trae-cdp/') ? raw.slice('trae-cdp/'.length) : raw
  if (!target || target === TRAE_SOLO_ALIAS || target === 'auto') {
    const trig = await readTrigger(cdp)
    return { ok: true, current: trig.text, switched: false, followUi: true }
  }
  const open = await ensureDropdownOpen(cdp)
  if (!open.ok) return { ok: false, reason: open.reason || 'model_dropdown_failed', model: target, message: '无法打开 Trae 模型下拉框（请确认窗口停在 SOLO 页面）' }

  const findExpr = `(() => {
    const want = ${JSON.stringify(target.toLowerCase())};
    const opts = [...document.querySelectorAll('[role="option"]')].filter((el) => el.getBoundingClientRect().height > 0);
    const o = opts.find((el) => (((el.querySelector('.core-model-select-model-item-name')?.innerText || (el.innerText || '').split('\\n')[0] || '').trim().toLowerCase())) === want);
    if (!o) return null;
    o.scrollIntoView({ block: 'nearest' });
    const r = o.getBoundingClientRect();
    return {
      x: r.x + r.width / 2, y: r.y + r.height / 2,
      disabled: o.getAttribute('aria-disabled') === 'true' || o.getAttribute('disabled') === 'true' || /\\brestricted\\b/.test(String(o.className || '')),
      selected: o.getAttribute('aria-selected') === 'true' || o.getAttribute('aria-checked') === 'true',
    };
  })()`

  // scrollIntoView 后重新取一次坐标，避免滚动前坐标过期
  const findPosExpr = `(() => {
    const want = ${JSON.stringify(target.toLowerCase())};
    const opts = [...document.querySelectorAll('[role="option"]')].filter((el) => el.getBoundingClientRect().height > 0);
    const o = opts.find((el) => (((el.querySelector('.core-model-select-model-item-name')?.innerText || (el.innerText || '').split('\\n')[0] || '').trim().toLowerCase())) === want);
    if (!o) return null;
    const r = o.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, inViewport: r.bottom > 0 && r.top < (window.innerHeight || 800) };
  })()`

  const first = await cdp.evaluate(findExpr).catch(() => null)
  if (!first) {
    const opts = await readOptionsMerged(cdp)
    await closeDropdown(cdp, open.openedByUs)
    return { ok: false, reason: 'model_not_in_list', model: target, message: `Trae 模型列表里没有「${target}」`, available: opts.map((o) => o.name) }
  }
  if (first.disabled) {
    await closeDropdown(cdp, open.openedByUs)
    return { ok: false, reason: 'model_not_selectable', model: target, message: `模型「${target}」在当前 Trae 账号下不可选（需会员或未开放）` }
  }
  if (first.selected) {
    await closeDropdown(cdp, open.openedByUs)
    const trig = await readTrigger(cdp)
    return { ok: true, current: trig.text || target, switched: false }
  }
  await sleep(120)
  const pt = await cdp.evaluate(findPosExpr).catch(() => first)
  const clickPt = (pt && typeof pt.x === 'number' && pt.y !== undefined && pt.x > 0) ? pt : first
  await clickPoint(cdp, clickPt.x, clickPt.y)

  const deadline = Date.now() + 4500
  while (Date.now() < deadline) {
    await sleep(120)
    const trig = await readTrigger(cdp)
    if (labelMatches(trig.text, target)) {
      if (trig.expanded) { await pressEscape(cdp); await sleep(200); continue }
      return { ok: true, current: trig.text, switched: true }
    }
  }
  await pressEscape(cdp)
  const trig = await readTrigger(cdp)
  if (labelMatches(trig.text, target)) return { ok: true, current: trig.text, switched: true }
  return { ok: false, reason: 'switch_unconfirmed', model: target, current: trig.text, message: `切换模型「${target}」后界面未确认（当前显示：${trig.text || '未知'}）` }
}

/** 从 SOLO 页面读取模型目录（会短暂展开再收起下拉框）。 */
export async function listTraeModels ({ port = TRAE_CDP_DEFAULT_PORT, modelHome = defaultModelHome(), save = true } = {}) {
  const p = Number(port || TRAE_CDP_DEFAULT_PORT)
  const target = pickSoloTarget(await cdpList(p, 1000))
  if (!target) {
    const cached = readCachedTraeModels(modelHome)
    return { ok: false, running: false, reason: 'no_solo_target', current: cached.current, models: cached.models, cached: true }
  }
  return withLock(async () => {
    const cdp = connectCdp(cdpTargetWsUrl(target, p))
    try {
      await cdp.ready
      await cdp.send('Runtime.enable')
      const r = await listModelsOnCdp(cdp)
      if (r.ok && save) await writeCachedTraeModels(modelHome, r)
      return { ok: r.ok, running: true, reason: r.reason, current: r.current || '', models: r.models || [] }
    } catch (e) {
      return { ok: false, running: true, reason: safeErr(e), models: readCachedTraeModels(modelHome).models }
    } finally {
      cdp.close()
    }
  })
}

/** 立即把 Trae SOLO 界面切到指定模型（用于面板手动切换测试；模型转发也会自动调用）。 */
export async function selectTraeModel ({ model, port = TRAE_CDP_DEFAULT_PORT, launch = false } = {}) {
  const p = Number(port || TRAE_CDP_DEFAULT_PORT)
  if (launch) {
    const st = await ensureTraeRunning({ port: p })
    if (!st.ok) return { ok: false, reason: st.reason || 'trae_not_running', message: 'Trae 未在调试端口运行' }
  }
  const target = pickSoloTarget(await cdpList(p, 1200))
  if (!target) return { ok: false, reason: 'no_solo_target', message: '未找到 SOLO 页面，请先开启 CDP 并切到 SOLO 页' }
  return withLock(async () => {
    const cdp = connectCdp(cdpTargetWsUrl(target, p))
    try {
      await cdp.ready
      await cdp.send('Runtime.enable')
      return await selectTraeModelOnCdp(cdp, model)
    } catch (e) {
      return { ok: false, reason: safeErr(e), message: '切换模型异常：' + safeErr(e) }
    } finally {
      cdp.close()
    }
  })
}

/**
 * 在 SOLO 页点击「新建任务」，开启一个全新对话（DSH 新会话首条消息时调用）。
 * 尽量等新会话真正就绪（输入框为空且历史气泡清空为 0 条），避免新会话尚未建好时就把文字塞进旧输入框。
 */
// SOLO 原生窗口被最小化时 document.visibilityState === 'hidden'，Chromium 停止合成帧，
// React Virtuoso 的 IntersectionObserver 不会回调，新任务/新会话列表渲染 0 个气泡（后端已收到并扣积分）。
// 这里在后台把最小化的 Trae 窗口用 SW_RESTORE + SWP_NOACTIVATE 还原（不抢前台焦点），让 Virtuoso 正常渲染。
let lastUnminimizeAttemptAt = 0
let lastPowershellIssue = ''
function logOncePowershellIssue (msg) {
  const short = String(msg || '').slice(0, 200)
  if (short && short !== lastPowershellIssue) { lastPowershellIssue = short }
}
function restoreMinimizedTraeWindows () {
  if (process.platform !== 'win32') return Promise.resolve(false)
  const ps = [
    'Add-Type -MemberDefinition \'[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int c); [DllImport("user32.dll")] public static extern bool SetWindowPos(System.IntPtr h, System.IntPtr a, int x, int y, int cx, int cy, uint f);\' -Name DmpWin -Namespace Dmp',
    "Get-Process -Name '*Trae*' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $h = $_.MainWindowHandle; if ([Dmp.DmpWin]::IsIconic($h)) { [Dmp.DmpWin]::ShowWindow($h, 9) | Out-Null; [Dmp.DmpWin]::SetWindowPos($h, [IntPtr](-2), 60, 60, 1130, 760, 0x0010) | Out-Null } }",
  ].join('\n')
  // 用 -EncodedCommand（UTF-16LE base64）传参，避免 PowerShell 命令行对双引号的二次解析破坏 C# 代码
  const encoded = Buffer.from(ps, 'utf16le').toString('base64')
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { timeout: 6000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) logOncePowershellIssue(stderr || err.message)
      resolve(!err)
    })
  })
}

async function ensureSoloWindowVisible (cdp, log) {
  const vis = await cdp.evaluate('document.visibilityState').catch(() => 'visible')
  if (vis === 'visible' || vis == null) return true
  if (Date.now() - lastUnminimizeAttemptAt < 12000) return false
  lastUnminimizeAttemptAt = Date.now()
  await restoreMinimizedTraeWindows()
  await sleep(800)
  const after = await cdp.evaluate('document.visibilityState').catch(() => null)
  if (after === 'visible') log?.('[trae-cdp] SOLO 窗口原处于最小化导致列表不渲染，已在后台还原（不抢焦点）')
  else log?.(`[trae-cdp] 尝试还原最小化 SOLO 窗口后 visibilityState=${after}${lastPowershellIssue ? ' err=' + lastPowershellIssue : ''}`)
  return after === 'visible'
}

const NEW_TASK_BUTTON_GEO_EXPR = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const wbBtns = [...document.querySelectorAll('[data-testid="ai-chat-create-new-session"]')].filter(vis)
  // solo-lite 侧栏「新建任务」与「我的部署/插件市场/自动化」共用 task-list-new-task-item，必须精确文案过滤
  const entryBtns = [...document.querySelectorAll('.task-panel-entry-buttons .task-list-new-task-item:not(.task-list-skills-item)')].filter(vis)
  const textBtn = [...document.querySelectorAll('.task-list-new-task-item:not(.task-list-skills-item)')].find((el) => vis(el) && (el.innerText || '').trim() === '新建任务')
  const headingPlus = [...document.querySelectorAll('.task-list-heading-new-task-btn')].filter(vis)
  const el = wbBtns[0] || textBtn || entryBtns[0] || headingPlus[0]
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
})()`

// 是否处于「刚新建但尚未发消息」的干净 SOLO 视图：
// 实测 solo-lite 点击「新建任务」后 document.title 立即变为 'TRAE CN - Agent'，侧栏「新建任务」带 active 类，且无用户气泡。
async function isFreshSoloView (cdp) {
  const st = await readUiState(cdp)
  if (!st || !st.hasComposer || st.composerLen !== 0 || st.userCount !== 0) return false
  return await cdp.evaluate(`(() => {
    const t = String(document.title || '').trim()
    const navActive = !!document.querySelector('.task-list-new-task-item.task-navigation-item.active')
    return t === 'TRAE CN - Agent' || navActive
  })()`).catch(() => false)
}

async function newChatOnCdp (cdp, signal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const geo = await cdp.evaluate(NEW_TASK_BUTTON_GEO_EXPR).catch(() => null)
    if (!geo) return { ok: false, reason: 'new_chat_button_not_found' }
    if (attempt === 0) {
      // 第一次用 DOM click（避免鼠标位置受遮挡影响）
      await cdp.evaluate(`(() => {
        const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
        const wbBtns = [...document.querySelectorAll('[data-testid="ai-chat-create-new-session"]')].filter(vis)
        const entryBtns = [...document.querySelectorAll('.task-panel-entry-buttons .task-list-new-task-item:not(.task-list-skills-item)')].filter(vis)
        const textBtn = [...document.querySelectorAll('.task-list-new-task-item:not(.task-list-skills-item)')].find((el) => vis(el) && (el.innerText || '').trim() === '新建任务')
        const headingPlus = [...document.querySelectorAll('.task-list-heading-new-task-btn')].filter(vis)
        const el = wbBtns[0] || textBtn || entryBtns[0] || headingPlus[0]
        if (el) el.click()
      })()`).catch(() => {})
    } else {
      // 第二次回退可信鼠标点击，避免合成事件未触发路由跳转
      await clickPoint(cdp, geo.x, geo.y)
    }
    const deadline = Date.now() + (attempt === 0 ? 5000 : 8000)
    while (Date.now() < deadline) {
      if (!(await sleepAbort(250, signal))) return { ok: false, reason: 'aborted' }
      if (await isFreshSoloView(cdp)) return { ok: true }
    }
  }
  return { ok: false, reason: 'new_chat_failed' }
}

// 在侧栏按标题找回本 DSH 会话此前对应的 Trae 对话并切换过去（用于跨会话交错时回到原对话）
async function switchToTraeTaskOnCdp (cdp, titleHint, signal) {
  const clean = String(titleHint || '').trim()
  if (!clean) return { ok: false }
  const geo = await cdp.evaluate(`(() => {
    const want = ${JSON.stringify(clean)}.replace(/\\s+/g, ' ')
    const rows = [...document.querySelectorAll('.task-list-sortable-row')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim()
    const el = rows.find((r) => norm(r.innerText) === want) || rows.find((r) => { const t = norm(r.innerText); return want.length >= 4 && (t.startsWith(want.slice(0, 12)) || want.startsWith(t.slice(0, 12))) })
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`).catch(() => null)
  if (!geo) return { ok: false, reason: 'task_not_in_sidebar' }
  await clickPoint(cdp, geo.x, geo.y)
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    if (!(await sleepAbort(250, signal))) return { ok: false, reason: 'aborted' }
    const st = await readUiState(cdp)
    const title = await cdp.evaluate('document.title').catch(() => '')
    if (st?.hasComposer && String(title || '').trim() !== '' && String(title || '').trim() !== 'TRAE CN - Agent' && (st.userCount || 0) > 0) {
      return { ok: true }
    }
  }
  return { ok: false, reason: 'switch_task_timeout' }
}

// DSH 会话身份 → Trae 对话绑定（进程内记忆，配合互斥锁串行使用）：
// activeConvKey 表示当前 Trae 界面停留的是哪个 DSH 会话；convBindings 记录各 DSH 会话对应的 Trae 侧栏标题。
const convBindings = new Map()
let activeConvKey = ''
const CONV_BINDINGS_MAX = 50

function rememberConvTitle (convKey, title) {
  const key = String(convKey || '')
  if (!key) return
  const t = String(title || '').trim()
  if (!t || t === 'TRAE CN - Agent') return
  if (convBindings.has(key)) convBindings.delete(key)
  convBindings.set(key, { title: t, updatedAt: Date.now() })
  while (convBindings.size > CONV_BINDINGS_MAX) {
    const oldest = convBindings.keys().next().value
    convBindings.delete(oldest)
  }
}

export function _resetTraeConvStateForTest () {
  convBindings.clear()
  activeConvKey = ''
}

/**
 * 通过 CDP 在 SOLO 页发送 prompt，返回助手回复文本。
 * 关键约束：
 *   1. 发送前若 Trae 正忙（生成中/思考中/排队「等待发送」），非新建会话只短等 busyWaitMs，仍忙则直接返回 trae_busy，
 *      绝不把文字键入输入框再回车（那会让消息进入 Trae 的「等待发送」队列，在当前请求取消后继续执行）。
 *   2. 回车后必须观察到「新气泡出现 / 进入运行态」才算发送成功，而不是只看输入框变空（Trae 静默丢消息时输入框也会变空）。
 *   3. signal 取消或整体超时时，主动点击停止按钮并清空未发送输入框，避免后台继续跑。
 * @returns {Promise<{ok:boolean, text?:string, reason?:string, target?:string}>}
 */
export async function sendTraePrompt ({
  prompt,
  promptForNew = '',
  convKey = '',
  model = '',
  port = TRAE_CDP_DEFAULT_PORT,
  timeoutMs = TRAE_CDP_TIMEOUT_MS,
  log = () => {},
  launch = true,
  newChat = false,
  signal,
  touch,
  busyWaitMs = TRAE_BUSY_WAIT_MS,
} = {}) {
  const text = String(prompt || promptForNew || '').trim()
  if (!text) return { ok: false, reason: 'empty_prompt' }
  if (signal?.aborted) return { ok: false, reason: 'aborted' }
  const beat = () => { try { touch?.() } catch { /* 心跳回调异常忽略 */ } }
  if (launch) {
    const st = await ensureTraeRunning({ port, log })
    if (!st.ok) return { ok: false, reason: st.reason || 'trae_not_running', hint: st.hint || '' }
  }
  if (signal?.aborted) return { ok: false, reason: 'aborted' }
  const target = pickSoloTarget(await cdpList(port))
  if (!target) return { ok: false, reason: 'no_solo_target' }

  return withLock(async () => {
    const cdp = connectCdp(cdpTargetWsUrl(target, port))
    try {
      await cdp.ready
      await cdp.send('Runtime.enable')
      await ensureSoloWindowVisible(cdp, log)
      const isAborted = () => !!signal?.aborted
      if (isAborted()) return { ok: false, reason: 'aborted' }

      // 记录切走前当前 Trae 对话的标题，方便以后切回原 DSH 会话
      if (activeConvKey && activeConvKey !== convKey) {
        rememberConvTitle(activeConvKey, await cdp.evaluate('document.title').catch(() => ''))
      }
      const isNewConvOnUi = !convKey || convKey !== activeConvKey

      // 1) 忙闲检查：避免用户 DSH 正忙的消息落进 Trae 的「等待发送」队列
      let pre = classifyTraeState(await readUiState(cdp))
      if ((newChat || (convKey && isNewConvOnUi)) && pre.busy) {
        log(`[trae-cdp] 新建会话前检测到 Trae 正忙（${pre.reason}），先停止当前任务`)
        await abortTraeTaskOnCdp(cdp, { log })
      } else if (!newChat && pre.busy && busyWaitMs > 0) {
        const waitDeadline = Date.now() + busyWaitMs
        log(`[trae-cdp] 发送前检测到 Trae 正忙（${pre.reason}），最多等待 ${Math.round(busyWaitMs / 1000)}s 其自然结束`)
        while (Date.now() < waitDeadline) {
          beat()
          if (!(await sleepAbort(400, signal))) return { ok: false, reason: 'aborted' }
          pre = classifyTraeState(await readUiState(cdp))
          if (!pre.busy) break
        }
      }
      if (isAborted()) return { ok: false, reason: 'aborted' }
      if (pre.busy) {
        return { ok: false, reason: 'trae_busy', busyReason: pre.reason, target: target.url }
      }

      // DSH 会话与 Trae 对话绑定：同一 convKey 沿用同一对话；切换/新会话时优先找回已有对话，否则新建并严格校验干净视图。
      let useNewChat = newChat || isNewConvOnUi
      if (convKey && useNewChat && convBindings.has(convKey)) {
        const boundTitle = convBindings.get(convKey)?.title || ''
        if (boundTitle) {
          const sw = await switchToTraeTaskOnCdp(cdp, boundTitle, signal)
          if (sw.reason === 'aborted' || isAborted()) return { ok: false, reason: 'aborted' }
          if (sw.ok) {
            useNewChat = false
            log(`[trae-cdp] 已切回该 DSH 会话此前对应的 Trae 对话：${boundTitle}`)
          }
        }
      }
      if (useNewChat) {
        const nc = await newChatOnCdp(cdp, signal)
        if (nc.reason === 'aborted' || isAborted()) return { ok: false, reason: 'aborted' }
        if (!nc.ok) {
          log(`[trae-cdp] 新建对话失败（${nc.reason}），为避免污染已有对话本次不发送`)
          return { ok: false, reason: nc.reason || 'new_chat_failed', target: target.url }
        }
        log('[trae-cdp] 已在 Trae 新建干净对话视图')
      }
      const sendText = String((useNewChat && promptForNew) ? promptForNew : prompt).trim()
      if (!sendText) return { ok: false, reason: 'empty_prompt' }
      // 指定了具体模型时先切界面模型（在互斥锁内，与后续提问原子串行）
      if (model && String(model).trim() && String(model).trim() !== TRAE_SOLO_ALIAS) {
        const sw = await selectTraeModelOnCdp(cdp, model)
        if (!sw.ok) return { ok: false, reason: sw.reason || 'model_switch_failed', modelError: sw.message || '', detail: sw }
      }
      if (isAborted()) return { ok: false, reason: 'aborted' }

      // 切模型/新建会话后再确认一次未进入忙态，且清空输入框残留文字
      const stBeforeType = await readUiState(cdp)
      if (classifyTraeState(stBeforeType).busy) {
        return { ok: false, reason: 'trae_busy', busyReason: classifyTraeState(stBeforeType).reason, target: target.url }
      }
      const baseUserCount = stBeforeType?.userCount || 0
      if ((stBeforeType?.composerLen || 0) > 0) await clearComposer(cdp)

      // 会话气泡可能是「固定长度虚拟列表」，数量不增长；改为给现存气泡打标记，之后只认新气泡
      await cdp.evaluate(`[...document.querySelectorAll('.turn__agent-message')].forEach((n) => n.setAttribute('data-cdp-seen', '1'))`)
      const geo = await cdp.evaluate(`(() => {
        const e = ${COMPOSER_PICK_EXPR}
        if (!e) return null
        const r = e.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })()`)
      if (!geo) return { ok: false, reason: 'composer_not_found', target: target.url }

      await clickPoint(cdp, geo.x, geo.y)
      await cdp.send('Input.insertText', { text: sendText })
      if (!(await sleepAbort(350, signal))) {
        await clearComposer(cdp)
        return { ok: false, reason: 'aborted' }
      }
      const typed = await readUiState(cdp)
      if (!typed || typed.composerLen === 0) {
        return { ok: false, reason: 'input_insert_failed', target: target.url }
      }
      // solo-lite Lexical 编辑器监听 keydown(rawKeyDown) 的 Enter（额外 char('\r') 会干扰提交）；
      // IDE workbench 输入框需 keyDown 携带 text='\r' 才提交。
      if (/solo-lite\.html/.test(target.url || '')) {
        for (const type of ['rawKeyDown', 'keyUp']) {
          await cdp.send('Input.dispatchKeyEvent', {
            type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
          })
        }
      } else {
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
      }

      // 只读取「最新一条助手气泡」的正文，避开侧栏/输入框等 UI 噪音
      const readAnswer = `(() => {
        const nodes = [...document.querySelectorAll('.turn__agent-message')].filter((n) => !n.hasAttribute('data-cdp-seen'))
        if (!nodes.length) return { found: false, body: '', thinking: false }
        const last = nodes[nodes.length - 1]
        const md = last.querySelector('.markdown-renderer')
        const body = md ? (md.innerText || '').trim() : ''
        const whole = (last.innerText || '')
        const thinking = whole.includes('思考中') || whole.includes('正在思考')
        return { found: true, body, thinking }
      })()`

      // 2) 发送确认：必须出现「运行态」或「新用户/助手气泡」，不能只看输入框变空（静默丢弃时也会变空）
      const confirmDeadline = Date.now() + SEND_CONFIRM_TIMEOUT_MS
      let confirmed = false
      let pendingSince = 0
      let lastVisCheckAt = 0
      while (Date.now() < confirmDeadline) {
        beat()
        if (Date.now() - lastVisCheckAt > 6000) {
          lastVisCheckAt = Date.now()
          await ensureSoloWindowVisible(cdp, log)
        }
        if (!(await sleepAbort(250, signal))) {
          await abortTraeTaskOnCdp(cdp, { log })
          return { ok: false, reason: 'aborted' }
        }
        const st = await readUiState(cdp)
        const ans = (await cdp.evaluate(readAnswer).catch(() => null)) || { found: false, body: '' }
        const cls = classifyTraeState(st)
        if (cls.pending) {
          if (!pendingSince) pendingSince = Date.now()
          if (Date.now() - pendingSince > 2000) {
            await abortTraeTaskOnCdp(cdp, { log })
            return { ok: false, reason: 'queued_unexpectedly', busyReason: 'queued_pending', target: target.url }
          }
        } else pendingSince = 0
        if (cls.running || ans.found || (st?.userCount || 0) > baseUserCount) {
          confirmed = true
          break
        }
      }
      if (!confirmed) {
        log(`[trae-cdp] 发送后 ${SEND_CONFIRM_TIMEOUT_MS}ms 未出现运行态或新气泡，判定消息未被接收`)
        await abortTraeTaskOnCdp(cdp, { log })
        return { ok: false, reason: 'send_not_confirmed', target: target.url }
      }

      const deadline = Date.now() + timeoutMs
      let last = ''
      let stable = 0
      let emptyIdleRounds = 0
      let lastAnsVisCheckAt = Date.now()
      while (Date.now() < deadline) {
        if (Date.now() - lastAnsVisCheckAt > 6000) {
          lastAnsVisCheckAt = Date.now()
          await ensureSoloWindowVisible(cdp, log)
        }
        if (!(await sleepAbort(POLL_INTERVAL_MS, signal))) {
          await abortTraeTaskOnCdp(cdp, { log })
          return { ok: false, reason: 'aborted' }
        }
        beat()
        if (isAborted()) {
          await abortTraeTaskOnCdp(cdp, { log })
          return { ok: false, reason: 'aborted' }
        }
        const st = await readUiState(cdp)
        const ans = (await cdp.evaluate(readAnswer).catch(() => null)) || { found: false, body: '', thinking: false }
        const cls = classifyTraeState(st)
        const body = String(ans.body || '')
        const busyNow = cls.running || ans.thinking === true
        if (!body) {
          stable = 0
          if (!busyNow) {
            emptyIdleRounds++
            // 已进入过发送态，却连续约 11s 既无正文也非运行态 → Trae 静默吞掉了任务
            if (emptyIdleRounds >= 16) {
              log('[trae-cdp] 发送后长时间无正文且已恢复空闲，按未被执行处理')
              await abortTraeTaskOnCdp(cdp, { log })
              return { ok: false, reason: 'send_not_confirmed', target: target.url }
            }
          } else {
            emptyIdleRounds = 0
          }
          continue
        }
        emptyIdleRounds = 0
        if (body === last && !busyNow) {
          stable++
          if (stable >= STABLE_ROUNDS) {
            if (convKey) {
              activeConvKey = convKey
              rememberConvTitle(convKey, await cdp.evaluate('document.title').catch(() => ''))
            }
            return { ok: true, text: body, target: target.url }
          }
        } else {
          stable = 0
          last = body
        }
      }
      // 超时同样执行停止与清理，防止后台继续生成并把后续请求挤进排队队列
      await abortTraeTaskOnCdp(cdp, { log }).catch(() => {})
      if (last) {
        if (convKey) {
          activeConvKey = convKey
          rememberConvTitle(convKey, await cdp.evaluate('document.title').catch(() => ''))
        }
        return { ok: true, text: last, target: target.url, truncated: true }
      }
      return { ok: false, reason: 'timeout_no_reply', target: target.url }
    } finally {
      cdp.close()
    }
  })
}

// ---------------------------------------------------------------------------
// OpenAI 兼容适配器
// ---------------------------------------------------------------------------
function stripAcpTags (text) {
  return String(text || '').replace(/<acp\b[^>]*>[\s\S]*?<\/acp>/g, '').replace(/<\/acp>/g, '').trim()
}

function messageText (m) {
  let content = m?.content
  if (Array.isArray(content)) content = content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('')
  return stripAcpTags(String(content || ''))
}

// 计算本轮应发给 Trae 的文本与是否新建会话：
// - 首轮（无 assistant 历史）：带【系统】指令 + 用户消息，并在 Trae 新建会话；
// - 后续轮次：Trae 会话本身已有上下文，只发「最后一条 assistant 之后」的增量消息，避免每轮重复整段系统提示与历史。
export function buildTraeTurnPrompt (messages) {
  const list = Array.isArray(messages) ? messages : []
  let lastAssistant = -1
  for (let i = list.length - 1; i >= 0; i--) {
    if (String(list[i]?.role || '') === 'assistant') { lastAssistant = i; break }
  }
  const isFirstTurn = lastAssistant < 0
  const slice = isFirstTurn ? list : list.slice(lastAssistant + 1)
  const parts = []
  for (const m of slice) {
    const role = String(m?.role || 'user')
    const c = messageText(m)
    if (!c) continue
    if (role === 'system') {
      if (isFirstTurn) parts.push(`【系统】\n${c}`)
    } else if (role === 'assistant') {
      if (isFirstTurn) parts.push(`【助手】\n${c}`)
    } else {
      parts.push(c)
    }
  }
  let prompt = parts.join('\n\n').trim()
  if (!prompt && !isFirstTurn) {
    const lastUser = [...list].reverse().find((m) => String(m?.role || '') === 'user')
    prompt = messageText(lastUser)
  }
  return { prompt, isFirstTurn }
}

function messagesToPrompt (messages) {
  return buildTraeTurnPrompt(messages).prompt
}

// 稳定的 DSH 会话标识：优先用请求显式会话字段，再叠加「首条非空用户消息」指纹。
// 即便某轮历史里已经带 assistant 消息（如续跑、预置回复、工具调用记录），同一 DSH 会话仍得到同一 convKey，
// 不会误判为“老会话”而塞进 Trae 当前打开的对话。
export function deriveTraeConvKey (messages, payload = {}) {
  const list = Array.isArray(messages) ? messages : []
  const firstUser = list.find((m) => String(m?.role || '') === 'user' && messageText(m))
  const firstText = messageText(firstUser || list[0]).slice(0, 600)
  const explicit = String(
    payload?.session_id || payload?.sessionId || payload?.conversation_id || payload?.prompt_cache_key ||
    payload?.metadata?.session_id || payload?.user || ''
  ).trim()
  const h = createHash('sha1').update(`${explicit}|${firstText}`).digest('hex').slice(0, 20)
  return `conv_${h}`
}

// 新建 Trae 对话时要发的完整上下文：系统规则 + 用户消息（最近几条用户消息兜底，确保新对话拿到完整指令与问题）。
export function buildTraeNewChatPrompt (messages) {
  const list = Array.isArray(messages) ? messages : []
  const parts = []
  for (const m of list) {
    if (String(m?.role || '') === 'system') {
      const c = messageText(m)
      if (c) parts.push(`【系统】\n${c}`)
    }
  }
  const users = list.filter((m) => String(m?.role || '') === 'user').map((m) => messageText(m)).filter(Boolean)
  const lastUsers = users.slice(-6)
  parts.push(...lastUsers)
  return parts.join('\n\n').trim() || messagesToPrompt(list)
}

// 识别 DSH 的「生成会话标题」旁路请求，直接本地生成标题返回，绝不占用/新建 Trae 对话（否则会抢走或污染主对话）。
export function detectTitleGeneration (messages) {
  const list = Array.isArray(messages) ? messages : []
  const sysText = list.filter((m) => String(m?.role || '') === 'system').map((m) => messageText(m)).join('\n')
  const sysPat = /generate.{0,40}\btitle\b|\btitle\b.{0,24}(session|conversation|chat)|生成.{0,8}标题|对话.{0,4}标题|会话.{0,4}标题/i
  if (sysText && sysPat.test(sysText)) return true
  const lastUser = [...list].reverse().find((m) => String(m?.role || '') === 'user')
  const u = messageText(lastUser || {})
  return u.length > 0 && u.length < 200 && /^(请)?(为|给)?(上述|当前|这段|以下)?(对话|会话|聊天内容).{0,12}(生成|起|拟).{0,6}(标题|名字)|^generate a (short )?title (for|of)/i.test(u)
}

function deriveLocalTitle (messages) {
  const list = Array.isArray(messages) ? messages : []
  const users = list.filter((m) => String(m?.role || '') === 'user').map((m) => messageText(m)).filter(Boolean)
  let raw = users.find((u) => !/标题|title/i.test(u.slice(0, 30))) || users[users.length - 1] || '新对话'
  raw = raw.replace(/<[^>]+>/g, ' ').replace(/生成.{0,8}标题[\s\S]*$/g, '').replace(/请.*标题/g, '').replace(/\s+/g, ' ').trim()
  if (!raw) raw = '新对话'
  return raw.slice(0, 24)
}

function writeChatTextResponse (res, write, modelName, stream, text) {
  const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  const content = String(text || '')
  if (stream === true) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: modelName, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    res.write(chunk({ role: 'assistant', content: '' }))
    const lines = content.split('\n')
    for (let i = 0; i < lines.length; i++) {
      res.write(chunk({ content: lines[i] + (i < lines.length - 1 ? '\n' : '') }))
    }
    res.write(chunk({}, 'stop'))
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }
  return write(res, 200, {
    id,
    object: 'chat.completion',
    created,
    model: modelName,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  })
}

export const serve = serveTraeCdpChat

export async function serveTraeCdpChat ({ payload, entry, res, writeJson, signal, touch, log } = {}) {
  const write = typeof writeJson === 'function'
    ? writeJson
    : (r, s, o) => { try { r.writeHead(s, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(o)) } catch {} }
  const safeWrite = (status, body) => {
    if (res?.writableEnded) return
    write(res, status, body)
  }
  const logFn = typeof log === 'function' ? log : (m) => { try { process.stderr.write(String(m) + '\n') } catch { /* ignore */ } }
  const cred = entry?.adapter?.credentials || {}
  const port = Number(cred.port || entry?.adapter?.port || TRAE_CDP_DEFAULT_PORT)
  const modelName = String(payload?.model || entry?.name || 'trae-cdp')
  if (detectTitleGeneration(payload?.messages)) {
    if (signal?.aborted || res?.writableEnded) return
    return writeChatTextResponse(res, write, modelName, payload?.stream, deriveLocalTitle(payload?.messages))
  }

  const { prompt } = buildTraeTurnPrompt(payload?.messages)
  const promptForNew = buildTraeNewChatPrompt(payload?.messages)
  const convKey = deriveTraeConvKey(payload?.messages, payload)
  if (!prompt) return write(res, 400, { error: { message: '空消息', type: 'invalid_request_error' } })
  if (signal?.aborted) return write(res, 499, { error: { message: 'aborted', type: 'aborted' } })

  let wantModel = String(payload?.model || '').trim()
  if (wantModel.startsWith('trae-cdp/')) wantModel = wantModel.slice('trae-cdp/'.length)
  // 裸通道名（trae-cdp / entry.name）或跟随别名 trae-solo → 不切模型，沿用 Trae 界面当前模型
  const channelAlias = String(entry?.name || 'trae-cdp')
  if (wantModel === channelAlias || wantModel === 'trae-cdp' || wantModel === TRAE_SOLO_ALIAS) wantModel = ''
  // 按 convKey 绑定 DSH 会话 ↔ Trae 对话：新 DSH 会话必开新 Trae 对话（即使历史里已带 assistant 消息）；
  // 同一 DSH 会话的后续轮次只发增量用户消息，沿用同一 Trae 对话。
  let result
  try {
    result = await sendTraePrompt({ prompt, promptForNew, convKey, model: wantModel, port, log: logFn, newChat: false, signal, touch })
  } catch (e) {
    if (e?.name === 'AbortError' || signal?.aborted) {
      return safeWrite(499, { error: { message: '请求已取消（已在 Trae 中停止生成）', type: 'aborted' } })
    }
    return safeWrite(502, { error: { message: `Trae CDP 桥失败：${safeErr(e)}`, type: 'upstream_error' } })
  }
  if (!result.ok && (result.reason === 'aborted' || signal?.aborted)) {
    return safeWrite(499, { error: { message: '请求已取消（已在 Trae 中停止生成）', type: 'aborted' } })
  }
  if (!result.ok) {
    const modelFailReasons = ['model_not_in_list', 'model_not_selectable', 'model_trigger_not_found', 'model_dropdown_open_timeout', 'model_dropdown_failed', 'switch_unconfirmed']
    if (modelFailReasons.includes(result.reason)) {
      return safeWrite(400, { error: { message: `切换 Trae 模型失败：${result.modelError || result.reason}（模型 ${wantModel || TRAE_SOLO_ALIAS}）`, type: 'invalid_request_error', code: result.reason } })
    }
    if (result.reason === 'trae_busy' || result.reason === 'queued_unexpectedly') {
      return safeWrite(503, { error: { message: 'Trae 当前正忙（仍有任务在运行或存在「等待发送」的消息）。为避免新消息被排入等待队列，本次未提交；请稍后重试，或先在 Trae 中停止当前任务。', type: 'bridge_busy', code: result.reason } })
    }
    if (result.reason === 'send_not_confirmed') {
      return safeWrite(503, { error: { message: '消息已输入 Trae 但未被界面接收执行（未出现新对话气泡/回复），已停止等待并清理输入框；请检查 Trae 会话状态后重试。', type: 'upstream_error', code: result.reason } })
    }
    if (result.reason === 'new_chat_failed' || result.reason === 'new_chat_button_not_found') {
      return safeWrite(503, { error: { message: `未能为本次新对话在 Trae 中创建新会话（${result.reason}）。为避免污染旧对话，本次未发送，请重试或在 Trae 侧栏手动点击「新建任务」后再试。`, type: 'bridge_new_chat_failed', code: result.reason } })
    }
    const bridgeReasonText = {
      trae_running_without_cdp: 'Trae 已在运行但未开启调试端口（自动重启被 TRAE_CDP_AUTORESTART=0 禁用）',
      cdp_not_ready: 'Trae 启动后调试端口未就绪',
    }
    const hint = result.hint ? `（${result.hint}）` : ''
    return safeWrite(503, { error: { message: `Trae CDP 桥不可用：${bridgeReasonText[result.reason] || result.reason}${hint}`, type: 'bridge_unavailable' } })
  }
  if (signal?.aborted || res?.writableEnded) return

  return writeChatTextResponse(res, write, modelName, payload?.stream, result.text)
}

// ---------------------------------------------------------------------------
// 一键拉起 / 状态查询（供供应商中心按钮使用）
// ---------------------------------------------------------------------------

/** 当前 CDP 桥状态：端口是否可连、SOLO 页是否在、缓存的模型列表。 */
export async function traeCdpStatus ({ port, modelHome } = {}) {
  const p = Number(port || process.env.TRAE_CDP_PORT || TRAE_CDP_DEFAULT_PORT)
  const isolated = isIsolatedModelHome(modelHome || defaultModelHome())
  let target = null
  // 沙箱/临时 modelHome 不探测宿主机调试端口
  if (!isolated || process.env.TRAE_CDP_FORCE === '1') {
    try { target = pickSoloTarget(await cdpList(p, 700)) } catch { target = null }
  }
  const cached = readCachedTraeModels(modelHome || defaultModelHome())
  return {
    port: p,
    running: !!target,
    sandboxed: isolated,
    url: target ? target.url : '',
    exe: defaultTraeExe() || '',
    models: cached.models,
    current: cached.current,
    modelsUpdatedAt: cached.updatedAt,
  }
}

/**
 * 一键拉起 Trae 并开启 CDP 调试端口；已在线则直接复用。
 * @returns {Promise<{ok:boolean, already?:boolean, launched?:boolean, port:number, url?:string, reason?:string}>}
 */
export async function openTraeCdp ({ port, timeoutMs = 90000 } = {}) {
  const p = Number(port || process.env.TRAE_CDP_PORT || TRAE_CDP_DEFAULT_PORT)
  const before = pickSoloTarget(await cdpList(p, 700))
  if (before) return { ok: true, already: true, port: p, url: before.url }
  if (!defaultTraeExe()) return { ok: false, port: p, reason: 'trae_exe_not_found' }
  const st = await ensureTraeRunning({ port: p })
  if (st.ok) return { ok: true, already: false, launched: !!st.launched, port: p, url: st.target ? st.target.url : '' }
  // ensureTraeRunning 内部最长等 60s，超时后再给一点缓冲
  const deadline = Date.now() + Math.max(0, timeoutMs - 60000)
  while (Date.now() < deadline) {
    await sleep(1500)
    const t = pickSoloTarget(await cdpList(p, 700))
    if (t) return { ok: true, already: false, launched: true, port: p, url: t.url }
  }
  return { ok: false, port: p, launched: true, reason: st.reason || 'cdp_not_ready' }
}

// ---------------------------------------------------------------------------
// 条目构建
// ---------------------------------------------------------------------------
const DEFAULT_BRIDGE_MODELS = [
  { raw: 'trae-solo', alias: 'trae-cdp/trae-solo', displayName: 'Trae CDP 桥 · 跟随界面模型' },
]

export async function buildTraeCdpEntries (ctx = {}) {
  const disabled = ctx?.disabled instanceof Set ? ctx.disabled : new Set(Array.isArray(ctx?.disabled) ? ctx.disabled : [])
  if (disabled.has('trae-cdp')) return []
  const port = Number(ctx?.cdpPort || process.env.TRAE_CDP_PORT || TRAE_CDP_DEFAULT_PORT)
  if (ctx?.enabled === false) return []
  const modelHome = ctx?.modelHome || defaultModelHome()
  let cfg = {}
  try { cfg = JSON.parse(readFileSync(join(modelHome, 'config.json'), 'utf8')) || {} } catch { cfg = {} }
  if (cfg.traeCdpEnabled === false) return []

  const isolated = isIsolatedModelHome(modelHome)
  const explicitEnable = ctx?.forceCdp === true || ctx?.cdpEnabled === true || process.env.TRAE_CDP_FORCE === '1' || cfg.traeCdpEnabled === true
  // 测试/沙箱隔离：
  // 1) 非默认 modelHome 未显式 opt-in（traeCdpEnabled:true / ctx.forceCdp 等）时直接跳过，零端口探测；
  // 2) 即便沙箱内显式 opt-in，默认也只读该沙箱的缓存，不探测宿主机端口（除非 ctx.allowHostProbe===true 或 TRAE_CDP_FORCE=1）；
  // 3) NODE_ENV=test / TRAE_CDP_DISABLE=1 时未显式 force 也直接跳过。
  if (process.env.TRAE_CDP_DISABLE === '1' || process.env.DSH_TRAE_CDP_DISABLE === '1') return []
  if (process.env.NODE_ENV === 'test' && !(ctx?.forceCdp === true || ctx?.cdpEnabled === true || process.env.TRAE_CDP_FORCE === '1')) return []
  if (isolated && !explicitEnable) return []

  const allowHostProbe = !isolated || ctx?.allowHostProbe === true || process.env.TRAE_CDP_FORCE === '1'
  const alive = allowHostProbe ? pickSoloTarget(await cdpList(port, 800)) : null
  // 默认环境下：CDP 在线或用户已显式开启（traeCdpEnabled:true，离线请求会自动拉起）时挂出；不再仅凭本机装有 Trae 就强挂
  if (!explicitEnable && !alive) return []

  let cached = readCachedTraeModels(modelHome)
  if (!cached.models.length && alive) {
    try {
      const live = await listTraeModels({ port, modelHome })
      if (live.ok && live.models.length) cached = { current: live.current, models: live.models, updatedAt: new Date().toISOString() }
    } catch { /* ignore */ }
  }
  const modelMeta = {}
  for (const m of cached.models) {
    const num = parseRateNum(m.rate)
    modelMeta[m.name] = {
      name: m.name,
      ...(m.rate ? { creditDisplay: m.rate } : {}),
      ...(num > 0 ? { creditMultiplier: num } : {}),
    }
  }

  const selArr = (cfg.dshModels && Array.isArray(cfg.dshModels['trae-cdp'])) ? cfg.dshModels['trae-cdp'] : null
  let models = []
  if (selArr && selArr.length) {
    try {
      if (typeof ctx?.pickChannelModels === 'function') models = ctx.pickChannelModels('trae-cdp', 'Trae CDP') || []
    } catch { models = [] }
    if (!models.length) {
      models = selArr.map((s) => {
        const raw = String(s).startsWith('trae-cdp/') ? String(s).slice('trae-cdp/'.length) : String(s)
        return { raw, alias: `trae-cdp/${raw}`, displayName: `Trae CDP · ${raw}` }
      })
    }
  } else {
    const selectable = cached.models.filter((m) => m.selectable !== false).map((m) => m.name)
    const raws = [...new Set([TRAE_SOLO_ALIAS, ...selectable])]
    if (!raws.length) models = DEFAULT_BRIDGE_MODELS
    else {
      models = raws.map((raw) => ({
        raw,
        alias: `trae-cdp/${raw}`,
        displayName: raw === TRAE_SOLO_ALIAS ? 'Trae CDP · 跟随界面模型' : `Trae CDP · ${raw}`,
      }))
    }
  }
  return [{
    name: 'trae-cdp',
    label: 'Trae CDP 桥',
    displayPrefix: 'Trae CDP',
    baseUrl: `http://127.0.0.1:${port}`,
    key: '',
    extraHeaders: {},
    forceStream: false,
    isChannel: true,
    experimental: true,
    models,
    ...(Object.keys(modelMeta).length ? { modelMeta } : {}),
    adapterName: 'trae-cdp',
    adapter: {
      serve,
      port,
      credentials: { port },
    },
  }]
}

export async function buildTraeCdpEntry (ctx = {}) {
  const list = await buildTraeCdpEntries(ctx)
  return list[0] || null
}
