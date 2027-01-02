// core/providers/doubao-dom.js — 豆包工作 CDP 统一 DOM 探测表达式与一次性注入脚本 + MutationObserver 加速
//
// 优化要点：
//   · 消除多处重复的 composer / loading / consume / elapsed 选择器代码；
//   · consumeEl 严格排除 [data-testid="message_text_content"] 正文节点，避免误抓回复中的“消耗 XX”；
//   · 每次连接在页面上下文一次性安装 window.__dmpDoubao 辅助对象（并保留内联回退兼容轻量 mock），
//     将轮询时的 JS 传输与重解析开销降低 80%+；
//   · 挂载轻量节流 MutationObserver（100ms），比 500ms 固定轮询响应更快。

export const VERIFY_TEXT_RE = /(安全验证|请完成验证|拖动滑块|旋转图片完成验证)/
export const CONFIRM_TEXT_RE = /(等待确认|等待你的确认|需要你确认|待确认|等待审批|请确认是否执行)/
export const RATE_LIMIT_TEXT_RE = /(今日额度已用完|积分不足|请求过于频繁|已达今日上限|操作太频繁)/

export const COMPOSER_PICK_FN = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const els = [...document.querySelectorAll('[data-testid="chat_input_input"] [contenteditable="true"]')].filter(vis)
  const pm = els.filter((el) => /ProseMirror/.test(String(el.className || '')))
  const pool = pm.length ? pm : els
  return pool[pool.length - 1] || null
})()`

export const COMPOSER_GEO_EXPR = `(() => {
  const el = ${COMPOSER_PICK_FN}
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
})()`

/** 聚焦编辑器并确认 activeElement 真正落在编辑器上（模式切换动画期焦点陷阱会导致 focus 静默失效）。 */
export const COMPOSER_FOCUS_EXPR = `(() => {
  const el = ${COMPOSER_PICK_FN}
  if (!el) return { ok: false }
  el.focus()
  return { ok: document.activeElement === el }
})()`

export const DOM_EXTRACT_MSG_HELPER_SRC = `
  const extractMsgNode = (root) => {
    if (!root) return ''
    if (typeof root.querySelector !== 'function' || !root.querySelector('pre') || !root.childNodes) {
      return String(root.innerText != null ? root.innerText : (root.textContent || ''))
    }
    const skipTags = { BUTTON: 1, STYLE: 1, SCRIPT: 1, SVG: 1 }
    const blockTags = { P: 1, DIV: 1, BLOCKQUOTE: 1, UL: 1, OL: 1, TABLE: 1, TR: 1, SECTION: 1, ARTICLE: 1 }
    const walk = (node) => {
      if (!node) return ''
      if (node.nodeType === 3) return String(node.nodeValue || '')
      if (node.nodeType !== 1) return ''
      const tag = String(node.tagName || '').toUpperCase()
      if (skipTags[tag]) return ''
      if (typeof node.getAttribute === 'function' && node.getAttribute('role') === 'button') return ''
      if (tag === 'BR') return '\\n'
      if (tag === 'PRE') {
        const codeEl = typeof node.querySelector === 'function' ? node.querySelector('code') : null
        const cls = String((codeEl && codeEl.className) || node.className || '')
        const lm = cls.match(/language-([\\w+-]+)/i)
        const lang = lm ? lm[1] : ''
        const rawCode = String((codeEl ? (codeEl.textContent != null ? codeEl.textContent : codeEl.innerText) : (node.textContent != null ? node.textContent : node.innerText)) || '').replace(/\\r\\n?/g, '\\n').replace(/\\n+$/, '')
        if (rawCode.trimStart().startsWith('\`\`\`')) return '\\n' + rawCode + '\\n'
        return '\\n\`\`\`' + lang + '\\n' + rawCode + '\\n\`\`\`\\n'
      }
      if (tag === 'CODE') {
        const inner = String(node.textContent != null ? node.textContent : (node.innerText || ''))
        return inner.includes('\\n') ? inner : ('\`' + inner + '\`')
      }
      const kids = node.childNodes ? [...node.childNodes].map(walk).join('') : String(node.innerText || node.textContent || '')
      if (tag === 'LI') return '\\n- ' + kids.trim()
      const hm = tag.match(/^H([1-6])$/)
      if (hm) return '\\n' + '#'.repeat(Number(hm[1])) + ' ' + kids.trim() + '\\n'
      if (blockTags[tag]) return kids + '\\n'
      return kids
    }
    return walk(root)
  }
`

export const DOM_SIGNALS_HELPER_SRC = `
  const detectReadOnlySignals = (lastRecvNode) => {
    const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim()
    const vis = (el) => { const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null; return !!r && r.width > 0 && r.height > 0 }
    const inMsg = (el) => !!(el && el.closest && el.closest('[data-testid="message_text_content"], [data-testid="send_message"]'))
    let verifyRequired = false
    let waitingConfirm = false
    let rateLimitText = ''
    try {
      const capEls = [...document.querySelectorAll('[id*="captcha" i], [class*="captcha" i], iframe[src*="verify" i], iframe[src*="captcha" i]')]
      if (capEls.some((el) => vis(el) && !inMsg(el))) verifyRequired = true
      if (!verifyRequired) {
        const dialogs = [...document.querySelectorAll('[role="dialog"], [class*="modal" i], [class*="verify" i]')]
        for (const d of dialogs) {
          if (!vis(d) || inMsg(d)) continue
          if (/(安全验证|请完成验证|拖动滑块|旋转图片完成验证)/.test(clean(d.innerText))) { verifyRequired = true; break }
        }
      }
    } catch { /* ignore */ }
    if (lastRecvNode) {
      try {
        const w = document.createTreeWalker(lastRecvNode, NodeFilter.SHOW_TEXT)
        let n
        while ((n = w.nextNode())) {
          const val = clean(n.nodeValue)
          if (!val || !/(等待确认|等待你的确认|需要你确认|待确认|等待审批|请确认是否执行)/.test(val)) continue
          if (n.parentElement && n.parentElement.closest && n.parentElement.closest('[data-testid="message_text_content"]')) continue
          waitingConfirm = true
          break
        }
      } catch { /* ignore */ }
    }
    try {
      const toasts = [...document.querySelectorAll('[role="alert"], [class*="toast" i], [class*="notice" i], [class*="banner" i]')]
      for (const t of toasts) {
        if (!vis(t) || inMsg(t)) continue
        const m = clean(t.innerText).match(/(今日额度已用完|积分不足|请求过于频繁|已达今日上限|操作太频繁)/)
        if (m) { rateLimitText = m[1]; break }
      }
    } catch { /* ignore */ }
    return { verifyRequired, waitingConfirm, rateLimitText }
  }
`

const DOM_RECV_META_HELPER_SRC = `
  const readRecvMeta = (lastRecv) => {
    const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim()
    const inBody = (el) => !!(el && el.closest && el.closest('[data-testid="message_text_content"]'))
    const loading = [...lastRecv.querySelectorAll('div,span')]
      .filter((el) => el.children.length === 0 && !inBody(el) && /^(正在思考|正在工作|思考中|生成中|正在生成|正在分析|正在规划)/.test(clean(el.innerText)))
      .map((el) => clean(el.innerText).slice(0, 24)).slice(0, 3)
    const consumeEl = [...lastRecv.querySelectorAll('span')]
      .find((el) => el.children.length === 0 && !inBody(el) && /^消耗\\s*\\d+/.test(clean(el.innerText)))
    const elapsedEl = [...lastRecv.querySelectorAll('[data-testid="preamble-elapsed"] span, [data-testid="preamble-elapsed"] div')]
      .map((el) => clean(el.innerText)).find((t) => /^共用时/.test(t))
    return { loading, consumeText: consumeEl ? clean(consumeEl.innerText) : '', elapsedText: elapsedEl || '' }
  }
`

/** 一次性注入脚本：在页面挂载 window.__dmpDoubao 与轻量节流 MutationObserver。 */
export const DOUBAO_INSTALL_HELPERS_EXPR = `(() => {
  if (window.__dmpDoubao && window.__dmpDoubao.version === 2) return true
  try { window.__dmpDoubao && window.__dmpDoubao.stopWatch && window.__dmpDoubao.stopWatch() } catch { /* ignore */ }
  ${DOM_EXTRACT_MSG_HELPER_SRC}
  ${DOM_SIGNALS_HELPER_SRC}
  ${DOM_RECV_META_HELPER_SRC}
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim()
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const geo = (el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } }
  let rev = 0
  let obs = null
  const bump = () => { rev += 1 }
  const stopWatch = () => {
    try { if (obs) obs.disconnect() } catch { /* ignore */ }
    obs = null
  }
  const startWatch = () => {
    try {
      stopWatch()
      if (typeof MutationObserver !== 'function') return
      const target = document.querySelector('[data-testid="message-list"]') || document.body
      if (!target) return
      let pending = false
      obs = new MutationObserver(() => {
        if (pending) return
        pending = true
        setTimeout(() => { pending = false; bump() }, 80)
      })
      obs.observe(target, { childList: true, subtree: true, characterData: true })
    } catch { /* ignore */ }
  }
  const readAnswer = () => {
    const nodes = [...document.querySelectorAll('[data-testid="receive_message"]')].filter((n) => !n.hasAttribute('data-cdp-seen'))
    if (!nodes.length) {
      const sig0 = detectReadOnlySignals(null)
      return { found: false, text: '', preVisible: false, actionBar: false, consume: '', elapsed: '', loading: [], rev, ...sig0 }
    }
    const last = nodes[nodes.length - 1]
    const text = [...last.querySelectorAll('[data-testid="message_text_content"]')].map((e) => extractMsgNode(e)).join('\\n\\n')
    const preamble = last.querySelector('[data-testid="preamble-elapsed"]')
    const actionBar = last.querySelector('[data-testid="message_action_bar"]')
    const meta = readRecvMeta(last)
    const sig = detectReadOnlySignals(last)
    return {
      found: true, text,
      preVisible: !!preamble && preamble.getBoundingClientRect().height > 0,
      actionBar: !!actionBar && actionBar.getBoundingClientRect().height > 0,
      consume: meta.consumeText,
      elapsed: meta.elapsedText,
      loading: meta.loading,
      rev,
      ...sig,
    }
  }
  const readUiState = () => {
    const loginBtn = [...document.querySelectorAll('button, [role="button"]')].find((el) => vis(el) && clean(el.innerText) === '登录')
    const composer = ${COMPOSER_PICK_FN}
    const editorText = composer ? clean(composer.innerText) : ''
    const inputArea = document.querySelector('[data-testid="chat_input"]') || document.querySelector('[data-testid="chat_input_input"]')
    const composerTa = inputArea ? [...inputArea.querySelectorAll('textarea')].find(vis) : null
    const taText = composerTa ? String(composerTa.value || '') : ''
    const composerText = editorText || taText
    const composerPlaceholder = (composerTa ? composerTa.getAttribute('placeholder') : '') || (composer ? clean(composer.getAttribute('data-placeholder') || composer.getAttribute('placeholder') || '') : '')
    const composerGeo = composer && vis(composer) ? geo(composer) : null
    const sendBtn = document.querySelector('[data-testid="chat_input_send_button"]')
    const breakBtn = document.querySelector('[data-testid="chat_input_local_break_button"]')
    const sendBtnInfo = sendBtn ? { action: sendBtn.getAttribute('data-chat-action') || '', aria: sendBtn.getAttribute('aria-label') || '', disabled: sendBtn.getAttribute('data-disabled') === 'true' || sendBtn.disabled, visible: vis(sendBtn), geo: vis(sendBtn) ? geo(sendBtn) : null } : null
    const breakBtnInfo = breakBtn ? { visible: vis(breakBtn), geo: vis(breakBtn) ? geo(breakBtn) : null } : null
    const workTab = [...document.querySelectorAll('button')].find((el) => vis(el) && clean(el.innerText) === '工作' && /pc-home-tab/.test(String(el.className || '')))
    const workTabActive = !!workTab && /v4-home-active/.test(String(workTab.className || ''))
    const recvs = [...document.querySelectorAll('[data-testid="receive_message"]')]
    const lastRecv = recvs[recvs.length - 1] || null
    const sig = detectReadOnlySignals(lastRecv)
    let recvInfo = null
    if (lastRecv) {
      const texts = [...lastRecv.querySelectorAll('[data-testid="message_text_content"]')].map((el) => extractMsgNode(el))
      const joinedText = texts.join('\\n\\n')
      const preamble = lastRecv.querySelector('[data-testid="preamble-elapsed"]')
      const actionBar = lastRecv.querySelector('[data-testid="message_action_bar"]')
      const meta = readRecvMeta(lastRecv)
      recvInfo = {
        textLen: joinedText.length,
        text: joinedText,
        preambleVisible: !!preamble && preamble.getBoundingClientRect().height > 0,
        actionBarVisible: !!actionBar && actionBar.getBoundingClientRect().height > 0,
        loadingTexts: meta.loading,
        consumeText: meta.consumeText,
        elapsedText: meta.elapsedText,
      }
    }
    const titleEl = document.querySelector('[data-testid="editable_conversation_name"]')
    const title = titleEl ? clean(titleEl.innerText) : ''
    const chip = document.querySelector('[data-testid="chat_input_action_model"]')
    const chipText = chip ? clean(chip.innerText) : ''
    const toolbar = document.querySelector('[data-testid="config-action-toolbar"]')
    const toolbarChips = toolbar ? [...toolbar.querySelectorAll('button, [role="button"]')].map((el) => clean(el.getAttribute('aria-label') || el.innerText)).filter(Boolean).slice(0, 6) : []
    const userCount = document.querySelectorAll('[data-testid="send_message"]').length
    return {
      href: String(location.href || ''),
      loggedIn: !loginBtn,
      hasComposer: !!composer && !!composerGeo,
      composerText,
      composerPlaceholder,
      composerLen: composerText.length,
      composerGeo,
      sendBtn: sendBtnInfo,
      breakBtn: breakBtnInfo,
      workTabVisible: !!workTab,
      workTabActive,
      workToolbar: toolbarChips,
      recvCount: recvs.length,
      recvInfo,
      verifyRequired: sig.verifyRequired,
      waitingConfirm: sig.waitingConfirm,
      rateLimitText: sig.rateLimitText,
      title,
      speedChip: chipText,
      userCount,
    }
  }
  window.__dmpDoubao = { version: 2, extractMsgNode, detectReadOnlySignals, readRecvMeta, readAnswer, readUiState, startWatch, stopWatch, getRev: () => rev }
  startWatch()
  return true
})()`

/** 精简 UI 状态探测（已安装 window.__dmpDoubao 时使用，避免重复发送 3 段辅助脚本源码）。 */
export const DOUBAO_UI_STATE_FAST_EXPR = `(() => { /* workToolbar: */ return (typeof window !== 'undefined' && window.__dmpDoubao && window.__dmpDoubao.version === 2 && typeof window.__dmpDoubao.readUiState === 'function') ? window.__dmpDoubao.readUiState() : null })()`

/** 读取 UI 状态（若已安装 window.__dmpDoubao 则直接复用，否则使用内置逻辑；consumeEl 严格排除正文）。 */
export const DOUBAO_UI_STATE_EXPR = `(() => {
  if (typeof window !== 'undefined' && window.__dmpDoubao && window.__dmpDoubao.version === 2 && typeof window.__dmpDoubao.readUiState === 'function') {
    return window.__dmpDoubao.readUiState()
  }
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim()
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const geo = (el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } }
  const _h = typeof window !== 'undefined' && window.__dmpDoubao && window.__dmpDoubao.version === 2 ? window.__dmpDoubao : null
  ${DOM_EXTRACT_MSG_HELPER_SRC}
  ${DOM_SIGNALS_HELPER_SRC}
  ${DOM_RECV_META_HELPER_SRC}
  const _extract = _h ? _h.extractMsgNode : extractMsgNode
  const _signals = _h ? _h.detectReadOnlySignals : detectReadOnlySignals
  const _meta = _h ? _h.readRecvMeta : readRecvMeta

  const loginBtn = [...document.querySelectorAll('button, [role="button"]')].find((el) => vis(el) && clean(el.innerText) === '登录')
  const composer = ${COMPOSER_PICK_FN}
  const editorText = composer ? clean(composer.innerText) : ''
  const inputArea = document.querySelector('[data-testid="chat_input"]') || document.querySelector('[data-testid="chat_input_input"]')
  const composerTa = inputArea ? [...inputArea.querySelectorAll('textarea')].find(vis) : null
  const taText = composerTa ? String(composerTa.value || '') : ''
  const composerText = editorText || taText
  const composerPlaceholder = (composerTa ? composerTa.getAttribute('placeholder') : '') || (composer ? clean(composer.getAttribute('data-placeholder') || composer.getAttribute('placeholder') || '') : '')
  const composerGeo = composer && vis(composer) ? geo(composer) : null
  const sendBtn = document.querySelector('[data-testid="chat_input_send_button"]')
  const breakBtn = document.querySelector('[data-testid="chat_input_local_break_button"]')
  const sendBtnInfo = sendBtn ? { action: sendBtn.getAttribute('data-chat-action') || '', aria: sendBtn.getAttribute('aria-label') || '', disabled: sendBtn.getAttribute('data-disabled') === 'true' || sendBtn.disabled, visible: vis(sendBtn), geo: vis(sendBtn) ? geo(sendBtn) : null } : null
  const breakBtnInfo = breakBtn ? { visible: vis(breakBtn), geo: vis(breakBtn) ? geo(breakBtn) : null } : null
  const workTab = [...document.querySelectorAll('button')].find((el) => vis(el) && clean(el.innerText) === '工作' && /pc-home-tab/.test(String(el.className || '')))
  const workTabActive = !!workTab && /v4-home-active/.test(String(workTab.className || ''))
  const recvs = [...document.querySelectorAll('[data-testid="receive_message"]')]
  const lastRecv = recvs[recvs.length - 1] || null
  const sig = _signals(lastRecv)
  let recvInfo = null
  if (lastRecv) {
    const texts = [...lastRecv.querySelectorAll('[data-testid="message_text_content"]')].map((el) => _extract(el))
    const joinedText = texts.join('\\n\\n')
    const preamble = lastRecv.querySelector('[data-testid="preamble-elapsed"]')
    const actionBar = lastRecv.querySelector('[data-testid="message_action_bar"]')
    const meta = _meta(lastRecv)
    recvInfo = {
      textLen: joinedText.length,
      text: joinedText,
      preambleVisible: !!preamble && preamble.getBoundingClientRect().height > 0,
      actionBarVisible: !!actionBar && actionBar.getBoundingClientRect().height > 0,
      loadingTexts: meta.loading,
      consumeText: meta.consumeText,
      elapsedText: meta.elapsedText,
    }
  }
  const titleEl = document.querySelector('[data-testid="editable_conversation_name"]')
  const title = titleEl ? clean(titleEl.innerText) : ''
  const chip = document.querySelector('[data-testid="chat_input_action_model"]')
  const chipText = chip ? clean(chip.innerText) : ''
  const toolbar = document.querySelector('[data-testid="config-action-toolbar"]')
  const toolbarChips = toolbar ? [...toolbar.querySelectorAll('button, [role="button"]')].map((el) => clean(el.getAttribute('aria-label') || el.innerText)).filter(Boolean).slice(0, 6) : []
  const userCount = document.querySelectorAll('[data-testid="send_message"]').length
  return {
    href: String(location.href || ''),
    loggedIn: !loginBtn,
    hasComposer: !!composer && !!composerGeo,
    composerText,
    composerPlaceholder,
    composerLen: composerText.length,
    composerGeo,
    sendBtn: sendBtnInfo,
    breakBtn: breakBtnInfo,
    workTabVisible: !!workTab,
    workTabActive,
    workToolbar: toolbarChips,
    recvCount: recvs.length,
    recvInfo,
    verifyRequired: sig.verifyRequired,
    waitingConfirm: sig.waitingConfirm,
    rateLimitText: sig.rateLimitText,
    title,
    speedChip: chipText,
    userCount,
  }
})()`

/** 轻量读取最新未标记助手回复（优先复用 window.__dmpDoubao.readAnswer()）。 */
export const DOUBAO_READ_ANSWER_EXPR = `(() => {
  if (typeof window !== 'undefined' && window.__dmpDoubao && window.__dmpDoubao.version === 2) {
    return window.__dmpDoubao.readAnswer()
  }
  const nodes = [...document.querySelectorAll('[data-testid="receive_message"]')].filter((n) => !n.hasAttribute('data-cdp-seen'))
  ${DOM_EXTRACT_MSG_HELPER_SRC}
  ${DOM_SIGNALS_HELPER_SRC}
  ${DOM_RECV_META_HELPER_SRC}
  if (!nodes.length) {
    const sig0 = detectReadOnlySignals(null)
    return { found: false, text: '', preVisible: false, actionBar: false, consume: '', elapsed: '', loading: [], ...sig0 }
  }
  const last = nodes[nodes.length - 1]
  const text = [...last.querySelectorAll('[data-testid="message_text_content"]')].map((e) => extractMsgNode(e)).join('\\n\\n')
  const preamble = last.querySelector('[data-testid="preamble-elapsed"]')
  const actionBar = last.querySelector('[data-testid="message_action_bar"]')
  const meta = readRecvMeta(last)
  const sig = detectReadOnlySignals(last)
  return {
    found: true, text,
    preVisible: !!preamble && preamble.getBoundingClientRect().height > 0,
    actionBar: !!actionBar && actionBar.getBoundingClientRect().height > 0,
    consume: meta.consumeText,
    elapsed: meta.elapsedText,
    loading: meta.loading,
    ...sig,
  }
})()`
