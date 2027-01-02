// core/insights.js — 概览 / 用量 / 积分线路的只读汇总
//
// 纯本地只读聚合，不写文件、不发起网络请求：
//   · buildOverview：合并来源列表与本地积分/签到信息，按国内/国外分组；
//   · queryUsage：按时间段 / 供应商 / 模型聚合本地 stats.json（recs）；
//   · creditLines：提取各家本地积分缓存，计算剩余额度、到期时间与压力；
//   · readDailyUsage / readAccountName：读取各供应商本地当日流水与账号名。

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonSyncCached } from './store.js'

const HOUR = 3600 * 1000
const DAY = 24 * HOUR

// 国内供应商（其余视为国外）；用于「国内外」两大类分组
const CN_IDS = new Set([
  'deepseek', 'dashscope', 'qianfan', 'siliconflow', 'modelscope', 'zhipu', 'moonshot', 'minimax',
  'kimi', 'baichuan', 'stepfun', 'yi', 'lingyi', 'volcengine', 'hunyuan', 'baidu', 'sensenova', 'iflytek',
  'trae', 'codearts', 'qoder', 'officeace', 'doubao', 'xiaohuanxiong', 'workbuddy', 'meoo', 'qwenwork', 'lobsterai',
  'ark', 'modelarts', 'scnet', 'ling', 'tokenhub', 'intern', 'spark', 'teleai',
  'comate', 'codegeex', 'joycode', 'catpaw', 'codefuse',
  'gitee-ai', 'infini-ai', 'ppio', 'aihubmix', '302ai', 'mimo', 'longcat', 'newapi', 'local-proxy',
  'ollama', 'lmstudio',
])

const CONNECT_LABELS = {
  key: '直连 API Key',
  apikey: '兼容接口',
  oauth: '网页授权',
  token: '访问令牌',
  vault: '本机客户端',
  local: '本机服务',
  remote: '远程服务',
  local_token: '本机客户端',
  manual_token: '手动令牌',
  cookie: '网页登录',
  link: '网页登录',
}

function readJson (path) {
  return readJsonSyncCached(path, null)
}

// 在任意 JSON 里找「积分 / 余额 / 到期」这类字段，做保守提取
function digCredits (obj) {
  if (!obj || typeof obj !== 'object') return null
  const out = { amount: null, expiry: null, expiring: null, unit: '' }
  const walk = (node, level = 0) => {
    if (!node || typeof node !== 'object' || level > 4) return
    for (const [k, v] of Object.entries(node)) {
      const key = k.toLowerCase()
      if (typeof v === 'number' && out.amount == null && /^(remainingcredits|creditsremaining|remainingpoints|pointsremaining|remain|remaining|balance|availablecredits|remainingquota|left)$/.test(key) && Number.isFinite(v) && v >= 0) {
        out.amount = v
      }
      if (typeof v === 'number' && out.expiring == null && /expiring|expiresoon/.test(key) && v > 0) {
        out.expiring = v
      }
      if (typeof v === 'string' && out.expiry == null && /periodend|expire|expiry|reset|until|deadline/.test(key)) {
        const t = Date.parse(v)
        if (!Number.isNaN(t)) out.expiry = new Date(t).toISOString()
      }
      if (typeof v === 'number' && out.expiry == null && /expire|expiry|reset/.test(key) && v > 1e12) {
        out.expiry = new Date(v).toISOString()
      }
      if (v && typeof v === 'object') walk(v, level + 1)
    }
  }
  walk(obj)
  if (out.amount == null && out.expiry == null) return null
  return out
}

function parseIsoOrMs (v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 1e12) return new Date(v).toISOString()
  if (typeof v === 'string') {
    const t = Date.parse(v)
    if (Number.isFinite(t)) return new Date(t).toISOString()
  }
  return null
}

const LINE_META = {
  codearts: { label: 'CodeArts 码道', region: 'cn' },
  workbuddy: { label: 'WorkBuddy 国内站', region: 'cn' },
  'workbuddy-global': { label: 'WorkBuddy 国际站', region: 'global' },
  trae: { label: 'Trae 国内站', region: 'cn' },
  'trae-global': { label: 'Trae 国际站', region: 'global' },
  qoder: { label: 'Qoder 国内站', region: 'cn' },
  'qoder-global': { label: 'Qoder 国际站', region: 'global' },
  qwenwork: { label: '千问办公', region: 'cn' },
  'qwenwork-global': { label: '千问办公国际站', region: 'global' },
  lobsterai: { label: '网易有道龙虾', region: 'cn' },
  officeace: { label: '果办 OfficeAce', region: 'cn' },
}

export function creditLineMeta (id) {
  const key = String(id || '').toLowerCase()
  if (LINE_META[key]) return LINE_META[key]
  const isGlobal = /-(?:global|ai|intl)$/.test(key)
  return { label: id, region: isGlobal ? 'global' : (CN_IDS.has(key) ? 'cn' : 'global') }
}

function loadCreditFiles (dshHome) {
  // 仅读取含真实数值积分余额的本地缓存；不再把仅有 JWT 过期时间的 auth/pool 文件当成积分线路
  const files = {
    codearts: join(dshHome, '.credit-router-codearts.json'),
    officeace: join(dshHome, '.huawei-connect', 'officeace-credits-cache.json'),
  }
  const out = {}
  for (const [id, path] of Object.entries(files)) {
    const j = readJson(path)
    if (j) out[id] = { raw: j, credits: digCredits(j) }
  }
  // codearts：精确读取 total.remain / total.expiring / periodEnd
  const ca = out.codearts
  if (ca?.raw?.credits?.total && typeof ca.raw.credits.total.remain === 'number') {
    ca.credits = {
      amount: ca.raw.credits.total.remain,
      expiring: typeof ca.raw.credits.total.expiring === 'number' ? ca.raw.credits.total.expiring : null,
      expiry: parseIsoOrMs(ca.raw.credits.periodEnd) || ca.credits?.expiry || null,
      planName: typeof ca.raw.credits.planName === 'string' ? ca.raw.credits.planName : '',
      unit: '',
    }
  }
  // officeace：优先读取顶层 credits.remain 与 expiresAt，避免被 nested groups[0] 覆盖
  const oa = out.officeace
  if (oa?.raw?.credits && typeof oa.raw.credits.remain === 'number') {
    oa.credits = {
      amount: oa.raw.credits.remain,
      expiring: null,
      expiry: parseIsoOrMs(oa.raw.credits.expiresAt) || oa.credits?.expiry || null,
      unit: '',
    }
  }
  return out
}

export function buildOverview ({ sources, dshHome, hasClient, hasCheckin, selectedModels, channelState, usageMap, liveCreditEntries, providerHealthMap }) {
  const credits = loadCreditFiles(dshHome)
  const liveCreditMap = new Map()
  if (Array.isArray(liveCreditEntries)) {
    for (const e of liveCreditEntries) {
      if (!e || typeof e !== 'object') continue
      const k = String(e.sourceId || e.id || '').trim()
      if (!k) continue
      const amount = Number(e.amount ?? e.remain)
      if (!Number.isFinite(amount)) continue
      const pkgs = Array.isArray(e.packages)
        ? e.packages.filter((p) => p && typeof p === 'object' && Number(p.remain) > 0 && Number(p.expiresAtMs) > 0)
          .sort((a, b) => Number(a.expiresAtMs) - Number(b.expiresAtMs))
          .slice(0, 6)
        : []
      liveCreditMap.set(k, {
        amount: roundNum(Math.max(0, amount), 2),
        expiring: e.expiring != null && Number.isFinite(Number(e.expiring)) ? roundNum(Math.max(0, Number(e.expiring)), 2) : null,
        expiry: e.expiry || null,
        packages: pkgs,
        fetchedAt: e.fetchedAt || null,
      })
    }
  }
  const nowMs = Date.now()
  const rows = sources.map((s) => {
    const meta = s.pricing || {}
    const tier = meta.tier || 'unknown'
    const costTag = tier === 'free' ? '免费' : tier === 'limited' ? '部分免费' : tier === 'paid' ? '付费' : '免费/付费未知'
    const methodTag = CONNECT_LABELS[s.login] || (s.kind === 'channel' ? '本机客户端' : '直连 API Key')
    const baseCredit = credits[s.id]?.credits || null
    const liveCredit = liveCreditMap.get(s.id) || null
    const credit = liveCredit
      ? {
          amount: liveCredit.amount,
          expiring: liveCredit.expiring != null ? liveCredit.expiring : (baseCredit?.expiring ?? null),
          expiry: liveCredit.expiry || baseCredit?.expiry || null,
          packages: liveCredit.packages,
          fetchedAt: liveCredit.fetchedAt || null,
        }
      : (baseCredit ? { ...baseCredit, fetchedAt: null } : null)
    let hoursLeft = null
    if (credit?.expiry) {
      const expMs = Date.parse(credit.expiry)
      if (Number.isFinite(expMs) && expMs > nowMs) hoursLeft = Math.round(((expMs - nowMs) / HOUR) * 10) / 10
    }
    const chan = channelState && channelState[s.id]
    const chanLoggedIn = chan && typeof chan.loggedIn === 'boolean' ? chan.loggedIn : null
    const loggedIn = chanLoggedIn !== null ? (!!s.loggedIn || chanLoggedIn) : !!s.loggedIn
    const loginTag = loggedIn ? (s.loginExpired ? '登录已过期' : '已登录') : '未登录'
    const modelCount = (chan && (Array.isArray(chan.models) ? chan.models.length : (Number(chan.models) || 0))) || s.models || 0
    const accountCount = (chan && (Array.isArray(chan.accounts) ? chan.accounts.length : (Number(chan.accounts) || 0))) || (loggedIn ? 1 : 0)
    const requests30d = Number((usageMap && usageMap[s.id]) || 0)
    const selected = Array.isArray(selectedModels && selectedModels[s.id]) ? selectedModels[s.id].length : 0
    const configuredEnabled = typeof s.configuredEnabled === 'boolean' ? s.configuredEnabled : !!s.enabled
    const hRec = providerHealthMap && typeof providerHealthMap === 'object' ? providerHealthMap[s.id] : null
    const health = hRec && (hRec.cooldownSec > 0 || (hRec.status && hRec.status !== 'ok')) ? hRec : null
    const region = CN_IDS.has(s.id) ? 'cn' : 'global'
    const network = s.network || (s.kind === 'local' ? 'local' : (region === 'cn' ? 'cn_direct' : 'proxy'))
    const authKind = s.authKind || (s.kind === 'engine' ? 'oauth' : s.kind === 'local' ? 'gateway' : 'official_api')
    return {
      id: s.id,
      label: s.label,
      kind: s.kind,
      region,
      stage: s.stage || 'stable',
      allowEmptyKey: !!s.allowEmptyKey,
      allowLoopback: !!s.allowLoopback,
      network,
      authKind,
      highlight: s.highlight || '',
      tags: { method: methodTag, login: loginTag, cost: costTag },
      accounts: accountCount,
      models: modelCount,
      requests30d,
      selectedModels: selected,
      selectedIds: Array.isArray(selectedModels && selectedModels[s.id]) ? selectedModels[s.id] : [],
      credits: credit ? {
        amount: credit.amount,
        ...(credit.expiring != null && credit.expiring > 0 ? { expiring: credit.expiring } : {}),
        expiry: credit.expiry,
        ...(Array.isArray(credit.packages) && credit.packages.length ? { packages: credit.packages } : {}),
        ...(hoursLeft != null ? { hoursLeft } : {}),
        ...(credit.fetchedAt ? { fetchedAt: credit.fetchedAt } : {}),
      } : null,
      ...(health ? { health } : {}),
      available: configuredEnabled === false ? false : null,
      enabled: configuredEnabled,
      loggedIn,
      hasClient: !!hasClient(s.id),
      hasCheckin: !!hasCheckin(s.id),
      canWebLogin: s.kind === 'channel' || s.login === 'oauth' || s.login === 'link',
      ...(s.subscribeUrl ? { subscribeUrl: s.subscribeUrl } : {}),
      pricing: { tier, text: meta.zh || meta.en || '' },
      account: s.account || '',
    }
  })
  const isCfg = (r) => !!(r.loggedIn === true || (r.accounts || 0) > 0)
  rows.sort((a, b) => Number(isCfg(b)) - Number(isCfg(a)) || (b.requests30d || 0) - (a.requests30d || 0) || String(a.label || a.id).localeCompare(String(b.label || b.id), 'zh'))
  const groups = { cn: rows.filter((r) => r.region === 'cn'), global: rows.filter((r) => r.region === 'global') }
  return { updatedAt: new Date().toISOString(), total: rows.length, rows, groups }
}

const RANGES = { '1h': HOUR, '1d': DAY, '7d': 7 * DAY, '30d': 30 * DAY, '12w': 84 * DAY, '12m': 365 * DAY, all: Infinity, custom: Infinity }

export function localDayStart (ts) {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime()
}

export function localDayEnd (ts) {
  const d = new Date(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime()
}

export function localWeekStart (ts) {
  const d = new Date(ts)
  const diff = (d.getDay() + 6) % 7
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - diff, 0, 0, 0, 0).getTime()
}

export function parseLocalDate (raw, endOfDay = false) {
  const s = String(raw || '').trim()
  if (!s) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (m) {
    const y = Number(m[1])
    const mo = Number(m[2]) - 1
    const da = Number(m[3])
    const dt = endOfDay
      ? new Date(y, mo, da, 23, 59, 59, 999)
      : new Date(y, mo, da, 0, 0, 0, 0)
    return Number.isFinite(dt.getTime()) ? dt.getTime() : null
  }
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s)
    return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : null
  }
  return null
}

export function bucketStartLocal (ts, groupBy) {
  const d = new Date(ts)
  if (groupBy === 'hour') return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), 0, 0, 0).getTime()
  if (groupBy === 'week') return localWeekStart(ts)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime()
}

function advanceBucketLocal (ts, groupBy) {
  const d = new Date(ts)
  if (groupBy === 'hour') return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1, 0, 0, 0).getTime()
  if (groupBy === 'week') return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7, 0, 0, 0, 0).getTime()
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime()
}

function bucketEndLocal (ts, groupBy) {
  const d = new Date(ts)
  if (groupBy === 'hour') return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), 59, 59, 999).getTime()
  if (groupBy === 'week') return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 6, 23, 59, 59, 999).getTime()
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999).getTime()
}

export function resolveUsageWindow ({ range = '1d', from = '', to = '', groupBy = '', now = Date.now() } = {}) {
  const nowD = new Date(now)
  const todayStart = localDayStart(now)
  const todayEnd = localDayEnd(now)
  const hasCustom = !!(String(from || '').trim() || String(to || '').trim()) || range === 'custom'
  let since
  let until = todayEnd
  let defaultGroup = 'day'
  let effRange = range

  if (hasCustom) {
    effRange = 'custom'
    const pf = parseLocalDate(from, false)
    const pt = parseLocalDate(to, true)
    since = pf != null ? pf : new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate() - 6, 0, 0, 0, 0).getTime()
    until = pt != null ? pt : todayEnd
    if (since > until) {
      const a = localDayStart(until)
      const b = localDayEnd(since)
      since = a
      until = b
    }
    const span = until - since
    defaultGroup = span <= 3 * DAY ? 'hour' : (span > 90 * DAY ? 'week' : 'day')
  } else if (range === '1h') {
    since = now - HOUR
    until = now
    defaultGroup = 'hour'
  } else if (range === '1d') {
    since = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate(), nowD.getHours() - 23, 0, 0, 0).getTime()
    until = now
    defaultGroup = 'hour'
  } else if (range === '7d') {
    since = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate() - 6, 0, 0, 0, 0).getTime()
    until = todayEnd
    defaultGroup = 'day'
  } else if (range === '30d') {
    since = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate() - 29, 0, 0, 0, 0).getTime()
    until = todayEnd
    defaultGroup = 'day'
  } else if (range === '12w') {
    const wk = new Date(localWeekStart(now))
    since = new Date(wk.getFullYear(), wk.getMonth(), wk.getDate() - 11 * 7, 0, 0, 0, 0).getTime()
    until = todayEnd
    defaultGroup = 'week'
  } else if (range === '12m') {
    since = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate() - 364, 0, 0, 0, 0).getTime()
    until = todayEnd
    defaultGroup = 'week'
  } else {
    since = 0
    until = todayEnd
    defaultGroup = 'day'
  }

  let effGroup = ['hour', 'day', 'week'].includes(groupBy) ? groupBy : defaultGroup
  if (effGroup === 'hour' && since > 0 && (until - since) > 14 * DAY) {
    effGroup = 'day'
  }
  if (effGroup === 'hour' && since === 0) {
    effGroup = 'day'
  }
  const bucketMs = effGroup === 'hour' ? HOUR : (effGroup === 'week' ? 7 * DAY : DAY)
  return { range: effRange, since, until, groupBy: effGroup, bucketMs, todayStart }
}

export function fillUsageSeries ({ bySlot, since, until, groupBy }) {
  const keys = [...bySlot.keys()].sort((a, b) => a - b)
  const formatBucket = (bt, s) => {
    const models = s?.models
      ? [...s.models.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 15)
      : []
    return {
      t: bt,
      endT: bucketEndLocal(bt, groupBy),
      tokens: s ? s.tokens : 0,
      input: s ? s.input : 0,
      output: s ? s.output : 0,
      cached: s ? s.cached : 0,
      promptTokens: s ? s.promptTokens : 0,
      requests: s ? s.requests : 0,
      models,
    }
  }
  const effectiveSince = since > 0 ? since : (keys.length ? keys[0] : 0)
  if (effectiveSince <= 0 || until < effectiveSince) {
    return keys.map((k) => formatBucket(k, bySlot.get(k)))
  }
  const start = bucketStartLocal(effectiveSince, groupBy)
  const end = bucketStartLocal(until, groupBy)
  const out = []
  let cur = start
  let guard = 0
  while (cur <= end && guard < 400) {
    out.push(formatBucket(cur, bySlot.get(cur)))
    const next = advanceBucketLocal(cur, groupBy)
    if (next <= cur) break
    cur = next
    guard++
  }
  if (guard >= 400 && keys.length) {
    const existing = new Set(out.map((x) => x.t))
    for (const k of keys) {
      if (!existing.has(k) && k >= start && k <= end) out.push(formatBucket(k, bySlot.get(k)))
    }
    out.sort((a, b) => a.t - b.t)
  }
  return out
}

export function normalizeUsageProvider (raw) {
  const s = String(raw ?? '').trim()
  if (!s) return 'unknown'
  const stripped = s.replace(/^dsh-model-/i, '')
  return stripped || 'unknown'
}

const UNIFIED_CHANNEL_VARIANTS = {
  workbuddy: new Set(['workbuddy', 'workbuddy-cn', 'workbuddy-global', 'workbuddy-ai']),
  trae: new Set(['trae', 'trae-cn', 'trae-global', 'trae-ai', 'trae-cdp', 'trae-solo']),
  doubao: new Set(['doubao', 'doubao-cdp', 'doubao-work']),
  qoder: new Set(['qoder', 'qoder-cn', 'qoder-global', 'qoder-ai']),
  qwenwork: new Set(['qwenwork', 'qwenwork-cn', 'qwenwork-global', 'qwenwork-ai']),
}

export function matchesUsageProvider (rowProvider, filterProvider) {
  if (!filterProvider) return true
  const p = normalizeUsageProvider(rowProvider).toLowerCase()
  const f = normalizeUsageProvider(filterProvider).toLowerCase()
  if (!f) return true
  if (p === f) return true
  const group = UNIFIED_CHANNEL_VARIANTS[f]
  return !!(group && group.has(p))
}

export function baseChannelProviderId (raw) {
  const p = normalizeUsageProvider(raw)
  const low = p.toLowerCase()
  for (const [root, set] of Object.entries(UNIFIED_CHANNEL_VARIANTS)) {
    if (set.has(low)) return root
  }
  return p
}

export function queryUsage ({ recs, range = '1d', provider = '', model = '', from = '', to = '', groupBy = '' }) {
  const now = Date.now()
  const win = resolveUsageWindow({ range, from, to, groupBy, now })
  const list = (recs || []).filter((r) => {
    const t = Number(r.t) || 0
    if (!Number.isFinite(t) || t <= 0 || t < win.since || t > win.until + (win.range === '1h' || win.range === '1d' ? HOUR : 0)) return false
    if (provider && !matchesUsageProvider(r.p, provider)) return false
    if (model && r.m !== model) return false
    return true
  })
  const totals = { requests: 0, input: 0, output: 0, cached: 0, promptTokens: 0, tokens: 0, failed: 0, cacheHitRate: 0 }
  const byProvider = new Map()
  const byModel = new Map()
  const bySlot = new Map()
  const count = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0)

  for (const r of list) {
    const i = count(r.i)
    const o = count(r.o)
    const c = Math.min(i, count(r.c))
    totals.requests += 1
    totals.input += i
    totals.output += o
    totals.cached += c
    totals.promptTokens += i
    totals.tokens += i + o
    if (r.f) totals.failed += 1

    const pk = r.p ? normalizeUsageProvider(r.p) : '(未知)'
    const pv = byProvider.get(pk) || { provider: pk, requests: 0, tokens: 0, input: 0, output: 0, cached: 0, promptTokens: 0 }
    pv.requests += 1; pv.tokens += i + o; pv.input += i; pv.output += o; pv.cached += c; pv.promptTokens += i
    byProvider.set(pk, pv)

    const mk = r.m || '(未知)'
    const modelKey = `${pk}\0${mk}`
    const mv = byModel.get(modelKey) || { model: mk, provider: pk, requests: 0, tokens: 0, input: 0, output: 0, cached: 0, promptTokens: 0 }
    mv.requests += 1; mv.input += i; mv.output += o; mv.cached += c; mv.promptTokens += i; mv.tokens += i + o
    byModel.set(modelKey, mv)

    const bt = bucketStartLocal(Number(r.t) || 0, win.groupBy)
    const slot = bySlot.get(bt) || { t: bt, tokens: 0, input: 0, output: 0, cached: 0, promptTokens: 0, requests: 0, models: new Map() }
    slot.tokens += i + o; slot.input += i; slot.output += o; slot.cached += c; slot.promptTokens += i; slot.requests += 1
    const sm = slot.models.get(modelKey) || { model: mk, provider: pk, requests: 0, input: 0, output: 0, cached: 0, tokens: 0 }
    sm.requests += 1; sm.input += i; sm.output += o; sm.cached += c; sm.tokens += i + o
    slot.models.set(modelKey, sm)
    bySlot.set(bt, slot)
  }

  totals.cacheHitRate = totals.promptTokens > 0
    ? Math.min(100, Math.round((totals.cached / totals.promptTokens) * 1000) / 10)
    : 0
  const pct = (v) => (totals.tokens ? Math.round((v / totals.tokens) * 1000) / 10 : 0)

  return {
    range: win.range,
    groupBy: win.groupBy,
    source: 'stats',
    bucketMs: win.bucketMs,
    from: win.since,
    to: win.until,
    totals,
    byProvider: [...byProvider.values()].sort((a, b) => b.tokens - a.tokens).map((x) => ({ ...x, share: pct(x.tokens) })),
    byModel: [...byModel.values()].sort((a, b) => b.tokens - a.tokens).map((x) => ({ ...x, share: pct(x.tokens) })),
    series: fillUsageSeries({ bySlot, since: win.since, until: win.until, groupBy: win.groupBy }),
  }
}

function roundNum (v, digits = 2) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0
  const m = Math.pow(10, digits)
  return Math.round(n * m) / m
}

function normalizePackages (rawPackages, now) {
  if (!Array.isArray(rawPackages)) return []
  return rawPackages
    .map((p) => {
      if (!p || typeof p !== 'object') return null
      const remain = Number(p.remain ?? p.remaining ?? 0)
      if (!Number.isFinite(remain) || remain <= 0) return null
      let expiresAtMs = Number(p.expiresAtMs || 0)
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) {
        const iso = parseIsoOrMs(p.expiry || p.expiresAt)
        expiresAtMs = iso ? Date.parse(iso) : 0
      }
      if (!expiresAtMs || expiresAtMs <= now) return null
      return {
        name: String(p.name || p.packageName || '积分包'),
        remain: roundNum(remain, 2),
        size: Number.isFinite(Number(p.size)) && Number(p.size) > 0 ? roundNum(Number(p.size), 2) : null,
        monthly: !!p.monthly,
        expiresAtMs,
        expiry: new Date(expiresAtMs).toISOString(),
        hoursLeft: roundNum((expiresAtMs - now) / HOUR, 1),
      }
    })
    .filter(Boolean)
    .sort((a, b) => a.expiresAtMs - b.expiresAtMs)
}

function computeBurnPerHour (sampleList, now) {
  const windowMs = 72 * HOUR
  const pts = (Array.isArray(sampleList) ? sampleList : [])
    .filter((x) => x && typeof x.t === 'number' && typeof x.v === 'number' && Number.isFinite(x.v) && (now - x.t) <= windowMs && x.t <= now + 60_000)
    .sort((a, b) => a.t - b.t)
  if (pts.length < 2) return 0
  let totalDrop = 0
  let totalHours = 0
  for (let i = 1; i < pts.length; i++) {
    const dt = (pts[i].t - pts[i - 1].t) / HOUR
    if (dt <= 0) continue
    totalHours += dt
    const drop = pts[i - 1].v - pts[i].v
    // 仅累加消耗（正降幅），签到/充值导致的上跳不会抵消或污染消耗速率
    if (drop > 0) totalDrop += drop
  }
  if (totalHours < 0.05) return 0
  return Math.max(0, totalDrop / totalHours)
}

function simulatePackageWaste (packages, burnPerHour, now) {
  if (!packages.length) return 0
  // 按最先过期优先（FEFO）模拟消耗，累计在各个过期节点未能用掉的积分
  let prevMs = now
  const pool = packages.map((p) => ({ remain: p.remain, expiresAtMs: p.expiresAtMs }))
  let waste = 0
  const milestones = [...new Set(pool.map((p) => p.expiresAtMs))].sort((a, b) => a - b)
  for (const ts of milestones) {
    const dtHours = Math.max(0, (ts - prevMs) / HOUR)
    let budget = burnPerHour * dtHours
    for (const pkg of pool) {
      if (pkg.remain <= 0 || pkg.expiresAtMs < ts) continue
      const use = Math.min(pkg.remain, budget)
      pkg.remain -= use
      budget -= use
      if (budget <= 0) break
    }
    for (const pkg of pool) {
      if (pkg.expiresAtMs <= ts && pkg.remain > 0) {
        waste += pkg.remain
        pkg.remain = 0
      }
    }
    prevMs = ts
  }
  return Math.max(0, waste)
}

function computePeakNeedPerDay (packages, now) {
  if (!packages.length) return 0
  let cum = 0
  let peak = 0
  const grouped = new Map()
  for (const p of packages) {
    grouped.set(p.expiresAtMs, (grouped.get(p.expiresAtMs) || 0) + p.remain)
  }
  const milestones = [...grouped.entries()].sort((a, b) => a[0] - b[0])
  for (const [ts, amt] of milestones) {
    cum += amt
    const days = Math.max(1 / 24, (ts - now) / DAY)
    const rate = cum / days
    if (rate > peak) peak = rate
  }
  return peak
}

function localDateKey (ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

function buildLineAdvice ({ amount, expiry, hoursLeft, expiring24h, expiring7d, needPerDay, projectedWaste, riskLevel }) {
  if (amount <= 0) return '额度已耗尽'
  if (!expiry || hoursLeft == null) return '无到期限制，可留作兜底'
  if (riskLevel === 'high') {
    if (expiring24h > 0) return `24 小时内将过期 ${Math.round(expiring24h)}，建议优先切至此线路`
    return `预计浪费 ${Math.round(projectedWaste)}，需日耗 ${Math.round(needPerDay)} 才能用完`
  }
  if (riskLevel === 'medium') {
    if (expiring7d > 0) return `7 天内将过期 ${Math.round(expiring7d)}，建议适量优先消耗`
    return `需日耗 ${Math.round(needPerDay)}，可穿插使用`
  }
  return '按当前节奏或期限暂无明显浪费风险'
}

// 线路：合并本地缓存与实时/持久化快照，计算过期包裹、实测消耗与预计浪费
export function creditLines ({ dshHome, samples, liveEntries, now = Date.now() }) {
  const merged = new Map()
  const local = loadCreditFiles(dshHome)
  for (const [id, info] of Object.entries(local)) {
    const c = info.credits
    if (!c || typeof c.amount !== 'number' || !Number.isFinite(c.amount)) continue
    merged.set(id, {
      id,
      amount: c.amount,
      expiring: typeof c.expiring === 'number' && Number.isFinite(c.expiring) ? c.expiring : null,
      expiry: c.expiry || null,
      planName: c.planName || '',
      account: '',
      accounts: [],
      packages: [],
      fetchedAt: null,
      source: 'local-cache',
    })
  }
  if (Array.isArray(liveEntries)) {
    for (const e of liveEntries) {
      if (!e || !e.id) continue
      const amount = Number(e.amount ?? e.remain)
      if (!Number.isFinite(amount)) continue
      const prev = merged.get(e.id)
      merged.set(e.id, {
        id: String(e.id),
        amount,
        expiring: (e.expiring != null && Number.isFinite(Number(e.expiring))) ? Number(e.expiring) : (prev?.expiring ?? null),
        expiry: e.expiry || prev?.expiry || null,
        planName: String(e.planName || prev?.planName || ''),
        account: String(e.account || prev?.account || ''),
        accounts: Array.isArray(e.accounts) ? e.accounts : (prev?.accounts || []),
        packages: Array.isArray(e.packages) && e.packages.length ? e.packages : (prev?.packages || []),
        fetchedAt: e.fetchedAt || prev?.fetchedAt || null,
        source: e.source || 'live-snapshot',
      })
    }
  }

  const lines = []
  for (const item of merged.values()) {
    const meta = creditLineMeta(item.id)
    const amount = roundNum(Math.max(0, item.amount), 2)
    const packages = normalizePackages(item.packages, now)
    let expiryMs = null
    if (packages.length) {
      expiryMs = packages[0].expiresAtMs
    } else if (item.expiry) {
      const parsed = Date.parse(item.expiry)
      if (Number.isFinite(parsed) && parsed > now) expiryMs = parsed
    }
    const hoursLeft = expiryMs ? Math.max(0, (expiryMs - now) / HOUR) : null
    const expiring24h = packages.length
      ? roundNum(packages.filter((p) => p.hoursLeft <= 24).reduce((s, p) => s + p.remain, 0), 2)
      : (hoursLeft != null && hoursLeft <= 24 ? roundNum(Math.max(0, item.expiring != null ? Math.min(amount, item.expiring) : amount), 2) : 0)
    const expiring7d = packages.length
      ? roundNum(packages.filter((p) => p.hoursLeft <= 168).reduce((s, p) => s + p.remain, 0), 2)
      : (hoursLeft != null && hoursLeft <= 168 ? roundNum(Math.max(0, item.expiring != null ? Math.min(amount, item.expiring) : amount), 2) : 0)

    let expiringTarget = 0
    if (item.expiring != null && item.expiring > 0 && !packages.length) {
      expiringTarget = Math.min(amount, item.expiring)
    } else if (packages.length) {
      if (expiring7d > 0) expiringTarget = expiring7d
      else {
        const firstDay = localDateKey(packages[0].expiresAtMs)
        expiringTarget = packages.filter((p) => localDateKey(p.expiresAtMs) === firstDay).reduce((s, p) => s + p.remain, 0)
      }
    } else if (expiryMs && amount > 0) {
      expiringTarget = item.expiring != null && item.expiring > 0 ? Math.min(amount, item.expiring) : amount
    }
    expiringTarget = roundNum(Math.max(0, expiringTarget), 2)

    const burnPerHour = computeBurnPerHour(samples && samples[item.id], now)
    const burnPerDay = roundNum(burnPerHour * 24, 1)

    const needPerHour = packages.length
      ? computePeakNeedPerDay(packages, now) / 24
      : (hoursLeft != null && hoursLeft > 0 && expiringTarget > 0 ? expiringTarget / Math.max(1, hoursLeft) : 0)
    const needPerDay = roundNum(needPerHour * 24, 1)

    const projectedWaste = packages.length
      ? roundNum(simulatePackageWaste(packages, burnPerHour, now), 2)
      : (hoursLeft != null && hoursLeft > 0 && expiringTarget > 0 ? roundNum(Math.max(0, expiringTarget - burnPerHour * hoursLeft), 2) : 0)

    let riskLevel = 'low'
    if (amount <= 0) {
      riskLevel = 'empty'
    } else if (!expiryMs || expiringTarget <= 0) {
      riskLevel = 'none'
    } else if ((hoursLeft <= 48 && projectedWaste > 0) || needPerDay >= 500 || (amount > 0 && projectedWaste / amount >= 0.4 && hoursLeft <= 168)) {
      riskLevel = 'high'
    } else if ((hoursLeft <= 168 && projectedWaste > 0) || needPerDay >= 50) {
      riskLevel = 'medium'
    }

    // 紧迫度分（0~100）：综合临期时间、日需消耗与预计浪费规模
    let urgencyScore = 0
    if (amount > 0 && expiryMs && projectedWaste > 0) {
      const timeFactor = hoursLeft <= 24 ? 50 : hoursLeft <= 72 ? 38 : hoursLeft <= 168 ? 26 : hoursLeft <= 336 ? 14 : 6
      const wasteFactor = Math.min(35, Math.round(Math.log10(projectedWaste + 1) * 9))
      const paceFactor = needPerDay >= 1000 ? 15 : needPerDay >= 300 ? 10 : needPerDay >= 50 ? 5 : 1
      urgencyScore = Math.min(100, timeFactor + wasteFactor + paceFactor)
    }

    const advice = buildLineAdvice({ amount, expiry: expiryMs, hoursLeft, expiring24h, expiring7d, needPerDay, projectedWaste, riskLevel })
    const pressure = roundNum(needPerHour, 1)
    const deficit = roundNum(Math.max(0, needPerHour - burnPerHour), 1)
    lines.push({
      id: item.id,
      label: meta.label,
      region: meta.region,
      amount,
      expiring: item.expiring != null ? roundNum(item.expiring, 2) : (expiringTarget > 0 ? expiringTarget : null),
      expiring24h,
      expiring7d,
      expiry: expiryMs ? new Date(expiryMs).toISOString() : null,
      hoursLeft: hoursLeft == null ? null : roundNum(hoursLeft, 1),
      pressure,
      burn: roundNum(burnPerHour, 1),
      burnPerDay,
      needPerDay,
      projectedWaste,
      risk: Math.round(projectedWaste),
      riskLevel,
      urgencyScore,
      deficit,
      advice,
      account: item.account,
      accounts: item.accounts,
      packages,
      planName: item.planName,
      fetchedAt: item.fetchedAt,
      source: item.source,
    })
  }

  lines.sort((a, b) => (b.urgencyScore - a.urgencyScore) || (b.projectedWaste - a.projectedWaste) || (b.amount - a.amount))
  const totalCredits = roundNum(lines.reduce((s, l) => s + l.amount, 0), 2)
  const expiring24hTotal = roundNum(lines.reduce((s, l) => s + l.expiring24h, 0), 2)
  const expiring7dTotal = roundNum(lines.reduce((s, l) => s + l.expiring7d, 0), 2)
  const projectedWasteTotal = roundNum(lines.reduce((s, l) => s + l.projectedWaste, 0), 2)
  const activeLineCount = lines.filter((l) => l.amount > 0).length
  const expiringLineCount = lines.filter((l) => l.expiring7d > 0 || (l.hoursLeft != null && l.hoursLeft <= 168 && l.amount > 0)).length
  const highRiskCount = lines.filter((l) => l.riskLevel === 'high').length
  const topLine = lines.find((l) => l.urgencyScore > 0 && l.amount > 0) || null
  const topRecommendation = topLine
    ? { id: topLine.id, label: topLine.label, needPerDay: topLine.needPerDay, projectedWaste: topLine.projectedWaste, hoursLeft: topLine.hoursLeft, advice: topLine.advice }
    : null

  return {
    updatedAt: new Date(now).toISOString(),
    lines,
    summary: {
      totalCredits,
      expiring24hTotal,
      expiring7dTotal,
      projectedWasteTotal,
      activeLineCount,
      expiringLineCount,
      highRiskCount,
      topRecommendation,
    },
  }
}

export function listCreditSourceFiles (dshHome) {
  try {
    return readdirSync(dshHome).filter((f) => /credit|pool|trae-auth/i.test(f))
  } catch {
    return []
  }
}

// 按天读取各供应商自己的本地用量流水（比 stats.json 更新更及时）
export function readDailyUsage ({ dshHome, provider, dateKey }) {
  const out = { requests: 0, input: 0, output: 0, cached: 0, tokens: 0, hit: 0, source: '' }
  const local = new Date()
  const day = dateKey || `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`
  try {
    if (provider === 'codearts') {
      const j = readJson(join(dshHome, '.codearts-usage.json'))
      const d = j?.days?.[day]
      if (d?.models) {
        for (const m of Object.values(d.models)) {
          out.requests += Number(m.requests) || 0
          out.input += Number(m.promptTokens) || 0
          out.output += Number(m.completionTokens) || 0
          out.cached += Number(m.cachedTokens) || 0
        }
        out.source = 'codearts-usage'
      }
    } else if (provider === 'officeace') {
      const j = readJson(join(dshHome, '.huawei-connect', 'usage.json'))
      const k = j?.days?.[day]?.officeace
      if (k) {
        out.requests = Number(k.requests) || 0
        out.source = 'officeace-usage'
      }
    }
  } catch { /* ignore */ }
  out.tokens = out.input + out.output
  out.hit = out.input ? Math.min(100, Math.round((out.cached / out.input) * 100)) : 0
  return out
}

// 纯本地读取供应商账号名（绝不在高频轮询里触发 HTTP）
export function readAccountName ({ dshHome, provider }) {
  if (!dshHome || !provider) return ''
  try {
    const p = String(provider).toLowerCase()
    if (p === 'codearts' || p === 'officeace') {
      const j = readJson(join(dshHome, '.huawei-connect', 'accounts.json'))
      for (const a of Object.values((j && j.accounts) || {})) {
        if (a && a.platform === p && (a.userName || a.label)) return String(a.userName || a.label)
      }
      if (p === 'codearts') {
        const ca = readJson(join(dshHome, '.codearts-accounts.json'))
        for (const a of Object.values((ca && ca.accounts) || {})) {
          if (a && (a.userName || a.label)) return String(a.userName || a.label)
        }
      }
    } else if (p.startsWith('trae')) {
      const region = p.endsWith('-ai') || p.endsWith('-global') ? 'ai' : 'cn'
      const j = readJson(join(dshHome, `.trae-auth.${region}.json`))
      const c = Array.isArray(j?.credentials) ? j.credentials[0] : null
      if (c && (c.accountName || c.userId)) return String(c.accountName || c.userId)
    } else if (p.startsWith('workbuddy')) {
      const region = p.endsWith('-global') || p.endsWith('-ai') ? 'global' : 'cn'
      const dir = join(dshHome, 'workbuddy-vault', region)
      if (existsSync(dir)) {
        const files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.'))
        for (const f of files) {
          const v = readJson(join(dir, f))
          const name = v?.account?.nickname || v?.account?.displayName || v?.account?.uid
          if (name) return String(name)
        }
      }
    }
  } catch { /* ignore */ }
  return ''
}
