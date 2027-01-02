// core/vision-bridge.js — 可选双层视觉桥接（Vision Bridge）
//
// 让不支持识图的纯文本模型也能理解图片（DSH 与 Codex 通用）：
//   · 第一层（网关透明桥接）：拦截 /v1/chat/completions 与 /v1/responses 中的图片块，
//     交由用户配置的主/备多模态视觉模型转写为结构化文本与精确 OCR，并按 SHA-256 做确定性缓存
//     （保护多轮对话 KV Cache 命中率）；原生多模态模型在 auto 模式下直接透传，零额外消耗；
//   · 第二层（DSH 宿主按需追问工具）：可选注册 dmp_inspect_image 只读工具，
//     主模型可对已缓存图片或本机图片文件带着具体问题再次追问视觉模型。
//
// 100% 自研实现，零第三方依赖；仅依赖 Node 内置模块与 ./store.js。

import { createHash, randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { inflateSync } from 'node:zlib'
import { readFile, stat, writeFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, resolve, join } from 'node:path'
import { withFileLock, readJsonSafe, writeBatchAtomic, writeJsonAtomic } from './store.js'
import {
  createVisionEngines,
  VISION_ENGINE_MAP,
  VALID_VISION_ROUTING_MODES,
  normalizeVisionEngineOrder,
  normalizeVisionEnabledEngines,
  normalizeVisionEngineSettings,
  mergeVisionEngineSettings,
} from './vision-engines.js'

export const INSPECT_IMAGE_TOOL = 'dmp_inspect_image'
export const VISION_INTERNAL_HEADER = 'x-dmp-vision-internal'
// 32x32 纯蓝色 PNG data URL，兼容要求最小尺寸（如 28x28）的多模态视觉编码器
export const TEST_PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mNQTX5NU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAMMtzEyPwvGEAAAAAElFTkSuQmCC'

const CONFIG_FILE = 'vision-bridge.json'
const CACHE_FILE = 'vision-cache.json'
const PROMPT_SECTION_NAME = 'dsh-model-providers:vision-bridge'
const MAX_IMAGE_STORE_ENTRIES = 64
const MAX_IMAGE_STORE_BYTES = 64 * 1024 * 1024
const MAX_DESC_CACHE_ENTRIES = 256
const DESC_CACHE_TTL_MS = 7 * 86400 * 1000
const MAX_LOCAL_FILE_BYTES = 12 * 1024 * 1024
const CACHE_FLUSH_DELAY_MS = 1500

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

const FAST_SYSTEM_PROMPT = [
  '你是一个极速视觉粗读助手，负责迅速把图片要点转写给纯文本主模型。',
  '要求：',
  '1. 使用与用户提问相同的语言（默认简体中文），简短直奔主题，控制在 3–6 行要点内。',
  '2. 先说图片类型与整体内容，再提取最显眼的关键文字、报错关键词、主要按钮/状态标签。',
  '3. 若图片文字极多或细节复杂，给出概览即可（主模型可再按需调用细读追问）。',
].join('\n')

const DEEP_SYSTEM_PROMPT = [
  '你是一个高精度视觉细读助手，负责把图片内容完整转写给纯文本主模型。',
  '要求：',
  '1. 使用与用户提问相同的语言（默认简体中文），简洁、客观、结构化输出。',
  '2. 完整逐字提取图中关键文字、报错信息、代码片段、文件路径、行号、数值与按钮/状态标签（OCR 必须准确，不要臆造）。',
  '3. 若是 UI 截图，简述界面布局与高亮/异常区域；若是图表/流程图，提炼结构与关键数据。',
  '4. 如果用户本轮附带了问题，优先围绕该问题提取相关信息。',
].join('\n')

const COMPLEX_DEEP_RE = /逐字|ocr|全文|完整代码|所有文字|表格|数据提取|细节|仔细看|放大|行号|堆栈|traceback|exact text|transcribe|every word|line by line|detailed/i
const VISUAL_LAYOUT_RE = /图表|柱状图|折线图|饼图|流程图|架构图|配色|颜色|布局|界面好不好看|图标|照片|风景|人物|物体|画|chart|graph|diagram|color|layout|photo|scene/i
const LONG_COOLDOWN_RE = /11128|渠道校验|official client|HTTP 401|HTTP 403|HTTP 404|not found|invalid_api_key/i

const WIN_IMG_COMPRESS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$inPath = $env:DMP_IMG_IN
$outPath = $env:DMP_IMG_OUT
$maxDim = [int]$env:DMP_IMG_MAXDIM
$img = [System.Drawing.Image]::FromFile($inPath)
try {
  $w = $img.Width
  $h = $img.Height
  $scale = 1.0
  if ($w -gt $maxDim -or $h -gt $maxDim) {
    $scale = [Math]::Min($maxDim / [double]$w, $maxDim / [double]$h)
  }
  $nw = [Math]::Max(1, [int][Math]::Round($w * $scale))
  $nh = [Math]::Max(1, [int][Math]::Round($h * $scale))
  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($img, 0, 0, $nw, $nh)
  } finally { $g.Dispose() }
  try {
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]82)
    $bmp.Save($outPath, $codec, $ep)
  } finally { $bmp.Dispose() }
} finally { $img.Dispose() }
`.trim()

async function maybeCompressDataUrl (dataUrl, { maxDim = 1600, maxBytes = 1048576 } = {}) {
  const s = String(dataUrl || '')
  const m = /^data:(image\/(?:png|jpeg|jpg|bmp));base64,([\s\S]+)$/i.exec(s)
  if (!m) return { url: s, compressed: false, savedBytes: 0 }
  const origBuf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64')
  if (origBuf.length <= maxBytes || process.platform !== 'win32') {
    return { url: s, compressed: false, savedBytes: 0 }
  }
  const ext = /png/i.test(m[1]) ? '.png' : (/bmp/i.test(m[1]) ? '.bmp' : '.jpg')
  const id = `${Date.now()}-${randomBytes(6).toString('hex')}`
  const inFile = join(tmpdir(), `dmp-in-${id}${ext}`)
  const outFile = join(tmpdir(), `dmp-out-${id}.jpg`)
  try {
    await writeFile(inFile, origBuf)
    await new Promise((res, rej) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_IMG_COMPRESS_SCRIPT], {
        windowsHide: true,
        timeout: 12000,
        env: { ...process.env, DMP_IMG_IN: inFile, DMP_IMG_OUT: outFile, DMP_IMG_MAXDIM: String(maxDim) },
      }, (err) => (err ? rej(err) : res()))
    })
    const outBuf = await readFile(outFile)
    if (outBuf.length > 0 && outBuf.length < origBuf.length * 0.92) {
      return {
        url: `data:image/jpeg;base64,${outBuf.toString('base64')}`,
        compressed: true,
        savedBytes: origBuf.length - outBuf.length,
      }
    }
  } catch { /* fallback to original */ } finally {
    try { await unlink(inFile) } catch { /* ignore */ }
    try { await unlink(outFile) } catch { /* ignore */ }
  }
  return { url: s, compressed: false, savedBytes: 0 }
}

function cooldownDurationForError (msg) {
  return LONG_COOLDOWN_RE.test(String(msg || '')) ? 180000 : 60000
}

function shouldAutoDeep (contextText, cfg) {
  if (!cfg || cfg.autoDeepOnComplex === false) return false
  const deep = String(cfg.primaryDeepModel || '').trim()
  const fast = String(cfg.primaryFastModel || '').trim()
  if (!deep || deep === fast) return false
  return COMPLEX_DEEP_RE.test(String(contextText || ''))
}

function clampInt (raw, fallback, min, max) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function sha256Hex (value) {
  return createHash('sha256').update(String(value || ''), 'utf8').digest('hex')
}

const PRESET_FIELDS = ['primaryFastModel', 'primaryDeepModel', 'primaryModel', 'fallbackModel', 'autoDeepOnComplex', 'mode', 'maxConcurrency', 'maxOutputTokens', 'timeoutMs', 'customPrompt']

function sanitizePresetId (raw, fallback) {
  const s = String(raw || '').trim().replace(/[^A-Za-z0-9._-]/g, '-').replace(/-+/g, '-').slice(0, 64)
  return s || fallback
}

function normalizeVisionPreset (raw, fallbackId = 'default', fallbackName = '默认视觉识图') {
  const src = raw && typeof raw === 'object' ? raw : {}
  const mode = String(src.mode || 'auto').trim().toLowerCase() === 'always' ? 'always' : 'auto'
  const primaryFastModel = String(src.primaryFastModel !== undefined ? src.primaryFastModel : (src.primaryModel || '')).trim().slice(0, 180)
  const primaryDeepModel = String(src.primaryDeepModel || '').trim().slice(0, 180)
  const primaryModel = primaryFastModel || primaryDeepModel
  return {
    id: sanitizePresetId(src.id, fallbackId),
    name: String(src.name || fallbackName).trim().slice(0, 60) || fallbackName,
    primaryFastModel,
    primaryDeepModel,
    primaryModel,
    fallbackModel: String(src.fallbackModel || '').trim().slice(0, 180),
    autoDeepOnComplex: src.autoDeepOnComplex !== undefined ? src.autoDeepOnComplex !== false : true,
    mode,
    maxConcurrency: clampInt(src.maxConcurrency, 3, 1, 6),
    maxOutputTokens: clampInt(src.maxOutputTokens, 1024, 256, 4096),
    timeoutMs: clampInt(src.timeoutMs, 45000, 5000, 120000),
    customPrompt: String(src.customPrompt || '').trim().slice(0, 1200),
  }
}

export function normalizeVisionBridgeConfig (raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const chipPosition = src.chipPosition === 'left' ? 'left' : 'right'
  const showChip = src.showChip !== undefined ? src.showChip !== false : true
  const rawPresets = Array.isArray(src.presets) ? src.presets : []
  const presets = []
  const seenIds = new Set()
  for (let i = 0; i < rawPresets.length && presets.length < 20; i++) {
    const baseId = i === 0 ? 'default' : `vb-${i + 1}`
    const baseName = i === 0 ? '默认视觉识图' : `视觉预设 ${i + 1}`
    const p = normalizeVisionPreset(rawPresets[i], baseId, baseName)
    let id = p.id
    let seq = 2
    while (seenIds.has(id)) { id = `${p.id}-${seq++}`.slice(0, 64) }
    seenIds.add(id)
    presets.push({ ...p, id })
  }
  if (!presets.length) {
    presets.push(normalizeVisionPreset({ ...src, id: 'default', name: '默认视觉识图' }, 'default', '默认视觉识图'))
  }
  const wantedId = String(src.activePresetId || '').trim()
  const activePreset = presets.find((p) => p.id === wantedId) || presets[0]
  const rawRoute = String(src.engineRoutingMode || 'gateway-first').trim().toLowerCase()
  const engineRoutingMode = VALID_VISION_ROUTING_MODES.has(rawRoute) ? rawRoute : 'gateway-first'
  return {
    enabled: src.enabled !== false,
    active: src.active !== undefined ? src.active !== false : true,
    enableTool: src.enableTool !== undefined ? src.enableTool !== false : true,
    exposeImageToDsh: src.exposeImageToDsh !== undefined ? src.exposeImageToDsh !== false : true,
    showChip,
    chipPosition,
    engineRoutingMode,
    allowPrivateEndpoints: src.allowPrivateEndpoints === true,
    enabledEngines: normalizeVisionEnabledEngines(src.enabledEngines),
    engineOrder: normalizeVisionEngineOrder(src.engineOrder),
    engineSettings: normalizeVisionEngineSettings(src.engineSettings),
    ocrFirstHybrid: src.ocrFirstHybrid === true,
    ocrMinChars: clampInt(src.ocrMinChars, 24, 8, 500),
    compressImages: src.compressImages === true,
    maxImageDim: clampInt(src.maxImageDim, 1600, 512, 4096),
    maxImageBytes: clampInt(src.maxImageBytes, 1048576, 131072, 8388608),
    perceptualCache: src.perceptualCache !== false,
    activePresetId: activePreset.id,
    presets,
    primaryFastModel: activePreset.primaryFastModel,
    primaryDeepModel: activePreset.primaryDeepModel,
    primaryModel: activePreset.primaryModel,
    fallbackModel: activePreset.fallbackModel,
    autoDeepOnComplex: activePreset.autoDeepOnComplex,
    mode: activePreset.mode,
    maxConcurrency: activePreset.maxConcurrency,
    maxOutputTokens: activePreset.maxOutputTokens,
    timeoutMs: activePreset.timeoutMs,
    customPrompt: activePreset.customPrompt,
  }
}

/* ───────── 纯 Node PNG 感知哈希（dHash 64-bit，近重复截图零成本复用） ───────── */

function paethPredictor (a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

export function computePngDHash (buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 33) return ''
    // PNG magic signature
    if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4E || buf[3] !== 0x47 ||
        buf[4] !== 0x0D || buf[5] !== 0x0A || buf[6] !== 0x1A || buf[7] !== 0x0A) return ''
    let pos = 8
    let width = 0
    let height = 0
    let bitDepth = 0
    let colorType = 0
    let interlace = 0
    const idatChunks = []
    while (pos + 12 <= buf.length) {
      const len = buf.readUInt32BE(pos)
      const type = buf.toString('ascii', pos + 4, pos + 8)
      const dataStart = pos + 8
      const dataEnd = dataStart + len
      if (dataEnd + 4 > buf.length) return ''
      if (type === 'IHDR') {
        width = buf.readUInt32BE(dataStart)
        height = buf.readUInt32BE(dataStart + 4)
        bitDepth = buf[dataStart + 8]
        colorType = buf[dataStart + 9]
        interlace = buf[dataStart + 12]
      } else if (type === 'IDAT') {
        idatChunks.push(buf.subarray(dataStart, dataEnd))
      } else if (type === 'IEND') {
        break
      }
      pos = dataEnd + 4
    }
    if (!width || !height || width > 4096 || height > 4096 || width * height > 4096 * 4096 || bitDepth !== 8 || interlace !== 0) return ''
    const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : (colorType === 0 ? 1 : 0))
    if (!bpp || !idatChunks.length) return ''
    const stride = width * bpp
    const expectedLen = height * (stride + 1)
    if (expectedLen > 16 * 1024 * 1024) return ''
    const raw = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedLen })
    if (raw.length < expectedLen) return ''
    const pixels = new Uint8Array(height * stride)
    for (let y = 0; y < height; y += 1) {
      const filter = raw[y * (stride + 1)]
      const rowOff = y * (stride + 1) + 1
      const dstOff = y * stride
      for (let x = 0; x < stride; x += 1) {
        const cur = raw[rowOff + x]
        const left = x >= bpp ? pixels[dstOff + x - bpp] : 0
        const up = y > 0 ? pixels[dstOff - stride + x] : 0
        const upLeft = (y > 0 && x >= bpp) ? pixels[dstOff - stride + x - bpp] : 0
        let val = cur
        if (filter === 1) val = (cur + left) & 0xFF
        else if (filter === 2) val = (cur + up) & 0xFF
        else if (filter === 3) val = (cur + ((left + up) >> 1)) & 0xFF
        else if (filter === 4) val = (cur + paethPredictor(left, up, upLeft)) & 0xFF
        pixels[dstOff + x] = val
      }
    }
    const grid = new Float64Array(9 * 8)
    for (let gy = 0; gy < 8; gy += 1) {
      const sy = Math.min(height - 1, Math.floor((gy + 0.5) * height / 8))
      for (let gx = 0; gx < 9; gx += 1) {
        const sx = Math.min(width - 1, Math.floor((gx + 0.5) * width / 9))
        const off = sy * stride + sx * bpp
        const lum = bpp === 1
          ? pixels[off]
          : (0.299 * pixels[off] + 0.587 * pixels[off + 1] + 0.114 * pixels[off + 2])
        grid[gy * 9 + gx] = lum
      }
    }
    let bits = 0n
    for (let gy = 0; gy < 8; gy += 1) {
      for (let gx = 0; gx < 8; gx += 1) {
        bits = (bits << 1n) | (grid[gy * 9 + gx] > grid[gy * 9 + gx + 1] ? 1n : 0n)
      }
    }
    return bits.toString(16).padStart(16, '0')
  } catch {
    return ''
  }
}

export function hammingDistanceHex64 (a, b) {
  if (!a || !b || a.length !== 16 || b.length !== 16) return 64
  try {
    let x = BigInt('0x' + a) ^ BigInt('0x' + b)
    let dist = 0
    while (x > 0n) {
      x &= (x - 1n)
      dist += 1
    }
    return dist
  } catch {
    return 64
  }
}

function guessMimeFromUrl (url) {
  const s = String(url || '')
  if (s.startsWith('data:')) {
    const m = /^data:([^;,]+)/i.exec(s)
    return m ? m[1].toLowerCase() : 'image/png'
  }
  const clean = s.split('?')[0].split('#')[0]
  const ext = extname(clean).toLowerCase()
  return MIME_BY_EXT[ext] || 'image/png'
}

function extractImageUrlFromPart (part) {
  if (!part || typeof part !== 'object') return ''
  if (part.type === 'image_url') {
    if (typeof part.image_url === 'string') return part.image_url.trim()
    if (typeof part.image_url?.url === 'string') return part.image_url.url.trim()
    return ''
  }
  if (part.type === 'input_image') {
    if (typeof part.image_url === 'string') return part.image_url.trim()
    if (typeof part.image_url?.url === 'string') return part.image_url.url.trim()
    if (typeof part.url === 'string') return part.url.trim()
    return ''
  }
  if (part.type === 'image') {
    if (typeof part.source?.url === 'string') return part.source.url.trim()
    if (part.source?.type === 'base64' && typeof part.source.data === 'string' && part.source.data.trim()) {
      const mime = String(part.source.media_type || 'image/png').trim()
      return `data:${mime};base64,${part.source.data.trim()}`
    }
    if (typeof part.image_url === 'string') return part.image_url.trim()
    if (typeof part.image_url?.url === 'string') return part.image_url.url.trim()
  }
  return ''
}

function isImagePart (part) {
  return Boolean(extractImageUrlFromPart(part))
}

function extractTextFromParts (parts) {
  if (!Array.isArray(parts)) return ''
  const texts = []
  for (const p of parts) {
    if (typeof p === 'string') {
      if (p.trim()) texts.push(p.trim())
    } else if (p && typeof p === 'object' && (p.type === 'text' || p.type === 'input_text' || p.type === 'output_text')) {
      const t = String(p.text || '').trim()
      if (t) texts.push(t)
    }
  }
  return texts.join('\n').slice(0, 1000)
}

function extractAssistantTextFromResponse (data) {
  const msg = data?.choices?.[0]?.message
  const content = msg?.content
  if (typeof content === 'string' && content.trim()) return content.trim()
  if (Array.isArray(content)) {
    const joined = content
      .map((p) => (typeof p === 'string' ? p : String(p?.text || '')))
      .join('\n')
      .trim()
    if (joined) return joined
  }
  const reasoning = String(msg?.reasoning_content || '').trim()
  if (reasoning) return reasoning
  return ''
}

function extractUpstreamError (status, errBody) {
  const raw = String(errBody || '').trim()
  let code = ''
  let detail = ''
  if (raw) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        const rawCode = parsed.code ?? parsed.error?.code ?? parsed.error_code
        if (rawCode !== undefined && rawCode !== null && String(rawCode).trim() !== '') {
          code = String(rawCode).trim()
        }
        const candidates = [
          parsed.displayTips?.zh,
          parsed.displayMsg?.zh,
          parsed.displayTips?.en,
          parsed.displayMsg?.en,
          parsed.error?.message,
          parsed.error_msg,
          parsed.message,
          parsed.msg,
          typeof parsed.error === 'string' ? parsed.error : '',
        ]
        for (const c of candidates) {
          if (typeof c === 'string' && c.trim()) { detail = c.trim(); break }
        }
      }
    } catch {
      detail = raw.slice(0, 220)
    }
  }
  let msg = detail ? (detail.includes(`HTTP ${status}`) ? detail : `HTTP ${status}: ${detail}`) : `HTTP ${status}`
  if (code && !msg.includes(code)) msg += ` [${code}]`
  if (code === '11128' || /渠道校验|official client/i.test(detail)) {
    msg += '（该渠道接口限制仅官方客户端调用，建议改选 CodeArts / 网易有道龙虾 / Qoder / API Key 等多模态模型）'
  }
  return msg
}

function parseVlmResponseBody (rawText, contentType = '') {
  const text = String(rawText || '')
  const trimmed = text.trimStart()
  const isSse = /text\/event-stream/i.test(String(contentType || '')) || trimmed.startsWith('data:')
  if (!isSse) {
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error(`视觉模型返回非 JSON 响应：${trimmed.slice(0, 180)}`)
    }
    const out = extractAssistantTextFromResponse(data)
    if (!out) throw new Error('视觉模型返回了空内容')
    return out
  }
  let content = ''
  let reasoning = ''
  let sseErr = ''
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t.startsWith('data:')) continue
    const dataStr = t.slice(5).trim()
    if (!dataStr || dataStr === '[DONE]') continue
    let obj
    try { obj = JSON.parse(dataStr) } catch { continue }
    if (!obj || typeof obj !== 'object') continue
    if (!Array.isArray(obj.choices) && (obj.error_code || obj.error_msg || obj.error?.message || obj.displayTips?.zh || obj.msg)) {
      sseErr = extractUpstreamError(200, JSON.stringify(obj))
      continue
    }
    const c0 = obj.choices?.[0]
    if (typeof c0?.delta?.content === 'string') content += c0.delta.content
    else if (typeof c0?.message?.content === 'string') content += c0.message.content
    if (typeof c0?.delta?.reasoning_content === 'string') reasoning += c0.delta.reasoning_content
    else if (typeof c0?.message?.reasoning_content === 'string') reasoning += c0.message.reasoning_content
  }
  const out = (content.trim() || reasoning.trim())
  if (out) return out
  if (sseErr) throw new Error(sseErr)
  throw new Error('视觉模型返回了空内容')
}

function formatBridgeBlock ({ imageId, model, text, error, detail = 'fast', includeToolHint = false }) {
  const stageLabel = detail === 'deep' ? '细读' : '粗读'
  if (error) {
    return `[视觉桥接 · 图片 ${imageId} · ${stageLabel}解析失败：${String(error).slice(0, 240)}]`
  }
  const head = `[视觉桥接 · 图片 ${imageId} · ${stageLabel}${model ? ` · 模型 ${model}` : ''}]`
  const body = String(text || '').trim() || '（视觉模型未返回描述文本）'
  if (!includeToolHint) return `${head}\n${body}`
  return `${head}\n${body}\n（如需核对局部文字或细节，可调用 ${INSPECT_IMAGE_TOOL}({ image_id: "${imageId}", question: "...", detail: "deep" }) 追问）`
}

async function runWithConcurrency (items, limit, worker) {
  const conc = Math.max(1, Math.min(limit || 1, items.length || 1))
  let idx = 0
  const runners = Array.from({ length: conc }, async () => {
    while (idx < items.length) {
      const i = idx++
      await worker(items[i], i)
    }
  })
  await Promise.all(runners)
}

function hasHeaderFlag (headers, name) {
  if (!headers || typeof headers !== 'object') return false
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return String(Array.isArray(v) ? v[0] : v || '').trim() === '1'
    }
  }
  return false
}

export function createVisionBridge ({ modelHome, getGatewayTarget, readSecrets = null, fetchImpl = undefined, execFileImpl = undefined } = {}) {
  const cfgPath = modelHome ? join(modelHome, CONFIG_FILE) : ''
  const cachePath = modelHome ? join(modelHome, CACHE_FILE) : ''
  const engines = createVisionEngines({
    readSecrets,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(execFileImpl ? { execFileImpl } : {}),
  })

  let config = normalizeVisionBridgeConfig({})
  let loaded = false
  let loadingPromise = null
  let cacheLoaded = false
  let cacheFlushTimer = null
  let disposed = false

  // 第一层 -> 第二层共享的图片缓存（按 LRU 控制内存上限）
  const imageStore = new Map() // imageId -> { id, url, mime, bytes, createdAt }
  let imageStoreBytes = 0

  // 确定性描述缓存（sha256 -> { text, model, ts }）
  const descCache = new Map()

  // 故障冷却表（model -> { until, reason }），让主用不可用时备用立刻顶上
  const modelCooldowns = new Map()

  const stats = {
    bridgedRequests: 0,
    bridgedImages: 0,
    cacheHits: 0,
    vlmCalls: 0,
    engineCalls: 0,
    ocrZeroTokenCalls: 0,
    compressedImages: 0,
    savedImageBytes: 0,
    fastCalls: 0,
    deepCalls: 0,
    fallbacks: 0,
    toolCalls: 0,
    errors: 0,
    lastModel: '',
    lastStage: '',
    lastFailover: null,
    lastError: '',
    lastAt: 0,
  }

  function getActiveCooldowns (now = Date.now()) {
    const out = []
    for (const [model, info] of modelCooldowns.entries()) {
      if (!info || info.until <= now) {
        modelCooldowns.delete(model)
      } else {
        out.push({ model, remainingSec: Math.max(1, Math.ceil((info.until - now) / 1000)), reason: info.reason || '' })
      }
    }
    return out
  }

  function markModelCooldown (model, reason) {
    if (!model) return
    const ms = cooldownDurationForError(reason)
    modelCooldowns.set(model, { until: Date.now() + ms, reason: String(reason || '').slice(0, 160) })
  }

  function hasAnyModel () {
    const hasGw = Boolean(config.primaryFastModel || config.primaryDeepModel || config.fallbackModel)
    const hasEng = engines.listConfiguredEnabled(config).length > 0
    if (config.engineRoutingMode === 'engines-only') return hasEng
    return hasGw || hasEng
  }

  let rtCtx = null
  let toolMounted = false
  const mountedDisposers = []

  function disposeList (list) {
    while (list.length) {
      const d = list.pop()
      try {
        if (typeof d === 'function') d()
        else d?.dispose?.()
      } catch { /* ignore */ }
    }
  }

  async function ensureCacheLoaded () {
    if (cacheLoaded || !cachePath) { cacheLoaded = true; return }
    cacheLoaded = true
    try {
      const doc = await readJsonSafe(cachePath, null)
      const entries = doc?.entries && typeof doc.entries === 'object' ? doc.entries : {}
      const now = Date.now()
      const rows = Object.entries(entries)
        .filter(([, v]) => v && typeof v.text === 'string' && v.text && (now - (Number(v.ts) || 0)) <= DESC_CACHE_TTL_MS)
        .sort((a, b) => (Number(a[1].ts) || 0) - (Number(b[1].ts) || 0))
        .slice(-MAX_DESC_CACHE_ENTRIES)
      for (const [k, v] of rows) {
        descCache.set(k, {
          text: v.text,
          model: String(v.model || ''),
          ts: Number(v.ts) || now,
          ...(typeof v.dhash === 'string' && v.dhash ? { dhash: v.dhash } : {}),
          ...(typeof v.scope === 'string' && v.scope ? { scope: v.scope } : {}),
        })
      }
    } catch { /* ignore cache load failure */ }
  }

  function scheduleCacheFlush () {
    if (disposed || !cachePath || cacheFlushTimer) return
    cacheFlushTimer = setTimeout(() => {
      cacheFlushTimer = null
      void flushCache()
    }, CACHE_FLUSH_DELAY_MS)
    cacheFlushTimer.unref?.()
  }

  async function flushCache () {
    if (!cachePath) return
    if (cacheFlushTimer) { clearTimeout(cacheFlushTimer); cacheFlushTimer = null }
    try {
      const entries = {}
      const now = Date.now()
      for (const [k, v] of descCache.entries()) {
        if ((now - v.ts) <= DESC_CACHE_TTL_MS) entries[k] = v
      }
      await writeJsonAtomic(cachePath, { version: 1, updatedAt: new Date(now).toISOString(), entries }, { keepBak: false })
    } catch { /* ignore cache persist failure */ }
  }

  function rememberImage (imageUrl) {
    const hash = sha256Hex(imageUrl)
    const id = 'img_' + hash.slice(0, 12)
    const prev = imageStore.get(id)
    if (prev) {
      imageStore.delete(id)
      imageStore.set(id, prev)
      return { id, hash }
    }
    const bytes = Buffer.byteLength(imageUrl, 'utf8')
    const entry = { id, url: imageUrl, mime: guessMimeFromUrl(imageUrl), bytes, createdAt: Date.now() }
    imageStore.set(id, entry)
    imageStoreBytes += bytes
    while (imageStore.size > MAX_IMAGE_STORE_ENTRIES || (imageStore.size > 1 && imageStoreBytes > MAX_IMAGE_STORE_BYTES)) {
      const oldestKey = imageStore.keys().next().value
      if (oldestKey === undefined) break
      const old = imageStore.get(oldestKey)
      imageStore.delete(oldestKey)
      imageStoreBytes = Math.max(0, imageStoreBytes - (old?.bytes || 0))
    }
    return { id, hash }
  }

  function putDescCache (key, text, model, meta = {}) {
    if (descCache.has(key)) descCache.delete(key)
    while (descCache.size >= MAX_DESC_CACHE_ENTRIES) {
      const oldest = descCache.keys().next().value
      if (oldest !== undefined) descCache.delete(oldest)
      else break
    }
    descCache.set(key, {
      text,
      model: String(model || ''),
      ts: Date.now(),
      ...(meta.dhash ? { dhash: meta.dhash } : {}),
      ...(meta.scope ? { scope: meta.scope } : {}),
    })
    scheduleCacheFlush()
  }

  async function ensureLoaded () {
    if (loaded) return config
    if (loadingPromise) return loadingPromise
    loadingPromise = (async () => {
      if (cfgPath) {
        const doc = await readJsonSafe(cfgPath, null)
        if (doc && typeof doc === 'object') {
          config = normalizeVisionBridgeConfig(doc)
        }
      }
      await ensureCacheLoaded()
      loaded = true
      syncRuntime()
      void engines.probeTesseract(false).catch(() => {})
      return config
    })().finally(() => { loadingPromise = null })
    return loadingPromise
  }

  function isEnabled () {
    return Boolean(config.enabled && config.active !== false && hasAnyModel())
  }

  function shouldExposeImageToDsh () {
    return Boolean(config.enabled && config.exposeImageToDsh && hasAnyModel())
  }

  function redactEngineSettings (rawSettings) {
    const src = rawSettings && typeof rawSettings === 'object' ? rawSettings : {}
    const out = {}
    for (const [id, item] of Object.entries(src)) {
      if (!item || typeof item !== 'object') continue
      out[id] = {
        ...(item.url ? { url: item.url } : {}),
        ...(item.model ? { model: item.model } : {}),
        hasKey: Boolean(item.apiKey),
        hasSecret: Boolean(item.secretKey),
      }
    }
    return out
  }

  function getConfig () {
    return {
      ...config,
      enabledEngines: [...(config.enabledEngines || [])],
      engineOrder: [...(config.engineOrder || [])],
      engineSettings: redactEngineSettings(config.engineSettings),
      presets: (config.presets || []).map((p) => ({ ...p })),
    }
  }

  function getStatus () {
    return {
      ok: true,
      config: getConfig(),
      engines: engines.getEnginesStatus(config, modelCooldowns),
      hostReady: Boolean(rtCtx),
      toolMounted,
      degradedModels: getActiveCooldowns(),
      cache: {
        entries: descCache.size,
        images: imageStore.size,
      },
      stats: { ...stats },
    }
  }

  async function persistConfig (next) {
    config = next
    modelCooldowns.clear()
    if (cfgPath) {
      await withFileLock(modelHome, async () => {
        await writeBatchAtomic(modelHome, [[cfgPath, next]])
      })
    }
    syncRuntime()
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    const p = patch && typeof patch === 'object' ? patch : {}
    const merged = {
      ...config,
      ...p,
      engineSettings: mergeVisionEngineSettings(config.engineSettings, p.engineSettings),
      presets: Array.isArray(p.presets) ? p.presets : (config.presets || []).map((x) => ({ ...x })),
    }
    const hasFlatPresetField = !Array.isArray(p.presets) && PRESET_FIELDS.some((k) => p[k] !== undefined)
    if (hasFlatPresetField) {
      const targetId = String(p.activePresetId || config.activePresetId || '').trim()
      const idx = merged.presets.findIndex((x) => x.id === targetId)
      const hitIdx = idx >= 0 ? idx : 0
      const updated = { ...merged.presets[hitIdx] }
      for (const k of PRESET_FIELDS) {
        if (p[k] !== undefined) updated[k] = p[k]
      }
      if (p.primaryModel !== undefined && p.primaryFastModel === undefined) {
        updated.primaryFastModel = p.primaryModel
      }
      merged.presets[hitIdx] = updated
    }
    const next = normalizeVisionBridgeConfig(merged)
    await persistConfig(next)
    return getStatus()
  }

  async function upsertPreset (raw = {}) {
    await ensureLoaded()
    const src = raw && typeof raw === 'object' ? raw : {}
    const presets = (config.presets || []).map((x) => ({ ...x }))
    const reqId = String(src.id || '').trim()
    const existingIdx = reqId ? presets.findIndex((x) => x.id === reqId) : -1
    let saved
    if (existingIdx >= 0) {
      saved = normalizeVisionPreset({ ...presets[existingIdx], ...src, id: presets[existingIdx].id }, presets[existingIdx].id, presets[existingIdx].name)
      presets[existingIdx] = saved
    } else {
      const baseId = sanitizePresetId(reqId || `vb-${Date.now().toString(36)}`, `vb-${presets.length + 1}`)
      let uniqueId = baseId
      let seq = 2
      const ids = new Set(presets.map((x) => x.id))
      while (ids.has(uniqueId)) uniqueId = `${baseId}-${seq++}`.slice(0, 64)
      saved = normalizeVisionPreset({ ...src, id: uniqueId }, uniqueId, `视觉预设 ${presets.length + 1}`)
      presets.push(saved)
    }
    const activePresetId = src.setActive === false ? config.activePresetId : saved.id
    const next = normalizeVisionBridgeConfig({ ...config, presets, activePresetId })
    await persistConfig(next)
    return { ...getStatus(), preset: saved }
  }

  async function deletePreset (id) {
    await ensureLoaded()
    const targetId = String(id || '').trim()
    const presets = (config.presets || []).map((x) => ({ ...x }))
    const idx = presets.findIndex((x) => x.id === targetId)
    if (idx < 0) {
      return { ok: false, status: 404, code: 'preset_not_found', message: '未找到指定预设。' }
    }
    if (presets.length <= 1) {
      return { ok: false, status: 400, code: 'last_preset', message: '至少保留一个视觉桥接预设。' }
    }
    presets.splice(idx, 1)
    const activePresetId = config.activePresetId === targetId ? presets[0].id : config.activePresetId
    const next = normalizeVisionBridgeConfig({ ...config, presets, activePresetId })
    await persistConfig(next)
    return getStatus()
  }

  async function clearCache () {
    imageStore.clear()
    imageStoreBytes = 0
    descCache.clear()
    modelCooldowns.clear()
    stats.lastFailover = null
    stats.lastError = ''
    await flushCache()
    return getStatus()
  }

  function shouldBridgeTarget ({ target, headers } = {}) {
    if (!config.enabled || config.active === false) return false
    if (!hasAnyModel()) return false
    if (hasHeaderFlag(headers, VISION_INTERNAL_HEADER)) return false
    if (config.mode === 'always') return true
    return !(target?.model?.multimodal === true)
  }

  async function callSingleVlm ({ model, imageUrl, contextText, question, detail = 'fast', signal }) {
    if (typeof getGatewayTarget !== 'function') {
      throw new Error('本机网关未就绪，无法调用视觉模型')
    }
    const gw = await getGatewayTarget()
    if (!gw?.baseURL || !gw?.apiKey) {
      throw new Error('本机网关未启动或缺少访问令牌')
    }
    const isDeep = detail === 'deep'
    const baseURL = String(gw.baseURL).replace(/\/+$/, '')
    const userPrompt = question
      ? `请针对这张图片精确回答以下问题（如需引用图中文字/代码/报错，请逐字提取）：\n${question}`
      : (contextText
          ? (isDeep
              ? `用户当前提问：${contextText}\n\n请围绕该问题进行高精度细读，完整逐字提取文字、代码、报错、行号、数值与界面状态。`
              : `用户当前提问：${contextText}\n\n请快速概括图片要点，并提取最关键的文字、报错或状态。`)
          : (isDeep
              ? '请进行高精度细读，结构化描述这张图片并逐字提取其中的关键文字、代码、报错或数值。'
              : '请快速概括这张图片的主要内容与最显眼的文字/报错/状态。'))

    const ctrl = new AbortController()
    const baseTimeout = config.timeoutMs || 45000
    const timeoutMs = isDeep ? baseTimeout : Math.min(baseTimeout, 22000)
    const maxTokens = isDeep ? (config.maxOutputTokens || 1024) : Math.min(config.maxOutputTokens || 1024, 512)
    const sysPrompt = config.customPrompt || (isDeep ? DEEP_SYSTEM_PROMPT : FAST_SYSTEM_PROMPT)
    const timer = setTimeout(() => ctrl.abort(new Error('vision_timeout')), timeoutMs)
    const onAbort = () => ctrl.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) { clearTimeout(timer); throw signal.reason || new Error('aborted') }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const resp = await (fetchImpl || globalThis.fetch)(`${baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.apiKey}`,
          'X-Dmp-Vision-Internal': '1',
        },
        body: JSON.stringify({
          model,
          stream: false,
          max_tokens: maxTokens,
          temperature: 0.1,
          messages: [
            { role: 'system', content: sysPrompt },
            {
              role: 'user',
              content: [
                { type: 'text', text: userPrompt },
                { type: 'image_url', image_url: { url: imageUrl } },
              ],
            },
          ],
        }),
        signal: ctrl.signal,
      })
      if (!resp.ok) {
        const errBody = await resp.text().catch(() => '')
        throw new Error(extractUpstreamError(resp.status, errBody))
      }
      const rawText = await resp.text()
      return parseVlmResponseBody(rawText, resp.headers.get('content-type') || '')
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }

  async function describeImage ({ imageUrl, imageId = '', contextText = '', question = '', detail = 'fast', skipModel = '', overrideModel = '', bypassCache = false, signal } = {}) {
    await ensureCacheLoaded()
    const cleanUrl = String(imageUrl || '').trim()
    if (!cleanUrl) return { ok: false, model: '', text: '', cached: false, detail: 'fast', error: '缺少图片数据' }
    const level = detail === 'deep' ? 'deep' : 'fast'

    const imgHash = sha256Hex(cleanUrl)
    const resolvedId = imageId || ('img_' + imgHash.slice(0, 12))
    const ctxHash = sha256Hex(contextText).slice(0, 16)
    const promptHash = sha256Hex(config.customPrompt || '').slice(0, 12)
    const scope = `${level}|${ctxHash}|${promptHash}`
    const cacheKey = sha256Hex(`${imgHash}|${scope}`)

    if (!bypassCache && !question && descCache.has(cacheKey)) {
      const hit = descCache.get(cacheKey)
      descCache.delete(cacheKey)
      descCache.set(cacheKey, hit)
      stats.cacheHits += 1
      return { ok: true, imageId: resolvedId, text: hit.text, model: hit.model, detail: level, cached: true, error: '' }
    }

    let dhash = ''
    if (config.perceptualCache !== false && cleanUrl.startsWith('data:image/png;base64,')) {
      try {
        const b64 = cleanUrl.slice('data:image/png;base64,'.length)
        if (b64.length <= 4_000_000) dhash = computePngDHash(Buffer.from(b64, 'base64'))
      } catch { dhash = '' }
      if (!bypassCache && !question && dhash) {
        for (const [k, ent] of descCache.entries()) {
          if (ent?.scope === scope && ent?.dhash && hammingDistanceHex64(dhash, ent.dhash) <= 4) {
            descCache.delete(k)
            descCache.set(k, ent)
            stats.cacheHits += 1
            stats.perceptualCacheHits = (Number(stats.perceptualCacheHits) || 0) + 1
            return { ok: true, imageId: resolvedId, text: ent.text, model: ent.model, detail: level, cached: true, perceptualHit: true, error: '' }
          }
        }
      }
    }

    // 入站图片压缩（省多模态 image token，不影响 SHA-256 原始缓存键）
    let effectiveUrl = cleanUrl
    if (config.compressImages && !overrideModel && cleanUrl.startsWith('data:')) {
      const comp = await maybeCompressDataUrl(cleanUrl, { maxDim: config.maxImageDim || 1600, maxBytes: config.maxImageBytes || 1048576 })
      if (comp.compressed) {
        effectiveUrl = comp.url
        stats.compressedImages += 1
        stats.savedImageBytes += comp.savedBytes
      }
    }

    // OCR 优先混合策略：文字/报错截图先走本机 0 Token OCR，含图表/颜色/布局提问才直走 VLM
    if (config.ocrFirstHybrid && !overrideModel && !VISUAL_LAYOUT_RE.test(`${contextText} ${question}`)) {
      const ocrOrder = process.platform === 'win32' ? ['win_ocr', 'tesseract'] : ['tesseract']
      for (const oid of ocrOrder) {
        if (!engines.isEngineReady(oid, config).ready) continue
        try {
          const ocrOut = await engines.runEngine(oid, {
            imageUrl: effectiveUrl,
            detail: level,
            timeoutMs: Math.min(config.timeoutMs || 20000, 15000),
            config,
            signal,
          })
          const txt = String(ocrOut?.text || '').trim()
          if (txt.length >= (config.ocrMinChars || 24)) {
            const label = `ocr-hybrid:${oid}`
            stats.ocrZeroTokenCalls += 1
            stats.lastModel = label
            stats.lastStage = level
            stats.lastError = ''
            stats.lastAt = Date.now()
            if (!question && !bypassCache) putDescCache(cacheKey, txt, label, { dhash, scope })
            return { ok: true, imageId: resolvedId, text: txt, model: label, detail: level, cached: false, error: '' }
          }
        } catch { /* fall through to next OCR or VLM */ }
      }
    }

    let ordered = []
    let preferredId = ''
    if (overrideModel) {
      ordered = [{ kind: 'gateway', id: String(overrideModel).trim() }]
      preferredId = ordered[0].id
    } else {
      const now = Date.now()
      const splitCooling = (items, keyFn) => {
        const healthy = []
        const cooling = []
        for (const it of items) {
          const k = keyFn(it)
          const cd = modelCooldowns.get(k)
          if (cd && cd.until > now) cooling.push(it)
          else {
            if (cd) modelCooldowns.delete(k)
            healthy.push(it)
          }
        }
        return [...healthy, ...cooling]
      }
      const rawList = level === 'deep'
        ? [config.primaryDeepModel, config.fallbackModel, config.primaryFastModel]
        : [config.primaryFastModel, config.fallbackModel, config.primaryDeepModel]
      const uniq = [...new Set(rawList.filter(Boolean))]
      const baseGw = (config.mode === 'auto' && skipModel && uniq.length > 1)
        ? uniq.filter((m) => m !== skipModel)
        : uniq
      const gwCands = splitCooling(baseGw, (m) => m).map((m) => ({ kind: 'gateway', id: m }))
      const engIds = engines.listConfiguredEnabled(config)
      const engCands = splitCooling(engIds, (id) => `engine:${id}`).map((id) => ({ kind: 'engine', id }))
      if (config.engineRoutingMode === 'engines-only') ordered = engCands
      else if (config.engineRoutingMode === 'engines-first') ordered = [...engCands, ...gwCands]
      else ordered = [...gwCands, ...engCands]
      preferredId = (config.engineRoutingMode === 'engines-only' ? engIds[0] : (config.engineRoutingMode === 'engines-first' ? (engIds[0] || baseGw[0]) : (baseGw[0] || engIds[0]))) || ''
    }
    if (!ordered.length) {
      return { ok: false, imageId: resolvedId, model: '', text: '', detail: level, cached: false, error: '尚未配置主用/备用视觉模型，也未启用就绪的分层识图引擎' }
    }

    const isDeep = level === 'deep'
    const baseTimeout = config.timeoutMs || 45000
    const timeoutMs = isDeep ? baseTimeout : Math.min(baseTimeout, 22000)
    const maxTokens = isDeep ? (config.maxOutputTokens || 1024) : Math.min(config.maxOutputTokens || 1024, 512)
    const sysPrompt = config.customPrompt || (isDeep ? DEEP_SYSTEM_PROMPT : FAST_SYSTEM_PROMPT)
    const engPrompt = question
      ? `请针对这张图片精确回答以下问题（如需引用图中文字/代码/报错，请逐字提取）：\n${question}`
      : (contextText
          ? (isDeep
              ? `用户当前提问：${contextText}\n\n请围绕该问题进行高精度细读，完整逐字提取文字、代码、报错、行号、数值与界面状态。`
              : `用户当前提问：${contextText}\n\n请快速概括图片要点，并提取最关键的文字、报错或状态。`)
          : (isDeep
              ? '请进行高精度细读，结构化描述这张图片并逐字提取其中的关键文字、代码、报错或数值。'
              : '请快速概括这张图片的主要内容与最显眼的文字/报错/状态。'))

    let lastErr = ''
    const firstCand = ordered[0]
    let failedFrom = preferredId && firstCand.id !== preferredId ? preferredId : ''
    for (let i = 0; i < ordered.length; i++) {
      const cand = ordered[i]
      const label = cand.kind === 'engine' ? `engine:${cand.id}` : cand.id
      const cdKey = cand.kind === 'engine' ? `engine:${cand.id}` : cand.id
      if (i > 0 || (failedFrom && cand.id !== preferredId)) stats.fallbacks += 1
      if (cand.kind === 'engine') stats.engineCalls += 1
      else stats.vlmCalls += 1
      if (level === 'deep') stats.deepCalls += 1
      else stats.fastCalls += 1
      try {
        let text = ''
        if (cand.kind === 'engine') {
          const out = await engines.runEngine(cand.id, {
            imageUrl: effectiveUrl,
            prompt: engPrompt,
            sysPrompt,
            detail: level,
            maxTokens,
            timeoutMs,
            config,
            signal,
          })
          if (out.emptyText) {
            const hasLaterVlm = ordered.slice(i + 1).some((c) => c.kind === 'gateway' || VISION_ENGINE_MAP[c.id]?.kind === 'vlm')
            if (hasLaterVlm) {
              lastErr = `${cand.id} 未识别到文字，转交多模态模型`
              continue
            }
            text = '[OCR 未检测到文字]'
          } else {
            text = out.text
          }
        } else {
          text = await callSingleVlm({ model: cand.id, imageUrl: effectiveUrl, contextText, question, detail: level, signal })
        }
        modelCooldowns.delete(cdKey)
        stats.lastModel = label
        stats.lastStage = level
        stats.lastError = ''
        stats.lastAt = Date.now()
        if (failedFrom && cand.id !== failedFrom) {
          stats.lastFailover = { from: failedFrom, to: label, stage: level, reason: lastErr || 'primary_cooldown', at: stats.lastAt }
        }
        if (!question && !bypassCache) putDescCache(cacheKey, text, label, { dhash, scope })
        return { ok: true, imageId: resolvedId, text, model: label, detail: level, cached: false, error: '' }
      } catch (e) {
        lastErr = String(e?.message || e)
        stats.lastError = lastErr
        stats.lastAt = Date.now()
        if (!failedFrom) failedFrom = label
        if (!overrideModel) markModelCooldown(cdKey, lastErr)
      }
    }
    stats.errors += 1
    return { ok: false, imageId: resolvedId, model: '', text: '', detail: level, cached: false, error: lastErr || '视觉解析失败' }
  }

  async function rewriteChatPayload (payload, { target, headers, signal } = {}) {
    if (!shouldBridgeTarget({ target, headers })) {
      return { payload, bridged: 0, cacheHits: 0 }
    }
    const messages = payload?.messages
    if (!Array.isArray(messages) || !messages.length) {
      return { payload, bridged: 0, cacheHits: 0 }
    }
    // 快速短路扫描：无任何图片块直接零开销返回
    let hasImage = false
    for (const msg of messages) {
      if (!Array.isArray(msg?.content)) continue
      if (msg.content.some(isImagePart)) { hasImage = true; break }
    }
    if (!hasImage) return { payload, bridged: 0, cacheHits: 0 }

    const toolAvailable = Boolean(
      config.enableTool &&
      Array.isArray(payload.tools) &&
      payload.tools.some((t) => (t?.function?.name || t?.name) === INSPECT_IMAGE_TOOL)
    )
    const skipModel = String(target?.model?.alias || target?.upstreamModel || payload?.model || '')
    const jobs = []
    const jobByKey = new Map()
    const refs = [] // { msgIdx, partIdx, jobKey }

    for (let mi = 0; mi < messages.length; mi++) {
      const msg = messages[mi]
      if (!Array.isArray(msg?.content)) continue
      const msgText = extractTextFromParts(msg.content)
      const detail = (!config.primaryFastModel && config.primaryDeepModel)
        ? 'deep'
        : (shouldAutoDeep(msgText, config) ? 'deep' : 'fast')
      const ctxHash = sha256Hex(msgText).slice(0, 16)
      for (let pi = 0; pi < msg.content.length; pi++) {
        const imageUrl = extractImageUrlFromPart(msg.content[pi])
        if (!imageUrl) continue
        const { id: imageId, hash: imgHash } = rememberImage(imageUrl)
        const jobKey = `${imgHash}|${detail}|${ctxHash}`
        refs.push({ msgIdx: mi, partIdx: pi, jobKey, imageId, detail })
        if (!jobByKey.has(jobKey)) {
          const job = { jobKey, imageId, imageUrl, contextText: msgText, detail, result: null }
          jobByKey.set(jobKey, job)
          jobs.push(job)
        }
      }
    }

    let cacheHits = 0
    await runWithConcurrency(jobs, config.maxConcurrency || 3, async (job) => {
      const r = await describeImage({
        imageUrl: job.imageUrl,
        imageId: job.imageId,
        contextText: job.contextText,
        detail: job.detail,
        skipModel,
        signal,
      })
      if (r.cached) cacheHits += 1
      job.result = r
    })

    const nextMessages = messages.map((m) => (Array.isArray(m?.content) ? { ...m, content: m.content.slice() } : m))
    const touchedMsgs = new Set()
    for (const ref of refs) {
      const r = jobByKey.get(ref.jobKey)?.result
      const replacement = formatBridgeBlock({
        imageId: ref.imageId,
        model: r?.model || '',
        text: r?.text || '',
        detail: ref.detail,
        error: r?.ok ? '' : (r?.error || '解析失败'),
        includeToolHint: Boolean(toolAvailable && r?.ok),
      })
      nextMessages[ref.msgIdx].content[ref.partIdx] = { type: 'text', text: replacement }
      touchedMsgs.add(ref.msgIdx)
    }

    // 若改写后消息仅剩文本块，拍平为纯字符串以兼容最严格的纯文本上游
    for (const mi of touchedMsgs) {
      const content = nextMessages[mi].content
      if (Array.isArray(content) && content.every((p) => p && p.type === 'text' && typeof p.text === 'string')) {
        nextMessages[mi].content = content.map((p) => p.text).join('\n\n')
      }
    }

    stats.bridgedRequests += 1
    stats.bridgedImages += refs.length
    return {
      payload: { ...payload, messages: nextMessages },
      bridged: refs.length,
      cacheHits,
    }
  }

  async function rewriteResponsesPayload (payload, { target, headers, signal } = {}) {
    if (!shouldBridgeTarget({ target, headers })) {
      return { payload, bridged: 0, cacheHits: 0 }
    }
    const input = payload?.input
    if (!Array.isArray(input) || !input.length) {
      return { payload, bridged: 0, cacheHits: 0 }
    }
    let hasImage = false
    for (const item of input) {
      if (Array.isArray(item?.content) && item.content.some(isImagePart)) { hasImage = true; break }
      if (Array.isArray(item?.output) && item.output.some(isImagePart)) { hasImage = true; break }
    }
    if (!hasImage) return { payload, bridged: 0, cacheHits: 0 }

    const toolAvailable = Boolean(
      config.enableTool &&
      Array.isArray(payload.tools) &&
      payload.tools.some((t) => (t?.function?.name || t?.name) === INSPECT_IMAGE_TOOL)
    )
    const skipModel = String(target?.model?.alias || target?.upstreamModel || payload?.model || '')
    const jobs = []
    const jobByKey = new Map()
    const refs = [] // { itemIdx, field: 'content'|'output', partIdx, jobKey, imageId }

    for (let ii = 0; ii < input.length; ii++) {
      const item = input[ii]
      for (const field of ['content', 'output']) {
        const arr = item?.[field]
        if (!Array.isArray(arr)) continue
        const ctxText = extractTextFromParts(arr)
        const detail = (!config.primaryFastModel && config.primaryDeepModel)
          ? 'deep'
          : (shouldAutoDeep(ctxText, config) ? 'deep' : 'fast')
        const ctxHash = sha256Hex(ctxText).slice(0, 16)
        for (let pi = 0; pi < arr.length; pi++) {
          const imageUrl = extractImageUrlFromPart(arr[pi])
          if (!imageUrl) continue
          const { id: imageId, hash: imgHash } = rememberImage(imageUrl)
          const jobKey = `${imgHash}|${detail}|${ctxHash}`
          refs.push({ itemIdx: ii, field, partIdx: pi, jobKey, imageId, detail })
          if (!jobByKey.has(jobKey)) {
            const job = { jobKey, imageId, imageUrl, contextText: ctxText, detail, result: null }
            jobByKey.set(jobKey, job)
            jobs.push(job)
          }
        }
      }
    }

    let cacheHits = 0
    await runWithConcurrency(jobs, config.maxConcurrency || 3, async (job) => {
      const r = await describeImage({
        imageUrl: job.imageUrl,
        imageId: job.imageId,
        contextText: job.contextText,
        detail: job.detail,
        skipModel,
        signal,
      })
      if (r.cached) cacheHits += 1
      job.result = r
    })

    const nextInput = input.map((item) => {
      if (!item || typeof item !== 'object') return item
      const copy = { ...item }
      if (Array.isArray(item.content)) copy.content = item.content.slice()
      if (Array.isArray(item.output)) copy.output = item.output.slice()
      return copy
    })
    for (const ref of refs) {
      const r = jobByKey.get(ref.jobKey)?.result
      const replacement = formatBridgeBlock({
        imageId: ref.imageId,
        model: r?.model || '',
        text: r?.text || '',
        detail: ref.detail,
        error: r?.ok ? '' : (r?.error || '解析失败'),
        includeToolHint: Boolean(toolAvailable && r?.ok),
      })
      nextInput[ref.itemIdx][ref.field][ref.partIdx] = { type: 'input_text', text: replacement }
    }

    stats.bridgedRequests += 1
    stats.bridgedImages += refs.length
    return {
      payload: { ...payload, input: nextInput },
      bridged: refs.length,
      cacheHits,
    }
  }

  function buildInspectTool () {
    return {
      name: INSPECT_IMAGE_TOOL,
      description: 'Ask a follow-up question to the configured Vision Bridge multimodal model about a previously bridged image (by image_id) or a local image file (by file_path). Read-only.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          image_id: {
            type: 'string',
            description: 'Cached image ID shown in a previous vision bridge block (e.g. img_a1b2c3d4e5f6).',
          },
          file_path: {
            type: 'string',
            description: 'Absolute path to a local image file (.png, .jpg, .jpeg, .webp, .gif, .bmp) when not already cached.',
          },
          question: {
            type: 'string',
            description: 'Specific question about the image (e.g. exact OCR text, error message, code lines, coordinates, UI state).',
          },
          detail: {
            type: 'string',
            enum: ['deep', 'fast'],
            description: 'Read depth: "deep" (default, high-precision slow VLM) for OCR/details, or "fast" (coarse quick VLM) for overview.',
          },
        },
        required: ['question'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            imageId: { type: 'string' },
            model: { type: 'string' },
            answer: { type: 'string' },
          },
          required: ['ok', 'imageId', 'model', 'answer'],
        },
        render: (_args, val) => [{ type: 'text', text: String(val?.answer || '') }],
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `视觉追问：${String(args?.question || '').slice(0, 60)}`,
        kind: 'read',
        content: [{ type: 'text', text: args?.image_id ? `图片 ID: ${args.image_id}` : (args?.file_path ? `文件: ${args.file_path}` : '') }],
      }),
      presentResult: (_args, result) => ({
        card: 'generic',
        title: '视觉桥接 · 解析结果',
        content: result?.content || [],
      }),
      async execute (args, exec) {
        if (!config.enabled || config.active === false || !config.enableTool) {
          throw new Error('视觉桥接追问工具当前未启用或已暂停。')
        }
        const question = String(args?.question || '').trim()
        if (!question) throw new Error('question 不能为空。')
        const rawId = String(args?.image_id || '').trim()
        const rawPath = String(args?.file_path || '').trim()
        let imageUrl = ''
        let imageId = ''

        if (rawId) {
          const hit = imageStore.get(rawId)
          if (!hit) {
            return {
              ok: false,
              imageId: rawId,
              model: '',
              answer: `未在当前内存缓存中找到图片 ${rawId}（可能已过期或宿主已重启），请提供 file_path 或重新发送图片。`,
            }
          }
          imageUrl = hit.url
          imageId = hit.id
        } else if (rawPath) {
          const full = resolve(rawPath)
          const ext = extname(full).toLowerCase()
          const mime = MIME_BY_EXT[ext]
          if (!mime) {
            return { ok: false, imageId: '', model: '', answer: `不支持的图片格式：${ext || '(无扩展名)'}（仅支持 png/jpg/jpeg/webp/gif/bmp）。` }
          }
          let st
          try {
            st = await stat(full)
          } catch (e) {
            return { ok: false, imageId: '', model: '', answer: `读取图片文件信息失败：${String(e?.message || e)}` }
          }
          if (!st.isFile()) {
            return { ok: false, imageId: '', model: '', answer: '指定路径不是普通图片文件。' }
          }
          if (st.size > MAX_LOCAL_FILE_BYTES) {
            return { ok: false, imageId: '', model: '', answer: `图片文件过大（${Math.round(st.size / 1048576)}MB > 12MB 上限）。` }
          }
          let buf
          try {
            buf = await readFile(full)
          } catch (e) {
            return { ok: false, imageId: '', model: '', answer: `读取图片文件失败：${String(e?.message || e)}` }
          }
          if (buf.length > MAX_LOCAL_FILE_BYTES) {
            return { ok: false, imageId: '', model: '', answer: `图片文件过大（${Math.round(buf.length / 1048576)}MB > 12MB 上限）。` }
          }
          imageUrl = `data:${mime};base64,${buf.toString('base64')}`
          imageId = rememberImage(imageUrl).id
        } else {
          return { ok: false, imageId: '', model: '', answer: '请至少提供 image_id 或 file_path。' }
        }

        stats.toolCalls += 1
        const detail = args?.detail === 'fast' ? 'fast' : 'deep'
        const r = await describeImage({
          imageUrl,
          imageId,
          question,
          detail,
          bypassCache: true,
          signal: exec?.signal,
        })
        if (!r.ok) {
          return { ok: false, imageId, model: '', answer: `视觉模型调用失败：${r.error}` }
        }
        return { ok: true, imageId, model: r.model, answer: r.text }
      },
    }
  }

  function mountRuntime (targetCtx) {
    if (toolMounted || disposed || !config.enabled || config.active === false || !config.enableTool) return
    const keep = (d) => { if (d) mountedDisposers.push(d) }
    keep(targetCtx.tools.register(buildInspectTool()))
    keep(targetCtx.systemPrompt.section({
      name: PROMPT_SECTION_NAME,
      order: 525,
      interpolate: false,
      text: () => {
        if (!config.enabled || config.active === false || !config.enableTool) return ''
        return `When a message includes a [视觉桥接 · 图片 img_... · 粗读/细读] block and you need finer visual detail, exact OCR, or answers about a local image file, call ${INSPECT_IMAGE_TOOL} with image_id (or file_path), question, and detail="deep" (default).`
      },
    }))
    toolMounted = true
  }

  function unmountRuntime () {
    disposeList(mountedDisposers)
    toolMounted = false
  }

  function syncRuntime () {
    if (disposed || !config.enabled || config.active === false || !config.enableTool) {
      unmountRuntime()
      return
    }
    if (rtCtx && !toolMounted) {
      try { mountRuntime(rtCtx) } catch { unmountRuntime() }
    }
  }

  function attachHost (ctx) {
    if (!ctx || typeof ctx.inject !== 'function') return
    void ensureLoaded().catch(() => {})
    try {
      ctx.inject(['tools', 'systemPrompt'], (injectedCtx) => {
        rtCtx = injectedCtx
        syncRuntime()
        try {
          injectedCtx.effect?.(() => () => {
            unmountRuntime()
            if (rtCtx === injectedCtx) rtCtx = null
          }, 'dsh-model-providers: vision-bridge-runtime')
        } catch { /* ignore */ }
      })
    } catch { /* 宿主不支持相关服务时降级为纯网关第一层桥接 */ }
  }

  async function testModel ({ model = '', detail = '', signal } = {}) {
    await ensureLoaded()
    const level = detail === 'deep' ? 'deep' : 'fast'
    const fallbackPick = level === 'deep'
      ? (config.primaryDeepModel || config.primaryFastModel || config.fallbackModel)
      : (config.primaryFastModel || config.primaryDeepModel || config.fallbackModel)
    const targetModel = String(model || fallbackPick || '').trim()
    if (!targetModel) {
      return { ok: false, model: '', detail: level, ms: 0, answer: '', error: '请先选择或填写要测试的多模态视觉模型。' }
    }
    const t0 = Date.now()
    const r = await describeImage({
      imageUrl: TEST_PNG_DATA_URL,
      imageId: 'img_selftest',
      question: 'Please reply with "OK" and identify the single solid color of this 32x32 image.',
      detail: level,
      overrideModel: targetModel,
      bypassCache: true,
      signal,
    })
    return {
      ok: r.ok,
      model: targetModel,
      detail: level,
      ms: Date.now() - t0,
      answer: r.text,
      error: r.error,
    }
  }

  async function testEngine ({ engine = '', detail = 'fast', signal } = {}) {
    await ensureLoaded()
    const id = String(engine || '').trim()
    const def = VISION_ENGINE_MAP[id]
    if (!def) {
      return { ok: false, engine: id, detail, ms: 0, answer: '', error: `未知的识图引擎：${id || '(空)'}` }
    }
    if (id === 'tesseract') await engines.probeTesseract(true).catch(() => {})
    const level = detail === 'deep' ? 'deep' : 'fast'
    const t0 = Date.now()
    try {
      const out = await engines.runEngine(id, {
        imageUrl: TEST_PNG_DATA_URL,
        prompt: 'Please reply with "OK" and identify the single solid color of this 32x32 image.',
        sysPrompt: FAST_SYSTEM_PROMPT,
        detail: level,
        maxTokens: 256,
        timeoutMs: Math.min(config.timeoutMs || 30000, 30000),
        config,
        signal,
      })
      modelCooldowns.delete(`engine:${id}`)
      const answer = out.emptyText
        ? '引擎连通正常（纯色测试图无文字）'
        : out.text
      return { ok: true, engine: id, label: def.label, kind: out.kind, detail: level, ms: Date.now() - t0, answer, emptyText: Boolean(out.emptyText), error: '' }
    } catch (e) {
      return { ok: false, engine: id, label: def.label, kind: def.kind, detail: level, ms: Date.now() - t0, answer: '', error: String(e?.message || e) }
    }
  }

  async function dispose () {
    disposed = true
    unmountRuntime()
    await flushCache()
  }

  return {
    ensureLoaded,
    getConfig,
    getStatus,
    updateConfig,
    upsertPreset,
    deletePreset,
    clearCache,
    isEnabled,
    shouldExposeImageToDsh,
    shouldBridgeTarget,
    describeImage,
    rewriteChatPayload,
    rewriteResponsesPayload,
    buildInspectTool,
    attachHost,
    testModel,
    testEngine,
    dispose,
  }
}
