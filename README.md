# 模型提供商中心（dsh-model-providers）

**DSH 模型提供中心** — 零依赖、一站式管理可接入 DSH 的全部模型提供商：开关来源、账号登录、API Key 管理、模型与上下文挑选、倍率与实时积分展示、双模型编排、视觉桥接（3 层 13 引擎）、联网搜索（4 层 77 引擎）、全链路 Token 节省（含前缀缓存盈亏保护与 CoD 档位）、Codex 单 API 聚合导入、用量统计与每日签到。

- **当前版本**：`v1.26.2`（[GitHub Releases](https://github.com/peng533-w/dsh-model-providers/releases/tag/v1.26.2)）
- **依赖**：零 npm 运行依赖（Node.js `>= 20`，DSH `>= 0.2.3`，仅用内置模块与纯 JS 实现）
- **覆盖规模**：53 家模型提供商、10 大本地/网页渠道、7 家引擎直连 OAuth 登录、**3 层 13 视觉/OCR 引擎**、**4 层 77 联网搜索引擎**
- **质量验证**：10 套核心回归测试全部通过（`token-saver` 25/0、`web-bridge` 12/0、`vision-bridge` 28/0、`vision-engines` 11/0、`orchestrator` 54/0、`providers-qoder` 17/0、`gateway-route` 10/0、`usage-realtime` 20/0、`security` 22/0、`smoke` 70/0）+ 基于 OWASP ASVS / CWE Top 25 / NIST SSDF / ISO 25010 的自动化审查 **382 大类 / 2,368 小类 / 1,212,601 项通过（0 失败）**

---

## 核心功能介绍

### 1. 统一提供商中心与模型管理
- **国内 / 国际分组与「测试中」折叠开关**：列表按国内/国际分区展示，10 家测试中渠道（`codearts`、`workbuddy`、`officeace`、`lobsterai`、`qwenwork`、`qoder`、`meoo`、`trae`、`doubao`、`xiaohuanxiong`）自动标注 `（测试中）`，默认收起在国内供应商列表右上角的 **「已隐藏（10）」** 开关内（偏好持久化在 `localStorage`）。
- **统一卡片与模型页**：每张卡片展示 **账号 / 模型 / 积分 / 可用状态** 与启用开关；模型页支持搜索、按国内/国际与「已通过」筛选、单模与批量测速、失败原因简短标签、最大上下文覆盖下拉（默认使用模型最大上下文），以及 **倍率展示**（如 `0.18x`、`0.79x`）。
- **自动写回 DSH 服务商**：开启后自动将 `dsh-model-*` 服务商同步至 `cordis.patch.yml`（保留换行符、先备份、`0600` 权限，国内组排在国际组前），关闭即自动移除且不影响非托管配置。

### 2. 内置回环 OpenAI 兼容网关（`127.0.0.1:9934`）
- 仅监听本机回环地址，自动生成/复用 `DSH_MODEL_API_KEY` 并做 `timingSafeEqual` 鉴权，支持热读取轮换后的密钥。
- 提供 `/v1/models`、`/v1/chat/completions`（SSE 透传 + 非流式遇 SSE 自动聚合）、`/v1/responses`（Responses ⇄ Chat Completions 无损互转）。
- 严格区分国内/国际站点与大小写，独立账号路由（`account-agent`）fail-closed 隔离。

### 3. 双模型编排（Orchestrator · 可选页签）
- **规划 + 执行双模型分工**：强推理模型只读调研并制定计划，快速低倍率模型按计划执行改代码与跑测试，降低高倍率积分浪费。
- **规划期只读护栏**：拦截写入/编辑/替换/删除/发布等修改类工具；Shell 护栏在命令位置校验修改动词（不误拦 `cat README.md` / `type README.md` / `rg "Set-Content"`），同时拦截 `curl | sh`、下载写盘、`find -delete`、`xargs rm`、`-exec rm`、`$(rm ...)` 及 `bash -c` / `cmd /c` 子壳写入。
- **配置与状态提示**：支持推荐配对、预设管理（上限 20）、输入框左侧/右侧悬浮芯片开关，以及顶部/标题/底部吸底栏实时保存状态提示（`保存中…` / `● 未保存` / `✓ 已保存 HH:MM:SS`）。

### 4. 视觉桥接（Vision Bridge · 3 层 13 引擎 + 可选页签）
- **三槽位主备策略**：**主·粗读（快）** + **主·细读（慢）** + **备用秒切（Fallback）**，让纯文本模型也能看图并按复杂度选择识图精度。
- **3 层 13 个扩展视觉/OCR 引擎**（`core/vision-engines.js`）：本机/免费（`win_ocr`、`tesseract`、`ocr_space`）、自建/局域网（`ollama_vision`、`paddle_ocr`、`custom_openai_vision`，受内网开关守卫）、BYOK 云端（`zhipu_vlm`、`siliconflow_vlm`、`dashscope_vlm`、`openrouter_vlm`、`gemini_vlm`、`baidu_ocr`、`tencent_ocr`，自动复用 `secrets.json` 密钥）。
- **省流开关**：内置 **OCR 优先混合模式**（`ocrFirstHybrid`，文字/报错截图先走本机 0 Token OCR，图表/颜色/布局提问自动回退 VLM）与 **入站大图缩放压缩**（`compressImages`，保留原始 SHA-256 缓存键）。
- **故障冷却与零浪费秒切**：上游返回 `11128` / `401` / `403` / `404` 冷却 180 秒，5xx / `429` / 超时冷却 60 秒；冷却期内直接跳过故障主模型，由备用模型立刻接上，支持手动「重置冷却」。
- **双层缓存与按需追问**：按图片内容 SHA-256 + `detail`（`fast`/`deep`）分别缓存描述以保护多轮 KV Cache；提供 `dmp_inspect_image` 工具供主模型按需追问细节；支持对话框底下「识图」胶囊独立显隐开关（`showChip`）。
- **特征推荐与 SSE 兼容**：内置 3 档特征推荐卡片（两级「供应商 → 模型」选择 + `⇄ 互换粗/细` / `⇄ 互换主/备`）；兼容上游非流式请求返回 `text/event-stream` 响应及中文错误信息提取（如 `displayTips.zh`）。

### 4.1 联网搜索（Web Search · 4 层 77 引擎 + 可选页签）
- **4 层 77 个搜索引擎**（`core/web-bridge.js`）：开箱默认仅启用精简主力链（`bing`、`duckduckgo`、`exa_mcp`、`github`、`wikipedia` + 已填 BYOK 密钥自动优先），保持低延迟与高命中：
  - 第 1 层（18 个）：免 Key 网页引擎（Bing / DuckDuckGo HTML+Lite / 搜狗 / 百度 / 360 / Brave Web / Marginalia / Yandex / 神马 / Wiby / Yahoo / Ecosia / 今日头条等）。
  - 第 2 层（37 个）：官方开放 JSON/Atom API（GitHub / Wikipedia / arXiv / OpenAlex / Crossref / Semantic Scholar / PubMed / DBLP / StackExchange / HN / npm / PyPI / crates.io / Maven / NuGet / RubyGems / pub.dev / Hex / Packagist / Docker Hub / B站等，默认关闭、可经 `platform` 直接定向调用）。
  - 第 3 层（8 个）：元搜索与 MCP（Exa 公开 MCP、SearXNG、Whoogle、LibreX、4get 及 3 个自定义 MCP 槽位）。
  - 第 4 层（14 个）：BYOK 商业搜索 API（智谱 / 博查 / Tavily / Brave / Exa / Serper / 秘塔 / 千帆 V2 / LangSearch / Firecrawl / Linkup / You.com / Perplexity / SerpAPI）。
- **省积分抓取与安全防护**：逐跳 SSRF 校验 + HTML→Markdown + 本地 **BM25 提取式预压缩**（`extractivePrecompress`，零对话前缀缓存反噬）+ `dmp_web_fetch` 批量 `urls[]`（最多 5 页合并为单次低价摘要模型调用）；支持对话框底下「搜索」胶囊独立显隐开关（`showChip`）。

### 4.2 全链路 Token 节省（Token Saver · 可选页签）
- **6 项省流能力 + 3 阶段工具精简流水线**（`core/token-saver.js`，零第三方依赖，激进改写项默认全关）：RTK 风格 CLI/工具日志预压缩（新尾部零缓存代价压缩并字节级重放）、Repo Map 轻量符号索引工具 `dmp_repo_map`、LLMLingua 风格零 LLM BM25 提取压缩、Observation Masking（**分块锚点** / 滑窗）旧输出折叠、静态字节稳定表达/思考模式（`off` / `concise` / `caveman` / `cod` 草稿思考）、本地事实型外部记忆工具 `dmp_fact_memo`；工具精简支持 **独立前缀过滤 → 独立按需休眠代理（`dmp_tool_search` / 网关透明还原 `dmp_tool_call`）→ Schema 说明书瘦身（关闭 / 压缩顶层描述 / 深度无损瘦身，互斥三选一）**。
- **网关 Compact 检查点与双模型编排联动**：内置独立于宿主原生 `/compact` 的网关历史压缩检查点（预览、锚定重放、一键撤销、可选自动压缩）；`orchLinkEnabled` 按模型分轨追踪 KV 缓存指纹，避免 `Plan↔Exec` 预期切换误报前缀变动，并在冷轨首次进入时顺带执行待处理的旧输出折叠。
- **统计持久化、零原文占用率画像与名词解释**：`token-saver-stats.json` 持久化累计节省 Token 数量与百分比（重启/升级不清零）；新增纯数值、零原文的 **「历史占用率分析 & 针对性优化」** 卡片（堆叠占比条、零使用高占用 MCP 一键过滤、排序优化建议）；内置 22 词条悬停预览/点击固定通俗解释浮窗与 13 类风险操作开启前确认框；对话框底下「省流」胶囊独立开关 **`showChip` 默认关闭**。
- **前缀缓存盈亏保护与低打扰提醒**：内置 `evaluateCacheBreakEven` 守卫（高缓存命中长会话下追溯折叠回本过慢时自动拦截，前缀已重置时顺势搭便车折叠）；提供 `MEMORY.md`/规则文件只读审计、可选轻量复杂度路由建议（只提示不自动切模型）、以及带冷却节流的长对话与前缀变动提醒。

### 5. 导入到 Codex（可选开关 · 独立页签）
- 默认隐藏，可在 **诊断** 页按需打开；开启后在「诊断」前独立展示 **「导入到 Codex」** 页签。
- 通过单个本地回环网关地址将插件全部已接入服务商一键导入 `~/.codex/config.toml`（`wire_api = "responses"`），保留原有配置并支持一键回滚。
- 支持 **GPT 模型槽位映射**（按版本降序排列、两级「先选供应商再选模型」、展示倍率与上下文）、**思考强度映射**（默认及手动逐档覆盖），以及 Windows **`NO_PROXY` 本机回环检测与一键无损追加**。

### 6. 用量统计、积分实时更新与「减少积分浪费」
- **即时积分胶囊（`CreditChip`）**：对话框底部积分胶囊在切换模型时立即联动刷新（`dmp:active-model-changed` + `GET /credit/current?provider=&model=`），切换中显示 `…` 指示，避免旧余额残留。
- **全局与分供应商用量**：支持 `1h / 1d / 7d / 30d / 12w / 12m / all` 多档时间窗口、按小时/天/周聚合、缓存命中率统计；旁路采集器采用双缓冲防抖原子写入 `stats.json`，并兼容只读 SQLite 账本降级。
- **减少积分浪费**：按剩余积分与到期时间计算到期压力和日均消耗缺口，给出优先消耗建议。

### 7. 渠道登录、官方账号对话与每日签到
- **8 个独立登录渠道（一主一备双槽位）**：`trae`、`codearts`、`qoder`、`officeace`、`workbuddy`、`meoo`、`qwenwork`、`xiaohuanxiong`（另支持 `lobsterai`、`doubao` 与自定义兼容服务），支持主备切换、客户端唤起与只读本机浏览器登录态扫描（不绕过 Chromium `v20` 加密）。
- **7 家引擎直连官方 OAuth 登录**：`codex`、`kimi`、`xai`、`meta`（设备码）与 `claude`、`antigravity`、`devin`（回调/授权码粘贴）。
- **4 家官方账号对话**：千问办公 / 豆包工作（官方 OAuth2 OpenAPI），Trae / Qoder（本机官方 CLI ACP 通道），详见 [四家账号对话接入指南](docs/account-chat.md)。
- **每日签到与自动化**：支持 `trae`、`workbuddy`、`codearts`、`qoder`、`officeace` 按供应商独立开关与定时签到（含可选 Trae 独立设备号、WorkBuddy 成长中心、引擎 OAuth 安全续期）。

### 8. 安全防护与可靠性
- **SSRF 出站护栏（`core/net-guard.js`）**：校验 `http`/`https` 协议、拒绝 URL 内嵌凭据、DNS 解析校验公网地址，拦截全部 IPv4 私网/环回/CGNAT/链路本地/元数据、混淆 IP、空白 host 及 IPv6 非全球单播/前导零文档地址（`2001:0db8::`）/映射地址（`::ffff:*`）。
- **最小权限白名单网关（`index.js` `ALLOW`）**：仅放行明确声明的 HTTP 方法与路径正则，阻断路径穿越、控制字符与异常查询串。
- **原子存储与防崩溃**：跨进程文件锁 + 临时文件原子替换（POSIX `0600`）；`yaml-lite` 严格键名与数字样转义并与 `js-yaml` 对齐；Snappy 解压防 32 位符号溢出；密钥与凭据绝不硬编码进仓库或日志。

---

## 安装与快速上手

### 方式一：从 GitHub Release 安装（推荐）

前往 [Releases](https://github.com/peng533-w/dsh-model-providers/releases/tag/v1.26.2) 下载 `dsh-model-providers-1.26.2.tgz`，在你的 DSH profile 中执行安装：

```bash
npm install ./dsh-model-providers-1.26.2.tgz
```

然后在 profile 的 `package.json` → `dsh.profile.bundles` 末尾加入 `"dsh-model-providers"`，完全退出并重启 DSH。

### 方式二：本地源码挂载

在 profile 的 `package.json` 中：

1. `dependencies` 加入 `"dsh-model-providers": "link:<本插件绝对路径>"`（或 `file:`）。
2. `dsh.profile.bundles` 末尾加入 `"dsh-model-providers"`。
3. 重启 DSH 后在 **设置 → 模型提供商中心** 即可使用。

> 注：`dsh.profile.bundles` 与 `cordis.patch.yml` 里的 `- insert: - id: dsh-model-providers` 二选一，**不要同时添加**，避免 Loader 报「多源冲突」。

### 回滚 / 卸载

从 `dsh.profile.bundles` 移除 `"dsh-model-providers"` 并重启即可；如曾开启「自动写回 DSH 服务商」或「导入到 Codex」，建议先在界面关闭/取消同步以自动还原 `cordis.patch.yml` 与 `~/.codex/config.toml`。

---

## 环境变量说明（均可选）

| 变量 | 用途 |
|---|---|
| `DMP_AG_CLIENT_ID` / `DMP_AG_CLIENT_SECRET` | Antigravity OAuth 登录与续期凭据（仓库已移除硬编码，启用该项登录前需自行配置） |
| `DSH_MODEL_API_KEY` | 覆写内置回环网关鉴权 Key（不设则自动生成并保存至 `secrets.json`） |
| `DMP_MEOO_AI_BASE` | 覆写秒悟 Meoo 生产兼容网关地址 |
| `TRAE_CDP_DISABLE=1` / `DSH_TRAE_CDP_DISABLE=1` | 显式禁用 Trae CDP 端口探测 |
| `TRAE_CDP_FORCE=1` | 强制挂载 `trae-cdp` 通道并在请求时自动拉起 Trae |
| `TRAE_BUSY_WAIT_MS` | Trae CDP 忙时短等上限（默认 `5000` ms） |

---

## 目录结构

| 路径 | 说明 |
|---|---|
| `index.js` | 宿主端入口：插件挂载、鉴权与路由白名单（`ALLOW`） |
| `client.js` | 前端设置页与对话框悬浮芯片（Providers / 编排 / 视觉桥接 / 联网搜索 / Token节省 / Codex / 用量 / 诊断） |
| `channels.js` | 渠道访问：各供应商 API 签名、登录、多账号与签到 |
| `core/control.js` | 本地控制 API 路由核心 |
| `core/local-gateway.js` | 内置回环 OpenAI 兼容网关与模型归一化 |
| `core/orchestrator.js` | 双模型编排状态机与只读规划护栏（含命令替换拦截与省流开关） |
| `core/vision-bridge.js` / `core/vision-engines.js` | 三槽位视觉桥接、OCR 优先/压缩与 3 层 13 扩展视觉/OCR 引擎 |
| `core/web-bridge.js` | 4 层 77 搜索引擎、SSRF 护栏、BM25 预压缩与批量合并摘要 |
| `core/token-saver.js` | 全链路 Token 节省引擎（RTK / 提取压缩 / 分块折叠 / 缓存盈亏守卫 / CoD / Repo Map / 事实记忆） |
| `core/codex-sync.js` / `core/responses-adapter.js` | Codex 单 API 聚合导入、`NO_PROXY` 与 Responses ⇄ Chat 适配 |
| `core/dsh-sync.js` / `core/engine-config.js` / `core/yaml-lite.js` | `cordis.patch.yml` 与 `engine.yaml` 同步与轻量 YAML 读写 |
| `core/insights.js` / `core/gateway-usage.js` / `core/usage-ledger.js` | 用量统计、积分压力分析与 SQLite 账本读取 |
| `core/net-guard.js` / `core/store.js` / `core/dpapi.js` | SSRF 护栏、文件锁原子存储与 DPAPI/AES-GCM 解密 |
| `core/providers/` | 千问办公 / Trae / Qoder / Meoo / Trae CDP 直连与快照适配器 |
| `docs/account-chat.md` | 四家官方账号对话接入指南 |
| `locale/` | 多语言（zh / en） |
| `tests/` | 单元测试、安全回归与大规模模糊审计套件 |
| `cordis.patch.yml` | Bundle patch（`insert: id dsh-model-providers`） |

## 测试

测试由 `tests/run.mjs` 统一调度：显式清单、串行子进程、每项独立超时，只以退出码判定成败；未在清单中分类的 `tests/*.mjs` 会直接拒绝运行。

```bash
npm test                 # 默认：29 项隔离离线回归（不读本机凭据、不访问外网）
npm run test:live        # 追加 4 项真机/真实凭据用例（本机 Trae、签到、连通性等）
npm run test:stress      # 追加大规模审计与性能基准
npm run test:one -- smoke   # 只跑匹配的用例（--live / --stress 可叠加）
node tests/run.mjs --list   # 查看完整清单与分层
```

约定：

- 离线用例在临时 `DSH_HOME` / 模型目录中运行，并清除 `*_API_KEY`、`*_TOKEN`、`*_SECRET` 等真实凭据；
- live 用例保留真实环境，且需要本机应用或账号，CI/无头环境应当跳过；
- 任一选中用例非 0 退出、信号终止或超时，runner 汇总后退出 1。

---

## 版本更新记录

### 1.26.2
- **前端体积精简与冗余请求修复**（`scripts/build-client.mjs`、`client-src/06-tokensaver-diag-chips.js`、`client.js`）：
  - 升级 `slimSafeSpaces` 安全去除无歧义分隔符/运算符 `{}[](),;:?=<>!&|~^` 周围的可选水平空格（保护 `//`、`/*`、`*/`、`<!`、`?.`、`==`、`!=`、`<=`、`>=`、`&&`、`||` 与测试断言行），`joinSafeLines` 单行上限由 `2000` 提至 `4096`；`client.js` 从 `679,407 B` 降至 **`643,080 B`**（再减 **`36,327 B` / `-5.35%`**，总压缩率 `22.6%`）。
  - `GlobalTipCard` 在词库 `_gDict` 已加载时跳过重复 `ensureGlossary()` 并改用函数式更新；`CloudSyncCard` 修复 `load` 依赖 `[folder]` 导致输入路径时每敲一字就发 `GET /cloud-sync/status` 的问题。
- **稳定性与鲁棒性缺陷修复**（`core/store.js`、`core/local-gateway.js`）：
  - `withFileLock` 将 `else if (!txt)` 改为 `else if (!Number.isInteger(ownerPid) || ownerPid <= 0)`（保留 `> 30000ms` 保护期），修复非空损坏 `.lock` 文件（如断电写入的乱码/JSON）导致永久死锁的问题；`writeFileAtomic`/`writeBatchAtomic` 临时文件后缀改用 `crypto.randomBytes(6).toString('hex')`（消除 CWE-377 告警）。
  - 延迟响应头 SSE 流（`lazyMap` 与常规流式分支）在 `deferHeaders && !headersWritten` 时，如遇 `idleTimeoutMs`/`maxDurationMs` 中断或上游 0 字节断流，改为返回 `504` / `502` JSON 错误而非静默挂起客户端连接。
- **安全加固**（`core/security-redactor.js`、`core/local-gateway.js`、`core/inbound-guard.js`、`core/providers/declarative-cdp.js`）：
  - **脱敏护栏**：连接串正则由 `[^\s:@"'`]+:` 放宽为 `[^\s:@"'`]*:`，补齐无用户名仅密码的连接串脱敏（如 `redis://:password@host:6379/0`、`rediss://`、`mongodb://`、`amqp://`）。
  - **网关 URL 解析**：拒绝不以 `/` 开头、以 `//` 开头（如 `GET //keys`）或解析失败的 `req.url`，统一返回 `400 invalid_request_url`，不再静默回落 `/health`。
  - **入站注入护栏**：匹配前先剥离零宽/双向控制字符防止 `< 6` 字符绕过（保留原始 `hidden_unicode` 检测），并补齐中文指令覆盖模式（仍仅扫描 `tool`/`tool_result`）。
  - **Web-CDP 回环校验**：新增 `isLoopbackHost()` 剥离 IPv6 方括号并拦截 `[::1]`、`::1`、`0.0.0.0`、`127.*`，修复 Node.js `URL.hostname` 返回 `'[::1]'` 绕过原有判断的 SSRF 边界。
- **版本对齐**：同步 `package.json`、`client-src/01-shell-css.js`、`core/account-acp.js` `clientInfo.version` 至 `1.26.2`。

### 1.26.1
- **自动签到与 Qoder 领奖修复**（`core/control.js`、`channels.js`）：`isSettledCheckinState` 移除 `st === 'none'` 误判，避免「今日尚未执行」占位行跳过 WorkBuddy / CodeArts / Qoder 每日自动签到；`summarizeCheckinResult` 仅汇总成功/已签到账号奖励；`qoderCheckinRegion` 修复使用 `camp.campaignId || camp.id`（经 `encodeURIComponent`）与 `content-type: application/json`，失败时 `amount/credit` 归零并透传上游错误详情。
- **页签重组、默认开启与「已隐藏」国内非 API 归类**（`client-src/06-tokensaver-diag-chips.js`、`client-src/02-channels-providers.js`、`core/control.js`、`core/orchestrator.js`、`core/vision-bridge.js`、`core/web-bridge.js`）：
  - 在 `Token节省` 与 `诊断` 之间新增 **`路由`**、**`成本安全`**、**`网关增强`** 三个分类页签，将 `V126GatewaySuiteCard` 拆分为 5 张独立常显卡片；将 `实时流水` 归入 `网关增强`、`KV 缓存打穿定位器` 归入 `Token节省`、`模型赛马场` 归入 `路由`（`诊断` 页仅保留概览、`健康体检`、`请求回放沙盒`、失败记录、健康 JSON 与页签开关）。
  - 在 `诊断` 页为「路由 / 成本安全 / 网关增强」新增独立显隐开关（`showRoutingTab` / `showGuardTab` / `showGatewayTab`），并将原有 6 项可选功能/页签及新 3 项统一改为**默认开启**。
  - 原「导入到 Codex」页签改名为 **`外部工具接入`**（内部保留 `codex`/`showCodexTab` 兼容），并为 Codex 导入卡片增加 **`收起` / `展开配置`** 按钮。
  - 提供商页「已隐藏」开关默认改为开启，新增 `isHiddenProvider` 将国内非 API 接入渠道（`kimi`、`lmstudio`、`ollama`）一并归入隐藏列表（不误标「测试中」）。
- **全界面 `?` 悬停/点击解释浮窗（38 词条）**（`core/ui-glossary.js`、`core/routes/v126-routes.js`、`index.js`、`client-src/06-tokensaver-diag-chips.js`、`client-src/02-channels-providers.js`）：新增 `GET /ui/glossary` 下发双语词库与全局 `GlobalTipCard` / `gTerm` 组件，为全部卡片标题、智能路由复选框/模型组、隐私脱敏复选框及 `重复读文件智能去重` 补齐与 Token 节省页一致的蓝色虚线 `?` 浮窗解释（点击复选框旁 `?` 不会误切换勾选）。
- **全生态 AI 工具开箱即用升级**（`core/ecosystem-sync.js`、`core/routes/advanced-routes.js`、`client-src/04-checkin-usage-credit.js`）：
  - **Claude Code**：显式置空 `ANTHROPIC_API_KEY: ""` 消除与 `ANTHROPIC_AUTH_TOKEN` 冲突；
  - **Continue.dev**：同时生成新版 v1.x 原生 `~/.continue/config.yaml`（`schema: v1`）并移除私有 `_dmpManaged` 字段；
  - **Aider CLI**：同步生成/合并 `~/.aider.model.metadata.json` 并写入 `model-metadata-file` 消除未知模型告警；
  - **Roo Code**：按官方 `providerProfiles` Schema 写入并自动在 VS Code `settings.json`（JSONC 兼容）配置 `roo-cline.autoImportSettingsPath`；
  - **OpenCode CLI**：移除 `_dmpManaged`，补齐 `$schema`、模型 `limit` 与顶层默认 `model`；
  - **Gemini CLI**：改为写入官方原生 `~/.gemini/.env` 与 `settings.json` `security.auth.selectedType: "gemini-api-key"`；
  - 点击「一键接入」选择 `smart/*`（或 `roo-code`/`opencode`）且 `smartRouter` 未启用时自动开启兜底路由；全量保留 0600 备份与无损恢复。
- **声明式 Web-CDP 自动识别模板生成器**（`core/providers/declarative-cdp.js`、`core/routes/advanced-routes.js`、`index.js`、`client-src/06-tokensaver-diag-chips.js`）：新增 `POST /web-cdp/profiles/tabs`（剥离查询参数、仅回环公网标签）与 `POST /web-cdp/profiles/detect`（固定只读 DOM 探测、零 JS 注入、遇验证码返 `503 verify_required`），界面支持「扫描网页 → 自动生成 → 增删改」及操作小贴士提示。
- **版本对齐**：同步 `core/account-acp.js` `clientInfo.version` 至 `1.26.1`。

### 1.26.0
- **Google Gemini 原生协议桥**（`core/gemini-protocol.js`）：新增 `POST /v1beta/models/:model:generateContent` 与 `:streamGenerateContent`（含 `?alt=sse`），支持 `x-goog-api-key` 与 `?key=` 鉴权；完整互转 `systemInstruction`、`inlineData`、`functionCall`/`functionResponse`、`generationConfig`、`reasoning_content`（`thought: true`）、`usageMetadata` 及流式 SSE，并打标 `X-Dmp-Protocol: gemini-v1beta`。
- **Prompt Cache 温热保活器（默认关闭）**（`core/cache-keepalive.js`）：仅将配置落盘（`cache-keepalive.json`），绝不保存对话正文；内存 LRU 上限 16 会话/单条 512 KB，超过 `minPromptTokens` 且在白名单渠道内按 `ttlSec` 发送 `max_tokens: 1` 微型保活（遇 `401/402/429/5xx` 自动停机并清理）。
- **动态复杂度路由、缓存感知故障转移与加权分流**（`core/smart-router.js`、`core/model-aliases.js`）：新增 `smart/auto` 路由组与零 LLM 开销的 `classifyComplexity()`（输出 `X-Dmp-Auto-Tier`）；新增热缓存感知重试（遇 `429`/`503` 且热缓存达标时优先同渠退避重试并标记 `X-Dmp-Cache-Aware-Retry: 1`）；模型别名支持 `p1/m1@70,p2/m2@30` 加权灰度分流与会话粘性。
- **真实法币定价表与省钱账单**（`core/pricing-engine.js`）：内置常见模型离线 USD/1M 单价表，统计真实 USD/CNY 花费与缓存/免费池/Token Saver/子任务缓存累计省钱；支持同步 OpenRouter / LiteLLM 公开价格表（走 `guardOutboundUrl` + `redirect: 'error'` 防 SSRF）。
- **入站工具输出注入护栏（默认关闭）**（`core/inbound-guard.js`）：仅扫描 `role: 'tool'` 与 Anthropic `tool_result` 块，支持 `warn` / `wrap` / `block` 三档模式，零正文留存。
- **生态同步扩展与音视频端点透传**（`core/ecosystem-sync.js`、`core/local-gateway.js`）：新增 **Roo Code 模式级路由**、**OpenCode CLI**、**Gemini CLI** 一键同步与无损恢复；网关新增 `POST /v1/audio/transcriptions`（二进制安全 multipart 改写）与 `POST /v1/images/generations` 原生透传。
- **归一化 / SimHash 近似子任务缓存（默认关闭）**（`core/gateway-enhancements.js`）：严格限定 `temperature === 0` 且无工具/无视觉的纯问答子任务，支持空白/注释归一化匹配（`HIT-NORM`）与 64 位 unigram+bigram SimHash 近似匹配（`HIT-SIMHASH`）。
- **跨设备加密云盘目录同步与 Prometheus 指标**（`core/cloud-folder-sync.js`、`core/prometheus-metrics.js`）：复用 `scrypt + AES-256-GCM` 引擎实现 OneDrive/iCloud/Dropbox/Syncthing 本地目录原子推送/拉取；新增回环 `GET /metrics` 暴露请求计数、耗时/TTFT 直方图、Token 吞吐、缓存命中率、熔断状态与成本总额。
- **路由拆分、UI 与瘦身构建**：新增 `core/routes/v126-routes.js` 与诊断页可折叠 `V126GatewaySuiteCard`；`core/control.js` 保持 `5,550` 行（`< 5,630`）；`scripts/build-client.mjs` 新增词法安全 `slimSafeSpaces`，`client.js` 由 `814,620 B` 瘦身至 `675,659 B`（`-17.1%`）。
- **验证**：全量离线测试套件 34 组全部通过（`34 passed, 0 failed, 0 timed out`，含 `v126-features.mjs` 12/0），全仓库 0 BOM / 0 NUL。

### 1.25.0
- **模型别名与通配符回退链**（`core/model-aliases.js`）：支持虚拟别名与 glob 匹配（如 `claude-3-5-*`、`gpt-4o*`）、多目标故障回退链，覆盖 `/v1/chat/completions`、`/v1/messages`、`/v1/responses`、`/v1/embeddings`、`/v1/rerank`，暴露于 `/v1/models` 并在响应头返回 `X-Dmp-Model-Alias`。
- **响应结构自动修复护盾**（`core/response-repair.js`）：上游不兼容 `response_format` / `json_schema` 报 400 时自动降级重试，并自动清理 Markdown 围栏 JSON 与残缺 `tool_calls.function.arguments`（`X-Dmp-Repaired`，合法 JSON 零改动）。
- **按需能力探测与并发请求合并**（`core/capability-probe.js`、`core/gateway-enhancements.js`）：新增 `POST /models/probe-capabilities` 实测 `chat`/`tools`/`jsonMode`/`streamUsage`/`reasoning`/`vision`/`ttftMs` 并接入智能路由；`subTaskCache` 新增同键在途并发合并（`X-Dmp-Subtask-Coalesced: 1`）。
- **豆包网页版 CDP 通道与统一 CDP 层**（`core/providers/doubao-cdp.js`、`core/providers/doubao-dom.js`、`core/providers/doubao-attachments.js`、`core/cdp-ws.js`）：新增零依赖纯 Node RFC 6455 回环 WebSocket 兼容层（真正满足 `engines.node >= 20`），统一 CDP JSON-RPC 与 `sessionId` 会话管理。
- **多 Key 限额、全量审计修复与体检诊断**（`core/gateway-keys.js`、`core/control.js`）：统一多 Key SHA-256 哈希存储、按供应商 `scopes` 与 RPM/日请求/日 Token 限额、热轮换与吊销同步清理 `engine.yaml`；新增一键深度体检（`GET /diagnostics/health-check`）、零密钥脱敏诊断包（`GET /diagnostics/bundle`）及两轮全仓库深度审计修复。
- **前端安全瘦身构建**：`scripts/build-client.mjs` 新增保守 CSS 压缩与安全拼行，`client.js` 由 `807,466 B` 瘦身至 `678,950 B`（`-15.9%`）。
- **验证**：全量离线测试套件 33 组全部通过（`33 passed, 0 failed`，含 `audit-fixes-v125` 19/0、`doubao-cdp` 23/0、`next-wave-11`、`next-gen-enhancements` 等），全仓库 0 BOM / 0 NUL。

### 1.24.0
- **智能兜底模型组（`smart/*`）**：内置 `smart/coding`、`smart/daily`、`smart/free` 虚拟路由组，支持首包前 429/401/402/5xx 无感故障转移、会话粘性保 KV 缓存（仅存 SHA-256 指纹），以及临期积分优先 / `0x` 免费兜底与编排/视觉一键联动（`POST /smart-router/apply-synergy`）。
- **原生 Anthropic `/v1/messages` 协议桥与缓存断点**：支持 `x-api-key` 鉴权、非流式 JSON 与 SSE 流式无损转换；自动注入 `cache_control: { type: 'ephemeral' }` 断点（Anthropic 最多 4 个、兼容 OpenAI 服务商最多 2 个）。
- **网关实时诊断流水与加密备份**：新增最近 30 次请求纯内存环形诊断队列（零正文留存、错误脱敏）；新增配置导出 / `scrypt + AES-256-GCM` 全量加密备份与原子恢复（保留目标机原有 `gatewayKey`，防御原型链污染）。前端「诊断」页同步挂载对应管理卡片。
- **插件市场合规（DSH `>= 0.2.3`）**：`package.json` 声明 `engines.dsh: ">=0.2.3"` 并保持零运行依赖；`index.js` 新增 `evaluateHostAdmission`，同时兼容新版 `connection.admit(req)` 与旧版 `connection.requestRejection(req)`。
- **渠道扩充与韧性优化**：新增商汤小浣熊、Comate、GitHub Copilot（Device Code OAuth）、Kiro 干净室适配器与 32 项目录条目；Trae 错误分类/工具解包/企业与缓存回填增强；网易有道龙虾每日签到与 WorkBuddy 成长自动点亮；实时积分/用量刷新修复；`POST /channels/load-batch`（30s 缓存 + 5m SWR）；`core/routes/` 路由拆分与 `client-src/` 模块化安全瘦身构建（`client.js` **693,815 B → 586,663 B，-15.4%**）。
- **验证**：`all-four-optimizations`（13/0）、`provider-optimizations`（11/0）、`new-providers`（9/0）、`trae-enhancements`（28/0）、`security`（22/0）、`core-perf`（15/0）、`comprehensive-audit`（2,214/0）、`smoke`（70/0）、`lobsterai-checkin`（8/0）、`xiaohuanxiong`（16/0）全部通过。

### 1.23.1
- **纯问答前置直连执行模型（`qaDirectToExecutor`，默认关闭）**：在 `双模型编排 → 策略与安全护栏` 新增保守规则分流开关，请求进入规划模型前将明确纯问答/问候/概念解释直接路由到低倍率执行模型并注入专用精简直答提示词（保留 `dmp_enter_plan_mode` 交回能力，`turn/end` 自动重置，编排胶囊显示 `直答`/`QA`）；开启前弹窗及栏内常驻说明明确列出 4 项代价（误判重跑、KV 缓存冷启动、跳过规划期只读硬拦截、直答提示词前缀差异）。
- **修复启动/重载 `9934` 瞬时 `502 ECONNREFUSED` 竞态**：`index.js` 改为并行启动 `localGateway.start()` 与 `refreshProviderSnapshot()`，先用磁盘快照立即绑定 `127.0.0.1:9934`，后台刷新快照并经 `onStoreWrite` 自动清空网关缓存。
- **界面标题调整**：插件面板内版本号左侧主标题改为英文插件名 `dsh-model-providers`。
- **验证**：`orchestrator`（64/0）、`token-saver`（25/0）、`gateway-route`（10/0）、`smoke`（70/0）全部通过。

### 1.23.0
- **推荐卡片多候选轮换 + 显示修复**：`双模型编排`、`视觉桥接` 与 `联网搜索`（摘要模型）的推荐卡片全部升级为多组去重候选（最多 8/8/6 组），支持**连点同一卡片切换**、**「换一批」**按钮、`1/N` 角标与当前选中高亮；修复编排推荐重复显示倍率（如 `1.83x (1.83x)`）与副标题单行截断问题；修正视觉「高精旗舰」角标改为展示细读倍率。
- **3 阶段可叠加工具精简流水线（兼容旧 `toolPruneMode`）**：
  - 独立开关 **`按前缀过滤 MCP`**（优先级最高，先整组剔除，且硬保护 `dmp_tool_search`/`dmp_tool_call`）；
  - 独立开关 **`按需休眠代理`（Deferred Tools）**：工具总数 ≥ 阈值时将非核心工具收敛成按前缀分组的极简清单，并在 `core/local-gateway.js` 内静默处理 `dmp_tool_search`（最多 2 跳）及在 **JSON / SSE 流式出口**透明还原 `dmp_tool_call` 为原生 `tool_calls`（170 工具字节减少 >85%）；
  - 互斥三选一 **Schema 说明书瘦身**（`关闭` / `压缩顶层描述` / `深度无损瘦身`，递归剔除 `title`/`examples`/`$comment` 等冗余字段，170 工具削减 >40%）。
- **网关内置 Compact 历史检查点**：新增 `GET /token-saver/compact/preview`、`POST /token-saver/compact/run`、`POST /token-saver/compact/clear`；独立于宿主原生 `/compact`（即使 `billion-context` 等禁用 `command-compact` 仍可用），支持预览省流与回本轮数、锚定重放、本地提取兜底、一键撤销与 `省流` 胶囊快捷按钮。
- **双模型编排分轨联动（`orchLinkEnabled`）**：`core/orchestrator.js` 暴露只读路由上下文，`core/token-saver.js` 按模型分轨维护 KV 缓存哈希，消除 `Planner ↔ Executor` 预期切换导致的「前缀变动」误报，并在进入执行模型冷轨时顺带执行待处理的旧输出折叠。
- **统计持久化、节省百分比与零原文占用率画像**：新增 `token-saver-stats.json` 持久化（防重启/升级清零），界面与胶囊同步显示 **节省数量 + 累计/最近一轮百分比**；新增 **`历史占用率分析 & 针对性优化`** 卡片与 `POST /token-saver/profile/clear`（仅存纯数值占比与分组调用计数，零原文落盘）。
- **22 词条通俗名词解释浮窗**：`Token 节省` 页内全部专业名词支持悬停预览 + 点击固定浮窗解释，并在顶部明确标注仅本机网关生效范围说明。
- **效率、I/O 与体积优化**：`core/store.js` 跳过 `keepBak: false` 写入时的多余读盘与 `.bak` chmod；`core/token-saver.js` 引入无分配 `estimateJsonChars` / 双 32 位 FNV-1a `hashJsonFast` 与 16 槽有界 LRU 缓存（`buildLazyToolProxy` **1.9×**、`analyzeAndRewriteChatPayload` **1.22×**、`analyzeTools` **1.22×**，紧凑 JSON 持久化体积 **-36.9%**）；`core/local-gateway.js` 新增 1.5s TTL 快照快路径（零 `statSync`）；`client.js` 缓存风险/词条表并消除 `liveProviderProp` 存在时的冗余 4s DOM 定时器。
- **验证**：`token-saver`（25/0）、`orchestrator`（54/0）、`vision-bridge`（28/0）、`web-bridge`（12/0）、`gateway-route`（10/0）、`security`（22/0）、`smoke`（70/0）全部通过；自动化审查 **382 大类 / 2,368 小类 / 1,212,601 项通过（0 失败）**。

### 1.22.1
- **运行时效率与响应速度优化**：
  - `core/token-saver.js`：默认关闭改写态跳过全消息 SHA-256 并复用 `decision.nextHashes`（`48.8 ms → 7.7 ms`，**6.3×**）；`analyzeTools` 增加 `WeakMap` 字节长度缓存（`54.8 ms → 8.5 ms`，**6.4×**）；`pruneToolDefinitions` 移除无差别 `structuredClone` 与全数组重序列化（`113.1 ms → 20.4 ms`，**5.5×**）；预编译全局正则（**1.4×**）；`sessions` Map 增设 64 条 LRU 上限，`foldOldToolOutputs` 改为延迟拷贝。
  - `client.js`：`readModelText()` 缓存命中节点并仅扫描 `button,[role="button"]`（消除长对话每秒遍历全页 `div/span` 卡顿）；`CreditChip` 兜底轮询降频至 `15s` API / `4s` DOM（空闲请求 **-60%**，模型切换仍由事件即时驱动）。
  - `core/local-gateway.js`：`ensureGatewayKey` 移除多余的 `existsSync` syscall。
  - `channels.js`：行尾规范化为 `LF`（体积 **`-3,290 B`**）。
- **验证**：10 套核心回归测试全部通过；OWASP ASVS / CWE Top 25 / NIST SSDF / ISO 25010 自动化审查 **382 大类 / 2,362 小类 / 1,167,889 项通过（0 失败）**。

### 1.22.0
- **全链路 Token 节省（`Token节省` 页签 + 可选 `省流` 胶囊）**：新增 `core/token-saver.js`，涵盖 RTK 风格日志预压缩、LLMLingua 风格零 LLM 提取压缩、Observation Masking（**分块锚点** / 滑窗）、**前缀缓存盈亏保护**（`evaluateCacheBreakEven`，支持前缀重置时搭便车折叠与新尾部零代价重放）、`concise / caveman / cod` 静态表达/思考模式、`dmp_repo_map`、`dmp_fact_memo`、工具 Schema 分组统计与精简、`MEMORY.md`/规则只读审计、可选复杂度路由建议及带冷却节流的 `/compact` 与前缀变动提醒；界面内置成本分析对比表与 11 类风险操作开启前确认弹窗，`省流` 胶囊（`showChip`）默认关闭。
- **三大模块内置省流开关与显隐控制**：双模型编排新增 `autoTierRouting` / `compactHandoff` / `dynamicEffort`；视觉桥接新增 `ocrFirstHybrid` / `compressImages`；联网搜索新增 `extractivePrecompress` 与 `fetchPagesBatch`（最多 5 页合并单次摘要）。四个胶囊（编排 / 识图 / 搜索 / 省流）均在各自页面新增独立 `showChip` 显隐开关（编排/识图/搜索默认开，省流默认关）；`CreditChip` 在供应商未返回余额字段时给出清晰提示。
- **联网搜索扩充至 4 层 77 引擎**：新增 `core/web-bridge.js`（18 免 Key 网页 + 37 官方开放 API + 8 元搜索/MCP + 14 BYOK，默认精简主力链保持低延迟），并修复 `dmp_web_search` schema 含 `minimum`/`maximum` 导致 `@deepseek-ai/dsh-tools` 挂载失败的问题。
- **视觉桥接扩充 3 层 13 视觉/OCR 引擎**：新增 `core/vision-engines.js`（含 SSRF/WHATWG IPv6 hex 映射防护、环境变量传参、临时文件清理、百度 OAuth 缓存与腾讯云 TC3 签名）。
- **编排状态指示与安全加固**：对话框「编排」胶囊新增复核/告警琥珀态（2.5s 轮询）；修复 `core/providers/qoder.js` SSE `403`/`10605` 排队限流被误判为 `AUTH` 及首包前误写 `200` 的问题；修复 **`core/orchestrator.js` 规划期只读 Shell 护栏命令替换绕过（CWE-78）**，拒绝单引号外任意 `$(` 与反引号；优化 `classifyPromptComplexity` 多关键字架构题评分；修复 `GET /token-saver/config` 预加载 `memoCount` 与 `GET /token-saver/audit` 读取查询参数 `workspaceDir`。
- **质量与审查验证**：10 套核心测试全部通过，并完成基于 OWASP ASVS / CWE Top 25 / NIST SSDF / ISO 25010 的自动化审查（382 大类 / 2,362 小类 / 1,166,594 项通过，0 失败）。

### 1.21.19 – 1.21.29
- **1.21.29**：修复只读规划护栏误拦 `README.md` / `SKILL.md` 及引号参数（改按命令位置校验动词），并补充拦截 `find -delete`、`xargs rm`、`-exec rm`、`$(rm ...)` 及 `bash -c` / `cmd /c` 子壳写入；发布至 GitHub 时移除 `core/engine-login.js` 中硬编码的 Antigravity OAuth 客户端凭据，改为读取环境变量 `DMP_AG_CLIENT_ID` / `DMP_AG_CLIENT_SECRET`。
- **1.21.28**：修复 `snappyUncompress` 32 位有符号溢出崩溃、`stringifyYaml([{}])` 崩溃、`yaml-lite` 关键字键名误转与嵌套/带引号键序列、数字样/反引号转义；修复 `isPrivateHost("   ")`、`ALLOW` `/usage/query` 查询串过滤、`inferReasoningSupport` 裸 `o1`/`o3`/`o4` 识别、`POST /credit/config` 与 `/credit/focus` 空 body 崩溃、`normalizeVisionBridgeConfig` 预设上限（20）及 `extractRateFromName` 左括号边界。
- **1.21.27**：修复 `index.js` `ALLOW` 中 `/models/health/{show-broken,check}` 正则拼写错误与缺失的 `POST /providers/refresh`；加固 `net-guard.js` IPv6 前导零文档段 `2001:0db8::` 拦截；修复 `orchestrator.js` 管道执行/下载写盘与 `replace_in_file` 拦截、`replaceYamlBlock` 顶层标量删除 bug、`removeSyncedProviders` 末尾换行保留。
- **1.21.26**：修复 WorkBuddy 显示「当前不可用」；修复切换模型后输入框积分胶囊未即时更新。
- **1.21.25**：编排页与视觉桥接页顶部、模型分配区及底部吸底栏常驻 `保存中…` / `● 未保存` / `✓ 已保存 HH:MM:SS` 状态提示。
- **1.21.23 – 1.21.24**：10 家测试中渠道标注 `（测试中）`，并在国内供应商列表右侧新增「已隐藏（10）」折叠开关（默认隐藏）。
- **1.21.20 – 1.21.22**：视觉桥接升级为主·粗读（快）/ 主·细读（慢）/ 备用秒切三槽位、失败冷却跳过、3 档特征推荐卡片、SSE 非流式聚合与中文错误提取。
- **1.21.19**：「导入到 Codex」页签改为可选开关（默认隐藏，在诊断页开启）。

### 1.21.16 Trae 新对话严格隔离与会话绑定

- **每个 DSH 新对话必在 Trae 新建对话**：按 `deriveTraeConvKey`（显式会话标识 + 首条用户消息指纹）稳定识别 DSH 会话，不再仅凭「历史里有没有 assistant」判断首轮——即使新会话首轮已夹带工具续跑/预置 assistant 记录，也会在 Trae 里新建独立对话，不再串进当前打开的会话。
- **切回已有会话自动还原上下文**：维护 DSH 会话 ↔ Trae 对话标题映射，回到同一 DSH 会话时自动点击侧栏对应历史任务继续增量提问（实测切回后准确回忆起首轮暗号）。
- **新建失败绝不污染旧对话**：精确匹配侧栏「新建任务」（排除「技能」项），并通过「空输入框 + 0 条用户气泡 + 新会话标题/激活态」严格校验后才发送；若多次新建失败直接返回 503（`bridge_new_chat_failed`）拒绝发送，绝不回退写入当前旧对话。
- **会话标题旁路本地生成**：识别 DSH 的「生成会话标题」短旁路请求，本地 0ms 返回简洁标题，不再占用/新建/抢走 Trae 对话。
- **桥接日志落盘**：网关把 Trae 桥接关键步骤写入 `~/.dsh/cache/trae-cdp-bridge.log`，方便排查新建、切回与排队行为。

## 1.21.15 Trae CDP 多轮上下文去重

- **后续轮次只发增量消息**：`buildTraeTurnPrompt` 在 DSH 会话非首轮（已有 assistant 回复）时，只把「最后一条 assistant 之后」的新用户消息发给 Trae 当前会话，不再每轮重复拼接整段 `【系统】` 提示与历史对话（避免 Trae 收到重复 `【系统】` 气泡、抱怨「夹带系统指令文本」并浪费积分）。
- **剥离 `<acp>` 标记**：剥除 billion-context 注入的 `<acp ...>...</acp>` 消息边界标签，只保留真实用户正文；首轮仍携带 `【系统】` 规则并新建 Trae 会话。

## 1.21.14 Trae CDP 最小化窗口自愈与发送确认加固

- **SOLO 最小化自动后台还原**：实测 Trae SOLO 原生窗口处于最小化（或 `visibilityState === 'hidden'`）时，Virtuoso 消息列表会停止挂载气泡节点（任务已实际创建并扣费，但 DOM 读不到新回复，最终误报 `send_not_confirmed`）。`sendTraePrompt` 在目标页不可见或确认超时阶段通过 `PowerShell -EncodedCommand` 调用 `ShowWindow(SW_RESTORE) + SetWindowPos(SWP_NOACTIVATE)` 在后台还原窗口（不抢前台焦点），并放在后台 `newChat`/发送前预热。
- **目标页选择**：`pickSoloTarget` 恢复优先 `solo-lite.html`（workbench 在无前台焦点时可能选不中助手目标）。
- **发送确认与正文读取**：发送前给已有 `.turn__agent-message` 打 `data-cdp-seen` 标记；`newChat` 点击侧边栏「新建任务/新建会话」优先匹配精确按钮；正文字段直接读最新助手气泡内 `.markdown-renderer` 文本，并在发送后恢复运行前还原窗口。
- **回车与停止**：solo-lite 的 Lexical 输入框用 CDP `rawKeyDown`+`keyUp` 发送 Enter（不带 `char('\r')`）；IDE workbench 回退页用 `keyDown(text='\r')`+`keyUp`。取消/超时主动点击停止按钮并清空输入框，快速收尾避免卡住后续对话。

## 1.21.11 Trae CDP 忙时防排队与取消清理

- **背景**：此前 Trae 正忙时，后续请求仍会把 prompt 写进输入框并回车，消息进入 Trae 的「等待发送」队列；DSH 侧请求超时或用户取消后，插件既不停止 Trae 的生成也不清理输入框，导致 Trae 继续占用、后续对话串台或卡在「等待发送」。
- **忙时拒发防排队**：发送前只读探测发送按钮图标/类名与助手状态栏（识别 `chat-icon-stop` / `chat-icon-task-state-running` / `connecting` / 「正在思考」「思考中」「等待审批」「等待发送」等，兼容运行中输入框有字时按钮变回箭头的情况）。非新会话遇到忙态最多短等 `busyWaitMs`（默认 5s，`TRAE_BUSY_WAIT_MS`），仍忙则直接返回 `trae_busy`（网关返回 `503` `bridge_busy`），绝不键入、绝不回车；新会话首条消息若发现旧任务还在运行，先点击停止再新建任务。
- **发送结果确认**：回车后不再仅凭「输入框变空」判定已发送（实测 Trae 新建会话后存在清空输入框却未产生气泡的静默丢弃），必须观察到运行态或新气泡；约 8s 未确认或确认后长时间无正文且已恢复空闲则快速返回 `send_not_confirmed` 并做清理，不再干等满超时。`newChatOnCdp` 改为尽量等新会话输入框为空且历史气泡清空为 0 再发送。
- **取消与超时清理**：`serveTraeCdpChat` 把 `signal` 透传给 `sendTraePrompt`（含互斥锁排队阶段取消），取消、超时或意外进入「等待发送」时主动调用停止按钮 + Ctrl+A/Backspace 清空输入框，避免 Trae 后台继续烧积分；上游已产出部分正文但超时的情况仍返回已收到的文本（`truncated: true`）。
- **生成中状态与心跳对齐**：收敛正文时结合页面运行态（覆盖「正在思考 U」等不含「思考中」的状态）判断稳定性；等待期间周期性调用网关 `guard.touch()` 心跳（网关 `/chat/completions` 与 `/responses` 三个适配器分支均透传 `touch`），长思考不再被 120s 空闲看门狗误杀，而客户端断开/取消仍能实时中止。

## 1.21.7 Meoo 上游风控守卫

- **背景**：阿里云 WAF 部署在 `api.meoo.host` 前，短时间内连续 POST `/chat/completions`（尤其是 `max_tokens=1` 的探测类请求）会触发拦截——后续请求一律返回 200 + `bixi.alicdn.com/punish` 惩罚页 HTML（GET `/models` 不受影响）。
- **POST 节流**：探测类 POST（渠道「测试模型」）强制 3s 最小间隔；WAF 冷却期内直接快速失败，避免「越打越封」。
- **惩罚页识别**：新增 `isMeooWafPage`（`bixi.alicdn.com` / `a-link` / `punish+alicdn` 特征，排除 JSON）；「测试模型」遇惩罚页自动进入约 5 分钟冷却并给出可读提示。
- **探测缓存**：`probeMeooProject` 结果按密钥+端点缓存 60s（仅缓存成功结果），界面反复刷新不再重复打上游。
- 冻结/失效提示沿用 1.21.6 行为不变；测试新增 12 项守卫断言。

## 1.21.6 Meoo 生产网关与动态模型

- **切换生产网关**：对话与探测端点由 `https://pre-api.meoo.host`（预发环境，个人项目直连必 403 `SERVICE_AK_PROJECT_NOT_FOUND`）改为生产 `https://api.meoo.host/meoo-ai/compatible-mode/v1`。可用 `DMP_MEOO_AI_BASE` 覆写。
- **动态模型表**：项目探测改为 `GET /models`（只读不消耗积分），账号模型列表以网关实时返回为准（2026-12 实测：`qwen3.8-flash` / `qwen4-max` / `qwen3.8-max` / `deepseek-v4.1-flash-1017` / `deepseek-v4-pro-0813`，默认 `qwen3.8-flash`）；探测失败回落固定兜底表。旧文档模型名（如 `deepseek-v3.2`）网关会静默回落到默认模型，不再内置。
- 新增 `meooModelDisplayName` 展示名清洗（去掉末尾构建号段，如 `deepseek-v4.1-flash-1017` → `DeepSeek V4.1 Flash`）与 `listMeooModels` 辅助；测试同步更新。

## 1.21.5 秒悟 Meoo 项目密钥直连对话

- **内置 Meoo 项目密钥对话通道**：meoo 项目（`meoo cloud pull-env` 生成的 `.env`）里的 `MEOO_PROJECT_API_KEY`（`meoo_project_service_v1.*`）可直连 OpenAI 兼容生产网关 `https://api.meoo.host/meoo-ai/compatible-mode/v1/chat/completions`（`pre-api.meoo.host` 为预发环境，直连会 403），模型以 `GET /models` 动态返回为准（2026-12 实测：`qwen3.8-flash` / `qwen4-max` / `qwen3.8-max` / `deepseek-v4.1-flash-1017` / `deepseek-v4-pro-0813`，默认 `qwen3.8-flash`）。在 DSH 对话里以 `meoo/<模型>` 直用。
  - 发现顺序：`config.meoo.projectDir` 显式绑定 > home 下目录名含 `meoo` 的一级目录扫描；`config.meoo.discover: false` 可关扫描，`config.meoo.extraDirs` 可追加目录。
  - 渠道卡账号区会列出项目账号并在加载时探测冻结态：403「项目不存在或未处于可用状态」会在账号上标注「项目已冻结」，并附带**「前往解冻」按钮**直跳 `https://meoo.com/chat/{urlId}`；卡片操作区另有常驻**「解冻项目（网页端）」**按钮（无 urlId 时回退项目列表页）。探测用空 messages 请求，不消耗积分。
  - **动态识别项目**：加载渠道时实时执行 `meoo projects list --json`，以 CLI 当前项目列表为准校正展示名、冻结状态与跳转链接。本地 `.env` 的 urlId 已过期（项目被删除/重建）时自动对上当前活跃项目，并提示「请执行 meoo cloud pull-env 更新 MEOO_PROJECT_API_KEY」。注意：空 messages 探测只校验密钥鉴权，项目删除/重建后鉴权仍通过但真实对话 403，因此以 CLI 列表过期为准判定密钥失效。
  - **模型连通性测试**：「测一下」走真实 1-token 对话（`meoo projects list` 同源的 `test-model` action），能区分冻结/密钥失效/网络错误并给出对应建议。
  - 手动 Token 槽粘贴 `meoo_project_service_v1.*` 密钥同样按项目密钥接入；`meoo_ak_` 密钥仍仅限开放平台 OpenAPI（建站/应用生成），不支持标准对话。
  - 测试/沙箱隔离沿用 Trae 规则：非默认 `modelHome` 且无显式 `projectDir` 时不扫描宿主 home、不发起探测、不调用 CLI。
- 新增 `core/providers/meoo.js`（.env 解析 / 项目目录发现 / 冻结探测 / `listMeooProjects` 动态项目识别）与回归测试 `tests/providers-meoo.mjs`（27 断言）；全套 19 个测试文件全部通过。文案同步更新（渠道卡 / 手动接入提示 / 文档说明）。

## 1.21.4 安全加固与测试沙箱隔离

- **移除 `--remote-allow-origins=*`**：代拉起 Trae 时改为 `--remote-debugging-port=<port>` + `--remote-debugging-address=127.0.0.1`，不再传任何 `allow-origins`。
  - 经 Chromium 实测：Node/undici `WebSocket` 不带 `Origin` 头可正常握手；而浏览器网页携带任意 `Origin` 头的 WS 握手一律返回 `403 Forbidden`；带非回环 `Host` 头的 `/json/*` 请求被拒绝（防 DNS 重绑定）。
  - 注意：若 Trae 此前是由旧版本带 `--remote-allow-origins=*` 拉起的，需完全退出 Trae 后再通过「一键拉起 Trae 并开启 CDP」重新拉起一次，才会应用新的安全参数。
  - WebSocket 连接地址统一规范化为 `ws://127.0.0.1:<port>/...` 并强制校验回环主机名，防止伪造 `/json/list` 响应把连接重定向到非本机地址。
- **测试与沙箱隔离**：`buildTraeCdpEntries` / `traeCdpStatus` 在 `modelHome` 为非默认目录（临时/沙箱目录）时，默认**不探测宿主机 9322 端口**、不挂载 `trae-cdp`（除非沙箱自身 `config.json` 显式设 `traeCdpEnabled: true`，此时也只读沙箱自己的缓存构建条目）；新增 `TRAE_CDP_DISABLE=1` / `DSH_TRAE_CDP_DISABLE=1` / `NODE_ENV=test` 默认抑制开关（`forceCdp` / `TRAE_CDP_FORCE=1` 仍可强制）。
- **显式开启持久化**：点击「一键拉起 Trae 并开启 CDP」成功后写入 `traeCdpEnabled: true`，离线时 `trae-cdp` 也保留在网关快照中，首次请求会自动拉起 Trae。不再仅凭「本机安装了 Trae」就强挂通道。
- **修正 `exposeTraeDirect` 作用范围**：只过滤直连快照的 `trae` / `trae-global`，不再误伤官方 ACP / 账号路由 `accountEntries`。
- 修复 `client.js` `PLUGIN_VERSION` 漏同步（现为 `1.21.4`）。新增回归测试 `tests/trae-cdp-security.mjs`，全套 `tests/` 17 个测试文件全部通过。

## 1.21.3 收起 Trae 直连 + Trae CDP 模型列表与切换

- **默认收起 `trae/*` 直连**：默认不再向模型列表/网关同步 `trae/*`（`trae` / `trae-global` 快照）项，只露出 `trae-cdp/*`。在「Trae 卡片 → 直连转发」勾选 **「同时露出 trae/* 直连模型」**（`config.exposeTraeDirect`）可随时恢复。
- **直连转发内置 Trae CDP 面板**：
  - **当前模型下拉 +「切换当前模型」**：读取本机 Trae SOLO 页面顶部模型下拉框的实时模型列表与当前选中模型（缓存到 `trae-cdp-models.json`），可在插件里直接切换 Trae 当前模型（`POST /providers/trae-cdp/model`）。
  - **「读取模型列表」**（`POST /providers/trae-cdp/models/refresh`）：通过 CDP 重新抓取实时下拉列表并刷新网关快照。
  - **「同步到 DSH 模型选择器的 CDP 模型」勾选**：勾选要把哪些 SOLO 模型加入 DSH 模型选择器（默认全选所有可选模型 + `trae-cdp/trae-solo`「跟随界面」），保存时写入 `dshModels['trae-cdp']` 并立即同步网关与 `cordis.patch.yml`（`POST /providers/trae-cdp/config`）。
- **按请求自动切模型**：向 `trae-cdp/<模型名>` 发起请求时，桥接会先切到该模型再提问（找不到该模型或切换未生效时返回清晰的 400 错误，不再静默用错模型）；`trae-cdp/trae-solo` 则不切换、直接沿用 Trae 界面当前模型。
- **网关状态与自检对齐**：`/providers/status` 与「真发一次试试」在直连隐藏时自动指向 `trae-cdp`，自检端口读取当前实际网关端口。
- 同步 DSH 配置后，`dsh-model-trae` 提供方被移除，`dsh-model-trae-cdp` 按勾选模型挂载全部对应模型项。

## 1.21.1 一键拉起 Trae CDP

- 供应商中心 → Trae 卡片 → 「直连转发」区新增 **「一键拉起 Trae 并开启 CDP」** 按钮：找不到调试端口时自动带 `--remote-debugging-port=9322` 拉起 Trae，已在线则直接复用；成功后立刻刷新网关快照，模型列表出现「Trae CDP 桥」通道。
- 新增接口：`GET /providers/trae-cdp/status`（端口/SOLO 页/是否已注册）、`POST /providers/trae-cdp/open`（拉起并刷新）。二者仅在「直连转发」卡片内使用。
- 顺带修复：对外放行名单缺少 `POST /providers/selftest`，导致「真发一次试试」按钮会被 403 拦下。

## 1.21.0 Trae CDP 通道（实验性，可选）

- 新增可选通道 `trae-cdp`（OpenAI 兼容）：直接驱动本机 Trae 桌面端的 SOLO 页面完成对话，绕开 `llm_utils_chat` 的 403 `access_rejected [U002]`。
- 使用条件：本机装有 Trae 且 CDP 调试端口（默认 9322）可达；不可达时该通道不出现在模型列表（`TRAE_CDP_FORCE=1` 可强制挂出并自动拉起 Trae）。
- 实测：同一账号在 App 内对话完全正常，说明 403 是裸 HTTP 请求缺少原生签名/设备凭证所致，不是账号无权益。
- 注意：每次提问会在 Trae App 里留下真实会话记录；回复速度取决于 UI 渲染。

## 1.21.17 豆包详情页内置「豆包工作」面板

- 打开 **设置 → 模型提供商中心 → 豆包**，在「账号 / 登录」或「模型」页顶部即可看到 **豆包工作（官方 OpenAPI）** 面板（与网页 Cookie 签到互不干扰）。
- 支持填写 App ID / App Secret / 回调地址一键生成并打开官方 OAuth 授权页、粘贴回调网址完成授权、申请模型目录/自动刷新权限、刷新官方模型目录并勾选保存、测试默认助手或所选模型，以及「同步到 DSH 模型选择器」（模型 ID 为 `doubao/account-agent` 和 `doubao/account/<官方ID>`）。详见 [四家账号对话接入指南](docs/account-chat.md)。

## 1.16.0 四家账号对话

千问办公和豆包工作使用开放平台应用的用户 OAuth 授权，Trae 和 Qoder 需要本机已登录的官方 CLI。豆包工作的界面面板位于 **豆包 → 账号 / 登录（或模型）→ 豆包工作（官方 OpenAPI）**；Trae 的官方 CLI（ACP）面板位于 **Trae → 账号 / 登录** 底部的「官方 CLI（ACP）对话通道」。支持默认助手、官方目录选模、测试消息和写回当前 DSH 的模型选择器。详见 [四家账号对话接入指南](docs/account-chat.md)。

本版复用内置网关，支持 Chat Completions 和 Responses 的纯文本请求。每次请求会发送所附的对话历史。测试前请核对账号及费用，豆包工作会生成可见会话。界面分别显示配置、回复和积分核验状态。实际扣费以服务商账单为准，普通豆包会员积分适用性尚未确认。

## 历史说明（1.16.0 及更早版本归档）

### 早期功能概要（登录渠道 / OAuth / 每日签到）

### 8 个登录渠道（一主一备）

每个渠道均支持「主账号 + 备用账号」双登录，支持自动故障切换（`active` / `primary` / `secondary`）：

| 渠道 ID | 名称 | 登录方式 |
|---|---|---|
| `trae` | Trae | 国内站 / 国际站，AccessToken + 设备 ID |
| `codearts` | CodeArts（码道） | 凭据文件 / 账号登录 |
| `qoder` | Qoder | PAT 令牌 / OpenAPI（中国区 / 国际区） |
| `officeace` | OfficeAce | 账号会话 + 套餐积分 |
| `workbuddy` | WorkBuddy | 账号 + 套餐积分 |
| `meoo` | Meoo（秒悟） | 账号登录 |
| `qwenwork` | QwenWork（千问办公） | 主 Token / 备用 Token |
| `xiaohuanxiong` | 小浣熊 | 多槽位（slot）登录 |

### 统一卡片界面

- 全部提供商卡片界面、功能、主页完全一致（只多不少）。
- 每张卡片统一提供：来源开关、账号状态、用量/积分、签到、模型挑选、API Key 保存。
- 各登录方式（OAuth / Token / 凭据文件等）在每个卡片按各供应商实际支持提供；供应商实在提供不了的方式不列出。

### 独立性与自包含

- 日常读写、登录、签到、模型测速由插件的 `core/` 与 `channels.js` 管理。Trae 和 Qoder 账号对话依赖各自官方 CLI。
- 各供应商账号登录通过插件直连各供应商 API / 官方客户端完成（OAuth / 设备码 / 令牌 / 凭据文件等，按各供应商实际支持）。

### 账号登录（7 家引擎提供商，直连官方 OAuth）

插件内置 `core/engine-login.js`，在本机直接与各厂商官方授权端点交互，不调用任何 CLI 或第三方助手；登录成功后把凭据写入引擎的 `auth` 目录（JSON 文件名与字段与官方客户端一致），引擎启动后自动加载。

| 提供商 | 登录方式 | 说明 |
|---|---|---|
| Codex（ChatGPT） | 设备码 | 打开 `auth.openai.com/codex/device` 输入页面显示的码，插件自动完成 |
| Kimi | 设备码 | 打开 `www.kimi.com` 设备授权页确认 |
| Grok（xAI） | 设备码 | 走 `auth.x.ai` 的 OIDC 设备授权 |
| Muse（Meta） | 设备码 | 走 `auth.meta.com` 设备授权 |
| Claude | 回调粘贴 | 浏览器授权后把跳转地址粘贴回来 |
| Antigravity（Google） | 回调粘贴 | 授权后粘贴 `http://localhost` 回调地址 |
| Devin | 授权码粘贴 | 授权后粘贴页面显示的授权码（或整条跳转链接） |

> 网络要求：`codex` 需要访问 `auth.openai.com`（不支持的地区会返回 403 `unsupported_country_region_territory`）；`xai` / `meta` 需要可访问 `auth.x.ai` / `auth.meta.com`。受限网络下可改用 API Key，或导入已有 OAuth 凭据 JSON（卡片内「导入 OAuth JSON」）。

### 每日签到

- 由插件自身执行：`trae`、`workbuddy`、`codearts`、`qoder`、`officeace` 直接调用各自官方签到接口，结果写入 `checkin.json`（`{auto,date,lastRunAt,results}`）。
- 默认开启自动签到：插件启动 30 秒后运行一次，之后每 6 小时检查，当天未跑过才执行；可在界面开关（`POST /checkin/auto`）。
- `doubao` / `xiaohuanxiong` 的签到依赖页面 Cookie/令牌直连接口，插件内暂未启用，会在结果里标记为 `unsupported`（不影响其它功能）。

## 历史版本记录

## 1.4.1 candidate
- Account page: old-style status header, side-by-side primary/secondary account cards, responsive layout.
- Official API keys and existing OAuth authorization routes; no browser cookie or localStorage capture.
- Browser capture routes removed; existing locally configured channels can be viewed and switched.
- Backup endpoint validation, non-destructive invalid credential update, diagnostic allowlist alignment.
- Candidate only: real DSH Web installation and real provider sign-in still require validation on the target computer.
- Usage: preserve provider/model grouping and input/output totals; show missing provider credits as unavailable.
- Engine configuration: restrict newly written temporary files and backups to owner permissions on POSIX.

## 1.4.2 audit candidate
- Strict current-session credits, exact usage windows, model selection consistency, honest gateway and credit-routing status, and configuration rollback checks. See the accompanying audit report for limitations.

## 1.4.3 audit candidate
Restores the settings error boundary, configuration-file management, check-in controls and diagnostic feedback. Existing 1.4.2 features are retained. Live host and provider validation remain required.

## 1.6.0
- 修复独立渠道（Trae / CodeArts / Qoder / 果办 / 豆包 / 小浣熊 / 秒悟 / 千问办公）的启停开关、`GET /overview` 持久化、`GET /sources/:id/connectivity` 路由缺失问题。
- 修复 `usage-ledger.js` 缓存键失效、`call_slots` 无 `time` 列导致误查与潜在双计、缺 `bucketMs`、`byModel` 跨供应商合并与缓存命中率口径问题。
- 修复 `channels.js` 全局篡改 `NODE_TLS_REJECT_UNAUTHORIZED`（改为仅限 `127.0.0.1` 的局部 HTTPS 请求）、Qoder 多账号读取与切换、WorkBuddy 手动令牌覆盖与排序、CodeArts 首账号积分被覆盖、Trae 账号名错位与国际站 `Origin/Referer`。
- 修复签到数组结果在 `checkin.json` 与前端显示为 `none` 的问题，以及 `GET /checkin/manual` 结构兼容。
- 修复 `dsh-sync.js` 硬编码端口、换行符保留、`0600` 权限与模型新增差异提示。
- 修复 `core/web-login-auto.js` CDP 超时/断开清理、官方 SSO 域白名单与 JWT 存储值识别；修复 `logout` 残留 `primaryCredential`。
- 修复 `GET /failures`（数组）与前端（`f.items`）结构不一致、积分弹窗 `openRequest` 订阅跳转与 4 秒轮询闪烁。
- 重写提供商卡片「账号 / 登录」页：状态与用量概览（含开关）、区域汇总、全部账号切换、一主一备双栏可折叠配置卡（渠道与 API 来源均支持直接配置、OAuth 主备授权、回调粘贴与 JSON 导入）、升级版浏览器登录弹窗（支持存为主用/备用、区域/deviceId/securityToken、Esc/遮罩关闭与卸载清理）。

## 1.6.1
- 补全各渠道与 API 来源的模型元数据解析：CodeArts（`context_window`、`max_tokens`、`credit[0].ratio_display`、`supports_images`、`model_mode`、`model_desc`）、Qoder（`billing.credits`、`supportsImages`、`reasoning`）、WorkBuddy（`credits`、`contextWindow`、`supportsToolCall`、`supportsReasoning`、`supportsImages`）、Trae（`toolCall`、`maxOutputTokens`）、OfficeAce，以及 API 来源融合 `apikey-models.json`、`engine.yaml`、`model-health.json`（已验证/推理能力/上下文）。
- 新增模型级与批量连通性测试：模型表新增「连通性」列、每行「测一下」与顶部「测试已选 / 测试全部」按钮；后端 `POST /models/test` 升级为渠道实测 + API 直连 `/chat/completions` + 本机网关回退三层探测，返回真实耗时与状态。

## 1.6.2
- 打通本机客户端直读：Trae 新增合并读取 `~/.trae-cn/trae-jwt-token`（国内）/ `~/.trae/trae-jwt-token`（国际）；WorkBuddy 新增合并读取 `~/.workbuddy/auth/workbuddy-desktop.info`；新增 `meooLoad`（直读 `~/.meoo/credentials.json`）、`qwenworkLoad`（直读 `%APPDATA%\QwenWorkCN\auth-v2.dat`）、`xiaohuanxiongLoad` 与 `doubaoLoad`（校验手动/浏览器保存的 `xhx_token` 与 Cookie，不再恒显示 0 账号/未登录）。
- 登录页区分「直读客户端」与「客户端不自动同步」（CodeArts / Qoder / 豆包 / 小浣熊），明确引导改用唤起/本地浏览器登录或直接填写 PAT / AK-SK / Token。

## 1.6.10
- 输入框积分胶囊与弹窗（`GET /credit/current`）新增实时渠道积分兜底与 60s 内存 TTL 缓存（含并发去重），支持千问办公、WorkBuddy、Trae、Qoder、CodeArts、OfficeAce、秒悟实时同步剩余积分与账号名。
- 「刷新积分」按钮支持强制拉取最新余额（`?refresh=1`）并显示「刷新中…」状态；移除弹窗标题末尾冗余的「积分」字样（直接显示供应商名称）。
- 补全 `CreditChip` 供应商显示名（千问办公、秒悟 Meoo、豆包、商汤小浣熊及国际站变体）；设置页读取渠道数据时同步预热积分缓存。

## 1.7.0
- 「签到与自动化」升级：支持按供应商独立开关与本地定时（`HH:MM`）执行自动签到（Trae / WorkBuddy / CodeArts / Qoder），保存按账号明细；Trae 新增可选「独立设备号」（仅签到路由按账号派生 16 位数字设备号，降低多号 `9095` 概率）；Qoder 支持双区与多枚 PAT 全量签到。
- 新增 WorkBuddy 成长中心（默认关闭，避免重复执行）：支持连签档位状态只读查询、自动兑换奖励（带每次独立 `client_token` UUID、仅兑 `available` 档位）与今日活跃检查/点亮（先活跃后兑换，跳过桌面只读凭据）。
- 新增安全自动登录续期（默认关闭）：仅单飞原子续期本插件 `auth/` 目录下的引擎 OAuth 凭据（Codex / Kimi / Grok / Claude / Antigravity），绝不触碰与其他插件/桌面端共用的渠道凭据文件。

## 1.8.0
- 新增 **网易有道龙虾（`lobsterai`）** 多方式接入：支持本机桌面端 `lobsterai.sqlite` 直读、「唤起浏览器登录」自动抓取、「本地浏览器登录」一键直接读取或手动粘贴 `accessToken` / `refreshToken`、以及一主一备双槽位配置；同步接入 `/api/user/profile-summary` 余额/到期包、`/api/models/available` 完整模型目录（上下文、倍率、图片、思考）及 `accountAccess` 受限止损提示。
- 新增 **「自动写回 DSH 服务商」开关**（默认关闭，提供商列表页与「诊断 → 网关配置与同步」均有入口）：开启时自动将本插件管理的 `dsh-model-*` 服务商对账写回 `cordis.patch.yml`（并在后续变更后自动同步）；关闭时自动删除本插件写入的 `dsh-model-*` 条目（先备份原文件，不影响其他插件与手动添加项）。

## 1.8.1
- 「一主一备凭据」卡片操作行新增直达按钮（`官方 API 页面` / `官方 API / 文档` / `打开官网`）：主用卡片常驻显示，备用卡片在展开配置 API Key 时显示，跳转地址统一取自 `catalog-data.js` 的 `subscribeUrl`（经 `GET /sources/:id/auth-methods` 与 `GET /overview` 透传），经 `openSafeUrl` 校验协议后打开。

## 1.8.2
- 模型表新增 **「选择已通过 (N)」**（一键仅勾选当前区域测试通过 / 已验证的模型，自动取消未通过项）与 **「仅看通过 (N)」** 筛选按钮。
- 连通性测试失败标签旁直接展示简短原因（如 `免费额度已尽` / `模型未开通` / `接口不支持` / `触发限流` / `鉴权失败`），悬停仍可看完整原文；批量测试进度行新增失败原因分类计数。

## 1.18.0
- **千问办公直连转发打通**：新增 `core/providers/qwenwork.js` 的 `serveQwenworkChat` 适配器——先 `POST /api/desktop-sessions` 换取动态 `base_url + access_token`（带桌面模式头），再 `POST {base_url}/v1/chat/completions`；会话缓存提前 60 秒续期，流式透传 SSE，非流式把 SSE 汇总成 `chat.completion`。实测 `qwenwork/qwen4-max` 返回 200。
- **Trae 凭据与协议校准**：直接解密客户端 `%APPDATA%\Trae CN\User\globalStorage\storage.json` 的 `iCubeAuthInfo://icube.cloudide`（AES-128-CBC）拿真实 token/userId；对话网关改到 `https://trae-api-cn.mchost.guru`，鉴权头改 `Cloud-IDE-JWT`，补齐 `x-app-id`/`x-plugin-channel`/纯数字 `x-app-version-code`/trace 头。上游 403 `4011` 时返回中文说明（该账号 SOLO 通道被限流）。
- **新增能力接口**：`GET /providers/status` 列出千问办公 / Trae / Qoder 是否已接管、模型数与模型前缀；`POST /providers/selftest` 走本机网关真发一次最小请求，直接给出「能不能用」。
- **界面**：渠道详情「诊断」页顶部新增「直连转发」卡片（已接管/未接管 + 模型前缀 + 「真发一次试试」按钮）。
- Qoder 仍要求先登录并填 PAT（本机 `.qoder` 凭据是客户端私有加密存储，插件侧无法直接读取）。

## 1.17.0
- **模型最大上下文与倍率展示**：插件模型选择页（`ModelTable`）新增「上下文」下拉（默认值为模型自身 **最大上下文**，可手动下调，持久化于 `config.json.dshModelContext` 并写入 `cordis.patch.yml` 的 `contextWindow` 与多模态 `input: [text, image]`）；持久化渠道模型元数据至 `channel-models-meta.json`，DSH 对话框展示名自动附带倍率（如 `CodeArts · GLM-5.2 · 0.7x`），Codex 两级下拉同步展示倍率与上下文（如 `GLM-5.2 · 0.7x · 203K`）。
- **思考强度手动映射**：`CodexImportCard` 新增「思考强度映射」表（`POST /codex/reasoning-map` + `config.json.codexReasoningMap`），可为 `low`/`medium`/`high`/`xhigh`/`ultra`/`persistent`/`max`/`minimal` 逐档自定义目标值或 `off`（不传参数）；上游报 `400` 不支持时仍自动降级重试。
- **修复输入框积分胶囊显示异常**：`GET /credit/current`、`channelCreditTarget()` 与前端 `CreditChip` 自动剥离 `dsh-model-` 服务商前缀（如 `dsh-model-codearts` → `codearts`），恢复积分与今日用量正常匹配；独立账号对话路由（`accountChat`）仍保持未核验保护口径不变。
- **「导入到 Codex」独立成页**：新增顶层页签 `导入到 Codex` 位于 `诊断` 之前，移出原诊断页内嵌区域。
- **官方账号对话体验升级（千问办公 / Trae / Qoder / 豆包）**：在现有官方 OAuth2 / ACP v1 基础上，为 Trae / Qoder 新增界面内 CLI 路径配置与自动检测（`POST /original-accounts/:id/acp-config` / `acp-detect`，无需手工设环境变量，仍仅接受官方原生 `.exe` 并保持安全隔离），并记录成功对话用量到 `stats.json`。

## 1.16.4
- 「Codex 槽位映射」改为按 **GPT 模型版本降序** 排序（`compareCodexSlots`：同版本保留 `models_cache.json` 原始顺序而非 `priority`，`-mini` 排在同版本非 mini 之后），并补齐 `models_cache.json` 中可选的 GPT 槽位（`gpt-6-luna`、`gpt-5.6-*`、`gpt-5.5`、`gpt-5.4*`，排除 `codex-auto-review` 与 `priority >= 900` 不可用项）。

## 1.16.3
- Codex 导入卡片的「默认模型」与「Codex 槽位映射」全部升级为 **「先选供应商 → 再选模型」两级联动下拉**（`renderProvModelPicker`），供应商下拉显示各家模型数，模型下拉仅显示当前供应商下的简称（保存值仍为完整 `<provider>/<model>`）。

## 1.16.2
- Codex 导入卡片新增 **「Codex 槽位映射」** 表（`POST /codex/model-map` + `readCodexModelSlots`）：自动读取 `~/.codex/models_cache.json` 中可见槽位（如 `gpt-6.1-sol`、`gpt-6.3-astra`、`gpt-6.2-sol`、`gpt-6-sol` 等），并支持添加自定义槽位，为每个槽位单独指定插件内任意模型（保存后实时生效，优先级高于默认重定向，且不改动 `models_cache.json`）。
- 思考强度滑块同步映射：[`core/responses-adapter.js`](core/responses-adapter.js) 将 `reasoning.effort` 映射为兼容 Chat Completions 的 `reasoning_effort`（`minimal`/`low`→`low`、`medium`→`medium`、`high`/`xhigh`/`ultra`/`persistent`/`max`→`high`、`none` 省略）；遇上游返回 `400` 不支持该字段时自动缓存并剥离重试。

## 1.16.1
- Codex 导入卡片新增 **「将未带 `/` 前缀的 Codex 模型（如 `gpt-6.3-astra`）重定向到上述默认模型」** 开关（`config.json` 持久化 `codexAliasToDefault` + `codexDefaultModel`）：解决 Codex 桌面版测试按钮忽略 `config.toml`、始终从 `models_cache.json` 发送 `gpt-6.3-astra` 导致命中 WorkBuddy 免费号限制（`11158`）的问题；带服务商前缀的模型（如 `workbuddy/...`）与 `/v1/chat/completions` 路由完全不受影响。

## 1.15.1
- Codex 导入卡片新增 **本机回环直连（`NO_PROXY`）检测与一键修复**（`POST /codex/no-proxy` + `POST /codex/sync` 支持 `ensureNoProxy`）：在 Windows 上自动检测系统代理与用户环境变量 `NO_PROXY` 是否覆盖 `127.0.0.1,localhost,::1`，缺失时提示并支持无损追加（不覆盖已有条目），避免 Codex `reqwest` 将本机网关请求发往系统代理引发 `502`。

## 1.14.0
- 新增 **Codex 单 API 聚合导入**（`core/codex-sync.js` + `GET /codex/status`、`POST /codex/sync`、`POST /codex/unsync`）：把本插件全部已接入服务商通过单个回环端点 `http://127.0.0.1:9934/v1`（`[model_providers.dsh_model_providers]`，`wire_api = "responses"`）一键导入 `~/.codex/config.toml`，完整保留原有 `[model_providers.custom]`、`[desktop]`、`[plugins]`、`[mcp_servers]` 并支持一键恢复原配置。
- 新增 **Responses API ⇄ Chat Completions 适配层**（`core/responses-adapter.js`）：支持 `instructions`、多轮消息、`function_call` / `function_call_output`、流式 SSE（含 `sequence_number` 与 `reasoning_content`）及非流式聚合；通用 API Key 源优先尝试原生 `/responses`，遇 `404/405/501` 自动缓存并降级到 `/chat/completions` 转换。

## 1.13.1
- 修复内置回环网关 `core/local-gateway.js` 的 `checkAuth()` 忽略磁盘快照 `snap.gatewayKey` 的问题（支持热读取更新后的 `secrets.json.gatewayKey` 与 `engine.yaml` 的 `access.api-keys`，保持 `timingSafeEqual` 严格鉴权）。
- 「网关配置与同步」新增脱敏 Key 展示（`gatewayKeyMasked`）与「复制本机网关 Key」按钮（`POST /engine/gateway-key`），方便在 DSH「模型 → 服务商」遇到旧 `DSH_MODEL_API_KEY` 冲突时一键复制替换。

## 1.13.0
- 新增 **CodeArts 码道**（`dsh-model-codearts`）内置回环转发器，使用华为云 `SDK-HMAC-SHA256` 签名直连 `snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions`。
- 自动缓存渠道模型目录至 `channel-models-cache.json`：已登录且支持直连的渠道（`WorkBuddy` / `CodeArts` / `网易有道龙虾` / `果办 OfficeAce`）即使未手动点击「保存选择」，只要开启「自动写回 DSH 服务商」就会自动加入 `模型 → 服务商`。

## 1.12.1
- 修复多区多账号签到遗漏：`workbuddyAction('checkin')` 与 `traeAction('checkin')` 在未指定 `region` 时现均遍历国内与国际双区全部账号；Trae 签到时自动解析真实昵称。
- 签到汇总识别 `busy` 状态（不再显示 `none`），前端状态列统一显示中文标签（`繁忙` / `需客户端` / `需人工验证` / `需重登`）。

## 1.12.0
- 彻底移除外部渠道插件启停列表与 `/dsh/channel-plugins` 路由，回归单插件自包含架构。
- 内置回环网关 `core/local-gateway.js` 新增直连注册与转发 **WorkBuddy**（自动强制上游流式并兼容非流式聚合）、**网易有道龙虾 LobsterAI**、**果办 OfficeAce**，与 API Key 服务商统一受「自动写回 DSH 服务商」开关控制（开启即写回 `dsh-model-*` 至 `模型 → 服务商` 并监听 `127.0.0.1:9934`，关闭即全部清除并停网关）。

## 1.11.2
- 清理全部运行源码、注释与 `README.md` 中对其他插件及旧后台服务的文字引用，并将未使用的历史前端副本移出插件目录备份。

## 1.11.1
- 默认内置回环网关端口由 `8317` 调整为 `9934`（同步更新 `engine-config.js`、`dsh-sync.js`、`local-gateway.js`、`connect-strategy.js`、`control.js` 与前端提示，并更新线上 `engine.yaml` 端口）。

## 1.11.0
- 新增内置轻量回环 OpenAI 兼容网关 `core/local-gateway.js`（仅监听 `127.0.0.1`，自动生成/复用 `DSH_MODEL_API_KEY` 并在宿主进程内注入，支持 `/v1/models`、`/v1/chat/completions` 流式 SSE 与非流式转发、`/v1/responses`；遇外部 `8317` 自动复用）。
- 「自动写回 DSH 服务商」开关联动内置直连网关与 `cordis.patch.yml` 的 `dsh-model-*` 注册（开启即启动网关并写回「模型 → 服务商」，关闭即清除并停网关）。
- 新增白名单渠道对话插件管理接口 `/dsh/channel-plugins` 与界面卡片（可一键启停已安装的渠道对话包）。

## 1.10.3
- 豆包签到页新增本插件内置「打开客户端」按钮直接拉起官方 `Doubao.exe`（仍严格不伪造客户端标识、不绕过官方校验）。

## 1.10.2
- 修复华为云 CodeArts（码道）续期 `HTTP 400 (STS5.1806)`：华为云 STS `refresh_token` 为单次轮换令牌，现已增加 single-flight 防并发重复消费、使用 `acc.clientId` 并在续期成功后原子写回 `.codearts-accounts.json`；仅在已过期或 `401/403` 时续期，积分读取成功时自动清除误报红错。

## 1.10.1
- 修复豆包无头浏览器签到在用户保存裸 `sessionid`（32 位无 `sessionid=` 前缀）时误判「未提供有效的豆包 Cookie」跳过的问题；支持 `.doubao.com` 作用域与可选 `Cookie:` 前缀剥离。

## 1.10.0
- 全渠道浏览器登录 + 本机自动读取共存：在 `1.9.0`（`trae`/`workbuddy`/`codearts`/`qoder`/`officeace`）基础上补齐 `meoo`、`qwenwork`、`lobsterai`、`xiaohuanxiong`、`doubao` 的多槽位共存与去重。
- 修复「供应商页添加模型后对话框看不到」：`syncEngineAndHome()` 在 `engine.yaml` 缺失时自动基于空骨架创建（不再因 `ENOENT` 静默跳过），`POST /dsh/sync` 改为 `reconcile: true` 同步新增/变更模型，并透出本机网关端口监听状态与渠道插件 `enabledModelIds` 提示。
- 新增原创无头浏览器签到模块 `core/headless-checkin.js`（Chrome/Edge `--headless=new` + CDP，默认关闭，绝不伪造客户端标识、遇人机验证或客户端墙立即中止）。
- Meoo 卡片支持 `meoo_ak_...` 回退调用 `GET /open/v1/user` 与 `GET /open/v1/agent/capabilities`，并在界面清晰区分控制面 AK（`meoo_ak_...`）与项目云服务网关 AK（`meoo_project_service_v1.*`）。

## 1.9.0
- 修复 **浏览器登录与本机自动读取账号无法共存**：新增 `getChannelCredentials()` 并改造 `channels.js`（Trae / WorkBuddy / Qoder / CodeArts / OfficeAce），合并展示本机账号与主/备浏览器手动账号（按 token / 真实 `userId` 去重），并标出 `本机` / `浏览器/主用` / `浏览器/备用` 来源标签，支持按来源槽位精确删除。
- 修复 **浏览器添加的账号名称错误**：`core/local-browser-read.js` 不再把 `"Edge Profile 2"` 作为账号备注名返回；新增 `cleanUserLabel` 过滤占位符，并为 Trae 接入官方 `POST /cloudide/api/v3/trae/GetUserInfo`（`x-cloudide-token`）读取真实昵称与 `UserID`，Qoder / 龙虾 / 千问办公 / WorkBuddy / 秒悟同样优先展示真实用户名。
- 秒悟 Meoo 新增尝试读取官方 `GET /open/v1/agent/capabilities`（遇 CLI 令牌 403 `insufficient_scope` 优雅回退），并更新 `NO_CATALOG_GUIDANCE.meoo` 说明网页端为建站 Agent 而非 `/chat/completions` 接口及阿里云百炼跳转引导。

## 1.6.3
- 修复多账号与跨区账号切换：`channels.js` 新增渠道级主用选择（`applyProviderPrimary` + `active-accounts.json[channelId] = "region::accountId"`），解决 WorkBuddy / Qoder / Trae 跨国内与国际站时两个账号同时显示「使用中」且无切换按钮的问题；前端 `LoginPane` 仅对唯一主用账号显示「使用中」，其余账号均显示可点击的「使用此账号」。
- 修复诊断页「连接方式链」误报：`POST /sources/:id/connectivity/probe` 实测 `本机客户端 / CLI`（本地服务探测 `/models`，渠道调用 `channelAccess().load`），不再恒为 `未测`；`DiagPane` 提示条按实际是否测通区分 `ok` / `warn` / `err`。
- 修复 Trae 等含空格路径客户端无法拉起：`core/open-app.js` 改用 PowerShell `Start-Process` + 环境变量传递路径（零引号/空格/Unicode 注入风险），并提供 `cmd start` 与 detached `spawn` 回退，同时补充 `Trae.exe` 与 `ProgramFiles` 安装路径。
- 修复豆包（及小浣熊 / 秒悟 / 千问办公）登录后模型列表空白无引导：无独立模型目录时展示说明与一键跳转按钮（豆包 → 内置「火山方舟（豆包大模型）」`ark`，小浣熊 → 「商汤日日新 SenseNova」`sensenova`）。
- 优化提供商列表排序速度：`GET /overview` 新增纯本地零 HTTP 渠道快照 `quickChannelSnapshot()` 与 30 天用量 `requests30d` 并直接预排序；前端 `ProvidersTab` 增加模块级缓存并流式更新渠道实时数据，消除首屏数秒后跳排。

## 1.6.4
- 修复 Trae 签到报错（`The submitted order parameters are incorrect`）：补齐官方请求体 `{ req_source: 1 }` 与 `x-device-id` / `x-device-type` 请求头（只读 `Trae CN/User/globalStorage/storage.json` 的设备 ID），并统一将失效凭据（`401/403/4014/1001`）映射为清晰的中文提示「登录已失效，请重新登录 Trae」、将 `code === 0` 映射为 `signed`。
- 修复 `traeAction` 用桌面端 JWT 覆盖未过期账号凭据的隐患，改为与 `traeRegion` 一致的安全合并策略。
- 修复 `GET /sources/:id/connectivity` 读取旧版（v1.6.2 前）遗留的 `client: ok=null` 缓存条目；前端 `DiagPane` 初始即展示 `advice` 并按实测结果区分 `ok` / `warn` 配色，`CheckinTab` 多账号汇总不再被单个失效账号掩盖其他成功账号。

## 1.6.5
- 登录弹窗「本地浏览器登录」新增 **「直接读取」** 按钮（`POST /channel/action` `action: 'read-local'`）：优先从本机客户端/凭据文件直读并回填表单（Trae / WorkBuddy / CodeArts / Qoder / 果办 / 秒悟 / 千问办公）；常规浏览器锁定 Cookie 的渠道（豆包 / 小浣熊）给出明确引导。
- 账号使用支持 **多选与全不选**（`action: 'set-accounts'`，写入 `active-accounts.json[channelId + ':selected']`），所有账号行改为独立开关 + 顶部「全选 / 全不选」。
- 模型表确实拿不到上下文 / 倍率 / 能力的单元格保持干净留空，不再堆砌多余的 `—` 占位符。
- 用量面板全面升级：按本机日历边界对齐并补零（`7天` 严格 7 天、`30天` 严格 30 天、`12周` 严格 12 周），支持 **按小时 / 按天 / 按周** 切换、**开始 / 截至日期选择**、横向滑动与 **柱状图点击筛选当日/当周详情及模型明细**，并兼容渠道实时积分展示。
- 诊断页优化：渠道未启用网关接管时不再显示多余的失败「本机网关（备用）」卡片；API 来源未启动可选本机网关时标为中性的「未启动（可选）」而非红色报错。

## 1.6.6
- 账号列表新增 **「+ 添加账号」** 与逐行 **「删除」** 按钮：添加账号时若侧栏已有对应独立插件设置页（如 Trae / WorkBuddy / CodeArts / Qoder / 千问办公 / 豆包）直接跳转，不再重复造轮子；否则打开本地浏览器登录弹窗。
- 新增可逆 `remove-account` 动作（`channels.js`）：删除前自动备份（`.bak`）或将 WorkBuddy 凭据移入 `workbuddy-vault/.trash/`；仅存在于外部客户端目录的账号写入 `hidden-accounts.json` 隐藏，不改动外部客户端文件；同步清理 `active-accounts.json`。
- 彻底修复登录提示条显示英文问题：全部 `CHANNELS[*].loginHint` 改为纯中文；`WEB_LOGIN` / `OFFICIAL_DOCS` / `SWITCH_REASON_TEXT` 改为渲染期延迟求值 `tv(...)`，避免脚本早于 `<html lang="zh">` 加载时冻结成英文。

## 1.6.7
- 接入千问办公官方模型目录 `GET /api/desktop/chat-modes`（`channels.js` `qwenworkModels` & `qwenworkAction`），同步读取上下文长度、积分倍率、推理/多模态能力与中文描述，并接入 `POST /models/test` 实测。
- 修复 `core/open-app.js` 从 Electron 宿主（DSH Desktop）拉起 `Trae CN.exe` / `WorkBuddy.exe` / `Qoder CN.exe` 等客户端无反应的问题：新增 `cleanLaunchEnv()` 剥离 `ELECTRON_RUN_AS_NODE` / `VSCODE_*` / `NODE_OPTIONS` 等继承环境变量，并显式传入 `-WindowStyle Normal`。
- 修复 `ModelTable` 刷新/更新后模型勾选状态丢失：兼容带前缀/不带前缀/大小写差异匹配（如 `qoder/fast` ↔ `fast`、`codearts/glm-5.3` ↔ `GLM-5.3`）。
- 新增页面内 `ConfirmModal` 确认弹窗，替换 Electron 会静默吞掉的 `window.confirm()`（删除账号、移除备用凭据、删除第三方来源均改为真实页内二次确认）。
- 新增前后端版本不一致提示条（`backendVersion`）：当浏览器已热刷到新前端但 DSH 后端未完全重启时顶部直接提示；`UsagePane` 遇旧后端 `invalid_range` 时同步提示需重启 DSH。

## 1.6.8
- 修复 Trae 误将桌面端内部临时令牌（`~/.trae-cn/trae-jwt-token`，不含 `source`/`source_id`）当成有效登录凭据注入的问题（该令牌在 `api.trae.cn` 与 `solo.trae.cn` 均返回 `401 code:1001`）；`quickChannelSnapshot()` 同步移除对该临时文件的误计。
- 如实将 Trae `clientSync` 调整为 `manual`，并更新中文引导提示使用「+ 添加账号」（跳转 Trae 授权页）或「唤起/本地浏览器登录」。

## 1.6.9
- 新增纯 JS、零依赖、只读的本机浏览器登录态读取器 [core/local-browser-read.js](core/local-browser-read.js)（支持已开启调试端口的 CDP 与未加密的 Edge / Chrome / Brave `Local Storage/leveldb` + Snappy 解压；不绕过任何 Chromium `v20` 加密）。
- 「本地浏览器登录」弹窗的 **「直接读取」** 现优先扫描本机浏览器对应站点登录态（未命中再回退本机客户端凭据文件），并修复前端 `readLocal()` 未解包 `/channel/action` 响应 `raw.data` 的 Bug（此前导致即使读到凭据也报错）。
