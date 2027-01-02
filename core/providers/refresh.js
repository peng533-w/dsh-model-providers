// core/providers/refresh.js —— 把「渠道直连转发」入口解析成可缓存快照
//
// 为什么要有这一层：
//   · 本插件内置网关（core/local-gateway.js）是**同步**装配的，而凭据解析（DPAPI 解本机客户端
//     登录态、读覆盖值）必须是异步的；
//   · 于是把「解析凭据 + 读模型目录」放到这里异步完成，落盘成 <modelHome>/channel-providers.json，
//     网关启动或刷新时同步读取，避免把异步链路传染到网关装配逻辑里。
//   · 该文件含渠道令牌，仅存放在本插件自己的数据目录（与 secrets.json 同目录），不写入日志。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from '../store.js'
import { loadProviderEntries } from './index.js'

export const PROVIDER_SNAPSHOT_FILE = 'channel-providers.json'

function readJson (p, fallback) {
  try {
    if (!existsSync(p)) return fallback
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return fallback
  }
}

/** 供网关同步读取的快照；不存在或损坏时返回空数组。 */
export function loadProviderSnapshot (modelHome) {
  if (!modelHome) return []
  const doc = readJson(join(modelHome, PROVIDER_SNAPSHOT_FILE), null)
  const list = doc && Array.isArray(doc.entries) ? doc.entries : []
  return list.filter((e) => e && typeof e === 'object' && e.name && e.baseUrl && Array.isArray(e.models) && e.models.length)
}

/** 组装 index.js 需要的上下文（模型选择逻辑与网关保持一致）。 */
export function buildProviderContext (modelHome, dshHome, { profileDir, pickChannelModels, disabled, onWarn, enableEnterprise, backfillCacheUsage } = {}) {
  return {
    modelHome,
    dshHome,
    ...(profileDir ? { profileDir } : {}),
    disabled: disabled instanceof Set ? disabled : new Set(Array.isArray(disabled) ? disabled : []),
    enableEnterprise: enableEnterprise === true,
    backfillCacheUsage: backfillCacheUsage === true,
    pickChannelModels,
    onWarn,
  }
}

/** 把适配器获取到的模型元数据合并写入 channel-models-meta.json（不覆盖已有更丰富字段）。 */
async function mergeChannelModelsMeta (modelHome, entries) {
  if (!modelHome) return
  const updates = {}
  for (const e of entries) {
    if (!e?.name || !e.modelMeta || typeof e.modelMeta !== 'object') continue
    const map = {}
    for (const [mid, m] of Object.entries(e.modelMeta)) {
      if (!mid || !m || typeof m !== 'object') continue
      map[mid] = m
    }
    if (Object.keys(map).length) updates[e.name] = map
  }
  if (!Object.keys(updates).length) return
  const metaPath = join(modelHome, 'channel-models-meta.json')
  const cur = readJson(metaPath, {}) || {}
  let changed = false
  for (const [prov, map] of Object.entries(updates)) {
    const prev = (cur[prov] && typeof cur[prov] === 'object') ? cur[prov] : {}
    const next = { ...prev }
    for (const [mid, m] of Object.entries(map)) {
      const merged = { ...(prev[mid] && typeof prev[mid] === 'object' ? prev[mid] : {}), ...m }
      if (JSON.stringify(merged) !== JSON.stringify(prev[mid])) {
        next[mid] = merged
        changed = true
      }
    }
    cur[prov] = next
  }
  if (changed) {
    try {
      await writeJsonAtomic(metaPath, cur, { keepBak: false })
    } catch { /* ignore */ }
  }
}

/**
 * 解析并落盘渠道转发快照。
 * @returns {Promise<{entries:Array, updatedAt:string, skipped:Array<string>}>}
 */
export async function refreshProviderSnapshot (modelHome, dshHome, opts = {}) {
  const ctx = buildProviderContext(modelHome, dshHome, opts)
  const entries = await loadProviderEntries(ctx)
  await mergeChannelModelsMeta(modelHome, entries).catch(() => {})
  const safe = entries.map((e) => {
    const adapterConfig = {}
    if (e.adapter && typeof e.adapter === 'object') {
      for (const k of ['emulateTools', 'headless', 'modelHome', 'autoLaunch']) {
        const v = e.adapter[k]
        if (typeof v === 'boolean' || typeof v === 'string') adapterConfig[k] = v
      }
    }
    return {
      name: e.name,
      label: e.label,
      ...(e.displayPrefix ? { displayPrefix: e.displayPrefix } : {}),
      ...(e.region ? { region: e.region } : {}),
      baseUrl: e.baseUrl,
      key: e.key || '',
      authHeader: e.authHeader || '',
      extraHeaders: e.extraHeaders && typeof e.extraHeaders === 'object' ? e.extraHeaders : {},
      forceStream: !!e.forceStream,
      ...(e.backfillCacheUsage ? { backfillCacheUsage: true } : {}),
      isChannel: true,
      adapterName: e.adapterName || '',
      ...(Object.keys(adapterConfig).length ? { adapterConfig } : {}),
      credentials: e.adapter && e.adapter.credentials ? e.adapter.credentials : undefined,
      // 只存上游原始模型名：显示名/上下文/倍率等由网关侧 cleanModelList 统一补全
      models: (Array.isArray(e.models) ? e.models : [])
        .map((m) => (typeof m === 'string' ? m : (m?.raw || m?.id || m?.name || '')))
        .filter(Boolean),
    }
  })
  const doc = { version: 1, updatedAt: new Date().toISOString(), entries: safe }
  if (modelHome) {
    try {
      await writeJsonAtomic(join(modelHome, PROVIDER_SNAPSHOT_FILE), doc, { keepBak: false })
    } catch { /* 落盘失败不影响本次返回值 */ }
  }
  return { entries: safe, updatedAt: doc.updatedAt }
}
