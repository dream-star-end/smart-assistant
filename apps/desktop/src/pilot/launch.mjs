// Resolve a whole spoken phrase to a canonical application. Never interpret a path,
// document, URL, argument or command line as an application name.
import { spawn } from 'node:child_process'
import { win32 } from 'node:path'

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
]

const available = (row, platform) => platform === 'darwin' ? !!row.bundle
  : platform === 'win32' && !!(row.system || row.settings || row.explorer || row.relative || row.office)
const normalize = name => name.normalize('NFKC').toLowerCase().replace(/\s+/g, '')

// The native Computer tool passes a bare app name, not a shell command.
export function launchName(name, platform = process.platform) {
  if (typeof name !== 'string' || !name || name.length > 128 || /\p{Cc}/u.test(name)) return null
  const key = normalize(name)
  return applications.find(item => available(item, platform)
    && [item.app, ...item.aliases].some(label => normalize(label) === key))?.app ?? null
}

// A non-listed app can still be focused by exact name when already running.
// This never grants permission to launch by executable or process name.
export function matchesApp(name, processName, platform = process.platform) {
  if (typeof name !== 'string' || typeof processName !== 'string' || !name.trim() || !processName.trim()) return false
  const actual = platform === 'win32' ? processName.trim().replace(/\.exe$/i, '') : processName.trim()
  const canonical = launchName(name, platform)
  return canonical ? canonical === launchName(actual, platform)
    : name.trim().toLowerCase() === actual.toLowerCase()
}

export function parseLaunch(text, platform = process.platform) {
  if (typeof text !== 'string' || text.length > 128 || /\p{Cc}/u.test(text)) return null
  const phrase = text.trim().replace(/[。！!.]$/u, '').trim()
  const match = /^(?:(?:请|請|麻烦)?(?:帮我|幫我|给我)?(?:打开|打開|启动|啟動|运行)(?:一下)?\s*|(?:please\s+)?(?:open|launch|start)\s+(?:the\s+)?)(.+)$/iu.exec(phrase)
  if (!match) return null
  const app = launchName(match[1], platform)
  return app ? { type: 'launch', app } : null
}

function windowsTargets(row) {
  // Keep Windows' application search and the assistant's workspace cwd out of resolution.
  const root = /^[a-z]:\\Windows$/i.test(process.env.SystemRoot) ? process.env.SystemRoot : 'C:\\Windows'
  if (row.system) return [[win32.join(root, 'System32', row.system), []]]
  if (row.settings || row.explorer) return [[win32.join(root, 'explorer.exe'), row.settings ? ['ms-settings:'] : []]]
  const drive = win32.parse(root).root
  const folders = ['Program Files', 'Program Files (x86)']
  const parts = row.office
    ? [win32.join('Microsoft Office', 'root', 'Office16', row.office), win32.join('Microsoft Office', 'Office16', row.office)]
    : [row.relative, row.legacy].filter(Boolean)
  return parts.flatMap(part => folders.map(dir => [win32.join(drive, dir, part), []]))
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

export async function launchApp(app, { signal, platform = process.platform, spawnProcess = spawn } = {}) {
  const row = applications.find(item => item.app === app && available(item, platform))
  if (!row) throw new Error('PILOT_UNKNOWN_APP')
  const targets = platform === 'darwin' ? [['/usr/bin/open', ['-b', row.bundle]]] : windowsTargets(row)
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
