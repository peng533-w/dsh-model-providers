// core/gemini-protocol.js — 原生 Google Gemini v1beta 协议桥（零外部依赖）
//
// 纯函数转换层：
//   · parseGeminiModelRoute(pathname) — 解析 /v1beta/models/<model>:(generateContent|streamGenerateContent)
//   · geminiToOpenAIChat(body, model, stream) — Gemini 请求 → OpenAI Chat Completions 请求
//   · openAIChatToGeminiJson(oaiJson) — OpenAI chat.completion JSON → Gemini GenerateContentResponse JSON
//   · createOpenAIToGeminiSseTranslator() — OpenAI SSE chunk → Gemini SSE data 帧

function isObj (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function parseGeminiModelRoute (pathname) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/v1beta/models/')) return null
  const rest = pathname.slice('/v1beta/models/'.length)
  const colonIdx = rest.lastIndexOf(':')
  if (colonIdx <= 0) return null
  const rawModel = rest.slice(0, colonIdx)
  const action = rest.slice(colonIdx + 1)
  if (action !== 'generateContent' && action !== 'streamGenerateContent') return null
  let model = ''
  try {
    model = decodeURIComponent(rawModel).trim()
  } catch {
    return null
  }
  if (!model || model.length > 200 || model.includes('..') || model.includes('\\') || /[\0\r\n]/.test(model)) {
    return null
  }
  return { model, stream: action === 'streamGenerateContent' }
}

function convertPartsToText (parts) {
  if (!Array.isArray(parts)) return ''
  return parts
    .filter((p) => isObj(p) && typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('')
}

export function geminiToOpenAIChat (geminiBody = {}, model = '', stream = false) {
  const b = isObj(geminiBody) ? geminiBody : {}
  const messages = []

  // systemInstruction
  if (isObj(b.systemInstruction)) {
    const sysText = convertPartsToText(b.systemInstruction.parts)
    if (sysText) messages.push({ role: 'system', content: sysText })
  } else if (typeof b.system_instruction === 'object' && isObj(b.system_instruction)) {
    const sysText = convertPartsToText(b.system_instruction.parts)
    if (sysText) messages.push({ role: 'system', content: sysText })
  }

  // Deterministic synthetic tool call ID tracker so functionResponse matches functionCall by name/order
  let callSeq = 0
  const pendingCallsByName = new Map()
  const rememberCallId = (name, id) => {
    const list = pendingCallsByName.get(name) || []
    list.push(id)
    pendingCallsByName.set(name, list)
  }
  const consumeCallId = (name) => {
    const list = pendingCallsByName.get(name)
    if (list && list.length > 0) return list.shift()
    callSeq += 1
    return `call_${callSeq}_${String(name || 'fn').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)}`
  }

  const contents = Array.isArray(b.contents) ? b.contents : []
  for (const item of contents) {
    if (!isObj(item)) continue
    const role = item.role === 'model' ? 'assistant' : 'user'
    const parts = Array.isArray(item.parts) ? item.parts : []
    if (!parts.length) continue

    if (role === 'assistant') {
      const textParts = []
      let reasoning = ''
      const toolCalls = []
      for (const p of parts) {
        if (!isObj(p)) continue
        if (typeof p.text === 'string') {
          if (p.thought === true) reasoning += p.text
          else textParts.push(p.text)
        } else if (isObj(p.functionCall)) {
          const fnName = String(p.functionCall.name || '').trim()
          callSeq += 1
          const id = p.functionCall.id
            ? String(p.functionCall.id)
            : `call_${callSeq}_${fnName.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'fn'}`
          rememberCallId(fnName, id)
          toolCalls.push({
            id,
            type: 'function',
            function: {
              name: fnName,
              arguments: typeof p.functionCall.args === 'string'
                ? p.functionCall.args
                : JSON.stringify(isObj(p.functionCall.args) || Array.isArray(p.functionCall.args) ? p.functionCall.args : {}),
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
      for (const p of parts) {
        if (!isObj(p)) continue
        if (isObj(p.functionResponse)) {
          const fnName = String(p.functionResponse.name || '').trim()
          const id = p.functionResponse.id ? String(p.functionResponse.id) : consumeCallId(fnName)
          const resp = p.functionResponse.response
          toolMsgs.push({
            role: 'tool',
            tool_call_id: id,
            content: typeof resp === 'string' ? resp : JSON.stringify(resp ?? {}),
          })
        } else if (typeof p.text === 'string') {
          contentParts.push({ type: 'text', text: p.text })
        } else if (isObj(p.inlineData) && p.inlineData.data) {
          const mime = String(p.inlineData.mimeType || 'image/png')
          contentParts.push({
            type: 'image_url',
            image_url: { url: `data:${mime};base64,${String(p.inlineData.data)}` },
          })
        } else if (isObj(p.fileData) && p.fileData.fileUri) {
          contentParts.push({
            type: 'image_url',
            image_url: { url: String(p.fileData.fileUri) },
          })
        }
      }
      for (const tm of toolMsgs) messages.push(tm)
      if (contentParts.length) {
        const allText = contentParts.every((cp) => cp.type === 'text')
        messages.push({
          role: 'user',
          content: allText ? contentParts.map((cp) => cp.text).join('') : contentParts,
        })
      }
    }
  }

  const out = {
    model: String(model || b.model || ''),
    messages,
    stream: stream === true,
  }

  const gc = isObj(b.generationConfig) ? b.generationConfig : null
  if (gc) {
    if (typeof gc.temperature === 'number' && Number.isFinite(gc.temperature)) out.temperature = gc.temperature
    if (typeof gc.topP === 'number' && Number.isFinite(gc.topP)) out.top_p = gc.topP
    if (typeof gc.maxOutputTokens === 'number' && Number.isFinite(gc.maxOutputTokens)) out.max_tokens = Math.floor(gc.maxOutputTokens)
    if (Array.isArray(gc.stopSequences) && gc.stopSequences.length) out.stop = gc.stopSequences.map(String)
    if (gc.responseMimeType === 'application/json') {
      if (isObj(gc.responseSchema)) {
        out.response_format = {
          type: 'json_schema',
          json_schema: { name: 'response', schema: gc.responseSchema },
        }
      } else {
        out.response_format = { type: 'json_object' }
      }
    }
  }

  if (Array.isArray(b.tools) && b.tools.length) {
    const oaiTools = []
    for (const toolGroup of b.tools) {
      if (!isObj(toolGroup) || !Array.isArray(toolGroup.functionDeclarations)) continue
      for (const fd of toolGroup.functionDeclarations) {
        if (!isObj(fd) || !fd.name) continue
        oaiTools.push({
          type: 'function',
          function: {
            name: String(fd.name),
            description: String(fd.description || ''),
            parameters: isObj(fd.parameters) ? fd.parameters : { type: 'object', properties: {} },
          },
        })
      }
    }
    if (oaiTools.length) out.tools = oaiTools
  }

  const fcc = b.toolConfig?.functionCallingConfig
  if (isObj(fcc)) {
    const mode = String(fcc.mode || '').toUpperCase()
    if (mode === 'AUTO') out.tool_choice = 'auto'
    else if (mode === 'NONE') out.tool_choice = 'none'
    else if (mode === 'ANY') {
      if (Array.isArray(fcc.allowedFunctionNames) && fcc.allowedFunctionNames.length === 1) {
        out.tool_choice = { type: 'function', function: { name: String(fcc.allowedFunctionNames[0]) } }
      } else {
        out.tool_choice = 'required'
      }
    }
  }

  return out
}

function mapFinishReason (reason) {
  switch (String(reason || '').toLowerCase()) {
    case 'stop': return 'STOP'
    case 'length': return 'MAX_TOKENS'
    case 'content_filter': return 'SAFETY'
    case 'tool_calls':
    case 'function_call':
      return 'STOP'
    default: return reason ? 'STOP' : undefined
  }
}

function mapUsageMetadata (usage) {
  if (!isObj(usage)) return undefined
  const prompt = Math.max(0, Number(usage.prompt_tokens) || 0)
  const output = Math.max(0, Number(usage.completion_tokens) || 0)
  const total = Math.max(prompt + output, Number(usage.total_tokens) || 0)
  const cached = Math.max(0, Number(usage.prompt_tokens_details?.cached_tokens ?? usage.cache_read_input_tokens ?? 0) || 0)
  return {
    promptTokenCount: prompt,
    candidatesTokenCount: output,
    totalTokenCount: total,
    ...(cached > 0 ? { cachedContentTokenCount: cached } : {}),
  }
}

function parseArgsSafe (raw) {
  if (isObj(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return isObj(parsed) ? parsed : { value: parsed }
  } catch {
    return {}
  }
}

export function openAIChatToGeminiJson (oaiJson = {}) {
  const choice = Array.isArray(oaiJson?.choices) ? oaiJson.choices[0] : null
  const msg = isObj(choice?.message) ? choice.message : {}
  const parts = []

  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    parts.push({ thought: true, text: msg.reasoning_content })
  }
  if (typeof msg.content === 'string' && msg.content.length > 0) {
    parts.push({ text: msg.content })
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!isObj(tc?.function)) continue
      parts.push({
        functionCall: {
          name: String(tc.function.name || ''),
          args: parseArgsSafe(tc.function.arguments),
        },
      })
    }
  }
  if (!parts.length) parts.push({ text: '' })

  const out = {
    candidates: [{
      content: { role: 'model', parts },
      finishReason: mapFinishReason(choice?.finish_reason) || 'STOP',
      index: 0,
    }],
  }
  const usageMeta = mapUsageMetadata(oaiJson?.usage)
  if (usageMeta) out.usageMetadata = usageMeta
  if (oaiJson?.model) out.modelVersion = String(oaiJson.model)
  return out
}

export function createOpenAIToGeminiSseTranslator () {
  const pendingTools = new Map() // idx -> { name, args }
  let lastUsage = null
  let emittedFinish = false
  let modelVersion = ''

  function flushToolsAndFinish (finishReason) {
    const parts = []
    for (const idx of [...pendingTools.keys()].sort((a, b) => a - b)) {
      const t = pendingTools.get(idx)
      if (!t || !t.name) continue
      parts.push({
        functionCall: {
          name: t.name,
          args: parseArgsSafe(t.args),
        },
      })
    }
    pendingTools.clear()
    const cand = {
      content: { role: 'model', parts },
      finishReason: mapFinishReason(finishReason) || 'STOP',
      index: 0,
    }
    const obj = { candidates: [cand] }
    if (lastUsage) obj.usageMetadata = lastUsage
    if (modelVersion) obj.modelVersion = modelVersion
    emittedFinish = true
    return `data: ${JSON.stringify(obj)}\n\n`
  }

  return {
    pushChunk (chunk) {
      if (!isObj(chunk)) return []
      if (chunk.model && !modelVersion) modelVersion = String(chunk.model)
      if (isObj(chunk.usage)) lastUsage = mapUsageMetadata(chunk.usage)
      const frames = []
      const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null
      const delta = isObj(choice?.delta) ? choice.delta : null

      if (delta) {
        const parts = []
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          parts.push({ thought: true, text: delta.reasoning_content })
        }
        if (typeof delta.content === 'string' && delta.content) {
          parts.push({ text: delta.content })
        }
        if (parts.length) {
          const obj = { candidates: [{ content: { role: 'model', parts }, index: 0 }] }
          if (modelVersion) obj.modelVersion = modelVersion
          frames.push(`data: ${JSON.stringify(obj)}\n\n`)
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = Number.isInteger(tc?.index) ? tc.index : 0
            let rec = pendingTools.get(idx)
            if (!rec) { rec = { name: '', args: '' }; pendingTools.set(idx, rec) }
            if (tc?.function?.name) rec.name += String(tc.function.name)
            if (tc?.function?.arguments) rec.args += String(tc.function.arguments)
          }
        }
      }

      if (choice?.finish_reason) {
        frames.push(flushToolsAndFinish(choice.finish_reason))
      } else if (!choice && lastUsage && emittedFinish) {
        const obj = { candidates: [], usageMetadata: lastUsage }
        if (modelVersion) obj.modelVersion = modelVersion
        frames.push(`data: ${JSON.stringify(obj)}\n\n`)
      }
      return frames
    },
    finish () {
      if (emittedFinish) return []
      return [flushToolsAndFinish('stop')]
    },
  }
}
