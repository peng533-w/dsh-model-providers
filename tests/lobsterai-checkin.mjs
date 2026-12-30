// tests/lobsterai-checkin.mjs — 有道龙虾（lobsterai）每日签到全隔离回归测试（绝不访问真实外网）
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChannelAccess } from '../channels.js'
import { createLocalControl } from '../core/index.js'

let pass = 0
let fail = 0
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra || '') }
}

const origFetch = globalThis.fetch
const mkRes = (status, json) => new Response(JSON.stringify(json), {
  status,
  headers: { 'content-type': 'application/json' },
})

const tmp = mkdtempSync(join(tmpdir(), 'dmp-lobster-ck-'))
const mkAccess = () => createChannelAccess({
  dshHome: tmp,
  profileDir: tmp,
  getChannelCredential: async (id) => id === 'lobsterai' ? { token: 'fake-token-123', label: '测试号' } : null,
  getChannelCredentials: async (id) => id === 'lobsterai' ? [{ token: 'fake-token-123', label: '测试号', slotId: 'primary' }] : [],
})

try {
  // 1) 正常流程：profile-summary -> slot -> context -> claim
  {
    const hits = []
    globalThis.fetch = async (url, opts) => {
      hits.push(`${opts?.method || 'GET'} ${url}`)
      if (url.includes('/api/user/profile-summary')) {
        return mkRes(200, { code: 0, data: { id: 'u1', nickname: 'Alice', totalCreditsRemaining: 500, accountAccess: { state: 'ACTIVE' } } })
      }
      if (url.includes('/api/client-activities/slot')) {
        return mkRes(200, { code: 0, data: { activities: [{ activityCode: 'daily_checkin', configRevision: 3 }] } })
      }
      if (url.includes('/api/client-activities/daily_checkin/context')) {
        assert.ok(url.includes('configRevision=3'))
        return mkRes(200, { code: 0, data: { canClaim: true, rewardAmount: 100 } })
      }
      if (url.includes('/api/client-activities/daily_checkin/claim')) {
        return mkRes(200, { code: 0, data: { credits: 100 }, message: '领取成功' })
      }
      throw new Error('unexpected url: ' + url)
    }
    const r = await mkAccess().action('lobsterai', 'checkin', {})
    t('正常流程返回 signed +100 且按顺序调用 4 个接口',
      r.length === 1 && r[0].state === 'signed' && r[0].amount === 100 && r[0].claimed === true &&
      hits.length === 4 && hits[0].includes('profile-summary') && hits[1].includes('slot') && hits[2].includes('context') && hits[3].startsWith('POST ') && hits[3].includes('/claim'),
      JSON.stringify({ r, hits }))
  }

  // 2) 账号受限（DISABLED）：立即 skipped，严禁调用 slot/context/claim
  {
    const hits = []
    globalThis.fetch = async (url) => {
      hits.push(url)
      return mkRes(200, { code: 0, data: { id: 'u2', nickname: 'Bob', accountAccess: { state: 'DISABLED', message: '账号受限' } } })
    }
    const r = await mkAccess().action('lobsterai', 'checkin', {})
    t('受限账号 skipped 且不请求 slot/context/claim',
      r.length === 1 && r[0].state === 'skipped' && hits.length === 1 && hits[0].includes('profile-summary'),
      JSON.stringify({ r, hits }))
  }

  // 3) 今日已签到：返回 already 且不调用 claim
  {
    const hits = []
    globalThis.fetch = async (url) => {
      hits.push(url)
      if (url.includes('profile-summary')) return mkRes(200, { code: 0, data: { id: 'u3', nickname: 'Carol' } })
      if (url.includes('/slot')) return mkRes(200, { code: 0, data: { activityCode: 'daily_checkin', configRevision: 1 } })
      if (url.includes('/context')) return mkRes(200, { code: 0, data: { claimed: true, rewardAmount: 100 } })
      throw new Error('should not call claim: ' + url)
    }
    const r = await mkAccess().action('lobsterai', 'checkin', {})
    t('今日已签返回 already 且不请求 claim',
      r.length === 1 && r[0].state === 'already' && r[0].amount === 100 && hits.length === 3,
      JSON.stringify({ r, hits }))
  }

  // 4) 登录过期（HTTP 401）：返回 needs_relogin
  {
    globalThis.fetch = async () => mkRes(401, { code: 401, message: 'unauthorized' })
    const r = await mkAccess().action('lobsterai', 'checkin', {})
    t('401 返回 needs_relogin', r.length === 1 && r[0].state === 'needs_relogin', JSON.stringify(r))
  }

  // 5) claim 返回风控/验证提示：返回 needs_verification
  {
    globalThis.fetch = async (url) => {
      if (url.includes('profile-summary')) return mkRes(200, { code: 0, data: { id: 'u5' } })
      if (url.includes('/slot')) return mkRes(200, { code: 0, data: { activityCode: 'daily_checkin' } })
      if (url.includes('/context')) return mkRes(200, { code: 0, data: { canClaim: true } })
      return mkRes(403, { code: 0, message: '' })
    }
    const r = await mkAccess().action('lobsterai', 'checkin', {})
    t('claim 403 返回 needs_relogin', r.length === 1 && r[0].state === 'needs_relogin', JSON.stringify(r))
  }
  {
    globalThis.fetch = async (url) => {
      if (url.includes('profile-summary')) return mkRes(200, { code: 0, data: { id: 'u6' } })
      if (url.includes('/slot')) return mkRes(200, { code: 0, data: { activityCode: 'daily_checkin' } })
      if (url.includes('/context')) return mkRes(200, { code: 0, data: { canClaim: true } })
      return mkRes(200, { code: 4003, message: '触发风控，请前往客户端验证' })
    }
    const r = await mkAccess().action('lobsterai', 'checkin', {})
    t('claim 风控消息返回 needs_verification', r.length === 1 && r[0].state === 'needs_verification', JSON.stringify(r))
  }

  // 6) control.js 默认关闭自动签到，且即使磁盘上是旧版 checkin.json（不含 lobsterai），GET /checkin 和 GET /automation 也会自动补齐显示
  {
    writeFileSync(join(tmp, 'checkin.json'), JSON.stringify({
      auto: true,
      date: '2026-12-30',
      providers: { trae: { enabled: true, time: '09:10' } },
      results: [{ id: 'trae', label: 'Trae', state: 'signed', amount: 100, message: 'ok', accounts: [], at: '' }],
    }), 'utf8')
    const ctrl = createLocalControl({ modelHome: tmp, dshHome: tmp, profileDir: tmp })
    const res = await ctrl.handle('GET', '/checkin', undefined, 'zh')
    const body = res?.body || {}
    const lobRow = (body.results || []).find((x) => x.id === 'lobsterai')
    const autoRes = await ctrl.handle('GET', '/automation', undefined, 'zh')
    const autoLob = (autoRes?.body?.checkin?.results || []).find((x) => x.id === 'lobsterai')
    t('control.js GET /checkin & /automation 自动补齐旧 checkin.json 缺失的 lobsterai 行（默认 enabled=false）',
      res.status === 200 && body?.providers?.lobsterai?.enabled === false &&
      lobRow && lobRow.state === 'skipped' &&
      autoRes.status === 200 && autoLob && autoLob.id === 'lobsterai',
      JSON.stringify({ prov: body?.providers?.lobsterai, lobRow, autoLob }))
  }

  // 7) client.js 包含高风控标签、打开客户端按钮、确认弹窗
  {
    const uiSrc = readFileSync(join(process.cwd(), 'client.js'), 'utf8')
    t('client.js CheckinTab 含 lobsterai 高风控弹窗与打开客户端按钮',
      uiSrc.includes("supportedIds = ['trae', 'workbuddy', 'codearts', 'qoder', 'doubao', 'lobsterai']") &&
      uiSrc.includes("hasCheckin: ['trae', 'workbuddy', 'codearts', 'qoder', 'officeace', 'lobsterai']") &&
      uiSrc.includes('开启「有道龙虾」自动签到高风险提醒') &&
      uiSrc.includes('了解封号风险并开启') &&
      uiSrc.includes("(r.id === 'doubao' || r.id === 'lobsterai')"))
  }
} finally {
  globalThis.fetch = origFetch
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`LOBSTERAI CHECKIN RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
