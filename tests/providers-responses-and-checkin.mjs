// tests/providers-responses-and-checkin.mjs
// 覆盖：
//   1) /v1/responses 正确桥接到 adapterName 渠道（流式 Responses SSE 与非流式 JSON）
//   2) headless-checkin.js 原生 CDP Input.dispatchMouseEvent 序列与未确认状态防误报
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalGateway } from '../core/local-gateway.js'
import { classifyDoubaoCheckinSnapshot, dispatchNativeClick } from '../core/headless-checkin.js'

let pass = 0
let fail = 0
const test = async (name, fn) => {
  try {
    await fn()
    pass++
    console.log('  ✓ ' + name)
  } catch (err) {
    fail++
    console.log('  ✗ ' + name + ' — ' + (err?.message || err))
  }
}

console.log('providers-responses-and-checkin')

await test('dispatchNativeClick 发送完整 mouseMoved → mousePressed → mouseReleased 序列', async () => {
  const sent = []
  const cdp = { async send (method, params, sessionId) { sent.push({ method, params, sessionId }) } }
  await dispatchNativeClick(cdp, 'sess-1', 120, 240)
  assert.equal(sent.length, 3)
  assert.deepEqual(sent.map((x) => x.params.type), ['mouseMoved', 'mousePressed', 'mouseReleased'])
  assert.ok(sent.every((x) => x.method === 'Input.dispatchMouseEvent' && x.sessionId === 'sess-1' && x.params.x === 120 && x.params.y === 240))
})

await test('classifyDoubaoCheckinSnapshot 点击后未确认到账时禁止误报 signed', () => {
  const rUnconfirmed = classifyDoubaoCheckinSnapshot({ clicked: true, text: '每日活动页，点此参与' })
  assert.equal(rUnconfirmed.state, 'failed')
  const rSigned = classifyDoubaoCheckinSnapshot({ clicked: true, text: '今日已签到，获得 200 积分' })
  assert.equal(rSigned.state, 'signed')
  assert.equal(rSigned.amount, 200)
  const rCaptcha = classifyDoubaoCheckinSnapshot({ hasCaptcha: true, text: '请完成验证' })
  assert.equal(rCaptcha.state, 'needs_verification')
  const rClient = classifyDoubaoCheckinSnapshot({ text: '仅支持在豆包电脑版参与' })
  assert.equal(rClient.state, 'client_required')
})

await test('/v1/responses 桥接到 adapterName 渠道（mock 上游返回标准 Responses JSON 与 SSE）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-resp-adapter-'))
  const gwKey = 'dmp-test-key-resp'
  const origFetch = globalThis.fetch
  let gw = null
  try {
    writeFileSync(join(dir, 'secrets.json'), JSON.stringify({ gatewayKey: gwKey }), 'utf8')
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ disabledSources: [] }), 'utf8')
    writeFileSync(join(dir, 'channel-providers.json'), JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      entries: [{
        name: 'qwenwork',
        label: '千问办公',
        displayPrefix: '千问办公',
        baseUrl: 'https://gateway.qwenwork.cn',
        key: 'host-tok-resp-test',
        forceStream: false,
        isChannel: true,
        adapterName: 'qwenwork',
        credentials: {
          token: 'host-tok-resp-test',
          origin: 'https://gateway.qwenwork.cn',
          region: 'cn',
          modelFormats: { 'qwen4-max': 'anthropic/messages' },
        },
        models: ['qwen4-max'],
      }],
    }), 'utf8')

    // 拦截对千问办公的出站 fetch，放行对 127.0.0.1 的网关调用
    globalThis.fetch = async (url, opts) => {
      const s = String(url)
      if (s.includes('127.0.0.1')) return origFetch(url, opts)
      if (s.includes('/api/desktop-sessions')) {
        return new Response(JSON.stringify({ access_token: 't2-resp', base_url: 'https://api9.qwenwork.cn', session_id: 's-resp', ttl_ms: 3600000 }), { status: 201 })
      }
      if (s.includes('/v1/messages')) {
        const sse = [
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
        ].join('')
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response('not found', { status: 404 })
    }

    gw = createLocalGateway({ modelHome: dir, dshHome: dir, port: 0 })
    const st = await gw.start()
    const base = `http://127.0.0.1:${st.port}`

    // 非流式 Responses
    const r1 = await origFetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gwKey}` },
      body: JSON.stringify({ model: 'qwenwork/qwen4-max', input: 'hi', stream: false }),
    })
    assert.equal(r1.status, 200)
    const j1 = await r1.json()
    assert.equal(j1.object, 'response')
    assert.equal(j1.output?.[0]?.content?.[0]?.text, '好')

    // 流式 Responses
    const r2 = await origFetch(`${base}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gwKey}` },
      body: JSON.stringify({ model: 'qwenwork/qwen4-max', input: 'hi', stream: true }),
    })
    assert.equal(r2.status, 200)
    const sseOut = await r2.text()
    assert.ok(sseOut.includes('response.output_text.delta'), 'missing output_text.delta: ' + sseOut.slice(0, 300))
    assert.ok(sseOut.includes('response.completed'), 'missing response.completed')
    assert.ok(sseOut.includes('好'), 'missing text content')
  } finally {
    globalThis.fetch = origFetch
    if (gw) await gw.stop().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
