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
    createDriver: () => ({
      observe: async () => ({
        window: { id: 'editor', app: '编辑器' }, windows: [],
        controls: [{ id: 'x', name: '设置', role: 'button', x: 1, y: 10, width: 40, height: 22 }],
      }),
      act: async a => { actions.push(a); return { ok: true } },
      stop() {}, dispose() {},
    }),
    getRoot: () => 'test-fixture-no-workflows',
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

const helium = 'antigravity-gemini-helium'
const astra = 'gpt-6.3-astra'
const answer = op => ({
  proposal: { message:'选择目标', steps:[op] },
  usage: { input:1, output:1, reasoning:0, cached:0 },
})
async function waitFor(fn) {
  for (let i=0; i<100 && !fn(); i++) await new Promise(r=>setTimeout(r,5))
  assert.ok(fn(), 'expected Pilot event was not observed')
}

test('only valid trusted model changes take effect in agent modes; switching aborts the active lease and forgets the old task', async t => {
  const requests=[]
  let release
  const {pilot,windows,send,actions,electron}=fixture(t, {
    createDecision:({model})=>async(frame,signal)=>{
      requests.push({model,frame,signal})
      if (requests.length===1) return new Promise(r=>{ release=r })
      return answer({op:'ask'})
    },
  })
  pilot.open()
  await tick()
  const bar=windows[0]
  const state=()=>bar.msgs.filter(([event])=>event==='pilot:state').at(-1)[1]
  send(bar,'model',helium)
  assert.equal(state().model,astra)
  send(bar,'mode','agent')
  for (const forged of ['gemini-helium-high', 'antigravity-gemini-helium-remote', {}, null]) {
    send(bar,'model',forged)
    assert.equal(state().model,astra)
  }
  electron.ipcMain.emit('pilot:action',{sender:bar.webContents,senderFrame:{url:BAR_URL}},'model',helium)
  assert.equal(state().model,astra)
  send(bar,'send','点击设置')
  await waitFor(()=>!!release)
  assert.equal(requests[0].model,astra)
  send(bar,'model',astra)
  assert.equal(requests[0].signal.aborted,false)
  send(bar,'model',helium)
  assert.equal(requests[0].signal.aborted,true)
  assert.equal(state().model,helium)
  assert.equal(state().goal,'')
  assert.equal(state().progress,null)
  release(answer({op:'click',ref:'c1'}))
  await tick()
  assert.equal(state().phase,'idle')
  assert.equal(actions.length,0)
  send(bar,'send','继续')
  await waitFor(()=>state().canContinue)
  assert.equal(requests[1].model,helium)
  assert.notEqual(requests[1].frame.task,requests[0].frame.task)
  assert.equal(requests[1].frame.goal,'继续')
  send(bar,'model',astra)
  send(bar,'send','改成另一个')
  await waitFor(()=>state().canContinue)
  assert.equal(requests[2].model,astra)
  assert.equal(requests[2].frame.goal,'改成另一个')
  assert.notEqual(requests[2].frame.task,requests[1].frame.task)
  send(bar,'mode','guide')
  send(bar,'model',helium)
  send(bar,'send','标注设置')
  await waitFor(()=>state().canContinue)
  assert.equal(requests[3].frame.mode,'guide')
  assert.equal(requests[3].model,helium)
  send(bar,'close')
  pilot.open()
  await tick()
  assert.equal(windows.at(-1).msgs.at(-1)[1].model,astra)
})

test('model switch cancels continuous voice and new screenshot consent names the selected provider',async t=>{
  let finishAuth
  const {pilot,windows,send,electron}=fixture(t,{
    getAuth:()=>new Promise(resolve=>{finishAuth=resolve}),
    createDecision:()=>async()=>answer({op:'inspect'}),
    createDriver:()=>({
      observe:()=>({window:{id:'12:34',title:'测试',app:'文档',bounds:{x:0,y:0,width:900,height:600}},controls:[],windows:[]}),
      stop(){},dispose(){},
    }),
  })
  const prompts=[]
  electron.desktopCapturer={getSources:async()=>[{
    id:'window:34:0',name:'测试',
    thumbnail:{isEmpty:()=>false,getSize:()=>({width:900,height:600}),toJPEG:()=>Buffer.from('preview'),resize:()=>({})},
  }]}
  electron.dialog.showMessageBox=async(_,args)=>{prompts.push(args);return {response:0}}
  pilot.open()
  await tick()
  const bar=windows[0]
  send(bar,'mode','guide')
  send(bar,'continuous',true)
  assert.ok(bar.msgs.some(([event,value])=>event==='pilot:recorder' && value==='start'))
  send(bar,'model',helium)
  assert.ok(bar.msgs.some(([event,value])=>event==='pilot:recorder' && value==='cancel'))
  assert.equal(bar.msgs.at(-1)[1].continuous,false)
  finishAuth(null)
  await tick()
  assert.equal(bar.msgs.at(-1)[1].phase,'idle')
  send(bar,'send','看下图标在哪')
  await waitFor(()=>prompts.length)
  assert.equal(prompts[0].message, '允许「从简」查看「文档」当前窗口截图以协助操作？')
  assert.doesNotMatch(prompts[0].message,/Astra|标准模式|视觉增强/)
  assert.deepEqual(prompts[0].buttons, ['取消', '仅此一次', '本次任务内不再询问'])
  assert.equal(prompts[0].defaultId, 1)
  assert.equal(prompts[0].cancelId, 0)
})

test('pilot task-scoped screenshot consent skips repeat prompts within a task and resets on stop, and setTheme syncs bar & overlay', async t => {
  let step = 0
  const prompts = []
  const { pilot, windows, send, electron } = fixture(t, {
    getAuth: async () => ({ token: 'tok', origin: 'https://claudeai.chat' }),
    createDecision: () => async () => {
      step += 1
      if (step <= 2) return answer({ op: 'inspect' })
      return answer({ op: 'done', message: '完成' })
    },
    createDriver: () => ({
      observe: () => ({ window: { id: '12:34', title: '测试', app: '表格', bounds: { x: 0, y: 0, width: 900, height: 600 } }, controls: [], windows: [] }),
      stop() {}, dispose() {},
    }),
  })
  electron.desktopCapturer = {
    getSources: async () => [{
      id: 'window:34:0', name: '测试',
      thumbnail: { isEmpty: () => false, getSize: () => ({ width: 900, height: 600 }), toJPEG: () => Buffer.from('preview'), resize: () => ({}) },
    }],
  }
  // Choose button index 2 ('本次任务内不再询问')
  electron.dialog.showMessageBox = async (_, args) => {
    prompts.push(args)
    return { response: 2 }
  }
  pilot.open()
  await tick()
  const bar = windows[0]
  pilot.setTheme('dark')
  assert.equal(bar.msgs.filter(([e]) => e === 'pilot:state').at(-1)[1].theme, 'dark')
  send(bar, 'mode', 'agent')
  send(bar, 'send', '帮我整理这张表')
  await waitFor(() => step >= 3)
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].message, '允许「从简」查看「表格」当前窗口截图以协助操作？')
})

test('voice timeout during active agent execution preserves busy phase and stop button without killing the task', async t => {
  let finishDecision
  const { pilot, windows, send } = fixture(t, {
    getAuth: async () => null,
    createDecision: () => () => new Promise(resolve => { finishDecision = resolve }),
  })
  pilot.open()
  await tick()
  const bar = windows[0]
  const state = () => bar.msgs.filter(([event]) => event === 'pilot:state').at(-1)[1]
  send(bar, 'mode', 'agent')
  send(bar, 'continuous', true)
  // Start an active agent execution; 320ms later continuous mode restarts listening,
  // which immediately fails auth (simulating VOICE_NO_AUDIO_TIMEOUT / voice error while busy).
  send(bar, 'send', '打开设置')
  await waitFor(() => !!finishDecision)
  await waitFor(() => bar.msgs.some(([e, s]) => e === 'pilot:state' && /连听.*暂停.*继续执行/.test(s.message || '')))
  assert.equal(state().continuous, false)
  assert.equal(state().busy, true)
  assert.notEqual(state().phase, 'error')
  assert.ok(['thinking', 'acting'].includes(state().phase))
  // The background agent task is still alive and finishes cleanly.
  finishDecision(answer({ op: 'ask' }))
  await waitFor(() => state().phase === 'paused' && state().busy === false)
})

test('beforeAct enables click-through when drag ends inside the floating bar', async t => {
  const ignoredStates = []
  let barRef
  const { pilot, windows, send } = fixture(t, {
    createDriver: () => ({
      observe: async () => ({
        window: { id: 'w1', app: 'Finder' }, windows: [],
        controls: [
          { id: 'c1', name: '文件A', role: 'listitem', x: 10, y: 10, width: 40, height: 20 },
          { id: 'c2', name: '桌面', role: 'listitem', x: barRef.getBounds().x + 10, y: barRef.getBounds().y + 10, width: 40, height: 20 },
        ],
      }),
      act: async () => { ignoredStates.push(barRef.ignored); return { ok: true } },
      stop() {}, dispose() {},
    }),
  })
  pilot.open()
  await tick()
  barRef = windows[0]
  send(barRef, 'send', '把文件A拖到桌面')
  await waitFor(() => ignoredStates.length === 1)
  assert.equal(ignoredStates[0], true)
  assert.equal(barRef.ignored, false)
})
