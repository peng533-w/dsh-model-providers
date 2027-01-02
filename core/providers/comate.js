// core/providers/comate.js — 百度文心快码（Baidu Comate）自研适配模块（实验性 / 默认按需启用）
//
// 设计原则：
//   · 100% 自研 clean-room 实现，不内置或提取任何第三方二进制密钥；
//   · 仅读取用户显式配置的 License JWT（channel-auth-methods.json / auth-methods.json / comate-auth.json / COMATE_LICENSE）；
//   · 支持 OpenAI Chat Completions → POST /autowork/v1/chat/stream（SSE）双向转换。
//   · 风险提示：非官方直连调用可能触发厂商风控或违反服务条款，未配置凭据时自动跳过。

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { classifyUpstreamStatus, parseRetryAfterSec, providerHealth, sanitizeErrorText } from './resilience.js'

export const COMATE_BASE_URL = 'https://comate.baidu.com'
export const COMATE_CHAT_PATH = '/autowork/v1/chat/stream'
export const COMATE_TIMEOUT_MS = 120_000

export const COMATE_DEFAULT_MODELS = [
  { raw: 'auto-free', displayName: 'Comate Auto-Free' },
  { raw: 'deepseek-v3', displayName: 'DeepSeek V3 (Comate)' },
  { raw: 'ernie-4.5', displayName: 'ERNIE 4.5 (Comate)' },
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

function tokenFromSlot (slot) {
  if (!isObject(slot)) return ''
  return String(slot.license || slot.accessToken || slot.token || slot.key || '').trim()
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
      token,
      clientId: String(slot.clientId || slot.machineId || '').trim(),
      baseUrl: String(slot.baseUrl || '').trim(),
      label: String(slot.label || '').trim(),
    }
  }
  return null
}

function safeErr (e) {
  const msg = e && e.message ? String(e.message) : String(e)
  return msg.replace(/\beyJ[\w-]{10,}\b/g, '<jwt>').slice(0, 300)
}

function chunkId () {
  return 'chatcmpl-' + randomUUID().replace(/-/g, '').slice(0, 24)
}

function nowSec () {
  return Math.floor(Date.now() / 1000)
}

/** 读取百度 Comate 凭据（插件覆盖 > modelHome/comate-auth.json > ~/.comate/auth.json > 环境变量）。 */
export async function readComateCredentials (ctx = {}, env = process.env) {
  const modelHome = String(ctx.modelHome || '')
  const home = String(ctx.home || homedir())
  const isolated = isIsolatedDir(modelHome) || isIsolatedDir(home)

  if (modelHome) {
    const chDoc = await readJsonFile(join(modelHome, 'channel-auth-methods.json'))
    const chSlot = chooseSlot(chDoc?.channels?.comate)
    if (chSlot) return { ...chSlot, source: 'channel-auth-methods.json' }

    const authDoc = await readJsonFile(join(modelHome, 'auth-methods.json'))
    const authSlot = chooseSlot(authDoc?.sources?.comate)
    if (authSlot) return { ...authSlot, source: 'auth-methods.json' }

    const localFile = await readJsonFile(join(modelHome, 'comate-auth.json'))
    const localTok = tokenFromSlot(localFile)
    if (localTok) {
      return {
        token: localTok,
        clientId: String(localFile.clientId || localFile.machineId || '').trim(),
        baseUrl: String(localFile.baseUrl || '').trim(),
        label: String(localFile.label || '').trim(),
        source: 'comate-auth.json',
      }
    }
  }

  const isHostHome = resolve(home).toLowerCase() === resolve(homedir()).toLowerCase()
  if (!isolated || !isHostHome) {
    const homeDoc = await readJsonFile(join(home, '.comate', 'auth.json'))
    const homeTok = tokenFromSlot(homeDoc)
    if (homeTok) {
      return {
        token: homeTok,
        clientId: String(homeDoc.clientId || homeDoc.machineId || '').trim(),
        baseUrl: String(homeDoc.baseUrl || '').trim(),
        label: String(homeDoc.label || '').trim(),
        source: '~/.comate/auth.json',
      }
    }
  }

  const envTok = String(env.COMATE_LICENSE || env.COMATE_TOKEN || '').trim()
  if (envTok) {
    return {
      token: envTok,
      clientId: String(env.COMATE_CLIENT_ID || '').trim(),
      baseUrl: String(env.COMATE_BASE_URL || '').trim(),
      label: 'ENV',
      source: 'env',
    }
  }
  return null
}

/** 组装 Comate 请求头（不伪造二进制密钥，仅透传用户 JWT 与客户端标识）。 */
export function buildComateHeaders ({ token, clientId = '', extraHeaders = {} } = {}) {
  const reqId = randomUUID()
  return {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'Cache-Control': 'no-cache',
    Authorization: `Bearer ${token}`,
    ...(clientId ? { 'X-Client-Id': clientId } : {}),
    'X-Request-Id': reqId,
    ...extraHeaders,
  }
}

/** 将 OpenAI Chat Completions 请求体转换为 Comate autowork 流式请求体。 */
export function buildComateBody (payload = {}, fallbackModel = 'auto-free') {
  const p = isObject(payload) ? payload : {}
  const model = (typeof p.model === 'string' && p.model.trim()) ? p.model.trim() : fallbackModel
  const messages = (Array.isArray(p.messages) ? p.messages : [])
    .filter(isObject)
    .map((m) => ({
      role: m.role === 'developer' ? 'system' : String(m.role || 'user'),
      content: typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.filter((x) => x?.type === 'text').map((x) => String(x.text || '')).join('\n')
          : String(m.content || ''),
    }))
  const body = {
    model,
    messages,
    stream: true,
    session_id: (typeof p.session_id === 'string' && p.session_id.trim()) ? p.session_id.trim() : randomUUID(),
  }
  if (typeof p.temperature === 'number' && Number.isFinite(p.temperature)) body.temperature = p.temperature
  if (typeof p.max_tokens === 'number' && Number.isFinite(p.max_tokens)) body.max_tokens = p.max_tokens
  return body
}

/** 把一条 Comate SSE JSON 事件规范为 OpenAI chat.completion.chunk。 */
export function normalizeComateStreamEvent (obj, ctx) {
  if (!isObject(obj)) return null
  if (Array.isArray(obj.choices)) {
    return {
      id: String(obj.id || ctx.id),
      object: 'chat.completion.chunk',
      created: typeof obj.created === 'number' ? obj.created : ctx.created,
      model: String(obj.model || ctx.model),
      choices: obj.choices,
      ...(obj.usage ? { usage: obj.usage } : {}),
    }
  }
  const delta = {}
  const text = obj.delta ?? obj.content ?? obj.text ?? obj.result ?? obj.data?.content ?? obj.data?.text
  const reasoning = obj.reasoning_content ?? obj.thought ?? obj.data?.reasoning_content
  if (typeof text === 'string' && text) delta.content = text
  if (typeof reasoning === 'string' && reasoning) delta.reasoning_content = reasoning
  const finish = obj.finish_reason ?? (obj.done === true || obj.is_end === true ? 'stop' : null)
  if (!Object.keys(delta).length && !finish && !obj.usage) return null
  return {
    id: ctx.id,
    object: 'chat.completion.chunk',
    created: ctx.created,
    model: ctx.model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(obj.usage ? { usage: obj.usage } : {}),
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

function parseSseBlock (block) {
  const data = []
  for (const line of String(block).split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue
    if (line.startsWith('data:')) {
      let val = line.slice(5)
      if (val.startsWith(' ')) val = val.slice(1)
      data.push(val)
    }
  }
  return data.join('\n')
}

function findBlockEnd (buf) {
  const i1 = buf.indexOf('\n\n')
  const i2 = buf.indexOf('\r\n\r\n')
  if (i1 < 0 && i2 < 0) return null
  if (i2 >= 0 && (i1 < 0 || i2 < i1)) return { blockEnd: i2, next: i2 + 4 }
  return { blockEnd: i1, next: i1 + 2 }
}

/** 对外服务：OpenAI 请求 → Comate SSE / 聚合 JSON。 */
export async function serveComateChat ({ payload, entry, res, writeJson, signal, log } = {}) {
  const write = typeof writeJson === 'function' ? writeJson : defaultWriteJson
  const logFn = typeof log === 'function' ? log : () => {}
  const cred = entry?.adapter?.credentials || {}
  const token = String(cred.token || entry?.key || '').trim()
  if (!token) {
    return write(res, 502, { error: { message: '百度 Comate 凭据缺失（请配置 License JWT）', type: 'authentication_error' } })
  }
  const baseUrl = String(entry?.baseUrl || cred.baseUrl || COMATE_BASE_URL).replace(/\/+$/, '')
  const body = buildComateBody(payload, entry?.models?.[0]?.raw || 'auto-free')
  const fetchImpl = entry?.fetchImpl || globalThis.fetch
  const url = `${baseUrl}${COMATE_CHAT_PATH}`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('comate_timeout')), COMATE_TIMEOUT_MS)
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
      headers: buildComateHeaders({ token, clientId: cred.clientId || '', extraHeaders: entry?.extraHeaders || {} }),
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
  } catch (e) {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    if (signal?.aborted) {
      return write(res, 499, { error: { message: '请求已取消', type: 'aborted' } })
    }
    const msg = sanitizeErrorText(e)
    providerHealth.markFailure('comate', { status: 502, kind: 'server', message: msg })
    logFn('comate 上游请求失败：' + msg)
    return write(res, 502, { error: { message: 'Comate 上游请求失败：' + msg, type: 'upstream_error' } })
  }

  if (!upstream || !upstream.ok) {
    const status = upstream?.status || 502
    let text = ''
    try { text = await upstream.text() } catch { text = '' }
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    const cls = classifyUpstreamStatus(status, text)
    providerHealth.markFailure('comate', { status, kind: cls.kind, retryAfterSec: parseRetryAfterSec(upstream?.headers, 30), message: text || `HTTP ${status}` })
    const type = status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : 'upstream_error'
    return write(res, status >= 400 ? status : 502, {
      error: { message: `Comate 上游返回 HTTP ${status}: ${sanitizeErrorText(text)}`, type },
    })
  }
  providerHealth.markSuccess('comate', Date.now() - t0)

  if (!upstream.body) {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    return write(res, 502, { error: { message: 'Comate 上游响应体为空', type: 'upstream_error' } })
  }
  const ctx = { id: chunkId(), created: nowSec(), model: body.model }
  const wantStream = payload?.stream === true
  const reader = upstream.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let accText = ''
  let accReasoning = ''
  let finishReason = 'stop'
  let usage
  let done = false
  let reachedEof = false

  const emitChunk = (chunk) => {
    if (!chunk) return
    if (wantStream) {
      if (res.writableEnded || res.destroyed) return
      try { res.write(`data: ${JSON.stringify(chunk)}\n\n`) } catch { /* ignore */ }
    } else {
      const c0 = chunk.choices?.[0]
      if (typeof c0?.delta?.content === 'string') accText += c0.delta.content
      if (typeof c0?.delta?.reasoning_content === 'string') accReasoning += c0.delta.reasoning_content
      if (c0?.finish_reason) finishReason = c0.finish_reason
      if (chunk.usage) usage = chunk.usage
    }
  }

  const handle = (block) => {
    const data = parseSseBlock(block)
    if (!data) return
    if (data === '[DONE]') {
      done = true
      if (wantStream && !res.writableEnded && !res.destroyed) { try { res.write('data: [DONE]\n\n') } catch { /* ignore */ } }
      return
    }
    try {
      const parsed = JSON.parse(data)
      emitChunk(normalizeComateStreamEvent(parsed, ctx))
    } catch { /* ignore non-JSON frames */ }
  }

  try {
    if (wantStream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
    }
    while (!done && !(wantStream && (res.writableEnded || res.destroyed))) {
      const r = await reader.read()
      if (r.done) { reachedEof = true; break }
      buffer += decoder.decode(r.value, { stream: true })
      let b
      while ((b = findBlockEnd(buffer))) {
        handle(buffer.slice(0, b.blockEnd))
        buffer = buffer.slice(b.next)
        if (done || (wantStream && (res.writableEnded || res.destroyed))) break
      }
    }
    if (!done && !(wantStream && (res.writableEnded || res.destroyed))) {
      buffer += decoder.decode()
      if (buffer.trim()) handle(buffer)
    }
    if (wantStream) {
      if (!done && !res.writableEnded && !res.destroyed) { try { res.write('data: [DONE]\n\n') } catch { /* ignore */ } }
      if (!res.writableEnded && !res.destroyed) res.end()
    } else {
      const msg = { role: 'assistant', content: accText }
      if (accReasoning) msg.reasoning_content = accReasoning
      write(res, 200, {
        id: ctx.id,
        object: 'chat.completion',
        created: ctx.created,
        model: ctx.model,
        choices: [{ index: 0, message: msg, finish_reason: finishReason || 'stop' }],
        usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      })
    }
  } catch (e) {
    if (!res.headersSent) write(res, 502, { error: { message: safeErr(e), type: 'upstream_error' } })
    else { try { res.end() } catch { /* ignore */ } }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
    if (!reachedEof) {
      try { await reader.cancel() } catch { /* ignore */ }
    }
    try { reader.releaseLock?.() } catch { /* ignore */ }
  }
}

/** 构建百度 Comate 网关条目（仅在存在显式凭据时挂载，避免空账号报错）。 */
export async function buildComateEntries (ctx = {}) {
  const disabled = ctx?.disabled instanceof Set
    ? ctx.disabled
    : new Set(Array.isArray(ctx?.disabled) ? ctx.disabled : [])
  if (disabled.has('comate')) return []
  const creds = await readComateCredentials(ctx)
  if (!creds || !creds.token) return []
  const baseUrl = String(ctx.baseUrl || creds.baseUrl || COMATE_BASE_URL).replace(/\/+$/, '')
  let models = []
  try {
    if (typeof ctx?.pickChannelModels === 'function') models = ctx.pickChannelModels('comate', 'Comate') || []
  } catch { models = [] }
  if (!Array.isArray(models) || !models.length) {
    models = COMATE_DEFAULT_MODELS.map((m) => ({
      raw: m.raw,
      alias: `comate/${m.raw}`,
      displayName: `Comate · ${m.displayName}`,
    }))
  }
  return [{
    name: 'comate',
    label: '百度 Comate',
    displayPrefix: 'Comate',
    region: 'cn',
    baseUrl,
    key: '',
    extraHeaders: {},
    forceStream: true,
    isChannel: true,
    models,
    adapterName: 'comate',
    adapter: {
      serve: serveComateChat,
      credentials: creds,
    },
  }]
}
