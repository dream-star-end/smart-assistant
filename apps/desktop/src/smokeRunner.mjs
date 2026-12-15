import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'

import { BaseWindow, app, session } from 'electron'

import { buildMoreMenuTemplate } from './desktop-menu.mjs'
import { IPC_CHANNELS } from './ipc-contract.mjs'
import { PINNED_APP_ORIGIN } from './security-policy.mjs'
import { SMOKE_PRODUCT_ROUTE_URL, SMOKE_PRODUCT_URL } from './shell-protocol.mjs'
import {
  clickElementWithInput,
  sendKeyWithInput,
  waitForCondition,
  waitForViewLayout,
  waitForWebContentsEvent,
} from './smoke-harness.mjs'
import {
  formatSmokeFailureReport,
  resolveSmokeReportMode,
  shouldWriteSmokeFailureReport,
} from './smokeReport.mjs'
import { calculateViewBounds } from './window-layout.mjs'

export function createSmokeRunner({
  SMOKE_TIMEOUT_MS,
  smokeTest,
  smokeLocalHost,
  state,
  createMainWindow,
  homeProduct,
  isAlive,
  markProductFailed,
  menuActions,
  navigationSnapshot,
  openMoreMenu,
  pushShellState,
  shellStateSnapshot,
}) {
  async function writeOptionalSmokeScreenshot({
    window,
    shell,
    product,
    shellContents,
    productContents,
  }) {
    const screenshotPath = process.env.OPENCLAUDE_SMOKE_SCREENSHOT_PATH
    if (screenshotPath === undefined || screenshotPath === '') return false
    assert.equal(
      path.isAbsolute(screenshotPath),
      true,
      'OPENCLAUDE_SMOKE_SCREENSHOT_PATH must be an absolute path',
    )
    assert.ok(
      [SMOKE_PRODUCT_URL, SMOKE_PRODUCT_ROUTE_URL].includes(productContents.getURL()),
      'visual smoke capture must use the local product fixture',
    )
    assert.equal(state.shellMode, 'downloads', 'visual smoke capture requires the downloads surface')
    assert.equal(product.getVisible(), false, 'visual smoke capture must hide the product view')

    await waitForViewLayout(window, shell, product, 1280, 800, 'downloads')
    productContents.setZoomFactor(1)
    shellContents.setZoomFactor(1)
    shellContents.send(IPC_CHANNELS.state, {
      ...shellStateSnapshot(),
      shellMode: 'downloads',
      theme: { mode: 'light', forcedColors: false, reduceTransparency: true },
    })
    await shellContents.executeJavaScript(`new Promise((resolve) => {
      document.documentElement.dataset.visualCapture = 'true'
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    })`)

    try {
      assert.equal(
        await shellContents.executeJavaScript(
          "document.documentElement.dataset.theme === 'light' && document.body.dataset.shellMode === 'downloads'",
        ),
        true,
        'visual smoke capture did not settle into its canonical light downloads state',
      )
      const image = await shellContents.capturePage()
      const png = image.toPNG()
      assert.ok(png.length > 0, 'visual smoke capture produced an empty PNG')
      await writeFile(screenshotPath, png, { mode: 0o600 })
    } finally {
      await shellContents.executeJavaScript(
        "delete document.documentElement.dataset.visualCapture",
      )
      pushShellState()
    }
    return true
  }

  function companionScreenshotPath(screenshotPath, suffix) {
    const parsed = path.parse(screenshotPath)
    return path.join(parsed.dir, `${parsed.name}-${suffix}${parsed.ext || '.png'}`)
  }

  function assertNativeFrame(window, shell, product) {
    const content = window.getContentBounds()
    const outer = window.getBounds()
    assert.equal(window.getTitle(), '从简')
    if (process.platform === 'win32' || process.platform === 'darwin') {
      assert.ok(outer.height > content.height, 'OS title bar must live outside both renderers')
      if (!window.isMaximized()) assert.ok(content.y > outer.y, 'OS caption has no top inset')
    }
    assert.equal(product.getVisible(), true)
    assert.deepEqual(product.getBounds(), { x: 0, y: 0, width: content.width, height: content.height })
    assert.equal(shell.getVisible(), false, 'shell cannot intercept pointer input')
    assert.equal(shell.getBounds().height, 0)
  }

  async function runSmokeContract() {
    state.smokeMenuOpenCount = 0
    const context = await createMainWindow({
      startUrl: SMOKE_PRODUCT_URL,
      appOrigin: PINNED_APP_ORIGIN,
      isSmoke: true,
    })
    const { window, shellView: smokeShellView, productView: smokeProductView } = context
    const shellContents = smokeShellView.webContents
    const productContents = smokeProductView.webContents

    assert.notStrictEqual(shellContents.session, productContents.session)
    assert.equal(window.contentView.children.length, 2)
    assert.strictEqual(window.contentView.children[0], smokeProductView)
    assert.strictEqual(window.contentView.children[1], smokeShellView)

    const bridgeShape = await shellContents.executeJavaScript(`(() => {
      const bridge = window.auroraDesktop
      window.__auroraSmokeStates = []
      window.__auroraSmokeUnsubscribe = bridge.subscribe((state) => {
        window.__auroraSmokeStates.push(state)
      })
      bridge.send({ type: 'ready' })
      return {
        frozen: Object.isFrozen(bridge),
        keys: Object.keys(bridge).sort(),
        send: typeof bridge.send,
        subscribe: typeof bridge.subscribe,
      }
    })()`)
    assert.equal(bridgeShape.frozen, true)
    assert.deepEqual(bridgeShape.keys, [
      'beginNativeOAuth',
      'localSettings',
      'profiles',
      'send',
      'settings',
      'subscribe',
      'update',
    ])
    assert.equal(bridgeShape.send, 'function')
    assert.equal(bridgeShape.subscribe, 'function')
    await waitForCondition(
      () => shellContents.executeJavaScript('window.__auroraSmokeStates.length > 0'),
      'trusted shell did not receive an initial state snapshot',
    )

    assertNativeFrame(window, smokeShellView, smokeProductView)
    assert.equal(await shellContents.executeJavaScript(
      "document.querySelector('.command-surface, #more-menu-button, #downloads-button') === null",
    ), true, 'native window must not carry a second web title bar')

    shellContents.send(IPC_CHANNELS.state, {
      ...shellStateSnapshot(),
      theme: { mode: 'dark', forcedColors: false, reduceTransparency: true },
    })
    let reducedTransparencyStyle = null
    await waitForCondition(
      async () => {
        reducedTransparencyStyle = await shellContents.executeJavaScript(`(() => {
          const surface = document.querySelector('.downloads-scrim')
          const style = getComputedStyle(surface)
          return {
            attribute: document.documentElement.dataset.reduceTransparency,
            backdropFilter: style.backdropFilter,
            backgroundColor: style.backgroundColor,
          }
        })()`)
        return (
          reducedTransparencyStyle.attribute === 'true' &&
          reducedTransparencyStyle.backdropFilter === 'none' &&
          reducedTransparencyStyle.backgroundColor !== 'rgba(0, 0, 0, 0)'
        )
      },
      'reduced-transparency CSS did not settle into its opaque state',
    ).catch((error) => {
      throw new Error(`${error.message}; last state: ${JSON.stringify(reducedTransparencyStyle)}`)
    })
    assert.equal(reducedTransparencyStyle.attribute, 'true')
    assert.equal(reducedTransparencyStyle.backdropFilter, 'none')
    assert.notEqual(reducedTransparencyStyle.backgroundColor, 'rgba(0, 0, 0, 0)')
    shellContents.send(IPC_CHANNELS.state, {
      ...shellStateSnapshot(),
      theme: { mode: 'light', forcedColors: true, reduceTransparency: false },
    })
    let forcedColorsStyle = null
    await waitForCondition(
      async () => {
        forcedColorsStyle = await shellContents.executeJavaScript(`(() => {
          const surface = document.querySelector('.downloads-scrim')
          const style = getComputedStyle(surface)
          const iconStyle = getComputedStyle(document.querySelector('#downloads-close .fluent-icon'))
          return {
            attribute: document.documentElement.dataset.forcedColors,
            backdropFilter: style.backdropFilter,
            backgroundColor: style.backgroundColor,
            iconBackgroundColor: iconStyle.backgroundColor,
            iconForcedColorAdjust: iconStyle.forcedColorAdjust,
          }
        })()`)
        return (
          forcedColorsStyle.attribute === 'true' &&
          forcedColorsStyle.backdropFilter === 'none' &&
          forcedColorsStyle.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
          forcedColorsStyle.iconBackgroundColor !== 'rgba(0, 0, 0, 0)' &&
          forcedColorsStyle.iconForcedColorAdjust === 'none'
        )
      },
      'forced-colors CSS did not settle into its opaque system-color state',
    ).catch((error) => {
      throw new Error(`${error.message}; last state: ${JSON.stringify(forcedColorsStyle)}`)
    })
    assert.equal(forcedColorsStyle.attribute, 'true')
    assert.equal(forcedColorsStyle.backdropFilter, 'none')
    assert.notEqual(forcedColorsStyle.backgroundColor, 'rgba(0, 0, 0, 0)')
    assert.notEqual(forcedColorsStyle.iconBackgroundColor, 'rgba(0, 0, 0, 0)')
    assert.equal(forcedColorsStyle.iconForcedColorAdjust, 'none')
    pushShellState()

    shellContents.send(IPC_CHANNELS.state, {
      ...shellStateSnapshot(),
      downloads: [
        {
          id: 'smoke-progressing',
          name: 'unknown-size.zip',
          state: 'progressing',
          progress: null,
          canShow: false,
        },
        {
          id: 'smoke-failed',
          name: 'moved.txt',
          state: 'failed',
          progress: null,
          canShow: false,
        },
      ],
    })
    await waitForCondition(
      () =>
        shellContents.executeJavaScript("document.querySelectorAll('.download-item').length === 2"),
      'shell did not render sanitized download states',
    )
    assert.deepEqual(
      await shellContents.executeJavaScript(
        "[...document.querySelectorAll('.download-meta > span')].map((node) => node.textContent)",
      ),
      ['正在下载', '文件不可用'],
    )
    assert.deepEqual(
      await shellContents.executeJavaScript(`(() => {
        const progress = document.querySelector(
          '.download-item[data-state="progressing"] .download-meta progress',
        )
        return { exists: Boolean(progress), hasValue: progress?.hasAttribute('value') ?? true }
      })()`),
      { exists: true, hasValue: false },
      'unknown-size download must render an indeterminate progress element',
    )
    pushShellState()

    const productGlobals = await productContents.executeJavaScript(`({
      process: typeof globalThis.process,
      require: typeof globalThis.require,
      bridge: typeof globalThis.auroraDesktop,
      processProbe: document.querySelector('#probe-process')?.dataset.safe,
      requireProbe: document.querySelector('#probe-require')?.dataset.safe,
      bridgeProbe: document.querySelector('#probe-bridge')?.dataset.safe,
    })`)
    assert.equal(productGlobals.process, 'undefined')
    assert.equal(productGlobals.require, 'undefined')
    assert.equal(productGlobals.bridge, 'undefined')
    assert.equal(productGlobals.processProbe, 'true')
    assert.equal(productGlobals.requireProbe, 'true')
    assert.equal(productGlobals.bridgeProbe, 'true')

    const initialRoute = await productContents.executeJavaScript(
      "document.querySelector('#fixture-route').textContent",
    )
    await productContents.loadURL(SMOKE_PRODUCT_ROUTE_URL)
    await waitForCondition(
      () => productContents.navigationHistory.canGoBack(),
      'fixture route navigation did not create a back entry',
    )
    const pushedRoute = await productContents.executeJavaScript(
      "document.querySelector('#fixture-route').textContent",
    )
    assert.notEqual(pushedRoute, initialRoute)

    await shellContents.executeJavaScript("window.auroraDesktop.send({ type: 'back' })")
    await waitForCondition(
      async () =>
        (await productContents.executeJavaScript(
          "document.querySelector('#fixture-route').textContent",
        )) === initialRoute,
      'shell back command did not navigate the product fixture',
    )
    assert.equal(productContents.navigationHistory.canGoForward(), true)

    await shellContents.executeJavaScript("window.auroraDesktop.send({ type: 'forward' })")
    await waitForCondition(
      async () =>
        (await productContents.executeJavaScript(
          "document.querySelector('#fixture-route').textContent",
        )) === pushedRoute,
      'shell forward command did not navigate the product fixture',
    )

    const reloadCount = Number(
      await productContents.executeJavaScript(
        "document.querySelector('#fixture-reload-count').textContent",
      ),
    )
    const didReload = waitForWebContentsEvent(productContents, 'did-finish-load')
    await shellContents.executeJavaScript("window.auroraDesktop.send({ type: 'reload' })")
    await didReload
    const nextReloadCount = Number(
      await productContents.executeJavaScript(
        "document.querySelector('#fixture-reload-count').textContent",
      ),
    )
    assert.ok(nextReloadCount > reloadCount)

    const menuTemplate = buildMoreMenuTemplate({
      platform: process.platform,
      actions: menuActions(),
      navigation: navigationSnapshot(),
    })
    assert.equal(buildMoreMenuTemplate.length, 0)
    assert.equal(openMoreMenu.length, 0)
    assert.deepEqual(
      menuTemplate.filter((item) => item.type !== 'separator').map((item) => item.label),
      [
        '后退',
        '前进',
        '重新加载',
        '主页',
        '放大',
        '缩小',
        '重置缩放',
        '下载记录',
        '打开下载文件夹',
        '本地模式与工作区设置…',
        '服务器与设置…',
        '开机自启',
        '检查更新',
        '关于从简',
      ],
    )
    if (process.platform === 'darwin') {
      assert.deepEqual(menuTemplate.filter((item) => item.accelerator).map(item => item.accelerator), ['CmdOrCtrl+J', 'CmdOrCtrl+,'])
    } else {
      assert.deepEqual(
        menuTemplate.filter((item) => item.accelerator).map((item) => item.accelerator),
        ['Alt+Left', 'Alt+Right', 'CmdOrCtrl+R', 'CmdOrCtrl+Plus', 'CmdOrCtrl+-', 'CmdOrCtrl+0', 'CmdOrCtrl+J', 'CmdOrCtrl+,'],
      )
      assert.equal(
        menuTemplate.filter((item) => item.accelerator).every((item) => item.registerAccelerator === false),
        true,
      )
    }
    assert.equal(menuTemplate.filter((item) => typeof item.click === 'function').length, 14)
    assert.equal(menuTemplate[0].enabled, navigationSnapshot().canGoBack)
    assert.equal(menuTemplate[1].enabled, navigationSnapshot().canGoForward)

    const previousMenuOpenCount = state.smokeMenuOpenCount
    await sendKeyWithInput(window, productContents, 'F6')
    await waitForCondition(
      () => state.smokeMenuOpenCount === previousMenuOpenCount + 1,
      'F6 did not invoke the native-menu command stub',
    )
    assert.equal(state.shellMode, 'toolbar', 'native More menu changed the shell mode')

    await sendKeyWithInput(window, productContents, 'J', [process.platform === 'darwin' ? 'meta' : 'control'])
    await waitForCondition(
      () => smokeShellView.getVisible() && smokeShellView.getBounds().height > 0,
      'downloads shortcut did not expand the shell view',
    )
    let downloadsFocusSnapshot = null
    await waitForCondition(
      async () => {
        downloadsFocusSnapshot = await shellContents.executeJavaScript(`({
          shellMode: document.body.dataset.shellMode,
          dialogVisible: !document.querySelector('#downloads-layer').hidden,
          activeElement: document.activeElement?.id || document.activeElement?.tagName || null,
        })`)
        downloadsFocusSnapshot.shellFocused = shellContents.isFocused()
        return (
          downloadsFocusSnapshot.shellFocused === true &&
          downloadsFocusSnapshot.shellMode === 'downloads' &&
          downloadsFocusSnapshot.dialogVisible === true &&
          downloadsFocusSnapshot.activeElement === 'downloads-close'
        )
      },
      'downloads drawer did not expose modal state and keyboard focus',
    ).catch((error) => {
      throw new Error(`${error.message}; last state: ${JSON.stringify(downloadsFocusSnapshot)}`)
    })
    const expandedLayout = calculateViewBounds(window.getContentBounds(), {
      shellMode: 'downloads',
    })
    assert.deepEqual(smokeShellView.getBounds(), expandedLayout.shell)
    assert.deepEqual(smokeProductView.getBounds(), expandedLayout.product)
    assert.equal(smokeProductView.getVisible(), false, 'downloads did not hide the product view')
    assert.equal(productContents.isFocused(), false, 'hidden product retained native focus')

    const completedDownload = {
      id: 'smoke-completed',
      name: 'Clarvy-notes.txt',
      state: 'completed',
      progress: 1,
      canShow: true,
    }
    shellContents.send(IPC_CHANNELS.state, {
      ...shellStateSnapshot(),
      downloads: [completedDownload, { id: 'smoke-live', name: 'archive.zip', state: 'progressing', progress: 0.25, canShow: false }],
    })
    await waitForCondition(
      () =>
        shellContents.executeJavaScript(
          "document.querySelector('.show-download-button') !== null",
        ),
      'downloads drawer did not render the focus restoration fixture',
    )
    await shellContents.executeJavaScript("document.querySelector('.show-download-button').focus()")
    shellContents.send(IPC_CHANNELS.state, {
      ...shellStateSnapshot(),
      downloads: [completedDownload, { id: 'smoke-live', name: 'archive.zip', state: 'progressing', progress: 0.5, canShow: false }],
    })
    await waitForCondition(
      () =>
        shellContents.executeJavaScript(`
          document.activeElement?.classList.contains('show-download-button') === true &&
          document.activeElement.closest('.download-item')?.dataset.downloadId === 'smoke-completed'
        `),
      'download refresh did not preserve focus inside the modal dialog',
    )
    pushShellState()

    await sendKeyWithInput(window, shellContents, '0', ['control'])
    await shellContents.executeJavaScript(
      'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
    )
    assert.equal(state.shellMode, 'downloads', 'modal shortcut dismissed the downloads surface')
    assert.equal(smokeProductView.getVisible(), false, 'modal shortcut revealed the product view')
    assert.equal(productContents.isFocused(), false, 'modal shortcut focused the hidden product view')
    assert.equal(shellContents.isFocused(), true, 'modal shortcut moved focus out of the shell')
    await sendKeyWithInput(window, shellContents, 'F6')
    await shellContents.executeJavaScript(
      'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
    )
    assert.equal(state.shellMode, 'downloads', 'modal F6 dismissed the downloads surface')
    assert.equal(smokeProductView.getVisible(), false, 'modal F6 revealed the product view')
    assert.equal(productContents.isFocused(), false, 'modal F6 focused the hidden product view')
    assert.equal(shellContents.isFocused(), true, 'modal F6 moved focus out of the shell')

    await waitForViewLayout(window, smokeShellView, smokeProductView, 520, 360, 'downloads')
    assert.deepEqual(
      await shellContents.executeJavaScript(`(() => {
        const dialog = document.querySelector('#downloads-dialog')
        const empty = document.querySelector('#downloads-empty')
        const bounds = dialog.getBoundingClientRect()
        return {
          insideViewport:
            bounds.left >= 0 &&
            bounds.top >= 0 &&
            bounds.right <= innerWidth &&
            bounds.bottom <= innerHeight,
          noHorizontalOverflow: document.documentElement.scrollWidth === innerWidth,
          emptyVisible: empty.hidden === false && empty.clientHeight > 0,
          emptyFits: empty.scrollHeight <= empty.clientHeight,
          heading: document.querySelector('#downloads-heading').innerText.trim(),
        }
      })()`),
      {
        insideViewport: true,
        noHorizontalOverflow: true,
        emptyVisible: true,
        emptyFits: true,
        heading: '下载记录',
      },
      '520x360 downloads surface clipped or overflowed',
    )
    await waitForViewLayout(window, smokeShellView, smokeProductView, 1000, 700, 'downloads')

    await writeOptionalSmokeScreenshot({
      window,
      shell: smokeShellView,
      product: smokeProductView,
      shellContents,
      productContents,
    })

    await sendKeyWithInput(window, shellContents, 'Escape')
    await waitForCondition(
      () => !smokeShellView.getVisible() && smokeShellView.getBounds().height === 0,
      'Escape did not collapse the downloads view',
    )
    await waitForCondition(
      async () =>
        await shellContents.executeJavaScript(
          "document.body.dataset.shellMode === 'toolbar' && document.querySelector('#downloads-layer').hidden",
        ),
      'downloads close did not restore toolbar state',
    )
    await productContents.executeJavaScript(
      'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
    )
    assert.equal(productContents.isFocused(), true, 'downloads close did not keep product focus')
    assert.equal(shellContents.isFocused(), false, 'shell stole focus after downloads close')
    assert.equal(smokeProductView.getVisible(), true, 'downloads close did not reveal the product')

    markProductFailed('load-failed')
    await waitForCondition(
      async () =>
        shellContents.isFocused() &&
        (await shellContents.executeJavaScript(
          "document.body.dataset.shellMode === 'offline' && document.querySelector('#offline-title')?.textContent === '页面加载失败'",
        )),
      'non-network load failure did not show the focused recovery surface',
    )
    assert.equal(smokeProductView.getVisible(), false, 'recovery did not hide the product view')
    assert.equal(productContents.isFocused(), false, 'recovery left the product focused')

    const offlineLoadingSnapshot = new Promise((resolve) => {
      productContents.once('did-start-loading', () => {
        resolve({
          shellMode: state.shellMode,
          productVisible: smokeProductView.getVisible(),
          productFocused: productContents.isFocused(),
          shellFocused: shellContents.isFocused(),
        })
      })
    })
    const offlineReloadFinished = waitForWebContentsEvent(productContents, 'did-finish-load')
    await clickElementWithInput(window, shellContents, '#offline-retry')
    assert.deepEqual(
      await offlineLoadingSnapshot,
      {
        shellMode: 'offline',
        productVisible: false,
        productFocused: false,
        shellFocused: true,
      },
      'offline retry did not preserve recovery focus while the product started loading',
    )
    await offlineReloadFinished
    assert.ok([SMOKE_PRODUCT_URL, SMOKE_PRODUCT_ROUTE_URL].includes(productContents.getURL()), 'offline retry left the local fixture')
    await waitForCondition(
      async () =>
        smokeProductView.getVisible() === true &&
        productContents.isFocused() &&
        (await shellContents.executeJavaScript("document.body.dataset.shellMode === 'toolbar'")),
      'successful retry did not restore the visible, focused product',
    )

    const recoveredHome = waitForWebContentsEvent(productContents, 'did-finish-load')
    assert.equal(homeProduct(), true, 'recovered product did not accept the Home action')
    await recoveredHome
    await clickElementWithInput(window, productContents, '#fixture-push-route')
    await waitForCondition(
      async () =>
        (await productContents.executeJavaScript(
          "document.querySelector('#fixture-route').textContent",
        )) === pushedRoute,
      'recovered product view did not accept real pointer input',
    )

    menuTemplate.find(item => item.id === 'open-settings').click()
    await waitForCondition(
      async () => smokeShellView.getVisible() && shellContents.isFocused() &&
        (await shellContents.executeJavaScript("document.activeElement?.id === 'settings-close'")),
      'native settings menu did not focus the trusted settings view',
    )
    await clickElementWithInput(window, shellContents, '#settings-close')
    await waitForCondition(() => productContents.isFocused(), 'closing settings lost product focus')
    assertNativeFrame(window, smokeShellView, smokeProductView)

    const screenshotPath = process.env.OPENCLAUDE_SMOKE_SCREENSHOT_PATH
    if (screenshotPath) {
      assert.ok(path.isAbsolute(screenshotPath))
      assert.ok([SMOKE_PRODUCT_URL, SMOKE_PRODUCT_ROUTE_URL].includes(productContents.getURL()))
      await waitForViewLayout(window, smokeShellView, smokeProductView, 1280, 800, 'toolbar')
      const image = await productContents.capturePage()
      assert.deepEqual(image.getSize(), { width: 1280, height: 800 })
      await writeFile(companionScreenshotPath(screenshotPath, 'product'), image.toPNG(), { mode: 0o600 })
    }

    window.setMinimumSize(1, 1)
    await waitForViewLayout(window, smokeShellView, smokeProductView, 520, 360, 'toolbar')
    await waitForViewLayout(window, smokeShellView, smokeProductView, 1366, 768, 'toolbar')
    assertNativeFrame(window, smokeShellView, smokeProductView)
    if (process.platform === 'win32') {
      window.maximize()
      await waitForCondition(
        () => window.isMaximized() && smokeProductView.getBounds().width === window.getContentBounds().width,
        'window did not maximize with its product view',
      )
      assertNativeFrame(window, smokeShellView, smokeProductView)
      window.unmaximize()
      await waitForCondition(() => !window.isMaximized(), 'window did not restore')
      await waitForViewLayout(window, smokeShellView, smokeProductView, 1366, 768, 'toolbar')
      assertNativeFrame(window, smokeShellView, smokeProductView)
    }

    await shellContents.executeJavaScript('window.__auroraSmokeUnsubscribe()')
    window.close()
    await waitForCondition(
      () => shellContents.isDestroyed() && productContents.isDestroyed(),
      'closing BaseWindow did not destroy both child webContents',
    )
  }

  async function runSmokeTest() {
    let timeout
    try {
      await Promise.race([
        runSmokeContract(),
        new Promise((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error('desktop smoke exceeded its hard timeout')),
            SMOKE_TIMEOUT_MS,
          )
        }),
      ])
      return 0
    } catch (error) {
      console.error('[windows] smoke failed:', error instanceof Error ? error.stack : error)
      await writeSmokeFailureReport('smoke', error)
      if (isAlive(state.mainWindow)) state.mainWindow.close()
      return 1
    } finally {
      clearTimeout(timeout)
    }
  }

  async function writeSmokeFailureReport(stage, error) {
    if (!shouldWriteSmokeFailureReport({ smokeTest, smokeLocalHost })) return
    const reportPath = process.env.OPENCLAUDE_SMOKE_REPORT_PATH
    if (typeof reportPath !== 'string' || reportPath.length === 0 || reportPath.length > 32_767)
      return

    const mode = resolveSmokeReportMode({ stage, smokeTest, smokeLocalHost })
    try {
      await writeFile(reportPath, formatSmokeFailureReport({ stage, error, mode }), {
        encoding: 'utf8',
        mode: 0o600,
      })
    } catch (reportError) {
      console.error(
        '[windows] could not write smoke report:',
        reportError instanceof Error ? reportError.message : reportError,
      )
    }
  }


  return { runSmokeContract, runSmokeTest, writeSmokeFailureReport }
}
