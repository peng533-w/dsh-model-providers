// tests/providers-qwenwork.mjs — 千问办公适配模块纯离线自测（node 直接运行）
// 退出码：全部通过 0，否则 1；输出 "N passed, M failed"。

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildQwenworkEntry,
  buildQwenworkEntries,
  clearQwenworkSessionCache,
  createAnthropicToOpenAiTranslator,
  openaiToAnthropicRequest,
  serveQwenworkChat,
  shapeQwenworkPayload,
} from '../core/providers/qwenwork.js'

let passed = 0
let failed = 0

function check (name, cond, extra) {
  if (cond) {
    passed++
  } else {
    failed++
    console.error('  ✗ ' + name + (extra ? ' —— ' + extra : ''))
  }
}

async function main () {
  // ---- 用例 1：disabled 时返回 null ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'qwenwork-test-'))
    try {
      const entry = await buildQwenworkEntry({
        modelHome: dir,
        dshHome: dir,
        disabled: new Set(['qwenwork']),
        pickChannelModels: () => [{ id: 'a', raw: 'a', alias: 'qwenwork/a' }],
      })
      check('disabled 时返回 null', entry === null, 'got ' + JSON.stringify(entry))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // ---- 用例 2：伪造 auth-methods.json 覆盖值 ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'qwenwork-test-'))
    try {
      const fakeModels = [
        { id: 'flash', raw: 'flash', alias: 'qwenwork/flash' },
        { id: 'pro', raw: 'pro', alias: 'qwenwork/pro' },
        { id: 'qwen4-max', raw: 'qwen4-max', alias: 'qwenwork/qwen4-max' },
      ]
      // 故意带上末尾斜杠，验证 baseUrl 规范化后不以 / 结尾
      writeFileSync(join(dir, 'auth-methods.json'), JSON.stringify({
        sources: {
          qwenwork: {
            secondary: { method: 'manual_token', token: 'tok-abc-123', apiOrigin: 'https://gateway.qwenwork.cn/', deviceId: 'dev-42' },
          },
        },
      }), 'utf8')

      const entry = await buildQwenworkEntry({
        modelHome: dir,
        dshHome: dir,
        disabled: new Set(),
        pickChannelModels: (sid, prefix) => (sid === 'qwenwork' ? fakeModels : []),
      })

      check('覆盖值：entry 非空', !!entry)
      check('name 为 qwenwork', entry && entry.name === 'qwenwork')
      check('label 为 千问办公', entry && entry.label === '千问办公')
      check('baseUrl 正确', entry && entry.baseUrl === 'https://gateway.qwenwork.cn', 'got ' + (entry && entry.baseUrl))
      check('baseUrl 不以 / 结尾', entry && typeof entry.baseUrl === 'string' && !entry.baseUrl.endsWith('/'))
      check('key 为覆盖 token', entry && entry.key === 'tok-abc-123')
      check('isChannel 为 true', entry && entry.isChannel === true)
      check('forceStream 为 false', entry && entry.forceStream === false)
      check('extraHeaders App-Mode', entry && entry.extraHeaders && entry.extraHeaders['X-QwenWork-App-Mode'] === 'desktop')
      check('extraHeaders Device-Id', entry && entry.extraHeaders && entry.extraHeaders['X-QwenWork-Device-Id'] === 'dev-42')
      check('models 长度正确（3）', entry && Array.isArray(entry.models) && entry.models.length === 3, 'got ' + (entry && entry.models && entry.models.length))
      check('models 原样透传', entry && entry.models[0] === fakeModels[0])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // ---- 用例 3：shapeQwenworkPayload 最小规范化 ----
  {
    const original = {
      model: 'client-alias',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'f' } }],
      temperature: 0.3,
      max_tokens: 128,
      stream: true,
      stream_options: { include_usage: true },
      thinking: { type: 'enabled' },
      provider: 'foo',
      metadata: { a: 1 },
    }
    const snapshot = JSON.parse(JSON.stringify(original))
    const shaped = shapeQwenworkPayload(original, 'flash-upstream')

    check('payload：返回新对象', shaped !== original)
    check('payload：model 被替换', shaped.model === 'flash-upstream', 'got ' + shaped.model)
    check('payload：删除 thinking', !('thinking' in shaped))
    check('payload：删除 provider', !('provider' in shaped))
    check('payload：删除 metadata', !('metadata' in shaped))
    check('payload：保留 messages', Array.isArray(shaped.messages) && shaped.messages[0].content === 'hi')
    check('payload：保留 tools', Array.isArray(shaped.tools) && shaped.tools.length === 1)
    check('payload：保留 temperature', shaped.temperature === 0.3)
    check('payload：保留 max_tokens', shaped.max_tokens === 128)
    check('payload：保留 stream', shaped.stream === true)
    check('payload：保留 stream_options', !!shaped.stream_options && shaped.stream_options.include_usage === true)
    check('payload：原对象未被修改', JSON.stringify(original) === JSON.stringify(snapshot))

    // 未传上游模型名时不覆盖 model
    const shaped2 = shapeQwenworkPayload({ model: 'keep-me', thinking: 1 })
    check('payload：无上游模型时保留原 model', shaped2.model === 'keep-me')
    check('payload：无上游模型时仍删 thinking', !('thinking' in shaped2))
  }

  // ---- 用例 4：双站点 buildQwenworkEntries (.cn + .ai) ----
  {
    const dir = mkdtempSync(join(tmpdir(), 'qwenwork-dual-'))
    try {
      writeFileSync(join(dir, 'channel-auth-methods.json'), JSON.stringify({
        channels: {
          qwenwork: {
            active: 'primary',
            primary: { method: 'manual_token', token: 'tok-cn', apiOrigin: 'https://gateway.qwenwork.cn' },
          },
          'qwenwork-global': {
            active: 'primary',
            primary: { method: 'manual_token', token: 'tok-ai', apiOrigin: 'https://gateway.qwenwork.ai' },
          },
        },
      }), 'utf8')
      const entries = await buildQwenworkEntries({
        modelHome: dir,
        dshHome: dir,
        disabled: new Set(),
        pickChannelModels: (sid) => [{ id: 'm1', raw: 'm1', alias: `${sid}/m1` }],
      })
      check('双站点：返回 2 个 entry', entries.length === 2, 'got ' + entries.length)
      check('双站点：含 qwenwork (.cn)', entries.some((e) => e.name === 'qwenwork' && e.baseUrl === 'https://gateway.qwenwork.cn'))
      check('双站点：含 qwenwork-global (.ai)', entries.some((e) => e.name === 'qwenwork-global' && e.baseUrl === 'https://gateway.qwenwork.ai'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // ---- 用例 5：Anthropic Messages 请求与流式转译（文本 + 思考 + 工具调用） ----
  {
    const req = openaiToAnthropicRequest({
      model: 'qwen4-max',
      messages: [
        { role: 'developer', content: 'Be brief.' },
        { role: 'user', content: 'weather?' },
        { role: 'assistant', content: 'checking', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'get_w', arguments: '{"city":"SH"}' } }] },
        { role: 'tool', tool_call_id: 'tc1', content: '25C' },
      ],
      tools: [{ type: 'function', function: { name: 'get_w', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
      max_tokens: 128,
    }, 'qwen4-max')
    check('Anthropic req：system 提取', req.system === 'Be brief.')
    check('Anthropic req：tool_use 与 tool_result 转换', req.messages[1].content.some((b) => b.type === 'tool_use') && req.messages[2].content[0].type === 'tool_result')
    check('Anthropic req：tools input_schema', req.tools?.[0]?.input_schema?.type === 'object')

    const tr = createAnthropicToOpenAiTranslator({ id: 'chatcmpl-t', created: 1, model: 'qwen4-max' })
    tr.pushEvent('message_start', { type: 'message_start', message: { usage: { input_tokens: 10 } } })
    const cThink = tr.pushEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } })
    const cText = tr.pushEvent('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '25C' } })
    tr.pushEvent('content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tu_1', name: 'echo' } })
    tr.pushEvent('content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"a":1}' } })
    tr.pushEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } })
    const fin = tr.finish()
    check('Anthropic SSE：思考增量', cThink[0]?.choices?.[0]?.delta?.reasoning_content === 'hmm')
    check('Anthropic SSE：文本增量', cText[0]?.choices?.[0]?.delta?.content === '25C')
    check('Anthropic SSE：汇总工具调用与用量', fin.completion.choices[0].message.tool_calls?.[0]?.function?.arguments === '{"a":1}' && fin.completion.usage.total_tokens === 15 && fin.completion.choices[0].finish_reason === 'tool_calls')
  }

  // ---- 用例 6：T2 401 自动重新换取并重试一次 & 429 Retry-After 透传 ----
  {
    clearQwenworkSessionCache()
    let mintCount = 0
    let chatCount = 0
    const mockFetch = async (url, opts) => {
      if (String(url).includes('/api/desktop-sessions')) {
        mintCount++
        return new Response(JSON.stringify({ access_token: 't2-' + mintCount, base_url: 'https://api9.qwenwork.cn', session_id: 's-' + mintCount, ttl_ms: 3600000 }), { status: 201 })
      }
      if (String(url).includes('/v1/messages')) {
        chatCount++
        if (chatCount === 1) return new Response('expired', { status: 401 })
        const sse = [
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
        ].join('')
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    }
    let last = null
    await serveQwenworkChat({
      payload: { model: 'qwen4-max', messages: [{ role: 'user', content: 'hi' }], stream: false },
      entry: {
        baseUrl: 'https://gateway.qwenwork.cn',
        fetchImpl: mockFetch,
        adapter: { credentials: { token: 'host-tok-xyz123456', origin: 'https://gateway.qwenwork.cn', region: 'cn', modelFormats: { 'qwen4-max': 'anthropic/messages' } } },
      },
      res: { headersSent: false, setHeader () {} },
      writeJson: (_r, status, body) => { last = { status, body } },
    })
    check('T2 401 自动失效重换并重试一次', mintCount === 2 && chatCount === 2 && last?.status === 200 && last?.body?.choices?.[0]?.message?.content === 'OK', `mint=${mintCount} chat=${chatCount} status=${last?.status}`)

    clearQwenworkSessionCache()
    const headersSet = {}
    last = null
    await serveQwenworkChat({
      payload: { model: 'flash', messages: [{ role: 'user', content: 'hi' }], stream: false },
      entry: {
        baseUrl: 'https://gateway.qwenwork.cn',
        fetchImpl: async (url) => String(url).includes('/api/desktop-sessions')
          ? new Response(JSON.stringify({ access_token: 't2-rl', base_url: 'https://api9.qwenwork.cn', session_id: 's-rl', ttl_ms: 3600000 }), { status: 201 })
          : new Response('rate limited', { status: 429, headers: { 'retry-after': '12' } }),
        adapter: { credentials: { token: 'host-tok-rl-123456', origin: 'https://gateway.qwenwork.cn', region: 'cn', modelFormats: { flash: 'openai/chat-completions' } } },
      },
      res: { headersSent: false, setHeader (k, v) { headersSet[k] = v } },
      writeJson: (_r, status, body) => { last = { status, body } },
    })
    check('429 与 Retry-After 透传', last?.status === 429 && headersSet['Retry-After'] === '12')
  }
}

main()
  .then(() => {
    console.log(`${passed} passed, ${failed} failed`)
    process.exit(failed === 0 ? 0 : 1)
  })
  .catch((err) => {
    console.error('测试脚本异常：', err && err.stack ? err.stack : err)
    console.log(`${passed} passed, ${failed + 1} failed`)
    process.exit(1)
  })
