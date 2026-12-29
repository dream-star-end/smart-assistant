import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { win32 } from 'node:path'
import test from 'node:test'
import { launchApp, launchName, matchesApp, parseLaunch } from '../src/pilot/launch.mjs'

function starter(platform, result = () => 0) {
  const calls = []
  const options = {
    platform,
    spawnProcess(file, args, opts) {
      const call = { file, args, opts }
      calls.push(call)
      const child = new EventEmitter()
      child.unref = () => { call.unref = true }
      queueMicrotask(() => {
        const code = result(calls.length)
        if (typeof code === 'string') return child.emit('error', Object.assign(new Error(), { code }))
        child.emit('spawn')
        if (platform === 'darwin') child.emit('exit', code)
      })
      return child
    },
  }
  return { calls, options }
}

test('Pilot launch parses whole natural language commands for the current OS', () => {
  for (const [phrase, app] of [
    ['请帮我打开一下 Excel。', 'Excel'], ['启动计算器！', '计算器'],
    ['Please open the Notepad', '记事本'], ['launch Microsoft Word', 'Word'],
    ['打开系统设置', '系统设置'], ['啟動記事本', '记事本'],
    ['打开ＰＰＴ', 'PowerPoint'], ['start Google Chrome', 'Chrome'],
  ]) assert.deepEqual(parseLaunch(phrase, 'win32'), { type: 'launch', app })
  assert.equal(parseLaunch('打开记事本', 'darwin').app, '文本编辑')
  assert.equal(parseLaunch('打开 Safari', 'darwin').app, 'Safari')
  assert.equal(parseLaunch('打开 Safari', 'win32'), null)
  assert.equal(parseLaunch('打开计算器', 'linux'), null)
})

test('Pilot launch rejects partials, compound commands, URLs, filenames, and arbitrary app identifiers', async () => {
  for (const phrase of [
    'Excel', '打开这个文件', '打开 Excel 然后新建', '不要打开记事本', '打开 Excel 吗？', '打开 Excel.xlsx',
    'open chrome --incognito', 'open https://example.com', 'launch chrome\nstart calc', 'start C:\\Windows\\notepad.exe',
    '打开 cmd', '打开终端', 'open com.apple.finder', 'openCalculator', '打开./Excel', null, {},
  ]) assert.equal(parseLaunch(phrase, 'win32'), null, String(phrase))
  const { options, calls } = starter('darwin')
  for (const app of ['com.apple.TextEdit', 'open', '/usr/bin/open', 'Excel;ls', '__proto__', {}]) {
    await assert.rejects(launchApp(app, options), /PILOT_UNKNOWN_APP/)
  }
  assert.equal(calls.length, 0)
})

test('Computer names resolve process aliases without accepting paths or arbitrary launch targets', () => {
  for (const [app, processName] of [
    ['Excel', 'EXCEL.EXE'], ['Word', 'WINWORD'], ['PPT', 'POWERPNT'], ['资源管理器', 'explorer'],
    ['微信', 'WeChat'], ['微信', 'Weixin'], ['Edge', 'msedge'], ['系统设置', 'SystemSettings'],
    ['画图', 'mspaint'], ['任务管理器', 'Taskmgr'], ['记事本', 'notepad'],
  ]) assert.equal(matchesApp(app, processName, 'win32'), true, app)
  assert.equal(matchesApp('记事本', 'TextEdit', 'darwin'), true)
  assert.equal(matchesApp('Custom Editor', 'custom editor', 'win32'), true)
  assert.equal(matchesApp('Custom Editor', 'custom editor pro', 'win32'), false)
  assert.equal(matchesApp('Custom Editor', 'CustomEditor', 'win32'), false)
  assert.equal(matchesApp('Chrome', 'Chrome helper', 'darwin'), false)
  assert.equal(matchesApp('Excel', 'Foo Excel', 'win32'), false)
  assert.equal(launchName('Microsoft Edge', 'darwin'), 'Edge')
  assert.equal(launchName('WeChat', 'win32'), '微信')
  assert.equal(launchName('VS Code', 'win32'), 'Visual Studio Code')
  assert.equal(launchName('飞书', 'darwin'), '飞书')
  assert.equal(launchName('钉钉', 'win32'), '钉钉')
  assert.equal(launchName('Custom Editor', 'win32'), 'Custom Editor')
  assert.equal(launchName('Sublime Text', 'darwin'), 'Sublime Text')
  for (const name of ['msedge.exe', '打开微信', 'Excel --version', 'Excel\n', 'chrome:settings', '../firefox', 'cmd', 'powershell', '1Password', 'diskpart', null]) {
    assert.equal(launchName(name, 'win32'), null, String(name))
  }
})

test('Windows WeChat fallback visits only fixed Program Files locations and never sends launch arguments', async () => {
  const { options, calls } = starter('win32', n => n < 3 ? 'ENOENT' : 0)
  await launchApp('微信', options)
  assert.deepEqual(calls.map(c => win32.basename(c.file)), ['Weixin.exe', 'Weixin.exe', 'WeChat.exe'])
  for (const { file, args, opts } of calls) {
    assert.match(file, /^[A-Za-z]:\\Program Files( \(x86\))?\\Tencent\\/)
    assert.deepEqual(args, [])
    assert.equal(opts.shell, false)
  }
})

test('Pilot Windows starts only fixed absolute executables, with no shell or workspace cwd', async () => {
  const { options, calls } = starter('win32')
  for (const app of ['计算器', '记事本', '系统设置', 'Excel', 'Chrome']) {
    assert.deepEqual(await launchApp(app, options), { ok: true })
  }
  assert.deepEqual(calls.map(c => win32.basename(c.file)), ['calc.exe', 'notepad.exe', 'explorer.exe', 'EXCEL.EXE', 'chrome.exe'])
  assert.deepEqual(calls.map(c => c.args), [[], [], ['ms-settings:'], [], []])
  for (const { file, opts, unref } of calls) {
    assert.equal(win32.isAbsolute(file), true)
    assert.equal(opts.cwd, win32.dirname(file))
    assert.equal(opts.shell, false)
    assert.equal(unref, true)
  }
})

test('Pilot Office checks x86 only if missing; a denial or cancelled request does not start a second process', async () => {
  const office = starter('win32', n => n === 1 ? 'ENOENT' : 0)
  await launchApp('Excel', office.options)
  assert.match(office.calls[1].file, /Program Files \(x86\).*EXCEL\.EXE/)
  const blocked = starter('win32', () => 'EACCES')
  await assert.rejects(launchApp('Word', blocked.options), /PILOT_LAUNCH_FAILED/)
  assert.equal(blocked.calls.length, 1)
  await assert.rejects(launchApp('Word', { ...blocked.options, signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(blocked.calls.length, 1)
  const missing = starter('win32', () => 'ENOENT')
  await assert.rejects(launchApp('记事本', missing.options), /PILOT_APP_NOT_FOUND/)
})

test('Pilot macOS uses bundle ID via absolute open and checks exit before claiming success', async () => {
  const { options, calls } = starter('darwin', n => n === 1 ? 0 : 1)
  assert.deepEqual(await launchApp('计算器', options), { ok: true })
  assert.equal(calls[0].file, '/usr/bin/open')
  assert.deepEqual(calls[0].args, ['-b', 'com.apple.calculator'])
  assert.equal(calls[0].opts.shell, false)
  await assert.rejects(launchApp('Excel', options), /PILOT_LAUNCH_FAILED/)
})

test('launchApp supports VS Code, Feishu, DingTalk and dynamic installed apps on Windows and macOS', async () => {
  const win = starter('win32')
  const env = { SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local' }
  assert.deepEqual(await launchApp('VS Code', { ...win.options, env }), { ok: true })
  assert.equal(win.calls[0].file, 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe')
  assert.equal(win.calls[0].opts.shell, false)

  assert.deepEqual(await launchApp('飞书', { ...win.options, env }), { ok: true })
  assert.equal(win.calls[1].file, 'C:\\Users\\Alice\\AppData\\Local\\Feishu\\Feishu.exe')

  assert.deepEqual(await launchApp('Custom Editor', {
    ...win.options,
    env,
    discoverWindowsTargets: name => name === 'Custom Editor'
      ? [['C:\\Windows\\explorer.exe', ['C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Custom Editor.lnk']]]
      : [],
  }), { ok: true })
  assert.equal(win.calls[2].file, 'C:\\Windows\\explorer.exe')
  assert.deepEqual(win.calls[2].args, ['C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Custom Editor.lnk'])

  const mac = starter('darwin', n => n === 1 ? 0 : 1)
  assert.deepEqual(await launchApp('Sublime Text', { ...mac.options, macAppDirs: [] }), { ok: true })
  assert.equal(mac.calls[0].file, '/usr/bin/open')
  assert.deepEqual(mac.calls[0].args, ['-a', 'Sublime Text'])
  await assert.rejects(launchApp('Missing App', { ...mac.options, macAppDirs: [] }), /PILOT_APP_NOT_FOUND/)
})

