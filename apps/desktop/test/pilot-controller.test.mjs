import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { createPilotController } from '../src/pilot/controller.mjs'
import { BAR_URL, OVERLAY_URL, PILOT_ORIGIN, pilotResponse } from '../src/pilot/assets.mjs'
import { buildApplicationMenuTemplate, buildMoreMenuTemplate } from '../src/desktop-menu.mjs'
import { buildTrayMenuTemplate } from '../src/desktop-tray.mjs'
import { pilotLimit } from '../src/pilot/limits.mjs'

function fixture(t) {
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
    destroy() { this.destroyed = true; this.emit('closed') }
    getBounds() { return this.options }
    setBounds(rect) { this.options = rect }
  }
  const electron = {
    BrowserWindow, ipcMain: new EventEmitter(), powerMonitor: new EventEmitter(),
    screen: Object.assign(new EventEmitter(), {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => monitor,
      getAllDisplays: () => [monitor], getDisplayMatching: () => monitor, screenToDipPoint: p => p,
    }),
    globalShortcut: {
      register(key, fn) { hotkeys.set(key, fn); return true },
      unregister(key) { hotkeys.delete(key) },
    },
    session: { fromPartition: () => partition }, dialog: { showErrorBox: assert.fail },
  }
  const pilot = createPilotController(electron, {
    getAuth: async () => null,
    createDriver: () => ({
      observe: async () => ({
        window: { id: 'editor', app: '编辑器' }, windows: [],
        controls: [{ id: 'x', name: '设置', role: 'button', x: 1, y: 10, width: 40, height: 22 }],
      }),
      act: async a => { actions.push(a); return { ok: true } },
      stop() {}, dispose() {},
    }),
    getRoot: () => 'test-fixture-no-workflows',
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
    buildTrayMenuTemplate({ onOpenPilot: pilot.open }).find(i => i.label?.includes('Pilot')),
  ]) target.click()
  await tick()
  assert.equal(windows.length, 1)
  const bar = windows[0]
  assert.equal(bar.webContents.getURL(), BAR_URL)
  assert.equal(bar.options.webPreferences.sandbox, true)
  assert.equal(bar.options.webPreferences.nodeIntegration, false)
  assert.equal(bar.visible, true)
  send(bar, 'send', '显示编号')
  await tick()
  assert.equal(windows[1].webContents.getURL(), OVERLAY_URL)
  assert.equal(windows[1].ignored, true)
  assert.equal(windows[1].msgs.at(-1)[1].marks[0].label, '1')
  hotkeys.get('CommandOrControl+Alt+.')()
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
  send(bar, 'send', '圈出设置')
  await tick()
  send(windows[1], 'send', '点击设置')
  await tick()
  assert.equal(actions.length, 0)
  send(bar, 'send', '点击设置')
  await tick()
  assert.equal(actions[0].targetId, 'x')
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

test('changing only the panel work area does not dismiss Pilot; coordinate changes and disposal still clean up', async t => {
  const { pilot, windows, electron } = fixture(t)
  pilot.open()
  await tick()
  electron.screen.emit('display-metrics-changed', {}, {}, ['workArea'])
  assert.ok(!windows[0].destroyed)
  electron.screen.emit('display-metrics-changed', {}, {}, ['scaleFactor'])
  assert.ok(windows[0].destroyed)
  pilot.dispose()
  assert.equal(electron.screen.listenerCount('display-metrics-changed'), 0)
})

test('explicit agent mode bypasses local rules and cannot silently fall back when offline',async t=>{
  const {pilot,windows,send,actions}=fixture(t)
  pilot.open()
  await tick()
  const bar=windows[0]
  send(bar,'mode','agent')
  send(bar,'send','点击设置')
  for(let i=0;i<30 && bar.msgs.at(-1)[1].phase!=='error';i++) await new Promise(r=>setTimeout(r,5))
  assert.equal(bar.msgs.at(-1)[1].agent,true)
  assert.equal(bar.msgs.at(-1)[1].phase,'error')
  assert.equal(actions.length,0)
  send(bar,'mode','legacy')
  send(bar,'send','点击设置')
  await tick()
  assert.equal(actions.length,1)
})
