// tests/token-saver.mjs — 全链路省 Token 套件（6 大社区方法 + 对话提醒 + 3 模块联动 + control/schema/client）回归测试
// 100% 隔离临时目录 + mock，不触碰真实 ~/.dsh 或外网。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

import {
  FACT_MEMO_TOOL,
  REPO_MAP_TOOL,
  analyzeTools,
  auditContextFiles,
  buildRepoMap,
  classifyPromptComplexity,
  compressCliOutput,
  createTokenSaver,
  estimateTokens,
  evaluateCacheBreakEven,
  extractiveCompressText,
  foldOldToolOutputs,
  normalizeTokenSaverConfig,
  pruneToolDefinitions,
} from '../core/token-saver.js'
import { createOrchestrator, EXIT_PLAN_TOOL, normalizeOrchestratorConfig } from '../core/orchestrator.js'
import { createVisionBridge, normalizeVisionBridgeConfig } from '../core/vision-bridge.js'
import { createWebBridge, normalizeWebBridgeConfig } from '../core/web-bridge.js'
import { createLocalControl } from '../core/control.js'

let pass = 0
let fail = 0
async function test (name, fn) {
  try {
    await fn()
    pass += 1
    console.log('ok  ', name)
  } catch (e) {
    fail += 1
    console.error('FAIL', name, '—', e?.stack || e)
  }
}

function makeTempDir (prefix = 'dmp-ts-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeFakeResp ({ status = 200, body = '', headers = {} } = {}) {
  const hdrs = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => hdrs.get(String(k).toLowerCase()) || null },
    text: async () => body,
    json: async () => JSON.parse(body),
    body: null,
  }
}

await test('normalizeTokenSaverConfig 默认值与边界钳位', () => {
  const d = normalizeTokenSaverConfig({})
  assert.equal(d.enabled, true)
  assert.equal(d.chipPosition, 'right')
  assert.equal(d.conciseMode, 'off')
  assert.equal(d.cliCompressMode, 'off')
  assert.equal(d.obsMaskMode, 'off')
  assert.equal(d.obsMaskStrategy, 'block')
  assert.equal(d.obsBlockSize, 4)
  assert.equal(d.cacheGuardEnabled, true)
  assert.equal(d.cacheHitDiscountRatio, 0.1)
  assert.equal(d.cachePaybackTurns, 4)
  assert.equal(d.routeHintEnabled, false)
  assert.equal(d.extractiveCompressEnabled, false)
  assert.equal(d.toolPruneMode, 'off')
  assert.equal(d.enableRepoMapTool, false)
  assert.equal(d.enableFactMemoTool, false)
  assert.equal(d.sessionAlertEnabled, true)
  assert.equal(d.prefixAlertEnabled, true)
  assert.equal(d.alertCooldownMin, 15)

  const c = normalizeTokenSaverConfig({
    enabled: false,
    chipPosition: 'left',
    conciseMode: 'caveman',
    cliCompressMode: 'smart',
    cliCompressThresholdChars: 10,
    obsMaskMode: 'fold-old',
    obsKeepRecentTurns: 99,
    toolPruneMode: 'filter-prefix',
    disabledToolPrefixes: ['mcp__foo__', 'mcp__foo__', '  ', 'mcp__bar__'],
    alertCooldownMin: 0,
    sessionAlertTurnThreshold: 2,
    sessionAlertTokenThreshold: 500,
  })
  assert.equal(c.enabled, false)
  assert.equal(c.chipPosition, 'left')
  assert.equal(c.conciseMode, 'caveman')
  assert.equal(c.cliCompressMode, 'smart')
  assert.equal(c.cliCompressThresholdChars, 600)
  assert.equal(c.obsKeepRecentTurns, 12)
  assert.equal(c.toolPruneMode, 'filter-prefix')
  assert.deepEqual(c.disabledToolPrefixes, ['mcp__foo__', 'mcp__bar__'])
  assert.equal(c.alertCooldownMin, 2)
  assert.equal(c.sessionAlertTurnThreshold, 6)
  assert.equal(c.sessionAlertTokenThreshold, 8000)
})

await test('compressCliOutput 去 ANSI、覆盖进度条、合并重复行、保留报错与路径', () => {
  const shortOut = compressCliOutput('hello\nworld', { thresholdChars: 2500 })
  assert.equal(shortOut.changed, false)
  assert.equal(shortOut.savedChars, 0)

  const lines = [
    '\x1b[32mStarting build...\x1b[0m',
    'progress 10%\rprogress 50%\rprogress 100%',
    ...Array.from({ length: 20 }, () => 'downloading chunk abcdefghijklmnopqrstuvwxyz'),
    ...Array.from({ length: 40 }, (_, i) => `verbose noise line number ${i} padding padding padding padding padding`),
    'TypeError: Cannot read properties of undefined (reading foo)',
    'at src/core/handler.js:42:10',
    ...Array.from({ length: 40 }, (_, i) => `trailing verbose info line ${i} padding padding padding padding`),
    'Tests: 12 passed, 1 failed',
    'exit code 1',
  ]
  const raw = lines.join('\n')
  const res = compressCliOutput(raw, { thresholdChars: 1000 })
  assert.equal(res.changed, true)
  assert.ok(res.savedChars > 500)
  assert.equal(res.text.includes('\x1b['), false)
  assert.ok(res.text.includes('repeated 19 more times'))
  assert.ok(res.text.includes('progress 100%'))
  assert.equal(res.text.includes('progress 10%'), false)
  assert.ok(res.text.includes('TypeError:'))
  assert.ok(res.text.includes('src/core/handler.js:42:10'))
  assert.ok(res.text.includes('exit code 1'))
  assert.ok(res.text.includes('RTK 保留关键行'))
})

await test('extractiveCompressText 按 BM25 保留相关段落/标题/代码块并剔除版权噪音', () => {
  const filler = Array.from({ length: 18 }, (_, i) => `Filler paragraph ${i}: completely unrelated gardening and cooking commentary repeated to expand length substantially.`).join('\n\n')
  const doc = [
    '# Token Optimization Guide',
    filler,
    'Copyright 2026 Example Corp. All rights reserved. Cookie policy and privacy policy disclaimer text here.',
    '```js\nexport function cacheKey(prefix) { return prefix.slice(0, 16) }\n```',
    'Use KV cache prefix stability to avoid cache misses and reduce input token cost by 70%.',
    filler,
  ].join('\n\n')
  const res = extractiveCompressText(doc, 'KV cache prefix token cost', 900)
  assert.equal(res.changed, true)
  assert.ok(res.savedChars > 1000)
  assert.ok(res.text.length <= 950)
  assert.ok(res.text.includes('# Token Optimization Guide'))
  assert.ok(res.text.includes('KV cache prefix stability'))
  assert.ok(res.text.includes('cacheKey'))
  assert.equal(res.text.includes('Cookie policy'), false)
})

await test('foldOldToolOutputs 保留最近 N 轮、折叠旧超长输出且幂等', () => {
  const big = (tag) => `${tag} first header\n` + 'x'.repeat(2400) + `\nerror: ${tag} boom at src/app.js:12`
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'tool', content: big('OLD1') },
    { role: 'tool', content: big('OLD2') },
    { role: 'tool', content: big('REC1') },
    { role: 'tool', content: big('REC2') },
    { role: 'user', content: 'continue' },
  ]
  const r1 = foldOldToolOutputs(msgs, { keepRecentTurns: 2, thresholdChars: 1500 })
  assert.equal(r1.folded, 2)
  assert.ok(r1.savedChars > 3500)
  assert.ok(r1.messages[1].content.startsWith('[已折叠旧工具输出 ·'))
  assert.ok(r1.messages[1].content.includes('OLD1'))
  assert.ok(r1.messages[2].content.startsWith('[已折叠旧工具输出 ·'))
  assert.equal(r1.messages[3].content, msgs[3].content)
  assert.equal(r1.messages[4].content, msgs[4].content)
  assert.equal(msgs[1].content, big('OLD1'), '不得原地修改原数组对象')

  const r2 = foldOldToolOutputs(r1.messages, { keepRecentTurns: 2, thresholdChars: 1500 })
  assert.equal(r2.folded, 0)
  assert.equal(r2.savedChars, 0)
})

await test('analyzeTools 与 pruneToolDefinitions 支持分组统计、安全精简描述与 MCP 前缀过滤', () => {
  const longDesc = 'First clear sentence explaining what this tool does cleanly. ' + 'Additional verbose usage notes and examples. '.repeat(12)
  const tools = [
    { type: 'function', function: { name: 'mcp__github__search', description: longDesc, parameters: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } } } },
    { type: 'function', function: { name: 'mcp__slack__post', description: 'Post message', parameters: { type: 'object', properties: {} } } },
    { type: 'function', function: { name: 'dmp_repo_map', description: 'Map repo', parameters: { type: 'object', properties: {} } } },
  ]
  const stats = analyzeTools(tools)
  assert.equal(stats.count, 3)
  assert.ok(stats.tokensEst > 50)
  assert.ok(stats.topGroups.some((g) => g.group === 'mcp:github'))
  assert.ok(stats.topGroups.some((g) => g.group === 'dsh-model-providers'))

  const stripped = pruneToolDefinitions(tools, { mode: 'safe-strip' })
  assert.equal(stripped.removed, 0)
  assert.ok(stripped.savedChars > 200)
  assert.equal(stripped.tools[0].function.description, 'First clear sentence explaining what this tool does cleanly.')
  assert.deepEqual(stripped.tools[0].function.parameters.required, ['q'])
  assert.equal(tools[0].function.description, longDesc, 'safe-strip 不得修改原工具定义')

  const filtered = pruneToolDefinitions(tools, { mode: 'filter-prefix', disabledPrefixes: ['mcp__slack__'] })
  assert.equal(filtered.removed, 1)
  assert.equal(filtered.tools.length, 2)
  assert.equal(filtered.tools.some((t) => t.function.name === 'mcp__slack__post'), false)
})

await test('buildRepoMap 扫描 JS/Py 符号并跳过 node_modules 和 .git', () => {
  const dir = makeTempDir('dmp-rmap-')
  try {
    mkdirSync(join(dir, 'src'), { recursive: true })
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(dir, '.git'), { recursive: true })
    writeFileSync(join(dir, 'src', 'alpha.js'), 'export async function fetchData() {}\nexport class DataStore {}\n', 'utf8')
    writeFileSync(join(dir, 'src', 'helper.py'), 'def compute_score(x):\n  return x\nclass Scorer:\n  pass\n', 'utf8')
    writeFileSync(join(dir, 'node_modules', 'pkg', 'ignored.js'), 'export function shouldSkip() {}\n', 'utf8')
    writeFileSync(join(dir, '.git', 'ignored.js'), 'export function shouldSkipGit() {}\n', 'utf8')

    const res = buildRepoMap(dir)
    assert.equal(res.ok, true)
    assert.equal(res.files, 2)
    assert.ok(res.symbols >= 4)
    assert.ok(res.map.includes('src/alpha.js: fetchData, DataStore'))
    assert.ok(res.map.includes('src/helper.py: compute_score, Scorer'))
    assert.equal(res.map.includes('shouldSkip'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('auditContextFiles 只读识别臃肿 MEMORY/规则文件', async () => {
  const dshHome = makeTempDir('dmp-dsh-')
  const ws = makeTempDir('dmp-ws-')
  try {
    mkdirSync(join(dshHome, 'memories'), { recursive: true })
    writeFileSync(join(dshHome, 'memories', 'MEMORY.md'), Array.from({ length: 120 }, (_, i) => `- fact ${i}`).join('\n'), 'utf8')
    writeFileSync(join(ws, 'AGENTS.md'), '# Rules\nKeep it concise.\n', 'utf8')

    const audit = await auditContextFiles({ dshHome, workspaceDir: ws })
    assert.equal(audit.ok, true)
    assert.equal(audit.files.length, 2)
    assert.equal(audit.bloatedCount, 1)
    assert.ok(audit.totalTokens > estimateTokens('Keep it concise.'))
    const mem = audit.files.find((f) => f.label === 'memories/MEMORY.md')
    const ag = audit.files.find((f) => f.label === 'workspace/AGENTS.md')
    assert.equal(mem.bloat, true)
    assert.equal(ag.bloat, false)
  } finally {
    rmSync(dshHome, { recursive: true, force: true })
    rmSync(ws, { recursive: true, force: true })
  }
})

await test('factMemo 支持 save/search/delete 与跨实例持久化', async () => {
  const home = makeTempDir('dmp-memo-')
  try {
    const ts1 = createTokenSaver({ modelHome: home })
    const s = await ts1.saveMemo({ key: 'qoder-err', value: 'Qoder 10605 is queue limit not bad key', tags: ['qoder', '429'] })
    assert.equal(s.ok, true)
    assert.equal(s.count, 1)
    const found = await ts1.searchMemo('queue limit')
    assert.equal(found.items.length, 1)
    assert.equal(found.items[0].key, 'qoder-err')

    const ts2 = createTokenSaver({ modelHome: home })
    const listed = await ts2.listMemo()
    assert.equal(listed.items.length, 1)
    assert.equal(listed.items[0].key, 'qoder-err')
    const del = await ts2.deleteMemo('qoder-err')
    assert.equal(del.removed, 1)
    assert.equal(del.count, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('createTokenSaver 提醒冷却节流、综合改写统计、dismiss/reset 与宿主挂载卸载', async () => {
  const home = makeTempDir('dmp-ctrl-')
  try {
    const ts = createTokenSaver({ modelHome: home })
    await ts.updateConfig({
      enabled: false,
      cliCompressMode: 'smart',
    })
    const noop = ts.analyzeAndRewriteChatPayload({ model: 'm1', messages: [{ role: 'tool', content: 'x'.repeat(4000) }] }, { sessionKey: 's1' })
    assert.equal(noop.modified, false)
    assert.equal(noop.alerts.length, 0)

    await ts.updateConfig({
      enabled: true,
      conciseMode: 'concise',
      cliCompressMode: 'smart',
      cliCompressThresholdChars: 800,
      obsMaskMode: 'fold-old',
      obsMaskStrategy: 'sliding',
      obsKeepRecentTurns: 1,
      obsMaskThresholdChars: 800,
      cacheGuardEnabled: false,
      extractiveCompressEnabled: true,
      extractiveMaxChars: 1200,
      toolPruneMode: 'filter-prefix',
      disabledToolPrefixes: ['mcp__noise__'],
      enableRepoMapTool: true,
      enableFactMemoTool: true,
      sessionAlertEnabled: true,
      sessionAlertTurnThreshold: 6,
      prefixAlertEnabled: true,
      alertCooldownMin: 15,
    })

    const noisyLog = Array.from({ length: 60 }, (_, i) => `noise line ${i} padding padding padding padding`).join('\n') + '\nError: failed at src/main.js:9\n'
    const baseMsgs = [
      { role: 'system', content: 'STABLE_SYS_PROMPT' },
      ...Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: `turn ${i}` })),
      { role: 'tool', content: 'OLD_TOOL_START\n' + 'a'.repeat(1800) },
      { role: 'tool', content: noisyLog },
    ]
    const tools = [
      { type: 'function', function: { name: 'mcp__noise__ping', description: 'noise', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'keep_me', description: 'ok', parameters: { type: 'object', properties: {} } } },
    ]
    const r1 = ts.analyzeAndRewriteChatPayload({ model: 'model-a', messages: baseMsgs, tools }, { sessionKey: 'sess-1' })
    assert.equal(r1.modified, true)
    assert.ok(r1.savedChars > 1500)
    assert.equal(r1.payload.messages[0].content, 'STABLE_SYS_PROMPT', '绝不篡改 system 前缀')
    assert.equal(r1.payload.tools.length, 1)
    assert.equal(r1.alerts.filter((a) => a.kind === 'session').length, 1, '达到轮数阈值应提醒一次')

    // 同一冷却期内再次触发长对话与前缀变动（第二次前缀变动不得刷屏）
    const r2 = ts.analyzeAndRewriteChatPayload({ model: 'model-b', messages: baseMsgs, tools }, { sessionKey: 'sess-1' })
    assert.equal(r2.alerts.filter((a) => a.kind === 'session').length, 0, '冷却期内不得重复弹出 session 提醒')
    assert.equal(r2.alerts.filter((a) => a.kind === 'prefix').length, 1, '首次前缀变动应提醒一次')

    const r3 = ts.analyzeAndRewriteChatPayload({ model: 'model-c', messages: baseMsgs, tools }, { sessionKey: 'sess-1' })
    assert.equal(r3.alerts.filter((a) => a.kind === 'prefix').length, 0, '冷却期内不得重复弹出 prefix 提醒')

    const st1 = ts.getStatus()
    assert.equal(st1.alerts.length, 2)
    assert.ok(st1.stats.savedTokensEst > 0)
    assert.equal(st1.stats.toolsRemoved, 3)

    const stDis = ts.dismissAlert(st1.alerts[0].id)
    assert.equal(stDis.alerts.length, 1)
    const stAll = ts.dismissAlert('all')
    assert.equal(stAll.alerts.length, 0)
    const stReset = ts.resetStats()
    assert.equal(stReset.stats.savedCharsTotal, 0)
    assert.equal(stReset.stats.requestsSeen, 0)

    // 宿主挂载与卸载生命周期
    const regTools = new Map()
    let promptSec = null
    let disposedCount = 0
    const fakeCtx = {
      inject: (_deps, fn) => fn({
        tools: {
          register: (def) => {
            regTools.set(def.name, def)
            return () => { regTools.delete(def.name); disposedCount += 1 }
          },
        },
        systemPrompt: {
          section: (def) => {
            promptSec = def
            return () => { promptSec = null; disposedCount += 1 }
          },
        },
        effect: () => {},
      }),
    }
    ts.attachHost(fakeCtx)
    await ts.ensureLoaded()
    assert.ok(promptSec)
    assert.ok(regTools.has(REPO_MAP_TOOL))
    assert.ok(regTools.has(FACT_MEMO_TOOL))
    assert.ok(ts.getStatus().mounted.prompt)
    ts.dispose()
    assert.equal(regTools.size, 0)
    assert.equal(promptSec, null)
    assert.equal(disposedCount, 3)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('真实 @deepseek-ai/dsh-tools assertObjectJsonSchema 校验 dmp_repo_map / dmp_fact_memo / dmp_web_fetch(urls)', async () => {
  const dshToolsPath = 'C:/Users/mumu/.dsh/dsh-browser/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-tools/lib/index.js'
  const mod = await import(pathToFileURL(dshToolsPath).href)
  const assertObj = mod.assertObjectJsonSchema
  assert.equal(typeof assertObj, 'function')

  const home = makeTempDir('dmp-schema-')
  try {
    const ts = createTokenSaver({ modelHome: home })
    const wb = createWebBridge({ modelHome: home })
    const repoTool = ts.buildRepoMapTool()
    const memoTool = ts.buildFactMemoTool()
    const fetchTool = wb.buildFetchTool()

    assert.doesNotThrow(() => assertObj(repoTool.parameters))
    assert.doesNotThrow(() => assertObj(repoTool.output.schema))
    assert.doesNotThrow(() => assertObj(memoTool.parameters))
    assert.doesNotThrow(() => assertObj(memoTool.output.schema))
    assert.doesNotThrow(() => assertObj(fetchTool.parameters))
    assert.doesNotThrow(() => assertObj(fetchTool.output.schema))
    assert.ok(fetchTool.parameters.properties.urls)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('orchestrator 新省流开关（autoTierRouting / compactHandoff / dynamicEffort）生效', async () => {
  const d = normalizeOrchestratorConfig({})
  assert.equal(d.presets[0].autoTierRouting, false)
  assert.equal(d.presets[0].compactHandoff, true)
  assert.equal(d.presets[0].dynamicEffort, false)
  assert.equal(d.presets[0].simpleExecEffort, 'low')

  const home = makeTempDir('dmp-orch-ts-')
  try {
    const selectedEfforts = []
    const orch = createOrchestrator({
      modelHome: home,
      listGatewayModels: async () => [],
      listProviders: async () => [
        { id: 'p-plan', models: [{ id: 'm-plan', efforts: ['low', 'high'] }] },
        { id: 'p-exec', models: [{ id: 'm-exec', efforts: ['low', 'medium', 'high'] }] },
      ],
    })
    await orch.updateConfig({
      enabled: true,
      presets: [{
        id: 'default',
        name: 'Default',
        planner: { provider: 'p-plan', model: 'm-plan', effort: 'high' },
        executor: { provider: 'p-exec', model: 'm-exec', effort: 'high' },
        autoTierRouting: true,
        compactHandoff: true,
        dynamicEffort: true,
        simpleExecEffort: 'low',
      }],
    })
    const stInfo = orch.getStatus()
    assert.equal(stInfo.presets[0].autoTierRouting, true)
    assert.equal(stInfo.presets[0].compactHandoff, true)
    assert.equal(stInfo.presets[0].dynamicEffort, true)

    let registeredExit = null
    const fakeAgent = {
      id: 'ag-1',
      model: {
        provider: 'p-plan',
        model: 'm-plan',
        effort: 'high',
        select: (sel) => { selectedEfforts.push({ ...sel }); fakeAgent.model.provider = sel.provider; fakeAgent.model.model = sel.model; fakeAgent.model.effort = sel.effort },
      },
    }
    orch.attachHost({
      inject: (_deps, fn) => fn({
        llm: {
          listProviders: () => [
            { id: 'p-plan', models: [{ id: 'm-plan', efforts: ['low', 'high'] }] },
            { id: 'p-exec', models: [{ id: 'm-exec', efforts: ['low', 'medium', 'high'] }] },
          ],
          resolveModelInfo: async (_p, m) => ({
            reasoning: {
              efforts: m === 'm-plan'
                ? [{ id: 'low' }, { id: 'high' }]
                : [{ id: 'low' }, { id: 'medium' }, { id: 'high' }],
            },
          }),
        },
        tools: {
          register: (def) => {
            if (def.name === EXIT_PLAN_TOOL) registeredExit = def
            return () => {}
          },
          intercept: () => () => {},
        },
        systemPrompt: { section: () => () => {} },
        on: () => () => {},
        effect: () => {},
      }),
    })
    await orch.setSessionState({ sessionId: 'ag-1', active: true, presetId: 'default' })
    assert.ok(registeredExit)
    const handoff = await registeredExit.execute({ plan: '1. Edit line 10.\n2. Run unit tests.' }, { agent: fakeAgent })
    assert.equal(handoff.ok, true)
    assert.ok(handoff.message.includes('Follow ONLY the distilled plan'))
    assert.equal(selectedEfforts.at(-1)?.reasoningEffort, 'low', '短计划执行阶段应自动降档 reasoningEffort')
    orch.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('vision-bridge ocrFirstHybrid：文字图 0 Token 直出，图表提问回退 VLM', async () => {
  const d = normalizeVisionBridgeConfig({})
  assert.equal(d.ocrFirstHybrid, false)
  assert.equal(d.compressImages, false)
  assert.equal(d.maxImageDim, 1600)
  const c = normalizeVisionBridgeConfig({ maxImageDim: 100, maxImageBytes: 1024, ocrMinChars: 1 })
  assert.equal(c.maxImageDim, 512)
  assert.equal(c.maxImageBytes, 131072)
  assert.equal(c.ocrMinChars, 8)

  const home = makeTempDir('dmp-vb-ts-')
  const origFetch = globalThis.fetch
  try {
    let vlmCalls = 0
    globalThis.fetch = async () => {
      vlmCalls += 1
      return makeFakeResp({
        body: JSON.stringify({ choices: [{ message: { content: 'Bar chart shows upward trend in Q4.' } }] }),
      })
    }
    const vb = createVisionBridge({
      modelHome: home,
      getGatewayTarget: async () => ({ baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k' }),
      execFileImpl: async (_bin, _args, _opts) => ({
        stdout: 'TypeError: cannot read property foo of undefined at index.js:12',
        stderr: '',
      }),
    })
    await vb.updateConfig({
      enabled: true,
      ocrFirstHybrid: true,
      ocrMinChars: 12,
      presets: [{ id: 'default', name: 'Default', primaryFastModel: 'mock/vlm', primaryDeepModel: 'mock/vlm', fallbackModel: '' }],
    })
    const imgUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const rText = await vb.describeImage({ imageUrl: imgUrl, question: '截图里报错文字是什么' })
    assert.equal(rText.ok, true)
    assert.ok(rText.model.startsWith('ocr-hybrid:'))
    assert.equal(vlmCalls, 0)
    assert.equal(vb.getStatus().stats.ocrZeroTokenCalls, 1)

    const rChart = await vb.describeImage({ imageUrl: imgUrl, question: '这张柱状图趋势和颜色是什么', bypassCache: true })
    assert.equal(rChart.ok, true)
    assert.equal(rChart.model, 'mock/vlm')
    assert.equal(vlmCalls, 1)
    vb.dispose()
  } finally {
    globalThis.fetch = origFetch
    rmSync(home, { recursive: true, force: true })
  }
})

await test('web-bridge extractivePrecompress 与 fetchPagesBatch 单次摘要合并多页', async () => {
  const d = normalizeWebBridgeConfig({})
  assert.equal(d.extractivePrecompress, true)
  assert.equal(d.precompressMaxChars, 6000)

  const home = makeTempDir('dmp-wb-ts-')
  try {
    let summaryCalls = 0
    let seenSummaryPrompt = ''
    const longBody = (title) => `<html><head><title>${title}</title></head><body><h1>${title}</h1>` +
      Array.from({ length: 45 }, (_, i) => `<p>Section ${i}: ${title} token saving benchmark data and notes padding padding padding extra filler text to exceed 1400 markdown characters cleanly.</p>`).join('') +
      '</body></html>'

    const wb = createWebBridge({
      modelHome: home,
      getGatewayTarget: async () => ({ baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k' }),
      guardUrl: async (raw) => ({ ok: true, url: new URL(raw) }),
      fetchImpl: async (url, init) => {
        if (String(url).includes('/v1/chat/completions')) {
          summaryCalls += 1
          seenSummaryPrompt = String(init?.body || '')
          return makeFakeResp({
            body: JSON.stringify({ choices: [{ message: { content: 'Combined digest of both pages.' } }] }),
          })
        }
        return makeFakeResp({
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: String(url).includes('page1') ? longBody('PageOne') : longBody('PageTwo'),
        })
      },
      fetchWithTimeout: undefined,
    })
    await wb.updateConfig({
      enabled: true,
      extractivePrecompress: true,
      precompressMaxChars: 1400,
      summaryMode: 'always',
      summaryPrimaryModel: 'mock/cheap',
    })
    const batch = await wb.fetchPagesBatch(
      ['https://one.example/page1', 'https://two.example/page2'],
      { query: 'token saving benchmark' },
    )
    assert.equal(batch.ok, true)
    assert.equal(batch.summarized, true)
    assert.equal(summaryCalls, 1, '两页必须合并为单次摘要模型调用')
    assert.ok(batch.content.includes('批量合并摘要 · 2 页'))
    assert.ok(batch.content.includes('Combined digest'))
    assert.ok(wb.getStatus().stats.precompressedCharsSaved > 0, '单页提取式预压缩应累计节省字符')
    assert.ok(seenSummaryPrompt.length > 0 && seenSummaryPrompt.length < 3500, '发给摘要模型的合并内容应被预压缩到可控长度')
    wb.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('control.js 全套 /token-saver/* 路由联动（含 query workspaceDir 与 memoCount 预加载）', async () => {
  const home = makeTempDir('dmp-ctl-ts-')
  const ws = makeTempDir('dmp-ctl-ws-')
  let ctl
  try {
    writeFileSync(join(ws, 'AGENTS.md'), '# Workspace\n' + 'rule line\n'.repeat(110), 'utf8')
    ctl = createLocalControl({ modelHome: home, dshHome: home, profileDir: home })
    const saved = await ctl.handle('POST', '/token-saver/memo', { key: 'k1', value: 'v1' }, 'zh')
    assert.equal(saved.status, 200)
    assert.equal(saved.body.ok, true)

    const cfg = await ctl.handle('GET', '/token-saver/config', null, 'zh')
    assert.equal(cfg.status, 200)
    assert.equal(cfg.body.memoCount, 1, 'GET /token-saver/config 应立即返回已持久化 memoCount')

    const audit = await ctl.handle('GET', `/token-saver/audit?workspaceDir=${encodeURIComponent(ws)}`, null, 'zh')
    assert.equal(audit.status, 200)
    assert.equal(audit.body.ok, true)
    assert.equal(audit.body.bloatedCount, 1)

    const upd = await ctl.handle('POST', '/token-saver/config', { conciseMode: 'concise', alertCooldownMin: 10 }, 'zh')
    assert.equal(upd.status, 200)
    assert.equal(upd.body.config.conciseMode, 'concise')
    assert.equal(upd.body.config.alertCooldownMin, 10)

    const dis = await ctl.handle('POST', '/token-saver/alert/dismiss', { id: 'all' }, 'zh')
    assert.equal(dis.status, 200)
    const rst = await ctl.handle('POST', '/token-saver/stats/reset', {}, 'zh')
    assert.equal(rst.status, 200)
    assert.equal(rst.body.stats.requestsSeen, 0)
  } finally {
    await ctl?.close?.()
    rmSync(home, { recursive: true, force: true })
    rmSync(ws, { recursive: true, force: true })
  }
})

await test('evaluateCacheBreakEven 精确拦截不划算的缓存改写并放行新尾部/前缀重置/快回本改写', () => {
  // 1) 全新尾部消息：零失效代价
  const h1 = createHash('sha256').update('user\0' + 'x'.repeat(100), 'utf8').digest('hex').slice(0, 16)
  const tail = evaluateCacheBreakEven({
    prevMsgHashes: [{ role: 'user', hash: h1, chars: 100 }],
    candidateMessages: [{ role: 'user', content: 'x'.repeat(100) }, { role: 'tool', content: 'short' }],
  })
  assert.equal(tail.allow, true)
  assert.equal(tail.retroactive, false)
  assert.equal(tail.penaltyTokens, 0)

  // 2) 高命中率长会话（U=100K, S=10K, r=0.1 -> 回本 80 轮 > 4 轮 -> 拦截）
  const keepRest = 'z'.repeat(321428)
  const bigPrev = [
    { role: 'tool', hash: 'old-hash', chars: 35714 },
    { role: 'user', hash: createHash('sha256').update('user\0' + keepRest, 'utf8').digest('hex').slice(0, 16), chars: keepRest.length },
  ]
  const bigCand = [
    { role: 'tool', content: 'folded' },
    { role: 'user', content: keepRest },
  ]
  const blocked = evaluateCacheBreakEven({ prevMsgHashes: bigPrev, candidateMessages: bigCand, discountRatio: 0.1, maxPaybackTurns: 4 })
  assert.equal(blocked.allow, false)
  assert.ok(blocked.penaltyTokens > 0)
  assert.ok(blocked.paybackTurns > 4)

  // 3) 若本轮前缀本来已重置，顺势搭便车折叠（零额外惩罚）
  const piggy = evaluateCacheBreakEven({ prevMsgHashes: bigPrev, candidateMessages: bigCand, discountRatio: 0.1, maxPaybackTurns: 4, cacheAlreadyBroken: true })
  assert.equal(piggy.allow, true)
  assert.equal(piggy.penaltyTokens, 0)
  assert.equal(piggy.reason, 'piggyback-prefix-reset')

  // 4) 收益远大于前缀失效成本时直接放行
  const highGain = evaluateCacheBreakEven({
    prevMsgHashes: [{ role: 'tool', hash: 'old', chars: 50000 }],
    candidateMessages: [{ role: 'tool', content: 'tiny' }],
    discountRatio: 0.1,
    maxPaybackTurns: 4,
  })
  assert.equal(highGain.allow, true)
  assert.equal(highGain.penaltyTokens, 0)
})

await test('分块锚点式 Observation Masking + 多轮零抖动重放 + 缓存盈亏拦截 + CoD 提示词 + 复杂度路由提示', async () => {
  const s = classifyPromptComplexity('帮我把 hello 翻译成英文')
  assert.equal(s.tier, 'simple')
  assert.equal(s.suggestedEffort, 'low')
  const c = classifyPromptComplexity('排查 src/core/a.js:12 和 src/core/b.js:45 的死锁与架构重构方案\n```\nTypeError: boom\n```')
  assert.equal(c.tier, 'complex')
  assert.equal(c.suggestedEffort, 'high')
  const c2 = classifyPromptComplexity('设计多租户安全审计与性能优化全链路方案')
  assert.equal(c2.tier, 'complex')

  assert.equal(normalizeTokenSaverConfig({ conciseMode: 'cod' }).conciseMode, 'cod')
  assert.equal(normalizeTokenSaverConfig({ cacheHitDiscountRatio: 0.001, obsBlockSize: 99, cachePaybackTurns: 0 }).cacheHitDiscountRatio, 0.05)
  assert.equal(normalizeTokenSaverConfig({ obsBlockSize: 99 }).obsBlockSize, 20)
  assert.equal(normalizeTokenSaverConfig({ cachePaybackTurns: 0 }).cachePaybackTurns, 1)

  const home = makeTempDir('dmp-cg-')
  try {
    const ts = createTokenSaver({ modelHome: home })
    await ts.updateConfig({
      enabled: true,
      conciseMode: 'cod',
      cliCompressMode: 'smart',
      cliCompressThresholdChars: 800,
      obsMaskMode: 'fold-old',
      obsMaskStrategy: 'block',
      obsBlockSize: 2,
      obsKeepRecentTurns: 1,
      obsMaskThresholdChars: 800,
      cacheGuardEnabled: true,
      cacheHitDiscountRatio: 0.1,
      cachePaybackTurns: 4,
      routeHintEnabled: true,
      prefixAlertEnabled: true,
    })

    // CoD 静态提示词挂载验证
    let promptSec = null
    ts.attachHost({
      inject: (_d, fn) => fn({
        tools: { register: () => () => {} },
        systemPrompt: { section: (def) => { promptSec = def; return () => { promptSec = null } } },
        effect: () => {},
      }),
    })
    assert.ok(promptSec && promptSec.text().includes('Chain of Draft'))

    const noisyTail = [
      ...Array.from({ length: 25 }, (_, i) => `verbose header line ${i} padding padding padding`),
      'Error: critical failure at src/main.js:42',
      ...Array.from({ length: 25 }, (_, i) => `verbose footer line ${i} padding padding padding`),
    ].join('\n')
    const bigTool = (tag) => `${tag} header\n` + 'z'.repeat(1800)

    // Turn 1: 新尾部工具日志零代价压缩，只有 1 条旧超长输出（未满 obsBlockSize=2 -> 等待）
    const t1Msgs = [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: '翻译 hi' },
      { role: 'tool', content: bigTool('T1') },
      { role: 'tool', content: noisyTail },
    ]
    const r1 = ts.analyzeAndRewriteChatPayload({ model: 'm1', messages: t1Msgs }, { sessionKey: 'cg' })
    assert.equal(r1.modified, true, '新尾部日志应在首次到达时压缩')
    assert.equal(r1.payload.messages[2].content, t1Msgs[2].content, '未满分块阈值不得提前折叠')
    assert.ok(r1.payload.messages[3].content.includes('RTK 保留关键行'))
    assert.equal(ts.getStatus().stats.lastRouteHint.tier, 'simple')
    assert.equal(r1.alerts.filter((a) => a.kind === 'route').length, 1)

    // Turn 2 (cg): 验证首次到达已被 RTK 压缩的消息在下一轮字节级稳定重放
    const r1Replay = ts.analyzeAndRewriteChatPayload({ model: 'm1', messages: [...t1Msgs, { role: 'user', content: 'next' }] }, { sessionKey: 'cg' })
    assert.equal(r1Replay.payload.messages[3].content, r1.payload.messages[3].content, '已压缩工具输出必须字节级稳定重放')

    // 登记一轮带 160K 尾部的会话缓存 (cg3)，再新增一条工具消息以触发 obsBlockSize=2 的追溯折叠 -> 应被缓存保护拦截！
    const t2Next = [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: 'q' },
      { role: 'tool', content: bigTool('OLD_A') },
      { role: 'tool', content: bigTool('OLD_B') },
      { role: 'user', content: 'y'.repeat(160000) },
      { role: 'tool', content: bigTool('LATEST') },
    ]
    ts.analyzeAndRewriteChatPayload({ model: 'm1', messages: t2Next.slice(0, 5) }, { sessionKey: 'cg3' })
    const blocked = ts.analyzeAndRewriteChatPayload({ model: 'm1', messages: t2Next }, { sessionKey: 'cg3' })
    assert.equal(blocked.payload.messages[2].content, t2Next[2].content, '缓存保护必须拦截高代价追溯折叠')
    assert.equal(ts.getStatus().stats.lastCacheDecision.action, 'block')
    assert.ok(ts.getStatus().stats.cacheGuardBlocked >= 1)

    // 若本轮模型切换（前缀已失效），应搭便车一次性完成整块折叠
    const piggy = ts.analyzeAndRewriteChatPayload({ model: 'm2', messages: t2Next }, { sessionKey: 'cg3' })
    assert.ok(piggy.payload.messages[2].content.startsWith('[已折叠旧工具输出 ·'))
    assert.ok(piggy.payload.messages[3].content.startsWith('[已折叠旧工具输出 ·'))
    assert.equal(piggy.payload.messages[5].content, t2Next[5].content)
    assert.equal(ts.getStatus().stats.blocksFolded, 1)

    // 下一轮已锚定条目必须字节级一致重放
    const replay = ts.analyzeAndRewriteChatPayload({ model: 'm2', messages: [...t2Next, { role: 'user', content: 'next' }] }, { sessionKey: 'cg3' })
    assert.equal(replay.payload.messages[2].content, piggy.payload.messages[2].content)
    ts.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('index.js 白名单与 client.js 标签页/三模块开关/省流芯片注册检查', () => {
  const root = join(process.cwd())
  const indexSrc = readFileSync(join(root, 'index.js'), 'utf8')
  for (const r of [
    "'^/token-saver/config$'",
    "'^/token-saver/audit$'",
    "'^/token-saver/memo$'",
    "'^/token-saver/alert/dismiss$'",
    "'^/token-saver/stats/reset$'",
  ]) {
    assert.ok(indexSrc.includes(r), `index.js 缺少路由白名单 ${r}`)
  }

  const uiSrc = readFileSync(join(root, 'client.js'), 'utf8')
  assert.ok(uiSrc.includes("['tokensaver', L('Token节省', 'Token Saver')]"))
  assert.ok(uiSrc.includes("id: 'dsh-model-providers-tokensaver'"))
  assert.ok(uiSrc.includes("id: 'dsh-model-providers-tokensaver-left'"))
  assert.ok(uiSrc.includes('draft.autoTierRouting'))
  assert.ok(uiSrc.includes('draft.compactHandoff'))
  assert.ok(uiSrc.includes('draft.dynamicEffort'))
  assert.ok(uiSrc.includes('engDraft.ocrFirstHybrid'))
  assert.ok(uiSrc.includes('engDraft.compressImages'))
  assert.ok(uiSrc.includes('draft.extractivePrecompress'))

  // 在隔离 VM 中通过 __ModuleLoader__ 加载 client.js 并验证槽位注册成功
  let loaded = null
  const regs = []
  const react = {
    Fragment: 'Fragment',
    Component: class {},
    createElement: (t, p, ...c) => ({ t, p, c }),
    useState: (i) => [typeof i === 'function' ? i() : i, () => {}],
    useCallback: (f) => f,
    useEffect: () => {},
    useMemo: (f) => f(),
    useRef: (i) => ({ current: i }),
  }
  runInNewContext(uiSrc, {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} },
    document: { hidden: false, createElement: () => ({}), head: { appendChild: () => {} }, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    console,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    CustomEvent: class {},
  })
  loaded.factory(() => react).apply({
    slots: {
      inject: (_s, cb) => cb(),
      register: (meta, r) => { regs.push({ meta, r }); return () => {} },
    },
  })
  assert.ok(regs.some((x) => x.meta.id === 'dsh-model-providers-tokensaver'))
  assert.ok(regs.some((x) => x.meta.id === 'dsh-model-providers-tokensaver-left'))
  assert.ok(uiSrc.includes('TokenSaverTab'))
  assert.ok(uiSrc.includes("L('省流', 'Save')"))
  assert.ok(uiSrc.includes("L('CoD 草稿思考', 'CoD Draft')"))
  assert.ok(uiSrc.includes('draft.cacheGuardEnabled'))
  assert.ok(uiSrc.includes('draft.obsMaskStrategy'))
  assert.ok(uiSrc.includes('draft.obsBlockSize'))
  assert.ok(uiSrc.includes('draft.routeHintEnabled'))
  assert.ok(uiSrc.includes("当心「省了字数，反而多花钱」"))
  assert.ok(uiSrc.includes('$0.0118') && uiSrc.includes('$0.0700'))
  for (const k of [
    'cache_guard_off', 'obs_mask_on', 'obs_sliding', 'cli_compress_on', 'extractive_on',
    'tool_prune_on', 'concise_style_on', 'mount_tool_on',
    'orch_auto_tier', 'orch_dynamic_effort', 'vision_ocr_hybrid',
  ]) {
    assert.ok(uiSrc.includes(`${k}:`), `client.js 缺少风险确认文案 ${k}`)
  }
  assert.ok(uiSrc.includes('零缓存反噬'))
  assert.equal(normalizeOrchestratorConfig({}).showChip, true)
  assert.equal(normalizeOrchestratorConfig({ showChip: false }).showChip, false)
  assert.equal(normalizeVisionBridgeConfig({}).showChip, true)
  assert.equal(normalizeVisionBridgeConfig({ showChip: false }).showChip, false)
  assert.equal(normalizeWebBridgeConfig({}).showChip, true)
  assert.equal(normalizeWebBridgeConfig({ showChip: false }).showChip, false)
  assert.equal(normalizeTokenSaverConfig({}).showChip, false)
  assert.equal(normalizeTokenSaverConfig({ showChip: true }).showChip, true)
  assert.equal(normalizeTokenSaverConfig({ showChip: false }).showChip, false)
  assert.ok(uiSrc.includes("对话框底下显示「编排」"))
  assert.ok(uiSrc.includes("对话框底下显示「识图」"))
  assert.ok(uiSrc.includes("对话框底下显示「搜索」"))
  assert.ok(uiSrc.includes("对话框底下显示「省流」"))
  assert.ok(uiSrc.includes('暂未返回积分余额接口'))
})

console.log(`\ntoken-saver summary: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
