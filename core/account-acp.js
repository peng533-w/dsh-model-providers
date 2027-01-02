// ACP v1, adapted from the supplied 1.13.1 delta. One disposable text session per request.
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, readFileSync, statSync, existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, isAbsolute, extname, resolve, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { AccountError } from './account-auth.js'

export const TRAE_CLI_MANIFEST_URL = 'https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae-cli/v2/public/stable/latest.json'
export const TRAE_CLI_FALLBACK_MANIFEST_URL = 'https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae-cli/v2/public/stable/fallback.json'
export const TRAE_CLI_CDN_PREFIX = 'https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae-cli/'

const providers = {
  trae: { env: 'DSH_TRAE_ACP_EXE', args: [
    'acp', 'serve', '-c', 'project_doc_max_bytes=0', '-c', 'sandbox_mode="read-only"',
    '--disallowed-tool', 'Bash', '--disallowed-tool', 'Read', '--disallowed-tool', 'Write', '--disallowed-tool', 'Edit',
  ] },
  qoder: { env: 'DSH_QODER_ACP_EXE', args: ['--permission-mode', 'dont_ask', '--strict-mcp-config', '--tools', '', '--acp'] },
}

function childEnv (env) {
  const allow = /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LANG|LC_ALL|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME|XDG_STATE_HOME|SSL_CERT_FILE|SSL_CERT_DIR)$/i
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => allow.test(k) && typeof v === 'string'))
}

function modelList (session) {
  const config = session.configOptions?.find(o => o.category === 'model' || o.id === 'model')
  const choices = config?.options?.flatMap(o => o.options || [o])
  const models = choices?.length
    ? choices.map(o => ({ id: o.value, name: o.name }))
    : (session.models?.availableModels || []).map(m => ({ id: m.modelId, name: m.name }))
  return { models, configId: choices?.length && config.id }
}

export function isValidNativeExe (exe) {
  if (!exe || typeof exe !== 'string') return false
  const s = exe.trim()
  if (!s || !isAbsolute(s) || /\.(cmd|bat|ps1)$/i.test(s)) return false
  if (process.platform === 'win32' && extname(s).toLowerCase() !== '.exe') return false
  try { return statSync(s).isFile() } catch { return false }
}

export function detectOfficialAcpExe (id, { env = process.env } = {}) {
  const localApp = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
  const home = env.USERPROFILE || homedir()
  const candidates = id === 'trae'
    ? [
      join(localApp, 'Programs', 'TraeCLI', 'bin', 'traex.exe'),
      join(localApp, 'Programs', 'TraeCLI', 'bin', 'traecli.exe'),
      join(localApp, 'trae-cli', 'bin', 'traex.exe'),
      join(home, '.trae-cli', 'bin', 'traex.exe'),
      join(home, '.trae', 'bin', 'traex.exe'),
    ]
    : id === 'qoder'
      ? [
        join(localApp, 'Programs', 'QoderCLI', 'bin', 'qodercli.exe'),
        join(localApp, 'Programs', 'Qoder', 'resources', 'app', 'bin', 'qoder.exe'),
        join(home, '.qoder', 'bin', 'qodercli.exe'),
      ]
      : []
  const cmds = id === 'trae' ? ['traex', 'traecli'] : (id === 'qoder' ? ['qodercli', 'qoder'] : [])
  const found = []
  const seen = new Set()
  const push = (p) => {
    const t = String(p || '').trim()
    if (!t || seen.has(t.toLowerCase())) return
    if (isValidNativeExe(t)) { seen.add(t.toLowerCase()); found.push(t) }
  }
  for (const c of candidates) push(c)
  for (const cmd of cmds) {
    try {
      const bin = process.platform === 'win32' ? 'where.exe' : 'which'
      const out = execFileSync(bin, [cmd], { encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      for (const line of String(out || '').split(/\r?\n/)) {
        const p = line.trim()
        if (!p) continue
        if (isValidNativeExe(p)) push(p)
        else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(p)) {
          const dir = dirname(p)
          for (const exeName of (id === 'trae' ? ['traex.exe', 'traecli.exe'] : ['qodercli.exe', 'qoder.exe'])) {
            const sib = join(dir, exeName)
            if (existsSync(sib)) push(sib)
          }
        }
      }
    } catch { /* not in PATH */ }
  }
  return { found, exePath: found[0] || '' }
}

function isInsideDir (child, parent) {
  const rel = resolve(child)
  const base = resolve(parent)
  if (process.platform === 'win32') {
    const rLow = rel.toLowerCase()
    const bLow = base.toLowerCase()
    return rLow.startsWith(bLow.endsWith(sep) ? bLow : bLow + sep)
  }
  return rel.startsWith(base.endsWith(sep) ? base : base + sep)
}

async function fetchJsonManifest (url, fetchImpl) {
  const res = await fetchImpl(url, { redirect: 'error' })
  if (!res || !res.ok) throw new Error(`HTTP ${res?.status || 0}`)
  return await res.json()
}

function defaultExtractZipWin (zipPath, destDir) {
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '$zip = [IO.Compression.ZipFile]::OpenRead($env:DMP_ZIP_PATH)',
    'try {',
    '  $root = [IO.Path]::GetFullPath($env:DMP_ZIP_DEST)',
    "  if (-not $root.EndsWith([IO.Path]::DirectorySeparatorChar)) { $root += [IO.Path]::DirectorySeparatorChar }",
    '  foreach ($entry in $zip.Entries) {',
    '    $target = [IO.Path]::GetFullPath((Join-Path $root $entry.FullName))',
    '    if (-not $target.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { throw "Zip entry escapes target: $($entry.FullName)" }',
    "    if ([string]::IsNullOrEmpty($entry.Name) -or $entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('\\')) {",
    '      [IO.Directory]::CreateDirectory($target) | Out-Null',
    '      continue',
    '    }',
    '    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null',
    '    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)',
    '  }',
    '} finally { $zip.Dispose() }',
  ].join('; ')
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    env: { ...childEnv(process.env), DMP_ZIP_PATH: zipPath, DMP_ZIP_DEST: destDir },
    timeout: 120000,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
}

export async function installOfficialCli (id, { env = process.env, fetchImpl = globalThis.fetch, extractZip } = {}) {
  if (id !== 'trae' || process.platform !== 'win32') {
    throw new AccountError('暂仅支持 Windows 一键安装官方 Trae CLI，其他平台请按官方命令手动安装', 400)
  }
  if (typeof fetchImpl !== 'function') throw new AccountError('当前运行环境不支持下载', 500)
  let manifest
  try {
    manifest = await fetchJsonManifest(TRAE_CLI_MANIFEST_URL, fetchImpl)
  } catch {
    try {
      manifest = await fetchJsonManifest(TRAE_CLI_FALLBACK_MANIFEST_URL, fetchImpl)
    } catch {
      throw new AccountError('无法读取官方 Trae CLI 版本清单，请检查网络', 502)
    }
  }
  const platformKey = process.arch === 'arm64' ? 'windows-aarch64' : 'windows-x86_64'
  const artifacts = Array.isArray(manifest?.artifacts) ? manifest.artifacts : []
  const art = artifacts.find(a => a && a.platform === platformKey)
  if (!art) throw new AccountError(`官方清单未提供 ${platformKey} 安装包`, 502)
  const url = String(art.url || '')
  const expectedSize = Number(art.size || 0)
  const expectedSha = String(art.sha256 || '').toLowerCase()
  if (!url.startsWith(TRAE_CLI_CDN_PREFIX) || !(expectedSize > 0) || !/^[0-9a-f]{64}$/.test(expectedSha)) {
    throw new AccountError('官方安装包校验元数据无效', 502)
  }

  const localApp = resolve(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'))
  const targetRoot = join(localApp, 'Programs', 'TraeCLI')
  const targetBin = join(targetRoot, 'bin')
  if (!isInsideDir(targetRoot, localApp) || !isInsideDir(targetBin, targetRoot)) {
    throw new AccountError('安装目标路径异常', 400)
  }

  const tempDir = await mkdtemp(join(tmpdir(), 'dsh-traecli-dl-'))
  const zipPath = join(tempDir, 'traex.zip')
  const stageDir = join(tempDir, 'stage')
  try {
    const res = await fetchImpl(url, { redirect: 'error' })
    if (!res || !res.ok || !res.body) throw new AccountError(`下载官方 Trae CLI 失败（HTTP ${res?.status || 0}）`, 502)
    const hash = createHash('sha256')
    let bytes = 0
    const reader = res.body.getReader()
    const ws = createWriteStream(zipPath)
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const buf = Buffer.from(value)
        bytes += buf.length
        if (bytes > expectedSize) {
          try { await reader.cancel() } catch { /* ignore */ }
          throw new AccountError('官方 Trae CLI 安装包大小超出清单声明', 502)
        }
        hash.update(buf)
        if (!ws.write(buf)) {
          await new Promise((resW, rejW) => {
            ws.once('drain', resW)
            ws.once('error', rejW)
          })
        }
      }
      await new Promise((resE, rejE) => ws.end((err) => err ? rejE(err) : resE()))
    } catch (e) {
      ws.destroy()
      throw e
    } finally {
      try { reader.releaseLock() } catch { /* ignore */ }
    }
    const actualSha = hash.digest('hex').toLowerCase()
    if (bytes !== expectedSize || actualSha !== expectedSha) {
      throw new AccountError('官方 Trae CLI 安装包大小或 SHA-256 校验未通过', 502)
    }
    await mkdir(stageDir, { recursive: true })
    if (typeof extractZip === 'function') await extractZip(zipPath, stageDir)
    else defaultExtractZipWin(zipPath, stageDir)
    if (!existsSync(join(stageDir, 'traex.exe'))) {
      throw new AccountError('安装包内未找到 traex.exe', 502)
    }
    await mkdir(targetRoot, { recursive: true })
    const backupBin = join(targetRoot, `bin.bak-${Date.now()}`)
    const hadPrev = existsSync(targetBin)
    if (hadPrev) await rename(targetBin, backupBin)
    try {
      await rename(stageDir, targetBin)
    } catch {
      try {
        const { cp } = await import('node:fs/promises')
        await cp(stageDir, targetBin, { recursive: true, force: true })
      } catch (cpErr) {
        if (hadPrev && existsSync(backupBin)) {
          await rm(targetBin, { recursive: true, force: true }).catch(() => {})
          await rename(backupBin, targetBin).catch(() => {})
        }
        throw cpErr
      }
    }
    if (hadPrev) await rm(backupBin, { recursive: true, force: true }).catch(() => {})
    const exePath = join(targetBin, 'traex.exe')
    if (!isValidNativeExe(exePath)) throw new AccountError('安装后未检测到有效的 traex.exe', 500)
    return { ok: true, exePath, version: String(manifest.version || '') }
  } catch (e) {
    if (e instanceof AccountError) throw e
    throw new AccountError('安装官方 Trae CLI 失败：' + String(e?.message || e).slice(0, 180), 502)
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function uninstallOfficialCli (id, { env = process.env } = {}) {
  if (id !== 'trae') throw new AccountError('不支持一键卸载该 CLI', 400)
  const localApp = resolve(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'))
  const targets = [
    join(localApp, 'Programs', 'TraeCLI'),
    join(localApp, 'TraeCLI'),
  ]
  for (const t of targets) {
    if (!isInsideDir(t, localApp)) throw new AccountError('卸载目标路径异常', 400)
  }
  const exe = join(localApp, 'Programs', 'TraeCLI', 'bin', 'traex.exe')
  if (existsSync(exe)) {
    try { execFileSync(exe, ['logout'], { timeout: 5000, windowsHide: true, stdio: 'ignore' }) } catch { /* ignore */ }
  }
  const removed = []
  for (const t of targets) {
    if (existsSync(t)) {
      await rm(t, { recursive: true, force: true })
      removed.push(t)
    }
  }
  return { ok: true, removed, uninstalled: true }
}

function readAcpConfig (modelHome) {
  if (!modelHome) return {}
  try {
    const cfg = JSON.parse(readFileSync(join(modelHome, 'config.json'), 'utf8')) || {}
    return cfg.accountAcp && typeof cfg.accountAcp === 'object' ? cfg.accountAcp : {}
  } catch {
    return {}
  }
}

export function createAccountAcp ({ modelHome = '', env = process.env, launch = spawn } = {}) {
  function resolveExe (id) {
    const spec = providers[id]
    if (!spec) return { exe: '', fromEnv: false, savedExe: '' }
    const envExe = env[spec.env]
    if (env.DSH_ENABLE_ACCOUNT_ACP === '1' && isValidNativeExe(envExe)) {
      return { exe: envExe, fromEnv: true, savedExe: '' }
    }
    const cfg = readAcpConfig(modelHome)
    const savedExe = typeof cfg[id + 'Exe'] === 'string' ? cfg[id + 'Exe'].trim() : ''
    if (cfg.enabled === true && isValidNativeExe(savedExe)) {
      return { exe: savedExe, fromEnv: false, savedExe }
    }
    return { exe: '', fromEnv: false, savedExe }
  }

  function configured (id) {
    return !!resolveExe(id).exe
  }

  function status (id) {
    const r = resolveExe(id)
    return { configured: !!r.exe, fromEnv: r.fromEnv, exePath: r.fromEnv ? '' : r.savedExe }
  }

  async function run ({ id, signal, model, text, emit }) {
    const resolved = resolveExe(id)
    if (!resolved.exe) throw new AccountError('请配置官方 CLI 的绝对路径并启用 ACP', 409)
    const spec = providers[id]
    const cwd = await mkdtemp(join(tmpdir(), 'dsh-account-acp-'))
    let child, remote, pending, failure, supportsClose
    let serial = 0
    let prompting = false
    let stderrTail = ''
    function cleanStderrHint () {
      const s = stderrTail
        .replace(/\beyJ[\w-]{10,}\b/g, '<jwt>')
        .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
        .replace(/\s+/g, ' ')
        .trim()
      return s ? s.slice(-240) : ''
    }
    function send (message) {
      if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
        throw new AccountError('官方 CLI 输入管道已关闭')
      }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
    }
    function fail (error) {
      if (failure) return
      if (error instanceof AccountError) {
        failure = error
      } else {
        const hint = cleanStderrHint()
        failure = new AccountError(hint
          ? `官方 CLI 连接中断（${hint}）`
          : '官方 CLI 连接中断，请检查版本和登录状态')
      }
      pending?.reject(failure)
      pending = null
    }
    function abort () {
      if (prompting && remote) {
        try { send({ method: 'session/cancel', params: { sessionId: remote } }) } catch {}
      }
      fail(new AccountError('CLI 已取消或超时', 504))
    }
    function rpc (method, params) {
      if (failure) throw failure
      signal.throwIfAborted()
      return new Promise((resolve, reject) => {
        pending = { id: ++serial, resolve, reject }
        send({ id: serial, method, params })
      })
    }
    function receive (msg) {
      if (failure || msg?.jsonrpc !== '2.0') return
      if (msg.method && Object.hasOwn(msg, 'id')) {
        if (msg.method === 'session/request_permission') {
          send({ id: msg.id, result: { outcome: { outcome: 'cancelled' } } })
        } else {
          send({ id: msg.id, error: { code: -32601, message: 'Client capability not supported' } })
        }
      } else if (msg.method === 'session/update' && prompting && msg.params?.sessionId === remote) {
        const u = msg.params.update
        if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') emit(u.content.text)
      } else if (pending && msg.id === pending.id) {
        if (msg.error) {
          const rawDetail = msg.error.data?.message || (typeof msg.error.data === 'string' ? msg.error.data : '') || msg.error.message || ''
          const detail = String(rawDetail)
            .replace(/\beyJ[\w-]{10,}\b/g, '<jwt>')
            .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 240)
          const auth = msg.error.code === -32000 || /auth_required|unauthenticated|login required/i.test(`${msg.error.message || ''} ${detail}`)
          fail(new AccountError(
            auth
              ? '请先在官方 CLI 登录账号'
              : (detail ? `官方 CLI 拒绝了请求：${detail}` : '官方 CLI 拒绝了请求，请检查账号、模型及版本'),
            auth ? 401 : 502,
          ))
        } else {
          prompting = false
          pending.resolve(msg.result)
          pending = null
        }
      }
    }

    try {
      signal.throwIfAborted()
      child = launch(resolved.exe, spec.args, { cwd, env: childEnv(env), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      child.stderr.setEncoding?.('utf8')
      child.stderr.on('data', chunk => {
        stderrTail = (stderrTail + String(chunk || '')).slice(-1000)
      })
      child.on('error', fail)
      child.on('close', () => fail())
      child.stdin.on('error', fail)
      child.stdout.on('error', fail)
      signal.addEventListener('abort', abort, { once: true })
      const decoder = new StringDecoder('utf8')
      let buffer = ''
      child.stdout.on('data', chunk => {
        if (failure) return
        try {
          buffer += decoder.write(chunk)
          let end
          while ((end = buffer.indexOf('\n')) >= 0) {
            if (end > 1024 * 1024) throw new AccountError('ACP 数据帧过大')
            const line = buffer.slice(0, end).trim()
            buffer = buffer.slice(end + 1)
            if (line) receive(JSON.parse(line))
          }
          if (buffer.length > 1024 * 1024) throw new AccountError('ACP 数据帧过大')
        } catch (error) { fail(error) }
      })

      const init = await rpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'dsh-model-providers', version: '1.25.0' },
      })
      if (init?.protocolVersion !== 1) throw new AccountError('该 CLI 不支持 ACP v1')
      supportsClose = !!init.agentCapabilities?.sessionCapabilities?.close
      const session = await rpc('session/new', { cwd, mcpServers: [] })
      remote = session?.sessionId
      if (typeof remote !== 'string' || !remote) throw new AccountError('官方 CLI 未创建会话')
      const list = modelList(session)
      if (!text) return list.models
      if (model) {
        if (!list.models.some(m => m.id === model)) throw new AccountError('当前 CLI 账号未提供所选模型，请刷新目录', 409)
        if (list.configId) await rpc('session/set_config_option', { sessionId: remote, configId: list.configId, value: model })
        else await rpc('session/set_model', { sessionId: remote, modelId: model })
      }
      prompting = true
      const result = await rpc('session/prompt', { sessionId: remote, prompt: [{ type: 'text', text }] })
      if (result?.stopReason !== 'end_turn') throw new AccountError('官方 CLI 没有正常完成文本回复')
      return result.usage
    } finally {
      signal.removeEventListener('abort', abort)
      prompting = false
      if (child) {
        if (remote && !failure && supportsClose) {
          try { send({ id: ++serial, method: 'session/close', params: { sessionId: remote } }) } catch {}
        }
        if (child.stdin && !child.stdin.destroyed) {
          try { child.stdin.end() } catch { /* ignore */ }
        }
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise(resolve => {
            const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 350)
            const limit = setTimeout(done, 2000)
            function done () { clearTimeout(timer); clearTimeout(limit); resolve() }
            child.once('exit', done)
          })
        }
      }
      await rm(cwd, { recursive: true, force: true }).catch(() => {})
    }
  }
  return { configured, status, run }
}
