// tests/run.mjs —— 统一测试入口（显式清单，串行子进程，只信退出码）
//
// 用法：
//   node tests/run.mjs                     // 默认：隔离离线套件
//   node tests/run.mjs --live              // 追加本机/真实凭据用例
//   node tests/run.mjs --stress            // 追加大规模审计与性能基准
//   node tests/run.mjs --include smoke     // 只跑匹配的用例（配合 --live 可跑真机）
//   node tests/run.mjs --list              // 列出清单与分层
//   node tests/run.mjs --fail-fast         // 首个失败即停
//
// 环境变量等价：DMP_TEST_LIVE=1、DMP_TEST_STRESS=1、DMP_TEST_INCLUDE=smoke
// 规则：未知 / 未分类 / 歧义参数退出 2；任一选中用例非 0、信号终止或超时退出 1。

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

// tier: offline | live | stress；default=true 表示进入默认离线套件
const MANIFEST = [
  // ---- 默认离线：隔离临时目录 / mock / loopback ----
  { file: 'account-routes.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'account-ui.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'all-four-optimizations.mjs', tier: 'offline', default: true, timeout: 180000 },
  { file: 'auto-sync.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'credit-expiry-and-api-quota.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'credit-waste.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'engine-config.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'gateway-route.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'new-providers.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'orchestrator.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'provider-optimizations.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'providers-meoo.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'providers-qoder.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'providers-qwenwork.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'providers-responses-and-checkin.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'providers-trae.mjs', tier: 'offline', default: true, timeout: 120000, note: '离线：真实入口由 live 用例覆盖' },
  { file: 'security.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'settings-nav.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'smoke.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'token-saver.mjs', tier: 'offline', default: true, timeout: 180000 },
  { file: 'doubao-cdp.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'trae-cdp-queue.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'trae-cdp-security.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'trae-enhancements.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'usage-realtime.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'v160-fixes.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'vision-bridge.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'vision-engines.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'web-bridge.mjs', tier: 'offline', default: true, timeout: 180000 },

  // ---- live：本机应用 / 真实凭据 / 真实网络，默认不执行 ----
  { file: 'connectivity.mjs', tier: 'live', default: false, timeout: 120000 },
  { file: 'lobsterai-checkin.mjs', tier: 'live', default: false, timeout: 120000 },
  { file: 'providers-trae-cdp.mjs', tier: 'live', default: false, timeout: 300000 },
  { file: 'xiaohuanxiong.mjs', tier: 'live', default: false, timeout: 180000 },

  // ---- stress：大规模审计 / 性能基准，默认不执行 ----
  { file: 'core-perf.mjs', tier: 'stress', default: false, timeout: 300000 },
  { file: 'dpapi-perf.mjs', tier: 'stress', default: false, timeout: 300000 },
  { file: 'comprehensive-audit.mjs', tier: 'stress', default: false, timeout: 600000 },
  { file: 'deep-audit-120cat.mjs', tier: 'stress', default: false, timeout: 600000 },
  { file: 'deep-audit-50k.mjs', tier: 'stress', default: false, timeout: 600000 },
  { file: 'deep-audit-500k.mjs', tier: 'stress', default: false, timeout: 900000 },

  // ---- Trae 动态配置与审查修复离线回归 ----
  { file: 'trae-dynamic-config.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'next-gen-enhancements.mjs', tier: 'offline', default: true, timeout: 180000 },
  { file: 'next-wave-11.mjs', tier: 'offline', default: true, timeout: 180000 },
  { file: 'audit-fixes-v125.mjs', tier: 'offline', default: true, timeout: 120000 },
  { file: 'v126-features.mjs', tier: 'offline', default: true, timeout: 180000 },
]

function argValue (name) {
  const i = process.argv.indexOf(name)
  if (i < 0) return null
  const v = process.argv[i + 1]
  // 只接受下一个 token，且不能是另一个开关
  return v && !v.startsWith('--') ? v : ''
}

const wantLive = process.argv.includes('--live') || process.env.DMP_TEST_LIVE === '1'
const wantStress = process.argv.includes('--stress') || process.env.DMP_TEST_STRESS === '1'
const includeArg = argValue('--include') ?? process.env.DMP_TEST_INCLUDE ?? ''
const failFast = process.argv.includes('--fail-fast')
const listOnly = process.argv.includes('--list')

// ---------- 清单一致性 ----------
const onDisk = readdirSync(here).filter((f) => f.endsWith('.mjs') && f !== 'run.mjs').sort()
const known = new Map(MANIFEST.map((m) => [m.file, m]))
const unclassified = onDisk.filter((f) => !known.has(f))
const missing = MANIFEST.map((m) => m.file).filter((f) => !existsSync(join(here, f)))

if (listOnly) {
  for (const m of MANIFEST) {
    console.log(`${m.tier.padEnd(7)} ${m.default ? '*' : ' '} ${m.file.padEnd(38)} ${m.note || ''}`)
  }
  console.log(`\n合计 ${MANIFEST.length} 项：offline ${MANIFEST.filter(m => m.tier === 'offline').length} / live ${MANIFEST.filter(m => m.tier === 'live').length} / stress ${MANIFEST.filter(m => m.tier === 'stress').length}（* = 默认执行）`)
  process.exit(0)
}

if (unclassified.length) {
  console.error('[配置错误] 以下测试未在 tests/run.mjs 的 MANIFEST 中分类，先分类再运行：')
  for (const f of unclassified) console.error('  - ' + f)
  process.exit(2)
}
if (missing.length && !includeArg) {
  console.error('[配置错误] MANIFEST 中的文件不存在：')
  for (const f of missing) console.error('  - ' + f)
  process.exit(2)
}

// ---------- 选择 ----------
let selected = MANIFEST.filter((m) => {
  if (!existsSync(join(here, m.file))) return false
  if (m.tier === 'offline') return m.default
  if (m.tier === 'live') return wantLive
  if (m.tier === 'stress') return wantStress
  return false
})

if (includeArg) {
  const needle = includeArg.toLowerCase().replace(/\.mjs$/, '')
  const pool = MANIFEST.filter((m) => existsSync(join(here, m.file)) && (m.tier === 'offline' ? m.default || true : (m.tier === 'live' ? wantLive : wantStress)))
  const hits = pool.filter((m) => m.file.replace(/\.mjs$/, '').toLowerCase() === needle)
  const fuzzy = pool.filter((m) => m.file.replace(/\.mjs$/, '').toLowerCase().includes(needle))
  if (hits.length === 1) selected = hits
  else if (hits.length > 1 || fuzzy.length > 1) {
    console.error(`[参数错误] --include ${includeArg} 匹配到多项，请用完整文件名：`)
    for (const m of (hits.length ? hits : fuzzy)) console.error('  - ' + m.file)
    process.exit(2)
  } else if (fuzzy.length === 1) selected = fuzzy
  else {
    console.error(`[参数错误] 没有与 --include ${includeArg} 匹配的用例（用 --list 查看清单）`)
    process.exit(2)
  }
}

if (!selected.length) {
  console.error('[参数错误] 未选中任何用例。live/stress 需要显式 --live / --stress。')
  process.exit(2)
}

// ---------- 隔离环境 ----------
const sandbox = mkdtempSync(join(tmpdir(), 'dmp-test-'))
mkdirSync(join(sandbox, 'dsh-home'), { recursive: true })
mkdirSync(join(sandbox, 'dsh-model'), { recursive: true })

const SECRET_ENV = /(API_KEY|APIKEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET|PRIVATE_KEY)$/i
function baseEnv (item) {
  const env = { ...process.env }
  env.DMP_TEST = '1'
  env.DMP_TEST_SANDBOX = sandbox
  env.DSH_HOME = join(sandbox, 'dsh-home')
  env.DMP_MODEL_HOME = join(sandbox, 'dsh-model')
  // 离线用例绝不能吃到本机真实凭据；live 用例保留
  if (item.tier !== 'live') {
    for (const k of Object.keys(env)) if (SECRET_ENV.test(k)) delete env[k]
    delete env.DMP_TRAE_LIVE_OK
  }
  return env
}

function runOne (item) {
  return new Promise((resolvePromise) => {
    const started = Date.now()
    const child = spawn(process.execPath, [join(here, item.file)], {
      cwd: root,
      env: baseEnv(item),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => { out += d.toString() })
    child.stderr.on('data', (d) => { err += d.toString() })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        } else {
          child.kill('SIGKILL')
        }
      } catch { /* ignore */ }
    }, item.timeout)

    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const ms = Date.now() - started
      resolvePromise({ item, code, signal, ms, timedOut, out, err })
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolvePromise({ item, code: -1, signal: null, ms: Date.now() - started, timedOut: false, out, err: String(e && e.stack || e) })
    })
  })
}

function tail (text, maxLines = 40) {
  const lines = text.trimEnd().split(/\r?\n/)
  return lines.slice(-maxLines).join('\n')
}

console.log(`TEST RUNNER: ${selected.length} selected of ${MANIFEST.length} (tier: offline${wantLive ? '+live' : ''}${wantStress ? '+stress' : ''})`)
console.log(`sandbox: ${sandbox}`)
console.log('')

const failures = []
let passed = 0
for (const item of selected) {
  process.stdout.write(`[RUN ] ${item.file} ... `)
  const r = await runOne(item)
  const bad = r.timedOut || r.code !== 0 || r.signal
  if (bad) {
    failures.push(r)
    console.log(r.timedOut ? `TIMEOUT (${r.ms}ms)` : `FAIL (${r.ms}ms, exit=${r.code}${r.signal ? ', signal=' + r.signal : ''})`)
    const body = [r.out, r.err].filter(Boolean).join('\n')
    if (body) console.log('--- ' + item.file + ' output tail ---\n' + tail(body) + '\n--- end ---')
    if (failFast) break
  } else {
    passed++
    console.log(`PASS (${r.ms}ms)`)
  }
}

const timeoutCount = failures.filter((f) => f.timedOut).length
const failCount = failures.length - timeoutCount
const skipped = MANIFEST.length - selected.length
console.log('')
console.log(`TEST RUNNER: ${passed} passed, ${failCount} failed, ${timeoutCount} timed out, ${skipped} not selected`)
if (failures.length) {
  console.log('failed: ' + failures.map((f) => f.item.file).join(', '))
}

try { rmSync(sandbox, { recursive: true, force: true }) } catch { /* ignore */ }
process.exitCode = failures.length ? 1 : 0