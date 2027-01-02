// core/event-bus.js — 单流 SSE 实时事件总线（零第三方依赖、内存环形队列、自动心跳与客户端淘汰）
//
// 安全与隐私约束：
//   · 绝不在事件载荷中写入聊天正文、提示词、Token 或 API Key；
//   · 仅通过同源受鉴权 POST /api-model-providers/events 或 GET /events/poll 分发轻量状态变化通知。

export function createEventBus ({
  maxHistory = 64,
  maxClients = 16,
  heartbeatMs = 25000,
} = {}) {
  const history = []
  const clients = new Set()
  let seq = 0

  function formatSseFrame (evt) {
    return `event: dmp\ndata: ${JSON.stringify(evt)}\n\n`
  }

  function emit (topic, data = {}) {
    const cleanTopic = String(topic || '').trim().slice(0, 48)
    if (!cleanTopic) return null
    seq += 1
    const evt = {
      seq,
      topic: cleanTopic,
      ts: Date.now(),
      data: data && typeof data === 'object' ? data : {},
    }
    history.push(evt)
    while (history.length > maxHistory) history.shift()
    const frame = formatSseFrame(evt)
    for (const client of clients) {
      if (client.res.writableEnded || client.res.destroyed) {
        cleanupClient(client)
        continue
      }
      try {
        client.res.write(frame)
      } catch {
        cleanupClient(client)
      }
    }
    return evt
  }

  function poll (sinceSeq = 0) {
    const s = Number.isFinite(Number(sinceSeq)) ? Math.max(0, Math.floor(Number(sinceSeq))) : 0
    return {
      seq,
      events: s > 0 ? history.filter((e) => e.seq > s) : history.slice(-20),
    }
  }

  function cleanupClient (client) {
    if (!clients.has(client)) return
    clients.delete(client)
    if (client.timer) {
      clearInterval(client.timer)
      client.timer = null
    }
    try {
      client.req?.off?.('close', client.onClose)
      client.res?.off?.('close', client.onClose)
    } catch { /* ignore */ }
  }

  function attachSse (req, res) {
    while (clients.size >= maxClients) {
      const oldest = clients.values().next().value
      if (!oldest) break
      cleanupClient(oldest)
      try { if (!oldest.res.writableEnded && !oldest.res.destroyed) oldest.res.end() } catch { /* ignore */ }
    }
    if (!res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
    }
    const client = { req, res, timer: null, onClose: null }
    client.onClose = () => cleanupClient(client)
    clients.add(client)
    try {
      res.write(`data: ${JSON.stringify({ seq, topic: 'connected', ts: Date.now() })}\n\n`)
    } catch {
      cleanupClient(client)
      return
    }
    if (heartbeatMs > 0) {
      client.timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          cleanupClient(client)
          return
        }
        try {
          res.write(': ping\n\n')
        } catch {
          cleanupClient(client)
        }
      }, heartbeatMs)
      client.timer?.unref?.()
    }
    req?.on?.('close', client.onClose)
    res?.on?.('close', client.onClose)
  }

  function clientCount () {
    return clients.size
  }

  function dispose () {
    for (const client of Array.from(clients)) {
      cleanupClient(client)
      try { if (!client.res.writableEnded && !client.res.destroyed) client.res.end() } catch { /* ignore */ }
    }
  }

  return {
    emit,
    poll,
    attachSse,
    clientCount,
    dispose,
    getSeq: () => seq,
  }
}

export const sharedEventBus = createEventBus()
