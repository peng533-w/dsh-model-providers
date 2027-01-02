// core/gateway-usage.js — 本机网关轻量 Token 用量旁路采集与防抖持久化
//
// 仅做无侵入旁路提取与批量原子写盘，不阻塞流式输出、不影响正常转发：
//   · extractUsageFromObject：兼容 OpenAI Chat / Responses / Anthropic 三种 usage 字段格式；
//   · createUsageTap：对 SSE 流采用快速字符串短路（不含 "usage" 的分片零 JSON.parse）；
//   · createGatewayUsageRecorder：内存 pending + flushing 双缓冲确保刷盘瞬间零丢失，
//     按防抖周期以跨进程文件锁原子合并写入 stats.json，并保留最近 N 天 / M 条记录。

import { join } from 'node:path'
import { withFileLock, readJsonSafe, writeJsonAtomic } from './store.js'
import { normalizeUsageProvider } from './insights.js'

const DAY_MS = 86400000
const STREAM_TAIL_CAP = 32 * 1024
const JSON_FALLBACK_TAIL = 16 * 1024

function toInt (v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

function normalizeUsageBlock (u) {
  if (!u || typeof u !== 'object') return null
  const hasPromptTokens = u.prompt_tokens !== undefined && u.prompt_tokens !== null
  const hasInputTokens = u.input_tokens !== undefined && u.input_tokens !== null
  const cacheRead = toInt(
    u.prompt_tokens_details?.cached_tokens ??
    u.input_tokens_details?.cached_tokens ??
    u.cache_read_input_tokens ??
    u.cached_tokens ??
    u.prompt_cache_hit_tokens
  )
  const cacheWrite = toInt(
    u.cache_creation_input_tokens ??
    u.prompt_tokens_details?.cache_write_tokens ??
    u.input_tokens_details?.cache_write_tokens
  )
  const isAnthropicShape = !hasPromptTokens && hasInputTokens && (
    u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined
  )
  const rawInput = hasPromptTokens ? toInt(u.prompt_tokens) : toInt(u.input_tokens)
  const prompt = isAnthropicShape ? (rawInput + cacheRead + cacheWrite) : Math.max(rawInput, cacheRead + cacheWrite)
  const output = toInt(u.completion_tokens ?? u.output_tokens)
  if (prompt === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return null
  return {
    prompt,
    cached: Math.min(prompt, cacheRead),
    cacheWrite: Math.min(Math.max(0, prompt - Math.min(prompt, cacheRead)), cacheWrite),
    output,
  }
}

export function extractUsageFromObject (obj) {
  if (!obj || typeof obj !== 'object') return null
  return normalizeUsageBlock(obj.usage) ||
    normalizeUsageBlock(obj.response?.usage) ||
    normalizeUsageBlock(obj.message?.usage) ||
    null
}

function mergeUsage (prev, next) {
  if (!next) return prev
  if (!prev) return { ...next }
  const prompt = Math.max(prev.prompt, next.prompt)
  const cached = Math.min(prompt, Math.max(prev.cached, next.cached))
  const cacheWrite = Math.min(Math.max(0, prompt - cached), Math.max(prev.cacheWrite, next.cacheWrite))
  const output = Math.max(prev.output, next.output)
  return { prompt, cached, cacheWrite, output }
}

export function createUsageTap ({ isStream = false, maxJsonBytes = 524288 } = {}) {
  const decoder = isStream ? new TextDecoder('utf-8') : null
  let buf = ''
  let jsonChunks = []
  let jsonBytes = 0
  let jsonOverflow = false
  let jsonTail = ''
  let usage = null
  let finished = false

  function consumeLine (line) {
    const t = line.trim()
    if (!t.startsWith('data:')) return
    const data = t.slice(5).trim()
    if (!data || data === '[DONE]' || !data.includes('usage')) return
    try {
      const obj = JSON.parse(data)
      usage = mergeUsage(usage, extractUsageFromObject(obj))
    } catch { /* ignore partial or non-JSON line */ }
  }

  function pushStreamText (text) {
    if (!text) return
    // 快速短路：绝大多数流式内容分片不含 usage，直接跳过分行与 JSON.parse
    if (!buf && !text.includes('usage')) {
      const lastNl = text.lastIndexOf('\n')
      if (lastNl >= 0) {
        const tail = text.slice(lastNl + 1)
        buf = tail.length > STREAM_TAIL_CAP ? tail.slice(-STREAM_TAIL_CAP) : tail
      } else {
        buf = text.length > STREAM_TAIL_CAP ? text.slice(-STREAM_TAIL_CAP) : text
      }
      return
    }
    buf += text
    const lines = buf.split(/\r?\n/)
    buf = lines.pop() || ''
    if (buf.length > STREAM_TAIL_CAP) buf = buf.slice(-STREAM_TAIL_CAP)
    for (const line of lines) {
      if (line.includes('usage')) consumeLine(line)
    }
  }

  function push (chunk) {
    if (finished || chunk == null) return
    if (isStream) {
      const text = typeof chunk === 'string'
        ? chunk
        : decoder.decode(chunk, { stream: true })
      pushStreamText(text)
      return
    }
    const b = Buffer.isBuffer(chunk) ? chunk : (typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))
    if (!b.length) return
    jsonBytes += b.length
    if (!jsonOverflow && jsonBytes <= maxJsonBytes) {
      jsonChunks.push(b)
    } else {
      jsonOverflow = true
      jsonChunks = []
      const s = b.toString('utf8')
      jsonTail = (jsonTail + s).slice(-JSON_FALLBACK_TAIL)
    }
  }

  function observeObject (obj) {
    if (!obj || typeof obj !== 'object') return
    usage = mergeUsage(usage, extractUsageFromObject(obj))
  }

  function finish () {
    if (finished) return usage
    finished = true
    if (isStream) {
      const tail = decoder.decode()
      if (tail) pushStreamText(tail)
      if (buf && buf.includes('usage')) consumeLine(buf)
      buf = ''
      return usage
    }
    if (!jsonOverflow && jsonChunks.length) {
      const text = Buffer.concat(jsonChunks).toString('utf8').trim()
      jsonChunks = []
      if (text && text.includes('usage')) {
        try {
          if (text.startsWith('{')) {
            usage = mergeUsage(usage, extractUsageFromObject(JSON.parse(text)))
          } else {
            for (const line of text.split(/\r?\n/)) {
              if (line.includes('usage')) consumeLine(line)
            }
          }
        } catch { /* ignore malformed body */ }
      }
    } else if (jsonOverflow && jsonTail && jsonTail.includes('usage')) {
      for (const line of jsonTail.split(/\r?\n/)) {
        if (line.includes('usage')) consumeLine(line)
      }
      jsonTail = ''
    }
    return usage
  }

  return { push, observeObject, finish }
}

export function createGatewayUsageRecorder ({
  modelHome,
  flushDelayMs = 2000,
  maxRecs = 8000,
  retentionDays = 90,
} = {}) {
  const statsPath = modelHome ? join(modelHome, 'stats.json') : ''
  let pending = []
  let flushing = []
  let flushTimer = null
  let activeFlush = null
  let disposed = false

  function stripClone (rec) {
    return { ...rec }
  }

  function scheduleFlush () {
    if (disposed || !statsPath || flushTimer) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      void flush()
    }, flushDelayMs)
    flushTimer.unref?.()
  }

  function record ({ provider, model, usage, latencyMs = 0, failed = false, via = 'gateway', at = Date.now() } = {}) {
    if (!statsPath) return null
    const norm = normalizeUsageBlock(usage) || (
      usage && typeof usage === 'object' && ('prompt' in usage || 'output' in usage)
        ? (() => {
            const p = toInt(usage.prompt)
            const c = Math.min(p, toInt(usage.cached))
            const cw = Math.min(Math.max(0, p - c), toInt(usage.cacheWrite))
            const o = toInt(usage.output)
            return (p === 0 && o === 0 && c === 0 && cw === 0) ? null : { prompt: p, cached: c, cacheWrite: cw, output: o }
          })()
        : null
    )
    if (!norm && !failed) return null
    const rec = {
      t: Number.isFinite(Number(at)) && Number(at) > 0 ? Math.round(Number(at)) : Date.now(),
      p: normalizeUsageProvider(provider),
      m: String(model || ''),
      i: norm ? norm.prompt : 0,
      o: norm ? norm.output : 0,
      c: norm ? norm.cached : 0,
      ...(norm && norm.cacheWrite > 0 ? { cw: norm.cacheWrite } : {}),
      l: Math.max(0, Math.round(Number(latencyMs) || 0)),
      f: !!failed,
      k: String(via || 'gateway'),
    }
    pending.push(rec)
    if (pending.length > maxRecs) pending.splice(0, pending.length - maxRecs)
    scheduleFlush()
    return rec
  }

  function getPendingRecs () {
    if (!flushing.length && !pending.length) return []
    return [...flushing.map(stripClone), ...pending.map(stripClone)]
  }

  async function flush () {
    if (!statsPath) return
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
    if (activeFlush) {
      await activeFlush
      if (!pending.length) return
    }
    if (!pending.length) return
    const batch = pending
    pending = []
    flushing = batch
    const run = withFileLock(modelHome, async () => {
      const existing = await readJsonSafe(statsPath, { version: 1, recs: [] })
      const prevRecs = Array.isArray(existing?.recs) ? existing.recs : []
      const cutoff = Date.now() - retentionDays * DAY_MS
      let merged = prevRecs.concat(batch).filter((r) => r && typeof r === 'object' && (Number(r.t) || 0) >= cutoff)
      if (merged.length > maxRecs) merged = merged.slice(-maxRecs)
      await writeJsonAtomic(statsPath, {
        version: 1,
        updatedAt: new Date().toISOString(),
        recs: merged,
      }, { keepBak: false })
    }).catch(() => {
      const retryBatch = batch.length > 500 ? batch.slice(-500) : batch
      pending = retryBatch.concat(pending)
      if (pending.length > maxRecs) pending.splice(0, pending.length - maxRecs)
    }).finally(() => {
      flushing = []
      if (activeFlush === run) activeFlush = null
    })
    activeFlush = run
    await run
  }

  async function dispose () {
    disposed = true
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
    await flush()
  }

  return { record, getPendingRecs, flush, dispose }
}
