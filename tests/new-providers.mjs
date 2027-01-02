// tests/new-providers.mjs — 新增 3 批提供商（Comate / GitHub Copilot / Kiro + catalog 预设）隔离单元测试
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { PROVIDER_CATALOG } from '../core/catalog-data.js'
import { loadProviderEntries, providerCapabilities } from '../core/providers/index.js'
import {
  buildComateBody,
  buildComateEntries,
  buildComateHeaders,
  normalizeComateStreamEvent,
  readComateCredentials,
  serveComateChat,
} from '../core/providers/comate.js'
import {
  buildCopilotEntries,
  clearCopilotTokenCache,
  exchangeCopilotToken,
  fetchCopilotModels,
  pollCopilotDeviceLogin,
  readCopilotCredentials,
  serveCopilotChat,
  startCopilotDeviceLogin,
} from '../core/providers/copilot.js'
import {
  buildKiroEntries,
  readKiroCredentials,
  serveKiroChat,
} from '../core/providers/kiro.js'

let pass = 0
let fail = 0
async function test (name, fn) {
  try {
    await fn()
    pass += 1
    console.log('ok   ' + name)
  } catch (e) {
    fail += 1
    console.error('FAIL ' + name + ': ' + (e?.stack || e?.message || e))
  }
}

function makeMockRes () {
  let status = 0
  let headers = {}
  const chunks = []
  let ended = false
  return {
    get headersSent () { return status > 0 },
    get status () { return status },
    get headers () { return headers },
    get text () { return Buffer.concat(chunks).toString('utf8') },
    get ended () { return ended },
    writeHead (s, h) { status = s; headers = h || {} },
    write (c) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))) },
    end (c) { if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))); ended = true },
  }
}

function sseResponse (text, status = 200) {
  const bytes = new TextEncoder().encode(text)
  return new Response(new ReadableStream({
    start (c) { c.enqueue(bytes); c.close() },
  }), { status, headers: { 'content-type': 'text/event-stream' } })
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmp-new-prov-'))
const modelHome = path.join(tmp, 'model')
const home = path.join(tmp, 'home')
fs.mkdirSync(modelHome, { recursive: true })
fs.mkdirSync(home, { recursive: true })

try {
  // ---- Catalog 完整性 ----
  await test('PROVIDER_CATALOG 无重复 id 且包含全部 3 批新增项', () => {
    const ids = PROVIDER_CATALOG.map((x) => x.id)
    assert.equal(new Set(ids).size, ids.length, 'catalog ids must be unique')
    for (const req of [
      'comate', 'codegeex', 'joycode', 'catpaw', 'codefuse',
      'github-copilot', 'kiro', 'gemini-cli', 'zed-ai', 'windsurf',
      'pollinations', 'gitee-ai', 'infini-ai', 'ppio', 'aihubmix', '302ai',
      'cerebras', 'cohere', 'mimo', 'longcat', 'puter', 'upstage',
      'chutes', 'together', 'fireworks', 'deepinfra', 'novita', 'baseten',
      'perplexity', 'yi', 'baichuan', 'newapi',
    ]) {
      assert.ok(ids.includes(req), `missing catalog id: ${req}`)
    }
    assert.ok(!ids.includes('iflycode'), 'shut-down iflycode should not be added')
    assert.ok(!ids.includes('github-models'), 'retired github-models should not be added')
  })

  await test('providerCapabilities 注册了 comate / github-copilot / kiro', () => {
    const caps = providerCapabilities()
    assert.ok(caps.includes('comate'))
    assert.ok(caps.includes('github-copilot'))
    assert.ok(caps.includes('kiro'))
  })

  // ---- Phase 1: Comate ----
  await test('Comate 无凭据时跳过挂载', async () => {
    const entries = await buildComateEntries({ modelHome, home })
    assert.equal(entries.length, 0)
  })

  await test('Comate 请求体/头构建与 SSE 转换', () => {
    const body = buildComateBody({
      model: 'auto-free',
      messages: [{ role: 'developer', content: 'be concise' }, { role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    assert.equal(body.model, 'auto-free')
    assert.equal(body.messages[0].role, 'system')
    assert.equal(body.messages[1].content, 'hi')
    const h = buildComateHeaders({ token: 'jwt-test', clientId: 'cid-1' })
    assert.equal(h.Authorization, 'Bearer jwt-test')
    assert.equal(h['X-Client-Id'], 'cid-1')
    const c = normalizeComateStreamEvent({ delta: 'hello' }, { id: 'id1', created: 1, model: 'auto-free' })
    assert.equal(c.choices[0].delta.content, 'hello')
  })

  await test('Comate serveComateChat 支持 SSE 与非流式聚合', async () => {
    fs.writeFileSync(path.join(modelHome, 'comate-auth.json'), JSON.stringify({ token: 'tok-comate', clientId: 'm1' }))
    const creds = await readComateCredentials({ modelHome, home })
    assert.equal(creds.token, 'tok-comate')
    const entries = await buildComateEntries({ modelHome, home })
    assert.equal(entries.length, 1)

    const fakeFetch = async () => sseResponse('data: {"delta":"你"}\n\ndata: {"delta":"好","done":true}\n\ndata: [DONE]\n\n')
    const res1 = makeMockRes()
    await serveComateChat({ payload: { model: 'auto-free', messages: [{ role: 'user', content: 'hi' }], stream: true }, entry: { ...entries[0], fetchImpl: fakeFetch }, res: res1 })
    assert.equal(res1.status, 200)
    assert.ok(res1.text.includes('"content":"你"'))
    assert.ok(res1.text.includes('[DONE]'))

    const res2 = makeMockRes()
    await serveComateChat({ payload: { model: 'auto-free', messages: [{ role: 'user', content: 'hi' }], stream: false }, entry: { ...entries[0], fetchImpl: fakeFetch }, res: res2 })
    assert.equal(res2.status, 200)
    assert.equal(JSON.parse(res2.text).choices[0].message.content, '你好')
  })

  // ---- Phase 2: GitHub Copilot ----
  await test('Copilot Device Code 登录与轮询解析', async () => {
    const start = await startCopilotDeviceLogin({
      fetchImpl: async () => new Response(JSON.stringify({
        device_code: 'dc-1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5,
      }), { status: 200 }),
    })
    assert.equal(start.userCode, 'ABCD-1234')

    const p1 = await pollCopilotDeviceLogin({
      deviceCode: 'dc-1',
      fetchImpl: async () => new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 200 }),
    })
    assert.equal(p1.status, 'pending')

    const p2 = await pollCopilotDeviceLogin({
      deviceCode: 'dc-1',
      fetchImpl: async () => new Response(JSON.stringify({ access_token: 'ghu_testtoken', token_type: 'bearer' }), { status: 200 }),
    })
    assert.equal(p2.status, 'authorized')
    assert.equal(p2.oauthToken, 'ghu_testtoken')
  })

  await test('Copilot token 换票缓存、模型拉取与 401 自动刷新重试', async () => {
    clearCopilotTokenCache()
    let exchangeCalls = 0
    let chatCalls = 0
    const fakeFetch = async (url, init) => {
      const u = String(url)
      if (u.includes('copilot_internal/v2/token')) {
        exchangeCalls += 1
        return new Response(JSON.stringify({
          token: `tid=jwt-${exchangeCalls}`,
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: 'https://api.githubcopilot.com' },
        }), { status: 200 })
      }
      if (u.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'gpt-4.1', name: 'GPT-4.1' }] }), { status: 200 })
      }
      if (u.endsWith('/chat/completions')) {
        chatCalls += 1
        if (chatCalls === 1) return new Response('expired', { status: 401 })
        assert.equal(init.headers.Authorization, 'Bearer tid=jwt-2')
        return new Response(JSON.stringify({
          id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      throw new Error('unexpected url: ' + u)
    }

    const tok1 = await exchangeCopilotToken('ghu_abc123456789012345', { fetchImpl: fakeFetch })
    const tok2 = await exchangeCopilotToken('ghu_abc123456789012345', { fetchImpl: fakeFetch })
    assert.equal(tok1.token, tok2.token)
    assert.equal(exchangeCalls, 1)

    const models = await fetchCopilotModels(tok1.token, { fetchImpl: fakeFetch })
    assert.equal(models[0].raw, 'gpt-4.1')

    fs.writeFileSync(path.join(modelHome, 'copilot-auth.json'), JSON.stringify({ oauthToken: 'ghu_abc123456789012345', user: 'octocat' }))
    const creds = await readCopilotCredentials({ modelHome, home })
    assert.equal(creds.label, 'octocat')
    const entries = await buildCopilotEntries({ modelHome, home })
    assert.equal(entries.length, 1)

    const res = makeMockRes()
    await serveCopilotChat({ payload: { model: 'gpt-4.1', messages: [{ role: 'user', content: 'hi' }] }, entry: { ...entries[0], fetchImpl: fakeFetch }, res })
    assert.equal(res.status, 200)
    assert.equal(chatCalls, 2)
    assert.equal(exchangeCalls, 2)
    assert.equal(JSON.parse(res.text).choices[0].message.content, 'ok')
  })

  // ---- Phase 2: Kiro ----
  await test('Kiro 未配自定义网关不挂载 501 假条目，配置网关后正常挂载并透传', async () => {
    fs.writeFileSync(path.join(modelHome, 'kiro-auth.json'), JSON.stringify({ accessToken: 'kiro-tok-1' }))
    const creds = await readKiroCredentials({ modelHome, home })
    assert.equal(creds.accessToken, 'kiro-tok-1')
    assert.equal(creds.gatewayReady, false)
    const unconfEntries = await buildKiroEntries({ modelHome, home })
    assert.equal(unconfEntries.length, 0)

    const res501 = makeMockRes()
    await serveKiroChat({
      payload: { model: 'claude-sonnet-4.5', messages: [] },
      entry: { name: 'kiro', baseUrl: '', adapter: { credentials: creds } },
      res: res501,
    })
    assert.equal(res501.status, 501)

    fs.writeFileSync(path.join(modelHome, 'kiro-auth.json'), JSON.stringify({ accessToken: 'kiro-tok-1', baseUrl: 'http://127.0.0.1:8000' }))
    const creds2 = await readKiroCredentials({ modelHome, home })
    assert.equal(creds2.gatewayReady, true)
    const entries = await buildKiroEntries({ modelHome, home })
    assert.equal(entries.length, 1)

    const res200 = makeMockRes()
    await serveKiroChat({
      payload: { model: 'claude-sonnet-4.5', messages: [{ role: 'user', content: 'hi' }], stream: false },
      entry: {
        ...entries[0],
        fetchImpl: async (url) => {
          assert.equal(url, 'http://127.0.0.1:8000/v1/chat/completions')
          return new Response(JSON.stringify({ id: 'k1', choices: [{ message: { content: 'kiro-ok' } }] }), {
            status: 200, headers: { 'content-type': 'application/json' },
          })
        },
      },
      res: res200,
    })
    assert.equal(res200.status, 200)
    assert.equal(JSON.parse(res200.text).choices[0].message.content, 'kiro-ok')
  })

  // ---- 汇总挂载 ----
  await test('loadProviderEntries 正确汇总 comate / github-copilot / kiro', async () => {
    const all = await loadProviderEntries({ modelHome, home, disabled: new Set() })
    const names = all.map((e) => e.name)
    assert.ok(names.includes('comate'))
    assert.ok(names.includes('github-copilot'))
    assert.ok(names.includes('kiro'))
  })
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`NEW PROVIDERS RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exit(1)
