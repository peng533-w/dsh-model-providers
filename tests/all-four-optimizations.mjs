// tests/all-four-optimizations.mjs — 覆盖四大优化支柱的端到端与单元测试
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateHostAdmission } from '../index.js'
import { createRequestTracer } from '../core/request-trace.js'
import { createSmartRouter, buildCreditUrgencyMap, deriveSessionStickyKey } from '../core/smart-router.js'
import {
  injectAnthropicCacheBreakpoints,
  injectOpenAICacheBreakpoints,
  anthropicToOpenAIChat,
  openAIChatToAnthropicJson,
  createOpenAIToAnthropicSseTranslator,
} from '../core/anthropic-messages.js'
import { exportConfigBundle, importConfigBundle, BACKUP_FORMAT } from '../core/config-backup.js'
import { createChannelBatchLoader } from '../core/channel-batch.js'
import { createLocalGateway, clearGatewaySnapshotCache } from '../core/local-gateway.js'
import { createLocalControl } from '../core/index.js'
import { providerHealth } from '../core/providers/resilience.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

let pass = 0
let fail = 0
async function test (name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`PASS  ${name}`)
  } catch (e) {
    fail += 1
    console.error(`FAIL  ${name}: ${e?.stack || e?.message || e}`)
  }
}

function listen (server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

function closeServer (server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

function httpJson (url, { method = 'GET', headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const raw = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : ''
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: {
        ...(raw ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = text ? JSON.parse(text) : null } catch { /* leave null */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (raw) req.write(raw)
    req.end()
  })
}

// ── 1. Marketplace compliance & evaluateHostAdmission ──
await test('package.json declares engines.dsh >=0.2.3 and zero deps', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.engines?.dsh, '>=0.2.3')
  assert.equal(pkg.dependencies, undefined)
  assert.equal(pkg.devDependencies, undefined)
  assert.ok(!pkg.files.includes('client-src'))
  assert.ok(!pkg.files.includes('scripts'))
})

await test('evaluateHostAdmission handles admit({peer}), admit({rejection}), requestRejection, null', () => {
  assert.deepEqual(evaluateHostAdmission({}, null), { rejected: false })
  assert.deepEqual(evaluateHostAdmission({}, { admit: () => ({ peer: { id: 'p1' } }) }), { rejected: false })
  const r1 = evaluateHostAdmission({}, { admit: () => ({ rejection: 401 }) })
  assert.equal(r1.rejected, true)
  assert.equal(r1.status, 401)
  const r2 = evaluateHostAdmission({}, { admit: () => ({}) })
  assert.equal(r2.rejected, true)
  assert.equal(r2.status, 503)
  const r3 = evaluateHostAdmission({}, { requestRejection: () => 403 })
  assert.equal(r3.rejected, true)
  assert.equal(r3.status, 403)
  assert.deepEqual(evaluateHostAdmission({}, { requestRejection: () => 0 }), { rejected: false })
})

// ── 2. Request Tracer ──
await test('createRequestTracer enforces capacity 30, drops bodies, computes summary', () => {
  const tr = createRequestTracer({ capacity: 30 })
  for (let i = 1; i <= 35; i++) {
    tr.record({
      requestedModel: 'smart/coding',
      provider: 'p1',
      model: 'm1',
      status: i % 5 === 0 ? 429 : 200,
      ttftMs: 100,
      totalMs: 250,
      promptTokens: 1000,
      cachedTokens: 600,
      outputTokens: 100,
      failoverFrom: i === 35 ? ['p0:429'] : [],
      messages: [{ role: 'user', content: 'SECRET_USER_BODY' }],
      error: i % 5 === 0 ? 'Bearer sk-1234567890abcdef12345678' : '',
    })
  }
  const snap = tr.list()
  assert.equal(snap.items.length, 30)
  assert.equal(snap.summary.total, 30)
  assert.equal(snap.summary.failoverCount, 1)
  assert.equal(snap.summary.cacheHitPct, 60)
  assert.equal(snap.summary.avgTtftMs, 100)
  const raw = JSON.stringify(snap)
  assert.ok(!raw.includes('SECRET_USER_BODY'), 'trace must never retain chat bodies')
  assert.ok(!raw.includes('sk-1234567890abcdef12345678'), 'trace must sanitize error secrets')
  assert.equal(snap.items[0].id, 35)
  tr.clear()
  assert.equal(tr.list().items.length, 0)
})

// ── 3. Smart Router unit tests (stickiness, expiring credit, free fallback) ──
await test('smartRouter urgency routing, session stickiness, and free fallback', () => {
  const fakeHealth = { isCooling: () => false }
  const sr = createSmartRouter({ health: fakeHealth })
  const entries = [
    { name: 'prov-normal', label: 'Normal', models: [{ raw: 'coder-1', alias: 'prov-normal/coder-1', creditMultiplier: 1 }] },
    { name: 'prov-expiring', label: 'Expiring', models: [{ raw: 'coder-2', alias: 'prov-expiring/coder-2', creditMultiplier: 1 }] },
    { name: 'pollinations', label: 'Free', models: [{ raw: 'openai', alias: 'pollinations/openai', creditMultiplier: 0 }] },
  ]
  const resolveFn = (ents, raw) => {
    for (const e of ents) {
      for (const m of e.models) {
        if (m.alias === raw) return { entry: e, upstreamModel: m.raw, model: m }
      }
    }
    return null
  }
  const urgency = buildCreditUrgencyMap({
    'prov-expiring': { amount: 5000, expiring: 4000, expiry: new Date(Date.now() + 12 * 3600_000).toISOString() },
  })
  const cfg = {
    enabled: true,
    stickyEnabled: true,
    preferExpiringCredits: true,
    freeFallbackOnSafe: true,
    groups: [{ id: 'coding', label: 'Coding', candidates: ['prov-normal/coder-1', 'prov-expiring/coder-2', 'pollinations/openai'] }],
  }
  // Expiring credit wins on new session
  const r1 = sr.resolveCandidates({ requestedModel: 'smart/coding', entries, cfg, creditUrgencyMap: urgency, sessionKey: 's1', resolveFn })
  assert.equal(r1.candidates[0].alias, 'prov-expiring/coder-2')
  assert.equal(r1.candidates[0].creditUrgencyRouted, true)

  // Session stickiness pins prov-normal even when prov-expiring is urgent
  sr.commitSticky('coding', 's2', 'prov-normal/coder-1')
  const r2 = sr.resolveCandidates({ requestedModel: 'smart/coding', entries, cfg, creditUrgencyMap: urgency, sessionKey: 's2', resolveFn })
  assert.equal(r2.candidates[0].alias, 'prov-normal/coder-1')
  assert.equal(r2.candidates[0].stickyHit, true)

  // Free fallback when no urgent credits
  const r3 = sr.resolveCandidates({ requestedModel: 'smart/coding', entries, cfg, creditUrgencyMap: new Map(), sessionKey: 's3', resolveFn })
  assert.equal(r3.candidates[0].alias, 'pollinations/openai')
  assert.equal(r3.candidates[0].isFree, true)

  // Sticky key hashing never stores raw user text
  const sk = deriveSessionStickyKey({ messages: [{ role: 'user', content: 'MY_PRIVATE_PROMPT' }] }, {})
  assert.ok(sk.startsWith('h:'))
  assert.ok(!sk.includes('MY_PRIVATE_PROMPT'))
})

// ── 4. Anthropic /v1/messages & cache_control unit tests ──
await test('injectAnthropicCacheBreakpoints caps at 4 breakpoints across tools/system/messages', () => {
  const { payload, injectedCount } = injectAnthropicCacheBreakpoints({
    tools: [{ name: 't1', input_schema: { type: 'object' } }],
    system: 'S'.repeat(400),
    messages: [
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
    ],
  })
  assert.equal(injectedCount, 4)
  assert.deepEqual(payload.tools[0].cache_control, { type: 'ephemeral' })
  assert.deepEqual(payload.system[0].cache_control, { type: 'ephemeral' })
  assert.deepEqual(payload.messages[0].content[0].cache_control, { type: 'ephemeral' })
  assert.deepEqual(payload.messages[1].content[0].cache_control, { type: 'ephemeral' })
  assert.equal(typeof payload.messages[2].content, 'string')
})

await test('injectOpenAICacheBreakpoints only mutates compatible providers', () => {
  const base = {
    messages: [
      { role: 'system', content: 'X'.repeat(600) },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'again' },
    ],
  }
  const rSkip = injectOpenAICacheBreakpoints(base, 'openai')
  assert.equal(rSkip.injectedCount, 0)
  const rHit = injectOpenAICacheBreakpoints(base, 'openrouter')
  assert.equal(rHit.injectedCount, 2)
  assert.deepEqual(rHit.payload.messages[0].content[0].cache_control, { type: 'ephemeral' })
  assert.deepEqual(rHit.payload.messages[2].content[0].cache_control, { type: 'ephemeral' })
})

await test('anthropicToOpenAIChat / openAIChatToAnthropicJson / SSE translator', () => {
  const req = anthropicToOpenAIChat({
    model: 'test/m1',
    system: [{ type: 'text', text: 'sys' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    max_tokens: 128,
    tools: [{ name: 'calc', description: 'math', input_schema: { type: 'object' } }],
    stream: true,
  })
  assert.equal(req.messages[0].role, 'system')
  assert.equal(req.tools[0].function.name, 'calc')
  assert.equal(req.max_tokens, 128)

  const json = openAIChatToAnthropicJson({
    id: 'chatcmpl-abc',
    model: 'm1',
    choices: [{ message: { content: 'world' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } },
  }, 'test/m1')
  assert.equal(json.type, 'message')
  assert.equal(json.content[0].text, 'world')
  assert.equal(json.stop_reason, 'end_turn')
  assert.equal(json.usage.cache_read_input_tokens, 4)

  const sse = createOpenAIToAnthropicSseTranslator('test/m1')
  const frames = [
    ...sse.pushChunk({ choices: [{ delta: { content: 'hi' } }] }),
    ...sse.pushChunk({ choices: [{ delta: { content: '!' }, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 2 } }),
    ...sse.finish(),
  ].join('')
  assert.ok(frames.includes('event: message_start'))
  assert.ok(frames.includes('event: content_block_delta'))
  assert.ok(frames.includes('"text":"hi"'))
  assert.ok(frames.includes('event: message_stop'))
})

// ── 5. Live Gateway Integration: smart/coding 429 failover + stickiness + /v1/messages + traces + ops routes ──
const tmpRoot = mkdtempSync(join(tmpdir(), 'dmp-four-opt-'))
const modelHome = join(tmpRoot, 'dsh-model')
const dshHome = join(tmpRoot, 'dsh-home')
const { mkdirSync } = await import('node:fs')
mkdirSync(modelHome, { recursive: true })
mkdirSync(dshHome, { recursive: true })

let upAHits = 0
let upBHits = 0
let upBReceivedCacheControl = false

const upA = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    upAHits += 1
    res.writeHead(429, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'rate limit hit' } }))
  })
})

const upB = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    upBHits += 1
    let parsed = {}
    try { parsed = JSON.parse(raw) } catch { /* ignore */ }
    if (Array.isArray(parsed.messages)) {
      for (const m of parsed.messages) {
        if (Array.isArray(m.content) && m.content.some((b) => b && b.cache_control)) {
          upBReceivedCacheControl = true
        }
      }
    }
    if (parsed.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('data: ' + JSON.stringify({ id: 'chatcmpl-s1', model: parsed.model, choices: [{ delta: { content: 'OK' } }] }) + '\n\n')
      res.write('data: ' + JSON.stringify({ id: 'chatcmpl-s1', model: parsed.model, choices: [{ delta: { content: '!' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 10 } } }) + '\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'chatcmpl-j1',
      model: parsed.model,
      choices: [{ message: { role: 'assistant', content: 'from-upB' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 30, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 12 } },
    }))
  })
})

let gw = null
let gwPort = 0
const gatewayKey = 'sk-dmp-test-key-12345678'
const savedEnvKey = process.env.DSH_MODEL_API_KEY

try {
  delete process.env.DSH_MODEL_API_KEY
  const portA = await listen(upA)
  const portB = await listen(upB)

  writeFileSync(join(modelHome, 'config.json'), JSON.stringify({
    gatewayKey,
    enabledSources: { openrouter: true, dashscope: true },
    dshModels: { openrouter: ['qwen3-coder'], dashscope: ['qwen3-coder'] },
    bases: {
      openrouter: `http://127.0.0.1:${portA}/v1`,
      dashscope: `http://127.0.0.1:${portB}/v1`,
    },
    smartRouter: {
      enabled: true,
      stickyEnabled: true,
      preferExpiringCredits: true,
      freeFallbackOnSafe: false,
      anthropicCacheBreakpoints: true,
      groups: [
        { id: 'coding', label: '智能编程', candidates: ['openrouter/qwen3-coder', 'dashscope/qwen3-coder'] },
        { id: 'daily', label: '日常对话', candidates: ['dashscope/qwen3-coder'] },
        { id: 'free', label: '免费兜底', candidates: ['dashscope/qwen3-coder'] },
      ],
    },
  }), 'utf8')
  writeFileSync(join(modelHome, 'secrets.json'), JSON.stringify({
    gatewayKey,
    apikeys: {
      openrouter: { key: 'sk-upA-dummy', base: `http://127.0.0.1:${portA}/v1` },
      dashscope: { key: 'sk-upB-dummy', base: `http://127.0.0.1:${portB}/v1` },
    },
  }), 'utf8')
  writeFileSync(join(modelHome, 'apikey-models.json'), JSON.stringify({
    openrouter: { models: [{ id: 'qwen3-coder', name: 'qwen3-coder' }] },
    dashscope: { models: [{ id: 'qwen3-coder', name: 'qwen3-coder' }] },
  }), 'utf8')

  providerHealth.reset?.()
  clearGatewaySnapshotCache()

  gw = createLocalGateway({ modelHome, dshHome, port: 0, applyEnv: false })
  const started = await gw.start()
  gwPort = started.port || gw.port
  assert.ok(gwPort > 0, 'gateway should listen on dynamic port')

  await test('live gateway smart/coding fails over 429 from upA -> upB and sticks on next turn', async () => {
    const r1 = await httpJson(`http://127.0.0.1:${gwPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${gatewayKey}`, 'x-session-id': 'sess-failover-1' },
      body: {
        model: 'smart/coding',
        stream: false,
        messages: [
          { role: 'system', content: 'S'.repeat(600) },
          { role: 'user', content: 'ping 1' },
        ],
      },
    })
    assert.equal(r1.status, 200, `expected 200, got ${r1.status}: ${r1.text}`)
    assert.equal(r1.json?.choices?.[0]?.message?.content, 'from-upB')
    assert.equal(r1.headers['x-dmp-smart-target'], 'dashscope/qwen3-coder')
    assert.equal(r1.headers['x-dmp-smart-failover'], 'openrouter:429')
    assert.ok(upAHits >= 1, 'upA should have been tried first')
    assert.ok(upBHits >= 1, 'upB should have handled failover')
    assert.equal(upBReceivedCacheControl, true, 'openAI cache_control breakpoint should be injected for dashscope')

    const hitsABefore = upAHits
    const r2 = await httpJson(`http://127.0.0.1:${gwPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${gatewayKey}`, 'x-session-id': 'sess-failover-1' },
      body: {
        model: 'smart/coding',
        stream: false,
        messages: [{ role: 'user', content: 'ping 2' }],
      },
    })
    assert.equal(r2.status, 200)
    assert.equal(r2.headers['x-dmp-smart-target'], 'dashscope/qwen3-coder')
    assert.equal(upAHits, hitsABefore, 'sticky session should bypass upA directly to upB')

    const tr = gw.getTraces({ limit: 10 })
    assert.ok(tr.items.length >= 2)
    assert.equal(tr.items[0].stickyHit, true)
    assert.ok(tr.items.some((it) => it.failoverFrom.length > 0))
  })

  await test('live gateway POST /v1/messages works with x-api-key (non-stream & SSE stream)', async () => {
    const rJson = await httpJson(`http://127.0.0.1:${gwPort}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': gatewayKey },
      body: {
        model: 'dashscope/qwen3-coder',
        system: 'P'.repeat(400),
        messages: [{ role: 'user', content: 'hello anthropic' }],
        max_tokens: 64,
        stream: false,
      },
    })
    assert.equal(rJson.status, 200, `expected 200, got ${rJson.status}: ${rJson.text}`)
    assert.equal(rJson.json?.type, 'message')
    assert.equal(rJson.json?.content?.[0]?.text, 'from-upB')
    assert.ok(Number(rJson.headers['x-dmp-cache-breakpoints']) >= 1)

    const rSse = await httpJson(`http://127.0.0.1:${gwPort}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': gatewayKey },
      body: {
        model: 'dashscope/qwen3-coder',
        messages: [{ role: 'user', content: 'stream anthropic' }],
        max_tokens: 64,
        stream: true,
      },
    })
    assert.equal(rSse.status, 200, `expected 200 SSE, got ${rSse.status}: ${rSse.text}`)
    assert.ok(rSse.headers['content-type']?.includes('text/event-stream'))
    assert.ok(rSse.text.includes('event: message_start'))
    assert.ok(rSse.text.includes('"text":"OK"'))
    assert.ok(rSse.text.includes('event: message_stop'))
  })

  // ── 6. Config Backup + Ops Routes + Batch Channel Loader ──
  await test('config-backup settings_only strips secrets; encrypted_full enforces passphrase & preserves gatewayKey', async () => {
    const plainBundle = await exportConfigBundle({ modelHome, mode: 'settings_only' })
    assert.equal(plainBundle.format, BACKUP_FORMAT)
    assert.ok(!JSON.stringify(plainBundle).includes('sk-upB-dummy'), 'settings_only must never contain API keys')
    assert.ok(!JSON.stringify(plainBundle).includes(gatewayKey), 'settings_only must never contain gatewayKey')

    const encBundle = await exportConfigBundle({ modelHome, mode: 'encrypted_full', passphrase: 'CorrectHorseBattery9!' })
    assert.equal(encBundle.mode, 'encrypted_full')
    assert.ok(!JSON.stringify(encBundle).includes('sk-upB-dummy'), 'encrypted_full ciphertext must not leak plaintext key')

    await assert.rejects(
      () => importConfigBundle({ modelHome, bundle: encBundle, passphrase: 'WrongPassword123!' }),
      (e) => e.code === 'bad_passphrase',
    )

    const dry = await importConfigBundle({ modelHome, bundle: encBundle, passphrase: 'CorrectHorseBattery9!', dryRun: true })
    assert.equal(dry.ok, true)
    assert.equal(dry.dryRun, true)

    // Restore into a second dir with a different host gatewayKey
    const targetHome = mkdtempSync(join(tmpdir(), 'dmp-restore-'))
    try {
      writeFileSync(join(targetHome, 'secrets.json'), JSON.stringify({ gatewayKey: 'HOST_ORIGINAL_GW_KEY' }), 'utf8')
      const res = await importConfigBundle({ modelHome: targetHome, bundle: encBundle, passphrase: 'CorrectHorseBattery9!' })
      assert.equal(res.ok, true)
      const secAfter = JSON.parse(readFileSync(join(targetHome, 'secrets.json'), 'utf8'))
      assert.equal(secAfter.gatewayKey, 'HOST_ORIGINAL_GW_KEY', 'restore must preserve target host gatewayKey')
      assert.equal(secAfter.apikeys?.dashscope?.key, 'sk-upB-dummy')
    } finally {
      rmSync(targetHome, { recursive: true, force: true })
    }

    // Prototype pollution guard
    const evil = JSON.parse('{"format":"dmp-backup-v1","mode":"settings_only","data":{"__proto__":{"polluted":true}}}')
    await assert.rejects(
      () => importConfigBundle({ modelHome, bundle: evil }),
      (e) => e.code === 'unsafe_backup',
    )
  })

  await test('createChannelBatchLoader caches 30s and supports invalidate()', async () => {
    let calls = 0
    const loader = createChannelBatchLoader({
      getChannelAccess: () => ({
        load: async (cid) => { calls += 1; return { id: cid, count: calls } },
      }),
      ttlMs: 30_000,
    })
    const first = await loader.loadBatch({ ids: ['trae', 'codearts'] })
    assert.equal(first.fromCache, false)
    assert.equal(calls, 2)
    const second = await loader.loadBatch({ ids: ['trae', 'codearts'] })
    assert.equal(second.fromCache, true)
    assert.equal(calls, 2)
    loader.invalidate('trae')
    const third = await loader.loadBatch({ ids: ['trae', 'codearts'] })
    assert.equal(third.fromCache, false)
    assert.equal(calls, 4)
  })

  await test('control core ops routes (/gateway/traces, /smart-router/apply-synergy, /channels/load-batch)', async () => {
    const core = createLocalControl({
      modelHome,
      dshHome,
      localGateway: gw,
      channelAccess: { load: async (cid) => ({ id: cid, ok: true }) },
    })
    const tr = await core.handle('GET', '/gateway/traces?limit=5', {}, 'zh')
    assert.equal(tr.status, 200)
    assert.ok(tr.body.items.length >= 1)

    const syn = await core.handle('POST', '/smart-router/apply-synergy', { target: 'orchestrator', model: 'smart/coding' }, 'zh')
    assert.equal(syn.status, 200)
    assert.equal(syn.body.appliedModel, 'smart/coding')
    const orchAfter = JSON.parse(readFileSync(join(modelHome, 'orchestrator.json'), 'utf8'))
    const activePreset = orchAfter.presets?.find((x) => x.id === orchAfter.activePresetId) || orchAfter.presets?.[0]
    assert.equal(activePreset?.executor?.model, 'smart/coding')
    assert.equal(activePreset?.executor?.provider, 'smart')

    const batch = await core.handle('POST', '/channels/load-batch', { ids: ['trae'] }, 'zh')
    assert.equal(batch.status, 200)
    assert.ok(batch.body.results && typeof batch.body.results.trae === 'object', 'expected batch results.trae object')
    assert.equal(typeof batch.body.cachedAt, 'string')
    assert.equal(batch.body.fromCache, false)
    const batchCached = await core.handle('POST', '/channels/load-batch', { ids: ['trae'] }, 'zh')
    assert.equal(batchCached.status, 200)
    assert.equal(batchCached.body.fromCache, true)

    const clr = await core.handle('POST', '/gateway/traces/clear', {}, 'zh')
    assert.equal(clr.status, 200)
    assert.equal(gw.getTraces().items.length, 0)
  })
} finally {
  if (savedEnvKey === undefined) delete process.env.DSH_MODEL_API_KEY
  else process.env.DSH_MODEL_API_KEY = savedEnvKey
  if (gw?.stop) await gw.stop().catch(() => {})
  await closeServer(upA).catch(() => {})
  await closeServer(upB).catch(() => {})
  rmSync(tmpRoot, { recursive: true, force: true })
  providerHealth.reset?.()
}

// ── 7. Build verification, ConfigBackupCard file import & slimming metrics ──
await test('ConfigBackupCard supports JSON file picker, drag-drop, auto-mode switch & 2MB guard', async () => {
  const vm = await import('node:vm')
  const indexSrc = readFileSync(join(ROOT, 'index.js'), 'utf8')
  assert.ok(indexSrc.includes('bodyJson(req, 2621440)') || indexSrc.includes('bodyJsonWithSize(req, 2621440)'), 'dispatchCall should allow 2.5MB envelope for /backup/import')
  assert.ok(indexSrc.includes("path !== '/backup/import'"), 'non-backup routes must remain capped at 1MB')
  assert.ok(indexSrc.includes('413'), 'oversized bodies should return HTTP 413')

  const clientSrc = readFileSync(join(ROOT, 'client.js'), 'utf8')
    .replace('module.exports = { name, inject, apply }', 'module.exports = { ConfigBackupCard }')
  let ui, tree, cursor
  const state = []
  const react = {
    Component: class {}, Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useMemo: fn => fn(), useCallback: fn => fn, useRef: current => ({ current }),
    useState (initial) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
    },
    useEffect () {},
  }
  const window = { __ModuleLoader__: { load ({ factory }) { ui = factory(() => react) } } }
  class FakeFileReader {
    readAsText (file) {
      this.result = file._content
      if (this.onload) this.onload()
    }
  }
  vm.runInNewContext(clientSrc, { window, document: { documentElement: { lang: 'zh' } }, fetch: async () => Response.json({}), console, URL, FileReader: FakeFileReader, TextEncoder })
  const render = () => { cursor = 0; tree = ui.ConfigBackupCard() }
  const nodes = (el) => el && typeof el === 'object' ? [el, ...el.children.flatMap(nodes)] : [el]
  render()
  const all1 = nodes(tree)
  const fileInput = all1.find(n => n?.type === 'input' && n?.props?.type === 'file')
  assert.ok(fileInput, 'missing hidden file input')
  assert.equal(fileInput.props.accept, '.json,application/json')
  assert.ok(all1.some(n => n === '选择 JSON 文件'), 'missing file picker button label')

  // Simulate picking an encrypted_full backup file: should auto-switch mode and show passphrase input
  const target = { files: [{ name: 'enc.json', size: 120, _content: JSON.stringify({ format: 'dmp-backup-v1', mode: 'encrypted_full', salt: 'x', iv: 'y', tag: 'z', ciphertext: 'w' }) }], value: 'C:\\fakepath\\enc.json' }
  fileInput.props.onChange({ target })
  assert.equal(target.value, '', 'file input value should reset so same file can be re-selected')
  render()
  const all2 = nodes(tree)
  assert.ok(all2.some(n => n?.type === 'input' && n?.props?.type === 'password'), 'selecting encrypted_full file should auto-switch mode and show passphrase input')
  assert.ok(all2.some(n => typeof n === 'string' && n.includes('enc.json')), 'should display selected filename')

  // Simulate dropping an oversized (>2MB) file: should show error alert
  const dropZone = all2.find(n => typeof n?.props?.onDrop === 'function')
  assert.ok(dropZone, 'missing drag-and-drop container')
  dropZone.props.onDrop({ preventDefault () {}, stopPropagation () {}, dataTransfer: { files: [{ name: 'big.json', size: 3 * 1024 * 1024, _content: '{}' }] } })
  render()
  assert.ok(nodes(tree).some(n => typeof n === 'string' && n.includes('超过 2 MB 上限')), 'oversized file should show 2 MB error')
})

await test('build-client.mjs --verify passes and client.js / control.js slimmed', () => {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-client.mjs'), '--verify'], { stdio: 'pipe' })
  const clientBytes = readFileSync(join(ROOT, 'client.js')).length
  assert.ok(clientBytes < 679730, `expected client.js < 679730 bytes, got ${clientBytes}`)
  const controlLines = readFileSync(join(ROOT, 'core', 'control.js'), 'utf8').split(/\r?\n/).length
  assert.ok(controlLines < 5630, `expected core/control.js < 5630 lines, got ${controlLines}`)
})

console.log(`ALL-FOUR-OPTIMIZATIONS RESULT: ${pass} passed / ${fail} failed`)
if (fail > 0) process.exit(1)
