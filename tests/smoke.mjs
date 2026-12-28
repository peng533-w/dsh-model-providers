// tests/smoke.mjs — 隔离冒烟测试（阶段二 步骤5）
//
// 目标：在临时 modelHome / dshHome 下验证本轮修复是否落地，严禁触碰线上
// C:\Users\mumu\.dsh\dsh-model 数据。
//   (a) 用 %TEMP%/dmp-test-home-<pid> 作为 modelHome，并在 import 插件模块前设置环境；
//   (b) createChannelAccess 对 8 个渠道 load()，断言不抛 ReferenceError（尤其 ovFor）；
//   (c) buildSources 开关/筛选口径：『已开启』=已开启且已接入；『未接入』=其余未接入项（含已配凭据但停用）；
//   (d) channels.js / client.js / core/*.js / index.js 做 node --check + 模块加载。
//
// 运行：node tests/smoke.mjs > reports/phase2-smoke.log 2>&1

import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import vm from 'node:vm'
import { spawnSync } from 'node:child_process'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = dirname(TEST_DIR)
const WORKSPACE = dirname(PLUGIN_ROOT)
const LOG_PATH = join(WORKSPACE, 'reports', 'phase2-smoke.log')

let pass = 0
const failures = []
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  [PASS] ${name}`) }
  else { failures.push(name + (detail ? ': ' + detail : '')); console.log(`  [FAIL] ${name}${detail ? ' — ' + detail : ''}`) }
}
function section(t) { console.log(`\n== ${t} ==`) }

const TMP_HOME = join(os.tmpdir(), `dmp-test-home-${process.pid}`)
const TMP_DSH = join(TMP_HOME, '_dshhome')
const TMP_PROFILE = join(TMP_HOME, '_profile')
const REAL_MODEL_HOME = join(os.homedir(), '.dsh', 'dsh-model')

function withTimeout(p, ms, label) {
  return Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms: ${label}`)), ms)),
  ])
}

async function main() {
  console.log('dsh-model-providers smoke test')
  console.log('pid=', process.pid)
  console.log('pluginRoot=', PLUGIN_ROOT)
  console.log('tmpHome=', TMP_HOME)

  section('(a) 隔离临时 modelHome')
  ok('modelHome 位于系统临时目录', TMP_HOME.startsWith(os.tmpdir()))
  ok('modelHome 不等于线上 dsh-model', TMP_HOME !== REAL_MODEL_HOME && !TMP_HOME.toLowerCase().includes('dsh-model'))
  // 关键：在 import 插件模块前设置环境，避免任何模块解析到线上数据目录
  process.env.DSH_MODEL_HOME = TMP_HOME
  process.env.DSH_HOME = TMP_DSH
  process.env.DSH_PROFILE_DIR = TMP_PROFILE

  fs.rmSync(TMP_HOME, { recursive: true, force: true })
  fs.mkdirSync(TMP_DSH, { recursive: true })
  fs.mkdirSync(TMP_PROFILE, { recursive: true })
  fs.mkdirSync(join(WORKSPACE, 'reports'), { recursive: true })
  // 造数据：siliconflow=已配 key 且启用；zhipu=已配 key 但停用；openrouter=无 key
  fs.writeFileSync(join(TMP_HOME, 'secrets.json'), JSON.stringify({
    apikeys: {
      siliconflow: { key: 'sk-smoke-siliconflow-0123456789abcdef' },
      zhipu: { key: 'sk-smoke-zhipu-0123456789abcdef' },
    },
  }, null, 2))
  fs.writeFileSync(join(TMP_HOME, 'config.json'), JSON.stringify({ disabledSources: ['zhipu'] }, null, 2))
  fs.writeFileSync(join(TMP_HOME, 'apikey-models.json'), JSON.stringify({}, null, 2))
  ok('临时数据文件已写入', fs.existsSync(join(TMP_HOME, 'secrets.json')))

  section('模块 import（ESM 加载）')
  const channelsUrl = pathToFileURL(join(PLUGIN_ROOT, 'channels.js')).href
  const coreUrl = pathToFileURL(join(PLUGIN_ROOT, 'core', 'index.js')).href
  const indexUrl = pathToFileURL(join(PLUGIN_ROOT, 'index.js')).href

  let channelsMod, coreMod, indexMod
  try { channelsMod = await import(channelsUrl) } catch (e) { ok('import channels.js', false, e.message) }
  ok('channels.js 导出 createChannelAccess', typeof channelsMod?.createChannelAccess === 'function')
  try { coreMod = await import(coreUrl) } catch (e) { ok('import core/index.js', false, e.message) }
  ok('core 导出 createLocalControl', typeof coreMod?.createLocalControl === 'function')
  ok('core 导出 createControlCore', typeof coreMod?.createControlCore === 'function')
  try { indexMod = await import(indexUrl) } catch (e) { ok('import index.js', false, e.message) }
  ok('index.js 导出插件 name/apply', !!indexMod && typeof indexMod.apply === 'function' && typeof indexMod.name === 'string')

  const createChannelAccess = channelsMod.createChannelAccess
  const createLocalControl = coreMod.createLocalControl

  const controlCore = createLocalControl({
    modelHome: TMP_HOME,
    dshHome: TMP_DSH,
    profileDir: TMP_PROFILE,
    bridge: { enabled: false }, // 隔离：禁止真实 bridge 启停/登出/改 Key
  })
  ok('controlCore 实例化成功', !!controlCore && typeof controlCore.getChannelCredential === 'function')
  ok('hostInfo.home 指向临时目录', (await controlCore.hostInfo()).home === TMP_HOME)

  const channelAccess = createChannelAccess({
    dshHome: TMP_DSH,
    profileDir: TMP_PROFILE,
    getChannelCredential: (cid) => controlCore.getChannelCredential(cid),
  })

  section('(b) 8 个渠道 load() 不抛 ReferenceError')
  const CHANNELS = ['trae', 'codearts', 'qoder', 'officeace', 'workbuddy', 'meoo', 'qwenwork', 'xiaohuanxiong']
  for (const id of CHANNELS) {
    let threw = null, res
    try { res = await withTimeout(channelAccess.load(id), 15000, 'load ' + id) } catch (e) { threw = e }
    ok(`load('${id}') 未抛错`, threw === null, threw && (threw.name + ': ' + threw.message))
    ok(`load('${id}') 非 undefined`, res !== undefined, String(res))
    ok(`load('${id}') 不是 ReferenceError(ovFor)`,
      !(threw instanceof ReferenceError) && !(threw && /ovFor is not defined/.test(String(threw.message))),
      threw && threw.message)
  }

  section('(b2) ovFor 注入容错：getChannelCredential 抛错也不外泄')
  const mockAccess = createChannelAccess({
    dshHome: TMP_DSH,
    profileDir: TMP_PROFILE,
    getChannelCredential: async (cid) => {
      if (cid === 'xiaohuanxiong') return { token: 'tk-smoke', activeSlot: 'primary', method: 'slot1' }
      if (cid === 'meoo') throw new Error('mock-boom')
      return null
    },
  })
  {
    let threw = null, r
    try { r = await withTimeout(mockAccess.load('xiaohuanxiong'), 15000, 'mock xhx') } catch (e) { threw = e }
    ok('ovFor 命中时 fallback load 返回 override', threw === null && r && r.override && r.override.token === 'tk-smoke', threw && threw.message)
    ok('ovFor 命中时 activeMethod 透出', r && r.activeMethod === 'slot1')
  }
  {
    let threw = null, r
    try { r = await withTimeout(mockAccess.load('meoo'), 15000, 'mock meoo') } catch (e) { threw = e }
    ok('ovFor 捕获下游异常不外抛', threw === null, threw && threw.message)
    ok('ovFor 异常时 override 为空', r && r.override === null)
  }

  section('(c) buildSources 开关/筛选口径')
  const res = await withTimeout(controlCore.handle('GET', '/sources', undefined, 'zh'), 20000, 'GET /sources')
  ok('GET /sources 返回 200', res && res.status === 200, res && String(res.status))
  const sources = res && Array.isArray(res.body) ? res.body : []
  ok('sources 为非空数组', Array.isArray(sources) && sources.length > 0, 'len=' + sources.length)
  const byId = Object.fromEntries(sources.map((s) => [s.id, s]))

  // 口径不变式：enabled === (loggedIn && configuredEnabled)
  let invariantOk = true
  for (const s of sources) {
    if (s.enabled !== (!!s.loggedIn && !!s.configuredEnabled)) { invariantOk = false; console.log('    invariant break at', s.id, JSON.stringify({ enabled: s.enabled, loggedIn: s.loggedIn, configuredEnabled: s.configuredEnabled })) }
  }
  ok('不变式 enabled = loggedIn && configuredEnabled', invariantOk)

  const opened = sources.filter((s) => s.enabled)
  const notConnected = sources.filter((s) => !s.enabled)
  ok('『已开启』项均为已接入(loggedIn)且已启用', opened.every((s) => s.loggedIn && s.configuredEnabled), 'bad=' + opened.filter((s) => !(s.loggedIn && s.configuredEnabled)).map((s) => s.id).join(','))
  ok('『已开启』∪『未接入』= 全部且互斥', opened.length + notConnected.length === sources.length)
  ok('『已开启』至少 1 项', opened.length >= 1, 'opened=' + opened.map((s) => s.id).join(','))

  const sf = byId['siliconflow']
  ok('已配 key 且启用 → 已开启', !!sf && sf.loggedIn === true && sf.configuredEnabled === true && sf.enabled === true, sf && JSON.stringify({ loggedIn: sf.loggedIn, configuredEnabled: sf.configuredEnabled, enabled: sf.enabled }))
  const zp = byId['zhipu']
  ok('已配凭据但停用 → 未接入(未开启)',
    !!zp && zp.loggedIn === true && zp.configuredEnabled === false && zp.enabled === false,
    zp && JSON.stringify({ loggedIn: zp.loggedIn, configuredEnabled: zp.configuredEnabled, enabled: zp.enabled }))
  ok('停用项被归入『未接入』集合', notConnected.some((s) => s.id === 'zhipu'))
  const or = byId['openrouter']
  ok('无 key → 未接入', !!or && or.loggedIn === false && or.enabled === false, or && JSON.stringify({ loggedIn: or.loggedIn, enabled: or.enabled }))

  section('(d) node --check + 模块/打包加载')
  const checkFiles = [
    'channels.js', 'client.js', 'index.js',
    'core/control.js', 'core/index.js', 'core/store.js', 'core/yaml-lite.js', 'core/catalog-data.js',
  ]
  for (const rel of checkFiles) {
    const abs = join(PLUGIN_ROOT, rel)
    const r = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8' })
    ok(`node --check ${rel}`, r.status === 0, (r.stderr || '').split('\n')[0])
  }
  // client.js 是浏览器 ModuleLoader bundle：用受控 window 注册加载（不执行 React factory）
  {
    const text = fs.readFileSync(join(PLUGIN_ROOT, 'client.js'), 'utf8')
    let captured = null
    const sandbox = { window: { __ModuleLoader__: { load: (o) => { captured = o } } }, console }
    let threw = null
    try { vm.runInNewContext(text, sandbox, { filename: 'client.js', timeout: 5000 }) } catch (e) { threw = e }
    ok('client.js 可被 ModuleLoader 注册加载', threw === null, threw && threw.message)
    ok('client.js bundle id 正确', captured && captured.id === 'dsh-model-providers', captured && captured.id)
    ok('client.js factory 为函数', captured && typeof captured.factory === 'function')
  }

  section('(e) 无守护进程依赖（100% 自包含）')
  {
    const hi = await controlCore.hostInfo()
    ok('hostInfo 不再报告守护进程连接', hi && hi.bridgeConnected === false && hi.port === null, JSON.stringify({ bridgeConnected: hi && hi.bridgeConnected, port: hi && hi.port }))
    const srcFiles = ['core/control.js', 'index.js', 'client.js', 'channels.js']
    const offenders = []
    for (const rel of srcFiles) {
      const text = fs.readFileSync(join(PLUGIN_ROOT, rel), 'utf8')
      if (/127\.0\.0\.1:18317/.test(text)) offenders.push(rel + ':18317')
      if (/fp\('bridge\.json'\)/.test(text)) offenders.push(rel + ':bridge.json-read')
    }
    ok('源码不再读取 bridge.json / 引用 18317 守护进程', offenders.length === 0, offenders.join(','))
  }

  section('(f) 独立登录与签到（不依赖守护进程）')
  {
    const el = await import(new URL('../core/engine-login.js', import.meta.url).href)
    const ids = ['codex', 'claude', 'kimi', 'xai', 'meta', 'antigravity', 'devin']
    const supported = ids.filter((id) => el.supportsEngineLogin(id))
    ok('7 家引擎提供商全部支持直连登录', supported.length === 7, 'supported=' + supported.join(','))
    ok('未支持 id 返回 false', el.supportsEngineLogin('trae') === false)
    ok('设备码模式识别', el.engineLoginMode('codex') === 'device' && el.engineLoginMode('kimi') === 'device' && el.engineLoginMode('xai') === 'device' && el.engineLoginMode('meta') === 'device')
    ok('粘贴回调模式识别', el.engineLoginMode('claude') === 'paste' && el.engineLoginMode('antigravity') === 'paste' && el.engineLoginMode('devin') === 'paste')

    const ckRes = await withTimeout(controlCore.handle('GET', '/checkin', undefined, 'zh'), 20000, 'GET /checkin')
    ok('GET /checkin 返回本地结构', ckRes && ckRes.status === 200 && typeof ckRes.body?.auto === 'boolean' && Array.isArray(ckRes.body?.results), JSON.stringify(ckRes?.body || {}).slice(0, 200))

    const ckRun = await withTimeout(controlCore.handle('POST', '/checkin', {}, 'zh'), 60000, 'POST /checkin')
    const rows = ckRun?.body?.results || []
    ok('POST /checkin 本地执行并落盘', ckRun && ckRun.status === 200 && rows.length >= 5, 'rows=' + rows.length + ' status=' + (ckRun && ckRun.status))
    ok('小浣熊仍为 unsupported、豆包已支持无头浏览器签到', rows.some((r) => r.id === 'xiaohuanxiong' && r.state === 'unsupported') && rows.some((r) => r.id === 'doubao' && r.state !== 'unsupported'))
    const ckSaved = JSON.parse(fs.readFileSync(join(TMP_HOME, 'checkin.json'), 'utf8'))
    ok('checkin.json 已写入日期与结果', typeof ckSaved.date === 'string' && Array.isArray(ckSaved.results) && ckSaved.results.length > 0, ckSaved.date)

    const srcCtrl = fs.readFileSync(join(PLUGIN_ROOT, 'core/control.js'), 'utf8')
    ok('startOAuthLogin 不再要求手工登录', !/manual_login_required/.test(srcCtrl))
    ok('control.js 已引入直连登录模块', /engine-login\.js/.test(srcCtrl))
  }

  section('汇总')
  console.log(`通过断言: ${pass}`)
  console.log(`失败断言: ${failures.length}`)
  if (failures.length) { console.log('失败项:'); for (const f of failures) console.log('  - ' + f) }

  // 结论（务必位于日志末尾）
  console.log('\n=== SMOKE CONCLUSION ===')
  if (failures.length === 0) {
    console.log(`RESULT: PASS  通过 ${pass} / 失败 0`)
    console.log('结论: 通过 — 全部关键断言通过')
    process.exitCode = 0
  } else {
    console.log(`RESULT: FAIL  通过 ${pass} / 失败 ${failures.length}`)
    console.log('结论: 失败 — 存在未通过断言（见上）')
    process.exitCode = 1
  }
  try { fs.rmSync(TMP_HOME, { recursive: true, force: true }) } catch { /* ignore */ }
}

main().catch((e) => {
  console.error('SMOKE FATAL:', e && (e.stack || e.message || e))
  console.log('\n=== SMOKE CONCLUSION ===')
  console.log('RESULT: FAIL  冒烟测试执行异常')
  console.log('结论: 失败 — ' + (e && e.message))
  process.exitCode = 1
})
