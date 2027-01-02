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
  LAZY_CALL_TOOL,
  LAZY_SEARCH_TOOL,
  REPO_MAP_TOOL,
  analyzeTools,
  auditContextFiles,
  buildLazyToolProxy,
  buildLocalExtractiveCheckpoint,
  buildRepoMap,
  classifyPromptComplexity,
  compressCliOutput,
  createLazyToolStreamTranslator,
  createTokenSaver,
  estimateTokens,
  evaluateCacheBreakEven,
  extractiveCompressText,
  foldDeferredHistoryCalls,
  foldOldToolOutputs,
  normalizeTokenSaverConfig,
  pruneToolDefinitions,
  searchDeferredTools,
  slimJsonSchemaNode,
  splitMessagesForCompact,
  translateLazyToolCallsJson,
} from '../core/token-saver.js'
import { createOrchestrator, EXIT_PLAN_TOOL, normalizeOrchestratorConfig } from '../core/orchestrator.js'
import { createVisionBridge, normalizeVisionBridgeConfig } from '../core/vision-bridge.js'
import { createWebBridge, normalizeWebBridgeConfig } from '../core/web-bridge.js'
import { createLocalControl } from '../core/control.js'
import { createLocalGateway } from '../core/local-gateway.js'
import { createServer } from 'node:http'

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
    "'^/token-saver/audit(?:\\\\?[^\\\\s]*)?$'",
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
  assert.ok(uiSrc.includes('生效范围说明：'))
  assert.ok(uiSrc.includes('深度无损瘦身'))
  assert.ok(uiSrc.includes('按需休眠代理'))
  assert.ok(uiSrc.includes('预览并压缩 (Compact)'))
  assert.ok(uiSrc.includes('双模型编排联动'))
  assert.ok(uiSrc.includes('tool_lazy_on:') && uiSrc.includes('compact_auto_on:'))
  assert.ok(indexSrc.includes('/token-saver/compact/preview'))
  assert.ok(indexSrc.includes('/token-saver/compact/run'))
  assert.ok(indexSrc.includes('/token-saver/compact/clear'))
  // 验证 TokenSaverChipBody 的 hooks 全部位于 early return null 之前
  const chipStart = uiSrc.indexOf('function TokenSaverChipBody')
  const chipRet = uiSrc.indexOf('if (!cfg || cfg.enabled !== true || !showChip || !slotMatch) return null', chipStart)
  const chipBodyEnd = uiSrc.indexOf('function TokenSaverChipRight', chipStart)
  assert.ok(chipStart > 0 && chipRet > chipStart && chipBodyEnd > chipRet)
  const afterRet = uiSrc.slice(chipRet, chipBodyEnd)
  assert.ok(!/\buse(?:State|Effect|Callback|Memo|Ref)\s*\(/.test(afterRet), 'TokenSaverChipBody early return 后不得调用 React Hooks')
  // 验证名词通俗解释浮窗（glossary + hover/click + 无 early-return 后 Hook）
  assert.ok(uiSrc.includes('function getTokenSaverGlossary'))
  assert.ok(uiSrc.includes('.dmp-tip-card'))
  assert.ok(uiSrc.includes('.dmp-term'))
  for (const gk of [
    'kv_cache', 'compact', 'concise', 'caveman', 'cod', 'orch_link', 'route_hint',
    'rtk_cli', 'obs_mask', 'obs_block', 'obs_sliding', 'cache_guard', 'llmlingua',
    'mcp_tools', 'tool_safe_strip', 'tool_deep_strip', 'tool_filter_prefix',
    'tool_lazy_proxy', 'repo_map', 'fact_memo', 'memory_audit',
  ]) {
    assert.ok(uiSrc.includes(`${gk}: {`), `client.js 缺少名词解释词条 ${gk}`)
  }
  const tabStart = uiSrc.indexOf('function TokenSaverTab ()')
  const tabEarlyRet = uiSrc.indexOf('if (!draft) return ', tabStart)
  const tabEnd = uiSrc.indexOf('function GatewayTraceCard ()', tabStart)
  const effectiveTabEnd = tabEnd > tabEarlyRet ? tabEnd : uiSrc.indexOf('function DiagTab ()', tabStart)
  assert.ok(tabStart > 0 && tabEarlyRet > tabStart && effectiveTabEnd > tabEarlyRet)
  assert.ok(uiSrc.includes('savedRatioPct'))
  assert.ok(uiSrc.includes('draft.toolFilterEnabled'))
  assert.ok(uiSrc.includes('draft.toolLazyEnabled'))
  assert.ok(uiSrc.includes('draft.toolSlimMode'))
  assert.ok(uiSrc.includes('draft.telemetryEnabled'))
  assert.ok(uiSrc.includes('历史占用率分析 & 针对性优化'))
  assert.ok(uiSrc.includes('occupancy_profile:'))
  assert.ok(indexSrc.includes('/token-saver/profile/clear'))
  assert.ok(!/\buse(?:State|Effect|Callback|Memo|Ref)\s*\(/.test(uiSrc.slice(tabEarlyRet, effectiveTabEnd)), 'TokenSaverTab early return 后不得调用 React Hooks')
})

await test('深度 Schema 无损瘦身（deep-strip）显著缩减 170 工具体积并保留必填结构', async () => {
  const mkTool = (i) => ({
    type: 'function',
    function: {
      name: `mcp__svc${i % 8}__action_${i}`,
      description: `Execute remote action number ${i} on service ${i % 8}. Detailed usage documentation that explains many optional edge cases, retry semantics, rate limits, pagination guidelines, and historical notes for API callers.`.repeat(2),
      parameters: {
        $schema: 'http://json-schema.org/draft-07/schema#',
        title: `Action${i}Params`,
        type: 'object',
        additionalProperties: false,
        required: ['target'],
        properties: {
          target: {
            title: 'Target ID',
            type: 'string',
            description: 'The target parameter. Must be a valid unique identifier formatted according to RFC 4122 or internal namespace rules with full documentation.',
            examples: ['abc-123', 'def-456', 'ghi-789'],
          },
          mode: {
            type: 'string',
            enum: ['fast', 'full'],
            description: 'Mode parameter controlling execution speed versus thoroughness across all backend workers and secondary queues.',
            $comment: 'internal comment',
          },
        },
      },
    },
  })
  const bigCatalog = Array.from({ length: 170 }, (_, i) => mkTool(i))
  const origBytes = JSON.stringify(bigCatalog).length
  const slimmed = pruneToolDefinitions(bigCatalog, { mode: 'deep-strip' })
  const newBytes = JSON.stringify(slimmed.tools).length
  assert.equal(slimmed.tools.length, 170)
  assert.ok(newBytes < origBytes * 0.6, `deep-strip 应减少 >40%（实际 ${(100 - newBytes * 100 / origBytes).toFixed(1)}%）`)
  const p0 = slimmed.tools[0].function.parameters
  assert.deepEqual(p0.required, ['target'])
  assert.deepEqual(p0.properties.mode.enum, ['fast', 'full'])
  assert.equal(p0.title, undefined)
  assert.equal(p0.$schema, undefined)
  assert.equal(p0.properties.target.examples, undefined)
  assert.equal(p0.properties.mode.$comment, undefined)
  assert.ok(slimJsonSchemaNode({ properties: { foo: { type: 'string', description: 'The foo parameter.' } } }).properties.foo.description === undefined)
})

await test('工具休眠代理（lazy-proxy）目录化、搜索、历史折叠与 JSON/SSE 透明还原', async () => {
  const mkTool = (name, desc) => ({
    type: 'function',
    function: {
      name,
      description: desc,
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Search text ' + 'x'.repeat(240) } }, required: ['query'] },
    },
  })
  const tools = [
    mkTool('read', 'Read a file'),
    mkTool('bash', 'Run shell command'),
    ...Array.from({ length: 168 }, (_, i) => mkTool(`mcp__docs__tool_${i}`, `Docs helper operation ${i} for searching API references and metadata.`)),
  ]
  const lz = buildLazyToolProxy(tools, { threshold: 25 })
  assert.equal(lz.active, true)
  assert.equal(lz.coreCount, 2)
  assert.equal(lz.deferredCount, 168)
  assert.equal(lz.tools.length, 4) // read, bash, dmp_tool_search, dmp_tool_call
  assert.ok(lz.savedChars > JSON.stringify(tools).length * 0.85, `lazy-proxy 应节省 >85% 工具字节`)
  assert.ok(lz.catalogText.includes('mcp:docs'))

  const hit = searchDeferredTools(lz.deferredMap, 'tool_42', 3)
  assert.equal(hit.tools[0].name, 'mcp__docs__tool_42')

  const folded = foldDeferredHistoryCalls([
    { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'mcp__docs__tool_42', arguments: '{"query":"hi"}' } }] },
  ], lz.deferredMap)
  assert.equal(folded[0].tool_calls[0].function.name, LAZY_CALL_TOOL)
  assert.deepEqual(JSON.parse(folded[0].tool_calls[0].function.arguments), { name: 'mcp__docs__tool_42', arguments: { query: 'hi' } })

  // JSON 透明还原 + searchCall 提取
  const jsonRes = translateLazyToolCallsJson({
    choices: [{
      message: {
        role: 'assistant',
        tool_calls: [
          { id: 'c2', type: 'function', function: { name: LAZY_CALL_TOOL, arguments: JSON.stringify({ name: 'mcp__docs__tool_7', arguments: { query: 'abc' } }) } },
        ],
      },
    }],
  }, lz.deferredMap)
  assert.equal(jsonRes.translated, 1)
  assert.equal(jsonRes.body.choices[0].message.tool_calls[0].function.name, 'mcp__docs__tool_7')
  assert.equal(jsonRes.body.choices[0].message.tool_calls[0].function.arguments, '{"query":"abc"}')

  // SSE 流式透明还原（普通文本直通，dmp_tool_call 聚合后还原）
  const tr = createLazyToolStreamTranslator(lz.deferredMap)
  const f1 = tr.pushChunk({ id: 'x', model: 'm', choices: [{ index: 0, delta: { content: 'OK ' }, finish_reason: null }] })
  assert.ok(f1.some((f) => f.includes('OK ')), '普通文本应立即直通')
  const f2 = tr.pushChunk({ id: 'x', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'sc1', type: 'function', function: { name: LAZY_CALL_TOOL, arguments: '{"name":"mcp__docs__tool_9",' } }] }, finish_reason: null }] })
  assert.equal(f2.length, 0, '代理调用分片应暂存缓冲')
  const f3 = tr.pushChunk({ id: 'x', model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"arguments":{"query":"z"}}' } }] }, finish_reason: 'tool_calls' }] })
  assert.equal(tr.getTranslatedCount(), 1)
  assert.ok(f3.some((f) => f.includes('mcp__docs__tool_9') && f.includes('\\"query\\":\\"z\\"')))
})

await test('网关端到端：lazy-proxy 静默执行 dmp_tool_search 并在下跳透明还原 dmp_tool_call', async () => {
  const modelHome = makeTempDir('dmp-gw-lazy-')
  const dshHome = makeTempDir('dmp-gw-dsh-')
  let upstreamCalls = 0
  const upstreamBodies = []
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    upstreamBodies.push(body)
    upstreamCalls += 1
    if (upstreamCalls === 1) {
      assert.equal(body.tools.length, 3, '上游应仅收到 read + search + call')
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ id: 's1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'q1', type: 'function', function: { name: LAZY_SEARCH_TOOL, arguments: '{"query":"ticket"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'r1', choices: [{ index: 0, message: { role: 'assistant', tool_calls: [{ id: 'q1', type: 'function', function: { name: LAZY_SEARCH_TOOL, arguments: '{"query":"ticket"}' } }] }, finish_reason: 'tool_calls' }] }))
      return
    }
    const hasSchemaMsg = body.messages.some((m) => m.role === 'tool' && String(m.content).includes('mcp__jira__get_ticket'))
    assert.ok(hasSchemaMsg, '第二跳上游应收到 dmp_tool_search 返回的真实 schema')
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 's2', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c9', type: 'function', function: { name: LAZY_CALL_TOOL, arguments: '{"name":"mcp__jira__get_ticket","arguments":{"id":"J-1"}}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ id: 'r2', choices: [{ index: 0, message: { role: 'assistant', tool_calls: [{ id: 'c9', type: 'function', function: { name: LAZY_CALL_TOOL, arguments: '{"name":"mcp__jira__get_ticket","arguments":{"id":"J-1"}}' } }] }, finish_reason: 'tool_calls' }] }))
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const gwKey = 'test-gw-key-123456'
  writeFileSync(join(modelHome, 'config.json'), JSON.stringify({ port: 0, autoSyncDsh: true, disabledSources: [] }))
  writeFileSync(join(modelHome, 'secrets.json'), JSON.stringify({
    gatewayKey: gwKey,
    apikeys: { mockapi: { key: 'sk-mock', base: `http://127.0.0.1:${upPort}/v1` } },
  }))
  writeFileSync(join(modelHome, 'engine.yaml'), [
    'config-version: 8',
    'api-keys:',
    '  openai-compatibility:',
    '    - name: mockapi',
    `      base-url: http://127.0.0.1:${upPort}/v1`,
    '      keys:',
    '        - api-key: sk-mock',
    '      models:',
    '        - name: m1',
    '          alias: mockapi/m1',
  ].join('\n'))
  const ts = createTokenSaver({ modelHome, dshHome })
  await ts.updateConfig({ enabled: true, toolPruneMode: 'lazy-proxy', lazyThreshold: 5 })
  const gw = createLocalGateway({ modelHome, dshHome, port: 0, applyEnv: false, tokenSaver: ts })
  const st = await gw.start()
  try {
    const tools = [
      { type: 'function', function: { name: 'read', description: 'read file', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'mcp__jira__get_ticket', description: 'Fetch jira ticket', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } } },
      ...Array.from({ length: 6 }, (_, i) => ({ type: 'function', function: { name: `mcp__other__op_${i}`, description: `op ${i}`, parameters: { type: 'object', properties: {} } } })),
    ]
    const r = await fetch(`${st.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gwKey}`, 'x-session-id': 'gw-s1' },
      body: JSON.stringify({ model: 'mockapi/m1', stream: false, messages: [{ role: 'user', content: 'read J-1' }], tools }),
    })
    assert.equal(r.status, 200)
    const j = await r.json()
    assert.equal(j.choices[0].message.tool_calls[0].function.name, 'mcp__jira__get_ticket')
    assert.equal(j.choices[0].message.tool_calls[0].function.arguments, '{"id":"J-1"}')
    assert.equal(upstreamCalls, 2)

    // 流式路径也做一次端到端校验
    upstreamCalls = 0
    const rs = await fetch(`${st.baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gwKey}`, 'x-session-id': 'gw-s2' },
      body: JSON.stringify({ model: 'mockapi/m1', stream: true, messages: [{ role: 'user', content: 'read J-1 stream' }], tools }),
    })
    assert.equal(rs.status, 200)
    const sse = await rs.text()
    assert.ok(sse.includes('mcp__jira__get_ticket'), `SSE 应还原真实工具名: ${sse}`)
    assert.ok(sse.includes('[DONE]'))
    assert.equal(upstreamCalls, 2)
    assert.ok(ts.getStatus().stats.lazyToolSearches >= 2)
    assert.ok(ts.getStatus().stats.lazyProxyCalls >= 2)
  } finally {
    await gw.stop().catch(() => {})
    await new Promise((r) => upstream.close(r))
    rmSync(modelHome, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  }
})

await test('网关 Compact 检查点：预览、执行（含本地兜底）、重放锚定、撤销与 /token-saver/compact/* 路由', async () => {
  const home = makeTempDir('dmp-cp-')
  const dshHome = makeTempDir('dmp-cp-dsh-')
  try {
    const ts = createTokenSaver({ modelHome: home, dshHome })
    await ts.updateConfig({ enabled: true, compactKeepRecentTurns: 2 })
    const msgs = [
      { role: 'system', content: 'SYS_FIXED' },
      ...Array.from({ length: 8 }, (_, i) => [
        { role: 'user', content: `需求 ${i}：修改 src/app${i}.js 并排查报错 Error: timeout_${i}` },
        { role: 'assistant', content: `已处理第 ${i} 步 ` + '说明文字'.repeat(120) },
      ]).flat(),
    ]
    ts.analyzeAndRewriteChatPayload({ model: 'm-a', messages: msgs }, { sessionKey: 'cp-s1' })
    const pv = ts.getCompactPreview('cp-s1')
    assert.equal(pv.canCompact, true)
    assert.ok(pv.earlyCount >= 10)
    assert.ok(pv.estSavedTokens > 0)

    const split = splitMessagesForCompact(msgs, 2)
    assert.equal(split.canCompact, true)
    assert.ok(buildLocalExtractiveCheckpoint(split.earlyMessages).includes('src/app0.js'))

    const runRes = await ts.runCompactCheckpoint({ sessionKey: 'cp-s1' })
    assert.equal(runRes.ok, true)
    assert.equal(runRes.checkpoint.mode, 'local-extractive')
    assert.ok(runRes.checkpoint.afterTokens < runRes.checkpoint.beforeTokens)

    // 下一轮携带同样前缀时，自动替换早期历史为固定检查点且不重复生成
    const rAfter = ts.analyzeAndRewriteChatPayload({
      model: 'm-a',
      messages: [...msgs, { role: 'user', content: '继续' }],
    }, { sessionKey: 'cp-s1' })
    assert.equal(rAfter.modified, true)
    assert.equal(rAfter.payload.messages[0].content, 'SYS_FIXED')
    assert.ok(String(rAfter.payload.messages[1].content).includes('[会话历史检查点摘要'))
    assert.ok(rAfter.payload.messages.length < msgs.length)

    // 撤销后恢复完整原文
    const clr = await ts.clearCompactCheckpoint('cp-s1')
    assert.equal(clr.removed, 1)
    const rUndo = ts.analyzeAndRewriteChatPayload({ model: 'm-a', messages: msgs }, { sessionKey: 'cp-s1' })
    assert.equal(rUndo.payload.messages.length, msgs.length)

    // control.js 路由联动
    const ctrl = createLocalControl({ modelHome: home, dshHome, tokenSaver: ts })
    try {
      const pvHttp = await ctrl.handle('GET', '/token-saver/compact/preview?session=cp-s1')
      assert.equal(pvHttp.status, 200)
      assert.equal(pvHttp.body.canCompact, true)
      const runHttp = await ctrl.handle('POST', '/token-saver/compact/run', { sessionKey: 'cp-s1' })
      assert.equal(runHttp.status, 200)
      assert.equal(runHttp.body.ok, true)
      const clrHttp = await ctrl.handle('POST', '/token-saver/compact/clear', { sessionKey: 'cp-s1' })
      assert.equal(clrHttp.status, 200)
      assert.equal(clrHttp.body.removed, 1)
    } finally {
      await ctrl.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  }
})

await test('编排联动优化：Plan↔Exec 预期切换按模型分轨不误报前缀变动，同轨篡改仍告警', async () => {
  const home = makeTempDir('dmp-orch-link-')
  const dshHome = makeTempDir('dmp-orch-dsh-')
  try {
    const orch = createOrchestrator({ modelHome: home, dshHome })
    await orch.ensureLoaded()
    await orch.updateConfig({
      enabled: true,
      presets: [{
        id: 'default',
        name: 'Default',
        planner: { provider: 'dsh-model-meoo', model: 'qwen4-max', effort: 'high' },
        executor: { provider: 'dsh-model-codearts', model: 'deepseek-v4.1-flash-1017', effort: 'medium' },
      }],
    })
    const ts = createTokenSaver({
      modelHome: home,
      dshHome,
      getOrchestratorContext: (sid) => orch.getRoutingContext(sid),
      getOrchestratorSummary: () => orch.getAllActiveRoutes(),
    })
    await ts.updateConfig({ enabled: true, orchLinkEnabled: true, prefixAlertEnabled: true, alertCooldownMin: 2 })
    const msgs = [{ role: 'system', content: 'SYS_A' }, { role: 'user', content: 'do work' }]
    const r1 = ts.analyzeAndRewriteChatPayload({ model: 'meoo/qwen4-max', messages: msgs }, { sessionKey: 'default' })
    assert.equal(r1.alerts.filter((a) => a.kind === 'prefix').length, 0)
    // 切换至编排预设中的执行模型：应被识别为预期切换，不误报
    const r2 = ts.analyzeAndRewriteChatPayload({ model: 'codearts/deepseek-v4.1-flash-1017', messages: msgs }, { sessionKey: 'default' })
    assert.equal(r2.alerts.filter((a) => a.kind === 'prefix').length, 0)
    assert.equal(ts.getStatus().stats.prefixChanges, 0)
    assert.equal(ts.getStatus().stats.orchSwitchesSuppressed, 1)
    assert.equal(ts.getStatus().orchestrator.enabled, true)
    // 切回规划模型但篡改了该轨自己的 system 提示：仍应告警！
    const r3 = ts.analyzeAndRewriteChatPayload({
      model: 'meoo/qwen4-max',
      messages: [{ role: 'system', content: 'SYS_CHANGED' }, { role: 'user', content: 'do work' }],
    }, { sessionKey: 'default' })
    assert.equal(r3.alerts.filter((a) => a.kind === 'prefix').length, 1)
    assert.equal(ts.getStatus().stats.prefixChanges, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  }
})

await test('Token 节省统计持久化（重启/升级不清零）与节省百分比计算', async () => {
  const home = makeTempDir('dmp-ts-persist-')
  const dshHome = makeTempDir('dmp-ts-persist-dsh-')
  try {
    const ts1 = createTokenSaver({ modelHome: home, dshHome })
    await ts1.updateConfig({ enabled: true, cliCompressMode: 'smart', cliCompressThresholdChars: 800 })
    const noisyLog = Array.from({ length: 80 }, (_, i) => `build log line ${i} padding padding padding padding`).join('\n') + '\nError: failed at src/index.js:12\n'
    const res1 = ts1.analyzeAndRewriteChatPayload({
      model: 'mock/m1',
      messages: [
        { role: 'system', content: 'SYS' },
        { role: 'user', content: 'run build' },
        { role: 'tool', content: noisyLog },
      ],
      tools: [{ type: 'function', function: { name: 'bash', description: 'Run cmd', parameters: { type: 'object', properties: {} } } }],
    }, { sessionKey: 'persist-s1' })
    assert.equal(res1.modified, true)
    const st1 = ts1.getStatus().stats
    assert.ok(st1.savedTokensEst > 0)
    assert.ok(st1.inputTokensBeforeEst >= st1.savedTokensEst)
    assert.ok(st1.savedRatioPct > 0 && st1.savedRatioPct <= 99.9)
    assert.ok(st1.lastSavedRatioPct > 0 && st1.lastSavedRatioPct <= 99.9)

    await ts1.flushStats()

    // 模拟版本更新/重启后重新创建实例
    const ts2 = createTokenSaver({ modelHome: home, dshHome })
    const st2 = ts2.getStatus().stats
    assert.equal(st2.savedTokensEst, st1.savedTokensEst)
    assert.equal(st2.savedRatioPct, st1.savedRatioPct)
    assert.equal(st2.lastToolsCount, st1.lastToolsCount)
    assert.equal(st2.requestsSeen, st1.requestsSeen)

    // 再发一条并验证 dispose() 同步落盘
    ts2.analyzeAndRewriteChatPayload({
      model: 'mock/m1',
      messages: [{ role: 'user', content: 'ping' }],
    }, { sessionKey: 'persist-s1' })
    const st2b = ts2.getStatus().stats
    ts2.dispose()

    const ts2Check = createTokenSaver({ modelHome: home, dshHome })
    assert.equal(ts2Check.getStatus().stats.requestsSeen, st2b.requestsSeen)
    assert.equal(ts2Check.getStatus().stats.savedRatioPct, st2b.savedRatioPct)

    // 验证手动重置也会持久化清零
    ts2Check.resetStats()
    await ts2Check.flushStats()
    const ts3 = createTokenSaver({ modelHome: home, dshHome })
    assert.equal(ts3.getStatus().stats.savedTokensEst, 0)
    assert.equal(ts3.getStatus().stats.savedRatioPct, 0)
    assert.equal(ts3.getStatus().stats.requestsSeen, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  }
})

await test('工具精简 3 阶段可叠加流水线（先过滤 → 再休眠 → 最后核心瘦身）与旧配置兼容', async () => {
  const legacyLazy = normalizeTokenSaverConfig({ toolPruneMode: 'lazy-proxy' })
  assert.equal(legacyLazy.toolLazyEnabled, true)
  assert.equal(legacyLazy.toolFilterEnabled, false)
  assert.equal(legacyLazy.toolSlimMode, 'off')
  const legacyDeep = normalizeTokenSaverConfig({ toolPruneMode: 'deep-strip' })
  assert.equal(legacyDeep.toolSlimMode, 'deep-strip')
  assert.equal(legacyDeep.toolLazyEnabled, false)
  assert.equal(legacyDeep.toolFilterEnabled, false)

  const home = makeTempDir('dmp-ts-combo-')
  const dshHome = makeTempDir('dmp-ts-combo-dsh-')
  try {
    const ts = createTokenSaver({ modelHome: home, dshHome })
    await ts.updateConfig({
      enabled: true,
      toolFilterEnabled: true,
      disabledToolPrefixes: ['mcp__ban__', 'dmp_'],
      toolLazyEnabled: true,
      lazyThreshold: 4,
      toolSlimMode: 'deep-strip',
    })
    const tools = [
      {
        type: 'function',
        function: {
          name: 'read',
          description: 'Read a file from disk with full encoding detection and safety guards. '.repeat(6),
          parameters: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            title: 'ReadParams',
            type: 'object',
            required: ['path'],
            properties: {
              path: {
                title: 'File Path',
                type: 'string',
                description: 'The path parameter.',
                examples: ['/a/b.js', '/c/d.js'],
                $comment: 'internal',
              },
            },
          },
        },
      },
      { type: 'function', function: { name: 'mcp__ban__a', description: 'banned a', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'mcp__ban__b', description: 'banned b', parameters: { type: 'object', properties: {} } } },
      ...Array.from({ length: 5 }, (_, i) => ({
        type: 'function',
        function: {
          name: `mcp__docs__op_${i}`,
          description: `Docs operation ${i}`,
          parameters: { type: 'object', properties: { q: { type: 'string' } } },
        },
      })),
    ]
    const res = ts.analyzeAndRewriteChatPayload({
      model: 'mock/m1',
      messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'help' }],
      tools,
    }, { sessionKey: 'combo-s1' })
    assert.equal(res.lazyActive, true)
    assert.equal(res.modified, true)
    const outNames = res.payload.tools.map((t) => t.function.name)
    assert.ok(!outNames.some((n) => n.startsWith('mcp__ban__')), '被过滤工具不得出现在 tools[]')
    assert.ok(outNames.includes(LAZY_SEARCH_TOOL) && outNames.includes(LAZY_CALL_TOOL), 'dmp_tool_search/call 必须受硬保护不被过滤')
    assert.ok(outNames.includes('read'), '核心工具应常驻')
    const defMap = ts.getDeferredTools('combo-s1')
    assert.ok(![...defMap.keys()].some((n) => n.startsWith('mcp__ban__')), '被过滤工具不得进入休眠目录')
    assert.equal(ts.searchDeferredTools('combo-s1', 'ban', 5).tools.length, 0)
    const readTool = res.payload.tools.find((t) => t.function.name === 'read')
    assert.equal(readTool.function.parameters.title, undefined, '核心工具应被深度瘦身')
    assert.equal(readTool.function.parameters.$schema, undefined)
    assert.equal(readTool.function.parameters.properties.path.examples, undefined)
    assert.equal(readTool.function.parameters.properties.path.$comment, undefined)
    assert.deepEqual(readTool.function.parameters.required, ['path'])
    const st = ts.getStatus().stats
    assert.equal(st.toolsRemoved, 2)
    assert.equal(st.lazyProxyActiveCount, 1)
    assert.ok(st.schemaSlimSavedChars > 0)
    ts.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  }
})

await test('无隐私历史占用率分析（零原文落盘）、未使用 MCP 识别、针对性优化建议与 /token-saver/profile/clear', async () => {
  const home = makeTempDir('dmp-ts-prof-')
  const dshHome = makeTempDir('dmp-ts-prof-dsh-')
  try {
    const ts = createTokenSaver({ modelHome: home, dshHome })
    await ts.updateConfig({ enabled: true, telemetryEnabled: true })
    const secretUser = 'SECRET_USER_TEXT_DO_NOT_STORE_9918'
    const secretArg = 'SECRET_TOOL_ARG_XYZ_7741'
    const tools = [
      ...Array.from({ length: 14 }, (_, i) => ({
        type: 'function',
        function: {
          name: `mcp__unused__op_${i}`,
          description: 'Very verbose unused external MCP tool definition '.repeat(6),
          parameters: { type: 'object', properties: { q: { type: 'string', description: 'query '.repeat(12) } } },
        },
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        type: 'function',
        function: {
          name: `mcp__active__run_${i}`,
          description: 'Active tool definition '.repeat(4),
          parameters: { type: 'object', properties: { x: { type: 'string' } } },
        },
      })),
    ]
    ts.analyzeAndRewriteChatPayload({
      model: 'mock/m1',
      messages: [
        { role: 'system', content: 'SYS_RULE '.repeat(120) },
        { role: 'user', content: secretUser },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'mcp__active__run_0', arguments: JSON.stringify({ x: secretArg }) } }],
        },
        { role: 'tool', content: 'Error: sample build failure\n' + 'log line '.repeat(400) },
      ],
      tools,
    }, { sessionKey: 'prof-s1' })
    await ts.flushStats()

    // 严格证明零原文落盘
    const rawDisk = readFileSync(join(home, 'token-saver-stats.json'), 'utf8')
    assert.ok(!rawDisk.includes(secretUser), '磁盘统计文件绝不能包含用户提问原文')
    assert.ok(!rawDisk.includes(secretArg), '磁盘统计文件绝不能包含工具参数原文')

    const rep = ts.getStatus().profileReport
    assert.equal(rep.samples, 1)
    const sumPct = rep.breakdown.reduce((s, b) => s + b.pct, 0)
    assert.ok(sumPct >= 99 && sumPct <= 101, `占比总和应约等于 100%（实际 ${sumPct}）`)
    assert.ok(rep.unusedMcpGroups.some((g) => g.group === 'mcp:unused' && g.callsCount === 0))
    assert.ok(!rep.unusedMcpGroups.some((g) => g.group === 'mcp:active'))
    assert.ok(rep.recommendations.length >= 1)
    for (let i = 1; i < rep.recommendations.length; i++) {
      assert.ok(rep.recommendations[i - 1].estSavePct >= rep.recommendations[i].estSavePct)
    }

    // 模拟重启恢复
    const ts2 = createTokenSaver({ modelHome: home, dshHome })
    assert.equal(ts2.getStatus().profileReport.samples, 1)
    assert.equal(ts2.getStatus().profileReport.unusedMcpGroups[0].group, 'mcp:unused')

    // 关闭画像记录不再新增样本
    await ts2.updateConfig({ telemetryEnabled: false })
    ts2.analyzeAndRewriteChatPayload({ model: 'mock/m1', messages: [{ role: 'user', content: 'ignored' }] }, { sessionKey: 'prof-s1' })
    assert.equal(ts2.getStatus().profileReport.samples, 1)

    // 通过 control.js 清空画像但保留 savedTokensEst
    const ctrl = createLocalControl({ modelHome: home, dshHome, tokenSaver: ts2 })
    try {
      const clr = await ctrl.handle('POST', '/token-saver/profile/clear', {})
      assert.equal(clr.status, 200)
      assert.equal(clr.body.profileReport.samples, 0)
    } finally {
      await ctrl.close()
    }
    ts2.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  }
})

console.log(`\ntoken-saver summary: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
