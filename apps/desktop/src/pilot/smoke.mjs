// Part of the packaged --smoke-test contract. Loads the real sandboxed preload,
// renderer, session and SVG layer. Never opens a system driver or microphone.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createPilotController } from './controller.mjs'
import { BAR_URL, OVERLAY_URL } from './assets.mjs'

export async function runPilotSmoke(electron) {
  const { BrowserWindow, screen } = electron
  const opened = []
  function TestWindow(options) {
    const win = new BrowserWindow(options)
    opened.push(win)
    return win
  }
  const { x, y } = screen.getPrimaryDisplay().workArea
  const point = process.platform === 'win32' ? screen.dipToScreenPoint({ x: x + 32, y: y + 32 }) : { x: x + 32, y: y + 32 }
  const actions = []
  const controller = createPilotController({
    ...electron,
    BrowserWindow: TestWindow,
    globalShortcut: { register: () => false },
    dialog: { showErrorBox: () => {} },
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
    throw new Error('Pilot packaged smoke: ' + url + ' did not satisfy ' + condition)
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
