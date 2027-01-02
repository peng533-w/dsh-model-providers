// model-aliases.js — 模型别名与通配符路由规则持久化及单跳解析
import { randomBytes } from 'node:crypto'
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

function normalizeTargets(rawTargets) {
  let items
  if (Array.isArray(rawTargets)) {
    items = rawTargets
  } else if (typeof rawTargets === 'string') {
    items = rawTargets.split(/[,\r\n]+/)
  } else {
    return null
  }
  const seen = new Set()
  const out = []
  for (const item of items) {
    const val = String(item ?? '').trim()
    if (!val || val.length > 160) continue
    if (seen.has(val)) continue
    seen.add(val)
    out.push(val)
    if (out.length >= MAX_TARGETS) break
  }
  return out.length > 0 ? out : null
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
  const targets = normalizeTargets(raw.targets)
  if (!targets) return null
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

export function resolveModelAlias(requestedModel, compiledAliases) {
  if (typeof requestedModel !== 'string') return null
  const req = requestedModel.trim()
  if (!req || !Array.isArray(compiledAliases) || compiledAliases.length === 0) return null
  const lower = req.toLowerCase()

  for (const rule of compiledAliases) {
    if (!rule || rule.enabled === false || rule.isWildcard) continue
    if (typeof rule.alias === 'string' && rule.alias.toLowerCase() === lower) {
      return {
        id: rule.id,
        alias: rule.alias,
        targets: [...rule.targets],
        isWildcard: false,
      }
    }
  }

  for (const rule of compiledAliases) {
    if (!rule || rule.enabled === false || !rule.isWildcard) continue
    if (rule.rx instanceof RegExp && rule.rx.test(req)) {
      return {
        id: rule.id,
        alias: rule.alias,
        targets: [...rule.targets],
        isWildcard: true,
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
