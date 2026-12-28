// engine-login.js — 引擎类提供商（codex / kimi / xai / meta / claude / antigravity / devin）
// 的直连登录实现：全部走各厂商官方 HTTP 接口，在本机完成设备码/回调授权并直接把凭据
// 落盘到 auth 目录，完全自包含实现。

import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { hostname, platform, arch } from 'node:os'

const HTTP_TIMEOUT = 30000
const DEVICE_POLL_LIMIT_MS = 15 * 60 * 1000

function b64url (buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function pkcePair () {
  const verifier = b64url(randomBytes(48))
  const challenge = b64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

function randomState () {
  return b64url(randomBytes(24))
}

function nowRfc3339 () {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function expiresAt (expiresInSec) {
  const n = Number(expiresInSec) || 0
  if (!n) return ''
  return new Date(Date.now() + n * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function sha256Hex (value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

function jwtClaims (token) {
  try {
    const part = String(token).split('.')[1]
    if (!part) return {}
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const claims = JSON.parse(json)
    return claims && typeof claims === 'object' ? claims : {}
  } catch { return {} }
}

// OpenAI 的 id_token 把账号信息放在 https://api.openai.com/auth 命名空间里
function openaiAuthClaim (claims) {
  if (!claims || typeof claims !== 'object') return {}
  const nested = claims['https://api.openai.com/auth']
  return nested && typeof nested === 'object' ? nested : {}
}

function sanitizeSegment (value, fallback = 'account') {
  const clean = String(value == null ? '' : value).trim()
  if (!clean) return fallback
  const mapped = clean.replace(/[^A-Za-z0-9._@-]/g, '_')
  if (mapped !== clean || mapped.length > 120) return `user-${sha256Hex(clean).slice(0, 16)}`
  return mapped
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function httpJson (url, opts = {}) {
  const { method = 'GET', headers = {}, body, form, timeout = HTTP_TIMEOUT, fetchImpl = fetch } = opts
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeout)
  const init = { method, headers: { ...headers }, signal: ctl.signal, redirect: 'follow' }
  try {
    if (form) {
      init.body = new URLSearchParams(form).toString()
      if (!init.headers['Content-Type']) init.headers['Content-Type'] = 'application/x-www-form-urlencoded'
    } else if (body !== undefined && body !== null) {
      init.body = typeof body === 'string' ? body : JSON.stringify(body)
      if (!init.headers['Content-Type']) init.headers['Content-Type'] = 'application/json'
    }
    const res = await fetchImpl(url, init)
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { /* non-JSON body */ }
    return { ok: res.ok, status: res.status, text, json }
  } finally {
    clearTimeout(timer)
  }
}

async function writeAuthFile (authDir, fileName, payload) {
  await mkdir(authDir, { recursive: true, mode: 0o700 })
  const target = join(authDir, fileName)
  await writeFile(target, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  return target
}

async function writeAuthFileAtomic (targetPath, payload) {
  const tmp = `${targetPath}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, targetPath)
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
}

// 设备码轮询：poll 返回 {done, payload} / {pending} / {slow} / {fatal, error}
async function pollDevice (session, { intervalSec, poll, limitMs = DEVICE_POLL_LIMIT_MS }) {
  const started = Date.now()
  let interval = Math.max(3, Number(intervalSec) || 5)
  while (Date.now() - started < limitMs) {
    if (session.cancelled || session.status !== 'pending') return { aborted: true }
    await sleep(interval * 1000)
    if (session.cancelled || session.status !== 'pending') return { aborted: true }
    let r
    try {
      r = await poll()
    } catch (e) {
      r = { pending: true, error: e }
    }
    if (r && r.done) return r
    if (r && r.slow) { interval += 5; continue }
    if (r && r.fatal) return r
  }
  return { fatal: true, error: '授权等待超时，请重新发起登录' }
}

// ---------------------------------------------------------------- 各提供商实现

const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'

async function startCodex (ctx) {
  const r = await httpJson('https://auth.openai.com/api/accounts/deviceauth/usercode', {
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: { client_id: CODEX_CLIENT_ID },
  })
  const j = r.json || {}
  const deviceAuthId = j.device_auth_id
  const userCode = j.user_code || j.usercode
  if (!r.ok || !deviceAuthId || !userCode) {
    throw new Error(`Codex 设备码申请失败（HTTP ${r.status}）：${String(r.text || '').slice(0, 200)}`)
  }
  ctx.session.url = 'https://auth.openai.com/codex/device'
  ctx.session.userCode = String(userCode)
  ctx.session.needsPaste = false
  ctx.session.instructions = '在浏览器打开上面的地址并输入设备码完成授权，本页会自动完成登录。'

  const result = await pollDevice(ctx.session, {
    intervalSec: j.interval,
    poll: async () => {
      const p = await httpJson('https://auth.openai.com/api/accounts/deviceauth/token', {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: { device_auth_id: deviceAuthId, user_code: userCode },
      })
      if (p.status === 403 || p.status === 404) return { pending: true }
      if (!p.ok || !p.json) return { fatal: true, error: `Codex 设备码轮询失败（HTTP ${p.status}）：${String(p.text || '').slice(0, 200)}` }
      return { done: true, payload: p.json }
    },
  })
  if (result.aborted) return
  if (result.fatal) throw new Error(result.error)

  const { authorization_code: authCode, code_verifier: codeVerifier, code_challenge: codeChallenge } = result.payload
  const exch = await httpJson('https://auth.openai.com/oauth/token', {
    method: 'POST',
    form: {
      grant_type: 'authorization_code',
      client_id: CODEX_CLIENT_ID,
      code: authCode,
      redirect_uri: 'https://auth.openai.com/deviceauth/callback',
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
      ...(codeChallenge && !codeVerifier ? { code_challenge: codeChallenge } : {}),
    },
  })
  if (!exch.ok || !exch.json) throw new Error(`Codex 换取令牌失败（HTTP ${exch.status}）：${String(exch.text || '').slice(0, 200)}`)
  const tok = exch.json
  const claims = jwtClaims(tok.id_token || '')
  const authClaim = openaiAuthClaim(claims)
  const email = String(claims.email || authClaim.email || '').trim()
  const accountId = String(authClaim.chatgpt_account_id || authClaim.account_id || '').trim()
  const planType = String(authClaim.chatgpt_plan_type || claims.chatgpt_plan_type || '').trim()
  const hashAccount = accountId ? sha256Hex(accountId).slice(0, 8) : ''
  const planSeg = planType ? planType.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() : ''
  const fileName = ['codex', hashAccount, email || 'account', planSeg].filter(Boolean).join('-') + '.json'
  const payload = {
    id_token: tok.id_token || '',
    access_token: tok.access_token || '',
    refresh_token: tok.refresh_token || '',
    account_id: accountId,
    last_refresh: nowRfc3339(),
    email,
    type: 'codex',
    expired: expiresAt(tok.expires_in),
  }
  if (planType) payload.plan_type = planType
  const file = await writeAuthFile(ctx.authDir, fileName, payload)
  return { file, account: email || accountId }
}

const KIMI_CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098'

async function startKimi (ctx) {
  const deviceId = randomBytes(16).toString('hex')
  const headers = {
    'X-Msh-Platform': 'CLIProxyAPI',
    'X-Msh-Version': '1.0.0',
    'X-Msh-Device-Name': hostname(),
    'X-Msh-Device-Model': `${platform()} ${arch()}`,
    'X-Msh-Device-Id': deviceId,
  }
  const r = await httpJson('https://auth.kimi.com/api/oauth/device_authorization', {
    method: 'POST',
    headers,
    form: { client_id: KIMI_CLIENT_ID },
  })
  const j = r.json || {}
  if (!r.ok || !j.device_code || !j.user_code) {
    throw new Error(`Kimi 设备码申请失败（HTTP ${r.status}）：${String(r.text || '').slice(0, 200)}`)
  }
  ctx.session.url = j.verification_uri_complete || j.verification_uri || 'https://kimi.moonshot.cn'
  ctx.session.userCode = String(j.user_code)
  ctx.session.needsPaste = false
  ctx.session.instructions = '在浏览器打开上面的地址并确认授权，本页会自动完成登录。'

  const result = await pollDevice(ctx.session, {
    intervalSec: Math.max(5, Number(j.interval) || 5),
    poll: async () => {
      const p = await httpJson('https://auth.kimi.com/api/oauth/token', {
        method: 'POST',
        headers,
        form: {
          client_id: KIMI_CLIENT_ID,
          device_code: j.device_code,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        },
      })
      const pj = p.json || {}
      const err = String(pj.error || '').toLowerCase()
      if (p.ok && pj.access_token) return { done: true, payload: pj }
      if (err === 'authorization_pending') return { pending: true }
      if (err === 'slow_down') return { slow: true }
      if (err === 'expired_token') return { fatal: true, error: '设备码已过期，请重新发起登录' }
      if (err === 'access_denied') return { fatal: true, error: '授权被拒绝' }
      if (!p.ok && !err) return { pending: true }
      return { fatal: true, error: `Kimi 轮询失败：${pj.error_description || pj.error || ('HTTP ' + p.status)}` }
    },
  })
  if (result.aborted) return
  if (result.fatal) throw new Error(result.error)
  const tok = result.payload
  const payload = {
    access_token: tok.access_token || '',
    refresh_token: tok.refresh_token || '',
    token_type: tok.token_type || 'Bearer',
    scope: tok.scope || '',
    device_id: deviceId,
    expired: tok.expires_at ? new Date(Number(tok.expires_at) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z') : expiresAt(tok.expires_in),
    type: 'kimi',
    domain: 'kimi.com',
    base_url: 'https://api.kimi.com/coding',
  }
  const fileName = `kimi-${Date.now()}.json`
  const file = await writeAuthFile(ctx.authDir, fileName, payload)
  return { file, account: 'Kimi 账号' }
}

const XAI_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828'
const XAI_SCOPE = 'openid profile email offline_access grok-cli:access api:access'

async function startXai (ctx) {
  const disc = await httpJson('https://auth.x.ai/.well-known/openid-configuration')
  const dj = disc.json || {}
  const deviceEndpoint = String(dj.device_authorization_endpoint || '')
  const tokenEndpoint = String(dj.token_endpoint || '')
  const safe = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && /(^|\.)x\.ai$/i.test(x.hostname) } catch { return false } }
  if (!disc.ok || !safe(deviceEndpoint) || !safe(tokenEndpoint)) {
    throw new Error('xAI OIDC 发现失败：未能解析官方授权端点')
  }
  const r = await httpJson(deviceEndpoint, {
    method: 'POST',
    form: { client_id: XAI_CLIENT_ID, scope: XAI_SCOPE },
  })
  const j = r.json || {}
  if (!r.ok || !j.device_code || !j.user_code) {
    throw new Error(`xAI 设备码申请失败（HTTP ${r.status}）：${String(r.text || '').slice(0, 200)}`)
  }
  ctx.session.url = j.verification_uri_complete || j.verification_uri || 'https://accounts.x.ai'
  ctx.session.userCode = String(j.user_code)
  ctx.session.needsPaste = false
  ctx.session.instructions = '在浏览器打开上面的地址并确认授权，本页会自动完成登录。'

  const result = await pollDevice(ctx.session, {
    intervalSec: Math.max(5, Number(j.interval) || 5),
    poll: async () => {
      const p = await httpJson(tokenEndpoint, {
        method: 'POST',
        form: {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: j.device_code,
          client_id: XAI_CLIENT_ID,
        },
      })
      const pj = p.json || {}
      const err = String(pj.error || '').toLowerCase()
      if (p.ok && pj.access_token) return { done: true, payload: pj }
      if (err === 'authorization_pending') return { pending: true }
      if (err === 'slow_down') return { slow: true }
      if (err === 'expired_token') return { fatal: true, error: '设备码已过期，请重新发起登录' }
      if (err === 'access_denied') return { fatal: true, error: '授权被拒绝' }
      if (!p.ok && !err) return { pending: true }
      return { fatal: true, error: `xAI 轮询失败：${pj.error_description || pj.error || ('HTTP ' + p.status)}` }
    },
  })
  if (result.aborted) return
  if (result.fatal) throw new Error(result.error)
  const tok = result.payload
  const claims = jwtClaims(tok.id_token || tok.access_token || '')
  const email = String(claims.email || '').trim()
  const sub = String(claims.sub || '').trim()
  const fileName = `xai-${sanitizeSegment(email || sub || String(Date.now()))}.json`
  const payload = {
    type: 'xai',
    access_token: tok.access_token || '',
    refresh_token: tok.refresh_token || '',
    id_token: tok.id_token || '',
    token_type: tok.token_type || 'Bearer',
    expires_in: Number(tok.expires_in) || 0,
    expired: expiresAt(tok.expires_in),
    last_refresh: nowRfc3339(),
    email,
    sub,
    base_url: 'https://api.x.ai/v1',
    redirect_uri: '',
    token_endpoint: tokenEndpoint,
    auth_kind: 'oauth',
  }
  const file = await writeAuthFile(ctx.authDir, fileName, payload)
  return { file, account: email || sub }
}

const META_CLIENT_ID = '1031625952748946'
const META_UA = 'muse-code/1.0.2'

async function startMeta (ctx) {
  const headers = { 'User-Agent': META_UA, Accept: 'application/json' }
  const r = await httpJson('https://auth.meta.com/oidc/device/authorization/', {
    method: 'POST',
    headers,
    form: { client_id: META_CLIENT_ID },
  })
  const j = r.json || {}
  if (!r.ok || !j.device_code || !j.user_code) {
    throw new Error(`Meta 设备码申请失败（HTTP ${r.status}）：${String(r.text || '').slice(0, 200)}`)
  }
  ctx.session.url = j.verification_uri_complete || j.verification_uri || 'https://auth.meta.com'
  ctx.session.userCode = String(j.user_code)
  ctx.session.needsPaste = false
  ctx.session.instructions = '在浏览器打开上面的地址并确认授权，本页会自动完成登录。'

  const result = await pollDevice(ctx.session, {
    intervalSec: Math.max(5, Number(j.interval) || 5),
    poll: async () => {
      const p = await httpJson('https://auth.meta.com/oidc/device/token/', {
        method: 'POST',
        headers,
        form: {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: j.device_code,
          client_id: META_CLIENT_ID,
        },
      })
      const pj = p.json || {}
      const err = String(pj.error || '').toLowerCase()
      if (p.ok && pj.access_token) return { done: true, payload: pj }
      if (err === 'authorization_pending') return { pending: true }
      if (err === 'slow_down') return { slow: true }
      if (err === 'expired_token') return { fatal: true, error: '设备码已过期，请重新发起登录' }
      if (err === 'access_denied') return { fatal: true, error: '授权被拒绝' }
      if (!p.ok && !err) return { pending: true }
      return { fatal: true, error: `Meta 轮询失败：${pj.error_description || pj.error || ('HTTP ' + p.status)}` }
    },
  })
  if (result.aborted) return
  if (result.fatal) throw new Error(result.error)
  const tok = result.payload
  const dcaToken = tok.access_token || ''

  let apiKey = ''
  let email = ''
  let name = ''
  let baseUrl = 'https://api.meta.ai/v1'
  let tierName = ''
  if (dcaToken) {
    const k = await httpJson('https://api.meta.ai/muse-code/key', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dcaToken}`, 'User-Agent': META_UA, Accept: 'application/json' },
      body: { dca_token: dcaToken },
    }).catch(() => null)
    const kj = (k && k.json) || {}
    apiKey = String(kj.api_key || '').trim()
    email = String(kj.user_email || '').trim()
    name = String(kj.user_full_name || '').trim()
    if (kj.base_url) baseUrl = String(kj.base_url).trim()
    tierName = String(kj.subs_tier_name || '').trim()
  }
  const fileName = `meta-${sanitizeSegment(email || jwtClaims(dcaToken).sub || 'oauth')}-${sha256Hex(email || dcaToken).slice(0, 16)}.json`
  const payload = {
    type: 'meta',
    auth_kind: 'oauth',
    access_token: apiKey || dcaToken,
    dca_token: dcaToken,
    api_key: apiKey,
    token_type: tok.token_type || 'Bearer',
    expires_in: Number(tok.expires_in) || 0,
    expired: apiKey ? '' : expiresAt(tok.expires_in),
    dca_expired: expiresAt(tok.expires_in),
    dca_expires_at: tok.expires_at || 0,
    last_refresh: nowRfc3339(),
    base_url: baseUrl,
    email,
    name,
  }
  if (tierName) payload.tier = tierName
  const file = await writeAuthFile(ctx.authDir, fileName, payload)
  return { file, account: email || name || 'Meta 账号' }
}

const CLAUDE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
const CLAUDE_REDIRECT = 'http://localhost:54545/callback'
const CLAUDE_SCOPE = 'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload'
const CLAUDE_AXIOS_HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'Content-Type': 'application/json',
  'User-Agent': 'axios/1.15.2',
  'Accept-Encoding': 'gzip, compress, deflate, br',
  Connection: 'close',
}

async function startClaude (ctx) {
  const { verifier, challenge } = pkcePair()
  const state = randomState()
  ctx.session.pkce = { verifier, state }
  ctx.session.needsPaste = true
  const q = new URLSearchParams({
    code: 'true',
    client_id: CLAUDE_CLIENT_ID,
    response_type: 'code',
    redirect_uri: CLAUDE_REDIRECT,
    scope: CLAUDE_SCOPE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  })
  ctx.session.url = `https://claude.ai/oauth/authorize?${q.toString()}`
  ctx.session.instructions = '打开链接登录并授权；浏览器会跳转到 localhost 回调页（页面打不开也没关系），把地址栏完整链接粘贴到下方提交。'
  return
}

function parseClaudeCode (input) {
  const raw = String(input || '').trim()
  let code = ''
  let state = ''
  try {
    const u = new URL(raw)
    code = u.searchParams.get('code') || ''
    state = u.searchParams.get('state') || ''
  } catch { /* not a URL: may be "code#state" */ }
  if (!code && raw) {
    const hash = raw.indexOf('#')
    if (hash >= 0) { code = raw.slice(0, hash); state = raw.slice(hash + 1) } else code = raw
  }
  return { code: decodeURIComponent(code || ''), state: decodeURIComponent(state || '') }
}

async function submitClaude (ctx, input) {
  const { code, state } = parseClaudeCode(input)
  const keep = ctx.session.pkce || {}
  if (!code) throw new Error('未能从提交内容中解析出授权 code')
  if (keep.state && state && state !== keep.state) throw new Error('state 校验失败，请重新发起登录')
  const exch = await httpJson('https://platform.claude.com/v1/oauth/token', {
    method: 'POST',
    headers: { ...CLAUDE_AXIOS_HEADERS },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      code,
      redirect_uri: CLAUDE_REDIRECT,
      client_id: CLAUDE_CLIENT_ID,
      code_verifier: keep.verifier || '',
      state: state || keep.state || '',
    }),
  })
  if (!exch.ok || !exch.json) throw new Error(`Claude 换取令牌失败（HTTP ${exch.status}）：${String(exch.text || '').slice(0, 300)}`)
  const tok = exch.json
  let email = String(tok.account?.email_address || '').trim()
  let accountUuid = String(tok.account?.uuid || '').trim()
  let orgUuid = String(tok.organization?.uuid || '').trim()
  let orgName = String(tok.organization?.name || '').trim()
  const profile = await httpJson('https://api.anthropic.com/api/oauth/profile', {
    headers: { ...CLAUDE_AXIOS_HEADERS, Authorization: `Bearer ${tok.access_token}` },
  }).catch(() => null)
  const pj = (profile && profile.json) || {}
  if (pj.account) {
    email = String(pj.account.email || pj.account.email_address || email).trim()
    accountUuid = String(pj.account.uuid || accountUuid).trim()
  }
  if (pj.organization) {
    orgUuid = String(pj.organization.uuid || orgUuid).trim()
    orgName = String(pj.organization.name || orgName).trim()
  }
  const identity = orgUuid || accountUuid
  const hash = identity ? sha256Hex(identity).slice(0, 8) : ''
  const fileName = hash ? `claude-${hash}-${email || 'account'}.json` : `claude-${email || 'account'}.json`
  const payload = {
    id_token: tok.id_token || '',
    access_token: tok.access_token || '',
    refresh_token: tok.refresh_token || '',
    last_refresh: nowRfc3339(),
    email,
    type: 'claude',
    expired: expiresAt(tok.expires_in),
  }
  if (accountUuid) payload.account_uuid = accountUuid
  if (orgUuid) payload.organization_uuid = orgUuid
  if (orgName) payload.organization_name = orgName
  const file = await writeAuthFile(ctx.authDir, fileName, payload)
  return { file, account: email || identity }
}

const AG_CLIENT_ID = String(process.env.DMP_AG_CLIENT_ID || '').trim()
const AG_CLIENT_SECRET = String(process.env.DMP_AG_CLIENT_SECRET || '').trim()
function requireAgOAuth () {
  if (!AG_CLIENT_ID || !AG_CLIENT_SECRET) {
    throw new Error('缺少 Antigravity OAuth 客户端凭据：请先设置环境变量 DMP_AG_CLIENT_ID 与 DMP_AG_CLIENT_SECRET')
  }
}
const AG_REDIRECT = 'http://localhost:51121/oauth-callback'
const AG_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
]
const AG_UA = 'antigravity/hub/2.9.1 darwin/arm64'
const AG_ONBOARD_UA = `${AG_UA} google-api-nodejs-client/10.3.0`

async function startAntigravity (ctx) {
  requireAgOAuth()
  const state = randomState()
  ctx.session.pkce = { state }
  ctx.session.needsPaste = true
  const q = new URLSearchParams({
    access_type: 'offline',
    client_id: AG_CLIENT_ID,
    prompt: 'consent',
    redirect_uri: AG_REDIRECT,
    response_type: 'code',
    scope: AG_SCOPES.join(' '),
    state,
  })
  ctx.session.url = `https://accounts.google.com/o/oauth2/v2/auth?${q.toString()}`
  ctx.session.instructions = '打开链接用 Google 账号授权；跳转到 localhost:51121 回调页打不开没关系，把地址栏完整链接粘贴到下方提交。'
  return
}

function extractProject (data) {
  if (!data || typeof data !== 'object') return ''
  for (const key of ['cloudaicompanionProject', 'projectId', 'project']) {
    const v = data[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (v && typeof v === 'object' && typeof v.id === 'string' && v.id.trim()) return v.id.trim()
  }
  return ''
}

function defaultTier (loadResp) {
  const tiers = Array.isArray(loadResp?.allowedTiers) ? loadResp.allowedTiers : []
  for (const t of tiers) {
    if (t && t.isDefault && typeof t.id === 'string' && t.id.trim()) return t.id.trim()
  }
  if (loadResp?.currentTier && typeof loadResp.currentTier.id === 'string' && loadResp.currentTier.id.trim()) return loadResp.currentTier.id.trim()
  return 'free-tier'
}

async function antigravityProject (accessToken) {
  const load = await httpJson('https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: '*/*', 'User-Agent': AG_UA },
    body: { metadata: { ideType: 'ANTIGRAVITY' } },
  })
  if (!load.ok || !load.json) {
    throw new Error(`Antigravity loadCodeAssist 失败（HTTP ${load.status}）：${String(load.text || '').slice(0, 200)}`)
  }
  let projectId = extractProject(load.json)
  if (projectId) return projectId
  const tierId = defaultTier(load.json)
  for (let attempt = 0; attempt < 5; attempt++) {
    const onboard = await httpJson('https://daily-cloudcode-pa.googleapis.com/v1internal:onboardUser', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: '*/*',
        'User-Agent': AG_ONBOARD_UA,
        'X-Goog-Api-Client': 'gl-node/22.21.1',
      },
      body: {
        tier_id: tierId,
        metadata: { ide_type: 'ANTIGRAVITY', ide_version: '2.9.1', ide_name: 'antigravity' },
      },
    })
    if (onboard.ok && onboard.json) {
      if (onboard.json.done === true) {
        const found = extractProject(onboard.json.response || {})
        if (found) return found
        throw new Error('onboardUser 已完成但未返回 project_id')
      }
      await sleep(2000)
      continue
    }
    throw new Error(`Antigravity onboardUser 失败（HTTP ${onboard.status}）：${String(onboard.text || '').slice(0, 200)}`)
  }
  throw new Error('Antigravity 项目发现超时（onboardUser 多次轮询未完成）')
}

async function submitAntigravity (ctx, input) {
  requireAgOAuth()
  const { code, state } = parseClaudeCode(input)
  const keep = ctx.session.pkce || {}
  if (!code) throw new Error('未能从提交内容中解析出授权 code')
  if (keep.state && state && state !== keep.state) throw new Error('state 校验失败，请重新发起登录')
  const exch = await httpJson('https://oauth2.googleapis.com/token', {
    method: 'POST',
    form: {
      code,
      grant_type: 'authorization_code',
      client_id: AG_CLIENT_ID,
      client_secret: AG_CLIENT_SECRET,
      redirect_uri: AG_REDIRECT,
    },
  })
  if (!exch.ok || !exch.json) throw new Error(`Antigravity 换取令牌失败（HTTP ${exch.status}）：${String(exch.text || '').slice(0, 300)}`)
  const tok = exch.json
  const ui = await httpJson('https://www.googleapis.com/oauth2/v2/userinfo?alt=json', {
    headers: { Authorization: `Bearer ${tok.access_token}`, 'User-Agent': AG_UA },
  })
  const email = String((ui.json && ui.json.email) || '').trim()
  if (!email) throw new Error('Antigravity 未能获取账号邮箱')
  const projectId = await antigravityProject(tok.access_token)
  const payload = {
    type: 'antigravity',
    access_token: tok.access_token || '',
    refresh_token: tok.refresh_token || '',
    expires_in: Number(tok.expires_in) || 0,
    timestamp: Date.now(),
    expired: expiresAt(tok.expires_in),
    email,
    project_id: projectId,
  }
  const fileName = `antigravity-${sanitizeSegment(email)}.json`
  const file = await writeAuthFile(ctx.authDir, fileName, payload)
  return { file, account: `${email}（项目 ${projectId}）` }
}

const DEVIN_PREFIX = 'devin-session-token$'

async function startDevin (ctx) {
  const { verifier, challenge } = pkcePair()
  const state = randomState()
  ctx.session.pkce = { verifier, state }
  ctx.session.needsPaste = true
  const q = new URLSearchParams({
    state,
    prompt: 'select_account',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    cli_pkce_marker: '1',
  })
  ctx.session.url = `https://app.devin.ai/auth/cli/continue?${q.toString()}`
  ctx.session.instructions = '打开链接登录 Devin 并授权；把页面给出的授权码（或 devin-session-token 令牌）粘贴到下方提交。'
  return
}

function formatDevinToken (raw) {
  const t = String(raw || '').trim()
  if (!t) return ''
  if (t.startsWith(DEVIN_PREFIX)) return t
  if (t.startsWith('eyJ')) return DEVIN_PREFIX + t
  return t
}

async function submitDevin (ctx, input) {
  const raw = String(input || '').trim()
  if (!raw) throw new Error('请输入授权码或会话令牌')
  let token = ''
  if (raw.startsWith(DEVIN_PREFIX) || raw.startsWith('eyJ')) {
    token = formatDevinToken(raw)
  } else {
    const keep = ctx.session.pkce || {}
    const exch = await httpJson('https://api.devin.ai/auth/cli/token', {
      method: 'POST',
      headers: { Accept: 'application/json' },
      body: { code: raw, code_verifier: keep.verifier || '' },
    })
    if (!exch.ok || !exch.json || !exch.json.token) {
      throw new Error(`Devin 授权码换取令牌失败（HTTP ${exch.status}）：${String(exch.text || '').slice(0, 200)}`)
    }
    token = formatDevinToken(exch.json.token)
  }
  const self = await httpJson('https://api.devin.ai/v3/self', {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  }).catch(() => null)
  const sj = (self && self.json) || {}
  const userName = String(sj.user_name || '').trim()
  const userId = String(sj.user_id || '').trim()
  const orgId = String(sj.org_id || '').trim()
  const identifier = userName || userId || `user-${sha256Hex(token).slice(0, 16)}`
  const fileName = `devin-${sanitizeSegment(identifier)}.json`
  const payload = {
    type: 'devin',
    api_key: token,
    session_token: token,
    user_name: userName,
    user_id: userId,
    org_id: orgId,
    auth_kind: 'oauth',
    base_url: 'https://server.codeium.com',
  }
  const file = await writeAuthFile(ctx.authDir, fileName, payload)
  return { file, account: userName || userId || 'Devin 账号' }
}

// ---------------------------------------------------------------- 对外接口

const FLOWS = {
  codex: { mode: 'device', start: startCodex },
  kimi: { mode: 'device', start: startKimi },
  xai: { mode: 'device', start: startXai },
  meta: { mode: 'device', start: startMeta },
  claude: { mode: 'paste', start: startClaude, submit: submitClaude },
  antigravity: { mode: 'paste', start: startAntigravity, submit: submitAntigravity },
  devin: { mode: 'paste', start: startDevin, submit: submitDevin },
}

export function supportsEngineLogin (sid) {
  return Object.prototype.hasOwnProperty.call(FLOWS, String(sid || ''))
}

export function engineLoginMode (sid) {
  const flow = FLOWS[String(sid || '')]
  return flow ? flow.mode : ''
}

// 启动一次登录会话。session 由调用方创建（含 id/sid/status='pending'），本函数会持续
// 修改它的 status/url/userCode/needsPaste/error/account/file 字段。
export async function startEngineLogin ({ sid, meta, authDir, session }) {
  const key = String(sid || '')
  const flow = FLOWS[key]
  if (!flow) throw new Error(`「${meta?.label || sid}」暂不支持网页授权登录`)
  session.needsPaste = flow.mode === 'paste'
  session.status = 'pending'
  session.startedAt = Date.now()
  session.authDir = authDir
  session.meta = meta

  const ctx = { session, authDir, meta }

  if (flow.mode === 'device') {
    // 设备码：start 内部包含轮询，异步执行，不阻塞 HTTP 请求
    flow.start(ctx)
      .then((r) => {
        if (session.status !== 'pending') return
        session.status = 'ok'
        session.account = (r && r.account) || ''
        session.file = (r && r.file) || ''
      })
      .catch((e) => {
        if (session.status === 'pending') { session.status = 'error'; session.error = e?.message || String(e) }
      })
    // 等待 start 完成到“拿到设备码”这一步，供调用方立即返回 url/userCode
    const deadline = Date.now() + 15000
    while (!session.url && session.status === 'pending' && Date.now() < deadline) await sleep(100)
    if (!session.url && session.status === 'error') throw new Error(session.error || '登录发起失败')
    return { url: session.url || '', userCode: session.userCode || '', needsPaste: false, status: session.status }
  }

  await flow.start(ctx)
  return { url: session.url || '', userCode: session.userCode || '', needsPaste: true, status: 'pending' }
}

// 提交粘贴内容（回调地址 / 授权码 / 令牌）
export async function submitEngineLogin ({ sid, session, input }) {
  const flow = FLOWS[String(sid || '')]
  if (!flow || !flow.submit) throw new Error('该提供商不需要提交回调内容')
  const ctx = { session, authDir: session.authDir, meta: session.meta }
  try {
    const r = await flow.submit(ctx, input)
    session.status = 'ok'
    session.account = r.account || ''
    session.file = r.file || ''
    return { ok: true, status: 'ok', account: session.account }
  } catch (e) {
    session.status = 'error'
    session.error = e?.message || String(e)
    throw e
  }
}

// ---------------------------------------------------------------- 安全自动续期（仅限本插件 auth/ 目录）

export const ENGINE_REFRESH_PROVIDERS = ['codex', 'kimi', 'xai', 'claude', 'antigravity']
const REFRESH_PROVIDER_SET = new Set(ENGINE_REFRESH_PROVIDERS)
const inflightRefresh = new Map()

function parseAuthExpiryMs (doc) {
  if (!doc || typeof doc !== 'object') return 0
  if (doc.expired) {
    const t = Date.parse(String(doc.expired))
    if (Number.isFinite(t) && t > 0) return t
  }
  const ts = Number(doc.timestamp || 0)
  const expIn = Number(doc.expires_in || 0)
  if (ts > 0 && expIn > 0) return ts + expIn * 1000
  return 0
}

function authAccountLabel (doc, fileName) {
  return String(doc?.email || doc?.user_name || doc?.account_id || doc?.sub || doc?.user_id || fileName || '').trim()
}

export async function inspectEngineAuthFiles (authDir) {
  let names = []
  try { names = await readdir(authDir) } catch { return [] }
  const out = []
  const now = Date.now()
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name.startsWith('.') || name.includes('.dmp-secondary-bak') || name.endsWith('.tmp')) continue
    const full = join(authDir, name)
    let doc
    try { doc = JSON.parse(await readFile(full, 'utf8')) } catch { continue }
    if (!doc || typeof doc !== 'object') continue
    const type = String(doc.type || name.split('-')[0] || '').toLowerCase()
    const expMs = parseAuthExpiryMs(doc)
    out.push({
      file: name,
      path: full,
      type,
      account: authAccountLabel(doc, name),
      hasRefreshToken: !!(doc.refresh_token && String(doc.refresh_token).trim()),
      supportsRefresh: REFRESH_PROVIDER_SET.has(type),
      expired: doc.expired || (expMs ? new Date(expMs).toISOString().replace(/\.\d{3}Z$/, 'Z') : ''),
      remainingMs: expMs ? expMs - now : null,
      lastRefresh: doc.last_refresh || '',
    })
  }
  return out
}

async function performEngineRefresh (filePath, doc, { fetchImpl = fetch } = {}) {
  const type = String(doc.type || '').toLowerCase()
  const rt = String(doc.refresh_token || '').trim()
  let res
  if (type === 'codex') {
    res = await httpJson('https://auth.openai.com/oauth/token', {
      method: 'POST',
      fetchImpl,
      form: { grant_type: 'refresh_token', client_id: CODEX_CLIENT_ID, refresh_token: rt },
    })
  } else if (type === 'kimi') {
    res = await httpJson('https://auth.kimi.com/api/oauth/token', {
      method: 'POST',
      fetchImpl,
      headers: {
        'X-Msh-Platform': 'CLIProxyAPI',
        'X-Msh-Version': '1.0.0',
        'X-Msh-Device-Name': hostname(),
        'X-Msh-Device-Model': `${platform()} ${arch()}`,
        'X-Msh-Device-Id': String(doc.device_id || ''),
      },
      form: { grant_type: 'refresh_token', client_id: KIMI_CLIENT_ID, refresh_token: rt },
    })
  } else if (type === 'xai') {
    let tokenEndpoint = String(doc.token_endpoint || '').trim()
    const isXaiHttps = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && /(^|\.)x\.ai$/i.test(x.hostname) } catch { return false } }
    if (!isXaiHttps(tokenEndpoint)) {
      const disc = await httpJson('https://auth.x.ai/.well-known/openid-configuration', { fetchImpl })
      tokenEndpoint = String(disc.json?.token_endpoint || '').trim()
      if (!disc.ok || !isXaiHttps(tokenEndpoint)) {
        return { ok: false, status: 0, error: '未能解析 xAI OIDC token_endpoint', transient: true }
      }
    }
    res = await httpJson(tokenEndpoint, {
      method: 'POST',
      fetchImpl,
      form: { grant_type: 'refresh_token', client_id: XAI_CLIENT_ID, refresh_token: rt },
    })
  } else if (type === 'claude') {
    res = await httpJson('https://platform.claude.com/v1/oauth/token', {
      method: 'POST',
      fetchImpl,
      headers: { ...CLAUDE_AXIOS_HEADERS },
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: CLAUDE_CLIENT_ID, refresh_token: rt }),
    })
  } else if (type === 'antigravity') {
    if (!AG_CLIENT_ID || !AG_CLIENT_SECRET) {
      return { ok: false, status: 0, error: 'missing DMP_AG_CLIENT_ID / DMP_AG_CLIENT_SECRET' }
    }
    res = await httpJson('https://oauth2.googleapis.com/token', {
      method: 'POST',
      fetchImpl,
      form: { grant_type: 'refresh_token', client_id: AG_CLIENT_ID, client_secret: AG_CLIENT_SECRET, refresh_token: rt },
    })
  } else {
    return { ok: false, status: 0, unsupported: true, error: 'unsupported provider' }
  }

  const j = (res && res.json) || {}
  if (!res.ok || !j.access_token) {
    const errText = [j.error, j.error_description, j.message, res.text].filter(Boolean).join(' ').slice(0, 200)
    const revoked = res.status === 401 || res.status === 403 || /invalid_grant|invalid_token|revoked|expired_token/i.test(errText)
    return { ok: false, status: res.status || 0, error: errText || `HTTP ${res.status}`, revoked, transient: !revoked }
  }
  return { ok: true, tok: j }
}

export async function refreshEngineAuthFile (filePath, { force = false, skewMs = 30 * 60 * 1000, fetchImpl = fetch } = {}) {
  const file = basename(filePath)
  let doc
  try {
    doc = JSON.parse(await readFile(filePath, 'utf8'))
  } catch (e) {
    return { file, type: '', account: file, status: 'transient_error', error: String(e?.message || e), message: '读取凭据文件失败，已保留原文件' }
  }
  const type = String(doc?.type || '').toLowerCase()
  const account = authAccountLabel(doc, file)
  if (!REFRESH_PROVIDER_SET.has(type)) {
    return { file, type, account, status: 'unsupported', message: '该提供商使用长期会话/密钥，无需 OAuth 续期' }
  }
  if (!doc.refresh_token || !String(doc.refresh_token).trim()) {
    return { file, type, account, status: 'no_refresh_token', message: '凭据不含 refresh_token，到期后需重新登录' }
  }
  const expMs = parseAuthExpiryMs(doc)
  if (!force && expMs > 0 && expMs - Date.now() > skewMs) {
    return { file, type, account, status: 'fresh', expired: doc.expired || '', remainingMs: expMs - Date.now(), message: '凭据仍在有效期内' }
  }
  if (inflightRefresh.has(filePath)) return inflightRefresh.get(filePath)
  const task = (async () => {
    try {
      const r = await performEngineRefresh(filePath, doc, { fetchImpl })
      if (!r.ok) {
        if (r.revoked) {
          return { file, type, account, status: 'needs_relogin', error: r.error, message: '刷新令牌已失效，请重新登录' }
        }
        return { file, type, account, status: 'transient_error', error: r.error, message: '网络或上游暂时异常，已保留原凭据' }
      }
      const tok = r.tok
      const newExp = tok.expires_at
        ? new Date(Number(tok.expires_at) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
        : (tok.expires_in ? expiresAt(tok.expires_in) : (doc.expired || ''))
      const updated = {
        ...doc,
        access_token: tok.access_token,
        refresh_token: tok.refresh_token || doc.refresh_token,
        ...(tok.id_token ? { id_token: tok.id_token } : {}),
        ...(tok.expires_in ? { expires_in: Number(tok.expires_in) } : {}),
        ...(newExp ? { expired: newExp } : {}),
        last_refresh: nowRfc3339(),
        ...(type === 'antigravity' ? { timestamp: Date.now() } : {}),
      }
      await writeAuthFileAtomic(filePath, updated)
      return {
        file,
        type,
        account,
        status: 'refreshed',
        expired: updated.expired || '',
        rotated: !!(tok.refresh_token && tok.refresh_token !== doc.refresh_token),
        message: '已自动续期',
      }
    } catch (e) {
      return { file, type, account, status: 'transient_error', error: String(e?.message || e), message: '网络或上游暂时异常，已保留原凭据' }
    } finally {
      inflightRefresh.delete(filePath)
    }
  })()
  inflightRefresh.set(filePath, task)
  return task
}
