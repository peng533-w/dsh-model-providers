// All provider traffic is synthetic. Only the gateway itself uses loopback HTTP.
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAccountRoutes } from '../core/account-routes.js'
import { uninstallOfficialCli } from '../core/account-acp.js'
import { createAccountAuth } from '../core/account-auth.js'
import { createLocalGateway, resolveUpstreamModel } from '../core/local-gateway.js'
import { createLocalControl } from '../core/control.js'
import { existingProviders, findProfilePatch } from '../core/dsh-sync.js'
import { apply } from '../index.js'
import { Readable } from 'node:stream'

const root = await mkdtemp(join(tmpdir(), 'dmp-accounts-'))
const modelHome = join(root, 'model')
const profileDir = join(root, 'profiles', 'web')
const desktop = join(root, 'profiles', 'desktop')
const cfg = join(modelHome, 'config.json')
const cliFile = join(root, 'agent.mjs')
const original = '- id: llm-pi-ai\n  config:\n    providers:\n      keep-me:\n        displayName: "KeepMe"\n'
const patch = dir => join(dir, 'cordis.patch.yml')
const ids = ['qwenwork', 'trae', 'qoder', 'doubao']
const env = {
  DSH_ENABLE_ACCOUNT_ACP: '1', DSH_TRAE_ACP_EXE: process.execPath, DSH_QODER_ACP_EXE: process.execPath,
  DSH_QWENWORK_APP_ID: 'qw-app', DSH_QWENWORK_ACCESS_TOKEN: 'fake-qw', DSH_DOUBAO_USER_ACCESS_TOKEN: 'fake-db',
  OPENAI_API_KEY: 'not-for-agent', NODE_OPTIONS: '--version', SYSTEMROOT: process.env.SYSTEMROOT, PATH: process.env.PATH,
}
const calls = []
const launch = (exe, args, opts) => {
  assert.equal(opts.shell, false)
  assert.equal(opts.env.OPENAI_API_KEY, undefined)
  assert.equal(opts.env.DSH_QWENWORK_ACCESS_TOKEN, undefined)
  assert.equal(opts.env.NODE_OPTIONS, undefined)
  assert.ok(!args.includes('--yolo'))
  const id = args.includes('--acp') ? 'qoder' : 'trae'
  if (id === 'qoder') {
    assert.ok(args.includes('--strict-mcp-config'))
    assert.equal(args[args.indexOf('--tools') + 1], '')
  } else assert.ok(args.includes('sandbox_mode="read-only"'))
  calls.push({ id, args })
  return spawn(exe, [cliFile, id], opts)
}
const json = (data, status = 200) => Response.json(data, { status })
const event = (name, data) => 'event: ' + name + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n'
const lifecycle = (status, reply_id = 'user') => event('message.' + status, {
  session_id: 'sess', message_id: 'assistant',
  message: { id: 'assistant', reply_id, status, role: 'assistant' },
})
const dbText = (id, text) => event('text', { message_id: 'assistant', id, text, type: 'text' })
function stream (str) {
  const bytes = Buffer.from(str)
  return new Response(new ReadableStream({
    start (controller) {
      for (let pos = 0; pos < bytes.length; pos += 7) controller.enqueue(bytes.subarray(pos, pos + 7))
      controller.close()
    },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
}
let scenario = ''
let turns = 0
async function request (url, init) {
  const { hostname, pathname } = new URL(url)
  const body = init.body && JSON.parse(init.body)
  calls.push({ hostname, pathname, body })
  assert.equal(init.redirect, 'error')
  if (hostname === 'openapi.qwenwork.cn') {
    assert.equal(init.headers.Authorization, 'Bearer fake-qw')
    if (pathname === '/v1/session/session-modes') return json({ items: [{ mode: 'smart', name: '智能' }] })
    if (pathname === '/v1/session/sessions') {
      assert.equal(body.app_id, 'qw-app')
      assert.ok(body.text.includes('你好') || body.text.includes('OK'))
      if (scenario === 'auth') return json({ error: 'fake-qw' }, 401)
      turns = 0
      return json({ app_id: body.app_id, session_id: 'sid', first_turn_id: 't1' }, 202)
    }
    if (pathname === '/v1/session/sessions/sid/cancel') return json({ status: 'cancelling' }, 202)
    assert.equal(pathname, '/v1/session/sessions/sid/turns/t1')
    const status = scenario || (++turns > 1 ? 'completed' : 'running')
    return json({ session_id: 'sid', turn_id: 't1', status, final_message: '千问回复' })
  }
  assert.equal(hostname, 'open.doubao.com')
  assert.equal(init.headers.Authorization, 'Bearer fake-db')
  if (pathname === '/open-apis/agent/v1/models') return json({ code: 0, data: { items: [{ id: 'seed', name: 'Seed' }] } })
  if (pathname === '/open-apis/agent/v1/sessions') {
    assert.equal(body.initial_events[0].type, 'user.message')
    assert.match(body.initial_events[0].contents[0].text, /你好|OK/)
    if (scenario === 'business') return json({ code: 3440001, msg: 'fake-db' })
    return json({ code: 0, data: { id: 'sess', messages: [{ id: 'user', role: 'user' }] } })
  }
  if (pathname.endsWith('/events')) {
    assert.equal(body.events[0].type, 'user.interrupt')
    return json({ code: 0 })
  }
  assert.equal(pathname, '/open-apis/agent/v1/sessions/sess/events/user')
  assert.equal(init.headers.Accept, 'text/event-stream')
  return stream(': ping\r\n\r\n' + lifecycle('in_progress', scenario === 'mismatch' ? 'wrong' : 'user') +
    event('text.delta', { id: 'item', delta: '预览' }) + event('reasoning', { text: '私有' }) +
    dbText('item', '豆包') + dbText('item', '豆包') + dbText('second', '回复') +
    (scenario === 'eof' ? '' : lifecycle(scenario || 'completed')))
}

for (const dir of [modelHome, profileDir, desktop]) await mkdir(dir, { recursive: true })
for (const dir of [profileDir, desktop]) await writeFile(patch(dir), original)
await writeFile(cfg, '{}')
await writeFile(join(modelHome, 'engine.yaml'), 'server:\n  port: 9934\napi-keys:\n  openai-compatibility: []\n')
await writeFile(cliFile, [
  "import {createInterface} from 'node:readline'",
  "const id = process.argv[2], send = m => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...m})+'\\n')",
  "const update = (text,sessionId='sid') => send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})",
  "let pending,model='default'",
  "createInterface({input:process.stdin}).on('line',line=>{",
  " const m=JSON.parse(line); const answer=result=>send({id:m.id,result});",
  " if(m.method==='initialize') answer({protocolVersion:1})",
  " if(m.method==='session/new') answer({sessionId:'sid', ...(id==='trae'?{configOptions:[{category:'model',id:'model',options:[{name:'Pro',value:'pro'}]}]}:{models:{availableModels:[{modelId:'fast',name:'Fast'}]}})})",
  " if(m.method==='session/set_config_option'){model=m.params.value;answer({})}",
  " if(m.method==='session/set_model'){model=m.params.modelId;answer({})}",
  " if(m.method==='session/prompt'){",
  " const t=m.params.prompt[0].text;if(t.includes('HANG'))return;",
  " if(t.includes('EMPTY')){answer({stopReason:'end_turn'});return}",
  " if(t.includes('HISTORY')&&!t.includes('OLD'))process.exit(4);",
  " pending=m.id;send({id:33,method:'session/request_permission',params:{sessionId:'sid'}})",
  " }else if(m.id===33){if(m.result.outcome.outcome!=='cancelled')process.exit(5);update('wrong','elsewhere');update(id);update('-'+model);send({id:pending,result:{stopReason:'end_turn',usage:{inputTokens:4,outputTokens:2}}})}",
  "})",
].join('\n'))

const opts = { modelHome, env, request, launch, pollMs: 2, timeoutMs: 4500 }
const accounts = createAccountRoutes(opts)
const gateway = createLocalGateway({ modelHome, dshHome: root, accounts, port: 0, applyEnv: false })
const core = createLocalControl({ modelHome, dshHome: root, profileDir, localGateway: gateway, bridge: { enabled: false }, codexHome: join(root, 'codex') })
const admin = (id, action, body = {}) => core.handle('POST', '/original-accounts/' + id + '/' + action, body)
const status = async () => (await core.handle('GET', '/original-accounts/status')).body
const savedKey = process.env.DSH_MODEL_API_KEY
delete process.env.DSH_MODEL_API_KEY
const starts = await Promise.all([gateway.start(), gateway.start(), gateway.start()])
const start = starts[0]
assert.ok(starts.every(s => s.running && s.port === start.port))
const key = JSON.parse(await readFile(join(modelHome, 'secrets.json'))).gatewayKey
const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + key }
const post = (model, data = {}, responses = false, options = {}) => fetch(start.baseURL + (responses ? '/responses' : '/chat/completions'), {
  method: 'POST', headers, body: JSON.stringify({ model, ...(responses ? { input: '你好' } : { messages: [{ role: 'user', content: '你好' }] }), ...data }), ...options,
})
const models = async () => (await (await fetch(start.baseURL + '/models', { headers })).json()).data.map(m => m.id)
const run = (name, fn) => test(name, async () => { scenario = ''; calls.length = 0; await fn() })
try {
  await run('default off and cross-provider collisions fail closed', async () => {
    assert.deepEqual(createAccountRoutes({ modelHome, env: {} }).entries(), [])
    const entries = [{ name: 'ark', models: [{ alias: 'doubao/account-agent', raw: 'trae-account-agent' }] }]
    assert.equal(resolveUpstreamModel(entries, 'doubao/account-agent'), null)
    assert.equal(resolveUpstreamModel(entries, 'trae-account-agent'), null)
    assert.equal(resolveUpstreamModel(accounts.entries(), 'fast'), null)
    assert.equal((await fetch(start.baseURL + '/models')).status, 401)
    assert.deepEqual(await models(), ids.map(id => id + '/account-agent'))
    assert.equal((await post('trae/unknown')).status, 404)
    assert.equal((await post('qoder/account-agent', {}, false, { headers: { ...headers, origin: 'https://evil.invalid' } })).status, 403)
    assert.doesNotMatch(JSON.stringify(await status()), /fake-qw|fake-db|not-for-agent/)
    assert.equal(calls.length, 0)
  })
  await run('reject unsupported history, forced tools, binary content and oversized input before billing', async () => {
    for (const data of [
      { tool_choice: { type: 'function', function: { name: 'danger' } } },
      { messages: [{ role: 'assistant', content: '', tool_calls: [{}] }, { role: 'user', content: '你好' }] },
      { tools: [{ type: 'function' }], tool_choice: 'required' }, { messages: [{ role: 'tool', content: 'r' }] },
      { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://example.org' } }] }] },
      { messages: [{ role: 'user', content: 'a'.repeat(62000) }] }, { messages: [] },
    ]) assert.equal((await post('trae/account-agent', data)).status, 400)
    assert.equal((await post('doubao/account-agent', { input: [{ type: 'function_call' }] }, true)).status, 400)
    assert.equal(calls.length, 0)
  })
  await run('optional tool declarations from DSH never reach the provider', async () => {
    for (const [tool_choice, responses] of [['auto', false], [undefined, true], ['none', false]]) {
      const data = { tools: [{ type: 'function', function: { name: 'test_tool', description: 'hidden-definition' } }], tool_choice }
      const response = await post('qwenwork/account-agent', data, responses)
      assert.equal(response.status, 200)
      await response.text()
    }
    assert.equal(calls.filter(c => c.body?.text).length, 3)
    assert.doesNotMatch(JSON.stringify(calls), /hidden-definition|test_tool/)
  })
  await run('occupied gateway port blocks account sync before changing profile or preferences', async () => {
    const other = createLocalGateway({ modelHome, dshHome: root, accounts, port: start.port, applyEnv: false })
    const ctl = createLocalControl({ modelHome, dshHome: root, profileDir, localGateway: other, bridge: { enabled: false }, codexHome: join(root, 'codex') })
    try {
      for (const [path, payload] of [['/dsh/auto-sync', { on: true }], ['/dsh/sync', {}], ['/codex/sync', { model: 'doubao/account-agent' }]]) {
        const result = await ctl.handle('POST', path, payload)
        assert.equal(result.status, 409)
        assert.equal(result.body.error.code, 'account_gateway_unavailable')
      }
      assert.notEqual(JSON.parse(await readFile(cfg)).autoSyncDsh, true)
      assert.equal(await readFile(patch(profileDir), 'utf8'), original)
    } finally { await other.stop() }
  })
  await run('only confirmed admin tests send prompts, no legacy catalog proof', async () => {
    for (const id of ids) {
      const res = await core.handle('POST', '/models/test', { sourceId: id, model: 'foo' })
      assert.equal(res.body.inferenceVerified, false)
      assert.equal((await admin(id, 'test')).status, 400)
    }
    assert.equal(calls.length, 0)
    const test = await admin('qwenwork', 'test', { confirm: true })
    assert.equal(test.body.inferenceVerified, true)
    assert.equal(test.body.quotaVerified, false)
    assert.equal(test.body.answer, '千问回复')
    assert.doesNotMatch(JSON.stringify(await status()), /千问回复/)
  })
  await run('four native catalogs, reject unknown model, persist selections', async () => {
    for (const [i, id] of ids.entries()) {
      const model = ['smart', 'pro', 'fast', 'seed'][i]
      const result = await admin(id, 'models')
      assert.equal(result.body.models?.[0].id, model, JSON.stringify(result))
      assert.equal((await admin(id, 'select', { models: ['wrong'] })).status, 400)
      assert.equal((await admin(id, 'select', { models: [model] })).status, 200)
      assert.ok((await models()).includes(id + '/account/' + model))
    }
    assert.equal(createAccountRoutes(opts).entries()[0].models[1].raw, 'smart')
    assert.equal((await core.handle('GET', '/codex/status')).body.models.length, 8)
  })
  await run('chat overview and credit chip do not attribute check-in credits to account sessions', async () => {
    const overview = (await core.handle('GET', '/overview')).body.accountChat
    assert.equal(overview.qwenwork.replied, true)
    assert.equal(overview.qoder.replied, null)
    for (const id of ids) assert.equal(overview[id].models.length, 2)
    assert.doesNotMatch(JSON.stringify(overview), /fake-|secret-test|千问回复/)
    const dir = join(root, 'storages', 'session_projcache', 'sessions')
    await mkdir(dir, { recursive: true })
    for (const id of ids) {
      const pending = { provider: 'dsh-model-' + id, model: id + '/account-agent' }
      await writeFile(join(dir, 'session-mock.json'), JSON.stringify({ record: { rows: { modelSelection: { val: { pending } } } } }))
      const credit = (await core.handle('GET', '/credit/current?session=mock&refresh=1')).body
      assert.equal(credit.provider, id)
      assert.equal(credit.line, null)
      assert.equal(credit.account, '')
      assert.equal(credit.quotaVerified, false)
    }
  })
  await run('Trae ACP config, permission denial, text history, CLI usage and process cleanup', async () => {
    const reply = await post('trae/account/pro', { messages: [{ role: 'user', content: 'OLD' }, { role: 'assistant', content: 'yes' }, { role: 'user', content: 'HISTORY' }] })
    const data = await reply.json()
    assert.equal(data.choices?.[0].message.content, 'trae-pro', JSON.stringify(data))
    assert.equal(data.usage.total_tokens, 6)
    assert.equal(calls.length, 1)
  })
  await run('Trae ACP route takes precedence over direct channel-providers.json snapshot', async () => {
    const snapPath = join(modelHome, 'channel-providers.json')
    await writeFile(snapPath, JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      entries: [{
        name: 'trae',
        label: 'Trae CN',
        baseUrl: 'https://trae-api-cn.mchost.guru',
        adapterName: 'trae',
        isChannel: true,
        models: ['glm-5.2'],
      }],
    }))
    try {
      const list = await models()
      assert.ok(list.includes('trae/account-agent'), JSON.stringify(list))
      assert.ok(list.includes('trae/account/pro'), JSON.stringify(list))
      assert.ok(!list.includes('trae/glm-5.2'), JSON.stringify(list))
      const reply = await post('trae/account/pro', { messages: [{ role: 'user', content: '你好' }] })
      const data = await reply.json()
      assert.equal(data.choices?.[0].message.content, 'trae-pro', JSON.stringify(data))
    } finally {
      await rm(snapPath, { force: true })
    }
  })
  await run('Qoder ACP set_model, SSE and legacy alias', async () => {
    const s = await (await post('qoder/account/fast', { stream: true })).text()
    assert.match(s, /qoder.*\n\n.*-fast/s)
    assert.match(s, /\[DONE\]/)
    assert.doesNotMatch(s, /wrong/)
    assert.equal((await (await post('qoder-account-agent')).json()).choices[0].message.content, 'qoder-default')
  })
  await run('QwenWork creation submits once, poll the matching turn to completion', async () => {
    const data = await (await post('qwenwork/account/smart', {}, true)).json()
    assert.equal(data.output_text, '千问回复')
    assert.equal(calls[0].body.mode, 'smart')
    assert.equal(calls.filter(c => c.body).length, 1)
    assert.equal(turns, 2)
  })
  await run('Doubao SSE handles split UTF-8, ignores reasoning, deduplicates frames, uses requested model', async () => {
    const s = await (await post('doubao/account/seed', { stream: true }, true)).text()
    assert.match(s, /response.completed/)
    assert.match(s, /"output_text":"豆包回复"/)
    assert.doesNotMatch(s, /私有|预览|豆包豆包/)
    assert.equal(calls[0].body.agent_config.model_config.model, 'seed')
    assert.equal(calls[0].body.initial_events.length, 1)
    assert.equal(calls.length, 2)
  })
  await run('errors stop at selected provider and cannot masquerade as success', async () => {
    for (const mode of ['failed', 'interrupted', 'auth', 'action_required']) {
      scenario = mode
      const r = await post('qwenwork/account-agent')
      assert.equal(r.ok, false)
      assert.doesNotMatch(await r.text(), /fake-qw|千问回复/)
    }
    assert.match(calls.at(-1).pathname, /cancel$/)
    for (const mode of ['eof', 'failed', 'cancelled', 'business', 'mismatch']) {
      scenario = mode
      const r = await post('doubao/account-agent')
      assert.equal(r.ok, false)
      const failure = await r.json()
      assert.ok(failure.error)
      assert.equal(failure.choices, undefined)
      assert.doesNotMatch(JSON.stringify(failure), /fake-db/)
    }
    assert.equal(calls.at(-1).body.events[0].type, 'user.interrupt')
    scenario = 'failed'
    const failed = await (await post('doubao/account-agent', { stream: true }, true)).text()
    assert.match(failed, /response.failed/)
    assert.doesNotMatch(failed, /response.completed/)
    assert.equal((await status()).sources.find(s => s.id === 'doubao').last.inferenceVerified, false)
  })
  await run('empty text fails, timeouts and client cancellation terminate work', async () => {
    assert.equal((await post('trae/account-agent', { messages: [{ role: 'user', content: 'EMPTY' }] })).status, 502)
    const fast = createAccountRoutes({ ...opts, timeoutMs: 450 })
    await assert.rejects(fast.run('qoder', '', 'HANG'), e => e.status === 504)
    scenario = 'running'
    const abort = new AbortController()
    const chat = post('qwenwork/account-agent', {}, false, { signal: abort.signal })
    for (let i = 0; i < 80 && !calls.some(c => c.pathname?.endsWith('/turns/t1')); i++) await new Promise(r => setTimeout(r, 10))
    abort.abort()
    await assert.rejects(chat)
    for (let i = 0; i < 80 && !calls.some(c => c.pathname?.endsWith('/cancel')); i++) await new Promise(r => setTimeout(r, 10))
    assert.ok(calls.some(c => c.pathname?.endsWith('/cancel')))
  })
  await run('active Web profile only, disabled routes removed, no grant in YAML', async () => {
    assert.equal(await findProfilePatch(root, join(root, 'missing')), null)
    const sync = await core.handle('POST', '/dsh/auto-sync', { on: true })
    assert.equal(sync.status, 200, JSON.stringify(sync))
    const content = await readFile(patch(profileDir), 'utf8')
    assert.ok(content.includes('baseURL: ' + start.baseURL))
    const map = existingProviders(content)
    for (const id of ids) assert.equal(map.get('dsh-model-' + id)?.length, 2)
    assert.doesNotMatch(content, /fake-|Bearer/)
    assert.equal(await readFile(patch(desktop), 'utf8'), original)
    const inFlight = post('qoder/account-agent', { messages: [{ role: 'user', content: 'HANG' }] })
    for (let i = 0; i < 80 && !calls.some(c => c.id === 'qoder'); i++) await new Promise(r => setTimeout(r, 10))
    assert.ok(calls.some(c => c.id === 'qoder'))
    await core.handle('POST', '/sources/qoder/disable', {})
    assert.equal((await inFlight).status, 504)
    assert.ok(!(await models()).some(m => m.startsWith('qoder/')))
    assert.equal((await post('qoder-account-agent')).status, 404)
    assert.ok(!existingProviders(await readFile(patch(profileDir), 'utf8')).has('dsh-model-qoder'))
    assert.equal((await core.handle('POST', '/dsh/auto-sync', { on: false })).status, 200)
    assert.deepEqual([...existingProviders(await readFile(patch(profileDir), 'utf8')).keys()], ['keep-me'])
    assert.equal(await readFile(patch(desktop), 'utf8'), original)
  })
  for (const id of ['qwenwork', 'doubao']) await run(id + ' OAuth PKCE, state, redirect, replay protection and serialized refresh', async () => {
    let count = 0
    let authUrl
    const auth = createAccountAuth({ modelHome, env: {}, request: async (url, opts) => {
      const data = id === 'qwenwork' ? JSON.parse(opts.body) : Object.fromEntries(new URLSearchParams(opts.body))
      assert.equal(url, id === 'qwenwork' ? 'https://openapi.qwenwork.cn/oapi/v1/oauth2/accessToken' : 'https://accounts.doubao.com/oauth/v3/token')
      assert.equal(data.client_secret, 'secret-test')
      assert.equal(opts.redirect, 'error')
      if (++count === 1) {
        assert.equal(data.code, 'a-code')
        assert.equal(createHash('sha256').update(data.code_verifier).digest('base64url'), authUrl.searchParams.get('code_challenge'))
      } else assert.equal(data.refresh_token, 'refresh-1')
      return json({ access_token: 'access-' + count, expires_in: count === 1 ? 1 : 7200, refresh_token: 'refresh-' + count })
    } })
    const redirectUri = 'http://127.0.0.1:35000/callback'
    const form = { appId: 'app', appSecret: 'secret-test', redirectUri, offline: true }
    assert.throws(() => auth.authorize(id, { ...form, redirectUri: 'http://example.org/callback' }))
    authUrl = new URL(auth.authorize(id, form).url)
    assert.doesNotMatch(authUrl.href, /secret-test/)
    const redirectUrl = redirectUri + '?code=a-code&state=' + authUrl.searchParams.get('state')
    await assert.rejects(auth.callback(id, { redirectUrl: redirectUrl + 'X' }))
    await assert.rejects(auth.callback(id, { redirectUrl: redirectUrl.replace('callback', 'other') }))
    await auth.callback(id, { redirectUrl })
    await assert.rejects(auth.callback(id, { redirectUrl }))
    const tokens = await Promise.all([auth.current(id), auth.current(id), auth.current(id)])
    assert.equal(count, 2)
    assert.ok(tokens.every(g => g.token === 'access-2'))
    assert.doesNotMatch(JSON.stringify(auth.status(id)), /access-2|secret-test|refresh-2/)
    await auth.disconnect(id)
    assert.equal(auth.status(id).configured, false)
  })
  await run('default OAuth grant keeps no secret or refresh token and checks granted scopes', async () => {
    const id = 'doubao'
    const redirectUri = 'https://example.org/grant'
    let scope = 'doubao:session:create'
    const auth = createAccountAuth({ modelHome, env: {}, request: async () => json({
      access_token: 'access-ok', expires_in: 7200, refresh_token: 'do-not-keep', scope,
    }) })
    const grant = async () => {
      const link = new URL(auth.authorize(id, { appId: 'demo', appSecret: 'secret-test', redirectUri, catalog: false }).url)
      assert.doesNotMatch(link.searchParams.get('scope'), /offline_access|doubao:model:read/)
      return auth.callback(id, { redirectUrl: redirectUri + '?code=test&state=' + link.searchParams.get('state') })
    }
    await assert.rejects(grant, e => e.status === 403)
    scope += ' doubao:session.event:read doubao:session.event:write'
    await grant()
    assert.equal(auth.status(id).saved, true)
    assert.equal(auth.status(id).renewable, false)
    const path = join(modelHome, 'account-oauth', id, 'grant.json')
    assert.doesNotMatch(await readFile(path, 'utf8'), /do-not-keep|secret-test/)
    await auth.disconnect(id)
    assert.deepEqual(JSON.parse(await readFile(path)), {})
    assert.equal(createAccountAuth({ modelHome, env: { DSH_QWENWORK_ACCESS_TOKEN: 'user-token' } }).status('qwenwork').needsAppId, true)
  })
  await run('host API enforces local authorization and redacts secrets', async () => {
    const routes = new Map(), cleanup = []
    const old = [process.env.DSH_HOME, process.env.DSH_MODEL_HOME, process.env.DSH_PROFILE_DIR]
    process.env.DSH_HOME = root
    process.env.DSH_MODEL_HOME = modelHome
    process.env.DSH_PROFILE_DIR = profileDir
    try {
      apply({ effect: f => cleanup.push(f()), inject: (deps, f) => f({ webServer: { register: r => { routes.set(r.path, r.handler) } }, effect: fn => cleanup.push(fn()) }) })
      async function call (path, envelope, head) {
        const req = Readable.from([Buffer.from(JSON.stringify(envelope))])
        Object.assign(req, { method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: { 'content-type': 'application/json', host: 'localhost:3000', origin: 'http://localhost:3000', ...head } })
        const res = { writeHead (status) { this.status = status }, end (data) { this.body = JSON.parse(data) } }
        await routes.get('/api-model-providers/' + path)(req, res)
        return res
      }
      const token = (await call('token', {})).body.token
      const header = { 'x-model-providers-token': token }
      const st = await call('call', { method: 'GET', path: '/original-accounts/status' }, header)
      assert.equal(st.body.sources.length, 4)
      const action = { method: 'POST', path: '/original-accounts/qwenwork/authorize', body: { appId: 'qw', appSecret: 'secret-test', redirectUri: 'https://example.org/cb' } }
      assert.equal((await call('call', action, {})).status, 403)
      assert.equal((await call('call', action, { ...header, 'x-forwarded-for': 'test' })).status, 403)
      assert.equal((await call('call', action, { ...header, origin: 'https://evil.invalid' })).status, 403)
      assert.equal((await call('call', action, { ...header, origin: 'null' })).status, 403)
      // DSH Desktop (Electron) may omit the Origin header on loopback requests with a valid token.
      const detectReq = { method: 'POST', path: '/original-accounts/trae/acp-detect', body: {} }
      const detectNoOrigin = await call('call', detectReq, { ...header, origin: undefined })
      assert.equal(detectNoOrigin.status, 200)
      assert.equal(detectNoOrigin.body?.ok, true)
      assert.equal((await call('call', detectReq, { ...header, origin: undefined, 'sec-fetch-site': 'cross-site' })).status, 403)
      const r = await call('call', action, header)
      assert.ok(r.body.url.startsWith('https://open.qwenwork.cn/oauth2/auth?'))
      assert.doesNotMatch(r.body.url, /secret-test/)
    } finally {
      for (const dispose of cleanup) await dispose?.()
      for (const [i, key] of ['DSH_HOME', 'DSH_MODEL_HOME', 'DSH_PROFILE_DIR'].entries()) {
        if (old[i] == null) delete process.env[key]
        else process.env[key] = old[i]
      }
    }
  })
  await run('Trae CLI acp-install, acp-uninstall and isolated uninstallOfficialCli', async () => {
    const fakeLocal = await mkdtemp(join(tmpdir(), 'dmp-trae-local-'))
    const instRoot = join(fakeLocal, 'Programs', 'TraeCLI')
    const stateRoot = join(fakeLocal, 'TraeCLI')
    await mkdir(join(instRoot, 'bin'), { recursive: true })
    await mkdir(stateRoot, { recursive: true })
    const fakeExe = join(instRoot, 'bin', 'traex.exe')
    await writeFile(fakeExe, 'stub')
    const tmpCfgHome = await mkdtemp(join(tmpdir(), 'dmp-trae-cfg-'))
    try {
      await writeFile(join(tmpCfgHome, 'config.json'), JSON.stringify({ accountAcp: { enabled: true, traeExe: fakeExe } }))
      const cliRoutes = createAccountRoutes({
        modelHome: tmpCfgHome,
        env: { ...env, LOCALAPPDATA: fakeLocal },
        installCli: async () => ({ ok: true, exePath: fakeExe, version: '0.226.0' }),
        uninstallCli: (id, o) => uninstallOfficialCli(id, { env: { ...env, LOCALAPPDATA: fakeLocal }, ...o }),
      })
      const installed = await cliRoutes.action('trae', 'acp-install', {})
      assert.equal(installed.ok, true)
      assert.equal(installed.version, '0.226.0')
      const uninstalled = await cliRoutes.action('trae', 'acp-uninstall', {})
      assert.equal(uninstalled.uninstalled, true)
      assert.equal(uninstalled.removed.length, 2)
      const afterCfg = JSON.parse(await readFile(join(tmpCfgHome, 'config.json'), 'utf8'))
      assert.equal(afterCfg.accountAcp?.traeExe, undefined)
      assert.equal(afterCfg.accountAcp?.enabled, false)
    } finally {
      await rm(fakeLocal, { recursive: true, force: true })
      await rm(tmpCfgHome, { recursive: true, force: true })
    }
  })
  await run('Feature 4: Doubao OAuth loopback auto-callback binds 127.0.0.1, redeems code, closes server & cancels cleanly', async () => {
    const tmpAuthHome = await mkdtemp(join(tmpdir(), 'dmp-db-loop-'))
    try {
      let seenCode = ''
      const auth = createAccountAuth({
        modelHome: tmpAuthHome,
        env: {},
        request: async (url, opts) => {
          const data = Object.fromEntries(new URLSearchParams(opts.body))
          seenCode = data.code
          return json({ access_token: 'loop-token-ok', expires_in: 7200 })
        },
      })
      const started = await auth.authorizeLoopback('doubao', {
        appId: 'db-app',
        appSecret: 'secret-loop',
        redirectUri: 'http://127.0.0.1:0/oauth/doubao/callback',
        catalog: false,
        offline: false,
      })
      assert.equal(started.loopback, true)
      assert.ok(started.loopbackPort > 0)
      assert.ok(started.redirectUri.includes(':' + started.loopbackPort + '/oauth/doubao/callback'))
      const stateVal = new URL(started.url).searchParams.get('state')
      const cbRes = await fetch(`http://127.0.0.1:${started.loopbackPort}/oauth/doubao/callback?code=loop-code&state=${encodeURIComponent(stateVal)}`)
      assert.equal(cbRes.status, 200)
      assert.equal(cbRes.headers.get('cache-control'), 'no-store')
      const html = await cbRes.text()
      assert.ok(html.includes('授权成功'))
      assert.equal(seenCode, 'loop-code')
      assert.equal(auth.status('doubao').configured, true)
      assert.equal(auth.status('doubao').loopback.phase, 'done')
      const grantRaw = await readFile(join(tmpAuthHome, 'account-oauth', 'doubao', 'grant.json'), 'utf8')
      assert.doesNotMatch(grantRaw, /secret-loop/)
      // 回调完成后延迟 200ms 关闭临时服务（防止浏览器读取成功页遭遇 TCP RST）
      await new Promise((r) => setTimeout(r, 280))
      await assert.rejects(() => fetch(`http://127.0.0.1:${started.loopbackPort}/oauth/doubao/callback`))

      // 取消等待测试
      await auth.disconnect('doubao')
      const waiting = await auth.authorizeLoopback('doubao', {
        appId: 'db-app',
        appSecret: 'secret-loop-2',
        redirectUri: 'http://127.0.0.1:0/oauth/doubao/callback',
      })
      assert.equal(waiting.loopback, true)
      const cancelled = await auth.cancelLoopback('doubao')
      assert.equal(cancelled.loopback.phase, 'cancelled')
      await assert.rejects(() => fetch(`http://127.0.0.1:${waiting.loopbackPort}/oauth/doubao/callback`))
    } finally {
      await rm(tmpAuthHome, { recursive: true, force: true })
    }
  })
} finally {
  await gateway.stop()
  if (savedKey != null) process.env.DSH_MODEL_API_KEY = savedKey
  await rm(root, { recursive: true, force: true })
}
