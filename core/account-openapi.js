import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { AccountError, readApiJson } from './account-auth.js'

const QW = 'https://openapi.qwenwork.cn/v1/session'
const DB = 'https://open.doubao.com/open-apis/agent/v1'

function pathId (id) {
  if (typeof id !== 'string' || !id.trim() || id.length > 256 || id === '.' || id === '..') throw new AccountError('上游未提供有效的会话或消息标识')
  return encodeURIComponent(id)
}

// Reassemble UTF-8 and multiline SSE across arbitrary network chunks. Do not treat EOF as completion.
async function * events (body) {
  const decoder = new TextDecoder()
  let buffer = ''
  let size = 0
  for await (const bytes of body) {
    size += bytes.length
    if (size > 8 * 1024 * 1024) throw new AccountError('事件流过大')
    buffer += decoder.decode(bytes, { stream: true })
    let boundary
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const lines = buffer.slice(0, boundary.index).split(/\r?\n/)
      buffer = buffer.slice(boundary.index + boundary[0].length)
      const name = lines.find(line => line.startsWith('event:'))?.slice(6).trim()
      if (!name || name === 'heartbeat') continue
      const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n').trim()
      if (!data || data === '[DONE]') continue
      let parsed
      try { parsed = JSON.parse(data) } catch { continue }
      yield { name, data: parsed }
    }
    if (buffer.length > 1024 * 1024) throw new AccountError('事件帧过大')
  }
}

export function createAccountOpenApi ({ auth, request = fetch, pollMs = 900 }) {
  async function client (id, signal) {
    const { token, appId } = await auth.current(id)
    const base = id === 'doubao' ? DB : QW
    function call (path, { method = 'GET', body, stream = false, cancel = false } = {}) {
      const headers = { Authorization: 'Bearer ' + token, Accept: stream ? 'text/event-stream' : 'application/json' }
      if (body) headers['Content-Type'] = 'application/json'
      return request(base + path, {
        method, headers, redirect: 'error', signal: cancel ? AbortSignal.timeout(3500) : signal,
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    }
    return {
      appId, call,
      get: path => call(path).then(readApiJson),
      post: (path, body) => call(path, { method: 'POST', body }).then(readApiJson),
      cancel: (path, body) => call(path, { method: 'POST', body, cancel: true }).then(r => r.body?.cancel()).catch(() => {}),
    }
  }

  async function models (id, signal) {
    const api = await client(id, signal)
    const list = id === 'doubao' ? (await api.get('/models')).data?.items : (await api.get('/session-modes')).items
    if (!Array.isArray(list)) throw new AccountError('未取得官方模型或执行模式目录')
    return list.map(m => ({ id: id === 'doubao' ? m.id : m.mode, name: m.name }))
  }

  async function qwenwork ({ text, model, signal, emit }) {
    const api = await client('qwenwork', signal)
    // Creating the session submits the first prompt. Never retry creation or send it a second time.
    const created = await api.post('/sessions', { app_id: api.appId, text, ...(model ? { mode: model } : {}) })
    if (created.app_id && created.app_id !== api.appId) throw new AccountError('千问办公返回的应用不匹配')
    const session = '/sessions/' + pathId(created.session_id)
    const turn = session + '/turns/' + pathId(created.first_turn_id)
    let terminal = false
    try {
      while (true) {
        const row = await api.get(turn)
        if (row.session_id !== created.session_id || row.turn_id !== created.first_turn_id) throw new AccountError('千问办公返回的会话或轮次不匹配')
        if (row.status === 'running') {
          await delay(pollMs, undefined, { signal })
          continue
        }
        terminal = ['failed', 'completed', 'interrupted'].includes(row.status)
        if (row.status === 'action_required') throw new AccountError('千问办公需要用户交互，本次文本请求已停止')
        if (row.status !== 'completed' || row.error || typeof row.final_message !== 'string') throw new AccountError('千问办公未完成有效的文本回复')
        // The event stream permits content retractions. Forward only the completed turn's final text.
        emit(row.final_message)
        return
      }
    } finally {
      if (!terminal) await api.cancel(session + '/cancel')
    }
  }

  async function doubao ({ text, model, signal, emit }) {
    const api = await client('doubao', signal)
    const { data } = await api.post('/sessions', {
      uuid: randomUUID(),
      initial_events: [{ type: 'user.message', contents: [{ type: 'text', text }] }],
      ...(model ? { agent_config: { model_config: { model } } } : {}),
    })
    const session = '/sessions/' + pathId(data?.id)
    const query = data.messages?.find(m => m.role === 'user' && (!m.session_id || m.session_id === data.id))
    let replyId = ''
    let terminal = data.status === 'failed'
    try {
      if (terminal || data.status === 'requires_action') throw new AccountError('豆包会话无法自动开始，请检查应用权限')
      const res = await api.call(session + '/events/' + pathId(query?.id), { stream: true })
      if (!res.ok || !/^text\/event-stream\b/i.test(res.headers.get('content-type') || '')) {
        await readApiJson(res)
        throw new AccountError('豆包未返回事件流')
      }
      const blocks = new Set()
      for await (const { name, data: frame } of events(res.body)) {
        if (name === 'error' || name === 'session.failed') throw new AccountError('豆包事件流报告失败')
        if (frame.session_id && frame.session_id !== data.id) throw new AccountError('豆包会话不匹配')
        if (frame.message?.id && frame.message.id !== frame.message_id) throw new AccountError('豆包消息标识不匹配')
        if (name === 'message.in_progress') {
          if (frame.message?.role !== 'assistant' || frame.message?.reply_id !== query.id || !frame.message_id ||
              (replyId && frame.message_id !== replyId)) throw new AccountError('豆包回复与请求不匹配')
          replyId = frame.message_id
        }
        if (!['text', 'message.completed', 'message.failed', 'message.cancelled'].includes(name)) continue
        if (!replyId || frame.message_id !== replyId) throw new AccountError('豆包回复标识不匹配')
        // Preview deltas are provisional and can be revised. Each persisted text block is authoritative.
        if (name === 'text') {
          if (!frame.id || typeof frame.text !== 'string') throw new AccountError('豆包文本事件格式有误')
          if (!blocks.has(frame.id)) emit(frame.text)
          blocks.add(frame.id)
          continue
        }
        terminal = true
        if (name !== 'message.completed' || frame.message?.status !== 'completed' || frame.message?.role !== 'assistant' ||
            (frame.message.reply_id && frame.message.reply_id !== query.id)) {
          throw new AccountError('豆包回复失败或已中止')
        }
        return
      }
      throw new AccountError('豆包回复流提前结束')
    } finally {
      if (!terminal) await api.cancel(session + '/events', {
        uuid: randomUUID(), events: [{ type: 'user.interrupt', ...(replyId ? { message_id: replyId } : {}) }],
      })
    }
  }
  return { models, qwenwork, doubao }
}
