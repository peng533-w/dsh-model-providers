// tests/dpapi-perf.mjs — DPAPI 原生助手 + PowerShell 双路径契约测试、性能基准、store 缓存、并发模型拉取与前端轮询优化测试
import { execFileSync } from 'node:child_process'
import { createCipheriv, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { setImmediate as idle } from 'node:timers/promises'
import {
  dpapiUnprotect,
  aesGcmOpenV10,
  clearDpapiCache,
  dpapiStats,
  resetNativeProbe,
} from '../core/dpapi.js'
import { readJsonSafe, writeFileAtomic, writeBatchAtomic, clearJsonCache } from '../core/store.js'
import { createOrchestrator } from '../core/orchestrator.js'
import { formatDisplayNameWithRate, lookupModelMeta } from '../core/local-gateway.js'

let pass = 0
let fail = 0
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra || '') }
}

function psProtect(plainBuf) {
  const script =
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
    '$e=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Convert]::ToBase64String($e)'
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: plainBuf.toString('base64'),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  })
  return Buffer.from(out.trim(), 'base64')
}

/* ── 1. DPAPI 原生助手 vs PowerShell 双路径契约 + 延迟基准 ── */
if (process.platform === 'win32') {
  clearDpapiCache()
  resetNativeProbe()
  const secret = randomBytes(32)
  const cipherBuf = psProtect(secret)
  const cipherB64 = cipherBuf.toString('base64')
  const prefixedB64 = Buffer.concat([Buffer.from('DPAPI', 'ascii'), cipherBuf]).toString('base64')

  const t0Native = performance.now()
  const outNative = await dpapiUnprotect(cipherB64, { backend: 'native' })
  const msNative = (performance.now() - t0Native).toFixed(1)

  const t0Ps = performance.now()
  const outPs = await dpapiUnprotect(cipherB64, { backend: 'powershell' })
  const msPs = (performance.now() - t0Ps).toFixed(1)

  t('DPAPI 双路径解密原始密文逐字节一致',
    outNative.equals(secret) && outPs.equals(secret),
    `native=${outNative.length}B ps=${outPs.length}B`)

  const outNativeP5 = await dpapiUnprotect(prefixedB64, { backend: 'native', stripPrefix5: true })
  const outPsP5 = await dpapiUnprotect(prefixedB64, { backend: 'powershell', stripPrefix5: true })
  t('DPAPI 双路径解密 DPAPI 前缀密文逐字节一致',
    outNativeP5.equals(secret) && outPsP5.equals(secret))

  // auto 模式：先并发两次（验证 in-flight 合并），再 hit 内存缓存
  clearDpapiCache()
  const sBefore = dpapiStats()
  const [a1, a2] = await Promise.all([
    dpapiUnprotect(cipherB64, { backend: 'auto' }),
    dpapiUnprotect(cipherB64, { backend: 'auto' }),
  ])
  const sAfterCoalesce = dpapiStats()
  const t0Cache = performance.now()
  const a3 = await dpapiUnprotect(cipherB64, { backend: 'auto' })
  const msCache = (performance.now() - t0Cache).toFixed(3)
  const sAfterCache = dpapiStats()

  t('DPAPI auto 模式并发合并与内存缓存命中',
    a1.equals(secret) && a2.equals(secret) && a3.equals(secret) &&
    (sAfterCoalesce.nativeCalls - sBefore.nativeCalls) === 1 &&
    (sAfterCoalesce.inflightHits - sBefore.inflightHits) >= 1 &&
    (sAfterCache.cacheHits - sAfterCoalesce.cacheHits) === 1,
    JSON.stringify({ sBefore, sAfterCoalesce, sAfterCache }))

  // 防篡改：修改返回 Buffer 不污染缓存
  a3[0] ^= 0xff
  const a4 = await dpapiUnprotect(cipherB64, { backend: 'auto' })
  t('DPAPI 缓存返回防御性拷贝', a4.equals(secret))

  // 原生助手缺失时自动降级 PowerShell
  clearDpapiCache()
  const sPreFb = dpapiStats()
  const outFb = await dpapiUnprotect(cipherB64, {
    backend: 'auto',
    nativeHelperPath: join(tmpdir(), 'definitely-missing-dpapi-helper.exe'),
  })
  const sPostFb = dpapiStats()
  t('DPAPI 原生助手缺失时自动回退 PowerShell 成功',
    outFb.equals(secret) && (sPostFb.psCalls - sPreFb.psCalls) === 1)

  // 非法输入被拒
  let badRejected = false
  try { await dpapiUnprotect('not!!valid$$b64') } catch { badRejected = true }
  t('DPAPI 拒绝非法 Base64 输入', badRejected)

  console.log(`BENCH: DPAPI native=${msNative}ms | powershell=${msPs}ms | ram-cache=${msCache}ms`)
} else {
  console.log('skip DPAPI win32 tests (non-windows)')
}

/* ── 2. AES-256-GCM v10 加解密契约 ── */
{
  const key = randomBytes(32)
  const nonce = randomBytes(12)
  const plain = Buffer.from('{"token":"demo-token-123"}', 'utf8')
  const enc = createCipheriv('aes-256-gcm', key, nonce)
  const ct = Buffer.concat([enc.update(plain), enc.final()])
  const blob = Buffer.concat([Buffer.from('v10', 'ascii'), nonce, ct, enc.getAuthTag()])
  const dec = aesGcmOpenV10(blob, key)
  t('aesGcmOpenV10 正常往返解密', dec.equals(plain))

  let badV10 = false
  try { aesGcmOpenV10(Buffer.from('v20short'), key) } catch { badV10 = true }
  t('aesGcmOpenV10 拒绝非 v10/过短数据', badV10)
}

/* ── 3. core/store.js stat 守卫缓存与写入立即失效 ── */
{
  clearJsonCache()
  const dir = mkdtempSync(join(tmpdir(), 'dmp-store-cache-'))
  try {
    const f1 = join(dir, 'a.json')
    const f2 = join(dir, 'b.json')
    await writeFileAtomic(f1, JSON.stringify({ v: 1 }), { keepBak: false })
    const r1 = await readJsonSafe(f1, {})
    r1.v = 999 // 验证返回拷贝不污染缓存
    const r2 = await readJsonSafe(f1, {})
    await writeFileAtomic(f1, JSON.stringify({ v: 2 }), { keepBak: false })
    const r3 = await readJsonSafe(f1, {})
    await writeBatchAtomic(dir, [[f1, { v: 3 }], [f2, { ok: true }]], { keepBak: false })
    const [r4, r5] = await Promise.all([readJsonSafe(f1, {}), readJsonSafe(f2, {})])
    t('store.js 缓存返回拷贝且 writeFileAtomic / writeBatchAtomic 立即失效',
      r2.v === 1 && r3.v === 2 && r4.v === 3 && r5.ok === true,
      JSON.stringify({ r2, r3, r4, r5 }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/* ── 4. core/orchestrator.js 并发 listAvailableModels + 缓存 + llm/adapters-updated 失效 ── */
{
  const dir = mkdtempSync(join(tmpdir(), 'dmp-orch-perf-'))
  try {
    const orch = createOrchestrator({ modelHome: dir, dshHome: dir })
    let resolveCalls = 0
    let maxInFlight = 0
    let curInFlight = 0
    let adapterListener = null

    const mockCtx = {
      on: () => () => {},
      effect: (fn) => fn(),
      inject: (deps, cb) => {
        if (!deps.includes('llm')) return
        cb({
          agents: { list: () => [] },
          tools: { register: () => () => {}, guard: () => () => {} },
          systemPrompt: { section: () => () => {} },
          on: (ev, fn) => {
            if (ev === 'llm/adapters-updated') adapterListener = fn
            return () => {}
          },
          effect: (fn) => fn(),
          llm: {
            listProviders: () => [
              { id: 'p1', name: 'P1' },
              { id: 'p2', name: 'P2' },
            ],
            listModels: async (pid) => Array.from({ length: 6 }, (_, i) => ({ provider: pid, id: `${pid}-m${i}`, name: `M${i}` })),
            resolveModelInfo: async (pid, mid) => {
              resolveCalls += 1
              curInFlight += 1
              if (curInFlight > maxInFlight) maxInFlight = curInFlight
              await new Promise((r) => setTimeout(r, 20))
              curInFlight -= 1
              return { provider: pid, id: mid, name: mid, context: { contextWindow: 128000 }, reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }] } }
            },
          },
        })
      },
    }
    orch.attachHost(mockCtx)
    await orch.updateConfig({ enabled: true })

    const t0 = performance.now()
    const first = await orch.listAvailableModels()
    const msFirst = (performance.now() - t0).toFixed(1)
    const callsAfterFirst = resolveCalls

    const second = await orch.listAvailableModels()
    const callsAfterSecond = resolveCalls

    const third = await orch.listAvailableModels({ force: true })
    const callsAfterForce = resolveCalls

    // 触发 llm/adapters-updated 后应自动失效缓存
    adapterListener?.()
    await orch.listAvailableModels()
    const callsAfterEvent = resolveCalls

    t('orchestrator listAvailableModels 并发拉取 (>1) 且 15s 缓存命中',
      first.models.length === 12 &&
      second.models.length === 12 &&
      third.models.length === 12 &&
      maxInFlight >= 4 &&
      callsAfterFirst === 12 &&
      callsAfterSecond === 12 &&
      callsAfterForce === 24 &&
      callsAfterEvent === 36,
      JSON.stringify({ maxInFlight, callsAfterFirst, callsAfterSecond, callsAfterForce, callsAfterEvent }))

    console.log(`BENCH: orchestrator 12 models parallel=${msFirst}ms maxInFlight=${maxInFlight}`)
    orch.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/* ── 5. client.js 轮询优化：编排关闭时不启 6s 定时器 + 页面隐藏暂停 ── */
{
  const uiSrc = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    .replace('module.exports = { name, inject, apply }', 'module.exports = { OrchestratorChipBody }')

  let ui, cursor, intervals = 0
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
    useEffect(fn, deps) {
      const i = cursor++
      const prev = state[i]
      const changed = !prev || !Array.isArray(deps) || deps.length !== prev.length || deps.some((d, idx) => d !== prev[idx])
      if (changed) { state[i] = deps || []; effects.push(fn) }
    },
  }
  const win = {
    __ModuleLoader__: { load({ factory }) { ui = factory(() => react) } },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => {},
  }
  runInNewContext(uiSrc, {
    window: win,
    document: { hidden: false, documentElement: { lang: 'zh' }, addEventListener: () => {}, removeEventListener: () => {}, getElementById: () => ({}), head: { appendChild: () => {} }, createElement: () => ({}) },
    localStorage: { getItem: () => JSON.stringify({ sessionId: 's1' }) },
    navigator: { language: 'zh-CN' },
    fetch: async () => Response.json({ ok: true, enabled: false, presets: [], session: { active: false } }),
    console,
    URL,
    CustomEvent: class { constructor(type) { this.type = type } },
    setInterval: () => { intervals += 1; return intervals },
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  })
  const render = () => {
    cursor = 0
    ui.OrchestratorChipBody({ sessionIdProp: 's1' })
    while (effects.length) effects.shift()()
  }
  render()
  await idle()
  render()
  t('OrchestratorChipBody 在 enabled=false 时不创建 6s 轮询定时器', intervals === 0, `intervals=${intervals}`)
}

/* ── 6. 检查 core/control.js 无残留 bridgeCall 死代码 ── */
{
  const ctrlSrc = readFileSync(new URL('../core/control.js', import.meta.url), 'utf8')
  t('core/control.js 已移除全部 bridgeCall / readBridgeInfo / mergeBridgeSources 死代码',
    !/\b(bridgeCall|readBridgeInfo|mergeBridgeSources|bridgeResultOrNull)\b/.test(ctrlSrc))
}

/* ── 7. 模型友好名称与跨区域回退 ── */
{
  t('formatDisplayNameWithRate 优先使用可读 meta.name 并避免重复前缀',
    formatDisplayNameWithRate('Qoder 国内', 'qmodel_latest', { name: 'Qwen4-Max', creditDisplay: '0.4x' }) === 'Qoder 国内 · Qwen4-Max · 0.4x' &&
    formatDisplayNameWithRate('CodeArts', 'glm-5.3', { name: 'GLM-5.3', creditDisplay: '0.79x' }) === 'CodeArts · glm-5.3 · 0.79x' &&
    formatDisplayNameWithRate('Qoder 国内', 'jmodel', { name: 'Qoder 国内 · Step-5', creditDisplay: '0.18x' }) === 'Qoder 国内 · Step-5 · 0.18x')

  const mergedMeta = lookupModelMeta(
    { qoder: { qmodel_latest: { name: 'Qwen4-Max', contextWindow: 200000 } }, 'qoder-global': { qmodel_latest: { creditDisplay: '0.4x' } } },
    'qoder-global',
    'qmodel_latest',
  )
  t('lookupModelMeta *-global 回退继承基础区可读名称且保留本区倍率',
    mergedMeta?.name === 'Qwen4-Max' && mergedMeta?.creditDisplay === '0.4x' && mergedMeta?.contextWindow === 200000,
    JSON.stringify(mergedMeta))
}

console.log(`DPAPI-PERF RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
