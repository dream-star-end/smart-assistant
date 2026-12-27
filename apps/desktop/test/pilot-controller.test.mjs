import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { createPilotController } from '../src/pilot/controller.mjs'
import { BAR_URL, OVERLAY_URL, PILOT_ORIGIN, pilotResponse } from '../src/pilot/assets.mjs'
import { buildApplicationMenuTemplate, buildMoreMenuTemplate } from '../src/desktop-menu.mjs'
import { buildTrayMenuTemplate } from '../src/desktop-tray.mjs'
import { pilotLimit } from '../src/pilot/limits.mjs'

function fixture(t, overrides = {}) {
  const windows = [], hotkeys = new Map(), actions = []
  const monitor = { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 } }
  monitor.workArea = monitor.bounds
  const partition = {
    protocol: { handle(scheme, handler) { assert.equal(scheme, 'app'); assert.equal(handler, pilotResponse) } },
    setPermissionCheckHandler(f) { this.check = f },
    setPermissionRequestHandler(f) { this.request = f },
    setDisplayMediaRequestHandler() {}, setDevicePermissionHandler() {},
  }
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.msgs = []
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {}, send: (channel, payload) => this.msgs.push([channel, payload]),
        getURL: () => this.webContents.mainFrame.url,
      })
      windows.push(this)
    }
    setMenu() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents(value) { this.ignored = value }
    async loadURL(url) { this.webContents.mainFrame = { url } }
    isFocused() { return false }
    isVisible() { return this.visible }
    isDestroyed() { return !!this.destroyed }
    showInactive() { this.visible = true }
    show() { this.visible = true; this.focused = true }
    destroy() { this.destroyed = true; this.emit('closed') }
    getBounds() { return this.options }
    setBounds(rect) { this.options = rect }
  }
  const electron = {
    BrowserWindow, ipcMain: new EventEmitter(), powerMonitor: new EventEmitter(),
    screen: Object.assign(new EventEmitter(), {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => monitor,
      getAllDisplays: () => [monitor], getDisplayMatching: () => monitor, screenToDipPoint: p => p, dipToScreenPoint: p => p,
    }),
    globalShortcut: {
      register(key, fn) { hotkeys.set(key, fn); return true },
      unregister(key) { hotkeys.delete(key) },
    },
    session: { fromPartition: () => partition }, dialog: { showErrorBox: assert.fail },
  }
  const pilot = createPilotController(electron, {
    getAuth: async () => null,
    onSubmit: async input => {
      actions.push(input)
      return { status: 'sent' }
    },
    ...overrides,
  })
  t.after(() => pilot.dispose())
  const send = (window, ...args) => {
    const sender = window.webContents
    electron.ipcMain.emit('pilot:action', { sender, senderFrame: sender.mainFrame }, ...args)
  }
  return { pilot, hotkeys, windows, send, actions, partition, electron }
}

test('menu, tray, quick menu and the shortcut share a singleton bar; lifecycle disposes layers', async t => {
  const { pilot, windows, hotkeys, send, electron } = fixture(t)
  const opts = { actions: { openPilot: pilot.open, pilotShortcut: true } }
  for (const target of [
    buildApplicationMenuTemplate(opts).flatMap(r => r.submenu).find(i => i.id === 'open-pilot'),
    buildMoreMenuTemplate(opts).find(i => i.id === 'open-pilot'),
    buildTrayMenuTemplate({ onOpenPilot: pilot.open }).find(i => i.label?.includes('Pilot') || i.label?.includes('桌面助手')),
  ]) target.click()
  await tick()
  assert.equal(windows.length, 1)
  const bar = windows[0]
  assert.equal(bar.webContents.getURL(), BAR_URL)
  assert.equal(bar.options.webPreferences.sandbox, true)
  assert.equal(bar.options.webPreferences.nodeIntegration, false)
  assert.equal(bar.visible, true)
  assert.equal(bar.focused, true)
  assert.equal(hotkeys.size, 1, 'main owns the global stop shortcut')
  pilot.paint([{ x: 1, y: 10, width: 40, height: 22, kind: 'number', label: '1' }])
  await tick()
  assert.equal(windows[1].webContents.getURL(), OVERLAY_URL)
  assert.equal(windows[1].ignored, true)
  assert.equal(windows[1].msgs.at(-1)[1].marks[0].label, '1')
  pilot.stop()
  assert.equal(windows[1].destroyed, true)
  electron.powerMonitor.emit('lock-screen')
  assert.equal(bar.destroyed, true)
  hotkeys.get('CommandOrControl+Shift+Space')()
  await tick()
  assert.equal(windows.length, 3)
  pilot.dispose()
  assert.equal(hotkeys.size, 0)
  assert.equal(electron.ipcMain.listenerCount('pilot:action'), 0)
})

test('only the current bar main frame can act or request a microphone', async t => {
  const { pilot, windows, partition, electron, actions, send } = fixture(t)
  pilot.open()
  await tick()
  const bar = windows[0], wc = bar.webContents
  const grant = mediaTypes => {
    let result
    partition.request(wc, 'media', value => { result = value }, { isMainFrame: true, mediaTypes })
    return result
  }
  assert.equal(grant(['audio']), true)
  assert.equal(grant(['audio', 'video']), false)
  assert.equal(partition.check(wc, 'media', PILOT_ORIGIN, { mediaType: 'audio' }), true)
  electron.ipcMain.emit('pilot:action', { sender: wc, senderFrame: { url: BAR_URL } }, 'send', '点击设置')
  pilot.paint([{ x: 1, y: 10, width: 40, height: 22, kind: 'circle', label: '设置' }])
  await tick()
  send(windows[1], 'send', '点击设置')
  await tick()
  assert.equal(actions.length, 0)
  send(bar, 'send', '点击设置')
  await tick()
  assert.deepEqual(actions, [{ text: '点击设置', intent: 'act' }])
  assert.ok(bar.destroyed)
  send(bar, 'close')
  send(bar, 'send', '点击设置')
  await tick()
  assert.equal(grant(['audio']), false)
  assert.equal(actions.length, 1)
})

test('no private module or other method in the ephemeral UI asset protocol', async () => {
  for (const path of ['../voice.mjs', 'planner.mjs', 'ui/../preload.cjs', 'ui/bar.html?x']) {
    assert.equal((await pilotResponse({ method: 'GET', url: PILOT_ORIGIN + '/' + path })).status, 404)
  }
  assert.equal((await pilotResponse({ method: 'POST', url: BAR_URL })).status, 404)
  assert.equal(pilotLimit('desktop.pilot.voice.pending_bytes'), 1024 * 1024)
  assert.throws(() => pilotLimit('missing'))
})

test('display metric changes and display removal smoothly relocate Pilot without destroying active sessions', async t => {
  const { pilot, windows, electron } = fixture(t)
  pilot.open()
  await tick()
  electron.screen.emit('display-metrics-changed', {}, {}, ['workArea'])
  assert.ok(!windows[0].destroyed)
  electron.screen.emit('display-metrics-changed', {}, {}, ['scaleFactor'])
  assert.ok(!windows[0].destroyed)
  electron.screen.emit('display-removed')
  assert.ok(!windows[0].destroyed)
  pilot.dispose()
  assert.equal(electron.screen.listenerCount('display-metrics-changed'), 0)
  assert.equal(electron.screen.listenerCount('display-removed'), 0)
})

const last = bar => bar.msgs.filter(([channel]) => channel === 'pilot:state').at(-1)[1]
const wake = 'CommandOrControl+Shift+Space'

test('the bar never inspects a foreground app, invokes its own planner or sends to a replacement account', async t => {
  const owner = {}
  let page = owner
  const calls = []
  const { pilot, windows, send, hotkeys } = fixture(t, {
    getOwner: () => page,
    getAuth: assert.fail, getRoot: assert.fail, createDriver: assert.fail,
    createPlanner: assert.fail, createDecision: assert.fail,
    onSubmit: async (input, signal, origin) => {
      calls.push({ input, signal, origin })
      return { status: 'rejected', message: '登录已变更，请关闭后重开。' }
    },
  })
  hotkeys.get(wake)()
  await tick()
  const bar = windows[0]
  assert.equal(last(bar).phase, 'idle')
  page = {}
  pilot.open()
  for (const [op, arg] of [['mode', 'legacy'], ['model', 'unused'], ['select', '1'], ['continuous', true],
    ['forget', 'example'], ['send', true], ['send', '  '], ['send', '字'.repeat(4097)]]) send(bar, op, arg)
  assert.equal(calls.length, 0)
  assert.equal(last(bar).phase, 'error')
  send(bar, 'send', '  打开计算器  ')
  send(bar, 'send', '打开计算器')
  await tick()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].origin, owner)
  assert.equal(calls[0].signal.aborted, false)
  assert.deepEqual(calls[0].input, { text: '打开计算器', intent: 'act' })
  assert.equal(last(bar).phase, 'error')
  assert.equal(last(bar).message, '登录已变更，请关闭后重开。')
  assert.equal('model' in last(bar), false)
  assert.equal('agent' in last(bar), false)
  assert.equal('owner' in last(bar), false)
  assert.ok(!bar.destroyed)
  send(bar, 'close')
  pilot.open()
  await tick()
  send(windows[1], 'send', '切到表格')
  await tick()
  assert.equal(calls.at(-1).origin, page)
})

test('ordinary text, old commands and instructions all go to the same conversation with no local fallback', async t => {
  const seen = []
  const { pilot, windows, send } = fixture(t, {
    onSubmit: input => {
      seen.push(input.text)
      return { status: 'staged', message: '请在对话中确认' }
    },
  })
  for (const text of ['显示编号', '执行流程「打开」', '只指引我如何导出 PDF', '取消选中', '帮我整理\n这份表格', '文'.repeat(4096)]) {
    pilot.open()
    await tick()
    const bar = windows.at(-1)
    send(bar, 'send', text)
    await tick()
    assert.equal(seen.at(-1), text)
    assert.ok(bar.destroyed)
    assert.equal(bar.msgs.some(([, s]) => s?.phase === 'done'), false)
  }
})

test('handoff is single-flight, typed stop and Esc signal main, main-initiated stop never recurses', async t => {
  const pending = []
  let stops = 0
  const { pilot, windows, send, hotkeys } = fixture(t, {
    onSubmit: (input, signal) => new Promise(resolve => pending.push({ signal, resolve })),
    onStop: () => { stops++; pilot.stop() },
  })
  pilot.open()
  await tick()
  const bar = windows[0]
  send(bar, 'send', '教我用表格')
  send(bar, 'send', '下一步')
  hotkeys.get(wake)()
  assert.equal(last(bar).phase, 'sending')
  assert.equal(pending.length, 1)
  send(bar, 'stop')
  assert.equal(stops, 1)
  assert.equal(pending[0].signal.aborted, true)
  assert.match(last(bar).message, /请先检查对话/)
  send(bar, 'send', '下一步')
  pending[0].resolve({ status: 'sent' })
  await tick()
  assert.equal(last(bar).phase, 'sending')
  assert.ok(!bar.destroyed)
  pilot.stop()
  assert.equal(stops, 1)
  assert.ok(pending[1].signal.aborted)
  send(bar, 'send', '等等，我自己来')
  assert.equal(stops, 2)
  assert.equal(pending.length, 2)
  send(bar, 'send', '打开 Excel')
  pilot.close()
  pending[2].resolve({ status: 'sent' })
  assert.ok(pending[2].signal.aborted)
  pilot.open()
  await tick()
  assert.ok(!windows.at(-1).destroyed)
})

test('unknown or rejected handoff does not retry, invent a result, or expose a main-process exception', async t => {
  let attempted = 0
  const { pilot, windows, send } = fixture(t, {
    onSubmit: () => {
      if (++attempted === 1) throw Error('sensitive detail')
      return { status: 'done', message: '已完成' }
    },
  })
  pilot.open()
  await tick()
  const bar = windows[0]
  for (let i = 1; i <= 2; i++) {
    send(bar, 'send', '查看便签')
    await tick()
    assert.equal(attempted, i)
    assert.equal(last(bar).phase, 'error')
    assert.match(last(bar).message, /请先检查对话/)
    assert.doesNotMatch(last(bar).message, /已完成|sensitive/)
    assert.ok(!bar.destroyed)
  }
})

test('lock, suspend, renderer failure and close abort voice and outstanding work without resubmitting', async t => {
  let endAuth
  const { pilot, windows, send, electron } = fixture(t, {
    getAuth: () => new Promise(r => { endAuth = r }),
  })
  for (const reason of ['suspend', 'lock-screen', 'render-process-gone', 'close']) {
    pilot.open()
    await tick()
    const bar = windows.at(-1)
    send(bar, 'voice')
    assert.ok(bar.msgs.some(([event, value]) => event === 'pilot:recorder' && value === 'start'))
    if (reason === 'close') send(bar, 'close')
    else if (reason === 'render-process-gone') bar.webContents.emit(reason)
    else electron.powerMonitor.emit(reason)
    endAuth(null)
    await tick()
    assert.ok(bar.destroyed)
    assert.ok(bar.msgs.some(([event, value]) => event === 'pilot:recorder' && value === 'cancel'))
  }
})

function voiceFixture(t, overrides = {}) {
  let callbacks
  const events = []
  const fixtureData = fixture(t, {
    createVoice: c => {
      callbacks = c
      return {
        start() { events.push('start') },
        stop() { events.push('finish'); c.onProcessing() },
        audio(v) { events.push(v) },
        cancel() { events.push('cancel') },
        dispose() { events.push('dispose') },
      }
    }, ...overrides,
  })
  return { ...fixtureData, events, speech: () => callbacks }
}

test('a shortcut opens without a microphone; explicit finish sends the exact ASR final once, not a preview', async t => {
  const { hotkeys, speech, events, windows, send, actions } = voiceFixture(t)
  hotkeys.get(wake)()
  await tick()
  const bar = windows[0]
  assert.deepEqual(events, [])
  hotkeys.get(wake)()
  assert.equal(last(bar).phase, 'listening')
  speech().onLevel(0.76)
  speech().onPartial('打开记')
  assert.equal(last(bar).transcript, '打开记')
  assert.equal(actions.length, 0)
  send(bar, 'audio', 'chunk')
  hotkeys.get(wake)()
  hotkeys.get(wake)()
  assert.equal(last(bar).phase, 'transcribing')
  assert.deepEqual(events, ['start', 'chunk', 'finish'])
  assert.equal(actions.length, 0)
  speech().onFinal('打开记事本')
  speech().onFinal('重复终稿')
  await tick()
  assert.deepEqual(actions, [{ text: '打开记事本', intent: 'act' }])
  assert.ok(bar.destroyed)
})

test('automatic silence creates an editable transcript, never a submit; new audio must not overwrite an existing draft', async t => {
  const { pilot, hotkeys, speech, events, windows, send, actions } = voiceFixture(t)
  pilot.open()
  await tick()
  const bar = windows[0]
  send(bar, 'voice')
  speech().onProcessing()
  speech().onFinal('我想修改')
  assert.equal(last(bar).draft, '我想修改')
  assert.equal(actions.length, 0)
  pilot.setTheme('dark')
  assert.equal(last(bar).draft, undefined)
  hotkeys.get(wake)()
  assert.match(last(bar).message, /草稿/)
  assert.deepEqual(events, ['start'])
  send(bar, 'editing', false)
  hotkeys.get(wake)()
  assert.deepEqual(events, ['start', 'start'])
  speech().onError('没有听清，请再说一遍')
  assert.equal(last(bar).phase, 'error')
  send(bar, 'send', '我想修改表头')
  await tick()
  assert.deepEqual(actions, [{ text: '我想修改表头', intent: 'act' }])
})

test('voice stop preempts listening and prevents a stale final from submitting', async t => {
  let stops = 0
  const { pilot, speech, events, windows, send, actions } = voiceFixture(t, { onStop() { stops++ } })
  pilot.open()
  await tick()
  send(windows[0], 'voice')
  speech().onPartial('停一下')
  assert.equal(stops, 1)
  assert.deepEqual(events, ['start', 'cancel'])
  speech().onFinal('打开表格')
  assert.equal(actions.length, 0)
})

test('failed voice submission returns an editable transcript; stop during transcription discards a late reply', async t => {
  const { pilot, speech, windows, send } = voiceFixture(t, { onSubmit: async () => ({ status: 'rejected', message: '请重开' }) })
  pilot.open()
  await tick()
  const bar = windows[0]
  send(bar, 'voice')
  send(bar, 'voice')
  pilot.stop()
  speech().onFinal('不要提交')
  assert.equal(last(bar).draft, undefined)
  send(bar, 'voice')
  send(bar, 'voice')
  speech().onFinal('重新打开表格')
  await tick()
  assert.equal(last(bar).phase, 'error')
  assert.equal(last(bar).message, '请重开')
  assert.deepEqual(bar.msgs.map(([,v]) => v?.draft).filter(Boolean), ['重新打开表格'])
  assert.ok(!bar.destroyed)
})

test('marking through Computer is independent of shortcut input, never interactive and cleared on relocation/stop', async t => {
  const { pilot, windows, electron, send, actions } = fixture(t)
  const marker = [{ x: 1, y: 10, width: 40, height: 22, kind: 'circle', label: '设置' }]
  pilot.paint(marker)
  await tick()
  const layer = windows[0]
  assert.equal(layer.webContents.getURL(), OVERLAY_URL)
  assert.equal(layer.options.focusable, false)
  assert.equal(layer.ignored, true)
  send(layer, 'send', '打开设置')
  assert.equal(actions.length, 0)
  pilot.setTheme('dark')
  assert.equal(layer.msgs.at(-1)[1].theme, 'dark')
  pilot.open()
  await tick()
  assert.equal(last(windows[1]).theme, 'dark')
  electron.screen.emit('display-removed')
  assert.ok(layer.destroyed)
  pilot.paint(marker)
  await tick()
  pilot.stop()
  assert.ok(windows[2].destroyed)
  pilot.dispose()
  pilot.paint(marker)
  assert.equal(windows.length, 3)
})
