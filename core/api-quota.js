// core/api-quota.js — API 服务商余额 / 积分 / 剩余免费次数查询与限流响应头被动采集
//
// 安全与隐私约束：
//   · 仅使用官方公开且支持普通推理 API Key 的只读余额端点；
//   · 出站 URL 统一经过 guardOutboundUrl 校验（拦截回环/内网/元数据地址）；
//   · 内存缓存 60s（避免频繁打上游），响应绝不包含密钥或原始报文；
//   · 同时被动采集网关转发响应中的标准 x-ratelimit-* 响应头（零额外请求）。
import { guardOutboundUrl } from './net-guard.js'
import { sanitizeErrorText } from './providers/resilience.js'

const BALANCE_CACHE_TTL_MS = 60_000
const DEFAULT_TIMEOUT_MS = 6000
const MAX_TRACKED_PROVIDERS = 128

const round2 = (n) => Math.round(n * 100) / 100
const toNum = (v) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function originOf (baseUrl) {
  try { return new URL(baseUrl).origin } catch { return '' }
}

function cleanBase (baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '')
}

function parseDeepSeek (data) {
  const infos = Array.isArray(data?.balance_infos) ? data.balance_infos : []
  if (!infos.length) return null
  const cny = infos.find((x) => String(x?.currency || '').toUpperCase() === 'CNY')
  const primary = cny || infos[0]
  const total = toNum(primary?.total_balance)
  const granted = toNum(primary?.granted_balance)
  const topped = toNum(primary?.topped_up_balance)
  if (total === null) return null
  return {
    supported: true,
    kind: 'money',
    currency: String(primary?.currency || 'CNY').toUpperCase(),
    balance: round2(total),
    cashBalance: topped !== null ? round2(topped) : null,
    voucherBalance: granted !== null ? round2(granted) : null,
    isAvailable: data?.is_available !== false,
    note: infos.length > 1 ? infos.map((x) => `${String(x?.currency || '').toUpperCase()} ${x?.total_balance ?? '?'}`).join(' · ') : '',
  }
}

function parseOpenRouterKey (data) {
  const d = data?.data && typeof data.data === 'object' ? data.data : data
  if (!d || typeof d !== 'object') return null
  const limit = toNum(d.limit)
  const remaining = toNum(d.limit_remaining)
  const usage = toNum(d.usage)
  const isFreeTier = d.is_free_tier === true
  if (remaining !== null) {
    return {
      supported: true,
      kind: 'money',
      currency: 'USD',
      balance: round2(Math.max(0, remaining)),
      limit: limit !== null ? round2(limit) : null,
      used: usage !== null ? round2(usage) : null,
      isFreeTier,
      note: isFreeTier ? '当前为免费层级 Key' : '当前显示为该 Key 剩余额度上限',
    }
  }
  return {
    supported: true,
    kind: isFreeTier ? 'free' : 'money',
    currency: 'USD',
    balance: null,
    limit: null,
    used: usage !== null ? round2(usage) : null,
    isFreeTier,
    note: isFreeTier ? '免费层级 Key（按日/分限次，无余额上限）' : '该 Key 未设额度上限',
  }
}

function parseOpenRouterCredits (data) {
  const d = data?.data && typeof data.data === 'object' ? data.data : data
  const total = toNum(d?.total_credits)
  const used = toNum(d?.total_usage)
  if (total === null || used === null) return null
  return {
    supported: true,
    kind: 'money',
    currency: 'USD',
    balance: round2(Math.max(0, total - used)),
    limit: round2(total),
    used: round2(used),
    note: '账户总余额',
  }
}

function parseMoonshot (data, url) {
  const d = data?.data && typeof data.data === 'object' ? data.data : data
  const avail = toNum(d?.available_balance)
  if (avail === null) return null
  const cash = toNum(d?.cash_balance)
  const voucher = toNum(d?.voucher_balance)
  const currency = /\.ai\b/i.test(String(url || '')) ? 'USD' : 'CNY'
  return {
    supported: true,
    kind: 'money',
    currency,
    balance: round2(avail),
    cashBalance: cash !== null ? round2(cash) : null,
    voucherBalance: voucher !== null ? round2(voucher) : null,
    note: '',
  }
}

function parseSiliconFlow (data, url) {
  const d = data?.data && typeof data.data === 'object' ? data.data : data
  const total = toNum(d?.totalBalance) ?? toNum(d?.balance)
  if (total === null) return null
  const cash = toNum(d?.chargeBalance)
  const gift = toNum(d?.balance)
  const currency = /\.com\b/i.test(String(url || '')) ? 'USD' : 'CNY'
  return {
    supported: true,
    kind: 'money',
    currency,
    balance: round2(total),
    cashBalance: cash !== null ? round2(cash) : null,
    voucherBalance: (gift !== null && cash !== null && gift !== cash) ? round2(gift) : null,
    note: '',
  }
}

function parseStepFun (data) {
  const d = data?.data && typeof data.data === 'object' ? data.data : data
  const bal = toNum(d?.balance)
  const cash = toNum(d?.total_cash_balance)
  const voucher = toNum(d?.total_voucher_balance)
  const total = bal ?? ((cash !== null || voucher !== null) ? (cash || 0) + (voucher || 0) : null)
  if (total === null) return null
  return {
    supported: true,
    kind: 'money',
    currency: 'CNY',
    balance: round2(total),
    cashBalance: cash !== null ? round2(cash) : null,
    voucherBalance: voucher !== null ? round2(voucher) : null,
    note: '',
  }
}

function parseDeepInfra (data) {
  if (!data || typeof data !== 'object') return null
  const bal = toNum(data.balance ?? data.credit_balance ?? data.remaining)
  const used = toNum(data.total_amount ?? data.usage ?? data.spent)
  if (bal === null && used === null) return null
  return {
    supported: true,
    kind: 'money',
    currency: 'USD',
    balance: bal !== null ? round2(bal) : null,
    used: used !== null ? round2(used) : null,
    note: bal === null ? '仅返回已用量' : '',
  }
}

export const API_BALANCE_SPECS = Object.freeze({
  deepseek: {
    url: (base) => `${originOf(base) || 'https://api.deepseek.com'}/user/balance`,
    parse: parseDeepSeek,
  },
  openrouter: {
    url: (base) => `${cleanBase(base) || 'https://openrouter.ai/api/v1'}/key`,
    fallbackUrl: (base) => `${cleanBase(base) || 'https://openrouter.ai/api/v1'}/credits`,
    parse: parseOpenRouterKey,
    parseFallback: parseOpenRouterCredits,
  },
  moonshot: {
    url: (base) => `${cleanBase(base) || 'https://api.moonshot.cn/v1'}/users/me/balance`,
    parse: parseMoonshot,
  },
  siliconflow: {
    url: (base) => `${cleanBase(base) || 'https://api.siliconflow.cn/v1'}/user/info`,
    parse: parseSiliconFlow,
  },
  stepfun: {
    url: (base) => `${cleanBase(base) || 'https://api.stepfun.com/v1'}/accounts`,
    parse: parseStepFun,
  },
  deepinfra: {
    url: (base) => `${originOf(base) || 'https://api.deepinfra.com'}/payment/usage`,
    parse: parseDeepInfra,
  },
})

function readHdr (headers, ...names) {
  if (!headers) return null
  const getter = typeof headers.get === 'function' ? (k) => headers.get(k) : (k) => headers[k] ?? headers[k.toLowerCase()]
  for (const name of names) {
    const v = getter(name)
    if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim()
  }
  return null
}

function normProviderKey (providerId) {
  return String(providerId || '').trim().toLowerCase().replace(/^dsh-model-/i, '')
}

export function createApiQuotaTracker ({ maxProviders = MAX_TRACKED_PROVIDERS } = {}) {
  const rateLimits = new Map()
  const balanceCache = new Map()

  function recordHeaders (providerId, headers, now = Date.now()) {
    const pid = normProviderKey(providerId)
    if (!pid || !headers) return false
    const remReq = toNum(readHdr(headers, 'x-ratelimit-remaining-requests', 'x-ratelimit-remaining-requests-day', 'x-ratelimit-remaining-rpd', 'ratelimit-remaining'))
    const limReq = toNum(readHdr(headers, 'x-ratelimit-limit-requests', 'x-ratelimit-limit-requests-day', 'x-ratelimit-limit-rpd', 'ratelimit-limit'))
    const resetReq = readHdr(headers, 'x-ratelimit-reset-requests', 'x-ratelimit-reset-requests-day', 'ratelimit-reset')
    const remTok = toNum(readHdr(headers, 'x-ratelimit-remaining-tokens', 'x-ratelimit-remaining-tokens-minute'))
    const limTok = toNum(readHdr(headers, 'x-ratelimit-limit-tokens', 'x-ratelimit-limit-tokens-minute'))
    const resetTok = readHdr(headers, 'x-ratelimit-reset-tokens', 'x-ratelimit-reset-tokens-minute')
    if (remReq === null && limReq === null && remTok === null && limTok === null) return false
    if (rateLimits.has(pid)) rateLimits.delete(pid)
    while (rateLimits.size >= maxProviders) {
      const oldest = rateLimits.keys().next().value
      if (oldest !== undefined) rateLimits.delete(oldest)
      else break
    }
    rateLimits.set(pid, {
      ...(remReq !== null ? { remainingRequests: remReq } : {}),
      ...(limReq !== null ? { limitRequests: limReq } : {}),
      ...(resetReq ? { resetRequests: resetReq.slice(0, 64) } : {}),
      ...(remTok !== null ? { remainingTokens: remTok } : {}),
      ...(limTok !== null ? { limitTokens: limTok } : {}),
      ...(resetTok ? { resetTokens: resetTok.slice(0, 64) } : {}),
      updatedAt: new Date(now).toISOString(),
    })
    return true
  }

  function getRateLimit (providerId) {
    const pid = normProviderKey(providerId)
    const rec = rateLimits.get(pid)
    return rec ? { ...rec } : null
  }

  function getCachedBalance (providerId, ttlMs = BALANCE_CACHE_TTL_MS, now = Date.now()) {
    const pid = normProviderKey(providerId)
    const hit = balanceCache.get(pid)
    if (hit && (now - hit.ts) < ttlMs) return { ...hit.data }
    return null
  }

  function setCachedBalance (providerId, data, now = Date.now()) {
    const pid = normProviderKey(providerId)
    if (!pid || !data) return
    if (balanceCache.has(pid)) balanceCache.delete(pid)
    while (balanceCache.size >= maxProviders) {
      const oldest = balanceCache.keys().next().value
      if (oldest !== undefined) balanceCache.delete(oldest)
      else break
    }
    balanceCache.set(pid, { ts: now, data })
  }

  function clear () {
    rateLimits.clear()
    balanceCache.clear()
  }

  return { recordHeaders, getRateLimit, getCachedBalance, setCachedBalance, clear }
}

export const apiQuotaTracker = createApiQuotaTracker()

async function fetchJsonGuarded (url, key, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, skipGuard = false } = {}) {
  if (!skipGuard) {
    const g = await guardOutboundUrl(url)
    if (!g.ok) {
      const e = new Error(g.message || '目标地址被安全策略拦截')
      e.status = 400
      throw e
    }
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  timer.unref?.()
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: {
        accept: 'application/json',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      signal: ac.signal,
    })
    const text = await res.text().catch(() => '')
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = null }
    return { ok: res.ok, status: res.status, headers: res.headers, json, text }
  } finally {
    clearTimeout(timer)
  }
}

export async function queryProviderBalance ({
  providerId,
  key = '',
  baseUrl = '',
  force = false,
  tracker = apiQuotaTracker,
  fetchImpl = globalThis.fetch,
  skipGuard = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const pid = normProviderKey(providerId)
  const spec = API_BALANCE_SPECS[pid]
  const rateLimit = tracker?.getRateLimit?.(pid) || null
  if (!spec) {
    return {
      supported: false,
      kind: rateLimit?.remainingRequests != null ? 'requests' : 'none',
      currency: '',
      balance: null,
      note: rateLimit ? '已从调用响应头捕获剩余配额' : '该服务商暂未开放标准余额查询 API',
      rateLimit,
      fetchedAt: null,
    }
  }
  if (!key) {
    return {
      supported: true,
      kind: 'none',
      currency: '',
      balance: null,
      note: '尚未配置 API Key',
      rateLimit,
      fetchedAt: null,
    }
  }
  if (!force) {
    const cached = tracker?.getCachedBalance?.(pid)
    if (cached) return { ...cached, rateLimit: tracker?.getRateLimit?.(pid) || cached.rateLimit || null, fromCache: true }
  }

  const url = spec.url(baseUrl)
  const fetchedAt = new Date().toISOString()
  try {
    const r = await fetchJsonGuarded(url, key, { fetchImpl, timeoutMs, skipGuard })
    tracker?.recordHeaders?.(pid, r.headers)
    if (r.status === 404 || r.status === 410) {
      const out = {
        supported: false,
        kind: rateLimit?.remainingRequests != null ? 'requests' : 'none',
        currency: '',
        balance: null,
        note: `官方接口已下线或不支持（HTTP ${r.status}），请前往官网控制台查看`,
        rateLimit: tracker?.getRateLimit?.(pid) || rateLimit,
        fetchedAt,
      }
      tracker?.setCachedBalance?.(pid, out)
      return out
    }
    if (!r.ok || !r.json) {
      return {
        supported: true,
        kind: 'none',
        currency: '',
        balance: null,
        error: sanitizeErrorText(r.json?.error?.message || r.json?.message || `查询失败（HTTP ${r.status}）`).slice(0, 120),
        rateLimit: tracker?.getRateLimit?.(pid) || rateLimit,
        fetchedAt,
      }
    }
    let parsed = spec.parse(r.json, url)
    // OpenRouter：普通 Key 无额度上限时，尝试用 /credits 补查总余额（失败则静默保留原结果）
    if (spec.fallbackUrl && spec.parseFallback && (!parsed || parsed.balance === null)) {
      try {
        const fbUrl = spec.fallbackUrl(baseUrl)
        const fb = await fetchJsonGuarded(fbUrl, key, { fetchImpl, timeoutMs, skipGuard })
        if (fb.ok && fb.json) {
          const fbParsed = spec.parseFallback(fb.json, fbUrl)
          if (fbParsed && fbParsed.balance !== null) parsed = fbParsed
        }
      } catch { /* ignore management-key-only 401/403 */ }
    }
    if (!parsed) {
      return {
        supported: true,
        kind: 'none',
        currency: '',
        balance: null,
        note: '上游未返回可识别的余额字段',
        rateLimit: tracker?.getRateLimit?.(pid) || rateLimit,
        fetchedAt,
      }
    }
    const out = {
      ...parsed,
      rateLimit: tracker?.getRateLimit?.(pid) || rateLimit,
      fetchedAt,
    }
    tracker?.setCachedBalance?.(pid, out)
    return out
  } catch (e) {
    return {
      supported: true,
      kind: 'none',
      currency: '',
      balance: null,
      error: sanitizeErrorText(e?.name === 'AbortError' ? '余额查询超时' : (e?.message || String(e))).slice(0, 120),
      rateLimit: tracker?.getRateLimit?.(pid) || rateLimit,
      fetchedAt,
    }
  }
}
