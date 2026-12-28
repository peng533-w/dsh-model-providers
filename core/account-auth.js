// Explicit user OAuth for the two published assistant APIs. Never read desktop or web sessions.
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withFileLock, writeJsonAtomic } from './store.js'

const oauth = {
  qwenwork: {
    authorize: 'https://open.qwenwork.cn/oauth2/auth',
    token: 'https://openapi.qwenwork.cn/oapi/v1/oauth2/accessToken',
    required: ['session.session.execute', 'session.session.read'],
    optional: 'session.mode.read',
  },
  doubao: {
    authorize: 'https://accounts.doubao.com/open-apis/authen/v1/authorize',
    token: 'https://accounts.doubao.com/oauth/v3/token',
    required: ['doubao:session:create', 'doubao:session.event:read', 'doubao:session.event:write'],
    optional: 'doubao:model:read',
  },
}

export class AccountError extends Error {
  constructor (message, status = 502) {
    super(message)
    this.status = status
  }
}

export function accountError (error, signal) {
  if (signal?.aborted) return new AccountError('请求已取消或超时，请核对上游状态后再试', 504)
  return error instanceof AccountError ? error : new AccountError('连接失败，请检查网络、官方客户端及用户授权')
}

export async function readApiJson (res) {
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    const hint = { 401: '用户授权已失效', 403: '应用权限、发布版本或 IP 白名单不满足要求', 429: '上游限流或额度不足' }
    throw new AccountError((hint[res.status] || '官方接口请求失败') + ' (HTTP ' + res.status + ')', res.status)
  }
  const data = await res.json()
  if (!data || data.error || (data.code != null && Number(data.code) !== 0)) {
    const code = /^\d{1,10}$/.test(String(data?.code)) ? ' (' + data.code + ')' : ''
    throw new AccountError('官方接口拒绝了请求，请核对应用权限及授权' + code)
  }
  return data
}

function parseRedirect (value, callback = false) {
  try {
    const u = new URL(value)
    const loopback = u.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname)
    if ((u.protocol === 'https:' || loopback) && !u.username && !u.password && !u.hash && (callback || !u.search)) return u
  } catch {}
  throw new AccountError('请填写已登记的 HTTPS 或本机回调地址，不含片段或预设查询参数', 400)
}

const random = () => randomBytes(32).toString('base64url')
const clean = value => typeof value === 'string' ? value.trim() : ''
const validToken = value => typeof value === 'string' && /^[\x21-\x7e]{1,32768}$/.test(value)

// Keep credential and grant together so rotating refresh tokens cannot race across DSH profiles.
export function createAccountAuth ({ modelHome, env = process.env, request = fetch }) {
  const pending = new Map()
  const dir = id => join(modelHome, 'account-oauth', id)
  const file = id => join(dir(id), 'grant.json')
  function read (id) {
    const appId = clean(env['DSH_' + id.toUpperCase() + '_APP_ID'])
    const token = clean(id === 'doubao' ? env.DSH_DOUBAO_USER_ACCESS_TOKEN : env.DSH_QWENWORK_ACCESS_TOKEN)
    if (token) return { token, appId, env: true }
    try { return JSON.parse(readFileSync(file(id), 'utf8')) || {} } catch { return {} }
  }
  function status (id, grant = read(id)) {
    const renewable = !!grant.refresh && (!grant.refreshExpiresAt || grant.refreshExpiresAt > Date.now())
    const configured = validToken(grant.token) && (id !== 'qwenwork' || !!grant.appId) &&
      (!grant.expiresAt || grant.expiresAt > Date.now() || renewable)
    return { configured, fromEnv: !!grant.env, needsAppId: id === 'qwenwork' && grant.env === true && !grant.appId,
      saved: !grant.env && !!grant.token, expiresAt: grant.expiresAt || null, renewable }
  }

  function authorize (id, body) {
    if (read(id).env) throw new AccountError('正在使用环境变量中的用户令牌，请先移除该配置', 409)
    const spec = oauth[id]
    const appId = clean(body.appId)
    const secret = clean(body.appSecret)
    const redirect = clean(body.redirectUri)
    if (!appId || !secret || appId.length > 256 || secret.length > 4096 || redirect.length > 2048) {
      throw new AccountError('请填写应用 ID、应用密钥和已发布的回调地址', 400)
    }
    parseRedirect(redirect)
    const verifier = random()
    const state = random()
    const scope = [...spec.required]
    if (body.catalog !== false) scope.push(spec.optional)
    if (body.offline === true) scope.push('offline_access')
    const url = new URL(spec.authorize)
    url.search = new URLSearchParams({
      client_id: appId, redirect_uri: redirect, response_type: 'code', scope: scope.join(' '), state,
      ...(id === 'doubao' ? { prompt: 'consent' } : {}),
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString()
    clearTimeout(pending.get(id)?.timer)
    const timer = setTimeout(() => pending.delete(id), 10 * 60 * 1000)
    timer.unref?.()
    pending.set(id, { state, verifier, appId, secret, redirect, timer, offline: body.offline === true })
    return { url: url.href }
  }

  async function exchange (id, app, fields) {
    const spec = oauth[id]
    const params = { client_id: app.appId, client_secret: app.secret, ...fields }
    const form = id === 'doubao'
    const res = await request(spec.token, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
      body: form ? new URLSearchParams(params).toString() : JSON.stringify(params),
    })
    const data = await readApiJson(res)
    const scopes = typeof data.scope === 'string' ? data.scope.split(/\s+/) : null
    if (scopes && !spec.required.every(s => scopes.includes(s))) throw new AccountError('授权缺少会话执行或读取权限，请检查应用版本并重新授权', 403)
    if (!validToken(data.access_token) || !(Number(data.expires_in) > 0)) throw new AccountError('未取得有效的用户访问令牌')
    const grant = {
      appId: app.appId, token: data.access_token, expiresAt: Date.now() + Number(data.expires_in) * 1000,
      ...(app.offline && validToken(data.refresh_token) ? { refresh: data.refresh_token, secret: app.secret, offline: true } : {}),
    }
    if (grant.refresh && Number(data.refresh_token_expires_in) > 0) grant.refreshExpiresAt = Date.now() + Number(data.refresh_token_expires_in) * 1000
    await writeJsonAtomic(file(id), grant, { keepBak: false })
    return grant
  }

  async function callback (id, body) {
    const flow = pending.get(id)
    const url = parseRedirect(clean(body.redirectUrl), true)
    const q = url.searchParams
    const code = q.get('code')
    const state = q.get('state')
    const denied = q.has('error')
    const duplicate = q.getAll('state').length !== 1 || q.getAll('code').length > 1
    url.search = ''
    if (!flow || duplicate || flow.state !== state || parseRedirect(flow.redirect).href !== url.href) {
      throw new AccountError('授权已过期或回调地址、state 不匹配', 400)
    }
    pending.delete(id)
    clearTimeout(flow.timer)
    if (!code || denied) throw new AccountError('用户取消了授权或回调缺少授权码', 400)
    await withFileLock(dir(id), () => exchange(id, flow, {
      grant_type: 'authorization_code', redirect_uri: flow.redirect, code, code_verifier: flow.verifier,
    }))
  }

  async function current (id) {
    const grant = read(id)
    const state = status(id, grant)
    if (!state.configured) throw new AccountError('请先完成官方用户授权', 401)
    if (!state.renewable || grant.expiresAt > Date.now() + 60000) return grant
    return withFileLock(dir(id), async () => {
      const fresh = read(id)
      const currentState = status(id, fresh)
      if (!currentState.configured) throw new AccountError('请重新完成用户授权', 401)
      if (!currentState.renewable || fresh.expiresAt > Date.now() + 60000) return fresh
      return exchange(id, fresh, { grant_type: 'refresh_token', refresh_token: fresh.refresh })
    }, { timeoutMs: 20000 })
  }

  async function disconnect (id) {
    if (read(id).env) throw new AccountError('请在 DSH 启动环境中移除用户令牌', 409)
    clearTimeout(pending.get(id)?.timer)
    pending.delete(id)
    await withFileLock(dir(id), () => writeJsonAtomic(file(id), {}, { keepBak: false }), { timeoutMs: 20000 })
  }
  return { status, authorize, callback, current, disconnect }
}
