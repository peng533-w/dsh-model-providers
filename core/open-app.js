// core/open-app.js — 打开本机桌面客户端（登录用，完全独立实现）
//
// 目标：点「打开 XX 重新登录」时，真正把对应客户端拉到前台登录，而不是只弹一句提示。
// 做法：按渠道登记各客户端的安装路径（含 %LOCALAPPDATA% / %ProgramFiles% 变量），
// 命中即 spawn（detached）；找不到就回退到「Programs 目录模糊匹配」，仍找不到再报清楚。
import { execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, normalize } from 'node:path'

// 渠道 → 本机客户端（name 用于提示；paths 支持 {LOCALAPPDATA}/{PROGRAMFILES}/{PROGRAMFILES_X86}）
export const APP_TABLE = {
  trae: {
    name: 'Trae CN',
    paths: [
      '{LOCALAPPDATA}/Programs/Trae CN/Trae CN.exe',
      '{LOCALAPPDATA}/Programs/Trae/Trae.exe',
      '{PROGRAMFILES}/Trae CN/Trae CN.exe',
      '{PROGRAMFILES}/Trae/Trae.exe',
    ],
  },
  workbuddy: { name: 'WorkBuddy', paths: ['{PROGRAMFILES}/WorkBuddy/WorkBuddy.exe'] },
  codebuddy: { name: 'WorkBuddy', paths: ['{PROGRAMFILES}/WorkBuddy/WorkBuddy.exe'] },
  qoder: { name: 'Qoder', paths: ['{LOCALAPPDATA}/Programs/Qoder CN/Qoder CN.exe', '{LOCALAPPDATA}/Programs/Qoder/Qoder.exe'] },
  codearts: { name: 'CodeArts Agent', paths: ['{PROGRAMFILES}/CodeArts Agent/codearts-agent.exe'] },
  xiaohuanxiong: { name: '商汤小浣熊', paths: ['{PROGRAMFILES}/@raccoonoffice-desktop/商汤小浣熊.exe'] },
  doubao: { name: '豆包', paths: ['{LOCALAPPDATA}/Doubao/Application/Doubao.exe'] },
  qwenwork: { name: 'QwenWork', paths: ['{PROGRAMFILES}/QwenWorkCN/Launcher.exe'] },
  officeace: { name: 'OfficeAce', paths: ['{LOCALAPPDATA}/Programs/OfficeAce/OfficeAce.exe', '{PROGRAMFILES}/OfficeAce/OfficeAce.exe', '{LOCALAPPDATA}/OfficeClaw/app/OfficeAce.exe'], download: 'https://res-static.hc-cdn.cn/cloudbu-site/china/zh-cn/OfficeAce/OfficeAce-1.9.0-windows-x64-setup.exe' },
  lobsterai: { name: 'LobsterAI', paths: ['{LOCALAPPDATA}/Programs/LobsterAI/LobsterAI.exe'] },
}

// 兼容旧调用（按客户端名）
export const APP_NAMES = Object.fromEntries(Object.entries(APP_TABLE).map(([k, v]) => [k, v.name]))

const norm = (s) => String(s || '').toLowerCase().replace(/[\s._-]+/g, '')

function bases(env) {
  return {
    LOCALAPPDATA: env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
    PROGRAMFILES: env.ProgramFiles || 'C:\\Program Files',
    PROGRAMFILES_X86: env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
  }
}

export function channelForId(id) {
  const s = String(id || '').toLowerCase()
  if (s.startsWith('trae')) return 'trae'
  if (s.startsWith('workbuddy') || s.startsWith('codebuddy')) return 'workbuddy'
  if (s.startsWith('qoder')) return 'qoder'
  if (s.startsWith('codearts')) return 'codearts'
  if (s.startsWith('xiaohuanxiong') || s.startsWith('sensenova')) return 'xiaohuanxiong'
  if (s.startsWith('doubao')) return 'doubao'
  if (s.startsWith('qwenwork')) return 'qwenwork'
  if (s.startsWith('officeace') || s.startsWith('officeclaw')) return 'officeace'
  if (s.startsWith('lobsterai')) return 'lobsterai'
  return null
}

export function appForChannel(channel) {
  const key = String(channel || '').toLowerCase()
  const hit = APP_TABLE[key]
  return hit ? hit.name : null
}

export function appForId(id) {
  const ch = channelForId(id)
  return ch ? appForChannel(ch) : null
}

function expand(p, env) {
  const b = bases(env)
  return normalize(p.replace(/\{([A-Z_]+)\}/g, (_, k) => b[k] || ''))
}

// 解析渠道对应 exe 的绝对路径；找不到返回 null
export function resolveAppExeForChannel(channel, env = process.env) {
  const hit = APP_TABLE[String(channel || '').toLowerCase()]
  if (!hit) return null
  for (const p of hit.paths) {
    const exe = expand(p, env)
    try { if (existsSync(exe)) return exe } catch {}
  }
  return null
}

// 通用：按客户端名在 Programs 目录里模糊查找（兜底）
export function resolveAppExe(appName, platform = process.platform, env = process.env) {
  if (platform !== 'win32') return null
  const b = bases(env)
  const wanted = norm(appName)
  for (const base of [b.LOCALAPPDATA, b.PROGRAMFILES, b.PROGRAMFILES_X86]) {
    const prog = join(base, 'Programs')
    let names = []
    try { names = readdirSync(prog) } catch { continue }
    for (const name of names) {
      if (!norm(name).includes(wanted) && !wanted.includes(norm(name))) continue
      const dir = join(prog, name)
      let files = []
      try { files = readdirSync(dir) } catch { continue }
      for (const f of files) {
        if (f.toLowerCase().endsWith('.exe') && !/^uninstall/i.test(f) && (norm(f).includes(wanted) || norm(f) === wanted)) return join(dir, f)
      }
    }
  }
  return null
}

export function canOpenApps(platform = process.platform) {
  return platform === 'darwin' || platform === 'win32'
}

// 清理 Electron / VS Code 宿主环境变量，防止 Trae / WorkBuddy / Qoder / QwenWorkCN
// 等 Electron 客户端继承 ELECTRON_RUN_AS_NODE=1 后以 Node 模式静默退出、不弹出窗口。
export function cleanLaunchEnv(env = process.env) {
  const out = {}
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined) continue
    if (/^(ELECTRON_|VSCODE_)/i.test(k)) continue
    if (k === 'NODE_OPTIONS' || k === 'NODE_ENV') continue
    out[k] = v
  }
  return out
}

// 打开客户端；返回实际打开的名字
export async function openLocalApp(appName, { platform = process.platform, env = process.env } = {}) {
  // 优先按渠道表解析
  const ch = Object.keys(APP_TABLE).find((k) => APP_TABLE[k].name === appName) || Object.keys(APP_TABLE).find((k) => APP_TABLE[k].name.toLowerCase() === String(appName).toLowerCase())
  const exe = (ch && resolveAppExeForChannel(ch, env)) || resolveAppExe(appName, platform, env)
  if (platform === 'darwin') {
    await new Promise((resolve, reject) => {
      const child = spawn('open', ['-a', appName], { stdio: 'ignore' })
      child.on('error', () => reject(new Error(`没在这台电脑上找到「${appName}」，请自己打开它`)))
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`打开「${appName}」失败（open -a 退出码 ${code}）`))))
    })
    return appName
  }
  if (platform !== 'win32') throw new Error(`这台电脑不支持替你打开「${appName}」，请自己打开它`)
  if (!exe) {
    throw new Error(`没在这台电脑上找到「${appName}」客户端（已查 %LOCALAPPDATA%\\Programs 与 Program Files），请先安装或手动打开`)
  }
  // Windows：优先通过 PowerShell Start-Process（ShellExecuteExW）启动，文件路径经环境变量传递，
  // 并剥离 Electron/VSCode 宿主环境变量（避免 ELECTRON_RUN_AS_NODE=1 让客户端静默退出无窗口）。
  const cleanEnv = cleanLaunchEnv(env)
  const launchEnv = { ...cleanEnv, DMP_LAUNCH_EXE: exe, DMP_LAUNCH_DIR: dirname(exe) }
  const viaStartProcess = await new Promise((resolve) => {
    try {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-Command',
          'Start-Process -FilePath $env:DMP_LAUNCH_EXE -WorkingDirectory $env:DMP_LAUNCH_DIR -WindowStyle Normal',
        ],
        { env: launchEnv, windowsHide: true, timeout: 12000 },
        (err) => resolve(!err),
      )
    } catch { resolve(false) }
  })
  if (viaStartProcess) return appName
  const viaCmdStart = await new Promise((resolve) => {
    try {
      execFile(
        'cmd.exe',
        ['/d', '/s', '/c', 'start "" /D "%DMP_LAUNCH_DIR%" "%DMP_LAUNCH_EXE%"'],
        { env: launchEnv, windowsHide: true, timeout: 10000 },
        (err) => resolve(!err),
      )
    } catch { resolve(false) }
  })
  if (viaCmdStart) return appName
  await new Promise((resolve, reject) => {
    const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false, cwd: dirname(exe), env: cleanEnv })
    child.on('error', (e) => reject(new Error(`启动「${appName}」失败：${e?.message || e}`)))
    child.once('spawn', () => { child.unref(); resolve() })
  })
  return appName
}

// 按渠道直接打开（推荐入口）
export async function openChannelApp(channel, opts = {}) {
  const name = appForChannel(channel)
  if (!name) {
    const err = new Error('这个渠道没有可直接打开的本机客户端，请改用 API Key / 令牌或手动登录。')
    err.code = 'no_app'
    throw err
  }
  return openLocalApp(name, opts)
}
