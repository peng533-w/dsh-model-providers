// core/observability-ext.js — 项目/来源成本归因 + 临时内存请求回放沙盒 + Windows 原生低打扰通知
//
// 隐私约束：
//   · CostAttribution 仅存来源名、短项目标识与数字计数，绝不保存聊天正文；
//   · TraceReplaySandbox 默认严格关闭，仅在用户显式开启时内存保留最近 5 条，重启或关闭立即清空，绝不落盘；
//   · NativeNotifier 通过环境变量向 PowerShell 传参，零脚本注入风险。
import { execFile } from 'node:child_process'
import { join, basename } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from './store.js'

/* ───────── 1) 按来源 / 项目维度的成本归因账单 ───────── */

const ATTR_FILE = 'cost-attribution.json'

export function resolveSourceFromReq (req) {
  const h = req?.headers || {}
  const explicit = String(h['x-dmp-source'] || '').trim().toLowerCase()
  if (explicit && /^[a-z0-9_-]{1,32}$/.test(explicit)) return explicit
  if (String(h['x-dmp-vision-internal'] || '') === '1') return 'vision-bridge'
  if (String(h['x-dmp-web-internal'] || '') === '1') return 'web-bridge'
  if (String(h['x-dmp-arena-bench'] || '') === '1') return 'arena'
  if (String(h['x-dmp-drainer'] || '') === '1') return 'quota-drainer'
  if (String(h['x-dmp-replay'] || '') === '1') return 'replay'
  if (String(h['x-dmp-lan-client'] || '')) return 'lan-client'
  const ua = String(h['user-agent'] || '').toLowerCase()
  if (ua.includes('claude')) return 'claude-code'
  if (ua.includes('codex')) return 'codex'
  if (ua.includes('continue')) return 'continue'
  if (ua.includes('aider')) return 'aider'
  if (ua.includes('cline') || ua.includes('roo')) return 'cline-roo'
  if (ua.includes('cursor')) return 'cursor'
  return 'dsh'
}

export function resolveWorkspaceHint (req) {
  const raw = String(req?.headers?.['x-dmp-workspace'] || '').trim()
  if (!raw) return 'default'
  const name = basename(raw.replace(/[\\/]+$/, '')) || 'default'
  return name.replace(/[^\w.-]/g, '').slice(0, 48) || 'default'
}

export function createCostAttribution ({ modelHome = '' } = {}) {
  const filePath = modelHome ? join(modelHome, ATTR_FILE) : ''
  const bySource = new Map()
  const byWorkspace = new Map()
  let dirty = false
  let saveTimer = null
  let loaded = false
  let loadPromise = null

  function mergeLoaded (map, arr) {
    for (const r of Array.isArray(arr) ? arr : []) {
      if (!r?.key) continue
      const k = String(r.key).slice(0, 48)
      const cur = map.get(k)
      if (!cur) {
        map.set(k, {
          key: k,
          requests: Math.max(0, Number(r.requests) || 0),
          failures: Math.max(0, Number(r.failures) || 0),
          promptTokens: Math.max(0, Number(r.promptTokens) || 0),
          cachedTokens: Math.max(0, Number(r.cachedTokens) || 0),
          outputTokens: Math.max(0, Number(r.outputTokens) || 0),
          estCredits: Math.max(0, Number(r.estCredits) || 0),
          lastAt: Math.max(0, Number(r.lastAt) || 0),
        })
      } else {
        cur.requests += Math.max(0, Number(r.requests) || 0)
        cur.failures += Math.max(0, Number(r.failures) || 0)
        cur.promptTokens += Math.max(0, Number(r.promptTokens) || 0)
        cur.cachedTokens += Math.max(0, Number(r.cachedTokens) || 0)
        cur.outputTokens += Math.max(0, Number(r.outputTokens) || 0)
        cur.estCredits = Math.round((cur.estCredits + Math.max(0, Number(r.estCredits) || 0)) * 10000) / 10000
        cur.lastAt = Math.max(cur.lastAt, Number(r.lastAt) || 0)
      }
    }
  }

  function bump (map, key, { promptTokens, cachedTokens, outputTokens, estCredits, failed }) {
    const k = String(key || 'default').slice(0, 48)
    let r = map.get(k)
    if (!r) {
      if (map.size >= 64) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
      }
      r = { key: k, requests: 0, failures: 0, promptTokens: 0, cachedTokens: 0, outputTokens: 0, estCredits: 0, lastAt: 0 }
      map.set(k, r)
    }
    r.requests += 1
    if (failed) r.failures += 1
    r.promptTokens += Math.max(0, Number(promptTokens) || 0)
    r.cachedTokens += Math.max(0, Number(cachedTokens) || 0)
    r.outputTokens += Math.max(0, Number(outputTokens) || 0)
    r.estCredits = Math.round((r.estCredits + Math.max(0, Number(estCredits) || 0)) * 10000) / 10000
    r.lastAt = Date.now()
  }

  async function ensureLoaded () {
    if (loaded || !filePath) return
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const doc = await readJsonSafe(filePath, null)
          if (doc && typeof doc === 'object') {
            mergeLoaded(bySource, doc.bySource)
            mergeLoaded(byWorkspace, doc.byWorkspace)
          }
          loaded = true
        } catch { /* retry next call */ } finally {
          loadPromise = null
        }
      })()
    }
    return loadPromise
  }

  async function flush () {
    await ensureLoaded()
    if (!dirty || !filePath) return
    dirty = false
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    await writeJsonAtomic(filePath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      bySource: Array.from(bySource.values()),
      byWorkspace: Array.from(byWorkspace.values()),
    }).catch(() => {})
  }

  function scheduleFlush () {
    dirty = true
    if (saveTimer || !filePath) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      void flush()
    }, 3000)
    saveTimer.unref?.()
  }

  function record ({ source = 'dsh', workspace = 'default', promptTokens = 0, cachedTokens = 0, outputTokens = 0, creditMultiplier = 0, failed = false }) {
    const mult = Number(creditMultiplier) > 0 ? Number(creditMultiplier) : 0
    const estCredits = (((Number(promptTokens) || 0) + (Number(outputTokens) || 0) * 3) / 100_000) * mult
    bump(bySource, source, { promptTokens, cachedTokens, outputTokens, estCredits, failed })
    bump(byWorkspace, workspace, { promptTokens, cachedTokens, outputTokens, estCredits, failed })
    scheduleFlush()
  }

  async function getReport () {
    await ensureLoaded()
    const sortDesc = (arr) => arr.sort((a, b) => (b.estCredits - a.estCredits) || ((b.promptTokens + b.outputTokens) - (a.promptTokens + a.outputTokens)))
    return {
      ok: true,
      bySource: sortDesc(Array.from(bySource.values())),
      byWorkspace: sortDesc(Array.from(byWorkspace.values())),
    }
  }

  async function clear () {
    await ensureLoaded()
    bySource.clear()
    byWorkspace.clear()
    dirty = true
    await flush()
    return { ok: true, cleared: true }
  }

  function dispose () {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    if (dirty && filePath) return flush()
    return Promise.resolve()
  }

  return { ensureLoaded, record, getReport, clear, flush, dispose }
}

/* ───────── 2) 临时内存请求回放与 Prompt Diff 沙盒（默认关闭、绝不落盘） ───────── */

export function createTraceReplaySandbox ({ capacity = 5, maxEntryBytes = 32768 } = {}) {
  let enabled = false
  const entries = [] // newest first

  function setEnabled (val) {
    enabled = val === true
    if (!enabled) entries.length = 0
    return { ok: true, enabled, count: entries.length }
  }

  function capture ({ id = '', requestedModel = '', model = '', payload = null, status = 0, responsePreview = '', error = '' }) {
    if (!enabled || !payload || typeof payload !== 'object') return false
    let payloadStr = ''
    try { payloadStr = JSON.stringify(payload) } catch { return false }
    if (payloadStr.length > maxEntryBytes) return false
    const cloned = JSON.parse(payloadStr)
    const item = {
      id: String(id || `rp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
      ts: Date.now(),
      requestedModel: String(requestedModel || cloned.model || ''),
      model: String(model || requestedModel || cloned.model || ''),
      status: Number(status) || 0,
      payload: cloned,
      responsePreview: String(responsePreview || '').slice(0, 1500),
      error: String(error || '').slice(0, 200),
    }
    entries.unshift(item)
    while (entries.length > capacity) entries.pop()
    return true
  }

  function list () {
    return {
      ok: true,
      enabled,
      capacity,
      items: entries.map((x) => ({
        id: x.id,
        ts: x.ts,
        requestedModel: x.requestedModel,
        model: x.model,
        status: x.status,
        messageCount: Array.isArray(x.payload?.messages) ? x.payload.messages.length : 0,
        temperature: x.payload?.temperature ?? null,
        responsePreview: x.responsePreview,
        error: x.error,
      })),
    }
  }

  function clear () {
    entries.length = 0
    return { ok: true, cleared: true }
  }

  async function replay ({ id, models = [], systemOverride = undefined, temperatureOverride = undefined, maxTokensOverride = undefined, gatewayPort, gatewayKey, timeoutMs = 30000 }) {
    const src = entries.find((x) => x.id === id)
    if (!src) throw new Error('未找到对应的临时回放记录（可能已过期或已关闭录制）')
    if (!gatewayPort || !gatewayKey) throw new Error('本机网关尚未就绪')
    const targetModels = [...new Set((Array.isArray(models) && models.length ? models : [src.model]).map((m) => String(m || '').trim()).filter(Boolean))].slice(0, 3)
    const results = await Promise.all(targetModels.map(async (model) => {
      const p = JSON.parse(JSON.stringify(src.payload))
      p.model = model
      p.stream = false
      if (systemOverride !== undefined && systemOverride !== '') {
        if (Array.isArray(p.messages) && p.messages[0]?.role === 'system') p.messages[0].content = String(systemOverride)
        else p.messages = [{ role: 'system', content: String(systemOverride) }, ...(Array.isArray(p.messages) ? p.messages : [])]
      }
      if (temperatureOverride !== undefined && temperatureOverride !== null && temperatureOverride !== '') {
        p.temperature = Number(temperatureOverride)
      }
      if (maxTokensOverride !== undefined && maxTokensOverride !== null && maxTokensOverride !== '') {
        p.max_tokens = Math.max(16, Math.min(2048, Number(maxTokensOverride)))
      }
      const t0 = Date.now()
      try {
        const resp = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${gatewayKey}`,
            'X-Dmp-Replay': '1',
          },
          body: JSON.stringify(p),
          signal: AbortSignal.timeout(timeoutMs),
        })
        const txt = await resp.text()
        let content = ''
        let usage = null
        try {
          const j = JSON.parse(txt)
          content = String(j?.choices?.[0]?.message?.content || '')
          usage = j?.usage || null
        } catch { content = txt.slice(0, 1500) }
        return { model, ok: resp.ok, status: resp.status, totalMs: Date.now() - t0, content: content.slice(0, 2000), usage }
      } catch (e) {
        return { model, ok: false, status: 502, totalMs: Date.now() - t0, content: '', error: String(e?.message || e) }
      }
    }))
    return { ok: true, sourceId: id, results }
  }

  return { isEnabled: () => enabled, setEnabled, capture, list, clear, replay }
}

/* ───────── 3) 系统原生低打扰通知（Windows Toast Alerts，限频） ───────── */

const NOTIFY_FILE = 'notifications.json'
const TOAST_PS_SCRIPT = [
  "$title = $env:DMP_TOAST_TITLE",
  "$body = $env:DMP_TOAST_BODY",
  "if (-not $title) { exit 0 }",
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
  "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null",
  "$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "$nodes = $xml.GetElementsByTagName('text')",
  "$nodes.Item(0).AppendChild($xml.CreateTextNode($title)) > $null",
  "$nodes.Item(1).AppendChild($xml.CreateTextNode($body)) > $null",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('DSH Model Providers').Show($toast)",
].join('; ')

export function normalizeNotifyConfig (raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const ev = s.events && typeof s.events === 'object' ? s.events : {}
  return {
    enabled: s.enabled === true,
    minIntervalMin: Math.max(1, Math.min(120, Math.round(Number(s.minIntervalMin) || 5))),
    events: {
      expiringCredit: ev.expiringCredit !== false,
      budgetAlert: ev.budgetAlert !== false,
      rateDrift: ev.rateDrift !== false,
      checkinVerify: ev.checkinVerify !== false,
    },
  }
}

export function createNativeNotifier ({ modelHome = '', execImpl = execFile, platform = process.platform } = {}) {
  const filePath = modelHome ? join(modelHome, NOTIFY_FILE) : ''
  let config = normalizeNotifyConfig({})
  let loaded = false
  let loadPromise = null
  const lastSent = new Map()
  const history = []

  async function ensureLoaded () {
    if (loaded || !filePath) return config
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const doc = await readJsonSafe(filePath, {})
          config = normalizeNotifyConfig(doc)
          loaded = true
        } catch { /* retry next call */ } finally {
          loadPromise = null
        }
        return config
      })()
    }
    return loadPromise
  }

  async function notify ({ kind = 'general', dedupeKey = '', title = '', body = '', force = false, now = Date.now() } = {}) {
    await ensureLoaded()
    if (!force && !config.enabled) return { sent: false, reason: 'disabled' }
    if (!force && kind !== 'general' && config.events[kind] === false) return { sent: false, reason: 'kind_disabled' }
    const key = dedupeKey || `${kind}:${title}`
    const cooldownMs = config.minIntervalMin * 60_000
    const prev = lastSent.get(key) || 0
    if (!force && prev && (now - prev) < cooldownMs) return { sent: false, reason: 'throttled' }
    for (const [k, ts] of lastSent.entries()) {
      if ((now - ts) >= cooldownMs) lastSent.delete(k)
    }
    if (lastSent.has(key)) lastSent.delete(key)
    while (lastSent.size >= 256) {
      const oldest = lastSent.keys().next().value
      if (oldest !== undefined) lastSent.delete(oldest)
      else break
    }
    lastSent.set(key, now)
    const cleanTitle = String(title || 'DSH Model Providers').slice(0, 80)
    const cleanBody = String(body || '').slice(0, 220)
    history.unshift({ ts: now, kind, title: cleanTitle, body: cleanBody })
    if (history.length > 20) history.pop()
    if (platform !== 'win32') return { sent: true, simulated: true, title: cleanTitle, body: cleanBody }
    return new Promise((resolve) => {
      try {
        execImpl(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', TOAST_PS_SCRIPT],
          {
            windowsHide: true,
            timeout: 8000,
            env: { ...process.env, DMP_TOAST_TITLE: cleanTitle, DMP_TOAST_BODY: cleanBody },
          },
          (err) => resolve({ sent: !err, ...(err ? { error: String(err.message || err).slice(0, 120) } : {}) }),
        )
      } catch (e) {
        resolve({ sent: false, error: String(e?.message || e) })
      }
    })
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    const mergedEvents = { ...config.events, ...(patch?.events && typeof patch.events === 'object' ? patch.events : {}) }
    config = normalizeNotifyConfig({ ...config, ...(patch && typeof patch === 'object' ? patch : {}), events: mergedEvents })
    if (filePath) await writeJsonAtomic(filePath, config)
    return config
  }

  async function getStatus () {
    await ensureLoaded()
    return { ok: true, config, history: history.slice(0, 10) }
  }

  return { ensureLoaded, notify, updateConfig, getStatus, getConfig: () => config }
}
