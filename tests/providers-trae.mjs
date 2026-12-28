// tests/providers-trae.mjs — Trae 适配模块离线自测（退出码 0/1）
// 覆盖：messages 映射 / tools.parameters stringify / session_id uuid 且每次不同 /
//       无凭据 buildTraeEntry 返回 null / 覆盖凭据可生成 entry 契约 / 非流式聚合 / 502 / 流式补 [DONE]
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildTraeEntry,
  buildTraeEntries,
  buildTraeBody,
  mapTraeMessages,
  mapTraeTools,
  serveTraeChat,
} from '../core/providers/trae.js'

let pass = 0
let fail = 0
const t = (name, ok, extra) => {
  if (ok) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : extra) }
}

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// ---------------------------------------------------------------------------
// 1) messages 映射
// ---------------------------------------------------------------------------
const originalMessages = [
  { role: 'developer', content: 'You are helpful.' },
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: 'yo', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
  { role: 'tool', content: 'tool-result', tool_call_id: 'c1' },
]
const mapped = mapTraeMessages(originalMessages)

t('string content → 分片数组', Array.isArray(mapped[1].content) && mapped[1].content.length === 1 && mapped[1].content[0].type === 'text' && mapped[1].content[0].text === 'hi')
t('developer → system', mapped[0].role === 'system')
t('assistant tool_calls.function → function_call', !!mapped[2].tool_calls?.[0]?.function_call && mapped[2].tool_calls[0].function === undefined)
t('tool 角色保留 tool_call_id', mapped[3].role === 'tool' && mapped[3].tool_call_id === 'c1')
t('不修改传入 messages', originalMessages[0].role === 'developer' && typeof originalMessages[1].content === 'string' && !!originalMessages[2].tool_calls[0].function)

// tool 缺 tool_call_id 应报错
let threw = false
try { mapTraeMessages([{ role: 'tool', content: 'x' }]) } catch { threw = true }
t('tool 缺 tool_call_id 抛错', threw)

// ---------------------------------------------------------------------------
// 2) tools.parameters 被 JSON.stringify
// ---------------------------------------------------------------------------
const tools = mapTraeTools([{
  type: 'function',
  function: { name: 'f', description: 'd', parameters: { type: 'object', properties: { x: { type: 'string' } } } },
}])
let paramsObj = null
try { paramsObj = JSON.parse(tools[0].function.parameters) } catch { paramsObj = null }
t('tools.parameters 被 JSON.stringify', typeof tools[0].function.parameters === 'string' && paramsObj && paramsObj.type === 'object')

// ---------------------------------------------------------------------------
// 3) session_id 合法 uuid 且每次不同；body 契约
// ---------------------------------------------------------------------------
const b1 = buildTraeBody({ model: 'glm-5.2', messages: [{ role: 'user', content: 'a' }] }, {})
const b2 = buildTraeBody({ model: 'glm-5.2', messages: [{ role: 'user', content: 'b' }] }, {})
t('session_id 是合法 uuid', uuidRe.test(b1.session_id))
t('每次调用 session_id 不同', b1.session_id !== b2.session_id)
t('body.stream 恒为 true', b1.stream === true)
t('config_name === model', b1.config_name === b1.model && b1.model === 'glm-5.2')
t('默认 function 为 solo_work_lite', b1.function === 'solo_work_lite')

// ---------------------------------------------------------------------------
// 4) 无凭据时 buildTraeEntry 返回 null
// ---------------------------------------------------------------------------
const emptyHome = mkdtempSync(join(tmpdir(), 'trae-home-'))
const emptyModel = mkdtempSync(join(tmpdir(), 'trae-model-'))
const modelStub = () => [{ raw: 'glm-5.2', alias: 'trae/glm-5.2', displayName: 'Trae glm-5.2' }]

const noCredEntry = await buildTraeEntry({
  modelHome: emptyModel, dshHome: emptyModel, home: emptyHome,
  disabled: new Set(), pickChannelModels: modelStub,
})
t('无凭据 buildTraeEntry 返回 null', noCredEntry === null)

// ---------------------------------------------------------------------------
// 5) 手动覆盖凭据可生成 entry（channel-auth-methods.json）
// ---------------------------------------------------------------------------
const modelHome2 = mkdtempSync(join(tmpdir(), 'trae-model2-'))
writeFileSync(join(modelHome2, 'channel-auth-methods.json'), JSON.stringify({
  channels: {
    trae: {
      active: 'secondary',
      primary: { method: 'local_token' },
      secondary: { method: 'manual_token', accessToken: 'tok-manual-123', region: 'cn', label: '手动' },
    },
  },
}), 'utf8')

const entry = await buildTraeEntry({
  modelHome: modelHome2, dshHome: modelHome2, home: emptyHome,
  disabled: new Set(), pickChannelModels: modelStub,
})
t('手动覆盖凭据可生成 entry', !!entry && entry.adapter?.credentials?.token === 'tok-manual-123' && entry.adapter.credentials.source === 'channel-auth-methods.json')
t('entry 契约字段', !!entry &&
  entry.name === 'trae' &&
  entry.label === 'Trae CN' &&
  entry.baseUrl === 'https://trae-api-cn.mchost.guru' &&
  entry.key === '' &&
  entry.forceStream === true &&
  entry.isChannel === true &&
  entry.adapterName === 'trae' &&
  typeof entry.adapter.serve === 'function')

// 双区 trae + trae-global
const modelHomeDual = mkdtempSync(join(tmpdir(), 'trae-dual-'))
writeFileSync(join(modelHomeDual, 'channel-auth-methods.json'), JSON.stringify({
  channels: {
    trae: { active: 'primary', primary: { method: 'manual_token', accessToken: 'tok-cn-1', region: 'cn' } },
    'trae-global': { active: 'primary', primary: { method: 'manual_token', accessToken: 'tok-ai-1', region: 'ai' } },
  },
}), 'utf8')
const dualEntries = await buildTraeEntries({
  modelHome: modelHomeDual, dshHome: modelHomeDual, home: emptyHome,
  disabled: new Set(), pickChannelModels: (sid) => [{ raw: 'glm-5.2', alias: `${sid}/glm-5.2`, displayName: sid }],
})
t('双区返回 trae 与 trae-global', dualEntries.length === 2 &&
  dualEntries.some((e) => e.name === 'trae' && e.baseUrl === 'https://trae-api-cn.mchost.guru') &&
  dualEntries.some((e) => e.name === 'trae-global' && e.baseUrl === 'https://coresg-normal.trae.ai'))
rmSync(modelHomeDual, { recursive: true, force: true })

const disabledEntry = await buildTraeEntry({
  modelHome: modelHome2, dshHome: modelHome2, home: emptyHome,
  disabled: new Set(['trae']), pickChannelModels: modelStub,
})
t('disabled 时返回 null', disabledEntry === null)

const noModelsEntry = await buildTraeEntry({
  modelHome: modelHome2, dshHome: modelHome2, home: emptyHome,
  disabled: new Set(), pickChannelModels: () => [],
})
t('模型为空时返回 null', noModelsEntry === null)

// ---------------------------------------------------------------------------
// 6) serveTraeChat：非流式聚合 / 502 / 流式补 [DONE]
// ---------------------------------------------------------------------------
const origFetch = globalThis.fetch
const fakeEntry = { baseUrl: 'https://api.trae.cn', adapter: { credentials: { token: 'tok-manual-123' } } }

try {
  // 非流式聚合
  let captured = null
  const upstreamSse = [
    'data: {"id":"c1","object":"chat.completion.chunk","model":"glm-5.2","choices":[{"index":0,"delta":{"content":"Hello "}}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"content":"world"},"finish_reason":"stop"}]}\n\n',
    'event: token_usage\ndata: {"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}\n\n',
    'data: [DONE]\n\n',
  ].join('')
  globalThis.fetch = async (url, opts) => {
    captured = { url, opts }
    return new Response(upstreamSse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  let last = null
  const writeJson = (res, status, obj) => { last = { status, obj } }
  await serveTraeChat({
    payload: { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], stream: false },
    entry: fakeEntry, res: {}, writeJson,
  })
  t('非流式聚合 content', last?.status === 200 && last.obj.choices[0].message.content === 'Hello world')
  t('非流式含 usage', last?.obj.usage?.prompt_tokens === 7 && last.obj.usage?.total_tokens === 9)
  t('上游请求体为 stream:true', !!captured && captured.opts.body.includes('"stream":true'))
  t('Authorization 使用 Cloud-IDE-JWT', !!captured && /^Cloud-IDE-JWT\s+tok-manual-123$/.test(captured.opts.headers.Authorization))
  t('请求发往 llm_utils_chat', !!captured && captured.url === 'https://api.trae.cn/api/agent/v3/llm_utils_chat')

  // 4011 → HTTP 429 + Retry-After（含 access_rejected [U002] 明确文案）
  globalThis.fetch = async () => new Response('{"code":4011,"message":"access_rejected [U002]"}', { status: 403 })
  last = null
  const rlHeaders = {}
  await serveTraeChat({
    payload: { model: 'glm-5.2', messages: [] },
    entry: fakeEntry,
    res: { headersSent: false, setHeader (k, v) { rlHeaders[k] = v } },
    writeJson,
  })
  t('上游 4011 access_rejected → HTTP 429 + Retry-After + 准确文案',
    last?.status === 429 &&
    last.obj?.error?.type === 'rate_limit_error' &&
    last.obj?.error?.upstream_code === 4011 &&
    String(last.obj?.error?.message || '').includes('access_rejected [U002]') &&
    !!rlHeaders['Retry-After'])

  // 非 200 → 502 upstream_error
  globalThis.fetch = async () => new Response('boom', { status: 503 })
  last = null
  await serveTraeChat({
    payload: { model: 'glm-5.2', messages: [] }, entry: fakeEntry, res: {}, writeJson,
  })
  t('上游非 200 → 502 upstream_error', last?.status === 502 && last.obj?.error?.type === 'upstream_error')

  // 流式：规范化并补 [DONE]（含 function_call → function 归一化）
  globalThis.fetch = async () => new Response(
    'data: {"choices":[{"index":0,"delta":{"content":"Hi","tool_calls":[{"index":0,"id":"c1","function_call":{"name":"f","arguments":"{}"}}]}}]}\n\ndata: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
  const chunks = []
  const fakeRes = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    statusCode: 0,
    writeHead (status) { this.statusCode = status; this.headersSent = true },
    write (c) { chunks.push(String(c)); return true },
    end () { this.writableEnded = true },
  }
  await serveTraeChat({
    payload: { model: 'glm-5.2', messages: [], stream: true }, entry: fakeEntry, res: fakeRes, writeJson: () => {},
  })
  const textOut = chunks.join('')
  t('流式返回 SSE 归一化 tool_calls 并补 [DONE]', textOut.includes('data: [DONE]') && textOut.includes('"content":"Hi"') && textOut.includes('"function":{"name":"f"') && !textOut.includes('"function_call"') && fakeRes.statusCode === 200)
} finally {
  globalThis.fetch = origFetch
  rmSync(emptyHome, { recursive: true, force: true })
  rmSync(emptyModel, { recursive: true, force: true })
  rmSync(modelHome2, { recursive: true, force: true })
}

console.log(`${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
