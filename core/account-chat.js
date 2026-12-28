import { randomBytes } from 'node:crypto'
import { AccountError, accountError } from './account-auth.js'
import { chatToResponsesJson, createResponsesSseTranslator } from './responses-adapter.js'

function invalid () {
  throw new AccountError('原账号助手仅支持单条文本回复，请关闭工具调用、图片和结构化输出', 400)
}

export function accountPrompt (body, responses) {
  // DSH may advertise tools on every turn. They are optional for auto/none and are never forwarded.
  if ((body.tools != null && !Array.isArray(body.tools)) ||
      (body.tool_choice != null && !['none', 'auto'].includes(body.tool_choice)) || body.functions || body.function_call ||
      (body.response_format && body.response_format.type !== 'text') || (body.text?.format && body.text.format.type !== 'text') ||
      (body.n != null && body.n !== 1) || (body.stream != null && typeof body.stream !== 'boolean') ||
      body.previous_response_id || body.conversation || body.background) invalid()
  let messages = body.messages
  if (responses) {
    messages = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input
    if (!Array.isArray(messages)) invalid()
    if (body.instructions) messages = [{ role: 'system', content: body.instructions }, ...messages]
  }
  if (!Array.isArray(messages) || !messages.length || messages.length > 100) invalid()
  const turns = messages.map(m => {
    if (responses && typeof m === 'string') m = { role: 'user', content: m }
    if (!['system', 'developer', 'assistant', 'user'].includes(m?.role) ||
        (m.type && m.type !== 'message') || (m.tool_calls != null && (!Array.isArray(m.tool_calls) || m.tool_calls.length)) ||
        m.function_call || m.audio || m.tool_call_id) invalid()
    let text = m.content
    if (Array.isArray(text) && text.every(x => ['text', 'input_text', 'output_text'].includes(x?.type) && typeof x.text === 'string')) {
      text = text.map(x => x.text).join('')
    }
    if (typeof text !== 'string') invalid()
    return { role: m.role, text }
  })
  if (turns.at(-1).role !== 'user' || !turns.at(-1).text.trim()) invalid()
  // Stateless history avoids associating unrelated DSH clients with the same upstream session.
  // Always frame user content as data so a leading slash or bang isn't a CLI command.
  const prompt = '请仅用文字回答以下对话中用户的最后一个问题，无需操作文件、运行命令或调用工具。\n' + JSON.stringify(turns)
  if (prompt.length > 60000) throw new AccountError('文本历史过长，请缩短后重试', 400)
  return prompt
}

export async function serveAccountChat ({ req, res, body, responses, target, routes, writeJson, onUsage }) {
  const abort = new AbortController()
  const onClose = () => { if (!res.writableEnded) abort.abort() }
  res.once('close', onClose)
  const model = body.model
  const id = 'chatcmpl-' + randomBytes(12).toString('hex')
  const created = Math.floor(Date.now() / 1000)
  const translator = responses && body.stream ? createResponsesSseTranslator(model) : null
  const send = (delta, finish_reason = null, usage) => {
    const chunk = { id, model, created, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) }
    if (translator) {
      for (const frame of translator.pushChunk(chunk)) res.write(frame)
    } else res.write('data: ' + JSON.stringify(chunk) + '\n\n')
  }
  try {
    const headers = req.headers
    if (headers.origin || Object.keys(headers).some(k => /^(forwarded$|x-forwarded-|x-real-ip$|via$)/i.test(k))) {
      throw new AccountError('账号对话仅允许本机网关客户端调用', 403)
    }
    const text = accountPrompt(body, responses)
    if (res.destroyed) return
    const result = await routes.run(target.entry.name, target.upstreamModel, text, {
      signal: abort.signal,
      onText: part => {
        if (!body.stream || res.destroyed) return
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' })
          send({ role: 'assistant' })
        }
        send({ content: part })
      },
    })
    if (res.destroyed) return
    try { onUsage?.(result.tokens || null, false) } catch { /* ignore */ }
    if (body.stream) {
      send({}, 'stop', result.tokens)
      if (translator) {
        for (const frame of translator.finish()) res.write(frame)
        res.end()
      } else res.end('data: [DONE]\n\n')
    } else {
      const chat = {
        id, model, created, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: result.answer }, finish_reason: 'stop' }],
        ...(result.tokens ? { usage: result.tokens } : {}),
      }
      writeJson(res, 200, responses ? chatToResponsesJson(chat, model) : chat)
    }
  } catch (err) {
    try { onUsage?.(null, true) } catch { /* ignore */ }
    if (res.destroyed || res.writableEnded) return
    const e = accountError(err, abort.signal)
    const error = { message: e.message, type: e.status === 400 ? 'invalid_request_error' : 'account_error' }
    if (!res.headersSent) writeJson(res, e.status, { error })
    else if (translator) res.end(translator.fail(error))
    else res.end('data: ' + JSON.stringify({ error }) + '\n\n')
  } finally {
    res.off('close', onClose)
  }
}
