// model-aliases.js — 模型别名、加权/灰度分流与通配符路由规则持久化及单跳解析
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { readJsonSafe, withFileLock, writeJsonAtomic } from './store.js'

const ALIAS_FILE = 'model-aliases.json'
const MAX_ALIAS_RULES = 60
const MAX_TARGETS = 8
const ALIAS_RE = /^[A-Za-z0-9._/:*-]+$/

function aliasFile(modelHome) {
  return join(modelHome, ALIAS_FILE)
}

function escapeRegexExceptStar(str) {
  return str.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
}

function compileAliasRegex(alias) {
  const collapsed = alias.replace(/\*+/g, '*')
  const pattern = escapeRegexExceptStar(collapsed).replace(/\*/g, '[^\\s]*')
  return new RegExp(`^${pattern}$`, 'i')
}

function literalLength(alias) {
  return alias.replace(/\*/g, '').length
}

function compareCompiledRules(a, b) {
  if (a.isWildcard !== b.isWildcard) return a.isWildcard ? 1 : -1
  if (a.isWildcard) {
    const diff = literalLength(b.alias) - literalLength(a.alias)
    if (diff !== 0) return diff
  }
  return a.alias.localeCompare(b.alias)
}

function parseWeightedItem (rawItem) {
  if (rawItem && typeof rawItem === 'object') {
    const t = String(rawItem.target ?? rawItem.model ?? '').trim()
    if (!t || t.length > 160) return null
    const wRaw = Number(rawItem.weight)
    const explicit = Number.isFinite(wRaw) && wRaw > 0
    return { target: t, weight: explicit ? Math.min(1000, Math.round(wRaw)) : 1, explicit }
  }
  const s = String(rawItem ?? '').trim()
  if (!s) return null
  const m = /^([^@\s]+)@([0-9]+(?:\.[0-9]+)?)$/.exec(s)
  if (m) {
    const t = m[1].trim()
    const w = Number(m[2])
    if (!t || t.length > 160 || !Number.isFinite(w) || w <= 0) return null
    return { target: t, weight: Math.min(1000, Math.round(w)), explicit: true }
  }
  if (s.length > 160) return null
  return { target: s, weight: 1, explicit: false }
}

function normalizeTargets (rawTargets) {
  let items
  if (Array.isArray(rawTargets)) {
    items = rawTargets
  } else if (typeof rawTargets === 'string') {
    items = rawTargets.split(/[,\r\n]+/)
  } else {
    return null
  }
  const seen = new Set()
  const weighted = []
  let hasExplicit = false
  for (const item of items) {
    const parsed = parseWeightedItem(item)
    if (!parsed) continue
    if (seen.has(parsed.target)) continue
    seen.add(parsed.target)
    if (parsed.explicit) hasExplicit = true
    weighted.push({ target: parsed.target, weight: parsed.weight })
    if (weighted.length >= MAX_TARGETS) break
  }
  if (!weighted.length) return null
  const firstW = weighted[0].weight
  const isWeighted = weighted.length > 1 && (hasExplicit || weighted.some((x) => x.weight !== firstW))
  return {
    targets: weighted.map((x) => x.target),
    weightedTargets: weighted,
    isWeighted,
  }
}

function sanitizeId(rawId) {
  return String(rawId ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64)
}

function normalizeUpdatedAt(rawVal) {
  if (typeof rawVal === 'string') {
    const trimmed = rawVal.trim()
    if (trimmed && !Number.isNaN(Date.parse(trimmed))) return trimmed
  }
  return new Date().toISOString()
}

export function normalizeAliasRule(raw) {
  if (!raw || typeof raw !== 'object') return null
  const alias = String(raw.alias ?? '').trim()
  if (!alias || alias.length > 96 || !ALIAS_RE.test(alias)) return null
  const parsedTargets = normalizeTargets(raw.targets)
  if (!parsedTargets) return null
  const { targets, weightedTargets, isWeighted } = parsedTargets
  const sanitizedId = sanitizeId(raw.id)
  const id = sanitizedId || `al_${randomBytes(5).toString('hex')}`
  const isWildcard = alias.includes('*')
  const enabled = raw?.enabled !== false
  const note = String(raw.note ?? '').trim().slice(0, 120)
  const updatedAt = normalizeUpdatedAt(raw.updatedAt)
  return {
    id,
    alias,
    targets,
    weightedTargets,
    isWeighted,
    isWildcard,
    enabled,
    note,
    updatedAt,
  }
}

function extractRawList(doc) {
  if (Array.isArray(doc)) return doc
  if (doc && typeof doc === 'object' && Array.isArray(doc.aliases)) return doc.aliases
  return []
}

function normalizeStoredRules(doc) {
  const rawList = extractRawList(doc)
  const out = []
  for (const item of rawList) {
    const rule = normalizeAliasRule(item)
    if (rule) out.push(rule)
    if (out.length >= MAX_ALIAS_RULES) break
  }
  return out
}

export function loadModelAliasesSync(modelHome, readJsonSyncFn) {
  if (!modelHome || typeof readJsonSyncFn !== 'function') return []
  const doc = readJsonSyncFn(aliasFile(modelHome), { aliases: [] })
  const rules = normalizeStoredRules(doc)
    .filter((r) => r.enabled)
    .map((r) => ({ ...r, rx: compileAliasRegex(r.alias) }))
  rules.sort(compareCompiledRules)
  return rules
}

function pickWeightedOrder (rule, opts = {}) {
  const wt = Array.isArray(rule.weightedTargets) && rule.weightedTargets.length
    ? rule.weightedTargets
    : (rule.targets || []).map((t) => ({ target: t, weight: 1 }))
  if (!rule.isWeighted || wt.length <= 1) {
    return {
      ordered: wt.map((x) => x.target),
      selectedTarget: wt[0]?.target || '',
      selectedWeight: wt[0]?.weight || 1,
    }
  }
  const total = wt.reduce((sum, x) => sum + (Number(x.weight) > 0 ? Number(x.weight) : 1), 0)
  let r01
  const sk = typeof opts?.sessionKey === 'string' ? opts.sessionKey.trim() : ''
  if (sk) {
    const hash = createHash('sha256').update(`${rule.alias}\0${sk}`).digest()
    r01 = hash.readUInt32BE(0) / 0x100000000
  } else if (typeof opts?.random === 'function') {
    r01 = Math.max(0, Math.min(0.999999, Number(opts.random()) || 0))
  } else {
    r01 = Math.random()
  }
  let cursor = r01 * total
  let primaryIdx = 0
  for (let i = 0; i < wt.length; i += 1) {
    const w = Number(wt[i].weight) > 0 ? Number(wt[i].weight) : 1
    if (cursor < w) { primaryIdx = i; break }
    cursor -= w
  }
  const primary = wt[primaryIdx]
  const rest = wt.filter((_, i) => i !== primaryIdx).sort((a, b) => (b.weight - a.weight))
  return {
    ordered: [primary.target, ...rest.map((x) => x.target)],
    selectedTarget: primary.target,
    selectedWeight: primary.weight,
  }
}

export function resolveModelAlias(requestedModel, compiledAliases, opts = {}) {
  if (typeof requestedModel !== 'string') return null
  const req = requestedModel.trim()
  if (!req || !Array.isArray(compiledAliases) || compiledAliases.length === 0) return null
  const lower = req.toLowerCase()

  for (const rule of compiledAliases) {
    if (!rule || rule.enabled === false || rule.isWildcard) continue
    if (typeof rule.alias === 'string' && rule.alias.toLowerCase() === lower) {
      const picked = pickWeightedOrder(rule, opts)
      return {
        id: rule.id,
        alias: rule.alias,
        targets: picked.ordered,
        weightedTargets: rule.weightedTargets ? rule.weightedTargets.map((x) => ({ ...x })) : picked.ordered.map((t) => ({ target: t, weight: 1 })),
        isWeighted: Boolean(rule.isWeighted),
        isWildcard: false,
        selectedTarget: picked.selectedTarget,
        selectedWeight: picked.selectedWeight,
      }
    }
  }

  for (const rule of compiledAliases) {
    if (!rule || rule.enabled === false || !rule.isWildcard) continue
    if (rule.rx instanceof RegExp && rule.rx.test(req)) {
      const picked = pickWeightedOrder(rule, opts)
      return {
        id: rule.id,
        alias: rule.alias,
        targets: picked.ordered,
        weightedTargets: rule.weightedTargets ? rule.weightedTargets.map((x) => ({ ...x })) : picked.ordered.map((t) => ({ target: t, weight: 1 })),
        isWeighted: Boolean(rule.isWeighted),
        isWildcard: true,
        selectedTarget: picked.selectedTarget,
        selectedWeight: picked.selectedWeight,
      }
    }
  }

  return null
}

export async function listModelAliases(modelHome) {
  const doc = await readJsonSafe(aliasFile(modelHome), { aliases: [] })
  const aliases = normalizeStoredRules(doc).map(({ rx, ...rest }) => rest)
  return { ok: true, aliases }
}

export async function upsertModelAlias(modelHome, raw) {
  const hasExplicitId = Boolean(raw && typeof raw === 'object' && sanitizeId(raw.id))
  const normalized = normalizeAliasRule({
    ...(raw && typeof raw === 'object' ? raw : {}),
    updatedAt: new Date().toISOString(),
  })
  if (!normalized) {
    return { ok: false, error: 'invalid_alias_rule' }
  }

  return withFileLock(modelHome, async () => {
    const filePath = aliasFile(modelHome)
    const doc = await readJsonSafe(filePath, { aliases: [] })
    const list = normalizeStoredRules(doc)
    const aliasLower = normalized.alias.toLowerCase()

    const byIdIdx = hasExplicitId ? list.findIndex((r) => r.id === normalized.id) : -1
    const byAliasIdx = list.findIndex((r) => r.alias.toLowerCase() === aliasLower)
    let saved = normalized

    if (byIdIdx >= 0) {
      list[byIdIdx] = saved
      if (byAliasIdx >= 0 && byAliasIdx !== byIdIdx) {
        list.splice(byAliasIdx, 1)
      }
    } else if (byAliasIdx >= 0) {
      saved = {
        ...normalized,
        id: hasExplicitId ? normalized.id : list[byAliasIdx].id,
      }
      list[byAliasIdx] = saved
    } else {
      if (list.length >= MAX_ALIAS_RULES) {
        return { ok: false, error: 'alias_limit_exceeded', max: MAX_ALIAS_RULES }
      }
      list.push(saved)
    }

    await writeJsonAtomic(filePath, { version: 1, aliases: list })
    return { ok: true, rule: saved }
  })
}

export async function deleteModelAlias(modelHome, idOrAlias) {
  const needle = String(idOrAlias ?? '').trim()
  if (!needle) return { ok: false, found: false }
  const needleLower = needle.toLowerCase()

  return withFileLock(modelHome, async () => {
    const filePath = aliasFile(modelHome)
    const doc = await readJsonSafe(filePath, { aliases: [] })
    const list = normalizeStoredRules(doc)
    const next = list.filter(
      (r) => r.id !== needle && r.alias.toLowerCase() !== needleLower
    )
    const removed = next.length < list.length
    if (removed) {
      await writeJsonAtomic(filePath, { version: 1, aliases: next })
    }
    return { ok: removed, found: removed }
  })
}
