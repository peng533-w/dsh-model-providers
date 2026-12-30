// core/anthropic-messages.js — 原生 Anthropic /v1/messages 协议桥 + 显式 cache_control 断点
//
// 纯函数转换层，零外部依赖：
//   · injectAnthropicCacheBreakpoints() — 在 tools / system / 历史消息上注入最多 4 个 ephemeral 断点；
//   · injectOpenAICacheBreakpoints()    — 对兼容 cache_control 的 OpenAI 协议服务商注入最多 2 个断点；
//   · anthropicToOpenAIChat()           — Anthropic /v1/messages 请求 → OpenAI Chat Completions 请求；
//   · openAIChatToAnthropicJson()       — OpenAI chat.completion JSON → Anthropic message JSON；
//   · createOpenAIToAnthropicSseTranslator() — OpenAI SSE chunk → Anthropic 标准 SSE 事件帧。
import { randomUUID } from 'node:crypto'

export const CACHE_CONTROL_COMPAT_PROVIDERS = new Set([
  'openrouter', 'dashscope', 'mimo', 'longcat', 'zhipu', 'minimax',
])

const EPHEMERAL = Object.freeze({ type: 'ephemeral' })

function isObj (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function countExistingBreakpoints (body) {
  let n = 0
  if (Array.isArray(body?.tools)) {
    for (const t of body.tools) if (isObj(t) && t.cache_control) n += 1
  }
  if (Array.isArray(body?.system)) {
    for (const s of body.system) if (isObj(s) && s.cache_control) n += 1
  }
  if (Array.isArray(body?.messages)) {
    for (const m of body.messages) {
      if (Array.isArray(m?.content)) {
        for (const c of m.content) if (isObj(c) && c.cache_control) n += 1
      }
    }
  }
  return n
}

export function injectAnthropicCacheBreakpoints (payload, { maxBreakpoints = 4 } = {}) {
  if (!isObj(payload)) return { payload, injectedCount: 0 }
  const cap = Math.max(0, Math.min(4, Math.floor(Number(maxBreakpoints) || 4)))
  let used = countExistingBreakpoints(payload)
  if (used >= cap) return { payload, injectedCount: 0 }

  const next = { ...payload }
  let injected = 0

  // 1) tools 末尾
  if (used < cap && Array.isArray(next.tools) && next.tools.length > 0) {
    const tools = next.tools.map((t) => (isObj(t) ? { ...t } : t))
    const last = tools[tools.length - 1]
    if (isObj(last) && !last.cache_control) {
      last.cache_control = { ...EPHEMERAL }
      next.tools = tools
      used += 1
      injected += 1
    }
  }

  // 2) system 末尾
  if (used < cap && next.system !== undefined) {
    if (typeof next.system === 'string' && next.system.length >= 256) {
      next.system = [{ type: 'text', text: next.system, cache_control: { ...EPHEMERAL } }]
      used += 1
      injected += 1
    } else if (Array.isArray(next.system) && next.system.length > 0) {
      const sysArr = next.system.map((s) => (isObj(s) ? { ...s } : s))
      const last = sysArr[sysArr.length - 1]
      if (isObj(last) && !last.cache_control) {
        last.cache_control = { ...EPHEMERAL }
        next.system = sysArr
        used += 1
        injected += 1
      }
    }
  }

  // 3) 倒数第 2 条与倒数第 3 条消息末尾（锁定多轮历史前缀）
  if (used < cap && Array.isArray(next.messages) && next.messages.length >= 2) {
    const msgs = next.messages.map((m) => (isObj(m) ? { ...m } : m))
    const idxs = [msgs.length - 2, msgs.length - 3].filter((i) => i >= 0)
    for (const idx of idxs) {
      if (used >= cap) break
      const m = msgs[idx]
      if (!isObj(m)) continue
      if (typeof m.content === 'string' && m.content.length > 0) {
        m.content = [{ type: 'text', text: m.content, cache_control: { ...EPHEMERAL } }]
        used += 1
        injected += 1
      } else if (Array.isArray(m.content) && m.content.length > 0) {
        const blocks = m.content.map((b) => (isObj(b) ? { ...b } : b))
        const last = blocks[blocks.length - 1]
        if (isObj(last) && !last.cache_control) {
          last.cache_control = { ...EPHEMERAL }
          m.content = blocks
          used += 1
          injected += 1
        }
      }
    }
    if (injected > 0) next.messages = msgs
  }

  return { payload: injected > 0 ? next : payload, injectedCount: injected }
}

export function injectOpenAICacheBreakpoints (chatPayload, providerName) {
  if (!isObj(chatPayload)) return { payload: chatPayload, injectedCount: 0 }
  const pName = String(providerName || '').toLowerCase().replace(/^dsh-model-/i, '')
  if (!CACHE_CONTROL_COMPAT_PROVIDERS.has(pName)) return { payload: chatPayload, injectedCount: 0 }
  if (!Array.isArray(chatPayload.messages) || !chatPayload.messages.length) return { payload: chatPayload, injectedCount: 0 }

  const msgs = chatPayload.messages.map((m) => (isObj(m) ? { ...m } : m))
  let injected = 0
  const maxBp = 2

  // 1) 首条足够长的 system 消息
  const sysIdx = msgs.findIndex((m) => isObj(m) && (m.role === 'system' || m.role === 'developer'))
  if (sysIdx >= 0 && injected < maxBp) {
    const m = msgs[sysIdx]
    if (typeof m.content === 'string' && m.content.length >= 512) {
      m.content = [{ type: 'text', text: m.content, cache_control: { ...EPHEMERAL } }]
      injected += 1
    }
  }

  // 2) 倒数第 2 条历史消息
  const prevIdx = msgs.length - 2
  if (prevIdx >= 0 && prevIdx !== sysIdx && injected < maxBp) {
    const m = msgs[prevIdx]
    if (isObj(m) && m.role !== 'tool') {
      if (typeof m.content === 'string' && m.content.length > 0) {
        m.content = [{ type: 'text', text: m.content, cache_control: { ...EPHEMERAL } }]
        injected += 1
      } else if (Array.isArray(m.content) && m.content.length > 0) {
        const blocks = m.content.map((b) => (isObj(b) ? { ...b } : b))
        const last = blocks[blocks.length - 1]
        if (isObj(last) && !last.cache_control) {
          last.cache_control = { ...EPHEMERAL }
          m.content = blocks
          injected += 1
        }
      }
    }
  }

  if (!injected) return { payload: chatPayload, injectedCount: 0 }
  return { payload: { ...chatPayload, messages: msgs }, injectedCount: injected }
}

function textFromBlocks (content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((b) => isObj(b) && b.type === 'text').map((b) => String(b.text || '')).join('')
}

export function anthropicToOpenAIChat (anthBody = {}) {
  const b = isObj(anthBody) ? anthBody : {}
  const messages = []

  if (typeof b.system === 'string' && b.system) {
    messages.push({ role: 'system', content: b.system })
  } else if (Array.isArray(b.system) && b.system.length) {
    const sysText = textFromBlocks(b.system)
    if (sysText) messages.push({ role: 'system', content: sysText })
  }

  for (const m of (Array.isArray(b.messages) ? b.messages : [])) {
    if (!isObj(m)) continue
    const role = m.role === 'assistant' ? 'assistant' : 'user'
    if (typeof m.content === 'string') {
      messages.push({ role, content: m.content })
      continue
    }
    const blocks = Array.isArray(m.content) ? m.content : []
    if (role === 'assistant') {
      const textParts = []
      const toolCalls = []
      let reasoning = ''
      for (const blk of blocks) {
        if (!isObj(blk)) continue
        if (blk.type === 'text') textParts.push(String(blk.text || ''))
        else if (blk.type === 'thinking') reasoning += String(blk.thinking || '')
        else if (blk.type === 'tool_use') {
          toolCalls.push({
            id: String(blk.id || `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`),
            type: 'function',
            function: {
              name: String(blk.name || ''),
              arguments: typeof blk.input === 'string' ? blk.input : JSON.stringify(blk.input || {}),
            },
          })
        }
      }
      const msg = { role: 'assistant', content: textParts.join('') || (toolCalls.length ? null : '') }
      if (reasoning) msg.reasoning_content = reasoning
      if (toolCalls.length) msg.tool_calls = toolCalls
      messages.push(msg)
    } else {
      const contentParts = []
      const toolMsgs = []
      for (const blk of blocks) {
        if (!isObj(blk)) continue
        if (blk.type === 'tool_result') {
          const outText = typeof blk.content === 'string' ? blk.content : textFromBlocks(blk.content)
          toolMsgs.push({
            role: 'tool',
            tool_call_id: String(blk.tool_use_id || ''),
            content: outText,
          })
        } else if (blk.type === 'text') {
          contentParts.push({ type: 'text', text: String(blk.text || '') })
        } else if (blk.type === 'image' && isObj(blk.source)) {
          const src = blk.source
          const url = src.type === 'base64'
            ? `data:${src.media_type || 'image/png'};base64,${src.data || ''}`
            : String(src.url || '')
          if (url) contentParts.push({ type: 'image_url', image_url: { url } })
        }
      }
      for (const tm of toolMsgs) messages.push(tm)
      if (contentParts.length) {
        const allText = contentParts.every((p) => p.type === 'text')
        messages.push({ role: 'user', content: allText ? contentParts.map((p) => p.text).join('') : contentParts })
      }
    }
  }

  const out = {
    model: String(b.model || ''),
    messages,
    stream: b.stream === true,
  }
  if (typeof b.max_tokens === 'number' && Number.isFinite(b.max_tokens)) out.max_tokens = b.max_tokens
  if (typeof b.temperature === 'number' && Number.isFinite(b.temperature)) out.temperature = b.temperature
  if (typeof b.top_p === 'number' && Number.isFinite(b.top_p)) out.top_p = b.top_p
  if (Array.isArray(b.stop_sequences) && b.stop_sequences.length) out.stop = b.stop_sequences
  if (Array.isArray(b.tools) && b.tools.length) {
    out.tools = b.tools.filter(isObj).map((t) => ({
      type: 'function',
      function: {
        name: String(t.name || ''),
        description: String(t.description || ''),
        parameters: isObj(t.input_schema) ? t.input_schema : { type: 'object', properties: {} },
      },
    }))
  }
  if (isObj(b.tool_choice)) {
    if (b.tool_choice.type === 'auto') out.tool_choice = 'auto'
    else if (b.tool_choice.type === 'any') out.tool_choice = 'required'
    else if (b.tool_choice.type === 'tool' && b.tool_choice.name) {
      out.tool_choice = { type: 'function', function: { name: String(b.tool_choice.name) } }
    }
  }
  if (isObj(b.thinking) && b.thinking.type === 'enabled') {
    out.reasoning_effort = 'medium'
  }
  return out
}

function mapStopReason (finishReason) {
  if (finishReason === 'tool_calls' || finishReason === 'function_call') return 'tool_use'
  if (finishReason === 'length') return 'max_tokens'
  return 'end_turn'
}

function mapUsage (u) {
  if (!isObj(u)) return { input_tokens: 0, output_tokens: 0 }
  const out = {
    input_tokens: Math.max(0, Math.round(Number(u.prompt_tokens) || 0)),
    output_tokens: Math.max(0, Math.round(Number(u.completion_tokens) || 0)),
  }
  const cached = Number(u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? 0)
  if (Number.isFinite(cached) && cached > 0) out.cache_read_input_tokens = Math.round(cached)
  return out
}

export function openAIChatToAnthropicJson (chatResp = {}, requestedModel = '') {
  const c0 = Array.isArray(chatResp?.choices) ? chatResp.choices[0] : null
  const msg = isObj(c0?.message) ? c0.message : {}
  const content = []
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    content.push({ type: 'thinking', thinking: msg.reasoning_content })
  }
  if (typeof msg.content === 'string' && msg.content) {
    content.push({ type: 'text', text: msg.content })
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!isObj(tc)) continue
      const fn = isObj(tc.function) ? tc.function : {}
      let input = {}
      if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
        try { input = JSON.parse(fn.arguments) } catch { input = { raw: fn.arguments } }
      } else if (isObj(fn.arguments)) {
        input = fn.arguments
      }
      content.push({
        type: 'tool_use',
        id: String(tc.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 16)}`),
        name: String(fn.name || ''),
        input,
      })
    }
  }
  return {
    id: `msg_${String(chatResp?.id || randomUUID().replace(/-/g, '').slice(0, 20)).replace(/^chatcmpl-/, '')}`,
    type: 'message',
    role: 'assistant',
    model: String(requestedModel || chatResp?.model || ''),
    content,
    stop_reason: mapStopReason(c0?.finish_reason),
    stop_sequence: null,
    usage: mapUsage(chatResp?.usage),
  }
}

export function createOpenAIToAnthropicSseTranslator (requestedModel = '') {
  const msgId = `msg_${randomUUID().replace(/-/g, '').slice(0, 20)}`
  let started = false
  let finished = false
  let nextBlockIdx = 0
  let activeKind = '' // '' | 'thinking' | 'text' | 'tool_use'
  let activeIdx = -1
  let stopReason = 'end_turn'
  let lastUsage = { input_tokens: 0, output_tokens: 0 }
  const toolIdxMap = new Map()

  const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

  function ensureStarted (out, modelName) {
    if (started) return
    started = true
    out.push(frame('message_start', {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: String(requestedModel || modelName || ''),
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }))
  }

  function closeActive (out) {
    if (activeIdx >= 0) {
      out.push(frame('content_block_stop', { type: 'content_block_stop', index: activeIdx }))
      activeIdx = -1
      activeKind = ''
    }
  }

  function pushChunk (chunk) {
    const out = []
    if (!isObj(chunk) || finished) return out
    ensureStarted(out, chunk.model)
    if (isObj(chunk.usage)) lastUsage = mapUsage(chunk.usage)
    const c0 = Array.isArray(chunk.choices) ? chunk.choices[0] : null
    if (!c0) return out
    const delta = isObj(c0.delta) ? c0.delta : {}

    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      if (activeKind !== 'thinking') {
        closeActive(out)
        activeKind = 'thinking'
        activeIdx = nextBlockIdx++
        out.push(frame('content_block_start', {
          type: 'content_block_start',
          index: activeIdx,
          content_block: { type: 'thinking', thinking: '' },
        }))
      }
      out.push(frame('content_block_delta', {
        type: 'content_block_delta',
        index: activeIdx,
        delta: { type: 'thinking_delta', thinking: delta.reasoning_content },
      }))
    }

    if (typeof delta.content === 'string' && delta.content) {
      if (activeKind !== 'text') {
        closeActive(out)
        activeKind = 'text'
        activeIdx = nextBlockIdx++
        out.push(frame('content_block_start', {
          type: 'content_block_start',
          index: activeIdx,
          content_block: { type: 'text', text: '' },
        }))
      }
      out.push(frame('content_block_delta', {
        type: 'content_block_delta',
        index: activeIdx,
        delta: { type: 'text_delta', text: delta.content },
      }))
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!isObj(tc)) continue
        const key = Number.isInteger(tc.index) ? tc.index : 0
        let blockIdx = toolIdxMap.get(key)
        const fn = isObj(tc.function) ? tc.function : {}
        if (blockIdx === undefined) {
          closeActive(out)
          activeKind = 'tool_use'
          blockIdx = nextBlockIdx++
          activeIdx = blockIdx
          toolIdxMap.set(key, blockIdx)
          out.push(frame('content_block_start', {
            type: 'content_block_start',
            index: blockIdx,
            content_block: {
              type: 'tool_use',
              id: String(tc.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 16)}`),
              name: String(fn.name || ''),
              input: {},
            },
          }))
        }
        if (typeof fn.arguments === 'string' && fn.arguments) {
          out.push(frame('content_block_delta', {
            type: 'content_block_delta',
            index: blockIdx,
            delta: { type: 'input_json_delta', partial_json: fn.arguments },
          }))
        }
      }
    }

    if (c0.finish_reason) stopReason = mapStopReason(c0.finish_reason)
    return out
  }

  function finish () {
    if (finished) return []
    finished = true
    const out = []
    ensureStarted(out, '')
    closeActive(out)
    out.push(frame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: lastUsage,
    }))
    out.push(frame('message_stop', { type: 'message_stop' }))
    return out
  }

  return { pushChunk, finish }
}
