// 提供商基础资料（公开产品名称、接口地址与说明文案）
export const PROVIDER_CATALOG = [
  {
    "id": "workbuddy",
    "label": "WorkBuddy",
    "kind": "workbuddy",
    "login": "link",
    "variant": "workbuddy",
    "stage": "experimental",
    "pricing": {
      "tier": "free",
      "zh": "账号自带免费积分（剩余见用量）",
      "en": "Free credits on the account (see usage)"
    }
  },
  {
    "id": "workbuddy-ai",
    "label": "WorkBuddy AI",
    "kind": "workbuddy",
    "login": "link",
    "variant": "workbuddy-ai",
    "hidden": true,
    "stage": "experimental",
    "pricing": {
      "tier": "free",
      "zh": "账号自带免费积分（剩余见用量）",
      "en": "Free credits on the account (see usage)"
    }
  },
  {
    "id": "codex",
    "label": "Codex (ChatGPT)",
    "kind": "engine",
    "login": "device",
    "deviceCliFlag": "-codex-device-login",
    "engineProvider": "codex",
    "filePrefix": "codex-",
    "subscribeUrl": "https://chatgpt.com/pricing",
    "pricing": {
      "tier": "paid",
      "zh": "需要 ChatGPT Plus / Pro 订阅",
      "en": "Needs a ChatGPT Plus / Pro subscription"
    }
  },
  {
    "id": "claude",
    "label": "Claude",
    "kind": "engine",
    "login": "paste",
    "engineProvider": "claude",
    "filePrefix": "claude-",
    "riskAck": true,
    "risky": true,
    "subscribeUrl": "https://claude.com/pricing",
    "pricing": {
      "tier": "paid",
      "zh": "需要 Claude Pro / Max 订阅",
      "en": "Needs a Claude Pro / Max subscription"
    }
  },
  {
    "id": "kimi",
    "label": "Kimi",
    "kind": "engine",
    "login": "device",
    "engineProvider": "kimi",
    "filePrefix": "kimi-",
    "subscribeUrl": "https://www.kimi.com/code/#pricing",
    "pricing": {
      "tier": "paid",
      "zh": "需要 Kimi Code 套餐（普通 Kimi 账号调用会被拒）",
      "en": "Needs a Kimi Code plan (a regular Kimi account is refused)"
    }
  },
  {
    "id": "xai",
    "label": "Grok (xAI)",
    "kind": "engine",
    "login": "device",
    "engineProvider": "xai",
    "filePrefix": "xai-",
    "subscribeUrl": "https://grok.com/plans",
    "pricing": {
      "tier": "paid",
      "zh": "需要 SuperGrok 或 X Premium+ 订阅",
      "en": "Needs SuperGrok or X Premium+"
    }
  },
  {
    "id": "meta",
    "label": "Muse (Meta)",
    "kind": "engine",
    "login": "device",
    "engineProvider": "meta",
    "filePrefix": "meta-",
    "pricing": {
      "tier": "paid",
      "zh": "需要 Muse Code 套餐（$5 / 月起），meta.ai 的免费版接不进来",
      "en": "Needs a Muse Code plan (from $5/mo); the free meta.ai tier cannot be used here"
    }
  },
  {
    "id": "antigravity",
    "label": "Antigravity",
    "kind": "engine",
    "login": "paste",
    "engineProvider": "antigravity",
    "filePrefix": "antigravity-",
    "riskAck": true,
    "risky": true,
    "pricing": {
      "tier": "limited",
      "zh": "Google 账号有免费额度，额度有限",
      "en": "Free quota with a Google account, limited"
    }
  },
  {
    "id": "devin",
    "label": "Devin",
    "kind": "engine",
    "login": "paste",
    "engineProvider": "devin",
    "filePrefix": "devin-",
    "subscribeUrl": "https://devin.ai/pricing",
    "probeModel": "devin/swe-1-7-lightning",
    "pricing": {
      "tier": "paid",
      "zh": "需要 Devin Pro（$20 / 月）；免费档实测调用被拒（insufficient_quota）",
      "en": "Needs Devin Pro ($20/mo); the free tier is refused in testing (insufficient_quota)"
    }
  },
  {
    "id": "ollama",
    "label": "Ollama（本地）",
    "kind": "local",
    "login": "none",
    "subscribeUrl": "https://ollama.com/download",
    "pricing": {
      "tier": "free",
      "zh": "本机运行，免费；装好并启动 Ollama、拉一个模型后自动出现",
      "en": "Runs on this machine, free; appears once Ollama is installed, running and has a model"
    }
  },
  {
    "id": "lmstudio",
    "label": "LM Studio（本地）",
    "kind": "local",
    "login": "none",
    "subscribeUrl": "https://lmstudio.ai",
    "pricing": {
      "tier": "free",
      "zh": "本机运行，免费；在 LM Studio 里打开本地服务（Developer → Start Server）后自动出现",
      "en": "Runs on this machine, free; appears once the LM Studio local server is started (Developer → Start Server)"
    }
  },
  {
    "id": "gemini",
    "label": "Gemini（Google AI Studio）",
    "kind": "apikey",
    "login": "key",
    "network": "proxy",
    "authKind": "official_api",
    "highlight": "免费日配额·长上下文",
    "subscribeUrl": "https://aistudio.google.com/apikey",
    "pricing": {
      "tier": "limited",
      "zh": "免费 key，每天有次数上限；免费档的对话可能被用来训练模型",
      "en": "Free key with daily limits; free-tier prompts may be used for training"
    },
    "base": "https://generativelanguage.googleapis.com/v1beta/openai"
  },
  {
    "id": "groq",
    "label": "Groq",
    "kind": "apikey",
    "login": "key",
    "network": "proxy",
    "authKind": "official_api",
    "highlight": "极速免费档",
    "subscribeUrl": "https://console.groq.com/keys",
    "pricing": {
      "tier": "limited",
      "zh": "免费 key，每个模型每分钟 / 每天有上限",
      "en": "Free key with per-model per-minute / per-day limits"
    },
    "base": "https://api.groq.com/openai/v1"
  },
  {
    "id": "openrouter",
    "label": "OpenRouter",
    "kind": "apikey",
    "login": "key",
    "network": "proxy",
    "authKind": "gateway",
    "highlight": ":free 免费模型池",
    "subscribeUrl": "https://openrouter.ai/keys",
    "pricing": {
      "tier": "limited",
      "zh": "名字带 :free 的模型免费（每天约 50 次，充值 10 美元后约 1000 次）；其余按量付费",
      "en": ":free models are free (about 50/day, about 1,000/day after a $10 top-up); others pay as you go"
    },
    "base": "https://openrouter.ai/api/v1"
  },
  {
    "id": "siliconflow",
    "label": "硅基流动 SiliconFlow",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "实名送小模型免费",
    "subscribeUrl": "https://cloud.siliconflow.cn/account/ak",
    "pricing": {
      "tier": "limited",
      "zh": "实名认证后部分小模型免费（限速）；其余按量付费",
      "en": "Some small models are free after identity verification (rate limited); others pay as you go"
    },
    "base": "https://api.siliconflow.cn/v1",
    "listQuery": "type=text&sub_type=chat"
  },
  {
    "id": "zhipu",
    "label": "智谱 GLM",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "Flash 免费模型",
    "subscribeUrl": "https://open.bigmodel.cn/usercenter/apikeys",
    "pricing": {
      "tier": "limited",
      "zh": "GLM-4.7-Flash、GLM-4.6V-Flash 免费（官方价格页）；名字带 Flash 的其他模型多数收费，其余按量付费。国内直连",
      "en": "GLM-4.7-Flash and GLM-4.6V-Flash are free (official pricing page); most other Flash-named models are paid, the rest pay as you go. Reachable from China"
    },
    "base": "https://open.bigmodel.cn/api/paas/v4",
    "fallbackModels": [
      "glm-4.7-flash",
      "glm-4.6",
      "glm-4.5-air"
    ]
  },
  {
    "id": "spark",
    "label": "讯飞星火",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://console.xfyun.cn/services/cbm",
    "pricing": {
      "tier": "limited",
      "zh": "按量计费；key 填控制台里的 APIPassword。国内直连",
      "en": "Pay as you go; use the APIPassword from the console. Reachable from China"
    },
    "base": "https://spark-api-open.xf-yun.com/v1",
    "fallbackModels": [
      "lite",
      "generalv3",
      "pro-128k",
      "generalv3.5",
      "max-32k",
      "4.0Ultra"
    ]
  },
  {
    "id": "qianfan",
    "label": "百度千帆",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://console.bce.baidu.com/iam/#/iam/apikey/list",
    "pricing": {
      "tier": "limited",
      "zh": "按量计费。国内直连",
      "en": "Pay as you go. Reachable from China"
    },
    "base": "https://qianfan.baidubce.com/v2",
    "fallbackModels": [
      "ernie-speed-128k",
      "ernie-lite-8k",
      "ernie-4.5-turbo-128k",
      "deepseek-v3"
    ]
  },
  {
    "id": "ark",
    "label": "火山方舟（豆包大模型）",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "新户限时免费额",
    "subscribeUrl": "https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey",
    "pricing": {
      "tier": "paid",
      "zh": "按量付费，新用户有限时免费额度；模型要先在控制台开通。国内直连",
      "en": "Pay as you go with a time-limited free quota for new users; enable models in the console first. Reachable from China"
    },
    "base": "https://ark.cn-beijing.volces.com/api/v3",
    "fallbackModels": [
      "doubao-seed-1-6-flash-250615",
      "doubao-seed-1-6-250615",
      "deepseek-v3-1-250821"
    ]
  },
  {
    "id": "minimax",
    "label": "MiniMax 开放平台",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://platform.minimaxi.com/user-center/basic-information/interface-key",
    "pricing": {
      "tier": "paid",
      "zh": "按量付费或 Coding Plan 套餐。国内直连",
      "en": "Pay as you go or a Coding Plan. Reachable from China"
    },
    "base": "https://api.minimaxi.com/v1",
    "fallbackModels": [
      "MiniMax-M2",
      "MiniMax-M1",
      "MiniMax-Text-01"
    ]
  },
  {
    "id": "modelarts",
    "label": "华为云 ModelArts",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://console.huaweicloud.com/modelarts/?region=cn-southwest-2#/model-studio/authmanage",
    "pricing": {
      "tier": "paid",
      "zh": "按量付费，新用户有免费额度；模型要先在 ModelArts Studio 里开通。国内直连",
      "en": "Pay as you go with a free quota for new users; enable models in ModelArts Studio first. Reachable from China"
    },
    "base": "https://api.modelarts-maas.com/v1",
    "fallbackModels": [
      "DeepSeek-V3",
      "DeepSeek-R1",
      "qwen3-235b-a22b"
    ]
  },
  {
    "id": "modelscope",
    "label": "魔搭 ModelScope",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "约2000次/天免费",
    "subscribeUrl": "https://modelscope.cn/my/myaccesstoken",
    "pricing": {
      "tier": "limited",
      "zh": "每天约 2000 次免费调用（单个模型另有上限，北京时间 0 点重置）；要先绑定阿里云账号。key 填魔搭的访问令牌。国内直连",
      "en": "About 2,000 free calls a day (each model has its own cap; resets at midnight Beijing time); link an Alibaba Cloud account first. Use your ModelScope access token. Reachable from China"
    },
    "base": "https://api-inference.modelscope.cn/v1"
  },
  {
    "id": "hunyuan",
    "label": "腾讯混元",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://console.cloud.tencent.com/hunyuan/start",
    "pricing": {
      "tier": "limited",
      "zh": "按量计费。国内直连",
      "en": "Pay as you go. Reachable from China"
    },
    "base": "https://api.hunyuan.cloud.tencent.com/v1",
    "fallbackModels": [
      "hunyuan-lite",
      "hunyuan-turbos-latest"
    ]
  },
  {
    "id": "dashscope",
    "label": "阿里云百炼",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "新户每模型100万免费",
    "subscribeUrl": "https://bailian.console.aliyun.com/?tab=model#/api-key",
    "pricing": {
      "tier": "paid",
      "zh": "按量付费；新用户每个模型约 100 万 token 免费（北京地域，约 90 天有效）。国内直连",
      "en": "Pay as you go; new users get about 1M free tokens per model (Beijing region, valid about 90 days). Reachable from China"
    },
    "base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "fallbackModels": [
      "qwen-turbo",
      "qwen-plus",
      "qwen-max"
    ]
  },
  {
    "id": "moonshot",
    "label": "Moonshot（Kimi 开放平台）",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://platform.moonshot.cn/console/api-keys",
    "pricing": {
      "tier": "paid",
      "zh": "按量付费（Kimi 官方 API，和 Kimi Code 套餐是两回事）。国内直连",
      "en": "Pay as you go (the official Kimi API, separate from the Kimi Code plan). Reachable from China"
    },
    "base": "https://api.moonshot.cn/v1"
  },
  {
    "id": "stepfun",
    "label": "阶跃星辰 StepFun",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://platform.stepfun.com/interface-key",
    "pricing": {
      "tier": "paid",
      "zh": "按量付费。国内直连",
      "en": "Pay as you go. Reachable from China"
    },
    "base": "https://api.stepfun.com/v1"
  },
  {
    "id": "mistral",
    "label": "Mistral",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://console.mistral.ai/api-keys",
    "pricing": {
      "tier": "limited",
      "zh": "免费的 Experiment 档：验证手机号即可，不用信用卡；限速，免费档的请求可能被用来训练模型",
      "en": "Free Experiment plan: verify a phone number, no card needed; rate limited, and free-tier requests may be used for training"
    },
    "base": "https://api.mistral.ai/v1"
  },
  {
    "id": "nvidia",
    "label": "NVIDIA（build.nvidia.com）",
    "kind": "apikey",
    "login": "key",
    "network": "proxy",
    "authKind": "official_api",
    "highlight": "免卡试用开源池",
    "subscribeUrl": "https://build.nvidia.com/settings/api-keys",
    "pricing": {
      "tier": "limited",
      "zh": "开发者试用免费，按每分钟次数限速（各模型不同）；不用信用卡",
      "en": "Free developer trial, rate limited per minute (varies by model); no card needed"
    },
    "base": "https://integrate.api.nvidia.com/v1"
  },
  {
    "id": "deepseek",
    "label": "DeepSeek 官方",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "官方低价·稳定",
    "subscribeUrl": "https://platform.deepseek.com/api_keys",
    "pricing": {
      "tier": "paid",
      "zh": "按量付费（价格低）",
      "en": "Pay as you go (low prices)"
    },
    "base": "https://api.deepseek.com/v1"
  },
  {
    "id": "cloudflare",
    "label": "Cloudflare Workers AI",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://dash.cloudflare.com/profile/api-tokens",
    "pricing": {
      "tier": "limited",
      "zh": "免费计划每天 1 万 Neurons，超额即停（不扣钱）；地址要填带账户 ID 的",
      "en": "10,000 Neurons a day on the free plan, stops when used up (no charge); the URL includes your account ID"
    },
    "base": "",
    "baseHint": "https://api.cloudflare.com/client/v4/accounts/<账户 ID>/ai/v1",
    "fallbackModels": [
      "@cf/openai/gpt-oss-120b",
      "@cf/openai/gpt-oss-20b",
      "@cf/meta/llama-4-scout-17b-16e-instruct"
    ]
  },
  {
    "id": "scnet",
    "label": "超算互联网 SCNet",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://www.scnet.cn/",
    "pricing": {
      "tier": "paid",
      "zh": "新用户实名后可领 1 亿 Token（到 2026-12-31，每日限量），用完扣现金余额。国内直连",
      "en": "New verified users can claim 100M tokens (until 2026-12-31, daily limited); after that it uses your cash balance. Reachable from China"
    },
    "base": "https://api.scnet.cn/api/llm/v1"
  },
  {
    "id": "ling",
    "label": "蚂蚁百灵 Ling",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://ling.tbox.cn/open",
    "pricing": {
      "tier": "paid",
      "zh": "每月 1 日送 10 元抵扣券，新用户另送 20 元；用完按量付费。国内直连",
      "en": "¥10 credit on the 1st of each month, ¥20 more for new users; pay as you go after that. Reachable from China"
    },
    "base": "https://api.ant-ling.com/v1"
  },
  {
    "id": "tokenhub",
    "label": "腾讯云 TokenHub",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://console.cloud.tencent.com/tokenhub",
    "pricing": {
      "tier": "paid",
      "zh": "新人语言模型送 100 万 Token（到 2026-12-31）；用完按量付费。国内直连",
      "en": "1M tokens for new users (until 2026-12-31); pay as you go after that. Reachable from China"
    },
    "base": "https://tokenhub.tencentmaas.com/v1"
  },
  {
    "id": "intern",
    "label": "书生 InternLM",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://internlm.intern-ai.org.cn/api/tokens",
    "pricing": {
      "tier": "limited",
      "zh": "测试期每月送免费额度，以账户为准。国内直连",
      "en": "Free monthly credits during the beta; see your account. Reachable from China"
    },
    "base": "https://chat.intern-ai.org.cn/api/v1"
  },
  {
    "id": "sensenova",
    "label": "商汤日日新 SenseNova",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://platform.sensenova.cn/console/keys",
    "pricing": {
      "tier": "limited",
      "zh": "公测期有积分池（滚动 5 小时、每周两层上限，Flash-Lite 另有专属额度），以账户页为准；手机号注册后创建 sk- 开头的 key。国内直连",
      "en": "Public beta credit pools (rolling 5-hour and weekly caps, plus a Flash-Lite pool); see your account page. Register with a phone number and create an sk- key. Reachable from China"
    },
    "base": "https://token.sensenova.cn/v1",
    "fallbackModels": [
      "sensenova-6.8-flash-lite",
      "sensenova-6.8-flash",
      "deepseek-flash",
      "glm-5.3",
      "kimi-k3"
    ]
  },
  {
    "id": "kilo",
    "label": "Kilo Gateway",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://app.kilo.ai",
    "pricing": {
      "tier": "limited",
      "zh": "平台标明价格为 0 的模型（:free、isFree）免费；其余按量付费。要能上外网",
      "en": "Models the platform prices at 0 (:free, isFree) are free; others pay as you go. Needs access outside China"
    },
    "base": "https://api.kilo.ai/api/gateway"
  },
  {
    "id": "zenmux",
    "label": "ZenMux",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://zenmux.ai",
    "pricing": {
      "tier": "limited",
      "zh": "名字标「(Free)」的模型免费；其余按量付费。要能上外网",
      "en": "Models labelled \"(Free)\" are free; others pay as you go. Needs access outside China"
    },
    "base": "https://zenmux.ai/api/v1"
  },
  {
    "id": "orcarouter",
    "label": "OrcaRouter",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://www.orcarouter.ai",
    "pricing": {
      "tier": "limited",
      "zh": "orcarouter/free 和 -free 结尾的模型官方标价为 0（限速）；其余按量付费。要能上外网",
      "en": "orcarouter/free and the -free models are priced at 0 (rate limited); others pay as you go. Needs access outside China"
    },
    "base": "https://api.orcarouter.ai/v1"
  },
  {
    "id": "sambanova",
    "label": "SambaNova Cloud",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://cloud.sambanova.ai/apis",
    "pricing": {
      "tier": "limited",
      "zh": "没绑付款方式时是免费档（限速），新账号送 5 美元额度（30 天）；绑卡后按量付费。要能上外网",
      "en": "Free tier (rate limited) while no payment method is linked, plus $5 credit for new accounts (30 days); pay as you go after linking a card. Needs access outside China"
    },
    "base": "https://api.sambanova.ai/v1"
  },
  {
    "id": "huggingface",
    "label": "Hugging Face Inference Providers",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://huggingface.co/settings/tokens",
    "pricing": {
      "tier": "limited",
      "zh": "免费用户每月送 0.10 美元额度、不能按量付费；PRO 用户超额会扣钱。要能上外网",
      "en": "Free users get $0.10 a month and no pay as you go; PRO users are charged beyond their credit. Needs access outside China"
    },
    "base": "https://router.huggingface.co/v1"
  },
  {
    "id": "ollama-cloud",
    "label": "Ollama Cloud",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://ollama.com/settings/keys",
    "pricing": {
      "tier": "limited",
      "zh": "免费计划按 GPU 时间限量（每 5 小时、每周重置），不用绑卡；Pro / Max 是包月订阅。要能上外网",
      "en": "Free plan limited by GPU time (resets every 5 hours and weekly), no card; Pro / Max are monthly plans. Needs access outside China"
    },
    "base": "https://ollama.com/v1"
  },
  {
    "id": "amd-tokenlab",
    "label": "AMD Token Lab（国际版）",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://notebooks.amd.com/tokenlab",
    "pricing": {
      "tier": "limited",
      "zh": "加入 AMD AI 开发者计划（Global）送点数，用 Gemma、DeepSeek 等开源模型；不用绑卡。要能上外网",
      "en": "Complimentary points with the AMD AI Developer Program (Global) for open models such as Gemma and DeepSeek; no card needed. Needs access outside China"
    },
    "base": "https://api.tokenlab.amd.com/v1"
  },
  {
    "id": "teleai",
    "label": "中国电信星辰 TeleAI",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://console.teleai.com.cn/model-service-web/system-management/api-key",
    "pricing": {
      "tier": "paid",
      "zh": "星辰大模型开放平台的 API key（和 TeleAgent 智能体的积分是两回事）；按 Token 套餐 / 按量计费。国内直连",
      "en": "API key from the TeleAI model platform (separate from TeleAgent points); billed by token plan or usage. Reachable from China"
    },
    "base": "https://api-maas.teleai.com.cn/v1",
    "fallbackModels": [
      "Xing4.0-29B-A4B"
    ]
  },
  {
    "id": "comate",
    "label": "百度 Comate（文心快码）",
    "kind": "apikey",
    "login": "key",
    "stage": "experimental",
    "network": "cn_direct",
    "authKind": "unofficial",
    "highlight": "Auto-Free兜底",
    "subscribeUrl": "https://comate.baidu.com",
    "pricing": {
      "tier": "limited",
      "zh": "实验性：个人版免费基础补全、高级版含 Auto-Free 兜底；需填 License JWT（非官方直连有风控风险）。讯飞 iFlyCode 已停服未收录",
      "en": "Experimental: free basic tier / Auto-Free fallback; requires License JWT (unofficial access carries ToS risk)"
    },
    "base": "https://comate.baidu.com/autowork/v1",
    "fallbackModels": [
      "auto-free",
      "deepseek-v3",
      "ernie-4.5"
    ]
  },
  {
    "id": "codegeex",
    "label": "智谱 CodeGeeX",
    "kind": "apikey",
    "login": "key",
    "stage": "experimental",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "个人补全免费",
    "subscribeUrl": "https://codegeex.cn",
    "pricing": {
      "tier": "free",
      "zh": "个人基础补全永久免费且支持离线本地模型；API 对话推荐直接使用已有「智谱 AI」通道",
      "en": "Free personal completion and local offline mode; for API chat prefer the built-in Zhipu provider"
    },
    "base": "https://open.bigmodel.cn/api/paas/v4",
    "fallbackModels": [
      "codegeex-4"
    ]
  },
  {
    "id": "joycode",
    "label": "京东 JoyCode",
    "kind": "apikey",
    "login": "key",
    "stage": "experimental",
    "network": "cn_direct",
    "authKind": "gateway",
    "subscribeUrl": "https://joycode.jd.com",
    "pricing": {
      "tier": "limited",
      "zh": "实验性预设：团队版限时送积分；请填入自有或兼容网关地址与 Token",
      "en": "Experimental preset: limited-time team credits; configure a compatible gateway URL and token"
    },
    "base": ""
  },
  {
    "id": "catpaw",
    "label": "美团 CatPaw IDE / NoCode",
    "kind": "apikey",
    "login": "key",
    "stage": "experimental",
    "network": "cn_direct",
    "authKind": "gateway",
    "subscribeUrl": "https://nocode.cn",
    "pricing": {
      "tier": "limited",
      "zh": "实验性预设：公测期含体验额度；直连 API 推荐改用下方「美团 LongCat」",
      "en": "Experimental preset: beta trial quota; for direct API prefer the Meituan LongCat provider"
    },
    "base": ""
  },
  {
    "id": "codefuse",
    "label": "蚂蚁 CodeFuse",
    "kind": "apikey",
    "login": "key",
    "stage": "experimental",
    "network": "cn_direct",
    "authKind": "gateway",
    "subscribeUrl": "https://codefuse.ai",
    "pricing": {
      "tier": "limited",
      "zh": "实验性预设：基于 OpenSumi 的 AI 编程 IDE；请填入兼容网关地址与 Key",
      "en": "Experimental preset: OpenSumi-based AI coding IDE; enter a compatible gateway URL and key"
    },
    "base": ""
  },
  {
    "id": "github-copilot",
    "label": "GitHub Copilot",
    "kind": "apikey",
    "login": "key",
    "stage": "experimental",
    "network": "proxy",
    "authKind": "oauth",
    "highlight": "设备码OAuth·Free档",
    "subscribeUrl": "https://github.com/features/copilot/plans",
    "pricing": {
      "tier": "limited",
      "zh": "Free 档每月 2,000 次补全 + 有限对话/Agent；支持本机 hosts.json 自动复用、ENV 或 OAuth Token 自动换票。注：GitHub Models 已于 2026-07 退役",
      "en": "Free tier includes 2,000 completions/mo + limited chat/agent; auto-reads local hosts.json or OAuth token. Note: GitHub Models retired in Jul 2026"
    },
    "base": "https://api.githubcopilot.com",
    "fallbackModels": [
      "gpt-4o",
      "gpt-4.1",
      "claude-3.5-sonnet",
      "claude-sonnet-4",
      "o3-mini"
    ]
  },
  {
    "id": "kiro",
    "label": "Kiro (AWS)",
    "kind": "apikey",
    "login": "key",
    "stage": "experimental",
    "network": "proxy",
    "authKind": "gateway",
    "allowLoopback": true,
    "highlight": "50免费额度/月",
    "subscribeUrl": "https://kiro.dev",
    "pricing": {
      "tier": "limited",
      "zh": "Free 档每月 50 credits（免绑卡），含 Claude / Qwen3 Coder / DeepSeek；自动读 ~/.aws/sso/cache，对话需配 OpenAI 兼容网关地址。Amazon Q 正向 Kiro 迁移",
      "en": "Free tier gives 50 credits/mo (no card) with Claude / Qwen3 Coder / DeepSeek; reads ~/.aws/sso/cache and pairs with an OpenAI-compatible gateway"
    },
    "base": "",
    "fallbackModels": [
      "claude-sonnet-4.5",
      "qwen3-coder-next",
      "deepseek-v3.2",
      "minimax-m2.1"
    ]
  },
  {
    "id": "gemini-cli",
    "label": "Gemini CLI (OAuth 独立配额)",
    "kind": "apikey",
    "login": "key",
    "stage": "experimental",
    "network": "proxy",
    "authKind": "gateway",
    "subscribeUrl": "https://github.com/google-gemini/gemini-cli",
    "pricing": {
      "tier": "limited",
      "zh": "相比 AI Studio Key 拥有独立 CLI OAuth 额度；配合本机 CLIProxyAPI / AIClient-2-API 等兼容代理地址接入",
      "en": "Separate CLI OAuth quota from AI Studio keys; connect via a local OpenAI-compatible proxy such as CLIProxyAPI"
    },
    "base": ""
  },
  {
    "id": "zed-ai",
    "label": "Zed AI",
    "kind": "apikey",
    "login": "key",
    "stage": "experimental",
    "network": "proxy",
    "authKind": "gateway",
    "subscribeUrl": "https://zed.dev/pricing",
    "pricing": {
      "tier": "paid",
      "zh": "个人编辑器免费支持 BYOK；Pro 含 $5/月托管额度；可填入兼容代理地址与 Token",
      "en": "Free personal editor with BYOK; Pro includes $5/mo hosted credits"
    },
    "base": ""
  },
  {
    "id": "windsurf",
    "label": "Windsurf",
    "kind": "apikey",
    "login": "key",
    "stage": "experimental",
    "network": "proxy",
    "authKind": "gateway",
    "subscribeUrl": "https://windsurf.com/pricing",
    "pricing": {
      "tier": "limited",
      "zh": "Free 档体验额度较小（补全无限、Agent 有限）；可填入兼容代理地址与 Token",
      "en": "Light free agent quota (unlimited tab); enter a compatible proxy URL and token"
    },
    "base": ""
  },
  {
    "id": "pollinations",
    "label": "Pollinations.ai（免 Key 免费）",
    "kind": "apikey",
    "login": "key",
    "allowEmptyKey": true,
    "network": "proxy",
    "authKind": "official_api",
    "highlight": "免注册免Key",
    "subscribeUrl": "https://pollinations.ai",
    "pricing": {
      "tier": "free",
      "zh": "免注册、免真实 API Key（随便填非空字符即可），完全免费支持多模态 OpenAI 兼容接口",
      "en": "Free and no signup required (enter any placeholder key); OpenAI-compatible multimodal endpoint"
    },
    "base": "https://text.pollinations.ai/openai",
    "fallbackModels": [
      "openai",
      "openai-fast",
      "mistral",
      "qwen-coder"
    ]
  },
  {
    "id": "gitee-ai",
    "label": "Gitee AI 模力方舟",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "每日免费额度",
    "subscribeUrl": "https://ai.gitee.com",
    "pricing": {
      "tier": "limited",
      "zh": "提供大量完全免费开源模型 Serverless API，普通注册用户每日享有免费调用次数；国内直连",
      "en": "Daily free serverless quota across open-source models; reachable from China"
    },
    "base": "https://api.moark.com/v1",
    "fallbackModels": [
      "DeepSeek-R1",
      "DeepSeek-V3",
      "Qwen2.5-72B-Instruct"
    ]
  },
  {
    "id": "infini-ai",
    "label": "无问芯穹 Infini-AI",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "注册送体验金",
    "subscribeUrl": "https://cloud.infini-ai.com",
    "pricing": {
      "tier": "limited",
      "zh": "注册常送数十元体验金（数百万 Tokens），支持满血 DeepSeek、Qwen 等；国内直连",
      "en": "Signup trial credits covering millions of tokens (DeepSeek, Qwen, etc.); reachable from China"
    },
    "base": "https://cloud.infini-ai.com/maas/v1",
    "fallbackModels": [
      "deepseek-r1",
      "deepseek-v3",
      "qwen2.5-72b-instruct"
    ]
  },
  {
    "id": "ppio",
    "label": "PPIO 派欧云",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "社区免费通道",
    "subscribeUrl": "https://ppio.com",
    "pricing": {
      "tier": "limited",
      "zh": "新户常赠 15 元代金券，且提供 /community 社区免费满血模型通道；国内直连",
      "en": "Signup voucher plus free /community open model endpoints; reachable from China"
    },
    "base": "https://api.ppinfra.com/v3/openai",
    "fallbackModels": [
      "deepseek/deepseek-r1/community",
      "deepseek/deepseek-v3/community"
    ]
  },
  {
    "id": "aihubmix",
    "label": "AIHubMix",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "gateway",
    "highlight": "-free免费专区",
    "subscribeUrl": "https://aihubmix.com",
    "pricing": {
      "tier": "limited",
      "zh": "全球模型聚合网关，设庞大 -free 免费专区（低额激活后每日共享约 100 万 Tokens 免费池）",
      "en": "Unified model gateway with a large -free model pool (daily free quota after minimal activation)"
    },
    "base": "https://aihubmix.com/v1"
  },
  {
    "id": "302ai",
    "label": "302.AI",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "gateway",
    "highlight": "新户$1试用",
    "subscribeUrl": "https://302.ai",
    "pricing": {
      "tier": "limited",
      "zh": "零月费按量付费聚合平台，新用户注册绑手机常送 $1 试用额度",
      "en": "Pay-as-you-go aggregator with $1 signup trial credit and no monthly fee"
    },
    "base": "https://api.302.ai/v1"
  },
  {
    "id": "cerebras",
    "label": "Cerebras Inference",
    "kind": "apikey",
    "login": "key",
    "network": "proxy",
    "authKind": "official_api",
    "highlight": "~3000 tok/s",
    "subscribeUrl": "https://cloud.cerebras.ai",
    "pricing": {
      "tier": "limited",
      "zh": "晶圆级芯片极速推理（最高 ~3000 tok/s），开发者计划含免费体验额度",
      "en": "Wafer-scale ultra-fast inference (~3000 tok/s) with free developer tier / trial credits"
    },
    "base": "https://api.cerebras.ai/v1",
    "fallbackModels": [
      "gpt-oss-120b",
      "llama-3.3-70b"
    ]
  },
  {
    "id": "cohere",
    "label": "Cohere",
    "kind": "apikey",
    "login": "key",
    "network": "proxy",
    "authKind": "official_api",
    "highlight": "1000次/月免费",
    "subscribeUrl": "https://dashboard.cohere.com/api-keys",
    "pricing": {
      "tier": "limited",
      "zh": "免费 Trial Key（免绑卡）：每月 1,000 次调用、20 RPM，适合原型与评估",
      "en": "Free trial API key (no card): 1,000 calls/mo, 20 RPM for prototyping"
    },
    "base": "https://api.cohere.com/compatibility/v1",
    "fallbackModels": [
      "command-a-03-2025",
      "command-r-plus-08-2024"
    ]
  },
  {
    "id": "mimo",
    "label": "小米 MiMo",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "1M上下文·全模态",
    "subscribeUrl": "https://platform.xiaomimimo.com",
    "pricing": {
      "tier": "limited",
      "zh": "全模态 + 1M 上下文 + Thinking 模式，兼容 OpenAI/Anthropic，含新户体验额度",
      "en": "Multimodal 1M-context reasoning models (OpenAI/Anthropic compatible) with trial credits"
    },
    "base": "https://api.xiaomimimo.com/v1"
  },
  {
    "id": "longcat",
    "label": "美团 LongCat",
    "kind": "apikey",
    "login": "key",
    "network": "cn_direct",
    "authKind": "official_api",
    "highlight": "1M上下文·Agent编程",
    "subscribeUrl": "https://longcat.chat",
    "pricing": {
      "tier": "limited",
      "zh": "1M 上下文、主打 Agentic Coding，兼容 OpenAI/Anthropic，有开发者测试额度",
      "en": "1M-context agentic coding models (OpenAI/Anthropic compatible) with developer trial quota"
    },
    "base": "https://api.longcat.chat/openai/v1"
  },
  {
    "id": "puter",
    "label": "Puter AI",
    "kind": "apikey",
    "login": "key",
    "allowEmptyKey": true,
    "network": "proxy",
    "authKind": "gateway",
    "highlight": "轻量零Key",
    "subscribeUrl": "https://puter.com",
    "pricing": {
      "tier": "limited",
      "zh": "主打零 Key / User-Pays 轻量前端调用；后端大批量可能触发验证或限额",
      "en": "Lightweight zero-key / user-pays endpoint; heavy backend traffic may hit limits"
    },
    "base": "https://api.puter.com/puterai/openai/v1"
  },
  {
    "id": "upstage",
    "label": "Upstage (Solar Pro)",
    "kind": "apikey",
    "login": "key",
    "network": "proxy",
    "authKind": "official_api",
    "highlight": "Solar Pro",
    "subscribeUrl": "https://console.upstage.ai",
    "pricing": {
      "tier": "limited",
      "zh": "Studio 含个人免费层与不定期新户 API 体验金，兼容 OpenAI 接口",
      "en": "Free Studio tier and occasional API trial credits; OpenAI-compatible"
    },
    "base": "https://api.upstage.ai/v1",
    "fallbackModels": [
      "solar-pro"
    ]
  },
  {
    "id": "chutes",
    "label": "Chutes AI",
    "kind": "apikey",
    "login": "key",
    "network": "proxy",
    "authKind": "gateway",
    "highlight": "TEE极低价开源池",
    "subscribeUrl": "https://chutes.ai",
    "pricing": {
      "tier": "paid",
      "zh": "一次性充值 $5 激活后享极低价开源模型池（支持 TEE 机密计算）",
      "en": "Ultra-low-cost open model pool with TEE confidential computing ($5 one-time activation)"
    },
    "base": "https://llm.chutes.ai/v1"
  },
  {
    "id": "together",
    "label": "Together AI",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://api.together.ai",
    "pricing": {
      "tier": "paid",
      "zh": "老牌开源模型推理云，模型齐全、稳定性高（预充值按量计费）",
      "en": "Established open-model inference cloud (prepaid pay-as-you-go)"
    },
    "base": "https://api.together.xyz/v1"
  },
  {
    "id": "fireworks",
    "label": "Fireworks AI",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://fireworks.ai",
    "pricing": {
      "tier": "paid",
      "zh": "低延迟 Serverless 推理，偶有新户体验金（按量计费）",
      "en": "Low-latency serverless inference with occasional signup credits (pay-as-you-go)"
    },
    "base": "https://api.fireworks.ai/inference/v1"
  },
  {
    "id": "deepinfra",
    "label": "DeepInfra",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://deepinfra.com",
    "pricing": {
      "tier": "paid",
      "zh": "开源模型单价极低，纯按量付费（无永久免费层）",
      "en": "Very low per-token pricing for open-weight models (pay-as-you-go)"
    },
    "base": "https://api.deepinfra.com/v1/openai"
  },
  {
    "id": "novita",
    "label": "Novita AI",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://novita.ai",
    "pricing": {
      "tier": "paid",
      "zh": "开源 LLM 与多模态 Serverless API，常有折扣定价（按量计费）",
      "en": "Open LLM and multimodal serverless API with frequent discounts (pay-as-you-go)"
    },
    "base": "https://api.novita.ai/v3/openai"
  },
  {
    "id": "baseten",
    "label": "Baseten",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://baseten.co",
    "pricing": {
      "tier": "paid",
      "zh": "面向专属 GPU / Serverless 模型部署的 OpenAI 兼容端点",
      "en": "Serverless & dedicated GPU deployment platform (OpenAI-compatible)"
    },
    "base": "https://inference.baseten.co/v1"
  },
  {
    "id": "perplexity",
    "label": "Perplexity (Sonar)",
    "kind": "apikey",
    "login": "key",
    "network": "proxy",
    "authKind": "official_api",
    "highlight": "实时联网Sonar",
    "subscribeUrl": "https://www.perplexity.ai/settings/api",
    "pricing": {
      "tier": "paid",
      "zh": "自带实时联网检索能力的 Sonar 系列模型 API（纯付费）",
      "en": "Web-grounded Sonar models with live search (paid)"
    },
    "base": "https://api.perplexity.ai",
    "fallbackModels": [
      "sonar",
      "sonar-pro"
    ]
  },
  {
    "id": "yi",
    "label": "零一万物 Yi",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://platform.lingyiwanwu.com",
    "pricing": {
      "tier": "paid",
      "zh": "零一万物官方开放平台（Yi 系列），兼容 OpenAI 接口；国内直连",
      "en": "01.AI official OpenAI-compatible API (Yi models); reachable from China"
    },
    "base": "https://api.lingyiwanwu.com/v1"
  },
  {
    "id": "baichuan",
    "label": "百川智能 Baichuan",
    "kind": "apikey",
    "login": "key",
    "subscribeUrl": "https://platform.baichuan-ai.com",
    "pricing": {
      "tier": "paid",
      "zh": "百川官方开放平台（Baichuan 系列），兼容 OpenAI 接口；国内直连",
      "en": "Baichuan AI official OpenAI-compatible API; reachable from China"
    },
    "base": "https://api.baichuan-ai.com/v1"
  },
  {
    "id": "newapi",
    "label": "New API / One API（自建中转）",
    "kind": "apikey",
    "login": "key",
    "authKind": "gateway",
    "pricing": {
      "tier": "paid",
      "zh": "填入您自建的 New API / One API 网关地址（以 /v1 结尾）和令牌",
      "en": "Connect your self-hosted New API / One API gateway (ending in /v1) and token"
    },
    "base": ""
  },
  {
    "id": "local-proxy",
    "label": "本机兼容代理（CLIProxyAPI / AIClient-2-API）",
    "kind": "apikey",
    "login": "key",
    "allowEmptyKey": true,
    "allowLoopback": true,
    "stage": "experimental",
    "network": "local",
    "authKind": "gateway",
    "highlight": "手动填址·零端口扫描",
    "pricing": {
      "tier": "free",
      "zh": "手动填写本机兼容代理地址（如 http://127.0.0.1:8317/v1）与可选令牌；绝不静默扫描端口或读取第三方配置",
      "en": "Enter your local proxy URL manually (e.g. http://127.0.0.1:8317/v1); never scans ports or reads external configs"
    },
    "base": ""
  },
  {
    "id": "custom",
    "label": "其他 OpenAI 兼容服务",
    "kind": "apikey",
    "login": "key",
    "authKind": "gateway",
    "pricing": {
      "tier": "paid",
      "zh": "填地址和 key，接入任意 OpenAI 兼容服务",
      "en": "Enter a URL and a key for any OpenAI-compatible service"
    },
    "base": ""
  },
  {
    "id": "opencode",
    "label": "OpenCode Zen",
    "kind": "opencode",
    "login": "key",
    "subscribeUrl": "https://opencode.ai/zen",
    "pricing": {
      "tier": "paid",
      "zh": "要先充值拿 key 按量计费；它的免费模型只能在 OpenCode 软件里用",
      "en": "Top up for a pay-as-you-go key; its free models only work inside the OpenCode app"
    }
  }
]

export const MANUAL_CHECKIN_PRESETS = [
  {
    "id": "lingxi",
    "label": "WPS 灵犀",
    "how": "在浏览器打开 lingxi.wps.cn 并登录，开发者工具 → Application / 存储 → Cookies，复制 wps_sid 的值",
    "custom": false,
    "fields": [
      {
        "key": "wps_sid",
        "label": "wps_sid"
      }
    ]
  },
  {
    "id": "dumate",
    "label": "百度 DuMate",
    "how": "在浏览器登录百度智能云（console.bce.baidu.com），开发者工具 → 网络，任意请求的 Cookie 整串复制（要含 bce-user-info）",
    "custom": false,
    "fields": [
      {
        "key": "cookie",
        "label": "Cookie"
      }
    ]
  },
  {
    "id": "astudio",
    "label": "AStudio",
    "how": "在装了 AStudio 的电脑上打开 ~/.acode/acode/userdata/astron-session.json，复制 accountId、token（和 ssoSessionId，有就填）",
    "custom": false,
    "fields": [
      {
        "key": "accountId",
        "label": "accountId"
      },
      {
        "key": "token",
        "label": "token"
      },
      {
        "key": "ssoSessionId",
        "label": "ssoSessionId",
        "optional": true
      }
    ]
  },
  {
    "id": "xiaohuanxiong",
    "label": "商汤小浣熊",
    "how": "在浏览器打开 xiaohuanxiong.com 并登录，开发者工具 → Application / 存储 → Cookies → xiaohuanxiong.com，复制 xhx_token 的值（eyJ 开头的一长串）。它从登录起 30 天有效、不能续期，到期前签到结果里会提醒你重新复制",
    "custom": false,
    "fields": [
      {
        "key": "xhx_token",
        "label": "xhx_token"
      }
    ]
  },
  {
    "id": "teleagent",
    "label": "中国电信 TeleAgent",
    "how": "在浏览器打开 agent.teleai.com.cn/teleagent 并登录，开发者工具 → Application / 存储 → Cookies → agent.teleai.com.cn，复制 x-token 的值。在网页上退出登录或登录过期后要重新复制一次",
    "custom": false,
    "fields": [
      {
        "key": "x_token",
        "label": "x-token"
      }
    ]
  },
  {
    "id": "codearts",
    "label": "华为 CodeArts",
    "how": "华为云的临时访问密钥（AK/SK，可带 security token）。在本机用「登录」更省事；VPS 上可以填别处登录后拿到的这几项",
    "custom": false,
    "fields": [
      {
        "key": "access_key_id",
        "label": "access_key_id"
      },
      {
        "key": "secret_access_key",
        "label": "secret_access_key"
      },
      {
        "key": "security_token",
        "label": "security_token",
        "optional": true
      }
    ]
  },
  {
    "id": "lobsterai",
    "label": "有道 LobsterAI",
    "how": "本机装了 LobsterAI 桌面端并登录着会自动读，不用填；要加别的号，在签到卡片里点「登录有道 LobsterAI」最省事。也可以手动填：accessToken（30 天有效）和 refreshToken（180 天有效，可自动续期），来自桌面端 lobsterai.sqlite 的 auth_tokens 或别处登录后的令牌",
    "custom": false,
    "fields": [
      {
        "key": "accessToken",
        "label": "accessToken"
      },
      {
        "key": "refreshToken",
        "label": "refreshToken",
        "optional": true
      }
    ]
  }
]
