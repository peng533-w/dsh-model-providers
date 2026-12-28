// core/local-browser-read.js — 只读读取本机 Chrome / Edge / Brave 的浏览器登录态
//
// 仅使用两种合规、只读方式：
//   1. 若本机浏览器已主动开启调试端口（存在 DevToolsActivePort），经 127.0.0.1 CDP 读取目标域 Cookie / localStorage；
//   2. 读取本机浏览器未加密的 Local Storage LevelDB（.log / .ldb，含纯 JS Snappy 解压）中的目标域 JWT / Token。
// 绝不绕过或破解 Chromium App-Bound Encryption（v20），也不修改任何浏览器文件。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const LEVELDB_MAGIC = Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb])
const JWT_RE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g
const TOKEN_KEY_RE = /(accesstoken|access_token|jwt|xhx_token|personal_token|\bpat\b|id_token|auth_token|\btoken\b)/i
const SESSION_COOKIE_RE = /(sessionid|session|sid|token|passport|ticket|auth|xhx_token)/i

function hostMatches (host, domains) {
  const h = String(host || '').replace(/^www\./i, '').replace(/^\./, '').toLowerCase()
  if (!h) return false
  return domains.some((raw) => {
    const d = String(raw || '').replace(/^www\./i, '').replace(/^\./, '').toLowerCase()
    return d && (h === d || h.endsWith('.' + d))
  })
}

function hostFromOrigin (origin) {
  try { return new URL(origin).hostname.toLowerCase() } catch { return '' }
}

function decodeJwtClaims (tok) {
  try {
    const parts = String(tok || '').split('.')
    if (parts.length !== 3) return null
    const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
    const obj = JSON.parse(json)
    return obj && typeof obj === 'object' ? obj : null
  } catch {
    return null
  }
}

function jwtExpiryMs (claims) {
  if (!claims || typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return null
  return claims.exp < 1e12 ? claims.exp * 1000 : claims.exp
}

// 极简纯 JS Snappy 原始块解压（上限 4 MB）
export function snappyUncompress (src) {
  if (!src || !src.length) return null
  let pos = 0
  let outLen = 0
  let shift = 0
  while (pos < src.length) {
    const b = src[pos++]
    outLen |= (b & 0x7f) << shift
    if ((b & 0x80) === 0) break
    shift += 7
    if (shift > 28) return null
  }
  if (outLen <= 0 || outLen > 4 * 1024 * 1024) return null
  const out = Buffer.allocUnsafe(outLen)
  let op = 0
  while (pos < src.length && op < outLen) {
    const tag = src[pos++]
    const type = tag & 0x03
    if (type === 0) {
      let len = (tag >>> 2) + 1
      if (len > 60) {
        const extra = len - 60
        if (extra > src.length - pos) return null
        len = 0
        for (let i = 0; i < extra; i++) len += src[pos++] * (2 ** (8 * i))
        len += 1
      }
      if (len <= 0 || len > src.length - pos || len > outLen - op) return null
      src.copy(out, op, pos, pos + len)
      pos += len
      op += len
    } else {
      let len
      let off
      if (type === 1) {
        if (pos >= src.length) return null
        len = ((tag >>> 2) & 0x07) + 4
        off = ((tag & 0xe0) << 3) | src[pos++]
      } else if (type === 2) {
        if (pos + 2 > src.length) return null
        len = (tag >>> 2) + 1
        off = src[pos] | (src[pos + 1] << 8)
        pos += 2
      } else {
        if (pos + 4 > src.length) return null
        len = (tag >>> 2) + 1
        off = (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0
        pos += 4
      }
      if (off === 0 || off > op || len > outLen - op) return null
      for (let i = 0; i < len; i++) out[op + i] = out[op - off + i]
      op += len
    }
  }
  return op === outLen ? out : null
}

function readVarint (buf, pos) {
  let v = 0
  let s = 0
  while (pos < buf.length) {
    const c = buf[pos++]
    v += (c & 0x7f) * (2 ** s)
    if ((c & 0x80) === 0) return [v, pos]
    s += 7
    if (s > 49) return [0, pos]
  }
  return [0, pos]
}

export function parseLevelDbDataBlock (block) {
  const entries = []
  if (!block || block.length < 4) return entries
  const numRestarts = block.readUInt32LE(block.length - 4)
  const limit = block.length - 4 - numRestarts * 4
  if (limit <= 0 || limit > block.length) return entries
  let p = 0
  let prevKey = Buffer.alloc(0)
  while (p < limit) {
    const [shared, p1] = readVarint(block, p)
    const [nonShared, p2] = readVarint(block, p1)
    const [valLen, p3] = readVarint(block, p2)
    if (shared > prevKey.length || p3 + nonShared + valLen > limit) break
    const key = Buffer.concat([prevKey.subarray(0, shared), block.subarray(p3, p3 + nonShared)])
    const value = block.subarray(p3 + nonShared, p3 + nonShared + valLen)
    entries.push({ key, value })
    prevKey = key
    p = p3 + nonShared + valLen
  }
  return entries
}

function decodeLevelDbKeyValue (rawKey, rawVal) {
  // SSTable internal key appends 8 bytes (seq + valueType)
  const userKey = rawKey.length > 8 ? rawKey.subarray(0, rawKey.length - 8) : rawKey
  if (userKey.length < 10 || userKey[0] !== 0x5f /* '_' */) return null
  const nul = userKey.indexOf(0x00, 1)
  if (nul < 0 || nul + 1 >= userKey.length) return null
  const origin = userKey.subarray(1, nul).toString('latin1')
  if (!/^https?:\/\//i.test(origin)) return null
  const keyEnc = userKey[nul + 1]
  const keyBytes = userKey.subarray(nul + 2)
  const key = keyEnc === 0x00 ? keyBytes.toString('utf16le') : keyBytes.toString('utf8')
  const valEnc = rawVal.length > 0 ? rawVal[0] : 1
  const valBytes = rawVal.length > 0 ? rawVal.subarray(1) : rawVal
  const value = valEnc === 0x00 ? valBytes.toString('utf16le') : valBytes.toString('utf8')
  return { origin, key, value }
}

export function extractOriginStorageFromLdb (buf, allowedDomains) {
  const out = []
  if (!buf || buf.length < 48) return out
  const magic = buf.subarray(buf.length - 8)
  if (!magic.equals(LEVELDB_MAGIC)) return out
  const readBlock = (offset, size) => {
    if (offset < 0 || size <= 0 || offset + size + 1 > buf.length) return null
    const raw = buf.subarray(offset, offset + size)
    const compType = buf[offset + size]
    if (compType === 0) return raw
    if (compType === 1) return snappyUncompress(raw)
    return null
  }
  const fp = buf.length - 48
  const [, p1] = readVarint(buf, fp)
  const [, p2] = readVarint(buf, p1)
  const [idxOff, p3] = readVarint(buf, p2)
  const [idxSize] = readVarint(buf, p3)
  const idxBlock = readBlock(idxOff, idxSize)
  if (!idxBlock) return out
  const idxEntries = parseLevelDbDataBlock(idxBlock)
  for (const ie of idxEntries) {
    const [bOff, q1] = readVarint(ie.value, 0)
    const [bSize] = readVarint(ie.value, q1)
    const db = readBlock(bOff, bSize)
    if (!db) continue
    for (const kv of parseLevelDbDataBlock(db)) {
      const dec = decodeLevelDbKeyValue(kv.key, kv.value)
      if (!dec) continue
      if (hostMatches(hostFromOrigin(dec.origin), allowedDomains)) {
        out.push(dec)
      }
    }
  }
  return out
}

export function extractOriginStorageFromLog (buf, allowedDomains) {
  const out = []
  if (!buf || !buf.length) return out
  const text = buf.toString('latin1')
  let pos = 0
  while ((pos = text.indexOf('_https://', pos)) !== -1) {
    const nul = text.indexOf('\x00', pos)
    if (nul < 0 || nul - pos > 120) { pos += 9; continue }
    const origin = text.slice(pos + 1, nul)
    if (hostMatches(hostFromOrigin(origin), allowedDomains)) {
      const nextOrig = text.indexOf('_https://', nul + 1)
      const slice = text.slice(nul, nextOrig > 0 ? Math.min(nextOrig, nul + 8000) : Math.min(text.length, nul + 8000))
      const clean = slice.replace(/\x00/g, '')
      const jwts = clean.match(JWT_RE) || []
      for (const tok of jwts) {
        out.push({ origin, key: 'wal-jwt', value: tok })
      }
    }
    pos = nul + 1
  }
  return out
}

function browserUserDataDirs () {
  const out = []
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    out.push(
      ['Edge', join(local, 'Microsoft', 'Edge', 'User Data')],
      ['Chrome', join(local, 'Google', 'Chrome', 'User Data')],
      ['Brave', join(local, 'BraveSoftware', 'Brave-Browser', 'User Data')],
    )
  } else if (process.platform === 'darwin') {
    const sup = join(homedir(), 'Library', 'Application Support')
    out.push(
      ['Chrome', join(sup, 'Google', 'Chrome')],
      ['Edge', join(sup, 'Microsoft Edge')],
      ['Brave', join(sup, 'BraveSoftware', 'Brave-Browser')],
    )
  }
  return out.filter(([, dir]) => existsSync(dir))
}

function findTokenInValue (val, channelId, now) {
  const s = String(val || '').trim()
  if (!s || s.length < 16) return null
  const jwts = s.match(JWT_RE) || []
  for (const tok of jwts) {
    const claims = decodeJwtClaims(tok)
    if (!claims) continue
    const expMs = jwtExpiryMs(claims)
    if (expMs && expMs < now) continue
    if (channelId === 'trae') {
      const d = claims.data && typeof claims.data === 'object' ? claims.data : {}
      if (!d.source && !d.source_id) continue
    }
    return { token: tok, expMs: expMs || 0, isJwt: true }
  }
  // 兼容 JSON 对象里的 accessToken / token 字段
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s)
      for (const k of ['accessToken', 'access_token', 'token', 'pat', 'xhx_token']) {
        if (typeof j?.[k] === 'string' && j[k].length >= 16) {
          return findTokenInValue(j[k], channelId, now) || { token: j[k], expMs: 0, isJwt: false }
        }
      }
    } catch { /* ignore */ }
  }
  return null
}

async function tryReadExistingBrowserCdp (browserName, userDataDir, domains, channelId) {
  const portFile = join(userDataDir, 'DevToolsActivePort')
  if (!existsSync(portFile)) return null
  let port = 0
  try {
    const lines = readFileSync(portFile, 'utf8').split(/\r?\n/)
    port = Number(lines[0])
  } catch {
    return null
  }
  if (!port || port <= 0 || port > 65535) return null
  let targets
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })
    if (!r.ok) return null
    targets = await r.json()
  } catch {
    return null
  }
  const pages = (Array.isArray(targets) ? targets : []).filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl && hostMatches(hostFromOrigin(t.url), domains))
  if (!pages.length) return null
  const page = pages[0]
  return new Promise((resolve) => {
    let ws
    let done = false
    const finish = (val) => {
      if (done) return
      done = true
      try { if (ws) ws.close() } catch { /* ignore */ }
      resolve(val)
    }
    const timer = setTimeout(() => finish(null), 5000)
    try { ws = new WebSocket(page.webSocketDebuggerUrl) } catch { clearTimeout(timer); finish(null); return }
    const resMap = {}
    ws.onopen = () => {
      try {
        ws.send(JSON.stringify({ id: 1, method: 'Network.getAllCookies', params: {} }))
        ws.send(JSON.stringify({
          id: 2,
          method: 'Runtime.evaluate',
          params: {
            expression: '(()=>{var o={};try{for(var i=0;i<localStorage.length;i++){var k=localStorage.key(i);o[k]=localStorage.getItem(k)}}catch(e){}return JSON.stringify(o)})()',
            returnByValue: true,
          },
        }))
      } catch {
        clearTimeout(timer)
        finish(null)
      }
    }
    ws.onmessage = (ev) => {
      let m
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) } catch { return }
      if (m.id === 1 || m.id === 2) resMap[m.id] = m.result
      if (resMap[1] && resMap[2]) {
        clearTimeout(timer)
        const rawCookies = Array.isArray(resMap[1].cookies) ? resMap[1].cookies : []
        const mine = rawCookies.filter((c) => hostMatches(c.domain, domains) && SESSION_COOKIE_RE.test(String(c.name || '')))
        const cookieMap = {}
        for (const c of mine) cookieMap[c.name] = c.value
        const cookieHeader = mine.map((c) => `${c.name}=${c.value}`).join('; ')
        let token = ''
        let tokenKey = ''
        const now = Date.now()
        try {
          const storage = JSON.parse(resMap[2]?.result?.value || '{}')
          for (const [k, v] of Object.entries(storage)) {
            const hit = findTokenInValue(v, channelId, now)
            if (hit) { token = hit.token; tokenKey = k; break }
            if (TOKEN_KEY_RE.test(k) && typeof v === 'string' && v.length >= 20) {
              token = v; tokenKey = k
            }
          }
        } catch { /* ignore */ }
        if (token || cookieHeader) {
          finish({
            ok: true,
            source: `${browserName} 调试端口 (${hostFromOrigin(page.url)})`,
            origin: page.url,
            token,
            tokenKey,
            cookieHeader,
            cookieMap,
          })
        } else {
          finish(null)
        }
      }
    }
    ws.onerror = () => { clearTimeout(timer); finish(null) }
    ws.onclose = () => { clearTimeout(timer); finish(null) }
  })
}

const BROWSER_AUTH_CACHE_TTL_MS = 30_000
const BROWSER_AUTH_CACHE_MAX = 32
const browserAuthCache = new Map() // key -> { ts, value }
const browserAuthInflight = new Map() // key -> Promise<object>

export function clearBrowserAuthCache () {
  browserAuthCache.clear()
  browserAuthInflight.clear()
}

export async function readLocalBrowserAuth ({ channelId, domains = [], isIsolated = false, force = false } = {}) {
  if (isIsolated || !Array.isArray(domains) || !domains.length) {
    return { ok: false, reason: 'isolated', checkedBrowsers: [] }
  }
  const cacheKey = `${String(channelId || '').toLowerCase()}|${domains.map((d) => String(d || '').toLowerCase()).sort().join(',')}`
  if (!force) {
    const hit = browserAuthCache.get(cacheKey)
    if (hit && (Date.now() - hit.ts) < BROWSER_AUTH_CACHE_TTL_MS) {
      browserAuthCache.delete(cacheKey)
      browserAuthCache.set(cacheKey, hit)
      return structuredClone(hit.value)
    }
    const pending = browserAuthInflight.get(cacheKey)
    if (pending) return structuredClone(await pending)
  }

  const work = scanLocalBrowserAuth({ channelId, domains })
  if (force) return work
  browserAuthInflight.set(cacheKey, work)
  try {
    const res = await work
    if (browserAuthCache.has(cacheKey)) browserAuthCache.delete(cacheKey)
    while (browserAuthCache.size >= BROWSER_AUTH_CACHE_MAX) {
      const oldest = browserAuthCache.keys().next().value
      if (oldest !== undefined) browserAuthCache.delete(oldest)
      else break
    }
    browserAuthCache.set(cacheKey, { ts: Date.now(), value: structuredClone(res) })
    return structuredClone(res)
  } finally {
    browserAuthInflight.delete(cacheKey)
  }
}

async function scanLocalBrowserAuth ({ channelId, domains = [] } = {}) {
  const browsers = browserUserDataDirs()
  const checkedBrowsers = browsers.map(([n]) => n)
  const now = Date.now()

  // 1) 若浏览器本身已开启调试端口，优先读实时 Cookie + localStorage
  for (const [bName, ud] of browsers) {
    const cdpHit = await tryReadExistingBrowserCdp(bName, ud, domains, channelId).catch(() => null)
    if (cdpHit && cdpHit.ok) return cdpHit
  }

  // 2) 只读扫描未加密的 Local Storage LevelDB（.log + .ldb）
  const candidates = []
  for (const [bName, ud] of browsers) {
    let profiles = []
    try {
      profiles = readdirSync(ud).filter((d) => d === 'Default' || /^Profile \d+$/.test(d))
    } catch {
      continue
    }
    for (const prof of profiles) {
      const ldbDir = join(ud, prof, 'Local Storage', 'leveldb')
      if (!existsSync(ldbDir)) continue
      let files = []
      try {
        files = readdirSync(ldbDir)
          .filter((f) => /\.(log|ldb)$/i.test(f))
          .map((f) => {
            const p = join(ldbDir, f)
            let mt = 0
            try { mt = statSync(p).mtimeMs } catch { /* ignore */ }
            return { f, p, mt }
          })
          .sort((a, b) => b.mt - a.mt)
      } catch {
        continue
      }
      for (const { f, p, mt } of files) {
        let buf
        try { buf = readFileSync(p) } catch { continue }
        const items = f.endsWith('.ldb')
          ? extractOriginStorageFromLdb(buf, domains)
          : extractOriginStorageFromLog(buf, domains)
        for (const it of items) {
          const hit = findTokenInValue(it.value, channelId, now)
          if (hit) {
            candidates.push({
              browser: bName,
              profile: prof,
              origin: it.origin,
              key: it.key,
              token: hit.token,
              expMs: hit.expMs,
              isJwt: hit.isJwt,
              mtime: mt,
            })
          } else if (
            channelId !== 'trae' &&
            TOKEN_KEY_RE.test(it.key) &&
            typeof it.value === 'string' &&
            it.value.length >= 20 &&
            !/^[{[]/.test(it.value.trim()) &&
            !/\s/.test(it.value)
          ) {
            candidates.push({
              browser: bName,
              profile: prof,
              origin: it.origin,
              key: it.key,
              token: it.value.trim(),
              expMs: 0,
              isJwt: false,
              mtime: mt,
            })
          }
        }
      }
    }
  }

  if (!candidates.length) {
    return { ok: false, reason: 'not_found', checkedBrowsers }
  }
  candidates.sort((a, b) => Number(b.isJwt) - Number(a.isJwt) || (b.expMs - a.expMs) || (b.mtime - a.mtime))
  const best = candidates[0]
  return {
    ok: true,
    source: `${best.browser} / ${best.profile} (${best.origin})`,
    origin: best.origin,
    token: best.token,
    tokenKey: best.key,
    cookieHeader: '',
    cookieMap: {},
    label: '',
  }
}
