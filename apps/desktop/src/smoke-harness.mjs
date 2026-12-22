import assert from 'node:assert/strict'

import { calculateViewBounds } from './window-layout.mjs'

// Run the same menu contract in Node on each platform and in the packaged app
// with the real main-process actions. Never invoke a file picker during smoke.
export function assertDesktopMenuContract(menuTemplate, platform) {
  const items = menuTemplate.filter((item) => item.type !== 'separator')
  assert.deepEqual(items.map((item) => item.label), [
    '后退',
    '前进',
    '重新加载',
    '主页',
    '放大',
    '缩小',
    '重置缩放',
    '下载记录',
    '打开下载文件夹',
    '打开项目文件夹…',
    '跨设备访问…',
    '设置…',
    '我的电脑设置…',
    '桌面端设置…',
    '开机自启',
    '检查更新',
    '关于从简',
  ])
  const shortcuts = items.filter((item) => item.accelerator)
  const native = ['CmdOrCtrl+J', 'CmdOrCtrl+O', 'CmdOrCtrl+,']
  const navigation = ['Alt+Left', 'Alt+Right', 'CmdOrCtrl+R', 'CmdOrCtrl+Plus', 'CmdOrCtrl+-', 'CmdOrCtrl+0']
  assert.deepEqual(
    shortcuts.map((item) => item.accelerator),
    platform === 'darwin' ? native : [...navigation, ...native],
  )
  assert.ok(shortcuts.every((item) => item.registerAccelerator === false))
  assert.equal(items.find(item => item.id === 'open-project')?.accelerator, 'CmdOrCtrl+O')
  assert.equal(items.find(item => item.id === 'open-settings')?.accelerator, 'CmdOrCtrl+,')
  assert.equal(items.find(item => item.id === 'open-desktop-settings')?.accelerator, undefined)
  assert.equal(items.find(item => item.id === 'remote-access').accelerator, undefined)
  assert.equal(menuTemplate.filter((item) => typeof item.click === 'function').length, 17)
}

export function waitForCondition(check, message, timeoutMs = 4_000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = async () => {
      try {
        if (await check()) {
          resolve()
          return
        }
      } catch (error) {
        reject(error)
        return
      }
      if (Date.now() >= deadline) {
        reject(new Error(message))
        return
      }
      setTimeout(poll, 25)
    }
    void poll()
  })
}

export function waitForWebContentsEvent(webContents, eventName, timeoutMs = 4_000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      webContents.removeListener(eventName, onEvent)
      reject(new Error(`timed out waiting for ${eventName}`))
    }, timeoutMs)
    const onEvent = (...args) => {
      clearTimeout(timeout)
      resolve(args)
    }
    webContents.once(eventName, onEvent)
  })
}

export async function elementCenter(webContents, selector) {
  const point = await webContents.executeJavaScript(`((selector) => {
    const element = document.querySelector(selector)
    if (!element) return null
    const bounds = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    if (
      bounds.width <= 0 ||
      bounds.height <= 0 ||
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.pointerEvents === 'none'
    ) {
      return null
    }
    return {
      x: Math.floor(bounds.left + bounds.width / 2),
      y: Math.floor(bounds.top + bounds.height / 2),
    }
  })(${JSON.stringify(selector)})`)
  assert.ok(point, `expected ${selector} to be visible and interactive`)
  return point
}

export async function focusWebContentsForInput(window, webContents, action) {
  await waitForCondition(
    async () => {
      if (!window || window.isDestroyed?.()) return false
      if (!window.isVisible()) window.show()
      window.focus()
      webContents.focus()
      await webContents.executeJavaScript(
        'new Promise((resolve) => requestAnimationFrame(resolve))',
      )
      return window.isFocused() && webContents.isFocused()
    },
    `host window and target WebContents did not acquire native focus for ${action}`,
  ).catch((error) => {
    throw new Error(
      `${error.message}; windowFocused=${window?.isFocused?.() === true}; ` +
        `webContentsFocused=${webContents.isFocused()}`,
    )
  })
}

export async function clickElementWithInput(window, webContents, selector) {
  await focusWebContentsForInput(window, webContents, `click ${selector}`)
  const point = await elementCenter(webContents, selector)
  webContents.sendInputEvent({ type: 'mouseMove', ...point })
  webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
  await new Promise((resolve) => setTimeout(resolve, 20))
  webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
  await new Promise((resolve) => setTimeout(resolve, 20))
}

export async function sendKeyWithInput(window, webContents, keyCode, modifiers = []) {
  await focusWebContentsForInput(window, webContents, `key ${keyCode}`)
  webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
  webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
}

export async function waitForViewLayout(window, shell, product, width, height, mode) {
  const prevBounds = window.getContentBounds()
  window.setContentSize(width, height)
  await waitForCondition(() => {
    const bounds = window.getContentBounds()
    const exactMatch = bounds.width === width && bounds.height === height
    const growing = width > prevBounds.width || height > prevBounds.height
    // macOS AppKit clamps NSWindow content size to the visible display workArea
    // (e.g. headless CI VMs with a 1024x768 virtual display minus menu bar/titlebar).
    // On darwin, when growing a window, accept a system-clamped size as long as
    // the window grew toward the requested bounds AND both child views match
    // calculateViewBounds(bounds, { shellMode: mode }).
    const darwinClampedMatch =
      process.platform === 'darwin' &&
      growing &&
      bounds.width > 0 &&
      bounds.height > 0 &&
      bounds.width <= width &&
      bounds.height <= height &&
      (width <= prevBounds.width ? bounds.width === width : bounds.width > prevBounds.width) &&
      (height <= prevBounds.height ? bounds.height === height : bounds.height > prevBounds.height)
    if (!exactMatch && !darwinClampedMatch) return false
    const expected = calculateViewBounds(bounds, { shellMode: mode })
    return (
      JSON.stringify(shell.getBounds()) === JSON.stringify(expected.shell) &&
      JSON.stringify(product.getBounds()) === JSON.stringify(expected.product)
    )
  }, `child view bounds did not match ${width}x${height} (last=${JSON.stringify(window.getContentBounds())})`)
}
