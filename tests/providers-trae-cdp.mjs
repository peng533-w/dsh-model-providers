// tests/providers-trae-cdp.mjs —— Trae CDP 桥自检（需要本机 Trae 以 --remote-debugging-port 启动）
import assert from 'node:assert/strict'
import {
  cdpList,
  pickSoloTarget,
  buildTraeCdpEntries,
  serveTraeCdpChat,
  sendTraePrompt,
} from '../core/providers/trae-cdp.js'

const PORT = Number(process.env.TRAE_CDP_PORT || 9322)
let pass = 0
const ok = (name, cond, extra = '') => {
  assert.ok(cond, `${name} ${extra}`)
  console.log(`ok  ${name}`)
  pass++
}

const list = await cdpList(PORT)
const target = pickSoloTarget(list)
if (!target) {
  console.log(`skip  live: 未发现 CDP 目标（port=${PORT}），跳过联调用例`)
  process.exit(0)
}
ok('cdp: 找到对话页面（优先 solo-lite，回退 workbench）', !!target && /(solo-lite|workbench)\.html/.test(target.url), target.url)

const entries = await buildTraeCdpEntries({})
ok('entry: 生成通道条目', entries.length === 1 && entries[0].name === 'trae-cdp')
ok('entry: 带适配器 serve', typeof entries[0].adapter.serve === 'function')

// 非流式响应体
const capture = { status: 0, body: null }
const fakeRes = {
  writeHead (s) { capture.status = s },
  end (b) { capture.body = JSON.parse(b) },
  write () {},
}
const live = await sendTraePrompt({ prompt: '用一句话解释什么是 DNS 解析', port: PORT, timeoutMs: 120000 })
ok('live: 收到回复', live.ok === true, JSON.stringify(live).slice(0, 200))
ok('live: 回复非空', typeof live.text === 'string' && live.text.length > 5, String(live.text).slice(0, 120))
console.log('--- 回复正文 ---\n' + live.text + '\n---')

await serveTraeCdpChat({
  payload: { model: 'trae-cdp', messages: [{ role: 'user', content: '用一句话解释什么是 TCP 三次握手' }] },
  entry: entries[0],
  res: fakeRes,
  writeJson: (r, s, o) => { capture.status = s; capture.body = o },
})
ok('serve: 200', capture.status === 200)
ok('serve: chat.completion 结构', capture.body?.object === 'chat.completion' && !!capture.body?.choices?.[0]?.message?.content)
console.log('--- serve 正文 ---\n' + capture.body.choices[0].message.content + '\n---')

console.log(`\n全部通过（${pass} 项）`)
