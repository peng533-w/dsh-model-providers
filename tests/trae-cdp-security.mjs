// tests/trae-cdp-security.mjs — Trae CDP bridge local security and sandbox isolation tests
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildTraeCdpEntries, traeCdpStatus } from '../core/providers/trae-cdp.js'

let pass = 0
let fail = 0
const t = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('ok  ', name) } else { fail++; console.log('FAIL', name, extra) }
}

const root = mkdtempSync(join(tmpdir(), 'dmp-cdp-sec-'))
const origFetch = globalThis.fetch
try {
  // 1. Launch flags: no --remote-allow-origins, explicit 127.0.0.1 bind
  const src = readFileSync(fileURLToPath(new URL('../core/providers/trae-cdp.js', import.meta.url)), 'utf8')
  const spawnMatch = src.match(/spawn\(exePath,\s*\[([^\]]*)\]/)
  const spawnArgs = spawnMatch ? spawnMatch[1] : ''
  t('spawn args do not include --remote-allow-origins', !!spawnMatch && !spawnArgs.includes('allow-origins'), spawnArgs)
  t('spawn args explicitly bind 127.0.0.1', spawnArgs.includes('--remote-debugging-address=127.0.0.1'), spawnArgs)

  // 2. Sandbox modelHome: zero port probe and no trae-cdp entries unless opted in
  const sandboxHome = join(root, 'sandbox-model')
  let fetchCalls = 0
  globalThis.fetch = (...args) => { fetchCalls++; return origFetch(...args) }
  const sbEntries = await buildTraeCdpEntries({ modelHome: sandboxHome })
  t('sandbox modelHome returns []', Array.isArray(sbEntries) && sbEntries.length === 0, JSON.stringify(sbEntries.map(e => e?.name)))
  const sbStatus = await traeCdpStatus({ modelHome: sandboxHome })
  t('sandbox modelHome does not probe host port', sbStatus.running === false && sbStatus.sandboxed === true && fetchCalls === 0, `fetchCalls=${fetchCalls}`)

  // 3. Explicit opt-in inside sandbox reads sandbox cache only, still no host probe
  const optInHome = join(root, 'optin-model')
  mkdirSync(optInHome, { recursive: true })
  writeFileSync(join(optInHome, 'config.json'), JSON.stringify({ traeCdpEnabled: true }))
  writeFileSync(join(optInHome, 'trae-cdp-models.json'), JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    current: 'FakeModel-1',
    models: [{ name: 'FakeModel-1', rate: '1x', selectable: true }],
  }))
  const optEntries = await buildTraeCdpEntries({ modelHome: optInHome })
  const aliases = optEntries.flatMap(e => (e.models || []).map(m => m.alias))
  t('sandbox opt-in uses sandbox cache without host probe',
    optEntries.length === 1 && optEntries[0].name === 'trae-cdp' && aliases.includes('trae-cdp/trae-solo') && aliases.includes('trae-cdp/FakeModel-1') && fetchCalls === 0,
    JSON.stringify({ aliases, fetchCalls }))

  // 4. NODE_ENV=test suppresses mounting unless explicitly forced
  process.env.NODE_ENV = 'test'
  const testEnvEntries = await buildTraeCdpEntries({ modelHome: join(root, 'nonexist-model'), forceCdp: false })
  t('NODE_ENV=test suppresses default entries', testEnvEntries.length === 0)
  delete process.env.NODE_ENV
  globalThis.fetch = origFetch
} finally {
  globalThis.fetch = origFetch
  try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
}

console.log(`RESULT: pass ${pass} / fail ${fail}`)
process.exit(fail ? 1 : 0)
