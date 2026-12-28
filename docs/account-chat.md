# 千问办公、Trae、Qoder 和豆包的账号对话

适用于 dsh-model-providers 1.21.17+。更新后刷新 DSH 页面（必要时重载插件或重启 DSH）：

- **豆包工作**：进入 **设置 → 模型提供商中心 → 豆包 → 账号 / 登录**（或 **模型**），页面上方的 **豆包工作（官方 OpenAPI）** 面板提供完整授权、拉模型、测试与同步到 DSH 功能。
- **Trae 官方 CLI（ACP）**：进入 **Trae → 账号 / 登录** 底部的「官方 CLI（ACP）对话通道」卡片。
- **千问办公 / Qoder**：后端 `/original-accounts/<id>/...` 接口与本地网关保留，可经环境变量或本机接口配置。

在本机通过 localhost 或 127.0.0.1 打开 DSH 页面。远程页面和转发代理无法提交授权或发起测试。

| 提供商 | 默认模型 ID | 对话使用的账号 | 可以选择的内容 |
| --- | --- | --- | --- |
| 千问办公 | `qwenwork/account-agent` | 嵌入式助手应用取得的用户授权 | 官方执行模式 |
| Trae | `trae/account-agent` | 本机 Trae CLI 当前登录账号 | ACP 会话提供的模型 |
| Qoder | `qoder/account-agent` | 本机 Qoder CLI 当前登录账号 | ACP 会话提供的模型 |
| 豆包工作 | `doubao/account-agent` | 豆包开放平台应用取得的用户授权 | 当前用户和应用可选的模型 |

四条路由相互独立。插件不会将请求转给百炼、方舟或其他备用提供商。**账号 / 登录** 页中的主备切换、签到余额和 **客户端目录** 与这里的对话授权分开管理。CLI 或云端应用自己的模型、外部工具和计费设置仍由相应服务控制。

## 千问办公和豆包工作

1. 使用有权限管理的开放平台应用。千问办公使用支持网页 OAuth 的已发布嵌入式助手。豆包工作使用已开通 Agent 接口的应用。在应用管理页登记你控制的回调地址，并发布需要的权限及相关设置。
2. 在 **豆包工作（官方 OpenAPI）** 面板中填写 App ID、App Secret 和完全一致的回调地址。插件接受无预设查询参数、无片段的 HTTPS 地址，或平台允许的本机 HTTP 回调地址。请勿向其他人发送应用密钥、令牌或含授权码的网址。
3. 核对下表的权限。只使用默认助手时可取消「读取目录」。按需勾选「自动刷新」并确保应用已开通 `offline_access`。
4. 点 **生成并打开官方授权页**，确认登录用户并同意。回到插件，将浏览器地址栏里含 `code` 和 `state` 的完整网址粘贴到回调网址输入框，再点 **完成授权**。本插件不额外启动回调服务。请使用保留查询参数且不自动兑换授权码的回调页。每家只保留最近一次授权请求，10 分钟内有效，授权码还受平台有效期限制。

| 提供商 | 必需权限 | 读取目录 |
| --- | --- | --- |
| 千问办公 | `session.session.execute`、`session.session.read` | `session.mode.read` |
| 豆包工作 | `doubao:session:create`、`doubao:session.event:read`、`doubao:session.event:write` | `doubao:model:read` |

已有本应用正式签发的用户访问令牌时，也可在启动 DSH 的环境中提供，重启生效。千问办公需同时设置 `DSH_QWENWORK_APP_ID` 和 `DSH_QWENWORK_ACCESS_TOKEN`，豆包工作使用 `DSH_DOUBAO_USER_ACCESS_TOKEN`。环境变量优先于本机授权文件，令牌到期后由你更新。不要填入网页登录 Cookie 或其他应用的令牌。

**本机存储** 通过界面授权时，访问令牌以明文保存在模型数据目录下的 `account-oauth/<提供商 ID>/grant.json`。仅在选择自动刷新且服务商签发刷新令牌时一并保存刷新令牌和应用密钥。插件按需刷新和替换授权，默认不备份该文件。请限制目录访问权限，不要把它放进云盘、代码仓库或排障附件。**断开授权** 清除该设备上的授权和模型选择。要撤销服务商端的授权，请在服务商侧操作。断开或移除环境变量后检查是否还有其他本机授权。

## Trae 和 Qoder

1. 从 [Trae CLI 官方文档](https://docs.trae.cn/cli_agent-client-protocol) 或 [Qoder CLI 安装文档](https://docs.qoder.com/zh/cli/installation) 获取支持 ACP 的 CLI。以运行 DSH 的同一系统用户登录。Trae 可运行 `traecli` 完成登录，用 `traecli login status` 核对。Qoder 可运行 `qoder login`。确认账号、地区、订阅和计费设置。如需使用原账号额度，请关闭 CLI 自带密钥或自定义模型服务覆盖。
2. 在启动 DSH 的环境中设置 `DSH_ENABLE_ACCOUNT_ACP=1`。为所需服务设置下表中的绝对路径。只配其中一家也可以。Windows 只接受原生 `.exe`，路径不要带命令参数。安装了图形界面不代表已安装 CLI。
3. 完全退出再启动 DSH，回到 **Trae → 账号 / 登录** 的「官方 CLI（ACP）对话通道」卡片检查配置。显示「已配置」只说明找到 CLI 文件，登录和实际可用模型由 CLI 决定。

| 环境变量 | Windows 路径提示 |
| --- | --- |
| `DSH_TRAE_ACP_EXE` | 例如 `C:\Users\你的用户名\AppData\Local\Programs\TraeCLI\bin\traex.exe`。若命令指向 `traecli.cmd`，检查同目录的原生程序。 |
| `DSH_QODER_ACP_EXE` | 指向已安装且支持 `--acp` 的官方原生 CLI，例如 `qoder.exe` 或 `qodercli.exe`，按实际版本选择。 |

每次读取 CLI 目录或发起对话都会在独立临时目录中启动一个子进程。插件不向 CLI 提供客户端文件、终端或 MCP 服务，拒绝 ACP 权限请求。Qoder 启动时禁用内置工具并启用严格 MCP 配置。Trae 请求只读沙箱并添加工具拒绝规则。CLI 仍可能读取用户级配置、钩子和扩展。**只使用可信的官方程序和已检查的配置**，这些限制无法提供操作系统级隔离。要停用 CLI，请关闭提供商开关，或移除相应环境变量后重启 DSH。

## 发送、同步与核对

1. 保持提供商开关开启。先使用默认助手，或点 **读取可用模型**，选择需要的模型或执行模式，再点 **保存模型选择**。所选项使用 `<提供商 ID>/account/<官方 ID>`。目录可能需要额外权限。能列出模型只代表目录查询成功。
2. 在下拉框选择目标后点 **发送测试消息**。确认后才会向目标发送包含「请只回复 OK」的文本请求。此操作可能消耗额度、留下云端记录或触发通知。**豆包工作会以授权用户身份创建可见会话**，会话可出现在豆包工作及相关客户端。不要在测试中加入敏感信息。
3. 确认收到回复后，点 **开启 DSH 同步** 或 **重新同步 DSH**。这是全局开关，会启动本机网关，更新当前 DSH profile 中本插件管理的全部 `dsh-model-*` 服务商。同步时会备份变更前的配置。重启 DSH 后，在模型选择器中找到对应的默认助手或所选模型，开启新的纯文本会话。
4. 对照服务商官方的用量或账单，核对账号、测试时间、模型及计费项。**收到回复只能确认本次对话成功。** 目前没有可靠的逐笔积分核验，普通豆包会员积分能否用于豆包工作接口也未确认。界面不会将其他登录槽位的积分归给当前对话。
5. 单独停用一家时关闭其提供商开关。关闭全局自动写回会移除当前 profile 中所有由插件管理的 `dsh-model-*` 条目并停止内置网关，手工服务商保留。

## 接口与限制

- 复用内置网关，默认 `http://127.0.0.1:9934/v1`，实际地址以界面为准。使用 DSH 本机网关 Bearer 密钥。持有网关密钥的本机程序可直接发起计费请求。不要对外共享密钥或转发端口。无需旧增量包的 9947 端口和独立密钥。
- 支持 `GET /v1/models`、`POST /v1/chat/completions` 和 `POST /v1/responses`，支持 JSON 及 SSE。每次请求新建上游会话，发送本次请求中的文本历史，含系统指令。最多 100 条消息、组装后 60,000 个 UTF-16 代码单元。请先确认可以把这些内容交给目标提供商。
- 只处理文本。可选工具声明不会传给上游。要求工具调用、含工具结果的历史、图片、附件、结构化输出和仅靠上次响应 ID 续聊均不支持。千问办公等待轮次完成后返回最终文本，豆包工作按正式文本块输出。超时或断开时插件尽力取消上游任务。取消无法保证免除已发生的费用。
- 若端口被占用，先查明占用原因，确认内置网关在运行后再同步。权限不足时检查应用版本、授权范围、回调地址、IP 白名单和账号资格。模型不可用时重新读取目录。失败或超时后先核对上游状态再决定是否重试，避免重复计费。

## 官方资料

[千问办公 OpenAPI](https://docs.open.qwenwork.cn/zh/api-reference/openapi) · [千问办公轮次](https://docs.qwenwork.cn/developer-standard/open-api/session/published-get-turn) · [Trae ACP](https://docs.trae.cn/cli_agent-client-protocol) · [Qoder ACP](https://docs.qoder.com/zh/cli/acp) · [Qoder 启动参数](https://docs.qoder.com/zh/cli/cli-reference) · [豆包开放平台](https://open.doubao.com/document/doubao-developer-guide/openapi-call-flow) · [豆包工作事件流](https://open.doubao.com/document/uAjLw4CM/ukTMukTMukTM/doubao/agent-v1/session-event/event-overview.md)
