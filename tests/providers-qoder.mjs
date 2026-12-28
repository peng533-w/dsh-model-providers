// tests/providers-qoder.mjs —— core/providers/qoder.js 离线自测（不联网）
//
// 覆盖：
//   1) qoderEncodeBody 确定性与输出长度（等于 base64 长度）
//   2) qoderDecodeBody 逆运算可还原原 JSON
//   3) OpenAI messages -> 上游 messages 的映射（system/user/assistant(带 tool_calls)/tool）
//   4) 无凭据时 buildQoderEntry 返回 null
//
// 退出码 0/1，末尾打印 "N passed, M failed"。

import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { qoderEncodeBody, qoderDecodeBody, mapOpenAIMessages, buildQoderEntry, buildQoderEntries, serveQoderChat } from '../core/providers/qoder.js'

let pass = 0
let fail = 0
const test = async (name, fn) => {
  try {
    await fn()
    pass++
    console.log('  ✓ ' + name)
  } catch (err) {
    fail++
    console.log('  ✗ ' + name + ' — ' + (err && err.message ? err.message : err))
  }
}

console.log('providers-qoder')

// 1) 编码确定性 + 长度 ------------------------------------------------------
await test('qoderEncodeBody 同输入同输出', () => {
  const input = JSON.stringify({ a: 1, b: '中文内容', c: [1, 2, 3] })
  const a = qoderEncodeBody(input)
  const b = qoderEncodeBody(input)
  assert.equal(a, b, '两次编码结果应一致')
  assert.equal(typeof a, 'string')
})

await test('qoderEncodeBody 输出长度等于 base64 长度', () => {
  const samples = ['{}', 'a', 'hello world', JSON.stringify({ x: 'y'.repeat(50) })]
  for (const s of samples) {
    const b64len = Buffer.from(s).toString('base64').length
    assert.equal(qoderEncodeBody(s).length, b64len, `长度应等于 base64 长度（${s.slice(0, 8)}…）`)
  }
})

await test('qoderEncodeBody 不等于原始 base64（确有置换/重排）', () => {
  const s = JSON.stringify({ message: 'the quick brown fox jumps over the lazy dog' })
  assert.notEqual(qoderEncodeBody(s), Buffer.from(s).toString('base64'))
})

// 2) 解码逆运算 -------------------------------------------------------------
await test('qoderDecodeBody 可还原原始 JSON 文本', () => {
  const obj = { role: 'user', content: '你好，Qoder！', n: 42, nested: { ok: true }, arr: [1, 2, 3, 4] }
  const json = JSON.stringify(obj)
  const encoded = qoderEncodeBody(json)
  const decoded = qoderDecodeBody(encoded)
  assert.equal(decoded, json)
  assert.deepEqual(JSON.parse(decoded), obj)
})

await test('qoderDecodeBody 对多种长度往返一致', () => {
  for (const len of [0, 1, 2, 3, 4, 5, 6, 7, 17, 128, 1000]) {
    const s = 'think'.repeat(Math.ceil(len / 5)).slice(0, len)
    assert.equal(qoderDecodeBody(qoderEncodeBody(s)), s, `长度 ${len} 往返失败`)
  }
})

// 3) messages 映射 ----------------------------------------------------------
await test('mapOpenAIMessages: system', () => {
  const out = mapOpenAIMessages([{ role: 'system', content: '你是助手' }])
  assert.deepEqual(out, [{ role: 'system', content: '你是助手' }])
})

await test('mapOpenAIMessages: user', () => {
  const out = mapOpenAIMessages([{ role: 'user', content: '你好' }])
  assert.deepEqual(out, [{ role: 'user', content: '你好' }])
})

await test('mapOpenAIMessages: assistant 带 tool_calls', () => {
  const out = mapOpenAIMessages([{
    role: 'assistant',
    content: null,
    tool_calls: [{
      id: 'call_1',
      type: 'function',
      function: { name: 'get_weather', arguments: '{"city":"上海"}' },
    }],
  }])
  assert.equal(out.length, 1)
  assert.equal(out[0].role, 'assistant')
  assert.ok(Array.isArray(out[0].tool_calls))
  assert.equal(out[0].tool_calls[0].id, 'call_1')
  assert.equal(out[0].tool_calls[0].type, 'function')
  assert.equal(out[0].tool_calls[0].function.name, 'get_weather')
  assert.equal(out[0].tool_calls[0].function.arguments, '{"city":"上海"}')
})

await test('mapOpenAIMessages: tool 结果', () => {
  const out = mapOpenAIMessages([{ role: 'tool', tool_call_id: 'call_1', content: '晴，26℃' }])
  assert.deepEqual(out, [{ role: 'tool', tool_call_id: 'call_1', content: '晴，26℃' }])
})

await test('mapOpenAIMessages: 多角色串联顺序', () => {
  const out = mapOpenAIMessages([
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'tool', tool_call_id: 'c1', content: 't1' },
  ])
  assert.deepEqual(out.map((m) => m.role), ['system', 'user', 'assistant', 'tool'])
})

// 4) 无凭据 -> buildQoderEntry 返回 null ------------------------------------
await test('无凭据时 buildQoderEntry 返回 null', async () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-empty-'))
  try {
    const entry = await buildQoderEntry({
      modelHome: emptyDir,
      dshHome: emptyDir,
      disabled: new Set(),
      pickChannelModels: async () => [{ id: 'qmodel_latest', name: 'qmodel_latest' }],
      qoderDataDir: emptyDir, // 指向空目录，确保不会有凭据
    })
    assert.equal(entry, null)
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true })
  }
})

await test('disabled 含 qoder 时返回 null', async () => {
  const entry = await buildQoderEntry({
    modelHome: os.tmpdir(),
    dshHome: os.tmpdir(),
    disabled: new Set(['qoder']),
    pickChannelModels: async () => [{ id: 'x' }],
  })
  assert.equal(entry, null)
})

// 5) profileDir 扫描与双区 qoder / qoder-global -------------------------------
await test('profileDir/.dsh-qoder-connect 双区发现（含 catalog 兜底）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qoder-prof-'))
  try {
    const qDir = path.join(root, 'profiles', 'desktop', '.dsh-qoder-connect')
    fs.mkdirSync(path.join(qDir, 'state'), { recursive: true })
    fs.writeFileSync(path.join(qDir, '.qoder-auth.json'), JSON.stringify({ activeId: 'a', credentials: [{ id: 'a', pat: 'pat-cn' }] }))
    fs.writeFileSync(path.join(qDir, '.qoder-global-auth.json'), JSON.stringify({ activeId: 'b', credentials: [{ id: 'b', pat: 'pat-gl' }] }))
    fs.writeFileSync(path.join(qDir, 'state', '.qoder-catalog.json'), JSON.stringify({ entries: { a: { models: [{ id: 'qmodel_latest', name: 'Qwen4-Max', contextWindow: 200000, billing: { credits: 'x0.4' } }] } } }))
    fs.writeFileSync(path.join(qDir, 'state', '.qoder-global-catalog.json'), JSON.stringify({ entries: { b: { models: [{ id: 'ultimate', name: 'Ultimate', contextWindow: 200000, billing: { credits: 'x0.8' } }] } } }))
    const entries = await buildQoderEntries({ modelHome: root, dshHome: root, disabled: new Set(), pickChannelModels: () => [] })
    assert.equal(entries.length, 2)
    assert.equal(entries[0].name, 'qoder')
    assert.equal(entries[1].name, 'qoder-global')
    assert.equal(entries[0].models[0].raw, 'qmodel_latest')
    assert.equal(entries[1].models[0].raw, 'ultimate')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// 6) 401 重换 jobToken 重试一次 & retryAfterSeconds → HTTP 429 ----------------
await test('401 重试与 retryAfterSeconds 映射为 429 + Retry-After', async () => {
  let chatCalls = 0
  let last = null
  const rlHeaders = {}
  const mockFetch = async () => {
    chatCalls++
    if (chatCalls === 1) return new Response('unauth', { status: 401 })
    return new Response(JSON.stringify({ retryAfterSeconds: 18 }), { status: 429 })
  }
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => String(url).includes('jobToken/exchange')
    ? new Response(JSON.stringify({ token: 'jt-new' }), { status: 200 })
    : new Response(JSON.stringify({ id: 'u1' }), { status: 200 })
  try {
    await serveQoderChat({
      payload: { model: 'fast', messages: [{ role: 'user', content: 'hi' }], stream: false },
      entry: {
        fetchImpl: mockFetch,
        adapter: { credentials: { pat: 'pat-1', region: 'china', machineId: 'm1', jobToken: 'jt-old', jobTokenAt: Date.now(), userID: 'u1' } },
      },
      res: { headersSent: false, writableEnded: false, destroyed: false, setHeader (k, v) { rlHeaders[k] = v } },
      writeJson: (_r, status, obj) => { last = { status, obj } },
    })
  } finally {
    globalThis.fetch = origFetch
  }
  assert.equal(chatCalls, 2)
  assert.equal(last?.status, 429)
  assert.equal(rlHeaders['Retry-After'], '18')
})

await test('SSE 403 isQueued/10605 映射为 HTTP 429', async () => {
  let last = null
  const sseBody = 'data: {"statusCodeValue":403,"body":"{\\"code\\":\\"403\\",\\"message\\":\\"{\\\\\\"code\\\\\\":\\\\\\"10605\\\\\\",\\\\\\"message\\\\\\":\\\\\\"{\\\\\\\\\\\\\\"errorCode\\\\\\\\\\\\\\":0,\\\\\\\\\\\\\\"isQueued\\\\\\\\\\\\\\":true}\\\\\\"}\\"}"}\n\n'
  const mockFetch = async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  await serveQoderChat({
    payload: { model: 'ultimate', messages: [{ role: 'user', content: 'hi' }], stream: false },
    entry: {
      fetchImpl: mockFetch,
      adapter: { credentials: { pat: 'pat-q', region: 'global', machineId: 'm1', jobToken: 'jt-ok', jobTokenAt: Date.now(), userID: 'u1' } },
    },
    res: { headersSent: false, writableEnded: false, destroyed: false, setHeader () {} },
    writeJson: (_r, status, obj) => { last = { status, obj } },
  })
  assert.equal(last?.status, 429)
  assert.equal(last?.obj?.error?.type, 'rate_limit_error')
  assert.ok(!String(last?.obj?.error?.message || '').includes('403'), '错误文案不应透出 403，避免宿主误判 AUTH')
})

await test('流式 SSE 403 isQueued/10605 在 writeHead(200) 前返回 HTTP 429 + Retry-After', async () => {
  let last = null
  let headStatus = null
  const rlHeaders = {}
  const innerDetail = JSON.stringify({ isQueued: true, modelKey: 'qmodel_latest', retryAfterSeconds: 30, subCode: 'RESOURCE_LIMIT', waitTime: 30 })
  const innerMsg = JSON.stringify({ code: '10605', message: innerDetail, subCode: 'RESOURCE_LIMIT' })
  const bodyStr = JSON.stringify({ code: '403', message: innerMsg })
  const sseBody = 'data: ' + JSON.stringify({ statusCodeValue: 403, body: bodyStr }) + '\n\n'
  const mockFetch = async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader (k, v) { rlHeaders[k] = v },
    writeHead (st) { headStatus = st; this.headersSent = true },
    write () { return true },
    end () { this.writableEnded = true },
  }
  await serveQoderChat({
    payload: { model: 'qmodel_latest', messages: [{ role: 'user', content: 'hi' }], stream: true },
    entry: {
      fetchImpl: mockFetch,
      adapter: { credentials: { pat: 'pat-q', region: 'china', machineId: 'm1', jobToken: 'jt-ok', jobTokenAt: Date.now(), userID: 'u1' } },
    },
    res,
    writeJson: (_r, status, obj) => { last = { status, obj }; res.headersSent = true },
  })
  assert.equal(headStatus, null, '首包即排队错误时不应发出 HTTP 200 SSE 头')
  assert.equal(last?.status, 429)
  assert.equal(rlHeaders['Retry-After'], '30')
  assert.equal(last?.obj?.error?.type, 'rate_limit_error')
  assert.equal(last?.obj?.error?.retry_after_seconds, 30)
  const msg = String(last?.obj?.error?.message || '')
  assert.ok(msg.includes('10605') && msg.includes('qmodel_latest') && msg.includes('排队'), `文案应清晰说明排队: ${msg}`)
  assert.ok(!msg.includes('403'), `文案不应含 403: ${msg}`)
})

await test('流式 SSE 正常响应在预读首包后完整输出所有分片', async () => {
  const chunks = []
  let headStatus = null
  let ended = ''
  const e1 = JSON.stringify({ choices: [{ delta: { content: '你好' } }] })
  const e2 = JSON.stringify({ choices: [{ delta: { content: '世界' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })
  const sseBody = `data: ${e1}\n\ndata: ${e2}\n\ndata: [DONE]\n\n`
  const mockFetch = async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const res = {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader () {},
    writeHead (st) { headStatus = st; this.headersSent = true },
    write (s) { chunks.push(String(s)); return true },
    end (s = '') { ended = String(s); this.writableEnded = true },
  }
  await serveQoderChat({
    payload: { model: 'qmodel_latest', messages: [{ role: 'user', content: 'hi' }], stream: true },
    entry: {
      fetchImpl: mockFetch,
      adapter: { credentials: { pat: 'pat-q', region: 'china', machineId: 'm1', jobToken: 'jt-ok', jobTokenAt: Date.now(), userID: 'u1' } },
    },
    res,
    writeJson: () => { throw new Error('正常流不应调用 writeJson') },
  })
  assert.equal(headStatus, 200)
  const joined = chunks.join('')
  assert.ok(joined.includes('你好') && joined.includes('世界'), `首包与后续分片应均已输出: ${joined}`)
  assert.ok(ended.includes('[DONE]'))
})

// 汇总 ----------------------------------------------------------------------
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
