// Part of the packaged --smoke-test contract. Loads the real sandboxed preload,
// renderer, conversation handoff and SVG layer. Never opens a system driver or microphone.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createPilotController } from './controller.mjs'
import { BAR_URL, OVERLAY_URL } from './assets.mjs'

// executeJavaScript runs in the same lexical environment as bar.js.
// Keep local names inside a function, including on repeated smoke probes.
export const submitSmokeCommand = `(() => {
  const command = document.querySelector('#command')
  command.value = '打开计算器'
  command.dispatchEvent(new Event('input'))
  document.querySelector('#send').click()
})()`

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
  const submitted = []
  const owner = {}
  const controller = createPilotController({
    ...electron,
    BrowserWindow: TestWindow,
    globalShortcut: { register: () => false },
    dialog: { showErrorBox: (_title, detail) => stages.push(detail.includes('界面') ? 'load-failed' : 'open-failed') },
  }, {
    getOwner: () => owner, getAuth: async () => null,
    onSubmit(input, signal, capturedOwner) {
      submitted.push({ ...input, aborted: signal.aborted, owner: capturedOwner === owner })
      return { status: 'rejected', message: '草稿已保留' }
    },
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
    assert.ok(await bar.executeJavaScript("!window.pilot.model && !window.pilot.mode && !window.pilot.select"))
    await bar.executeJavaScript(submitSmokeCommand)
    await check(BAR_URL, "document.querySelector('#message')?.textContent === '草稿已保留'")
    assert.equal(await bar.executeJavaScript("document.querySelector('#command').value"), '打开计算器')
    assert.deepEqual(submitted, [{text: '打开计算器', intent: 'act', owner: true, aborted: false}])
    controller.paint([{...point, width: 32, height: 20, label: '设置', kind: 'circle'}])
    await check(OVERLAY_URL, "!!document.querySelector('#overlay ellipse.ring') && !window.pilot.send")
  } finally {
    controller.dispose()
    for (const window of opened) if (!window.isDestroyed()) window.destroy()
  }
}
