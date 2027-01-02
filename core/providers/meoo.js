// 秒悟 Meoo — 项目服务密钥（meoo_project_service_v1.*）接入辅助
//
// Meoo 平台有两类密钥：
//   1) meoo_ak_...      — 开放平台 Agent OpenAPI（建站/应用生成），不是 /chat/completions
//   2) meoo_project_service_v1.*（即 meoo cloud pull-env 写入项目 .env 的 MEOO_PROJECT_API_KEY）
//      — OpenAI 兼容对话网关密钥，端点：{MEOO_AI_BASE}/meoo-ai/compatible-mode/v1/chat/completions
//
// 本模块只处理第 2 类：.env 解析、项目目录发现、冻结探测与动态模型表。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { execFile as defaultExecFile } from 'node:child_process'

// 生产对话网关是 api.meoo.host；pre-api.meoo.host 是预发环境（个人项目不在那里，
// 直连会 403 SERVICE_AK_PROJECT_NOT_FOUND）。可用 DMP_MEOO_AI_BASE 覆写。
export const MEOO_AI_BASE = String(process.env.DMP_MEOO_AI_BASE || 'https://api.meoo.host').replace(/\/+$/, '')
export const MEOO_COMPAT_PATH = '/meoo-ai/compatible-mode/v1'

// 固定模型兜底表。真实可用模型以 GET {base}{MEOO_COMPAT_PATH}/models 动态返回为准
// （2026-12 实测：qwen3.8-flash / qwen4-max / qwen3.8-max / deepseek-v4.1-flash-1017 /
//  deepseek-v4-pro-0813，默认 qwen3.8-flash；旧文档模型名会静默回落到默认模型）。
export const MEOO_PROJECT_MODELS = [
  { id: 'qwen3.8-flash', name: 'Qwen 3.8 Flash' },
  { id: 'qwen4-max', name: 'Qwen 4 Max' },
  { id: 'qwen3.8-max', name: 'Qwen 3.8 Max' },
  { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash' },
  { id: 'deepseek-v4-pro-0813', name: 'DeepSeek V4 Pro' },
]

function defaultModelHome () {
  try {
    return process.env.DSH_MEOO_DEFAULT_MODEL_HOME || process.env.DSH_MODEL_HOME || join(homedir(), '.dsh', 'dsh-model')
  } catch {
    return ''
  }
}

// 与 trae-cdp.js 的隔离规则保持一致：非默认 modelHome（临时/测试沙箱）视为隔离环境
export function isIsolatedModelHome (modelHome) {
  const target = String(modelHome || '').trim()
  const def = defaultModelHome()
  if (!target || !def) return false
  try {
    return resolve(target).toLowerCase() !== resolve(def).toLowerCase()
  } catch {
    return false
  }
}

// 解析 meoo 项目 .env（meoo cloud pull-env 生成）：只取我们关心的键，容忍引号/注释/空白
export function parseMeooEnv (text) {
  const out = { urlId: '', apiKey: '' }
  if (!text || typeof text !== 'string') return out
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1)
    }
    if (key === 'MEOO_PROJECT_URL_ID') out.urlId = val.trim()
    if (key === 'MEOO_PROJECT_API_KEY') out.apiKey = val.trim()
  }
  return out
}

export function isMeooProjectKey (key) {
  return /^meoo_project/i.test(String(key || '').trim())
}

function readMeooEnvDir (dir) {
  try {
    const envPath = join(dir, '.env')
    if (!existsSync(envPath)) return null
    const parsed = parseMeooEnv(readFileSync(envPath, 'utf8'))
    if (!parsed.apiKey || !isMeooProjectKey(parsed.apiKey)) return null
    return { dir, urlId: parsed.urlId, apiKey: parsed.apiKey }
  } catch {
    return null
  }
}

// 发现本机 meoo 项目 .env：
//   1) 显式 projectDir（config.meoo.projectDir）优先
//   2) home 下目录名含 meoo（大小写不敏感）的一级目录扫描（allowScan 控制；沙箱/测试默认关闭）
// 返回按 apiKey 去重的数组，显式绑定排最前。
export function discoverMeooProjectEnv ({ home = '', projectDir = '', extraDirs = [], allowScan = true, maxScan = 24 } = {}) {
  const found = []
  const seen = new Set()
  const pushDir = (dir) => {
    const hit = readMeooEnvDir(dir)
    if (hit && !seen.has(hit.apiKey)) {
      seen.add(hit.apiKey)
      found.push(hit)
    }
  }
  const explicit = String(projectDir || '').trim()
  if (explicit) {
    const abs = isAbsolute(explicit) ? explicit : (home ? join(home, explicit) : explicit)
    pushDir(abs)
  }
  const scanRoot = String(home || '').trim() || (homedir() || '')
  if (allowScan && scanRoot) {
    try {
      const dirs = readdirSync(scanRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /meoo/i.test(d.name))
        .slice(0, maxScan)
      for (const d of dirs) pushDir(join(scanRoot, d.name))
    } catch { /* home 不可读则跳过扫描 */ }
  }
  for (const d of Array.isArray(extraDirs) ? extraDirs : []) {
    if (d) pushDir(String(d))
  }
  return found
}

// —— 上游风控保护 ——
// 背景：阿里云 WAF 部署在 api.meoo.host 前，短时间内连续 POST /chat/completions（尤其是
// max_tokens=1 的探测类请求）会触发拦截：后续请求一律返回 200 + HTML 惩罚页
// （bixi.alicdn.com/punish/...），持续数分钟。守卫做三件事：
//   1) POST 节流：两次上游 POST 之间强制最小间隔；
//   2) WAF 冷却：识别到惩罚页后进入冷却期，期间探测类 POST 快速失败（避免越打越封）；
//   3) 探测缓存：GET /models 结果缓存 TTL，重复加载/多次刷新不再反复请求。
export const MEOO_WAF_COOLDOWN_MS = 5 * 60 * 1000
export const MEOO_MIN_POST_INTERVAL_MS = 3000
export const MEOO_PROBE_TTL_MS = 60 * 1000

const GUARD = { lastPostAt: 0, wafUntil: 0, probeCache: new Map() }

// WAF 惩罚页特征：200 状态但 body 是阿里云拦截 HTML（a-link → bixi.alicdn.com/punish/...）
export function isMeooWafPage (body) {
  const t = String(body || '')
  if (!t || t.charAt(0) === '{') return false
  return t.includes('bixi.alicdn.com') || /<a id="a-link"/i.test(t) || (t.includes('punish') && t.includes('alicdn'))
}

export function meooGuardCheckPost ({ now = Date.now() } = {}) {
  if (GUARD.wafUntil > now) {
    const rest = Math.ceil((GUARD.wafUntil - now) / 1000)
    return { ok: false, reason: 'waf-cooldown', message: `Meoo 上游风控冷却中（约剩 ${rest}s）：稍后再试，连续重试会延长拦截` }
  }
  const gap = GUARD.lastPostAt ? now - GUARD.lastPostAt : Infinity
  if (gap < MEOO_MIN_POST_INTERVAL_MS) {
    const rest = Math.ceil((MEOO_MIN_POST_INTERVAL_MS - gap) / 1000)
    return { ok: false, reason: 'rate-limit', message: `请求过于密集：请约 ${rest}s 后重试` }
  }
  return { ok: true }
}

export function meooGuardMarkPost ({ now = Date.now() } = {}) { GUARD.lastPostAt = now }
export function meooGuardMarkWaf ({ now = Date.now() } = {}) { GUARD.wafUntil = Math.max(GUARD.wafUntil, now + MEOO_WAF_COOLDOWN_MS) }
export function meooGuardMarkOk ({ now = Date.now() } = {}) { GUARD.wafUntil = 0; GUARD.lastPostAt = now }
export function meooGuardReset () { GUARD.lastPostAt = 0; GUARD.wafUntil = 0; GUARD.probeCache.clear() }

// 项目可用性探测 + 动态模型列表：GET /models 只读不消耗积分——
//   200 → ok，并带回 { models: [id...], defaultModel }
//   冻结/不可用 → 403 {"error":{"message":"项目不存在或未处于可用状态"}}
//   401/404 → 密钥无效
//   200 但 body 是 WAF 惩罚页 → waf:true（进入冷却期，结果不缓存）
//   其他 4xx（如 400）→ 视为可用（密钥通过校验）
// 成功结果按 key+base 缓存 MEOO_PROBE_TTL_MS，避免界面反复刷新打爆上游。
export async function probeMeooProject (apiKey, { base = MEOO_AI_BASE, fetchImpl = globalThis.fetch, timeoutMs = 12000, now = Date.now() } = {}) {
  const key = String(apiKey || '').trim()
  if (!key) return { ok: false, frozen: false, invalid: true, message: '缺少项目密钥' }
  const cacheKey = base + '|' + key
  const cached = GUARD.probeCache.get(cacheKey)
  if (cached && now - cached.at < MEOO_PROBE_TTL_MS) return { ...cached.result }
  let res
  try {
    res = await fetchImpl(base + MEOO_COMPAT_PATH + '/models', {
      method: 'GET',
      headers: { authorization: 'Bearer ' + key, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    return { ok: false, frozen: false, message: '网络错误：' + (err && err.message ? err.message : String(err)) }
  }
  let body = ''
  try { body = await res.text() } catch { /* ignore */ }
  let json = null
  try { json = JSON.parse(body) } catch { /* ignore */ }
  const errMsg = String(json?.err || json?.error?.message || json?.message || '').trim()
  const rawModels = Array.isArray(json?.models) ? json.models.filter((m) => typeof m === 'string' && m.trim()) : []
  const defaultModel = typeof json?.defaultModel === 'string' ? json.defaultModel.trim() : ''
  if (res.status >= 200 && res.status < 300 && json === null && isMeooWafPage(body)) {
    meooGuardMarkWaf({ now })
    return { ok: false, frozen: false, waf: true, status: res.status, message: '上游风控拦截（WAF 惩罚页）：已进入冷却期，请几分钟后重试' }
  }
  if (res.status === 403) return { ok: false, frozen: true, status: 403, message: errMsg || '项目不存在或未处于可用状态' }
  if (res.status === 401 || res.status === 404) return { ok: false, frozen: false, invalid: true, status: res.status, message: errMsg || '项目密钥无效' }
  if (res.status >= 200 && res.status < 300) {
    const result = {
      ok: true,
      frozen: false,
      status: res.status,
      message: '',
      ...(rawModels.length ? { models: rawModels } : {}),
      ...(defaultModel ? { defaultModel } : {}),
    }
    GUARD.probeCache.set(cacheKey, { at: now, result })
    return { ...result }
  }
  if (res.status === 402 || res.status === 429) {
    return { ok: false, frozen: false, status: res.status, message: errMsg || (res.status === 402 ? '额度不足' : '上游限流') }
  }
  // 400 等「请求非法」类错误说明项目可用（密钥通过校验）
  if (res.status >= 400 && res.status < 500) return { ok: true, frozen: false, status: res.status, message: '' }
  return { ok: false, frozen: false, status: res.status, message: errMsg || ('HTTP ' + res.status) }
}

// 动态查询项目可用模型（GET /models，不消耗积分）。失败返回 null。
export async function listMeooModels (apiKey, { base = MEOO_AI_BASE, fetchImpl = globalThis.fetch, timeoutMs = 12000 } = {}) {
  const probe = await probeMeooProject(apiKey, { base, fetchImpl, timeoutMs })
  if (!probe.ok || !Array.isArray(probe.models) || !probe.models.length) return null
  const def = probe.defaultModel || probe.models[0]
  return { models: probe.models, defaultModel: def }
}

// 模型展示名：deepseek-v4.1-flash-1017 → DeepSeek V4.1 Flash（去掉末尾构建号段）
const MEOO_BRAND_NAMES = { deepseek: 'DeepSeek', glm: 'GLM', minimax: 'MiniMax' }
export function meooModelDisplayName (id) {
  const parts = String(id || '').trim().split('-').filter(Boolean)
  if (!parts.length) return String(id || '')
  while (parts.length > 1 && /^\d{3,}$/.test(parts[parts.length - 1])) parts.pop()
  return parts.map((p) => {
    const brand = MEOO_BRAND_NAMES[p.toLowerCase()]
    if (brand) return brand
    return /^\d/.test(p) || /^[A-Z]/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1)
  }).join(' ')
}

// 动态识别本机 meoo 项目：跑 `meoo projects list --json`（CLI 0.5.9+）。
// 返回 { projects: [{ urlId, name, status, isDeployed, isCurrent }], currentProjectUrlId }；失败返回 null。
// 用途：本地 .env 的 urlId 可能已过期（项目被删除/重建），以 CLI 实时列表为准纠正链接与名称。
export async function listMeooProjects ({ timeoutMs = 15000, execFileImpl } = {}) {
  const run = execFileImpl || defaultExecFile
  // Windows 上 cmd.exe /c 包一层避免 DEP0190（shell:true + args 弃用告警）
  const bin = process.platform === 'win32' ? 'cmd.exe' : 'meoo'
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', 'meoo.cmd projects list --json'] : ['projects', 'list', '--json']
  const stdout = await new Promise((resolve) => {
    try {
      run(bin, args, {
        timeout: timeoutMs,
        windowsHide: true,
      }, (err, so) => resolve(err ? '' : String(so || '')))
    } catch { resolve('') }
  })
  const start = stdout.indexOf('{')
  if (start < 0) return null
  let doc = null
  try { doc = JSON.parse(stdout.slice(start)) } catch { return null }
  const data = doc && doc.data ? doc.data : null
  if (!data || !Array.isArray(data.projects)) return null
  return {
    projects: data.projects
      .filter((p) => p && typeof p.urlId === 'string' && p.urlId)
      .map((p) => ({
        urlId: p.urlId,
        name: String(p.name || '').trim(),
        status: String(p.status || '').trim(),
        isDeployed: p.isDeployed === true,
        isCurrent: p.isCurrent === true,
      })),
    currentProjectUrlId: typeof data.currentProjectUrlId === 'string' ? data.currentProjectUrlId : null,
  }
}
