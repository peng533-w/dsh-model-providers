// core/providers/declarative-cdp.js — 声明式通用网页 CDP 接入框架（零第三方依赖）
//
// 安全与隐私约束：
//   · 仅连接 127.0.0.1 回环 CDP 端口，严禁放宽 origins 或静默扫端口；
//   · Profile JSON 只允许 CSS 选择器字符串，绝不允许自定义 JS 表达式；所有选择器经 JSON.stringify 安全注入固定 DOM 模板；
//   · 遇到人机验证（CAPTCHA）立即只读返回 503 verify_required，绝不自动点击或绕过；
//   · 基于 core/providers/cdp-bridge-common.js 复用互斥队列、提示词净化、tools-over-text 与流式 SSE 写出。
import { join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from '../store.js'
import {
  sleepAbort,
  cdpListOnPort,
  cdpTargetWsUrl,
  connectCdpSocket,
  createMutexQueue,
  sanitizeCdpSystemText,
  buildCdpTurnPrompt,
  normalizeCdpTools,
  validateEmulatedToolRequest,
  parseEmulatedToolCalls,
  createToolAwareDeltaFilter,
  makeChatSseWriter,
  writeChatTextResponse,
} from './cdp-bridge-common.js'

const PROFILES_FILE = 'web-cdp-profiles.json'
const PROFILE_ID_RE = /^[a-z0-9-]{2,24}$/
const SAFE_SELECTOR_RE = /^[A-Za-z0-9\u4e00-\u9fff_\-.,#:[\]="'>~+*()\s/\\]+$/

export const DEFAULT_WEB_CDP_TEMPLATES = Object.freeze([
  {
    id: 'kimi-web-template',
    label: 'Kimi 网页模板（默认关闭）',
    enabled: false,
    port: 9235,
    urlOrigin: 'https://kimi.moonshot.cn',
    models: ['kimi-web'],
    emulateTools: true,
    selectors: {
      input: 'div[contenteditable="true"], textarea',
      sendBtn: 'button[type="submit"], button[aria-label*="发送"]',
      stopBtn: 'button[aria-label*="停止"]',
      assistantMsg: '[class*="markdown"]',
      verifyModal: '[class*="captcha"], iframe[src*="captcha"]',
    },
  },
  {
    id: 'qwen-web-template',
    label: '通义千问网页模板（默认关闭）',
    enabled: false,
    port: 9236,
    urlOrigin: 'https://tongyi.aliyun.com',
    models: ['qwen-web'],
    emulateTools: true,
    selectors: {
      input: 'textarea, div[contenteditable="true"]',
      sendBtn: 'button[type="submit"]',
      stopBtn: 'button[class*="stop"]',
      assistantMsg: '[class*="markdown"]',
      verifyModal: '[class*="captcha"], iframe[src*="captcha"]',
    },
  },
])

function sanitizeCssSelector (raw, fallback = '') {
  const s = String(raw ?? fallback).trim()
  if (!s) return ''
  if (s.length > 160) throw new Error(`CSS 选择器过长（>${160} 字符）`)
  if (/[\r\n`$;{}<>]/.test(s)) throw new Error('CSS 选择器包含非法字符')
  if (/\b(?:javascript|eval|Function|window|document|fetch|import)\b/i.test(s)) {
    throw new Error('CSS 选择器不允许包含脚本关键词')
  }
  if (!SAFE_SELECTOR_RE.test(s)) throw new Error('CSS 选择器格式不合法')
  return s
}

function isLoopbackHost (rawHost) {
  const h = String(rawHost || '').toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0' || h.startsWith('127.')
}

function validateUrlOrigin (raw) {
  const s = String(raw || '').trim()
  let u
  try { u = new URL(s) } catch { throw new Error('urlOrigin 必须是合法 URL') }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('urlOrigin 仅支持 https/http')
  if (u.username || u.password) throw new Error('urlOrigin 不允许包含用户名或密码')
  if (isLoopbackHost(u.hostname)) {
    throw new Error('urlOrigin 请填写目标网页公网域名')
  }
  return u.origin
}

export function normalizeWebCdpProfile (raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const id = String(s.id || '').trim().toLowerCase()
  if (!PROFILE_ID_RE.test(id)) throw new Error('Profile ID 仅允许小写字母、数字与连字符（2–24 位）')
  const port = Number(s.port)
  if (!Number.isInteger(port) || port < 9222 || port > 65535) {
    throw new Error('CDP 端口必须在 9222–65535 之间')
  }
  const urlOrigin = validateUrlOrigin(s.urlOrigin)
  const rawModels = Array.isArray(s.models) ? s.models : String(s.models || '').split(/[\n,]+/)
  const models = [...new Set(rawModels.map((m) => String(m || '').trim()).filter((m) => m && m.length <= 80))].slice(0, 20)
  if (!models.length) throw new Error('至少需要配置 1 个模型名')
  const sel = s.selectors && typeof s.selectors === 'object' ? s.selectors : {}
  const selectors = {
    input: sanitizeCssSelector(sel.input, 'textarea, div[contenteditable="true"]'),
    sendBtn: sanitizeCssSelector(sel.sendBtn, 'button[type="submit"]'),
    stopBtn: sanitizeCssSelector(sel.stopBtn, ''),
    assistantMsg: sanitizeCssSelector(sel.assistantMsg, '[class*="markdown"]'),
    verifyModal: sanitizeCssSelector(sel.verifyModal, '[class*="captcha"]'),
  }
  if (!selectors.input || !selectors.assistantMsg) {
    throw new Error('input 与 assistantMsg CSS 选择器为必填项')
  }
  return {
    id,
    label: String(s.label || id).trim().slice(0, 48) || id,
    enabled: s.enabled === true,
    port,
    urlOrigin,
    models,
    emulateTools: s.emulateTools !== false,
    selectors,
  }
}

export async function readWebCdpProfiles (modelHome) {
  if (!modelHome) return DEFAULT_WEB_CDP_TEMPLATES.map((p) => ({ ...p, selectors: { ...p.selectors }, models: [...p.models] }))
  const doc = await readJsonSafe(join(modelHome, PROFILES_FILE), null)
  const rawList = Array.isArray(doc?.profiles) ? doc.profiles : DEFAULT_WEB_CDP_TEMPLATES
  const out = []
  for (const item of rawList) {
    try { out.push(normalizeWebCdpProfile(item)) } catch { /* skip malformed stored entry */ }
  }
  return out
}

export async function upsertWebCdpProfile (modelHome, raw) {
  const norm = normalizeWebCdpProfile(raw)
  const cur = await readWebCdpProfiles(modelHome)
  const idx = cur.findIndex((p) => p.id === norm.id)
  if (idx >= 0) cur[idx] = norm
  else cur.push(norm)
  await writeJsonAtomic(join(modelHome, PROFILES_FILE), { version: 1, profiles: cur.slice(0, 20) })
  return { ok: true, profile: norm, profiles: cur.slice(0, 20) }
}

export async function deleteWebCdpProfile (modelHome, id) {
  const cleanId = String(id || '').trim().toLowerCase()
  const cur = await readWebCdpProfiles(modelHome)
  const next = cur.filter((p) => p.id !== cleanId)
  await writeJsonAtomic(join(modelHome, PROFILES_FILE), { version: 1, profiles: next })
  return { ok: true, removed: cur.length - next.length, profiles: next }
}

export async function testWebCdpPort (port) {
  const p = Number(port)
  if (!Number.isInteger(p) || p < 9222 || p > 65535) {
    return { ok: false, error: '无效端口（需 9222–65535）' }
  }
  try {
    const r = await fetch(`http://127.0.0.1:${p}/json/version`, { signal: AbortSignal.timeout(2000) })
    if (!r.ok) return { ok: false, port: p, error: `HTTP ${r.status}` }
    const res = await r.json()
    return { ok: true, port: p, browser: res?.Browser || '', protocol: res?.['Protocol-Version'] || '' }
  } catch (e) {
    return { ok: false, port: p, error: String(e?.message || e) }
  }
}

export function deriveProfileIdFromOrigin (origin) {
  try {
    const host = new URL(String(origin || '')).hostname.toLowerCase().replace(/^(?:www|chat|ai)\./, '')
    const slug = host.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/g, '')
    return slug.length >= 2 ? slug : 'web-ai'
  } catch {
    return 'web-ai'
  }
}

function isPublicHttpUrl (raw) {
  try {
    const u = new URL(String(raw || ''))
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    if (u.username || u.password) return null
    if (isLoopbackHost(u.hostname)) return null
    return u
  } catch { return null }
}

export async function listWebCdpTabs (port, { listFn = cdpListOnPort } = {}) {
  const p = Number(port)
  if (!Number.isInteger(p) || p < 9222 || p > 65535) {
    return { ok: false, error: '无效端口（需 9222–65535）', tabs: [] }
  }
  try {
    const list = await listFn(p, 2500)
    const tabs = []
    for (const t of (Array.isArray(list) ? list : [])) {
      if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) continue
      const u = isPublicHttpUrl(t.url)
      if (!u) continue
      tabs.push({
        id: String(t.id || '').slice(0, 80),
        title: String(t.title || u.hostname).trim().slice(0, 60),
        url: u.origin + u.pathname,
        origin: u.origin,
      })
    }
    return { ok: true, port: p, tabs: tabs.slice(0, 20) }
  } catch (e) {
    return { ok: false, port: p, error: String(e?.message || e), tabs: [] }
  }
}

// 固定只读 DOM 探测脚本：绝不点击/输入/读取 Cookie 或对话正文，仅提取语义化 CSS 选择器与元素数量
function buildDetectDomExpr () {
  return `(() => {
    const vh = window.innerHeight || 768;
    const isVis = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 12 || r.height < 12) return false;
      const st = window.getComputedStyle ? window.getComputedStyle(el) : null;
      return !st || (st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0');
    };
    const isSafeVal = (v) => Boolean(v && v.length <= 48 && /^[A-Za-z0-9\\u4e00-\\u9fff_\\-\\s.]+$/.test(v));
    const isHashed = (s) => /[a-f0-9]{7,}|^css-|__[A-Za-z0-9]{5,}/.test(String(s || ''));
    const verifySel = '[class*="captcha"], iframe[src*="captcha"], [id*="captcha"], [class*="geetest"], [class*="cf-turnstile"]';
    const verifyEls = Array.from(document.querySelectorAll(verifySel)).filter(isVis);
    if (verifyEls.length) {
      return { verify: true, origin: location.origin, title: String(document.title || '').slice(0, 60) };
    }
    const buildSel = (el, tagFallback) => {
      const tag = (el.tagName || '').toLowerCase() || tagFallback;
      const tid = el.getAttribute('data-testid');
      if (isSafeVal(tid)) return tag + '[data-testid="' + tid + '"]';
      const id = el.id;
      if (isSafeVal(id) && !isHashed(id) && /^[A-Za-z][A-Za-z0-9_-]{1,36}$/.test(id)) return '#' + id;
      const al = el.getAttribute('aria-label');
      if (isSafeVal(al)) return tag + '[aria-label="' + al + '"]';
      const ph = el.getAttribute('placeholder');
      if (ph && ph.length >= 2 && ph.length <= 20 && isSafeVal(ph)) return tag + '[placeholder*="' + ph.slice(0, 12) + '"]';
      if (el.getAttribute('contenteditable') === 'true') return tag + '[contenteditable="true"]';
      if (el.getAttribute('role') === 'textbox') return '[role="textbox"]';
      if (tag === 'button' && el.getAttribute('type') === 'submit') return 'button[type="submit"]';
      return tagFallback;
    };
    const hintRe = /问|输入|聊|说|发送|消息|ask|prompt|message|chat|type|anything/i;
    const inputs = Array.from(document.querySelectorAll('textarea, div[contenteditable="true"], [role="textbox"]')).filter((el) => {
      if (!isVis(el) || el.disabled || el.readOnly) return false;
      const r = el.getBoundingClientRect();
      return r.width >= 120 && r.height >= 20 && (el.getAttribute('type') || '').toLowerCase() !== 'search';
    });
    let bestIn = null, bestInScore = -1;
    for (const el of inputs) {
      const r = el.getBoundingClientRect();
      let sc = (r.top > vh * 0.45 ? 4 : 1) + Math.min(3, r.width / 250);
      if (el.tagName === 'TEXTAREA' || el.getAttribute('contenteditable') === 'true') sc += 2;
      if (hintRe.test((el.getAttribute('placeholder') || '') + ' ' + (el.getAttribute('aria-label') || ''))) sc += 4;
      if (sc > bestInScore) { bestInScore = sc; bestIn = el; }
    }
    const inputSel = bestIn ? buildSel(bestIn, bestIn.tagName === 'TEXTAREA' ? 'textarea' : 'div[contenteditable="true"]') : '';
    const sendRe = /发送|提交|send|submit/i;
    const stopRe = /停止|终止|暂停|stop|abort/i;
    let sendBtn = null, sendCount = 0;
    if (bestIn) {
      let box = bestIn.parentElement;
      for (let hop = 0; hop < 4 && box && box !== document.body; hop++, box = box.parentElement) {
        const btns = Array.from(box.querySelectorAll('button, [role="button"]')).filter(isVis);
        const hits = btns.filter((b) => b.getAttribute('type') === 'submit' || sendRe.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.innerText || '').slice(0, 12)));
        if (hits.length) { sendBtn = hits[hits.length - 1]; sendCount = hits.length; break; }
      }
    }
    const sendSel = sendBtn ? buildSel(sendBtn, 'button[type="submit"]') : '';
    const allBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVis);
    const stopHits = allBtns.filter((b) => stopRe.test((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.innerText || '').slice(0, 12) + ' ' + (b.className || '')));
    const stopSel = stopHits.length ? buildSel(stopHits[0], 'button[class*="stop"]') : '';
    const msgCandidates = ['[data-message-author-role="assistant"]', '.markdown-body', '[class*="markdown"]', '[class*="assistant"]', '[class*="answer"]', '[class*="prose"]', '[class*="message-content"]', '[class*="reply"]'];
    let msgSel = '', msgCount = 0;
    for (const c of msgCandidates) {
      const list = Array.from(document.querySelectorAll(c)).filter((el) => isVis(el) && String(el.textContent || '').trim().length > 0);
      if (list.length > 0) { msgSel = c; msgCount = list.length; break; }
    }
    return {
      verify: false,
      origin: location.origin,
      title: String(document.title || '').slice(0, 60),
      selectors: { input: inputSel, sendBtn: sendSel, stopBtn: stopSel, assistantMsg: msgSel, verifyModal: verifySel },
      matched: { input: Boolean(inputSel), sendBtn: Boolean(sendSel), stopBtn: Boolean(stopSel), assistantMsg: Boolean(msgSel), verifyModal: true },
      counts: { input: inputs.length, sendBtn: sendCount, stopBtn: stopHits.length, assistantMsg: msgCount },
    };
  })()`
}

function safeOrFallback (raw, fallback) {
  try { return sanitizeCssSelector(raw, fallback) || fallback } catch { return fallback }
}

export async function detectWebCdpProfile ({ port, targetId = '', targetOrigin = '', listFn = cdpListOnPort, connectFn = connectCdpSocket } = {}) {
  const p = Number(port)
  if (!Number.isInteger(p) || p < 9222 || p > 65535) {
    return { ok: false, error: '无效端口（需 9222–65535）' }
  }
  let cdp = null
  try {
    const list = await listFn(p, 3000)
    const pages = (Array.isArray(list) ? list : []).filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl && isPublicHttpUrl(t.url))
    let page = null
    if (targetId) page = pages.find((t) => String(t.id || '') === String(targetId))
    if (!page && targetOrigin) page = pages.find((t) => isPublicHttpUrl(t.url)?.origin === String(targetOrigin))
    if (!page) page = pages[0] || null
    if (!page) {
      return { ok: false, code: 'cdp_target_missing', error: `端口 ${p} 未找到已打开的公网网页标签页，请先登录目标 AI 网页` }
    }
    const pageUrl = isPublicHttpUrl(page.url)
    cdp = connectFn(cdpTargetWsUrl(page, p), { readyTimeoutMs: 4000 })
    await cdp.ready
    await cdp.send('Runtime.enable').catch(() => {})
    const raw = await cdp.evaluate(buildDetectDomExpr())
    if (raw?.verify) {
      return { ok: false, code: 'verify_required', error: '目标页面触发人机验证，请在浏览器手动完成后重试' }
    }
    const origin = isPublicHttpUrl(raw?.origin)?.origin || pageUrl.origin
    const id = deriveProfileIdFromOrigin(origin)
    const title = String(raw?.title || page.title || id).trim().slice(0, 32) || id
    const sel = raw?.selectors || {}
    const profile = normalizeWebCdpProfile({
      id,
      label: `${title}（自动识别）`.slice(0, 48),
      enabled: false,
      port: p,
      urlOrigin: origin,
      models: [id],
      emulateTools: true,
      selectors: {
        input: safeOrFallback(sel.input, 'textarea, div[contenteditable="true"]'),
        sendBtn: safeOrFallback(sel.sendBtn, 'button[type="submit"], button[aria-label*="发送"]'),
        stopBtn: safeOrFallback(sel.stopBtn, 'button[aria-label*="停止"], button[aria-label*="Stop"], button[class*="stop"]'),
        assistantMsg: safeOrFallback(sel.assistantMsg, '[class*="markdown"]'),
        verifyModal: safeOrFallback(sel.verifyModal, '[class*="captcha"], iframe[src*="captcha"]'),
      },
    })
    const matched = raw?.matched || {}
    const warns = []
    if (!matched.input) warns.push('未精准命中输入框（已填通用兜底选择器）')
    if (!matched.assistantMsg) warns.push('当前页面暂无 AI 回复，建议发一句测试回复后再重扫以精准识别 assistantMsg')
    return { ok: true, profile, matched, counts: raw?.counts || {}, ...(warns.length ? { warning: warns.join('；') } : {}) }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  } finally {
    try { cdp?.close?.() } catch { /* ignore */ }
  }
}

export function loadWebCdpGatewayEntriesSync (modelHome, readJsonSyncFn) {
  if (!modelHome || typeof readJsonSyncFn !== 'function') return []
  const doc = readJsonSyncFn(join(modelHome, PROFILES_FILE), null)
  const rawList = Array.isArray(doc?.profiles) ? doc.profiles : []
  const entries = []
  for (const raw of rawList) {
    let prof
    try { prof = normalizeWebCdpProfile(raw) } catch { continue }
    if (!prof.enabled) continue
    const provName = `webcdp-${prof.id}`
    entries.push({
      name: provName,
      label: prof.label,
      displayPrefix: prof.label,
      isChannel: true,
      adapterName: 'declarative-cdp',
      forceStream: false,
      baseUrl: `http://127.0.0.1:${prof.port}`,
      key: '',
      webCdpProfile: prof,
      models: prof.models.map((m) => ({
        raw: m,
        alias: `${provName}/${m}`,
        displayName: `${prof.label} · ${m}`,
      })),
    })
  }
  return entries
}

const portQueues = new Map()
function getPortQueue (port) {
  let q = portQueues.get(port)
  if (!q) {
    q = createMutexQueue()
    portQueues.set(port, q)
  }
  return q
}

function buildStateExpr (selectors) {
  return `(() => {
    const selVerify = ${JSON.stringify(selectors.verifyModal || '')};
    const selStop = ${JSON.stringify(selectors.stopBtn || '')};
    const selMsg = ${JSON.stringify(selectors.assistantMsg || '')};
    const selInput = ${JSON.stringify(selectors.input || '')};
    const verify = selVerify ? Boolean(document.querySelector(selVerify)) : false;
    const stopEl = selStop ? document.querySelector(selStop) : null;
    const msgs = selMsg ? Array.from(document.querySelectorAll(selMsg)) : [];
    const lastText = msgs.length ? String(msgs[msgs.length - 1].innerText || msgs[msgs.length - 1].textContent || '').trim() : '';
    const hasInput = selInput ? Boolean(document.querySelector(selInput)) : false;
    return { verify, running: Boolean(stopEl), msgCount: msgs.length, lastText, hasInput };
  })()`
}

function buildInjectAndSendExpr (selectors, promptText) {
  return `(() => {
    const selInput = ${JSON.stringify(selectors.input)};
    const selSend = ${JSON.stringify(selectors.sendBtn || '')};
    const text = ${JSON.stringify(promptText)};
    const el = document.querySelector(selInput);
    if (!el) return { ok: false, error: 'input_not_found' };
    el.focus();
    if ('value' in el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, text); else el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
    }
    const btn = selSend ? document.querySelector(selSend) : null;
    if (btn && !btn.disabled) { btn.click(); return { ok: true, method: 'click' }; }
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    return { ok: true, method: 'enter' };
  })()`
}

export async function serveDeclarativeCdpChat ({ payload, entry, model, res, writeJson, signal, touch }) {
  const prof = entry?.webCdpProfile
  if (!prof) {
    return writeJson(res, 503, { error: { code: 'profile_missing', message: '未找到声明式 Web-CDP Profile 配置' } })
  }
  if (signal?.aborted) {
    return writeJson(res, 499, { error: { code: 'aborted', message: '请求已取消' } })
  }
  const wantStream = payload?.stream === true
  const toolCheck = validateEmulatedToolRequest(payload, { emulateTools: prof.emulateTools === true })
  if (toolCheck.unsupported) {
    return writeJson(res, 400, {
      error: {
        code: 'tools_not_supported',
        message: `${prof.label} 不支持当前工具调用请求（${toolCheck.reason}）`,
      },
    })
  }
  const normToolsInfo = prof.emulateTools
    ? normalizeCdpTools(payload?.tools, { toolChoice: payload?.tool_choice })
    : { tools: [], allowedNames: new Set() }
  const rawTools = toolCheck.normTools || normToolsInfo.tools
  const allowedNames = toolCheck.allowedNames || normToolsInfo.allowedNames
  const hasTools = prof.emulateTools && payload?.tool_choice !== 'none' && (
    rawTools.length > 0 ||
    (Array.isArray(payload?.messages) && payload.messages.some((m) => m?.role === 'tool' || (m?.role === 'assistant' && Array.isArray(m?.tool_calls) && m.tool_calls.length > 0)))
  )
  const { prompt } = buildCdpTurnPrompt(payload?.messages, {
    sanitizeSystem: (raw) => sanitizeCdpSystemText(raw, { bridgeNote: '当前通过受控声明式网页桥接对话。' }),
    emulateTools: hasTools,
    tools: hasTools ? payload?.tools : null,
    toolChoice: payload?.tool_choice || null,
  })
  if (!prompt.trim()) {
    return writeJson(res, 400, { error: { code: 'empty_prompt', message: '请求消息为空' } })
  }

  try {
    return await getPortQueue(prof.port).withLock(async () => {
      let cdp = null
      let sse = null
      try {
        const list = await cdpListOnPort(prof.port, 3000)
        const page = list.find((t) => {
          if (!t || t.type !== 'page' || !t.webSocketDebuggerUrl) return false
          try { return new URL(String(t.url || '')).origin === prof.urlOrigin } catch { return false }
        })
        if (!page) {
          return writeJson(res, 503, { error: { code: 'cdp_target_missing', message: `未在端口 ${prof.port} 找到 ${prof.urlOrigin} 标签页，请先打开对应网页` } })
        }
        cdp = connectCdpSocket(cdpTargetWsUrl(page, prof.port), { readyTimeoutMs: 4000 })
        await cdp.ready
        await cdp.send('Runtime.enable').catch(() => {})
        const evalJs = (expression) => cdp.evaluate(expression)
        const before = await evalJs(buildStateExpr(prof.selectors))
        if (before?.verify) {
          return writeJson(res, 503, { error: { code: 'verify_required', message: `${prof.label} 触发人机验证，请在浏览器窗口手动完成后重试` } })
        }
        const sent = await evalJs(buildInjectAndSendExpr(prof.selectors, prompt))
        if (!sent?.ok) {
          return writeJson(res, 503, { error: { code: sent?.error || 'send_failed', message: `${prof.label} 页面输入框未就绪，请检查选择器配置` } })
        }

        const modelName = model?.alias || `${entry.name}/${prof.models[0]}`
        sse = wantStream ? makeChatSseWriter(res, modelName) : null
        const filter = (sse && hasTools) ? createToolAwareDeltaFilter((clean) => sse.writeDelta(clean)) : null
        let emittedText = ''
        let lastText = ''
        let stableRounds = 0
        const started = Date.now()
        while (Date.now() - started < 120_000 && !signal?.aborted) {
          if (!(await sleepAbort(500, signal))) break
          touch?.()
          const st = await evalJs(buildStateExpr(prof.selectors))
          if (st?.verify) {
            if (sse?.started) {
              sse.abort({ code: 'verify_required', message: `${prof.label} 触发人机验证，请手动完成后重试` })
              return
            }
            return writeJson(res, 503, { error: { code: 'verify_required', message: `${prof.label} 触发人机验证，请手动完成后重试` } })
          }
          const curText = (st?.msgCount > (before?.msgCount || 0) || (st?.lastText && st.lastText !== before?.lastText)) ? String(st.lastText || '') : ''
          if (curText && curText.length >= lastText.length && curText !== lastText) {
            lastText = curText
            stableRounds = 0
            if (sse) {
              if (filter) {
                filter.push(lastText)
              } else if (lastText.startsWith(emittedText) && lastText.length > emittedText.length) {
                sse.writeDelta(lastText.slice(emittedText.length))
                emittedText = lastText
              }
            }
          } else if (lastText && !st?.running) {
            stableRounds += 1
            if (stableRounds >= 3) break
          }
        }
        if (signal?.aborted) {
          if (sse?.started) { sse.abort({ code: 'aborted', message: '请求已取消' }); return }
          return writeJson(res, 499, { error: { code: 'aborted', message: '请求已取消' } })
        }
        if (!lastText) {
          if (sse?.started) {
            sse.abort({ code: 'gateway_timeout', message: `${prof.label} 等待回复超时（未收到内容）` })
            return
          }
          return writeJson(res, 504, { error: { code: 'gateway_timeout', message: `${prof.label} 等待回复超时（未收到内容）` } })
        }
        const parsedCalls = hasTools ? parseEmulatedToolCalls(lastText, allowedNames) : { toolCalls: [], content: lastText }
        if (sse) {
          const finalContent = parsedCalls.toolCalls.length > 0 ? parsedCalls.content : lastText
          const already = filter ? filter.getStreamedContent() : emittedText
          const remaining = !already ? finalContent : (finalContent.startsWith(already) ? finalContent.slice(already.length) : '')
          if (parsedCalls.toolCalls.length > 0) sse.finish({ remaining, toolCalls: parsedCalls.toolCalls })
          else sse.finish({ remaining })
          return
        }
        return writeChatTextResponse(res, writeJson, modelName, false, parsedCalls.content, undefined, null, parsedCalls.toolCalls)
      } catch (e) {
        if (sse?.started) {
          sse.abort({ code: 'web_cdp_error', message: String(e?.message || e) })
          return
        }
        if (!res.headersSent) {
          return writeJson(res, 502, { error: { code: 'web_cdp_error', message: String(e?.message || e) } })
        }
        try { res.end() } catch { /* ignore */ }
      } finally {
        try { cdp?.close?.() } catch { /* ignore */ }
      }
    }, signal)
  } catch (e) {
    if (e?.name === 'AbortError' || signal?.aborted) {
      if (!res.headersSent) return writeJson(res, 499, { error: { code: 'aborted', message: '请求已取消' } })
      try { res.end() } catch { /* ignore */ }
      return
    }
    if (!res.headersSent) return writeJson(res, 502, { error: { code: 'web_cdp_error', message: String(e?.message || e) } })
    try { res.end() } catch { /* ignore */ }
  }
}

export const serve = serveDeclarativeCdpChat

