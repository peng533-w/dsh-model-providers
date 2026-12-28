// core/responses-adapter.js — OpenAI Responses API (/v1/responses) ⇄ Chat Completions (/v1/chat/completions) 轻量适配层
//
// 用途：
//   Codex CLI 与 Codex Desktop 仅支持 wire_api = "responses"。
//   而绝大多数兼容 API Key 服务商与渠道（DashScope 兼容模式、WorkBuddy、CodeArts、有道龙虾、果办等）
//   仅实现了 /v1/chat/completions。本模块把单网关收到的 /v1/responses 请求（含 instructions、多轮消息、
//   tool_calls / function_call_output、流式 SSE 与推理内容）无损转换为标准 /v1/chat/completions 并还原。
import { randomBytes } from 'node:crypto'

function asJsonString (val) {
  if (typeof val === 'string') return val
  if (val == null) return ''
  try { return JSON.stringify(val) } catch { return String(val) }
}

function normalizeUsageToResponses (u) {
  if (!u || typeof u !== 'object') return { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
  const inputTokens = Number(u.prompt_tokens ?? u.input_tokens ?? 0) || 0
  const outputTokens = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0
  const totalTokens = Number(u.total_tokens ?? (inputTokens + outputTokens)) || (inputTokens + outputTokens)
  return { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: totalTokens }
}

function convertMessageContent (content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content == null ? '' : String(content)
  const parts = []
  let hasNonText = false
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push({ type: 'text', text: item })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const t = item.type
    if (t === 'input_text' || t === 'output_text' || t === 'text') {
      parts.push({ type: 'text', text: String(item.text ?? '') })
    } else if (t === 'input_image' || t === 'image_url') {
      const url = typeof item.image_url === 'string' ? item.image_url : (item.image_url?.url || item.url || '')
      if (url) {
        hasNonText = true
        parts.push({ type: 'image_url', image_url: { url: String(url), ...(item.detail ? { detail: item.detail } : {}) } })
      }
    } else if (typeof item.text === 'string') {
      parts.push({ type: 'text', text: item.text })
    }
  }
  if (!parts.length) return ''
  if (!hasNonText) return parts.map((p) => p.text).join('')
  return parts
}

function convertTools (tools) {
  if (!Array.isArray(tools) || !tools.length) return undefined
  const out = []
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue
    if (tool.type === 'function' && tool.function && typeof tool.function === 'object' && tool.function.name) {
      out.push(tool)
      continue
    }
    if (tool.type === 'function' && tool.name) {
      const fn = {
        name: String(tool.name),
        ...(tool.description ? { description: String(tool.description) } : {}),
        ...(tool.parameters && typeof tool.parameters === 'object' ? { parameters: tool.parameters } : { parameters: { type: 'object', properties: {} } }),
        ...(tool.strict !== undefined ? { strict: !!tool.strict } : {}),
      }
      out.push({ type: 'function', function: fn })
    }
    // 跳过 OpenAI 服务端内置工具（web_search / local_shell / file_search 等），避免兼容上游报 400
  }
  return out.length ? out : undefined
}

function convertToolChoice (tc) {
  if (tc == null) return undefined
  if (typeof tc === 'string') return tc
  if (typeof tc === 'object' && tc.type === 'function') {
    const name = tc.name || tc.function?.name
    if (name) return { type: 'function', function: { name: String(name) } }
  }
  return undefined
}

export function mapCodexReasoningEffort (effort, customMap = null) {
  const e = String(effort || '').trim().toLowerCase()
  if (!e || e === 'none') return ''
  if (customMap && typeof customMap === 'object' && !Array.isArray(customMap)) {
    let raw = customMap[e]
    if (raw === undefined) {
      for (const [k, v] of Object.entries(customMap)) {
        if (String(k).trim().toLowerCase() === e) { raw = v; break }
      }
    }
    const v = String(raw || '').trim().toLowerCase()
    if (v === 'off' || v === 'none') return ''
    if (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(v)) return v
  }
  if (e === 'minimal' || e === 'low') return 'low'
  if (e === 'medium') return 'medium'
  if (e === 'high' || e === 'xhigh' || e === 'ultra' || e === 'persistent' || e === 'max') return 'high'
  return ''
}

export function responsesToChatRequest (payload, upstreamModel, { forceStream = false, includeReasoningEffort = true, reasoningEffortMap = null } = {}) {
  const src = payload && typeof payload === 'object' ? payload : {}
  const messages = []
  if (typeof src.instructions === 'string' && src.instructions.trim()) {
    messages.push({ role: 'system', content: src.instructions })
  }
  const input = src.input
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input })
  } else if (Array.isArray(input)) {
    let pendingAssistant = null
    const flushAssistant = () => {
      if (pendingAssistant) {
        messages.push(pendingAssistant)
        pendingAssistant = null
      }
    }
    for (const item of input) {
      if (typeof item === 'string') {
        flushAssistant()
        messages.push({ role: 'user', content: item })
        continue
      }
      if (!item || typeof item !== 'object') continue
      const t = item.type
      if (t === 'reasoning') {
        // 加密推理块不被兼容 Chat Completions 上游接受，安全跳过
        continue
      }
      if (t === 'function_call' || t === 'custom_tool_call') {
        const callId = String(item.call_id || item.id || ('call_' + randomBytes(6).toString('hex')))
        const name = String(item.name || '').trim()
        if (!name) continue
        const args = t === 'custom_tool_call'
          ? (typeof item.input === 'string' ? item.input : asJsonString({ input: item.input ?? '' }))
          : (typeof item.arguments === 'string' ? item.arguments : asJsonString(item.arguments ?? {}))
        if (!pendingAssistant) {
          pendingAssistant = { role: 'assistant', content: null, tool_calls: [] }
        }
        pendingAssistant.tool_calls.push({ id: callId, type: 'function', function: { name, arguments: args || '{}' } })
        continue
      }
      if (t === 'function_call_output' || t === 'custom_tool_call_output') {
        flushAssistant()
        const callId = String(item.call_id || item.id || '')
        if (!callId) continue
        messages.push({ role: 'tool', tool_call_id: callId, content: asJsonString(item.output) })
        continue
      }
      if (t === 'message' || (!t && item.role)) {
        flushAssistant()
        const rawRole = String(item.role || 'user').toLowerCase()
        const role = rawRole === 'developer' ? 'system' : (['system', 'user', 'assistant', 'tool'].includes(rawRole) ? rawRole : 'user')
        const content = convertMessageContent(item.content)
        if (role === 'tool' && item.tool_call_id) {
          messages.push({ role: 'tool', tool_call_id: String(item.tool_call_id), content: asJsonString(content) })
        } else {
          messages.push({ role, content })
        }
      }
    }
    flushAssistant()
  }
  if (!messages.length) {
    messages.push({ role: 'user', content: '' })
  }

  const out = {
    model: upstreamModel,
    messages,
    stream: forceStream ? true : src.stream === true,
  }
  const tools = convertTools(src.tools)
  if (tools) out.tools = tools
  const toolChoice = convertToolChoice(src.tool_choice)
  if (toolChoice !== undefined && tools) out.tool_choice = toolChoice
  if (Number.isFinite(Number(src.max_output_tokens)) && Number(src.max_output_tokens) > 0) {
    out.max_tokens = Math.floor(Number(src.max_output_tokens))
  } else if (Number.isFinite(Number(src.max_tokens)) && Number(src.max_tokens) > 0) {
    out.max_tokens = Math.floor(Number(src.max_tokens))
  }
  if (typeof src.temperature === 'number') out.temperature = src.temperature
  if (typeof src.top_p === 'number') out.top_p = src.top_p
  if (typeof src.parallel_tool_calls === 'boolean' && tools) out.parallel_tool_calls = src.parallel_tool_calls
  if (Array.isArray(src.stop) && src.stop.length) out.stop = src.stop
  else if (typeof src.stop === 'string' && src.stop) out.stop = src.stop
  if (includeReasoningEffort) {
    const mappedEffort = mapCodexReasoningEffort(src.reasoning?.effort ?? src.reasoning_effort, reasoningEffortMap)
    if (mappedEffort) out.reasoning_effort = mappedEffort
  }
  const fmt = src.text?.format
  if (fmt && typeof fmt === 'object') {
    if (fmt.type === 'json_object') out.response_format = { type: 'json_object' }
    else if (fmt.type === 'json_schema' && fmt.schema) {
      out.response_format = { type: 'json_schema', json_schema: { name: fmt.name || 'response', schema: fmt.schema, ...(fmt.strict !== undefined ? { strict: !!fmt.strict } : {}) } }
    }
  }
  return out
}

export function chatToResponsesJson (chatJson, fallbackModel = '') {
  const c0 = chatJson?.choices?.[0] || {}
  const msg = c0.message || {}
  const respId = chatJson?.id ? (String(chatJson.id).startsWith('resp_') ? String(chatJson.id) : 'resp_' + String(chatJson.id).replace(/^chatcmpl-/, '')) : ('resp_' + randomBytes(10).toString('hex'))
  const createdAt = Number(chatJson?.created) || Math.floor(Date.now() / 1000)
  const model = String(chatJson?.model || fallbackModel || '')
  const output = []
  let outputText = ''

  const reasoning = typeof msg.reasoning_content === 'string' ? msg.reasoning_content : ''
  if (reasoning) {
    output.push({
      id: 'rs_' + randomBytes(8).toString('hex'),
      type: 'reasoning',
      status: 'completed',
      summary: [{ type: 'summary_text', text: reasoning }],
    })
  }

  const text = typeof msg.content === 'string'
    ? msg.content
    : (Array.isArray(msg.content) ? msg.content.map((p) => (typeof p === 'string' ? p : String(p?.text || ''))).join('') : '')
  if (text || (!Array.isArray(msg.tool_calls) || !msg.tool_calls.length)) {
    outputText = text
    output.push({
      id: 'msg_' + randomBytes(8).toString('hex'),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    })
  }

  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      const fn = tc?.function || {}
      const callId = String(tc?.id || ('call_' + randomBytes(6).toString('hex')))
      output.push({
        id: 'fc_' + randomBytes(8).toString('hex'),
        type: 'function_call',
        status: 'completed',
        call_id: callId,
        name: String(fn.name || ''),
        arguments: typeof fn.arguments === 'string' ? fn.arguments : asJsonString(fn.arguments ?? {}),
      })
    }
  }

  return {
    id: respId,
    object: 'response',
    created_at: createdAt,
    status: 'completed',
    model,
    output,
    output_text: outputText,
    usage: chatJson?.usage ? normalizeUsageToResponses(chatJson.usage) : null,
  }
}

export function aggregateChatSseToResponsesJson (sseText, fallbackModel = '') {
  let id = ''
  let model = fallbackModel || ''
  let created = Math.floor(Date.now() / 1000)
  let content = ''
  let reasoning = ''
  let usage = null
  const toolCalls = new Map()
  for (const line of String(sseText || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t.startsWith('data:')) continue
    const data = t.slice(5).trim()
    if (!data || data === '[DONE]') continue
    try {
      const obj = JSON.parse(data)
      if (obj.id) id = obj.id
      if (obj.model) model = obj.model
      if (obj.created) created = obj.created
      if (obj.usage) usage = obj.usage
      const d = obj.choices?.[0]?.delta
      if (!d) continue
      if (d.content) content += d.content
      if (d.reasoning_content) reasoning += d.reasoning_content
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const idx = Number.isInteger(tc.index) ? tc.index : 0
          const cur = toolCalls.get(idx) || { id: '', type: 'function', function: { name: '', arguments: '' } }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.function.name += tc.function.name
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments
          toolCalls.set(idx, cur)
        }
      }
    } catch { /* skip partial chunk */ }
  }
  const orderedTools = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
  return chatToResponsesJson({
    id,
    model,
    created,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(orderedTools.length ? { tool_calls: orderedTools } : {}),
      },
    }],
    usage,
  }, fallbackModel)
}

export function createResponsesSseTranslator (fallbackModel = '') {
  const respId = 'resp_' + randomBytes(10).toString('hex')
  const createdAt = Math.floor(Date.now() / 1000)
  let model = fallbackModel || ''
  let seq = 0
  let started = false
  let finished = false
  let nextOutputIndex = 0
  let usage = null
  const completedOutput = []

  let reasoningItem = null
  let messageItem = null
  const toolItems = new Map()

  const emit = (type, payload) => {
    const obj = { type, sequence_number: seq++, ...payload }
    return `event: ${type}\ndata: ${JSON.stringify(obj)}\n\n`
  }

  const baseResp = (status, outputArr = []) => ({
    id: respId,
    object: 'response',
    created_at: createdAt,
    status,
    model,
    output: outputArr,
    ...(status === 'completed' ? { usage: usage ? normalizeUsageToResponses(usage) : null } : {}),
  })

  function ensureStarted (frames) {
    if (started) return
    started = true
    frames.push(emit('response.created', { response: baseResp('in_progress') }))
    frames.push(emit('response.in_progress', { response: baseResp('in_progress') }))
  }

  function closeReasoning (frames) {
    if (!reasoningItem) return
    const item = {
      id: reasoningItem.id,
      type: 'reasoning',
      status: 'completed',
      summary: [{ type: 'summary_text', text: reasoningItem.text }],
    }
    frames.push(emit('response.reasoning_summary_text.done', { item_id: reasoningItem.id, output_index: reasoningItem.index, summary_index: 0, text: reasoningItem.text }))
    frames.push(emit('response.reasoning_summary_part.done', { item_id: reasoningItem.id, output_index: reasoningItem.index, summary_index: 0, part: { type: 'summary_text', text: reasoningItem.text } }))
    frames.push(emit('response.output_item.done', { output_index: reasoningItem.index, item }))
    completedOutput.push(item)
    reasoningItem = null
  }

  function closeMessage (frames) {
    if (!messageItem) return
    const item = {
      id: messageItem.id,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: messageItem.text, annotations: [] }],
    }
    frames.push(emit('response.output_text.done', { item_id: messageItem.id, output_index: messageItem.index, content_index: 0, text: messageItem.text }))
    frames.push(emit('response.content_part.done', { item_id: messageItem.id, output_index: messageItem.index, content_index: 0, part: { type: 'output_text', text: messageItem.text, annotations: [] } }))
    frames.push(emit('response.output_item.done', { output_index: messageItem.index, item }))
    completedOutput.push(item)
    messageItem = null
  }

  function pushChunk (chunk) {
    const frames = []
    if (!chunk || typeof chunk !== 'object') return frames
    if (chunk.model) model = String(chunk.model)
    if (chunk.usage) usage = chunk.usage
    ensureStarted(frames)
    const d = chunk.choices?.[0]?.delta
    if (!d || typeof d !== 'object') return frames

    if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
      if (!reasoningItem) {
        reasoningItem = { id: 'rs_' + randomBytes(8).toString('hex'), index: nextOutputIndex++, text: '' }
        frames.push(emit('response.output_item.added', { output_index: reasoningItem.index, item: { id: reasoningItem.id, type: 'reasoning', status: 'in_progress', summary: [] } }))
        frames.push(emit('response.reasoning_summary_part.added', { item_id: reasoningItem.id, output_index: reasoningItem.index, summary_index: 0, part: { type: 'summary_text', text: '' } }))
      }
      reasoningItem.text += d.reasoning_content
      frames.push(emit('response.reasoning_summary_text.delta', { item_id: reasoningItem.id, output_index: reasoningItem.index, summary_index: 0, delta: d.reasoning_content }))
    }

    if (typeof d.content === 'string' && d.content) {
      if (reasoningItem) closeReasoning(frames)
      if (!messageItem) {
        messageItem = { id: 'msg_' + randomBytes(8).toString('hex'), index: nextOutputIndex++, text: '' }
        frames.push(emit('response.output_item.added', { output_index: messageItem.index, item: { id: messageItem.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] } }))
        frames.push(emit('response.content_part.added', { item_id: messageItem.id, output_index: messageItem.index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }))
      }
      messageItem.text += d.content
      frames.push(emit('response.output_text.delta', { item_id: messageItem.id, output_index: messageItem.index, content_index: 0, delta: d.content }))
    }

    if (Array.isArray(d.tool_calls)) {
      if (reasoningItem) closeReasoning(frames)
      if (messageItem) closeMessage(frames)
      for (const tc of d.tool_calls) {
        const idx = Number.isInteger(tc.index) ? tc.index : 0
        let item = toolItems.get(idx)
        if (!item) {
          item = {
            id: 'fc_' + randomBytes(8).toString('hex'),
            call_id: String(tc.id || ('call_' + randomBytes(6).toString('hex'))),
            name: String(tc.function?.name || ''),
            args: '',
            index: nextOutputIndex++,
          }
          toolItems.set(idx, item)
          frames.push(emit('response.output_item.added', {
            output_index: item.index,
            item: { id: item.id, type: 'function_call', status: 'in_progress', call_id: item.call_id, name: item.name, arguments: '' },
          }))
        } else {
          if (tc.id && !item.call_id) item.call_id = String(tc.id)
          if (tc.function?.name) item.name += String(tc.function.name)
        }
        if (tc.function?.arguments) {
          item.args += String(tc.function.arguments)
          frames.push(emit('response.function_call_arguments.delta', {
            item_id: item.id,
            output_index: item.index,
            delta: String(tc.function.arguments),
          }))
        }
      }
    }
    return frames
  }

  function finish () {
    if (finished) return []
    finished = true
    const frames = []
    ensureStarted(frames)
    if (reasoningItem) closeReasoning(frames)
    if (messageItem) closeMessage(frames)
    const orderedTools = [...toolItems.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
    for (const tc of orderedTools) {
      const args = tc.args || '{}'
      const item = { id: tc.id, type: 'function_call', status: 'completed', call_id: tc.call_id, name: tc.name, arguments: args }
      frames.push(emit('response.function_call_arguments.done', { item_id: tc.id, output_index: tc.index, arguments: args }))
      frames.push(emit('response.output_item.done', { output_index: tc.index, item }))
      completedOutput.push(item)
    }
    const outputText = completedOutput.filter((x) => x.type === 'message').map((x) => x.content?.[0]?.text || '').join('')
    frames.push(emit('response.completed', { response: { ...baseResp('completed', completedOutput), output_text: outputText } }))
    return frames
  }

  function fail (error) {
    finished = true
    return emit('response.failed', { response: { ...baseResp('failed'), error } })
  }
  return { pushChunk, finish, fail }
}
