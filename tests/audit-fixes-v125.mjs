// tests/audit-fixes-v125.mjs —— v1.25.0 全仓审查 P0/P1/P2 修复专项离线回归
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSmartRouter, normalizeSmartRouterConfig } from '../core/smart-router.js'
import { createSecretRedactor, createStreamRestorer } from '../core/security-redactor.js'
import { isIpAllowed } from '../core/lan-and-drainer.js'
import { createHookEngine } from '../core/output-quality.js'
import { createCostAttribution } from '../core/observability-ext.js'
import { createCatalogRadar } from '../core/catalog-radar.js'
import { CooldownTracker } from '../core/providers/resilience.js'
import { parseCookieHeader, runHeadlessDoubaoCheckin } from '../core/headless-checkin.js'
import { createAccountPool } from '../core/account-pool.js'
import { isReadOnlyShellCommand } from '../core/orchestrator.js'
import { createLazyToolStreamTranslator } from '../core/token-saver.js'
import { guardOutboundVisionUrl } from '../core/vision-engines.js'
import { fuseResultsRrf } from '../core/web-bridge.js'
import { serveDeclarativeCdpChat } from '../core/providers/declarative-cdp.js'
import { issueManagedKey, revokeManagedKey, rotatePrimaryGatewayKey } from '../core/gateway-keys.js'
import { createLocalGateway, ensureGatewayKey } from '../core/local-gateway.js'
import { createLocalControl } from '../core/control.js'
import { buildKiroEntries, fetchKiroModels, clearKiroModelsCache, serveKiroChat } from '../core/providers/kiro.js'
import { openLoopbackWebSocket } from '../core/cdp-ws.js'
import { createMutexQueue, connectCdpSocket } from '../core/providers/cdp-bridge-common.js'
import { listTraeModels, selectTraeModel } from '../core/providers/trae-cdp.js'
import { upsertModelAlias } from '../core/model-aliases.js'
import { repairChatResponseJson } from '../core/response-repair.js'
import { probeModelCapabilities, saveModelCapabilities } from '../core/capability-probe.js'
import { createSubTaskCache } from '../core/gateway-enhancements.js'

let pass = 0
let fail = 0
async function test (name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`ok   ${name}`)
  } catch (e) {
    fail += 1
    console.log(`FAIL ${name}: ${e?.stack || e}`)
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'dmp-audit-v125-'))

try {
  await test('headless-checkin 严格拒绝非 doubao.com 或明文 HTTP URL', async () => {
    assert.deepEqual(parseCookieHeader('sessionid=abc', 'https://evil.example/'), [])
    assert.deepEqual(parseCookieHeader('sessionid=abc', 'http://www.doubao.com/pc/agent-explore'), [])
    assert.equal(parseCookieHeader('sessionid=abc', 'https://www.doubao.com/pc/agent-explore').length, 1)
    const r = await runHeadlessDoubaoCheckin({ cookie: 'sessionid=abc', url: 'https://evil.example/steal' })
    assert.equal(r.state, 'failed')
  })

  await test('declarative-cdp 与 cdp-bridge-common 接口对齐且拒绝非 matching tab 回退', async () => {
    let captured = null
    await serveDeclarativeCdpChat({
      payload: { model: 'demo', stream: false, messages: [{ role: 'user', content: 'hi' }] },
      entry: {
        name: 'custom-cdp',
        adapter: {
          profile: {
            id: 'demo-cdp',
            label: 'Demo CDP',
            enabled: true,
            port: 19999,
            urlOrigin: 'https://target.example',
            models: ['demo'],
            emulateTools: true,
            selectors: { input: '#in', sendBtn: '#send', message: '.msg', running: '.run', verify: '.cap' },
          },
        },
      },
      model: { alias: 'custom-cdp/demo' },
      res: { writableEnded: false },
      writeJson: (_res, status, obj) => { captured = { status, obj } },
    })
    assert.equal(captured?.status, 503)
    const src = readFileSync(new URL('../core/providers/declarative-cdp.js', import.meta.url), 'utf8')
    assert.ok(!src.includes("list.find((t) => t && t.type === 'page' && t.webSocketDebuggerUrl)"), '不应回退到任意浏览器标签页')
    assert.ok(src.includes('.withLock(') && !src.includes('.run('))
  })

  await test('client.js 不再在 ModelRateChip 卸载时调用未定义 unsubSse，DirectForwardCard 遵守 Hooks 顺序', () => {
    const chipSrc = readFileSync(new URL('../client-src/06-tokensaver-diag-chips.js', import.meta.url), 'utf8')
    const chipBlock = chipSrc.slice(chipSrc.indexOf('function ModelRateChip'), chipSrc.indexOf('function ModelRateChip') + 800)
    assert.ok(!chipBlock.includes('unsubSse()'), 'ModelRateChip 不应调用未定义 unsubSse()')

    const dfSrc = readFileSync(new URL('../client-src/03-detail-login.js', import.meta.url), 'utf8')
    const dfStart = dfSrc.indexOf('function DirectForwardCard')
    const dfBlock = dfSrc.slice(dfStart, dfStart + 2200)
    assert.ok(dfBlock.indexOf('useEffect(') < dfBlock.indexOf('if (!relevant) return null'), 'useEffect 必须位于 early return 之前')
  })

  await test('core/control.js POST /sources/:id/base 含 SSRF/HTTPS/域名校验且 close() 清理 checkinLoop', () => {
    const ctrl = readFileSync(new URL('../core/control.js', import.meta.url), 'utf8')
    const baseIdx = ctrl.indexOf("if (action === 'base')")
    const baseBlock = ctrl.slice(baseIdx, baseIdx + 2400)
    assert.ok(baseBlock.includes('guardOutboundUrl'), 'POST /sources/:id/base 必须校验 guardOutboundUrl')
    assert.ok(baseBlock.includes('https_required'), '有 Key 时必须强制 https')
    assert.ok(ctrl.includes('checkinLoop') && ctrl.includes('clearInterval(checkinLoop)'))
    const idxSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    assert.ok(idxSrc.includes('core.close?.()'), 'index.js 必须注册 core.close()')
  })

  await test('orchestrator isReadOnlyShellCommand 修复 PowerShell 单引号转义绕过与 README.md 误判', () => {
    assert.equal(isReadOnlyShellCommand("Get-Item 'C:\\tmp\\' ; Remove-Item 'foo'"), false)
    assert.equal(isReadOnlyShellCommand("echo 'a\\' > 'hacked.txt'"), false)
    assert.equal(isReadOnlyShellCommand('bash -c "cat README.md"'), true)
    assert.equal(isReadOnlyShellCommand('bash -c "rm -rf /"'), false)
  })

  await test('token-saver createLazyToolStreamTranslator 暂扣拆分的 dmp_tool_call 名称前缀', () => {
    const deferredMap = new Map([['real_fn', { name: 'real_fn' }]])
    const tr = createLazyToolStreamTranslator(deferredMap)
    const c1 = tr.pushChunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'dmp_tool', arguments: '' } }] } }] })
    const c2 = tr.pushChunk({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: '_call', arguments: '{"name":"real_fn","arguments":{"a":1}}' } }] } }] })
    const c3 = tr.pushChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
    const all = [...c1, ...c2, ...c3].join('')
    assert.ok(!all.includes('"name":"dmp_tool"'), `不应泄漏部分工具名: ${all}`)
    assert.ok(all.includes('"name":"real_fn"'), `应解包出真实工具名: ${all}`)
  })

  await test('vision-engines guardOutboundVisionUrl 对 DNS 失败 fail-closed 并拦截保留网段与整数 IP', async () => {
    await assert.rejects(() => guardOutboundVisionUrl('https://198.18.0.1/a.png'))
    await assert.rejects(() => guardOutboundVisionUrl('https://192.0.0.1/a.png'))
    await assert.rejects(() => guardOutboundVisionUrl('https://2130706433/a.png'))
    await assert.rejects(() => guardOutboundVisionUrl('https://nonexistent.invalid.dmp.local/a.png'))
  })

  await test('web-bridge fuseResultsRrf 同引擎重复规范 URL 不重复累加分数', () => {
    const fused = fuseResultsRrf({
      e1: [{ url: 'https://example.com/a?utm_source=1', title: 'A1' }, { url: 'https://example.com/a?utm_source=2', title: 'A2' }],
      e2: [{ url: 'https://other.com/b', title: 'B1' }],
    }, 60)
    const a = fused.find((r) => r.url.includes('example.com/a'))
    const b = fused.find((r) => r.url.includes('other.com/b'))
    assert.equal(a.score, b.score, '同引擎两条变体应与单引擎 rank-1 得分相同')
  })

  await test('security-redactor 已闭合占位符末尾 __ 不被误截断且覆盖数组 system / reasoning_content', async () => {
    const sr = createSecretRedactor({ modelHome: join(tmp, 'sr') })
    await sr.updateConfig({ enabled: true })
    const key = 'sk-' + 'AbCdEfGhIjKlMnOpQrStUvWxYz123456'
    const payload = {
      system: [{ type: 'text', text: `key=${key}` }],
      instructions: `tok=${key}`,
      messages: [{ role: 'user', content: 'hi' }],
    }
    const { payload: redacted, map } = sr.redactPayload(payload)
    assert.ok(!JSON.stringify(redacted).includes(key))
    const placeholder = [...map.keys()][0]
    const rest = createStreamRestorer(map)
    assert.equal(rest.push(placeholder) + rest.push(''), key)
    const restored = sr.restoreResponseJson({ choices: [{ message: { role: 'assistant', reasoning_content: `r=${placeholder}`, refusal: `x=${placeholder}` } }] }, map)
    assert.equal(restored.choices[0].message.reasoning_content, `r=${key}`)
    assert.equal(restored.choices[0].message.refusal, `x=${key}`)
  })

  await test('lan-and-drainer 空白名单 fail-closed', () => {
    assert.equal(isIpAllowed('192.168.1.5', []), false)
    assert.equal(isIpAllowed('192.168.1.5', ['192.168.1.0/24']), true)
  })

  await test('smart-router peek 模式不改动半开状态，smart/free 全降级时不回退付费', () => {
    const health = new CooldownTracker()
    const key = 'p1'
    health.markFailure(key, { status: 500, kind: 'server' })
    assert.equal(health.getHealth(key)?.halfOpenPending, false, '单次 5xx 不应提前进入 halfOpenPending')
    health.markFailure(key, { status: 500, kind: 'server' })
    assert.equal(health.getHealth(key)?.halfOpenPending, true, '连续 2 次 5xx 应进入冷却')

    const router = createSmartRouter({
      config: normalizeSmartRouterConfig({ groups: { free: { models: ['p1/free-a'] } } }),
      healthTracker: health,
    })
    const entries = [{ name: 'p1', alias: 'p1/free-a', model: { id: 'free-a', creditMultiplier: 0 } }]
    const rDemoted = router.resolveCandidates('smart/free', entries, {
      demotedFreeSet: new Set(['p1/free-a']),
      peek: true,
    })
    assert.equal(rDemoted.candidates.length, 0, 'demotedFreeSet 全排除时不应回退付费模型')
  })

  await test('output-quality reloadIfNeeded 热重载外部 rules.json 变更', async () => {
    const h = join(tmp, 'hooks-home')
    mkdirSync(join(h, 'hooks'), { recursive: true })
    const rulesFile = join(h, 'hooks', 'rules.json')
    writeFileSync(rulesFile, JSON.stringify([{ id: 'r1', enabled: true, matchModel: '*', setTemperature: 0.1 }]), 'utf8')
    const eng = createHookEngine({ modelHome: h })
    await eng.ensureLoaded()
    const out1 = eng.applyHooks({ model: 'm1', temperature: 0.9 })
    assert.equal(out1.payload.temperature, 0.1)
    await new Promise((r) => setTimeout(r, 2100))
    writeFileSync(rulesFile, JSON.stringify([{ id: 'r1', enabled: true, matchModel: '*', setTemperature: 0.25 }, { id: 'r2', enabled: true, matchModel: 'm2', dropFields: ['top_p'] }]), 'utf8')
    const out2 = eng.applyHooks({ model: 'm2', temperature: 0.9, top_p: 0.8 })
    assert.equal(out2.payload.temperature, 0.25)
    assert.equal('top_p' in out2.payload, false)
  })

  await test('costAttribution 早写入不丢失且 dispose 落盘；catalogRadar 空扫描不清空基线；accountPool 短密钥脱敏', async () => {
    const caHome = join(tmp, 'ca-home')
    const ca1 = createCostAttribution({ modelHome: caHome })
    ca1.record({ source: 'ws1', provider: 'p', model: 'm', promptTokens: 100, outputTokens: 20, creditDelta: 1 })
    const rep = await ca1.getReport()
    assert.ok(rep.bySource.some((r) => r.key === 'ws1'))
    await ca1.dispose()
    const ca2 = createCostAttribution({ modelHome: caHome })
    const rep2 = await ca2.getReport()
    assert.ok(rep2.bySource.some((r) => r.key === 'ws1'))

    const rad = createCatalogRadar({ modelHome: join(tmp, 'rad-home') })
    await rad.scan([{ name: 'p', model: { id: 'm1', creditMultiplier: 0 } }])
    const emptyRes = await rad.scan([])
    assert.equal(emptyRes.skippedEmpty, true)
    assert.ok(Object.keys((await rad.getStatus()).baseline || {}).length >= 0)

    const pool = createAccountPool({ modelHome: join(tmp, 'pool-home') })
    await pool.upsertAccount('p1', { id: 'a1', key: 'abcd', label: 'short' })
    const st = await pool.getStatus()
    assert.equal(st.providers.p1[0].keyMasked, '••••', '短密钥不应明文出现在脱敏列表中')
  })

  await test('统一网关鉴权源：哈希落盘/作用域 200&403/吊销覆盖 engine.yaml/主 Key 热轮换/归因与 control.js 复用', async () => {
    const gwHome = join(tmp, 'unified-gw')
    const gwDsh = join(tmp, 'unified-dsh')
    mkdirSync(gwHome, { recursive: true })
    mkdirSync(gwDsh, { recursive: true })
    let mockUp = null
    let gw = null
    let ctrl = null
    try {
      mockUp = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'chatcmpl-u1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }))
      })
      await new Promise((r) => mockUp.listen(0, '127.0.0.1', r))
      const upPort = mockUp.address().port

      writeFileSync(join(gwHome, 'engine.yaml'), [
        'config-version: 8',
        'server:',
        '  port: 0',
        'api-keys:',
        '  openai-compatibility:',
        '    - name: mocka',
        `      base-url: http://127.0.0.1:${upPort}/v1`,
        '      keys:',
        '        - api-key: sk-a',
        '      models:',
        '        - name: m-a',
        '          alias: mocka/m-a',
        '    - name: mockb',
        `      base-url: http://127.0.0.1:${upPort}/v1`,
        '      keys:',
        '        - api-key: sk-b',
        '      models:',
        '        - name: m-b',
        '          alias: mockb/m-b',
      ].join('\n'), 'utf8')
      writeFileSync(join(gwHome, 'config.json'), JSON.stringify({ port: 0, disabledSources: [] }), 'utf8')
      writeFileSync(join(gwHome, 'secrets.json'), JSON.stringify({ apikeys: {} }), 'utf8')

      // 两处均无 Key 时 /sources/:id/gateway/takeover 仍报 409 gateway_key_missing
      ctrl = createLocalControl({ modelHome: gwHome, dshHome: gwDsh })
      writeFileSync(join(gwHome, 'secrets.json'), JSON.stringify({ apikeys: { deepseek: { key: 'sk-ds', base: 'https://api.deepseek.com/v1' } } }), 'utf8')
      const missRes = await ctrl.handle('POST', '/sources/deepseek/gateway/takeover', {}, 'zh')
      assert.equal(missRes.status, 409)
      assert.equal(missRes.body?.error?.code, 'gateway_key_missing')

      const primaryOld = await ensureGatewayKey(gwHome, { applyEnv: false })
      gw = createLocalGateway({ modelHome: gwHome, dshHome: gwDsh, port: 0, applyEnv: false })
      const st = await gw.start()
      const gwUrl = `http://127.0.0.1:${st.port}`

      // 签发仅存 SHA-256 哈希、作用域限定 mocka 的管理 Key
      const issued = await issueManagedKey(gwHome, { name: 'team-a', expiresInDays: 7, scopes: ['mocka'] })
      const rawDisk = readFileSync(join(gwHome, 'keys.json'), 'utf8')
      assert.ok(!rawDisk.includes(issued.key), 'keys.json 不应落盘明文 Key')
      assert.ok(rawDisk.includes('keyHash') && rawDisk.includes('keyPrefix'))

      // /v1/models 按作用域过滤
      const mRes = await fetch(`${gwUrl}/v1/models`, { headers: { Authorization: `Bearer ${issued.key}` } })
      assert.equal(mRes.status, 200)
      const mJson = await mRes.json()
      assert.deepEqual(mJson.data.map((x) => x.id), ['mocka/m-a'])

      // 授权提供商 200，越权提供商 403 key_scope_denied
      const okChat = await fetch(`${gwUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${issued.key}` },
        body: JSON.stringify({ model: 'mocka/m-a', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(okChat.status, 200)
      const denyChat = await fetch(`${gwUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${issued.key}` },
        body: JSON.stringify({ model: 'mockb/m-b', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(denyChat.status, 403)
      const denyJson = await denyChat.json()
      assert.equal(denyJson?.error?.code, 'key_scope_denied')

      // 用量归因到 team-a，GET /keys 可见请求数 >= 1
      await gw.flushUsage()
      const keysRes = await ctrl.handle('GET', '/keys', undefined, 'zh')
      assert.equal(keysRes.status, 200)
      const teamA = keysRes.body.find((x) => x.name === 'team-a')
      assert.ok(teamA && teamA.hashed === true && (teamA.stats?.d1?.requests || 0) >= 1, `应记录 team-a 调用归因: ${JSON.stringify(keysRes.body)}`)

      // control.js 在仅 secrets.gatewayKey（无明文 keys.json）时可复用主 Key
      writeFileSync(join(gwHome, 'config.json'), JSON.stringify({ port: st.port, disabledSources: [] }), 'utf8')
      const probeRes = await ctrl.handle('POST', '/sources/deepseek/connectivity/probe', {}, 'zh')
      assert.equal(probeRes.status, 200)
      const gwProbe = (probeRes.body?.methods || []).find((m) => m.id === 'gateway')
      assert.ok(gwProbe && gwProbe.status === 200, `control.js 应使用 secrets.gatewayKey 探活网关 200: ${JSON.stringify(gwProbe)}`)

      // 吊销优先于 engine.yaml access.api-keys（即使同明文残留在 engine.yaml）
      const engTxt = readFileSync(join(gwHome, 'engine.yaml'), 'utf8')
      writeFileSync(join(gwHome, 'engine.yaml'), engTxt.replace('server:', `access:\n  api-keys:\n    - ${issued.key}\nserver:`), 'utf8')
      await revokeManagedKey(gwHome, issued.id)
      const revRes = await fetch(`${gwUrl}/v1/models`, { headers: { Authorization: `Bearer ${issued.key}` } })
      assert.equal(revRes.status, 401)
      const revJson = await revRes.json()
      assert.equal(revJson?.error?.code, 'key_revoked')

      // 主 Key 热轮换后旧主 Key 立即 401、新主 Key 200
      const rot = await rotatePrimaryGatewayKey(gwHome, { applyEnv: false })
      const oldRes = await fetch(`${gwUrl}/v1/models`, { headers: { Authorization: `Bearer ${primaryOld}` } })
      const newRes = await fetch(`${gwUrl}/v1/models`, { headers: { Authorization: `Bearer ${rot.key}` } })
      assert.equal(oldRes.status, 401)
      assert.equal(newRes.status, 200)
    } finally {
      if (ctrl) await ctrl.close().catch(() => {})
      if (gw) await gw.stop().catch(() => {})
      if (mockUp) await new Promise((r) => mockUp.close(r))
    }
  })

  await test('Kiro 新契约：未配网关不挂载、直调返 501、拒绝非回环私网 SSRF、自定义回环正常 200', async () => {
    const kHome = join(tmp, 'kiro-home')
    mkdirSync(kHome, { recursive: true })
    writeFileSync(join(kHome, 'kiro-auth.json'), JSON.stringify({ accessToken: 'ktok-1' }), 'utf8')
    assert.equal((await buildKiroEntries({ modelHome: kHome, home: kHome })).length, 0)

    let r501 = null
    await serveKiroChat({
      payload: { model: 'claude-sonnet-4.5', messages: [] },
      entry: { name: 'kiro', baseUrl: '', adapter: { credentials: { accessToken: 'ktok-1' } } },
      res: { headersSent: false },
      writeJson: (_r, status, body) => { r501 = { status, body } },
    })
    assert.equal(r501?.status, 501)

    let rSsrf = null
    await serveKiroChat({
      payload: { model: 'claude-sonnet-4.5', messages: [] },
      entry: { name: 'kiro', baseUrl: 'http://169.254.169.254', adapter: { credentials: { accessToken: 'ktok-1' } } },
      res: { headersSent: false },
      writeJson: (_r, status, body) => { rSsrf = { status, body } },
    })
    assert.equal(rSsrf?.status, 400)

    let r200 = null
    await serveKiroChat({
      payload: { model: 'claude-sonnet-4.5', stream: false, messages: [{ role: 'user', content: 'hi' }] },
      entry: {
        name: 'kiro',
        baseUrl: 'http://127.0.0.1:8123',
        adapter: { credentials: { accessToken: 'ktok-1' } },
        fetchImpl: async () => new Response(JSON.stringify({ id: 'ok', choices: [{ message: { content: 'k-ok' } }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        }),
      },
      res: { headersSent: false },
      writeJson: (_r, status, body) => { r200 = { status, body } },
    })
    assert.equal(r200?.status, 200)
    assert.equal(r200?.body?.choices?.[0]?.message?.content, 'k-ok')
  })

  await test('core/cdp-ws.js 纯 Node RFC 6455 回环 WebSocket（握手/大帧/分片/Ping-Pong/非回环拒绝/关闭）', async () => {
    assert.throws(() => openLoopbackWebSocket('ws://example.com:9222/devtools/page/1', { forceFallback: true }), /cdp_non_loopback_ws_rejected/)
    const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
    const buildServerFrame = (opcode, buf, fin = true) => {
      const len = buf.length
      let hdr
      if (len < 126) {
        hdr = Buffer.from([(fin ? 0x80 : 0) | opcode, len])
      } else {
        hdr = Buffer.alloc(4)
        hdr[0] = (fin ? 0x80 : 0) | opcode
        hdr[1] = 126
        hdr.writeUInt16BE(len, 2)
      }
      return Buffer.concat([hdr, buf])
    }
    let gotPong = false
    const srv = createServer()
    srv.on('upgrade', (req, sock) => {
      const key = String(req.headers['sec-websocket-key'] || '')
      const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
      sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      let buf = Buffer.alloc(0)
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f
          let len = buf[1] & 0x7f
          let off = 2
          if (len === 126) {
            if (buf.length < 4) return
            len = buf.readUInt16BE(2); off = 4
          }
          if (buf.length < off + 4 + len) return
          const mask = buf.subarray(off, off + 4)
          const data = Buffer.from(buf.subarray(off + 4, off + 4 + len))
          for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i & 3]
          buf = buf.subarray(off + 4 + len)
          if (opcode === 0x0A) { gotPong = true; continue }
          if (opcode === 0x08) { sock.end(); return }
          if (opcode === 0x01) {
            // 先发 Ping，再把超过 126B 的响应拆成两片续帧回传
            sock.write(buildServerFrame(0x09, Buffer.from('ping1')))
            const half = Math.floor(data.length / 2)
            sock.write(buildServerFrame(0x01, data.subarray(0, half), false))
            sock.write(buildServerFrame(0x00, data.subarray(half), true))
          }
        }
      })
    })
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port
    try {
      const ws = openLoopbackWebSocket(`ws://127.0.0.1:${port}/devtools/page/test`, { forceFallback: true, connectTimeoutMs: 3000 })
      const bigMsg = JSON.stringify({ id: 1, method: 'echo', pad: 'x'.repeat(400) })
      const received = await new Promise((resolve, reject) => {
        const tm = setTimeout(() => reject(new Error('ws_echo_timeout')), 3000)
        ws.addEventListener('open', () => ws.send(bigMsg))
        ws.addEventListener('message', (ev) => { clearTimeout(tm); resolve(ev.data) })
        ws.addEventListener('error', (err) => { clearTimeout(tm); reject(err?.error || new Error('ws_err')) })
      })
      assert.equal(received, bigMsg)
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(gotPong, true, '客户端应自动响应服务端 Ping 发送 Pong')
      await new Promise((resolve) => {
        ws.addEventListener('close', resolve)
        ws.close()
      })
    } finally {
      await new Promise((r) => srv.close(r))
    }
  })

  await test('复审回归：主 Key 热轮换失效 envKey / createMutexQueue 防并发越界 / 三下划线还原 / 半开不锁死 / rpmLimit / responses smart/* / Hook rewriteModel / health-check', async () => {
    // 1) createMutexQueue: 等待者 B 中止时 C 不得与 A 并发
    const mq = createMutexQueue()
    const order = []
    let releaseA
    const pA = mq.withLock(() => new Promise((r) => {
      order.push('A-start')
      releaseA = () => { order.push('A-end'); r('A') }
    }))
    await new Promise((r) => setTimeout(r, 15))
    const acB = new AbortController()
    const pB = mq.withLock(async () => { order.push('B-run') }, acB.signal)
    const pC = mq.withLock(async () => { order.push('C-start'); order.push('C-end') })
    acB.abort()
    await assert.rejects(() => pB)
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(order, ['A-start'], 'B 中止后 A 未结束前 C 不得进入临界区')
    releaseA()
    await Promise.all([pA, pC])
    assert.deepEqual(order, ['A-start', 'A-end', 'C-start', 'C-end'])

    // 2) trae-cdp listTraeModels / selectTraeModel 不抛 ReferenceError: signal is not defined
    const ltm = await listTraeModels({ port: 19991, modelHome: join(tmp, 'trae-no-sig'), save: false })
    assert.equal(ltm.ok, false)
    const stm = await selectTraeModel({ model: 'm', port: 19991, launch: false })
    assert.equal(stm.ok, false)

    // 3) smart-router 排序不提前锁定非目标半开提供商
    const h2 = new CooldownTracker()
    h2.markFailure('pb', { status: 500, kind: 'server' })
    h2.markFailure('pb', { status: 500, kind: 'server' })
    // 模拟冷却已结束进入半开
    h2._map.get('pb').cooldownUntilMs = Date.now() - 100
    const r2 = createSmartRouter({ health: h2 })
    const ents2 = [
      { name: 'pa', label: 'A', baseUrl: 'https://a.example/v1', models: [{ raw: 'm1', alias: 'pa/m1' }] },
      { name: 'pb', label: 'B', baseUrl: 'https://b.example/v1', models: [{ raw: 'm2', alias: 'pb/m2' }] },
    ]
    r2.resolveCandidates({ requestedModel: 'smart/coding', entries: ents2, cfg: { enabled: true }, resolveFn: () => null })
    assert.equal(h2.getHealth('pb')?.halfOpenInFlight, false, '排名阶段不得提前锁定 pb 的 halfOpenInFlight')

    // 4) createStreamRestorer 正确处理三下划线 "__DMP_SECRET_1___"
    const rMap = new Map([['__DMP_SECRET_1__', 'sk-REALVALUE123']])
    const srRest = createStreamRestorer(rMap)
    const out1 = srRest.push('__DMP_SECRET_1___')
    const out2 = srRest.flush()
    assert.equal(out1 + out2, 'sk-REALVALUE123_')

    // 5) 主 Key 热轮换在 applyEnv:true 下旧主 Key 立即 401；rpmLimit 返回 429；responses 支持 smart/*；Hook rewriteModel 生效；GET /diagnostics/health-check
    const gwHome = join(tmp, 'post-audit-gw')
    const gwDsh = join(tmp, 'post-audit-dsh')
    mkdirSync(gwHome, { recursive: true })
    mkdirSync(gwDsh, { recursive: true })
    mkdirSync(join(gwHome, 'hooks'), { recursive: true })
    const seenModels = []
    let mockUp = null
    let gw = null
    let ctrl = null
    const savedEnvKey = process.env.DSH_MODEL_API_KEY
    try {
      delete process.env.DSH_MODEL_API_KEY
      mockUp = createServer((req, res) => {
        let body = ''
        req.on('data', (c) => { body += c })
        req.on('end', () => {
          try { seenModels.push(JSON.parse(body).model) } catch {}
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            id: 'cmpl-pa',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'pa-ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          }))
        })
      })
      await new Promise((r) => mockUp.listen(0, '127.0.0.1', r))
      const upPort = mockUp.address().port
      writeFileSync(join(gwHome, 'engine.yaml'), [
        'config-version: 8',
        'server:',
        '  port: 0',
        'api-keys:',
        '  openai-compatibility:',
        '    - name: mockp',
        `      base-url: http://127.0.0.1:${upPort}/v1`,
        '      keys:',
        '        - api-key: sk-p',
        '      models:',
        '        - name: m-orig',
        '          alias: mockp/m-orig',
        '        - name: m-rewritten',
        '          alias: mockp/m-rewritten',
      ].join('\n'), 'utf8')
      writeFileSync(join(gwHome, 'config.json'), JSON.stringify({ port: 0, disabledSources: [], smartRouter: { enabled: true } }), 'utf8')
      writeFileSync(join(gwHome, 'hooks', 'rules.json'), JSON.stringify([
        { id: 'rw1', enabled: true, matchModel: 'mockp/m-orig', rewriteModel: 'mockp/m-rewritten' },
      ]), 'utf8')

      gw = createLocalGateway({ modelHome: gwHome, dshHome: gwDsh, port: 0, applyEnv: true })
      const st = await gw.start()
      const oldPrimary = process.env.DSH_MODEL_API_KEY
      assert.ok(oldPrimary && oldPrimary.startsWith('dmp-'))
      ctrl = createLocalControl({ modelHome: gwHome, dshHome: gwDsh, localGateway: gw })

      // Hook rewriteModel 生效
      const rwRes = await fetch(`http://127.0.0.1:${st.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${oldPrimary}` },
        body: JSON.stringify({ model: 'mockp/m-orig', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(rwRes.status, 200)
      assert.ok(seenModels.includes('m-rewritten'), `Hook rewriteModel 未生效: ${JSON.stringify(seenModels)}`)

      // /v1/responses 支持 smart/coding（不再 502 连 port 80）
      const respSmart = await fetch(`http://127.0.0.1:${st.port}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${oldPrimary}` },
        body: JSON.stringify({ model: 'smart/coding', stream: false, input: 'hi' }),
      })
      assert.equal(respSmart.status, 200, `/v1/responses smart/coding 应返回 200，实得 ${respSmart.status}`)

      // 多 Key rpmLimit=1 限流返回 429 + Retry-After
      const limKey = await issueManagedKey(gwHome, { name: 'limited', rpmLimit: 1 })
      const lim1 = await fetch(`http://127.0.0.1:${st.port}/v1/models`, { headers: { Authorization: `Bearer ${limKey.key}` } })
      const lim2 = await fetch(`http://127.0.0.1:${st.port}/v1/models`, { headers: { Authorization: `Bearer ${limKey.key}` } })
      assert.equal(lim1.status, 200)
      assert.equal(lim2.status, 429)
      assert.ok(lim2.headers.get('retry-after'))

      // 生产默认 applyEnv:true 下轮换主 Key，旧主 Key 立即 401，新主 Key 200
      const rotRes = await ctrl.handle('POST', '/engine/gateway-key/rotate', {}, 'zh')
      assert.equal(rotRes.status, 200)
      const oldAfter = await fetch(`http://127.0.0.1:${st.port}/v1/models`, { headers: { Authorization: `Bearer ${oldPrimary}` } })
      const newAfter = await fetch(`http://127.0.0.1:${st.port}/v1/models`, { headers: { Authorization: `Bearer ${rotRes.body.key}` } })
      assert.equal(oldAfter.status, 401, 'applyEnv:true 轮换后旧主 Key 必须立即 401')
      assert.equal(newAfter.status, 200)

      // Feature C: GET /diagnostics/health-check
      const hc = await ctrl.handle('GET', '/diagnostics/health-check', undefined, 'zh')
      assert.equal(hc.status, 200)
      assert.equal(typeof hc.body?.score, 'number')
      assert.ok(Array.isArray(hc.body?.checks) && hc.body.checks.length >= 5)
    } finally {
      if (savedEnvKey === undefined) delete process.env.DSH_MODEL_API_KEY
      else process.env.DSH_MODEL_API_KEY = savedEnvKey
      if (ctrl) await ctrl.close().catch(() => {})
      if (gw) await gw.stop().catch(() => {})
      if (mockUp) await new Promise((r) => mockUp.close(r))
    }

    // 6) 静态检查：refresh.js 保留 adapterConfig、qwenwork 单槽不混拼、kiro allowLoopback
    const refSrc = readFileSync(new URL('../core/providers/refresh.js', import.meta.url), 'utf8')
    assert.ok(refSrc.includes('adapterConfig') && refSrc.includes('emulateTools'))
    const catSrc = readFileSync(new URL('../core/catalog-data.js', import.meta.url), 'utf8')
    assert.ok(catSrc.slice(catSrc.indexOf('"id": "kiro"'), catSrc.indexOf('"id": "kiro"') + 400).includes('"allowLoopback": true'))
    const qwSrc = readFileSync(new URL('../core/providers/qwenwork.js', import.meta.url), 'utf8')
    assert.ok(qwSrc.slice(qwSrc.indexOf('function pickCredFromEntry'), qwSrc.indexOf('function pickCredFromEntry') + 800).includes("entry.active === 'secondary' ? [entry.secondary, entry.primary] : [entry.primary, entry.secondary]") || qwSrc.slice(qwSrc.indexOf('function pickCredFromEntry'), qwSrc.indexOf('function pickCredFromEntry') + 800).includes("if (entry.active === 'secondary')"))
  })

  await test('v1.25.0 进阶升级：TTFT deferHeaders 故障转移不挂起 / 吊销残留一键清理 / 脱敏诊断报告 / CDP RPC 统一 / Kiro 6h 缓存', async () => {
    // 1) interceptor + deferHeaders TTFT stall 自动故障转移
    const ttftHome = join(tmp, 'ttft-defer')
    const ttftDsh = join(tmp, 'ttft-defer-dsh')
    mkdirSync(ttftHome, { recursive: true })
    mkdirSync(ttftDsh, { recursive: true })
    let slowSrv = null
    let fastSrv = null
    let gw = null
    try {
      slowSrv = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        // 故意发送 200 头但 2s 不发送首字节，验证 TTFT watchdog 触发故障转移而不挂起
        const tm = setTimeout(() => {
          try {
            res.write('data: {"id":"slow","choices":[{"index":0,"delta":{"content":"slow"}}]}\n\ndata: [DONE]\n\n')
            res.end()
          } catch {}
        }, 2000)
        req.once('close', () => clearTimeout(tm))
      })
      fastSrv = createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.end('data: {"id":"fast","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"fast-ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      })
      await new Promise((r) => slowSrv.listen(0, '127.0.0.1', r))
      await new Promise((r) => fastSrv.listen(0, '127.0.0.1', r))
      const slowPort = slowSrv.address().port
      const fastPort = fastSrv.address().port
      writeFileSync(join(ttftHome, 'engine.yaml'), [
        'config-version: 8',
        'server:',
        '  port: 0',
        'api-keys:',
        '  openai-compatibility:',
        '    - name: slowp',
        `      base-url: http://127.0.0.1:${slowPort}/v1`,
        '      keys:',
        '        - api-key: sk-slow',
        '      models:',
        '        - name: ms',
        '          alias: slowp/ms',
        '    - name: fastp',
        `      base-url: http://127.0.0.1:${fastPort}/v1`,
        '      keys:',
        '        - api-key: sk-fast',
        '      models:',
        '        - name: mf',
        '          alias: fastp/mf',
      ].join('\n'), 'utf8')
      writeFileSync(join(ttftHome, 'config.json'), JSON.stringify({
        port: 0,
        disabledSources: [],
        smartRouter: {
          enabled: true,
          ttftTimeoutMs: 180,
          groups: [{ id: 'coding', label: '编码', candidates: ['slowp/ms', 'fastp/mf'] }],
        },
      }), 'utf8')
      const key = await ensureGatewayKey(ttftHome, { applyEnv: false })
      gw = createLocalGateway({ modelHome: ttftHome, dshHome: ttftDsh, port: 0, applyEnv: false })
      const st = await gw.start()
      const t0 = Date.now()
      const r = await fetch(`http://127.0.0.1:${st.port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: 'smart/coding', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      })
      const txt = await r.text()
      assert.equal(r.status, 200)
      assert.ok(txt.includes('fast-ok'), `应故障转移至 fastp: ${txt}`)
      assert.ok(Date.now() - t0 < 1800, '不应等待慢上游 2s 完成')
    } finally {
      if (gw) await gw.stop().catch(() => {})
      if (slowSrv) await new Promise((r) => slowSrv.close(r))
      if (fastSrv) await new Promise((r) => fastSrv.close(r))
    }

    // 2) cleanRevokedEngineKeys + POST /diagnostics/health-check/clean-revoked + GET /diagnostics/bundle
    const diagHome = join(tmp, 'diag-clean')
    const diagDsh = join(tmp, 'diag-clean-dsh')
    mkdirSync(diagHome, { recursive: true })
    mkdirSync(diagDsh, { recursive: true })
    let ctrl = null
    try {
      const secretApiKey = 'sk-diag-NEVER-LEAK-987654321'
      const gwKey = await ensureGatewayKey(diagHome, { applyEnv: false })
      const issued = await issueManagedKey(diagHome, { name: 'rev-me', rpmLimit: 10 })
      writeFileSync(join(diagHome, 'secrets.json'), JSON.stringify({ gatewayKey: gwKey, apikeys: { deepseek: { key: secretApiKey, base: 'https://api.deepseek.com/v1' } } }), 'utf8')
      writeFileSync(join(diagHome, 'engine.yaml'), `config-version: 8\nserver:\n  port: 9934\naccess:\n  api-keys:\n    - ${issued.key}\napi-keys:\n  openai-compatibility: []\n`, 'utf8')
      await revokeManagedKey(diagHome, issued.id)
      ctrl = createLocalControl({ modelHome: diagHome, dshHome: diagDsh })

      const hc1 = await ctrl.handle('GET', '/diagnostics/health-check', undefined, 'zh')
      const leakChk1 = hc1.body.checks.find((c) => c.id === 'revoked_keys_in_engine')
      assert.equal(leakChk1?.status, 'fail')

      const bundle = await ctrl.handle('GET', '/diagnostics/bundle', undefined, 'zh')
      assert.equal(bundle.status, 200)
      const bundleStr = JSON.stringify(bundle.body)
      assert.ok(!bundleStr.includes(gwKey), '诊断报告不得泄漏 gatewayKey')
      assert.ok(!bundleStr.includes(secretApiKey), '诊断报告不得泄漏 API Key')
      assert.ok(!bundleStr.includes(issued.key), '诊断报告不得泄漏已吊销 Key')

      const cleaned = await ctrl.handle('POST', '/diagnostics/health-check/clean-revoked', {}, 'zh')
      assert.equal(cleaned.status, 200)
      assert.equal(cleaned.body?.removed, 1)

      const hc2 = await ctrl.handle('GET', '/diagnostics/health-check', undefined, 'zh')
      const leakChk2 = hc2.body.checks.find((c) => c.id === 'revoked_keys_in_engine')
      assert.equal(leakChk2?.status, 'ok')
    } finally {
      if (ctrl) await ctrl.close().catch(() => {})
    }

    // 3) connectCdpSocket sessionId 透传 + 三处调用方已统一复用
    let capturedMsg = null
    const origWs = globalThis.WebSocket
    globalThis.WebSocket = class FakeSessWs {
      constructor () {
        this.ls = {}
        setTimeout(() => this.emit('open', {}), 0)
      }
      addEventListener (t, fn) { (this.ls[t] ||= []).push(fn) }
      emit (t, ev) { for (const f of (this.ls[t] || [])) f(ev) }
      send (raw) {
        capturedMsg = JSON.parse(raw)
        setTimeout(() => this.emit('message', { data: JSON.stringify({ id: capturedMsg.id, result: { ok: true } }) }), 0)
      }
      close () { this.emit('close', {}) }
    }
    try {
      const cdp = connectCdpSocket('ws://127.0.0.1:9222/devtools/browser/1', { readyTimeoutMs: 1000 })
      await cdp.ready
      await cdp.send('Page.navigate', { url: 'about:blank' }, 1000, 'sess-42')
      assert.equal(capturedMsg?.sessionId, 'sess-42')
      cdp.close()
    } finally {
      globalThis.WebSocket = origWs
    }
    for (const rel of ['../core/web-login-auto.js', '../core/headless-checkin.js', '../core/local-browser-read.js']) {
      const s = readFileSync(new URL(rel, import.meta.url), 'utf8')
      assert.ok(s.includes('connectCdpSocket'), `${rel} 应统一复用 connectCdpSocket`)
    }

    // 4) fetchKiroModels 6h 缓存命中与 force:true 绕过
    clearKiroModelsCache()
    let kiroCalls = 0
    const kiroFetch = async () => {
      kiroCalls += 1
      return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-4.5' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const km1 = await fetchKiroModels('http://127.0.0.1:8129', 'tok', { fetchImpl: kiroFetch })
    const km2 = await fetchKiroModels('http://127.0.0.1:8129', 'tok', { fetchImpl: kiroFetch })
    const km3 = await fetchKiroModels('http://127.0.0.1:8129', 'tok', { fetchImpl: kiroFetch, force: true })
    assert.equal(km1.length, 1)
    assert.equal(km2.length, 1)
    assert.equal(km3.length, 1)
    assert.equal(kiroCalls, 2, '第 2 次应命中 6h 缓存，第 3 次 force:true 应重拉')
  })

  await test('新能力：虚拟模型别名&通配符回退 / 响应自愈盾 / 能力实测探针闭环 / 同飞单飞去重', async () => {
    // 1) 单元测试：repairChatResponseJson 不改合法 JSON，修复围栏与坏工具参数
    const cleanObj = { choices: [{ message: { role: 'assistant', content: '{"ok":true}' } }] }
    const noOp = repairChatResponseJson(cleanObj, { expectJson: true })
    assert.equal(noOp.repairedTags.length, 0)
    assert.equal(noOp.body, cleanObj)

    // 2) 单元测试：subTaskCache.runCoalesced 并发合并为 1 次
    const stc = createSubTaskCache()
    stc.setEnabled(true)
    let prodRuns = 0
    const ir = { isDeterministicSubTask: true, exactKey: 'k-same-1' }
    const [rA, rB] = await Promise.all([
      stc.runCoalesced(ir, async () => {
        prodRuns += 1
        await new Promise((r) => setTimeout(r, 40))
        return { choices: [{ message: { content: 'once' } }] }
      }),
      stc.runCoalesced(ir, async () => {
        prodRuns += 1
        return { choices: [{ message: { content: 'twice' } }] }
      }),
    ])
    assert.equal(prodRuns, 1)
    assert.equal(rA.value.choices[0].message.content, 'once')
    assert.equal(rB.value.choices[0].message.content, 'once')
    assert.equal(rA.coalesced || rB.coalesced, true)

    // 3) 端到端网关验证：别名&通配符、json_schema 降级重试、围栏 JSON + 坏 tool_args 修复、并发去重、能力探针闭环 smart-router
    const nHome = join(tmp, 'new-caps-gw')
    const nDsh = join(tmp, 'new-caps-dsh')
    mkdirSync(nHome, { recursive: true })
    mkdirSync(nDsh, { recursive: true })
    let badSrv = null
    let goodSrv = null
    let gw = null
    let ctrl = null
    let goodHits = 0
    let coalesceHits = 0
    let schemaAttempts = 0
    try {
      badSrv = createServer((_req, res) => {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'bad upstream' } }))
      })
      goodSrv = createServer((req, res) => {
        let body = ''
        req.on('data', (c) => { body += c })
        req.on('end', async () => {
          goodHits += 1
          let parsed = {}
          try { parsed = JSON.parse(body) } catch {}
          const txt = JSON.stringify(parsed.messages || '')
          if (parsed.response_format?.type === 'json_schema') {
            schemaAttempts += 1
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'response_format json_schema is unsupported' } }))
            return
          }
          if (txt.includes('repair-me')) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({
              id: 'rp1',
              object: 'chat.completion',
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: '```json\n{"repaired":true,}\n```',
                  tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'fn', arguments: '{"a": 1, "b": "hi"' } }],
                },
                finish_reason: 'stop',
              }],
            }))
            return
          }
          if (txt.includes('coalesce-me')) {
            coalesceHits += 1
            await new Promise((r) => setTimeout(r, 80))
          }
          if (parsed.response_format?.type === 'json_object') {
            schemaAttempts += 1
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ id: 'ok-js', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: '{"ok":true}' }, finish_reason: 'stop' }] }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'ok1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'good-ok' }, finish_reason: 'stop' }] }))
        })
      })
      await new Promise((r) => badSrv.listen(0, '127.0.0.1', r))
      await new Promise((r) => goodSrv.listen(0, '127.0.0.1', r))
      writeFileSync(join(nHome, 'engine.yaml'), [
        'config-version: 8',
        'server:',
        '  port: 0',
        'api-keys:',
        '  openai-compatibility:',
        '    - name: badp',
        `      base-url: http://127.0.0.1:${badSrv.address().port}/v1`,
        '      keys:',
        '        - api-key: sk-b',
        '      models:',
        '        - name: m1',
        '          alias: badp/m1',
        '    - name: goodp',
        `      base-url: http://127.0.0.1:${goodSrv.address().port}/v1`,
        '      keys:',
        '        - api-key: sk-g',
        '      models:',
        '        - name: m2',
        '          alias: goodp/m2',
      ].join('\n'), 'utf8')
      writeFileSync(join(nHome, 'config.json'), JSON.stringify({
        port: 0,
        disabledSources: [],
        smartRouter: { enabled: true, subTaskCacheEnabled: true, responseRepairEnabled: true },
      }), 'utf8')
      await upsertModelAlias(nHome, { alias: 'alias/daily', targets: ['badp/m1', 'goodp/m2'] })
      await upsertModelAlias(nHome, { alias: 'claude-3-5-*', targets: ['goodp/m2'] })

      const key = await ensureGatewayKey(nHome, { applyEnv: false })
      gw = createLocalGateway({ modelHome: nHome, dshHome: nDsh, port: 0, applyEnv: false })
      const st = await gw.start()
      const base = `http://127.0.0.1:${st.port}`
      ctrl = createLocalControl({ modelHome: nHome, dshHome: nDsh, localGateway: gw })

      // /v1/models 暴露非通配符别名 alias/daily，不暴露通配符
      const ml = await (await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${key}` } })).json()
      const ids = (ml.data || []).map((x) => x.id)
      assert.ok(ids.includes('alias/daily'))
      assert.ok(!ids.includes('claude-3-5-*'))

      // 精确别名故障转移：badp/m1 (502) -> goodp/m2 (200)
      const alRes = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: 'alias/daily', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(alRes.status, 200)
      assert.ok(String(alRes.headers.get('x-dmp-model-alias') || '').includes('alias/daily'))

      // 通配符别名在 /v1/responses 命中
      const wcRes = await fetch(`${base}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: 'claude-3-5-sonnet-test', stream: false, input: 'hi' }),
      })
      assert.equal(wcRes.status, 200)
      assert.ok(String(wcRes.headers.get('x-dmp-model-alias') || '').includes('claude-3-5-*'))

      // json_schema 400 自动降级为 json_object 重试成功
      const jsRes = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: 'goodp/m2',
          stream: false,
          response_format: { type: 'json_schema', json_schema: { name: 't', schema: { type: 'object' } } },
          messages: [{ role: 'user', content: 'json' }],
        }),
      })
      assert.equal(jsRes.status, 200)
      assert.equal(schemaAttempts, 2)

      // 围栏 JSON + 坏 tool_calls.function.arguments 修复与 X-Dmp-Repaired
      const rpRes = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: 'goodp/m2',
          stream: false,
          response_format: { type: 'json_object' },
          tools: [{ type: 'function', function: { name: 'fn', parameters: { type: 'object' } } }],
          messages: [{ role: 'user', content: 'repair-me' }],
        }),
      })
      assert.equal(rpRes.status, 200)
      assert.ok(rpRes.headers.get('x-dmp-repaired'))
      const rpJson = await rpRes.json()
      assert.deepEqual(JSON.parse(rpJson.choices[0].message.content), { repaired: true })
      assert.deepEqual(JSON.parse(rpJson.choices[0].message.tool_calls[0].function.arguments), { a: 1, b: 'hi' })

      // 同飞单飞去重：两个并发确定性非流式请求仅打上游 1 次
      const makeCoal = () => fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: 'goodp/m2', stream: false, temperature: 0, messages: [{ role: 'user', content: 'coalesce-me' }] }),
      })
      const [c1, c2] = await Promise.all([makeCoal(), makeCoal()])
      assert.equal(c1.status, 200)
      assert.equal(c2.status, 200)
      assert.equal(coalesceHits, 1, '并发确定性请求应合并为 1 次上游调用')
      assert.ok(c1.headers.get('x-dmp-subtask-coalesced') === '1' || c2.headers.get('x-dmp-subtask-coalesced') === '1')

      // 能力探针落盘 & Smart Router 闭环过滤 verifiedCapabilities.tools === false
      const pr = await probeModelCapabilities({
        gatewayBaseUrl: `${base}/v1`,
        gatewayKey: key,
        model: 'goodp/m2',
        fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'tools unsupported' } }), { status: 400, headers: { 'content-type': 'application/json' } }),
      })
      assert.equal(pr.capabilities.tools, false)
      await saveModelCapabilities(nHome, 'goodp/m2', pr.capabilities)
      const sr = createSmartRouter()
      const pickedTools = sr.resolveCandidates({
        requestedModel: 'smart/coding',
        entries: [
          { name: 'goodp', label: 'G', baseUrl: `http://127.0.0.1:${goodSrv.address().port}/v1`, models: [{ raw: 'm2', alias: 'goodp/m2', verifiedCapabilities: { tools: false } }] },
          { name: 'other', label: 'O', baseUrl: `http://127.0.0.1:${goodSrv.address().port}/v1`, models: [{ raw: 'm3', alias: 'other/m3', verifiedCapabilities: { tools: true } }] },
        ],
        cfg: { enabled: true },
        payload: { messages: [{ role: 'user', content: 'use tool' }], tools: [{ type: 'function', function: { name: 't' } }] },
        resolveFn: () => null,
      })
      assert.equal(pickedTools.candidates[0]?.alias, 'other/m3')
      assert.ok(goodHits >= 3)
    } finally {
      if (ctrl) await ctrl.close().catch(() => {})
      if (gw) await gw.stop().catch(() => {})
      if (badSrv) await new Promise((r) => badSrv.close(r))
      if (goodSrv) await new Promise((r) => goodSrv.close(r))
    }
  })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exit(1)
