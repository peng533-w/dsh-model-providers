// core/providers/index.js —— 渠道「直连转发」适配汇总
//
// 说明：
//   · 本插件自研实现，不依赖任何第三方插件包；各厂商协议实现位于同目录单文件模块。
//   · 这里的 entry 会被 core/local-gateway.js 当作可转发的上游使用：
//       - 纯 OpenAI 兼容渠道（如千问办公）只需要 baseUrl + key + extraHeaders；
//       - 非 OpenAI 协议渠道（Qoder、Trae）额外带 adapter.serve，由网关把请求交给它代发。
//   · 任一模块缺失、无凭据、被禁用时安静跳过，绝不让网关启动失败。
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

const MODULES = [
  { id: 'qwenwork', file: './qwenwork.js', buildEntries: 'buildQwenworkEntries', build: 'buildQwenworkEntry', label: '千问办公' },
  { id: 'qoder', file: './qoder.js', buildEntries: 'buildQoderEntries', build: 'buildQoderEntry', label: 'Qoder' },
  { id: 'trae', file: './trae.js', buildEntries: 'buildTraeEntries', build: 'buildTraeEntry', label: 'Trae' },
  { id: 'trae-cdp', file: './trae-cdp.js', buildEntries: 'buildTraeCdpEntries', build: 'buildTraeCdpEntry', label: 'Trae CDP 桥' },
  { id: 'doubao-cdp', file: './doubao-cdp.js', buildEntries: 'buildDoubaoCdpEntries', build: 'buildDoubaoCdpEntry', label: '豆包工作 CDP 桥' },
  { id: 'xiaohuanxiong', file: './xiaohuanxiong.js', buildEntries: 'buildXiaohuanxiongEntries', label: '商汤小浣熊' },
  { id: 'comate', file: './comate.js', buildEntries: 'buildComateEntries', label: '百度 Comate' },
  { id: 'github-copilot', file: './copilot.js', buildEntries: 'buildCopilotEntries', label: 'GitHub Copilot' },
  { id: 'kiro', file: './kiro.js', buildEntries: 'buildKiroEntries', label: 'Kiro (AWS)' },
]

/**
 * 汇总所有可用渠道转发入口（支持单条目 build 与双区多条目 buildEntries）。
 * @param {object} ctx { modelHome, dshHome, profileDir, disabled:Set<string>, pickChannelModels(sid, prefix) }
 * @returns {Promise<Array<object>>}
 */
export async function loadProviderEntries (ctx) {
  const out = []
  for (const m of MODULES) {
    if (!existsSync(join(HERE, m.file))) continue
    try {
      const mod = await import(m.file)
      const listBuilder = m.buildEntries && typeof mod?.[m.buildEntries] === 'function' ? mod[m.buildEntries] : null
      if (listBuilder) {
        const list = await listBuilder(ctx)
        for (const entry of (Array.isArray(list) ? list : [])) {
          if (!entry || !entry.name || !entry.baseUrl) continue
          if (ctx?.disabled && ctx.disabled.has(entry.name)) continue
          out.push(entry)
        }
        continue
      }
      if (ctx?.disabled && ctx.disabled.has(m.id)) continue
      const builder = mod?.[m.build]
      if (typeof builder !== 'function') continue
      const entry = await builder(ctx)
      if (entry && entry.name && entry.baseUrl) out.push(entry)
    } catch (e) {
      // 单家异常不影响其它渠道
      ctx?.onWarn?.(`[providers] ${m.label} 转发入口构建失败：${String(e?.message || e)}`)
    }
  }
  return out
}

/** 是否具备「直连转发」能力的渠道 id 列表（用于界面提示）。 */
export function providerCapabilities () {
  return MODULES.flatMap((m) => [m.id, `${m.id}-global`])
}
