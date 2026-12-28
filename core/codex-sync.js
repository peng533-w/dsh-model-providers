// core/codex-sync.js — 把本插件全部已接入服务商通过单个回环 API 一键导入 Codex（~/.codex/config.toml）
//
// 安全与可逆设计：
//   · 仅新增/更新 [model_providers.dsh_model_providers] 段（wire_api = "responses"，指向 http://127.0.0.1:<port>/v1），
//     保留用户原有的 [model_providers.custom]、[desktop]、[plugins]、[mcp_servers] 等全部配置；
//   · 首次切换到本插件服务商时记录原来的 model_provider / model 至 modelHome/codex-sync-state.json，
//     一键「恢复原 Codex 配置」即可精确回退；
//   · 每次写入均先备份 config.toml.bak-dmp-<ts>（0600），原子替换并回读校验。
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { readFile, writeFile, copyFile, rename, chmod, unlink, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { readJsonSafe, writeJsonAtomic } from './store.js'

const execFileAsync = promisify(execFile)
export const REQUIRED_NO_PROXY = ['127.0.0.1', 'localhost', '::1']

export const CODEX_PROVIDER_ID = 'dsh_model_providers'
export const CODEX_PROVIDER_NAME = 'DSH Model Providers'

export function codexConfigPath (codexHome = '') {
  const home = codexHome || process.env.CODEX_HOME || join(homedir(), '.codex')
  return join(home, 'config.toml')
}

function tomlString (v) {
  return JSON.stringify(String(v ?? ''))
}

function splitSections (text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = String(text || '').split(/\r?\n/)
  const firstTable = lines.findIndex((ln) => /^\s*\[[^\]]+\]\s*(?:#.*)?$/.test(ln))
  const topEnd = firstTable < 0 ? lines.length : firstTable
  return { eol, lines, topEnd }
}

function parseTopKey (lines, topEnd, key) {
  const rx = new RegExp(`^\\s*${key}\\s*=\\s*"((?:\\\\.|[^"\\\\])*)"\\s*(?:#.*)?$`)
  const rxSingle = new RegExp(`^\\s*${key}\\s*=\\s*'([^']*)'\\s*(?:#.*)?$`)
  for (let i = 0; i < topEnd; i++) {
    const m = rx.exec(lines[i])
    if (m) {
      try { return JSON.parse(`"${m[1]}"`) } catch { return m[1] }
    }
    const ms = rxSingle.exec(lines[i])
    if (ms) return ms[1]
  }
  return ''
}

function setTopKey (topLines, key, value) {
  const rx = new RegExp(`^\\s*${key}\\s*=`)
  const rendered = `${key} = ${tomlString(value)}`
  const idx = topLines.findIndex((ln) => rx.test(ln))
  if (idx >= 0) {
    topLines[idx] = rendered
    return topLines
  }
  let insertAt = 0
  while (insertAt < topLines.length && (/^\s*#/.test(topLines[insertAt]) || !topLines[insertAt].trim())) {
    insertAt++
  }
  topLines.splice(insertAt, 0, rendered)
  return topLines
}

function removeTopKey (topLines, key) {
  const rx = new RegExp(`^\\s*${key}\\s*=`)
  return topLines.filter((ln) => !rx.test(ln))
}

function parseTableRange (lines, headerName) {
  const target = headerName.trim()
  const hdrRx = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/
  for (let i = 0; i < lines.length; i++) {
    const m = hdrRx.exec(lines[i])
    if (m && m[1].trim() === target) {
      let end = i + 1
      while (end < lines.length && !hdrRx.test(lines[end])) end++
      return { start: i, end }
    }
  }
  return null
}

export function inspectCodexToml (text, providerId = CODEX_PROVIDER_ID) {
  const { lines, topEnd } = splitSections(text || '')
  const activeProvider = parseTopKey(lines, topEnd, 'model_provider')
  const activeModel = parseTopKey(lines, topEnd, 'model')
  const hdrRx = /^\s*\[model_providers\.([^\]]+)\]\s*(?:#.*)?$/
  const providers = []
  let targetInfo = null
  for (let i = 0; i < lines.length; i++) {
    const m = hdrRx.exec(lines[i])
    if (!m) continue
    const pid = m[1].trim().replace(/^["']|["']$/g, '')
    providers.push(pid)
    if (pid === providerId) {
      let end = i + 1
      while (end < lines.length && !/^\s*\[[^\]]+\]\s*(?:#.*)?$/.test(lines[end])) end++
      const body = lines.slice(i + 1, end)
      const baseM = /^\s*base_url\s*=\s*"([^"]*)"/.exec(body.join('\n').split('\n').find((l) => /^\s*base_url\s*=/.test(l)) || '')
      const wireM = /^\s*wire_api\s*=\s*"([^"]*)"/.exec(body.join('\n').split('\n').find((l) => /^\s*wire_api\s*=/.test(l)) || '')
      const hasToken = body.some((l) => /^\s*(?:experimental_bearer_token|env_key)\s*=/.test(l))
      targetInfo = {
        id: pid,
        baseURL: baseM ? baseM[1] : '',
        wireApi: wireM ? wireM[1] : '',
        hasToken,
      }
    }
  }
  return {
    activeProvider,
    activeModel,
    providers,
    imported: !!targetInfo,
    isActive: activeProvider === providerId,
    target: targetInfo,
  }
}

export function upsertCodexConfig (text, {
  baseURL,
  bearerToken,
  model = '',
  switchActive = true,
  providerId = CODEX_PROVIDER_ID,
  providerName = CODEX_PROVIDER_NAME,
} = {}) {
  const { eol, lines, topEnd } = splitSections(text || '')
  let topLines = lines.slice(0, topEnd)
  let rest = lines.slice(topEnd)

  if (switchActive) {
    topLines = setTopKey(topLines, 'model_provider', providerId)
    if (model) topLines = setTopKey(topLines, 'model', model)
  }

  // 先移除旧的同名段，避免重复表头导致 TOML 无效
  const existing = parseTableRange(rest, `model_providers.${providerId}`)
  if (existing) rest.splice(existing.start, existing.end - existing.start)

  const block = [
    `[model_providers.${providerId}]`,
    `name = ${tomlString(providerName)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    `base_url = ${tomlString(String(baseURL || '').replace(/\/+$/, ''))}`,
    `experimental_bearer_token = ${tomlString(bearerToken || '')}`,
  ]

  // 插在最后一个 [model_providers.*] 段之后；若没有则插在最前表头之前
  let insertAt = -1
  const mpRx = /^\s*\[model_providers\.[^\]]+\]\s*(?:#.*)?$/
  const hdrRx = /^\s*\[[^\]]+\]\s*(?:#.*)?$/
  for (let i = 0; i < rest.length; i++) {
    if (mpRx.test(rest[i])) {
      let end = i + 1
      while (end < rest.length && !hdrRx.test(rest[end])) end++
      insertAt = end
    }
  }
  if (insertAt >= 0) {
    while (insertAt > 0 && !rest[insertAt - 1].trim()) insertAt--
    rest.splice(insertAt, 0, '', ...block, '')
  } else {
    while (topLines.length && !topLines[topLines.length - 1].trim()) topLines.pop()
    rest = ['', ...block, ...(rest.length ? ['', ...rest] : [])]
  }

  const out = [...topLines, ...rest].join(eol)
  return out.endsWith(eol) ? out : out + eol
}

export function removeCodexConfig (text, {
  restoreProvider = '',
  restoreModel = '',
  providerId = CODEX_PROVIDER_ID,
} = {}) {
  const { eol, lines, topEnd } = splitSections(text || '')
  let topLines = lines.slice(0, topEnd)
  const rest = lines.slice(topEnd)

  const activeProvider = parseTopKey(lines, topEnd, 'model_provider')
  const existing = parseTableRange(rest, `model_providers.${providerId}`)
  const removed = !!existing
  if (existing) rest.splice(existing.start, existing.end - existing.start)

  if (activeProvider === providerId) {
    if (restoreProvider) topLines = setTopKey(topLines, 'model_provider', restoreProvider)
    else topLines = removeTopKey(topLines, 'model_provider')
    if (restoreModel) topLines = setTopKey(topLines, 'model', restoreModel)
  }

  const cleaned = [...topLines, ...rest].join(eol).replace(/(?:\r?\n){3,}/g, eol + eol)
  return { text: cleaned.endsWith(eol) ? cleaned : cleaned + eol, removed }
}

export function buildCodexSnippet ({ baseURL, model = '', maskedKey = '<YOUR_GATEWAY_KEY>' } = {}) {
  const lines = [
    `model_provider = ${tomlString(CODEX_PROVIDER_ID)}`,
    ...(model ? [`model = ${tomlString(model)}`] : []),
    '',
    `[model_providers.${CODEX_PROVIDER_ID}]`,
    `name = ${tomlString(CODEX_PROVIDER_NAME)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    `base_url = ${tomlString(String(baseURL || 'http://127.0.0.1:9934/v1').replace(/\/+$/, ''))}`,
    `experimental_bearer_token = ${tomlString(maskedKey)}`,
  ]
  return lines.join('\n')
}

async function writeAtomic0600 (filePath, content) {
  await mkdir(dirname(filePath), { recursive: true })
  const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now()
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, filePath)
    await chmod(filePath, 0o600).catch(() => {})
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
}

export function mergeNoProxyValue (current = '', required = REQUIRED_NO_PROXY) {
  const parts = String(current || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const lower = new Set(parts.map((s) => s.toLowerCase()))
  const added = []
  for (const host of required) {
    const h = String(host || '').trim()
    if (!h || lower.has(h.toLowerCase())) continue
    parts.push(h)
    lower.add(h.toLowerCase())
    added.push(h)
  }
  return { value: parts.join(','), changed: added.length > 0, added }
}

export function checkNoProxyStatus (current = '', required = REQUIRED_NO_PROXY) {
  const val = String(current || '').trim()
  const parts = new Set(val.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
  const missing = required.filter((h) => !parts.has(h.toLowerCase()))
  return { value: val, ok: missing.length === 0, missing }
}

export async function detectWindowsSystemProxy () {
  if (process.platform !== 'win32') return { enabled: false, server: '' }
  try {
    const { stdout } = await execFileAsync('reg.exe', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    ], { timeout: 1500, windowsHide: true })
    const enableM = /^\s*ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/m.exec(stdout)
    const serverM = /^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/m.exec(stdout)
    const enabled = enableM ? parseInt(enableM[1], 16) === 1 : false
    return { enabled, server: serverM ? serverM[1].trim() : '' }
  } catch {
    return { enabled: false, server: '' }
  }
}

export async function readUserNoProxy () {
  if (process.platform !== 'win32') {
    return String(process.env.NO_PROXY || process.env.no_proxy || '').trim()
  }
  try {
    const { stdout } = await execFileAsync('reg.exe', [
      'query',
      'HKCU\\Environment',
      '/v',
      'NO_PROXY',
    ], { timeout: 1500, windowsHide: true })
    const m = /^\s*NO_PROXY\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/im.exec(stdout)
    if (m) return m[1].trim()
  } catch { /* value missing */ }
  return ''
}

export async function ensureUserNoProxy () {
  const cur = await readUserNoProxy()
  const merged = mergeNoProxyValue(cur)
  if (!merged.changed) {
    return { ok: true, changed: false, value: merged.value, added: [], okStatus: true, missing: [] }
  }
  if (process.platform !== 'win32') {
    return {
      ok: false,
      error: 'unsupported_platform',
      message: '当前非 Windows 系统，请在 shell 配置中手动设置 export NO_PROXY=127.0.0.1,localhost,::1',
      value: cur,
    }
  }
  await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    "[Environment]::SetEnvironmentVariable('NO_PROXY', $env:DMP_NO_PROXY, 'User')",
  ], {
    timeout: 15000,
    windowsHide: true,
    env: { ...process.env, DMP_NO_PROXY: merged.value },
  })
  process.env.NO_PROXY = merged.value
  const verify = checkNoProxyStatus(await readUserNoProxy())
  return {
    ok: verify.ok,
    changed: true,
    value: verify.value || merged.value,
    added: merged.added,
    missing: verify.missing,
    ...(verify.ok ? {} : { error: 'verify_failed', message: '写入用户环境变量 NO_PROXY 后校验失败' }),
  }
}

export const CODEX_REASONING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'ultra', 'persistent', 'max', 'minimal']
export const DEFAULT_CODEX_REASONING_MAP = {
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  ultra: 'high',
  persistent: 'high',
  max: 'high',
  minimal: 'low',
}
const VALID_REASONING_TARGETS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])

export function normalizeCodexReasoningMap (raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const allowed = new Set(CODEX_REASONING_LEVELS)
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().toLowerCase()
    const val = String(v || '').trim().toLowerCase()
    if (!allowed.has(key) || !VALID_REASONING_TARGETS.has(val)) continue
    out[key] = val
  }
  return out
}

export function normalizeCodexModelMap (raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    const slot = String(k || '').trim()
    const target = String(v || '').trim()
    if (!slot || slot.includes('/') || slot.length > 120 || !target || target.length > 200) continue
    out[slot] = target
  }
  return out
}

const GPT_SLOT_RX = /^gpt-(\d+)(?:\.(\d+))?(?:-(.+))?$/i
const GPT_INCLUDE_RX = /^gpt-\d+(?:\.\d+)?(?:-[a-z0-9._-]+)?$/i

function parseGptSlot (slug) {
  const m = GPT_SLOT_RX.exec(String(slug || '').trim())
  if (!m) return null
  const major = Number(m[1])
  const minor = m[2] !== undefined ? Number(m[2]) : 0
  const suffix = String(m[3] || '').toLowerCase()
  return { major, minor, isMini: suffix === 'mini' || suffix.endsWith('-mini') }
}

export function compareCodexSlots (a, b) {
  const pa = parseGptSlot(a?.slug)
  const pb = parseGptSlot(b?.slug)
  if (pa && !pb) return -1
  if (!pa && pb) return 1
  if (pa && pb) {
    if (pa.major !== pb.major) return pb.major - pa.major
    if (pa.minor !== pb.minor) return pb.minor - pa.minor
    if (pa.isMini !== pb.isMini) return pa.isMini ? 1 : -1
    const idxDiff = (a.cacheIndex ?? Number.MAX_SAFE_INTEGER) - (b.cacheIndex ?? Number.MAX_SAFE_INTEGER)
    if (idxDiff !== 0) return idxDiff
    return String(a.slug || '').localeCompare(String(b.slug || ''))
  }
  const idxDiff = (a.cacheIndex ?? Number.MAX_SAFE_INTEGER) - (b.cacheIndex ?? Number.MAX_SAFE_INTEGER)
  if (idxDiff !== 0) return idxDiff
  return String(a.slug || '').localeCompare(String(b.slug || ''))
}

export async function readCodexModelSlots ({ codexHome = '', existingMap = {} } = {}) {
  const home = codexHome || process.env.CODEX_HOME || join(homedir(), '.codex')
  const cachePath = join(home, 'models_cache.json')
  const seen = new Set()
  const items = []
  if (existsSync(cachePath)) {
    try {
      const doc = JSON.parse(await readFile(cachePath, 'utf8'))
      const list = Array.isArray(doc?.models) ? doc.models : []
      list.forEach((m, idx) => {
        if (!m || !m.slug) return
        const slug = String(m.slug).trim()
        if (!slug || seen.has(slug)) return
        const include = m.visibility === 'list' || (GPT_INCLUDE_RX.test(slug) && Number(m.priority ?? 999) < 900)
        if (!include) return
        seen.add(slug)
        items.push({ slug, displayName: String(m.display_name || slug), custom: false, cacheIndex: idx })
      })
    } catch { /* ignore broken cache */ }
  }
  for (const slug of Object.keys(normalizeCodexModelMap(existingMap))) {
    if (seen.has(slug)) continue
    seen.add(slug)
    items.push({ slug, displayName: slug, custom: true, cacheIndex: Number.MAX_SAFE_INTEGER })
  }
  items.sort(compareCodexSlots)
  return items.map(({ slug, displayName, custom }) => ({ slug, displayName, custom }))
}

export async function readCodexStatus ({ codexHome = '', modelHome = '', baseURL = 'http://127.0.0.1:9934/v1' } = {}) {
  const path = codexConfigPath(codexHome)
  const exists = existsSync(path)
  const raw = exists ? await readFile(path, 'utf8').catch(() => '') : ''
  const info = inspectCodexToml(raw)
  const statePath = modelHome ? join(modelHome, 'codex-sync-state.json') : ''
  const saved = statePath ? ((await readJsonSafe(statePath, null)) || null) : null
  return {
    path,
    exists,
    providerId: CODEX_PROVIDER_ID,
    ...info,
    previousProvider: saved?.previousProvider || '',
    previousModel: saved?.previousModel || '',
    snippet: buildCodexSnippet({ baseURL, model: info.isActive ? info.activeModel : '' }),
  }
}

export async function syncToCodex ({
  codexHome = '',
  modelHome = '',
  baseURL,
  bearerToken,
  model = '',
  switchActive = true,
} = {}) {
  if (!bearerToken) return { ok: false, error: 'gateway_key_missing', message: '本机网关 Key 为空，请先启动内置网关' }
  const path = codexConfigPath(codexHome)
  const exists = existsSync(path)
  const before = exists ? await readFile(path, 'utf8') : ''
  const beforeInfo = inspectCodexToml(before)
  const statePath = modelHome ? join(modelHome, 'codex-sync-state.json') : ''
  const prevSaved = statePath ? ((await readJsonSafe(statePath, null)) || null) : null

  if (switchActive && statePath && beforeInfo.activeProvider !== CODEX_PROVIDER_ID) {
    await writeJsonAtomic(statePath, {
      previousProvider: beforeInfo.activeProvider || '',
      previousModel: beforeInfo.activeModel || '',
      savedAt: new Date().toISOString(),
    }, { keepBak: false })
  } else if (!prevSaved && statePath && beforeInfo.activeProvider && beforeInfo.activeProvider !== CODEX_PROVIDER_ID) {
    await writeJsonAtomic(statePath, {
      previousProvider: beforeInfo.activeProvider,
      previousModel: beforeInfo.activeModel || '',
      savedAt: new Date().toISOString(),
    }, { keepBak: false })
  }

  const after = upsertCodexConfig(before, { baseURL, bearerToken, model, switchActive })
  const verify = inspectCodexToml(after)
  if (!verify.imported || (switchActive && !verify.isActive)) {
    return { ok: false, error: 'verify_failed', message: '写入 Codex 配置后校验未通过' }
  }
  let backup = null
  if (exists) {
    backup = path + '.bak-dmp-' + Date.now()
    await copyFile(path, backup)
    await chmod(backup, 0o600).catch(() => {})
  }
  await writeAtomic0600(path, after)
  const readback = inspectCodexToml(await readFile(path, 'utf8'))
  if (!readback.imported) {
    if (exists) await writeAtomic0600(path, before)
    return { ok: false, error: 'readback_mismatch', message: 'Codex 配置回读校验失败，已回滚' }
  }
  return {
    ok: true,
    path,
    backup,
    providerId: CODEX_PROVIDER_ID,
    ...readback,
    previousProvider: (switchActive && beforeInfo.activeProvider !== CODEX_PROVIDER_ID ? beforeInfo.activeProvider : prevSaved?.previousProvider) || '',
    previousModel: (switchActive && beforeInfo.activeProvider !== CODEX_PROVIDER_ID ? beforeInfo.activeModel : prevSaved?.previousModel) || '',
  }
}

export async function unsyncFromCodex ({ codexHome = '', modelHome = '' } = {}) {
  const path = codexConfigPath(codexHome)
  if (!existsSync(path)) return { ok: true, applied: false, path, removed: false }
  const before = await readFile(path, 'utf8')
  const statePath = modelHome ? join(modelHome, 'codex-sync-state.json') : ''
  const saved = statePath ? ((await readJsonSafe(statePath, null)) || null) : null
  const { text: after, removed } = removeCodexConfig(before, {
    restoreProvider: saved?.previousProvider || '',
    restoreModel: saved?.previousModel || '',
  })
  if (!removed && inspectCodexToml(before).activeProvider !== CODEX_PROVIDER_ID) {
    return { ok: true, applied: false, path, removed: false, ...inspectCodexToml(before) }
  }
  const backup = path + '.bak-dmp-unsync-' + Date.now()
  await copyFile(path, backup)
  await chmod(backup, 0o600).catch(() => {})
  await writeAtomic0600(path, after)
  if (statePath) await unlink(statePath).catch(() => {})
  return { ok: true, applied: true, path, backup, removed, ...inspectCodexToml(after) }
}
