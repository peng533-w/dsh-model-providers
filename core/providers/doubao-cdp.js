// core/providers/doubao-cdp.js —— 豆包「工作」CDP 桥可选通道
// 背景：
//   豆包工作模式的对话请求带签名与风控（第三方 dsh-doubao-dock 需要读桌面客户端设备 ID 做签名桥），
//   复刻 HTTP 既不官方也难维护。本通道用 CDP 驱动已登录的豆包网页「工作」模式：把输入写进
//   TipTap 输入框并回车，从消息区收敛助手回复，转成 OpenAI 兼容响应。
//   豆包网页提供稳定的 data-testid 锚点（message-list / receive_message / message_text_content /
//   chat_input_send_button / chat_input_local_break_button 等），比哈希类名可靠得多。
//
// 依赖（必须满足）：
//   1) 本机装有 Chrome / Edge，且已用独立配置目录（<dshHome>/doubao-cdp-profile）登录豆包账号；
//   2) 浏览器以 `--remote-debugging-port=<port>` 启动（本模块可代为拉起，独立 user-data-dir 不碰已有浏览器配置）；
//   3) 页面停在豆包「工作」模式（www.doubao.com/chat 的 工作标签）。
// 已知限制：
//   - 单会话串行：多个请求同时打进来会抢同一个输入框，内置全局互斥；
//   - 模型档位（较快/较慢等）可通过界面下拉切换：传具体档位名会先切再问；传 doubao-work 跟随界面当前档位；
//   - 豆包按“块”渲染流式正文，onDelta 的粒度是块级而非 token 级。

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { writeJsonAtomic } from '../store.js'
import {
  extractDoubaoTurnAttachments,
  stageDoubaoAttachments,
  uploadFilesOnDoubaoCdp,
} from './doubao-attachments.js'
import {
  VERIFY_TEXT_RE,
  CONFIRM_TEXT_RE,
  RATE_LIMIT_TEXT_RE,
  COMPOSER_PICK_FN,
  COMPOSER_GEO_EXPR,
  COMPOSER_FOCUS_EXPR,
  DOUBAO_INSTALL_HELPERS_EXPR,
  DOUBAO_UI_STATE_EXPR,
  DOUBAO_UI_STATE_FAST_EXPR,
  DOUBAO_READ_ANSWER_EXPR,
} from './doubao-dom.js'
import {
  safeErr,
  sleep,
  sleepAbort,
  createMutexQueue,
  cdpListOnPort,
  cdpTargetWsUrl,
  connectCdpSocket,
  sanitizeCdpSystemText,
  buildCdpTurnPrompt,
  buildCdpNewChatPrompt,
  deriveCdpConvKey,
  detectCdpTitleGeneration,
  deriveCdpLocalTitle,
  detectUnsupportedCdpToolRequest,
  validateEmulatedToolRequest,
  parseEmulatedToolCalls,
  createToolAwareDeltaFilter,
  estimateCdpTokens,
  parseRateMultiplier,
  makeChatSseWriter,
  writeChatTextResponse,
} from './cdp-bridge-common.js'

export {
  DOUBAO_UI_STATE_EXPR,
  extractDoubaoTurnAttachments,
  stageDoubaoAttachments,
  uploadFilesOnDoubaoCdp,
}

export const DOUBAO_CDP_DEFAULT_PORT = 9333
export const DOUBAO_CDP_TIMEOUT_MS = 300000
export const DOUBAO_WORK_ALIAS = 'doubao-work'
/** 发送前若豆包正忙，最多等待其自然结束的毫秒数；仍忙则报错而不把消息塞进输入框。 */
export const DOUBAO_BUSY_WAIT_MS = 5000
/** 豆包停在「等待确认 / 等待审批」状态时主动中断并早退的阈值（避免干等 300s 超时）。 */
export const DOUBAO_CONFIRM_ABORT_MS = 4000
/** 并发标签页池上限（按 convKey 分配独立后台 tab，解除单窗口全局串行）。 */
export const DOUBAO_MAX_TABS = 3
const POLL_INTERVAL_MS = 450
const POLL_FAST_MS = 180
const STABLE_ROUNDS = 3
const MODELS_CACHE_FILE = 'doubao-cdp-models.json'
const SEND_CONFIRM_TIMEOUT_MS = 12000
/** 点击「中断」后等待生成状态收敛的时限；大任务收尾可能需要数秒。 */
const STOP_WAIT_MS = 15000

export function isValidCdpPort (port) {
  const n = Number(port)
  return Number.isInteger(n) && n >= 1024 && n <= 65535
}

export function computeStreamRemaining (finalText, already) {
  const f = String(finalText || '')
  const a = String(already || '')
  if (!a) return f
  if (f.startsWith(a)) return f.slice(a.length)
  const fn = f.replace(/\r\n?/g, '\n')
  const an = a.replace(/\r\n?/g, '\n')
  if (fn.startsWith(an)) return fn.slice(an.length)
  const aTrimSp = an.replace(/[ \t]+$/, '')
  if (aTrimSp && fn.startsWith(aTrimSp)) return fn.slice(aTrimSp.length)
  const aTrim = an.trimEnd()
  if (aTrim && fn.startsWith(aTrim)) return fn.slice(aTrim.length)
  let lcp = 0
  const max = Math.min(fn.length, an.length)
  while (lcp < max && fn[lcp] === an[lcp]) lcp += 1
  if (lcp >= Math.floor(an.length * 0.7)) return fn.slice(lcp)
  return ''
}

// ---------------------------------------------------------------------------
// 基础工具（文本保真、URL 校验、消耗/耗时解析）
// ---------------------------------------------------------------------------
/**
 * 规范化豆包助手回复文本：保留换行、列表缩进与 ```...``` 代码块内部原貌，
 * 仅统一换行符、裁剪每行行尾空白并把连续 3 个以上空行压缩为 2 个。
 */
export function normalizeDoubaoAnswerText (raw) {
  const src = String(raw ?? '').replace(/\r\n?/g, '\n')
  if (!src) return ''
  const parts = src.split(/(```[\s\S]*?```)/g)
  const out = parts.map((seg, idx) => {
    // 奇数索引为 fenced code block，严格保留缩进与内部换行
    if (idx % 2 === 1) return seg
    return seg
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
  })
  return out.join('').replace(/^\n+|\n+$/g, '').trim()
}

/** 校验并规范化豆包会话直达 URL（仅接受 https://(www.)doubao.com/(chat|workspace)/<id>）。 */
export function parseDoubaoChatUrl (rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim())
    if (u.protocol !== 'https:') return null
    if (u.hostname !== 'www.doubao.com' && u.hostname !== 'doubao.com') return null
    if (u.username || u.password) return null
    const m = u.pathname.match(/^\/(chat|workspace)\/([A-Za-z0-9_-]{4,128})\/?$/)
    if (!m) return null
    const kind = m[1]
    const chatId = m[2]
    return { url: `https://www.doubao.com/${kind}/${chatId}`, chatId }
  } catch {
    return null
  }
}

/** 从 DOM 消耗文本（如 "消耗 12" / "消耗 0.5"）提取纯数值，无效返回 null。 */
export function parseDoubaoCreditsNum (creditsStr) {
  const m = String(creditsStr || '').match(/消耗\s*(\d+(?:\.\d+)?)/)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** 把中文耗时文案（如 "共用时 1 分 20 秒"、"共用时 6.5 秒"、"共用时 8s"）转为纯 ASCII（如 "80s"、"6.5s"）。 */
export function formatAsciiElapsed (elapsedStr) {
  const s = String(elapsedStr || '').trim()
  if (!s) return ''
  const mmss = s.match(/(\d+(?:\.\d+)?)\s*分(?:钟)?\s*(?:(\d+(?:\.\d+)?)\s*秒?)?/)
  if (mmss) {
    const total = Number(mmss[1]) * 60 + (mmss[2] ? Number(mmss[2]) : 0)
    if (Number.isFinite(total) && total >= 0) {
      return `${Number.isInteger(total) ? total : Number(total.toFixed(1))}s`
    }
  }
  const sec = s.match(/(\d+(?:\.\d+)?)\s*(?:秒|s)\b/i) || s.match(/(\d+(?:\.\d+)?)\s*秒/)
  if (sec) {
    const total = Number(sec[1])
    if (Number.isFinite(total) && total >= 0) {
      return `${Number.isInteger(total) ? total : Number(total.toFixed(1))}s`
    }
  }
  return ''
}

function defaultModelHome () {
  if (process.env.DSH_MODEL_HOME) return process.env.DSH_MODEL_HOME
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const primary = join(dshHome, 'dsh-model')
  const legacy = join(homedir(), '.dsh-model')
  return (existsSync(primary) || !existsSync(legacy)) ? primary : legacy
}

/**
 * 判断是否为临时/沙箱 modelHome。
 * 沙箱环境下严禁探测宿主机 CDP 端口，避免测试或隔离配置受到本机正在运行的豆包浏览器干扰。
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

export function readCachedDoubaoModels (modelHome = defaultModelHome()) {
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

async function writeCachedDoubaoModels (modelHome, data) {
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

// ---------------------------------------------------------------------------
// CDP 基础（复用 cdp-bridge-common.js 回环加固传输与事件订阅）
// ---------------------------------------------------------------------------
export async function cdpList (port = DOUBAO_CDP_DEFAULT_PORT, timeoutMs = 1500) {
  return cdpListOnPort(port, timeoutMs)
}

/** 选择豆包页面目标：优先已登录的 /chat 页，其次任意 doubao.com 页面。 */
export function pickDoubaoTarget (list) {
  const arr = Array.isArray(list) ? list : []
  return arr.find((t) => t?.type === 'page' && /doubao\.com\/(chat|workspace)/.test(t.url || '')) ||
    arr.find((t) => t?.type === 'page' && /doubao\.com/.test(t.url || '')) ||
    arr.find((t) => t?.type === 'page') || null
}

function connectCdp (wsUrl) {
  return connectCdpSocket(wsUrl, { readyTimeoutMs: 5000 })
}

// ---------------------------------------------------------------------------
// 浏览器拉起（Chrome / Edge，独立 user-data-dir）
// ---------------------------------------------------------------------------
function defaultDoubaoProfileDir () {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(dshHome, 'doubao-cdp-profile')
}

function detectBrowserExe () {
  const candidates = [
    process.env.DOUBAO_CDP_BROWSER || '',
    join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env['LOCALAPPDATA'] || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p)) || ''
}

/** 探测调试端口版本信息，用于区分有头/无头模式。 */
export async function cdpVersionOnPort (port = DOUBAO_CDP_DEFAULT_PORT, timeoutMs = 800) {
  const p = Number(port || DOUBAO_CDP_DEFAULT_PORT)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  timer.unref?.()
  try {
    const r = await fetch(`http://127.0.0.1:${p}/json/version`, { signal: ctrl.signal })
    if (!r.ok) return { ok: false, headless: false }
    const doc = await r.json()
    const browser = String(doc?.Browser || '')
    const userAgent = String(doc?.['User-Agent'] || '')
    const wsUrl = String(doc?.webSocketDebuggerUrl || '')
    return { ok: true, browser, userAgent, wsUrl, headless: /Headless/i.test(`${browser} ${userAgent}`) }
  } catch {
    return { ok: false, headless: false }
  } finally {
    clearTimeout(timer)
  }
}

/** 仅通过回环 CDP Browser.close 关闭专用豆包浏览器（绝不误杀用户日常 Chrome/Edge）。 */
export async function closeDoubaoCdpBrowser ({ port = DOUBAO_CDP_DEFAULT_PORT } = {}) {
  const p = Number(port || DOUBAO_CDP_DEFAULT_PORT)
  const ver = await cdpVersionOnPort(p, 700)
  const targets = await cdpList(p, 700)
  if (!ver.ok && !targets.length) return { ok: true, alreadyClosed: true }
  let wsUrl = ''
  if (ver.wsUrl) {
    try {
      const u = new URL(ver.wsUrl)
      if (u.protocol === 'ws:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) wsUrl = u.href
    } catch { wsUrl = '' }
  }
  if (!wsUrl && targets[0]) {
    try { wsUrl = cdpTargetWsUrl(targets[0], p) } catch { wsUrl = '' }
  }
  if (wsUrl) {
    let cdp = null
    try {
      cdp = connectCdp(wsUrl)
      await cdp.ready
      await cdp.send('Browser.close', {}, 3000).catch(() => {})
    } catch { /* ignore */ } finally {
      cdp?.close()
    }
  }
  for (const [k, slot] of [...tabSlots.entries()]) {
    try { slot.cdp?.close?.() } catch { /* ignore */ }
    slot.cdp = null
    slot.helpersInstalled = false
    if ((slot.pendingCount || 0) <= 0) tabSlots.delete(k)
    else slot.closing = true
  }
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    const rest = await cdpList(p, 500)
    if (!rest.length) return { ok: true, closed: true }
    await sleep(200)
  }
  return { ok: true, closed: false }
}

/**
 * 拉起带调试端口的豆包专用浏览器（已在线则复用；relaunch=true 时先通过 CDP Browser.close 退出再重启）。
 * 注意：绝不动用户日常浏览器配置，独立 user-data-dir 首启后需手动登录一次豆包。
 */
export async function ensureDoubaoRunning ({ port = DOUBAO_CDP_DEFAULT_PORT, exe = '', profile = '', headless = false, relaunch = false, log = () => {} } = {}) {
  const p = Number(port)
  if (!isValidCdpPort(p)) return { ok: false, launched: false, reason: 'invalid_cdp_port', hint: 'CDP 端口必须为 1024–65535 的整数' }
  if (relaunch === true) await closeDoubaoCdpBrowser({ port: p })
  const alive = pickDoubaoTarget(await cdpList(p))
  if (alive) return { ok: true, launched: false, target: alive }
  const exePath = exe || detectBrowserExe()
  if (!exePath) return { ok: false, launched: false, reason: 'browser_exe_not_found', hint: '未找到 Chrome / Edge，可设置 DOUBAO_CDP_BROWSER 指定浏览器路径' }
  const profileDir = profile || process.env.DOUBAO_CDP_PROFILE || defaultDoubaoProfileDir()
  log(`[doubao-cdp] launching browser with remote debugging (${headless ? 'headless=new' : 'headed'}, 独立配置目录)`)
  const child = spawn(exePath, [
    `--remote-debugging-port=${p}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    headless ? '--headless=new' : '--new-window',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--window-size=1440,900',
    'https://www.doubao.com/chat/',
  ], {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  const deadline = Date.now() + 45000
  while (Date.now() < deadline) {
    await sleep(1200)
    const t = pickDoubaoTarget(await cdpList(p))
    if (t) return { ok: true, launched: true, target: t }
  }
  return { ok: false, launched: true, reason: 'cdp_not_ready' }
}

/**
 * 把页面探测结果归类为 运行中 / 等待验证 / 等待确认 / 空闲（纯函数，便于单测）。
 * 运行中的判定依据（任一命中）：
 *   - 中断按钮可见（生成中才会出现）；
 *   - 最新助手消息的 preamble（计时头）可见（思考与流式阶段都在）；
 *   - 出现「正在思考 / 正在工作中」等加载文案。
 */
export function classifyDoubaoState (state) {
  const s = state || {}
  const r = s.recvInfo || {}
  const breakVisible = s.breakBtn?.visible === true
  const preamble = r.preambleVisible === true
  const loadingArr = Array.isArray(r.loadingTexts) ? r.loadingTexts : []
  const loading = loadingArr.length > 0
  const composerBusy = s.sendBtn?.action === 'stop'
  const verifyRequired = s.verifyRequired === true || VERIFY_TEXT_RE.test(loadingArr.join(' '))
  const waitingConfirm = s.waitingConfirm === true || CONFIRM_TEXT_RE.test(loadingArr.join(' '))
  const rateLimitText = String(s.rateLimitText || (RATE_LIMIT_TEXT_RE.exec(loadingArr.join(' '))?.[1] || '')).trim()
  const running = breakVisible || preamble || loading || composerBusy || waitingConfirm
  let reason = ''
  if (verifyRequired) reason = 'verify_required'
  else if (waitingConfirm) reason = 'waiting_confirmation'
  else if (breakVisible) reason = 'generating_break_visible'
  else if (composerBusy) reason = 'generating_stop_state'
  else if (preamble) reason = 'thinking_or_streaming'
  else if (loading) reason = 'loading_status_text'
  return { running, busy: running || verifyRequired, verifyRequired, waitingConfirm, rateLimitText, reason }
}

// ---------------------------------------------------------------------------
// DOM 驱动原语
// ---------------------------------------------------------------------------
async function clickPoint (cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await sleep(60)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}

async function readUiState (cdp, slot = null) {
  if (slot && slot.helpersInstalled) {
    const fast = await cdp.evaluate(DOUBAO_UI_STATE_FAST_EXPR).catch(() => null)
    if (fast) return fast
    slot.helpersInstalled = false
  }
  return (await cdp.evaluate(DOUBAO_UI_STATE_EXPR).catch(() => null)) || null
}

async function clearComposer (cdp) {
  const geo = await cdp.evaluate(COMPOSER_GEO_EXPR).catch(() => null)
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
  const left = await cdp.evaluate(`(() => {
    const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim()
    const el = ${COMPOSER_PICK_FN}
    const editorLen = el ? clean(el.innerText).length : 0
    const inputArea = document.querySelector('[data-testid="chat_input"]') || document.querySelector('[data-testid="chat_input_input"]')
    const ta = inputArea ? [...inputArea.querySelectorAll('textarea')][0] : null
    const taLen = ta ? String(ta.value || '').trim().length : 0
    return Math.max(editorLen, taLen)
  })()`).catch(() => 0)
  if (left > 0) {
    // 键盘未清干净时用 DOM Selection 全选 + insertText 置空，触发 TipTap beforeinput 同步内部状态
    await cdp.evaluate(`(() => {
      const el = ${COMPOSER_PICK_FN}
      if (!el) return false
      el.focus()
      const r = document.createRange()
      r.selectNodeContents(el)
      const s = window.getSelection()
      s.removeAllRanges()
      s.addRange(r)
      return true
    })()`).catch(() => {})
    await cdp.send('Input.insertText', { text: '' }).catch(() => {})
    await sleep(80)
  }
}

/**
 * 点击「中断」按钮并清空未发送输入框：用于请求取消/超时后回收豆包状态，
 * 避免后台任务继续烧积分、后续请求被排队。
 */
export async function abortDoubaoTaskOnCdp (cdp, { log = () => {} } = {}) {
  const st0 = await readUiState(cdp)
  let clicked = false
  if (st0?.breakBtn?.visible && st0.breakBtn?.geo) {
    await clickPoint(cdp, st0.breakBtn.geo.x, st0.breakBtn.geo.y).catch(() => {})
    clicked = true
    await sleep(300)
  }
  await clearComposer(cdp)
  const deadline = Date.now() + STOP_WAIT_MS
  let extraClicks = 0
  while (Date.now() < deadline) {
    const st = await readUiState(cdp)
    const cls = classifyDoubaoState(st)
    if (!cls.running) break
    if (st?.breakBtn?.visible && st.breakBtn?.geo && extraClicks < 1) {
      await clickPoint(cdp, st.breakBtn.geo.x, st.breakBtn.geo.y).catch(() => {})
      extraClicks++
      await sleep(300)
    } else {
      await sleep(300)
    }
  }
  const after = await readUiState(cdp)
  log(`[doubao-cdp] 已执行中断/清理（clicked=${clicked}, remainingRunning=${classifyDoubaoState(after).running}, composerLen=${after?.composerLen ?? -1}）`)
  return { clicked, composerLen: after?.composerLen ?? -1 }
}

// ---------------------------------------------------------------------------
// 工作模式与会话管理
// ---------------------------------------------------------------------------
/** 若页面停在首页（可见 对话/工作 切换），点「工作」标签进入工作模式。 */
/**
 * 后台无焦点激活（优先 Emulation.setFocusEmulationEnabled + Page.setWebLifecycleState，避免抢前台焦点）；
 * 仅在页面仍处于 hidden/最小化或显式 allowForeground=true 时，才回退到恢复窗口与 Page.bringToFront。
 */
async function activateDoubaoTarget (cdp, target = null, { allowForeground = false } = {}) {
  try { await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }, 2000) } catch { /* ignore */ }
  try { await cdp.send('Page.setWebLifecycleState', { state: 'active' }, 2000) } catch { /* ignore */ }
  const vis0 = await cdp.evaluate('document.visibilityState').catch(() => '')
  if (vis0 === 'visible' && !allowForeground) return true
  try { await cdp.send('Page.enable', {}, 3000) } catch { /* ignore */ }
  try {
    const w = await cdp.send('Browser.getWindowForTarget', target?.id ? { targetId: target.id } : {}, 3000)
    const wid = w?.result?.windowId || w?.windowId
    const state = w?.result?.bounds?.windowState || w?.bounds?.windowState
    if (wid && state === 'minimized') {
      await cdp.send('Browser.setWindowBounds', { windowId: wid, bounds: { windowState: 'normal' } }, 3000)
      await sleep(300)
    }
  } catch { /* ignore */ }
  const vis1 = await cdp.evaluate('document.visibilityState').catch(() => '')
  if (vis1 === 'visible' && !allowForeground) return true
  try { await cdp.send('Page.bringToFront', {}, 3000) } catch { /* ignore */ }
  for (let i = 0; i < 8; i++) {
    const vis = await cdp.evaluate('document.visibilityState').catch(() => '')
    if (vis === 'visible') return true
    await sleep(200)
  }
  return false
}

async function ensureWorkModeOnCdp (cdp, { log = () => {}, target = null } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const st = await readUiState(cdp)
    if (!st) return { ok: false, reason: 'state_unreadable' }
    if (st.workTabVisible && !st.workTabActive) {
      const geo = await cdp.evaluate(`(() => {
        const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim()
        const el = [...document.querySelectorAll('button')].find((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && clean(b.innerText) === '工作' && /pc-home-tab/.test(String(b.className || '')) })
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })()`).catch(() => null)
      if (!geo) return { ok: false, reason: 'work_tab_not_found' }
      await clickPoint(cdp, geo.x, geo.y)
      // 首页切换有过渡动画与焦点陷阱，需等编辑器真正可聚焦
      await sleep(2500)
      const st2 = await readUiState(cdp)
      if (st2?.workTabActive) {
        log('[doubao-cdp] 已切换到豆包「工作」模式')
        return { ok: true }
      }
      if (attempt === 0) { await activateDoubaoTarget(cdp, target, { allowForeground: true }); continue }
      return { ok: false, reason: 'work_mode_switch_failed' }
    }
    const chips = Array.isArray(st.workToolbar) ? st.workToolbar : []
    const workComposer = chips.some((c) => c === '工作' || c === '云端运行') || st.workTabActive
    return { ok: workComposer, reason: workComposer ? '' : 'work_mode_required' }
  }
  return { ok: false, reason: 'work_mode_switch_failed' }
}

/**
 * 新建豆包工作会话：回到 www.doubao.com/chat 首页并切「工作」标签，
 * 在工作 hero 输入框直接输入并回车即可创建新工作会话（点「新对话」会建成对话模式会话，绝不能点）。
 * 已经在干净的首页工作视图则直接返回。
 */
async function newChatOnCdp (cdp, signal, log = () => {}, { onNavigate } = {}) {
  const st0 = await readUiState(cdp)
  if (st0 && (st0.recvCount === 0) && (st0.userCount === 0) && st0.hasComposer) {
    const wm = await ensureWorkModeOnCdp(cdp, { log })
    if (wm.ok) return { ok: true, fresh: true }
  }
  // 从任意会话视图回首页（同 tab 内导航，CDP 会话保持；导航会重置页面上下文，须重装 helper）
  if (typeof onNavigate === 'function') onNavigate()
  await cdp.evaluate(`(() => { location.href = 'https://www.doubao.com/chat/' })()`).catch(() => {})
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (!(await sleepAbort(400, signal))) return { ok: false, reason: 'aborted' }
    const st = await readUiState(cdp)
    if (st && st.recvCount === 0 && st.userCount === 0 && st.hasComposer) {
      const wm = await ensureWorkModeOnCdp(cdp, { log })
      if (wm.ok) {
        const final = await readUiState(cdp)
        if (final && final.recvCount === 0 && final.userCount === 0 && final.hasComposer) return { ok: true, fresh: true }
      }
    }
  }
  return { ok: false, reason: 'new_chat_failed' }
}

// DSH 会话身份 → 豆包会话绑定（进程内 + 落盘，配合标签页池使用）：
// convBindings 只记录各 DSH 会话对应的豆包会话 URL/chatId 与标题（绝不存对话正文）。
const convBindings = new Map()
const loadedConvHomes = new Set()
const CONV_BINDINGS_MAX = 50
const SESSIONS_CACHE_FILE = 'doubao-cdp-sessions.json'

// 多标签页并发池：每个 tab 拥有独立互斥锁与 activeConvKey，解除单窗口全局串行
const tabSlots = new Map()
const poolAdminMutex = createMutexQueue()
const speedMutex = createMutexQueue()

function sessionsFilePath (modelHome) {
  const base = String(modelHome || '').trim()
  return base ? join(base, SESSIONS_CACHE_FILE) : ''
}

function loadConvBindingsFromDisk (modelHome) {
  const fp = sessionsFilePath(modelHome)
  if (!fp || loadedConvHomes.has(fp)) return
  loadedConvHomes.add(fp)
  try {
    if (!existsSync(fp)) return
    const raw = JSON.parse(readFileSync(fp, 'utf8'))
    const items = raw && typeof raw === 'object' && raw.bindings && typeof raw.bindings === 'object' ? raw.bindings : {}
    const entries = Object.entries(items)
      .filter(([k, v]) => {
        if (!/^conv_[a-f0-9]{12,40}$/.test(k) || !v || typeof v !== 'object') return false
        const hasTitle = typeof v.title === 'string' && v.title.trim().length > 0
        const hasUrl = !!parseDoubaoChatUrl(v.url)
        return hasTitle || hasUrl
      })
      .sort((a, b) => (Number(a[1]?.updatedAt) || 0) - (Number(b[1]?.updatedAt) || 0))
      .slice(-CONV_BINDINGS_MAX)
    for (const [k, v] of entries) {
      if (convBindings.has(k)) continue
      const parsed = parseDoubaoChatUrl(v.url)
      convBindings.set(k, {
        title: typeof v.title === 'string' ? v.title.trim().slice(0, 120) : '',
        url: parsed ? parsed.url : '',
        chatId: parsed ? parsed.chatId : '',
        updatedAt: Number(v.updatedAt) || 0,
      })
    }
  } catch { /* ignore corrupt cache */ }
}

async function persistConvBindingsToDisk (modelHome) {
  const fp = sessionsFilePath(modelHome)
  if (!fp) return
  try {
    const obj = {}
    for (const [k, v] of convBindings.entries()) {
      obj[k] = {
        ...(v?.title ? { title: String(v.title).slice(0, 120) } : {}),
        ...(v?.url ? { url: String(v.url) } : {}),
        ...(v?.chatId ? { chatId: String(v.chatId) } : {}),
        updatedAt: Number(v?.updatedAt) || Date.now(),
      }
    }
    await writeJsonAtomic(fp, { version: 2, bindings: obj }, { keepBak: false })
  } catch { /* best-effort persistence */ }
}

async function rememberConvBinding (convKey, info, modelHome = '') {
  const key = String(convKey || '')
  if (!key) return
  const prev = convBindings.get(key) || { title: '', url: '', chatId: '', updatedAt: 0 }
  const input = typeof info === 'string' ? { title: info } : (info || {})
  const nextTitle = String(input.title || '').trim().slice(0, 120) || prev.title || ''
  const parsed = parseDoubaoChatUrl(input.url)
  const nextUrl = parsed ? parsed.url : (prev.url || '')
  const nextChatId = parsed ? parsed.chatId : (prev.chatId || '')
  if (!nextTitle && !nextUrl) return
  if (convBindings.has(key)) convBindings.delete(key)
  convBindings.set(key, { title: nextTitle, url: nextUrl, chatId: nextChatId, updatedAt: Date.now() })
  while (convBindings.size > CONV_BINDINGS_MAX) {
    const oldest = convBindings.keys().next().value
    convBindings.delete(oldest)
  }
  if (modelHome) await persistConvBindingsToDisk(modelHome)
}

export function _resetDoubaoConvStateForTest () {
  for (const slot of tabSlots.values()) {
    try { slot.cdp?.close?.() } catch { /* ignore */ }
  }
  convBindings.clear()
  loadedConvHomes.clear()
  tabSlots.clear()
}

function getOrCreateSlot (target) {
  const key = String(target?.id || '__default__')
  let slot = tabSlots.get(key)
  if (!slot) {
    slot = {
      slotKey: key,
      targetId: String(target?.id || ''),
      mutex: createMutexQueue(),
      activeConvKey: '',
      pendingCount: 0,
      closing: false,
      lastUsedAt: 0,
      cdp: null,
      cdpUrl: '',
      cdpWsCtor: null,
      helpersInstalled: false,
    }
    tabSlots.set(key, slot)
  }
  return slot
}

async function getOrOpenSlotCdp (slot, wsUrl) {
  const curWsCtor = globalThis.WebSocket
  const alive = slot.cdp
    && slot.cdpUrl === wsUrl
    && slot.cdpWsCtor === curWsCtor
    && (!slot.cdp.ws || slot.cdp.ws.readyState === 1)
  if (alive) return slot.cdp
  try { slot.cdp?.close?.() } catch { /* ignore */ }
  const cdp = connectCdp(wsUrl)
  try {
    await cdp.ready
    await cdp.send('Runtime.enable')
  } catch (e) {
    try { cdp.close() } catch { /* ignore */ }
    throw e
  }
  slot.cdp = cdp
  slot.cdpUrl = wsUrl
  slot.cdpWsCtor = curWsCtor
  slot.helpersInstalled = false
  return cdp
}

async function ensureDomHelpersOnCdp (slot, cdp) {
  if (slot && slot.helpersInstalled) return
  try {
    await cdp.evaluate(DOUBAO_INSTALL_HELPERS_EXPR)
    if (slot) slot.helpersInstalled = true
  } catch { /* fallback inline inside DOUBAO_READ_ANSWER_EXPR */ }
}

async function acquireDoubaoTabSlot ({ port, convKey, maxTabs = DOUBAO_MAX_TABS, log = () => {} }) {
  return poolAdminMutex.withLock(async () => {
    const list = await cdpList(port)
    let doubaoPages = list.filter((t) => t?.type === 'page' && /doubao\.com/.test(t.url || ''))
    if (!doubaoPages.length) {
      const fb = pickDoubaoTarget(list)
      if (!fb) return null
      doubaoPages = [fb]
    }
    const aliveKeys = new Set(doubaoPages.map((t) => String(t?.id || '__default__')))
    for (const [k, s] of [...tabSlots.entries()]) {
      if (!aliveKeys.has(k) && (s.pendingCount || 0) <= 0) {
        try { s.cdp?.close?.() } catch { /* ignore */ }
        tabSlots.delete(k)
      }
    }
    const targetByKey = new Map()
    for (const t of doubaoPages) {
      const s = getOrCreateSlot(t)
      targetByKey.set(s.slotKey, t)
    }
    const effMaxTabs = Math.max(1, Math.min(4, Number(maxTabs) || DOUBAO_MAX_TABS))
    const allSlots = [...tabSlots.values()].filter((s) => !s.closing)

    const take = (slot, target) => {
      slot.pendingCount = (slot.pendingCount || 0) + 1
      slot.lastUsedAt = Date.now()
      return { target, slot }
    }

    // 1) 同会话粘性复用（空闲直接用，忙则在该 tab 内引用计数排队）
    if (convKey) {
      const sticky = allSlots.find((s) => s.activeConvKey === convKey && targetByKey.has(s.slotKey))
      if (sticky) return take(sticky, targetByKey.get(sticky.slotKey))
    }
    // 2) 完全空闲未绑定标签页
    const unbound = allSlots.find((s) => (s.pendingCount || 0) === 0 && !s.activeConvKey && targetByKey.has(s.slotKey))
    if (unbound) return take(unbound, targetByKey.get(unbound.slotKey))
    // 3) 池未满时新建后台标签页（不抢焦点）
    if (allSlots.length < effMaxTabs && doubaoPages[0]?.id) {
      let adminCdp = null
      try {
        adminCdp = connectCdp(cdpTargetWsUrl(doubaoPages[0], port))
        await adminCdp.ready
        const created = await adminCdp.send('Target.createTarget', { url: 'https://www.doubao.com/chat/', background: true }, 4000)
        const newTargetId = String(created?.result?.targetId || created?.targetId || '').trim()
        if (newTargetId) {
          let newTarget = null
          for (let i = 0; i < 4; i++) {
            const refreshed = await cdpList(port, 800)
            newTarget = refreshed.find((t) => String(t?.id || '') === newTargetId) || null
            if (newTarget) break
            await sleep(150)
          }
          if (!newTarget) {
            newTarget = { id: newTargetId, type: 'page', url: 'https://www.doubao.com/chat/' }
          }
          const newSlot = getOrCreateSlot(newTarget)
          log(`[doubao-cdp] 已创建并发后台标签页 ${newTargetId}（池 ${tabSlots.size}/${effMaxTabs}）`)
          return take(newSlot, newTarget)
        }
      } catch { /* single-tab mock or unsupported Target.createTarget */ } finally {
        adminCdp?.close()
      }
    }
    // 4) 空闲 LRU 标签页（确保 pendingCount === 0）
    const idleSlots = allSlots.filter((s) => (s.pendingCount || 0) === 0 && targetByKey.has(s.slotKey)).sort((a, b) => a.lastUsedAt - b.lastUsedAt)
    if (idleSlots.length) return take(idleSlots[0], targetByKey.get(idleSlots[0].slotKey))
    // 5) 全部忙且达上限：选排队最少 / 最久未使用的标签页等待
    const lru = allSlots
      .filter((s) => targetByKey.has(s.slotKey))
      .sort((a, b) => ((a.pendingCount || 0) - (b.pendingCount || 0)) || (a.lastUsedAt - b.lastUsedAt))[0]
    if (!lru) return null
    return take(lru, targetByKey.get(lru.slotKey))
  })
}

/**
 * 切回此前绑定的豆包会话：
 *   1) 优先使用已校验的会话直达 URL（不受侧栏截断、改名或虚拟滚动影响）；
 *   2) 无 URL 或直达超时时，回退侧栏按标题精确/前缀点击并严格校验目标标题或 URL 变化。
 */
async function switchToDoubaoChatOnCdp (cdp, bindingOrTitle, signal, { onNavigate } = {}) {
  const binding = typeof bindingOrTitle === 'string' ? { title: bindingOrTitle } : (bindingOrTitle || {})
  const parsed = parseDoubaoChatUrl(binding.url)
  if (parsed) {
    const st0 = await readUiState(cdp)
    if (st0?.hasComposer && parseDoubaoChatUrl(st0.href)?.chatId === parsed.chatId) {
      return { ok: true, via: 'already_at_url' }
    }
    if (typeof onNavigate === 'function') onNavigate()
    await cdp.evaluate(`(() => { location.href = ${JSON.stringify(parsed.url)} })()`).catch(() => {})
    const urlDeadline = Date.now() + 7000
    while (Date.now() < urlDeadline) {
      if (!(await sleepAbort(250, signal))) return { ok: false, reason: 'aborted' }
      const st = await readUiState(cdp)
      if (st?.hasComposer && parseDoubaoChatUrl(st?.href)?.chatId === parsed.chatId) {
        return { ok: true, via: 'url' }
      }
    }
  }
  const cleanTitle = String(binding.title || '').replace(/\s+/g, ' ').trim()
  if (!cleanTitle) return { ok: false, reason: parsed ? 'switch_chat_url_timeout' : 'no_binding_hint' }
  const stBefore = await readUiState(cdp)
  const beforeHref = String(stBefore?.href || '')
  const geo = await cdp.evaluate(`(() => {
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim()
    const want = ${JSON.stringify(cleanTitle)}.replace(/\\s+/g, ' ')
    const rows = [...document.querySelectorAll('[data-testid="conversation-list-v2-item"]')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
    const el = rows.find((r) => norm(r.innerText) === want) || rows.find((r) => { const t = norm(r.innerText); return want.length >= 4 && (t.startsWith(want.slice(0, 10)) || want.startsWith(t.slice(0, 10))) })
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`).catch(() => null)
  if (!geo) return { ok: false, reason: 'chat_not_in_sidebar' }
  await clickPoint(cdp, geo.x, geo.y)
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    if (!(await sleepAbort(250, signal))) return { ok: false, reason: 'aborted' }
    const st = await readUiState(cdp)
    const curTitle = String(st?.title || '').replace(/\s+/g, ' ').trim()
    const titleMatched = Boolean(curTitle) && (
      curTitle === cleanTitle ||
      (cleanTitle.length >= 4 && (curTitle.startsWith(cleanTitle.slice(0, 10)) || cleanTitle.startsWith(curTitle.slice(0, 10))))
    )
    const hrefChangedToChat = Boolean(st?.href && st.href !== beforeHref && parseDoubaoChatUrl(st.href))
    if (Boolean(st?.hasComposer) && (titleMatched || hrefChangedToChat)) {
      return { ok: true, via: 'sidebar' }
    }
  }
  return { ok: false, reason: 'switch_chat_timeout' }
}

// ---------------------------------------------------------------------------
// 模型档位（较快/较慢等）读取与切换
// ---------------------------------------------------------------------------
/** 豆包档位/模型下拉菜单读取脚本：Radix [role="menu"] 下的 [role="menuitem"]，首行名称 + N.NNx 倍率。 */
const SPEED_MENU_ITEMS_EXPR = `(() => {
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim()
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const menus = [...document.querySelectorAll('[role="menu"]')].filter((m) => vis(m) && !m.classList.contains('hidden'))
  const menu = document.querySelector('#model-menu-v4') || menus.find((m) => m.querySelector('[role="menuitem"]'))
  const scope = menu || document
  const seen = new Set()
  return [...scope.querySelectorAll('[role="menuitem"], [role="menuitemradio"]')]
    .filter(vis)
    .map((el) => {
      const r = el.getBoundingClientRect()
      const lines = String(el.innerText || '').split('\\n').map(clean).filter(Boolean)
      const name = clean(lines[0] || el.innerText)
      const rate = lines.find((t) => /^\\d+(?:\\.\\d+)?x$/i.test(t)) || ''
      return { name, rate, x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })
    .filter((o) => o.name && o.name.length <= 60 && !seen.has(o.name) && seen.add(o.name))
    .slice(0, 60)
})()`

async function openSpeedMenuOnCdp (cdp) {
  // 若菜单已打开则复用；否则点击档位/模型 chip 的 Radix trigger
  const chipGeo = await cdp.evaluate(`(() => {
    const el = document.querySelector('[data-testid="chat_input_action_model"]')
    if (!el) return null
    const r = el.getBoundingClientRect()
    if (!(r.width > 0)) return null
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`).catch(() => null)
  if (!chipGeo) return { ok: false, reason: 'speed_chip_not_found' }
  await clickPoint(cdp, chipGeo.x, chipGeo.y)
  await sleep(600)
  return { ok: true }
}

async function readSpeedOptionsOnCdp (cdp) {
  const opened = await openSpeedMenuOnCdp(cdp)
  if (!opened.ok) return { ok: false, reason: opened.reason, current: '', options: [] }
  const options = await cdp.evaluate(SPEED_MENU_ITEMS_EXPR).catch(() => [])
  await pressEscape(cdp)
  await sleep(250)
  const st = await readUiState(cdp)
  return { ok: options.length > 0, current: st?.speedChip || '', options }
}

async function runWithTargetSlotLock (target, fn) {
  const slot = target?.id ? tabSlots.get(String(target.id)) : null
  if (!slot) return speedMutex.withLock(fn)
  slot.pendingCount = (slot.pendingCount || 0) + 1
  try {
    return await slot.mutex.withLock(() => speedMutex.withLock(fn))
  } finally {
    slot.pendingCount = Math.max(0, (slot.pendingCount || 1) - 1)
    slot.lastUsedAt = Date.now()
    if (slot.closing && slot.pendingCount === 0) tabSlots.delete(slot.slotKey)
  }
}

export async function listDoubaoSpeeds ({ port = DOUBAO_CDP_DEFAULT_PORT, modelHome = defaultModelHome(), save = true, log = () => {} } = {}) {
  const p = Number(port || DOUBAO_CDP_DEFAULT_PORT)
  const target = pickDoubaoTarget(await cdpList(p, 1000))
  if (!target) {
    const cached = readCachedDoubaoModels(modelHome)
    return { ok: false, running: false, reason: 'no_doubao_target', current: cached.current, models: cached.models, cached: true }
  }
  return runWithTargetSlotLock(target, async () => {
    const cdp = connectCdp(cdpTargetWsUrl(target, p))
    try {
      await cdp.ready
      await cdp.send('Runtime.enable')
      await activateDoubaoTarget(cdp, target)
      await ensureWorkModeOnCdp(cdp, { log, target }).catch(() => null)
      const r = await readSpeedOptionsOnCdp(cdp)
      const models = (r.options || []).map((o) => ({ name: o.name, rate: o.rate || '' }))
      if (r.ok && save && models.length) await writeCachedDoubaoModels(modelHome, { current: r.current, models })
      return { ok: r.ok, running: true, reason: r.reason || (r.ok ? '' : 'speed_menu_empty'), current: r.current, models }
    } catch (e) {
      return { ok: false, running: true, reason: safeErr(e), models: readCachedDoubaoModels(modelHome).models }
    } finally {
      cdp.close()
    }
  })
}

/** 导出供管理路由调用：切换豆包工作当前档位或模型（调用方不持有锁）。 */
export async function selectDoubaoSpeed ({ model, port = DOUBAO_CDP_DEFAULT_PORT, log = () => {} } = {}) {
  const p = Number(port || DOUBAO_CDP_DEFAULT_PORT)
  const target = pickDoubaoTarget(await cdpList(p, 1000))
  if (!target) return { ok: false, reason: 'no_doubao_target', message: '未检测到豆包 CDP 浏览器，请先点击「打开豆包 CDP 浏览器」。' }
  return runWithTargetSlotLock(target, async () => {
    const cdp = connectCdp(cdpTargetWsUrl(target, p))
    try {
      await cdp.ready
      await cdp.send('Runtime.enable')
      await activateDoubaoTarget(cdp, target)
      const wm = await ensureWorkModeOnCdp(cdp, { log, target })
      if (!wm.ok) return { ok: false, reason: wm.reason, message: '豆包页面不在「工作」模式，无法切换档位/模型。' }
      return await selectDoubaoSpeedOnCdp(cdp, model)
    } catch (e) {
      return { ok: false, reason: 'exception', message: safeErr(e) }
    } finally {
      cdp.close()
    }
  })
}

/** 在已连接的 cdp 会话上切换档位或模型（调用方须已持有 withLock，本函数不再加锁）。 */
async function selectDoubaoSpeedOnCdp (cdp, speed) {
  const raw = String(speed || '').trim()
  const target = raw.startsWith('doubao-cdp/') ? raw.slice('doubao-cdp/'.length) : raw
  if (!target || target === DOUBAO_WORK_ALIAS || target === 'auto') {
    const st = await readUiState(cdp)
    return { ok: true, current: st?.speedChip || '', switched: false, followUi: true }
  }
  const st0 = await readUiState(cdp)
  if (labelMatches(st0?.speedChip, target)) return { ok: true, current: st0?.speedChip, switched: false }
  const opened = await openSpeedMenuOnCdp(cdp)
  if (!opened.ok) return { ok: false, reason: opened.reason, speed: target, message: '未找到豆包档位按钮（请确认窗口停在工作模式）' }
  const findExpr = `(() => {
    const opts = ${SPEED_MENU_ITEMS_EXPR}
    const want = ${JSON.stringify(target.toLowerCase())}
    const o = opts.find((x) => x.name.toLowerCase() === want)
    return o ? { x: o.x, y: o.y } : null
  })()`
  const pt = await cdp.evaluate(findExpr).catch(() => null)
  if (!pt) {
    await pressEscape(cdp)
    return { ok: false, reason: 'speed_not_in_list', speed: target, message: `豆包档位列表里没有「${target}」` }
  }
  await clickPoint(cdp, pt.x, pt.y)
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    await sleep(150)
    const st = await readUiState(cdp)
    if (labelMatches(st?.speedChip, target)) return { ok: true, current: st.speedChip, switched: true }
  }
  await pressEscape(cdp)
  const st = await readUiState(cdp)
  if (labelMatches(st?.speedChip, target)) return { ok: true, current: st.speedChip, switched: true }
  return { ok: false, reason: 'switch_unconfirmed', speed: target, current: st?.speedChip || '', message: `切换档位「${target}」后界面未确认（当前显示：${st?.speedChip || '未知'}）` }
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

// ---------------------------------------------------------------------------
// CDP 网络 SSE 只读旁听（零签名伪造、不重放 Cookie、token 级真流式与原始 Markdown）
// ---------------------------------------------------------------------------
/**
 * 解析单帧豆包 SSE 响应数据（纯函数，便于单测）。
 * 跳过跟问推荐（event_type/content_type 2002）、思考草稿（2008 / is_thinking）、用户回显与心跳。
 * @returns {null | { kind: 'delta' | 'snapshot', text: string, done: boolean }}
 */
export function parseDoubaoSseFrame (dataStr, eventName = '') {
  const ev = String(eventName || '').trim().toLowerCase()
  if (ev === 'ping' || ev === 'heartbeat') return null
  const raw = String(dataStr || '').trim()
  if (!raw || raw === '[DONE]' || raw === '{}' || !raw.startsWith('{')) return null
  let obj
  try { obj = JSON.parse(raw) } catch { return null }
  if (!obj || typeof obj !== 'object') return null

  let inner = obj
  if (typeof obj.event_data === 'string' && obj.event_data.trim().startsWith('{')) {
    try { inner = JSON.parse(obj.event_data) } catch { inner = obj }
  } else if (obj.event_data && typeof obj.event_data === 'object') {
    inner = obj.event_data
  }
  const evType = Number(obj.event_type)
  const contentType = Number(inner?.content_type ?? inner?.message?.content_type)
  if (evType === 2002 || contentType === 2002) return null
  if (contentType === 2008 || inner?.is_thinking === true) return null
  const msgRole = String(inner?.message?.role || '').toLowerCase()
  if (msgRole === 'user' || msgRole === 'system') return null

  const done = evType === 2003 || inner?.is_finish === true || obj.is_finish === true

  // OpenAI / 增量 delta 形态
  if (typeof obj?.choices?.[0]?.delta?.content === 'string') {
    return { kind: 'delta', text: obj.choices[0].delta.content, done }
  }
  if (typeof inner?.delta?.text === 'string') {
    return { kind: 'delta', text: inner.delta.text, done }
  }
  if (typeof inner?.text_delta === 'string') {
    return { kind: 'delta', text: inner.text_delta, done }
  }

  // Samantha 消息内容形态（content 可能是嵌套 JSON 字符串或对象）
  if (inner?.message && inner.message.content !== undefined && inner.message.content !== null) {
    const c = inner.message.content
    let txt = ''
    if (typeof c === 'string') {
      const ct = c.trim()
      if (ct.startsWith('{')) {
        try {
          const mc = JSON.parse(ct)
          if (typeof mc?.text === 'string') txt = mc.text
        } catch { txt = '' }
      } else {
        txt = c
      }
    } else if (typeof c === 'object' && typeof c.text === 'string') {
      txt = c.text
    }
    if (txt || done) return { kind: 'delta', text: txt, done }
  }

  // 快照形态
  if (typeof inner?.full_text === 'string') return { kind: 'snapshot', text: inner.full_text, done }
  if (typeof obj?.snapshot_text === 'string') return { kind: 'snapshot', text: obj.snapshot_text, done }
  if (done) return { kind: 'delta', text: '', done: true }
  return null
}

/** 创建挂载在 CDP Socket 上的只读 Network SSE 旁听器。 */
export function createDoubaoSseTap (cdp, { onText } = {}) {
  const trackedIds = new Set()
  const unsubs = []
  let acc = ''
  let finished = false
  let active = false
  let armed = false

  const emitIfGrown = (next) => {
    if (next && next.length > acc.length) {
      acc = next
      if (typeof onText === 'function') {
        try { onText(acc) } catch { /* ignore listener errors */ }
      }
    }
  }

  const handleResponse = (params = {}) => {
    if (!armed) return
    const resp = params.response || {}
    const mime = String(resp.mimeType || '').toLowerCase()
    // 仅跟踪明确的 text/event-stream 响应，避免误匹配历史/确认等普通 JSON 接口
    if (params.requestId && mime.includes('text/event-stream')) {
      trackedIds.add(String(params.requestId))
    }
  }

  const handleEventSource = (params = {}) => {
    if (!armed) return
    const rid = params.requestId ? String(params.requestId) : ''
    if (!rid || !trackedIds.has(rid)) return
    const frame = parseDoubaoSseFrame(params.data, params.eventName)
    if (!frame) return
    if (frame.text) {
      if (frame.kind === 'snapshot') {
        emitIfGrown(frame.text)
      } else if (acc.length >= 1 && frame.text.length > acc.length && frame.text.startsWith(acc)) {
        // 兼容上游在 message.content 中直接推送累计全文快照，避免重复翻倍拼接
        emitIfGrown(frame.text)
      } else {
        emitIfGrown(acc + frame.text)
      }
    }
    if (frame.done) finished = true
  }

  const handleDone = (params = {}) => {
    const rid = params.requestId ? String(params.requestId) : ''
    if (rid && trackedIds.has(rid)) finished = true
  }

  return {
    async start () {
      if (active || typeof cdp?.on !== 'function') return
      active = true
      unsubs.push(cdp.on('Network.responseReceived', handleResponse))
      unsubs.push(cdp.on('Network.eventSourceMessageReceived', handleEventSource))
      unsubs.push(cdp.on('Network.loadingFinished', handleDone))
      unsubs.push(cdp.on('Network.loadingFailed', handleDone))
      await cdp.send('Network.enable', { maxPostDataSize: 0 }, 2000).catch(() => {})
    },
    resetTurn () {
      armed = true
      acc = ''
      finished = false
      trackedIds.clear()
    },
    getText () { return acc },
    hasText () { return acc.trim().length > 0 },
    isFinished () { return finished },
    async stop () {
      armed = false
      while (unsubs.length) {
        const fn = unsubs.pop()
        try { fn?.() } catch { /* ignore */ }
      }
      if (active) {
        active = false
        await cdp.send('Network.disable', {}, 1500).catch(() => {})
      }
    },
  }
}

// ---------------------------------------------------------------------------
// 发送一条消息并收敛回复（多标签页并发 + 被动 SSE 旁听 + 早停检测 + 附件注入）
// ---------------------------------------------------------------------------
/**
 * 通过 CDP 在豆包工作页发送 prompt，返回助手回复文本。
 * 关键约束：
 *   1) 发送前若豆包正忙（思考/生成中），非新建会话只短等 busyWaitMs，仍忙则报 doubao_busy。
 *   2) 回车后必须观察到「输入框清空 + 新助手消息出现 / 进入思考态」才算发送成功。
 *   3) 检测到人工安全验证（verify_required）时立即退出，绝不尝试点击或绕过。
 *   4) 停在「等待确认 / 审批」超过 DOUBAO_CONFIRM_ABORT_MS 时主动中断早退。
 * @returns {Promise<{ok:boolean, text?:string, streamed?:string, reason?:string, detail?:string, credits?:string, elapsed?:string, title?:string}>}
 */
export async function sendDoubaoPrompt ({
  prompt,
  promptForNew = '',
  convKey = '',
  speed = '',
  modelHome = '',
  port = DOUBAO_CDP_DEFAULT_PORT,
  timeoutMs = DOUBAO_CDP_TIMEOUT_MS,
  maxTabs = DOUBAO_MAX_TABS,
  headless = false,
  files = [],
  log = () => {},
  launch = true,
  newChat = false,
  signal,
  touch,
  onDelta,
  busyWaitMs = DOUBAO_BUSY_WAIT_MS,
} = {}) {
  const effModelHome = modelHome || defaultModelHome()
  if (effModelHome && convKey) loadConvBindingsFromDisk(effModelHome)
  const text = String(prompt || promptForNew || '').trim()
  if (!text) return { ok: false, reason: 'empty_prompt' }
  if (signal?.aborted) return { ok: false, reason: 'aborted' }
  const beat = () => { try { touch?.() } catch { /* 心跳回调异常忽略 */ } }
  if (launch) {
    const st = await ensureDoubaoRunning({ port, headless: Boolean(headless), log })
    if (!st.ok) return { ok: false, reason: st.reason || 'doubao_not_running', hint: st.hint || '' }
  }
  if (signal?.aborted) return { ok: false, reason: 'aborted' }
  const acquired = await acquireDoubaoTabSlot({ port, convKey, maxTabs, log })
  if (!acquired) return { ok: false, reason: 'no_doubao_target' }
  const { target, slot } = acquired

  try {
    return await slot.mutex.withLock(async () => {
      slot.lastUsedAt = Date.now()
      let cdp = null
      let cdpBroken = false
      let streamed = ''
      const emitDelta = (fullBody) => {
        if (typeof onDelta !== 'function' || !fullBody) return
        const normFull = String(fullBody).replace(/\r\n?/g, '\n')
        if (normFull.length > streamed.length && normFull.startsWith(streamed)) {
          const piece = normFull.slice(streamed.length)
          streamed = normFull
          try { onDelta(piece, normFull) } catch { /* ignore listener errors */ }
        }
      }
      let sseTap = null
      const onNavigate = () => { slot.helpersInstalled = false }
      try {
        const wsUrl = cdpTargetWsUrl(target, port)
        cdp = await getOrOpenSlotCdp(slot, wsUrl)
        sseTap = createDoubaoSseTap(cdp, {
          onText: (accText) => {
            beat()
            emitDelta(accText)
          },
        })
        await activateDoubaoTarget(cdp, target, { allowForeground: false })
        await ensureDomHelpersOnCdp(slot, cdp)
        await sseTap.start()
        const isAborted = () => !!signal?.aborted
        if (isAborted()) return { ok: false, reason: 'aborted' }

        // 登录态与安全验证前置检查（只读）
        const st0 = await readUiState(cdp, slot)
        if (st0 && st0.loggedIn === false) {
          return { ok: false, reason: 'not_logged_in', hint: '请在豆包浏览器窗口中登录后重试' }
        }
        if (st0 && classifyDoubaoState(st0).verifyRequired) {
          return { ok: false, reason: 'verify_required', streamed }
        }

        // 记录切走前当前会话的 URL/标题，方便以后切回原 DSH 会话
        if (slot.activeConvKey && slot.activeConvKey !== convKey) {
          await rememberConvBinding(slot.activeConvKey, { title: st0?.title || '', url: st0?.href || '' }, effModelHome)
        }
        const isNewConvOnUi = !convKey || convKey !== slot.activeConvKey

        // 1) 会话定位：同一 convKey 沿用当前 tab；切换时优先直达绑定 URL，其次侧栏标题，否则新建工作 hero
        let useNewChat = newChat || isNewConvOnUi
        let switchedBack = false
        if (convKey && useNewChat && convBindings.has(convKey)) {
          const bound = convBindings.get(convKey)
          if (bound?.url || bound?.title) {
            // 切页前先清旧绑定键，避免中途取消后把新页 URL 错绑到旧 convKey
            slot.activeConvKey = ''
            const sw = await switchToDoubaoChatOnCdp(cdp, bound, signal, { onNavigate })
            if (sw.reason === 'aborted' || isAborted()) return { ok: false, reason: 'aborted' }
            if (sw.ok) {
              slot.activeConvKey = convKey
              useNewChat = false
              switchedBack = true
              await ensureDomHelpersOnCdp(slot, cdp)
              log(`[doubao-cdp] 已切回该 DSH 会话此前对应的豆包会话（${sw.via}）：${bound.url || bound.title}`)
            }
          }
        }
        if (useNewChat) {
          slot.activeConvKey = ''
          // 新建 = 回首页 + 切「工作」标签（点侧栏「新对话」会建成对话模式会话，绝不能点）
          const nc = await newChatOnCdp(cdp, signal, log, { onNavigate })
          if (nc.reason === 'aborted' || isAborted()) return { ok: false, reason: 'aborted' }
          if (!nc.ok) {
            log(`[doubao-cdp] 新建会话失败（${nc.reason}），为避免污染已有会话本次不发送`)
            return { ok: false, reason: nc.reason || 'new_chat_failed', target: target.url }
          }
          if (convKey) slot.activeConvKey = convKey
          await ensureDomHelpersOnCdp(slot, cdp)
          log('[doubao-cdp] 已在豆包新建干净工作会话视图（首页 hero）')
        } else {
          // 留在当前会话（含切回绑定会话）：校验工作模式
          const wm = await ensureWorkModeOnCdp(cdp, { log, target })
          if (!wm.ok) return { ok: false, reason: wm.reason || 'work_mode_required', hint: '请在豆包浏览器窗口切到「工作」模式' }
        }
        if (isAborted()) return { ok: false, reason: 'aborted' }

        // 2) 忙闲检查（要离开当前会话前若正忙则先中断；留在原会话则短等）
        let preUi = await readUiState(cdp, slot)
        if (preUi && preUi.loggedIn === false) return { ok: false, reason: 'not_logged_in', streamed }
        let pre = classifyDoubaoState(preUi)
        if (pre.verifyRequired) return { ok: false, reason: 'verify_required', streamed }
        if ((newChat || (convKey && isNewConvOnUi)) && pre.busy && !switchedBack) {
          log(`[doubao-cdp] 发送前检测到豆包正忙（${pre.reason}），先中断当前任务`)
          await abortDoubaoTaskOnCdp(cdp, { log })
          preUi = await readUiState(cdp, slot)
          pre = classifyDoubaoState(preUi)
          if (pre.verifyRequired) return { ok: false, reason: 'verify_required', streamed }
        } else if (pre.busy && busyWaitMs > 0) {
          const waitDeadline = Date.now() + busyWaitMs
          log(`[doubao-cdp] 发送前检测到豆包正忙（${pre.reason}），最多等待 ${Math.round(busyWaitMs / 1000)}s 其自然结束`)
          while (Date.now() < waitDeadline) {
            beat()
            if (!(await sleepAbort(400, signal))) return { ok: false, reason: 'aborted' }
            preUi = await readUiState(cdp, slot)
            pre = classifyDoubaoState(preUi)
            if (pre.verifyRequired) return { ok: false, reason: 'verify_required', streamed }
            if (!pre.busy) break
          }
        }
        if (isAborted()) return { ok: false, reason: 'aborted' }
        if (pre.busy) return { ok: false, reason: 'doubao_busy', busyReason: pre.reason, target: target.url }
        const sendText = String((useNewChat && promptForNew) ? promptForNew : prompt).trim()
        if (!sendText) return { ok: false, reason: 'empty_prompt' }

        // 3) 指定了具体档位时先切界面档位（与外部 list/select 共享 speedMutex，避免下拉菜单互关）
        if (speed && String(speed).trim() && String(speed).trim() !== DOUBAO_WORK_ALIAS) {
          const sw = await speedMutex.withLock(() => selectDoubaoSpeedOnCdp(cdp, speed))
          if (!sw.ok) return { ok: false, reason: sw.reason || 'speed_switch_failed', speedError: sw.message || '', detail: sw }
        }
        if (isAborted()) return { ok: false, reason: 'aborted' }

        // 4) 发送前终检：未忙、输入框清空、给现存助手消息打标记（虚拟列表只渲染可见区）
        const stBeforeType = await readUiState(cdp, slot)
        if (classifyDoubaoState(stBeforeType).verifyRequired) return { ok: false, reason: 'verify_required', streamed }
        if (classifyDoubaoState(stBeforeType).busy) {
          return { ok: false, reason: 'doubao_busy', busyReason: classifyDoubaoState(stBeforeType).reason, target: target.url }
        }
        if ((stBeforeType?.composerLen || 0) > 0) await clearComposer(cdp)
        await cdp.evaluate(`[...document.querySelectorAll('[data-testid="receive_message"], [data-testid="send_message"]')].forEach((n) => n.setAttribute('data-cdp-seen', '1'))`)
        const geo = await cdp.evaluate(COMPOSER_GEO_EXPR)
        if (!geo) return { ok: false, reason: 'composer_not_found', target: target.url }

        // 4.5) 若本轮携带图片/附件，先经 DOM.setFileInputFiles 注入上传控件并等待完成
        if (Array.isArray(files) && files.length > 0) {
          const up = await uploadFilesOnDoubaoCdp(cdp, files, { signal, log })
          if (!up.ok) return { ok: false, reason: up.reason || 'file_upload_failed', target: target.url }
        }

        // 5) 打字 + 回车：优先 JS 聚焦（focus 后验证 activeElement），失败回退坐标点击；多次重试
        let typed = null
        for (let attempt = 0; attempt < 3; attempt++) {
          let focused = false
          try {
            focused = (await cdp.evaluate(COMPOSER_FOCUS_EXPR))?.ok === true
          } catch { focused = false }
          if (!focused) {
            const g = await cdp.evaluate(COMPOSER_GEO_EXPR).catch(() => null)
            if (!g) return { ok: false, reason: 'composer_not_found', target: target.url }
            await clickPoint(cdp, g.x, g.y)
          }
          if (!(await sleepAbort(300, signal))) {
            await clearComposer(cdp)
            return { ok: false, reason: 'aborted' }
          }
          await cdp.send('Input.insertText', { text: sendText })
          if (!(await sleepAbort(400, signal))) {
            await clearComposer(cdp)
            return { ok: false, reason: 'aborted' }
          }
          typed = await readUiState(cdp, slot)
          if (typed && typed.composerLen > 0) break
          await clearComposer(cdp)
          await sleepAbort(400, signal)
        }
        if (!typed || typed.composerLen === 0) return { ok: false, reason: 'input_insert_failed', target: target.url }

        // 回车前清空并布防只读 SSE 旁听器
        sseTap.resetTurn()
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })

        // 6) 发送确认：输入框清空 + 出现新助手消息、进入思考/中断态、或已收到 SSE 文本
        const confirmDeadline = Date.now() + SEND_CONFIRM_TIMEOUT_MS
        let confirmed = false
        while (Date.now() < confirmDeadline) {
          beat()
          if (!(await sleepAbort(250, signal))) {
            await abortDoubaoTaskOnCdp(cdp, { log })
            return { ok: false, reason: 'aborted', streamed }
          }
          if (sseTap.hasText()) {
            confirmed = true
            break
          }
          const st = await readUiState(cdp, slot)
          if (st && st.loggedIn === false) return { ok: false, reason: 'not_logged_in', streamed }
          const cls = classifyDoubaoState(st)
          if (cls.verifyRequired) return { ok: false, reason: 'verify_required', streamed }
          const newRecv = await cdp.evaluate(`[...document.querySelectorAll('[data-testid="receive_message"]')].filter((n) => !n.hasAttribute('data-cdp-seen')).length`).catch(() => 0)
          const newUser = await cdp.evaluate(`[...document.querySelectorAll('[data-testid="send_message"]')].filter((n) => !n.hasAttribute('data-cdp-seen')).length`).catch(() => 0)
          if (st && st.composerLen === 0 && (cls.running || newRecv > 0 || newUser > 0)) {
            confirmed = true
            break
          }
          if (cls.rateLimitText && st && st.composerLen === 0) {
            return { ok: false, reason: 'upstream_rate_limit', detail: cls.rateLimitText, streamed }
          }
        }
        if (!confirmed) {
          log(`[doubao-cdp] 发送后 ${SEND_CONFIRM_TIMEOUT_MS}ms 未出现思考态或新消息，判定消息未被接收`)
          await abortDoubaoTaskOnCdp(cdp, { log })
          return { ok: false, reason: 'send_not_confirmed', target: target.url, streamed }
        }

        // 7) 收敛循环：读最新未标记助手消息正文（保留代码块/换行），叠加 SSE 旁听与早停检测
        const deadline = Date.now() + timeoutMs
        let last = ''
        let stable = 0
        let emptyIdleRounds = 0
        let confirmSince = 0
        let lastConsume = ''
        let lastElapsed = ''
        let curPollMs = POLL_INTERVAL_MS
        while (Date.now() < deadline) {
          if (!(await sleepAbort(curPollMs, signal))) {
            await abortDoubaoTaskOnCdp(cdp, { log })
            return { ok: false, reason: 'aborted', streamed }
          }
          beat()
          if (isAborted()) {
            await abortDoubaoTaskOnCdp(cdp, { log })
            return { ok: false, reason: 'aborted', streamed }
          }
          const ans = (await cdp.evaluate(DOUBAO_READ_ANSWER_EXPR).catch(() => null)) || { found: false, text: '', preVisible: false, actionBar: false, loading: [] }
          if (ans.verifyRequired) {
            log?.('[doubao-cdp] 检测到人工安全验证弹窗，立即退出不介入操作')
            return { ok: false, reason: 'verify_required', streamed, target: target.url }
          }
          if (ans.waitingConfirm) {
            if (!confirmSince) confirmSince = Date.now()
            if (Date.now() - confirmSince >= DOUBAO_CONFIRM_ABORT_MS) {
              log?.('[doubao-cdp] 检测到豆包停在等待确认/审批状态，已中断当前任务并早退，避免干等超时')
              await abortDoubaoTaskOnCdp(cdp, { log })
              return { ok: false, reason: 'waiting_confirmation', streamed, target: target.url }
            }
          } else {
            confirmSince = 0
          }
          const body = normalizeDoubaoAnswerText(ans.text || '')
          const sseRaw = sseTap.hasText() ? normalizeDoubaoAnswerText(sseTap.getText()) : ''
          if (ans.consume) lastConsume = ans.consume
          if (ans.elapsed) lastElapsed = ans.elapsed
          const busyNow = ans.preVisible || (Array.isArray(ans.loading) && ans.loading.length > 0) || ans.waitingConfirm === true
          curPollMs = (busyNow || body || sseRaw) ? POLL_FAST_MS : POLL_INTERVAL_MS
          if (!body && !sseRaw) {
            stable = 0
            if (!busyNow && ans.rateLimitText) {
              return { ok: false, reason: 'upstream_rate_limit', detail: ans.rateLimitText, streamed, target: target.url }
            }
            if (!busyNow) {
              emptyIdleRounds++
              if (emptyIdleRounds >= 20) {
                log('[doubao-cdp] 发送后长时间无正文且已恢复空闲，按未被执行处理')
                await abortDoubaoTaskOnCdp(cdp, { log })
                return { ok: false, reason: 'send_not_confirmed', streamed, target: target.url }
              }
            } else {
              emptyIdleRounds = 0
            }
            continue
          }
          emptyIdleRounds = 0
          // 仅在未收到 SSE 时由 DOM 推进增量（避免 Markdown 格式差异干扰前缀）
          if (!sseRaw && body) emitDelta(body)
          const settledText = body || sseRaw
          if (settledText && settledText === last && !busyNow && ans.actionBar) {
            stable++
            if (stable >= STABLE_ROUNDS) {
              const finalBody = (sseRaw && sseRaw.length >= Math.floor(body.length * 0.85)) ? sseRaw : body
              emitDelta(finalBody)
              if (convKey) {
                slot.activeConvKey = convKey
                const stEnd = await readUiState(cdp, slot)
                await rememberConvBinding(convKey, { title: stEnd?.title || '', url: stEnd?.href || '' }, effModelHome)
              }
              return { ok: true, text: finalBody, streamed, credits: lastConsume, elapsed: lastElapsed, target: target.url }
            }
          } else {
            stable = 0
            last = settledText
          }
        }
        // 超时同样执行中断与清理，防止后台继续生成
        await abortDoubaoTaskOnCdp(cdp, { log }).catch(() => {})
        const sseFallback = sseTap.hasText() ? normalizeDoubaoAnswerText(sseTap.getText()) : ''
        const bestFinal = (sseFallback && sseFallback.length >= Math.floor(last.length * 0.85)) ? sseFallback : last
        if (bestFinal) {
          emitDelta(bestFinal)
          if (convKey) {
            slot.activeConvKey = convKey
            const stEnd = await readUiState(cdp, slot)
            await rememberConvBinding(convKey, { title: stEnd?.title || '', url: stEnd?.href || '' }, effModelHome)
          }
          return { ok: true, text: bestFinal, streamed, credits: lastConsume, elapsed: lastElapsed, target: target.url, truncated: true }
        }
        return { ok: false, reason: 'timeout_no_reply', streamed, target: target.url }
      } catch (e) {
        cdpBroken = true
        throw e
      } finally {
        await sseTap?.stop?.()
        if (cdpBroken || slot.closing) {
          try { slot.cdp?.close?.() } catch { /* ignore */ }
          slot.cdp = null
          slot.helpersInstalled = false
        }
      }
    }, signal)
  } finally {
    slot.pendingCount = Math.max(0, (slot.pendingCount || 1) - 1)
    slot.lastUsedAt = Date.now()
    if (slot.closing && slot.pendingCount === 0) tabSlots.delete(slot.slotKey)
  }
}

// ---------------------------------------------------------------------------
// OpenAI 兼容适配器（复用 cdp-bridge-common.js）
// ---------------------------------------------------------------------------
const MAX_DOUBAO_SYS_CHARS = 2400
const DOUBAO_TEXT_BRIDGE_NOTE = '当前通过纯文本桥接豆包工作模式，你没有 DSH 的本地文件、终端或文档工具；请勿调用自身技能或执行修改，直接用文字回答。'

/** 精简注入豆包的系统提示词（委托 cdp-bridge-common.js）。 */
export function sanitizeDoubaoSystemText (raw) {
  return sanitizeCdpSystemText(raw, { bridgeNote: DOUBAO_TEXT_BRIDGE_NOTE, maxChars: MAX_DOUBAO_SYS_CHARS })
}

/** 计算本轮应发给豆包的文本与是否新建会话：首轮带精简【系统】指令；后续轮次只发增量消息。 */
export function buildDoubaoTurnPrompt (messages, opts = {}) {
  return buildCdpTurnPrompt(messages, { sanitizeSystem: sanitizeDoubaoSystemText, stripAcp: false, ...opts })
}

/** 新建豆包会话时的完整上下文：精简系统规则 + 最近几条用户消息。 */
export function buildDoubaoNewChatPrompt (messages, opts = {}) {
  return buildCdpNewChatPrompt(messages, { sanitizeSystem: sanitizeDoubaoSystemText, stripAcp: false, ...opts })
}

/** 稳定的 DSH 会话标识：显式会话字段 + 首条非空用户消息指纹。 */
export function deriveDoubaoConvKey (messages, payload = {}) {
  return deriveCdpConvKey(messages, payload, { stripAcp: false })
}

/** 识别 DSH 的「生成会话标题」旁路请求，本地生成标题，绝不占用豆包会话。 */
export function detectTitleGeneration (messages) {
  return detectCdpTitleGeneration(messages, { stripAcp: false })
}

function deriveLocalTitle (messages) {
  return deriveCdpLocalTitle(messages, { stripAcp: false })
}

/** 识别强制依赖工具调用的请求（纯问答照常放行）。 */
export function detectUnsupportedToolRequest (payload) {
  return detectUnsupportedCdpToolRequest(payload)
}

/** 轻量本地估算 Token 数（供统计层使用）。 */
export function estimateDoubaoTokens (text) {
  return estimateCdpTokens(text)
}

export const serve = serveDoubaoCdpChat

export async function serveDoubaoCdpChat ({ payload, entry, res, writeJson, signal, touch, log } = {}) {
  const write = typeof writeJson === 'function'
    ? writeJson
    : (r, s, o) => { try { r.writeHead(s, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(o)) } catch {} }
  const safeWrite = (status, body) => {
    if (res?.writableEnded) return
    write(res, status, body)
  }
  const logFn = typeof log === 'function' ? log : (m) => { try { process.stderr.write(String(m) + '\n') } catch { /* ignore */ } }
  const cred = entry?.adapter?.credentials || {}
  const port = Number(cred.port || entry?.adapter?.port || DOUBAO_CDP_DEFAULT_PORT)
  const modelHome = String(entry?.adapter?.modelHome || cred.modelHome || '').trim()
  const modelName = String(payload?.model || entry?.name || 'doubao-cdp')
  if (detectTitleGeneration(payload?.messages)) {
    if (signal?.aborted || res?.writableEnded) return
    return writeChatTextResponse(res, write, modelName, payload?.stream, deriveLocalTitle(payload?.messages))
  }
  const emulateTools = entry?.adapter?.emulateTools === true
  const wantHeadless = entry?.adapter?.headless === true
  const toolCheck = validateEmulatedToolRequest(payload, { emulateTools })
  if (toolCheck.unsupported) {
    return safeWrite(400, {
      error: {
        message: `豆包 CDP 通道仅支持纯文本对话，不支持工具调用请求（${toolCheck.reason}）。请在双模型编排或 smart/* 路由中改用支持工具调用的 API / 直连模型。`,
        type: 'invalid_request_error',
        code: 'tools_not_supported',
      },
    })
  }
  const hasActiveTools = emulateTools && payload?.tool_choice !== 'none' && (
    (toolCheck.normTools?.length || 0) > 0 ||
    (Array.isArray(payload?.messages) && payload.messages.some((m) => m?.role === 'tool' || (m?.role === 'assistant' && Array.isArray(m?.tool_calls) && m.tool_calls.length > 0)))
  )
  const promptOpts = hasActiveTools ? { emulateTools: true, tools: payload?.tools, toolChoice: payload?.tool_choice } : {}

  let attachments = []
  try {
    attachments = extractDoubaoTurnAttachments(payload?.messages)
  } catch (e) {
    return safeWrite(400, { error: { message: safeErr(e), type: 'invalid_request_error', code: e?.code || 'invalid_attachment' } })
  }

  let { prompt } = buildDoubaoTurnPrompt(payload?.messages, promptOpts)
  let promptForNew = buildDoubaoNewChatPrompt(payload?.messages, promptOpts)
  if (!prompt && attachments.length > 0) {
    prompt = '请查看并分析上传的图片/附件。'
    promptForNew = promptForNew || prompt
  }
  const convKey = deriveDoubaoConvKey(payload?.messages, payload)
  if (!prompt) return write(res, 400, { error: { message: '空消息', type: 'invalid_request_error' } })
  if (signal?.aborted) return write(res, 499, { error: { message: 'aborted', type: 'aborted' } })

  let staged = { dir: '', files: [], cleanup: () => {} }
  if (attachments.length > 0) {
    try {
      staged = await stageDoubaoAttachments(attachments, { fetchImpl: entry?.adapter?.fetchAttachment || fetch })
    } catch (e) {
      return safeWrite(400, { error: { message: safeErr(e), type: 'invalid_request_error', code: e?.code || 'invalid_attachment' } })
    }
  }

  let wantSpeed = String(payload?.model || '').trim()
  if (wantSpeed.startsWith('doubao-cdp/')) wantSpeed = wantSpeed.slice('doubao-cdp/'.length)
  const channelAlias = String(entry?.name || 'doubao-cdp')
  if (wantSpeed === channelAlias || wantSpeed === 'doubao-cdp' || wantSpeed === DOUBAO_WORK_ALIAS) wantSpeed = ''
  const sse = payload?.stream === true ? makeChatSseWriter(res, modelName) : null
  const deltaFilter = (sse && hasActiveTools)
    ? createToolAwareDeltaFilter((cleanPiece) => { try { touch?.() } catch { /* ignore */ } sse.writeDelta(cleanPiece) })
    : null
  let result
  try {
    result = await sendDoubaoPrompt({
      prompt,
      promptForNew,
      convKey,
      speed: wantSpeed,
      modelHome,
      port,
      headless: wantHeadless,
      files: staged.files,
      log: logFn,
      launch: entry?.adapter?.autoLaunch === true,
      newChat: false,
      signal,
      touch,
      onDelta: sse
        ? (deltaFilter ? (_piece, fullBody) => deltaFilter.push(fullBody) : (piece) => { try { touch?.() } catch { /* ignore */ } sse.writeDelta(piece) })
        : undefined,
    })
  } catch (e) {
    if (sse?.started) { sse.abort(); return }
    if (e?.name === 'AbortError' || signal?.aborted) {
      return safeWrite(499, { error: { message: '请求已取消（已在豆包中中断生成）', type: 'aborted' } })
    }
    return safeWrite(502, { error: { message: `豆包 CDP 桥失败：${safeErr(e)}`, type: 'upstream_error' } })
  } finally {
    staged.cleanup()
  }
  if (!result.ok && (result.reason === 'aborted' || signal?.aborted)) {
    if (sse?.started) { sse.abort(); return }
    return safeWrite(499, { error: { message: '请求已取消（已在豆包中中断生成）', type: 'aborted' } })
  }
  if (!result.ok) {
    if (sse?.started) { sse.abort(); return }
    const speedFailReasons = ['speed_not_in_list', 'speed_chip_not_found', 'switch_unconfirmed', 'speed_switch_failed']
    if (speedFailReasons.includes(result.reason)) {
      return safeWrite(400, { error: { message: `切换豆包档位失败：${result.speedError || result.reason}（档位 ${wantSpeed || DOUBAO_WORK_ALIAS}）`, type: 'invalid_request_error', code: result.reason } })
    }
    const headlessHint = wantHeadless ? '（当前为静默无头模式 --headless=new，请在「豆包 → 豆包工作 CDP」点击「切回有头窗口登录/验证」完成后再切回无头模式）' : ''
    if (result.reason === 'verify_required') {
      return safeWrite(503, { error: { message: `豆包页面触发了人工安全验证，已立即停止自动化操作。请在豆包浏览器窗口手动完成验证后重试。${headlessHint}`, type: 'bridge_verify_required', code: result.reason } })
    }
    if (result.reason === 'waiting_confirmation') {
      return safeWrite(503, { error: { message: '豆包停在「等待确认 / 等待审批」状态，已主动中断避免干等超时。请调整豆包模式或换用支持工具调用的 API / 直连模型。', type: 'bridge_waiting_confirmation', code: result.reason } })
    }
    if (result.reason === 'upstream_rate_limit') {
      return safeWrite(429, { error: { message: `豆包提示限流或额度不足（${result.detail || '请检查账号额度'}）。`, type: 'rate_limit_error', code: result.reason } })
    }
    if (result.reason === 'file_input_not_found') {
      return safeWrite(503, { error: { message: '未找到豆包页面文件上传控件，无法注入图片或附件。请确认停留在「工作」模式页面后重试。', type: 'bridge_upload_unavailable', code: result.reason } })
    }
    if (result.reason === 'doubao_busy') {
      return safeWrite(503, { error: { message: '豆包当前正忙（仍有任务在生成）。为避免新消息被排入等待队列，本次未提交；请稍后重试，或先在豆包中中断当前任务。', type: 'bridge_busy', code: result.reason } })
    }
    if (result.reason === 'send_not_confirmed') {
      return safeWrite(503, { error: { message: '消息已输入豆包但未被界面接收执行（未出现思考态或新消息），已停止等待并清理输入框；请检查豆包页面状态后重试。', type: 'upstream_error', code: result.reason } })
    }
    if (result.reason === 'new_chat_failed' || result.reason === 'new_chat_button_not_found') {
      return safeWrite(503, { error: { message: `未能为本次新对话在豆包中创建新会话（${result.reason}）。为避免污染旧会话，本次未发送，请重试或在豆包侧栏手动点击「新对话」后再试。`, type: 'bridge_new_chat_failed', code: result.reason } })
    }
    if (result.reason === 'not_logged_in') {
      return safeWrite(503, { error: { message: `豆包浏览器窗口尚未登录，请打开窗口完成登录后重试。${headlessHint}`, type: 'bridge_not_logged_in', code: result.reason } })
    }
    if (result.reason === 'work_mode_required' || result.reason === 'work_mode_switch_failed' || result.reason === 'work_tab_not_found') {
      return safeWrite(503, { error: { message: '豆包页面不在「工作」模式，请在豆包浏览器窗口切到「工作」标签后重试。', type: 'bridge_work_mode_required', code: result.reason } })
    }
    if (result.reason === 'timeout_no_reply') {
      return safeWrite(504, { error: { message: `豆包在 ${Math.round((entry?.adapter?.timeoutMs || DOUBAO_CDP_TIMEOUT_MS) / 1000)}s 内未产出回复，已中断并清理。可稍后重试。`, type: 'bridge_timeout', code: result.reason } })
    }
    const bridgeReasonText = {
      browser_exe_not_found: '未找到可用的 Chrome / Edge 浏览器',
      cdp_not_ready: '浏览器启动后调试端口未就绪',
    }
    const hint = result.hint ? `（${result.hint}）` : ''
    return safeWrite(503, { error: { message: `豆包 CDP 桥不可用：${bridgeReasonText[result.reason] || result.reason}${hint}`, type: 'bridge_unavailable' } })
  }
  if (signal?.aborted || res?.writableEnded) {
    if (sse?.started) sse.abort()
    return
  }
  const promptTokens = estimateDoubaoTokens(prompt)
  const completionTokens = estimateDoubaoTokens(result.text)
  const creditsNum = parseDoubaoCreditsNum(result.credits)
  const asciiElapsed = formatAsciiElapsed(result.elapsed)
  const extraHeaders = {}
  if (creditsNum !== null) extraHeaders['X-Dmp-Doubao-Credits'] = String(creditsNum)
  if (asciiElapsed) extraHeaders['X-Dmp-Doubao-Elapsed'] = asciiElapsed
  const doubaoMeta = (creditsNum !== null || result.elapsed)
    ? {
        ...(creditsNum !== null ? { credits: creditsNum } : {}),
        ...(result.elapsed ? { elapsed: String(result.elapsed).slice(0, 40) } : {}),
      }
    : null
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    ...(doubaoMeta ? { doubao_meta: doubaoMeta } : {}),
  }
  const parsedTools = hasActiveTools ? parseEmulatedToolCalls(result.text, toolCheck.allowedNames) : { toolCalls: [], content: String(result.text || '') }
  const hasCalls = parsedTools.toolCalls.length > 0
  const finishReason = result.truncated ? 'length' : null
  if (sse) {
    const finalText = hasCalls ? parsedTools.content : String(result.text || '')
    const already = deltaFilter ? deltaFilter.getStreamedContent() : String(result.streamed || '')
    const remaining = computeStreamRemaining(finalText, already)
    sse.finish({ remaining, toolCalls: hasCalls ? parsedTools.toolCalls : null, usage, extraHeaders, finishReason })
    return
  }
  return writeChatTextResponse(res, write, modelName, false, hasCalls ? parsedTools.content : result.text, usage, extraHeaders, hasCalls ? parsedTools.toolCalls : null, finishReason)
}

// ---------------------------------------------------------------------------
// 状态查询 / 一键拉起（供供应商中心按钮使用）
// ---------------------------------------------------------------------------
export async function doubaoCdpStatus ({ port, modelHome } = {}) {
  const p = Number(port || process.env.DOUBAO_CDP_PORT || DOUBAO_CDP_DEFAULT_PORT)
  const mHome = modelHome || defaultModelHome()
  const isolated = isIsolatedModelHome(mHome)
  let cfg = {}
  try { cfg = JSON.parse(readFileSync(join(mHome, 'config.json'), 'utf8')) || {} } catch { cfg = {} }
  let target = null
  let ver = { ok: false, headless: false }
  if (!isolated || process.env.DOUBAO_CDP_FORCE === '1') {
    try { target = pickDoubaoTarget(await cdpList(p, 700)) } catch { target = null }
    if (target) ver = await cdpVersionOnPort(p, 700)
  }
  const cached = readCachedDoubaoModels(mHome)
  let live = null
  if (target && !isolated) {
    let cdp = null
    try {
      cdp = connectCdp(cdpTargetWsUrl(target, p))
      await cdp.ready
      const st = await cdp.evaluate(DOUBAO_UI_STATE_EXPR)
      live = st ? {
        loggedIn: st.loggedIn,
        workTabActive: st.workTabActive,
        speedChip: st.speedChip,
        title: st.title,
        busy: classifyDoubaoState(st).busy,
        busyReason: classifyDoubaoState(st).reason,
      } : null
    } catch { live = null } finally {
      try { cdp?.close?.() } catch { /* ignore */ }
    }
  }
  return {
    port: p,
    running: !!target,
    sandboxed: isolated,
    headless: cfg.doubaoCdpHeadless === true,
    headlessRunning: Boolean(ver?.headless),
    emulateTools: cfg.doubaoCdpEmulateTools !== false,
    url: target ? target.url : '',
    browserExe: detectBrowserExe() || '',
    profile: process.env.DOUBAO_CDP_PROFILE || defaultDoubaoProfileDir(),
    models: cached.models,
    current: cached.current,
    modelsUpdatedAt: cached.updatedAt,
    live,
  }
}

export async function openDoubaoCdp ({ port, headless = false, relaunch = false, timeoutMs = 60000 } = {}) {
  const p = Number(port || process.env.DOUBAO_CDP_PORT || DOUBAO_CDP_DEFAULT_PORT)
  if (!isValidCdpPort(p)) return { ok: false, port: p, launched: false, reason: 'invalid_cdp_port', hint: 'CDP 端口必须为 1024–65535 的整数' }
  const wantHeadless = Boolean(headless)
  const before = pickDoubaoTarget(await cdpList(p, 700))
  const ver = before ? await cdpVersionOnPort(p, 700) : { ok: false, headless: false }
  if (before) {
    const modeChanged = ver.ok && ver.headless !== wantHeadless
    if (relaunch === true || modeChanged) {
      await closeDoubaoCdpBrowser({ port: p })
    } else {
      return { ok: true, already: true, headless: Boolean(ver.headless), port: p, url: before.url }
    }
  }
  const st = await ensureDoubaoRunning({ port: p, headless: wantHeadless, relaunch: false })
  if (st.ok) return { ok: true, already: false, launched: !!st.launched, headless: wantHeadless, port: p, url: st.target ? st.target.url : '' }
  if (!st.launched) {
    return { ok: false, port: p, launched: false, headless: wantHeadless, reason: st.reason || 'browser_launch_failed', hint: st.hint || '' }
  }
  const deadline = Date.now() + Math.max(0, timeoutMs - 45000)
  while (Date.now() < deadline) {
    await sleep(1200)
    const t = pickDoubaoTarget(await cdpList(p, 700))
    if (t) return { ok: true, already: false, launched: true, headless: wantHeadless, port: p, url: t.url }
  }
  return { ok: false, port: p, launched: true, headless: wantHeadless, reason: st.reason || 'cdp_not_ready', hint: st.hint || '' }
}

// ---------------------------------------------------------------------------
// 条目构建
// ---------------------------------------------------------------------------
const DEFAULT_BRIDGE_MODELS = [
  { raw: DOUBAO_WORK_ALIAS, alias: `doubao-cdp/${DOUBAO_WORK_ALIAS}`, displayName: '豆包工作 · 跟随界面档位', multimodal: true },
]

export async function buildDoubaoCdpEntries (ctx = {}) {
  const disabled = ctx?.disabled instanceof Set ? ctx.disabled : new Set(Array.isArray(ctx?.disabled) ? ctx.disabled : [])
  if (disabled.has('doubao-cdp')) return []
  const port = Number(ctx?.cdpPort || process.env.DOUBAO_CDP_PORT || DOUBAO_CDP_DEFAULT_PORT)
  if (ctx?.enabled === false) return []
  const modelHome = ctx?.modelHome || defaultModelHome()
  let cfg = {}
  try { cfg = JSON.parse(readFileSync(join(modelHome, 'config.json'), 'utf8')) || {} } catch { cfg = {} }
  if (cfg.doubaoCdpEnabled === false) return []

  const isolated = isIsolatedModelHome(modelHome)
  const explicitEnable = ctx?.forceCdp === true || ctx?.cdpEnabled === true || process.env.DOUBAO_CDP_FORCE === '1' || cfg.doubaoCdpEnabled === true
  if (process.env.DOUBAO_CDP_DISABLE === '1' || process.env.DSH_DOUBAO_CDP_DISABLE === '1') return []
  if (process.env.NODE_ENV === 'test' && !(ctx?.forceCdp === true || ctx?.cdpEnabled === true || process.env.DOUBAO_CDP_FORCE === '1')) return []
  if (isolated && !explicitEnable) return []

  const allowHostProbe = !isolated || ctx?.allowHostProbe === true || process.env.DOUBAO_CDP_FORCE === '1'
  const alive = allowHostProbe ? pickDoubaoTarget(await cdpList(port, 800)) : null
  if (!explicitEnable && !alive) return []

  let cached = readCachedDoubaoModels(modelHome)
  if (!cached.models.length && alive) {
    try {
      const live = await listDoubaoSpeeds({ port, modelHome })
      if (live.ok && live.models.length) cached = { current: live.current, models: live.models, updatedAt: new Date().toISOString() }
    } catch { /* ignore */ }
  }

  const modelMeta = {}
  for (const m of cached.models) {
    const num = parseRateMultiplier(m.rate)
    modelMeta[m.name] = {
      name: m.name,
      multimodal: true,
      ...(m.rate ? { creditDisplay: m.rate } : {}),
      ...(num !== null ? { creditMultiplier: num } : {}),
    }
  }
  const emulateTools = cfg.doubaoCdpEmulateTools !== false
  const headless = cfg.doubaoCdpHeadless === true

  const selArr = (cfg.dshModels && Array.isArray(cfg.dshModels['doubao-cdp'])) ? cfg.dshModels['doubao-cdp'] : null
  if (Array.isArray(selArr) && selArr.length === 0) return []
  let models = []
  if (selArr && selArr.length) {
    try {
      if (typeof ctx?.pickChannelModels === 'function') models = (ctx.pickChannelModels('doubao-cdp', '豆包工作') || []).map((m) => ({ ...m, multimodal: true }))
    } catch { models = [] }
    if (!models.length) {
      models = selArr.map((s) => {
        const raw = String(s).startsWith('doubao-cdp/') ? String(s).slice('doubao-cdp/'.length) : String(s)
        return { raw, alias: `doubao-cdp/${raw}`, displayName: `豆包工作 · ${raw}`, multimodal: true }
      })
    }
  } else {
    const selectable = cached.models.filter((m) => m.selectable !== false).map((m) => m.name)
    const raws = [...new Set([DOUBAO_WORK_ALIAS, ...selectable])]
    models = raws.map((raw) => ({
      raw,
      alias: `doubao-cdp/${raw}`,
      displayName: raw === DOUBAO_WORK_ALIAS ? '豆包工作 · 跟随界面档位' : `豆包工作 · ${raw}`,
      multimodal: true,
    }))
  }
  if (!models.length) models = DEFAULT_BRIDGE_MODELS
  return [{
    name: 'doubao-cdp',
    label: '豆包工作 CDP 桥',
    displayPrefix: '豆包工作',
    baseUrl: `http://127.0.0.1:${port}`,
    key: '',
    extraHeaders: {},
    forceStream: false,
    isChannel: true,
    experimental: true,
    models,
    ...(Object.keys(modelMeta).length ? { modelMeta } : {}),
    adapterName: 'doubao-cdp',
    adapter: {
      serve,
      port,
      emulateTools,
      headless,
      modelHome: isolated && !explicitEnable ? '' : modelHome,
      credentials: { port },
    },
  }]
}

export async function buildDoubaoCdpEntry (ctx = {}) {
  const list = await buildDoubaoCdpEntries(ctx)
  return list[0] || null
}
