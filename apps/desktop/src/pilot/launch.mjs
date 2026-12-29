// Resolve a spoken or tool-provided application name. Supports well-known
// aliases plus standard installed desktop apps, while rejecting paths, URLs,
// shell commands, CLI flags, and high-risk system/destructive utilities.
import { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, win32 } from 'node:path'

const applications = [
  { app: '计算器', aliases: ['計算機', '計算器', 'calculator', 'calc', 'calculatorapp'], system: 'calc.exe', bundle: 'com.apple.calculator' },
  { app: '记事本', aliases: ['記事本', 'notepad'], system: 'notepad.exe' },
  { app: '文本编辑', aliases: ['记事本', '記事本', '文字編輯', 'notepad', 'textedit'], bundle: 'com.apple.TextEdit' },
  { app: '系统设置', aliases: ['系統設定', '系统偏好设置', '系统设定', 'system preferences', 'system settings', 'settings'], settings: true, bundle: 'com.apple.systempreferences' },
  { app: '资源管理器', aliases: ['文件资源管理器', '文件管理器', '檔案總管', 'file explorer', 'windows explorer', 'explorer'], explorer: true },
  { app: '任务管理器', aliases: ['工作管理員', 'task manager', 'taskmgr'], system: 'Taskmgr.exe' },
  { app: '画图', aliases: ['画图工具', '小畫家', 'paint', 'mspaint'], system: 'mspaint.exe' },
  { app: '访达', aliases: ['文件管理器', '资源管理器', 'finder'], bundle: 'com.apple.finder' },
  { app: '备忘录', aliases: ['備忘錄', 'notes'], bundle: 'com.apple.Notes' },
  { app: '日历', aliases: ['行事曆', 'calendar'], bundle: 'com.apple.iCal' },
  { app: 'Safari', aliases: ['浏览器', '瀏覽器', 'safari 浏览器'], bundle: 'com.apple.Safari' },
  { app: 'Edge', aliases: ['浏览器', '瀏覽器', 'edge 浏览器', 'microsoft edge', 'msedge'], relative: 'Microsoft\\Edge\\Application\\msedge.exe', bundle: 'com.microsoft.edgemac' },
  { app: 'Chrome', aliases: ['谷歌浏览器', '谷歌瀏覽器', 'chrome 浏览器', 'google chrome'], relative: 'Google\\Chrome\\Application\\chrome.exe', bundle: 'com.google.Chrome' },
  { app: 'Firefox', aliases: ['火狐', '火狐浏览器', '火狐瀏覽器', 'mozilla firefox'], relative: 'Mozilla Firefox\\firefox.exe', bundle: 'org.mozilla.firefox' },
  { app: '微信', aliases: ['wechat', 'weixin'], relative: 'Tencent\\Weixin\\Weixin.exe', legacy: 'Tencent\\WeChat\\WeChat.exe', bundle: 'com.tencent.xinWeChat' },
  { app: 'WPS', aliases: ['WPS Office', '金山办公', '金山辦公', 'ksolaunch'], relative: 'Kingsoft\\WPS Office\\ksolaunch.exe', bundle: 'com.kingsoft.wpsoffice.mac' },
  { app: 'Excel', aliases: ['微软 Excel', 'microsoft excel', '电子表格'], office: 'EXCEL.EXE', bundle: 'com.microsoft.Excel' },
  { app: 'Word', aliases: ['微软 Word', 'microsoft word', 'winword'], office: 'WINWORD.EXE', bundle: 'com.microsoft.Word' },
  { app: 'PowerPoint', aliases: ['微软 PowerPoint', 'microsoft powerpoint', 'ppt', 'powerpnt'], office: 'POWERPNT.EXE', bundle: 'com.microsoft.Powerpoint' },
  { app: 'Outlook', aliases: ['microsoft outlook'], office: 'OUTLOOK.EXE', bundle: 'com.microsoft.Outlook' },
  { app: 'Keynote', aliases: ['keynote 讲演'], bundle: 'com.apple.iWork.Keynote' },
  { app: 'Pages', aliases: ['pages 文稿'], bundle: 'com.apple.iWork.Pages' },
  { app: 'Numbers', aliases: ['numbers 表格'], bundle: 'com.apple.iWork.Numbers' },
  { app: 'Visual Studio Code', aliases: ['vs code', 'vscode', 'code'], localRelative: ['Programs\\Microsoft VS Code\\Code.exe'], relative: 'Microsoft VS Code\\Code.exe', bundle: 'com.microsoft.VSCode' },
  { app: 'Cursor', aliases: ['cursor'], localRelative: ['Programs\\cursor\\Cursor.exe'], relative: 'cursor\\Cursor.exe', bundle: 'com.todesktop.230313mzl4w4u92' },
  { app: '飞书', aliases: ['飛書', 'feishu', 'lark'], localRelative: ['Feishu\\Feishu.exe', 'Lark\\Lark.exe'], relative: 'Feishu\\Feishu.exe', bundle: 'com.electron.lark' },
  { app: '钉钉', aliases: ['釘釘', 'dingtalk'], relative: 'DingDing\\DingtalkLauncher.exe', localRelative: ['DingDing\\DingtalkLauncher.exe'], bundle: 'com.alibaba.DingTalkMac' },
  { app: '企业微信', aliases: ['企微', '企業微信', 'wecom', 'wxwork'], relative: 'WXWork\\WXWork.exe', bundle: 'com.tencent.WeWorkMac' },
  { app: 'QQ', aliases: ['腾讯qq', '騰訊qq', 'tencent qq'], relative: 'Tencent\\QQNT\\QQ.exe', legacy: 'Tencent\\QQ\\Bin\\QQScLauncher.exe', bundle: 'com.tencent.qq' },
  { app: '腾讯会议', aliases: ['騰訊會議', 'tencent meeting', 'wemeet'], relative: 'Tencent\\WeMeet\\wemeetapp.exe', bundle: 'com.tencent.meeting' },
  { app: 'Notion', aliases: ['notion'], localRelative: ['Programs\\Notion\\Notion.exe'], bundle: 'notion.id' },
  { app: 'Obsidian', aliases: ['obsidian'], localRelative: ['Programs\\obsidian\\Obsidian.exe'], bundle: 'md.obsidian' },
  { app: 'Figma', aliases: ['figma'], localRelative: ['Figma\\Figma.exe'], bundle: 'com.figma.Desktop' },
  { app: '剪映', aliases: ['剪映专业版', '剪映專業版', 'jianying', 'jianyingpro', 'capcut'], localRelative: ['JianyingPro\\Apps\\JianyingPro.exe', 'JianyingPro\\JianyingPro.exe'], bundle: 'com.lemon.lvpro' },
  { app: 'Slack', aliases: ['slack'], localRelative: ['slack\\slack.exe'], bundle: 'com.tinyspeck.slackmacgap' },
]

const BLOCKED_APPS = /^(?:cmd|conhost|powershell(?:_ise)?|pwsh|windowsterminal|windows terminal|wt|terminal|iterm2?|bash|zsh|sh|fish|csh|tcsh|ksh|dash|osascript|wscript|cscript|mshta|rundll32|regsvr32|certutil|bitsadmin|msiexec|regedit|reg|net|netsh|sc|schtasks|wmic|diskpart|format|fdisk|bcdedit|sfc|dism|takeown|icacls|cipher|shutdown|reboot|logoff|taskkill|kill|pkill|rm|sudo|su|doas|passwd|dscl|launchctl|open|xdg-open|loginwindow|securityagent|credentialuibroker|consent|uac|clarvy(?:desktop)?|openclaude(?:desktop)?|从简(?:桌面助手)?|终端|命令提示符|注册表编辑器|控制面板|磁盘管理|凭据管理器|1password|bitwarden|keepass(?:xc)?|lastpass|dashlane|enpass|keychain\s*access|钥匙串访问|密码管理器)$/i
const SAFE_APP_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()+&-]{0,71}$/u
const DISALLOWED_EXT = /\.(?:exe|bat|cmd|com|ps1|vbs|js|mjs|cjs|sh|app|dmg|pkg|msi|lnk|url|scr|pif|dll|sys|txt|md|doc|docx|xls|xlsx|ppt|pptx|pdf|csv|json|xml|html|htm|zip|rar|7z|png|jpg|jpeg|gif|mp4|mp3)$/i
const REVERSE_DNS = /^[a-z0-9-]+\.[a-z0-9-]+\.[a-z0-9.-]+$/i
const NON_APP_PHRASE = /^(?:打开|打開|启动|啟動|运行|不要|别|请|請|这个|那个|此|该|当前|它|文件|文档|网页|链接|open\s|launch\s|start\s)|(?:然后|接着|再点|再按|吗|嗎|\?|？)/iu
const SENSITIVE_APP_WORD = /(?:密码|密钥|私钥|口令|验证码|password|passcode|secret|^sk-)/i

const available = (row, platform) => platform === 'darwin' ? !!row.bundle
  : platform === 'win32' && !!(row.system || row.settings || row.explorer || row.relative || row.localRelative?.length || row.office)
const normalize = name => name.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
const findRow = (name, platform) => {
  const key = normalize(name)
  const matches = applications.filter(item => [item.app, ...item.aliases].some(label => normalize(label) === key))
  if (!matches.length) return { matched: false, row: null }
  return { matched: true, row: matches.find(item => available(item, platform)) ?? null }
}

function isSafeDynamicAppName(name) {
  if (typeof name !== 'string' || !name || name !== name.trim() || name.length > 72) return false
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(name) || !SAFE_APP_NAME.test(name)) return false
  if (/\s-/.test(name) || name.includes('..') || DISALLOWED_EXT.test(name) || REVERSE_DNS.test(name)) return false
  if (/^(?:__proto__|constructor|prototype)$/i.test(name)) return false
  if (BLOCKED_APPS.test(name) || NON_APP_PHRASE.test(name) || SENSITIVE_APP_WORD.test(name)) return false
  return true
}

function knownLaunchName(name, platform = process.platform) {
  if (typeof name !== 'string' || !name || name.length > 128 || /\p{Cc}/u.test(name)) return null
  if (!['win32', 'darwin'].includes(platform)) return null
  return findRow(name, platform).row?.app ?? null
}

// The native Computer tool passes a bare app name, not a shell command.
export function launchName(name, platform = process.platform) {
  if (typeof name !== 'string' || !name || name.length > 128 || /\p{Cc}/u.test(name)) return null
  if (!['win32', 'darwin'].includes(platform)) return null
  const trimmed = name.trim()
  const { matched, row } = findRow(trimmed, platform)
  if (matched) return row?.app ?? null
  return isSafeDynamicAppName(name) ? name : null
}

// A non-listed app can still be focused by exact name when already running.
// This never grants permission to launch by executable or process name.
export function matchesApp(name, processName, platform = process.platform) {
  if (typeof name !== 'string' || typeof processName !== 'string' || !name.trim() || !processName.trim()) return false
  const actual = platform === 'win32' ? processName.trim().replace(/\.exe$/i, '') : processName.trim()
  const canonical = knownLaunchName(name, platform)
  if (canonical) return canonical === knownLaunchName(actual, platform)
  return name.trim().toLowerCase() === actual.toLowerCase()
}

export function parseLaunch(text, platform = process.platform) {
  if (typeof text !== 'string' || text.length > 128 || /\p{Cc}/u.test(text)) return null
  const phrase = text.trim().replace(/[。！!.]$/u, '').trim()
  const match = /^(?:(?:请|請|麻烦)?(?:帮我|幫我|给我)?(?:打开|打開|启动|啟動|运行)(?:一下)?\s*|(?:please\s+)?(?:open|launch|start)\s+(?:the\s+)?)(.+)$/iu.exec(phrase)
  if (!match) return null
  const app = launchName(match[1].trim(), platform)
  return app ? { type: 'launch', app } : null
}

function windowsSystemRoot(env = process.env) {
  return /^[a-z]:\\Windows$/i.test(env.SystemRoot || '') ? env.SystemRoot : 'C:\\Windows'
}

function windowsTargets(row, env = process.env) {
  // Keep Windows' application search and the assistant's workspace cwd out of resolution.
  const root = windowsSystemRoot(env)
  if (row.system) return [[win32.join(root, 'System32', row.system), []]]
  if (row.settings || row.explorer) return [[win32.join(root, 'explorer.exe'), row.settings ? ['ms-settings:'] : []]]
  const drive = win32.parse(root).root
  const folders = ['Program Files', 'Program Files (x86)']
  const results = []
  if (row.localRelative?.length && /^[a-z]:\\/i.test(env.LOCALAPPDATA || '')) {
    for (const part of row.localRelative) results.push([win32.join(env.LOCALAPPDATA, part), []])
  }
  const parts = row.office
    ? [win32.join('Microsoft Office', 'root', 'Office16', row.office), win32.join('Microsoft Office', 'Office16', row.office)]
    : [row.relative, row.legacy].filter(Boolean)
  for (const part of parts) {
    for (const dir of folders) results.push([win32.join(drive, dir, part), []])
  }
  return results
}

function scanStartMenuShortcuts(dirs, targetKey, root) {
  const hits = []
  let visited = 0
  const stack = dirs.map(dir => ({ dir, depth: 0 }))
  while (stack.length && visited < 400 && hits.length < 4) {
    const { dir, depth } = stack.pop()
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (++visited > 400) break
      const full = win32.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < 3) stack.push({ dir: full, depth: depth + 1 })
        continue
      }
      if (!entry.isFile() || !/\.lnk$/i.test(entry.name)) continue
      const base = entry.name.slice(0, -4).trim()
      if (!base || /^uninstall\b|卸载/i.test(base) || BLOCKED_APPS.test(base)) continue
      if (normalize(base) === targetKey) hits.push([win32.join(root, 'explorer.exe'), [full]])
    }
  }
  return hits
}

function defaultDiscoverWindowsTargets(app, env = process.env) {
  const root = windowsSystemRoot(env)
  const key = normalize(app)
  const startMenuDirs = [
    env.APPDATA && /^[a-z]:\\/i.test(env.APPDATA) ? win32.join(env.APPDATA, 'Microsoft\\Windows\\Start Menu\\Programs') : '',
    env.ProgramData && /^[a-z]:\\/i.test(env.ProgramData) ? win32.join(env.ProgramData, 'Microsoft\\Windows\\Start Menu\\Programs') : '',
  ].filter(Boolean)
  const targets = scanStartMenuShortcuts(startMenuDirs, key, root)
  const installRoots = [
    env.LOCALAPPDATA && /^[a-z]:\\/i.test(env.LOCALAPPDATA) ? win32.join(env.LOCALAPPDATA, 'Programs') : '',
    env.ProgramFiles && /^[a-z]:\\/i.test(env.ProgramFiles) ? env.ProgramFiles : '',
    env['ProgramFiles(x86)'] && /^[a-z]:\\/i.test(env['ProgramFiles(x86)']) ? env['ProgramFiles(x86)'] : '',
  ].filter(Boolean)
  for (const base of installRoots) {
    let entries
    try { entries = readdirSync(base, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory() || normalize(entry.name) !== key) continue
      const dir = win32.join(base, entry.name)
      let files
      try { files = readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const file of files) {
        if (!file.isFile() || !/\.exe$/i.test(file.name)) continue
        const stem = file.name.slice(0, -4)
        if (BLOCKED_APPS.test(stem) || /^unins/i.test(stem)) continue
        if (normalize(stem) === key) targets.push([win32.join(dir, file.name), []])
      }
    }
  }
  return targets
}

function defaultResolveMacApp(app, macAppDirs) {
  const dirs = macAppDirs || ['/Applications', '/System/Applications', join(homedir(), 'Applications')]
  const key = normalize(app)
  for (const dir of dirs) {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!/\.app$/i.test(entry.name)) continue
      const base = entry.name.slice(0, -4)
      if (!BLOCKED_APPS.test(base) && normalize(base) === key) return join(dir, entry.name)
    }
  }
  return null
}

function launch(executable, args, platform, spawnProcess, signal) {
  const mac = platform === 'darwin'
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child = spawnProcess(executable, args, {
      cwd: mac ? '/' : win32.dirname(executable),
      shell: false, stdio: 'ignore', detached: !mac,
      // Cancel the macOS opener, never a desktop app already handed off to the user.
      ...(mac ? { signal, timeout: 8_000 } : {}),
    })
    child.once('error', reject)
    if (mac) {
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('PILOT_LAUNCH_FAILED')))
    } else {
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
    }
  })
}

export async function launchApp(app, {
  signal, platform = process.platform, spawnProcess = spawn, env = process.env,
  discoverWindowsTargets = defaultDiscoverWindowsTargets, macAppDirs,
} = {}) {
  const canonical = launchName(app, platform)
  if (!canonical) throw new Error('PILOT_UNKNOWN_APP')
  const { row } = findRow(canonical, platform)
  if (platform === 'darwin') {
    if (row) {
      await launch('/usr/bin/open', ['-b', row.bundle], platform, spawnProcess, signal)
      return { ok: true }
    }
    const appPath = defaultResolveMacApp(canonical, macAppDirs)
    try {
      await launch('/usr/bin/open', ['-a', appPath || canonical], platform, spawnProcess, signal)
      return { ok: true }
    } catch (error) {
      signal?.throwIfAborted()
      if (error?.message === 'PILOT_LAUNCH_FAILED') throw new Error('PILOT_APP_NOT_FOUND')
      throw new Error('PILOT_LAUNCH_FAILED')
    }
  }
  const knownTargets = row ? windowsTargets(row, env) : []
  const dynamicTargets = row ? (row.system || row.settings || row.explorer ? [] : discoverWindowsTargets(canonical, env))
    : discoverWindowsTargets(canonical, env)
  const targets = [...knownTargets, ...dynamicTargets]
  for (const [file, args] of targets) {
    signal?.throwIfAborted()
    try {
      await launch(file, args, platform, spawnProcess, signal)
      return { ok: true }
    } catch (error) {
      signal?.throwIfAborted()
      if (error.code !== 'ENOENT') throw new Error('PILOT_LAUNCH_FAILED')
    }
  }
  throw new Error('PILOT_APP_NOT_FOUND')
}
