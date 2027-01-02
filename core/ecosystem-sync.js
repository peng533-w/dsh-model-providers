// core/ecosystem-sync.js — 本机全生态 AI 编程工具一键共享网关（Claude Code / Continue / Aider + Cline/Roo/Cursor 片段）
//
// 安全与可逆设计：
//   · 每个目标写入前均生成 0600 `.bak-dmp-<ts>` 备份并记录原始状态至 modelHome/ecosystem-sync-state.json；
//   · 一键恢复精确还原原有配置项，绝不破坏用户的其它 MCP/插件/模型设置；
//   · 所有路径支持显式覆盖（便于隔离离线测试），默认指向用户主目录。
import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { readFile, readdir, writeFile, copyFile, rename, chmod, mkdir, unlink, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from './store.js'

const STATE_FILE = 'ecosystem-sync-state.json'
const AIDER_BEGIN = '# BEGIN dsh-model-providers'
const AIDER_END = '# END dsh-model-providers'

function maskKey (k) {
  const s = String(k || '').trim()
  if (!s) return ''
  return s.length <= 10 ? s.slice(0, 2) + '…' + s.slice(-2) : s.slice(0, 5) + '…' + s.slice(-4)
}

function claudeSettingsPath (customHome = '') {
  return join(customHome || join(homedir(), '.claude'), 'settings.json')
}

function continueConfigPath (customHome = '') {
  return join(customHome || join(homedir(), '.continue'), 'config.json')
}

function aiderConfigPath (customHome = '') {
  return join(customHome || homedir(), '.aider.conf.yml')
}

async function pruneBackups (filePath, marker, maxKeep = 3) {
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

function yamlQuoteSafe (val, label) {
  const s = String(val ?? '')
  if (/[\r\n\0]/.test(s)) throw new Error(`Aider 配置项 ${label} 不能包含换行或 NUL 字符`)
  return JSON.stringify(s)
}

async function backupAndWriteAtomic (filePath, content) {
  await mkdir(dirname(filePath), { recursive: true })
  if (existsSync(filePath)) {
    const bak = `${filePath}.bak-dmp-${Date.now()}`
    await copyFile(filePath, bak)
    await chmod(bak, 0o600).catch(() => {})
    await pruneBackups(filePath, '.bak-dmp-', 3)
  }
  const tmp = `${filePath}.dmp-tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
  try {
    await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, filePath)
    await chmod(filePath, 0o600).catch(() => {})
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}

async function readState (modelHome) {
  if (!modelHome) return {}
  return (await readJsonSafe(join(modelHome, STATE_FILE), {})) || {}
}

async function saveState (modelHome, state) {
  if (!modelHome) return
  await writeJsonAtomic(join(modelHome, STATE_FILE), state)
}

function stripAiderBlock (text) {
  const lines = String(text || '').split(/\r?\n/)
  const out = []
  let inside = false
  for (const line of lines) {
    if (line.trim() === AIDER_BEGIN) { inside = true; continue }
    if (line.trim() === AIDER_END) { inside = false; continue }
    if (!inside) out.push(line)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function buildSnippets ({ port = 9934, gatewayKey = '', model = 'smart/coding', mask = true } = {}) {
  const keyText = mask ? (maskKey(gatewayKey) || '<DSH_GATEWAY_KEY>') : (gatewayKey || '<DSH_GATEWAY_KEY>')
  const baseUrl = `http://127.0.0.1:${port}`
  const openaiBase = `${baseUrl}/v1`
  return {
    clineRoo: JSON.stringify({
      apiProvider: 'openai',
      openAiBaseUrl: openaiBase,
      openAiApiKey: keyText,
      openAiModelId: model,
    }, null, 2),
    cursor: {
      baseUrl: openaiBase,
      apiKey: keyText,
      model,
    },
    powershell: [
      `$env:OPENAI_BASE_URL="${openaiBase}"`,
      `$env:OPENAI_API_KEY="${keyText}"`,
      `$env:ANTHROPIC_BASE_URL="${baseUrl}"`,
      `$env:ANTHROPIC_AUTH_TOKEN="${keyText}"`,
    ].join('\n'),
    bash: [
      `export OPENAI_BASE_URL="${openaiBase}"`,
      `export OPENAI_API_KEY="${keyText}"`,
      `export ANTHROPIC_BASE_URL="${baseUrl}"`,
      `export ANTHROPIC_AUTH_TOKEN="${keyText}"`,
    ].join('\n'),
  }
}

export async function getEcosystemStatus ({ modelHome, port = 9934, gatewayKey = '', dirs = {} } = {}) {
  const state = await readState(modelHome)
  const ccPath = claudeSettingsPath(dirs.claudeHome)
  const ctPath = continueConfigPath(dirs.continueHome)
  const aiPath = aiderConfigPath(dirs.aiderHome)

  let ccSynced = false
  if (existsSync(ccPath)) {
    const j = await readJsonSafe(ccPath, {})
    ccSynced = Boolean(j?.env?.ANTHROPIC_BASE_URL && String(j.env.ANTHROPIC_BASE_URL).includes(`127.0.0.1:${port}`))
  }
  let ctSynced = false
  if (existsSync(ctPath)) {
    const j = await readJsonSafe(ctPath, {})
    ctSynced = Array.isArray(j?.models) && j.models.some((m) => m && m._dmpManaged === true)
  }
  let aiSynced = false
  if (existsSync(aiPath)) {
    try {
      const txt = await readFile(aiPath, 'utf8')
      aiSynced = txt.includes(AIDER_BEGIN) && txt.includes(AIDER_END)
    } catch { aiSynced = false }
  }

  return {
    ok: true,
    port,
    gatewayUrl: `http://127.0.0.1:${port}/v1`,
    tools: [
      { id: 'claude-code', label: 'Claude Code', path: ccPath, exists: existsSync(ccPath), synced: ccSynced, hasBackup: Boolean(state['claude-code']) },
      { id: 'continue', label: 'Continue.dev', path: ctPath, exists: existsSync(ctPath), synced: ctSynced, hasBackup: Boolean(state.continue) },
      { id: 'aider', label: 'Aider CLI', path: aiPath, exists: existsSync(aiPath), synced: aiSynced, hasBackup: Boolean(state.aider) },
    ],
    snippets: buildSnippets({ port, gatewayKey, model: 'smart/coding', mask: true }),
  }
}

export async function syncEcosystemTool ({ tool, modelHome, port = 9934, gatewayKey = '', model = 'smart/coding', dirs = {} } = {}) {
  const id = String(tool || '').trim().toLowerCase()
  const key = String(gatewayKey || '').trim()
  if (!key) throw new Error('未检测到本机 gatewayKey，请先启用本机网关')
  const baseUrl = `http://127.0.0.1:${port}`
  const openaiBase = `${baseUrl}/v1`
  const state = await readState(modelHome)

  if (id === 'claude-code') {
    const filePath = claudeSettingsPath(dirs.claudeHome)
    const existed = existsSync(filePath)
    const cur = existed ? ((await readJsonSafe(filePath, {})) || {}) : {}
    const curEnv = cur.env && typeof cur.env === 'object' ? { ...cur.env } : {}
    if (!state['claude-code']) {
      state['claude-code'] = {
        existed,
        prevEnv: {
          ANTHROPIC_BASE_URL: curEnv.ANTHROPIC_BASE_URL ?? null,
          ANTHROPIC_AUTH_TOKEN: curEnv.ANTHROPIC_AUTH_TOKEN ?? null,
          ANTHROPIC_MODEL: curEnv.ANTHROPIC_MODEL ?? null,
        },
        savedAt: new Date().toISOString(),
      }
      await saveState(modelHome, state)
    }
    curEnv.ANTHROPIC_BASE_URL = baseUrl
    curEnv.ANTHROPIC_AUTH_TOKEN = key
    if (model) curEnv.ANTHROPIC_MODEL = model
    const next = { ...cur, env: curEnv }
    await backupAndWriteAtomic(filePath, JSON.stringify(next, null, 2) + '\n')
    return { ok: true, tool: id, path: filePath, model }
  }

  if (id === 'continue') {
    const filePath = continueConfigPath(dirs.continueHome)
    const existed = existsSync(filePath)
    const cur = existed ? ((await readJsonSafe(filePath, {})) || {}) : {}
    if (!state.continue) {
      state.continue = { existed, savedAt: new Date().toISOString() }
      await saveState(modelHome, state)
    }
    const existingModels = Array.isArray(cur.models) ? cur.models.filter((m) => !m || !m._dmpManaged) : []
    const managedEntry = {
      title: `DSH · ${model}`,
      provider: 'openai',
      model,
      apiBase: openaiBase,
      apiKey: key,
      _dmpManaged: true,
    }
    const next = { ...cur, models: [managedEntry, ...existingModels] }
    await backupAndWriteAtomic(filePath, JSON.stringify(next, null, 2) + '\n')
    return { ok: true, tool: id, path: filePath, model }
  }

  if (id === 'aider') {
    const filePath = aiderConfigPath(dirs.aiderHome)
    const existed = existsSync(filePath)
    const curText = existed ? await readFile(filePath, 'utf8').catch(() => '') : ''
    if (!state.aider) {
      state.aider = { existed, savedAt: new Date().toISOString() }
      await saveState(modelHome, state)
    }
    const cleaned = stripAiderBlock(curText)
    const block = [
      AIDER_BEGIN,
      `openai-api-base: ${yamlQuoteSafe(openaiBase, 'openai-api-base')}`,
      `openai-api-key: ${yamlQuoteSafe(key, 'openai-api-key')}`,
      `model: ${yamlQuoteSafe(`openai/${model}`, 'model')}`,
      AIDER_END,
    ].join('\n')
    const nextText = (cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`)
    await backupAndWriteAtomic(filePath, nextText)
    return { ok: true, tool: id, path: filePath, model }
  }

  throw new Error(`不支持的外部工具标识：${id}`)
}

export async function unsyncEcosystemTool ({ tool, modelHome, dirs = {} } = {}) {
  const id = String(tool || '').trim().toLowerCase()
  const state = await readState(modelHome)

  if (id === 'claude-code') {
    const filePath = claudeSettingsPath(dirs.claudeHome)
    if (!existsSync(filePath)) return { ok: true, tool: id, restored: false }
    const cur = (await readJsonSafe(filePath, {})) || {}
    const curEnv = cur.env && typeof cur.env === 'object' ? { ...cur.env } : {}
    const prev = state['claude-code']?.prevEnv || {}
    for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL']) {
      if (prev[k] !== undefined && prev[k] !== null) curEnv[k] = prev[k]
      else delete curEnv[k]
    }
    const next = { ...cur }
    if (Object.keys(curEnv).length) next.env = curEnv
    else delete next.env
    await backupAndWriteAtomic(filePath, JSON.stringify(next, null, 2) + '\n')
    delete state['claude-code']
    await saveState(modelHome, state)
    return { ok: true, tool: id, restored: true, path: filePath }
  }

  if (id === 'continue') {
    const filePath = continueConfigPath(dirs.continueHome)
    if (!existsSync(filePath)) return { ok: true, tool: id, restored: false }
    const cur = (await readJsonSafe(filePath, {})) || {}
    const kept = Array.isArray(cur.models) ? cur.models.filter((m) => !m || !m._dmpManaged) : []
    await backupAndWriteAtomic(filePath, JSON.stringify({ ...cur, models: kept }, null, 2) + '\n')
    delete state.continue
    await saveState(modelHome, state)
    return { ok: true, tool: id, restored: true, path: filePath }
  }

  if (id === 'aider') {
    const filePath = aiderConfigPath(dirs.aiderHome)
    if (!existsSync(filePath)) return { ok: true, tool: id, restored: false }
    const curText = await readFile(filePath, 'utf8').catch(() => '')
    const cleaned = stripAiderBlock(curText)
    await backupAndWriteAtomic(filePath, cleaned ? `${cleaned}\n` : '')
    delete state.aider
    await saveState(modelHome, state)
    return { ok: true, tool: id, restored: true, path: filePath }
  }

  throw new Error(`不支持的外部工具标识：${id}`)
}
