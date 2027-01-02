// core/providers/copilot.js — GitHub Copilot 自研适配模块
//
// 协议流程（公开 RFC 8628 Device Code OAuth + 官方 Copilot 网关）：
//   1) startCopilotDeviceLogin()  → POST https://github.com/login/device/code
//   2) pollCopilotDeviceLogin()   → POST https://github.com/login/oauth/access_token
//   3) exchangeCopilotToken()     → GET  https://api.github.com/copilot_internal/v2/token
//   4) fetchCopilotModels()       → GET  https://api.githubcopilot.com/models
//   5) serveCopilotChat()         → POST https://api.githubcopilot.com/chat/completions
//
// 凭据读取优先级（隔离测试目录不读取宿主真实目录）：
//   1) <modelHome>/channel-auth-methods.json（channels['github-copilot'] / channels.copilot）
//   2) <modelHome>/auth-methods.json（sources['github-copilot'] / sources.copilot）
//   3) <modelHome>/copilot-auth.json
//   4) 环境变量 GITHUB_COPILOT_TOKEN / GH_COPILOT_TOKEN
//   5) 本机 ~/.config/github-copilot/hosts.json（或 %LOCALAPPDATA%/github-copilot/hosts.json）

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  MODEL_CATALOG_TTL_MS,
  classifyUpstreamStatus,
  isCatalogFresh,
  parseRetryAfterSec,
  providerHealth,
  sanitizeErrorText,
} from './resilience.js'

export const COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98'
export const COPILOT_DEVICE_URL = 'https://github.com/login/device/code'
export const COPILOT_TOKEN_URL = 'https://github.com/login/oauth/access_token'
export const COPILOT_INTERNAL_TOKEN_URL = 'https://api.github.com/copilot_internal/v2/token'
export const COPILOT_CHAT_BASE_URL = 'https://api.githubcopilot.com'
export const COPILOT_TIMEOUT_MS = 120_000
const TOKEN_REFRESH_EARLY_MS = 2 * 60 * 1000

export const COPILOT_FALLBACK_MODELS = [
  { raw: 'gpt-4o', displayName: 'GPT-4o (Copilot)' },
  { raw: 'gpt-4.1', displayName: 'GPT-4.1 (Copilot)' },
  { raw: 'claude-3.5-sonnet', displayName: 'Claude 3.5 Sonnet (Copilot)' },
  { raw: 'claude-sonnet-4', displayName: 'Claude Sonnet 4 (Copilot)' },
  { raw: 'o3-mini', displayName: 'o3-mini (Copilot)' },
]

// 短期 Copilot JWT 内存缓存：key = oauthToken 前缀指纹
const copilotTokenCache = new Map()
// 模型目录 6 小时内存缓存：key = baseUrl
const copilotModelsCache = new Map()

function isObject (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isIsolatedDir (p) {
  const s = String(p || '').replace(/\\/g, '/').toLowerCase()
  return s.includes('/temp/') || s.includes('/tmp/') || s.includes('dmp-test-')
}

function cacheKeyOf (oauthToken) {
  const s = String(oauthToken || '')
  return s.length > 16 ? `${s.slice(0, 8)}:${s.length}:${s.slice(-6)}` : s
}

function safeErr (e) {
  const msg = e && e.message ? String(e.message) : String(e)
  return msg
    .replace(/\bgh[opus]_[A-Za-z0-9_]{16,}\b/g, '<gh_token>')
    .replace(/\btid=[^;\s]+/g, 'tid=<redacted>')
    .slice(0, 300)
}

async function readJsonFile (p) {
  try {
    return JSON.parse(await readFile(p, 'utf8'))
  } catch {
    return null
  }
}

function tokenFromSlot (slot) {
  if (!isObject(slot)) return ''
  return String(slot.oauthToken || slot.accessToken || slot.token || slot.key || '').trim()
}

function chooseSlot (entry) {
  if (!isObject(entry)) return null
  const ordered = []
  if (entry.active === 'secondary' && isObject(entry.secondary)) ordered.push(entry.secondary)
  if (isObject(entry.primary)) ordered.push(entry.primary)
  if (entry.active !== 'secondary' && isObject(entry.secondary)) ordered.push(entry.secondary)
  for (const slot of ordered) {
    const token = tokenFromSlot(slot)
    if (!token) continue
    return {
      oauthToken: token,
      label: String(slot.label || '').trim(),
    }
  }
  return null
}

/** 清理 Copilot 短期 token 缓存（测试或登出时调用）。 */
export function clearCopilotTokenCache () {
  copilotTokenCache.clear()
}

/** 清理 Copilot 模型目录内存缓存（测试或强制刷新时调用）。 */
export function clearCopilotModelsCache () {
  copilotModelsCache.clear()
}

/** 发起 GitHub Copilot RFC 8628 Device Code 登录。 */
export async function startCopilotDeviceLogin ({ fetchImpl = globalThis.fetch, scope = 'read:user', signal } = {}) {
  const res = await fetchImpl(COPILOT_DEVICE_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ client_id: COPILOT_CLIENT_ID, scope }),
    signal,
  })
  if (!res || !res.ok) throw new Error(`GitHub Device Code 请求失败（HTTP ${res?.status || 0}）`)
  const data = await res.json()
  if (!data?.device_code || !data?.user_code) throw new Error('GitHub Device Code 响应缺少必要字段')
  return {
    deviceCode: String(data.device_code),
    userCode: String(data.user_code),
    verificationUri: String(data.verification_uri || 'https://github.com/login/device'),
    expiresIn: Number(data.expires_in) || 900,
    interval: Number(data.interval) || 5,
  }
}

/** 轮询 GitHub Device Code 换取 OAuth access_token。 */
export async function pollCopilotDeviceLogin ({ deviceCode, fetchImpl = globalThis.fetch, signal } = {}) {
  if (!deviceCode) throw new Error('缺少 deviceCode')
  const res = await fetchImpl(COPILOT_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      client_id: COPILOT_CLIENT_ID,
      device_code: String(deviceCode),
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
    signal,
  })
  if (!res || !res.ok) throw new Error(`GitHub OAuth 轮询失败（HTTP ${res?.status || 0}）`)
  const data = await res.json()
  if (data?.access_token) {
    return { status: 'authorized', oauthToken: String(data.access_token), tokenType: String(data.token_type || 'bearer') }
  }
  const err = String(data?.error || 'pending')
  if (err === 'authorization_pending' || err === 'slow_down') {
    return { status: 'pending', error: err, interval: Number(data?.interval) || 5 }
  }
  return { status: 'error', error: err, description: String(data?.error_description || err) }
}

/** 用 GitHub OAuth Token 换取短期 Copilot 推理 JWT，并按有效期缓存。 */
export async function exchangeCopilotToken (oauthToken, { fetchImpl = globalThis.fetch, force = false, signal } = {}) {
  const tok = String(oauthToken || '').trim()
  if (!tok) throw new Error('缺少 GitHub OAuth Token')
  const k = cacheKeyOf(tok)
  if (!force) {
    const hit = copilotTokenCache.get(k)
    if (hit && hit.token && hit.expiresAtMs - Date.now() > TOKEN_REFRESH_EARLY_MS) {
      return hit
    }
  }
  const res = await fetchImpl(COPILOT_INTERNAL_TOKEN_URL, {
    method: 'GET',
    headers: {
      Authorization: `token ${tok}`,
      Accept: 'application/json',
      'User-Agent': 'GitHubCopilotChat/0.26.7',
      'Editor-Version': 'vscode/1.99.0',
      'Editor-Plugin-Version': 'copilot-chat/0.26.7',
    },
    signal,
  })
  if (!res || !res.ok) {
    const body = await res?.text?.().catch(() => '') || ''
    throw new Error(`Copilot 令牌交换失败（HTTP ${res?.status || 0}）${body ? ': ' + body.slice(0, 180) : ''}`)
  }
  const data = await res.json()
  const jwt = String(data?.token || '').trim()
  if (!jwt) throw new Error('Copilot 令牌交换响应缺少 token')
  const rawExp = Number(data?.expires_at || 0)
  const expiresAtMs = rawExp > 0 ? (rawExp > 1e12 ? rawExp : rawExp * 1000) : (Date.now() + 25 * 60 * 1000)
  const apiBase = String(data?.endpoints?.api || COPILOT_CHAT_BASE_URL).replace(/\/+$/, '')
  const out = { token: jwt, expiresAtMs, apiBase }
  copilotTokenCache.set(k, out)
  return out
}

/** 组装 Copilot Chat API 请求头。 */
export function buildCopilotHeaders (copilotJwt, extraHeaders = {}) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${copilotJwt}`,
    'Copilot-Integration-Id': 'vscode-chat',
    'Editor-Version': 'vscode/1.99.0',
    'Editor-Plugin-Version': 'copilot-chat/0.26.7',
    'Openai-Intent': 'conversation-panel',
    'X-Request-Id': randomUUID(),
    'User-Agent': 'GitHubCopilotChat/0.26.7',
    ...extraHeaders,
  }
}

/** 从 Copilot hosts.json 文件读取 github.com OAuth Token。 */
async function readLocalHostsJson (home, isolated) {
  const candidates = []
  const isHostHome = resolve(home).toLowerCase() === resolve(homedir()).toLowerCase()
  if (!isolated && isHostHome) {
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, 'github-copilot', 'hosts.json'))
      candidates.push(join(process.env.LOCALAPPDATA, 'github-copilot', 'apps.json'))
    }
    candidates.push(join(home, '.config', 'github-copilot', 'hosts.json'))
    candidates.push(join(home, '.config', 'github-copilot', 'apps.json'))
  }

  for (const p of candidates) {
    if (!existsSync(p)) continue
    const doc = await readJsonFile(p)
    if (!isObject(doc)) continue
    for (const [k, v] of Object.entries(doc)) {
      if (!k.includes('github.com')) continue
      const oauth = String(v?.oauth_token || '').trim()
      if (oauth) {
        return { oauthToken: oauth, label: String(v?.user || 'GitHub Copilot'), source: p }
      }
    }
  }
  return null
}

/** 读取 GitHub Copilot OAuth 凭据。 */
export async function readCopilotCredentials (ctx = {}, env = process.env) {
  const modelHome = String(ctx.modelHome || '')
  const home = String(ctx.home || homedir())
  const isolated = isIsolatedDir(modelHome) || isIsolatedDir(home)

  if (modelHome) {
    const chDoc = await readJsonFile(join(modelHome, 'channel-auth-methods.json'))
    for (const k of ['github-copilot', 'copilot']) {
      const slot = chooseSlot(chDoc?.channels?.[k])
      if (slot) return { ...slot, source: 'channel-auth-methods.json' }
    }
    const authDoc = await readJsonFile(join(modelHome, 'auth-methods.json'))
    for (const k of ['github-copilot', 'copilot']) {
      const slot = chooseSlot(authDoc?.sources?.[k])
      if (slot) return { ...slot, source: 'auth-methods.json' }
    }
    const fileDoc = await readJsonFile(join(modelHome, 'copilot-auth.json'))
    const fileTok = tokenFromSlot(fileDoc)
    if (fileTok) {
      return {
        oauthToken: fileTok,
        label: String(fileDoc?.label || fileDoc?.user || 'GitHub Copilot'),
        source: 'copilot-auth.json',
      }
    }
  }

  const envTok = String(env.GITHUB_COPILOT_TOKEN || env.GH_COPILOT_TOKEN || '').trim()
  if (envTok) return { oauthToken: envTok, label: 'ENV', source: 'env' }

  const localHosts = await readLocalHostsJson(home, isolated)
  if (localHosts) return localHosts

  return null
}

/** 获取 GitHub Copilot 实时可用模型列表（默认 6 小时内存缓存）。 */
export async function fetchCopilotModels (copilotJwt, { baseUrl = COPILOT_CHAT_BASE_URL, fetchImpl = globalThis.fetch, signal, force = false } = {}) {
  const normBase = String(baseUrl).replace(/\/+$/, '')
  if (!force) {
    const cached = copilotModelsCache.get(normBase)
    if (cached && Array.isArray(cached.models) && cached.models.length && isCatalogFresh(cached.updatedAt, MODEL_CATALOG_TTL_MS)) {
      return cached.models
    }
  }
  const url = `${normBase}/models`
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: buildCopilotHeaders(copilotJwt),
    signal,
  })
  if (!res || !res.ok) return []
  const data = await res.json().catch(() => null)
  const list = Array.isArray(data?.data) ? data.data : []
  const out = []
  const seen = new Set()
  for (const m of list) {
    const id = String(m?.id || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ raw: id, displayName: String(m?.name || id) })
  }
  if (out.length) copilotModelsCache.set(normBase, { updatedAt: Date.now(), models: out })
  return out
}

function defaultWriteJson (res, status, obj) {
  if (res.headersSent) return
  const buf = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  })
  res.end(buf)
}

/** 对外服务：OpenAI Chat Completions 请求 → GitHub Copilot（自动换票/刷新 + 401 重试 + SSE 透传）。 */
export async function serveCopilotChat ({ payload, entry, res, writeJson, signal, log } = {}) {
  const write = typeof writeJson === 'function' ? writeJson : defaultWriteJson
  const logFn = typeof log === 'function' ? log : () => {}
  const cred = entry?.adapter?.credentials || {}
  const oauthToken = String(cred.oauthToken || entry?.key || '').trim()
  if (!oauthToken) {
    return write(res, 502, { error: { message: 'GitHub Copilot 凭据缺失（请先通过 Device Code 登录或配置 OAuth Token）', type: 'authentication_error' } })
  }
  const fetchImpl = entry?.fetchImpl || globalThis.fetch
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('copilot_timeout')), COPILOT_TIMEOUT_MS)
  timer.unref?.()
  const onAbort = () => ctrl.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener?.('abort', onAbort, { once: true })
  }

  const t0 = Date.now()
  let exchanged
  try {
    exchanged = await exchangeCopilotToken(oauthToken, { fetchImpl, signal: ctrl.signal })
  } catch (e) {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    if (signal?.aborted) {
      return write(res, 499, { error: { message: '请求已取消', type: 'aborted' } })
    }
    const msg = sanitizeErrorText(e)
    providerHealth.markFailure('github-copilot', { status: 401, kind: 'authentication', message: msg })
    logFn('copilot 换票失败：' + msg)
    return write(res, 401, { error: { message: msg, type: 'authentication_error' } })
  }

  const doPost = (tokInfo) => {
    const entryBase = String(entry?.baseUrl || '').replace(/\/+$/, '')
    const customBase = entryBase && entryBase !== COPILOT_CHAT_BASE_URL ? entryBase : ''
    const base = customBase || String(tokInfo.apiBase || COPILOT_CHAT_BASE_URL).replace(/\/+$/, '')
    return fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: buildCopilotHeaders(tokInfo.token, entry?.extraHeaders || {}),
      body: JSON.stringify(payload || {}),
      signal: ctrl.signal,
    })
  }

  let upstream
  try {
    upstream = await doPost(exchanged)
    if (upstream && upstream.status === 401) {
      try { await upstream.body?.cancel?.() } catch { /* ignore */ }
      exchanged = await exchangeCopilotToken(oauthToken, { fetchImpl, force: true, signal: ctrl.signal })
      upstream = await doPost(exchanged)
    }
  } catch (e) {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    if (signal?.aborted) {
      return write(res, 499, { error: { message: '请求已取消', type: 'aborted' } })
    }
    const msg = sanitizeErrorText(e)
    providerHealth.markFailure('github-copilot', { status: 502, kind: 'server', message: msg })
    logFn('copilot 上游请求失败：' + msg)
    return write(res, 502, { error: { message: 'Copilot 上游请求失败：' + msg, type: 'upstream_error' } })
  }

  if (!upstream || !upstream.ok) {
    const status = upstream?.status || 502
    const text = await upstream?.text?.().catch(() => '') || ''
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    const cls = classifyUpstreamStatus(status, text)
    const retryAfterSec = parseRetryAfterSec(upstream?.headers, 30)
    providerHealth.markFailure('github-copilot', { status, kind: cls.kind, retryAfterSec, message: text || `HTTP ${status}` })
    const type = status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : 'upstream_error'
    return write(res, status >= 400 ? status : 502, {
      error: { message: `Copilot 上游返回 HTTP ${status}: ${sanitizeErrorText(text)}`, type },
    })
  }

  providerHealth.markSuccess('github-copilot', Date.now() - t0)

  const ct = String(upstream.headers?.get?.('content-type') || '').toLowerCase()
  const wantStream = payload?.stream === true || ct.includes('text/event-stream')
  try {
    if (wantStream && upstream.body) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      const reader = upstream.body.getReader()
      let reachedEof = false
      try {
        while (!res.writableEnded && !res.destroyed) {
          const r = await reader.read()
          if (r.done) { reachedEof = true; break }
          if (!res.writableEnded && !res.destroyed) res.write(Buffer.from(r.value))
        }
      } finally {
        if (!reachedEof) { try { reader.cancel().catch(() => {}) } catch { /* ignore */ } }
        try { reader.releaseLock?.() } catch { /* ignore */ }
      }
      if (!res.writableEnded && !res.destroyed) res.end()
    } else {
      const json = await upstream.json()
      write(res, 200, json)
    }
  } catch (e) {
    if (!res.headersSent) write(res, 502, { error: { message: safeErr(e), type: 'upstream_error' } })
    else { try { res.end() } catch { /* ignore */ } }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

/** 构建 GitHub Copilot 回环网关条目（仅在有凭据时挂载）。 */
export async function buildCopilotEntries (ctx = {}) {
  const disabled = ctx?.disabled instanceof Set
    ? ctx.disabled
    : new Set(Array.isArray(ctx?.disabled) ? ctx.disabled : [])
  if (disabled.has('github-copilot') || disabled.has('copilot')) return []
  const creds = await readCopilotCredentials(ctx)
  if (!creds || !creds.oauthToken) return []
  let models = []
  try {
    if (typeof ctx?.pickChannelModels === 'function') models = ctx.pickChannelModels('github-copilot', 'Copilot') || []
  } catch { models = [] }
  if (!Array.isArray(models) || !models.length) {
    models = COPILOT_FALLBACK_MODELS.map((m) => ({
      raw: m.raw,
      alias: `github-copilot/${m.raw}`,
      displayName: `Copilot · ${m.displayName}`,
    }))
  }
  return [{
    name: 'github-copilot',
    label: 'GitHub Copilot',
    displayPrefix: 'Copilot',
    region: 'global',
    baseUrl: String(ctx.baseUrl || COPILOT_CHAT_BASE_URL).replace(/\/+$/, ''),
    key: '',
    extraHeaders: {},
    forceStream: false,
    isChannel: true,
    models,
    adapterName: 'copilot',
    adapter: {
      serve: serveCopilotChat,
      credentials: creds,
    },
  }]
}
