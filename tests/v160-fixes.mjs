// tests/v160-fixes.mjs — v1.6.0 修复回归测试
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { createLocalControl } from '../core/control.js'
import { ledgerUsage } from '../core/usage-ledger.js'
import { buildOverview, creditLines, queryUsage } from '../core/insights.js'
import { enginePortFromText, insertProviders, diffModels, removeSyncedProviders, unsyncFromDsh, inferReasoningSupport } from '../core/dsh-sync.js'
import { parseYaml } from '../core/yaml-lite.js'
import { APP_TABLE, cleanLaunchEnv } from '../core/open-app.js'
import { snappyUncompress, readLocalBrowserAuth } from '../core/local-browser-read.js'
import { createChannelAccess, deriveTraeCheckinDeviceId } from '../channels.js'
import { refreshEngineAuthFile, inspectEngineAuthFiles } from '../core/engine-login.js'
import { formatModelRate } from '../core/local-gateway.js'

const require = createRequire(import.meta.url)

let pass = 0
let fail = 0
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra || '') }
}

const home = mkdtempSync(join(tmpdir(), 'dmp-v160-'))
const dsh = mkdtempSync(join(tmpdir(), 'dmp-v160-dsh-'))
try {
  const c = createLocalControl({ modelHome: home, dshHome: dsh, lang: 'zh' })

  // 1. 独立渠道出现在 /overview 且开关可持久化、connectivity 不再 404
  const ov1 = await c.handle('GET', '/overview', undefined, 'zh')
  const traeRow1 = (ov1.body?.rows || []).find((r) => r.id === 'trae')
  t('overview 包含独立渠道 trae 且 hasCheckin=true', !!traeRow1 && traeRow1.hasCheckin === true && traeRow1.enabled === true)

  const dis = await c.handle('POST', '/sources/trae/disable', {}, 'zh')
  t('POST /sources/trae/disable -> 200', dis.status === 200 && dis.body?.enabled === false)
  const ov2 = await c.handle('GET', '/overview', undefined, 'zh')
  const traeRow2 = (ov2.body?.rows || []).find((r) => r.id === 'trae')
  t('停用 trae 后 overview 持久化 enabled=false', !!traeRow2 && traeRow2.enabled === false)

  const en = await c.handle('POST', '/sources/trae/enable', {}, 'zh')
  t('POST /sources/trae/enable -> 200', en.status === 200 && en.body?.enabled === true)

  const conn = await c.handle('GET', '/sources/trae/connectivity', undefined, 'zh')
  t('GET /sources/trae/connectivity -> 200', conn.status === 200 && Array.isArray(conn.body?.plan) && conn.body.plan.length > 0)

  // 2. logout 清除 auth-methods.json 的 primaryCredential
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ apikeys: { deepseek: { key: 'sk-old-1234567890', base: 'https://api.deepseek.com/v1' } } }))
  writeFileSync(join(home, 'auth-methods.json'), JSON.stringify({
    sources: {
      deepseek: {
        active: 'primary',
        primaryMethod: 'apikey',
        primaryCredential: { method: 'apikey', key: 'sk-old-1234567890', baseUrl: 'https://api.deepseek.com/v1' },
      },
    },
  }))
  const lo = await c.handle('POST', '/sources/deepseek/logout', {}, 'zh')
  t('POST /sources/deepseek/logout -> 200', lo.status === 200 && lo.body?.loggedIn === false)
  const amAfter = JSON.parse(readFileSync(join(home, 'auth-methods.json'), 'utf8'))
  t('logout 后不再残留 primaryCredential', !amAfter.sources?.deepseek?.primaryCredential)

  // 3. GET /checkin/manual 兼容 { accounts: [...] }
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({
    apikeys: {},
    checkin: { manual: { xiaohuanxiong: { accounts: [{ id: 'slot-1', name: '主号', xhx_token: 'eyJtest' }] } } },
  }))
  const man = await c.handle('GET', '/checkin/manual', undefined, 'zh')
  const xhx = (man.body || []).find((p) => p.id === 'xiaohuanxiong')
  t('GET /checkin/manual 正确解析 { accounts: [...] }', xhx?.accounts?.length === 1 && xhx.accounts[0].label === '主号')

  // 4. insights: opencode 归入 global，kimi 归入 cn，officeace 精确读顶层 remain
  mkdirSync(join(dsh, '.huawei-connect'), { recursive: true })
  writeFileSync(join(dsh, '.huawei-connect', 'officeace-credits-cache.json'), JSON.stringify({
    credits: { remain: 0, total: 5000, expiresAt: '2027-01-15T00:00:00Z', groups: [{ name: 'g1', remaining: 1234, total: 5000 }] },
  }))
  const ov3 = buildOverview({
    sources: [
      { id: 'opencode', label: 'OpenCode', kind: 'opencode', login: 'key', loggedIn: false, enabled: false },
      { id: 'kimi', label: 'Kimi', kind: 'engine', login: 'device', loggedIn: false, enabled: false },
      { id: 'officeace', label: 'OfficeAce', kind: 'channel', login: 'link', loggedIn: true, enabled: true },
    ],
    dshHome: dsh,
    hasClient: () => false,
    hasCheckin: () => false,
    selectedModels: {},
  })
  t('opencode 归入国外', ov3.rows.find((r) => r.id === 'opencode')?.region === 'global')
  t('kimi 归入国内', ov3.rows.find((r) => r.id === 'kimi')?.region === 'cn')
  const oaLine = creditLines({ dshHome: dsh, samples: {} }).lines.find((l) => l.id === 'officeace')
  t('officeace 精确读取顶层 remain=0（不被 groups[0] 覆盖）', oaLine && oaLine.amount === 0)

  // 5. usage-ledger: 只读 calls、accurate cacheHitRate、bucketMs、byModel 按 provider+model 分组
  let sqliteOk = false
  try {
    const { DatabaseSync } = require('node:sqlite')
    sqliteOk = true
    mkdirSync(join(dsh, 'bot'), { recursive: true })
    const dbPath = join(dsh, 'bot', 'usage.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE calls (key TEXT PRIMARY KEY, session TEXT, time INTEGER, provider TEXT, model TEXT, kind TEXT, live INTEGER, input INTEGER, cache_read INTEGER, cache_write INTEGER, output INTEGER, calls INTEGER)')
    db.exec('CREATE TABLE call_slots (session TEXT, provider TEXT, model TEXT, kind TEXT, slot INTEGER, input INTEGER, cache_read INTEGER, cache_write INTEGER, output INTEGER, calls INTEGER)')
    const now = Date.now()
    const ins = db.prepare('INSERT INTO calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    ins.run('k1', 's1', now - 1000, 'p1', 'shared-model', 'turn', 1, 100, 300, 0, 50, 1)
    ins.run('k2', 's1', now - 2000, 'p2', 'shared-model', 'turn', 1, 200, 0, 0, 100, 1)
    db.prepare('INSERT INTO call_slots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('s1', 'p1', 'shared-model', 'turn', 1, 99999, 0, 0, 0, 99)
    db.close()

    const lu = ledgerUsage({ dshHome: dsh, range: '1d' })
    t('ledger 返回 bucketMs=3600000', lu && lu.bucketMs === 3600000)
    t('ledger 不重复累加 call_slots', lu && lu.totals.requests === 2 && lu.totals.tokens === 750)
    t('ledger 缓存命中率按 promptTokens 计算 (300/600=50%)', lu && lu.totals.cacheHitRate === 50, lu?.totals)
    t('ledger byModel 区分不同 provider 的同名模型', lu && lu.byModel.length === 2)
  } catch (e) {
    if (sqliteOk) throw e
    console.log('skip usage-ledger sqlite test (node:sqlite unavailable)')
  }

  // 6. dsh-sync: 读 server.port、保留 CRLF、检测 modelDiffs
  const engText = 'server:\n  port: 9911\napi-keys:\n  openai-compatibility:\n    - name: foo\n'
  t('dsh-sync 读取自定义端口 9911', enginePortFromText(engText) === 9911)
  const patchCrlf = '- id: llm-pi-ai\r\n  config:\r\n    providers:\r\n      old:\r\n        displayName: "old"\r\n'
  const inserted = insertProviders(patchCrlf, [{ key: 'dsh-model-foo', id: 'foo', label: 'Foo', models: [{ id: 'foo/m1', name: 'M1' }] }], 9911)
  t('dsh-sync 插入自定义端口且保留 CRLF', inserted.includes('http://127.0.0.1:9911/v1') && !inserted.replace(/\r\n/g, '').includes('\n'))
  const md = diffModels([{ id: 'foo', models: [{ id: 'foo/m1' }, { id: 'foo/m2' }] }], new Map([['dsh-model-foo', ['foo/m1']]]))
  t('dsh-sync diffModels 检测到新增模型 foo/m2', md.length === 1 && md[0].added === 1)

  // 7. channels.js 不再篡改全局 NODE_TLS_REJECT_UNAUTHORIZED
  const chSrc = readFileSync(new URL('../channels.js', import.meta.url), 'utf8')
  t('channels.js 不再修改 process.env.NODE_TLS_REJECT_UNAUTHORIZED', !/NODE_TLS_REJECT_UNAUTHORIZED\s*=/.test(chSrc))
  t('client.js 已使用 openListeners 订阅跳转且无 openClient 死代码', (() => {
    const clSrc = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    return clSrc.includes('openListeners.add') && !clSrc.includes('const openClient =') && clSrc.includes('submitCallback') && clSrc.includes('testBatch')
  })())

  // 8. listSourceModels 融合 engine.yaml 与 model-health.json 的上下文/多模态/推理/健康状态
  writeFileSync(join(home, 'apikey-models.json'), JSON.stringify({
    deepseek: { models: [{ id: 'deepseek-r1' }] },
  }))
  writeFileSync(join(home, 'engine.yaml'), [
    'config-version: 8',
    'api-keys:',
    '  openai-compatibility:',
    '    - name: deepseek',
    '      base-url: https://api.deepseek.com/v1',
    '      models:',
    '        - name: deepseek-r1',
    '          alias: deepseek/deepseek-r1',
    '          context-length: 131072',
    '          reasoning: true',
    '          input-modalities:',
    '            - text',
    '            - image',
  ].join('\n'))
  writeFileSync(join(home, 'model-health.json'), JSON.stringify({
    verified: { 'deepseek/deepseek-r1': '2026-12-26T00:00:00.000Z' },
    broken: {},
    reasoning: {},
  }))
  const ml = await c.handle('GET', '/sources/deepseek/models', undefined, 'zh')
  const r1 = (ml.body?.models || []).find((m) => m.id === 'deepseek/deepseek-r1')
  t('listSourceModels 补齐 contextWindow/reasoning/multimodal/health',
    !!r1 && r1.contextWindow === 131072 && r1.reasoning === true && r1.multimodal === true && r1.health?.status === 'ok',
    JSON.stringify(r1))

  // 9. POST /models/test 直连测试（本地模拟 OpenAI /chat/completions）
  const httpMod = await import('node:http')
  let srv
  try {
    srv = httpMod.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'ok', choices: [{ message: { content: 'hi' } }] }))
    })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const p = srv.address().port
    writeFileSync(join(home, 'local-servers.json'), JSON.stringify({ ollama: `http://127.0.0.1:${p}/v1` }))
    const tr = await c.handle('POST', '/models/test', { model: 'llama3', sourceId: 'ollama' }, 'zh')
    t('POST /models/test 直连测试返回 ok+ms+via=direct', tr.status === 200 && tr.body?.ok === true && tr.body?.via === 'direct' && typeof tr.body?.ms === 'number', JSON.stringify(tr.body))
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve))
  }

  // 10. v1.6.3: open-app.js Trae 路径与 Start-Process 环境变量传递
  const openAppSrc = readFileSync(new URL('../core/open-app.js', import.meta.url), 'utf8')
  t('open-app.js Trae 路径含 Trae CN.exe 与 Trae.exe 且使用 Start-Process + DMP_LAUNCH_EXE',
    APP_TABLE.trae.paths.some((p) => p.includes('Trae CN.exe')) &&
    APP_TABLE.trae.paths.some((p) => p.includes('Trae.exe')) &&
    openAppSrc.includes('Start-Process') &&
    openAppSrc.includes('DMP_LAUNCH_EXE'))

  // 11. v1.6.3: POST /sources/trae/connectivity/probe 实际探测本机客户端
  const traeProbe = await c.handle('POST', '/sources/trae/connectivity/probe', {}, 'zh')
  const traeClientMethod = (traeProbe.body?.methods || []).find((m) => m.id === 'client')
  t('trae connectivity probe 实际探测 client（ok 为 boolean）',
    traeProbe.status === 200 && !!traeClientMethod && typeof traeClientMethod.ok === 'boolean',
    JSON.stringify(traeClientMethod))
  t('trae connectivity advice 提示本机客户端而非通用报错',
    typeof traeProbe.body?.advice === 'string' && traeProbe.body.advice.includes('本机客户端'),
    traeProbe.body?.advice)

  // 12. v1.6.3: GET /overview 预排序且带 requests30d、纯本地检测 .trae-auth.cn.json
  const ovHome = mkdtempSync(join(tmpdir(), 'dmp-v163-ov-'))
  const ovDsh = mkdtempSync(join(tmpdir(), 'dmp-v163-ov-dsh-'))
  try {
    writeFileSync(join(ovDsh, '.trae-auth.cn.json'), JSON.stringify({
      credentials: [{ userId: 'u1', accountName: '测试号', accessToken: 'tok-1' }],
    }))
    const cOv = createLocalControl({ modelHome: ovHome, dshHome: ovDsh, lang: 'zh' })
    const ovRes = await cOv.handle('GET', '/overview', undefined, 'zh')
    const cnRows = ovRes.body?.groups?.cn || []
    const traeOv = cnRows.find((r) => r.id === 'trae')
    t('GET /overview 纯本地识别 trae 已登录且返回 requests30d',
      !!traeOv && traeOv.loggedIn === true && traeOv.accounts === 1 && typeof traeOv.requests30d === 'number',
      JSON.stringify(traeOv))
    const firstUncfgIdx = cnRows.findIndex((r) => !(r.loggedIn === true || (r.accounts || 0) > 0))
    const lastCfgIdx = cnRows.map((r) => !!(r.loggedIn === true || (r.accounts || 0) > 0)).lastIndexOf(true)
    t('GET /overview 国内组已预排序（已配置项全部在前）',
      lastCfgIdx >= 0 && (firstUncfgIdx === -1 || lastCfgIdx < firstUncfgIdx),
      JSON.stringify({ lastCfgIdx, firstUncfgIdx }))
  } finally {
    rmSync(ovHome, { recursive: true, force: true })
    rmSync(ovDsh, { recursive: true, force: true })
  }

  // 13. v1.6.3: channels.js use-account 跨区写入 scope 与渠道级主用键
  const chDsh = mkdtempSync(join(tmpdir(), 'dmp-v163-ch-'))
  try {
    const ch = createChannelAccess({ dshHome: chDsh })
    const sw = await ch.action('workbuddy', 'use-account', { scope: 'workbuddy:global', region: 'global', accountId: 'acc-gl-1' })
    const activeMap = JSON.parse(readFileSync(join(chDsh, 'active-accounts.json'), 'utf8'))
    t('use-account 同时写入区域 scope 和渠道级 primary 键',
      sw.primary === 'global::acc-gl-1' &&
      activeMap['workbuddy:global'] === 'acc-gl-1' &&
      activeMap.workbuddy === 'global::acc-gl-1',
      JSON.stringify({ sw, activeMap }))
  } finally {
    rmSync(chDsh, { recursive: true, force: true })
  }

  // 14. v1.6.4: Trae 签到请求体含 req_source: 1 与失效码中文映射，以及旧 connectivity 缓存过滤
  t('channels.js Trae 签到携带 req_source: 1 且映射 4014/1001 与 signed',
    chSrc.includes('req_source: 1') &&
    chSrc.includes('4014') &&
    chSrc.includes('登录已失效，请重新登录 Trae') &&
    chSrc.includes("state = 'signed'"))
  const staleConnHome = mkdtempSync(join(tmpdir(), 'dmp-v164-conn-'))
  const staleConnDsh = mkdtempSync(join(tmpdir(), 'dmp-v164-dsh-'))
  try {
    writeFileSync(join(staleConnHome, 'connectivity.json'), JSON.stringify({
      trae: {
        testedAt: '2026-12-26T05:00:00.000Z',
        methods: [{ id: 'client', label: '本机客户端 / CLI', ok: null, detail: '需人工操作' }],
        recommended: 'client',
        advice: '暂时没有可测通的连接方式',
      },
    }))
    const cStale = createLocalControl({ modelHome: staleConnHome, dshHome: staleConnDsh, lang: 'zh' })
    const staleRes = await cStale.handle('GET', '/sources/trae/connectivity', undefined, 'zh')
    t('GET /sources/trae/connectivity 丢弃旧版 client.ok===null 缓存',
      staleRes.status === 200 && staleRes.body?.last === null,
      JSON.stringify(staleRes.body?.last))
  } finally {
    rmSync(staleConnHome, { recursive: true, force: true })
    rmSync(staleConnDsh, { recursive: true, force: true })
  }

  // 15. v1.6.5: set-accounts 支持多选/全不选 + read-local 读取本机 Trae 凭据
  const v165Dsh = mkdtempSync(join(tmpdir(), 'dmp-v165-ch-'))
  try {
    writeFileSync(join(v165Dsh, '.trae-auth.cn.json'), JSON.stringify({
      credentials: [{ userId: 'u-local-1', accountName: '本地号', accessToken: 'eyJlocaltest', deviceId: 'dev-123' }],
    }))
    const ch165 = createChannelAccess({ dshHome: v165Dsh })
    const rl = await ch165.action('trae', 'read-local', { region: 'cn' })
    t('read-local 读取本机 Trae 凭据成功', rl.ok === true && rl.fields?.accessToken === 'eyJlocaltest' && rl.fields?.deviceId === 'dev-123', JSON.stringify(rl))
    const saMulti = await ch165.action('workbuddy', 'set-accounts', { accounts: ['cn::a1', 'global::a2'] })
    const amMulti = JSON.parse(readFileSync(join(v165Dsh, 'active-accounts.json'), 'utf8'))
    t('set-accounts 支持多选并同步各区主用', saMulti.selected.length === 2 && amMulti['workbuddy:cn'] === 'a1' && amMulti['workbuddy:global'] === 'a2', JSON.stringify({ saMulti, amMulti }))
    const saZero = await ch165.action('workbuddy', 'set-accounts', { accounts: [] })
    const amZero = JSON.parse(readFileSync(join(v165Dsh, 'active-accounts.json'), 'utf8'))
    t('set-accounts 支持全不选（空数组）', Array.isArray(saZero.selected) && saZero.selected.length === 0 && Array.isArray(amZero['workbuddy:selected']) && amZero['workbuddy:selected'].length === 0 && !amZero.workbuddy, JSON.stringify(amZero))
  } finally {
    rmSync(v165Dsh, { recursive: true, force: true })
  }

  // 16. v1.6.5: queryUsage 本地日历补零（7d=7天，custom=精确天数，week=按周，含 bucket.models）
  const sampleNow = Date.now()
  const qu7 = queryUsage({
    recs: [{ t: sampleNow - 2 * 86400000, p: 'wb', m: 'm1', i: 100, o: 50, c: 20 }],
    range: '7d',
  })
  t('queryUsage 7d 严格返回 7 个日历天且包含 per-bucket models',
    qu7.series.length === 7 && qu7.series.some((b) => b.tokens === 150 && Array.isArray(b.models) && b.models.length === 1),
    JSON.stringify({ len: qu7.series.length, groupBy: qu7.groupBy }))
  const quCustom = queryUsage({
    recs: [{ t: new Date(2026, 11, 23, 12, 0, 0).getTime(), p: 'wb', m: 'm2', i: 40, o: 10, c: 0 }],
    range: 'custom',
    from: '2026-12-22',
    to: '2026-12-25',
    groupBy: 'day',
  })
  t('queryUsage custom 2026-12-22..2026-12-25 严格 4 天',
    quCustom.series.length === 4 && quCustom.totals.tokens === 50,
    JSON.stringify({ len: quCustom.series.length, totals: quCustom.totals }))
  const quWeek = queryUsage({
    recs: [{ t: sampleNow, p: 'wb', m: 'm3', i: 10, o: 5, c: 0 }],
    range: '30d',
    groupBy: 'week',
  })
  t('queryUsage 支持 groupBy=week 按周聚合',
    quWeek.groupBy === 'week' && quWeek.series.length >= 4 && quWeek.series.length <= 6,
    JSON.stringify({ len: quWeek.series.length, groupBy: quWeek.groupBy }))

  // 17. v1.6.5: 未接管渠道不挂冗余 gateway；API 来源未启动可选网关标为 standby 而非 ok=false
  const gwStandbyHome = mkdtempSync(join(tmpdir(), 'dmp-v165-gw-'))
  const gwStandbyDsh = mkdtempSync(join(tmpdir(), 'dmp-v165-gw-dsh-'))
  try {
    writeFileSync(join(gwStandbyHome, 'keys.json'), JSON.stringify({ keys: [{ name: 'dsh', key: 'dshm_test_key' }] }))
    writeFileSync(join(gwStandbyHome, 'config.json'), JSON.stringify({ port: 59997, disabledSources: [] }))
    const cGw = createLocalControl({ modelHome: gwStandbyHome, dshHome: gwStandbyDsh, lang: 'zh' })
    const wbConn = await cGw.handle('GET', '/sources/workbuddy/connectivity', undefined, 'zh')
    t('未接管渠道 workbuddy connectivity 不再显示冗余 gateway',
      wbConn.status === 200 && !wbConn.body?.plan?.some((m) => m.id === 'gateway'),
      JSON.stringify(wbConn.body?.plan?.map((m) => m.id)))
    const dsProbe = await cGw.handle('POST', '/sources/deepseek/connectivity/probe', {}, 'zh')
    const dsGw = (dsProbe.body?.methods || []).find((m) => m.id === 'gateway')
    t('API 来源未启动可选网关标记为 standby（ok=null）',
      !!dsGw && dsGw.ok === null && dsGw.standby === true,
      JSON.stringify(dsGw))
  } finally {
    rmSync(gwStandbyHome, { recursive: true, force: true })
    rmSync(gwStandbyDsh, { recursive: true, force: true })
  }

  // 18. v1.6.6: remove-account 可逆删除（Trae 备份过滤 + WorkBuddy 移入 .trash）与纯中文 loginHint
  const rmDsh = mkdtempSync(join(tmpdir(), 'dmp-v166-rm-'))
  try {
    writeFileSync(join(rmDsh, '.trae-auth.cn.json'), JSON.stringify({
      credentials: [
        { userId: 'u1', accountName: '甲', accessToken: 'tok1' },
        { userId: 'u2', accountName: '乙', accessToken: 'tok2' },
      ],
    }))
    writeFileSync(join(rmDsh, 'active-accounts.json'), JSON.stringify({
      trae: 'cn::u1',
      'trae:cn': 'u1',
      'trae:selected': ['cn::u1', 'cn::u2'],
    }))
    mkdirSync(join(rmDsh, 'workbuddy-vault', 'cn'), { recursive: true })
    writeFileSync(join(rmDsh, 'workbuddy-vault', 'cn', 'wb1.json'), JSON.stringify({
      accountId: 'wb-1',
      auth: { accessToken: 't1', domain: 'www.codebuddy.cn' },
      account: { uid: 'wb-1', nickname: '测试WB' },
    }))
    const chRm = createChannelAccess({ dshHome: rmDsh })
    const rTrae = await chRm.action('trae', 'remove-account', { accountId: 'u1', region: 'cn' })
    const traeAfter = JSON.parse(readFileSync(join(rmDsh, '.trae-auth.cn.json'), 'utf8'))
    const actAfter = JSON.parse(readFileSync(join(rmDsh, 'active-accounts.json'), 'utf8'))
    t('remove-account 移除 Trae 账号并清理 active-accounts.json',
      rTrae.removed === true && traeAfter.credentials.length === 1 && traeAfter.credentials[0].userId === 'u2' && !actAfter['trae:selected'].includes('cn::u1'),
      JSON.stringify({ rTrae, traeAfter, actAfter }))
    const rWb = await chRm.action('workbuddy', 'remove-account', { accountId: 'wb-1', region: 'cn' })
    const trashFiles = (await import('node:fs')).readdirSync(join(rmDsh, 'workbuddy-vault', '.trash'))
    t('remove-account 将 WorkBuddy 凭据可逆移入 .trash',
      rWb.removed === true && rWb.source === 'workbuddy-vault/.trash' && trashFiles.length === 1,
      JSON.stringify({ rWb, trashFiles }))
  } finally {
    rmSync(rmDsh, { recursive: true, force: true })
  }
  const clSrc166 = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  t('client.js loginHint 为纯中文且含跳转添加/删除逻辑',
    !clSrc166.includes('Reads WorkBuddy desktop session directly') &&
    clSrc166.includes('findExternalChannelSettingsItem') &&
    clSrc166.includes('remove-account') &&
    clSrc166.includes('const tv ='))

  // 19. v1.6.7: cleanLaunchEnv 剥离 ELECTRON_/VSCODE_/NODE_OPTIONS、backendVersion 与 QwenWork 模型接口
  const cleaned = cleanLaunchEnv({ ELECTRON_RUN_AS_NODE: '1', VSCODE_IPC_HOOK: 'x', NODE_OPTIONS: '--x', LOCALAPPDATA: 'C:\\L' })
  t('cleanLaunchEnv 剥离 ELECTRON_/VSCODE_/NODE_OPTIONS 并保留 LOCALAPPDATA',
    !('ELECTRON_RUN_AS_NODE' in cleaned) && !('VSCODE_IPC_HOOK' in cleaned) && !('NODE_OPTIONS' in cleaned) && cleaned.LOCALAPPDATA === 'C:\\L',
    JSON.stringify(cleaned))
  const ov167 = await c.handle('GET', '/overview', undefined, 'zh')
  t('GET /overview 返回当前插件版本', ov167.body?.backendVersion === JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, JSON.stringify(ov167.body?.backendVersion))
  t('channels.js 接入千问办公 /api/desktop/chat-modes 与 qwenworkAction',
    chSrc.includes('/api/desktop/chat-modes') && chSrc.includes('qwenworkAction'))
  t('client.js 含 ConfirmModal、backendVer 检测与大小写无关模型回显',
    clSrc166.includes('function ConfirmModal') && clSrc166.includes('backendVersion') && clSrc166.includes('bare.toLowerCase()'))
  t('v1.6.8: Trae 拒绝无 source/source_id 内部临时 JWT 且如实标注 manual',
    chSrc.includes('!d.source && !d.source_id') &&
    clSrc166.includes("id: 'trae', label: 'Trae', client: 'Trae CN', clientSync: 'manual'"))

  // 20. v1.6.9: snappyUncompress、readLocalBrowserAuth 隔离保护、以及前端 readLocal 解包 raw.data
  const snappySample = Buffer.from([0x05, 0x10, 0x68, 0x65, 0x6c, 0x6c, 0x6f]) // len=5, literal "hello"
  const uncomp = snappyUncompress(snappySample)
  t('snappyUncompress 解压 literal 块正确', !!uncomp && uncomp.toString('utf8') === 'hello', String(uncomp))
  const isoBr = await readLocalBrowserAuth({ channelId: 'trae', domains: ['trae.cn'], isIsolated: true })
  t('readLocalBrowserAuth 隔离模式下直接跳过本机浏览器目录', isoBr.ok === false && isoBr.reason === 'isolated')
  t('client.js readLocal 正确解包 raw.data', clSrc166.includes('raw && raw.data && typeof raw.data === \'object\''))

  // 21. v1.6.10: CreditChip 标题去除「积分」后缀、补全千问办公名称、支持 refresh=1，以及 GET /credit/current 实时渠道兜底与缓存预热
  t('client.js CreditChip 标题仅显示 label 且含千问办公与 refresh=1',
    clSrc166.includes("qwenwork: '千问办公'") &&
    clSrc166.includes("h('span', { className: 'dmp-credit-title' }, label)") &&
    !clSrc166.includes("label + L(' 积分', ' credits')") &&
    clSrc166.includes("qs.push('refresh=1')") &&
    clSrc166.includes('onClick: () => void load(true)'))
  const ccHome = mkdtempSync(join(tmpdir(), 'dmp-v1610-cc-'))
  const ccDsh = mkdtempSync(join(tmpdir(), 'dmp-v1610-dsh-'))
  try {
    mkdirSync(join(ccDsh, 'storages', 'session_projcache', 'sessions'), { recursive: true })
    writeFileSync(join(ccDsh, 'storages', 'session_projcache', 'sessions', 'session-qw1.json'), JSON.stringify({
      record: { rows: { modelSelection: { val: { pending: { provider: 'qwenwork', model: 'Qwen4-Max' } } } } },
    }))
    const cCc = createLocalControl({ modelHome: ccHome, dshHome: ccDsh, lang: 'zh' })
    const rIso = await cCc.handle('GET', '/credit/current?session=qw1', undefined, 'zh')
    t('GET /credit/current 隔离模式下识别 qwenwork 会话且不崩溃',
      rIso.status === 200 && rIso.body?.selectionProvider === 'qwenwork' && rIso.body?.line === null,
      JSON.stringify(rIso.body))
    cCc.cacheChannelCredit('qwenwork', {
      status: 'signed-in',
      region: 'cn',
      accountName: '千问测试号',
      accounts: [{ id: 'qw-1', accountName: '千问测试号', region: 'cn', active: true, primaryActive: true, total: 479.42 }],
      credits: { remain: 479.42, planName: '个人版' },
    })
    const rWarm = await cCc.handle('GET', '/credit/current?session=qw1', undefined, 'zh')
    t('GET /credit/current 命中 cacheChannelCredit 预热并返回 479.42 与账号名',
      rWarm.status === 200 && rWarm.body?.line?.amount === 479.42 && rWarm.body?.account === '千问测试号',
      JSON.stringify(rWarm.body))
    cCc.cacheChannelCredit('trae', [
      { region: 'cn', data: { accountName: 'Trae国区', accounts: [{ userId: 't1', accountName: 'Trae国区', primaryActive: true }], credits: { remain: 4063.53 } } },
      { region: 'ai', data: { accountName: 'Trae国际', accounts: [{ userId: 't2', accountName: 'Trae国际', primaryActive: true }], credits: { remain: 120 } } },
    ])
    writeFileSync(join(ccDsh, 'storages', 'session_projcache', 'sessions', 'session-trgl.json'), JSON.stringify({
      record: { rows: { modelSelection: { val: { pending: { provider: 'trae-global', model: 'm1' } } } } },
    }))
    const rTrGl = await cCc.handle('GET', '/credit/current?session=trgl', undefined, 'zh')
    t('GET /credit/current 正确提取多区数组结构中的 trae-global 积分与账号名',
      rTrGl.status === 200 && rTrGl.body?.line?.amount === 120 && rTrGl.body?.account === 'Trae国际',
      JSON.stringify(rTrGl.body))
  } finally {
    rmSync(ccHome, { recursive: true, force: true })
    rmSync(ccDsh, { recursive: true, force: true })
  }

  // 22. v1.7.0: 按供应商自动签到定时、WorkBuddy 成长中心（默认关/client_token/只读跳过）、安全 OAuth 续期（仅 auth/）
  const aHome = mkdtempSync(join(tmpdir(), 'dmp-v170-auto-'))
  const aDsh = mkdtempSync(join(tmpdir(), 'dmp-v170-dsh-'))
  try {
    const cAuto = createLocalControl({ modelHome: aHome, dshHome: aDsh, lang: 'zh' })
    const g0 = await cAuto.handle('GET', '/automation', undefined, 'zh')
    t('GET /automation 默认关闭成长中心与自动续期且含四家签到配置',
      g0.status === 200 &&
      g0.body?.growth?.workbuddy?.autoRedeem === false &&
      g0.body?.growth?.workbuddy?.autoActivity === false &&
      g0.body?.renew?.enabled === false &&
      !!g0.body?.checkin?.providers?.trae &&
      !!g0.body?.checkin?.providers?.qoder,
      JSON.stringify(g0.body))

    const badTime = await cAuto.handle('POST', '/checkin/auto', { provider: 'trae', time: '25:99' }, 'zh')
    t('POST /checkin/auto 拒绝非法时间格式 25:99', badTime.status === 400 && badTime.body?.error?.code === 'bad_time')
    const okCk = await cAuto.handle('POST', '/checkin/auto', { provider: 'trae', enabled: false, time: '08:30', distinctDevice: true }, 'zh')
    t('POST /checkin/auto 持久化单供应商开关/定时/独立设备号',
      okCk.status === 200 && okCk.body?.providers?.trae?.enabled === false && okCk.body?.providers?.trae?.time === '08:30' && okCk.body?.providers?.trae?.distinctDevice === true,
      JSON.stringify(okCk.body))

    const badWbTime = await cAuto.handle('POST', '/automation/config', { growth: { workbuddy: { time: 'bad' } } }, 'zh')
    t('POST /automation/config 拒绝非法成长时间', badWbTime.status === 400)
    const okAutoCfg = await cAuto.handle('POST', '/automation/config', {
      growth: { workbuddy: { autoRedeem: true, autoActivity: false, time: '11:20' } },
      renew: { enabled: true, skewMin: 45, providers: { codex: true, claude: false } },
    }, 'zh')
    t('POST /automation/config 持久化成长与续期配置',
      okAutoCfg.status === 200 &&
      okAutoCfg.body?.growth?.workbuddy?.autoRedeem === true &&
      okAutoCfg.body?.growth?.workbuddy?.time === '11:20' &&
      okAutoCfg.body?.renew?.enabled === true &&
      okAutoCfg.body?.renew?.skewMin === 45 &&
      okAutoCfg.body?.renew?.providers?.claude === false,
      JSON.stringify(okAutoCfg.body))

    // Trae 16 位派生签到设备号稳定性与账号隔离
    const d1 = deriveTraeCheckinDeviceId('1234567890123456', 'user-a')
    const d1b = deriveTraeCheckinDeviceId('1234567890123456', 'user-a')
    const d2 = deriveTraeCheckinDeviceId('1234567890123456', 'user-b')
    t('deriveTraeCheckinDeviceId 生成稳定 16 位数字且区分不同账号',
      /^\d{16}$/.test(d1) && d1 === d1b && d1 !== d2,
      JSON.stringify({ d1, d1b, d2 }))

    // refreshEngineAuthFile 离线模拟测试
    const authDir = join(aHome, 'auth')
    mkdirSync(authDir, { recursive: true })
    const codexFile = join(authDir, 'codex-test.json')
    writeFileSync(codexFile, JSON.stringify({
      type: 'codex',
      email: 'u@example.com',
      access_token: 'old-at',
      refresh_token: 'old-rt',
      expired: new Date(Date.now() + 60 * 1000).toISOString(),
    }))
    const mockOk = async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ access_token: 'new-at', refresh_token: 'new-rt', expires_in: 7200 }),
    })
    const rrOk = await refreshEngineAuthFile(codexFile, { skewMs: 30 * 60 * 1000, fetchImpl: mockOk })
    const afterOk = JSON.parse(readFileSync(codexFile, 'utf8'))
    t('refreshEngineAuthFile 轮换 codex refresh_token 并原子写入',
      rrOk.status === 'refreshed' && rrOk.rotated === true && afterOk.access_token === 'new-at' && afterOk.refresh_token === 'new-rt',
      JSON.stringify({ rrOk, afterOk }))

    let freshCalled = false
    const rrFresh = await refreshEngineAuthFile(codexFile, { force: false, skewMs: 30 * 60 * 1000, fetchImpl: async () => { freshCalled = true; throw new Error('should not call') } })
    t('refreshEngineAuthFile 在有效期内跳过上游请求', rrFresh.status === 'fresh' && !freshCalled)

    const rrRevoked = await refreshEngineAuthFile(codexFile, { force: true, fetchImpl: async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: 'invalid_grant' }) }) })
    t('refreshEngineAuthFile 遇 invalid_grant 返回 needs_relogin 且不删文件',
      rrRevoked.status === 'needs_relogin' && JSON.parse(readFileSync(codexFile, 'utf8')).access_token === 'new-at')

    const rr500 = await refreshEngineAuthFile(codexFile, { force: true, fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'upstream down' }) })
    t('refreshEngineAuthFile 遇 5xx 返回 transient_error 且保留原凭据',
      rr500.status === 'transient_error' && JSON.parse(readFileSync(codexFile, 'utf8')).refresh_token === 'new-rt')

    const extMarker = join(aDsh, '.trae-auth.cn.json')
    writeFileSync(extMarker, JSON.stringify({ untouched: true }))
    const inspected = await inspectEngineAuthFiles(authDir)
    t('inspectEngineAuthFiles 仅扫描 modelHome/auth 不碰 dshHome',
      inspected.length === 1 && inspected[0].file === 'codex-test.json' && JSON.parse(readFileSync(extMarker, 'utf8')).untouched === true)

    // WorkBuddy growth-redeem 与 growth-activity 离线 mock 验证
    mkdirSync(join(aDsh, 'workbuddy-vault', 'cn'), { recursive: true })
    writeFileSync(join(aDsh, 'workbuddy-vault', 'cn', 'wb-plugin.json'), JSON.stringify({
      accountId: 'wb-p1', owner: 'plugin',
      auth: { accessToken: 'tok-p1', domain: 'www.codebuddy.cn' },
      account: { uid: 'wb-p1', nickname: '插件号' },
    }))
    writeFileSync(join(aDsh, 'workbuddy-vault', 'cn', 'wb-desktop.json'), JSON.stringify({
      accountId: 'wb-d1', owner: 'desktop',
      auth: { accessToken: 'tok-d1', domain: 'www.codebuddy.cn' },
      account: { uid: 'wb-d1', nickname: '桌面只读号' },
    }))
    const origFetch = globalThis.fetch
    const redeemTokens = []
    let reportCalled = 0
    const p2 = (n) => String(n).padStart(2, '0')
    const nowD = new Date()
    const todayStr = `${nowD.getFullYear()}-${p2(nowD.getMonth() + 1)}-${p2(nowD.getDate())}`
    try {
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url)
        if (u.includes('/activity/growth/streak')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { streak: { days: 14 }, redemption_status: { tier_7d_status: 'claimed', tier_14d_status: 'available', tier_28d_status: 'locked', tiers: [{ tier: '7d', days: 7, credit: 0 }, { tier: '14d', days: 14, credit: 50 }, { tier: '28d', days: 28, credit: 100 }] } } }) }
        }
        if (u.includes('/activity/growth/redeem')) {
          const body = JSON.parse(init.body || '{}')
          redeemTokens.push({ tier: body.tier, token: body.client_token })
          return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { credit_granted: 50, energy_granted: 3 } }) }
        }
        if (u.includes('/activity/growth/heatmap')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { cells: [{ date: todayStr, score: 2 }] } }) }
        }
        if (u.includes('/report')) {
          reportCalled++
          return { ok: true, status: 200, text: async () => '{}' }
        }
        return { ok: false, status: 404, text: async () => '{}' }
      }
      const chWb = createChannelAccess({ dshHome: aDsh })
      const rdRes = await chWb.action('workbuddy', 'growth-redeem', { region: 'cn' })
      const pRow = rdRes.find((x) => x.accountId === 'wb-p1')
      const dRow = rdRes.find((x) => x.accountId === 'wb-d1')
      t('WorkBuddy growth-redeem 仅兑 available 档位、带 client_token 且跳过桌面只读号',
        pRow?.state === 'redeemed' && pRow?.credit === 50 && dRow?.state === 'skipped' &&
        redeemTokens.length === 1 && redeemTokens[0].tier === '14d' && typeof redeemTokens[0].token === 'string' && redeemTokens[0].token.length >= 16,
        JSON.stringify({ rdRes, redeemTokens }))
      const acRes = await chWb.action('workbuddy', 'growth-activity', { region: 'cn' })
      t('WorkBuddy growth-activity 今日已活跃时幂等跳过（零写入）',
        acRes.every((x) => x.state === 'already') && reportCalled === 0,
        JSON.stringify({ acRes, reportCalled }))
    } finally {
      globalThis.fetch = origFetch
    }

    const idxSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    t('index.js 白名单放行 /automation 路由',
      idxSrc.includes("'^/automation$'") &&
      idxSrc.includes("'^/automation/config$'") &&
      idxSrc.includes("'^/automation/growth/run$'") &&
      idxSrc.includes("'^/automation/renew/run$'"))
  } finally {
    rmSync(aHome, { recursive: true, force: true })
    rmSync(aDsh, { recursive: true, force: true })
  }

  // 23. v1.8.0: 网易有道龙虾 multi-method 接入 + 自动写回 DSH 服务商开关（开写/关删）
  const sHome = mkdtempSync(join(tmpdir(), 'dmp-v180-home-'))
  const sDsh = mkdtempSync(join(tmpdir(), 'dmp-v180-dsh-'))
  try {
    // 1) removeSyncedProviders 仅删除 dsh-model-*，保留 CRLF 与其它服务商
    const samplePatch = [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      other-plugin:',
      '        displayName: "Other"',
      '        api: openai-completions',
      '      dsh-model-deepseek:',
      '        displayName: "DeepSeek"',
      '        models:',
      '          - id: "deepseek/r1"',
      '            name: "R1"',
      '      manual-one:',
      '        displayName: "Manual"',
      '',
    ].join('\r\n')
    const stripped = removeSyncedProviders(samplePatch)
    t('removeSyncedProviders 仅删 dsh-model-* 且保留 CRLF 与其他服务商',
      stripped.removedKeys.length === 1 && stripped.removedKeys[0] === 'dsh-model-deepseek' &&
      stripped.text.includes('other-plugin:') && stripped.text.includes('manual-one:') &&
      !stripped.text.includes('dsh-model-deepseek:') && !stripped.text.replace(/\r\n/g, '').includes('\n'),
      JSON.stringify(stripped))

    // 2) POST /dsh/auto-sync 开=自动写回、关=自动删除（且保留其它插件条目）
    const profDir = join(sDsh, 'profiles', 'desktop')
    mkdirSync(profDir, { recursive: true })
    const patchPath = join(profDir, 'cordis.patch.yml')
    writeFileSync(patchPath, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      keep-me:',
      '        displayName: "KeepMe"',
      '',
    ].join('\n'))
    writeFileSync(join(sHome, 'engine.yaml'), [
      'server:',
      '  port: 8317',
      'api-keys:',
      '  openai-compatibility:',
      '    - name: deepseek',
      '      display-name: DeepSeek',
      '      models:',
      '        - name: deepseek-chat',
      '          alias: deepseek/deepseek-chat',
      '',
    ].join('\n'))
    const cSync = createLocalControl({ modelHome: sHome, dshHome: sDsh, lang: 'zh' })
    const onRes = await cSync.handle('POST', '/dsh/auto-sync', { on: true }, 'zh')
    const afterOn = readFileSync(patchPath, 'utf8')
    t('POST /dsh/auto-sync on=true 自动写回 dsh-model-deepseek 且保留 keep-me',
      onRes.status === 200 && onRes.body?.autoSyncDsh === true && onRes.body?.sync?.added === 1 &&
      afterOn.includes('dsh-model-deepseek:') && afterOn.includes('keep-me:'),
      JSON.stringify({ onRes: onRes.body, afterOn }))
    const ovOn = await cSync.handle('GET', '/overview', undefined, 'zh')
    t('GET /overview 回传 autoSyncDsh=true 且包含 lobsterai 国内渠道',
      ovOn.body?.autoSyncDsh === true && !!(ovOn.body?.groups?.cn || []).find((r) => r.id === 'lobsterai'))
    const offRes = await cSync.handle('POST', '/dsh/auto-sync', { on: false }, 'zh')
    const afterOff = readFileSync(patchPath, 'utf8')
    t('POST /dsh/auto-sync on=false 自动删除 dsh-model-deepseek 且保留 keep-me',
      offRes.status === 200 && offRes.body?.autoSyncDsh === false && offRes.body?.unsync?.removed === 1 &&
      !afterOff.includes('dsh-model-deepseek:') && afterOff.includes('keep-me:'),
      JSON.stringify({ offRes: offRes.body, afterOff }))
    const unsyncNoop = await unsyncFromDsh({ dshHome: sDsh })
    t('unsyncFromDsh 无可删项时返回 applied=false', unsyncNoop.ok === true && unsyncNoop.applied === false)

    // 3) 网易有道龙虾 channel 路由与受限止损离线验证
    const lbConn = await cSync.handle('GET', '/sources/lobsterai/connectivity', undefined, 'zh')
    const lbDis = await cSync.handle('POST', '/sources/lobsterai/disable', {}, 'zh')
    const lbEn = await cSync.handle('POST', '/sources/lobsterai/enable', {}, 'zh')
    t('lobsterai 支持 connectivity 与启停开关',
      lbConn.status === 200 && lbDis.status === 200 && lbDis.body?.enabled === false && lbEn.status === 200 && lbEn.body?.enabled === true)

    const origFetchLb = globalThis.fetch
    try {
      globalThis.fetch = async (url) => {
        const u = String(url)
        if (u.includes('/api/user/profile-summary')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { id: 99, nickname: '测试龙虾', totalCreditsRemaining: 2507.24, accountAccess: { state: 'RESTRICTED', restrictedUntil: '2026-12-27T00:00:00Z', message: '请通过官方客户端使用' }, creditItems: [{ type: 'campaign', label: '每日登录奖励', creditsRemaining: 100, expiresAt: new Date(Date.now() + 86400000).toISOString() }] } }) }
        }
        if (u.includes('/api/models/available')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: [{ modelId: 'deepseek-flash', modelName: 'DeepSeek-V4.1-Flash', contextWindow: 400000, costMultiplier: 0.05, supportsImage: true, supportsThinking: true, accessible: true }] }) }
        }
        return { ok: false, status: 404, text: async () => '{}' }
      }
      const chLb = createChannelAccess({ dshHome: sDsh, getChannelCredential: async () => ({ token: 'eyJlbtest', method: 'manual_token' }) })
      const lbData = await chLb.load('lobsterai')
      const lbTest = await chLb.action('lobsterai', 'test-model', { model: 'deepseek-flash' })
      t('lobsteraiLoad 正确解析余额/模型/受限状态且 test-model 自动止损',
        lbData.status === 'signed-in' && lbData.credits?.remain === 2507.24 && lbData.models?.length === 1 &&
        lbData.models[0].contextWindow === 400000 && lbData.restricted === true &&
        lbTest.ok === false && lbTest.message.includes('官方客户端'),
        JSON.stringify({ lbData, lbTest }))
    } finally {
      globalThis.fetch = origFetchLb
    }

    const idxSrc180 = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    const clSrc180 = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    t('index.js 与 client.js 已接入 /dsh/auto-sync 与 lobsterai',
      idxSrc180.includes("'^/dsh/auto-sync$'") &&
      clSrc180.includes("id: 'lobsterai'") &&
      clSrc180.includes("lobsterai: '网易有道龙虾'") &&
      clSrc180.includes('/dsh/auto-sync'))

    // 4) v1.8.1: 官方 API 页面直达链接透传（overview + auth-methods + AccountSlot）
    const dsAm = await cSync.handle('GET', '/sources/dashscope/auth-methods', undefined, 'zh')
    const dsOv = (ovOn.body?.rows || []).find((r) => r.id === 'dashscope')
    t('v1.8.1: dashscope 的 auth-methods 与 overview 均返回官方 API Key 页面地址',
      dsAm.status === 200 && dsAm.body?.subscribeUrl === 'https://bailian.console.aliyun.com/?tab=model#/api-key' &&
      dsOv?.subscribeUrl === 'https://bailian.console.aliyun.com/?tab=model#/api-key',
      JSON.stringify({ am: dsAm.body?.subscribeUrl, ov: dsOv?.subscribeUrl }))
    t('v1.8.1: client.js AccountSlot 含官方 API 页面跳转按钮',
      clSrc180.includes('officialUrl') && clSrc180.includes("L('官方 API 页面', 'Official API page')") && clSrc180.includes('am?.subscribeUrl || info?.subscribeUrl'))
    t('v1.8.2: ModelTable 含选择已通过、仅看通过与失败原因归类',
      clSrc180.includes('classifyFailReason') &&
      clSrc180.includes('选择已通过') &&
      clSrc180.includes('仅看通过') &&
      clSrc180.includes('failBreakdown'))

    // 5) v1.9.0: 浏览器登录 + 本机自动读取共存 + 真实账号名解析（过滤 Edge Profile 2）
    const lbrSrc = readFileSync(new URL('../core/local-browser-read.js', import.meta.url), 'utf8')
    t('v1.9.0: local-browser-read.js 不再把浏览器 Profile 名当账号 label 返回',
      !lbrSrc.includes('label: `${best.browser} ${best.profile}`'))
    const coDsh = mkdtempSync(join(tmpdir(), 'dmp-v190-co-'))
    const origFetchCo = globalThis.fetch
    try {
      writeFileSync(join(coDsh, '.trae-auth.cn.json'), JSON.stringify({
        credentials: [{ userId: 'u-local', accountName: '本机Trae号', accessToken: 'eyJlocal_tok' }],
      }))
      globalThis.fetch = async (url) => {
        const u = String(url)
        if (u.includes('/GetUserInfo')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ Result: { UserID: 'u-browser', ScreenName: '真实浏览器昵称' } }) }
        }
        if (u.includes('web_user_ent_usage') || u.includes('/entitlement_list') || u.includes('/usage')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ user_entitlement_pack_list: [] }) }
        }
        return { ok: false, status: 404, text: async () => '{}' }
      }
      const chCo = createChannelAccess({
        dshHome: coDsh,
        getChannelCredentials: async (cid) => cid === 'trae'
          ? [{ slotId: 'primary', region: 'cn', accessToken: 'eyJbrowser_tok', label: 'Edge Profile 2' }]
          : [],
      })
      const trCo = await chCo.load('trae')
      const cnAccs = trCo.find((x) => x.region === 'cn')?.data?.accounts || []
      t('v1.9.0: Trae 浏览器账号与本机账号共存且自动解析真实昵称（过滤 Edge Profile 2）',
        cnAccs.length === 2 &&
        cnAccs.some((a) => a.id === 'u-local' && a.accountName === '本机Trae号') &&
        cnAccs.some((a) => a.id === 'u-browser' && a.accountName === '真实浏览器昵称' && a.fromManual === true && a.sourceSlot === 'primary'),
        JSON.stringify(cnAccs))
    } finally {
      globalThis.fetch = origFetchCo
      rmSync(coDsh, { recursive: true, force: true })
    }
    const coHome = mkdtempSync(join(tmpdir(), 'dmp-v190-mh-'))
    const coDsh2 = mkdtempSync(join(tmpdir(), 'dmp-v190-d2-'))
    try {
      writeFileSync(join(coHome, 'channel-auth-methods.json'), JSON.stringify({
        channels: {
          trae: {
            active: 'primary',
            primary: { method: 'manual_token', region: 'cn', accessToken: 'tok-p', label: '主' },
            secondary: { method: 'manual_token', region: 'cn', accessToken: 'tok-s', label: '备' },
          },
        },
      }))
      const cCo = createLocalControl({ modelHome: coHome, dshHome: coDsh2, lang: 'zh' })
      const creds = await cCo.getChannelCredentials('trae')
      t('v1.9.0: getChannelCredentials 同时返回主用与备用两个槽位',
        creds.length === 2 && creds[0].slotId === 'primary' && creds[1].slotId === 'secondary',
        JSON.stringify(creds))
    } finally {
      rmSync(coHome, { recursive: true, force: true })
      rmSync(coDsh2, { recursive: true, force: true })
    }

    // 6) v1.10.0: 豆包/小浣熊/Meoo 多槽位共存 + 无头签到状态分类 + engine.yaml 自动创建与 reconcile + Meoo AK 回退
    const { classifyDoubaoCheckinSnapshot, parseCookieHeader, findHeadlessBrowser } = await import('../core/headless-checkin.js')
    t('v1.10.0: 无头签到识别人机验证并立即中止',
      classifyDoubaoCheckinSnapshot({ text: '请完成安全验证滑块' }).state === 'needs_verification')
    t('v1.10.0: 无头签到识别客户端墙且不伪造 UA',
      classifyDoubaoCheckinSnapshot({ text: '该活动仅支持在豆包电脑版参与' }).state === 'client_required')
    t('v1.10.0: 无头签到识别已签到与Cookie解析',
      classifyDoubaoCheckinSnapshot({ text: '今日已签到 +20' }).state === 'already' &&
      parseCookieHeader('sessionid=abc123; sid_tt=xyz', 'https://www.doubao.com/pc/agent-explore').length === 2 &&
      parseCookieHeader('0123456789abcdef0123456789abcdef', 'https://www.doubao.com/pc/agent-explore')[0]?.name === 'sessionid' &&
      parseCookieHeader('0123456789abcdef0123456789abcdef', 'https://www.doubao.com/pc/agent-explore')[0]?.domain === '.doubao.com' &&
      typeof findHeadlessBrowser() === 'string')

    const chMulti = createChannelAccess({
      dshHome: sDsh,
      getChannelCredentials: async (cid) => cid === 'doubao'
        ? [
            { slotId: 'primary', cookie: 'sessionid=cookie-primary-1234567890', label: '豆包主号' },
            { slotId: 'secondary', cookie: 'sessionid=cookie-secondary-1234567890', label: '豆包备号' },
          ]
        : [],
    })
    const dbMulti = await chMulti.load('doubao')
    t('v1.10.0: 豆包主用与备用 Cookie 槽位同时共存',
      dbMulti.accounts?.length === 2 && dbMulti.accounts[0].sourceSlot === 'primary' && dbMulti.accounts[1].sourceSlot === 'secondary',
      JSON.stringify(dbMulti.accounts))

    const origFetchMeoo = globalThis.fetch
    try {
      globalThis.fetch = async (url) => {
        const u = String(url)
        if (u.includes('/cli-compat/account/identity')) return { ok: false, status: 403, text: async () => '{}' }
        if (u.includes('/open/v1/user')) return { ok: true, status: 200, text: async () => JSON.stringify({ data: { open_id: 'meoo-ak-user', nickname: '秒悟AK用户' } }) }
        if (u.includes('/open/v1/agent/capabilities')) return { ok: true, status: 200, text: async () => JSON.stringify({ models: [{ id: 'qwen4-max', name: 'Qwen4-Max', tier: '超贵' }] }) }
        return { ok: false, status: 404, text: async () => '{}' }
      }
      const chMeoo = createChannelAccess({
        dshHome: sDsh,
        getChannelCredentials: async (cid) => cid === 'meoo'
          ? [{ slotId: 'primary', token: 'meoo_ak_test_1234567890', label: '' }]
          : [],
      })
      const meooRes = await chMeoo.load('meoo')
      t('v1.10.0: Meoo 支持 meoo_ak_ 回退 /open/v1/user 并解析 agent/capabilities 模型',
        meooRes.status === 'signed-in' && meooRes.accountName === '秒悟AK用户' && meooRes.models?.length === 1 && meooRes.models[0].id === 'qwen4-max',
        JSON.stringify(meooRes))
    } finally {
      globalThis.fetch = origFetchMeoo
    }

    // engine.yaml 不存在时保存模型应自动创建 engine.yaml 并对账同步到 cordis.patch.yml
    const mHome = mkdtempSync(join(tmpdir(), 'dmp-v110-mh-'))
    const mDsh = mkdtempSync(join(tmpdir(), 'dmp-v110-dsh-'))
    try {
      mkdirSync(join(mDsh, 'profiles', 'desktop'), { recursive: true })
      writeFileSync(join(mDsh, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers: {}\n')
      writeFileSync(join(mHome, 'config.json'), JSON.stringify({ autoSyncDsh: true, dshModels: { dashscope: ['dashscope/qwen4-max'] } }))
      writeFileSync(join(mHome, 'secrets.json'), JSON.stringify({ apikeys: { dashscope: { key: 'sk-test-1234567890', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1' } } }))
      const cM = createLocalControl({ modelHome: mHome, dshHome: mDsh, lang: 'zh' })
      await cM.handle('POST', '/sources/dashscope/models', { models: ['dashscope/qwen4-max', 'dashscope/deepseek-v4.1-flash'] }, 'zh')
      const engCreated = readFileSync(join(mHome, 'engine.yaml'), 'utf8')
      const patchAfter = readFileSync(join(mDsh, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
      t('v1.10.0: engine.yaml 缺失时保存模型自动创建并同步至 cordis.patch.yml',
        engCreated.includes('qwen4-max') && patchAfter.includes('dsh-model-dashscope') && patchAfter.includes('deepseek-v4.1-flash'),
        JSON.stringify({ engCreated: engCreated.slice(0, 120), patchAfter }))
      const dshCheck = await cM.handle('GET', '/dsh/models', undefined, 'zh')
      t('v1.10.0: GET /dsh/models 返回 gatewayListening 与 channelModelsPending',
        dshCheck.status === 200 && typeof dshCheck.body?.gatewayListening === 'boolean' && Array.isArray(dshCheck.body?.channelModelsPending))
    } finally {
      rmSync(mHome, { recursive: true, force: true })
      rmSync(mDsh, { recursive: true, force: true })
    }

    // 7) v1.10.2: CodeArts 单次轮换 refresh_token 写回 + 积分成功时清除旧续期报错
    const caDsh = mkdtempSync(join(tmpdir(), 'dmp-v1102-ca-'))
    const origFetchCa = globalThis.fetch
    try {
      const caFile = join(caDsh, '.codearts-accounts.json')
      writeFileSync(caFile, JSON.stringify({
        accounts: {
          u1: {
            userId: 'u1', userName: 'hw-test', accessKeyId: 'AK1', secretAccessKey: 'SK1', token: 'TOK1',
            refreshToken: 'RT_OLD', clientId: 'custom-client',
            dpopPrivateKey: { kty: 'EC', crv: 'P-256', x: 'MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4', y: '4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM', d: '870MB6gfuTJ4HtUnUvYMyJpr5eUZNP4Bk43bVdj3eAE' },
            expiration: new Date(Date.now() - 60000).toISOString(),
          },
        },
      }))
      let sawClientId = ''
      globalThis.fetch = async (url, init) => {
        const u = String(url)
        if (u.includes('/v1/oauth2/tokens')) {
          sawClientId = new URLSearchParams(String(init?.body || '')).get('client_id') || ''
          return { ok: true, status: 200, text: async () => JSON.stringify({ refresh_token: 'RT_NEW', credentials: { access_key_id: 'AK2', secret_access_key: 'SK2', security_token: 'TOK2', expiration: new Date(Date.now() + 3600000).toISOString() } }) }
        }
        if (u.includes('/statistics/plugin')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ metrics: [{ name: 'usageTotalPackageCredit', package_credit_amount: 1000, package_credit_used: 100, package_credit_remain: 900, package_credit_expiring_amount: 0 }] }) }
        }
        if (u.includes('/v1/model/builtin')) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ builtinModels: [] }) }
        }
        return { ok: false, status: 404, text: async () => '{}' }
      }
      const chCa = createChannelAccess({ dshHome: caDsh })
      const caRes = await chCa.load('codearts')
      const persisted = JSON.parse(readFileSync(caFile, 'utf8'))
      t('v1.10.2: CodeArts 续期使用 acc.clientId 并原子写回新 refreshToken 且无红错',
        sawClientId === 'custom-client' && persisted.accounts.u1.refreshToken === 'RT_NEW' &&
        persisted.accounts.u1.accessKeyId === 'AK2' && caRes.accounts?.[0]?.total === 900 && !caRes.accounts?.[0]?.error,
        JSON.stringify({ sawClientId, persisted: persisted.accounts.u1.refreshToken, acc: caRes.accounts?.[0] }))
    } finally {
      globalThis.fetch = origFetchCa
      rmSync(caDsh, { recursive: true, force: true })
    }
    const hcSrc = readFileSync(new URL('../core/headless-checkin.js', import.meta.url), 'utf8')
    const ctrlSrc1103 = readFileSync(new URL('../core/control.js', import.meta.url), 'utf8')
    t('v1.10.3: 移除所有 dsh-doubao-dock 引用且不伪造 SamanthaDoubao UA',
      !/doubao-dock/i.test(hcSrc) && !/doubao-dock/i.test(ctrlSrc1103) && !/SamanthaDoubao/i.test(hcSrc))

    // 8) v1.12.0: 单插件内置回环网关转发（API Key + WorkBuddy 流式/聚合）与自动写回 dsh-model-* 开关
    const httpMod = await import('node:http')
    const { createLocalGateway, channelExtraProviders } = await import('../core/local-gateway.js')
    const gwHome = mkdtempSync(join(tmpdir(), 'dmp-v112-gw-'))
    const gwDsh = mkdtempSync(join(tmpdir(), 'dmp-v112-dsh-'))
    const origEnvKey = process.env.DSH_MODEL_API_KEY
    delete process.env.DSH_MODEL_API_KEY
    const upSrv = httpMod.createServer(async (req, res) => {
      if (!String(req.url || '').endsWith('/chat/completions')) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      const chunks = []
      for await (const c of req) chunks.push(c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const auth = String(req.headers.authorization || '')
      if (auth !== 'Bearer sk-up-secret') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'bad_upstream_key' }))
        return
      }
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ id: 's1', choices: [{ delta: { content: 'hi-' + body.model } }] })}\n\n`)
        res.end('data: [DONE]\n\n')
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'c1', model: body.model, choices: [{ message: { role: 'assistant', content: 'pong-' + body.model } }] }))
    })
    await new Promise((r) => upSrv.listen(0, '127.0.0.1', r))
    const upPort = upSrv.address().port
    const gw = createLocalGateway({ modelHome: gwHome, dshHome: gwDsh, port: 0, applyEnv: true })
    try {
      mkdirSync(join(gwDsh, 'workbuddy-vault', 'cn'), { recursive: true })
      mkdirSync(join(gwDsh, 'profiles', 'desktop'), { recursive: true })
      writeFileSync(join(gwDsh, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers: {}\n')
      writeFileSync(join(gwDsh, 'workbuddy-vault', 'cn', 'u1.json'), JSON.stringify({ auth: { accessToken: 'wb-tok-123' }, account: { uid: 'u1' } }))
      writeFileSync(join(gwHome, 'config.json'), JSON.stringify({ dshModels: { dashscope: ['dashscope/qwen4-max'], workbuddy: ['workbuddy/hy3'] } }))
      writeFileSync(join(gwHome, 'secrets.json'), JSON.stringify({ apikeys: { dashscope: { key: 'sk-up-secret', base: `http://127.0.0.1:${upPort}/v1` } } }))
      const st = await gw.start()
      const gwTok = process.env.DSH_MODEL_API_KEY || ''
      const noAuth = await fetch(`http://127.0.0.1:${st.port}/v1/models`)
      const modelsRes = await fetch(`http://127.0.0.1:${st.port}/v1/models`, { headers: { Authorization: `Bearer ${gwTok}` } })
      const modelsJson = await modelsRes.json()
      const chatRes = await fetch(`http://127.0.0.1:${st.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gwTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'dashscope/qwen4-max', messages: [{ role: 'user', content: 'hi' }], stream: false }),
      })
      const chatJson = await chatRes.json()
      const sseRes = await fetch(`http://127.0.0.1:${st.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${gwTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'dashscope/qwen4-max', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      })
      const sseText = await sseRes.text()
      const wbExtras = channelExtraProviders(gwHome, gwDsh)
      t('v1.12.0: 内置回环网关强制鉴权、剥离前缀转发、支持 SSE 与自动纳入 WorkBuddy 渠道',
        st.running === true && !!gwTok && noAuth.status === 401 &&
        modelsRes.status === 200 &&
        modelsJson.data?.some((m) => m.id === 'dashscope/qwen4-max') &&
        modelsJson.data?.some((m) => m.id === 'workbuddy/hy3') &&
        chatJson.choices?.[0]?.message?.content === 'pong-qwen4-max' &&
        sseText.includes('hi-qwen4-max') && sseText.includes('[DONE]') &&
        wbExtras.some((p) => p.id === 'workbuddy' && p.models[0].id === 'workbuddy/hy3'),
        JSON.stringify({ st, noAuth: noAuth.status, modelsJson, chatJson, sseText, wbExtras }))
      const cGw = createLocalControl({ modelHome: gwHome, dshHome: gwDsh, lang: 'zh', localGateway: gw })
      const onRes = await cGw.handle('POST', '/dsh/auto-sync', { on: true }, 'zh')
      const patchOn = readFileSync(join(gwDsh, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
      const offRes = await cGw.handle('POST', '/dsh/auto-sync', { on: false }, 'zh')
      const patchOff = readFileSync(join(gwDsh, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
      t('v1.12.0: 自动写回开关 ON 写入 dashscope+workbuddy 并启动网关，OFF 全部清除并还原 providers: {}',
        onRes.status === 200 && patchOn.includes('dsh-model-dashscope') && patchOn.includes('dsh-model-workbuddy') &&
        offRes.status === 200 && !patchOff.includes('dsh-model-') && patchOff.includes('providers: {}'),
        JSON.stringify({ onBody: onRes.body, patchOn, patchOff }))

      // 9) v1.12.1: WorkBuddy 未传 region 时应同时签到 cn + global 双区全部账号
      mkdirSync(join(gwDsh, 'workbuddy-vault', 'global'), { recursive: true })
      writeFileSync(join(gwDsh, 'workbuddy-vault', 'global', 'g1.json'), JSON.stringify({ auth: { accessToken: 'wb-gl-tok', domain: 'www.workbuddy.ai' }, account: { uid: 'g1', nickname: 'global-user' } }))
      const origFetchWb = globalThis.fetch
      try {
        globalThis.fetch = async (url) => {
          if (String(url).includes('/daily-checkin')) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, msg: 'ok', data: { credit: 10 } }) }
          }
          return { ok: false, status: 404, text: async () => '{}' }
        }
        const chWb = createChannelAccess({ dshHome: gwDsh })
        const wbCk = await chWb.action('workbuddy', 'checkin', {})
        t('v1.12.1: WorkBuddy 签到未传 region 时同时执行国内与国际双区账号',
          Array.isArray(wbCk) && wbCk.length === 2 &&
          wbCk.some((x) => x.region === 'cn' && x.state === 'signed') &&
          wbCk.some((x) => x.region === 'global' && x.state === 'signed'),
          JSON.stringify(wbCk))
      } finally {
        globalThis.fetch = origFetchWb
      }

      // 10) v1.13.0: CodeArts 使用 channel-models-cache 兜底自动注册（无需手动保存选集）
      writeFileSync(join(gwHome, 'channel-models-cache.json'), JSON.stringify({ codearts: ['GLM-5.2', 'kimi-k3'] }))
      writeFileSync(join(gwHome, 'channel-auth-methods.json'), JSON.stringify({
        channels: { codearts: { active: 'primary', primary: { accessKeyId: 'AK_TEST', secretAccessKey: 'SK_TEST', token: 'ST_TEST' } } },
      }))
      const extras113 = channelExtraProviders(gwHome, gwDsh)
      t('v1.13.0: CodeArts 登录后借助模型缓存自动加入注册列表',
        extras113.some((p) => p.id === 'codearts' && p.models.length === 2 && p.models[0].id === 'codearts/GLM-5.2'),
        JSON.stringify(extras113))

      // 11) v1.13.1: checkAuth 热识别 secrets.json.gatewayKey 与 engine.yaml access.api-keys，且 /engine 仅返回脱敏 Key
      const secNow = JSON.parse(readFileSync(join(gwHome, 'secrets.json'), 'utf8'))
      secNow.gatewayKey = 'dmp-rotated-hot-key-123456'
      writeFileSync(join(gwHome, 'secrets.json'), JSON.stringify(secNow))
      writeFileSync(join(gwHome, 'engine.yaml'), 'server:\n  port: 9934\naccess:\n  api-keys:\n    - dshm_legacy_compat_token_999\napi-keys:\n  openai-compatibility: []\n')
      const st11 = await gw.start()
      const rRot = await fetch(`http://127.0.0.1:${st11.port}/v1/models`, { headers: { Authorization: 'Bearer dmp-rotated-hot-key-123456' } })
      const rAcc = await fetch(`http://127.0.0.1:${st11.port}/v1/models`, { headers: { Authorization: 'Bearer dshm_legacy_compat_token_999' } })
      const rBad = await fetch(`http://127.0.0.1:${st11.port}/v1/models`, { headers: { Authorization: 'Bearer definitely-wrong-token' } })
      const engGet = await cGw.handle('GET', '/engine', {}, 'zh')
      const engKey = await cGw.handle('POST', '/engine/gateway-key', {}, 'zh')
      const idxSrc1131 = readFileSync(join(process.cwd(), 'index.js'), 'utf8')
      t('v1.13.1: 网关鉴权热识别磁盘 gatewayKey 与 access.api-keys，拒绝错误令牌，/engine 仅透出脱敏 Key 且 index.js 放行 /engine/gateway-key',
        rRot.status === 200 && rAcc.status === 200 && rBad.status === 401 &&
        engGet.status === 200 && engGet.body?.gatewayKeyMasked === 'dmp-••••3456' && !JSON.stringify(engGet.body).includes('dmp-rotated-hot-key-123456') &&
        engKey.status === 200 && engKey.body?.key === 'dmp-rotated-hot-key-123456' && engKey.body?.masked === 'dmp-••••3456' &&
        idxSrc1131.includes("'^/engine/gateway-key$'"),
        JSON.stringify({ rRot: rRot.status, rAcc: rAcc.status, rBad: rBad.status, engGet: engGet.body, engKeyMasked: engKey.body?.masked }))

      // 12) v1.14.0: Responses API ⇄ Chat Completions 适配层 + Codex config.toml 一键导入与无损恢复
      const { responsesToChatRequest } = await import('../core/responses-adapter.js')
      const convReq = responsesToChatRequest({
        instructions: 'You are concise.',
        input: [
          { type: 'reasoning', summary: [] },
          { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Rule 1' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'weather?' }] },
          { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"HZ"}' },
          { type: 'function_call_output', call_id: 'call_1', output: '{"temp":22}' },
        ],
        tools: [
          { type: 'function', name: 'get_weather', description: 'Get weather', parameters: { type: 'object', properties: {} } },
          { type: 'web_search' },
        ],
        tool_choice: { type: 'function', name: 'get_weather' },
        max_output_tokens: 256,
        stream: true,
      }, 'qwen4-max')
      t('v1.14.0: responsesToChatRequest 正确转换 instructions/developer/tools/function_call/output 并忽略 reasoning 与服务端工具',
        convReq.model === 'qwen4-max' && convReq.max_tokens === 256 && convReq.stream === true &&
        convReq.messages[0]?.role === 'system' && convReq.messages[1]?.role === 'system' &&
        convReq.messages[3]?.tool_calls?.[0]?.id === 'call_1' &&
        convReq.messages[4]?.role === 'tool' && convReq.messages[4]?.tool_call_id === 'call_1' &&
        convReq.tools?.length === 1 && convReq.tools[0]?.function?.name === 'get_weather' &&
        convReq.tool_choice?.function?.name === 'get_weather',
        JSON.stringify(convReq))

      // 通过本地回环网关实测 /v1/responses 降级至 mock /chat/completions（非流式 + 流式 SSE）
      const rRespJson = await fetch(`http://127.0.0.1:${st11.port}/v1/responses`, {
        method: 'POST',
        headers: { Authorization: 'Bearer dmp-rotated-hot-key-123456', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'dashscope/qwen4-max', input: 'hello', stream: false }),
      })
      const respJson = await rRespJson.json()
      const rRespSse = await fetch(`http://127.0.0.1:${st11.port}/v1/responses`, {
        method: 'POST',
        headers: { Authorization: 'Bearer dmp-rotated-hot-key-123456', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'dashscope/qwen4-max', input: 'hello', stream: true }),
      })
      const respSseText = await rRespSse.text()
      const seqNums = [...respSseText.matchAll(/"sequence_number":(\d+)/g)].map((m) => Number(m[1]))
      const seqMonotonic = seqNums.length >= 4 && seqNums.every((n, i) => i === 0 || n === seqNums[i - 1] + 1)
      t('v1.14.0: 网关 /v1/responses 自动适配 chat-only 上游（非流式 JSON 与带递增序号流式 SSE）',
        rRespJson.status === 200 && respJson.object === 'response' && respJson.status === 'completed' &&
        respJson.output_text === 'pong-qwen4-max' &&
        rRespSse.status === 200 && respSseText.includes('event: response.created') &&
        respSseText.includes('event: response.output_text.delta') &&
        respSseText.includes('hi-qwen4-max') &&
        respSseText.includes('event: response.completed') && seqMonotonic,
        JSON.stringify({ stJ: rRespJson.status, respJson, stS: rRespSse.status, seqNums, sample: respSseText.slice(0, 300) }))

      // Codex config.toml 隔离测试
      const cxHome = mkdtempSync(join(tmpdir(), 'dmp-v114-codex-'))
      try {
        const origToml = [
          'model_provider = "custom"',
          'model = "gpt-6-sol"',
          'model_reasoning_effort = "xhigh"',
          '',
          '[model_providers.custom]',
          'name = "custom"',
          'wire_api = "responses"',
          'requires_openai_auth = false',
          'base_url = "https://ca.memofun.net/v1"',
          'experimental_bearer_token = "old-custom-secret"',
          '',
          '[desktop]',
          'followUpQueueMode = "steer"',
          '',
        ].join('\n')
        writeFileSync(join(cxHome, 'config.toml'), origToml, 'utf8')
        const cCx = createLocalControl({ modelHome: gwHome, dshHome: gwDsh, codexHome: cxHome, lang: 'zh', localGateway: gw })
        const cxPre = await cCx.handle('GET', '/codex/status', {}, 'zh')
        const cxSync = await cCx.handle('POST', '/codex/sync', { model: 'dashscope/qwen4-max', switchActive: true }, 'zh')
        const tomlAfter = readFileSync(join(cxHome, 'config.toml'), 'utf8')
        const cxUnsync = await cCx.handle('POST', '/codex/unsync', {}, 'zh')
        const tomlRestored = readFileSync(join(cxHome, 'config.toml'), 'utf8')
        t('v1.14.0: Codex 单 API 导入保留 custom/desktop 段、支持一键无损恢复、不泄露明文 Key 且 index.js 放行路由',
          cxPre.status === 200 && !cxPre.body?.imported && !JSON.stringify(cxPre.body).includes('dmp-rotated-hot-key-123456') &&
          cxSync.status === 200 && cxSync.body?.isActive === true &&
          tomlAfter.includes('model_provider = "dsh_model_providers"') &&
          tomlAfter.includes('model = "dashscope/qwen4-max"') &&
          tomlAfter.includes('[model_providers.dsh_model_providers]') &&
          tomlAfter.includes('wire_api = "responses"') &&
          tomlAfter.includes('[model_providers.custom]') &&
          tomlAfter.includes('old-custom-secret') &&
          tomlAfter.includes('[desktop]') &&
          cxUnsync.status === 200 && cxUnsync.body?.applied === true &&
          !tomlRestored.includes('[model_providers.dsh_model_providers]') &&
          tomlRestored.includes('model_provider = "custom"') &&
          tomlRestored.includes('model = "gpt-6-sol"') &&
          idxSrc1131.includes("'^/codex/status$'") &&
          idxSrc1131.includes("'^/codex/sync$'") &&
          idxSrc1131.includes("'^/codex/unsync$'"),
          JSON.stringify({ cxPre: cxPre.body?.imported, cxSync: cxSync.body?.isActive, tomlAfter, tomlRestored }))

        // 13) v1.15.1: Codex 本机回环直连 NO_PROXY 合并、状态检测与一键修复（完全隔离 mock，不碰系统环境变量）
        const { mergeNoProxyValue, checkNoProxyStatus } = await import('../core/codex-sync.js')
        const mnp = mergeNoProxyValue('example.com, localhost')
        const cnp = checkNoProxyStatus(mnp.value)
        let mockNoProxy = 'example.com'
        const cNp = createLocalControl({
          modelHome: gwHome,
          dshHome: gwDsh,
          codexHome: cxHome,
          lang: 'zh',
          localGateway: gw,
          codexProxyOps: {
            detectSystemProxy: async () => ({ enabled: true, server: '127.0.0.1:7897' }),
            readNoProxy: async () => mockNoProxy,
            ensureNoProxy: async () => {
              const r = mergeNoProxyValue(mockNoProxy)
              mockNoProxy = r.value
              return { ok: true, changed: r.changed, value: mockNoProxy, added: r.added, missing: [] }
            },
          },
        })
        const npPre = await cNp.handle('GET', '/codex/status', {}, 'zh')
        const npFix = await cNp.handle('POST', '/codex/no-proxy', {}, 'zh')
        const npPost = await cNp.handle('GET', '/codex/status', {}, 'zh')
        t('v1.15.1: 本机回环直连 NO_PROXY 检测与一键补全（保留原条目、不碰真环境变量且 index.js 放行 /codex/no-proxy）',
          mnp.changed === true && cnp.ok === true && mnp.value === 'example.com,localhost,127.0.0.1,::1' &&
          npPre.body?.loopbackProxy?.systemProxyEnabled === true &&
          npPre.body?.loopbackProxy?.noProxyOk === false &&
          npFix.status === 200 && npFix.body?.changed === true &&
          npPost.body?.loopbackProxy?.noProxyOk === true &&
          npPost.body?.loopbackProxy?.noProxy === 'example.com,127.0.0.1,localhost,::1' &&
          idxSrc1131.includes("'^/codex/no-proxy$'"),
          JSON.stringify({ mnp, cnp, npPre: npPre.body?.loopbackProxy, npFix: npFix.body, npPost: npPost.body?.loopbackProxy }))

        // 14) v1.16.1: Codex 无前缀 /v1/responses 模型重定向开关（显式前缀不受影响）
        const cfgAlias = JSON.parse(readFileSync(join(gwHome, 'config.json'), 'utf8'))
        cfgAlias.dshModels.workbuddy = ['workbuddy/gpt-6.3-astra']
        writeFileSync(join(gwHome, 'config.json'), JSON.stringify(cfgAlias))
        const aliasSync = await cNp.handle('POST', '/codex/sync', { model: 'dashscope/qwen4-max', switchActive: true, aliasToDefault: true }, 'zh')
        const rRedirect = await fetch(`http://127.0.0.1:${st11.port}/v1/responses`, {
          method: 'POST',
          headers: { Authorization: 'Bearer dmp-rotated-hot-key-123456', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'hi', stream: false }),
        })
        const redirectJson = await rRedirect.json()
        const cfgAliasOff = JSON.parse(readFileSync(join(gwHome, 'config.json'), 'utf8'))
        cfgAliasOff.codexAliasToDefault = false
        writeFileSync(join(gwHome, 'config.json'), JSON.stringify(cfgAliasOff))
        const rOff = await fetch(`http://127.0.0.1:${st11.port}/v1/responses`, {
          method: 'POST',
          headers: { Authorization: 'Bearer dmp-rotated-hot-key-123456', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-6.3-astra-unmapped-test', input: 'hi', stream: false }),
        })
        const rPrefixed = await fetch(`http://127.0.0.1:${st11.port}/v1/responses`, {
          method: 'POST',
          headers: { Authorization: 'Bearer dmp-rotated-hot-key-123456', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'dashscope/qwen4-max', input: 'hi', stream: false }),
        })
        t('v1.16.1: codexAliasToDefault 开启时无前缀 gpt-6.3-astra 重定向至默认模型且设置 X-Dmp-Routed-Model，显式前缀与关闭状态不受影响',
          aliasSync.status === 200 && aliasSync.body?.codexAliasToDefault === true &&
          rRedirect.status === 200 && rRedirect.headers.get('x-dmp-routed-model') === 'dashscope/qwen4-max' &&
          redirectJson.output_text === 'pong-qwen4-max' &&
          rOff.status === 404 && rOff.headers.get('x-dmp-routed-model') === null &&
          rPrefixed.status === 200 && rPrefixed.headers.get('x-dmp-routed-model') === null,
          JSON.stringify({ aliasSync: aliasSync.body?.codexAliasToDefault, routed: rRedirect.headers.get('x-dmp-routed-model'), redirectJson, offStatus: rOff.status, offRouted: rOff.headers.get('x-dmp-routed-model'), prefStatus: rPrefixed.status }))

        // 15) v1.16.2: Codex 槽位映射表读取可见槽位、保存后实时生效且优先级高于默认重定向
        writeFileSync(join(cxHome, 'models_cache.json'), JSON.stringify({
          models: [
            { slug: 'gpt-6-sol', display_name: 'GPT-6-Sol', visibility: 'list', priority: 6 },
            { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 2 },
            { slug: 'hidden-slot', display_name: 'Hidden', visibility: 'hide', priority: 1 },
          ],
        }), 'utf8')
        const mapSave = await cNp.handle('POST', '/codex/model-map', {
          map: { 'gpt-6-sol': 'dashscope/qwen4-max', 'bad/slot': 'dashscope/qwen4-max', empty: '' },
        }, 'zh')
        const mapStat = await cNp.handle('GET', '/codex/status', {}, 'zh')
        const rSlot = await fetch(`http://127.0.0.1:${st11.port}/v1/responses`, {
          method: 'POST',
          headers: { Authorization: 'Bearer dmp-rotated-hot-key-123456', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-6-sol', input: 'hi', stream: false }),
        })
        const slotJson = await rSlot.json()
        t('v1.16.2: Codex 槽位映射读取可见槽位、过滤非法/空项、在重定向关闭时仍精准路由且 index.js 放行 /codex/model-map',
          mapSave.status === 200 &&
          Object.keys(mapSave.body?.codexModelMap || {}).join(',') === 'gpt-6-sol' &&
          (mapStat.body?.codexSlots || []).map((s) => s.slug).join(',') === 'gpt-6.3-astra,gpt-6-sol' &&
          rSlot.status === 200 &&
          rSlot.headers.get('x-dmp-routed-model') === 'dashscope/qwen4-max' &&
          slotJson.output_text === 'pong-qwen4-max' &&
          idxSrc1131.includes("'^/codex/model-map$'"),
          JSON.stringify({ mapSave: mapSave.body, slots: mapStat.body?.codexSlots, slotStatus: rSlot.status, routed: rSlot.headers.get('x-dmp-routed-model') }))

        // 16) v1.16.2: reasoning.effort 档位映射 + 上游 400 不支持时自动降级重试
        const { mapCodexReasoningEffort } = await import('../core/responses-adapter.js')
        const rEff = await fetch(`http://127.0.0.1:${st11.port}/v1/responses`, {
          method: 'POST',
          headers: { Authorization: 'Bearer dmp-rotated-hot-key-123456', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'dashscope/qwen4-max', input: 'hi', stream: false, reasoning: { effort: 'xhigh' } }),
        })
        let rejectOnceCalls = 0
        const rejSrv = httpMod.createServer(async (req, res) => {
          if (!String(req.url || '').endsWith('/chat/completions')) {
            res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}'); return
          }
          const ch = []
          for await (const c of req) ch.push(c)
          const b = JSON.parse(Buffer.concat(ch).toString('utf8') || '{}')
          rejectOnceCalls++
          if (b.reasoning_effort) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'unknown parameter: reasoning_effort' } }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ id: 'fb1', model: b.model, choices: [{ message: { role: 'assistant', content: 'fallback-ok' } }] }))
        })
        await new Promise((r) => rejSrv.listen(0, '127.0.0.1', r))
        const rejPort = rejSrv.address().port
        try {
          const secRej = JSON.parse(readFileSync(join(gwHome, 'secrets.json'), 'utf8'))
          secRej.apikeys.noreason = { key: 'sk-nr', base: `http://127.0.0.1:${rejPort}/v1` }
          writeFileSync(join(gwHome, 'secrets.json'), JSON.stringify(secRej))
          const cfgRej = JSON.parse(readFileSync(join(gwHome, 'config.json'), 'utf8'))
          cfgRej.dshModels.noreason = ['noreason/m1']
          writeFileSync(join(gwHome, 'config.json'), JSON.stringify(cfgRej))
          const rFb = await fetch(`http://127.0.0.1:${st11.port}/v1/responses`, {
            method: 'POST',
            headers: { Authorization: 'Bearer dmp-rotated-hot-key-123456', 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'noreason/m1', input: 'hi', stream: false, reasoning: { effort: 'ultra' } }),
          })
          const fbJson = await rFb.json()
          t('v1.16.2: reasoning.effort 档位映射正确（xhigh/ultra→high, minimal→low），上游报 400 不支持时自动剥离重试',
            mapCodexReasoningEffort('none') === '' &&
            mapCodexReasoningEffort('minimal') === 'low' &&
            mapCodexReasoningEffort('low') === 'low' &&
            mapCodexReasoningEffort('medium') === 'medium' &&
            mapCodexReasoningEffort('high') === 'high' &&
            mapCodexReasoningEffort('xhigh') === 'high' &&
            mapCodexReasoningEffort('ultra') === 'high' &&
            mapCodexReasoningEffort('persistent') === 'high' &&
            mapCodexReasoningEffort('max') === 'high' &&
            rEff.status === 200 && rEff.headers.get('x-dmp-reasoning-effort') === 'high' &&
            rFb.status === 200 && fbJson.output_text === 'fallback-ok' && rejectOnceCalls === 2 &&
            rFb.headers.get('x-dmp-reasoning-effort') === null,
            JSON.stringify({ rEffH: rEff.headers.get('x-dmp-reasoning-effort'), rFbS: rFb.status, fbJson, rejectOnceCalls, fbH: rFb.headers.get('x-dmp-reasoning-effort') }))
          t('v1.16.3: client.js CodexImportCard 使用两级供应商→模型联动选择器',
            readFileSync(join(process.cwd(), 'client.js'), 'utf8').includes('renderProvModelPicker') &&
            readFileSync(join(process.cwd(), 'client.js'), 'utf8').includes('— 先选供应商 —'))

          // 17) v1.16.4: Codex 槽位映射按 GPT 版本降序排序并包含可选 GPT 槽位（排除 codex-auto-review 与 priority>=900）
          const { readCodexModelSlots } = await import('../core/codex-sync.js')
          const cxSortHome = mkdtempSync(join(tmpdir(), 'dmp-v1164-slots-'))
          try {
            writeFileSync(join(cxSortHome, 'models_cache.json'), JSON.stringify({
              models: [
                { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 2 },
                { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', priority: 3 },
                { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', visibility: 'list', priority: 1 },
                { slug: 'gpt-6.1-terra', display_name: 'GPT-6.1 Terra', visibility: 'list', priority: 9 },
                { slug: 'gpt-6-sol', display_name: 'GPT-6-Sol', visibility: 'list', priority: 6 },
                { slug: 'gpt-6-luna', display_name: 'GPT-6-Luna', visibility: 'hide', priority: 7 },
                { slug: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol', visibility: 'hide', priority: 8 },
                { slug: 'gpt-5.5', display_name: 'GPT-5.5', visibility: 'hide', priority: 13 },
                { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', priority: 43 },
                { slug: 'gpt-5.2', display_name: 'gpt-5.2', visibility: 'hide', priority: 900 },
              ],
            }), 'utf8')
            const sortedSlots = await readCodexModelSlots({ codexHome: cxSortHome })
            const gotOrder = sortedSlots.map((s) => s.slug).join(',')
            const wantOrder = 'gpt-6.3-astra,gpt-6.2-sol,gpt-6.1-sol,gpt-6.1-terra,gpt-6-sol,gpt-6-luna,gpt-5.6-sol,gpt-5.5'
            t('v1.16.4: Codex 槽位映射按 GPT 版本降序排序并包含可选隐藏 GPT 槽位、排除不可用与非 GPT 隐藏项',
              gotOrder === wantOrder,
              JSON.stringify({ gotOrder, wantOrder }))
          } finally {
            rmSync(cxSortHome, { recursive: true, force: true })
          }

          // 18) v1.16.5: 模型元数据缓存、默认最大上下文与倍率写入 cordis.patch.yml、上下文覆盖与还原、Codex 透出倍率
          cNp.cacheChannelCredit('codearts', {
            models: [
              { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxOutputTokens: 66000, creditDisplay: '0.79x', creditMultiplier: 0.79, multimodal: true, reasoning: true },
            ],
          })
          const metaPath165 = join(gwHome, 'channel-models-meta.json')
          for (let i = 0; i < 40 && !existsSync(metaPath165); i++) {
            await new Promise((r) => setTimeout(r, 25))
          }
          const metaDoc165 = existsSync(metaPath165) ? JSON.parse(readFileSync(metaPath165, 'utf8')) : {}
          const caMeta165 = metaDoc165?.codearts?.['glm-5.3']
          const dshSyncDef = await cNp.handle('POST', '/dsh/sync', {}, 'zh')
          const patchDef = readFileSync(join(gwDsh, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
          const ovSet = await cNp.handle('POST', '/sources/codearts/models', {
            models: ['codearts/glm-5.3'],
            contextOverrides: { 'codearts/glm-5.3': 200000 },
          }, 'zh')
          const dshSyncOv = await cNp.handle('POST', '/dsh/sync', {}, 'zh')
          const patchOv = readFileSync(join(gwDsh, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
          const cxRate = await cNp.handle('GET', '/codex/status', {}, 'zh')
          const cxModel165 = (cxRate.body?.models || []).find((m) => m.id === 'codearts/glm-5.3')
          const ovReset = await cNp.handle('POST', '/sources/codearts/models', {
            models: ['codearts/glm-5.3'],
            contextOverrides: { 'codearts/glm-5.3': null },
          }, 'zh')
          await cNp.handle('POST', '/dsh/sync', {}, 'zh')
          const patchReset = readFileSync(join(gwDsh, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
          const cl165 = readFileSync(join(process.cwd(), 'client.js'), 'utf8')
          t('v1.16.5: cacheChannelCredit 落盘元数据、默认最大上下文与倍率写入 cordis.patch.yml、支持上下文覆盖与恢复及 Codex 透出倍率',
            caMeta165?.contextWindow === 1000000 && caMeta165?.creditDisplay === '0.79x' && caMeta165?.multimodal === true &&
            dshSyncDef.status === 200 &&
            patchDef.includes('name: "CodeArts · glm-5.3 · 0.79x"') &&
            patchDef.includes('contextWindow: 1000000') &&
            patchDef.includes('- image') &&
            ovSet.status === 200 && dshSyncOv.status === 200 &&
            patchOv.includes('contextWindow: 200000') &&
            cxModel165?.creditDisplay === '0.79x' && cxModel165?.contextWindow === 200000 &&
            ovReset.status === 200 && patchReset.includes('contextWindow: 1000000') &&
            cl165.includes('contextOverrides') && cl165.includes("L('最大 (' + fmtCtx(maxCtx) + ')'") &&
            cl165.includes('[m.shortName, rate, ctx].filter(Boolean)'),
            JSON.stringify({ caMeta165, dshSyncDefS: dshSyncDef.status, patchDefHas: patchDef.includes('CodeArts · glm-5.3 · 0.79x'), patchOvHas: patchOv.includes('contextWindow: 200000'), cxModel165, patchResetHas: patchReset.includes('contextWindow: 1000000') }))

          // 19) v1.17.0: 手动思考强度映射、积分 dsh-model-* 前缀修复、Codex 独立页签与 ACP 界面路径配置
          const rmSave = await cNp.handle('POST', '/codex/reasoning-map', { map: { xhigh: 'medium', low: 'off', badkey: 'high', high: 'invalid' } }, 'zh')
          const rRmMed = await fetch(`http://127.0.0.1:${st11.port}/v1/responses`, {
            method: 'POST',
            headers: { Authorization: 'Bearer dmp-rotated-hot-key-123456', 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'dashscope/qwen4-max', input: 'hi', stream: false, reasoning: { effort: 'xhigh' } }),
          })
          const rRmOff = await fetch(`http://127.0.0.1:${st11.port}/v1/responses`, {
            method: 'POST',
            headers: { Authorization: 'Bearer dmp-rotated-hot-key-123456', 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: 'dashscope/qwen4-max', input: 'hi', stream: false, reasoning: { effort: 'low' } }),
          })
          await cNp.handle('POST', '/codex/reasoning-map', { map: {} }, 'zh')

          const sesDir = join(gwDsh, 'storages', 'session_projcache', 'sessions')
          mkdirSync(sesDir, { recursive: true })
          writeFileSync(join(sesDir, 'session-ca-test.json'), JSON.stringify({
            record: { rows: { modelSelection: { val: { pending: { provider: 'dsh-model-codearts', model: 'codearts/glm-5.3' } } } } },
          }))
          cNp.cacheChannelCredit('codearts', { credits: { remain: 1234.5 }, accountName: 'hw-test' })
          const crRes = await cNp.handle('GET', '/credit/current?session=ca-test', {}, 'zh')

          const codexIdx = cl165.indexOf("['codex', L('导入到 Codex'")
          const diagIdx = cl165.indexOf("['diag', L('诊断'", codexIdx)
          const acpBad = await cNp.handle('POST', '/original-accounts/trae/acp-config', { exePath: 'C:\\fake\\traecli.cmd' }, 'zh')
          const acpGood = await cNp.handle('POST', '/original-accounts/trae/acp-config', { exePath: process.execPath }, 'zh')
          const acpSt = await cNp.handle('GET', '/original-accounts/status', {}, 'zh')
          const traeSt = (acpSt.body?.sources || []).find((x) => x.id === 'trae')
          const acpClr = await cNp.handle('POST', '/original-accounts/trae/acp-config', { clear: true }, 'zh')
          const acpSt2 = await cNp.handle('GET', '/original-accounts/status', {}, 'zh')
          const traeSt2 = (acpSt2.body?.sources || []).find((x) => x.id === 'trae')
          const idx170 = readFileSync(join(process.cwd(), 'index.js'), 'utf8')
          t('v1.17.0: 手动思考强度映射生效、积分剥离 dsh-model- 前缀、Codex 页签置于诊断前、界面 ACP 路径校验与启用',
            rmSave.status === 200 &&
            JSON.stringify(rmSave.body?.codexReasoningMap) === JSON.stringify({ xhigh: 'medium', low: 'off' }) &&
            rRmMed.status === 200 && rRmMed.headers.get('x-dmp-reasoning-effort') === 'medium' &&
            rRmOff.status === 200 && rRmOff.headers.get('x-dmp-reasoning-effort') === null &&
            crRes.status === 200 && crRes.body?.provider === 'codearts' && crRes.body?.line?.amount === 1234.5 &&
            codexIdx > 0 && diagIdx > codexIdx && cl165.includes('function CodexTab') &&
            cl165.includes("POST', '/codex/reasoning-map'") &&
            idx170.includes("'^/codex/reasoning-map$'") &&
            idx170.includes("'^/original-accounts/(trae|qoder)/(acp-config|acp-detect|acp-install|acp-uninstall)$'") &&
            acpBad.status === 400 && acpGood.status === 200 && traeSt?.configured === true && traeSt?.fromEnv === false &&
            acpClr.status === 200 && traeSt2?.configured === false,
            JSON.stringify({ rm: rmSave.body, med: rRmMed.headers.get('x-dmp-reasoning-effort'), off: rRmOff.headers.get('x-dmp-reasoning-effort'), cr: crRes.body, codexIdx, diagIdx, acpBad: acpBad.status, acpGood: acpGood.status, traeSt, traeSt2 }))

          // 20) v1.17.1: 倍率归一化、Codex 下拉 billingDisplay / providerLabel / providerKind 与已标倍率优先排序
          cNp.cacheChannelCredit('codearts', {
            models: [
              { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxOutputTokens: 66000, creditDisplay: 'x0.79 credits', creditMultiplier: 0.79, multimodal: true, reasoning: true },
              { id: 'glm-unrated', name: 'GLM-Unrated', contextWindow: 200000 },
            ],
          })
          const cfg171Path = join(gwHome, 'config.json')
          const cfg171 = JSON.parse(readFileSync(cfg171Path, 'utf8'))
          const prevCaModels = cfg171.dshModels?.codearts || []
          cfg171.dshModels = { ...(cfg171.dshModels || {}), codearts: [...prevCaModels, 'codearts/glm-unrated'] }
          writeFileSync(cfg171Path, JSON.stringify(cfg171, null, 2))
          const cx171 = await cNp.handle('GET', '/codex/status', {}, 'zh')
          const cxDs171 = (cx171.body?.models || []).find((m) => m.id === 'dashscope/qwen4-max')
          const cxCaRated171 = (cx171.body?.models || []).find((m) => m.id === 'codearts/glm-5.3')
          const cxCaUnrated171 = (cx171.body?.models || []).find((m) => m.id === 'codearts/glm-unrated')
          cfg171.dshModels.codearts = prevCaModels
          writeFileSync(cfg171Path, JSON.stringify(cfg171, null, 2))
          t('v1.17.1: 倍率归一化、Codex 透出 providerLabel/providerKind/billingDisplay 及前端已标倍率优先排序',
            formatModelRate({ creditDisplay: 'x0.97' }) === '0.97x' &&
            formatModelRate({ creditDisplay: 'x0.00' }) === '0x' &&
            formatModelRate({ creditDisplay: 'x1.33 credits' }) === '1.33x' &&
            formatModelRate({ creditDisplay: '0.08x~0.18x' }) === '0.08x~0.18x' &&
            cxDs171?.providerKind === 'apikey' &&
            cxDs171?.providerLabel === '阿里云百炼' &&
            cxDs171?.billingDisplay === '按量计费' &&
            cxCaRated171?.providerKind === 'channel' &&
            cxCaRated171?.creditDisplay === '0.79x' &&
            !cxCaRated171?.billingDisplay &&
            cxCaUnrated171?.providerKind === 'channel' &&
            cxCaUnrated171?.billingDisplay === '未标倍率' &&
            cl165.includes('billingDisplay') &&
            cl165.includes('providerLabel') &&
            cl165.includes('[...rated, ...unrated]'),
            JSON.stringify({ r97: formatModelRate({ creditDisplay: 'x0.97' }), r0: formatModelRate({ creditDisplay: 'x0.00' }), r133: formatModelRate({ creditDisplay: 'x1.33 credits' }), rRange: formatModelRate({ creditDisplay: '0.08x~0.18x' }), cxDs171, cxCaRated171, cxCaUnrated171 }))

          // 21) v1.17.2: CodeArts 并发限流、断开清理 (res.on('close'))、TM.00001041 自动重试与 429 映射
          const gwCaHome = mkdtempSync(join(tmpdir(), 'dmp-v172-hw-'))
          const gwCaDsh = mkdtempSync(join(tmpdir(), 'dmp-v172-hwdsh-'))
          let hwMode = 'conc'
          let hwInFlight = 0
          let hwMaxInFlight = 0
          let hwAttempts = 0
          let hwAbortDetectedAt = 0
          let hwHoldRes = null
          let hwLastBody = null
          const hwSessionIds = new Set()
          const hwSrv = httpMod.createServer(async (req, res) => {
            const hwChunks = []
            await new Promise((resolve) => { req.on('data', (c) => hwChunks.push(c)); req.on('end', resolve) })
            try { hwLastBody = JSON.parse(Buffer.concat(hwChunks).toString('utf8')) } catch { hwLastBody = null }
            hwAttempts++
            if (req.headers['user-session-id']) hwSessionIds.add(String(req.headers['user-session-id']))
            if (hwMode === 'conc') {
              hwInFlight++
              if (hwInFlight > hwMaxInFlight) hwMaxInFlight = hwInFlight
              res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
              res.write('data: {"id":"hw-c","object":"chat.completion.chunk","model":"glm-5.3","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"}}]}\n\n')
              setTimeout(() => {
                if (!res.writableEnded) {
                  res.write('data: {"id":"hw-c","object":"chat.completion.chunk","model":"glm-5.3","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
                  res.write('data: [DONE]\n\n')
                  res.end()
                }
                hwInFlight = Math.max(0, hwInFlight - 1)
              }, 80)
              return
            }
            if (hwMode === 'abort') {
              hwHoldRes = res
              res.on('close', () => {
                if (!res.writableFinished && !hwAbortDetectedAt) hwAbortDetectedAt = Date.now()
              })
              res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
              res.write('data: {"id":"hw-a","object":"chat.completion.chunk","model":"glm-5.3","choices":[{"index":0,"delta":{"role":"assistant","content":"start"}}]}\n\n')
              return
            }
            if (hwMode === 'retry-ok' && hwAttempts <= 2) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ error_code: 'TM.00001041', error_msg: '并发会话数已达上限(3个)，请关闭部分会话后重试。' }))
              return
            }
            if (hwMode === 'retry-fail') {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ error_code: 'TM.00001041', error_msg: '并发会话数已达上限(3个)，请关闭部分会话后重试。' }))
              return
            }
            if (hwMode === 'sse-error') {
              res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
              res.end('data:{"text":"[DONE]","error_code":"InferHub.001001044.400","error_msg":"Message role cannot empty"}\n\n')
              return
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
            res.write('data: {"id":"hw-ok","object":"chat.completion.chunk","model":"glm-5.3","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"}}]}\n\n')
            res.write('data: {"id":"hw-ok","object":"chat.completion.chunk","model":"glm-5.3","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n')
            res.write('data: [DONE]\n\n')
            res.end()
          })
          await new Promise((r) => hwSrv.listen(0, '127.0.0.1', r))
          const hwPort = hwSrv.address().port
          writeFileSync(join(gwCaHome, 'secrets.json'), JSON.stringify({ gatewayKey: 'dmp-v172-test-key-0123456789' }))
          writeFileSync(join(gwCaHome, 'channel-auth-methods.json'), JSON.stringify({
            channels: { codearts: { active: 'primary', primary: { accessKeyId: 'test-ak', secretAccessKey: 'test-sk' } } },
          }))
          writeFileSync(join(gwCaHome, 'config.json'), JSON.stringify({
            dshModels: { codearts: ['codearts/glm-5.3'] },
          }))
          const gwCa = createLocalGateway({
            modelHome: gwCaHome,
            dshHome: gwCaDsh,
            port: 0,
            applyEnv: false,
            codeartsBaseUrl: `http://127.0.0.1:${hwPort}/api/v2`,
            codeartsMaxConcurrent: 2,
            huaweiRetryDelaysMs: [40, 80],
          })
          try {
            const stCa = await gwCa.start()
            const caBase = `http://127.0.0.1:${stCa.port}`
            const caHeaders = { Authorization: 'Bearer dmp-v172-test-key-0123456789', 'Content-Type': 'application/json' }

            // (a) 4 并发流式请求 -> 上游最大并发 <= 2，全部 200 且含 [DONE]
            hwMode = 'conc'; hwInFlight = 0; hwMaxInFlight = 0; hwAttempts = 0
            const concResults = await Promise.all([1, 2, 3, 4].map(async () => {
              const r = await fetch(`${caBase}/v1/chat/completions`, {
                method: 'POST', headers: caHeaders,
                body: JSON.stringify({ model: 'codearts/glm-5.3', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
              })
              return { status: r.status, text: await r.text() }
            }))
            const concOk = hwMaxInFlight <= 2 && hwMaxInFlight >= 1 && concResults.every((x) => x.status === 200 && x.text.includes('[DONE]'))

            // (b) 客户端中途断开 -> 上游 res.on('close') 在 500ms 内触发，且不阻塞后续请求
            hwMode = 'abort'; hwAbortDetectedAt = 0; hwHoldRes = null
            const abCtrl = new AbortController()
            const tAbStart = Date.now()
            try {
              const rAb = await fetch(`${caBase}/v1/chat/completions`, {
                method: 'POST', headers: caHeaders, signal: abCtrl.signal,
                body: JSON.stringify({ model: 'codearts/glm-5.3', stream: true, messages: [{ role: 'user', content: 'wait' }] }),
              })
              const rd = rAb.body.getReader()
              await rd.read()
              abCtrl.abort()
            } catch { /* expected abort */ }
            const abDeadline = Date.now() + 500
            while (!hwAbortDetectedAt && Date.now() < abDeadline) {
              await new Promise((r) => setTimeout(r, 15))
            }
            const abortElapsed = hwAbortDetectedAt ? (hwAbortDetectedAt - tAbStart) : -1
            if (hwHoldRes && !hwHoldRes.writableEnded) { try { hwHoldRes.end() } catch {} }

            // (c) TM.00001041 前 2 次失败第 3 次成功（chat/completions 与 responses）
            hwMode = 'retry-ok'; hwAttempts = 0
            const rRetryChat = await fetch(`${caBase}/v1/chat/completions`, {
              method: 'POST', headers: caHeaders,
              body: JSON.stringify({ model: 'codearts/glm-5.3', stream: true, messages: [{ role: 'user', content: 'retry' }] }),
            })
            const retryChatText = await rRetryChat.text()
            const retryChatAttempts = hwAttempts

            hwMode = 'retry-ok'; hwAttempts = 0
            const rRetryResp = await fetch(`${caBase}/v1/responses`, {
              method: 'POST', headers: caHeaders,
              body: JSON.stringify({ model: 'codearts/glm-5.3', input: 'retry', stream: true }),
            })
            const retryRespText = await rRetryResp.text()
            const retryRespAttempts = hwAttempts

            // (d) TM.00001041 重试耗尽 -> 返回 429 rate_limit_error
            hwMode = 'retry-fail'; hwAttempts = 0
            const rExhaust = await fetch(`${caBase}/v1/chat/completions`, {
              method: 'POST', headers: caHeaders,
              body: JSON.stringify({ model: 'codearts/glm-5.3', stream: true, messages: [{ role: 'user', content: 'full' }] }),
            })
            const exhaustJson = await rExhaust.json().catch(() => ({}))

            t('v1.17.2: CodeArts 并发上限<=2、客户端断开及时释放上游、TM.00001041 重试恢复与耗尽转 429',
              concOk &&
              hwAbortDetectedAt > 0 && abortElapsed >= 0 && abortElapsed < 500 &&
              rRetryChat.status === 200 && retryChatText.includes('[DONE]') && retryChatAttempts === 3 &&
              rRetryResp.status === 200 && retryRespText.includes('response.completed') && retryRespAttempts === 3 &&
              rExhaust.status === 429 && exhaustJson?.error?.code === 'TM.00001041' && exhaustJson?.error?.type === 'rate_limit_error',
              JSON.stringify({ concOk, hwMaxInFlight, abortElapsed, retryChatStatus: rRetryChat.status, retryChatAttempts, retryRespStatus: rRetryResp.status, retryRespAttempts, exhaustStatus: rExhaust.status, exhaustJson }))

            const hwSidList = [...hwSessionIds]
            t('v1.17.3: CodeArts 全部请求复用同一稳定 user-session-id (UUID v4)',
              hwSidList.length === 1 && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/.test(hwSidList[0]),
              JSON.stringify({ hwSidList }))

            // (e) v1.17.4: role=developer 自动改写为 system；假 200 SSE 错误帧转为真实 HTTP 400 JSON
            hwMode = 'ok'; hwLastBody = null
            const rDev = await fetch(`${caBase}/v1/chat/completions`, {
              method: 'POST', headers: caHeaders,
              body: JSON.stringify({ model: 'codearts/glm-5.3', stream: true, messages: [{ role: 'developer', content: 'sys' }, { role: 'user', content: 'hi' }] }),
            })
            const devText = await rDev.text()
            const devRoleSent = hwLastBody?.messages?.[0]?.role

            hwMode = 'sse-error'
            const rSseErrChat = await fetch(`${caBase}/v1/chat/completions`, {
              method: 'POST', headers: caHeaders,
              body: JSON.stringify({ model: 'codearts/glm-5.3', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
            })
            const sseErrChatJson = await rSseErrChat.json().catch(() => ({}))

            hwMode = 'sse-error'
            const rSseErrResp = await fetch(`${caBase}/v1/responses`, {
              method: 'POST', headers: caHeaders,
              body: JSON.stringify({ model: 'codearts/glm-5.3', input: 'hi', stream: true }),
            })
            const sseErrRespJson = await rSseErrResp.json().catch(() => ({}))

            t('v1.17.4: CodeArts 改写 developer→system 并拦截假 200 InferHub SSE 错误帧转为 HTTP 400',
              rDev.status === 200 && devText.includes('[DONE]') && devRoleSent === 'system' &&
              rSseErrChat.status === 400 && sseErrChatJson?.error?.code === 'InferHub.001001044.400' && sseErrChatJson?.error?.message === 'Message role cannot empty' &&
              rSseErrResp.status === 400 && sseErrRespJson?.error?.code === 'InferHub.001001044.400' && sseErrRespJson?.error?.message === 'Message role cannot empty',
              JSON.stringify({ devStatus: rDev.status, devRoleSent, chatStatus: rSseErrChat.status, sseErrChatJson, respStatus: rSseErrResp.status, sseErrRespJson }))

            // (f) v1.17.6: CodeArts max_tokens 钳制为 65536、剔除无效 0/top_p=0、单元素 stop 数组转字符串，且 cordis.patch.yml 写入 maxTokens
            hwMode = 'ok'; hwLastBody = null
            const rClamp = await fetch(`${caBase}/v1/chat/completions`, {
              method: 'POST', headers: caHeaders,
              body: JSON.stringify({ model: 'codearts/glm-5.3', stream: true, max_tokens: 262144, max_completion_tokens: 0, top_p: 0, stop: ['END'], messages: [{ role: 'user', content: 'hi' }] }),
            })
            const clampText = await rClamp.text()
            const clampBody = hwLastBody
            hwMode = 'ok'; hwLastBody = null
            const rKeepSmall = await fetch(`${caBase}/v1/chat/completions`, {
              method: 'POST', headers: caHeaders,
              body: JSON.stringify({ model: 'codearts/glm-5.3', stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
            })
            await rKeepSmall.text()
            const smallMaxTok = hwLastBody?.max_tokens
            t('v1.17.6: CodeArts max_tokens 钳制<=65536、保留合法小值、剔除 0/top_p=0、单元素 stop 转字符串且同步 maxTokens',
              rClamp.status === 200 && clampText.includes('[DONE]') &&
              clampBody?.max_tokens === 65536 &&
              clampBody?.max_completion_tokens === undefined &&
              clampBody?.top_p === undefined &&
              clampBody?.stop === 'END' &&
              smallMaxTok === 16 &&
              patchDef.includes('maxTokens: 66000'),
              JSON.stringify({ clampStatus: rClamp.status, clampBody, smallMaxTok, patchDefHasMaxTok: patchDef.includes('maxTokens: 66000') }))

            const pkgVer172 = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')).version
            const cl172 = readFileSync(join(process.cwd(), 'client.js'), 'utf8')
            const uiVerMatch172 = /const\s+PLUGIN_VERSION\s*=\s*'([^']+)'/.exec(cl172)
            t('v1.17.2: client.js PLUGIN_VERSION 与 package.json 一致且区分前后端版本新旧提示',
              !!uiVerMatch172 && uiVerMatch172[1] === pkgVer172 && cl172.includes('Ctrl+Shift+R 强制刷新页面'),
              JSON.stringify({ pkgVer172, uiVer: uiVerMatch172?.[1] }))

            // 22) v1.17.5: WorkBuddy 国际站独立注册（workbuddy-global），严格隔离双区模型、端点、元数据与积分
            const { loadChannelEntries } = await import('../core/local-gateway.js')
            const wbSplitHome = mkdtempSync(join(tmpdir(), 'dmp-v175-wb-'))
            const wbSplitDsh = mkdtempSync(join(tmpdir(), 'dmp-v175-wbdsh-'))
            try {
              mkdirSync(join(wbSplitDsh, 'workbuddy-vault', 'cn'), { recursive: true })
              mkdirSync(join(wbSplitDsh, 'workbuddy-vault', 'global'), { recursive: true })
              mkdirSync(join(wbSplitDsh, 'storages', 'session_projcache', 'sessions'), { recursive: true })
              writeFileSync(join(wbSplitDsh, 'workbuddy-vault', 'cn', 'cn1.json'), JSON.stringify({
                auth: { accessToken: 'wb-cn-tok', domain: 'www.codebuddy.cn' }, account: { uid: 'cn1', nickname: 'cn-acc' },
              }))
              writeFileSync(join(wbSplitDsh, 'workbuddy-vault', 'global', 'gl1.json'), JSON.stringify({
                auth: { accessToken: 'wb-gl-tok', domain: 'www.workbuddy.ai' }, account: { uid: 'gl1', nickname: 'gl-acc' },
              }))
              writeFileSync(join(wbSplitDsh, 'storages', 'session_projcache', 'sessions', 'session-wb-gl.json'), JSON.stringify({
                record: { rows: { modelSelection: { val: { pending: { provider: 'dsh-model-workbuddy-global', model: 'workbuddy-global/gpt-6-luna' } } } } },
              }))
              writeFileSync(join(wbSplitHome, 'config.json'), JSON.stringify({
                dshModels: { workbuddy: ['workbuddy/hy3', 'workbuddy/gpt-6-luna'] },
              }))
              const cWb = createLocalControl({ modelHome: wbSplitHome, dshHome: wbSplitDsh, lang: 'zh' })
              cWb.cacheChannelCredit('workbuddy', [
                { region: 'cn', data: { credits: { remain: 100 }, accountName: 'cn-acc', models: [{ id: 'hy3', name: 'Hy3', contextWindow: 192000 }] } },
                { region: 'global', data: { credits: { remain: 888 }, accountName: 'gl-acc', models: [{ id: 'gpt-6-luna', name: 'GPT-6-Luna', contextWindow: 1000000, creditDisplay: 'x0.07', creditMultiplier: 0.07 }] } },
              ])
              const wbDeadline = Date.now() + 2000
              while (Date.now() < wbDeadline) {
                if (existsSync(join(wbSplitHome, 'channel-models-cache.json')) && existsSync(join(wbSplitHome, 'channel-models-meta.json'))) {
                  const cm = JSON.parse(readFileSync(join(wbSplitHome, 'channel-models-cache.json'), 'utf8'))
                  const mm = JSON.parse(readFileSync(join(wbSplitHome, 'channel-models-meta.json'), 'utf8'))
                  if (cm['workbuddy-cn'] && cm['workbuddy-global'] && mm['workbuddy-global']) break
                }
                await new Promise((r) => setTimeout(r, 20))
              }
              const wbCache175 = JSON.parse(readFileSync(join(wbSplitHome, 'channel-models-cache.json'), 'utf8'))
              const wbMeta175 = JSON.parse(readFileSync(join(wbSplitHome, 'channel-models-meta.json'), 'utf8'))
              const wbEnts175 = loadChannelEntries(wbSplitHome, wbSplitDsh)
              const wbCnEnt = wbEnts175.find((e) => e.name === 'workbuddy')
              const wbGlEnt = wbEnts175.find((e) => e.name === 'workbuddy-global')
              const wbCx175 = await cWb.handle('GET', '/codex/status', {}, 'zh')
              const wbCxCn = (wbCx175.body?.models || []).find((m) => m.id === 'workbuddy/hy3')
              const wbCxGl = (wbCx175.body?.models || []).find((m) => m.id === 'workbuddy-global/gpt-6-luna')
              const wbCrGl = await cWb.handle('GET', '/credit/current?session=wb-gl', {}, 'zh')
              t('v1.17.5: WorkBuddy 国内/国际独立拆分注册、双区缓存隔离、Codex 中文标签与国际站独立积分读取',
                Array.isArray(wbCache175['workbuddy-cn']) && wbCache175['workbuddy-cn'].includes('hy3') &&
                Array.isArray(wbCache175['workbuddy-global']) && wbCache175['workbuddy-global'].includes('gpt-6-luna') &&
                !!wbMeta175['workbuddy-global']?.['gpt-6-luna'] &&
                wbCnEnt?.baseUrl === 'https://www.codebuddy.cn/v2' && wbCnEnt.models.length === 1 && wbCnEnt.models[0].raw === 'hy3' &&
                wbGlEnt?.baseUrl === 'https://www.workbuddy.ai/v2' && wbGlEnt.models.length === 1 && wbGlEnt.models[0].raw === 'gpt-6-luna' && wbGlEnt.models[0].creditDisplay === '0.07x' &&
                wbCxCn?.providerLabel === 'WorkBuddy 国内站' &&
                wbCxGl?.providerLabel === 'WorkBuddy 国际站' && wbCxGl?.creditDisplay === '0.07x' &&
                wbCrGl.status === 200 && wbCrGl.body?.line?.amount === 888 && wbCrGl.body?.account === 'gl-acc',
                JSON.stringify({ wbCache175, wbCnEnt, wbGlEnt, wbCxCn, wbCxGl, wbCrGl: wbCrGl.body }))

              // 23) v1.17.7: DSH 对话框模型选择器区分 [国内] / [国际] 且国内分组在前、WorkBuddy 双区模型名区分国内/国际
              const { syncToDsh } = await import('../core/dsh-sync.js')
              mkdirSync(join(wbSplitDsh, 'profiles', 'desktop'), { recursive: true })
              writeFileSync(join(wbSplitDsh, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers: {}\n')
              const extra177 = [
                { id: 'openrouter', label: 'OpenRouter', models: [{ id: 'openrouter/demo', name: 'OpenRouter · demo' }] },
                { id: 'dashscope', label: 'dashscope', models: [{ id: 'dashscope/qwen4-max', name: '阿里云百炼 · qwen4-max' }] },
                { id: wbCnEnt.name, label: wbCnEnt.label, models: wbCnEnt.models.map((m) => ({ id: m.alias, name: m.displayName })) },
                { id: wbGlEnt.name, label: wbGlEnt.label, models: wbGlEnt.models.map((m) => ({ id: m.alias, name: m.displayName })) },
              ]
              await syncToDsh({ dshHome: wbSplitDsh, engineText: '', extraProviders: extra177, apply: true, reconcile: true })
              const patch177 = readFileSync(join(wbSplitDsh, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
              const idxDs = patch177.indexOf('displayName: "[国内] 阿里云百炼"')
              const idxWbCn = patch177.indexOf('displayName: "[国内] WorkBuddy 国内站"')
              const idxOr = patch177.indexOf('displayName: "[国际] OpenRouter"')
              const idxWbGl = patch177.indexOf('displayName: "[国际] WorkBuddy 国际站"')
              t('v1.17.7: DSH 模型选择器标注 [国内]/[国际]、国内排在国际前且 WorkBuddy 双区模型名带国内/国际标识',
                idxDs > 0 && idxWbCn > 0 && idxOr > 0 && idxWbGl > 0 &&
                Math.max(idxDs, idxWbCn) < Math.min(idxOr, idxWbGl) &&
                patch177.includes('name: "WorkBuddy 国内 · hy3"') &&
                patch177.includes('name: "WorkBuddy 国际 · gpt-6-luna · 0.07x"'),
                JSON.stringify({ idxDs, idxWbCn, idxOr, idxWbGl, patch177 }))
            } finally {
              rmSync(wbSplitHome, { recursive: true, force: true })
              rmSync(wbSplitDsh, { recursive: true, force: true })
            }
          } finally {
            await gwCa.stop().catch(() => {})
            hwSrv.close()
            rmSync(gwCaHome, { recursive: true, force: true })
            rmSync(gwCaDsh, { recursive: true, force: true })
          }
        } finally {
          rejSrv.close()
        }
      } finally {
        rmSync(cxHome, { recursive: true, force: true })
      }
    } finally {
      await gw.stop().catch(() => {})
      upSrv.close()
      if (origEnvKey === undefined) delete process.env.DSH_MODEL_API_KEY
      else process.env.DSH_MODEL_API_KEY = origEnvKey
      rmSync(gwHome, { recursive: true, force: true })
      rmSync(gwDsh, { recursive: true, force: true })
    }
  } finally {
    rmSync(sHome, { recursive: true, force: true })
    rmSync(sDsh, { recursive: true, force: true })
  }
} finally {
  rmSync(home, { recursive: true, force: true })
  rmSync(dsh, { recursive: true, force: true })
}
const cliWideSrc = readFileSync(join(process.cwd(), 'client.js'), 'utf8')
const idxCliSrc = readFileSync(join(process.cwd(), 'index.js'), 'utf8')
t('v1.18.7: 设置窗口自动宽屏、紧凑/宽屏切换与滚动高度增强',
  cliWideSrc.includes('[data-dmp-widen="dialog"]') &&
  cliWideSrc.includes('[data-dmp-widen="content"]') &&
  cliWideSrc.includes('.dmp-root.dmp-wide .dmp-scroll') &&
  cliWideSrc.includes('dmp:wideLayout') &&
  cliWideSrc.includes('紧凑窗口') &&
  cliWideSrc.includes('宽屏窗口'))
t('v1.18.8: Trae ACP 标明会员要求并含一键安装/卸载 CLI 路由与按钮',
  cliWideSrc.includes('官方 CLI 要求会员权益才能发送对话') &&
  cliWideSrc.includes('安装官方 CLI') &&
  cliWideSrc.includes('卸载官方 CLI') &&
  idxCliSrc.includes('acp-install') &&
  idxCliSrc.includes('acp-uninstall'))
t('v1.18.9: DS Bot 宽屏兼容（宽容器跳过扩窗、移除误判启发式、带溢出回滚保护）',
  cliWideSrc.includes('if (rootRect.width >= 760) return') &&
  !cliWideSrc.includes('rect.width - rootRect.width >= 120') &&
  cliWideSrc.includes('afterRoot.right') &&
  cliWideSrc.includes('[data-dmp-widen="content"]{max-width:100% !important;min-width:0 !important}'))

{
  const yInserted = insertProviders('- id: llm-pi-ai\n  config:\n    providers: {}\n', [{
    key: 'dsh-model-codearts',
    id: 'codearts',
    label: '[国内] CodeArts 码道',
    models: [{ id: 'codearts/deepseek-v4.1-flash-1017', name: 'CodeArts · deepseek-v4.1-flash-1017 · 0.18x' }],
  }], 9934)
  const parsed1810 = parseYaml(yInserted)
  const prov1810 = parsed1810?.[0]?.config?.providers?.['dsh-model-codearts']
  const eff1810 = prov1810?.models?.[0]?.reasoningEfforts
  const compat1810 = prov1810?.compat
  t('v1.18.10: inferReasoningSupport 与 sync 输出引号 "off" 的 reasoningEfforts 及 compat',
    inferReasoningSupport('codearts/deepseek-v4.1-flash-1017') === true &&
    inferReasoningSupport('trae/account-agent') === false &&
    yInserted.includes('"off": null') &&
    Object.prototype.hasOwnProperty.call(eff1810 || {}, 'off') &&
    !Object.prototype.hasOwnProperty.call(eff1810 || {}, 'false') &&
    eff1810?.off === null && eff1810?.low === 'low' && eff1810?.medium === 'medium' && eff1810?.high === 'high' &&
    compat1810?.supportsDeveloperRole === false &&
    compat1810?.supportsStore === false &&
    compat1810?.maxTokensField === 'max_tokens' &&
    compat1810?.requiresReasoningContentOnAssistantMessages === true,
    JSON.stringify({ eff1810, compat1810 }))

  const { createServer } = await import('node:http')
  const { createLocalGateway } = await import('../core/local-gateway.js')
  const seenChatBodies = []
  const reSrv = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    seenChatBodies.push(body)
    if (body.reasoning_effort !== undefined) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error_code: 'InferHub.001001005.400', error_msg: 'The request param is invalid, Please check it' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 're-ok' }, finish_reason: 'stop' }] }))
  })
  await new Promise((r) => reSrv.listen(0, '127.0.0.1', r))
  const rePort = reSrv.address().port
  const reHome = mkdtempSync(join(tmpdir(), 'dmp-v1810-re-'))
  const reDsh = mkdtempSync(join(tmpdir(), 'dmp-v1810-dsh-'))
  let reGw = null
  try {
    writeFileSync(join(reHome, 'secrets.json'), JSON.stringify({
      gatewayKey: 'gw-re-test-key',
      apikeys: { mockre: { key: 'k-re', base: `http://127.0.0.1:${rePort}/v1` } },
    }))
    writeFileSync(join(reHome, 'config.json'), JSON.stringify({ dshModels: { mockre: ['deepseek-v4.1-flash-1017'] } }))
    reGw = createLocalGateway({ modelHome: reHome, dshHome: reDsh, port: 0, applyEnv: false })
    const reSt = await reGw.start()
    const rChat = await fetch(`http://127.0.0.1:${reSt.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer gw-re-test-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mockre/deepseek-v4.1-flash-1017', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] }),
    })
    const jChat = await rChat.json()
    t('v1.18.10: /v1/chat/completions 遇 400 参数非法自动剥离 reasoning_effort 重试并返回 200',
      rChat.status === 200 &&
      jChat?.choices?.[0]?.message?.content === 're-ok' &&
      seenChatBodies.length === 2 &&
      seenChatBodies[0].reasoning_effort === 'high' &&
      seenChatBodies[1].reasoning_effort === undefined,
      JSON.stringify({ status: rChat.status, jChat, seenChatBodies }))
  } finally {
    if (reGw) await reGw.stop().catch(() => {})
    reSrv.close()
    rmSync(reHome, { recursive: true, force: true })
    rmSync(reDsh, { recursive: true, force: true })
  }
}

console.log(`RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
