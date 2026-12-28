// tests/vision-bridge.mjs — 双层视觉桥接（网关透明转写 + SHA-256 确定性缓存 + dmp_inspect_image 工具）回归测试
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import {
  createVisionBridge,
  INSPECT_IMAGE_TOOL,
  TEST_PNG_DATA_URL,
  normalizeVisionBridgeConfig,
} from '../core/vision-bridge.js'
import { createLocalGateway } from '../core/local-gateway.js'
import { createLocalControl } from '../core/control.js'
import { insertProviders } from '../core/dsh-sync.js'
import { isBlockedPlannerTool } from '../core/orchestrator.js'

const require = createRequire(import.meta.url)

let pass = 0
let fail = 0
const t = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra) }
}

/* ── 1. 配置规范化 ── */
{
  const c = normalizeVisionBridgeConfig({
    enabled: true,
    primaryModel: 'vlm/primary',
    fallbackModel: 'vlm/fallback',
    mode: 'invalid',
    maxConcurrency: 99,
    maxOutputTokens: 10,
    timeoutMs: 1000,
  })
  t('normalizeVisionBridgeConfig 正确钳制边界与默认值',
    c.enabled === true &&
    c.enableTool === true &&
    c.exposeImageToDsh === true &&
    c.mode === 'auto' &&
    c.maxConcurrency === 6 &&
    c.maxOutputTokens === 256 &&
    c.timeoutMs === 5000,
    JSON.stringify(c))
}

/* ── 2. dsh-sync bridgeImages 选项 ── */
{
  const patch = '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers: {}\n'
  const prov = [{ key: 'dsh-model-txt', id: 'txt', label: '[国内] Txt', models: [{ id: 'txt/plain', name: 'Plain' }] }]
  const off = insertProviders(patch, prov, 9934, { bridgeImages: false })
  const on = insertProviders(patch, prov, 9934, { bridgeImages: true })
  t('dsh-sync bridgeImages=false 不添加 - image，bridgeImages=true 放行 - image',
    !off.includes('- image') && on.includes('- image'))
}

/* ── 3. Orchestrator 规划期只读放行 dmp_inspect_image ── */
{
  const blocked = isBlockedPlannerTool(INSPECT_IMAGE_TOOL, { question: 'ocr?' }, { readOnlyPlanner: true, plannerShellMode: 'readonly' })
  t('Orchestrator 规划期只读护栏放行 dmp_inspect_image', blocked === undefined, String(blocked))
}

/* ── 4. 端到端：第一层网关透明桥接 + 确定性缓存 + 原生透传 + 主备回退 + Responses + 第二层工具 ── */
const modelHome = mkdtempSync(join(tmpdir(), 'dmp-vb-mh-'))
const dshHome = mkdtempSync(join(tmpdir(), 'dmp-vb-dh-'))
const profDir = join(dshHome, 'profiles', 'desktop')
mkdirSync(profDir, { recursive: true })
writeFileSync(join(profDir, 'cordis.patch.yml'), '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers: {}\n', 'utf8')

let upstream = null
let gw = null
let ctrl = null

try {
  let primaryShouldFail = false
  let deepShouldFail = false
  let primaryCalls = 0
  let deepCalls = 0
  let vlmCalls = 0
  const seenRequests = []
  let vlmSeq = 0

  upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    seenRequests.push({ url: req.url, body })

    if (req.url === '/v1/responses') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'not found' } }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      if (body.model === 'vlm-sse-only') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.end('data:' + JSON.stringify({ id: 'sse-1', model: 'vlm-sse-only', choices: [{ index: 0, delta: { content: 'OK ' } }] }) + '\n\n' +
          'data:' + JSON.stringify({ id: 'sse-1', model: 'vlm-sse-only', choices: [{ index: 0, delta: { content: 'blue 32x32' }, finish_reason: 'stop' }] }) + '\n\n' +
          'data:[DONE]\n\n')
        return
      }
      if (body.model === 'vlm-blocked') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          code: 11128,
          msg: 'request illegal',
          displayMsg: { en: 'Request blocked', zh: '请求被拦截，请重新发送' },
          displayTips: { en: 'Failed channel verification', zh: '这次调用没通过渠道校验，可能不是官方客户端发出的。' },
        }))
        return
      }
      if (body.model === 'vlm-deep') {
        vlmCalls++
        deepCalls++
        if (deepShouldFail) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'deep overloaded' } }))
          return
        }
        vlmSeq++
        const userText = Array.isArray(body.messages?.[1]?.content)
          ? (body.messages[1].content.find((p) => p.type === 'text')?.text || '')
          : ''
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'deep-' + vlmSeq,
          model: 'vlm-deep',
          choices: [{ index: 0, message: { role: 'assistant', content: `细读OCR#${vlmSeq}（${userText.slice(0, 120)}）` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 80, completion_tokens: 35 },
        }))
        return
      }
      if (body.model === 'vlm-primary') {
        vlmCalls++
        primaryCalls++
        if (primaryShouldFail) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'primary overloaded' } }))
          return
        }
        vlmSeq++
        const userText = Array.isArray(body.messages?.[1]?.content)
          ? (body.messages[1].content.find((p) => p.type === 'text')?.text || '')
          : ''
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'vlm-' + vlmSeq,
          model: 'vlm-primary',
          choices: [{ index: 0, message: { role: 'assistant', content: `蓝色1x1图片#${vlmSeq}（${userText.slice(0, 120)}）` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 50, completion_tokens: 20 },
        }))
        return
      }
      if (body.model === 'vlm-fallback') {
        vlmCalls++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'vlm-fb',
          model: 'vlm-fallback',
          choices: [{ index: 0, message: { role: 'assistant', content: '备用视觉解析结果：OK blue' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 40, completion_tokens: 15 },
        }))
        return
      }
      // 主模型（text-only 或 native-vision）直接回显收到的 messages JSON
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'main-1',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(body.messages) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 30 },
      }))
      return
    }
    res.writeHead(404); res.end()
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port

  const gwKey = 'dmp-vb-test-key'
  writeFileSync(join(modelHome, 'secrets.json'), JSON.stringify({
    gatewayKey: gwKey,
    apikeys: { mockvb: { key: 'sk-vb', base: `http://127.0.0.1:${upPort}/v1` } },
  }))
  writeFileSync(join(modelHome, 'config.json'), JSON.stringify({ port: 0, autoSyncDsh: true, disabledSources: [] }))
  writeFileSync(join(modelHome, 'engine.yaml'), [
    'config-version: 8',
    'api-keys:',
    '  openai-compatibility:',
    '    - name: mockvb',
    `      base-url: http://127.0.0.1:${upPort}/v1`,
    '      keys:',
    '        - api-key: sk-vb',
    '      models:',
    '        - name: text-only',
    '          alias: mockvb/text-only',
    '        - name: vlm-primary',
    '          alias: mockvb/vlm-primary',
    '          input-modalities:',
    '            - text',
    '            - image',
    '        - name: vlm-deep',
    '          alias: mockvb/vlm-deep',
    '          input-modalities:',
    '            - text',
    '            - image',
    '        - name: vlm-fallback',
    '          alias: mockvb/vlm-fallback',
    '          input-modalities:',
    '            - text',
    '            - image',
    '        - name: vlm-blocked',
    '          alias: mockvb/vlm-blocked',
    '          input-modalities:',
    '            - text',
    '            - image',
    '        - name: vlm-sse-only',
    '          alias: mockvb/vlm-sse-only',
    '          input-modalities:',
    '            - text',
    '            - image',
  ].join('\n'))

  gw = createLocalGateway({ modelHome, dshHome, port: 0, applyEnv: false })
  const st = await gw.start()
  ctrl = createLocalControl({ modelHome, dshHome, profileDir: profDir, localGateway: gw })

  // 挂载模拟 DSH 宿主以测试第二层工具挂载/卸载
  const registeredTools = new Map()
  const registeredSections = new Map()
  const mockHostCtx = {
    inject (_deps, fn) {
      fn({
        tools: {
          register (def) {
            registeredTools.set(def.name, def)
            return () => { registeredTools.delete(def.name) }
          },
        },
        systemPrompt: {
          section (sec) {
            registeredSections.set(sec.name, sec)
            return () => { registeredSections.delete(sec.name) }
          },
        },
        effect () {},
      })
    },
  }
  ctrl.visionBridge.attachHost(mockHostCtx)

  // 校验 JSON Schema 与真实 @deepseek-ai/dsh-tools 兼容（若已安装）
  const dshToolsPath = 'C:\\Users\\mumu\\.dsh\\dsh-browser\\node_modules\\.pnpm\\node_modules\\@deepseek-ai\\dsh-tools'
  if (existsSync(dshToolsPath)) {
    const toolsMod = require(dshToolsPath)
    if (typeof toolsMod.assertSupportedJsonSchema === 'function') {
      const def = ctrl.visionBridge.buildInspectTool()
      toolsMod.assertSupportedJsonSchema(def.parameters)
      toolsMod.assertSupportedJsonSchema(def.output.schema)
      t('dmp_inspect_image schema 通过真实 @deepseek-ai/dsh-tools 校验', true)
    }
  }

  // 通过控制 API 开启视觉桥接（主分粗读/细读 + 备用秒切）
  const cfgRes = await ctrl.handle('POST', '/vision-bridge/config', {
    enabled: true,
    enableTool: true,
    exposeImageToDsh: true,
    primaryFastModel: 'mockvb/vlm-primary',
    primaryDeepModel: 'mockvb/vlm-deep',
    fallbackModel: 'mockvb/vlm-fallback',
    autoDeepOnComplex: true,
    mode: 'auto',
  }, 'zh')
  t('POST /vision-bridge/config 开启并同步挂载 dmp_inspect_image',
    cfgRes.status === 200 && cfgRes.body?.toolMounted === true && registeredTools.has(INSPECT_IMAGE_TOOL),
    JSON.stringify({ status: cfgRes.status, toolMounted: cfgRes.body?.toolMounted }))

  const patchAfterEnable = readFileSync(join(profDir, 'cordis.patch.yml'), 'utf8')
  t('开启后自动同步 DSH 配置并为纯文本模型写入 - image 入口',
    patchAfterEnable.includes('mockvb/text-only') && patchAfterEnable.includes('- image'))

  const modelsRes = await ctrl.handle('GET', '/vision-bridge/models', undefined, 'zh')
  t('GET /vision-bridge/models 将多模态模型置顶',
    modelsRes.status === 200 && modelsRes.body?.models?.[0]?.multimodal === true)

  const gwBase = `http://127.0.0.1:${st.port}`
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${gwKey}` }

  // 4a. 第一轮：纯文本模型带图 -> 触发第一层视觉桥接
  const turn1Msg = {
    role: 'user',
    content: [
      { type: 'text', text: '这是什么颜色？' },
      { type: 'image_url', image_url: { url: TEST_PNG_DATA_URL } },
    ],
  }
  const r1 = await fetch(`${gwBase}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'mockvb/text-only',
      tools: [{ type: 'function', function: { name: INSPECT_IMAGE_TOOL, parameters: { type: 'object', properties: {} } } }],
      messages: [turn1Msg],
    }),
  })
  const r1Json = await r1.json()
  const turn1Forwarded = JSON.parse(r1Json.choices[0].message.content)
  const turn1Text = turn1Forwarded[0].content
  const imgIdMatch = /img_[0-9a-f]{12}/.exec(turn1Text)
  const imgId = imgIdMatch ? imgIdMatch[0] : ''
  t('第一层 /v1/chat/completions 拦截图片并转写为纯文本 + 工具提示',
    r1.status === 200 &&
    r1.headers.get('x-dmp-vision-bridged') === '1' &&
    typeof turn1Text === 'string' &&
    turn1Text.includes('[视觉桥接 · 图片 img_') &&
    turn1Text.includes(INSPECT_IMAGE_TOOL) &&
    !turn1Text.includes('image_url') &&
    Boolean(imgId),
    JSON.stringify({ bridged: r1.headers.get('x-dmp-vision-bridged'), turn1Text }))

  // 4b. 第二轮：重复发送第一轮历史图 + 新提问 -> 命中 SHA-256 缓存且第一轮文本逐字一致！
  const callsBeforeT2 = vlmCalls
  const r2 = await fetch(`${gwBase}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'mockvb/text-only',
      tools: [{ type: 'function', function: { name: INSPECT_IMAGE_TOOL, parameters: { type: 'object', properties: {} } } }],
      messages: [
        turn1Msg,
        { role: 'assistant', content: '它是蓝色的。' },
        { role: 'user', content: '再确认一下。' },
      ],
    }),
  })
  const r2Json = await r2.json()
  const turn2Forwarded = JSON.parse(r2Json.choices[0].message.content)
  t('多轮对话命中 SHA-256 确定性缓存：零重调 VLM 且历史消息逐字一致（保 KV Cache）',
    r2.status === 200 &&
    r2.headers.get('x-dmp-vision-cache-hits') === '1' &&
    vlmCalls === callsBeforeT2 &&
    turn2Forwarded[0].content === turn1Text,
    JSON.stringify({ vlmCalls, callsBeforeT2, cacheHits: r2.headers.get('x-dmp-vision-cache-hits') }))

  // 4c. 原生多模态模型 auto 模式下直通（不经桥接）
  const callsBeforeNative = vlmCalls
  const rNative = await fetch(`${gwBase}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'mockvb/vlm-primary',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: TEST_PNG_DATA_URL } }] }],
    }),
  })
  await rNative.text()
  t('原生多模态模型在 auto 模式下直通（不触发视觉桥接）',
    rNative.status === 200 &&
    !rNative.headers.get('x-dmp-vision-bridged') &&
    vlmCalls === callsBeforeNative + 1)

  // 4d. /v1/responses（Codex 路径）改写 input_image 且未带工具时不附带工具提示
  const altPng = TEST_PNG_DATA_URL + ' '
  const rResp = await fetch(`${gwBase}/v1/responses`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'mockvb/text-only',
      input: [{ role: 'user', content: [{ type: 'input_text', text: '看这张图' }, { type: 'input_image', image_url: altPng.trim() + '#r' }] }],
    }),
  })
  await rResp.text()
  const respUpstream = seenRequests.filter((x) => x.url === '/v1/chat/completions' && x.body.model === 'text-only').at(-1)
  const respContent = JSON.stringify(respUpstream?.body?.messages || [])
  t('第一层 /v1/responses 将 input_image 改写为纯文本且无工具时不带工具提示',
    rResp.status === 200 &&
    rResp.headers.get('x-dmp-vision-bridged') === '1' &&
    respContent.includes('[视觉桥接 · 图片 img_') &&
    !respContent.includes('input_image') &&
    !respContent.includes(INSPECT_IMAGE_TOOL),
    respContent)

  // 4e. 复杂 OCR 自动升级为细读（primaryDeepModel）
  const deepBefore = deepCalls
  const rDeepAuto = await fetch(`${gwBase}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'mockvb/text-only',
      messages: [{ role: 'user', content: [{ type: 'text', text: '请逐字 OCR 提取完整代码与行号' }, { type: 'image_url', image_url: { url: TEST_PNG_DATA_URL + '#deepauto' } }] }],
    }),
  })
  const rDeepAutoJson = await rDeepAuto.json()
  const deepAutoText = JSON.parse(rDeepAutoJson.choices[0].message.content)[0].content
  t('复杂 OCR 提问自动升级为主·细读模型（vlm-deep）',
    rDeepAuto.status === 200 && deepCalls === deepBefore + 1 && deepAutoText.includes('细读OCR#') && deepAutoText.includes('细读'),
    deepAutoText)

  // 4e-2. 主粗读失败 -> 备用立刻接上，且冷却期内下一次请求直接跳过故障主模型（0 浪费）
  primaryShouldFail = true
  const rFb = await fetch(`${gwBase}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'mockvb/text-only',
      messages: [{ role: 'user', content: [{ type: 'text', text: '回退测试' }, { type: 'image_url', image_url: { url: TEST_PNG_DATA_URL + '#fb' } }] }],
    }),
  })
  const rFbJson = await rFb.json()
  const fbText = JSON.parse(rFbJson.choices[0].message.content)[0].content
  t('主粗读返回 500 时备用立刻接上并进入冷却',
    rFb.status === 200 && fbText.includes('备用视觉解析结果：OK blue'), fbText)

  const primaryAfterFail = primaryCalls
  const rFb2 = await fetch(`${gwBase}/v1/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({
      model: 'mockvb/text-only',
      messages: [{ role: 'user', content: [{ type: 'text', text: '第二次回退' }, { type: 'image_url', image_url: { url: TEST_PNG_DATA_URL + '#fb2' } }] }],
    }),
  })
  const rFb2Json = await rFb2.json()
  const fb2Text = JSON.parse(rFb2Json.choices[0].message.content)[0].content
  const stAfterFb = ctrl.visionBridge.getStatus()
  t('冷却期内后续粗读请求直接由备用接管，零浪费请求故障主模型',
    rFb2.status === 200 &&
    fb2Text.includes('备用视觉解析结果：OK blue') &&
    primaryCalls === primaryAfterFail &&
    stAfterFb.degradedModels.some((d) => d.model === 'mockvb/vlm-primary'),
    JSON.stringify({ primaryCalls, primaryAfterFail, degraded: stAfterFb.degradedModels }))

  // 清空缓存同时重置冷却状态
  await ctrl.handle('POST', '/vision-bridge/cache/clear', {}, 'zh')
  primaryShouldFail = false

  // 4f. 第二层 dmp_inspect_image 默认走细读，支持 detail="fast"，且细读挂了立刻由备用接上
  const tool = registeredTools.get(INSPECT_IMAGE_TOOL)
  const tmpPng = join(modelHome, 'sample.png')
  writeFileSync(tmpPng, Buffer.from(TEST_PNG_DATA_URL.split(',')[1], 'base64'))
  const tRes1 = await tool.execute({ file_path: tmpPng, question: '像素颜色是什么？' })
  t('dmp_inspect_image 默认调用主·细读模型（vlm-deep）',
    tRes1.ok === true && tRes1.model === 'mockvb/vlm-deep' && tRes1.answer.includes('细读OCR#'),
    JSON.stringify(tRes1))

  const tResFast = await tool.execute({ file_path: tmpPng, question: '快速概览', detail: 'fast' })
  t('dmp_inspect_image 传 detail="fast" 调用主·粗读模型',
    tResFast.ok === true && tResFast.model === 'mockvb/vlm-primary' && tResFast.answer.includes('快速概览'),
    JSON.stringify(tResFast))

  deepShouldFail = true
  const tResDeepFb = await tool.execute({ file_path: tmpPng, question: '细读故障兜底' })
  t('dmp_inspect_image 细读故障时立刻切到备用模型',
    tResDeepFb.ok === true && tResDeepFb.model === 'mockvb/vlm-fallback' && tResDeepFb.answer.includes('备用视觉解析结果'),
    JSON.stringify(tResDeepFb))
  deepShouldFail = false
  await ctrl.handle('POST', '/vision-bridge/cache/clear', {}, 'zh')

  // 4g. POST /vision-bridge/test 与清空缓存 + 32x32 PNG + 11128 错误透出
  const pngBuf = Buffer.from(TEST_PNG_DATA_URL.split(',')[1], 'base64')
  t('TEST_PNG_DATA_URL 为有效的 32x32 PNG 图片',
    pngBuf.subarray(0, 4).toString('hex') === '89504e47' &&
    pngBuf.readUInt32BE(16) === 32 &&
    pngBuf.readUInt32BE(20) === 32,
    `${pngBuf.readUInt32BE(16)}x${pngBuf.readUInt32BE(20)}`)

  const testApi = await ctrl.handle('POST', '/vision-bridge/test', { model: 'mockvb/vlm-primary' }, 'zh')
  t('POST /vision-bridge/test 自测返回 ok+ms',
    testApi.status === 200 && testApi.body?.ok === true && typeof testApi.body?.ms === 'number',
    JSON.stringify(testApi.body))

  const testBlocked = await ctrl.handle('POST', '/vision-bridge/test', { model: 'mockvb/vlm-blocked' }, 'zh')
  t('POST /vision-bridge/test 解析上游 11128 displayTips 中文错误与换模型建议',
    testBlocked.status === 200 &&
    testBlocked.body?.ok === false &&
    String(testBlocked.body?.error || '').includes('渠道校验') &&
    String(testBlocked.body?.error || '').includes('11128'),
    JSON.stringify(testBlocked.body))

  const testSse = await ctrl.handle('POST', '/vision-bridge/test', { model: 'mockvb/vlm-sse-only' }, 'zh')
  t('POST /vision-bridge/test 兼容忽略 stream:false 的 SSE 响应并聚合内容',
    testSse.status === 200 &&
    testSse.body?.ok === true &&
    String(testSse.body?.answer || '').includes('OK blue 32x32'),
    JSON.stringify(testSse.body))

  // 4g-2. 预设增删切 + active 暂停 + chipPosition 持久化
  const pCreate = await ctrl.handle('POST', '/vision-bridge/preset', {
    name: '高精预设',
    primaryModel: 'mockvb/vlm-fallback',
    fallbackModel: 'mockvb/vlm-primary',
    mode: 'always',
    setActive: true,
  }, 'zh')
  t('POST /vision-bridge/preset 新建并激活视觉预设',
    pCreate.status === 200 &&
    pCreate.body?.config?.presets?.length === 2 &&
    pCreate.body?.config?.activePresetId === pCreate.body?.preset?.id &&
    pCreate.body?.config?.primaryModel === 'mockvb/vlm-fallback' &&
    pCreate.body?.config?.mode === 'always',
    JSON.stringify(pCreate.body?.config))

  const pauseRes = await ctrl.handle('POST', '/vision-bridge/config', { active: false, chipPosition: 'left' }, 'zh')
  t('POST /vision-bridge/config { active: false, chipPosition: "left" } 暂停桥接且保留 enabled=true',
    pauseRes.status === 200 &&
    pauseRes.body?.config?.enabled === true &&
    pauseRes.body?.config?.active === false &&
    pauseRes.body?.config?.chipPosition === 'left' &&
    pauseRes.body?.toolMounted === false,
    JSON.stringify(pauseRes.body))

  await ctrl.handle('POST', '/vision-bridge/config', { active: true, chipPosition: 'right' }, 'zh')
  const pDel = await ctrl.handle('DELETE', '/vision-bridge/preset/' + encodeURIComponent(pCreate.body.preset.id), undefined, 'zh')
  const pDelLast = await ctrl.handle('DELETE', '/vision-bridge/preset/' + encodeURIComponent(pDel.body?.config?.activePresetId || 'default'), undefined, 'zh')
  t('DELETE /vision-bridge/preset/:id 删除并拒绝删除最后一个预设',
    pDel.status === 200 &&
    pDel.body?.config?.presets?.length === 1 &&
    pDelLast.status === 400,
    JSON.stringify({ pDel: pDel.status, pDelLast: pDelLast.status }))

  const idxSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  t('index.js 白名单放行 /vision-bridge/preset (POST 与 DELETE)',
    idxSrc.includes("'^/vision-bridge/preset$'") &&
    idxSrc.includes("'^/vision-bridge/preset/[A-Za-z0-9._-]{1,64}$'"))

  const clearApi = await ctrl.handle('POST', '/vision-bridge/cache/clear', {}, 'zh')
  t('POST /vision-bridge/cache/clear 清空缓存',
    clearApi.status === 200 && clearApi.body?.cache?.entries === 0 && clearApi.body?.cache?.images === 0)

  // 4h. 关闭后卸载工具与提示词段
  const offRes = await ctrl.handle('POST', '/vision-bridge/config', { enabled: false }, 'zh')
  t('关闭视觉桥接后自动卸载 dmp_inspect_image 与系统提示词',
    offRes.status === 200 && offRes.body?.toolMounted === false && registeredTools.size === 0 && registeredSections.size === 0)

  // 4i. client.js UI 标记、api() 字符串错误修复与无 BOM 校验
  const clBuf = readFileSync(new URL('../client.js', import.meta.url))
  const clSrc = clBuf.toString('utf8')
  const pkgBuf = readFileSync(new URL('../package.json', import.meta.url))
  t('client.js 包含主粗细读、备用秒切、冷却提示、编排风格预设、对话框开关、api() 修复且无 UTF-8 BOM',
    clSrc.includes('function VisionBridgeTab') &&
    clSrc.includes('function VisionChipRight') &&
    clSrc.includes('function VisionChipLeft') &&
    clSrc.includes('primaryFastModel') &&
    clSrc.includes('primaryDeepModel') &&
    clSrc.includes("L('主 · 粗读（快）', 'Primary · Coarse (Fast)')") &&
    clSrc.includes("L('主 · 细读（慢）', 'Primary · Fine (Deep)')") &&
    clSrc.includes("L('备用秒切', 'Fallback')") &&
    clSrc.includes("L('⇄ 互换粗/细', '⇄ Swap Fast/Deep')") &&
    clSrc.includes('dmp:vision-changed') &&
    clSrc.includes('dsh-model-providers-vision') &&
    clSrc.includes('dsh-model-providers-vision-left') &&
    clSrc.includes('function classifyVisionModel') &&
    clSrc.includes('__dmpSetVisionEnabled') &&
    clSrc.includes("['vision', L('视觉桥接', 'Vision Bridge')]") &&
    clSrc.includes("L('极致省积分', 'Lowest cost')") &&
    clSrc.includes("L('均衡识图', 'Balanced')") &&
    clSrc.includes("L('高精旗舰', 'Flagship')") &&
    clSrc.includes("L('移到左侧', 'Move left')") &&
    clSrc.includes('.dmp-sticky-save') &&
    clSrc.includes("L('● 未保存', '● Unsaved')") &&
    clSrc.includes('✓ 已保存') &&
    clSrc.includes("typeof j.error === 'object'") &&
    clSrc.includes('fallbackModel: rec.fallback.id') &&
    !(clBuf[0] === 0xEF && clBuf[1] === 0xBB && clBuf[2] === 0xBF) &&
    !(pkgBuf[0] === 0xEF && pkgBuf[1] === 0xBB && pkgBuf[2] === 0xBF))
} finally {
  if (ctrl) await ctrl.close().catch(() => {})
  if (gw) await gw.stop().catch(() => {})
  if (upstream) await new Promise((r) => upstream.close(r))
  rmSync(modelHome, { recursive: true, force: true })
  rmSync(dshHome, { recursive: true, force: true })
}

console.log(`VISION-BRIDGE RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
