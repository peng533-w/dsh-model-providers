// capability-probe.js — 模型能力探测（基础对话/工具调用/JSON模式/流式usage/推理/可选视觉）与持久化
import { join } from 'node:path'
import { readJsonSafe, withFileLock, writeJsonAtomic } from './store.js'

const HEALTH_FILE = 'model-health.json'
const PIXEL_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

const TOOL_UNSUPPORTED_RE = /tool|function|unsupported|not.?support/i
const JSON_MODE_UNSUPPORTED_RE = /response_format|json_object|json_schema|unsupported|not.?support/i
const STREAM_USAGE_UNSUPPORTED_RE = /stream_options|include_usage|unsupported|not.?support/i
const VISION_UNSUPPORTED_RE = /image|vision|multimodal|media|content.{0,12}array|unsupported|not.?support/i

async function postChat({ base, gatewayKey, body, fetchImpl, timeoutMs }) {
  try {
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gatewayKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    return { res, error: null }
  } catch (error) {
    return { res: null, error }
  }
}

async function readErrorText(res) {
  try {
    return await res.text()
  } catch {
    return ''
  }
}

function hasUsageInSse(sseText) {
  const lines = String(sseText || '').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const data = trimmed.slice(5).trim()
    if (!data || data === '[DONE]') continue
    try {
      const parsed = JSON.parse(data)
      if (parsed && parsed.usage !== null && parsed.usage !== undefined && typeof parsed.usage === 'object') {
        return true
      }
    } catch {
      // ignore malformed SSE chunk
    }
  }
  return false
}

export async function probeModelCapabilities({
  gatewayBaseUrl,
  gatewayKey,
  model,
  includeVision = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
} = {}) {
  const base = String(gatewayBaseUrl || '').trim().replace(/\/+$/, '')
  const capabilities = {
    chat: false,
    tools: null,
    jsonMode: null,
    streamUsage: null,
    reasoning: false,
    vision: null,
    ttftMs: null,
    verifiedAt: new Date().toISOString(),
  }

  if (!base || !model || typeof fetchImpl !== 'function') {
    return { ok: true, model, capabilities }
  }

  // 1) Base chat + ttftMs + reasoning
  {
    const t0 = Date.now()
    const { res } = await postChat({
      base,
      gatewayKey,
      fetchImpl,
      timeoutMs,
      body: {
        model,
        stream: false,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply with OK' }],
      },
    })
    if (res && res.ok) {
      capabilities.chat = true
      capabilities.ttftMs = Date.now() - t0
      const data = await res.json().catch(() => null)
      const msg = data?.choices?.[0]?.message
      capabilities.reasoning = Boolean(msg?.reasoning_content)
    } else {
      capabilities.chat = false
    }
  }

  // 2) Tools probe
  {
    const { res } = await postChat({
      base,
      gatewayKey,
      fetchImpl,
      timeoutMs,
      body: {
        model,
        stream: false,
        max_tokens: 24,
        tools: [
          {
            type: 'function',
            function: {
              name: 'dmp_ping',
              description: 'Return pong',
              parameters: {
                type: 'object',
                properties: { v: { type: 'string' } },
              },
            },
          },
        ],
        messages: [{ role: 'user', content: 'Call dmp_ping with v="1"' }],
      },
    })
    if (res) {
      if (res.ok) {
        capabilities.tools = true
      } else if (res.status === 400) {
        const errText = await readErrorText(res)
        capabilities.tools = TOOL_UNSUPPORTED_RE.test(errText) ? false : null
      } else {
        capabilities.tools = null
      }
    }
  }

  // 3) JSON mode probe
  {
    const { res } = await postChat({
      base,
      gatewayKey,
      fetchImpl,
      timeoutMs,
      body: {
        model,
        stream: false,
        max_tokens: 24,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: 'Return JSON object {"ok":true}' }],
      },
    })
    if (res) {
      if (res.ok) {
        const data = await res.json().catch(() => null)
        const content = data?.choices?.[0]?.message?.content
        if (typeof content === 'string') {
          try {
            JSON.parse(content.trim())
            capabilities.jsonMode = true
          } catch {
            capabilities.jsonMode = false
          }
        } else {
          capabilities.jsonMode = false
        }
      } else if (res.status === 400) {
        const errText = await readErrorText(res)
        capabilities.jsonMode = JSON_MODE_UNSUPPORTED_RE.test(errText) ? false : null
      } else {
        capabilities.jsonMode = null
      }
    }
  }

  // 4) Stream usage probe
  {
    const { res } = await postChat({
      base,
      gatewayKey,
      fetchImpl,
      timeoutMs,
      body: {
        model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: 8,
        messages: [{ role: 'user', content: 'Hi' }],
      },
    })
    if (res) {
      if (res.ok) {
        const sseText = await res.text().catch(() => '')
        capabilities.streamUsage = hasUsageInSse(sseText)
      } else if (res.status === 400) {
        const errText = await readErrorText(res)
        capabilities.streamUsage = STREAM_USAGE_UNSUPPORTED_RE.test(errText) ? false : null
      } else {
        capabilities.streamUsage = null
      }
    }
  }

  // 5) Optional Vision probe
  if (includeVision === true) {
    const { res } = await postChat({
      base,
      gatewayKey,
      fetchImpl,
      timeoutMs,
      body: {
        model,
        stream: false,
        max_tokens: 8,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Describe this image briefly.' },
              { type: 'image_url', image_url: { url: PIXEL_PNG_DATA_URI } },
            ],
          },
        ],
      },
    })
    if (res) {
      if (res.ok) {
        capabilities.vision = true
      } else if (res.status === 400) {
        const errText = await readErrorText(res)
        capabilities.vision = VISION_UNSUPPORTED_RE.test(errText) ? false : null
      } else {
        capabilities.vision = null
      }
    }
  }

  capabilities.verifiedAt = new Date().toISOString()
  return { ok: true, model, capabilities }
}

export async function saveModelCapabilities(modelHome, modelAlias, capabilities) {
  const filePath = join(modelHome, HEALTH_FILE)
  return withFileLock(modelHome, async () => {
    const doc = await readJsonSafe(filePath, {})
    const next = doc && typeof doc === 'object' && !Array.isArray(doc) ? { ...doc } : {}
    const prevCaps =
      next.capabilities && typeof next.capabilities === 'object' && !Array.isArray(next.capabilities)
        ? next.capabilities
        : {}
    next.capabilities = {
      ...prevCaps,
      [modelAlias]: capabilities,
    }
    await writeJsonAtomic(filePath, next)
    return { ok: true, model: modelAlias, capabilities }
  })
}
