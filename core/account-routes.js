// These IDs belong to the authenticated provider even when its route is disabled.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAccountAcp, detectOfficialAcpExe, installOfficialCli, uninstallOfficialCli, isValidNativeExe } from './account-acp.js'
import { AccountError, accountError, createAccountAuth } from './account-auth.js'
import { createAccountOpenApi } from './account-openapi.js'
import { withFileLock, writeJsonAtomic } from './store.js'

const labels = { qwenwork: '千问办公', trae: 'Trae', qoder: 'Qoder', doubao: '豆包工作' }
export const isAccountProvider = id => typeof id === 'string' && Object.hasOwn(labels, id)
export function accountOwner (model) {
  if (typeof model !== 'string') return ''
  return /^(qwenwork|trae|qoder|doubao)(?:\/|-account-agent$)/.exec(model.trim())?.[1] || ''
}
const isCli = id => id === 'trae' || id === 'qoder'
const validId = id => typeof id === 'string' && /^[\w@.+:-][\w@.+:/-]{0,190}$/.test(id) && !id.split('/').some(p => !p || p === '.' || p === '..')

function readJson (file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) || {} } catch { return {} }
}

function cleanModels (items) {
  const seen = new Set()
  return (Array.isArray(items) ? items : []).filter(m => {
    if (!validId(m?.id) || seen.has(m.id)) return false
    seen.add(m.id)
    return true
  }).slice(0, 200).map(m => ({
    id: m.id, name: typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 160) : m.id,
  }))
}

export function createAccountRoutes (options) {
  const { modelHome, timeoutMs = 120000, installCli = installOfficialCli, uninstallCli = uninstallOfficialCli } = options
  const auth = createAccountAuth(options)
  const cli = createAccountAcp(options)
  const api = createAccountOpenApi({ ...options, auth })
  const selectedFile = join(modelHome, 'account-models.json')
  const configFile = join(modelHome, 'config.json')
  const pending = new Map()
  const changing = new Set()
  const catalogs = new Map()
  const last = new Map()

  function sources () {
    const config = readJson(configFile)
    const selected = readJson(selectedFile)
    return Object.entries(labels).map(([id, label]) => {
      const acp = isCli(id)
      const info = acp ? cli.status(id) : auth.status(id)
      const disabled = config.disabledSources?.includes?.(id) || false
      return {
        id, label, ...info, disabled, enabled: info.configured && !disabled,
        transport: acp ? 'acp' : 'oauth', model: id + '/account-agent',
        selected: cleanModels(selected[id]), last: last.get(id) || null, quotaVerified: false,
      }
    })
  }

  function entries () {
    return sources().filter(p => p.enabled).map(p => ({
      name: p.id, label: p.label, isChannel: true, account: true,
      models: [
        { raw: '', alias: p.model, displayName: p.label + ' · 默认助手' },
        ...p.selected.map(m => ({ raw: m.id, alias: p.id + '/account/' + m.id, displayName: p.label + ' · ' + m.name })),
      ],
    }))
  }

  async function saveSelection (id, rows) {
    await withFileLock(modelHome, async () => {
      const doc = readJson(selectedFile)
      doc[id] = rows
      await writeJsonAtomic(selectedFile, doc, { keepBak: false })
    })
  }

  async function task (id, fn, signal) {
    if (changing.has(id)) throw new AccountError('账号授权正在更新，请稍后再试', 409)
    if (!sources().some(p => p.id === id && p.enabled)) throw new AccountError('对话路由未配置或已停用', 409)
    if (pending.size >= 4) throw new AccountError('同时运行的原账号请求过多', 429)
    const controller = new AbortController()
    const cancel = () => controller.abort()
    const timer = setTimeout(cancel, timeoutMs)
    const operation = (async () => {
      try {
        if (signal?.aborted) cancel()
        signal?.addEventListener('abort', cancel, { once: true })
        controller.signal.throwIfAborted()
        const result = await fn(controller.signal)
        controller.signal.throwIfAborted()
        return result
      } catch (e) { throw accountError(e, controller.signal) }
      finally {
        signal?.removeEventListener('abort', cancel)
        clearTimeout(timer)
      }
    })()
    pending.set(controller, { id, operation })
    try { return await operation } finally { pending.delete(controller) }
  }

  async function run (id, model, text, { signal, onText } = {}) {
    if (!entries().some(p => p.name === id && p.models.some(m => m.raw === model))) throw new AccountError('该账号模型未启用', 404)
    const start = Date.now()
    let answer = ''
    function emit (part) {
      if (typeof part !== 'string' || answer.length + part.length > 512 * 1024) throw new AccountError('上游文本无效或过长')
      answer += part
      if (part) onText?.(part)
    }
    try {
      const usage = await task(id, async signal => {
        const input = { id, signal, model, text, emit }
        return isCli(id) ? cli.run(input) : api[id](input)
      }, signal)
      if (!answer.trim()) throw new AccountError('上游已结束，但没有返回有效文本')
      const stats = { ok: true, model, at: Date.now(), ms: Date.now() - start, inferenceVerified: true, quotaVerified: false }
      if (Number.isSafeInteger(usage?.inputTokens) && Number.isSafeInteger(usage?.outputTokens)) {
        stats.tokens = { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens, total_tokens: usage.inputTokens + usage.outputTokens }
      }
      last.set(id, stats)
      const statsFile = join(modelHome, 'stats.json')
      void withFileLock(modelHome, async () => {
        const doc = readJson(statsFile)
        const recs = Array.isArray(doc.recs) ? doc.recs : []
        recs.push({
          t: stats.at,
          k: 'account',
          p: id,
          m: model ? `${id}/account/${model}` : `${id}/account-agent`,
          l: stats.ms,
          i: stats.tokens?.prompt_tokens || 0,
          o: stats.tokens?.completion_tokens || 0,
          c: 0,
          f: false,
        })
        if (recs.length > 8000) recs.splice(0, recs.length - 8000)
        await writeJsonAtomic(statsFile, { ...doc, recs }, { keepBak: false })
      }).catch(() => {})
      return { ...stats, answer }
    } catch (error) {
      const e = accountError(error, signal)
      last.set(id, { ok: false, model, at: Date.now(), ms: Date.now() - start, inferenceVerified: false, quotaVerified: false, message: e.message })
      throw e
    }
  }

  async function action (id, action, body) {
    if (!isAccountProvider(id)) throw new AccountError('未知账号渠道', 404)
    if (changing.has(id)) throw new AccountError('账号授权正在更新，请稍后再试', 409)
    if (action === 'models') {
      const items = await task(id, signal => isCli(id) ? cli.run({ id, signal }) : api.models(id, signal))
      const models = cleanModels(items)
      catalogs.set(id, models)
      return { models }
    }
    if (action === 'select') {
      const chosen = body.models
      const catalog = catalogs.get(id)
      if (!Array.isArray(chosen) || chosen.length > 200 || !chosen.every(m => catalog?.some(row => row.id === m))) {
        throw new AccountError('请先刷新官方目录并从中选择模型', 400)
      }
      await saveSelection(id, (catalog || []).filter(m => chosen.includes(m.id)))
    } else if (isCli(id) && action === 'acp-detect') {
      return { ok: true, ...detectOfficialAcpExe(id) }
    } else if (id === 'trae' && action === 'acp-install') {
      changing.add(id)
      try {
        const res = await installCli(id, { env: options.env })
        return { ok: true, ...res }
      } finally { changing.delete(id) }
    } else if (id === 'trae' && action === 'acp-uninstall') {
      changing.add(id)
      try {
        await stop(id)
        const res = await uninstallCli(id, { env: options.env })
        await withFileLock(modelHome, async () => {
          const doc = readJson(configFile)
          const prev = doc.accountAcp && typeof doc.accountAcp === 'object' ? { ...doc.accountAcp } : {}
          delete prev[id + 'Exe']
          if (!prev.traeExe && !prev.qoderExe) prev.enabled = false
          doc.accountAcp = prev
          await writeJsonAtomic(configFile, doc, { keepBak: false })
        })
        last.delete(id)
        catalogs.delete(id)
        return { ok: true, ...res }
      } finally { changing.delete(id) }
    } else if (isCli(id) && action === 'acp-config') {
      changing.add(id)
      try {
        if (body?.clear === true) {
          await withFileLock(modelHome, async () => {
            const doc = readJson(configFile)
            const prev = doc.accountAcp && typeof doc.accountAcp === 'object' ? { ...doc.accountAcp } : {}
            delete prev[id + 'Exe']
            if (!prev.traeExe && !prev.qoderExe) prev.enabled = false
            doc.accountAcp = prev
            await writeJsonAtomic(configFile, doc, { keepBak: false })
          })
          await stop(id)
          last.delete(id)
          catalogs.delete(id)
          return { ok: true, cleared: true }
        }
        const exePath = String(body?.exePath || '').trim()
        if (!isValidNativeExe(exePath)) {
          throw new AccountError('请填写本机已安装的官方原生 CLI 绝对路径（Windows 仅支持 .exe，不支持 .cmd/.bat/.ps1）', 400)
        }
        await withFileLock(modelHome, async () => {
          const doc = readJson(configFile)
          const prev = doc.accountAcp && typeof doc.accountAcp === 'object' ? { ...doc.accountAcp } : {}
          prev.enabled = body?.enabled !== false
          prev[id + 'Exe'] = exePath
          doc.accountAcp = prev
          await writeJsonAtomic(configFile, doc, { keepBak: false })
        })
        await stop(id)
        catalogs.delete(id)
        return { ok: true, exePath }
      } finally { changing.delete(id) }
    } else if (!isCli(id) && action === 'authorize') {
      changing.add(id)
      try {
        if (body?.loopback === true) {
          return await auth.authorizeLoopback(id, body, {
            onComplete: async () => {
              await stop(id, { keepLoopback: true })
              last.delete(id)
              catalogs.delete(id)
              await saveSelection(id, [])
            },
          })
        }
        return auth.authorize(id, body)
      } finally { changing.delete(id) }
    } else if (!isCli(id) && action === 'cancel') {
      changing.add(id)
      try {
        return { ok: true, ...(await auth.cancelLoopback(id)) }
      } finally { changing.delete(id) }
    } else if (!isCli(id) && ['callback', 'disconnect'].includes(action)) {
      changing.add(id)
      try {
        await auth[action](id, body)
        await stop(id)
        last.delete(id)
        catalogs.delete(id)
        await saveSelection(id, [])
      } finally { changing.delete(id) }
    } else throw new AccountError('不支持的账号操作', 400)
    return { ok: true }
  }

  async function stop (id, opts = {}) {
    if (opts?.keepLoopback !== true) {
      for (const k of (id ? [id] : ['qwenwork', 'doubao'])) {
        if (!isCli(k)) await auth.cancelLoopback(k).catch(() => {})
      }
    }
    const waits = []
    for (const [ctrl, task] of pending) {
      if (id && task.id !== id) continue
      ctrl.abort()
      waits.push(task.operation)
    }
    await Promise.allSettled(waits)
  }
  return { entries, sources, run, action, stop }
}
