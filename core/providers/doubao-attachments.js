// core/providers/doubao-attachments.js — 豆包工作 CDP 多模态图片/附件安全暂存与注入（stream 限流防 OOM、仅允许 data:/HTTPS）
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guardOutboundUrl } from '../net-guard.js'
import { sleepAbort } from './cdp-bridge-common.js'

export const MAX_DOUBAO_ATTACHMENTS = 4
export const MAX_DOUBAO_ATTACHMENT_BYTES = 15 * 1024 * 1024
const ALLOWED_ATTACHMENT_MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
}

function extFromFilename (name) {
  const m = String(name || '').trim().toLowerCase().match(/\.(png|jpe?g|webp|gif|pdf|txt|md|csv|json|docx|xlsx)$/)
  return m ? (m[0] === '.jpeg' ? '.jpg' : m[0]) : ''
}

export function extractDoubaoTurnAttachments (messages) {
  const list = Array.isArray(messages) ? messages : []
  let lastAssistant = -1
  for (let i = list.length - 1; i >= 0; i--) {
    if (String(list[i]?.role || '') === 'assistant') { lastAssistant = i; break }
  }
  const slice = lastAssistant < 0 ? list : list.slice(lastAssistant + 1)
  const out = []
  for (const m of slice) {
    if (String(m?.role || '') !== 'user' || !Array.isArray(m?.content)) continue
    for (const part of m.content) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'image_url' || part.type === 'input_image') {
        const url = typeof part.image_url === 'string'
          ? part.image_url.trim()
          : String(part.image_url?.url || part.url || '').trim()
        if (url) out.push({ kind: 'image', url, filename: '' })
      } else if (part.type === 'file' || part.type === 'input_file') {
        const f = part.file && typeof part.file === 'object' ? part.file : part
        const filename = String(f.filename || '').trim().slice(0, 120)
        const data = String(f.file_data || f.data || f.url || '').trim()
        if (data) out.push({ kind: 'file', url: data, filename, mime: String(f.mime_type || '').trim().toLowerCase() })
      }
      if (out.length > MAX_DOUBAO_ATTACHMENTS) {
        const err = new Error(`单轮最多支持 ${MAX_DOUBAO_ATTACHMENTS} 个图片/附件`)
        err.code = 'invalid_attachment'
        throw err
      }
    }
  }
  return out
}

async function readResponseWithByteCap (res, maxBytes, failAtt) {
  const cl = Number(res.headers?.get?.('content-length') || 0)
  if (Number.isFinite(cl) && cl > maxBytes) {
    try { await res.body?.cancel?.() } catch { /* ignore */ }
    failAtt(`远程附件声明大小超出限制（需 <= ${Math.round(maxBytes / 1024 / 1024)}MB）`)
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          failAtt(`远程附件大小超出限制（需 <= ${Math.round(maxBytes / 1024 / 1024)}MB）`)
        }
        chunks.push(Buffer.from(value))
      }
    } finally {
      try { reader.releaseLock?.() } catch { /* ignore */ }
    }
    return Buffer.concat(chunks, total)
  }
  const ab = await res.arrayBuffer()
  const buf = Buffer.from(ab)
  if (buf.length > maxBytes) failAtt(`远程附件大小超出限制（需 <= ${Math.round(maxBytes / 1024 / 1024)}MB）`)
  return buf
}

export async function stageDoubaoAttachments (descriptors, { fetchImpl = fetch, maxBytes = MAX_DOUBAO_ATTACHMENT_BYTES, allowHttp = false } = {}) {
  const list = Array.isArray(descriptors) ? descriptors : []
  if (!list.length) return { dir: '', files: [], cleanup: () => {} }
  const dir = mkdtempSync(join(tmpdir(), 'dmp-doubao-att-'))
  const cleanup = () => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
  const failAtt = (msg) => {
    cleanup()
    const err = new Error(msg)
    err.code = 'invalid_attachment'
    throw err
  }
  const files = []
  const maxBase64Len = Math.ceil(maxBytes * 1.4) + 128
  try {
    for (let i = 0; i < list.length; i++) {
      const desc = list[i] || {}
      const raw = String(desc.url || '').trim()
      if (!raw) failAtt('附件内容为空')
      if (/^file:/i.test(raw) || (/^[A-Za-z]:[\\/]/.test(raw)) || raw.startsWith('/') || raw.startsWith('\\\\')) {
        failAtt('出于安全限制，不支持直接读取本机文件路径作为附件，请使用 data: Base64 或公网 HTTPS 链接')
      }
      if (/^data:/i.test(raw)) {
        const dm = raw.match(/^data:([^;,]+);base64,([\s\S]+)$/i)
        if (!dm) failAtt('暂仅支持 base64 编码的 data: 附件')
        const mime = dm[1].trim().toLowerCase()
        const ext = ALLOWED_ATTACHMENT_MIME_EXT[mime] || extFromFilename(desc.filename)
        if (!ext) failAtt(`不支持的附件类型：${mime}`)
        const cleaned = dm[2].replace(/\s+/g, '')
        if (cleaned.length > maxBase64Len) failAtt(`附件大小超出限制（需 <= ${Math.round(maxBytes / 1024 / 1024)}MB）`)
        const buf = Buffer.from(cleaned, 'base64')
        if (!buf.length || buf.length > maxBytes) failAtt(`附件大小超出限制（需 1B ~ ${Math.round(maxBytes / 1024 / 1024)}MB）`)
        const fp = join(dir, `att_${i + 1}${ext}`)
        writeFileSync(fp, buf)
        files.push(fp)
        continue
      }
      if (/^https?:\/\//i.test(raw)) {
        if (!allowHttp && /^http:\/\//i.test(raw)) {
          // 仍先经过 SSRF 检查，给内网/回环地址保留统一安全报错文案
          const gHttp = await guardOutboundUrl(raw, { allowPrivate: false })
          if (!gHttp.ok) failAtt(`附件链接被安全策略拦截：${gHttp.message}`)
          failAtt('出于安全限制，远程附件仅允许公网 HTTPS 链接')
        }
        const g = await guardOutboundUrl(raw, { allowPrivate: false })
        if (!g.ok) failAtt(`附件链接被安全策略拦截：${g.message}`)
        const res = await fetchImpl(raw, { redirect: 'error', signal: AbortSignal.timeout(15000) })
        if (!res || !res.ok) failAtt(`下载附件失败（HTTP ${res?.status || 0}）`)
        const ct = String(res.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase()
        const ext = ALLOWED_ATTACHMENT_MIME_EXT[ct] || extFromFilename(desc.filename) || extFromFilename(new URL(raw).pathname)
        if (!ext) failAtt(`不支持的远程附件类型：${ct || 'unknown'}`)
        const buf = await readResponseWithByteCap(res, maxBytes, failAtt)
        if (!buf.length) failAtt('远程附件内容为空')
        const fp = join(dir, `att_${i + 1}${ext}`)
        writeFileSync(fp, buf)
        files.push(fp)
        continue
      }
      if (desc.kind === 'file' && desc.filename) {
        const ext = ALLOWED_ATTACHMENT_MIME_EXT[desc.mime] || extFromFilename(desc.filename)
        if (!ext) failAtt(`不支持的附件类型：${desc.mime || desc.filename}`)
        const cleaned = raw.replace(/\s+/g, '')
        if (cleaned.length > maxBase64Len || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
          failAtt(`附件 base64 数据无效或超出限制（需 <= ${Math.round(maxBytes / 1024 / 1024)}MB）`)
        }
        const buf = Buffer.from(cleaned, 'base64')
        if (!buf.length || buf.length > maxBytes) failAtt(`附件大小超出限制（需 1B ~ ${Math.round(maxBytes / 1024 / 1024)}MB）`)
        const fp = join(dir, `att_${i + 1}${ext}`)
        writeFileSync(fp, buf)
        files.push(fp)
        continue
      }
      failAtt('出于安全限制，不支持直接读取本机文件路径作为附件，请使用 data: Base64 或公网 HTTPS 链接')
    }
    return { dir, files, cleanup }
  } catch (e) {
    cleanup()
    throw e
  }
}

export async function uploadFilesOnDoubaoCdp (cdp, filePaths, { signal, log = () => {} } = {}) {
  const list = Array.isArray(filePaths) ? filePaths.filter(Boolean) : []
  if (!list.length) return { ok: true, count: 0 }
  await cdp.send('DOM.enable', {}, 3000).catch(() => {})
  const findInputObjectId = async () => {
    const r = await cdp.send('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="chat_input"] input[type="file"], [data-testid="chat_input_input"] input[type="file"], input[type="file"][accept*="image"], input[type="file"]')`,
      returnByValue: false,
    }, 4000).catch(() => null)
    return r?.result?.result?.objectId || ''
  }
  let objectId = await findInputObjectId()
  if (!objectId) {
    await cdp.evaluate(`(() => {
      const btn = document.querySelector('[data-testid*="upload" i], [data-testid*="attach" i], [aria-label*="上传"], [aria-label*="附件"]')
      if (btn && typeof btn.click === 'function') btn.click()
      return !!btn
    })()`).catch(() => false)
    await sleepAbort(250, signal)
    objectId = await findInputObjectId()
  }
  if (!objectId) return { ok: false, reason: 'file_input_not_found' }
  await cdp.send('DOM.setFileInputFiles', { files: list, objectId }, 8000)
  log(`[doubao-cdp] 已通过 DOM.setFileInputFiles 注入 ${list.length} 个附件`)
  const deadline = Date.now() + 25000
  while (Date.now() < deadline) {
    if (!(await sleepAbort(250, signal))) return { ok: false, reason: 'aborted' }
    const uploading = await cdp.evaluate(`!!document.querySelector('[data-testid="chat_input"] [aria-busy="true"], [data-testid="chat_input"] [class*="uploading" i]')`).catch(() => false)
    if (!uploading) return { ok: true, count: list.length }
  }
  return { ok: true, count: list.length, timedOutWaitingUpload: true }
}
