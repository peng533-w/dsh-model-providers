// core/providers/cdp-bridge-common.js —— CDP 桌面/网页桥接公共模块（零外部依赖）
// 供 doubao-cdp.js 与 trae-cdp.js 共用：
//   · 定时、可中断等待与 Promise 链互斥锁；
//   · 仅允许本机回环的 CDP WebSocket 传输（支持命令请求 + 事件订阅，用于只读 SSE 旁听）；
//   · DSH 宿主系统提示词净化、多轮增量提示、会话指纹、标题旁路识别、强制工具请求拦截；
//   · Token 本地估算、倍率解析、ASCII 安全响应头与 OpenAI Chat SSE / JSON 输出器。
import { createHash, randomUUID } from 'node:crypto'
import { openLoopbackWebSocket } from '../cdp-ws.js'

export const DEFAULT_MAX_CDP_SYS_CHARS = 2400

const DSH_SYS_DETECT_RE = /(You are an AI agent powered by DeepSeek Harness|You are a coding agent powered by the |office_create_docx|office_present_file|timeline_tree|timeline_tasks|dmp_exit_plan_mode|dmp_enter_plan_mode|\bops_bash\b|\binvoke_subagent\b|\bsearch_marketplace\b)/i
const DSH_SYS_HEADING_DROP_RE = /(Task planning with Timeline|Office documents|Timeline)/i
const DSH_SYS_PARA_DROP_RE = /(You are an AI agent powered by DeepSeek Harness|You are a coding agent powered by the |office_create_docx|office_present_file|timeline_tree|timeline_tasks|dmp_exit_plan_mode|dmp_enter_plan_mode|\bops_bash\b|\binvoke_subagent\b|\bmanage_task\b|\bsearch_marketplace\b|\bread_file\b|\bedit_file\b|\bwrite_file\b)/i
const TITLE_SYS_RE = /generate.{0,40}\btitle\b|\btitle\b.{0,24}(session|conversation|chat)|生成.{0,8}标题|对话.{0,4}标题|会话.{0,4}标题/i
const TITLE_USER_RE = /^(请)?(为|给)?(上述|当前|这段|以下)?(对话|会话|聊天内容).{0,12}(生成|起|拟).{0,6}(标题|名字)|^generate a (short )?title (for|of)/i
const SAFE_HEADER_NAME_RE = /^[A-Za-z0-9-]+$/
const ASCII_HEADER_VAL_RE = /^[\x20-\x7E]{1,120}$/

// ---------------------------------------------------------------------------
// 定时、错误与互斥
// ---------------------------------------------------------------------------
export function safeErr (e) {
  return String(e && e.message ? e.message : e)
}

export function sleep (ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function makeAbortError (message = 'The operation was aborted') {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

export function sleepAbort (ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false)
    let onAbort = null
    const t = setTimeout(() => {
      if (onAbort && signal) signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    onAbort = () => {
      clearTimeout(t)
      resolve(false)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createMutexQueue () {
  let chain = Promise.resolve()
  function withLock (fn, signal) {
    if (signal?.aborted) return Promise.reject(makeAbortError())
    if (!signal) {
      const run = chain.then(() => fn(), () => fn())
      chain = run.then(() => {}, () => {})
      return run
    }
    let cancelled = false
    let started = false
    let resolveOuter, rejectOuter
    const outer = new Promise((resolve, reject) => {
      resolveOuter = resolve
      rejectOuter = reject
    })
    const onAbort = () => {
      if (started || cancelled) return
      cancelled = true
      signal.removeEventListener('abort', onAbort)
      rejectOuter(makeAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    const slot = chain.then(() => {
      if (cancelled || signal.aborted) {
        signal.removeEventListener('abort', onAbort)
        if (!cancelled) {
          cancelled = true
          rejectOuter(makeAbortError())
        }
        return
      }
      started = true
      signal.removeEventListener('abort', onAbort)
      return Promise.resolve().then(() => fn()).then(resolveOuter, rejectOuter)
    })
    chain = slot.then(() => {}, () => {})
    return outer
  }
  return { withLock }
}

// ---------------------------------------------------------------------------
// 回环加固 CDP 传输（支持命令 + 事件订阅）
// ---------------------------------------------------------------------------
export async function cdpListOnPort (port, timeoutMs = 1500) {
  const p = Number(port)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  timer.unref?.()
  try {
    const r = await fetch(`http://127.0.0.1:${p}/json/list`, { signal: ctrl.signal })
    if (!r.ok) return []
    const list = await r.json()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

export function cdpTargetWsUrl (target, port) {
  const p = Number(port)
  let pathname = ''
  try {
    const u = new URL(String(target?.webSocketDebuggerUrl || ''))
    if (u.protocol === 'ws:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      pathname = u.pathname + u.search
    }
  } catch { /* fall through */ }
  if (!pathname) {
    const id = String(target?.id || '')
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('cdp_invalid_target')
    pathname = `/devtools/page/${id}`
  }
  return `ws://127.0.0.1:${p}${pathname}`
}

export function connectCdpSocket (wsUrl, { readyTimeoutMs = 5000 } = {}) {
  const parsed = new URL(String(wsUrl || ''))
  if (parsed.protocol !== 'ws:' || (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost')) {
    throw new Error('cdp_non_loopback_ws_rejected')
  }
  const ws = openLoopbackWebSocket(wsUrl, { connectTimeoutMs: readyTimeoutMs })
  let seq = 0
  let closed = false
  const pending = new Map()
  const listeners = new Map()

  const rejectAllPending = (reason) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer)
      pending.delete(id)
      try { entry.reject(new Error(reason)) } catch { /* ignore */ }
    }
  }

  ws.addEventListener('message', (ev) => {
    let msg
    try { msg = JSON.parse(ev.data) } catch { return }
    if (msg && msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id)
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      entry.resolve(msg)
      return
    }
    if (msg && !msg.id && typeof msg.method === 'string') {
      const set = listeners.get(msg.method)
      if (set && set.size) {
        for (const fn of [...set]) {
          try { fn(msg.params || {}, msg) } catch { /* ignore listener errors */ }
        }
      }
    }
  })

  let settleReadyReject = null
  const ready = new Promise((resolve, reject) => {
    let settled = false
    settleReadyReject = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settleReadyReject = null
      reject(err)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settleReadyReject = null
      closed = true
      rejectAllPending('cdp_ws_timeout')
      listeners.clear()
      try { ws.close() } catch { /* ignore */ }
      reject(new Error('cdp_ws_timeout'))
    }, readyTimeoutMs)
    timer.unref?.()
    ws.addEventListener('open', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settleReadyReject = null
      resolve()
    })
    ws.addEventListener('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      settleReadyReject = null
      closed = true
      rejectAllPending('cdp_ws_error')
      listeners.clear()
      try { ws.close() } catch { /* ignore */ }
      reject(new Error('cdp_ws_error'))
    })
  })

  ws.addEventListener('close', () => {
    if (closed) return
    closed = true
    rejectAllPending('cdp_ws_closed')
    listeners.clear()
    settleReadyReject?.(new Error('cdp_ws_closed'))
  })

  const send = (method, params = {}, timeoutMs = 10000, sessionId = '') => new Promise((resolve, reject) => {
    if (closed) return reject(new Error('cdp_ws_closed'))
    const id = ++seq
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`cdp_timeout:${method}`))
    }, timeoutMs)
    timer.unref?.()
    pending.set(id, { resolve, reject, timer })
    try {
      const msg = { id, method, params }
      if (typeof sessionId === 'string' && sessionId) msg.sessionId = sessionId
      ws.send(JSON.stringify(msg))
    } catch (e) {
      pending.delete(id)
      clearTimeout(timer)
      reject(e)
    }
  })

  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r?.error) throw new Error(`cdp_eval:${r.error.message || 'error'}`)
    const ex = r?.result?.exceptionDetails
    if (ex) throw new Error(`cdp_eval_exception:${String(ex.text || '').slice(0, 200)}`)
    return r?.result?.result?.value
  }

  const on = (method, fn) => {
    if (!method || typeof fn !== 'function') return () => {}
    let set = listeners.get(method)
    if (!set) {
      set = new Set()
      listeners.set(method, set)
    }
    set.add(fn)
    return () => off(method, fn)
  }

  const off = (method, fn) => {
    const set = listeners.get(method)
    if (!set) return
    set.delete(fn)
    if (!set.size) listeners.delete(method)
  }

  const close = () => {
    if (closed) return
    closed = true
    rejectAllPending('cdp_ws_closed')
    listeners.clear()
    try { ws.close() } catch { /* ignore */ }
  }

  return { ws, ready, send, evaluate, on, off, close }
}

// ---------------------------------------------------------------------------
// 提示词净化、增量组装、会话指纹与旁路检测
// ---------------------------------------------------------------------------
export function stripAcpTags (text) {
  return String(text || '').replace(/<acp\b[^>]*>[\s\S]*?<\/acp>/g, '').replace(/<\/acp>/g, '').trim()
}

export function extractMessageText (m, { stripAcp = false } = {}) {
  let content = m?.content
  if (Array.isArray(content)) content = content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('')
  const raw = String(content || '')
  return stripAcp ? stripAcpTags(raw) : raw.trim()
}

export function sanitizeCdpSystemText (raw, { bridgeNote = '', maxChars = DEFAULT_MAX_CDP_SYS_CHARS } = {}) {
  const text = String(raw || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trim()
  if (!text) return ''
  const isDshHost = DSH_SYS_DETECT_RE.test(text)
  if (!isDshHost) {
    return text.length > maxChars
      ? `${text.slice(0, maxChars)}\n…（已省略过长系统指令）`
      : text
  }
  const paras = text.split(/\n{2,}/)
  const keptParas = []
  for (const p of paras) {
    const lines = p.split('\n').filter((line) => {
      const l = line.trim()
      if (/^#{1,6}\s+/.test(l) && DSH_SYS_HEADING_DROP_RE.test(l)) return false
      return !DSH_SYS_PARA_DROP_RE.test(line)
    })
    const joined = lines.join('\n').trim()
    if (joined) keptParas.push(joined)
  }
  const cleaned = keptParas.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
  const note = String(bridgeNote || '').trim()
  const out = note ? (cleaned ? `${note}\n\n${cleaned}` : note) : cleaned
  return out.length > maxChars
    ? `${out.slice(0, maxChars)}\n…（已省略过长系统指令）`
    : out
}

const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const TOOL_PRIORITY_RE = /^(dmp_exit_plan_mode|dmp_enter_plan_mode|read|search|grep|glob|list|ops_|bash)/i
export const TOOL_EMULATION_BRIDGE_NOTE = '当前通过受控文本协议桥接对话与 DSH 工具，请严格按下方 <tool_call> 规范调用声明的工具，请勿调用自身内置技能。'

function compactToolParams (params) {
  if (!params || typeof params !== 'object') return { type: 'object', properties: {} }
  const props = params.properties && typeof params.properties === 'object' ? params.properties : {}
  const compactProps = {}
  for (const [k, v] of Object.entries(props)) {
    if (!v || typeof v !== 'object') continue
    const entry = { type: v.type || 'string' }
    if (Array.isArray(v.enum) && v.enum.length) entry.enum = v.enum.slice(0, 12)
    if (typeof v.description === 'string' && v.description.trim()) entry.description = v.description.trim().slice(0, 80)
    compactProps[k] = entry
  }
  const out = { type: params.type || 'object', properties: compactProps }
  if (Array.isArray(params.required) && params.required.length) {
    out.required = params.required.filter((x) => typeof x === 'string' && x)
  }
  return out
}

export function normalizeCdpTools (tools, { toolChoice = null, maxTools = 48, maxSchemaChars = 9000 } = {}) {
  const list = Array.isArray(tools) ? tools : []
  const forcedName = (toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'function')
    ? String(toolChoice.function?.name || '').trim()
    : ''
  const dedup = new Map()
  for (const item of list) {
    const fn = item?.function && typeof item.function === 'object' ? item.function : item
    const name = String(fn?.name || '').trim()
    if (!name || !TOOL_NAME_RE.test(name) || dedup.has(name)) continue
    dedup.set(name, {
      name,
      description: String(fn?.description || '').trim().slice(0, 160),
      compactParams: compactToolParams(fn?.parameters),
    })
  }
  const allowedNames = new Set(dedup.keys())
  const rank = (t) => {
    if (forcedName && t.name === forcedName) return 0
    if (TOOL_PRIORITY_RE.test(t.name)) return 1
    return 2
  }
  const ordered = [...dedup.values()].sort((a, b) => rank(a) - rank(b))
  const normTools = []
  let chars = 0
  for (const t of ordered) {
    if (normTools.length >= maxTools) break
    const lineLen = t.name.length + t.description.length + JSON.stringify(t.compactParams).length + 20
    if (normTools.length > 0 && chars + lineLen > maxSchemaChars) break
    chars += lineLen
    normTools.push(t)
  }
  return { tools: normTools, allowedNames }
}

export function buildToolEmulationSystemBlock (normTools, toolChoice = null) {
  if (toolChoice === 'none' || !Array.isArray(normTools) || !normTools.length) return ''
  const lines = [
    '【工具调用协议（tools-over-text）】',
    '请勿调用你自身客户端/网页内置工具。如需调用下列 DSH 工具，请输出严格闭合的 XML 块（arguments 必须是合法 JSON 对象）：',
    '<tool_call>{"name":"工具名","arguments":{...}}</tool_call>',
    '每次发出工具调用后不要编造工具返回结果，等待下一轮【工具结果】再继续回答。',
    '可用工具：',
  ]
  for (const t of normTools) {
    lines.push(`- ${t.name}: ${t.description || '(no description)'} | params: ${JSON.stringify(t.compactParams)}`)
  }
  if (toolChoice === 'required') {
    lines.push('【强制要求】本轮你必须至少输出一个 <tool_call>...</tool_call> 工具调用，禁止仅回复普通文本。')
  } else if (toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.function?.name) {
    const fnName = String(toolChoice.function.name).trim()
    lines.push(`【强制要求】本轮你必须调用工具 ${fnName}，输出 <tool_call>{"name":${JSON.stringify(fnName)},"arguments":{...}}</tool_call>。`)
  }
  return lines.join('\n')
}

export function validateEmulatedToolRequest (payload, { emulateTools = false } = {}) {
  if (!emulateTools) return detectUnsupportedCdpToolRequest(payload)
  const p = payload && typeof payload === 'object' ? payload : {}
  const tc = p.tool_choice
  const { tools: normTools, allowedNames } = normalizeCdpTools(p.tools, { toolChoice: tc })
  if (tc === 'required' && normTools.length === 0) {
    return { unsupported: true, reason: 'tool_choice_required' }
  }
  if (tc && typeof tc === 'object' && tc.type === 'function') {
    const fn = String(tc.function?.name || '').trim()
    if (!fn || !allowedNames.has(fn)) {
      return { unsupported: true, reason: 'tool_choice_required' }
    }
  }
  return { unsupported: false, reason: '', normTools, allowedNames }
}

function safeParseOrRaw (val) {
  if (val && typeof val === 'object') return val
  const s = String(val ?? '').trim()
  if (!s) return {}
  try { return JSON.parse(s) } catch { return s }
}

function formatToolResultMessage (m, { stripAcp = false } = {}) {
  const headParts = ['工具结果']
  if (m?.name) headParts.push(` · ${String(m.name).trim()}`)
  if (m?.tool_call_id) headParts.push(` (${String(m.tool_call_id).trim()})`)
  const body = extractMessageText(m, { stripAcp }).slice(0, 12000) || '(empty)'
  return `【${headParts.join('')}】\n${body}`
}

function formatAssistantHistoryMessage (m, { stripAcp = false } = {}) {
  const parts = []
  const txt = extractMessageText(m, { stripAcp })
  if (txt) parts.push(txt)
  if (Array.isArray(m?.tool_calls)) {
    for (const tc of m.tool_calls) {
      const name = String(tc?.function?.name || tc?.name || '').trim()
      if (!name) continue
      const args = safeParseOrRaw(tc?.function?.arguments ?? tc?.arguments)
      parts.push(`<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`)
    }
  }
  return parts.join('\n').trim()
}

function hasToolHistory (list) {
  return list.some((m) =>
    m && typeof m === 'object' && (
      String(m.role || '') === 'tool' ||
      (String(m.role || '') === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0)
    )
  )
}

export function buildCdpTurnPrompt (messages, { sanitizeSystem, stripAcp = false, emulateTools = false, tools = null, toolChoice = null } = {}) {
  const list = Array.isArray(messages) ? messages : []
  let lastAssistant = -1
  for (let i = list.length - 1; i >= 0; i--) {
    if (String(list[i]?.role || '') === 'assistant') { lastAssistant = i; break }
  }
  const isFirstTurn = lastAssistant < 0
  const slice = isFirstTurn ? list : list.slice(lastAssistant + 1)
  const useToolMode = emulateTools === true && toolChoice !== 'none'
  const { tools: normTools } = useToolMode ? normalizeCdpTools(tools, { toolChoice }) : { tools: [] }
  const toolBlock = useToolMode ? buildToolEmulationSystemBlock(normTools, toolChoice) : ''
  const useEmulationNote = useToolMode && (Boolean(toolBlock) || hasToolHistory(list))
  const parts = []
  for (const m of slice) {
    const role = String(m?.role || 'user')
    if (role === 'tool' && useToolMode) {
      parts.push(formatToolResultMessage(m, { stripAcp }))
      continue
    }
    if (role === 'system') {
      if (isFirstTurn) {
        const rawSys = extractMessageText(m, { stripAcp })
        if (!rawSys) continue
        const sc = useEmulationNote
          ? sanitizeCdpSystemText(rawSys, { bridgeNote: TOOL_EMULATION_BRIDGE_NOTE })
          : (typeof sanitizeSystem === 'function' ? sanitizeSystem(rawSys) : rawSys)
        if (sc) parts.push(`【系统】\n${sc}`)
      }
      continue
    }
    if (role === 'assistant') {
      if (isFirstTurn) {
        const c = useToolMode ? formatAssistantHistoryMessage(m, { stripAcp }) : extractMessageText(m, { stripAcp })
        if (c) parts.push(`【助手】\n${c}`)
      }
      continue
    }
    const c = extractMessageText(m, { stripAcp })
    if (c) parts.push(c)
  }
  if (isFirstTurn && toolBlock) {
    const firstSysIdx = parts.findIndex((p) => p.startsWith('【系统】\n'))
    if (firstSysIdx >= 0) parts[firstSysIdx] = `${parts[firstSysIdx]}\n\n${toolBlock}`
    else parts.unshift(`【系统】\n${TOOL_EMULATION_BRIDGE_NOTE}\n\n${toolBlock}`)
  }
  let prompt = parts.join('\n\n').trim()
  if (!prompt && !isFirstTurn) {
    const lastUser = [...list].reverse().find((m) => String(m?.role || '') === 'user')
    prompt = extractMessageText(lastUser, { stripAcp })
  }
  return { prompt, isFirstTurn }
}

export function buildCdpNewChatPrompt (messages, { sanitizeSystem, stripAcp = false, emulateTools = false, tools = null, toolChoice = null } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const useToolMode = emulateTools === true && toolChoice !== 'none'
  const { tools: normTools } = useToolMode ? normalizeCdpTools(tools, { toolChoice }) : { tools: [] }
  const toolBlock = useToolMode ? buildToolEmulationSystemBlock(normTools, toolChoice) : ''
  const toolHist = useToolMode && hasToolHistory(list)
  const useEmulationNote = useToolMode && (Boolean(toolBlock) || toolHist)
  const parts = []
  let hasSys = false
  for (const m of list) {
    if (String(m?.role || '') === 'system') {
      const c = extractMessageText(m, { stripAcp })
      const sc = useEmulationNote
        ? sanitizeCdpSystemText(c, { bridgeNote: TOOL_EMULATION_BRIDGE_NOTE })
        : (typeof sanitizeSystem === 'function' ? sanitizeSystem(c) : c)
      if (sc) {
        hasSys = true
        parts.push(`【系统】\n${sc}`)
      }
    }
  }
  if (toolBlock) {
    if (hasSys) parts[0] = `${parts[0]}\n\n${toolBlock}`
    else parts.unshift(`【系统】\n${TOOL_EMULATION_BRIDGE_NOTE}\n\n${toolBlock}`)
  }
  if (toolHist) {
    const recent = list.filter((m) => String(m?.role || '') !== 'system').slice(-10)
    for (const m of recent) {
      const role = String(m?.role || 'user')
      if (role === 'tool') parts.push(formatToolResultMessage(m, { stripAcp }))
      else if (role === 'assistant') {
        const txt = formatAssistantHistoryMessage(m, { stripAcp })
        if (txt) parts.push(`【助手】\n${txt}`)
      } else {
        const txt = extractMessageText(m, { stripAcp })
        if (txt) parts.push(txt)
      }
    }
  } else {
    const users = list.filter((m) => String(m?.role || '') === 'user').map((m) => extractMessageText(m, { stripAcp })).filter(Boolean)
    parts.push(...users.slice(-6))
  }
  return parts.join('\n\n').trim() || buildCdpTurnPrompt(list, { sanitizeSystem, stripAcp, emulateTools, tools, toolChoice }).prompt
}

export function parseEmulatedToolCalls (rawText, allowedNames = null) {
  const src = String(rawText || '')
  const re = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi
  const toolCalls = []
  const ranges = []
  let m
  while ((m = re.exec(src)) !== null) {
    let body = String(m[1] || '').trim()
    const fence = body.match(/^```(?:json|xml)?\s*([\s\S]*?)\s*```$/i)
    if (fence) body = String(fence[1] || '').trim()
    let obj
    try { obj = JSON.parse(body) } catch { continue }
    if (!obj || typeof obj !== 'object') continue
    const fnObj = obj.function && typeof obj.function === 'object' ? obj.function : obj
    const name = String(fnObj.name || '').trim()
    if (!name || !TOOL_NAME_RE.test(name)) continue
    if (allowedNames instanceof Set && allowedNames.size > 0 && !allowedNames.has(name)) continue
    let argsObj = fnObj.arguments
    if (typeof argsObj === 'string') {
      try { argsObj = JSON.parse(argsObj) } catch { continue }
    }
    if (argsObj === undefined || argsObj === null) argsObj = {}
    if (typeof argsObj !== 'object' || Array.isArray(argsObj)) continue
    toolCalls.push({
      id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(argsObj) },
    })
    ranges.push([m.index, m.index + m[0].length])
  }
  if (!toolCalls.length) return { toolCalls: [], content: src.trim() }
  let cleaned = ''
  let cursor = 0
  for (const [s, e] of ranges) {
    cleaned += src.slice(cursor, s)
    cursor = e
  }
  cleaned += src.slice(cursor)
  cleaned = cleaned.replace(/```(?:xml|json)?\s*```/gi, '').replace(/\n{3,}/g, '\n\n').trim()
  return { toolCalls, content: cleaned }
}

export function createToolAwareDeltaFilter (onCleanDelta) {
  let emitted = ''
  let frozen = false
  const tag = '<tool_call'
  const fencePrefixes = ['```xml\n<tool_call', '```json\n<tool_call', '```\n<tool_call', '```xml\r\n<tool_call', '```json\r\n<tool_call', '```\r\n<tool_call']
  const partialPrefixes = [tag, ...fencePrefixes]
  const findHoldback = (full) => {
    const low = full.toLowerCase()
    let cut = full.length
    for (const fp of fencePrefixes) {
      const idx = low.indexOf(fp)
      if (idx >= 0 && idx < cut) cut = idx
    }
    const iTag = low.indexOf(tag)
    if (iTag >= 0 && iTag < cut) cut = iTag
    if (cut < full.length) return { cut, hit: true }
    // 检查末尾是否出现 <tool_call 或 ```xml/```json 代码围栏引导的不完整前缀
    let hold = 0
    for (const pfx of partialPrefixes) {
      const maxCheck = Math.min(full.length, pfx.length - 1)
      for (let len = maxCheck; len >= 1; len--) {
        if (low.endsWith(pfx.slice(0, len))) {
          if (len > hold) hold = len
          break
        }
      }
    }
    return { cut: full.length - hold, hit: false }
  }
  return {
    push (fullText) {
      if (frozen) return
      const full = String(fullText || '')
      if (!full) return
      const { cut, hit } = findHoldback(full)
      if (hit) frozen = true
      const safe = full.slice(0, cut)
      if (safe.length > emitted.length && safe.startsWith(emitted)) {
        const piece = safe.slice(emitted.length)
        emitted = safe
        if (piece && typeof onCleanDelta === 'function') onCleanDelta(piece)
      }
    },
    getStreamedContent () { return emitted },
    isFrozen () { return frozen },
  }
}

export function deriveCdpConvKey (messages, payload = {}, { stripAcp = false } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const firstUser = list.find((m) => String(m?.role || '') === 'user' && extractMessageText(m, { stripAcp }))
  const firstText = extractMessageText(firstUser || list[0], { stripAcp }).slice(0, 600)
  const explicit = String(
    payload?.session_id || payload?.sessionId || payload?.conversation_id || payload?.prompt_cache_key ||
    payload?.metadata?.session_id || payload?.user || ''
  ).trim()
  const h = createHash('sha1').update(`${explicit}|${firstText}`).digest('hex').slice(0, 20)
  return `conv_${h}`
}

export function detectCdpTitleGeneration (messages, { stripAcp = false } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const sysText = list.filter((m) => String(m?.role || '') === 'system').map((m) => extractMessageText(m, { stripAcp })).join('\n')
  if (sysText && TITLE_SYS_RE.test(sysText)) return true
  const lastUser = [...list].reverse().find((m) => String(m?.role || '') === 'user')
  const u = extractMessageText(lastUser || {}, { stripAcp })
  return u.length > 0 && u.length < 200 && TITLE_USER_RE.test(u)
}

export function deriveCdpLocalTitle (messages, { stripAcp = false } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const users = list.filter((m) => String(m?.role || '') === 'user').map((m) => extractMessageText(m, { stripAcp })).filter(Boolean)
  let raw = users.find((u) => !/标题|title/i.test(u.slice(0, 30))) || users[users.length - 1] || '新对话'
  raw = raw.replace(/<[^>]+>/g, ' ').replace(/生成.{0,8}标题[\s\S]*$/g, '').replace(/请.*标题/g, '').replace(/\s+/g, ' ').trim()
  if (!raw) raw = '新对话'
  return raw.slice(0, 24)
}

export function detectUnsupportedCdpToolRequest (payload) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const hasTools = Array.isArray(p.tools) && p.tools.length > 0
  const tc = p.tool_choice
  if (hasTools && (tc === 'required' || (tc && typeof tc === 'object' && tc.type === 'function'))) {
    return { unsupported: true, reason: 'tool_choice_required' }
  }
  const msgs = Array.isArray(p.messages) ? p.messages : []
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue
    if (String(m.role || '') === 'tool') return { unsupported: true, reason: 'tool_history_present' }
    if (String(m.role || '') === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      return { unsupported: true, reason: 'tool_calls_history_present' }
    }
  }
  return { unsupported: false, reason: '' }
}

export function estimateCdpTokens (text) {
  const s = String(text || '')
  if (!s) return 0
  let cjk = 0
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if ((code >= 0x4E00 && code <= 0x9FFF) || (code >= 0x3000 && code <= 0x303F) || (code >= 0xFF00 && code <= 0xFFEF)) cjk++
  }
  return Math.max(1, Math.round(cjk * 0.75 + (s.length - cjk) * 0.28))
}

export function parseRateMultiplier (rate) {
  const m = String(rate || '').trim().match(/^(\d+(?:\.\d+)?)x$/i)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) && n >= 0 ? n : null
}

// ---------------------------------------------------------------------------
// ASCII 安全响应头与 OpenAI Chat SSE / JSON 输出器
// ---------------------------------------------------------------------------
export function sanitizeAsciiHeaderValue (val) {
  const s = String(val ?? '').replace(/[\r\n]+/g, '').trim()
  return ASCII_HEADER_VAL_RE.test(s) ? s : ''
}

function collectValidHeaders (extraHeaders) {
  const out = {}
  if (!extraHeaders || typeof extraHeaders !== 'object') return out
  for (const [k, v] of Object.entries(extraHeaders)) {
    const name = String(k || '').trim()
    if (!name || !SAFE_HEADER_NAME_RE.test(name)) continue
    const cleanV = sanitizeAsciiHeaderValue(v)
    if (!cleanV) continue
    out[name] = cleanV
  }
  return out
}

export function applyExtraHeaders (res, extraHeaders) {
  if (!res || res.headersSent || typeof res.setHeader !== 'function') return
  const valid = collectValidHeaders(extraHeaders)
  for (const [k, v] of Object.entries(valid)) {
    try { res.setHeader(k, v) } catch { /* ignore invalid mock header */ }
  }
}

export function makeChatSseWriter (res, modelName, { extraHeaders } = {}) {
  const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  let pendingHeaders = collectValidHeaders(extraHeaders)
  let started = false
  let ended = false
  const chunk = (delta, finish = null, usage = null) => {
    const obj = {
      id,
      object: 'chat.completion.chunk',
      created,
      model: modelName,
      choices: usage && !delta && !finish ? [] : [{ index: 0, delta: delta || {}, finish_reason: finish }],
    }
    if (usage) obj.usage = usage
    return `data: ${JSON.stringify(obj)}\n\n`
  }
  const ensureStart = (hdrs = null) => {
    if (started || ended || res?.writableEnded) return
    if (hdrs) pendingHeaders = { ...pendingHeaders, ...collectValidHeaders(hdrs) }
    started = true
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...pendingHeaders,
    })
    res.write(chunk({ role: 'assistant', content: '' }))
  }
  return {
    get started () { return started },
    get ended () { return ended },
    setExtraHeaders (hdrs) {
      if (started) return
      pendingHeaders = { ...pendingHeaders, ...collectValidHeaders(hdrs) }
    },
    writeDelta (piece) {
      if (!piece || ended || res?.writableEnded) return
      ensureStart()
      res.write(chunk({ content: piece }))
    },
    finish ({ remaining = '', toolCalls = null, usage = null, extraHeaders: finishHeaders = null, finishReason = null } = {}) {
      if (ended || res?.writableEnded) return
      ensureStart(finishHeaders)
      if (remaining) {
        const lines = String(remaining).split('\n')
        for (let i = 0; i < lines.length; i++) {
          const part = lines[i] + (i < lines.length - 1 ? '\n' : '')
          if (part) res.write(chunk({ content: part }))
        }
      }
      const hasCalls = Array.isArray(toolCalls) && toolCalls.length > 0
      if (hasCalls) {
        res.write(chunk({
          tool_calls: toolCalls.map((tc, index) => ({
            index,
            id: tc.id,
            type: 'function',
            function: tc.function,
          })),
        }, null))
        res.write(chunk({}, 'tool_calls'))
      } else {
        res.write(chunk({}, finishReason || 'stop'))
      }
      if (usage) res.write(chunk(null, null, usage))
      res.write('data: [DONE]\n\n')
      res.end()
      ended = true
    },
    abort (err = null) {
      if (ended || res?.writableEnded || !started) return
      try {
        const msg = typeof err === 'string'
          ? err
          : (err?.message ? String(err.message) : 'stream aborted before completion')
        const code = (err && typeof err === 'object' && err.code) ? String(err.code) : 'stream_aborted'
        res.write(`data: ${JSON.stringify({ error: { message: msg, type: 'stream_error', code } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      } catch { /* ignore closed socket */ }
      ended = true
    },
  }
}

export function writeChatTextResponse (res, write, modelName, stream, text, usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, extraHeaders = null, toolCalls = null, finishReason = null) {
  const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`
  const created = Math.floor(Date.now() / 1000)
  const content = String(text || '')
  const hasCalls = Array.isArray(toolCalls) && toolCalls.length > 0
  if (stream === true) {
    const sse = makeChatSseWriter(res, modelName, { extraHeaders })
    sse.finish({ remaining: content, toolCalls: hasCalls ? toolCalls : null, usage, finishReason })
    return
  }
  applyExtraHeaders(res, extraHeaders)
  return write(res, 200, {
    id,
    object: 'chat.completion',
    created,
    model: modelName,
    choices: [{
      index: 0,
      message: hasCalls
        ? { role: 'assistant', content: content ? content : null, tool_calls: toolCalls }
        : { role: 'assistant', content },
      finish_reason: hasCalls ? 'tool_calls' : (finishReason || 'stop'),
    }],
    usage,
  })
}
