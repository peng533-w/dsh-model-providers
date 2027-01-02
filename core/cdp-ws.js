// core/cdp-ws.js — 零依赖纯 Node 回环 RFC 6455 WebSocket 传输模块
//
// 设计：
//   · 严格限定回环地址（ws://127.0.0.1 / ws://localhost / ws://[::1]），绝不连外部主机；
//   · Node 22+（或存在 globalThis.WebSocket，含测试 FakeWs 桩）优先走原生 WebSocket；
//   · Node 20 无全局 WebSocket 时透明回退至纯 node:http + node:crypto RFC 6455 客户端实现，
//     支持客户端掩码帧、16/64 位长度、分片续帧合并、自动 Ping->Pong、消息上限与优雅关闭。

import { request as httpRequest } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024 * 1024

export function isLoopbackWsUrl (wsUrl) {
  try {
    const u = new URL(String(wsUrl || ''))
    if (u.protocol !== 'ws:') return false
    const h = u.hostname.toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1'
  } catch {
    return false
  }
}

function encodeClientFrame (opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf ?? ''), 'utf8')
  const len = payload.length
  const maskKey = randomBytes(4)
  let headerLen = 2
  if (len >= 126 && len <= 0xffff) headerLen = 4
  else if (len > 0xffff) headerLen = 10
  const frame = Buffer.allocUnsafe(headerLen + 4 + len)
  frame[0] = 0x80 | (opcode & 0x0f) // FIN=1
  if (len < 126) {
    frame[1] = 0x80 | len
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126
    frame.writeUInt16BE(len, 2)
  } else {
    frame[1] = 0x80 | 127
    frame.writeBigUInt64BE(BigInt(len), 2)
  }
  maskKey.copy(frame, headerLen)
  const dataOff = headerLen + 4
  for (let i = 0; i < len; i += 1) {
    frame[dataOff + i] = payload[i] ^ maskKey[i & 3]
  }
  return frame
}

export function createLoopbackRfc6455Socket (wsUrl, { connectTimeoutMs = 5000, maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES } = {}) {
  if (!isLoopbackWsUrl(wsUrl)) {
    throw new Error('cdp_non_loopback_ws_rejected')
  }
  const u = new URL(String(wsUrl))
  const key = randomBytes(16).toString('base64')
  const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64')

  const listeners = new Map()
  const emitter = {
    readyState: 0, // CONNECTING
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    addEventListener (type, fn) {
      if (!type || typeof fn !== 'function') return
      let set = listeners.get(type)
      if (!set) { set = new Set(); listeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener (type, fn) {
      const set = listeners.get(type)
      if (!set) return
      set.delete(fn)
      if (!set.size) listeners.delete(type)
    },
    send () {
      throw new Error('WebSocket is not open')
    },
    close () {},
  }

  const dispatch = (type, event = {}) => {
    const handler = emitter[`on${type}`]
    if (typeof handler === 'function') {
      try { handler(event) } catch { /* ignore */ }
    }
    const set = listeners.get(type)
    if (set && set.size) {
      for (const fn of [...set]) {
        try { fn(event) } catch { /* ignore */ }
      }
    }
  }

  let socket = null
  let req = null
  let closed = false
  let errorEmitted = false
  let rawBuf = Buffer.alloc(0)
  let fragOpcode = 0
  let fragChunks = []
  let fragBytes = 0

  const emitClose = (code = 1000, reason = '') => {
    if (closed) return
    closed = true
    emitter.readyState = 3
    clearTimeout(connectTimer)
    if (socket && !socket.destroyed) {
      try { socket.destroy() } catch { /* ignore */ }
    }
    dispatch('close', { code, reason })
  }

  const emitError = (err) => {
    if (errorEmitted) return
    errorEmitted = true
    dispatch('error', { error: err, message: String(err?.message || err || 'ws_error') })
  }

  const writeFrame = (opcode, payload) => {
    if (!socket || socket.destroyed || emitter.readyState !== 1) return false
    try {
      socket.write(encodeClientFrame(opcode, payload))
      return true
    } catch {
      return false
    }
  }

  emitter.send = (data) => {
    if (emitter.readyState !== 1 || !socket || socket.destroyed) {
      throw new Error('WebSocket is not open')
    }
    const isText = typeof data === 'string'
    const buf = isText ? Buffer.from(data, 'utf8') : (Buffer.isBuffer(data) ? data : Buffer.from(data))
    writeFrame(isText ? 0x1 : 0x2, buf)
  }

  emitter.close = (code = 1000) => {
    if (closed || emitter.readyState === 3) return
    if (emitter.readyState === 0) {
      if (req) { try { req.destroy() } catch { /* ignore */ } }
      emitClose(code)
      return
    }
    emitter.readyState = 2 // CLOSING
    const closePayload = Buffer.allocUnsafe(2)
    closePayload.writeUInt16BE(Number.isInteger(code) && code >= 1000 ? code : 1000, 0)
    try { socket.write(encodeClientFrame(0x8, closePayload)) } catch { /* ignore */ }
    try { socket.end() } catch { /* ignore */ }
    setTimeout(() => emitClose(code), 150).unref?.()
  }

  const parseFrames = () => {
    while (!closed && rawBuf.length >= 2) {
      const b0 = rawBuf[0]
      const b1 = rawBuf[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let off = 2
      if (payloadLen === 126) {
        if (rawBuf.length < 4) return
        payloadLen = rawBuf.readUInt16BE(2)
        off = 4
      } else if (payloadLen === 127) {
        if (rawBuf.length < 10) return
        const big = rawBuf.readBigUInt64BE(2)
        if (big > BigInt(maxMessageBytes)) {
          emitError(new Error('ws_message_too_large'))
          emitClose(1009, 'message_too_large')
          return
        }
        payloadLen = Number(big)
        off = 10
      }
      if (payloadLen > maxMessageBytes) {
        emitError(new Error('ws_message_too_large'))
        emitClose(1009, 'message_too_large')
        return
      }
      let maskKey = null
      if (masked) {
        if (rawBuf.length < off + 4) return
        maskKey = rawBuf.subarray(off, off + 4)
        off += 4
      }
      if (rawBuf.length < off + payloadLen) return
      let payload = rawBuf.subarray(off, off + payloadLen)
      rawBuf = rawBuf.subarray(off + payloadLen)
      if (masked && maskKey) {
        payload = Buffer.from(payload)
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i & 3]
      }

      if (opcode === 0x9) { // Ping -> Pong
        writeFrame(0xA, payload)
        continue
      }
      if (opcode === 0xA) { // Pong
        continue
      }
      if (opcode === 0x8) { // Close
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000
        emitClose(code)
        return
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          dispatch('message', { data: opcode === 0x1 ? payload.toString('utf8') : payload })
        } else {
          fragOpcode = opcode
          fragChunks = [Buffer.from(payload)]
          fragBytes = payload.length
          if (fragBytes > maxMessageBytes) {
            emitError(new Error('ws_message_too_large'))
            emitClose(1009, 'message_too_large')
            return
          }
        }
      } else if (opcode === 0x0) {
        if (!fragOpcode) continue
        fragBytes += payload.length
        if (fragBytes > maxMessageBytes) {
          emitError(new Error('ws_message_too_large'))
          emitClose(1009, 'message_too_large')
          return
        }
        fragChunks.push(Buffer.from(payload))
        if (fin) {
          const full = Buffer.concat(fragChunks)
          const op = fragOpcode
          fragOpcode = 0
          fragChunks = []
          fragBytes = 0
          dispatch('message', { data: op === 0x1 ? full.toString('utf8') : full })
        }
      }
    }
  }

  const connectTimer = setTimeout(() => {
    if (emitter.readyState === 0) {
      const err = new Error('cdp_ws_timeout')
      emitError(err)
      if (req) { try { req.destroy(err) } catch { /* ignore */ } }
      emitClose(1006, 'timeout')
    }
  }, connectTimeoutMs)
  connectTimer.unref?.()

  const host = u.hostname === '[::1]' ? '::1' : u.hostname
  req = httpRequest({
    hostname: host,
    port: u.port ? Number(u.port) : 80,
    path: (u.pathname || '/') + (u.search || ''),
    method: 'GET',
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
    },
  })

  req.on('upgrade', (res, sock, head) => {
    clearTimeout(connectTimer)
    if (closed) {
      try { sock.destroy() } catch { /* ignore */ }
      return
    }
    const accept = String(res.headers['sec-websocket-accept'] || '').trim()
    if (res.statusCode !== 101 || accept !== expectedAccept) {
      emitError(new Error('cdp_ws_bad_handshake'))
      try { sock.destroy() } catch { /* ignore */ }
      emitClose(1002, 'bad_handshake')
      return
    }
    socket = sock
    emitter.readyState = 1 // OPEN
    sock.setNoDelay?.(true)
    sock.on('data', (chunk) => {
      rawBuf = rawBuf.length ? Buffer.concat([rawBuf, chunk]) : Buffer.from(chunk)
      parseFrames()
    })
    sock.on('error', (err) => {
      emitError(err)
      emitClose(1006, 'socket_error')
    })
    sock.on('close', () => {
      emitClose(1000)
    })
    dispatch('open', {})
    if (head && head.length) {
      rawBuf = Buffer.from(head)
      parseFrames()
    }
  })

  req.on('response', (res) => {
    clearTimeout(connectTimer)
    res.resume()
    emitError(new Error(`cdp_ws_http_${res.statusCode || 0}`))
    emitClose(1002, 'upgrade_rejected')
  })

  req.on('error', (err) => {
    clearTimeout(connectTimer)
    emitError(err)
    emitClose(1006, 'request_error')
  })

  req.end()
  return emitter
}

export function openLoopbackWebSocket (wsUrl, { forceFallback = false, connectTimeoutMs = 5000 } = {}) {
  if (!isLoopbackWsUrl(wsUrl)) {
    throw new Error('cdp_non_loopback_ws_rejected')
  }
  if (!forceFallback && typeof globalThis.WebSocket === 'function') {
    return new globalThis.WebSocket(wsUrl)
  }
  return createLoopbackRfc6455Socket(wsUrl, { connectTimeoutMs })
}
