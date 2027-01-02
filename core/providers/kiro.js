// core/providers/kiro.js — Kiro (AWS) 自研适配模块（可插拔网关 / 本机 SSO 缓存）
//
// 设计原则：
//   · 100% 自研 clean-room 实现，不内置任何私有密钥或第三方逆向签名；
//   · 凭据读取优先级：
//       1) <modelHome>/channel-auth-methods.json（channels.kiro）
//       2) <modelHome>/auth-methods.json（sources.kiro）
//       3) <modelHome>/kiro-auth.json
//       4) 环境变量 KIRO_ACCESS_TOKEN
//       5) 本机 ~/.aws/sso/cache/*.json 中含 accessToken 的 Kiro/Builder ID 缓存（隔离测试目录跳过）
//   · 当配置了 OpenAI 兼容网关（如自建 kiro2api 或 KIRO_BASE_URL）时，自动做标准 /v1/chat/completions 透传；
//     未配置自定义网关时，给出清晰的接入指引错误而不是伪造成功响应。

import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { classifyUpstreamStatus, isCatalogFresh, MODEL_CATALOG_TTL_MS, parseRetryAfterSec, providerHealth, sanitizeErrorText } from './resilience.js'
import { guardOutboundUrl } from '../net-guard.js'

export const KIRO_DEFAULT_BASE_URL = 'https://q.us-east-1.amazonaws.com'
export const KIRO_TIMEOUT_MS = 120_000

export const KIRO_DEFAULT_MODELS = [
  { raw: 'claude-sonnet-4.5', displayName: 'Claude Sonnet 4.5 (Kiro)' },
  { raw: 'qwen3-coder-next', displayName: 'Qwen3 Coder Next (Kiro)' },
  { raw: 'deepseek-v3.2', displayName: 'DeepSeek V3.2 (Kiro)' },
  { raw: 'minimax-m2.1', displayName: 'MiniMax 2.1 (Kiro)' },
]

function isObject (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isIsolatedDir (p) {
  const s = String(p || '').replace(/\\/g, '/').toLowerCase()
  return s.includes('/temp/') || s.includes('/tmp/') || s.includes('dmp-test-')
}

async function readJsonFile (p) {
  try {
    return JSON.parse(await readFile(p, 'utf8'))
  } catch {
    return null
  }
}

export function isConfiguredKiroGateway (baseUrl) {
  const s = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!s || s === KIRO_DEFAULT_BASE_URL) return false
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

function isLoopbackHttpUrl (raw) {
  try {
    const u = new URL(String(raw || ''))
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const h = u.hostname.toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]'
  } catch {
    return false
  }
}

function tokenFromSlot (slot) {
  if (!isObject(slot)) return ''
  return String(slot.accessToken || slot.apiKey || slot.token || slot.key || '').trim()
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
      accessToken: token,
      refreshToken: String(slot.refreshToken || '').trim(),
      baseUrl: String(slot.baseUrl || slot.endpoint || '').trim(),
      region: String(slot.region || 'us-east-1').trim(),
      label: String(slot.label || 'Kiro').trim(),
    }
  }
  return null
}

function safeErr (e) {
  const msg = e && e.message ? String(e.message) : String(e)
  return msg.replace(/\bao[a-zA-Z0-9_-]{20,}\b/g, '<token>').slice(0, 300)
}

async function readAwsSsoCache (home, isolated) {
  const isHostHome = resolve(home).toLowerCase() === resolve(homedir()).toLowerCase()
  if (isolated && isHostHome) return null
  const dir = join(home, '.aws', 'sso', 'cache')
  if (!existsSync(dir)) return null
  let names = []
  try { names = await readdir(dir) } catch { return null }
  const now = Date.now()
  const orderedNames = [...names].filter((n) => n.endsWith('.json')).sort((a, b) => {
    const ka = a.toLowerCase() === 'kiro-auth-token.json' ? 0 : 1
    const kb = b.toLowerCase() === 'kiro-auth-token.json' ? 0 : 1
    return ka - kb || a.localeCompare(b)
  })
  for (const name of orderedNames) {
    const doc = await readJsonFile(join(dir, name))
    if (!isObject(doc) || !doc.accessToken) continue
    const isKiroFile = name.toLowerCase() === 'kiro-auth-token.json'
    const hint = `${doc.startUrl || ''} ${doc.clientId || ''} ${doc.authMethod || ''} ${doc.provider || ''}`.toLowerCase()
    if (!isKiroFile && !/(kiro|awsapps\.com|builder|oidc|amazonq|codewhisperer)/.test(hint)) continue
    const expMs = doc.expiresAt ? Date.parse(String(doc.expiresAt)) : 0
    if (expMs && Number.isFinite(expMs) && expMs < now) continue
    return {
      accessToken: String(doc.accessToken).trim(),
      refreshToken: String(doc.refreshToken || '').trim(),
      region: String(doc.region || 'us-east-1').trim(),
      baseUrl: '',
      label: String(doc.authMethod || 'Kiro SSO'),
      source: `~/.aws/sso/cache/${name}`,
    }
  }
  return null
}

/** 读取 Kiro 凭据。 */
export async function readKiroCredentials (ctx = {}, env = process.env) {
  const modelHome = String(ctx.modelHome || '')
  const home = String(ctx.home || homedir())
  const isolated = isIsolatedDir(modelHome) || isIsolatedDir(home)

  const envBase = String(env.KIRO_BASE_URL || '').trim()
  const withFlag = async (c) => {
    if (!c) return null
    let baseUrl = String(c.baseUrl || '').trim() || envBase
    if (!baseUrl && modelHome) {
      const secretsDoc = await readJsonFile(join(modelHome, 'secrets.json'))
      baseUrl = String(secretsDoc?.apikeys?.kiro?.base || '').trim()
    }
    return { ...c, baseUrl, gatewayReady: isConfiguredKiroGateway(baseUrl) }
  }
  if (modelHome) {
    const chDoc = await readJsonFile(join(modelHome, 'channel-auth-methods.json'))
    const chSlot = chooseSlot(chDoc?.channels?.kiro)
    if (chSlot) return await withFlag({ ...chSlot, source: 'channel-auth-methods.json' })

    const authDoc = await readJsonFile(join(modelHome, 'auth-methods.json'))
    const authSlot = chooseSlot(authDoc?.sources?.kiro)
    if (authSlot) return await withFlag({ ...authSlot, source: 'auth-methods.json' })

    const fileDoc = await readJsonFile(join(modelHome, 'kiro-auth.json'))
    const tok = tokenFromSlot(fileDoc)
    if (tok) {
      return await withFlag({
        accessToken: tok,
        refreshToken: String(fileDoc.refreshToken || '').trim(),
        baseUrl: String(fileDoc.baseUrl || fileDoc.endpoint || '').trim(),
        region: String(fileDoc.region || 'us-east-1').trim(),
        label: String(fileDoc.label || 'Kiro'),
        source: 'kiro-auth.json',
      })
    }
  }

  const envTok = String(env.KIRO_ACCESS_TOKEN || '').trim()
  if (envTok) {
    return await withFlag({
      accessToken: envTok,
      refreshToken: String(env.KIRO_REFRESH_TOKEN || '').trim(),
      baseUrl: envBase,
      region: String(env.KIRO_REGION || 'us-east-1').trim(),
      label: 'ENV',
      source: 'env',
    })
  }

  return await withFlag(await readAwsSsoCache(home, isolated))
}

export function buildKiroHeaders (accessToken, extraHeaders = {}) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${accessToken}`,
    ...extraHeaders,
  }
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

const MAX_KIRO_MODEL_CACHE = 16
const kiroModelsCache = new Map() // rawBase -> { updatedAt, models }

export function clearKiroModelsCache () {
  kiroModelsCache.clear()
}

export async function fetchKiroModels (baseUrl, token, { fetchImpl = globalThis.fetch, timeoutMs = 10_000, force = false } = {}) {
  const rawBase = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!isConfiguredKiroGateway(rawBase)) return []
  if (!force) {
    const hit = kiroModelsCache.get(rawBase)
    if (hit && isCatalogFresh(hit.updatedAt, MODEL_CATALOG_TTL_MS)) {
      kiroModelsCache.delete(rawBase)
      kiroModelsCache.set(rawBase, hit)
      return hit.models.map((m) => ({ ...m }))
    }
  }
  const url = rawBase.endsWith('/v1') ? `${rawBase}/models` : `${rawBase}/v1/models`
  try {
    if (!isLoopbackHttpUrl(url)) {
      const guard = await guardOutboundUrl(url)
      if (!guard?.ok) return []
    }
    const r = await fetchImpl(url, {
      method: 'GET',
      headers: buildKiroHeaders(token),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!r || !r.ok) return []
    const text = await r.text()
    let doc = null
    try { doc = JSON.parse(text) } catch { return [] }
    const list = Array.isArray(doc?.data) ? doc.data : (Array.isArray(doc?.models) ? doc.models : [])
    const models = list
      .map((m) => {
        const raw = typeof m === 'string' ? m.trim() : String(m?.id || m?.name || '').trim()
        if (!raw) return null
        return { raw, displayName: String(m?.displayName || m?.display_name || raw).trim() }
      })
      .filter(Boolean)
    if (models.length > 0) {
      if (kiroModelsCache.has(rawBase)) kiroModelsCache.delete(rawBase)
      while (kiroModelsCache.size >= MAX_KIRO_MODEL_CACHE) {
        const oldest = kiroModelsCache.keys().next().value
        if (oldest !== undefined) kiroModelsCache.delete(oldest)
        else break
      }
      kiroModelsCache.set(rawBase, { updatedAt: Date.now(), models: models.map((m) => ({ ...m })) })
    }
    return models
  } catch {
    return []
  }
}

/** 对外服务：经配置的 Kiro OpenAI 兼容网关（如 KIRO_BASE_URL / 自建 kiro2api）透传对话。 */
export async function serveKiroChat ({ payload, entry, res, writeJson, signal, log } = {}) {
  const write = typeof writeJson === 'function' ? writeJson : defaultWriteJson
  const logFn = typeof log === 'function' ? log : () => {}
  const cred = entry?.adapter?.credentials || {}
  const token = String(cred.accessToken || entry?.key || '').trim()
  if (!token) {
    return write(res, 502, { error: { message: 'Kiro 凭据缺失（请配置 ~/.aws/sso/cache 或 kiro-auth.json）', type: 'authentication_error' } })
  }
  const rawBase = String(entry?.baseUrl || cred.baseUrl || '').trim().replace(/\/+$/, '')
  if (!isConfiguredKiroGateway(rawBase)) {
    return write(res, 501, {
      error: {
        message: 'Kiro 原生 AWS Q EventStream 协议需搭配兼容网关（请在 kiro-auth.json 或 KIRO_BASE_URL 配置您的 OpenAI 兼容 kiro2api 地址）。',
        type: 'not_implemented_error',
      },
    })
  }
  const url = rawBase.endsWith('/v1') ? `${rawBase}/chat/completions` : `${rawBase}/v1/chat/completions`
  if (!isLoopbackHttpUrl(url)) {
    const guard = await guardOutboundUrl(url)
    if (!guard?.ok) {
      return write(res, 400, { error: { code: guard?.code || 'private_address_blocked', message: `Kiro 网关地址被安全策略拦截：${guard?.message || 'unsafe_url'}`, type: 'invalid_request_error' } })
    }
  }
  const fetchImpl = entry?.fetchImpl || globalThis.fetch
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('kiro_timeout')), KIRO_TIMEOUT_MS)
  timer.unref?.()
  const onAbort = () => ctrl.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener?.('abort', onAbort, { once: true })
  }

  const t0 = Date.now()
  let upstream
  try {
    upstream = await fetchImpl(url, {
      method: 'POST',
      headers: buildKiroHeaders(token, entry?.extraHeaders || {}),
      body: JSON.stringify(payload || {}),
      redirect: 'error',
      signal: ctrl.signal,
    })
  } catch (e) {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    if (signal?.aborted) {
      return write(res, 499, { error: { message: '请求已取消', type: 'aborted' } })
    }
    const msg = sanitizeErrorText(e)
    providerHealth.markFailure('kiro', { status: 502, kind: 'server', message: msg })
    logFn('kiro 网关请求失败：' + msg)
    return write(res, 502, { error: { message: 'Kiro 网关请求失败：' + msg, type: 'upstream_error' } })
  }

  if (!upstream || !upstream.ok) {
    const status = upstream?.status || 502
    const text = await upstream?.text?.().catch(() => '') || ''
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    const cls = classifyUpstreamStatus(status, text)
    providerHealth.markFailure('kiro', { status, kind: cls.kind, retryAfterSec: parseRetryAfterSec(upstream?.headers, 30), message: text || `HTTP ${status}` })
    return write(res, status >= 400 ? status : 502, {
      error: { message: `Kiro 网关返回 HTTP ${status}: ${sanitizeErrorText(text)}`, type: 'upstream_error' },
    })
  }
  providerHealth.markSuccess('kiro', Date.now() - t0)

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
        if (!reachedEof) { try { await reader.cancel() } catch { /* ignore */ } }
        try { reader.releaseLock?.() } catch { /* ignore */ }
      }
      if (!res.writableEnded && !res.destroyed) res.end()
    } else {
      const text = await upstream.text()
      let parsed = null
      try { parsed = JSON.parse(text) } catch { parsed = null }
      if (!parsed || typeof parsed !== 'object') {
        return write(res, 502, { error: { message: 'Kiro 网关返回了无效 JSON', type: 'upstream_error' } })
      }
      write(res, 200, parsed)
    }
  } catch (e) {
    if (!res.headersSent) write(res, 502, { error: { message: safeErr(e), type: 'upstream_error' } })
    else { try { res.end() } catch { /* ignore */ } }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

/** 构建 Kiro 回环网关条目（默认仅在配置了自定义 OpenAI 兼容网关时挂载，避免注入必返 501 的假条目）。 */
export async function buildKiroEntries (ctx = {}) {
  const disabled = ctx?.disabled instanceof Set
    ? ctx.disabled
    : new Set(Array.isArray(ctx?.disabled) ? ctx.disabled : [])
  if (disabled.has('kiro')) return []
  const creds = await readKiroCredentials(ctx)
  if (!creds || !creds.accessToken) return []
  const resolvedBase = String(ctx.baseUrl || creds.baseUrl || '').trim().replace(/\/+$/, '')
  const gatewayReady = isConfiguredKiroGateway(resolvedBase)
  if (!gatewayReady && ctx?.includeUnconfigured !== true) return []
  const baseUrl = gatewayReady ? resolvedBase : KIRO_DEFAULT_BASE_URL
  let models = []
  try {
    if (typeof ctx?.pickChannelModels === 'function') models = ctx.pickChannelModels('kiro', 'Kiro') || []
  } catch { models = [] }
  if (!Array.isArray(models) || !models.length) {
    models = KIRO_DEFAULT_MODELS.map((m) => ({
      raw: m.raw,
      alias: `kiro/${m.raw}`,
      displayName: `Kiro · ${m.displayName}`,
    }))
  }
  return [{
    name: 'kiro',
    label: 'Kiro (AWS)',
    displayPrefix: 'Kiro',
    region: 'global',
    baseUrl,
    gatewayReady,
    ...(gatewayReady ? {} : { unconfigured: true }),
    key: '',
    extraHeaders: {},
    forceStream: false,
    isChannel: true,
    models,
    adapterName: 'kiro',
    adapter: {
      serve: serveKiroChat,
      credentials: { ...creds, gatewayReady },
    },
  }]
}
