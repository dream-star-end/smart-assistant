// Part of the packaged --smoke-test contract. Loads the real sandboxed preload,
// renderer, session and SVG layer. Never opens a system driver or microphone.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createPilotController } from './controller.mjs'
import { BAR_URL, OVERLAY_URL } from './assets.mjs'

export async function runPilotSmoke(electron) {
  const { BrowserWindow, screen } = electron
  const opened = [], stages = []
  function TestWindow(options) {
    const win = new BrowserWindow(options)
    opened.push(win)
    const label = options.focusable ? 'bar' : 'overlay'
    for (const name of ['closed', 'show']) win.on(name, () => stages.push(label + ':' + name))
    for (const name of ['did-finish-load', 'preload-error', 'render-process-gone']) {
      win.webContents.on(name, () => stages.push(label + ':' + name))
    }
    win.webContents.on('did-fail-load', (_, code) => stages.push(label + ':load-error:' + code))
    return win
  }
  const { x, y } = screen.getPrimaryDisplay().workArea
  const point = process.platform === 'win32' ? screen.dipToScreenPoint({ x: x + 32, y: y + 32 }) : { x: x + 32, y: y + 32 }
  const actions = []
  const controller = createPilotController({
    ...electron,
    BrowserWindow: TestWindow,
    globalShortcut: { register: () => false },
    dialog: { showErrorBox: (_title, detail) => stages.push(detail.includes('界面') ? 'load-failed' : 'open-failed') },
  }, {
    getRoot: () => electron.app.getPath('userData'), getAuth: async () => null,
    createDriver: () => ({
      observe: async () => ({
        window: { id: 'offline', app: 'Pilot smoke' },
        controls: [{ id: 'btn', name: '设置', role: 'button', ...point, width: 32, height: 20 }],
        windows: [],
      }),
      async act(step) { actions.push(step); return { ok: true } },
      dispose() {}, stop() {},
    }),
  })
  async function check(url, condition) {
    const until = Date.now() + 6500
    while (Date.now() < until) {
      const win = opened.find(w => !w.isDestroyed() && w.webContents.getURL() === url && !w.webContents.isLoadingMainFrame())
      if (win && await win.webContents.executeJavaScript(condition)) return win.webContents
      await delay(50)
    }
    const win = opened.find(w => !w.isDestroyed() && w.webContents.getURL() === url)
    if (win && !win.webContents.isLoadingMainFrame()) {
      stages.push(await win.webContents.executeJavaScript(
        "JSON.stringify({bridge:typeof window.pilot?.send,input:!!document.querySelector('#command'),isolated:!window.require})"))
    }
    throw new Error('Pilot packaged smoke: ' + url + ' did not satisfy ' + condition + '; ' + stages.join(' '))
  }
  try {
    controller.open()
    const bar = await check(BAR_URL, "typeof window.pilot?.send === 'function' && !!document.querySelector('#command') && !window.require")
    await bar.executeJavaScript("window.pilot.send('圈出设置')")
    await check(OVERLAY_URL, "!!document.querySelector('#overlay ellipse.ring') && !window.pilot.send")
    await bar.executeJavaScript("window.pilot.send('点击设置')")
    await check(BAR_URL, "document.querySelector('#message')?.textContent.includes('已点击')")
    assert.equal(actions.length, 1)
    assert.equal(actions[0].targetId, 'btn')
  } finally {
    controller.dispose()
    for (const window of opened) if (!window.isDestroyed()) window.destroy()
  }
}
