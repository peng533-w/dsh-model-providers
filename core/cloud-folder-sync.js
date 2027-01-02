// core/cloud-folder-sync.js — 跨设备加密云盘目录同步（OneDrive / iCloud / Dropbox / Syncthing）
//
// 安全设计：
//   · 复用 config-backup.js 的 AES-256-GCM + scrypt 加密封包引擎，绝不向磁盘写入同步口令；
//   · 严格校验 folderPath 与 syncFileName（拒绝 NUL、路径穿越与非目录路径）；
//   · 写入采用 tmp + rename 原子替换（POSIX 0600），拉取前校验 SHA-256 完整性并强制保留本机 gatewayKey。
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { readFile, writeFile, rename, chmod, unlink, stat } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { exportConfigBundle, importConfigBundle } from './config-backup.js'
import { readJsonSafe, writeJsonAtomic } from './store.js'

const STATE_FILE = 'cloud-sync.json'
const SYNC_FORMAT = 'dmp-cloud-sync-v1'
const DEFAULT_SYNC_FILE = 'dsh-model-providers-sync.enc.json'
const SYNC_FILE_RE = /^[A-Za-z0-9._-]{1,64}\.json$/
const MAX_SYNC_FILE_BYTES = Math.floor(2.5 * 1024 * 1024)

function safeDeviceId (raw) {
  const s = String(raw || '').trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 48)
  return s || `${String(hostname() || 'dev').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 24)}-${randomBytes(3).toString('hex')}`
}

export function normalizeCloudSyncConfig (raw, existingDeviceId = '') {
  const s = raw && typeof raw === 'object' ? raw : {}
  const folderPath = typeof s.folderPath === 'string' ? s.folderPath.trim() : ''
  const syncFileName = typeof s.syncFileName === 'string' && SYNC_FILE_RE.test(s.syncFileName.trim())
    ? s.syncFileName.trim()
    : DEFAULT_SYNC_FILE
  return {
    enabled: s.enabled === true,
    folderPath,
    mode: s.mode === 'settings_only' ? 'settings_only' : 'encrypted_full',
    autoPushOnSave: s.autoPushOnSave === true,
    syncFileName,
    deviceId: safeDeviceId(s.deviceId || existingDeviceId),
  }
}

function resolveSafeSyncPath (folderPath, syncFileName) {
  const fp = String(folderPath || '').trim()
  if (!fp || fp.includes('\0')) throw new Error('请先配置有效的本地同步目录路径')
  const fn = String(syncFileName || DEFAULT_SYNC_FILE).trim()
  if (!SYNC_FILE_RE.test(fn) || fn.includes('..') || fn.includes('/') || fn.includes('\\')) {
    throw new Error('同步文件名不合法（仅允许字母、数字、点、短横线且以 .json 结尾）')
  }
  const absDir = resolve(fp)
  if (!isAbsolute(absDir) || !existsSync(absDir)) {
    throw new Error(`同步目录不存在：${absDir}`)
  }
  const st = lstatSync(absDir)
  if (!st.isDirectory()) {
    throw new Error(`同步路径不是目录：${absDir}`)
  }
  const target = resolve(join(absDir, fn))
  const prefix = absDir.endsWith(sep) ? absDir : absDir + sep
  if (!target.startsWith(prefix) || dirname(target) !== absDir) {
    throw new Error('检测到非法路径穿越，已拒绝访问')
  }
  return target
}

function sha256Hex (str) {
  return createHash('sha256').update(str, 'utf8').digest('hex')
}

function inspectRemoteEnvelope (filePath) {
  try {
    if (!existsSync(filePath)) return null
    const st = lstatSync(filePath)
    if (!st.isFile() || st.size > MAX_SYNC_FILE_BYTES) return null
    const doc = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!doc || doc.syncFormat !== SYNC_FORMAT) return null
    return {
      revision: Number(doc.revision) || 0,
      deviceId: String(doc.deviceId || ''),
      updatedAt: String(doc.updatedAt || ''),
      mode: String(doc.mode || ''),
      bundleSha256: String(doc.bundleSha256 || ''),
      sizeBytes: st.size,
    }
  } catch {
    return null
  }
}

export function createCloudFolderSync ({ modelHome = '' } = {}) {
  const statePath = modelHome ? join(modelHome, STATE_FILE) : ''
  let state = {
    config: normalizeCloudSyncConfig({}),
    lastSyncedRevision: 0,
    lastPushAt: '',
    lastPullAt: '',
    lastHash: '',
  }
  let loaded = false
  let loadPromise = null

  async function ensureLoaded () {
    if (loaded || !statePath) return state
    if (!loadPromise) {
      loadPromise = (async () => {
        try {
          const doc = await readJsonSafe(statePath, null)
          if (doc && typeof doc === 'object') {
            state = {
              config: normalizeCloudSyncConfig(doc.config || {}, doc.config?.deviceId || doc.deviceId || ''),
              lastSyncedRevision: Math.max(0, Number(doc.lastSyncedRevision) || 0),
              lastPushAt: String(doc.lastPushAt || ''),
              lastPullAt: String(doc.lastPullAt || ''),
              lastHash: String(doc.lastHash || ''),
            }
          }
          loaded = true
        } catch { /* retry next call */ } finally {
          loadPromise = null
        }
        return state
      })()
    }
    return loadPromise
  }

  async function saveState () {
    if (!statePath) return
    await writeJsonAtomic(statePath, state)
  }

  async function updateConfig (patch = {}) {
    await ensureLoaded()
    const nextCfg = normalizeCloudSyncConfig({ ...state.config, ...(patch && typeof patch === 'object' ? patch : {}) }, state.config.deviceId)
    // Explicitly validate filename even if caller passed a bad one
    if (patch?.syncFileName !== undefined) {
      const fn = String(patch.syncFileName || '').trim()
      if (!SYNC_FILE_RE.test(fn) || fn.includes('..')) {
        throw new Error('同步文件名不合法（仅允许字母、数字、点、短横线且以 .json 结尾）')
      }
      nextCfg.syncFileName = fn
    }
    if (nextCfg.folderPath && nextCfg.folderPath.includes('\0')) {
      throw new Error('同步目录路径不能包含空字符')
    }
    state.config = nextCfg
    await saveState()
    return state.config
  }

  async function getStatus () {
    await ensureLoaded()
    let remote = null
    let pathError = ''
    if (state.config.folderPath) {
      try {
        const target = resolveSafeSyncPath(state.config.folderPath, state.config.syncFileName)
        remote = inspectRemoteEnvelope(target)
      } catch (e) {
        pathError = String(e?.message || e)
      }
    }
    const remoteRev = remote?.revision || 0
    return {
      ok: true,
      config: state.config,
      lastSyncedRevision: state.lastSyncedRevision,
      lastPushAt: state.lastPushAt,
      lastPullAt: state.lastPullAt,
      lastHash: state.lastHash,
      remote,
      remoteNewer: Boolean(remote && remoteRev > state.lastSyncedRevision),
      ...(pathError ? { pathError } : {}),
    }
  }

  async function push ({ passphrase = '', mode = '' } = {}) {
    await ensureLoaded()
    const target = resolveSafeSyncPath(state.config.folderPath, state.config.syncFileName)
    const effMode = (mode === 'settings_only' || mode === 'encrypted_full') ? mode : state.config.mode
    const bundle = await exportConfigBundle({ modelHome, mode: effMode, passphrase })
    const bundleJson = JSON.stringify(bundle)
    const bundleSha256 = sha256Hex(bundleJson)
    const existingRemote = inspectRemoteEnvelope(target)
    const nextRev = Math.max(state.lastSyncedRevision, existingRemote?.revision || 0) + 1
    const updatedAt = new Date().toISOString()
    const envelope = {
      syncFormat: SYNC_FORMAT,
      deviceId: state.config.deviceId,
      revision: nextRev,
      updatedAt,
      mode: effMode,
      bundleSha256,
      bundle,
    }
    const text = JSON.stringify(envelope, null, 2) + '\n'
    const tmp = `${target}.dmp-tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
    try {
      await writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 })
      await rename(tmp, target)
      await chmod(target, 0o600).catch(() => {})
    } catch (err) {
      await unlink(tmp).catch(() => {})
      throw err
    }
    state.lastSyncedRevision = nextRev
    state.lastPushAt = updatedAt
    state.lastHash = bundleSha256
    await saveState()
    return { ok: true, path: target, revision: nextRev, updatedAt, mode: effMode, bundleSha256, summary: bundle.summary }
  }

  async function pull ({ passphrase = '', dryRun = false } = {}) {
    await ensureLoaded()
    const target = resolveSafeSyncPath(state.config.folderPath, state.config.syncFileName)
    if (!existsSync(target)) {
      throw new Error(`同步目录中未找到同步文件：${state.config.syncFileName}`)
    }
    const st = await stat(target)
    if (!st.isFile()) throw new Error('同步目标不是普通文件')
    if (st.size > MAX_SYNC_FILE_BYTES) throw new Error('同步文件超出 2.5MB 安全上限')
    const rawText = await readFile(target, 'utf8')
    let env
    try {
      env = JSON.parse(rawText)
    } catch {
      throw new Error('同步文件 JSON 已损坏')
    }
    if (!env || env.syncFormat !== SYNC_FORMAT || !env.bundle || typeof env.bundle !== 'object') {
      throw new Error('不支持的同步文件格式')
    }
    const actualHash = sha256Hex(JSON.stringify(env.bundle))
    if (env.bundleSha256 && actualHash !== env.bundleSha256) {
      throw new Error('同步文件 SHA-256 校验失败（文件可能已被篡改或未同步完成）')
    }
    const res = await importConfigBundle({ modelHome, bundle: env.bundle, passphrase, dryRun: dryRun === true })
    if (!dryRun) {
      state.lastSyncedRevision = Math.max(state.lastSyncedRevision, Number(env.revision) || 0)
      state.lastPullAt = new Date().toISOString()
      state.lastHash = actualHash
      await saveState()
    }
    return {
      ...res,
      revision: Number(env.revision) || 0,
      fromDeviceId: String(env.deviceId || ''),
      updatedAt: String(env.updatedAt || ''),
      bundleSha256: actualHash,
    }
  }

  return {
    ensureLoaded,
    getStatus,
    updateConfig,
    push,
    pull,
    getConfig: () => state.config,
  }
}
