// tests/credit-waste.mjs — 减少积分浪费（creditLines 引擎 + 包过期模拟 + 消耗速率 + 路由白名单）离线测试
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { creditLines } from '../core/insights.js'

let pass = 0
let fail = 0
const test = (name, fn) => {
  try {
    fn()
    pass++
    console.log('  ✓ ' + name)
  } catch (e) {
    fail++
    console.log('  ✗ ' + name + ' — ' + (e?.message || e))
  }
}

console.log('credit-waste')
const HOUR = 3600_000
const DAY = 24 * HOUR
const now = Date.parse('2026-12-27T04:00:00.000Z')

test('忽略无余额/仅含 JWT 过期的 auth/pool 文件（避免出现 agy -332h）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-stale-'))
  try {
    writeFileSync(join(dir, '.trae-auth.cn.json'), JSON.stringify({
      credentials: [{ userId: 'u1', accessToken: 'tok', expiresAtMs: now + 2 * DAY }],
    }))
    const out = creditLines({ dshHome: dir, samples: {}, now })
    assert.equal(out.lines.length, 0)
    assert.equal(out.summary.totalCredits, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('多积分包 FEFO 浪费模拟 + 24h/7d 统计 + 高风险排序', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-pkg-'))
  try {
    const out = creditLines({
      dshHome: dir,
      now,
      samples: {
        // 每小时消耗 10（240/天），且中间有一次签到充值上跳（不应抵消消耗）
        lobsterai: [
          { t: now - 10 * HOUR, v: 600 },
          { t: now - 6 * HOUR, v: 560 }, // 消耗 40
          { t: now - 5 * HOUR, v: 660 }, // 充值 +100（忽略）
          { t: now - 1 * HOUR, v: 620 }, // 消耗 40 -> 共 80 / 9h = 8.889/h
        ],
      },
      liveEntries: [
        {
          id: 'lobsterai',
          amount: 500,
          packages: [
            { name: '每日奖励1', remain: 100, expiresAtMs: now + 10 * HOUR },
            { name: '每日奖励2', remain: 200, expiresAtMs: now + 3 * DAY },
            { name: '长期包', remain: 200, expiresAtMs: now + 30 * DAY },
          ],
        },
        {
          id: 'qwenwork',
          amount: 468.84,
          // 无过期时间
        },
        {
          id: 'qoder-global',
          amount: 0,
        },
      ],
    })
    assert.equal(out.lines[0].id, 'lobsterai')
    assert.equal(out.lines[0].expiring24h, 100)
    assert.equal(out.lines[0].expiring7d, 300)
    assert.ok(out.lines[0].burnPerDay > 200 && out.lines[0].burnPerDay < 225, 'burnPerDay=' + out.lines[0].burnPerDay)
    // 10h 内约耗 88.9 -> 第一个包剩余约 11.1 浪费；随后 62h 可耗 551 -> 第二个 200 包可全部消化
    assert.ok(out.lines[0].projectedWaste > 0 && out.lines[0].projectedWaste < 20, 'waste=' + out.lines[0].projectedWaste)
    assert.equal(out.lines[0].riskLevel, 'high')
    assert.equal(out.lines[1].id, 'qwenwork')
    assert.equal(out.lines[1].riskLevel, 'none')
    assert.equal(out.lines[2].id, 'qoder-global')
    assert.equal(out.lines[2].riskLevel, 'empty')
    assert.equal(out.summary.totalCredits, 968.84)
    assert.equal(out.summary.activeLineCount, 2)
    assert.equal(out.summary.expiring24hTotal, 100)
    assert.equal(out.summary.expiring7dTotal, 300)
    assert.equal(out.summary.topRecommendation?.id, 'lobsterai')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('index.js 白名单放行 /credit/lines?refresh=1', () => {
  const idx = readFileSync('index.js', 'utf8')
  assert.ok(idx.includes("'^/credit/lines(?:\\\\?.*)?$'"))
})

test('client.js CreditTab 含中文标签、筛选排序、详情展开与实时同步按钮', () => {
  const cli = readFileSync('client.js', 'utf8')
  assert.ok(cli.includes('/credit/lines?refresh=1'))
  assert.ok(cli.includes('实时同步全部积分'))
  assert.ok(cli.includes('隐藏零余额'))
  assert.ok(cli.includes('优先推荐线路'))
  assert.ok(cli.includes('积分包到期明细'))
})

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
