// core/channel-batch.js — 渠道状态批量加载器（30s 内存缓存 + 5m SWR 后台刷新）
//
// 用于将「提供商」页签首屏的 9+ 次并发 POST /channel/load 合并为 1 次 POST /channels/load-batch。

export const DEFAULT_BATCH_CHANNEL_IDS = Object.freeze([
  'trae', 'codearts', 'qoder', 'officeace', 'workbuddy',
  'meoo', 'qwenwork', 'doubao', 'lobsterai', 'xiaohuanxiong',
])

const KNOWN_SET = new Set(DEFAULT_BATCH_CHANNEL_IDS)

function withTimeout (promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms)
    t.unref?.()
    promise.then(
      (v) => { clearTimeout(t); resolve(v) },
      (e) => { clearTimeout(t); reject(e) },
    )
  })
}

export function createChannelBatchLoader ({
  getChannelAccess,
  onLoaded,
  ttlMs = 30_000,
  staleMaxMs = 300_000,
  perChannelTimeoutMs = 8000,
} = {}) {
  const cache = new Map() // cid -> { data, ts }
  let bgInflight = null

  async function fetchOne (cid) {
    try {
      const acc = getChannelAccess?.()
      if (!acc || typeof acc.load !== 'function') return { __error: 'channel_access_unavailable' }
      const data = await withTimeout(Promise.resolve(acc.load(cid)), perChannelTimeoutMs)
      try { onLoaded?.(cid, data) } catch { /* ignore */ }
      cache.set(cid, { data, ts: Date.now() })
      return data
    } catch (e) {
      return { __error: String(e?.message || e || 'load_failed') }
    }
  }

  async function fetchIds (ids) {
    const results = {}
    await Promise.all(ids.map(async (cid) => {
      results[cid] = await fetchOne(cid)
    }))
    return results
  }

  function scheduleBgRefresh (ids) {
    if (bgInflight) return
    bgInflight = fetchIds(ids).catch(() => {}).finally(() => { bgInflight = null })
  }

  async function loadBatch ({ ids, force = false } = {}) {
    const wantRaw = Array.isArray(ids) && ids.length ? ids : DEFAULT_BATCH_CHANNEL_IDS
    const want = [...new Set(wantRaw.map((x) => String(x || '').trim().toLowerCase()).filter((x) => KNOWN_SET.has(x)))]
    if (!want.length) return { results: {}, fromCache: false, stale: false, cachedAt: new Date().toISOString() }

    const now = Date.now()
    if (!force) {
      const allFresh = want.every((cid) => {
        const hit = cache.get(cid)
        return hit && (now - hit.ts) < ttlMs
      })
      if (allFresh) {
        const results = {}
        let minTs = now
        for (const cid of want) {
          const hit = cache.get(cid)
          results[cid] = hit.data
          if (hit.ts < minTs) minTs = hit.ts
        }
        return { results, fromCache: true, stale: false, cachedAt: new Date(minTs).toISOString() }
      }

      const allStaleOk = want.every((cid) => {
        const hit = cache.get(cid)
        return hit && (now - hit.ts) < staleMaxMs
      })
      if (allStaleOk) {
        const results = {}
        let minTs = now
        for (const cid of want) {
          const hit = cache.get(cid)
          results[cid] = hit.data
          if (hit.ts < minTs) minTs = hit.ts
        }
        scheduleBgRefresh(want)
        return { results, fromCache: true, stale: true, cachedAt: new Date(minTs).toISOString() }
      }
    }

    const results = await fetchIds(want)
    return { results, fromCache: false, stale: false, cachedAt: new Date().toISOString() }
  }

  function invalidate (cid) {
    if (cid === undefined || cid === null || cid === '') {
      cache.clear()
      return
    }
    cache.delete(String(cid).trim().toLowerCase())
  }

  return { loadBatch, invalidate }
}
