import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildPlan, pickRecommended, adviceFor } from '../core/connect-strategy.js'
import { createLocalControl } from '../core/control.js'
let pass = 0, fail = 0
const t = (n, ok, extra) => { if (ok) { pass++; console.log('ok  ', n) } else { fail++; console.log('FAIL', n, extra || '') } }

const p1 = buildPlan({ kind: 'apikey', hasCred: true, hasGateway: true, gatewayPort: 8317 })
t('apikey：直连在前、网关最后', p1[0].id === 'direct' && p1[p1.length - 1].id === 'gateway', JSON.stringify(p1.map(x => x.id)))
const p2 = buildPlan({ kind: 'engine', hasCred: false, hasManual: true, hasGateway: true })
t('engine：无 Key 时直连不可测、含网页登录与网关', p2.find(x => x.id === 'manual') && p2.find(x => x.id === 'gateway') && p2.find(x => x.id === 'direct').testable === false)
const p3 = buildPlan({ kind: 'channel', hasClient: true, hasManual: true, hasGateway: false })
t('channel：本机客户端优先、无网关项', p3[0].id === 'client' && !p3.some(x => x.id === 'gateway'))
t('推荐=第一个测通', pickRecommended([{ id: 'direct', ok: false, available: true }, { id: 'gateway', ok: true, available: true }]) === 'gateway')
t('全不通时退回第一个可用', pickRecommended([{ id: 'direct', ok: false, available: true }]) === 'direct')
t('建议文案含可用方式', /可用方式/.test(adviceFor([{ id: 'direct', ok: true, label: '直连供应商' }], 'direct')))

const home = mkdtempSync(join(tmpdir(), 'dmp-conn-'))
const dsh = mkdtempSync(join(tmpdir(), 'dmp-conn-dsh-'))
try {
  const c = createLocalControl({ modelHome: home, dshHome: dsh, lang: 'zh' })
  const g = await c.handle('GET', '/sources/deepseek/connectivity', undefined, 'zh')
  t('GET /connectivity 返回计划 -> ' + g.status + ' ' + JSON.stringify((g.body?.plan || []).map(x => x.id)), g.status === 200 && Array.isArray(g.body?.plan) && g.body.plan.length > 0)
  const bad = await c.handle('POST', '/sources/deepseek/connectivity/prefer', { method: 'nope' }, 'zh')
  t('非法方式被拒', bad.status === 400)
  const okp = await c.handle('POST', '/sources/deepseek/connectivity/prefer', { method: 'direct' }, 'zh')
  t('可设为首选 -> ' + okp.status, okp.status === 200 && okp.body?.prefer === 'direct')
  const g2 = await c.handle('GET', '/sources/deepseek/connectivity', undefined, 'zh')
  t('首选被记住', g2.body?.prefer === 'direct')
  const pr = await c.handle('POST', '/sources/deepseek/connectivity/probe', {}, 'zh')
  t('probe 返回 methods/advice -> ' + pr.status + ' ' + JSON.stringify(pr.body?.methods?.map(m => m.id + ':' + m.ok)), pr.status === 200 && Array.isArray(pr.body?.methods) && typeof pr.body?.advice === 'string')
  const unknown = await c.handle('GET', '/sources/nosuch/connectivity', undefined, 'zh')
  t('未知来源 404', unknown.status === 404)
} finally { rmSync(home, { recursive: true, force: true }); rmSync(dsh, { recursive: true, force: true }) }
console.log(`RESULT: pass ${pass} / fail ${fail}`)
