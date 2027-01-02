// tests/credit-expiry-and-api-quota.mjs — 渠道即将到期积分/到期时间 + API 服务商余额/剩余次数测试
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { setImmediate as idle } from 'node:timers/promises'
import { createApiQuotaTracker, queryProviderBalance } from '../core/api-quota.js'
import { buildOverview } from '../core/insights.js'
import { handleOpsRoutes } from '../core/routes/ops-routes.js'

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

await test('queryProviderBalance parses DeepSeek balance_infos and caches 60s', async () => {
  const tr = createApiQuotaTracker()
  let calls = 0
  const fakeFetch = async (url, opts) => {
    calls += 1
    assert.equal(url, 'https://api.deepseek.com/user/balance')
    assert.equal(opts.headers.authorization, 'Bearer sk-ds-secret-12345')
    return new Response(JSON.stringify({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '18.50', granted_balance: '3.50', topped_up_balance: '15.00' }],
    }), { status: 200, headers: { 'x-ratelimit-remaining-requests': '99', 'x-ratelimit-limit-requests': '100' } })
  }
  const r1 = await queryProviderBalance({ providerId: 'deepseek', key: 'sk-ds-secret-12345', baseUrl: 'https://api.deepseek.com/v1', tracker: tr, fetchImpl: fakeFetch, skipGuard: true })
  assert.equal(r1.supported, true)
  assert.equal(r1.currency, 'CNY')
  assert.equal(r1.balance, 18.5)
  assert.equal(r1.cashBalance, 15)
  assert.equal(r1.voucherBalance, 3.5)
  assert.equal(r1.rateLimit?.remainingRequests, 99)
  assert.ok(!JSON.stringify(r1).includes('sk-ds-secret-12345'), 'must never leak API key')

  const r2 = await queryProviderBalance({ providerId: 'deepseek', key: 'sk-ds-secret-12345', baseUrl: 'https://api.deepseek.com/v1', tracker: tr, fetchImpl: fakeFetch, skipGuard: true })
  assert.equal(r2.fromCache, true)
  assert.equal(calls, 1)

  const r3 = await queryProviderBalance({ providerId: 'deepseek', key: 'sk-ds-secret-12345', baseUrl: 'https://api.deepseek.com/v1', tracker: tr, fetchImpl: fakeFetch, skipGuard: true, force: true })
  assert.equal(calls, 2)
  assert.equal(r3.balance, 18.5)
})

await test('queryProviderBalance handles OpenRouter /key + /credits fallback & free tier', async () => {
  const tr = createApiQuotaTracker()
  const fakeFetch = async (url) => {
    if (url.endsWith('/key')) {
      return new Response(JSON.stringify({ data: { limit: null, limit_remaining: null, usage: 1.25, is_free_tier: false } }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: { total_credits: 20, total_usage: 5.5 } }), { status: 200 })
  }
  const r = await queryProviderBalance({ providerId: 'openrouter', key: 'sk-or-test', baseUrl: 'https://openrouter.ai/api/v1', tracker: tr, fetchImpl: fakeFetch, skipGuard: true })
  assert.equal(r.currency, 'USD')
  assert.equal(r.balance, 14.5)
  assert.equal(r.limit, 20)
  assert.equal(r.used, 5.5)

  const tr2 = createApiQuotaTracker()
  const freeFetch = async (url) => url.endsWith('/key')
    ? new Response(JSON.stringify({ data: { limit: null, limit_remaining: null, usage: 0, is_free_tier: true } }), { status: 200 })
    : new Response('{}', { status: 403 })
  const rf = await queryProviderBalance({ providerId: 'openrouter', key: 'sk-or-free', baseUrl: 'https://openrouter.ai/api/v1', tracker: tr2, fetchImpl: freeFetch, skipGuard: true })
  assert.equal(rf.isFreeTier, true)
  assert.equal(rf.kind, 'free')
})

await test('queryProviderBalance handles Moonshot (.cn/.ai), SiliconFlow 410, StepFun, DeepInfra', async () => {
  const ms = await queryProviderBalance({
    providerId: 'moonshot', key: 'sk-ms-1', baseUrl: 'https://api.moonshot.ai/v1',
    tracker: createApiQuotaTracker(), skipGuard: true,
    fetchImpl: async () => new Response(JSON.stringify({ data: { available_balance: 9.2, cash_balance: 4.2, voucher_balance: 5.0 } }), { status: 200 }),
  })
  assert.equal(ms.currency, 'USD')
  assert.equal(ms.balance, 9.2)
  assert.equal(ms.voucherBalance, 5)

  const sf = await queryProviderBalance({
    providerId: 'siliconflow', key: 'sk-sf-1', baseUrl: 'https://api.siliconflow.cn/v1',
    tracker: createApiQuotaTracker(), skipGuard: true,
    fetchImpl: async () => new Response('Gone', { status: 410 }),
  })
  assert.equal(sf.supported, false)
  assert.ok(sf.note.includes('410'))

  const st = await queryProviderBalance({
    providerId: 'stepfun', key: 'sk-st-1', baseUrl: 'https://api.stepfun.com/v1',
    tracker: createApiQuotaTracker(), skipGuard: true,
    fetchImpl: async () => new Response(JSON.stringify({ balance: 12, total_cash_balance: 10, total_voucher_balance: 2 }), { status: 200 }),
  })
  assert.equal(st.currency, 'CNY')
  assert.equal(st.balance, 12)

  const di = await queryProviderBalance({
    providerId: 'deepinfra', key: 'sk-di-1', baseUrl: 'https://api.deepinfra.com/v1/openai',
    tracker: createApiQuotaTracker(), skipGuard: true,
    fetchImpl: async () => new Response(JSON.stringify({ balance: 7.75, total_amount: 1.25 }), { status: 200 }),
  })
  assert.equal(di.currency, 'USD')
  assert.equal(di.balance, 7.75)
})

await test('queryProviderBalance captures passive rate-limit headers for unsupported providers & blocks loopback', async () => {
  const tr = createApiQuotaTracker()
  const ok = tr.recordHeaders('groq', new Headers({
    'x-ratelimit-remaining-requests': '980',
    'x-ratelimit-limit-requests': '1000',
    'x-ratelimit-reset-requests': '1m12s',
    'x-ratelimit-remaining-tokens': '45000',
    'x-ratelimit-limit-tokens': '60000',
  }))
  assert.equal(ok, true)
  const gq = await queryProviderBalance({ providerId: 'groq', key: 'gsk_12345', baseUrl: 'https://api.groq.com/openai/v1', tracker: tr })
  assert.equal(gq.supported, false)
  assert.equal(gq.kind, 'requests')
  assert.equal(gq.rateLimit.remainingRequests, 980)
  assert.equal(gq.rateLimit.limitRequests, 1000)

  const blocked = await queryProviderBalance({
    providerId: 'deepseek', key: 'sk-secret-loopback', baseUrl: 'http://127.0.0.1:9999/v1',
    tracker: createApiQuotaTracker(),
  })
  assert.ok(blocked.error, 'loopback baseUrl must be rejected by guardOutboundUrl')
  assert.ok(!JSON.stringify(blocked).includes('sk-secret-loopback'))
})

await test('buildOverview preserves sorted packages & ops-routes handles GET /sources/:id/quota', async () => {
  const t1 = Date.now() + 2 * 24 * 3600_000
  const t2 = Date.now() + 20 * 24 * 3600_000
  const ov = buildOverview({
    sources: [{ id: 'workbuddy', label: 'WorkBuddy', kind: 'channel', login: 'local', loggedIn: true, enabled: true, models: 55 }],
    dshHome: '',
    hasClient: () => true,
    hasCheckin: () => true,
    selectedModels: {},
    liveCreditEntries: [{
      id: 'workbuddy',
      amount: 2230,
      expiring: 500,
      expiry: new Date(t1).toISOString(),
      packages: [
        { name: '远期包', remain: 1730, expiresAtMs: t2 },
        { name: '临期包', remain: 500, expiresAtMs: t1 },
      ],
    }],
  })
  const wb = ov.rows.find((r) => r.id === 'workbuddy')
  assert.equal(wb.credits.packages.length, 2)
  assert.equal(wb.credits.packages[0].name, '临期包')

  const out = await handleOpsRoutes(
    {
      method: 'GET',
      p: '/sources/groq/quota',
      u: new URL('http://localhost/sources/groq/quota'),
      body: {},
      ok: (b) => ({ status: 200, body: b }),
      fail: (s, c, m) => ({ status: s, body: { error: { code: c, message: m } } }),
    },
    {
      readJsonSafe: async () => ({}),
      fp: (f) => f,
    },
  )
  assert.equal(out.status, 200)
  assert.equal(out.body.provider, 'groq')
  assert.equal(out.body.supported, false)
})

await test('channels.js sorts packages by expiresAtMs before slicing & client.js renders expiring credits & API balance', async () => {
  const chSrc = readFileSync(join(ROOT, 'channels.js'), 'utf8')
  const sortCount = (chSrc.match(/packages\.sort\(\(a, b\) => \(a\.expiresAtMs \|\| Infinity\) - \(b\.expiresAtMs \|\| Infinity\)\)/g) || []).length
  assert.ok(sortCount >= 2, `expected >= 2 package sorts in channels.js, got ${sortCount}`)

  const clientSrc = readFileSync(join(ROOT, 'client.js'), 'utf8')
    .replace('module.exports = { name, inject, apply }', 'module.exports = { LoginPane, channelCreditExpiry, formatExpiryShort }')

  function makeHost ({ fetchImpl }) {
    let ui, tree, cursor
    const state = [], effects = []
    const react = {
      Component: class {}, Fragment: 'fragment',
      createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
      useMemo: fn => fn(), useCallback: fn => fn, useRef: current => ({ current }),
      useState (initial) {
        const i = cursor++
        if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
        return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value }]
      },
      useEffect (fn) { if (state[cursor++] == null) { state[cursor - 1] = true; effects.push(fn) } },
    }
    const window = { __ModuleLoader__: { load ({ factory }) { ui = factory(() => react) } } }
    vm.runInNewContext(clientSrc, { window, document: { documentElement: { lang: 'zh' } }, fetch: fetchImpl, console, URL, setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} })
    const render = (props) => {
      cursor = 0
      tree = ui.LoginPane(props)
      while (effects.length) effects.shift()()
    }
    const nodes = (el) => el && typeof el === 'object' ? [el, ...el.children.flatMap(nodes)] : [el]
    return { ui: () => ui, render, nodes: () => nodes(tree) }
  }

  const now = Date.now()
  const daySoon = now + 36 * 3600_000
  const daySoon2 = daySoon + 3600_000 // same day bucket if same local date, or check package helper directly
  const dayLater = now + 20 * 24 * 3600_000
  const wbAcct = [
    {
      region: 'cn',
      data: {
        status: 'signed-in',
        credits: {
          total: 2230,
          packages: [
            { packageName: '远期包', remain: 1730, expiresAtMs: dayLater },
            { packageName: '临期包A', remain: 300, expiresAtMs: daySoon },
          ],
        },
      },
    },
    {
      region: 'global',
      data: {
        status: 'signed-in',
        credits: {
          total: 100,
          packages: [
            { packageName: '已过期', remain: 99, expiresAtMs: now - 1000 },
            { packageName: '国际远期', remain: 100, expiresAtMs: dayLater },
          ],
        },
      },
    },
  ]
  const hWb = makeHost({
    fetchImpl: async (_url, init) => {
      const c = JSON.parse(init.body)
      if (c.path === '/channel/load') return Response.json(wbAcct)
      return Response.json({ active: 'primary', primary: { methodLabel: '本机 WorkBuddy 凭据', configured: true } })
    },
  })
  const expDirect = hWb.ui().channelCreditExpiry(wbAcct, { amount: 2230, packages: [{ name: '临期包A', remain: 300, expiresAtMs: daySoon }] })
  assert.equal(expDirect.amount, 300, 'must not double count acct and fallbackCredits')
  assert.equal(expDirect.expiryMs, daySoon)

  hWb.render({ id: 'workbuddy', kind: 'channel', info: { loggedIn: true, accounts: 2, models: 55, credits: { amount: 2230 } }, reloadVersion: 0 })
  await idle()
  hWb.render({ id: 'workbuddy', kind: 'channel', info: { loggedIn: true, accounts: 2, models: 55, credits: { amount: 2230 } }, reloadVersion: 0 })
  const wbTexts = hWb.nodes().filter(n => typeof n === 'string')
  assert.ok(wbTexts.includes('即将到期积分'), 'WorkBuddy card should show 即将到期积分')
  assert.ok(wbTexts.includes('到期时间'), 'WorkBuddy card should show 到期时间')
  assert.ok(wbTexts.some(t => t === '300'), 'should show expiring amount 300')
  assert.ok(wbTexts.some(t => t.includes('剩') && t.includes('小时')), 'should show relative hours left')
  assert.ok(wbTexts.includes('2,230'), 'should keep existing remaining credits 2,230')
  void daySoon2

  // CodeArts single-object envelope `{ ok: true, data: { status: 'signed-in', credits: { total: { expiring }, periodEnd } } }`
  const caExpDate = new Date(now + 40 * 3600_000).toISOString()
  const caEnvelope = {
    ok: true,
    data: {
      status: 'signed-in',
      credits: {
        total: { total: 16000, used: 3864.5, remain: 12135.5, expiring: 8135.5 },
        periodEnd: caExpDate,
      },
    },
  }
  const hCa = makeHost({
    fetchImpl: async (_url, init) => {
      const c = JSON.parse(init.body)
      if (c.path === '/channel/load') return Response.json(caEnvelope)
      return Response.json({ active: 'primary', primary: { methodLabel: '手动 AK / SK / Token', configured: true } })
    },
  })
  const caDirect = hCa.ui().channelCreditExpiry(caEnvelope, null)
  assert.equal(caDirect?.amount, 8135.5, 'must unwrap { ok, data } envelope for single-object channels like CodeArts')
  assert.ok(caDirect?.expiryMs > now)
  hCa.render({ id: 'codearts', kind: 'channel', info: { loggedIn: true, accounts: 1, models: 10, credits: { amount: 12135.5 } }, reloadVersion: 0 })
  await idle()
  hCa.render({ id: 'codearts', kind: 'channel', info: { loggedIn: true, accounts: 1, models: 10, credits: { amount: 12135.5 } }, reloadVersion: 0 })
  const caTexts = hCa.nodes().filter(n => typeof n === 'string')
  assert.ok(caTexts.includes('即将到期积分'), 'CodeArts card should show 即将到期积分')
  assert.ok(caTexts.includes('到期时间'), 'CodeArts card should show 到期时间')
  assert.ok(caTexts.some(t => t === '8,135.5'), 'CodeArts card should show 8,135.5 expiring')

  // API-key provider (DeepSeek) shows money balance + remaining free requests
  const hDs = makeHost({
    fetchImpl: async (_url, init) => {
      const c = JSON.parse(init.body)
      if (c.path.startsWith('/sources/deepseek/quota')) {
        return Response.json({
          ok: true,
          supported: true,
          kind: 'money',
          currency: 'CNY',
          balance: 12.5,
          cashBalance: 10,
          voucherBalance: 2.5,
          rateLimit: { remainingRequests: 980, limitRequests: 1000, resetRequests: '30s', updatedAt: new Date().toISOString() },
        })
      }
      return Response.json({ active: 'primary', primary: { methodLabel: 'API Key', configured: true } })
    },
  })
  hDs.render({ id: 'deepseek', kind: 'apikey', info: { loggedIn: true, accounts: 1, models: 2 }, reloadVersion: 0 })
  await idle()
  hDs.render({ id: 'deepseek', kind: 'apikey', info: { loggedIn: true, accounts: 1, models: 2 }, reloadVersion: 0 })
  const dsTexts = hDs.nodes().filter(n => typeof n === 'string')
  assert.ok(dsTexts.includes('账户余额'), 'DeepSeek card should show 账户余额')
  assert.ok(dsTexts.some(t => t.includes('¥12.50')), 'should format CNY balance')
  assert.ok(dsTexts.includes('剩余请求次数'), 'DeepSeek card should show 剩余请求次数')
  assert.ok(dsTexts.some(t => t.includes('980 / 1,000')), 'should display remaining / limit requests')
  assert.ok(dsTexts.includes('查余额'), 'should show manual check balance button')
})

console.log(`CREDIT-EXPIRY-AND-API-QUOTA RESULT: ${pass} passed / ${fail} failed`)
if (fail > 0) process.exit(1)
