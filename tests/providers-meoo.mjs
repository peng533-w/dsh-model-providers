// tests/providers-meoo.mjs — 秒悟 Meoo 项目密钥接入离线自测（退出码 0/1）
// 覆盖：.env 解析 / 密钥前缀识别 / 项目目录发现（显式绑定、扫描、隔离）/
//       冻结探测（GET /models：403=冻结、400=可用、401=无效、200=带回动态模型）/
//       WAF 守卫（惩罚页识别、探测缓存、POST 节流、冷却期）/
//       模型展示名 / loadChannelEntries meoo 段（默认 5 模型、disabled、沙箱隔离）
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MEOO_AI_BASE,
  MEOO_COMPAT_PATH,
  MEOO_PROJECT_MODELS,
  discoverMeooProjectEnv,
  isMeooProjectKey,
  isMeooWafPage,
  listMeooProjects,
  meooGuardCheckPost,
  meooGuardMarkPost,
  meooGuardMarkWaf,
  meooGuardReset,
  meooModelDisplayName,
  parseMeooEnv,
  probeMeooProject,
} from '../core/providers/meoo.js'
import { loadChannelEntries } from '../core/local-gateway.js'

let pass = 0
let fail = 0
const t = (name, ok, extra) => {
  if (ok) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra === undefined ? '' : extra) }
}

// ---------------------------------------------------------------------------
// 1) parseMeooEnv
// ---------------------------------------------------------------------------
const envDoc = parseMeooEnv([
  '# meoo cloud pull-env',
  'MEOO_PROJECT_URL_ID=otcxjk0cs8si',
  'MEOO_PROJECT_API_KEY="meoo_project_service_v1.abc123"',
  "OTHER='ignored'",
  '',
  'GARBAGE_LINE',
].join('\n'))
t('parseMeooEnv 取出 URL_ID', envDoc.urlId === 'otcxjk0cs8si')
t('parseMeooEnv 去引号取 KEY', envDoc.apiKey === 'meoo_project_service_v1.abc123')
t('parseMeooEnv 空输入安全', JSON.stringify(parseMeooEnv(null)) === JSON.stringify({ urlId: '', apiKey: '' }))

// ---------------------------------------------------------------------------
// 2) isMeooProjectKey
// ---------------------------------------------------------------------------
t('meoo_project 前缀识别', isMeooProjectKey('meoo_project_service_v1.x'))
t('meoo_ak_ 不是项目密钥', !isMeooProjectKey('meoo_ak_abc'))

// ---------------------------------------------------------------------------
// 3) discoverMeooProjectEnv
// ---------------------------------------------------------------------------
const home = mkdtempSync(join(tmpdir(), 'meoo-home-'))
const projDir = join(home, 'meoo-ai-bridge')
mkdirSync(projDir, { recursive: true })
writeFileSync(join(projDir, '.env'), 'MEOO_PROJECT_URL_ID=p1\nMEOO_PROJECT_API_KEY=meoo_project_service_v1.k1\n')
const plainDir = join(home, 'other-project')
mkdirSync(plainDir, { recursive: true })
writeFileSync(join(plainDir, '.env'), 'MEOO_PROJECT_API_KEY=meoo_project_service_v1.k2\n') // 目录名不匹配 → 扫描不发现
const badDir = join(home, 'meoo-bad')
mkdirSync(badDir, { recursive: true })
writeFileSync(join(badDir, '.env'), 'MEOO_PROJECT_API_KEY=meoo_ak_notproject\n') // 前缀不符 → 跳过

const scanned = discoverMeooProjectEnv({ home })
t('扫描发现 meoo 项目目录', scanned.length === 1 && scanned[0].urlId === 'p1' && scanned[0].apiKey === 'meoo_project_service_v1.k1', JSON.stringify(scanned))

const bound = discoverMeooProjectEnv({ home, projectDir: plainDir, allowScan: false })
t('显式 projectDir 绑定（目录名可不含 meoo）', bound.length === 1 && bound[0].apiKey === 'meoo_project_service_v1.k2')

t('allowScan=false 且无显式绑定 → 空', discoverMeooProjectEnv({ home, allowScan: false }).length === 0)

// 去重：显式绑定与扫描发现同一 key
const dedup = discoverMeooProjectEnv({ home, projectDir: projDir, allowScan: true })
t('同 key 去重', dedup.length === 1)

t('空 home 扫描安全', discoverMeooProjectEnv({ home: join(home, 'nope') }).length === 0)

// ---------------------------------------------------------------------------
// 4) probeMeooProject（mock fetch，不发真实网络请求）
// ---------------------------------------------------------------------------
const mkFetch = (status, body) => async () => ({ status, text: async () => JSON.stringify(body) })
const mkRawFetch = (status, rawText) => async () => ({ status, text: async () => rawText })
const WAF_PAGE = '<html><body><a id="a-link" href="https://bixi.alicdn.com/punish/punish:resource:template:baba:default_35969158.html?qrcode=1">-blocked-</a></body></html>'
meooGuardReset()
const frozenProbe = await probeMeooProject('meoo_project_service_v1.k', { fetchImpl: mkFetch(403, { err: '项目不存在或未处于可用状态' }) })
t('403 → frozen', frozenProbe.frozen === true && frozenProbe.ok === false && /冻结|可用状态/.test(frozenProbe.message) === false || frozenProbe.message.includes('项目不存在或未处于可用状态'))
const okProbe = await probeMeooProject('meoo_project_service_v1.k', { fetchImpl: mkFetch(400, { error: { message: 'messages is required' } }) })
t('400 → 视为可用（项目活跃）', okProbe.ok === true && okProbe.frozen === false)
const badProbe = await probeMeooProject('meoo_project_service_v1.k', { fetchImpl: mkFetch(401, {}) })
t('401 → 无效', badProbe.ok === false && badProbe.invalid === true)
const netProbe = await probeMeooProject('meoo_project_service_v1.k', { fetchImpl: async () => { throw new Error('boom') } })
t('网络错误不判冻结', netProbe.ok === false && netProbe.frozen === false)
const emptyProbe = await probeMeooProject('')
t('空密钥直接无效', emptyProbe.invalid === true)
const dynProbe = await probeMeooProject('meoo_project_service_v1.k', { fetchImpl: mkFetch(200, { models: ['qwen3.8-flash', 'qwen4-max'], defaultModel: 'qwen3.8-flash' }) })
t('200 → ok 且带回动态模型', dynProbe.ok === true && JSON.stringify(dynProbe.models) === JSON.stringify(['qwen3.8-flash', 'qwen4-max']) && dynProbe.defaultModel === 'qwen3.8-flash')

// ---------------------------------------------------------------------------
// 4.4) WAF 守卫：惩罚页识别 / 探测缓存 / POST 节流 / 冷却期
// ---------------------------------------------------------------------------
t('WAF 页识别：bixi 惩罚页', isMeooWafPage(WAF_PAGE) === true)
t('WAF 页识别：a-link 兜底', isMeooWafPage('<a id="a-link" href="https://x/punish">x</a>') === true)
t('WAF 页识别：JSON 误报排除', isMeooWafPage('{"models":["qwen3.8-flash"]}') === false)
t('WAF 页识别：空 body', isMeooWafPage('') === false)

meooGuardReset()
const wafProbe = await probeMeooProject('meoo_project_service_v1.waf', { fetchImpl: mkRawFetch(200, WAF_PAGE) })
t('200 + 惩罚页 → waf:true 不判冻结', wafProbe.waf === true && wafProbe.ok === false && wafProbe.frozen === false, JSON.stringify(wafProbe))
t('惩罚页触发 WAF 冷却', meooGuardCheckPost().ok === false && meooGuardCheckPost().reason === 'waf-cooldown')
const wafAfterCd = meooGuardCheckPost({ now: Date.now() + 6 * 60 * 1000 })
t('冷却期 5 分钟后解除', wafAfterCd.ok === true)

meooGuardReset()
let probeCalls = 0
const cacheFetch = async () => { probeCalls++; return { status: 200, text: async () => JSON.stringify({ models: ['qwen3.8-flash'], defaultModel: 'qwen3.8-flash' }) } }
const cacheKey = 'meoo_project_service_v1.cache'
const c1 = await probeMeooProject(cacheKey, { fetchImpl: cacheFetch })
const c2 = await probeMeooProject(cacheKey, { fetchImpl: cacheFetch })
t('探测缓存：同 key 60s 内只打一次上游', probeCalls === 1, String(probeCalls))
t('探测缓存：结果一致', JSON.stringify(c1.models) === JSON.stringify(c2.models) && c2.ok === true)
const c3 = await probeMeooProject(cacheKey, { fetchImpl: cacheFetch, now: Date.now() + 2 * 60 * 1000 })
t('探测缓存：TTL 过期后重新请求', probeCalls === 2 && c3.ok === true)

meooGuardReset()
meooGuardMarkPost()
const tight = meooGuardCheckPost()
t('POST 节流：间隔内拒绝', tight.ok === false && tight.reason === 'rate-limit')
const spaced = meooGuardCheckPost({ now: Date.now() + 10 * 1000 })
t('POST 节流：间隔后放行', spaced.ok === true)
meooGuardMarkWaf()
const inCd = meooGuardCheckPost({ now: Date.now() + 10 * 1000 })
t('WAF 冷却覆盖节流判断', inCd.ok === false && inCd.reason === 'waf-cooldown')

// ---------------------------------------------------------------------------
// 4.5) meooModelDisplayName
// ---------------------------------------------------------------------------
t('展示名去构建号段', meooModelDisplayName('deepseek-v4.1-flash-1017') === 'DeepSeek V4.1 Flash')
t('展示名保留 MiniMax 大写', meooModelDisplayName('MiniMax-M2.5') === 'MiniMax M2.5')
t('展示名普通模型', meooModelDisplayName('qwen3.8-flash') === 'Qwen3.8 Flash')

// ---------------------------------------------------------------------------
// 5) listMeooProjects（mock execFile，不发真实 CLI 调用）
// ---------------------------------------------------------------------------
const mkExec = (stdout) => (bin, args, opts, cb) => {
  const joined = Array.isArray(args) ? args.join(' ') : String(args)
  t('CLI 参数为 projects list --json', joined.includes('projects list --json'), joined)
  cb(null, stdout)
}
const cliOk = await listMeooProjects({ execFileImpl: mkExec('pre\n{"success":true,"data":{"total":1,"currentProjectUrlId":null,"projects":[{"urlId":"qf715eps07gt","name":"meoo-ai-bridge","status":"active","isDeployed":true,"isCurrent":false}]}}\n') })
t('解析 CLI JSON（容忍前导输出）', !!cliOk && cliOk.projects.length === 1 && cliOk.projects[0].urlId === 'qf715eps07gt' && cliOk.projects[0].status === 'active')
const cliEmpty = await listMeooProjects({ execFileImpl: (b, a, o, cb) => cb(null, '{"success":true,"data":{"total":0,"projects":[]}}') })
t('空项目列表', !!cliEmpty && cliEmpty.projects.length === 0)
const cliBad = await listMeooProjects({ execFileImpl: (b, a, o, cb) => cb(new Error('not found'), '') })
t('CLI 失败 → null', cliBad === null)
const cliGarbage = await listMeooProjects({ execFileImpl: (b, a, o, cb) => cb(null, 'not json at all') })
t('非 JSON 输出 → null', cliGarbage === null)

// ---------------------------------------------------------------------------
// 5) loadChannelEntries meoo 段
// ---------------------------------------------------------------------------
const modelHome = mkdtempSync(join(tmpdir(), 'meoo-model-'))
writeFileSync(join(modelHome, 'config.json'), JSON.stringify({ meoo: { projectDir: projDir, discover: false } }))
const entries1 = loadChannelEntries(modelHome, modelHome, null)
const meooEntry = entries1.find((e) => e.name === 'meoo')
t('meoo 渠道 entry 生成', !!meooEntry)
t('baseUrl 为兼容端点', meooEntry && meooEntry.baseUrl === MEOO_AI_BASE + MEOO_COMPAT_PATH, meooEntry && meooEntry.baseUrl)
t('key 来自项目 .env', meooEntry && meooEntry.key === 'meoo_project_service_v1.k1')
t('默认 5 个模型', meooEntry && JSON.stringify(meooEntry.models.map((m) => m.raw || m.id || m).sort()) === JSON.stringify(MEOO_PROJECT_MODELS.map((m) => m.id).sort()), meooEntry && JSON.stringify(meooEntry.models))
t('isChannel/forceStream 契约', meooEntry && meooEntry.isChannel === true && meooEntry.forceStream === false)

// disabled
writeFileSync(join(modelHome, 'config.json'), JSON.stringify({ disabledSources: ['meoo'], meoo: { projectDir: projDir, discover: false } }))
t('disabledSources 含 meoo → 不生成 entry', !loadChannelEntries(modelHome, modelHome, null).some((e) => e.name === 'meoo'))

// 无任何绑定 → 不生成 entry
const bareHome = mkdtempSync(join(tmpdir(), 'meoo-model2-'))
writeFileSync(join(bareHome, 'config.json'), '{}')
t('无项目密钥 → 不生成 meoo entry', !loadChannelEntries(bareHome, bareHome, null).some((e) => e.name === 'meoo'))

// ---------------------------------------------------------------------------
rmSync(home, { recursive: true, force: true })
rmSync(modelHome, { recursive: true, force: true })
rmSync(bareHome, { recursive: true, force: true })
console.log(`\nproviders-meoo: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
