// index.js — 模型提供商中心 · 宿主入口（自研路由层）
//
// 设计要点（与旧版实现结构不同，接口保持兼容）：
//   · 路由表驱动：每项 { path, needToken, run }，统一注册、统一异常兜底；
//   · 单一守卫：只接受同源 POST + JSON + 页面令牌，令牌由宿主 index-inject/tapIndex 注入页面；
//   · 白名单用 RegExp 字符串声明，页面能做的动作完全由这里决定；
//   · 本机账号（千问办公 / 秒悟）在本文件内直接读取，完全自包含。

import { randomBytes } from 'node:crypto'
import { exec as execCb } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createChannelAccess } from './channels.js'
import { createLocalControl } from './core/index.js'
import { createLocalGateway, makeChannelModelPicker } from './core/local-gateway.js'
import { refreshProviderSnapshot } from './core/providers/refresh.js'
import { dpapiUnprotect, aesGcmOpenV10 } from './core/dpapi.js'

const execAsync = promisify(execCb)

const PREFIX = '/api-model-providers'
const HEADER = 'x-model-providers-token'
const GLOBAL = '__DSH_MODEL_PROVIDERS_TOKEN__'
const DATA_DIR = 'dsh-model'
const OLD_DATA_DIR = '.dsh-model'
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

/* ───────── 路径解析 ───────── */

function scanDashHome(root) {
  if (!root) return null
  const sepChar = /^[A-Za-z]:[\\/]|^\\\\/.test(root) ? '\\' : sep
  const bits = root.split(/[\\/]+/)
  for (let i = bits.length - 1; i >= 3; i -= 1) {
    const hit = bits[i] === 'node_modules' && bits[i - 1] && bits[i - 2] === 'profiles'
    if (!hit) continue
    const head = bits.slice(0, i - 2).join(sepChar)
    if (!head) return null
    return /^[A-Za-z]:$/.test(head) ? head + sepChar : head
  }
  return null
}

function dshHome() {
  if (process.env.DSH_HOME) return resolve(process.env.DSH_HOME)
  return scanDashHome(PLUGIN_ROOT) || join(homedir(), '.dsh')
}

function profileDir() {
  if (process.env.DSH_PROFILE_DIR) return resolve(process.env.DSH_PROFILE_DIR)
  const installed = /[\\/]profiles[\\/]([^\\/]+)[\\/]node_modules[\\/]/.exec(PLUGIN_ROOT)
  const profile = process.env.DSH_PROFILE || installed?.[1] || 'desktop'
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(profile)) throw new Error('invalid DSH profile')
  return join(dshHome(), 'profiles', profile)
}

function modelHome() {
  if (process.env.DSH_MODEL_HOME) return resolve(process.env.DSH_MODEL_HOME)
  const primary = join(dshHome(), DATA_DIR)
  const legacy = join(homedir(), OLD_DATA_DIR)
  if (existsSync(primary) || !existsSync(legacy)) return primary
  return legacy
}

/* ───────── 守卫与读写 ───────── */

function crossSite(req) {
  const origin = req.headers && req.headers.origin
  if (!origin) return false
  try {
    const u = new URL(origin)
    return u.host !== (req.headers.host || '')
  } catch {
    return true
  }
}

function refusal(req, token, needToken) {
  if (req.method !== 'POST') return { status: 405, message: 'POST only' }
  const ctype = String((req.headers && req.headers['content-type']) || '').toLowerCase()
  if (ctype.indexOf('application/json') < 0) return { status: 415, message: 'application/json only' }
  if (crossSite(req)) return { status: 403, message: 'cross-site request refused' }
  if (needToken && String(req.headers[HEADER] || '') !== token) return { status: 403, message: 'wrong token' }
  return null
}

function reply(res, status, data) {
  res.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

async function bodyJsonWithSize(req, cap = 1048576) {
  const chunks = []
  let total = 0
  for await (const part of req) {
    total += part.length
    if (total > cap) {
      req.destroy()
      throw new Error('body too large')
    }
    chunks.push(Buffer.from(part))
  }
  const buf = Buffer.concat(chunks)
  const text = buf.toString('utf8')
  return { data: text ? JSON.parse(text) : {}, bytes: total }
}

async function bodyJson(req, cap = 1048576) {
  return (await bodyJsonWithSize(req, cap)).data
}

/* ───────── 放行名单（字符串声明正则，避免转义噪音） ───────── */
const SRC = '[a-z0-9-]{2,40}'
const CH = '[a-z0-9-]{2,40}'

function routes(method, patterns) {
  return patterns.map((p) => [method, new RegExp(p)])
}

const ALLOW = [
  ...routes('GET', [
    '^/status$',
    '^/sources(\\?refresh=1)?$',
    '^/usage(\\?refresh=1)?$',
    '^/stats$',
    '^/requests$',
    '^/keys(?:\\?all=1)?$',
    '^/endpoints$',
    '^/failures(?:\\?limit=[0-9]{1,3})?$',
    '^/models/health$',
    '^/engine$',
    '^/codex/status$',
    '^/orchestrator/config$',
    '^/orchestrator/models(?:\\?refresh=1)?$',
    '^/orchestrator/status(?:\\?[^\\s]*)?$',
    '^/vision-bridge/config$',
    '^/vision-bridge/models(?:\\?refresh=1)?$',
    '^/web-bridge/config$',
    '^/web-bridge/models(?:\\?refresh=1)?$',
    '^/token-saver/config$',
    '^/token-saver/audit(?:\\?[^\\s]*)?$',
    '^/token-saver/memo$',
    '^/token-saver/compact/preview(?:\\?[^\\s]*)?$',
    '^/original-accounts/status$',
    '^/dsh/models$',
    '^/overview$',
    '^/providers/status$',
    '^/providers/trae-cdp/status$',
    '^/providers/doubao-cdp/status$',
    '^/providers/selftest$',
    '^/usage/query(?:\\?[A-Za-z0-9._=&%:+\\-]{0,300})?$',
    '^/credit/lines(?:\\?.*)?$',
    '^/credit/current(?:\\?.*)?$',
    '^/checkin$',
    '^/checkin/manual$',
    '^/automation$',
    '^/login/[A-Za-z0-9._-]{1,120}$',
    '^/keys/[A-Za-z0-9._-]{1,64}$',
    `^/sources/${SRC}/models(?:\\?refresh=1)?$`,
    `^/sources/${SRC}/auth-methods$`,
    `^/sources/${SRC}/quota(?:\\?refresh=1)?$`,
    `^/sources/${SRC}/connectivity$`,
    `^/channels/${CH}/auth-methods$`,
    '^/channels/xiaohuanxiong/loopback-login/status$',
    '^/channels/github-copilot/device-login/status$',
    '^/gateway/traces(?:\\?limit=[0-9]{1,3})?$',
    '^/smart-router/status$',
    '^/events/poll(?:\\?since=[0-9]{1,12})?$',
    '^/gateway/budget$',
    '^/gateway/kv-inspector(?:\\?limit=[0-9]{1,3})?$',
    '^/gateway/subtask-cache$',
    '^/account-pool/status$',
    '^/ecosystem/status$',
    '^/arena/presets$',
    '^/web-cdp/profiles$',
    '^/gateway/privacy$',
    '^/catalog-radar/status$',
    '^/strategy/status$',
    '^/hooks/rules$',
    '^/attribution/report$',
    '^/replay/status$',
    '^/notifications/status$',
    '^/lan-gateway/status$',
    '^/quota-drainer/status$',
    '^/diagnostics/health-check$',
    '^/diagnostics/bundle$',
    '^/aliases$',
    '^/gateway/keepalive$',
    '^/pricing/report$',
    '^/gateway/inbound-guard$',
    '^/cloud-sync/status$',
    '^/gateway/metrics/summary$',
    '^/ui/glossary$',
  ]),
  ...routes('POST', [
    '^/checkin$',
    '^/checkin/auto$',
    '^/checkin/ignore$',
    '^/checkin/open-app$',
    '^/automation/config$',
    '^/automation/growth/run$',
    '^/automation/renew/run$',
    '^/checkin/doubao(/scan)?$',
    '^/checkin/(trae|qoder|officeace|codearts|minimax|lobsterai|workbuddy|workbuddy-ai)$',
    '^/engine/regenerate$',
    '^/engine/gateway-key$',
    '^/engine/gateway-key/rotate$',
    '^/keys$',
    '^/keys/[A-Za-z0-9._-]{1,64}/revoke$',
    '^/codex/sync$',
    '^/codex/unsync$',
    '^/codex/no-proxy$',
    '^/providers/refresh$',
    '^/providers/selftest$',
    '^/providers/trae-cdp/open$',
    '^/providers/trae-cdp/config$',
    '^/providers/trae-cdp/model$',
    '^/providers/trae-cdp/models/refresh$',
    '^/providers/doubao-cdp/open$',
    '^/providers/doubao-cdp/config$',
    '^/providers/doubao-cdp/model$',
    '^/providers/doubao-cdp/models/refresh$',
    '^/codex/model-map$',
    '^/codex/reasoning-map$',
    '^/orchestrator/config$',
    '^/orchestrator/preset$',
    '^/orchestrator/session$',
    '^/vision-bridge/config$',
    '^/vision-bridge/preset$',
    '^/vision-bridge/test$',
    '^/vision-bridge/test-engine$',
    '^/vision-bridge/cache/clear$',
    '^/web-bridge/config$',
    '^/web-bridge/test-search$',
    '^/web-bridge/test-fetch$',
    '^/web-bridge/cache/clear$',
    '^/token-saver/config$',
    '^/token-saver/alert/dismiss$',
    '^/token-saver/stats/reset$',
    '^/token-saver/profile/clear$',
    '^/token-saver/memo$',
    '^/token-saver/compact/run$',
    '^/token-saver/compact/clear$',
    '^/original-accounts/(qwenwork|doubao)/(authorize|callback|cancel|disconnect)$',
    '^/original-accounts/(qwenwork|trae|qoder|doubao)/(models|select|test)$',
    '^/original-accounts/(trae|qoder)/(acp-config|acp-detect|acp-install|acp-uninstall)$',
    '^/dsh/sync$',
    '^/dsh/auto-sync$',
    '^/credit/config$',
    '^/credit/focus$',
    '^/opencode/key$',
    '^/custom-sources$',
    '^/models/(test|test-done)$',
    '^/models/health/(restore|show-broken|check)$',
    '^/login/[A-Za-z0-9._-]{1,120}/callback$',
    `^/checkin/manual/[A-Za-z][A-Za-z0-9_-]{1,31}$`,
    `^/apikey/${SRC}$`,
    `^/sources/${SRC}/models$`,
    `^/sources/${SRC}/models/select$`,
    `^/sources/${SRC}/(enable|disable|logout|base|login)$`,
    `^/sources/${SRC}/connectivity/(probe|prefer)$`,
    `^/sources/${SRC}/gateway/(takeover|release)$`,
    `^/sources/${SRC}/auth-methods/(secondary|active|auto-failover|check-failover|primary-method|secondary/logout|secondary/oauth|secondary/oauth-import)$`,
    `^/channels/${CH}/auth-methods/(secondary|primary-method|active|secondary/logout)$`,
    `^/channels/${CH}/web-login/auto/start$`,
    `^/channels/${CH}/web-login/auto/[A-Za-z0-9._-]{1,120}/capture$`,
    `^/channels/${CH}/web-login/auto/[A-Za-z0-9._-]{1,120}/close$`,
    '^/channels/xiaohuanxiong/loopback-login/(start|cancel)$',
    '^/channels/github-copilot/device-login/(start|poll|cancel)$',
    '^/gateway/traces/clear$',
    '^/smart-router/config$',
    '^/smart-router/apply-synergy$',
    '^/backup/export$',
    '^/backup/import$',
    '^/channels/load-batch$',
    '^/gateway/budget/config$',
    '^/gateway/budget/reset$',
    '^/gateway/kv-inspector/clear$',
    '^/gateway/subtask-cache/config$',
    '^/gateway/subtask-cache/clear$',
    '^/account-pool/upsert$',
    '^/account-pool/remove$',
    '^/account-pool/cooldown/clear$',
    '^/ecosystem/sync$',
    '^/ecosystem/unsync$',
    '^/arena/run$',
    '^/arena/apply$',
    '^/web-cdp/profiles/upsert$',
    '^/web-cdp/profiles/delete$',
    '^/web-cdp/profiles/test$',
    '^/web-cdp/profiles/tabs$',
    '^/web-cdp/profiles/detect$',
    '^/gateway/privacy/config$',
    '^/gateway/privacy/reset$',
    '^/catalog-radar/scan$',
    '^/catalog-radar/clear$',
    '^/strategy/apply$',
    '^/hooks/upsert$',
    '^/hooks/delete$',
    '^/attribution/clear$',
    '^/replay/config$',
    '^/replay/run$',
    '^/replay/clear$',
    '^/notifications/config$',
    '^/notifications/test$',
    '^/lan-gateway/config$',
    '^/lan-gateway/token/create$',
    '^/lan-gateway/token/revoke$',
    '^/quota-drainer/config$',
    '^/quota-drainer/enqueue$',
    '^/quota-drainer/remove$',
    '^/quota-drainer/run$',
    '^/diagnostics/health-check/clean-revoked$',
    '^/aliases/upsert$',
    '^/aliases/delete$',
    '^/models/probe-capabilities$',
    '^/gateway/keepalive/(config|clear)$',
    '^/pricing/(config|sync|reset)$',
    '^/gateway/inbound-guard/(config|reset)$',
    '^/cloud-sync/(config|push|pull)$',
  ]),
  ...routes('DELETE', [
    '^/login/[A-Za-z0-9._-]{1,120}$',
    '^/keys/[A-Za-z0-9._-]{1,64}$',
    '^/orchestrator/preset/[A-Za-z0-9._-]{1,64}$',
    '^/vision-bridge/preset/[A-Za-z0-9._-]{1,64}$',
    `^/checkin/manual/[A-Za-z][A-Za-z0-9_-]{1,31}/[A-Za-z0-9._-]{1,120}$`,
    `^/checkin/(qoder|officeace|workbuddy|workbuddy-ai)/[A-Za-z0-9._-]{1,120}$`,
    '^/checkin/doubao/[A-Za-z0-9._-]{1,120}$',
  ]),
]

function permitted(method, path) {
  return ALLOW.some(([m, rx]) => m === method && rx.test(path))
}

/* ───────── 本机客户端账号读取 ───────── */

const QWEN_HOME = () => join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'QwenWorkCN')

function isOfficialHttps(raw, domain) {
  try {
    const u = new URL(String(raw || ''))
    if (u.protocol !== 'https:' || u.username || u.password) return false
    const h = u.hostname.toLowerCase()
    return h === domain || h.endsWith('.' + domain)
  } catch { return false }
}

async function httpJson(url, headers) {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) })
    const text = await res.text()
    let parsed = null
    try { parsed = JSON.parse(text) } catch { parsed = null }
    return { status: res.status, body: parsed }
  } catch {
    return { status: 0, body: null }
  }
}

function qwenHeaders(token, deviceId) {
  return {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json',
    'X-QwenWork-App-Mode': 'desktop',
    'X-Qwenwork-Device-Id': deviceId || '',
  }
}

async function qwenFetchPair(origin, token, deviceId) {
  const h = qwenHeaders(token, deviceId)
  const [balance, wallets] = await Promise.all([
    httpJson(origin + '/api/v1/adapter/user/balance', h),
    httpJson(origin + '/api/v1/adapter/user/wallets', h),
  ])
  return { balance, wallets }
}

function okStatus(r) {
  return !!r && r.status === 200 && r.body && r.body.success !== false && !r.body.error
}

async function readQwenWork(slot) {
  if (slot && slot.token) {
    const origin = slot.apiOrigin && isOfficialHttps(slot.apiOrigin, 'qwenwork.cn')
      ? slot.apiOrigin.replace(/\/+$/, '')
      : 'https://gateway.qwenwork.cn'
    const { balance, wallets } = await qwenFetchPair(origin, slot.token, slot.deviceId)
    if (!okStatus(balance) && !okStatus(wallets)) {
      const st = (balance && balance.status) || (wallets && wallets.status) || 0
      return { ok: false, error: 'manual_token_failed', message: '备用 Token 查询千问办公接口未通过认证或请求失败（HTTP ' + (st || '网络不可达') + '）' }
    }
    const d = (balance && balance.body && balance.body.data) || {}
    return {
      ok: true,
      source: slot.activeSlot || 'secondary',
      user: { name: slot.label || '千问办公（手动 Token）', planName: d.planName || d.tier || '' },
      balance: (balance && balance.body && balance.body.data) || null,
      wallets: (wallets && wallets.body && wallets.body.data) || null,
    }
  }
  if (process.platform !== 'win32') return { ok: false, error: 'windows_only', message: '仅支持 Windows' }
  const dir = QWEN_HOME()
  const authFile = join(dir, 'auth-v2.dat')
  if (!existsSync(authFile)) return { ok: false, error: 'no_auth', message: '千问办公未安装或未登录' }
  try {
    const state = JSON.parse(await readFile(join(dir, 'Local State'), 'utf8'))
    const encKey = state && state.os_crypt && state.os_crypt.encrypted_key
    if (!encKey) throw new Error('no encrypted_key')
    const key = await dpapiUnprotect(encKey, { stripPrefix5: true })
    const auth = JSON.parse(aesGcmOpenV10(await readFile(authFile), key).toString('utf8'))
    const rawOrigin = auth.endpoints && auth.endpoints.apiOrigin
    const origin = (rawOrigin && isOfficialHttps(rawOrigin, 'qwenwork.cn'))
      ? rawOrigin.replace(/\/+$/, '')
      : 'https://gateway.qwenwork.cn'
    const { balance, wallets } = await qwenFetchPair(origin, auth.token, auth.loginDeviceId)
    const u = auth.user || {}
    return {
      ok: true,
      user: {
        name: u.name, username: u.username, email: u.email, tier: u.tier,
        planName: u.planName, planId: u.planId,
        planNextRefreshDate: u.planNextRefreshDate, planSubscriptionActive: u.planSubscriptionActive,
      },
      balance: (balance && balance.body && balance.body.data) || null,
      wallets: (wallets && wallets.body && wallets.body.data) || null,
    }
  } catch (e) {
    return { ok: false, error: 'read_failed', message: String((e && e.message) || e) }
  }
}

const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function creditsFromBenefits(plan) {
  const out = []
  const list = (plan && Array.isArray(plan.benefits)) ? plan.benefits : []
  for (const b of list) {
    if (!b) continue
    const kind = String(b.groupName || '') + ' ' + String(b.typeName || b.name || '')
    if (!(b.groupName === '积分' || /积分|credits?/i.test(kind))) continue
    out.push({ name: b.typeName || b.name || '积分', quota: b.quota !== undefined ? b.quota : (b.total !== undefined ? b.total : null), used: b.used !== undefined ? b.used : (b.consumed !== undefined ? b.consumed : null) })
  }
  return out
}

async function readMeoo(slot) {
  if (slot && slot.token) {
    const rawBase = String(slot.baseUrl || 'https://meoo.com').replace(/\/+$/, '')
    const base = isOfficialHttps(rawBase, 'meoo.com') ? rawBase : 'https://meoo.com'
    const headers = { Authorization: 'Bearer ' + slot.token, Accept: 'application/json' }
    const [ident, ent, pts] = await Promise.all([
      httpJson(base + '/open/v1/cli-compat/account/identity', headers),
      httpJson(base + '/open/v1/cli-compat/account/entitlement', headers),
      httpJson(base + '/open/v1/cli-compat/account/points', headers),
    ])
    if (ident.status !== 200 || !ident.body || ident.body.success === false || ident.body.error) {
      return { ok: false, error: 'manual_token_failed', message: '备用 Token 查询秒悟账号信息未通过认证（HTTP ' + (ident.status || 0) + '）' }
    }
    const id = ident.body.data || ident.body
    const entData = (ent.body && ent.body.data) || ent.body || {}
    const ptsData = (pts.body && pts.body.data) || pts.body || {}
    const plan = entData.plan || entData.entitlement || entData
    let credits = creditsFromBenefits(plan)
    if (!credits.length) {
      const remain = numOrNull(ptsData.balance) !== null ? numOrNull(ptsData.balance)
        : (numOrNull(ptsData.remain) !== null ? numOrNull(ptsData.remain)
          : (numOrNull(ptsData.remaining) !== null ? numOrNull(ptsData.remaining)
            : (numOrNull(ptsData.credits) !== null ? numOrNull(ptsData.credits)
              : (numOrNull(entData.balance) !== null ? numOrNull(entData.balance) : numOrNull(entData.points)))))
      const total = numOrNull(ptsData.total) !== null ? numOrNull(ptsData.total) : numOrNull(ptsData.quota) !== null ? numOrNull(ptsData.quota) : numOrNull(entData.quota)
      if (remain !== null || total !== null) credits = [{ name: '积分', quota: total, used: total !== null && remain !== null ? Math.max(0, total - remain) : null, remain }]
    }
    return {
      ok: true,
      source: slot.activeSlot || 'secondary',
      user: {
        username: id.username || id.name || slot.label || '秒悟（手动 Token）',
        email: id.email || null,
        edition: id.editionName || id.edition || null,
        tenant: (id.tenant && id.tenant.name) || id.tenant || null,
      },
      plan: plan && (plan.planName || plan.name || plan.planCode) ? { planName: plan.planName || plan.name, planCode: plan.planCode } : null,
      credits,
    }
  }
  const cli = async (sub) => {
    const { stdout } = await execAsync(`meoo ${sub} --json`, { windowsHide: true, timeout: 20000 })
    return JSON.parse(stdout)
  }
  try {
    const who = await cli('whoami')
    const acc = await cli('account')
    const plan = (acc && acc.data && acc.data.plan) || null
    const credits = creditsFromBenefits(plan).map((c) => ({ name: c.name, quota: c.quota, used: c.used }))
    const u = who && who.data
    return {
      ok: true,
      user: u ? { username: u.username, email: u.email, edition: u.editionName || u.edition, tenant: u.tenant && u.tenant.name } : null,
      plan: plan ? { planName: plan.planName, planCode: plan.planCode } : null,
      credits,
    }
  } catch (e) {
    let msg = String((e && e.message) || e)
    const out = String((e && e.stdout) || '').trim()
    if (out) {
      try {
        const j = JSON.parse(out)
        const m = (j && j.error && (j.error.message || j.error.code)) || (j && j.message)
        if (m) msg = String(m)
      } catch { /* 非 JSON 输出保留原错误 */ }
    }
    if (!/^[^:]*VERSION_BLOCKED/.test(msg) && (/Command failed/i.test(msg) || (e && e.code === 'ENOENT'))) {
      msg = '没有检测到本机的 meoo 命令行工具。请先安装并登录：npm i -g @aliyun-meoo/cli 然后执行 meoo login；装好后点「重新读取」。'
    }
    return { ok: false, error: 'meoo_cli_failed', message: msg }
  }
}

/* ───────── 宿主准入栅栏（兼容 DSH >=0.2.3 admit 与旧版 requestRejection） ───────── */

export function evaluateHostAdmission(req, connection) {
  if (!connection) return { rejected: false }
  if (typeof connection.admit === 'function') {
    try {
      const admission = connection.admit(req)
      if (admission && typeof admission === 'object' && 'rejection' in admission && admission.rejection) {
        return { rejected: true, status: Number(admission.rejection) || 403, message: 'rejected by host admission' }
      }
      if (admission && typeof admission === 'object' && 'peer' in admission) {
        return { rejected: false }
      }
      return { rejected: true, status: 503, message: 'host admission unavailable' }
    } catch {
      return { rejected: true, status: 503, message: 'host admission unavailable' }
    }
  }
  if (typeof connection.requestRejection === 'function') {
    try {
      const code = connection.requestRejection(req)
      if (code) return { rejected: true, status: Number(code) || 403, message: 'rejected by host fence' }
      return { rejected: false }
    } catch {
      return { rejected: true, status: 503, message: 'host fence unavailable' }
    }
  }
  return { rejected: false }
}

/* ───────── 插件入口 ───────── */

export const name = 'dsh-model-providers'
export const inject = []

export function apply(ctx) {
  let gateCtx = null
  try {
    ctx?.inject?.(['connection', 'connection.authentication'], (c) => {
      gateCtx = c
      try {
        c.effect?.(() => () => { if (gateCtx === c) gateCtx = null })
      } catch { /* ignore */ }
    })
  } catch { /* 旧宿主无 connection.authentication 时回退 */ }
  const readHostConnection = () => {
    try {
      const scope = gateCtx || ctx
      return scope?.get?.('connection') || scope?.connection || null
    } catch {
      return null
    }
  }
  const token = randomBytes(24).toString('hex')
  const mh = modelHome()
  const dh = dshHome()
  const localGateway = createLocalGateway({ modelHome: mh, dshHome: dh })
  // 若用户已开启「自动写回 DSH 服务商」，宿主启动时立即拉起内置回环直连网关（先用磁盘快照绑定 9934，避免重载/启动期间触发 ECONNREFUSED），再在后台刷新渠道转发快照（写盘自动清网关缓存）
  void readFile(join(mh, 'config.json'), 'utf8')
    .then(async (raw) => {
      if (JSON.parse(raw)?.autoSyncDsh !== true) return
      const startPromise = localGateway.start().catch(() => {})
      const refreshPromise = refreshProviderSnapshot(mh, dh, {
        profileDir: profileDir(),
        pickChannelModels: makeChannelModelPicker(mh),
        onWarn: () => {},
      }).catch(() => {})
      await Promise.all([startPromise, refreshPromise])
    })
    .catch(() => {})
  try {
    ctx.effect?.(() => () => { void localGateway.stop().catch(() => {}) }, 'dsh-model-providers: local-gateway')
  } catch { /* 宿主无 effect 时忽略 */ }
  const core = createLocalControl({ modelHome: mh, dshHome: dh, profileDir: profileDir(), localGateway })
  try {
    ctx.effect?.(() => () => { void core.close?.().catch?.(() => {}) }, 'dsh-model-providers: core')
  } catch { /* 宿主无 effect 时忽略 */ }
  try {
    core.orchestrator?.attachHost?.(ctx)
    ctx.effect?.(() => () => { try { core.orchestrator?.dispose?.() } catch { /* ignore */ } }, 'dsh-model-providers: orchestrator')
  } catch { /* 可选双模型编排挂载失败不影响核心插件 */ }
  try {
    core.visionBridge?.attachHost?.(ctx)
    ctx.effect?.(() => () => { void core.visionBridge?.dispose?.() }, 'dsh-model-providers: vision-bridge')
  } catch { /* 可选视觉桥接挂载失败不影响核心插件 */ }
  try {
    core.webBridge?.attachHost?.(ctx)
    ctx.effect?.(() => () => { try { core.webBridge?.dispose?.() } catch { /* ignore */ } }, 'dsh-model-providers: web-bridge')
  } catch { /* 可选联网桥接挂载失败不影响核心插件 */ }
  try {
    core.tokenSaver?.attachHost?.(ctx)
    ctx.effect?.(() => () => { try { core.tokenSaver?.dispose?.() } catch { /* ignore */ } }, 'dsh-model-providers: token-saver')
  } catch { /* 可选省 Token 引擎挂载失败不影响核心插件 */ }
  const channels = createChannelAccess({
    dshHome: dshHome(),
    profileDir: profileDir(),
    getChannelCredential: (id) => core.getChannelCredential(id),
    getChannelCredentials: (id) => core.getChannelCredentials(id),
  })

  async function dispatchCall(req, res) {
    let envelope
    let rawBytes = 0
    try {
      const parsed = await bodyJsonWithSize(req, 2621440)
      envelope = parsed.data
      rawBytes = parsed.bytes
    } catch (e) {
      if (e && e.message === 'body too large') {
        return reply(res, 413, { error: { code: 'body_too_large', message: '请求体超过 2.5 MB 上限' } })
      }
      return reply(res, 400, { error: { code: 'invalid_json', message: 'invalid JSON' } })
    }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
      return reply(res, 400, { error: { code: 'invalid_json', message: 'request envelope must be a JSON object' } })
    }
    const method = String(envelope.method || 'GET').toUpperCase()
    const path = String(envelope.path || '')
    if (path !== '/backup/import' && rawBytes > 1048576) {
      return reply(res, 413, { error: { code: 'body_too_large', message: '请求体超过 1 MB 上限' } })
    }
    if (path.startsWith('/original-accounts/') && method === 'POST') {
      // Only the local settings UI may manage grants or launch a billable account probe.
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress)
      const forwarded = Object.keys(req.headers).some(k => /^(forwarded$|x-forwarded-|x-real-ip$|via$)/i.test(k))
      let hostUrl
      try { hostUrl = new URL('http://' + (req.headers.host || '')) } catch {}
      const hostIsLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(hostUrl?.hostname)
      let allowedOrigin = false
      if (req.headers.origin) {
        let origin
        try { origin = new URL(req.headers.origin) } catch {}
        allowedOrigin = !!(
          origin &&
          ['https:', 'http:'].includes(origin.protocol) &&
          ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) &&
          (origin.host === req.headers.host || (hostIsLoopback && origin.port === hostUrl.port))
        )
      } else {
        allowedOrigin = hostIsLoopback && req.headers['sec-fetch-site'] !== 'cross-site'
      }
      if (!local || forwarded || !allowedOrigin) {
        return reply(res, 403, { error: { code: 'local_only', message: '请从本机 localhost 或 127.0.0.1 的 DSH 页面操作账号授权与对话。' } })
      }
    }
    // 独立渠道的数据读取/动作：沿用旧版 /channel/load、/channel/action 语义（前端历史调用）
    if (method === 'POST' && (path === '/channel/load' || path === '/channel/action')) {
      const b = envelope.body || {}
      try {
        const cid = String(b.id || '')
        const actionName = String(b.action || '')
        const data = path === '/channel/load'
          ? await channels.load(cid)
          : await channels.action(cid, actionName, b)
        if (path === '/channel/load' && cid && core.cacheChannelCredit) core.cacheChannelCredit(cid, data)
        if (path === '/channel/action' && !/^(load|status|models|list|query)$/i.test(actionName)) {
          core.invalidateChannelBatch?.(cid)
          await core.syncDshIfEnabled?.({ forceRefresh: true }).catch(() => {})
        }
        return reply(res, 200, { ok: true, data })
      } catch (e) {
        return reply(res, 200, { ok: false, error: { code: 'channel_failed', message: String((e && e.message) || e) } })
      }
    }
    if (!permitted(method, path)) {
      const message = envelope.lang === 'en'
        ? `This action was blocked by the model provider hub allow list (${method} ${path} is not on its allow list).`
        : `这个操作被模型提供商中心拦下了（${method} ${path} 不在放行名单里）。`
      return reply(res, 403, { error: { code: 'not_allowed', message } })
    }
    try {
      const out = await core.handle(method, path, envelope.body, envelope.lang === 'en' ? 'en' : 'zh')
      return reply(res, out.status, out.body)
    } catch (err) {
      return reply(res, 500, { error: { code: 'control_core_error', message: String((err && err.message) || err) } })
    }
  }

  async function dispatchSimple(req, res, fn) {
    let payload
    try {
      payload = await bodyJson(req)
    } catch {
      return reply(res, 400, { error: { code: 'invalid_json', message: 'invalid JSON' } })
    }
    try {
      return reply(res, 200, { ok: true, data: await fn(payload || {}) })
    } catch (e) {
      return reply(res, 200, { ok: false, error: { code: 'channel_failed', message: String((e && e.message) || e) } })
    }
  }

  const table = [
    { path: PREFIX + '/call', needToken: true, run: dispatchCall },
    {
      path: PREFIX + '/events', needToken: true,
      run: async (req, res) => {
        await bodyJson(req, 4096).catch(() => ({}))
        return core.attachEventStream(req, res)
      },
    },
    { path: PREFIX + '/host', needToken: true, run: async (req, res) => reply(res, 200, await core.hostInfo()) },
    { path: PREFIX + '/token', needToken: false, run: (req, res) => reply(res, 200, { token }) },
    {
      path: PREFIX + '/channel/load', needToken: true,
      run: (req, res) => dispatchSimple(req, res, async (b) => {
        const cid = String(b.id || '')
        const data = await channels.load(cid)
        if (cid && core.cacheChannelCredit) core.cacheChannelCredit(cid, data)
        return data
      }),
    },
    {
      path: PREFIX + '/channel/action', needToken: true,
      run: (req, res) => dispatchSimple(req, res, async (b) => {
        const actionName = String(b.action || '')
        const data = await channels.action(String(b.id || ''), actionName, b)
        if (!/^(load|status|models|list|query)$/i.test(actionName)) {
          core.invalidateChannelBatch?.(String(b.id || ''))
          await core.syncDshIfEnabled?.({ forceRefresh: true }).catch(() => {})
        }
        return data
      }),
    },
    {
      path: PREFIX + '/local/meoo', needToken: true,
      run: async (req, res) => {
        try {
          const slot = await core.getChannelCredential('meoo').catch(() => null)
          return reply(res, 200, await readMeoo(slot))
        } catch (e) {
          return reply(res, 200, { ok: false, error: 'read_failed', message: String((e && e.message) || e) })
        }
      },
    },
    {
      path: PREFIX + '/local/qwenwork', needToken: true,
      run: async (req, res) => {
        try {
          const slot = await core.getChannelCredential('qwenwork').catch(() => null)
          return reply(res, 200, await readQwenWork(slot))
        } catch (e) {
          return reply(res, 200, { ok: false, error: 'read_failed', message: String((e && e.message) || e) })
        }
      },
    },
  ]

  ctx.inject(['webServer'], (webCtx) => {
    const ws = webCtx && webCtx.webServer
    if (!ws || typeof ws.register !== 'function') return
    const offs = []
    const keep = (d) => { if (d) offs.push(d) }

    for (const route of table) {
      keep(ws.register({
        kind: 'exact',
        path: route.path,
        handler: async (req, res) => {
          const hostDenied = evaluateHostAdmission(req, readHostConnection())
          if (hostDenied.rejected) return reply(res, hostDenied.status, { error: { code: 'host_refused', message: hostDenied.message } })
          const denied = refusal(req, token, route.needToken)
          if (denied) return reply(res, denied.status, { error: { code: 'refused', message: denied.message } })
          try {
            return await route.run(req, res)
          } catch (e) {
            return reply(res, 500, { error: { code: 'handler_error', message: String((e && e.message) || e) } })
          }
        },
      }))
    }

    if (typeof webCtx.on === 'function') {
      keep(webCtx.on('webserver/index-inject', (sink) => {
        if (Array.isArray(sink)) sink.push({ kind: 'global', name: GLOBAL, value: token })
      }))
    }
    if (typeof ws.tapIndex === 'function') {
      keep(ws.tapIndex((html) => html.replace('</head>', () => `<script>window.${GLOBAL}=${JSON.stringify(token)}</script></head>`)))
    }

    try {
      webCtx.effect?.(() => () => {
        for (const d of offs.reverse()) {
          try {
            if (typeof d === 'function') d()
            else d?.dispose?.()
          } catch { /* 卸载失败不影响其它 */ }
        }
      }, 'dsh-model-providers: routes')
    } catch { /* 宿主无 effect 时忽略 */ }
  })
}

export default { name, inject, apply }
