// core/dpapi.js — 统一 Windows DPAPI 解密（内存 LRU/TTL 缓存 + 并发合并 + 原生 Win32 助手 + PowerShell 自动回退）与 AES-256-GCM v10 解密
import { createDecipheriv, createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_NATIVE_HELPER = join(__dirname, 'native', 'dpapi-unprotect.exe')
const MAX_B64_LEN = 1_500_000
const CACHE_TTL_MS = 30 * 60 * 1000
const CACHE_MAX_ENTRIES = 64
const B64_RE = /^[A-Za-z0-9+/=]+$/

const cache = new Map() // key -> { buf: Buffer, ts: number }
const inflight = new Map() // key -> Promise<Buffer>
let nativeUnavailable = false
const stats = {
  cacheHits: 0,
  inflightHits: 0,
  nativeCalls: 0,
  psCalls: 0,
  nativeFailures: 0,
  lastBackend: '',
}

function cacheKey(cleanB64, stripPrefix5) {
  return createHash('sha256')
    .update(stripPrefix5 ? 'p5:' : 'raw:')
    .update(cleanB64)
    .digest('hex')
}

function getCached(key) {
  const hit = cache.get(key)
  if (!hit) return null
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    cache.delete(key)
    return null
  }
  // 刷新 LRU 顺序
  cache.delete(key)
  cache.set(key, hit)
  return Buffer.from(hit.buf)
}

function setCached(key, buf) {
  if (cache.has(key)) cache.delete(key)
  while (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
    else break
  }
  cache.set(key, { buf: Buffer.from(buf), ts: Date.now() })
}

function runProcessWithStdin(exe, args, input, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(exe, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      reject(err)
      return
    }
    const outChunks = []
    const errChunks = []
    let settled = false
    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(val)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      const e = new Error(`${label} 解密超时`)
      e.code = 'TIMEOUT'
      finish(e)
    }, timeoutMs)

    child.stdout.on('data', (c) => outChunks.push(c))
    child.stderr.on('data', (c) => errChunks.push(c))
    child.on('error', (err) => finish(err))
    child.on('close', (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim()
        const e = new Error(`${label} 解密失败 (code=${code})${stderr ? ': ' + stderr.slice(0, 200) : ''}`)
        e.code = 'EXIT_ERROR'
        e.exitCode = code
        finish(e)
        return
      }
      const stdout = Buffer.concat(outChunks).toString('utf8').replace(/\s+/g, '')
      if (!stdout || !B64_RE.test(stdout)) {
        const e = new Error(`${label} 返回无效 Base64`)
        e.code = 'INVALID_OUTPUT'
        finish(e)
        return
      }
      finish(null, Buffer.from(stdout, 'base64'))
    })
    try {
      child.stdin.on('error', () => { /* ignore EPIPE if child exits early */ })
      child.stdin.end(input, 'utf8')
    } catch (err) {
      finish(err)
    }
  })
}

async function runNativeDpapi(cleanB64, { stripPrefix5, timeoutMs, helperPath }) {
  const args = stripPrefix5 ? ['--strip-prefix-5'] : []
  const buf = await runProcessWithStdin(helperPath, args, cleanB64, timeoutMs, 'DPAPI 原生助手')
  stats.nativeCalls += 1
  stats.lastBackend = 'native'
  return buf
}

async function runPowerShellDpapi(cleanB64, { stripPrefix5, timeoutMs }) {
  // 通过 stdin 传递密文 Base64，绝不拼进命令行参数或环境变量
  const script =
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    '$b64=[Console]::In.ReadToEnd().Trim(); ' +
    '$raw=[Convert]::FromBase64String($b64); ' +
    (stripPrefix5
      ? "if($raw.Length -le 5){throw 'blob too short'}; $raw=$raw[5..($raw.Length-1)]; "
      : '') +
    '$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($raw,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
    '[Convert]::ToBase64String($plain)'
  const buf = await runProcessWithStdin(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    cleanB64,
    timeoutMs,
    'DPAPI PowerShell',
  )
  stats.psCalls += 1
  stats.lastBackend = 'powershell'
  return buf
}

export async function dpapiUnprotect(b64, options = {}) {
  if (process.platform !== 'win32') {
    const e = new Error('DPAPI 仅支持 Windows')
    e.code = 'windows_only'
    throw e
  }
  const clean = String(b64 || '').replace(/\s+/g, '')
  if (!clean || clean.length > MAX_B64_LEN || !B64_RE.test(clean)) {
    const e = new Error('invalid encrypted key format')
    e.code = 'invalid_input'
    throw e
  }
  const stripPrefix5 = options.stripPrefix5 === true
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : 10000
  const backend = options.backend || 'auto'
  const customHelper = options.nativeHelperPath
  const helperPath = customHelper !== undefined ? String(customHelper || '') : DEFAULT_NATIVE_HELPER
  const useCache = backend === 'auto'

  const key = cacheKey(clean, stripPrefix5)
  if (useCache) {
    const hit = getCached(key)
    if (hit) {
      stats.cacheHits += 1
      return hit
    }
    const pending = inflight.get(key)
    if (pending) {
      stats.inflightHits += 1
      return Buffer.from(await pending)
    }
  }

  const work = (async () => {
    const tryNative = backend !== 'powershell' && helperPath && (customHelper !== undefined || !nativeUnavailable)
    if (tryNative) {
      const helperExists = existsSync(helperPath)
      if (helperExists) {
        try {
          return await runNativeDpapi(clean, { stripPrefix5, timeoutMs, helperPath })
        } catch (err) {
          stats.nativeFailures += 1
          if (backend === 'native') throw err
          if (customHelper === undefined && (err?.code === 'ENOENT' || err?.code === 'EACCES' || err?.code === 'EPERM')) {
            nativeUnavailable = true
          }
          // 自动降级到 PowerShell，确保兼容性与可用性
        }
      } else if (backend === 'native') {
        const e = new Error(`DPAPI 原生助手不存在: ${helperPath}`)
        e.code = 'ENOENT'
        throw e
      }
    }
    return runPowerShellDpapi(clean, { stripPrefix5, timeoutMs })
  })()

  if (!useCache) return work

  inflight.set(key, work)
  try {
    const out = await work
    setCached(key, out)
    return Buffer.from(out)
  } finally {
    inflight.delete(key)
  }
}

export function aesGcmOpenV10(blob, key) {
  if (!Buffer.isBuffer(blob) || blob.length < 31 || blob.subarray(0, 3).toString() !== 'v10') {
    throw new Error('not v10')
  }
  const nonce = blob.subarray(3, 15)
  const tag = blob.subarray(blob.length - 16)
  const data = blob.subarray(15, blob.length - 16)
  const opener = createDecipheriv('aes-256-gcm', key, nonce)
  opener.setAuthTag(tag)
  return Buffer.concat([opener.update(data), opener.final()])
}

export function clearDpapiCache() {
  cache.clear()
  inflight.clear()
}

export function dpapiStats() {
  return { ...stats, cacheSize: cache.size, nativeUnavailable }
}

export function resetNativeProbe() {
  nativeUnavailable = false
}
