import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { isBarEvent, pilotResponse, BAR_URL, OVERLAY_URL, PILOT_ORIGIN } from './assets.mjs'
import { barBounds, marksByDisplay } from './geometry.mjs'
import { isStop } from './intent.mjs'
import { createWindowsDriver } from './windows.mjs'
import { createMacDriver } from './mac.mjs'
import { createPilotVoice } from './voice.mjs'
import { createPilotPlanner } from './planner.mjs'
import { createDecisionClient, isPilotModel, pilotModel, pilotModelLabel } from './decision-client.mjs'
import { createCheckpoint } from './checkpoint.mjs'
import { createWindowCapture } from './observe-image.mjs'
import { createPilotSession } from './session.mjs'
import { createWorkflowStore, validName } from './workflows.mjs'

const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url))
const live = win => !!win && !win.isDestroyed()
const shortcut = 'CommandOrControl+Shift+Space'
const stopShortcut = 'CommandOrControl+Alt+.'
const modifier = process.platform === 'darwin' ? '⌘' : 'Ctrl'
const nativeDriver = () => process.platform === 'darwin' ? createMacDriver() : createWindowsDriver()

// The renderer is a separate, ephemeral app:// partition. No desktop API or
// credential ever crosses into the product WebContentsView or OAuth windows.
export function createPilotController(electron, {
  getAuth, getRoot, createDriver = nativeDriver, createPlanner = createPilotPlanner, createDecision = createDecisionClient,
}) {
  const { BrowserWindow, screen, ipcMain, dialog, powerMonitor, globalShortcut, session, safeStorage, nativeTheme } = electron
  let current, partition, disposed = false
  let currentTheme = nativeTheme?.shouldUseDarkColors === true ? 'dark' : 'light'
  const global = (key, fn) => {
    try { return globalShortcut.register(key, fn) } catch { return false }
  }
  const registered = global(shortcut, () => {
    if (!current) open()
    else if (current.ready) current.toggleVoice()
  })
  function close() {
    const ctx = current
    if (!ctx) return
    current = null
    clearInterval(ctx.timer)
    clearTimeout(ctx.listenTimer)
    if (ctx.stopRegistered) globalShortcut.unregister(stopShortcut)
    ctx.voice?.dispose()
    ctx.session?.dispose()
    for (const { window } of ctx.layers.values()) if (live(window)) window.destroy()
    if (live(ctx.bar)) ctx.bar.destroy()
  }
  function pilotPartition() {
    if (partition) return partition
    partition = session.fromPartition('clarvy-pilot')
    partition.protocol.handle('app', pilotResponse)
    const trusted = wc => !!wc && live(current?.bar) && wc === current.bar.webContents && wc.getURL() === BAR_URL
    partition.setPermissionCheckHandler((wc, permission, origin, details) =>
      trusted(wc) && permission === 'media' && origin?.replace(/\/$/, '') === PILOT_ORIGIN && details?.mediaType === 'audio')
    partition.setPermissionRequestHandler((wc, permission, respond, details) =>
      respond(trusted(wc) && permission === 'media' && details?.isMainFrame !== false &&
        details?.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'))
    partition.setDisplayMediaRequestHandler((_req, respond) => respond({}))
    partition.setDevicePermissionHandler(() => false)
    return partition
  }

  function makeWindow(bounds, overlay = false) {
    const win = new BrowserWindow({
      ...bounds, frame: false, transparent: true, backgroundColor: '#00000000',
      show: false, alwaysOnTop: true, focusable: !overlay, skipTaskbar: true,
      hasShadow: false, resizable: false, minimizable: false, maximizable: false,
      fullscreenable: false, autoHideMenuBar: true, ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
      webPreferences: {
        session: pilotPartition(), preload, sandbox: true, contextIsolation: true,
        nodeIntegration: false, webviewTag: false, backgroundThrottling: false,
      },
    })
    if (process.platform !== 'darwin') win.setMenu(null)
    win.setAlwaysOnTop(true, overlay ? 'floating' : 'pop-up-menu')
    if (process.platform === 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', e => e.preventDefault())
    if (overlay) win.setIgnoreMouseEvents(true)
    return win
  }
  function paint(ctx, marks) {
    if (ctx !== current) return
    ctx.lastMarks = Array.isArray(marks) ? marks : []
    const groups = marksByDisplay(screen, ctx.lastMarks)
    for (const [id, layer] of ctx.layers) {
      if (!groups.has(id)) {
        if (live(layer.window)) layer.window.destroy()
        ctx.layers.delete(id)
      }
    }
    for (const [id, { display, marks: local }] of groups) {
      let layer = ctx.layers.get(id)
      if (live(layer?.window)) {
        layer.marks = local
        if (layer.ready) layer.window.webContents.send('pilot:overlay', { marks: local, theme: currentTheme })
        continue
      }
      const window = makeWindow(display.bounds, true)
      layer = { window, marks: local, ready: false }
      ctx.layers.set(id, layer)
      window.webContents.on('render-process-gone', () => { if (current === ctx) close() })
      void window.loadURL(OVERLAY_URL).then(() => {
        if (current !== ctx || !live(window)) return
        layer.ready = true
        window.webContents.send('pilot:overlay', { marks: layer.marks, theme: currentTheme })
        window.showInactive()
      }).catch(() => {
        if (current === ctx && live(window)) ctx.update({ phase: 'error', message: '无法显示标注，请重新打开桌面助手' })
      })
    }
  }
  function open() {
    if (disposed) return
    if (live(current?.bar)) {
      if (current.ready) current.bar.showInactive()
      return
    }
    try { begin() } catch {
      close()
      dialog.showErrorBox('从简桌面助手', '无法启动助手，请关闭并重新打开从简。')
    }
  }
  function begin() {
    const driver = createDriver()
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const bar = makeWindow(barBounds(area, 84))
    const ctx = { bar, layers: new Map(), lastMarks: [], ready: false, recording: false, processing: false, lastTargetId: null, taskCaptureConsent: false }
    current = ctx
    const state = ctx.state = {
      phase: 'idle', message: '', transcript: '', target: '', level: 0, choices: [],
      workflows: [], agent:false, guide:false, model:pilotModel, voiceAvailable: true, continuous: false,
      theme: currentTheme,
      hotkey: registered ? modifier + '+Shift+Space' : '', stopHotkey: '',
    }
    const update = ctx.update = patch => {
      if (current !== ctx || !live(bar)) return
      Object.assign(state, patch)
      if (ctx.ready) bar.webContents.send('pilot:state', { ...state,
        busy: ctx.session.busy,
        transcribing: ctx.processing,
        ...(ctx.recording ? { phase: 'listening' } : ctx.processing ? { phase: 'thinking' } : {}),
      })
    }
    const restore = async (id, signal) => {
      if (current !== ctx || !live(bar)) return
      if (id) ctx.lastTargetId = id
      const targetId = id || ctx.lastTargetId
      if (bar.isFocused()) {
        if (targetId) await driver.restore?.(targetId, { signal })
        signal.throwIfAborted()
      }
      if (bar.isFocused()) {
        bar.hide()
        await wait(65, undefined, { signal })
      }
      if (current === ctx && !bar.isVisible()) bar.showInactive()
    }
    const restoreAfterDialog = async signal => {
      if (current !== ctx || !live(bar) || signal?.aborted) return
      if (ctx.lastTargetId) {
        try { await driver.restore?.(ctx.lastTargetId, { signal }) } catch { /* best-effort focus restore */ }
      }
      if (live(bar) && bar.isFocused()) {
        bar.hide()
        try { await wait(65, undefined, { signal }) } catch { /* aborted */ }
        if (current === ctx && live(bar) && !bar.isVisible()) bar.showInactive()
      }
    }
    ctx.session = createPilotSession({
      driver, plan: createPlanner({ getAuth }), update, decide:createDecision({getAuth, model:state.model}),
      cursor: () => {
        const p=screen.getCursorScreenPoint()
        return process.platform==='win32' ? screen.dipToScreenPoint(p) : p
      },
      checkpoint:createCheckpoint({root:getRoot(),safeStorage}),
      capture:createWindowCapture({
        desktopCapturer:electron.desktopCapturer,
        consent:async ({app,thumbnail,signal,partial})=>{
          if (ctx.taskCaptureConsent === true && current === ctx && !signal?.aborted) {
            return true
          }
          const appName = typeof app === 'string' && app.trim() ? app.trim() : ''
          const message = appName
            ? '允许「从简」查看「' + appName + '」当前窗口截图以协助操作？'
            : '允许「从简」查看当前窗口截图以协助操作？'
          const r=await dialog.showMessageBox(bar,{
            type:'question',icon:thumbnail.resize({width:240}),signal,
            message,
            detail:(partial?'当前窗口控件较多，部分区域未展开。':'')+'截图仅用于协助本次操作，可能包含当前窗口内容；取消将暂停任务。',
            buttons:['取消','仅此一次','本次任务内不再询问'],defaultId:1,cancelId:0,
          })
          const ok = (r.response===1 || r.response===2) && !signal.aborted && current===ctx
          if (ok && r.response===2) ctx.taskCaptureConsent = true
          if (ok) await restoreAfterDialog(signal)
          return ok
        },
      }),
      store: createWorkflowStore({ root: getRoot(), safeStorage }),
      paint: marks => paint(ctx, marks),
      beforeObserve: restore,
      beforeAct: action => {
        if (!live(bar) || !['click', 'doubleClick', 'drag', 'scroll'].includes(action.type)) return
        const rect = bar.getBounds()
        const hitsBar = (px, py) => {
          const point = Number.isFinite(px) && Number.isFinite(py)
            ? (process.platform === 'win32' ? screen.screenToDipPoint({ x: Math.round(px), y: Math.round(py) }) : { x: Math.round(px), y: Math.round(py) })
            : screen.getCursorScreenPoint()
          return point.x >= rect.x && point.x < rect.x + rect.width && point.y >= rect.y && point.y < rect.y + rect.height
        }
        const overStart = hitsBar(action.x, action.y)
        const overEnd = action.type === 'drag' && Number.isFinite(action.toX) && Number.isFinite(action.toY) && hitsBar(action.toX, action.toY)
        if (!overStart && !overEnd) return
        bar.setIgnoreMouseEvents(true)
        return () => { if (live(bar)) bar.setIgnoreMouseEvents(false) }
      },
      confirm: async ({ app, detail, signal, verify }) => {
        const result = await dialog.showMessageBox(bar, {
          type: 'question', message: detail,
          ...(app ? { detail: '当前应用：' + app } : {}),
          buttons: verify ? ['不确定，暂停','确认已生效'] : ['取消', '执行这一步'], defaultId: 1, cancelId: 0, signal,
        })
        const ok = result.response === 1 && !signal.aborted && current === ctx
        if (ok) await restoreAfterDialog(signal)
        return ok
      },
    })
    const cancelMic = () => {
      clearTimeout(ctx.listenTimer)
      ctx.recording = ctx.processing = false
      ctx.voice.cancel()
    }
    const stop = ctx.stop = nextModel => {
      if (current !== ctx) return
      state.continuous = false
      ctx.taskCaptureConsent = false
      ctx.request = undefined
      cancelMic()
      const replacement = isPilotModel(nextModel) ? createDecision({ getAuth, model: nextModel }) : undefined
      const unresolved = ctx.session.stop(undefined, replacement)
      if (live(bar)) {
        bar.setIgnoreMouseEvents(false)
        if (!bar.isVisible()) bar.showInactive()
      }
      return unresolved
    }
    ctx.stopRegistered = global(stopShortcut, stop)
    if (ctx.stopRegistered) state.stopHotkey = modifier + '+Alt+.'
    const listen = () => {
      if (current !== ctx) return
      ctx.recording = true
      update({ ...(ctx.session.busy ? {} : { phase: 'listening' }), voiceMode: '', level: 0, message: state.continuous ? state.message : '', transcript: '' })
      void ctx.voice.start({ continuous: state.continuous })
    }
    const execute = async (text, choice) => {
      if (current !== ctx) return
      if (isStop(text)) return stop()
      if (!choice && !state.canContinue) ctx.taskCaptureConsent = false
      cancelMic()
      const request = ctx.request = Symbol()
      if (state.continuous) ctx.listenTimer = setTimeout(listen, 320)
      try {
        if (choice) await ctx.session.select(choice)
        else if (state.agent && /^记住流程「[^「」]+」$/.test(text)) await ctx.session.remember(text.slice(5,-1))
        else if (state.agent && /^(?:显示编号|清除标注|开始录制流程|取消录制|执行流程「[^「」]+」)$/.test(text)) {
          await ctx.session.run(text, undefined, { agent: false, guide: false })
        }
        else await ctx.session.run(text,undefined,{agent:state.agent,guide:state.guide})
      } finally {
        if (current === ctx && request === ctx.request && live(bar)) {
          bar.setIgnoreMouseEvents(false)
          if (!bar.isVisible()) bar.showInactive()
          if (['error','paused'].includes(state.phase) && state.continuous) {
            state.continuous = false
            cancelMic()
          }
          update({})
        }
      }
    }
    ctx.execute = execute
    ctx.voice = createPilotVoice({
      getAuth,
      recorder: (...args) => {
        if (live(bar)) bar.webContents.send('pilot:recorder', ...args)
      },
      onLevel: level => update({ level }),
      onMode: voiceMode => update({ voiceMode }),
      onPartial: transcript => {
        if (isStop(transcript)) stop()
        else update({ transcript })
      },
      onProcessing: () => {
        ctx.recording = false
        ctx.processing = true
        update({ ...(ctx.session.busy ? {} : { phase: 'thinking' }), message: '正在转写…' })
      },
      onFinal: text => void execute(text),
      onError: (message, code) => {
        ctx.recording = ctx.processing = false
        clearTimeout(ctx.listenTimer)
        if (ctx.session.busy) {
          const activePhase = state.phase === 'acting' || state.phase === 'thinking' ? state.phase : 'thinking'
          const notice = code === 'VOICE_NO_AUDIO_TIMEOUT'
            ? '连听因长时间静音已暂停，当前任务继续执行'
            : '连听已暂停（' + (message || '语音连接中断') + '），当前任务继续执行'
          update({ continuous: false, phase: activePhase, level: 0, message: notice, transcript: '' })
          return
        }
        update({ continuous: false, phase: 'error', level: 0, message, transcript: '' })
      },
    })
    ctx.toggleVoice = () => {
      if (ctx.recording) {
        state.continuous = false
        ctx.voice.stop()
      } else {
        if (ctx.session.busy) ctx.session.stop()
        cancelMic()
        listen()
      }
    }
    bar.once('closed', () => { if (current === ctx) close() })
    bar.webContents.on('render-process-gone', () => { if (current === ctx) close() })
    void bar.loadURL(BAR_URL).then(() => {
      if (current !== ctx) return
      ctx.ready = true
      bar.showInactive()
      update({})
      void ctx.session.list()
      void ctx.session.refresh()
      ctx.timer = setInterval(() => {
        if (current === ctx && !bar.isFocused() && (ctx.session.tracking || ctx.recording)) void ctx.session.refresh()
      }, 850)
    }).catch(() => {
      if (current === ctx) {
        close()
        dialog.showErrorBox('从简桌面助手', '助手界面加载失败，请重新启动从简。')
      }
    })
  }
  function handle(event, op, a, b) {
    const ctx = current
    if (!isBarEvent(event, ctx?.bar)) return
    if (op === 'close') return close()
    if (op === 'stop') return ctx.stop()
    if (op === 'audio') return ctx.voice.audio(a)
    if (op === 'voice') return ctx.toggleVoice()
    if (op === 'model' && ctx.state.agent && isPilotModel(a) && ctx.state.model !== a) {
      const unresolved = ctx.stop(a)
      ctx.update({
        model: a, phase: unresolved ? 'paused' : 'idle', progress: null, goal: '',
        message: unresolved ? ctx.state.message : '已切换至 ' + pilotModelLabel(a) + '，请重新描述目标',
      })
      return
    }
    if (op === 'mode' && ['legacy','guide','agent'].includes(a)) {
      const unresolved = ctx.stop(ctx.state.model)
      ctx.update({agent:a!=='legacy',guide:a==='guide',phase:unresolved?'paused':'idle',progress:null,goal:'',
        message:unresolved?ctx.state.message:a==='legacy'?'已切换为快捷指令':a==='guide'?'只标注位置和状态，不会代你点击':'说出你想做的事，我会一步步帮你完成'})
      return
    }
    if (op === 'continuous' && typeof a === 'boolean') {
      if (!a) return ctx.stop()
      ctx.update({ continuous: true })
      if (!ctx.recording) ctx.toggleVoice()
      return
    }
    if (op === 'send' && typeof a === 'string' && a.trim() && a.length <= 4096) void ctx.execute(a.trim())
    if (op === 'select' && typeof a === 'string' && a.length <= 32) void ctx.execute('', a)
    if (op === 'forget' && validName(a)) void ctx.session.forget(a)
    if ((op === 'resize' || op === 'drag') && Number.isFinite(a)) {
      const bounds = ctx.bar.getBounds()
      if (op === 'drag' && Number.isFinite(b) && Math.abs(a) <= 4096 && Math.abs(b) <= 4096) {
        bounds.x += Math.round(a)
        bounds.y += Math.round(b)
      }
      const area = screen.getDisplayMatching(bounds).workArea
      ctx.bar.setBounds(barBounds(area, op === 'resize' ? a : bounds.height, bounds))
    }
  }
  function relocate() {
    const ctx = current
    if (!ctx || !live(ctx.bar)) return
    const bounds = ctx.bar.getBounds()
    const display = screen.getDisplayMatching?.(bounds)
      || screen.getPrimaryDisplay?.()
      || screen.getAllDisplays?.()[0]
    if (!display?.workArea) return
    ctx.bar.setBounds(barBounds(display.workArea, bounds.height, bounds))
    if (ctx.lastMarks?.length || ctx.layers.size > 0) {
      paint(ctx, ctx.lastMarks || [])
    }
  }
  ipcMain.on('pilot:action', handle)
  const closeEvents = [[powerMonitor, 'lock-screen'], [powerMonitor, 'suspend']]
  const onDisplayRemoved = () => relocate()
  const onMetrics = (_event, _display, changed) => {
    // Reposition smoothly on display bounds/scale/rotation changes instead of killing active tasks.
    if (!Array.isArray(changed) || changed.some(k => ['bounds', 'scaleFactor', 'rotation', 'workArea'].includes(k))) {
      relocate()
    }
  }
  screen.on('display-metrics-changed', onMetrics)
  screen.on('display-removed', onDisplayRemoved)
  for (const [bus, event] of closeEvents) bus.on(event, close)
  function setTheme(mode) {
    if (mode !== 'dark' && mode !== 'light') return
    currentTheme = mode
    const ctx = current
    if (!ctx) return
    ctx.update({ theme: mode })
    for (const layer of ctx.layers.values()) {
      if (live(layer?.window) && layer.ready) {
        layer.window.webContents.send('pilot:overlay', { marks: layer.marks || [], theme: mode })
      }
    }
  }
  return { open, close, setTheme, registered, dispose() {
    disposed = true
    close()
    ipcMain.removeListener('pilot:action', handle)
    screen.removeListener('display-metrics-changed', onMetrics)
    screen.removeListener('display-removed', onDisplayRemoved)
    for (const [bus, event] of closeEvents) bus.removeListener(event, close)
    if (registered) globalShortcut.unregister(shortcut)
  } }
}
