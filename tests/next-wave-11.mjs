// tests/next-wave-11.mjs — 第三批 11 项安全/防浪费/质量/可观测性/多端能力离线全量回归测试
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSecretRedactor, createStreamRestorer, isLocalHostUrl } from '../core/security-redactor.js'
import { createCatalogRadar, diffCatalogSnapshots } from '../core/catalog-radar.js'
import { deduplicateFileReadMessages } from '../core/token-saver.js'
import { inspectModelOutput, computeParetoRanking, createHookEngine, normalizeHookRule } from '../core/output-quality.js'
import { createCostAttribution, resolveSourceFromReq, resolveWorkspaceHint, createTraceReplaySandbox, createNativeNotifier } from '../core/observability-ext.js'
import { createLanGatewayManager, isIpAllowed, createQuotaDrainer } from '../core/lan-and-drainer.js'
import { createLocalGateway, clearGatewaySnapshotCache } from '../core/local-gateway.js'
import { createLocalControl } from '../core/control.js'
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

async function readBody (req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return Buffer.concat(chunks).toString('utf8')
}

const origModelHome = process.env.DSH_MODEL_HOME
const root = mkdtempSync(join(tmpdir(), 'dmp-wave11-'))
const modelHome = join(root, 'model')
const dshHome = join(root, 'dsh')
mkdirSync(modelHome, { recursive: true })
mkdirSync(dshHome, { recursive: true })
process.env.DSH_MODEL_HOME = modelHome

let mockUpstream = null
let gw = null
let ctrl = null

try {
  // 1) Outbound Secret / PII Redaction Guard + cross-chunk SSE restore
  await test('secretRedactor redacts API key/DB URL/PII, skips localhost, restores across SSE chunks', async () => {
    const red = createSecretRedactor({ modelHome })
    await red.updateConfig({ enabled: true, redactPii: true })
    assert.equal(isLocalHostUrl('http://127.0.0.1:11434/v1'), true)
    assert.equal(isLocalHostUrl('https://api.openai.com/v1'), false)
    const fakeKey = 'sk-proj-1234567890abcdefghijklmnop'
    const fakeDb = 'postgres://admin:superpass@db.example.com:5432/app'
    const payload = {
      messages: [{ role: 'user', content: `key=${fakeKey} db=${fakeDb} phone=13800138000` }],
    }
    const localSkip = red.redactPayload(payload, { baseUrl: 'http://127.0.0.1:11434/v1' })
    assert.equal(localSkip.count, 0)
    const rd = red.redactPayload(payload, { baseUrl: 'https://api.openai.com/v1' })
    assert.equal(rd.count, 3)
    const wire = rd.payload.messages[0].content
    assert.ok(!wire.includes(fakeKey))
    assert.ok(!wire.includes('superpass'))
    assert.ok(!wire.includes('13800138000'))
    // Cross-chunk SSE placeholder restoration
    const keyTok = [...rd.map.entries()].find(([, v]) => v === fakeKey)?.[0]
    assert.ok(keyTok)
    const restorer = createStreamRestorer(rd.map)
    const a = restorer.push(`Echo: ${keyTok.slice(0, 8)}`)
    const b = restorer.push(`${keyTok.slice(8)} done`)
    const c = restorer.flush()
    assert.equal(a + b + c, `Echo: ${fakeKey} done`)
    // Status never leaks secrets
    const st = await red.getStatus()
    assert.ok(!JSON.stringify(st).includes(fakeKey))
  })

  // 2) Rate Drift & Catalog Radar
  await test('catalogRadar detects free_to_paid and adds to demotedFromFree', async () => {
    const radar = createCatalogRadar({ modelHome })
    const e1 = [{ name: 'p1', models: [{ raw: 'm1', alias: 'p1/m1', creditMultiplier: 0, contextWindow: 128000 }] }]
    const s1 = await radar.scan(e1)
    assert.equal(s1.baselineInitialized, true)
    const e2 = [{ name: 'p1', models: [{ raw: 'm1', alias: 'p1/m1', creditMultiplier: 0.5, contextWindow: 64000 }] }]
    const s2 = await radar.scan(e2)
    assert.ok(s2.changes.some((c) => c.kind === 'free_to_paid'))
    assert.ok(s2.changes.some((c) => c.kind === 'context_shrunk'))
    assert.equal(radar.isDemotedFromFree('p1/m1'), true)
    const directDiff = diffCatalogSnapshots({ 'a/b': { provider: 'a', contextWindow: 100, creditMultiplier: 0, isFree: true } }, {})
    assert.equal(directDiff.changes[0].kind, 'model_removed')
  })

  // 3) File-Read Deduplication
  await test('deduplicateFileReadMessages folds unchanged trailing read & keeps modified file', () => {
    const big = 'export function helloWorld() { return 42 }\n'.repeat(30)
    const fp = join(root, 'sample.js')
    writeFileSync(fp, big, 'utf8')
    const msgs = [
      { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: JSON.stringify({ path: fp }) } }] },
      { role: 'tool', tool_call_id: 'c1', content: big },
      { role: 'assistant', tool_calls: [{ id: 'c2', function: { name: 'read_file', arguments: JSON.stringify({ path: fp }) } }] },
      { role: 'tool', tool_call_id: 'c2', content: big },
    ]
    const r = deduplicateFileReadMessages(msgs, { skipBeforeIdx: 2 })
    assert.equal(r.changed, true)
    assert.equal(r.dedupCount, 1)
    assert.ok(r.messages[1].content === big) // prefix untouched
    assert.ok(r.messages[3].content.includes('内容完全一致'))
    assert.ok(r.savedChars > 500)
  })

  // 4) Output Quality Gate
  await test('inspectModelOutput catches empty, ngram loop, bad JSON, unclosed fence', () => {
    assert.equal(inspectModelOutput('   ').issue, 'empty_response')
    assert.equal(inspectModelOutput('repeat_chunk_123456 '.repeat(8)).issue, 'ngram_loop')
    assert.equal(inspectModelOutput('{not json', { expectJson: true }).issue, 'invalid_json')
    assert.equal(inspectModelOutput('```json\n{"ok":true}\n```', { expectJson: true }).ok, true)
    assert.equal(inspectModelOutput('Here is code:\n```js\nconst x = 1\n' + 'a'.repeat(40), { finishReason: 'stop' }).issue, 'unclosed_code_fence')
    assert.equal(inspectModelOutput('', { allowEmptyWithToolCalls: true }).ok, true)
  })

  // 5) Pareto Strategy Profiles
  await test('computeParetoRanking favors free under saver and top-cap under quality', () => {
    const entries = [
      { name: 'cheap', models: [{ raw: 'mini-free', alias: 'cheap/mini-free', creditMultiplier: 0 }] },
      { name: 'flagship', models: [{ raw: 'opus-4', alias: 'flagship/opus-4', creditMultiplier: 1.5, contextWindow: 200000, multimodal: true }] },
    ]
    const saver = computeParetoRanking({ entries, strategy: 'saver' })
    const quality = computeParetoRanking({ entries, strategy: 'quality' })
    assert.equal(saver.recommendedGroups.coding[0], 'cheap/mini-free')
    assert.equal(quality.recommendedGroups.coding[0], 'flagship/opus-4')
    assert.equal(quality.recommendedOrchestrator.planner, 'flagship/opus-4')
    assert.equal(quality.recommendedOrchestrator.executor, 'cheap/mini-free')
  })

  // 6) Lightweight Middleware Hooks (declarative, no eval)
  await test('hookEngine rewrites model, drops fields, filters forbidden headers', async () => {
    assert.deepEqual(normalizeHookRule({ addHeaders: { host: 'evil', authorization: 'x', 'x-custom': 'ok' } }).addHeaders, { 'x-custom': 'ok' })
    const he = createHookEngine({ modelHome })
    await he.upsertRule({ id: 'r1', matchModel: 'legacy/*', rewriteModel: 'new-model', dropFields: ['reasoning_effort'], addHeaders: { 'x-tenant': 't1' } })
    const out = he.applyHooks({ model: 'legacy/v1', reasoning_effort: 'high', messages: [] }, { provider: 'p', model: 'legacy/v1' })
    assert.equal(out.payload.model, 'new-model')
    assert.equal(out.payload.reasoning_effort, undefined)
    assert.deepEqual(out.extraHeaders, { 'x-tenant': 't1' })
    assert.deepEqual(out.appliedRuleIds, ['r1'])
  })

  // 7) Cost Attribution + Trace Replay Sandbox + Native Notifier
  await test('costAttribution, replaySandbox, and nativeNotifier throttling', async () => {
    assert.equal(resolveSourceFromReq({ headers: { 'user-agent': 'claude-code/1.0' } }), 'claude-code')
    assert.equal(resolveWorkspaceHint({ headers: { 'x-dmp-workspace': 'C:\\proj\\my-app' } }), 'my-app')
    const attr = createCostAttribution({ modelHome })
    attr.record({ source: 'codex', workspace: 'my-app', promptTokens: 1000, outputTokens: 200, creditMultiplier: 0.5 })
    await attr.flush()
    const rep = await attr.getReport()
    assert.equal(rep.bySource[0].key, 'codex')
    assert.equal(rep.byWorkspace[0].key, 'my-app')
    attr.dispose()

    const sb = createTraceReplaySandbox({ capacity: 2 })
    assert.equal(sb.capture({ model: 'm1', payload: { model: 'm1', messages: [] } }), false) // off by default
    sb.setEnabled(true)
    sb.capture({ id: '1', model: 'm1', payload: { model: 'm1', messages: [{ role: 'user', content: 'a' }] } })
    sb.capture({ id: '2', model: 'm1', payload: { model: 'm1', messages: [{ role: 'user', content: 'b' }] } })
    sb.capture({ id: '3', model: 'm1', payload: { model: 'm1', messages: [{ role: 'user', content: 'c' }] } })
    assert.equal(sb.list().items.length, 2)
    sb.setEnabled(false)
    assert.equal(sb.list().items.length, 0)

    let execCalls = 0
    const notif = createNativeNotifier({ modelHome, platform: 'win32', execImpl: (_exe, _args, _opts, cb) => { execCalls += 1; cb(null) } })
    await notif.updateConfig({ enabled: true, minIntervalMin: 10 })
    const n1 = await notif.notify({ kind: 'budgetAlert', dedupeKey: 'b1', title: 'Alert', body: 'msg' })
    const n2 = await notif.notify({ kind: 'budgetAlert', dedupeKey: 'b1', title: 'Alert', body: 'msg' })
    assert.equal(n1.sent, true)
    assert.equal(n2.sent, false)
    assert.equal(n2.reason, 'throttled')
    assert.equal(execCalls, 1)
  })

  // 8) Real Gateway Integration: Privacy Guard E2E + Quality Gate Failover + LAN Gateway + Quota Drainer + Replay
  let upstreamCount = 0
  const seenUpstreamBodies = []
  mockUpstream = createServer(async (req, res) => {
    const raw = await readBody(req)
    seenUpstreamBodies.push(raw)
    upstreamCount += 1
    const j = JSON.parse(raw || '{}')
    // badprov returns empty 200 to trigger quality gate failover
    if (j.model === 'empty-m') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'e1', choices: [{ message: { role: 'assistant', content: '   ' }, finish_reason: 'stop' }] }))
      return
    }
    const echo = j.messages?.[0]?.content || 'ok'
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ id: 'g1', model: j.model, choices: [{ message: { role: 'assistant', content: `ECHO:${echo}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }))
  })
  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r))
  const upPort = mockUpstream.address().port

  await writeJsonAtomic(join(modelHome, 'config.json'), {
    autoSyncDsh: false,
    smartRouter: {
      enabled: true,
      stickyEnabled: false,
      freeFallbackOnSafe: false,
      qualityGuardEnabled: true,
      groups: [{ id: 'coding', label: 'coding', candidates: ['badprov/empty-m', 'goodprov/ok-m'] }],
    },
    dshModels: { badprov: ['empty-m'], goodprov: ['ok-m'] },
  })
  await writeJsonAtomic(join(modelHome, 'secrets.json'), {
    gatewayKey: 'gw-w11-key',
    apikeys: {
      badprov: { key: 'sk-b', base: `http://127.0.0.1:${upPort}/v1` },
      goodprov: { key: 'sk-g', base: `http://127.0.0.1:${upPort}/v1` },
    },
  })
  clearGatewaySnapshotCache()
  gw = createLocalGateway({ modelHome, dshHome, port: 0, applyEnv: false })
  const gwSt = await gw.start()

  await test('gateway quality gate fails over from empty-200 to good model', async () => {
    const r = await fetch(`http://127.0.0.1:${gwSt.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-w11-key' },
      body: JSON.stringify({ model: 'smart/coding', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(r.status, 200)
    const j = await r.json()
    assert.equal(j.choices[0].message.content, 'ECHO:hi')
  })

  await test('gateway privacy guard redacts outbound & restores response', async () => {
    await gw.secretRedactor.updateConfig({ enabled: true, skipLocalHosts: false })
    const secret = 'sk-proj-999999999999999999999999'
    const beforeLen = seenUpstreamBodies.length
    const r = await fetch(`http://127.0.0.1:${gwSt.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gw-w11-key' },
      body: JSON.stringify({ model: 'goodprov/ok-m', messages: [{ role: 'user', content: `tok=${secret}` }] }),
    })
    assert.equal(r.status, 200)
    assert.equal(r.headers.get('x-dmp-privacy-redacted'), '1')
    assert.ok(!seenUpstreamBodies[beforeLen].includes(secret))
    const j = await r.json()
    assert.equal(j.choices[0].message.content, `ECHO:tok=${secret}`)
    await gw.secretRedactor.updateConfig({ enabled: false })
  })

  await test('controlled LAN gateway enforces IP allowlist, hashed tokens, RPM & blocks admin routes', async () => {
    assert.equal(isIpAllowed('192.168.1.42', ['192.168.1.0/24']), true)
    assert.equal(isIpAllowed('8.8.8.8', ['192.168.0.0/16']), false)
    const lan = createLanGatewayManager({ modelHome, getLocalPort: () => gwSt.port, getGatewayKey: async () => 'gw-w11-key' })
    await lan.updateConfig({ enabled: true, bindHost: '127.0.0.1', port: 0, allowedIps: ['127.0.0.1'] })
    const created = await lan.createToken({ label: 'TestLaptop', rpmLimit: 1, dailyRequestLimit: 10 })
    const lanSt = await lan.getStatus()
    assert.ok(created.token.startsWith('dmp-lan-'))
    assert.ok(!JSON.stringify(lanSt).includes(created.token))
    try {
      const blockedAdmin = await fetch(`http://127.0.0.1:${lanSt.port}/api-model-providers/call`, { method: 'POST', headers: { Authorization: `Bearer ${created.token}` } })
      assert.equal(blockedAdmin.status, 404)
      const okCall = await fetch(`http://127.0.0.1:${lanSt.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${created.token}` },
        body: JSON.stringify({ model: 'goodprov/ok-m', messages: [{ role: 'user', content: 'lan' }] }),
      })
      assert.equal(okCall.status, 200)
      const rateLimited = await fetch(`http://127.0.0.1:${lanSt.port}/v1/models`, { headers: { Authorization: `Bearer ${created.token}` } })
      assert.equal(rateLimited.status, 429)
    } finally {
      await lan.stop()
    }
  })

  await test('quotaDrainer enqueues and runs idle-time batch job', async () => {
    const dr = createQuotaDrainer({
      modelHome,
      getGatewayInfo: async () => ({ running: true, port: gwSt.port, key: 'gw-w11-key' }),
    })
    await dr.enqueueJob({ label: 'DocJob', model: 'goodprov/ok-m', prompt: 'drain-test' })
    const out = await dr.runNext({ force: true })
    assert.equal(out.ran, true)
    assert.equal(out.job.status, 'done')
    assert.equal(out.job.resultPreview, 'ECHO:drain-test')
  })

  await test('control.js serves all 11 new route families', async () => {
    ctrl = createLocalControl({ modelHome, dshHome, lang: 'zh', localGateway: gw })
    for (const route of [
      '/gateway/privacy',
      '/catalog-radar/status',
      '/strategy/status',
      '/hooks/rules',
      '/attribution/report',
      '/replay/status',
      '/notifications/status',
      '/lan-gateway/status',
      '/quota-drainer/status',
    ]) {
      const res = await ctrl.handle('GET', route, undefined, 'zh')
      assert.equal(res.status, 200, `${route} returned ${res.status}`)
    }
  })
} finally {
  if (gw) await gw.stop().catch(() => {})
  if (ctrl) await ctrl.close().catch(() => {})
  if (mockUpstream) mockUpstream.close()
  if (origModelHome === undefined) delete process.env.DSH_MODEL_HOME
  else process.env.DSH_MODEL_HOME = origModelHome
  rmSync(root, { recursive: true, force: true })
}

console.log(`RESULT: pass ${pass} / fail ${fail}`)
process.exitCode = fail > 0 ? 1 : 0
