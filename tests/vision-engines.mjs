// tests/vision-engines.mjs — 分层识图引擎（3 层 13 引擎）+ VisionBridge 集成离线测试
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  VISION_ENGINE_DEFS,
  guardOutboundVisionUrl,
  mergeVisionEngineSettings,
  createVisionEngines,
} from '../core/vision-engines.js'
import { createVisionBridge, TEST_PNG_DATA_URL } from '../core/vision-bridge.js'

let passed = 0
let failed = 0
async function test (name, fn) {
  try {
    await fn()
    passed++
    console.log('  ✓ ' + name)
  } catch (e) {
    failed++
    console.log('  ✗ ' + name + ' — ' + (e?.stack || e?.message || e))
  }
}

console.log('vision-engines')

const mkHome = () => mkdtempSync(join(tmpdir(), 'dmp-veng-'))

await test('3 层 13 个引擎定义完整', () => {
  assert.equal(VISION_ENGINE_DEFS.length, 13)
  assert.equal(VISION_ENGINE_DEFS.filter((d) => d.layer === 'local-free').length, 3)
  assert.equal(VISION_ENGINE_DEFS.filter((d) => d.layer === 'self-hosted').length, 3)
  assert.equal(VISION_ENGINE_DEFS.filter((d) => d.layer === 'api-key').length, 7)
})

await test('SSRF 防护阻断本机/元数据/私网与非 HTTP 协议，开关打开后放行内网', async () => {
  for (const bad of ['http://127.0.0.1:11434', 'http://localhost:8868/ocr', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]:8080', 'http://[::ffff:127.0.0.1]/x', 'file:///etc/passwd', 'http://user:pass@example.com/']) {
    await assert.rejects(() => guardOutboundVisionUrl(bad, { allowPrivate: false }), bad)
  }
  assert.equal(await guardOutboundVisionUrl('http://127.0.0.1:11434', { allowPrivate: true }), 'http://127.0.0.1:11434/')
  assert.equal(await guardOutboundVisionUrl('http://192.168.1.5:8868/predict', { allowPrivate: true }), 'http://192.168.1.5:8868/predict')
  await assert.rejects(() => guardOutboundVisionUrl('file:///c:/windows/win.ini', { allowPrivate: true }))
})

await test('mergeVisionEngineSettings 保留已存密钥并支持显式清除', () => {
  const prev = { zhipu_vlm: { apiKey: 'z-secret', model: 'glm-4v-flash' }, baidu_ocr: { apiKey: 'bk', secretKey: 'bs' } }
  const merged = mergeVisionEngineSettings(prev, {
    zhipu_vlm: { apiKey: '', model: 'glm-4.1v-thinking-flash' },
    baidu_ocr: { clearKey: true, secretKey: '••••' },
  })
  assert.equal(merged.zhipu_vlm.apiKey, 'z-secret')
  assert.equal(merged.zhipu_vlm.model, 'glm-4.1v-thinking-flash')
  assert.equal(merged.baidu_ocr.apiKey, undefined)
  assert.equal(merged.baidu_ocr.secretKey, 'bs')
})

await test('Key 脱敏：getConfig/getStatus 不泄露明文 Key 且自动复用 secrets.json', async () => {
  const home = mkHome()
  try {
    const vb = createVisionBridge({
      modelHome: home,
      readSecrets: () => ({ apikeys: { zhipu: { key: 'reused-zhipu-key-123' }, openrouter: { key: 'reused-or-456' } } }),
    })
    await vb.updateConfig({
      enabled: true,
      enabledEngines: ['zhipu_vlm', 'baidu_ocr'],
      engineSettings: { baidu_ocr: { apiKey: 'baidu-ak-secret', secretKey: 'baidu-sk-secret' } },
    })
    const st = vb.getStatus()
    const serialized = JSON.stringify(st)
    assert.ok(!serialized.includes('reused-zhipu-key-123'))
    assert.ok(!serialized.includes('baidu-ak-secret'))
    assert.ok(!serialized.includes('baidu-sk-secret'))
    const zp = st.engines.find((e) => e.id === 'zhipu_vlm')
    assert.equal(zp.reusedFrom, 'zhipu')
    assert.equal(zp.ready, true)
    assert.equal(zp.hasOwnKey, false)
    assert.equal(zp.hasKey, true)
    const bd = st.engines.find((e) => e.id === 'baidu_ocr')
    assert.equal(bd.hasOwnKey, true)
    assert.equal(bd.hasSecret, true)
    assert.equal(bd.ready, true)
    await vb.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('Layer 1: ocr_space 默认 helloworld + deep 使用 OCREngine=2', async () => {
  const seen = []
  const eng = createVisionEngines({
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers, body: String(init.body) })
      return Response.json({ ParsedResults: [{ ParsedText: 'Hello OCR' }] })
    },
  })
  const r = await eng.runEngine('ocr_space', { imageUrl: TEST_PNG_DATA_URL, detail: 'deep', config: { engineSettings: {} } })
  assert.equal(r.text, 'Hello OCR')
  assert.equal(seen[0].headers.apikey, 'helloworld')
  assert.ok(seen[0].body.includes('OCREngine=2'))
})

await test('Layer 1: tesseract 缺失中文语言包时自动回落 eng', async () => {
  const calls = []
  const eng = createVisionEngines({
    execFileImpl: async (bin, args) => {
      calls.push({ bin, args })
      if (args[0] === '--version') return { stdout: 'tesseract 5.3.0', stderr: '' }
      if (args.includes('chi_sim+eng')) {
        const err = new Error('fail')
        err.stderr = 'Error opening data file chi_sim.traineddata: failed loading language'
        throw err
      }
      return { stdout: 'FALLBACK ENG TEXT\n', stderr: '' }
    },
  })
  const r = await eng.runEngine('tesseract', { imageUrl: TEST_PNG_DATA_URL, config: { engineSettings: {} } })
  assert.equal(r.text, 'FALLBACK ENG TEXT')
  assert.ok(calls.some((c) => c.args.includes('eng')))
})

await test('Layer 1: win_ocr 通过环境变量传递文件路径（无命令注入）', async () => {
  let seen = null
  const eng = createVisionEngines({
    execFileImpl: async (bin, args, opts) => {
      seen = { bin, args, env: opts?.env }
      return { stdout: '中文识别成功', stderr: '' }
    },
  })
  if (process.platform === 'win32') {
    const r = await eng.runEngine('win_ocr', { imageUrl: TEST_PNG_DATA_URL, config: { engineSettings: {} } })
    assert.equal(r.text, '中文识别成功')
    assert.equal(seen.bin, 'powershell.exe')
    assert.ok(seen.env.DMP_OCR_FILE && seen.env.DMP_OCR_FILE.endsWith('.png'))
    assert.ok(!seen.args.join(' ').includes(seen.env.DMP_OCR_FILE))
  } else {
    await assert.rejects(() => eng.runEngine('win_ocr', { imageUrl: TEST_PNG_DATA_URL, config: {} }))
  }
})

await test('Layer 2: ollama_vision / paddle_ocr / custom_openai_vision + 内网开关守卫', async () => {
  const seen = []
  const eng = createVisionEngines({
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers, body: JSON.parse(init.body) })
      if (String(url).includes('/api/chat')) return Response.json({ message: { content: 'ollama-ok' } })
      if (String(url).includes('/predict')) return Response.json({ results: [[[[0, 0]], ['paddle-line-1', 0.99]], [[[0, 1]], ['paddle-line-2', 0.98]]] })
      return Response.json({ choices: [{ message: { content: 'custom-ok' } }] })
    },
  })
  await assert.rejects(() => eng.runEngine('ollama_vision', {
    imageUrl: TEST_PNG_DATA_URL, prompt: 'hi',
    config: { allowPrivateEndpoints: false, engineSettings: { ollama_vision: { url: 'http://127.0.0.1:11434', model: 'qwen2.5vl:7b' } } },
  }))
  const cfg = {
    allowPrivateEndpoints: true,
    engineSettings: {
      ollama_vision: { url: 'http://127.0.0.1:11434', model: 'qwen2.5vl:7b' },
      paddle_ocr: { url: 'http://127.0.0.1:8868/predict/ocr_system', apiKey: 'ptok' },
      custom_openai_vision: { url: 'http://127.0.0.1:9000/v1', model: 'vlm-x', apiKey: 'ctok' },
    },
  }
  assert.equal((await eng.runEngine('ollama_vision', { imageUrl: TEST_PNG_DATA_URL, prompt: 'p', config: cfg })).text, 'ollama-ok')
  assert.equal((await eng.runEngine('paddle_ocr', { imageUrl: TEST_PNG_DATA_URL, config: cfg })).text, 'paddle-line-1\npaddle-line-2')
  assert.equal((await eng.runEngine('custom_openai_vision', { imageUrl: TEST_PNG_DATA_URL, prompt: 'p', config: cfg })).text, 'custom-ok')
  assert.equal(seen[1].headers.Authorization, 'Bearer ptok')
  assert.equal(seen[2].headers.Authorization, 'Bearer ctok')
  assert.ok(seen[2].url.endsWith('/v1/chat/completions'))
})

await test('Layer 3: 智谱/硅基流动/通义/OpenRouter/Gemini(header 鉴权)/百度 OCR/腾讯云 OCR', async () => {
  const seen = []
  const eng = createVisionEngines({
    readSecrets: () => ({ apikeys: { zhipu: { key: 'zp-k' }, siliconflow: { key: 'sf-k' }, dashscope: { key: 'ds-k' }, openrouter: { key: 'or-k' }, gemini: { key: 'gm-k' } } }),
    fetchImpl: async (url, init) => {
      const u = String(url)
      seen.push({ url: u, headers: init.headers || {}, body: init.body })
      if (u.includes('baidubce.com/oauth')) return Response.json({ access_token: 'bd-tok', expires_in: 3600 })
      if (u.includes('baidubce.com/rest/2.0/ocr')) return Response.json({ words_result: [{ words: '百度识别' }] })
      if (u.includes('ocr.tencentcloudapi.com')) return Response.json({ Response: { TextDetections: [{ DetectedText: '腾讯识别' }] } })
      if (u.includes('generativelanguage.googleapis.com')) return Response.json({ candidates: [{ content: { parts: [{ text: 'gemini-ok' }] } }] })
      return Response.json({ choices: [{ message: { content: 'vlm-ok:' + new URL(u).hostname } }] })
    },
  })
  const cfg = { engineSettings: { baidu_ocr: { apiKey: 'b-ak', secretKey: 'b-sk' }, tencent_ocr: { apiKey: 't-id', secretKey: 't-sk' } } }
  assert.equal((await eng.runEngine('zhipu_vlm', { imageUrl: TEST_PNG_DATA_URL, prompt: 'p', config: cfg })).text, 'vlm-ok:open.bigmodel.cn')
  assert.equal((await eng.runEngine('siliconflow_vlm', { imageUrl: TEST_PNG_DATA_URL, prompt: 'p', config: cfg })).text, 'vlm-ok:api.siliconflow.cn')
  assert.equal((await eng.runEngine('dashscope_vlm', { imageUrl: TEST_PNG_DATA_URL, prompt: 'p', config: cfg })).text, 'vlm-ok:dashscope.aliyuncs.com')
  assert.equal((await eng.runEngine('openrouter_vlm', { imageUrl: TEST_PNG_DATA_URL, prompt: 'p', config: cfg })).text, 'vlm-ok:openrouter.ai')
  assert.equal((await eng.runEngine('gemini_vlm', { imageUrl: TEST_PNG_DATA_URL, prompt: 'p', config: cfg })).text, 'gemini-ok')
  const gmReq = seen.find((s) => s.url.includes('generativelanguage.googleapis.com'))
  assert.equal(gmReq.headers['x-goog-api-key'], 'gm-k')
  assert.ok(!gmReq.url.includes('gm-k'), 'Gemini key 不应出现在 URL 中')
  assert.equal((await eng.runEngine('baidu_ocr', { imageUrl: TEST_PNG_DATA_URL, detail: 'deep', config: cfg })).text, '百度识别')
  assert.ok(seen.some((s) => s.url.includes('/accurate_basic')))
  // 第 2 次百度调用应命中 token 缓存
  const oauthBefore = seen.filter((s) => s.url.includes('/oauth/2.0/token')).length
  await eng.runEngine('baidu_ocr', { imageUrl: TEST_PNG_DATA_URL, detail: 'fast', config: cfg })
  assert.equal(seen.filter((s) => s.url.includes('/oauth/2.0/token')).length, oauthBefore)
  assert.ok(seen.some((s) => s.url.includes('/general_basic')))
  assert.equal((await eng.runEngine('tencent_ocr', { imageUrl: TEST_PNG_DATA_URL, detail: 'deep', config: cfg })).text, '腾讯识别')
  const tcReq = seen.find((s) => s.url.includes('tencentcloudapi.com'))
  assert.ok(String(tcReq.headers.Authorization || '').startsWith('TC3-HMAC-SHA256 Credential=t-id/'))
  assert.equal(tcReq.headers['X-TC-Action'], 'GeneralAccurateOCR')
})

await test('VisionBridge: gateway-first 失败转引擎 / engines-first / engines-only / testEngine', async () => {
  const home = mkHome()
  try {
    const vb = createVisionBridge({
      modelHome: home,
      getGatewayTarget: async () => ({ baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k' }),
      readSecrets: () => ({ apikeys: { zhipu: { key: 'zp-live' } } }),
      fetchImpl: async (url) => {
        if (String(url).includes('bigmodel.cn')) return Response.json({ choices: [{ message: { content: 'from-zhipu-engine' } }] })
        if (String(url).includes('ocr.space')) return Response.json({ ParsedResults: [{ ParsedText: '' }] })
        throw new Error('gateway down')
      },
    })
    await vb.updateConfig({
      enabled: true,
      engineRoutingMode: 'gateway-first',
      primaryFastModel: 'gw/vlm-broken',
      enabledEngines: ['ocr_space', 'zhipu_vlm'],
      engineOrder: ['ocr_space', 'zhipu_vlm'],
    })
    // gateway 失败 -> ocr_space 返回空文本 -> 自动转后续 VLM zhipu_vlm
    const r1 = await vb.describeImage({ imageUrl: TEST_PNG_DATA_URL, bypassCache: true })
    assert.equal(r1.ok, true)
    assert.equal(r1.model, 'engine:zhipu_vlm')
    assert.equal(r1.text, 'from-zhipu-engine')

    // engines-only 无需网关模型也可启用
    await vb.updateConfig({ engineRoutingMode: 'engines-only', primaryFastModel: '', primaryDeepModel: '', fallbackModel: '' })
    assert.equal(vb.isEnabled(), true)
    const r2 = await vb.describeImage({ imageUrl: TEST_PNG_DATA_URL, bypassCache: true })
    assert.equal(r2.ok, true)
    assert.equal(r2.model, 'engine:zhipu_vlm')

    const tr = await vb.testEngine({ engine: 'ocr_space' })
    assert.equal(tr.ok, true)
    assert.equal(tr.emptyText, true)
    assert.ok(tr.answer.includes('连通正常'))
    await vb.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('index.js 白名单包含 /vision-bridge/test-engine 且 client.js 含 3 层引擎 UI', () => {
  const idx = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const cli = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(idx.includes("'^/vision-bridge/test-engine$'"))
  assert.ok(cli.includes('分层识图引擎与提供商（第 1 / 2 / 3 层）'))
  assert.ok(cli.includes('/vision-bridge/test-engine'))
})

console.log(`\nVISION-ENGINES RESULT: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
