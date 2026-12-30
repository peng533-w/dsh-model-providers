// core/local-gateway.js — 内置轻量回环 OpenAI 兼容转发网关（单插件自包含）
//
// 设计与安全边界：
//   · 仅绑定 127.0.0.1（绝不监听 0.0.0.0），端口取自 engine.yaml server.port（默认 9934）；
//   · 鉴权使用 timingSafeEqual 校验 Authorization: Bearer <token>（自动生成并保存至 secrets.json.gatewayKey，
//     同时在宿主进程内同步 process.env.DSH_MODEL_API_KEY，供 @deepseek-ai/dsh-llm-pi-ai 免配置读取）；
//   · 绝不充当开放代理：仅转发至本插件登记的 API Key 服务商与已验证兼容端点的渠道账号；
//   · 支持 API Key 兼容源 + WorkBuddy（强制流式并可聚合非流式）+ 网易有道龙虾 + 果办 OfficeAce；
//   · 若 9934 已被外部网关占用（EADDRINUSE），静默标记 external: true，不报错不抢端口。
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual, createHash, createHmac } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, appendFileSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { createRequire } from 'node:module'
import { parseYaml } from './yaml-lite.js'
import { writeJsonAtomic, readJsonSyncCached, onStoreWrite } from './store.js'
import { enginePortFromText, inferReasoningSupport } from './dsh-sync.js'
import { accountOwner, createAccountRoutes, isAccountProvider } from './account-routes.js'
import { serveAccountChat } from './account-chat.js'
import { responsesToChatRequest, chatToResponsesJson, aggregateChatSseToResponsesJson, createResponsesSseTranslator } from './responses-adapter.js'
import { LAZY_SEARCH_TOOL, translateLazyToolCallsJson, createLazyToolStreamTranslator } from './token-saver.js'
import { createUsageTap, createGatewayUsageRecorder } from './gateway-usage.js'
import { loadProviderSnapshot } from './providers/refresh.js'
import { MEOO_AI_BASE, MEOO_COMPAT_PATH, MEOO_PROJECT_MODELS, discoverMeooProjectEnv, isIsolatedModelHome } from './providers/meoo.js'
import { PROVIDER_CATALOG } from './catalog-data.js'
import { createRequestTracer } from './request-trace.js'
import { createSmartRouter, normalizeSmartRouterConfig, deriveSessionStickyKey, buildCreditUrgencyMap } from './smart-router.js'
import {
  injectAnthropicCacheBreakpoints,
  injectOpenAICacheBreakpoints,
  anthropicToOpenAIChat,
  openAIChatToAnthropicJson,
  createOpenAIToAnthropicSseTranslator,
} from './anthropic-messages.js'
import { providerHealth, classifyUpstreamStatus, parseRetryAfterSec } from './providers/resilience.js'

const CATALOG_BASE_MAP = new Map(PROVIDER_CATALOG.map((m) => [m.id, m.base || '']))
const SHARED_SMART_ROUTER = createSmartRouter()

const requireNode = createRequire(import.meta.url)
const MAX_BODY_BYTES = 16 * 1024 * 1024

// 非 OpenAI 协议渠道（Qoder / Trae）的转发实现放在 core/providers/<name>.js，
// 由这里按需载入并发起代发，避免把厂商协议细节塞进网关主干。
const ADAPTER_CACHE = new Map()
async function loadAdapterServe (name) {
  if (ADAPTER_CACHE.has(name)) return ADAPTER_CACHE.get(name)
  let fn = null
  try {
    const mod = await import(`./providers/${name}.js`)
    const camel = 'serve' + String(name).charAt(0).toUpperCase() + String(name).slice(1) + 'Chat'
    fn = typeof mod?.[camel] === 'function' ? mod[camel] : (typeof mod?.serve === 'function' ? mod.serve : null)
  } catch {
    fn = null
  }
  ADAPTER_CACHE.set(name, fn)
  return fn
}

function safeEq (a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  if (ab.length !== bb.length || ab.length === 0) return false
  return timingSafeEqual(ab, bb)
}

function readJsonSync (p, fallback = null) {
  return readJsonSyncCached(p, fallback)
}

const GATEWAY_SNAP_CACHE_MAX = 8
const GATEWAY_SNAP_TTL_MS = 1500
const gatewaySnapCache = new Map()
const gatewaySnapTtlCache = new Map() // ttlKey -> { ts, snap }
const metaBucketIndex = new WeakMap() // metaDoc -> Map<sid, { exact: Map<string, object>, lower: Map<string, object> }>
const upstreamIndexCache = new WeakMap() // entries -> { accountByName, directByName, byAliasExact, byAliasLower, byRawExact, byRawLower, provNames }

export function clearGatewaySnapshotCache () {
  gatewaySnapCache.clear()
  gatewaySnapTtlCache.clear()
}

onStoreWrite(() => {
  clearGatewaySnapshotCache()
})

function statSig (p) {
  try {
    const st = statSync(p)
    return { sig: `${st.mtimeMs}:${st.size}:${st.ino}`, mtimeMs: st.mtimeMs }
  } catch {
    return { sig: '0', mtimeMs: 0 }
  }
}

function snapshotFingerprint (modelHome, dshHome, accounts) {
  let maxMtimeMs = 0
  const parts = []
  const add = (p) => {
    const s = statSig(p)
    if (s.mtimeMs > maxMtimeMs) maxMtimeMs = s.mtimeMs
    parts.push(s.sig)
  }
  for (const name of [
    'config.json',
    'secrets.json',
    'engine.yaml',
    'apikey-models.json',
    'channel-models-meta.json',
    'channel-models-cache.json',
    'model-health.json',
    'channel-auth-methods.json',
    'channel-providers.json',
  ]) {
    add(join(modelHome, name))
  }
  if (dshHome) {
    for (const rel of [
      '.codearts-accounts.json',
      join('.huawei-connect', 'accounts.json'),
      join('workbuddy-vault', 'cn'),
      join('workbuddy-vault', 'global'),
    ]) {
      add(join(dshHome, rel))
    }
  }
  let accSig = ''
  if (accounts && typeof accounts.entries === 'function') {
    try {
      const list = accounts.entries() || []
      accSig = list.map((e) => `${e?.name || ''}:${(e?.models || []).map((m) => m?.alias || m?.raw || '').join(',')}`).join(';')
    } catch { accSig = 'err' }
  }
  return {
    key: `${modelHome}|${dshHome}|${parts.join(',')}|${accSig}`,
    maxMtimeMs,
  }
}

function isIsolatedPath (p) {
  return !!(p && resolve(p).toLowerCase().startsWith(resolve(tmpdir()).toLowerCase()))
}

export function formatModelRate (meta) {
  if (!meta || typeof meta !== 'object') return ''
  const disp = String(meta.creditDisplay || '').trim()
  if (disp) {
    if (/[~～-]/.test(disp)) return disp
    const sm = /^[x×]?\s*(\d+(?:\.\d+)?)\s*[x×]?(?:\s*credits?)?$/i.exec(disp)
    if (sm) {
      const n = Number(sm[1])
      if (Number.isFinite(n) && n >= 0) return `${Number(n.toFixed(4))}x`
    }
    return disp
  }
  const mult = Number(meta.creditMultiplier)
  if (Number.isFinite(mult) && mult > 0) return `${Number(mult.toFixed(4))}x`
  return ''
}

export function formatDisplayNameWithRate (prefix, raw, meta) {
  const rawStr = String(raw || '').trim()
  const pfx = String(prefix || '').trim()
  let metaName = String(meta?.name || '').trim()
  if (metaName && pfx) {
    if (metaName.startsWith(`${pfx} · `)) metaName = metaName.slice(pfx.length + 3).trim()
    else if (metaName.startsWith(`${pfx} `)) metaName = metaName.slice(pfx.length + 1).trim()
  }
  const label = (metaName && metaName.toLowerCase() !== rawStr.toLowerCase()) ? metaName : rawStr
  const base = pfx ? `${pfx} · ${label}` : label
  const rate = formatModelRate(meta)
  if (!rate) return base
  if (base.endsWith(` · ${rate}`) || base.includes(` · ${rate}`)) return base
  return `${base} · ${rate}`
}

function getBucketIndex (metaDoc, sid) {
  let docMap = metaBucketIndex.get(metaDoc)
  if (!docMap) {
    docMap = new Map()
    metaBucketIndex.set(metaDoc, docMap)
  }
  let idx = docMap.get(sid)
  if (idx !== undefined) return idx
  const bucket = metaDoc[sid]
  if (!bucket || typeof bucket !== 'object') {
    docMap.set(sid, null)
    return null
  }
  const exact = new Map()
  const lower = new Map()
  const prefix = sid + '/'
  const arr = Array.isArray(bucket) ? bucket : (Array.isArray(bucket.models) ? bucket.models : null)
  if (arr) {
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue
      const mid = String(item.id || item.name || '').trim()
      const mBare = mid.startsWith(prefix) ? mid.slice(prefix.length) : mid
      const lk = mBare.toLowerCase()
      if (!lower.has(lk)) lower.set(lk, item)
    }
  } else {
    for (const [k, v] of Object.entries(bucket)) {
      if (!v || typeof v !== 'object') continue
      const kb = String(k).startsWith(prefix) ? String(k).slice(prefix.length) : String(k)
      if (!exact.has(kb)) exact.set(kb, v)
      const lk = kb.toLowerCase()
      if (!lower.has(lk)) lower.set(lk, v)
    }
  }
  idx = { exact, lower }
  docMap.set(sid, idx)
  return idx
}

function lookupSingleBucketMeta (metaDoc, sid, raw) {
  const idx = getBucketIndex(metaDoc, sid)
  if (!idx) return null
  const bare = String(raw).trim()
  const stripped = bare.startsWith(sid + '/') ? bare.slice(sid.length + 1) : bare
  return idx.exact.get(stripped) || idx.lower.get(stripped.toLowerCase()) || null
}

export function lookupModelMeta (metaDoc, sid, raw) {
  if (!metaDoc || typeof metaDoc !== 'object' || !sid || !raw) return null
  const regional = lookupSingleBucketMeta(metaDoc, sid, raw)
  const isGlobal = typeof sid === 'string' && sid.endsWith('-global')
  if (!isGlobal) return regional
  const baseSid = sid.slice(0, -'-global'.length)
  if (!baseSid) return regional
  if (regional?.name) return regional
  const baseMeta = lookupSingleBucketMeta(metaDoc, baseSid, raw)
  if (!baseMeta) return regional
  if (!regional) return baseMeta
  return {
    ...baseMeta,
    ...regional,
    ...(baseMeta.name ? { name: baseMeta.name } : {}),
  }
}

export function resolveEffectiveContext (sid, raw, meta, dshModelContext) {
  const bare = String(raw || '').trim()
  const stripped = bare.startsWith(sid + '/') ? bare.slice(sid.length + 1) : bare
  const full = `${sid}/${stripped}`
  const lowerFull = full.toLowerCase()
  const lowerBare = stripped.toLowerCase()
  if (dshModelContext && typeof dshModelContext === 'object') {
    let ov = dshModelContext[full]
    if (ov === undefined) ov = dshModelContext[stripped]
    if (ov === undefined && sid === 'workbuddy-global') ov = dshModelContext[`workbuddy/${stripped}`]
    if (ov === undefined) {
      const lowerAlt = sid === 'workbuddy-global' ? `workbuddy/${lowerBare}` : ''
      for (const [k, v] of Object.entries(dshModelContext)) {
        const kl = String(k).toLowerCase()
        if (kl === lowerFull || kl === lowerBare || (lowerAlt && kl === lowerAlt)) { ov = v; break }
      }
    }
    const ovNum = Number(ov)
    if (Number.isFinite(ovNum) && ovNum >= 1024) return Math.floor(ovNum)
  }
  const base = Number(meta?.contextWindow || meta?.['context-length'] || 0)
  return (Number.isFinite(base) && base > 0) ? Math.floor(base) : 0
}

// 桥接类适配器的可观测日志（写入 ~/.dsh/cache/trae-cdp-bridge.log，便于排查 Trae 新建/切换会话过程）
function createBridgeLogger (target) {
  const s = [target?.model, target?.entry?.id, target?.entry?.name, target?.entry?.baseUrl].filter(Boolean).join(' ')
  if (!/trae/i.test(s)) return undefined
  const file = join(homedir(), '.dsh', 'cache', 'trae-cdp-bridge.log')
  return (line) => {
    try {
      mkdirSync(dirname(file), { recursive: true })
      appendFileSync(file, `${new Date().toISOString()} ${String(line)}\n`, 'utf8')
    } catch { /* 日志失败不影响对话 */ }
  }
}

function cleanModelList (sid, rawList, displayPrefix, opts = {}) {
  const { metaDoc = null, dshModelContext = null, healthMaxTokens = null } = opts || {}
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(rawList) ? rawList : []) {
    const s = String(typeof item === 'string' ? item : (item?.id || item?.raw || item?.name || '')).trim()
    if (!s) continue
    const raw = s.startsWith(sid + '/') ? s.slice(sid.length + 1) : s
    if (!raw || seen.has(raw)) continue
    seen.add(raw)
    const meta = lookupModelMeta(metaDoc, sid, raw) || (item && typeof item === 'object' ? item : null)
    const fallbackCtx = Number(healthMaxTokens?.[`${sid}/${raw}`] || 0) || 0
    const metaWithFallback = (!meta?.contextWindow && !meta?.['context-length'] && fallbackCtx > 0)
      ? { ...(meta || {}), contextWindow: fallbackCtx }
      : meta
    const contextWindow = resolveEffectiveContext(sid, raw, metaWithFallback, dshModelContext)
    const creditDisplay = formatModelRate(meta)
    const creditMultiplier = Number(meta?.creditMultiplier) || 0
    const maxOutputTokens = Number(meta?.maxOutputTokens) || 0
    const multimodal = !!meta?.multimodal
    const reasoning = inferReasoningSupport(raw, meta?.name, meta)
    out.push({
      raw,
      alias: `${sid}/${raw}`,
      displayName: formatDisplayNameWithRate(displayPrefix, raw, meta),
      ...(contextWindow > 0 ? { contextWindow } : {}),
      ...(maxOutputTokens > 0 ? { maxOutputTokens } : {}),
      ...(creditDisplay ? { creditDisplay } : {}),
      ...(creditMultiplier > 0 ? { creditMultiplier } : {}),
      ...(multimodal ? { multimodal: true } : {}),
      ...(reasoning ? { reasoning: true } : {}),
    })
  }
  return out
}

function readWorkbuddyVaultEntry (dshHome, region) {
  const dir = join(dshHome, 'workbuddy-vault', region)
  if (!existsSync(dir)) return null
  let files = []
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')) } catch { return null }
  for (const f of files) {
    const v = readJsonSync(join(dir, f), null)
    const tok = String(v?.auth?.accessToken || '').trim()
    if (!tok) continue
    const uid = String(v?.account?.uid || '').trim()
    const ent = String(v?.account?.enterpriseId || '').trim()
    const domain = String(v?.auth?.domain || v?.account?.domain || '').trim()
    const isGlobal = region === 'global'
    const base = isGlobal
      ? ((/codebuddy\.ai$/i.test(domain) ? 'https://www.codebuddy.ai' : 'https://www.workbuddy.ai') + '/v2')
      : 'https://www.codebuddy.cn/v2'
    const headers = {
      ...(uid ? { 'X-User-Id': uid } : {}),
      ...(ent ? { 'X-Enterprise-Id': ent, 'X-Tenant-Id': ent } : {}),
      'X-CodeBuddy-Request': '1',
      'X-Requested-With': 'XMLHttpRequest',
      'Accept-Language': 'zh-CN',
      ...(isGlobal ? { 'X-Domain': 'www.workbuddy.ai', 'X-Product': 'SaaS', 'X-Product-Code': 'workbuddy' } : (domain ? { 'X-Domain': domain } : {})),
    }
    return { baseUrl: base, key: tok, extraHeaders: headers }
  }
  return null
}

function readLobsterToken (modelHome, dshHome, camPre = null) {
  const cam = camPre || readJsonSync(join(modelHome, 'channel-auth-methods.json'), {}) || {}
  const ch = cam?.channels?.lobsterai
  const slot = ch?.[ch?.active === 'secondary' ? 'secondary' : 'primary'] || ch?.primary || ch?.secondary
  const manualTok = String(slot?.token || slot?.accessToken || '').trim()
  if (manualTok) return manualTok
  if (isIsolatedPath(dshHome) || isIsolatedPath(modelHome)) return ''
  const dbPath = process.platform === 'win32'
    ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'LobsterAI', 'lobsterai.sqlite')
    : process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support', 'LobsterAI', 'lobsterai.sqlite')
      : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'LobsterAI', 'lobsterai.sqlite')
  if (!existsSync(dbPath)) return ''
  let db = null
  try {
    const { DatabaseSync } = requireNode('node:sqlite')
    db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db.prepare("SELECT value FROM kv WHERE key = 'auth_tokens'").get()
    const tok = row?.value ? JSON.parse(row.value) : null
    return String(tok?.accessToken || '').trim()
  } catch {
    return ''
  } finally {
    try { if (db) db.close() } catch { /* ignore */ }
  }
}

export function deriveCodeartsSessionId (ak) {
  const hex = createHash('sha256').update('dmp-codearts-session\0' + String(ak || 'default')).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function signHuaweiSdkHmac ({ method, url, body = '', ak, sk, securityToken }) {
  const u = new URL(url)
  const xSdkDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const payloadHash = createHash('sha256').update(body || '').digest('hex')
  let canonicalURI = u.pathname.split('/').map((s) => encodeURIComponent(s)).join('/')
  if (!canonicalURI.endsWith('/')) canonicalURI += '/'
  const q = []
  u.searchParams.forEach((v, k) => q.push([encodeURIComponent(k), encodeURIComponent(v)]))
  q.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  const canonicalQuery = q.map(([k, v]) => `${k}=${v}`).join('&')
  const h = { host: u.host, 'x-sdk-date': xSdkDate, 'x-sdk-content-sha256': payloadHash }
  if (securityToken) h['x-security-token'] = securityToken
  const names = Object.keys(h).sort()
  const canonicalHeaders = names.map((n) => `${n}:${h[n]}\n`).join('')
  const signedHeaders = names.join(';')
  const canonicalRequest = `${method}\n${canonicalURI}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`
  const stringToSign = `SDK-HMAC-SHA256\n${xSdkDate}\n${createHash('sha256').update(canonicalRequest).digest('hex')}`
  const signature = createHmac('sha256', sk).update(stringToSign).digest('hex')
  return {
    'x-sdk-date': xSdkDate,
    'x-sdk-content-sha256': payloadHash,
    ...(securityToken ? { 'x-security-token': securityToken, 'x-auth-token': securityToken } : {}),
    authorization: `SDK-HMAC-SHA256 Access=${ak}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}

function readCodeartsCred (modelHome, dshHome, camPre = null, hwDocPre = undefined) {
  const cam = camPre || readJsonSync(join(modelHome, 'channel-auth-methods.json'), {}) || {}
  const ch = cam?.channels?.codearts
  const slot = ch?.[ch?.active === 'secondary' ? 'secondary' : 'primary'] || ch?.primary || ch?.secondary
  if (slot?.accessKeyId && slot?.secretAccessKey) {
    return { ak: String(slot.accessKeyId).trim(), sk: String(slot.secretAccessKey).trim(), token: String(slot.token || '').trim() }
  }
  const caDoc = readJsonSync(join(dshHome, '.codearts-accounts.json'), null)
  const caAcc = caDoc?.accounts ? Object.values(caDoc.accounts).find((a) => a?.accessKeyId && a?.secretAccessKey) : null
  if (caAcc) {
    return { ak: String(caAcc.accessKeyId).trim(), sk: String(caAcc.secretAccessKey).trim(), token: String(caAcc.token || '').trim() }
  }
  const hwDoc = hwDocPre !== undefined ? hwDocPre : readJsonSync(join(dshHome, '.huawei-connect', 'accounts.json'), null)
  const hwAcc = hwDoc?.accounts ? Object.values(hwDoc.accounts).find((a) => a?.platform === 'codearts' && a?.codeArts?.accessKeyId && a?.codeArts?.secretAccessKey) : null
  if (hwAcc) {
    return {
      ak: String(hwAcc.codeArts.accessKeyId).trim(),
      sk: String(hwAcc.codeArts.secretAccessKey).trim(),
      token: String(hwAcc.codeArts.securityToken || '').trim(),
    }
  }
  return null
}

function pickChannelModels (sid, dshModels, cacheDoc, displayPrefix, opts = {}) {
  const sel = Array.isArray(dshModels?.[sid]) ? dshModels[sid] : []
  if (sel.length) return cleanModelList(sid, sel, displayPrefix, opts)
  const cached = Array.isArray(cacheDoc?.[sid]) ? cacheDoc[sid] : []
  return cleanModelList(sid, cached, displayPrefix, opts)
}

export function loadChannelEntries (modelHome, dshHome, accounts = createAccountRoutes({ modelHome }), opts = {}) {
  if (!modelHome || !dshHome) return []
  const codeartsBaseUrl = String(opts?.codeartsBaseUrl || '').trim().replace(/\/+$/, '') || 'https://snap-access.cn-north-4.myhuaweicloud.com/api/v2'
  const pre = opts?.preloaded || {}
  const cfg = pre.cfg || readJsonSync(join(modelHome, 'config.json'), {}) || {}
  const disabled = new Set(Array.isArray(cfg.disabledSources) ? cfg.disabledSources : [])
  const dshModels = cfg.dshModels && typeof cfg.dshModels === 'object' ? cfg.dshModels : {}
  const dshModelContext = cfg.dshModelContext && typeof cfg.dshModelContext === 'object' ? cfg.dshModelContext : {}
  const cacheDoc = pre.cacheDoc || readJsonSync(join(modelHome, 'channel-models-cache.json'), {}) || {}
  const metaDoc = pre.metaDoc || readJsonSync(join(modelHome, 'channel-models-meta.json'), {}) || {}
  const healthDoc = pre.healthDoc || readJsonSync(join(modelHome, 'model-health.json'), {}) || {}
  const healthMaxTokens = healthDoc?.maxTokens && typeof healthDoc.maxTokens === 'object' ? healthDoc.maxTokens : {}
  const modelOpts = { metaDoc, dshModelContext, healthMaxTokens }
  const cam = pre.cam || readJsonSync(join(modelHome, 'channel-auth-methods.json'), {}) || {}
  let hwDocCache
  const getHwDoc = () => {
    if (hwDocCache === undefined) hwDocCache = readJsonSync(join(dshHome, '.huawei-connect', 'accounts.json'), null)
    return hwDocCache
  }
  const out = []

  // 1) WorkBuddy（国内 / 国际独立注册）— OpenAI 兼容 /v2/chat/completions（上游要求 stream: true）
  if (!disabled.has('workbuddy')) {
    const wbCn = readWorkbuddyVaultEntry(dshHome, 'cn')
    const wbGl = readWorkbuddyVaultEntry(dshHome, 'global')
    const wbCh = cam?.channels?.workbuddy
    const wbSlot = wbCh?.[wbCh?.active === 'secondary' ? 'secondary' : 'primary'] || wbCh?.primary
    const manualTok = String(wbSlot?.token || '').trim()
    const manualGlobal = wbSlot?.region === 'global' || wbSlot?.region === 'ai'
    const cnCred = wbCn || (!manualGlobal && manualTok ? { baseUrl: 'https://www.codebuddy.cn/v2', key: manualTok, extraHeaders: {} } : null)
    const glCred = wbGl || (manualGlobal && manualTok ? { baseUrl: 'https://www.workbuddy.ai/v2', key: manualTok, extraHeaders: {} } : null)
    const cnCache = Array.isArray(cacheDoc?.['workbuddy-cn']) ? cacheDoc['workbuddy-cn'] : []
    const glCache = Array.isArray(cacheDoc?.['workbuddy-global']) ? cacheDoc['workbuddy-global'] : []
    const stripWbPrefix = (s) => {
      const str = String(typeof s === 'string' ? s : (s?.id || s?.name || '')).trim()
      if (str.startsWith('workbuddy-global/')) return str.slice('workbuddy-global/'.length)
      if (str.startsWith('workbuddy/')) return str.slice('workbuddy/'.length)
      return str
    }
    if (cnCred) {
      let models
      if (glCred && cnCache.length) {
        const cnSet = new Set(cnCache.map((x) => stripWbPrefix(x).toLowerCase()))
        const selWb = Array.isArray(dshModels?.workbuddy) ? dshModels.workbuddy : []
        const cnList = (selWb.length
          ? selWb.filter((x) => cnSet.has(stripWbPrefix(x).toLowerCase()))
          : cnCache).map(stripWbPrefix)
        models = cleanModelList('workbuddy', cnList, 'WorkBuddy 国内', modelOpts)
      } else {
        models = pickChannelModels('workbuddy', dshModels, cacheDoc, 'WorkBuddy', modelOpts)
      }
      if (models.length) {
        out.push({
          name: 'workbuddy',
          label: glCred ? 'WorkBuddy 国内站' : 'WorkBuddy',
          baseUrl: cnCred.baseUrl,
          key: cnCred.key,
          extraHeaders: cnCred.extraHeaders,
          forceStream: true,
          isChannel: true,
          models,
        })
      }
    }
    if (glCred && !disabled.has('workbuddy-global')) {
      const selGl = Array.isArray(dshModels?.['workbuddy-global']) ? dshModels['workbuddy-global'] : []
      let glList = []
      if (selGl.length) {
        glList = selGl.map(stripWbPrefix)
      } else if (glCache.length) {
        const glSet = new Set(glCache.map((x) => stripWbPrefix(x).toLowerCase()))
        const selWb = Array.isArray(dshModels?.workbuddy) ? dshModels.workbuddy : []
        const filtered = selWb.length ? selWb.filter((x) => glSet.has(stripWbPrefix(x).toLowerCase())) : []
        glList = (filtered.length ? filtered : glCache).map(stripWbPrefix)
      } else if (!cnCred) {
        glList = ((Array.isArray(dshModels?.workbuddy) && dshModels.workbuddy.length)
          ? dshModels.workbuddy
          : (Array.isArray(cacheDoc?.workbuddy) ? cacheDoc.workbuddy : [])).map(stripWbPrefix)
      }
      const glModels = cleanModelList('workbuddy-global', glList, 'WorkBuddy 国际', modelOpts)
      if (glModels.length) {
        out.push({
          name: 'workbuddy-global',
          label: 'WorkBuddy 国际站',
          baseUrl: glCred.baseUrl,
          key: glCred.key,
          extraHeaders: glCred.extraHeaders,
          forceStream: true,
          isChannel: true,
          models: glModels,
        })
      }
    }
  }

  // 2) CodeArts 码道 — 华为云 snap-access /api/v2/chat/completions（SDK-HMAC-SHA256 签名）
  if (!disabled.has('codearts')) {
    const caCred = readCodeartsCred(modelHome, dshHome, cam, getHwDoc())
    if (caCred) {
      const models = pickChannelModels('codearts', dshModels, cacheDoc, 'CodeArts', modelOpts)
      if (models.length) {
        out.push({
          name: 'codearts',
          label: 'CodeArts 码道',
          baseUrl: codeartsBaseUrl,
          key: '',
          signKind: 'huawei',
          huaweiCred: caCred,
          maxConcurrent: 3,
          extraHeaders: {},
          forceStream: false,
          isChannel: true,
          models,
        })
      }
    }
  }

  // 3) 网易有道龙虾 LobsterAI — /api/proxy/v1/chat/completions
  if (!disabled.has('lobsterai')) {
    const lbTok = readLobsterToken(modelHome, dshHome, cam)
    if (lbTok) {
      const models = pickChannelModels('lobsterai', dshModels, cacheDoc, '有道龙虾', modelOpts)
      if (models.length) {
        out.push({
          name: 'lobsterai',
          label: '网易有道龙虾',
          baseUrl: 'https://lobsterai-server.youdao.com/api/proxy/v1',
          key: lbTok,
          extraHeaders: {},
          forceStream: false,
          isChannel: true,
          models,
        })
      }
    }
  }

  // 4) 果办 OfficeAce — 本机网关 Basic Auth /chat/completions
  if (!disabled.has('officeace')) {
    const oaDoc = getHwDoc()
    const row = oaDoc?.accounts ? Object.values(oaDoc.accounts).find((a) => a?.platform === 'officeace' && a?.officeAce?.gateway?.base && a?.officeAce?.gateway?.appKey && a?.officeAce?.gateway?.appSecret) : null
    if (row) {
      const gw = row.officeAce.gateway
      const basic = Buffer.from(`${gw.appKey}:${gw.appSecret}`).toString('base64')
      const models = pickChannelModels('officeace', dshModels, cacheDoc, '果办 OfficeAce', modelOpts)
      if (models.length) {
        out.push({
          name: 'officeace',
          label: '果办 OfficeAce',
          baseUrl: String(gw.base).replace(/\/+$/, ''),
          key: '',
          authHeader: `Basic ${basic}`,
          extraHeaders: {},
          forceStream: false,
          isChannel: true,
          models,
        })
      }
    }
  }

  // 4.5) 秒悟 Meoo — 项目服务密钥（meoo_project_service_v1.*）OpenAI 兼容对话
  if (!disabled.has('meoo')) {
    const meooCh = cam?.channels?.meoo
    const meooOrder = meooCh?.active === 'secondary' ? [meooCh?.secondary, meooCh?.primary] : [meooCh?.primary, meooCh?.secondary]
    let meooKey = ''
    for (const slot of meooOrder) {
      const tok = String(slot?.token || slot?.key || '').trim()
      if (tok.startsWith('meoo_project_service_v1.')) { meooKey = tok; break }
    }
    if (!meooKey) {
      const meooCfg = cfg.meoo && typeof cfg.meoo === 'object' ? cfg.meoo : {}
      const meooFound = discoverMeooProjectEnv({
        projectDir: String(meooCfg.projectDir || ''),
        allowScan: meooCfg.discover !== false && !isIsolatedModelHome(modelHome),
        extraDirs: Array.isArray(meooCfg.extraDirs) ? meooCfg.extraDirs : [],
      })
      meooKey = String(meooFound[0]?.apiKey || '').trim()
    }
    if (meooKey) {
      const meooPicked = pickChannelModels('meoo', dshModels, cacheDoc, '秒悟 Meoo', modelOpts)
      const meooModels = meooPicked.length
        ? meooPicked
        : cleanModelList('meoo', MEOO_PROJECT_MODELS.map((m) => m.id), '秒悟 Meoo', modelOpts)
      if (meooModels.length) {
        out.push({
          name: 'meoo',
          label: '秒悟 Meoo',
          baseUrl: MEOO_AI_BASE + MEOO_COMPAT_PATH,
          key: meooKey,
          extraHeaders: {},
          forceStream: false,
          isChannel: true,
          models: meooModels,
        })
      }
    }
  }

  const accountEntries = accounts && typeof accounts.entries === 'function' ? accounts.entries() : []
  const accountNames = new Set(accountEntries.map((e) => e.name))

  // 5) 渠道直连转发（千问办公 / Qoder / Trae，含双区）——若某渠道已启用官方 ACP/账号路由，则优先走账号路由
  // trae/* 直连默认收起（保留 config.exposeTraeDirect 开关手动开启），默认只露出 trae-cdp 通道；企业版由 traeEnableEnterprise 控制
  const exposeTraeDirect = cfg.exposeTraeDirect === true
  const enableTraeEnterprise = cfg.traeEnableEnterprise === true
  const isHiddenTraeDirect = (name) => (!exposeTraeDirect && (name === 'trae' || name === 'trae-global')) || (!enableTraeEnterprise && name === 'trae-enterprise')
  for (const p of loadProviderSnapshot(modelHome)) {
    if (disabled.has(p.name) || accountNames.has(p.name) || isHiddenTraeDirect(p.name)) continue
    const models = cleanModelList(p.name, p.models, p.displayPrefix || p.label || p.name, modelOpts)
    if (!models.length) continue
    out.push({ ...p, models })
  }

  // 注意：exposeTraeDirect 只收起直连快照中的 trae/*，绝不影响官方 ACP / 账号路由 accountEntries
  return out.concat(accountEntries)
}

export function loadGatewaySnapshot (modelHome, dshHome = '', accounts, opts) {
  const bypass = opts?.bypassCache === true
  const canUseTtl = !bypass && !!modelHome && !opts?.codeartsBaseUrl && !isIsolatedPath(modelHome)
  let ttlKey = ''
  if (canUseTtl) {
    let accSig = ''
    if (accounts && typeof accounts.entries === 'function') {
      try {
        const list = accounts.entries() || []
        accSig = list.map((e) => `${e?.name || ''}:${(e?.models || []).map((m) => m?.alias || m?.raw || '').join(',')}`).join(';')
      } catch { accSig = 'err' }
    }
    ttlKey = `${modelHome}|${dshHome}|${accSig}`
    const ttlHit = gatewaySnapTtlCache.get(ttlKey)
    if (ttlHit && (Date.now() - ttlHit.ts) < GATEWAY_SNAP_TTL_MS) {
      return ttlHit.snap
    }
  }
  const fp = (!bypass && modelHome && !opts?.codeartsBaseUrl) ? snapshotFingerprint(modelHome, dshHome, accounts) : null
  const cacheAllowed = !!(fp && (Date.now() - fp.maxMtimeMs) > 100)
  if (cacheAllowed) {
    const hit = gatewaySnapCache.get(fp.key)
    if (hit) {
      gatewaySnapCache.delete(fp.key)
      gatewaySnapCache.set(fp.key, hit)
      if (canUseTtl && ttlKey) {
        if (gatewaySnapTtlCache.size >= GATEWAY_SNAP_CACHE_MAX) {
          const oldest = gatewaySnapTtlCache.keys().next().value
          if (oldest !== undefined) gatewaySnapTtlCache.delete(oldest)
        }
        gatewaySnapTtlCache.set(ttlKey, { ts: Date.now(), snap: hit })
      }
      return hit
    }
  }
  let port = 9934
  const entries = []
  const accessKeys = []
  const cfg = readJsonSync(join(modelHome, 'config.json'), {}) || {}
  const dshModelContext = cfg.dshModelContext && typeof cfg.dshModelContext === 'object' ? cfg.dshModelContext : {}
  const channelMetaDoc = readJsonSync(join(modelHome, 'channel-models-meta.json'), {}) || {}
  const metaDoc = {
    ...(readJsonSync(join(modelHome, 'apikey-models.json'), {}) || {}),
    ...channelMetaDoc,
  }
  const healthDoc = readJsonSync(join(modelHome, 'model-health.json'), {}) || {}
  const healthMaxTokens = healthDoc?.maxTokens && typeof healthDoc.maxTokens === 'object' ? healthDoc.maxTokens : {}
  const engPath = join(modelHome, 'engine.yaml')
  if (existsSync(engPath)) {
    try {
      const txt = readFileSync(engPath, 'utf8')
      port = enginePortFromText(txt)
      const doc = parseYaml(txt)
      if (Array.isArray(doc?.access?.['api-keys'])) {
        for (const k of doc.access['api-keys']) {
          if (typeof k === 'string' && k.trim()) accessKeys.push(k.trim())
        }
      }
      const compat = doc?.['api-keys']?.['openai-compatibility']
      if (Array.isArray(compat)) {
        for (const p of compat) {
          const name = String(p?.name || '').trim()
          const baseUrl = String(p?.['base-url'] || '').trim().replace(/\/+$/, '')
          const key = String(p?.keys?.[0]?.['api-key'] || '').trim()
          if (!name || isAccountProvider(name) || !baseUrl || !/^https?:\/\//i.test(baseUrl)) continue
          const models = (Array.isArray(p.models) ? p.models : []).map((m) => {
            const raw = String(m?.name || m?.id || '').trim()
            const alias = String(m?.alias || raw).trim()
            if ((!raw && !alias) || accountOwner(alias)) return null
            const rawId = raw || alias
            const meta = lookupModelMeta(metaDoc, name, rawId)
            const baseCtx = Number(m?.['context-length'] || meta?.contextWindow || healthMaxTokens[alias] || healthMaxTokens[`${name}/${rawId}`] || 0) || 0
            const contextWindow = resolveEffectiveContext(name, rawId, { ...(meta || {}), contextWindow: baseCtx }, dshModelContext)
            const creditDisplay = formatModelRate(meta)
            const creditMultiplier = Number(meta?.creditMultiplier) || 0
            const mods = Array.isArray(m?.['input-modalities']) ? m['input-modalities'] : []
            const multimodal = !!(meta?.multimodal || mods.some((x) => /image|vision/i.test(String(x))))
            const baseDisplay = String(m?.['display-name'] || rawId)
            const displayName = (creditDisplay && !baseDisplay.includes(creditDisplay)) ? `${baseDisplay} · ${creditDisplay}` : baseDisplay
            return {
              raw: rawId,
              alias: alias || raw,
              displayName,
              ...(contextWindow > 0 ? { contextWindow } : {}),
              ...(creditDisplay ? { creditDisplay } : {}),
              ...(creditMultiplier > 0 ? { creditMultiplier } : {}),
              ...(multimodal ? { multimodal: true } : {}),
            }
          }).filter(Boolean)
          entries.push({ name, label: String(p?.['display-name'] || name).split('·')[0].trim() || name, baseUrl, key, models })
        }
      }
    } catch { /* ignore unparsable engine.yaml */ }
  }
  const seenNames = new Set(entries.map((e) => e.name))
  const secrets = readJsonSync(join(modelHome, 'secrets.json'), {}) || {}
  const disabled = new Set(Array.isArray(cfg.disabledSources) ? cfg.disabledSources : [])
  const akMap = secrets.apikeys && typeof secrets.apikeys === 'object' ? secrets.apikeys : {}
  for (const [sid, info] of Object.entries(akMap)) {
    if (seenNames.has(sid) || disabled.has(sid) || isAccountProvider(sid)) continue
    const key = String(info?.key || '').trim()
    const allowEmpty = info?.allowEmptyKey === true
    const baseUrl = String(info?.base || CATALOG_BASE_MAP.get(sid) || '').trim().replace(/\/+$/, '')
    if ((!key && !allowEmpty) || !baseUrl || !/^https?:\/\//i.test(baseUrl)) continue
    const models = cleanModelList(sid, cfg?.dshModels?.[sid], sid, { metaDoc, dshModelContext, healthMaxTokens })
    entries.push({ name: sid, label: sid, baseUrl, key, models })
    seenNames.add(sid)
  }
  // 合并已验证可直接通过 OpenAI 协议转发的渠道服务商（不依赖任何外部插件）
  const channelOpts = {
    ...(opts || {}),
    preloaded: { cfg, metaDoc: channelMetaDoc, healthDoc },
  }
  for (const ch of loadChannelEntries(modelHome, dshHome, accounts, channelOpts)) {
    if (seenNames.has(ch.name)) continue
    entries.push(ch)
    seenNames.add(ch.name)
  }
  const smartCfg = normalizeSmartRouterConfig(cfg.smartRouter)
  const snapWaste = readJsonSync(join(modelHome, 'credit-waste-snapshot.json'), null)
  const creditUrgencyMap = buildCreditUrgencyMap(snapWaste?.entries || null)
  if (smartCfg.enabled && !seenNames.has('smart')) {
    const smartEntry = SHARED_SMART_ROUTER.buildGatewayEntry(entries, smartCfg)
    if (smartEntry) {
      entries.push(smartEntry)
      seenNames.add('smart')
    }
  }
  const modelsData = []
  const seenModels = new Set()
  for (const e of entries) {
    for (const m of e.models) {
      if (seenModels.has(m.alias)) continue
      seenModels.add(m.alias)
      modelsData.push({ id: m.alias, object: 'model', owned_by: e.name })
    }
  }
  const snap = {
    port,
    entries,
    accessKeys,
    gatewayKey: String(secrets.gatewayKey || '').trim(),
    smartRouterConfig: smartCfg,
    creditUrgencyMap,
    codexAliasToDefault: cfg.codexAliasToDefault === true,
    codexDefaultModel: String(cfg.codexDefaultModel || '').trim(),
    codexModelMap: (cfg.codexModelMap && typeof cfg.codexModelMap === 'object' && !Array.isArray(cfg.codexModelMap)) ? cfg.codexModelMap : {},
    codexReasoningMap: (cfg.codexReasoningMap && typeof cfg.codexReasoningMap === 'object' && !Array.isArray(cfg.codexReasoningMap)) ? cfg.codexReasoningMap : {},
    _modelsResponseJson: JSON.stringify({ object: 'list', data: modelsData }),
  }
  if (cacheAllowed) {
    if (gatewaySnapCache.has(fp.key)) gatewaySnapCache.delete(fp.key)
    while (gatewaySnapCache.size >= GATEWAY_SNAP_CACHE_MAX) {
      const oldest = gatewaySnapCache.keys().next().value
      if (oldest !== undefined) gatewaySnapCache.delete(oldest)
      else break
    }
    gatewaySnapCache.set(fp.key, snap)
  }
  if (canUseTtl && ttlKey) {
    if (gatewaySnapTtlCache.has(ttlKey)) gatewaySnapTtlCache.delete(ttlKey)
    else if (gatewaySnapTtlCache.size >= GATEWAY_SNAP_CACHE_MAX) {
      const oldest = gatewaySnapTtlCache.keys().next().value
      if (oldest !== undefined) gatewaySnapTtlCache.delete(oldest)
    }
    gatewaySnapTtlCache.set(ttlKey, { ts: Date.now(), snap })
  }
  return snap
}

export function channelExtraProviders (modelHome, dshHome, accounts) {
  const base = loadChannelEntries(modelHome, dshHome, accounts)
  const cfg = readJsonSync(join(modelHome, 'config.json'), {}) || {}
  const smartCfg = normalizeSmartRouterConfig(cfg.smartRouter)
  const list = [...base]
  if (smartCfg.enabled) {
    const smartEntry = SHARED_SMART_ROUTER.buildGatewayEntry(base, smartCfg)
    if (smartEntry) list.push(smartEntry)
  }
  return list.map((ch) => ({
    id: ch.name,
    label: ch.label || ch.name,
    models: ch.models.map((m) => ({
      id: m.alias,
      name: m.displayName || m.raw,
      ...(m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
      ...(m.maxOutputTokens > 0 ? { maxTokens: m.maxOutputTokens } : {}),
      ...(m.multimodal ? { input: ['text', 'image'] } : {}),
      ...(m.reasoning ? { reasoning: true } : {}),
    })),
  }))
}

/**
 * 供 core/providers/refresh.js 复用的模型目录选择器：
 * 与网关装配使用同一套 dshModels / 缓存 / 元数据，保证「界面看到的模型」= 「网关注册的模型」。
 */
export function makeChannelModelPicker (modelHome) {
  const cfg = readJsonSync(join(modelHome, 'config.json'), {}) || {}
  const dshModels = cfg.dshModels && typeof cfg.dshModels === 'object' ? cfg.dshModels : {}
  const dshModelContext = cfg.dshModelContext && typeof cfg.dshModelContext === 'object' ? cfg.dshModelContext : {}
  const cacheDoc = readJsonSync(join(modelHome, 'channel-models-cache.json'), {}) || {}
  const metaDoc = {
    ...(readJsonSync(join(modelHome, 'apikey-models.json'), {}) || {}),
    ...(readJsonSync(join(modelHome, 'channel-models-meta.json'), {}) || {}),
  }
  const healthDoc = readJsonSync(join(modelHome, 'model-health.json'), {}) || {}
  const healthMaxTokens = healthDoc?.maxTokens && typeof healthDoc.maxTokens === 'object' ? healthDoc.maxTokens : {}
  const modelOpts = { metaDoc, dshModelContext, healthMaxTokens }
  return (sid, displayPrefix) => pickChannelModels(sid, dshModels, cacheDoc, displayPrefix || sid, modelOpts)
}

function getUpstreamIndex (entries) {
  let idx = upstreamIndexCache.get(entries)
  if (idx) return idx
  const accountByName = new Map()
  const directByName = new Map()
  const byAliasExact = new Map()
  const byRawExact = new Map()
  const directList = []
  for (const e of entries) {
    if (!e || !e.name) continue
    const models = Array.isArray(e.models) ? e.models : []
    if (e.account) {
      if (!accountByName.has(e.name)) {
        const mMap = new Map()
        for (const m of models) {
          if (m?.alias && !mMap.has(m.alias)) mMap.set(m.alias, m)
        }
        accountByName.set(e.name, { entry: e, byAlias: mMap })
      }
      continue
    }
    directList.push(e)
    if (!directByName.has(e.name)) {
      const mMap = new Map()
      for (const m of models) {
        if (m?.alias && !mMap.has(m.alias)) mMap.set(m.alias, m)
      }
      directByName.set(e.name, { entry: e, byAlias: mMap })
    }
    for (const m of models) {
      if (m?.alias && !byAliasExact.has(m.alias)) byAliasExact.set(m.alias, { entry: e, upstreamModel: m.raw, model: m })
      if (m?.raw && !byRawExact.has(m.raw)) byRawExact.set(m.raw, { entry: e, upstreamModel: m.raw, model: m })
    }
  }
  idx = { accountByName, directByName, byAliasExact, byRawExact, directList }
  upstreamIndexCache.set(entries, idx)
  return idx
}

export function resolveUpstreamModel (entries, requestedModel) {
  const req = typeof requestedModel === 'string' ? requestedModel.trim() : ''
  if (!req || !Array.isArray(entries) || !entries.length) return null
  const idx = getUpstreamIndex(entries)
  const owner = accountOwner(req)
  if (owner) {
    const acc = idx.accountByName.get(owner)
    if (acc) {
      const alias = req === owner + '-account-agent' ? owner + '/account-agent' : req
      const model = acc.byAlias.get(alias)
      return model ? { entry: acc.entry, upstreamModel: model.raw, model } : null
    }
    // account-agent / account/* 路由严格 fail-closed，绝不落入其他服务商
    if (req.endsWith('-account-agent') || req === owner + '/account-agent' || req.startsWith(owner + '/account/')) {
      return null
    }
    // 普通模型（如 qwenwork/flash、qoder/fast、trae/glm-5.2）仅允许同名直连转发条目匹配，防止跨供应商抢占
    const direct = idx.directByName.get(owner)
    if (!direct) return null
    const exact = direct.byAlias.get(req)
    if (exact) return { entry: direct.entry, upstreamModel: exact.raw, model: exact }
    if (req.startsWith(owner + '/')) {
      return { entry: direct.entry, upstreamModel: req.slice(owner.length + 1), model: null }
    }
    return null
  }
  // 保持与原顺序完全一致的匹配优先级：
  // 先按 entry 顺序匹配 alias 或 `${entry.name}/` 前缀；若命中前缀但不在 alias 表则回落透传 raw
  const exactAliasHit = idx.byAliasExact.get(req)
  const slashIdx = req.indexOf('/')
  if (slashIdx > 0) {
    const prefixName = req.slice(0, slashIdx)
    const prefEntry = idx.directByName.get(prefixName)
    if (prefEntry) {
      const m = prefEntry.byAlias.get(req)
      if (m) return { entry: prefEntry.entry, upstreamModel: m.raw, model: m }
      if (!exactAliasHit) return { entry: prefEntry.entry, upstreamModel: req.slice(prefixName.length + 1), model: null }
    }
  }
  if (exactAliasHit) return exactAliasHit
  return idx.byRawExact.get(req) || null
}

export async function ensureGatewayKey (modelHome, { applyEnv = true } = {}) {
  const envKey = String(process.env.DSH_MODEL_API_KEY || '').trim()
  if (envKey) return envKey
  const secPath = join(modelHome, 'secrets.json')
  let sec = {}
  try {
    sec = JSON.parse(await readFile(secPath, 'utf8')) || {}
  } catch { sec = {} }
  let key = String(sec.gatewayKey || '').trim()
  if (!key) {
    key = 'dmp-' + randomBytes(24).toString('hex')
    sec.gatewayKey = key
    await writeJsonAtomic(secPath, sec, { keepBak: false })
  }
  if (applyEnv && !process.env.DSH_MODEL_API_KEY) {
    process.env.DSH_MODEL_API_KEY = key
  }
  return key
}

function aggregateSseToJson (sseText, fallbackModel) {
  let id = ''
  let model = fallbackModel || ''
  let content = ''
  let reasoning = ''
  let finishReason = 'stop'
  let usage = undefined
  for (const line of String(sseText || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t.startsWith('data:')) continue
    const data = t.slice(5).trim()
    if (!data || data === '[DONE]') continue
    try {
      const obj = JSON.parse(data)
      if (obj.id) id = obj.id
      if (obj.model) model = obj.model
      if (obj.usage) usage = obj.usage
      const c0 = obj.choices?.[0]
      if (c0?.delta?.content) content += c0.delta.content
      if (c0?.delta?.reasoning_content) reasoning += c0.delta.reasoning_content
      if (c0?.finish_reason) finishReason = c0.finish_reason
    } catch { /* skip partial chunk */ }
  }
  return {
    id: id || ('chatcmpl-' + randomBytes(8).toString('hex')),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
      },
      finish_reason: finishReason,
    }],
    ...(usage ? { usage } : {}),
  }
}

function writeJson (res, status, obj) {
  if (res.headersSent) return
  const buf = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  })
  res.end(buf)
}

function readReqBody (req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (c) => {
      total += c.length
      if (total > MAX_BODY_BYTES) { req.destroy(); reject(new Error('body_too_large')); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export function maskGatewayKey (k) {
  const s = String(k || '').trim()
  if (!s) return ''
  if (s.length <= 10) return s.slice(0, 2) + '••••'
  return s.slice(0, 4) + '••••' + s.slice(-4)
}

export function normalizeChatPayload (payload, entry, upstreamModel, modelMeta = null) {
  const out = { ...payload, model: upstreamModel, ...(entry?.forceStream ? { stream: true } : {}) }
  const isStrictCompat = Boolean(
    entry?.isChannel ||
    entry?.signKind === 'huawei' ||
    /dashscope\.aliyuncs\.com\/compatible-mode/i.test(String(entry?.baseUrl || ''))
  )
  if (isStrictCompat && Array.isArray(out.messages)) {
    out.messages = out.messages.map((m) => (
      m && typeof m === 'object' && String(m.role || '').toLowerCase() === 'developer'
        ? { ...m, role: 'system' }
        : m
    ))
  }
  const metaMaxOut = Number(modelMeta?.maxOutputTokens) || 0
  const maxOutCap = metaMaxOut >= 1024 ? Math.floor(metaMaxOut) : (entry?.signKind === 'huawei' ? 65536 : 0)
  for (const k of ['max_tokens', 'max_completion_tokens']) {
    if (typeof out[k] === 'number') {
      if (!Number.isFinite(out[k]) || out[k] <= 0) {
        delete out[k]
      } else if (maxOutCap > 0 && out[k] > maxOutCap) {
        out[k] = maxOutCap
      }
    }
  }
  if (entry?.signKind === 'huawei') {
    if (typeof out.top_p === 'number' && (!Number.isFinite(out.top_p) || out.top_p <= 0)) {
      delete out.top_p
    }
    if (Array.isArray(out.stop)) {
      if (!out.stop.length) delete out.stop
      else if (out.stop.length === 1 && typeof out.stop[0] === 'string') out.stop = out.stop[0]
    }
  }
  return out
}

export function parseHuaweiSseError (chunkText) {
  const raw = String(chunkText || '').trim()
  if (!raw) return null
  let found = null
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t.startsWith('data:')) continue
    const data = t.slice(5).trim()
    if (!data || data === '[DONE]') continue
    let obj
    try { obj = JSON.parse(data) } catch { continue }
    if (!obj || typeof obj !== 'object') continue
    if (Array.isArray(obj.choices)) return null
    if (!found && (obj.error_code || obj.error_msg || obj.error?.code || obj.error?.message)) {
      const code = String(obj.error_code || obj.error?.code || 'UPSTREAM_SSE_ERROR')
      const message = String(obj.error_msg || obj.error?.message || raw)
      const sm = /\.(4\d\d|5\d\d)$/.exec(code)
      const status = sm ? Number(sm[1]) : 400
      found = { status, code, message, raw }
    }
  }
  return found
}

function isHuaweiConcurrencyError (status, text) {
  return (status === 400 || status === 429) && /TM\.00001041|并发会话数已达上限/i.test(String(text || ''))
}

function formatHuaweiConcurrency429 (errText) {
  return {
    error: {
      code: 'TM.00001041',
      type: 'rate_limit_error',
      message: 'CodeArts 并发会话已达上限(3个)，已自动排队重试仍满载；请关闭其他 CodeArts / DSH / Codex 会话或稍后重试。',
      upstream: errText,
    },
  }
}

function abortableDelay (ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('The operation was aborted')
      err.name = 'AbortError'
      reject(err)
      return
    }
    const onAbort = () => {
      clearTimeout(t)
      const err = new Error('The operation was aborted')
      err.name = 'AbortError'
      reject(err)
    }
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

function createStreamGuard (res, idleTimeoutMs, maxDurationMs) {
  const ctrl = new AbortController()
  const abortHooks = new Set()
  let disposed = false
  let idleTimer = null
  const fireAbort = () => {
    if (!ctrl.signal.aborted) ctrl.abort()
    for (const fn of abortHooks) {
      try { fn() } catch { /* ignore */ }
    }
  }
  const resetIdle = () => {
    if (disposed || ctrl.signal.aborted) return
    if (idleTimer) clearTimeout(idleTimer)
    if (idleTimeoutMs > 0) idleTimer = setTimeout(fireAbort, idleTimeoutMs)
  }
  const maxTimer = maxDurationMs > 0 ? setTimeout(fireAbort, maxDurationMs) : null
  resetIdle()
  const onResClose = () => {
    if (!res.writableFinished) fireAbort()
  }
  res.on('close', onResClose)
  return {
    signal: ctrl.signal,
    abort: fireAbort,
    touch: resetIdle,
    onAbort (fn) {
      if (typeof fn !== 'function') return () => {}
      if (ctrl.signal.aborted) {
        try { fn() } catch { /* ignore */ }
        return () => {}
      }
      abortHooks.add(fn)
      return () => abortHooks.delete(fn)
    },
    dispose () {
      disposed = true
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
      if (maxTimer) clearTimeout(maxTimer)
      res.off('close', onResClose)
      abortHooks.clear()
    },
  }
}

export function createLocalGateway ({
  modelHome,
  dshHome = '',
  port: portOverride,
  applyEnv = true,
  accounts = createAccountRoutes({ modelHome }),
  idleTimeoutMs = 120000,
  maxDurationMs = 900000,
  codeartsMaxConcurrent = 3,
  huaweiRetryDelaysMs = [1200, 2500, 4000],
  codeartsBaseUrl = '',
  visionBridge: initialVisionBridge = null,
  tokenSaver: initialTokenSaver = null,
} = {}) {
  let visionBridge = initialVisionBridge
  let tokenSaver = initialTokenSaver
  let server = null
  let starting = null
  let listeningPort = 0
  let external = false
  let lastError = ''
  let activeKey = ''
  const sockets = new Set()
  const chatOnlyBases = new Set()
  const noReasoningEffortBases = new Set()
  const noReasoningEffortChatKeys = new Set()
  const noStreamOptionsBases = new Set()
  const semaphores = new Map()
  const snapshotOpts = codeartsBaseUrl ? { codeartsBaseUrl } : undefined
  const usageRecorder = modelHome ? createGatewayUsageRecorder({ modelHome }) : null
  const requestTracer = createRequestTracer({ capacity: 30 })
  const smartRouter = createSmartRouter({ health: providerHealth })

  function resolveCallVia (req, baseVia) {
    const h = req?.headers
    if (h) {
      if (String(h['x-dmp-vision-internal'] || '').trim() === '1') return `${baseVia}-vision-internal`
      if (String(h['x-dmp-web-internal'] || '').trim() === '1') return `${baseVia}-web-internal`
    }
    return baseVia
  }

  function recordCall ({ entry, modelAlias, tap, usage, startedAt, failed = false, via = 'gateway' }) {
    if (!usageRecorder) return
    try {
      const u = tap ? tap.finish() : usage
      usageRecorder.record({
        provider: entry?.name || 'unknown',
        model: modelAlias || '',
        usage: u,
        latencyMs: Math.max(0, Date.now() - startedAt),
        failed,
        via,
      })
    } catch { /* never affect request path */ }
  }

  function createTapResProxy (targetRes, tap, onStatus) {
    return new Proxy(targetRes, {
      get (obj, prop) {
        if (prop === 'writeHead') {
          return function (status, ...rest) {
            if (typeof status === 'number' && typeof onStatus === 'function') onStatus(status)
            return obj.writeHead(status, ...rest)
          }
        }
        if (prop === 'write') {
          return function (chunk, ...rest) {
            try { tap.push(chunk) } catch { /* ignore */ }
            return obj.write(chunk, ...rest)
          }
        }
        if (prop === 'end') {
          return function (chunk, ...rest) {
            if (chunk && typeof chunk !== 'function') {
              try { tap.push(chunk) } catch { /* ignore */ }
            }
            return obj.end(chunk, ...rest)
          }
        }
        const val = Reflect.get(obj, prop, obj)
        return typeof val === 'function' ? val.bind(obj) : val
      },
    })
  }

  function acquireProviderSlot (providerKey, maxConcurrent, signal) {
    if (!(maxConcurrent > 0)) return Promise.resolve(() => {})
    let state = semaphores.get(providerKey)
    if (!state) {
      state = { active: 0, queue: [] }
      semaphores.set(providerKey, state)
    }
    const makeRelease = () => {
      let released = false
      return () => {
        if (released) return
        released = true
        state.active = Math.max(0, state.active - 1)
        while (state.queue.length > 0 && state.active < maxConcurrent) {
          const next = state.queue.shift()
          if (!next || next.aborted) continue
          next.grant()
          break
        }
      }
    }
    if (state.active < maxConcurrent) {
      state.active++
      return Promise.resolve(makeRelease())
    }
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('The operation was aborted')
        err.name = 'AbortError'
        reject(err)
        return
      }
      const waiter = {
        aborted: false,
        grant () {
          if (waiter.aborted) return
          if (signal) signal.removeEventListener('abort', onAbort)
          state.active++
          resolve(makeRelease())
        },
      }
      const onAbort = () => {
        waiter.aborted = true
        const idx = state.queue.indexOf(waiter)
        if (idx >= 0) state.queue.splice(idx, 1)
        const err = new Error('The operation was aborted')
        err.name = 'AbortError'
        reject(err)
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      state.queue.push(waiter)
    })
  }

  async function fetchWithHuaweiRetry ({ entry, url, body, upstreamStream, signal, touch, peekSse = false }) {
    const delays = Array.isArray(huaweiRetryDelaysMs) ? huaweiRetryDelaysMs : []
    for (let attempt = 0; ; attempt++) {
      const headers = buildUpstreamHeaders(entry, body, url, upstreamStream)
      const up = await fetch(url, { method: 'POST', headers, body, signal })
      if (touch) touch()
      const ctype = up.headers.get('content-type') || 'application/json; charset=utf-8'
      if (!up.ok && entry.signKind === 'huawei' && (up.status === 400 || up.status === 429)) {
        const errText = await up.text().catch(() => '')
        if (isHuaweiConcurrencyError(up.status, errText)) {
          if (attempt < delays.length) {
            if (touch) touch()
            await abortableDelay(delays[attempt], signal)
            continue
          }
          return { up, exhaustedConcurrency: true, sseError: null, errText, ctype }
        }
        return { up, exhaustedConcurrency: false, sseError: null, errText, ctype }
      }
      if (peekSse && entry.signKind === 'huawei' && up.ok && /text\/event-stream/i.test(ctype) && up.body) {
        const reader = up.body.getReader()
        const first = await reader.read()
        if (touch) touch()
        if (!first.done && first.value) {
          const firstText = new TextDecoder().decode(first.value)
          const sseErr = parseHuaweiSseError(firstText)
          if (sseErr) {
            try { await reader.cancel() } catch { /* ignore */ }
            if (isHuaweiConcurrencyError(sseErr.status, sseErr.raw)) {
              if (attempt < delays.length) {
                if (touch) touch()
                await abortableDelay(delays[attempt], signal)
                continue
              }
              return { up, exhaustedConcurrency: true, sseError: null, errText: sseErr.raw, ctype }
            }
            return { up, exhaustedConcurrency: false, sseError: sseErr, errText: null, ctype }
          }
        }
        return {
          up,
          exhaustedConcurrency: false,
          sseError: null,
          errText: null,
          ctype,
          reader,
          firstChunk: first.done ? null : first.value,
          readerDone: !!first.done,
        }
      }
      return { up, exhaustedConcurrency: false, sseError: null, errText: null, ctype }
    }
  }

  function buildUpstreamHeaders (entry, outBody, upstreamUrl, upstreamStream) {
    if (entry.signKind === 'huawei' && entry.huaweiCred) {
      const hc = entry.huaweiCred
      const sig = signHuaweiSdkHmac({ method: 'POST', url: upstreamUrl, body: outBody, ak: hc.ak, sk: hc.sk, securityToken: hc.token })
      return {
        'Content-Type': 'application/json',
        Accept: upstreamStream ? 'text/event-stream' : 'application/json',
        'user-session-id': deriveCodeartsSessionId(hc.ak),
        ...sig,
        ...(entry.extraHeaders || {}),
      }
    }
    const authVal = entry.authHeader || (entry.key ? `Bearer ${entry.key}` : '')
    return {
      'Content-Type': 'application/json',
      Accept: upstreamStream ? 'text/event-stream' : 'application/json',
      ...(authVal ? { Authorization: authVal } : {}),
      ...(entry.extraHeaders || {}),
    }
  }

  function isLikelyChatOnly (entry) {
    if (entry.isChannel) return true
    if (chatOnlyBases.has(entry.baseUrl)) return true
    if (/dashscope\.aliyuncs\.com\/compatible-mode/i.test(entry.baseUrl)) return true
    return false
  }

  function checkAuth (req, snap) {
    const auth = String(req.headers.authorization || '').trim()
    const m = /^bearer\s+(.+)$/i.exec(auth)
    const tok = m ? m[1].trim() : String(req.headers['x-api-key'] || '').trim()
    if (!tok) return false
    const diskKeys = Array.isArray(snap?.accessKeys) ? snap.accessKeys : (Array.isArray(snap) ? snap : [])
    const diskGwKey = snap && !Array.isArray(snap) ? String(snap.gatewayKey || '').trim() : ''
    const envKey = String(process.env.DSH_MODEL_API_KEY || '').trim()
    const valid = [activeKey, diskGwKey, envKey, ...diskKeys].filter(Boolean)
    return valid.some((k) => safeEq(tok, k))
  }

  function makeBufferedFailureInterceptor (realRes, canRetryMore) {
    let buffered = false
    let committed = false
    let status = 200
    let headers = {}
    const chunks = []
    let finishResolve = null
    const donePromise = new Promise((r) => { finishResolve = r })
    const proxy = {
      get headersSent () { return committed ? realRes.headersSent : buffered },
      get writableEnded () { return committed ? realRes.writableEnded : false },
      get writableFinished () { return committed ? realRes.writableFinished : false },
      get destroyed () { return realRes.destroyed },
      setHeader (k, v) { if (!committed) headers[k] = v; else if (!realRes.headersSent) realRes.setHeader(k, v) },
      removeHeader (k) { if (!committed) delete headers[k]; else if (!realRes.headersSent) realRes.removeHeader(k) },
      on (ev, fn) { return realRes.on(ev, fn) },
      once (ev, fn) { return realRes.once(ev, fn) },
      off (ev, fn) { return realRes.off(ev, fn) },
      writeHead (st, hd) {
        status = Number(st) || 200
        if (hd && typeof hd === 'object') headers = { ...headers, ...hd }
        if (status >= 400 && canRetryMore) {
          buffered = true
          return proxy
        }
        committed = true
        if (!realRes.headersSent) realRes.writeHead(status, headers)
        return proxy
      },
      write (chunk) {
        if (buffered) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''))); return true }
        if (!committed) { committed = true; if (!realRes.headersSent) realRes.writeHead(status, headers) }
        return realRes.write(chunk)
      },
      end (tail) {
        if (buffered) {
          if (tail) chunks.push(Buffer.isBuffer(tail) ? tail : Buffer.from(String(tail || '')))
          finishResolve({ retry: true, status, text: Buffer.concat(chunks).toString('utf8') })
          return proxy
        }
        if (!committed) { committed = true; if (!realRes.headersSent) realRes.writeHead(status, headers) }
        realRes.end(tail)
        finishResolve({ retry: false, status })
        return proxy
      },
    }
    return {
      proxy,
      getStatus: () => status,
      wasCommitted: () => committed,
      wasBufferedFailure: () => buffered,
      getBufferedError: () => Buffer.concat(chunks).toString('utf8'),
      getHeaders: () => headers,
      done: () => donePromise,
    }
  }

  async function handleProxy (req, res, suffix, snap, opts = {}) {
    let rawBuf
    let payload
    if (opts.preParsedPayload) {
      payload = opts.preParsedPayload
    } else {
      try {
        rawBuf = await readReqBody(req)
      } catch {
        return writeJson(res, 413, { error: { message: 'Request body too large', type: 'invalid_request_error' } })
      }
      try {
        payload = JSON.parse(rawBuf.toString('utf8'))
      } catch {
        return writeJson(res, 400, { error: { message: 'Invalid JSON body', type: 'invalid_request_error' } })
      }
    }
    const requestedModel = String(payload?.model || '')
    const initialTarget = resolveUpstreamModel(snap.entries, requestedModel)
    if (!initialTarget) {
      return writeJson(res, 404, { error: { message: `Model not found: ${requestedModel}`, type: 'not_found_error' } })
    }
    let smartGroupId = ''
    let smartStickyKey = ''
    let candidateList = null
    if (initialTarget.entry?.isSmartRouter) {
      smartStickyKey = deriveSessionStickyKey(payload, req.headers)
      const resolved = smartRouter.resolveCandidates({
        requestedModel,
        entries: snap.entries,
        cfg: snap.smartRouterConfig,
        creditUrgencyMap: snap.creditUrgencyMap,
        sessionKey: smartStickyKey,
        resolveFn: resolveUpstreamModel,
      })
      smartGroupId = resolved.groupId
      candidateList = resolved.candidates.slice(0, 4)
      if (!candidateList.length) {
        return writeJson(res, 503, { error: { message: `No healthy upstream model available for ${requestedModel}`, type: 'upstream_error' } })
      }
    } else {
      candidateList = [{ target: initialTarget, alias: initialTarget.model?.alias || requestedModel, provider: initialTarget.entry.name, stickyHit: false, creditUrgencyRouted: false }]
    }

    const wantStream = payload?.stream === true
    const startedAt = Date.now()
    const isInternalCall = String(req.headers['x-dmp-vision-internal'] || '').trim() === '1'
      || String(req.headers['x-dmp-web-internal'] || '').trim() === '1'
      || String(req.headers['x-dmp-token-saver-internal'] || '').trim() === '1'
    const skipTrace = opts.skipTrace === true

    const failoverFrom = []
    let savedCharsTotal = 0
    let lazyToolsCount = 0
    let visionBridgedCount = 0
    let anthropicCacheCount = Number(opts.anthropicCacheCount) || 0

    const runSingleCandidate = async (cand, candRes, isLastCandidate) => {
      const target = cand.target
      let curReqPayload = payload
      if (visionBridge?.isEnabled?.()) {
        try {
          const vbRes = await visionBridge.rewriteChatPayload(curReqPayload, { target, headers: req.headers })
          if (vbRes?.bridged > 0) {
            curReqPayload = vbRes.payload
            visionBridgedCount += vbRes.bridged
            if (!candRes.headersSent) candRes.setHeader?.('X-Dmp-Vision-Bridged', String(vbRes.bridged))
            if (!candRes.headersSent) candRes.setHeader?.('X-Dmp-Vision-Cache-Hits', String(vbRes.cacheHits || 0))
          }
        } catch { /* bridge failure should not crash gateway */ }
      }
      let lazyMap = null
      let tsSessKey = ''
      if (tokenSaver && !isInternalCall) {
        try {
          tsSessKey = String(req.headers['x-session-id'] || req.headers['x-dsh-session-id'] || curReqPayload?.session_id || target?.entry?.name || 'default')
          const tsRes = tokenSaver.analyzeAndRewriteChatPayload(curReqPayload, { sessionKey: tsSessKey })
          if (tsRes?.modified && tsRes.payload) curReqPayload = tsRes.payload
          if (tsRes?.savedChars > 0) {
            savedCharsTotal += tsRes.savedChars
            if (!candRes.headersSent) candRes.setHeader?.('X-Dmp-Token-Saved-Chars', String(tsRes.savedChars))
          }
          if (tsRes?.lazyActive) {
            const dm = tokenSaver.getDeferredTools?.(tsSessKey)
            if (dm instanceof Map && dm.size > 0) {
              lazyMap = dm
              lazyToolsCount = dm.size
              if (!candRes.headersSent) candRes.setHeader?.('X-Dmp-Lazy-Tools', String(dm.size))
            }
          }
        } catch { /* token-saver failure should never break gateway */ }
      }
      if (snap.smartRouterConfig?.anthropicCacheBreakpoints && !isInternalCall) {
        const bpRes = injectOpenAICacheBreakpoints(curReqPayload, target.entry.name)
        if (bpRes.injectedCount > 0) {
          curReqPayload = bpRes.payload
          anthropicCacheCount += bpRes.injectedCount
        }
      }
      const modelAlias = target.model?.alias || String(curReqPayload?.model || target.upstreamModel || '')
      let ttftMs = null
      let finalStatus = 200
      let finalError = ''
      let lastUsage = null
      const markFirstByte = () => { if (ttftMs === null) ttftMs = Math.max(0, Date.now() - startedAt) }

      const canRetryMore = !isLastCandidate
      const interceptor = candidateList.length > 1 ? makeBufferedFailureInterceptor(candRes, canRetryMore) : null
      const sinkRes = interceptor ? interceptor.proxy : candRes

      const smartHeaders = () => {
        if (smartGroupId && !sinkRes.headersSent) {
          sinkRes.setHeader?.('X-Dmp-Smart-Target', cand.alias)
          if (failoverFrom.length) sinkRes.setHeader?.('X-Dmp-Smart-Failover', failoverFrom.join(','))
          if (cand.stickyHit) sinkRes.setHeader?.('X-Dmp-Smart-Sticky', '1')
          if (cand.creditUrgencyRouted) sinkRes.setHeader?.('X-Dmp-Smart-Credit-Urgency', '1')
        }
      }

      const traceWriteJson = (r, st, bodyObj) => {
        finalStatus = Number(st) || 200
        if (finalStatus >= 400) {
          finalError = String(bodyObj?.error?.message || bodyObj?.message || `HTTP ${finalStatus}`)
        } else {
          markFirstByte()
          smartHeaders()
        }
        return writeJson(r, st, bodyObj)
      }

      if (target.entry.account) {
        await serveAccountChat({
          req, res: sinkRes, body: curReqPayload, responses: false, target, routes: accounts, writeJson: traceWriteJson,
          onUsage: (u, failed) => {
            lastUsage = u
            recordCall({ entry: target.entry, modelAlias, usage: u, startedAt, failed, via: resolveCallVia(req, 'gateway-account') })
          },
        })
        if (interceptor?.wasBufferedFailure()) {
          return { retry: true, status: interceptor.getStatus(), error: interceptor.getBufferedError() }
        }
        if (!skipTrace) {
          const u = lastUsage || {}
          requestTracer.record({
            route: '/v1/chat/completions', requestedModel, provider: target.entry.name, model: modelAlias,
            failoverFrom, stickyHit: cand.stickyHit, creditUrgencyRouted: cand.creditUrgencyRouted,
            status: finalStatus, ttftMs, totalMs: Date.now() - startedAt, stream: wantStream,
            promptTokens: u.prompt || u.prompt_tokens || 0, cachedTokens: u.cached || 0, outputTokens: u.output || u.completion_tokens || 0,
            savedChars: savedCharsTotal, lazyTools: lazyToolsCount, visionBridged: visionBridgedCount, anthropicCache: anthropicCacheCount, error: finalError,
          })
        }
        return { retry: false, status: finalStatus }
      }

      const upstreamStream = target.entry.forceStream ? true : wantStream

      const buildSearchFollowUpMessages = (baseMsgs, assistantContent, searchCalls) => {
        const assistantTcs = searchCalls.map((sc) => ({
          id: sc.id,
          type: 'function',
          function: { name: LAZY_SEARCH_TOOL, arguments: JSON.stringify(sc.args || {}) },
        }))
        const toolMsgs = searchCalls.map((sc) => {
          const resObj = tokenSaver.searchDeferredTools(tsSessKey, sc.args?.query || '', sc.args?.limit || 6)
          return { role: 'tool', tool_call_id: sc.id, content: JSON.stringify(resObj) }
        })
        return [
          ...(Array.isArray(baseMsgs) ? baseMsgs : []),
          { role: 'assistant', content: assistantContent || null, tool_calls: assistantTcs },
          ...toolMsgs,
        ]
      }

      const runLazySseSink = (rawRes, map) => {
        const tr = createLazyToolStreamTranslator(map)
        let buf = ''
        let assistantText = ''
        const flushLine = (line) => {
          const t = line.trim()
          if (!t.startsWith('data:')) return
          const data = t.slice(5).trim()
          if (!data || data === '[DONE]') return
          try {
            const chunk = JSON.parse(data)
            const dc = chunk?.choices?.[0]?.delta?.content
            if (typeof dc === 'string') assistantText += dc
            for (const frame of tr.pushChunk(chunk)) {
              if (!rawRes.writableEnded && !rawRes.destroyed) rawRes.write(frame)
            }
          } catch { /* skip partial chunk */ }
        }
        return {
          get headersSent () { return rawRes.headersSent },
          get writableEnded () { return rawRes.writableEnded },
          get writableFinished () { return rawRes.writableFinished },
          get destroyed () { return rawRes.destroyed },
          setHeader (k, v) { if (!rawRes.headersSent) rawRes.setHeader(k, v) },
          removeHeader (k) { if (!rawRes.headersSent) rawRes.removeHeader(k) },
          once (ev, fn) { return rawRes.once(ev, fn) },
          off (ev, fn) { return rawRes.off(ev, fn) },
          writeHead (status, headers) { if (!rawRes.headersSent) rawRes.writeHead(status, headers) },
          write (chunk) {
            buf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '')
            const lines = buf.split(/\r?\n/)
            buf = lines.pop() || ''
            for (const line of lines) flushLine(line)
            return true
          },
          end (tail) {
            if (tail) this.write(tail)
            if (buf.trim()) { flushLine(buf); buf = '' }
            for (const frame of tr.finish()) {
              if (!rawRes.writableEnded && !rawRes.destroyed) rawRes.write(frame)
            }
            return tr.getSearchCalls()
          },
          finishStream () {
            if (!rawRes.writableEnded && !rawRes.destroyed) {
              rawRes.write('data: [DONE]\n\n')
              rawRes.end()
            }
          },
          getSearchCalls: () => tr.getSearchCalls(),
          getTranslatedCount: () => tr.getTranslatedCount(),
          getAssistantText: () => assistantText,
        }
      }

      const executeAttempt = async (curPayload, hop) => {
        if (target.entry.adapterName) {
          const serve = await loadAdapterServe(target.entry.adapterName)
          if (typeof serve !== 'function') {
            finalStatus = 503
            finalError = `adapter unavailable: ${target.entry.adapterName}`
            return traceWriteJson(sinkRes, 503, { error: { message: `渠道转发适配器不可用：${target.entry.adapterName}`, type: 'adapter_unavailable' } })
          }
          const guard = createStreamGuard(candRes, idleTimeoutMs, maxDurationMs)
          const tap = createUsageTap({ isStream: wantStream || upstreamStream })
          let reqFailed = false
          let deferredFollowUp = null
          const tapWriteJson = (r, status, bodyObj) => {
            finalStatus = Number(status) || 200
            if (finalStatus >= 200 && finalStatus < 300) { tap.observeObject(bodyObj); markFirstByte(); smartHeaders() }
            else if (finalStatus >= 400) { reqFailed = true; finalError = String(bodyObj?.error?.message || `HTTP ${finalStatus}`) }
            if (lazyMap && status === 200 && !wantStream && bodyObj) {
              const tr = translateLazyToolCallsJson(bodyObj, lazyMap)
              tokenSaver.recordLazyActivity({ searches: tr.searchCalls.length, translated: tr.translated })
              if (tr.searchCalls.length > 0 && hop < 2) {
                deferredFollowUp = {
                  searchCalls: tr.searchCalls,
                  assistantContent: bodyObj?.choices?.[0]?.message?.content || '',
                }
                return undefined
              }
              return writeJson(sinkRes, status, tr.body)
            }
            return writeJson(r, status, bodyObj)
          }
          const lazySink = (lazyMap && wantStream) ? runLazySseSink(sinkRes, lazyMap) : null
          const outTarget = lazySink
            ? {
                get headersSent () { return lazySink.headersSent },
                get writableEnded () { return lazySink.writableEnded },
                get writableFinished () { return lazySink.writableFinished },
                get destroyed () { return lazySink.destroyed },
                setHeader: (k, v) => lazySink.setHeader(k, v),
                removeHeader: (k) => lazySink.removeHeader(k),
                once: (ev, fn) => lazySink.once(ev, fn),
                off: (ev, fn) => lazySink.off(ev, fn),
                writeHead: (st, hd) => { finalStatus = Number(st) || 200; if (finalStatus >= 400) reqFailed = true; else { markFirstByte(); smartHeaders() } lazySink.writeHead(st, hd) },
                write: (chunk) => { guard.touch(); markFirstByte(); if (!reqFailed) tap.push(chunk); return lazySink.write(chunk) },
                end: (tail) => {
                  const calls = lazySink.end(tail)
                  tokenSaver.recordLazyActivity({ searches: calls.length, translated: lazySink.getTranslatedCount() })
                  if (calls.length > 0 && hop < 2) {
                    deferredFollowUp = { searchCalls: calls, assistantContent: lazySink.getAssistantText() }
                    return
                  }
                  lazySink.finishStream()
                },
              }
            : createTapResProxy(sinkRes, tap, (st) => { finalStatus = Number(st) || 200; if (st >= 400) reqFailed = true; else { markFirstByte(); smartHeaders() } })
          try {
            const adapterEntry = {
              ...target.entry,
              adapter: { ...(target.entry.adapter || {}), credentials: target.entry.adapter?.credentials || target.entry.credentials || {} },
            }
            await serve({
              payload: { ...curPayload, model: target.upstreamModel },
              entry: adapterEntry,
              model: target.model,
              res: outTarget,
              writeJson: tapWriteJson,
              log: createBridgeLogger(target),
              signal: guard.signal,
              touch: guard.touch,
            })
          } catch (e) {
            reqFailed = true
            finalStatus = 502
            finalError = String(e?.message || e)
            throw e
          } finally {
            const u = tap.finish()
            lastUsage = u
            recordCall({ entry: target.entry, modelAlias, usage: u, startedAt, failed: reqFailed, via: resolveCallVia(req, 'gateway-adapter') })
            guard.dispose()
          }
          if (deferredFollowUp) {
            const nextMsgs = buildSearchFollowUpMessages(curPayload.messages, deferredFollowUp.assistantContent, deferredFollowUp.searchCalls)
            return executeAttempt({ ...curPayload, messages: nextMsgs }, hop + 1)
          }
          return undefined
        }
        const reKey = `${target.entry.baseUrl}|${target.upstreamModel}`
        const cleanPayload = normalizeChatPayload(curPayload, target.entry, target.upstreamModel, target.model)
        if (noReasoningEffortChatKeys.has(reKey)) {
          delete cleanPayload.reasoning_effort
          delete cleanPayload.reasoning
        }
        const upstreamUrl = `${target.entry.baseUrl}${suffix}`
        const guard = createStreamGuard(candRes, idleTimeoutMs, maxDurationMs)
        const tap = createUsageTap({ isStream: wantStream || upstreamStream })
        const maxConc = target.entry.signKind === 'huawei' ? codeartsMaxConcurrent : (Number(target.entry.maxConcurrent) || 0)
        let releaseSlot = () => {}
        let activeStream = null
        let activeReader = null
        let readerDone = false
        let reqFailed = false
        let deferredFollowUp = null
        try {
          releaseSlot = await acquireProviderSlot(target.entry.name, maxConc, guard.signal)
          let result = await fetchWithHuaweiRetry({
            entry: target.entry,
            url: upstreamUrl,
            body: JSON.stringify(cleanPayload),
            upstreamStream,
            signal: guard.signal,
            touch: guard.touch,
            peekSse: wantStream,
          })
          const firstErrStatus = result.sseError?.status || result.up?.status || 0
          if (firstErrStatus === 400 && (cleanPayload.reasoning_effort !== undefined || cleanPayload.reasoning !== undefined)) {
            if (!result.sseError && result.errText === null && result.up && !result.up.ok) {
              const readErr = await result.up.text().catch(() => '')
              result = { ...result, errText: readErr }
            }
            const firstErrMsg = String(result.sseError?.message || result.errText || '')
            if (/reasoning|effort|unknown|unsupported|unrecognized|extra.?field|invalid.?param|param is invalid|InvalidParameter/i.test(firstErrMsg)) {
              noReasoningEffortChatKeys.add(reKey)
              delete cleanPayload.reasoning_effort
              delete cleanPayload.reasoning
              result = await fetchWithHuaweiRetry({
                entry: target.entry,
                url: upstreamUrl,
                body: JSON.stringify(cleanPayload),
                upstreamStream,
                signal: guard.signal,
                touch: guard.touch,
                peekSse: wantStream,
              })
            }
          }
          const { up, exhaustedConcurrency, sseError, errText, ctype } = result
          if (exhaustedConcurrency) {
            reqFailed = true; finalStatus = 429; finalError = String(errText || 'TM.00001041')
            return traceWriteJson(sinkRes, 429, formatHuaweiConcurrency429(errText))
          }
          if (sseError) {
            reqFailed = true; finalStatus = sseError.status; finalError = String(sseError.message || '')
            return traceWriteJson(sinkRes, sseError.status, { error: { code: sseError.code, message: sseError.message, type: 'upstream_error' } })
          }
          if (errText !== null) {
            reqFailed = up.status >= 400; finalStatus = up.status
            if (reqFailed) finalError = String(errText || `HTTP ${up.status}`).slice(0, 160)
            else { markFirstByte(); smartHeaders() }
            if (!sinkRes.headersSent) sinkRes.writeHead(up.status, { 'Content-Type': ctype, 'Cache-Control': 'no-store' })
            sinkRes.end(errText)
            return
          }
          if (result.reader) {
            reqFailed = up.status >= 400; finalStatus = up.status
            activeReader = result.reader
            readerDone = !!result.readerDone
            guard.onAbort(() => { try { result.reader.cancel().catch(() => {}) } catch { /* ignore */ } })
            if (!reqFailed) { markFirstByte(); smartHeaders() }
            if (!sinkRes.headersSent) {
              sinkRes.writeHead(up.status, {
                'Content-Type': ctype,
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
              })
            }
            const sink = (lazyMap && wantStream && !reqFailed) ? runLazySseSink(sinkRes, lazyMap) : null
            const writeChunk = (u8) => new Promise((resolve) => {
              if (sinkRes.writableEnded || sinkRes.destroyed || guard.signal.aborted) { resolve(); return }
              if (sink) { sink.write(Buffer.from(u8)); resolve(); return }
              const ok = sinkRes.write(Buffer.from(u8))
              if (ok) { resolve(); return }
              const done = () => { sinkRes.off?.('drain', done); sinkRes.off?.('close', done); resolve() }
              sinkRes.once?.('drain', done)
              sinkRes.once?.('close', done)
            })
            if (result.firstChunk && !guard.signal.aborted && !sinkRes.writableEnded) {
              tap.push(result.firstChunk)
              await writeChunk(result.firstChunk)
            }
            while (!readerDone && !guard.signal.aborted && !sinkRes.writableEnded) {
              const { value, done } = await result.reader.read()
              if (done) { readerDone = true; break }
              guard.touch()
              if (value) {
                tap.push(value)
                await writeChunk(value)
              }
            }
            if (sink) {
              const calls = sink.end()
              tokenSaver.recordLazyActivity({ searches: calls.length, translated: sink.getTranslatedCount() })
              if (calls.length > 0 && hop < 2) {
                deferredFollowUp = { searchCalls: calls, assistantContent: sink.getAssistantText() }
              } else {
                sink.finishStream()
              }
            } else if (!sinkRes.writableEnded) sinkRes.end()
            return
          }
          if (up.ok && !wantStream && /text\/event-stream/i.test(ctype)) {
            const sseText = await up.text()
            const agg = aggregateSseToJson(sseText, target.upstreamModel)
            tap.observeObject(agg); markFirstByte(); smartHeaders()
            if (lazyMap) {
              const tr = translateLazyToolCallsJson(agg, lazyMap)
              tokenSaver.recordLazyActivity({ searches: tr.searchCalls.length, translated: tr.translated })
              if (tr.searchCalls.length > 0 && hop < 2) {
                deferredFollowUp = { searchCalls: tr.searchCalls, assistantContent: agg?.choices?.[0]?.message?.content || '' }
                return
              }
              return traceWriteJson(sinkRes, 200, tr.body)
            }
            return traceWriteJson(sinkRes, 200, agg)
          }
          if (lazyMap && up.ok && !wantStream) {
            const rawJson = await up.text().catch(() => '')
            let parsed = null
            try { parsed = JSON.parse(rawJson) } catch { parsed = null }
            if (parsed) {
              tap.observeObject(parsed); markFirstByte(); smartHeaders()
              const tr = translateLazyToolCallsJson(parsed, lazyMap)
              tokenSaver.recordLazyActivity({ searches: tr.searchCalls.length, translated: tr.translated })
              if (tr.searchCalls.length > 0 && hop < 2) {
                deferredFollowUp = { searchCalls: tr.searchCalls, assistantContent: parsed?.choices?.[0]?.message?.content || '' }
                return
              }
              return traceWriteJson(sinkRes, up.status, tr.body)
            }
            markFirstByte(); smartHeaders()
            sinkRes.writeHead(up.status, { 'Content-Type': ctype, 'Cache-Control': 'no-store' })
            sinkRes.end(rawJson)
            return
          }
          if (!up.body) {
            const text = await up.text().catch(() => '')
            reqFailed = up.status >= 400; finalStatus = up.status
            if (!reqFailed) { tap.push(text); markFirstByte(); smartHeaders() }
            else finalError = String(text || `HTTP ${up.status}`).slice(0, 160)
            if (!sinkRes.headersSent) sinkRes.writeHead(up.status, { 'Content-Type': ctype, 'Cache-Control': 'no-store' })
            sinkRes.end(text)
            return
          }
          reqFailed = up.status >= 400; finalStatus = up.status
          if (reqFailed) finalError = `HTTP ${up.status}`
          else { markFirstByte(); smartHeaders() }
          if (!sinkRes.headersSent) {
            sinkRes.writeHead(up.status, {
              'Content-Type': ctype,
              'Cache-Control': 'no-cache, no-transform',
              ...(wantStream ? { Connection: 'keep-alive', 'X-Accel-Buffering': 'no' } : {}),
            })
          }
          const nodeStream = Readable.fromWeb(up.body)
          activeStream = nodeStream
          guard.onAbort(() => { try { nodeStream.destroy() } catch { /* ignore */ } })
          if (lazyMap && wantStream && !reqFailed) {
            const sink = runLazySseSink(sinkRes, lazyMap)
            nodeStream.on('data', (chunk) => { guard.touch(); tap.push(chunk); sink.write(chunk) })
            nodeStream.on('error', () => { reqFailed = true; sink.finishStream() })
            await new Promise((resolve) => {
              nodeStream.once('end', () => {
                const calls = sink.end()
                tokenSaver.recordLazyActivity({ searches: calls.length, translated: sink.getTranslatedCount() })
                if (calls.length > 0 && hop < 2) {
                  deferredFollowUp = { searchCalls: calls, assistantContent: sink.getAssistantText() }
                } else {
                  sink.finishStream()
                }
                resolve()
              })
              candRes.once?.('close', resolve)
            })
            return
          }
          nodeStream.on('data', (chunk) => { guard.touch(); markFirstByte(); if (!reqFailed) tap.push(chunk) })
          nodeStream.on('error', () => { reqFailed = true; try { sinkRes.end() } catch { /* ignore */ } })
          if (interceptor) {
            nodeStream.on('end', () => { try { sinkRes.end() } catch { /* ignore */ } })
            nodeStream.on('data', (chunk) => { sinkRes.write(chunk) })
          } else {
            nodeStream.pipe(sinkRes)
          }
          await new Promise((resolve) => {
            if (interceptor) interceptor.done().then(resolve)
            else {
              candRes.once('finish', resolve)
              candRes.once('close', resolve)
            }
          })
        } catch (e) {
          reqFailed = true; finalStatus = 502; finalError = String(e?.message || e)
          if (!sinkRes.headersSent) {
            const msg = e?.name === 'AbortError' ? 'Upstream request aborted or timed out' : String(e?.message || e)
            traceWriteJson(sinkRes, 502, { error: { message: msg, type: 'upstream_error' } })
          } else {
            try { sinkRes.end() } catch { /* ignore */ }
          }
        } finally {
          if (activeReader && !readerDone) {
            try { activeReader.cancel().catch(() => {}) } catch { /* ignore */ }
          }
          if (activeStream && !activeStream.destroyed) {
            try { activeStream.destroy() } catch { /* ignore */ }
          }
          const u = tap.finish()
          lastUsage = u
          recordCall({ entry: target.entry, modelAlias, usage: u, startedAt, failed: reqFailed, via: resolveCallVia(req, 'gateway') })
          releaseSlot()
          guard.dispose()
          if (deferredFollowUp && !candRes.destroyed && !candRes.writableEnded) {
            const nextMsgs = buildSearchFollowUpMessages(curPayload.messages, deferredFollowUp.assistantContent, deferredFollowUp.searchCalls)
            await executeAttempt({ ...curPayload, messages: nextMsgs }, hop + 1)
          }
        }
      }

      await executeAttempt(curReqPayload, 0)
      if (interceptor?.wasBufferedFailure()) {
        return { retry: true, status: interceptor.getStatus(), error: interceptor.getBufferedError() }
      }
      if (finalStatus >= 200 && finalStatus < 300) {
        providerHealth.markSuccess(target.entry.name, Date.now() - startedAt)
      } else if (finalStatus >= 400) {
        const cls = classifyUpstreamStatus(finalStatus, finalError)
        providerHealth.markFailure(target.entry.name, { status: finalStatus, kind: cls.kind, retryAfterSec: parseRetryAfterSec(null, 30), message: finalError })
      }
      if (!skipTrace) {
        const u = lastUsage || {}
        requestTracer.record({
          route: '/v1/chat/completions', requestedModel, provider: target.entry.name, model: modelAlias,
          failoverFrom, stickyHit: cand.stickyHit, creditUrgencyRouted: cand.creditUrgencyRouted,
          status: finalStatus, ttftMs, totalMs: Date.now() - startedAt, stream: wantStream,
          promptTokens: u.prompt || u.prompt_tokens || 0, cachedTokens: u.cached || 0, outputTokens: u.output || u.completion_tokens || 0,
          savedChars: savedCharsTotal, lazyTools: lazyToolsCount, visionBridged: visionBridgedCount, anthropicCache: anthropicCacheCount, error: finalError,
        })
      }
      return { retry: false, status: finalStatus }
    }

    for (let i = 0; i < candidateList.length; i += 1) {
      const cand = candidateList[i]
      const isLast = i === candidateList.length - 1
      const outcome = await runSingleCandidate(cand, res, isLast)
      if (outcome.retry && !isLast) {
        const cls = classifyUpstreamStatus(outcome.status, outcome.error)
        providerHealth.markFailure(cand.provider, { status: outcome.status, kind: cls.kind, retryAfterSec: 30, message: outcome.error })
        failoverFrom.push(`${cand.provider}:${outcome.status}`)
        continue
      }
      if (smartGroupId && outcome.status >= 200 && outcome.status < 300) {
        smartRouter.commitSticky(smartGroupId, smartStickyKey, cand.alias)
      }
      return outcome
    }
    return undefined
  }

  async function handleAnthropicMessages (req, res, snap) {
    let rawBuf
    try {
      rawBuf = await readReqBody(req)
    } catch {
      return writeJson(res, 413, { type: 'error', error: { type: 'invalid_request_error', message: 'Request body too large' } })
    }
    let anthBody
    try {
      anthBody = JSON.parse(rawBuf.toString('utf8'))
    } catch {
      return writeJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON body' } })
    }
    const requestedModel = String(anthBody?.model || '')
    const injected = injectAnthropicCacheBreakpoints(anthBody)
    const chatPayload = anthropicToOpenAIChat(injected.payload)
    const wantStream = anthBody?.stream === true
    const startedAt = Date.now()
    let ttftMs = null
    let status = 200
    let headers = {}
    let sseBuf = ''
    let rawJsonChunks = []
    let finalErr = ''
    const translator = wantStream ? createOpenAIToAnthropicSseTranslator(requestedModel) : null
    const flushSseLine = (line) => {
      const t = line.trim()
      if (!t.startsWith('data:')) return
      const data = t.slice(5).trim()
      if (!data || data === '[DONE]') return
      try {
        const chunk = JSON.parse(data)
        for (const frame of translator.pushChunk(chunk)) {
          if (ttftMs === null) ttftMs = Math.max(0, Date.now() - startedAt)
          if (!res.writableEnded && !res.destroyed) res.write(frame)
        }
      } catch { /* ignore */ }
    }
    const mockRes = new Writable({
      write (chunk, _enc, cb) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || ''))
        if (wantStream && status >= 200 && status < 300) {
          sseBuf += buf.toString('utf8')
          const lines = sseBuf.split(/\r?\n/)
          sseBuf = lines.pop() || ''
          for (const line of lines) flushSseLine(line)
        } else {
          rawJsonChunks.push(buf)
        }
        cb()
      },
      final (cb) {
        if (wantStream && status >= 200 && status < 300) {
          if (sseBuf.trim()) { flushSseLine(sseBuf); sseBuf = '' }
          for (const frame of translator.finish()) {
            if (!res.writableEnded && !res.destroyed) res.write(frame)
          }
          if (!res.writableEnded) res.end()
        } else {
          const text = Buffer.concat(rawJsonChunks).toString('utf8')
          let parsed = null
          try { parsed = JSON.parse(text) } catch { parsed = null }
          if (status >= 200 && status < 300 && parsed) {
            if (ttftMs === null) ttftMs = Math.max(0, Date.now() - startedAt)
            const out = openAIChatToAnthropicJson(parsed, requestedModel)
            if (injected.injectedCount > 0 && !res.headersSent) res.setHeader('X-Dmp-Cache-Breakpoints', String(injected.injectedCount))
            writeJson(res, 200, out)
          } else {
            finalErr = String(parsed?.error?.message || text || `HTTP ${status}`).slice(0, 160)
            writeJson(res, status >= 400 ? status : 502, {
              type: 'error',
              error: { type: parsed?.error?.type || 'api_error', message: finalErr },
            })
          }
        }
        cb()
      },
    })
    mockRes.headersSent = false
    mockRes.statusCode = 200
    mockRes.setHeader = (k, v) => { headers[k] = v }
    mockRes.removeHeader = (k) => { delete headers[k] }
    mockRes.writeHead = (st, hd) => {
      status = Number(st) || 200
      mockRes.statusCode = status
      if (hd && typeof hd === 'object') headers = { ...headers, ...hd }
      mockRes.headersSent = true
      if (wantStream && status >= 200 && status < 300 && !res.headersSent) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          ...(injected.injectedCount > 0 ? { 'X-Dmp-Cache-Breakpoints': String(injected.injectedCount) } : {}),
        })
      }
      return mockRes
    }
    await handleProxy(req, mockRes, '/chat/completions', snap, {
      preParsedPayload: chatPayload,
      skipTrace: true,
      anthropicCacheCount: injected.injectedCount,
    })
    requestTracer.record({
      route: '/v1/messages',
      requestedModel,
      provider: requestedModel.includes('/') ? requestedModel.split('/')[0] : '',
      model: requestedModel,
      status,
      ttftMs,
      totalMs: Date.now() - startedAt,
      stream: wantStream,
      anthropicCache: injected.injectedCount,
      error: finalErr,
    })
  }

  async function handleResponses (req, res, snap) {
    let rawBuf
    try {
      rawBuf = await readReqBody(req)
    } catch {
      return writeJson(res, 413, { error: { message: 'Request body too large', type: 'invalid_request_error' } })
    }
    let payload
    try {
      payload = JSON.parse(rawBuf.toString('utf8'))
    } catch {
      return writeJson(res, 400, { error: { message: 'Invalid JSON body', type: 'invalid_request_error' } })
    }
    const reqModel = String(payload?.model || '').trim()
    let effectiveModel = reqModel
    if (reqModel && !reqModel.includes('/')) {
      const slotMap = snap.codexModelMap || {}
      const lowerReq = reqModel.toLowerCase()
      let mapped = typeof slotMap[reqModel] === 'string' ? slotMap[reqModel].trim() : ''
      if (!mapped) {
        for (const [k, v] of Object.entries(slotMap)) {
          if (k.toLowerCase() === lowerReq && typeof v === 'string' && v.trim()) {
            mapped = v.trim()
            break
          }
        }
      }
      if (mapped && resolveUpstreamModel(snap.entries, mapped)) {
        effectiveModel = mapped
      } else if (snap.codexAliasToDefault && snap.codexDefaultModel && resolveUpstreamModel(snap.entries, snap.codexDefaultModel)) {
        effectiveModel = snap.codexDefaultModel
      }
    }
    const target = resolveUpstreamModel(snap.entries, effectiveModel)
    if (!target) {
      return writeJson(res, 404, { error: { message: `Model not found: ${reqModel}`, type: 'not_found_error' } })
    }
    if (effectiveModel !== reqModel) {
      res.setHeader('X-Dmp-Routed-Model', effectiveModel)
    }
    if (visionBridge?.isEnabled?.()) {
      try {
        const vbRes = await visionBridge.rewriteResponsesPayload(payload, { target, headers: req.headers })
        if (vbRes?.bridged > 0) {
          payload = vbRes.payload
          res.setHeader('X-Dmp-Vision-Bridged', String(vbRes.bridged))
          res.setHeader('X-Dmp-Vision-Cache-Hits', String(vbRes.cacheHits || 0))
        }
      } catch { /* bridge failure should not crash gateway */ }
    }
    const startedAt = Date.now()
    const modelAlias = target.model?.alias || effectiveModel || target.upstreamModel || ''
    if (target.entry.account) {
      return serveAccountChat({
        req, res, body: payload, responses: true, target, routes: accounts, writeJson,
        onUsage: (u, failed) => recordCall({ entry: target.entry, modelAlias, usage: u, startedAt, failed, via: resolveCallVia(req, 'gateway-account-responses') }),
      })
    }
    const wantStream = payload?.stream === true
    if (target.entry.adapterName) {
      const serve = await loadAdapterServe(target.entry.adapterName)
      if (typeof serve !== 'function') {
        return writeJson(res, 503, { error: { message: `渠道转发适配器不可用：${target.entry.adapterName}`, type: 'adapter_unavailable' } })
      }
      const guard = createStreamGuard(res, idleTimeoutMs, maxDurationMs)
      const tap = createUsageTap({ isStream: wantStream })
      let reqFailed = false
      try {
        const chatPayload = responsesToChatRequest(payload, target.upstreamModel, {
          forceStream: target.entry.forceStream,
          includeReasoningEffort: true,
          reasoningEffortMap: snap.codexReasoningMap || null,
        })
        if (chatPayload.reasoning_effort) {
          res.setHeader('X-Dmp-Reasoning-Effort', chatPayload.reasoning_effort)
        }
        const adapterEntry = {
          ...target.entry,
          adapter: { ...(target.entry.adapter || {}), credentials: target.entry.adapter?.credentials || target.entry.credentials || {} },
        }
        const bridgeWriteJson = (r, status, bodyObj) => {
          if (res.headersSent) return
          if (status >= 200 && status < 300) tap.observeObject(bodyObj)
          else if (status >= 400) reqFailed = true
          if (status === 200 && !wantStream && bodyObj && Array.isArray(bodyObj.choices)) {
            return writeJson(res, 200, chatToResponsesJson(bodyObj, target.upstreamModel))
          }
          return writeJson(res, status, bodyObj)
        }
        if (!wantStream) {
          return await serve({ payload: chatPayload, entry: adapterEntry, model: target.model, res, writeJson: bridgeWriteJson, log: createBridgeLogger(target), signal: guard.signal, touch: guard.touch })
        }
        const translator = createResponsesSseTranslator(target.upstreamModel)
        let buf = ''
        let finished = false
        const flushLine = (line) => {
          const t = line.trim()
          if (!t.startsWith('data:')) return
          const data = t.slice(5).trim()
          if (!data || data === '[DONE]') return
          try {
            const chunk = JSON.parse(data)
            if (chunk?.usage) tap.observeObject(chunk)
            for (const f of translator.pushChunk(chunk)) res.write(f)
          } catch { /* skip partial chunk */ }
        }
        const vRes = {
          get headersSent () { return res.headersSent },
          get writableEnded () { return res.writableEnded },
          get writableFinished () { return res.writableFinished },
          get destroyed () { return res.destroyed },
          setHeader (k, v) { if (!res.headersSent) res.setHeader(k, v) },
          removeHeader (k) { if (!res.headersSent) res.removeHeader(k) },
          writeHead (status, headers) {
            if (res.headersSent) return
            if (status >= 400) reqFailed = true
            res.writeHead(status, {
              ...headers,
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
            })
          },
          write (chunk) {
            guard.touch()
            buf += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '')
            const lines = buf.split(/\r?\n/)
            buf = lines.pop() || ''
            for (const line of lines) flushLine(line)
            return true
          },
          end (tail) {
            if (tail) this.write(tail)
            if (buf.trim()) { flushLine(buf); buf = '' }
            if (!finished && !res.writableEnded) {
              finished = true
              for (const f of translator.finish()) res.write(f)
            }
            if (!res.writableEnded) res.end()
          },
        }
        return await serve({ payload: chatPayload, entry: adapterEntry, model: target.model, res: vRes, writeJson: bridgeWriteJson, log: createBridgeLogger(target), signal: guard.signal, touch: guard.touch })
      } catch (e) {
        reqFailed = true
        throw e
      } finally {
        recordCall({ entry: target.entry, modelAlias, tap, startedAt, failed: reqFailed, via: resolveCallVia(req, 'gateway-responses') })
        guard.dispose()
      }
    }
    const guard = createStreamGuard(res, idleTimeoutMs, maxDurationMs)
    const tap = createUsageTap({ isStream: wantStream })
    const maxConc = target.entry.signKind === 'huawei' ? codeartsMaxConcurrent : (Number(target.entry.maxConcurrent) || 0)
    let releaseSlot = () => {}
    let activeStream = null
    let activeReader = null
    let streamDone = false
    let reqFailed = false
    try {
      releaseSlot = await acquireProviderSlot(target.entry.name, maxConc, guard.signal)
      // 1) 非已知仅 chat 的 API Key 源：优先尝试原生 /responses；若上游返回 404/405/501 自动降级到适配层
      if (!isLikelyChatOnly(target.entry)) {
        const nativeUrl = `${target.entry.baseUrl}/responses`
        const nativePayload = { ...payload, model: target.upstreamModel }
        const rawEffort = String(payload?.reasoning?.effort || '').trim().toLowerCase()
        if (rawEffort && snap.codexReasoningMap && typeof snap.codexReasoningMap === 'object') {
          const ov = String(snap.codexReasoningMap[rawEffort] || '').trim().toLowerCase()
          if (ov === 'off' || ov === 'none') {
            delete nativePayload.reasoning
          } else if (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(ov)) {
            nativePayload.reasoning = { ...(payload.reasoning || {}), effort: ov }
            res.setHeader('X-Dmp-Reasoning-Effort', ov)
          }
        }
        const nativeBody = JSON.stringify(nativePayload)
        const nativeHeaders = buildUpstreamHeaders(target.entry, nativeBody, nativeUrl, wantStream)
        const nativeUp = await fetch(nativeUrl, { method: 'POST', headers: nativeHeaders, body: nativeBody, signal: guard.signal })
        guard.touch()
        if (![404, 405, 501].includes(nativeUp.status)) {
          const ctype = nativeUp.headers.get('content-type') || 'application/json; charset=utf-8'
          reqFailed = !nativeUp.ok
          if (!nativeUp.body) {
            const text = await nativeUp.text().catch(() => '')
            if (!reqFailed) tap.push(text)
            res.writeHead(nativeUp.status, { 'Content-Type': ctype, 'Cache-Control': 'no-store' })
            res.end(text)
            return
          }
          res.writeHead(nativeUp.status, {
            'Content-Type': ctype,
            'Cache-Control': 'no-cache, no-transform',
            ...(wantStream ? { Connection: 'keep-alive', 'X-Accel-Buffering': 'no' } : {}),
          })
          const ns = Readable.fromWeb(nativeUp.body)
          activeStream = ns
          guard.onAbort(() => { try { ns.destroy() } catch { /* ignore */ } })
          ns.on('data', (chunk) => { guard.touch(); if (!reqFailed) tap.push(chunk) })
          ns.on('error', () => { reqFailed = true; try { res.end() } catch { /* ignore */ } })
          ns.pipe(res)
          await new Promise((resolve) => {
            res.once('finish', resolve)
            res.once('close', resolve)
          })
          return
        }
        chatOnlyBases.add(target.entry.baseUrl)
        try { await nativeUp.body?.cancel?.() } catch { /* ignore */ }
      }

      // 2) 通过 Responses ⇄ Chat Completions 适配层转发至 /chat/completions
      const upstreamStream = target.entry.forceStream ? true : wantStream
      const chatPayload = normalizeChatPayload(responsesToChatRequest(payload, target.upstreamModel, {
        forceStream: target.entry.forceStream,
        includeReasoningEffort: !noReasoningEffortBases.has(target.entry.baseUrl),
        reasoningEffortMap: snap.codexReasoningMap || null,
      }), target.entry, target.upstreamModel, target.model)
      if (upstreamStream && target.entry.signKind !== 'huawei' && !noStreamOptionsBases.has(target.entry.baseUrl)) {
        chatPayload.stream_options = { include_usage: true }
      }
      const chatUrl = `${target.entry.baseUrl}/chat/completions`
      const sendChat = (pObj) => fetchWithHuaweiRetry({
        entry: target.entry,
        url: chatUrl,
        body: JSON.stringify(pObj),
        upstreamStream,
        signal: guard.signal,
        touch: guard.touch,
        peekSse: wantStream,
      })
      if (chatPayload.reasoning_effort) {
        res.setHeader('X-Dmp-Reasoning-Effort', chatPayload.reasoning_effort)
      }
      let sent = await sendChat(chatPayload)
      let up = sent.up
      let ctype = sent.ctype
      for (let retryIdx = 0; retryIdx < 2; retryIdx++) {
        if (sent.exhaustedConcurrency || sent.sseError || up.ok || up.status !== 400) break
        const errText = sent.errText !== null ? sent.errText : await up.text().catch(() => '')
        const canDropStreamOpt = chatPayload.stream_options !== undefined && /stream_options|include_usage|unknown|unsupported|unrecognized|extra.?field|invalid.?param/i.test(errText)
        const canDropReasoning = Boolean(chatPayload.reasoning_effort && /reasoning|unknown|unsupported|unrecognized|extra.?field|invalid.?param/i.test(errText))
        let changed = false
        if (canDropStreamOpt && /stream_options|include_usage/i.test(errText)) {
          noStreamOptionsBases.add(target.entry.baseUrl)
          delete chatPayload.stream_options
          changed = true
        } else if (canDropReasoning && /reasoning/i.test(errText)) {
          noReasoningEffortBases.add(target.entry.baseUrl)
          delete chatPayload.reasoning_effort
          res.removeHeader('X-Dmp-Reasoning-Effort')
          changed = true
        } else if (canDropStreamOpt) {
          noStreamOptionsBases.add(target.entry.baseUrl)
          delete chatPayload.stream_options
          changed = true
        } else if (canDropReasoning) {
          noReasoningEffortBases.add(target.entry.baseUrl)
          delete chatPayload.reasoning_effort
          res.removeHeader('X-Dmp-Reasoning-Effort')
          changed = true
        }
        if (!changed) {
          sent = { ...sent, errText }
          break
        }
        sent = await sendChat(chatPayload)
        up = sent.up
        ctype = sent.ctype
      }
      if (sent.exhaustedConcurrency) {
        reqFailed = true
        return writeJson(res, 429, formatHuaweiConcurrency429(sent.errText))
      }
      if (sent.sseError) {
        reqFailed = true
        return writeJson(res, sent.sseError.status, { error: { code: sent.sseError.code, message: sent.sseError.message, type: 'upstream_error' } })
      }
      if (!up.ok) {
        reqFailed = true
        const errText = sent.errText !== null ? sent.errText : await up.text().catch(() => '')
        res.writeHead(up.status, { 'Content-Type': ctype, 'Cache-Control': 'no-store' })
        res.end(errText)
        return
      }
      if (!wantStream) {
        if (/text\/event-stream/i.test(ctype)) {
          const sseText = await up.text()
          const respJson = aggregateChatSseToResponsesJson(sseText, target.upstreamModel)
          tap.observeObject(respJson)
          return writeJson(res, 200, respJson)
        }
        const chatJson = await up.json()
        tap.observeObject(chatJson)
        return writeJson(res, 200, chatToResponsesJson(chatJson, target.upstreamModel))
      }
      // 调用方要求流式 Responses SSE
      const translator = createResponsesSseTranslator(target.upstreamModel)
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      if (!/text\/event-stream/i.test(ctype) || !up.body) {
        const chatJson = await up.json().catch(() => ({}))
        tap.observeObject(chatJson)
        const c0 = chatJson?.choices?.[0]?.message || {}
        for (const f of translator.pushChunk({ model: chatJson?.model || target.upstreamModel, usage: chatJson?.usage, choices: [{ delta: c0 }] })) res.write(f)
        for (const f of translator.finish()) res.write(f)
        res.end()
        return
      }
      const reader = sent.reader || up.body.getReader()
      activeReader = reader
      streamDone = !!sent.readerDone
      guard.onAbort(() => { try { reader.cancel().catch(() => {}) } catch { /* ignore */ } })
      const dec = new TextDecoder()
      let buf = ''
      const flushLine = (line) => {
        const t = line.trim()
        if (!t.startsWith('data:')) return
        const data = t.slice(5).trim()
        if (!data || data === '[DONE]') return
        try {
          const chunk = JSON.parse(data)
          if (chunk?.usage) tap.observeObject(chunk)
          for (const f of translator.pushChunk(chunk)) res.write(f)
        } catch { /* skip partial chunk */ }
      }
      if (sent.firstChunk) {
        buf += dec.decode(sent.firstChunk, { stream: true })
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() || ''
        for (const line of lines) flushLine(line)
      }
      while (!streamDone) {
        if (guard.signal.aborted || res.writableEnded) break
        const { value, done } = await reader.read()
        if (done) { streamDone = true; break }
        guard.touch()
        buf += dec.decode(value, { stream: true })
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() || ''
        for (const line of lines) flushLine(line)
      }
      if (!guard.signal.aborted && !res.writableEnded) {
        buf += dec.decode()
        if (buf.trim()) flushLine(buf)
        for (const f of translator.finish()) res.write(f)
        res.end()
      }
    } catch (e) {
      reqFailed = true
      if (!res.headersSent) {
        const msg = e?.name === 'AbortError' ? 'Upstream request aborted or timed out' : String(e?.message || e)
        writeJson(res, 502, { error: { message: msg, type: 'upstream_error' } })
      } else {
        try { res.end() } catch { /* ignore */ }
      }
    } finally {
      if (activeReader && !streamDone) {
        try { activeReader.cancel().catch(() => {}) } catch { /* ignore */ }
      }
      if (activeStream && !activeStream.destroyed) {
        try { activeStream.destroy() } catch { /* ignore */ }
      }
      recordCall({ entry: target.entry, modelAlias, tap, startedAt, failed: reqFailed, via: resolveCallVia(req, 'gateway-responses') })
      releaseSlot()
      guard.dispose()
    }
  }

  async function requestHandler (req, res) {
    let pathname = '/'
    try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname } catch { pathname = '/' }
    const snap = loadGatewaySnapshot(modelHome, dshHome, accounts, snapshotOpts)
    if (req.method === 'GET' && (pathname === '/health' || pathname === '/')) {
      const modelsCount = snap.entries.reduce((n, e) => n + e.models.length, 0)
      return writeJson(res, 200, { ok: true, service: 'dsh-model-providers-gateway', providers: snap.entries.length, models: modelsCount })
    }
    if (!checkAuth(req, snap)) {
      return writeJson(res, 401, { error: { message: 'Invalid local gateway token', type: 'authentication_error' } })
    }
    if (req.method === 'GET' && pathname === '/v1/models') {
      if (snap._modelsResponseJson) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(snap._modelsResponseJson)
        return
      }
      const data = []
      const seen = new Set()
      for (const e of snap.entries) {
        for (const m of e.models) {
          if (seen.has(m.alias)) continue
          seen.add(m.alias)
          data.push({ id: m.alias, object: 'model', owned_by: e.name })
        }
      }
      return writeJson(res, 200, { object: 'list', data })
    }
    if (req.method === 'POST' && pathname === '/v1/chat/completions') {
      return handleProxy(req, res, '/chat/completions', snap)
    }
    if (req.method === 'POST' && pathname === '/v1/messages') {
      return handleAnthropicMessages(req, res, snap)
    }
    if (req.method === 'POST' && pathname === '/v1/responses') {
      return handleResponses(req, res, snap)
    }
    return writeJson(res, 404, { error: { message: `Unsupported route: ${req.method} ${pathname}`, type: 'not_found_error' } })
  }

  function status () {
    const snap = loadGatewaySnapshot(modelHome, dshHome, accounts, snapshotOpts)
    const port = listeningPort || portOverride || snap.port || 9934
    const modelsCount = snap.entries.reduce((n, e) => n + e.models.length, 0)
    return {
      running: !!server?.listening,
      external,
      port,
      baseURL: `http://127.0.0.1:${port}/v1`,
      providers: snap.entries.length,
      models: modelsCount,
      providerNames: snap.entries.map((e) => e.name),
      ...(lastError ? { error: lastError } : {}),
    }
  }

  async function listen () {
    if (server) return status()
    external = false
    lastError = ''
    try {
      activeKey = await ensureGatewayKey(modelHome, { applyEnv })
    } catch (e) {
      lastError = String(e?.message || e)
      return status()
    }
    const snap = loadGatewaySnapshot(modelHome, dshHome, accounts, snapshotOpts)
    const port = Number.isInteger(portOverride) && portOverride >= 0 ? portOverride : snap.port
    const srv = createServer((req, res) => {
      void requestHandler(req, res).catch(() => {
        if (!res.headersSent) writeJson(res, 500, { error: { message: 'Local gateway error' } })
        else res.destroy()
      })
    })
    srv.on('connection', (sock) => {
      sockets.add(sock)
      sock.once('close', () => sockets.delete(sock))
    })
    return new Promise((resolve) => {
      const onErr = (err) => {
        if (err && err.code === 'EADDRINUSE') {
          external = true
          lastError = ''
        } else {
          lastError = String(err?.message || err)
        }
        resolve(status())
      }
      srv.once('error', onErr)
      srv.listen(port, '127.0.0.1', () => {
        srv.off('error', onErr)
        server = srv
        const addr = srv.address()
        listeningPort = (addr && typeof addr === 'object') ? addr.port : port
        resolve(status())
      })
    })
  }

  function start () {
    if (!starting) starting = listen().finally(() => { starting = null })
    return starting
  }

  async function stop () {
    if (starting) await starting.catch(() => {})
    await accounts.stop()
    if (usageRecorder) await usageRecorder.dispose().catch(() => {})
    if (!server) return status()
    const srv = server
    server = null
    listeningPort = 0
    for (const sock of sockets) {
      try { sock.destroy() } catch { /* ignore */ }
    }
    sockets.clear()
    await new Promise((resolve) => {
      srv.close(() => resolve())
      setTimeout(resolve, 1000).unref?.()
    })
    return status()
  }

  return {
    start,
    stop,
    status,
    accounts,
    setVisionBridge: (vb) => { visionBridge = vb || null },
    setTokenSaver: (ts) => { tokenSaver = ts || null },
    getPendingUsageRecs: () => (usageRecorder ? usageRecorder.getPendingRecs() : []),
    flushUsage: () => (usageRecorder ? usageRecorder.flush() : Promise.resolve()),
    getTraces: (opts) => requestTracer.list(opts),
    clearTraces: () => requestTracer.clear(),
    smartRouter,
  }
}
