// control.js — 模型提供商独立控制核心（纯本地读写数据文件）
import { readFile, writeFile, copyFile, readdir, mkdir, rename, unlink, rm, stat } from 'node:fs/promises'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { createConnection } from 'node:net'
import { PROVIDER_CATALOG, MANUAL_CHECKIN_PRESETS } from './catalog-data.js'
import { parseYaml, replaceYamlBlock, stringifyYaml } from './yaml-lite.js'
import { applyCompat, adoptOwnership, engineInfo, readEngine, writeEngineAtomic } from './engine-config.js'
import { withFileLock, readJsonSafe, writeBatchAtomic, writeFileAtomic } from './store.js'
import { buildPlan, pickRecommended, adviceFor } from './connect-strategy.js'
import { createChannelAccess } from '../channels.js'
import { startEngineLogin, submitEngineLogin, supportsEngineLogin, refreshEngineAuthFile, inspectEngineAuthFiles, ENGINE_REFRESH_PROVIDERS } from './engine-login.js'
import { openChannelApp, appForChannel, channelForId } from './open-app.js'
import { startBrowserLogin, captureBrowserLogin, closeBrowserLogin } from './web-login-auto.js'
import { buildOverview, queryUsage, creditLines, readDailyUsage, readAccountName, baseChannelProviderId, normalizeUsageProvider } from './insights.js'
import { guardOutboundUrl, hostOfUrl } from './net-guard.js'
import { ledgerUsage } from './usage-ledger.js'
import { syncToDsh, unsyncFromDsh, providersFromEngine, enginePortFromText } from './dsh-sync.js'
import { channelExtraProviders, ensureGatewayKey, invalidateGatewaySnapshotCache, loadGatewaySnapshot, makeChannelModelPicker, maskGatewayKey, resolveEffectiveContext } from './local-gateway.js'
import { formatManagedKeysList, handleGatewayKeyRoutes, hashGatewayKey, normalizeKeyRecord, resolveInternalGatewayKey } from './gateway-keys.js'
import { refreshProviderSnapshot } from './providers/refresh.js'
import { openTraeCdp, traeCdpStatus, listTraeModels, selectTraeModel } from './providers/trae-cdp.js'
import { handleDoubaoCdpRoutes } from './routes/doubao-cdp-routes.js'
import { resolveRaccoonDesktopAuthPath, getRaccoonLoopbackLogin } from './providers/xiaohuanxiong.js'
import {
  startCopilotDeviceLogin,
  pollCopilotDeviceLogin,
  exchangeCopilotToken,
  fetchCopilotModels,
  readCopilotCredentials,
  COPILOT_FALLBACK_MODELS,
} from './providers/copilot.js'
import { readComateCredentials } from './providers/comate.js'
import { readKiroCredentials, fetchKiroModels, KIRO_DEFAULT_MODELS } from './providers/kiro.js'
import { providerHealth, isCatalogFresh, MODEL_CATALOG_TTL_MS } from './providers/resilience.js'
import { createChannelBatchLoader } from './channel-batch.js'
import { handleCheckinRoutes } from './routes/checkin-routes.js'
import { handleOpsRoutes } from './routes/ops-routes.js'
import { handleAdvancedRoutes } from './routes/advanced-routes.js'
import { handleV126Routes } from './routes/v126-routes.js'
import { sharedEventBus } from './event-bus.js'
import { createCredentialWatcher } from './account-pool.js'
import { accountOwner, createAccountRoutes, isAccountProvider } from './account-routes.js'
import { accountError } from './account-auth.js'
import { accountPrompt } from './account-chat.js'
import { readCodexStatus, syncToCodex, unsyncFromCodex, checkNoProxyStatus, detectWindowsSystemProxy, readUserNoProxy, ensureUserNoProxy, readCodexModelSlots, normalizeCodexModelMap, CODEX_REASONING_LEVELS, DEFAULT_CODEX_REASONING_MAP, normalizeCodexReasoningMap } from './codex-sync.js'
import { createOrchestrator } from './orchestrator.js'
import { createVisionBridge } from './vision-bridge.js'
import { createWebBridge } from './web-bridge.js'
import { createTokenSaver } from './token-saver.js'

const DAY_MS = 86400000
const HOUR_MS = 3600000
const CATALOG_META_MAP = new Map(PROVIDER_CATALOG.map((s) => [s.id, s]))
const BACKEND_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || ''
  } catch {
    return ''
  }
})()
const FREE_SMALL_SILICONFLOW = new Set([
  'Qwen/Qwen3-8B',
  'Qwen/Qwen3.5-4B',
  'Qwen/Qwen2.5-7B-Instruct',
  'THUDM/GLM-Z1-9B-0414',
  'THUDM/GLM-4-9B-0414',
])
const DEFAULT_LOCAL_BASE = {
  ollama: 'http://127.0.0.1:11434/v1',
  lmstudio: 'http://127.0.0.1:1234/v1',
}
const OPENCODE_BASE = 'https://opencode.ai/zen/v1'
// 仅列明确提供 OpenAI 兼容 /chat/completions + /models 的订阅端点；
// claude/antigravity/devin/meta 为原生协议（Anthropic Messages / Gemini 等），绝不强写进 openai-compatibility。
const ENGINE_BASE_URLS = {
  codex: 'https://api.openai.com/v1',
  kimi: 'https://api.kimi.com/coding/v1',
  xai: 'https://api.x.ai/v1',
}
const NON_OPENAI_COMPAT_ENGINE = new Set(['claude', 'antigravity', 'devin', 'meta'])
const CHANNEL_SLOT_ID_RE = /^channel-(?:slot-[12]|[a-z0-9-]+)$/i

export class ControlError extends Error {
  constructor(status, code, message, hint) {
    super(message)
    this.status = status
    this.code = code
    this.hint = hint
  }
}

function ok(body, status = 200) {
  return { status, body }
}

function fail(status, code, message, hint) {
  return { status, body: { error: { code, message, ...(hint ? { hint } : {}) } } }
}

function maskSecret(secret) {
  if (typeof secret !== 'string' || secret.length === 0) return ''
  if (secret.length <= 11) return secret.slice(0, 2) + '…' + secret.slice(-2)
  return `${secret.slice(0, 5)}…${secret.slice(-5)}`
}

function validHttpBase(s) {
  if (typeof s !== 'string') return false
  try {
    const u = new URL(s.trim())
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

/** 仅允许 https 且主机为指定官方域或其子域（用于秒悟 / 千问办公的地址覆盖字段） */
function isHttpsOfficialHost(s, domain) {
  try {
    const u = new URL(String(s || '').trim())
    if (u.protocol !== 'https:') return false
    if (u.username || u.password) return false
    const h = u.hostname.toLowerCase()
    return h === domain || h.endsWith('.' + domain)
  } catch {
    return false
  }
}

function normalizeRawModelId(sourceId, rawId) {
  const s = String(rawId)
  return s.startsWith(sourceId + '/') ? s.slice(sourceId.length + 1) : s
}

async function fetchJsonWithTimeout(url, opts = {}, timeoutMs = 12000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const resp = await fetch(url, { ...opts, redirect: 'error', signal: ctrl.signal })
    const text = await resp.text()
    let data = null
    try { data = JSON.parse(text) } catch { data = text }
    return { ok: resp.ok, status: resp.status, data }
  } finally {
    clearTimeout(timer)
  }
}

function aggregateWindow(records, sinceMs, now) {
  const rows = records.filter((r) => Number(r.t) >= sinceMs)
  const count = rows.length
  if (!count) {
    return {
      requests: 0,
      failures: 0,
      successRate: 1,
      avgLatencyMs: 0,
      tokensPerSec: 0,
      lastUsedAt: null,
      lastFailureAt: null,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheHitRate: 0,
    }
  }
  const failures = rows.filter((r) => r.f).length
  const sumLat = rows.reduce((a, r) => a + (Number(r.l) || 0), 0)
  const outTok = rows.reduce((a, r) => a + (Number(r.o) || 0), 0)
  const inTok = rows.reduce((a, r) => a + (Number(r.i) || 0), 0)
  const cacheTok = rows.reduce((a, r) => a + (Number(r.c) || 0), 0)
  const lastRow = rows.reduce((a, b) => (b.t > a.t ? b : a), rows[0])
  const failRows = rows.filter((r) => r.f)
  const lastFail = failRows.length ? failRows.reduce((a, b) => (b.t > a.t ? b : a), failRows[0]) : null
  const secs = Math.max(sumLat / 1000, 0.001)
  return {
    requests: count,
    failures,
    successRate: (count - failures) / count,
    avgLatencyMs: Math.round(sumLat / count),
    tokensPerSec: Math.round((outTok / secs) * 10) / 10,
    lastUsedAt: new Date(Number(lastRow.t)).toISOString(),
    lastFailureAt: lastFail ? new Date(Number(lastFail.t)).toISOString() : null,
    inputTokens: inTok,
    outputTokens: outTok,
    cachedTokens: cacheTok,
    cacheHitRate: inTok ? Math.round((cacheTok / inTok) * 1000) / 1000 : 0,
  }
}

function statsBucket(recs, now) {
  return {
    h1: aggregateWindow(recs, now - HOUR_MS, now),
    d1: aggregateWindow(recs, now - DAY_MS, now),
  }
}


// 主备方式标签（前端与接口共用语义）
const AUTH_METHOD_LABELS = {
  key: 'API Key 直连',
  apikey: '兼容接口 / 备用账号 Key',
  oauth: 'OAuth 网页授权',
  token: '访问令牌',
  vault: '本机客户端会话',
  local: '本地服务免密',
  remote: '远程兼容服务',
  local_token: '本机登录凭据',
  manual_token: '手动 Access Token',
  local_file: '本机凭据文件',
  manual_aks: '手动 AK / SK（临时密钥可附 Token）',
  local_pat: '本机登录令牌（PAT）',
  manual_pat: '手动登录令牌（PAT）',
  local_cookie: '本机会话 Cookie',
  manual_cookie: '手动粘贴 Cookie',
  scan_cookie: '本机扫描 Cookie',
  slot1: '令牌槽位 1',
  slot2: '令牌槽位 2',
  local_cli: '本机 CLI 会话',
  local_app: '本机应用会话',
}

function authMethodLabel (method, kind = '') {
  if (method === 'apikey' && kind === 'engine') return 'API Key / 兼容接口'
  return AUTH_METHOD_LABELS[method] || method
}

function sourcePrimaryMethods (meta) {
  if (meta.kind === 'engine') return [{ method: 'oauth', label: 'OAuth 网页授权' }, { method: 'apikey', label: 'API Key / 兼容接口' }]
  if (meta.kind === 'workbuddy') return [{ method: 'vault', label: '本机客户端会话' }, { method: 'token', label: '手动访问令牌' }]
  if (meta.kind === 'local') return [{ method: 'local', label: '本地服务免密' }, { method: 'remote', label: '远程兼容服务' }]
  return [{ method: 'key', label: 'API Key 直连' }, { method: 'apikey', label: '官方接口 / 自定义 Key' }]
}

function sourceSecondaryMethods (meta) {
  if (meta.kind === 'engine') return [{ method: 'apikey', label: 'API Key / 兼容接口' }, { method: 'oauth', label: 'OAuth 网页授权（独立槽位）' }]
  if (meta.kind === 'workbuddy') return [{ method: 'token', label: '访问令牌' }]
  if (meta.kind === 'local') return [{ method: 'local', label: '本地服务免密' }, { method: 'remote', label: '远程兼容服务' }, { method: 'apikey', label: '带 Key 兼容接口' }]
  return [{ method: 'apikey', label: '备用账号 Key / 兼容接口' }, { method: 'token', label: '访问令牌' }]
}

function defaultPrimaryMethod (kind) {
  return kind === 'engine' ? 'oauth' : kind === 'workbuddy' ? 'vault' : kind === 'local' ? 'local' : 'key'
}

function defaultSecondaryMethod (kind) {
  return kind === 'local' ? 'remote' : kind === 'workbuddy' ? 'token' : 'apikey'
}

const CHANNEL_AUTH_META = {
  trae: {
    label: 'Trae',
    methods: [{ method: 'local_token', label: '本机 Trae 登录凭据' }, { method: 'manual_token', label: '手动 Access Token' }],
    defaultPrimary: 'local_token', defaultSecondary: 'manual_token',
    required: { manual_token: ['accessToken'] },
  },
  workbuddy: {
    label: 'WorkBuddy',
    methods: [{ method: 'local_file', label: '本机 WorkBuddy 凭据' }, { method: 'manual_token', label: '手动令牌' }],
    defaultPrimary: 'local_file', defaultSecondary: 'manual_token',
    required: { manual_token: ['token'] },
  },
  codearts: {
    label: '码道',
    methods: [{ method: 'local_file', label: '本机码道凭据文件' }, { method: 'manual_aks', label: '手动 AK / SK / Token' }],
    defaultPrimary: 'local_file', defaultSecondary: 'manual_aks',
    required: { manual_aks: ['accessKeyId', 'secretAccessKey'] },
  },
  qoder: {
    label: 'Qoder',
    methods: [{ method: 'local_pat', label: '本机登录令牌（PAT）' }, { method: 'manual_pat', label: '手动登录令牌（PAT）' }],
    defaultPrimary: 'local_pat', defaultSecondary: 'manual_pat',
    required: { manual_pat: ['pat'] },
  },
  officeace: {
    label: '果办',
    methods: [{ method: 'local_cookie', label: '本机会话 Cookie' }, { method: 'manual_cookie', label: '手动粘贴 Cookie' }],
    defaultPrimary: 'local_cookie', defaultSecondary: 'manual_cookie',
    required: { manual_cookie: ['cookie'] },
  },
  doubao: {
    label: '豆包',
    methods: [{ method: 'scan_cookie', label: '本机扫描 Cookie 登录' }, { method: 'manual_cookie', label: '手动粘贴 Cookie' }],
    defaultPrimary: 'scan_cookie', defaultSecondary: 'manual_cookie',
    required: { manual_cookie: ['cookie'] },
  },
  xiaohuanxiong: {
    label: '商汤小浣熊',
    methods: [
      { method: 'local_app', label: '本机小浣熊桌面端会话' },
      { method: 'web_loopback', label: '网页授权登录（免 DevTools）' },
      { method: 'slot1', label: '令牌槽位 1' },
      { method: 'slot2', label: '令牌槽位 2' },
    ],
    defaultPrimary: 'local_app', defaultSecondary: 'slot2',
    required: { slot1: ['token'], slot2: ['token'], web_loopback: ['token'] },
  },
  meoo: {
    label: '秒悟',
    methods: [{ method: 'local_cli', label: '本机 CLI 会话' }, { method: 'manual_token', label: '手动 Access Token' }],
    defaultPrimary: 'local_cli', defaultSecondary: 'manual_token',
    required: { manual_token: ['token'] },
  },
  qwenwork: {
    label: '千问办公',
    methods: [{ method: 'local_app', label: '本机应用会话' }, { method: 'manual_token', label: '手动 Token' }],
    defaultPrimary: 'local_app', defaultSecondary: 'manual_token',
    required: { manual_token: ['token'] },
  },
  lobsterai: {
    label: '网易有道龙虾',
    methods: [{ method: 'local_app', label: '本机龙虾桌面端会话' }, { method: 'manual_token', label: '手动 Access / Refresh Token' }],
    defaultPrimary: 'local_app', defaultSecondary: 'manual_token',
    required: { manual_token: ['token'] },
  },
}

function isAutoChannelMethod (method) {
  return typeof method === 'string' && (method.startsWith('local_') || method === 'scan_cookie')
}

export function createLocalControl(options = {}) {
  const modelHome = options.modelHome
  const dshHome = options.dshHome
  const localGateway = options.localGateway || null
  const accounts = localGateway?.accounts || createAccountRoutes({ modelHome })
  const buildGatewayModelsList = async ({ snapPre = null, cfgPre = null, extraFields = null } = {}) => {
    const snap = snapPre || loadGatewaySnapshot(modelHome, dshHome, accounts)
    const [cfgDoc, freePoolDoc, apikeyModelsDoc] = await Promise.all([
      cfgPre ? Promise.resolve(cfgPre) : readJsonSafe(fp('config.json'), {}),
      readJsonSafe(fp('free-pool.json'), {}),
      readJsonSafe(fp('apikey-models.json'), {}),
    ])
    const paidData = { config: cfgDoc || {}, freePool: freePoolDoc || {}, apikeyModels: apikeyModelsDoc || {} }
    const hasWbGlobal = snap.entries.some((x) => x.name === 'workbuddy-global')
    const models = []
    const seen = new Set()
    for (const e of snap.entries) {
      const chMeta = CHANNELS_META_MAP.get(e.name)
      const catMeta = CATALOG_META_MAP.get(e.name)
      const isChannel = Boolean(chMeta || e.name === 'workbuddy' || e.name === 'workbuddy-global' || e.name === 'trae-global' || e.name === 'qoder-global' || isAccountProvider(e.name))
      const providerKind = isChannel ? 'channel' : 'apikey'
      const providerLabel = e.name === 'workbuddy-global'
        ? 'WorkBuddy 国际站'
        : (e.name === 'workbuddy'
          ? (hasWbGlobal ? 'WorkBuddy 国内站' : 'WorkBuddy')
          : (chMeta?.label || catMeta?.label || e.label || e.name))
      for (const m of e.models) {
        if (seen.has(m.alias)) continue
        seen.add(m.alias)
        let billingDisplay = ''
        if (!m.creditDisplay && !(m.creditMultiplier > 0)) {
          if (providerKind === 'apikey') {
            const pi = modelPaidInfo(e.name, m.raw, paidData)
            billingDisplay = !pi.paid ? '免费' : (pi.giftFirst ? '按量/赠额' : '按量计费')
          } else {
            billingDisplay = '未标倍率'
          }
        }
        models.push({
          id: m.alias,
          label: m.displayName || m.alias,
          provider: e.name,
          providerLabel,
          providerKind,
          ...(extraFields ? extraFields(m) : {}),
          ...(m.creditDisplay ? { creditDisplay: m.creditDisplay } : {}),
          ...(m.creditMultiplier > 0 ? { creditMultiplier: m.creditMultiplier } : {}),
          ...(billingDisplay ? { billingDisplay } : {}),
          ...(m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
        })
      }
    }
    return models
  }
  const buildOrchestratorFallback = async () => ({ models: await buildGatewayModelsList() })
  const orchestrator = options.orchestrator || createOrchestrator({
    modelHome,
    dshHome,
    getFallbackModels: buildOrchestratorFallback,
  })
  const getGatewayTarget = async () => {
    if (!localGateway) return null
    const cur = localGateway.status()
    const st = cur?.running ? cur : await localGateway.start().catch(() => cur)
    if (!st?.running && !st?.external) return null
    const apiKey = await ensureGatewayKey(modelHome, { applyEnv: false }).catch(() => '')
    if (!apiKey) return null
    return { baseURL: st.baseURL || `http://127.0.0.1:${st.port || 9934}/v1`, apiKey }
  }
  const visionBridge = options.visionBridge || createVisionBridge({
    modelHome,
    getGatewayTarget,
    readSecrets: () => readJsonSafe(fp('secrets.json'), {}),
  })
  const webBridge = options.webBridge || createWebBridge({
    modelHome,
    getGatewayTarget,
    readSecrets: () => readJsonSafe(fp('secrets.json'), {}),
  })
  const tokenSaver = options.tokenSaver || createTokenSaver({
    modelHome,
    dshHome,
    getGatewayTarget,
    getOrchestratorContext: (sid) => orchestrator.getRoutingContext?.(sid) || null,
    getOrchestratorSummary: () => orchestrator.getAllActiveRoutes?.() || null,
  })
  try { localGateway?.setVisionBridge?.(visionBridge) } catch { /* ignore */ }
  try { localGateway?.setTokenSaver?.(tokenSaver) } catch { /* ignore */ }
  async function buildVisionModelsCatalog () {
    const models = await buildGatewayModelsList({
      extraFields: (m) => ({ model: m.alias, name: m.displayName || m.alias, multimodal: Boolean(m.multimodal) }),
    })
    models.sort((a, b) => {
      if (a.multimodal !== b.multimodal) return a.multimodal ? -1 : 1
      const ra = a.creditMultiplier > 0 ? a.creditMultiplier : (a.billingDisplay === '免费' ? 0 : 999)
      const rb = b.creditMultiplier > 0 ? b.creditMultiplier : (b.billingDisplay === '免费' ? 0 : 999)
      return ra - rb || String(a.providerLabel || '').localeCompare(String(b.providerLabel || ''), 'zh') || String(a.name || '').localeCompare(String(b.name || ''))
    })
    return { models }
  }
  const gatewayConflict = () => fail(409, 'account_gateway_unavailable', '账号对话需要内置网关。请检查本机端口是否被占用，释放端口后重新同步。')
  function dshTarget (gateway, extraProviders, metaOpts = {}) {
    // Only this process knows how to dispatch account aliases. Never advertise them on a foreign port.
    return {
      dshHome, profileDir: options.profileDir,
      gatewayPort: gateway?.running ? gateway.port : undefined,
      extraProviders: gateway?.running ? extraProviders : extraProviders.filter(p => !isAccountProvider(p.id)),
      bridgeImages: Boolean(visionBridge?.shouldExposeImageToDsh?.()),
      ...(metaOpts.modelContextMap ? { modelContextMap: metaOpts.modelContextMap } : {}),
      ...(metaOpts.modelMetaDoc ? { modelMetaDoc: metaOpts.modelMetaDoc } : {}),
      ...(metaOpts.healthMaxTokens ? { healthMaxTokens: metaOpts.healthMaxTokens } : {}),
    }
  }
  async function syncDshIfEnabled ({ forceRefresh = true, configOverride = null, apikeyModelsOverride = null, healthMaxTokensOverride = null } = {}) {
    await visionBridge.ensureLoaded().catch(() => {})
    const cfg = configOverride || (await readJsonSafe(fp('config.json'), {})) || {}
    if (cfg.autoSyncDsh !== true) return { ok: true, skipped: true }
    if (forceRefresh !== false) {
      await refreshDirectProviders({ force: true }).catch(() => {})
    } else {
      await refreshDirectProviders({ force: false }).catch(() => {})
    }
    const enginePath = fp('engine.yaml')
    const freshEngine = existsSync(enginePath) ? await readEngine(enginePath).catch(() => '') : ''
    const extraProviders = channelExtraProviders(modelHome, dshHome, accounts)
    if (!freshEngine && !extraProviders.length) return { ok: true, skipped: true }
    const bgNow = localGateway ? localGateway.status() : null
    const bg = localGateway
      ? (bgNow?.running ? bgNow : await localGateway.start().catch(() => localGateway.status()))
      : null
    const [modelMetaDoc, healthDoc] = await Promise.all([
      readCombinedMetaDoc(apikeyModelsOverride || undefined),
      healthMaxTokensOverride ? Promise.resolve({ maxTokens: healthMaxTokensOverride }) : readJsonSafe(fp('model-health.json'), {}),
    ])
    return await syncToDsh({
      ...dshTarget(bg, extraProviders, {
        modelContextMap: cfg.dshModelContext || {},
        modelMetaDoc,
        healthMaxTokens: healthDoc?.maxTokens || {},
      }),
      engineText: freshEngine || '',
      apply: true,
      reconcile: true,
    }).catch(() => null)
  }
  async function readCombinedMetaDoc (apikeyModelsOpt = null) {
    const [akDoc, chDoc] = await Promise.all([
      apikeyModelsOpt ? Promise.resolve(apikeyModelsOpt) : readJsonSafe(fp('apikey-models.json'), {}),
      readJsonSafe(fp('channel-models-meta.json'), {}),
    ])
    return { ...(akDoc && typeof akDoc === 'object' ? akDoc : {}), ...(chDoc && typeof chDoc === 'object' ? chDoc : {}) }
  }
  function sanitizeModelMetaItem (sid, m) {
    if (!m || typeof m !== 'object') return null
    const rawId = normalizeRawModelId(sid, String(m.id || m.name || '').trim())
    if (!rawId) return null
    const out = { id: rawId }
    const ctx = Number(m.contextWindow || m.context || m.context_length || m['context-length'] || 0)
    if (Number.isFinite(ctx) && ctx > 0) out.contextWindow = Math.floor(ctx)
    const maxOut = Number(m.maxOutputTokens || m.max_output_tokens || 0)
    if (Number.isFinite(maxOut) && maxOut > 0) out.maxOutputTokens = Math.floor(maxOut)
    const rawMult = m.creditMultiplier !== undefined && m.creditMultiplier !== null && m.creditMultiplier !== ''
      ? m.creditMultiplier
      : m.multiplier
    const mult = rawMult !== undefined && rawMult !== null && rawMult !== '' ? Number(rawMult) : NaN
    if (Number.isFinite(mult) && mult >= 0) out.creditMultiplier = mult
    const disp = String(m.creditDisplay || '').trim()
    if (disp) out.creditDisplay = disp
    else if (Number.isFinite(mult) && mult >= 0) out.creditDisplay = `${mult}x`
    if (m.multimodal || m.vision) out.multimodal = true
    if (m.reasoning || m.thinking) out.reasoning = true
    if (m.name && typeof m.name === 'string') out.name = m.name.trim().slice(0, 120)
    return (out.contextWindow || out.maxOutputTokens || out.creditDisplay || out.creditMultiplier !== undefined || out.multimodal || out.reasoning) ? out : null
  }
  async function mergeChannelModelMeta (sid, list) {
    const id = String(sid || '').toLowerCase().trim()
    if (!id || !Array.isArray(list) || !list.length) return false
    const clean = list.map((m) => sanitizeModelMetaItem(id, m)).filter(Boolean)
    if (!clean.length) return false
    let changed = false
    await withFileLock(modelHome, async () => {
      const mFile = fp('channel-models-meta.json')
      const cur = (await readJsonSafe(mFile, {})) || {}
      const prevBucket = (cur[id] && typeof cur[id] === 'object' && !Array.isArray(cur[id])) ? cur[id] : {}
      const nextBucket = { ...prevBucket }
      for (const item of clean) {
        const key = item.id.toLowerCase()
        const merged = { ...(prevBucket[key] && typeof prevBucket[key] === 'object' ? prevBucket[key] : {}), ...item }
        if (JSON.stringify(prevBucket[key]) !== JSON.stringify(merged)) {
          nextBucket[key] = merged
          changed = true
        }
      }
      if (!changed) return
      cur[id] = nextBucket
      await writeBatchAtomic(modelHome, [[mFile, cur]])
    })
    return changed
  }
  const codexHome = options.codexHome || ''
  const codexProxyOps = options.codexProxyOps || null
  const bridgeOverride = options.bridge // 测试可传 {enabled:false}
  const CHANNELS_META = [
    { id: 'trae', label: 'Trae', stage: 'experimental', network: 'cn_direct', authKind: 'gateway', highlight: 'IDE/CLI多通道', pricing: { tier: 'unknown', zh: '对话使用 Trae CLI 登录，签到账号另行管理', en: 'Chat uses the Trae CLI login. Check-in is separate.' } },
    { id: 'codearts', label: 'CodeArts', stage: 'experimental', network: 'cn_direct', authKind: 'official_api', highlight: '华为云套餐积分', pricing: { tier: 'limited', zh: '华为云码道账号自带套餐额度', en: 'Includes Huawei Cloud CodeArts package credits' } },
    { id: 'qoder', label: 'Qoder', stage: 'experimental', network: 'cn_direct', authKind: 'gateway', highlight: '双区CLI/客户端', pricing: { tier: 'unknown', zh: '对话使用 Qoder CLI 登录，签到账号另行管理', en: 'Chat uses the Qoder CLI login. Check-in is separate.' } },
    { id: 'officeace', label: '果办 OfficeAce', stage: 'experimental', network: 'cn_direct', authKind: 'gateway', highlight: '客户端套餐积分', pricing: { tier: 'limited', zh: '登录果办客户端后读取套餐积分', en: 'Reads package credits from local OfficeAce session' } },
    { id: 'doubao', label: '豆包', stage: 'experimental', network: 'cn_direct', authKind: 'oauth', highlight: '官方OAuth+无头签到', pricing: { tier: 'unknown', zh: '豆包工作应用授权对话，个人积分归属待核对', en: 'Doubao Work OAuth chat. Personal credit usage unconfirmed.' } },
    { id: 'xiaohuanxiong', label: '商汤小浣熊', stage: 'experimental', network: 'cn_direct', authKind: 'gateway', highlight: '回环登录·429切号', pricing: { tier: 'free', zh: '支持直读本机桌面端 ~/.box-agent/config/auth.json、官方回环网页登录（免 DevTools）或手动令牌，标准 OpenAI 转发 + 429 多账号切换', en: 'Supports local desktop auth.json, loopback web login, or manual token with OpenAI forwarding and 429 multi-account failover' } },
    { id: 'meoo', label: '秒悟 Meoo', stage: 'experimental', network: 'cn_direct', authKind: 'gateway', highlight: 'CLI/项目密钥兼容', pricing: { tier: 'limited', zh: '本机 meoo CLI 或手动 Token 接入', en: 'Connect via local meoo CLI or manual token' } },
    { id: 'qwenwork', label: '千问办公', stage: 'experimental', network: 'cn_direct', authKind: 'oauth', highlight: '双区官方OAuth', pricing: { tier: 'unknown', zh: '对话需要千问办公应用和用户授权', en: 'Chat requires a QwenWork app and user grant.' } },
    { id: 'lobsterai', label: '网易有道龙虾', stage: 'experimental', network: 'cn_direct', authKind: 'unofficial', highlight: '每日登录积分·高风控', pricing: { tier: 'limited', zh: '本机 LobsterAI 桌面端 / 浏览器抓取 / 手动 Token 多方式接入，含每日登录奖励积分', en: 'Connect via local LobsterAI app, browser capture, or manual token' } },
  ]
  const CHANNELS_META_MAP = new Map(CHANNELS_META.map((c) => [c.id, c]))
  const CHANNEL_CHECKIN_IDS = new Set(['trae', 'workbuddy', 'codearts', 'qoder', 'officeace', 'doubao', 'lobsterai'])
  const CHANNEL_SSO_HOSTS = {
    trae: ['trae.cn', 'trae.ai'],
    workbuddy: ['workbuddy.cn', 'codebuddy.cn', 'workbuddy.ai', 'codebuddy.ai'],
    codearts: ['huaweicloud.com'],
    qoder: ['qoder.com', 'qoder.com.cn'],
    officeace: ['officeace.com', 'huaweicloud.com'],
    doubao: ['doubao.com'],
    xiaohuanxiong: ['xiaohuanxiong.com', 'sensetime.com'],
    meoo: ['meoo.com', 'aliyun.com'],
    qwenwork: ['qwenwork.cn', 'aliyun.com'],
    lobsterai: ['youdao.com', '163.com', '126.com', 'netease.com'],
  }
  const sessions = new Map()
  const pendingSecondaryOAuth = new Map()
  const liveCreditCache = new Map()
  const liveCreditInflight = new Map()
  let pendingCreditPersist = null
  const LIVE_CREDIT_TTL_MS = 60_000
  const LIVE_CREDIT_FAIL_TTL_MS = 15_000

  function pickFiniteNum (...vals) {
    for (const v of vals) {
      if (v === null || v === undefined || v === '') continue
      const n = Number(v)
      if (Number.isFinite(n)) return n
    }
    return null
  }
  function normCreditRegion (r) {
    const s = String(r || '').toLowerCase()
    return (s === 'ai' || s === 'global' || s === 'intl') ? 'global' : 'cn'
  }
  function parseExpiryIso (...vals) {
    for (const v of vals) {
      if (v === null || v === undefined || v === '') continue
      if (typeof v === 'number' && Number.isFinite(v) && v > 1e12) return new Date(v).toISOString()
      if (typeof v === 'string') {
        const t = Date.parse(v)
        if (Number.isFinite(t)) return new Date(t).toISOString()
      }
    }
    return null
  }
  const SAMPLE_INTERVAL_MS = 15 * 60_000
  const SAMPLE_RETENTION_MS = 72 * 3600_000
  const persistCreditEntries = (entries) => {
    if (!entries || !entries.length) return
    const run = withFileLock(modelHome, async () => {
      const now = Date.now()
      const snapPath = fp('credit-waste-snapshot.json')
      const snapDoc = (await readJsonSafe(snapPath, { version: 1, entries: {} })) || { version: 1, entries: {} }
      if (!snapDoc.entries || typeof snapDoc.entries !== 'object') snapDoc.entries = {}
      const sampPath = fp('credit-samples.json')
      const sampDoc = (await readJsonSafe(sampPath, { samples: {} })) || { samples: {} }
      if (!sampDoc.samples || typeof sampDoc.samples !== 'object') sampDoc.samples = {}
      let sampChanged = false
      for (const e of entries) {
        if (!e || !e.id) continue
        const amt = Number(e.amount)
        if (!Number.isFinite(amt)) continue
        snapDoc.entries[e.id] = e
        const list = Array.isArray(sampDoc.samples[e.id])
          ? sampDoc.samples[e.id].filter((x) => x && typeof x.t === 'number' && (now - x.t) <= SAMPLE_RETENTION_MS)
          : []
        const last = list[list.length - 1]
        if (!last || (now - last.t) >= SAMPLE_INTERVAL_MS || Math.abs(last.v - amt) >= 0.01) {
          list.push({ t: now, v: amt })
          if (list.length > 200) list.splice(0, list.length - 200)
          sampDoc.samples[e.id] = list
          sampChanged = true
        }
      }
      snapDoc.updatedAt = new Date(now).toISOString()
      const writes = [[snapPath, snapDoc]]
      if (sampChanged) writes.push([sampPath, sampDoc])
      await writeBatchAtomic(modelHome, writes, { keepBak: false })
    }).catch(() => {})
    pendingCreditPersist = run
    run.finally(() => { if (pendingCreditPersist === run) pendingCreditPersist = null })
    return run
  }
  function extractLiveChannelCredit (res, cid, region, providerId) {
    let node = null
    if (Array.isArray(res)) {
      const match = res.find((x) => x && normCreditRegion(x.region) === region) || res.find((x) => x && x.data) || null
      node = (match && match.data && typeof match.data === 'object') ? match.data : match
    } else if (res && Array.isArray(res.platforms)) {
      const match = res.platforms.find((x) => x && normCreditRegion(x.region) === region) || res.platforms[0] || null
      node = match
    } else if (res && res.regions && typeof res.regions === 'object') {
      node = res.regions[region] || res.regions[region === 'global' ? 'ai' : 'cn'] || res.regions.cn || res.regions.global || null
    } else if (res && typeof res === 'object') {
      node = res
    }
    if (!node || typeof node !== 'object') return { line: null, account: '' }
    const credits = node.credits && typeof node.credits === 'object' ? node.credits : null
    const totalObj = credits && credits.total && typeof credits.total === 'object' ? credits.total : null
    const accounts = Array.isArray(node.accounts) ? node.accounts : []
    const activeAcc = accounts.find((a) => a && a.primaryActive) || accounts.find((a) => a && a.selected) || accounts.find((a) => a && a.active) || accounts[0] || null
    const activeAmount = pickFiniteNum(
      credits && credits.remain,
      totalObj && totalObj.remain,
      credits && credits.available,
      credits && credits.balance,
      credits && credits.total,
      credits && credits.credits,
      activeAcc && activeAcc.remain,
      activeAcc && activeAcc.available,
      activeAcc && activeAcc.total,
      activeAcc && activeAcc.credits && activeAcc.credits.remain,
    )
    // 多账号明细与合计（仅合计有效且非负余额，单账号时与 activeAmount 一致）
    const accRows = accounts.map((a) => {
      if (!a || typeof a !== 'object') return null
      const val = pickFiniteNum(a.remain, a.available, a.total, a.credits && a.credits.remain)
      const nm = String(a.accountName || a.label || a.name || a.id || '').trim()
      return { name: nm || '账号', amount: val !== null && val >= 0 ? val : null, active: !!(a.primaryActive || a.selected || a.active), ...(a.error ? { error: String(a.error).slice(0, 80) } : {}) }
    }).filter(Boolean)
    const validAccVals = accRows.filter((a) => typeof a.amount === 'number' && !a.error)
    const totalAmount = validAccVals.length > 1
      ? Math.round(validAccVals.reduce((s, a) => s + a.amount, 0) * 100) / 100
      : activeAmount
    const expiring = pickFiniteNum(
      credits && credits.expiring,
      totalObj && totalObj.expiring,
      credits && credits.expiringSoon,
    )
    const rawPkgs = Array.isArray(credits?.packages) ? credits.packages : []
    const packages = rawPkgs.map((p) => {
      if (!p || typeof p !== 'object') return null
      const remain = pickFiniteNum(p.remain, p.remaining)
      const expMs = Number(p.expiresAtMs || 0) || (parseExpiryIso(p.expiry, p.expiresAt) ? Date.parse(parseExpiryIso(p.expiry, p.expiresAt)) : 0)
      if (remain === null || remain <= 0 || !expMs) return null
      return { name: String(p.packageName || p.name || '积分包'), remain, size: pickFiniteNum(p.size), monthly: !!p.monthly, expiresAtMs: expMs }
    }).filter(Boolean).sort((a, b) => a.expiresAtMs - b.expiresAtMs)
    const expiry = (packages.length ? new Date(packages[0].expiresAtMs).toISOString() : null) ||
      parseExpiryIso(credits?.periodEnd, credits?.expiresAt, credits?.expiry, node?.periodEnd, node?.expiresAt)
    const planName = String(credits?.planName || '').trim()
    const account = String(
      node.accountName ||
      (activeAcc && (activeAcc.accountName || activeAcc.label || activeAcc.name)) ||
      ''
    ).trim()
    const sourceId = providerId || (region === 'global' ? `${cid}-global` : cid)
    const nowIso = new Date().toISOString()
    return {
      line: totalAmount !== null ? {
        id: sourceId,
        sourceId,
        amount: totalAmount,
        remain: activeAmount !== null ? activeAmount : totalAmount,
        ...(expiring !== null && expiring > 0 ? { expiring } : {}),
        ...(expiry ? { expiry } : {}),
        ...(packages.length ? { packages } : {}),
        ...(accRows.length ? { accounts: accRows } : {}),
        ...(planName ? { planName } : {}),
        account,
        fetchedAt: nowIso,
        live: true,
      } : null,
      account,
    }
  }
  function cacheChannelCreditSnapshot (cid, res) {
    const id = String(cid || '').toLowerCase()
    if (!id || !res) return
    const now = Date.now()
    const regions = Array.isArray(res) ? ['cn', 'global'] : (res.regions ? Object.keys(res.regions) : ['cn'])
    const toPersist = []
    for (const reg of new Set(regions.map(normCreditRegion))) {
      const key = reg === 'global' ? `${id}-global` : id
      const extracted = extractLiveChannelCredit(res, id, reg, key)
      if (extracted.line || extracted.account) {
        liveCreditCache.set(`${id}:${reg}`, { ...extracted, ok: !!extracted.line, ts: now })
      }
      if (extracted.line) toPersist.push(extracted.line)
    }
    if (toPersist.length) {
      persistCreditEntries(toPersist)
      sharedEventBus.emit('credit', { provider: id })
    }
  }
  let copilotDeviceSession = null

  function isStrictLoopbackUrl (raw) {
    try {
      const u = new URL(String(raw || '').trim())
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
      const host = u.hostname.toLowerCase()
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
    } catch {
      return false
    }
  }

  function safeCopilotDeviceStatus () {
    if (!copilotDeviceSession) {
      return { phase: 'idle', running: false, userCode: '', verificationUri: '', expiresAt: 0, interval: 5, message: '', error: '' }
    }
    const s = copilotDeviceSession
    if (s.running && s.expiresAt && Date.now() >= s.expiresAt) {
      s.phase = 'expired'
      s.running = false
      s.deviceCode = ''
      s.message = '设备码已过期，请重新发起登录。'
    }
    return {
      phase: s.phase || 'idle',
      running: !!s.running,
      userCode: s.userCode || '',
      verificationUri: s.verificationUri || '',
      expiresAt: s.expiresAt || 0,
      interval: s.interval || 5,
      message: s.message || '',
      error: s.error || '',
    }
  }

  const fp = (...p) => join(modelHome, ...p)

  function mergedGatewayRecs (dataRecs) {
    const base = Array.isArray(dataRecs) ? dataRecs : []
    const live = typeof localGateway?.getPendingUsageRecs === 'function' ? localGateway.getPendingUsageRecs() : []
    if (!live.length) return base
    const tailSeen = new Set()
    const startIdx = Math.max(0, base.length - 200)
    for (let i = startIdx; i < base.length; i++) {
      const r = base[i]
      if (!r || typeof r !== 'object') continue
      tailSeen.add(`${Number(r.t) || 0}|${r.p || ''}|${r.m || ''}|${Number(r.i) || 0}|${Number(r.o) || 0}`)
    }
    const extra = []
    for (const r of live) {
      if (!r || typeof r !== 'object') continue
      const k = `${Number(r.t) || 0}|${r.p || ''}|${r.m || ''}|${Number(r.i) || 0}|${Number(r.o) || 0}`
      if (tailSeen.has(k)) continue
      tailSeen.add(k)
      extra.push(r)
    }
    return extra.length ? base.concat(extra) : base
  }

  async function loadHomeData() {
    const [config, secrets, apikeyModels, localModels, localServers, statsFile, keysFile, healthFile, freePool, usage, checkin] =
      await Promise.all([
        readJsonSafe(fp('config.json'), {}),
        readJsonSafe(fp('secrets.json'), {}),
        readJsonSafe(fp('apikey-models.json'), {}),
        readJsonSafe(fp('local-models.json'), {}),
        readJsonSafe(fp('local-servers.json'), {}),
        readJsonSafe(fp('stats.json'), { recs: [] }),
        readJsonSafe(fp('keys.json'), { keys: [] }),
        readJsonSafe(fp('model-health.json'), { broken: {}, proof: {}, showBroken: false }),
        readJsonSafe(fp('free-pool.json'), {}),
        readJsonSafe(fp('usage.json'), []),
        readJsonSafe(fp('checkin.json'), {}),
      ])
    return {
      config: config && typeof config === 'object' ? config : {},
      secrets: secrets && typeof secrets === 'object' ? secrets : { apikeys: {} },
      apikeys: (secrets && secrets.apikeys) || {},
      apikeyModels: apikeyModels || {},
      localModels: localModels || {},
      localServers: localServers || {},
      recs: Array.isArray(statsFile?.recs) ? statsFile.recs : [],
      keyItems: Array.isArray(keysFile?.keys) ? keysFile.keys : [],
      health: healthFile || { broken: {}, proof: {} },
      freePool: freePool || {},
      usage: Array.isArray(usage) ? usage : [],
      checkin: checkin || {},
    }
  }

  async function readAuthMethodsDoc () {
    const doc = await readJsonSafe(fp('auth-methods.json'), { sources: {} })
    if (!doc || typeof doc !== 'object') return { sources: {} }
    if (!doc.sources || typeof doc.sources !== 'object') doc.sources = {}
    return doc
  }

  function isSecondaryConfigured (entry) {
    const sec = entry && entry.secondary
    if (!sec || typeof sec !== 'object') return false
    if (sec.method === 'oauth') return !!(sec.oauthSnapshotDir || (Array.isArray(sec.oauthFiles) && sec.oauthFiles.length > 0))
    if (sec.method === 'local' || sec.method === 'remote') return !!sec.baseUrl
    return typeof sec.key === 'string' && sec.key.length > 0
  }

  function effectiveActive (entry) {
    return entry && entry.active === 'secondary' && isSecondaryConfigured(entry) ? 'secondary' : 'primary'
  }

  async function listEngineAuthFiles (filePrefix, includeSuspended = true) {
    let files = []
    try { files = await readdir(fp('auth')) } catch { files = [] }
    return files.filter((f) => f.startsWith(filePrefix) && (f.endsWith('.json') || (includeSuspended && f.endsWith('.dmp-secondary-bak'))))
  }

  async function readWorkbuddyVaultToken (sourceId) {
    const region = sourceId === 'workbuddy-ai' ? 'global' : 'cn'
    const dirs = []
    if (dshHome) dirs.push(join(dshHome, 'workbuddy-vault', region))
    const fallbackVault = join(modelHome, '..', 'workbuddy-vault', region)
    if (!dirs.includes(fallbackVault)) dirs.push(fallbackVault)
    for (const dir of dirs) {
      let files = []
      try { files = await readdir(dir) } catch { continue }
      for (const f of files) {
        if (!f.endsWith('.json') || f.startsWith('.')) continue
        const v = await readJsonSafe(join(dir, f), null)
        const tok = v?.auth?.accessToken
        if (typeof tok === 'string' && tok.length > 0) {
          return { token: tok, domain: v?.auth?.domain || (v?.account?.domain) || '', uid: v?.account?.uid || '', nickname: v?.account?.nickname || v?.account?.displayName || '' }
        }
      }
    }
    return null
  }

  async function isPrimaryConfigured (meta, data, authDoc) {
    const sid = meta.id
    const entry = authDoc?.sources?.[sid] || {}
    const pm = entry.primaryMethod || defaultPrimaryMethod(meta.kind)
    if (meta.kind === 'local') return pm === 'remote' ? !!(entry.primaryCredential?.baseUrl || data.localServers?.[sid]) : true
    if (meta.kind === 'engine') {
      if (pm === 'apikey') return !!(entry.primaryCredential?.key || data.apikeys?.[sid]?.key)
      if (!meta.filePrefix) return false
      return (await listEngineAuthFiles(meta.filePrefix, true)).length > 0
    }
    if (meta.kind === 'workbuddy') {
      if (pm === 'token') return !!(entry.primaryCredential?.key || data.apikeys?.[sid]?.key)
      const vt = await readWorkbuddyVaultToken(sid)
      if (vt) return true
      const key = sid === 'workbuddy-ai' ? 'ai' : 'cn'
      const cat = await readJsonSafe(fp('workbuddy', 'catalog-' + key + '.json'), null)
      return !!(cat && cat.signedIn)
    }
    return !!(data.apikeys?.[sid]?.key || (sid === 'opencode' && data.secrets?.opencode?.key))
  }

  function workbuddyDefaultChatBase (meta, sec = {}) {
    if (sec.baseUrl) return sec.baseUrl
    const region = meta.id === 'workbuddy-ai' ? 'global' : 'cn'
    const domain = sec.domain || ''
    if (region === 'global') return (/codebuddy\.ai$/i.test(domain) ? 'https://www.codebuddy.ai' : 'https://www.workbuddy.ai') + '/v2'
    return 'https://copilot.tencent.com/v2'
  }

  function buildPublicAuthMethods (meta, data, authDoc, engineFiles) {
    const sid = meta.id
    const entry = authDoc.sources?.[sid] || {}
    const active = effectiveActive(entry)
    const kind = meta.kind
    const primaryMethod = entry.primaryMethod || defaultPrimaryMethod(kind)
    const pc = entry.primaryCredential || {}
    let primaryConfigured = false
    let maskedAccount = ''
    let primaryBaseUrl = ''
    let primaryDetail = ''
    if (primaryMethod === 'local') {
      primaryConfigured = true
      const bases = { ...(data.config?.localBases || {}), ...data.localServers }
      primaryBaseUrl = (entry.primaryLocalBackup || bases[sid] || DEFAULT_LOCAL_BASE[sid] || '')
      primaryDetail = '本地 OpenAI 兼容服务（免 Key，主用地址见上）'
    } else if (primaryMethod === 'remote') {
      primaryBaseUrl = pc.baseUrl || data.localServers?.[sid] || ''
      primaryConfigured = !!primaryBaseUrl
      if (pc.key) maskedAccount = maskSecret(pc.key)
      primaryDetail = '远程 OpenAI 兼容服务（地址 + 可选 Key）'
    } else if (primaryMethod === 'oauth') {
      primaryConfigured = Array.isArray(engineFiles) && engineFiles.some((f) => f.startsWith(meta.filePrefix || '') && (f.endsWith('.json') || f.endsWith('.dmp-secondary-bak')))
      if (primaryConfigured) maskedAccount = '已保存 OAuth 订阅凭据'
      primaryBaseUrl = meta.base || ''
      primaryDetail = meta.risky ? '网页授权订阅登录（存在平台风控提示，详见上方风险提示）' : '网页授权订阅登录（依赖登录助手完成授权）'
    } else if (primaryMethod === 'apikey') {
      const key = pc.key || data.apikeys?.[sid]?.key || ''
      primaryConfigured = !!key
      if (key) maskedAccount = maskSecret(key)
      primaryBaseUrl = pc.baseUrl || data.apikeys?.[sid]?.base || ENGINE_BASE_URLS[sid] || meta.base || ''
      primaryDetail = '主用 API Key（OpenAI 兼容接口）'
    } else if (primaryMethod === 'token') {
      const key = pc.key || ''
      primaryConfigured = !!key
      if (key) maskedAccount = maskSecret(key)
      primaryBaseUrl = pc.baseUrl || workbuddyDefaultChatBase(meta, pc)
      primaryDetail = '主用手动访问令牌'
    } else {
      // vault / key（纯 Key 默认主用）
      primaryBaseUrl = kind === 'workbuddy' ? workbuddyDefaultChatBase(meta, {}) : ''
      primaryDetail = kind === 'workbuddy' ? '读取本机客户端已登录账号（凭据库）' : '主用 API Key（官方接口直连）'
      if (kind === 'workbuddy') {
        primaryConfigured = false
      } else {
        const ak = data.apikeys?.[sid]
        primaryConfigured = !!(ak?.key || (sid === 'opencode' && data.secrets?.opencode?.key))
        if (ak?.key) maskedAccount = maskSecret(ak.key)
        else if (data.secrets?.opencode?.key) maskedAccount = maskSecret(data.secrets.opencode.key)
        primaryBaseUrl = ak?.base || (sid === 'opencode' ? OPENCODE_BASE : meta.base || '')
      }
    }
    const sec = entry.secondary || {}
    const secConfigured = isSecondaryConfigured(entry)
    const secMethod = sec.method || defaultSecondaryMethod(kind)
    const secBaseDefault = kind === 'engine' || kind === 'apikey' || kind === 'opencode'
      ? (sec.baseUrl || ENGINE_BASE_URLS[sid] || meta.base || (sid === 'opencode' ? OPENCODE_BASE : ''))
      : (sec.baseUrl || (kind === 'workbuddy' ? workbuddyDefaultChatBase(meta, sec) : ''))
    const primLabel = kind === 'apikey' || kind === 'opencode'
      ? (primaryMethod === 'apikey' ? 'API Key（自定义接口）' : 'API Key 直连')
      : authMethodLabel(primaryMethod, kind)
    return {
      id: sid,
      kind,
      login: meta.login,
      active,
      allowEmptyKey: !!meta.allowEmptyKey,
      allowLoopback: !!meta.allowLoopback,
      ...(meta.subscribeUrl ? { subscribeUrl: meta.subscribeUrl } : {}),
      autoFailover: entry.autoFailover !== false,
      lastSwitchReason: entry.lastSwitchReason || null,
      lastSwitchedAt: entry.lastSwitchedAt || null,
      primary: {
        method: primaryMethod,
        methodLabel: primLabel,
        label: meta.label,
        configured: primaryConfigured,
        maskedAccount,
        baseUrl: primaryBaseUrl,
        detail: primaryDetail,
        availableMethods: sourcePrimaryMethods(meta),
      },
      secondary: {
        method: secMethod,
        methodLabel: authMethodLabel(secMethod, kind),
        label: sec.label || '备用凭据',
        configured: secConfigured,
        baseUrl: secConfigured ? (sec.baseUrl || (secMethod === 'oauth' ? '' : secBaseDefault)) : (sec.baseUrl || ''),
        maskedKey: sec.key ? maskSecret(sec.key) : '',
        maskedAccount: secMethod === 'oauth' && secConfigured ? (sec.maskedAccount || '已保存备用 OAuth 快照') : '',
        verifiedAt: sec.verifiedAt || null,
        availableMethods: sourceSecondaryMethods(meta),
      },
    }
  }

  function getModelPool(sourceId, data) {
    if (sourceId === 'ollama' || sourceId === 'lmstudio') {
      const list = data.localModels?.[sourceId]?.models
      if (!Array.isArray(list)) return []
      return list.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean).map((m) => normalizeRawModelId(sourceId, m))
    }
    const cached = data.apikeyModels?.[sourceId]?.models
    const fromCache = Array.isArray(cached)
      ? cached.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean).map((m) => normalizeRawModelId(sourceId, m))
      : []
    if (fromCache.length) return [...new Set(fromCache)]
    const meta = PROVIDER_CATALOG.find((s) => s.id === sourceId)
    return meta?.fallbackModels ? [...meta.fallbackModels] : []
  }

  function modelPaidInfo(sourceId, rawId, data) {
    const fullId = `${sourceId}/${rawId}`
    const include = Array.isArray(data.config?.freePool?.include) ? data.config.freePool.include : []
    if (include.includes(fullId)) return { paid: false, giftFirst: false }
    const knownFree = data.freePool?.knownFree?.[sourceId]
    if (Array.isArray(knownFree) && knownFree.includes(rawId)) return { paid: false, giftFirst: false }
    const meta = PROVIDER_CATALOG.find((s) => s.id === sourceId)
    const metaPaid = data.freePool?.paid?.[sourceId]
    if (Array.isArray(metaPaid) && metaPaid.includes(rawId)) return { paid: true, giftFirst: !!meta?.giftFirst }
    const entry = Array.isArray(data.apikeyModels?.[sourceId]?.models)
      ? data.apikeyModels[sourceId].models.find((m) => (typeof m === 'string' ? m : m?.id) === rawId || (typeof m === 'object' && normalizeRawModelId(sourceId, m?.id || '') === rawId))
      : null
    if (entry && typeof entry === 'object') {
      if (entry.free === true || entry.paid === false) return { paid: false, giftFirst: false }
      if (entry.paid === true || (typeof entry.free === 'boolean' && !entry.free)) {
        return { paid: true, giftFirst: !!meta?.giftFirst }
      }
    }
    if (sourceId === 'siliconflow' && FREE_SMALL_SILICONFLOW.has(rawId)) return { paid: false, giftFirst: false }
    const knownTier = meta?.pricing?.tier
    if (knownTier === 'free') return { paid: false, giftFirst: false }
    if (sourceId === 'openrouter') return { paid: !rawId.endsWith(':free'), giftFirst: false }
    if (sourceId === 'orcarouter') return { paid: !rawId.includes('free'), giftFirst: false }
    if (sourceId === 'zenmux') return { paid: !/\(free\)/i.test(rawId), giftFirst: false }
    if (sourceId === 'zhipu') return { paid: !(rawId === 'glm-4.7-flash' || rawId === 'glm-4.6v-flash'), giftFirst: false }
    return { paid: knownTier === 'paid' ? true : false, giftFirst: !!meta?.giftFirst && knownTier !== 'paid' }
  }

  function selectedRawSet(sourceId, data) {
    const chosen = data.config?.dshModels?.[sourceId]
    if (Array.isArray(chosen)) return new Set(chosen.map((m) => normalizeRawModelId(sourceId, m)))
    return null
  }

  function effectiveSelectedIds(sourceId, data) {
    const all = getModelPool(sourceId, data).filter((raw) => !data.health?.broken?.[`${sourceId}/${raw}`])
    const selSet = selectedRawSet(sourceId, data)
    if (selSet) {
      // 保留用户已选（即便模型暂时不在列表中，也计入）
      return [...selSet].map((raw) => `${sourceId}/${raw}`)
    }
    const freeRaws = all.filter((raw) => !modelPaidInfo(sourceId, raw, data).paid)
    return freeRaws.slice(0, 8).map((raw) => `${sourceId}/${raw}`)
  }

  function extractUpstreamModelMeta (sourceId, m) {
    if (typeof m === 'string') return m ? { id: normalizeRawModelId(sourceId, m) } : null
    if (!m || typeof m !== 'object') return null
    const id = m.id || m.name || m.model
    if (!id) return null
    const ctx = Number(m.contextWindow || m.context_length || m.max_model_len || m.max_context_length || m.input_token_limit || m.maxInputTokens) || 0
    const maxOut = Number(m.maxOutputTokens || m.max_output_tokens || m.output_token_limit || m.max_completion_tokens) || 0
    const mods = Array.isArray(m.input_modalities) ? m.input_modalities : (Array.isArray(m.modalities) ? m.modalities : (Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities : []))
    const multimodal = !!(m.multimodal || m.vision || m.supports_images || m.supportsImages || mods.some((x) => /image|vision|audio|video/i.test(String(x))))
    const reasoning = !!(m.reasoning || m.thinking || m.supports_reasoning || m.supportsReasoning)
    const toolCall = !!(m.toolCall || m.supports_tools || m.supportsToolCall || m.function_calling)
    return {
      id: normalizeRawModelId(sourceId, String(id)),
      ...(ctx > 0 ? { contextWindow: ctx } : {}),
      ...(maxOut > 0 ? { maxOutputTokens: maxOut } : {}),
      ...(multimodal ? { multimodal: true } : {}),
      ...(reasoning ? { reasoning: true } : {}),
      ...(toolCall ? { toolCall: true } : {}),
      ...(m.owned_by ? { group: String(m.owned_by) } : {}),
    }
  }

  async function readEngineModelMetaMap (sourceId) {
    const map = new Map()
    try {
      const txt = await readEngine(fp('engine.yaml'))
      if (!txt) return map
      const doc = parseYaml(txt)
      const list = doc?.['api-keys']?.['openai-compatibility']
      if (!Array.isArray(list)) return map
      for (const entry of list) {
        if (!entry || (entry.name !== sourceId && entry.name !== sourceId + '-secondary')) continue
        for (const m of (Array.isArray(entry.models) ? entry.models : [])) {
          const raw = normalizeRawModelId(sourceId, String(m?.name || m?.alias || ''))
          if (!raw) continue
          const mods = Array.isArray(m['input-modalities']) ? m['input-modalities'] : []
          map.set(raw, {
            ...(Number(m['context-length']) > 0 ? { contextWindow: Number(m['context-length']) } : {}),
            ...(mods.some((x) => /image|vision/i.test(String(x))) ? { multimodal: true } : {}),
            ...(m.reasoning ? { reasoning: true } : {}),
          })
        }
      }
    } catch { /* ignore */ }
    return map
  }

  async function listSourceModels(sourceId, opts = {}) {
    const forceRefresh = opts?.forceRefresh === true
    let data = await loadHomeData()
    const meta = PROVIDER_CATALOG.find((m) => m.id === sourceId)
    const curUpdatedAt = data.apikeyModels?.[sourceId]?.updatedAt || ''
    const existingPool = getModelPool(sourceId, data)
    const fresh = isCatalogFresh(curUpdatedAt, MODEL_CATALOG_TTL_MS)
    const isIso = /\/(?:temp|tmp)\/|dmp-test-/i.test(String(modelHome || '').replace(/\\/g, '/'))
    if (forceRefresh || (!fresh && existingPool.length === 0)) {
      if (sourceId === 'github-copilot' && (!isIso || forceRefresh)) {
        try {
          const credHome = isIso ? modelHome : homedir()
          const creds = await readCopilotCredentials({ modelHome, home: credHome })
          if (creds?.oauthToken) {
            const ex = await exchangeCopilotToken(creds.oauthToken)
            const fetched = await fetchCopilotModels(ex.token, { baseUrl: ex.apiBase, force: forceRefresh })
            const modelsToSave = fetched.length
              ? fetched.map((m) => ({ id: m.raw, name: m.displayName || m.raw }))
              : COPILOT_FALLBACK_MODELS.map((m) => ({ id: m.raw, name: m.displayName || m.raw }))
            await syncEngineAndHome(({ apikeyModels }) => {
              apikeyModels[sourceId] = { updatedAt: new Date().toISOString(), models: modelsToSave }
            })
            data = await loadHomeData()
          }
        } catch { /* fallback to cache */ }
      } else if (sourceId === 'kiro' && (!isIso || forceRefresh)) {
        try {
          const credHome = isIso ? modelHome : homedir()
          const creds = await readKiroCredentials({ modelHome, home: credHome })
          const baseUrl = creds?.baseUrl || String(data.apikeys?.kiro?.base || '').trim()
          if (creds?.accessToken && baseUrl) {
            const fetched = await fetchKiroModels(baseUrl, creds.accessToken, { force: forceRefresh })
            const modelsToSave = fetched.length
              ? fetched.map((m) => ({ id: m.raw, name: m.displayName || m.raw }))
              : (existingPool.length === 0 ? KIRO_DEFAULT_MODELS.map((m) => ({ id: m.raw, name: m.displayName || m.raw })) : [])
            if (modelsToSave.length) {
              await syncEngineAndHome(({ apikeyModels }) => {
                apikeyModels[sourceId] = { updatedAt: new Date().toISOString(), models: modelsToSave }
              })
              data = await loadHomeData()
            }
          }
        } catch { /* fallback to cache */ }
      } else if (meta?.kind === 'apikey' && (!isIso || forceRefresh)) {
        const ak = data.apikeys?.[sourceId]
        const baseUrl = String(ak?.base || meta.base || '').trim().replace(/\/+$/, '')
        const hasAuth = !!(ak?.key || (meta.allowEmptyKey && ak?.allowEmptyKey))
        if (hasAuth && baseUrl && /^https?:\/\//i.test(baseUrl)) {
          const canCall = (meta.allowLoopback && isStrictLoopbackUrl(baseUrl)) || (await guardOutboundUrl(baseUrl)).ok
          if (canCall) {
            try {
              const hdrs = { accept: 'application/json', ...(ak?.key ? { authorization: `Bearer ${ak.key}` } : {}) }
              const probe = await fetchJsonWithTimeout(`${baseUrl}/models${meta.listQuery ? `?${meta.listQuery}` : ''}`, { headers: hdrs }, 10000).catch(() => null)
              const rawList = probe?.ok ? (Array.isArray(probe.data?.data) ? probe.data.data : (Array.isArray(probe.data?.models) ? probe.data.models : [])) : []
              const models = rawList.map((m) => extractUpstreamModelMeta(sourceId, m)).filter(Boolean)
              if (models.length) {
                await syncEngineAndHome(({ apikeyModels }) => {
                  apikeyModels[sourceId] = { updatedAt: new Date().toISOString(), models }
                })
                data = await loadHomeData()
              }
            } catch { /* fallback to cache */ }
          }
        }
      }
    }
    const pool = getModelPool(sourceId, data).filter((raw) => !data.health?.broken?.[`${sourceId}/${raw}`])
    const customList = data.config?.dshModels?.[sourceId]
    const isCustom = Array.isArray(customList)
    const selSet = isCustom ? new Set(customList.map((m) => normalizeRawModelId(sourceId, m))) : new Set(pool.filter((r) => !modelPaidInfo(sourceId, r, data).paid).slice(0, 8))
    const rawArr = Array.isArray(data.apikeyModels?.[sourceId]?.models) ? data.apikeyModels[sourceId].models : []
    const engineMetaMap = await readEngineModelMetaMap(sourceId)
    const verifiedMap = data.health?.verified || {}
    const brokenMap = data.health?.broken || {}
    const maxTokMap = data.health?.maxTokens || {}
    const reasonMap = data.health?.reasoning || {}
    const ctxAll = data.config?.dshModelContext && typeof data.config.dshModelContext === 'object' ? data.config.dshModelContext : {}
    const contextOverrides = {}
    for (const [k, v] of Object.entries(ctxAll)) {
      const n = Number(v)
      if (!Number.isFinite(n) || n < 1024) continue
      if (k.startsWith(sourceId + '/')) contextOverrides[k] = Math.floor(n)
    }
    const models = pool.map((raw) => {
      const fullId = `${sourceId}/${raw}`
      const { paid, giftFirst } = modelPaidInfo(sourceId, raw, data)
      const recommended = !paid && selSet.has(raw)
      const suffix = paid ? (giftFirst ? ' · 计费 · 先扣赠送额度' : ' · 计费') : ' · 免费'
      const metaObj = rawArr.find((m) => m && typeof m === 'object' && normalizeRawModelId(sourceId, m.id || '') === raw)
      const engMeta = engineMetaMap.get(raw) || {}
      const rInfo = reasonMap[fullId]
      const healthReasoning = !!(rInfo && ((rInfo.via && rInfo.via !== 'none') || (typeof rInfo.detail === 'string' && /[1-9]\d*/.test(rInfo.detail))))
      const ctxWin = Number(metaObj?.contextWindow || engMeta.contextWindow || maxTokMap[fullId]) || 0
      const verifiedAt = verifiedMap[fullId] || null
      const brokenInfo = brokenMap[fullId] || null
      const health = brokenInfo
        ? { status: 'broken', at: brokenInfo.at || null, reason: brokenInfo.reason || '', message: brokenInfo.message || '' }
        : verifiedAt
          ? { status: 'ok', at: verifiedAt }
          : { status: 'unknown' }
      return {
        id: fullId,
        name: `${raw}${suffix}`,
        selected: selSet.has(raw),
        recommended,
        paid,
        health,
        ...(ctxWin > 0 ? { contextWindow: ctxWin } : {}),
        ...(metaObj?.maxOutputTokens ? { maxOutputTokens: metaObj.maxOutputTokens } : {}),
        ...(metaObj?.creditMultiplier ? { creditMultiplier: metaObj.creditMultiplier } : {}),
        ...(metaObj?.creditDisplay ? { creditDisplay: metaObj.creditDisplay } : {}),
        ...(metaObj?.reasoning || engMeta.reasoning || healthReasoning ? { reasoning: true } : {}),
        ...(metaObj?.multimodal || engMeta.multimodal ? { multimodal: true } : {}),
        ...(metaObj?.toolCall ? { toolCall: true } : {}),
        ...(metaObj?.group ? { group: metaObj.group } : {}),
        ...(metaObj?.region ? { region: metaObj.region } : {}),
      }
    })
    const updatedAt = data.apikeyModels?.[sourceId]?.updatedAt || null
    const cacheAgeMs = updatedAt && Number.isFinite(Date.parse(updatedAt)) ? Math.max(0, Date.now() - Date.parse(updatedAt)) : null
    return { custom: isCustom, models, contextOverrides, updatedAt, cacheAgeMs }
  }

  async function buildSources(refreshLocal = false) {
    const data = await loadHomeData()
    const authDoc = await readAuthMethodsDoc()
    const now = Date.now()
    const disabled = new Set(Array.isArray(data.config?.disabledSources) ? data.config.disabledSources : [])
    const customBases = { ...(data.config?.localBases || {}), ...data.localServers }
    // hidden 的条目只是内部变体（例如 workbuddy-ai，其全球账号已包含在国内 WorkBuddy 卡里），不再单独列出
    const sourceMetas = PROVIDER_CATALOG.filter((m) => !m.hidden)
    // 已添加的自定义 OpenAI 兼容来源一并列出
    for (const [id, entry] of Object.entries(data.apikeys)) {
      if (id.startsWith('custom-') && !sourceMetas.some((s) => s.id === id) && entry && typeof entry === 'object') {
        sourceMetas.push({
          id,
          label: entry.label || id,
          kind: 'apikey',
          login: 'key',
          base: entry.base || '',
          pricing: { tier: entry.free ? 'free' : 'paid', zh: entry.free ? '自建免费服务' : '自建按量付费服务', en: entry.free ? 'Custom free endpoint' : 'Custom paid endpoint' },
        })
      }
    }
    let engineAuthFiles = []
    try {
      engineAuthFiles = (await readdir(fp('auth'))).filter((f) => f.endsWith('.json'))
    } catch { engineAuthFiles = [] }

    const localReachable = {}
    for (const lid of ['ollama', 'lmstudio']) {
      const lm = data.localModels?.[lid]
      localReachable[lid] = !!lm?.reachable
      if (refreshLocal && lid === 'ollama') {
        // refresh=1 时快速探活本机 Ollama（800ms 超时，不阻塞太久）
        const base = typeof customBases[lid] === 'string' ? customBases[lid] : DEFAULT_LOCAL_BASE[lid]
        const r = await fetchJsonWithTimeout(`${base.replace(/\/$/, '')}/models`, {}, 800).catch(() => null)
        if (r?.ok) localReachable[lid] = true
      }
    }

    const isIsoHome = /\/(?:temp|tmp)\/|dmp-test-/i.test(String(modelHome || '').replace(/\\/g, '/'))
    const credHome = isIsoHome ? modelHome : homedir()
    const [copilotCred, comateCred, kiroCred] = await Promise.all([
      readCopilotCredentials({ modelHome, home: credHome }).catch(() => null),
      readComateCredentials({ modelHome, home: credHome }).catch(() => null),
      readKiroCredentials({ modelHome, home: credHome }).catch(() => null),
    ])
    const items = sourceMetas.map((meta) => {
      const id = meta.id
      const akEntry = data.apikeys?.[id]
      const isLocal = meta.kind === 'local'
      const specialLoggedIn = (id === 'github-copilot' && !!copilotCred?.oauthToken)
        || (id === 'comate' && !!comateCred?.token)
        || (id === 'kiro' && !!kiroCred?.accessToken)
      const emptyKeyReady = !!(meta.allowEmptyKey && akEntry?.allowEmptyKey === true && (akEntry?.base || meta.base))
      const loggedIn = isLocal
        ? !!localReachable[id]
        : meta.login === 'key' || meta.kind === 'opencode'
          ? !!(akEntry?.key || data.secrets?.opencode?.key || emptyKeyReady || specialLoggedIn)
          : engineAuthFiles.some((f) => meta.filePrefix ? f.startsWith(meta.filePrefix) : f.includes(id))
      const configuredEnabled = !disabled.has(id)
      const enabled = configuredEnabled && loggedIn
      const requests24h = data.recs.filter((r) => r.p === id && now - Number(r.t) < DAY_MS).length
      const selectedIds = loggedIn ? effectiveSelectedIds(id, data) : []
      const baseDefault = DEFAULT_LOCAL_BASE[id] || meta.base || ''
      const customBase = isLocal ? customBases[id] : (akEntry?.base || customBases[id])
      const baseUrl = customBase || baseDefault
      const item = {
        id,
        label: meta.label,
        kind: meta.kind,
        login: meta.login,
        riskAck: !!meta.riskAck,
        risky: !!meta.risky,
        stage: meta.stage || 'stable',
        allowEmptyKey: !!meta.allowEmptyKey,
        allowLoopback: !!meta.allowLoopback,
        network: meta.network || '',
        authKind: meta.authKind || '',
        highlight: meta.highlight || '',
        requests24h,
        pricing: meta.pricing,
        ...(meta.subscribeUrl ? { subscribeUrl: meta.subscribeUrl } : {}),
        loggedIn,
        enabled,
        configuredEnabled,
      }
      if (akEntry?.verifiedAt) item.lastVerifiedAt = akEntry.verifiedAt
      if (isLocal) {
        item.base = baseUrl
        item.customBase = !!customBase && customBase !== baseDefault
        if (!loggedIn) item.detail = `没检测到本地服务在运行（${baseUrl.replace(/\/v1\/?$/, '')}）`
      } else if (akEntry?.base) {
        item.base = akEntry.base
      }
      const amEntry = authDoc.sources?.[id]
      const amActive = effectiveActive(amEntry)
      item.activeAuthMethod = amActive
      item.secondaryConfigured = isSecondaryConfigured(amEntry)
      item.autoFailover = amEntry?.autoFailover !== false
      if (amActive === 'secondary' && item.secondaryConfigured) {
        const sec = amEntry.secondary
        item.loggedIn = true
        if (sec.key) item.account = maskSecret(sec.key)
        if (sec.baseUrl) item.base = sec.baseUrl
        item.models = effectiveSelectedIds(id, data).length
      } else {
        const pm = amEntry?.primaryMethod || (meta.kind === 'engine' ? 'oauth' : meta.kind === 'workbuddy' ? 'vault' : meta.kind === 'local' ? 'local' : 'key')
        if (meta.kind === 'engine' && pm === 'apikey') {
          const pk = amEntry?.primaryCredential?.key || akEntry?.key || ''
          item.loggedIn = !!pk
          if (pk) item.account = maskSecret(pk)
          item.base = amEntry?.primaryCredential?.baseUrl || akEntry?.base || meta.base || ''
          item.models = item.loggedIn ? selectedIds.length : 0
        } else if (meta.kind === 'workbuddy' && pm === 'token') {
          const pk = amEntry?.primaryCredential?.key || ''
          item.loggedIn = !!pk
          if (pk) item.account = maskSecret(pk)
          item.base = amEntry?.primaryCredential?.baseUrl || workbuddyDefaultChatBase(meta, amEntry?.primaryCredential || {})
          item.models = item.loggedIn ? selectedIds.length : 0
        } else if (meta.kind === 'local' && pm === 'remote' && amEntry?.primaryCredential?.baseUrl) {
          item.base = amEntry.primaryCredential.baseUrl
          if (amEntry.primaryCredential.key) item.account = maskSecret(amEntry.primaryCredential.key)
        } else if (loggedIn) {
          if (akEntry?.key) item.account = maskSecret(akEntry.key)
          else if (akEntry?.label) item.account = akEntry.label
          item.models = selectedIds.length
        } else {
          item.models = 0
        }
      }
      item.configuredEnabled = !disabled.has(id)
      item.enabled = !!(item.loggedIn && !disabled.has(id))
      if (!item.loggedIn && item.configuredEnabled && (item.kind === 'apikey' || item.kind === 'engine' || item.kind === 'workbuddy' || item.kind === 'local')) {
        item.needsAuth = true
      }
      return item
    })
    // 已登录排在前面，其余保持目录顺序
    return items.sort((a, b) => (b.loggedIn ? 1 : 0) - (a.loggedIn ? 1 : 0))
  }

  async function getSourcesList(refreshLocal = false) {
    return buildSources(refreshLocal)
  }

  function getEngineBaseForSource(sourceId, data) {
    const meta = PROVIDER_CATALOG.find((s) => s.id === sourceId)
    const entry = data.apikeys?.[sourceId]
    if (entry?.base) return entry.base
    if (data.localServers?.[sourceId]) return data.localServers[sourceId]
    if (sourceId === 'opencode') return OPENCODE_BASE
    return meta?.base || ''
  }

  async function applyOAuthAuthFileMode (meta, mode) {
    if (!meta || meta.kind !== 'engine' || !meta.filePrefix) return { renamed: 0 }
    let files = []
    try { files = await readdir(fp('auth')) } catch { return { renamed: 0 } }
    let renamed = 0
    for (const f of files) {
      if (!f.startsWith(meta.filePrefix)) continue
      const full = fp('auth', f)
      try {
        if (mode === 'secondary' && f.endsWith('.json')) {
          const { rename } = await import('node:fs/promises')
          await rename(full, full + '.dmp-secondary-bak')
          renamed++
        } else if (mode === 'primary' && f.endsWith('.dmp-secondary-bak')) {
          const { rename } = await import('node:fs/promises')
          await rename(full, full.slice(0, -'.dmp-secondary-bak'.length))
          renamed++
        }
      } catch { /* best effort */ }
    }
    return { renamed }
  }

  async function dirJsonFiles (dir) {
    try { return (await readdir(dir)).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort() } catch { return [] }
  }

  // 统一 OAuth 槽位挂载：快照目录存在时按生效槽位挂载对应 OAuth JSON；无快照目录时保持旧 .dmp-secondary-bak 行为
  async function applyOAuthSlotMount (meta, entry) {
    if (!meta || meta.kind !== 'engine' || !meta.filePrefix) return
    const e = entry || {}
    const act = effectiveActive(e)
    const pm = e.primaryMethod || 'oauth'
    const effMethod = act === 'secondary' ? (e.secondary?.method || 'apikey') : pm
    const slotRoot = fp('backups', 'auth-slots', meta.id)
    const primDir = join(slotRoot, 'primary')
    const secDir = join(slotRoot, 'secondary')
    const primFiles = await dirJsonFiles(primDir)
    const secFiles = await dirJsonFiles(secDir)
    let authEntries = []
    try { authEntries = await readdir(fp('auth')) } catch { authEntries = [] }
    const curJson = authEntries.filter((f) => f.startsWith(meta.filePrefix) && f.endsWith('.json'))

    // 首次遇到快照目录机制但主用目录为空：若主用 OAuth 生效，先收养当前 auth/ 下该前缀文件到主用槽位
    if (primFiles.length === 0 && effMethod === 'oauth' && curJson.length > 0) {
      await mkdir(primDir, { recursive: true })
      for (const f of curJson) {
        await copyFile(fp('auth', f), join(primDir, f)).catch(() => {})
      }
    }

    const afterPrimFiles = await dirJsonFiles(primDir)
    const hasAnySnapshot = afterPrimFiles.length > 0 || secFiles.length > 0 || !!e.secondary?.oauthSnapshotDir
    if (!hasAnySnapshot) {
      // 无 OAuth 快照目录：严格保留原有 .json <-> .dmp-secondary-bak 改名行为（兼容旧测试）
      // 但若主用切到了 apikey，也必须挂起 OAuth .json 让 compat 生效
      if (act === 'primary' && pm === 'oauth') {
        await applyOAuthAuthFileMode(meta, 'primary')
        return
      }
      if (act === 'secondary' || pm !== 'oauth') {
        await applyOAuthAuthFileMode(meta, 'secondary')
        if (act === 'primary' && pm !== 'oauth') {
          // pm==='apikey' 且 act==='primary' 时上面已把 .json 改名为 .dmp-secondary-bak
        }
        return
      }
    }

    // 有快照参与：先把当前 auth/ 下该前缀 .json 挂起为 .dmp-secondary-bak，再从生效槽位挂载快照
    const currentEntries = await readdir(fp('auth')).catch(() => [])
    const currentJsons = currentEntries.filter((f) => f.startsWith(meta.filePrefix) && f.endsWith('.json'))
    for (const f of currentJsons) {
      const full = fp('auth', f)
      const bak = full + '.dmp-secondary-bak'
      try {
        if (existsSync(bak)) await unlink(bak).catch(() => {})
        await rename(full, bak)
      } catch { /* best effort */ }
    }

    if (effMethod === 'oauth') {
      const srcDir = act === 'secondary' ? secDir : (afterPrimFiles.length ? primDir : null)
      // 清理旧的挂起残留，保证同一账号只保留当前挂载的一份 .json
      for (const f of (await readdir(fp('auth')).catch(() => []))) {
        if (f.startsWith(meta.filePrefix) && f.endsWith('.dmp-secondary-bak')) await unlink(fp('auth', f)).catch(() => {})
      }
      if (srcDir) {
        await mkdir(fp('auth'), { recursive: true })
        const snapFiles = await dirJsonFiles(srcDir)
        for (const f of snapFiles) {
          await copyFile(join(srcDir, f), fp('auth', f)).catch(() => {})
        }
      } else if (act === 'primary' && pm === 'oauth') {
        await applyOAuthAuthFileMode(meta, 'primary')
      }
    }
  }

  function buildCompatEntry (sid, baseUrl, apiKey, rawModels, label, prevByName, aliasPrefix = sid, modelMetaById = null, dshModelContext = null) {
    const prevModels = prevByName.get(sid)?.models || prevByName.get(sid + '-secondary')?.models
    const prevModelMap = new Map(Array.isArray(prevModels) ? prevModels.map((pm) => [pm.name, pm]) : [])
    const seen = new Set()
    const modelEntries = []
    for (const raw of rawModels) {
      if (!raw || seen.has(raw)) continue
      seen.add(raw)
      const mm = modelMetaById?.get(raw)
      const effCtx = resolveEffectiveContext(sid, raw, mm, dshModelContext)
      const prevM = prevModelMap.get(raw)
      if (prevM && prevM.name === raw) {
        const keep = { ...prevM }
        if (keep.alias && aliasPrefix && !String(keep.alias).startsWith(aliasPrefix + '/')) keep.alias = aliasPrefix + '/' + raw
        if (effCtx > 0) keep['context-length'] = effCtx
        modelEntries.push(keep)
        continue
      }
      const modalities = mm?.['input-modalities'] || mm?.inputModalities
        || (Array.isArray(mm?.modalities) ? mm.modalities : null)
        || ((mm?.multimodal || mm?.supportsImages || mm?.image) ? ['text', 'image'] : null)
      const entryM = {
        name: raw,
        alias: aliasPrefix ? (aliasPrefix + '/' + raw) : raw,
        'display-name': label + ' · ' + raw,
      }
      if (Array.isArray(modalities) && modalities.length) entryM['input-modalities'] = modalities
      if (effCtx > 0) {
        entryM['context-length'] = effCtx
      }
      if (mm?.reasoning || mm?.supportsReasoning) entryM.reasoning = true
      modelEntries.push(entryM)
    }
    const old = prevByName.get(sid)
    const entryOut = {
      name: old?.name === sid + '-secondary' && !prevByName.has(sid) ? sid : (sid || old?.name),
      'base-url': baseUrl,
      keys: [{ 'api-key': apiKey }],
      ...(modelEntries.length ? { models: modelEntries } : {}),
    }
    entryOut.name = prevByName.has(sid) || !sid ? (prevByName.get(sid)?.name || sid) : sid
    if (old?.['proxy-url']) entryOut['proxy-url'] = old['proxy-url']
    if (old?.thinking) entryOut.thinking = old.thinking
    return entryOut
  }

  function modelMetaMapFromList (list) {
    const map = new Map()
    if (!Array.isArray(list)) return map
    for (const m of list) {
      if (m && typeof m === 'object') {
        const id = m.id || m.name
        if (id) map.set(String(id), m)
      }
    }
    return map
  }

  async function syncEngineAndHome(mutateFn) {
    let pendingDshSync = null
    await withFileLock(modelHome, async () => {
      const data = await loadHomeData()
      const draftConfig = structuredClone(data.config)
      const draftSecrets = structuredClone(data.secrets && typeof data.secrets === 'object' ? data.secrets : { apikeys: {} })
      if (!draftSecrets.apikeys) draftSecrets.apikeys = {}
      const draftApikeyModels = structuredClone(data.apikeyModels)
      const authPath = fp('auth-methods.json')
      const prevAuthRaw = JSON.stringify(await readAuthMethodsDoc())
      const draftAuthMethods = await readAuthMethodsDoc()
      const draftLocalServers = structuredClone(data.localServers || {})
      const draftLocalModels = structuredClone(data.localModels || {})
      mutateFn({ config: draftConfig, secrets: draftSecrets, apikeyModels: draftApikeyModels, authMethods: draftAuthMethods, localServers: draftLocalServers, localModels: draftLocalModels, current: data })

      const configPath = fp('config.json')
      const secretsPath = fp('secrets.json')
      const modelsPath = fp('apikey-models.json')
      const enginePath = fp('engine.yaml')
      let enginePlan = null
      const writes = [
        [configPath, draftConfig],
        [secretsPath, draftSecrets],
        [modelsPath, draftApikeyModels],
      ]
      if (JSON.stringify(draftAuthMethods) !== prevAuthRaw) {
        writes.push([authPath, draftAuthMethods])
      }

      const amSources = draftAuthMethods.sources || {}
      const disabled = new Set(Array.isArray(draftConfig.disabledSources) ? draftConfig.disabledSources : [])

      // local 主备地址同步到 local-servers.json / local-models.json（核心据此连接本机/远程服务）
      for (const lid of ['ollama', 'lmstudio']) {
        const e = amSources[lid]
        const act = effectiveActive(e)
        if (act === 'secondary' && e.secondary?.baseUrl) {
          draftLocalServers[lid] = e.secondary.baseUrl
          const prevLm = draftLocalModels[lid] || {}
          const secModels = Array.isArray(e.secondary.models) && e.secondary.models.length ? e.secondary.models : (Array.isArray(prevLm.models) ? prevLm.models.map((m) => typeof m === 'string' ? m : m?.id).filter(Boolean) : [])
          draftLocalModels[lid] = { ...prevLm, reachable: true, base: e.secondary.baseUrl, models: secModels.map((id) => ({ id })), updatedAt: new Date().toISOString() }
        } else if (act === 'primary' && e?.primaryMethod === 'remote' && e.primaryCredential?.baseUrl) {
          draftLocalServers[lid] = e.primaryCredential.baseUrl
          const prevLm = draftLocalModels[lid] || {}
          const mList = Array.isArray(e.primaryCredential.models) && e.primaryCredential.models.length ? e.primaryCredential.models : []
          draftLocalModels[lid] = { ...prevLm, reachable: true, base: e.primaryCredential.baseUrl, ...(mList.length ? { models: mList.map((id) => ({ id })) } : {}), updatedAt: new Date().toISOString() }
        } else if (act === 'primary' && e && Object.prototype.hasOwnProperty.call(e, 'primaryLocalBackup')) {
          if (e.primaryLocalBackup) draftLocalServers[lid] = e.primaryLocalBackup
          else delete draftLocalServers[lid]
          if (draftLocalModels[lid]) draftLocalModels[lid].base = draftLocalServers[lid] || DEFAULT_LOCAL_BASE[lid]
        }
      }
      const localServersPath = fp('local-servers.json')
      const localModelsPath = fp('local-models.json')
      if (JSON.stringify(draftLocalServers) !== JSON.stringify(data.localServers || {})) {
        writes.push([localServersPath, draftLocalServers])
      }
      if (JSON.stringify(draftLocalModels) !== JSON.stringify(data.localModels || {})) {
        writes.push([localModelsPath, draftLocalModels])
      }

      // 同步 engine.yaml 中的 openai-compatibility 段（文件不存在时自动基于空骨架创建）
      const engRawPath = enginePath
      const engExisted = existsSync(engRawPath)
      try {
        const currentYaml = engExisted ? await readFile(engRawPath, 'utf8') : ''
        const parsed = currentYaml ? parseYaml(currentYaml) : {}
        const prevCompat = Array.isArray(parsed?.['api-keys']?.['openai-compatibility']) ? parsed['api-keys']['openai-compatibility'] : []
        const prevByName = new Map(prevCompat.map((e) => [e.name, e]))
        const nextCompat = []
        const nextNames = new Set()
        const sourceIds = new Set([...Object.keys(draftSecrets.apikeys || {}), ...Object.keys(draftApikeyModels), ...Object.keys(amSources), ...Object.keys(draftLocalModels || {})])
        const catalogMap = new Map(PROVIDER_CATALOG.map((m) => [m.id, m]))
        const pushEntry = (entryOut) => {
          if (!entryOut || nextNames.has(entryOut.name)) return
          nextNames.add(entryOut.name)
          nextCompat.push(entryOut)
        }

        for (const sid of sourceIds) {
          if (disabled.has(sid)) continue
          const meta = catalogMap.get(sid) || (sid.startsWith('custom-') ? { id: sid, kind: 'apikey', label: draftSecrets.apikeys[sid]?.label || sid } : null)
          const amEntry = amSources[sid]
          const act = meta ? effectiveActive(amEntry) : 'primary'
          if (meta && NON_OPENAI_COMPAT_ENGINE.has(sid)) continue
          if (meta && act === 'secondary' && isSecondaryConfigured(amEntry)) {
            const sec = amEntry.secondary
            if (meta.kind === 'engine') {
              if (sec.method === 'oauth') continue
              // OAuth 主用挂起期间，备用走独立 compat 条目，alias 直接用原生模型 id 接管原模型名
              const baseUrl = sec.baseUrl || ENGINE_BASE_URLS[sid]
              if (!baseUrl) continue
              const selectedNative = Array.isArray(draftConfig.dshModels?.[sid]) ? draftConfig.dshModels[sid].map((m) => normalizeRawModelId(sid, m)) : []
              const secModelSet = new Set(sec.models || [])
              // 若备用 /models 列表覆盖了主用所选模型则保留原名；否则保留所有主用所选模型并补充备用可用模型，确保客户端请求名不中断
              const chosenSet = new Set(selectedNative.length ? selectedNative : [...secModelSet])
              for (const m of sec.models || []) chosenSet.add(m)
              const fallbackPool = [...chosenSet]
              const label = sec.label || meta.label + '（备用）'
              const modelEntries = []
              const seen = new Set()
              const prevSecEntry = prevByName.get(sid + '-secondary')
              const prevSecMap = new Map(Array.isArray(prevSecEntry?.models) ? prevSecEntry.models.map((m) => [m.name, m]) : [])
              for (const raw of fallbackPool) {
                if (!raw || seen.has(raw)) continue
                seen.add(raw)
                const pm0 = prevSecMap.get(raw)
                if (pm0) { modelEntries.push(pm0); continue }
                const me = { name: raw, alias: sid + '/' + raw, 'display-name': label + ' · ' + raw }
                modelEntries.push(me)
              }
              pushEntry({
                name: sid + '-secondary',
                'base-url': baseUrl,
                keys: [{ 'api-key': sec.key || 'token' }],
                ...(modelEntries.length ? { models: modelEntries } : {}),
              })
            } else if (meta.kind === 'workbuddy') {
              const baseUrl = sec.baseUrl || workbuddyDefaultChatBase(meta, sec)
              const catKey = sid === 'workbuddy-ai' ? 'ai' : 'cn'
              const cat = await readJsonSafe(fp('workbuddy', 'catalog-' + catKey + '.json'), null)
              const catModels = Array.isArray(cat?.models) ? cat.models.map((m) => m?.id || m).filter(Boolean) : []
              const chosen = (Array.isArray(sec.models) && sec.models.length ? sec.models : (catModels.length ? catModels : (draftConfig.dshModels?.[sid] || []))).map((m) => normalizeRawModelId(sid, typeof m === 'string' ? m : m.id))
              const entryOut = buildCompatEntry(sid, baseUrl, sec.key || 'token', chosen, sec.label || meta.label + '（备用令牌）', prevByName, sid, modelMetaMapFromList(draftApikeyModels[sid]?.models), draftConfig.dshModelContext)
              entryOut.keys = [{ 'api-key': sec.key || 'token', 'proxy-url': 'direct' }]
              pushEntry(entryOut)
            } else {
              // apikey / opencode / local：主条目 name=sid 切到备用 key/baseUrl，alias 保持 sid/raw 不变
              const baseUrl = sec.baseUrl || draftSecrets.apikeys[sid]?.base || getEngineBaseForSource(sid, { ...data, apikeys: draftSecrets.apikeys, config: draftConfig }) || DEFAULT_LOCAL_BASE[sid] || meta.base
              if (!baseUrl) continue
              const chosen = (Array.isArray(sec.models) && sec.models.length
                ? sec.models
                : Array.isArray(draftConfig.dshModels?.[sid])
                  ? draftConfig.dshModels[sid].map((m) => normalizeRawModelId(sid, m))
                  : (draftApikeyModels[sid]?.models || []).map((m) => normalizeRawModelId(sid, typeof m === 'string' ? m : m.id)))
              pushEntry(buildCompatEntry(sid, baseUrl, sec.key || 'local', chosen, sec.label || meta.label, prevByName, sid, modelMetaMapFromList(draftApikeyModels[sid]?.models), draftConfig.dshModelContext))
            }
            continue
          }

          // primary 路径：按 primaryMethod 决定主用走 OAuth/vault/local 还是 API Key 兼容条目
          const pm = meta ? (amEntry?.primaryMethod || defaultPrimaryMethod(meta.kind)) : 'key'
          const pc = amEntry?.primaryCredential || {}
          if (meta?.kind === 'engine') {
            if (pm !== 'apikey') continue
            const key = pc.key || draftSecrets.apikeys?.[sid]?.key
            if (!key) continue
            const baseUrl = pc.baseUrl || draftSecrets.apikeys?.[sid]?.base || ENGINE_BASE_URLS[sid] || meta.base
            if (!baseUrl) continue
            const chosen = (Array.isArray(pc.models) && pc.models.length
              ? pc.models
              : Array.isArray(draftConfig.dshModels?.[sid])
                ? draftConfig.dshModels[sid].map((m) => normalizeRawModelId(sid, m))
                : (draftApikeyModels[sid]?.models || []).map((m) => normalizeRawModelId(sid, typeof m === 'string' ? m : m.id)))
            pushEntry(buildCompatEntry(sid, baseUrl, key, chosen, pc.label || meta.label + '（主用 Key）', prevByName, sid, modelMetaMapFromList(draftApikeyModels[sid]?.models), draftConfig.dshModelContext))
            continue
          }
          if (meta?.kind === 'workbuddy') {
            if (pm !== 'token' || !pc.key) continue
            const baseUrl = pc.baseUrl || workbuddyDefaultChatBase(meta, pc)
            const chosen = (Array.isArray(pc.models) && pc.models.length ? pc.models : (draftConfig.dshModels?.[sid] || [])).map((m) => normalizeRawModelId(sid, typeof m === 'string' ? m : m.id))
            const entryOut = buildCompatEntry(sid, baseUrl, pc.key, chosen, pc.label || meta.label + '（主用令牌）', prevByName, sid, modelMetaMapFromList(draftApikeyModels[sid]?.models), draftConfig.dshModelContext)
            entryOut.keys = [{ 'api-key': pc.key, 'proxy-url': 'direct' }]
            pushEntry(entryOut)
            continue
          }
          if (meta?.kind === 'local') {
            if (pm === 'remote' && pc.baseUrl) {
              const chosen = (Array.isArray(pc.models) && pc.models.length ? pc.models : (draftConfig.dshModels?.[sid] || [])).map((m) => normalizeRawModelId(sid, typeof m === 'string' ? m : m.id))
              pushEntry(buildCompatEntry(sid, pc.baseUrl, pc.key || 'local', chosen, pc.label || meta.label, prevByName, sid, modelMetaMapFromList(draftApikeyModels[sid]?.models), draftConfig.dshModelContext))
              continue
            }
            const lm = draftLocalModels?.[sid]
            const lmList = Array.isArray(lm?.models) ? lm.models.map((m) => normalizeRawModelId(sid, typeof m === 'string' ? m : m?.id)).filter(Boolean) : []
            const dshSel = Array.isArray(draftConfig.dshModels?.[sid]) ? draftConfig.dshModels[sid].map((m) => normalizeRawModelId(sid, m)).filter(Boolean) : []
            const chosen = dshSel.length ? dshSel : lmList
            const baseUrl = String(draftLocalServers?.[sid] || lm?.base || DEFAULT_LOCAL_BASE[sid] || '').trim().replace(/\/+$/, '')
            if ((lm?.reachable || dshSel.length) && baseUrl && chosen.length) {
              pushEntry(buildCompatEntry(sid, baseUrl, 'local', chosen, meta.label || sid, prevByName, sid, modelMetaMapFromList(draftApikeyModels[sid]?.models), draftConfig.dshModelContext))
            }
            continue
          }
          const ak = draftSecrets.apikeys?.[sid]
          if (!ak?.key && !(meta?.allowEmptyKey && ak?.allowEmptyKey)) continue
          const baseUrl = ak.base || getEngineBaseForSource(sid, { ...data, apikeys: draftSecrets.apikeys, config: draftConfig })
          if (!baseUrl) continue
          const chosen = Array.isArray(draftConfig.dshModels?.[sid])
            ? draftConfig.dshModels[sid].map((m) => normalizeRawModelId(sid, m))
            : (draftApikeyModels[sid]?.models || []).map((m) => normalizeRawModelId(sid, typeof m === 'string' ? m : m.id))
          const label = ak.label || meta?.label || sid
          pushEntry(buildCompatEntry(sid, baseUrl, ak.key || '', chosen, label, prevByName, sid, modelMetaMapFromList(draftApikeyModels[sid]?.models), draftConfig.dshModelContext))
        }
        // 保留引擎原有的非本插件 key 来源条目（如免费池 free、bridge 原生条目），避免误删
        const touchedSources = new Set()
        for (const sid of sourceIds) {
          // 本插件只接管本次明确写入过凭据/选择/主备配置的项；其余 bridge 原生管理的条目原样保留
          if (amSources[sid] || draftSecrets.apikeys?.[sid]?.key || draftSecrets.apikeys?.[sid]?.allowEmptyKey || draftConfig.dshModels?.[sid]) touchedSources.add(sid)
        }
        for (const old of prevCompat) {
          if (nextNames.has(old.name)) continue
          const baseName = String(old.name || '').replace(/-secondary$/, '')
          if (!touchedSources.has(baseName)) {
            pushEntry(old)
          }
        }
        // 网关配置交给本插件自己的生成器：结构化读入 → 自己序列化 → 原子写 + 备份
        // 若此前无 engine.yaml 且本插件也无任何可写兼容条目，则跳过避免创建空文件
        enginePlan = (engExisted || nextCompat.length > 0) ? nextCompat : null
      } catch (e) {
        if (e instanceof ControlError) throw e
        if (existsSync(enginePath)) throw e
      }
      const oldEngine = enginePlan ? await readEngine(enginePath) : null
      if (enginePlan) {
        const res = await applyCompat(enginePath, enginePlan)
        if (!res.ok) throw new Error('engine_write_failed: ' + (res.reason || 'unknown'))
      }
      try {
        await writeBatchAtomic(modelHome, writes)
      } catch (err) {
        if (enginePlan) {
          if (oldEngine === null) await rm(enginePath, { force: true })
          else await writeEngineAtomic(enginePath, oldEngine)
        }
        throw err
      }
      // 数据落盘成功后切换 OAuth 凭据文件挂载状态（引擎 fsnotify 热重载）
      for (const meta of PROVIDER_CATALOG) {
        if (meta.kind !== 'engine') continue
        await applyOAuthSlotMount(meta, amSources[meta.id])
      }
      // 若开启了「自动写回 DSH 服务商」，释放文件锁后再强制刷新渠道快照并原子对账写回 cordis.patch.yml
      if (draftConfig.autoSyncDsh === true) {
        pendingDshSync = {
          forceRefresh: true,
          configOverride: draftConfig,
          apikeyModelsOverride: draftApikeyModels,
          healthMaxTokensOverride: data.health?.maxTokens || {},
        }
      }
      return { ok: true }
    })
    if (pendingDshSync) {
      await syncDshIfEnabled(pendingDshSync)
    }
    return { ok: true }
  }

  function normalizeSourceId(rawId) {
    if (typeof rawId !== 'string' || !/^[a-z0-9-]{2,40}$/.test(rawId)) {
      throw new ControlError(400, 'bad_source_id', '提供商 id 不合法')
    }
    return rawId
  }

  function getOAuthMeta(sourceId) {
    return PROVIDER_CATALOG.find((s) => s.id === sourceId)
  }

  async function startOAuthLogin(sourceId) {
    const meta = getOAuthMeta(sourceId)
    if (!meta || meta.kind !== 'engine') throw new ControlError(400, 'unsupported_oauth', `「${meta?.label || sourceId}」不支持网页授权登录`)
    // 直连登录：由 core/engine-login.js 在本机直接请求各厂商官方接口（设备码 / 回调粘贴），
    // 不依赖官方 CLI，登录结果直接落到 auth 目录。
    if (!supportsEngineLogin(meta.id)) {
      throw new ControlError(501, 'engine_login_unsupported', `「${meta.label}」暂不支持网页授权登录`, '可在卡片里改用 API Key 或导入已有 OAuth 凭据 JSON。')
    }
    // 清理超过 30 分钟的旧会话
    for (const [k, v] of sessions) {
      if (v && v.createdAt && Date.now() - Date.parse(v.createdAt) > 30 * 60 * 1000) sessions.delete(k)
    }
    const id = randomBytes(12).toString('hex')
    const session = {
      id,
      sid: meta.id,
      label: meta.label,
      status: 'pending',
      url: '',
      userCode: '',
      needsPaste: false,
      pasteAny: meta.id === 'devin',
      account: '',
      error: '',
      createdAt: new Date().toISOString(),
    }
    sessions.set(id, session)
    try {
      const r = await startEngineLogin({ sid: meta.id, meta, authDir: fp('auth'), session })
      session.url = r.url || session.url
      session.userCode = r.userCode || ''
      session.needsPaste = !!r.needsPaste
      if (r.status === 'error') throw new Error(session.error || '登录发起失败')
      return { login: session }
    } catch (e) {
      sessions.delete(id)
      throw new ControlError(502, 'engine_login_failed', `「${meta.label}」登录发起失败：${e?.message || e}`)
    }
  }

  async function triggerAutoFailoverForApi (sourceId, info = {}) {
    const meta = PROVIDER_CATALOG.find((m) => m.id === sourceId)
    if (!meta) return { failover: false, active: 'primary' }
    const authDoc = await readAuthMethodsDoc()
    const entry = authDoc.sources?.[sourceId]
    const curActive = effectiveActive(entry)
    if (curActive !== 'primary' || entry?.autoFailover === false || !isSecondaryConfigured(entry)) {
      return { failover: false, active: curActive }
    }
    const status = Number(info?.status || 0)
    const text = String(info?.message || info?.code || JSON.stringify(info?.body || ''))
    let reason = null
    if (status === 401 || status === 403) reason = 'auto:401'
    else if (status === 429 || /insufficient_quota|quota[_ -]?exceeded|resource_exhausted|额度耗尽|配额不足|余额不足|欠费/i.test(text)) reason = 'auto:quota'
    if (!reason) return { failover: false, active: 'primary' }
    await syncEngineAndHome(({ authMethods, config }) => {
      if (!authMethods.sources) authMethods.sources = {}
      const prev = authMethods.sources[sourceId] || {}
      authMethods.sources[sourceId] = { ...prev, active: 'secondary', autoFailover: prev.autoFailover !== false, lastSwitchReason: reason, lastSwitchedAt: new Date().toISOString() }
      config.disabledSources = (config.disabledSources || []).filter((x) => x !== sourceId)
    })
    return { failover: true, active: 'secondary', reason, sourceId }
  }

  function guessSourceIdFromModel (modelId) {
    if (!modelId) return ''
    const s = String(modelId)
    if (s.includes('/')) return s.split('/')[0]
    for (const m of PROVIDER_CATALOG) {
      if (m.kind === 'engine' && Array.isArray(m.fallbackModels) && m.fallbackModels.includes(s)) return m.id
    }
    return ''
  }

  function quickChannelSnapshot (chDoc) {
    const isIsolated = !!(dshHome && resolve(dshHome).toLowerCase().startsWith(resolve(tmpdir()).toLowerCase()))
    const readJsonSyncSafe = (filePath) => {
      try {
        if (!filePath || !existsSync(filePath)) return null
        return JSON.parse(readFileSync(filePath, 'utf8'))
      } catch {
        return null
      }
    }
    const countJsonFiles = (dir) => {
      try {
        if (!existsSync(dir)) return 0
        return readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).length
      } catch {
        return 0
      }
    }
    const out = {}
    const ids = new Set([...CHANNELS_META.map((c) => c.id), 'workbuddy'])
    for (const id of ids) {
      let accounts = 0
      let models = 0
      let loggedIn = false
      const chEntry = chDoc?.channels?.[id] || {}
      const cMeta = CHANNEL_AUTH_META[id]
      const activeSlot = chEntry.active === 'secondary' && isChannelSlotConfigured(chEntry.secondary, cMeta?.defaultSecondary, id)
        ? chEntry.secondary
        : chEntry.primary
      if (activeSlot && !isAutoChannelMethod(activeSlot.method) && isChannelSlotConfigured(activeSlot, cMeta?.defaultPrimary, id)) {
        loggedIn = true
        accounts = Math.max(accounts, 1)
      }
      if (id === 'trae') {
        for (const reg of ['cn', 'ai']) {
          const j = readJsonSyncSafe(join(dshHome, `.trae-auth.${reg}.json`))
          if (j && Array.isArray(j.credentials)) accounts += j.credentials.length
        }
      } else if (id === 'workbuddy') {
        accounts += countJsonFiles(join(dshHome, 'workbuddy-vault', 'cn'))
        accounts += countJsonFiles(join(dshHome, 'workbuddy-vault', 'global'))
        if (!isIsolated && existsSync(join(homedir(), '.workbuddy', 'auth', 'workbuddy-desktop.info'))) {
          accounts = Math.max(accounts, 1)
        }
      } else if (id === 'codearts') {
        const j = readJsonSyncSafe(join(dshHome, '.codearts-accounts.json'))
        if (j && j.accounts && typeof j.accounts === 'object') accounts += Object.keys(j.accounts).length
      } else if (id === 'qoder') {
        const cand = [
          process.env.DSH_QODER_DATA_DIR ? resolve(process.env.DSH_QODER_DATA_DIR) : '',
          options.profileDir ? join(options.profileDir, '.dsh-qoder-connect') : '',
          join(dshHome, '.dsh-qoder-connect'),
        ].filter(Boolean)
        const qDir = cand.find((d) => existsSync(d)) || cand[0]
        if (qDir) {
          for (const f of ['.qoder-auth.json', '.qoder-global-auth.json']) {
            const j = readJsonSyncSafe(join(qDir, f))
            if (j && Array.isArray(j.credentials)) {
              accounts += j.credentials.filter((c) => c && c.pat).length
            }
          }
          const seenM = new Set()
          for (const f of ['.qoder-catalog.json', '.qoder-global-catalog.json']) {
            const j = readJsonSyncSafe(join(qDir, 'state', f))
            const entries = (j && j.entries) || {}
            for (const v of Object.values(entries)) {
              for (const m of (v?.models || [])) {
                if (m?.id && !/^auto$|[-_]auto$/i.test(String(m.id))) seenM.add(String(m.id))
              }
            }
          }
          models = seenM.size
        }
      } else if (id === 'officeace') {
        const j = readJsonSyncSafe(join(dshHome, '.huawei-connect', 'accounts.json'))
        if (j && j.accounts && typeof j.accounts === 'object') {
          accounts += Object.values(j.accounts).filter((a) => a && a.platform === 'officeace').length
        }
      } else if (id === 'meoo') {
        if (!isIsolated && existsSync(join(homedir(), '.meoo', 'credentials.json'))) {
          loggedIn = true
          accounts = Math.max(accounts, 1)
        }
      } else if (id === 'qwenwork') {
        if (!isIsolated && process.platform === 'win32') {
          const authFile = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'QwenWorkCN', 'auth-v2.dat')
          if (existsSync(authFile)) {
            loggedIn = true
            accounts = Math.max(accounts, 1)
          }
        }
      } else if (id === 'xiaohuanxiong') {
        if (!isIsolated) {
          const authFile = resolveRaccoonDesktopAuthPath()
          if (existsSync(authFile)) {
            loggedIn = true
            accounts = Math.max(accounts, 1)
          }
        }
      } else if (id === 'lobsterai') {
        if (!isIsolated) {
          const dbPath = process.platform === 'win32'
            ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'LobsterAI', 'lobsterai.sqlite')
            : process.platform === 'darwin'
              ? join(homedir(), 'Library', 'Application Support', 'LobsterAI', 'lobsterai.sqlite')
              : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'LobsterAI', 'lobsterai.sqlite')
          if (existsSync(dbPath)) {
            loggedIn = true
            accounts = Math.max(accounts, 1)
          }
        }
      }
      if (accounts > 0) loggedIn = true
      out[id] = { loggedIn, accounts, models }
    }
    return out
  }

  function summarizeChannelProbe (payload) {
    let signedIn = false
    const accKeys = new Set()
    const modelIds = new Set()
    let firstErr = ''
    const walk = (node, region = '') => {
      if (!node) return
      if (Array.isArray(node)) { node.forEach((x) => walk(x, region)); return }
      if (typeof node !== 'object') return
      const r = node.region || region
      if (typeof node.error === 'string' && node.error && !firstErr) firstErr = node.error
      if (typeof node.status === 'string' && /^(signed[_ -]?in|logged[_ -]?in)$/i.test(node.status)) signedIn = true
      if (Array.isArray(node.accounts)) {
        for (const a of node.accounts) {
          if (!a || typeof a !== 'object') continue
          const aid = a.id || a.accountId || a.userId || a.accountName || a.userName
          if (aid) accKeys.add(`${a.region || r}::${aid}`)
          if (a.error && !firstErr) firstErr = String(a.error)
        }
      }
      if (Array.isArray(node.models)) {
        for (const m of node.models) {
          const mid = typeof m === 'string' ? m : (m?.id || m?.name)
          if (mid) modelIds.add(String(mid))
        }
      }
      if (Array.isArray(node.platforms)) {
        for (const p of node.platforms) {
          if (p && Array.isArray(p.accounts) && p.accounts.length) signedIn = true
          walk(p, p?.region || r)
        }
      }
      if (node.data) walk(node.data, r)
    }
    walk(payload, '')
    if (!signedIn && accKeys.size > 0 && !firstErr) signedIn = true
    return { signedIn, accCount: accKeys.size, modelCount: modelIds.size, firstErr }
  }

  async function handle(method, rawPath, body, lang = 'zh') {
    const en = lang === 'en'
    const u = new URL(rawPath, 'http://127.0.0.1')
    const p = u.pathname
    const seg = p.split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s) } catch { return s } })

    if (method === 'GET' && p === '/original-accounts/status') {
      return ok({ sources: accounts.sources(), gateway: localGateway?.status() || null, autoSync: (await readJsonSafe(fp('config.json'), {}))?.autoSyncDsh === true })
    }
    if (method === 'POST' && seg[0] === 'original-accounts' && seg.length === 3 && isAccountProvider(seg[1])) {
      const [, id, action] = seg
      try {
        if (action === 'test') {
          if (body?.confirm !== true) return fail(400, 'confirm_required', '请确认发送测试消息，可能消耗账号额度')
          const model = body.model || ''
          const prompt = accountPrompt({ messages: [{ role: 'user', content: '请只回复 OK。' }] })
          return ok(await accounts.run(id, model, prompt))
        }
        const result = await accounts.action(id, action, body || {})
        if (['select', 'callback', 'disconnect', 'acp-config', 'acp-uninstall'].includes(action) && (await readJsonSafe(fp('config.json'), {}))?.autoSyncDsh) {
          const sync = await handle('POST', '/dsh/sync', {}, lang)
          if (sync.status >= 400) result.syncWarning = sync.body?.error?.message || 'DSH 同步失败'
        }
        return ok(result)
      } catch (err) {
        const e = accountError(err)
        return fail(e.status, 'account_request_failed', e.message)
      }
    }

    // ---- 商汤小浣熊官方 desktop_callback=loopback 本地回环网页授权登录（免 DevTools） ----
    if (seg[0] === 'channels' && seg[1] === 'xiaohuanxiong' && seg[2] === 'loopback-login') {
      const sub = seg[3] || ''
      const mgr = getRaccoonLoopbackLogin()
      if (method === 'GET' && sub === 'status') {
        return ok(mgr.status())
      }
      if (method === 'POST' && sub === 'cancel') {
        return ok(await mgr.cancel())
      }
      if (method === 'POST' && sub === 'start') {
        const wantSlot = body?.slot === 'secondary' ? 'secondary' : (body?.slot === 'primary' ? 'primary' : '')
        const res = await mgr.start({
          slotId: wantSlot,
          onSave: async ({ slotId, accessToken, refreshToken, nickname }) => {
            await withFileLock(modelHome, async () => {
              const doc = await readChannelAuthDoc()
              if (!doc.channels.xiaohuanxiong || typeof doc.channels.xiaohuanxiong !== 'object') doc.channels.xiaohuanxiong = {}
              const chDoc = doc.channels.xiaohuanxiong
              const pickSlot = slotId || (!isChannelSlotConfigured(chDoc.primary, 'local_app', 'xiaohuanxiong') || isAutoChannelMethod(chDoc.primary?.method) ? 'primary' : 'secondary')
              chDoc[pickSlot] = {
                method: 'web_loopback',
                token: accessToken,
                ...(refreshToken ? { refreshToken } : {}),
                label: nickname || '商汤小浣熊账号',
                verifiedAt: new Date().toISOString(),
              }
              if (!chDoc.active) chDoc.active = pickSlot
              await writeChannelAuthDoc(doc)
            })
            await syncChannelCheckin('xiaohuanxiong').catch(() => {})
          },
        })
        return ok(res)
      }
      return fail(404, 'not_found', '未知的回环登录接口')
    }

    // ---- GitHub Copilot RFC 8628 Device Code 一键设备码登录 ----
    if (seg[0] === 'channels' && seg[1] === 'github-copilot' && seg[2] === 'device-login') {
      const sub = seg[3] || ''
      if (method === 'GET' && sub === 'status') {
        return ok(safeCopilotDeviceStatus())
      }
      if (method === 'POST' && sub === 'cancel') {
        copilotDeviceSession = null
        return ok({ phase: 'cancelled', running: false, userCode: '', verificationUri: '', expiresAt: 0, interval: 5, message: '已取消设备码登录。', error: '' })
      }
      if (method === 'POST' && sub === 'start') {
        try {
          const started = await startCopilotDeviceLogin()
          copilotDeviceSession = {
            phase: 'waiting',
            running: true,
            deviceCode: started.deviceCode,
            userCode: started.userCode,
            verificationUri: started.verificationUri,
            expiresAt: Date.now() + (Number(started.expiresIn) || 900) * 1000,
            interval: Math.max(5, Number(started.interval) || 5),
            message: '请在浏览器打开授权页并输入上方设备码完成授权。',
            error: '',
          }
          return ok(safeCopilotDeviceStatus())
        } catch (e) {
          copilotDeviceSession = {
            phase: 'error', running: false, deviceCode: '', userCode: '', verificationUri: '', expiresAt: 0, interval: 5,
            message: '', error: String(e?.message || e),
          }
          return fail(502, 'copilot_device_start_failed', String(e?.message || e))
        }
      }
      if (method === 'POST' && sub === 'poll') {
        const s = copilotDeviceSession
        if (!s || !s.deviceCode) return ok(safeCopilotDeviceStatus())
        if (s.expiresAt && Date.now() >= s.expiresAt) {
          s.phase = 'expired'
          s.running = false
          s.deviceCode = ''
          s.message = '设备码已过期，请重新发起登录。'
          return ok(safeCopilotDeviceStatus())
        }
        try {
          const polled = await pollCopilotDeviceLogin({ deviceCode: s.deviceCode })
          if (polled.status === 'pending') {
            if (polled.interval && polled.interval > s.interval) s.interval = polled.interval
            return ok(safeCopilotDeviceStatus())
          }
          if (polled.status === 'error') {
            s.phase = 'error'
            s.running = false
            s.deviceCode = ''
            s.error = polled.description || polled.error || '授权失败'
            return ok(safeCopilotDeviceStatus())
          }
          // authorized
          s.deviceCode = ''
          s.phase = 'exchanging'
          await writeBatchAtomic(modelHome, [[fp('copilot-auth.json'), {
            oauthToken: polled.oauthToken,
            label: 'GitHub Copilot',
            updatedAt: new Date().toISOString(),
          }]], { keepBak: false })
          let modelsList = COPILOT_FALLBACK_MODELS.map((m) => ({ id: m.raw, name: m.displayName || m.raw }))
          try {
            const ex = await exchangeCopilotToken(polled.oauthToken, { force: true })
            const live = await fetchCopilotModels(ex.token, { baseUrl: ex.apiBase, force: true })
            if (live.length) modelsList = live.map((m) => ({ id: m.raw, name: m.displayName || m.raw }))
          } catch { /* keep fallback */ }
          await syncEngineAndHome(({ apikeyModels, config }) => {
            apikeyModels['github-copilot'] = { updatedAt: new Date().toISOString(), models: modelsList }
            config.disabledSources = (config.disabledSources || []).filter((x) => x !== 'github-copilot')
          })
          await refreshDirectProviders({ force: true }).catch(() => {})
          await syncDshIfEnabled({ forceRefresh: false }).catch(() => {})
          s.phase = 'done'
          s.running = false
          s.error = ''
          s.message = `GitHub Copilot 登录成功，已获取 ${modelsList.length} 个模型。`
          return ok({ ...safeCopilotDeviceStatus(), models: modelsList.length })
        } catch (e) {
          s.phase = 'error'
          s.running = false
          s.deviceCode = ''
          s.error = String(e?.message || e)
          return ok(safeCopilotDeviceStatus())
        }
      }
      return fail(404, 'not_found', '未知的 Copilot 设备码登录接口')
    }

    // ---- 网页登录·自动抓取（本机受控 Chrome/CDP） ----
    if (seg[0] === 'channels' && seg[2] === 'web-login' && seg[3] === 'auto') {
      const cid = seg[1]
      const cMeta = CHANNEL_AUTH_META[cid]
      if (!cMeta) return fail(404, 'unknown_channel', '未知渠道：' + cid)
      const sid = seg[4] || ''
      const sub = seg[5] || ''
      const defaultUrls = {
        trae: 'https://www.trae.cn', codearts: 'https://codearts.huaweicloud.com', qoder: 'https://qoder.com',
        officeace: 'https://officeclaw.huaweicloud.com', doubao: 'https://www.doubao.com',
        xiaohuanxiong: 'https://www.xiaohuanxiong.com', meoo: 'https://meoo.com', qwenwork: 'https://qwenwork.cn',
        lobsterai: 'https://lobsterai.youdao.com',
      }
      if (method === 'POST' && sid === 'start' && !sub) {
        try {
          const r = await startBrowserLogin({
            url: String((body && body.url) || defaultUrls[cid] || ''),
            label: cMeta.label,
            stateDir: fp('.weblogin'),
            allowedHosts: CHANNEL_SSO_HOSTS[cid] || [],
          })
          return ok({ session: r })
        } catch (e) {
          const code = (e && e.code) || 'browser_login_failed'
          const status = code === 'browser_timeout' || code === 'browser_no_port' ? 503 : 400
          return fail(status, code, (e && e.message) || String(e))
        }
      }
      if (method === 'POST' && sid && sub === 'capture') {
        try { return ok(await captureBrowserLogin(sid)) } catch (e) { return fail(400, (e && e.code) || 'capture_failed', (e && e.message) || String(e)) }
      }
      if (method === 'POST' && sid && sub === 'close') {
        return ok(closeBrowserLogin(sid))
      }
      return fail(400, 'bad_auto_route', '未知的自动抓取请求')
    }

    // ---- 状态与列表 ----
    // 网关配置文件（engine.yaml）状态：谁生成的、多少来源/模型
    if (method === 'GET' && p === '/engine') {
      const enginePath = fp('engine.yaml')
      const info = await engineInfo(enginePath)
      const data = await loadHomeData()
      const sec = (await readJsonSafe(fp('secrets.json'), {})) || {}
      const gwKey = String(sec.gatewayKey || process.env.DSH_MODEL_API_KEY || '').trim()
      return ok({ ...info, owned: info.generator === 'dsh-model-providers', autoSyncDsh: !!data.config?.autoSyncDsh, builtinGateway: localGateway ? localGateway.status() : null, gatewayKeyMasked: maskGatewayKey(gwKey) })
    }
    // 按需取出内置回环网关鉴权 Key（供用户在 DSH「模型 → 服务商」API key 框手动粘贴/替换，避免被动 GET 暴露明文）
    if (method === 'POST' && p === '/engine/gateway-key') {
      const sec = (await readJsonSafe(fp('secrets.json'), {})) || {}
      const key = String(sec.gatewayKey || '').trim() || await ensureGatewayKey(modelHome, { applyEnv: false })
      return ok({ ok: true, key, masked: maskGatewayKey(key), envName: 'DSH_MODEL_API_KEY' })
    }
    // Codex 单 API 聚合导入：全部已接入服务商通过 http://127.0.0.1:<port>/v1（wire_api = "responses"）一次性接入 Codex
    const codexCatalog = async (cfgPre = null) => {
      const snap = loadGatewaySnapshot(modelHome, dshHome, accounts)
      const bg = localGateway ? localGateway.status() : null
      const port = bg?.port || snap.port || 9934
      const models = await buildGatewayModelsList({ snapPre: snap, cfgPre })
      return { baseURL: `http://127.0.0.1:${port}/v1`, port, providers: snap.entries.length, providerNames: snap.entries.map((e) => e.name), models, gatewayKey: snap.gatewayKey, builtinGateway: bg }
    }
    const isCodexIsolated = () => !!(codexHome && resolve(codexHome).toLowerCase().startsWith(resolve(tmpdir()).toLowerCase()))
    const getLoopbackProxyStatus = async () => {
      const detect = codexProxyOps?.detectSystemProxy || (isCodexIsolated() ? async () => ({ enabled: false, server: '' }) : detectWindowsSystemProxy)
      const readNp = codexProxyOps?.readNoProxy || (isCodexIsolated() ? async () => '' : readUserNoProxy)
      const [sysProxy, npRaw] = await Promise.all([detect(), readNp()])
      const np = checkNoProxyStatus(npRaw)
      return {
        platform: process.platform,
        systemProxyEnabled: !!sysProxy?.enabled,
        systemProxyServer: String(sysProxy?.server || ''),
        noProxy: np.value,
        noProxyOk: np.ok,
        noProxyMissing: np.missing,
      }
    }
    const applyLoopbackNoProxy = async () => {
      if (codexProxyOps?.ensureNoProxy) return await codexProxyOps.ensureNoProxy()
      if (isCodexIsolated()) return { ok: true, changed: false, skipped: 'isolated', value: '' }
      return await ensureUserNoProxy()
    }
    if (method === 'GET' && p === '/codex/status') {
      const cfgNow = await readJsonSafe(fp('config.json'), {})
      const cat = await codexCatalog(cfgNow)
      const [st, loopbackProxy] = await Promise.all([
        readCodexStatus({ codexHome, modelHome, baseURL: cat.baseURL }),
        getLoopbackProxyStatus(),
      ])
      const codexModelMap = normalizeCodexModelMap(cfgNow?.codexModelMap)
      const codexReasoningMap = normalizeCodexReasoningMap(cfgNow?.codexReasoningMap)
      const codexSlots = await readCodexModelSlots({ codexHome, existingMap: codexModelMap })
      return ok({
        ...st,
        baseURL: cat.baseURL,
        providersCount: cat.providers,
        providerNames: cat.providerNames,
        modelsCount: cat.models.length,
        models: cat.models,
        gatewayKeyMasked: maskGatewayKey(cat.gatewayKey || process.env.DSH_MODEL_API_KEY || ''),
        builtinGateway: cat.builtinGateway,
        loopbackProxy,
        codexAliasToDefault: cfgNow?.codexAliasToDefault === true,
        codexDefaultModel: String(cfgNow?.codexDefaultModel || '').trim(),
        codexModelMap,
        codexReasoningMap,
        codexReasoningLevels: CODEX_REASONING_LEVELS,
        codexReasoningDefaults: DEFAULT_CODEX_REASONING_MAP,
        codexSlots,
        showCodexTab: cfgNow?.ui?.showCodexTab !== false,
      })
    }
    if (method === 'POST' && p === '/codex/model-map') {
      const nextMap = normalizeCodexModelMap(body?.map)
      await withFileLock(modelHome, async () => {
        const cfg = (await readJsonSafe(fp('config.json'), {})) || {}
        cfg.codexModelMap = nextMap
        await writeBatchAtomic(modelHome, [[fp('config.json'), cfg]])
      })
      const codexSlots = await readCodexModelSlots({ codexHome, existingMap: nextMap })
      return ok({ ok: true, codexModelMap: nextMap, codexSlots })
    }
    if (method === 'POST' && p === '/codex/reasoning-map') {
      const nextMap = normalizeCodexReasoningMap(body?.map)
      await withFileLock(modelHome, async () => {
        const cfg = (await readJsonSafe(fp('config.json'), {})) || {}
        if (Object.keys(nextMap).length) cfg.codexReasoningMap = nextMap
        else delete cfg.codexReasoningMap
        await writeBatchAtomic(modelHome, [[fp('config.json'), cfg]])
      })
      return ok({ ok: true, codexReasoningMap: nextMap })
    }
    if (method === 'GET' && p === '/orchestrator/config') {
      const cfg = await orchestrator.ensureLoaded()
      return ok({
        ok: true,
        config: cfg,
        runtimeReady: orchestrator.isHostReady(),
        runtimeMounted: orchestrator.isRuntimeMounted(),
      })
    }
    if (method === 'POST' && p === '/orchestrator/config') {
      const res = await orchestrator.updateConfig(body || {})
      return ok(res)
    }
    if (method === 'POST' && p === '/orchestrator/preset') {
      const res = await orchestrator.upsertPreset(body || {})
      if (!res.ok) return fail(res.status || 400, res.code || 'preset_failed', res.message || '保存预设失败')
      return ok(res)
    }
    if (method === 'DELETE' && seg[0] === 'orchestrator' && seg[1] === 'preset' && seg.length === 3) {
      const res = await orchestrator.deletePreset(seg[2])
      if (!res.ok) return fail(res.status || 400, res.code || 'preset_delete_failed', res.message || '删除预设失败')
      return ok(res)
    }
    if (method === 'GET' && p === '/orchestrator/models') {
      const force = u.searchParams.get('refresh') === '1'
      return ok(await orchestrator.listAvailableModels({ force }))
    }
    if (method === 'GET' && p === '/orchestrator/status') {
      await orchestrator.ensureLoaded()
      const sid = String(u.searchParams.get('session') || '').trim()
      return ok(orchestrator.getStatus(sid))
    }
    if (method === 'POST' && p === '/orchestrator/session') {
      const res = await orchestrator.setSessionState(body || {})
      if (!res.ok) {
        const msg = en && res.code === 'orchestrator_unconfigured'
          ? 'Configure both Planner and Executor models in Model provider hub -> Orchestrator first.'
          : (res.message || '更新会话编排状态失败')
        return fail(res.status || 400, res.code || 'orchestrator_session_failed', msg)
      }
      return ok(res)
    }
    if (method === 'GET' && p === '/vision-bridge/config') {
      await visionBridge.ensureLoaded()
      return ok(visionBridge.getStatus())
    }
    if (method === 'GET' && p === '/vision-bridge/models') {
      return ok(await buildVisionModelsCatalog())
    }
    if (method === 'POST' && p === '/vision-bridge/config') {
      const before = await visionBridge.ensureLoaded()
      const res = await visionBridge.updateConfig(body || {})
      const after = res.config
      const dshImpactChanged = (
        before.enabled !== after.enabled ||
        before.exposeImageToDsh !== after.exposeImageToDsh ||
        before.activePresetId !== after.activePresetId ||
        before.primaryFastModel !== after.primaryFastModel ||
        before.primaryDeepModel !== after.primaryDeepModel ||
        before.primaryModel !== after.primaryModel ||
        before.fallbackModel !== after.fallbackModel ||
        before.engineRoutingMode !== after.engineRoutingMode ||
        JSON.stringify(before.enabledEngines || []) !== JSON.stringify(after.enabledEngines || [])
      )
      if (dshImpactChanged) {
        await syncDshIfEnabled({ forceRefresh: false }).catch(() => {})
      }
      return ok(res)
    }
    if (method === 'POST' && p === '/vision-bridge/preset') {
      const before = await visionBridge.ensureLoaded()
      const res = await visionBridge.upsertPreset(body || {})
      if (!res.ok) return fail(res.status || 400, res.code || 'vision_preset_failed', res.message || '保存视觉预设失败')
      const after = res.config
      if (before.primaryFastModel !== after.primaryFastModel || before.primaryDeepModel !== after.primaryDeepModel || before.primaryModel !== after.primaryModel || before.fallbackModel !== after.fallbackModel) {
        await syncDshIfEnabled({ forceRefresh: false }).catch(() => {})
      }
      return ok(res)
    }
    if (method === 'DELETE' && seg[0] === 'vision-bridge' && seg[1] === 'preset' && seg.length === 3) {
      const before = await visionBridge.ensureLoaded()
      const res = await visionBridge.deletePreset(seg[2])
      if (!res.ok) return fail(res.status || 400, res.code || 'vision_preset_delete_failed', res.message || '删除视觉预设失败')
      const after = res.config
      if (before.primaryFastModel !== after.primaryFastModel || before.primaryDeepModel !== after.primaryDeepModel || before.primaryModel !== after.primaryModel || before.fallbackModel !== after.fallbackModel) {
        await syncDshIfEnabled({ forceRefresh: false }).catch(() => {})
      }
      return ok(res)
    }
    if (method === 'POST' && p === '/vision-bridge/test') {
      await visionBridge.ensureLoaded()
      const testRes = await visionBridge.testModel({ model: body?.model || '', detail: body?.detail || '' })
      return ok(testRes)
    }
    if (method === 'POST' && p === '/vision-bridge/test-engine') {
      await visionBridge.ensureLoaded()
      const testRes = await visionBridge.testEngine({ engine: body?.engine || '', detail: body?.detail || '' })
      return ok(testRes)
    }
    if (method === 'POST' && p === '/vision-bridge/cache/clear') {
      await visionBridge.ensureLoaded()
      return ok(await visionBridge.clearCache())
    }
    if (method === 'GET' && p === '/web-bridge/config') {
      await webBridge.ensureLoaded()
      return ok(webBridge.getStatus())
    }
    if (method === 'GET' && p === '/web-bridge/models') {
      return ok(await buildVisionModelsCatalog())
    }
    if (method === 'POST' && p === '/web-bridge/config') {
      await webBridge.ensureLoaded()
      return ok(await webBridge.updateConfig(body || {}))
    }
    if (method === 'POST' && p === '/web-bridge/test-search') {
      await webBridge.ensureLoaded()
      return ok(await webBridge.testSearch({
        query: body?.query || 'DeepSeek Harness',
        engine: body?.engine || '',
        platform: body?.platform || '',
        mode: body?.mode || '',
      }))
    }
    if (method === 'POST' && p === '/web-bridge/test-fetch') {
      await webBridge.ensureLoaded()
      return ok(await webBridge.testFetch({
        url: body?.url || '',
        query: body?.query || '',
        summarize: body?.summarize,
      }))
    }
    if (method === 'POST' && p === '/web-bridge/cache/clear') {
      await webBridge.ensureLoaded()
      return ok(await webBridge.clearCache())
    }
    if (method === 'GET' && p === '/token-saver/config') {
      await tokenSaver.ensureLoaded()
      await tokenSaver.listMemo()
      return ok(tokenSaver.getStatus())
    }
    if (method === 'GET' && p === '/token-saver/audit') {
      await tokenSaver.ensureLoaded()
      return ok(await tokenSaver.auditContextFiles({ workspaceDir: String(u.searchParams.get('workspaceDir') || body?.workspaceDir || '') }))
    }
    if (method === 'GET' && p === '/token-saver/memo') {
      await tokenSaver.ensureLoaded()
      return ok(await tokenSaver.listMemo())
    }
    if (method === 'GET' && p === '/token-saver/compact/preview') {
      await tokenSaver.ensureLoaded()
      return ok(tokenSaver.getCompactPreview(String(u.searchParams.get('session') || '')))
    }
    if (method === 'POST' && p === '/token-saver/config') {
      await tokenSaver.ensureLoaded()
      return ok(await tokenSaver.updateConfig(body || {}))
    }
    if (method === 'POST' && p === '/token-saver/alert/dismiss') {
      await tokenSaver.ensureLoaded()
      return ok(tokenSaver.dismissAlert(String(body?.id || 'all')))
    }
    if (method === 'POST' && p === '/token-saver/stats/reset') {
      await tokenSaver.ensureLoaded()
      return ok(tokenSaver.resetStats())
    }
    if (method === 'POST' && p === '/token-saver/profile/clear') {
      await tokenSaver.ensureLoaded()
      return ok(tokenSaver.clearProfile())
    }
    if (method === 'POST' && p === '/token-saver/compact/run') {
      await tokenSaver.ensureLoaded()
      const res = await tokenSaver.runCompactCheckpoint({
        sessionKey: String(body?.sessionKey || ''),
        summaryModel: String(body?.summaryModel || ''),
        keepRecentTurns: body?.keepRecentTurns,
      })
      if (!res.ok) return fail(400, 'compact_failed', res.error || '压缩失败')
      return ok(res)
    }
    if (method === 'POST' && p === '/token-saver/compact/clear') {
      await tokenSaver.ensureLoaded()
      return ok(await tokenSaver.clearCompactCheckpoint(String(body?.sessionKey || '')))
    }
    if (method === 'POST' && p === '/token-saver/memo') {
      await tokenSaver.ensureLoaded()
      const act = String(body?.action || 'save')
      if (act === 'delete') return ok(await tokenSaver.deleteMemo(body?.key || ''))
      if (act === 'search') return ok(await tokenSaver.searchMemo(body?.query || ''))
      return ok(await tokenSaver.saveMemo({ key: body?.key, value: body?.value, tags: body?.tags }))
    }
    if (method === 'POST' && p === '/codex/no-proxy') {
      const npRes = await applyLoopbackNoProxy()
      if (!npRes?.ok) return fail(400, npRes?.error || 'no_proxy_failed', npRes?.message || '写入 NO_PROXY 失败')
      const loopbackProxy = await getLoopbackProxyStatus()
      return ok({ ...npRes, loopbackProxy })
    }
    if (method === 'POST' && p === '/codex/sync') {
      const bg = localGateway ? await localGateway.start().catch(() => localGateway.status()) : null
      const cat = await codexCatalog()
      const sec = (await readJsonSafe(fp('secrets.json'), {})) || {}
      const key = String(sec.gatewayKey || '').trim() || await ensureGatewayKey(modelHome, { applyEnv: false })
      const requestedModel = String(body?.model || '').trim()
      const model = requestedModel || cat.models[0]?.id || ''
      if (accountOwner(model) && !bg?.running) return gatewayConflict()
      if (accountOwner(model) && !cat.models.some(m => m.id === model)) return fail(409, 'account_model_unavailable', '该账号模型未启用')
      const switchActive = body?.switchActive !== false
      const res = await syncToCodex({
        codexHome,
        modelHome,
        baseURL: cat.baseURL,
        bearerToken: key,
        model,
        switchActive,
      })
      if (!res.ok) return fail(400, res.error || 'codex_sync_failed', res.message || '导入 Codex 失败')
      let savedAlias = false
      let savedDefault = ''
      await withFileLock(modelHome, async () => {
        const cfg = (await readJsonSafe(fp('config.json'), {})) || {}
        if (typeof body?.aliasToDefault === 'boolean') cfg.codexAliasToDefault = body.aliasToDefault
        if (model) cfg.codexDefaultModel = model
        savedAlias = cfg.codexAliasToDefault === true
        savedDefault = String(cfg.codexDefaultModel || '').trim()
        await writeBatchAtomic(modelHome, [[fp('config.json'), cfg]])
      })
      let noProxyResult = null
      if (body?.ensureNoProxy === true) {
        const curLp = await getLoopbackProxyStatus()
        if (!curLp.noProxyOk) noProxyResult = await applyLoopbackNoProxy()
      }
      const [st, loopbackProxy] = await Promise.all([
        readCodexStatus({ codexHome, modelHome, baseURL: cat.baseURL }),
        getLoopbackProxyStatus(),
      ])
      return ok({
        ...st,
        ...res,
        baseURL: cat.baseURL,
        providersCount: cat.providers,
        providerNames: cat.providerNames,
        modelsCount: cat.models.length,
        models: cat.models,
        gatewayKeyMasked: maskGatewayKey(key),
        builtinGateway: bg || cat.builtinGateway,
        loopbackProxy,
        codexAliasToDefault: savedAlias,
        codexDefaultModel: savedDefault,
        ...(noProxyResult ? { noProxyResult } : {}),
      })
    }
    if (method === 'POST' && p === '/codex/unsync') {
      const res = await unsyncFromCodex({ codexHome, modelHome })
      const cat = await codexCatalog()
      const st = await readCodexStatus({ codexHome, modelHome, baseURL: cat.baseURL })
      return ok({ ...st, ...res, baseURL: cat.baseURL, providersCount: cat.providers, modelsCount: cat.models.length, models: cat.models })
    }
    // 「把模型同步进 DSH」：对比网关配置与 DSH 自己的模型清单，给出/执行对账补差
    const checkTcpPort = (port) => new Promise((res) => {
      const s = createConnection({ host: '127.0.0.1', port })
      s.setTimeout(500)
      s.on('connect', () => { s.destroy(); res(true) })
      s.on('error', () => res(false))
      s.on('timeout', () => { s.destroy(); res(false) })
    })
    const channelModelsPendingOf = (cfg, engProvs, extraProvs = []) => {
      const engSet = new Set([...engProvs.map((x) => x.id), ...extraProvs.map((x) => x.id)])
      const chIds = new Set(['trae', 'workbuddy', 'codearts', 'qoder', 'officeace', 'qwenwork', 'lobsterai', 'doubao', 'xiaohuanxiong', 'meoo'])
      const out = []
      const map = cfg?.dshModels && typeof cfg.dshModels === 'object' ? cfg.dshModels : {}
      for (const [sid, list] of Object.entries(map)) {
        if (!chIds.has(sid) || engSet.has(sid) || !Array.isArray(list) || !list.length) continue
        out.push({ id: sid, count: list.length })
      }
      return out
    }
    if (method === 'GET' && p === '/dsh/models') {
      let engineText = await readEngine(fp('engine.yaml'))
      if (!engineText) {
        await syncEngineAndHome(() => {}).catch(() => {})
        engineText = await readEngine(fp('engine.yaml'))
      }
      await refreshDirectProviders({ force: false }).catch(() => {})
      const extraProviders = channelExtraProviders(modelHome, dshHome, accounts)
      if (!engineText && !extraProviders.length) return fail(404, 'engine_missing', '还没有可同步的服务商，先添加一个 API Key 或登录渠道并勾选模型')
      const data = await loadHomeData()
      const modelMetaDoc = await readCombinedMetaDoc(data.apikeyModels)
      const bg = localGateway ? localGateway.status() : null
      const res = await syncToDsh({
        dshHome,
        profileDir: options.profileDir,
        engineText: engineText || '',
        extraProviders,
        gatewayPort: bg?.running ? bg.port : undefined,
        apply: false,
        modelContextMap: data.config?.dshModelContext || {},
        modelMetaDoc,
        healthMaxTokens: data.health?.maxTokens || {},
      })
      if (!res.ok) return fail(400, res.error || 'dsh_sync_failed', res.message || '同步检查失败')
      const engProvs = providersFromEngine(engineText || '', { modelContextMap: data.config?.dshModelContext || {}, modelMetaDoc, healthMaxTokens: data.health?.maxTokens || {} })
      const port = enginePortFromText(engineText || '')
      const gatewayListening = !!(bg?.running || bg?.external) || await checkTcpPort(port)
      return ok({ ...res, providers: engProvs.length + extraProviders.filter((e) => !engProvs.some((x) => x.id === e.id)).length, gatewayListening, builtinGateway: bg, channelModelsPending: channelModelsPendingOf(data.config, engProvs, extraProviders), autoSyncDsh: !!data.config?.autoSyncDsh })
    }
    if (method === 'POST' && p === '/dsh/sync') {
      let engineText = await readEngine(fp('engine.yaml'))
      if (!engineText) {
        await syncEngineAndHome(() => {}).catch(() => {})
        engineText = await readEngine(fp('engine.yaml'))
      }
      await refreshDirectProviders({ force: true }).catch(() => {})
      const extraProviders = channelExtraProviders(modelHome, dshHome, accounts)
      if (!engineText && !extraProviders.length) return fail(404, 'engine_missing', '还没有可同步的服务商，先添加一个 API Key 或登录渠道并勾选模型')
      const data = await loadHomeData()
      const modelMetaDoc = await readCombinedMetaDoc(data.apikeyModels)
      const metaOpts = { modelContextMap: data.config?.dshModelContext || {}, modelMetaDoc, healthMaxTokens: data.health?.maxTokens || {} }
      const bg = localGateway ? await localGateway.start().catch(() => localGateway.status()) : null
      if (!bg?.running && extraProviders.some(p => isAccountProvider(p.id))) return gatewayConflict()
      const res = await syncToDsh({ ...dshTarget(bg, extraProviders, metaOpts), engineText: engineText || '', apply: true, reconcile: true })
      if (!res.ok) return fail(400, res.error || 'dsh_sync_failed', res.message || '同步失败')
      const engProvs = providersFromEngine(engineText || '', metaOpts)
      const port = enginePortFromText(engineText || '')
      const gatewayListening = !!(bg?.running || bg?.external) || await checkTcpPort(port)
      return ok({ ...res, providers: engProvs.length + extraProviders.filter((e) => !engProvs.some((x) => x.id === e.id)).length, gatewayListening, builtinGateway: bg, channelModelsPending: channelModelsPendingOf(data.config, engProvs, extraProviders) })
    }
    // 「自动写回 DSH 服务商」开关：开启时启动内置免网关直连并写回全部 dsh-model-* 服务商（含 API Key 与已验证渠道）；关闭时全部清除并停止内置网关
    if (method === 'POST' && p === '/dsh/auto-sync') {
      const on = body?.on === true
      const saveAutoSync = () => withFileLock(modelHome, async () => {
        const cfg = (await readJsonSafe(fp('config.json'), {})) || {}
        cfg.autoSyncDsh = on
        await writeBatchAtomic(modelHome, [[fp('config.json'), cfg]])
      })
      if (on) {
        let engineText = await readEngine(fp('engine.yaml'))
        if (!engineText) {
          await syncEngineAndHome(() => {}).catch(() => {})
          engineText = await readEngine(fp('engine.yaml'))
        }
        const data = await loadHomeData()
        const modelMetaDoc = await readCombinedMetaDoc(data.apikeyModels)
        const metaOpts = { modelContextMap: data.config?.dshModelContext || {}, modelMetaDoc, healthMaxTokens: data.health?.maxTokens || {} }
        const extraProviders = (await refreshDirectProviders({ force: true }).catch(() => {}), channelExtraProviders(modelHome, dshHome, accounts))
        const bg = localGateway ? await localGateway.start().catch(() => localGateway.status()) : null
        if (!bg?.running && extraProviders.some(p => isAccountProvider(p.id))) return gatewayConflict()
        const sync = (engineText || extraProviders.length)
          ? await syncToDsh({ ...dshTarget(bg, extraProviders, metaOpts), engineText: engineText || '', apply: true, reconcile: true })
          : { ok: true, applied: false, added: 0, note: 'engine_missing' }
        if (!sync.ok) return fail(400, sync.error || 'dsh_sync_failed', sync.message || '自动写回失败')
        await saveAutoSync()
        return ok({ ok: true, autoSyncDsh: true, action: 'synced', builtinGateway: bg, sync })
      }
      await saveAutoSync()
      const bg = localGateway ? await localGateway.stop().catch(() => localGateway.status()) : null
      const unsync = await unsyncFromDsh({ dshHome, profileDir: options.profileDir })
      if (!unsync.ok) return fail(400, unsync.error || 'dsh_unsync_failed', unsync.message || '自动移除失败')
      return ok({ ok: true, autoSyncDsh: false, action: 'removed', builtinGateway: bg, unsync })
    }
    // 用本插件重新生成网关配置（接管文件头，内容与来源条目保持不变）
    if (method === 'POST' && p === '/engine/regenerate') {
      const enginePath = fp('engine.yaml')
      const res = await adoptOwnership(enginePath)
      if (!res.ok) return fail(res.reason === 'missing' ? 404 : 400, res.reason || 'regenerate_failed', res.reason === 'missing' ? '还没有网关配置文件，先添加一个来源即可生成' : '网关配置文件解析失败，已保持原文件不动')
      const info = await engineInfo(enginePath)
      return ok({ changed: !!res.changed, backup: res.backup || null, ...info })
    }
    if (method === 'GET' && (p === '/status' || p === '/sources')) {
      const sources = await getSourcesList(u.searchParams.get('refresh') === '1')
      if (p === '/sources') return ok(sources)
      const data = await loadHomeData()
      const port = Number(data.config?.port) || 9934
      return ok({
        sources,
        keys: formatManagedKeysList(data.keyItems, data.recs, { statsBucketFn: statsBucket }),
        stats: await buildStats(),
        endpoints: { local: `http://127.0.0.1:${port}/v1` },
      })
    }
    if (method === 'GET' && p === '/usage') return ok((await loadHomeData()).usage)
    // ---- 直连转发能力：/providers/refresh（按需刷新 channel-providers.json 快照） ----
    if (method === 'POST' && p === '/providers/refresh') {
      const refreshed = await refreshDirectProviders({ force: true }).catch((e) => ({ entries: [], error: String(e?.message || e) }))
      if (!refreshed?.error) await syncDshIfEnabled({ forceRefresh: false }).catch(() => {})
      return ok({ ok: !refreshed?.error, count: Array.isArray(refreshed?.entries) ? refreshed.entries.length : 0, updatedAt: refreshed?.updatedAt || '', ...(refreshed?.error ? { error: refreshed.error } : {}) })
    }
    // ---- 直连转发能力：/providers/status（读取 channel-providers.json 快照，任何异常都返回空表） ----
    if (method === 'GET' && p === '/providers/status') {
      await refreshDirectProviders({ force: false }).catch(() => {})
      const list = async (file) => {
        try {
          const doc = JSON.parse(await readFile(fp(file), 'utf8'))
          return Array.isArray(doc) ? doc : (Array.isArray(doc?.entries) ? doc.entries : [])
        } catch { return [] }
      }
      const snap = await list('channel-providers.json')
      const byName = new Map(snap.map((e) => [String(e.name), e]))
      const doubaoAcc = accounts.sources().find((a) => a.id === 'doubao')
      const known = [
        { id: 'qwenwork', label: '千问办公（国内）' },
        { id: 'qwenwork-global', label: '千问办公（国际）' },
        { id: 'trae', label: 'Trae（国内）' },
        { id: 'trae-global', label: 'Trae（国际）' },
        { id: 'qoder', label: 'Qoder（国内）' },
        { id: 'qoder-global', label: 'Qoder（国际）' },
        { id: 'xiaohuanxiong', label: '商汤小浣熊' },
        { id: 'comate', label: '百度 Comate' },
        { id: 'github-copilot', label: 'GitHub Copilot' },
        { id: 'kiro', label: 'Kiro (AWS)' },
        { id: 'doubao', label: '豆包工作' },
        { id: 'doubao-cdp', label: '豆包工作 CDP 桥' },
      ]
      return ok({
        items: known.map((k) => {
          if (k.id === 'doubao-cdp') {
            const hit = byName.get('doubao-cdp')
            return {
              id: 'doubao-cdp',
              label: k.label,
              direct: !!hit,
              adapter: hit ? 'doubao-cdp' : '',
              models: Array.isArray(hit?.models) ? hit.models.length : 0,
              modelPrefix: hit ? 'doubao-cdp/' : '',
              hint: hit
                ? '已通过豆包工作 CDP 桥接管（模型前缀 doubao-cdp/，可跟随界面档位或指定速度档/模型名）'
                : '未启用：在豆包「诊断 → 直连转发」中点击「打开豆包 CDP 浏览器」开启',
            }
          }
          if (k.id === 'doubao') {
            const ready = !!(doubaoAcc && doubaoAcc.enabled)
            return {
              id: k.id,
              label: k.label,
              direct: ready,
              adapter: ready ? 'account-openapi' : '',
              models: ready ? (1 + (doubaoAcc.selected?.length || 0)) : 0,
              modelPrefix: ready ? 'doubao/' : '',
              hint: ready
                ? '已接入：官方 OpenAPI 对话可用，签到走无头浏览器原生点击'
                : '签到可用（无头浏览器原生点击）；模型直连暂不支持',
            }
          }
          const hit = byName.get(k.id) || (k.id === 'trae' && byName.get('trae-cdp'))
          if (k.id === 'trae' && hit && hit.name === 'trae-cdp') {
            return {
              id: 'trae',
              label: k.label,
              direct: true,
              adapter: hit.adapterName || 'trae-cdp',
              models: Array.isArray(hit.models) ? hit.models.length : 0,
              modelPrefix: 'trae-cdp/',
              hint: '已通过 Trae CDP 桥接管（模型前缀 trae-cdp/，可在下方选择具体模型或勾选同步到 DSH 的模型）',
            }
          }
          return {
            id: k.id,
            label: k.label,
            direct: !!hit,
            adapter: hit?.adapterName || '',
            models: Array.isArray(hit?.models) ? hit.models.length : 0,
            modelPrefix: hit ? k.id + '/' : '',
            hint: hit
              ? (hit.adapterName ? '已接管：网关会按原生协议代发（支持 /v1/chat/completions 与 /v1/responses）' : '已接管：OpenAI 兼容直连')
              : (k.id === 'kiro'
                  ? '未启用：需配置凭据及 OpenAI 兼容网关地址（如 kiro2api）'
                  : '未启用：需要先在「账号」里登录或填凭据'),
          }
        }),
      })
    }
    // ---- 概览（新界面用：一行一个供应商 + 国内/国外分组，含 8 个独立渠道真实启用状态） ----
    // ---- 直连自测：/providers/selftest（走本机网关真发一次最小请求，验证「登录后到底能不能用」） ----
    if (method === 'POST' && p === '/providers/selftest') {
      const id = String(body?.id || '').trim()
      if (!/^[a-z0-9_-]{2,32}$/.test(id)) return fail(400, 'bad_channel', '渠道名不合法')
      await refreshDirectProviders({ force: false }).catch(() => {})
      let snap = []
      try {
        const doc = JSON.parse(await readFile(fp('channel-providers.json'), 'utf8'))
        snap = Array.isArray(doc) ? doc : (Array.isArray(doc?.entries) ? doc.entries : [])
      } catch { snap = [] }
      let hit = snap.find((e) => String(e.name) === id)
      let routeId = id
      if (!hit && id === 'trae') {
        hit = snap.find((e) => String(e.name) === 'trae-cdp')
        if (hit) routeId = 'trae-cdp'
      }
      if (!hit && id === 'doubao') {
        hit = snap.find((e) => String(e.name) === 'doubao-cdp')
        if (hit) routeId = 'doubao-cdp'
      }
      if (!hit || !Array.isArray(hit.models) || !hit.models.length) {
        return ok({ ok: false, code: 'not_ready', message: '这个渠道还没有可用的转发入口（未登录或未填凭据）。' })
      }
      const data = await loadHomeData()
      const port = Number(localGateway?.status()?.port || data.config?.port) || 9934
      const key = resolveInternalGatewayKey({ secrets: data.secrets, keyItems: data.keyItems })
      if (!key) return ok({ ok: false, code: 'no_gateway_key', message: '本机网关还没有密钥，先在「引擎」里生成。' })
      const model = String(hit.models[0]?.id || hit.models[0])
      const t0 = Date.now()
      const ac = new AbortController()
      const isCdp = routeId === 'trae-cdp' || routeId === 'doubao-cdp'
      const timer = setTimeout(() => { try { ac.abort() } catch { /* ignore */ } }, isCdp ? 150000 : 90000)
      try {
        const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
          body: JSON.stringify({ model: `${routeId}/${model}`, messages: [{ role: 'user', content: '只回答两个字：你好' }], max_tokens: 24, stream: false }),
          signal: ac.signal,
        })
        const text = await r.text()
        let doc = null
        try { doc = JSON.parse(text) } catch { doc = null }
        const reply = String(doc?.choices?.[0]?.message?.content || '').slice(0, 200)
        return ok({
          ok: r.ok,
          status: r.status,
          ms: Date.now() - t0,
          model: `${routeId}/${model}`,
          reply,
          message: r.ok ? ('转发正常，回复：' + (reply || '（空）')) : String(doc?.error?.message || text).slice(0, 300),
        })
      } catch (e) {
        return ok({ ok: false, code: 'timeout', ms: Date.now() - t0, message: '转发自测失败：' + String(e?.message || e) })
      } finally { clearTimeout(timer) }
    }
    /* ---- Trae CDP 桥：一键拉起 Trae 并开启调试端口 ---- */
    const buildTraeCdpStatusPayload = async () => {
      let st = { port: 0, running: false, url: '', exe: '', models: [], current: '' }
      try { st = await traeCdpStatus({ modelHome }) } catch (e) { st.error = String(e?.message || e) }
      let served = false
      try {
        const doc = JSON.parse(await readFile(fp('channel-providers.json'), 'utf8'))
        const list = Array.isArray(doc) ? doc : (Array.isArray(doc?.entries) ? doc.entries : [])
        served = list.some((e) => String(e.name) === 'trae-cdp')
      } catch { served = false }
      const cfg = (await readJsonSafe(fp('config.json'), {})) || {}
      const rawSel = cfg.dshModels && Object.prototype.hasOwnProperty.call(cfg.dshModels, 'trae-cdp') && Array.isArray(cfg.dshModels['trae-cdp'])
        ? cfg.dshModels['trae-cdp'].map((x) => String(x).startsWith('trae-cdp/') ? String(x).slice('trae-cdp/'.length) : String(x))
        : null
      const selSet = new Set(rawSel || [])
      const knownNames = new Set()
      const listItems = (st.models || []).map((m) => {
        knownNames.add(m.name)
        return {
          ...m,
          selectedForDsh: rawSel ? selSet.has(m.name) : m.selectable !== false,
        }
      })
      const soloItem = {
        name: 'trae-solo',
        badge: '跟随界面',
        rate: '',
        selectable: true,
        selectedForDsh: rawSel ? selSet.has('trae-solo') : true,
      }
      // 用户已勾选但当前下拉列表里没出现的模型也保留展示，方便取消勾选
      const extraSel = rawSel ? rawSel.filter((n) => n !== 'trae-solo' && !knownNames.has(n)).map((n) => ({ name: n, badge: '已选未列出', rate: '', selectable: true, selectedForDsh: true })) : []
      return {
        ...st,
        served,
        exposeTraeDirect: cfg.exposeTraeDirect === true,
        traeEnableEnterprise: cfg.traeEnableEnterprise === true,
        traeBackfillCacheUsage: cfg.traeBackfillCacheUsage === true,
        dshModels: rawSel,
        models: [soloItem, ...listItems, ...extraSel],
      }
    }
    if (method === 'GET' && p === '/providers/trae-cdp/status') {
      return ok(await buildTraeCdpStatusPayload())
    }
    if (method === 'POST' && p === '/providers/trae-cdp/open') {
      let r = null
      try { r = await openTraeCdp({}) } catch (e) { r = { ok: false, reason: String(e?.message || e) } }
      if (r?.ok) {
        // 用户显式开启 CDP 桥后持久化 traeCdpEnabled:true，保证离线重启后该通道仍在快照中（请求时自动拉起 Trae）
        await syncEngineAndHome(({ config }) => { config.traeCdpEnabled = true }).catch(() => {})
        await refreshDirectProviders({ force: true }).catch(() => {})
        if ((await readJsonSafe(fp('config.json'), {}))?.autoSyncDsh === true) await handle('POST', '/dsh/sync', {}, lang).catch(() => {})
        return ok({
          ok: true,
          already: !!r.already,
          launched: !!r.launched,
          port: r.port,
          url: r.url || '',
          message: r.already ? 'Trae 已在调试端口上，可直接作为通道使用。' : 'Trae 已启动并开启调试端口，通道已刷新。',
        })
      }
      const reason = r?.reason || 'unknown'
      const text = reason === 'trae_exe_not_found'
        ? '没找到 Trae 桌面端安装路径，请先安装 Trae CN。'
        : (reason === 'cdp_not_ready'
          ? 'Trae 已启动但调试端口未就绪，稍等几秒再点一次。'
          : ('启动失败：' + reason))
      return ok({ ok: false, code: reason, port: r?.port || 0, message: text })
    }
    if (method === 'POST' && p === '/providers/trae-cdp/models/refresh') {
      const r = await listTraeModels({ modelHome }).catch((e) => ({ ok: false, reason: String(e?.message || e), models: [] }))
      await refreshDirectProviders({ force: true }).catch(() => {})
      const payload = await buildTraeCdpStatusPayload()
      return ok({ ...payload, refreshOk: !!r.ok, reason: r.reason || '', message: r.ok ? ('已读取到 ' + (r.models?.length || 0) + ' 个 SOLO 模型，当前：' + (r.current || '未知')) : ('未读取到下拉列表（' + (r.reason || '请确认 Trae 已开启 CDP 且停在 SOLO 页') + '），已使用缓存列表') })
    }
    if (method === 'POST' && p === '/providers/trae-cdp/model') {
      const model = String(body?.model || '').trim()
      if (!model || model.length >= 120) return fail(400, 'bad_model', '请提供有效的模型名')
      const r = await selectTraeModel({ model, launch: true }).catch((e) => ({ ok: false, reason: String(e?.message || e) }))
      const { ok: bok, ...fields } = r || {}
      return ok({ ...fields, ok: bok === true, message: r?.message || (bok ? ('已切换 Trae 当前模型为：' + (r.current || model)) : ('切换失败：' + (r?.message || r?.reason || '未知原因'))) })
    }
    if (method === 'POST' && p === '/providers/trae-cdp/config') {
      const nextExpose = typeof body?.exposeTraeDirect === 'boolean' ? body.exposeTraeDirect : undefined
      const nextEnt = typeof body?.traeEnableEnterprise === 'boolean' ? body.traeEnableEnterprise : undefined
      const nextBackfill = typeof body?.traeBackfillCacheUsage === 'boolean' ? body.traeBackfillCacheUsage : undefined
      let nextModels
      if (body?.models === null) nextModels = null
      else if (Array.isArray(body?.models)) {
        const clean = [...new Set(body.models.map((x) => String(x || '').trim()).filter((x) => x && x.length < 120))].map((x) => x.startsWith('trae-cdp/') ? x : `trae-cdp/${x}`)
        nextModels = clean
      } else if (body?.models !== undefined) {
        return fail(400, 'bad_models', 'models 应为字符串数组或 null（恢复默认）')
      }
      lastProviderRefreshAt = 0
      await syncEngineAndHome(({ config }) => {
        if (nextExpose !== undefined) config.exposeTraeDirect = nextExpose
        if (nextEnt !== undefined) config.traeEnableEnterprise = nextEnt
        if (nextBackfill !== undefined) config.traeBackfillCacheUsage = nextBackfill
        if (!config.dshModels || typeof config.dshModels !== 'object') config.dshModels = {}
        if (nextModels !== undefined) {
          if (nextModels === null) delete config.dshModels['trae-cdp']
          else config.dshModels['trae-cdp'] = nextModels
        }
      })
      lastProviderRefreshAt = 0
      const sr = await handle('POST', '/dsh/sync', {}, lang).catch((e) => ({ error: 'sync_exception', message: String(e?.message || e) }))
      const after = (await readJsonSafe(fp('config.json'), {})) || {}
      return ok({
        ok: !sr?.error,
        exposeTraeDirect: after.exposeTraeDirect === true,
        traeEnableEnterprise: after.traeEnableEnterprise === true,
        traeBackfillCacheUsage: after.traeBackfillCacheUsage === true,
        dshModels: Array.isArray(after.dshModels?.['trae-cdp']) ? after.dshModels['trae-cdp'] : null,
        sync: sr,
        message: sr?.error
          ? ('已保存设置，但同步 DSH 模型清单失败：' + (sr.message || sr.error))
          : '已保存并同步到 DSH 模型选择器。',
      })
    }
    /* ---- 豆包工作 CDP 桥子路由 ---- */
    const doubaoCdpOut = await handleDoubaoCdpRoutes({ method, p, body, lang, ok, fail }, {
      modelHome, fp, readJsonSafe, syncEngineAndHome, refreshDirectProviders, handle,
      resetProviderRefresh: () => { lastProviderRefreshAt = 0 },
    })
    if (doubaoCdpOut) return doubaoCdpOut
    if (method === 'GET' && p === '/overview') {
      const data = await loadHomeData()
      const sources = await getSourcesList(false)
      const disabled = new Set(Array.isArray(data.config?.disabledSources) ? data.config.disabledSources : [])
      const haveIds = new Set(sources.map((s) => s.id))
      const chDoc = await readChannelAuthDoc()
      const allSources = [...sources]
      for (const cm of CHANNELS_META) {
        if (haveIds.has(cm.id)) continue
        const chEntry = chDoc.channels?.[cm.id] || {}
        const cMeta = CHANNEL_AUTH_META[cm.id]
        const activeSlot = chEntry.active === 'secondary' && isChannelSlotConfigured(chEntry.secondary, cMeta?.defaultSecondary, cm.id) ? chEntry.secondary : chEntry.primary
        const configured = !!(activeSlot && !isAutoChannelMethod(activeSlot.method) && isChannelSlotConfigured(activeSlot, cMeta?.defaultPrimary, cm.id))
        const enabled = !disabled.has(cm.id)
        allSources.push({
          id: cm.id,
          label: cm.label,
          kind: 'channel',
          login: 'link',
          stage: cm.stage || 'experimental',
          network: cm.network || 'cn_direct',
          authKind: cm.authKind || 'gateway',
          highlight: cm.highlight || '',
          pricing: cm.pricing,
          loggedIn: configured ? true : false,
          enabled,
          configuredEnabled: enabled,
          models: 0,
          account: '',
        })
      }
      const channelState = quickChannelSnapshot(chDoc)
      const snapDoc = await readJsonSafe(fp('credit-waste-snapshot.json'), { entries: {} })
      const liveCreditEntries = buildLiveCreditEntries(snapDoc)
      const providerHealthMap = providerHealth.snapshotAll()
      const recs = mergedGatewayRecs(data.recs)
      const u30 = ledgerUsage({ dshHome, range: '30d', extraRecs: recs }) || queryUsage({ recs, range: '30d' })
      const usageMap = {}
      for (const item of ((u30 && u30.byProvider) || [])) {
        const p = normalizeUsageProvider(item.provider)
        const base = baseChannelProviderId(p)
        const n = Number(item.requests) || 0
        usageMap[p] = (usageMap[p] || 0) + n
        if (base !== p) usageMap[base] = (usageMap[base] || 0) + n
      }
      const checkinIds = new Set([...CHANNEL_CHECKIN_IDS, ...((data.checkin && data.checkin.results) || []).filter((r) => r.state !== 'unsupported').map((r) => r.id)])
      return ok({
        ...buildOverview({
          sources: allSources,
          dshHome,
          hasClient: (id) => !!appForChannel(id),
          hasCheckin: (id) => checkinIds.has(id),
          selectedModels: (data.config && data.config.dshModels) || {},
          dshModelContext: (data.config && data.config.dshModelContext) || {},
          channelState,
          usageMap,
          liveCreditEntries,
          providerHealthMap,
        }),
        backendVersion: BACKEND_VERSION,
        accountChat: Object.fromEntries(accounts.sources().map(p => [p.id, {
          configured: p.configured, disabled: p.disabled, transport: p.transport,
          models: p.configured ? [{ id: p.model, name: p.label + ' · 默认助手' }, ...p.selected] : [],
          replied: p.configured ? p.last?.ok ?? null : null,
        }])),
        autoSyncDsh: !!data.config?.autoSyncDsh,
      })
    }
    // ---- 用量查询（总 / 分供应商 / 分模型 / 分时间段 / 自定义日期与周聚合） ----
    if (method === 'GET' && p === '/usage/query') {
      const data = await loadHomeData()
      const rng = u.searchParams.get('range') || '1d'
      const from = u.searchParams.get('from') || ''
      const to = u.searchParams.get('to') || ''
      const groupBy = u.searchParams.get('groupBy') || ''
      const recs = mergedGatewayRecs(data.recs)
      const base = {
        recs,
        provider: u.searchParams.get('provider') || '',
        model: u.searchParams.get('model') || '',
        from,
        to,
        groupBy,
      }
      if (!['1h', '1d', '7d', '30d', '12w', '12m', 'all', 'custom'].includes(rng)) return fail(400, 'invalid_range', '不支持的用量时间段')
      if (groupBy && !['hour', 'day', 'week'].includes(groupBy)) return fail(400, 'invalid_group', '不支持的聚合粒度')
      // 优先使用调用账本并合并尚未刷入账本的本机网关实时记录，无账本时回退 stats.json
      const ledger = ledgerUsage({ dshHome, range: rng, provider: base.provider, model: base.model, from, to, groupBy, extraRecs: recs })
      if (ledger) return ok(ledger)
      return ok(queryUsage({ ...base, range: rng }))
    }
    // ---- 减少积分浪费（实时快照 + 过期包裹 + 实测消耗速率） ----
    if (method === 'GET' && (p === '/credit/lines' || p.startsWith('/credit/lines?'))) {
      const forceRefresh = u.searchParams.get('refresh') === '1'
      const isIso = String(modelHome || '').replace(/\\/g, '/').toLowerCase().includes('/temp/') ||
        String(modelHome || '').replace(/\\/g, '/').toLowerCase().includes('/tmp/')
      const snapFile = fp('credit-waste-snapshot.json')
      if (forceRefresh || (!isIso && !existsSync(snapFile))) {
        const chIds = ['codearts', 'workbuddy', 'trae', 'qoder', 'qwenwork', 'lobsterai', 'officeace']
        const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('timeout')), ms)
          promise.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
        })
        await Promise.allSettled(chIds.map(async (cid) => {
          const res = await withTimeout(channelAccess().load(cid), 8000)
          cacheChannelCreditSnapshot(cid, res)
        }))
        if (pendingCreditPersist) await pendingCreditPersist.catch(() => {})
      }
      const data = await loadHomeData()
      const st = await readCreditSamples()
      const snapDoc = await readJsonSafe(snapFile, { entries: {} })
      const out = creditLines({ dshHome, samples: st.samples, liveEntries: buildLiveCreditEntries(snapDoc) })
      const cfg = data.config && data.config.creditRouter ? data.config.creditRouter : {}
      return ok({ ...out, lines: out.lines.map((line) => ({ ...line, pinned: cfg.pin === line.id })), config: { autoSwitch: false, pin: cfg.pin || '' } })
    }
    if (method === 'POST' && p === '/credit/config') {
      const b = body && typeof body === 'object' ? body : {}
      await syncEngineAndHome(({ config }) => {
        const cfg = config.creditRouter && typeof config.creditRouter === 'object' ? config.creditRouter : {}
        cfg.autoSwitch = false
        delete cfg.freeFallback
        if (typeof b.pin === 'string') cfg.pin = b.on === false ? '' : b.pin
        config.creditRouter = cfg
        for (const k of ['showWasteTab', 'showCodexTab', 'showRoutingTab', 'showGuardTab', 'showGatewayTab']) {
          if (typeof b[k] === 'boolean') config.ui = { ...(config.ui && typeof config.ui === 'object' ? config.ui : {}), [k]: b[k] }
        }
      })
      return ok({ saved: true })
    }
    // 读取 DSH 当前会话的模型选择（pending 优先，其次 lastUsed）
    function stripDshModelPrefix (v) {
      return String(v || '').trim().replace(/^dsh-model-/i, '')
    }
    function channelCreditTarget (providerId) {
      const key = stripDshModelPrefix(providerId).toLowerCase()
      if (!key) return null
      if (key === 'qwenwork') return { cid: 'qwenwork', region: 'cn' }
      if (key === 'lobsterai') return { cid: 'lobsterai', region: 'cn' }
      if (key === 'workbuddy' || key === 'workbuddy-cn') return { cid: 'workbuddy', region: 'cn' }
      if (key === 'workbuddy-global' || key === 'workbuddy-ai') return { cid: 'workbuddy', region: 'global' }
      if (key === 'trae' || key === 'trae-cn') return { cid: 'trae', region: 'cn' }
      if (key === 'trae-global' || key === 'trae-ai') return { cid: 'trae', region: 'global' }
      if (key === 'qoder' || key === 'qoder-cn') return { cid: 'qoder', region: 'cn' }
      if (key === 'qoder-global' || key === 'qoder-ai') return { cid: 'qoder', region: 'global' }
      if (key === 'codearts') return { cid: 'codearts', region: 'cn' }
      if (key === 'officeace') return { cid: 'officeace', region: 'cn' }
      if (key === 'meoo') return { cid: 'meoo', region: 'cn' }
      return null
    }
    function buildLiveCreditEntries (snapDoc) {
      const mergedMap = new Map()
      if (snapDoc && snapDoc.entries && typeof snapDoc.entries === 'object') {
        for (const [k, v] of Object.entries(snapDoc.entries)) {
          if (v && typeof v === 'object') mergedMap.set(k, v)
        }
      }
      for (const [, cached] of liveCreditCache.entries()) {
        if (cached && cached.line && cached.line.id) {
          const key = cached.line.sourceId || cached.line.id
          mergedMap.set(key, {
            ...cached.line,
            id: key,
            fetchedAt: cached.line.fetchedAt || (cached.ts ? new Date(cached.ts).toISOString() : null),
          })
        }
      }
      return [...mergedMap.values()]
    }
    async function fetchLiveChannelCredit (pid, forceRefresh) {
      const target = channelCreditTarget(pid)
      if (!target) return null
      const k = `${target.cid}:${target.region}`
      if (!forceRefresh) {
        const cached = liveCreditCache.get(k)
        if (cached) {
          const ttl = cached.ok ? LIVE_CREDIT_TTL_MS : LIVE_CREDIT_FAIL_TTL_MS
          if (Date.now() - cached.ts < ttl) {
            return {
              line: cached.line ? {
                ...cached.line,
                sourceId: pid || target.cid,
                fetchedAt: cached.line.fetchedAt || (cached.ts ? new Date(cached.ts).toISOString() : null),
              } : null,
              account: cached.account || '',
            }
          }
        }
      }
      if (liveCreditInflight.has(k)) return liveCreditInflight.get(k)
      const task = (async () => {
        try {
          const res = await channelAccess().load(target.cid)
          cacheChannelCreditSnapshot(target.cid, res)
          const extracted = extractLiveChannelCredit(res, target.cid, target.region, pid)
          liveCreditCache.set(k, { ...extracted, ok: !!extracted.line, ts: Date.now() })
          return extracted
        } catch {
          const miss = { line: null, account: '', ok: false, ts: Date.now() }
          liveCreditCache.set(k, miss)
          return { line: null, account: '' }
        } finally {
          liveCreditInflight.delete(k)
        }
      })()
      liveCreditInflight.set(k, task)
      return task
    }
    async function readCurrentModelSelection(sessionId) {
      try {
        if (!dshHome) return null
        const dir = join(dshHome, 'storages', 'session_projcache', 'sessions')
        const readOne = async (file) => {
          try {
            const j = JSON.parse(await readFile(join(dir, file), 'utf8'))
            const rows = j && j.record && j.record.rows
            const ms = rows && rows.modelSelection && rows.modelSelection.val
            if (!ms) return null
            const s2 = (ms.pending && ms.pending.provider) ? ms.pending : (ms.lastUsed || null)
            if (s2 && s2.provider) return { provider: String(s2.provider), model: String(s2.model || '') }
          } catch { /* ignore */ }
          return null
        }
        const sid = String(sessionId || '').replace(/^session-/, '')
        if (/^[A-Za-z0-9_-]{1,128}$/.test(sid)) {
          const one = await readOne('session-' + sid + '.json')
          if (one) return one
        }
        // 没有会话号（例如刚打开页面、胶囊先渲染）时，取最近改动过的会话文件，避免弹窗没有供应商
        const names = (await readdir(dir)).filter((f) => /^session-[A-Za-z0-9_-]{1,128}\.json$/.test(f))
        const files = []
        for (const f of names) {
          try { const s = await stat(join(dir, f)); files.push({ f, m: s.mtimeMs }) } catch { /* ignore */ }
        }
        files.sort((a, b) => b.m - a.m)
        for (const it of files.slice(0, 8)) {
          const got = await readOne(it.f)
          if (got) return got
        }
        return null
      } catch { /* ignore */ }
      return null
    }
    // ---- 当前关注供应商的剩余积分（输入框胶囊用） ----
    if (method === 'GET' && (p === '/credit/current' || p.startsWith('/credit/current?'))) {
      const forceRefresh = u.searchParams.get('refresh') === '1'
      const config = (await readJsonSafe(fp('config.json'), {})) || {}
      const st = await readCreditSamples()
      const snapDoc = await readJsonSafe(fp('credit-waste-snapshot.json'), { entries: {} })
      const out = creditLines({ dshHome, samples: st.samples, liveEntries: buildLiveCreditEntries(snapDoc) })
      const lines = Array.isArray(out.lines) ? out.lines : []
      const cfg = (config && config.creditFocus) || {}
      const hit = (v) => {
        const key = String(v || '').toLowerCase()
        if (!key) return null
        const exact = lines.find((x) => x && (x.sourceId === v || x.id === v))
        if (exact) return exact
        // 模型选择里的 provider 可能是 trae-global / codearts 等变体，做一次前缀匹配（严格隔离国内与国际变体）
        const isGlobalKey = /-(?:global|ai)$/i.test(key)
        return lines.find((x) => {
          const sid = String((x && (x.sourceId || x.id)) || '').toLowerCase()
          if (!sid) return false
          const isGlobalSid = /-(?:global|ai)$/i.test(sid)
          if (isGlobalKey !== isGlobalSid) return false
          return key === sid || key.startsWith(sid + '-') || sid.startsWith(key + '-')
        }) || null
      }
      const qpProvider = String(u.searchParams.get('provider') || '').trim()
      const qpModel = String(u.searchParams.get('model') || '').trim()
      const sel = (qpProvider || (qpModel && qpModel.includes('/')))
        ? { provider: qpProvider || qpModel.split('/')[0], model: qpModel }
        : await readCurrentModelSelection(u.searchParams.get('session'))
      const routeId = accountOwner(sel?.model) || (sel?.provider?.startsWith('dsh-model-') ? sel.provider.slice(10) : '')
      const isExplicitAccountModel = typeof sel?.model === 'string' && /(?:-account-agent$|\/account-agent$|\/account\/)/.test(sel.model.trim())
      if (isExplicitAccountModel && isAccountProvider(routeId)) {
        // Explicit account-agent routes cannot establish which OAuth/CLI user's quota a chat consumed.
        return ok({ provider: routeId, selectionProvider: routeId, model: sel.model, accountChat: true,
          line: null, account: '', today: null, quotaVerified: false, focus: cfg.provider || '',
          showWasteTab: config?.ui?.showWasteTab !== false,
          showCodexTab: config?.ui?.showCodexTab !== false,
          showRoutingTab: config?.ui?.showRoutingTab !== false,
          showGuardTab: config?.ui?.showGuardTab !== false,
          showGatewayTab: config?.ui?.showGatewayTab !== false })
      }
      const rawPid = sel ? sel.provider : ''
      const pid = stripDshModelPrefix(rawPid)
      let pick = pid ? (hit(pid) || null) : null
      const ui = (config && config.ui) || {}
      let account = (pick && pick.account) || ''
      const hasLiveTarget = !!(pid && channelCreditTarget(pid))
      if (pid && (forceRefresh || hasLiveTarget || !pick)) {
        const live = await fetchLiveChannelCredit(pid, forceRefresh)
        if (live && live.line) {
          pick = pick ? { ...pick, ...live.line, account: live.account || live.line.account || pick.account || '' } : live.line
        }
        if (!account && live && live.account) account = live.account
      }
      if (!account && pid) {
        // 仅读本地缓存文件拿账号名，绝不在高频轮询接口里触发上游 HTTP
        account = readAccountName({ dshHome, provider: pid })
      }
      const today = pid ? readDailyUsage({ dshHome, provider: pid }) : null
      const fetchedAt = (pick && pick.fetchedAt) || null
      return ok({
        line: pick ? { ...pick, account: account || pick.account || '' } : null,
        provider: pid,
        account,
        fetchedAt,
        today,
        focus: cfg.provider || '',
        model: sel ? sel.model : '',
        selectionProvider: rawPid,
        showWasteTab: ui.showWasteTab !== false,
        showCodexTab: ui.showCodexTab !== false,
        showRoutingTab: ui.showRoutingTab !== false,
        showGuardTab: ui.showGuardTab !== false,
        showGatewayTab: ui.showGatewayTab !== false,
      })
    }
    if (method === 'POST' && p === '/credit/focus') {
      const b = body && typeof body === 'object' ? body : {}
      await syncEngineAndHome(({ config }) => {
        config.creditFocus = { provider: typeof b.provider === 'string' ? b.provider : '' }
      })
      return ok({ saved: true })
    }
    // ---- 批量选择模型（按供应商保存） ----
    if (method === 'POST' && /^\/sources\/[^/]+\/models\/select$/.test(p)) {
      const sid = seg[1]
      const selList = await getSourcesList(false)
      const selArr = Array.isArray(selList) ? selList : (selList && Array.isArray(selList.sources) ? selList.sources : [])
      const known = new Set(selArr.map((x) => x && x.id).filter(Boolean))
      for (const c of ['trae', 'workbuddy', 'codearts', 'qoder', 'officeace', 'doubao', 'xiaohuanxiong', 'meoo', 'qwenwork', 'lobsterai']) known.add(c)
      if (!known.has(sid)) return fail(404, 'unknown_source', '未知来源：' + sid)
      const mode = String((body && body.mode) || 'set')
      if (!['set','clear'].includes(mode)) return fail(400, 'bad_mode', '未知模型选择操作')
      return handle('POST', '/sources/' + sid + '/models', { models: mode === 'clear' ? [] : body?.models }, lang)
    }
    if (method === 'GET' && p === '/stats') return ok(await buildStats())
    if (method === 'GET' && p === '/requests') {
      const data = await loadHomeData()
      const items = mergedGatewayRecs(data.recs).slice(-300).reverse().map((r) => ({
        at: new Date(Number(r.t)).toISOString(),
        key: r.k || '',
        source: r.p || '',
        model: r.m || '',
        latencyMs: Number(r.l) || 0,
        inputTokens: Number(r.i) || 0,
        outputTokens: Number(r.o) || 0,
        cachedTokens: Number(r.c) || 0,
        failed: !!r.f,
      }))
      return ok(items)
    }
    const keyRouteRes = await handleGatewayKeyRoutes({
      method, p, seg, query: u.searchParams, body, modelHome, loadHomeData,
      buildStatsBucket: statsBucket, onKeysChanged: () => invalidateGatewaySnapshotCache(), ok, fail,
    })
    if (keyRouteRes !== undefined) return keyRouteRes
    if (method === 'GET' && p === '/endpoints') {
      const config = (await readJsonSafe(fp('config.json'), {})) || {}
      const port = Number(config?.port) || 9934
      return ok({ local: `http://127.0.0.1:${port}/v1` })
    }
    if (method === 'GET' && p === '/failures') {
      const data = await loadHomeData()
      const failed = mergedGatewayRecs(data.recs).filter((r) => r.f).slice(-50).reverse().map((r) => ({
        at: new Date(Number(r.t)).toISOString(),
        model: r.m || '',
        source: r.p || '',
        status: 0,
        message: '请求失败（来自本地调用统计）',
        kind: 'upstream',
        advice: '可在模型选择里点「测一下」定位具体原因',
      }))
      return ok(failed)
    }
    if (method === 'GET' && p === '/models/health') {
      const data = await loadHomeData()
      return ok({ showBroken: !!data.health.showBroken, proof: data.health.proof || {}, broken: data.health.broken || {} })
    }
    if (method === 'POST' && p === '/models/health/restore') {
      const model = typeof body?.model === 'string' ? body.model : ''
      if (!model) return fail(400, 'bad_model', '缺少模型 id')
      await withFileLock(modelHome, async () => {
        const h = await readJsonSafe(fp('model-health.json'), { broken: {}, proof: {} })
        if (h.broken) delete h.broken[model]
        await writeBatchAtomic(modelHome, [[fp('model-health.json'), h]], { keepBak: true })
      })
      return ok({ ok: true, model })
    }
    if (method === 'POST' && p === '/models/health/show-broken') {
      const show = !!body?.show
      await withFileLock(modelHome, async () => {
        const h = await readJsonSafe(fp('model-health.json'), { broken: {}, proof: {} })
        h.showBroken = show
        await writeBatchAtomic(modelHome, [[fp('model-health.json'), h]], { keepBak: true })
      })
      return ok({ ok: true, showBroken: show })
    }
    if (method === 'POST' && p === '/models/health/check') {
      return ok({ ok: false, results: [], message: en ? 'Health check service is offline; showing cached status.' : '在线测速服务未在运行，已展示本地缓存的健康状态。' })
    }

    // ---- 主用 / 备用双登录方式（auth-methods） ----
    if (seg[0] === 'sources' && seg[1] && seg[2] === 'auth-methods') {
      const sid = normalizeSourceId(seg[1])
      const meta = PROVIDER_CATALOG.find((m) => m.id === sid) || (sid.startsWith('custom-') ? { id: sid, label: sid, kind: 'apikey', login: 'key', base: '' } : null)
      if (!meta) return fail(404, 'unknown_source', '未知的提供商：' + sid)
      const sub = seg[3] || ''
      const data = await loadHomeData()
      const authDoc = await readAuthMethodsDoc()

      const presentPublic = async () => {
        const afterDoc = await readAuthMethodsDoc()
        const afterData = await loadHomeData()
        const engineFiles = meta.filePrefix ? (await listEngineAuthFiles(meta.filePrefix, true)) : []
        const pub = buildPublicAuthMethods(meta, afterData, afterDoc, engineFiles)
        const isIsoAuth = /\/(?:temp|tmp)\/|dmp-test-/i.test(String(modelHome || '').replace(/\\/g, '/'))
        const credHomeAuth = isIsoAuth ? modelHome : homedir()
        if (sid === 'github-copilot' && !pub.primary.configured) {
          const c = await readCopilotCredentials({ modelHome, home: credHomeAuth }).catch(() => null)
          if (c?.oauthToken) {
            pub.primary.configured = true
            pub.primary.maskedAccount = c.label || maskSecret(c.oauthToken)
            pub.primary.detail = `已通过 ${c.source || 'OAuth'} 授权`
          }
        } else if (sid === 'comate' && !pub.primary.configured) {
          const c = await readComateCredentials({ modelHome, home: credHomeAuth }).catch(() => null)
          if (c?.token) {
            pub.primary.configured = true
            pub.primary.maskedAccount = c.label || maskSecret(c.token)
            pub.primary.detail = `已通过 ${c.source || 'License'} 登录`
          }
        } else if (sid === 'kiro' && !pub.primary.configured) {
          const c = await readKiroCredentials({ modelHome, home: credHomeAuth }).catch(() => null)
          if (c?.accessToken) {
            pub.primary.configured = true
            pub.primary.maskedAccount = c.label || maskSecret(c.accessToken)
            if (c.baseUrl) pub.primary.baseUrl = c.baseUrl
            pub.primary.detail = `已通过 ${c.source || 'SSO'} 读取凭据`
          }
        }
        if (meta.allowEmptyKey && !pub.primary.configured && afterData.apikeys?.[sid]?.allowEmptyKey) {
          pub.primary.configured = true
          pub.primary.maskedAccount = '免 Key 模式'
          pub.primary.baseUrl = afterData.apikeys[sid].base || meta.base || ''
        }
        if (meta.kind === 'workbuddy' && pub.primary.method === 'vault') {
          const vt = await readWorkbuddyVaultToken(sid)
          const catKey = sid === 'workbuddy-ai' ? 'ai' : 'cn'
          const cat = await readJsonSafe(fp('workbuddy', 'catalog-' + catKey + '.json'), null)
          pub.primary.configured = !!(vt || cat?.signedIn)
          if (vt?.nickname) pub.primary.maskedAccount = vt.nickname
          else if (vt?.token) pub.primary.maskedAccount = maskSecret(vt.token)
        }
        return pub
      }

      if (method === 'GET' && seg.length === 3) return ok(await presentPublic())

      if (method === 'POST' && sub === 'secondary' && seg.length === 4) {
        const rawMethod = body?.method !== undefined ? String(body.method) : (meta.kind === 'local' ? 'remote' : meta.kind === 'workbuddy' ? 'token' : 'apikey')
        if (!['apikey', 'token', 'local', 'remote', 'oauth'].includes(rawMethod)) {
          return fail(400, 'invalid_method', '备用方式 method 只支持 apikey / token / local / remote / oauth')
        }
        if ((rawMethod === 'local' || rawMethod === 'remote' || rawMethod === 'oauth') && meta.kind !== 'local' && meta.kind !== 'engine') {
          return fail(400, 'invalid_method', '该来源不支持此备用方式')
        }
        if (rawMethod === 'oauth') {
          if (meta.kind !== 'engine') return fail(400, 'invalid_method', '仅 OAuth 订阅来源支持 OAuth 备用')
          const prevSec = (await readAuthMethodsDoc()).sources?.[sid]?.secondary
          if (prevSec?.method !== 'oauth' || !isSecondaryConfigured({ secondary: prevSec })) {
            return fail(400, 'missing_oauth_snapshot', '尚未导入或登录备用 OAuth 凭据，请使用发起备用 OAuth 登录或导入 OAuth JSON')
          }
          await syncEngineAndHome(({ authMethods }) => {
            if (!authMethods.sources) authMethods.sources = {}
            const prev = authMethods.sources[sid] || {}
            authMethods.sources[sid] = { ...prev, autoFailover: prev.autoFailover !== false, secondary: { ...(prev.secondary || {}), method: 'oauth' } }
          })
          const pub = await presentPublic()
          return ok({ ok: true, active: pub.active, secondary: pub.secondary, authMethods: pub })
        }
        const key = typeof body?.key === 'string' ? body.key.trim() : ''
        if (rawMethod === 'remote') {
          if (key && /\s/.test(key)) return fail(400, 'invalid_key', 'API key 不能包含空格')
        } else if (rawMethod !== 'local') {
          if (!key || /\s/.test(key) || key.length < 8) {
            return fail(400, 'invalid_key', '备用 Key / 令牌格式不对：不能为空、不能含空格且至少 8 位')
          }
        } else if (key && (/\s/.test(key) || key.length < 4)) {
          return fail(400, 'invalid_key', 'API key 不能包含空格')
        }
        const rawBase = body?.baseUrl !== undefined && body?.baseUrl !== null ? String(body.baseUrl).trim() : ''
        if ((rawMethod === 'local' || rawMethod === 'remote') && !rawBase) {
          return fail(400, 'invalid_base_url', '备用服务地址（baseUrl）必填')
        }
        if (rawBase && !validHttpBase(rawBase)) {
          return fail(400, 'invalid_base_url', '备用接口地址不合法：需以 http:// 或 https:// 开头')
        }
        const cleanBase = rawBase ? rawBase.replace(/\/+$/, '') : ''
        const defaultBase = meta.id === 'opencode' ? OPENCODE_BASE : (ENGINE_BASE_URLS[sid] || (NON_OPENAI_COMPAT_ENGINE.has(sid) ? '' : meta.base) || '')
        if (rawMethod === 'apikey' && !cleanBase && !defaultBase) {
          return fail(400, 'invalid_base_url', '该来源必须填写备用接口地址（baseUrl）')
        }
        const effectiveBase = cleanBase || defaultBase
        if (effectiveBase) {
          const guard = await guardOutboundUrl(effectiveBase, { allowPrivate: rawMethod === 'local' && meta.kind === 'local' && !key })
          if (!guard.ok) return fail(400, guard.code, guard.message)
          if (key && new URL(effectiveBase).protocol !== 'https:') {
            return fail(400, 'https_required', '携带备用凭据的地址必须使用 HTTPS')
          }
        }
        let verifiedAt = null
        let models = []
        if ((rawMethod === 'apikey' || rawMethod === 'remote') && body?.verify !== false) {
          const probe = await fetchJsonWithTimeout(effectiveBase + '/models', { headers: { authorization: 'Bearer ' + key, accept: 'application/json' } }, 15000).catch((e) => ({ ok: false, status: 0, error: e }))
          if (!probe.ok) {
            return fail(400, 'key_verify_failed', '用这把备用 key 读取模型列表失败（' + (probe.status ? 'HTTP ' + probe.status : '网络连接失败') + '）', '请检查备用 key 是否正确、是否过期，以及接口地址能否正常访问')
          }
          const list = Array.isArray(probe.data?.data) ? probe.data.data : Array.isArray(probe.data?.models) ? probe.data.models : []
          models = list.map((m) => normalizeRawModelId(sid, String(typeof m === 'string' ? m : m?.id || ''))).filter(Boolean)
          verifiedAt = new Date().toISOString()
        } else if (body?.verify !== false && effectiveBase) {
          const probe = await fetchJsonWithTimeout(effectiveBase + '/models', { headers: { ...(key ? { authorization: 'Bearer ' + key } : {}), accept: 'application/json' } }, 2500).catch(() => null)
          if (probe?.ok) {
            const list = Array.isArray(probe.data?.data) ? probe.data.data : Array.isArray(probe.data?.models) ? probe.data.models : []
            models = list.map((m) => normalizeRawModelId(sid, String(typeof m === 'string' ? m : m?.id || ''))).filter(Boolean)
            verifiedAt = new Date().toISOString()
          }
        }
        await syncEngineAndHome(({ authMethods, config, current }) => {
          if (!authMethods.sources || typeof authMethods.sources !== 'object') authMethods.sources = {}
          const prev = authMethods.sources[sid] || {}
          const entry = { ...(prev.secondary || {}), method: rawMethod, key, baseUrl: effectiveBase, label: typeof body?.label === 'string' && body.label.trim() ? body.label.trim() : (prev.secondary?.label || meta.label + ' 备用') }
          if (models.length) entry.models = models
          else if (prev.secondary?.models) entry.models = prev.secondary.models
          if (verifiedAt) entry.verifiedAt = verifiedAt
          authMethods.sources[sid] = { ...prev, active: prev.active || 'primary', autoFailover: prev.autoFailover !== false, secondary: entry }
          if (meta.kind === 'local' && !Object.prototype.hasOwnProperty.call(authMethods.sources[sid], 'primaryLocalBackup')) {
            authMethods.sources[sid].primaryLocalBackup = current.localServers?.[sid] || null
          }
          config.disabledSources = (config.disabledSources || []).filter((x) => x !== sid)
        })
        const pub = await presentPublic()
        return ok({ ok: true, active: pub.active, secondary: pub.secondary, authMethods: pub })
      }

      if (method === 'POST' && sub === 'active' && seg.length === 4) {
        const target = String(body?.active || '')
        if (target !== 'primary' && target !== 'secondary') return fail(400, 'bad_active', 'active 只能是 primary 或 secondary')
        const entry = authDoc.sources?.[sid] || {}
        if (target === 'secondary' && !isSecondaryConfigured(entry)) {
          return fail(400, 'auth_method_unavailable', '尚未配置备用凭据，请先填写备用 Key / 令牌 / 地址')
        }
        if (target === 'primary' && !(await isPrimaryConfigured(meta, data, authDoc))) {
          return fail(400, 'auth_method_unavailable', '主用凭据尚未配置，请先完成主用登录或保存主用 Key')
        }
        await syncEngineAndHome(({ authMethods, config }) => {
          if (!authMethods.sources) authMethods.sources = {}
          const prev = authMethods.sources[sid] || {}
          authMethods.sources[sid] = { autoFailover: prev.autoFailover !== false, ...prev, active: target, lastSwitchReason: 'manual', lastSwitchedAt: new Date().toISOString() }
          config.disabledSources = (config.disabledSources || []).filter((x) => x !== sid)
        })
        return ok(await presentPublic())
      }

      if (method === 'POST' && sub === 'auto-failover' && seg.length === 4) {
        const on = body?.on !== false
        await syncEngineAndHome(({ authMethods }) => {
          if (!authMethods.sources) authMethods.sources = {}
          const prev = authMethods.sources[sid] || {}
          authMethods.sources[sid] = { ...prev, active: prev.active || 'primary', autoFailover: on }
        })
        return ok({ autoFailover: on })
      }

      if (method === 'POST' && sub === 'check-failover' && seg.length === 4) {
        return ok(await triggerAutoFailoverForApi(sid, body || {}))
      }

      if (method === 'POST' && sub === 'secondary' && seg[4] === 'logout' && seg.length === 5) {
        let nextActive = 'primary'
        await syncEngineAndHome(({ authMethods }) => {
          const prev = authMethods.sources?.[sid]
          const next = { ...(prev || {}) }
          delete next.secondary
          nextActive = effectiveActive({ ...next, active: prev?.active === 'secondary' ? 'primary' : prev?.active })
          next.active = nextActive
          if (prev?.active === 'secondary') {
            next.lastSwitchReason = 'manual'
            next.lastSwitchedAt = new Date().toISOString()
          }
          next.autoFailover = prev?.autoFailover !== false
          if (!authMethods.sources) authMethods.sources = {}
          authMethods.sources[sid] = next
        })
        await rm(fp('backups', 'auth-slots', sid, 'secondary'), { recursive: true, force: true }).catch(() => {})
        return ok({ ok: true, active: nextActive })
      }

      if (method === 'POST' && sub === 'primary-method' && seg.length === 4) {
        const methodName = typeof body?.method === 'string' ? body.method : ''
        const allowed = sourcePrimaryMethods(meta).map((x) => x.method)
        if (!allowed.includes(methodName)) {
          return fail(400, 'invalid_method', '主用方式不支持：' + methodName)
        }
        const prevEntry = authDoc.sources?.[sid] || {}
        const prevPc = prevEntry.primaryCredential || {}
        const rawBodyKey = typeof body?.key === 'string' ? body.key : ''
        const whitespaceOnlyKey = rawBodyKey.length > 0 && rawBodyKey.trim().length === 0
        let key = rawBodyKey.trim()
        const reusedKey = !key && !!prevPc.key
        if (reusedKey) key = prevPc.key
        const rawBase = body?.baseUrl !== undefined && body?.baseUrl !== null ? String(body.baseUrl).trim() : ''
        let baseUrl = rawBase ? rawBase.replace(/\/+$/, '') : ''
        let models = []

        if (methodName === 'apikey' || methodName === 'token' || methodName === 'key') {
          if (meta.kind === 'engine' && NON_OPENAI_COMPAT_ENGINE.has(sid)) {
            return fail(400, 'non_openai_compat_engine', `「${meta.label}」使用原生私有协议，不支持填 OpenAI 兼容 API Key 地址；请使用 OAuth 登录。`)
          }
          const allowEmpty = !!meta.allowEmptyKey
          if (whitespaceOnlyKey || (!allowEmpty && (!key || /\s/.test(key) || key.length < 8))) {
            return fail(400, 'invalid_key', '主用 Key / 令牌格式不对：不能为空、不能含空格且至少 8 位')
          }
          if (key && (/\s/.test(key) || (!allowEmpty && key.length < 8))) {
            return fail(400, 'invalid_key', '主用 Key / 令牌格式不对：不能包含空格')
          }
          if (!baseUrl) {
            if (meta.kind === 'workbuddy') baseUrl = workbuddyDefaultChatBase(meta, prevPc)
            else if (meta.kind === 'engine') baseUrl = ENGINE_BASE_URLS[sid] || ''
            else baseUrl = meta.id === 'opencode' ? OPENCODE_BASE : (meta.base || '')
            if (!baseUrl && (meta.kind === 'apikey')) baseUrl = meta.base || ''
          }
          if (!validHttpBase(baseUrl)) return fail(400, 'invalid_base_url', '主用接口地址不合法：需以 http:// 或 https:// 开头')
          const loopbackOk = !!(meta.allowLoopback && isStrictLoopbackUrl(baseUrl))
          if (!loopbackOk) {
            const guard = await guardOutboundUrl(baseUrl)
            if (!guard.ok) return fail(400, guard.code, guard.message)
            if (key && new URL(baseUrl).protocol !== 'https:') return fail(400, 'https_required', '携带凭据的主用接口必须使用 HTTPS')
          }
          if (rawBase) {
            const expectedBase = prevPc.baseUrl || meta.base || ''
            // ① 已存 Key 只允许发回原主机；改了地址必须重新输入 Key
            if (reusedKey && hostOfUrl(baseUrl) !== hostOfUrl(expectedBase)) {
              return fail(400, 'reenter_key', '接口地址已变更，出于安全考虑不会把已保存的 Key 发往新地址；请重新输入 Key 后再保存')
            }
            // ② 官方 API 来源只允许官方主机（自定义兼容服务 / Cloudflare / 本机代理 除外）
            if (meta.kind === 'apikey' && meta.base && sid !== 'cloudflare' && !meta.allowLoopback && !sid.startsWith('custom-') && hostOfUrl(baseUrl) !== hostOfUrl(meta.base)) {
              return fail(400, 'base_url_not_allowed', `「${meta.label || sid}」只能使用官方接口地址；如需自建中转，请添加为「自定义兼容服务」并确认其可信`)
            }
          }
          if (body?.verify !== false) {
            const probeHdrs = { accept: 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) }
            const probe = await fetchJsonWithTimeout(baseUrl + '/models', { headers: probeHdrs }, 15000).catch(() => ({ ok: false, status: 0 }))
            if (!probe.ok) {
              if (!allowEmpty || !Array.isArray(meta.fallbackModels) || !meta.fallbackModels.length) {
                return fail(400, 'key_verify_failed', '用这把主用 key 读取模型列表失败（' + (probe.status ? 'HTTP ' + probe.status : '网络连接失败') + '）', '请检查 key 是否正确、是否过期，以及接口地址能否正常访问')
              }
            } else {
              const list = Array.isArray(probe.data?.data) ? probe.data.data : Array.isArray(probe.data?.models) ? probe.data.models : []
              models = list.map((m) => normalizeRawModelId(sid, String(typeof m === 'string' ? m : m?.id || ''))).filter(Boolean)
            }
            if (!models.length && allowEmpty && Array.isArray(meta.fallbackModels)) models = [...meta.fallbackModels]
          }
        } else if (methodName === 'remote') {
          if (!baseUrl || !validHttpBase(baseUrl)) return fail(400, 'invalid_base_url', '远程兼容服务地址（baseUrl）必填且须以 http:// 或 https:// 开头')
          const guardRemote = await guardOutboundUrl(baseUrl)
          if (!guardRemote.ok) return fail(400, guardRemote.code, guardRemote.message)
          if (key && new URL(baseUrl).protocol !== 'https:') return fail(400, 'https_required', '携带凭据的远程接口必须使用 HTTPS')
          if (reusedKey && rawBase && hostOfUrl(baseUrl) !== hostOfUrl(prevPc.baseUrl)) {
            return fail(400, 'reenter_key', '远程地址已变更，出于安全考虑不会把已保存的 Key 发往新地址；请重新输入 Key 后再保存')
          }
          if (key && /\s/.test(key)) return fail(400, 'invalid_key', 'API key 不能包含空格')
          if (body?.verify !== false) {
            const probe = await fetchJsonWithTimeout(baseUrl + '/models', { headers: { ...(key ? { authorization: 'Bearer ' + key } : {}), accept: 'application/json' } }, 15000).catch(() => ({ ok: false, status: 0 }))
            if (!probe.ok) {
              return fail(400, 'key_verify_failed', '读取远程兼容服务 /models 失败（' + (probe.status ? 'HTTP ' + probe.status : '网络连接失败') + '）')
            }
            const list = Array.isArray(probe.data?.data) ? probe.data.data : Array.isArray(probe.data?.models) ? probe.data.models : []
            models = list.map((m) => normalizeRawModelId(sid, String(typeof m === 'string' ? m : m?.id || ''))).filter(Boolean)
          }
        } else {
          if (!baseUrl) baseUrl = prevPc.baseUrl || (meta.kind === 'local' ? DEFAULT_LOCAL_BASE[sid] || '' : '')
        }

        await syncEngineAndHome(({ authMethods, secrets, apikeyModels, config, current }) => {
          if (!authMethods.sources) authMethods.sources = {}
          const prev = authMethods.sources[sid] || {}
          if (meta.kind === 'local' && prev.primaryMethod === undefined && !Object.prototype.hasOwnProperty.call(prev, 'primaryLocalBackup')) {
            prev.primaryLocalBackup = current.localServers?.[sid] || null
          }
          const nextPc = { ...(prev.primaryCredential || {}), method: methodName }
          if (methodName === 'apikey' || methodName === 'token' || methodName === 'remote' || key) {
            if (key) nextPc.key = key
            if (baseUrl) nextPc.baseUrl = baseUrl
            if (models.length) nextPc.models = models
            nextPc.verifiedAt = new Date().toISOString()
          }
          if (typeof body?.label === 'string' && body.label.trim()) nextPc.label = body.label.trim()
          prev.primaryMethod = methodName
          prev.primaryCredential = nextPc
          if (meta.kind === 'engine' && methodName === 'apikey') {
            secrets.apikeys[sid] = { ...(secrets.apikeys[sid] || {}), key, base: baseUrl, label: body?.label || meta.label + '（主用 Key）', verifiedAt: nextPc.verifiedAt || new Date().toISOString() }
            if (models.length) apikeyModels[sid] = { updatedAt: new Date().toISOString(), models }
          } else if ((meta.kind === 'apikey' || meta.kind === 'opencode') && (methodName === 'key' || methodName === 'apikey') && (key || meta.allowEmptyKey)) {
            secrets.apikeys[sid] = {
              ...(secrets.apikeys[sid] || {}),
              key: key || '',
              ...(meta.allowEmptyKey ? { allowEmptyKey: true } : {}),
              base: baseUrl || secrets.apikeys[sid]?.base,
              verifiedAt: nextPc.verifiedAt || new Date().toISOString(),
            }
            if (models.length) apikeyModels[sid] = { updatedAt: new Date().toISOString(), models }
          }
          if (body?.activate !== false) {
            prev.active = 'primary'
            prev.lastSwitchReason = 'manual'
            prev.lastSwitchedAt = new Date().toISOString()
          }
          prev.autoFailover = prev.autoFailover !== false
          authMethods.sources[sid] = prev
          config.disabledSources = (config.disabledSources || []).filter((x) => x !== sid)
        })
        return ok(await presentPublic())
      }

      if (method === 'POST' && sub === 'secondary' && seg[4] === 'oauth' && seg.length === 5) {
        if (meta.kind !== 'engine') return fail(400, 'invalid_method', '仅 OAuth 订阅来源支持备用 OAuth 登录')
        let startRes
        try {
          startRes = await startOAuthLogin(sid)
        } catch (e) {
          if (e instanceof ControlError) return fail(e.status, e.code, e.message, e.hint)
          throw e
        }
        const tmpDir = fp('backups', 'auth-oauth-capture', `${sid}-${Date.now()}`)
        await mkdir(tmpDir, { recursive: true })
        try {
          for (const f of await readdir(fp('auth'))) {
            if (f.startsWith(meta.filePrefix) && (f.endsWith('.json') || f.endsWith('.dmp-secondary-bak'))) {
              await rename(fp('auth', f), join(tmpDir, f)).catch(() => {})
            }
          }
        } catch { /* ignore */ }
        const loginId = startRes?.login?.id
        if (loginId) {
          pendingSecondaryOAuth.set(String(loginId), {
            sid,
            filePrefix: meta.filePrefix,
            tmpDir,
            startedAt: Date.now(),
          })
        }
        return ok({ ...startRes, ok: true, secondary: true })
      }

      if (method === 'POST' && sub === 'secondary' && seg[4] === 'oauth-import' && seg.length === 5) {
        if (meta.kind !== 'engine') return fail(400, 'invalid_method', '仅 OAuth 订阅来源支持导入 OAuth JSON')
        let parsed = null
        const rawContent = body?.content
        try {
          if (typeof rawContent === 'string') parsed = JSON.parse(rawContent)
          else if (rawContent && typeof rawContent === 'object') parsed = rawContent
          else if (Array.isArray(body?.files) && body.files[0]?.content) parsed = JSON.parse(String(body.files[0].content))
        } catch {
          return fail(400, 'invalid_oauth_json', 'OAuth JSON 内容无法解析为合法 JSON')
        }
        if (Array.isArray(parsed)) parsed = parsed[0] || null
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return fail(400, 'invalid_oauth_json', 'OAuth 凭据必须是 JSON 对象')
        }
        const tokenKeys = ['access_token', 'accessToken', 'refresh_token', 'refreshToken', 'token', 'id_token', 'sessionKey', 'api_key', 'key', 'claudeAiOauth', 'credentials']
        const hasToken = tokenKeys.some((k) => parsed[k] !== undefined) || (parsed.auth && typeof parsed.auth === 'object')
        if (!hasToken) {
          return fail(400, 'invalid_oauth_json', '该 JSON 不像 OAuth 凭据（缺少 access_token / token / refresh_token 等字段）')
        }
        const labelEmail = extractOAuthLabel(parsed)
        const slotDir = fp('backups', 'auth-slots', sid, 'secondary')
        await rm(slotDir, { recursive: true, force: true }).catch(() => {})
        await mkdir(slotDir, { recursive: true })
        const fileName = `${meta.filePrefix}-secondary.json`
        await writeFile(join(slotDir, fileName), JSON.stringify(parsed, null, 2), 'utf8')
        await syncEngineAndHome(({ authMethods }) => {
          if (!authMethods.sources) authMethods.sources = {}
          const prev = authMethods.sources[sid] || {}
          authMethods.sources[sid] = {
            ...prev,
            autoFailover: prev.autoFailover !== false,
            secondary: {
              method: 'oauth',
              oauthSnapshotDir: slotDir,
              oauthFiles: [fileName],
              maskedAccount: labelEmail,
              label: typeof body?.label === 'string' && body.label.trim() ? body.label.trim() : '备用 OAuth 账号',
              verifiedAt: new Date().toISOString(),
            },
          }
        })
        const pub = await presentPublic()
        return ok({ ok: true, active: pub.active, secondary: pub.secondary, authMethods: pub })
      }
    }

    // ---- 8 个独立渠道一主一备（channel-auth-methods） ----
    if (seg[0] === 'channels' && seg[1] && seg[2] === 'auth-methods') {
      const cid = seg[1]
      const cMeta = CHANNEL_AUTH_META[cid]
      if (!cMeta) return fail(404, 'unknown_channel', '未知的独立渠道：' + cid)

      if (method === 'GET' && seg.length === 3) return ok(await presentChannelPublic(cid))

      if (method === 'POST' && seg[3] === 'secondary' && seg.length === 4) {
        const methodName = body?.method ? String(body.method) : cMeta.defaultSecondary
        if (!cMeta.methods.some((m) => m.method === methodName)) return fail(400, 'invalid_method', '渠道备用方式不支持：' + methodName)
        const cleanFields = cleanChannelSlotFields(cid, methodName, body)
        if (!cleanFields) return fail(400, 'invalid_channel_field', '渠道凭据字段不完整或格式不对，请检查必填项')
        await withFileLock(modelHome, async () => {
          const doc = await readChannelAuthDoc()
          const prev = doc.channels[cid] || {}
          doc.channels[cid] = { ...prev, active: prev.active || 'primary', primary: prev.primary || { method: cMeta.defaultPrimary }, secondary: { method: methodName, ...cleanFields, verifiedAt: new Date().toISOString() }, lastSwitchReason: prev.lastSwitchReason || null, lastSwitchedAt: prev.lastSwitchedAt || null }
          await writeChannelAuthDoc(doc)
        })
        await syncChannelCheckin(cid)
        await syncDshIfEnabled({ forceRefresh: true }).catch(() => {})
        const pub = await presentChannelPublic(cid)
        return ok({ ok: true, active: pub.active, secondary: pub.secondary, authMethods: pub })
      }

      if (method === 'POST' && seg[3] === 'primary-method' && seg.length === 4) {
        const methodName = body?.method ? String(body.method) : ''
        if (!cMeta.methods.some((m) => m.method === methodName)) return fail(400, 'invalid_method', '渠道主用方式不支持：' + methodName)
        let saved = false
        await withFileLock(modelHome, async () => {
          const doc = await readChannelAuthDoc()
          const prev = doc.channels[cid] || {}
          const prevPrim = prev.primary && prev.primary.method === methodName ? prev.primary : { method: methodName }
          const merged = { ...prevPrim, ...body, method: methodName }
          const cleanFields = cleanChannelSlotFields(cid, methodName, merged, prevPrim)
          if (!cleanFields) return
          doc.channels[cid] = { ...prev, active: 'primary', primary: { method: methodName, ...(cleanFields || {}) }, lastSwitchReason: 'manual', lastSwitchedAt: new Date().toISOString() }
          await writeChannelAuthDoc(doc)
          saved = true
        })
        if (!saved) return fail(400, 'invalid_channel_field', '渠道凭据不完整，未修改已有配置')
        await syncChannelCheckin(cid)
        await syncDshIfEnabled({ forceRefresh: true }).catch(() => {})
        return ok(await presentChannelPublic(cid))
      }

      if (method === 'POST' && seg[3] === 'active' && seg.length === 4) {
        const target = String(body?.active || '')
        if (target !== 'primary' && target !== 'secondary') return fail(400, 'bad_active', 'active 只能是 primary 或 secondary')
        const doc = await readChannelAuthDoc()
        const entry = doc.channels[cid] || {}
        const slot = target === 'secondary' ? entry.secondary : (entry.primary || { method: cMeta.defaultPrimary })
        if (!isChannelSlotConfigured(slot, cMeta.defaultPrimary, cid)) {
          return fail(400, 'auth_method_unavailable', target === 'secondary' ? '尚未配置渠道备用凭据，请先填写保存' : '尚未配置渠道主用凭据')
        }
        await withFileLock(modelHome, async () => {
          const d2 = await readChannelAuthDoc()
          const prev = d2.channels[cid] || {}
          d2.channels[cid] = { ...prev, active: target, lastSwitchReason: 'manual', lastSwitchedAt: new Date().toISOString() }
          await writeChannelAuthDoc(d2)
        })
        await syncChannelCheckin(cid)
        await syncDshIfEnabled({ forceRefresh: true }).catch(() => {})
        return ok(await presentChannelPublic(cid))
      }

      if (method === 'POST' && seg[3] === 'secondary' && seg[4] === 'logout' && seg.length === 5) {
        await withFileLock(modelHome, async () => {
          const doc = await readChannelAuthDoc()
          const prev = doc.channels[cid] || {}
          const next = { ...prev, active: prev.active === 'secondary' ? 'primary' : (prev.active || 'primary') }
          delete next.secondary
          doc.channels[cid] = next
          await writeChannelAuthDoc(doc)
        })
        await syncChannelCheckin(cid)
        await syncDshIfEnabled({ forceRefresh: true }).catch(() => {})
        return ok({ ok: true, active: 'primary' })
      }
    }

    // ---- 模型挑选与测试 ----
    if (seg[0] === 'sources' && seg[1] && seg[2] === 'models' && seg.length === 3) {
      const sid = normalizeSourceId(seg[1])
      if (method === 'GET') {
        const forceRefresh = u.searchParams.get('refresh') === '1'
        return ok(await listSourceModels(sid, { forceRefresh }))
      }
      if (method === 'POST') {
        const m = body?.models
        if (m !== null && (!Array.isArray(m) || !m.every((x) => typeof x === 'string' && x.trim().length > 0 && x.length < 220))) {
          return fail(400, 'bad_models', 'models 应是模型 id 字符串数组（或 null 表示恢复默认）')
        }
        const ctxOv = body?.contextOverrides
        if (ctxOv !== undefined && (ctxOv === null || typeof ctxOv !== 'object' || Array.isArray(ctxOv))) {
          return fail(400, 'bad_context_overrides', 'contextOverrides 应是对象')
        }
        const cleanOverrides = []
        if (ctxOv) {
          for (const [k, v] of Object.entries(ctxOv)) {
            if (typeof k !== 'string' || !k.trim() || k.length >= 220) {
              return fail(400, 'bad_context_overrides', 'contextOverrides 键名非法')
            }
            const raw = normalizeRawModelId(sid, k.trim())
            if (!raw) continue
            const normKey = `${sid}/${raw}`
            if (v === null || v === '' || v === 0) {
              cleanOverrides.push([normKey, null])
            } else {
              const num = Number(v)
              if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1024 || num > 10000000) {
                return fail(400, 'bad_context_overrides', '上下文覆盖值应为 1024–10000000 的整数或 null')
              }
              cleanOverrides.push([normKey, num])
            }
          }
        }
        if (Array.isArray(body?.modelMeta) && body.modelMeta.length) {
          await mergeChannelModelMeta(sid, body.modelMeta).catch(() => {})
        }
        const normalized = m === null ? null : [...new Set(m.map((x) => x.includes('/') ? (x.startsWith(sid + '/') ? x : x) : `${sid}/${x}`))]
        await syncEngineAndHome(({ config }) => {
          if (!config.dshModels || typeof config.dshModels !== 'object') config.dshModels = {}
          if (normalized === null) delete config.dshModels[sid]
          else config.dshModels[sid] = normalized
          if (cleanOverrides.length) {
            if (!config.dshModelContext || typeof config.dshModelContext !== 'object') config.dshModelContext = {}
            for (const [k, v] of cleanOverrides) {
              if (v === null) delete config.dshModelContext[k]
              else config.dshModelContext[k] = v
            }
            if (!Object.keys(config.dshModelContext).length) delete config.dshModelContext
          }
        })
        return ok({ selected: normalized === null ? -1 : normalized.length })
      }
    }
    if (method === 'POST' && p === '/models/test') {
      const model = body?.model
      if (typeof model !== 'string' || !model.trim()) return fail(400, 'bad_model', '请提供要测试的模型 id')
      const cleanModel = model.trim()
      const sidHint = typeof body?.sourceId === 'string' && body.sourceId ? body.sourceId : guessSourceIdFromModel(cleanModel)
      const rawModelId = sidHint ? normalizeRawModelId(sidHint, cleanModel) : cleanModel

      const isExplicitAccountModel = /(?:-account-agent$|\/account-agent$|\/account\/)/.test(cleanModel)
      if (isExplicitAccountModel && (isAccountProvider(sidHint) || accountOwner(cleanModel))) {
        return ok({ ok: false, inferenceVerified: false, quotaVerified: false, via: 'account-test-required',
          message: en ? 'Use the account chat test to send a billable message.' : '请使用对应账号会话路由发送测试消息。' })
      }
      if (sidHint === 'doubao') {
        return ok({ ok: false, inferenceVerified: false, quotaVerified: false, via: 'channel-catalog', message: en ? 'Doubao currently supports headless browser check-in only.' : '豆包当前仅支持无头浏览器签到，暂不支持模型直连测试。' })
      }
      // 0) 直连转发适配器渠道（千问办公 / Trae / Trae CDP / Qoder / 小浣熊 / Comate / Copilot / Kiro，含双区）
      if (sidHint && ['qwenwork', 'qwenwork-global', 'trae', 'trae-global', 'trae-cdp', 'doubao-cdp', 'qoder', 'qoder-global', 'xiaohuanxiong', 'comate', 'github-copilot', 'kiro'].includes(sidHint)) {
        await refreshDirectProviders({ force: false }).catch(() => {})
        let snapEntries = []
        try {
          const doc = JSON.parse(await readFile(fp('channel-providers.json'), 'utf8'))
          snapEntries = Array.isArray(doc) ? doc : (Array.isArray(doc?.entries) ? doc.entries : [])
        } catch { snapEntries = [] }
        const reg = String(body?.region || '').trim().toLowerCase()
        const wantGlobal = reg === 'global' || reg === 'ai' || reg === 'intl'
        let targetProv = (wantGlobal && !sidHint.endsWith('-global') && snapEntries.some((e) => e?.name === `${sidHint}-global`))
          ? `${sidHint}-global`
          : sidHint
        let hitEntry = snapEntries.find((e) => e?.name === targetProv)
        let effectiveModelId = rawModelId
        if (!hitEntry && targetProv === 'trae') {
          const cdpEntry = snapEntries.find((e) => e?.name === 'trae-cdp')
          if (cdpEntry) {
            targetProv = 'trae-cdp'
            hitEntry = cdpEntry
          }
        }
        if (!hitEntry) {
          return ok({ ok: false, inferenceVerified: false, via: 'direct-gateway', message: en ? `No active credential for ${targetProv}.` : `未检测到 ${targetProv} 的可用凭据，请先登录或填入令牌。` })
        }
        const isCdp = targetProv === 'trae-cdp' || targetProv === 'doubao-cdp'
        if (isCdp) {
          const cdpList = (Array.isArray(hitEntry.models) ? hitEntry.models : [])
            .map((m) => String(typeof m === 'string' ? m : (m?.id || m?.raw || m?.name || '')).trim())
            .filter(Boolean)
          const normCdp = (s) => String(s || '').toLowerCase().replace(/^doubao[-_]/, '').replace(/[^a-z0-9.]+/g, '')
          const wantNorm = normCdp(rawModelId)
          const matchedCdp = cdpList.find((m) => m.toLowerCase() === rawModelId.toLowerCase())
            || (targetProv === 'trae-cdp' ? (cdpList.find((m) => normCdp(m) === wantNorm) || '') : '')
          if (!matchedCdp) {
            return ok({
              ok: false,
              inferenceVerified: false,
              via: targetProv,
              message: en
                ? `Model ${rawModelId} is not in ${targetProv} list (${cdpList.length} models).`
                : (targetProv === 'doubao-cdp'
                  ? `豆包 CDP 档位/模型列表中未包含「${rawModelId}」（可选：跟随界面 doubao-work，或速度档/模型名，请在诊断页点「读取档位/模型」刷新列表）。`
                  : `Trae CDP（SOLO）下拉列表中未包含模型 ${rawModelId}（当前 CDP 仅支持 ${cdpList.length} 个模型，请在诊断页查看或开启直连测试）。`),
            })
          }
          effectiveModelId = matchedCdp
        }
        const bg = localGateway ? await localGateway.start().catch(() => localGateway.status()) : null
        const dataNow = await loadHomeData()
        const port = Number(bg?.port || dataNow.config?.port) || 9934
        const gwKey = String(dataNow.secrets?.gatewayKey || process.env.DSH_MODEL_API_KEY || '').trim()
        if (!gwKey) return ok({ ok: false, inferenceVerified: false, via: isCdp ? targetProv : 'direct-gateway', message: en ? 'Gateway key missing.' : '本机网关密钥缺失，请先在设置中生成。' })
        const t0 = Date.now()
        const ac = new AbortController()
        const timer = setTimeout(() => { try { ac.abort() } catch { /* ignore */ } }, isCdp ? 150000 : 30000)
        try {
          const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + gwKey },
            body: JSON.stringify({ model: `${targetProv}/${effectiveModelId}`, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: false }),
            signal: ac.signal,
          })
          const ms = Date.now() - t0
          const txt = await r.text().catch(() => '')
          let doc = null
          try { doc = JSON.parse(txt) } catch { doc = null }
          if (r.ok) {
            await withFileLock(modelHome, async () => {
              const h = await readJsonSafe(fp('model-health.json'), { broken: {}, proof: {}, verified: {} })
              if (!h.verified || typeof h.verified !== 'object') h.verified = {}
              const nowIso = new Date().toISOString()
              h.verified[`${targetProv}/${effectiveModelId}`] = nowIso
              h.verified[`${sidHint}/${rawModelId}`] = nowIso
              await writeBatchAtomic(modelHome, [[fp('model-health.json'), h]], { keepBak: false })
            }).catch(() => {})
            return ok({
              ok: true,
              inferenceVerified: true,
              ms,
              status: r.status,
              via: isCdp ? targetProv : 'direct-gateway',
              message: isCdp
                ? (en ? `${targetProv} test passed (${effectiveModelId})` : `${targetProv === 'doubao-cdp' ? '豆包工作 CDP 桥' : 'Trae CDP 桥'}测试通过（${effectiveModelId}）`)
                : (en ? 'Direct gateway test passed' : '直连转发测试通过'),
            })
          }
          const errMsg = String(doc?.error?.message || txt || `HTTP ${r.status}`).slice(0, 240)
          return ok({ ok: false, inferenceVerified: false, ms, status: r.status, via: isCdp ? targetProv : 'direct-gateway', message: errMsg })
        } catch (e) {
          return ok({ ok: false, inferenceVerified: false, ms: Date.now() - t0, via: isCdp ? targetProv : 'direct-gateway', message: String(e?.message || e) })
        } finally {
          clearTimeout(timer)
        }
      }
      // 1) 其他独立渠道
      if (sidHint && ['workbuddy', 'codearts', 'officeace', 'lobsterai', 'meoo', 'xiaohuanxiong'].includes(sidHint)) {
        try {
          const chRes = await channelAccess().action(sidHint, 'test-model', { model: rawModelId, region: body?.region || 'cn' })
          return ok({
            ok: !!chRes?.ok,
            ms: chRes?.ms ?? null,
            status: chRes?.status ?? null,
            via: chRes?.via || 'channel-catalog',
            message: chRes?.message || (chRes?.ok ? '渠道模型可用' : '渠道模型测试未通过'),
          })
        } catch (e) {
          return ok({ ok: false, via: 'channel-catalog', message: String(e?.message || e) })
        }
      }

      const data = await loadHomeData()
      const authDoc = await readAuthMethodsDoc()
      const markVerified = async (fullId) => {
        if (!fullId) return
        await withFileLock(modelHome, async () => {
          const h = await readJsonSafe(fp('model-health.json'), { broken: {}, proof: {}, verified: {} })
          if (!h.verified || typeof h.verified !== 'object') h.verified = {}
          h.verified[fullId] = new Date().toISOString()
          if (h.broken && h.broken[fullId]) delete h.broken[fullId]
          await writeBatchAtomic(modelHome, [[fp('model-health.json'), h]], { keepBak: false })
        }).catch(() => {})
      }

      // 2) 直连供应商（API Key / 自定义 / OpenCode / 本机 Ollama & LM Studio）
      if (sidHint) {
        const meta = PROVIDER_CATALOG.find((m) => m.id === sidHint) || (sidHint.startsWith('custom-') ? { id: sidHint, kind: 'apikey', label: sidHint } : null)
        const amEntry = authDoc.sources?.[sidHint] || {}
        const activeSlot = effectiveActive(amEntry)
        let baseUrl = ''
        let apiKey = ''
        if (activeSlot === 'secondary' && isSecondaryConfigured(amEntry)) {
          baseUrl = amEntry.secondary.baseUrl || ENGINE_BASE_URLS[sidHint] || meta?.base || (sidHint === 'opencode' ? OPENCODE_BASE : '')
          apiKey = amEntry.secondary.key || ''
        } else {
          const pc = amEntry.primaryCredential || {}
          const ak = data.apikeys?.[sidHint] || {}
          apiKey = pc.key || ak.key || (sidHint === 'opencode' ? data.secrets?.opencode?.key : '') || ''
          baseUrl = pc.baseUrl || ak.base || (meta?.kind === 'local' ? (data.localServers?.[sidHint] || DEFAULT_LOCAL_BASE[sidHint] || '') : (sidHint === 'opencode' ? OPENCODE_BASE : (meta?.base || ENGINE_BASE_URLS[sidHint] || '')))
        }
        const canDirect = !!(baseUrl && (apiKey || meta?.kind === 'local') && !NON_OPENAI_COMPAT_ENGINE.has(sidHint))
        if (canDirect) {
          const t0 = Date.now()
          const r = await fetchJsonWithTimeout(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json',
              ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
            },
            body: JSON.stringify({ model: rawModelId, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false }),
          }, 20000).catch((e) => ({ ok: false, status: 0, data: String(e?.message || e) }))
          const ms = Date.now() - t0
          if (r.ok) {
            await markVerified(`${sidHint}/${rawModelId}`)
            return ok({ ok: true, via: 'direct', ms, status: r.status, message: en ? `Direct test ok (${ms}ms)` : `直连推理正常（${ms}ms）` })
          }
          const fo = await triggerAutoFailoverForApi(sidHint, { status: r.status, body: r.data })
          if (fo.failover) {
            return ok({ ok: false, via: 'direct', ms, status: r.status, failover: true, active: fo.active, failoverReason: fo.reason, message: en ? 'Primary auth/quota failed; auto-switched to secondary' : '主凭据鉴权失败或额度耗尽，已自动切换到备用凭据' })
          }
          const upstreamMsg = (r.data && typeof r.data === 'object' && (r.data.error?.message || r.data.message)) || (typeof r.data === 'string' ? r.data.slice(0, 120) : '')
          return ok({
            ok: false,
            via: 'direct',
            ms,
            status: r.status,
            failover: false,
            message: en ? `Direct test failed (HTTP ${r.status || 'network'})` : `直连测试失败（HTTP ${r.status || '网络错误'}）${upstreamMsg ? '：' + upstreamMsg : ''}`,
            advice: '请检查该模型是否已开通、Key 是否有效或尝试切换备用凭据/网关',
          })
        }
      }

      // 3) 回退本机网关（9934 引擎，适用于 OAuth 引擎或已接管网关的来源）
      const activeKey = resolveInternalGatewayKey({ secrets: data.secrets, keyItems: data.keyItems })
      if (activeKey) {
        const port = Number(data.config?.port) || 9934
        const t0 = Date.now()
        const r = await fetchJsonWithTimeout(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${activeKey}` },
          body: JSON.stringify({ model: cleanModel, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
        }, 20000).catch(() => null)
        const ms = Date.now() - t0
        if (r) {
          if (r.ok) {
            if (sidHint) await markVerified(`${sidHint}/${rawModelId}`)
            return ok({ ok: true, via: 'gateway', ms, status: r.status, message: en ? `Gateway test ok (${ms}ms)` : `网关推理正常（${ms}ms）` })
          }
          const fo = sidHint ? await triggerAutoFailoverForApi(sidHint, { status: r.status, body: r.data }) : { failover: false, active: 'primary' }
          if (fo.failover) {
            return ok({ ok: false, via: 'gateway', ms, status: r.status, failover: true, active: fo.active, failoverReason: fo.reason, message: en ? 'Primary auth/quota failed; auto-switched to secondary credential' : '主凭据鉴权失败或额度耗尽，已自动切换到备用凭据（可在主备面板查看）' })
          }
          return ok({ ok: false, via: 'gateway', ms, status: r.status, failover: false, active: fo.active, message: en ? `Model test failed (HTTP ${r.status})` : `模型测试未通过（HTTP ${r.status}）`, advice: '确认该模型在提供商后台已开通且账户有余额或免费额度' })
        }
      }
      return ok({ ok: false, message: en ? 'No direct credential or reachable local gateway for this model' : '当前来源既无直连凭据、本机网关也未响应；请先登录/填写 Key 或启动网关后再测' })
    }
    if (method === 'POST' && p === '/models/test-done') return ok({ ok: true })

    // ---- 连接方式链：直连 → 自定义中转 → 本机客户端 → 网页登录 → 本机网关（备用）----
    if (seg[0] === 'sources' && seg[1] && (seg[2] === 'connectivity' || seg[2] === 'gateway')) {
      const sid = normalizeSourceId(seg[1])
      const chMetaObj = CHANNELS_META.find((c) => c.id === sid)
      const meta = getOAuthMeta(sid) || (chMetaObj ? { id: chMetaObj.id, kind: 'channel', label: chMetaObj.label } : (sid.startsWith('custom-') ? { id: sid, kind: 'apikey', label: sid } : null))
      if (!meta) return fail(404, 'unknown_source', `未知的提供商：${sid}`)
      const data = await loadHomeData()
      const authDoc = await readAuthMethodsDoc()
      const slot = (authDoc.sources?.[sid] || {}).primaryCredential || {}
      const ak = data.apikeys?.[sid] || {}
      const key = slot.key || ak.key || ''
      const storedBase = String(slot.baseUrl || ak.base || '').replace(/\/+$/, '')
      const officialBase = String(meta.base || ENGINE_BASE_URLS[sid] || '').replace(/\/+$/, '')
      const gatewayPort = Number(data.config?.port) || 9934
      const engineKey = resolveInternalGatewayKey({ secrets: data.secrets, keyItems: data.keyItems })
      const hasActiveRoute = !!(data.config?.gatewayRoutes && data.config.gatewayRoutes[sid])
      const isChannelLike = meta.kind === 'channel' || sid === 'workbuddy'
      const plan = buildPlan({
        kind: meta.kind,
        hasCred: !!key,
        hasRelay: !!(storedBase && hostOfUrl(storedBase) !== hostOfUrl(officialBase)),
        hasManual: meta.kind === 'engine',
        hasGateway: isChannelLike ? !!(engineKey && hasActiveRoute) : !!engineKey,
        gatewayPort,
      })
      const prefer = (data.config?.connectPrefer || {})[sid] || ''
      const lastAll = await readJsonSafe(fp('connectivity.json'), {})
      if (method === 'GET' && seg.length === 3) {
        const route = (data.config?.gatewayRoutes || {})[sid] || null
        let last = lastAll[sid] || null
        const staleClient = !!(
          last &&
          Array.isArray(last.methods) &&
          plan.some((p) => p.id === 'client' && p.testable) &&
          last.methods.some((m) => m.id === 'client' && m.ok === null)
        )
        const staleGateway = !!(
          last &&
          Array.isArray(last.methods) &&
          last.methods.some((m) => m.id === 'gateway') &&
          !plan.some((p) => p.id === 'gateway')
        )
        if (staleClient || staleGateway) last = null
        return ok({ plan, prefer, recommended: prefer || pickRecommended(last?.methods || plan), last, route })
      }
      if (method === 'POST' && seg[3] === 'prefer') {
        const m = String(body?.method || '')
        if (!plan.some((x) => x.id === m)) return fail(400, 'invalid_method', '不支持的连接方式：' + m)
        await syncEngineAndHome(({ config }) => {
          config.connectPrefer = { ...(config.connectPrefer || {}), [sid]: m }
        })
        return ok({ ok: true, prefer: m })
      }
      // —— 用本机网关接管该来源：写进引擎配置（engine.yaml）并确认网关能看到它的模型 ——
      if (method === 'POST' && seg[2] === 'gateway' && seg[3] === 'takeover') {
        if (!key) {
          return fail(400, 'no_credential', en
            ? 'This source has no credential yet, so the local gateway has nothing to route with. Sign in or paste a key first.'
            : '这个来源还没有可用凭据，本机网关没有可用的 Key 去转发。请先完成登录或填入 Key，再来让网关接管。')
        }
        if (!engineKey) return fail(409, 'gateway_key_missing', '本机网关未配置访问密钥')
        if ((data.config?.disabledSources || []).includes(sid)) return fail(409, 'source_disabled', '请先启用该来源，再验证网关路由')
        const gwBase = `http://127.0.0.1:${gatewayPort}/v1`
        const r = await fetchJsonWithTimeout(gwBase + '/models', {
          headers: { authorization: 'Bearer ' + engineKey, accept: 'application/json' },
        }, 4000).catch(() => null)
        if (!r?.ok) return fail(503, 'gateway_unreachable', '网关不可达，未更改配置')
        const arr = Array.isArray(r.data?.data) ? r.data.data : Array.isArray(r.data) ? r.data : []
        const aliases = arr.map(m => String(m?.id || m?.name || '')).filter(id => id.startsWith(sid + '/'))
        if (!aliases.length) return fail(409, 'gateway_alias_missing', '网关没有该来源的模型别名，未更改配置')
        await syncEngineAndHome(({ config }) => {
          const existing = config.gatewayRoutes?.[sid]
          config.gatewayRoutes = { ...(config.gatewayRoutes || {}), [sid]: {
            at: new Date().toISOString(), aliasPrefix: sid + '/',
            previousPrefer: existing ? (existing.previousPrefer || '') : (config.connectPrefer?.[sid] || ''),
            verified: true
          } }
          config.connectPrefer = { ...(config.connectPrefer || {}), [sid]: 'gateway' }
        })
        return ok({ ok: true, takeover: true, gatewayReachable: true, aliasPrefix: sid + '/', aliasCount: aliases.length,
          note: '已验证网关模型别名并记录首选方式；实际转发仍由宿主引擎控制，未执行推理测试。' })
      }
      if (method === 'POST' && seg[2] === 'gateway' && seg[3] === 'release') {
        await syncEngineAndHome(({ config }) => {
          const routes = { ...(config.gatewayRoutes || {}) }
          const route = routes[sid]
          if (!route) return
          delete routes[sid]
          config.gatewayRoutes = routes
          const pref = { ...(config.connectPrefer || {}) }
          if (route.previousPrefer) pref[sid] = route.previousPrefer
          else delete pref[sid]
          config.connectPrefer = pref
          if (route.wasDisabled) config.disabledSources = [...new Set([...(config.disabledSources || []), sid])]
        })
        return ok({ ok: true, released: true })
      }
      if (method === 'POST' && seg[3] === 'probe') {
        const timeout = 10000
        const probeModels = async (base, k) => {
          if (!base) return { ok: false, status: 0, ms: 0, detail: '未配置接口地址' }
          const t0 = Date.now()
          const r = await fetchJsonWithTimeout(base + '/models', {
            headers: { ...(k ? { authorization: 'Bearer ' + k } : {}), accept: 'application/json' },
          }, timeout).catch(() => null)
          return {
            ok: !!(r && r.ok),
            status: r?.status || 0,
            ms: Date.now() - t0,
            detail: r && r.ok ? '连接正常' : (r ? 'HTTP ' + r.status : '网络不可达或超时'),
          }
        }
        const methods = []
        for (const item of plan) {
          if (item.id === 'direct') methods.push({ ...item, ...(await probeModels(storedBase || officialBase, key)) })
          else if (item.id === 'relay') methods.push({ ...item, ...(await probeModels(storedBase, key)) })
          else if (item.id === 'client') {
            if (meta.kind === 'local') {
              methods.push({ ...item, ...(await probeModels(storedBase || officialBase || DEFAULT_LOCAL_BASE[sid], key)) })
            } else if (meta.kind === 'channel' || sid === 'workbuddy') {
              const t0 = Date.now()
              try {
                const res = await channelAccess().load(sid)
                const sum = summarizeChannelProbe(res)
                if (sum.signedIn) {
                  methods.push({
                    ...item,
                    ok: true,
                    status: 200,
                    ms: Date.now() - t0,
                    detail: `本机客户端已连通（${sum.accCount} 个账号${sum.modelCount ? ` · ${sum.modelCount} 个模型` : ''}）`,
                  })
                } else {
                  methods.push({
                    ...item,
                    ok: false,
                    status: 0,
                    ms: Date.now() - t0,
                    detail: sum.firstErr || '未检测到已登录账号，请先打开本机客户端登录或配置凭据',
                  })
                }
              } catch (e) {
                methods.push({
                  ...item,
                  ok: false,
                  status: 0,
                  ms: Date.now() - t0,
                  detail: String(e?.message || e || '本机客户端检测失败'),
                })
              }
            } else {
              methods.push({ ...item, ok: null, detail: item.note || '需人工操作' })
            }
          }
          else if (item.id === 'gateway') {
            const t0 = Date.now()
            const r = await fetchJsonWithTimeout(`http://127.0.0.1:${gatewayPort}/v1/models`, {
              headers: { authorization: 'Bearer ' + engineKey, accept: 'application/json' },
            }, 6000).catch(() => null)
            const list = r && r.ok ? (Array.isArray(r.data?.data) ? r.data.data : Array.isArray(r.data) ? r.data : []) : []
            const own = list.map((m) => String(m?.id || '')).filter((id) => id.startsWith(sid + '/')).length
            if (!r && !hasActiveRoute) {
              methods.push({
                ...item,
                ok: null,
                standby: true,
                status: 0,
                ms: Date.now() - t0,
                detail: `本机网关（127.0.0.1:${gatewayPort}）未运行；直连可用时无需开启`,
                ownModels: 0,
              })
            } else {
              methods.push({
                ...item,
                ok: !!(r && r.ok && own > 0),
                status: r?.status || 0,
                ms: Date.now() - t0,
                detail: r && r.ok ? (own ? `网关在线，已可提供本来源 ${own} 个模型` : '网关在线，但还没有本来源的模型（未接管或凭据不可用）') : '本机网关未响应',
                ownModels: own,
              })
            }
          } else methods.push({ ...item, ok: null, detail: item.note || '需人工操作' })
        }
        const recommended = pickRecommended(methods)
        const advice = adviceFor(methods, recommended)
        const record = { testedAt: new Date().toISOString(), methods, recommended, advice }
        await writeFileAtomic(fp('connectivity.json'), JSON.stringify({ ...lastAll, [sid]: record }, null, 2)).catch(() => {})
        return ok(record)
      }
      return fail(404, 'not_found', '未知的连接方式接口')
    }

    // ---- 来源启停 / 登出 / 改地址 ----
    if (seg[0] === 'sources' && seg[1] && seg.length === 3 && ['enable', 'disable', 'logout', 'base'].includes(seg[2]) && method === 'POST') {
      const sid = normalizeSourceId(seg[1])
      const action = seg[2]
      const chMetaObj = CHANNELS_META.find((c) => c.id === sid)
      const meta = getOAuthMeta(sid) || (chMetaObj ? { id: chMetaObj.id, kind: 'channel', label: chMetaObj.label } : (sid.startsWith('custom-') ? { id: sid, kind: 'apikey', label: sid } : null))
      if (!meta) return fail(404, 'unknown_source', `未知的提供商：${sid}`)
      if (meta.kind === 'channel' && (action === 'enable' || action === 'disable')) {
        await syncEngineAndHome(({ config }) => {
          const list = new Set(Array.isArray(config.disabledSources) ? config.disabledSources : [])
          if (action === 'disable') list.add(sid)
          else list.delete(sid)
          config.disabledSources = [...list]
        })
        if (action === 'disable' && isAccountProvider(sid)) await accounts.stop(sid)
        return ok({ enabled: action === 'enable', configuredEnabled: action === 'enable', offline: true })
      }
      if (action === 'disable') {
        await syncEngineAndHome(({ config }) => {
          const list = new Set(Array.isArray(config.disabledSources) ? config.disabledSources : [])
          list.add(sid)
          config.disabledSources = [...list]
        })
        return ok({ enabled: false, offline: true })
      }
      if (action === 'enable') {
        if ((meta.risky || meta.kind === 'workbuddy') && !body?.acceptRisk) {
          return ok({ enabled: false, riskNotice: meta.kind === 'workbuddy'
            ? `${meta.label} 可能拦截 DSH 发出的对话（「请求被拦截」）。确定要开启它作为模型来源吗？`
            : `${meta.label} 属于高风险使用方式：平台服务条款可能限制第三方客户端调用，账号存在被限制的风险。请确认了解后再开启。` })
        }
        if (meta.kind === 'engine') {
          // 先本地移除禁用标记，再尝试发起 OAuth
          await syncEngineAndHome(({ config }) => {
            config.disabledSources = (config.disabledSources || []).filter((x) => x !== sid)
          })
          try {
            return ok(await startOAuthLogin(sid))
          } catch (e) {
            if (e instanceof ControlError) return fail(e.status, e.code, e.message, e.hint)
            throw e
          }
        }
        // local 或 apikey 本地处理
        if (meta.allowEmptyKey) {
          const dataBefore = await loadHomeData()
          const effBase = String(dataBefore.secrets?.apikeys?.[sid]?.base || meta.base || '').trim().replace(/\/+$/, '')
          if (!effBase) {
            return ok({ enabled: false, needsKey: true, message: `请先在管理页填写 ${meta.label} 的接口地址` })
          }
          await syncEngineAndHome(({ secrets, apikeyModels, config }) => {
            secrets.apikeys[sid] = {
              ...(secrets.apikeys[sid] || {}),
              key: secrets.apikeys[sid]?.key || '',
              allowEmptyKey: true,
              base: effBase,
              verifiedAt: new Date().toISOString(),
            }
            if ((!apikeyModels[sid] || !Array.isArray(apikeyModels[sid].models) || !apikeyModels[sid].models.length) && Array.isArray(meta.fallbackModels) && meta.fallbackModels.length) {
              apikeyModels[sid] = { updatedAt: new Date().toISOString(), models: meta.fallbackModels.map((m) => ({ id: m, name: m })) }
            }
            config.disabledSources = (config.disabledSources || []).filter((x) => x !== sid)
          })
          return ok({ enabled: true, offline: true, message: `${meta.label} 为免 Key 服务，已直接启用` })
        }
        if (meta.kind === 'local') {
          const data = await loadHomeData()
          const baseUrl = data.localServers?.[sid] || DEFAULT_LOCAL_BASE[sid] || ''
          const probe = await fetchJsonWithTimeout(`${baseUrl.replace(/\/$/, '')}/models`, {}, 2500).catch(() => null)
          await withFileLock(modelHome, async () => {
            const lm = await readJsonSafe(fp('local-models.json'), {})
            lm[sid] = { reachable: !!(probe && probe.ok), base: baseUrl, models: probe?.ok && Array.isArray(probe.data?.data) ? probe.data.data.map((m) => ({ id: m.id })) : (lm[sid]?.models || []), updatedAt: new Date().toISOString() }
            await writeBatchAtomic(modelHome, [[fp('local-models.json'), lm]])
          })
        }
        await syncEngineAndHome(({ config }) => {
          config.disabledSources = (config.disabledSources || []).filter((x) => x !== sid)
        })
        const data = await loadHomeData()
        const nowLogged = meta.kind === 'local' ? !!(data.localModels?.[sid]?.reachable && data.localModels?.[sid]?.models?.length) : !!(data.secrets?.apikeys?.[sid]?.key || (sid === 'opencode' && data.secrets?.opencode?.key))
        if (!nowLogged) {
          if (meta.kind === 'local') return ok({ enabled: false, offline: true, message: `未检测到 ${meta.label} 服务在运行或没有可用模型，开关保持关闭` })
          return ok({ enabled: false, needsKey: true, message: `请先填写 ${meta.label} 的 API Key` })
        }
        return ok({ enabled: true, offline: true })
      }
      if (action === 'logout') {
        if (meta.kind === 'local') {
          // local 服务没有「登录」，logout 等价于停用，不删除引擎原生凭据
          await syncEngineAndHome(({ config }) => {
            config.disabledSources = [...new Set([...(config.disabledSources || []), sid])]
          })
          return ok({ loggedIn: false, disabled: true })
        }
        await syncEngineAndHome(({ config, secrets, apikeyModels, authMethods }) => {
          delete secrets.apikeys[sid]
          delete apikeyModels[sid]
          if (config.dshModels) delete config.dshModels[sid]
          if (authMethods.sources && authMethods.sources[sid]) {
            const nextEntry = { ...authMethods.sources[sid] }
            delete nextEntry.primaryCredential
            if (nextEntry.primaryMethod === 'key' || nextEntry.primaryMethod === 'apikey' || nextEntry.primaryMethod === 'token') {
              nextEntry.primaryMethod = defaultPrimaryMethod(meta.kind)
            }
            if (nextEntry.active === 'primary' && isSecondaryConfigured(nextEntry)) {
              nextEntry.active = 'secondary'
              nextEntry.lastSwitchReason = 'manual'
              nextEntry.lastSwitchedAt = new Date().toISOString()
            }
            authMethods.sources[sid] = nextEntry
          }
          config.disabledSources = [...new Set([...(config.disabledSources || []), sid])]
        })
        // 清理本地 OAuth 凭证文件（仅匹配该来源前缀的 json）
        if (meta.filePrefix) {
          try {
            for (const f of await readdir(fp('auth'))) {
              if (f.startsWith(meta.filePrefix) && f.endsWith('.json')) {
                const { unlink } = await import('node:fs/promises')
                await unlink(fp('auth', f)).catch(() => {})
              }
            }
          } catch { /* ignore */ }
        }
        return ok({ ok: true, loggedIn: false })
      }
      if (action === 'base') {
        const b = body?.base
        if (b !== null && (typeof b !== 'string' || (b.trim() !== '' && !validHttpBase(b)))) {
          return fail(400, 'bad_base_url', '接口地址应以 http:// 或 https:// 开头')
        }
        const clean = b === null || String(b).trim() === '' ? null : String(b).trim().replace(/\/+$/, '')
        if (clean) {
          const loopbackOk = !!(meta.allowLoopback && isStrictLoopbackUrl(clean))
          if (!loopbackOk) {
            const guardB = await guardOutboundUrl(clean, { allowPrivate: meta.kind === 'local' })
            if (!guardB.ok) return fail(400, guardB.code, guardB.message)
          }
          if (meta.kind !== 'local' && meta.id !== 'custom') {
            const curData = await loadHomeData()
            const storedAk = curData.secrets?.apikeys?.[sid]
            const hasStoredKey = !!storedAk?.key
            if (!loopbackOk && hasStoredKey && new URL(clean).protocol !== 'https:') {
              return fail(400, 'https_required', '已保存 API Key 的接口地址必须使用 HTTPS')
            }
            const expectedBase = storedAk?.base || meta.base || ''
            if (hasStoredKey && hostOfUrl(clean) !== hostOfUrl(expectedBase)) {
              return fail(400, 'reenter_key', '接口地址已变更，出于安全考虑不会把已保存的 Key 发往新地址；请重新输入 Key 后再保存')
            }
            if (meta.base && meta.kind === 'apikey' && sid !== 'cloudflare' && !meta.allowLoopback && !sid.startsWith('custom-') && hostOfUrl(clean) !== hostOfUrl(meta.base)) {
              return fail(400, 'base_url_not_allowed', `「${meta.label || sid}」只能使用官方接口地址；如需自建中转，请添加为「自定义兼容服务」并确认其可信`)
            }
          }
        }
        if (meta.kind === 'local' || meta.id === 'custom') {
          await syncEngineAndHome(({ localServers }) => {
            if (clean) localServers[sid] = clean
            else delete localServers[sid]
          })
          return ok({ base: clean || DEFAULT_LOCAL_BASE[sid] || '' })
        }
        await syncEngineAndHome(({ secrets }) => {
          if (secrets.apikeys[sid]) {
            if (clean) secrets.apikeys[sid].base = clean
            else delete secrets.apikeys[sid].base
          } else if (sid === 'kiro' && clean) {
            secrets.apikeys[sid] = { base: clean }
          }
        })
        return ok({ base: clean || meta.base || '' })
      }
    }

    // ---- API Key 保存与自定义来源 ----
    if (method === 'POST' && seg[0] === 'apikey' && seg.length === 2) {
      const sid = normalizeSourceId(seg[1])
      const meta = getOAuthMeta(sid)
      const rawKey = typeof body?.key === 'string' ? body.key : ''
      const key = rawKey.trim()
      const whitespaceOnly = rawKey.length > 0 && key.length === 0
      const allowEmpty = !!meta?.allowEmptyKey
      if (whitespaceOnly || (!allowEmpty && (!key || key.length < 8)) || /\s/.test(key)) {
        return fail(400, 'invalid_key', 'API key 格式不对：不能为空、不能包含空格，长度至少 8 位', en ? 'Check that you copied the full key' : '请确认复制了完整的密钥')
      }
      const needsBase = sid === 'custom' || sid === 'cloudflare' || sid === 'local-proxy' || /^custom-/.test(sid)
      const baseUrlRaw = body?.baseUrl !== undefined ? body.baseUrl : (body?.base !== undefined ? body.base : undefined)
      const baseUrl = baseUrlRaw !== undefined && baseUrlRaw !== null
        ? String(baseUrlRaw).trim().replace(/\/+$/, '')
        : (meta?.base || '')
      if (!validHttpBase(baseUrl) || (needsBase && !baseUrlRaw)) {
        return fail(400, 'invalid_base_url', '接口地址不合法：请填写以 http:// 或 https:// 开头的完整 OpenAI 兼容地址')
      }
      const loopbackOk = !!(meta?.allowLoopback && isStrictLoopbackUrl(baseUrl))
      if (!loopbackOk) {
        const guardA = await guardOutboundUrl(baseUrl, { allowPrivate: meta?.kind === 'local' })
        if (!guardA.ok) return fail(400, guardA.code, guardA.message)
        if (new URL(baseUrl).protocol !== 'https:') return fail(400, 'https_required', 'API Key 接口必须使用 HTTPS')
      }
      if (baseUrlRaw !== undefined && String(baseUrlRaw || '').trim() && meta?.base && meta.kind === 'apikey' && sid !== 'cloudflare' && !meta.allowLoopback && !sid.startsWith('custom-') && hostOfUrl(baseUrl) !== hostOfUrl(meta.base)) {
        return fail(400, 'base_url_not_allowed', `「${meta.label || sid}」只能使用官方接口地址；如需自建中转，请添加为「自定义兼容服务」并确认其可信`)
      }
      // 写盘前实测：拉取模型列表
      const modelsUrl = `${baseUrl}/models${meta?.listQuery ? `?${meta.listQuery}` : ''}`
      const probeHdrs = { accept: 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }
      const probe = await fetchJsonWithTimeout(modelsUrl, { headers: probeHdrs }, 15000).catch((e) => ({ ok: false, status: 0, error: e }))
      if (!probe.ok && (!allowEmpty || !Array.isArray(meta?.fallbackModels) || !meta.fallbackModels.length)) {
        return fail(400, 'key_verify_failed', `用这把 key 读取模型列表失败（${probe.status ? `HTTP ${probe.status}` : '网络连接失败'}）`, '请检查 key 是否正确、是否过期，以及接口地址能否正常访问')
      }
      const list = probe.ok ? (Array.isArray(probe.data?.data) ? probe.data.data : Array.isArray(probe.data?.models) ? probe.data.models : []) : []
      let models = list.map((m) => extractUpstreamModelMeta(sid, m)).filter(Boolean)
      if (!models.length && allowEmpty && Array.isArray(meta?.fallbackModels)) {
        models = meta.fallbackModels.map((m) => ({ id: m, name: m }))
      }
      await syncEngineAndHome(({ config, secrets, apikeyModels }) => {
        const entry = { ...(secrets.apikeys[sid] || {}), key, ...(allowEmpty ? { allowEmptyKey: true } : {}), verifiedAt: new Date().toISOString() }
        if (baseUrlRaw !== undefined || meta?.needsBase || meta?.allowLoopback || sid.startsWith('custom-')) entry.base = baseUrl
        secrets.apikeys[sid] = entry
        apikeyModels[sid] = { updatedAt: new Date().toISOString(), models }
        if (models.length && Array.isArray(config.dshModels?.[sid]) && config.dshModels[sid].length === 0) {
          delete config.dshModels[sid]
        }
        config.disabledSources = (config.disabledSources || []).filter((x) => x !== sid)
      })
      return ok({ ok: true, models: models.length })
    }

    if (method === 'POST' && p === '/opencode/key') {
      const key = typeof body?.key === 'string' ? body.key.trim() : ''
      if (!key || /\s/.test(key) || key.length < 8) return fail(400, 'invalid_key', 'OpenCode API key 格式不正确')
      const probe = await fetchJsonWithTimeout(`${OPENCODE_BASE}/models`, { headers: { authorization: `Bearer ${key}` } }, 15000).catch(() => null)
      if (!probe?.ok) return fail(400, 'key_verify_failed', '用这把 key 验证 OpenCode 失败，请检查 key 是否有效且已充值')
      const models = (Array.isArray(probe.data?.data) ? probe.data.data : []).map((m) => extractUpstreamModelMeta('opencode', m)).filter(Boolean)
      await syncEngineAndHome(({ secrets, apikeyModels, config }) => {
        secrets.apikeys.opencode = { key, base: OPENCODE_BASE, verifiedAt: new Date().toISOString() }
        apikeyModels.opencode = { updatedAt: new Date().toISOString(), models }
        if (models.length && Array.isArray(config.dshModels?.opencode) && config.dshModels.opencode.length === 0) {
          delete config.dshModels.opencode
        }
        config.disabledSources = (config.disabledSources || []).filter((x) => x !== 'opencode')
      })
      return ok({ ok: true, models: models.length })
    }

    if (method === 'POST' && p === '/custom-sources') {
      const name = typeof body?.name === 'string' ? body.name.trim() : ''
      const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl.trim().replace(/\/+$/, '') : ''
      const key = typeof body?.key === 'string' ? body.key.trim() : ''
      const cycle = ['daily', 'monthly', 'forever', 'once'].includes(body?.cycle) ? body.cycle : 'forever'
      if (!name || name.length > 40) return fail(400, 'bad_name', '服务名称不能为空，且不超过 40 个字符')
      if (!validHttpBase(baseUrl)) return fail(400, 'invalid_base_url', '接口地址应以 http:// 或 https:// 开头')
      const guardC = await guardOutboundUrl(baseUrl)
      if (!guardC.ok) return fail(400, guardC.code, guardC.message)
      if (new URL(baseUrl).protocol !== 'https:') return fail(400, 'https_required', '自定义 API Key 服务必须使用 HTTPS')
      if (!key || /\s/.test(key) || key.length < 8) return fail(400, 'invalid_key', 'API key 不能为空、不能含空格且长度至少 8 位')
      const probe = await fetchJsonWithTimeout(`${baseUrl}/models`, { headers: { authorization: `Bearer ${key}` } }, 15000).catch(() => null)
      if (!probe?.ok) return fail(400, 'key_verify_failed', `连接 ${baseUrl}/models 失败（${probe?.status || '网络错误'}），请检查地址和 key`)
      const rawList = Array.isArray(probe.data?.data) ? probe.data.data : (Array.isArray(probe.data?.models) ? probe.data.models : [])
      const models = rawList.map((m) => extractUpstreamModelMeta('custom', m)).filter(Boolean)
      let newId = ''
      await syncEngineAndHome(({ secrets, apikeyModels, config }) => {
        do {
          newId = `custom-${randomBytes(4).toString('hex')}`
        } while (secrets.apikeys[newId])
        const entry = { key, base: baseUrl, label: name, free: !!body?.free, cycle, verifiedAt: new Date().toISOString() }
        if (typeof body?.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.until)) entry.until = body.until
        secrets.apikeys[newId] = entry
        apikeyModels[newId] = { updatedAt: new Date().toISOString(), models }
        config.disabledSources = (config.disabledSources || []).filter((x) => x !== newId)
      })
      return ok({ id: newId, models: models.length })
    }

    // ---- OAuth 登录会话 ----
    if (seg[0] === 'sources' && seg[1] && seg[2] === 'login' && method === 'POST') {
      const sid = normalizeSourceId(seg[1])
      try {
        const r = await startOAuthLogin(sid)
        return ok(r)
      } catch (e) {
        if (e instanceof ControlError) return fail(e.status, e.code, e.message, e.hint)
        throw e
      }
    }
    if (seg[0] === 'login' && seg[1] && seg.length === 2) {
      const sid = seg[1]
      if (!/^[A-Za-z0-9._-]{1,120}$/.test(sid)) return fail(400, 'bad_session', '登录会话 id 不合法')
      if (method === 'GET') {
        const pendingSec = pendingSecondaryOAuth.get(sid)
        const local = sessions.get(sid)
        // 登录会话完全由本进程持有，不查询任何外部服务。
        const state = local || { id: sid, status: 'error', error: en ? 'Session not found or expired' : '登录会话不存在或已结束' }
        if (pendingSec) {
          if (Date.now() - pendingSec.startedAt > 15 * 60 * 1000) {
            await restoreCaptureDir(pendingSec)
            pendingSecondaryOAuth.delete(sid)
          } else if (state && state.status === 'ok') {
            const fin = await finalizeSecondaryOAuthCapture(pendingSec)
            if (fin.ok) {
              pendingSecondaryOAuth.delete(sid)
              return ok({ ...state, status: 'ok', secondarySaved: true })
            }
            return ok({ ...state, secondarySaved: false, secondaryCaptureError: fin.error })
          } else if (state && (state.status === 'error' || state.status === 'cancelled' || state.status === 'expired')) {
            await restoreCaptureDir(pendingSec)
            pendingSecondaryOAuth.delete(sid)
          }
        }
        return ok(state)
      }
      if (method === 'DELETE') {
        const pendingSec = pendingSecondaryOAuth.get(sid)
        if (pendingSec) {
          await restoreCaptureDir(pendingSec)
          pendingSecondaryOAuth.delete(sid)
        }
        const local = sessions.get(sid)
        if (local) { local.cancelled = true; local.status = 'cancelled' }
        sessions.delete(sid)
        return ok({ cancelled: true })
      }
    }
    if (seg[0] === 'login' && seg[1] && seg[2] === 'callback' && seg.length === 3 && method === 'POST') {
      const redirectUrl = typeof body?.redirectUrl === 'string' ? body.redirectUrl.trim() : ''
      const session = sessions.get(seg[1])
      if (!session) return fail(404, 'bad_session', '登录会话不存在或已结束，请重新发起登录')
      if (!redirectUrl) return fail(400, 'bad_redirect', en ? 'Paste the redirect URL or code' : '请粘贴跳转链接或授权码')
      if (!session.pasteAny && !/^https?:\/\/\S+[?&]code=/i.test(redirectUrl)) {
        return fail(400, 'bad_redirect', '跳转链接格式不对：需要是带 code= 的完整 http(s) 地址')
      }
      try {
        const r = await submitEngineLogin({ sid: session.sid, session, input: redirectUrl })
        if (r?.status === 'ok' || !r?.error) {
          await syncDshIfEnabled({ forceRefresh: true }).catch(() => {})
        }
        return ok({ ...session, ...r })
      } catch (e) {
        return fail(400, 'login_failed', e?.message || String(e))
      }
    }

    // ---- 运维与智能路由子路由（/gateway/traces*, /smart-router/*, /backup/*, /channels/load-batch） ----
    const opsOut = await handleOpsRoutes({ method, p, u, body, en, ok, fail }, {
      modelHome,
      dshHome,
      fp,
      localGateway,
      channelBatch,
      readJsonSafe,
      readCreditSamples,
      buildLiveCreditEntries,
      syncEngineAndHome,
      syncDshIfEnabled,
      refreshDirectProviders,
      orchestrator,
      visionBridge,
    })
    if (opsOut !== undefined) return opsOut

    // ---- 进阶与新生态子路由（/events/poll, /gateway/budget*, /gateway/kv-inspector*, /gateway/subtask-cache*, /account-pool/*, /ecosystem/*, /arena/*, /web-cdp/*, /gateway/privacy*, /catalog-radar/*, /strategy/*, /hooks/*, /attribution/*, /replay/*, /notifications/*, /lan-gateway/*, /quota-drainer/*） ----
    const v126Out = await handleV126Routes({ method, p, u, body, en, ok, fail }, { localGateway, tokenSaver })
    if (v126Out !== undefined) return v126Out
    const advOut = await handleAdvancedRoutes({ method, p, u, body, en, ok, fail }, {
      modelHome,
      dshHome,
      fp,
      localGateway,
      eventBus: sharedEventBus,
      readJsonSafe,
      syncEngineAndHome,
      syncDshIfEnabled,
      orchestrator,
      readCreditSamples,
      buildLiveCreditEntries,
      getHealthMetrics: () => providerHealth.snapshotMetrics?.() || providerHealth.snapshotAll(),
      pluginVersion: BACKEND_VERSION,
      getRecentFailures: async () => {
        const st = await readJsonSafe(fp('stats.json'), { recs: [] })
        const recs = Array.isArray(st?.recs) ? st.recs : []
        return recs.filter((r) => r && r.f === true).slice(-10).map((r) => ({
          t: Number(r.t) || 0, p: String(r.p || ''), m: String(r.m || ''), l: Number(r.l) || 0, k: String(r.k || ''),
        }))
      },
      getDshDiff: async () => {
        const engineText = await readEngine(fp('engine.yaml')).catch(() => '')
        const extraProviders = channelExtraProviders(modelHome, dshHome, accounts)
        if (!engineText && !extraProviders.length) return { ok: true, empty: true, missing: [], missingModels: 0, needsReconcile: false }
        const data = await loadHomeData()
        const modelMetaDoc = await readCombinedMetaDoc(data.apikeyModels)
        const bg = localGateway ? localGateway.status() : null
        return syncToDsh({
          dshHome, profileDir: options.profileDir, engineText: engineText || '', extraProviders,
          gatewayPort: bg?.running ? bg.port : undefined, apply: false,
          modelContextMap: data.config?.dshModelContext || {}, modelMetaDoc, healthMaxTokens: data.health?.maxTokens || {},
        })
      },
    })
    if (advOut !== undefined) return advOut

    // ---- 签到与自动化子路由（已抽离至 core/routes/checkin-routes.js） ----
    const ckOut = await handleCheckinRoutes({ method, p, body, en, ok, fail }, {
      modelHome,
      fp,
      openChannelApp,
      channelForId,
      appForChannel,
      readCheckinDoc,
      localDateYMD,
      isCheckinRunning: () => checkinRunning,
      runLocalCheckin,
      readAutomationDoc,
      inspectEngineAuthFiles,
      validHHMM,
      writeAutomationDoc,
      ENGINE_REFRESH_PROVIDERS,
      runWorkbuddyGrowth,
      runEngineAutoRenew,
      loadHomeData,
      MANUAL_CHECKIN_PRESETS,
      DEFAULT_CHECKIN_PROVIDERS,
      normalizeCheckinProviders,
      withFileLock,
      readJsonSafe,
      writeBatchAtomic,
    })
    if (ckOut !== undefined) return ckOut

    return fail(404, 'not_found', `接口不存在：${method} ${p}`)
  }

  async function buildStats() {
    return buildStatsInner()
  }

  // 积分线路采样（用来算实测燃烧速率）；文件不存在就当没有采样
  async function readCreditSamples() {
    const doc = await readJsonSafe(fp('credit-samples.json'), { samples: {} })
    const samples = doc && typeof doc.samples === 'object' && doc.samples ? doc.samples : {}
    return { samples }
  }

  async function buildStatsInner() {
    const data = await loadHomeData()
    const recs = mergedGatewayRecs(data.recs)
    const now = Date.now()
    const byKey = {}
    const bySource = {}
    const byModel = {}
    for (const r of recs) {
      if (r.k) (byKey[r.k] = byKey[r.k] || []).push(r)
      if (r.p) (bySource[r.p] = bySource[r.p] || []).push(r)
      if (r.m) (byModel[r.m] = byModel[r.m] || []).push(r)
    }
    const mapBucket = (obj) => Object.fromEntries(Object.entries(obj).map(([k, list]) => [k, statsBucket(list, now)]))
    return {
      updatedAt: new Date(now).toISOString(),
      total: statsBucket(recs, now),
      byKey: mapBucket(byKey),
      bySource: mapBucket(bySource),
      byModel: mapBucket(byModel),
    }
  }

  // ---- OAuth 备用捕获辅助 ----
  function extractOAuthLabel (obj) {
    const raw = obj?.email || obj?.user_email || obj?.account || obj?.account_id || obj?.user?.email || obj?.user?.username || obj?.nickname || obj?.name || ''
    const s = typeof raw === 'string' ? raw.trim() : ''
    if (!s) return '备用 OAuth 账号'
    if (s.includes('@')) {
      const parts = s.split('@')
      const u = parts[0]
      const d = parts.slice(1).join('@')
      return (u.length > 2 ? u.slice(0, 2) + '***' : u + '***') + '@' + d
    }
    return maskSecret(s) || '备用 OAuth 账号'
  }

  async function restoreCaptureDir (item) {
    try {
      await mkdir(fp('auth'), { recursive: true })
      for (const f of await readdir(item.tmpDir)) {
        await rename(join(item.tmpDir, f), fp('auth', f)).catch(() => {})
      }
      await rm(item.tmpDir, { recursive: true, force: true }).catch(() => {})
    } catch { /* best effort */ }
  }

  async function finalizeSecondaryOAuthCapture (item) {
    try {
      await mkdir(fp('auth'), { recursive: true })
      const newFiles = (await readdir(fp('auth'))).filter((f) => f.startsWith(item.filePrefix) && f.endsWith('.json'))
      if (!newFiles.length) return { ok: false, error: '未检测到新生成的 OAuth 凭据文件，请确认授权已完成' }
      const slotDir = fp('backups', 'auth-slots', item.sid, 'secondary')
      await rm(slotDir, { recursive: true, force: true }).catch(() => {})
      await mkdir(slotDir, { recursive: true })
      let firstParsed = null
      for (const f of newFiles) {
        await copyFile(fp('auth', f), join(slotDir, f))
        if (!firstParsed) firstParsed = await readJsonSafe(fp('auth', f), null)
      }
      for (const f of newFiles) await unlink(fp('auth', f)).catch(() => {})
      await restoreCaptureDir(item)
      const labelEmail = extractOAuthLabel(firstParsed)
      await syncEngineAndHome(({ authMethods }) => {
        if (!authMethods.sources) authMethods.sources = {}
        const prev = authMethods.sources[item.sid] || {}
        authMethods.sources[item.sid] = {
          ...prev,
          autoFailover: prev.autoFailover !== false,
          secondary: {
            method: 'oauth',
            oauthSnapshotDir: slotDir,
            oauthFiles: newFiles,
            maskedAccount: labelEmail,
            label: '备用 OAuth 账号',
            verifiedAt: new Date().toISOString(),
          },
        }
      })
      return { ok: true, files: newFiles.length, label: labelEmail }
    } catch (e) {
      await restoreCaptureDir(item).catch(() => {})
      return { ok: false, error: e?.message || String(e) }
    }
  }

  // ---- 渠道主备凭据存储与读取 ----
  async function readChannelAuthDoc () {
    const doc = await readJsonSafe(fp('channel-auth-methods.json'), { channels: {} })
    if (!doc || typeof doc !== 'object' || !doc.channels || typeof doc.channels !== 'object') return { channels: {} }
    return doc
  }

  let lastProviderRefreshAt = 0
  let providerRefreshInflight = null
  async function refreshDirectProviders ({ force = false } = {}) {
    const now = Date.now()
    if (!force && lastProviderRefreshAt && (now - lastProviderRefreshAt) < 3000) return null
    if (providerRefreshInflight) return providerRefreshInflight
    providerRefreshInflight = (async () => {
      const cfg = (await readJsonSafe(fp('config.json'), {})) || {}
      const disabled = new Set(Array.isArray(cfg.disabledSources) ? cfg.disabledSources : [])
      if (cfg.exposeTraeDirect !== true) {
        disabled.add('trae')
        disabled.add('trae-global')
      }
      if (cfg.traeEnableEnterprise !== true) {
        disabled.add('trae-enterprise')
      }
      const res = await refreshProviderSnapshot(modelHome, dshHome, {
        profileDir: options.profileDir,
        disabled,
        enableEnterprise: cfg.traeEnableEnterprise === true,
        backfillCacheUsage: cfg.traeBackfillCacheUsage === true,
        pickChannelModels: makeChannelModelPicker(modelHome),
        onWarn: () => {},
      })
      lastProviderRefreshAt = Date.now()
      return res
    })()
    try { return await providerRefreshInflight } finally { providerRefreshInflight = null }
  }

  async function writeChannelAuthDoc (doc) {
    await writeBatchAtomic(modelHome, [[fp('channel-auth-methods.json'), doc]])
    lastProviderRefreshAt = 0
    channelBatch?.invalidate?.()
    void refreshDirectProviders({ force: true }).catch(() => {})
  }

  function isChannelSlotConfigured (slot, defaultMethod, cid) {
    if (!slot || typeof slot !== 'object') return false
    const m = slot.method || defaultMethod
    if (isAutoChannelMethod(m)) return true
    const req = (cid && CHANNEL_AUTH_META[cid]?.required?.[m]) || (m === 'manual_token' ? ['token', 'accessToken'] : ['token', 'cookie', 'pat'])
    if (req.length === 2 && req[0] === 'token' && req[1] === 'accessToken') {
      return !!(slot.token && String(slot.token).trim()) || !!(slot.accessToken && String(slot.accessToken).trim())
    }
    return req.every((k) => (typeof slot[k] === 'string' && slot[k].trim().length > 0) || (k === 'token' && typeof slot.xhx_token === 'string' && slot.xhx_token.trim()))
  }

function cleanChannelSlotFields (cid, methodName, src, fallback = {}) {
    const cMeta = CHANNEL_AUTH_META[cid]
    if (!cMeta) return null
    if (isAutoChannelMethod(methodName)) {
      const label = typeof src.label === 'string' && src.label.trim() ? src.label.trim() : ''
      return label ? { label } : {}
    }
    const pick = (k) => {
      const v = src[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
      if (fallback && typeof fallback[k] === 'string' && fallback[k]) return fallback[k]
      return ''
    }
    const fields = {}
    if (methodName === 'manual_token' && cid === 'trae') {
      fields.accessToken = pick('accessToken') || pick('token')
      fields.region = src.region === 'ai' ? 'ai' : (src.region === 'cn' ? 'cn' : (fallback.region || 'cn'))
      fields.deviceId = pick('deviceId')
      fields.label = pick('label')
      if (!fields.accessToken) return null
      return fields
    }
    if (methodName === 'manual_token' && cid === 'lobsterai') {
      fields.token = pick('token') || pick('accessToken')
      const rt = pick('refreshToken')
      if (rt) fields.refreshToken = rt
      fields.label = pick('label')
      fields.apiOrigin = (src.apiOrigin !== undefined && String(src.apiOrigin).trim() ? String(src.apiOrigin).trim().replace(/\/+$/, '') : (fallback.apiOrigin || 'https://lobsterai-server.youdao.com'))
      if (!fields.token) return null
      if (!validHttpBase(fields.apiOrigin) || !isHttpsOfficialHost(fields.apiOrigin, 'youdao.com')) return null
      return fields
    }
    for (const reqKey of (cMeta.required?.[methodName] || [])) {
      let val = pick(reqKey)
      if (!val && reqKey === 'token' && cid === 'xiaohuanxiong') val = pick('xhx_token')
      fields[reqKey] = val
      if (!val) return null
    }
    if (methodName === 'manual_aks') {
      const secTok = pick('token') || pick('securityToken')
      if (secTok) fields.token = secTok
      fields.label = pick('label')
    }
    if (methodName === 'manual_pat' || methodName === 'manual_cookie' || methodName === 'slot1' || methodName === 'slot2' || methodName === 'web_loopback' || cid === 'meoo' || cid === 'qwenwork' || cid === 'xiaohuanxiong') {
      fields.label = pick('label')
    }
    if (cid === 'xiaohuanxiong' && (methodName === 'slot1' || methodName === 'slot2' || methodName === 'web_loopback')) {
      const rt = pick('refreshToken') || pick('refresh_token')
      if (rt) fields.refreshToken = rt
    }
    if (methodName === 'manual_pat') fields.region = src.region === 'global' ? 'global' : (src.region === 'cn' ? 'cn' : (fallback.region || 'cn'))
    if (cid === 'meoo') {
      fields.baseUrl = (src.baseUrl !== undefined && String(src.baseUrl).trim() ? String(src.baseUrl).trim().replace(/\/+$/, '') : (fallback.baseUrl || 'https://meoo.com'))
      // 秒悟渠道只允许官方域名（https），避免把令牌发往被篡改的地址
      if (!validHttpBase(fields.baseUrl) || !isHttpsOfficialHost(fields.baseUrl, 'meoo.com')) return null
    }
    if (cid === 'qwenwork') {
      fields.apiOrigin = (src.apiOrigin !== undefined && String(src.apiOrigin).trim() ? String(src.apiOrigin).trim().replace(/\/+$/, '') : (fallback.apiOrigin || 'https://gateway.qwenwork.cn'))
      if (!validHttpBase(fields.apiOrigin) || !isHttpsOfficialHost(fields.apiOrigin, 'qwenwork.cn')) return null
      fields.deviceId = pick('deviceId')
    }
    return fields
  }

  function channelSlotSecret (slot) {
    if (!slot) return ''
    return slot.accessToken || slot.token || slot.pat || slot.cookie || slot.accessKeyId || ''
  }

  async function presentChannelPublic (cid) {
    const cMeta = CHANNEL_AUTH_META[cid]
    const doc = await readChannelAuthDoc()
    const entry = doc.channels[cid] || {}
    const primSlot = entry.primary || { method: cMeta.defaultPrimary }
    const secSlot = entry.secondary || { method: cMeta.defaultSecondary }
    const active = entry.active === 'secondary' && isChannelSlotConfigured(entry.secondary, cMeta.defaultSecondary, cid) ? 'secondary' : 'primary'
    const renderSlot = (slot, fallbackMethod) => {
      const m = slot.method || fallbackMethod
      const mLabel = (cMeta.methods.find((x) => x.method === m) || {}).label || m
      const configured = isChannelSlotConfigured(slot, fallbackMethod, cid)
      const secVal = channelSlotSecret(slot)
      const baseUrl = slot.baseUrl || slot.apiOrigin || ''
      const maskedAccount = (m === 'manual_cookie' || m === 'local_cookie' || m === 'scan_cookie')
        ? (secVal ? 'Cookie …' + secVal.slice(-4) : '')
        : (secVal ? maskSecret(secVal) : '')
      return {
        method: m,
        methodLabel: mLabel,
        label: slot.label || mLabel,
        configured,
        maskedAccount: configured ? maskedAccount : '',
        maskedKey: configured && secVal ? maskSecret(secVal) : '',
        baseUrl,
        region: slot.region || '',
        hasDeviceId: !!slot.deviceId,
        detail: isAutoChannelMethod(m) ? '自动读取本机已登录凭据（只读）' : '使用本槽位保存的独立凭据查询账号与签到',
        availableMethods: cMeta.methods,
        verifiedAt: slot.verifiedAt || null,
      }
    }
    return {
      id: cid,
      kind: 'channel',
      active,
      autoFailover: false,
      lastSwitchReason: entry.lastSwitchReason || null,
      lastSwitchedAt: entry.lastSwitchedAt || null,
      note: '主用/备用用于本渠道的账号查询与签到凭据',
      primary: renderSlot(primSlot, cMeta.defaultPrimary),
      secondary: renderSlot(secSlot, cMeta.defaultSecondary),
    }
  }

  async function getChannelCredential (cid) {
    if (!CHANNEL_AUTH_META[cid]) return null
    const cMeta = CHANNEL_AUTH_META[cid]
    const doc = await readChannelAuthDoc()
    const entry = doc.channels[cid]
    if (!entry) return null
    const active = entry.active === 'secondary' && isChannelSlotConfigured(entry.secondary, cMeta.defaultSecondary, cid) ? 'secondary' : 'primary'
    const slot = active === 'secondary' ? entry.secondary : (entry.primary || { method: cMeta.defaultPrimary })
    if (!slot || isAutoChannelMethod(slot.method)) return null
    return { ...slot, slotId: active, activeSlot: active }
  }

  async function getChannelCredentials (cid) {
    if (!CHANNEL_AUTH_META[cid]) return []
    const cMeta = CHANNEL_AUTH_META[cid]
    const doc = await readChannelAuthDoc()
    const entry = doc.channels[cid]
    if (!entry) return []
    const active = entry.active === 'secondary' && isChannelSlotConfigured(entry.secondary, cMeta.defaultSecondary, cid) ? 'secondary' : 'primary'
    const list = []
    for (const slotId of (active === 'secondary' ? ['secondary', 'primary'] : ['primary', 'secondary'])) {
      const slot = entry[slotId]
      if (!slot || isAutoChannelMethod(slot.method)) continue
      if (!isChannelSlotConfigured(slot, slotId === 'secondary' ? cMeta.defaultSecondary : cMeta.defaultPrimary, cid)) continue
      list.push({ ...slot, slotId, activeSlot: active === slotId })
    }
    return list
  }

  async function syncChannelCheckin (cid) {
    try {
      if (cid === 'xiaohuanxiong') {
        const cred = await getChannelCredential(cid)
        const activeId = 'channel-' + cid + '-' + (cred?.activeSlot === 'secondary' ? 'secondary' : 'primary')
        const label = cred?.label || (cred?.activeSlot === 'secondary' ? '小浣熊主备槽位（备用）' : '小浣熊主备槽位（主用）')
        // 本地 secrets.json：严格按 { accounts: [...] } 结构维护，绝不破坏已有结构
        await withFileLock(modelHome, async () => {
          const secrets = await readJsonSafe(fp('secrets.json'), {})
          if (!secrets || typeof secrets !== 'object') return
          const checkin = (secrets.checkin && typeof secrets.checkin === 'object') ? { ...secrets.checkin } : {}
          const manual = (checkin.manual && typeof checkin.manual === 'object') ? { ...checkin.manual } : {}
          const prev = manual.xiaohuanxiong
          let list = []
          if (Array.isArray(prev)) list = prev
          else if (prev && Array.isArray(prev.accounts)) list = prev.accounts
          else if (prev && typeof prev === 'object') {
            // 兼容历史遗留的非标准写法，尽量提取 xhx_token 迁移到 accounts
            for (const [k, v] of Object.entries(prev)) {
              if (v && typeof v === 'object') {
                const tok = v.fields?.xhx_token || v.xhx_token || (typeof v.fields?.token === 'string' ? v.fields.token : '')
                if (tok) list.push({ id: String(v.id || k), name: String(v.label || v.name || k), xhx_token: tok })
              }
            }
          }
          const isOwn = (a) => a && String(a.id || '').startsWith('channel-xiaohuanxiong-')
          const own = list.filter((a) => a && typeof a === 'object' && isOwn(a))
          const kept = list.filter((a) => a && typeof a === 'object' && !isOwn(a)).map((a) => {
            if (a.fields && !a.xhx_token && a.fields.xhx_token) { const { fields, ...rest } = a; return { ...rest, xhx_token: fields.xhx_token } }
            return a
          })
          if (cred && cred.token) kept.push({ id: activeId, name: String(label).slice(0, 24), xhx_token: String(cred.token).trim(), savedAt: new Date().toISOString() })
          // 守卫：无凭据且无本插件历史记录需清理时，不触碰 secrets
          if (!cred && own.length === 0) return
          if (kept.length) manual.xiaohuanxiong = { accounts: kept }
          else delete manual.xiaohuanxiong
          if (Object.keys(manual).length) checkin.manual = manual
          else delete checkin.manual
          if (Object.keys(checkin).length) secrets.checkin = checkin
          else delete secrets.checkin
          await writeBatchAtomic(modelHome, [[fp('secrets.json'), secrets]])
        }).catch(() => {})
      } else if (cid === 'doubao') {
        // 豆包槽位直接由本地无头签到读取，无需外部转发
      }
    } catch { /* 尽力同步，不阻断槽位保存与切换 */ }
  }

  // ---------------------------------------------------------------
  // 本地签到与自动化：按供应商独立定时签到、WorkBuddy 成长中心（默认关）、安全 OAuth 续期（默认关）
  // ---------------------------------------------------------------
  const DEFAULT_CHECKIN_PROVIDERS = {
    trae: { enabled: true, time: '09:10', distinctDevice: false },
    workbuddy: { enabled: true, time: '09:15' },
    codearts: { enabled: true, time: '09:20' },
    qoder: { enabled: true, time: '10:05' },
    doubao: { enabled: false, time: '09:25' },
    lobsterai: { enabled: false, time: '09:30' },
  }
  const CHECKIN_LABELS = [
    ['trae', 'Trae'],
    ['workbuddy', 'WorkBuddy'],
    ['codearts', '华为云 CodeArts'],
    ['qoder', 'Qoder'],
    ['doubao', '豆包（无头浏览器）'],
    ['lobsterai', '网易有道龙虾（高风控）'],
  ]
  const UNSUPPORTED_CHECKIN_LIST = [
    ['officeace', '果办 OfficeAce', '官方暂未提供每日签到接口'],
    ['xiaohuanxiong', '商汤小浣熊', '官方暂未开放稳定签到接口'],
  ]
  function localDateYMD (d = new Date()) {
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }
  function localTimeHHMM (d = new Date()) {
    const p = (n) => String(n).padStart(2, '0')
    return `${p(d.getHours())}:${p(d.getMinutes())}`
  }
  function validHHMM (s) {
    return typeof s === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s)
  }
  function normalizeCheckinProviders (raw) {
    const src = raw && typeof raw === 'object' ? raw : {}
    const out = {}
    for (const [id, def] of Object.entries(DEFAULT_CHECKIN_PROVIDERS)) {
      const cur = src[id] && typeof src[id] === 'object' ? src[id] : {}
      out[id] = {
        enabled: cur.enabled !== undefined ? !!cur.enabled : def.enabled,
        time: validHHMM(cur.time) ? cur.time : def.time,
        ...(id === 'trae' ? { distinctDevice: cur.distinctDevice === true } : {}),
      }
    }
    return out
  }
  function normalizeAutomationDoc (raw) {
    const src = raw && typeof raw === 'object' ? raw : {}
    const wbSrc = src.growth && src.growth.workbuddy && typeof src.growth.workbuddy === 'object' ? src.growth.workbuddy : {}
    const rnSrc = src.renew && typeof src.renew === 'object' ? src.renew : {}
    const rnProvSrc = rnSrc.providers && typeof rnSrc.providers === 'object' ? rnSrc.providers : {}
    const providers = {}
    for (const pid of ENGINE_REFRESH_PROVIDERS) {
      providers[pid] = rnProvSrc[pid] !== false
    }
    return {
      growth: {
        workbuddy: {
          autoRedeem: wbSrc.autoRedeem === true,
          autoActivity: wbSrc.autoActivity === true,
          time: validHHMM(wbSrc.time) ? wbSrc.time : '09:30',
          lastDate: String(wbSrc.lastDate || ''),
          lastRunAt: String(wbSrc.lastRunAt || ''),
          statusResults: Array.isArray(wbSrc.statusResults) ? wbSrc.statusResults : [],
          redeemResults: Array.isArray(wbSrc.redeemResults) ? wbSrc.redeemResults : [],
          activityResults: Array.isArray(wbSrc.activityResults) ? wbSrc.activityResults : [],
        },
      },
      renew: {
        enabled: rnSrc.enabled === true,
        intervalMin: Number.isFinite(Number(rnSrc.intervalMin)) && Number(rnSrc.intervalMin) >= 5 ? Math.round(Number(rnSrc.intervalMin)) : 15,
        skewMin: Number.isFinite(Number(rnSrc.skewMin)) && Number(rnSrc.skewMin) >= 5 ? Math.round(Number(rnSrc.skewMin)) : 30,
        providers,
        lastRunAt: String(rnSrc.lastRunAt || ''),
        results: Array.isArray(rnSrc.results) ? rnSrc.results : [],
      },
    }
  }

  let channelAccessRef = null
  let checkinRunning = false
  let growthRunning = false
  let renewRunning = false
  let checkinTimer = null
  let checkinLoop = null

  function channelAccess () {
    if (!channelAccessRef) {
      channelAccessRef = createChannelAccess({
        dshHome,
        profileDir: options.profileDir,
        getChannelCredential: (cid) => getChannelCredential(cid),
        getChannelCredentials: (cid) => getChannelCredentials(cid),
      })
    }
    return channelAccessRef
  }
  const channelBatch = createChannelBatchLoader({
    getChannelAccess: channelAccess,
    onLoaded: (cid, data) => { try { cacheChannelCreditSnapshot(cid, data) } catch { /* ignore */ } },
  })
  const credWatcher = createCredentialWatcher({ debounceMs: 400 })
  credWatcher.watchFiles([
    fp('channel-auth-methods.json'),
    ...(dshHome ? [join(dshHome, '.codearts-accounts.json'), join(dshHome, '.huawei-connect', 'accounts.json')] : []),
  ], () => {
    try { channelBatch.invalidate() } catch { /* ignore */ }
    sharedEventBus.emit('credit', { reason: 'cred_watch' })
  })

  function mergeCheckinResults (rawResults, providers) {
    const byId = new Map((Array.isArray(rawResults) ? rawResults : []).filter((x) => x && x.id).map((x) => [x.id, x]))
    const out = []
    for (const [cid, label] of CHECKIN_LABELS) {
      if (byId.has(cid)) {
        out.push({ ...byId.get(cid), label })
      } else {
        out.push({
          id: cid,
          label,
          state: providers[cid]?.enabled === false ? 'skipped' : 'none',
          amount: 0,
          message: providers[cid]?.enabled === false ? '已关闭自动签到' : '今日尚未执行',
          accounts: [],
          at: '',
        })
      }
    }
    for (const [cid, label, msg] of UNSUPPORTED_CHECKIN_LIST) {
      out.push({ id: cid, label, state: 'unsupported', amount: 0, message: msg, accounts: [], at: '' })
    }
    return out
  }

  async function readCheckinDoc () {
    const raw = (await readJsonSafe(fp('checkin.json'), {})) || {}
    const providers = normalizeCheckinProviders(raw.providers)
    return { ...raw, auto: raw.auto !== false, providers, results: mergeCheckinResults(raw.results, providers) }
  }

  async function readAutomationDoc () {
    const raw = await readJsonSafe(fp('automation.json'), {})
    return normalizeAutomationDoc(raw)
  }

  async function writeAutomationDoc (mutator) {
    let result = null
    await withFileLock(modelHome, async () => {
      const doc = normalizeAutomationDoc(await readJsonSafe(fp('automation.json'), {}))
      mutator(doc)
      await writeBatchAtomic(modelHome, [[fp('automation.json'), doc]])
      result = doc
    })
    return result
  }

  function summarizeCheckinResult (raw) {
    if (!Array.isArray(raw)) {
      return {
        state: raw?.state || 'none',
        amount: raw?.amount ?? raw?.credit ?? 0,
        message: raw?.message || raw?.error || '',
      }
    }
    if (!raw.length) return { state: 'none', amount: 0, message: '没有可用账号' }
    const signed = raw.filter((x) => x && (x.state === 'signed' || x.state === 'done' || x.claimed === true))
    const already = raw.filter((x) => x && x.state === 'already')
    const needsVer = raw.filter((x) => x && x.state === 'needs_verification')
    const clientReq = raw.filter((x) => x && x.state === 'client_required')
    const needsRelogin = raw.filter((x) => x && x.state === 'needs_relogin')
    const busyList = raw.filter((x) => x && x.state === 'busy')
    const failed = raw.filter((x) => x && x.state === 'failed')
    const skipped = raw.filter((x) => x && x.state === 'skipped')
    const amount = raw.reduce((s, x) => {
      if (!x) return s
      const okItem = x.state === 'signed' || x.state === 'done' || x.state === 'already' || x.claimed === true
      return okItem ? s + (Number(x.amount ?? x.credit) || 0) : s
    }, 0)
    const state = signed.length ? 'signed'
      : already.length ? 'already'
        : needsVer.length ? 'needs_verification'
          : clientReq.length ? 'client_required'
            : needsRelogin.length ? 'needs_relogin'
              : busyList.length ? 'busy'
                : failed.length ? 'failed'
                  : skipped.length === raw.length ? 'skipped'
                    : 'none'
    const parts = raw.map((x) => {
      const who = x?.label || x?.accountId || ''
      const st = x?.state || 'none'
      const note = x?.message || x?.error || ''
      return [who, st, note].filter(Boolean).join(' ')
    }).filter(Boolean)
    return { state, amount, message: parts.join('；').slice(0, 240) }
  }

  function isSettledCheckinState (st) {
    return st === 'signed' || st === 'already'
  }

  async function runLocalCheckin ({ force = false, onlyProvider = '' } = {}) {
    const existing = await readCheckinDoc()
    const today = localDateYMD()
    const sameDay = existing.date === today
    const prevResults = sameDay && Array.isArray(existing.results) ? existing.results : []
    if (!force && !onlyProvider && sameDay && prevResults.length) return existing
    if (checkinRunning) return existing
    checkinRunning = true
    const now = () => new Date().toISOString()
    const providers = normalizeCheckinProviders(existing.providers)
    const targets = onlyProvider
      ? CHECKIN_LABELS.filter(([cid]) => cid === onlyProvider)
      : CHECKIN_LABELS.filter(([cid]) => force || providers[cid]?.enabled !== false)
    const attempts = sameDay && existing.attempts && typeof existing.attempts === 'object' ? { ...existing.attempts } : {}
    const byId = new Map(prevResults.filter((x) => x && x.id).map((x) => [x.id, x]))
    try {
      for (const [cid, label] of targets) {
        const curAtt = attempts[cid] || { count: 0, lastAt: 0 }
        if (!force) {
          const prev = byId.get(cid)
          if (prev && isSettledCheckinState(prev.state)) continue
          if (curAtt.count >= 3) continue
          if (curAtt.lastAt > 0 && Date.now() - curAtt.lastAt < 60 * 60 * 1000) continue
        }
        attempts[cid] = { count: curAtt.count + 1, lastAt: Date.now() }
        try {
          const payload = cid === 'trae' ? { distinctDevice: !!providers.trae?.distinctDevice } : {}
          const r = await channelAccess().action(cid, 'checkin', payload)
          const sum = summarizeCheckinResult(r)
          byId.set(cid, {
            id: cid,
            label,
            state: sum.state,
            amount: sum.amount,
            message: sum.message,
            accounts: Array.isArray(r) ? r : [],
            at: now(),
          })
        } catch (e) {
          byId.set(cid, { id: cid, label, state: 'skipped', amount: 0, message: String(e?.message || e).slice(0, 200), accounts: [], at: now() })
        }
      }
      const results = []
      for (const [cid, label] of CHECKIN_LABELS) {
        if (byId.has(cid)) results.push(byId.get(cid))
        else results.push({ id: cid, label, state: providers[cid]?.enabled === false ? 'skipped' : 'none', amount: 0, message: providers[cid]?.enabled === false ? '已关闭自动签到' : '今日尚未执行', accounts: [], at: '' })
      }
      for (const [cid, label, msg] of UNSUPPORTED_CHECKIN_LIST) {
        results.push({ id: cid, label, state: 'unsupported', amount: 0, message: msg, accounts: [], at: '' })
      }
      const doc = { auto: existing.auto !== false, providers, date: today, lastRunAt: now(), attempts, results }
      await withFileLock(modelHome, async () => {
        const cur = await readJsonSafe(fp('checkin.json'), {})
        await writeBatchAtomic(modelHome, [[fp('checkin.json'), { ...cur, ...doc }]])
      })
      return doc
    } finally {
      checkinRunning = false
    }
  }

  async function runWorkbuddyGrowth ({ action = 'status', region, markDate = false } = {}) {
    if (growthRunning) return (await readAutomationDoc()).growth.workbuddy
    growthRunning = true
    try {
      const now = new Date().toISOString()
      const today = localDateYMD()
      let statusResults, activityResults, redeemResults
      const payload = region ? { region } : {}
      if (action === 'status') {
        statusResults = await channelAccess().action('workbuddy', 'growth-status', payload)
      } else if (action === 'activity') {
        activityResults = await channelAccess().action('workbuddy', 'growth-activity', payload)
      } else if (action === 'redeem') {
        redeemResults = await channelAccess().action('workbuddy', 'growth-redeem', payload)
      } else if (action === 'all') {
        // 先检查/点亮活跃，再兑换连签奖励，避免连签档位尚未解锁
        activityResults = await channelAccess().action('workbuddy', 'growth-activity', payload)
        redeemResults = await channelAccess().action('workbuddy', 'growth-redeem', payload)
        statusResults = await channelAccess().action('workbuddy', 'growth-status', payload)
      }
      const saved = await writeAutomationDoc((doc) => {
        const wb = doc.growth.workbuddy
        if (statusResults !== undefined) wb.statusResults = Array.isArray(statusResults) ? statusResults : []
        if (activityResults !== undefined) wb.activityResults = Array.isArray(activityResults) ? activityResults : []
        if (redeemResults !== undefined) wb.redeemResults = Array.isArray(redeemResults) ? redeemResults : []
        if (markDate || action === 'all' || action === 'redeem' || action === 'activity') wb.lastDate = today
        wb.lastRunAt = now
      })
      return saved.growth.workbuddy
    } finally {
      growthRunning = false
    }
  }

  async function runEngineAutoRenew ({ force = false, provider = '' } = {}) {
    const autoDoc = await readAutomationDoc()
    if (renewRunning) return autoDoc.renew
    renewRunning = true
    try {
      const files = await inspectEngineAuthFiles(fp('auth'))
      const skewMs = (autoDoc.renew.skewMin || 30) * 60 * 1000
      const results = []
      for (const f of files) {
        if (provider && f.type !== provider) continue
        if (!provider && !force && autoDoc.renew.providers[f.type] === false) continue
        const r = await refreshEngineAuthFile(f.path, { force, skewMs })
        results.push({ ...r, at: new Date().toISOString() })
      }
      const saved = await writeAutomationDoc((doc) => {
        doc.renew.lastRunAt = new Date().toISOString()
        doc.renew.results = results
      })
      return saved.renew
    } finally {
      renewRunning = false
    }
  }

  function scheduleAutomations () {
    if (checkinTimer) return
    let lastHealthAlertAt = 0
    const tick = async () => {
      const today = localDateYMD()
      const hhmm = localTimeHHMM()
      try {
        const ck = await readCheckinDoc()
        if (ck.auto !== false) {
          const sameDay = ck.date === today
          const prevMap = new Map((sameDay && Array.isArray(ck.results) ? ck.results : []).map((x) => [x.id, x]))
          for (const [cid] of CHECKIN_LABELS) {
            const pCfg = ck.providers[cid]
            if (!pCfg || !pCfg.enabled) continue
            if (hhmm < pCfg.time) continue
            const prev = prevMap.get(cid)
            if (prev && isSettledCheckinState(prev.state)) continue
            await runLocalCheckin({ force: false, onlyProvider: cid })
          }
        }
      } catch { /* 自动签到失败不影响插件其它功能 */ }
      try {
        const autoDoc = await readAutomationDoc()
        const wb = autoDoc.growth.workbuddy
        if ((wb.autoActivity || wb.autoRedeem) && hhmm >= wb.time && wb.lastDate !== today) {
          const act = wb.autoActivity && wb.autoRedeem ? 'all' : (wb.autoActivity ? 'activity' : 'redeem')
          await runWorkbuddyGrowth({ action: act, markDate: true })
        }
      } catch { /* 成长自动任务失败不影响主流程 */ }
      try {
        const autoDoc = await readAutomationDoc()
        const rn = autoDoc.renew
        if (rn.enabled === true) {
          const lastMs = rn.lastRunAt ? Date.parse(rn.lastRunAt) : 0
          const intervalMs = (rn.intervalMin || 15) * 60 * 1000
          if (!lastMs || Date.now() - lastMs >= intervalMs) {
            await runEngineAutoRenew({ force: false })
          }
        }
      } catch { /* 自动续期失败不影响主流程 */ }
      try {
        const nowMs = Date.now()
        if (localGateway?.nativeNotifier && (!lastHealthAlertAt || nowMs - lastHealthAlertAt >= 6 * HOUR_MS)) {
          lastHealthAlertAt = nowMs
          const issues = []
          const [keysDoc, engineText] = await Promise.all([readJsonSafe(fp('keys.json'), { keys: [] }), readEngine(fp('engine.yaml')).catch(() => '')])
          const revoked = (Array.isArray(keysDoc?.keys) ? keysDoc.keys : []).map(normalizeKeyRecord).filter((r) => r && r.revokedAt)
          if (engineText && revoked.length) {
            let accessKeys = []
            try { const parsed = parseYaml(engineText); if (Array.isArray(parsed?.access?.['api-keys'])) accessKeys = parsed.access['api-keys'].map((x) => String(x || '').trim()).filter(Boolean) } catch { /* ignore */ }
            const leaked = accessKeys.some((k) => { const h = hashGatewayKey(k); return revoked.some((r) => (r.key && r.key === k) || (r.keyHash && r.keyHash === h)) }) || revoked.some((r) => r.key && engineText.includes(r.key))
            if (leaked) issues.push('engine.yaml 残留已吊销管理密钥')
          }
          const cooling = Object.entries(providerHealth.snapshotAll() || {}).filter(([, v]) => v && Number(v.cooldownSec) > 0).map(([k]) => k)
          if (cooling.length) issues.push(`${cooling.length} 个服务商冷却中：${cooling.slice(0, 3).join(', ')}`)
          if (issues.length) localGateway.nativeNotifier.notify({ kind: 'health', dedupeKey: 'health-alert', title: 'DSH Model Providers 健康提醒', body: issues.join('；') }).catch(() => {})
        }
      } catch { /* 本地健康巡检失败不影响主流程 */ }
    }
    checkinTimer = setTimeout(tick, 30 * 1000)
    if (checkinTimer && typeof checkinTimer.unref === 'function') checkinTimer.unref()
    checkinLoop = setInterval(tick, 60 * 1000)
    if (checkinLoop && typeof checkinLoop.unref === 'function') checkinLoop.unref()
  }
  scheduleAutomations()

  return {
    modelHome,
    handle,
    orchestrator,
    visionBridge,
    webBridge,
    tokenSaver,
    getChannelCredential,
    getChannelCredentials,
    syncChannelCheckin,
    cacheChannelCredit: (cid, res) => {
      try {
        const id = String(cid || '').toLowerCase()
        if (!id || !res) return
        const norm = (r) => { const s = String(r || '').toLowerCase(); return (s === 'ai' || s === 'global' || s === 'intl') ? 'global' : 'cn' }
        cacheChannelCreditSnapshot(id, res)
        // 自动缓存渠道最新模型清单（仅用于已登录但尚未手动保存选集时的自动注册兜底）与模型元数据（上下文 / 倍率 / 能力）
        const collected = []
        const collectedMeta = []
        const seenM = new Set()
        const pushModels = (arr) => {
          for (const m of Array.isArray(arr) ? arr : []) {
            const mid = String(typeof m === 'string' ? m : (m?.id || m?.name || '')).trim()
            if (!mid) continue
            if (!seenM.has(mid)) {
              seenM.add(mid)
              collected.push(mid)
            }
            if (m && typeof m === 'object') collectedMeta.push(m)
          }
        }
        if (Array.isArray(res)) {
          for (const x of res) pushModels(x?.data?.models || x?.models)
        } else if (Array.isArray(res?.platforms)) {
          for (const x of res.platforms) pushModels(x?.models)
        } else {
          pushModels(res?.models)
        }
        const perRegionLists = {}
        const perRegionMeta = {}
        if (id === 'workbuddy' && Array.isArray(res)) {
          for (const x of res) {
            const reg = norm(x?.region)
            const arr = x?.data?.models || x?.models
            if (!Array.isArray(arr) || !arr.length) continue
            const rKey = reg === 'global' ? 'workbuddy-global' : 'workbuddy-cn'
            perRegionLists[rKey] = perRegionLists[rKey] || []
            perRegionMeta[rKey] = perRegionMeta[rKey] || []
            const seenR = new Set(perRegionLists[rKey])
            for (const m of arr) {
              const mid = String(typeof m === 'string' ? m : (m?.id || m?.name || '')).trim()
              if (!mid) continue
              if (!seenR.has(mid)) { seenR.add(mid); perRegionLists[rKey].push(mid) }
              if (m && typeof m === 'object') perRegionMeta[rKey].push(m)
            }
          }
        }
        const glMetaArr = perRegionMeta['workbuddy-global'] || []
        const hasCacheWork = collected.length || Object.keys(perRegionLists).length
        const hasMetaWork = collectedMeta.length || glMetaArr.length
        if (hasCacheWork || hasMetaWork) {
          void (async () => {
            let cacheChanged = false
            if (hasCacheWork) {
              await withFileLock(modelHome, async () => {
                const cFile = fp('channel-models-cache.json')
                const cur = (await readJsonSafe(cFile, {})) || {}
                let dirty = false
                if (collected.length && JSON.stringify(cur[id]) !== JSON.stringify(collected)) {
                  cur[id] = collected
                  dirty = true
                }
                for (const [rk, list] of Object.entries(perRegionLists)) {
                  if (list.length && JSON.stringify(cur[rk]) !== JSON.stringify(list)) {
                    cur[rk] = list
                    dirty = true
                  }
                }
                if (!dirty) return
                cacheChanged = true
                await writeBatchAtomic(modelHome, [[cFile, cur]])
              }).catch(() => {})
            }
            let metaChanged = false
            if (hasMetaWork) {
              metaChanged = collectedMeta.length ? await mergeChannelModelMeta(id, collectedMeta) : false
              if (glMetaArr.length) {
                const glChanged = await mergeChannelModelMeta('workbuddy-global', glMetaArr)
                metaChanged = metaChanged || glChanged
              }
            }
            if ((cacheChanged || metaChanged) && ['workbuddy', 'workbuddy-global', 'codearts', 'lobsterai', 'officeace', 'qoder', 'qwenwork', 'meoo', 'trae'].includes(id)) {
              await syncDshIfEnabled({ forceRefresh: ['qoder', 'qwenwork', 'trae'].includes(id) }).catch(() => {})
            }
          })().catch(() => {})
        }
      } catch { /* ignore cache warming error */ }
    },
    syncDshIfEnabled,
    invalidateChannelBatch: (cid) => channelBatch.invalidate(cid),
    checkFailover: (sourceId, info) => triggerAutoFailoverForApi(sourceId, info),
    attachEventStream: (req, res) => sharedEventBus.attachSse(req, res),
    eventBus: sharedEventBus,
    async hostInfo() {
      return {
        port: null,
        mode: 'embedded',
        embedded: true,
        bridgeConnected: false,
        home: modelHome,
        version: BACKEND_VERSION,
      }
    },
    async close() {
      if (checkinTimer) { clearTimeout(checkinTimer); checkinTimer = null }
      if (checkinLoop) { clearInterval(checkinLoop); checkinLoop = null }
      try { credWatcher.dispose() } catch { /* ignore */ }
      try { orchestrator.dispose() } catch { /* ignore */ }
      try { await visionBridge.dispose() } catch { /* ignore */ }
      try { webBridge.dispose() } catch { /* ignore */ }
      try { tokenSaver.dispose() } catch { /* ignore */ }
    },
  }
}
