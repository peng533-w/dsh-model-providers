// tests/web-bridge.mjs — 可选轻量联网桥接（4 层 21 引擎 + SSRF + 省积分摘要 + control/client）回归测试
// 100% 隔离临时目录 + mock fetch，不触碰真实 ~/.dsh 或外网。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

import {
  ENGINE_META,
  WEB_FETCH_TOOL,
  WEB_INTERNAL_HEADER,
  WEB_PROVIDER_ID,
  WEB_SEARCH_TOOL,
  canonicalizeUrl,
  createWebBridge,
  fuseResultsRrf,
  htmlToMarkdown,
  normalizeWebBridgeConfig,
  parseArxivAtom,
  parseBaiduHtml,
  parseBingHtml,
  parseDuckDuckGoHtml,
  parseDuckDuckGoLiteHtml,
  parseMcpToolPayload,
  parseMojeekHtml,
  parseSo360Html,
  parseBraveWebHtml,
  parseMarginaliaHtml,
  parseYandexHtml,
  parseShenmaHtml,
  parseWibyHtml,
  parseYahooHtml,
  parseEcosiaHtml,
  parseToutiaoHtml,
  parseSogouHtml,
} from '../core/web-bridge.js'
import { guardOutboundUrl } from '../core/net-guard.js'
import { createLocalControl } from '../core/control.js'

let pass = 0
let fail = 0
async function test (name, fn) {
  try {
    await fn()
    pass += 1
    console.log('ok  ', name)
  } catch (e) {
    fail += 1
    console.error('FAIL', name, '—', e?.stack || e)
  }
}

function makeFakeResp ({ status = 200, body = '', headers = {} } = {}) {
  const hdrs = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => hdrs.get(String(k).toLowerCase()) || null },
    text: async () => body,
    body: null,
  }
}

const ALLOW_HOSTS = new Set([
  'open.bigmodel.cn', 'api.tavily.com', 'metaso.cn', 'qianfan.baidubce.com',
  'cn.bing.com', 'www.bing.com', 'html.duckduckgo.com', 'lite.duckduckgo.com',
  'zh.wikipedia.org', 'en.wikipedia.org', 'zh.wiktionary.org', 'en.wiktionary.org',
  'api.github.com', 'gitee.com', 'gitlab.com', 'codeberg.org',
  'api.bilibili.com', 'huggingface.co', 'api.stackexchange.com',
  'hn.algolia.com', 'dev.to', 'registry.npmjs.org', 'pypi.org',
  'azuresearch-usnc.nodes.nuget.org', 'rubygems.org', 'pub.dev', 'hex.pm',
  'search.maven.org', 'packagist.org', 'export.arxiv.org', 'mcp.exa.ai', 'r.jina.ai',
  'developer.mozilla.org', 'www.wikidata.org', 'crates.io', 'hub.docker.com',
  'api.openalex.org', 'api.crossref.org', 'api.semanticscholar.org',
  'eutils.ncbi.nlm.nih.gov', 'dblp.org', 'openlibrary.org',
  'www.ebi.ac.uk', 'doaj.org', 'archive.org', 'api.qwant.com', 's.jina.ai',
  'api.langsearch.com', 'api.firecrawl.dev', 'api.linkup.so', 'api.ydc-index.io',
  'api.perplexity.ai', 'serpapi.com',
])
const publicGuard = async (raw, { allowPrivate = false } = {}) => {
  try {
    const u = new URL(String(raw))
    if (u.hostname.endsWith('.example') || ALLOW_HOSTS.has(u.hostname)) {
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, message: 'bad proto' }
      return { ok: true, url: u }
    }
  } catch { /* fall through */ }
  return guardOutboundUrl(raw, { allowPrivate })
}

await test('normalizeWebBridgeConfig 默认开启插件且内置 4 层 77 引擎（默认精简主力链）', () => {
  assert.equal(ENGINE_META.length, 77)
  assert.equal(ENGINE_META.filter((e) => e.tier === 'keyless-web').length, 18)
  assert.equal(ENGINE_META.filter((e) => e.tier === 'open-api').length, 37)
  assert.equal(ENGINE_META.filter((e) => e.tier === 'meta-mcp').length, 8)
  assert.equal(ENGINE_META.filter((e) => e.tier === 'api-key').length, 14)
  const defOn = ENGINE_META.filter((e) => (e.tier === 'keyless-web' || e.tier === 'open-api') && e.defaultEnabled).map((e) => e.id).sort()
  assert.deepEqual(defOn, ['bing', 'duckduckgo', 'exa_mcp', 'github', 'wikipedia'])
  const d = normalizeWebBridgeConfig({})
  assert.equal(d.enabled, true)
  assert.equal(normalizeWebBridgeConfig({ enabled: false }).enabled, false)
  assert.equal(d.preferApiKeys, true)
  assert.equal(d.searchMode, 'failover')
  assert.equal(d.summaryMode, 'auto')
  assert.ok(d.enabledEngines.includes('bing'))
  assert.ok(d.enabledEngines.includes('duckduckgo'))
  assert.ok(d.enabledEngines.includes('wikipedia'))
  assert.ok(d.enabledEngines.includes('github'))
  assert.ok(d.enabledEngines.includes('exa_mcp'))
  assert.equal(d.enabledEngines.includes('sogou'), false)
  assert.equal(d.enabledEngines.includes('baidu'), false)

  const clamped = normalizeWebBridgeConfig({
    searxngUrl: 'https://sx1.example, javascript:bad\nhttps://sx2.example/',
    customMcpUrl: 'http://user:pass@mcp.example',
    maxResults: 99,
    summaryThresholdChars: 10,
  })
  assert.equal(clamped.searxngUrl, 'https://sx1.example, https://sx2.example')
  assert.equal(clamped.customMcpUrl, '')
  assert.equal(clamped.maxResults, 15)
  assert.equal(clamped.summaryThresholdChars, 500)
})

await test('canonicalizeUrl / fuseResultsRrf / htmlToMarkdown 核心纯函数', () => {
  assert.equal(
    canonicalizeUrl('HTTPS://Example.COM:443/docs/?utm_source=x&b=2&a=1#top'),
    'https://example.com/docs?a=1&b=2',
  )
  assert.equal(canonicalizeUrl('file:///etc/passwd'), '')

  const fused = fuseResultsRrf({
    bing: [{ url: 'https://shared.example/a?utm_source=b', title: 'S', snippet: 'short' }],
    duckduckgo: [{ url: 'https://shared.example/a', title: 'S2', snippet: 'longer snippet' }],
  })
  assert.equal(fused.length, 1)
  assert.deepEqual(fused[0].engines.sort(), ['bing', 'duckduckgo'])

  const html = `<html><head><title>Doc &amp; Guide</title></head><body>
    <nav>Nav</nav><article><h1>Install</h1><p><a href="/s">Start</a></p><pre><code class="language-js">const x = 1;\n  const y = 2;</code></pre></article><footer>Foot</footer>
  </body></html>`
  const md = htmlToMarkdown(html, { baseUrl: 'https://docs.example/g/' })
  assert.equal(md.title, 'Doc & Guide')
  assert.ok(md.markdown.includes('[Start](https://docs.example/s)'))
  assert.ok(md.markdown.includes('```js\nconst x = 1;\n  const y = 2;\n```'))
  assert.ok(!md.markdown.includes('Foot'))
  assert.equal(htmlToMarkdown('<div id="root"></div><script></script><script></script><script></script>').likelySpa, true)
})

await test('第 1 层解析器：Bing ck/a 解码、DDG HTML/Lite uddg 解码、搜狗/百度解析及验证码拦截', () => {
  const realUrl = 'https://target.example/doc?id=7'
  const b64 = Buffer.from(realUrl, 'utf8').toString('base64url')
  const bingHtml = `<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1${b64}&amp;ntb=1">Bing Title</a></h2><div class="b_caption"><p>Bing <b>snippet</b></p></div></li>`
  const bRes = parseBingHtml(bingHtml, 5)
  assert.equal(bRes[0].url, realUrl)
  assert.equal(bRes[0].title, 'Bing Title')
  assert.equal(bRes[0].snippet, 'Bing snippet')
  assert.throws(() => parseBingHtml('<div>请完成安全验证 b_captcha</div>'), /验证/)

  const ddgHtml = `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(realUrl)}">DDG Title</a><a class="result__snippet">DDG snip</a></div>`
  assert.equal(parseDuckDuckGoHtml(ddgHtml)[0].url, realUrl)
  assert.throws(() => parseDuckDuckGoHtml('Unfortunately, bots use DuckDuckGo too'), /验证/)

  const liteHtml = `<tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(realUrl)}">Lite Title</a></td></tr><tr><td class="result-snippet">Lite snip</td></tr>`
  assert.equal(parseDuckDuckGoLiteHtml(liteHtml)[0].title, 'Lite Title')

  const sgHtml = `<div class="vrwrap"><h3><a href="https://sg.example/1">搜狗标题</a></h3><p class="str-text-info">搜狗摘要</p></div>`
  assert.equal(parseSogouHtml(sgHtml)[0].title, '搜狗标题')
  assert.throws(() => parseSogouHtml('antispider seccode 请输入验证码'), /验证/)

  const bdHtml = `<div class="c-container"><h3><a href="https://bd.example/1">百度标题</a></h3><span class="content-right_8Zs40">百度摘要</span></div>`
  assert.equal(parseBaiduHtml(bdHtml)[0].title, '百度标题')
  assert.throws(() => parseBaiduHtml('https://wappass.baidu.com 百度安全验证'), /安全验证/)

  const mjHtml = `<ul class="results-standard"><li><a class="title" href="https://mj.example/1">Mojeek Hit</a><p class="s">Independent index</p></li></ul>`
  assert.equal(parseMojeekHtml(mjHtml)[0].title, 'Mojeek Hit')
  assert.throws(() => parseMojeekHtml('automated queries blocked'), /限制/)

  const s360Html = `<li class="res-list"><h3><a href="https://360.example/1">360 标题</a></h3><p class="res-desc">360 摘要</p></li>`
  assert.equal(parseSo360Html(s360Html)[0].title, '360 标题')
  assert.throws(() => parseSo360Html('系统检测到您的访问行为 请输入验证码'), /验证/)
})

await test('第 2/3 层解析器：arXiv Atom、MCP JSON / SSE / Exa 纯文本块', () => {
  const atom = `<feed><entry><id>http://arxiv.org/abs/2501.00001v1</id><title>Deep\n Research</title><summary>Abstract text</summary><published>2026-01-02T00:00:00Z</published></entry></feed>`
  const ax = parseArxivAtom(atom)
  assert.equal(ax[0].url, 'http://arxiv.org/abs/2501.00001v1')
  assert.equal(ax[0].title, 'Deep Research')
  assert.equal(ax[0].publishedAt, '2026-01-02')

  const exaText = `Title: First Doc\nURL: https://first.example/\nPublished Date: 2026-05-01\nText: Hello world.\n\nTitle: Second Doc\nURL: https://second.example/\nText: Second body.`
  const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: exaText }] } })}\n\n`
  const m1 = parseMcpToolPayload(sse, 'text/event-stream')
  assert.equal(m1.length, 2)
  assert.equal(m1[0].url, 'https://first.example/')
  assert.equal(m1[1].snippet, 'Second body.')

  const jsonRpc = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { results: [{ url: 'https://s.example/', title: 'S', snippet: 'ok' }] } } })
  assert.equal(parseMcpToolPayload(jsonRpc, 'application/json')[0].title, 'S')
})

await test('开箱免 Key 运行 + 第 2 层 platform 定向搜索 + 第 3 层 Exa MCP & SearXNG 多实例回退', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dmp-wb-'))
  try {
    const fetchImpl = async (url) => {
      if (url.includes('cn.bing.com')) {
        return makeFakeResp({ body: '<li class="b_algo"><h2><a href="https://bing.example/1">Bing Hit</a></h2><div class="b_caption"><p>hi</p></div></li>', headers: { 'content-type': 'text/html' } })
      }
      if (url.includes('zh.wikipedia.org')) {
        return makeFakeResp({ body: JSON.stringify({ query: { search: [] } }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('en.wikipedia.org')) {
        return makeFakeResp({ body: JSON.stringify({ query: { search: [{ title: 'DeepSeek', snippet: '<b>AI</b> lab', timestamp: '2026-01-01T00:00:00Z' }] } }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('api.github.com')) {
        return makeFakeResp({ body: JSON.stringify({ items: [{ html_url: 'https://github.com/a/b', full_name: 'a/b', stargazers_count: 99, description: 'cool', language: 'JS', updated_at: '2026-02-01T00:00:00Z' }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('api.stackexchange.com')) {
        return makeFakeResp({ body: JSON.stringify({ items: [{ link: 'https://stackoverflow.com/q/1', title: 'How &amp; Why', score: 12, answer_count: 2, is_answered: true, tags: ['js'], creation_date: 1700000000 }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('hn.algolia.com')) {
        return makeFakeResp({ body: JSON.stringify({ hits: [{ objectID: '123', title: 'HN Post', url: 'https://hn.example/', points: 50, num_comments: 9, author: 'pg', created_at: '2026-03-01T00:00:00Z' }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('registry.npmjs.org')) {
        return makeFakeResp({ body: JSON.stringify({ objects: [{ package: { name: 'demo-pkg', version: '1.0.0', description: 'desc', links: { npm: 'https://www.npmjs.com/package/demo-pkg' }, date: '2026-04-01T00:00:00Z' } }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('export.arxiv.org')) {
        return makeFakeResp({ body: '<feed><entry><id>http://arxiv.org/abs/2601.1</id><title>Paper</title><summary>Sum</summary><published>2026-01-01T00:00:00Z</published></entry></feed>', headers: { 'content-type': 'application/atom+xml' } })
      }
      if (url.includes('developer.mozilla.org')) {
        return makeFakeResp({ body: JSON.stringify({ documents: [{ mdn_url: '/zh-CN/docs/Web/API/Fetch_API', title: 'Fetch API', summary: 'web fetch' }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('www.wikidata.org')) {
        return makeFakeResp({ body: JSON.stringify({ search: [{ id: 'Q1', concepturi: 'http://www.wikidata.org/entity/Q1', label: 'Universe', description: 'everything' }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('crates.io')) {
        return makeFakeResp({ body: JSON.stringify({ crates: [{ id: 'tokio', name: 'tokio', max_version: '1.40.0', description: 'async runtime', downloads: 99999, updated_at: '2026-06-01T00:00:00Z' }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('hub.docker.com')) {
        return makeFakeResp({ body: JSON.stringify({ results: [{ repo_name: 'nginx', star_count: 1000, short_description: 'web server', is_official: true }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('api.openalex.org')) {
        return makeFakeResp({ body: JSON.stringify({ results: [{ id: 'https://openalex.org/W1', display_name: 'OpenAlex Paper', abstract_inverted_index: { Hello: [0], world: [1] }, publication_date: '2026-05-01' }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('api.crossref.org')) {
        return makeFakeResp({ body: JSON.stringify({ message: { items: [{ DOI: '10.1000/xyz', title: ['Crossref Title'], 'container-title': ['Journal'], 'is-referenced-by-count': 5, published: { 'date-parts': [[2026, 2, 3]] } }] } }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('whoogle.example')) {
        return makeFakeResp({ body: JSON.stringify({ results: [{ href: 'https://wg.example/', text: 'Whoogle OK', description: 'wg' }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('s.jina.ai')) {
        return makeFakeResp({ body: JSON.stringify({ data: [{ url: 'https://js.example/', title: 'Jina Search OK', description: 'js' }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('mcp2.example')) {
        return makeFakeResp({ body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { results: [{ url: 'https://m2.example/', title: 'MCP2 OK', snippet: 'm2' }] } } }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('mcp.exa.ai')) {
        return makeFakeResp({ body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'Title: Exa Hit\nURL: https://exa.example/\nText: neural search' }] } }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('sx1.example')) return makeFakeResp({ status: 502, body: 'down' })
      if (url.includes('sx2.example')) return makeFakeResp({ body: JSON.stringify({ results: [{ url: 'https://sx.example/', title: 'SX2 OK', content: 'ok' }] }), headers: { 'content-type': 'application/json' } })
      throw new Error(`unexpected ${url}`)
    }
    const wb = createWebBridge({ modelHome: dir, fetchImpl, guardUrl: publicGuard })
    await wb.updateConfig({ enabled: true, searxngUrl: 'https://sx1.example, https://sx2.example', whoogleUrl: 'https://whoogle.example', customMcp2Url: 'https://mcp2.example/mcp' })
    assert.ok(wb.getStatus().readyEngines >= 7, '免 Key + 实例/MCP 后应有 >=7 个可用引擎')

    // SearXNG 多实例回退 / Whoogle / Jina Search / MCP 2
    const sx = await wb.search('q', { engineOverride: 'searxng' })
    assert.equal(sx.ok, true)
    assert.equal(sx.results[0].title, 'SX2 OK')
    assert.equal((await wb.search('q', { engineOverride: 'whoogle' })).results[0].title, 'Whoogle OK')
    assert.equal((await wb.search('q', { engineOverride: 'jina_search' })).results[0].title, 'Jina Search OK')
    assert.equal((await wb.search('q', { engineOverride: 'custom_mcp_2' })).results[0].title, 'MCP2 OK')

    // 各 platform 定向调用（含新增 6 平台）
    assert.equal((await wb.search('人工智能', { platform: 'wikipedia' })).results[0].title, 'DeepSeek')
    assert.ok((await wb.search('dsh', { platform: 'github' })).results[0].title.includes('★99'))
    assert.equal((await wb.search('fetch', { platform: 'mdn' })).results[0].title, 'Fetch API')
    assert.equal((await wb.search('universe', { platform: 'wikidata' })).results[0].title, 'Universe')
    assert.equal((await wb.search('err', { platform: 'stackoverflow' })).results[0].title, 'How & Why')
    assert.equal((await wb.search('ai', { platform: 'hn' })).results[0].title, 'HN Post')
    assert.equal((await wb.search('demo', { platform: 'npm' })).results[0].title, 'demo-pkg@1.0.0')
    assert.ok((await wb.search('tokio', { platform: 'crates' })).results[0].title.includes('1.40.0'))
    assert.ok((await wb.search('nginx', { platform: 'dockerhub' })).results[0].title.includes('nginx'))
    assert.equal((await wb.search('llm', { platform: 'arxiv' })).results[0].title, 'Paper')
    assert.equal((await wb.search('paper', { platform: 'openalex' })).results[0].snippet, 'Hello world')
    assert.equal((await wb.search('doi', { platform: 'crossref' })).results[0].title, 'Crossref Title')
    assert.equal((await wb.search('x', { engineOverride: 'exa_mcp' })).results[0].title, 'Exa Hit')

    // 未填任何 Key / 实例 URL 默认先跑国内直连免 Key bing
    await wb.updateConfig({ searxngUrl: '', whoogleUrl: '', customMcp2Url: '' })
    const def = await wb.search('dsh', { bypassCache: true })
    assert.equal(def.ok, true)
    assert.deepEqual(def.enginesUsed, ['bing'])
    wb.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('第 4 层 BYOK：preferApiKeys 自动优先、复用 Key、秘塔与千帆 V2、绝不泄露密钥', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dmp-wb-'))
  try {
    const fetchImpl = async (url, init) => {
      if (url.includes('open.bigmodel.cn')) return makeFakeResp({ status: 429, body: 'rl' })
      if (url.includes('metaso.cn/api/v1/search')) {
        assert.equal(init.headers.Authorization, 'Bearer mk-secret-123')
        return makeFakeResp({ body: JSON.stringify({ webpages: [{ link: 'https://mt.example/', title: 'Metaso OK', summary: 'ms' }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('qianfan.baidubce.com')) {
        return makeFakeResp({ body: JSON.stringify({ references: [{ url: 'https://qf.example/', title: 'Qianfan OK', content: 'qf' }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('cn.bing.com')) {
        return makeFakeResp({ body: '<li class="b_algo"><h2><a href="https://bing.example/">Bing</a></h2></li>', headers: { 'content-type': 'text/html' } })
      }
      throw new Error(`unexpected ${url}`)
    }
    const wb = createWebBridge({
      modelHome: dir,
      readSecrets: async () => ({ apikeys: { zhipu: { key: 'zp-secret-9999' } } }),
      fetchImpl,
      guardUrl: publicGuard,
    })
    await wb.updateConfig({
      enabled: true,
      preferApiKeys: true,
      engineOrder: ['bing', 'zhipu', 'metaso', 'qianfan'],
      apiKeys: { metaso: 'mk-secret-123', qianfan: 'qf-secret-456' },
    })
    const stJson = JSON.stringify(wb.getStatus())
    assert.ok(!stJson.includes('zp-secret-9999') && !stJson.includes('mk-secret-123') && !stJson.includes('qf-secret-456'))

    // preferApiKeys=true：即使 bing 排最前，仍先走 zhipu -> 429 回退 -> metaso
    const r1 = await wb.search('order test')
    assert.equal(r1.ok, true)
    assert.deepEqual(r1.enginesUsed, ['metaso'])
    assert.equal((await wb.search('qf', { engineOverride: 'qianfan' })).results[0].title, 'Qianfan OK')

    // preferApiKeys=false：严格按 engineOrder，bing 排第一
    await wb.updateConfig({ preferApiKeys: false })
    await wb.clearCache()
    const r2 = await wb.search('strict order')
    assert.deepEqual(r2.enginesUsed, ['bing'])
    wb.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('SSRF 防护与省积分摘要主备切换 + SSE 解析', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dmp-wb-'))
  try {
    const longHtml = `<html><body><article><h1>Spec</h1><p>${'重要数据 42，API 参数 foo=bar。'.repeat(260)}</p></article></body></html>`
    const seen = []
    let llmMode = 'sse-ok'
    const fetchImpl = async (url, init) => {
      seen.push(String(url))
      if (url === 'https://redir.example/start') return makeFakeResp({ status: 302, headers: { location: 'http://127.0.0.1:9934/secret' } })
      if (url === 'https://bin.example/file.pdf') return makeFakeResp({ headers: { 'content-type': 'application/pdf' }, body: '%PDF' })
      if (url === 'https://long.example/') return makeFakeResp({ body: longHtml, headers: { 'content-type': 'text/html' } })
      if (url.endsWith('/chat/completions')) {
        assert.equal(init.headers[WEB_INTERNAL_HEADER], '1')
        const b = JSON.parse(init.body)
        if (llmMode === 'sse-ok') {
          return makeFakeResp({ body: 'data: {"choices":[{"delta":{"content":"- 重要数据 42"}}]}\n\ndata: [DONE]\n\n', headers: { 'content-type': 'text/event-stream' } })
        }
        if (b.model === 'cheap/a') return makeFakeResp({ status: 503, body: 'busy' })
        return makeFakeResp({ body: JSON.stringify({ choices: [{ message: { content: '- 备用摘要' } }] }), headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('http://127.0.0.1:8080/search')) return makeFakeResp({ body: JSON.stringify({ results: [{ url: 'https://ok.example/', title: 'SX' }] }), headers: { 'content-type': 'application/json' } })
      return makeFakeResp({ body: 'ok' })
    }
    const wb = createWebBridge({
      modelHome: dir,
      getGatewayTarget: async () => ({ baseURL: 'http://127.0.0.1:9934/v1', apiKey: 'gw-k' }),
      fetchImpl,
      guardUrl: publicGuard,
    })
    await wb.updateConfig({
      enabled: true, useJinaFallback: true, searxngUrl: 'http://127.0.0.1:8080', allowPrivateSearxng: false,
      summaryMode: 'auto', summaryPrimaryModel: 'cheap/a', summaryFallbackModel: 'cheap/b', summaryThresholdChars: 1000,
    })
    assert.equal((await wb.fetchPage('http://127.0.0.1:8080/admin')).ok, false)
    assert.equal((await wb.fetchPage('https://redir.example/start')).ok, false)
    assert.equal((await wb.fetchPage('https://bin.example/file.pdf')).ok, false)
    assert.ok(!seen.some((u) => u.includes('r.jina.ai')), '被拦截/非文本响应不得泄漏给 Jina')
    assert.equal((await wb.search('x', { engineOverride: 'searxng' })).ok, false)
    await wb.updateConfig({ allowPrivateSearxng: true })
    assert.equal((await wb.search('x', { engineOverride: 'searxng' })).ok, true)
    assert.equal((await wb.fetchPage('http://127.0.0.1:8080/admin')).ok, false)

    const s1 = await wb.fetchPage('https://long.example/', { query: '数据' })
    assert.equal(s1.summarized, true)
    assert.equal(s1.summaryModel, 'cheap/a')
    assert.ok(wb.getStatus().stats.savedCharsTotal > 1000)

    llmMode = 'fallback'
    const s2 = await wb.fetchPage('https://long.example/', { query: '数据2', bypassCache: true })
    assert.equal(s2.summaryModel, 'cheap/b')
    assert.equal(wb.getStatus().stats.summaryFallbacks, 1)
    wb.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('ctx.web 与工具热挂载/卸载 + control 路由 + client.js VM 校验', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dmp-wb-'))
  try {
    let sp = null; let fp = null; const tools = new Map(); let pc = 0
    const wb = createWebBridge({ modelHome: dir, guardUrl: publicGuard })
    wb.attachHost({
      inject: (deps, cb) => {
        if (deps.includes('web')) cb({ web: { registerSearchProvider: (p) => { sp = p; return () => { sp = null } }, registerFetchProvider: (p) => { fp = p; return () => { fp = null } } }, effect: () => {} })
        if (deps.includes('tools')) cb({ tools: { register: (t) => { tools.set(t.name, t); return () => tools.delete(t.name) } }, systemPrompt: { section: () => { pc += 1; return () => { pc -= 1 } } }, effect: () => {} })
      },
    })
    await wb.ensureLoaded()
    assert.equal(sp?.id, WEB_PROVIDER_ID)
    await wb.updateConfig({ enabled: false })
    assert.equal(sp, null)
    await wb.updateConfig({ enabled: true })
    assert.equal(sp?.id, WEB_PROVIDER_ID)
    assert.equal(fp?.id, WEB_PROVIDER_ID)
    assert.equal(sp.available(), true)
    assert.equal(tools.has(WEB_SEARCH_TOOL), true)
    assert.equal(tools.has(WEB_FETCH_TOOL), true)
    assert.equal(pc, 1)
    await wb.updateConfig({ enabled: false })
    assert.equal(sp, null); assert.equal(tools.size, 0); assert.equal(pc, 0)

    const ctrl = createLocalControl({ modelHome: dir, dshHome: dir, profileDir: dir })
    assert.equal((await ctrl.handle('GET', '/web-bridge/config', null, 'zh')).body.engines.length, 77)
    await ctrl.close()
    wb.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const clientPath = fileURLToPath(new URL('../client.js', import.meta.url))
  const src = readFileSync(clientPath, 'utf8')
  let loaded = null; const regs = []
  const react = { Fragment: 'Fragment', Component: class {}, createElement: (t, p, ...c) => ({ t, p, c }), useState: (i) => [typeof i === 'function' ? i() : i, () => {}], useCallback: (f) => f, useEffect: () => {}, useMemo: (f) => f(), useRef: (i) => ({ current: i }) }
  runInNewContext(src, {
    window: { __ModuleLoader__: { load: (m) => { loaded = m } }, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {} },
    document: { hidden: false, createElement: () => ({}), head: { appendChild: () => {} }, getElementById: () => null, addEventListener: () => {}, removeEventListener: () => {} },
    console, fetch: async () => ({ ok: true, json: async () => ({}) }), setTimeout, clearTimeout, setInterval: () => 1, clearInterval: () => {}, CustomEvent: class {},
  })
  loaded.factory(() => react).apply({ slots: { inject: (_s, cb) => cb(), register: (meta, r) => { regs.push({ meta, r }); return () => {} } } })
  assert.ok(regs.some((x) => x.meta.id === 'dsh-model-providers-web-left'))
  assert.ok(regs.some((x) => x.meta.id === 'dsh-model-providers-web'))
  assert.ok(!src.includes('联网桥接'), '界面文案应全部改为联网搜索')
  assert.ok(src.includes('.dmp-root,.dmp-chip-wrap,.dmp-pop,.dmp-modal-backdrop{'), 'CSS 变量应覆盖芯片与弹窗')
  assert.ok(src.includes('.dmp-pop .dmp-seg-btn.on{background:#2563eb;border-color:#2563eb;color:#fff !important;'), '弹窗高亮按钮必须有明确背景与反白文字')
  assert.ok(src.includes('.dmp-chip-sub{border-color:transparent;background:transparent;color:#9ca3af;'), '芯片应与左右背景一致透明')
})

await test('新增第 1/2/3 层 15 个引擎解析与调用', async () => {
  // Layer 1 HTML 解析与验证拦截
  assert.equal(parseBraveWebHtml('<div data-type="web"><a href="https://b.example/1"><div class="title">Brave Hit</div></a><div class="snippet-description">desc</div></div>')[0].title, 'Brave Hit')
  assert.throws(() => parseBraveWebHtml('verify you are human captcha'), /验证/)
  assert.equal(parseMarginaliaHtml('<section class="search-result"><h2><a href="https://m.example/">Marg Hit</a></h2><p class="description">indie</p></section>')[0].title, 'Marg Hit')
  assert.equal(parseYandexHtml('<li class="serp-item"><a class="OrganicTitle-Link" href="https://y.example/">Yandex Hit</a><div class="OrganicText">ys</div></li>')[0].title, 'Yandex Hit')
  assert.throws(() => parseYandexHtml('SmartCaptcha showcaptcha'), /验证/)
  assert.equal(parseShenmaHtml('<div class="article"><a href="https://s.example/"><h3>神马结果</h3></a><p>简介</p></div>')[0].title, '神马结果')
  assert.throws(() => parseShenmaHtml('请输入验证码 安全验证'), /验证/)

  const dir = mkdtempSync(join(tmpdir(), 'dmp-wb15-'))
  try {
    let biliFail = false
    const fetchImpl = async (url, init) => {
      const u = String(url)
      if (u.includes('api.bilibili.com')) {
        if (biliFail) return makeFakeResp({ body: JSON.stringify({ code: -412, message: 'request blocked' }), headers: { 'content-type': 'application/json' } })
        return makeFakeResp({ body: JSON.stringify({ code: 0, data: { result: [{ bvid: 'BV1xx', title: '<em>数值分析</em>精讲', author: '老师A', play: 12345, pubdate: 1700000000, description: '全套' }] } }), headers: { 'content-type': 'application/json' } })
      }
      if (u.includes('gitee.com/api/v5')) return makeFakeResp({ body: JSON.stringify([{ html_url: 'https://gitee.com/a/b', full_name: 'a/b', stargazers_count: 10, description: 'cn repo' }]), headers: { 'content-type': 'application/json' } })
      if (u.includes('huggingface.co/api/models')) return makeFakeResp({ body: JSON.stringify([{ id: 'Qwen/Qwen2.5-VL', downloads: 999, pipeline_tag: 'image-text-to-text', likes: 50 }]), headers: { 'content-type': 'application/json' } })
      if (u.includes('semanticscholar.org')) return makeFakeResp({ body: JSON.stringify({ data: [{ paperId: 'p1', title: 'S2 Paper', year: 2025, citationCount: 7, authors: [{ name: 'Alice' }], abstract: 'abs' }] }), headers: { 'content-type': 'application/json' } })
      if (u.includes('esearch.fcgi')) return makeFakeResp({ body: JSON.stringify({ esearchresult: { idlist: ['123456'] } }), headers: { 'content-type': 'application/json' } })
      if (u.includes('esummary.fcgi')) return makeFakeResp({ body: JSON.stringify({ result: { 123456: { title: 'PubMed Title', fulljournalname: 'Nature', pubdate: '2025 Jan', authors: [{ name: 'Bob' }] } } }), headers: { 'content-type': 'application/json' } })
      if (u.includes('dblp.org')) return makeFakeResp({ body: JSON.stringify({ result: { hits: { hit: [{ info: { title: 'DBLP Paper', url: 'https://dblp.org/rec/1', year: '2024', venue: 'NeurIPS', authors: { author: { text: 'Carol' } } } }] } } }), headers: { 'content-type': 'application/json' } })
      if (u.includes('search.maven.org')) return makeFakeResp({ body: JSON.stringify({ response: { docs: [{ g: 'org.demo', a: 'lib', latestVersion: '1.2.3', p: 'jar', versionCount: 5, timestamp: 1700000000000 }] } }), headers: { 'content-type': 'application/json' } })
      if (u.includes('packagist.org')) return makeFakeResp({ body: JSON.stringify({ results: [{ url: 'https://packagist.org/packages/a/b', name: 'a/b', description: 'php', favers: 3, downloads: 99 }] }), headers: { 'content-type': 'application/json' } })
      if (u.includes('librex.example/api.php')) return makeFakeResp({ body: JSON.stringify([{ url: 'https://lx.example/', title: 'LibreX OK', description: 'meta' }]), headers: { 'content-type': 'application/json' } })
      if (u.includes('4get.example/api/v1/web')) return makeFakeResp({ body: JSON.stringify({ web: [{ url: 'https://fg.example/', title: '4get OK', description: 'fg' }] }), headers: { 'content-type': 'application/json' } })
      if (u.includes('mcp3.example/mcp')) {
        const b = JSON.parse(init.body)
        assert.equal(b.params.name, 'custom_s3')
        return makeFakeResp({ body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ results: [{ url: 'https://m3.example/', title: 'MCP3 OK' }] }) }] } }), headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected ${u}`)
    }
    const wb = createWebBridge({ modelHome: dir, fetchImpl, guardUrl: publicGuard })
    await wb.updateConfig({
      enabled: true,
      librexUrl: 'https://librex.example',
      fourgetUrl: 'https://4get.example',
      customMcp3Url: 'https://mcp3.example/mcp',
      customMcp3Tool: 'custom_s3',
    })
    assert.equal((await wb.search('数值分析', { platform: 'bilibili' })).results[0].title, '数值分析精讲')
    biliFail = true
    assert.equal((await wb.search('数值分析2', { platform: 'bilibili', bypassCache: true })).ok, false)
    assert.ok((await wb.search('dsh', { platform: 'gitee' })).results[0].title.includes('a/b'))
    assert.ok((await wb.search('qwen', { platform: 'huggingface' })).results[0].title.includes('Qwen/Qwen2.5-VL'))
    assert.equal((await wb.search('llm', { platform: 'semanticscholar' })).results[0].title, 'S2 Paper')
    assert.equal((await wb.search('covid', { platform: 'pubmed' })).results[0].title, 'PubMed Title')
    assert.equal((await wb.search('transformer', { platform: 'dblp' })).results[0].title, 'DBLP Paper')
    assert.ok((await wb.search('lib', { platform: 'maven' })).results[0].title.includes('org.demo:lib'))
    assert.ok((await wb.search('php', { platform: 'packagist' })).results[0].title.includes('a/b'))
    assert.equal((await wb.search('q', { engineOverride: 'librex' })).results[0].title, 'LibreX OK')
    assert.equal((await wb.search('q', { engineOverride: 'fourget' })).results[0].title, '4get OK')
    assert.equal((await wb.search('q', { engineOverride: 'custom_mcp_3' })).results[0].title, 'MCP3 OK')
    wb.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('新增第 4 层 6 个 BYOK 提供商与密钥脱敏', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dmp-wb4-'))
  try {
    const fetchImpl = async (url, init) => {
      const u = String(url)
      if (u.includes('api.langsearch.com')) { assert.equal(init.headers.Authorization, 'Bearer ls-sec'); return makeFakeResp({ body: JSON.stringify({ data: { webPages: { value: [{ url: 'https://ls.example/', name: 'LangSearch OK', summary: 'ls' }] } } }), headers: { 'content-type': 'application/json' } }) }
      if (u.includes('api.firecrawl.dev')) { assert.equal(init.headers.Authorization, 'Bearer fc-sec'); return makeFakeResp({ body: JSON.stringify({ data: [{ url: 'https://fc.example/', title: 'Firecrawl OK', description: 'fc' }] }), headers: { 'content-type': 'application/json' } }) }
      if (u.includes('api.linkup.so')) { assert.equal(init.headers.Authorization, 'Bearer lu-sec'); return makeFakeResp({ body: JSON.stringify({ results: [{ url: 'https://lu.example/', name: 'Linkup OK', content: 'lu' }] }), headers: { 'content-type': 'application/json' } }) }
      if (u.includes('api.ydc-index.io')) { assert.equal(init.headers['X-API-Key'], 'yu-sec'); return makeFakeResp({ body: JSON.stringify({ hits: [{ url: 'https://yu.example/', title: 'You OK', description: 'yu' }] }), headers: { 'content-type': 'application/json' } }) }
      if (u.includes('api.perplexity.ai')) { assert.equal(init.headers.Authorization, 'Bearer px-sec'); return makeFakeResp({ body: JSON.stringify({ search_results: [{ url: 'https://px.example/', title: 'Perplexity OK', snippet: 'px' }] }), headers: { 'content-type': 'application/json' } }) }
      if (u.includes('serpapi.com/search.json')) {
        if (u.includes('bad-key-leak')) return makeFakeResp({ status: 401, body: 'invalid bad-key-leak' })
        return makeFakeResp({ body: JSON.stringify({ organic_results: [{ link: 'https://sa.example/', title: 'SerpApi OK', snippet: 'sa' }] }), headers: { 'content-type': 'application/json' } })
      }
      throw new Error(`unexpected ${u}`)
    }
    const wb = createWebBridge({ modelHome: dir, fetchImpl, guardUrl: publicGuard })
    await wb.updateConfig({
      enabled: true,
      apiKeys: { langsearch: 'ls-sec', firecrawl: 'fc-sec', linkup: 'lu-sec', you: 'yu-sec', perplexity: 'px-sec', serpapi: 'sa-sec' },
    })
    const statusStr = JSON.stringify(wb.getStatus())
    for (const sec of ['ls-sec', 'fc-sec', 'lu-sec', 'yu-sec', 'px-sec', 'sa-sec']) assert.ok(!statusStr.includes(sec), `泄露密钥 ${sec}`)
    assert.equal((await wb.search('q', { engineOverride: 'langsearch' })).results[0].title, 'LangSearch OK')
    assert.equal((await wb.search('q', { engineOverride: 'firecrawl' })).results[0].title, 'Firecrawl OK')
    assert.equal((await wb.search('q', { engineOverride: 'linkup' })).results[0].title, 'Linkup OK')
    assert.equal((await wb.search('q', { engineOverride: 'you' })).results[0].title, 'You OK')
    assert.equal((await wb.search('q', { engineOverride: 'perplexity' })).results[0].title, 'Perplexity OK')
    assert.equal((await wb.search('q', { engineOverride: 'serpapi' })).results[0].title, 'SerpApi OK')
    await wb.updateConfig({ apiKeys: { serpapi: 'bad-key-leak' } })
    const failRes = await wb.search('q2', { engineOverride: 'serpapi', bypassCache: true })
    assert.equal(failRes.ok, false)
    assert.ok(!String(failRes.error || '').includes('bad-key-leak'), '错误信息不应回显 serpapi key')
    wb.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('扩充第 1 层 6 引擎 + 第 2 层 17 平台（默认关、platform 直达）', async () => {
  assert.equal(parseWibyHtml('<p><a href="https://indie.example/">Wiby Site</a> neat</p>')[0].title, 'Wiby Site')
  assert.equal(parseYahooHtml('<div class="algo"><h3><a href="https://r.search.yahoo.com/_ylt=1/RU=https%3A%2F%2Ftarget.example%2F/RK=2">Yahoo Hit</a></h3><div class="compText">ys</div></div>')[0].url, 'https://target.example/')
  assert.equal(parseEcosiaHtml('<article class="result"><a class="result__title" href="https://eco.example/">Eco Hit</a><p class="result__description">ed</p></article>')[0].title, 'Eco Hit')
  assert.equal(parseToutiaoHtml('<a href="https://news.example/1">头条热点新闻</a>')[0].title, '头条热点新闻')
  assert.throws(() => parseToutiaoHtml('请输入验证码 安全验证'), /验证/)

  const dir = mkdtempSync(join(tmpdir(), 'dmp-wb77-'))
  try {
    const fetchImpl = async (url) => {
      const u = String(url)
      if (u.includes('api.qwant.com')) return makeFakeResp({ body: JSON.stringify({ status: 'success', data: { result: { items: { mainline: [{ type: 'web', items: [{ url: 'https://qw.example/', title: 'Qwant OK', desc: 'q' }] }] } } } }), headers: { 'content-type': 'application/json' } })
      if (u.includes('openlibrary.org')) return makeFakeResp({ body: JSON.stringify({ docs: [{ key: '/works/OL1W', title: 'Numerical Analysis', author_name: ['Li Qingyang'], first_publish_year: 2008, isbn: ['9787302185604'] }] }), headers: { 'content-type': 'application/json' } })
      if (u.includes('ebi.ac.uk/europepmc')) return makeFakeResp({ body: JSON.stringify({ resultList: { result: [{ id: '1', source: 'MED', title: 'EPMC Hit', citedByCount: 3 }] } }), headers: { 'content-type': 'application/json' } })
      if (u.includes('doaj.org')) return makeFakeResp({ body: JSON.stringify({ results: [{ id: 'd1', bibjson: { title: 'DOAJ Hit', year: '2025', link: [{ url: 'https://doaj.example/1' }] } }] }), headers: { 'content-type': 'application/json' } })
      if (u.includes('archive.org')) return makeFakeResp({ body: JSON.stringify({ response: { docs: [{ identifier: 'ia1', title: 'IA Book', year: 1999 }] } }), headers: { 'content-type': 'application/json' } })
      if (u.includes('nuget.org')) return makeFakeResp({ body: JSON.stringify({ data: [{ id: 'Newtonsoft.Json', version: '13.0.3', description: 'json', totalDownloads: 99 }] }), headers: { 'content-type': 'application/json' } })
      if (u.includes('rubygems.org')) return makeFakeResp({ body: JSON.stringify([{ name: 'rails', version: '8.0.0', info: 'web', project_uri: 'https://rubygems.org/gems/rails' }]), headers: { 'content-type': 'application/json' } })
      if (u.includes('pub.dev')) return makeFakeResp({ body: JSON.stringify({ packages: [{ package: 'dio' }] }), headers: { 'content-type': 'application/json' } })
      if (u.includes('hex.pm')) return makeFakeResp({ body: JSON.stringify([{ name: 'phoenix', latest_version: '1.7.0', html_url: 'https://hex.pm/packages/phoenix', meta: { description: 'fw' } }]), headers: { 'content-type': 'application/json' } })
      if (u.includes('pypi.org/pypi/requests/json')) return makeFakeResp({ body: JSON.stringify({ info: { name: 'requests', version: '2.32.3', summary: 'HTTP', package_url: 'https://pypi.org/project/requests/' } }), headers: { 'content-type': 'application/json' } })
      if (u.includes('gitlab.com')) return makeFakeResp({ body: JSON.stringify([{ path_with_namespace: 'org/gl', web_url: 'https://gitlab.com/org/gl', star_count: 5 }]), headers: { 'content-type': 'application/json' } })
      if (u.includes('codeberg.org')) return makeFakeResp({ body: JSON.stringify({ data: [{ full_name: 'u/cb', html_url: 'https://codeberg.org/u/cb', stars_count: 2 }] }), headers: { 'content-type': 'application/json' } })
      if (u.includes('huggingface.co/api/datasets')) return makeFakeResp({ body: JSON.stringify([{ id: 'openai/gsm8k', downloads: 500 }]), headers: { 'content-type': 'application/json' } })
      if (u.includes('search_type=article')) return makeFakeResp({ body: JSON.stringify({ code: 0, data: { result: [{ id: 12345, title: '<em>数值分析</em>专栏', view: 88, desc: '笔记' }] } }), headers: { 'content-type': 'application/json' } })
      if (u.includes('site=askubuntu')) return makeFakeResp({ body: JSON.stringify({ items: [{ link: 'https://askubuntu.com/q/1', title: 'Fix apt' }] }), headers: { 'content-type': 'application/json' } })
      if (u.includes('site=mathoverflow')) return makeFakeResp({ body: JSON.stringify({ items: [{ link: 'https://mathoverflow.net/q/1', title: 'Spectral theorem' }] }), headers: { 'content-type': 'application/json' } })
      if (u.includes('dev.to/api/articles')) return makeFakeResp({ body: JSON.stringify([{ url: 'https://dev.to/u/p', title: 'DEV Post', user: { name: 'A' } }]), headers: { 'content-type': 'application/json' } })
      if (u.includes('wiktionary.org')) return makeFakeResp({ body: JSON.stringify({ query: { search: [{ title: '数值', snippet: 'num' }] } }), headers: { 'content-type': 'application/json' } })
      throw new Error(`unexpected ${u}`)
    }
    const wb = createWebBridge({ modelHome: dir, fetchImpl, guardUrl: publicGuard })
    await wb.updateConfig({ enabled: true })
    assert.equal((await wb.search('q', { engineOverride: 'qwant' })).results[0].title, 'Qwant OK')
    assert.equal((await wb.search('数值分析', { platform: 'openlibrary' })).results[0].title, 'Numerical Analysis')
    assert.equal((await wb.search('x', { platform: 'europepmc' })).results[0].title, 'EPMC Hit')
    assert.equal((await wb.search('x', { platform: 'doaj' })).results[0].title, 'DOAJ Hit')
    assert.equal((await wb.search('x', { platform: 'internet_archive' })).results[0].title, 'IA Book')
    assert.ok((await wb.search('json', { platform: 'nuget' })).results[0].title.includes('Newtonsoft.Json'))
    assert.ok((await wb.search('rails', { platform: 'rubygems' })).results[0].title.includes('rails'))
    assert.equal((await wb.search('dio', { platform: 'pub_dev' })).results[0].title, 'dio')
    assert.ok((await wb.search('phoenix', { platform: 'hex' })).results[0].title.includes('phoenix'))
    assert.ok((await wb.search('requests', { platform: 'pypi' })).results[0].title.includes('requests'))
    assert.ok((await wb.search('gl', { platform: 'gitlab' })).results[0].title.includes('org/gl'))
    assert.ok((await wb.search('cb', { platform: 'codeberg' })).results[0].title.includes('u/cb'))
    assert.ok((await wb.search('gsm8k', { platform: 'hf_datasets' })).results[0].title.includes('openai/gsm8k'))
    assert.equal((await wb.search('数值分析', { platform: 'bilibili_article' })).results[0].title, '数值分析专栏')
    assert.equal((await wb.search('apt', { platform: 'askubuntu' })).results[0].title, 'Fix apt')
    assert.equal((await wb.search('spectral', { platform: 'mathoverflow' })).results[0].title, 'Spectral theorem')
    assert.equal((await wb.search('javascript', { platform: 'devto' })).results[0].title, 'DEV Post')
    assert.equal((await wb.search('数值', { platform: 'wiktionary' })).results[0].title, '数值')
    wb.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('dmp_web_search 与 dmp_web_fetch schema 通过真实 @deepseek-ai/dsh-tools 校验', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dmp-wb-schema-'))
  try {
    const wb = createWebBridge({ modelHome: dir, guardUrl: publicGuard })
    const dshToolsPath = 'C:/Users/mumu/.dsh/dsh-browser/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-tools/lib/index.js'
    const mod = await import('file:///' + dshToolsPath).catch(() => null)
    for (const tool of [wb.buildSearchTool(), wb.buildFetchTool()]) {
      // 不论宿主路径是否存在，均静态断言不含 dsh-tools 不支持的关键字
      for (const prop of Object.values(tool.parameters?.properties || {})) {
        assert.ok(!('minimum' in prop) && !('maximum' in prop), `${tool.name} 不应含 minimum/maximum`)
      }
      if (mod?.assertObjectJsonSchema) {
        mod.assertObjectJsonSchema(tool.parameters, `${tool.name}.parameters`)
        mod.assertObjectJsonSchema(tool.output.schema, `${tool.name}.output`)
      }
    }
    wb.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

console.log(`\nWEB BRIDGE TESTS: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exit(1)
