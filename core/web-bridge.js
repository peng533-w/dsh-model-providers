// core/web-bridge.js — 可选轻量联网桥接（Web Bridge · 4 层多引擎 + 省积分联网）
//
// 4 层搜索引擎架构（零第三方依赖、纯 Node fetch + net-guard.js）：
//   · 第 1 层（免 Key 网页 HTML）：Bing（cn.bing.com，国内直连）、DuckDuckGo（HTML/Lite）、搜狗/百度（默认关，遇验证即冷却绝不绕过）；
//   · 第 2 层（官方免 Key 开放 API）：Wikipedia、GitHub、StackOverflow、Hacker News、npm、arXiv（支持通用或 platform 定向）；
//   · 第 3 层（元搜索 / 公开 MCP）：Exa 免费公开 MCP（mcp.exa.ai）、SearXNG（支持多实例回退）、自定义 Streamable-HTTP MCP；
//   · 第 4 层（BYOK 商业 API）：智谱（自动复用 secrets.json）、博查、秘塔、百度千帆、Tavily、Brave、Exa、Serper（填 Key 默认自动优先）。
//
// 抓取层：纯 JS HTML→Markdown（无 Playwright），redirect:'manual' 逐跳 SSRF 校验，跨域重定向剥离认证头，可选 Jina Reader 回退。
// 省积分联网：复用 localGateway + X-Dmp-Web-Internal 防环头，长网页可选先经低倍率主/备摘要模型压缩提取要点与引用。

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { guardOutboundUrl } from './net-guard.js'
import { readJsonSafe, writeJsonAtomic } from './store.js'
import { extractiveCompressText } from './token-saver.js'

export const WEB_SEARCH_TOOL = 'dmp_web_search'
export const WEB_FETCH_TOOL = 'dmp_web_fetch'
export const WEB_PROVIDER_ID = 'dsh-model-providers-web'
export const WEB_INTERNAL_HEADER = 'x-dmp-web-internal'

const CONFIG_FILE = 'web-bridge.json'
const PROMPT_SECTION_NAME = 'dsh-model-providers:web-bridge'

const MAX_HTML_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 5
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000
const FETCH_CACHE_TTL_MS = 30 * 60 * 1000
const MAX_CACHE_ENTRIES = 128

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'msclkid', 'yclid', 'twclid', 'mc_eid', 'mc_cid',
  'spm', 'ref_src', 'ref_url', 'mkt_tok',
])

export const PLATFORM_ENGINES = Object.freeze({
  wikipedia: 'wikipedia',
  wiktionary: 'wiktionary',
  github: 'github',
  gitee: 'gitee',
  gitlab: 'gitlab',
  codeberg: 'codeberg',
  bilibili: 'bilibili',
  bilibili_article: 'bilibili_article',
  huggingface: 'huggingface',
  hf_datasets: 'hf_datasets',
  mdn: 'mdn',
  wikidata: 'wikidata',
  stackoverflow: 'stackoverflow',
  askubuntu: 'askubuntu',
  mathoverflow: 'mathoverflow',
  hn: 'hn',
  devto: 'devto',
  npm: 'npm',
  pypi: 'pypi',
  nuget: 'nuget',
  crates: 'crates',
  pub_dev: 'pub_dev',
  hex: 'hex',
  rubygems: 'rubygems',
  dockerhub: 'dockerhub',
  maven: 'maven',
  packagist: 'packagist',
  openlibrary: 'openlibrary',
  arxiv: 'arxiv',
  openalex: 'openalex',
  crossref: 'crossref',
  semanticscholar: 'semanticscholar',
  pubmed: 'pubmed',
  dblp: 'dblp',
  europepmc: 'europepmc',
  doaj: 'doaj',
  internet_archive: 'internet_archive',
})

export const ENGINE_META = Object.freeze([
  // 第 4 层：BYOK 商业 API（填 Key 后自动优先于免 Key 层）
  { id: 'zhipu', label: '智谱 Web Search', tier: 'api-key', region: 'cn', needsKey: true, defaultEnabled: true, reusableFrom: ['zhipu'], docsHint: '复用「智谱 GLM」API Key（国内直连）' },
  { id: 'bocha', label: '博查 Bocha', tier: 'api-key', region: 'cn', needsKey: true, defaultEnabled: true, reusableFrom: ['bocha'], docsHint: '国内直连 AI 搜索，带摘要' },
  { id: 'metaso', label: '秘塔 Metaso', tier: 'api-key', region: 'cn', needsKey: true, defaultEnabled: true, reusableFrom: ['metaso'], docsHint: '秘塔开放平台 API Key（mk- 开头）' },
  { id: 'qianfan', label: '百度千帆 AI 搜索', tier: 'api-key', region: 'cn', needsKey: true, defaultEnabled: true, reusableFrom: ['qianfan', 'baidu'], docsHint: '百度智能云千帆 V2 Bearer Key' },
  { id: 'tavily', label: 'Tavily', tier: 'api-key', region: 'global', needsKey: true, defaultEnabled: true, reusableFrom: ['tavily'], docsHint: '面向 LLM 优化的海外搜索 API' },
  { id: 'brave', label: 'Brave Search', tier: 'api-key', region: 'global', needsKey: true, defaultEnabled: true, reusableFrom: ['brave'], docsHint: '独立搜索索引，支持海外检索' },
  { id: 'exa', label: 'Exa API', tier: 'api-key', region: 'global', needsKey: true, defaultEnabled: true, reusableFrom: ['exa'], docsHint: '语义/神经搜索，适合技术调研' },
  { id: 'serper', label: 'Serper (Google)', tier: 'api-key', region: 'global', needsKey: true, defaultEnabled: true, reusableFrom: ['serper'], docsHint: 'Google SERP 转 JSON' },
  { id: 'langsearch', label: 'LangSearch（AI 搜索）', tier: 'api-key', region: 'any', needsKey: true, defaultEnabled: true, reusableFrom: ['langsearch'], docsHint: '中英文友好 AI 搜索（免费额度较高，带摘要）' },
  { id: 'firecrawl', label: 'Firecrawl Search', tier: 'api-key', region: 'global', needsKey: true, defaultEnabled: true, reusableFrom: ['firecrawl'], docsHint: '面向 LLM 的搜索 API（api.firecrawl.dev）' },
  { id: 'linkup', label: 'Linkup Search', tier: 'api-key', region: 'global', needsKey: true, defaultEnabled: true, reusableFrom: ['linkup'], docsHint: '高精度 AI 检索 API（api.linkup.so）' },
  { id: 'you', label: 'You.com Search', tier: 'api-key', region: 'global', needsKey: true, defaultEnabled: true, reusableFrom: ['you'], docsHint: 'You.com RAG/Search API（X-API-Key）' },
  { id: 'perplexity', label: 'Perplexity Sonar', tier: 'api-key', region: 'global', needsKey: true, defaultEnabled: true, reusableFrom: ['perplexity'], docsHint: '实时联网 Sonar（返回 citations 与摘要）' },
  { id: 'serpapi', label: 'SerpApi（多引擎 SERP）', tier: 'api-key', region: 'global', needsKey: true, defaultEnabled: true, reusableFrom: ['serpapi'], docsHint: 'Google/Bing/百度等统一 SERP JSON API' },

  // 第 3 层：元搜索 / 免费公开 MCP 通道
  { id: 'searxng', label: 'SearXNG（自建/公开）', tier: 'meta-mcp', region: 'any', needsKey: false, needsUrl: true, defaultEnabled: true, docsHint: '填实例地址（可逗号分隔多个实例做回退）' },
  { id: 'whoogle', label: 'Whoogle（自建/公开）', tier: 'meta-mcp', region: 'any', needsKey: false, needsUrl: true, defaultEnabled: true, docsHint: '填 Whoogle 实例地址（支持多实例逗号分隔）' },
  { id: 'librex', label: 'LibreX（自建/公开）', tier: 'meta-mcp', region: 'any', needsKey: false, needsUrl: true, defaultEnabled: true, docsHint: '填 LibreX 实例地址（api.php JSON，支持多实例逗号分隔）' },
  { id: 'fourget', label: '4get（自建/公开）', tier: 'meta-mcp', region: 'any', needsKey: false, needsUrl: true, defaultEnabled: true, docsHint: '填 4get 实例地址（api/v1/web JSON，支持多实例逗号分隔）' },
  { id: 'jina_search', label: 'Jina Search（s.jina.ai）', tier: 'meta-mcp', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '默认匿名限速；可选填 Jina Key 提额' },
  { id: 'custom_mcp', label: '自定义 MCP 搜索 1', tier: 'meta-mcp', region: 'any', needsKey: false, needsMcp: true, defaultEnabled: true, docsHint: '填 Streamable-HTTP MCP 地址与工具名（如知乎/Tavily/本地 MCP）' },
  { id: 'custom_mcp_2', label: '自定义 MCP 搜索 2', tier: 'meta-mcp', region: 'any', needsKey: false, needsMcp: true, defaultEnabled: true, docsHint: '备用 Streamable-HTTP MCP 地址与工具名' },
  { id: 'custom_mcp_3', label: '自定义 MCP 搜索 3', tier: 'meta-mcp', region: 'any', needsKey: false, needsMcp: true, defaultEnabled: true, docsHint: '第 3 个 Streamable-HTTP MCP 地址与工具名' },

  // 第 1 层：免 Key 网页版搜索引擎（HTML 解析，开箱主力）
  { id: 'bing', label: 'Bing（免 Key · 国内直连）', tier: 'keyless-web', region: 'cn', needsKey: false, keyless: true, defaultEnabled: true, docsHint: 'cn.bing.com 免 Key 解析，开箱即用' },
  { id: 'bing_global', label: 'Bing 国际（www.bing.com）', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '偏英文/国际结果，可按需开启' },
  { id: 'duckduckgo', label: 'DuckDuckGo（免 Key · HTML/Lite）', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: true, docsHint: '免 Key 解析，适合海外网络环境' },
  { id: 'exa_mcp', label: 'Exa 免费公开 MCP', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: true, reusableFrom: ['exa'], docsHint: '官方 mcp.exa.ai 免 Key 匿名限流（有 Key 自动提额）' },
  { id: 'brave_web', label: 'Brave 网页（免 Key · 独立索引）', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '独立索引英文/技术结果佳，默认关闭；遇验证冷却' },
  { id: 'marginalia', label: 'Marginalia（独立技术/博客索引）', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '无追踪独立网页/技术文档索引，静态 HTML' },
  { id: 'yandex', label: 'Yandex 网页（免 Key · 多语种）', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '默认关闭；遇 SmartCaptcha 自动冷却绝不绕过' },
  { id: 'shenma', label: '神马/夸克（免 Key · 中文移动）', tier: 'keyless-web', region: 'cn', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'm.sm.cn 轻量中文结果，默认关闭；遇验证冷却' },
  { id: 'mojeek', label: 'Mojeek（独立索引 · 免 Key）', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '独立隐私索引静态 HTML，默认关闭' },
  { id: 'so360', label: '360 搜索（免 Key · 易触发验证）', tier: 'keyless-web', region: 'cn', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '默认关闭；遇验证自动冷却' },
  { id: 'sogou', label: '搜狗（免 Key · 易触发验证）', tier: 'keyless-web', region: 'cn', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '默认关闭；遇验证码自动冷却' },
  { id: 'baidu', label: '百度网页（免 Key · 易触发验证）', tier: 'keyless-web', region: 'cn', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '默认关闭；遇安全验证自动冷却' },
  { id: 'wiby', label: 'Wiby（极简技术/独立站）', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '静态轻量技术网页索引，默认关闭' },
  { id: 'yahoo', label: 'Yahoo 国际（免 Key HTML）', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'Bing 外备用 HTML，默认关闭' },
  { id: 'ecosia', label: 'Ecosia（免 Key HTML）', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '环保搜索 HTML（偏 Bing 索引），默认关闭' },
  { id: 'yahoo_jp', label: 'Yahoo! JAPAN（日语）', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '日语资料/文档检索，默认关闭' },
  { id: 'toutiao', label: '头条搜索（中文资讯）', tier: 'keyless-web', region: 'cn', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '默认关闭；遇验证自动冷却绝不绕过' },
  { id: 'qwant', label: 'Qwant（欧洲隐私）', tier: 'keyless-web', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '默认关闭；海外可用，遇限流自动冷却' },

  // 第 2 层：官方免 Key 开放 JSON / Atom API（最稳、支持 platform 定向）
  { id: 'wikipedia', label: 'Wikipedia（官方 API）', tier: 'open-api', region: 'any', needsKey: false, keyless: true, defaultEnabled: true, docsHint: '中文/英文维基官方 JSON API' },
  { id: 'github', label: 'GitHub 仓库（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: true, reusableFrom: ['github'], docsHint: '官方仓库搜索（可选填 Token 提额）' },
  { id: 'gitee', label: 'Gitee 仓库（官方 API · 国内）', tier: 'open-api', region: 'cn', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '国内开源仓库检索；也可通过 platform=gitee 调用' },
  { id: 'bilibili', label: 'B站视频（公开 JSON API）', tier: 'open-api', region: 'cn', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '中文教程/课程视频检索；建议通过 platform=bilibili 调用' },
  { id: 'huggingface', label: 'HuggingFace 模型（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '开源模型与下载量检索' },
  { id: 'mdn', label: 'MDN 文档（官方 API）', tier: 'open-api', region: 'any', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'Web/JS/CSS 官方中文/英文文档' },
  { id: 'wikidata', label: 'Wikidata 实体（官方 API）', tier: 'open-api', region: 'any', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '结构化实体与概念检索' },
  { id: 'stackoverflow', label: 'StackOverflow（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '编程报错问答；也可通过 platform 调用' },
  { id: 'hn', label: 'Hacker News（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '科技新闻讨论；也可通过 platform 调用' },
  { id: 'npm', label: 'npm 包注册表（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'JS/DSH 包检索；也可通过 platform 调用' },
  { id: 'crates', label: 'Crates.io Rust 包（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'Rust crate 包检索' },
  { id: 'dockerhub', label: 'Docker Hub 镜像（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'Docker 官方镜像仓库检索' },
  { id: 'maven', label: 'Maven Central Java 包（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'Java/Kotlin 依赖检索' },
  { id: 'packagist', label: 'Packagist PHP 包（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'PHP Composer 包检索' },
  { id: 'arxiv', label: 'arXiv 论文（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '学术论文检索；也可通过 platform 调用' },
  { id: 'openalex', label: 'OpenAlex 学术（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '免费开放学术库（含摘要还原）' },
  { id: 'crossref', label: 'Crossref DOI（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '官方 DOI / 期刊文献检索' },
  { id: 'semanticscholar', label: 'Semantic Scholar 论文（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '计算机/AI 论文与引用数检索' },
  { id: 'pubmed', label: 'PubMed 医学文献（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'NCBI 官方生医文献检索' },
  { id: 'dblp', label: 'DBLP 计算机文献（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '计算机期刊/会议论文检索' },
  { id: 'openlibrary', label: 'Open Library 图书教材（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '查教材/ISBN/作者；推荐用 platform=openlibrary' },
  { id: 'europepmc', label: 'Europe PMC 文献（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '生医/理工开放获取全文文献；platform=europepmc' },
  { id: 'doaj', label: 'DOAJ 开放期刊（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '开放获取期刊论文；platform=doaj' },
  { id: 'internet_archive', label: 'Internet Archive 档案（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '归档书籍与资料检索；platform=internet_archive' },
  { id: 'nuget', label: 'NuGet .NET 包（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '.NET / C# 包检索；platform=nuget' },
  { id: 'rubygems', label: 'RubyGems 包（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'Ruby gem 包检索；platform=rubygems' },
  { id: 'pub_dev', label: 'pub.dev Dart/Flutter（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'Flutter / Dart 包检索；platform=pub_dev' },
  { id: 'hex', label: 'Hex.pm Elixir 包（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'Elixir / Erlang 包检索；platform=hex' },
  { id: 'pypi', label: 'PyPI Python 包（官方精确查询）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '按包名精确查询元数据；platform=pypi' },
  { id: 'gitlab', label: 'GitLab 仓库（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'GitLab 公开仓库检索；platform=gitlab' },
  { id: 'codeberg', label: 'Codeberg 仓库（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '开源托管仓库检索；platform=codeberg' },
  { id: 'hf_datasets', label: 'HuggingFace 数据集（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '公开数据集检索；platform=hf_datasets' },
  { id: 'bilibili_article', label: 'B站专栏文章（公开 JSON API）', tier: 'open-api', region: 'cn', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '中文图文教程；建议用 platform=bilibili_article' },
  { id: 'askubuntu', label: 'AskUbuntu（官方 StackExchange）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: 'Ubuntu/Linux 问答；platform=askubuntu' },
  { id: 'mathoverflow', label: 'MathOverflow（官方 StackExchange）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '高等数学研究问答；platform=mathoverflow' },
  { id: 'devto', label: 'DEV.to 技术文章（官方 API）', tier: 'open-api', region: 'global', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '开发者文章（按 tag）；platform=devto' },
  { id: 'wiktionary', label: 'Wiktionary 词典（官方 API）', tier: 'open-api', region: 'any', needsKey: false, keyless: true, defaultEnabled: false, docsHint: '中英文维基词典；platform=wiktionary' },
])

const ENGINE_IDS = ENGINE_META.map((e) => e.id)
const ENGINE_SET = new Set(ENGINE_IDS)
const DEFAULT_ENABLED_ENGINES = ENGINE_META.filter((e) => e.defaultEnabled).map((e) => e.id)
const TIER_PRIORITY = { 'api-key': 0, 'meta-mcp': 1, 'keyless-web': 2, 'open-api': 3 }
const LONG_COOLDOWN_RE = /HTTP 401|HTTP 403|invalid_api_key|unauthorized|forbidden|authentication|insufficient|captcha|验证码|安全验证|antispider|bot/i

const SUMMARY_SYSTEM_PROMPT = [
  '你是一个高精度网页证据压缩助手，负责把长网页提取为紧凑、忠实的 Markdown 要点交给主模型使用。',
  '要求：',
  '1. 使用与用户查询相同的语言（默认简体中文），仅基于网页原文输出，严禁编造或推测。',
  '2. 保留全部关键事实、精确数值、版本号、API/参数名、报错原文、命令/短代码片段与对应来源链接。',
  '3. 剔除寒暄、广告、菜单、免责声明与重复背景，优先用紧凑项目符号组织，控制篇幅。',
  '4. 如果原文信息与用户关注点无关或内容不完整（如疑似登录墙/JS 空壳页），直接如实说明。',
].join('\n')

function clampInt (raw, fallback, min, max) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function sha256Hex (value) {
  return createHash('sha256').update(String(value || ''), 'utf8').digest('hex')
}

function maskKey (raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s.length <= 8) return '****'
  return `${s.slice(0, 3)}…${s.slice(-4)}`
}

function cleanOrder (raw) {
  const out = []
  const seen = new Set()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const id = String(item || '').trim().toLowerCase()
      if (!ENGINE_SET.has(id) || seen.has(id)) continue
      seen.add(id)
      out.push(id)
    }
  }
  for (const id of ENGINE_IDS) {
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

function cleanEnabledEngines (raw) {
  if (!Array.isArray(raw)) return [...DEFAULT_ENABLED_ENGINES]
  const out = []
  const seen = new Set()
  for (const item of raw) {
    const id = String(item || '').trim().toLowerCase()
    if (!ENGINE_SET.has(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

function cleanApiKeys (raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const id of ENGINE_IDS) {
    if (id === 'searxng' || id === 'whoogle' || id === 'librex' || id === 'fourget') continue
    const v = typeof raw[id] === 'string' ? raw[id].trim().slice(0, 300) : ''
    if (v) out[id] = v
  }
  return out
}

function sanitizeBaseUrl (raw) {
  const s = String(raw || '').trim().slice(0, 300)
  if (!s) return ''
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    if (u.username || u.password) return ''
    return u.toString().replace(/\/+$/, '')
  } catch {
    return ''
  }
}

function sanitizeUrlList (raw) {
  const parts = String(raw || '').split(/[\n,;]+/)
  const out = []
  const seen = new Set()
  for (const p of parts) {
    const clean = sanitizeBaseUrl(p)
    if (clean && !seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
      if (out.length >= 8) break
    }
  }
  return out.join(', ')
}

export function normalizeWebBridgeConfig (raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const searchMode = String(src.searchMode || 'failover').trim().toLowerCase() === 'fanout' ? 'fanout' : 'failover'
  const summaryModeRaw = String(src.summaryMode || 'auto').trim().toLowerCase()
  const summaryMode = ['auto', 'always', 'off'].includes(summaryModeRaw) ? summaryModeRaw : 'auto'
  const chipPosition = src.chipPosition === 'left' ? 'left' : 'right'
  const showChip = src.showChip !== undefined ? src.showChip !== false : true
  return {
    enabled: src.enabled !== false,
    active: src.active !== undefined ? src.active !== false : true,
    registerCtxWeb: src.registerCtxWeb !== undefined ? src.registerCtxWeb !== false : true,
    enableTools: src.enableTools !== undefined ? src.enableTools !== false : true,
    preferApiKeys: src.preferApiKeys !== undefined ? src.preferApiKeys !== false : true,
    showChip,
    chipPosition,
    searchMode,
    engineOrder: cleanOrder(src.engineOrder),
    enabledEngines: cleanEnabledEngines(src.enabledEngines),
    apiKeys: cleanApiKeys(src.apiKeys),
    searxngUrl: sanitizeUrlList(src.searxngUrl),
    whoogleUrl: sanitizeUrlList(src.whoogleUrl),
    librexUrl: sanitizeUrlList(src.librexUrl),
    fourgetUrl: sanitizeUrlList(src.fourgetUrl),
    allowPrivateSearxng: src.allowPrivateSearxng === true,
    customMcpUrl: sanitizeBaseUrl(src.customMcpUrl),
    customMcpTool: String(src.customMcpTool || 'search').trim().replace(/[^\w.:-]/g, '').slice(0, 80) || 'search',
    customMcp2Url: sanitizeBaseUrl(src.customMcp2Url),
    customMcp2Tool: String(src.customMcp2Tool || 'search').trim().replace(/[^\w.:-]/g, '').slice(0, 80) || 'search',
    customMcp3Url: sanitizeBaseUrl(src.customMcp3Url),
    customMcp3Tool: String(src.customMcp3Tool || 'search').trim().replace(/[^\w.:-]/g, '').slice(0, 80) || 'search',
    allowPrivateMcp: src.allowPrivateMcp === true,
    useJinaFallback: src.useJinaFallback === true,
    maxResults: clampInt(src.maxResults, 6, 1, 15),
    searchTimeoutMs: clampInt(src.searchTimeoutMs, 10000, 2000, 30000),
    fetchTimeoutMs: clampInt(src.fetchTimeoutMs, 15000, 3000, 45000),
    summaryMode,
    summaryPrimaryModel: String(src.summaryPrimaryModel || '').trim().slice(0, 180),
    summaryFallbackModel: String(src.summaryFallbackModel || '').trim().slice(0, 180),
    summaryThresholdChars: clampInt(src.summaryThresholdChars, 3500, 500, 30000),
    summaryMaxOutputTokens: clampInt(src.summaryMaxOutputTokens, 900, 200, 4096),
    summaryTimeoutMs: clampInt(src.summaryTimeoutMs, 30000, 5000, 90000),
    maxRawChars: clampInt(src.maxRawChars, 12000, 1500, 50000),
    extractivePrecompress: src.extractivePrecompress !== undefined ? src.extractivePrecompress !== false : true,
    precompressMaxChars: clampInt(src.precompressMaxChars, 6000, 1200, 30000),
    parallelRrf: src.parallelRrf !== false,
    preferLlmsTxt: src.preferLlmsTxt === true,
  }
}

export function rewriteToRawMarkdownUrl (rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim())
    if (u.hostname.toLowerCase() === 'github.com' && /\.md$/i.test(u.pathname)) {
      const m = /^\/([^/]+)\/([^/]+)\/blob\/(.+\.md)$/i.exec(u.pathname)
      if (m) return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`
    }
  } catch { /* ignore */ }
  return ''
}

export const fuseSearchResultsRrf = (engineResults, opts) => fuseResultsRrf(engineResults, opts)

export function canonicalizeUrl (rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    u.hash = ''
    u.hostname = u.hostname.toLowerCase()
    if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) {
      u.port = ''
    }
    const keys = [...u.searchParams.keys()]
    for (const k of keys) {
      const lk = k.toLowerCase()
      if (lk.startsWith('utm_') || TRACKING_PARAMS.has(lk)) u.searchParams.delete(k)
    }
    u.searchParams.sort()
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1)
    return u.toString()
  } catch {
    return ''
  }
}

export function fuseResultsRrf (engineResults, { k = 60, limit = 10 } = {}) {
  const byUrl = new Map()
  for (const [engine, list] of Object.entries(engineResults || {})) {
    if (!Array.isArray(list)) continue
    for (let i = 0; i < list.length; i++) {
      const item = list[i]
      if (!item || !item.url) continue
      const key = canonicalizeUrl(item.url)
      if (!key) continue
      const inc = 1 / (k + i + 1)
      const prev = byUrl.get(key)
      if (!prev) {
        byUrl.set(key, {
          url: item.url,
          title: String(item.title || '').trim() || item.url,
          snippet: String(item.snippet || '').trim(),
          publishedAt: String(item.publishedAt || '').trim(),
          engines: [engine],
          score: inc,
        })
      } else {
        if (!prev.engines.includes(engine)) {
          prev.engines.push(engine)
          prev.score += inc
        }
        if (String(item.snippet || '').trim().length > prev.snippet.length) {
          prev.snippet = String(item.snippet || '').trim()
        }
        if ((!prev.title || prev.title === prev.url) && item.title) {
          prev.title = String(item.title).trim()
        }
        if (!prev.publishedAt && item.publishedAt) {
          prev.publishedAt = String(item.publishedAt).trim()
        }
      }
    }
  }
  return [...byUrl.values()]
    .sort((a, b) => b.score - a.score || b.engines.length - a.engines.length)
    .slice(0, Math.max(1, limit))
}

function decodeHtmlEntities (input) {
  return String(input || '').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|mdash|ndash|hellip|lsquo|rsquo|ldquo|rdquo);/gi, (m, code) => {
    const lc = String(code).toLowerCase()
    if (lc === 'amp') return '&'
    if (lc === 'lt') return '<'
    if (lc === 'gt') return '>'
    if (lc === 'quot') return '"'
    if (lc === 'apos') return "'"
    if (lc === 'nbsp') return ' '
    if (lc === 'mdash') return '—'
    if (lc === 'ndash') return '–'
    if (lc === 'hellip') return '…'
    if (lc === 'lsquo' || lc === 'rsquo') return "'"
    if (lc === 'ldquo' || lc === 'rdquo') return '"'
    if (lc.startsWith('#x')) {
      const cp = parseInt(lc.slice(2), 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m
    }
    if (lc.startsWith('#')) {
      const cp = parseInt(lc.slice(1), 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m
    }
    return m
  })
}

function resolveSafeLink (href, baseUrl) {
  const raw = decodeHtmlEntities(String(href || '')).trim()
  if (!raw || raw.startsWith('#')) return ''
  try {
    const u = baseUrl ? new URL(raw, baseUrl) : new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.toString()
  } catch {
    return ''
  }
}

function stripTagsToText (html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

/* ───────── 第 1 层：免 Key 网页搜索引擎解析器（遇验证码直接报错冷却，绝不绕过） ───────── */

function unwrapBingUrl (rawHref) {
  const href = decodeHtmlEntities(String(rawHref || '')).trim()
  if (!href) return ''
  try {
    const u = new URL(href, 'https://cn.bing.com')
    if (u.pathname.startsWith('/ck/a')) {
      const enc = u.searchParams.get('u') || ''
      if (enc.startsWith('a1') && enc.length > 4) {
        const decoded = Buffer.from(enc.slice(2), 'base64url').toString('utf8')
        if (/^https?:\/\//i.test(decoded)) return decoded
      }
    }
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.toString() : ''
  } catch {
    return ''
  }
}

export function parseBingHtml (html, limit = 8) {
  const s = String(html || '')
  if (/b_captcha|\/captcha\/|please verify you are human|请完成安全验证|are you a robot/i.test(s)) {
    throw new Error('Bing 触发安全验证（captcha），已冷却切换')
  }
  const results = []
  const blockRe = /<li\b[^>]*class=["'][^"']*\bb_algo\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi
  let m
  while ((m = blockRe.exec(s)) && results.length < limit) {
    const blk = m[1]
    const h2 = /<h2\b[^>]*>[\s\S]*?<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/i.exec(blk)
    if (!h2) continue
    const url = unwrapBingUrl(h2[1])
    const title = stripTagsToText(h2[2])
    if (!url || !title) continue
    const snMatch = /<div\b[^>]*class=["'][^"']*b_caption[^"']*["'][^>]*>[\s\S]*?<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(blk)
      || /<p\b[^>]*class=["'][^"']*b_lineclamp[^"']*["'][^>]*>([\s\S]*?)<\/p>/i.exec(blk)
      || /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(blk)
    const snippet = snMatch ? stripTagsToText(snMatch[1]) : ''
    results.push({ url, title, snippet, publishedAt: '' })
  }
  return results
}

function unwrapDdgUrl (rawHref) {
  const href = decodeHtmlEntities(String(rawHref || '')).trim()
  if (!href) return ''
  try {
    const u = new URL(href.startsWith('//') ? `https:${href}` : href, 'https://duckduckgo.com')
    const uddg = u.searchParams.get('uddg')
    if (uddg && /^https?:\/\//i.test(uddg)) return uddg
    if (u.hostname.endsWith('duckduckgo.com') && u.pathname.startsWith('/l/')) return ''
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.toString() : ''
  } catch {
    return ''
  }
}

export function parseDuckDuckGoHtml (html, limit = 8) {
  const s = String(html || '')
  if (/anomaly\.js|bots use duckduckgo|challenge-form|please complete the following challenge/i.test(s)) {
    throw new Error('DuckDuckGo 触发反爬验证，已冷却切换')
  }
  const results = []
  const linkRe = /<a\b[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  const snippets = []
  const snRe = /<(?:a|div)\b[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div)>/gi
  let sm
  while ((sm = snRe.exec(s))) snippets.push(stripTagsToText(sm[1]))
  let lm
  let idx = 0
  while ((lm = linkRe.exec(s)) && results.length < limit) {
    const url = unwrapDdgUrl(lm[1])
    const title = stripTagsToText(lm[2])
    const snippet = snippets[idx] || ''
    idx += 1
    if (!url || !title) continue
    results.push({ url, title, snippet, publishedAt: '' })
  }
  return results
}

export function parseDuckDuckGoLiteHtml (html, limit = 8) {
  const s = String(html || '')
  if (/anomaly\.js|bots use duckduckgo|challenge-form/i.test(s)) {
    throw new Error('DuckDuckGo Lite 触发反爬验证，已冷却切换')
  }
  const results = []
  const linkRe = /<a\b[^>]*class=["'][^"']*result-link[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  const snippets = []
  const snRe = /<td\b[^>]*class=["'][^"']*result-snippet[^"']*["'][^>]*>([\s\S]*?)<\/td>/gi
  let sm
  while ((sm = snRe.exec(s))) snippets.push(stripTagsToText(sm[1]))
  let lm
  let idx = 0
  while ((lm = linkRe.exec(s)) && results.length < limit) {
    const url = unwrapDdgUrl(lm[1])
    const title = stripTagsToText(lm[2])
    const snippet = snippets[idx] || ''
    idx += 1
    if (!url || !title) continue
    results.push({ url, title, snippet, publishedAt: '' })
  }
  return results
}

export function parseSogouHtml (html, limit = 8) {
  const s = String(html || '')
  if (/antispider|seccode|请输入验证码|异常访问/i.test(s)) {
    throw new Error('搜狗触发验证码（antispider），已冷却切换')
  }
  const results = []
  const cardRe = /<div\b[^>]*class=["'][^"']*\b(?:vrwrap|rb)\b[^"']*["'][^>]*>([\s\S]*?)(?=<div\b[^>]*class=["'][^"']*\b(?:vrwrap|rb)\b|$)/gi
  let m
  while ((m = cardRe.exec(s)) && results.length < limit) {
    const blk = m[1]
    const link = /<h3\b[^>]*>[\s\S]*?<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
    if (!link) continue
    const url = resolveSafeLink(link[1], 'https://www.sogou.com')
    const title = stripTagsToText(link[2])
    if (!url || !title) continue
    const snMatch = /<(?:p|div)\b[^>]*class=["'][^"']*(?:str-text-info|str_info|space-txt|star-wiki|text-layout)[^"']*["'][^>]*>([\s\S]*?)<\/(?:p|div)>/i.exec(blk)
    results.push({ url, title, snippet: snMatch ? stripTagsToText(snMatch[1]) : '', publishedAt: '' })
  }
  return results
}

export function parseBaiduHtml (html, limit = 8) {
  const s = String(html || '')
  if (/wappass\.baidu\.com|百度安全验证|网络不给力，请稍后重试|biometric/i.test(s)) {
    throw new Error('百度触发安全验证，已冷却切换')
  }
  const results = []
  const blockRe = /<div\b[^>]*class=["'][^"']*\bc-container\b[^"']*["'][^>]*>([\s\S]*?)(?=<div\b[^>]*class=["'][^"']*\bc-container\b|$)/gi
  let m
  while ((m = blockRe.exec(s)) && results.length < limit) {
    const blk = m[1]
    const link = /<h3\b[^>]*>[\s\S]*?<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
    if (!link) continue
    const url = resolveSafeLink(link[1], 'https://www.baidu.com')
    const title = stripTagsToText(link[2])
    if (!url || !title) continue
    const snMatch = /<(?:span|div)\b[^>]*class=["'][^"']*(?:content-right|c-abstract|c-span-last|c-font-normal)[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|div)>/i.exec(blk)
    results.push({ url, title, snippet: snMatch ? stripTagsToText(snMatch[1]) : '', publishedAt: '' })
  }
  return results
}

/* ───────── 第 2/3 层：Atom XML（arXiv）与 Streamable-HTTP MCP 载荷解析器 ───────── */

export function parseMojeekHtml (html, limit = 8) {
  const s = String(html || '')
  if (/captcha|access denied|automated queries|blocked/i.test(s) && !/class=["'][^"']*results-standard/i.test(s)) {
    throw new Error('Mojeek 触发访问限制，已冷却切换')
  }
  const results = []
  const ulMatch = /<ul\b[^>]*class=["'][^"']*results-standard[^"']*["'][^>]*>([\s\S]*?)<\/ul>/i.exec(s)
  const scope = ulMatch ? ulMatch[1] : s
  const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi
  let m
  while ((m = liRe.exec(scope)) && results.length < limit) {
    const blk = m[1]
    const link = /<a\b[^>]*class=["'][^"']*title[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
      || /<h2\b[^>]*>[\s\S]*?<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
    if (!link) continue
    const url = resolveSafeLink(link[1], 'https://www.mojeek.com')
    const title = stripTagsToText(link[2])
    if (!url || !title) continue
    const snMatch = /<p\b[^>]*class=["'][^"']*s[^"']*["'][^>]*>([\s\S]*?)<\/p>/i.exec(blk)
    results.push({ url, title, snippet: snMatch ? stripTagsToText(snMatch[1]) : '', publishedAt: '' })
  }
  return results
}

export function parseBraveWebHtml (html, limit = 8) {
  const s = String(html || '')
  if (/PoW|captcha|verify you are human|unusual traffic|bot detection/i.test(s) && !/data-type=["']web["']|class=["'][^"']*\bsnippet\b/i.test(s)) {
    throw new Error('Brave 网页触发验证，已冷却切换')
  }
  const results = []
  const blockRe = /<div\b[^>]*data-type=["']web["'][^>]*>([\s\S]*?)<\/div>\s*(?=<div\b[^>]*data-type=|<\/section>|$)/gi
  let m
  while ((m = blockRe.exec(s)) && results.length < limit) {
    const blk = m[1]
    const link = /<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
    if (!link) continue
    const url = resolveSafeLink(link[1], 'https://search.brave.com')
    const title = stripTagsToText(/<div\b[^>]*class=["'][^"']*\btitle\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(blk)?.[1] || link[2])
    if (!url || !title || /search\.brave\.com/i.test(url)) continue
    const snMatch = /<(?:div|p)\b[^>]*class=["'][^"']*(?:snippet-description|snippet-content)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|p)>/i.exec(blk)
    results.push({ url, title, snippet: snMatch ? stripTagsToText(snMatch[1]) : '', publishedAt: '' })
  }
  return results
}

export function parseMarginaliaHtml (html, limit = 8) {
  const s = String(html || '')
  const results = []
  const secRe = /<section\b[^>]*class=["'][^"']*search-result[^"']*["'][^>]*>([\s\S]*?)<\/section>/gi
  let m
  while ((m = secRe.exec(s)) && results.length < limit) {
    const blk = m[1]
    const link = /<h2\b[^>]*>[\s\S]*?<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
    if (!link) continue
    const url = resolveSafeLink(link[1], 'https://search.marginalia.nu')
    const title = stripTagsToText(link[2])
    if (!url || !title) continue
    const snMatch = /<p\b[^>]*class=["'][^"']*description[^"']*["'][^>]*>([\s\S]*?)<\/p>/i.exec(blk)
    results.push({ url, title, snippet: snMatch ? stripTagsToText(snMatch[1]) : '', publishedAt: '' })
  }
  return results
}

export function parseYandexHtml (html, limit = 8) {
  const s = String(html || '')
  if (/SmartCaptcha|CheckboxCaptcha|showcaptcha|请验证|not a robot/i.test(s) && !/OrganicTitle|serp-item/i.test(s)) {
    throw new Error('Yandex 触发验证码，已冷却切换')
  }
  const results = []
  const liRe = /<li\b[^>]*class=["'][^"']*\bserp-item\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi
  let m
  while ((m = liRe.exec(s)) && results.length < limit) {
    const blk = m[1]
    const link = /<a\b[^>]*class=["'][^"']*(?:OrganicTitle-Link|organic__url)[^"']*["'][^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
    if (!link) continue
    const url = resolveSafeLink(link[1], 'https://yandex.com')
    const title = stripTagsToText(link[2])
    if (!url || !title) continue
    const snMatch = /<(?:div|span)\b[^>]*class=["'][^"']*(?:OrganicText|organic__text)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/i.exec(blk)
    results.push({ url, title, snippet: snMatch ? stripTagsToText(snMatch[1]) : '', publishedAt: '' })
  }
  return results
}

export function parseShenmaHtml (html, limit = 8) {
  const s = String(html || '')
  if (/antispider|请输入验证码|安全验证|异常访问/i.test(s) && !/class=["'][^"']*article/i.test(s)) {
    throw new Error('神马搜索触发验证，已冷却切换')
  }
  const results = []
  const blkRe = /<div\b[^>]*class=["'][^"']*\b(?:sc-container|article)\b[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*(?=<div\b[^>]*class=["'][^"']*\b(?:sc-container|article)\b|$)/gi
  let m
  while ((m = blkRe.exec(s)) && results.length < limit) {
    const blk = m[1]
    const link = /<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
    if (!link) continue
    const url = resolveSafeLink(link[1], 'https://m.sm.cn')
    const title = stripTagsToText(/<h[23][^>]*>([\s\S]*?)<\/h[23]>/i.exec(blk)?.[1] || link[2])
    if (!url || !title || /(?:m\.sm\.cn|quark\.cn)\/s\?/i.test(url)) continue
    const snMatch = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(blk)
    results.push({ url, title, snippet: snMatch ? stripTagsToText(snMatch[1]) : '', publishedAt: '' })
  }
  return results
}

export function parseWibyHtml (html, limit = 8) {
  const s = String(html || '')
  const results = []
  const re = /<p\b[^>]*>[\s\S]*?<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>([\s\S]*?)<\/p>/gi
  let m
  while ((m = re.exec(s)) && results.length < limit) {
    const url = resolveSafeLink(m[1], 'https://wiby.me')
    const title = stripTagsToText(m[2])
    if (!url || !title || /wiby\.me/i.test(url)) continue
    results.push({ url, title, snippet: stripTagsToText(m[3]).slice(0, 260), publishedAt: '' })
  }
  return results
}

function unwrapYahooRedirect (href) {
  const raw = decodeHtmlEntities(String(href || '').trim())
  const ruMatch = /\/RU=([^/]+)\//i.exec(raw)
  if (ruMatch) {
    try { return decodeURIComponent(ruMatch[1]) } catch { /* fall through */ }
  }
  return raw
}

export function parseYahooHtml (html, limit = 8, baseHost = 'https://search.yahoo.com') {
  const s = String(html || '')
  if (/captcha|unusual traffic|blocked|verify/i.test(s) && !/class=["'][^"']*\b(?:algo|sw-Card)\b/i.test(s)) {
    throw new Error('Yahoo 触发访问验证，已冷却切换')
  }
  const results = []
  const blkRe = /<(?:div|li)\b[^>]*class=["'][^"']*\b(?:algo|sw-Card)\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|li)>/gi
  let m
  while ((m = blkRe.exec(s)) && results.length < limit) {
    const blk = m[1]
    const link = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
    if (!link) continue
    const url = resolveSafeLink(unwrapYahooRedirect(link[1]), baseHost)
    const title = stripTagsToText(/<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(blk)?.[1] || link[2])
    if (!url || !title || /yahoo\.(?:com|co\.jp)\/search/i.test(url)) continue
    const snMatch = /<(?:p|div)\b[^>]*class=["'][^"']*(?:compText|sw-Card__summary)[^"']*["'][^>]*>([\s\S]*?)<\/(?:p|div)>/i.exec(blk)
    results.push({ url, title, snippet: snMatch ? stripTagsToText(snMatch[1]) : '', publishedAt: '' })
  }
  return results
}

export function parseEcosiaHtml (html, limit = 8) {
  const s = String(html || '')
  if (/captcha|unusual traffic|bot detection|verify you are human/i.test(s) && !/result__title|data-test-id=["']mainline-result/i.test(s)) {
    throw new Error('Ecosia 触发访问验证，已冷却切换')
  }
  const results = []
  const blkRe = /<(?:article|div)\b[^>]*class=["'][^"']*\bresult\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:article|div)>/gi
  let m
  while ((m = blkRe.exec(s)) && results.length < limit) {
    const blk = m[1]
    const link = /<a\b[^>]*class=["'][^"']*result__title[^"']*["'][^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
      || /<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
    if (!link) continue
    const url = resolveSafeLink(link[1], 'https://www.ecosia.org')
    const title = stripTagsToText(link[2])
    if (!url || !title || /ecosia\.org/i.test(url)) continue
    const snMatch = /<p\b[^>]*class=["'][^"']*result__description[^"']*["'][^>]*>([\s\S]*?)<\/p>/i.exec(blk)
    results.push({ url, title, snippet: snMatch ? stripTagsToText(snMatch[1]) : '', publishedAt: '' })
  }
  return results
}

export function parseToutiaoHtml (html, limit = 8) {
  const s = String(html || '')
  if (/验证码|安全验证|verify_code|antispider|slardar/i.test(s) && !/result-content|data-log/i.test(s)) {
    throw new Error('头条搜索触发验证，已冷却切换')
  }
  const results = []
  const re = /<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  let m
  while ((m = re.exec(s)) && results.length < limit) {
    const rawUrl = m[1]
    if (/toutiao\.com\/(?:search|api|ch\/)|bytedance|s\.toutiao/i.test(rawUrl)) continue
    const title = stripTagsToText(m[2])
    if (!title || title.length < 4) continue
    const url = resolveSafeLink(rawUrl, 'https://so.toutiao.com')
    if (!url || results.some((r) => r.url === url)) continue
    results.push({ url, title, snippet: '', publishedAt: '' })
  }
  return results
}

export function parseSo360Html (html, limit = 8) {
  const s = String(html || '')
  if (/antispider|请输入验证码|异常流量|系统检测到您的访问行为/i.test(s)) {
    throw new Error('360 搜索触发验证，已冷却切换')
  }
  const results = []
  const liRe = /<li\b[^>]*class=["'][^"']*\bres-list\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi
  let m
  while ((m = liRe.exec(s)) && results.length < limit) {
    const blk = m[1]
    const link = /<h3\b[^>]*>[\s\S]*?<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(blk)
    if (!link) continue
    const url = resolveSafeLink(link[1], 'https://www.so.com')
    const title = stripTagsToText(link[2])
    if (!url || !title) continue
    const snMatch = /<(?:p|div)\b[^>]*class=["'][^"']*(?:res-desc|res-rich)[^"']*["'][^>]*>([\s\S]*?)<\/(?:p|div)>/i.exec(blk)
    results.push({ url, title, snippet: snMatch ? stripTagsToText(snMatch[1]) : '', publishedAt: '' })
  }
  return results
}

function rebuildOpenAlexAbstract (idxObj) {
  if (!idxObj || typeof idxObj !== 'object') return ''
  const words = []
  for (const [word, positions] of Object.entries(idxObj)) {
    if (!Array.isArray(positions)) continue
    for (const pos of positions) {
      if (Number.isInteger(pos) && pos >= 0 && pos < 120) words[pos] = word
    }
  }
  return words.filter(Boolean).join(' ').slice(0, 420)
}

export function parseArxivAtom (xml, limit = 8) {
  const results = []
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi
  let m
  while ((m = entryRe.exec(String(xml || ''))) && results.length < limit) {
    const e = m[1]
    const id = /<id>([\s\S]*?)<\/id>/i.exec(e)?.[1]?.trim() || ''
    const title = stripTagsToText(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(e)?.[1] || '')
    const summary = stripTagsToText(/<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(e)?.[1] || '').slice(0, 420)
    const published = /<published>([\s\S]*?)<\/published>/i.exec(e)?.[1]?.trim() || ''
    const url = resolveSafeLink(id)
    if (!url || !title) continue
    results.push({ url, title, snippet: summary, publishedAt: published.slice(0, 10) })
  }
  return results
}

function normalizeAnyResultList (arr, limit) {
  if (!Array.isArray(arr)) return []
  return arr.slice(0, limit).map((x) => ({
    url: resolveSafeLink(x?.url || x?.link || x?.href || ''),
    title: String(x?.title || x?.name || '').trim(),
    snippet: String(x?.snippet || x?.content || x?.text || x?.summary || x?.description || '').trim().slice(0, 500),
    publishedAt: String(x?.publishedAt || x?.publishedDate || x?.published_date || x?.date || '').trim(),
  })).filter((x) => x.url)
}

function parseExaPlainTextResults (text, limit) {
  const results = []
  const chunks = String(text || '').split(/\n(?=Title:\s)/i)
  for (const ch of chunks) {
    if (results.length >= limit) break
    const title = /^Title:\s*(.+)$/im.exec(ch)?.[1]?.trim() || ''
    const url = resolveSafeLink(/^URL:\s*(\S+)/im.exec(ch)?.[1] || '')
    const publishedAt = /^Published Date:\s*(.+)$/im.exec(ch)?.[1]?.trim() || ''
    const bodyMatch = /\n(?:Text|Summary|Highlights?):\s*([\s\S]+)/i.exec(ch)
    const snippet = bodyMatch ? bodyMatch[1].replace(/\s+/g, ' ').trim().slice(0, 500) : ''
    if (url) results.push({ url, title: title || url, snippet, publishedAt })
  }
  return results
}

export function parseMcpToolPayload (rawText, contentType = '', limit = 8) {
  const text = String(rawText || '').trim()
  if (!text) return []
  let rpc = null
  if (/text\/event-stream/i.test(String(contentType || '')) || text.startsWith('event:') || text.startsWith('data:')) {
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim()
      if (!t.startsWith('data:')) continue
      const d = t.slice(5).trim()
      if (!d || d === '[DONE]') continue
      try {
        const obj = JSON.parse(d)
        if (obj?.result || obj?.error) rpc = obj
      } catch { /* ignore non-JSON SSE ping */ }
    }
  } else {
    rpc = JSON.parse(text)
  }
  if (!rpc) return []
  if (rpc.error) throw new Error(rpc.error.message || JSON.stringify(rpc.error))
  const res = rpc.result || rpc
  if (res.isError) {
    const msg = Array.isArray(res.content) ? res.content.map((c) => c?.text || '').join(' ').trim() : 'MCP tool error'
    throw new Error(msg || 'MCP tool error')
  }
  if (Array.isArray(res?.structuredContent?.results)) {
    return normalizeAnyResultList(res.structuredContent.results, limit)
  }
  if (Array.isArray(res?.results)) {
    return normalizeAnyResultList(res.results, limit)
  }
  const texts = Array.isArray(res?.content) ? res.content.map((c) => c?.text || '').filter(Boolean) : []
  for (const t of texts) {
    const trimmed = t.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        const list = Array.isArray(parsed) ? parsed : (parsed?.results || parsed?.data?.results || parsed?.organic || parsed?.search_result || [])
        const norm = normalizeAnyResultList(list, limit)
        if (norm.length) return norm
      } catch { /* fall through to plain text */ }
    }
    const plain = parseExaPlainTextResults(t, limit)
    if (plain.length) return plain
  }
  return []
}

/* ───────── HTML → Markdown 正文提取器 ───────── */

function convertFragmentToMarkdown (fragment, baseUrl) {
  const codeBlocks = []
  let s = String(fragment || '')
  s = s.replace(/<pre\b[^>]*>(?:\s*<code\b([^>]*)>)?([\s\S]*?)(?:<\/code>\s*)?<\/pre>/gi, (_m, attrs, inner) => {
    const langMatch = /class=["'][^"']*(?:language|lang)-([A-Za-z0-9_+#.-]+)[^"']*["']/i.exec(String(attrs || ''))
    const lang = langMatch ? langMatch[1] : ''
    const code = decodeHtmlEntities(String(inner || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/\r\n/g, '\n').trimEnd()
    const token = `@@DMP_CODE_${codeBlocks.length}@@`
    codeBlocks.push(`\n\`\`\`${lang}\n${code}\n\`\`\`\n`)
    return `\n${token}\n`
  })
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner) => {
    const code = decodeHtmlEntities(String(inner || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()
    return code ? `\`${code}\`` : ''
  })
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => {
    const txt = stripTagsToText(inner)
    return txt ? `\n\n${'#'.repeat(Number(level))} ${txt}\n\n` : ''
  })
  s = s.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => {
    const url = resolveSafeLink(href, baseUrl)
    const label = stripTagsToText(inner)
    if (!label) return url ? `<${url}>` : ''
    if (!url) return label
    return `[${label}](${url})`
  })
  s = s.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_m, inner) => {
    const t = stripTagsToText(inner)
    return t ? `**${t}**` : ''
  })
  s = s.replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (_m, row) => {
    const cells = []
    String(row || '').replace(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi, (_c, cell) => {
      cells.push(stripTagsToText(cell).replace(/\|/g, '\\|'))
      return ''
    })
    return cells.length ? `\n| ${cells.join(' | ')} |\n` : '\n'
  })
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner) => {
    const t = stripTagsToText(inner)
    return t ? `\n> ${t}\n` : ''
  })
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => {
    const t = stripTagsToText(inner)
    return t ? `\n- ${t}` : ''
  })
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<\/?(?:p|div|section|article|main|header|ul|ol|table|thead|tbody|dl|dt|dd|hr)\b[^>]*>/gi, '\n\n')
  s = s.replace(/<[^>]+>/g, '')
  s = decodeHtmlEntities(s)
  s = s.replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  for (let i = 0; i < codeBlocks.length; i++) {
    s = s.replace(`@@DMP_CODE_${i}@@`, () => codeBlocks[i])
  }
  return s.replace(/\n{3,}/g, '\n\n').trim()
}

export function htmlToMarkdown (rawHtml, { baseUrl = '' } = {}) {
  const html = String(rawHtml || '')
  const scriptCount = (html.match(/<script\b/gi) || []).length
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = titleMatch ? stripTagsToText(titleMatch[1]) : ''
  const descMatch = /<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']*)["'][^>]*>/i.exec(html)
    || /<meta\b[^>]*content=["']([^"']*)["'][^>]*name=["']description["'][^>]*>/i.exec(html)
  const description = descMatch ? decodeHtmlEntities(descMatch[1]).trim() : ''

  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html)
  let cleaned = bodyMatch ? bodyMatch[1] : html
  cleaned = cleaned
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|canvas|template|nav|footer|aside|form|button|select|textarea)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(input|img|meta|link)\b[^>]*>/gi, '')

  const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(cleaned)
  const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(cleaned)
  const fullMd = convertFragmentToMarkdown(cleaned, baseUrl)
  const candidateHtml = articleMatch?.[1] || mainMatch?.[1] || ''
  let markdown = fullMd
  if (candidateHtml) {
    const candMd = convertFragmentToMarkdown(candidateHtml, baseUrl)
    if (candMd.length >= 200 || (fullMd.length > 0 && candMd.length >= fullMd.length * 0.35)) {
      markdown = candMd
    }
  }
  const likelySpa = markdown.length < 180 && (
    scriptCount >= 3 ||
    /id=["'](?:root|app|__next)["']|__NEXT_DATA__|__NUXT__/i.test(html)
  )
  return { title, description, markdown, likelySpa }
}

async function readStreamWithLimit (resp, maxBytes) {
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const text = await resp.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      const err = new Error(`响应体超过 ${Math.round(maxBytes / 1024)} KB 上限`)
      err.noFallback = true
      throw err
    }
    return text
  }
  const reader = resp.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch { /* ignore */ }
        const err = new Error(`响应体超过 ${Math.round(maxBytes / 1024)} KB 上限`)
        err.noFallback = true
        throw err
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
  return Buffer.concat(chunks).toString('utf8')
}

function combineSignal (signal, timeoutMs) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('web_timeout')), timeoutMs)
  const onAbort = () => ctrl.abort(signal?.reason || new Error('aborted'))
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer)
      ctrl.abort(signal.reason || new Error('aborted'))
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    },
  }
}

function extractUpstreamError (status, body) {
  const raw = String(body || '').trim()
  let detail = ''
  if (raw) {
    try {
      const j = JSON.parse(raw)
      detail = String(j?.error?.message || j?.message || j?.msg || j?.detail || '').trim()
    } catch {
      detail = raw.slice(0, 180)
    }
  }
  return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`
}

function parseLlmResponseBody (rawText, contentType = '') {
  const text = String(rawText || '')
  const trimmed = text.trimStart()
  const isSse = /text\/event-stream/i.test(String(contentType || '')) || trimmed.startsWith('data:')
  if (!isSse) {
    const data = JSON.parse(text)
    const msg = data?.choices?.[0]?.message?.content
    if (typeof msg === 'string' && msg.trim()) return msg.trim()
    if (Array.isArray(msg)) {
      const joined = msg.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('\n').trim()
      if (joined) return joined
    }
    const r = data?.choices?.[0]?.message?.reasoning_content
    if (typeof r === 'string' && r.trim()) return r.trim()
    throw new Error('摘要模型返回了空内容')
  }
  let content = ''
  let reasoning = ''
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t.startsWith('data:')) continue
    const dataStr = t.slice(5).trim()
    if (!dataStr || dataStr === '[DONE]') continue
    let obj
    try { obj = JSON.parse(dataStr) } catch { continue }
    const c0 = obj?.choices?.[0]
    if (typeof c0?.delta?.content === 'string') content += c0.delta.content
    else if (typeof c0?.message?.content === 'string') content += c0.message.content
    if (typeof c0?.delta?.reasoning_content === 'string') reasoning += c0.delta.reasoning_content
  }
  const out = content.trim() || reasoning.trim()
  if (!out) throw new Error('摘要模型返回了空内容')
  return out
}

function createTtlCache (maxEntries = MAX_CACHE_ENTRIES) {
  const map = new Map()
  return {
    get (key) {
      const hit = map.get(key)
      if (!hit) return null
      if (hit.expiresAt <= Date.now()) { map.delete(key); return null }
      map.delete(key)
      map.set(key, hit)
      return hit.value
    },
    set (key, value, ttlMs) {
      map.delete(key)
      map.set(key, { value, expiresAt: Date.now() + ttlMs })
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        map.delete(oldest)
      }
    },
    clear () { map.clear() },
    get size () { return map.size },
  }
}

export function createWebBridge ({
  modelHome,
  getGatewayTarget = null,
  readSecrets = null,
  fetchImpl = globalThis.fetch,
  guardUrl = guardOutboundUrl,
} = {}) {
  const configPath = modelHome ? join(modelHome, CONFIG_FILE) : ''
  const secretsPath = modelHome ? join(modelHome, 'secrets.json') : ''

  let config = normalizeWebBridgeConfig({})
  let loaded = false
  let disposed = false
  let cachedSecretsAk = {}
  let rtWebCtx = null
  let rtToolsCtx = null
  let webMounted = false
  let toolsMounted = false
  const webDisposers = []
  const toolDisposers = []
  const engineCooldowns = new Map()
  const modelCooldowns = new Map()
  const searchCache = createTtlCache(MAX_CACHE_ENTRIES)
  const fetchCache = createTtlCache(MAX_CACHE_ENTRIES)

  const stats = {
    searchCalls: 0,
    searchCacheHits: 0,
    searchFailovers: 0,
    fetchCalls: 0,
    fetchCacheHits: 0,
    jinaFallbacks: 0,
    summarizedPages: 0,
    summaryFallbacks: 0,
    summaryErrors: 0,
    rawCharsTotal: 0,
    summaryCharsTotal: 0,
    savedCharsTotal: 0,
    errors: 0,
    lastEngine: '',
    lastSummaryModel: '',
    lastError: '',
    lastAt: 0,
  }

  function disposeList (list) {
    while (list.length) {
      const d = list.pop()
      try {
        if (typeof d === 'function') d()
        else d?.dispose?.()
      } catch { /* ignore */ }
    }
  }

  async function refreshSecretsSnapshot () {
    try {
      if (typeof readSecrets === 'function') {
        const doc = await readSecrets()
        cachedSecretsAk = (doc && typeof doc.apikeys === 'object' && doc.apikeys) ? doc.apikeys : {}
        return cachedSecretsAk
      }
      if (!secretsPath) return cachedSecretsAk
      const doc = await readJsonSafe(secretsPath, {})
      cachedSecretsAk = (doc && typeof doc.apikeys === 'object' && doc.apikeys) ? doc.apikeys : {}
    } catch { /* ignore */ }
    return cachedSecretsAk
  }

  async function ensureLoaded () {
    if (!loaded && configPath) {
      loaded = true
      try {
        const doc = await readJsonSafe(configPath, null)
        if (doc && typeof doc === 'object') {
          config = normalizeWebBridgeConfig(doc)
        }
      } catch { /* ignore */ }
    }
    await refreshSecretsSnapshot()
    return config
  }

  async function saveConfig () {
    if (!configPath) return
    await writeJsonAtomic(configPath, config, { keepBak: false })
  }

  function findReusedKey (meta) {
    for (const rid of (meta?.reusableFrom || [])) {
      const reused = String(cachedSecretsAk?.[rid]?.key || '').trim()
      if (reused) return { source: `reused:${rid}`, key: reused }
    }
    return null
  }

  function resolveEngineCredential (id) {
    const meta = ENGINE_META.find((e) => e.id === id)
    if (!meta) return { configured: false, source: 'none', key: '', urls: [], keyHint: '' }
    if (id === 'searxng') {
      const urls = String(config.searxngUrl || '').split(/[\n,;]+/).map(sanitizeBaseUrl).filter(Boolean)
      return { configured: urls.length > 0, source: urls.length ? 'url' : 'none', key: '', urls, keyHint: urls.join(', ') }
    }
    if (id === 'whoogle') {
      const urls = String(config.whoogleUrl || '').split(/[\n,;]+/).map(sanitizeBaseUrl).filter(Boolean)
      return { configured: urls.length > 0, source: urls.length ? 'url' : 'none', key: '', urls, keyHint: urls.join(', ') }
    }
    if (id === 'librex') {
      const urls = String(config.librexUrl || '').split(/[\n,;]+/).map(sanitizeBaseUrl).filter(Boolean)
      return { configured: urls.length > 0, source: urls.length ? 'url' : 'none', key: '', urls, keyHint: urls.join(', ') }
    }
    if (id === 'fourget') {
      const urls = String(config.fourgetUrl || '').split(/[\n,;]+/).map(sanitizeBaseUrl).filter(Boolean)
      return { configured: urls.length > 0, source: urls.length ? 'url' : 'none', key: '', urls, keyHint: urls.join(', ') }
    }
    if (id === 'custom_mcp') {
      const url = sanitizeBaseUrl(config.customMcpUrl)
      const tok = String(config.apiKeys?.custom_mcp || '').trim()
      return { configured: Boolean(url), source: url ? 'mcp' : 'none', key: tok, urls: url ? [url] : [], keyHint: url ? `${url}${tok ? ` (${maskKey(tok)})` : ''}` : '' }
    }
    if (id === 'custom_mcp_2') {
      const url = sanitizeBaseUrl(config.customMcp2Url)
      const tok = String(config.apiKeys?.custom_mcp_2 || '').trim()
      return { configured: Boolean(url), source: url ? 'mcp' : 'none', key: tok, urls: url ? [url] : [], keyHint: url ? `${url}${tok ? ` (${maskKey(tok)})` : ''}` : '' }
    }
    if (id === 'custom_mcp_3') {
      const url = sanitizeBaseUrl(config.customMcp3Url)
      const tok = String(config.apiKeys?.custom_mcp_3 || '').trim()
      return { configured: Boolean(url), source: url ? 'mcp' : 'none', key: tok, urls: url ? [url] : [], keyHint: url ? `${url}${tok ? ` (${maskKey(tok)})` : ''}` : '' }
    }
    const own = String(config.apiKeys?.[id] || '').trim()
    if (own) return { configured: true, source: 'override', key: own, urls: [], keyHint: maskKey(own) }
    const reused = findReusedKey(meta)
    if (reused) return { configured: true, source: reused.source, key: reused.key, urls: [], keyHint: maskKey(reused.key) }
    if (meta.keyless) return { configured: true, source: 'keyless', key: '', urls: [], keyHint: '' }
    return { configured: false, source: 'none', key: '', urls: [], keyHint: '' }
  }

  function listConfiguredEngines () {
    const enabledSet = new Set(config.enabledEngines)
    const eligible = config.engineOrder.filter((id) => enabledSet.has(id) && resolveEngineCredential(id).configured)
    if (!config.preferApiKeys) return eligible
    const idxMap = new Map(eligible.map((id, i) => [id, i]))
    return [...eligible].sort((a, b) => {
      const ta = TIER_PRIORITY[ENGINE_META.find((e) => e.id === a)?.tier] ?? 9
      const tb = TIER_PRIORITY[ENGINE_META.find((e) => e.id === b)?.tier] ?? 9
      return ta - tb || (idxMap.get(a) - idxMap.get(b))
    })
  }

  function getCooldownList (map) {
    const now = Date.now()
    const out = []
    for (const [id, info] of map.entries()) {
      if (!info || info.until <= now) map.delete(id)
      else out.push({ id, remainingSec: Math.max(1, Math.ceil((info.until - now) / 1000)), reason: info.reason || '' })
    }
    return out
  }

  function markCooldown (map, id, reason) {
    const ms = LONG_COOLDOWN_RE.test(String(reason || '')) ? 180000 : 60000
    map.set(id, { until: Date.now() + ms, reason: String(reason || '').slice(0, 160) })
  }

  function safeConfigForClient () {
    const { apiKeys: _omit, ...rest } = config
    return rest
  }

  function getStatus () {
    const engines = config.engineOrder.map((id) => {
      const meta = ENGINE_META.find((e) => e.id === id)
      const cred = resolveEngineCredential(id)
      return {
        id,
        label: meta?.label || id,
        tier: meta?.tier || 'api-key',
        region: meta?.region || 'any',
        docsHint: meta?.docsHint || '',
        needsUrl: Boolean(meta?.needsUrl),
        needsMcp: Boolean(meta?.needsMcp),
        keyless: Boolean(meta?.keyless),
        enabled: config.enabledEngines.includes(id),
        configured: cred.configured,
        source: cred.source,
        keyHint: cred.keyHint,
      }
    })
    const readyCount = engines.filter((e) => e.enabled && e.configured).length
    const savedRatio = stats.rawCharsTotal > 0
      ? Math.max(0, Math.min(99, Math.round((stats.savedCharsTotal / stats.rawCharsTotal) * 100)))
      : 0
    return {
      config: safeConfigForClient(),
      engines,
      readyEngines: readyCount,
      webMounted,
      toolsMounted,
      stats: { ...stats, savedRatio },
      cache: { searchEntries: searchCache.size, fetchEntries: fetchCache.size },
      degradedEngines: getCooldownList(engineCooldowns),
      degradedModels: getCooldownList(modelCooldowns),
    }
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    const src = patch && typeof patch === 'object' ? patch : {}
    const nextKeys = { ...(config.apiKeys || {}) }
    if (Array.isArray(src.clearKeys)) {
      for (const id of src.clearKeys) {
        delete nextKeys[String(id || '').trim().toLowerCase()]
      }
    }
    if (src.apiKeys && typeof src.apiKeys === 'object' && !Array.isArray(src.apiKeys)) {
      for (const [k, v] of Object.entries(src.apiKeys)) {
        const id = String(k || '').trim().toLowerCase()
        if (!ENGINE_SET.has(id) || id === 'searxng' || id === 'whoogle' || id === 'librex' || id === 'fourget') continue
        const s = typeof v === 'string' ? v.trim().slice(0, 300) : ''
        if (s) nextKeys[id] = s
      }
    }
    const prevCfg = config
    const merged = { ...config, ...src, apiKeys: nextKeys }
    delete merged.clearKeys
    config = normalizeWebBridgeConfig(merged)
    const searchSigOf = (c) => JSON.stringify({
      searchMode: c.searchMode,
      parallelRrf: c.parallelRrf,
      preferApiKeys: c.preferApiKeys,
      engineOrder: c.engineOrder,
      enabledEngines: c.enabledEngines,
      apiKeys: c.apiKeys,
      searxngUrl: c.searxngUrl,
      whoogleUrl: c.whoogleUrl,
      librexUrl: c.librexUrl,
      fourgetUrl: c.fourgetUrl,
      customMcpUrl: c.customMcpUrl,
      customMcpTool: c.customMcpTool,
      customMcp2Url: c.customMcp2Url,
      customMcp2Tool: c.customMcp2Tool,
      customMcp3Url: c.customMcp3Url,
      customMcp3Tool: c.customMcp3Tool,
      allowPrivateSearxng: c.allowPrivateSearxng,
      allowPrivateMcp: c.allowPrivateMcp,
    })
    const fetchSigOf = (c) => JSON.stringify({
      summaryMode: c.summaryMode,
      summaryPrimaryModel: c.summaryPrimaryModel,
      summaryFallbackModel: c.summaryFallbackModel,
      summaryThresholdChars: c.summaryThresholdChars,
      extractivePrecompress: c.extractivePrecompress,
      precompressMaxChars: c.precompressMaxChars,
      maxRawChars: c.maxRawChars,
      preferLlmsTxt: c.preferLlmsTxt,
      useJinaFallback: c.useJinaFallback,
    })
    if (searchSigOf(prevCfg) !== searchSigOf(config) || Array.isArray(src.clearKeys)) {
      searchCache.clear()
      engineCooldowns.clear()
    }
    if (fetchSigOf(prevCfg) !== fetchSigOf(config)) {
      fetchCache.clear()
      modelCooldowns.clear()
    }
    await saveConfig()
    syncRuntime()
    return getStatus()
  }

  async function clearCache () {
    searchCache.clear()
    fetchCache.clear()
    engineCooldowns.clear()
    modelCooldowns.clear()
    return getStatus()
  }

  async function guardedFetchText (rawUrl, { method = 'GET', headers = {}, body = undefined, timeoutMs = 15000, allowPrivate = false, maxBytes = MAX_HTML_BYTES, acceptTextOnly = false, signal } = {}) {
    let cur = String(rawUrl || '').trim()
    let origin0 = ''
    const reqHeaders = { ...(headers || {}) }
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const check = await guardUrl(cur, { allowPrivate })
      if (!check.ok) {
        const err = new Error(check.message || `已拦截不安全地址：${cur}`)
        err.noFallback = true
        throw err
      }
      if (hop === 0) origin0 = check.url.origin
      else if (check.url.origin !== origin0) {
        for (const k of Object.keys(reqHeaders)) {
          if (/^(authorization|x-api-key|x-subscription-token|cookie)$/i.test(k)) delete reqHeaders[k]
        }
      }
      const { signal: sig, cleanup } = combineSignal(signal, timeoutMs)
      try {
        const resp = await fetchImpl(check.url.toString(), {
          method: hop === 0 ? method : 'GET',
          headers: reqHeaders,
          body: hop === 0 ? body : undefined,
          redirect: 'manual',
          signal: sig,
        })
        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers?.get?.('location')
          if (!loc) throw new Error(`HTTP ${resp.status} 重定向缺少 Location 头`)
          cur = new URL(loc, check.url).toString()
          try { await resp.body?.cancel?.() } catch { /* ignore */ }
          continue
        }
        const ctype = String(resp.headers?.get?.('content-type') || '').toLowerCase()
        if (acceptTextOnly && resp.ok && ctype && !/text\/|application\/(?:xhtml\+xml|json|xml|atom\+xml)/.test(ctype)) {
          try { await resp.body?.cancel?.() } catch { /* ignore */ }
          const err = new Error(`不支持的响应类型：${ctype.split(';')[0]}`)
          err.noFallback = true
          throw err
        }
        const text = await readStreamWithLimit(resp, maxBytes)
        return { ok: resp.ok, status: resp.status, contentType: ctype, text, url: check.url.toString() }
      } finally {
        cleanup()
      }
    }
    throw new Error(`重定向次数超过上限（${MAX_REDIRECTS}）`)
  }

  async function runSingleEngine (id, query, maxResults, signal) {
    const cred = resolveEngineCredential(id)
    if (!cred.configured) throw new Error(`引擎 ${id} 未配置凭据`)
    const timeoutMs = config.searchTimeoutMs || 10000
    let res

    /* ── 第 1 层：免 Key 网页 HTML ── */
    if (id === 'bing' || id === 'bing_global') {
      const host = id === 'bing_global' ? 'https://www.bing.com/search' : 'https://cn.bing.com/search'
      const lang = id === 'bing_global' ? 'en-US,en;q=0.9' : 'zh-CN,zh;q=0.9,en;q=0.8'
      res = await guardedFetchText(`${host}?q=${encodeURIComponent(query)}&count=${maxResults}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': lang },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseBingHtml(res.text, maxResults)
      if (!list.length) throw new Error(`${id === 'bing_global' ? 'Bing 国际' : 'Bing'} 未解析出结果（可能受限流或页面改版影响）`)
      return list
    }
    if (id === 'mojeek') {
      res = await guardedFetchText(`https://www.mojeek.com/search?q=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseMojeekHtml(res.text, maxResults)
      if (!list.length) throw new Error('Mojeek 未解析出结果')
      return list
    }
    if (id === 'brave_web') {
      res = await guardedFetchText(`https://search.brave.com/search?q=${encodeURIComponent(query)}&source=web`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.7' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseBraveWebHtml(res.text, maxResults)
      if (!list.length) throw new Error('Brave 网页未解析出结果')
      return list
    }
    if (id === 'marginalia') {
      res = await guardedFetchText(`https://search.marginalia.nu/search?query=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseMarginaliaHtml(res.text, maxResults)
      if (!list.length) throw new Error('Marginalia 未解析出结果')
      return list
    }
    if (id === 'yandex') {
      res = await guardedFetchText(`https://yandex.com/search/?text=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseYandexHtml(res.text, maxResults)
      if (!list.length) throw new Error('Yandex 未解析出结果')
      return list
    }
    if (id === 'shenma') {
      res = await guardedFetchText(`https://m.sm.cn/s?q=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1', Accept: 'text/html', 'Accept-Language': 'zh-CN,zh;q=0.9' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseShenmaHtml(res.text, maxResults)
      if (!list.length) throw new Error('神马搜索未解析出结果')
      return list
    }
    if (id === 'wiby') {
      res = await guardedFetchText(`https://wiby.me/?q=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseWibyHtml(res.text, maxResults)
      if (!list.length) throw new Error('Wiby 未解析出结果')
      return list
    }
    if (id === 'yahoo' || id === 'yahoo_jp') {
      const host = id === 'yahoo_jp' ? 'https://search.yahoo.co.jp' : 'https://search.yahoo.com'
      const lang = id === 'yahoo_jp' ? 'ja-JP,ja;q=0.9,en;q=0.7' : 'en-US,en;q=0.9,zh-CN;q=0.7'
      res = await guardedFetchText(`${host}/search?p=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html', 'Accept-Language': lang },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseYahooHtml(res.text, maxResults, host)
      if (!list.length) throw new Error(`${id === 'yahoo_jp' ? 'Yahoo! JAPAN' : 'Yahoo'} 未解析出结果`)
      return list
    }
    if (id === 'ecosia') {
      res = await guardedFetchText(`https://www.ecosia.org/search?q=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html', 'Accept-Language': 'en-US,en;q=0.9' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseEcosiaHtml(res.text, maxResults)
      if (!list.length) throw new Error('Ecosia 未解析出结果')
      return list
    }
    if (id === 'toutiao') {
      res = await guardedFetchText(`https://so.toutiao.com/search?dvpf=pc&keyword=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html', 'Accept-Language': 'zh-CN,zh;q=0.9' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseToutiaoHtml(res.text, maxResults)
      if (!list.length) throw new Error('头条搜索未解析出结果')
      return list
    }
    if (id === 'qwant') {
      res = await guardedFetchText(`https://api.qwant.com/v3/search/web?q=${encodeURIComponent(query)}&count=${maxResults}&locale=en_US&t=web`, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': BROWSER_UA },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      if (data?.status === 'error') throw new Error(`Qwant 限流或需要验证：${data?.data?.error_code || 'error'}`)
      const items = data?.data?.result?.items?.mainline
        ? data.data.result.items.mainline.filter((m) => m?.type === 'web').flatMap((m) => Array.isArray(m.items) ? m.items : [])
        : []
      const list = normalizeAnyResultList(items.map((x) => ({ url: x?.url, title: stripTagsToText(x?.title || ''), snippet: stripTagsToText(x?.desc || '') })), maxResults)
      if (!list.length) throw new Error('Qwant 未返回结果')
      return list
    }
    if (id === 'so360') {
      res = await guardedFetchText(`https://www.so.com/s?q=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html', 'Accept-Language': 'zh-CN,zh;q=0.9' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseSo360Html(res.text, maxResults)
      if (!list.length) throw new Error('360 搜索未解析出结果')
      return list
    }
    if (id === 'duckduckgo') {
      res = await guardedFetchText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      let list = parseDuckDuckGoHtml(res.text, maxResults)
      if (!list.length) {
        const lite = await guardedFetchText(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, {
          method: 'GET',
          headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
          timeoutMs,
          signal,
        })
        if (lite.ok) list = parseDuckDuckGoLiteHtml(lite.text, maxResults)
      }
      if (!list.length) throw new Error('DuckDuckGo 未解析出结果（可能受限流或地区网络限制）')
      return list
    }
    if (id === 'sogou') {
      res = await guardedFetchText(`https://www.sogou.com/web?query=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html', 'Accept-Language': 'zh-CN,zh;q=0.9' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseSogouHtml(res.text, maxResults)
      if (!list.length) throw new Error('搜狗未解析出结果')
      return list
    }
    if (id === 'baidu') {
      res = await guardedFetchText(`https://www.baidu.com/s?wd=${encodeURIComponent(query)}&rn=${maxResults}`, {
        method: 'GET',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html', 'Accept-Language': 'zh-CN,zh;q=0.9' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = parseBaiduHtml(res.text, maxResults)
      if (!list.length) throw new Error('百度未解析出结果')
      return list
    }

    /* ── 第 2 层：官方免 Key 开放 API ── */
    if (id === 'wikipedia' || id === 'wiktionary') {
      const domain = id === 'wiktionary' ? 'wiktionary.org' : 'wikipedia.org'
      const hasCjk = /[\u4e00-\u9fff]/.test(query)
      const langs = hasCjk ? ['zh', 'en'] : ['en']
      for (const lang of langs) {
        const u = `https://${lang}.${domain}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${maxResults}&format=json&utf8=1`
        res = await guardedFetchText(u, {
          method: 'GET',
          headers: { Accept: 'application/json', 'User-Agent': 'dsh-model-providers-web/1.0' },
          timeoutMs,
          signal,
        })
        if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
        const data = JSON.parse(res.text)
        const list = Array.isArray(data?.query?.search) ? data.query.search : []
        if (list.length) {
          return list.map((x) => ({
            url: `https://${lang}.${domain}/wiki/${encodeURIComponent(String(x.title || '').replace(/ /g, '_'))}`,
            title: String(x.title || '').trim(),
            snippet: stripTagsToText(x.snippet || ''),
            publishedAt: String(x.timestamp || '').slice(0, 10),
          }))
        }
      }
      return []
    }
    if (id === 'github') {
      const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-model-providers-web/1.0' }
      if (cred.key) headers.Authorization = `Bearer ${cred.key}`
      res = await guardedFetchText(`https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${maxResults}`, {
        method: 'GET',
        headers,
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.items) ? data.items : []
      return list.map((x) => ({
        url: String(x?.html_url || '').trim(),
        title: `${x?.full_name || ''}${x?.stargazers_count != null ? ` (★${x.stargazers_count})` : ''}`.trim(),
        snippet: [x?.description || '', x?.language ? `[${x.language}]` : ''].filter(Boolean).join(' '),
        publishedAt: String(x?.updated_at || '').slice(0, 10),
      })).filter((x) => x.url)
    }
    if (id === 'stackoverflow' || id === 'askubuntu' || id === 'mathoverflow') {
      const site = id
      const u = `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&site=${site}&q=${encodeURIComponent(query)}&pagesize=${maxResults}`
      res = await guardedFetchText(u, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': 'dsh-model-providers-web/1.0' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.items) ? data.items : []
      return list.map((x) => ({
        url: String(x?.link || '').trim(),
        title: decodeHtmlEntities(String(x?.title || '').trim()),
        snippet: `得分 ${x?.score ?? 0} · 回答 ${x?.answer_count ?? 0}${x?.is_answered ? '（已解答）' : ''}${Array.isArray(x?.tags) && x.tags.length ? ` · 标签: ${x.tags.join(', ')}` : ''}`,
        publishedAt: x?.creation_date ? new Date(x.creation_date * 1000).toISOString().slice(0, 10) : '',
      })).filter((x) => x.url)
    }
    if (id === 'hn') {
      const u = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&hitsPerPage=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.hits) ? data.hits : []
      return list.map((x) => ({
        url: String(x?.url || (x?.objectID ? `https://news.ycombinator.com/item?id=${x.objectID}` : '')).trim(),
        title: String(x?.title || x?.story_title || '').trim(),
        snippet: `${x?.points ?? 0} pts · ${x?.num_comments ?? 0} comments${x?.author ? ` · by ${x.author}` : ''}`,
        publishedAt: String(x?.created_at || '').slice(0, 10),
      })).filter((x) => x.url && x.title)
    }
    if (id === 'npm') {
      const u = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.objects) ? data.objects : []
      return list.map((x) => {
        const pkg = x?.package || {}
        return {
          url: String(pkg?.links?.npm || pkg?.links?.homepage || (pkg?.name ? `https://www.npmjs.com/package/${pkg.name}` : '')).trim(),
          title: `${pkg?.name || ''}${pkg?.version ? `@${pkg.version}` : ''}`.trim(),
          snippet: String(pkg?.description || '').trim(),
          publishedAt: String(pkg?.date || '').slice(0, 10),
        }
      }).filter((x) => x.url && x.title)
    }
    if (id === 'arxiv') {
      const u = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&max_results=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/atom+xml,application/xml,text/xml' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      return parseArxivAtom(res.text, maxResults)
    }
    if (id === 'mdn') {
      const hasCjk = /[\u4e00-\u9fff]/.test(query)
      const locales = hasCjk ? ['zh-CN', 'en-US'] : ['en-US']
      for (const locale of locales) {
        const u = `https://developer.mozilla.org/api/v1/search?q=${encodeURIComponent(query)}&locale=${locale}&size=${maxResults}`
        res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
        if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
        const data = JSON.parse(res.text)
        const list = Array.isArray(data?.documents) ? data.documents : []
        if (list.length) {
          return list.slice(0, maxResults).map((x) => ({
            url: resolveSafeLink(x?.mdn_url, 'https://developer.mozilla.org'),
            title: String(x?.title || '').trim(),
            snippet: stripTagsToText(x?.summary || ''),
            publishedAt: '',
          })).filter((x) => x.url && x.title)
        }
      }
      return []
    }
    if (id === 'wikidata') {
      const hasCjk = /[\u4e00-\u9fff]/.test(query)
      const langs = hasCjk ? ['zh', 'en'] : ['en']
      for (const lang of langs) {
        const u = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(query)}&language=${lang}&limit=${maxResults}&format=json`
        res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'dsh-model-providers-web/1.0' }, timeoutMs, signal })
        if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
        const data = JSON.parse(res.text)
        const list = Array.isArray(data?.search) ? data.search : []
        if (list.length) {
          return list.map((x) => ({
            url: resolveSafeLink(x?.concepturi || (x?.id ? `https://www.wikidata.org/wiki/${x.id}` : '')),
            title: String(x?.label || x?.id || '').trim(),
            snippet: String(x?.description || '').trim(),
            publishedAt: '',
          })).filter((x) => x.url && x.title)
        }
      }
      return []
    }
    if (id === 'crates') {
      const u = `https://crates.io/api/v1/crates?q=${encodeURIComponent(query)}&per_page=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'dsh-model-providers-web/1.0' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.crates) ? data.crates : []
      return list.map((x) => ({
        url: x?.id ? `https://crates.io/crates/${encodeURIComponent(x.id)}` : '',
        title: `${x?.name || x?.id || ''}${x?.max_version ? ` v${x.max_version}` : ''}`.trim(),
        snippet: `${String(x?.description || '').trim()}${x?.downloads != null ? ` (${x.downloads} downloads)` : ''}`.trim(),
        publishedAt: String(x?.updated_at || '').slice(0, 10),
      })).filter((x) => x.url && x.title)
    }
    if (id === 'dockerhub') {
      const u = `https://hub.docker.com/v2/search/repositories/?query=${encodeURIComponent(query)}&page_size=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.results) ? data.results : []
      return list.map((x) => {
        const repo = String(x?.repo_name || '').trim()
        const url = repo ? (repo.includes('/') ? `https://hub.docker.com/r/${repo}` : `https://hub.docker.com/_/${repo}`) : ''
        return {
          url,
          title: `${repo}${x?.star_count != null ? ` (★${x.star_count})` : ''}`.trim(),
          snippet: [x?.short_description || '', x?.is_official ? '[Official]' : ''].filter(Boolean).join(' '),
          publishedAt: '',
        }
      }).filter((x) => x.url && x.title)
    }
    if (id === 'openalex') {
      const u = `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per-page=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'dsh-model-providers-web/1.0' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.results) ? data.results : []
      return list.map((x) => ({
        url: resolveSafeLink(x?.primary_location?.landing_page_url || x?.doi || x?.id || ''),
        title: String(x?.display_name || x?.title || '').trim(),
        snippet: rebuildOpenAlexAbstract(x?.abstract_inverted_index) || `${x?.cited_by_count ?? 0} citations`,
        publishedAt: String(x?.publication_date || (x?.publication_year ? `${x.publication_year}` : '')).slice(0, 10),
      })).filter((x) => x.url && x.title)
    }
    if (id === 'crossref') {
      const u = `https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'dsh-model-providers-web/1.0' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.message?.items) ? data.message.items : []
      return list.map((x) => ({
        url: resolveSafeLink(x?.URL || (x?.DOI ? `https://doi.org/${x.DOI}` : '')),
        title: stripTagsToText(Array.isArray(x?.title) ? x.title[0] : (x?.title || '')),
        snippet: [Array.isArray(x?.['container-title']) ? x['container-title'][0] : '', x?.['is-referenced-by-count'] != null ? `Cited: ${x['is-referenced-by-count']}` : ''].filter(Boolean).join(' · '),
        publishedAt: x?.published?.['date-parts']?.[0] ? x.published['date-parts'][0].map((n) => String(n).padStart(2, '0')).join('-').slice(0, 10) : '',
      })).filter((x) => x.url && x.title)
    }
    if (id === 'gitee') {
      const u = `https://gitee.com/api/v5/search/repositories?q=${encodeURIComponent(query)}&per_page=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'dsh-model-providers-web/1.0' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: resolveSafeLink(x?.html_url || ''),
        title: `${x?.full_name || x?.name || ''}${x?.stargazers_count != null ? ` (★${x.stargazers_count})` : ''}`.trim(),
        snippet: String(x?.description || '').trim(),
        publishedAt: String(x?.updated_at || '').slice(0, 10),
      })).filter((x) => x.url && x.title)
    }
    if (id === 'bilibili') {
      const u = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(query)}&page_size=${maxResults}`
      res = await guardedFetchText(u, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': BROWSER_UA, Referer: 'https://www.bilibili.com/' },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      if (data?.code && data.code !== 0) throw new Error(`B站搜索返回 ${data.code}: ${data.message || '可能触发限流'}`)
      const list = Array.isArray(data?.data?.result) ? data.data.result : []
      return list.slice(0, maxResults).map((x) => {
        const bvid = String(x?.bvid || '').trim()
        const url = resolveSafeLink(x?.arcurl || (bvid ? `https://www.bilibili.com/video/${bvid}` : ''))
        const title = stripTagsToText(String(x?.title || '').replace(/<\/?em[^>]*>/gi, ''))
        const pub = Number(x?.pubdate) ? new Date(Number(x.pubdate) * 1000).toISOString().slice(0, 10) : ''
        const meta = [x?.author ? `UP: ${x.author}` : '', x?.play != null ? `播放 ${x.play}` : '', x?.duration || ''].filter(Boolean).join(' · ')
        return { url, title, snippet: [meta, stripTagsToText(x?.description || '').slice(0, 200)].filter(Boolean).join(' — '), publishedAt: pub }
      }).filter((x) => x.url && x.title)
    }
    if (id === 'huggingface') {
      const u = `https://huggingface.co/api/models?search=${encodeURIComponent(query)}&limit=${maxResults}&sort=downloads&direction=-1`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'dsh-model-providers-web/1.0' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: x?.id ? `https://huggingface.co/${String(x.id).replace(/^\/+/, '')}` : '',
        title: `${x?.id || ''}${x?.downloads != null ? ` (${x.downloads}↓)` : ''}`.trim(),
        snippet: [x?.pipeline_tag || '', x?.likes != null ? `♥${x.likes}` : ''].filter(Boolean).join(' · '),
        publishedAt: String(x?.lastModified || '').slice(0, 10),
      })).filter((x) => x.url && x.title)
    }
    if (id === 'semanticscholar') {
      const u = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(query)}&limit=${maxResults}&fields=title,url,abstract,year,citationCount,authors`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'dsh-model-providers-web/1.0' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.data) ? data.data : []
      return list.slice(0, maxResults).map((x) => {
        const authors = Array.isArray(x?.authors) ? x.authors.slice(0, 3).map((a) => a?.name).filter(Boolean).join(', ') : ''
        const meta = [authors, x?.citationCount != null ? `Cited: ${x.citationCount}` : ''].filter(Boolean).join(' · ')
        return {
          url: resolveSafeLink(x?.url || (x?.paperId ? `https://www.semanticscholar.org/paper/${x.paperId}` : '')),
          title: String(x?.title || '').trim(),
          snippet: [meta, String(x?.abstract || '').trim().slice(0, 280)].filter(Boolean).join(' — '),
          publishedAt: x?.year ? String(x.year) : '',
        }
      }).filter((x) => x.url && x.title)
    }
    if (id === 'pubmed') {
      const sUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(query)}&retmode=json&retmax=${maxResults}`
      res = await guardedFetchText(sUrl, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const ids = Array.isArray(JSON.parse(res.text)?.esearchresult?.idlist) ? JSON.parse(res.text).esearchresult.idlist : []
      if (!ids.length) return []
      const sumUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${encodeURIComponent(ids.join(','))}&retmode=json`
      const sumRes = await guardedFetchText(sumUrl, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!sumRes.ok) throw new Error(extractUpstreamError(sumRes.status, sumRes.text))
      const sumData = JSON.parse(sumRes.text)?.result || {}
      return ids.map((pid) => {
        const x = sumData[pid]
        if (!x || typeof x !== 'object') return null
        const authors = Array.isArray(x.authors) ? x.authors.slice(0, 3).map((a) => a?.name).filter(Boolean).join(', ') : ''
        return {
          url: `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(pid)}/`,
          title: stripTagsToText(x.title || ''),
          snippet: [x.fulljournalname || x.source || '', authors].filter(Boolean).join(' · '),
          publishedAt: String(x.pubdate || '').slice(0, 10),
        }
      }).filter((x) => x && x.url && x.title)
    }
    if (id === 'dblp') {
      const u = `https://dblp.org/search/publ/api?q=${encodeURIComponent(query)}&format=json&h=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const hits = JSON.parse(res.text)?.result?.hits?.hit
      const list = Array.isArray(hits) ? hits : []
      return list.slice(0, maxResults).map((h) => {
        const info = h?.info || {}
        const rawAuth = info.authors?.author
        const authList = Array.isArray(rawAuth) ? rawAuth.map((a) => a?.text || a) : (rawAuth ? [rawAuth.text || rawAuth] : [])
        return {
          url: resolveSafeLink(info.ee || info.url || ''),
          title: stripTagsToText(info.title || ''),
          snippet: [authList.slice(0, 3).join(', '), info.venue || ''].filter(Boolean).join(' · '),
          publishedAt: info.year ? String(info.year) : '',
        }
      }).filter((x) => x.url && x.title)
    }
    if (id === 'maven') {
      const u = `https://search.maven.org/solrsearch/select?q=${encodeURIComponent(query)}&rows=${maxResults}&wt=json`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)?.response?.docs
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: (x?.g && x?.a) ? `https://central.sonatype.com/artifact/${encodeURIComponent(x.g)}/${encodeURIComponent(x.a)}` : '',
        title: `${x?.g || ''}:${x?.a || ''}${x?.latestVersion ? ` (${x.latestVersion})` : ''}`.trim(),
        snippet: [x?.p ? `packaging: ${x.p}` : '', x?.versionCount != null ? `${x.versionCount} versions` : ''].filter(Boolean).join(' · '),
        publishedAt: Number(x?.timestamp) ? new Date(Number(x.timestamp)).toISOString().slice(0, 10) : '',
      })).filter((x) => x.url && x.title)
    }
    if (id === 'packagist') {
      const u = `https://packagist.org/search.json?q=${encodeURIComponent(query)}&per_page=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)?.results
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: resolveSafeLink(x?.url || ''),
        title: `${x?.name || ''}${x?.favers != null ? ` (★${x.favers})` : ''}`.trim(),
        snippet: [String(x?.description || '').trim(), x?.downloads != null ? `${x.downloads} downloads` : ''].filter(Boolean).join(' · '),
        publishedAt: '',
      })).filter((x) => x.url && x.title)
    }
    if (id === 'bilibili_article') {
      const u = `https://api.bilibili.com/x/web-interface/search/type?search_type=article&keyword=${encodeURIComponent(query)}&page_size=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': BROWSER_UA, Referer: 'https://www.bilibili.com/' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      if (data?.code && data.code !== 0) throw new Error(`B站专栏搜索返回 ${data.code}: ${data.message || '可能触发限流'}`)
      const list = Array.isArray(data?.data?.result) ? data.data.result : []
      return list.slice(0, maxResults).map((x) => ({
        url: x?.id ? `https://www.bilibili.com/read/cv${encodeURIComponent(String(x.id))}` : '',
        title: stripTagsToText(String(x?.title || '').replace(/<\/?em[^>]*>/gi, '')),
        snippet: [x?.category_name || '', x?.view != null ? `阅读 ${x.view}` : '', stripTagsToText(x?.desc || '').slice(0, 180)].filter(Boolean).join(' · '),
        publishedAt: Number(x?.pub_time) ? new Date(Number(x.pub_time) * 1000).toISOString().slice(0, 10) : '',
      })).filter((x) => x.url && x.title)
    }
    if (id === 'openlibrary') {
      const u = `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'dsh-model-providers-web/1.0' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const docs = JSON.parse(res.text)?.docs
      return (Array.isArray(docs) ? docs : []).slice(0, maxResults).map((x) => ({
        url: x?.key ? `https://openlibrary.org${x.key}` : '',
        title: String(x?.title || '').trim(),
        snippet: [Array.isArray(x?.author_name) ? x.author_name.slice(0, 3).join(', ') : '', x?.edition_count ? `${x.edition_count} editions` : '', Array.isArray(x?.isbn) && x.isbn[0] ? `ISBN: ${x.isbn[0]}` : ''].filter(Boolean).join(' · '),
        publishedAt: x?.first_publish_year ? String(x.first_publish_year) : '',
      })).filter((x) => x.url && x.title)
    }
    if (id === 'europepmc') {
      const u = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(query)}&format=json&pageSize=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)?.resultList?.result
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: x?.doi ? `https://doi.org/${encodeURIComponent(x.doi)}` : (x?.id ? `https://europepmc.org/article/${encodeURIComponent(x.source || 'MED')}/${encodeURIComponent(x.id)}` : ''),
        title: stripTagsToText(x?.title || ''),
        snippet: [x?.authorString || '', x?.journalTitle || '', x?.citedByCount != null ? `Cited: ${x.citedByCount}` : ''].filter(Boolean).join(' · ').slice(0, 320),
        publishedAt: String(x?.firstPublicationDate || x?.pubYear || '').slice(0, 10),
      })).filter((x) => x.url && x.title)
    }
    if (id === 'doaj') {
      const u = `https://doaj.org/api/search/articles/${encodeURIComponent(query)}?pageSize=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)?.results
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => {
        const b = x?.bibjson || {}
        const link = Array.isArray(b.link) ? (b.link.find((l) => l?.url)?.url || '') : ''
        const authors = Array.isArray(b.author) ? b.author.slice(0, 3).map((a) => a?.name).filter(Boolean).join(', ') : ''
        return {
          url: resolveSafeLink(link || (x?.id ? `https://doaj.org/article/${x.id}` : '')),
          title: stripTagsToText(b.title || ''),
          snippet: [authors, b.journal?.title || '', stripTagsToText(b.abstract || '').slice(0, 220)].filter(Boolean).join(' · '),
          publishedAt: String(b.year || ''),
        }
      }).filter((x) => x.url && x.title)
    }
    if (id === 'internet_archive') {
      const u = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(query)}&output=json&rows=${maxResults}&fl[]=identifier&fl[]=title&fl[]=description&fl[]=creator&fl[]=year`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)?.response?.docs
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: x?.identifier ? `https://archive.org/details/${encodeURIComponent(x.identifier)}` : '',
        title: String(x?.title || x?.identifier || '').trim(),
        snippet: [Array.isArray(x?.creator) ? x.creator.join(', ') : (x?.creator || ''), stripTagsToText(Array.isArray(x?.description) ? x.description[0] : (x?.description || '')).slice(0, 220)].filter(Boolean).join(' · '),
        publishedAt: x?.year ? String(x.year) : '',
      })).filter((x) => x.url && x.title)
    }
    if (id === 'nuget') {
      const u = `https://azuresearch-usnc.nodes.nuget.org/query?q=${encodeURIComponent(query)}&take=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)?.data
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: x?.id ? `https://www.nuget.org/packages/${encodeURIComponent(x.id)}` : '',
        title: `${x?.id || ''}${x?.version ? ` v${x.version}` : ''}`.trim(),
        snippet: [String(x?.description || '').trim(), x?.totalDownloads != null ? `${x.totalDownloads} downloads` : ''].filter(Boolean).join(' · '),
        publishedAt: '',
      })).filter((x) => x.url && x.title)
    }
    if (id === 'rubygems') {
      const u = `https://rubygems.org/api/v1/search.json?query=${encodeURIComponent(query)}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: resolveSafeLink(x?.project_uri || (x?.name ? `https://rubygems.org/gems/${encodeURIComponent(x.name)}` : '')),
        title: `${x?.name || ''}${x?.version ? ` v${x.version}` : ''}`.trim(),
        snippet: [String(x?.info || '').trim(), x?.downloads != null ? `${x.downloads} downloads` : ''].filter(Boolean).join(' · '),
        publishedAt: '',
      })).filter((x) => x.url && x.title)
    }
    if (id === 'pub_dev') {
      const u = `https://pub.dev/api/search?q=${encodeURIComponent(query)}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)?.packages
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: x?.package ? `https://pub.dev/packages/${encodeURIComponent(x.package)}` : '',
        title: String(x?.package || '').trim(),
        snippet: 'Dart / Flutter package on pub.dev',
        publishedAt: '',
      })).filter((x) => x.url && x.title)
    }
    if (id === 'hex') {
      const u = `https://hex.pm/api/packages?search=${encodeURIComponent(query)}&sort=downloads`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json', 'User-Agent': 'dsh-model-providers-web/1.0' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: resolveSafeLink(x?.html_url || (x?.name ? `https://hex.pm/packages/${encodeURIComponent(x.name)}` : '')),
        title: `${x?.name || ''}${x?.latest_version ? ` v${x.latest_version}` : ''}`.trim(),
        snippet: String(x?.meta?.description || '').trim(),
        publishedAt: String(x?.updated_at || '').slice(0, 10),
      })).filter((x) => x.url && x.title)
    }
    if (id === 'pypi') {
      const pkg = String(query || '').trim().split(/\s+/)[0]
      if (!/^[a-z0-9][a-z0-9._-]{0,120}$/i.test(pkg)) throw new Error('PyPI 官方 API 仅支持按包名精确查询（例如 requests、numpy）')
      const u = `https://pypi.org/pypi/${encodeURIComponent(pkg)}/json`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const info = JSON.parse(res.text)?.info || {}
      return [{
        url: resolveSafeLink(info.package_url || `https://pypi.org/project/${encodeURIComponent(pkg)}/`),
        title: `${info.name || pkg}${info.version ? ` v${info.version}` : ''}`,
        snippet: [String(info.summary || '').trim(), info.license ? `license: ${info.license}` : ''].filter(Boolean).join(' · '),
        publishedAt: '',
      }]
    }
    if (id === 'gitlab') {
      const u = `https://gitlab.com/api/v4/projects?search=${encodeURIComponent(query)}&per_page=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: resolveSafeLink(x?.web_url || ''),
        title: `${x?.path_with_namespace || x?.name || ''}${x?.star_count != null ? ` (★${x.star_count})` : ''}`.trim(),
        snippet: String(x?.description || '').trim(),
        publishedAt: String(x?.last_activity_at || '').slice(0, 10),
      })).filter((x) => x.url && x.title)
    }
    if (id === 'codeberg') {
      const u = `https://codeberg.org/api/v1/repos/search?q=${encodeURIComponent(query)}&limit=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)?.data
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: resolveSafeLink(x?.html_url || ''),
        title: `${x?.full_name || x?.name || ''}${x?.stars_count != null ? ` (★${x.stars_count})` : ''}`.trim(),
        snippet: String(x?.description || '').trim(),
        publishedAt: String(x?.updated_at || '').slice(0, 10),
      })).filter((x) => x.url && x.title)
    }
    if (id === 'hf_datasets') {
      const u = `https://huggingface.co/api/datasets?search=${encodeURIComponent(query)}&limit=${maxResults}&sort=downloads&direction=-1`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: x?.id ? `https://huggingface.co/datasets/${String(x.id).replace(/^\/+/, '')}` : '',
        title: `${x?.id || ''}${x?.downloads != null ? ` (${x.downloads}↓)` : ''}`.trim(),
        snippet: [String(x?.description || '').trim().slice(0, 200), x?.likes != null ? `♥${x.likes}` : ''].filter(Boolean).join(' · '),
        publishedAt: String(x?.lastModified || '').slice(0, 10),
      })).filter((x) => x.url && x.title)
    }
    if (id === 'devto') {
      const tag = encodeURIComponent(String(query || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ''))
      const u = `https://dev.to/api/articles?tag=${tag}&per_page=${maxResults}`
      res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, signal })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const list = JSON.parse(res.text)
      return (Array.isArray(list) ? list : []).slice(0, maxResults).map((x) => ({
        url: resolveSafeLink(x?.url || ''),
        title: String(x?.title || '').trim(),
        snippet: [x?.user?.name ? `by ${x.user.name}` : '', String(x?.description || '').trim()].filter(Boolean).join(' · '),
        publishedAt: String(x?.published_at || '').slice(0, 10),
      })).filter((x) => x.url && x.title)
    }

    /* ── 第 3 层：元搜索 / 免费公开 MCP ── */
    if (id === 'exa_mcp') {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
      if (cred.key) headers['x-api-key'] = cred.key
      res = await guardedFetchText('https://mcp.exa.ai/mcp?tools=web_search_exa', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'web_search_exa', arguments: { query, numResults: maxResults } },
        }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      return parseMcpToolPayload(res.text, res.contentType, maxResults)
    }
    if (id === 'custom_mcp' || id === 'custom_mcp_2' || id === 'custom_mcp_3') {
      const url = cred.urls[0]
      const toolName = id === 'custom_mcp_3'
        ? (config.customMcp3Tool || 'search')
        : (id === 'custom_mcp_2' ? (config.customMcp2Tool || 'search') : (config.customMcpTool || 'search'))
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
      if (cred.key) headers.Authorization = `Bearer ${cred.key}`
      res = await guardedFetchText(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: toolName, arguments: { query, max_results: maxResults, count: maxResults } },
        }),
        timeoutMs,
        allowPrivate: config.allowPrivateMcp === true,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      return parseMcpToolPayload(res.text, res.contentType, maxResults)
    }
    if (id === 'jina_search') {
      const headers = { Accept: 'application/json' }
      if (cred.key) headers.Authorization = `Bearer ${cred.key}`
      res = await guardedFetchText(`https://s.jina.ai/?q=${encodeURIComponent(query)}`, {
        method: 'GET',
        headers,
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.results) ? data.results : [])
      return normalizeAnyResultList(list.map((x) => ({ url: x?.url, title: x?.title, snippet: x?.description || x?.content, publishedAt: x?.publishedTime })), maxResults)
    }
    if (id === 'librex') {
      let lastErr = ''
      for (const baseUrl of cred.urls) {
        try {
          const u = `${baseUrl}/api.php?q=${encodeURIComponent(query)}&p=0&t=0`
          res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, allowPrivate: config.allowPrivateSearxng === true, signal })
          if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
          const data = JSON.parse(res.text)
          const list = Array.isArray(data) ? data : (Array.isArray(data?.results) ? data.results : [])
          return list.slice(0, maxResults).map((x) => ({
            url: String(x?.url || '').trim(),
            title: stripTagsToText(x?.title || ''),
            snippet: stripTagsToText(x?.description || x?.content || ''),
            publishedAt: '',
          })).filter((x) => x.url && x.title)
        } catch (e) {
          lastErr = String(e?.message || e)
        }
      }
      throw new Error(lastErr || '所有 LibreX 实例均不可用')
    }
    if (id === 'fourget') {
      let lastErr = ''
      for (const baseUrl of cred.urls) {
        try {
          const u = `${baseUrl}/api/v1/web?s=${encodeURIComponent(query)}&scraper=auto`
          res = await guardedFetchText(u, { method: 'GET', headers: { Accept: 'application/json' }, timeoutMs, allowPrivate: config.allowPrivateSearxng === true, signal })
          if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
          const data = JSON.parse(res.text)
          const list = Array.isArray(data?.web) ? data.web : (Array.isArray(data?.results) ? data.results : [])
          return list.slice(0, maxResults).map((x) => ({
            url: String(x?.url || '').trim(),
            title: stripTagsToText(x?.title || ''),
            snippet: stripTagsToText(x?.description || x?.snippet || ''),
            publishedAt: String(x?.date || '').trim(),
          })).filter((x) => x.url && x.title)
        } catch (e) {
          lastErr = String(e?.message || e)
        }
      }
      throw new Error(lastErr || '所有 4get 实例均不可用')
    }
    if (id === 'searxng' || id === 'whoogle') {
      let lastErr = ''
      for (const baseUrl of cred.urls) {
        try {
          const u = `${baseUrl}/search?q=${encodeURIComponent(query)}&format=json`
          res = await guardedFetchText(u, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            timeoutMs,
            allowPrivate: config.allowPrivateSearxng === true,
            signal,
          })
          if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
          const data = JSON.parse(res.text)
          const list = Array.isArray(data?.results) ? data.results : []
          return list.slice(0, maxResults).map((x) => ({
            url: String(x?.url || x?.href || '').trim(),
            title: String(x?.title || x?.text || '').trim(),
            snippet: String(x?.content || x?.description || '').trim(),
            publishedAt: String(x?.publishedDate || '').trim(),
          })).filter((x) => x.url)
        } catch (e) {
          lastErr = String(e?.message || e)
        }
      }
      throw new Error(lastErr || `所有 ${id === 'whoogle' ? 'Whoogle' : 'SearXNG'} 实例均不可用`)
    }

    /* ── 第 4 层：BYOK 商业 API ── */
    if (id === 'zhipu') {
      res = await guardedFetchText('https://open.bigmodel.cn/api/paas/v4/web_search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.key}` },
        body: JSON.stringify({ search_query: query, search_engine: 'search_std', count: maxResults }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      return normalizeAnyResultList(data?.search_result, maxResults)
    }
    if (id === 'bocha') {
      res = await guardedFetchText('https://api.bochaai.com/v1/web-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.key}` },
        body: JSON.stringify({ query, count: maxResults, summary: true }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.data?.webPages?.value) ? data.data.webPages.value : []
      return normalizeAnyResultList(list.map((x) => ({ url: x?.url, title: x?.name || x?.title, snippet: x?.summary || x?.snippet, publishedAt: x?.datePublished })), maxResults)
    }
    if (id === 'metaso') {
      res = await guardedFetchText('https://metaso.cn/api/v1/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.key}` },
        body: JSON.stringify({ q: query, scope: 'webpage', includeSummary: true, size: maxResults }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.webpages) ? data.webpages : (Array.isArray(data?.results) ? data.results : [])
      return normalizeAnyResultList(list.map((x) => ({ url: x?.link || x?.url, title: x?.title, snippet: x?.summary || x?.snippet, publishedAt: x?.date })), maxResults)
    }
    if (id === 'qianfan') {
      res = await guardedFetchText('https://qianfan.baidubce.com/v2/ai_search/web_search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.key}` },
        body: JSON.stringify({
          messages: [{ role: 'user', content: query }],
          resource_type_filter: [{ type: 'web', top_k: maxResults }],
        }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.references) ? data.references : (Array.isArray(data?.results) ? data.results : [])
      return normalizeAnyResultList(list.map((x) => ({ url: x?.url, title: x?.title, snippet: x?.content || x?.snippet, publishedAt: x?.date })), maxResults)
    }
    if (id === 'tavily') {
      res = await guardedFetchText('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: cred.key, query, max_results: maxResults, search_depth: 'basic' }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      return normalizeAnyResultList(data?.results, maxResults)
    }
    if (id === 'brave') {
      res = await guardedFetchText(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`, {
        method: 'GET',
        headers: { Accept: 'application/json', 'X-Subscription-Token': cred.key },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      return normalizeAnyResultList(data?.web?.results, maxResults)
    }
    if (id === 'langsearch') {
      res = await guardedFetchText('https://api.langsearch.com/v1/web-search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.key}` },
        body: JSON.stringify({ query, count: maxResults, summary: true }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.data?.webPages?.value) ? data.data.webPages.value : []
      return normalizeAnyResultList(list.map((x) => ({ url: x?.url, title: x?.name || x?.title, snippet: x?.summary || x?.snippet, publishedAt: x?.datePublished })), maxResults)
    }
    if (id === 'firecrawl') {
      res = await guardedFetchText('https://api.firecrawl.dev/v1/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.key}` },
        body: JSON.stringify({ query, limit: maxResults }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.data) ? data.data : []
      return normalizeAnyResultList(list.map((x) => ({ url: x?.url, title: x?.title, snippet: x?.description || x?.markdown })), maxResults)
    }
    if (id === 'linkup') {
      res = await guardedFetchText('https://api.linkup.so/v1/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.key}` },
        body: JSON.stringify({ q: query, depth: 'standard', outputType: 'searchResults' }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.results) ? data.results : []
      return normalizeAnyResultList(list.map((x) => ({ url: x?.url, title: x?.name || x?.title, snippet: x?.content || x?.snippet })), maxResults)
    }
    if (id === 'you') {
      res = await guardedFetchText(`https://api.ydc-index.io/search?query=${encodeURIComponent(query)}&num_web_results=${maxResults}`, {
        method: 'GET',
        headers: { Accept: 'application/json', 'X-API-Key': cred.key },
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.hits) ? data.hits : []
      return normalizeAnyResultList(list.map((x) => ({
        url: x?.url,
        title: x?.title,
        snippet: x?.description || (Array.isArray(x?.snippets) ? x.snippets.join(' ') : ''),
      })), maxResults)
    }
    if (id === 'perplexity') {
      res = await guardedFetchText('https://api.perplexity.ai/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.key}` },
        body: JSON.stringify({ model: 'sonar', messages: [{ role: 'user', content: query }] }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      const sr = Array.isArray(data?.search_results) ? data.search_results : []
      if (sr.length) {
        return normalizeAnyResultList(sr.map((x) => ({ url: x?.url, title: x?.title || x?.url, snippet: x?.snippet || '', publishedAt: x?.date })), maxResults)
      }
      const citations = Array.isArray(data?.citations) ? data.citations : []
      const summary = String(data?.choices?.[0]?.message?.content || '').trim().slice(0, 300)
      return normalizeAnyResultList(citations.map((u, i) => ({ url: String(u), title: String(u), snippet: i === 0 ? summary : '' })), maxResults)
    }
    if (id === 'serpapi') {
      res = await guardedFetchText(`https://serpapi.com/search.json?q=${encodeURIComponent(query)}&num=${maxResults}&api_key=${encodeURIComponent(cred.key)}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        timeoutMs,
        signal,
      })
      if (!res.ok) {
        const cleanErr = extractUpstreamError(res.status, res.text).split(cred.key).join('***')
        throw new Error(cleanErr)
      }
      const data = JSON.parse(res.text)
      const list = Array.isArray(data?.organic_results) ? data.organic_results : []
      return normalizeAnyResultList(list.map((x) => ({ url: x?.link || x?.url, title: x?.title, snippet: x?.snippet, publishedAt: x?.date })), maxResults)
    }
    if (id === 'exa') {
      res = await guardedFetchText('https://api.exa.ai/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': cred.key },
        body: JSON.stringify({ query, numResults: maxResults, contents: { text: { maxCharacters: 400 } } }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      return normalizeAnyResultList(data?.results, maxResults)
    }
    if (id === 'serper') {
      res = await guardedFetchText('https://google.serper.dev/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': cred.key },
        body: JSON.stringify({ q: query, num: maxResults }),
        timeoutMs,
        signal,
      })
      if (!res.ok) throw new Error(extractUpstreamError(res.status, res.text))
      const data = JSON.parse(res.text)
      return normalizeAnyResultList(data?.organic, maxResults)
    }
    throw new Error(`未知搜索引擎：${id}`)
  }

  async function search (rawQuery, { maxResults, mode, platform = '', engineOverride = '', bypassCache = false, signal } = {}) {
    await ensureLoaded()
    const query = String(rawQuery || '').trim()
    if (!query) return { ok: false, query: '', mode: config.searchMode, enginesUsed: [], results: [], cached: false, error: '搜索词不能为空' }
    const limit = clampInt(maxResults, config.maxResults || 6, 1, 15)
    const runMode = (mode === 'fanout' || mode === 'failover') ? mode : config.searchMode
    const effectiveMode = (runMode === 'fanout' && config.parallelRrf === false) ? 'failover' : runMode
    const platKey = String(platform || '').trim().toLowerCase()
    const resolvedOverride = engineOverride || (platKey && platKey !== 'general' ? PLATFORM_ENGINES[platKey] || '' : '')
    const engSig = resolvedOverride || listConfiguredEngines().join(',')
    const cacheKey = sha256Hex(`${query}|${limit}|${effectiveMode}|${config.parallelRrf !== false}|${engSig}`)
    if (!bypassCache) {
      const hit = searchCache.get(cacheKey)
      if (hit) {
        stats.searchCacheHits += 1
        return { ...hit, cached: true }
      }
    }

    let ordered
    if (resolvedOverride) {
      ordered = [String(resolvedOverride).trim().toLowerCase()].filter((id) => ENGINE_SET.has(id))
    } else {
      const configured = listConfiguredEngines()
      const now = Date.now()
      const healthy = []
      const cooling = []
      for (const id of configured) {
        const cd = engineCooldowns.get(id)
        if (cd && cd.until > now) cooling.push(id)
        else {
          if (cd) engineCooldowns.delete(id)
          healthy.push(id)
        }
      }
      ordered = [...healthy, ...cooling]
    }
    if (!ordered.length) {
      return {
        ok: false, query, mode: effectiveMode, enginesUsed: [], results: [], cached: false,
        error: '当前没有启用的可用搜索引擎：请至少开启一个免 Key 引擎（如 Bing / DuckDuckGo / Wikipedia / GitHub / Exa 公开 MCP）或填写 API Key / SearXNG 地址。',
      }
    }

    stats.searchCalls += 1
    stats.lastAt = Date.now()

    if (effectiveMode === 'fanout' && !resolvedOverride && ordered.length > 1) {
      const targets = ordered.slice(0, 3)
      const settled = await Promise.allSettled(targets.map((id) => runSingleEngine(id, query, limit, signal)))
      const engineResults = {}
      const enginesUsed = []
      const errors = []
      for (let i = 0; i < targets.length; i++) {
        const id = targets[i]
        const s = settled[i]
        if (s.status === 'fulfilled') {
          engineCooldowns.delete(id)
          enginesUsed.push(id)
          engineResults[id] = s.value
        } else {
          const msg = String(s.reason?.message || s.reason)
          errors.push(`${id}: ${msg}`)
          markCooldown(engineCooldowns, id, msg)
        }
      }
      const fused = fuseResultsRrf(engineResults, { k: 60, limit })
      if (!enginesUsed.length) {
        stats.errors += 1
        stats.lastError = errors.join(' | ').slice(0, 240)
        return { ok: false, query, mode: effectiveMode, enginesUsed: [], results: [], cached: false, error: stats.lastError }
      }
      stats.lastEngine = enginesUsed.join('+')
      stats.lastError = ''
      const out = { ok: true, query, mode: effectiveMode, enginesUsed, results: fused, cached: false, error: '' }
      if (!bypassCache) searchCache.set(cacheKey, out, SEARCH_CACHE_TTL_MS)
      return out
    }

    const errors = []
    for (let i = 0; i < ordered.length; i++) {
      const id = ordered[i]
      if (i > 0) stats.searchFailovers += 1
      try {
        const list = await runSingleEngine(id, query, limit, signal)
        engineCooldowns.delete(id)
        const fused = fuseResultsRrf({ [id]: list }, { k: 60, limit })
        stats.lastEngine = id
        stats.lastError = ''
        const out = { ok: true, query, mode: effectiveMode, enginesUsed: [id], results: fused, cached: false, error: '' }
        if (!bypassCache) searchCache.set(cacheKey, out, SEARCH_CACHE_TTL_MS)
        return out
      } catch (e) {
        const msg = String(e?.message || e)
        errors.push(`${id}: ${msg}`)
        stats.lastError = msg
        if (!resolvedOverride) markCooldown(engineCooldowns, id, msg)
      }
    }
    stats.errors += 1
    return { ok: false, query, mode: effectiveMode, enginesUsed: [], results: [], cached: false, error: errors.join(' | ').slice(0, 320) }
  }

  async function summarizeWithCheapModel ({ markdown, url, title = '', query = '', signal }) {
    const models = [...new Set([config.summaryPrimaryModel, config.summaryFallbackModel].filter(Boolean))]
    if (!models.length || typeof getGatewayTarget !== 'function') {
      return { ok: false, model: '', text: '', error: '未配置省积分摘要模型或本机网关未就绪' }
    }
    const gw = await getGatewayTarget()
    if (!gw?.baseURL || !gw?.apiKey) {
      return { ok: false, model: '', text: '', error: '本机网关未启动或缺少访问令牌' }
    }
    const now = Date.now()
    const ordered = [
      ...models.filter((m) => !(modelCooldowns.get(m)?.until > now)),
      ...models.filter((m) => modelCooldowns.get(m)?.until > now),
    ]
    const clippedInput = markdown.slice(0, Math.max(config.maxRawChars || 12000, 12000))
    const userPrompt = [
      `来源 URL: ${url}`,
      title ? `网页标题: ${title}` : '',
      query ? `用户当前关注的问题: ${query}` : '请提取该页面的核心信息、关键数据、代码/命令与结论。',
      '',
      '--- 网页正文（Markdown） ---',
      clippedInput,
    ].filter(Boolean).join('\n')

    const baseURL = String(gw.baseURL).replace(/\/+$/, '')
    let lastErr = ''
    for (let i = 0; i < ordered.length; i++) {
      const model = ordered[i]
      if (i > 0) stats.summaryFallbacks += 1
      const { signal: sig, cleanup } = combineSignal(signal, config.summaryTimeoutMs || 30000)
      try {
        const resp = await fetchImpl(`${baseURL}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${gw.apiKey}`,
            [WEB_INTERNAL_HEADER]: '1',
          },
          body: JSON.stringify({
            model,
            stream: false,
            temperature: 0.1,
            max_tokens: config.summaryMaxOutputTokens || 900,
            messages: [
              { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
              { role: 'user', content: userPrompt },
            ],
          }),
          signal: sig,
        })
        if (!resp.ok) {
          const errBody = await resp.text().catch(() => '')
          throw new Error(extractUpstreamError(resp.status, errBody))
        }
        const rawText = await resp.text()
        const text = parseLlmResponseBody(rawText, resp.headers?.get?.('content-type') || '')
        modelCooldowns.delete(model)
        stats.lastSummaryModel = model
        return { ok: true, model, text, error: '' }
      } catch (e) {
        lastErr = String(e?.message || e)
        markCooldown(modelCooldowns, model, lastErr)
      } finally {
        cleanup()
      }
    }
    stats.summaryErrors += 1
    return { ok: false, model: '', text: '', error: lastErr || '摘要模型调用失败' }
  }

  async function fetchPage (rawUrl, { query = '', summarize = undefined, bypassCache = false, tryLlmsTxt = false, signal } = {}) {
    await ensureLoaded()
    const inputUrl = String(rawUrl || '').trim()
    const rawMdRewrite = rewriteToRawMarkdownUrl(inputUrl)
    const targetUrl = rawMdRewrite || inputUrl
    const preCheck = await guardUrl(targetUrl, { allowPrivate: false })
    if (!preCheck.ok) {
      return { ok: false, url: inputUrl, title: '', content: '', rawChars: 0, outputChars: 0, summarized: false, summaryModel: '', source: 'blocked', likelySpa: false, cached: false, error: preCheck.message || '地址未通过安全校验' }
    }
    const mode = summarize === true ? 'always' : (summarize === false ? 'off' : config.summaryMode)
    const cacheKey = sha256Hex(`${preCheck.url.toString()}|${mode}|${config.summaryPrimaryModel || ''}|${config.summaryFallbackModel || ''}|${config.extractivePrecompress !== false}|${config.precompressMaxChars || 6000}|${config.maxRawChars || 12000}|${config.preferLlmsTxt === true}|${tryLlmsTxt === true}|${query}`)
    if (!bypassCache) {
      const hit = fetchCache.get(cacheKey)
      if (hit) {
        stats.fetchCacheHits += 1
        return { ...hit, cached: true }
      }
    }

    stats.fetchCalls += 1
    stats.lastAt = Date.now()
    let title = ''
    let markdown = ''
    let finalUrl = preCheck.url.toString()
    let likelySpa = false
    let source = rawMdRewrite ? 'raw-md' : 'direct'

    // 可选：显式开启 preferLlmsTxt / tryLlmsTxt 时，对文档根路径优先探测 /llms.txt
    if ((tryLlmsTxt || config.preferLlmsTxt === true) && !rawMdRewrite && /^\/(?:docs\/?)?$/i.test(preCheck.url.pathname)) {
      const llmsUrl = `${preCheck.url.origin}/llms.txt`
      const llmsGuard = await guardUrl(llmsUrl, { allowPrivate: false })
      if (llmsGuard.ok) {
        try {
          const lr = await guardedFetchText(llmsGuard.url.toString(), {
            method: 'GET',
            headers: { Accept: 'text/plain,text/markdown' },
            timeoutMs: 2500,
            allowPrivate: false,
            acceptTextOnly: true,
            signal,
          })
          if (lr.ok && lr.text && lr.text.trim().length >= 80 && !/^\s*<!doctype html|<html/i.test(lr.text)) {
            markdown = lr.text.trim()
            title = `llms.txt (${preCheck.url.hostname})`
            finalUrl = lr.url || llmsUrl
            source = 'llms-txt'
          }
        } catch { /* fallback to normal page fetch */ }
      }
    }

    if (!markdown) try {
      const resp = await guardedFetchText(finalUrl, {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.9,*/*;q=0.1',
          'User-Agent': 'Mozilla/5.0 (compatible; dsh-model-providers-web/1.0)',
        },
        timeoutMs: config.fetchTimeoutMs || 15000,
        allowPrivate: false,
        acceptTextOnly: true,
        signal,
      })
      if (!resp.ok) throw new Error(extractUpstreamError(resp.status, resp.text))
      finalUrl = resp.url
      if (resp.contentType.includes('text/html') || resp.contentType.includes('xhtml') || /^\s*<!doctype html|<html/i.test(resp.text)) {
        const parsed = htmlToMarkdown(resp.text, { baseUrl: finalUrl })
        title = parsed.title
        markdown = parsed.markdown || parsed.description || ''
        likelySpa = parsed.likelySpa
      } else {
        markdown = resp.text.trim()
      }
    } catch (directErr) {
      if (config.useJinaFallback && !directErr?.noFallback && !/已拦截|不安全地址|本机\/内网|元数据地址/.test(String(directErr?.message || ''))) {
        const jinaUrl = `https://r.jina.ai/${finalUrl}`
        try {
          const jr = await guardedFetchText(jinaUrl, {
            method: 'GET',
            headers: { Accept: 'text/markdown,text/plain' },
            timeoutMs: Math.max(config.fetchTimeoutMs || 15000, 15000),
            allowPrivate: false,
            acceptTextOnly: true,
            signal,
          })
          if (!jr.ok) throw new Error(extractUpstreamError(jr.status, jr.text))
          markdown = jr.text.trim()
          source = 'jina'
          stats.jinaFallbacks += 1
        } catch (jinaErr) {
          stats.errors += 1
          stats.lastError = `${directErr?.message || directErr} | jina: ${jinaErr?.message || jinaErr}`.slice(0, 260)
          return { ok: false, url: finalUrl, title: '', content: '', rawChars: 0, outputChars: 0, summarized: false, summaryModel: '', source: 'error', likelySpa: false, cached: false, error: stats.lastError }
        }
      } else {
        stats.errors += 1
        stats.lastError = String(directErr?.message || directErr).slice(0, 240)
        return { ok: false, url: finalUrl, title: '', content: '', rawChars: 0, outputChars: 0, summarized: false, summaryModel: '', source: 'error', likelySpa: false, cached: false, error: stats.lastError }
      }
    }

    if (likelySpa && source === 'direct' && config.useJinaFallback) {
      try {
        const jr = await guardedFetchText(`https://r.jina.ai/${finalUrl}`, {
          method: 'GET',
          headers: { Accept: 'text/markdown,text/plain' },
          timeoutMs: Math.max(config.fetchTimeoutMs || 15000, 15000),
          allowPrivate: false,
          acceptTextOnly: true,
          signal,
        })
        if (jr.ok && jr.text.trim().length > markdown.length + 100) {
          markdown = jr.text.trim()
          source = 'jina'
          likelySpa = false
          stats.jinaFallbacks += 1
        }
      } catch { /* 保留直连结果 */ }
    }

    const rawChars = markdown.length
    let workingMarkdown = markdown
    if (config.extractivePrecompress !== false && workingMarkdown.length > (config.precompressMaxChars || 6000)) {
      const pre = extractiveCompressText(workingMarkdown, query, config.precompressMaxChars || 6000)
      if (pre.changed) {
        workingMarkdown = pre.text
        stats.precompressedCharsSaved = (stats.precompressedCharsSaved || 0) + pre.savedChars
      }
    }
    const hasSummaryModel = Boolean(config.summaryPrimaryModel || config.summaryFallbackModel)
    const shouldSummarize = hasSummaryModel && (
      mode === 'always' ||
      (mode === 'auto' && rawChars >= (config.summaryThresholdChars || 3500))
    )

    let content = ''
    let summarized = false
    let summaryModel = ''
    if (shouldSummarize && workingMarkdown.length > 0) {
      const sRes = await summarizeWithCheapModel({ markdown: workingMarkdown, url: finalUrl, title, query, signal })
      if (sRes.ok) {
        summarized = true
        summaryModel = sRes.model
        const outLen = sRes.text.length
        const saved = Math.max(0, rawChars - outLen)
        const pct = rawChars > 0 ? Math.round((saved / rawChars) * 100) : 0
        stats.summarizedPages += 1
        stats.rawCharsTotal += rawChars
        stats.summaryCharsTotal += outLen
        stats.savedCharsTotal += saved
        content = `[联网搜索摘要 · ${summaryModel} · 原文 ${rawChars} 字 → ${outLen} 字${saved > 0 ? ` · 节省约 ${pct}%` : ''}]\n来源：${finalUrl}\n${title ? `标题：${title}\n` : ''}\n${sRes.text}`
      } else {
        const maxRaw = config.maxRawChars || 12000
        content = `${workingMarkdown.slice(0, maxRaw)}${workingMarkdown.length > maxRaw ? `\n\n...(已截断，原文共 ${rawChars} 字；摘要模型回退失败：${sRes.error})` : ''}`
      }
    } else {
      const maxRaw = config.maxRawChars || 12000
      content = `${workingMarkdown.slice(0, maxRaw)}${workingMarkdown.length > maxRaw ? `\n\n...(已截断，原文共 ${rawChars} 字)` : ''}`
    }

    if (likelySpa) {
      content += '\n\n[提示] 该页面疑似前端 JS 渲染页，轻量静态抓取仅得到少量文本；可开启「Jina Reader 回退」或改用带无头浏览器的搜索插件 / MCP。'
    }

    stats.lastError = ''
    const out = { ok: true, url: finalUrl, title, content, rawChars, outputChars: content.length, summarized, summaryModel, source, likelySpa, cached: false, error: '' }
    if (!bypassCache) fetchCache.set(cacheKey, out, FETCH_CACHE_TTL_MS)
    return out
  }

  function formatSearchText (res) {
    if (!res.ok) return `联网搜索失败：${res.error}`
    if (!res.results.length) return `未找到与「${res.query}」相关的结果（引擎：${res.enginesUsed.join('+')}）。`
    const head = `[联网搜索 · ${res.enginesUsed.join('+')} · ${res.mode === 'fanout' ? 'RRF融合' : '回退链'}${res.cached ? ' · 缓存' : ''} · ${res.results.length} 条]`
    const lines = res.results.map((r, i) => `${i + 1}. ${r.title}\n   URL: ${r.url}${r.publishedAt ? ` (${r.publishedAt})` : ''}${r.snippet ? `\n   摘要: ${r.snippet}` : ''}${r.engines?.length > 1 ? `\n   命中引擎: ${r.engines.join(', ')}` : ''}`)
    return `${head}\n${lines.join('\n')}\n（如需正文详情，可调用 ${WEB_FETCH_TOOL}({ url, query })；长网页将按配置优先用低倍率模型压缩省积分。）`
  }

  function buildSearchTool () {
    return {
      name: WEB_SEARCH_TOOL,
      description: 'Search the web across 4 layers (BYOK APIs, SearXNG/Whoogle/Jina/MCP, keyless Bing/DDG/Mojeek, and official Wikipedia/GitHub/MDN/Wikidata/StackOverflow/HN/npm/crates/DockerHub/arXiv/OpenAlex/Crossref APIs). Read-only.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: 'Search query keywords.' },
          platform: {
            type: 'string',
            enum: Object.keys(PLATFORM_ENGINES).concat('general'),
            description: 'Optional target platform (default: general multi-engine). Callable even when off in default chain.',
          },
          max_results: { type: 'integer', description: 'Maximum results to return (1-15, default 6).' },
        },
        required: ['query'],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            text: { type: 'string' },
          },
          required: ['ok', 'text'],
        },
        render: (_args, val) => [{ type: 'text', text: String(val?.text || '') }],
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `联网搜索：${String(args?.query || '').slice(0, 60)}`,
        kind: 'read',
        content: [{ type: 'text', text: String(args?.query || '') }],
      }),
      presentResult: (_args, result) => ({
        card: 'generic',
        title: '联网搜索 · 搜索结果',
        content: result?.content || [],
      }),
      async execute (args, exec) {
        if (!config.enabled || config.active === false || !config.enableTools) {
          throw new Error('联网搜索工具当前未启用或已暂停。')
        }
        const res = await search(args?.query, { maxResults: args?.max_results, platform: args?.platform, signal: exec?.signal })
        return { ok: res.ok, text: formatSearchText(res) }
      },
    }
  }

  async function fetchPagesBatch (rawUrls, { query = '', summarize = undefined, signal } = {}) {
    await ensureLoaded()
    const list = (Array.isArray(rawUrls) ? rawUrls : []).map((u) => String(u || '').trim()).filter(Boolean).slice(0, 5)
    if (!list.length) return { ok: false, url: '', content: '请提供 url 或 urls（最多 5 个）。' }
    if (list.length === 1) return fetchPage(list[0], { query, summarize, signal })
    const fetched = await Promise.all(list.map((u) => fetchPage(u, { query, summarize: false, signal })))
    const okPages = fetched.filter((p) => p.ok)
    if (!okPages.length) {
      return { ok: false, url: list[0], content: fetched.map((p, i) => `${i + 1}. ${list[i]}: ${p.error}`).join('\n') }
    }
    const perLimit = Math.max(1200, Math.floor((config.precompressMaxChars || 6000) / okPages.length))
    const combinedRawChars = okPages.reduce((n, p) => n + (p.rawChars || p.content.length), 0)
    const combined = okPages.map((p, i) => {
      const chunk = p.content.length > perLimit ? extractiveCompressText(p.content, query, perLimit).text : p.content
      return `## [${i + 1}] ${p.title || p.url}\n来源：${p.url}\n${chunk}`
    }).join('\n\n---\n\n')
    const hasSummaryModel = Boolean(config.summaryPrimaryModel || config.summaryFallbackModel)
    const mode = summarize === true ? 'always' : (summarize === false ? 'off' : config.summaryMode)
    if (hasSummaryModel && mode !== 'off') {
      const sRes = await summarizeWithCheapModel({ markdown: combined, url: okPages.map((p) => p.url).join(', '), title: `${okPages.length} 页合并摘要`, query, signal })
      if (sRes.ok) {
        const saved = Math.max(0, combinedRawChars - sRes.text.length)
        stats.summarizedPages += okPages.length
        stats.rawCharsTotal += combinedRawChars
        stats.summaryCharsTotal += sRes.text.length
        stats.savedCharsTotal += saved
        return {
          ok: true,
          url: okPages[0].url,
          content: `[批量合并摘要 · ${okPages.length} 页 · ${sRes.model} · 原文 ${combinedRawChars} 字 → ${sRes.text.length} 字]\n${sRes.text}`,
          rawChars: combinedRawChars,
          outputChars: sRes.text.length,
          summarized: true,
          summaryModel: sRes.model,
        }
      }
    }
    return { ok: true, url: okPages[0].url, content: combined, rawChars: combinedRawChars, outputChars: combined.length, summarized: false, summaryModel: '' }
  }

  function buildFetchTool () {
    return {
      name: WEB_FETCH_TOOL,
      description: 'Fetch 1 public web page (url) or batch up to 5 pages (urls) safely (SSRF-guarded, HTML→Markdown, local extractive pre-compression) and optionally condense them in ONE low-cost model call to save credits. Read-only.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', description: 'Single public http/https URL to fetch.' },
          urls: { type: 'array', items: { type: 'string' }, description: 'Optional batch of up to 5 public URLs to condense in a single summary call.' },
          query: { type: 'string', description: 'Optional focus question so pre-compression and summarizer extract only relevant facts.' },
          summarize: { type: 'boolean', description: 'Force summarization on (true) or raw Markdown off (false); omit to follow settings.' },
        },
        required: [],
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean' },
            url: { type: 'string' },
            content: { type: 'string' },
          },
          required: ['ok', 'url', 'content'],
        },
        render: (_args, val) => [{ type: 'text', text: String(val?.content || '') }],
      },
      presentCall: (args) => ({
        card: 'generic',
        title: Array.isArray(args?.urls) && args.urls.length > 1
          ? `批量抓取 ${Math.min(5, args.urls.length)} 页合并摘要`
          : `抓取网页：${String(args?.url || args?.urls?.[0] || '').slice(0, 60)}`,
        kind: 'read',
        content: [{ type: 'text', text: Array.isArray(args?.urls) ? args.urls.join('\n') : String(args?.url || '') }],
      }),
      presentResult: (_args, result) => ({
        card: 'generic',
        title: '联网搜索 · 网页内容',
        content: result?.content || [],
      }),
      async execute (args, exec) {
        if (!config.enabled || config.active === false || !config.enableTools) {
          throw new Error('联网搜索抓取工具当前未启用或已暂停。')
        }
        const urls = Array.isArray(args?.urls) ? args.urls.filter(Boolean) : []
        const res = urls.length > 1
          ? await fetchPagesBatch(urls, { query: args?.query, summarize: args?.summarize, signal: exec?.signal })
          : await fetchPage(args?.url || urls[0], { query: args?.query, summarize: args?.summarize, signal: exec?.signal })
        return { ok: res.ok, url: res.url || '', content: res.ok ? res.content : `抓取失败：${res.error || res.content}` }
      },
    }
  }

  function buildCtxSearchProvider () {
    return {
      id: WEB_PROVIDER_ID,
      available: () => Boolean(config.enabled && config.active !== false && config.registerCtxWeb !== false && listConfiguredEngines().length > 0),
      async search (request, signal) {
        const res = await search(request?.query || request?.q || '', { maxResults: request?.maxResults || request?.limit, signal })
        if (!res.ok) throw new Error(res.error || 'web search failed')
        return {
          provider: WEB_PROVIDER_ID,
          query: res.query,
          results: res.results.map((r) => ({
            url: r.url,
            title: r.title,
            snippet: r.snippet,
            content: r.snippet,
            publishedAt: r.publishedAt || undefined,
            score: r.score,
          })),
        }
      },
    }
  }

  function buildCtxFetchProvider () {
    return {
      id: WEB_PROVIDER_ID,
      available: () => Boolean(config.enabled && config.active !== false && config.registerCtxWeb !== false),
      async fetch (request, signal) {
        const res = await fetchPage(request?.url || '', { query: request?.query || '', signal })
        if (!res.ok) throw new Error(res.error || 'web fetch failed')
        return {
          provider: WEB_PROVIDER_ID,
          url: res.url,
          title: res.title || undefined,
          content: res.content,
          markdown: res.content,
        }
      },
    }
  }

  function mountWeb (ctx) {
    if (webMounted || disposed || !config.enabled || config.active === false || config.registerCtxWeb === false) return
    const webSvc = ctx?.web
    if (!webSvc) return
    let mounted = false
    if (typeof webSvc.registerSearchProvider === 'function') {
      try {
        const d = webSvc.registerSearchProvider(buildCtxSearchProvider())
        if (d) webDisposers.push(d)
        mounted = true
      } catch { /* ignore incompatible host */ }
    }
    if (typeof webSvc.registerFetchProvider === 'function') {
      try {
        const d = webSvc.registerFetchProvider(buildCtxFetchProvider())
        if (d) webDisposers.push(d)
        mounted = true
      } catch { /* ignore incompatible host */ }
    }
    webMounted = mounted
  }

  function unmountWeb () {
    disposeList(webDisposers)
    webMounted = false
  }

  function mountTools (ctx) {
    if (toolsMounted || disposed || !config.enabled || config.active === false || config.enableTools === false) return
    const keep = (d) => { if (d) toolDisposers.push(d) }
    keep(ctx.tools.register(buildSearchTool()))
    keep(ctx.tools.register(buildFetchTool()))
    if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
      keep(ctx.systemPrompt.section({
        name: PROMPT_SECTION_NAME,
        order: 530,
        interpolate: false,
        text: () => {
          if (!config.enabled || config.active === false || config.enableTools === false) return ''
          return `When up-to-date web info is needed, call ${WEB_SEARCH_TOOL}({ query, platform? }) first (default general chain stays lean: bing/duckduckgo/exa_mcp/wikipedia/github + configured API keys; pass platform directly for targeted lookups like openlibrary, bilibili, bilibili_article, gitee, gitlab, codeberg, huggingface, hf_datasets, nuget, pypi, pub_dev, hex, rubygems, maven, packagist, crates, dockerhub, npm, askubuntu, mathoverflow, stackoverflow, devto, wiktionary, arxiv, openalex, crossref, semanticscholar, pubmed, dblp, europepmc, doaj, internet_archive, mdn, wikidata, hn), then call ${WEB_FETCH_TOOL}({ url, query }) only for top relevant URLs (long pages are automatically condensed with a low-cost model when configured).`
        },
      }))
    }
    toolsMounted = true
  }

  function unmountTools () {
    disposeList(toolDisposers)
    toolsMounted = false
  }

  function syncRuntime () {
    if (disposed || !config.enabled || config.active === false) {
      unmountWeb()
      unmountTools()
      return
    }
    if (config.registerCtxWeb === false) unmountWeb()
    else if (rtWebCtx && !webMounted) { try { mountWeb(rtWebCtx) } catch { unmountWeb() } }

    if (config.enableTools === false) unmountTools()
    else if (rtToolsCtx && !toolsMounted) { try { mountTools(rtToolsCtx) } catch { unmountTools() } }
  }

  function attachHost (ctx) {
    if (!ctx || typeof ctx.inject !== 'function') return
    void ensureLoaded().then(() => syncRuntime()).catch(() => {})
    try {
      ctx.inject(['web'], (wCtx) => {
        rtWebCtx = wCtx
        syncRuntime()
        try {
          wCtx.effect?.(() => () => {
            unmountWeb()
            if (rtWebCtx === wCtx) rtWebCtx = null
          }, 'dsh-model-providers: web-bridge-web')
        } catch { /* ignore */ }
      })
    } catch { /* 宿主无 web 服务时降级为可选工具注册 */ }
    try {
      ctx.inject(['tools'], (tCtx) => {
        rtToolsCtx = tCtx
        syncRuntime()
        try {
          tCtx.effect?.(() => () => {
            unmountTools()
            if (rtToolsCtx === tCtx) rtToolsCtx = null
          }, 'dsh-model-providers: web-bridge-tools')
        } catch { /* ignore */ }
      })
    } catch { /* ignore */ }
  }

  async function testSearch ({ query = 'DeepSeek Harness', engine = '', platform = '', mode = '' } = {}) {
    await ensureLoaded()
    const t0 = Date.now()
    const res = await search(query, { engineOverride: engine, platform, mode, maxResults: 5, bypassCache: true })
    return { ...res, ms: Date.now() - t0 }
  }

  async function testFetch ({ url = '', query = '', summarize = undefined } = {}) {
    await ensureLoaded()
    const t0 = Date.now()
    const res = await fetchPage(url, { query, summarize, bypassCache: true })
    return { ...res, ms: Date.now() - t0 }
  }

  function dispose () {
    disposed = true
    unmountWeb()
    unmountTools()
  }

  return {
    ensureLoaded,
    getStatus,
    updateConfig,
    clearCache,
    search,
    fetchPage,
    fetchPagesBatch,
    testSearch,
    testFetch,
    buildSearchTool,
    buildFetchTool,
    buildCtxSearchProvider,
    buildCtxFetchProvider,
    attachHost,
    dispose,
    isEnabled: () => Boolean(config.enabled && config.active !== false),
  }
}
