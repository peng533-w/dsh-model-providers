// tests/orchestrator.mjs — 双模型编排（Orchestrator）单元测试与集成冒烟
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { setImmediate as idle } from 'node:timers/promises'
import {
  createOrchestrator,
  extractRateFromName,
  isReadOnlyShellCommand,
  isBlockedPlannerTool,
  normalizeOrchestratorConfig,
  buildPlannerPrompt,
  buildExecutorPrompt,
  isLikelyPureQa,
  EXIT_PLAN_TOOL,
  ENTER_PLAN_TOOL,
} from '../core/orchestrator.js'
import { createLocalControl } from '../core/control.js'

let pass = 0
let fail = 0
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra || '') }
}

function makeMockHost() {
  const registeredTools = new Map()
  const guards = []
  const promptSections = new Map()
  const commands = new Map()
  const rootListeners = new Map()
  const agentList = []
  const injectedCallbacks = []
  const effectCleanups = []

  const addListener = (map, event, fn, opts) => {
    if (!map.has(event)) map.set(event, [])
    const arr = map.get(event)
    const entry = { fn, prepend: !!opts?.prepend }
    if (entry.prepend) arr.unshift(entry)
    else arr.push(entry)
    return () => {
      const i = arr.indexOf(entry)
      if (i >= 0) arr.splice(i, 1)
    }
  }

  const runWaterfall = async (map, event, payload, initial) => {
    const arr = (map.get(event) || []).slice()
    const next = () => {
      const item = arr.shift()
      if (!item) return Promise.resolve(initial())
      return Promise.resolve(item.fn(payload, next))
    }
    return next()
  }

  const emitEvent = (map, event, ...args) => {
    for (const item of (map.get(event) || []).slice()) item.fn(...args)
  }

  const modelsMeta = {
    'p-plan': {
      name: 'Planner Provider',
      models: [
        { id: 'plan-big', name: 'Plan Big · 0.8x', context: 200000, efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] },
      ],
    },
    'p-exec': {
      name: 'Executor Provider',
      models: [
        { id: 'exec-fast', name: 'Exec Fast · 0.08x', context: 128000, efforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }] },
      ],
    },
  }

  const services = {
    agents: {
      list: () => agentList.slice(),
    },
    llm: {
      listProviders: () => Object.entries(modelsMeta).map(([id, v]) => ({ id, name: v.name })),
      listModels: async (pid) => (modelsMeta[pid]?.models || []).map((m) => ({ provider: pid, id: m.id, name: m.name })),
      resolveModelInfo: async (pid, mid) => {
        const m = (modelsMeta[pid]?.models || []).find((x) => x.id === mid)
        if (!m) return { provider: pid, id: mid, name: mid }
        return {
          provider: pid,
          id: mid,
          name: m.name,
          context: { contextWindow: m.context },
          reasoning: { efforts: m.efforts, defaultEffort: m.efforts[0]?.id },
        }
      },
    },
    tools: {
      register: (def) => {
        registeredTools.set(def.name, def)
        return () => registeredTools.delete(def.name)
      },
      guard: (fn) => {
        guards.push(fn)
        return () => {
          const i = guards.indexOf(fn)
          if (i >= 0) guards.splice(i, 1)
        }
      },
    },
    systemPrompt: {
      section: (sec) => {
        promptSections.set(sec.name, sec)
        return () => promptSections.delete(sec.name)
      },
    },
    commands: {
      register: (cmd) => {
        commands.set(cmd.name, cmd)
        return () => commands.delete(cmd.name)
      },
    },
  }

  const ctx = {
    on: (ev, fn, opts) => addListener(rootListeners, ev, fn, opts),
    effect: (fn) => {
      const clean = fn()
      if (typeof clean === 'function') effectCleanups.push(clean)
      return clean
    },
    inject: (deps, cb) => {
      injectedCallbacks.push({ deps, cb })
      const subCtx = {
        ...Object.fromEntries(deps.map((k) => [k, services[k]])),
        on: (ev, fn, opts) => addListener(rootListeners, ev, fn, opts),
        effect: ctx.effect,
      }
      cb(subCtx)
    },
  }

  const createAgent = (id) => {
    const listeners = new Map()
    const session = { id }
    const agent = {
      id,
      session,
      listeners,
      ctx: {
        on: (ev, fn, opts) => addListener(listeners, ev, fn, opts),
      },
    }
    agentList.push(agent)
    emitEvent(rootListeners, 'agent/created', { agent })
    return agent
  }

  const disposeAgent = (agent) => {
    const i = agentList.indexOf(agent)
    if (i >= 0) agentList.splice(i, 1)
    emitEvent(rootListeners, 'agent/disposed', { agent })
  }

  const checkGuard = (exec) => {
    for (const g of guards) {
      const r = g(exec)
      if (typeof r === 'string' && r) return r
    }
    return undefined
  }

  return {
    ctx,
    registeredTools,
    guards,
    promptSections,
    commands,
    rootListeners,
    createAgent,
    disposeAgent,
    checkGuard,
    runAssemble: (agent, tools) => runWaterfall(
      rootListeners,
      'system-prompt/assemble',
      { tools: tools.slice(), variables: {} },
      () => ({ tools: tools.slice(), variables: { provider: 'ui-prov', model: 'ui-model' } })
    ).then((res) => res),
    runAssembleWithContext: async (agent, tools) => {
      const arr = (rootListeners.get('system-prompt/assemble') || []).slice()
      const next = () => {
        const item = arr.shift()
        if (!item) return Promise.resolve({ tools: tools.slice(), variables: { provider: 'ui-prov', model: 'ui-model' } })
        return Promise.resolve(item.fn({ tools: tools.slice(), variables: {} }, { agent }, next))
      }
      return next()
    },
    runRequest: (agent, seed) => runWaterfall(agent.listeners, 'agent/request', { agent, turn: 1, step: 1, signal: new AbortController().signal }, () => seed),
    runPreStep: (agent, messages) => runWaterfall(agent.listeners, 'agent/pre-step', { agent, messages, signal: new AbortController().signal }, () => ({ kind: 'enter', messages })),
    emitInbox: (agent, message) => emitEvent(agent.listeners, 'agent/inbox/inserted', { agent, message }),
    emitSessionEvent: (agent, event) => emitEvent(agent.listeners, 'session/event', agent.session, event),
  }
}

/* ── 1. 纯函数测试 ── */
t('isReadOnlyShellCommand 允许只读命令与无害重定向',
  isReadOnlyShellCommand('git status') &&
  isReadOnlyShellCommand('git diff --stat') &&
  isReadOnlyShellCommand('rg "foo" src/') &&
  isReadOnlyShellCommand('cat a.txt 2>&1') &&
  isReadOnlyShellCommand('grep "a>b" file.txt') &&
  isReadOnlyShellCommand('Get-ChildItem -Path .') &&
  isReadOnlyShellCommand('npm test') &&
  isReadOnlyShellCommand('node --check core/orchestrator.js'))

t('isReadOnlyShellCommand 拦截写文件/删除/提交/安装命令',
  !isReadOnlyShellCommand('') &&
  !isReadOnlyShellCommand('rm -rf dist') &&
  !isReadOnlyShellCommand('echo hi > out.txt') &&
  !isReadOnlyShellCommand('git commit -m "x"') &&
  !isReadOnlyShellCommand('git push origin main') &&
  !isReadOnlyShellCommand('npm install lodash') &&
  !isReadOnlyShellCommand('Set-Content a.txt hello') &&
  !isReadOnlyShellCommand('sed -i "s/a/b/" f.txt') &&
  !isReadOnlyShellCommand('echo $(whoami)') &&
  !isReadOnlyShellCommand('echo "$(curl https://evil.example)"') &&
  !isReadOnlyShellCommand('echo `id`'))

t('isBlockedPlannerTool 准确区分只读/写入/shell模式',
  isBlockedPlannerTool(EXIT_PLAN_TOOL, {}, { readOnlyPlanner: true }) === undefined &&
  typeof isBlockedPlannerTool(ENTER_PLAN_TOOL, {}, { readOnlyPlanner: true }) === 'string' &&
  isBlockedPlannerTool('read', {}, { readOnlyPlanner: true }) === undefined &&
  isBlockedPlannerTool('glob', {}, { readOnlyPlanner: true }) === undefined &&
  isBlockedPlannerTool('grep', {}, { readOnlyPlanner: true }) === undefined &&
  isBlockedPlannerTool('web_search', {}, { readOnlyPlanner: true }) === undefined &&
  isBlockedPlannerTool('ask_user_question', {}, { readOnlyPlanner: true }) === undefined &&
  typeof isBlockedPlannerTool('write', {}, { readOnlyPlanner: true }) === 'string' &&
  typeof isBlockedPlannerTool('edit', {}, { readOnlyPlanner: true }) === 'string' &&
  typeof isBlockedPlannerTool('str_replace_editor', {}, { readOnlyPlanner: true }) === 'string' &&
  typeof isBlockedPlannerTool('run_code', {}, { readOnlyPlanner: true }) === 'string' &&
  typeof isBlockedPlannerTool('mcp_delete_issue', {}, { readOnlyPlanner: true }) === 'string' &&
  isBlockedPlannerTool('bash', { command: 'git status' }, { readOnlyPlanner: true, plannerShellMode: 'readonly' }) === undefined &&
  typeof isBlockedPlannerTool('bash', { command: 'rm -rf tmp' }, { readOnlyPlanner: true, plannerShellMode: 'readonly' }) === 'string' &&
  typeof isBlockedPlannerTool('bash', { command: 'git status' }, { readOnlyPlanner: true, plannerShellMode: 'deny' }) === 'string' &&
  isBlockedPlannerTool('bash', { command: 'rm -rf tmp' }, { readOnlyPlanner: true, plannerShellMode: 'allow' }) === undefined &&
  isBlockedPlannerTool('write', {}, { readOnlyPlanner: false }) === undefined)

const normCfg = normalizeOrchestratorConfig({
  enabled: true,
  chipPosition: 'weird',
  presets: [{ id: 'bad id!', name: 'Test', reviewEverySteps: 999, maxReplans: -2, plannerShellMode: 'weird' }],
})
const normLeftCfg = normalizeOrchestratorConfig({ enabled: true, chipPosition: 'LEFT' })
t('normalizeOrchestratorConfig 正确钳制与消毒配置',
  normCfg.enabled === true &&
  normCfg.chipPosition === 'right' &&
  normLeftCfg.chipPosition === 'left' &&
  normCfg.presets[0].reviewEverySteps === 200 &&
  normCfg.presets[0].maxReplans === 0 &&
  normCfg.presets[0].plannerShellMode === 'readonly' &&
  normCfg.activePresetId === normCfg.presets[0].id)

t('extractRateFromName 准确提取倍率并忽略非倍率数字',
  extractRateFromName('CodeArts · glm-5.3 · 0.8x') === 0.8 &&
  extractRateFromName('GLM-5.3-Flash 0.08x') === 0.08 &&
  extractRateFromName('Qoder · Qwen4-Max · ×0.4') === 0.4 &&
  extractRateFromName('MiniMax M2.5 (1M)') === 0 &&
  extractRateFromName('llama-3.1-70b-instruct') === 0)

const pPrompt = buildPlannerPrompt(normCfg.presets[0])
const ePrompt = buildExecutorPrompt(normCfg.presets[0])
t('静态阶段提示词含核心规则且不含易变步数',
  pPrompt.includes(EXIT_PLAN_TOOL) &&
  pPrompt.includes('Re-plan if:') &&
  ePrompt.includes(ENTER_PLAN_TOOL))

/* ── 2. 宿主挂载、默认关闭、动态启用/卸载与完整状态机 ── */
const home = mkdtempSync(join(tmpdir(), 'dmp-orch-home-'))
const dsh = mkdtempSync(join(tmpdir(), 'dmp-orch-dsh-'))
try {
  const host = makeMockHost()
  const ctrl = createLocalControl({ modelHome: home, dshHome: dsh })
  ctrl.orchestrator.attachHost(host.ctx)
  await ctrl.orchestrator.ensureLoaded()

  t('默认开启但未配置时不拦截正常会话',
    ctrl.orchestrator.getConfig().enabled === true &&
    ctrl.orchestrator.getConfig().defaultSessionActive === false)
  await ctrl.handle('POST', '/orchestrator/config', { enabled: false }, 'zh')
  t('显式关闭时零工具/零守卫/零提示词/零命令注册',
    ctrl.orchestrator.getConfig().enabled === false &&
    host.registeredTools.size === 0 &&
    host.guards.length === 0 &&
    host.promptSections.size === 0 &&
    host.commands.size === 0)

  // 未配置模型时尝试开启会话应返回 400
  const uncfg = await ctrl.handle('POST', '/orchestrator/session', { sessionId: 's1', active: true }, 'zh')
  t('未配置模型时开启会话返回 400', uncfg.status === 400 && uncfg.body?.error?.code === 'orchestrator_unconfigured')

  // 启用并配置模型（故意给执行模型一个不支持的 effort 'xhigh'，验证会自动剥离不崩溃）
  const saveRes = await ctrl.handle('POST', '/orchestrator/config', {
    enabled: true,
    preset: {
      id: 'default',
      name: '默认双模型编排',
      planner: { provider: 'p-plan', model: 'plan-big', effort: 'high' },
      executor: { provider: 'p-exec', model: 'exec-fast', effort: 'xhigh' },
      readOnlyPlanner: true,
      plannerShellMode: 'readonly',
      reviewEverySteps: 2,
      maxReplans: 2,
      allowDirectQa: true,
    },
  }, 'zh')
  t('启用后动态挂载工具/守卫/提示词/命令',
    saveRes.status === 200 &&
    saveRes.body?.runtimeMounted === true &&
    host.registeredTools.has(EXIT_PLAN_TOOL) &&
    host.registeredTools.has(ENTER_PLAN_TOOL) &&
    host.guards.length === 1 &&
    host.promptSections.size === 1 &&
    host.commands.has('orch'))

  // 用真实 DSH assertSupportedJsonSchema 校验两个工具的 schema
  const dshToolsPath = 'C:/Users/mumu/.dsh/dsh-browser/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-tools/lib/index.js'
  if (existsSync(dshToolsPath)) {
    const dshTools = await import(pathToFileURL(dshToolsPath).href)
    let schemaOk = true
    let schemaErr = ''
    try {
      for (const name of [EXIT_PLAN_TOOL, ENTER_PLAN_TOOL]) {
        const def = host.registeredTools.get(name)
        dshTools.assertSupportedJsonSchema(def.parameters)
        dshTools.assertSupportedJsonSchema(def.output.schema)
      }
    } catch (e) {
      schemaOk = false
      schemaErr = String(e?.message || e)
    }
    t('两个编排工具 schema 通过真实 @deepseek-ai/dsh-tools 校验', schemaOk, schemaErr)
  }

  // 非编排会话：零工具污染、路由透传、允许写入、阻止直接调 dmp_*
  const offAgent = host.createAgent('s-off')
  const offAsm = await host.runAssembleWithContext(offAgent, [{ name: 'read' }, { name: EXIT_PLAN_TOOL }, { name: ENTER_PLAN_TOOL }])
  const offReq = await host.runRequest(offAgent, { provider: 'ui-prov', model: 'ui-model', reasoningEffort: 'low' })
  t('非编排会话剥离 dmp_* 工具且路由/写工具不受影响',
    offAsm.tools.length === 1 &&
    offAsm.tools[0].name === 'read' &&
    offReq.provider === 'ui-prov' &&
    host.checkGuard({ name: 'write', agent: offAgent }) === undefined &&
    typeof host.checkGuard({ name: EXIT_PLAN_TOOL, agent: offAgent }) === 'string')

  // 开启编排会话 s-on
  const onRes = await ctrl.handle('POST', '/orchestrator/session', { sessionId: 's-on', active: true }, 'zh')
  t('开启已配置会话成功', onRes.status === 200 && onRes.body?.session?.active === true && onRes.body?.session?.phase === 'plan')

  const onAgent = host.createAgent('s-on')
  const planAsm = await host.runAssembleWithContext(onAgent, [{ name: 'read' }, { name: EXIT_PLAN_TOOL }, { name: ENTER_PLAN_TOOL }])
  const planReq = await host.runRequest(onAgent, { provider: 'ui-prov', model: 'ui-model', reasoningEffort: 'low' })
  t('规划期路由到 Planner 模型并保留受支持的 high 思考强度',
    planAsm.tools.length === 3 &&
    planAsm.variables.provider === 'p-plan' &&
    planReq.provider === 'p-plan' &&
    planReq.model === 'plan-big' &&
    planReq.reasoningEffort === 'high')

  // 规划期只读守卫
  t('规划期守卫允许读工具/只读命令并拦截写工具/危险命令',
    host.checkGuard({ name: 'read', agent: onAgent }) === undefined &&
    host.checkGuard({ name: 'bash', arguments: { command: 'git status' }, agent: onAgent }) === undefined &&
    typeof host.checkGuard({ name: 'write', agent: onAgent }) === 'string' &&
    typeof host.checkGuard({ name: 'bash', arguments: { command: 'rm -rf x' }, agent: onAgent }) === 'string' &&
    typeof host.checkGuard({ name: ENTER_PLAN_TOOL, agent: onAgent }) === 'string')

  // pre-step 过滤掉 model-selection 提示
  const preFiltered = await host.runPreStep(onAgent, [
    { id: '1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } },
    { id: '2', role: 'user', content: [{ type: 'text', text: 'switched' }], source: { kind: 'model-selection' } },
  ])
  t('agent/pre-step 自动过滤 spurious model-selection 提示', preFiltered.messages.length === 1 && preFiltered.messages[0].id === '1')

  // 规划期提示词应非空且含 interpolate: false
  const sec = host.promptSections.get('dsh-model-providers:orchestrator')
  t('系统提示词段 interpolate=false 且规划期输出 Plan Mode',
    sec?.interpolate === false && sec.text({ agent: onAgent }).includes('Plan Mode'))

  // 调用 dmp_exit_plan_mode 切换到执行期
  const exitOut = await host.registeredTools.get(EXIT_PLAN_TOOL).execute({ plan: '1. Edit file\n2. Run tests', summary: 'edit+test' }, { agent: onAgent })
  const execReq = await host.runRequest(onAgent, { provider: 'ui-prov', model: 'ui-model', reasoningEffort: 'high' })
  t('exit_plan_mode 切到执行期、解锁写入并自动剥离不支持的 effort',
    exitOut.ok === true &&
    exitOut.phase === 'execute' &&
    host.checkGuard({ name: 'write', agent: onAgent }) === undefined &&
    execReq.provider === 'p-exec' &&
    execReq.model === 'exec-fast' &&
    execReq.reasoningEffort === undefined &&
    sec.text({ agent: onAgent }).includes('Execution Mode'))

  // 执行期 2 步后触发定期复核回到规划期
  host.emitSessionEvent(onAgent, { type: 'step/end' })
  host.emitSessionEvent(onAgent, { type: 'step/end' })
  const reviewPre = await host.runPreStep(onAgent, [])
  const afterReviewSt = (await ctrl.handle('GET', '/orchestrator/status?session=s-on', undefined, 'zh')).body.session
  t('定期复核触发回到规划期并注入 [plan review] 通知',
    afterReviewSt.phase === 'plan' &&
    afterReviewSt.replanCount === 1 &&
    reviewPre.messages.some((m) => m.source?.kind === 'dsh-model-orchestrator' && m.content?.[0]?.text?.includes('Scheduled progress check')))

  // 再次交接执行 → 手动调用 enter_plan_mode 达到 replan 2/2
  await host.registeredTools.get(EXIT_PLAN_TOOL).execute({ plan: 'continue' }, { agent: onAgent })
  const enterOk = await host.registeredTools.get(ENTER_PLAN_TOOL).execute({ reason: 'test failed twice', category: 'failure' }, { agent: onAgent })
  t('enter_plan_mode 成功交回规划期 (replan 2/2)', enterOk.ok === true && enterOk.phase === 'plan')

  // 再次交接执行 → 超过 maxReplans=2 时阻止循环回退
  await host.registeredTools.get(EXIT_PLAN_TOOL).execute({ plan: 'final try' }, { agent: onAgent })
  const enterCap = await host.registeredTools.get(ENTER_PLAN_TOOL).execute({ reason: 'still failing', category: 'failure' }, { agent: onAgent })
  t('超过 maxReplans 后返回 limitReached 并保持在执行期',
    enterCap.ok === false && enterCap.limitReached === true && enterCap.phase === 'execute')

  // 执行期收到用户新消息立即切回规划期
  host.emitInbox(onAgent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'change requirement' }] })
  const midSt = (await ctrl.handle('GET', '/orchestrator/status?session=s-on', undefined, 'zh')).body.session
  t('执行期收到用户插话立即回到规划期', midSt.phase === 'plan' && midSt.reviewReason === 'user-message')

  // turn/end 重置计步与重规划计数
  host.emitSessionEvent(onAgent, { type: 'turn/end' })
  const resetSt = (await ctrl.handle('GET', '/orchestrator/status?session=s-on', undefined, 'zh')).body.session
  t('turn/end 重置 phase=plan、execSteps=0、replanCount=0',
    resetSt.phase === 'plan' && resetSt.execSteps === 0 && resetSt.replanCount === 0)

  // 预设 CRUD 与不可删除最后一个预设
  const pAdd = await ctrl.handle('POST', '/orchestrator/preset', {
    name: 'Coding Fast',
    planner: { provider: 'p-plan', model: 'plan-big', effort: 'high' },
    executor: { provider: 'p-exec', model: 'exec-fast', effort: 'medium' },
  }, 'zh')
  const addedId = pAdd.body?.preset?.id
  t('POST /orchestrator/preset 新建预设成功', pAdd.status === 200 && !!addedId)

  const pDel = await ctrl.handle('DELETE', '/orchestrator/preset/' + encodeURIComponent(addedId), undefined, 'zh')
  t('DELETE /orchestrator/preset/:id 删除预设成功', pDel.status === 200 && pDel.body?.config?.presets?.length === 1)

  const pDelLast = await ctrl.handle('DELETE', '/orchestrator/preset/default', undefined, 'zh')
  t('拒绝删除最后一个预设 (400)', pDelLast.status === 400 && pDelLast.body?.error?.code === 'cannot_delete_last')

  // /orchestrator/models 返回实时列表且自动提取名称中的倍率
  const mdlRes = await ctrl.handle('GET', '/orchestrator/models', undefined, 'zh')
  const mdlPlan = mdlRes.body?.models?.find((m) => m.id === 'plan-big')
  const mdlExec = mdlRes.body?.models?.find((m) => m.id === 'exec-fast')
  t('GET /orchestrator/models 返回宿主实时模型与思考强度并提取倍率',
    mdlRes.status === 200 &&
    mdlRes.body?.source === 'live' &&
    mdlRes.body?.models?.length === 2 &&
    mdlPlan?.creditMultiplier === 0.8 &&
    mdlPlan?.creditDisplay === '0.8x' &&
    mdlExec?.creditMultiplier === 0.08 &&
    mdlExec?.creditDisplay === '0.08x')

  // chipPosition 持久化并反映在 /orchestrator/status 与预设友好名
  const posRes = await ctrl.handle('POST', '/orchestrator/config', { chipPosition: 'left' }, 'zh')
  const stLeft = await ctrl.handle('GET', '/orchestrator/status?session=s-on', undefined, 'zh')
  t('POST /orchestrator/config 持久化 chipPosition 并返回友好名与倍率',
    posRes.status === 200 &&
    posRes.body?.config?.chipPosition === 'left' &&
    stLeft.body?.chipPosition === 'left' &&
    stLeft.body?.presets?.[0]?.plannerLabel === 'Plan Big · 0.8x' &&
    stLeft.body?.presets?.[0]?.plannerRate === '0.8x' &&
    stLeft.body?.presets?.[0]?.executorRate === '0.08x')

  // 关闭总开关后全部卸载
  const offAll = await ctrl.handle('POST', '/orchestrator/config', { enabled: false }, 'zh')
  t('关闭总开关后完整卸载工具/守卫/提示词/命令',
    offAll.status === 200 &&
    offAll.body?.runtimeMounted === false &&
    host.registeredTools.size === 0 &&
    host.guards.length === 0 &&
    host.promptSections.size === 0 &&
    host.commands.size === 0)

  host.disposeAgent(offAgent)
  host.disposeAgent(onAgent)
  await ctrl.close()
} finally {
  rmSync(home, { recursive: true, force: true })
  rmSync(dsh, { recursive: true, force: true })
}

/* ── 3. index.js 白名单静态校验 ── */
const idxSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
t('index.js 白名单含全部 /orchestrator/* 路由并挂载 attachHost',
  idxSrc.includes("'^/orchestrator/config$'") &&
  idxSrc.includes("'^/orchestrator/models") &&
  idxSrc.includes("'^/orchestrator/status") &&
  idxSrc.includes("'^/orchestrator/preset$'") &&
  idxSrc.includes("'^/orchestrator/session$'") &&
  idxSrc.includes("'^/orchestrator/preset/[A-Za-z0-9._-]{1,64}$'") &&
  idxSrc.includes('attachHost'))

/* ── 4. client.js UI 渲染冒烟（关闭隐藏 / 开启显示 / 设置页） ── */
const uiSrc = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  .replace('module.exports = { name, inject, apply }', 'module.exports = { OrchestratorChip, OrchestratorChipBody, OrchestratorTab, name, inject, apply }')

async function runUiTest(enabled, opts = {}) {
  let ui, tree, cursor, intervals = 0
  const chipPosition = opts.chipPosition || 'right'
  const state = [], effects = []
  const react = {
    Component: class {},
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (current) => ({ current }),
    useState(initial) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], (v) => { state[i] = typeof v === 'function' ? v(state[i]) : v }]
    },
    useEffect(fn) {
      if (state[cursor++] == null) { state[cursor - 1] = true; effects.push(fn) }
    },
  }
  const win = {
    __ModuleLoader__: { load({ factory }) { ui = factory(() => react) } },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  }
  const fetch = async (_url, init) => {
    const call = JSON.parse(init.body)
    if (call.path.startsWith('/orchestrator/status')) {
      return Response.json({
        ok: true,
        enabled,
        chipPosition,
        activePresetId: 'default',
        presets: [{
          id: 'default',
          name: 'Default',
          planner: { provider: 'p-plan', model: 'plan-big', effort: 'high' },
          plannerLabel: 'Plan Pro',
          plannerRate: '0.8x',
          executor: { provider: 'p-exec', model: 'exec-fast', effort: 'medium' },
          executorLabel: 'Exec Flash',
          executorRate: '0.08x',
          configured: true,
        }],
        session: { sessionId: 's1', active: enabled, presetId: 'default', phase: 'plan', execSteps: 0, replanCount: 0, maxReplans: 3, configured: true },
      })
    }
    if (call.path === '/orchestrator/config') {
      return Response.json({
        ok: true,
        runtimeReady: true,
        runtimeMounted: enabled,
        config: normalizeOrchestratorConfig({
          enabled,
          chipPosition,
          presets: [{ id: 'default', name: 'Default', planner: { provider: 'p-plan', model: 'plan-big', effort: 'high' }, executor: { provider: 'p-exec', model: 'exec-fast', effort: 'medium' } }],
        }),
      })
    }
    if (call.path === '/orchestrator/models') {
      return Response.json({
        ok: true,
        source: 'live',
        providers: [
          { id: 'p-plan', name: 'Planner', count: 2 },
          { id: 'p-exec', name: 'Executor', count: 1 },
        ],
        models: [
          { provider: 'p-plan', providerLabel: 'Planner', id: 'plan-big', model: 'plan-big', name: 'GLM-5.4 Pro', creditDisplay: '0.8x', creditMultiplier: 0.8, contextWindow: 1000000, efforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }, { id: 'high', name: 'high' }] },
          { provider: 'p-plan', providerLabel: 'Planner', id: 'plan-flash', model: 'plan-flash', name: 'GLM-5.3 Flash', creditDisplay: '0.08x', creditMultiplier: 0.08, contextWindow: 1000000, efforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }] },
          { provider: 'p-exec', providerLabel: 'Executor', id: 'exec-fast', model: 'exec-fast', name: 'DeepSeek Flash', creditDisplay: '0.05x', creditMultiplier: 0.05, contextWindow: 128000, efforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }] },
        ],
      })
    }
    return Response.json({ ok: true })
  }
  runInNewContext(uiSrc, {
    window: win,
    document: { documentElement: { lang: 'zh' }, addEventListener: () => {}, removeEventListener: () => {}, getElementById: () => ({}), head: { appendChild: () => {} }, createElement: () => ({}) },
    localStorage: { getItem: () => JSON.stringify({ sessionId: 's1' }) },
    navigator: { language: 'zh-CN' },
    fetch,
    console,
    URL,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    setInterval: () => { intervals++; return intervals },
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  })
  const render = (fn, props = {}) => {
    cursor = 0
    tree = fn(props)
    while (effects.length) effects.shift()()
    return tree
  }
  const texts = (el) => {
    if (typeof el === 'string') return [el]
    if (!el || typeof el !== 'object') return []
    return (el.children || []).flatMap(texts)
  }
  const findAll = (el, pred, out = []) => {
    if (!el || typeof el !== 'object') return out
    if (pred(el)) out.push(el)
    for (const c of (el.children || [])) findAll(c, pred, out)
    return out
  }
  const hasClass = (el, cls) => typeof el?.props?.className === 'string' && el.props.className.split(/\s+/).includes(cls)
  return { ui, render, texts, findAll, hasClass, getIntervals: () => intervals }
}

const offUi = await runUiTest(false)
offUi.render(offUi.ui.OrchestratorChipBody, { sessionIdProp: 's1', slot: 'right' })
await idle()
const offTree = offUi.render(offUi.ui.OrchestratorChipBody, { sessionIdProp: 's1', slot: 'right' })
t('OrchestratorChip 在 enabled=false 时返回 null', offTree === null)

const onUi = await runUiTest(true, { chipPosition: 'right' })
onUi.render(onUi.ui.OrchestratorChipBody, { sessionIdProp: 's1', slot: 'right' })
await idle()
const onTree = onUi.render(onUi.ui.OrchestratorChipBody, { sessionIdProp: 's1', slot: 'right' })
t('OrchestratorChip 在 enabled=true 且 slot 匹配时渲染编排开关胶囊', onUi.texts(onTree).some((s) => s.includes('编排')))

const inactiveSlotUi = await runUiTest(true, { chipPosition: 'right' })
inactiveSlotUi.render(inactiveSlotUi.ui.OrchestratorChipBody, { sessionIdProp: 's1', slot: 'left' })
await idle()
const inactiveTree = inactiveSlotUi.render(inactiveSlotUi.ui.OrchestratorChipBody, { sessionIdProp: 's1', slot: 'left' })
t('OrchestratorChip 非激活槽位返回 null 且不创建轮询定时器',
  inactiveTree === null && inactiveSlotUi.getIntervals() === 0,
  `intervals=${inactiveSlotUi.getIntervals()}`)

const leftSlotUi = await runUiTest(true, { chipPosition: 'left' })
leftSlotUi.render(leftSlotUi.ui.OrchestratorChipBody, { sessionIdProp: 's1', slot: 'left' })
await idle()
const leftTree = leftSlotUi.render(leftSlotUi.ui.OrchestratorChipBody, { sessionIdProp: 's1', slot: 'left' })
t('OrchestratorChip 在 chipPosition=left 时渲染于左侧槽位',
  leftTree !== null && leftSlotUi.texts(leftTree).some((s) => s.includes('编排')))

const tabUi = await runUiTest(true)
tabUi.render(tabUi.ui.OrchestratorTab)
await idle()
await idle()
const tabTree = tabUi.render(tabUi.ui.OrchestratorTab)
const tabTexts = tabUi.texts(tabTree)
t('OrchestratorTab 渲染双栏模型分配、推荐配对、位置开关与思考强度按钮组',
  tabUi.findAll(tabTree, (n) => tabUi.hasClass(n, 'dmp-orch-grid')).length === 1 &&
  tabUi.findAll(tabTree, (n) => tabUi.hasClass(n, 'dmp-orch-card')).length === 2 &&
  tabUi.findAll(tabTree, (n) => tabUi.hasClass(n, 'dmp-seg-group')).length >= 3 &&
  tabUi.findAll(tabTree, (n) => tabUi.hasClass(n, 'dmp-seg-btn')).length >= 8 &&
  tabUi.findAll(tabTree, (n) => tabUi.hasClass(n, 'dmp-combo-btn')).length === 2 &&
  tabTexts.some((s) => s.includes('规划模型')) &&
  tabTexts.some((s) => s.includes('执行模型')) &&
  tabTexts.some((s) => s.includes('规划期只读保护')) &&
  tabTexts.some((s) => s.includes('保存配置')) &&
  tabTexts.some((s) => s.includes('输入框右侧')) &&
  tabTexts.some((s) => s.includes('输入框左侧')) &&
  tabTexts.some((s) => s.includes('一键推荐配对')) &&
  tabTexts.some((s) => s.includes('性价比推荐')),
  JSON.stringify(tabTexts.slice(0, 40)))

// 验证点击一键推荐配对：若当前草稿已等于第 1 组推荐则立即切换到第 2 组并提示「● 未保存」，再点继续轮换
const recBtns = tabUi.findAll(tabTree, (n) => tabUi.hasClass(n, 'dmp-orch-rec'))
const firstPairLabel = tabUi.texts(recBtns[0]).join(' ')
recBtns[0]?.props?.onClick?.()
const afterRecTree = tabUi.render(tabUi.ui.OrchestratorTab)
const afterRecBtns = tabUi.findAll(afterRecTree, (n) => tabUi.hasClass(n, 'dmp-orch-rec'))
const secondPairLabel = tabUi.texts(afterRecBtns[0]).join(' ')
t('点击一键推荐配对更新草稿、自动切换下一组候选并提示未保存修改',
  tabUi.texts(afterRecTree).some((s) => s.includes('● 未保存')) &&
  afterRecBtns.length >= 1 &&
  secondPairLabel !== firstPairLabel &&
  tabUi.texts(afterRecTree).some((s) => s.includes('2/')))

// 验证「换一批」按钮可切换推荐候选
const shuffleBtn = tabUi.findAll(afterRecTree, (n) => n.type === 'button' && tabUi.texts(n).includes('换一批'))[0]
t('推荐区域包含「换一批」按钮并可切换候选', Boolean(shuffleBtn))
shuffleBtn?.props?.onClick?.()
const afterShuffleTree = tabUi.render(tabUi.ui.OrchestratorTab)
const afterShuffleBtns = tabUi.findAll(afterShuffleTree, (n) => tabUi.hasClass(n, 'dmp-orch-rec'))
t('点击「换一批」后推荐卡片文案发生变化',
  tabUi.texts(afterShuffleBtns[0]).join(' ') !== secondPairLabel)

// 验证打开可搜索模型下拉框并按关键词过滤
const comboBtns = tabUi.findAll(afterRecTree, (n) => tabUi.hasClass(n, 'dmp-combo-btn'))
comboBtns[0]?.props?.onClick?.()
const openComboTree = tabUi.render(tabUi.ui.OrchestratorTab)
const searchInput = tabUi.findAll(openComboTree, (n) => n.type === 'input' && String(n.props?.placeholder || '').includes('搜索模型'))[0]
searchInput?.props?.onChange?.({ target: { value: 'Flash' } })
const filteredTree = tabUi.render(tabUi.ui.OrchestratorTab)
const comboItems = tabUi.findAll(filteredTree, (n) => tabUi.hasClass(n, 'dmp-combo-item'))
t('可搜索模型下拉框支持打开并按关键词过滤',
  Boolean(searchInput) &&
  comboItems.length === 1 &&
  tabUi.texts(comboItems[0]).some((s) => s.includes('GLM-5.3 Flash')),
  `items=${comboItems.length}`)

/* ── 5. DSH Desktop 契约回归：agent.model.select + tools.restrict + exit notice + 全局关闭 ── */
{
  const mHome = mkdtempSync(join(tmpdir(), 'dmp-orch-modern-home-'))
  const mDsh = mkdtempSync(join(tmpdir(), 'dmp-orch-modern-dsh-'))
  try {
    const baseHost = makeMockHost()
    const makeModernAgent = (id, initialModel) => {
      const listeners = new Map()
      const session = { id }
      let currentModel = { ...initialModel }
      const injected = []
      const restrictions = new Set()
      const selectHistory = []
      const addListener = (ev, fn, opts) => {
        if (!listeners.has(ev)) listeners.set(ev, [])
        const arr = listeners.get(ev)
        const entry = { fn, prepend: !!opts?.prepend }
        if (entry.prepend) arr.unshift(entry)
        else arr.push(entry)
        return () => {
          const i = arr.indexOf(entry)
          if (i >= 0) arr.splice(i, 1)
        }
      }
      const agent = {
        id,
        session,
        listeners,
        injected,
        restrictions,
        selectHistory,
        model: {
          current: () => ({ ...currentModel }),
          select: (sel) => {
            currentModel = { ...sel }
            selectHistory.push({ ...sel })
          },
        },
        inject: (msg) => {
          injected.push(msg)
        },
        ctx: {
          on: (ev, fn, opts) => addListener(ev, fn, opts),
          tools: {
            restrict: (filter) => {
              const token = { ...filter }
              restrictions.add(token)
              return () => restrictions.delete(token)
            },
          },
        },
        isToolDenied: (name) => {
          for (const r of restrictions) {
            if (Array.isArray(r.deny) && r.deny.includes(name)) return true
          }
          return false
        },
        runStrictRequest: async () => {
          const selection = { ...currentModel }
          const arr = (listeners.get('agent/request') || []).slice()
          const next = () => {
            const item = arr.shift()
            if (!item) return Promise.resolve({ ...selection })
            return Promise.resolve(item.fn({ agent, turn: 1, step: 1, signal: new AbortController().signal }, next))
          }
          const proposed = await next()
          if (proposed.provider !== selection.provider || proposed.model !== selection.model) {
            throw new Error(`agent/request proposed "${proposed.provider}/${proposed.model}" after step preparation fixed "${selection.provider}/${selection.model}"`)
          }
          if (proposed.reasoningEffort !== selection.reasoningEffort) {
            throw new Error(`agent/request proposed reasoningEffort "${proposed.reasoningEffort}" after step preparation fixed "${selection.reasoningEffort}"`)
          }
          return proposed
        },
      }
      const runList = (map, event, ...args) => {
        for (const item of (map.get(event) || []).slice()) item.fn(...args)
      }
      runList(baseHost.rootListeners, 'agent/created', { agent })
      return agent
    }

    const ctrl = createLocalControl({ modelHome: mHome, dshHome: mDsh })
    ctrl.orchestrator.attachHost(baseHost.ctx)
    await ctrl.orchestrator.ensureLoaded()
    await ctrl.handle('POST', '/orchestrator/config', {
      enabled: true,
      preset: {
        id: 'default',
        name: 'Modern Test',
        planner: { provider: 'p-plan', model: 'plan-big', effort: 'high' },
        executor: { provider: 'p-exec', model: 'exec-fast', effort: 'xhigh' },
        readOnlyPlanner: true,
        plannerShellMode: 'readonly',
        reviewEverySteps: 2,
        maxReplans: 3,
      },
    }, 'zh')

    const mAgent = makeModernAgent('m-sess', { provider: 'orig-prov', model: 'orig-model', reasoningEffort: 'low' })
    const neverAgent = makeModernAgent('m-never', { provider: 'orig-prov', model: 'orig-model', reasoningEffort: 'low' })

    t('DSH Desktop: 未启用编排的会话通过 tools.restrict 屏蔽 dmp_* 工具',
      mAgent.isToolDenied(EXIT_PLAN_TOOL) && mAgent.isToolDenied(ENTER_PLAN_TOOL))

    // 关闭从未开启过的会话不应注入 [orchestrator disabled] 通知
    await ctrl.handle('POST', '/orchestrator/session', { sessionId: 'm-never', active: false }, 'zh')
    t('DSH Desktop: 关闭从未开启过的会话不注入退出通知', neverAgent.injected.length === 0)

    // 开启会话：解除 tools.restrict，保存原模型，并通过 agent.model.select 切到 Planner
    await ctrl.handle('POST', '/orchestrator/session', { sessionId: 'm-sess', active: true }, 'zh')
    const reqPlan = await mAgent.runStrictRequest()
    t('DSH Desktop: 开启会话后解除工具屏蔽并经 agent.model.select 切到 Planner（不触发 agent/request 报错）',
      !mAgent.isToolDenied(EXIT_PLAN_TOOL) &&
      !mAgent.isToolDenied(ENTER_PLAN_TOOL) &&
      reqPlan.provider === 'p-plan' &&
      reqPlan.model === 'plan-big' &&
      reqPlan.reasoningEffort === 'high')

    // 切到执行期：经 agent.model.select 切到 Executor 并剥离不支持的 effort
    await baseHost.registeredTools.get(EXIT_PLAN_TOOL).execute({ plan: '1. edit\n2. verify' }, { agent: mAgent })
    const reqExec = await mAgent.runStrictRequest()
    t('DSH Desktop: exit_plan_mode 经 agent.model.select 切到 Executor 且剥离不支持档位',
      reqExec.provider === 'p-exec' &&
      reqExec.model === 'exec-fast' &&
      reqExec.reasoningEffort === undefined)

    // 手动交回规划期：切回 Planner
    await baseHost.registeredTools.get(ENTER_PLAN_TOOL).execute({ reason: 'need review', category: 'decision' }, { agent: mAgent })
    const reqReplan = await mAgent.runStrictRequest()
    t('DSH Desktop: enter_plan_mode 经 agent.model.select 切回 Planner',
      reqReplan.provider === 'p-plan' && reqReplan.model === 'plan-big' && reqReplan.reasoningEffort === 'high')

    // 定期复核 + 用户插话 + turn/end 均保持契约不抛错且切回 Planner
    await baseHost.registeredTools.get(EXIT_PLAN_TOOL).execute({ plan: 'run steps' }, { agent: mAgent })
    baseHost.emitSessionEvent(mAgent, { type: 'step/end' })
    baseHost.emitSessionEvent(mAgent, { type: 'step/end' })
    const reqSched = await mAgent.runStrictRequest()
    await baseHost.registeredTools.get(EXIT_PLAN_TOOL).execute({ plan: 'continue' }, { agent: mAgent })
    baseHost.emitInbox(mAgent, { source: { kind: 'user' }, content: [{ type: 'text', text: 'steer' }] })
    const reqSteer = await mAgent.runStrictRequest()
    baseHost.emitSessionEvent(mAgent, { type: 'turn/end' })
    const reqReset = await mAgent.runStrictRequest()
    t('DSH Desktop: 定期复核/用户插话/turn-end 均切回 Planner 且不违反 preStep 模型锁定',
      reqSched.provider === 'p-plan' &&
      reqSteer.provider === 'p-plan' &&
      reqReset.provider === 'p-plan')

    // 关闭当前会话：重新屏蔽 dmp_*、立刻放行写工具、恢复原模型、注入一次性退出通知
    await ctrl.handle('POST', '/orchestrator/session', { sessionId: 'm-sess', active: false }, 'zh')
    const afterOffCur = mAgent.model.current()
    t('DSH Desktop: 关闭会话后屏蔽 dmp_*、放行写工具、恢复原模型并注入退出通知',
      mAgent.isToolDenied(EXIT_PLAN_TOOL) &&
      mAgent.isToolDenied(ENTER_PLAN_TOOL) &&
      baseHost.checkGuard({ name: 'write', agent: mAgent }) === undefined &&
      baseHost.checkGuard({ name: 'edit', agent: mAgent }) === undefined &&
      baseHost.checkGuard({ name: 'apply_patch', agent: mAgent }) === undefined &&
      afterOffCur.provider === 'orig-prov' &&
      afterOffCur.model === 'orig-model' &&
      afterOffCur.reasoningEffort === 'low' &&
      mAgent.injected.length === 1 &&
      mAgent.injected[0].content?.[0]?.text?.includes('[orchestrator disabled]'))

    // 再次开启后直接关闭全局总开关：同样恢复原模型并注入退出通知
    await ctrl.handle('POST', '/orchestrator/session', { sessionId: 'm-sess', active: true }, 'zh')
    await ctrl.handle('POST', '/orchestrator/config', { enabled: false }, 'zh')
    const afterGlobalCur = mAgent.model.current()
    t('DSH Desktop: 关闭全局总开关后恢复原模型、注入退出通知并卸载全部守卫与工具',
      afterGlobalCur.provider === 'orig-prov' &&
      afterGlobalCur.model === 'orig-model' &&
      mAgent.injected.length === 2 &&
      baseHost.registeredTools.size === 0 &&
      baseHost.guards.length === 0 &&
      baseHost.promptSections.size === 0)

    await ctrl.close()
  } finally {
    rmSync(mHome, { recursive: true, force: true })
    rmSync(mDsh, { recursive: true, force: true })
  }
}

/* ── 6. client.js 竞态回归：过期的 6s status 轮询不得覆盖刚切换的开关状态 ── */
{
  let ui, cursor
  const state = [], effects = []
  let resolveStaleGet = null
  const react = {
    Component: class {},
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (current) => ({ current }),
    useState(initial) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], (v) => { state[i] = typeof v === 'function' ? v(state[i]) : v }]
    },
    useEffect(fn) {
      if (state[cursor++] == null) { state[cursor - 1] = true; effects.push(fn) }
    },
  }
  const makeStatus = (active) => ({
    ok: true,
    enabled: true,
    chipPosition: 'right',
    activePresetId: 'default',
    presets: [{ id: 'default', name: 'Default', planner: { provider: 'p-plan', model: 'plan-big', effort: 'high' }, executor: { provider: 'p-exec', model: 'exec-fast', effort: 'medium' }, configured: true }],
    session: { sessionId: 's1', active, presetId: 'default', phase: 'plan', execSteps: 0, replanCount: 0, maxReplans: 3, configured: true },
  })
  let getCount = 0
  const fetch = async (_url, init) => {
    const call = JSON.parse(init.body)
    if (call.method === 'GET' && call.path.startsWith('/orchestrator/status')) {
      getCount++
      if (getCount === 1) return Response.json(makeStatus(true))
      return new Promise((resolve) => { resolveStaleGet = () => resolve(Response.json(makeStatus(true))) })
    }
    if (call.method === 'POST' && call.path === '/orchestrator/session') {
      return Response.json(makeStatus(false))
    }
    return Response.json({ ok: true })
  }
  runInNewContext(uiSrc, {
    window: { __ModuleLoader__: { load({ factory }) { ui = factory(() => react) } }, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} },
    document: { documentElement: { lang: 'zh' }, addEventListener: () => {}, removeEventListener: () => {}, getElementById: () => ({}), head: { appendChild: () => {} }, createElement: () => ({}) },
    localStorage: { getItem: () => JSON.stringify({ sessionId: 's1' }) },
    navigator: { language: 'zh-CN' },
    fetch,
    console,
    URL,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  })
  const render = () => {
    cursor = 0
    const out = ui.OrchestratorChipBody({ sessionIdProp: 's1', slot: 'right' })
    while (effects.length) effects.shift()()
    return out
  }
  const texts = (el) => typeof el === 'string' ? [el] : (!el || typeof el !== 'object') ? [] : (el.children || []).flatMap(texts)
  const findAll = (el, pred, out = []) => {
    if (!el || typeof el !== 'object') return out
    if (pred(el)) out.push(el)
    for (const c of (el.children || [])) findAll(c, pred, out)
    return out
  }

  render()
  await idle()
  const t1 = render()
  // 点开弹窗触发第 2 次 GET（挂起模拟慢轮询）
  const chipBtn = findAll(t1, (n) => n.type === 'button' && String(n.props?.className || '').includes('dmp-chip-btn'))[0]
  chipBtn.props.onClick()
  const tOpen = render()
  // 用户点开关关闭会话
  const sw = findAll(tOpen, (n) => typeof n.props?.onClick === 'function' && n.type !== 'button')[0]
  sw.props.onClick()
  await idle()
  // 此刻旧的 GET 才慢吞吞返回 active=true
  resolveStaleGet?.()
  await idle()
  const tAfter = render()
  t('OrchestratorChip 忽略在切换开关前发起的过期 status 响应',
    texts(tAfter).some((s) => s.includes('编排')) && texts(tAfter).some((s) => s.includes('未开启')))
}

// 11) OrchestratorChip 颜色状态（灰/蓝/绿/琥珀）与 2.5s 轮询间隔 ----------
{
  const stateCases = [
    { name: '未开启(灰)', sess: { active: false, phase: 'plan', configured: true }, cls: null, tag: '未开启', tagCls: 'dmp-tag ' },
    { name: '规划(蓝)', sess: { active: true, phase: 'plan', configured: true }, cls: 'dmp-chip-orch-plan', tag: '规划', tagCls: 'dmp-tag accent' },
    { name: '执行(绿)', sess: { active: true, phase: 'execute', configured: true }, cls: 'dmp-chip-orch-exec', tag: '执行', tagCls: 'dmp-tag ok' },
    { name: '复核重规划(琥珀)', sess: { active: true, phase: 'plan', configured: true, reviewReason: 'executor-handback', replanCount: 1 }, cls: 'dmp-chip-orch-warn', tag: '复核', tagCls: 'dmp-tag warn' },
    { name: '执行期告警(琥珀优先于绿)', sess: { active: true, phase: 'execute', configured: true, lastWarning: '切换失败' }, cls: 'dmp-chip-orch-warn', tag: '告警', tagCls: 'dmp-tag warn' },
    { name: '未配置(琥珀)', sess: { active: true, phase: 'plan', configured: false }, cls: 'dmp-chip-orch-warn', tag: '未配置', tagCls: 'dmp-tag warn' },
  ]
  const intervals = []
  const runCase = async (sc) => {
    let ui = null
    let cursor = 0
    const state = []
    const effects = []
    const react = {
      Component: class {},
      Fragment: 'fragment',
      createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
      useRef: (init) => { const i = cursor++; if (state[i] === undefined) state[i] = { current: init }; return state[i] },
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useState: (init) => {
        const i = cursor++
        if (state[i] === undefined) state[i] = typeof init === 'function' ? init() : init
        return [state[i], (v) => { state[i] = typeof v === 'function' ? v(state[i]) : v }]
      },
      useEffect(fn, deps) {
        const i = cursor++
        const prev = state[i]
        const changed = !prev || !Array.isArray(deps) || !Array.isArray(prev) || deps.length !== prev.length || deps.some((v, k) => v !== prev[k])
        if (changed) { state[i] = Array.isArray(deps) ? deps.slice() : true; effects.push(fn) }
      },
    }
    const statusObj = {
      ok: true,
      enabled: true,
      chipPosition: 'right',
      activePresetId: 'default',
      presets: [{ id: 'default', name: 'Default', planner: { provider: 'p-plan', model: 'plan-big', effort: 'high' }, executor: { provider: 'p-exec', model: 'exec-fast', effort: 'medium' }, configured: sc.sess.configured }],
      session: { sessionId: 's1', presetId: 'default', execSteps: 0, replanCount: 0, maxReplans: 3, reviewReason: '', lastWarning: '', ...sc.sess },
    }
    runInNewContext(uiSrc, {
      window: { __ModuleLoader__: { load({ factory }) { ui = factory(() => react) } }, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} },
      document: { documentElement: { lang: 'zh' }, hidden: false, addEventListener: () => {}, removeEventListener: () => {}, getElementById: () => ({}), head: { appendChild: () => {} }, createElement: () => ({}) },
      localStorage: { getItem: () => JSON.stringify({ sessionId: 's1' }) },
      navigator: { language: 'zh-CN' },
      fetch: async () => Response.json(statusObj),
      console,
      URL,
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
      setInterval: (_fn, ms) => { intervals.push(ms); return intervals.length },
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    })
    const render = () => {
      cursor = 0
      const out = ui.OrchestratorChipBody({ sessionIdProp: 's1', slot: 'right' })
      while (effects.length) effects.shift()()
      return out
    }
    const findAll = (el, pred, out = []) => {
      if (!el || typeof el !== 'object') return out
      if (pred(el)) out.push(el)
      for (const c of (el.children || [])) findAll(c, pred, out)
      return out
    }
    const texts = (el) => typeof el === 'string' ? [el] : (!el || typeof el !== 'object') ? [] : (el.children || []).flatMap(texts)
    render()
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    const t1 = render()
    const chipBtn = findAll(t1, (n) => n.type === 'button' && String(n.props?.className || '').includes('dmp-chip-btn'))[0]
    chipBtn.props.onClick()
    const tOpen = render()
    const tagNode = findAll(tOpen, (n) => n.type === 'span' && String(n.props?.className || '').startsWith('dmp-tag'))[0]
    return {
      chipCls: String(chipBtn?.props?.className || ''),
      tip: String(chipBtn?.props?.title || ''),
      tagCls: String(tagNode?.props?.className || ''),
      tagText: texts(tagNode).join(''),
    }
  }
  for (const sc of stateCases) {
    const r = await runCase(sc)
    const clsOk = sc.cls
      ? r.chipCls.includes(sc.cls)
      : (!r.chipCls.includes('dmp-chip-orch-plan') && !r.chipCls.includes('dmp-chip-orch-exec') && !r.chipCls.includes('dmp-chip-orch-warn'))
    t(`OrchestratorChip 状态颜色: ${sc.name}`, clsOk && r.tagCls === sc.tagCls && r.tagText === sc.tag && r.tip.includes(sc.tag))
  }
  t('OrchestratorChip 启用后改为 SSE 实时推送 + 10000ms 兜底轮询', intervals.includes(10000) && !intervals.includes(2500))
}

// 纯问答前置直连执行模型（qaDirectToExecutor）单元测试 + 端到端集成测试
{
  t('isLikelyPureQa 默认识别纯问答/问候/概念解释',
    isLikelyPureQa({ content: '什么是 KV 缓存？' }) === true &&
    isLikelyPureQa({ content: '你好' }) === true &&
    isLikelyPureQa({ content: 'What is the difference between TCP and UDP?' }) === true &&
    isLikelyPureQa({ content: [{ type: 'text', text: '解释一下防抖和节流的区别' }] }) === true)
  t('isLikelyPureQa 拦截代码修改/报错/路径/代码块/附件/长文本',
    isLikelyPureQa({ content: '帮我修改一下这个按钮样式' }) === false &&
    isLikelyPureQa({ content: '为什么 core/orchestrator.js 报错了？' }) === false &&
    isLikelyPureQa({ content: '运行一下测试' }) === false &&
    isLikelyPureQa({ content: '解释这段代码\n```js\nconst a = 1\n```' }) === false &&
    isLikelyPureQa({ content: [{ type: 'text', text: '这是什么' }, { type: 'image', url: 'x' }] }) === false &&
    isLikelyPureQa({ content: '是什么'.repeat(150) }) === false &&
    isLikelyPureQa({ content: '' }) === false &&
    isLikelyPureQa({ content: 'fix this bug?' }) === false &&
    isLikelyPureQa({ content: '请你修改标题' }) === false)

  const directPrompt = buildExecutorPrompt(undefined, { directQa: true })
  const normalExecPrompt = buildExecutorPrompt(undefined, { directQa: false })
  t('buildExecutorPrompt(directQa) 包含交回规划说明且不引用 dmp_exit_plan_mode',
    directPrompt.includes('Direct Q&A Mode') &&
    directPrompt.includes(ENTER_PLAN_TOOL) &&
    !directPrompt.includes('preceding `dmp_exit_plan_mode`') &&
    normalExecPrompt.includes('preceding `dmp_exit_plan_mode`'))

  const qaTmp = mkdtempSync(join(tmpdir(), 'dmp-orch-qa-'))
  try {
    const host = makeMockHost()
    const orch = createOrchestrator({ modelHome: qaTmp, dshHome: qaTmp, getFallbackModels: () => [] })
    orch.attachHost(host.ctx)
    await orch.ensureLoaded()
    const defNorm = normalizeOrchestratorConfig({})
    t('normalizeOrchestratorConfig 默认 qaDirectToExecutor=false', defNorm.presets[0].qaDirectToExecutor === false)

    await orch.updateConfig({
      enabled: true,
      defaultSessionActive: true,
      presets: [{
        id: 'default',
        name: 'Default',
        planner: { provider: 'p-plan', model: 'plan-big', effort: 'high' },
        executor: { provider: 'p-exec', model: 'exec-fast', effort: 'medium' },
        qaDirectToExecutor: true,
      }],
    })
    const agent = host.createAgent('qa-s1')
    const selections = []
    agent.model = {
      current: () => selections[selections.length - 1] || { provider: 'p-plan', model: 'plan-big' },
      select: (sel) => { selections.push(sel) },
    }
    await idle()
    const lastSel = () => selections[selections.length - 1]
    const emitUser = (text) => host.emitInbox(agent, { source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const promptSec = host.promptSections.get('dsh-model-providers:orchestrator')

    // 1) 纯问答直连执行模型，不走规划模型
    emitUser('什么是 KV 缓存？')
    const stQa = orch.getStatus('qa-s1').session
    t('qaDirectToExecutor 命中纯问答直接切执行模型',
      stQa.phase === 'execute' && stQa.reviewReason === 'qa-direct' && lastSel()?.provider === 'p-exec' && lastSel()?.model === 'exec-fast')
    t('qa-direct 注入精简直答提示词', promptSec.text({ agent }).includes('Direct Q&A Mode'))

    // 2) 执行模型仍可通过 dmp_enter_plan_mode 交回规划模型
    const enterTool = host.registeredTools.get(ENTER_PLAN_TOOL)
    const hb = await enterTool.execute({ reason: 'Actually needs architecture review', category: 'decision' }, { agent })
    t('qa-direct 允许交回规划模型', hb.ok === true && orch.getStatus('qa-s1').session.phase === 'plan')

    // 3) turn/end 重置为 plan，下一轮代码/报错任务留在规划模型
    host.emitSessionEvent(agent, { type: 'turn/end' })
    emitUser('帮我修复登录报错并跑测试')
    const stCode = orch.getStatus('qa-s1').session
    t('qaDirectToExecutor 遇到改代码/报错留在规划模型',
      stCode.phase === 'plan' && stCode.reviewReason === '' && lastSel()?.provider === 'p-plan' && lastSel()?.model === 'plan-big')

    // 4) 关闭 qaDirectToExecutor 时，纯问答仍留在规划模型
    await orch.updateConfig({
      enabled: true,
      defaultSessionActive: true,
      presets: [{
        id: 'default',
        name: 'Default',
        planner: { provider: 'p-plan', model: 'plan-big', effort: 'high' },
        executor: { provider: 'p-exec', model: 'exec-fast', effort: 'medium' },
        qaDirectToExecutor: false,
      }],
    })
    host.emitSessionEvent(agent, { type: 'turn/end' })
    emitUser('什么是 KV 缓存？')
    t('qaDirectToExecutor=false 时纯问答留在规划模型',
      orch.getStatus('qa-s1').session.phase === 'plan' && lastSel()?.provider === 'p-plan')

    // 5) client.js 含开关与代价提示
    const uiSrc = readFileSync(join(process.cwd(), 'client.js'), 'utf8')
    t('client.js 包含 qaDirectToExecutor 开关、弹窗与代价说明',
      uiSrc.includes('qaDirectToExecutor') &&
      uiSrc.includes('orch_qa_direct') &&
      uiSrc.includes('纯问答前置直连执行模型') &&
      uiSrc.includes('误判与重跑代价') &&
      uiSrc.includes('KV 缓存冷启动'))

    orch.dispose()
  } finally {
    rmSync(qaTmp, { recursive: true, force: true })
  }
}

console.log(`ORCHESTRATOR RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
