// core/providers/xiaohuanxiong.js — 商汤小浣熊（SenseTime Raccoon）自研适配模块
//
// 职责：
//   1) 本机桌面端凭据复用（~/.box-agent/config/auth.json），令牌轮转时保键序原子写回（防 refresh_conflict 掉登录）；
//   2) 单飞令牌刷新（POST /api/web/auth/v1/refresh），429 冷却保护，并发刷新零竞态；
//   3) 模型目录（GET /api/web/llm/v2/model_catalog）、积分余额（GET /api/web/points/v1/balance）、用户信息；
//   4) buildXiaohuanxiongEntries(ctx) —— 汇总桌面端 + 手动/网页授权多账号池，供内置网关挂载；
//   5) serveXiaohuanxiongChat(...) —— 标准 OpenAI SSE/JSON 转发，支持 401 单飞刷新重试与 429 多账号自动切换；
//   6) createRaccoonWebLogin(...) —— 官方 desktop_callback=loopback 本地回环网页授权登录（免 DevTools，拿双令牌）。
//
// 说明：本模块 100% 自研实现，不依赖任何第三方插件包。

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const XIAOHUANXIONG_ORIGIN = 'https://xiaohuanxiong.com'
export const XIAOHUANXIONG_LLM_BASE = `${XIAOHUANXIONG_ORIGIN}/api/web/llm/v2`
export const XIAOHUANXIONG_AUTH_BASE = `${XIAOHUANXIONG_ORIGIN}/api/web/auth/v1`
export const XIAOHUANXIONG_POINTS_BASE = `${XIAOHUANXIONG_ORIGIN}/api/web/points/v1`
export const DESKTOP_AUTH_FILENAME = 'auth.json'
export const DESKTOP_TOKEN_KEYS = Object.freeze([
  'access_token',
  'refresh_token',
  'office_identity',
  'office_org_name',
  'office_org_role',
])

const CALLBACK_PATH = '/auth/callback'
const AUTHORIZE_APP_NAME = 'DSH DeepSeek Harness'
const CLIENT_VERSION = 'v1.0.35'
const REFRESH_EARLY_MS = 5 * 60 * 1000
const REFRESH_COOLDOWN_MS = 10 * 60 * 1000
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000
const LOGIN_TIMEOUT_MS = 6 * 60 * 1000
const REQUEST_TIMEOUT_MS = 20_000
const CHAT_TIMEOUT_MS = 120_000

function isObject (v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function stripBearer (v) {
  return typeof v === 'string' ? v.replace(/^Bearer\s+/i, '').trim() : ''
}

function isIsolatedDir (p) {
  if (!p) return false
  const s = String(p).toLowerCase()
  return s.includes('\\temp\\') || s.includes('/tmp/') || s.includes('\\tmp\\') || s.includes('dmp-test-') || s.includes('dmp-xhx-')
}

export function decodeRaccoonJwt (token) {
  try {
    const parts = String(token || '').split('.')
    if (parts.length < 2) return null
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const obj = JSON.parse(Buffer.from(pad, 'base64').toString('utf8'))
    return isObject(obj) ? obj : null
  } catch {
    return null
  }
}

export function raccoonTokenExpiresAtMs (token) {
  const claims = decodeRaccoonJwt(token)
  return claims && typeof claims.exp === 'number' && Number.isFinite(claims.exp)
    ? claims.exp * 1000
    : null
}

export function raccoonHeaders (accessToken = '', extra = {}) {
  const h = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-Raccoon-Language': 'zh-CN',
    'X-Client-Platform': 'desktop',
    'X-Client-Version': CLIENT_VERSION,
    ...extra,
  }
  const tok = stripBearer(accessToken)
  if (tok) h.Authorization = `Bearer ${tok}`
  return h
}

/* ───────── 桌面端 auth.json 读写（保键序 + 原子写回 + 备份） ───────── */

export function resolveRaccoonDesktopAuthPath (env = process.env, explicitPath = '') {
  if (explicitPath) return resolve(explicitPath)
  if (env.RACCOON_AUTH_FILE && String(env.RACCOON_AUTH_FILE).trim()) return resolve(String(env.RACCOON_AUTH_FILE).trim())
  const dir = (env.BOX_AGENT_CONFIG_DIR && String(env.BOX_AGENT_CONFIG_DIR).trim())
    ? resolve(String(env.BOX_AGENT_CONFIG_DIR).trim())
    : join(homedir(), '.box-agent', 'config')
  return join(dir, DESKTOP_AUTH_FILENAME)
}

export function readRaccoonDesktopAuth (opts = {}) {
  const filePath = resolveRaccoonDesktopAuthPath(opts.env || process.env, opts.authFilePath || '')
  try {
    if (!existsSync(filePath)) return null
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!isObject(raw)) return null
    const accessToken = stripBearer(raw.access_token || raw.token || raw.auth_token || '')
    const refreshToken = stripBearer(raw.refresh_token || '')
    if (!accessToken && !refreshToken) return null
    const claims = decodeRaccoonJwt(accessToken) || {}
    return {
      source: 'desktop',
      accountKey: String(claims.sid || claims.sub || 'raccoon-desktop'),
      accessToken,
      refreshToken,
      identity: String(raw.office_identity || claims.owner_type || ''),
      orgName: String(raw.office_org_name || ''),
      orgRole: String(raw.office_org_role || ''),
      nickname: String(claims.name || ''),
      expiresAtMs: raccoonTokenExpiresAtMs(accessToken),
      authFilePath: filePath,
    }
  } catch {
    return null
  }
}

export function writeRaccoonDesktopAuthAtomic (filePath, nextTokens, opts = {}) {
  if (!filePath || !nextTokens?.accessToken) return false
  try {
    let existing = {}
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
        if (isObject(parsed)) existing = parsed
      } catch { existing = {} }
      // 首次写回前在插件数据目录保留一份备份
      if (opts.backupDir) {
        try {
          const bakPath = join(opts.backupDir, 'raccoon-desktop-auth.bak.json')
          if (!existsSync(bakPath)) {
            mkdirSync(opts.backupDir, { recursive: true })
            copyFileSync(filePath, bakPath)
          }
        } catch { /* 备份失败不阻塞刷新写回 */ }
      }
    }
    const merged = { ...existing }
    merged.access_token = stripBearer(nextTokens.accessToken)
    if (nextTokens.refreshToken) merged.refresh_token = stripBearer(nextTokens.refreshToken)
    const ordered = {}
    for (const k of DESKTOP_TOKEN_KEYS) {
      if (merged[k] !== undefined) ordered[k] = merged[k]
    }
    for (const [k, v] of Object.entries(merged)) {
      if (!(k in ordered)) ordered[k] = v
    }
    mkdirSync(dirname(filePath), { recursive: true })
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmpPath, JSON.stringify(ordered, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(tmpPath, filePath)
    } catch (err) {
      try { unlinkSync(tmpPath) } catch { /* ignore */ }
      throw err
    }
    return true
  } catch {
    return false
  }
}

/* ───────── 单飞令牌续期（防 refresh_conflict 并发踩踏） ───────── */

export function createRaccoonRefresher (deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch
  const now = deps.now || (() => Date.now())
  const authBase = (deps.authBase || XIAOHUANXIONG_AUTH_BASE).replace(/\/+$/, '')
  const inflight = new Map()
  const cooldownUntil = new Map()

  const cooldownMs = (accountKey) => {
    const until = cooldownUntil.get(accountKey)
    if (!until) return 0
    const rem = until - now()
    if (rem <= 0) {
      cooldownUntil.delete(accountKey)
      return 0
    }
    return rem
  }

  const doRefresh = async (refreshToken) => {
    const r = await fetchImpl(`${authBase}/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',
    })
    const text = await r.text().catch(() => '')
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = null }
    if (r.status === 429) {
      const err = new Error('商汤小浣熊续期端点限流中，请稍后再试')
      err.code = 'refresh_cooldown'
      err.retryAfterMs = REFRESH_COOLDOWN_MS
      throw err
    }
    const code = json?.code
    if (!r.ok || (code != null && Number(code) !== 0)) {
      const err = new Error(`商汤小浣熊续期失败（HTTP ${r.status}${code != null ? ` / code ${code}` : ''}）：${json?.message || '请重新登录'}`)
      err.code = 'refresh_rejected'
      err.upstreamCode = code
      throw err
    }
    const data = isObject(json?.data) ? json.data : {}
    const accessToken = stripBearer(data.access_token || '')
    if (!accessToken) {
      const err = new Error('商汤小浣熊续期响应缺少 access_token')
      err.code = 'refresh_rejected'
      throw err
    }
    const rotated = stripBearer(data.refresh_token || '')
    return {
      accessToken,
      refreshToken: rotated || refreshToken,
      expiresAtMs: raccoonTokenExpiresAtMs(accessToken) ?? (now() + 3 * 3600_000),
    }
  }

  return {
    cooldownMs,
    refresh ({ accountKey, refreshToken }, { onRotated } = {}) {
      const key = String(accountKey || 'default')
      const rem = cooldownMs(key)
      if (rem > 0) {
        const err = new Error(`商汤小浣熊续期冷却中（约 ${Math.ceil(rem / 60_000)} 分钟后重试）`)
        err.code = 'refresh_cooldown'
        err.retryAfterMs = rem
        return Promise.reject(err)
      }
      if (inflight.has(key)) return inflight.get(key)
      const rt = stripBearer(refreshToken)
      if (!rt) {
        const err = new Error('该账号没有 refresh_token，请重新登录')
        err.code = 'refresh_rejected'
        return Promise.reject(err)
      }
      const p = doRefresh(rt)
        .then(async (out) => {
          if (typeof onRotated === 'function') {
            try { await onRotated(out) } catch { /* ignore writeback error */ }
          }
          return out
        })
        .catch((err) => {
          if (err?.code === 'refresh_cooldown') {
            cooldownUntil.set(key, now() + (err.retryAfterMs || REFRESH_COOLDOWN_MS))
          }
          throw err
        })
        .finally(() => {
          inflight.delete(key)
        })
      inflight.set(key, p)
      return p
    },
  }
}

const sharedRefresher = createRaccoonRefresher()
const rateLimitUntil = new Map() // accountKey -> timestampMs

function isRateLimitedAccount (accountKey, nowMs = Date.now()) {
  const until = rateLimitUntil.get(accountKey)
  if (!until) return false
  if (until <= nowMs) {
    rateLimitUntil.delete(accountKey)
    return false
  }
  return true
}

function parseRetryAfterMs (res) {
  try {
    const raw = res?.headers?.get?.('retry-after')
    if (!raw) return RATE_LIMIT_COOLDOWN_MS
    const sec = Number(raw)
    if (Number.isFinite(sec) && sec > 0) return Math.max(5000, Math.min(600_000, sec * 1000))
    const ts = Date.parse(raw)
    if (Number.isFinite(ts) && ts > Date.now()) return Math.max(5000, Math.min(600_000, ts - Date.now()))
  } catch { /* ignore */ }
  return RATE_LIMIT_COOLDOWN_MS
}

/* ───────── 上游查询：模型目录 / 积分 / 用户信息 ───────── */

export function parseRaccoonCatalog (json) {
  const cats = json?.data?.categories
  if (!Array.isArray(cats)) return []
  const chatCat = cats.find((c) => c && c.type === 'chat')
  if (!chatCat || !Array.isArray(chatCat.models)) return []
  const out = []
  for (const m of chatCat.models) {
    if (!m || !m.name) continue
    if (m.visible === false) continue
    const id = String(m.name).trim()
    const rawName = String(m.display_name || m.description || '').trim()
    const rawNote = String(m.display_description || '').trim()
    if (/^raccoon-work$/i.test(id) || /^raccoon-work$/i.test(rawName) || /^raccoon-work$/i.test(rawNote)) continue
    const tags = Array.isArray(m.tags) ? m.tags.map((t) => String(t || '').toLowerCase()) : []
    const multimodal = tags.some((t) => t === 'vision' || t === 'image' || t === 'image-understanding')
    const effRaw = m.billing_effective_multiplier ?? m.billing_multiplier
    const eff = Number(effRaw)
    const hasRate = effRaw !== undefined && effRaw !== null && Number.isFinite(eff) && eff >= 0
    const billingStatus = String(m.billing_status || '').toLowerCase()
    const promoNote = String(m.billing_status_note || '').trim()
    const billingDisplay = billingStatus === 'limited_free'
      ? (promoNote || '限时免费')
      : billingStatus === 'discount'
        ? (promoNote || '限时折扣')
        : promoNote
    const ctxWin = Number(m.params?.context_window) || 0
    const maxOut = Number(m.params?.max_tokens) || 0
    const looksLikeSentence = (s) => /[，。、；！!]/.test(s) || (s.length > 20 && /[\u4e00-\u9fff]{4,}/.test(s)) || /^(?:适合|响应快|用于|支持)/.test(s)
    const cleanName = (rawName && !looksLikeSentence(rawName)) ? rawName : id
    const cleanDesc = rawNote || (cleanName !== rawName ? rawName : '')
    out.push({
      id,
      name: cleanName,
      ...(cleanDesc ? { desc: cleanDesc } : {}),
      ...(ctxWin > 0 ? { contextWindow: ctxWin } : {}),
      ...(maxOut > 0 ? { maxOutputTokens: maxOut } : {}),
      ...(hasRate ? { creditMultiplier: eff, creditDisplay: `${Number(eff.toFixed(4))}x` } : {}),
      ...(billingDisplay ? { billingDisplay } : {}),
      ...(multimodal ? { multimodal: true } : {}),
      ...(tags.length ? { tags } : {}),
    })
  }
  return out
}

export async function fetchRaccoonCatalog (accessToken, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch
  const llmBase = (opts.llmBase || XIAOHUANXIONG_LLM_BASE).replace(/\/+$/, '')
  const r = await fetchImpl(`${llmBase}/model_catalog`, {
    method: 'GET',
    headers: raccoonHeaders(accessToken),
    signal: AbortSignal.timeout(opts.timeout || REQUEST_TIMEOUT_MS),
  })
  const text = await r.text().catch(() => '')
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  if (r.status === 401 || Number(json?.code) === 200003) {
    const err = new Error('商汤小浣熊鉴权失败（401）')
    err.status = 401
    throw err
  }
  if (!r.ok || (json?.code != null && Number(json.code) !== 0)) {
    throw new Error(`商汤小浣熊模型目录失败（HTTP ${r.status}）`)
  }
  return parseRaccoonCatalog(json)
}

export async function fetchRaccoonBalance (accessToken, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch
  const pointsBase = (opts.pointsBase || XIAOHUANXIONG_POINTS_BASE).replace(/\/+$/, '')
  const r = await fetchImpl(`${pointsBase}/balance`, {
    method: 'GET',
    headers: raccoonHeaders(accessToken),
    signal: AbortSignal.timeout(opts.timeout || REQUEST_TIMEOUT_MS),
  })
  const text = await r.text().catch(() => '')
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  if (!r.ok || (json?.code != null && Number(json.code) !== 0)) return null
  const total = Number(json?.data?.total)
  return Number.isFinite(total) ? { total: Math.round(total * 100) / 100 } : null
}

export async function fetchRaccoonUserInfo (accessToken, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch
  const authBase = (opts.authBase || XIAOHUANXIONG_AUTH_BASE).replace(/\/+$/, '')
  const r = await fetchImpl(`${authBase}/user_info`, {
    method: 'GET',
    headers: raccoonHeaders(accessToken),
    signal: AbortSignal.timeout(opts.timeout || REQUEST_TIMEOUT_MS),
  })
  const text = await r.text().catch(() => '')
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  if (!r.ok || !json) return {}
  const d = isObject(json.data) ? json.data : json
  return {
    nickname: String(d.name || d.nickname || '').trim(),
    identity: String(d.owner_type || (Array.isArray(d.orgs) && d.orgs.length === 0 ? 'personal' : '')).trim(),
    orgName: String(d.org_name || '').trim(),
  }
}

/* ───────── 账号池构建与网关转发入口 ───────── */

function readChannelAuthSlots (modelHome) {
  if (!modelHome) return []
  try {
    const p = join(modelHome, 'channel-auth-methods.json')
    if (!existsSync(p)) return []
    const doc = JSON.parse(readFileSync(p, 'utf8'))
    const ch = doc?.channels?.xiaohuanxiong
    if (!ch || typeof ch !== 'object') return []
    const order = ch.active === 'secondary' ? ['secondary', 'primary'] : ['primary', 'secondary']
    const out = []
    for (const slotId of order) {
      const s = ch[slotId]
      if (!s || typeof s !== 'object') continue
      const accessToken = stripBearer(s.token || s.xhx_token || s.accessToken || '')
      const refreshToken = stripBearer(s.refreshToken || s.refresh_token || '')
      if (!accessToken && !refreshToken) continue
      const claims = decodeRaccoonJwt(accessToken) || {}
      out.push({
        source: 'slot',
        slotId,
        accountKey: `xhx-slot-${slotId}`,
        accessToken,
        refreshToken,
        nickname: String(s.label || claims.name || `小浣熊 (${slotId})`).trim(),
        expiresAtMs: raccoonTokenExpiresAtMs(accessToken),
        orgCode: String(s.orgCode || '').trim(),
      })
    }
    return out
  } catch {
    return []
  }
}

function persistRotatedSlot (modelHome, slotId, rotated) {
  if (!modelHome || !slotId || !rotated?.accessToken) return
  try {
    const p = join(modelHome, 'channel-auth-methods.json')
    if (!existsSync(p)) return
    const doc = JSON.parse(readFileSync(p, 'utf8'))
    const slot = doc?.channels?.xiaohuanxiong?.[slotId]
    if (!slot || typeof slot !== 'object') return
    slot.token = rotated.accessToken
    if (rotated.refreshToken) slot.refreshToken = rotated.refreshToken
    slot.verifiedAt = new Date().toISOString()
    const tmp = `${p}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 })
    try {
      renameSync(tmp, p)
    } catch (err) {
      try { unlinkSync(tmp) } catch { /* ignore */ }
      throw err
    }
  } catch { /* ignore */ }
}

export function collectRaccoonAccounts (ctx = {}) {
  const out = []
  const seen = new Set()
  const add = (acc) => {
    if (!acc || (!acc.accessToken && !acc.refreshToken)) return
    const sig = acc.accessToken || acc.refreshToken
    if (seen.has(sig)) return
    seen.add(sig)
    out.push(acc)
  }
  const isolated = isIsolatedDir(ctx.modelHome) || isIsolatedDir(ctx.dshHome)
  if (!isolated || ctx.authFilePath) {
    const desk = readRaccoonDesktopAuth({ env: ctx.env, authFilePath: ctx.authFilePath })
    if (desk) add(desk)
  }
  for (const s of readChannelAuthSlots(ctx.modelHome)) add(s)
  return out
}

export async function ensureFreshRaccoonAccount (acc, ctx = {}, { forceRefresh = false } = {}) {
  const refresher = ctx.refresher || sharedRefresher
  const nowMs = (ctx.now || Date.now)()
  const exp = acc.expiresAtMs ?? raccoonTokenExpiresAtMs(acc.accessToken)
  const needsRefresh = forceRefresh || !acc.accessToken || (exp != null && (exp - nowMs) < REFRESH_EARLY_MS)
  if (!needsRefresh) return acc
  if (!acc.refreshToken) return acc
  const rotated = await refresher.refresh(
    { accountKey: acc.accountKey, refreshToken: acc.refreshToken },
    {
      onRotated: async (next) => {
        if (acc.source === 'desktop' && ctx.writeBackDesktop !== false && acc.authFilePath) {
          writeRaccoonDesktopAuthAtomic(acc.authFilePath, next, { backupDir: ctx.modelHome })
        } else if (acc.source === 'slot' && acc.slotId && ctx.modelHome) {
          persistRotatedSlot(ctx.modelHome, acc.slotId, next)
        }
      },
    },
  )
  return {
    ...acc,
    accessToken: rotated.accessToken,
    refreshToken: rotated.refreshToken,
    expiresAtMs: rotated.expiresAtMs,
  }
}

export async function buildXiaohuanxiongEntries (ctx = {}) {
  if (ctx?.disabled && ctx.disabled.has('xiaohuanxiong')) return []
  const rawAccounts = collectRaccoonAccounts(ctx)
  if (!rawAccounts.length) return []

  const accounts = []
  let models = []
  const modelMeta = {}
  for (const raw of rawAccounts) {
    let acc = raw
    try {
      acc = await ensureFreshRaccoonAccount(raw, ctx)
    } catch {
      // 保留原有 accessToken 尝试继续；真正调用时会再处理
    }
    accounts.push({
      source: acc.source,
      slotId: acc.slotId || '',
      accountKey: acc.accountKey,
      accessToken: acc.accessToken,
      refreshToken: acc.refreshToken,
      orgCode: acc.orgCode || '',
      authFilePath: acc.authFilePath || '',
      nickname: acc.nickname || '',
    })
    if (!models.length && acc.accessToken) {
      try {
        const fetched = await fetchRaccoonCatalog(acc.accessToken, { fetchImpl: ctx.fetchImpl, llmBase: ctx.llmBase })
        if (fetched.length) {
          models = fetched.map((m) => m.id)
          for (const m of fetched) modelMeta[m.id] = m
        }
      } catch { /* fallback below */ }
    }
  }
  if (!models.length && typeof ctx.pickChannelModels === 'function') {
    try {
      const picked = ctx.pickChannelModels('xiaohuanxiong', 'xiaohuanxiong')
      if (Array.isArray(picked)) models = picked.filter(Boolean)
    } catch { /* ignore */ }
  }
  if (!models.length) return []
  return [{
    name: 'xiaohuanxiong',
    label: '商汤小浣熊',
    displayPrefix: '小浣熊',
    baseUrl: ctx.llmBase || XIAOHUANXIONG_LLM_BASE,
    key: accounts[0].accessToken,
    isChannel: true,
    adapterName: 'xiaohuanxiong',
    adapter: {
      credentials: {
        accounts,
        modelHome: ctx.modelHome || '',
        llmBase: ctx.llmBase || XIAOHUANXIONG_LLM_BASE,
        authBase: ctx.authBase || XIAOHUANXIONG_AUTH_BASE,
        writeBackDesktop: ctx.writeBackDesktop !== false,
      },
    },
    models,
    modelMeta,
  }]
}

/* ───────── 网关转发：标准 OpenAI SSE/JSON + 401 刷新重试 + 429 多账号切换 ───────── */

function shapeRaccoonChatPayload (payload) {
  const out = { ...payload }
  // 上游对任意 reasoning_effort 都回 200 且不真正支持时可能干扰请求，仅保留常见标准字段
  if (!out.model) delete out.model
  if (typeof out.max_tokens === 'number' && out.max_tokens > 0 && out.max_tokens < 64) {
    // 实测过小 max_tokens 可能导致只有 reasoning_content 没有正文
    out.max_tokens = 256
  }
  return out
}

async function pipeUpstreamResponse (upstream, res, wantStream, touch) {
  const ct = String(upstream.headers?.get?.('content-type') || '')
  if (wantStream && ct.includes('text/event-stream') && upstream.body) {
    res.writeHead(upstream.status, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    })
    const reader = upstream.body.getReader()
    const decoder = new TextDecoder()
    let tail = ''
    let reachedDone = false
    try {
      while (true) {
        if (res.writableEnded || res.destroyed) break
        const { done, value } = await reader.read()
        if (done) { reachedDone = true; break }
        touch?.()
        const chunk = Buffer.from(value)
        if (!res.writableEnded && !res.destroyed) res.write(chunk)
        tail = (tail + decoder.decode(value, { stream: true })).slice(-256)
      }
      if (!/\[DONE\]/.test(tail) && !res.writableEnded && !res.destroyed) {
        res.write('data: [DONE]\n\n')
      }
    } finally {
      if (!reachedDone) {
        try { await reader.cancel() } catch { /* ignore */ }
      }
      try { reader.releaseLock() } catch { /* ignore */ }
      if (!res.writableEnded && !res.destroyed) {
        try { res.end() } catch { /* ignore */ }
      }
    }
    return
  }
  const text = await upstream.text().catch(() => '')
  if (!res.writableEnded && !res.destroyed) {
    res.writeHead(upstream.status, {
      'Content-Type': ct || 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(text)
  }
}

export async function serveXiaohuanxiongChat ({ payload, entry, res, writeJson, log, signal, touch, fetchImpl = fetch, refresher = sharedRefresher, now = () => Date.now() }) {
  const creds = entry?.adapter?.credentials || entry?.credentials || {}
  const llmBase = (creds.llmBase || entry?.baseUrl || XIAOHUANXIONG_LLM_BASE).replace(/\/+$/, '')
  const modelHome = creds.modelHome || ''
  const writeBackDesktop = creds.writeBackDesktop !== false

  const pool = Array.isArray(creds.accounts) && creds.accounts.length
    ? creds.accounts.map((a) => ({ orig: a, ...a }))
    : (entry?.key ? [{ orig: null, source: 'snapshot', accountKey: 'xhx-default', accessToken: entry.key, refreshToken: '' }] : [])

  const syncAccountToMemory = (acc) => {
    const orig = acc?.orig
    if (!orig || typeof orig !== 'object') return
    try {
      if (acc.accessToken) orig.accessToken = acc.accessToken
      if (acc.refreshToken) orig.refreshToken = acc.refreshToken
      if (acc.expiresAtMs != null) orig.expiresAtMs = acc.expiresAtMs
    } catch { /* ignore frozen credential object */ }
  }

  // 若存在桌面 auth.json 且非隔离路径，热重读最新令牌（跟随客户端刷新）
  if (modelHome && !isIsolatedDir(modelHome)) {
    const desk = pool.find((a) => a.source === 'desktop')
    if (desk) {
      const freshDesk = readRaccoonDesktopAuth({ authFilePath: desk.authFilePath || '' })
      if (freshDesk?.accessToken) {
        desk.accessToken = freshDesk.accessToken
        if (freshDesk.refreshToken) desk.refreshToken = freshDesk.refreshToken
        desk.expiresAtMs = freshDesk.expiresAtMs
        syncAccountToMemory(desk)
      }
    }
  }

  if (!pool.length) {
    return writeJson(res, 401, { error: { message: '未找到可用的商汤小浣熊账号，请先登录。', type: 'auth_error' } })
  }

  // 优先跳过正在 429 冷却中的账号；若全部在冷却中则兜底全试一遍
  const nowMs = now()
  const activeCandidates = pool.filter((a) => !isRateLimitedAccount(a.accountKey, nowMs))
  const ordered = activeCandidates.length ? activeCandidates : pool
  const cleanBody = shapeRaccoonChatPayload(payload || {})
  const bodyStr = JSON.stringify(cleanBody)
  const wantStream = cleanBody.stream === true
  const refreshCtx = { modelHome, writeBackDesktop, refresher, now }

  let lastStatus = 502
  let lastMsg = '商汤小浣熊上游请求失败'

  for (let i = 0; i < ordered.length; i += 1) {
    let acc = ordered[i]
    try {
      const fresh = await ensureFreshRaccoonAccount(acc, refreshCtx)
      if (fresh !== acc) {
        acc = { ...fresh, orig: acc.orig }
        syncAccountToMemory(acc)
      }
    } catch (e) {
      lastStatus = e?.code === 'refresh_cooldown' ? 429 : 401
      lastMsg = String(e?.message || e)
      continue
    }

    for (let authTry = 0; authTry < 2; authTry += 1) {
      const reqHeaders = raccoonHeaders(acc.accessToken, {
        ...(acc.orgCode ? { 'X-Org-Code': acc.orgCode } : {}),
        ...(wantStream ? { Accept: 'text/event-stream, application/json' } : {}),
      })
      const sigCtrl = (() => {
        if (!signal) return { signal: AbortSignal.timeout(CHAT_TIMEOUT_MS), cleanup () {} }
        if (typeof AbortSignal.any === 'function') {
          return { signal: AbortSignal.any([signal, AbortSignal.timeout(CHAT_TIMEOUT_MS)]), cleanup () {} }
        }
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(new Error('raccoon_timeout')), CHAT_TIMEOUT_MS)
        timer.unref?.()
        const onAbort = () => ac.abort(signal.reason)
        if (signal.aborted) onAbort()
        else signal.addEventListener?.('abort', onAbort, { once: true })
        return {
          signal: ac.signal,
          cleanup () {
            clearTimeout(timer)
            signal.removeEventListener?.('abort', onAbort)
          },
        }
      })()
      try {
        let upstream
        try {
          upstream = await fetchImpl(`${llmBase}/chat/completions`, {
            method: 'POST',
            headers: reqHeaders,
            body: bodyStr,
            signal: sigCtrl.signal,
          })
        } catch (e) {
          if (signal?.aborted) return undefined
          lastStatus = 502
          lastMsg = String(e?.message || e)
          break
        }

        // 401：单飞刷新一次并原地重试
        if (upstream.status === 401 && authTry === 0 && acc.refreshToken) {
          try { await upstream.body?.cancel?.() } catch { /* ignore */ }
          log?.(`账号 ${acc.accountKey} 返回 401，尝试单飞刷新令牌…`)
          try {
            const fresh = await ensureFreshRaccoonAccount(acc, refreshCtx, { forceRefresh: true })
            acc = { ...fresh, orig: acc.orig }
            syncAccountToMemory(acc)
            continue
          } catch (e) {
            lastStatus = 401
            lastMsg = String(e?.message || e)
            break
          }
        }

        // 429：冷却当前账号并立刻切下一个账号
        if (upstream.status === 429) {
          const waitMs = parseRetryAfterMs(upstream)
          rateLimitUntil.set(acc.accountKey, now() + waitMs)
          const errText = await upstream.text().catch(() => '')
          lastStatus = 429
          lastMsg = `商汤小浣熊限流（429）：${errText.slice(0, 160) || '请求过快'}`
          log?.(`账号 ${acc.accountKey} 触发 429，冷却 ${Math.round(waitMs / 1000)}s 并切换下一账号`)
          break
        }

        // 2xx 或其他业务状态直接透出
        if (upstream.ok) {
          try {
            await pipeUpstreamResponse(upstream, res, wantStream, touch)
          } catch (e) {
            if (!res.headersSent) {
              return writeJson(res, 502, { error: { message: String(e?.message || e), type: 'upstream_error' } })
            }
            if (!res.writableEnded && !res.destroyed) {
              try { res.end() } catch { /* ignore */ }
            }
          }
          return undefined
        }

        const errText = await upstream.text().catch(() => '')
        lastStatus = upstream.status || 502
        lastMsg = errText.slice(0, 300) || `HTTP ${lastStatus}`
        // 如果是 HTTP 200 以外的鉴权错误且有其他账号，继续尝试下一账号；否则最后统一写回
        if (upstream.status === 401 || upstream.status === 403 || upstream.status >= 500) break
        return writeJson(res, lastStatus, { error: { message: lastMsg, type: 'upstream_error' } })
      } finally {
        sigCtrl.cleanup()
      }
    }
  }

  return writeJson(res, lastStatus, { error: { message: lastMsg, type: lastStatus === 429 ? 'rate_limit_error' : 'upstream_error' } })
}

export function __resetRaccoonRateLimitsForTest () {
  rateLimitUntil.clear()
}

/* ───────── 第二期：官方 desktop_callback=loopback 本地回环网页登录 ───────── */

export function buildRaccoonAuthorizeUrl ({ state, redirectUrl, origin = XIAOHUANXIONG_ORIGIN }) {
  const url = new URL(`${origin.replace(/\/+$/, '')}/authorize`)
  url.searchParams.set('login_source', 'desktop')
  url.searchParams.set('appname', AUTHORIZE_APP_NAME)
  url.searchParams.set('state', String(state || ''))
  url.searchParams.set('redirect', String(redirectUrl || ''))
  url.searchParams.set('desktop_callback', 'loopback')
  return url.href
}

function callbackHtml (ok, message) {
  const title = ok ? '登录成功' : '登录未完成'
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>` +
    '<style>body{font-family:system-ui,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;background:#f6f7f9;color:#1f2328}' +
    'main{max-width:32rem;padding:2rem;text-align:center}h1{font-size:1.25rem;margin:0 0 .75rem}p{margin:0;line-height:1.7;color:#57606a}</style>' +
    `</head><body><main><h1>${title}</h1><p>${String(message || '').replace(/[<>&"]/g, '')}</p></main></body></html>`
}

function openSystemBrowser (url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true })
      child.unref?.()
      return true
    }
    if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' })
      child.unref?.()
      return true
    }
    const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })
    child.unref?.()
    return true
  } catch {
    return false
  }
}

function stateEquals (a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  if (!ba.length || ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

export function createRaccoonWebLogin (deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch
  const authBase = (deps.authBase || XIAOHUANXIONG_AUTH_BASE).replace(/\/+$/, '')
  const llmBase = (deps.llmBase || XIAOHUANXIONG_LLM_BASE).replace(/\/+$/, '')
  const siteOrigin = (deps.siteOrigin || XIAOHUANXIONG_ORIGIN).replace(/\/+$/, '')
  const openBrowser = deps.openBrowser || openSystemBrowser
  const now = deps.now || (() => Date.now())

  let server = null
  let expectedState = ''
  let targetSlot = ''
  let saveCallback = null
  let generation = 0
  let current = {
    running: false,
    phase: 'idle',
    message: '',
    url: null,
    port: null,
    expiresAtMs: null,
    accountName: '',
    error: null,
  }

  const closeServer = () => new Promise((resolveDone) => {
    const s = server
    server = null
    if (!s) return resolveDone()
    try { s.close(() => resolveDone()) } catch { resolveDone() }
  })

  const setError = (code, message) => {
    current = { ...current, running: false, phase: 'error', message, error: { code, message } }
    return { ...current }
  }

  const redeemCode = async (code, gen) => {
    if (gen !== generation) return { ...current }
    current = { ...current, phase: 'exchanging', message: '正在交换访问令牌…' }
    try {
      const r = await fetchImpl(`${authBase}/login_with_authorization_code`, {
        method: 'POST',
        headers: raccoonHeaders(''),
        body: JSON.stringify({ authorization_code: code }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (gen !== generation) return { ...current }
      const text = await r.text().catch(() => '')
      let json = null
      try { json = text ? JSON.parse(text) : null } catch { json = null }
      if (!r.ok || (json?.code != null && Number(json.code) !== 0)) {
        if (gen !== generation) return { ...current }
        return setError('exchange_failed', json?.message || `换取令牌失败（HTTP ${r.status}）`)
      }
      const data = isObject(json?.data) ? json.data : {}
      const accessToken = stripBearer(data.access_token || '')
      const refreshToken = stripBearer(data.refresh_token || '')
      if (!accessToken) {
        if (gen !== generation) return { ...current }
        return setError('exchange_failed', '上游响应缺少 access_token')
      }

      current = { ...current, phase: 'validating', message: '正在校验模型目录…' }
      await fetchRaccoonCatalog(accessToken, { fetchImpl, llmBase })
      if (gen !== generation) return { ...current }
      const user = await fetchRaccoonUserInfo(accessToken, { fetchImpl, authBase }).catch(() => ({}))
      if (gen !== generation) return { ...current }
      const claims = decodeRaccoonJwt(accessToken) || {}
      const nickname = user.nickname || claims.name || '商汤小浣熊账号'
      if (typeof saveCallback === 'function') {
        await saveCallback({
          slotId: targetSlot || '',
          accessToken,
          refreshToken,
          nickname,
          identity: user.identity || '',
          orgName: user.orgName || '',
        })
      }
      if (gen !== generation) return { ...current }
      current = {
        running: false,
        phase: 'done',
        message: `登录成功：${nickname}`,
        url: null,
        port: null,
        expiresAtMs: null,
        accountName: nickname,
        error: null,
      }
      return { ...current }
    } catch (e) {
      if (gen !== generation) return { ...current }
      return setError('login_failed', String(e?.message || e))
    }
  }

  return {
    status () {
      if (current.running && current.expiresAtMs && now() > current.expiresAtMs) {
        generation += 1
        void closeServer()
        current = { ...current, running: false, phase: 'expired', message: '登录超时，请重新发起。', error: { code: 'timeout', message: 'timeout' } }
      }
      return { ...current }
    },
    async start ({ slotId = '', onSave } = {}) {
      const myGen = ++generation
      await closeServer()
      expectedState = randomBytes(24).toString('hex')
      targetSlot = String(slotId || '').trim()
      saveCallback = typeof onSave === 'function' ? onSave : null
      const deadline = now() + LOGIN_TIMEOUT_MS
      let port = 0
      await new Promise((resolveListen) => {
        const srv = createServer((req, res) => {
          let reqUrl
          try {
            reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
          } catch {
            res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
            res.end('Bad Request')
            return
          }
          if (reqUrl.pathname !== CALLBACK_PATH) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
            return res.end('Not found')
          }
          const code = reqUrl.searchParams.get('code') || reqUrl.searchParams.get('authorization_code') || ''
          const st = reqUrl.searchParams.get('state') || ''
          if (!stateEquals(st, expectedState)) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
            res.end(callbackHtml(false, 'state 校验失败，已拒绝本次回调并继续等待有效授权。'))
            return
          }
          if (!code) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
            res.end(callbackHtml(false, '未收到授权码，请回到 DSH 重试。'))
            setError('missing_code', '回调未携带授权码')
            void closeServer()
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(callbackHtml(true, '可以关闭此页，回到 DSH 继续。'))
          void redeemCode(code, myGen).finally(() => { if (myGen === generation) void closeServer() })
        })
        srv.once('error', () => resolveListen())
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address()
          port = (addr && typeof addr === 'object') ? addr.port : 0
          resolveListen()
        })
        srv.unref?.()
        server = srv
      })
      if (!port) {
        return setError('listen_failed', '无法在本机回环地址监听回调端口')
      }
      const redirectUrl = `http://127.0.0.1:${port}${CALLBACK_PATH}`
      const url = buildRaccoonAuthorizeUrl({ state: expectedState, redirectUrl, origin: siteOrigin })
      const opened = openBrowser(url)
      current = {
        running: true,
        phase: 'waiting',
        message: opened
          ? '已在浏览器打开商汤小浣熊授权页，完成后将自动回传并保存账号。'
          : '未能自动打开浏览器，请点击下方链接手动完成授权。',
        url,
        port,
        expiresAtMs: deadline,
        accountName: '',
        error: null,
      }
      return { ...current }
    },
    async cancel () {
      generation += 1
      await closeServer()
      current = {
        running: false,
        phase: 'cancelled',
        message: '已取消本次网页授权登录。',
        url: null,
        port: null,
        expiresAtMs: null,
        accountName: '',
        error: null,
      }
      return { ...current }
    },
    dispose () {
      generation += 1
      void closeServer()
    },
  }
}

let singletonLogin = null
export function getRaccoonLoopbackLogin () {
  if (!singletonLogin) singletonLogin = createRaccoonWebLogin()
  return singletonLogin
}
