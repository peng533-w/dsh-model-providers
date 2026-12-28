// tests/auto-sync.mjs — 自动写回 DSH 服务商（cordis.patch.yml）全链路回归测试
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalControl } from '../core/control.js'
import { channelExtraProviders } from '../core/local-gateway.js'
import { existingProviders, insertProviders, removeSyncedProviders } from '../core/dsh-sync.js'
import { parseYaml } from '../core/yaml-lite.js'

let pass = 0
let fail = 0
const t = (name, cond, extra) => {
  if (cond) { pass++; console.log('ok  ', name) }
  else { fail++; console.log('FAIL', name, extra || '') }
}

const PATCH_TEMPLATE = [
  '- id: llm-pi-ai',
  '  name: "@deepseek-ai/dsh-llm-pi-ai"',
  '  config:',
  '    providers:',
  '      keep-existing:',
  '        displayName: keep-existing',
  '        apiKeyEnv: KEEP_KEY',
  '        api: openai-completions',
  '        baseURL: https://example.com/v1',
  '        models:',
  '          - id: existing-model',
  '            name: existing-model',
  '',
].join('\n')

function setupEnv (autoSyncDsh = true) {
  const mh = mkdtempSync(join(tmpdir(), 'dmp-autosync-mh-'))
  const dh = mkdtempSync(join(tmpdir(), 'dmp-autosync-dh-'))
  const prof = join(dh, 'profiles', 'desktop')
  mkdirSync(prof, { recursive: true })
  const patchPath = join(prof, 'cordis.patch.yml')
  writeFileSync(patchPath, PATCH_TEMPLATE, 'utf8')
  writeFileSync(join(mh, 'config.json'), JSON.stringify({ autoSyncDsh, disabledSources: [] }, null, 2), 'utf8')
  return {
    mh,
    dh,
    prof,
    patchPath,
    readPatch: () => readFileSync(patchPath, 'utf8'),
    cleanup: () => {
      rmSync(mh, { recursive: true, force: true })
      rmSync(dh, { recursive: true, force: true })
    },
  }
}

const origFetch = globalThis.fetch
try {
  // 1) meoo 双重 cleanModelList 回归 + 粘贴 meoo_project_service_v1.* 凭据直出
  {
    const env = setupEnv(true)
    try {
      writeFileSync(join(env.mh, 'config.json'), JSON.stringify({
        autoSyncDsh: true,
        dshModels: { meoo: ['meoo/qwen3.8-flash', 'meoo/qwen4-max'] },
        meoo: { discover: false },
      }, null, 2), 'utf8')
      writeFileSync(join(env.mh, 'channel-auth-methods.json'), JSON.stringify({
        channels: {
          meoo: {
            active: 'primary',
            primary: { method: 'manual_token', token: 'meoo_project_service_v1.test-key-123456' },
          },
        },
      }, null, 2), 'utf8')

      const extras = channelExtraProviders(env.mh, env.dh)
      const meooEntry = extras.find((e) => e.id === 'meoo')
      t('meoo 粘贴项目密钥 + dshModels 选择能被 channelExtraProviders 正确产出（无双重 cleanModelList 丢失）',
        Boolean(meooEntry) &&
        meooEntry.models.length === 2 &&
        meooEntry.models[0].id === 'meoo/qwen3.8-flash' &&
        meooEntry.models[1].id === 'meoo/qwen4-max',
        JSON.stringify(meooEntry))
    } finally {
      env.cleanup()
    }
  }

  // 2) POST /channels/meoo/auth-methods/(primary-method|secondary|active) 立即同步 cordis.patch.yml
  {
    const env = setupEnv(true)
    try {
      writeFileSync(join(env.mh, 'config.json'), JSON.stringify({
        autoSyncDsh: true,
        dshModels: { meoo: ['meoo/qwen3.8-flash'] },
        meoo: { discover: false },
      }, null, 2), 'utf8')
      const ctrl = createLocalControl({ modelHome: env.mh, dshHome: env.dh, profileDir: env.prof })

      const r1 = await ctrl.handle('POST', '/channels/meoo/auth-methods/primary-method', {
        method: 'manual_token',
        token: 'meoo_project_service_v1.primary-token-abc',
      }, 'zh')
      const m1 = existingProviders(env.readPatch())
      t('POST /channels/meoo/auth-methods/primary-method 立即写回 dsh-model-meoo 且保留非托管服务商',
        r1.status === 200 &&
        m1.has('keep-existing') &&
        m1.has('dsh-model-meoo') &&
        m1.get('dsh-model-meoo').includes('meoo/qwen3.8-flash'),
        JSON.stringify([...m1.entries()]))

      const r2 = await ctrl.handle('POST', '/channels/meoo/auth-methods/secondary', {
        method: 'manual_token',
        token: 'meoo_project_service_v1.secondary-token-xyz',
        label: 'Meoo 备号',
      }, 'zh')
      const r3 = await ctrl.handle('POST', '/channels/meoo/auth-methods/active', { active: 'secondary' }, 'zh')
      const m2 = existingProviders(env.readPatch())
      t('POST /channels/meoo/auth-methods/secondary 与 active 保持 dsh-model-meoo 同步',
        r2.status === 200 && r3.status === 200 && m2.has('dsh-model-meoo') && m2.has('keep-existing'))

      await ctrl.close()
    } finally {
      env.cleanup()
    }
  }

  // 3) POST /apikey/:id 在旧 dshModels[sid]=[] 时恢复模型列表，POST /custom-sources 支持 data.models
  {
    const env = setupEnv(true)
    try {
      writeFileSync(join(env.mh, 'config.json'), JSON.stringify({
        autoSyncDsh: true,
        dshModels: { deepseek: [] },
      }, null, 2), 'utf8')
      globalThis.fetch = async (url) => {
        const u = String(url)
        if (u.includes('api.deepseek.com')) {
          return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (u.includes('example.com/v1/models')) {
          return new Response(JSON.stringify({ models: [{ id: 'custom-alpha' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 404 })
      }
      const ctrl = createLocalControl({ modelHome: env.mh, dshHome: env.dh, profileDir: env.prof })

      const akRes = await ctrl.handle('POST', '/apikey/deepseek', { key: 'sk-test-deepseek-123456' }, 'zh')
      const mAk = existingProviders(env.readPatch())
      t('POST /apikey/:id 重配时自动清除空 dshModels[] 并写入 dsh-model-deepseek',
        akRes.status === 200 &&
        mAk.has('dsh-model-deepseek') &&
        mAk.get('dsh-model-deepseek').includes('deepseek/deepseek-chat'),
        JSON.stringify([...mAk.entries()]))

      const cRes = await ctrl.handle('POST', '/custom-sources', {
        name: 'My Custom Relay',
        baseUrl: 'https://example.com/v1',
        key: 'sk-custom-relay-123456',
      }, 'zh')
      const cid = cRes.body?.id
      const mCust = existingProviders(env.readPatch())
      t('POST /custom-sources 兼容 data.models 并自动写入 dsh-model-custom-*',
        cRes.status === 200 &&
        Boolean(cid) &&
        mCust.has('dsh-model-' + cid) &&
        mCust.get('dsh-model-' + cid).includes(cid + '/custom-alpha'),
        JSON.stringify({ cid, keys: [...mCust.keys()] }))

      await ctrl.close()
    } finally {
      globalThis.fetch = origFetch
      env.cleanup()
    }
  }

  // 4) 本地服务（ollama）enable + base 自动写入 engine.yaml 与 cordis.patch.yml
  {
    const env = setupEnv(true)
    try {
      globalThis.fetch = async (url) => {
        if (String(url).includes('/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'qwen3:8b' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 404 })
      }
      const ctrl = createLocalControl({ modelHome: env.mh, dshHome: env.dh, profileDir: env.prof })
      const enRes = await ctrl.handle('POST', '/sources/ollama/enable', {}, 'zh')
      const mLoc = existingProviders(env.readPatch())
      t('POST /sources/ollama/enable 可达时自动写入 dsh-model-ollama',
        enRes.status === 200 &&
        enRes.body?.enabled === true &&
        mLoc.has('dsh-model-ollama') &&
        mLoc.get('dsh-model-ollama').includes('ollama/qwen3:8b'),
        JSON.stringify([...mLoc.entries()]))

      const baseRes = await ctrl.handle('POST', '/sources/ollama/base', { base: 'http://127.0.0.1:11435/v1' }, 'zh')
      const eng = readFileSync(join(env.mh, 'engine.yaml'), 'utf8')
      t('POST /sources/ollama/base 走 syncEngineAndHome 更新 engine.yaml 地址',
        baseRes.status === 200 && eng.includes('http://127.0.0.1:11435/v1'))

      await ctrl.close()
    } finally {
      globalThis.fetch = origFetch
      env.cleanup()
    }
  }

  // 5) syncDshIfEnabled 在 autoSyncDsh=false 时严格跳过，开启时绕过节流写回
  {
    const envOff = setupEnv(false)
    try {
      writeFileSync(join(envOff.mh, 'channel-auth-methods.json'), JSON.stringify({
        channels: { meoo: { active: 'primary', primary: { method: 'manual_token', token: 'meoo_project_service_v1.off-test-123' } } },
      }, null, 2), 'utf8')
      const ctrlOff = createLocalControl({ modelHome: envOff.mh, dshHome: envOff.dh, profileDir: envOff.prof })
      const resOff = await ctrlOff.syncDshIfEnabled({ forceRefresh: true })
      const mOff = existingProviders(envOff.readPatch())
      t('syncDshIfEnabled 在 autoSyncDsh=false 时严格 no-op',
        resOff?.skipped === true && !mOff.has('dsh-model-meoo') && mOff.has('keep-existing'))
      await ctrlOff.close()
    } finally {
      envOff.cleanup()
    }

    const envOn = setupEnv(true)
    try {
      writeFileSync(join(envOn.mh, 'config.json'), JSON.stringify({
        autoSyncDsh: true,
        dshModels: { meoo: ['meoo/qwen3.8-flash'] },
        meoo: { discover: false },
      }, null, 2), 'utf8')
      writeFileSync(join(envOn.mh, 'channel-auth-methods.json'), JSON.stringify({
        channels: { meoo: { active: 'primary', primary: { method: 'manual_token', token: 'meoo_project_service_v1.on-test-456' } } },
      }, null, 2), 'utf8')
      const ctrlOn = createLocalControl({ modelHome: envOn.mh, dshHome: envOn.dh, profileDir: envOn.prof })
      const resOn = await ctrlOn.syncDshIfEnabled({ forceRefresh: true })
      const mOn = existingProviders(envOn.readPatch())
      t('syncDshIfEnabled 在 autoSyncDsh=true 时写回 dsh-model-meoo 且保留非托管服务商',
        resOn?.ok === true && mOn.has('dsh-model-meoo') && mOn.has('keep-existing'))
      await ctrlOn.close()
    } finally {
      envOn.cleanup()
    }
  }

  // 6) DSH 重置 cordis.patch.yml 后缺少 llm-pi-ai / 空数组 [] / config: {} / 无 config 时自动补建
  {
    const resetLf = [
      '# Your patch layer',
      '- id: ui-settings-account',
      '  name: "@deepseek-ai/dsh-client-ui-settings-account"',
      '  config:',
      '    step: done',
      '- id: ui-chat',
      '  name: "@deepseek-ai/dsh-client-ui-chat"',
      '  config:',
      '    transcriptView: standard',
      '- id: ui-settings',
      '  name: "@deepseek-ai/dsh-client-ui-settings"',
      '  config:',
      '    enabled: false',
      '',
    ].join('\n')
    const sample = [{ key: 'dsh-model-demo', id: 'demo', label: '[国内] Demo', models: [{ id: 'demo/m1', name: 'Demo M1' }] }]
    const outLf = insertProviders(resetLf, sample, 9934)
    const parsedLf = parseYaml(outLf)
    const exLf = existingProviders(outLf)
    t('insertProviders 在缺少 llm-pi-ai 的 LF 重置配置中自动补建并保留 ui-* 条目',
      Array.isArray(parsedLf) &&
      parsedLf.length === 4 &&
      exLf.has('dsh-model-demo') &&
      exLf.get('dsh-model-demo').includes('demo/m1') &&
      outLf.includes('name: "@deepseek-ai/dsh-llm-pi-ai"'),
      outLf)
    const cleaned = removeSyncedProviders(outLf)
    t('removeSyncedProviders 清空补建的 llm-pi-ai 后完整保留 ui-* 条目',
      cleaned.removedKeys.length === 1 &&
      cleaned.removedKeys[0] === 'dsh-model-demo' &&
      cleaned.text.includes('- id: ui-settings-account') &&
      cleaned.text.includes('- id: ui-chat') &&
      cleaned.text.includes('providers: {}'))

    const resetCrlf = resetLf.replace(/\n/g, '\r\n')
    const outCrlf = insertProviders(resetCrlf, sample, 9934)
    t('insertProviders 补建 llm-pi-ai 时保留 CRLF 换行符',
      outCrlf.includes('\r\n- id: llm-pi-ai\r\n') && !outCrlf.replace(/\r\n/g, '').includes('\n'))

    const emptyArr = '# header comment\n[]\n'
    const outEmpty = insertProviders(emptyArr, sample, 9934)
    const parsedEmpty = parseYaml(outEmpty)
    t('insertProviders 在空数组 [] 配置中自动替换为 llm-pi-ai 列表',
      Array.isArray(parsedEmpty) && parsedEmpty.length === 1 && parsedEmpty[0]?.id === 'llm-pi-ai' && outEmpty.includes('# header comment') && !outEmpty.includes('\n[]'))

    const cfgEmpty = '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config: {}\n'
    const outCfgEmpty = insertProviders(cfgEmpty, sample, 9934)
    t('insertProviders 在 llm-pi-ai config: {} 下补建 providers 表',
      existingProviders(outCfgEmpty).has('dsh-model-demo'))

    const noCfg = '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n- id: ui-chat\n  config:\n    a: 1\n'
    const outNoCfg = insertProviders(noCfg, sample, 9934)
    const exNoCfg = existingProviders(outNoCfg)
    t('insertProviders 在 llm-pi-ai 缺少 config 时补建 config.providers 并保留后续条目',
      exNoCfg.has('dsh-model-demo') && outNoCfg.includes('- id: ui-chat'))

    // 端到端 POST /dsh/auto-sync (on:true -> on:false)
    const envReset = setupEnv(false)
    try {
      writeFileSync(envReset.patchPath, resetLf, 'utf8')
      writeFileSync(join(envReset.mh, 'config.json'), JSON.stringify({
        autoSyncDsh: false,
        dshModels: { meoo: ['meoo/qwen3.8-flash'] },
        meoo: { discover: false },
      }, null, 2), 'utf8')
      writeFileSync(join(envReset.mh, 'channel-auth-methods.json'), JSON.stringify({
        channels: { meoo: { active: 'primary', primary: { method: 'manual_token', token: 'meoo_project_service_v1.reset-test-789' } } },
      }, null, 2), 'utf8')
      const ctrlReset = createLocalControl({ modelHome: envReset.mh, dshHome: envReset.dh, profileDir: envReset.prof })
      const onRes = await ctrlReset.handle('POST', '/dsh/auto-sync', { on: true }, 'zh')
      const afterOn = existingProviders(envReset.readPatch())
      t('POST /dsh/auto-sync {on:true} 在重置后的无 llm-pi-ai 配置上成功补建并写入 dsh-model-meoo',
        onRes.status === 200 && onRes.body?.autoSyncDsh === true && afterOn.has('dsh-model-meoo'),
        JSON.stringify(onRes.body))
      const offRes = await ctrlReset.handle('POST', '/dsh/auto-sync', { on: false }, 'zh')
      const afterOffTxt = envReset.readPatch()
      t('POST /dsh/auto-sync {on:false} 移除 dsh-model-* 并保留 ui-* 条目',
        offRes.status === 200 && offRes.body?.autoSyncDsh === false && !existingProviders(afterOffTxt).has('dsh-model-meoo') && afterOffTxt.includes('- id: ui-settings'))
      await ctrlReset.close()
    } finally {
      envReset.cleanup()
    }
  }
} finally {
  globalThis.fetch = origFetch
}

console.log(`AUTO-SYNC RESULT: pass ${pass} / fail ${fail}`)
if (fail > 0) process.exitCode = 1
