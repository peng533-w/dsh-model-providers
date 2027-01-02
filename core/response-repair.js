// response-repair.js — JSON Schema 降级与响应 JSON / 工具参数纯函数修复
const JSON_ONLY_INSTRUCTION = 'Please respond with a valid JSON object only, without markdown fences.'
const JSON_SCHEMA_UNSUPPORTED_RE = /response_format|json_schema|strict.{0,12}schema|unsupported.{0,16}format|invalid.{0,12}response_format/i
const FENCE_BLOCK_RE = /```(?:json)?\s*([\s\S]*?)```/i
const FULL_FENCE_RE = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i
const OPEN_FENCE_RE = /^\s*```(?:json)?[ \t]*\r?\n([\s\S]*)$/i

function tryParseJson(text) {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

function stripTrailingCommas(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === ',') {
      let j = i + 1
      while (j < text.length && /\s/.test(text[j])) j++
      if (j < text.length && (text[j] === '}' || text[j] === ']')) {
        continue
      }
    }
    out += ch
  }
  return out
}

function findBalancedEnd(text, startIdx) {
  const stack = []
  let inString = false
  let escaped = false
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      stack.push('}')
    } else if (ch === '[') {
      stack.push(']')
    } else if (ch === '}' || ch === ']') {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) return -1
      stack.pop()
      if (stack.length === 0) return i
    }
  }
  return -1
}

function closeOpenJsonDelimiters(text) {
  const stack = []
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      stack.push('}')
    } else if (ch === '[') {
      stack.push(']')
    } else if ((ch === '}' || ch === ']') && stack.length > 0 && stack[stack.length - 1] === ch) {
      stack.pop()
    }
  }
  let out = text
  if (inString) {
    if (escaped) out = out.slice(0, -1)
    out += '"'
  }
  if (stack.length > 0) {
    out += stack.reverse().join('')
  }
  return out
}

export function isJsonSchemaUnsupportedError(status, errText) {
  return Number(status) === 400 && JSON_SCHEMA_UNSUPPORTED_RE.test(String(errText || ''))
}

export function downgradeJsonSchemaPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload
  const next = { ...payload }
  const rfType = payload?.response_format?.type
  if (rfType === 'json_schema') {
    next.response_format = { type: 'json_object' }
  } else if (rfType === 'json_object') {
    delete next.response_format
  }

  if (Array.isArray(payload.messages)) {
    const msgs = payload.messages.map((m) => (m && typeof m === 'object' ? { ...m } : m))
    const sysIdx = msgs.findIndex((m) => m && typeof m === 'object' && m.role === 'system')
    if (sysIdx >= 0) {
      const sys = msgs[sysIdx]
      if (typeof sys.content === 'string') {
        if (!sys.content.includes(JSON_ONLY_INSTRUCTION)) {
          sys.content = sys.content.trim()
            ? `${sys.content}\n\n${JSON_ONLY_INSTRUCTION}`
            : JSON_ONLY_INSTRUCTION
        }
      } else if (Array.isArray(sys.content)) {
        const hasInstruction = sys.content.some(
          (part) => part && typeof part.text === 'string' && part.text.includes(JSON_ONLY_INSTRUCTION)
        )
        if (!hasInstruction) {
          sys.content = [...sys.content, { type: 'text', text: JSON_ONLY_INSTRUCTION }]
        }
      } else {
        sys.content = JSON_ONLY_INSTRUCTION
      }
    } else {
      msgs.unshift({ role: 'system', content: JSON_ONLY_INSTRUCTION })
    }
    next.messages = msgs
  } else {
    next.messages = [{ role: 'system', content: JSON_ONLY_INSTRUCTION }]
  }

  return next
}

export function extractCleanJsonText(text) {
  if (typeof text !== 'string') return { ok: false, text, repaired: false }
  if (tryParseJson(text)) return { ok: true, text, repaired: false }

  const candidates = []
  const fenceMatch = text.match(FENCE_BLOCK_RE)
  if (fenceMatch) {
    const inner = fenceMatch[1].trim()
    if (inner) {
      if (tryParseJson(inner)) return { ok: true, text: inner, repaired: true }
      candidates.push(inner)
    }
  }

  let firstBalanced = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch !== '{' && ch !== '[') continue
    const end = findBalancedEnd(text, i)
    if (end < 0) continue
    const slice = text.slice(i, end + 1)
    if (firstBalanced === null) firstBalanced = slice
    if (tryParseJson(slice)) return { ok: true, text: slice, repaired: true }
  }
  if (firstBalanced !== null) candidates.push(firstBalanced)
  const trimmed = text.trim()
  if (trimmed) candidates.push(trimmed)

  const seen = new Set()
  for (const cand of candidates) {
    if (seen.has(cand)) continue
    seen.add(cand)
    const fixed = stripTrailingCommas(cand)
    if (tryParseJson(fixed)) return { ok: true, text: fixed, repaired: true }
  }

  return { ok: false, text, repaired: false }
}

export function repairToolCallArguments(rawArgs) {
  if (typeof rawArgs !== 'string') return { ok: false, arguments: rawArgs, repaired: false }
  if (tryParseJson(rawArgs)) return { ok: true, arguments: rawArgs, repaired: false }

  let work = rawArgs.trim()
  const fullFence = work.match(FULL_FENCE_RE)
  if (fullFence) {
    work = fullFence[1].trim()
  } else {
    const openFence = work.match(OPEN_FENCE_RE)
    if (openFence) work = openFence[1].trim()
  }

  if (tryParseJson(work)) return { ok: true, arguments: work, repaired: true }

  const noTrailing = stripTrailingCommas(work)
  if (tryParseJson(noTrailing)) return { ok: true, arguments: noTrailing, repaired: true }

  const closed = stripTrailingCommas(closeOpenJsonDelimiters(noTrailing))
  if (tryParseJson(closed)) return { ok: true, arguments: closed, repaired: true }

  return { ok: false, arguments: rawArgs, repaired: false }
}

export function repairChatResponseJson(bodyObj, { expectJson = false } = {}) {
  if (!bodyObj || typeof bodyObj !== 'object') {
    return { body: bodyObj, repairedTags: [] }
  }
  const choice0 = Array.isArray(bodyObj.choices) ? bodyObj.choices[0] : null
  const msg = choice0?.message
  if (!msg || typeof msg !== 'object') {
    return { body: bodyObj, repairedTags: [] }
  }

  const repairedTags = []
  let contentChanged = false
  let nextContent = msg.content
  let nextToolCalls = null

  if (expectJson && typeof msg.content === 'string') {
    const res = extractCleanJsonText(msg.content)
    if (res.repaired) {
      nextContent = res.text
      contentChanged = true
      repairedTags.push('json_extract')
    }
  }

  if (Array.isArray(msg.tool_calls)) {
    for (let i = 0; i < msg.tool_calls.length; i++) {
      const tc = msg.tool_calls[i]
      if (!tc || !tc.function || typeof tc.function.arguments !== 'string') continue
      const res = repairToolCallArguments(tc.function.arguments)
      if (res.repaired) {
        if (!nextToolCalls) nextToolCalls = [...msg.tool_calls]
        nextToolCalls[i] = {
          ...tc,
          function: { ...tc.function, arguments: res.arguments },
        }
        if (!repairedTags.includes('tool_args')) repairedTags.push('tool_args')
      }
    }
  }

  if (!contentChanged && !nextToolCalls) {
    return { body: bodyObj, repairedTags }
  }

  const nextMsg = { ...msg }
  if (contentChanged) nextMsg.content = nextContent
  if (nextToolCalls) nextMsg.tool_calls = nextToolCalls

  const nextChoices = [...bodyObj.choices]
  nextChoices[0] = { ...choice0, message: nextMsg }
  return {
    body: { ...bodyObj, choices: nextChoices },
    repairedTags,
  }
}
