import { fileURLToPath } from 'node:url'
import { isBarEvent, pilotResponse, BAR_URL, OVERLAY_URL, PILOT_ORIGIN } from './assets.mjs'
import { barBounds, marksByDisplay } from './geometry.mjs'
import { isStop } from './intent.mjs'
import { createPilotVoice } from './voice.mjs'

const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url))
const live = win => !!win && !win.isDestroyed()
const shortcut = 'CommandOrControl+Shift+Space'
const modifier = process.platform === 'darwin' ? '⌘' : 'Ctrl'
const uncertain = '未收到对话回执，请先检查对话，避免重复发送。'

// Quick input for the main chat, not a second Agent. The only renderer with
// input privileges is a local, ephemeral bar; annotations are output-only.
export function createPilotController(electron, {
  getAuth, getOwner, onSubmit, onStop, createVoice = createPilotVoice,
}) {
  const { BrowserWindow, screen, ipcMain, dialog, powerMonitor, globalShortcut, session, nativeTheme } = electron
  let current, partition, disposed = false
  let currentTheme = nativeTheme?.shouldUseDarkColors === true ? 'dark' : 'light'
  const layers = new Map()
  let registered = false
  try {
    registered = globalShortcut.register(shortcut, () => {
      if (!current) open()
      else if (current.ready) current.toggleVoice()
    })
  } catch { /* A conflicting shortcut does not disable the menu. */ }

  function closeBar() {
    const ctx = current
    if (!ctx) return
    current = null
    ctx.request?.abort()
    ctx.voice?.dispose()
    if (live(ctx.bar)) ctx.bar.destroy()
  }
  function close() {
    closeBar()
    paint([])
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

  // Computer may mark a control without the floating input ever having opened.
  function paint(marks) {
    const groups = marksByDisplay(screen, !disposed && Array.isArray(marks) ? marks : [])
    for (const [id, layer] of layers) {
      if (!groups.has(id)) {
        layers.delete(id)
        if (live(layer.window)) layer.window.destroy()
      }
    }
    for (const [id, { display, marks: local }] of groups) {
      let layer = layers.get(id)
      if (live(layer?.window)) {
        layer.marks = local
        if (layer.ready) layer.window.webContents.send('pilot:overlay', { marks: local, theme: currentTheme })
        continue
      }
      const window = makeWindow(display.bounds, true)
      layer = { window, marks: local, ready: false }
      layers.set(id, layer)
      const remove = () => {
        if (layers.get(id) !== layer) return
        layers.delete(id)
        if (live(window)) window.destroy()
      }
      window.webContents.on('render-process-gone', remove)
      void window.loadURL(OVERLAY_URL).then(() => {
        if (layers.get(id) !== layer || !live(window)) return
        layer.ready = true
        window.webContents.send('pilot:overlay', { marks: layer.marks, theme: currentTheme })
        window.showInactive()
      }).catch(remove)
    }
  }
  function stop() {
    // The main process also calls this on global stop. Do not re-enter onStop.
    paint([])
    current?.cancel()
  }
  function interrupt() {
    stop()
    onStop?.()
  }
  function open() {
    if (disposed) return
    if (live(current?.bar)) {
      if (current.ready) current.bar.show()
      return
    }
    try { begin() } catch {
      closeBar()
      dialog.showErrorBox('从简桌面助手', '无法打开快捷输入，请在主对话中继续。')
    }
  }
  function begin() {
    // An account, server or product page change must never retarget a draft.
    const owner = getOwner?.()
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const bar = makeWindow(barBounds(area, 84))
    const ctx = { bar, ready: false, editing: false, request: null }
    current = ctx
    const state = ctx.state = {
      phase: 'idle', message: '', transcript: '', level: 0, theme: currentTheme,
      hotkey: registered ? modifier + '+Shift+Space' : '',
    }
    const update = ctx.update = (patch, draft) => {
      if (current !== ctx || !live(bar)) return
      Object.assign(state, patch)
      // A recovered transcript is a one-time handoff. Theme changes, level
      // updates and retries must not overwrite edits in the renderer.
      if (ctx.ready) bar.webContents.send('pilot:state', { ...state, ...(draft ? { draft } : {}) })
    }
    ctx.cancel = () => {
      const pending = ctx.request
      ctx.request = null
      pending?.abort()
      ctx.voice.cancel()
      update({ phase: 'idle', transcript: '', level: 0, message: pending || state.message === uncertain ? uncertain : '' })
    }
    const submit = ctx.submit = async text => {
      if (current !== ctx || ctx.request || !text) return
      if (isStop(text)) return interrupt()
      if (text.length > 4096) return update({ phase: 'error', message: '请分段发送，每次不超过 4096 个字符。' })
      const request = ctx.request = new AbortController()
      update({ phase: 'sending', transcript: '', level: 0, message: '' })
      let receipt
      try {
        receipt = await onSubmit({ text, intent: 'act' }, request.signal, owner)
      } catch { /* An interrupted handoff is ambiguous. Never retry it silently. */ }
      if (current !== ctx || request !== ctx.request) return
      ctx.request = null
      // Chat owns both the submitted turn and any staged (not sent) draft.
      // Get out of the way of the desktop, without claiming task completion.
      if (receipt?.status === 'sent' || receipt?.status === 'staged') return closeBar()
      const message = receipt?.status === 'rejected' && typeof receipt.message === 'string'
        ? receipt.message.trim().slice(0, 320) : ''
      update({ phase: 'error', message: message || uncertain })
    }

    let sendWhenFinal = false
    ctx.voice = createVoice({
      getAuth,
      recorder: (...args) => {
        if (live(bar)) bar.webContents.send('pilot:recorder', ...args)
      },
      onLevel: level => update({ level }),
      onPartial: transcript => {
        if (current !== ctx) return
        if (isStop(transcript)) interrupt()
        else update({ transcript })
      },
      onProcessing: () => update({ phase: 'transcribing' }),
      onFinal: text => {
        if (current !== ctx || state.phase !== 'transcribing') return
        if (isStop(text)) return interrupt()
        // Silence can be a mid-sentence pause. Only an explicit finish may
        // submit a final transcript; otherwise keep it as editable text.
        ctx.editing = true
        update({ phase: 'idle', transcript: '', level: 0, message: sendWhenFinal ? '' : '请核对文字，按回车发送。' }, text)
        if (sendWhenFinal) void submit(text)
      },
      onError: message => update({ phase: 'error', level: 0, message, transcript: '' }),
    })
    ctx.toggleVoice = () => {
      if (ctx.request || state.phase === 'transcribing') return
      if (state.phase === 'listening') {
        sendWhenFinal = true
        ctx.voice.stop()
      } else if (ctx.editing) {
        bar.show()
        update({ message: '输入框中有草稿，请先发送或清空。' })
      } else {
        sendWhenFinal = false
        update({ phase: 'listening', level: 0, message: '', transcript: '' })
        void ctx.voice.start()
      }
    }
    bar.once('closed', () => { if (current === ctx) closeBar() })
    bar.webContents.on('render-process-gone', () => { if (current === ctx) closeBar() })
    void bar.loadURL(BAR_URL).then(() => {
      if (current !== ctx) return
      ctx.ready = true
      bar.show()
      update({})
    }).catch(() => {
      if (current === ctx) {
        closeBar()
        dialog.showErrorBox('从简桌面助手', '无法打开快捷输入，请在主对话中继续。')
      }
    })
  }

  function handle(event, op, a, b) {
    const ctx = current
    if (!ctx?.ready || !isBarEvent(event, ctx.bar)) return
    if (op === 'close') return closeBar()
    if (op === 'stop') return interrupt()
    if (op === 'audio') return ctx.voice.audio(a)
    if (op === 'voice') return ctx.toggleVoice()
    if (op === 'editing' && typeof a === 'boolean') ctx.editing = a
    if (op === 'send' && typeof a === 'string' && ['idle', 'error'].includes(ctx.state.phase)) {
      void ctx.submit(a.trim())
    }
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
    // Old geometry no longer describes a safe or accurate mark.
    paint([])
    const ctx = current
    if (!ctx || !live(ctx.bar)) return
    const bounds = ctx.bar.getBounds()
    const display = screen.getDisplayMatching?.(bounds)
      || screen.getPrimaryDisplay?.()
      || screen.getAllDisplays?.()[0]
    if (display?.workArea) ctx.bar.setBounds(barBounds(display.workArea, bounds.height, bounds))
  }
  ipcMain.on('pilot:action', handle)
  const closeEvents = [[powerMonitor, 'lock-screen'], [powerMonitor, 'suspend']]
  const onMetrics = (_event, _display, changed) => {
    if (!Array.isArray(changed) || changed.some(k => ['bounds', 'scaleFactor', 'rotation', 'workArea'].includes(k))) relocate()
  }
  screen.on('display-metrics-changed', onMetrics)
  screen.on('display-removed', relocate)
  for (const [bus, event] of closeEvents) bus.on(event, close)
  function setTheme(mode) {
    if (mode !== 'dark' && mode !== 'light') return
    currentTheme = mode
    current?.update({ theme: mode })
    for (const layer of layers.values()) {
      if (live(layer?.window) && layer.ready) layer.window.webContents.send('pilot:overlay', { marks: layer.marks, theme: mode })
    }
  }
  return { open, close, stop, paint, setTheme, registered, dispose() {
    if (disposed) return
    disposed = true
    close()
    ipcMain.removeListener('pilot:action', handle)
    screen.removeListener('display-metrics-changed', onMetrics)
    screen.removeListener('display-removed', relocate)
    for (const [bus, event] of closeEvents) bus.removeListener(event, close)
    if (registered) globalShortcut.unregister(shortcut)
  } }
}
