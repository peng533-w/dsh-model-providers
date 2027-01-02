// core/dsh-sync.js —— 把网关上已配置的供应商/模型同步进 DSH 自己的模型清单
//
// DSH 的模型选择器读的是 profile 里的 cordis.patch.yml（llm-pi-ai 的 providers 表），
// 而本插件维护的是网关引擎配置 engine.yaml。这里把 engine.yaml 里有、但 DSH 里还没有的
// 供应商按 DSH 的格式补进去，保留原有换行符并做 YAML 结构与权限校验。

import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { readFile, readdir, writeFile, rename, copyFile, chmod, unlink, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { parseYaml } from './yaml-lite.js'
import { PROVIDER_CATALOG } from './catalog-data.js'
import { isAccountProvider, accountOwner } from './account-routes.js'

const CN_IDS = new Set([
  'deepseek', 'dashscope', 'qianfan', 'siliconflow', 'modelscope', 'zhipu', 'moonshot', 'minimax',
  'kimi', 'baichuan', 'stepfun', 'yi', 'lingyi', 'volcengine', 'hunyuan', 'baidu', 'sensenova', 'iflytek',
  'trae', 'trae-cdp', 'codearts', 'qoder', 'officeace', 'doubao', 'doubao-cdp', 'xiaohuanxiong', 'workbuddy', 'meoo', 'qwenwork', 'lobsterai',
  'ark', 'modelarts', 'scnet', 'ling', 'tokenhub', 'intern', 'spark', 'teleai',
  'comate', 'codegeex', 'joycode', 'catpaw', 'codefuse',
  'gitee-ai', 'infini-ai', 'ppio', 'aihubmix', '302ai', 'mimo', 'longcat', 'newapi', 'local-proxy', 'smart',
  'ollama', 'lmstudio',
])

export function providerRegion (id) {
  const s = String(id || '').toLowerCase().trim().replace(/^dsh-model-/, '')
  if (/-(?:global|ai|intl)$/.test(s)) return 'global'
  if (/-cn$/.test(s)) return 'cn'
  return CN_IDS.has(s) ? 'cn' : 'global'
}

function decorateProviderForDsh (p) {
  const id = String(p?.id || '').trim()
  const rawLabel = String(p?.label || '').trim()
  let label = rawLabel
  if (!label || label.toLowerCase() === id.toLowerCase()) {
    const cat = PROVIDER_CATALOG.find((x) => x.id === id)
    label = cat?.label || rawLabel || id
  }
  const region = providerRegion(id)
  const tag = region === 'cn' ? '[国内]' : '[国际]'
  if (!/^\[(?:国内|国际)\]/.test(label)) label = `${tag} ${label}`
  return { ...p, label, region }
}

export async function findProfilePatch (dshHome, profileDir) {
  if (profileDir) {
    const path = join(profileDir, 'cordis.patch.yml')
    return existsSync(path) ? { profile: basename(profileDir), path } : null
  }
  const base = join(dshHome || '', 'profiles')
  let names = []
  try { names = await readdir(base) } catch { return null }
  const found = []
  for (const n of names) {
    const p = join(base, n, 'cordis.patch.yml')
    if (existsSync(p)) found.push({ profile: n, path: p })
  }
  if (!found.length) return null
  found.sort((a, b) => (a.profile === 'desktop' ? -1 : b.profile === 'desktop' ? 1 : a.profile.localeCompare(b.profile)))
  return found[0]
}

export function enginePortFromText (engineText) {
  try {
    const doc = parseYaml(engineText)
    const port = Number(doc?.server?.port)
    if (Number.isInteger(port) && port > 0 && port < 65536) return port
  } catch { /* fallback */ }
  return 9934
}

// 本地无环辅助函数（避免与 local-gateway.js 循环依赖）
function rateFromMeta (meta) {
  if (!meta || typeof meta !== 'object') return ''
  const disp = String(meta.creditDisplay || '').trim()
  if (disp) return disp
  const mult = Number(meta.creditMultiplier)
  if (Number.isFinite(mult) && mult > 0) return `${mult}x`
  return ''
}

const dshMetaIndexCache = new WeakMap()

function getDshMetaIndex (metaDoc, sid) {
  let docMap = dshMetaIndexCache.get(metaDoc)
  if (!docMap) {
    docMap = new Map()
    dshMetaIndexCache.set(metaDoc, docMap)
  }
  let idx = docMap.get(sid)
  if (idx !== undefined) return idx
  const bucket = metaDoc[sid]
  if (!bucket || typeof bucket !== 'object') {
    docMap.set(sid, null)
    return null
  }
  const exact = new Map()
  const lower = new Map()
  const prefix = sid + '/'
  const arr = Array.isArray(bucket) ? bucket : (Array.isArray(bucket.models) ? bucket.models : null)
  if (arr) {
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue
      const mid = String(item.id || item.name || '').trim()
      const mBare = mid.startsWith(prefix) ? mid.slice(prefix.length) : mid
      const lk = mBare.toLowerCase()
      if (!lower.has(lk)) lower.set(lk, item)
    }
  } else {
    for (const [k, v] of Object.entries(bucket)) {
      if (!v || typeof v !== 'object') continue
      const kb = String(k).startsWith(prefix) ? String(k).slice(prefix.length) : String(k)
      if (!exact.has(kb)) exact.set(kb, v)
      const lk = kb.toLowerCase()
      if (!lower.has(lk)) lower.set(lk, v)
    }
  }
  idx = { exact, lower }
  docMap.set(sid, idx)
  return idx
}

function lookupMeta (metaDoc, sid, raw) {
  if (!metaDoc || typeof metaDoc !== 'object' || !sid || !raw) return null
  const idx = getDshMetaIndex(metaDoc, sid)
  if (!idx) return null
  const bare = String(raw).trim()
  const stripped = bare.startsWith(sid + '/') ? bare.slice(sid.length + 1) : bare
  return idx.exact.get(stripped) || idx.lower.get(stripped.toLowerCase()) || null
}

const modelContextIndexCache = new WeakMap()

function getModelContextIndex (modelContextMap) {
  let idx = modelContextIndexCache.get(modelContextMap)
  if (idx) return idx
  const lower = new Map()
  for (const [k, v] of Object.entries(modelContextMap)) {
    const kl = String(k).toLowerCase()
    if (!lower.has(kl)) lower.set(kl, v)
  }
  idx = lower
  modelContextIndexCache.set(modelContextMap, idx)
  return idx
}

function resolveCtx (sid, raw, baseCtx, modelContextMap) {
  const bare = String(raw || '').trim()
  const stripped = bare.startsWith(sid + '/') ? bare.slice(sid.length + 1) : bare
  const full = `${sid}/${stripped}`
  const lowerFull = full.toLowerCase()
  const lowerBare = stripped.toLowerCase()
  if (modelContextMap && typeof modelContextMap === 'object') {
    let ov = modelContextMap[full]
    if (ov === undefined) ov = modelContextMap[stripped]
    if (ov === undefined) {
      const idx = getModelContextIndex(modelContextMap)
      ov = idx.get(lowerFull)
      if (ov === undefined) ov = idx.get(lowerBare)
    }
    const ovNum = Number(ov)
    if (Number.isFinite(ovNum) && ovNum >= 1024) return Math.floor(ovNum)
  }
  const b = Number(baseCtx || 0)
  return (Number.isFinite(b) && b > 0) ? Math.floor(b) : 0
}

export function inferReasoningSupport (rawId, name = '', meta = null) {
  if (meta?.reasoning === false) return false
  if (meta?.reasoning === true || meta?.thinking === true || meta?.supportsReasoning === true || meta?.supports_reasoning === true || meta?.supportsThinking === true) {
    return true
  }
  const bare = String(rawId || '').trim().replace(/^[^/]+\//, '')
  if (!bare || /(?:embed|rerank|whisper|tts|dall-e|flux|imagen|moderation|account-agent)/i.test(bare)) return false
  return /(?:^|[/:_-])(?:deepseek-(?:r\d|v[34]|reasoner|flash|pro)|glm-(?:[45]\.\d|z1)|kimi-k[23]|qwen(?:3|4)|qwq|minimax-m[1-9]|doubao-seed|seed-(?:[12]|code)|openpangu|mimo-v2|step-[3-5]|o[134](?:[-/\s]|$)|gpt-[56]|claude-(?:3[.-]7|4|sonnet-4|opus-4)|gemini-(?:2\.5|3)|hy[34]|hunyuan-t1|thinking|reasoner)/i.test(bare + ' ' + String(name || ''))
}

// 从网关配置里取出「供应商 → 模型」清单
export function providersFromEngine (engineText, { modelContextMap = {}, modelMetaDoc = {}, healthMaxTokens = {} } = {}) {
  let doc = null
  try { doc = parseYaml(engineText) } catch { doc = null }
  const list = (doc && doc['api-keys'] && doc['api-keys']['openai-compatibility']) || []
  const out = []
  for (const p of Array.isArray(list) ? list : []) {
    const id = String((p && p.name) || '').trim()
    if (!id || isAccountProvider(id)) continue
    const models = (Array.isArray(p.models) ? p.models : []).map((m) => {
      const raw = String((m && (m.name || m.id)) || '').trim()
      const mid = String((m && m.alias) || raw).trim()
      if (!mid || accountOwner(mid)) return null
      const meta = lookupMeta(modelMetaDoc, id, raw || mid)
      const baseCtx = Number(m?.['context-length'] || meta?.contextWindow || healthMaxTokens?.[mid] || healthMaxTokens?.[`${id}/${raw}`] || 0) || 0
      const contextWindow = resolveCtx(id, raw || mid, baseCtx, modelContextMap)
      const maxTokens = Number(meta?.maxOutputTokens || m?.['max-output-tokens'] || 0) || 0
      const mods = Array.isArray(m?.['input-modalities']) ? m['input-modalities'] : []
      const multimodal = !!(meta?.multimodal || mods.some((x) => /image|vision/i.test(String(x))))
      let name = String((m && m['display-name']) || '').trim()
      if (!name) {
        const metaName = String(meta?.name || '').trim()
        name = (metaName && metaName.toLowerCase() !== raw.toLowerCase()) ? metaName : String((m && m.name) || mid)
      }
      const rate = rateFromMeta(meta)
      if (rate && !name.includes(rate)) name = `${name} · ${rate}`
      const reasoning = inferReasoningSupport(raw || mid, name, m?.reasoning === true ? { ...(meta || {}), reasoning: true } : meta)
      return {
        id: mid,
        name,
        ...(contextWindow > 0 ? { contextWindow } : {}),
        ...(maxTokens > 0 ? { maxTokens: Math.floor(maxTokens) } : {}),
        ...(multimodal ? { input: ['text', 'image'] } : {}),
        ...(reasoning ? { reasoning: true } : (meta?.reasoning === false ? { reasoning: false } : {})),
      }
    }).filter(Boolean)
    const label = String((p && (p['display-name'] || p.name)) || id).split('·')[0].trim() || id
    out.push({ id, label, models })
  }
  return out
}

// 读 DSH profile 里已有的 llm-pi-ai providers（键名与模型 id）
export function existingProviders (patchText) {
  let doc = null
  try { doc = parseYaml(patchText) } catch { doc = null }
  const map = new Map()
  const arr = Array.isArray(doc) ? doc : []
  for (const entry of arr) {
    if (!entry || entry.id !== 'llm-pi-ai') continue
    const providers = (entry.config && entry.config.providers) || {}
    for (const [key, val] of Object.entries(providers)) {
      const ids = ((val && val.models) || []).map((m) => String((m && m.id) || '')).filter(Boolean)
      map.set(key, ids)
    }
  }
  return map
}

export function diffProviders (engineProviders, existing) {
  const missing = []
  for (const p of engineProviders) {
    const key = 'dsh-model-' + p.id
    if (!existing.has(key)) missing.push({ key, ...p })
  }
  return missing
}

// 检测已同步供应商里新增的模型（只做提示，避免无意覆盖手工编辑）
export function diffModels (engineProviders, existing) {
  const diffs = []
  for (const p of engineProviders) {
    const key = 'dsh-model-' + p.id
    if (!existing.has(key)) continue
    const have = new Set(existing.get(key) || [])
    const added = p.models.filter((m) => !have.has(m.id))
    if (added.length) diffs.push({ key, added: added.length, sample: added.slice(0, 5).map((m) => m.id) })
  }
  return diffs
}

function blockFor (p, port = 9934, { bridgeImages = false } = {}) {
  const lines = []
  const pad = '      '
  lines.push(pad + p.key + ':')
  lines.push(pad + '  displayName: ' + JSON.stringify(p.label || p.id))
  lines.push(pad + '  apiKeyEnv: DSH_MODEL_API_KEY')
  lines.push(pad + '  api: openai-completions')
  lines.push(pad + `  baseURL: http://127.0.0.1:${port}/v1`)
  if (p.models.length) {
    lines.push(pad + '  models:')
    for (const m of p.models) {
      lines.push(pad + '    - id: ' + JSON.stringify(m.id))
      lines.push(pad + '      name: ' + JSON.stringify(m.name || m.id))
      if (Number.isFinite(Number(m.contextWindow)) && Number(m.contextWindow) > 0) {
        lines.push(pad + '      contextWindow: ' + Math.floor(Number(m.contextWindow)))
      }
      if (Number.isFinite(Number(m.maxTokens)) && Number(m.maxTokens) > 0) {
        lines.push(pad + '      maxTokens: ' + Math.floor(Number(m.maxTokens)))
      }
      lines.push(pad + '      input:')
      lines.push(pad + '        - text')
      if (bridgeImages || (Array.isArray(m.input) && m.input.includes('image')) || m.multimodal) {
        lines.push(pad + '        - image')
      }
      const reasoningMeta = (m?.meta && typeof m.meta === 'object')
        ? { ...m.meta, ...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}) }
        : m
      if (m.reasoning === true || inferReasoningSupport(m.id, m.name, reasoningMeta)) {
        lines.push(pad + '      reasoningEfforts:')
        lines.push(pad + '        "off": null')
        lines.push(pad + '        low: low')
        lines.push(pad + '        medium: medium')
        lines.push(pad + '        high: high')
      }
    }
  }
  lines.push(pad + '  compat:')
  lines.push(pad + '    supportsDeveloperRole: false')
  lines.push(pad + '    supportsStore: false')
  lines.push(pad + '    maxTokensField: max_tokens')
  lines.push(pad + '    requiresReasoningContentOnAssistantMessages: true')
  return lines.join('\n')
}

const LLM_PI_AI_ID_RE = /^- id:\s*['"]?llm-pi-ai['"]?\s*(?:#.*)?$/

export function insertProviders (patchText, missing, port = 9934, opts = {}) {
  if (!missing.length) return patchText
  const eol = patchText.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingEol = /\r?\n$/.test(patchText)
  const lines = patchText.split(/\r?\n/)
  const blockLines = missing.flatMap((m) => blockFor(m, port, opts).split('\n'))
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (LLM_PI_AI_ID_RE.test(lines[i])) { start = i; break }
  }
  if (start < 0) {
    const newSection = [
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      ...blockLines,
    ]
    const meaningful = lines.filter((ln) => {
      const t = ln.trim()
      return t.length > 0 && !t.startsWith('#')
    })
    const isEmptyArray = meaningful.length === 1 && /^\[\s*\](?:\s*#.*)?$/.test(meaningful[0].trim())
    if (meaningful.length === 0 || isEmptyArray) {
      const head = []
      for (const ln of lines) {
        if (/^\[\s*\](?:\s*#.*)?$/.test(ln.trim())) break
        head.push(ln)
      }
      while (head.length && head[head.length - 1].trim() === '') head.pop()
      const out = head.concat(newSection)
      return out.join(eol) + eol
    }
    if (!/^-\s+/.test(meaningful[0].trim())) {
      throw new Error('DSH 配置文件格式不是有效的 YAML 列表，无法写入 llm-pi-ai 段')
    }
    const head = lines.slice()
    while (head.length && head[head.length - 1].trim() === '') head.pop()
    const out = head.concat(newSection)
    return out.join(eol) + (hadTrailingEol ? eol : '')
  }
  let endIdx = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const ln = lines[i]
    if (/^- id:\s/.test(ln) || (/^\S/.test(ln) && ln.trim().length > 0 && !ln.trim().startsWith('#'))) {
      endIdx = i
      break
    }
  }
  let anchor = -1
  let cfgIdx = -1
  for (let i = start + 1; i < endIdx; i++) {
    if (/^    providers:\s*(?:\{\}\s*)?(?:#.*)?$/.test(lines[i])) { anchor = i; break }
    if (cfgIdx < 0 && /^  config:\s*(?:\{\}\s*)?(?:#.*)?$/.test(lines[i])) cfgIdx = i
  }
  if (anchor >= 0) {
    const head = lines.slice(0, anchor).concat(['    providers:'])
    return head.concat(blockLines).concat(lines.slice(anchor + 1)).join(eol)
  }
  if (cfgIdx >= 0) {
    const head = lines.slice(0, cfgIdx).concat(['  config:', '    providers:'])
    return head.concat(blockLines).concat(lines.slice(cfgIdx + 1)).join(eol)
  }
  let insertAt = endIdx
  while (insertAt > start + 1 && lines[insertAt - 1].trim() === '') insertAt--
  const head = lines.slice(0, insertAt).concat(['  config:', '    providers:'])
  return head.concat(blockLines).concat(lines.slice(insertAt)).join(eol)
}

export function removeSyncedProviders (patchText) {
  const eol = patchText.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingEol = /\r?\n$/.test(patchText)
  const lines = patchText.split(/\r?\n/)
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (LLM_PI_AI_ID_RE.test(lines[i])) { start = i; break }
  }
  if (start < 0) return { text: patchText, removedKeys: [] }
  let anchor = -1
  for (let i = start + 1; i < lines.length; i++) {
    if (/^    providers:\s*(?:\{\}\s*)?(?:#.*)?$/.test(lines[i])) { anchor = i; break }
    if (/^- id: /.test(lines[i])) break
  }
  if (anchor < 0) return { text: patchText, removedKeys: [] }

  const out = lines.slice(0, anchor + 1)
  const removedKeys = []
  let i = anchor + 1
  let skipping = false
  let keptAny = false
  while (i < lines.length) {
    const ln = lines[i]
    if (/^- id: /.test(ln) || (/^\S/.test(ln) && ln.trim().length > 0 && !ln.trim().startsWith('#'))) break
    if (/^    [A-Za-z0-9._-]+:/.test(ln) && !/^      /.test(ln)) break
    if (/^#/.test(ln)) {
      out.push(ln)
      i++
      continue
    }
    const mKey = /^      ([A-Za-z0-9._-]+):\s*(?:#.*)?$/.exec(ln)
    if (mKey) {
      if (mKey[1].startsWith('dsh-model-')) {
        removedKeys.push(mKey[1])
        skipping = true
        i++
        continue
      }
      skipping = false
      keptAny = true
      out.push(ln)
      i++
      continue
    }
    if (skipping) {
      i++
      continue
    }
    if (ln.trim()) keptAny = true
    out.push(ln)
    i++
  }
  if (!keptAny && removedKeys.length > 0) out[anchor] = '    providers: {}'
  while (i < lines.length) { out.push(lines[i]); i++ }
  let resText = out.join(eol)
  if (hadTrailingEol && !resText.endsWith(eol)) resText += eol
  return { text: resText, removedKeys }
}

async function pruneSyncBackups (filePath, marker, maxKeep = 3) {
  try {
    const dir = dirname(filePath)
    const prefix = `${basename(filePath)}${marker}`
    const names = (await readdir(dir)).filter((n) => n.startsWith(prefix))
    if (names.length <= maxKeep) return
    const items = await Promise.all(names.map(async (name) => {
      const full = join(dir, name)
      const ts = Number(name.slice(prefix.length).split('-')[0]) || 0
      const st = await stat(full).catch(() => null)
      return { full, ts, mtimeMs: st?.mtimeMs || 0 }
    }))
    items.sort((a, b) => (b.ts - a.ts) || (b.mtimeMs - a.mtimeMs) || b.full.localeCompare(a.full))
    for (const item of items.slice(maxKeep)) {
      await unlink(item.full).catch(() => {})
    }
  } catch { /* ignore prune errors */ }
}

async function writePatchWithBackup (filePath, after, marker) {
  const bak = filePath + marker + Date.now()
  await copyFile(filePath, bak)
  await chmod(bak, 0o600).catch(() => {})
  await pruneSyncBackups(filePath, marker, 3)
  const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now() + '-' + randomBytes(4).toString('hex')
  try {
    await writeFile(tmp, after, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, filePath)
    await chmod(filePath, 0o600).catch(() => {})
  } catch (e) {
    await unlink(tmp).catch(() => {})
    throw e
  }
  return bak
}

export async function unsyncFromDsh ({ dshHome, profileDir }) {
  const found = await findProfilePatch(dshHome, profileDir)
  if (!found) return { ok: false, error: 'dsh_profile_not_found', message: '没有找到 DSH 的 profile 配置（profiles/*/cordis.patch.yml）' }
  const before = await readFile(found.path, 'utf8')
  const existing = existingProviders(before)
  const { text: after, removedKeys } = removeSyncedProviders(before)
  if (!removedKeys.length) {
    return { ok: true, applied: false, profile: found.profile, path: found.path, removed: 0, removedKeys: [], dshProviders: existing.size }
  }
  try { parseYaml(after) } catch (e) { return { ok: false, error: 'yaml_invalid', message: '移除后的配置无法解析：' + e.message } }
  const afterMap = existingProviders(after)
  const nonManagedBefore = [...existing.keys()].filter((k) => !k.startsWith('dsh-model-'))
  for (const k of nonManagedBefore) {
    if (!afterMap.has(k)) return { ok: false, error: 'verify_failed', message: '安全校验未通过：检测到非本插件服务商可能受影响（' + k + '）' }
  }
  if (afterMap.size !== existing.size - removedKeys.length) {
    return { ok: false, error: 'verify_failed', message: '移除后校验失败（供应商数量不符）' }
  }
  const bak = await writePatchWithBackup(found.path, after, '.bak-unsync-')
  return { ok: true, applied: true, profile: found.profile, path: found.path, backup: bak, removed: removedKeys.length, removedKeys, dshProviders: afterMap.size }
}

export async function syncToDsh ({ dshHome, profileDir, engineText, extraProviders = [], gatewayPort, apply, reconcile = false, bridgeImages = false, modelContextMap = {}, modelMetaDoc = {}, healthMaxTokens = {} }) {
  const found = await findProfilePatch(dshHome, profileDir)
  if (!found) return { ok: false, error: 'dsh_profile_not_found', message: '没有找到 DSH 的 profile 配置（profiles/*/cordis.patch.yml）' }
  const before = await readFile(found.path, 'utf8')
  const port = Number.isInteger(gatewayPort) && gatewayPort > 0 && gatewayPort < 65536
    ? gatewayPort : enginePortFromText(engineText || '')
  const merged = providersFromEngine(engineText || '', { modelContextMap, modelMetaDoc, healthMaxTokens })
  const seenIds = new Set(merged.map((p) => p.id))
  for (const ep of Array.isArray(extraProviders) ? extraProviders : []) {
    if (!ep || !ep.id || seenIds.has(ep.id)) continue
    seenIds.add(ep.id)
    merged.push(ep)
  }
  const decorated = merged.map(decorateProviderForDsh)
  const engineProviders = [
    ...decorated.filter((p) => p.region === 'cn'),
    ...decorated.filter((p) => p.region !== 'cn'),
  ]
  const existing = existingProviders(before)
  const syncedKeys = [...existing.keys()].filter((k) => k.startsWith('dsh-model-'))
  const missing = diffProviders(engineProviders, existing)
  const modelDiffs = diffModels(engineProviders, existing)
  let needsReconcile = false
  try {
    const desiredPreview = engineProviders.map((p) => ({ key: 'dsh-model-' + p.id, ...p }))
    needsReconcile = insertProviders(removeSyncedProviders(before).text, desiredPreview, port, { bridgeImages }) !== before
  } catch { needsReconcile = false }
  const preview = {
    profile: found.profile,
    path: found.path,
    port,
    engineProviders: engineProviders.length,
    dshProviders: existing.size,
    syncedKeys,
    missing: missing.map((m) => ({ key: m.key, models: m.models.length, label: m.label })),
    missingModels: missing.reduce((n, m) => n + m.models.length, 0),
    modelDiffs,
    needsReconcile,
  }
  if (!apply) return { ok: true, applied: false, ...preview }
  if (reconcile) {
    const desired = engineProviders.map((p) => ({ key: 'dsh-model-' + p.id, ...p }))
    const stripped = removeSyncedProviders(before)
    let after
    try {
      after = insertProviders(stripped.text, desired, port, { bridgeImages })
    } catch (e) {
      return { ok: false, error: 'dsh_patch_invalid', message: String(e?.message || e) }
    }
    if (after === before) return { ok: true, applied: false, ...preview }
    try { parseYaml(after) } catch (e) { return { ok: false, error: 'yaml_invalid', message: '改完的配置无法解析：' + e.message } }
    const afterMap = existingProviders(after)
    const nonManagedBefore = [...existing.keys()].filter((k) => !k.startsWith('dsh-model-'))
    for (const k of nonManagedBefore) {
      if (!afterMap.has(k)) return { ok: false, error: 'verify_failed', message: '安全校验未通过：检测到非本插件服务商可能受影响（' + k + '）' }
    }
    if (afterMap.size !== nonManagedBefore.length + desired.length) {
      return { ok: false, error: 'verify_failed', message: '写入后校验失败（供应商数量不符）' }
    }
    const bak = await writePatchWithBackup(found.path, after, '.bak-sync-')
    return { ok: true, applied: true, reconciled: true, backup: bak, added: desired.length, removed: stripped.removedKeys.length, ...preview, dshProviders: afterMap.size, syncedKeys: desired.map((d) => d.key) }
  }
  if (!missing.length) return { ok: true, applied: false, ...preview }
  let after
  try {
    after = insertProviders(before, missing, port, { bridgeImages })
  } catch (e) {
    return { ok: false, error: 'dsh_patch_invalid', message: String(e?.message || e) }
  }
  try { parseYaml(after) } catch (e) { return { ok: false, error: 'yaml_invalid', message: '改完的配置无法解析：' + e.message } }
  const afterMap = existingProviders(after)
  if (afterMap.size !== existing.size + missing.length) {
    return { ok: false, error: 'verify_failed', message: '写入后校验失败（供应商数量不符）' }
  }
  const bak = await writePatchWithBackup(found.path, after, '.bak-sync-')
  return { ok: true, applied: true, backup: bak, added: missing.length, ...preview }
}
