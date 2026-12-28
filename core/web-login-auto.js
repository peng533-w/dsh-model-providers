// web-login-auto.js — 「自动抓取」：本机受控 Chrome/Edge（CDP）打开登录页，
// 用户在其中登录后，由本进程读取该浏览器的 Cookie 与 localStorage，提取凭据。
// 只在本机运行；不联网上传任何数据。
import { spawn, execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { isPrivateHost } from './net-guard.js'

const sessions = new Map()
const SESSION_TTL = 30 * 60 * 1000

function removeDir (dir) {
  if (!dir) return
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 }) } catch { /* ignore */ }
}

/** 清理之前崩溃/强杀遗留的临时浏览器目录（只清理本模块 p- 前缀且超过 TTL 的目录） */
function sweepStaleProfiles (base) {
  try {
    for (const name of readdirSync(base)) {
      if (!/^p-[0-9a-f]{16}$/.test(name)) continue
      const full = join(base, name)
      const inUse = [...sessions.values()].some((s) => s.profileDir === full)
      if (inUse) continue
      let st
      try { st = statSync(full) } catch { continue }
      if (Date.now() - st.mtimeMs > SESSION_TTL) removeDir(full)
    }
  } catch { /* base 不存在或不可读 */ }
}

let exitHooked = false
function hookProcessExit () {
  if (exitHooked) return
  exitHooked = true
  process.once('exit', () => {
    for (const s of sessions.values()) {
      try { if (s.child && s.child.pid) s.child.kill() } catch { /* ignore */ }
      removeDir(s.profileDir)
    }
    sessions.clear()
  })
}

function candidateBrowsers () {
  const list = []
  const envs = [process.env.DMP_BROWSER, process.env.CHROME_PATH, process.env.EDGE_PATH]
  for (const e of envs) if (e) list.push(e)
  const local = process.env.LOCALAPPDATA || ''
  const pf = process.env.ProgramFiles || 'C:\\Program Files'
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  list.push(
    join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local && join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  )
  return list.filter(Boolean)
}

export function findBrowser () {
  for (const p of candidateBrowsers()) {
    try { if (existsSync(p)) return p } catch { /* ignore */ }
  }
  return ''
}

function sleep (ms) { return new Promise((r) => setTimeout(r, ms)) }

async function waitFor (fn, timeoutMs, stepMs) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > timeoutMs) return null
    await sleep(stepMs || 200)
  }
}

/** 极简 CDP 客户端（基于 Node 内置 WebSocket，含超时与断开清理） */
function connectCdp (wsUrl) {
  return new Promise((resolve, reject) => {
    let ws
    try { ws = new WebSocket(wsUrl) } catch (e) { reject(e); return }
    const pending = new Map()
    let seq = 0
    let opened = false
    let closed = false
    const failAll = (msg) => {
      for (const { rej, t } of pending.values()) {
        clearTimeout(t)
        rej(new Error(msg))
      }
      pending.clear()
    }
    const openTimer = setTimeout(() => {
      if (!opened) {
        closed = true
        try { ws.close() } catch { /* ignore */ }
        reject(new Error('CDP 连接超时'))
      }
    }, 12000)
    ws.onmessage = (ev) => {
      let m
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) } catch { return }
      if (m.id && pending.has(m.id)) {
        const { res, rej, t } = pending.get(m.id)
        clearTimeout(t)
        pending.delete(m.id)
        if (m.error) rej(new Error(m.error.message || 'CDP error'))
        else res(m.result)
      }
    }
    ws.onerror = () => {
      clearTimeout(openTimer)
      failAll('CDP 连接错误')
      if (!opened) reject(new Error('CDP 连接失败'))
    }
    ws.onclose = () => {
      clearTimeout(openTimer)
      closed = true
      failAll('CDP 连接已关闭')
      if (!opened) reject(new Error('CDP 连接被关闭'))
    }
    ws.onopen = () => {
      if (closed) { try { ws.close() } catch { /* ignore */ } return }
      opened = true
      clearTimeout(openTimer)
      resolve({
        send (method, params, timeoutMs = 10000) {
          if (closed) return Promise.reject(new Error('CDP 连接已关闭'))
          return new Promise((res, rej) => {
            const id = ++seq
            const t = setTimeout(() => {
              pending.delete(id)
              rej(new Error(`CDP 指令超时：${method}`))
            }, timeoutMs)
            pending.set(id, { res, rej, t })
            try {
              ws.send(JSON.stringify({ id, method, params: params || {} }))
            } catch (e) {
              clearTimeout(t)
              pending.delete(id)
              rej(e)
            }
          })
        },
        close () {
          closed = true
          failAll('CDP 连接已关闭')
          try { ws.close() } catch { /* ignore */ }
        },
      })
    }
  })
}

async function jsonGet (url) {
  const r = await fetch(url)
  if (!r.ok) throw new Error('HTTP ' + r.status)
  return r.json()
}

function hostOf (url) {
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return '' }
}

function domainMatch (cookieDomain, host) {
  const h = String(host || '').replace(/^\./, '').toLowerCase()
  const d = String(cookieDomain || '').replace(/^\./, '').toLowerCase()
  if (!h || !d) return false
  // 严格单向：Cookie 域必须是当前主机本身或其父域（host-only 语义）
  return h === d || h.endsWith('.' + d)
}

const TOKEN_KEY_RE = /(accesstoken|access_token|authorization|jwt|id_token|token|bearer|pat|secret)/i
// 登录后真正可能用到的 Cookie 名（其余 Cookie 一律不回传给前端，也不写入配置）
const SAFE_COOKIE_NAMES = new Set(['sessionid', 'sessionid_ss', 'sessionid_ads', 'sid', 'sid_tt', 'session', 'session_id', 'sessionid_tt', 'token', 'passport', 'passport_csrf_token', 'accesstoken', 'auth', 'ticket', 'tgt', 'uid_tt', 'uid', 'userid', 's_v_web_id', 'trae_session', 'trae-session', 'wb_session', 'qoder_session', 'officeace_session'])
function isUsableCookieName (name) {
  const n = String(name || '')
  return TOKEN_KEY_RE.test(n) || SAFE_COOKIE_NAMES.has(n.toLowerCase()) || /session|sid|ticket|passport|login|credential|userid|uid/i.test(n)
}

function pickToken (cookieMap, storage) {
  const usable = (v) => typeof v === 'string' && v.length >= 16 && !/^[{[]/.test(v.trim()) && !/\s/.test(v)
  for (const [k, v] of Object.entries(cookieMap || {})) {
    if (TOKEN_KEY_RE.test(k) && usable(v)) return { key: k, value: v }
  }
  for (const [k, v] of Object.entries(storage || {})) {
    if (!usable(v)) continue
    if (TOKEN_KEY_RE.test(k) && v.length >= 20) return { key: k, value: v }
    if (/^eyJ[\w-]+\.[\w-]+/.test(v)) return { key: k, value: v }
  }
  return null
}

function cleanupSession (id) {
  const s = sessions.get(id)
  if (!s) return
  sessions.delete(id)
  try {
    if (process.platform === 'win32' && s.child && s.child.pid) {
      execFile('taskkill', ['/pid', String(s.child.pid), '/T', '/F'], () => { /* ignore */ })
    } else if (s.child) {
      try { s.child.kill('SIGKILL') } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  setTimeout(() => removeDir(s.profileDir), 1200)
}

export async function startBrowserLogin ({ url, label, stateDir, allowedHosts }) {
  const exe = findBrowser()
  if (!exe) {
    const e = new Error('这台电脑上没有找到 Chrome 或 Edge，无法使用自动抓取；请改用「网页登录」手动粘贴。')
    e.code = 'no_browser'
    throw e
  }
  for (const [id, s] of sessions) {
    if (!s.createdAt || Date.now() - s.createdAt > SESSION_TTL) cleanupSession(id)
  }
  const id = randomBytes(8).toString('hex')
  const base = stateDir || join(tmpdir(), 'dmp-weblogin')
  sweepStaleProfiles(base)
  const profileDir = join(base, 'p-' + id)
  try { mkdirSync(profileDir, { recursive: true }) } catch { /* ignore */ }
  const startUrl = String(url || '').trim()
  let parsedStart
  try { parsedStart = new URL(startUrl) } catch { parsedStart = null }
  if (!parsedStart || !/^https?:$/.test(parsedStart.protocol) || isPrivateHost(parsedStart.hostname)) {
    removeDir(profileDir)
    const e = new Error('自动抓取只允许打开公网 http(s) 登录页；本机/内网地址已被拒绝。')
    e.code = 'bad_login_url'
    throw e
  }
  hookProcessExit()
  const args = [
    '--remote-debugging-port=0',
    '--user-data-dir=' + profileDir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--new-window',
    startUrl,
  ]
  const child = spawn(exe, args, { stdio: 'ignore', windowsHide: false, detached: false })
  child.on('error', () => { /* surfaced via timeout */ })
  const portFile = join(profileDir, 'DevToolsActivePort')
  const okFile = await waitFor(() => existsSync(portFile), 20000, 200)
  if (!okFile) {
    try { child.kill() } catch { /* ignore */ }
    removeDir(profileDir)
    const e = new Error('受控浏览器启动超时（未生成调试端口）。可稍后重试，或改用「网页登录」手动粘贴。')
    e.code = 'browser_timeout'
    throw e
  }
  const lines = String(readFileSync(portFile, 'utf8')).split(/\r?\n/)
  const port = Number(lines[0])
  if (!port) {
    try { child.kill() } catch { /* ignore */ }
    removeDir(profileDir)
    const e = new Error('受控浏览器未返回有效调试端口。')
    e.code = 'browser_no_port'
    throw e
  }
  const allow = Array.isArray(allowedHosts) ? allowedHosts.map((h) => String(h || '').toLowerCase()).filter((h) => h && !isPrivateHost(h)) : []
  const session = { id, port, child, profileDir, url: startUrl, host: hostOf(startUrl), allowedHosts: allow, label: String(label || ''), createdAt: Date.now() }
  sessions.set(id, session)
  return { id, port, browser: exe, url: startUrl }
}

export async function captureBrowserLogin (id) {
  const s = sessions.get(id)
  if (!s) {
    const e = new Error('登录会话已失效，请重新点「自动抓取」。')
    e.code = 'session_expired'
    throw e
  }
  // 找到页面目标（优先与登录域同名、已导航到 http(s) 的标签页；跳过空白的初始窗口）
  let targets = []
  const loadTargets = async () => {
    try {
      targets = await jsonGet('http://127.0.0.1:' + s.port + '/json/list')
    } catch (e) {
      throw Object.assign(new Error('读不到受控浏览器页面（可能已被关闭）。'), { code: 'browser_gone' })
    }
    return targets
  }
  const pageList = () => (Array.isArray(targets) ? targets : []).filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl)
  await loadTargets()
  // 登录页可能仍在跳转/加载：等最多 8 秒出现 http(s) 页面
  if (!pageList().some((t) => /^https?:/i.test(t.url || ''))) {
    await waitFor(async () => { await loadTargets(); return pageList().some((t) => /^https?:/i.test(t.url || '')) }, 8000, 300)
  }
  const pages = pageList()
  if (!pages.length) throw Object.assign(new Error('受控浏览器里没有可读取的页面。'), { code: 'no_page' })
  // 只读取属于登录域（或该渠道显式声明的官方 SSO 域）且已加载 http(s) 的标签页
  const effectiveHost = s.host || hostOf((pages.find((t) => /^https?:/i.test(t.url || '')) || {}).url || '')
  const scopeHosts = [effectiveHost, ...(s.allowedHosts || [])].filter(Boolean)
  const inScope = (candidate) => scopeHosts.some((h) => domainMatch(candidate, h))
  const ordered = scopeHosts.length
    ? pages.filter((t) => /^https?:/i.test(t.url || '') && inScope(hostOf(t.url)))
    : []
  if (!effectiveHost) {
    throw Object.assign(new Error('无法确定要读取的登录域，请重新从「自动抓取」打开官方登录页。'), { code: 'unknown_host' })
  }
  if (!ordered.length) {
    throw Object.assign(new Error('受控浏览器里没有打开登录域 ' + effectiveHost + ' 的页面；请先在弹出的窗口里完成登录页加载，再回来点「抓取凭据」。'), { code: 'no_page' })
  }
  let cookies = []
  let storage = {}
  let currentUrl = ''
  for (const p of ordered) {
    let cdp
    try { cdp = await connectCdp(p.webSocketDebuggerUrl) } catch { continue }
    try {
      try { await cdp.send('Network.enable') } catch { /* ignore */ }
      try {
        const r = await cdp.send('Network.getAllCookies')
        if (Array.isArray(r && r.cookies)) {
          const seen = new Set(cookies.map((c) => c.name + '@' + c.domain + '@' + c.path))
          for (const c of r.cookies) {
            const k = c.name + '@' + c.domain + '@' + c.path
            if (!seen.has(k)) { seen.add(k); cookies.push(c) }
          }
        }
      } catch { /* ignore */ }
      try {
        const r = await cdp.send('Runtime.evaluate', {
          expression: '(()=>{var o={};try{for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);o[k]=localStorage.getItem(k)}}catch(e){}return JSON.stringify(o)})()',
          returnByValue: true,
        })
        const v = r && r.result && r.result.value
        if (v) Object.assign(storage, JSON.parse(v))
      } catch { /* ignore */ }
      try {
        const ru = await cdp.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true })
        const u = ru && ru.result && ru.result.value
        if (u && !currentUrl && /^https?:/i.test(u)) currentUrl = u
      } catch { /* ignore */ }
    } finally {
      try { cdp.close() } catch { /* ignore */ }
    }
    if (cookies.length && currentUrl) break
  }
  const host = effectiveHost
  const mine = cookies.filter((c) => inScope(c.domain))
  // 只回传「登录凭据可能用到」的 Cookie（token 型或已知会话名），其余站点 Cookie 不离开本进程
  const exposed = mine.filter((c) => isUsableCookieName(c.name))
  const cookieMap = {}
  for (const c of exposed) cookieMap[c.name] = c.value
  const cookieHeader = exposed.map((c) => c.name + '=' + c.value).join('; ')
  // localStorage 只回传 token 型键名或严格 JWT 格式的短值
  const JWT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
  const storageBrief = {}
  for (const [k, v] of Object.entries(storage)) {
    if (typeof v !== 'string' || v.length > 4000) continue
    if (TOKEN_KEY_RE.test(k) || JWT_RE.test(v.trim())) storageBrief[k] = v
  }
  const token = pickToken(cookieMap, storageBrief)
  return {
    host,
    url: currentUrl,
    cookieHeader,
    cookieNames: exposed.map((c) => c.name),
    cookieMap,
    storageKeys: Object.keys(storageBrief),
    tokenGuess: token ? token.value : '',
    tokenKey: token ? token.key : '',
    totalCookies: mine.length,
    pageUrls: ordered.map((t) => t.url || '(blank)'),
  }
}

export function closeBrowserLogin (id) {
  cleanupSession(id)
  return { closed: true }
}

export function browserLoginAvailable () {
  const exe = findBrowser()
  return { available: !!exe, browser: exe }
}
