// core/ecosystem-sync.js — 本机全生态 AI 编程工具开箱即用共享网关（Claude Code / Continue / Aider / Roo Code / OpenCode / Gemini CLI）
//
// 安全与可逆设计：
//   · 每个目标写入前均生成 0600 `.bak-dmp-<ts>` 备份并记录原始状态至 modelHome/ecosystem-sync-state.json；
//   · 严格遵循各工具官方原生 Schema（无私有脏字段），一键恢复精确还原原有配置项；
//   · 所有路径支持显式覆盖（便于隔离离线测试），隔离测试传入 dirs.rooHome 且未传 dirs.vscodeUserDir 时不触碰真实 VS Code 配置。
import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { readFile, readdir, writeFile, copyFile, rename, chmod, mkdir, unlink, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { readJsonSafe, writeJsonAtomic } from './store.js'

const STATE_FILE = 'ecosystem-sync-state.json'
const MARKER_BEGIN = '# BEGIN dsh-model-providers'
const MARKER_END = '# END dsh-model-providers'

function maskKey (k) {
  const s = String(k || '').trim()
  if (!s) return ''
  return s.length <= 10 ? s.slice(0, 2) + '…' + s.slice(-2) : s.slice(0, 5) + '…' + s.slice(-4)
}

function claudeSettingsPath (customHome = '') {
  return join(customHome || join(homedir(), '.claude'), 'settings.json')
}

function continueDir (customHome = '') {
  return customHome || join(homedir(), '.continue')
}
function continueConfigPath (customHome = '') {
  return join(continueDir(customHome), 'config.json')
}
function continueYamlPath (customHome = '') {
  return join(continueDir(customHome), 'config.yaml')
}

function aiderDir (customHome = '') {
  return customHome || homedir()
}
function aiderConfigPath (customHome = '') {
  return join(aiderDir(customHome), '.aider.conf.yml')
}
function aiderMetaPath (customHome = '') {
  return join(aiderDir(customHome), '.aider.model.metadata.json')
}

function rooProfilePath (customHome = '') {
  return join(customHome || join(homedir(), '.roo'), 'dsh-mode-profiles.json')
}

function vscodeSettingsPath (dirs = {}) {
  if (dirs.vscodeUserDir) return join(dirs.vscodeUserDir, 'settings.json')
  // 隔离测试仅传入 dirs.rooHome 时不触碰真实宿主 VS Code 配置
  if (dirs.rooHome) return null
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Code', 'User', 'settings.json')
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Code', 'User', 'settings.json')
  }
  return join(homedir(), '.config', 'Code', 'User', 'settings.json')
}

function opencodeConfigPath (customHome = '') {
  return join(customHome || join(homedir(), '.config', 'opencode'), 'opencode.json')
}

function geminiDir (customHome = '') {
  return customHome || join(homedir(), '.gemini')
}
function geminiCliSettingsPath (customHome = '') {
  return join(geminiDir(customHome), 'settings.json')
}
function geminiEnvPath (customHome = '') {
  return join(geminiDir(customHome), '.env')
}

function parseJsoncSafe (text) {
  const s = String(text || '')
  let out = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    const next = s[i + 1]
    if (inStr) {
      out += ch
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; out += ch; continue }
    if (ch === '/' && next === '/') {
      while (i < s.length && s[i] !== '\n') i++
      if (i < s.length) out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++
      i++
      continue
    }
    out += ch
  }
  const cleaned = out.replace(/,(\s*[}\]])/g, '$1')
  return JSON.parse(cleaned)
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
  if (/[\r\n\0]/.test(s)) throw new Error(`配置项 ${label} 不能包含换行或 NUL 字符`)
  return JSON.stringify(s)
}

function dotenvSafe (val, label) {
  const s = String(val ?? '')
  if (/[\r\n\0]/.test(s)) throw new Error(`环境变量 ${label} 不能包含换行或 NUL 字符`)
  return s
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

function stripManagedBlock (text) {
  const lines = String(text || '').split(/\r?\n/)
  const out = []
  let inside = false
  for (const line of lines) {
    if (line.trim() === MARKER_BEGIN) { inside = true; continue }
    if (line.trim() === MARKER_END) { inside = false; continue }
    if (!inside) out.push(line)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

function buildContinueYamlEntry (model, openaiBase, key) {
  return [
    MARKER_BEGIN,
    `  - name: ${yamlQuoteSafe(`DSH · ${model}`, 'continue.name')}`,
    '    provider: openai',
    `    model: ${yamlQuoteSafe(model, 'continue.model')}`,
    `    apiBase: ${yamlQuoteSafe(openaiBase, 'continue.apiBase')}`,
    `    apiKey: ${yamlQuoteSafe(key, 'continue.apiKey')}`,
    '    roles:',
    '      - chat',
    '      - edit',
    '      - apply',
    MARKER_END,
  ].join('\n')
}

function upsertContinueYaml (curText, model, openaiBase, key) {
  const entry = buildContinueYamlEntry(model, openaiBase, key)
  const stripped = stripManagedBlock(curText)
  if (!stripped) {
    return ['name: DSH Model Providers', 'version: 1.0.0', 'schema: v1', '', 'models:', entry, ''].join('\n')
  }
  const emptyModelsRe = /^models:\s*\[\s*\]\s*$/m
  if (emptyModelsRe.test(stripped)) {
    return stripped.replace(emptyModelsRe, `models:\n${entry}`) + '\n'
  }
  const modelsKeyRe = /^models:\s*$/m
  if (modelsKeyRe.test(stripped)) {
    return stripped.replace(modelsKeyRe, `models:\n${entry}`) + '\n'
  }
  return `${stripped}\n\nmodels:\n${entry}\n`
}

function buildRooProfilesPayload (openaiBase, key, model) {
  const m = model || 'smart/coding'
  const mk = (id, modelId) => ({
    id,
    apiProvider: 'openai',
    openAiBaseUrl: openaiBase,
    openAiApiKey: key,
    openAiModelId: modelId,
  })
  return {
    providerProfiles: {
      currentApiConfigName: 'dsh-coding',
      apiConfigs: {
        'dsh-auto': mk('dsh-auto', 'smart/auto'),
        'dsh-coding': mk('dsh-coding', m),
        'dsh-daily': mk('dsh-daily', 'smart/daily'),
      },
      modeApiConfigs: {
        architect: 'dsh-auto',
        code: 'dsh-coding',
        ask: 'dsh-daily',
        debug: 'dsh-coding',
      },
    },
  }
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
      `$env:ANTHROPIC_API_KEY=""`,
    ].join('\n'),
    bash: [
      `export OPENAI_BASE_URL="${openaiBase}"`,
      `export OPENAI_API_KEY="${keyText}"`,
      `export ANTHROPIC_BASE_URL="${baseUrl}"`,
      `export ANTHROPIC_AUTH_TOKEN="${keyText}"`,
      `export ANTHROPIC_API_KEY=""`,
    ].join('\n'),
    geminiCli: [
      `# ~/.gemini/.env`,
      `GOOGLE_GEMINI_BASE_URL=${baseUrl}`,
      `GEMINI_API_KEY=${keyText}`,
      `GEMINI_MODEL=${model}`,
      `# PowerShell`,
      `$env:GOOGLE_GEMINI_BASE_URL="${baseUrl}"`,
      `$env:GEMINI_API_KEY="${keyText}"`,
      `# Bash`,
      `export GOOGLE_GEMINI_BASE_URL="${baseUrl}"`,
      `export GEMINI_API_KEY="${keyText}"`,
    ].join('\n'),
    rooModes: JSON.stringify(buildRooProfilesPayload(openaiBase, keyText, model), null, 2),
  }
}

export async function getEcosystemStatus ({ modelHome, port = 9934, gatewayKey = '', dirs = {} } = {}) {
  const state = await readState(modelHome)
  const ccPath = claudeSettingsPath(dirs.claudeHome)
  const ctJsonPath = continueConfigPath(dirs.continueHome)
  const ctYamlPath = continueYamlPath(dirs.continueHome)
  const aiPath = aiderConfigPath(dirs.aiderHome)
  const rooPath = rooProfilePath(dirs.rooHome)
  const vsPath = vscodeSettingsPath(dirs)
  const ocPath = opencodeConfigPath(dirs.opencodeHome)
  const gmPath = geminiCliSettingsPath(dirs.geminiHome)
  const gmEnvPath = geminiEnvPath(dirs.geminiHome)

  let ccSynced = false
  if (existsSync(ccPath)) {
    const j = await readJsonSafe(ccPath, {})
    ccSynced = Boolean(j?.env?.ANTHROPIC_BASE_URL && String(j.env.ANTHROPIC_BASE_URL).includes(`127.0.0.1:${port}`))
  }
  let ctSynced = false
  if (existsSync(ctYamlPath)) {
    try {
      const txt = await readFile(ctYamlPath, 'utf8')
      ctSynced = txt.includes(MARKER_BEGIN) && txt.includes(MARKER_END)
    } catch { /* ignore */ }
  }
  if (!ctSynced && existsSync(ctJsonPath)) {
    const j = await readJsonSafe(ctJsonPath, {})
    const mt = state.continue?.managedTitle
    ctSynced = Array.isArray(j?.models) && j.models.some((m) => m && ((mt && m.title === mt) || String(m.apiBase || '').includes(`127.0.0.1:${port}/v1`)))
  }
  let aiSynced = false
  if (existsSync(aiPath)) {
    try {
      const txt = await readFile(aiPath, 'utf8')
      aiSynced = txt.includes(MARKER_BEGIN) && txt.includes(MARKER_END)
    } catch { aiSynced = false }
  }
  let rooSynced = false
  if (existsSync(rooPath) && Boolean(state['roo-code'])) {
    const j = await readJsonSafe(rooPath, {})
    const hasSchema = Boolean(j?.providerProfiles?.apiConfigs && j?.providerProfiles?.modeApiConfigs)
    if (vsPath && existsSync(vsPath)) {
      try {
        const vs = parseJsoncSafe(await readFile(vsPath, 'utf8'))
        rooSynced = hasSchema && vs?.['roo-cline.autoImportSettingsPath'] === rooPath
      } catch { rooSynced = hasSchema }
    } else {
      rooSynced = hasSchema
    }
  }
  let ocSynced = false
  if (existsSync(ocPath)) {
    const j = await readJsonSafe(ocPath, {})
    ocSynced = Boolean(j?.provider?.dsh?.options?.baseURL && String(j.provider.dsh.options.baseURL).includes(`127.0.0.1:${port}`))
  }
  let gmSynced = false
  if (existsSync(gmEnvPath)) {
    try {
      const txt = await readFile(gmEnvPath, 'utf8')
      gmSynced = txt.includes(MARKER_BEGIN) && txt.includes(`GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:${port}`)
    } catch { gmSynced = false }
  }

  return {
    ok: true,
    port,
    gatewayUrl: `http://127.0.0.1:${port}/v1`,
    tools: [
      { id: 'claude-code', label: 'Claude Code', path: ccPath, exists: existsSync(ccPath), synced: ccSynced, hasBackup: Boolean(state['claude-code']) },
      { id: 'continue', label: 'Continue.dev (v1 YAML+JSON)', path: ctYamlPath, exists: existsSync(ctYamlPath) || existsSync(ctJsonPath), synced: ctSynced, hasBackup: Boolean(state.continue) },
      { id: 'aider', label: 'Aider CLI (含模型元数据)', path: aiPath, exists: existsSync(aiPath), synced: aiSynced, hasBackup: Boolean(state.aider) },
      { id: 'roo-code', label: 'Roo Code (VS Code 自动导入)', path: rooPath, exists: existsSync(rooPath), synced: rooSynced, hasBackup: Boolean(state['roo-code']) },
      { id: 'opencode', label: 'OpenCode CLI (含默认模型)', path: ocPath, exists: existsSync(ocPath), synced: ocSynced, hasBackup: Boolean(state.opencode) },
      { id: 'gemini-cli', label: 'Gemini CLI (.env + auth)', path: gmEnvPath, settingsPath: gmPath, exists: existsSync(gmEnvPath) || existsSync(gmPath), synced: gmSynced, hasBackup: Boolean(state['gemini-cli']) },
    ],
    snippets: buildSnippets({ port, gatewayKey, model: 'smart/coding', mask: true }),
  }
}

export async function syncEcosystemTool ({ tool, modelHome, port = 9934, gatewayKey = '', model = 'smart/coding', dirs = {} } = {}) {
  const id = String(tool || '').trim().toLowerCase()
  const key = String(gatewayKey || '').trim()
  if (!key) throw new Error('未检测到本机 gatewayKey，请先启用本机网关')
  const useModel = String(model || 'smart/coding').trim() || 'smart/coding'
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
          ANTHROPIC_API_KEY: curEnv.ANTHROPIC_API_KEY ?? null,
          ANTHROPIC_MODEL: curEnv.ANTHROPIC_MODEL ?? null,
        },
        savedAt: new Date().toISOString(),
      }
      await saveState(modelHome, state)
    }
    curEnv.ANTHROPIC_BASE_URL = baseUrl
    curEnv.ANTHROPIC_AUTH_TOKEN = key
    // 显式清空 ANTHROPIC_API_KEY，避免与 ANTHROPIC_AUTH_TOKEN 冲突报 401 或误走官方账号
    curEnv.ANTHROPIC_API_KEY = ''
    curEnv.ANTHROPIC_MODEL = useModel
    await backupAndWriteAtomic(filePath, JSON.stringify({ ...cur, env: curEnv }, null, 2) + '\n')
    return { ok: true, tool: id, path: filePath, model: useModel }
  }

  if (id === 'continue') {
    const jsonPath = continueConfigPath(dirs.continueHome)
    const yamlPath = continueYamlPath(dirs.continueHome)
    const jsonExisted = existsSync(jsonPath)
    const yamlExisted = existsSync(yamlPath)
    const managedTitle = `DSH · ${useModel}`
    if (!state.continue) {
      state.continue = {
        existed: jsonExisted,
        yamlExisted,
        managedTitle,
        savedAt: new Date().toISOString(),
      }
    } else {
      state.continue.managedTitle = managedTitle
    }
    await saveState(modelHome, state)

    // Continue v1.x 原生 config.yaml
    const curYaml = yamlExisted ? await readFile(yamlPath, 'utf8').catch(() => '') : ''
    await backupAndWriteAtomic(yamlPath, upsertContinueYaml(curYaml, useModel, openaiBase, key))

    // 兼容旧版 Continue config.json（若已存在或同时写入，不含任何私有脏字段）
    const curJson = jsonExisted ? ((await readJsonSafe(jsonPath, {})) || {}) : {}
    const existingModels = Array.isArray(curJson.models)
      ? curJson.models.filter((m) => m && m.title !== managedTitle && !String(m.title || '').startsWith('DSH · '))
      : []
    const cleanEntry = {
      title: managedTitle,
      provider: 'openai',
      model: useModel,
      apiBase: openaiBase,
      apiKey: key,
    }
    await backupAndWriteAtomic(jsonPath, JSON.stringify({ ...curJson, models: [cleanEntry, ...existingModels] }, null, 2) + '\n')
    return { ok: true, tool: id, path: yamlPath, jsonPath, model: useModel }
  }

  if (id === 'aider') {
    const filePath = aiderConfigPath(dirs.aiderHome)
    const metaPath = aiderMetaPath(dirs.aiderHome)
    const existed = existsSync(filePath)
    const metaExisted = existsSync(metaPath)
    const curText = existed ? await readFile(filePath, 'utf8').catch(() => '') : ''
    const curMeta = metaExisted ? ((await readJsonSafe(metaPath, {})) || {}) : {}
    const metaKeys = [...new Set([`openai/${useModel}`, 'openai/smart/auto', 'openai/smart/coding', 'openai/smart/daily', 'openai/smart/free'])]
    if (!state.aider) {
      const prevMeta = {}
      for (const k of metaKeys) prevMeta[k] = Object.prototype.hasOwnProperty.call(curMeta, k) ? curMeta[k] : null
      state.aider = { existed, metaExisted, managedMetaKeys: metaKeys, prevMeta, savedAt: new Date().toISOString() }
    } else {
      state.aider.managedMetaKeys = [...new Set([...(state.aider.managedMetaKeys || []), ...metaKeys])]
    }
    await saveState(modelHome, state)

    const nextMeta = { ...curMeta }
    for (const k of metaKeys) {
      nextMeta[k] = {
        max_input_tokens: 128000,
        max_output_tokens: 8192,
        max_tokens: 8192,
        input_cost_per_token: 0,
        output_cost_per_token: 0,
        litellm_provider: 'openai',
        mode: 'chat',
      }
    }
    await backupAndWriteAtomic(metaPath, JSON.stringify(nextMeta, null, 2) + '\n')

    const cleaned = stripManagedBlock(curText)
    const block = [
      MARKER_BEGIN,
      `openai-api-base: ${yamlQuoteSafe(openaiBase, 'openai-api-base')}`,
      `openai-api-key: ${yamlQuoteSafe(key, 'openai-api-key')}`,
      `model: ${yamlQuoteSafe(`openai/${useModel}`, 'model')}`,
      `model-metadata-file: ${yamlQuoteSafe(metaPath, 'model-metadata-file')}`,
      MARKER_END,
    ].join('\n')
    await backupAndWriteAtomic(filePath, (cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`))
    return { ok: true, tool: id, path: filePath, metaPath, model: useModel }
  }

  if (id === 'roo-code') {
    const filePath = rooProfilePath(dirs.rooHome)
    const vsPath = vscodeSettingsPath(dirs)
    const existed = existsSync(filePath)
    const vsExisted = Boolean(vsPath && existsSync(vsPath))
    let prevAutoImportPath = null
    let wroteVscode = false
    let warning = ''
    let vsObj = {}
    if (vsPath) {
      if (vsExisted) {
        try {
          vsObj = parseJsoncSafe(await readFile(vsPath, 'utf8'))
          if (!vsObj || typeof vsObj !== 'object' || Array.isArray(vsObj)) throw new Error('not object')
          prevAutoImportPath = Object.prototype.hasOwnProperty.call(vsObj, 'roo-cline.autoImportSettingsPath')
            ? vsObj['roo-cline.autoImportSettingsPath']
            : null
          wroteVscode = true
        } catch {
          warning = `未自动修改 VS Code settings.json（解析失败），请手动加入 "roo-cline.autoImportSettingsPath": "${filePath.replace(/\\/g, '\\\\')}"`
        }
      } else {
        wroteVscode = true
      }
    }
    if (!state['roo-code']) {
      state['roo-code'] = { existed, vscodeExisted: vsExisted, prevAutoImportPath, wroteVscode, savedAt: new Date().toISOString() }
      await saveState(modelHome, state)
    }
    const payload = buildRooProfilesPayload(openaiBase, key, useModel)
    await backupAndWriteAtomic(filePath, JSON.stringify(payload, null, 2) + '\n')
    if (wroteVscode && vsPath) {
      vsObj['roo-cline.autoImportSettingsPath'] = filePath
      await backupAndWriteAtomic(vsPath, JSON.stringify(vsObj, null, 2) + '\n')
    }
    return { ok: true, tool: id, path: filePath, ...(vsPath ? { vscodeSettingsPath: vsPath, wroteVscode } : {}), ...(warning ? { warning } : {}), model: useModel }
  }

  if (id === 'opencode') {
    const filePath = opencodeConfigPath(dirs.opencodeHome)
    const existed = existsSync(filePath)
    const cur = existed ? ((await readJsonSafe(filePath, {})) || {}) : {}
    if (!state.opencode) {
      state.opencode = {
        existed,
        prevDsh: cur?.provider?.dsh ?? null,
        prevModel: Object.prototype.hasOwnProperty.call(cur, 'model') ? cur.model : null,
        hadSchema: Object.prototype.hasOwnProperty.call(cur, '$schema'),
        savedAt: new Date().toISOString(),
      }
      await saveState(modelHome, state)
    }
    const prevProv = cur.provider && typeof cur.provider === 'object' ? { ...cur.provider } : {}
    const models = {
      'smart/auto': { name: 'DSH Smart Auto', limit: { context: 128000, output: 8192 } },
      'smart/coding': { name: 'DSH Smart Coding', limit: { context: 128000, output: 8192 } },
      'smart/daily': { name: 'DSH Smart Daily', limit: { context: 128000, output: 8192 } },
      'smart/free': { name: 'DSH Smart Free', limit: { context: 128000, output: 8192 } },
    }
    if (!models[useModel]) {
      models[useModel] = { name: `DSH · ${useModel}`, limit: { context: 128000, output: 8192 } }
    }
    // 严格遵守 OpenCode 原生 Schema（无私有脏字段），并同时写入默认顶层 model
    prevProv.dsh = {
      npm: '@ai-sdk/openai-compatible',
      name: 'DSH Model Providers',
      options: { baseURL: openaiBase, apiKey: key },
      models,
    }
    const next = {
      ...(cur.$schema ? {} : { $schema: 'https://opencode.ai/config.json' }),
      ...cur,
      model: `dsh/${useModel}`,
      provider: prevProv,
    }
    await backupAndWriteAtomic(filePath, JSON.stringify(next, null, 2) + '\n')
    return { ok: true, tool: id, path: filePath, model: useModel }
  }

  if (id === 'gemini-cli') {
    const settingsPath = geminiCliSettingsPath(dirs.geminiHome)
    const envPath = geminiEnvPath(dirs.geminiHome)
    const settingsExisted = existsSync(settingsPath)
    const envExisted = existsSync(envPath)
    const cur = settingsExisted ? ((await readJsonSafe(settingsPath, {})) || {}) : {}
    const curEnvText = envExisted ? await readFile(envPath, 'utf8').catch(() => '') : ''
    if (!state['gemini-cli']) {
      state['gemini-cli'] = {
        envExisted,
        settingsExisted,
        hadSecurity: Boolean(cur.security && typeof cur.security === 'object'),
        hadAuth: Boolean(cur.security?.auth && typeof cur.security.auth === 'object'),
        prevSelectedType: cur.security?.auth?.selectedType ?? null,
        savedAt: new Date().toISOString(),
      }
      await saveState(modelHome, state)
    }

    // 1) 官方原生 ~/.gemini/.env（Gemini CLI 直接读取）
    const cleanedEnv = stripManagedBlock(curEnvText)
    const envBlock = [
      MARKER_BEGIN,
      `GOOGLE_GEMINI_BASE_URL=${dotenvSafe(baseUrl, 'GOOGLE_GEMINI_BASE_URL')}`,
      `GEMINI_API_KEY=${dotenvSafe(key, 'GEMINI_API_KEY')}`,
      `GEMINI_MODEL=${dotenvSafe(useModel, 'GEMINI_MODEL')}`,
      MARKER_END,
    ].join('\n')
    await backupAndWriteAtomic(envPath, (cleanedEnv ? `${cleanedEnv}\n\n${envBlock}\n` : `${envBlock}\n`))

    // 2) 官方原生 ~/.gemini/settings.json 切换认证方式为 gemini-api-key（免交互登录弹窗）
    const nextSec = cur.security && typeof cur.security === 'object' ? { ...cur.security } : {}
    const nextAuth = nextSec.auth && typeof nextSec.auth === 'object' ? { ...nextSec.auth } : {}
    nextAuth.selectedType = 'gemini-api-key'
    nextSec.auth = nextAuth
    await backupAndWriteAtomic(settingsPath, JSON.stringify({ ...cur, security: nextSec }, null, 2) + '\n')
    return { ok: true, tool: id, path: envPath, settingsPath, model: useModel }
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
    for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL']) {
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
    const jsonPath = continueConfigPath(dirs.continueHome)
    const yamlPath = continueYamlPath(dirs.continueHome)
    const st = state.continue || {}
    if (existsSync(yamlPath)) {
      const cleaned = stripManagedBlock(await readFile(yamlPath, 'utf8').catch(() => ''))
      if (!st.yamlExisted && (!cleaned || /^name:\s*DSH Model Providers\s*\nversion:\s*1\.0\.0\s*\nschema:\s*v1\s*\n\s*models:\s*$/m.test(cleaned))) {
        await unlink(yamlPath).catch(() => {})
      } else {
        await backupAndWriteAtomic(yamlPath, cleaned ? `${cleaned}\n` : '')
      }
    }
    if (existsSync(jsonPath)) {
      const cur = (await readJsonSafe(jsonPath, {})) || {}
      const mt = st.managedTitle
      const kept = Array.isArray(cur.models)
        ? cur.models.filter((m) => m && m.title !== mt && !String(m.title || '').startsWith('DSH · '))
        : []
      if (!st.existed && !kept.length && Object.keys(cur).every((k) => k === 'models')) {
        await unlink(jsonPath).catch(() => {})
      } else {
        await backupAndWriteAtomic(jsonPath, JSON.stringify({ ...cur, models: kept }, null, 2) + '\n')
      }
    }
    delete state.continue
    await saveState(modelHome, state)
    return { ok: true, tool: id, restored: true, path: yamlPath }
  }

  if (id === 'aider') {
    const filePath = aiderConfigPath(dirs.aiderHome)
    const metaPath = aiderMetaPath(dirs.aiderHome)
    const st = state.aider || {}
    if (existsSync(filePath)) {
      const cleaned = stripManagedBlock(await readFile(filePath, 'utf8').catch(() => ''))
      await backupAndWriteAtomic(filePath, cleaned ? `${cleaned}\n` : '')
    }
    if (existsSync(metaPath) && Array.isArray(st.managedMetaKeys)) {
      const curMeta = (await readJsonSafe(metaPath, {})) || {}
      const prevMeta = st.prevMeta || {}
      for (const k of st.managedMetaKeys) {
        if (prevMeta[k] !== undefined && prevMeta[k] !== null) curMeta[k] = prevMeta[k]
        else delete curMeta[k]
      }
      if (!st.metaExisted && Object.keys(curMeta).length === 0) {
        await unlink(metaPath).catch(() => {})
      } else {
        await backupAndWriteAtomic(metaPath, JSON.stringify(curMeta, null, 2) + '\n')
      }
    }
    delete state.aider
    await saveState(modelHome, state)
    return { ok: true, tool: id, restored: true, path: filePath }
  }

  if (id === 'roo-code') {
    const filePath = rooProfilePath(dirs.rooHome)
    const vsPath = vscodeSettingsPath(dirs)
    const st = state['roo-code'] || {}
    if (existsSync(filePath) && !st.existed) {
      await unlink(filePath).catch(() => {})
    }
    if (vsPath && st.wroteVscode && existsSync(vsPath)) {
      try {
        const vsObj = parseJsoncSafe(await readFile(vsPath, 'utf8'))
        if (st.prevAutoImportPath !== undefined && st.prevAutoImportPath !== null) {
          vsObj['roo-cline.autoImportSettingsPath'] = st.prevAutoImportPath
        } else {
          delete vsObj['roo-cline.autoImportSettingsPath']
        }
        if (!st.vscodeExisted && Object.keys(vsObj).length === 0) {
          await unlink(vsPath).catch(() => {})
        } else {
          await backupAndWriteAtomic(vsPath, JSON.stringify(vsObj, null, 2) + '\n')
        }
      } catch { /* ignore unparseable user settings on restore */ }
    }
    delete state['roo-code']
    await saveState(modelHome, state)
    return { ok: true, tool: id, restored: true, path: filePath }
  }

  if (id === 'opencode') {
    const filePath = opencodeConfigPath(dirs.opencodeHome)
    if (!existsSync(filePath)) return { ok: true, tool: id, restored: false }
    const cur = (await readJsonSafe(filePath, {})) || {}
    const st = state.opencode || {}
    const prevProv = cur.provider && typeof cur.provider === 'object' ? { ...cur.provider } : {}
    if (st.prevDsh) prevProv.dsh = st.prevDsh
    else delete prevProv.dsh
    const next = { ...cur }
    if (Object.keys(prevProv).length) next.provider = prevProv
    else delete next.provider
    if (st.prevModel !== undefined && st.prevModel !== null) next.model = st.prevModel
    else delete next.model
    if (st.hadSchema === false && next.$schema === 'https://opencode.ai/config.json') delete next.$schema
    await backupAndWriteAtomic(filePath, JSON.stringify(next, null, 2) + '\n')
    delete state.opencode
    await saveState(modelHome, state)
    return { ok: true, tool: id, restored: true, path: filePath }
  }

  if (id === 'gemini-cli') {
    const settingsPath = geminiCliSettingsPath(dirs.geminiHome)
    const envPath = geminiEnvPath(dirs.geminiHome)
    const st = state['gemini-cli'] || {}
    if (existsSync(envPath)) {
      const cleaned = stripManagedBlock(await readFile(envPath, 'utf8').catch(() => ''))
      if (!st.envExisted && !cleaned) await unlink(envPath).catch(() => {})
      else await backupAndWriteAtomic(envPath, cleaned ? `${cleaned}\n` : '')
    }
    if (existsSync(settingsPath)) {
      const cur = (await readJsonSafe(settingsPath, {})) || {}
      const next = { ...cur }
      if (next.security && typeof next.security === 'object') {
        const nextSec = { ...next.security }
        if (nextSec.auth && typeof nextSec.auth === 'object') {
          const nextAuth = { ...nextSec.auth }
          if (st.prevSelectedType !== undefined && st.prevSelectedType !== null) nextAuth.selectedType = st.prevSelectedType
          else delete nextAuth.selectedType
          if (st.hadAuth || Object.keys(nextAuth).length) nextSec.auth = nextAuth
          else delete nextSec.auth
        }
        if (st.hadSecurity || Object.keys(nextSec).length) next.security = nextSec
        else delete next.security
      }
      await backupAndWriteAtomic(settingsPath, JSON.stringify(next, null, 2) + '\n')
    }
    delete state['gemini-cli']
    await saveState(modelHome, state)
    return { ok: true, tool: id, restored: true, path: envPath }
  }

  throw new Error(`不支持的外部工具标识：${id}`)
}
