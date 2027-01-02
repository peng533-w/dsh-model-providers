// tests/trae-enhancements.mjs — Trae 增强（错误分类、工具解包、企业池、缓存回填、可插拔 agent-v3 加密骨架）隔离测试
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  TRAE_AGENT_V3_TASK_PATH,
  TRAE_CHAT_PATH,
  TRAE_REGION_GATEWAYS,
  classifyTraeError,
  mergeTraeToolArguments,
  unwrapTraeToolCall,
  fetchTraeSessionCacheUsage,
  resolveAgentV3Key,
  buildAgentV3TaskBody,
  encryptAgentV3TaskBody,
  decryptAgentV3TaskBody,
  buildAgentV3TaskHeaders,
  translateAgentV3Event,
  buildTraeEntries,
  serveTraeChat,
} from '../core/providers/trae.js'

let pass = 0
let fail = 0
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra || '') }
}

const makeRes = () => {
  const ee = new EventEmitter()
  ee.statusCode = 0
  ee.headers = {}
  ee.chunks = []
  ee.ended = false
  ee.setHeader = (k, v) => { ee.headers[String(k).toLowerCase()] = v }
  ee.writeHead = (s, h) => { ee.statusCode = s; Object.assign(ee.headers, h || {}) }
  ee.write = (c) => { ee.chunks.push(Buffer.isBuffer(c) ? c.toString('utf8') : String(c)); return true }
  ee.end = (c) => { if (c !== undefined) ee.write(c); ee.ended = true }
  return ee
}
const writeJson = (r, st, obj) => { r.writeHead(st, { 'content-type': 'application/json' }); r.end(JSON.stringify(obj)) }

// 1) 错误分类
{
  t('classifyTraeError 1001 -> 401 authentication', classifyTraeError(200, '{"code":1001}').kind === 'authentication')
  t('classifyTraeError 403+4011 -> 429 soft_rate', classifyTraeError(403, '{"code":4011}').status === 429 && classifyTraeError(403, '{"code":4011}').kind === 'soft_rate')
  t('classifyTraeError 403+4017 -> 429 soft_rate', classifyTraeError(403, '{"code":4017}').status === 429 && classifyTraeError(403, '{"code":4017}').kind === 'soft_rate')
  t('classifyTraeError 4008 -> 402 hard_credit', classifyTraeError(403, '{"code":4008}').status === 402 && classifyTraeError(403, '{"code":4008}').kind === 'hard_credit')
  t('classifyTraeError 429 -> 429 soft_rate', classifyTraeError(429, '').kind === 'soft_rate')
  t('classifyTraeError 500 -> server', classifyTraeError(500, '').kind === 'server')
}

// 2) 工具参数合并与还原
{
  const merged = mergeTraeToolArguments([
    JSON.stringify({ path: 'a.js', content: 'hel', n: 1 }),
    JSON.stringify({ content: 'hello', extra: ' world' }),
    JSON.stringify({ extra: '!' }),
  ])
  t('mergeTraeToolArguments 兼容前缀累积与增量拼接',
    merged.path === 'a.js' && merged.content === 'hello' && merged.extra === ' world!' && merged.n === 1,
    JSON.stringify(merged))

  const allowed = new Set(['read', 'bash'])
  t('unwrapTraeToolCall 过滤 __trae_client_tool_slot_*', unwrapTraeToolCall('__trae_client_tool_slot_1', {}, allowed).name === '')
  t('unwrapTraeToolCall 去掉 client_ 前缀', unwrapTraeToolCall('client_read', { path: 'x' }, allowed).name === 'read')
  const unwrapped = unwrapTraeToolCall('run_mcp', { tool_name: 'client_bash', args: '{"command":"ls"}' }, allowed)
  t('unwrapTraeToolCall 解包 run_mcp 并还原工具名与 JSON 参数',
    unwrapped.name === 'bash' && unwrapped.args.command === 'ls', JSON.stringify(unwrapped))
  t('unwrapTraeToolCall 拦截未允许工具', unwrapTraeToolCall('run_mcp', { tool_name: 'evil_tool', args: '{}' }, allowed).name === '')
}

// 3) 企业版 trae-enterprise（默认关、显式开）
{
  const tmp = mkdtempSync(join(tmpdir(), 'dmp-trae-ent-'))
  try {
    const fakeTok = 'eyJhbGciOiJIUzI1NiJ9.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, data: { user_id: 'u1' } })).toString('base64url') + '.sig'
    writeFileSync(join(tmp, '.trae-auth.cn.json'), JSON.stringify({ credentials: [{ accessToken: fakeTok, userId: 'u1' }] }))
    const offEntries = await buildTraeEntries({
      home: tmp,
      modelHome: tmp,
      pickChannelModels: (id) => (id === 'trae' || id === 'trae-enterprise') ? [{ raw: 'glm-5.2', alias: `${id}/glm-5.2` }] : [],
    })
    t('trae-enterprise 默认关闭', !offEntries.some((e) => e.name === 'trae-enterprise'))
    const onEntries = await buildTraeEntries({
      home: tmp,
      modelHome: tmp,
      enableEnterprise: true,
      pickChannelModels: (id) => (id === 'trae' || id === 'trae-enterprise') ? [{ raw: 'glm-5.2', alias: `${id}/glm-5.2` }] : [],
    })
    const ent = onEntries.find((e) => e.name === 'trae-enterprise')
    t('enableEnterprise=true 启用独立 trae-enterprise 通道',
      !!ent && ent.baseUrl === TRAE_REGION_GATEWAYS.enterprise && ent.region === 'enterprise',
      JSON.stringify(ent?.baseUrl))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// 4) 缓存用量回填（仅核对 input/output 一致时返回）
{
  const okHit = await fetchTraeSessionCacheUsage({
    sessionId: 's1',
    expectedPrompt: 1000,
    expectedCompletion: 200,
    fetchImpl: async () => new Response(JSON.stringify({ data: { extra_info: { input_tokens: 1000, output_tokens: 200, cache_read_token: 800 } } }), { status: 200 }),
  })
  const mismatch = await fetchTraeSessionCacheUsage({
    sessionId: 's1',
    expectedPrompt: 1000,
    expectedCompletion: 200,
    fetchImpl: async () => new Response(JSON.stringify({ data: { extra_info: { input_tokens: 999, output_tokens: 200, cache_read_token: 800 } } }), { status: 200 }),
  })
  t('fetchTraeSessionCacheUsage 一致时回填、不一致时拒绝错配', okHit === 800 && mismatch === null, JSON.stringify({ okHit, mismatch }))
}

// 5) 可插拔 AES-256-GCM 加密协议骨架（不内置密钥）
{
  t('resolveAgentV3Key 未配置时返回 null', resolveAgentV3Key({}, {}) === null)
  const testKey = randomBytes(32)
  t('resolveAgentV3Key 支持 hex 与 base64',
    resolveAgentV3Key({ agentV3Key: testKey.toString('hex') }, {})?.equals(testKey) === true &&
    resolveAgentV3Key({ agentV3Key: testKey.toString('base64') }, {})?.equals(testKey) === true)

  const body = buildAgentV3TaskBody({
    model: 'glm-5.2',
    reasoning_effort: 'high',
    messages: [{ role: 'system', content: 'be crisp' }, { role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'read', description: 'read file', parameters: { type: 'object' } } }],
  })
  t('buildAgentV3TaskBody 正确转换 raw_rules/user_input/mcp_tool_list/reasoning_effort_level',
    body.raw_rules === 'be crisp' && body.user_input.length === 1 && body.mcp_tool_list[0].name === 'read' && body.reasoning_effort_level === 'high')

  const plain = JSON.stringify(body)
  const enc = encryptAgentV3TaskBody(plain, testKey, { nowMs: 1700000000000 })
  const dec = decryptAgentV3TaskBody(enc.body, testKey, enc.pin, enc.requestedAt)
  t('encryptAgentV3TaskBody ↔ decryptAgentV3TaskBody 无损往返', dec === plain)
  let tamperRejected = false
  try { decryptAgentV3TaskBody(enc.body, testKey, enc.pin, '1700000000001') } catch { tamperRejected = true }
  t('AAD 时间戳篡改被 GCM 拒绝', tamperRejected === true)

  const headers = buildAgentV3TaskHeaders({ token: 'tok', userId: 'u1' }, enc)
  t('buildAgentV3TaskHeaders 含 X-Request-Pin / X-Requested-At / X-Harness',
    headers['X-Request-Pin'] === enc.pin && headers['X-Requested-At'] === enc.requestedAt && headers['X-Harness'] === '1')

  const ctx = { id: 'c1', created: 1, model: 'glm-5.2' }
  const allowed = new Set(['read'])
  t('translateAgentV3Event 转换 thought/text/tool_call/turn_completion',
    translateAgentV3Event('thought', { text: 'hmm' }, ctx, allowed).choices[0].delta.reasoning_content === 'hmm' &&
    translateAgentV3Event('text', { text: 'ok' }, ctx, allowed).choices[0].delta.content === 'ok' &&
    translateAgentV3Event('tool_call', { name: 'client_read', args: '{"path":"a"}' }, ctx, allowed).choices[0].delta.tool_calls[0].function.name === 'read' &&
    translateAgentV3Event('turn_completion', { has_tool_calls: true }, ctx, allowed).choices[0].finish_reason === 'tool_calls')
}

// 6) serveTraeChat 端到端：加密通道 / 明文回退 / 4011·4017·4008·1001 错误码
{
  const testKey = randomBytes(32)
  let seenUrl = ''
  let decryptedModel = ''
  const rEnc = makeRes()
  await serveTraeChat({
    payload: { model: 'glm-5.2', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    entry: {
      baseUrl: TRAE_REGION_GATEWAYS.cn,
      region: 'cn',
      agentV3Key: testKey.toString('hex'),
      adapter: { credentials: { token: 'fake', region: 'cn', userId: 'u1' } },
      fetchImpl: async (url, opts) => {
        seenUrl = String(url)
        const dec = JSON.parse(decryptAgentV3TaskBody(opts.body, testKey, opts.headers['X-Request-Pin'], opts.headers['X-Requested-At']))
        decryptedModel = dec.model
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(new TextEncoder().encode('event: text\ndata: {"text":"from-v3"}\n\nevent: turn_completion\ndata: {"finish_reason":"stop"}\n\n'))
            ctrl.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    },
    res: rEnc,
    writeJson,
  })
  t('serveTraeChat 配置 agentV3Key 时走加密 create_agent_task 并转回 OpenAI SSE',
    seenUrl.endsWith(TRAE_AGENT_V3_TASK_PATH) && decryptedModel === 'glm-5.2' && rEnc.statusCode === 200 && rEnc.chunks.join('').includes('from-v3'))

  // agent-v3 非流式：create_agent_task 事件经 translate 聚合为标准 chat.completion
  let v3PlainUrl = ''
  const rV3Plain = makeRes()
  await serveTraeChat({
    payload: {
      model: 'glm-5.2',
      stream: false,
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: {} } } }],
    },
    entry: {
      baseUrl: TRAE_REGION_GATEWAYS.cn,
      region: 'cn',
      agentV3Key: testKey.toString('hex'),
      adapter: { credentials: { token: 'fake', region: 'cn', userId: 'u1' } },
      fetchImpl: async (url) => {
        v3PlainUrl = String(url)
        const sse = [
          'event: thought\ndata: {"text":"hmm"}\n\n',
          'event: text\ndata: {"text":"ok"}\n\n',
          'event: text\ndata: {"text":"!"}\n\n',
          'event: tool_call\ndata: {"name":"client_read","args":"{\\"path\\":\\"a\\"}"}\n\n',
          'event: token_usage\ndata: {"prompt_tokens":100,"completion_tokens":10,"total_tokens":110}\n\n',
          'event: turn_completion\ndata: {"has_tool_calls":true}\n\n',
          'data: [DONE]\n\n',
        ].join('')
        const stream = new ReadableStream({
          start(ctrl) { ctrl.enqueue(new TextEncoder().encode(sse)); ctrl.close() },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    },
    res: rV3Plain,
    writeJson,
  })
  let v3Json = null
  try { v3Json = JSON.parse(rV3Plain.chunks.join('')) } catch { v3Json = null }
  let v3ArgsOk = false
  try { v3ArgsOk = JSON.parse(v3Json?.choices?.[0]?.message?.tool_calls?.[0]?.function?.arguments || 'null')?.path === 'a' } catch { v3ArgsOk = false }
  t('serveTraeChat agent-v3 非流式聚合为标准 chat.completion',
    v3PlainUrl.endsWith(TRAE_AGENT_V3_TASK_PATH) &&
    v3Json?.object === 'chat.completion' &&
    v3Json?.choices?.[0]?.message?.content === 'ok!' &&
    v3Json?.choices?.[0]?.message?.reasoning_content === 'hmm' &&
    v3Json?.choices?.[0]?.message?.tool_calls?.[0]?.function?.name === 'read' &&
    v3ArgsOk &&
    v3Json?.usage?.prompt_tokens === 100 &&
    v3Json?.choices?.[0]?.finish_reason === 'tool_calls')

  let plainUrl = ''
  const rPlain = makeRes()
  await serveTraeChat({
    payload: { model: 'glm-5.2', stream: false, messages: [{ role: 'user', content: 'hi' }] },
    entry: {
      baseUrl: TRAE_REGION_GATEWAYS.cn,
      region: 'cn',
      backfillCacheUsage: true,
      adapter: { credentials: { token: 'fake', region: 'cn', userId: 'u1' } },
      fetchImpl: async (url) => {
        plainUrl = plainUrl || String(url)
        if (String(url).includes('get_session_usage')) {
          return new Response(JSON.stringify({ data: { extra_info: { input_tokens: 100, output_tokens: 10, cache_read_token: 80 } } }), { status: 200 })
        }
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\nevent: token_usage\ndata: {"prompt_tokens":100,"completion_tokens":10,"total_tokens":110}\n\ndata: [DONE]\n\n'))
            ctrl.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    },
    res: rPlain,
    writeJson,
  })
  const plainJson = JSON.parse(rPlain.chunks.join(''))
  t('serveTraeChat 未配 key 时回退 llm_utils_chat 并支持缓存回填',
    plainUrl.endsWith(TRAE_CHAT_PATH) && plainJson.usage.prompt_tokens_details?.cached_tokens === 80)

  const errCases = [
    [403, '{"code":4011}', 429],
    [403, '{"code":4017}', 429],
    [403, '{"code":4008}', 402],
    [401, '{"code":1001}', 401],
  ]
  for (const [upSt, upBody, expectSt] of errCases) {
    const rErr = makeRes()
    await serveTraeChat({
      payload: { model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] },
      entry: {
        baseUrl: TRAE_REGION_GATEWAYS.cn,
        region: 'cn',
        adapter: { credentials: { token: 'fake', region: 'cn' } },
        fetchImpl: async () => new Response(upBody, { status: upSt }),
      },
      res: rErr,
      writeJson,
    })
    t(`serveTraeChat 错误映射 ${upSt} ${upBody} -> HTTP ${expectSt}`, rErr.statusCode === expectSt, `got ${rErr.statusCode}`)
  }
}

/* ── 7. POST /models/test 在仅启用 trae-cdp（关闭直连）时的自动回退与模型名映射 ── */
{
  const { mkdtempSync, rmSync, writeFileSync, mkdirSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createLocalControl } = await import('../core/index.js')
  const tmp = mkdtempSync(join(tmpdir(), 'dmp-trae-cdp-fb-'))
  const mHome = join(tmp, 'dsh-model')
  const dHome = join(tmp, 'dsh-home')
  mkdirSync(mHome, { recursive: true })
  mkdirSync(dHome, { recursive: true })
  let sentBody = null
  const origFetch = globalThis.fetch
  try {
    writeFileSync(join(mHome, 'config.json'), JSON.stringify({ traeCdpEnabled: true, exposeTraeDirect: false, port: 19934 }), 'utf8')
    writeFileSync(join(mHome, 'secrets.json'), JSON.stringify({ gatewayKey: 'sk-test-cdp-gw-1234' }), 'utf8')
    writeFileSync(join(mHome, 'channel-providers.json'), JSON.stringify({
      entries: [{ name: 'trae-cdp', baseUrl: 'http://127.0.0.1:9322', models: ['Seed-2.1-Turbo', 'GLM-5.3-Flash'] }],
    }), 'utf8')
    writeFileSync(join(mHome, 'trae-cdp-models.json'), JSON.stringify({
      current: 'Seed-2.1-Turbo',
      models: [{ name: 'Seed-2.1-Turbo', selectable: true }, { name: 'GLM-5.3-Flash', selectable: true }],
    }), 'utf8')
    const core = createLocalControl({ modelHome: mHome, dshHome: dHome, localGateway: { start: async () => ({ port: 19934 }), status: () => ({ port: 19934 }) } })
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/v1/chat/completions')) {
        sentBody = JSON.parse(init.body)
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404 })
    }
    const rOk = await core.handle('POST', '/models/test', { sourceId: 'trae', model: 'Doubao-Seed-2.1-Turbo' }, 'zh')
    t('POST /models/test 无 trae 直连时自动回退 trae-cdp 并映射 Doubao-Seed-2.1-Turbo -> Seed-2.1-Turbo',
      rOk.status === 200 && rOk.body?.ok === true && rOk.body?.via === 'trae-cdp' && sentBody?.model === 'trae-cdp/Seed-2.1-Turbo',
      JSON.stringify({ res: rOk.body, sentBody }))
    const rMiss = await core.handle('POST', '/models/test', { sourceId: 'trae', model: 'kimi-k2' }, 'zh')
    t('POST /models/test CDP 下拉不含该模型时提示清晰而非“未检测到可用凭据”',
      rMiss.status === 200 && rMiss.body?.ok === false && rMiss.body?.via === 'trae-cdp' && String(rMiss.body?.message || '').includes('下拉列表'),
      JSON.stringify(rMiss.body))
  } finally {
    globalThis.fetch = origFetch
    rmSync(tmp, { recursive: true, force: true })
  }
}

console.log(`TRAE ENHANCEMENTS RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
