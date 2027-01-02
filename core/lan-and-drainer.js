// core/lan-and-drainer.js — 受控局域网共享网关（默认严格关） + 临期额度闲时批处理排空器
//
// 安全边界：
//   · LanGateway 默认严格关闭，绝不修改核心 127.0.0.1 网关监听地址；
//   · 独立端口转发仅允许 /v1/* 推理端点，绝不暴露 /api-model-providers/* 管理接口；
//   · 所有局域网设备令牌仅保存 SHA-256 哈希，配合 timingSafeEqual、IP 白名单、RPM 限流与日预算上限。
import { createServer } from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import { readJsonSafe, withFileLock, writeJsonAtomic } from './store.js'

/* ───────── 1) 受控局域网共享网关 ───────── */

const LAN_FILE = 'lan-gateway.json'
const MAX_BODY_BYTES = 16 * 1024 * 1024
const ALLOWED_LAN_PATHS = new Set([
  '/health',
  '/v1/models',
  '/v1/chat/completions',
  '/v1/responses',
  '/v1/messages',
  '/v1/embeddings',
  '/v1/rerank',
])

function sha256Hex (s) {
  return createHash('sha256').update(String(s || '')).digest('hex')
}

function safeEqHex (a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  if (ab.length !== bb.length || ab.length === 0) return false
  return timingSafeEqual(ab, bb)
}

function normalizeClientIp (raw) {
  const s = String(raw || '').trim()
  return s.startsWith('::ffff:') ? s.slice(7) : s
}

function ipv4ToInt (ip) {
  const parts = String(ip || '').split('.')
  if (parts.length !== 4) return null
  let out = 0
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null
    const n = Number(p)
    if (n < 0 || n > 255) return null
    out = ((out << 8) | n) >>> 0
  }
  return out
}

export function isIpAllowed (clientIp, allowlist = []) {
  const list = Array.isArray(allowlist) ? allowlist.map((x) => String(x || '').trim()).filter(Boolean) : []
  if (!list.length) return false
  const ip = normalizeClientIp(clientIp)
  for (const rule of list) {
    if (rule === '*' || rule === ip) return true
    if (rule.includes('/')) {
      const [base, bitsRaw] = rule.split('/')
      const bits = Number(bitsRaw)
      const ipInt = ipv4ToInt(ip)
      const baseInt = ipv4ToInt(base)
      if (ipInt !== null && baseInt !== null && Number.isInteger(bits) && bits >= 0 && bits <= 32) {
        const mask = bits === 0 ? 0 : ((0xFFFFFFFF << (32 - bits)) >>> 0)
        if ((ipInt & mask) === (baseInt & mask)) return true
      }
    }
  }
  return false
}

export function normalizeLanConfig (raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const port = Number(s.port)
  return {
    enabled: s.enabled === true,
    bindHost: typeof s.bindHost === 'string' && s.bindHost.trim() ? s.bindHost.trim().slice(0, 64) : '0.0.0.0',
    port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 9935,
    allowedIps: Array.isArray(s.allowedIps)
      ? [...new Set(s.allowedIps.map((x) => String(x || '').trim()).filter((x) => x && x.length <= 64))].slice(0, 32)
      : ['127.0.0.1', '192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12'],
    tokens: Array.isArray(s.tokens) ? s.tokens.slice(0, 20) : [],
  }
}

export function createLanGatewayManager ({ modelHome = '', getLocalPort = () => 9934, getGatewayKey = async () => '' } = {}) {
  const filePath = modelHome ? join(modelHome, LAN_FILE) : ''
  let config = normalizeLanConfig({})
  let loaded = false
  let loadPromise = null
  let server = null
  let listeningPort = 0
  let lastError = ''
  let lastPruneDay = ''
  const rateBuckets = new Map() // tokenId -> number[] timestamps
  const dailyReqCount = new Map() // `${day}:${tokenId}` -> number

  async function ensureLoaded () {
    if (loaded || !filePath) return config
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const doc = await readJsonSafe(filePath, {})
          config = normalizeLanConfig(doc)
          loaded = true
        } catch { /* retry next call */ } finally {
          loadPromise = null
        }
        return config
      })()
    }
    return loadPromise
  }

  async function persist () {
    if (!filePath) return
    if (modelHome) await withFileLock(modelHome, () => writeJsonAtomic(filePath, config))
    else await writeJsonAtomic(filePath, config)
  }

  function authenticateLanReq (req) {
    const ip = normalizeClientIp(req.socket?.remoteAddress || '')
    if (!isIpAllowed(ip, config.allowedIps)) {
      return { ok: false, status: 403, message: `IP ${ip} 不在局域网白名单中` }
    }
    const auth = String(req.headers.authorization || '').trim()
    const m = /^bearer\s+(.+)$/i.exec(auth)
    const rawTok = m ? m[1].trim() : String(req.headers['x-api-key'] || '').trim()
    if (!rawTok) return { ok: false, status: 401, message: '缺少局域网设备令牌' }
    const hash = sha256Hex(rawTok)
    const tokenEntry = config.tokens.find((t) => t && t.enabled !== false && safeEqHex(hash, t.tokenHash))
    if (!tokenEntry) return { ok: false, status: 401, message: '无效或已停用的设备令牌' }

    const now = Date.now()
    const rpm = Math.max(1, Number(tokenEntry.rpmLimit) || 30)
    const bucket = (rateBuckets.get(tokenEntry.id) || []).filter((ts) => ts >= now - 60_000)
    if (bucket.length >= rpm) {
      return { ok: false, status: 429, message: `设备 ${tokenEntry.label} 超出每分钟速率上限 (${rpm}/min)` }
    }
    bucket.push(now)
    rateBuckets.set(tokenEntry.id, bucket)

    const day = new Date(now).toISOString().slice(0, 10)
    if (day !== lastPruneDay) {
      lastPruneDay = day
      const dayPrefix = `${day}:`
      for (const k of dailyReqCount.keys()) {
        if (!k.startsWith(dayPrefix)) dailyReqCount.delete(k)
      }
    }
    const dk = `${day}:${tokenEntry.id}`
    const used = dailyReqCount.get(dk) || 0
    const dailyCap = Math.max(1, Number(tokenEntry.dailyRequestLimit) || 500)
    if (used >= dailyCap) {
      return { ok: false, status: 429, message: `设备 ${tokenEntry.label} 已达今日请求上限 (${dailyCap})` }
    }
    dailyReqCount.set(dk, used + 1)
    return { ok: true, token: tokenEntry, ip }
  }

  async function proxyHandler (req, res) {
    let pathname = '/'
    try { pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname } catch { pathname = '/' }
    if (!ALLOWED_LAN_PATHS.has(pathname)) {
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Route not allowed on LAN gateway' } }))
      return
    }
    const auth = authenticateLanReq(req)
    if (!auth.ok) {
      res.writeHead(auth.status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: auth.message } }))
      return
    }
    const localPort = Number(getLocalPort()) || 9934
    const gwKey = await getGatewayKey()
    let body = undefined
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const chunks = []
      let total = 0
      try {
        for await (const c of req) {
          const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
          total += buf.length
          if (total > MAX_BODY_BYTES) {
            res.writeHead(413, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'Payload Too Large (max 16 MB)' } }))
            try { req.destroy() } catch { /* ignore */ }
            return
          }
          chunks.push(buf)
        }
        body = Buffer.concat(chunks)
      } catch {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'Failed to read request body' } }))
        }
        return
      }
    }
    const fwdHeaders = {
      'Content-Type': req.headers['content-type'] || 'application/json',
      Authorization: `Bearer ${gwKey}`,
      'X-Dmp-Lan-Client': auth.token.id,
      'X-Dmp-Source': 'lan-client',
    }
    for (const hk of ['anthropic-version', 'anthropic-beta', 'accept', 'x-dmp-workspace']) {
      const v = req.headers[hk]
      if (typeof v === 'string' && v.trim()) fwdHeaders[hk] = v.replace(/[\r\n]/g, '').slice(0, 512)
    }
    const abortCtrl = new AbortController()
    let activeReader = null
    let readerDone = false
    let clientGone = false
    const onDisconnect = () => {
      if (res.writableFinished) return
      clientGone = true
      if (!abortCtrl.signal.aborted) abortCtrl.abort()
      if (activeReader) {
        try { activeReader.cancel().catch(() => {}) } catch { /* ignore */ }
      }
    }
    req.on('aborted', onDisconnect)
    res.on('close', onDisconnect)
    try {
      const up = await fetch(`http://127.0.0.1:${localPort}${req.url || pathname}`, {
        method: req.method,
        headers: fwdHeaders,
        signal: abortCtrl.signal,
        ...(body !== undefined ? { body } : {}),
      })
      if (clientGone || res.destroyed) {
        try { up.body?.cancel?.() } catch { /* ignore */ }
        return
      }
      const ct = up.headers.get('content-type') || 'application/json; charset=utf-8'
      res.writeHead(up.status, { 'Content-Type': ct, 'Cache-Control': 'no-cache' })
      if (!up.body) { res.end(await up.text()); return }
      const reader = up.body.getReader()
      activeReader = reader
      while (!clientGone && !res.writableEnded && !res.destroyed) {
        const { value, done } = await reader.read()
        if (done) { readerDone = true; break }
        if (clientGone || res.writableEnded || res.destroyed) break
        const ok = res.write(Buffer.from(value))
        if (!ok) {
          await new Promise((resolve) => {
            const doneWait = () => { res.off('drain', doneWait); res.off('close', doneWait); resolve() }
            res.once('drain', doneWait)
            res.once('close', doneWait)
          })
        }
      }
      if (!res.writableEnded && !res.destroyed) res.end()
    } catch (e) {
      if (clientGone || res.destroyed) return
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: String(e?.message || e) } }))
      } else {
        try { res.end() } catch { /* ignore */ }
      }
    } finally {
      req.off('aborted', onDisconnect)
      res.off('close', onDisconnect)
      if (activeReader && !readerDone) {
        try { activeReader.cancel().catch(() => {}) } catch { /* ignore */ }
      }
    }
  }

  async function start () {
    await ensureLoaded()
    if (server) return getStatus()
    lastError = ''
    const srv = createServer((req, res) => { void proxyHandler(req, res) })
    return new Promise((resolve) => {
      srv.once('error', (err) => {
        lastError = String(err?.message || err)
        resolve(getStatus())
      })
      srv.listen(config.port, config.bindHost, () => {
        server = srv
        const addr = srv.address()
        listeningPort = (addr && typeof addr === 'object') ? addr.port : config.port
        resolve(getStatus())
      })
    })
  }

  async function stop () {
    if (!server) return getStatus()
    const srv = server
    server = null
    listeningPort = 0
    await new Promise((resolve) => {
      srv.closeAllConnections?.()
      srv.close(() => resolve())
      setTimeout(resolve, 500).unref?.()
    })
    return getStatus()
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    const prevPort = config.port
    const prevHost = config.bindHost
    const next = normalizeLanConfig({
      ...config,
      ...(patch && typeof patch === 'object' ? patch : {}),
      tokens: config.tokens, // never overwrite tokens via config patch
    })
    const needRebind = Boolean(server) && (next.port !== prevPort || next.bindHost !== prevHost)
    config = next
    await persist()
    if (config.enabled) {
      if (needRebind) await stop()
      await start()
    } else {
      await stop()
    }
    return getStatus()
  }

  async function createToken ({ label = 'LAN Device', rpmLimit = 30, dailyRequestLimit = 500 } = {}) {
    await ensureLoaded()
    if (config.tokens.length >= 20) {
      throw new Error('limit_reached')
    }
    const rawToken = 'dmp-lan-' + randomBytes(18).toString('base64url')
    const entry = {
      id: 'lan_' + randomBytes(4).toString('hex'),
      label: String(label || 'LAN Device').trim().slice(0, 48) || 'LAN Device',
      tokenPrefix: rawToken.slice(0, 14) + '…',
      tokenHash: sha256Hex(rawToken),
      rpmLimit: Math.max(1, Math.min(600, Math.round(Number(rpmLimit) || 30))),
      dailyRequestLimit: Math.max(1, Math.min(100000, Math.round(Number(dailyRequestLimit) || 500))),
      enabled: true,
      createdAt: new Date().toISOString(),
    }
    config.tokens = [...config.tokens, entry]
    await persist()
    // 仅在创建瞬间返回一次明文令牌，落盘只有 SHA-256 哈希
    return { ok: true, token: rawToken, entry: { ...entry, tokenHash: undefined } }
  }

  async function revokeToken (id) {
    await ensureLoaded()
    const clean = String(id || '').trim()
    const before = config.tokens.length
    config.tokens = config.tokens.filter((t) => t && t.id !== clean)
    rateBuckets.delete(clean)
    for (const k of dailyReqCount.keys()) {
      if (k.endsWith(`:${clean}`)) dailyReqCount.delete(k)
    }
    await persist()
    return { ok: true, removed: before - config.tokens.length }
  }

  async function getStatus () {
    await ensureLoaded()
    return {
      ok: true,
      running: Boolean(server?.listening),
      enabled: config.enabled,
      bindHost: config.bindHost,
      port: listeningPort || config.port,
      allowedIps: config.allowedIps,
      tokens: config.tokens.map((t) => ({
        id: t.id,
        label: t.label,
        tokenPrefix: t.tokenPrefix,
        rpmLimit: t.rpmLimit,
        dailyRequestLimit: t.dailyRequestLimit,
        enabled: t.enabled !== false,
        createdAt: t.createdAt,
      })),
      ...(lastError ? { error: lastError } : {}),
    }
  }

  return { ensureLoaded, start, stop, updateConfig, createToken, revokeToken, getStatus }
}

/* ───────── 2) 临期额度闲时批处理排空器（Idle-Time Quota Drainer） ───────── */

const DRAINER_FILE = 'quota-drainer.json'

export function createQuotaDrainer ({ modelHome = '', eventBus = null, getGatewayInfo = () => ({ running: false, port: 0, key: '' }), getCreditLines = async () => [] } = {}) {
  const filePath = modelHome ? join(modelHome, DRAINER_FILE) : ''
  let doc = { enabled: false, minUrgencyScore: 25, jobs: [] }
  let loaded = false
  let loadPromise = null
  let running = false

  async function ensureLoaded () {
    if (loaded || !filePath) return doc
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const saved = await readJsonSafe(filePath, null)
          if (saved && typeof saved === 'object') {
            doc = {
              enabled: saved.enabled === true,
              minUrgencyScore: Math.max(10, Math.min(100, Number(saved.minUrgencyScore) || 25)),
              jobs: Array.isArray(saved.jobs) ? saved.jobs.slice(0, 30) : [],
            }
          }
          loaded = true
        } catch { /* retry next call */ } finally {
          loadPromise = null
        }
        return doc
      })()
    }
    return loadPromise
  }

  async function persist () {
    if (!filePath) return
    if (modelHome) await withFileLock(modelHome, () => writeJsonAtomic(filePath, doc))
    else await writeJsonAtomic(filePath, doc)
  }

  async function enqueueJob ({ label = '', prompt = '', model = '', targetProvider = '' }) {
    await ensureLoaded()
    const cleanPrompt = String(prompt || '').trim().slice(0, 8000)
    if (!cleanPrompt) throw new Error('任务提示词不能为空')
    const job = {
      id: 'drain_' + randomBytes(4).toString('hex'),
      label: String(label || cleanPrompt.slice(0, 24)).trim().slice(0, 60),
      prompt: cleanPrompt,
      model: String(model || 'smart/coding').trim().slice(0, 120),
      targetProvider: String(targetProvider || '').trim().slice(0, 48),
      status: 'pending',
      resultPreview: '',
      error: '',
      createdAt: new Date().toISOString(),
      finishedAt: '',
    }
    doc.jobs = [job, ...doc.jobs].slice(0, 30)
    await persist()
    return { ok: true, job }
  }

  async function removeJob (id) {
    await ensureLoaded()
    const before = doc.jobs.length
    doc.jobs = doc.jobs.filter((j) => j && j.id !== id)
    await persist()
    return { ok: true, removed: before - doc.jobs.length }
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    if (patch.enabled !== undefined) doc.enabled = patch.enabled === true
    if (patch.minUrgencyScore !== undefined) {
      doc.minUrgencyScore = Math.max(10, Math.min(100, Math.round(Number(patch.minUrgencyScore) || 25)))
    }
    await persist()
    return getStatus()
  }

  async function runNext ({ force = false, urgentLines = null } = {}) {
    await ensureLoaded()
    if (running) return { ok: false, reason: 'already_running' }
    if (!force && !doc.enabled) return { ok: false, reason: 'disabled' }
    const job = [...doc.jobs].reverse().find((j) => j && j.status === 'pending')
    if (!job) return { ok: true, ran: false, reason: 'queue_empty' }

    if (!force) {
      const lines = Array.isArray(urgentLines) ? urgentLines : await getCreditLines().catch(() => [])
      const hasUrgent = lines.some((l) => (Number(l?.urgencyScore) || 0) >= doc.minUrgencyScore && (!job.targetProvider || l.id === job.targetProvider || l.sourceId === job.targetProvider))
      if (!hasUrgent) return { ok: true, ran: false, reason: 'no_urgent_credits' }
    }

    const gw = await getGatewayInfo()
    if (!gw?.running || !gw?.port || !gw?.key) return { ok: false, ran: false, reason: 'gateway_not_running' }

    running = true
    job.status = 'running'
    await persist()
    try {
      const resp = await fetch(`http://127.0.0.1:${gw.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${gw.key}`,
          'X-Dmp-Drainer': '1',
          'X-Dmp-Source': 'quota-drainer',
        },
        body: JSON.stringify({
          model: job.model,
          stream: false,
          max_tokens: 1024,
          messages: [{ role: 'user', content: job.prompt }],
        }),
        signal: AbortSignal.timeout(60_000),
      })
      const j = await resp.json().catch(() => null)
      if (!resp.ok) throw new Error(String(j?.error?.message || `HTTP ${resp.status}`))
      job.status = 'done'
      job.resultPreview = String(j?.choices?.[0]?.message?.content || '').slice(0, 1500)
      job.error = ''
    } catch (e) {
      job.status = 'failed'
      job.error = String(e?.message || e).slice(0, 240)
    } finally {
      job.finishedAt = new Date().toISOString()
      running = false
      await persist()
      eventBus?.emit?.('drainer', { jobId: job.id, status: job.status })
    }
    return { ok: true, ran: true, job }
  }

  async function getStatus () {
    await ensureLoaded()
    return {
      ok: true,
      enabled: doc.enabled,
      minUrgencyScore: doc.minUrgencyScore,
      running,
      pendingCount: doc.jobs.filter((j) => j.status === 'pending').length,
      jobs: doc.jobs.slice(0, 30),
    }
  }

  return { ensureLoaded, enqueueJob, removeJob, updateConfig, runNext, getStatus }
}
