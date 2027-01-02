// channels.js — 渠道接入的「独立」宿主端实现
//
// 这个模块完全独立实现，直接：
//   1. 直接读取各厂商客户端或历史插件落在本机的登录凭据文件；
//   2. 直接调用各家官方 HTTP 接口拿账号 / 积分 / 套餐 / 签到。
//
// 所有函数只读凭据、只发官方请求，不写回用户文件、不上传。任何一家失败都返回
// {ok:false, error, message} 结构，由前端卡片显示，不影响其它渠道。

import { mkdir, readFile, rename } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { request as httpsRequest } from 'node:https'
import { exec } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, createHmac, createSign, createPrivateKey, randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { withFileLock, writeJsonAtomic } from './core/store.js'
import { dpapiUnprotect, aesGcmOpenV10 } from './core/dpapi.js'
import { readLocalBrowserAuth } from './core/local-browser-read.js'
import { runHeadlessDoubaoCheckin } from './core/headless-checkin.js'
import { MEOO_AI_BASE, MEOO_COMPAT_PATH, MEOO_PROJECT_MODELS, discoverMeooProjectEnv, isMeooProjectKey, isMeooWafPage, listMeooProjects, meooGuardCheckPost, meooGuardMarkOk, meooGuardMarkPost, meooGuardMarkWaf, meooModelDisplayName, probeMeooProject } from './core/providers/meoo.js'
import { readRaccoonDesktopAuth, ensureFreshRaccoonAccount, fetchRaccoonCatalog, fetchRaccoonBalance, decodeRaccoonJwt } from './core/providers/xiaohuanxiong.js'

const requireNode = createRequire(import.meta.url)

const execAsync = promisify(exec)

function decodeJwtPayload(tok) {
  try {
    const part = String(tok || '').trim().split('.')[1]
    if (!part) return null
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const obj = JSON.parse(json)
    return obj && typeof obj === 'object' ? obj : null
  } catch { return null }
}

function isOfficialHttps(raw, domain) {
  try {
    const u = new URL(String(raw || ''))
    if (u.protocol !== 'https:' || u.username || u.password) return false
    const h = u.hostname.toLowerCase()
    return h === domain || h.endsWith('.' + domain)
  } catch { return false }
}

// ---------- 通用小工具 ----------

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch { return null }
}
async function readText(path) {
  try { return await readFile(path, 'utf8') } catch { return null }
}
function sha256hex(s) { return createHash('sha256').update(s).digest('hex') }
function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }
function fmtNum(n) { return typeof n === 'number' && isFinite(n) ? Math.round(n * 100) / 100 : null }
function parseCreditRate(raw) {
  if (typeof raw === 'number' && isFinite(raw) && raw >= 0) {
    return { creditMultiplier: raw, creditDisplay: `${Number(raw.toFixed(4))}x` }
  }
  const s = String(raw || '').trim()
  if (!s) return {}
  // 范围倍率如 "0.08x~0.18x" 保留原始展示文本
  if (/[~～-]/.test(s)) return { creditDisplay: s }
  const sm = /^[x×]?\s*(\d+(?:\.\d+)?)\s*[x×]?(?:\s*credits?)?$/i.exec(s)
  if (sm) {
    const n = Number(sm[1])
    if (isFinite(n) && n >= 0) {
      return { creditMultiplier: n, creditDisplay: `${Number(n.toFixed(4))}x` }
    }
  }
  const m = /([0-9]+(?:\.[0-9]+)?)/.exec(s)
  if (!m) return { creditDisplay: s }
  const n = Number(m[1])
  return { ...(isFinite(n) && n >= 0 ? { creditMultiplier: n } : {}), creditDisplay: s }
}

async function httpJson(url, { method = 'GET', headers = {}, body, timeout = 20000 } = {}) {
  const r = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    signal: AbortSignal.timeout(timeout),
  })
  const text = await r.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  return { status: r.status, ok: r.ok, text, json }
}

// 本地时间 "YYYY-MM-DD HH:mm:ss"（WorkBuddy 账单接口要这种格式，按本机时区）
function localDateTime(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function localDateYMD(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// Trae 可选：按「本机设备号 + 账号 ID」派生稳定 16 位纯数字签到设备号（仅用于签到路由，避免多号 9095）
export function deriveTraeCheckinDeviceId(baseDeviceId, userId) {
  const hash = createHash('sha256')
    .update('dmp-trae-checkin\0' + String(baseDeviceId || 'local') + '\0' + String(userId || ''))
    .digest()
  const val = hash.readBigUInt64BE(0)
  return String(1000000000000000n + (val % 9000000000000000n))
}

// ---------- 华为云 SDK-HMAC-SHA256 签名（CodeArts 用）----------
function huaweiSign({ method, url, body = '', ak, sk, securityToken, extra = {} }) {
  const u = new URL(url)
  const xSdkDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '') // YYYYMMDDTHHMMSSZ
  const payloadHash = sha256hex(body || '')
  // canonical URI：每段 encodeURIComponent 后以 / 连接，末尾补 /
  let canonicalURI = u.pathname.split('/').map((s) => encodeURIComponent(s)).join('/')
  if (!canonicalURI.endsWith('/')) canonicalURI += '/'
  // canonical query：key、value 各自编码后排序
  const q = []
  u.searchParams.forEach((v, k) => q.push([encodeURIComponent(k), encodeURIComponent(v)]))
  q.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  const canonicalQuery = q.map(([k, v]) => `${k}=${v}`).join('&')
  // 待签头
  const h = {
    host: u.host,
    'x-sdk-date': xSdkDate,
    'x-sdk-content-sha256': payloadHash,
  }
  if (securityToken) h['x-security-token'] = securityToken
  for (const [k, v] of Object.entries(extra)) h[String(k).toLowerCase()] = v
  const names = Object.keys(h).sort()
  const canonicalHeaders = names.map((n) => `${n}:${h[n]}\n`).join('')
  const signedHeaders = names.join(';')
  const canonicalRequest = `${method}\n${canonicalURI}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`
  const stringToSign = `SDK-HMAC-SHA256\n${xSdkDate}\n${sha256hex(canonicalRequest)}`
  const signature = createHmac('sha256', sk).update(stringToSign).digest('hex')
  const authorization = `SDK-HMAC-SHA256 Access=${ak}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return {
    headers: {
      'x-sdk-date': xSdkDate,
      'x-sdk-content-sha256': payloadHash,
      ...(securityToken ? { 'x-security-token': securityToken } : {}),
      authorization,
    },
  }
}

// ---------- DPoP proof（CodeArts 换/续 token 用，ES256 + low-S 归一化）----------
const P256_N = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551')
function normalizeLowS(sigBuf) {
  // sigBuf: 64 字节 r||s（ieee-p1363）；把 s 归一到 <= n/2，否则约半数随机失败
  if (sigBuf.length !== 64) return sigBuf
  const r = sigBuf.subarray(0, 32)
  let s = BigInt('0x' + sigBuf.subarray(32, 64).toString('hex'))
  if (s > P256_N / 2n) {
    s = P256_N - s
    const sHex = s.toString(16).padStart(64, '0')
    return Buffer.concat([Buffer.from(r), Buffer.from(sHex, 'hex')])
  }
  return sigBuf
}
function dpopProof(jwk, htu) {
  const header = { alg: 'ES256', typ: 'dpop+jwt', jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } }
  const payload = { htm: 'POST', htu, iat: Math.floor(Date.now() / 1000), jti: randomBytes(16).toString('hex') }
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  const key = createPrivateKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }, format: 'jwk' })
  const signer = createSign('SHA256')
  signer.update(signingInput)
  const sig = normalizeLowS(signer.sign({ key, dsaEncoding: 'ieee-p1363' }))
  return `${signingInput}.${b64url(sig)}`
}

// ============================================================
// 工厂：注入 dshHome / profileDir
// ============================================================
export function createChannelAccess({ dshHome, profileDir, getChannelCredential, getChannelCredentials } = {}) {
  const HOME = dshHome
  // 单元测试把 dshHome 放到系统临时目录时，禁止读取宿主机真实用户的 ~/.trae-cn 等目录
  const isIsolatedSandbox = !!(HOME && resolve(HOME).toLowerCase().startsWith(resolve(tmpdir()).toLowerCase()))

  // ---------- 多账号：用户选择的「使用账号」（只存本插件自己的文件，不改厂商凭据） ----------
  const ACTIVE_FILE = () => join(HOME, 'active-accounts.json')
  const HIDDEN_FILE = () => join(HOME, 'hidden-accounts.json')
  async function readActiveMap () {
    const j = await readJson(ACTIVE_FILE())
    return j && typeof j === 'object' ? j : {}
  }
  async function readHiddenMap () {
    const j = await readJson(HIDDEN_FILE())
    return j && typeof j === 'object' ? j : {}
  }
  function isHiddenEntry (hiddenMap, channelId, region, id) {
    const list = hiddenMap && Array.isArray(hiddenMap[channelId]) ? hiddenMap[channelId] : []
    if (!list.length) return false
    const k = `${normRegPair(region)}::${String(id)}`
    return list.includes(k) || list.includes(String(id))
  }
  async function addHiddenAccount (channelId, region, id) {
    await withFileLock(HOME, async () => {
      const map = await readHiddenMap()
      const list = Array.isArray(map[channelId]) ? [...map[channelId]] : []
      const k = `${normRegPair(region)}::${String(id)}`
      if (!list.includes(k)) list.push(k)
      map[channelId] = list
      await writeJsonAtomic(HIDDEN_FILE(), map, { keepBak: false })
    })
  }
  async function writeActiveAccount (key, accountId) {
    return withFileLock(HOME, async () => {
      const map = await readActiveMap()
      if (accountId) map[key] = String(accountId)
      else delete map[key]
      await writeJsonAtomic(ACTIVE_FILE(), map, { keepBak: false })
      return map
    })
  }
  async function orderByActive (key, list, idOf) {
    const map = await readActiveMap()
    const want = map[key]
    if (!want) return list
    const i = list.findIndex((x) => String(idOf(x)) === String(want))
    if (i <= 0) return list
    return [list[i], ...list.slice(0, i), ...list.slice(i + 1)]
  }
  function normRegPair (r) {
    const s = String(r || '').toLowerCase()
    return s === 'ai' || s === 'intl' ? 'global' : (s || 'cn')
  }
  function accountKey (region, id) {
    return `${normRegPair(region)}::${String(id)}`
  }
  async function applyAccountSelection (channelId, entries) {
    const map = await readActiveMap()
    const selKey = `${channelId}:selected`
    if (Array.isArray(map[selKey])) {
      const selSet = new Set(map[selKey].map((raw) => {
        const s = String(raw || '').trim()
        if (!s) return ''
        const idx = s.indexOf('::')
        return idx >= 0 ? `${normRegPair(s.slice(0, idx))}::${s.slice(idx + 2)}` : s
      }).filter(Boolean))
      for (const x of entries) {
        const isSel = selSet.has(accountKey(x.region, x.acc.id)) || selSet.has(String(x.acc.id))
        x.acc.selected = isSel
        x.acc.primaryActive = isSel
      }
      return
    }
    const pref = String(map[channelId] || '').trim()
    let chosen = null
    if (pref) {
      if (pref.includes('::')) {
        const idx = pref.indexOf('::')
        const wantReg = normRegPair(pref.slice(0, idx))
        const wantId = pref.slice(idx + 2)
        const hit = entries.find((x) => normRegPair(x.region) === wantReg && String(x.acc.id) === wantId)
        if (hit) chosen = hit.acc
      } else {
        const hit = entries.find((x) => String(x.acc.id) === pref || String(x.acc.accountName || '') === pref)
        if (hit) chosen = hit.acc
      }
    }
    if (!chosen) {
      const okOne = entries.find((x) => !x.acc.error)
      chosen = okOne ? okOne.acc : (entries[0] ? entries[0].acc : null)
    }
    for (const x of entries) {
      const on = chosen !== null && x.acc === chosen
      x.acc.selected = on
      x.acc.primaryActive = on
    }
  }
  async function applyProviderPrimary (channelId, regionResults) {
    const all = []
    for (const item of regionResults) {
      if (item && item.data && Array.isArray(item.data.accounts)) {
        for (const acc of item.data.accounts) {
          if (acc && typeof acc === 'object') all.push({ region: item.region || acc.region || 'cn', acc })
        }
      }
    }
    await applyAccountSelection(channelId, all)
    return regionResults
  }
  async function applySingleRegionSelection (channelId, accounts, defaultRegion = 'cn') {
    const arr = Array.isArray(accounts) ? accounts : []
    const entries = arr.filter((a) => a && typeof a === 'object').map((acc) => ({ region: acc.region || defaultRegion, acc }))
    await applyAccountSelection(channelId, entries)
    return arr
  }
  const PROFILE = profileDir

  // 主备面板覆盖凭据：从 controlCore.getChannelCredential / getChannelCredentials 读取，未注入/未配置时返回空，绝不抛 ReferenceError
  async function ovFor(cid) {
    if (typeof getChannelCredential !== 'function') return null
    try {
      const v = await getChannelCredential(cid)
      return v && typeof v === 'object' ? v : null
    } catch {
      return null
    }
  }
  async function ovListFor(cid) {
    if (typeof getChannelCredentials === 'function') {
      try {
        const arr = await getChannelCredentials(cid)
        if (Array.isArray(arr)) return arr.filter((v) => v && typeof v === 'object')
      } catch { /* fall through */ }
    }
    const one = await ovFor(cid)
    return one ? [one] : []
  }
  // 过滤掉旧版自动填入的浏览器配置目录名（如 "Edge Profile 2" / "Chrome Default"）及泛型占位名
  function cleanUserLabel(raw) {
    const s = String(raw || '').trim()
    if (!s) return ''
    if (/^(?:Edge|Chrome|Chromium|Brave|Vivaldi|Opera|Arc|Firefox)\s+(?:Default|Profile\s*\d+)$/i.test(s)) return ''
    if (/^(?:手动\s*Token\s*账号|浏览器账号|默认账号)$/.test(s)) return ''
    return s
  }
  function jwtAccountName(tok) {
    const c = decodeJwtPayload(tok)
    if (!c) return ''
    const d = (c.data && typeof c.data === 'object') ? c.data : c
    return cleanUserLabel(d.screen_name || d.nickname || d.nick_name || d.name || d.username || d.user_name || d.email || d.phone || d.mobile || d.yid || '')
  }

  // ---------------------------------------------------------
  // Trae（国内 cn / 国际 ai）—— 官方 api.trae.cn 计费与签到接口
  // ---------------------------------------------------------
  const TRAE_HOST = {
    cn: 'https://api.trae.cn',
    ai: 'https://growsg-normal.trae.ai',
  }
  const TRAE_REMOTE = {
    cn: 'https://solo.trae.cn/api/remote/v1',
    ai: 'https://coresg-normal.trae.ai/api/remote/v1',
  }
  const TRAE_MODEL_FUNCTIONS = 'solo_agent,solo_agent_remote,solo_work_remote,solo_work_lite,chat_v3,solo_coder,builder_v3,chat,inline_chat,solo_agent_lite,solo_design_lite,solo_design_remote'

  async function traeModels(region, accessToken) {
    const r = await httpJson(`${TRAE_REMOTE[region]}/models?functions=${TRAE_MODEL_FUNCTIONS}`, {
      headers: {
        Authorization: `Cloud-IDE-JWT ${accessToken}`,
        'Content-Type': 'application/json',
        accept: 'application/json',
        'x-trae-client-type': 'web',
        'x-trae-user-timezone': region === 'ai' ? 'Asia/Singapore' : 'Asia/Shanghai',
        'x-preferenced-language': region === 'ai' ? 'en' : 'zh-cn',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36',
        Referer: region === 'ai' ? 'https://coresg-normal.trae.ai/' : 'https://solo.trae.cn/',
      },
      timeout: 25000,
    })
    if (!r.ok || !r.json) throw new Error(`Trae 模型接口失败（HTTP ${r.status}）`)
    const groups = (r.json.data && r.json.data.list) || []
    const out = []
    const seen = new Set()
    for (const g of groups) {
      for (const m of (g.models || [])) {
        const id = m.name || m.config_name || m.id
        if (!id || seen.has(id)) continue
        seen.add(id)
        let feat = m.features
        if (typeof feat === 'string') { try { feat = JSON.parse(feat) } catch { feat = {} } }
        feat = feat || {}
        const cw = m.context_window_tokens
        const ctx = cw ? ((cw.max && m.max_mode) ? cw.max : cw.dev) : null
        const maxOut = (cw && (cw.max_output || cw.output)) || m.max_output_tokens || null
        const rate = feat.consumption_rate && feat.consumption_rate.enable && feat.consumption_rate.data && feat.consumption_rate.data.rate
        out.push({
          id,
          name: m.display_name || id,
          ...(typeof ctx === 'number' && ctx > 0 ? { contextWindow: ctx } : {}),
          ...(typeof maxOut === 'number' && maxOut > 0 ? { maxOutputTokens: maxOut } : {}),
          ...parseCreditRate(rate),
          reasoning: !!(feat.reasoning && feat.reasoning.enable),
          multimodal: !!m.multimodal,
          toolCall: !!(feat.function_call || feat.tool_call || feat.tools),
          group: g.function,
        })
      }
    }
    return out
  }

  async function traeUsage(host, accessToken, region = 'cn') {
    const origin = region === 'ai' ? 'https://www.trae.ai' : 'https://www.trae.cn'
    const r = await httpJson(`${host}/trae/api/v2/pay/web_user_ent_usage`, {
      method: 'POST',
      headers: {
        Authorization: `Cloud-IDE-JWT ${accessToken}`,
        'Content-Type': 'application/json',
        accept: 'application/json',
        'User-Agent': 'Mozilla/5.0',
        Origin: origin,
        Referer: origin + '/',
      },
      body: { require_usage: true },
    })
    if (r.status === 401 || r.status === 403) throw new Error('登录已过期，请重新登录 Trae')
    if (!r.ok || !r.json) throw new Error(`Trae 用量接口失败（HTTP ${r.status}）`)
    const j = r.json
    const packs = j.user_entitlement_pack_list || j.entitlement_pack_list || []
    let general = 0, work = 0, total = 0, used = 0
    const summary = j.usage_summary || {}
    if (typeof summary.total_amount === 'number') total = summary.total_amount
    if (typeof summary.consumed_amount === 'number') used = summary.consumed_amount
    for (const p of packs) {
      const base = p.entitlement_base_info || {}
      const q = base.quota || (p.product_extra && p.product_extra.package_extra && p.product_extra.package_extra.quota) || {}
      const limit = Number(q.credits_limit) || 0
      const us = (p.usage && Number(p.usage.credits_amount)) || 0
      const endpoint = (base.available_endpoint != null ? base.available_endpoint : p.available_endpoint)
      const remain = Math.max(0, limit - us)
      if (endpoint === 1 || endpoint === '1') work += remain
      else general += remain
    }
    let available = general + work
    if (!packs.length && (total || used)) available = Math.max(0, total - used)
    return {
      generalAvailable: fmtNum(general) || 0,
      workAvailable: fmtNum(work) || 0,
      available: fmtNum(available) || 0,
    }
  }

  async function traeUserInfo(host, accessToken, region = 'cn') {
    const origin = region === 'ai' ? 'https://www.trae.ai' : 'https://www.trae.cn'
    const r = await httpJson(`${host}/cloudide/api/v3/trae/GetUserInfo`, {
      method: 'POST',
      headers: {
        Authorization: `Cloud-IDE-JWT ${accessToken}`,
        'x-cloudide-token': accessToken,
        'Content-Type': 'application/json',
        accept: 'application/json',
        'User-Agent': 'Mozilla/5.0',
        Origin: origin,
        Referer: origin + '/',
      },
      body: {},
      timeout: 12000,
    })
    if (!r.ok || !r.json) return null
    const res = r.json.Result || r.json.result || r.json.data || r.json
    if (!res || typeof res !== 'object') return null
    const userId = res.UserID || res.user_id || res.userId || ''
    const screenName = res.ScreenName || res.screen_name || res.Nickname || res.nickname || res.UserName || res.user_name || res.Name || ''
    const email = res.NonPlainTextEmail || res.Email || res.email || ''
    const mobile = res.NonPlainTextMobile || res.Mobile || res.mobile || ''
    const name = String(screenName || email || mobile || '').trim()
    if (!userId && !name) return null
    return {
      ...(userId ? { userId: String(userId) } : {}),
      ...(name ? { accountName: name } : {}),
    }
  }

  function mergeTraeOverrides(creds, ovList, region) {
    const out = creds.map((c) => ({ ...c }))
    for (const ov of ovList) {
      if (!ov || !ov.accessToken) continue
      if (ov.region && normRegPair(ov.region) !== normRegPair(region)) continue
      const tok = String(ov.accessToken).trim()
      if (!tok) continue
      const claims = decodeJwtPayload(tok)
      const jwtId = String((claims && claims.data && (claims.data.user_id || claims.data.id)) || '')
      const slotTag = ov.slotId || ov.activeSlot || 'primary'
      const label = cleanUserLabel(ov.label || ov.accountName)
      const uid = String(ov.userId || jwtId || ('manual-' + region + '-' + slotTag))
      const dupTokIdx = out.findIndex((c) => c.accessToken === tok)
      if (dupTokIdx >= 0) continue
      const dupIdIdx = out.findIndex((c) => String(c.userId) === uid || (jwtId && String(c.userId) === jwtId))
      if (dupIdIdx >= 0) {
        const oldExp = Number(out[dupIdIdx].expiresAtMs || 0)
        if (!out[dupIdIdx].accessToken || (oldExp > 0 && oldExp < Date.now())) {
          out[dupIdIdx] = {
            ...out[dupIdIdx],
            accessToken: tok,
            deviceId: ov.deviceId || out[dupIdIdx].deviceId || '',
            ...(label ? { label } : {}),
            fromManual: true,
            sourceSlot: slotTag,
          }
        } else if (!out[dupIdIdx].fallbackAccessToken) {
          out[dupIdIdx] = { ...out[dupIdIdx], fallbackAccessToken: tok }
        }
        continue
      }
      out.push({
        accessToken: tok,
        deviceId: ov.deviceId || '',
        accountName: label || jwtAccountName(tok) || '',
        ...(label ? { label } : {}),
        userId: uid,
        fromManual: true,
        sourceSlot: slotTag,
      })
    }
    return out
  }

  async function readTraeLocalDeviceId() {
    if (isIsolatedSandbox) return ''
    try {
      let stFile = ''
      if (process.platform === 'win32') {
        stFile = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Trae CN', 'User', 'globalStorage', 'storage.json')
      } else if (process.platform === 'darwin') {
        stFile = join(homedir(), 'Library', 'Application Support', 'Trae CN', 'User', 'globalStorage', 'storage.json')
      }
      if (!stFile) return ''
      const st = await readJson(stFile)
      if (!st || typeof st !== 'object') return ''
      return String(st['telemetry.devDeviceId'] || st['telemetry.machineId'] || '').trim()
    } catch {
      return ''
    }
  }

  function traeUgHeaders(accessToken, origin, deviceId) {
    const headers = {
      Authorization: `Cloud-IDE-JWT ${accessToken}`,
      'Content-Type': 'application/json',
      accept: 'application/json',
      'User-Agent': 'Mozilla/5.0',
      Origin: origin,
      Referer: origin + '/',
      'x-device-type': process.platform === 'win32' ? 'windows' : (process.platform === 'darwin' ? 'macos' : 'linux'),
    }
    if (deviceId) headers['x-device-id'] = deviceId
    return headers
  }

  async function traeCheckinStatus(host, accessToken, deviceId) {
    const devId = deviceId || await readTraeLocalDeviceId()
    const headers = traeUgHeaders(accessToken, 'https://www.trae.cn', devId)
    const r = await httpJson(`${host}/trae/api/v2/ug/checkin_credits/status`, { method: 'POST', headers, body: { req_source: 1 } })
    if (!r.ok || !r.json) return null
    const j = r.json
    return { checkedIn: !!(j.checked_in || j.did_checked_in), credits: j.credits ?? j.extra_credits ?? null, enable: j.enable !== false }
  }

  // 读取 Trae 桌面客户端直接写入的明文 JWT（~/.trae-cn/trae-jwt-token 或 ~/.trae/trae-jwt-token）
  async function readTraeDesktopJwt(region) {
    if (isIsolatedSandbox) return null
    const sub = region === 'ai' ? '.trae' : '.trae-cn'
    const raw = await readText(join(homedir(), sub, 'trae-jwt-token'))
    const tok = String(raw || '').trim()
    if (!tok || !tok.startsWith('eyJ')) return null
    const claims = decodeJwtPayload(tok)
    if (claims && typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()) return null
    const d = (claims && claims.data && typeof claims.data === 'object') ? claims.data : {}
    // Trae 桌面端写入的 ~/.trae-cn/trae-jwt-token 是内部临时令牌（generateTempToken，不含 source/source_id），
    // 官方 api.trae.cn 与 solo.trae.cn 均拒绝（401 code:1001），不可当作账号凭据注入。
    if (!d.source && !d.source_id) return null
    const uid = String(d.user_id || d.id || ('desktop-' + region))
    const hidden = await readHiddenMap()
    if (isHiddenEntry(hidden, 'trae', region, uid)) return null
    return { accessToken: tok, deviceId: '', userId: uid, accountName: `Trae 桌面端 (${uid.slice(-6)})`, fromDesktop: true }
  }

  async function traeRegion(region) {
    const file = join(HOME, `.trae-auth.${region}.json`)
    const data = await readJson(file)
    let creds = (data && Array.isArray(data.credentials)) ? data.credentials.map((c) => ({ ...c })) : []
    const desktopJwt = await readTraeDesktopJwt(region)
    if (desktopJwt) {
      const idx = creds.findIndex((c) => String(c.userId) === String(desktopJwt.userId))
      if (idx >= 0) {
        // 仅在原 token 已过期或缺失时用桌面端 JWT 替换，避免用旧桌面态覆盖有效凭据
        const oldExp = Number(creds[idx].expiresAtMs || 0)
        if (!creds[idx].accessToken || (oldExp > 0 && oldExp < Date.now())) {
          creds[idx] = { ...creds[idx], accessToken: desktopJwt.accessToken }
        } else {
          creds[idx] = { ...creds[idx], fallbackAccessToken: desktopJwt.accessToken }
        }
      } else {
        creds.push(desktopJwt)
      }
    }
    const ovList = await ovListFor('trae')
    creds = mergeTraeOverrides(creds, ovList, region)
    creds = await orderByActive('trae:' + region, creds, (c) => c.userId)
    const label = region === 'ai' ? '国际站' : '国内站'
    if (!creds.length) return { region, data: null, error: `未找到 Trae ${label}登录（先在该站登录 Trae）` }
    const host = TRAE_HOST[region]
    const accounts = []
    let firstCredits = null
    let firstCheckin = null
    let firstAccountName = ''
    let firstModels = []
    let lastErr = null
    for (let i = 0; i < creds.length; i++) {
      const c = creds[i]
      try {
        let tok = c.accessToken
        let credits
        try {
          credits = await traeUsage(host, tok, region)
        } catch (e1) {
          if (c.fallbackAccessToken && c.fallbackAccessToken !== tok) {
            tok = c.fallbackAccessToken
            credits = await traeUsage(host, tok, region)
          } else throw e1
        }
        const needInfo = c.fromManual || !c.accountName || /^(?:manual-|desktop-|\d{8,}$)/.test(String(c.accountName || ''))
        const userInfo = needInfo ? await traeUserInfo(host, tok, region).catch(() => null) : null
        const resolvedId = String((userInfo && userInfo.userId) || c.userId || ('manual-' + region + '-' + i))
        const resolvedName = cleanUserLabel(c.label) || (userInfo && userInfo.accountName) || cleanUserLabel(c.accountName) || resolvedId
        const existingIdx = accounts.findIndex((a) => String(a.id) === resolvedId)
        if (existingIdx >= 0 && !accounts[existingIdx].error) continue
        const checkin = region === 'cn' ? await traeCheckinStatus(host, tok, c.deviceId).catch(() => null) : null
        const entry = {
          id: resolvedId,
          accountName: resolvedName,
          region,
          active: accounts.length === 0,
          available: credits.available,
          generalAvailable: credits.generalAvailable,
          workAvailable: credits.workAvailable,
          checkedInToday: checkin ? checkin.checkedIn : undefined,
          ...(c.fromManual ? { fromManual: true, sourceSlot: c.sourceSlot || 'primary' } : {}),
        }
        if (existingIdx >= 0) accounts[existingIdx] = entry
        else accounts.push(entry)
        if (!firstCredits) {
          firstCredits = credits
          firstCheckin = checkin
          firstAccountName = resolvedName
          firstModels = await traeModels(region, tok).catch(() => [])
        }
      } catch (e) {
        lastErr = e
        const fallbackName = cleanUserLabel(c.label) || cleanUserLabel(c.accountName) || c.userId
        accounts.push({
          id: c.userId,
          accountName: fallbackName,
          region,
          active: accounts.length === 0,
          error: String(e.message || e),
          ...(c.fromManual ? { fromManual: true, sourceSlot: c.sourceSlot || 'primary' } : {}),
        })
      }
    }
    if (!firstCredits) {
      return { region, data: null, error: lastErr ? String(lastErr.message || lastErr) : `${label}读取失败` }
    }
    return {
      region,
      data: {
        status: 'signed-in',
        accountName: firstAccountName || creds[0].accountName || creds[0].userId,
        models: firstModels,
        credits: { generalAvailable: firstCredits.generalAvailable, workAvailable: firstCredits.workAvailable, available: firstCredits.available },
        accounts,
        checkin: firstCheckin,
      },
      error: null,
    }
  }

  async function traeLoad() {
    return applyProviderPrimary('trae', [await traeRegion('cn'), await traeRegion('ai')])
  }

  async function traeAction(action, payload = {}) {
    if (action === 'checkin' && !payload.region) {
      const both = []
      for (const rk of ['cn', 'ai']) {
        try {
          const part = await traeAction('checkin', { ...payload, region: rk })
          if (Array.isArray(part)) both.push(...part)
        } catch { /* 该区域未登录则跳过 */ }
      }
      if (!both.length) throw new Error('没有可签到的 Trae 账号')
      return both
    }
    const region = payload.region || 'cn'
    const data = await readJson(join(HOME, `.trae-auth.${region}.json`))
    let creds = (data && Array.isArray(data.credentials)) ? data.credentials.map((c) => ({ ...c })) : []
    const desktopJwt = await readTraeDesktopJwt(region)
    if (desktopJwt) {
      const idx = creds.findIndex((c) => String(c.userId) === String(desktopJwt.userId))
      if (idx >= 0) {
        // 仅在原 token 已过期或缺失时用桌面端 JWT 替换，避免覆盖有效凭据
        const oldExp = Number(creds[idx].expiresAtMs || 0)
        if (!creds[idx].accessToken || (oldExp > 0 && oldExp < Date.now())) {
          creds[idx] = { ...creds[idx], accessToken: desktopJwt.accessToken }
        } else {
          creds[idx] = { ...creds[idx], fallbackAccessToken: desktopJwt.accessToken }
        }
      } else {
        creds.push(desktopJwt)
      }
    }
    creds = mergeTraeOverrides(creds, await ovListFor('trae'), region)
    creds = await orderByActive('trae:' + region, creds, (c) => c.userId)
    const target = payload.accountId ? creds.filter((c) => String(c.userId) === String(payload.accountId) || (payload.sourceSlot && c.sourceSlot === payload.sourceSlot)) : creds
    if (!target.length) throw new Error('没有可签到的 Trae 账号')
    if (action === 'refresh-models') {
      const all = []
      const seen = new Set()
      for (const c of target) {
        const list = await traeModels(region, c.accessToken).catch(() => [])
        for (const m of list) { if (!seen.has(m.id)) { seen.add(m.id); all.push(m) } }
      }
      if (!all.length) throw new Error('Trae 模型列表为空')
      return { models: all }
    }
    if (action === 'test-model') {
      const want = String(payload.model || '').trim()
      const t0 = Date.now()
      const list = await traeModels(region, target[0].accessToken)
      const ms = Date.now() - t0
      const hit = !want || list.some((m) => m.id === want || m.name === want)
      return {
        ok: false, catalogOk: !!list.length && hit, inferenceVerified: false,
        ms,
        via: 'channel-catalog',
        message: hit ? `Trae 目录已读取，未执行对话（${ms}ms）` : `Trae 当前账号未列出模型 ${want}`,
      }
    }
    if (action !== 'checkin') throw new Error('unsupported action: ' + action)
    const host = TRAE_HOST[region]
    const origin = region === 'ai' ? 'https://www.trae.ai' : 'https://www.trae.cn'
    const localDevId = await readTraeLocalDeviceId()
    const results = []
    const useDistinct = payload.distinctDevice === true
    const noDelay = payload.noDelay === true
    const sleepMs = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve())
    const attemptClaim = async (tok, devId) => {
      const headers = traeUgHeaders(tok, origin, devId)
      let lastRes = null
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await sleepMs(noDelay ? 10 : attempt * 1500)
        lastRes = await httpJson(`${host}/trae/api/v2/ug/checkin_credits/claim`, { method: 'POST', headers, body: { req_source: 1 } })
        const cCode = lastRes.json && (lastRes.json.code ?? lastRes.json.result_code)
        if (cCode !== 9074) break
      }
      return lastRes
    }
    for (let i = 0; i < target.length; i++) {
      const c = target[i]
      if (i > 0 && !noDelay) await sleepMs(1200)
      try {
        const baseDev = c.deviceId || localDevId
        const devId = useDistinct ? deriveTraeCheckinDeviceId(baseDev, c.userId) : baseDev
        let r = await attemptClaim(c.accessToken, devId)
        let code = r.json && (r.json.code ?? r.json.result_code)
        if ((r.status === 401 || r.status === 403 || code === 4014 || code === 1001) && c.fallbackAccessToken && c.fallbackAccessToken !== c.accessToken) {
          r = await attemptClaim(c.fallbackAccessToken, devId)
          code = r.json && (r.json.code ?? r.json.result_code)
        }
        let state = 'failed'
        let message = ''
        let amount = 0
        if (r.status === 401 || r.status === 403 || code === 4014 || code === 1001) {
          state = 'failed'
          message = '登录已失效，请重新登录 Trae'
        } else if (code === 9095) {
          state = 'already'
          message = '今日已签到'
        } else if (code === 9074) {
          state = 'busy'
          message = '系统繁忙，请稍后再试'
        } else if (r.ok && (code === 0 || code == null)) {
          state = 'signed'
          amount = Number(r.json?.credits ?? r.json?.extra_credits ?? r.json?.reward_credits ?? r.json?.data?.credits ?? 0) || 0
          if (!amount && region === 'cn') {
            const st = await traeCheckinStatus(host, c.accessToken, devId).catch(() => null)
            amount = Number(st?.credits ?? 0) || 0
          }
          message = '签到成功'
        } else {
          state = 'failed'
          message = (r.json && r.json.message) || `HTTP ${r.status}`
        }
        let dispName = cleanUserLabel(c.label) || cleanUserLabel(c.accountName) || ''
        if (!dispName || c.fromManual || /^\d{8,}$/.test(dispName)) {
          const ui = await traeUserInfo(host, c.accessToken, region).catch(() => null)
          if (ui && ui.accountName) dispName = ui.accountName
        }
        results.push({ accountId: c.userId, label: dispName || c.userId, region: region === 'ai' ? 'global' : 'cn', state, claimed: state === 'signed', ...(amount ? { amount } : {}), message })
      } catch (e) {
        results.push({ accountId: c.userId, label: c.accountName || c.userId, region: region === 'ai' ? 'global' : 'cn', state: 'failed', error: String(e.message || e) })
      }
    }
    // 同名账号追加后 4 位 ID 区分（例如：荒川 (5403) / 荒川 (9635)）
    const labelCounts = new Map()
    for (const item of results) labelCounts.set(item.label, (labelCounts.get(item.label) || 0) + 1)
    for (const item of results) {
      if ((labelCounts.get(item.label) || 0) > 1 && item.accountId && String(item.accountId).length >= 4) {
        item.label = `${item.label} (${String(item.accountId).slice(-4)})`
      }
    }
    return results
  }

  // ---------------------------------------------------------
  // WorkBuddy（cn / global）—— 读 vault 明文 token，打官方 billing 接口
  // ---------------------------------------------------------
  function wbRegionOf(domain) {
    const d = String(domain || '').toLowerCase()
    if (d === 'workbuddy.ai' || d.endsWith('.workbuddy.ai') || d === 'codebuddy.ai' || d.endsWith('.codebuddy.ai')) return 'global'
    return 'cn'
  }
  function wbBillingBase(region, domain) {
    if (region === 'global') {
      return /codebuddy\.ai$/i.test(domain || '') ? 'https://www.codebuddy.ai' : 'https://www.workbuddy.ai'
    }
    return 'https://www.codebuddy.cn'
  }
  function wbHeaders(billingBase, at, uid, enterpriseId, domain) {
    const isGlobal = /workbuddy\.ai|codebuddy\.ai/i.test(String(billingBase || '')) || /workbuddy\.ai/i.test(String(domain || ''))
    const h = {
      Authorization: `Bearer ${at}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': isGlobal ? 'WorkBuddy/5.5.2 WorkBuddy AI/5.5.2 CLI/5.5.2' : 'WorkBuddy/5.8.3',
      'X-CodeBuddy-Request': '1',
      'X-Requested-With': 'XMLHttpRequest',
      'Accept-Language': 'zh-CN',
      Origin: billingBase,
      Referer: billingBase + '/',
    }
    if (uid) h['X-User-Id'] = uid
    if (enterpriseId) { h['X-Enterprise-Id'] = enterpriseId; h['X-Tenant-Id'] = enterpriseId }
    if (isGlobal) h['X-Domain'] = 'www.workbuddy.ai'
    else if (domain) h['X-Domain'] = domain
    if (isGlobal) { h['X-Product'] = 'SaaS'; h['X-Product-Code'] = 'workbuddy' }
    return h
  }

  async function wbCredits(billingBase, at, uid, enterpriseId, domain) {
    const now = Date.now()
    const body = {
      PageNumber: 1, PageSize: 100, ProductCode: 'p_tcaca', Status: [0, 3],
      PackageEndTimeRangeBegin: localDateTime(now),
      PackageEndTimeRangeEnd: localDateTime(now + 1000 * 60 * 60 * 24 * 365 * 100),
    }
    const r = await httpJson(`${billingBase}/v2/billing/meter/get-user-resource`, { method: 'POST', headers: wbHeaders(billingBase, at, uid, enterpriseId, domain), body })
    if (r.status === 401 || r.status === 403) throw new Error('登录已过期，请重新登录 WorkBuddy')
    if (!r.ok || !r.json) throw new Error(`WorkBuddy 积分接口失败（HTTP ${r.status}）`)
    if (r.json.code != null && r.json.code !== 0) throw new Error(r.json.message || `WorkBuddy 返回 code ${r.json.code}`)
    const accts = (r.json.data && r.json.data.Response && r.json.data.Response.Data && r.json.data.Response.Data.Accounts) || []
    const packages = []
    let total = 0, expiringSoon = 0
    const in72h = now + 3 * 24 * 3600 * 1000
    for (const a of accts) {
      const unit = a.CapacityUnit
      if (unit && !/^(credits?|credit)$/i.test(String(unit))) continue
      if (!unit && String(a.SubProductCode || '').includes('resource_points')) continue
      const remain = Number(a.CapacityRemain ?? a.CycleCapacityRemainPrecise ?? 0) || 0
      const size = Number(a.CapacitySize ?? a.CycleCapacitySizePrecise ?? 0) || 0
      const monthly = a.CapacityType === 4
      const expMs = a.ExpiredTime ? Date.parse(a.ExpiredTime) : (a.CycleEndTime ? Date.parse(a.CycleEndTime) : null)
      if (remain <= 0) continue
      if (expMs && expMs < now) continue
      total += remain
      if (expMs && expMs < in72h) expiringSoon += remain
      packages.push({ packageName: a.SubProductCode || (monthly ? '月度积分' : '积分'), remain, size, monthly, expiresAtMs: expMs || undefined })
    }
    packages.sort((a, b) => (a.expiresAtMs || Infinity) - (b.expiresAtMs || Infinity))
    return { total: fmtNum(total), expiringSoon: fmtNum(expiringSoon), packages: packages.slice(0, 6) }
  }

  async function wbCheckin(billingBase, at, uid, enterpriseId, domain) {
    const r = await httpJson(`${billingBase}/v2/billing/meter/checkin-activity-status`, { method: 'POST', headers: wbHeaders(billingBase, at, uid, enterpriseId, domain), body: {} })
    if (!r.ok || !r.json) return null
    const d = r.json.data || {}
    return { todayCheckedIn: !!(d.today_checked_in || d.todayCheckedIn), streakDays: d.streak_days ?? d.streakDays ?? null, dailyCredit: d.daily_credit ?? d.dailyCredit ?? null, active: d.active !== false }
  }

  async function wbModels(billingBase, at, uid, enterpriseId, domain) {
    const r = await httpJson(`${billingBase}/v3/config`, { headers: wbHeaders(billingBase, at, uid, enterpriseId, domain) })
    if (r.status === 401 || r.status === 403) throw new Error('登录已过期，请重新登录 WorkBuddy')
    if (!r.ok || !r.json) throw new Error(`WorkBuddy 模型接口失败（HTTP ${r.status}）`)
    const d = (r.json && r.json.data) || r.json || {}
    const used = new Set()
    for (const a of (d.agents || [])) for (const id of (a.models || [])) used.add(id)
    const out = []
    for (const m of (d.models || [])) {
      const id = m.id
      if (!id || m.disabled === true) continue
      if (/(^|[:/_-])auto([:/_-]|$)/.test(String(id))) continue
      if (used.size && !used.has(id)) continue
      const ctxWin = Number(m.maxInputTokens || (m.contextWindow && m.contextWindow.defaultLength) || m.contextWindow || m.maxAllowedSize) || 0
      out.push({
        id,
        name: m.name || id,
        ...(ctxWin > 0 ? { contextWindow: ctxWin } : {}),
        ...(m.maxOutputTokens ? { maxOutputTokens: Number(m.maxOutputTokens) } : {}),
        ...parseCreditRate(m.credits),
        ...(m.supportsImages && !m.disabledMultimodal ? { multimodal: true } : {}),
        ...(m.supportsReasoning || m.onlyReasoning || m.reasoning ? { reasoning: true } : {}),
        ...(m.supportsToolCall ? { toolCall: true } : {}),
        ...(m.vendor ? { vendor: m.vendor, group: m.vendor } : {}),
        ...(m.descriptionZh || m.descriptionEn ? { desc: m.descriptionZh || m.descriptionEn } : {}),
      })
    }
    return out
  }

  // 读取 WorkBuddy 桌面端写入的 ~/.workbuddy/auth/workbuddy-desktop.info：
  // 绝不直接覆盖已有 vault 凭据（桌面端登出后旧 token 可能已被吊销），而是挂成 fallbackToken 或新增条目
  async function mergeWorkbuddyDesktop(region, entries) {
    if (isIsolatedSandbox) return entries
    const info = await readJson(join(homedir(), '.workbuddy', 'auth', 'workbuddy-desktop.info'))
    if (!info || !info.auth || !info.auth.accessToken) return entries
    const domain = info.auth.domain || (info.account && info.account.domain) || ''
    if (wbRegionOf(domain) !== region) return entries
    const uid = (info.account && info.account.uid) || 'wb-desktop'
    const hidden = await readHiddenMap()
    if (isHiddenEntry(hidden, 'workbuddy', region, uid)) return entries
    const idx = entries.findIndex((e) => (e.v.account && e.v.account.uid) === uid || e.v.accountId === uid)
    if (idx >= 0) {
      if (entries[idx].v.auth.accessToken !== info.auth.accessToken) {
        entries[idx] = { ...entries[idx], fallbackAuth: info.auth }
      }
    } else {
      entries.push({
        f: 'workbuddy-desktop.info',
        v: {
          accountId: uid,
          auth: info.auth,
          account: info.account || { uid, nickname: 'WorkBuddy 桌面端' },
        },
      })
    }
    return entries
  }

  function mergeWorkbuddyOverrides(region, entries, ovList) {
    for (const ov of ovList) {
      if (!ov || !ov.token) continue
      const ovReg = ov.region ? (normRegPair(ov.region) === 'global' ? 'global' : 'cn') : ''
      if (ovReg && ovReg !== region) continue
      const tok = String(ov.token).trim()
      if (!tok) continue
      if (entries.some((e) => e.v?.auth?.accessToken === tok)) continue
      const slotTag = ov.slotId || ov.activeSlot || 'primary'
      const label = cleanUserLabel(ov.label) || jwtAccountName(tok) || 'WorkBuddy 账号'
      const uid = ov.userId || ('manual-workbuddy-' + region + '-' + slotTag)
      entries.push({
        f: 'manual-workbuddy-' + slotTag,
        region,
        fromManual: true,
        sourceSlot: slotTag,
        v: {
          accountId: uid,
          auth: { accessToken: tok, domain: region === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn' },
          account: { uid, nickname: label },
        },
      })
    }
    return entries
  }

  async function wbRegionLoad(region) {
    const dir = join(HOME, 'workbuddy-vault', region)
    let files = []
    try { files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')) } catch { files = [] }
    const entries = []
    for (const f of files) {
      const v = await readJson(join(dir, f))
      if (v && v.auth && v.auth.accessToken) entries.push({ f, v })
    }
    await mergeWorkbuddyDesktop(region, entries)
    mergeWorkbuddyOverrides(region, entries, await ovListFor('workbuddy'))
    if (!entries.length) return { region, data: null, error: region === 'cn' ? '未找到 WorkBuddy 国内站登录' : '未找到 WorkBuddy 国际站登录' }
    const accounts = []
    let firstCredits = null, firstCheckin = null, firstAccount = null, firstModels = [], lastErr = null
    const idOf = (e) => e.v.accountId || (e.v.account && e.v.account.uid) || e.f
    const ordered = await orderByActive('workbuddy:' + region, entries, idOf)
    for (let i = 0; i < ordered.length; i++) {
      const { f, v, fallbackAuth, fromManual, sourceSlot } = ordered[i]
      const domain = v.auth.domain || (v.account && v.account.domain) || ''
      const billingBase = wbBillingBase(region, domain)
      const uid = v.account && v.account.uid
      const acctId = idOf({ f, v })
      const nick = (v.account && (v.account.nickname || v.account.displayName)) || uid || f
      const ent = v.account && v.account.enterpriseId
      try {
        let activeAt = v.auth.accessToken
        let credits
        try {
          credits = await wbCredits(billingBase, activeAt, uid, ent, domain)
        } catch (e1) {
          if (fallbackAuth && fallbackAuth.accessToken && fallbackAuth.accessToken !== activeAt) {
            activeAt = fallbackAuth.accessToken
            credits = await wbCredits(billingBase, activeAt, uid, ent, domain)
          } else throw e1
        }
        const checkin = await wbCheckin(billingBase, activeAt, uid, ent, domain).catch(() => null)
        accounts.push({ id: acctId, accountName: nick, region, active: i === 0, total: credits.total, ...(fromManual ? { fromManual: true, sourceSlot: sourceSlot || 'primary' } : {}) })
        if (!firstCredits) {
          firstCredits = credits; firstCheckin = checkin; firstAccount = nick
          firstModels = await wbModels(billingBase, activeAt, uid, ent, domain).catch(() => [])
        }
      } catch (e) {
        lastErr = e
        accounts.push({ id: acctId, accountName: nick, region, active: i === 0, error: String(e.message || e), ...(fromManual ? { fromManual: true, sourceSlot: sourceSlot || 'primary' } : {}) })
      }
    }
    if (!firstCredits) return { region, data: null, error: lastErr ? String(lastErr.message || lastErr) : '读取失败' }
    return {
      region,
      data: {
        status: 'signed-in',
        accountName: firstAccount,
        models: firstModels,
        credits: firstCredits,
        checkin: firstCheckin,
        accounts,
      },
      error: null,
    }
  }

  async function workbuddyLoad() {
    return applyProviderPrimary('workbuddy', [await wbRegionLoad('cn'), await wbRegionLoad('global')])
  }

  async function wbGrowthGet(base, path, headers) {
    let r = await httpJson(`${base}/v2${path}`, { headers })
    if (r.status === 404) r = await httpJson(`${base}${path}`, { headers })
    return r
  }

  async function wbGrowthPost(base, path, headers, body) {
    let r = await httpJson(`${base}/v2${path}`, { method: 'POST', headers, body })
    if (r.status === 404) r = await httpJson(`${base}${path}`, { method: 'POST', headers, body })
    return r
  }

  async function wbLoadRegionEntries(region) {
    const dir = join(HOME, 'workbuddy-vault', region)
    let files = []
    try { files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')) } catch { files = [] }
    const entries = []
    for (const f of files) {
      const v = await readJson(join(dir, f))
      if (v && v.auth && v.auth.accessToken) entries.push({ f, v, region })
    }
    await mergeWorkbuddyDesktop(region, entries)
    for (const e of entries) { if (!e.region) e.region = region }
    mergeWorkbuddyOverrides(region, entries, await ovListFor('workbuddy'))
    return entries
  }

  function wbIsDesktopReadOnly(entry) {
    const v = entry && entry.v
    return !!(entry?.f === 'workbuddy-desktop.info' || v?.owner === 'desktop' || v?.source === 'desktop')
  }

  function wbParseStreak(json) {
    const d = (json && json.data) || {}
    const st = d.streak || {}
    const rs = d.redemption_status || {}
    const rawTiers = Array.isArray(rs.tiers) && rs.tiers.length
      ? rs.tiers
      : [{ tier: '7d', days: 7 }, { tier: '14d', days: 14 }, { tier: '28d', days: 28 }]
    const tiers = rawTiers.map((t) => {
      const tier = String(t.tier || '')
      return {
        tier,
        days: Number(t.days) || 0,
        status: String(rs['tier_' + tier + '_status'] || t.status || 'locked'),
        credit: Number(t.credit) || 0,
        energy: Number(t.energy) || 0,
        cards: Number(t.cards) || 0,
        chances: Number(t.chances) || 0,
      }
    }).filter((t) => t.tier)
    return {
      streakDays: Number(st.days ?? 0) || 0,
      monthTotalDays: Number(st.month_total_days ?? 0) || 0,
      nextTier: String(st.next_tier || ''),
      nextTierRemaining: Number(st.next_tier_remaining ?? 0) || 0,
      tiers,
    }
  }

  function wbParseTodayHeatmap(json, today = localDateYMD()) {
    const cells = (json && json.data && Array.isArray(json.data.cells)) ? json.data.cells : []
    const hit = cells.find((c) => c && String(c.date) === today) || null
    const score = hit ? (Number(hit.score) || 0) : 0
    return { todayDate: today, todayScore: score, todayActive: score > 0 }
  }

  function wbPickCheapestModel(models) {
    const list = (Array.isArray(models) ? models : []).filter((m) => m && m.id)
    if (!list.length) return ''
    const isFree = (m) => {
      const disp = String(m.creditDisplay || '').trim()
      if (/^0(?:\.0+)?x?$|免费|free/i.test(disp)) return true
      return m.creditMultiplier === 0
    }
    const freeHit = list.find(isFree)
    if (freeHit) return String(freeHit.id)
    const rated = list
      .filter((m) => typeof m.creditMultiplier === 'number' && Number.isFinite(m.creditMultiplier) && m.creditMultiplier > 0)
      .sort((a, b) => a.creditMultiplier - b.creditMultiplier)
    if (rated.length) return String(rated[0].id)
    const lightHit = list.find((m) => /flash|mini|lite|nano/i.test(String(m.id)))
    return String((lightHit || list[0]).id)
  }

  async function wbSendMinimalChat(base, headers, modelId) {
    const reqHeaders = {
      ...headers,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, application/json',
    }
    const body = JSON.stringify({
      model: modelId,
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 16,
      stream: true,
    })
    try {
      const r = await fetch(`${base}/v2/chat/completions`, {
        method: 'POST',
        headers: reqHeaders,
        body,
        signal: AbortSignal.timeout(25000),
      })
      const text = await r.text()
      if (!r.ok) {
        let errMsg = `HTTP ${r.status}`
        let code = null
        try {
          const j = JSON.parse(text)
          code = j?.code != null ? Number(j.code) : null
          errMsg = String(j?.error?.message || j?.msg || j?.message || errMsg)
        } catch {
          const snip = text.replace(/\s+/g, ' ').trim().slice(0, 140)
          if (snip) errMsg = `${errMsg}: ${snip}`
        }
        const channelBlocked = code === 11128 || /request illegal|channel verification|not sent from an official client/i.test(text)
        return { ok: false, status: r.status, model: modelId, error: errMsg, channelBlocked }
      }
      // 部分上游返回 HTTP 200 但流内带 error JSON
      if (/"error"\s*:/.test(text) && !/data:\s*\{/.test(text)) {
        return { ok: false, status: r.status, model: modelId, error: text.replace(/\s+/g, ' ').trim().slice(0, 140) }
      }
      return { ok: true, status: r.status, model: modelId, error: '' }
    } catch (e) {
      return { ok: false, status: 0, model: modelId, error: String(e?.message || e) }
    }
  }

  async function wbGrowthAction(action, payload = {}) {
    const regions = payload.region
      ? [(String(payload.region) === 'global' || String(payload.region) === 'intl' || String(payload.region) === 'ai') ? 'global' : 'cn']
      : ['cn', 'global']
    const allEntries = []
    for (const reg of regions) {
      const list = await wbLoadRegionEntries(reg)
      const ordered = await orderByActive('workbuddy:' + reg, list, (e) => e.v.accountId || (e.v.account && e.v.account.uid) || e.f)
      for (const e of ordered) allEntries.push(e)
    }
    const today = localDateYMD()
    const out = []
    for (const entry of allEntries) {
      const { f, v, region } = entry
      const uid = v.account && v.account.uid
      const acctKey = v.accountId || uid || f
      if (payload.accountId && String(payload.accountId) !== String(acctKey) && String(payload.accountId) !== String(uid || '')) continue
      const acctLabel = (v.account && (v.account.nickname || v.account.displayName)) || acctKey
      const domain = v.auth.domain || ''
      const base = wbBillingBase(region, domain)
      const ent = v.account && v.account.enterpriseId
      const headers = wbHeaders(base, v.auth.accessToken, uid, ent, domain)
      const ro = wbIsDesktopReadOnly(entry)
      try {
        if (action === 'growth-status') {
          const [stR, hmR] = await Promise.all([
            wbGrowthGet(base, '/activity/growth/streak', headers).catch(() => ({ ok: false, status: 0, json: null })),
            wbGrowthGet(base, '/activity/growth/heatmap', headers).catch(() => ({ ok: false, status: 0, json: null })),
          ])
          if (!stR.ok && !hmR.ok) {
            out.push({ accountId: acctKey, label: acctLabel, region, readOnly: ro, state: 'failed', error: `HTTP ${stR.status || hmR.status || '网络错误'}`, message: '成长状态查询失败' })
            continue
          }
          const streak = stR.ok ? wbParseStreak(stR.json) : { streakDays: 0, monthTotalDays: 0, nextTier: '', nextTierRemaining: 0, tiers: [] }
          const heat = hmR.ok ? wbParseTodayHeatmap(hmR.json, today) : { todayDate: today, todayScore: 0, todayActive: false }
          out.push({ accountId: acctKey, label: acctLabel, region, readOnly: ro, state: 'ok', ...streak, ...heat })
          continue
        }
        if (action === 'growth-redeem') {
          if (ro) {
            out.push({ accountId: acctKey, label: acctLabel, region, state: 'skipped', credit: 0, energy: 0, redeemedTiers: [], message: '桌面只读凭据已跳过' })
            continue
          }
          const stR = await wbGrowthGet(base, '/activity/growth/streak', headers)
          if (!stR.ok || !stR.json) {
            out.push({ accountId: acctKey, label: acctLabel, region, state: 'failed', credit: 0, energy: 0, redeemedTiers: [], message: `查询连签失败（HTTP ${stR.status}）` })
            continue
          }
          const streak = wbParseStreak(stR.json)
          const avail = streak.tiers.filter((t) => t.status === 'available')
          if (!avail.length) {
            out.push({ accountId: acctKey, label: acctLabel, region, state: 'already', streakDays: streak.streakDays, credit: 0, energy: 0, redeemedTiers: [], message: `暂无可兑换档位（已连签 ${streak.streakDays} 天）` })
            continue
          }
          let credit = 0, energy = 0
          const redeemedTiers = []
          const errs = []
          for (const t of avail) {
            const rr = await wbGrowthPost(base, '/activity/growth/redeem', headers, { tier: t.tier, client_token: randomUUID() })
            const rj = rr.json || {}
            if (rr.ok && (rj.code == null || Number(rj.code) === 0)) {
              const rd = rj.data || rj
              credit += Number(rd.credit_granted ?? rd.credit ?? t.credit ?? 0) || 0
              energy += Number(rd.energy_granted ?? rd.energy ?? t.energy ?? 0) || 0
              redeemedTiers.push(t.tier)
            } else {
              errs.push(`${t.tier}: ${rj.msg || rj.message || ('HTTP ' + rr.status)}`)
            }
          }
          out.push({
            accountId: acctKey,
            label: acctLabel,
            region,
            state: redeemedTiers.length ? 'redeemed' : 'failed',
            streakDays: streak.streakDays,
            credit,
            energy,
            redeemedTiers,
            message: redeemedTiers.length
              ? `已兑换 ${redeemedTiers.join('、')}${credit ? '（+' + credit + ' 积分）' : ''}`
              : (errs.join('；') || '兑换失败'),
          })
          continue
        }
        if (action === 'growth-activity') {
          const hm1 = await wbGrowthGet(base, '/activity/growth/heatmap', headers).catch(() => ({ ok: false, status: 0, json: null }))
          const pre = hm1.ok ? wbParseTodayHeatmap(hm1.json, today) : { todayDate: today, todayScore: 0, todayActive: false }
          if (pre.todayActive) {
            out.push({ accountId: acctKey, label: acctLabel, region, state: 'already', score: pre.todayScore, message: '今日活跃已点亮' })
            continue
          }
          if (ro) {
            out.push({ accountId: acctKey, label: acctLabel, region, state: 'skipped', score: 0, message: '桌面只读凭据已跳过' })
            continue
          }
          await wbGrowthPost(base, '/report', headers, { event: 'chat_request_send', timestamp: Date.now() }).catch(() => {})
          const hm2 = await wbGrowthGet(base, '/activity/growth/heatmap', headers).catch(() => ({ ok: false, status: 0, json: null }))
          const post1 = hm2.ok ? wbParseTodayHeatmap(hm2.json, today) : { todayDate: today, todayScore: 0, todayActive: false }
          if (post1.todayActive) {
            out.push({ accountId: acctKey, label: acctLabel, region, state: 'done', score: post1.todayScore, via: 'report', message: '已点亮今日活跃' })
            continue
          }
          // /report 单独上报通常不会被服务端计入热力图：回退发送 1 条最便宜/免费模型的极短对话并回查
          const models = await wbModels(base, v.auth.accessToken, uid, ent, domain).catch(() => [])
          const modelId = wbPickCheapestModel(models)
          if (!modelId) {
            out.push({ accountId: acctKey, label: acctLabel, region, state: 'pending_acp', score: 0, message: '未获取到可用模型，需在 WorkBuddy 控制台/桌面端完成一次对话' })
            continue
          }
          const chatRes = await wbSendMinimalChat(base, headers, modelId)
          if (!chatRes.ok) {
            if (chatRes.channelBlocked) {
              out.push({
                accountId: acctKey,
                label: acctLabel,
                region,
                state: 'pending_acp',
                score: 0,
                model: modelId,
                via: 'chat',
                message: `上游要求官方客户端渠道校验，无法通过插件直发对话点亮（需在 WorkBuddy 桌面端完成一次对话）`,
              })
              continue
            }
            out.push({
              accountId: acctKey,
              label: acctLabel,
              region,
              state: 'failed',
              score: 0,
              model: modelId,
              via: 'chat',
              error: chatRes.error,
              message: `极短对话失败（${modelId}）：${chatRes.error}`,
            })
            continue
          }
          // 等待服务端异步落库后回查热力图（最多查 2 次）
          const waitMs = payload._skipWait ? 0 : 1800
          let post2 = { todayDate: today, todayScore: 0, todayActive: false }
          for (let attempt = 0; attempt < 2; attempt += 1) {
            if (waitMs > 0) await new Promise((r) => setTimeout(r, attempt === 0 ? waitMs : 2500))
            const hm3 = await wbGrowthGet(base, '/activity/growth/heatmap', headers).catch(() => ({ ok: false, status: 0, json: null }))
            post2 = hm3.ok ? wbParseTodayHeatmap(hm3.json, today) : post2
            if (post2.todayActive) break
          }
          if (post2.todayActive) {
            out.push({
              accountId: acctKey,
              label: acctLabel,
              region,
              state: 'done',
              score: post2.todayScore,
              model: modelId,
              via: 'chat',
              message: `已通过极短对话点亮今日活跃（${modelId}）`,
            })
          } else {
            out.push({
              accountId: acctKey,
              label: acctLabel,
              region,
              state: 'pending_acp',
              score: 0,
              model: modelId,
              via: 'chat',
              message: `已发送极短对话（${modelId}），但热力图暂未更新（可能异步延迟或仅计桌面端对话）`,
            })
          }
          continue
        }
      } catch (e) {
        out.push({ accountId: acctKey, label: acctLabel, region, state: 'failed', error: String(e?.message || e), message: String(e?.message || e) })
      }
    }
    return out
  }

  async function workbuddyAction(action, payload = {}) {
    if (action === 'growth-status' || action === 'growth-redeem' || action === 'growth-activity') {
      return wbGrowthAction(action, payload)
    }
    if (action === 'checkin' && !payload.region) {
      const both = []
      for (const rk of ['cn', 'global']) {
        const part = await workbuddyAction('checkin', { ...payload, region: rk })
        if (Array.isArray(part)) both.push(...part)
      }
      return both
    }
    const rawRegion = String(payload.region || 'cn')
    const region = (rawRegion === 'global' || rawRegion === 'intl' || rawRegion === 'ai') ? 'global' : 'cn'
    const entries = await wbLoadRegionEntries(region)
    const idOf = (e) => e.v.accountId || (e.v.account && e.v.account.uid) || e.f
    const ordered = await orderByActive('workbuddy:' + region, entries, idOf)
    const out = []
    for (const { f, v } of ordered) {
      const domain = v.auth.domain || ''
      const base = wbBillingBase(region, domain)
      const uid = v.account && v.account.uid
      const ent = v.account && v.account.enterpriseId
      if (action === 'refresh-models') {
        try {
          const list = await wbModels(base, v.auth.accessToken, uid, ent, domain)
          const seen = new Set(out.map((m) => m.id))
          for (const m of list) if (!seen.has(m.id)) { seen.add(m.id); out.push(m) }
        } catch (e) { /* try next account */ }
        continue
      }
      if (action === 'test-model') {
        const want = String(payload.model || '').trim()
        const t0 = Date.now()
        const list = await wbModels(base, v.auth.accessToken, uid, ent, domain)
        const ms = Date.now() - t0
        const hit = !want || list.some((m) => m.id === want || m.name === want)
        return {
          ok: hit,
          ms,
          via: 'channel-catalog',
          message: hit ? `WorkBuddy 上游接口连通，模型在线（${ms}ms）` : `WorkBuddy 上游接口连通，但当前账号未列出模型 ${want}`,
        }
      }
      if (action !== 'checkin') throw new Error('unsupported action: ' + action)
      const acctKey = v.accountId || uid || f
      if (payload.accountId && String(payload.accountId) !== String(acctKey) && String(payload.accountId) !== String(uid || '')) continue
      const acctLabel = (v.account && (v.account.nickname || v.account.displayName)) || acctKey
      try {
        const r = await httpJson(`${base}/v2/billing/meter/daily-checkin`, { method: 'POST', headers: wbHeaders(base, v.auth.accessToken, uid, ent, domain), body: '{}' })
        const j = r.json || {}
        const code = Number(j.code)
        const msg = String(j.msg || j.message || (j.data && j.data.message) || '')
        const isAlready = code === 10001 || code === 1001 || /已签到|already checked|already/i.test(msg)
        const isNone = code === 1002 || code === 1003
        const ok = !isAlready && !isNone && r.ok && (j.code == null ? true : (Number.isFinite(code) && code === 0))
        const state = ok ? 'signed' : isAlready ? 'already' : isNone ? 'none' : 'failed'
        const finalMsg = msg || (ok ? '' : `HTTP ${r.status}`)
        out.push({
          accountId: acctKey,
          label: acctLabel,
          region,
          state,
          ...(finalMsg ? { message: finalMsg } : {}),
          ...(state === 'failed' ? { error: finalMsg || '签到失败' } : {}),
          ...(ok && typeof j.data?.credit === 'number' ? { credit: j.data.credit } : {}),
        })
      } catch (e) {
        out.push({ accountId: acctKey, label: acctLabel, region, state: 'failed', error: String(e.message || e) })
      }
    }
    if (action === 'refresh-models') {
      if (!out.length) throw new Error('WorkBuddy 模型列表为空')
      return { models: out }
    }
    return out
  }

  // ---------------------------------------------------------
  // CodeArts 码道 —— 读 .codearts-accounts.json，SDK-HMAC 签名打 snap-access
  // ---------------------------------------------------------
  const SNAP_HOST = 'https://snap-access.cn-north-4.myhuaweicloud.com'
  const STS_HOST = 'https://sts.cn-north-4.myhuaweicloud.com'
  const CA_CLIENT_ID = 'codearts-agent'
  const CA_PLUGIN = 'snap_AIIDE'
  const CA_PLUGIN_VER = '5.2.0'

  const caRefreshInflight = new Map()

  async function persistCodeartsRefresh(file, userId, rotated) {
    if (!file || !userId || !rotated) return
    try {
      await withFileLock(HOME, async () => {
        const cur = await readJson(file)
        if (!cur || !cur.accounts || typeof cur.accounts !== 'object') return
        const entry = Object.entries(cur.accounts).find(([k, v]) => k === userId || (v && String(v.userId) === String(userId)))
        if (!entry) return
        const [key, prev] = entry
        cur.accounts[key] = {
          ...prev,
          token: rotated.token || prev.token,
          accessKeyId: rotated.accessKeyId || prev.accessKeyId,
          secretAccessKey: rotated.secretAccessKey || prev.secretAccessKey,
          refreshToken: rotated.refreshToken || prev.refreshToken,
          expiration: rotated.expiration || prev.expiration,
          storedAt: new Date().toISOString(),
        }
        await writeJsonAtomic(file, cur, { keepBak: false })
      })
    } catch { /* 写回失败不影响本次返回 */ }
  }

  async function caRefresh(acc, { persistFile = '' } = {}) {
    // 华为云 STS refresh_token 为单次轮换令牌（STS5.1806），需 single-flight 防并发重复消费并原子写回新令牌
    const dpop = acc.dpopPrivateKey || acc.dpopKey
    if (!dpop || !acc.refreshToken) throw new Error('缺少 refresh_token/DPoP 私钥，无法续期，请重新登录码道')
    const key = String(acc.userId || acc.accessKeyId || '')
    if (key && caRefreshInflight.has(key)) return caRefreshInflight.get(key)
    const work = (async () => {
      const htu = `${STS_HOST}/v1/oauth2/tokens`
      const proof = dpopProof(dpop, htu)
      const form = new URLSearchParams({ client_id: acc.clientId || CA_CLIENT_ID, grant_type: 'refresh_token', refresh_token: acc.refreshToken }).toString()
      const r = await httpJson(htu, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', DPoP: proof, 'plugin-name': CA_PLUGIN, 'plugin-version': CA_PLUGIN_VER },
        body: form,
      })
      if (!r.ok || !r.json) {
        const code = r.json && r.json.error_code
        const msg = r.json && r.json.error_msg
        if (code === 'STS5.1806' || /refresh token has been used|invalid refresh token/i.test(String(msg || ''))) {
          throw new Error('码道 refresh_token 已使用或失效（STS5.1806），请重新登录码道或填入永久 AK/SK')
        }
        throw new Error(`码道续期失败（HTTP ${r.status}${code ? ' ' + code : ''}）`)
      }
      const c = r.json.credentials || {}
      const rotated = {
        token: c.security_token,
        accessKeyId: c.access_key_id,
        secretAccessKey: c.secret_access_key,
        refreshToken: r.json.refresh_token || acc.refreshToken,
        expiration: c.expiration,
        dpopPrivateKey: dpop,
      }
      if (persistFile && !acc.fromManual) {
        await persistCodeartsRefresh(persistFile, acc.userId, rotated)
      }
      return rotated
    })()
    if (key) caRefreshInflight.set(key, work)
    try { return await work } finally { if (key) caRefreshInflight.delete(key) }
  }

  async function codeartsCredits(acc) {
    const url = `${SNAP_HOST}/snap-manager/v1/statistics/plugin`
    const sig = huaweiSign({ method: 'GET', url, body: '', ak: acc.accessKeyId, sk: acc.secretAccessKey, securityToken: acc.token || undefined, extra: {} })
    const r = await httpJson(url, { method: 'GET', headers: { ...sig.headers, ...( acc.token ? { 'x-auth-token': acc.token } : {} ), accept: 'application/json' } })
    if (r.status === 401 || r.status === 403) {
      const e = new Error('码道凭证已过期'); e.needRefresh = true; throw e
    }
    if (!r.ok || !r.json) throw new Error(`码道积分接口失败（HTTP ${r.status}）`)
    const j = r.json
    const metrics = j.metrics || []
    const pick = (name) => metrics.find((m) => m.name === name)
    const toStruct = (m) => {
      if (!m) return null
      const total = num(m.package_credit_amount)
      const used = num(m.package_credit_used)
      const remain = num(m.package_credit_remain)
      const expiring = num(m.package_credit_expiring_amount)
      if (total === -1 || used === -1) return null // -1 表示不适用
      return { total, used, remain, expiring }
    }
    const main = toStruct(pick('usageTotalPackageCredit'))
    const pkg = j.package || {}
    return {
      planName: pkg.package_name_cn || pkg.package_name_en || '套餐',
      planStatus: ({ normal: 'active', closed: 'expired', freeze: 'frozen' })[pkg.status] || pkg.status || null,
      total: main,
      bonus: toStruct(pick('usageBonusPackageCredit') || metrics.find((m) => /bonus/i.test(m.name))),
      basic: toStruct(metrics.find((m) => /basic/i.test(m.name))),
      onDemand: toStruct(metrics.find((m) => /ondemand|on_demand/i.test(m.name))),
      periodStart: j.start_date || null,
      periodEnd: j.end_date || null,
      fetchedAt: Date.now(),
    }
  }
  function num(x) { const n = Number(x); return isFinite(n) ? n : 0 }

  function mergeCodeartsOverrides(accts, ovList) {
    const out = accts.map((a) => ({ ...a }))
    for (const ov of ovList) {
      if (!ov || !ov.accessKeyId || !ov.secretAccessKey) continue
      const ak = String(ov.accessKeyId).trim()
      if (!ak || out.some((a) => a.accessKeyId === ak)) continue
      const slotTag = ov.slotId || ov.activeSlot || 'primary'
      const label = cleanUserLabel(ov.userName || ov.label) || '码道账号'
      out.push({
        accessKeyId: ak,
        secretAccessKey: ov.secretAccessKey,
        token: ov.token,
        userId: ov.userId || ('manual-codearts-' + slotTag),
        userName: label,
        label: cleanUserLabel(ov.label) || '手动 AK/SK',
        fromManual: true,
        sourceSlot: slotTag,
      })
    }
    return out
  }

  async function codeartsLoad() {
    const file = join(HOME, '.codearts-accounts.json')
    const data = await readJson(file)
    let accts = data && data.accounts ? Object.values(data.accounts) : []
    const ovList = await ovListFor('codearts')
    accts = mergeCodeartsOverrides(accts, ovList)
    accts = await orderByActive('codearts', accts, (a) => a.userId)
    if (!accts.length) return { status: 'signed-out', accounts: [], models: [], credits: null }
    const outAccounts = []
    let credits = null
    let models = []
    for (let i = 0; i < accts.length; i++) {
      const a = accts[i]
      let acc = a
      let acctCredits = null
      let acctErr = ''
      // 仅在已过期时才提前消耗单次轮换 refresh_token；若旧凭据仍能读取积分，清除误报红错
      const isExpired = !!(a.expiration && Date.parse(a.expiration) <= Date.now())
      if (isExpired && a.refreshToken) {
        try { acc = { ...a, ...(await caRefresh(a, { persistFile: file })) } } catch (e) { acctErr = String(e.message || e) }
      }
      try {
        acctCredits = await codeartsCredits(acc)
        acctErr = ''
      } catch (e) {
        if (e.needRefresh && a.refreshToken) {
          try {
            const fresh = { ...a, ...(await caRefresh(a, { persistFile: file })) }
            acc = fresh
            acctCredits = await codeartsCredits(fresh)
            acctErr = ''
          } catch (e2) { acctErr = String(e2.message || e2) }
        } else acctErr = String(e.message || e)
      }
      if (!credits && acctCredits) credits = acctCredits
      if (!models.length) {
        try { models = await codeartsModels(acc) } catch { /* models optional */ }
      }
      outAccounts.push({
        id: a.userId,
        userName: a.userName || a.userId,
        accountName: a.userName || a.label || a.userId,
        label: a.label || '',
        region: 'cn',
        active: i === 0,
        primaryActive: i === 0,
        expiration: acc.expiration,
        ...(a.fromManual ? { fromManual: true, sourceSlot: a.sourceSlot || 'primary' } : {}),
        ...(acctCredits && acctCredits.total ? { total: acctCredits.total.remain } : {}),
        ...(acctErr ? { error: acctErr } : {}),
      })
    }
    await applySingleRegionSelection('codearts', outAccounts, 'cn')
    const hasManual = accts.some((a) => a.fromManual)
    const hasLocal = accts.some((a) => !a.fromManual)
    return { status: 'signed-in', source: hasManual ? (hasLocal ? 'mixed' : 'manual') : 'local', accounts: outAccounts, models, credits }
  }

  async function codeartsModels(acc) {
    const url = `${SNAP_HOST}/v1/model/builtin`
    const sig = huaweiSign({ method: 'GET', url, body: '', ak: acc.accessKeyId, sk: acc.secretAccessKey, securityToken: acc.token || undefined, extra: { 'agent-type': 'PromptCenter' } })
    const r = await httpJson(url, { method: 'GET', headers: { ...sig.headers, ...( acc.token ? { 'x-auth-token': acc.token } : {} ), 'Agent-Type': 'PromptCenter', accept: 'application/json' } })
    if (!r.ok || !r.json) throw new Error(`码道模型接口失败（HTTP ${r.status}）`)
    const list = r.json.builtinModels || r.json.models || []
    return list.map((m) => {
      const ctx = Number(m.context_window || m.contextWindow) || 0
      const maxOut = Number(m.max_tokens || m.maxOutputTokens) || 0
      const rateRaw = Array.isArray(m.credit) && m.credit[0]
        ? (m.credit[0].ratio_display || m.credit[0].ratio)
        : (m.ratio_display || m.ratio)
      return {
        id: m.model_id,
        name: m.model_name || m.model_id,
        ...(ctx > 0 ? { contextWindow: ctx } : {}),
        ...(maxOut > 0 ? { maxOutputTokens: maxOut } : {}),
        ...parseCreditRate(rateRaw),
        multimodal: !!m.supports_images,
        reasoning: !!(
          m.supports_reasoning || m.reasoning || m.supports_thinking || m.thinking || m.support_thinking || m.support_reasoning ||
          /(?:推理|思考|reason|think)/i.test(String(m.model_desc || '')) ||
          /^(?:glm-5|deepseek-v[34]|deepseek-r|kimi-k[23]|openpangu|qwen[34]|qwq|minimax-m|seed-|o[134]\b|gpt-[56]|claude-(?:3\.7|4)|gemini-(?:2\.5|3))/i.test(String(m.model_id || m.model_name || ''))
        ),
        textCap: m.model_category === '文本生成' || !m.model_category,
        fastMode: m.model_mode === 'fastmode',
        ...(m.model_category ? { group: m.model_category } : {}),
        ...(m.model_desc ? { desc: m.model_desc } : {}),
        enabled: m.enable !== false,
      }
    })
  }

  async function codeartsAction(action, payload = {}) {
    const caFile = join(HOME, '.codearts-accounts.json')
    const data = await readJson(caFile)
    let accts = data && data.accounts ? Object.values(data.accounts) : []
    accts = mergeCodeartsOverrides(accts, await ovListFor('codearts'))
    accts = await orderByActive('codearts', accts, (a) => a.userId)
    if (!accts.length) throw new Error('没有可用的码道账号')
    const target = payload.accountId ? accts.filter((x) => String(x.userId) === String(payload.accountId)) : accts
    if (!target.length) throw new Error('未找到指定的码道账号')
    const a = target[0]
    let acc = a
    if (a.expiration && Date.parse(a.expiration) <= Date.now() && a.refreshToken) {
      try { acc = { ...a, ...(await caRefresh(a, { persistFile: caFile })) } } catch { /* 仍用现有凭据尝试一次 */ }
    }

    if (action === 'refresh-models') {
      // 只做一次轻量的 builtin 模型探测，验证凭证可用并返回模型名
      return { models: await codeartsModels(acc) }
    }
    if (action === 'test-model') {
      const want = String(payload.model || '').trim()
      const t0 = Date.now()
      const list = await codeartsModels(acc)
      const ms = Date.now() - t0
      const hit = !want ? list[0] : list.find((m) => m.id === want || m.name === want)
      const ok = !!(hit && hit.enabled !== false)
      return {
        ok,
        ms,
        via: 'channel-catalog',
        message: ok
          ? `码道签名鉴权通过，模型可用（${ms}ms）`
          : (hit ? `模型 ${want} 当前未启用` : `码道接口连通，但未返回模型 ${want}`),
      }
    }

    if (action === 'claim' || action === 'checkin') {
      // 每日签到领积分：遍历目标账号，逐账号查 delivery 再 claim USER_LOGIN/CREDIT
      const results = []
      for (const raw of target) {
        const label = raw.userName || raw.label || raw.userId || '—'
        try {
          let acc2 = raw
          if (raw.expiration && Date.parse(raw.expiration) <= Date.now() && raw.refreshToken) {
            try { acc2 = { ...raw, ...(await caRefresh(raw, { persistFile: caFile })) } } catch { /* 仍用现有凭据尝试 */ }
          }
          const durl = `${SNAP_HOST}/v1/ops/delivery?channel=IDE`
          const dsig = huaweiSign({ method: 'GET', url: durl, body: '', ak: acc2.accessKeyId, sk: acc2.secretAccessKey, securityToken: acc2.token || undefined, extra: {} })
          const dr = await httpJson(durl, { method: 'GET', headers: { ...dsig.headers, ...( acc2.token ? { 'x-auth-token': acc2.token } : {} ), 'Agent-Type': 'PromptCenter', accept: 'application/json' } })
          if (!dr.ok || !dr.json) throw new Error(`码道福利接口失败（HTTP ${dr.status}）`)
          const items = (dr.json.data && dr.json.data.items) || []
          const target = items.find((it) => it.type === 'USER_LOGIN' && (it.benefitUnit === 'CREDIT' || /CREDIT/i.test(String(it.benefitUnit))) && it.claimable)
            || items.find((it) => it.claimable && it.type === 'USER_LOGIN')
          if (!target) {
            const anyClaimed = items.some((it) => it.type === 'USER_LOGIN' && /CLAIM|CONFIRM|CONSUME/i.test(String(it.status)))
            results.push({ accountId: raw.userId, label, claimed: false, state: anyClaimed ? 'already' : 'none', amount: 0 })
            continue
          }
          const curl = `${SNAP_HOST}/v1/ops/claim`
          const cbody = JSON.stringify({ campaignId: target.campaignId, idempotentKey: randomBytes(16).toString('hex'), channel: 'IDE' })
          const csig = huaweiSign({ method: 'POST', url: curl, body: cbody, ak: acc2.accessKeyId, sk: acc2.secretAccessKey, securityToken: acc2.token || undefined, extra: {} })
          const cr = await httpJson(curl, { method: 'POST', headers: { ...csig.headers, ...( acc2.token ? { 'x-auth-token': acc2.token } : {} ), 'Agent-Type': 'PromptCenter', 'Content-Type': 'application/json', accept: 'application/json' }, body: cbody })
          const code = cr.json && cr.json.code
          if (code === 0) results.push({ accountId: raw.userId, label, claimed: true, state: 'signed', amount: target.benefitAmount || 0 })
          else if (code === 40001) results.push({ accountId: raw.userId, label, claimed: false, state: 'already', amount: 0 })
          else results.push({ accountId: raw.userId, label, claimed: false, state: 'failed', message: (cr.json && cr.json.message) || `HTTP ${cr.status}` })
        } catch (e) {
          results.push({ accountId: raw.userId, label, claimed: false, state: 'failed', message: String(e.message || e) })
        }
      }
      return results
    }
    throw new Error('unsupported action: ' + action)
  }

  // ---------------------------------------------------------
  // Qoder（china / global）—— 读插件 PAT，换 jobToken，打 openApi
  // ---------------------------------------------------------
  function qoderDataDir() {
    if (process.env.DSH_QODER_DATA_DIR) return resolve(process.env.DSH_QODER_DATA_DIR)
    const cand = [join(PROFILE, '.dsh-qoder-connect'), join(HOME, '.dsh-qoder-connect')]
    for (const c of cand) if (existsSync(c)) return c
    return cand[0]
  }
  const QODER_EP = {
    china: { openApi: 'https://openapi.qoder.com.cn' },
    global: { openApi: 'https://openapi.qoder.sh' },
  }
  async function qoderJobToken(openApi, pat) {
    const r = await httpJson(`${openApi}/api/v1/jobToken/exchange`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'qoder/1.1.84', 'cosy-clienttype': '5', 'Cosy-Version': '1.1.84' }, body: { personal_token: pat } })
    if (!r.ok || !r.json) throw new Error(`Qoder token 换取失败（HTTP ${r.status}）`)
    const token = (r.json && (r.json.token || r.json.jobToken))
      || (r.json && r.json.data && (r.json.data.token || r.json.data.jobToken))
    if (!token) throw new Error('Qoder 未返回 jobToken（PAT 可能无效）')
    return token
  }
  function qoderHeaders(jobToken, machineId, clientType = '5') {
    const h = { accept: 'application/json', 'accept-encoding': 'identity', 'user-agent': 'qoder/1.1.84', 'cosy-clienttype': clientType, 'Cosy-Version': '1.1.84', authorization: `Bearer ${jobToken}` }
    if (machineId) { h['Cosy-MachineToken'] = machineId; h['Cosy-MachineType'] = 'host' }
    return h
  }
  async function qoderMachineId() {
    const p = join(qoderDataDir(), 'state', '.qoder-machine-id')
    const t = await readText(p)
    return t ? t.trim() : null
  }
  async function qoderModels(region) {
    // 读取插件落盘的模型目录（无网络请求）
    const file = join(qoderDataDir(), 'state', region === 'global' ? '.qoder-global-catalog.json' : '.qoder-catalog.json')
    const j = await readJson(file)
    const entries = (j && j.entries) || {}
    const out = []
    const seen = new Set()
    for (const v of Object.values(entries)) {
      for (const m of (v.models || [])) {
        const id = m.id
        if (!id || seen.has(id)) continue
        if (/^auto$|[-_]auto$/i.test(String(id))) continue
        seen.add(id)
        const item = { id, name: m.name || id }
        const ctxWin = Number(m.contextWindow || m.defaultContextWindow)
        if (Number.isFinite(ctxWin) && ctxWin > 0) item.contextWindow = ctxWin
        if (m.billing && m.billing.credits) Object.assign(item, parseCreditRate(m.billing.credits))
        if (m.billing && typeof m.billing.free === 'boolean') item.paid = !m.billing.free
        if (m.supportsImages) item.multimodal = true
        if (m.reasoning === true || (m.reasoning && m.reasoning.supports)) item.reasoning = true
        if (m.scene) item.group = m.scene
        out.push(item)
      }
    }
    return out
  }
  function mergeQoderOverrides(creds, ovList, region) {
    const out = creds.map((c) => ({ ...c }))
    const wantGlobal = normRegPair(region) === 'global'
    for (const ov of ovList) {
      if (!ov || !ov.pat) continue
      const ovGlobal = ov.region ? normRegPair(ov.region) === 'global' : null
      if (ovGlobal !== null && ovGlobal !== wantGlobal) continue
      const pat = String(ov.pat).trim()
      if (!pat || out.some((c) => c.pat === pat)) continue
      const slotTag = ov.slotId || ov.activeSlot || 'primary'
      out.push({
        id: 'manual-qoder-' + (wantGlobal ? 'global' : 'cn') + '-' + slotTag,
        pat,
        label: cleanUserLabel(ov.label),
        fromManual: true,
        sourceSlot: slotTag,
      })
    }
    return out
  }

  async function qoderRegionLoad(region) {
    const dir = qoderDataDir()
    const file = join(dir, region === 'global' ? '.qoder-global-auth.json' : '.qoder-auth.json')
    const data = await readJson(file)
    let creds = (data && Array.isArray(data.credentials)) ? data.credentials.filter((c) => c && c.pat) : []
    // 按文件中 activeId 排到最前，再由本插件的 active-accounts.json 覆盖
    if (data && data.activeId) {
      const idx = creds.findIndex((c) => c.id === data.activeId)
      if (idx > 0) creds = [creds[idx], ...creds.slice(0, idx), ...creds.slice(idx + 1)]
    }
    creds = mergeQoderOverrides(creds, await ovListFor('qoder'), region)
    creds = await orderByActive('qoder:' + region, creds, (c) => c.id)
    if (!creds.length) return { region, data: null, error: region === 'global' ? '未填 Qoder 国际区 PAT' : '未填 Qoder 中国区 PAT' }
    const ep = QODER_EP[region === 'global' ? 'global' : 'china']
    const machineId = await qoderMachineId()
    const accounts = []
    let primary = null
    let lastErr = null
    for (let i = 0; i < creds.length; i++) {
      const acc = creds[i]
      const cleanLbl = cleanUserLabel(acc.label)
      const fallbackName = cleanLbl || jwtAccountName(acc.pat) || ('PAT …' + String(acc.pat).slice(-4))
      try {
        const jobToken = await qoderJobToken(ep.openApi, acc.pat)
        const [info, quota, campaigns] = await Promise.all([
          httpJson(`${ep.openApi}/api/v1/userinfo`, { headers: qoderHeaders(jobToken, machineId) }).catch(() => null),
          httpJson(`${ep.openApi}/api/v2/quota/usage`, { headers: qoderHeaders(jobToken, machineId) }).catch(() => null),
          httpJson(`${ep.openApi}/sash/api/v1/me/campaigns`, { headers: qoderHeaders(jobToken, machineId, '10') }).catch(() => null),
        ])
        const userName = info && info.json ? (info.json.name || info.json.username || info.json.email) : null
        let credits = null
        if (quota && quota.json) {
          const q = quota.json
          const groups = []
          const push = (label, obj) => {
            if (!obj) return
            const remain = Number(obj.remaining ?? obj.remain ?? (obj.total != null && obj.used != null ? obj.total - obj.used : 0)) || 0
            const size = Number(obj.total ?? obj.cap ?? obj.size ?? remain) || remain
            if (size || remain) groups.push({ packageName: label, remain, size })
          }
          push('个人额度', q.userQuota)
          push('组织资源包', q.orgResourcePackage)
          push('赠送额度', q.addOnQuota)
          ;(q.dedicatedResourcePackages || []).forEach((p, idx) => push('专属包' + (idx + 1), p))
          const totalRemain = groups.reduce((s, g) => s + g.remain, 0)
          const totalSize = groups.reduce((s, g) => s + g.size, 0)
          credits = { total: fmtNum(totalRemain), totalSize: fmtNum(totalSize), percentage: q.totalUsagePercentage, accounts: groups }
        }
        let checkIn = null
        if (campaigns && campaigns.json) {
          const list = (campaigns.json.data && (campaigns.json.data.campaigns || campaigns.json.data.list)) || campaigns.json.campaigns || []
          const c = list.find((x) => x.actionType === 'CLAIM_BENEFIT')
          if (c) checkIn = { lastDate: c.window && c.window.startAt ? new Date(c.window.startAt * 1000).toISOString().slice(0, 10) : null, status: c.claimStatus || 'unknown', campaignId: c.id, claimable: c.claimStatus !== 'CLAIMED' }
        }
        accounts.push({
          id: String(acc.id || fallbackName),
          accountName: userName || cleanLbl || fallbackName,
          region,
          active: i === 0,
          patTail: String(acc.pat).slice(-4),
          ...(acc.fromManual ? { fromManual: true, sourceSlot: acc.sourceSlot || 'primary' } : {}),
          ...(credits && credits.total != null ? { total: credits.total } : {}),
        })
        if (!primary) {
          primary = { pat: { patTail: String(acc.pat).slice(-4) }, credits, checkIn, accountName: userName || cleanLbl || fallbackName }
        }
      } catch (e) {
        lastErr = e
        accounts.push({
          id: String(acc.id || fallbackName),
          accountName: fallbackName,
          region,
          active: i === 0,
          patTail: String(acc.pat).slice(-4),
          ...(acc.fromManual ? { fromManual: true, sourceSlot: acc.sourceSlot || 'primary' } : {}),
          error: String(e.message || e),
        })
      }
    }
    if (!primary) {
      return { region, data: null, error: lastErr ? String(lastErr.message || lastErr) : 'Qoder 读取失败' }
    }
    const models = await qoderModels(region).catch(() => [])
    return {
      region,
      data: { status: 'signed-in', pat: primary.pat, models, credits: primary.credits, checkIn: primary.checkIn, accountName: primary.accountName, accounts },
      error: null,
    }
  }
  async function qoderLoad() {
    return applyProviderPrimary('qoder', [await qoderRegionLoad('cn'), await qoderRegionLoad('global')])
  }
  async function qoderAction(action, payload = {}) {
    if (action === 'checkin') {
      const qoderCheckinRegion = async (rk, accountIdFilter) => {
        const regName = rk === 'global' ? 'global' : 'china'
        const d = qoderDataDir()
        const f = join(d, regName === 'global' ? '.qoder-global-auth.json' : '.qoder-auth.json')
        const raw = await readJson(f)
        let list = (raw && Array.isArray(raw.credentials)) ? raw.credentials.filter((c) => c && c.pat) : []
        if (raw && raw.activeId) {
          const i = list.findIndex((c) => c.id === raw.activeId)
          if (i > 0) list = [list[i], ...list.slice(0, i), ...list.slice(i + 1)]
        }
        list = mergeQoderOverrides(list, await ovListFor('qoder'), rk)
        list = await orderByActive('qoder:' + rk, list, (c) => c.id)
        const targets = accountIdFilter ? list.filter((c) => String(c.id) === String(accountIdFilter)) : list
        const epR = QODER_EP[regName]
        const mid = await qoderMachineId()
        const res = []
        for (const item of targets) {
          const fallbackLabel = item.label || ('PAT …' + String(item.pat).slice(-4))
          try {
            const jt = await qoderJobToken(epR.openApi, item.pat)
            const cl = await httpJson(`${epR.openApi}/sash/api/v1/me/campaigns`, { headers: qoderHeaders(jt, mid, '10') })
            const clist = (cl.json && cl.json.data && (cl.json.data.campaigns || cl.json.data.list)) || (cl.json && cl.json.campaigns) || []
            const camp = clist.find((x) => x.actionType === 'CLAIM_BENEFIT')
            const info = await httpJson(`${epR.openApi}/api/v1/userinfo`, { headers: qoderHeaders(jt, mid) }).catch(() => null)
            const uname = info && info.json ? (info.json.name || info.json.username || info.json.email) : null
            const label = uname || fallbackLabel
            const amount = (camp && camp.benefit && camp.benefit.amount) || 100
            if (!camp) { res.push({ accountId: item.id, label, region: rk, state: 'none', amount: 0, message: '暂无签到活动' }); continue }
            if (camp.claimStatus === 'CLAIMED') { res.push({ accountId: item.id, label, region: rk, state: 'already', amount, credit: amount, message: '今日已签到' }); continue }
            const campId = camp.campaignId || camp.id
            if (!campId) { res.push({ accountId: item.id, label, region: rk, state: 'failed', claimed: false, amount: 0, credit: 0, message: '签到活动缺少 campaignId' }); continue }
            const cr = await httpJson(`${epR.openApi}/sash/api/v1/me/campaigns/${encodeURIComponent(String(campId))}/claim`, { method: 'POST', headers: { ...qoderHeaders(jt, mid, '10'), 'content-type': 'application/json', origin: epR.openApi }, body: {} })
            const ok = cr.ok && (cr.json ? (cr.json.code == null || cr.json.code === 0 || cr.json.success === true) : true)
            const got = ok ? amount : 0
            const errDetail = (cr.json && (cr.json.message || cr.json.msg || cr.json.error || cr.json.detail)) || (!ok && cr.text ? String(cr.text).slice(0, 120) : '')
            res.push({ accountId: item.id, label, region: rk, state: ok ? 'signed' : 'failed', claimed: ok, amount: got, credit: got, message: errDetail || (ok ? '签到成功' : `HTTP ${cr.status}`) })
          } catch (e) {
            res.push({ accountId: item.id, label: fallbackLabel, region: rk, state: 'failed', amount: 0, error: String(e?.message || e), message: String(e?.message || e) })
          }
        }
        return res
      }
      if (payload.region === 'cn' || payload.region === 'global') {
        return qoderCheckinRegion(payload.region, payload.accountId)
      }
      const both = [
        ...(await qoderCheckinRegion('cn', payload.accountId)),
        ...(await qoderCheckinRegion('global', payload.accountId)),
      ]
      return both.length ? both : [{ accountId: 'none', label: 'Qoder', region: 'cn', state: 'skipped', amount: 0, message: '未配置 Qoder PAT' }]
    }
    const region = payload.region === 'global' ? 'global' : 'china'
    const rkey = payload.region === 'global' ? 'global' : 'cn'
    const dir = qoderDataDir()
    const file = join(dir, region === 'global' ? '.qoder-global-auth.json' : '.qoder-auth.json')
    const data = await readJson(file)
    let creds = (data && Array.isArray(data.credentials)) ? data.credentials.filter((c) => c && c.pat) : []
    if (data && data.activeId) {
      const idx = creds.findIndex((c) => c.id === data.activeId)
      if (idx > 0) creds = [creds[idx], ...creds.slice(0, idx), ...creds.slice(idx + 1)]
    }
    creds = mergeQoderOverrides(creds, await ovListFor('qoder'), rkey)
    creds = await orderByActive('qoder:' + rkey, creds, (c) => c.id)
    const active = payload.accountId ? creds.find((c) => String(c.id) === String(payload.accountId)) : creds[0]
    if (!active || !active.pat) throw new Error('未填 Qoder PAT')
    const ep = QODER_EP[region === 'global' ? 'global' : 'china']
    const machineId = await qoderMachineId()
    const jobToken = await qoderJobToken(ep.openApi, active.pat)
    if (action === 'refresh') {
      const fresh = await qoderRegionLoad(rkey)
      if (!fresh.data) throw new Error(fresh.error || 'Qoder 刷新失败')
      return { refreshed: true, models: fresh.data.models || [], credits: fresh.data.credits || null, checkIn: fresh.data.checkIn || null }
    }
    if (action === 'test-model') {
      const want = String(payload.model || '').trim()
      const t0 = Date.now()
      const info = await httpJson(`${ep.openApi}/api/v1/userinfo`, { headers: qoderHeaders(jobToken, machineId) })
      const ms = Date.now() - t0
      if (!info.ok) return { ok: false, ms, status: info.status, via: 'channel-catalog', message: `Qoder 鉴权失败（HTTP ${info.status}）` }
      const list = await qoderModels(rkey).catch(() => [])
      const hit = !want || !list.length || list.some((m) => m.id === want || m.name === want)
      return {
        ok: false, catalogOk: !!list.length && hit, inferenceVerified: false,
        ms,
        via: 'channel-catalog',
        message: hit ? `Qoder 鉴权通过，未执行对话（${ms}ms）` : `Qoder 本地目录未含模型 ${want}`,
      }
    }
    throw new Error('unsupported action: ' + action)
  }

  // ---------------------------------------------------------
  // 果办 OfficeAce —— 读 .huawei-connect 网关 + 本机 cookie 查积分
  // ---------------------------------------------------------
  async function ocCookie() {
    if (process.platform !== 'win32') return null
    const home = process.env.OFFICE_CLAW_HOME ? resolve(process.env.OFFICE_CLAW_HOME) : join(homedir(), '.office-claw')
    const file = join(home, 'session.cookie')
    const raw = await readText(file)
    if (!raw) return null
    const lines = raw.split(/\r?\n/)
    if (lines[0] !== 'OC-DPAPI-1') return null
    const b64 = String(lines[1] || '').replace(/\s+/g, '')
    if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return null
    try {
      const plain = await dpapiUnprotect(b64, { stripPrefix5: false, timeoutMs: 15000 })
      const json = JSON.parse(plain.toString('utf8'))
      if (json.expires && json.expires * 1000 < Date.now()) return null
      return json.value || null
    } catch { return null }
  }
  function localHttpsGetJson(port, path, headers, timeout = 8000) {
    // 仅对本机 127.0.0.1 自签控制面关闭证书校验，绝不修改全局 NODE_TLS_REJECT_UNAUTHORIZED
    return new Promise((resolve) => {
      const req = httpsRequest({
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers,
        rejectUnauthorized: false,
        timeout,
      }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try { json = text ? JSON.parse(text) : null } catch { json = null }
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0, json })
        })
      })
      req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, json: null }) })
      req.on('error', () => resolve({ ok: false, status: 0, json: null }))
      req.end()
    })
  }
  async function ocCreditsFromCookie(cookieValue) {
    const cookieHeader = String(cookieValue).includes('=') ? String(cookieValue) : `oc_sid=${cookieValue}`
    const headers = { Cookie: cookieHeader, accept: 'application/json' }
    for (const port of [3004, 3003]) {
      const sub = await localHttpsGetJson(port, '/api/subscription/current', headers)
      if (sub.ok && sub.json) {
        const d = sub.json.data || sub.json
        const total = Number(d.totalCredits ?? d.total) || 0
        const used = Number(d.usedCredits ?? d.used) || 0
        const remain = d.remainingCredits != null ? Number(d.remainingCredits) : (d.remain != null ? Number(d.remain) : Math.max(0, total - used))
        return { planName: d.planName || d.tier || '套餐', total: fmtNum(total), used: fmtNum(used), remain: fmtNum(remain) }
      }
      const pkg = await localHttpsGetJson(port, '/api/codeagent-package/usage', headers)
      if (pkg.ok && pkg.json) {
        const d = pkg.json.data || pkg.json
        const total = Number(d.total ?? d.totalCredits ?? d.quota) || 0
        const used = Number(d.used ?? d.usedCredits) || 0
        const remain = d.remain != null ? Number(d.remain) : (d.remaining != null ? Number(d.remaining) : Math.max(0, total - used))
        if (total || remain) return { planName: d.planName || '套餐', total: fmtNum(total), used: fmtNum(used), remain: fmtNum(remain) }
      }
    }
    return null
  }
  async function officeaceLoad() {
    const acctsFile = await readJson(join(HOME, '.huawei-connect', 'accounts.json'))
    const all = acctsFile && acctsFile.accounts ? Object.values(acctsFile.accounts) : []
    let rows = all.filter((a) => a.platform === 'officeace').map((a) => ({ ...a }))
    for (const ov of await ovListFor('officeace')) {
      if (!ov || !ov.cookie) continue
      const slotTag = ov.slotId || ov.activeSlot || 'primary'
      if (rows.some((r) => r.cookie === ov.cookie)) continue
      rows.push({
        id: 'manual-officeace-' + slotTag,
        label: cleanUserLabel(ov.label) || '果办 OfficeAce（手动 Cookie）',
        platform: 'officeace',
        cookie: ov.cookie,
        fromManual: true,
        sourceSlot: slotTag,
      })
    }
    rows = await orderByActive('officeace', rows, (a) => a.id)
    const cache = await readJson(join(HOME, '.huawei-connect', 'officeace-credits-cache.json'))
    const platforms = []
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const gw = row.officeAce && row.officeAce.gateway
      let models = []
      if (gw && gw.base && gw.appKey && gw.appSecret) {
        try {
          const basic = Buffer.from(`${gw.appKey}:${gw.appSecret}`).toString('base64')
          const r = await httpJson(`${gw.base}/models`, { headers: { Authorization: `Basic ${basic}`, accept: 'application/json' }, timeout: 10000 })
          if (r.ok && r.json) {
            models = (r.json.data || []).map((m) => ({
              id: m.id,
              name: m.name || m.id,
              ...(Number(m.context_length || m.contextWindow || m.max_model_len) > 0 ? { contextWindow: Number(m.context_length || m.contextWindow || m.max_model_len) } : {}),
              ...(Number(m.max_tokens || m.max_output_tokens) > 0 ? { maxOutputTokens: Number(m.max_tokens || m.max_output_tokens) } : {}),
              ...(m.multimodal || m.supports_images ? { multimodal: true } : {}),
              ...(m.reasoning || m.supports_reasoning ? { reasoning: true } : {}),
              region: 'cn',
            }))
          }
        } catch { /* models optional */ }
      }
      let credits = null, creditsStale = false, creditsError = ''
      const cookie = row.cookie ? row.cookie : await ocCookie().catch(() => null)
      if (cookie) {
        credits = await ocCreditsFromCookie(cookie).catch(() => null)
      }
      if (!credits && !row.cookie && cache && cache.credits) {
        const c = cache.credits
        const totalNum = c.total && typeof c.total === 'object' ? c.total.total : c.total
        const remainNum = c.remain != null ? c.remain : (c.total && typeof c.total === 'object' ? c.total.remain : null)
        const groups = Array.isArray(c.groups) ? c.groups.map((g) => ({ packageName: g.name, remain: g.remaining, size: g.total })) : []
        credits = { planName: c.planName || '套餐', total: fmtNum(totalNum), remain: fmtNum(remainNum), groups }
        creditsStale = true
      }
      if (!credits) creditsError = row.cookie ? '备用 Cookie 未读到套餐积分（请确认 Cookie 有效）' : '读不到果办本机会话，请先打开果办并保持登录（不影响对话）'
      const accounts = [{
        id: row.id,
        label: row.label,
        userName: row.userName,
        accountName: row.userName || row.label || row.id,
        region: 'cn',
        active: i === 0,
        primaryActive: i === 0,
        ...(row.fromManual ? { fromManual: true, sourceSlot: row.sourceSlot || 'primary' } : {}),
        ...(credits && credits.remain != null ? { total: credits.remain } : {}),
      }]
      platforms.push({ platform: 'officeace', region: 'cn', displayName: row.label || '果办 OfficeAce', accounts, models, credits, creditsStale, creditsError, enabled: true })
    }
    const oaAll = []
    for (const pl of platforms) for (const a of (pl.accounts || [])) oaAll.push(a)
    await applySingleRegionSelection('officeace', oaAll, 'cn')
    return { platforms }
  }
  async function officeaceAction(action, payload = {}) {
    if (action === 'test-model') {
      const acctsFile = await readJson(join(HOME, '.huawei-connect', 'accounts.json'))
      const all = acctsFile && acctsFile.accounts ? Object.values(acctsFile.accounts) : []
      const rows = await orderByActive('officeace', all.filter((a) => a.platform === 'officeace'), (a) => a.id)
      const gw = rows[0] && rows[0].officeAce && rows[0].officeAce.gateway
      if (!gw || !gw.base || !gw.appKey || !gw.appSecret) {
        return { ok: false, via: 'direct', message: '未找到果办本机网关凭据，请先在果办客户端登录' }
      }
      const basic = Buffer.from(`${gw.appKey}:${gw.appSecret}`).toString('base64')
      const want = String(payload.model || '').trim()
      const t0 = Date.now()
      const r = await httpJson(`${gw.base}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json', accept: 'application/json' },
        body: { model: want, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false },
        timeout: 20000,
      }).catch((e) => ({ ok: false, status: 0, text: String(e.message || e) }))
      const ms = Date.now() - t0
      return {
        ok: !!r.ok,
        ms,
        status: r.status || 0,
        via: 'direct',
        message: r.ok ? `果办接口推理连通（${ms}ms）` : `果办接口失败（HTTP ${r.status || '网络错误'}）`,
      }
    }
    // 同步 = 重新读一次
    return officeaceLoad()
  }

  // ---------------------------------------------------------
  // 秒悟 Meoo —— 直接读取 ~/.meoo/credentials.json 或手动 Token
  // ---------------------------------------------------------
  async function meooLoad() {
    const ovList = await ovListFor('meoo')
    const entries = []
    if (!isIsolatedSandbox) {
      const localCred = await readJson(join(homedir(), '.meoo', 'credentials.json'))
      if (localCred && localCred.accessToken) {
        const localBase = (localCred.apiBaseUrl && isOfficialHttps(localCred.apiBaseUrl, 'meoo.com'))
          ? String(localCred.apiBaseUrl).replace(/\/+$/, '')
          : 'https://meoo.com'
        entries.push({ token: String(localCred.accessToken).trim(), base: localBase, localCred, ov: null, fromManual: false, sourceSlot: null })
      }
    }
    for (const ov of ovList) {
      const t = ov && (ov.token || ov.apiKey || ov.accessToken) ? String(ov.token || ov.apiKey || ov.accessToken).trim() : ''
      if (!t || isMeooProjectKey(t)) continue
      if (entries.some((e) => e.token === t)) continue
      const b = (ov.baseUrl && isOfficialHttps(ov.baseUrl, 'meoo.com')) ? ov.baseUrl.replace(/\/+$/, '') : 'https://meoo.com'
      entries.push({ token: t, base: b, localCred: null, ov, fromManual: true, sourceSlot: ov.slotId || ov.activeSlot || 'primary' })
    }
    // 项目服务密钥（meoo_project_service_v1.*）：OpenAI 兼容对话网关，不走 Agent OpenAPI
    //   来源 1）本机 meoo 项目 .env（meoo cloud pull-env 生成）；
    //   来源 2）手动 Token 槽里粘贴的项目密钥。
    const meooProjectEntries = []
    if (!isIsolatedSandbox) {
      for (const p of discoverMeooProjectEnv({ allowScan: true })) {
        if (entries.some((e) => e.token === p.apiKey)) continue
        meooProjectEntries.push({
          token: p.apiKey,
          projectUrlId: p.urlId,
          projectName: (String(p.dir || '').split(/[\\/]/).filter(Boolean).pop() || p.urlId || '项目'),
          fromManual: false,
          sourceSlot: null,
        })
      }
    }
    for (const ov of ovList) {
      const t = ov && (ov.token || ov.apiKey || ov.accessToken) ? String(ov.token || ov.apiKey || ov.accessToken).trim() : ''
      if (!t || !isMeooProjectKey(t)) continue
      if (entries.some((e) => e.token === t) || meooProjectEntries.some((e) => e.token === t)) continue
      meooProjectEntries.push({
        token: t,
        projectUrlId: '',
        projectName: cleanUserLabel(ov && ov.label) || 'Meoo 项目',
        fromManual: true,
        sourceSlot: ov.slotId || ov.activeSlot || 'primary',
      })
    }
    const primaryOv = ovList[0] || null
    if (!entries.length && !meooProjectEntries.length) {
      return { status: 'signed-out', region: 'cn', accounts: [], models: [], credits: null, override: primaryOv, activeMethod: primaryOv?.method || null, error: '未检测到本机秒悟登录（可执行 meoo login 或在下方填 Token / meoo_ak_ / meoo_project_service_v1.* 密钥）' }
    }
    const hiddenMeoo = await readHiddenMap()
    // 动态识别项目：跑 `meoo projects list --json` 拿实时项目列表，
    // 用来纠正过期 .env（项目被删除/重建后 urlId 失效）的名称、状态与解冻链接。
    const cliProjects = isIsolatedSandbox ? null : await listMeooProjects().catch(() => null)
    const cliByUrlId = new Map()
    if (cliProjects) for (const p of cliProjects.projects) cliByUrlId.set(p.urlId, p)
    const accounts = []
    let firstCredits = null
    let firstModels = []
    let firstModelsNotice = ''
    let firstAccountName = ''
    let anySignedIn = false
    // 先处理项目密钥账号（固定 5 模型；探测只用于识别冻结态，不消耗积分）
    for (const pEnt of meooProjectEntries) {
      const cliP = pEnt.projectUrlId ? cliByUrlId.get(pEnt.projectUrlId) || null : null
      // .env 里的 urlId 不在实时列表中 → 项目已被删除或重建（旧密钥多半已失效）。
      // 尝试按名称/首个活跃项目对上当前项目，纠正展示名与跳转链接。
      const stale = !!cliProjects && !!pEnt.projectUrlId && !cliP
      let matched = null
      if (stale) {
        const nm = String(pEnt.projectName || '').trim().toLowerCase()
        matched = (cliProjects.projects.find((p) => p.status === 'active' && p.name && p.name.toLowerCase() === nm)
          || cliProjects.projects.find((p) => p.status === 'active')
          || cliProjects.projects[0]) || null
      }
      const liveP = cliP || matched
      const pid = 'meoo-proj-' + ((liveP && liveP.urlId) || pEnt.projectUrlId || createHash('sha1').update(pEnt.token).digest('hex').slice(0, 12))
      if (isHiddenEntry(hiddenMeoo, 'meoo', 'cn', pid)) continue
      anySignedIn = true
      const pname = (liveP && liveP.name) || pEnt.projectName || ('Meoo 项目 ' + (pEnt.projectUrlId || ''))
      // 探测项目是否冻结（403 = 冻结/不可用；探测本身不消耗积分；网络失败视为可用）
      const probe = await probeMeooProject(pEnt.token).catch(() => ({ ok: true, frozen: false, message: '' }))
      // 注意：空 messages 探测只校验密钥鉴权（400=鉴权通过），项目被删除/重建后真实对话仍会 403，
      // 所以「.env urlId 不在 CLI 实时列表」本身就足以判定密钥过期，直接提示更新。
      const frozen = probe.frozen || (liveP && liveP.status === 'frozen')
      const staleKeyInvalid = stale && !cliP
      const linkUrlId = (liveP && liveP.urlId) || pEnt.projectUrlId || ''
      let perr = ''
      if (staleKeyInvalid) {
        perr = '本地密钥所属项目已被删除或重建：请到项目目录执行「meoo cloud pull-env」更新 MEOO_PROJECT_API_KEY 后重试（当前密钥对话会返回 403）'
      } else if (frozen) {
        perr = '项目已冻结：点击「前往解冻」到秒悟网页端解冻后重试（对话端点返回 403）'
      }
      accounts.push({
        id: pid,
        accountName: pname,
        region: 'cn',
        active: accounts.length === 0,
        primaryActive: accounts.length === 0,
        ...(pEnt.fromManual ? { fromManual: true, sourceSlot: pEnt.sourceSlot } : {}),
        ...(linkUrlId ? { unfreezeUrl: 'https://meoo.com/chat/' + linkUrlId } : {}),
        ...(perr ? { error: perr } : {}),
      })
      if (!firstAccountName) firstAccountName = pname
      if (!firstModels.length) {
        // 优先用 GET /models 探测返回的动态模型表（probe.models），失败回落固定表
        const dynIds = Array.isArray(probe.models) && probe.models.length ? probe.models : MEOO_PROJECT_MODELS.map((m) => m.id)
        firstModels = dynIds.map((id) => ({ id, name: meooModelDisplayName(id), region: 'cn' }))
      }
    }
    for (const ent0 of entries) {
      const { token, base, localCred, ov, fromManual, sourceSlot } = ent0
      const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' }
      const [ident, ent, pts, caps] = await Promise.all([
        httpJson(base + '/open/v1/cli-compat/account/identity', { headers, timeout: 12000 }).catch(() => ({ ok: false, status: 0, json: null })),
        httpJson(base + '/open/v1/cli-compat/account/entitlement', { headers, timeout: 12000 }).catch(() => ({ ok: false, status: 0, json: null })),
        httpJson(base + '/open/v1/cli-compat/account/points', { headers, timeout: 12000 }).catch(() => ({ ok: false, status: 0, json: null })),
        httpJson(base + '/open/v1/agent/capabilities', { headers, timeout: 10000 }).catch(() => ({ ok: false, status: 0, json: null })),
      ])
      const fallbackName = cleanUserLabel(ov && ov.label) || (localCred && (localCred.username || localCred.userId)) || jwtAccountName(token) || '秒悟账号'
      const capRaw = (caps && caps.ok && caps.json && ((caps.json.data && caps.json.data.models) || caps.json.models)) || []
      const capModels = Array.isArray(capRaw) ? capRaw.map((m) => {
        if (typeof m === 'string') return { id: m, name: m, region: 'cn' }
        if (!m || typeof m !== 'object') return null
        const mid = String(m.id || m.modelId || m.model || m.key || m.name || '').trim()
        if (!mid) return null
        return {
          id: mid,
          name: String(m.name || m.displayName || m.display_name || mid),
          ...(m.tier || m.priceTier || m.costTier ? { creditDisplay: String(m.tier || m.priceTier || m.costTier) } : {}),
          ...(m.description || m.desc ? { desc: String(m.description || m.desc) } : {}),
          region: 'cn',
        }
      }).filter(Boolean) : []
      const capDenied = !!(caps && caps.status === 403)
      const capNotice = capDenied ? '当前秒悟令牌缺少 agent.run 权限（/open/v1/agent/capabilities 返回 403），且开放平台为应用生成 Agent 接口，不支持标准对话补全。' : ''

      let okIdent = ident.ok && ident.json && ident.json.success !== false && !ident.json.error
      let idData = okIdent ? (ident.json.data || ident.json) : null
      // 支持用户粘贴「设置 → API 密钥」生成的 meoo_ak_...：回退调官方 /open/v1/user
      if (!okIdent && /^meoo_ak_/i.test(token)) {
        const uRes = await httpJson(base + '/open/v1/user', { headers, timeout: 10000 }).catch(() => ({ ok: false, status: 0, json: null }))
        if (uRes.ok && uRes.json && !uRes.json.error) {
          okIdent = true
          idData = uRes.json.data || uRes.json
        }
      }
      if (!okIdent) {
        if (!fromManual && !isIsolatedSandbox) {
          try {
            const cli = async (sub) => JSON.parse((await execAsync(`meoo ${sub} --json`, { windowsHide: true, timeout: 15000 })).stdout)
            const who = await cli('whoami')
            const acc = await cli('account')
            const u = who && who.data
            const plan = (acc && acc.data && acc.data.plan) || null
            const benefits = Array.isArray(plan && plan.benefits) ? plan.benefits : []
            let rem = null, tot = null
            for (const b of benefits) {
              if (!b) continue
              const kind = String(b.groupName || '') + ' ' + String(b.typeName || b.name || '')
              if (b.groupName === '积分' || /积分|credits?/i.test(kind)) {
                const q = typeof b.quota === 'number' ? b.quota : (typeof b.total === 'number' ? b.total : null)
                const us = typeof b.used === 'number' ? b.used : (typeof b.consumed === 'number' ? b.consumed : null)
                if (q != null) tot = (tot || 0) + q
                if (q != null && us != null) rem = (rem || 0) + Math.max(0, q - us)
              }
            }
            const uname = (u && (u.username || u.name)) || fallbackName
            const uid = String((u && u.userId) || uname)
            if (isHiddenEntry(hiddenMeoo, 'meoo', 'cn', uid)) continue
            anySignedIn = true
            accounts.push({ id: uid, accountName: uname, region: 'cn', active: accounts.length === 0, primaryActive: accounts.length === 0, ...(rem != null ? { total: fmtNum(rem) } : {}) })
            if (!firstAccountName) firstAccountName = uname
            if (!firstCredits && rem != null) firstCredits = { remain: fmtNum(rem), total: fmtNum(tot), planName: (plan && plan.planName) || (u && u.editionName) || '' }
            if (!firstModels.length && capModels.length) firstModels = capModels
            if (!firstModelsNotice && capNotice) firstModelsNotice = capNotice
            continue
          } catch { /* CLI 不可用则保留下方报错 */ }
        }
        accounts.push({
          id: String((localCred && localCred.userId) || ('meoo-' + (sourceSlot || 'local'))),
          accountName: fallbackName,
          region: 'cn',
          active: accounts.length === 0,
          primaryActive: accounts.length === 0,
          ...(fromManual ? { fromManual: true, sourceSlot } : {}),
          error: `秒悟凭据校验失败（HTTP ${ident.status || '网络错误'}）`,
        })
        continue
      }
      const entData = (ent.json && ent.json.data) || ent.json || {}
      const ptsData = (pts.json && pts.json.data) || pts.json || {}
      const plan = entData.plan || entData.entitlement || entData
      const benefits = Array.isArray(plan && plan.benefits) ? plan.benefits : []
      let remain = null
      let total = null
      for (const b of benefits) {
        if (!b) continue
        const kind = String(b.groupName || '') + ' ' + String(b.typeName || b.name || '')
        if (b.groupName === '积分' || /积分|credits?/i.test(kind)) {
          const q = typeof b.quota === 'number' ? b.quota : (typeof b.total === 'number' ? b.total : null)
          const u = typeof b.used === 'number' ? b.used : (typeof b.consumed === 'number' ? b.consumed : null)
          if (q != null) total = (total || 0) + q
          if (q != null && u != null) remain = (remain || 0) + Math.max(0, q - u)
        }
      }
      if (remain == null) {
        const cand = [ptsData.balance, ptsData.remain, ptsData.remaining, ptsData.credits, entData.balance, entData.points].find((x) => typeof x === 'number' && isFinite(x))
        if (cand !== undefined) remain = cand
      }
      const uname = idData.username || idData.name || idData.nickname || fallbackName
      const uid = String(idData.userId || idData.open_id || idData.openId || idData.id || (localCred && localCred.userId) || uname)
      if (!fromManual && isHiddenEntry(hiddenMeoo, 'meoo', 'cn', uid)) continue
      if (accounts.some((a) => String(a.id) === uid && !a.error)) continue
      anySignedIn = true
      accounts.push({
        id: uid,
        accountName: uname,
        region: 'cn',
        active: accounts.length === 0,
        primaryActive: accounts.length === 0,
        ...(fromManual ? { fromManual: true, sourceSlot } : {}),
        ...(remain != null ? { total: fmtNum(remain) } : {}),
      })
      if (!firstAccountName) firstAccountName = uname
      if (!firstCredits && remain != null) firstCredits = { remain: fmtNum(remain), total: fmtNum(total), planName: (plan && (plan.planName || plan.name)) || idData.editionName || '' }
      if (!firstModels.length && capModels.length) firstModels = capModels
      if (!firstModelsNotice && capNotice) firstModelsNotice = capNotice
    }
    if (!accounts.length) {
      return { status: 'signed-out', region: 'cn', accounts: [], models: [], credits: null, override: primaryOv, activeMethod: primaryOv?.method || null, error: '该本机秒悟账号已被移除，可点「+ 添加账号」重新接入' }
    }
    return {
      status: anySignedIn ? 'signed-in' : 'signed-out',
      region: 'cn',
      accountName: firstAccountName || accounts[0].accountName,
      accounts: await applySingleRegionSelection('meoo', accounts, 'cn'),
      credits: firstCredits,
      models: firstModels,
      ...(firstModelsNotice && !firstModels.length ? { modelsNotice: firstModelsNotice } : {}),
      override: primaryOv,
      activeMethod: primaryOv?.method || null,
    }
  }

  // ---------------------------------------------------------
  // 千问办公 QwenWork —— 读 %APPDATA%\QwenWorkCN\auth-v2.dat 或手动 Token
  // ---------------------------------------------------------
  async function qwenworkModels(origin, headers) {
    const r = await httpJson(origin + '/api/desktop/chat-modes', { headers, timeout: 12000 })
    if (!r.ok || !r.json) return []
    const catalog = Array.isArray(r.json?.catalog)
      ? r.json.catalog
      : (Array.isArray(r.json?.data?.catalog) ? r.json.data.catalog : [])
    const out = []
    const seen = new Set()
    for (const item of catalog) {
      if (!item || item.enable === false || !item.key) continue
      const key = String(item.key)
      if (seen.has(key)) continue
      seen.add(key)
      const pf = typeof item.price_factor === 'number' && Number.isFinite(item.price_factor) ? item.price_factor : null
      const name = item.i18n?.display_name?.zh || item.i18n?.display_name?.en || key
      const desc = item.i18n?.description?.zh || item.i18n?.description?.en || ''
      const ctx = Number(item.max_input_tokens) || 0
      out.push({
        id: key,
        name: String(name),
        ...(ctx > 0 ? { contextWindow: ctx } : {}),
        ...(pf === 0 ? { creditDisplay: '0x', paid: false } : (pf != null && pf > 0 ? { ...parseCreditRate(pf), paid: true } : {})),
        reasoning: !!item.is_reasoning,
        multimodal: !!item.is_vl,
        ...(item.frontier ? { group: '旗舰模型' } : (item.source ? { group: String(item.source) } : {})),
        ...(desc ? { desc: String(desc) } : {}),
        region: 'cn',
      })
    }
    return out
  }

  async function readQwenWorkAuth() {
    const ov = await ovFor('qwenwork')
    let token = ov && ov.token ? String(ov.token).trim() : ''
    let origin = (ov && ov.apiOrigin && isOfficialHttps(ov.apiOrigin, 'qwenwork.cn')) ? ov.apiOrigin.replace(/\/+$/, '') : 'https://gateway.qwenwork.cn'
    let deviceId = (ov && ov.deviceId) || ''
    let localUser = null
    if (!token && !isIsolatedSandbox && process.platform === 'win32') {
      const dir = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'QwenWorkCN')
      const authFile = join(dir, 'auth-v2.dat')
      if (existsSync(authFile)) {
        try {
          const state = await readJson(join(dir, 'Local State'))
          const encKey = state && state.os_crypt && state.os_crypt.encrypted_key
          if (encKey) {
            const key = await dpapiUnprotect(encKey, { stripPrefix5: true, timeoutMs: 15000 })
            const auth = JSON.parse(aesGcmOpenV10(await readFile(authFile), key).toString('utf8'))
            token = auth.token || ''
            if (auth.endpoints && auth.endpoints.apiOrigin && isOfficialHttps(auth.endpoints.apiOrigin, 'qwenwork.cn')) {
              origin = String(auth.endpoints.apiOrigin).replace(/\/+$/, '')
            }
            deviceId = auth.loginDeviceId || ''
            localUser = auth.user || null
          }
        } catch { /* ignore */ }
      }
    }
    return { ov, token, origin, deviceId, localUser }
  }

  async function qwenworkAction(action, payload = {}) {
    const { token, origin, deviceId } = await readQwenWorkAuth()
    if (!token) throw new Error('未检测到千问办公登录凭据，请先打开千问办公登录或填入 Token')
    const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json', 'X-QwenWork-App-Mode': 'desktop', 'X-Qwenwork-Device-Id': deviceId }
    if (action === 'refresh-models') {
      return { models: await qwenworkModels(origin, headers) }
    }
    if (action === 'test-model') {
      const want = String(payload.model || '').trim()
      const t0 = Date.now()
      const list = await qwenworkModels(origin, headers)
      const ms = Date.now() - t0
      const hit = !want || list.some((m) => m.id === want || m.name === want)
      return {
        ok: false, catalogOk: !!(list.length && hit), inferenceVerified: false,
        ms,
        via: 'channel-catalog',
        message: !list.length
          ? '千问办公模型目录请求失败（请确认登录状态）'
          : (hit ? `千问办公目录已读取，未执行对话（${ms}ms）` : `千问办公接口连通，但未返回模型 ${want}`),
      }
    }
    throw new Error('unsupported action: ' + action)
  }

  async function qwenworkLoad() {
    const ovList = await ovListFor('qwenwork')
    const primaryOv = ovList[0] || null
    const entries = []
    if (!isIsolatedSandbox && process.platform === 'win32') {
      const dir = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'QwenWorkCN')
      const authFile = join(dir, 'auth-v2.dat')
      if (existsSync(authFile)) {
        try {
          const state = await readJson(join(dir, 'Local State'))
          const encKey = state && state.os_crypt && state.os_crypt.encrypted_key
          if (encKey) {
            const key = await dpapiUnprotect(encKey, { stripPrefix5: true, timeoutMs: 15000 })
            const auth = JSON.parse(aesGcmOpenV10(await readFile(authFile), key).toString('utf8'))
            if (auth && auth.token) {
              const origin = (auth.endpoints && auth.endpoints.apiOrigin && isOfficialHttps(auth.endpoints.apiOrigin, 'qwenwork.cn'))
                ? String(auth.endpoints.apiOrigin).replace(/\/+$/, '')
                : 'https://gateway.qwenwork.cn'
              entries.push({ token: String(auth.token).trim(), origin, deviceId: auth.loginDeviceId || '', localUser: auth.user || null, ov: null, fromManual: false, sourceSlot: null })
            }
          }
        } catch { /* ignore */ }
      }
    }
    for (const ov of ovList) {
      const t = ov && ov.token ? String(ov.token).trim() : ''
      if (!t || entries.some((e) => e.token === t)) continue
      const origin = (ov.apiOrigin && isOfficialHttps(ov.apiOrigin, 'qwenwork.cn')) ? ov.apiOrigin.replace(/\/+$/, '') : 'https://gateway.qwenwork.cn'
      entries.push({ token: t, origin, deviceId: ov.deviceId || '', localUser: null, ov, fromManual: true, sourceSlot: ov.slotId || ov.activeSlot || 'primary' })
    }
    if (!entries.length) {
      return { status: 'signed-out', region: 'cn', accounts: [], models: [], credits: null, override: primaryOv, activeMethod: primaryOv?.method || null, error: '未检测到千问办公本机登录（请打开千问办公登录，或在下方填 Token）' }
    }
    const hidden = await readHiddenMap()
    const pickNum = (...vals) => {
      for (const v of vals) { const n = Number(v); if (v !== null && v !== undefined && v !== '' && isFinite(n)) return fmtNum(n) }
      return null
    }
    const accounts = []
    let firstCredits = null
    let firstModels = []
    let firstAccountName = ''
    let anySignedIn = false
    for (const ent of entries) {
      const { ov, token, origin, deviceId, localUser, fromManual, sourceSlot } = ent
      const uname = (localUser && (localUser.name || localUser.username || localUser.email)) || cleanUserLabel(ov && ov.label) || jwtAccountName(token) || '千问办公账号'
      const qId = String((localUser && (localUser.username || localUser.name)) || (fromManual ? ('qwenwork-' + sourceSlot) : 'qwenwork-local'))
      if (!fromManual && isHiddenEntry(hidden, 'qwenwork', 'cn', qId)) continue
      const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json', 'X-QwenWork-App-Mode': 'desktop', 'X-Qwenwork-Device-Id': deviceId }
      const [bal, wal, models] = await Promise.all([
        httpJson(origin + '/api/v1/adapter/user/balance', { headers, timeout: 12000 }).catch(() => ({ ok: false, status: 0, json: null })),
        httpJson(origin + '/api/v1/adapter/user/wallets', { headers, timeout: 12000 }).catch(() => ({ ok: false, status: 0, json: null })),
        firstModels.length ? Promise.resolve([]) : qwenworkModels(origin, headers).catch(() => []),
      ])
      const okBal = bal.ok && bal.json && bal.json.success !== false && !bal.json.error
      const okWal = wal.ok && wal.json && wal.json.success !== false && !wal.json.error
      if (!okBal && !okWal) {
        accounts.push({ id: qId, accountName: uname, region: 'cn', active: accounts.length === 0, primaryActive: accounts.length === 0, ...(fromManual ? { fromManual: true, sourceSlot } : {}), error: `千问办公认证失败（HTTP ${bal.status || wal.status || '网络错误'}）` })
        continue
      }
      const bData = (bal.json && bal.json.data) || {}
      const wData = (wal.json && wal.json.data) || {}
      const remain = pickNum(bData.balance, bData.availableBalance, bData.available, bData.remain, bData.credits, wData.balance, wData.availableBalance, wData.totalBalance)
      anySignedIn = true
      accounts.push({ id: qId, accountName: uname, region: 'cn', active: accounts.length === 0, primaryActive: accounts.length === 0, ...(fromManual ? { fromManual: true, sourceSlot } : {}), ...(remain != null ? { total: remain } : {}) })
      if (!firstAccountName) firstAccountName = uname
      if (!firstCredits && remain != null) firstCredits = { remain, planName: (localUser && localUser.planName) || bData.planName || '' }
      if (!firstModels.length && Array.isArray(models) && models.length) firstModels = models
    }
    if (!accounts.length) {
      return { status: 'signed-out', region: 'cn', accounts: [], models: [], credits: null, override: primaryOv, activeMethod: primaryOv?.method || null, error: '该本机千问办公账号已被移除，可点「+ 添加账号」重新接入' }
    }
    return {
      status: anySignedIn ? 'signed-in' : 'signed-out',
      region: 'cn',
      accountName: firstAccountName || accounts[0].accountName,
      accounts: await applySingleRegionSelection('qwenwork', accounts, 'cn'),
      credits: firstCredits,
      models: firstModels,
      override: primaryOv,
      activeMethod: primaryOv?.method || null,
    }
  }

  // ---------------------------------------------------------
  // 商汤小浣熊 —— 自动读取桌面 ~/.box-agent/config/auth.json + 网页回环/手动槽位多账号
  // ---------------------------------------------------------
  async function xiaohuanxiongCollectEntries() {
    const ovList = await ovListFor('xiaohuanxiong')
    const primaryOv = ovList[0] || null
    const entries = []
    const seen = new Set()
    const add = (e) => {
      if (!e || (!e.accessToken && !e.refreshToken)) return
      const sig = e.accessToken || e.refreshToken
      if (seen.has(sig)) return
      seen.add(sig)
      entries.push(e)
    }
    if (!isIsolatedSandbox) {
      const desk = readRaccoonDesktopAuth()
      if (desk) add({ ...desk, fromManual: false, sourceSlot: null, ov: null })
    }
    for (const ov of ovList) {
      const accessToken = ov && (ov.token || ov.xhx_token || ov.accessToken) ? String(ov.token || ov.xhx_token || ov.accessToken).trim() : ''
      const refreshToken = ov && (ov.refreshToken || ov.refresh_token) ? String(ov.refreshToken || ov.refresh_token).trim() : ''
      if (!accessToken && !refreshToken) continue
      const slotTag = ov.slotId || ov.activeSlot || 'primary'
      const claims = decodeRaccoonJwt(accessToken) || {}
      add({
        source: 'slot',
        slotId: slotTag,
        accountKey: 'xhx-slot-' + slotTag,
        accessToken,
        refreshToken,
        nickname: cleanUserLabel(ov && ov.label) || claims.name || '商汤小浣熊账号',
        fromManual: true,
        sourceSlot: slotTag,
        ov,
      })
    }
    return { entries, primaryOv }
  }

  async function xiaohuanxiongLoad() {
    const { entries, primaryOv } = await xiaohuanxiongCollectEntries()
    if (!entries.length) {
      return {
        status: 'signed-out',
        region: 'cn',
        accounts: [],
        models: [],
        credits: null,
        override: primaryOv,
        activeMethod: primaryOv?.method || null,
        error: '未检测到本机小浣熊凭据（~/.box-agent/config/auth.json），可打开桌面端登录、使用下方「网页授权登录（免 DevTools）」或手动填入令牌。',
      }
    }
    const hidden = await readHiddenMap()
    const accounts = []
    let firstCredits = null
    let firstModels = []
    let firstName = ''
    let anySignedIn = false
    for (const raw of entries) {
      let ent = raw
      const fallbackId = ent.fromManual ? ('xhx-' + ent.sourceSlot) : String(ent.accountKey || 'xhx-desktop')
      if (!ent.fromManual && isHiddenEntry(hidden, 'xiaohuanxiong', 'cn', fallbackId)) continue
      try {
        ent = await ensureFreshRaccoonAccount(raw, { writeBackDesktop: true })
      } catch { /* 若刷新失败则继续用当前令牌探测并给出准确错误 */ }
      const claims = decodeJwtPayload(ent.accessToken) || {}
      const expMs = claims && typeof claims.exp === 'number' ? claims.exp * 1000 : null
      const expired = !!(expMs && expMs < Date.now())
      const daysLeft = expMs ? Math.max(0, Math.ceil((expMs - Date.now()) / 86400000)) : null
      const uname = cleanUserLabel(ent.ov && ent.ov.label) || ent.nickname || claims.name || claims.nickname || claims.sub || '商汤小浣熊账号'
      let models = []
      let bal = null
      let errMsg = ''
      if (ent.accessToken) {
        try {
          const [catRes, balRes] = await Promise.allSettled([
            firstModels.length ? Promise.resolve([]) : fetchRaccoonCatalog(ent.accessToken),
            fetchRaccoonBalance(ent.accessToken),
          ])
          if (catRes.status === 'fulfilled' && Array.isArray(catRes.value)) models = catRes.value
          else if (catRes.status === 'rejected' && catRes.reason?.status === 401) errMsg = '登录已过期（401），请重新登录'
          if (balRes.status === 'fulfilled' && balRes.value) bal = balRes.value
        } catch (e) {
          errMsg = String(e?.message || e)
        }
      } else {
        errMsg = '缺少 access_token，请重新登录'
      }
      if (!errMsg && expired && !models.length && !bal) {
        errMsg = 'xhx_token 已过期，请重新登录'
      }
      if (!errMsg) anySignedIn = true
      const acctLabel = String(uname) + (!errMsg && daysLeft != null && !expired && !bal ? `（约剩 ${daysLeft} 天）` : '')
      accounts.push({
        id: fallbackId,
        accountName: acctLabel,
        region: 'cn',
        active: accounts.length === 0,
        primaryActive: accounts.length === 0,
        ...(ent.fromManual ? { fromManual: true, sourceSlot: ent.sourceSlot } : {}),
        ...(bal ? { total: bal.total } : {}),
        ...(errMsg ? { error: errMsg } : {}),
      })
      if (!errMsg && !firstName) firstName = acctLabel
      if (!firstCredits && bal) firstCredits = { total: bal.total, remain: bal.total, expiringSoon: 0, packages: [] }
      if (!firstModels.length && models.length) firstModels = models
    }
    if (!accounts.length) {
      return {
        status: 'signed-out',
        region: 'cn',
        accounts: [],
        models: [],
        credits: null,
        override: primaryOv,
        activeMethod: primaryOv?.method || null,
        error: '该本机小浣熊账号已被移除，可点「+ 添加账号」或「重新读取」恢复',
      }
    }
    return {
      status: anySignedIn ? 'signed-in' : 'signed-out',
      region: 'cn',
      accountName: firstName || accounts[0].accountName,
      accounts: await applySingleRegionSelection('xiaohuanxiong', accounts, 'cn'),
      credits: firstCredits,
      models: firstModels,
      override: primaryOv,
      activeMethod: primaryOv?.method || null,
    }
  }

  async function xiaohuanxiongAction(action, payload = {}) {
    const { entries } = await xiaohuanxiongCollectEntries()
    if (!entries.length) throw new Error('未检测到商汤小浣熊登录凭据，请先打开桌面端登录或使用网页授权登录')
    const ent = await ensureFreshRaccoonAccount(entries[0], { writeBackDesktop: true }).catch(() => entries[0])
    if (action === 'refresh-models') {
      return { models: await fetchRaccoonCatalog(ent.accessToken) }
    }
    if (action === 'test-model') {
      const t0 = Date.now()
      const want = String(payload.model || '').trim()
      const list = await fetchRaccoonCatalog(ent.accessToken)
      const ms = Date.now() - t0
      const hit = !want ? list[0] : list.find((m) => m.id === want || m.name === want)
      return {
        ok: !!(list.length && hit),
        ms,
        via: 'channel-catalog',
        message: !list.length
          ? '商汤小浣熊模型目录为空（请确认登录状态）'
          : !hit
            ? `小浣熊接口连通，但未返回模型 ${want}`
            : `商汤小浣熊上游接口连通，模型可用（${ms}ms）`,
      }
    }
    throw new Error('unsupported action: ' + action)
  }

  async function doubaoLoad() {
    const ovList = await ovListFor('doubao')
    const primaryOv = ovList[0] || null
    const seen = new Set()
    const accounts = []
    for (const ov of ovList) {
      const cookie = ov && ov.cookie ? String(ov.cookie).trim() : ''
      if (!cookie || seen.has(cookie)) continue
      seen.add(cookie)
      const hasSid = /sessionid=/i.test(cookie) || cookie.length >= 24
      const uname = cleanUserLabel(ov && ov.label) || (hasSid ? '豆包（已保存 Cookie）' : '豆包（Cookie 可能不完整）')
      const slotTag = ov.slotId || ov.activeSlot || 'primary'
      accounts.push({
        id: 'doubao-' + slotTag,
        accountName: uname,
        region: 'cn',
        active: accounts.length === 0,
        primaryActive: accounts.length === 0,
        fromManual: true,
        sourceSlot: slotTag,
        ...(!hasSid ? { error: '未检测到 sessionid，请重新抓取或粘贴完整 Cookie' } : {}),
      })
    }
    if (!accounts.length) {
      return { status: 'signed-out', region: 'cn', accounts: [], models: [], credits: null, override: primaryOv, activeMethod: primaryOv?.method || null, error: '尚未配置豆包签到账号，请先在下方登录或粘贴豆包 Cookie。' }
    }
    const anyOk = accounts.some((a) => !a.error)
    return {
      status: anyOk ? 'signed-in' : 'signed-out',
      region: 'cn',
      accountName: (accounts.find((a) => !a.error) || accounts[0]).accountName,
      accounts: await applySingleRegionSelection('doubao', accounts, 'cn'),
      credits: null,
      models: [],
      override: primaryOv,
      activeMethod: primaryOv?.method || null,
    }
  }

  async function doubaoAction(action, payload = {}) {
    if (action !== 'checkin') throw new Error('unsupported action: ' + action)
    const ovList = await ovListFor('doubao')
    const cookies = []
    const seen = new Set()
    for (const ov of ovList) {
      const cookie = ov && ov.cookie ? String(ov.cookie).trim() : ''
      if (!cookie || seen.has(cookie)) continue
      seen.add(cookie)
      const slotTag = ov.slotId || ov.activeSlot || 'primary'
      cookies.push({ accountId: 'doubao-' + slotTag, label: cleanUserLabel(ov.label) || ('豆包·' + (slotTag === 'secondary' ? '备用' : '主用')), cookie })
    }
    if (!cookies.length) {
      return [{ accountId: 'doubao', label: '豆包', region: 'cn', state: 'skipped', amount: 0, message: '未保存豆包 Cookie，请先在豆包卡片完成浏览器登录' }]
    }
    let safeUrl
    if (payload.url) {
      if (!isOfficialHttps(payload.url, 'doubao.com')) {
        throw new Error('豆包签到地址仅允许 https://doubao.com 或其官方子域名')
      }
      safeUrl = String(payload.url).trim()
    }
    const results = []
    for (const item of cookies) {
      const r = await runHeadlessDoubaoCheckin({ cookie: item.cookie, ...(safeUrl ? { url: safeUrl } : {}) })
      results.push({ accountId: item.accountId, label: item.label, region: 'cn', ...r })
    }
    return results
  }

  // ---------------------------------------------------------
  // 网易有道龙虾 LobsterAI —— 直读 lobsterai.sqlite / 浏览器抓取 / 手动 Token
  // ---------------------------------------------------------
  function lobsterAiDbPath() {
    if (process.platform === 'win32') {
      return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'LobsterAI', 'lobsterai.sqlite')
    }
    if (process.platform === 'darwin') {
      return join(homedir(), 'Library', 'Application Support', 'LobsterAI', 'lobsterai.sqlite')
    }
    return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'LobsterAI', 'lobsterai.sqlite')
  }

  function readLobsterAiLocalSqlite() {
    if (isIsolatedSandbox) return null
    const dbPath = lobsterAiDbPath()
    if (!existsSync(dbPath)) return null
    let db = null
    try {
      const { DatabaseSync } = requireNode('node:sqlite')
      db = new DatabaseSync(dbPath, { readOnly: true })
      const tokRow = db.prepare("SELECT value FROM kv WHERE key = 'auth_tokens'").get()
      const usrRow = db.prepare("SELECT value FROM kv WHERE key = 'auth_user'").get()
      const tok = tokRow && tokRow.value ? JSON.parse(tokRow.value) : null
      const user = usrRow && usrRow.value ? JSON.parse(usrRow.value) : null
      if (!tok || !tok.accessToken) return null
      return {
        accessToken: String(tok.accessToken).trim(),
        refreshToken: tok.refreshToken ? String(tok.refreshToken).trim() : '',
        user: user && typeof user === 'object' ? user : null,
        source: dbPath,
      }
    } catch {
      return null
    } finally {
      try { if (db) db.close() } catch { /* ignore */ }
    }
  }

  async function readLobsterAiAuth() {
    const ov = await ovFor('lobsterai')
    const rawOrigin = ov && ov.apiOrigin ? String(ov.apiOrigin).trim() : ''
    const origin = (rawOrigin && isOfficialHttps(rawOrigin, 'youdao.com'))
      ? rawOrigin.replace(/\/+$/, '')
      : 'https://lobsterai-server.youdao.com'
    let token = String((ov && (ov.token || ov.accessToken)) || '').trim()
    let refreshToken = String((ov && ov.refreshToken) || '').trim()
    let localUser = null
    let fromLocal = false
    if (!token) {
      const local = readLobsterAiLocalSqlite()
      if (local && local.accessToken) {
        token = local.accessToken
        refreshToken = local.refreshToken || ''
        localUser = local.user || null
        fromLocal = true
      }
    }
    return { ov, token, refreshToken, origin, localUser, fromLocal }
  }

  async function lobsteraiModels(origin, headers) {
    const r = await httpJson(origin + '/api/models/available', { headers, timeout: 15000 }).catch(() => ({ ok: false, status: 0, json: null }))
    if (!r.ok || !r.json || !Array.isArray(r.json.data)) return []
    return r.json.data.filter((m) => m && m.modelId).map((m) => ({
      id: String(m.modelId),
      name: String(m.modelName || m.modelId),
      ...(Number(m.contextWindow) > 0 ? { contextWindow: Number(m.contextWindow) } : {}),
      ...(Number(m.costMultiplier) > 0 ? { creditMultiplier: Number(m.costMultiplier) } : {}),
      ...(m.costMultiplier !== null && m.costMultiplier !== undefined && m.costMultiplier !== '' ? { creditDisplay: `${m.costMultiplier}x` } : {}),
      ...(m.supportsImage ? { multimodal: true } : {}),
      ...(m.supportsThinking ? { reasoning: true } : {}),
      ...(m.supportsToolCalling === true ? { toolCall: true } : {}),
      ...(m.description ? { desc: String(m.description) } : {}),
      accessible: m.accessible !== false,
      region: 'cn',
    }))
  }

  function formatLobsterAccessNotice(accountAccess) {
    if (!accountAccess || typeof accountAccess !== 'object') return ''
    const state = String(accountAccess.state || '').toUpperCase()
    if (!state || state === 'ACTIVE') return ''
    const base = String(accountAccess.message || accountAccess.messageEn || '账号受限：请通过有道龙虾官方客户端或官网使用服务')
    return accountAccess.restrictedUntil ? `${base}（限制至 ${accountAccess.restrictedUntil}）` : base
  }

  async function lobsteraiLoad() {
    const ovList = await ovListFor('lobsterai')
    const primaryOv = ovList[0] || null
    const entries = []
    const local = readLobsterAiLocalSqlite()
    if (local && local.accessToken) {
      entries.push({ token: local.accessToken, origin: 'https://lobsterai-server.youdao.com', localUser: local.user || null, ov: null, fromManual: false, sourceSlot: null })
    }
    for (const ov of ovList) {
      const t = String((ov && (ov.token || ov.accessToken)) || '').trim()
      if (!t || entries.some((e) => e.token === t)) continue
      const rawOrigin = ov && ov.apiOrigin ? String(ov.apiOrigin).trim() : ''
      const origin = (rawOrigin && isOfficialHttps(rawOrigin, 'youdao.com'))
        ? rawOrigin.replace(/\/+$/, '')
        : 'https://lobsterai-server.youdao.com'
      entries.push({ token: t, origin, localUser: null, ov, fromManual: true, sourceSlot: ov.slotId || ov.activeSlot || 'primary' })
    }
    if (!entries.length) {
      return {
        status: 'signed-out',
        region: 'cn',
        accounts: [],
        models: [],
        credits: null,
        override: primaryOv,
        activeMethod: primaryOv?.method || null,
        error: '未检测到有道龙虾本机登录（请打开 LobsterAI 桌面端登录，或使用浏览器/手动填入 accessToken）',
      }
    }
    const hidden = await readHiddenMap()
    const accounts = []
    let firstCredits = null
    let firstModels = []
    let firstAccountName = ''
    let firstAccess = null
    let anyRestricted = false
    let anySignedIn = false
    for (const ent of entries) {
      const { ov, token, origin, localUser, fromManual, sourceSlot } = ent
      const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' }
      const [prof, models] = await Promise.all([
        httpJson(origin + '/api/user/profile-summary', { headers, timeout: 15000 }).catch(() => ({ ok: false, status: 0, json: null })),
        firstModels.length ? Promise.resolve([]) : lobsteraiModels(origin, headers).catch(() => []),
      ])
      const claims = decodeJwtPayload(token) || {}
      const fallbackName = cleanUserLabel(ov && ov.label) || (localUser && (localUser.nickname || localUser.yid)) || claims.yid || '有道龙虾账号'
      const fallbackId = String((localUser && localUser.id) || claims.sub || (fromManual ? ('lobsterai-' + sourceSlot) : 'lobsterai-local'))
      if (!fromManual && isHiddenEntry(hidden, 'lobsterai', 'cn', fallbackId)) continue
      if (!prof.ok || !prof.json || (prof.json.code != null && Number(prof.json.code) !== 0)) {
        accounts.push({
          id: fallbackId,
          accountName: String(fallbackName),
          region: 'cn',
          active: accounts.length === 0,
          primaryActive: accounts.length === 0,
          ...(fromManual ? { fromManual: true, sourceSlot } : {}),
          error: `有道龙虾认证失败（HTTP ${prof.status || '网络错误'}）`,
        })
        continue
      }
      const d = prof.json.data || {}
      const acctId = String(d.id || fallbackId)
      if (accounts.some((a) => String(a.id) === acctId && !a.error)) continue
      const uname = String(cleanUserLabel(ov && ov.label) || d.nickname || fallbackName)
      const accountAccess = d.accountAccess || null
      const restrictMsg = formatLobsterAccessNotice(accountAccess)
      const restricted = !!restrictMsg
      if (restricted) anyRestricted = true
      const remain = fmtNum(Number(d.totalCreditsRemaining))
      const items = Array.isArray(d.creditItems) ? d.creditItems : []
      const now = Date.now()
      const in72h = now + 3 * 24 * 3600 * 1000
      let expiringSoon = 0
      const packages = []
      for (const it of items) {
        const rem = Number(it.creditsRemaining) || 0
        if (rem <= 0) continue
        const expMs = it.expiresAt ? Date.parse(it.expiresAt) : null
        if (expMs && Number.isFinite(expMs) && expMs < in72h && expMs > now) expiringSoon += rem
        packages.push({
          packageName: it.label || it.type || '积分',
          remain: fmtNum(rem),
          size: fmtNum(rem),
          expiresAtMs: expMs && Number.isFinite(expMs) ? expMs : undefined,
        })
      }
      anySignedIn = true
      accounts.push({
        id: acctId,
        accountName: uname,
        region: 'cn',
        active: accounts.length === 0,
        primaryActive: accounts.length === 0,
        ...(fromManual ? { fromManual: true, sourceSlot } : {}),
        ...(remain != null ? { total: remain } : {}),
        ...(restricted ? { error: restrictMsg } : {}),
      })
      if (!firstAccountName) firstAccountName = uname
      if (!firstAccess && accountAccess) firstAccess = accountAccess
      packages.sort((a, b) => (a.expiresAtMs || Infinity) - (b.expiresAtMs || Infinity))
      if (!firstCredits && remain != null) firstCredits = { remain, expiringSoon: fmtNum(expiringSoon), packages: packages.slice(0, 6) }
      if (!firstModels.length && Array.isArray(models) && models.length) firstModels = models
    }
    if (!accounts.length) {
      return {
        status: 'signed-out',
        region: 'cn',
        accounts: [],
        models: [],
        credits: null,
        override: primaryOv,
        activeMethod: primaryOv?.method || null,
        error: '该本机有道龙虾账号已被移除，可点「+ 添加账号」或「重新读取」恢复',
      }
    }
    return {
      status: anySignedIn ? 'signed-in' : 'signed-out',
      region: 'cn',
      accountName: firstAccountName || accounts[0].accountName,
      accounts: await applySingleRegionSelection('lobsterai', accounts, 'cn'),
      credits: firstCredits,
      models: firstModels,
      accountAccess: firstAccess,
      restricted: anyRestricted,
      override: primaryOv,
      activeMethod: primaryOv?.method || null,
    }
  }

  function extractLobsterActivitySlot(json) {
    const root = json && typeof json === 'object' ? (json.data !== undefined ? json.data : json) : null
    if (!root) return null
    const list = Array.isArray(root)
      ? root
      : Array.isArray(root.activities)
        ? root.activities
        : Array.isArray(root.items)
          ? root.items
          : Array.isArray(root.slots)
            ? root.slots
            : [root.activity && typeof root.activity === 'object' ? root.activity : root]
    const pick = list.find((it) => it && typeof it === 'object' && /checkin|daily|reward|签到|每日/i.test(String(it.activityCode || it.code || it.type || it.title || it.name || '')))
      || list.find((it) => it && typeof it === 'object' && (it.activityCode || it.code))
    if (!pick) return null
    const activityCode = String(pick.activityCode || pick.code || '').trim()
    if (!activityCode) return null
    const revRaw = pick.configRevision ?? root.configRevision
    const configRevision = (revRaw !== undefined && revRaw !== null && revRaw !== '') ? revRaw : null
    return { activityCode, configRevision }
  }

  function classifyLobsterActivityContext(json) {
    const root = json && typeof json === 'object' ? (json.data !== undefined ? json.data : json) : {}
    const statusText = String(root.status || root.claimStatus || root.reason || root.message || '')
    const amount = Number(root.rewardAmount ?? root.credits ?? root.amount ?? root.reward ?? 0) || 0
    const already = root.claimed === true ||
      root.todayClaimed === true ||
      root.claimedToday === true ||
      /^(CLAIMED|ALREADY_CLAIMED|DONE)$/i.test(String(root.status || root.claimStatus || '').trim()) ||
      (root.canClaim === false && /claimed|already|已领|已签/i.test(statusText))
    if (already) return { state: 'already', amount, message: '今日已签到' }
    if (/captcha|verify|risk|disabled|restrict|风控|验证|受限|封禁/i.test(statusText)) {
      return { state: 'needs_verification', amount: 0, message: '需在官方 LobsterAI 客户端内完成验证' }
    }
    if (root.canClaim === false) {
      return { state: 'none', amount: 0, message: statusText || '今日暂不可领取' }
    }
    return { state: 'claimable', amount, message: '' }
  }

  async function lobsteraiCheckin(payload = {}) {
    const ovList = await ovListFor('lobsterai')
    const entries = []
    const local = readLobsterAiLocalSqlite()
    if (local && local.accessToken) {
      entries.push({ token: local.accessToken, origin: 'https://lobsterai-server.youdao.com', localUser: local.user || null, ov: null, fromManual: false, sourceSlot: null })
    }
    for (const ov of ovList) {
      const t = String((ov && (ov.token || ov.accessToken)) || '').trim()
      if (!t || entries.some((e) => e.token === t)) continue
      const rawOrigin = ov && ov.apiOrigin ? String(ov.apiOrigin).trim() : ''
      const origin = (rawOrigin && isOfficialHttps(rawOrigin, 'youdao.com'))
        ? rawOrigin.replace(/\/+$/, '')
        : 'https://lobsterai-server.youdao.com'
      entries.push({ token: t, origin, localUser: null, ov, fromManual: true, sourceSlot: ov.slotId || ov.activeSlot || 'primary' })
    }
    if (!entries.length) {
      return [{ accountId: 'none', label: '有道龙虾', region: 'cn', state: 'skipped', amount: 0, message: '未检测到有道龙虾登录凭据（请先打开 LobsterAI 登录或填入 accessToken）' }]
    }
    const hidden = await readHiddenMap()
    const out = []
    const seenAcct = new Set()
    for (const ent of entries) {
      const { ov, token, origin, localUser, fromManual, sourceSlot } = ent
      const claims = decodeJwtPayload(token) || {}
      const fallbackName = cleanUserLabel(ov && ov.label) || (localUser && (localUser.nickname || localUser.yid)) || claims.yid || '有道龙虾账号'
      const fallbackId = String((localUser && localUser.id) || claims.sub || (fromManual ? ('lobsterai-' + sourceSlot) : 'lobsterai-local'))
      if (!fromManual && isHiddenEntry(hidden, 'lobsterai', 'cn', fallbackId)) continue
      if (payload.accountId && String(payload.accountId) !== fallbackId) continue
      const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' }
      try {
        // 1) 先检查 accountAccess，受限账号绝不再请求 slot/context/claim（避免加重风控）
        const prof = await httpJson(origin + '/api/user/profile-summary', { headers, timeout: 15000 })
        if (prof.status === 401 || prof.status === 403) {
          out.push({ accountId: fallbackId, label: fallbackName, region: 'cn', state: 'needs_relogin', amount: 0, message: `登录已过期（HTTP ${prof.status}），请重新登录 LobsterAI` })
          continue
        }
        if (!prof.ok || !prof.json || (prof.json.code != null && Number(prof.json.code) !== 0)) {
          const msg = String(prof.json?.message || prof.json?.msg || `HTTP ${prof.status || '网络错误'}`)
          out.push({ accountId: fallbackId, label: fallbackName, region: 'cn', state: 'failed', amount: 0, error: msg, message: msg })
          continue
        }
        const pd = prof.json.data || {}
        const acctId = String(pd.id || fallbackId)
        if (seenAcct.has(acctId)) continue
        seenAcct.add(acctId)
        const label = String(cleanUserLabel(ov && ov.label) || pd.nickname || fallbackName)
        const accountAccess = pd.accountAccess || null
        const restrictMsg = formatLobsterAccessNotice(accountAccess)
        const isDisabled = String(accountAccess?.state || '').toUpperCase() === 'DISABLED'
        if (restrictMsg || isDisabled) {
          out.push({
            accountId: acctId,
            label,
            region: 'cn',
            state: 'skipped',
            amount: 0,
            message: restrictMsg || '账号已受限（DISABLED），已跳过签到以防加重风控',
          })
          continue
        }

        // 2) 查询桌面侧边栏活动入口
        const slotUrl = `${origin}/api/client-activities/slot?placement=desktop_sidebar&clientVersion=1.0.0&containerApiVersion=2&platform=${encodeURIComponent(process.platform)}`
        const slotRes = await httpJson(slotUrl, { headers, timeout: 15000 })
        if (slotRes.status === 401 || slotRes.status === 403) {
          out.push({ accountId: acctId, label, region: 'cn', state: 'needs_relogin', amount: 0, message: `登录已过期（HTTP ${slotRes.status}）` })
          continue
        }
        if (!slotRes.ok || !slotRes.json || (slotRes.json.code != null && Number(slotRes.json.code) !== 0)) {
          const msg = String(slotRes.json?.message || slotRes.json?.msg || `查询活动入口失败（HTTP ${slotRes.status || '网络错误'}）`)
          out.push({ accountId: acctId, label, region: 'cn', state: 'failed', amount: 0, error: msg, message: msg })
          continue
        }
        const slot = extractLobsterActivitySlot(slotRes.json)
        if (!slot) {
          out.push({ accountId: acctId, label, region: 'cn', state: 'none', amount: 0, message: '当前暂无每日签到活动（建议在官方 LobsterAI 桌面端查看）' })
          continue
        }

        // 3) 查询活动上下文（判断是否已领 / 需验证 / 暂不可领）
        const revQs = slot.configRevision != null ? `?configRevision=${encodeURIComponent(String(slot.configRevision))}` : ''
        const ctxRes = await httpJson(`${origin}/api/client-activities/${encodeURIComponent(slot.activityCode)}/context${revQs}`, { headers, timeout: 15000 })
        if (ctxRes.status === 401 || ctxRes.status === 403) {
          out.push({ accountId: acctId, label, region: 'cn', state: 'needs_relogin', amount: 0, message: `登录已过期（HTTP ${ctxRes.status}）` })
          continue
        }
        if (!ctxRes.ok || !ctxRes.json || (ctxRes.json.code != null && Number(ctxRes.json.code) !== 0)) {
          const msg = String(ctxRes.json?.message || ctxRes.json?.msg || `查询活动状态失败（HTTP ${ctxRes.status || '网络错误'}）`)
          out.push({ accountId: acctId, label, region: 'cn', state: 'failed', amount: 0, error: msg, message: msg })
          continue
        }
        const ctxState = classifyLobsterActivityContext(ctxRes.json)
        if (ctxState.state !== 'claimable') {
          out.push({ accountId: acctId, label, region: 'cn', state: ctxState.state, amount: ctxState.amount, message: ctxState.message })
          continue
        }

        // 4) 领取每日奖励
        const claimBody = slot.configRevision != null ? { configRevision: slot.configRevision } : {}
        const claimRes = await httpJson(`${origin}/api/client-activities/${encodeURIComponent(slot.activityCode)}/claim`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: claimBody,
          timeout: 15000,
        })
        if (claimRes.status === 401 || claimRes.status === 403) {
          out.push({ accountId: acctId, label, region: 'cn', state: 'needs_relogin', amount: 0, message: `登录已过期（HTTP ${claimRes.status}）` })
          continue
        }
        const cj = claimRes.json || {}
        const cd = cj.data && typeof cj.data === 'object' ? cj.data : cj
        const cMsg = String(cj.message || cj.msg || cd.message || '')
        const cCode = cj.code != null ? Number(cj.code) : null
        if (/已领|已签|already|claimed/i.test(cMsg)) {
          out.push({ accountId: acctId, label, region: 'cn', state: 'already', amount: ctxState.amount, message: cMsg || '今日已签到' })
          continue
        }
        if (/风控|受限|封禁|disabled|restrict|risk|captcha|verify/i.test(cMsg)) {
          out.push({ accountId: acctId, label, region: 'cn', state: 'needs_verification', amount: 0, message: `${cMsg || '触发验证/风控'}（请在官方 LobsterAI 桌面端操作）` })
          continue
        }
        const ok = claimRes.ok && (cCode == null || cCode === 0 || cj.success === true)
        const amount = Number(cd.credits ?? cd.rewardAmount ?? cd.amount ?? cd.reward ?? ctxState.amount ?? 0) || 0
        if (ok) {
          out.push({ accountId: acctId, label, region: 'cn', state: 'signed', claimed: true, amount, ...(amount ? { credit: amount } : {}), message: cMsg || '签到成功' })
        } else {
          const errMsg = cMsg || `HTTP ${claimRes.status || '网络错误'}`
          out.push({ accountId: acctId, label, region: 'cn', state: 'failed', amount: 0, error: errMsg, message: errMsg })
        }
      } catch (e) {
        const msg = String(e?.message || e)
        out.push({ accountId: fallbackId, label: fallbackName, region: 'cn', state: 'failed', amount: 0, error: msg, message: msg })
      }
    }
    return out.length ? out : [{ accountId: 'none', label: '有道龙虾', region: 'cn', state: 'skipped', amount: 0, message: '未找到可用或未隐藏的有道龙虾账号' }]
  }

  async function lobsteraiAction(action, payload = {}) {
    if (action === 'checkin') {
      return lobsteraiCheckin(payload)
    }
    const { token, origin } = await readLobsterAiAuth()
    if (!token) throw new Error('未检测到有道龙虾登录凭据，请先打开 LobsterAI 登录或填入 accessToken')
    const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' }
    if (action === 'refresh-models') {
      return { models: await lobsteraiModels(origin, headers) }
    }
    if (action === 'test-model') {
      const t0 = Date.now()
      const prof = await httpJson(origin + '/api/user/profile-summary', { headers, timeout: 12000 }).catch(() => null)
      const restrictMsg = formatLobsterAccessNotice(prof?.json?.data?.accountAccess)
      if (restrictMsg) {
        return { ok: false, ms: Date.now() - t0, via: 'channel-catalog', message: restrictMsg }
      }
      const want = String(payload.model || '').trim()
      const list = await lobsteraiModels(origin, headers)
      const ms = Date.now() - t0
      const hit = !want ? list[0] : list.find((m) => m.id === want || m.name === want)
      return {
        ok: !!(list.length && hit && hit.accessible !== false),
        ms,
        via: 'channel-catalog',
        message: !list.length
          ? '有道龙虾模型目录请求失败（请确认登录状态）'
          : !hit
            ? `有道龙虾接口连通，但未返回模型 ${want}`
            : hit.accessible === false
              ? `模型 ${want} 当前账号暂不可用（需套餐权限或限制中）`
              : `有道龙虾上游接口连通，模型可用（${ms}ms）`,
      }
    }
    throw new Error('unsupported action: ' + action)
  }

  // ---------- 对外：统一入口 ----------
  async function meooProjectKeyForTest() {
    const ovList = await ovListFor('meoo')
    for (const ov of ovList) {
      const t = ov && (ov.token || ov.apiKey || ov.accessToken) ? String(ov.token || ov.apiKey || ov.accessToken).trim() : ''
      if (t && isMeooProjectKey(t)) return t
    }
    if (!isIsolatedSandbox) {
      const p = discoverMeooProjectEnv({ allowScan: true })[0]
      if (p && p.apiKey) return p.apiKey
    }
    return ''
  }

  async function meooAction(action, payload = {}) {
    if (action !== 'test-model') throw new Error('unsupported action: ' + action)
    const token = await meooProjectKeyForTest()
    if (!token) {
      return { ok: false, via: 'channel-catalog', message: '未找到秒悟项目密钥（meoo_project_service_v1.*）：请先在项目目录执行 meoo cloud pull-env，或在 Token 槽粘贴项目密钥' }
    }
    const want = String(payload.model || '').trim()
    const model = want || MEOO_PROJECT_MODELS[0].id
    // 上游风控保护：节流 + WAF 冷却期内快速失败（阿里 WAF 连续探测会返回 200 + 惩罚页）
    const guard = meooGuardCheckPost()
    if (!guard.ok) return { ok: false, via: 'channel-catalog', message: guard.message }
    const t0 = Date.now()
    meooGuardMarkPost()
    const r = await httpJson(MEOO_AI_BASE + MEOO_COMPAT_PATH + '/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false },
      timeout: 25000,
    }).catch(() => null)
    const ms = Date.now() - t0
    if (r && r.ok) {
      if (isMeooWafPage(r.text || r.body || '')) {
        meooGuardMarkWaf()
        return { ok: false, ms, status: r.status, via: 'channel-catalog', message: '上游风控拦截（WAF 惩罚页）：已进入约 5 分钟冷却期，请稍后再试，连续重试会延长拦截' }
      }
      meooGuardMarkOk()
      return { ok: true, ms, status: r.status, via: 'channel-catalog', inferenceVerified: true, message: `秒悟 Meoo 推理正常（${ms}ms，${model}）` }
    }
    const status = r ? r.status : 0
    const errMsg = (r && r.json && (r.json.err || r.json.error?.message || r.json.message)) || ''
    if (status === 403) {
      return { ok: false, ms, status, via: 'channel-catalog', message: `项目不可用（403）：${errMsg || '项目已冻结，或已被删除/重建（请重新执行 meoo cloud pull-env 更新密钥，或到网页端解冻）'}` }
    }
    if (status === 401 || status === 404) {
      return { ok: false, ms, status, via: 'channel-catalog', message: `项目密钥无效（${status}）：请重新执行 meoo cloud pull-env 更新 MEOO_PROJECT_API_KEY` }
    }
    return { ok: false, ms, status, via: 'channel-catalog', message: `秒悟 Meoo 测试失败（HTTP ${status || '网络错误'}）${errMsg ? '：' + errMsg : ''}` }
  }

  const LOADERS = {
    trae: traeLoad,
    workbuddy: workbuddyLoad,
    codearts: codeartsLoad,
    qoder: qoderLoad,
    officeace: officeaceLoad,
    meoo: meooLoad,
    qwenwork: qwenworkLoad,
    xiaohuanxiong: xiaohuanxiongLoad,
    doubao: doubaoLoad,
    lobsterai: lobsteraiLoad,
  }
  const ACTIONS = { trae: traeAction, workbuddy: workbuddyAction, codearts: codeartsAction, qoder: qoderAction, officeace: officeaceAction, meoo: meooAction, qwenwork: qwenworkAction, lobsterai: lobsteraiAction, doubao: doubaoAction, xiaohuanxiong: xiaohuanxiongAction }

  async function load(id) {
    const fn = LOADERS[id]
    if (!fn) {
      const ov = await ovFor(id)
      return { override: ov, activeMethod: ov?.method || null }
    }
    return fn()
  }
  function domainsForChannel(cid, rawReg) {
    const isGlobal = rawReg === 'ai' || rawReg === 'global' || rawReg === 'intl'
    if (cid === 'trae') return isGlobal ? ['trae.ai'] : ['trae.cn']
    if (cid === 'workbuddy') return isGlobal ? ['workbuddy.ai', 'codebuddy.ai'] : ['workbuddy.cn', 'codebuddy.cn']
    if (cid === 'codearts') return ['huaweicloud.com']
    if (cid === 'qoder') return isGlobal ? ['qoder.com', 'qoder.sh'] : ['qoder.com.cn', 'qoder.com']
    if (cid === 'officeace') return ['officeclaw.huaweicloud.com', 'officeace.com']
    if (cid === 'doubao') return ['doubao.com']
    if (cid === 'xiaohuanxiong') return ['xiaohuanxiong.com', 'sensetime.com']
    if (cid === 'meoo') return ['meoo.com']
    if (cid === 'qwenwork') return ['qwenwork.cn']
    if (cid === 'lobsterai') return ['lobsterai.youdao.com', 'youdao.com']
    return []
  }

  async function readLocalCredentialForChannel(id, payload = {}) {
    const cid = String(id || '').toLowerCase()
    const rawReg = String(payload.region || '').toLowerCase()
    // 1) 优先只读扫描本机 Edge / Chrome / Brave 浏览器的未加密 Local Storage（或已开放调试端口）
    const domains = domainsForChannel(cid, rawReg)
    if (domains.length) {
      const bHit = await readLocalBrowserAuth({ channelId: cid, domains, isIsolated: isIsolatedSandbox }).catch(() => null)
      if (bHit && bHit.ok) {
        const fields = {}
        if (cid === 'trae' && bHit.token) {
          fields.accessToken = bHit.token
          const localDev = await readTraeLocalDeviceId().catch(() => '')
          if (localDev) fields.deviceId = localDev
        } else if ((cid === 'workbuddy' || cid === 'xiaohuanxiong' || cid === 'meoo' || cid === 'qwenwork' || cid === 'lobsterai') && bHit.token) {
          fields.token = bHit.token
        } else if (cid === 'qoder' && bHit.token) {
          fields.pat = bHit.token
        } else if ((cid === 'doubao' || cid === 'officeace') && bHit.cookieHeader) {
          fields.cookie = bHit.cookieHeader
        }
        if (Object.keys(fields).length) {
          return {
            ok: true,
            source: '本机浏览器 ' + bHit.source,
            label: bHit.label || '',
            fields,
          }
        }
      }
    }
    // 2) 回退读取本机客户端 / 插件已保存凭据文件
    if (cid === 'trae') {
      const reg = rawReg === 'ai' ? 'ai' : 'cn'
      const fileData = await readJson(join(HOME, `.trae-auth.${reg}.json`))
      const list = (fileData && Array.isArray(fileData.credentials)) ? fileData.credentials : []
      const now = Date.now()
      const valid = list.find((c) => c && c.accessToken && (!c.expiresAtMs || Number(c.expiresAtMs) > now)) || list.find((c) => c && c.accessToken)
      const localDev = await readTraeLocalDeviceId()
      if (valid) {
        const deviceId = String(valid.deviceId || localDev || '')
        return {
          ok: true,
          source: `.trae-auth.${reg}.json`,
          label: valid.accountName || valid.userId || 'Trae 账号',
          fields: { accessToken: String(valid.accessToken), ...(deviceId ? { deviceId } : {}) },
        }
      }
      const desk = await readTraeDesktopJwt(reg)
      if (desk && desk.accessToken) {
        return {
          ok: true,
          source: reg === 'ai' ? '~/.trae/trae-jwt-token' : '~/.trae-cn/trae-jwt-token',
          label: desk.accountName || 'Trae 桌面端',
          fields: { accessToken: String(desk.accessToken), ...(localDev ? { deviceId: localDev } : {}) },
        }
      }
      return { ok: false, fields: {}, hint: '未在本机检测到 Trae 登录凭据，请先打开 Trae 登录或手动粘贴。' }
    }
    if (cid === 'workbuddy') {
      const reg = rawReg === 'global' || rawReg === 'ai' || rawReg === 'intl' ? 'global' : 'cn'
      const dir = join(HOME, 'workbuddy-vault', reg)
      try {
        const files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.'))
        for (const f of files) {
          const v = await readJson(join(dir, f))
          if (v && v.auth && v.auth.accessToken) {
            return {
              ok: true,
              source: `workbuddy-vault/${reg}`,
              label: (v.account && (v.account.nickname || v.account.displayName || v.account.uid)) || f,
              fields: { token: String(v.auth.accessToken) },
            }
          }
        }
      } catch { /* ignore */ }
      if (!isIsolatedSandbox) {
        const info = await readJson(join(homedir(), '.workbuddy', 'auth', 'workbuddy-desktop.info'))
        const domain = info?.auth?.domain || info?.account?.domain || ''
        if (info?.auth?.accessToken && wbRegionOf(domain) === reg) {
          return {
            ok: true,
            source: '~/.workbuddy/auth/workbuddy-desktop.info',
            label: (info.account && (info.account.nickname || info.account.displayName)) || 'WorkBuddy 桌面端',
            fields: { token: String(info.auth.accessToken) },
          }
        }
      }
      return { ok: false, fields: {}, hint: `未在本机检测到 WorkBuddy ${reg === 'global' ? '国际' : '国内'}站凭据，请先登录 WorkBuddy 或手动粘贴。` }
    }
    if (cid === 'codearts') {
      const data = await readJson(join(HOME, '.codearts-accounts.json'))
      const accts = data && data.accounts ? Object.values(data.accounts) : []
      const hit = accts.find((a) => a && a.accessKeyId && a.secretAccessKey)
      if (hit) {
        return {
          ok: true,
          source: '.codearts-accounts.json',
          label: hit.userName || hit.label || hit.userId || 'CodeArts 账号',
          fields: {
            accessKeyId: String(hit.accessKeyId),
            secretAccessKey: String(hit.secretAccessKey),
            ...(hit.token ? { token: String(hit.token) } : {}),
          },
        }
      }
      return { ok: false, fields: {}, hint: '未在本机检测到 CodeArts AK/SK 凭据，请在华为云控制台创建并粘贴。' }
    }
    if (cid === 'qoder') {
      const reg = rawReg === 'global' ? 'global' : 'cn'
      const dir = qoderDataDir()
      const file = join(dir, reg === 'global' ? '.qoder-global-auth.json' : '.qoder-auth.json')
      const data = await readJson(file)
      const creds = (data && Array.isArray(data.credentials)) ? data.credentials.filter((c) => c && c.pat) : []
      const hit = (data && data.activeId && creds.find((c) => c.id === data.activeId)) || creds[0]
      if (hit) {
        return {
          ok: true,
          source: reg === 'global' ? '.qoder-global-auth.json' : '.qoder-auth.json',
          label: hit.label || ('PAT …' + String(hit.pat).slice(-4)),
          fields: { pat: String(hit.pat) },
        }
      }
      return { ok: false, fields: {}, hint: `未在本机检测到 Qoder ${reg === 'global' ? '国际' : '国内'}区 PAT，请先在 Qoder 生成并粘贴。` }
    }
    if (cid === 'officeace') {
      const cookie = await ocCookie().catch(() => null)
      if (cookie) {
        return { ok: true, source: 'office-claw', label: '果办本机会话', fields: { cookie: String(cookie) } }
      }
      return { ok: false, fields: {}, hint: '未读取到果办本机会话 Cookie，请先打开果办客户端并保持登录。' }
    }
    if (cid === 'meoo') {
      if (!isIsolatedSandbox) {
        const cred = await readJson(join(homedir(), '.meoo', 'credentials.json'))
        if (cred && cred.accessToken) {
          return {
            ok: true,
            source: '~/.meoo/credentials.json',
            label: cred.username || cred.userId || '秒悟账号',
            fields: {
              token: String(cred.accessToken),
              ...(cred.apiBaseUrl && isOfficialHttps(cred.apiBaseUrl, 'meoo.com') ? { baseUrl: String(cred.apiBaseUrl) } : {}),
            },
          }
        }
      }
      return { ok: false, fields: {}, hint: '未在本机检测到秒悟凭据（~/.meoo/credentials.json），请先执行 meoo login 或手动粘贴 Token。' }
    }
    if (cid === 'qwenwork') {
      if (!isIsolatedSandbox && process.platform === 'win32') {
        const dir = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'QwenWorkCN')
        const authFile = join(dir, 'auth-v2.dat')
        if (existsSync(authFile)) {
          try {
            const state = await readJson(join(dir, 'Local State'))
            const encKey = state && state.os_crypt && state.os_crypt.encrypted_key
            if (encKey) {
              const key = await dpapiUnprotect(encKey, { stripPrefix5: true })
              const auth = JSON.parse(aesGcmOpenV10(await readFile(authFile), key).toString('utf8'))
              if (auth && auth.token) {
                const origin = auth.endpoints?.apiOrigin && isOfficialHttps(auth.endpoints.apiOrigin, 'qwenwork.cn')
                  ? String(auth.endpoints.apiOrigin)
                  : ''
                return {
                  ok: true,
                  source: 'QwenWorkCN',
                  label: auth.user?.name || auth.user?.username || '千问办公账号',
                  fields: {
                    token: String(auth.token),
                    ...(origin ? { apiOrigin: origin } : {}),
                    ...(auth.loginDeviceId ? { deviceId: String(auth.loginDeviceId) } : {}),
                  },
                }
              }
            }
          } catch { /* ignore */ }
        }
      }
      return { ok: false, fields: {}, hint: '未读取到千问办公本机凭据，请先打开千问办公登录或手动粘贴 Token。' }
    }
    if (cid === 'lobsterai') {
      const local = readLobsterAiLocalSqlite()
      if (local && local.accessToken) {
        return {
          ok: true,
          source: 'LobsterAI 桌面端 (lobsterai.sqlite)',
          label: local.user?.nickname || local.user?.yid || '有道龙虾账号',
          fields: {
            token: local.accessToken,
            ...(local.refreshToken ? { refreshToken: local.refreshToken } : {}),
          },
        }
      }
      return { ok: false, fields: {}, hint: '未在本机检测到 LobsterAI 凭据（lobsterai.sqlite），请先打开有道龙虾登录，或使用「唤起浏览器登录」/手动粘贴 accessToken。' }
    }
    return {
      ok: false,
      fields: {},
      hint: '未在本机 Edge / Chrome 浏览器的 Local Storage 或客户端文件里找到有效登录态（运行中的 Chrome/Edge Cookie 受系统加密锁定无法直接读取）。请改用「唤起浏览器登录」自动抓取，或在开发者工具复制后点「读剪贴板」。',
    }
  }

  async function removeAccountForChannel(id, payload = {}) {
    const cid = String(id || '').toLowerCase()
    const accountId = String(payload.accountId || '').trim()
    if (!accountId) throw new Error('缺少 accountId')
    const rawReg = String(payload.region || 'cn').toLowerCase()
    const regNorm = normRegPair(rawReg)
    if (/^manual-|^xhx-|^doubao-/.test(accountId)) {
      return { removed: true, manualSlot: true, accountId, region: regNorm }
    }
    let source = 'hidden'
    let removedFromStore = false

    if (cid === 'trae') {
      const reg = rawReg === 'ai' || regNorm === 'global' ? 'ai' : 'cn'
      const file = join(HOME, `.trae-auth.${reg}.json`)
      await withFileLock(HOME, async () => {
        const data = await readJson(file)
        if (data && Array.isArray(data.credentials)) {
          const next = data.credentials.filter((c) => String(c?.userId || '') !== accountId)
          if (next.length !== data.credentials.length) {
            await writeJsonAtomic(file, { ...data, credentials: next }, { keepBak: true })
            removedFromStore = true
            source = `.trae-auth.${reg}.json`
          }
        }
      })
      if (!removedFromStore) {
        await addHiddenAccount('trae', reg, accountId)
      }
    } else if (cid === 'workbuddy') {
      const dir = join(HOME, 'workbuddy-vault', regNorm)
      try {
        const files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.'))
        for (const f of files) {
          const full = join(dir, f)
          const v = await readJson(full)
          const vid = String(v?.accountId || v?.account?.uid || f)
          if (vid === accountId || f === accountId) {
            const trashDir = join(HOME, 'workbuddy-vault', '.trash')
            await mkdir(trashDir, { recursive: true })
            await rename(full, join(trashDir, `${Date.now()}-${f}`))
            removedFromStore = true
            source = 'workbuddy-vault/.trash'
            break
          }
        }
      } catch { /* ignore */ }
      if (!removedFromStore) {
        await addHiddenAccount('workbuddy', regNorm, accountId)
      }
    } else if (cid === 'codearts') {
      const file = join(HOME, '.codearts-accounts.json')
      await withFileLock(HOME, async () => {
        const data = await readJson(file)
        if (data && data.accounts && typeof data.accounts === 'object') {
          const nextAccounts = { ...data.accounts }
          for (const [k, v] of Object.entries(nextAccounts)) {
            if (k === accountId || String(v?.userId || '') === accountId) {
              delete nextAccounts[k]
              removedFromStore = true
            }
          }
          if (removedFromStore) {
            await writeJsonAtomic(file, { ...data, accounts: nextAccounts }, { keepBak: true })
            source = '.codearts-accounts.json'
          }
        }
      })
      if (!removedFromStore) await addHiddenAccount('codearts', 'cn', accountId)
    } else if (cid === 'qoder') {
      const reg = regNorm === 'global' ? 'global' : 'cn'
      const file = join(qoderDataDir(), reg === 'global' ? '.qoder-global-auth.json' : '.qoder-auth.json')
      await withFileLock(HOME, async () => {
        const data = await readJson(file)
        if (data && Array.isArray(data.credentials)) {
          const next = data.credentials.filter((c) => {
            const cidVal = String(c?.id || '')
            const fb = c?.label || (c?.pat ? 'PAT …' + String(c.pat).slice(-4) : '')
            return cidVal !== accountId && fb !== accountId
          })
          if (next.length !== data.credentials.length) {
            const nextObj = { ...data, credentials: next }
            if (nextObj.activeId && String(nextObj.activeId) === accountId) delete nextObj.activeId
            await writeJsonAtomic(file, nextObj, { keepBak: true })
            removedFromStore = true
            source = reg === 'global' ? '.qoder-global-auth.json' : '.qoder-auth.json'
          }
        }
      })
      if (!removedFromStore) await addHiddenAccount('qoder', reg, accountId)
    } else if (cid === 'officeace') {
      const file = join(HOME, '.huawei-connect', 'accounts.json')
      await withFileLock(HOME, async () => {
        const data = await readJson(file)
        if (data && data.accounts && typeof data.accounts === 'object') {
          const nextAccounts = { ...data.accounts }
          for (const [k, v] of Object.entries(nextAccounts)) {
            if (v && v.platform === 'officeace' && (k === accountId || String(v.id || '') === accountId)) {
              delete nextAccounts[k]
              removedFromStore = true
            }
          }
          if (removedFromStore) {
            await writeJsonAtomic(file, { ...data, accounts: nextAccounts }, { keepBak: true })
            source = '.huawei-connect/accounts.json'
          }
        }
      })
      if (!removedFromStore) await addHiddenAccount('officeace', 'cn', accountId)
    } else {
      await addHiddenAccount(cid, regNorm, accountId)
    }

    // 同步清理 active-accounts.json 中该账号的选择记录
    await withFileLock(HOME, async () => {
      const actMap = await readActiveMap()
      const targetKey = `${regNorm}::${accountId}`
      let changed = false
      if (Array.isArray(actMap[cid + ':selected'])) {
        const filtered = actMap[cid + ':selected'].filter((x) => {
          const s = String(x || '')
          const idx = s.indexOf('::')
          const norm = idx >= 0 ? `${normRegPair(s.slice(0, idx))}::${s.slice(idx + 2)}` : s
          return norm !== targetKey && s !== accountId
        })
        if (filtered.length !== actMap[cid + ':selected'].length) {
          actMap[cid + ':selected'] = filtered
          changed = true
        }
      }
      if (actMap[cid]) {
        const s = String(actMap[cid])
        const idx = s.indexOf('::')
        const norm = idx >= 0 ? `${normRegPair(s.slice(0, idx))}::${s.slice(idx + 2)}` : s
        if (norm === targetKey || s === accountId) {
          const rest = Array.isArray(actMap[cid + ':selected']) ? actMap[cid + ':selected'] : []
          if (rest.length) actMap[cid] = rest[0]
          else delete actMap[cid]
          changed = true
        }
      }
      for (const rKey of [`${cid}:${rawReg}`, `${cid}:${regNorm}`, `${cid}:ai`]) {
        if (actMap[rKey] && String(actMap[rKey]) === accountId) {
          delete actMap[rKey]
          changed = true
        }
      }
      if (changed) {
        await writeJsonAtomic(ACTIVE_FILE(), actMap, { keepBak: false })
      }
    })
    return { removed: true, accountId, region: regNorm, source }
  }

  async function action(id, act, payload) {
    if (act === 'remove-account') {
      return removeAccountForChannel(id, payload || {})
    }
    if (act === 'read-local') {
      return readLocalCredentialForChannel(id, payload || {})
    }
    if (act === 'set-accounts') {
      const raw = Array.isArray(payload?.accounts) ? payload.accounts : []
      const seen = new Set()
      const accounts = []
      for (const item of raw) {
        const s = String(item || '').trim()
        if (!s || seen.has(s)) continue
        seen.add(s)
        accounts.push(s)
      }
      await withFileLock(HOME, async () => {
        const map = await readActiveMap()
        map[id + ':selected'] = accounts
        if (accounts.length) map[id] = accounts[0]
        else delete map[id]
        if (id === 'trae' || id === 'workbuddy' || id === 'qoder') {
          const regions = id === 'trae' ? ['cn', 'ai'] : ['cn', 'global']
          for (const r of regions) {
            const hit = accounts.find((k) => {
              const idx = k.indexOf('::')
              if (idx < 0) return false
              return normRegPair(k.slice(0, idx)) === normRegPair(r)
            })
            if (hit) {
              map[`${id}:${r}`] = hit.slice(hit.indexOf('::') + 2)
            } else {
              delete map[`${id}:${r}`]
            }
          }
        }
        await writeJsonAtomic(ACTIVE_FILE(), map, { keepBak: false })
      })
      return { selected: accounts }
    }
    if (act === 'use-account') {
      const scope = String(payload.scope || id)
      const accId = payload.accountId ? String(payload.accountId) : ''
      const reg = payload.region
        ? String(payload.region)
        : (scope.includes(':') ? scope.split(':')[1] : '')
      const primaryVal = accId ? (reg ? `${reg}::${accId}` : accId) : ''
      await withFileLock(HOME, async () => {
        const map = await readActiveMap()
        if (accId) map[scope] = accId
        else delete map[scope]
        if (scope !== id) {
          if (primaryVal) map[id] = primaryVal
          else delete map[id]
        }
        map[id + ':selected'] = primaryVal ? [primaryVal] : []
        await writeJsonAtomic(ACTIVE_FILE(), map, { keepBak: false })
      })
      return { scope, selected: accId, primary: primaryVal }
    }
    const fn = ACTIONS[id]
    if (!fn) {
      if (act === 'override') return { override: await ovFor(id) }
      throw new Error('unknown channel: ' + id)
    }
    return fn(act, payload || {})
  }

  return { load, action, ids: Object.keys(LOADERS) }
}
