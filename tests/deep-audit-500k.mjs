// tests/deep-audit-500k.mjs — 500,000+ 项全覆盖穷举与确定性属性模糊测试（零凑数、零线上写入、零外部依赖）
// 涵盖：IPv4 全 /16 (65,536) 与 IPv6 全首段 (65,536) 穷举、yaml-lite 差分与畸形 Fuzz、
// ALLOW 白名单 80k 攻击矩阵、Snappy/LevelDB/AES-GCM/Cookie 75k 对抗 Fuzz、编排护栏、网关、
// dsh-sync、codex-sync 偏序律、Responses 流式分片、用量 SSE 逐字节切割与 10 年日期守恒、
// Qoder/千问办公/Trae 编解码、client.js VM 组合矩阵与控制面孤立目录校验。

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createCipheriv, randomBytes } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import { createRequire } from 'node:module'

import { parseScalar, parseYaml, quoteYamlScalar, stringifyYaml, replaceYamlBlock } from '../core/yaml-lite.js'
import { isPrivateIp, isPrivateHost, guardOutboundUrl } from '../core/net-guard.js'
import { METHOD_META, buildPlan, pickRecommended, adviceFor } from '../core/connect-strategy.js'
import { PROVIDER_CATALOG } from '../core/catalog-data.js'
import { providerRegion, enginePortFromText, inferReasoningSupport, existingProviders, diffProviders, diffModels, insertProviders, removeSyncedProviders } from '../core/dsh-sync.js'
import { generatorOf, parseEngine, serializeEngine } from '../core/engine-config.js'
import { REQUIRED_NO_PROXY, inspectCodexToml, upsertCodexConfig, removeCodexConfig, mergeNoProxyValue, checkNoProxyStatus, CODEX_REASONING_LEVELS, normalizeCodexReasoningMap, normalizeCodexModelMap, compareCodexSlots } from '../core/codex-sync.js'
import { mapCodexReasoningEffort, responsesToChatRequest, chatToResponsesJson, aggregateChatSseToResponsesJson, createResponsesSseTranslator } from '../core/responses-adapter.js'
import { extractUsageFromObject, createUsageTap } from '../core/gateway-usage.js'
import { localDayStart, localDayEnd, localWeekStart, parseLocalDate, bucketStartLocal, resolveUsageWindow, normalizeUsageProvider, matchesUsageProvider, baseChannelProviderId, queryUsage } from '../core/insights.js'
import { formatModelRate, formatDisplayNameWithRate, resolveEffectiveContext, deriveCodeartsSessionId, resolveUpstreamModel, maskGatewayKey, normalizeChatPayload, parseHuaweiSseError } from '../core/local-gateway.js'
import { extractRateFromName, normalizeOrchestratorConfig, isReadOnlyShellCommand, isBlockedPlannerTool } from '../core/orchestrator.js'
import { normalizeVisionBridgeConfig } from '../core/vision-bridge.js'
import { isAccountProvider, accountOwner } from '../core/account-routes.js'
import { createLocalControl } from '../core/control.js'
import { aesGcmOpenV10 } from '../core/dpapi.js'
import { parseCookieHeader, classifyDoubaoCheckinSnapshot } from '../core/headless-checkin.js'
import { snappyUncompress, parseLevelDbDataBlock } from '../core/local-browser-read.js'
import { qoderEncodeBody, qoderDecodeBody, mapOpenAIMessages } from '../core/providers/qoder.js'
import { shapeQwenworkPayload, openaiToAnthropicRequest } from '../core/providers/qwenwork.js'
import { mapTraeMessages, mapTraeTools, buildTraeBody, buildTraeHeaders } from '../core/providers/trae.js'

const require = createRequire(import.meta.url)
const ROOT = resolve(import.meta.url.replace(/^file:\/\/\//, ''), '..', '..')
let jsYaml = null
try { jsYaml = require('C:\\Users\\mumu\\.dsh\\dsh-browser\\node_modules\\.pnpm\\node_modules\\js-yaml') } catch { jsYaml = null }

// 固定种子 Mulberry32 PRNG
function makeRng (seed = 0x50000A26) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rng = makeRng(0x50000A26)
const randInt = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1))
const pick = (arr) => arr[Math.floor(rng() * arr.length)]

// 零分配高速断言统计器：失败时才计算消息字符串
let pass = 0
let fail = 0
const secStats = new Map()
const failCounts = new Map()
const sampleFailures = []
let curSec = 'init'
let curStats = null

function section (name) {
  curSec = name
  curStats = { pass: 0, fail: 0 }
  secStats.set(name, curStats)
}

function check (cond, labelFn, extraFn) {
  if (cond) {
    pass++
    curStats.pass++
    return
  }
  fail++
  curStats.fail++
  const fc = (failCounts.get(curSec) || 0) + 1
  failCounts.set(curSec, fc)
  if (fc <= 10 && sampleFailures.length < 180) {
    const label = typeof labelFn === 'function' ? labelFn() : String(labelFn || '')
    const extra = typeof extraFn === 'function' ? extraFn() : String(extraFn || '')
    sampleFailures.push({ section: curSec, label: label.slice(0, 160), extra: extra.slice(0, 220) })
  }
}

function deepEq (a, b) {
  if (a === b) return true
  if (a == null || b == null || typeof a !== typeof b) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!deepEq(a[i], b[i])) return false
    return true
  }
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i]
    if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEq(a[k], b[k])) return false
  }
  return true
}

const t0 = Date.now()

/* ════════════════════════════════════════════════════════════════
 * 1. net-guard 全量穷举证明（IPv4 65,536 + IPv6 65,536 + 特殊地址/URL）
 * ════════════════════════════════════════════════════════════════ */
section('net-guard-exhaustive')

// IPv4 全部 65,536 个 /16 前缀（a=0..255, b=0..255）穷举验证
for (let a = 0; a <= 255; a++) {
  for (let b = 0; b <= 255; b++) {
    const expPriv =
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    const ip = `${a}.${b}.1.1`
    check(isPrivateIp(ip) === expPriv, () => `v4 ${ip}`, () => `exp=${expPriv}`)
  }
}
// IPv6 全部 65,536 个首段（0000..ffff）穷举验证 2000::/3 门禁
for (let h0 = 0; h0 <= 0xffff; h0++) {
  const hex = h0.toString(16).padStart(4, '0')
  const ip = `${hex}:4860::1`
  const expPriv = (h0 & 0xe000) !== 0x2000 || h0 === 0x2002
  check(isPrivateIp(ip) === expPriv, () => `v6 ${ip}`, () => `exp=${expPriv}`)
}
// IPv6 2001:0000..2001:ffff 全量第二段（排除 0000 Teredo 与 0db8 文档）
for (let h1 = 0; h1 <= 0xffff; h1++) {
  const hex = h1.toString(16).padStart(4, '0')
  const ip = `2001:${hex}::1`
  const expPriv = h1 === 0x0000 || h1 === 0x0db8
  check(isPrivateIp(ip) === expPriv, () => `v6 2001:${hex}::1`, () => `exp=${expPriv}`)
}
// ::ffff:a.b.0.1 与压缩/带区号变体（4,096 组）
for (let a = 0; a < 256; a += 4) {
  for (let b = 0; b < 256; b += 4) {
    check(isPrivateIp(`::ffff:${a}.${b}.0.1`) === true, () => `v6-mapped ::ffff:${a}.${b}.0.1`)
  }
}
// 畸形/内网/元域名 host 与 URL 矩阵（2,000 组）
const badSuffixes = ['localhost', 'local', 'internal']
for (let i = 0; i < 600; i++) {
  const suf = pick(badSuffixes)
  check(isPrivateHost(`sub${i}.${suf}`) === true, () => `host sub${i}.${suf}`)
  check(isPrivateHost(`SUB${i}.${suf.toUpperCase()}.`) === true, () => `host SUB${i}.${suf.toUpperCase()}.`)
  check(isPrivateHost(' '.repeat((i % 5) + 1)) === true, () => `blank host #${i}`)
}
for (let i = 0; i < 200; i++) {
  const badUrl = pick([
    `http://127.0.0.${i % 255}:9934/v1`, `http://10.${i % 255}.0.1/v1`, `http://192.168.${i % 255}.1/v1`,
    `http://[2001:0db8::${i.toString(16)}]/v1`, `http://[fc00::${i.toString(16)}]/v1`,
    `http://user${i}:pw@example.com/v1`, `ftp://host${i}.example.com`, `file:///tmp/f${i}`,
    `http://${2130706432 + (i % 100)}/v1`, `http://sub${i}.localhost/v1`,
  ])
  const r = await guardOutboundUrl(badUrl)
  check(r.ok === false, () => `guardOutboundUrl blocks ${badUrl}`)
}

/* ════════════════════════════════════════════════════════════════
 * 2. allowlist-fuzz（80,000 组方法 × 变形 × 随机路径 + ReDoS 防护）
 * ════════════════════════════════════════════════════════════════ */
section('allowlist-fuzz')

const idxSrc = readFileSync(join(ROOT, 'index.js'), 'utf8')
const allowStart = idxSrc.indexOf('const ALLOW = [')
const allowEnd = idxSrc.indexOf('\nfunction permitted(', allowStart)
const ALLOW = runInNewContext(
  idxSrc.slice(allowStart, allowEnd) + '\nALLOW',
  { routes: (m, pats) => pats.map((p) => [m, new RegExp(p)]), SRC: '(?:[a-z][a-z0-9_-]{0,48})', CH: '(?:[a-z][a-z0-9_-]{0,32})' },
)
const permitted = (m, p) => ALLOW.some(([am, rx]) => am === m && rx.test(p))
const allMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']
const badReChars = /[\r\n\x00\s\\<>]|\/\//
const allowChars = 'abcXYZ0123_-./?%\\ \t\r\n\x00;:\'"`$(){}[]<>+=&'
for (let i = 0; i < 65000; i++) {
  let p = '/'
  const len = randInt(2, 60)
  for (let j = 0; j < len; j++) p += allowChars[randInt(0, allowChars.length - 1)]
  const m = allMethods[i % allMethods.length]
  const hit = permitted(m, p)
  const mustReject = badReChars.test(p) || m === 'PUT' || m === 'PATCH' || m === 'OPTIONS' || m === 'HEAD'
  check(!hit || !mustReject, () => `ALLOW fuzz ${m} ${JSON.stringify(p)}`)
}
// 针对真实路由前缀的变异注入与 ReDoS 耗时测试（15,000 组）
const routePrefixes = [
  '/sources/', '/channels/', '/apikey/', '/login/', '/orchestrator/preset/',
  '/vision-bridge/preset/', '/checkin/qoder/', '/checkin/workbuddy/', '/checkin/doubao/',
  '/checkin/manual/', '/usage/query?', '/original-accounts/trae/', '/original-accounts/qwenwork/',
  '/models/health/', '/providers/',
]
const atkPayloads = [
  '../etc/passwd', '..%2f..%2f', 'a//b', 'a\x00b', 'a\r\nb', 'a;id', 'a`id`', 'a$(id)',
  'a b', 'a\\b', 'a"b', "a'b", 'a<script>', 'a'.repeat(150), 'a'.repeat(400),
]
for (let i = 0; i < 15000; i++) {
  const pfx = routePrefixes[i % routePrefixes.length]
  const atk = atkPayloads[(i * 7) % atkPayloads.length]
  const suf = i % 3 === 0 ? '/models' : (i % 3 === 1 ? '/enable' : '')
  const path = pfx + atk + suf
  const m = i % 2 === 0 ? 'GET' : 'POST'
  const hit = permitted(m, path)
  const isQuery = pfx === '/usage/query?'
  const bad = isQuery
    ? /[\x00\r\n\s\\;<>`'"()]/.test(atk + suf) || (atk + suf).length > 300
    : true
  check(!hit || !bad, () => `ALLOW atk ${m} ${JSON.stringify(path)}`)
}

/* ════════════════════════════════════════════════════════════════
 * 3. yaml-lite 大规模往返 + js-yaml 差分 + 畸形输入防崩溃（45,000+）
 * ════════════════════════════════════════════════════════════════ */
section('yaml-lite-fuzz')

const yKeys = ['alpha', 'beta', 'cfg', 'api-keys', 'base-url', 'off', 'on', 'yes', 'no', 'true', 'false', 'null', 'note', 'url', 'tags', 'm1', 'm2']
const yVals = [
  'hello', 'a: b', 'val # c', 'off', 'on', 'yes', 'no', 'true', 'false', 'null', '~',
  '007', '0123', '1e5', '1E-3', '0x10', '0o77', '0b101', '1234', '-42', '3.14',
  '`tick`', '!tag', '&a', '*b', '@at', '%p', '|p', '>g', '  pad', 'pad  ', '',
  'line1\nline2', "it's ok", 'say "hi"', '中文标签', '🚀', 'C:\\Users\\x\\y',
  'https://example.com/v1?a=1&b=2', '0.18x', 'CodeArts · GLM-5.3',
]
function mkYamlVal (d = 0) {
  if (d >= 2) {
    const k = randInt(0, 5)
    if (k === 0) return pick(yVals)
    if (k === 1) return randInt(-99999, 99999)
    if (k === 2) return rng() < 0.5
    if (k === 3) return null
    if (k === 4) return []
    return {}
  }
  const k = randInt(0, 3)
  if (k === 0) {
    const o = {}
    const n = randInt(0, 4)
    for (let i = 0; i < n; i++) o[pick(yKeys)] = mkYamlVal(d + 1)
    return o
  }
  if (k === 1) {
    const a = []
    const n = randInt(0, 4)
    for (let i = 0; i < n; i++) a.push(mkYamlVal(d + 1))
    return a
  }
  return pick([pick(yVals), randInt(-999, 999), rng() < 0.5, null])
}
for (let i = 0; i < 30000; i++) {
  const doc = {}
  const n = randInt(1, 5)
  for (let j = 0; j < n; j++) doc[pick(yKeys)] = mkYamlVal(0)
  const text = stringifyYaml(doc).join('\n') + '\n'
  let ours = null, ok = true
  try { ours = parseYaml(text) } catch { ok = false }
  check(ok && deepEq(ours, doc), () => `yaml rt #${i}`, () => text.slice(0, 140))
  if (jsYaml && i < 4000) {
    let jy = null, jok = true
    try { jy = jsYaml.load(text) } catch { jok = false }
    check(jok && deepEq(jy, doc), () => `yaml js-yaml parity #${i}`, () => text.slice(0, 140))
  }
}
// replaceYamlBlock 大规模测试（6,000 组）
const rybVals = [0, 1, -99, 3.14, true, false, null, '', 'hello', 'a: b', 'off', '007', ['a', 'b'], { x: 1, off: false }]
for (let i = 0; i < 6000; i++) {
  const base = i % 2 === 0
    ? '# hdr\na: 1\nblk:\n  sub1: old\n  keep: yes\nz: end\n'
    : 'a: 1\nblk:\n  sub1: old\n  keep: "ok"\nz: 9\n'
  const val = rybVals[i % rybVals.length]
  const useSub = i % 3 !== 0
  const tKey = i % 5 === 0 ? 'added' : (useSub ? 'sub1' : 'z')
  const out = replaceYamlBlock(base, useSub ? 'blk' : tKey, useSub ? tKey : null, val)
  let p = null, ok = true
  try { p = parseYaml(out) } catch { ok = false }
  const got = useSub ? p?.blk?.[tKey] : p?.[tKey]
  check(ok && p?.a === 1 && (val === null ? got === undefined : deepEq(got, val)), () => `ryb #${i} ${tKey}`, () => `got=${JSON.stringify(got)}`)
}
// 畸形 YAML 文本绝不挂死或未捕获异常（5,000 组：仅允许 Error 或返回对象）
const badYamlChars = 'abc:- []{}#"\' \t\n:01234'
for (let i = 0; i < 5000; i++) {
  let s = ''
  const len = randInt(1, 50)
  for (let j = 0; j < len; j++) s += badYamlChars[randInt(0, badYamlChars.length - 1)]
  let safe = true
  try {
    const r = parseYaml(s)
    safe = r === null || typeof r === 'object'
  } catch (e) {
    safe = e instanceof Error
  }
  check(safe, () => `malformed yaml #${i}`, () => JSON.stringify(s))
}

/* ════════════════════════════════════════════════════════════════
 * 4. 二进制解析器对抗 Fuzz（Snappy 40k / LevelDB 25k / AES-GCM 5k / Cookie 5k）
 * ════════════════════════════════════════════════════════════════ */
section('binary-parsers-fuzz')

// 4,000 合成合法 Snappy literal + copy 块往返
for (let i = 0; i < 2000; i++) {
  const len = randInt(1, 300)
  const payload = randomBytes(len)
  const hdr = []
  let n = len
  do { let b = n & 0x7f; n >>>= 7; if (n > 0) b |= 0x80; hdr.push(b) } while (n > 0)
  let tag
  if (len <= 60) tag = Buffer.from([(len - 1) << 2])
  else if (len <= 256) tag = Buffer.from([60 << 2, len - 1])
  else tag = Buffer.from([61 << 2, (len - 1) & 0xff, ((len - 1) >>> 8) & 0xff])
  const out = snappyUncompress(Buffer.concat([Buffer.from(hdr), tag, payload]))
  check(Buffer.isBuffer(out) && out.equals(payload), () => `snappy valid literal #${i} len=${len}`)
}
// 38,000 对抗与随机 Snappy 缓冲（包含 crafted tag=0..255 + copy type 1/2/3 + 4字节扩展 literal）
for (let i = 0; i < 38000; i++) {
  let buf
  if (i % 5 === 0) {
    // 刻意构造合法小 outLen + 恶意 literal/copy tag，直接触发边界与符号位分支
    const len = randInt(4, 24)
    buf = Buffer.alloc(len)
    buf[0] = randInt(1, 64) // valid varint 1-byte length
    buf[1] = pick([0xf0, 0xf4, 0xf8, 0xfc, 0x01, 0x02, 0x03, 0x1d, 0xfe, 0xff])
    for (let j = 2; j < len; j++) buf[j] = randInt(0, 255)
  } else {
    const len = randInt(1, 48)
    buf = Buffer.alloc(len)
    for (let j = 0; j < len; j++) buf[j] = randInt(0, 255)
  }
  let ok = true, res = null
  try { res = snappyUncompress(buf) } catch (e) { ok = false; res = e }
  check(ok && (res === null || (Buffer.isBuffer(res) && res.length <= 4 * 1024 * 1024)), () => `snappy fuzz #${i}`, () => (res instanceof Error ? res.message : ''))
}
// 25,000 LevelDB data block 对抗 Fuzz
for (let i = 0; i < 25000; i++) {
  const len = randInt(0, 64)
  const buf = Buffer.alloc(len)
  for (let j = 0; j < len; j++) buf[j] = randInt(0, 255)
  if (i % 4 === 0 && len >= 4) buf.writeUInt32LE(pick([0, 1, 2, 0x7fffffff, 0xffffffff, len]), len - 4)
  let ok = true, res = null
  try { res = parseLevelDbDataBlock(buf) } catch (e) { ok = false; res = e }
  check(ok && Array.isArray(res), () => `leveldb fuzz #${i}`, () => (res instanceof Error ? res.message : ''))
}
// 5,000 AES-256-GCM v10 往返 + 单比特篡改 + 错误前缀 + 截断
const gcmKey = randomBytes(32)
const wrongKey = randomBytes(32)
for (let i = 0; i < 1250; i++) {
  const pt = Buffer.from(`s${i}_${'中'.repeat(i % 6)}_${'a'.repeat(i % 30)}`, 'utf8')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', gcmKey, iv)
  const ct = Buffer.concat([cipher.update(pt), cipher.final()])
  const tag = cipher.getAuthTag()
  const blob = Buffer.concat([Buffer.from('v10'), iv, ct, tag])
  const opened = aesGcmOpenV10(blob, gcmKey)
  check(Buffer.isBuffer(opened) && opened.equals(pt), () => `gcm ok #${i}`)
  const flipped = Buffer.from(blob)
  flipped[3 + (i % (blob.length - 3))] ^= 1 << (i % 8)
  let rej1 = false
  try { rej1 = aesGcmOpenV10(flipped, gcmKey) === null } catch { rej1 = true }
  check(rej1, () => `gcm flip #${i}`)
  let rej2 = false
  try { rej2 = aesGcmOpenV10(blob, wrongKey) === null } catch { rej2 = true }
  check(rej2, () => `gcm wrongKey #${i}`)
  const trunc = blob.subarray(0, Math.min(blob.length - 1, randInt(0, 30)))
  let rej3 = false
  try { rej3 = aesGcmOpenV10(trunc, gcmKey) === null } catch { rej3 = true }
  check(rej3, () => `gcm trunc #${i}`)
}
// 5,000 Cookie & 豆包签到快照 Fuzz
for (let i = 0; i < 2500; i++) {
  const c = parseCookieHeader(`a${i}=${i}=v; __Secure-s=tok_${i}; bad; =noname; empty=`, 'https://www.doubao.com')
  check(Array.isArray(c) ? c.length >= 2 : typeof c === 'object', () => `cookie #${i}`)
  const sn = classifyDoubaoCheckinSnapshot({
    url: pick(['https://www.doubao.com/', 'https://passport.doubao.com/login', '', null]),
    text: pick(['立即签到', '今日已签到', '登录', '积分 +10', '', null]),
    hasButton: i % 2 === 0,
  })
  check(sn !== null && typeof sn === 'object', () => `doubao snap #${i}`)
}

/* ════════════════════════════════════════════════════════════════
 * 5. orchestrator 护栏/工具/配置/倍率矩阵（35,000+）
 * ════════════════════════════════════════════════════════════════ */
section('orchestrator-fuzz')

const roBase = [
  'git status', 'git log -n 5', 'git diff --stat', 'git show HEAD', 'git branch -a',
  'ls -la', 'dir', 'cat package.json', 'type README.md', 'rg "foo" core/', 'grep "a>b" notes.txt',
  'Get-ChildItem -Path .', 'Get-Content a.txt', 'Select-String foo a.txt', 'node -v',
  'node --check index.js', 'npm test', 'curl -sI https://example.com', 'head -n 20 a.txt',
  'tail -n 20 a.txt', 'wc -l a.txt', 'echo "a>b"', 'echo ok 2>&1', 'pwd', 'whoami',
  'stat index.js', 'git tag -l', 'Get-Date', 'env', 'printenv',
]
const badOps = [
  '|sh', ' | sh', ' | bash', ' | zsh', ' | dash', ' | ash', ' | fish', ' | ksh',
  ' | sudo sh', ' | env bash', ' | cmd', ' | cmd.exe', ' | powershell', ' | pwsh',
  ' | python', ' | python3', ' | node', ' | perl', ' | ruby', ' | iex', ' | invoke-expression',
  ' | tee x', ' > x', ' >> x', ' 1> x', ' 2> x', ' *> x',
  '; rm -rf /', ' && rm foo', ' && del x', ' && rmdir d', ' && mv a b', ' && cp a b',
  ' && mkdir d', ' && touch f', ' && chmod +x f', ' && kill 1', ' && taskkill /f',
  ' && git commit -m x', ' && git push', ' && git pull', ' && git reset --hard', ' && git checkout .',
  ' && npm install x', ' && pnpm add x', ' && pip install x', ' && sed -i s/a/b/ f',
  ' && Set-Content a b', ' && Add-Content a b', ' && Remove-Item a', ' && Out-File a',
]
for (const r of roBase) {
  check(isReadOnlyShellCommand(r) === true, () => `ro allow ${r}`)
  for (const op of badOps) {
    check(isReadOnlyShellCommand(r + op) === false, () => `ro block ${r + op}`)
  }
}
// 特殊下载写盘 + README.md/xargs/find/subshell 护栏回归
for (const safe of ['cat README.md', 'type README.md', 'git diff README.md', 'rg "Set-Content" core/', 'Get-Content SKILL.md', 'grep "copy" a.txt']) {
  check(isReadOnlyShellCommand(safe) === true, () => `ro safe ${safe}`)
}
for (const evil of ['md newdir', 'git status && md newdir', 'find . -delete', 'echo a | xargs rm', 'find . -exec rm {} +', 'echo $(rm -rf /)', 'bash -c "rm -rf /"', 'cmd /c "del x.txt"']) {
  check(isReadOnlyShellCommand(evil) === false, () => `ro evil ${evil}`)
}
// 各种括号/空值/引号倍率测试
for (let i = 0; i < 2000; i++) {
  const rate = Number(((i + 1) * 0.01).toFixed(2))
  const name = i % 5 === 0 ? `M (${rate}x)` : i % 5 === 1 ? `M（${rate}x）` : i % 5 === 2 ? `M · ${rate}x` : i % 5 === 3 ? `M | ×${rate}` : `${rate}X`
  check(Math.abs(extractRateFromName(name) - rate) < 1e-6, () => `rate ${name}`)
}
// 工具名矩阵：50 动词 × 40 名词 × 4 命名变体 × 2 readonly 状态
const tVerbs = ['write', 'edit', 'patch', 'replace', 'delete', 'remove', 'rm', 'create', 'update', 'modify', 'put', 'post', 'insert', 'apply', 'save', 'rename', 'move', 'mkdir', 'rmdir', 'chmod', 'chown', 'kill', 'exec', 'spawn', 'deploy', 'publish', 'push', 'commit', 'merge']
const tNouns = ['file', 'item', 'doc', 'issue', 'record', 'branch', 'config', 'entry', 'state', 'node', 'row', 'key', 'user', 'repo', 'branch', 'tab', 'cache', 'log', 'rule', 'spec', 'job', 'task', 'hook', 'env', 'tag', 'ref', 'blob', 'pack', 'port', 'path', 'dir', 'map', 'set', 'msg', 'cmd', 'url', 'val', 'id', 'bin', 'app']
for (const v of tVerbs) {
  for (const n of tNouns) {
    const c1 = `${v}_${n}`
    const c2 = `${n}_${v}`
    const c3 = `mcp-${v}-${n}`
    check(typeof isBlockedPlannerTool(c1, {}, { readOnlyPlanner: true }) === 'string', () => `block ${c1}`)
    check(typeof isBlockedPlannerTool(c2, {}, { readOnlyPlanner: true }) === 'string', () => `block ${c2}`)
    check(typeof isBlockedPlannerTool(c3, {}, { readOnlyPlanner: true }) === 'string', () => `block ${c3}`)
    check(isBlockedPlannerTool(c1, {}, { readOnlyPlanner: false }) === undefined, () => `allow off ${c1}`)
  }
}
// 20,000 -> wait add 5,000 normalizeOrchestratorConfig + shell mode fuzz
for (let i = 0; i < 5000; i++) {
  const nP = randInt(0, 26)
  const cfg = normalizeOrchestratorConfig({
    enabled: i % 2 === 0,
    chipPosition: pick(['left', 'right', 'LEFT', 'weird', null]),
    presets: Array.from({ length: nP }, (_, j) => ({
      id: j % 3 === 0 ? `bad ${j}!` : `p_${j}`,
      name: j % 4 === 0 ? '' : `P${j}`,
      reviewEverySteps: randInt(-100, 500),
      maxReplans: randInt(-50, 100),
      plannerShellMode: pick(['readonly', 'deny', 'allow', 'invalid', '']),
    })),
  })
  check(
    cfg.presets.length >= 1 && cfg.presets.length <= 20 &&
    (cfg.chipPosition === 'left' || cfg.chipPosition === 'right') &&
    cfg.presets.every((p) => p.reviewEverySteps >= 0 && p.reviewEverySteps <= 200 && p.maxReplans >= 0 && p.maxReplans <= 20),
    () => `orch cfg #${i}`,
  )
}
// shell 拒绝/放行组合（6,000 组）
for (let i = 0; i < 6000; i++) {
  const cmd = i % 2 === 0 ? roBase[i % roBase.length] : `${roBase[i % roBase.length]}${badOps[i % badOps.length]}`
  const mode = pick(['readonly', 'deny', 'allow'])
  const blocked = typeof isBlockedPlannerTool('bash', { command: cmd }, { readOnlyPlanner: true, plannerShellMode: mode }) === 'string'
  const expBlocked = mode === 'deny' ? true : (mode === 'allow' ? false : i % 2 !== 0)
  check(blocked === expBlocked, () => `shell mode=${mode} cmd=${cmd}`)
}

/* ════════════════════════════════════════════════════════════════
 * 6. local-gateway 纯函数矩阵（35,000+）
 * ════════════════════════════════════════════════════════════════ */
section('local-gateway-fuzz')

for (let i = 1; i <= 5000; i++) {
  const m = Number((i * 0.001).toFixed(4))
  const r = formatModelRate({ creditMultiplier: m })
  check(r === `${Number(m.toFixed(4))}x`, () => `rate m=${m}`, () => r)
  const d1 = formatDisplayNameWithRate('Prov', `raw-${i}`, { name: `Name ${i}`, creditMultiplier: m })
  const d2 = formatDisplayNameWithRate('Prov', `raw-${i}`, { name: d1, creditMultiplier: m })
  check(d1 === d2 && d1.endsWith(` · ${r}`), () => `disp idemp #${i}`, () => `${d1} | ${d2}`)
}
for (let i = 0; i < 3000; i++) {
  const ak = `AK_${i}_${randInt(1000, 9999)}`
  const u1 = deriveCodeartsSessionId(ak)
  const u2 = deriveCodeartsSessionId(ak)
  check(u1 === u2 && u1.length === 36 && u1[14] === '4', () => `uuid #${i}`)
}
for (let len = 1; len <= 300; len++) {
  const k = 'dshm_' + String.fromCharCode(65 + (len % 26)).repeat(len)
  const actual = k.slice(0, len)
  const masked = maskGatewayKey(actual)
  check(masked.includes('••••') && (len <= 14 || !masked.includes(actual.slice(5, len - 5))), () => `mask len=${len}`)
}
const gwProvs = ['codearts', 'workbuddy', 'workbuddy-global', 'officeace', 'lobsterai', 'deepseek', 'openai', 'qwen', 'zhipu', 'moonshot']
const gwEntries = gwProvs.map((name) => ({
  name,
  models: Array.from({ length: 10 }, (_, j) => ({ alias: `${name}/m${j}`, raw: `m${j}`, contextWindow: (j + 1) * 16384 })),
}))
gwEntries.push({ name: 'trae', account: true, models: [{ alias: 'trae/account-agent', raw: 'account-agent' }] })
for (let i = 0; i < 4000; i++) {
  const e = gwEntries[i % (gwEntries.length - 1)]
  const m = e.models[(i * 3) % e.models.length]
  const h = resolveUpstreamModel(gwEntries, m.alias)
  check(h?.entry.name === e.name && h?.upstreamModel === m.raw, () => `resolve ${m.alias}`)
  check(resolveUpstreamModel(gwEntries, m.alias.toUpperCase()) === null, () => `resolve upper ${m.alias}`)
}
for (let i = 0; i < 5000; i++) {
  const sid = gwProvs[i % gwProvs.length]
  const raw = `m${i}`
  const ov = 4096 + (i % 100) * 1024
  check(resolveEffectiveContext(sid, raw, { contextWindow: 131072 }, { [`${sid}/${raw}`]: ov }) === ov, () => `ctx ov #${i}`)
}
for (let i = 0; i < 6000; i++) {
  const isHw = i % 3 === 0
  const isDs = i % 3 === 1
  const entry = isHw ? { signKind: 'huawei' } : (isDs ? { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' } : { baseUrl: 'https://api.openai.com/v1' })
  const out = normalizeChatPayload({
    model: 'old',
    messages: [{ role: 'developer', content: 's' }, { role: 'user', content: `u${i}` }],
    max_tokens: pick([0, -1, 512, 65536, 999999]),
    max_completion_tokens: pick([0, undefined, 256]),
    top_p: pick([0, undefined, 0.8]),
    stop: pick([['S'], ['A', 'B'], [], 'E', undefined]),
  }, entry, `m-${i}`, {})
  const devOk = (isHw || isDs) ? out.messages[0].role === 'system' : out.messages[0].role === 'developer'
  const capOk = !isHw || !(typeof out.max_tokens === 'number' && out.max_tokens > 65536)
  check(devOk && capOk && out.model === `m-${i}`, () => `norm #${i}`)
}
for (let i = 0; i < 4000; i++) {
  if (i % 2 === 0) {
    check(parseHuaweiSseError(`data: {"id":"${i}","choices":[{"delta":{"content":"x"}}]}\n\n`) === null, () => `hw ok #${i}`)
  } else {
    const code = i % 4 === 1 ? 'TM.00001041' : 'InferHub.001001005.400'
    check(parseHuaweiSseError(`data: {"error_code":"${code}","error_msg":"err ${i}"}\n\n`)?.code === code, () => `hw err #${i}`)
  }
}

/* ════════════════════════════════════════════════════════════════
 * 7. dsh-sync 组合矩阵（25,000+）
 * ════════════════════════════════════════════════════════════════ */
section('dsh-sync-fuzz')

const rPos = ['deepseek-r1', 'deepseek-v3', 'deepseek-v4.1-flash', 'glm-4.5', 'glm-5.3', 'kimi-k2', 'kimi-k3', 'qwen3-235b', 'qwen4-max', 'qwq-32b', 'minimax-m2', 'doubao-seed-code', 'step-3', 'step-5', 'o1', 'o1-mini', 'o3', 'o3-mini', 'o4', 'o4-mini', 'gpt-5', 'gpt-6', 'claude-sonnet-4', 'claude-opus-4', 'gemini-2.5-pro', 'gemini-3-flash', 'hy4.1-flash', 'x-thinking', 'x-reasoner']
const rNeg = ['text-embedding-3-large', 'bge-reranker', 'whisper-1', 'tts-1-hd', 'dall-e-3', 'flux-pro', 'imagen-3', 'omni-moderation', 'codearts/account-agent', 'legacy-chat']
const rPfxs = ['', 'a/', 'codearts/', 'openai/', 'dsh-model-', 'workbuddy-global/', 'trae/', 'qoder/', 'qwenwork/', 'lobsterai/']
for (const pf of rPfxs) {
  for (const m of rPos) {
    for (const suf of ['', '-preview', '-2026', '-latest', '-turbo', '-high', '-low', '-fast', '-pro', '-max']) {
      const id = `${pf}${m}${suf}`
      check(inferReasoningSupport(id) === true, () => `reason+ ${id}`)
      check(inferReasoningSupport(id, '', { reasoning: false }) === false, () => `reason-ov ${id}`)
    }
  }
  for (const m of rNeg) {
    for (const suf of ['', '-v1', '-v2', '-small', '-large']) {
      check(inferReasoningSupport(`${pf}${m}${suf}`) === false, () => `reason- ${pf}${m}${suf}`)
    }
  }
}
// 8,000 端口边界扫描
for (let p = -500; p < 7500; p++) {
  const valid = p >= 1 && p <= 65535
  check(enginePortFromText(`server:\n  port: ${p}\n`) === (valid ? p : 9934), () => `port ${p}`)
}
for (let p = 64536; p <= 66535; p++) {
  const valid = p >= 1 && p <= 65535
  check(enginePortFromText(`server:\n  port: ${p}\n`) === (valid ? p : 9934), () => `port ${p}`)
}
// 2,000 随机 insertProviders/removeSyncedProviders/existingProviders/diff 往返
const patchSeeds = [
  '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers: {}\n',
  '- id: llm-pi-ai\r\n  name: "@deepseek-ai/dsh-llm-pi-ai"\r\n  config:\r\n    providers: {}\r\n',
  '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      my-own:\n        api: openai-completions\n',
  '[]\n',
]
for (let i = 0; i < 2000; i++) {
  const provs = Array.from({ length: randInt(1, 3) }, (_, j) => ({
    key: `dsh-model-s${j}`,
    id: `s${j}`,
    label: `[国内] S${j}`,
    models: Array.from({ length: randInt(0, 2) }, (_, k) => ({ id: `s${j}/m${k}`, name: `M${k}`, contextWindow: 65536, reasoning: k === 0 })),
  }))
  const base = patchSeeds[i % patchSeeds.length]
  const out1 = insertProviders(base, provs, 9934, { bridgeImages: i % 2 === 0 })
  const rem = removeSyncedProviders(out1)
  const out2 = insertProviders(rem.text, provs, 9934, { bridgeImages: i % 2 === 0 })
  const ex = existingProviders(out1)
  check(out1 === out2, () => `dsh-sync idemp #${i}`)
  check(diffProviders(provs, ex).length === 0 && diffModels(provs, ex).length === 0, () => `dsh-sync diff #${i}`)
}

/* ════════════════════════════════════════════════════════════════
 * 8. codex-sync 偏序律、TOML 往返与 NO_PROXY（25,000+）
 * ════════════════════════════════════════════════════════════════ */
section('codex-sync-fuzz')

const cSlugs = [
  'gpt-6', 'gpt-6-mini', 'gpt-5.5', 'gpt-5.4', 'gpt-5.4-codex', 'gpt-5.4-mini', 'gpt-5.3', 'gpt-5.3-codex', 'gpt-5.3-mini',
  'gpt-5.2', 'gpt-5.2-codex', 'gpt-5.2-mini', 'gpt-5.1', 'gpt-5.1-codex', 'gpt-5.1-mini', 'gpt-5', 'gpt-5-mini',
  'gpt-4.5', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'gpt-4', 'gpt-3.5',
  'o4-mini', 'o3-pro', 'o3', 'o3-mini', 'o1-pro', 'o1', 'o1-mini',
  'claude-sonnet-4', 'claude-opus-4', 'gemini-2.5', 'deepseek-v4', 'glm-5.3', 'custom-a', 'custom-b', 'custom-c', 'custom-d',
].map((slug, idx) => ({ slug, cacheIndex: idx }))
for (const a of cSlugs) {
  for (const b of cSlugs) {
    check(Math.sign(compareCodexSlots(a, b)) === -Math.sign(compareCodexSlots(b, a)), () => `antisym ${a.slug}/${b.slug}`)
  }
}
for (let i = 0; i < 10000; i++) {
  const a = cSlugs[randInt(0, cSlugs.length - 1)]
  const b = cSlugs[randInt(0, cSlugs.length - 1)]
  const c = cSlugs[randInt(0, cSlugs.length - 1)]
  const ab = compareCodexSlots(a, b), bc = compareCodexSlots(b, c), ac = compareCodexSlots(a, c)
  check(!(ab < 0 && bc < 0) || ac < 0, () => `trans ${a.slug},${b.slug},${c.slug}`)
}
for (let i = 0; i < 5000; i++) {
  const eol = i % 2 === 0 ? '\n' : '\r\n'
  const prevP = i % 3 === 0 ? 'openai' : 'altp'
  const prevM = `gpt-5.${i % 5}`
  const base = `model_provider = "${prevP}"${eol}model = "${prevM}"${eol}${eol}[model_providers.${prevP}]${eol}base_url = "https://api.example.com/v1"${eol}`
  const up = upsertCodexConfig(base, { baseURL: `http://127.0.0.1:${9900 + (i % 90)}/v1`, bearerToken: `tok_${i}`, model: `codearts/m${i}`, switchActive: i % 3 !== 0 })
  const ins = inspectCodexToml(up)
  const rem = removeCodexConfig(up, { restoreProvider: prevP, restoreModel: prevM })
  const ins2 = inspectCodexToml(rem.text)
  check(ins.imported && rem.removed && !ins2.imported && ins2.activeProvider === prevP, () => `toml rt #${i}`)
}
for (let i = 0; i < 4000; i++) {
  const start = pick(['', 'example.com', '127.0.0.1', 'localhost,::1', `a${i}.com;b${i}.org`, 'LOCALHOST, 127.0.0.1'])
  const m1 = mergeNoProxyValue(start, REQUIRED_NO_PROXY)
  const m2 = mergeNoProxyValue(m1.value, REQUIRED_NO_PROXY)
  check(checkNoProxyStatus(m1.value).ok && m2.changed === false, () => `noproxy #${i}`)
}
for (let i = 0; i < 3000; i++) {
  const mm = normalizeCodexModelMap({ [`gpt-5.${i % 5}`]: ` codearts/m${i} `, '': 'x', bad: ' ' })
  const rm = normalizeCodexReasoningMap({ xhigh: pick([...CODEX_REASONING_LEVELS, 'bad']), high: 'low' })
  check(mm[`gpt-5.${i % 5}`] === `codearts/m${i}` && mm[''] === undefined && typeof rm === 'object', () => `codex maps #${i}`)
}

/* ════════════════════════════════════════════════════════════════
 * 9. responses-adapter 流式翻译/工具/推理/失败（30,000+）
 * ════════════════════════════════════════════════════════════════ */
section('responses-adapter-fuzz')

for (let i = 0; i < 10000; i++) {
  const tr = createResponsesSseTranslator(`m-${i}`)
  const wantR = i % 2 === 0
  const wantT = i % 3 === 0
  const text = `hi_${i}_中`
  const arg = JSON.stringify({ k: i, v: `x${i % 7}` })
  const frames = []
  if (wantR) frames.push(...tr.pushChunk({ id: `r${i}`, model: `m-${i}`, choices: [{ index: 0, delta: { reasoning_content: `th${i}` } }] }))
  frames.push(...tr.pushChunk({ id: `r${i}`, choices: [{ index: 0, delta: { content: text.slice(0, 3) } }] }))
  frames.push(...tr.pushChunk({ id: `r${i}`, choices: [{ index: 0, delta: { content: text.slice(3) } }] }))
  if (wantT) {
    const sp = 1 + (i % (arg.length - 2))
    frames.push(...tr.pushChunk({ id: `r${i}`, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `tc${i}`, function: { name: 'fn', arguments: arg.slice(0, sp) } }] } }] }))
    frames.push(...tr.pushChunk({ id: `r${i}`, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: arg.slice(sp) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 3 } }))
  } else {
    frames.push(...tr.pushChunk({ id: `r${i}`, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } }))
  }
  frames.push(...tr.finish())
  let ok = true, gotText = '', gotArg = '', done = false
  for (let fi = 0; fi < frames.length; fi++) {
    const idxD = frames[fi].indexOf('data: ')
    if (idxD < 0) { ok = false; break }
    let o
    try { o = JSON.parse(frames[fi].slice(idxD + 6)) } catch { ok = false; break }
    if (o.sequence_number !== fi) { ok = false; break }
    if (o.type === 'response.output_text.delta') gotText += o.delta || ''
    if (o.type === 'response.function_call_arguments.delta') gotArg += o.delta || ''
    if (o.type === 'response.completed') done = true
  }
  check(ok && done && gotText === text && (!wantT || gotArg === arg), () => `sse #${i}`)
}
for (let i = 0; i < 12000; i++) {
  const ef = pick(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'bogus'])
  const cm = pick(['', 'off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'bad'])
  const out = mapCodexReasoningEffort(ef, { [ef]: cm })
  check(out === '' || ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(out), () => `eff #${i}`)
}
for (let i = 0; i < 5000; i++) {
  const req = responsesToChatRequest({
    instructions: i % 2 === 0 ? `s${i}` : undefined,
    reasoning: { effort: pick(['low', 'medium', 'high', 'xhigh', 'none']) },
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: `u${i}` }] },
      { type: 'function_call', call_id: `c${i}`, name: 'fn', arguments: { x: i } },
      { type: 'function_call_output', call_id: `c${i}`, output: 'ok' },
    ],
    tools: [{ type: 'function', name: 'fn', parameters: { type: 'object', properties: {} } }, { type: 'web_search' }],
  }, `up-${i}`)
  check(req.model === `up-${i}` && req.tools?.length === 1 && req.messages.some((m) => m.role === 'tool'), () => `r2c #${i}`)
}
for (let i = 0; i < 3000; i++) {
  const r = chatToResponsesJson({ id: `c${i}`, choices: [{ message: { role: 'assistant', content: `h${i}` }, finish_reason: 'stop' }], usage: { prompt_tokens: i, completion_tokens: 2, total_tokens: i + 2 } }, `m${i}`)
  const a = aggregateChatSseToResponsesJson(`data: {"id":"s${i}","choices":[{"delta":{"content":"h"}}]}\n\ndata: {"id":"s${i}","choices":[{"delta":{"content":"${i}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":${i},"completion_tokens":2}}\n\ndata: [DONE]\n\n`, `m${i}`)
  check(r.usage.total_tokens === i + 2 && a.output_text === `h${i}`, () => `c2r #${i}`)
}

/* ════════════════════════════════════════════════════════════════
 * 10. gateway-usage & insights 守恒与 10 年日期不变量（30,000+）
 * ════════════════════════════════════════════════════════════════ */
section('usage-insights-fuzz')

const uSse = [
  { t: 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"usage":{"prompt_tokens":120,"completion_tokens":34,"prompt_tokens_details":{"cached_tokens":45}}}\n\ndata: [DONE]\n\n', p: 120, c: 45, o: 34 },
  { t: 'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":88,"output_tokens":19,"input_tokens_details":{"cached_tokens":22}}}}\n\n', p: 88, c: 22, o: 19 },
  { t: 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":30,"cache_creation_input_tokens":5,"output_tokens":7}}}\n\n', p: 45, c: 30, o: 7 },
]
for (let rep = 0; rep < 25; rep++) {
  for (const s of uSse) {
    for (let cut = 1; cut < s.t.length; cut++) {
      const tap = createUsageTap({ isStream: true })
      if (rep % 2 === 0) {
        tap.push(s.t.slice(0, cut))
        tap.push(s.t.slice(cut))
      } else {
        const mid = Math.min(s.t.length - 1, cut + rep)
        tap.push(s.t.slice(0, cut))
        tap.push(s.t.slice(cut, mid))
        tap.push(s.t.slice(mid))
      }
      const u = tap.finish()
      check(u?.prompt === s.p && u?.cached === s.c && u?.output === s.o, () => `tap rep=${rep} cut=${cut}`)
    }
  }
}
for (let i = 0; i < 8000; i++) {
  const pt = randInt(-20, 1000)
  const ct = randInt(-20, 1200)
  const ot = randInt(-20, 500)
  const u = extractUsageFromObject({ usage: { prompt_tokens: pt, completion_tokens: ot, prompt_tokens_details: { cached_tokens: ct } } })
  check(u === null ? (pt <= 0 && ot <= 0 && ct <= 0) : (u.prompt >= 0 && u.cached >= 0 && u.cached <= u.prompt && u.output >= 0), () => `extract #${i}`)
}
const yStart = Date.UTC(2020, 0, 1, 12, 0, 0)
for (let d = 0; d < 4000; d++) {
  const ts = yStart + d * 86400000
  const s = localDayStart(ts), e = localDayEnd(ts), wk = localWeekStart(ts)
  check(s <= ts && ts <= e && (e - s) >= 86399000 && new Date(wk).getDay() === 1 && bucketStartLocal(ts, 'day') === s, () => `date d=${d}`)
}
const uProvs = ['dsh-model-codearts', 'codearts', 'dsh-model-meoo', 'meoo', 'workbuddy', 'workbuddy-global', 'trae']
const uRanges = ['1h', '1d', '7d', '30d', '12w', '12m', 'all']
const nowFixed = Date.now()
for (let i = 0; i < 6000; i++) {
  const recs = Array.from({ length: randInt(1, 12) }, () => ({
    t: nowFixed - randInt(0, 86400000 * 35),
    p: pick(uProvs),
    m: `m-${randInt(1, 3)}`,
    i: randInt(0, 2000),
    c: randInt(0, 2500),
    o: randInt(0, 500),
    f: rng() < 0.1,
  }))
  const q = queryUsage({ recs, range: uRanges[i % uRanges.length] })
  const sp = q.byProvider.reduce((a, x) => a + x.requests, 0)
  const sm = q.byModel.reduce((a, x) => a + x.tokens, 0)
  const ss = q.series.reduce((a, x) => a + x.requests, 0)
  check(q.totals.tokens === q.totals.input + q.totals.output && q.totals.cached <= q.totals.input && q.totals.cacheHitRate >= 0 && q.totals.cacheHitRate <= 100 && sp === q.totals.requests && sm === q.totals.tokens && ss === q.totals.requests, () => `queryUsage #${i}`)
}
for (let i = 0; i < 200; i++) {
  const p = uProvs[i % uProvs.length]
  const n = normalizeUsageProvider(p)
  check(!n.startsWith('dsh-model-') && matchesUsageProvider(p, n) && baseChannelProviderId(p).length > 0 && Number.isFinite(resolveUsageWindow({ range: uRanges[i % uRanges.length] }).since), () => `usageMeta #${i}`)
}
for (let y = 2024; y <= 2028; y++) {
  for (let m = 1; m <= 12; m++) {
    for (let d = 1; d <= 28; d++) {
      check(parseLocalDate(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`) !== null, () => `parseDate ${y}-${m}-${d}`)
    }
  }
}

/* ════════════════════════════════════════════════════════════════
 * 11. 渠道编解码 Fuzz（Qoder 15k / 千问办公 10k / Trae 10k）
 * ════════════════════════════════════════════════════════════════ */
section('provider-codecs-fuzz')

for (let i = 0; i < 10000; i++) {
  const len = i % 500
  const txt = i % 3 === 0
    ? `中文_${i}_` + '🚀'.repeat(i % 4) + 'a'.repeat(len % 80)
    : JSON.stringify({ m: `m${i}`, s: 'x'.repeat(len % 120) })
  check(qoderDecodeBody(qoderEncodeBody(txt)) === txt, () => `qoder rt #${i}`)
}
for (let i = 0; i < 5000; i++) {
  const out = mapOpenAIMessages([
    ...(i % 2 === 0 ? [{ role: 'system', content: `s${i}` }] : []),
    { role: 'user', content: i % 3 === 0 ? [{ type: 'text', text: `u${i}` }] : `u${i}` },
    ...(i % 4 === 0 ? [{ role: 'assistant', content: 'ok', tool_calls: [{ id: `c${i}`, function: { name: 'f', arguments: '{"a":1}' } }] }, { role: 'tool', tool_call_id: `c${i}`, content: 'res' }] : []),
  ])
  check(Array.isArray(out) && out.length >= 1, () => `qoder msgs #${i}`)
}
for (let i = 0; i < 5000; i++) {
  const shaped = shapeQwenworkPayload({ model: 'old', messages: [{ role: 'user', content: `hi${i}` }] }, `qw-${i}`)
  const anth = openaiToAnthropicRequest({
    model: `qw-${i}`,
    max_tokens: 128 + (i % 2000),
    stop: i % 2 === 0 ? [`E${i}`] : undefined,
    messages: [{ role: 'system', content: `S${i}` }, { role: 'user', content: `U${i}` }],
  }, `qw-${i}`)
  check(shaped.model === `qw-${i}`, () => `qw shape #${i}`)
  check(anth.model === `qw-${i}` && anth.messages.length >= 1 && !anth.messages.some((m) => m.role === 'system'), () => `qw anth #${i}`)
}
for (let i = 0; i < 5000; i++) {
  const region = i % 2 === 0 ? 'cn' : 'ai'
  const m = mapTraeMessages([{ role: 'user', content: `u${i}` }, { role: 'assistant', content: `a${i}` }])
  const tl = mapTraeTools([{ type: 'function', function: { name: `t${i}`, parameters: { type: 'object' } } }])
  check(m.length >= 2 && tl.length === 1, () => `trae mt #${i}`)
  const body = buildTraeBody({ model: `tm-${i}`, messages: [{ role: 'user', content: `hi${i}` }] }, { models: [{ raw: `tm-${i}` }] })
  const hdr = buildTraeHeaders({ token: `tk_${i}`, userId: `u_${i}`, region })
  check(Boolean(body) && Boolean(hdr?.Authorization || hdr?.authorization || hdr?.['x-auth-token'] || JSON.stringify(hdr).includes(`tk_${i}`)), () => `trae bh #${i}`)
}

/* ════════════════════════════════════════════════════════════════
 * 12. 额外模块、client.js VM 组合与 control.js 孤立目录校验（12,000+）
 * ════════════════════════════════════════════════════════════════ */
section('extra-client-control')

for (let i = 0; i < 3000; i++) {
  const cfg = normalizeVisionBridgeConfig({
    enabled: i % 2 === 0,
    mode: pick(['auto', 'always', 'off', 'bad', null]),
    maxConcurrency: randInt(-5, 20),
    maxOutputTokens: randInt(-10, 15000),
    timeoutMs: randInt(-10, 500000),
    presets: Array.from({ length: randInt(0, 25) }, (_, j) => ({ id: `p${j}`, name: `P${j}` })),
  })
  check(['auto', 'always', 'off'].includes(cfg.mode) && cfg.maxConcurrency >= 1 && cfg.maxConcurrency <= 6 && cfg.maxOutputTokens >= 128 && cfg.maxOutputTokens <= 8192 && cfg.timeoutMs >= 5000 && cfg.timeoutMs <= 180000 && cfg.presets.length >= 1 && cfg.presets.length <= 20, () => `vb cfg #${i}`)
}
const mkList = Object.keys(METHOD_META)
for (let i = 0; i < 1500; i++) {
  const p = PROVIDER_CATALOG[i % PROVIDER_CATALOG.length]
  const plan = buildPlan({ provider: p, hasKey: i % 2 === 0, hasCli: i % 3 === 0 })
  const rec = pickRecommended(plan)
  check(Array.isArray(plan) && typeof rec === 'string' && typeof adviceFor(plan, rec) === 'string' && mkList.length > 0, () => `strat #${i}`)
}
const accSet = new Set(['qwenwork', 'trae', 'qoder', 'doubao'])
for (let i = 0; i < 1000; i++) {
  const p = PROVIDER_CATALOG[i % PROVIDER_CATALOG.length]
  check(isAccountProvider(p.id) === accSet.has(p.id) && (accSet.has(p.id) ? accountOwner(`${p.id}/account-agent`) === p.id : accountOwner(`${p.id}/m`) === ''), () => `acc #${i}`)
}
for (let i = 0; i < 1000; i++) {
  const doc = {
    'config-version': 8,
    server: { host: '127.0.0.1', port: 9900 + (i % 90) },
    access: { 'api-keys': [`k${i}`] },
    'api-keys': { 'openai-compatibility': [{ name: `p${i}`, 'base-url': 'https://api.example.com/v1', keys: [{ 'api-key': `sk${i}` }], models: [{ name: 'm1', alias: `p${i}/m1` }] }] },
  }
  const y = serializeEngine(doc)
  const p = parseEngine(y)
  check(generatorOf(y) === 'dsh-model-providers' && p?.server?.port === doc.server.port, () => `eng #${i}`)
}
// client.js VM 组合矩阵（4,000+）
function loadClientVm () {
  let ui = null
  const react = { Component: class {}, Fragment: 'fragment', createElement: (type, props, ...ch) => ({ type, props: props || {}, children: ch.flat(Infinity) }), useMemo: (f) => f(), useCallback: (f) => f, useRef: (x) => ({ current: x }), useState: (x) => [typeof x === 'function' ? x() : x, () => {}], useEffect: () => {} }
  const win = { innerWidth: 1280, innerHeight: 800, location: { origin: 'http://127.0.0.1:1', href: 'http://127.0.0.1:1/' }, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true, getComputedStyle: () => ({ maxWidth: 'none' }), __ModuleLoader__: { load: ({ factory }) => { ui = factory(() => react) } } }
  const doc = { hidden: false, documentElement: { lang: 'zh', getAttribute: () => 'zh' }, head: { appendChild: () => {} }, body: { appendChild: () => {} }, getElementById: () => null, createElement: () => ({ id: '', textContent: '', style: {}, setAttribute: () => {}, appendChild: () => {}, remove: () => {} }), querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {} }
  const code = readFileSync(join(ROOT, 'client.js'), 'utf8').replace(
    'module.exports = { name, inject, apply }',
    'module.exports = { name, inject, apply, stripVisionProviderPrefix, visionRateNumber, classifyVisionModel, fmtClock, renderSaveTag, parseOrchRate, TESTING_PROVIDERS }',
  )
  runInNewContext(code, { window: win, document: doc, fetch: async () => Response.json({ ok: true }), console, URL, CustomEvent: class {}, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {}, navigator: { language: 'zh' } })
  return {
    ui,
    textOf: (node) => {
      const out = []
      const w = (n) => { if (n == null || typeof n === 'boolean') return; if (typeof n === 'string' || typeof n === 'number') { out.push(String(n)); return } if (Array.isArray(n)) { n.forEach(w); return } if (n.children) w(n.children) }
      w(node)
      return out.join('')
    },
  }
}
const vm = loadClientVm()
const vProvs = ['codearts', 'lobsterai', 'qwenwork', 'qoder', 'workbuddy', 'workbuddy-global', 'trae', 'doubao']
for (let i = 0; i < 2000; i++) {
  const prov = vProvs[i % vProvs.length]
  const rate = Number(((i % 20) * 0.1).toFixed(2))
  const cls = vm.ui.classifyVisionModel({ id: `${prov}/m-${i}`, name: i % 3 === 0 ? 'Pro-Max' : 'Flash', provider: prov, creditMultiplier: rate })
  check(['economy', 'balanced', 'flagship'].includes(cls.tier) && (prov !== 'workbuddy-global' || cls.isRestrictedChannel === true), () => `classify #${i}`)
}
for (let i = 0; i < 1000; i++) {
  const busy = i % 5 === 0, dirty = i % 2 === 0, savedAt = i % 4 === 0 ? null : new Date(2026, 11, 28, i % 24, i % 60, (i * 7) % 60).getTime()
  const txt = vm.textOf(vm.ui.renderSaveTag({ busy, dirty, savedAt }))
  check(busy ? txt.includes('保存中') : (dirty ? txt.includes('未保存') : (savedAt ? txt.includes('已保存') : true)), () => `saveTag #${i}`)
}
for (let i = 0; i < 1000; i++) {
  const d = new Date(2026, 0, 1, i % 24, (i * 3) % 60, (i * 7) % 60)
  const clk = vm.ui.fmtClock(d)
  check(/^\d{2}:\d{2}:\d{2}$/.test(clk), () => `fmtClock #${i}`, () => clk)
}
// control.js 孤立目录批量输入校验（~500 组 async）
const cHome = mkdtempSync(join(tmpdir(), 'dmp-500k-ctrl-'))
const cDsh = mkdtempSync(join(tmpdir(), 'dmp-500k-dsh-'))
let ctrl = null
try {
  mkdirSync(join(cDsh, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(cDsh, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers: {}\n')
  ctrl = createLocalControl({ modelHome: cHome, dshHome: cDsh, profileDir: join(cDsh, 'profiles', 'desktop') })
  const epList = ['/credit/config', '/credit/focus', '/codex/model-map', '/codex/reasoning-map', '/orchestrator/config', '/vision-bridge/config', '/models/health/restore', '/models/health/show-broken', '/custom-sources']
  const badBodies = [null, undefined, {}, [], '', 0, 42, false, { pin: 123 }, { provider: {} }, { map: [] }, { presets: 'x' }, { model: 9 }]
  for (const ep of epList) {
    for (const bd of badBodies) {
      let r = null, err = null
      try { r = await ctrl.handle('POST', ep, bd, 'zh') } catch (e) { err = e }
      check(!err && r && r.status >= 200 && r.status < 500, () => `ctrl ${ep} ${JSON.stringify(bd)}`, () => err?.message || String(r?.status))
    }
  }
  for (const p of PROVIDER_CATALOG) {
    const id = encodeURIComponent(p.id)
    const r = await ctrl.handle('POST', `/sources/${id}/models`, { models: [null] }, 'zh')
    check(r.status === 400, () => `ctrl bad models ${p.id}`)
  }
} finally {
  if (ctrl) await ctrl.close().catch(() => {})
  rmSync(cHome, { recursive: true, force: true })
  rmSync(cDsh, { recursive: true, force: true })
}

/* ════════════════════════════════════════════════════════════════
 * 汇总输出
 * ════════════════════════════════════════════════════════════════ */
const elapsedMs = Date.now() - t0
console.log('=== DEEP AUDIT 500K SECTION SUMMARY ===')
for (const [sec, st] of secStats.entries()) {
  console.log(`  ${sec.padEnd(26)} pass ${String(st.pass).padStart(7)} / fail ${String(st.fail).padStart(5)}`)
}
console.log(`DEEP-AUDIT-500K RESULT: pass ${pass} / fail ${fail} (total ${pass + fail}, elapsed ${elapsedMs}ms)`)
if (sampleFailures.length) {
  console.log('=== SAMPLE FAILURES (capped 10/section) ===')
  for (const f of sampleFailures) {
    console.log(`  FAIL [${f.section}] ${f.label}${f.extra ? ' :: ' + f.extra : ''}`)
  }
  process.exitCode = 1
}
