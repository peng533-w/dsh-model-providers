// core/ui-glossary.js — 设置中心全部卡片与进阶开关的通俗浮窗解释词库（中/英双语，零外部依赖）
// 由 GET /ui/glossary 下发，避免膨胀前端 client.js 体积，并在界面统一复用 .dmp-term / .dmp-tip-card 交互。

const ENTRIES = {
  // ── 网关增强页 ──
  lan_gateway: {
    zh: ['受控局域网共享网关', '默认关闭', '', '把本机回环网关（/v1/* 推理接口）单独开一个端口共享给同一 Wi-Fi 下的手机或笔记本使用。', '绝不暴露设置后台和密钥管理接口；每台设备须单独签发哈希令牌，并支持 IP 白名单与每分钟限流（RPM）。', '只在可信内网临时开启，用完记得关闭或吊销闲置设备令牌。'],
    en: ['Controlled LAN Gateway', 'Default OFF', '', 'Shares only /v1/* inference endpoints on a separate port with trusted LAN devices.', 'Never exposes admin routes. Each device requires a scoped hashed token with IP allowlist and RPM caps.', 'Enable only on trusted networks and revoke unused device tokens.'],
  },
  web_cdp: {
    zh: ['声明式通用网页 CDP 模板', '默认关闭', '', '通过本机浏览器的调试端口（127.0.0.1），把通义千问、Kimi 或任意第三方网页版 AI 接成可对话模型。', '仅使用只读 CSS 选择器，绝不注入任意 JS 或读取 Cookie/聊天正文；可点「扫描网页 → 自动生成」一键识别。', '先让网页里有至少 1 条 AI 回复再点「自动生成」更准；遇验证码需在浏览器手动完成。'],
    en: ['Declarative Web-CDP Profiles', 'Default OFF', '', 'Turns web AI apps (Qwen, Kimi, third-party) into chat models via local loopback CDP.', 'CSS selectors only—no arbitrary JS injection or cookie reads. Supports one-click read-only auto-detection.', 'Keep at least 1 AI reply visible before clicking Auto-detect.'],
  },
  toast_alerts: {
    zh: ['Windows 原生低打扰通知', '默认关闭', '', '在 Windows 右下角弹窗提醒临期积分不足 24 小时、预算熔断、免费模型变收费或触发人机验证等重要事件。', '内置冷却限频，不会频繁刷屏；只在确实需要人工介入或避免积分浪费时提示。', '有多个临期积分渠道时建议打开，可先点「发测试通知」确认系统允许弹窗。'],
    en: ['Native Windows Toast Alerts', 'Default OFF', '', 'Shows throttled desktop alerts for expiring credits (<24h), budget breakers, rate hikes, or CAPTCHA checks.', 'Cooldown-limited to avoid notification spam.', 'Useful when tracking expiring credit pools; try Send test first.'],
  },
  cloud_sync: {
    zh: ['加密云目录同步', '隐私安全', 'ok', '把插件配置打包加密后放进你指定的 OneDrive / iCloud / Dropbox / Syncthing 目录，实现多台电脑同步。', '使用 scrypt + AES-256-GCM 加密，口令绝不落盘，拉取恢复时自动保留目标电脑原本的本机网关密钥。', '口令务必牢记（建议 ≥12 位），忘记口令将无法解密历史同步包。'],
    en: ['Encrypted Cloud Sync', 'Encrypted', 'ok', 'Syncs AES-256-GCM encrypted config bundles across devices through a local cloud-synced folder.', 'Passphrase is never stored on disk; pulling preserves the target machine’s local gatewayKey.', 'Keep your passphrase safe—it cannot be recovered if lost.'],
  },
  protocol_metrics: {
    zh: ['扩展协议端点与 Prometheus 指标', '原生兼容', 'ok', '本机网关除 OpenAI / Anthropic 外，还原生提供 Gemini v1beta、音频转写、生图透传和 /metrics 监控接口。', 'GET /metrics 仅限本机回环免密读取（局域网访问须鉴权），可接入 Prometheus / Grafana 查看 TTFT、命中率与熔断状态。', '外部工具如 Gemini CLI 可直接填本机地址，无需再搭额外转换代理。'],
    en: ['Protocols & Prometheus Metrics', 'Native', 'ok', 'Exposes Gemini v1beta, audio transcription, image generation passthrough, and loopback /metrics.', 'GET /metrics is loopback-only without auth (LAN requires tokens), with series cardinality capped at 200.', 'Point Gemini CLI or Prometheus directly at this local gateway.'],
  },

  // ── 成本安全页 ──
  budget_guard: {
    zh: ['预算护栏与异常烧钱自动熔断', '防死循环', 'warn', '给每日总量、单会话消耗、每分钟烧钱速率和连续报错重试设上限，防止 Agent 死循环刷光额度。', '触发超限后可选择「自动降级到 0x 免费模型」或「直接拦截并返回 429」，仅计数估算，不保存聊天正文。', '跑无人值守长任务时强烈建议打开，先设一个宽松阈值观察再收紧。'],
    en: ['Budget Guard & Breaker', 'Loop shield', 'warn', 'Caps daily spend, per-session usage, burn rate/min, and retry storms to prevent runaway Agent loops.', 'Can auto-downgrade to a 0x free model or block with HTTP 429. Tracks numbers only.', 'Turn ON for unattended agent runs with conservative limits first.'],
  },
  pricing_fiat: {
    zh: ['法币账单与省钱估算', '账单统计', 'ok', '按内置离线单价表或同步的公开费率，把 Token 消耗折算成 USD / CNY 金额，并统计省钱总额。', '可一键从 OpenRouter / LiteLLM 同步最新单价；同时累加 KV 缓存、免费池、Token 节省与子任务缓存的节省额。', '主要用于成本趋势参考，实际扣费仍以各服务商官方账单为准。'],
    en: ['Fiat Pricing & Savings', 'Estimates', 'ok', 'Converts token usage into USD/CNY using built-in offline rates or synced public pricing tables.', 'Tracks estimated savings from KV cache hits, free models, Token Saver, and sub-task cache.', 'Use for trend tracking; official provider invoices remain authoritative.'],
  },
  cost_attribution: {
    zh: ['按来源 / 工作区成本归因账单', '零正文统计', 'ok', '按调用客户端（DSH、Claude Code、Codex 等）和工作区分别汇总请求次数、Token 与估算消耗。', '仅记录聚合计数和来源标识，不记录 prompt 或回复内容，一眼看清哪个工具最耗额度。', '同时接入多个外部 AI 工具后，定期来这里查谁是消耗大户。'],
    en: ['Cost Attribution Ledger', 'Zero-text', 'ok', 'Breaks down requests, tokens, and estimated credits by client (DSH/Claude/Codex) and workspace.', 'Stores aggregated counters only—zero prompt or reply text.', 'Check here when multiple coding tools share your local gateway.'],
  },
  catalog_radar: {
    zh: ['模型倍率 / 上下架变更雷达', '防暗涨价', 'warn', '定期对比各渠道的模型清单与官方倍率基线，发现涨价、下架或「免费变收费」时自动告警。', '检测到原本 0x 免费模型变成收费后，可自动从免费兜底池剔除，避免不知情扣积分。', '接入多个免费或低倍率渠道后，建议定期点「立即巡检」。'],
    en: ['Catalog & Rate Drift Radar', 'Anti-hike', 'warn', 'Compares current provider catalogs and multipliers against a saved baseline.', 'Flags price hikes, removals, and free-to-paid flips, automatically demoting paid models out of free fallbacks.', 'Run periodic scans if you rely on free or low-rate channels.'],
  },
  privacy_guard: {
    zh: ['出站隐私脱敏护栏', '本地可逆', 'ok', '发给云端模型前，自动把密钥、私钥、数据库连接串等敏感信息替换成占位符，模型回复后再在内存还原。', '替换映射表仅存于本机内存，绝不写入硬盘或日志；默认关闭，开启后仅对经本机网关转发的请求生效。', '处理含配置、日志或生产环境变量的排错任务时推荐打开。'],
    en: ['Outbound Secret / PII Redaction', 'Reversible', 'ok', 'Replaces secrets, private keys, and DB URLs with placeholders outbound, restoring them in memory on return.', 'Mappings stay strictly in RAM and are never written to disk.', 'Recommended when debugging configs, logs, or env files.'],
  },
  inbound_guard: {
    zh: ['入站工具输出注入护栏', '防提示词注入', 'warn', '只扫描网页抓取、读文件等「工具返回结果」里藏着的恶意指令（如「忽略之前指令、泄露密钥」）。', '支持 3 档动作：warn 仅打风险标头、wrap 隔离包裹提示模型别当指令执行、block 直接拦截高危结果。', '常让 AI 联网抓取陌生网页或读不可信仓库时建议开启，先用 warn 观察误报。'],
    en: ['Inbound Tool Injection Guard', 'Prompt defense', 'warn', 'Scans only tool outputs (web fetches, file reads) for indirect prompt-injection patterns.', 'Modes: warn (header only), wrap (quarantine text), or block (reject high-risk output). Zero text stored.', 'Start in warn mode when browsing untrusted web pages or repos.'],
  },
  redact_apikey: {
    zh: ['API Key / JWT 脱敏', '隐私安全', 'ok', '自动识别常见的 OpenAI / GitHub / 云厂商密钥（sk-、ghp_、AKIA 等）和 JWT 令牌，替换为占位符。', '避免排查报错时不小心把真实密钥发进云端对话记录里；模型回复中的占位符会在本机自动还原。', '开启「出站隐私脱敏护栏」后建议保持勾选。'],
    en: ['API Key / JWT Redaction', 'Privacy', 'ok', 'Detects common API keys (sk-, ghp_, AKIA, etc.) and JWT tokens before outbound forwarding.', 'Prevents leaking credentials into cloud provider logs; restores placeholders locally.', 'Keep checked when Privacy Guard is ON.'],
  },
  redact_pem: {
    zh: ['PEM 私钥脱敏', '隐私安全', 'ok', '自动识别 -----BEGIN ... PRIVATE KEY----- 格式的 SSH / TLS 证书私钥块，外发前整段隐藏。', '模型只看到占位符，不影响分析配置文件结构，且回复时可原样还原。', '强烈建议保持勾选，私钥一旦外泄须立即轮换。'],
    en: ['PEM Private Key Redaction', 'Privacy', 'ok', 'Masks -----BEGIN ... PRIVATE KEY----- blocks (SSH/TLS keys) before leaving your machine.', 'Preserves file structure for analysis without exposing raw key material.', 'Always keep checked.'],
  },
  redact_db: {
    zh: ['数据库连接串脱敏', '隐私安全', 'ok', '自动识别 postgres://、mysql://、mongodb://、redis:// 等含账号密码的连接 URL，隐藏其中的密码部分。', '保留协议和结构供 AI 排查连接错误，不会把数据库密码发送到远端。', '开启脱敏护栏后建议保持勾选。'],
    en: ['Database URL Redaction', 'Privacy', 'ok', 'Masks credentials inside postgres://, mysql://, mongodb://, and redis:// URLs.', 'Keeps URL structure intact for debugging without sending passwords.', 'Keep checked when Privacy Guard is ON.'],
  },
  redact_skip_local: {
    zh: ['跳过本机模型', '默认推荐', 'ok', '请求目标是 Ollama / LM Studio 等 127.0.0.1 本机模型时，跳过正则脱敏扫描。', '数据本来就不出本机，跳过可节省 CPU 并避免本机排错时占位符带来的额外干扰。', '除非本机模型需要模拟线上脱敏效果，否则保持勾选即可。'],
    en: ['Skip Local Models', 'Recommended', 'ok', 'Skips redaction when sending requests to loopback models (Ollama / LM Studio).', 'Data never leaves your machine, saving CPU and avoiding unnecessary placeholder swaps.', 'Keep checked for normal local use.'],
  },

  // ── 路由页 ──
  smart_router: {
    zh: ['虚拟兜底模型组 & 临期积分联动路由', '自动切流', 'accent', '把多家渠道打包成统一的虚拟模型名（smart/*），首包限流、报错或超时时自动无感切到下一个健康候选。', '开启「优先消耗临期积分池」后，会在紧迫度高时优先燃烧快作废的积分，避免过期浪费。', '接入多个工具（如 Claude Code / Aider）时推荐开启，填一次 smart/coding 就能跨渠道兜底。'],
    en: ['Smart Router & Expiring Synergy', 'Failover', 'accent', 'Groups providers behind virtual smart/* names that fail over before the first byte on errors or stalls.', 'Prioritizes expiring credit pools automatically when urgency is high.', 'Recommended when sharing this gateway across multiple external coding tools.'],
  },
  sticky_session: {
    zh: ['会话粘性（保 KV 缓存不乱跳）', '省钱核心', 'ok', '同一段对话一旦选中某个上游模型，在有效期内尽量继续发给它，不会每一轮随机换渠道。', '切换渠道会导致对方服务器从零重算全部历史上下文（KV 缓存全废），费用可能暴涨数倍。', '几乎所有场景都强烈建议保持勾选。'],
    en: ['Session Stickiness', 'Cache-safe', 'ok', 'Pins each conversation to the same upstream model/provider across turns during the TTL window.', 'Switching mid-chat breaks upstream KV prefix cache and multiplies input cost.', 'Strongly recommended to keep ON.'],
  },
  prefer_expiring: {
    zh: ['优先消耗临期积分池', '防浪费', 'accent', '检测各渠道即将过期的积分包紧迫度，在满足能力的前提下优先调用快作废的渠道。', '不盲目乱切：仍配合会话粘性，避免因为频繁换渠道反而损失 KV 缓存。', '有华为云 CodeArts、龙虾等临期套餐时建议保持开启。'],
    en: ['Prefer Expiring Credits', 'Save credits', 'accent', 'Ranks capable providers by expiry urgency so credits nearing expiration get used first.', 'Works alongside session stickiness to avoid thrashing warm caches.', 'Keep ON if you have expiring credit packages.'],
  },
  free_on_safe: {
    zh: ['无临期压力优先 0x 免费模型', '省钱', 'ok', '当所有付费积分池都没有近期作废压力时，自动把候选优先级向 0x 免费模型倾斜。', '既不浪费快过期的付费积分，又能在平时尽可能零成本跑简单/日常任务。', '预算紧张时建议保持勾选；追求极致质量可切到「极致质量」档位。'],
    en: ['Prefer 0x Free When Safe', 'Cost saver', 'ok', 'Favors 0x/free models when no expiring credit pool urgently needs draining.', 'Preserves paid quota without letting expiring bundles go to waste.', 'Keep ON for savings; switch to Quality profile for hardest tasks.'],
  },
  cache_control_bp: {
    zh: ['兼容源注入显式 cache_control 断点', 'Anthropic', 'accent', '自动给 Anthropic Messages 等兼容协议的系统提示词和较长历史末尾加上显式缓存断点标记。', '仅在确认上游支持 cache_control 字段时打开，可显著提高长上下文缓存命中率。', '如遇某上游报未知字段 400 错误，请关闭此项。'],
    en: ['Explicit cache_control Breakpoints', 'Anthropic', 'accent', 'Injects cache_control ephemeral breakpoints into compatible Anthropic payloads.', 'Helps compatible upstreams hit prompt cache reliably on long system/history prefixes.', 'Disable if an upstream rejects unknown cache_control fields.'],
  },
  subtask_cache: {
    zh: ['temperature=0 确定性子任务缓存', '本地秒回', 'ok', '对温度为 0、不带工具调用的重复请求（如分类、翻译、格式化），直接从本机内存秒回上次结果。', '仅命中完全一致的规范化请求，不参与多轮工具对话，零延迟且零额度消耗。', '跑批处理或重复代码检查脚本时打开最划算。'],
    en: ['Deterministic temp=0 Cache', 'Zero latency', 'ok', 'Caches tool-free requests with temperature=0 in local memory for instant zero-cost replay.', 'Strictly bypasses multi-turn tool calls and non-deterministic requests.', 'Great for repeatable classification, formatting, or batch checks.'],
  },
  simhash_cache: {
    zh: ['归一化 / SimHash 近似子任务缓存', '实验省流', 'warn', '在确定性缓存基础上，先忽略多余空格/标点做归一化匹配，再对高度相似的短任务做 SimHash 指纹命中。', '只用于 temperature=0 且无工具的独立子任务，不会影响正常写代码或连续对话。', '如果要求每次输出逐字严格对应新输入，请保持关闭。'],
    en: ['Normalized / SimHash Cache', 'Experimental', 'warn', 'Adds whitespace/punctuation normalization and SimHash similarity matching to the temp=0 sub-task cache.', 'Only applies to isolated tool-free deterministic prompts.', 'Leave OFF if tiny wording changes must always hit the model fresh.'],
  },
  cache_failover: {
    zh: ['缓存感知故障转移', '省钱推荐', 'ok', '当当前热缓存渠道偶尔报 429 或 503 时，优先在同渠道退避重试一次，而不是立刻跳去冷渠道重算整个前缀。', '避免一次短暂限流就把几十万 Token 的热缓存全部作废；重试仍失败再切备用渠道。', '长对话场景建议保持勾选。'],
    en: ['Cache-Aware Failover', 'Cache-safe', 'ok', 'On transient 429/503, briefly retries the warm-cache provider before falling back to a cold provider.', 'Prevents losing a huge warm KV prefix over a brief rate-limit blip.', 'Keep ON for long coding sessions.'],
  },
  quality_guard: {
    zh: ['输出质量守卫', '自动重跑', 'warn', '检测非预期空回复、明显复读死循环或要求 JSON 却返回坏 JSON 的情况，自动重试或切下一个候选。', '仅在确有异常信号时触发一次重跑；可能略微增加极端情况下的延迟和一次调用额度。', '遇到某些渠道偶发吐空回复或截断 JSON 时推荐开启。'],
    en: ['Output Quality Guard', 'Auto-retry', 'warn', 'Detects empty replies, severe repetition loops, or broken JSON and retries automatically.', 'Adds an extra call only when an obvious failure pattern is detected.', 'Helpful with flaky channels that occasionally return blank or malformed outputs.'],
  },
  smart_auto: {
    zh: ['smart/auto（智能难度分档）', '推荐默认', 'accent', '根据提问关键词与复杂度自动分档：简单问答走低倍率/免费模型，复杂重构与排错走强模型。', '留空候选列表时会从你已接入且健康的模型里自动挑选，也可手动填逗号分隔的 provider/model。', '不确定选哪个虚拟组时，优先用 smart/auto。'],
    en: ['smart/auto (Complexity Routing)', 'Recommended', 'accent', 'Classifies prompt complexity and routes simple tasks to cheap/free models and hard tasks to strong models.', 'Auto-picks from healthy connected models when left blank.', 'Best default choice for general daily work.'],
  },
  smart_coding: {
    zh: ['smart/coding（编程主力组）', '代码专用', 'accent', '专为写代码、修 Bug、多文件重构设计的兜底模型组，优先挑选支持工具调用与长上下文的主力模型。', '外部工具（Claude Code / Aider / Continue / OpenCode / Roo）默认就指向它。', '建议手动填入你最信任的 2–3 个编程模型做主备顺序。'],
    en: ['smart/coding (Coding Primary)', 'Code', 'accent', 'Fallback group tuned for coding, debugging, and refactoring with tool-calling support.', 'Default target model for synced external tools (Claude Code, Aider, Continue, etc.).', 'List your top 2–3 coding models in order for predictable quality.'],
  },
  smart_daily: {
    zh: ['smart/daily（日常省流组）', '低倍率', 'ok', '偏向快速响应与低倍率消耗的模型组，适合翻译、润色、总结和普通问答。', '在 Roo Code 模式路由中对应 Ask 模式，减少不必要的强模型额度消耗。', '想把高价积分留给复杂任务时多用它。'],
    en: ['smart/daily (Fast & Frugal)', 'Low cost', 'ok', 'Prioritizes fast, low-multiplier models for summaries, Q&A, translation, and quick lookups.', 'Mapped to Ask mode in Roo Code profiles.', 'Great for saving expensive quota for hard coding turns.'],
  },
  smart_free: {
    zh: ['smart/free（仅用 0x 免费模型）', '零成本', 'ok', '严格只在标记为 0x 或免费的渠道里挑选，绝不会主动扣付费积分。', '也是「预算护栏」超限自动降级的默认目标模型；结合「倍率雷达」可防免费变收费。', '若没有可用免费模型或全被限流，会直接返回错误而非偷扣付费额度。'],
    en: ['smart/free (0x Free Only)', 'Free', 'ok', 'Strictly restricts routing to 0x/free models so paid credits are never touched.', 'Default downgrade target for Budget Guard and protected by Catalog Radar.', 'Fails closed instead of silently spending paid credits.'],
  },
  model_aliases: {
    zh: ['模型别名与通配映射', '分流回退', 'accent', '给真实模型起好记的外号，或用通配符（如 gpt-4o*）接管老工具里写死的模型名。', '支持按权重分流（如 p1/m1@70,p2/m2@30）并按会话粘性固定命中，第一个失败自动顺延到下一个。', '迁移旧脚本或做多渠道 A/B 对比时非常顺手。'],
    en: ['Model Aliases & Wildcards', 'Traffic split', 'accent', 'Maps friendly aliases or wildcards (e.g. gpt-4o*) to real targets.', 'Supports @weight splits with session-sticky arms and ordered failover.', 'Ideal for migrating legacy configs or balancing load across providers.'],
  },
  cache_keepalive: {
    zh: ['Prompt Cache 温热保活', '默认关闭', '', '长对话停手思考或查资料时，每隔几分钟悄悄发一个 max_tokens=1 的微型请求，防止云端前缀缓存过期。', '每次仅消耗极少输出成本，并在遇到 401/402/429/5xx 时自动停止保活以免报错或扣费。', '只在超长上下文（>50K）且经常停顿几分钟的会话中才划算，短对话无需开启。'],
    en: ['Prompt Cache Keep-Alive', 'Default OFF', '', 'Sends a tiny max_tokens=1 ping during idle pauses so cloud prefix caches stay warm.', 'Auto-stops on 401/402/429/5xx errors; strictly config-only with bounded LRU memory.', 'Only worthwhile for very long contexts (>50K) with frequent idle pauses.'],
  },
  hooks_rules: {
    zh: ['轻量化声明式规则中间件钩子', '零 eval 安全', 'ok', '在请求转发到上游之前，按简单声明规则自动改写模型名或剔除上游不兼容的参数字段（如 reasoning_effort）。', '采用纯 JSON 声明匹配，绝不执行 eval 或任意脚本代码，零安全风险。', '某个第三方渠道老是因为某个参数报 400 时，加一条 drop 规则就能立刻治好。'],
    en: ['Declarative Middleware Hooks', 'Zero eval', 'ok', 'Rewrites model names or strips unsupported fields (e.g. reasoning_effort) before forwarding.', 'Pure declarative JSON rules—never executes eval or arbitrary code.', 'Quick fix when an upstream channel rejects a specific request parameter with 400.'],
  },
  account_pool: {
    zh: ['多账号临期优先轮询池', '429 切号', 'accent', '给同一个提供商填入多个 API Key 或账号，组成自动轮询池。', '有临期额度的账号优先消耗；当主账号遇 429 限流时自动冷却并无缝切到池内下一个健康账号。', '有多个免费小号或不同到期日套餐包时非常实用。'],
    en: ['Multi-Account Rotation Pool', '429 failover', 'accent', 'Pools multiple API keys per provider with automatic health tracking.', 'Drains earliest-expiring accounts first and rotates away from 429 rate-limited keys.', 'Useful if you maintain multiple keys or staggered credit bundles.'],
  },
  quota_drainer: {
    zh: ['临期额度闲时批处理排空器', '防作废', 'accent', '把不着急的批处理任务（总结文档、生成测试、整理代码清单）先排进队列，趁临期积分作废前自动跑完。', '宁可把快过期的额度用来做有用杂活，也不让它在零点白白清零。', '经常剩临期额度用不完时可以备几个常规任务在队列里。'],
    en: ['Idle-Time Quota Drainer', 'Anti-waste', 'accent', 'Queues low-priority batch prompts to run automatically before expiring credits vanish.', 'Turns soon-to-expire quota into useful work instead of letting it expire at zero.', 'Queue routine summaries or test-generation tasks here.'],
  },

  // ── 诊断页 ──
  health_check: {
    zh: ['健康体检与能力实测探针', '一键排查', 'ok', '自动给网关运行态、密钥安全、吊销残留、渠道健康打分，并支持一键复制脱敏诊断报告发给别人排查。', '展开后还能用「模型能力实测探针」真实测试某个模型是否支持 Tools、JSON 模式、流式用量与思考字段。', '遇到奇怪报错时先点「立即体检」看哪一项亮红/黄灯。'],
    en: ['Health Check & Capability Probe', 'Diagnostics', 'ok', 'Scores gateway health, key safety, and leftover revoked entries; exports a redacted bundle.', 'Includes a live probe for Tools, JSON mode, stream usage, reasoning support, and TTFT.', 'Run Check now first whenever routing or syncing behaves unexpectedly.'],
  },
  gateway_trace: {
    zh: ['最近 30 次网关请求实时流水', '零隐私内存', 'ok', '实时展示最近 30 次经本机网关转发的请求状态码、TTFT 首字耗时、Token 入/缓/出与切流标签。', '仅存于纯内存环形队列，绝不记录聊天正文，重启 DSH 立即清空。', '对话卡顿、命中率不对或想知道有没有走临期切流时，直接看这里。'],
    en: ['Live Gateway Trace (Last 30)', 'RAM only', 'ok', 'Streams status codes, TTFT, total latency, prompt/cached/output tokens, and failover tags.', 'Pure in-memory ring buffer—no message bodies stored; cleared on restart.', 'Best place to verify cache hits, routing decisions, and latency spikes.'],
  },
  kv_inspector: {
    zh: ['KV 缓存打穿定位器', '零正文定位', 'ok', '用分段哈希对比相邻两轮请求的前缀变化，精确告诉你到底是 system、tools 还是哪一条历史被改动导致缓存失效。', '只保存哈希摘要不保存原文，不泄露任何隐私内容。', '如果上面流水里发现缓存命中率骤降，点开这里看具体是哪一段破了缓存。'],
    en: ['KV Cache Breakpoint Inspector', 'Zero-text', 'ok', 'Compares segmented prefix hashes across turns to pinpoint whether system, tools, or history mutated.', 'Stores hashes only—never stores raw message content.', 'Open this whenever your prompt cache hit rate suddenly drops.'],
  },
  model_arena: {
    zh: ['本机模型赛马场 / 同屏基准测试台', '并发对比', 'accent', '用同一道测试题并发请求 2–4 个已接入模型，同屏对比 TTFT 首字延迟、生成速度（tok/s）、总耗时与回答预览。', '测出满意的模型后，可一键应用到 smart/coding 或双模型编排执行轨。', '新接入渠道或不确定哪个低倍率模型更快更稳时拿它对比一下。'],
    en: ['Local Model Arena', 'Benchmark', 'accent', 'Runs the same prompt concurrently against 2–4 connected models to compare TTFT, tok/s, and output.', 'One-click apply the winner to smart/coding or the orchestrator executor lane.', 'Great for comparing newly added or low-rate models objectively.'],
  },
  trace_replay: {
    zh: ['临时内存请求回放沙盒', '默认关闭', 'warn', '排错专用：仅在开启录制期间把最近最多 5 条完整请求暂存在内存中，方便换不同模型重跑对比效果。', '默认严格关闭，绝不落盘；重启 DSH 或手动点「清空」立刻销毁。', '平时保持关闭，只有复现某个难查的模型 Bug 时才临时打开几分钟。'],
    en: ['In-Memory Trace Replay Sandbox', 'Default OFF', 'warn', 'While enabled, keeps up to the last 5 requests strictly in RAM so you can replay them on other models.', 'Never written to disk; wiped on restart or Clear.', 'Keep OFF during normal use; enable only while actively debugging a model issue.'],
  },
}

export function getUiGlossary (en = false) {
  const out = {}
  const idx = en ? 'en' : 'zh'
  for (const [k, v] of Object.entries(ENTRIES)) {
    const [title, tag, tagTone, summary, detail, advice] = v[idx] || v.zh
    out[k] = { title, tag, tagTone, summary, detail, advice }
  }
  return out
}
