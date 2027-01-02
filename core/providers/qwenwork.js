// core/providers/qwenwork.js — 千问办公（qwenwork / qwenwork-global）渠道自研适配模块
//
// 职责：
//   1) buildQwenworkEntries(ctx) / buildQwenworkEntry(ctx) —— 解析登录凭据（.cn / .ai 双站点）+ 目录与协议；
//   2) fetchQwenworkCatalog(ctx, cred) / fetchQwenworkModels(ctx, cred) —— 拉取 chat-modes 目录及元数据；
//   3) shapeQwenworkPayload(payload, m) —— 出站请求体最小规范化；
//   4) serveQwenworkChat(...) —— T1→T2 会话换取/续期/401 重试，并按模型声明的 format 分发到
//      openai/chat-completions、anthropic/messages、openai/responses、gemini 四种协议驱动。
//
// 说明：本模块为项目 100% 自研实现，不依赖或复制任何第三方插件代码。

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dpapiUnprotect, aesGcmOpenV10 } from '../dpapi.js'

export const QWENWORK_CN_ORIGIN = 'https://gateway.qwenwork.cn'
export const QWENWORK_INTL_ORIGIN = 'https://gateway.qwenwork.ai'
const DEFAULT_ORIGIN = QWENWORK_CN_ORIGIN
const APP_MODE = 'desktop'
const QW_VERSION = '2.9.1'
const FETCH_TIMEOUT_MS = 8000

export const QWENWORK_SESSION_PATH = '/api/desktop-sessions'
export const QWENWORK_EXCHANGE_PATH = '/v1/access-tokens/exchange'
export const QWENWORK_PAT_EXCHANGE_PATH = '/api/v1/jobToken/exchange'
export const QWENWORK_CHAT_PATH = '/v1/chat/completions'
export const QWENWORK_ANTHROPIC_PATH = '/v1/messages'
export const QWENWORK_RESPONSES_PATH = '/v1/responses'
export const QWENWORK_GEMINI_PATH = '/v1/contents'
const QWENWORK_TIMEOUT_MS = 120000
const QWENWORK_SESSION_TTL_SKEW_MS = 60000
const ANTHROPIC_VERSION = '2023-06-01'

function isObject (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function qwId () {
  try {
    return randomUUID()
  } catch {
    return 'xxxxxxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16))
  }
}

async function readJsonSafe (p, fallback = null) {
  try {
    if (!existsSync(p)) return fallback
    return JSON.parse(await readFile(p, 'utf8'))
  } catch {
    return fallback
  }
}

// 仅接受 https 且主机名是 qwenwork.cn / qwenwork.ai 或其子域
function isOfficialOrigin (value) {
  try {
    const u = new URL(String(value))
    if (u.protocol !== 'https:') return false
    const h = u.hostname.toLowerCase()
    return h === 'qwenwork.cn' || h.endsWith('.qwenwork.cn') ||
      h === 'qwenwork.ai' || h.endsWith('.qwenwork.ai')
  } catch {
    return false
  }
}

function siteOfOrigin (origin) {
  try {
    const h = new URL(String(origin)).hostname.toLowerCase()
    if (h === 'qwenwork.ai' || h.endsWith('.qwenwork.ai')) return 'global'
  } catch { /* ignore */ }
  return 'cn'
}

function normalizeOrigin (value, fallbackSite = 'cn') {
  const def = fallbackSite === 'global' ? QWENWORK_INTL_ORIGIN : DEFAULT_ORIGIN
  if (value && isOfficialOrigin(value)) return String(value).trim().replace(/\/+$/, '')
  return def
}

function normalizeFormat (raw) {
  const s = String(raw || '').trim().toLowerCase()
  if (s === 'anthropic/messages' || s === 'anthropic' || s === 'messages') return 'anthropic/messages'
  if (s === 'openai/responses' || s === 'responses') return 'openai/responses'
  if (s === 'gemini' || s === 'google/gemini') return 'gemini'
  return 'openai/chat-completions'
}

function formatCreditDisplay (rate) {
  const n = Number(rate)
  if (!Number.isFinite(n) || n < 0) return ''
  return `${Number(n.toFixed(4))}x`
}

function pickCredFromEntry (entry, fallbackSite = 'cn') {
  if (!isObject(entry)) return null
  const ordered = []
  if (entry.active === 'secondary') {
    if (isObject(entry.secondary)) ordered.push(entry.secondary)
    if (isObject(entry.primary)) ordered.push(entry.primary)
  } else {
    if (isObject(entry.primary)) ordered.push(entry.primary)
    if (isObject(entry.secondary)) ordered.push(entry.secondary)
  }
  if (isObject(entry.primaryCredential)) ordered.push(entry.primaryCredential)
  ordered.push(entry)
  for (const s of ordered) {
    const token = String(s.token || s.key || s.accessToken || '').trim()
    const pat = String(s.pat || s.personalToken || s.personal_token || '').trim()
    if (!token && !pat) continue
    const apiOrigin = String(s.apiOrigin || s.baseUrl || '').trim()
    const deviceId = String(s.deviceId || s.device_id || '').trim()
    const region = s.region ? String(s.region).trim().toLowerCase() : ''
    const isGlobal = region === 'global' || region === 'ai' || region === 'intl' ||
      (apiOrigin && siteOfOrigin(apiOrigin) === 'global')
    const site = isGlobal ? 'global' : fallbackSite
    return {
      token,
      pat,
      origin: normalizeOrigin(apiOrigin, site),
      deviceId,
      region: site,
      source: 'override',
    }
  }
  return null
}

async function readOverrideCredential (modelHome, targetSite = 'cn') {
  if (!modelHome) return null
  const wantGlobal = targetSite === 'global'
  const keys = wantGlobal ? ['qwenwork-global', 'qwenwork'] : ['qwenwork']
  for (const fname of ['auth-methods.json', 'channel-auth-methods.json']) {
    const doc = await readJsonSafe(join(modelHome, fname), null)
    if (!doc || typeof doc !== 'object') continue
    const map = fname === 'auth-methods.json' ? (doc.sources || doc) : (doc.channels || {})
    for (const k of keys) {
      const entry = map && map[k]
      if (!entry) continue
      const cred = pickCredFromEntry(entry, k === 'qwenwork-global' ? 'global' : 'cn')
      if (!cred) continue
      if (wantGlobal && cred.region !== 'global') continue
      if (!wantGlobal && cred.region === 'global') continue
      return cred
    }
  }
  return null
}

async function readLocalClientCredential (targetSite = 'cn') {
  if (process.platform !== 'win32') return null
  const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
  const dirNames = targetSite === 'global' ? ['QwenWorkGlobal', 'QwenWork'] : ['QwenWorkCN']
  for (const name of dirNames) {
    const dir = join(appData, name)
    const authFile = join(dir, 'auth-v2.dat')
    if (!existsSync(authFile)) continue
    try {
      const state = await readJsonSafe(join(dir, 'Local State'), null)
      const encKey = state && state.os_crypt && state.os_crypt.encrypted_key
      if (!encKey) continue
      const key = await dpapiUnprotect(encKey, { stripPrefix5: true, timeoutMs: 15000 })
      if (!key || key.length === 0) continue
      const blob = await readFile(authFile)
      const auth = JSON.parse(aesGcmOpenV10(blob, key).toString('utf8'))
      const token = String((auth && auth.token) || '').trim()
      if (!token) continue
      const apiOrigin = auth && auth.endpoints && auth.endpoints.apiOrigin
      const actualSite = apiOrigin ? siteOfOrigin(apiOrigin) : targetSite
      if (targetSite === 'global' && actualSite !== 'global') continue
      if (targetSite === 'cn' && actualSite === 'global') continue
      return {
        token,
        pat: '',
        origin: normalizeOrigin(apiOrigin, actualSite),
        deviceId: String((auth && auth.loginDeviceId) || '').trim(),
        region: actualSite,
        source: 'local-client',
        user: (auth && auth.user) || null,
      }
    } catch { /* 尝试下一个目录 */ }
  }
  return null
}

function isIsolatedHome (dir) {
  if (!dir) return false
  const low = String(dir).replace(/\\/g, '/').toLowerCase()
  return low.includes('/temp/') || low.includes('/tmp/') || low.includes('/appdata/local/temp')
}

async function readQwenworkCredential (modelHome, targetSite = 'cn', dshHome = '') {
  try {
    const ov = await readOverrideCredential(modelHome, targetSite)
    if (ov) return ov
  } catch { /* ignore */ }
  // 隔离测试目录不要读取宿主真实桌面客户端凭据
  if (isIsolatedHome(modelHome) || isIsolatedHome(dshHome)) return null
  try {
    const lc = await readLocalClientCredential(targetSite)
    if (lc) return lc
  } catch { /* ignore */ }
  return null
}

async function exchangePatForHostToken (origin, pat, fetchImpl = globalThis.fetch, signal) {
  const res = await fetchImpl(origin + QWENWORK_PAT_EXCHANGE_PATH, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-QwenWork-App-Mode': APP_MODE,
      'X-QwenWork-Version': QW_VERSION,
      'User-Agent': `qwenwork/${QW_VERSION}`,
    },
    body: JSON.stringify({ personal_token: pat }),
    signal,
  })
  const text = await res.text().catch(() => '')
  if (!res.ok) {
    const err = new Error(`千问办公 PAT 换取令牌失败 HTTP ${res.status}`)
    err.status = res.status
    throw err
  }
  let doc = null
  try { doc = JSON.parse(text) } catch { /* ignore */ }
  const tok = String(doc?.token || doc?.access_token || doc?.data?.token || doc?.data?.access_token || '').trim()
  if (!tok) throw new Error('千问办公 PAT 未返回有效令牌')
  return tok
}

async function resolveHostToken (cred, fetchImpl, signal, originOverride = '') {
  if (cred.token) return cred.token
  if (cred.pat) {
    const tok = await exchangePatForHostToken(normalizeOrigin(originOverride || cred.origin, cred.region || 'cn'), cred.pat, fetchImpl, signal)
    try { cred.token = tok } catch { /* ignore frozen cred */ }
    return tok
  }
  return ''
}

// ---------------------------------------------------------------------------
// 在线目录（chat-modes-v2）及协议缓存
// ---------------------------------------------------------------------------
const catalogFormatCache = new Map() // key: origin|tokTail -> { at, formats: Map<model, format> }
const CATALOG_CACHE_TTL_MS = 10 * 60 * 1000

export async function fetchQwenworkCatalog (ctx, cred) {
  try {
    const c = cred || (await readQwenworkCredential(ctx?.modelHome, ctx?.region || 'cn', ctx?.dshHome))
    if (!c || (!c.token && !c.pat)) return []
    const fetchImpl = ctx?.fetchImpl || globalThis.fetch
    const origin = normalizeOrigin(c.origin, c.region || 'cn')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    let json
    try {
      const hostTok = await resolveHostToken(c, fetchImpl, controller.signal)
      if (!hostTok) return []
      const res = await fetchImpl(origin + '/api/desktop/chat-modes', {
        headers: {
          Authorization: 'Bearer ' + hostTok,
          Accept: 'application/json',
          'X-QwenWork-App-Mode': APP_MODE,
          'X-QwenWork-Version': QW_VERSION,
          'X-QwenWork-Device-Id': c.deviceId || '',
        },
        signal: controller.signal,
      })
      if (!res.ok) return []
      json = await res.json()
    } finally {
      clearTimeout(timer)
    }
    const catalog = Array.isArray(json?.catalog)
      ? json.catalog
      : (Array.isArray(json?.data?.catalog) ? json.data.catalog : [])
    const entryName = c.region === 'global' ? 'qwenwork-global' : 'qwenwork'
    const out = []
    const seen = new Set()
    const formats = {}
    for (const item of catalog) {
      if (!item || item.enable === false || !item.key) continue
      const key = String(item.key)
      if (seen.has(key)) continue
      seen.add(key)
      const fmt = normalizeFormat(item.format || item.api_format || item.protocol || item.api_protocol)
      formats[key] = fmt
      const name = (item.i18n?.display_name?.zh || item.i18n?.display_name?.en) || key
      const cw = Number(item.max_input_tokens) || 0
      const outMax = Number(item.max_output_tokens) || 0
      const rate = Number(item.price_factor)
      const hasRate = Number.isFinite(rate) && rate >= 0
      const creditDisplay = hasRate ? formatCreditDisplay(rate) : ''
      const row = {
        id: key,
        raw: key,
        alias: `${entryName}/${key}`,
        displayName: String(name),
        format: fmt,
        ...(cw > 0 ? { contextWindow: cw } : {}),
        ...(outMax > 0 ? { maxOutputTokens: outMax } : {}),
        ...(hasRate ? { creditMultiplier: rate, creditDisplay } : {}),
        ...(item.is_vl === true ? { multimodal: true } : {}),
        ...(item.is_reasoning === true ? { reasoning: true } : {}),
      }
      out.push(row)
    }
    if (c.token) {
      catalogFormatCache.set(`${origin}|${c.token.slice(-16)}`, { at: Date.now(), formats })
    }
    return out
  } catch {
    return []
  }
}

export async function fetchQwenworkModels (ctx, cred) {
  return fetchQwenworkCatalog(ctx, cred)
}

async function buildSingleQwenworkEntry (ctx, site) {
  const entryName = site === 'global' ? 'qwenwork-global' : 'qwenwork'
  const label = site === 'global' ? '千问办公国际站' : '千问办公'
  const displayPrefix = site === 'global' ? '千问办公国际' : '千问办公'
  try {
    if (!ctx || (ctx.disabled && typeof ctx.disabled.has === 'function' && ctx.disabled.has(entryName))) return null
    const cred = await readQwenworkCredential(ctx.modelHome, site, ctx.dshHome)
    if (!cred || (!cred.token && !cred.pat)) return null
    const isIso = isIsolatedHome(ctx.modelHome) || isIsolatedHome(ctx.dshHome)
    const pick = typeof ctx.pickChannelModels === 'function' ? ctx.pickChannelModels : null
    let models = pick ? pick(entryName, displayPrefix) : []
    if (!Array.isArray(models)) models = []
    const modelFormats = {}
    let catalogMeta = []
    // 非隔离模式下尽量拉取最新 chat-modes（同时拿 format、倍率、上下文、多模态能力）
    if (!isIso || ctx.fetchImpl) {
      catalogMeta = await fetchQwenworkCatalog({ ...ctx, region: site }, cred)
      for (const m of catalogMeta) {
        if (m.format) modelFormats[m.raw] = m.format
      }
    }
    if (!models.length && catalogMeta.length) models = catalogMeta
    if (!models.length) return null
    const modelMeta = {}
    for (const m of catalogMeta) {
      let cleanName = String(m.displayName || '').trim()
      if (cleanName && displayPrefix) {
        if (cleanName.startsWith(`${displayPrefix} · `)) cleanName = cleanName.slice(displayPrefix.length + 3).trim()
        else if (cleanName.startsWith(`${displayPrefix} `)) cleanName = cleanName.slice(displayPrefix.length + 1).trim()
      }
      modelMeta[m.raw] = {
        ...(cleanName ? { name: cleanName } : {}),
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
        ...(typeof m.creditMultiplier === 'number' ? { creditMultiplier: m.creditMultiplier, creditDisplay: m.creditDisplay } : {}),
        ...(m.multimodal ? { multimodal: true } : {}),
        ...(m.reasoning ? { reasoning: true } : {}),
        ...(m.format ? { format: m.format } : {}),
      }
    }
    const baseOrigin = normalizeOrigin(cred.origin, site)
    return {
      name: entryName,
      label,
      displayPrefix,
      // 保持 baseUrl 为网关 origin（不带尾斜杠或 /v1），具体路径由协议驱动决定
      baseUrl: baseOrigin,
      key: cred.token || '',
      extraHeaders: { 'X-QwenWork-App-Mode': APP_MODE, 'X-QwenWork-Device-Id': cred.deviceId || '' },
      forceStream: false,
      isChannel: true,
      adapterName: 'qwenwork',
      adapter: {
        serve: serveQwenworkChat,
        credentials: {
          token: cred.token || '',
          ...(cred.pat ? { pat: cred.pat } : {}),
          origin: baseOrigin,
          region: site,
          deviceId: cred.deviceId || '',
          modelFormats,
        },
      },
      modelMeta,
      models,
    }
  } catch {
    return null
  }
}

export async function buildQwenworkEntries (ctx) {
  const out = []
  for (const site of ['cn', 'global']) {
    const entry = await buildSingleQwenworkEntry(ctx, site)
    if (entry) out.push(entry)
  }
  return out
}

export async function buildQwenworkEntry (ctx) {
  const cn = await buildSingleQwenworkEntry(ctx, 'cn')
  if (cn) return cn
  return buildSingleQwenworkEntry(ctx, 'global')
}

export function shapeQwenworkPayload (payload, upstreamModel) {
  const src = isObject(payload) ? payload : {}
  const out = { ...src }
  if (upstreamModel) out.model = String(upstreamModel)
  for (const key of ['thinking', 'provider', 'metadata']) {
    if (key in out) delete out[key]
  }
  return out
}

// ---------------------------------------------------------------------------
// T1 -> T2 会话凭证经纪（含半衰期轮换、singleflight、401 精准失效）
// ---------------------------------------------------------------------------
const sessionCache = new Map()
const sessionInflight = new Map()

function cacheKeyOf (origin, hostToken) {
  return `${origin}|${String(hostToken || '').slice(-16)}`
}

async function rotateT2Session (existing, fetchImpl, signal) {
  const res = await fetchImpl(existing.baseUrl + QWENWORK_EXCHANGE_PATH, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + existing.accessToken,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-QwenWork-App-Mode': APP_MODE,
      'X-QwenWork-Version': QW_VERSION,
      'User-Agent': `qwenwork/${QW_VERSION}`,
    },
    body: JSON.stringify({ session_id: existing.sessionId }),
    signal,
  })
  if (!res.ok) return null
  let doc = null
  try { doc = await res.json() } catch { return null }
  const access = String(doc?.access_token || doc?.accessToken || '')
  if (!access) return null
  const ttlMs = Number(doc?.ttl_ms || 0) || existing.ttlMs || 3600000
  const expiresAtMs = Number(doc?.expires_at_ms || 0) || (Date.now() + ttlMs)
  return {
    accessToken: access,
    baseUrl: String(doc?.base_url || doc?.baseUrl || existing.baseUrl).replace(/\/+$/, ''),
    sessionId: String(doc?.session_id || existing.sessionId || ''),
    ttlMs,
    mintedAtMs: Date.now(),
    expiresAtMs,
  }
}

async function mintSession (origin, hostToken, fetchImpl, signal, { forceFresh = false } = {}) {
  const key = cacheKeyOf(origin, hostToken)
  if (!forceFresh) {
    const hit = sessionCache.get(key)
    const now = Date.now()
    if (hit && hit.expiresAtMs - QWENWORK_SESSION_TTL_SKEW_MS > now) {
      // 过半TTL时尝试原地轮换（经 sessionInflight 合并并发轮换），失败继续复用旧令牌直至真正临期
      if (hit.ttlMs > 0 && now > hit.mintedAtMs + hit.ttlMs / 2) {
        const rotKey = `${key}#rotate`
        let rotPromise = sessionInflight.get(rotKey)
        if (!rotPromise) {
          rotPromise = rotateT2Session(hit, fetchImpl, signal)
            .then((rotated) => {
              if (rotated) {
                sessionCache.set(key, rotated)
                return rotated
              }
              return hit
            })
            .catch(() => hit)
            .finally(() => {
              if (sessionInflight.get(rotKey) === rotPromise) sessionInflight.delete(rotKey)
            })
          sessionInflight.set(rotKey, rotPromise)
        }
        return rotPromise
      }
      return hit
    }
  } else {
    sessionCache.delete(key)
  }
  const inflight = sessionInflight.get(key)
  if (inflight && !forceFresh) return inflight
  const promise = (async () => {
    const res = await fetchImpl(origin + QWENWORK_SESSION_PATH, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + hostToken,
        'X-QwenWork-App-Mode': APP_MODE,
        'X-QwenWork-Version': QW_VERSION,
        'X-QwenWork-Platform': 'windows',
        'X-QwenWork-Arch': 'x64',
        'X-QwenWork-Channel': 'stable',
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': `qwenwork/${QW_VERSION}`,
      },
      body: JSON.stringify({ session_id: qwId() }),
      signal,
    })
    const text = await res.text()
    if (!res.ok) {
      const err = new Error('千问办公会话换取失败 HTTP ' + res.status + '：' + text.slice(0, 200))
      err.status = res.status
      throw err
    }
    let doc
    try { doc = JSON.parse(text) } catch { throw new Error('千问办公会话返回不是 JSON') }
    const access = String(doc.access_token || doc.accessToken || '')
    const base = String(doc.base_url || doc.baseUrl || '').replace(/\/+$/, '')
    if (!access || !base) throw new Error('千问办公会话返回缺少 access_token/base_url')
    const ttlMs = Number(doc.ttl_ms || 0) || 3600000
    const out = {
      accessToken: access,
      baseUrl: base,
      sessionId: String(doc.session_id || ''),
      ttlMs,
      mintedAtMs: Date.now(),
      expiresAtMs: Number(doc.expires_at_ms || 0) || (Date.now() + ttlMs),
    }
    sessionCache.set(key, out)
    return out
  })()
  sessionInflight.set(key, promise)
  try { return await promise } finally {
    if (sessionInflight.get(key) === promise) sessionInflight.delete(key)
  }
}

export function clearQwenworkSessionCache () {
  sessionCache.clear()
  sessionInflight.clear()
}

// ---------------------------------------------------------------------------
// OpenAI Chat ⇄ Anthropic Messages 协议转换（自研）
// ---------------------------------------------------------------------------
function contentToAnthropicBlocks (content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  if (!Array.isArray(content)) return []
  const out = []
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) out.push({ type: 'text', text: part })
    } else if (part?.type === 'text' && typeof part.text === 'string') {
      out.push({ type: 'text', text: part.text })
    } else if (part?.type === 'image_url' && part.image_url?.url) {
      const u = String(part.image_url.url)
      const m = /^data:([^;]+);base64,(.+)$/i.exec(u)
      if (m) out.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } })
      else out.push({ type: 'image', source: { type: 'url', url: u } })
    }
  }
  return out
}

export function openaiToAnthropicRequest (payload, model) {
  const src = isObject(payload) ? payload : {}
  const sysParts = []
  const messages = []
  for (const raw of Array.isArray(src.messages) ? src.messages : []) {
    if (!isObject(raw)) continue
    const role = String(raw.role || '').toLowerCase()
    if (role === 'system' || role === 'developer') {
      const t = typeof raw.content === 'string'
        ? raw.content
        : (Array.isArray(raw.content) ? raw.content.map((x) => (typeof x === 'string' ? x : (x?.text || ''))).join('') : '')
      if (t.trim()) sysParts.push(t)
      continue
    }
    if (role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: String(raw.tool_call_id || raw.toolCallId || ''),
        content: typeof raw.content === 'string' ? raw.content : JSON.stringify(raw.content || ''),
      }
      const prev = messages[messages.length - 1]
      if (prev && prev.role === 'user' && Array.isArray(prev.content) && prev.content.some((b) => b.type === 'tool_result')) {
        prev.content.push(block)
      } else {
        messages.push({ role: 'user', content: [block] })
      }
      continue
    }
    if (role === 'assistant') {
      const blocks = []
      if (typeof raw.reasoning_content === 'string' && raw.reasoning_content) {
        blocks.push({ type: 'thinking', thinking: raw.reasoning_content })
      }
      blocks.push(...contentToAnthropicBlocks(raw.content))
      if (Array.isArray(raw.tool_calls)) {
        for (const tc of raw.tool_calls) {
          const fn = tc?.function || tc
          if (!fn?.name) continue
          let input = {}
          if (typeof fn.arguments === 'string') {
            try { input = JSON.parse(fn.arguments || '{}') } catch { input = {} }
          } else if (isObject(fn.arguments)) {
            input = fn.arguments
          }
          blocks.push({
            type: 'tool_use',
            id: String(tc.id || `toolu_${qwId().slice(0, 12)}`),
            name: String(fn.name),
            input,
          })
        }
      }
      if (blocks.length) messages.push({ role: 'assistant', content: blocks })
      continue
    }
    const blocks = contentToAnthropicBlocks(raw.content)
    if (!blocks.length) blocks.push({ type: 'text', text: '' })
    const prev = messages[messages.length - 1]
    if (prev && prev.role === 'user' && Array.isArray(prev.content) && !prev.content.some((b) => b.type === 'tool_result')) {
      prev.content.push(...blocks)
    } else {
      messages.push({ role: 'user', content: blocks })
    }
  }
  const reqMax = Number(src.max_tokens ?? src.max_completion_tokens)
  const maxTokens = Number.isFinite(reqMax) && reqMax > 0 ? Math.floor(reqMax) : 8192
  const out = {
    model: String(model || src.model || ''),
    max_tokens: maxTokens,
    messages,
    stream: true,
  }
  if (sysParts.length) out.system = sysParts.join('\n\n')
  if (typeof src.temperature === 'number' && Number.isFinite(src.temperature)) out.temperature = src.temperature
  if (typeof src.top_p === 'number' && Number.isFinite(src.top_p) && src.top_p > 0) out.top_p = src.top_p
  if (Array.isArray(src.stop) && src.stop.length) out.stop_sequences = src.stop.map(String)
  else if (typeof src.stop === 'string' && src.stop) out.stop_sequences = [src.stop]
  if (Array.isArray(src.tools) && src.tools.length) {
    out.tools = src.tools.map((t) => {
      const fn = t?.function || t
      if (!fn?.name) return null
      return {
        name: String(fn.name),
        description: String(fn.description || ''),
        input_schema: isObject(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
      }
    }).filter(Boolean)
  }
  return out
}

function mapAnthropicStopReason (reason) {
  if (reason === 'tool_use') return 'tool_calls'
  if (reason === 'max_tokens') return 'length'
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'stop'
  return reason ? 'stop' : null
}

function makeOpenAiChunk (ctx, delta, finishReason = null, usage) {
  return {
    id: ctx.id,
    object: 'chat.completion.chunk',
    created: ctx.created,
    model: ctx.model,
    choices: [{ index: 0, delta: delta || {}, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  }
}

export function createAnthropicToOpenAiTranslator (ctx) {
  const toolIdxByBlock = new Map()
  let nextToolIdx = 0
  let inTokens = 0
  let outTokens = 0
  let finishReason = null
  let content = ''
  let reasoning = ''
  const aggTools = []

  return {
    pushEvent (eventName, obj) {
      const chunks = []
      if (!isObject(obj)) return chunks
      const type = obj.type || eventName
      if (type === 'message_start') {
        const u = obj.message?.usage
        if (u) inTokens = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0)
        return chunks
      }
      if (type === 'content_block_start') {
        const cb = obj.content_block
        if (cb?.type === 'tool_use') {
          const idx = nextToolIdx++
          const blockIdx = Number.isInteger(obj.index) ? obj.index : idx
          toolIdxByBlock.set(blockIdx, idx)
          const id = String(cb.id || `call_${qwId().slice(0, 12)}`)
          const name = String(cb.name || '')
          aggTools[idx] = { id, name, arguments: '' }
          chunks.push(makeOpenAiChunk(ctx, {
            tool_calls: [{ index: idx, id, type: 'function', function: { name, arguments: '' } }],
          }))
        }
        return chunks
      }
      if (type === 'content_block_delta') {
        const d = obj.delta
        if (d?.type === 'text_delta' && typeof d.text === 'string' && d.text) {
          content += d.text
          chunks.push(makeOpenAiChunk(ctx, { content: d.text }))
        } else if (d?.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking) {
          reasoning += d.thinking
          chunks.push(makeOpenAiChunk(ctx, { reasoning_content: d.thinking }))
        } else if (d?.type === 'input_json_delta' && typeof d.partial_json === 'string') {
          const idx = toolIdxByBlock.get(obj.index) ?? 0
          if (aggTools[idx]) aggTools[idx].arguments += d.partial_json
          chunks.push(makeOpenAiChunk(ctx, {
            tool_calls: [{ index: idx, function: { arguments: d.partial_json } }],
          }))
        }
        return chunks
      }
      if (type === 'message_delta') {
        if (obj.usage?.output_tokens != null) outTokens = Number(obj.usage.output_tokens) || 0
        if (obj.delta?.stop_reason) finishReason = mapAnthropicStopReason(obj.delta.stop_reason)
        return chunks
      }
      if (type === 'error') {
        const msg = obj.error?.message || obj.message || 'Anthropic 上游流错误'
        throw new Error(String(msg))
      }
      return chunks
    },
    finish () {
      const usage = { prompt_tokens: inTokens, completion_tokens: outTokens, total_tokens: inTokens + outTokens }
      const fr = aggTools.length > 0 ? 'tool_calls' : (finishReason || 'stop')
      return {
        chunks: [
          makeOpenAiChunk(ctx, {}, fr),
          { id: ctx.id, object: 'chat.completion.chunk', created: ctx.created, model: ctx.model, choices: [], usage },
        ],
        completion: {
          id: ctx.id,
          object: 'chat.completion',
          created: ctx.created,
          model: ctx.model,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content,
              ...(reasoning ? { reasoning_content: reasoning } : {}),
              ...(aggTools.length ? { tool_calls: aggTools.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.arguments || '{}' } })) } : {}),
            },
            finish_reason: fr,
          }],
          usage,
        },
      }
    },
  }
}

// ---------------------------------------------------------------------------
// OpenAI Chat ⇄ OpenAI Responses / Gemini 轻适配
// ---------------------------------------------------------------------------
function openaiToResponsesRequest (payload, model) {
  const src = isObject(payload) ? payload : {}
  const instructions = []
  const input = []
  for (const m of Array.isArray(src.messages) ? src.messages : []) {
    if (!isObject(m)) continue
    if (m.role === 'system' || m.role === 'developer') {
      const t = typeof m.content === 'string' ? m.content : ''
      if (t.trim()) instructions.push(t)
      continue
    }
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: String(m.tool_call_id || ''), output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '') })
      continue
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      if (typeof m.content === 'string' && m.content) input.push({ role: 'assistant', content: [{ type: 'output_text', text: m.content }] })
      for (const tc of m.tool_calls) {
        const fn = tc?.function || tc
        if (fn?.name) input.push({ type: 'function_call', call_id: String(tc.id || qwId()), name: String(fn.name), arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {}) })
      }
      continue
    }
    const text = typeof m.content === 'string'
      ? m.content
      : (Array.isArray(m.content) ? m.content.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('') : '')
    input.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text }] })
  }
  const out = { model: String(model || src.model || ''), input, stream: true }
  if (instructions.length) out.instructions = instructions.join('\n\n')
  const maxT = Number(src.max_tokens ?? src.max_completion_tokens)
  if (Number.isFinite(maxT) && maxT > 0) out.max_output_tokens = Math.floor(maxT)
  if (Array.isArray(src.tools) && src.tools.length) {
    out.tools = src.tools.map((t) => {
      const fn = t?.function || t
      if (!fn?.name) return null
      return { type: 'function', name: String(fn.name), description: String(fn.description || ''), parameters: isObject(fn.parameters) ? fn.parameters : { type: 'object', properties: {} } }
    }).filter(Boolean)
  }
  return out
}

function openaiToGeminiRequest (payload, model) {
  const src = isObject(payload) ? payload : {}
  const sysParts = []
  const contents = []
  for (const m of Array.isArray(src.messages) ? src.messages : []) {
    if (!isObject(m)) continue
    const text = typeof m.content === 'string'
      ? m.content
      : (Array.isArray(m.content) ? m.content.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('') : '')
    if (m.role === 'system' || m.role === 'developer') {
      if (text.trim()) sysParts.push(text)
    } else {
      contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text }] })
    }
  }
  const out = { model: String(model || src.model || ''), stream: true, contents }
  if (sysParts.length) out.systemInstruction = { parts: [{ text: sysParts.join('\n\n') }] }
  return out
}

function makeUpstreamHeaders (session, reqId, extra = {}) {
  return {
    Authorization: 'Bearer ' + session.accessToken,
    'x-session-id': session.sessionId,
    'x-mm-client-request-id': reqId,
    'x-mm-client-trace-id': reqId.replace(/-/g, ''),
    'x-mm-client-request-source': 'qwenwork_desktop',
    'x-mm-device-type': 'windows',
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...extra,
  }
}

function parseSseFrames (raw) {
  const frames = []
  const blocks = String(raw || '').split(/\r?\n\r?\n/)
  for (const block of blocks) {
    if (!block.trim()) continue
    let event = ''
    const data = []
    for (const ln of block.split(/\r?\n/)) {
      const t = ln.trim()
      if (!t || t.startsWith(':')) continue
      if (t.startsWith('event:')) event = t.slice(6).trim()
      else if (t.startsWith('data:')) data.push(t.slice(5).trim())
    }
    if (data.length) frames.push({ event, data: data.join('\n') })
  }
  return frames
}

async function * iterSseFrames (body, signal) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let reachedDone = false
  try {
    for (;;) {
      if (signal?.aborted) break
      const { done, value } = await reader.read()
      if (done) { reachedDone = true; break }
      buf += decoder.decode(value, { stream: true })
      for (;;) {
        const i1 = buf.indexOf('\n\n')
        const i2 = buf.indexOf('\r\n\r\n')
        const useCrlf = i2 >= 0 && (i1 < 0 || i2 < i1)
        const idx = useCrlf ? i2 : i1
        if (idx < 0) break
        const block = buf.slice(0, idx)
        buf = buf.slice(idx + (useCrlf ? 4 : 2))
        let event = ''
        const data = []
        for (const ln of block.split(/\r?\n/)) {
          const t = ln.trim()
          if (!t || t.startsWith(':')) continue
          if (t.startsWith('event:')) event = t.slice(6).trim()
          else if (t.startsWith('data:')) data.push(t.slice(5).trim())
        }
        if (data.length) yield { event, data: data.join('\n') }
      }
    }
    if (reachedDone) {
      buf += decoder.decode()
      for (const f of parseSseFrames(buf)) yield f
    }
  } finally {
    if (!reachedDone) {
      try { await reader.cancel() } catch { /* ignore */ }
    }
    try { reader.releaseLock?.() } catch { /* ignore */ }
  }
}

function mergeOpenAiToolCall (map, tc) {
  if (!isObject(tc)) return
  const index = Number.isInteger(tc.index) ? tc.index : map.size
  const cur = map.get(index) || { index, id: '', name: '', arguments: '' }
  if (typeof tc.id === 'string' && tc.id) cur.id = tc.id
  const fn = isObject(tc.function) ? tc.function : null
  if (fn) {
    if (typeof fn.name === 'string' && fn.name && !cur.name) cur.name = fn.name
    if (typeof fn.arguments === 'string') cur.arguments += fn.arguments
  }
  map.set(index, cur)
}

function sendRateLimit (write, res, upstream, text) {
  const ra = upstream.headers?.get?.('retry-after')
  if (ra && typeof res?.setHeader === 'function' && !res.headersSent) {
    res.setHeader('Retry-After', ra)
  }
  return write(res, 429, { error: { message: ('千问办公上游限流：' + text).slice(0, 400), type: 'rate_limit_error' } })
}

function writeSseHeaders (res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
}

async function resolveModelFormat (cred, model, fetchImpl, signal, originOverride = '') {
  const mKey = String(model || '').trim()
  if (cred.modelFormats && cred.modelFormats[mKey]) return normalizeFormat(cred.modelFormats[mKey])
  const effOrigin = normalizeOrigin(originOverride || cred.origin, cred.region || 'cn')
  const ck = cacheKeyOf(effOrigin, cred.token || '')
  const cached = catalogFormatCache.get(ck)
  if (cached && (Date.now() - cached.at) < CATALOG_CACHE_TTL_MS && cached.formats[mKey]) {
    return normalizeFormat(cached.formats[mKey])
  }
  try {
    const items = await fetchQwenworkCatalog({ fetchImpl, region: cred.region || 'cn' }, { ...cred, origin: effOrigin })
    const map = {}
    for (const it of items) if (it.format) map[it.raw] = it.format
    if (Object.keys(map).length) {
      try { cred.modelFormats = { ...(cred.modelFormats || {}), ...map } } catch { /* ignore frozen cred */ }
      if (map[mKey]) return normalizeFormat(map[mKey])
    }
  } catch { /* fallback openai/chat-completions */ }
  return 'openai/chat-completions'
}

export async function serveQwenworkChat ({ payload, entry, res, writeJson, signal, log } = {}) {
  const write = typeof writeJson === 'function' ? writeJson : (r, s, b) => { r.statusCode = s; r.end(JSON.stringify(b)) }
  const logFn = typeof log === 'function' ? log : () => {}
  if (signal?.aborted) {
    return write(res, 499, { error: { message: '请求已取消', type: 'aborted' } })
  }
  const cred = entry?.adapter?.credentials || {}
  const origin = normalizeOrigin(cred.origin || entry?.baseUrl || DEFAULT_ORIGIN, cred.region || 'cn')
  const fetchImpl = entry?.fetchImpl || globalThis.fetch
  const ac = new AbortController()
  const timer = setTimeout(() => { try { ac.abort() } catch { /* ignore */ } }, QWENWORK_TIMEOUT_MS)
  const onAbort = () => { try { ac.abort() } catch { /* ignore */ } }
  if (signal) { try { signal.addEventListener('abort', onAbort, { once: true }) } catch { /* ignore */ } }

  try {
    const hostToken = await resolveHostToken(cred, fetchImpl, ac.signal, origin)
    if (!hostToken) return write(res, 502, { error: { message: '千问办公凭据缺失', type: 'upstream_error' } })
    const model = String(payload?.model || '')
    const format = await resolveModelFormat(cred, model, fetchImpl, ac.signal, origin)
    const wantStream = payload?.stream === true

    const sendOnce = async (forceFresh) => {
      const session = await mintSession(origin, hostToken, fetchImpl, ac.signal, { forceFresh })
      const reqId = qwId()
      if (format === 'anthropic/messages') {
        const body = openaiToAnthropicRequest(payload, model)
        return fetchImpl(session.baseUrl + QWENWORK_ANTHROPIC_PATH, {
          method: 'POST',
          headers: makeUpstreamHeaders(session, reqId, { 'anthropic-version': ANTHROPIC_VERSION }),
          body: JSON.stringify(body),
          signal: ac.signal,
        })
      }
      if (format === 'openai/responses') {
        const body = openaiToResponsesRequest(payload, model)
        return fetchImpl(session.baseUrl + QWENWORK_RESPONSES_PATH, {
          method: 'POST',
          headers: makeUpstreamHeaders(session, reqId),
          body: JSON.stringify(body),
          signal: ac.signal,
        })
      }
      if (format === 'gemini') {
        const body = openaiToGeminiRequest(payload, model)
        return fetchImpl(session.baseUrl + QWENWORK_GEMINI_PATH, {
          method: 'POST',
          headers: makeUpstreamHeaders(session, reqId),
          body: JSON.stringify(body),
          signal: ac.signal,
        })
      }
      const body = shapeQwenworkPayload(payload, model)
      body.stream = true
      return fetchImpl(session.baseUrl + QWENWORK_CHAT_PATH, {
        method: 'POST',
        headers: makeUpstreamHeaders(session, reqId),
        body: JSON.stringify(body),
        signal: ac.signal,
      })
    }

    let upstream = await sendOnce(false)
    // T2 过期/被踢时失效缓存并重试一次
    if (upstream.status === 401) {
      try { await upstream.body?.cancel?.() } catch { /* ignore */ }
      upstream = await sendOnce(true)
    }
    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '')
      logFn('qwenwork 上游 HTTP ' + upstream.status)
      if (upstream.status === 429) return sendRateLimit(write, res, upstream, text)
      return write(res, upstream.status === 401 ? 401 : 502, {
        error: { message: ('千问办公上游 HTTP ' + upstream.status + ' ' + text).slice(0, 400), type: 'upstream_error' },
      })
    }

    const ctx = { id: 'chatcmpl-' + qwId().slice(0, 12), created: Math.floor(Date.now() / 1000), model }

    // -------- Anthropic Messages 转译 --------
    if (format === 'anthropic/messages') {
      const tr = createAnthropicToOpenAiTranslator(ctx)
      if (wantStream) {
        writeSseHeaders(res)
        res.write(`data: ${JSON.stringify(makeOpenAiChunk(ctx, { role: 'assistant' }))}\n\n`)
      }
      for await (const frame of iterSseFrames(upstream.body, ac.signal)) {
        if (frame.data === '[DONE]') break
        let obj
        try { obj = JSON.parse(frame.data) } catch { continue }
        let chunks
        try {
          chunks = tr.pushEvent(frame.event, obj)
        } catch (err) {
          if (wantStream) {
            res.write(`data: ${JSON.stringify({ error: { message: String(err?.message || err), type: 'upstream_error' } })}\n\n`)
            res.write('data: [DONE]\n\n')
            res.end()
            return
          }
          throw err
        }
        if (wantStream) {
          for (const ch of chunks) res.write(`data: ${JSON.stringify(ch)}\n\n`)
        }
      }
      const fin = tr.finish()
      if (wantStream) {
        for (const ch of fin.chunks) res.write(`data: ${JSON.stringify(ch)}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      return write(res, 200, fin.completion)
    }

    // -------- OpenAI Responses 转译 --------
    if (format === 'openai/responses') {
      let content = ''
      let reasoning = ''
      const calls = []
      const callIdxByKey = new Map()
      let usage = null
      if (wantStream) {
        writeSseHeaders(res)
        res.write(`data: ${JSON.stringify(makeOpenAiChunk(ctx, { role: 'assistant' }))}\n\n`)
      }
      for await (const frame of iterSseFrames(upstream.body, ac.signal)) {
        if (frame.data === '[DONE]') break
        let obj
        try { obj = JSON.parse(frame.data) } catch { continue }
        const t = obj.type || frame.event
        if (t === 'response.output_text.delta' && typeof obj.delta === 'string') {
          content += obj.delta
          if (wantStream) res.write(`data: ${JSON.stringify(makeOpenAiChunk(ctx, { content: obj.delta }))}\n\n`)
        } else if (t === 'response.reasoning_summary_text.delta' && typeof obj.delta === 'string') {
          reasoning += obj.delta
          if (wantStream) res.write(`data: ${JSON.stringify(makeOpenAiChunk(ctx, { reasoning_content: obj.delta }))}\n\n`)
        } else if (t === 'response.output_item.added' && obj.item?.type === 'function_call') {
          const idx = calls.length
          calls.push({ id: obj.item.call_id || obj.item.id || `call_${idx}`, name: obj.item.name || '', arguments: '' })
          if (obj.output_index != null) callIdxByKey.set(`oi:${obj.output_index}`, idx)
          if (obj.item.id) callIdxByKey.set(`id:${obj.item.id}`, idx)
          if (obj.item.call_id) callIdxByKey.set(`cid:${obj.item.call_id}`, idx)
          if (wantStream) res.write(`data: ${JSON.stringify(makeOpenAiChunk(ctx, { tool_calls: [{ index: idx, id: calls[idx].id, type: 'function', function: { name: calls[idx].name, arguments: '' } }] }))}\n\n`)
        } else if (t === 'response.function_call_arguments.delta' && typeof obj.delta === 'string' && calls.length) {
          const idx = (obj.item_id && callIdxByKey.has(`id:${obj.item_id}`))
            ? callIdxByKey.get(`id:${obj.item_id}`)
            : (obj.output_index != null && callIdxByKey.has(`oi:${obj.output_index}`))
              ? callIdxByKey.get(`oi:${obj.output_index}`)
              : (obj.call_id && callIdxByKey.has(`cid:${obj.call_id}`))
                ? callIdxByKey.get(`cid:${obj.call_id}`)
                : (calls.length - 1)
          if (idx >= 0 && calls[idx]) {
            calls[idx].arguments += obj.delta
            if (wantStream) res.write(`data: ${JSON.stringify(makeOpenAiChunk(ctx, { tool_calls: [{ index: idx, function: { arguments: obj.delta } }] }))}\n\n`)
          }
        } else if (t === 'response.completed' && obj.response?.usage) {
          const u = obj.response.usage
          usage = { prompt_tokens: Number(u.input_tokens) || 0, completion_tokens: Number(u.output_tokens) || 0, total_tokens: Number(u.total_tokens) || ((Number(u.input_tokens) || 0) + (Number(u.output_tokens) || 0)) }
        }
      }
      const fr = calls.length ? 'tool_calls' : 'stop'
      if (wantStream) {
        res.write(`data: ${JSON.stringify(makeOpenAiChunk(ctx, {}, fr, usage || undefined))}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      return write(res, 200, {
        id: ctx.id, object: 'chat.completion', created: ctx.created, model,
        choices: [{ index: 0, message: { role: 'assistant', content, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments || '{}' } })) } : {}) }, finish_reason: fr }],
        ...(usage ? { usage } : {}),
      })
    }

    // -------- Gemini GenerateContent 转译 --------
    if (format === 'gemini') {
      let content = ''
      let reasoning = ''
      let usage = null
      if (wantStream) {
        writeSseHeaders(res)
        res.write(`data: ${JSON.stringify(makeOpenAiChunk(ctx, { role: 'assistant' }))}\n\n`)
      }
      for await (const frame of iterSseFrames(upstream.body, ac.signal)) {
        if (frame.data === '[DONE]') break
        let obj
        try { obj = JSON.parse(frame.data) } catch { continue }
        const parts = obj.candidates?.[0]?.content?.parts || []
        for (const p of parts) {
          if (typeof p?.text === 'string' && p.text) {
            if (p.thought) {
              reasoning += p.text
              if (wantStream) res.write(`data: ${JSON.stringify(makeOpenAiChunk(ctx, { reasoning_content: p.text }))}\n\n`)
            } else {
              content += p.text
              if (wantStream) res.write(`data: ${JSON.stringify(makeOpenAiChunk(ctx, { content: p.text }))}\n\n`)
            }
          }
        }
        if (obj.usageMetadata) {
          const u = obj.usageMetadata
          const pt = Number(u.promptTokenCount) || 0
          const cached = Math.min(pt, Number(u.cachedContentTokenCount) || 0)
          const ct = Number(u.candidatesTokenCount) || 0
          usage = {
            prompt_tokens: pt,
            completion_tokens: ct,
            total_tokens: pt + ct,
            ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
          }
        }
      }
      if (wantStream) {
        res.write(`data: ${JSON.stringify(makeOpenAiChunk(ctx, {}, 'stop', usage || undefined))}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      return write(res, 200, {
        id: ctx.id, object: 'chat.completion', created: ctx.created, model,
        choices: [{ index: 0, message: { role: 'assistant', content, ...(reasoning ? { reasoning_content: reasoning } : {}) }, finish_reason: 'stop' }],
        ...(usage ? { usage } : {}),
      })
    }

    // -------- OpenAI Chat Completions 直通 --------
    if (wantStream) {
      writeSseHeaders(res)
      const reader = upstream.body.getReader()
      let reachedEof = false
      try {
        while (!res.writableEnded && !res.destroyed) {
          const { done, value } = await reader.read()
          if (done) { reachedEof = true; break }
          if (!res.writableEnded && !res.destroyed) res.write(Buffer.from(value))
        }
      } finally {
        if (!reachedEof) { try { reader.cancel().catch(() => {}) } catch { /* ignore */ } }
        try { reader.releaseLock?.() } catch { /* ignore */ }
      }
      if (!res.writableEnded && !res.destroyed) res.end()
      return
    }
    const raw = await upstream.text()
    const trimmed = raw.trim()
    if (trimmed.startsWith('{')) {
      try {
        const plain = JSON.parse(trimmed)
        if (plain && Array.isArray(plain.choices)) {
          if (!plain.model) plain.model = model
          return write(res, 200, plain)
        }
      } catch { /* fall through to SSE parse */ }
    }
    const out = {
      id: ctx.id,
      object: 'chat.completion',
      created: ctx.created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
    }
    let content = ''
    let reasoning = ''
    let usage = null
    const toolMap = new Map()
    for (const frame of parseSseFrames(raw)) {
      if (!frame.data || frame.data === '[DONE]') continue
      let obj
      try { obj = JSON.parse(frame.data) } catch { continue }
      const ch0 = obj?.choices?.[0]
      const delta = ch0?.delta || ch0?.message || {}
      if (typeof delta.content === 'string') content += delta.content
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) mergeOpenAiToolCall(toolMap, tc)
      }
      if (obj?.usage) usage = obj.usage
      if (ch0?.finish_reason) out.choices[0].finish_reason = ch0.finish_reason
    }
    out.choices[0].message.content = content
    if (reasoning) out.choices[0].message.reasoning_content = reasoning
    if (toolMap.size) {
      out.choices[0].message.tool_calls = [...toolMap.values()]
        .sort((a, b) => a.index - b.index)
        .map((t) => ({ id: t.id || `call_${qwId().slice(0, 8)}`, type: 'function', function: { name: t.name, arguments: t.arguments || '{}' } }))
      out.choices[0].finish_reason = 'tool_calls'
    }
    if (usage) out.usage = usage
    return write(res, 200, out)
  } catch (e) {
    logFn('qwenwork 转发失败：' + String(e?.message || e))
    if (!res?.headersSent) return write(res, 502, { error: { message: '千问办公转发失败：' + String(e?.message || e), type: 'upstream_error' } })
    try { res.end() } catch { /* ignore */ }
  } finally {
    clearTimeout(timer)
    if (signal) { try { signal.removeEventListener('abort', onAbort) } catch { /* ignore */ } }
  }
}
