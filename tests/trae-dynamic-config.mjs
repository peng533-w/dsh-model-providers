// tests/trae-dynamic-config.mjs —— Trae 动态配置（agent-v3 密钥）离线回归
// 覆盖：resolveAgentV3Key 解析、加密体结构、无密钥回退 llm_utils_chat、有密钥走 create_agent_task。
import { encryptAgentV3TaskBody, decryptAgentV3TaskBody, resolveAgentV3Key, buildAgentV3TaskBody, buildAgentV3TaskHeaders, TRAE_AGENT_V3_TASK_GATEWAY, TRAE_AGENT_V3_TASK_PATH, TRAE_CHAT_PATH } from '../core/providers/trae.js'

let pass = 0
let fail = 0
const t = (name, ok) => {
  if (ok) { pass++; console.log('ok  ', name) } else { fail++; console.log('FAIL', name) }
}

// ---- 密钥解析 ----
const HEX = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'
const B64 = Buffer.from(HEX, 'hex').toString('base64')
t('空配置 → null', resolveAgentV3Key({}, {}) === null)
t('64 位 hex → 32B Buffer', resolveAgentV3Key({ agentV3Key: HEX }, {})?.length === 32)
t('32B base64 → 32B Buffer', resolveAgentV3Key({ agentV3Key: B64 }, {})?.length === 32)
t('env TRAE_AGENT_V3_KEY 生效', resolveAgentV3Key({}, { TRAE_AGENT_V3_KEY: HEX })?.length === 32)
t('其它长度 → null（不猜、不截断）', resolveAgentV3Key({ agentV3Key: 'abc' }, {}) === null && resolveAgentV3Key({ agentV3Key: HEX.slice(0, 62) }, {}) === null)

// ---- 加密体可自解，结构符合参考协议 ----
const key = Buffer.from(HEX, 'hex')
const salt = Buffer.from('0102030405060708', 'hex')
const nowMs = 1700000000000
const enc = encryptAgentV3TaskBody('{"hello":1}', key, { salt, nowMs })
t('pin = 8B salt hex', enc.pin === '0102030405060708')
t('requestedAt 为秒级字符串', enc.requestedAt === String(Math.floor(nowMs / 1000)))
t('body 为 base64（12B nonce + 密文 + 16B tag）', Buffer.from(enc.body, 'base64').length >= 12 + 1 + 16)
t('不同 nonce 不产生相同密文', encryptAgentV3TaskBody('{"hello":1}', key, { salt, nowMs }).body !== enc.body)
t('同参数自解回原文', decryptAgentV3TaskBody(enc.body, key, enc.pin, enc.requestedAt) === '{"hello":1}')
t('错误 pin 解密失败', (() => { try { decryptAgentV3TaskBody(enc.body, key, 'ffffffffffffffff', enc.requestedAt); return false } catch { return true } })())

// ---- 头部携带 pin ----
const h = buildAgentV3TaskHeaders({ token: 'tok', userId: 'u1' }, { pin: enc.pin, requestedAt: enc.requestedAt, requestedAtMs: enc.requestedAtMs })
t('请求头含 X-Request-Pin', h['X-Request-Pin'] === enc.pin)

// ---- 无密钥不走 create_agent_task；有密钥才走 ----
const { serveTraeChat } = await import('../core/providers/trae.js')
const origFetch = globalThis.fetch
const calls = []
globalThis.fetch = async (url, init = {}) => {
  calls.push({ url: String(url), init })
  return { ok: false, status: 502, text: async () => '{"error":"mock"}' }
}
const fakeRes = () => {
  const res = { statusCode: 0, headers: {}, chunks: [] }
  res.writeHead = (code) => { res.statusCode = code }
  res.write = (s) => { res.chunks.push(String(s)); return true }
  res.end = (s) => { if (s) res.chunks.push(String(s)) }
  return res
}
const writeJson = (res, code, body) => { res.statusCode = code; res.body = body }

try {
  const plainEntry = { name: 'trae', baseUrl: 'https://api.trae.cn', adapter: { credentials: { token: 'tok', userId: 'u1' } } }
  const r1 = fakeRes()
  await serveTraeChat({ payload: { model: 'glm-5.2', messages: [], stream: false }, entry: plainEntry, res: r1, writeJson })
  t('无 agentV3Key → llm_utils_chat', calls.some((c) => c.url.includes(TRAE_CHAT_PATH)) && !calls.some((c) => c.url.includes('create_agent_task')))

  calls.length = 0
  const keyedEntry = { ...plainEntry, agentV3Key: HEX }
  const r2 = fakeRes()
  await serveTraeChat({ payload: { model: 'glm-5.2', messages: [], stream: false }, entry: keyedEntry, res: r2, writeJson })
  const taskCall = calls.find((c) => c.url.includes('create_agent_task'))
  t('有 agentV3Key → create_agent_task 网关', Boolean(taskCall) && taskCall.url.startsWith(TRAE_AGENT_V3_TASK_GATEWAY + TRAE_AGENT_V3_TASK_PATH))
  // 协议：请求体就是 base64 密文，pin/时间戳在头部
  const sent = taskCall ? String(taskCall.init.body || '') : ''
  const headers = taskCall?.init?.headers || {}
  const pin = headers['X-Request-Pin']
  const requestedAt = headers['X-Requested-At']
  t('请求体为 base64 密文 + X-Request-Pin/X-Requested-At', Boolean(sent) && !sent.trim().startsWith('{') && /^[0-9a-f]{16}$/i.test(pin || '') && /^\d{10}$/.test(requestedAt || ''))
  t('密文可用同一密钥解出任务体', (() => {
    if (!sent || !pin || !requestedAt) return false
    try {
      const plain = decryptAgentV3TaskBody(sent, key, pin, requestedAt)
      const obj = JSON.parse(plain)
      return obj && typeof obj === 'object'
    } catch { return false }
  })())

  // 任务体构造：session 与会话 id 透传
  const body = buildAgentV3TaskBody({ model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }] }, keyedEntry, { sessionId: 's-1' })
  t('任务体保留模型与会话', body.model === 'glm-5.2' && JSON.stringify(body).includes('s-1'))
} finally {
  globalThis.fetch = origFetch
}

console.log(`RESULT: pass ${pass} / fail ${fail}`)
process.exitCode = fail > 0 ? 1 : 0