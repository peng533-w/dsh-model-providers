// core/providers/qoder.js
// Qoder 渠道网关适配模块（自研实现，不复制任何第三方包代码）。
//
// 职责：
//   1) buildQoderEntry(ctx)：读取本机 Qoder PAT，产出 local-gateway 可用的 provider entry；
//   2) serveQoderChat({ payload, entry, res, writeJson, signal })：把 OpenAI 兼容请求转发到
//       Qoder 上游（非 OpenAI 协议），并把结果重新编码为标准 OpenAI JSON / SSE 返回。
//
// 说明：本模块为项目 100% 自研实现，不依赖或复制任何第三方插件代码。

import { createHash, createCipheriv, publicEncrypt, randomBytes, randomUUID, constants as cryptoConst } from 'node:crypto'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir, hostname, userInfo } from 'node:os'

// ---------------------------------------------------------------------------
// 区域端点
// ---------------------------------------------------------------------------
const REGION_ENDPOINTS = {
  global: {
    baseUrl: 'https://api2.qoder.sh/',
    openApi: 'https://openapi.qoder.sh',
    center: 'https://center.qoder.sh',
  },
  china: {
    baseUrl: 'https://gateway.qoder.com.cn/',
    openApi: 'https://openapi.qoder.com.cn',
    center: 'https://gateway.qoder.com.cn',
  },
}

// 对话接口：始终流式（Encode=1 表示请求体需按 Qoder WAF 规则编码）。
const CHAT_PATH = 'algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1'
// 模型目录接口。
const MODEL_LIST_PATH = 'algo/api/v2/model/list?Encode=1'

const IDE_VERSION = '1.1.84'
const USER_AGENT = `qoder/${IDE_VERSION}`
const DEFAULT_TIMEOUT_MS = 120 * 1000
// jobToken 本地缓存时长（50 分钟），到期前复用、到期后重新 exchange。
const JOB_TOKEN_TTL_MS = 50 * 60 * 1000

function regionEndpoints (region) {
  return REGION_ENDPOINTS[region === 'china' ? 'china' : 'global']
}

// ---------------------------------------------------------------------------
// Encode=1 请求体编码：base64 → 三段重排 → 单字节查表置换
// ---------------------------------------------------------------------------
// 协议常量：Qoder WAF 请求体编码使用的 256 项单字节置换表。
// 这是上游协议的固定常量（由标准 base64 字母表映射到自定义字母表得出），
// 不属于业务逻辑，允许按协议照抄其数值。
const ENCODE_TABLE = Uint8Array.from([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
  32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 65, 44, 45, 46, 33,
  119, 46, 40, 107, 73, 81, 121, 88, 113, 87, 58, 59, 60, 36, 62, 63,
  64, 95, 100, 111, 82, 84, 103, 72, 90, 66, 75, 99, 71, 86, 106, 108,
  118, 112, 67, 44, 64, 97, 70, 83, 120, 35, 68, 91, 92, 93, 94, 95,
  96, 80, 117, 78, 74, 109, 101, 38, 105, 42, 77, 122, 76, 79, 69, 110,
  41, 115, 85, 114, 116, 104, 98, 102, 37, 89, 94, 123, 124, 125, 126, 127,
  128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143,
  144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159,
  160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175,
  176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191,
  192, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 203, 204, 205, 206, 207,
  208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223,
  224, 225, 226, 227, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239,
  240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255,
])

// 逆查表：解码时把自定义字母表字符还原回标准 base64 字符（'+' -> '=' 的逆是 '$' -> '='）。
const DECODE_TABLE = (() => {
  const std = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const table = new Uint8Array(256)
  for (let i = 0; i < 256; i++) table[i] = i
  for (let i = 0; i < 64; i++) table[ENCODE_TABLE[std.charCodeAt(i)]] = std.charCodeAt(i)
  table['$'.charCodeAt(0)] = '='.charCodeAt(0)
  return table
})()

/** 把一段 UTF-8/Buffer 文本按 Qoder 规则编码成 Encode=1 的请求体字符串。 */
export function qoderEncodeBody (plaintext) {
  const std = Buffer.isBuffer(plaintext) ? plaintext.toString('base64') : Buffer.from(plaintext).toString('base64')
  const n = std.length
  const a = Math.floor(n / 3)
  // 重排：尾段 + 中段 + 头段（各段长度分别为 a / n-2a / a）
  const rearranged = std.slice(n - a) + std.slice(a, n - a) + std.slice(0, a)
  const source = Buffer.from(rearranged, 'latin1')
  const target = Buffer.allocUnsafe(n)
  for (let i = 0; i < n; i++) target[i] = ENCODE_TABLE[source[i] ?? 0] ?? 0
  return target.toString('latin1')
}

/** qoderEncodeBody 的逆运算：还原成原始 UTF-8 文本。 */
export function qoderDecodeBody (encoded) {
  const source = Buffer.from(String(encoded), 'latin1')
  const n = source.length
  const middle = Buffer.allocUnsafe(n)
  for (let i = 0; i < n; i++) middle[i] = DECODE_TABLE[source[i] ?? 0] ?? 0
  const s = middle.toString('latin1')
  const a = Math.floor(n / 3)
  // 逆重排：头段 + 中段 + 尾段
  const tail = s.slice(0, a)
  const mid = s.slice(a, a + (n - 2 * a))
  const head = s.slice(a + (n - 2 * a))
  const std = head + mid + tail
  return Buffer.from(std, 'base64').toString('utf8')
}

// ---------------------------------------------------------------------------
// OpenAI messages -> Qoder 上游 messages 映射
// ---------------------------------------------------------------------------
function flattenText (content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part.text === 'string') return part.text
        return ''
      })
      .join('')
  }
  return ''
}

function normalizeArguments (args) {
  if (typeof args === 'string') return args
  if (args && typeof args === 'object') {
    try { return JSON.stringify(args) } catch { return '{}' }
  }
  return '{}'
}

/**
 * 把 OpenAI 兼容的 messages 数组转换为 Qoder 上游 messages 结构。
 * 支持 system / user（含内容分片）/ assistant（含 tool_calls、reasoning_content）/ tool 四种角色。
 * @param {Array} messages OpenAI messages
 * @returns {Array} 上游 messages
 */
export function mapOpenAIMessages (messages) {
  const out = []
  if (!Array.isArray(messages)) return out
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    const role = String(m.role || '').toLowerCase()

    // 工具结果消息：role=tool + tool_call_id
    if (role === 'tool') {
      const msg = {
        role: 'tool',
        tool_call_id: String(m.tool_call_id || m.toolCallId || ''),
        content: flattenText(m.content),
      }
      out.push(msg)
      continue
    }

    // 助手消息：文本 + tool_calls + 可选思考内容
    if (role === 'assistant') {
      const text = flattenText(m.content)
      const toolCalls = Array.isArray(m.tool_calls)
        ? m.tool_calls
          .filter((tc) => tc && (tc.function || tc.name))
          .map((tc) => {
            const fn = tc.function || tc
            return {
              id: String(tc.id || fn.id || ''),
              type: 'function',
              function: {
                name: String(fn.name || ''),
                arguments: normalizeArguments(fn.arguments),
              },
            }
          })
        : []
      const reasoning = typeof m.reasoning_content === 'string'
        ? m.reasoning_content
        : (typeof m.reasoning === 'string' ? m.reasoning : '')
      if (!text && toolCalls.length === 0 && !reasoning) continue
      const msg = { role: 'assistant', content: text || ' ' }
      if (toolCalls.length) msg.tool_calls = toolCalls
      if (reasoning) msg.reasoning_content = reasoning
      out.push(msg)
      continue
    }

    // 系统 / 开发者消息统一当作 system
    if (role === 'system' || role === 'developer') {
      const text = flattenText(m.content)
      if (text.trim()) out.push({ role: 'system', content: text })
      continue
    }

    // 其余按 user 处理，保留图文分片结构
    const content = m.content
    if (Array.isArray(content)) {
      const parts = []
      for (const part of content) {
        if (!part || typeof part !== 'object') continue
        if (part.type === 'text' && typeof part.text === 'string') {
          parts.push({ type: 'text', text: part.text })
        } else if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
          parts.push({ type: 'image_url', image_url: { url: part.image_url.url } })
        }
      }
      out.push({ role: 'user', content: parts.length ? parts : flattenText(content) })
    } else {
      out.push({ role: 'user', content: flattenText(content) })
    }
  }
  return out
}

/** OpenAI tools -> 上游 tools（统一为 function 形态）。 */
function mapOpenAITools (tools) {
  if (!Array.isArray(tools)) return []
  const out = []
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue
    const fn = t.function || t
    if (!fn || !fn.name) continue
    out.push({
      type: 'function',
      function: {
        name: String(fn.name),
        description: String(fn.description || ''),
        parameters: fn.parameters && typeof fn.parameters === 'object'
          ? fn.parameters
          : { type: 'object', properties: {} },
      },
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// 凭据读取（与 core/channels.js 的 qoderRegionLoad 保持同一套路径/字段）
// ---------------------------------------------------------------------------
function readJsonSafe (file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function isIsolatedPath (p) {
  if (!p) return false
  const low = String(p).replace(/\\/g, '/').toLowerCase()
  return low.includes('/temp/') || low.includes('/tmp/') || low.includes('/appdata/local/temp')
}

/** 计算 Qoder 数据目录：显式覆盖 > 环境变量 > profileDir > dshHome/profiles/* > dshHome > 用户主目录（非隔离）。 */
function qoderDataDir (ctx = {}) {
  if (ctx.qoderDataDir) return resolve(String(ctx.qoderDataDir))
  const env = process.env.DSH_QODER_DATA_DIR
  if (env != null && String(env).trim() !== '') return resolve(String(env).trim())
  const candidates = []
  if (ctx.profileDir) candidates.push(join(String(ctx.profileDir), '.dsh-qoder-connect'))
  const home = ctx.dshHome ? String(ctx.dshHome) : ''
  if (home) {
    const profBase = join(home, 'profiles')
    if (existsSync(profBase)) {
      try {
        const names = readdirSync(profBase).sort((a, b) => (a === 'desktop' ? -1 : b === 'desktop' ? 1 : a.localeCompare(b)))
        for (const n of names) candidates.push(join(profBase, n, '.dsh-qoder-connect'))
      } catch { /* ignore */ }
    }
    candidates.push(join(home, '.dsh-qoder-connect'))
  }
  const isolated = isIsolatedPath(ctx.modelHome) || isIsolatedPath(ctx.dshHome)
  if (!isolated) {
    candidates.push(join(homedir(), '.dsh-qoder-connect'))
    candidates.push(join(homedir(), '.qoder'))
  }
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  return candidates[0] || join(home || homedir(), '.dsh-qoder-connect')
}

/** 从 <modelHome>/channel-auth-methods.json 中读取指定区域的手动 PAT 覆盖。 */
function readQoderOverridePat (modelHome, region) {
  if (!modelHome) return ''
  const doc = readJsonSafe(join(String(modelHome), 'channel-auth-methods.json'))
  const entry = doc && doc.channels && (region === 'global' ? (doc.channels['qoder-global'] || doc.channels.qoder) : doc.channels.qoder)
  if (!entry || typeof entry !== 'object') return ''
  const wantGlobal = region === 'global'
  const ordered = []
  if (entry.active === 'secondary' && entry.secondary) ordered.push(entry.secondary)
  if (entry.primary) ordered.push(entry.primary)
  if (entry.active !== 'secondary' && entry.secondary) ordered.push(entry.secondary)
  for (const slot of ordered) {
    if (!slot || typeof slot !== 'object') continue
    const pat = String(slot.pat || slot.personalToken || slot.token || slot.key || '').trim()
    if (!pat) continue
    const sr = String(slot.region || '').trim().toLowerCase()
    if (sr) {
      const slotGlobal = sr === 'global' || sr === 'intl' || sr === 'ai'
      if (slotGlobal !== wantGlobal) continue
    } else if (wantGlobal) {
      continue
    }
    return pat
  }
  return ''
}

/** 从凭据文档里挑出实际要用的 PAT（优先 activeId，其次首条）。 */
function pickPat (doc) {
  if (!doc || !Array.isArray(doc.credentials)) return null
  let list = doc.credentials.filter((c) => c && typeof c.pat === 'string' && c.pat.trim())
  if (!list.length) return null
  if (doc.activeId) {
    const idx = list.findIndex((c) => c.id === doc.activeId)
    if (idx > 0) list = [list[idx], ...list.slice(0, idx), ...list.slice(idx + 1)]
  }
  return list[0].pat.trim()
}

/** 稳定的机器码：优先读插件落盘的机器码文件，否则由宿主机信息 sha256 派生。 */
function resolveMachineId (dir) {
  try {
    const file = join(dir, 'state', '.qoder-machine-id')
    if (existsSync(file)) {
      const t = readFileSync(file, 'utf8').trim()
      if (t) return t
    }
  } catch { /* 忽略，回退派生 */ }
  const seed = `${hostname()}\0${(() => { try { return userInfo().username } catch { return '' } })()}\0${dir}`
  const h = createHash('sha256').update(seed).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/** 读取指定区域的 Qoder 凭据：channel-auth-methods 覆盖 > 本地凭据文件 > 环境变量（非隔离）。 */
function readQoderRegionCredential (ctx = {}, region = 'china') {
  const dir = qoderDataDir(ctx)
  const machineId = resolveMachineId(dir)
  const ovPat = readQoderOverridePat(ctx.modelHome, region)
  if (ovPat) return { pat: ovPat, region, machineId, source: 'override', dataDir: dir }
  const file = join(dir, region === 'global' ? '.qoder-global-auth.json' : '.qoder-auth.json')
  const filePat = pickPat(readJsonSafe(file))
  if (filePat) return { pat: filePat, region, machineId, source: 'auth-file', dataDir: dir }
  const isolated = isIsolatedPath(ctx.modelHome) || isIsolatedPath(ctx.dshHome) || !!ctx.qoderDataDir
  if (!isolated) {
    const envName = region === 'global' ? 'QODER_PERSONAL_ACCESS_TOKEN' : 'QODER_CN_PERSONAL_ACCESS_TOKEN'
    const envPat = String(process.env[envName] || '').trim()
    if (envPat) return { pat: envPat, region, machineId, source: 'env', dataDir: dir }
  }
  return null
}

/** 读取本机 Qoder 凭据（兼容单区域调用）：优先中国区，其次国际区。 */
function readQoderCredentials (ctx = {}) {
  for (const region of ['china', 'global']) {
    const c = readQoderRegionCredential(ctx, region)
    if (c) return c
  }
  return null
}

/** 从 Qoder 本地目录缓存读取模型列表及元数据（不含 auto）。 */
function readQoderCatalogFallback (dataDir, region, entryName, displayPrefix) {
  const file = join(dataDir, 'state', region === 'global' ? '.qoder-global-catalog.json' : '.qoder-catalog.json')
  const doc = readJsonSafe(file)
  const entries = (doc && doc.entries) || {}
  const out = []
  const meta = {}
  const seen = new Set()
  for (const v of Object.values(entries)) {
    for (const m of (v?.models || [])) {
      const id = String(m?.id || '').trim()
      if (!id || seen.has(id) || /^auto$|[-_]auto$/i.test(id)) continue
      seen.add(id)
      const cw = Number(m.contextWindow || m.defaultContextWindow || 0) || 0
      const creditsRaw = m.billing && m.billing.credits != null ? String(m.billing.credits).trim() : ''
      const rateMatch = /^x?(\d+(?:\.\d+)?)$/i.exec(creditsRaw)
      const creditMultiplier = rateMatch ? Number(rateMatch[1]) : undefined
      const creditDisplay = creditMultiplier !== undefined ? `${Number(creditMultiplier.toFixed(4))}x` : ''
      const displayName = `${displayPrefix} · ${m.name || id}`
      out.push({
        id,
        raw: id,
        alias: `${entryName}/${id}`,
        displayName,
        ...(cw > 0 ? { contextWindow: cw } : {}),
        ...(creditMultiplier !== undefined ? { creditMultiplier, creditDisplay } : {}),
        ...(m.supportsImages ? { multimodal: true } : {}),
        ...(m.reasoning === true || m.reasoning?.supports ? { reasoning: true } : {}),
      })
      meta[id] = {
        ...(m.name ? { name: String(m.name).trim() } : {}),
        ...(cw > 0 ? { contextWindow: cw } : {}),
        ...(creditMultiplier !== undefined ? { creditMultiplier, creditDisplay } : {}),
        ...(m.supportsImages ? { multimodal: true } : {}),
        ...(m.reasoning === true || m.reasoning?.supports ? { reasoning: true } : {}),
      }
    }
  }
  return { models: out, meta }
}

// ---------------------------------------------------------------------------
// 上游 HTTP 辅助
// ---------------------------------------------------------------------------
function redact (text) {
  return String(text || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/("?(?:personal_token|token|jobToken|authorization)"?\s*[:=]\s*"?)[^"\s,}]+/gi, '$1***')
}

function summarize (text, max = 300) {
  const s = redact(text).replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) + '…' : s
}

class UpstreamError extends Error {
  constructor (message, status = 502, cause, retryAfterSeconds = 0) {
    super(message)
    this.name = 'UpstreamError'
    this.status = status
    this.retryAfterSeconds = retryAfterSeconds
    if (cause) this.cause = cause
  }
}

/** 组合外部 signal 与内部超时，返回受控 AbortController。 */
function makeAbort (signal, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController()
  let timer = null
  const onAbort = () => { try { controller.abort(signal.reason) } catch { /* ignore */ } }
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => { try { controller.abort(new Error('qoder upstream timeout')) } catch { /* ignore */ } }, timeoutMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }
  const dispose = () => {
    if (timer) clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
  return { signal: controller.signal, dispose, abort: (r) => { try { controller.abort(r) } catch { /* ignore */ } } }
}

function qoderHeaders (jobToken, machineId, clientType = '5') {
  const h = {
    accept: 'application/json',
    'accept-encoding': 'identity',
    'user-agent': USER_AGENT,
    'cosy-clienttype': clientType,
    'Cosy-Version': IDE_VERSION,
    authorization: `Bearer ${jobToken}`,
  }
  if (machineId) {
    h['Cosy-MachineToken'] = machineId
    h['Cosy-MachineType'] = 'host'
  }
  return h
}

/** PAT -> jobToken 换取。 */
async function exchangeJobToken (region, pat, signal) {
  const ep = regionEndpoints(region)
  const res = await fetch(`${ep.openApi}/api/v1/jobToken/exchange`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': USER_AGENT,
      'cosy-clienttype': '5',
      'Cosy-Version': IDE_VERSION,
    },
    body: JSON.stringify({ personal_token: pat }),
    signal,
  })
  const text = await res.text().catch(() => '')
  if (!res.ok) throw new UpstreamError(`Qoder 换令牌失败（HTTP ${res.status}）: ${summarize(text)}`, 502)
  let data = null
  try { data = JSON.parse(text) } catch { /* ignore */ }
  const token = data && (data.token || data.jobToken || (data.data && (data.data.token || data.data.jobToken)))
  if (!token) throw new UpstreamError('Qoder 未返回 jobToken（PAT 可能无效）', 502)
  return { token, expiresIn: Number(data.expires_in) || 0 }
}

/** 用 jobToken 拉取用户信息（仅取 userID，供 COSY 鉴权使用）。 */
async function fetchUserId (region, jobToken, machineId, signal) {
  const ep = regionEndpoints(region)
  const res = await fetch(`${ep.openApi}/api/v1/userinfo`, {
    headers: qoderHeaders(jobToken, machineId),
    signal,
  })
  if (!res.ok) return null
  let data = null
  try { data = await res.json() } catch { return null }
  const id = data && (data.id != null ? data.id : (data.userID != null ? data.userID : data.uid))
  return id != null && id !== '' ? String(id) : null
}

/**
 * 确保 entry.adapter.credentials 上有可用的 jobToken（含 50 分钟缓存）与 userID。
 * jobToken 过期会自动重新 exchange。
 */
async function ensureCredentials (creds, signal) {
  if (!creds || !creds.pat) throw new UpstreamError('Qoder 缺少本机 PAT 凭据', 502)
  const now = Date.now()
  if (creds.jobToken && creds.jobTokenAt && (now - creds.jobTokenAt) < JOB_TOKEN_TTL_MS) {
    return { jobToken: creds.jobToken, userID: creds.userID || null }
  }
  const { token } = await exchangeJobToken(creds.region, creds.pat, signal)
  creds.jobToken = token
  creds.jobTokenAt = now
  if (!creds.userID) {
    try { creds.userID = await fetchUserId(creds.region, token, creds.machineId, signal) } catch { /* 拿不到就用简单鉴权头 */ }
  }
  return { jobToken: token, userID: creds.userID || null }
}

// ---------------------------------------------------------------------------
// COSY 鉴权头（Qoder 官方网关对 chat 接口的签名要求）
// 说明：这是上游协议的鉴权方式；由 userID + jobToken 按 RSA+AES+MD5 生成。
// RSA 公钥为协议常量（公钥，非密钥材料）。
// ---------------------------------------------------------------------------
const QODER_RSA_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`

const MACHINE_OS = `${process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : process.arch}_${process.platform}`

function computeSigPath (urlStr) {
  let sigPath = new URL(urlStr).pathname
  if (sigPath.startsWith('/algo')) sigPath = sigPath.substring(5)
  return sigPath
}

function rsaEncryptBase64 (data) {
  return publicEncrypt(
    { key: QODER_RSA_PUBLIC_KEY, padding: cryptoConst.RSA_PKCS1_PADDING },
    typeof data === 'string' ? Buffer.from(data) : data,
  ).toString('base64')
}

function aesEncryptCBCBase64 (plaintext, keyStr) {
  const cipher = createCipheriv('aes-128-cbc', Buffer.from(keyStr), Buffer.from(keyStr))
  let encrypted = cipher.update(plaintext, 'utf8', 'base64')
  encrypted += cipher.final('base64')
  return encrypted
}

/** 构造 chat 接口的 COSY 鉴权头。 */
function buildCosyHeaders (body, requestURL, { userID, jobToken, machineId }) {
  const aesKey = randomUUID().replace(/-/g, '').slice(0, 16)
  const userInfoJson = JSON.stringify({
    uid: userID,
    security_oauth_token: jobToken,
    name: '',
    aid: '',
    email: '',
  })
  const infoB64 = aesEncryptCBCBase64(userInfoJson, aesKey)
  const cosyKey = rsaEncryptBase64(aesKey)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const cosyPayload = {
    version: 'v1',
    requestId: randomUUID(),
    info: infoB64,
    cosyVersion: IDE_VERSION,
    ideVersion: '',
  }
  const payloadB64 = Buffer.from(JSON.stringify(cosyPayload)).toString('base64')
  const sigPath = computeSigPath(requestURL)
  const bodyText = body ? (Buffer.isBuffer(body) ? body.toString('utf8') : String(body)) : ''
  const sig = createHash('md5').update(`${payloadB64}\n${cosyKey}\n${timestamp}\n${bodyText}\n${sigPath}`).digest('hex')
  const bodyHash = createHash('md5').update(body || '').digest('hex')
  const bodyLen = body ? String(Buffer.isBuffer(body) ? body.length : Buffer.byteLength(String(body))) : '0'
  return {
    Authorization: `Bearer COSY.${payloadB64}.${sig}`,
    'Cosy-Key': cosyKey,
    'Cosy-User': String(userID),
    'Cosy-Date': timestamp,
    'Cosy-Version': IDE_VERSION,
    'Cosy-Machineid': machineId,
    'Cosy-Machinetoken': machineId,
    'Cosy-Machinetype': '5',
    'Cosy-Machineos': MACHINE_OS,
    'Cosy-Clienttype': '5',
    'Cosy-Clientip': '127.0.0.1',
    'Cosy-Bodyhash': bodyHash,
    'Cosy-Bodylength': bodyLen,
    'Cosy-Sigpath': sigPath,
    'Cosy-Data-Policy': 'disagree',
    'Cosy-Organization-Id': '',
    'Cosy-Organization-Tags': '',
    'Login-Version': 'v2',
    'X-Request-Id': randomUUID(),
  }
}

/** 组装 chat 请求头：有 userID 用 COSY 签名，否则退回简单 jobToken 鉴权头。 */
function buildChatHeaders ({ auth, machineId, modelKey, modelSource, body, url }) {
  const common = {
    accept: 'text/event-stream',
    'content-type': 'application/json',
    'cache-control': 'no-cache',
    'accept-encoding': 'identity',
    'x-model-key': String(modelKey || 'cmodel'),
    'x-model-source': String(modelSource || 'system'),
  }
  if (auth.userID) {
    return {
      ...common,
      'user-agent': USER_AGENT,
      ...buildCosyHeaders(body, url, { userID: auth.userID, jobToken: auth.jobToken, machineId }),
    }
  }
  return { ...qoderHeaders(auth.jobToken, machineId), ...common, 'user-agent': USER_AGENT }
}

// ---------------------------------------------------------------------------
// 请求体构造
// ---------------------------------------------------------------------------
function lastUserText (messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m && m.role === 'user') return flattenText(m.content)
  }
  return ''
}

function buildRequestBody ({ payload, model, messages, tools, region, sessionId }) {
  const modelKey = model || 'cmodel'
  const requestId = randomUUID()
  const userText = lastUserText(messages)
  const maxTokens = Number(payload && (payload.max_tokens ?? payload.max_completion_tokens))
  const hasMaxTokens = Number.isFinite(maxTokens) && maxTokens > 0
  const session = sessionId
    ? `${stableSessionPrefix(modelKey)}-${String(sessionId)}`
    : `${stableSessionPrefix(modelKey)}-${requestId}`
  const rawEffort = String((payload && payload.reasoning_effort) || '').trim().toLowerCase()
  const isReasoning = !!rawEffort && rawEffort !== 'none' && rawEffort !== 'off'
  return {
    request_id: requestId,
    request_set_id: requestId,
    chat_record_id: requestId,
    session_id: session,
    stream: true,
    chat_task: 'FREE_INPUT',
    is_reply: true,
    is_retry: false,
    source: 1,
    version: '3',
    session_type: region === 'china' ? 'qoderclicn' : 'qodercli',
    agent_id: 'agent_common',
    task_id: 'common',
    code_language: '',
    chat_prompt: '',
    image_urls: null,
    aliyun_user_type: '',
    system: '',
    messages,
    tools,
    parameters: hasMaxTokens ? { max_tokens: Math.floor(maxTokens) } : {},
    chat_context: {
      chatPrompt: '',
      imageUrls: null,
      extra: {
        context: [],
        modelConfig: { key: modelKey, is_reasoning: isReasoning, ...(isReasoning ? { reasoning_effort: rawEffort } : {}) },
        originalContent: userText,
      },
      features: [],
      text: userText,
    },
    model_config: {
      key: modelKey,
      is_reasoning: isReasoning,
      ...(isReasoning ? { reasoning_effort: rawEffort, thinking_level: rawEffort } : {}),
      ...(hasMaxTokens ? { max_output_tokens: Math.floor(maxTokens) } : {}),
      source: 'system',
    },
    business: {
      product: 'cli',
      version: IDE_VERSION,
      type: 'agent',
      stage: 'start',
      id: requestId,
      name: userText.slice(0, 30),
      model_key: modelKey,
      begin_at: Date.now(),
    },
  }
}

function stableSessionPrefix (modelKey) {
  return createHash('sha256').update(`qoder-session\0${modelKey}`).digest('hex').slice(0, 16)
}

// ---------------------------------------------------------------------------
// 上游 SSE 解析
// ---------------------------------------------------------------------------
function normalizeUsage (u) {
  if (!u || typeof u !== 'object') return null
  const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0
  const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0
  const total = Number(u.total_tokens ?? (prompt + completion)) || (prompt + completion)
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total }
}

function mapFinishReason (value) {
  if (value == null || value === '') return null
  if (value === 'stop') return 'stop'
  if (value === 'length') return 'length'
  if (value === 'tool_calls' || value === 'toolUse' || value === 'function_call') return 'tool_calls'
  if (value === 'content_filter' || value === 'refusal' || value === 'sensitive') return 'stop'
  return 'stop'
}

/**
 * 解析一条 data: 报文，返回统一事件对象或 null。
 * 兼容两种结构：outer {statusCodeValue, body:"<json>"} 与直接 JSON。
 */
function parseSseData (raw) {
  if (!raw || raw === '[DONE]') return { done: true }
  let outer
  try { outer = JSON.parse(raw) } catch { return null }
  if (outer && typeof outer === 'object' && typeof outer.statusCodeValue === 'number' && outer.statusCodeValue !== 200) {
    const rawBody = String(outer.body || '')
    const retrySec = parseRetryAfterSeconds(rawBody)
    const isQueued = outer.statusCodeValue === 429 || retrySec > 0 || /"isQueued"\s*:\s*true|\\"isQueued\\"\s*:\s*true|"10605"|\\"10605\\"/.test(rawBody)
    if (isQueued) {
      const q = extractQueueInfo(rawBody)
      const waitSec = retrySec > 0 ? retrySec : (q?.retryAfterSeconds > 0 ? Math.ceil(q.retryAfterSeconds) : 0)
      const codeTag = [q?.code || '10605', q?.subCode].filter(Boolean).join('/')
      const modelTag = q?.modelKey ? ` · ${q.modelKey}` : ''
      // 文案不透出原始 403 状态码，避免宿主将上游排队/资源限流误分类为 AUTH（API 密钥无效）
      throw new UpstreamError(
        `Qoder 上游模型当前排队或资源受限（${codeTag}${modelTag}）${waitSec > 0 ? `，建议 ${waitSec}s 后重试` : ''}，可稍后重试或切换其他模型`,
        429,
        undefined,
        waitSec,
      )
    }
    throw new UpstreamError(`Qoder SSE 状态 ${outer.statusCodeValue}: ${summarize(rawBody)}`, outer.statusCodeValue === 401 ? 401 : 502)
  }
  let inner = outer
  if (outer && typeof outer.body === 'string' && outer.body.trim()) {
    const bodyText = outer.body.trim()
    if (bodyText === '[DONE]') return { done: true }
    try { inner = JSON.parse(bodyText) } catch { inner = null }
  }
  if (!inner || typeof inner !== 'object') return null
  // 某些返回会把结果再包一层 llm_model_result
  let model = inner
  if (Object.prototype.hasOwnProperty.call(inner, 'llm_model_result')) {
    const v = inner.llm_model_result
    if (typeof v === 'string') {
      try { model = JSON.parse(v) } catch { model = inner }
    } else if (v && typeof v === 'object') {
      model = v
    }
  }
  const event = { content: '', reasoning: '', toolCalls: [], usage: null, finish: null }
  const usage = (model && model.usage) || (inner && inner.usage)
  if (usage) event.usage = normalizeUsage(usage)
  const choices = (model && Array.isArray(model.choices) ? model.choices : null) ||
    (inner && Array.isArray(inner.choices) ? inner.choices : [])
  for (const ch of choices) {
    if (!ch || typeof ch !== 'object') continue
    if (ch.finish_reason) event.finish = mapFinishReason(ch.finish_reason)
    const d = ch.delta || ch.message || {}
    if (typeof d.reasoning_content === 'string') event.reasoning += d.reasoning_content
    if (typeof d.content === 'string') event.content += d.content
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) if (tc && typeof tc === 'object') event.toolCalls.push(tc)
    }
  }
  // 兜底：直接给一个字符串结果
  if (!event.content && !event.reasoning && !event.toolCalls.length && model && typeof model.content === 'string') {
    event.content = model.content
  }
  if (!event.content && !event.reasoning && !event.toolCalls.length && !event.usage && !event.finish) return null
  return event
}

/** 逐行读取上游 SSE body，产出统一事件。 */
async function * readQoderStream (stream, signal) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let done = false
  try {
    while (!done) {
      if (signal && signal.aborted) break
      const { value, done: readerDone } = await reader.read()
      if (readerDone) {
        buffer += decoder.decode()
        done = true
      } else {
        buffer += decoder.decode(value, { stream: true })
      }
      let lineEnd
      while ((lineEnd = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, lineEnd)
        buffer = buffer.slice(lineEnd + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        line = line.trim()
        if (!line.startsWith('data:')) continue
        const raw = line.slice(5).trim()
        if (!raw) continue
        const event = parseSseData(raw)
        if (!event) continue
        if (event.done) { done = true; break }
        yield event
      }
    }
  } finally {
    try { await reader.cancel() } catch { /* ignore */ }
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// provider entry 构建
// ---------------------------------------------------------------------------
async function buildQoderRegionEntry (ctx = {}, region = 'china') {
  const entryName = region === 'global' ? 'qoder-global' : 'qoder'
  const label = region === 'global' ? 'Qoder 国际站' : 'Qoder 国内站'
  const displayPrefix = region === 'global' ? 'Qoder 国际' : 'Qoder 国内'
  if (ctx.disabled && typeof ctx.disabled.has === 'function' && ctx.disabled.has(entryName)) return null
  if (region === 'china' && ctx.disabled && typeof ctx.disabled.has === 'function' && ctx.disabled.has('qoder')) return null

  const cred = readQoderRegionCredential(ctx, region)
  if (!cred || !cred.pat) return null

  const catFallback = readQoderCatalogFallback(cred.dataDir, region, entryName, displayPrefix)
  let models = []
  if (typeof ctx.pickChannelModels === 'function') {
    try {
      const picked = await ctx.pickChannelModels(entryName, displayPrefix)
      if (Array.isArray(picked) && picked.length) models = picked
    } catch { /* ignore */ }
  }
  // 国际站优先用独立目录，避免混入国内站模型；仅国内站允许直接复用 catFallback 或已选模型
  if (!models.length && catFallback.models.length) models = catFallback.models
  if (!models.length) return null

  const ep = regionEndpoints(region)
  return {
    name: entryName,
    label,
    displayPrefix,
    baseUrl: ep.baseUrl,
    key: '',
    extraHeaders: {},
    forceStream: true,
    isChannel: true,
    models,
    modelMeta: catFallback.meta,
    adapterName: 'qoder',
    adapter: {
      serve: serveQoderChat,
      credentials: {
        pat: cred.pat,
        region,
        machineId: cred.machineId,
        source: cred.source || '',
        jobToken: null,
        jobTokenAt: 0,
        userID: null,
      },
    },
  }
}

/** 构建双区 Qoder provider entries（国内站 qoder + 国际站 qoder-global）。 */
export async function buildQoderEntries (ctx = {}) {
  const out = []
  for (const region of ['china', 'global']) {
    const entry = await buildQoderRegionEntry(ctx, region)
    if (entry) out.push(entry)
  }
  return out
}

/** 兼容旧单条目调用：优先国内站，其次国际站。 */
export async function buildQoderEntry (ctx = {}) {
  const entries = await buildQoderEntries(ctx)
  return entries[0] || null
}

function parseRetryAfterSeconds (text, headerValue) {
  const h = Number(headerValue)
  if (Number.isFinite(h) && h > 0) return Math.ceil(h)
  try {
    const obj = JSON.parse(String(text || ''))
    const n = Number(obj?.retryAfterSeconds ?? obj?.retry_after_seconds ?? obj?.retry_after ?? obj?.data?.retryAfterSeconds)
    if (Number.isFinite(n) && n > 0) return Math.ceil(n)
  } catch { /* ignore */ }
  const m = /retryAfterSeconds\\?["']?\s*[:=]\s*(\d+)/i.exec(String(text || ''))
  if (m) return Number(m[1])
  return 0
}

function extractQueueInfo (rawBody) {
  let obj = null
  try { obj = JSON.parse(String(rawBody || '')) } catch { return null }
  if (!obj || typeof obj !== 'object') return null
  let inner = obj
  if (typeof obj.message === 'string') {
    try { inner = JSON.parse(obj.message) } catch { inner = obj }
  }
  let detail = inner
  if (inner && typeof inner.message === 'string') {
    try { detail = JSON.parse(inner.message) } catch { detail = inner }
  }
  return {
    code: String(inner?.code || obj?.code || '').trim(),
    subCode: String(inner?.subCode || detail?.subCode || obj?.subCode || '').trim(),
    isQueued: detail?.isQueued === true || inner?.isQueued === true || obj?.isQueued === true,
    modelKey: String(detail?.modelKey || inner?.modelKey || '').trim(),
    retryAfterSeconds: Number(detail?.retryAfterSeconds ?? inner?.retryAfterSeconds ?? obj?.retryAfterSeconds ?? detail?.waitTime ?? 0) || 0,
  }
}

// ---------------------------------------------------------------------------
// 对话转发
// ---------------------------------------------------------------------------
/**
 * 转发一次 OpenAI 兼容对话请求到 Qoder 上游。
 * @param {{payload:object, entry:object, res:import('node:http').ServerResponse,
 *          writeJson:Function, signal?:AbortSignal}} args
 */
export async function serveQoderChat ({ payload, entry, res, writeJson, signal }) {
  const creds = entry && entry.adapter && entry.adapter.credentials
  const region = (creds && creds.region) || 'global'
  const ep = regionEndpoints(region)
  const model = String((payload && payload.model) || 'qoder')
  const wantStream = payload && payload.stream === true
  const id = 'chatcmpl-' + randomBytes(12).toString('hex')
  const created = Math.floor(Date.now() / 1000)
  const guard = makeAbort(signal, DEFAULT_TIMEOUT_MS)

  const sendChunk = (delta, finishReason = null, extra = {}) => {
    if (res.writableEnded || res.destroyed) return
    const chunk = {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...extra,
    }
    res.write('data: ' + JSON.stringify(chunk) + '\n\n')
  }

  try {
    const fetchImpl = (entry && entry.fetchImpl) || globalThis.fetch
    const doRequest = async () => {
      const auth = await ensureCredentials(creds, guard.signal)
      const upstreamMessages = mapOpenAIMessages(payload && payload.messages)
      const tools = mapOpenAITools(payload && payload.tools)
      const body = buildRequestBody({
        payload,
        model,
        messages: upstreamMessages,
        tools,
        region,
        sessionId: payload && payload.session_id,
      })
      const encoded = Buffer.from(qoderEncodeBody(JSON.stringify(body)), 'utf8')
      const url = `${ep.baseUrl}${CHAT_PATH}`
      const headers = buildChatHeaders({
        auth,
        machineId: creds.machineId,
        modelKey: model,
        modelSource: 'system',
        body: encoded,
        url,
      })
      return fetchImpl(url, { method: 'POST', headers, body: encoded, signal: guard.signal })
    }

    let up = await doRequest()
    // 401 时失效缓存 jobToken 并重换重试一次
    if (up.status === 401) {
      try { await up.body?.cancel?.() } catch { /* ignore */ }
      creds.jobToken = null
      creds.jobTokenAt = 0
      up = await doRequest()
    }
    if (!up.ok) {
      const text = await up.text().catch(() => '')
      const retrySec = parseRetryAfterSeconds(text, up.headers?.get?.('retry-after'))
      if (up.status === 429 || retrySec > 0) {
        if (retrySec > 0 && typeof res.setHeader === 'function' && !res.headersSent) {
          res.setHeader('Retry-After', String(retrySec))
        }
        if (!res.headersSent) {
          writeJson(res, 429, { error: { message: `Qoder 上游限流/排队（HTTP ${up.status}）: ${summarize(text)}`, type: 'rate_limit_error', ...(retrySec > 0 ? { retry_after_seconds: retrySec } : {}) } })
        }
        return
      }
      const err = new UpstreamError(`Qoder 上游返回 HTTP ${up.status}: ${summarize(text)}`, up.status === 401 ? 401 : 502)
      throw err
    }
    if (!up.body) throw new UpstreamError('Qoder 上游返回空响应体', 502)

    // ---------- 非流式：聚合后一次性返回标准 OpenAI JSON ----------
    if (!wantStream) {
      const agg = { content: '', reasoning: '', usage: null, finish: null, tools: new Map() }
      for await (const ev of readQoderStream(up.body, guard.signal)) {
        if (ev.content) agg.content += ev.content
        if (ev.reasoning) agg.reasoning += ev.reasoning
        if (ev.usage) agg.usage = ev.usage
        if (ev.finish) agg.finish = ev.finish
        for (const tc of ev.toolCalls) accumulateToolCall(agg.tools, tc)
      }
      const message = { role: 'assistant', content: agg.content }
      if (agg.reasoning) message.reasoning_content = agg.reasoning
      const calls = finalizeToolCalls(agg.tools)
      if (calls.length) message.tool_calls = calls
      const out = {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [{
          index: 0,
          message,
          finish_reason: calls.length ? 'tool_calls' : (agg.finish || 'stop'),
        }],
      }
      if (agg.usage) out.usage = agg.usage
      if (!res.headersSent) writeJson(res, 200, out)
      return
    }

    // ---------- 流式：先预读首条事件，避免上游在 HTTP 200 SSE 内返回排队/错误时误写 200 头 ----------
    const iter = readQoderStream(up.body, guard.signal)
    let firstStep
    let finalUsage = null
    let finalFinish = null
    const streamTools = new Map()
    const handleStreamEvent = (ev) => {
      if (ev.reasoning) sendChunk({ reasoning_content: ev.reasoning })
      if (ev.content) sendChunk({ content: ev.content })
      if (ev.toolCalls.length) {
        for (const tc of ev.toolCalls) {
          const delta = toToolCallDelta(streamTools, tc)
          if (delta) sendChunk({ tool_calls: [delta] })
        }
      }
      if (ev.usage) finalUsage = ev.usage
      if (ev.finish) finalFinish = ev.finish
    }
    try {
      firstStep = await iter.next()
      if (!res.headersSent) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
      }
      sendChunk({ role: 'assistant' })
      if (!firstStep.done && firstStep.value) handleStreamEvent(firstStep.value)
      while (!firstStep.done) {
        const nextStep = await iter.next()
        if (nextStep.done) break
        if (nextStep.value) handleStreamEvent(nextStep.value)
      }
    } finally {
      try { await iter.return?.() } catch { /* ignore */ }
    }
    if (finalUsage && !res.writableEnded && !res.destroyed) {
      res.write('data: ' + JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [],
        usage: finalUsage,
      }) + '\n\n')
    }
    sendChunk({}, streamTools.size > 0 ? 'tool_calls' : (finalFinish || 'stop'))
    if (!res.writableEnded && !res.destroyed) res.end('data: [DONE]\n\n')
  } catch (err) {
    const msg = err && err.message ? err.message : String(err)
    const code = (err && Number.isInteger(err.status)) ? err.status : 502
    const ra = Number(err && err.retryAfterSeconds) || 0
    if (code === 429 && ra > 0 && typeof res.setHeader === 'function' && !res.headersSent) {
      res.setHeader('Retry-After', String(ra))
    }
    if (!res.headersSent) {
      writeJson(res, code, { error: { message: msg, type: code === 429 ? 'rate_limit_error' : 'upstream_error', ...(ra > 0 ? { retry_after_seconds: ra } : {}) } })
    } else if (!res.writableEnded && !res.destroyed) {
      try {
        res.end('data: ' + JSON.stringify({ error: { message: msg, type: code === 429 ? 'rate_limit_error' : 'upstream_error' } }) + '\n\n')
      } catch { /* ignore */ }
    }
  } finally {
    guard.dispose()
  }
}

// 工具调用累积/增量辅助
function accumulateToolCall (map, tc) {
  const index = Number.isInteger(tc.index) ? tc.index : 0
  let state = map.get(index)
  if (!state) { state = { id: '', name: '', arguments: '' }; map.set(index, state) }
  if (typeof tc.id === 'string' && tc.id) state.id = tc.id
  const fn = tc.function || {}
  if (typeof fn.name === 'string' && fn.name) state.name = fn.name
  if (typeof fn.arguments === 'string') state.arguments += fn.arguments
  return state
}

function finalizeToolCalls (map) {
  const out = []
  for (const index of [...map.keys()].sort((a, b) => a - b)) {
    const s = map.get(index)
    if (!s.id && !s.name) continue
    out.push({
      id: s.id || `call_${randomBytes(6).toString('hex')}`,
      type: 'function',
      function: { name: s.name, arguments: s.arguments || '{}' },
    })
  }
  return out
}

function toToolCallDelta (map, tc) {
  const index = Number.isInteger(tc.index) ? tc.index : 0
  const state = map.get(index)
  const fn = tc.function || {}
  if (!state) {
    map.set(index, { id: tc.id || '', name: fn.name || '', arguments: fn.arguments || '' })
    return {
      index,
      id: tc.id || '',
      type: 'function',
      function: { name: fn.name || '', arguments: fn.arguments || '' },
    }
  }
  if (typeof fn.arguments === 'string' && fn.arguments) {
    state.arguments += fn.arguments
    return { index, function: { arguments: fn.arguments } }
  }
  return null
}
