// core/config-backup.js — 配置导出 / AES-256-GCM 密码加密全量备份与原子恢复
//
// 两种模式：
//   · settings_only  — 仅导出非敏感设置（config / apikeyModels / checkin 调度），递归清洗零密钥残留；
//   · encrypted_full — 要求 >=8 位口令，使用 scrypt (N=16384,r=8,p=1) + AES-256-GCM 加密含凭据全量包；
//                      恢复时强制保留本机原有 secrets.gatewayKey，拒绝超限体积与原型链污染键。
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { join } from 'node:path'
import { readJsonSafe, withFileLock, writeBatchAtomic } from './store.js'

export const BACKUP_FORMAT = 'dmp-backup-v1'
export const MAX_BACKUP_BYTES = 2 * 1024 * 1024

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SECRET_KEY_RE = /^(?:key|apikey|api_key|token|accesstoken|access_token|refreshtoken|refresh_token|secret|secret_access_key|security_token|cookie|pat|password|oauthToken|gatewayKey|license)$/i

function backupError (code, message) {
  const e = new Error(message)
  e.code = code
  return e
}

function assertNoPrototypePollution (obj, depth = 0) {
  if (depth > 32) throw backupError('invalid_backup', '备份结构嵌套过深')
  if (!obj || typeof obj !== 'object') return
  if (Array.isArray(obj)) {
    for (const item of obj) assertNoPrototypePollution(item, depth + 1)
    return
  }
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k)) throw backupError('unsafe_backup', `检测到非法字段名：${k}`)
    assertNoPrototypePollution(obj[k], depth + 1)
  }
}

function stripSecretsDeep (val, depth = 0) {
  if (depth > 20 || val === null || typeof val !== 'object') return val
  if (Array.isArray(val)) return val.map((x) => stripSecretsDeep(x, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_KEYS.has(k)) continue
    if (SECRET_KEY_RE.test(k)) continue
    out[k] = stripSecretsDeep(v, depth + 1)
  }
  return out
}

function cloneCheckinSchedule (ck) {
  if (!ck || typeof ck !== 'object') return { auto: true, providers: {} }
  return {
    auto: ck.auto !== false,
    providers: (ck.providers && typeof ck.providers === 'object') ? structuredClone(ck.providers) : {},
  }
}

function summarizePayload (data, mode) {
  const apikeyModelsCount = data?.apikeyModels && typeof data.apikeyModels === 'object' ? Object.keys(data.apikeyModels).length : 0
  const apiKeyCount = data?.secrets?.apikeys && typeof data.secrets.apikeys === 'object' ? Object.keys(data.secrets.apikeys).length : 0
  const modules = []
  if (data?.config && typeof data.config === 'object') modules.push('config')
  if (data?.apikeyModels && typeof data.apikeyModels === 'object') modules.push('apikeyModels')
  if (data?.checkin && typeof data.checkin === 'object') modules.push('checkin')
  if (data?.secrets && typeof data.secrets === 'object') modules.push('secrets')
  if (data?.authMethods && typeof data.authMethods === 'object') modules.push('authMethods')
  if (data?.channelAuthMethods && typeof data.channelAuthMethods === 'object') modules.push('channelAuthMethods')
  return {
    modules,
    apikeyModelsCount,
    apiKeyCount,
    includesSecrets: mode === 'encrypted_full',
  }
}

export async function exportConfigBundle ({ modelHome, mode = 'settings_only', passphrase = '' } = {}) {
  const effMode = mode === 'encrypted_full' ? 'encrypted_full' : 'settings_only'
  const fp = (f) => join(modelHome, f)
  const [config, apikeyModels, checkin] = await Promise.all([
    readJsonSafe(fp('config.json'), {}),
    readJsonSafe(fp('apikey-models.json'), {}),
    readJsonSafe(fp('checkin.json'), {}),
  ])
  const createdAt = new Date().toISOString()

  if (effMode === 'settings_only') {
    const data = {
      config: stripSecretsDeep(config || {}),
      apikeyModels: stripSecretsDeep(apikeyModels || {}),
      checkin: stripSecretsDeep(cloneCheckinSchedule(checkin)),
    }
    return {
      format: BACKUP_FORMAT,
      mode: 'settings_only',
      createdAt,
      data,
      summary: summarizePayload(data, effMode),
    }
  }

  const pw = typeof passphrase === 'string' ? passphrase : ''
  if (pw.length < 8) {
    throw backupError('weak_passphrase', '加密全量备份口令长度至少 8 位')
  }
  const [secrets, authMethods, channelAuthMethods] = await Promise.all([
    readJsonSafe(fp('secrets.json'), {}),
    readJsonSafe(fp('auth-methods.json'), {}),
    readJsonSafe(fp('channel-auth-methods.json'), {}),
  ])
  const safeSecrets = secrets && typeof secrets === 'object' ? structuredClone(secrets) : {}
  delete safeSecrets.gatewayKey
  const data = {
    config: config && typeof config === 'object' ? config : {},
    apikeyModels: apikeyModels && typeof apikeyModels === 'object' ? apikeyModels : {},
    checkin: cloneCheckinSchedule(checkin),
    secrets: safeSecrets,
    authMethods: authMethods && typeof authMethods === 'object' ? authMethods : {},
    channelAuthMethods: channelAuthMethods && typeof channelAuthMethods === 'object' ? channelAuthMethods : {},
  }
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 })
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    format: BACKUP_FORMAT,
    mode: 'encrypted_full',
    createdAt,
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ct.toString('base64'),
    summary: summarizePayload(data, effMode),
  }
}

export async function importConfigBundle ({ modelHome, bundle, passphrase = '', dryRun = false } = {}) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    throw backupError('invalid_backup', '备份数据必须是 JSON 对象')
  }
  const rawSize = Buffer.byteLength(JSON.stringify(bundle), 'utf8')
  if (rawSize > MAX_BACKUP_BYTES) {
    throw backupError('backup_too_large', '备份体积超出 2MB 上限')
  }
  assertNoPrototypePollution(bundle)
  if (bundle.format !== BACKUP_FORMAT) {
    throw backupError('invalid_format', '不支持的备份格式标识')
  }
  const mode = bundle.mode
  if (mode !== 'settings_only' && mode !== 'encrypted_full') {
    throw backupError('invalid_mode', '不支持的备份模式')
  }

  let data = null
  if (mode === 'settings_only') {
    if (!bundle.data || typeof bundle.data !== 'object' || Array.isArray(bundle.data)) {
      throw backupError('invalid_backup', '纯设置包缺少 data 对象')
    }
    data = {
      config: stripSecretsDeep(bundle.data.config || {}),
      apikeyModels: stripSecretsDeep(bundle.data.apikeyModels || {}),
      checkin: stripSecretsDeep(cloneCheckinSchedule(bundle.data.checkin)),
    }
  } else {
    const pw = typeof passphrase === 'string' ? passphrase : ''
    if (pw.length < 8) {
      throw backupError('bad_passphrase', '请提供至少 8 位解密口令')
    }
    try {
      const salt = Buffer.from(String(bundle.salt || ''), 'base64')
      const iv = Buffer.from(String(bundle.iv || ''), 'base64')
      const tag = Buffer.from(String(bundle.tag || ''), 'base64')
      const ct = Buffer.from(String(bundle.ciphertext || ''), 'base64')
      if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || !ct.length) {
        throw new Error('invalid envelope')
      }
      const key = scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 })
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
      const parsed = JSON.parse(plain)
      assertNoPrototypePollution(parsed)
      data = parsed
    } catch {
      throw backupError('bad_passphrase', '解密失败：口令不正确或备份文件已损坏')
    }
  }

  const summary = summarizePayload(data, mode)
  if (dryRun === true) {
    return { ok: true, dryRun: true, mode, summary }
  }

  const fp = (f) => join(modelHome, f)
  await withFileLock(modelHome, async () => {
    const ops = []
    if (data.config && typeof data.config === 'object') {
      ops.push([fp('config.json'), data.config])
    }
    if (data.apikeyModels && typeof data.apikeyModels === 'object') {
      ops.push([fp('apikey-models.json'), data.apikeyModels])
    }
    if (data.checkin && typeof data.checkin === 'object') {
      const existingCk = await readJsonSafe(fp('checkin.json'), {})
      const mergedCk = {
        ...(existingCk && typeof existingCk === 'object' ? existingCk : {}),
        auto: data.checkin.auto !== false,
        providers: (data.checkin.providers && typeof data.checkin.providers === 'object') ? data.checkin.providers : (existingCk?.providers || {}),
      }
      ops.push([fp('checkin.json'), mergedCk])
    }
    if (mode === 'encrypted_full') {
      if (data.secrets && typeof data.secrets === 'object') {
        const curSec = await readJsonSafe(fp('secrets.json'), {})
        const nextSec = structuredClone(data.secrets)
        // 强制保留目标机器原有的本机网关密钥
        if (curSec && typeof curSec.gatewayKey === 'string' && curSec.gatewayKey) {
          nextSec.gatewayKey = curSec.gatewayKey
        } else {
          delete nextSec.gatewayKey
        }
        ops.push([fp('secrets.json'), nextSec])
      }
      if (data.authMethods && typeof data.authMethods === 'object') {
        ops.push([fp('auth-methods.json'), data.authMethods])
      }
      if (data.channelAuthMethods && typeof data.channelAuthMethods === 'object') {
        ops.push([fp('channel-auth-methods.json'), data.channelAuthMethods])
      }
    }
    if (ops.length) await writeBatchAtomic(modelHome, ops)
  })
  return { ok: true, dryRun: false, mode, summary }
}
