// tests/usage-realtime.mjs — 实时 Token 用量采集、dsh-model-* 归一化、去重合并与自动刷新回归测试
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { normalizeUsageProvider, matchesUsageProvider, baseChannelProviderId, queryUsage } from '../core/insights.js'
import { ledgerUsage, clearLedgerCache } from '../core/usage-ledger.js'
import { extractUsageFromObject, createUsageTap, createGatewayUsageRecorder } from '../core/gateway-usage.js'
import { createLocalGateway } from '../core/local-gateway.js'
import { createLocalControl } from '../core/control.js'

const require = createRequire(import.meta.url)

let pass = 0
let fail = 0
const t = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra) }
}

/* ── 1. Provider 归一化与区域匹配 ── */
t('normalizeUsageProvider 仅剥离 dsh-model- 前缀',
  normalizeUsageProvider('dsh-model-meoo') === 'meoo' &&
  normalizeUsageProvider('dsh-model-workbuddy-global') === 'workbuddy-global' &&
  normalizeUsageProvider('dsh-model-trae-cdp') === 'trae-cdp' &&
  normalizeUsageProvider('dsh-model-doubao-cdp') === 'doubao-cdp' &&
  normalizeUsageProvider('deepseek-account') === 'deepseek-account' &&
  normalizeUsageProvider('p1') === 'p1' &&
  normalizeUsageProvider('') === 'unknown')

t('matchesUsageProvider 支持 dsh-model-* 等价与多区聚合/隔离',
  matchesUsageProvider('dsh-model-meoo', 'meoo') === true &&
  matchesUsageProvider('dsh-model-codearts', 'codearts') === true &&
  matchesUsageProvider('dsh-model-workbuddy-global', 'workbuddy') === true &&
  matchesUsageProvider('workbuddy-cn', 'workbuddy') === true &&
  matchesUsageProvider('workbuddy-cn', 'workbuddy-global') === false &&
  matchesUsageProvider('dsh-model-trae-cdp', 'trae') === true &&
  matchesUsageProvider('dsh-model-doubao-cdp', 'doubao') === true &&
  matchesUsageProvider('trae-cn', 'trae-global') === false &&
  matchesUsageProvider('qoder-global', 'qoder') === true &&
  matchesUsageProvider('qwenwork-global', 'qwenwork') === true &&
  matchesUsageProvider('dsh-model-meoo', 'codearts') === false)

t('baseChannelProviderId 映射多区根 ID',
  baseChannelProviderId('dsh-model-workbuddy-global') === 'workbuddy' &&
  baseChannelProviderId('dsh-model-trae-cdp') === 'trae' &&
  baseChannelProviderId('dsh-model-doubao-cdp') === 'doubao' &&
  baseChannelProviderId('dsh-model-trae-global') === 'trae' &&
  baseChannelProviderId('dsh-model-qoder-global') === 'qoder' &&
  baseChannelProviderId('dsh-model-qwenwork-global') === 'qwenwork' &&
  baseChannelProviderId('dsh-model-meoo') === 'meoo')

const quNorm = queryUsage({
  recs: [
    { t: Date.now() - 1000, p: 'dsh-model-meoo', m: 'meoo/qwen4-max', i: 1000, o: 200, c: 500 },
    { t: Date.now() - 2000, p: 'meoo', m: 'meoo/qwen4-max', i: 400, o: 100, c: 0 },
  ],
  range: '1d',
  provider: 'meoo',
})
t('queryUsage 归一化合并 dsh-model-meoo 与 meoo',
  quNorm.totals.requests === 2 && quNorm.totals.tokens === 1700 && quNorm.byProvider.length === 1 && quNorm.byProvider[0].provider === 'meoo',
  JSON.stringify(quNorm.totals))

/* ── 2. usage-tap 与 extractUsageFromObject ── */
t('extractUsageFromObject 支持 OpenAI Chat / Responses / Anthropic 格式',
  (() => {
    const a = extractUsageFromObject({ usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 600 } } })
    const b = extractUsageFromObject({ response: { usage: { input_tokens: 800, output_tokens: 100, input_tokens_details: { cached_tokens: 200 } } } })
    const c = extractUsageFromObject({ usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 50, output_tokens: 80 } })
    return a?.prompt === 1000 && a.cached === 600 && a.output === 200 &&
      b?.prompt === 800 && b.cached === 200 && b.output === 100 &&
      c?.prompt === 650 && c.cached === 500 && c.cacheWrite === 50 && c.output === 80
  })())

const streamTap = createUsageTap({ isStream: true })
streamTap.push('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n')
streamTap.push('data: {"choices":[{"delta":{"content":"world"}}]}\n\n')
streamTap.push('data: {"choices":[],"usa')
streamTap.push('ge":{"prompt_tokens":300,"completion_tokens":45,"prompt_tokens_details":{"cached_tokens":150}}}\n\ndata: [DONE]\n\n')
const streamUsage = streamTap.finish()
t('createUsageTap 跨分片解析 SSE usage',
  streamUsage?.prompt === 300 && streamUsage.cached === 150 && streamUsage.output === 45,
  JSON.stringify(streamUsage))

/* ── 3. ledgerUsage dsh-model-* 归一化与 1-to-1 去重合并 ── */
const modelHome = mkdtempSync(join(tmpdir(), 'dmp-usage-rt-'))
const dshHome = mkdtempSync(join(tmpdir(), 'dmp-usage-dsh-'))
let mockUpstream = null
let gw = null
let ctrl = null

try {
  let sqliteOk = false
  try {
    const { DatabaseSync } = require('node:sqlite')
    sqliteOk = true
    clearLedgerCache()
    mkdirSync(join(dshHome, 'bot'), { recursive: true })
    const dbPath = join(dshHome, 'bot', 'usage.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('CREATE TABLE calls (key TEXT PRIMARY KEY, session TEXT, time INTEGER, provider TEXT, model TEXT, kind TEXT, live INTEGER, input INTEGER, cache_read INTEGER, cache_write INTEGER, output INTEGER, calls INTEGER)')
    const now = Date.now()
    const ins = db.prepare('INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    // dsh-model-meoo: input=400, cache_read=600 -> prompt=1000, output=150, total=1150
    ins.run('m1', 's1', now - 20000, 'dsh-model-meoo', 'meoo/qwen4-max', 'turn', 1, 400, 600, 0, 150, 1)
    // codearts & dsh-model-codearts 合并
    ins.run('c1', 's1', now - 15000, 'dsh-model-codearts', 'codearts/glm-5.3', 'turn', 1, 200, 300, 0, 50, 1)
    ins.run('c2', 's1', now - 10000, 'codearts', 'glm-5.3', 'turn', 1, 100, 0, 0, 20, 1)
    db.close()

    const meooOnly = ledgerUsage({ dshHome, range: '7d', provider: 'meoo' })
    t('ledgerUsage(provider=meoo) 命中 dsh-model-meoo',
      meooOnly?.totals?.requests === 1 && meooOnly.totals.tokens === 1150 && meooOnly.totals.cacheHitRate === 60 && meooOnly.source === 'ledger',
      JSON.stringify(meooOnly?.totals))

    const caOnly = ledgerUsage({ dshHome, range: '7d', provider: 'codearts' })
    t('ledgerUsage(provider=codearts) 合并 codearts + dsh-model-codearts',
      caOnly?.totals?.requests === 2 && caOnly.totals.tokens === 670,
      JSON.stringify(caOnly?.totals))

    // 已落账的 1 条完全去重（1-to-1）
    const dedupExact = ledgerUsage({
      dshHome, range: '7d', provider: 'meoo',
      extraRecs: [{ t: now - 18000, p: 'meoo', m: 'qwen4-max', i: 1000, c: 600, o: 150 }],
    })
    t('ledgerUsage 1-to-1 去重：已落账记录不重复计数且 source=ledger',
      dedupExact?.totals?.requests === 1 && dedupExact.totals.tokens === 1150 && dedupExact.source === 'ledger',
      JSON.stringify({ source: dedupExact?.source, totals: dedupExact?.totals }))

    // 相同 token 调用出现 2 次，账本只有 1 条 -> 仅合并第 2 条
    const dedupMulti = ledgerUsage({
      dshHome, range: '7d', provider: 'meoo',
      extraRecs: [
        { t: now - 18000, p: 'meoo', m: 'meoo/qwen4-max', i: 1000, c: 600, o: 150 },
        { t: now - 17000, p: 'meoo', m: 'meoo/qwen4-max', i: 1000, c: 600, o: 150 },
      ],
    })
    t('ledgerUsage 1-to-1 多重集合去重：2 条中仅新增第 2 条',
      dedupMulti?.totals?.requests === 2 && dedupMulti.totals.tokens === 2300 && dedupMulti.source === 'ledger+gateway',
      JSON.stringify({ source: dedupMulti?.source, totals: dedupMulti?.totals }))

    // 尚未落账的新调用立刻可见且 source=ledger+gateway
    const withNew = ledgerUsage({
      dshHome, range: '7d', provider: 'meoo',
      extraRecs: [{ t: now - 1000, p: 'meoo', m: 'meoo/qwen4-max', i: 500, c: 250, o: 100 }],
    })
    t('ledgerUsage 合并未落账实时网关记录且精确计算总 Token',
      withNew?.totals?.requests === 2 && withNew.totals.input === 650 && withNew.totals.cached === 850 && withNew.totals.output === 250 && withNew.totals.tokens === 1750 && withNew.source === 'ledger+gateway',
      JSON.stringify({ source: withNew?.source, totals: withNew?.totals }))
  } catch (e) {
    if (sqliteOk) throw e
    console.log('skip sqlite assertions (node:sqlite unavailable)')
  }

  /* ── 4. 真实网关 + mock 上游 + control 实时统计与 stream_options 降级 ── */
  const seenUpstreamBodies = []
  let rejectStreamOptions = false
  mockUpstream = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    seenUpstreamBodies.push({ url: req.url, body })
    if (req.url === '/v1/responses') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'not found' } }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      if (rejectStreamOptions && body.stream_options) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Unsupported parameter: stream_options' } }))
        return
      }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write('data: {"id":"c1","model":"mock-m","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n')
        res.write('data: {"id":"c1","model":"mock-m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":100}}}\n\n')
        res.end('data: [DONE]\n\n')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'c2',
        model: 'mock-m',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } },
      }))
      return
    }
    res.writeHead(404); res.end()
  })
  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r))
  const upPort = mockUpstream.address().port

  const gwKey = 'dmp-test-rt-key'
  writeFileSync(join(modelHome, 'secrets.json'), JSON.stringify({
    gatewayKey: gwKey,
    apikeys: { mockrt: { key: 'sk-up', base: `http://127.0.0.1:${upPort}/v1` } },
  }))
  writeFileSync(join(modelHome, 'config.json'), JSON.stringify({ port: 0, disabledSources: [] }))
  writeFileSync(join(modelHome, 'engine.yaml'), [
    'config-version: 8',
    'api-keys:',
    '  openai-compatibility:',
    '    - name: mockrt',
    `      base-url: http://127.0.0.1:${upPort}/v1`,
    '      keys:',
    '        - api-key: sk-up',
    '      models:',
    '        - name: mock-m',
    '          alias: mockrt/mock-m',
  ].join('\n'))

  gw = createLocalGateway({ modelHome, dshHome, port: 0, applyEnv: false })
  const st = await gw.start()
  ctrl = createLocalControl({ modelHome, dshHome, localGateway: gw })
  const gwBase = `http://127.0.0.1:${st.port}`
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${gwKey}` }

  // 4a. 流式 /v1/chat/completions
  const r1 = await fetch(`${gwBase}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'mockrt/mock-m', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  })
  await r1.text()
  // 4b. 非流式 /v1/chat/completions
  const r2 = await fetch(`${gwBase}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'mockrt/mock-m', stream: false, messages: [{ role: 'user', content: 'hi2' }] }),
  })
  await r2.text()

  // 立刻查询（未等 2s flush）
  const liveQ = await ctrl.handle('GET', '/usage/query?range=1d&provider=mockrt', undefined, 'zh')
  t('网关调用完成即刻可在 /usage/query 看到实时 Token（未等落盘）',
    liveQ.status === 200 && liveQ.body?.totals?.requests === 2 && liveQ.body?.totals?.tokens === 390 && liveQ.body?.source === 'ledger+gateway',
    JSON.stringify({ source: liveQ.body?.source, totals: liveQ.body?.totals }))

  // 4c. 流式 /v1/responses（验证发送 stream_options: { include_usage: true }）
  const r3 = await fetch(`${gwBase}/v1/responses`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'mockrt/mock-m', stream: true, input: 'hello' }),
  })
  await r3.text()
  const respCall = seenUpstreamBodies.filter((x) => x.url === '/v1/chat/completions')[2]
  t('流式 /v1/responses 自动附加 stream_options.include_usage=true',
    respCall?.body?.stream_options?.include_usage === true,
    JSON.stringify(respCall?.body))

  // 4d. 上游拒收 stream_options 返回 400 -> 自动剥离重试成功
  rejectStreamOptions = true
  const r4 = await fetch(`${gwBase}/v1/responses`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'mockrt/mock-m', stream: true, input: 'retry me' }),
  })
  const r4Text = await r4.text()
  t('上游拒收 stream_options 返回 400 时自动剥离重试成功',
    r4.status === 200 && r4Text.includes('response.completed'),
    JSON.stringify({ status: r4.status, len: r4Text.length }))

  // 4e. 非流式 /v1/responses
  rejectStreamOptions = false
  const r5 = await fetch(`${gwBase}/v1/responses`, {
    method: 'POST', headers,
    body: JSON.stringify({ model: 'mockrt/mock-m', stream: false, input: 'nonstream' }),
  })
  await r5.text()

  // flush 落盘并验证 stats.json
  await gw.flushUsage()
  const savedStats = JSON.parse(readFileSync(join(modelHome, 'stats.json'), 'utf8'))
  const mockRecs = (savedStats.recs || []).filter((r) => r.p === 'mockrt')
  t('flushUsage 持久化全部 5 次网关调用到 stats.json',
    mockRecs.length === 5 && mockRecs.reduce((s, r) => s + r.i + r.o, 0) === (240 + 150 + 240 + 240 + 150),
    JSON.stringify({ count: mockRecs.length, recs: mockRecs }))

  const overviewRes = await ctrl.handle('GET', '/overview', undefined, 'zh')
  const usageQ = await ctrl.handle('GET', '/usage/query?range=1d&provider=mockrt', undefined, 'zh')
  t('落盘后 /usage/query 精确返回 5 次 / 1020 Token 且无重复累加',
    usageQ.body?.totals?.requests === 5 && usageQ.body?.totals?.tokens === 1020 && overviewRes.status === 200,
    JSON.stringify(usageQ.body?.totals))

  // createGatewayUsageRecorder 独立 flush 测试
  const rec2 = createGatewayUsageRecorder({ modelHome, flushDelayMs: 60000 })
  rec2.record({ provider: 'dsh-model-meoo', model: 'meoo/qwen4-max', usage: { prompt_tokens: 10, completion_tokens: 5 }, at: Date.now() })
  t('getPendingUsageRecs 在落盘前暴露未落盘记录', rec2.getPendingRecs().length === 1 && rec2.getPendingRecs()[0].p === 'meoo')
  await rec2.dispose()
  t('dispose 后 getPendingUsageRecs 清空', rec2.getPendingRecs().length === 0)

  /* ── 5. client.js 自动刷新与归一化断言 ── */
  const clSrc = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  t('client.js UsagePane 包含 15s 可见性感知自动刷新、手动刷新与 ledger+gateway 标签',
    clSrc.includes('USAGE_AUTO_REFRESH_MS = 15000') &&
    clSrc.includes('visibilitychange') &&
    clSrc.includes('ledger+gateway') &&
    clSrc.includes('来源：调用账本 + 实时网关') &&
    clSrc.includes('每 15 秒自动更新'))
  t('client.js CreditChip 归一化 dsh-model- 前缀并在展开时定时刷新',
    clSrc.includes("replace(/^dsh-model-/i, '')") &&
    clSrc.includes('refreshUsageRef'))
} finally {
  if (ctrl) await ctrl.close().catch(() => {})
  if (gw) await gw.stop().catch(() => {})
  if (mockUpstream) await new Promise((r) => mockUpstream.close(r))
  rmSync(modelHome, { recursive: true, force: true })
  rmSync(dshHome, { recursive: true, force: true })
}

console.log(`USAGE-REALTIME RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
