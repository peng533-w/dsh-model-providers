// core/model-arena.js — 本机同屏模型赛马场 / 基准对比台（零第三方依赖）
//
// 通过本机回环网关并发调用 2–4 个已接入模型，实测 TTFT（首字延迟）、总耗时、吐字速度（tok/s）、
// 估算倍率成本与回答预览，结果可一键写入 smart/coding 或双模型编排预设。

export const ARENA_PRESETS = Object.freeze([
  {
    id: 'bugfix-js',
    label: 'JS Bug 排查',
    prompt: '以下函数偶发返回 NaN，请用不超过 4 行指出根因并给出修复代码：\n```js\nfunction avg(arr) { return arr.reduce((a, b) => a + b) / arr.length }\n```',
  },
  {
    id: 'algorithm-json',
    label: '结构化输出',
    prompt: '只输出合法 JSON（不要 Markdown 代码块），字段包含 language, runtime, strengths（3条简短中文）：Node.js',
  },
  {
    id: 'refactor-clean',
    label: '重构与边界条件',
    prompt: '请将一段把查询字符串解析为对象的函数补充安全防护（防原型污染 __proto__/constructor），并给出精简实现。',
  },
  {
    id: 'arch-qa',
    label: '架构权衡问答',
    prompt: '对比 SSE（Server-Sent Events）与 WebSocket 在单向实时仪表盘场景下的 3 个核心取舍，要求言简意赅。',
  },
])

function estTokens (text) {
  const s = String(text || '')
  return s ? Math.max(1, Math.ceil(s.length * 0.35)) : 0
}

function lookupMultiplier (entries, modelAlias) {
  for (const e of Array.isArray(entries) ? entries : []) {
    for (const m of Array.isArray(e?.models) ? e.models : []) {
      if (m?.alias === modelAlias || m?.raw === modelAlias) {
        return Number(m.creditMultiplier) || 0
      }
    }
  }
  return 0
}

async function runOneModel ({ model, prompt, maxTokens, temperature, gatewayPort, gatewayKey, multiplier, timeoutMs }) {
  const t0 = Date.now()
  let ttftMs = null
  let text = ''
  let promptTokens = 0
  let outputTokens = 0
  let cachedTokens = 0
  let status = 200
  let error = ''

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const resp = await fetch(`http://127.0.0.1:${gatewayPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${gatewayKey}`,
        'X-Dmp-Arena-Bench': '1',
      },
      body: JSON.stringify({
        model,
        stream: true,
        max_tokens: maxTokens,
        temperature,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: ctrl.signal,
    })
    status = resp.status
    const ctype = String(resp.headers.get('content-type') || '').toLowerCase()
    if (!resp.ok) {
      error = (await resp.text().catch(() => '')).slice(0, 200) || `HTTP ${resp.status}`
    } else if (ctype.includes('text/event-stream') && resp.body) {
      const reader = resp.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      const flushLine = (line) => {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) return
        const data = trimmed.slice(5).trim()
        if (!data || data === '[DONE]') return
        try {
          const obj = JSON.parse(data)
          const delta = obj?.choices?.[0]?.delta?.content
          if (typeof delta === 'string' && delta.length > 0) {
            if (ttftMs === null) ttftMs = Math.max(0, Date.now() - t0)
            text += delta
          }
          if (obj?.usage) {
            promptTokens = Number(obj.usage.prompt_tokens) || promptTokens
            outputTokens = Number(obj.usage.completion_tokens) || outputTokens
            cachedTokens = Number(obj.usage.prompt_tokens_details?.cached_tokens) || cachedTokens
          }
        } catch { /* ignore partial frame */ }
      }
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() || ''
        for (const line of lines) flushLine(line)
      }
      if (buf.trim()) flushLine(buf)
    } else {
      const j = await resp.json().catch(() => null)
      if (ttftMs === null) ttftMs = Math.max(0, Date.now() - t0)
      text = String(j?.choices?.[0]?.message?.content || '')
      promptTokens = Number(j?.usage?.prompt_tokens) || 0
      outputTokens = Number(j?.usage?.completion_tokens) || 0
      cachedTokens = Number(j?.usage?.prompt_tokens_details?.cached_tokens) || 0
    }
  } catch (e) {
    status = status >= 400 ? status : 502
    error = e?.name === 'AbortError' ? `请求超时 (${timeoutMs}ms)` : String(e?.message || e).slice(0, 200)
  } finally {
    clearTimeout(timer)
  }

  const totalMs = Math.max(1, Date.now() - t0)
  const effOutTok = outputTokens > 0 ? outputTokens : estTokens(text)
  const effPromptTok = promptTokens > 0 ? promptTokens : estTokens(prompt)
  const tokPerSec = effOutTok > 0 ? Math.round((effOutTok / (totalMs / 1000)) * 10) / 10 : 0
  const ok = status >= 200 && status < 300 && !error
  const estCredits = Math.round((((effPromptTok + effOutTok * 3) / 100_000) * (multiplier || 0)) * 10000) / 10000
  return {
    model,
    ok,
    status,
    ttftMs: ttftMs ?? totalMs,
    totalMs,
    outputChars: text.length,
    outputTokens: effOutTok,
    promptTokens: effPromptTok,
    cachedTokens,
    tokPerSec,
    creditMultiplier: multiplier,
    estCredits,
    preview: text.slice(0, 2500),
    error,
  }
}

export async function runArenaBenchmark ({
  models = [],
  prompt = '',
  presetId = '',
  maxTokens = 512,
  temperature = 0.2,
  gatewayPort = 0,
  gatewayKey = '',
  entries = [],
  timeoutMs = 45000,
} = {}) {
  const uniq = [...new Set((Array.isArray(models) ? models : []).map((m) => String(m || '').trim()).filter(Boolean))].slice(0, 4)
  if (!uniq.length) throw new Error('请至少选择 1 个模型进行对比测试')
  if (!gatewayPort || !gatewayKey) throw new Error('本机网关尚未就绪，请先启动网关')
  const preset = presetId ? ARENA_PRESETS.find((p) => p.id === presetId) : null
  const finalPrompt = String(prompt || preset?.prompt || '').trim().slice(0, 4000)
  if (!finalPrompt) throw new Error('请输入测试提示词或选择内置测试题')

  const capTokens = Math.max(32, Math.min(2048, Math.round(Number(maxTokens) || 512)))
  const capTemp = Math.max(0, Math.min(1.5, Number.isFinite(Number(temperature)) ? Number(temperature) : 0.2))
  const results = await Promise.all(uniq.map((model) => runOneModel({
    model,
    prompt: finalPrompt,
    maxTokens: capTokens,
    temperature: capTemp,
    gatewayPort,
    gatewayKey,
    multiplier: lookupMultiplier(entries, model),
    timeoutMs: Math.max(3000, Math.min(90000, Number(timeoutMs) || 45000)),
  })))

  results.sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1
    if (a.ttftMs !== b.ttftMs) return a.ttftMs - b.ttftMs
    return b.tokPerSec - a.tokPerSec
  })

  return {
    ok: true,
    presetId: preset?.id || '',
    prompt: finalPrompt,
    winner: results.find((r) => r.ok)?.model || '',
    results,
    ranAt: new Date().toISOString(),
  }
}
