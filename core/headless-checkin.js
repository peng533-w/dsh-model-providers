// core/headless-checkin.js — 原创无头浏览器签到执行器（仅使用本机已安装的 Chrome/Edge/Chromium）
//
// 安全与合规约束：
//   · 使用常规浏览器 User-Agent，绝不伪造官方客户端标识；
//   · 遇人机验证/滑块/验证码立即中止，返回 needs_verification；
//   · 遇「仅支持客户端参与」提示立即中止，返回 client_required；
//   · 每次执行创建一次性临时 --user-data-dir，结束后在 finally 中彻底清理。
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { spawn, execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectCdpSocket } from './providers/cdp-bridge-common.js'

export function findHeadlessBrowser () {
  const override = String(process.env.DMP_CHROME_PATH || '').trim()
  if (override && existsSync(override)) return override
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/microsoft-edge',
        ]
  for (const p of candidates) {
    if (p && existsSync(p)) return p
  }
  return ''
}

function isAllowedDoubaoUrl (rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim())
    if (u.protocol !== 'https:' || u.username || u.password) return false
    const h = u.hostname.toLowerCase()
    return h === 'doubao.com' || h.endsWith('.doubao.com')
  } catch {
    return false
  }
}

export function parseCookieHeader (cookieHeader, defaultUrl) {
  if (!isAllowedDoubaoUrl(defaultUrl)) return []
  const domain = '.doubao.com'
  const secure = true
  const out = []
  const raw = String(cookieHeader || '').trim().replace(/^cookie:\s*/i, '').trim()
  if (!raw) return out
  // 兼容用户只粘贴了裸 sessionid（如 32 位十六进制值，无 "sessionid=" 前缀）
  if (!raw.includes('=') && /^[A-Za-z0-9_.-]{16,}$/.test(raw)) {
    out.push({ name: 'sessionid', value: raw, ...(domain ? { domain } : {}), path: '/', secure })
    return out
  }
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (!name || !value) continue
    out.push({ name, value, ...(domain ? { domain } : {}), path: '/', secure })
  }
  return out
}

const MAX_DEVTOOLS_BUF = 8 * 1024 * 1024

async function waitForDevTools (proc, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = ''
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      proc.stderr?.off?.('data', onData)
      proc.stdout?.off?.('data', onData)
      proc.off?.('exit', onExit)
      proc.off?.('error', onError)
    }
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        cleanup()
        reject(new Error('无头浏览器启动超时'))
      }
    }, timeoutMs)
    const onData = (chunk) => {
      if (settled) return
      buf += String(chunk || '')
      if (buf.length > MAX_DEVTOOLS_BUF) buf = buf.slice(-MAX_DEVTOOLS_BUF)
      const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/[^\s]+)/.exec(buf)
      if (m) {
        settled = true
        cleanup()
        resolve(m[1])
      }
    }
    const onExit = (code) => {
      if (!settled) {
        settled = true
        cleanup()
        reject(new Error(`无头浏览器提前退出（code=${code ?? 'unknown'}）`))
      }
    }
    const onError = (err) => {
      if (!settled) {
        settled = true
        cleanup()
        reject(err)
      }
    }
    proc.stderr?.on('data', onData)
    proc.stdout?.on('data', onData)
    proc.once('exit', onExit)
    proc.once('error', onError)
  })
}

async function createCdpClient (wsUrl) {
  const cdp = connectCdpSocket(wsUrl, { readyTimeoutMs: 10000 })
  await cdp.ready
  return {
    async send (method, params = {}, sessionId) {
      const msg = await cdp.send(method, params, 15000, sessionId || '')
      if (msg?.error) throw new Error(msg.error.message || JSON.stringify(msg.error))
      return msg?.result
    },
    close () {
      cdp.close()
    },
  }
}

function sleep (ms) {
  return new Promise((r) => setTimeout(r, ms))
}

export function classifyDoubaoCheckinSnapshot (snap) {
  const text = String(snap?.text || '')
  const hasCaptcha = !!(snap?.hasCaptcha || /人机验证|请完成验证|滑块|captcha|安全验证|verify you are human/i.test(text))
  if (hasCaptcha) {
    return { state: 'needs_verification', amount: 0, message: '官方活动页触发人机验证，已停止自动操作，请在浏览器手动完成。' }
  }
  if (/仅支持在豆包电脑版参与|请在豆包电脑版|下载豆包电脑版/i.test(text)) {
    return { state: 'client_required', amount: 0, message: '官方活动页限制仅在豆包电脑版参与（本插件不伪造客户端标识）；请点击「打开客户端」完成签到。' }
  }
  if (snap?.clicked) {
    if (/今日已签到|已签到|已完成签到/.test(text)) {
      const m = /(?:获得|领取|签到成功|已签到)[^\d]{0,12}(\d+)/.exec(text) || /\+\s*(\d+)/.exec(text)
      return { state: 'signed', amount: m ? Number(m[1]) || 0 : 0, message: '签到成功（已回查确认今日已签到）' }
    }
    const reward = /(?:获得|领取|签到成功)[^\d]{0,8}(\d+)\s*(?:积分|额度)?/.exec(text)
    if (reward) {
      return { state: 'signed', amount: Number(reward[1]) || 0, message: '签到成功' }
    }
    // 点击后页面未确认「已签到」或奖励文案，禁止误报成功
    return { state: 'failed', amount: 0, message: '已触发签到点击，但活动页未确认到账状态，请在官方页面核对后再决定是否重试。' }
  }
  if (/今日已签到|已签到|已完成签到/.test(text)) {
    const m = /\+\s*(\d+)/.exec(text)
    return { state: 'already', amount: m ? Number(m[1]) || 0 : 0, message: '今日已签到' }
  }
  if (/(立即登录|扫码登录|手机号登录|登录后参与)/.test(text) && !snap?.hasCheckinButton) {
    return { state: 'needs_relogin', amount: 0, message: '豆包登录态已失效，请重新读取或更新 Cookie。' }
  }
  return { state: 'none', amount: 0, message: '活动页未检测到可领取的签到入口' }
}

const CHECKIN_BUTTON_RE_SRC = '^(?:立即签到|每日签到|签到领额度|签到领积分|签到|领取.{0,6}积分)$'

const READ_AND_INSPECT_EXPR = `(() => {
  const text = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 6000);
  const hasCaptcha = !!document.querySelector('iframe[src*="captcha"],iframe[src*="verify"],[class*="captcha"],[id*="captcha"]');
  const re = new RegExp(${JSON.stringify(CHECKIN_BUTTON_RE_SRC)});
  const btns = Array.from(document.querySelectorAll('button, [role="button"], a'));
  const target = btns.find((el) => {
    const t = (el.innerText || el.textContent || '').trim();
    const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    const visible = rect && rect.width >= 4 && rect.height >= 4;
    return !disabled && visible && re.test(t);
  });
  return { text, hasCaptcha, hasCheckinButton: !!target, buttonText: target ? (target.innerText || '').trim() : '' };
})()`

export const LOCATE_CHECKIN_TARGET_EXPR = `(() => {
  const re = new RegExp(${JSON.stringify(CHECKIN_BUTTON_RE_SRC)});
  const btns = Array.from(document.querySelectorAll('button, [role="button"], a'));
  const target = btns.find((el) => {
    const t = (el.innerText || el.textContent || '').trim();
    const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    const visible = rect && rect.width >= 4 && rect.height >= 4;
    return !disabled && visible && re.test(t);
  });
  if (!target) return null;
  try { target.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
  const rect = target.getBoundingClientRect();
  if (!rect || rect.width < 4 || rect.height < 4) return null;
  const x = Math.round(rect.left + rect.width / 2);
  const y = Math.round(rect.top + rect.height / 2);
  const hit = document.elementFromPoint(x, y);
  const hitOk = !!(hit && (hit === target || target.contains(hit) || hit.contains(target)));
  return { x, y, width: rect.width, height: rect.height, hitOk, buttonText: (target.innerText || '').trim() };
})()`

/** 通过 CDP 原生指针事件点击目标坐标（生成受信任的浏览器用户事件）。 */
export async function dispatchNativeClick (cdp, sessionId, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 }, sessionId)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 }, sessionId)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 }, sessionId)
}

export async function runHeadlessDoubaoCheckin ({
  cookie,
  url = 'https://www.doubao.com/pc/agent-explore',
  timeoutMs = 28000,
  waitMs = 3000,
} = {}) {
  if (!isAllowedDoubaoUrl(url)) {
    return { state: 'failed', amount: 0, message: '拒绝向非 doubao.com HTTPS 地址注入 Cookie 或导航。' }
  }
  const browser = findHeadlessBrowser()
  if (!browser) {
    return { state: 'failed', amount: 0, message: '未检测到本机 Chrome / Edge / Chromium，无法启动无头浏览器签到。' }
  }
  const cookies = parseCookieHeader(cookie, url)
  if (!cookies.length) {
    return { state: 'skipped', amount: 0, message: '未提供有效的豆包 Cookie。' }
  }
  const profileDir = await mkdtemp(join(tmpdir(), 'dmp-headless-ck-'))
  let proc = null
  let cdp = null
  try {
    proc = spawn(browser, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const wsUrl = await waitForDevTools(proc, Math.min(timeoutMs, 15000))
    cdp = await createCdpClient(wsUrl)
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    await cdp.send('Network.enable', {}, sessionId)
    await cdp.send('Page.enable', {}, sessionId)
    for (const c of cookies) {
      await cdp.send('Network.setCookie', {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
      }, sessionId).catch(() => {})
    }
    await cdp.send('Page.navigate', { url }, sessionId)
    await sleep(Math.max(400, Math.min(waitMs, 6000)))
    const r1 = await cdp.send('Runtime.evaluate', { expression: READ_AND_INSPECT_EXPR, returnByValue: true }, sessionId)
    const snap1 = r1?.result?.value || {}
    const cls1 = classifyDoubaoCheckinSnapshot(snap1)
    if (cls1.state !== 'none') return cls1
    if (!snap1.hasCheckinButton) return cls1
    const locRes = await cdp.send('Runtime.evaluate', { expression: LOCATE_CHECKIN_TARGET_EXPR, returnByValue: true }, sessionId)
    const loc = locRes?.result?.value || null
    if (!loc || !loc.hitOk || !Number.isFinite(loc.x) || !Number.isFinite(loc.y)) {
      return { state: 'failed', amount: 0, message: '检测到签到按钮但坐标被遮挡或不可见，已停止自动点击。' }
    }
    await sleep(250)
    await dispatchNativeClick(cdp, sessionId, loc.x, loc.y)
    await sleep(Math.max(1800, Math.min(waitMs, 4500)))
    const r2 = await cdp.send('Runtime.evaluate', { expression: READ_AND_INSPECT_EXPR, returnByValue: true }, sessionId)
    const snap2 = r2?.result?.value || {}
    return classifyDoubaoCheckinSnapshot({ ...snap2, clicked: true })
  } catch (e) {
    return { state: 'failed', amount: 0, message: '无头浏览器签到失败：' + String(e?.message || e).slice(0, 180) }
  } finally {
    try { if (cdp) cdp.close() } catch { /* ignore */ }
    if (proc && !proc.killed) {
      if (process.platform === 'win32' && proc.pid) {
        try {
          execFileSync('taskkill', ['/T', '/F', '/PID', String(proc.pid)], { timeout: 3000, windowsHide: true, stdio: 'ignore' })
        } catch {
          try { proc.kill() } catch { /* ignore */ }
        }
      } else {
        try { proc.kill() } catch { /* ignore */ }
      }
    }
    await sleep(250)
    await rm(profileDir, { recursive: true, force: true }).catch(() => {})
  }
}
