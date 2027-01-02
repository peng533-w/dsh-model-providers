// tests/core-perf.mjs — 核心模块性能优化回归测试与基准（store 同步缓存/写监听、local-gateway O(1) 索引与快照缓存、usage-ledger WAL 失效、dsh-sync O(1) 元数据、control 轻量接口、browser 扫描缓存）
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import {
  readJsonSyncCached,
  writeFileAtomic,
  writeBatchAtomic,
  onStoreWrite,
  clearJsonCache,
} from '../core/store.js'
import {
  loadGatewaySnapshot,
  clearGatewaySnapshotCache,
  lookupModelMeta,
  resolveUpstreamModel,
} from '../core/local-gateway.js'
import { ledgerUsage, clearLedgerCache } from '../core/usage-ledger.js'
import { providersFromEngine } from '../core/dsh-sync.js'
import { createLocalControl } from '../core/control.js'
import { buildOverview } from '../core/insights.js'
import { readLocalBrowserAuth, clearBrowserAuthCache } from '../core/local-browser-read.js'

const require = createRequire(import.meta.url)

let pass = 0
let fail = 0
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra || '') }
}

const root = mkdtempSync(join(tmpdir(), 'dmp-core-perf-'))
const dsh = mkdtempSync(join(tmpdir(), 'dmp-core-perf-dsh-'))
try {
  /* ── 1. store.js readJsonSyncCached + onStoreWrite ── */
  clearJsonCache()
  const events = []
  const offWrite = onStoreWrite((p) => events.push(p))
  const sf = join(root, 'sync-test.json')
  await writeFileAtomic(sf, JSON.stringify({ n: 1 }), { keepBak: false })
  const s1 = readJsonSyncCached(sf, {})
  s1.n = 999
  const s2 = readJsonSyncCached(sf, {})
  await writeBatchAtomic(root, [[sf, { n: 2 }]], { keepBak: false })
  const s3 = readJsonSyncCached(sf, {})
  offWrite()
  t('store.js readJsonSyncCached 返回防御性拷贝且 write 触发 onStoreWrite',
    s2.n === 1 && s3.n === 2 && events.includes(sf) && events.length >= 2,
    JSON.stringify({ s2, s3, eventsLen: events.length }))

  /* ── 2. local-gateway.js O(1) lookupModelMeta & resolveUpstreamModel ── */
  const metaDoc = {
    codearts: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [
      `model-${i}`,
      { name: `Model-${i}`, contextWindow: 128000, creditDisplay: `${(i % 10) / 10}x` },
    ])),
    qoder: { qmodel_latest: { name: 'Qwen4-Max', contextWindow: 200000 } },
    'qoder-global': { qmodel_latest: { creditDisplay: '0.4x' } },
  }
  const hit199 = lookupModelMeta(metaDoc, 'codearts', 'codearts/MODEL-199')
  const hitGl = lookupModelMeta(metaDoc, 'qoder-global', 'qmodel_latest')
  t('local-gateway O(1) lookupModelMeta 精确/忽略大小写与 *-global 回退准确',
    hit199?.name === 'Model-199' &&
    hitGl?.name === 'Qwen4-Max' &&
    hitGl?.creditDisplay === '0.4x' &&
    hitGl?.contextWindow === 200000,
    JSON.stringify({ hit199, hitGl }))

  const mockEntries = [
    {
      name: 'dashscope',
      models: [
        { alias: 'dashscope/qwen4-max', raw: 'qwen4-max' },
        { alias: 'dashscope/shared-model', raw: 'shared-model' },
      ],
    },
    {
      name: 'qwenwork',
      account: true,
      models: [{ alias: 'qwenwork/account-agent', raw: 'account-agent' }],
    },
    {
      name: 'qoder',
      models: [{ alias: 'qoder/qmodel_latest', raw: 'qmodel_latest' }],
    },
  ]
  const rExact = resolveUpstreamModel(mockEntries, 'dashscope/qwen4-max')
  const rPrefix = resolveUpstreamModel(mockEntries, 'dashscope/custom-unlisted')
  const rRaw = resolveUpstreamModel(mockEntries, 'shared-model')
  const rAcc = resolveUpstreamModel(mockEntries, 'qwenwork-account-agent')
  const rAccBlocked = resolveUpstreamModel(mockEntries, 'qwenwork/account/unknown')
  const rDirectQoder = resolveUpstreamModel(mockEntries, 'qoder/qmodel_latest')
  t('local-gateway O(1) resolveUpstreamModel 保持全部优先级与 fail-closed 语义',
    rExact?.upstreamModel === 'qwen4-max' &&
    rPrefix?.entry?.name === 'dashscope' && rPrefix?.upstreamModel === 'custom-unlisted' && rPrefix?.model === null &&
    rRaw?.entry?.name === 'dashscope' && rRaw?.upstreamModel === 'shared-model' &&
    rAcc?.entry?.name === 'qwenwork' && rAcc?.upstreamModel === 'account-agent' &&
    rAccBlocked === null &&
    rDirectQoder?.entry?.name === 'qoder' && rDirectQoder?.upstreamModel === 'qmodel_latest',
    JSON.stringify({ rExact: rExact?.upstreamModel, rPrefix: rPrefix?.upstreamModel, rRaw: rRaw?.upstreamModel, rAcc: rAcc?.upstreamModel, rAccBlocked, rDirectQoder: rDirectQoder?.upstreamModel }))

  /* ── 3. local-gateway.js 快照缓存命中、写入立即失效与基准 ── */
  clearGatewaySnapshotCache()
  await writeFileAtomic(join(root, 'config.json'), JSON.stringify({ dshModels: { mocka: ['m1'] }, port: 9934 }), { keepBak: false })
  await writeFileAtomic(join(root, 'secrets.json'), JSON.stringify({ gatewayKey: 'gk-1', apikeys: { mocka: { key: 'k1', base: 'https://example.com/v1' } } }), { keepBak: false })
  // 等待 >100ms 使 stat-guard 允许缓存生效
  await new Promise((r) => setTimeout(r, 150))

  const snapCold = loadGatewaySnapshot(root, dsh)
  const snapWarm = loadGatewaySnapshot(root, dsh)
  const t0 = performance.now()
  for (let i = 0; i < 100; i++) {
    const s = loadGatewaySnapshot(root, dsh)
    resolveUpstreamModel(s.entries, 'mocka/m1')
  }
  const ms100 = (performance.now() - t0).toFixed(2)

  // 写入新 key 后应由 onStoreWrite 立即失效，不返回旧快照
  await writeFileAtomic(join(root, 'secrets.json'), JSON.stringify({ gatewayKey: 'gk-2', apikeys: { mocka: { key: 'k2', base: 'https://example.com/v1' } } }), { keepBak: false })
  const snapAfterWrite = loadGatewaySnapshot(root, dsh)
  t('loadGatewaySnapshot 命中缓存、预生成 /v1/models JSON 且写盘后立即失效',
    snapCold === snapWarm &&
    typeof snapCold._modelsResponseJson === 'string' &&
    JSON.parse(snapCold._modelsResponseJson).data.some((x) => x.id === 'mocka/m1') &&
    snapAfterWrite.gatewayKey === 'gk-2',
    JSON.stringify({ sameRef: snapCold === snapWarm, keyAfter: snapAfterWrite.gatewayKey }))
  console.log(`BENCH: 100x loadGatewaySnapshot + resolveUpstreamModel = ${ms100}ms`)

  /* ── 4. usage-ledger.js WAL 指纹与复合键 ── */
  let sqliteAvailable = false
  try {
    const { DatabaseSync } = require('node:sqlite')
    sqliteAvailable = true
    clearLedgerCache()
    mkdirSync(join(dsh, 'bot'), { recursive: true })
    const dbPath = join(dsh, 'bot', 'usage.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('CREATE TABLE calls (key TEXT PRIMARY KEY, session TEXT, time INTEGER, provider TEXT, model TEXT, kind TEXT, live INTEGER, input INTEGER, cache_read INTEGER, cache_write INTEGER, output INTEGER, calls INTEGER)')
    const now = Date.now()
    const ins = db.prepare('INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    ins.run('a1', 's1', now - 1000, 'p1', 'same-model', 'turn', 1, 100, 50, 0, 20, 1)
    ins.run('a2', 's1', now - 2000, 'p2', 'same-model', 'turn', 1, 200, 0, 0, 30, 1)
    const u1 = ledgerUsage({ dshHome: dsh, range: '1d' })
    const u2 = ledgerUsage({ dshHome: dsh, range: '1d' })
    // 在 WAL 模式下插入新行，主文件可能未变但 -wal 变化
    ins.run('a3', 's1', now - 500, 'p2', 'same-model', 'turn', 1, 100, 0, 0, 10, 1)
    const u3 = ledgerUsage({ dshHome: dsh, range: '1d' })
    db.close()
    t('usage-ledger WAL 模式新写入可立即失效缓存且区分同名模型',
      u1?.totals?.requests === 2 &&
      u1?.byModel?.length === 2 &&
      u2?.totals?.requests === 2 &&
      u3?.totals?.requests === 3,
      JSON.stringify({ r1: u1?.totals?.requests, m1: u1?.byModel?.length, r3: u3?.totals?.requests }))
  } catch (e) {
    if (sqliteAvailable) throw e
    console.log('skip usage-ledger WAL test (node:sqlite unavailable)')
  }

  /* ── 5. dsh-sync.js O(1) lookupMeta ── */
  const eng = [
    'api-keys:',
    '  openai-compatibility:',
    '    - name: demo',
    '      models:',
    '        - name: m-raw',
    '          alias: demo/m-raw',
  ].join('\n')
  const synced = providersFromEngine(eng, {
    modelMetaDoc: { demo: { 'm-raw': { name: 'Friendly-M', contextWindow: 65536, creditDisplay: '0.2x' } } },
  })
  t('dsh-sync O(1) lookupMeta 正确返回友好名、上下文与倍率',
    synced[0]?.models?.[0]?.name === 'Friendly-M · 0.2x' &&
    synced[0]?.models?.[0]?.contextWindow === 65536,
    JSON.stringify(synced[0]?.models?.[0]))

  /* ── 6. control.js 轻量热路径 /endpoints 与 /credit/current ── */
  const ctrl = createLocalControl({ modelHome: root, dshHome: dsh })
  const epRes = await ctrl.handle('GET', '/endpoints', undefined, 'zh')
  const crRes = await ctrl.handle('GET', '/credit/current', undefined, 'zh')
  t('control.js /endpoints 与 /credit/current 轻量读取返回正常',
    epRes.status === 200 && epRes.body?.local === 'http://127.0.0.1:9934/v1' &&
    crRes.status === 200 && crRes.body?.showWasteTab === true &&
    crRes.body?.showCodexTab === true &&
    crRes.body?.showRoutingTab === true &&
    crRes.body?.showGuardTab === true &&
    crRes.body?.showGatewayTab === true,
    JSON.stringify({ ep: epRes.body, cr: crRes.body }))

  /* ── 6b. 可选页签开关（默认开启、独立持久化） ── */
  const cs0 = await ctrl.handle('GET', '/codex/status', undefined, 'zh')
  t('GET /codex/status 默认返回 showCodexTab: true',
    cs0.status === 200 && cs0.body?.showCodexTab === true,
    JSON.stringify({ status: cs0.status, showCodexTab: cs0.body?.showCodexTab }))
  const cfgOff = await ctrl.handle('POST', '/credit/config', { showCodexTab: false }, 'zh')
  const crOff = await ctrl.handle('GET', '/credit/current', undefined, 'zh')
  const csOff = await ctrl.handle('GET', '/codex/status', undefined, 'zh')
  t('POST /credit/config { showCodexTab: false } 持久化且不影响 showWasteTab',
    cfgOff.status === 200 && crOff.body?.showCodexTab === false && csOff.body?.showCodexTab === false && crOff.body?.showWasteTab === true,
    JSON.stringify({ cfgOff: cfgOff.body, crOff: crOff.body?.showCodexTab, csOff: csOff.body?.showCodexTab, waste: crOff.body?.showWasteTab }))
  const cfgOn = await ctrl.handle('POST', '/credit/config', { showCodexTab: true }, 'zh')
  const crOn = await ctrl.handle('GET', '/credit/current', undefined, 'zh')
  const csOn = await ctrl.handle('GET', '/codex/status', undefined, 'zh')
  t('POST /credit/config { showCodexTab: true } 恢复 true 且不影响 showWasteTab',
    cfgOn.status === 200 && crOn.body?.showCodexTab === true && csOn.body?.showCodexTab === true && crOn.body?.showWasteTab === true,
    JSON.stringify({ cfgOn: cfgOn.body, crOn: crOn.body?.showCodexTab, csOn: csOn.body?.showCodexTab, waste: crOn.body?.showWasteTab }))
  await ctrl.handle('POST', '/credit/config', { showRoutingTab: false, showGuardTab: false, showGatewayTab: false }, 'zh')
  const crTabsOff = await ctrl.handle('GET', '/credit/current', undefined, 'zh')
  t('POST /credit/config 可独立关闭 路由/成本安全/网关增强 页签',
    crTabsOff.body?.showRoutingTab === false && crTabsOff.body?.showGuardTab === false && crTabsOff.body?.showGatewayTab === false && crTabsOff.body?.showCodexTab === true,
    JSON.stringify(crTabsOff.body))
  await ctrl.handle('POST', '/credit/config', { showRoutingTab: true, showGuardTab: true, showGatewayTab: true }, 'zh')
  const { readFileSync } = await import('node:fs')
  const clientSrc = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  t('client.js 包含可选 Codex 页签控制逻辑',
    clientSrc.includes('showCodexTab') &&
    clientSrc.includes('__dmpSetCodexEnabled') &&
    clientSrc.includes("(k !== 'codex' || showCodex)") &&
    clientSrc.includes("requestOpenTab('codex')"))

  /* ── 6c. WorkBuddy 可用状态与切换模型即时刷新积分 ── */
  const ovWb = buildOverview({
    sources: [{ id: 'workbuddy', label: 'WorkBuddy', kind: 'channel', login: 'link', pricing: { tier: 'free' }, loggedIn: false, enabled: false, configuredEnabled: true }],
    dshHome: dsh,
    hasClient: () => true,
    hasCheckin: () => true,
    selectedModels: {},
    channelState: { workbuddy: { loggedIn: true, accounts: 2, models: 56 } },
    usageMap: {},
  })
  const wbRow = ovWb.rows.find((r) => r.id === 'workbuddy')
  t('buildOverview 中已登录且已启用的 WorkBuddy 不再误报 available: false',
    wbRow?.loggedIn === true && wbRow?.enabled === true && wbRow?.available === null,
    JSON.stringify(wbRow))

  const crLive = await ctrl.handle('GET', '/credit/current?provider=dsh-model-codearts&model=codearts/glm-5.3', undefined, 'zh')
  t('GET /credit/current 支持直接传 provider/model 即时返回目标供应商',
    crLive.status === 200 && crLive.body?.provider === 'codearts' && crLive.body?.model === 'codearts/glm-5.3',
    JSON.stringify(crLive.body))

  t('client.js 包含实时模型切换广播、CreditChipWithHook 与 WorkBuddy 不可用兜底',
    clientSrc.includes('reportActiveModelSelection') &&
    clientSrc.includes('dmp:active-model-changed') &&
    clientSrc.includes('function CreditChipWithHook') &&
    clientSrc.includes('facts.loggedIn === true && r.enabled !== false && r.available === false'))
  await ctrl.close()

  /* ── 7. local-browser-read.js 缓存接口与隔离模式 ── */
  clearBrowserAuthCache()
  const isoRes = await readLocalBrowserAuth({ channelId: 'trae', domains: ['trae.cn'], isIsolated: true })
  t('local-browser-read 隔离模式直接跳过且导出 clearBrowserAuthCache',
    isoRes?.ok === false && isoRes?.reason === 'isolated')
} finally {
  rmSync(root, { recursive: true, force: true })
  rmSync(dsh, { recursive: true, force: true })
}

console.log(`CORE-PERF RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
