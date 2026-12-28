// 网关接管：诚实校验凭据 / 网关密钥 / 启用状态 / 存活与别名，再记录路由与恢复首选
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalControl } from '../core/control.js'

let pass = 0
let fail = 0
const t = (n, ok, extra) => { if (ok) { pass++; console.log('ok  ', n) } else { fail++; console.log('FAIL', n, extra || '') } }

const home = mkdtempSync(join(tmpdir(), 'dmp-gw-'))
const dsh = mkdtempSync(join(tmpdir(), 'dmp-gw-dsh-'))
let mockServer = null
try {
  let mockModels = []
  mockServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: mockModels.map((id) => ({ id })) }))
  })
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve))
  const port = mockServer.address().port

  const c = createLocalControl({ modelHome: home, dshHome: dsh, lang: 'zh' })

  const noCred = await c.handle('POST', '/sources/deepseek/gateway/takeover', {}, 'zh')
  t('无凭据时拒绝接管 -> ' + noCred.status + ' ' + (noCred.body?.error?.code || ''), noCred.status === 400 && noCred.body?.error?.code === 'no_credential')

  writeFileSync(join(home, 'secrets.json'), JSON.stringify({ apikeys: { deepseek: { key: 'sk-test-123', base: 'https://api.deepseek.com/v1', label: 'DeepSeek' } } }), 'utf8')
  writeFileSync(join(home, 'apikey-models.json'), JSON.stringify({ deepseek: { models: [{ id: 'deepseek-chat' }] } }), 'utf8')
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port, dshModels: { deepseek: ['deepseek-chat'] }, disabledSources: ['deepseek'], connectPrefer: { deepseek: 'direct' } }), 'utf8')
  writeFileSync(join(home, 'engine.yaml'), 'config-version: 8\napi-keys:\n  openai-compatibility: []\n', 'utf8')

  const noKey = await c.handle('POST', '/sources/deepseek/gateway/takeover', {}, 'zh')
  t('缺网关密钥时拒绝 -> ' + noKey.status + ' ' + (noKey.body?.error?.code || ''), noKey.status === 409 && noKey.body?.error?.code === 'gateway_key_missing')

  writeFileSync(join(home, 'keys.json'), JSON.stringify({ keys: [{ name: 'local', key: 'gw-test-key' }] }), 'utf8')
  const disabledRes = await c.handle('POST', '/sources/deepseek/gateway/takeover', {}, 'zh')
  t('来源未启用时拒绝 -> ' + disabledRes.status + ' ' + (disabledRes.body?.error?.code || ''), disabledRes.status === 409 && disabledRes.body?.error?.code === 'source_disabled')

  writeFileSync(join(home, 'config.json'), JSON.stringify({ port, dshModels: { deepseek: ['deepseek-chat'] }, disabledSources: [], connectPrefer: { deepseek: 'direct' } }), 'utf8')
  const noAlias = await c.handle('POST', '/sources/deepseek/gateway/takeover', {}, 'zh')
  t('网关无对应别名时拒绝 -> ' + noAlias.status + ' ' + (noAlias.body?.error?.code || ''), noAlias.status === 409 && noAlias.body?.error?.code === 'gateway_alias_missing')

  mockModels = ['deepseek/deepseek-chat']
  const tk = await c.handle('POST', '/sources/deepseek/gateway/takeover', {}, 'zh')
  t('网关存在别名时接管成功 -> ' + tk.status + ' aliasCount=' + tk.body?.aliasCount, tk.status === 200 && tk.body?.takeover === true && tk.body?.aliasCount === 1)

  const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  t('已记录网关路由与 previousPrefer', !!(cfg.gatewayRoutes?.deepseek?.verified && cfg.gatewayRoutes.deepseek.previousPrefer === 'direct'))
  t('首选方式记为 gateway', cfg.connectPrefer?.deepseek === 'gateway')

  const g = await c.handle('GET', '/sources/deepseek/connectivity', undefined, 'zh')
  t('GET 返回 route 标记', !!(g.body?.route && g.body.route.aliasPrefix === 'deepseek/'))

  const rl = await c.handle('POST', '/sources/deepseek/gateway/release', {}, 'zh')
  t('取消接管 -> ' + rl.status, rl.status === 200 && rl.body?.released === true)
  const cfg2 = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  t('取消后恢复 previousPrefer 并移除路由', cfg2.connectPrefer?.deepseek === 'direct' && !cfg2.gatewayRoutes?.deepseek)
} finally {
  if (mockServer) await new Promise((resolve) => mockServer.close(resolve))
  rmSync(home, { recursive: true, force: true })
  rmSync(dsh, { recursive: true, force: true })
}
console.log(`RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
