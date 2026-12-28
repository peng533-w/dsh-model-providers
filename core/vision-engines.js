// core/vision-engines.js — 视觉识别 3 层扩展引擎与提供商（零第三方依赖）
//
// 分层架构：
//   · 第 1 层（本机/免 Key）：Windows 系统 OCR（WinRT）、本地 Tesseract CLI 自动探测、OCR.space 免费档/Key
//   · 第 2 层（自建/通用接口）：Ollama 视觉、PaddleOCR / RapidOCR 服务、任意 OpenAI 兼容视觉端点
//   · 第 3 层（独立 API Key）：智谱 GLM-4V、硅基流动、通义 Qwen-VL、OpenRouter、Google Gemini、百度 OCR、腾讯云 OCR
//
// 安全约束：
//   · 所有自定义 URL（第 2 层）默认拒绝内网/回环/元数据地址，仅在 allowPrivateEndpoints=true 时放行；
//   · 远程图片下载始终禁用内网地址、手动校验重定向并限制 12 MB；
//   · 绝不通过 shell 拼接用户路径（execFile 参数数组 / PowerShell 环境变量传参）；
//   · 所有 API Key / Secret Key 在对外状态中一律脱敏为 hasKey 布尔标记，绝不返回明文。

import { createHash, createHmac, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { writeFile, unlink } from 'node:fs/promises'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MAX_REMOTE_IMAGE_BYTES = 12 * 1024 * 1024
const MAX_REDIRECTS = 3
const PROBE_CACHE_TTL_MS = 60_000
const BAIDU_TOKEN_TTL_MARGIN_MS = 300_000

export const VISION_ENGINE_DEFS = Object.freeze([
  // ── 第 1 层：本机 / 免 Key ──
  {
    id: 'win_ocr',
    layer: 'local-free',
    layerLabel: '第 1 层 · 本机/免 Key',
    kind: 'ocr',
    label: 'Windows 系统 OCR',
    hint: 'WinRT 离线识别，免 Key 免安装（支持中文语言包）',
    defaultModel: 'zh-Hans-CN',
    needsKey: false,
    needsUrl: false,
    needsSecret: false,
    defaultEnabled: false,
  },
  {
    id: 'tesseract',
    layer: 'local-free',
    layerLabel: '第 1 层 · 本机/免 Key',
    kind: 'ocr',
    label: 'Tesseract 本地 OCR',
    hint: '自动探测本机 tesseract 命令（chi_sim+eng）',
    defaultModel: 'chi_sim+eng',
    needsKey: false,
    needsUrl: false,
    needsSecret: false,
    defaultEnabled: false,
  },
  {
    id: 'ocr_space',
    layer: 'local-free',
    layerLabel: '第 1 层 · 本机/免 Key',
    kind: 'ocr',
    label: 'OCR.space 云端 OCR',
    hint: '留空使用免费测试档 helloworld，或填入自购 Key',
    defaultModel: 'chs',
    needsKey: false,
    optionalKey: true,
    needsUrl: false,
    needsSecret: false,
    keyPlaceholder: '可选：留空走免费测试档（限频）',
    defaultEnabled: false,
  },
  // ── 第 2 层：自建 / 通用接口 ──
  {
    id: 'ollama_vision',
    layer: 'self-hosted',
    layerLabel: '第 2 层 · 自建/通用接口',
    kind: 'vlm',
    label: 'Ollama 视觉',
    hint: '如 http://127.0.0.1:11434（需开启本机/内网开关）',
    defaultUrl: 'http://127.0.0.1:11434',
    defaultModel: 'qwen2.5vl:7b',
    needsKey: false,
    needsUrl: true,
    needsModel: true,
    needsSecret: false,
    defaultEnabled: false,
  },
  {
    id: 'paddle_ocr',
    layer: 'self-hosted',
    layerLabel: '第 2 层 · 自建/通用接口',
    kind: 'ocr',
    label: 'PaddleOCR / RapidOCR',
    hint: '自建 HTTP OCR 接口（兼容 images/image_base64 JSON）',
    defaultUrl: '',
    defaultModel: '',
    needsKey: false,
    optionalKey: true,
    needsUrl: true,
    needsSecret: false,
    urlPlaceholder: 'http://127.0.0.1:8868/predict/ocr_system',
    keyPlaceholder: '可选：Bearer Token',
    defaultEnabled: false,
  },
  {
    id: 'custom_openai_vision',
    layer: 'self-hosted',
    layerLabel: '第 2 层 · 自建/通用接口',
    kind: 'vlm',
    label: '自定义 OpenAI 兼容视觉',
    hint: '任意兼容 /v1/chat/completions 的视觉端点',
    defaultUrl: '',
    defaultModel: '',
    needsKey: false,
    optionalKey: true,
    needsUrl: true,
    needsModel: true,
    needsSecret: false,
    urlPlaceholder: 'https://your-host/v1',
    modelPlaceholder: '如 qwen2.5-vl-7b-instruct',
    keyPlaceholder: '可选：API Key',
    defaultEnabled: false,
  },
  // ── 第 3 层：独立 API Key 视觉 / OCR 提供商 ──
  {
    id: 'zhipu_vlm',
    layer: 'api-key',
    layerLabel: '第 3 层 · 独立 API Key 提供商',
    kind: 'vlm',
    label: '智谱 GLM-4V',
    hint: '自动复用已有「智谱 GLM」API Key，国内直连',
    defaultModel: 'glm-4v-flash',
    needsKey: true,
    needsUrl: false,
    needsModel: true,
    needsSecret: false,
    reuseSecrets: ['zhipu'],
    endpoint: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    defaultEnabled: false,
  },
  {
    id: 'siliconflow_vlm',
    layer: 'api-key',
    layerLabel: '第 3 层 · 独立 API Key 提供商',
    kind: 'vlm',
    label: '硅基流动 SiliconFlow',
    hint: '自动复用硅基流动 Key，支持 Qwen2.5-VL',
    defaultModel: 'Qwen/Qwen2.5-VL-7B-Instruct',
    needsKey: true,
    needsUrl: false,
    needsModel: true,
    needsSecret: false,
    reuseSecrets: ['siliconflow'],
    endpoint: 'https://api.siliconflow.cn/v1/chat/completions',
    defaultEnabled: false,
  },
  {
    id: 'dashscope_vlm',
    layer: 'api-key',
    layerLabel: '第 3 层 · 独立 API Key 提供商',
    kind: 'vlm',
    label: '通义千问 Qwen-VL',
    hint: '自动复用阿里云百炼 / DashScope Key',
    defaultModel: 'qwen-vl-max',
    needsKey: true,
    needsUrl: false,
    needsModel: true,
    needsSecret: false,
    reuseSecrets: ['dashscope', 'aliyun'],
    endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    defaultEnabled: false,
  },
  {
    id: 'openrouter_vlm',
    layer: 'api-key',
    layerLabel: '第 3 层 · 独立 API Key 提供商',
    kind: 'vlm',
    label: 'OpenRouter 视觉',
    hint: '支持 :free 免费视觉模型',
    defaultModel: 'qwen/qwen2.5-vl-72b-instruct:free',
    needsKey: true,
    needsUrl: false,
    needsModel: true,
    needsSecret: false,
    reuseSecrets: ['openrouter'],
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    defaultEnabled: false,
  },
  {
    id: 'gemini_vlm',
    layer: 'api-key',
    layerLabel: '第 3 层 · 独立 API Key 提供商',
    kind: 'vlm',
    label: 'Google Gemini 视觉',
    hint: '使用 x-goog-api-key 请求头，不进 URL',
    defaultModel: 'gemini-2.5-flash',
    needsKey: true,
    needsUrl: false,
    needsModel: true,
    needsSecret: false,
    reuseSecrets: ['gemini', 'google'],
    defaultEnabled: false,
  },
  {
    id: 'baidu_ocr',
    layer: 'api-key',
    layerLabel: '第 3 层 · 独立 API Key 提供商',
    kind: 'ocr',
    label: '百度智能云 OCR',
    hint: '填写 API Key 与 Secret Key（细读自动切高精度版）',
    defaultModel: '',
    needsKey: true,
    needsUrl: false,
    needsSecret: true,
    keyPlaceholder: 'API Key（或直接填 access_token）',
    secretPlaceholder: 'Secret Key',
    defaultEnabled: false,
  },
  {
    id: 'tencent_ocr',
    layer: 'api-key',
    layerLabel: '第 3 层 · 独立 API Key 提供商',
    kind: 'ocr',
    label: '腾讯云 OCR',
    hint: '填写 SecretId 与 SecretKey（TC3-HMAC-SHA256 签名）',
    defaultModel: 'ap-guangzhou',
    needsKey: true,
    needsUrl: false,
    needsSecret: true,
    keyPlaceholder: 'SecretId',
    secretPlaceholder: 'SecretKey',
    modelPlaceholder: '地域（默认 ap-guangzhou）',
    defaultEnabled: false,
  },
])

export const VISION_ENGINE_MAP = Object.freeze(Object.fromEntries(VISION_ENGINE_DEFS.map((d) => [d.id, d])))
export const DEFAULT_VISION_ENGINE_ORDER = Object.freeze(VISION_ENGINE_DEFS.map((d) => d.id))
export const VALID_VISION_ROUTING_MODES = new Set(['gateway-first', 'engines-first', 'engines-only'])

/* ───────── SSRF 防护与 IP 判定 ───────── */

function isPrivateIPv4 (ip) {
  const parts = String(ip).split('.').map((n) => Number(n))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a >= 224) return true
  return false
}

function isPrivateIPv6 (ip) {
  const s = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!s) return true
  if (s === '::' || s === '::1') return true
  const v4m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s)
  if (v4m) return isPrivateIPv4(v4m[1])
  const v4h = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(s)
  if (v4h) {
    const hi = parseInt(v4h[1], 16)
    const lo = parseInt(v4h[2], 16)
    return isPrivateIPv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`)
  }
  if (s.startsWith('fc') || s.startsWith('fd')) return true
  if (/^fe[89ab]/i.test(s)) return true
  if (s.startsWith('ff')) return true
  return false
}

function isPrivateIp (ip) {
  const fam = isIP(String(ip || '').replace(/^\[|\]$/g, ''))
  if (fam === 4) return isPrivateIPv4(ip)
  if (fam === 6) return isPrivateIPv6(ip)
  return false
}

export async function guardOutboundVisionUrl (rawUrl, { allowPrivate = false } = {}) {
  let u
  try {
    u = new URL(String(rawUrl || '').trim())
  } catch {
    throw new Error('无效的 URL')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`不允许的协议：${u.protocol}`)
  }
  if (u.username || u.password) {
    throw new Error('URL 不允许包含明文凭据')
  }
  if (allowPrivate) return u.toString()
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('已阻止访问本机/内网地址（如需使用自建服务请打开对应内网开关）')
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error('已阻止访问内网/回环/元数据 IP')
    return u.toString()
  }
  let records = []
  try {
    records = await dnsLookup(host, { all: true, verbatim: true })
  } catch {
    return u.toString()
  }
  for (const rec of records) {
    if (rec?.address && isPrivateIp(rec.address)) {
      throw new Error(`域名 ${host} 解析到受限内网 IP，已阻止访问`)
    }
  }
  return u.toString()
}

/* ───────── 配置标准化与 Key 复用 ───────── */

export function normalizeVisionEngineOrder (rawOrder) {
  const out = []
  const seen = new Set()
  for (const id of Array.isArray(rawOrder) ? rawOrder : []) {
    const s = String(id || '').trim()
    if (VISION_ENGINE_MAP[s] && !seen.has(s)) { seen.add(s); out.push(s) }
  }
  for (const id of DEFAULT_VISION_ENGINE_ORDER) {
    if (!seen.has(id)) out.push(id)
  }
  return out
}

export function normalizeVisionEnabledEngines (rawEnabled) {
  if (!Array.isArray(rawEnabled)) return []
  const seen = new Set()
  const out = []
  for (const id of rawEnabled) {
    const s = String(id || '').trim()
    if (VISION_ENGINE_MAP[s] && !seen.has(s)) { seen.add(s); out.push(s) }
  }
  return out
}

export function normalizeVisionEngineSettings (raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const def of VISION_ENGINE_DEFS) {
    const item = src[def.id] && typeof src[def.id] === 'object' ? src[def.id] : {}
    const entry = {}
    const apiKey = String(item.apiKey || '').trim().slice(0, 512)
    const secretKey = String(item.secretKey || '').trim().slice(0, 512)
    const url = String(item.url || '').trim().slice(0, 512)
    const model = String(item.model || '').trim().slice(0, 180)
    if (apiKey) entry.apiKey = apiKey
    if (secretKey) entry.secretKey = secretKey
    if (url) entry.url = url
    if (model) entry.model = model
    if (Object.keys(entry).length) out[def.id] = entry
  }
  return out
}

export function mergeVisionEngineSettings (prevSettings, patchSettings) {
  const prev = normalizeVisionEngineSettings(prevSettings)
  if (!patchSettings || typeof patchSettings !== 'object' || Array.isArray(patchSettings)) return prev
  const next = {}
  for (const def of VISION_ENGINE_DEFS) {
    const p0 = prev[def.id] || {}
    const patch = patchSettings[def.id]
    if (!patch || typeof patch !== 'object') {
      if (Object.keys(p0).length) next[def.id] = { ...p0 }
      continue
    }
    const merged = { ...p0 }
    if (patch.clearKey === true) delete merged.apiKey
    else if (typeof patch.apiKey === 'string') {
      const k = patch.apiKey.trim().slice(0, 512)
      if (k && !k.includes('••••')) merged.apiKey = k
    }
    if (patch.clearSecret === true) delete merged.secretKey
    else if (typeof patch.secretKey === 'string') {
      const s = patch.secretKey.trim().slice(0, 512)
      if (s && !s.includes('••••')) merged.secretKey = s
    }
    if (typeof patch.url === 'string') {
      const u = patch.url.trim().slice(0, 512)
      if (u) merged.url = u
      else delete merged.url
    }
    if (typeof patch.model === 'string') {
      const m = patch.model.trim().slice(0, 180)
      if (m) merged.model = m
      else delete merged.model
    }
    if (Object.keys(merged).length) next[def.id] = merged
  }
  return next
}

function readReusedSecret (readSecrets, def) {
  if (!def?.reuseSecrets?.length || typeof readSecrets !== 'function') return { key: '', from: '' }
  try {
    const sec = readSecrets()
    const akMap = sec?.apikeys && typeof sec.apikeys === 'object' ? sec.apikeys : {}
    for (const sid of def.reuseSecrets) {
      const key = String(akMap?.[sid]?.key || '').trim()
      if (key) return { key, from: sid }
    }
  } catch { /* ignore */ }
  return { key: '', from: '' }
}

function resolveEngineCreds (def, settings, readSecrets) {
  const s = settings?.[def.id] || {}
  const ownKey = String(s.apiKey || '').trim()
  const reused = !ownKey ? readReusedSecret(readSecrets, def) : { key: '', from: '' }
  const apiKey = ownKey || reused.key
  const secretKey = String(s.secretKey || '').trim()
  const url = String(s.url || def.defaultUrl || '').trim()
  const model = String(s.model || def.defaultModel || '').trim()
  return { apiKey, secretKey, url, model, reusedFrom: reused.from, hasOwnKey: Boolean(ownKey) }
}

/* ───────── 图片 data URL / 远程 URL 解析 ───────── */

const EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
}

function parseDataUrl (dataUrl) {
  const m = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]+)$/i.exec(String(dataUrl || '').trim())
  if (!m) return null
  const mime = (m[1] || 'image/png').toLowerCase()
  const base64 = m[2].replace(/\s+/g, '')
  return { mime, base64, buffer: Buffer.from(base64, 'base64'), dataUrl: `data:${mime};base64,${base64}` }
}

async function resolveImageData (imageUrl, { fetchImpl = globalThis.fetch, signal } = {}) {
  const raw = String(imageUrl || '').trim()
  if (!raw) throw new Error('缺少图片数据')
  if (raw.startsWith('data:')) {
    const parsed = parseDataUrl(raw)
    if (!parsed) throw new Error('不支持的图片 data URL 格式')
    if (parsed.buffer.length > MAX_REMOTE_IMAGE_BYTES) throw new Error('图片体积超过 12MB 上限')
    return parsed
  }
  if (!/^https?:\/\//i.test(raw)) throw new Error('不支持的图片地址格式')
  let cur = raw
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await guardOutboundVisionUrl(cur, { allowPrivate: false })
    const resp = await fetchImpl(cur, { method: 'GET', redirect: 'manual', signal })
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers?.get?.('location') || ''
      try { await resp.body?.cancel?.() } catch { /* ignore */ }
      if (!loc || hop === MAX_REDIRECTS) throw new Error('图片下载重定向异常或过多')
      cur = new URL(loc, cur).toString()
      continue
    }
    if (!resp.ok) throw new Error(`下载图片失败（HTTP ${resp.status}）`)
    const mime = String(resp.headers?.get?.('content-type') || 'image/png').split(';')[0].trim().toLowerCase()
    if (!mime.startsWith('image/')) throw new Error(`远程地址不是图片类型：${mime}`)
    const chunks = []
    let total = 0
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > MAX_REMOTE_IMAGE_BYTES) {
            try { await reader.cancel() } catch { /* ignore */ }
            throw new Error('远程图片超过 12MB 上限')
          }
          chunks.push(Buffer.from(value))
        }
      } finally {
        try { reader.releaseLock() } catch { /* ignore */ }
      }
    } else {
      const buf = Buffer.from(await resp.arrayBuffer())
      if (buf.length > MAX_REMOTE_IMAGE_BYTES) throw new Error('远程图片超过 12MB 上限')
      chunks.push(buf)
    }
    const buffer = Buffer.concat(chunks)
    const base64 = buffer.toString('base64')
    return { mime, base64, buffer, dataUrl: `data:${mime};base64,${base64}` }
  }
  throw new Error('图片下载失败')
}

async function withTempImageFile (img, fn) {
  const ext = EXT_BY_MIME[img.mime] || '.png'
  const file = join(tmpdir(), `dmp-ocr-${Date.now()}-${randomBytes(6).toString('hex')}${ext}`)
  await writeFile(file, img.buffer)
  try {
    return await fn(file)
  } finally {
    try { await unlink(file) } catch { /* ignore */ }
  }
}

/* ───────── 响应文本提取 ───────── */

function extractChatText (json) {
  const msg = json?.choices?.[0]?.message
  if (!msg) return ''
  if (typeof msg.content === 'string') return msg.content.trim()
  if (Array.isArray(msg.content)) {
    return msg.content.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('').trim()
  }
  return ''
}

function extractPaddleText (json) {
  if (!json) return ''
  if (typeof json === 'string') return json.trim()
  const lines = []
  const pushItem = (it) => {
    if (!it) return
    if (typeof it === 'string') { if (it.trim()) lines.push(it.trim()); return }
    if (typeof it.text === 'string' && it.text.trim()) { lines.push(it.text.trim()); return }
    if (typeof it.words === 'string' && it.words.trim()) { lines.push(it.words.trim()); return }
    if (Array.isArray(it)) {
      // PaddleOCR [[box, [text, score]], ...] 或 [box, text, score]
      if (it.length >= 2 && Array.isArray(it[1]) && typeof it[1][0] === 'string') {
        if (it[1][0].trim()) lines.push(it[1][0].trim())
      } else if (typeof it[1] === 'string' && it[1].trim()) {
        lines.push(it[1].trim())
      } else {
        for (const sub of it) pushItem(sub)
      }
    }
  }
  if (Array.isArray(json.results)) pushItem(json.results)
  else if (Array.isArray(json.data)) pushItem(json.data)
  else if (Array.isArray(json.res)) pushItem(json.res)
  else if (Array.isArray(json.texts)) pushItem(json.texts)
  else if (Array.isArray(json)) pushItem(json)
  else if (typeof json.text === 'string') lines.push(json.text.trim())
  return lines.filter(Boolean).join('\n').trim()
}

function makeTimeoutController (timeoutMs, parentSignal) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('vision_engine_timeout')), Math.max(2000, timeoutMs || 30000))
  const onAbort = () => ctrl.abort(parentSignal?.reason)
  if (parentSignal) {
    if (parentSignal.aborted) { clearTimeout(timer); ctrl.abort(parentSignal.reason) }
    else parentSignal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onAbort)
    },
  }
}

function buildTc3Headers ({ secretId, secretKey, region, action, payloadStr, timestamp }) {
  const service = 'ocr'
  const host = 'ocr.tencentcloudapi.com'
  const version = '2018-11-19'
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
  const contentType = 'application/json; charset=utf-8'
  const hashedPayload = createHash('sha256').update(payloadStr, 'utf8').digest('hex')
  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\n`
  const signedHeaders = 'content-type;host'
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, hashedPayload].join('\n')
  const credentialScope = `${date}/${service}/tc3_request`
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestamp),
    credentialScope,
    createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n')
  const hmac = (key, data) => createHmac('sha256', key).update(data, 'utf8').digest()
  const kDate = hmac('TC3' + secretKey, date)
  const kService = hmac(kDate, service)
  const kSigning = hmac(kService, 'tc3_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')
  return {
    'Content-Type': contentType,
    Host: host,
    'X-TC-Action': action,
    'X-TC-Version': version,
    'X-TC-Timestamp': String(timestamp),
    'X-TC-Region': region || 'ap-guangzhou',
    Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}

const WIN_OCR_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
function AwaitOp($op, $type) {
  $m = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*' } | Select-Object -First 1
  $task = $m.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait()
  return $task.Result
}
$filePath = $env:DMP_OCR_FILE
$wantLang = $env:DMP_OCR_LANG
$file = AwaitOp ([Windows.Storage.StorageFile]::GetFileFromPathAsync($filePath)) ([Windows.Storage.StorageFile])
$stream = AwaitOp ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
try {
  $decoder = AwaitOp ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = AwaitOp ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $engine = $null
  if ($wantLang) {
    $lang = [Windows.Globalization.Language]::new($wantLang)
    if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($lang)) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang) }
  }
  if (-not $engine) {
    $avail = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
    $zh = $avail | Where-Object { $_.LanguageTag -like 'zh*' } | Select-Object -First 1
    if ($zh) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($zh) }
  }
  if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if (-not $engine) { throw 'No Windows OCR language pack installed' }
  $result = AwaitOp ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  Write-Output $result.Text
} finally {
  if ($stream) { $stream.Dispose() }
}
`.trim()

function execFileAsync (bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '')
        err.stdout = String(stdout || '')
        reject(err)
        return
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

/* ───────── 工厂：分层识图引擎调度器 ───────── */

export function createVisionEngines ({ readSecrets = null, fetchImpl = globalThis.fetch, execFileImpl = execFileAsync } = {}) {
  const probeCache = { ts: 0, tesseract: null, winOcr: null }
  const baiduTokenCache = new Map() // hash -> { token, expiresAt }

  async function probeTesseract (force = false) {
    if (!force && probeCache.tesseract !== null && (Date.now() - probeCache.ts) < PROBE_CACHE_TTL_MS) {
      return probeCache.tesseract
    }
    try {
      await execFileImpl('tesseract', ['--version'], { timeout: 4000 })
      probeCache.tesseract = true
    } catch {
      probeCache.tesseract = false
    }
    probeCache.ts = Date.now()
    return probeCache.tesseract
  }

  function isWinOcrSupportedPlatform () {
    return process.platform === 'win32'
  }

  function isEngineReady (id, config) {
    const def = VISION_ENGINE_MAP[id]
    if (!def) return { ready: false, reason: '未知引擎', reusedFrom: '', hasOwnKey: false, hasSecret: false }
    const creds = resolveEngineCreds(def, config?.engineSettings, readSecrets)
    if (id === 'win_ocr') {
      return { ready: isWinOcrSupportedPlatform(), reason: isWinOcrSupportedPlatform() ? '' : '仅支持 Windows', reusedFrom: '', hasOwnKey: false, hasSecret: false }
    }
    if (id === 'tesseract') {
      const ok = probeCache.tesseract !== false
      return { ready: ok, reason: probeCache.tesseract === false ? '未检测到本机 tesseract' : '', reusedFrom: '', hasOwnKey: false, hasSecret: false }
    }
    if (id === 'ocr_space') {
      return { ready: true, reason: '', reusedFrom: '', hasOwnKey: creds.hasOwnKey, hasSecret: false }
    }
    if (def.needsUrl && !creds.url) {
      return { ready: false, reason: '请填写服务地址', reusedFrom: creds.reusedFrom, hasOwnKey: creds.hasOwnKey, hasSecret: Boolean(creds.secretKey) }
    }
    if (def.needsModel && !creds.model) {
      return { ready: false, reason: '请填写模型名', reusedFrom: creds.reusedFrom, hasOwnKey: creds.hasOwnKey, hasSecret: Boolean(creds.secretKey) }
    }
    if (def.needsKey && !creds.apiKey) {
      return { ready: false, reason: '请填写 API Key', reusedFrom: '', hasOwnKey: false, hasSecret: Boolean(creds.secretKey) }
    }
    if (id === 'baidu_ocr') {
      // 允许只填 access_token（无 secretKey）或填 apiKey + secretKey
      const ok = Boolean(creds.apiKey)
      return { ready: ok, reason: ok ? '' : '请填写 API Key', reusedFrom: '', hasOwnKey: creds.hasOwnKey, hasSecret: Boolean(creds.secretKey) }
    }
    if (def.needsSecret && !creds.secretKey) {
      return { ready: false, reason: '请填写 Secret Key', reusedFrom: creds.reusedFrom, hasOwnKey: creds.hasOwnKey, hasSecret: false }
    }
    return { ready: true, reason: '', reusedFrom: creds.reusedFrom, hasOwnKey: creds.hasOwnKey, hasSecret: Boolean(creds.secretKey) }
  }

  function listConfiguredEnabled (config) {
    const enabledSet = new Set(normalizeVisionEnabledEngines(config?.enabledEngines))
    const order = normalizeVisionEngineOrder(config?.engineOrder)
    return order.filter((id) => enabledSet.has(id) && isEngineReady(id, config).ready)
  }

  function getEnginesStatus (config, cooldownMap = null) {
    const enabledSet = new Set(normalizeVisionEnabledEngines(config?.enabledEngines))
    const order = normalizeVisionEngineOrder(config?.engineOrder)
    const now = Date.now()
    return order.map((id) => {
      const def = VISION_ENGINE_MAP[id]
      const st = isEngineReady(id, config)
      const s = config?.engineSettings?.[id] || {}
      const cd = cooldownMap?.get?.(`engine:${id}`)
      const cdSec = cd && cd.until > now ? Math.max(1, Math.ceil((cd.until - now) / 1000)) : 0
      return {
        id: def.id,
        layer: def.layer,
        layerLabel: def.layerLabel,
        kind: def.kind,
        label: def.label,
        hint: def.hint,
        enabled: enabledSet.has(id),
        ready: st.ready,
        reason: st.reason,
        hasKey: Boolean(st.hasOwnKey || st.reusedFrom),
        hasOwnKey: st.hasOwnKey,
        hasSecret: st.hasSecret,
        reusedFrom: st.reusedFrom,
        url: String(s.url || ''),
        defaultUrl: def.defaultUrl || '',
        model: String(s.model || ''),
        defaultModel: def.defaultModel || '',
        needsKey: Boolean(def.needsKey),
        optionalKey: Boolean(def.optionalKey),
        needsUrl: Boolean(def.needsUrl),
        needsModel: Boolean(def.needsModel),
        needsSecret: Boolean(def.needsSecret),
        urlPlaceholder: def.urlPlaceholder || '',
        modelPlaceholder: def.modelPlaceholder || '',
        keyPlaceholder: def.keyPlaceholder || '',
        secretPlaceholder: def.secretPlaceholder || '',
        cooldownRemainingSec: cdSec,
      }
    })
  }

  async function callOpenAiCompatible ({ endpoint, apiKey, model, img, prompt, sysPrompt, maxTokens, timeoutMs, signal, allowPrivate = false, extraHeaders = {} }) {
    const safeUrl = await guardOutboundVisionUrl(endpoint, { allowPrivate })
    const t = makeTimeoutController(timeoutMs, signal)
    try {
      const resp = await fetchImpl(safeUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          ...extraHeaders,
        },
        body: JSON.stringify({
          model,
          stream: false,
          max_tokens: maxTokens,
          temperature: 0.1,
          messages: [
            ...(sysPrompt ? [{ role: 'system', content: sysPrompt }] : []),
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: img.dataUrl } },
              ],
            },
          ],
        }),
        signal: t.signal,
      })
      const raw = await resp.text().catch(() => '')
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${raw.slice(0, 180)}`)
      let json = null
      try { json = JSON.parse(raw) } catch { throw new Error('返回非 JSON 响应') }
      const text = extractChatText(json)
      if (!text) throw new Error('模型未返回有效文本')
      return text
    } finally {
      t.cleanup()
    }
  }

  async function fetchBaiduToken (apiKey, secretKey, timeoutMs, signal) {
    const cacheKey = createHash('sha256').update(`${apiKey}\0${secretKey}`).digest('hex')
    const hit = baiduTokenCache.get(cacheKey)
    if (hit && hit.expiresAt > Date.now()) return hit.token
    const t = makeTimeoutController(timeoutMs, signal)
    try {
      const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: apiKey, client_secret: secretKey })
      const resp = await fetchImpl('https://aip.baidubce.com/oauth/2.0/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: t.signal,
      })
      const json = await resp.json().catch(() => ({}))
      if (!resp.ok || !json?.access_token) {
        throw new Error(`百度 OAuth 失败：${json?.error_description || json?.error || 'HTTP ' + resp.status}`)
      }
      const ttlMs = Math.max(60_000, (Number(json.expires_in) || 2592000) * 1000 - BAIDU_TOKEN_TTL_MARGIN_MS)
      baiduTokenCache.set(cacheKey, { token: json.access_token, expiresAt: Date.now() + ttlMs })
      return json.access_token
    } finally {
      t.cleanup()
    }
  }

  async function runEngine (id, { imageUrl, prompt, sysPrompt, detail = 'fast', maxTokens = 1024, timeoutMs = 30000, config, signal } = {}) {
    const def = VISION_ENGINE_MAP[id]
    if (!def) throw new Error(`未知识图引擎：${id}`)
    const creds = resolveEngineCreds(def, config?.engineSettings, readSecrets)
    const allowPrivate = config?.allowPrivateEndpoints === true
    const img = await resolveImageData(imageUrl, { fetchImpl, signal })

    if (id === 'win_ocr') {
      if (!isWinOcrSupportedPlatform()) throw new Error('Windows 系统 OCR 仅支持 Windows 平台')
      return withTempImageFile(img, async (file) => {
        const { stdout } = await execFileImpl('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          WIN_OCR_SCRIPT,
        ], {
          timeout: Math.max(5000, Math.min(timeoutMs, 30000)),
          env: { ...process.env, DMP_OCR_FILE: file, DMP_OCR_LANG: creds.model || 'zh-Hans-CN' },
        })
        return { text: String(stdout || '').trim(), kind: 'ocr', emptyText: !String(stdout || '').trim() }
      })
    }

    if (id === 'tesseract') {
      const ok = await probeTesseract(false)
      if (!ok) throw new Error('未检测到本机 tesseract 命令')
      return withTempImageFile(img, async (file) => {
        const lang = creds.model || 'chi_sim+eng'
        try {
          const { stdout } = await execFileImpl('tesseract', [file, 'stdout', '-l', lang], {
            timeout: Math.max(5000, Math.min(timeoutMs, 30000)),
          })
          const text = String(stdout || '').trim()
          return { text, kind: 'ocr', emptyText: !text }
        } catch (err) {
          if (lang !== 'eng' && /failed loading language|error opening data/i.test(String(err?.stderr || err?.message || ''))) {
            const { stdout } = await execFileImpl('tesseract', [file, 'stdout', '-l', 'eng'], {
              timeout: Math.max(5000, Math.min(timeoutMs, 30000)),
            })
            const text = String(stdout || '').trim()
            return { text, kind: 'ocr', emptyText: !text }
          }
          throw new Error(`Tesseract OCR 失败：${String(err?.stderr || err?.message || err).slice(0, 180)}`)
        }
      })
    }

    if (id === 'ocr_space') {
      const t = makeTimeoutController(timeoutMs, signal)
      try {
        const form = new URLSearchParams({
          base64Image: img.dataUrl,
          language: creds.model || 'chs',
          OCREngine: detail === 'deep' ? '2' : '1',
          scale: 'true',
          isOverlayRequired: 'false',
        })
        const resp = await fetchImpl('https://api.ocr.space/parse/image', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            apikey: creds.apiKey || 'helloworld',
          },
          body: form.toString(),
          signal: t.signal,
        })
        const json = await resp.json().catch(() => ({}))
        if (!resp.ok || json?.IsErroredOnProcessing) {
          const msg = Array.isArray(json?.ErrorMessage) ? json.ErrorMessage.join('; ') : (json?.ErrorMessage || `HTTP ${resp.status}`)
          throw new Error(`OCR.space 失败：${String(msg).slice(0, 180)}`)
        }
        const text = (Array.isArray(json?.ParsedResults) ? json.ParsedResults : [])
          .map((r) => String(r?.ParsedText || '').trim())
          .filter(Boolean)
          .join('\n')
          .trim()
        return { text, kind: 'ocr', emptyText: !text }
      } finally {
        t.cleanup()
      }
    }

    if (id === 'ollama_vision') {
      if (!creds.url) throw new Error('请填写 Ollama 服务地址')
      if (!creds.model) throw new Error('请填写 Ollama 视觉模型名')
      const base = creds.url.replace(/\/+$/, '')
      const endpoint = base.endsWith('/api/chat') ? base : `${base}/api/chat`
      const safeUrl = await guardOutboundVisionUrl(endpoint, { allowPrivate })
      const t = makeTimeoutController(timeoutMs, signal)
      try {
        const resp = await fetchImpl(safeUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: creds.model,
            stream: false,
            options: { num_predict: maxTokens, temperature: 0.1 },
            messages: [
              ...(sysPrompt ? [{ role: 'system', content: sysPrompt }] : []),
              { role: 'user', content: prompt, images: [img.base64] },
            ],
          }),
          signal: t.signal,
        })
        const raw = await resp.text().catch(() => '')
        if (!resp.ok) throw new Error(`Ollama HTTP ${resp.status}: ${raw.slice(0, 180)}`)
        const json = JSON.parse(raw)
        const text = String(json?.message?.content || json?.response || '').trim()
        if (!text) throw new Error('Ollama 未返回有效文本')
        return { text, kind: 'vlm', emptyText: false }
      } finally {
        t.cleanup()
      }
    }

    if (id === 'paddle_ocr') {
      if (!creds.url) throw new Error('请填写 PaddleOCR / RapidOCR 服务地址')
      const safeUrl = await guardOutboundVisionUrl(creds.url, { allowPrivate })
      const t = makeTimeoutController(timeoutMs, signal)
      try {
        const resp = await fetchImpl(safeUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(creds.apiKey ? { Authorization: `Bearer ${creds.apiKey}` } : {}),
          },
          body: JSON.stringify({
            images: [img.base64],
            image: img.base64,
            image_base64: img.base64,
          }),
          signal: t.signal,
        })
        const raw = await resp.text().catch(() => '')
        if (!resp.ok) throw new Error(`PaddleOCR HTTP ${resp.status}: ${raw.slice(0, 180)}`)
        let json = null
        try { json = JSON.parse(raw) } catch { return { text: raw.trim(), kind: 'ocr', emptyText: !raw.trim() } }
        const text = extractPaddleText(json)
        return { text, kind: 'ocr', emptyText: !text }
      } finally {
        t.cleanup()
      }
    }

    if (id === 'custom_openai_vision') {
      if (!creds.url) throw new Error('请填写自定义视觉端点地址')
      if (!creds.model) throw new Error('请填写自定义视觉模型名')
      const base = creds.url.replace(/\/+$/, '')
      const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`
      const text = await callOpenAiCompatible({
        endpoint,
        apiKey: creds.apiKey,
        model: creds.model,
        img,
        prompt,
        sysPrompt,
        maxTokens,
        timeoutMs,
        signal,
        allowPrivate,
      })
      return { text, kind: 'vlm', emptyText: false }
    }

    if (id === 'zhipu_vlm' || id === 'siliconflow_vlm' || id === 'dashscope_vlm' || id === 'openrouter_vlm') {
      if (!creds.apiKey) throw new Error(`请填写 ${def.label} API Key`)
      const text = await callOpenAiCompatible({
        endpoint: def.endpoint,
        apiKey: creds.apiKey,
        model: creds.model || def.defaultModel,
        img,
        prompt,
        sysPrompt,
        maxTokens,
        timeoutMs,
        signal,
        allowPrivate: false,
      })
      return { text, kind: 'vlm', emptyText: false }
    }

    if (id === 'gemini_vlm') {
      if (!creds.apiKey) throw new Error('请填写 Google Gemini API Key')
      const modelName = encodeURIComponent(creds.model || def.defaultModel)
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`
      const t = makeTimeoutController(timeoutMs, signal)
      try {
        const resp = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': creds.apiKey,
          },
          body: JSON.stringify({
            ...(sysPrompt ? { systemInstruction: { parts: [{ text: sysPrompt }] } } : {}),
            contents: [{
              role: 'user',
              parts: [
                { text: prompt },
                { inlineData: { mimeType: img.mime, data: img.base64 } },
              ],
            }],
            generationConfig: { maxOutputTokens: maxTokens, temperature: 0.1 },
          }),
          signal: t.signal,
        })
        const raw = await resp.text().catch(() => '')
        if (!resp.ok) throw new Error(`Gemini HTTP ${resp.status}: ${raw.slice(0, 180)}`)
        const json = JSON.parse(raw)
        const parts = json?.candidates?.[0]?.content?.parts || []
        const text = parts.map((p) => String(p?.text || '')).join('').trim()
        if (!text) throw new Error('Gemini 未返回有效文本')
        return { text, kind: 'vlm', emptyText: false }
      } finally {
        t.cleanup()
      }
    }

    if (id === 'baidu_ocr') {
      if (!creds.apiKey) throw new Error('请填写百度 OCR API Key')
      const accessToken = creds.secretKey
        ? await fetchBaiduToken(creds.apiKey, creds.secretKey, timeoutMs, signal)
        : creds.apiKey
      const apiPath = detail === 'deep' ? 'accurate_basic' : 'general_basic'
      const endpoint = `https://aip.baidubce.com/rest/2.0/ocr/v1/${apiPath}`
      const t = makeTimeoutController(timeoutMs, signal)
      try {
        const resp = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Bearer ${accessToken}`,
          },
          body: new URLSearchParams({ image: img.base64 }).toString(),
          signal: t.signal,
        })
        const json = await resp.json().catch(() => ({}))
        if (!resp.ok || json?.error_code) {
          throw new Error(`百度 OCR 失败：${json?.error_msg || json?.error_code || 'HTTP ' + resp.status}`)
        }
        const text = (Array.isArray(json?.words_result) ? json.words_result : [])
          .map((w) => String(w?.words || '').trim())
          .filter(Boolean)
          .join('\n')
          .trim()
        return { text, kind: 'ocr', emptyText: !text }
      } finally {
        t.cleanup()
      }
    }

    if (id === 'tencent_ocr') {
      if (!creds.apiKey || !creds.secretKey) throw new Error('请填写腾讯云 SecretId 与 SecretKey')
      const action = detail === 'deep' ? 'GeneralAccurateOCR' : 'GeneralBasicOCR'
      const payloadStr = JSON.stringify({ ImageBase64: img.base64 })
      const timestamp = Math.floor(Date.now() / 1000)
      const headers = buildTc3Headers({
        secretId: creds.apiKey,
        secretKey: creds.secretKey,
        region: creds.model || 'ap-guangzhou',
        action,
        payloadStr,
        timestamp,
      })
      const t = makeTimeoutController(timeoutMs, signal)
      try {
        const resp = await fetchImpl('https://ocr.tencentcloudapi.com/', {
          method: 'POST',
          headers,
          body: payloadStr,
          signal: t.signal,
        })
        const json = await resp.json().catch(() => ({}))
        const errObj = json?.Response?.Error
        if (!resp.ok || errObj) {
          throw new Error(`腾讯云 OCR 失败：${errObj?.Message || errObj?.Code || 'HTTP ' + resp.status}`)
        }
        const text = (Array.isArray(json?.Response?.TextDetections) ? json.Response.TextDetections : [])
          .map((d) => String(d?.DetectedText || '').trim())
          .filter(Boolean)
          .join('\n')
          .trim()
        return { text, kind: 'ocr', emptyText: !text }
      } finally {
        t.cleanup()
      }
    }

    throw new Error(`未实现的识图引擎：${id}`)
  }

  return {
    defs: VISION_ENGINE_DEFS,
    probeTesseract,
    isEngineReady,
    listConfiguredEnabled,
    getEnginesStatus,
    runEngine,
  }
}
