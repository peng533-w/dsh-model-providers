// core/providers/trae.js — Trae（国内站 / 国际站）自研网关适配模块
//
// 目标：让本插件内置回环网关（core/local-gateway.js）把 Trae 当成 OpenAI 兼容服务对外提供。
// 协议要点（项目 100% 自研实现，不依赖或复制任何第三方插件代码）：
//   · 对话：POST /api/agent/v3/llm_utils_chat，Cloud-IDE-JWT 鉴权，body 见 buildTraeBody；
//   · messages 的 content 必须分片：[{type:'text',text:'...'}]；
//   · role=developer 改为 system；assistant.tool_calls[].function 改名 function_call；
//   · tools[].function.parameters 需要 JSON.stringify；
//   · 上游恒为流式 SSE，事件体为 OpenAI 形状 {choices:[{delta,finish_reason}]}，另有 token_usage 事件带用量。
//
// 本模块只读凭据、只做协议转换；不记录 token，不修改任何现有文件。
import { randomUUID, randomBytes, createHash, createCipheriv, createDecipheriv } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { parseRetryAfterSec, providerHealth, sanitizeErrorText } from './resilience.js'

// 对话网关：国内站 trae-api-cn.mchost.guru（api.trae.cn 对 chat 路径返回 TLB 404）
export const TRAE_BASE_URL = 'https://trae-api-cn.mchost.guru'
export const TRAE_REGION_GATEWAYS = {
  cn: 'https://trae-api-cn.mchost.guru',
  ai: 'https://coresg-normal.trae.ai',
  enterprise: 'https://console.enterprise.trae.cn',
}
export const TRAE_CHAT_PATH = '/api/agent/v3/llm_utils_chat'
export const TRAE_AGENT_V3_TASK_GATEWAY = 'https://api5-normal.mchost.guru'
export const TRAE_AGENT_V3_TASK_PATH = '/api/agent/v3/create_agent_task'
export const TRAE_SESSION_USAGE_PATH = '/api/v1/commercial/get_session_usage'
export const TRAE_MODELS_PATH = '/api/ide/v1/get_detail_param'
export const TRAE_SOLO_FUNCTION = 'solo_work_lite'
export const TRAE_TIMEOUT_MS = 120000
// 客户端版本号必须是纯数字，字符串 “2.0.0” 会被上游 4001 拒绝
export const TRAE_VERSION = '2.0.0'
export const TRAE_VERSION_CODE = '20261124'
export const TRAE_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'

// Trae 桌面端 storage.json 加密常量（AES-128-CBC 变体，布局见 readTraeStorageAuth 注释）
const SALT_A = [82, 9, 106, 213, 48, 54, 165, 56, 191, 64, 163, 158, 129, 243, 215, 251, 124, 227, 57, 130, 155, 47, 255, 135, 52, 142, 67, 68, 196, 222, 233, 203, 84, 123, 148, 50, 166, 194, 35, 61, 238, 76, 149, 11, 66, 250, 195, 78, 8, 46, 161, 102, 40, 217, 36, 178, 118, 91, 162, 73, 109, 139, 209, 37]
const SALT_B = [31, 221, 168, 51, 136, 7, 199, 49, 177, 18, 16, 89, 39, 128, 236, 95, 96, 81, 127, 169, 25, 181, 74, 13, 45, 229, 122, 159, 147, 201, 156, 239, 160, 224, 59, 77, 174, 42, 245, 176, 200, 235, 187, 60, 131, 83, 153, 97, 23, 43, 4, 126, 186, 119, 214, 38, 225, 105, 20, 99, 85, 33, 12, 125]
const SALT_C = [191, 192, 216, 250, 122, 246, 220, 97, 31, 254, 98, 27, 8, 72, 71, 176, 135, 99, 96, 18, 127, 101, 203, 104, 211, 102, 191, 125, 37, 72, 150, 156, 51, 229, 121, 35, 17, 153, 141, 177, 110, 131, 150, 128, 172, 255, 254, 6, 18, 140, 55, 62, 236, 249, 135, 64, 135, 12, 117, 4, 89, 149, 168, 209]
const SALT_D = [246, 204, 26, 232, 232, 70, 129, 109, 223, 146, 169, 242, 23, 241, 105, 145, 50, 196, 165, 42, 254, 120, 3, 54, 244, 207, 209, 85, 53, 6, 138, 106, 175, 148, 31, 204, 186, 186, 165, 182, 87, 142, 49, 10, 39, 110, 26, 154, 86, 56, 173, 125, 18, 64, 198, 225, 99, 99, 83, 82, 191, 134, 76, 170]

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function isObject (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function num (v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

async function readJsonFile (p) {
  try {
    const text = await readFile(p, 'utf8')
    return JSON.parse(text)
  } catch {
    return null
  }
}

function decodeJwt (token) {
  try {
    const part = String(token || '').split('.')[1]
    if (!part) return null
    const json = Buffer.from(part, 'base64url').toString('utf8')
    const obj = JSON.parse(json)
    return isObject(obj) ? obj : null
  } catch {
    return null
  }
}

// 从 JWT 里取用户 id（仅用于展示/去重，不参与鉴权）
function jwtUserId (token) {
  const claims = decodeJwt(token)
  const data = isObject(claims?.data) ? claims.data : {}
  return String(data.user_id || data.id || claims?.sub || '')
}

// 日志脱敏：只保留错误信息，绝不拼接 token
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

// ---------------------------------------------------------------------------
// 请求体构建：OpenAI Chat Completions 请求 → Trae SOLO 请求
// ---------------------------------------------------------------------------
export function mapTraeMessages (messages) {
  const out = []
  for (const raw of Array.isArray(messages) ? messages : []) {
    if (!isObject(raw)) continue
    const msg = { ...raw }
    if (msg.role === 'developer') msg.role = 'system'
    if (typeof msg.content === 'string') {
      msg.content = [{ type: 'text', text: msg.content }]
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      msg.tool_calls = msg.tool_calls.map((call) => {
        if (!isObject(call)) return call
        const next = { ...call }
        // Trae 需要 function_call 字段名
        if (isObject(next.function)) {
          next.function_call = next.function
          delete next.function
        }
        return next
      })
    }
    if (msg.role === 'tool') {
      if (typeof msg.tool_call_id !== 'string' || msg.tool_call_id === '') {
        throw new Error('Trae SOLO tool message requires tool_call_id')
      }
    }
    out.push(msg)
  }
  return out
}

export function mapTraeTools (tools) {
  const out = []
  for (const raw of Array.isArray(tools) ? tools : []) {
    if (!isObject(raw)) continue
    const tool = { ...raw }
    if (isObject(tool.function)) {
      const fn = { ...tool.function }
      if (isObject(fn.parameters)) fn.parameters = JSON.stringify(fn.parameters)
      tool.function = fn
    }
    out.push(tool)
  }
  return out
}

function firstModelRaw (entry) {
  const m = Array.isArray(entry?.models) ? entry.models[0] : null
  if (!m) return ''
  if (typeof m === 'string') return m
  return String(m.raw || m.alias || m.displayName || '')
}

export function buildTraeBody (payload, entry, opts = {}) {
  const p = isObject(payload) ? payload : {}
  const fallback = firstModelRaw(entry)
  const model = (typeof p.model === 'string' && p.model.trim()) ? p.model.trim() : fallback
  const body = {
    model,
    config_name: model,
    messages: mapTraeMessages(p.messages),
    function: (typeof p.function === 'string' && p.function !== '') ? p.function : TRAE_SOLO_FUNCTION,
    stream: true,
    session_id: (typeof opts.sessionId === 'string' && opts.sessionId !== '') ? opts.sessionId : randomUUID(),
  }
  if (Array.isArray(p.tools) && p.tools.length) body.tools = mapTraeTools(p.tools)
  if (typeof p.reasoning_effort === 'string' && p.reasoning_effort !== '') body.reasoning_effort = p.reasoning_effort
  return body
}

// ---------------------------------------------------------------------------
// 凭据读取（自研，逻辑与本插件 channels.js 的 trae 段保持一致，但不 import 其闭包函数）
//
// 优先级：
//   1) 插件覆盖：<modelHome>/channel-auth-methods.json 的 channels.trae 槽位
//      （primary=local_token 本机登录凭据 / secondary=manual_token 手动 Access Token），
//      兼容 <modelHome>/auth-methods.json 的 sources.trae；
//   2) 本机 Trae 客户端登录态：%USERPROFILE%\.trae-auth.cn.json（credentials 数组）；
//   3) Trae 桌面端明文 JWT：%USERPROFILE%\.trae-cn\trae-jwt-token（需含 source/source_id）。
// 都没有返回 null。
// ---------------------------------------------------------------------------
function normalizeRegion (r) {
  const s = String(r || '').trim().toLowerCase()
  if (s === 'ai' || s === 'global' || s === 'intl') return 'ai'
  if (s === 'enterprise') return 'enterprise'
  return 'cn'
}

function tokenFromSlot (slot) {
  if (!isObject(slot)) return ''
  return String(slot.accessToken || slot.token || slot.key || slot.pat || '').trim()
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
      region: normalizeRegion(slot.region),
      deviceId: String(slot.deviceId || '').trim(),
      label: String(slot.label || '').trim(),
    }
  }
  return null
}

function isJwtExpired (token) {
  const claims = decodeJwt(token)
  return !!(claims && typeof claims.exp === 'number' && claims.exp * 1000 < Date.now())
}

async function readPluginOverride (modelHome, targetRegion = '') {
  if (!modelHome) return null
  const want = targetRegion ? normalizeRegion(targetRegion) : ''
  const chDoc = await readJsonFile(join(modelHome, 'channel-auth-methods.json'))
  const chKeys = want === 'ai' ? ['trae-global', 'trae'] : ['trae']
  for (const k of chKeys) {
    const chSlot = chooseSlot(chDoc?.channels?.[k])
    if (chSlot && !isJwtExpired(chSlot.token)) {
      const reg = k === 'trae-global' ? 'ai' : chSlot.region
      if (want && reg !== want) continue
      return { ...chSlot, region: reg, userId: jwtUserId(chSlot.token), source: 'channel-auth-methods.json' }
    }
  }
  const authDoc = await readJsonFile(join(modelHome, 'auth-methods.json'))
  for (const k of chKeys) {
    const authSlot = chooseSlot(authDoc?.sources?.[k])
    if (authSlot && !isJwtExpired(authSlot.token)) {
      const reg = k === 'trae-global' ? 'ai' : authSlot.region
      if (want && reg !== want) continue
      return { ...authSlot, region: reg, userId: jwtUserId(authSlot.token), source: 'auth-methods.json' }
    }
  }
  return null
}

async function readLocalAuthFile (home, targetRegion = '') {
  const regions = targetRegion ? [normalizeRegion(targetRegion)] : ['cn', 'ai']
  for (const region of regions) {
    const doc = await readJsonFile(join(home, `.trae-auth.${region}.json`))
    const list = Array.isArray(doc?.credentials) ? doc.credentials : []
    const now = Date.now()
    const valid = list.find((c) => isObject(c) && c.accessToken && (!c.expiresAtMs || Number(c.expiresAtMs) > now))
      || list.find((c) => isObject(c) && c.accessToken)
    if (valid) {
      const token = String(valid.accessToken).trim()
      if (token) {
        return {
          token,
          refreshToken: String(valid.refreshToken || '').trim(),
          expiredAt: Number(valid.expiresAtMs || 0) || 0,
          region,
          deviceId: String(valid.deviceId || '').trim(),
          userId: String(valid.userId || '').trim(),
          label: String(valid.label || valid.accountName || '').trim(),
          source: `.trae-auth.${region}.json`,
        }
      }
    }
  }
  return null
}

async function readDesktopJwt (home, region) {
  const file = join(home, region === 'ai' ? '.trae' : '.trae-cn', 'trae-jwt-token')
  let raw = ''
  try {
    raw = String(await readFile(file, 'utf8')).trim()
  } catch {
    return null
  }
  if (!raw.startsWith('eyJ')) return null
  const claims = decodeJwt(raw)
  if (claims && typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()) return null
  const d = isObject(claims?.data) ? claims.data : {}
  // 桌面端写入的是内部临时令牌，只有带 source/source_id 的才可能被官方接口接受
  if (!d.source && !d.source_id) return null
  const userId = String(d.user_id || d.id || ('desktop-' + region))
  return {
    token: raw,
    region,
    deviceId: '',
    userId,
    label: `Trae 桌面端 (${userId.slice(-6)})`,
    source: region === 'ai' ? '~/.trae/trae-jwt-token' : '~/.trae-cn/trae-jwt-token',
  }
}

// ---------------------------------------------------------------------------
// Trae 桌面端登录态：AppData/Roaming/Trae CN/User/globalStorage/storage.json
// 密文布局：[6B 头 74 63 05 10 00 00][32B random][AES-128-CBC 密文]
//   salt = SALT_A^SALT_B（aes）/ SALT_C^SALT_D（aes-private）
//   key|iv = sha512( sha512(random) || salt ) 的前 16 / 后 16 字节
//   明文 = sha512(body) || body
// ---------------------------------------------------------------------------
function storageJsonPaths (home, targetRegion = '') {
  const out = []
  const isHostHome = resolve(String(home || homedir())).toLowerCase() === resolve(homedir()).toLowerCase()
  const dirs = targetRegion === 'ai'
    ? ['Trae']
    : targetRegion === 'cn'
      ? ['Trae CN', 'Trae CN Beta']
      : ['Trae CN', 'Trae', 'Trae CN Beta']
  // 隔离测试目录（home !== os.homedir()）不读取宿主真实 APPDATA，避免测试串号
  if (isHostHome) {
    const appData = process.env.APPDATA || ''
    if (appData) {
      for (const dir of dirs) out.push(join(appData, dir, 'User', 'globalStorage', 'storage.json'))
    }
  }
  for (const dir of dirs) {
    out.push(join(home, 'Library', 'Application Support', dir, 'User', 'globalStorage', 'storage.json'))
    if (home) out.push(join(home, 'AppData', 'Roaming', dir, 'User', 'globalStorage', 'storage.json'))
  }
  return out
}

function decryptTraeStorageValue (encoded) {
  const buf = Buffer.from(String(encoded || ''), 'base64')
  if (buf.length < 70) throw new Error('密文过短')
  const aes = buf.subarray(0, 6).equals(Buffer.from([116, 99, 5, 16, 0, 0]))
  const random = buf.subarray(6, 38)
  const encrypted = buf.subarray(38)
  const salt = aes
    ? Uint8Array.from(SALT_A.map((v, i) => v ^ SALT_B[i]))
    : Uint8Array.from(SALT_C.map((v, i) => v ^ SALT_D[i]))
  const first = createHash('sha512').update(random).digest()
  const derived = createHash('sha512').update(Buffer.concat([first, Buffer.from(salt)])).digest()
  const d = createDecipheriv('aes-128-cbc', derived.subarray(0, 16), derived.subarray(16, 32))
  const plain = Buffer.concat([d.update(encrypted), d.final()]).subarray(64).toString('utf8')
  return JSON.parse(plain)
}

/** 读 Trae 桌面端 storage.json 里的登录态；可指定 targetRegion ('cn' | 'ai')。 */
export async function readTraeStorageAuth (home = homedir(), targetRegion = '') {
  const want = targetRegion ? normalizeRegion(targetRegion) : ''
  for (const p of storageJsonPaths(String(home), want)) {
    if (!existsSync(p)) continue
    let doc
    try { doc = JSON.parse(await readFile(p, 'utf8')) } catch { continue }
    const raw = doc['iCubeAuthInfo://icube.cloudide'] ||
      Object.keys(doc).filter((k) => k.startsWith('iCubeAuthInfo://icube-dc:')).map((k) => doc[k])[0]
    if (!raw) continue
    try {
      const auth = decryptTraeStorageValue(raw)
      const token = String(auth.token || auth.accessToken || '')
      if (!token) continue
      const hostStr = String(auth.host || '').toLowerCase()
      const regStr = String((auth.userRegion && (auth.userRegion.region || auth.userRegion)) || '').toLowerCase()
      const region = (regStr.includes('sg') || regStr.includes('us') || regStr.includes('global') || hostStr.includes('trae.ai')) ? 'ai' : 'cn'
      if (want && region !== want) continue
      return {
        token,
        accessToken: token,
        refreshToken: String(auth.refreshToken || ''),
        expiredAt: (() => { const v = auth.expiredAt; const n = typeof v === 'number' ? v : Date.parse(String(v || '')); return Number.isFinite(n) ? n : 0 })(),
        userId: String(auth.userId || ''),
        host: String(auth.host || ''),
        region,
        source: 'desktop-storage',
        storagePath: p,
      }
    } catch { /* 解密失败就换下一个候选文件 */ }
  }
  return null
}

/** 组装 Trae 对话请求头（Cloud-IDE-JWT 鉴权 + 客户端指纹）。 */
export function buildTraeHeaders ({ token, userId, region = 'cn', extraHeaders = {} } = {}) {
  const reqId = randomUUID()
  const trace = reqId.replace(/-/g, '').slice(0, 32)
  return {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'Cache-Control': 'no-cache',
    Authorization: 'Cloud-IDE-JWT ' + token,
    'X-Ide-Token': token,
    'X-Cloudide-Token': token,
    'x-uid': String(userId || ''),
    'x-app-id': TRAE_APP_ID,
    'x-plugin-channel': 'icube-ai',
    'x-device-type': 'windows',
    'x-app-version': TRAE_VERSION,
    'x-ide-version': TRAE_VERSION,
    'x-app-version-code': TRAE_VERSION_CODE,
    'x-ide-version-code': TRAE_VERSION_CODE,
    'x-ide-version-type': 'stable',
    'x-custom-trace-id': trace,
    'x-flow-traceparent': `04-${trace}-${trace.slice(0, 16)}-01`,
    'request-traffic-type': 'prod',
    'x-request-id': reqId,
    'x-trae-request-id': reqId,
    'User-Agent': 'Trae/' + TRAE_VERSION,
    ...extraHeaders,
  }
}

function isIsolatedPath (p) {
  const low = String(p || '').replace(/\\/g, '/').toLowerCase()
  return low.includes('/temp/') || low.includes('/tmp/') || low.includes('/appdata/local/temp') || low.includes('dmp-test-')
}

/** 读取 Trae 凭据：插件手动覆盖 > 桌面端 storage.json > .trae-auth.<region>.json > 桌面端 JWT。 */
export async function readTraeCredentials (ctx = {}, targetRegion = '') {
  const home = String(ctx.home || homedir())
  const modelHome = String(ctx.modelHome || '')
  const want = targetRegion ? normalizeRegion(targetRegion) : ''
  const override = await readPluginOverride(modelHome, want)
  if (override) return override
  const isHostHome = resolve(home).toLowerCase() === resolve(homedir()).toLowerCase()
  const isIsolated = isIsolatedPath(modelHome) || isIsolatedPath(home)
  if (isIsolated && isHostHome) return null
  const storage = await readTraeStorageAuth(home, want)
  if (storage) return storage
  const local = await readLocalAuthFile(home, want)
  if (local) return local
  if (!want || want === 'cn') {
    const desktopCn = await readDesktopJwt(home, 'cn')
    if (desktopCn) return desktopCn
  }
  if (!want || want === 'ai') {
    const desktopAi = await readDesktopJwt(home, 'ai')
    if (desktopAi) return desktopAi
  }
  return null
}

// ---------------------------------------------------------------------------
// Token 自动刷新（当持有 refreshToken 且临期或遇到 401，单飞合并并发请求）
// ---------------------------------------------------------------------------
const refreshInflight = new Map()

async function refreshTraeToken (cred, fetchImpl = globalThis.fetch, signal) {
  const rt = String(cred?.refreshToken || '').trim()
  if (!rt || typeof fetchImpl !== 'function') return null
  const region = normalizeRegion(cred?.region)
  const host = String(cred?.host || (region === 'ai' ? 'https://api.trae.ai' : 'https://api.trae.cn')).replace(/\/+$/, '')
  const inflightKey = `${host}|${rt.slice(-16)}`
  if (refreshInflight.has(inflightKey)) return refreshInflight.get(inflightKey)
  const url = `${host}/cloudide/api/v3/common/ExchangeToken`
  const p = (async () => {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ ClientID: '', RefreshToken: rt }),
        signal,
      })
      if (!res || !res.ok) return null
      const doc = await res.json().catch(() => null)
      const tok = String(doc?.Result?.Token || doc?.Result?.AccessToken || doc?.token || doc?.accessToken || '').trim()
      if (!tok) return null
      const nextRt = String(doc?.Result?.RefreshToken || doc?.refreshToken || rt).trim()
      const exp = Number(doc?.Result?.TokenExpireAt || doc?.expiredAt || 0) || (Date.now() + 3600 * 1000)
      return { token: tok, refreshToken: nextRt, expiredAt: exp > 1e12 ? exp : exp * 1000 }
    } catch {
      return null
    } finally {
      if (refreshInflight.get(inflightKey) === p) refreshInflight.delete(inflightKey)
    }
  })()
  refreshInflight.set(inflightKey, p)
  return p
}

// ---------------------------------------------------------------------------
// 模型目录：POST /api/ide/v1/get_detail_param（参考实现为 POST，body 见下）
// 刷新失败时调用方应回退到 ctx.pickChannelModels 的缓存。
// ---------------------------------------------------------------------------
export async function refreshTraeModels (creds, opts = {}) {
  const baseUrl = String(opts.baseUrl || TRAE_BASE_URL).replace(/\/+$/, '')
  const fetchImpl = opts.fetchImpl || globalThis.fetch
  const token = typeof creds === 'string' ? creds : String(creds?.token || creds?.accessToken || '')
  if (!token || typeof fetchImpl !== 'function') return []
  const signals = combineSignals(opts.signal, Number(opts.timeoutMs) || 15000)
  try {
    const res = await fetchImpl(`${baseUrl}${TRAE_MODELS_PATH}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        function: TRAE_SOLO_FUNCTION,
        config_names: null,
        need_prompt: false,
        current_config_info: null,
        poly_prompt: true,
        mode_type: null,
        agent_type: null,
      }),
      signal: signals.signal,
    })
    if (!res || !res.ok) return []
    const doc = await res.json().catch(() => null)
    const list = Array.isArray(doc?.config_info_list) ? doc.config_info_list : []
    const out = []
    const seen = new Set()
    for (const row of list) {
      if (!isObject(row)) continue
      const id = String(row.config_name || '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const disp = isObject(row.display_config) ? row.display_config : {}
      out.push({ raw: id, alias: `trae/${id}`, displayName: String(disp.display_name || id) })
    }
    return out
  } catch {
    return []
  } finally {
    signals.cleanup()
  }
}

/* ───────── 精准错误分类（统一识别 1001 / 4011 / 4017 / 4008 / 402 / 429） ───────── */

export function classifyTraeError (status, body = '') {
  const st = Number(status) || 0
  const text = String(body || '')
  let code = null
  try {
    const parsed = JSON.parse(text)
    if (parsed && parsed.code !== undefined && parsed.code !== null) code = parsed.code
  } catch { /* ignore */ }
  const codeStr = code != null ? String(code) : ''
  if (codeStr === '1001') return { status: 401, kind: 'authentication', code: 1001 }
  if (st === 403 && (codeStr === '4011' || /access_rejected/i.test(text))) {
    return { status: 429, kind: 'soft_rate', code: 4011 }
  }
  if (st === 403 && codeStr === '4017') {
    return { status: 429, kind: 'soft_rate', code: 4017 }
  }
  if (st === 402 || codeStr === '4008') {
    return { status: 402, kind: 'hard_credit', code: codeStr === '4008' ? 4008 : 402 }
  }
  if (st === 401) return { status: 401, kind: 'authentication', code: code }
  if (st === 429) return { status: 429, kind: 'soft_rate', code: code }
  if (st === 404) return { status: 404, kind: 'not_found', code: code }
  if (st >= 500) return { status: st, kind: 'server', code: code }
  return { status: st || 502, kind: 'client', code: code }
}

/* ───────── 工具调用还原增强（分片合并 + client_ 去前缀 + run_mcp 解包） ───────── */

export function mergeTraeToolArguments (fragments) {
  const list = Array.isArray(fragments) ? fragments : []
  const acc = new Map()
  const order = []
  for (const frag of list) {
    let obj = frag
    if (typeof frag === 'string') {
      try { obj = JSON.parse(frag) } catch { continue }
    }
    if (!isObject(obj)) continue
    for (const [key, val] of Object.entries(obj)) {
      if (!acc.has(key)) {
        acc.set(key, { str: '', raw: null, isStr: false })
        order.push(key)
      }
      const slot = acc.get(key)
      if (typeof val === 'string') {
        if (val === '') continue
        slot.isStr = true
        if (slot.str && val.startsWith(slot.str)) slot.str = val
        else slot.str += val
      } else {
        slot.raw = val
      }
    }
  }
  if (!order.length) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = typeof list[i] === 'string' ? JSON.parse(list[i]) : list[i]
        if (isObject(parsed)) return parsed
      } catch { /* continue */ }
    }
    return {}
  }
  const out = {}
  for (const key of order) {
    const slot = acc.get(key)
    out[key] = slot.isStr ? slot.str : slot.raw
  }
  return out
}

export function unwrapTraeToolCall (toolName, args = {}, allowedNames = null) {
  const allowed = allowedNames instanceof Set ? allowedNames : (Array.isArray(allowedNames) ? new Set(allowedNames) : null)
  const checkAllowed = (n) => (allowed ? allowed.has(n) : Boolean(n))
  let name = String(toolName || '').trim()
  if (!name || name.startsWith('__trae_client_tool_slot_')) return { name: '', args: isObject(args) ? args : {} }
  if (!checkAllowed(name) && name.startsWith('client_')) {
    const stripped = name.slice(7)
    if (checkAllowed(stripped)) name = stripped
  }
  const safeArgs = isObject(args) ? args : {}
  if (name === 'run_mcp') {
    const innerRaw = safeArgs.tool_name ?? safeArgs.name
    if (typeof innerRaw === 'string' && innerRaw.trim()) {
      let innerName = innerRaw.trim()
      if (!checkAllowed(innerName) && innerName.startsWith('client_')) {
        const stripped = innerName.slice(7)
        if (checkAllowed(stripped)) innerName = stripped
      }
      let innerArgs = safeArgs.args ?? safeArgs.arguments
      if (typeof innerArgs === 'string') {
        try { innerArgs = JSON.parse(innerArgs) } catch { innerArgs = { arguments: innerArgs } }
      }
      const innerRec = isObject(innerArgs) ? innerArgs : {}
      return checkAllowed(innerName) ? { name: innerName, args: innerRec } : { name: '', args: innerRec }
    }
  }
  return checkAllowed(name) ? { name, args: safeArgs } : { name: '', args: safeArgs }
}

/* ───────── 缓存用量回填（仅 CN 消费池、默认关闭、严格校验 input/output） ───────── */

export async function fetchTraeSessionCacheUsage ({
  baseUrl = TRAE_BASE_URL,
  headers = {},
  sessionId = '',
  expectedPrompt = 0,
  expectedCompletion = 0,
  fetchImpl = globalThis.fetch,
  budgetMs = 1500,
} = {}) {
  if (!sessionId || typeof fetchImpl !== 'function') return null
  const deadline = Date.now() + Math.max(200, Number(budgetMs) || 1500)
  const url = `${String(baseUrl).replace(/\/+$/, '')}${TRAE_SESSION_USAGE_PATH}`
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remain = deadline - Date.now()
    if (remain <= 50) return null
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ session_id: sessionId }),
        signal: AbortSignal.timeout(remain),
      })
      if (!res?.ok) continue
      const doc = await res.json().catch(() => null)
      const data = doc?.data || doc?.Result || doc
      const info = data?.extra_info || data || {}
      const cached = Number(info.cache_read_token ?? info.cache_read_input_tokens ?? info.cached_tokens)
      const inTok = Number(info.input_tokens ?? info.prompt_tokens ?? data?.input_tokens)
      const outTok = Number(info.output_tokens ?? info.completion_tokens ?? data?.output_tokens)
      if (!Number.isFinite(cached) || cached <= 0) continue
      // 严格校验 input/output 与 SSE 一致，防止错配旧轮次账单
      if (Number.isFinite(inTok) && expectedPrompt > 0 && inTok !== expectedPrompt) return null
      if (Number.isFinite(outTok) && expectedCompletion > 0 && outTok !== expectedCompletion) return null
      return cached
    } catch { /* retry once within budget */ }
  }
  return null
}

/* ───────── 可插拔 create_agent_task AES-256-GCM 加密协议骨架（不内置任何第三方密钥） ───────── */

export function resolveAgentV3Key (opts = {}, env = process.env) {
  const raw = String(opts.agentV3Key || env.TRAE_AGENT_V3_KEY || '').trim()
  if (!raw) return null
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex')
  try {
    const buf = Buffer.from(raw, 'base64')
    if (buf.length === 32) return buf
  } catch { /* invalid */ }
  return null
}

export function buildAgentV3TaskBody (payload = {}, entry = {}, opts = {}) {
  const p = isObject(payload) ? payload : {}
  const fallback = firstModelRaw(entry)
  const model = (typeof p.model === 'string' && p.model.trim()) ? p.model.trim() : fallback
  const messages = Array.isArray(p.messages) ? p.messages : []
  const userInput = []
  let rawRules = ''
  for (const m of messages) {
    if (!isObject(m)) continue
    if (m.role === 'system' || m.role === 'developer') {
      const txt = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content) ? m.content.filter((x) => x?.type === 'text').map((x) => x.text).join('\n') : ''
      if (txt) rawRules = rawRules ? `${rawRules}\n${txt}` : txt
      continue
    }
    userInput.push(m)
  }
  const mcpToolList = []
  for (const t of (Array.isArray(p.tools) ? p.tools : [])) {
    const fn = isObject(t?.function) ? t.function : null
    if (!fn?.name) continue
    mcpToolList.push({
      name: String(fn.name),
      description: String(fn.description || ''),
      input_schema: isObject(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
    })
  }
  const body = {
    session_id: (typeof opts.sessionId === 'string' && opts.sessionId) ? opts.sessionId : randomUUID(),
    model,
    config_name: model,
    user_input: userInput,
    mcp_tool_list: mcpToolList,
    raw_rules: rawRules,
    stream: true,
  }
  if (typeof p.reasoning_effort === 'string' && p.reasoning_effort.trim()) {
    body.reasoning_effort_level = p.reasoning_effort.trim()
  }
  return body
}

export function encryptAgentV3TaskBody (plaintext, keyBytes, opts = {}) {
  if (!Buffer.isBuffer(keyBytes) || keyBytes.length !== 32) {
    throw new Error('agentV3Key 必须是 32 字节（64 位 hex 或 32B base64）')
  }
  const salt = opts.salt && Buffer.isBuffer(opts.salt) && opts.salt.length === 8 ? opts.salt : randomBytes(8)
  const nonce = opts.nonce && Buffer.isBuffer(opts.nonce) && opts.nonce.length === 12 ? opts.nonce : randomBytes(12)
  const nowMs = opts.nowMs ?? Date.now()
  const requestedAt = String(Math.floor(nowMs / 1000))
  const derived = Buffer.from(keyBytes)
  for (let i = 0; i < 8; i += 1) derived[i] = derived[i] ^ salt[i]
  const cipher = createCipheriv('aes-256-gcm', derived, nonce)
  cipher.setAAD(Buffer.from(requestedAt, 'utf8'))
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    body: Buffer.concat([nonce, ct, tag]).toString('base64'),
    pin: salt.toString('hex'),
    requestedAt,
    requestedAtMs: String(nowMs),
  }
}

export function decryptAgentV3TaskBody (payloadB64, keyBytes, pinHex, requestedAt) {
  if (!Buffer.isBuffer(keyBytes) || keyBytes.length !== 32) throw new Error('invalid keyBytes')
  const salt = Buffer.from(String(pinHex || ''), 'hex')
  if (salt.length !== 8) throw new Error('invalid pin')
  const raw = Buffer.from(String(payloadB64 || ''), 'base64')
  if (raw.length < 28) throw new Error('ciphertext too short')
  const nonce = raw.subarray(0, 12)
  const tag = raw.subarray(raw.length - 16)
  const ct = raw.subarray(12, raw.length - 16)
  const derived = Buffer.from(keyBytes)
  for (let i = 0; i < 8; i += 1) derived[i] = derived[i] ^ salt[i]
  const decipher = createDecipheriv('aes-256-gcm', derived, nonce)
  decipher.setAAD(Buffer.from(String(requestedAt), 'utf8'))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
}

export function buildAgentV3TaskHeaders (cred = {}, { pin, requestedAt, requestedAtMs } = {}) {
  const base = buildTraeHeaders({
    token: cred.token || cred.accessToken || '',
    userId: cred.userId || '',
    region: 'cn',
  })
  return {
    ...base,
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    ...(pin ? { 'X-Request-Pin': String(pin) } : {}),
    ...(requestedAt ? { 'X-Requested-At': String(requestedAt) } : {}),
    ...(requestedAtMs ? { 'X-Requested-At-Ms': String(requestedAtMs) } : {}),
  }
}

export function translateAgentV3Event (event, obj, ctx, allowedToolNames = null) {
  if (!isObject(obj)) return null
  const ev = String(event || obj.type || '').toLowerCase()
  if (ev === 'thought' || ev === 'reasoning') {
    const text = String(obj.text ?? obj.thought ?? obj.reasoning_content ?? '')
    return text ? makeChunk(ctx, { reasoning_content: text }, null) : null
  }
  if (ev === 'text' || ev === 'output' || ev === 'content') {
    const text = String(obj.text ?? obj.content ?? obj.response ?? '')
    return text ? makeChunk(ctx, { content: text }, null) : null
  }
  if (ev === 'tool_call') {
    const rawName = obj.name ?? obj.tool_name ?? obj.function?.name ?? ''
    const rawArgs = obj.args ?? obj.arguments ?? obj.function?.arguments ?? {}
    const parsedArgs = Array.isArray(rawArgs) ? mergeTraeToolArguments(rawArgs) : (typeof rawArgs === 'string' ? mergeTraeToolArguments([rawArgs]) : rawArgs)
    const unwrapped = unwrapTraeToolCall(rawName, parsedArgs, allowedToolNames)
    if (!unwrapped.name) return null
    return makeChunk(ctx, {
      tool_calls: [{
        index: Number.isInteger(obj.index) ? obj.index : 0,
        id: String(obj.id || obj.tool_call_id || `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`),
        type: 'function',
        function: { name: unwrapped.name, arguments: JSON.stringify(unwrapped.args || {}) },
      }],
    }, null)
  }
  if (ev === 'token_usage' || isTokenUsage(obj)) {
    return makeChunk(ctx, {}, null, normalizeUsage(obj))
  }
  if (ev === 'turn_completion' || ev === 'done') {
    const reason = String(obj.finish_reason || (obj.has_tool_calls ? 'tool_calls' : 'stop'))
    return makeChunk(ctx, {}, reason)
  }
  return null
}

// ---------------------------------------------------------------------------
// 入口：构建回环网关条目
// ---------------------------------------------------------------------------
async function buildSingleTraeEntry (ctx = {}, region = 'cn') {
  const isEnt = region === 'enterprise'
  const entryName = region === 'ai' ? 'trae-global' : (isEnt ? 'trae-enterprise' : 'trae')
  const label = region === 'ai' ? 'Trae 国际站' : (isEnt ? 'Trae 企业版' : 'Trae CN')
  const displayPrefix = region === 'ai' ? 'Trae 国际' : (isEnt ? 'Trae 企业' : 'Trae 国内')
  const disabled = ctx?.disabled instanceof Set
    ? ctx.disabled
    : new Set(Array.isArray(ctx?.disabled) ? ctx.disabled : [])
  if (isEnt && ctx?.enableEnterprise !== true) return null
  if (disabled.has(entryName)) return null
  if (region === 'cn' && disabled.has('trae')) return null

  const credRegion = isEnt ? 'cn' : region
  const creds = await readTraeCredentials(ctx, credRegion)
  if (!creds || !creds.token) return null

  const gatewayBase = String(ctx.baseUrl || TRAE_REGION_GATEWAYS[region] || TRAE_BASE_URL).replace(/\/+$/, '')
  let models = []
  try {
    if (typeof ctx?.pickChannelModels === 'function') {
      models = ctx.pickChannelModels(entryName, displayPrefix) || []
      if ((!models || !models.length) && region === 'cn') {
        models = ctx.pickChannelModels('trae', displayPrefix) || []
      }
    }
  } catch {
    models = []
  }
  models = Array.isArray(models) ? models.filter(Boolean) : []

  // 在线刷新目录（仅显式要求刷新或国际站缺缓存且非隔离测试时尝试）
  const isIso = isIsolatedPath(ctx?.modelHome) || isIsolatedPath(ctx?.home)
  if (!models.length && (ctx?.refreshModels === true || (region === 'ai' && !isIso))) {
    const refreshed = await refreshTraeModels(creds, {
      baseUrl: gatewayBase,
      fetchImpl: ctx.fetchImpl,
      signal: ctx.signal,
    })
    if (refreshed.length) models = refreshed.map((m) => ({ ...m, alias: `${entryName}/${m.raw}`, displayName: `${displayPrefix} · ${m.displayName || m.raw}` }))
  }
  if (!models.length) return null

  return {
    name: entryName,
    label,
    displayPrefix,
    region,
    baseUrl: gatewayBase,
    key: '',
    extraHeaders: {},
    forceStream: true,
    isChannel: true,
    ...(region === 'cn' && ctx?.backfillCacheUsage === true ? { backfillCacheUsage: true } : {}),
    models,
    adapterName: 'trae',
    adapter: {
      serve: serveTraeChat,
      credentials: {
        token: creds.token,
        accessToken: creds.token,
        refreshToken: creds.refreshToken || '',
        expiredAt: creds.expiredAt || 0,
        host: creds.host || '',
        source: creds.source || '',
        region,
        deviceId: creds.deviceId || '',
        userId: creds.userId || '',
        label: creds.label || '',
      },
    },
  }
}

/** 构建 Trae 回环网关条目（国内站 trae + 国际站 trae-global + 可选企业版 trae-enterprise）。 */
export async function buildTraeEntries (ctx = {}) {
  const out = []
  for (const region of ['cn', 'ai', 'enterprise']) {
    const entry = await buildSingleTraeEntry(ctx, region)
    if (entry) out.push(entry)
  }
  return out
}

/** 兼容旧单条目调用：优先国内站，其次国际站。 */
export async function buildTraeEntry (ctx = {}) {
  const entries = await buildTraeEntries(ctx)
  return entries[0] || null
}

// ---------------------------------------------------------------------------
// AbortSignal 组合：外部 signal + 120s 超时
// ---------------------------------------------------------------------------
function combineSignals (external, timeoutMs) {
  const ctrl = new AbortController()
  const onAbort = () => {
    try { ctrl.abort(external?.reason) } catch { ctrl.abort() }
  }
  if (external) {
    if (external.aborted) onAbort()
    else if (typeof external.addEventListener === 'function') external.addEventListener('abort', onAbort, { once: true })
  }
  const timer = setTimeout(() => {
    try { ctrl.abort(new Error('trae_timeout')) } catch { ctrl.abort() }
  }, timeoutMs)
  if (timer && typeof timer.unref === 'function') timer.unref()
  const cleanup = () => {
    clearTimeout(timer)
    if (external && typeof external.removeEventListener === 'function') external.removeEventListener('abort', onAbort)
  }
  return { signal: ctrl.signal, cleanup }
}

// ---------------------------------------------------------------------------
// SSE 解析
// ---------------------------------------------------------------------------
function findBlockEnd (buf) {
  const i1 = buf.indexOf('\n\n')
  const i2 = buf.indexOf('\r\n\r\n')
  if (i1 < 0 && i2 < 0) return null
  if (i2 >= 0 && (i1 < 0 || i2 < i1)) return { blockEnd: i2, next: i2 + 4 }
  return { blockEnd: i1, next: i1 + 2 }
}

function parseSseBlock (block) {
  const lines = String(block).split(/\r?\n/)
  let event = ''
  const data = []
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  return { event, data: data.join('\n') }
}

// ---------------------------------------------------------------------------
// 用量归一化
// ---------------------------------------------------------------------------
function isTokenUsage (obj) {
  if (!isObject(obj) || Array.isArray(obj.choices)) return false
  return num(obj.prompt_tokens) !== undefined || num(obj.completion_tokens) !== undefined
}

function normalizeUsage (u) {
  if (!isObject(u)) return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  const prompt = num(u.prompt_tokens) ?? num(u.input_tokens)
  const completion = num(u.completion_tokens) ?? num(u.output_tokens)
  const total = num(u.total_tokens) ?? ((prompt !== undefined && completion !== undefined) ? prompt + completion : undefined)
  const out = {
    prompt_tokens: prompt ?? 0,
    completion_tokens: completion ?? 0,
    total_tokens: total ?? ((prompt ?? 0) + (completion ?? 0)),
  }
  const cached = num(u.prompt_tokens_details?.cached_tokens) ?? num(u.cache_read_input_tokens) ?? num(u.cache_read_tokens)
  if (cached !== undefined) out.prompt_tokens_details = { cached_tokens: cached }
  const reasoning = num(u.completion_tokens_details?.reasoning_tokens) ?? num(u.reasoning_tokens)
  if (reasoning !== undefined) out.completion_tokens_details = { reasoning_tokens: reasoning }
  return out
}

// ---------------------------------------------------------------------------
// 流式规范化 / 非流式聚合
// ---------------------------------------------------------------------------
function mergeToolCall (map, tc) {
  if (!isObject(tc)) return
  const index = Number.isInteger(tc.index) ? tc.index : map.size
  const cur = map.get(index) || { index, id: '', name: '', arguments: '' }
  if (typeof tc.id === 'string' && tc.id) cur.id = tc.id
  const fn = isObject(tc.function) ? tc.function : (isObject(tc.function_call) ? tc.function_call : null)
  if (fn) {
    if (typeof fn.name === 'string' && fn.name && !cur.name) cur.name = fn.name
    if (typeof fn.arguments === 'string') cur.arguments += fn.arguments
  }
  map.set(index, cur)
}

function makeChunk (ctx, delta, finishReason, usage) {
  return {
    id: ctx.id,
    object: 'chat.completion.chunk',
    created: ctx.created,
    model: ctx.model,
    choices: [{ index: 0, delta: delta || {}, finish_reason: finishReason ?? null }],
    ...(usage !== undefined ? { usage } : {}),
  }
}

function normalizeDeltaToolCalls (list) {
  if (!Array.isArray(list)) return list
  return list.map((tc) => {
    if (!isObject(tc)) return tc
    if (isObject(tc.function_call) && !isObject(tc.function)) {
      const next = { ...tc, function: tc.function_call }
      delete next.function_call
      if (!next.type) next.type = 'function'
      return next
    }
    return tc
  })
}

// 把一条上游事件规范成 OpenAI chunk；无法识别返回 null
function normalizeStreamEvent (obj, event, ctx) {
  if (!isObject(obj)) return null
  if (event === 'token_usage' || isTokenUsage(obj)) {
    return makeChunk(ctx, {}, null, normalizeUsage(obj))
  }
  if (Array.isArray(obj.choices)) {
    const choices = obj.choices.map((c, i) => {
      const rawDelta = isObject(c?.delta) ? c.delta : {}
      const delta = Array.isArray(rawDelta.tool_calls)
        ? { ...rawDelta, tool_calls: normalizeDeltaToolCalls(rawDelta.tool_calls) }
        : rawDelta
      return {
        index: Number.isInteger(c?.index) ? c.index : i,
        delta,
        finish_reason: c?.finish_reason ?? null,
      }
    })
    return {
      id: String(obj.id || ctx.id),
      object: 'chat.completion.chunk',
      created: num(obj.created) ?? ctx.created,
      model: String(obj.model || ctx.model),
      choices,
      ...(obj.usage !== undefined ? { usage: normalizeUsage(obj.usage) } : {}),
    }
  }
  // 兼容 Trae 非 OpenAI 形状（output 事件用 response/reasoning_content）
  if (typeof obj.response === 'string' || typeof obj.reasoning_content === 'string') {
    const delta = {}
    if (typeof obj.response === 'string' && obj.response) delta.content = obj.response
    if (typeof obj.reasoning_content === 'string' && obj.reasoning_content) delta.reasoning_content = obj.reasoning_content
    if (Array.isArray(obj.tool_calls) && obj.tool_calls.length) delta.tool_calls = normalizeDeltaToolCalls(obj.tool_calls)
    if (!Object.keys(delta).length) return null
    return makeChunk(ctx, delta, null)
  }
  return null
}

function accumulateEvent (obj, event, acc) {
  if (!isObject(obj)) return
  if (event === 'token_usage' || isTokenUsage(obj)) {
    acc.usage = normalizeUsage(obj)
    return
  }
  if (Array.isArray(obj.choices)) {
    if (obj.usage !== undefined) acc.usage = normalizeUsage(obj.usage)
    for (const c of obj.choices) {
      const delta = isObject(c?.delta) ? c.delta : {}
      if (typeof delta.content === 'string') acc.content += delta.content
      if (typeof delta.reasoning_content === 'string') acc.reasoning += delta.reasoning_content
      if (Array.isArray(delta.tool_calls)) for (const tc of delta.tool_calls) mergeToolCall(acc.toolCalls, tc)
      // 少数上游把终态内容放在 message 里
      const msg = isObject(c?.message) ? c.message : null
      if (msg) {
        if (typeof msg.content === 'string') acc.content += msg.content
        if (typeof msg.reasoning_content === 'string') acc.reasoning += msg.reasoning_content
        if (Array.isArray(msg.tool_calls)) for (const tc of msg.tool_calls) mergeToolCall(acc.toolCalls, tc)
      }
      if (c?.finish_reason) acc.finishReason = c.finish_reason
    }
    return
  }
  if (typeof obj.response === 'string' || typeof obj.reasoning_content === 'string') {
    if (typeof obj.response === 'string') acc.content += obj.response
    if (typeof obj.reasoning_content === 'string') acc.reasoning += obj.reasoning_content
    if (Array.isArray(obj.tool_calls)) for (const tc of obj.tool_calls) mergeToolCall(acc.toolCalls, tc)
  }
}

async function aggregateUpstream (upstream, ctx, translateFn = null) {
  const reader = upstream.body.getReader()
  const decoder = new TextDecoder()
  const acc = { content: '', reasoning: '', toolCalls: new Map(), finishReason: 'stop', usage: undefined }
  let buffer = ''
  const handle = (block) => {
    const { event, data } = parseSseBlock(block)
    if (!data || data === '[DONE]') return
    let obj
    try { obj = JSON.parse(data) } catch { return }
    if (typeof translateFn === 'function') {
      const chunk = translateFn(obj, event, ctx)
      if (chunk) accumulateEvent(chunk, '', acc)
    } else {
      accumulateEvent(obj, event, acc)
    }
  }
  try {
    while (true) {
      const r = await reader.read()
      if (r.done) break
      buffer += decoder.decode(r.value, { stream: true })
      let b
      while ((b = findBlockEnd(buffer))) {
        handle(buffer.slice(0, b.blockEnd))
        buffer = buffer.slice(b.next)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) handle(buffer)
  } finally {
    try { reader.releaseLock?.() } catch { /* ignore */ }
  }
  const message = { role: 'assistant', content: acc.content }
  if (acc.reasoning) message.reasoning_content = acc.reasoning
  if (acc.toolCalls.size) {
    message.tool_calls = [...acc.toolCalls.values()]
      .sort((a, b) => a.index - b.index)
      .map((t) => ({ id: t.id || '', type: 'function', function: { name: t.name, arguments: t.arguments } }))
  }
  return {
    id: ctx.id,
    object: 'chat.completion',
    created: ctx.created,
    model: ctx.model,
    choices: [{ index: 0, message, finish_reason: acc.finishReason || 'stop' }],
    usage: acc.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  }
}

async function streamUpstreamToClient (upstream, res, ctx, opts = {}) {
  const translateFn = typeof opts.translate === 'function' ? opts.translate : normalizeStreamEvent
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const reader = upstream.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let done = false
  let reachedEof = false
  const writeRaw = (s) => {
    if (res.writableEnded || res.destroyed) return
    try { res.write(s) } catch { /* ignore */ }
  }
  const handle = (block) => {
    const { event, data } = parseSseBlock(block)
    if (!data) return
    if (data === '[DONE]') {
      done = true
      writeRaw('data: [DONE]\n\n')
      return
    }
    let obj
    try { obj = JSON.parse(data) } catch { return }
    const chunk = translateFn(obj, event, ctx)
    if (chunk) writeRaw(`data: ${JSON.stringify(chunk)}\n\n`)
  }
  try {
    while (!done && !res.writableEnded && !res.destroyed) {
      const r = await reader.read()
      if (r.done) { reachedEof = true; break }
      buffer += decoder.decode(r.value, { stream: true })
      let b
      while ((b = findBlockEnd(buffer))) {
        handle(buffer.slice(0, b.blockEnd))
        buffer = buffer.slice(b.next)
        if (done || res.writableEnded || res.destroyed) break
      }
    }
    if (!done && !res.writableEnded && !res.destroyed) {
      buffer += decoder.decode()
      if (buffer.trim()) handle(buffer)
    }
    if (!done && !res.writableEnded && !res.destroyed) writeRaw('data: [DONE]\n\n')
    if (!res.writableEnded && !res.destroyed) res.end()
  } catch (e) {
    if (!res.writableEnded && !res.destroyed) { try { res.end() } catch { /* ignore */ } }
    throw e
  } finally {
    if (!reachedEof) { try { reader.cancel().catch(() => {}) } catch { /* ignore */ } }
    try { reader.releaseLock?.() } catch { /* ignore */ }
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

// ---------------------------------------------------------------------------
// 对外服务：OpenAI 请求 → Trae；客户端非流式时聚合为 JSON
// ---------------------------------------------------------------------------
export async function serveTraeChat ({ payload, entry, res, writeJson, signal, log } = {}) {
  const write = typeof writeJson === 'function' ? writeJson : defaultWriteJson
  const logFn = typeof log === 'function'
    ? log
    : (typeof entry?.adapter?.log === 'function' ? entry.adapter.log : () => {})
  const cred = entry?.adapter?.credentials || {}
  const token = String(cred.token || cred.accessToken || entry?.key || '').trim()
  if (!token) {
    return write(res, 502, { error: { message: 'Trae 凭据缺失', type: 'upstream_error' } })
  }

  let body
  try {
    body = buildTraeBody(payload, entry)
  } catch (e) {
    return write(res, 400, { error: { message: safeErr(e), type: 'invalid_request_error' } })
  }

  const region = normalizeRegion(cred.region || entry?.region || 'cn')
  const baseUrl = String(entry?.baseUrl || TRAE_REGION_GATEWAYS[region] || TRAE_BASE_URL).replace(/\/+$/, '')
  const agentV3Key = region === 'cn' ? resolveAgentV3Key({ agentV3Key: cred.agentV3Key || entry?.agentV3Key }) : null
  const useAgentV3Task = Boolean(agentV3Key)
  const allowedToolNames = new Set(
    (Array.isArray(payload?.tools) ? payload.tools : [])
      .map((t) => String(t?.function?.name || '').trim())
      .filter(Boolean),
  )
  const url = useAgentV3Task
    ? `${String(entry?.agentV3BaseUrl || TRAE_AGENT_V3_TASK_GATEWAY).replace(/\/+$/, '')}${TRAE_AGENT_V3_TASK_PATH}`
    : `${baseUrl}${TRAE_CHAT_PATH}`
  const fetchImpl = entry?.fetchImpl || globalThis.fetch
  const combined = combineSignals(signal, TRAE_TIMEOUT_MS)

  let activeToken = token
  if (cred.refreshToken && Number(cred.expiredAt) > 0 && Number(cred.expiredAt) - Date.now() < 5 * 60 * 1000) {
    const refreshed = await refreshTraeToken({ ...cred, region: region === 'enterprise' ? 'cn' : region }, fetchImpl, combined.signal)
    if (refreshed?.token) {
      activeToken = refreshed.token
      cred.token = refreshed.token
      cred.accessToken = refreshed.token
      cred.refreshToken = refreshed.refreshToken
      cred.expiredAt = refreshed.expiredAt
    }
  }

  const doPost = (tok) => {
    if (useAgentV3Task) {
      const taskBody = buildAgentV3TaskBody(payload, entry, { sessionId: body.session_id })
      const enc = encryptAgentV3TaskBody(JSON.stringify(taskBody), agentV3Key)
      return fetchImpl(url, {
        method: 'POST',
        headers: buildAgentV3TaskHeaders(
          { token: tok, userId: cred.userId || jwtUserId(tok) },
          enc,
        ),
        body: enc.body,
        signal: combined.signal,
      })
    }
    return fetchImpl(url, {
      method: 'POST',
      headers: buildTraeHeaders({
        token: tok,
        userId: cred.userId || jwtUserId(tok),
        region,
        extraHeaders: entry?.extraHeaders || {},
      }),
      body: JSON.stringify(body),
      signal: combined.signal,
    })
  }

  const t0 = Date.now()
  const healthId = String(entry?.name || (region === 'ai' ? 'trae-global' : (region === 'enterprise' ? 'trae-enterprise' : 'trae')))
  let upstream
  try {
    upstream = await doPost(activeToken)
    if (upstream && upstream.status === 401 && cred.refreshToken) {
      try { await upstream.body?.cancel?.() } catch { /* ignore */ }
      const refreshed = await refreshTraeToken({ ...cred, region: region === 'enterprise' ? 'cn' : region }, fetchImpl, combined.signal)
      if (refreshed?.token) {
        activeToken = refreshed.token
        cred.token = refreshed.token
        cred.accessToken = refreshed.token
        cred.refreshToken = refreshed.refreshToken
        cred.expiredAt = refreshed.expiredAt
        upstream = await doPost(activeToken)
      }
    }
  } catch (e) {
    combined.cleanup()
    if (signal?.aborted) {
      if (res?.headersSent) { try { res.end() } catch { /* ignore */ } return }
      return write(res, 499, { error: { message: '请求已取消', type: 'aborted' } })
    }
    const msg = sanitizeErrorText(e)
    providerHealth.markFailure(healthId, { status: 502, kind: 'server', message: msg })
    logFn('trae 上游请求失败：' + msg)
    if (res?.headersSent) { try { res.end() } catch { /* ignore */ } return }
    return write(res, 502, { error: { message: 'Trae 上游请求失败：' + msg, type: 'upstream_error' } })
  }

  if (!upstream || !upstream.ok) {
    const status = upstream?.status || 0
    let text = ''
    try { text = await upstream.text() } catch { text = '' }
    combined.cleanup()
    logFn(`trae 上游返回 HTTP ${status}`)
    const cls = classifyTraeError(status, text)
    const retryAfterSec = parseRetryAfterSec(upstream?.headers, 30)
    providerHealth.markFailure(healthId, { status: cls.status, kind: cls.kind, retryAfterSec, message: text || `HTTP ${status}` })
    if (cls.kind === 'soft_rate') {
      const ra = upstream?.headers?.get?.('retry-after') || '30'
      if (typeof res?.setHeader === 'function' && !res.headersSent) {
        res.setHeader('Retry-After', String(ra))
      }
      const isAccessRejected = /access_rejected/i.test(text)
      const bracketCode = /access_rejected\s*(\[[A-Za-z0-9_-]+\])/i.exec(text)?.[1] || ''
      return write(res, 429, {
        error: {
          message: cls.code === 4011
            ? (isAccessRejected
              ? `Trae 上游拒绝访问（4011 / access_rejected${bracketCode ? ` ${bracketCode}` : ''}）：服务端拦截了非官方通道或临时限制了该账号。请稍后重试或改用 Trae 官方客户端。`
              : 'Trae 已拒绝本次调用：该账号通道被限流（上游 4011）。请稍后重试或确认套餐/额度可用。')
            : cls.code === 4017
              ? 'Trae 上游风控临时限制账号（4017），请稍后重试或切换账号。'
              : ('Trae 上游限流（HTTP 429）：' + String(text).slice(0, 300)),
          type: 'rate_limit_error',
          ...(cls.code ? { upstream_code: cls.code } : {}),
        },
      })
    }
    if (cls.kind === 'hard_credit') {
      return write(res, 402, {
        error: {
          message: `Trae 账号额度已耗尽（${cls.code || 402}），请切换账号或等待刷新。`,
          type: 'insufficient_quota',
          ...(cls.code ? { upstream_code: cls.code } : {}),
        },
      })
    }
    if (cls.kind === 'authentication') {
      return write(res, 401, {
        error: {
          message: `Trae 鉴权失败（${cls.code || 401}），请重新登录。`,
          type: 'authentication_error',
          ...(cls.code ? { upstream_code: cls.code } : {}),
        },
      })
    }
    return write(res, 502, {
      error: { message: String(text || `Trae 上游返回 HTTP ${status}`).slice(0, 512), type: 'upstream_error' },
    })
  }

  providerHealth.markSuccess(healthId, Date.now() - t0)
  const ctx = { id: chunkId(), created: nowSec(), model: body.model }
  const wantStream = payload?.stream === true
  const translateStream = useAgentV3Task
    ? (obj, event, c) => translateAgentV3Event(event, obj, c, allowedToolNames.size ? allowedToolNames : null)
    : normalizeStreamEvent
  try {
    if (wantStream) {
      await streamUpstreamToClient(upstream, res, ctx, { translate: translateStream })
    } else {
      const json = await aggregateUpstream(upstream, ctx, useAgentV3Task ? translateStream : null)
      // 可选缓存用量回填（仅 CN 消费池、默认关闭）
      const cachedNow = json?.usage?.prompt_tokens_details?.cached_tokens ?? 0
      if (region === 'cn' && !cachedNow && (entry?.backfillCacheUsage === true || cred.backfillCacheUsage === true)) {
        const backfilled = await fetchTraeSessionCacheUsage({
          baseUrl,
          headers: buildTraeHeaders({ token: activeToken, userId: cred.userId || jwtUserId(activeToken), region: 'cn' }),
          sessionId: body.session_id,
          expectedPrompt: json?.usage?.prompt_tokens || 0,
          expectedCompletion: json?.usage?.completion_tokens || 0,
          fetchImpl,
        })
        if (backfilled && backfilled > 0) {
          json.usage.prompt_tokens_details = { ...(json.usage.prompt_tokens_details || {}), cached_tokens: backfilled }
        }
      }
      write(res, 200, json)
    }
  } catch (e) {
    if (!res?.headersSent) write(res, 502, { error: { message: safeErr(e), type: 'upstream_error' } })
    else { try { res.end() } catch { /* ignore */ } }
  } finally {
    combined.cleanup()
  }
}
