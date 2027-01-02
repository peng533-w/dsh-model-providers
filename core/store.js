// store.js — 本地数据读写、跨进程文件锁（.lock 普通文件，内含 PID）与原子落盘
import { open, readFile, rename, writeFile, unlink, copyFile, stat, chmod, mkdir } from 'node:fs/promises'
import { constants, readFileSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'

const queueMap = new Map()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e && (e.code === 'EPERM' || e.code === 'EACCES')
  }
}

export async function withFileLock(home, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? 8000
  const lockPath = join(home, '.lock')
  // 全新安装时数据目录可能还不存在：先建目录，否则 open(lock,'wx') 会 ENOENT
  await mkdir(home, { recursive: true }).catch(() => {})
  const prev = queueMap.get(lockPath) || Promise.resolve()
  const run = prev.catch(() => {}).then(async () => {
    const deadline = Date.now() + timeoutMs
    let handle = null
    while (true) {
      try {
        handle = await open(lockPath, 'wx', 0o600)
        await handle.writeFile(String(process.pid), 'utf8')
        break
      } catch (err) {
        if (err && err.code !== 'EEXIST') throw err
        try {
          const st1 = await stat(lockPath).catch(() => null)
          if (!st1) continue
          const txt = await readFile(lockPath, 'utf8').catch(() => null)
          if (txt === null) continue
          const ownerPid = Number(String(txt).trim())
          let stale = false
          if (ownerPid && ownerPid !== process.pid) {
            stale = !pidAlive(ownerPid)
          } else if (!Number.isInteger(ownerPid) || ownerPid <= 0) {
            stale = Date.now() - st1.mtimeMs > 30000
          }
          if (stale) {
            // 仅当锁文件内容与 inode/mtime 均未变时才清理陈旧锁，避免误删刚被新持有者创建的锁
            const st2 = await stat(lockPath).catch(() => null)
            const again = st2 ? await readFile(lockPath, 'utf8').catch(() => null) : null
            if (st2 && st2.ino === st1.ino && st2.mtimeMs === st1.mtimeMs && again !== null && again === txt) {
              await unlink(lockPath).catch(() => {})
              continue
            }
          }
        } catch {
          continue
        }
        if (Date.now() > deadline) {
          const e = new Error('另一个进程正在更新模型配置，请稍后重试')
          e.code = 'locked'
          throw e
        }
        await sleep(25 + Math.floor(Math.random() * 30))
      }
    }
    try {
      return await fn()
    } finally {
      if (handle) {
        try { await handle.close() } catch { /* ignore */ }
      }
      // 只有锁文件里写的仍是本进程 PID 时才释放，避免误删他人锁
      const heldByMe = await readFile(lockPath, 'utf8').then((t) => t.trim() === String(process.pid)).catch(() => false)
      if (heldByMe) await unlink(lockPath).catch(() => {})
    }
  })
  queueMap.set(lockPath, run)
  try {
    return await run
  } finally {
    if (queueMap.get(lockPath) === run) queueMap.delete(lockPath)
  }
}

const JSON_CACHE_MAX = 64
const jsonCache = new Map() // resolvedPath -> { mtimeMs, size, ino, cachedAt, data }
const writeListeners = new Set()

function notifyStoreWrite(filePath) {
  for (const fn of writeListeners) {
    try { fn(filePath) } catch { /* ignore listener errors */ }
  }
}

export function onStoreWrite(fn) {
  if (typeof fn !== 'function') return () => {}
  writeListeners.add(fn)
  return () => { writeListeners.delete(fn) }
}

export function invalidateJsonCache(filePath) {
  if (!filePath) return
  jsonCache.delete(filePath)
  notifyStoreWrite(filePath)
}

export function clearJsonCache() {
  jsonCache.clear()
  notifyStoreWrite('')
}

function cloneJsonValue(val) {
  return val && typeof val === 'object' ? structuredClone(val) : val
}

function storeJsonCacheEntry(filePath, st, data) {
  if (jsonCache.has(filePath)) jsonCache.delete(filePath)
  while (jsonCache.size >= JSON_CACHE_MAX) {
    const oldest = jsonCache.keys().next().value
    if (oldest !== undefined) jsonCache.delete(oldest)
    else break
  }
  jsonCache.set(filePath, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    ino: st.ino,
    cachedAt: Date.now(),
    data,
  })
}

export function readJsonSyncCached(filePath, fallback = null) {
  try {
    const st = statSync(filePath)
    const hit = jsonCache.get(filePath)
    if (
      hit &&
      hit.mtimeMs === st.mtimeMs &&
      hit.size === st.size &&
      hit.ino === st.ino &&
      (hit.cachedAt - st.mtimeMs) > 100
    ) {
      jsonCache.delete(filePath)
      jsonCache.set(filePath, hit)
      return cloneJsonValue(hit.data)
    }
    const raw = readFileSync(filePath, 'utf8')
    const data = JSON.parse(raw)
    storeJsonCacheEntry(filePath, st, data)
    return cloneJsonValue(data)
  } catch {
    jsonCache.delete(filePath)
    return cloneJsonValue(fallback)
  }
}

export async function readJsonSafe(filePath, fallback) {
  try {
    const st = await stat(filePath)
    const hit = jsonCache.get(filePath)
    if (
      hit &&
      hit.mtimeMs === st.mtimeMs &&
      hit.size === st.size &&
      hit.ino === st.ino &&
      (hit.cachedAt - st.mtimeMs) > 100
    ) {
      jsonCache.delete(filePath)
      jsonCache.set(filePath, hit)
      return cloneJsonValue(hit.data)
    }
    const raw = await readFile(filePath, 'utf8')
    const data = JSON.parse(raw)
    storeJsonCacheEntry(filePath, st, data)
    return cloneJsonValue(data)
  } catch {
    jsonCache.delete(filePath)
    return cloneJsonValue(fallback)
  }
}

/** 原子写入单个文件：写同目录 .tmp → fsync → 备份原文件到 .bak → rename */
export async function writeFileAtomic(filePath, content, options = {}) {
  const keepBak = options.keepBak !== false
  const suffix = `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const tmpPath = filePath + suffix
  await mkdir(dirname(filePath), { recursive: true }).catch(() => {})
  let prevText = null
  if (keepBak) {
    try {
      prevText = await readFile(filePath, 'utf8')
    } catch {
      prevText = null
    }
  }
  try {
    const fh = await open(tmpPath, 'wx', 0o600)
    try {
      await fh.writeFile(content, 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    if (keepBak && prevText !== null) {
      await writeFile(filePath + '.bak', prevText, { encoding: 'utf8', mode: 0o600 }).catch(() => {})
    }
    await rename(tmpPath, filePath)
    invalidateJsonCache(filePath)
    // 收紧最终文件权限：凭据、OAuth 会话、签到缓存等一律仅属主可读写
    await chmod(filePath, 0o600).catch(() => {})
    if (keepBak && prevText !== null) await chmod(filePath + '.bak', 0o600).catch(() => {})
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

export async function writeJsonAtomic(filePath, data, options = {}) {
  const text = JSON.stringify(data, null, options.indent ?? 2) + '\n'
  return writeFileAtomic(filePath, text, options)
}

/**
 * 多文件事务：先写所有 .tmp 文件，再统一 rename；任何一步失败时把已替换文件回滚为原内容。
 * 调用方应包在 withFileLock 内，保证读-改-写整体原子。
 */
export async function writeBatchAtomic(home, entries, options = {}) {
  const prepared = entries.map(([filePath, content]) => ({
    filePath,
    content: typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n',
    tmpPath: filePath + `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
    existed: false,
    previous: null,
    replaced: false,
  }))
  try {
    for (const item of prepared) {
      await mkdir(dirname(item.filePath), { recursive: true }).catch(() => {})
      try {
        item.previous = await readFile(item.filePath, 'utf8')
        item.existed = true
      } catch {
        item.existed = false
      }
      const fh = await open(item.tmpPath, 'wx', 0o600)
      try {
        await fh.writeFile(item.content, 'utf8')
        await fh.sync()
      } finally {
        await fh.close()
      }
    }
    if (options.keepBak !== false) {
      for (const item of prepared) {
        if (item.existed) await writeFile(item.filePath + '.bak', item.previous, { encoding: 'utf8', mode: 0o600 }).catch(() => {})
      }
    }
    for (const item of prepared) {
      await rename(item.tmpPath, item.filePath)
      invalidateJsonCache(item.filePath)
      await chmod(item.filePath, 0o600).catch(() => {})
      if (options.keepBak !== false && item.existed) await chmod(item.filePath + '.bak', 0o600).catch(() => {})
      item.replaced = true
    }
  } catch (err) {
    for (const item of prepared.slice().reverse()) {
      if (item.replaced) {
        try {
          if (item.existed) {
            await writeFile(item.filePath, item.previous, { encoding: 'utf8', mode: 0o600 })
            await chmod(item.filePath, 0o600).catch(() => {})
          } else {
            await unlink(item.filePath).catch(() => {})
          }
          invalidateJsonCache(item.filePath)
        } catch { /* best effort */ }
      }
      await unlink(item.tmpPath).catch(() => {})
    }
    throw err
  }
}
