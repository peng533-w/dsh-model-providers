// tests/provider-optimizations.mjs — 接入方式、卡片元数据、弹性层与安全边界隔离测试
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createControlCore } from '../core/index.js'
import { buildOverview } from '../core/insights.js'
import { loadGatewaySnapshot } from '../core/local-gateway.js'
import { PROVIDER_CATALOG } from '../core/catalog-data.js'
import {
  CooldownTracker,
  MODEL_CATALOG_TTL_MS,
  classifyUpstreamStatus,
  isCatalogFresh,
  parseRetryAfterSec,
  providerHealth,
  sanitizeErrorText,
} from '../core/providers/resilience.js'
import { clearCopilotModelsCache, fetchCopilotModels } from '../core/providers/copilot.js'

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmp-opt-test-'))
const modelHome = path.join(tmp, 'model')
const dshHome = path.join(tmp, 'dsh')
fs.mkdirSync(modelHome, { recursive: true })
fs.mkdirSync(dshHome, { recursive: true })

try {
  // 1) resilience.js
  await test('resilience: sanitizeErrorText 脱敏 JWT / GH Token / API Key / Bearer / tid', () => {
    const out = sanitizeErrorText('fail eyJhbGciOiJIUzI1NiJ9.payload12345 ghu_1234567890abcdef1234 sk-abc123def456ghi789 Bearer mysecret tid=xyz123;')
    assert.ok(!out.includes('payload12345'))
    assert.ok(!out.includes('ghu_123456'))
    assert.ok(!out.includes('sk-abc123'))
    assert.ok(!out.includes('mysecret'))
    assert.ok(!out.includes('xyz123'))
    assert.ok(out.includes('<jwt>'))
    assert.ok(out.includes('<gh_token>'))
    assert.ok(out.includes('<api_key>'))
    assert.ok(out.includes('Bearer <redacted>'))
  })

  await test('resilience: parseRetryAfterSec 支持数字与钳位 [5, 300]', () => {
    const makeHdr = (v) => ({ get: (k) => (k.toLowerCase() === 'retry-after' ? v : null) })
    assert.equal(parseRetryAfterSec(makeHdr('2')), 5)
    assert.equal(parseRetryAfterSec(makeHdr('45')), 45)
    assert.equal(parseRetryAfterSec(makeHdr('999')), 300)
    assert.equal(parseRetryAfterSec(null, 20), 20)
  })

  await test('resilience: CooldownTracker 冷却/清零/snapshotAll', () => {
    const tracker = new CooldownTracker()
    tracker.markFailure('pollinations', { status: 429, kind: 'soft_rate', retryAfterSec: 40, message: 'rate limited' })
    assert.equal(tracker.isCooling('pollinations'), true)
    const h = tracker.getHealth('pollinations')
    assert.equal(h.status, 'rate_limited')
    assert.ok(h.cooldownSec >= 35 && h.cooldownSec <= 40)
    assert.ok(tracker.snapshotAll().pollinations)
    tracker.markSuccess('pollinations', 120)
    assert.equal(tracker.isCooling('pollinations'), false)
    assert.equal(tracker.getHealth('pollinations').status, 'ok')
    assert.equal(tracker.snapshotAll().pollinations, undefined)
    assert.equal(classifyUpstreamStatus(402).kind, 'hard_credit')
  })

  await test('resilience: isCatalogFresh 6h TTL 与 Copilot 目录缓存', async () => {
    assert.equal(isCatalogFresh(Date.now() - 1000, MODEL_CATALOG_TTL_MS), true)
    assert.equal(isCatalogFresh(Date.now() - MODEL_CATALOG_TTL_MS - 1000, MODEL_CATALOG_TTL_MS), false)
    clearCopilotModelsCache()
    let calls = 0
    const fakeFetch = async () => {
      calls += 1
      return new Response(JSON.stringify({ data: [{ id: 'gpt-4.1', name: 'GPT-4.1' }] }), { status: 200 })
    }
    const m1 = await fetchCopilotModels('jwt-1', { fetchImpl: fakeFetch })
    const m2 = await fetchCopilotModels('jwt-1', { fetchImpl: fakeFetch })
    assert.equal(m1.length, 1)
    assert.equal(m2.length, 1)
    assert.equal(calls, 1)
    await fetchCopilotModels('jwt-1', { fetchImpl: fakeFetch, force: true })
    assert.equal(calls, 2)
  })

  // 2) catalog-data 元数据
  await test('catalog: pollinations/puter 为 allowEmptyKey，local-proxy 为 allowEmptyKey + allowLoopback', () => {
    const byId = Object.fromEntries(PROVIDER_CATALOG.map((m) => [m.id, m]))
    assert.equal(byId.pollinations.allowEmptyKey, true)
    assert.equal(byId.puter.allowEmptyKey, true)
    assert.equal(byId['local-proxy'].allowEmptyKey, true)
    assert.equal(byId['local-proxy'].allowLoopback, true)
    assert.equal(byId['local-proxy'].base, '')
  })

  // 3) control.js: allowEmptyKey 不变式 + enable + gateway 挂载
  const ctrl = createControlCore({ modelHome, dshHome, lang: 'zh' })
  await test('allowEmptyKey: 未启用前 loggedIn === false && enabled === false，启用后可直接挂载空 key 网关条目', async () => {
    const beforeRes = await ctrl.handle('GET', '/sources', undefined, 'zh')
    assert.equal(beforeRes.status, 200)
    const pBefore = beforeRes.body.find((s) => s.id === 'pollinations')
    assert.ok(pBefore)
    assert.equal(pBefore.allowEmptyKey, true)
    assert.equal(pBefore.loggedIn, false)
    assert.equal(pBefore.enabled, false)

    const enRes = await ctrl.handle('POST', '/sources/pollinations/enable', {}, 'zh')
    assert.equal(enRes.status, 200)
    assert.equal(enRes.body.enabled, true)

    const afterRes = await ctrl.handle('GET', '/sources', undefined, 'zh')
    const pAfter = afterRes.body.find((s) => s.id === 'pollinations')
    assert.equal(pAfter.loggedIn, true)
    assert.equal(pAfter.enabled, true)

    const snap = loadGatewaySnapshot(modelHome, dshHome, null, { bypassCache: true })
    const gwEntry = snap.entries.find((e) => e.name === 'pollinations')
    assert.ok(gwEntry, 'gateway snapshot should include allowEmptyKey pollinations entry')
    assert.equal(gwEntry.key, '')
    assert.equal(gwEntry.baseUrl, 'https://text.pollinations.ai/openai')
  })

  // 4) local-proxy 严格回环安全边界
  await test('local-proxy: 允许 127.0.0.1 回环，拒绝 169.254.169.254 与 10.0.0.5', async () => {
    const okLoop = await ctrl.handle('POST', '/sources/local-proxy/auth-methods/primary-method', {
      method: 'key',
      key: '',
      baseUrl: 'http://127.0.0.1:8317/v1',
      verify: false,
    }, 'zh')
    assert.equal(okLoop.status, 200)

    const badMeta = await ctrl.handle('POST', '/sources/local-proxy/auth-methods/primary-method', {
      method: 'key',
      key: '',
      baseUrl: 'http://169.254.169.254/v1',
      verify: false,
    }, 'zh')
    assert.equal(badMeta.status, 400)

    const badLan = await ctrl.handle('POST', '/sources/local-proxy/auth-methods/primary-method', {
      method: 'key',
      key: '',
      baseUrl: 'http://10.0.0.5/v1',
      verify: false,
    }, 'zh')
    assert.equal(badLan.status, 400)
  })

  // 5) GitHub Copilot device-login 路由安全与 copilot-auth.json 识别
  await test('github-copilot: device-login status/cancel 不泄露 secret，落盘凭据后识别 loggedIn', async () => {
    const st = await ctrl.handle('GET', '/channels/github-copilot/device-login/status', undefined, 'zh')
    assert.equal(st.status, 200)
    assert.equal(st.body.phase, 'idle')
    assert.ok(!('deviceCode' in st.body))
    assert.ok(!('oauthToken' in st.body))

    const cn = await ctrl.handle('POST', '/channels/github-copilot/device-login/cancel', {}, 'zh')
    assert.equal(cn.status, 200)
    assert.equal(cn.body.phase, 'cancelled')

    fs.writeFileSync(path.join(modelHome, 'copilot-auth.json'), JSON.stringify({ oauthToken: 'ghu_test_opt_1234567890', label: 'octo-opt' }))
    const srcs = await ctrl.handle('GET', '/sources', undefined, 'zh')
    const cp = srcs.body.find((s) => s.id === 'github-copilot')
    assert.equal(cp.loggedIn, true)
    assert.equal(cp.enabled, true)

    const am = await ctrl.handle('GET', '/sources/github-copilot/auth-methods', undefined, 'zh')
    assert.equal(am.status, 200)
    assert.equal(am.body.primary.configured, true)
    assert.equal(am.body.primary.maskedAccount, 'octo-opt')
  })

  // 6) Trae 高级开关透出
  await test('trae-cdp/config 持久化 traeEnableEnterprise 与 traeBackfillCacheUsage', async () => {
    const upd = await ctrl.handle('POST', '/providers/trae-cdp/config', {
      traeEnableEnterprise: true,
      traeBackfillCacheUsage: true,
    }, 'zh')
    assert.equal(upd.status, 200)
    assert.equal(upd.body.traeEnableEnterprise, true)
    assert.equal(upd.body.traeBackfillCacheUsage, true)

    const st = await ctrl.handle('GET', '/providers/trae-cdp/status', undefined, 'zh')
    assert.equal(st.status, 200)
    assert.equal(st.body.traeEnableEnterprise, true)
    assert.equal(st.body.traeBackfillCacheUsage, true)
  })

  // 7) buildOverview 元数据 + 实时积分快照 + 冷却态
  await test('buildOverview: 国内分组、liveCreditEntries 覆盖旧缓存、providerHealth 冷却透出', () => {
    fs.writeFileSync(path.join(dshHome, '.credit-router-codearts.json'), JSON.stringify({
      credits: { total: { remain: 16130.69, expiring: 12130.69 }, periodEnd: '2027-01-02T00:00:00.000Z' },
    }))
    const fetchedAt = '2026-12-30T15:00:00.000Z'
    providerHealth.clear()
    providerHealth.markFailure('comate', { status: 429, kind: 'soft_rate', retryAfterSec: 45, message: 'slow down' })
    const ov = buildOverview({
      sources: [
        { id: 'codearts', label: 'CodeArts', kind: 'channel', login: 'link', stage: 'experimental', network: 'cn_direct', authKind: 'official_api', highlight: '华为云积分', loggedIn: true, enabled: true, configuredEnabled: true, pricing: { tier: 'limited', zh: 'test' } },
        { id: 'comate', label: 'Comate', kind: 'apikey', login: 'key', stage: 'experimental', network: 'cn_direct', authKind: 'unofficial', highlight: 'Auto-Free兜底', loggedIn: true, enabled: true, configuredEnabled: true, pricing: { tier: 'limited', zh: 'test' } },
        { id: 'gitee-ai', label: 'Gitee AI', kind: 'apikey', login: 'key', network: 'cn_direct', authKind: 'official_api', loggedIn: false, enabled: false, configuredEnabled: true, pricing: { tier: 'limited', zh: 'test' } },
        { id: 'mimo', label: '小米 MiMo', kind: 'apikey', login: 'key', network: 'cn_direct', authKind: 'official_api', loggedIn: false, enabled: false, configuredEnabled: true, pricing: { tier: 'limited', zh: 'test' } },
        { id: 'longcat', label: '美团 LongCat', kind: 'apikey', login: 'key', network: 'cn_direct', authKind: 'official_api', loggedIn: false, enabled: false, configuredEnabled: true, pricing: { tier: 'limited', zh: 'test' } },
      ],
      dshHome,
      hasClient: () => false,
      hasCheckin: () => false,
      selectedModels: {},
      channelState: {},
      usageMap: {},
      liveCreditEntries: [
        { id: 'codearts', sourceId: 'codearts', amount: 13068.39, expiring: 9068.39, expiry: '2027-01-02T00:00:00.000Z', fetchedAt },
      ],
      providerHealthMap: providerHealth.snapshotAll(),
    })
    const ca = ov.rows.find((r) => r.id === 'codearts')
    assert.equal(ca.credits.amount, 13068.39)
    assert.equal(ca.credits.expiring, 9068.39)
    assert.equal(ca.credits.fetchedAt, fetchedAt)
    assert.equal(ca.stage, 'experimental')
    assert.equal(ca.highlight, '华为云积分')
    const cm = ov.rows.find((r) => r.id === 'comate')
    assert.equal(cm.region, 'cn')
    assert.equal(cm.authKind, 'unofficial')
    assert.equal(cm.health.status, 'rate_limited')
    assert.ok(cm.health.cooldownSec > 0)
    assert.ok(ov.groups.cn.some((r) => r.id === 'gitee-ai'))
    assert.ok(ov.groups.cn.some((r) => r.id === 'mimo'))
    assert.ok(ov.groups.cn.some((r) => r.id === 'longcat'))
    providerHealth.clear()
  })

  // 8) index.js 白名单正则验证
  await test('index.js 白名单包含 Copilot device-login 与 /sources/:id/models?refresh=1', () => {
    const idxText = fs.readFileSync(path.join(process.cwd(), 'index.js'), 'utf8')
    assert.ok(idxText.includes('github-copilot/device-login/status'))
    assert.ok(idxText.includes('github-copilot/device-login/(start|poll|cancel)'))
    assert.ok(idxText.includes('/models(?:\\\\?refresh=1)?$'))
  })
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log(`PROVIDER OPTIMIZATIONS RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exit(1)
