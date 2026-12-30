// tests/xiaohuanxiong.mjs — 商汤小浣熊（一期本机登录+网关转发+429多号切换 + 二期回环网页登录）全隔离测试
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DESKTOP_TOKEN_KEYS,
  readRaccoonDesktopAuth,
  writeRaccoonDesktopAuthAtomic,
  createRaccoonRefresher,
  parseRaccoonCatalog,
  buildXiaohuanxiongEntries,
  serveXiaohuanxiongChat,
  buildRaccoonAuthorizeUrl,
  createRaccoonWebLogin,
  __resetRaccoonRateLimitsForTest,
} from '../core/providers/xiaohuanxiong.js'
import { providerCapabilities } from '../core/providers/index.js'
import { createChannelAccess } from '../channels.js'
import { createLocalControl } from '../core/index.js'

let pass = 0
let fail = 0
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra || '') }
}

const makeJwt = (payload) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`
}

const nowSec = Math.floor(Date.now() / 1000)
const tmp = mkdtempSync(join(tmpdir(), 'dmp-xhx-test-'))
const origFetch = globalThis.fetch

try {
  // 1) 桌面端 auth.json 读取与保键序原子写回 + 备份
  {
    const authPath = join(tmp, 'auth.json')
    const at1 = makeJwt({ exp: nowSec + 3600, name: 'TestUser', sid: 'sid-desk-1', owner_type: 'users' })
    const at2 = makeJwt({ exp: nowSec + 10800, name: 'TestUser', sid: 'sid-desk-1', owner_type: 'users' })
    writeFileSync(authPath, JSON.stringify({
      custom_extra: 'keep-me',
      office_identity: 'personal',
      refresh_token: 'rt-old',
      access_token: at1,
    }, null, 2), 'utf8')
    const read1 = readRaccoonDesktopAuth({ authFilePath: authPath })
    t('readRaccoonDesktopAuth 正确读取令牌与 JWT 信息',
      read1 && read1.accessToken === at1 && read1.refreshToken === 'rt-old' && read1.nickname === 'TestUser' && read1.accountKey === 'sid-desk-1')

    const wrote = writeRaccoonDesktopAuthAtomic(authPath, { accessToken: at2, refreshToken: 'rt-new' }, { backupDir: tmp })
    const afterRaw = JSON.parse(readFileSync(authPath, 'utf8'))
    const keys = Object.keys(afterRaw)
    t('writeRaccoonDesktopAuthAtomic 保键序、保留未知字段并生成首次备份',
      wrote === true &&
      keys[0] === DESKTOP_TOKEN_KEYS[0] &&
      keys[1] === DESKTOP_TOKEN_KEYS[1] &&
      keys[2] === 'office_identity' &&
      afterRaw.custom_extra === 'keep-me' &&
      afterRaw.refresh_token === 'rt-new' &&
      existsSync(join(tmp, 'raccoon-desktop-auth.bak.json')),
      JSON.stringify(keys))
  }

  // 2) 单飞刷新 dedup + 429 冷却保护
  {
    let calls = 0
    const atNew = makeJwt({ exp: nowSec + 10800, name: 'R' })
    const refresher = createRaccoonRefresher({
      fetchImpl: async () => {
        calls += 1
        await new Promise((r) => setTimeout(r, 25))
        return new Response(JSON.stringify({ code: 0, data: { access_token: atNew, refresh_token: 'rt-2' } }), { status: 200 })
      },
    })
    const [a, b, c] = await Promise.all([
      refresher.refresh({ accountKey: 'k1', refreshToken: 'rt-1' }),
      refresher.refresh({ accountKey: 'k1', refreshToken: 'rt-1' }),
      refresher.refresh({ accountKey: 'k1', refreshToken: 'rt-1' }),
    ])
    t('单飞刷新：3 个并发调用只发 1 次 /refresh 请求',
      calls === 1 && a.accessToken === atNew && b.refreshToken === 'rt-2' && c.accessToken === atNew,
      `calls=${calls}`)

    const rlRefresher = createRaccoonRefresher({
      fetchImpl: async () => new Response(JSON.stringify({ message: 'too many' }), { status: 429 }),
    })
    let threw = ''
    try { await rlRefresher.refresh({ accountKey: 'k-rl', refreshToken: 'rt-x' }) } catch (e) { threw = e?.code || '' }
    t('刷新 429 进入冷却期', threw === 'refresh_cooldown' && rlRefresher.cooldownMs('k-rl') > 0)
  }

  // 3) model_catalog 解析
  {
    const parsed = parseRaccoonCatalog({
      code: 0,
      data: {
        categories: [
          { type: 'image', models: [{ name: 'img-only' }] },
          {
            type: 'chat',
            default_model: 'sn-glm-5-3-flash',
            models: [
              { name: 'raccoon-work', display_description: 'raccoon-work', visible: true },
              { name: 'hidden-m', display_description: 'Hidden', visible: false },
              {
                name: 'sn-sensenova-6-8-flash-lite',
                description: 'SenseNova-6.8-Flash-Lite',
                display_description: '适合简单问答、内容改写和摘要等轻量任务',
                visible: true,
                tags: ['fast', 'vision'],
                params: { context_window: 256000, max_tokens: 63999 },
                billing_multiplier: 0.2,
                billing_effective_multiplier: 0,
                billing_status: 'limited_free',
                billing_status_note: '限免',
              },
            ],
          },
        ],
      },
    })
    t('parseRaccoonCatalog 过滤隐藏与 raccoon-work 并提取倍率/限免/上下文（name 与 desc 不混淆）',
      parsed.length === 1 &&
      parsed[0].id === 'sn-sensenova-6-8-flash-lite' &&
      parsed[0].name === 'SenseNova-6.8-Flash-Lite' &&
      parsed[0].desc === '适合简单问答、内容改写和摘要等轻量任务' &&
      parsed[0].contextWindow === 256000 &&
      parsed[0].creditMultiplier === 0 &&
      parsed[0].billingDisplay === '限免' &&
      parsed[0].multimodal === true,
      JSON.stringify(parsed))
  }

  // 4) core/providers/index.js 已注册 xiaohuanxiong
  t('providerCapabilities 包含 xiaohuanxiong', providerCapabilities().includes('xiaohuanxiong'))

  // 5) serveXiaohuanxiongChat：401 单飞刷新重试 + 429 多账号切换 + SSE 补 [DONE]
  {
    __resetRaccoonRateLimitsForTest()
    const makeRes = () => {
      const ee = new EventEmitter()
      ee.statusCode = 0
      ee.headers = {}
      ee.chunks = []
      ee.ended = false
      ee.writeHead = (s, h) => { ee.statusCode = s; ee.headers = h || {} }
      ee.write = (c) => { ee.chunks.push(Buffer.isBuffer(c) ? c.toString('utf8') : String(c)); return true }
      ee.end = (c) => { if (c !== undefined) ee.write(c); ee.ended = true }
      return ee
    }
    const writeJson = (r, st, obj) => { r.writeHead(st, { 'content-type': 'application/json' }); r.end(JSON.stringify(obj)) }

    // 5a) 账号1 遇 401 -> 刷新一次 -> 重试成功并返回 SSE（自动补 data: [DONE]）
    const atFresh = makeJwt({ exp: nowSec + 7200 })
    const usedTokens = []
    const refresher = createRaccoonRefresher({
      fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: { access_token: atFresh, refresh_token: 'rt-fresh' } }), { status: 200 }),
    })
    const res1 = makeRes()
    await serveXiaohuanxiongChat({
      payload: { model: 'sn-glm-5-3-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      entry: {
        baseUrl: 'https://xiaohuanxiong.com/api/web/llm/v2',
        adapter: { credentials: { modelHome: tmp, accounts: [{ source: 'slot', accountKey: 'a1', accessToken: makeJwt({ exp: nowSec + 3600 }), refreshToken: 'rt-1' }] } },
      },
      res: res1,
      writeJson,
      refresher,
      fetchImpl: async (_url, opts) => {
        usedTokens.push(opts.headers.Authorization)
        if (usedTokens.length === 1) return new Response('unauthorized', { status: 401 })
        const stream = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'))
            ctrl.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const sseText = res1.chunks.join('')
    t('serveXiaohuanxiongChat 401 刷新重试并补齐 SSE [DONE]',
      res1.statusCode === 200 && usedTokens.length === 2 && usedTokens[1] === `Bearer ${atFresh}` && sseText.includes('hello') && sseText.includes('[DONE]'),
      JSON.stringify({ st: res1.statusCode, usedTokens: usedTokens.length, sseText }))

    // 5b) 账号1 遇 429 -> 立刻切换到账号2 成功
    __resetRaccoonRateLimitsForTest()
    const hitAccs = []
    const res2 = makeRes()
    await serveXiaohuanxiongChat({
      payload: { model: 'sn-glm-5-3-flash', stream: false, messages: [{ role: 'user', content: 'hi' }] },
      entry: {
        baseUrl: 'https://xiaohuanxiong.com/api/web/llm/v2',
        adapter: {
          credentials: {
            modelHome: tmp,
            accounts: [
              { source: 'slot', accountKey: 'acc1', accessToken: makeJwt({ exp: nowSec + 3600, id: 1 }), refreshToken: '' },
              { source: 'slot', accountKey: 'acc2', accessToken: makeJwt({ exp: nowSec + 3600, id: 2 }), refreshToken: '' },
            ],
          },
        },
      },
      res: res2,
      writeJson,
      fetchImpl: async (_url, opts) => {
        hitAccs.push(opts.headers.Authorization)
        if (hitAccs.length === 1) return new Response('rate limit', { status: 429 })
        return new Response(JSON.stringify({ choices: [{ message: { content: 'from-acc2' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    t('serveXiaohuanxiongChat 429 自动切换下一账号成功',
      res2.statusCode === 200 && hitAccs.length === 2 && res2.chunks.join('').includes('from-acc2'))
  }

  // 6) buildXiaohuanxiongEntries + 隔离测试 authFilePath
  {
    const authPath = join(tmp, 'desktop-build.json')
    writeFileSync(authPath, JSON.stringify({
      access_token: makeJwt({ exp: nowSec + 3600, name: 'Builder' }),
      refresh_token: 'rt-b',
    }))
    const entries = await buildXiaohuanxiongEntries({
      modelHome: tmp,
      dshHome: tmp,
      authFilePath: authPath,
      fetchImpl: async () => new Response(JSON.stringify({
        code: 0,
        data: { categories: [{ type: 'chat', models: [{ name: 'sn-glm-5-3-flash', display_description: 'GLM-5.3-Flash', visible: true, params: { context_window: 1000000 } }] }] },
      }), { status: 200 }),
    })
    t('buildXiaohuanxiongEntries 返回网关条目与模型元数据',
      entries.length === 1 && entries[0].adapterName === 'xiaohuanxiong' && entries[0].models[0] === 'sn-glm-5-3-flash')
  }

  // 7) 第二期：desktop_callback=loopback 本地回环网页授权登录
  {
    const u = buildRaccoonAuthorizeUrl({ state: 'abc', redirectUrl: 'http://127.0.0.1:12345/auth/callback' })
    t('buildRaccoonAuthorizeUrl 含 desktop_callback=loopback 与 login_source=desktop',
      u.includes('desktop_callback=loopback') && u.includes('login_source=desktop') && u.includes('state=abc'))

    let saved = null
    const mgr = createRaccoonWebLogin({
      openBrowser: () => true,
      fetchImpl: async (url) => {
        if (String(url).includes('/login_with_authorization_code')) {
          return new Response(JSON.stringify({ code: 0, data: { access_token: makeJwt({ exp: nowSec + 3600, name: 'WebUser' }), refresh_token: 'rt-web' } }), { status: 200 })
        }
        if (String(url).includes('/model_catalog')) {
          return new Response(JSON.stringify({ code: 0, data: { categories: [{ type: 'chat', models: [{ name: 'm1', visible: true }] }] } }), { status: 200 })
        }
        if (String(url).includes('/user_info')) {
          return new Response(JSON.stringify({ code: 0, data: { name: 'WebUser', owner_type: 'personal' } }), { status: 200 })
        }
        throw new Error('unexpected url: ' + url)
      },
    })
    const started = await mgr.start({ slotId: 'secondary', onSave: async (x) => { saved = x } })
    const authUrl = new URL(started.url)
    const state = authUrl.searchParams.get('state')
    const cbBase = authUrl.searchParams.get('redirect')

    const badRes = await fetch(`${cbBase}?code=c1&state=wrong-state`)
    t('回环登录拒绝错误 state (400)', badRes.status === 400)

    // 重新发起以测试成功回调
    const started2 = await mgr.start({ slotId: 'secondary', onSave: async (x) => { saved = x } })
    const authUrl2 = new URL(started2.url)
    const okRes = await fetch(`${authUrl2.searchParams.get('redirect')}?code=good-code&state=${authUrl2.searchParams.get('state')}`)
    await new Promise((r) => setTimeout(r, 80))
    const doneSt = mgr.status()
    t('回环登录校验 state、换双令牌、校验目录并保存槽位成功',
      okRes.status === 200 && doneSt.phase === 'done' && saved && saved.slotId === 'secondary' && saved.refreshToken === 'rt-web' && saved.nickname === 'WebUser',
      JSON.stringify({ status: okRes.status, doneSt, saved }))
    mgr.dispose()
  }

  // 8) channels.js xiaohuanxiongLoad 与 control.js / index.js / client.js 接线检查
  {
    const at = makeJwt({ exp: nowSec + 3600, name: 'ChanUser' })
    globalThis.fetch = async (url) => {
      if (String(url).includes('/model_catalog')) {
        return new Response(JSON.stringify({ code: 0, data: { categories: [{ type: 'chat', models: [{ name: 'sn-glm-5-3-flash', display_description: 'GLM-5.3-Flash', visible: true }] }] } }), { status: 200 })
      }
      if (String(url).includes('/points/v1/balance')) {
        return new Response(JSON.stringify({ code: 0, data: { total: 888 } }), { status: 200 })
      }
      throw new Error('unexpected url: ' + url)
    }
    const access = createChannelAccess({
      dshHome: tmp,
      profileDir: tmp,
      getChannelCredential: async (id) => id === 'xiaohuanxiong' ? { token: at, label: 'ChanUser' } : null,
      getChannelCredentials: async (id) => id === 'xiaohuanxiong' ? [{ token: at, label: 'ChanUser', slotId: 'primary' }] : [],
    })
    const loaded = await access.load('xiaohuanxiong')
    t('channels.js xiaohuanxiongLoad 拉取真实模型目录与积分余额',
      loaded.status === 'signed-in' && loaded.models.length === 1 && loaded.credits?.total === 888,
      JSON.stringify({ status: loaded.status, models: loaded.models.length, credits: loaded.credits }))
    const tested = await access.action('xiaohuanxiong', 'test-model', { model: 'sn-glm-5-3-flash' })
    t('channels.js xiaohuanxiongAction(test-model) 可用', tested.ok === true, JSON.stringify(tested))

    const ctrl = createLocalControl({ modelHome: tmp, dshHome: tmp, profileDir: tmp })
    const stRes = await ctrl.handle('GET', '/channels/xiaohuanxiong/loopback-login/status', undefined, 'zh')
    t('control.js GET /channels/xiaohuanxiong/loopback-login/status 正常',
      stRes.status === 200 && stRes.body?.phase === 'idle',
      JSON.stringify(stRes))

    const idxSrc = readFileSync(join(process.cwd(), 'index.js'), 'utf8')
    const uiSrc = readFileSync(join(process.cwd(), 'client.js'), 'utf8')
    t('index.js 白名单与 client.js RaccoonLoopbackCard 接线完整',
      idxSrc.includes('loopback-login/status') &&
      idxSrc.includes('loopback-login/(start|cancel)') &&
      uiSrc.includes('RaccoonLoopbackCard') &&
      uiSrc.includes('desktop_callback=loopback'))
  }
} finally {
  globalThis.fetch = origFetch
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`XIAOHUANXIONG RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
