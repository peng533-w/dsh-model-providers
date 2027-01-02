// tests/next-gen-enhancements.mjs — 全量进阶能力与新增生态功能离线回归测试（严格隔离 DSH_MODEL_HOME）
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { EventEmitter } from 'node:events'

import { createEventBus } from '../core/event-bus.js'
import { CooldownTracker } from '../core/providers/resilience.js'
import { createSmartRouter, inspectRequestCapabilities, normalizeSmartRouterConfig } from '../core/smart-router.js'
import { createAccountPool, createCredentialWatcher } from '../core/account-pool.js'
import {
  normalizeRequestToIr,
  createBudgetGuard,
  createKvCacheInspector,
  createSubTaskCache,
} from '../core/gateway-enhancements.js'
import { createLocalGateway, loadGatewaySnapshot, clearGatewaySnapshotCache } from '../core/local-gateway.js'
import { createLocalControl } from '../core/control.js'
import { createOrchestrator } from '../core/orchestrator.js'
import { buildRepoMap, clearRepoMapCache, buildLazyToolProxy, createTokenSaver } from '../core/token-saver.js'
import { computePngDHash, hammingDistanceHex64, createVisionBridge } from '../core/vision-bridge.js'
import { fuseSearchResultsRrf, rewriteToRawMarkdownUrl } from '../core/web-bridge.js'
import { getEcosystemStatus, syncEcosystemTool, unsyncEcosystemTool } from '../core/ecosystem-sync.js'
import { runArenaBenchmark } from '../core/model-arena.js'
import { normalizeWebCdpProfile, upsertWebCdpProfile, deriveProfileIdFromOrigin, listWebCdpTabs, detectWebCdpProfile } from '../core/providers/declarative-cdp.js'
import { writeJsonAtomic } from '../core/store.js'

let pass = 0
let fail = 0
async function test (name, fn) {
  try {
    await fn()
    pass += 1
    console.log('ok  ', name)
  } catch (e) {
    fail += 1
    console.error('FAIL', name, '->', e?.stack || e?.message || e)
  }
}

function makeSolidPng (w, h, fnRgb) {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf) => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0)
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0)
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bitDepth
  ihdr[9] = 2 // RGB
  const raw = Buffer.alloc(h * (1 + w * 3))
  for (let y = 0; y < h; y += 1) {
    const off = y * (1 + w * 3)
    raw[off] = 0
    for (let x = 0; x < w; x += 1) {
      const [r, g, b] = fnRgb(x, y)
      raw[off + 1 + x * 3] = r
      raw[off + 2 + x * 3] = g
      raw[off + 3 + x * 3] = b
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

async function readBody (req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

const origModelHome = process.env.DSH_MODEL_HOME
const root = mkdtempSync(join(tmpdir(), 'dmp-nextgen-'))
const modelHome = join(root, 'model')
const dshHome = join(root, 'dsh')
mkdirSync(modelHome, { recursive: true })
mkdirSync(dshHome, { recursive: true })
process.env.DSH_MODEL_HOME = modelHome

const servers = []
let gw = null
let ctrl = null

try {
  // 1) SSE EventBus + control.js hoisted cacheChannelCredit (no /__internal/*)
  await test('eventBus emit/poll/attachSse + cleanup', () => {
    const bus = createEventBus({ maxHistory: 5, maxClients: 2, heartbeatMs: 0 })
    const req = new EventEmitter()
    const written = []
    const res = new EventEmitter()
    res.headersSent = false; res.writableEnded = false; res.destroyed = false
    res.writeHead = () => { res.headersSent = true }
    res.write = (c) => { written.push(String(c)); return true }
    res.end = () => { res.writableEnded = true }
    bus.attachSse(req, res)
    assert.equal(bus.clientCount(), 1)
    const e1 = bus.emit('trace', { model: 'm1', status: 200 })
    bus.emit('credit', { provider: 'workbuddy' })
    assert.ok(written.some((w) => w.includes('event: dmp') && w.includes('"trace"')))
    const polled = bus.poll(e1.seq)
    assert.equal(polled.events.length, 1)
    assert.equal(polled.events[0].topic, 'credit')
    req.emit('close')
    assert.equal(bus.clientCount(), 0)
  })

  await test('control.js removes /__internal/* and exposes new routes', async () => {
    ctrl = createLocalControl({ modelHome, dshHome, lang: 'zh' })
    ctrl.cacheChannelCredit('workbuddy', [{ region: 'cn', data: { credits: { remain: 123 } } }])
    const internalTry = await ctrl.handle('POST', '/__internal/cache-channel-credit', { cid: 'workbuddy', res: {} }, 'zh')
    assert.equal(internalTry.status, 404)
    const b = await ctrl.handle('GET', '/gateway/budget', undefined, 'zh')
    assert.ok(b.status === 200 || b.status === 503)
    const ar = await ctrl.handle('GET', '/arena/presets', undefined, 'zh')
    assert.equal(ar.status, 200)
    assert.ok(Array.isArray(ar.body.presets) && ar.body.presets.length >= 4)
    const wp = await ctrl.handle('GET', '/web-cdp/profiles', undefined, 'zh')
    assert.equal(wp.status, 200)
    assert.ok(Array.isArray(wp.body.profiles) && wp.body.profiles.length >= 2)
  })

  // 2) CooldownTracker EWMA + half-open probe
  await test('CooldownTracker EWMA, half-open probe, and score', () => {
    const tr = new CooldownTracker()
    assert.equal(tr.computeExperienceScore('p1'), 75)
    tr.markSuccess('p1', 400, { ttftMs: 250, tokPerSec: 70 })
    tr.markSuccess('p1', 600, { ttftMs: 450, tokPerSec: 50 })
    const h = tr.getHealth('p1')
    assert.equal(h.ewmaTtftMs, Math.round(250 * 0.7 + 450 * 0.3))
    assert.equal(h.ewmaTokPerSec, Math.round((70 * 0.7 + 50 * 0.3) * 10) / 10)
    assert.ok(h.experienceScore >= 85)
    tr.markFailure('p2', { status: 429, kind: 'soft_rate', retryAfterSec: 5 })
    assert.equal(tr.tryAcquireProbe('p2', Date.now()), false)
    const afterCooldown = Date.now() + 6000
    assert.equal(tr.tryAcquireProbe('p2', afterCooldown), true)
    assert.equal(tr.tryAcquireProbe('p2', afterCooldown), false) // single-flight
    tr.markSuccess('p2', 300, { ttftMs: 200, tokPerSec: 60 })
    assert.equal(tr.getHealth('p2').halfOpenPending, false)
  })

  // 3) Smart router capability filtering + channel inclusion
  await test('smartRouter inspects caps & filters contextWindow/vision/tools', () => {
    const caps = inspectRequestCapabilities({
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aa' } }, { type: 'text', text: 'a'.repeat(400) }] }],
      tools: [{ type: 'function', function: { name: 'foo' } }],
    })
    assert.equal(caps.needsVision, true)
    assert.equal(caps.needsTools, true)
    const entries = [
      { name: 'short-text', models: [{ raw: 's1', alias: 'short-text/s1', contextWindow: 1000, multimodal: false }] },
      { name: 'vision-big', isChannel: true, models: [{ raw: 'v1', alias: 'vision-big/v1', contextWindow: 128000, multimodal: true }] },
      { name: 'trae-cdp', adapterName: 'trae-cdp', models: [{ raw: 't1', alias: 'trae-cdp/t1', contextWindow: 128000, multimodal: false }] },
    ]
    const router = createSmartRouter({ health: new CooldownTracker() })
    const r = router.resolveCandidates({
      requestedModel: 'smart/coding',
      entries,
      cfg: normalizeSmartRouterConfig({ enabled: true }),
      payload: {
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }, { type: 'text', text: 'x'.repeat(5000) }] }],
        tools: [{ type: 'function', function: { name: 'bar' } }],
      },
      visionBridgeEnabled: false,
      resolveFn: () => null,
    })
    assert.equal(r.candidates[0].alias, 'vision-big/v1')
  })

  // 4) Real loopback gateway tests: TTFT stall failover, /v1/embeddings, /v1/rerank, pool 429 rotation, budget guard, subtask cache, arena
  let slowHits = 0
  let fastHits = 0
  let embHits = 0
  let rerankHits = 0
  const poolKeysSeen = []

  const slowSrv = createServer(async (req, res) => {
    await readBody(req)
    slowHits += 1
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'slow', choices: [{ message: { role: 'assistant', content: 'from-slow' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }))
    }, 350)
  })
  const fastSrv = createServer(async (req, res) => {
    const raw = await readBody(req)
    const auth = String(req.headers.authorization || '')
    if (req.url === '/v1/embeddings') {
      embHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', embedding: [0.1, 0.2], index: 0 }], usage: { prompt_tokens: 3, total_tokens: 3 } }))
      return
    }
    if (req.url === '/v1/rerank') {
      rerankHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ results: [{ index: 0, relevance_score: 0.99 }], usage: { total_tokens: 4 } }))
      return
    }
    if (auth.includes('POOL_429')) {
      poolKeysSeen.push('429')
      res.writeHead(429, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'rate limited' } }))
      return
    }
    if (auth.includes('POOL_OK')) poolKeysSeen.push('ok')
    const parsed = JSON.parse(raw || '{}')
    fastHits += 1
    if (parsed.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.write(`data: ${JSON.stringify({ id: 'f1', choices: [{ delta: { role: 'assistant', content: 'hello ' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id: 'f1', choices: [{ delta: { content: 'world' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 6 } })}\n\n`)
      res.end('data: [DONE]\n\n')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ id: 'fast', model: parsed.model, choices: [{ message: { role: 'assistant', content: 'from-fast' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 6 } }))
  })
  servers.push(slowSrv, fastSrv)
  await new Promise((r) => slowSrv.listen(0, '127.0.0.1', r))
  await new Promise((r) => fastSrv.listen(0, '127.0.0.1', r))
  const slowPort = slowSrv.address().port
  const fastPort = fastSrv.address().port

  await writeJsonAtomic(join(modelHome, 'config.json'), {
    autoSyncDsh: false,
    smartRouter: {
      enabled: true,
      stickyEnabled: false,
      freeFallbackOnSafe: false,
      ttftTimeoutMs: 80,
      subTaskCacheEnabled: true,
      groups: [
        { id: 'coding', label: 'coding', candidates: ['slowprov/m1', 'fastprov/m2'] },
        { id: 'free', label: 'free', candidates: ['freeprov/m0'] },
      ],
    },
    dshModels: {
      slowprov: ['m1'],
      fastprov: ['m2'],
      freeprov: ['m0'],
      poolprov: ['p1'],
    },
  })
  await writeJsonAtomic(join(modelHome, 'secrets.json'), {
    gatewayKey: 'gw-test-key',
    apikeys: {
      slowprov: { key: 'sk-slow', base: `http://127.0.0.1:${slowPort}/v1` },
      fastprov: { key: 'sk-fast', base: `http://127.0.0.1:${fastPort}/v1` },
      freeprov: { key: 'sk-free', base: `http://127.0.0.1:${fastPort}/v1` },
      poolprov: { key: 'POOL_429', base: `http://127.0.0.1:${fastPort}/v1` },
    },
  })
  await writeJsonAtomic(join(modelHome, 'apikey-models.json'), {
    freeprov: { models: [{ id: 'm0', creditMultiplier: 0 }] },
  })
  await writeJsonAtomic(join(modelHome, 'account-pools.json'), {
    version: 1,
    providers: {
      poolprov: [{ id: 'acc2', label: 'Backup', key: 'POOL_OK', enabled: true }],
    },
  })
  clearGatewaySnapshotCache()
  gw = createLocalGateway({ modelHome, dshHome, port: 0, applyEnv: false })
  const gwSt = await gw.start()
  const gwBase = `http://127.0.0.1:${gwSt.port}`

  await test('gateway TTFT stall watchdog fails over from slow primary to fast secondary', async () => {
    const resp = await fetch(`${gwBase}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-test-key' },
      body: JSON.stringify({ model: 'smart/coding', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(resp.status, 200)
    const j = await resp.json()
    assert.equal(j.choices[0].message.content, 'from-fast')
    assert.ok(slowHits >= 1 && fastHits >= 1)
  })

  await test('gateway /v1/embeddings and /v1/rerank pass-through', async () => {
    const e = await fetch(`${gwBase}/v1/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-test-key' },
      body: JSON.stringify({ model: 'fastprov/m2', input: 'abc' }),
    })
    assert.equal(e.status, 200)
    assert.equal(embHits, 1)
    const rr = await fetch(`${gwBase}/v1/rerank`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-test-key' },
      body: JSON.stringify({ model: 'fastprov/m2', query: 'q', documents: ['a'] }),
    })
    assert.equal(rr.status, 200)
    assert.equal(rerankHits, 1)
  })

  await test('accountPool 429 single-account failover inside gateway', async () => {
    const r = await fetch(`${gwBase}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-test-key' },
      body: JSON.stringify({ model: 'poolprov/p1', messages: [{ role: 'user', content: 'pool test' }] }),
    })
    assert.equal(r.status, 200)
    assert.deepEqual(poolKeysSeen, ['429', 'ok'])
  })

  await test('subTaskCache temperature=0 HIT in JSON and SSE', async () => {
    const payload = { model: 'fastprov/m2', temperature: 0, messages: [{ role: 'user', content: 'title-gen-unique' }] }
    const before = fastHits
    const r1 = await fetch(`${gwBase}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-test-key' },
      body: JSON.stringify(payload),
    })
    assert.equal(r1.status, 200)
    const r2 = await fetch(`${gwBase}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-test-key' },
      body: JSON.stringify(payload),
    })
    assert.equal(r2.headers.get('x-dmp-subtask-cache'), 'HIT')
    assert.equal(fastHits, before + 1)
    const r3 = await fetch(`${gwBase}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-test-key' },
      body: JSON.stringify({ ...payload, stream: true }),
    })
    assert.equal(r3.headers.get('x-dmp-subtask-cache'), 'HIT')
    const sseTxt = await r3.text()
    assert.ok(sseTxt.includes('from-fast') && sseTxt.includes('[DONE]'))
  })

  await test('budgetGuard loop-storm downgrade and block mode', async () => {
    await gw.budgetGuard.updateConfig({ enabled: true, loopStormThreshold: 3, actionOnExceed: 'downgrade_free', fallbackModel: 'freeprov/m0' })
    const p = { model: 'fastprov/m2', messages: [{ role: 'user', content: 'stuck-loop' }] }
    for (let i = 0; i < 2; i += 1) {
      const r = await fetch(`${gwBase}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-test-key' }, body: JSON.stringify(p) })
      assert.equal(r.headers.get('x-dmp-budget-action'), null)
    }
    const r3 = await fetch(`${gwBase}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-test-key' }, body: JSON.stringify(p) })
    assert.equal(r3.status, 200)
    assert.equal(r3.headers.get('x-dmp-budget-action'), 'downgraded')
    await gw.budgetGuard.updateConfig({ actionOnExceed: 'block' })
    const r4 = await fetch(`${gwBase}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-test-key' }, body: JSON.stringify(p) })
    assert.equal(r4.status, 429)
    await gw.budgetGuard.updateConfig({ enabled: false })
  })

  await test('modelArena runs concurrent benchmark against local gateway', async () => {
    const snap = loadGatewaySnapshot(modelHome, dshHome)
    const out = await runArenaBenchmark({
      models: ['fastprov/m2', 'freeprov/m0'],
      presetId: 'arch-qa',
      gatewayPort: gwSt.port,
      gatewayKey: 'gw-test-key',
      entries: snap.entries,
    })
    assert.equal(out.ok, true)
    assert.equal(out.results.length, 2)
    assert.ok(out.results.every((r) => r.ok && r.preview.includes('hello world')))
    assert.ok(out.winner)
  })

  // 5) AccountPool expiring-first + CredentialWatcher memoizeDecrypt
  await test('accountPool earliest-expiry-first + memoizeDecrypt cache', async () => {
    const pool = createAccountPool({ modelHome })
    const soon = new Date(Date.now() + 2 * 86400 * 1000).toISOString()
    const later = new Date(Date.now() + 10 * 86400 * 1000).toISOString()
    const picked = pool.selectCandidates('p', [
      { id: 'normal', expiring: 0 },
      { id: 'later', expiring: 50, expiry: later },
      { id: 'soon', expiring: 50, expiry: soon },
    ])
    assert.deepEqual(picked.map((x) => x.id), ['soon', 'later', 'normal'])

    const credFile = join(root, 'cred.json')
    writeFileSync(credFile, '{"a":1}', 'utf8')
    const w = createCredentialWatcher()
    let calls = 0
    const d1 = await w.memoizeDecrypt(credFile, async () => { calls += 1; return 'secret-v1' })
    const d2 = await w.memoizeDecrypt(credFile, async () => { calls += 1; return 'secret-v1' })
    assert.equal(d1, 'secret-v1')
    assert.equal(d2, 'secret-v1')
    assert.equal(calls, 1)
    w.dispose()
  })

  // 6) KV Cache Inspector pinpoints exact segment change
  await test('kvCacheInspector pinpoints tools[1] mutation without plaintext', () => {
    const insp = createKvCacheInspector()
    const p1 = {
      model: 'm1',
      messages: [{ role: 'system', content: 'STATIC_SYS_SECRET' }, { role: 'user', content: 'PRIVATE_CHAT_1' }],
      tools: [
        { type: 'function', function: { name: 'read', description: 'read file' } },
        { type: 'function', function: { name: 'grep', description: 'search v1' } },
      ],
    }
    const p2 = {
      ...p1,
      tools: [
        p1.tools[0],
        { type: 'function', function: { name: 'grep', description: 'search v2 changed' } },
      ],
    }
    assert.equal(insp.inspectTurn({ sessionKey: 's1', model: 'm1', ir: normalizeRequestToIr(p1), promptTokens: 2000, cachedTokens: 1800 }), null)
    const ev = insp.inspectTurn({ sessionKey: 's1', model: 'm1', ir: normalizeRequestToIr(p2), promptTokens: 2000, cachedTokens: 100 })
    assert.ok(ev)
    assert.equal(ev.stage, 'tools')
    assert.equal(ev.index, 1)
    assert.equal(ev.name, 'grep')
    assert.ok(!JSON.stringify(ev).includes('PRIVATE_CHAT_1'))
    assert.ok(!JSON.stringify(ev).includes('STATIC_SYS_SECRET'))
  })

  // 7) Orchestrator structured handoff / verifyOnFailure / same-vendor prefix
  await test('orchestrator normalizes structuredHandoff, verifyOnFailure, alignSameProviderPrefix', async () => {
    const orchHome = join(root, 'orch')
    const orch = createOrchestrator({ modelHome: orchHome })
    await orch.ensureLoaded()
    const cfg = await orch.getConfig()
    assert.equal(cfg.presets[0].structuredHandoff, true)
    assert.equal(cfg.presets[0].verifyOnFailure, true)
    assert.equal(cfg.presets[0].alignSameProviderPrefix, true)
    assert.equal(cfg.presets[0].verifyFailureThreshold, 2)
    orch.dispose()
  })

  // 8) TokenSaver incremental RepoMap + import centrality + append-only tail lazy tools
  await test('tokenSaver buildRepoMap caches incrementally and ranks by import centrality', () => {
    clearRepoMapCache()
    const repo = join(root, 'repo')
    mkdirSync(repo, { recursive: true })
    writeFileSync(join(repo, 'aaa-unused.js'), 'export function unusedFn() {}\n', 'utf8')
    writeFileSync(join(repo, 'zzz-core.js'), 'export function coreFn() {}\n', 'utf8')
    writeFileSync(join(repo, 'u1.js'), "import { coreFn } from './zzz-core.js'\nexport function f1(){ return coreFn() }\n", 'utf8')
    writeFileSync(join(repo, 'u2.js'), "import { coreFn } from './zzz-core.js'\nexport function f2(){ return coreFn() }\n", 'utf8')
    writeFileSync(join(repo, 'u3.js'), "import { coreFn } from './zzz-core.js'\nexport function f3(){ return coreFn() }\n", 'utf8')
    const r1 = buildRepoMap(repo)
    assert.equal(r1.ok, true)
    assert.equal(r1.cachedFiles, 0)
    assert.equal(r1.map.split('\n')[0].startsWith('zzz-core.js'), true)
    const r2 = buildRepoMap(repo)
    assert.equal(r2.cachedFiles, 5)
  })

  await test('tokenSaver pinToolOrder keeps prefix stable & promotes searched tools at tail', async () => {
    const tools = []
    for (const nm of ['read', 'write', 'edit']) {
      tools.push({ type: 'function', function: { name: nm, description: nm, parameters: { type: 'object' } } })
    }
    for (let i = 0; i < 8; i += 1) {
      tools.push({ type: 'function', function: { name: `mcp__demo__tool_${i}`, description: `demo tool ${i} keyword_${i}`, parameters: { type: 'object', properties: { x: { type: 'string' } } } } })
    }
    const tsHome = join(root, 'ts')
    const ts = createTokenSaver({ modelHome: tsHome })
    await ts.updateConfig({ enabled: true, toolLazyEnabled: true, lazyThreshold: 5, pinToolOrder: true })
    const p1 = ts.analyzeAndRewriteChatPayload({ model: 'm1', messages: [{ role: 'user', content: 'hi' }], tools }, { sessionKey: 's1' })
    const prefix1 = p1.payload.tools.map((t) => t.function.name)
    ts.searchDeferredTools('s1', 'keyword_3', 1)
    const p2 = ts.analyzeAndRewriteChatPayload({ model: 'm1', messages: [{ role: 'user', content: 'hi2' }], tools }, { sessionKey: 's1' })
    const names2 = p2.payload.tools.map((t) => t.function.name)
    assert.deepEqual(names2.slice(0, prefix1.length), prefix1)
    assert.equal(names2[names2.length - 1], 'mcp__demo__tool_3')
    // Also verify direct helper
    const lz = buildLazyToolProxy(tools, { threshold: 5, pinOrder: ['edit', 'read', 'write'], promotedTailNames: ['mcp__demo__tool_2'] })
    assert.deepEqual(lz.tools.slice(0, 3).map((t) => t.function.name), ['edit', 'read', 'write'])
    assert.equal(lz.tools[lz.tools.length - 1].function.name, 'mcp__demo__tool_2')
    ts.dispose()
  })

  // 9) VisionBridge pure-Node PNG dHash perceptual cache
  await test('visionBridge computePngDHash matches near-duplicate PNGs', async () => {
    const imgA = makeSolidPng(16, 16, (x, y) => [x * 16, y * 16, 128])
    const imgB = makeSolidPng(16, 16, (x, y) => (x === 0 && y === 0 ? [255, 255, 255] : [x * 16, y * 16, 128]))
    const ha = computePngDHash(imgA)
    const hb = computePngDHash(imgB)
    assert.equal(ha.length, 16)
    assert.ok(hammingDistanceHex64(ha, hb) <= 4)

    const vbHome = join(root, 'vb')
    let gwCalls = 0
    const origFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('http://127.0.0.1:1/')) {
        gwCalls += 1
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => JSON.stringify({ choices: [{ message: { content: 'Gradient image' } }] }),
          json: async () => ({ choices: [{ message: { content: 'Gradient image' } }] }),
        }
      }
      return origFetch(url, init)
    }
    const vb = createVisionBridge({
      modelHome: vbHome,
      getGatewayTarget: () => ({ baseURL: 'http://127.0.0.1:1', apiKey: 'k' }),
    })
    try {
      await vb.updateConfig({ enabled: true, primaryFastModel: 'vlm/m', perceptualCache: true })
      const r1 = await vb.describeImage({ imageUrl: `data:image/png;base64,${imgA.toString('base64')}` })
      assert.equal(r1.ok, true, r1.error)
      assert.equal(gwCalls, 1)
      const r2 = await vb.describeImage({ imageUrl: `data:image/png;base64,${imgB.toString('base64')}` })
      assert.equal(r2.ok, true)
      assert.equal(r2.cached, true)
      assert.equal(r2.perceptualHit, true)
      assert.equal(gwCalls, 1)
    } finally {
      globalThis.fetch = origFetch
      await vb.dispose()
    }
  })

  // 10) WebBridge RRF & GitHub .md raw rewrite
  await test('webBridge fuseSearchResultsRrf and rewriteToRawMarkdownUrl', () => {
    const fused = fuseSearchResultsRrf({
      bing: [{ url: 'https://a.example/1', title: 'A1' }, { url: 'https://b.example/2', title: 'B2' }],
      ddg: [{ url: 'https://b.example/2', title: 'B2 richer', snippet: 'desc' }],
    }, { k: 60, limit: 5 })
    assert.equal(fused[0].url, 'https://b.example/2')
    assert.equal(rewriteToRawMarkdownUrl('https://github.com/org/repo/blob/main/README.md'), 'https://raw.githubusercontent.com/org/repo/main/README.md')
  })

  // 11) Ecosystem Sync (Claude Code / Continue / Aider) lossless sync & unsync
  await test('ecosystemSync syncs and losslessly restores Claude Code, Continue, Aider', async () => {
    const ecoHome = join(root, 'eco')
    const dirs = {
      claudeHome: join(ecoHome, '.claude'),
      continueHome: join(ecoHome, '.continue'),
      aiderHome: join(ecoHome, 'aider'),
      rooHome: join(ecoHome, '.roo'),
      opencodeHome: join(ecoHome, '.opencode'),
      geminiHome: join(ecoHome, '.gemini'),
    }
    mkdirSync(dirs.claudeHome, { recursive: true })
    mkdirSync(dirs.continueHome, { recursive: true })
    mkdirSync(dirs.aiderHome, { recursive: true })
    writeFileSync(join(dirs.claudeHome, 'settings.json'), JSON.stringify({ theme: 'dark', env: { FOO: 'bar' } }), 'utf8')
    writeFileSync(join(dirs.continueHome, 'config.json'), JSON.stringify({ models: [{ title: 'Orig', model: 'm0' }] }), 'utf8')
    writeFileSync(join(dirs.aiderHome, '.aider.conf.yml'), 'dark-mode: true\n', 'utf8')

    for (const tool of ['claude-code', 'continue', 'aider']) {
      await syncEcosystemTool({ tool, modelHome, port: 9934, gatewayKey: 'gw-eco-secret', model: 'smart/coding', dirs })
    }
    const st = await getEcosystemStatus({ modelHome, port: 9934, gatewayKey: 'gw-eco-secret', dirs })
    assert.ok(['claude-code', 'continue', 'aider'].every((id) => st.tools.find((t) => t.id === id)?.synced === true))
    assert.ok(!st.snippets.powershell.includes('gw-eco-secret'))
    const ccMid = JSON.parse(readFileSync(join(dirs.claudeHome, 'settings.json'), 'utf8'))
    assert.equal(ccMid.env.ANTHROPIC_API_KEY, '')
    const ctYamlMid = readFileSync(join(dirs.continueHome, 'config.yaml'), 'utf8')
    assert.ok(ctYamlMid.includes('schema: v1') && ctYamlMid.includes('provider: openai') && ctYamlMid.includes('smart/coding'))
    const ctJsonMid = JSON.parse(readFileSync(join(dirs.continueHome, 'config.json'), 'utf8'))
    assert.equal(ctJsonMid.models[0]._dmpManaged, undefined)
    const aiMetaMid = JSON.parse(readFileSync(join(dirs.aiderHome, '.aider.model.metadata.json'), 'utf8'))
    assert.equal(aiMetaMid['openai/smart/coding'].max_input_tokens, 128000)
    assert.ok(readFileSync(join(dirs.aiderHome, '.aider.conf.yml'), 'utf8').includes('model-metadata-file:'))

    for (const tool of ['claude-code', 'continue', 'aider']) {
      await unsyncEcosystemTool({ tool, modelHome, dirs })
    }
    const cc = JSON.parse(readFileSync(join(dirs.claudeHome, 'settings.json'), 'utf8'))
    assert.equal(cc.theme, 'dark')
    assert.equal(cc.env.FOO, 'bar')
    assert.equal(cc.env.ANTHROPIC_BASE_URL, undefined)
    assert.equal(cc.env.ANTHROPIC_API_KEY, undefined)
    const ct = JSON.parse(readFileSync(join(dirs.continueHome, 'config.json'), 'utf8'))
    assert.equal(ct.models.length, 1)
    assert.equal(ct.models[0].title, 'Orig')
    assert.equal(existsSync(join(dirs.continueHome, 'config.yaml')), false)
    const ai = readFileSync(join(dirs.aiderHome, '.aider.conf.yml'), 'utf8')
    assert.equal(ai.trim(), 'dark-mode: true')
    assert.equal(existsSync(join(dirs.aiderHome, '.aider.model.metadata.json')), false)
  })

  // 12) Declarative Web-CDP profile validation & gateway entry registration
  await test('declarativeCdp rejects unsafe selectors & registers enabled profile', async () => {
    assert.throws(() => normalizeWebCdpProfile({
      id: 'bad',
      port: 9240,
      urlOrigin: 'https://example.com',
      models: ['m1'],
      selectors: { input: 'textarea; window.alert(1)', assistantMsg: 'div' },
    }))
    const saved = await upsertWebCdpProfile(modelHome, {
      id: 'demo-web',
      label: 'Demo Web',
      enabled: true,
      port: 9244,
      urlOrigin: 'https://example.com',
      models: ['demo-1'],
      selectors: { input: 'textarea', sendBtn: 'button[type="submit"]', assistantMsg: '[class*="markdown"]' },
    })
    assert.equal(saved.ok, true)
    clearGatewaySnapshotCache()
    const snap = loadGatewaySnapshot(modelHome, dshHome)
    const ent = snap.entries.find((e) => e.name === 'webcdp-demo-web')
    assert.ok(ent)
    assert.equal(ent.adapterName, 'declarative-cdp')
    assert.equal(ent.models[0].alias, 'webcdp-demo-web/demo-1')
  })

  // 13) Auto-detect Web-CDP tabs & template generator (read-only, filters localhost, handles verify_required)
  await test('declarativeCdp auto-detects matching profile from CDP tab & enforces ALLOW parity', async () => {
    assert.equal(deriveProfileIdFromOrigin('https://chat.qwen.ai'), 'qwen-ai')
    assert.equal(deriveProfileIdFromOrigin('https://www.qianwen.com'), 'qianwen-com')
    const mockTabs = [
      { id: 'local', type: 'page', title: 'Local', url: 'http://127.0.0.1:3000/app', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/local' },
      { id: 'qw', type: 'page', title: '通义千问', url: 'https://www.qianwen.com/chat?token=secret', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/qw' },
    ]
    const listed = await listWebCdpTabs(9222, { listFn: async () => mockTabs })
    assert.equal(listed.ok, true)
    assert.equal(listed.tabs.length, 1)
    assert.equal(listed.tabs[0].origin, 'https://www.qianwen.com')
    assert.ok(!listed.tabs[0].url.includes('secret'), 'query string should be stripped from tab URL')

    const makeConn = (evalResult) => () => ({
      ready: Promise.resolve(),
      send: async () => ({}),
      evaluate: async () => evalResult,
      close () {},
    })
    const det = await detectWebCdpProfile({
      port: 9222,
      targetId: 'qw',
      listFn: async () => mockTabs,
      connectFn: makeConn({
        verify: false,
        origin: 'https://www.qianwen.com',
        title: '通义千问',
        selectors: {
          input: 'textarea[placeholder*="问"]',
          sendBtn: 'button[aria-label="发送"]',
          stopBtn: '',
          assistantMsg: '.markdown-body',
          verifyModal: '[class*="captcha"]',
        },
        matched: { input: true, sendBtn: true, stopBtn: false, assistantMsg: true, verifyModal: true },
        counts: { input: 1, sendBtn: 1, stopBtn: 0, assistantMsg: 2 },
      }),
    })
    assert.equal(det.ok, true)
    assert.equal(det.profile.id, 'qianwen-com')
    assert.equal(det.profile.enabled, false)
    assert.equal(det.profile.urlOrigin, 'https://www.qianwen.com')
    assert.equal(det.profile.selectors.assistantMsg, '.markdown-body')
    assert.ok(det.profile.selectors.stopBtn.includes('stop'))

    const detEmpty = await detectWebCdpProfile({
      port: 9222,
      targetId: 'qw',
      listFn: async () => mockTabs,
      connectFn: makeConn({
        verify: false,
        origin: 'https://www.qianwen.com',
        title: '千问新对话',
        selectors: { input: '', sendBtn: '', stopBtn: '', assistantMsg: '', verifyModal: '' },
        matched: { input: false, sendBtn: false, stopBtn: false, assistantMsg: false, verifyModal: false },
        counts: { input: 0, sendBtn: 0, stopBtn: 0, assistantMsg: 0 },
      }),
    })
    assert.equal(detEmpty.ok, true)
    assert.ok(detEmpty.warning && detEmpty.warning.includes('assistantMsg'))

    const detVerify = await detectWebCdpProfile({
      port: 9222,
      targetId: 'qw',
      listFn: async () => mockTabs,
      connectFn: makeConn({ verify: true }),
    })
    assert.equal(detVerify.ok, false)
    assert.equal(detVerify.code, 'verify_required')

    const idxSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    assert.ok(idxSrc.includes("'^/web-cdp/profiles/tabs$'"))
    assert.ok(idxSrc.includes("'^/web-cdp/profiles/detect$'"))
  })
} finally {
  if (gw) await gw.stop().catch(() => {})
  if (ctrl) await ctrl.close().catch(() => {})
  for (const s of servers) { try { s.close() } catch { /* ignore */ } }
  if (origModelHome === undefined) delete process.env.DSH_MODEL_HOME
  else process.env.DSH_MODEL_HOME = origModelHome
  rmSync(root, { recursive: true, force: true })
}

console.log(`RESULT: pass ${pass} / fail ${fail}`)
process.exitCode = fail > 0 ? 1 : 0
