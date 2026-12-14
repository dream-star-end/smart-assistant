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
import { TOOLBAR_HEIGHT, calculateViewBounds } from './window-layout.mjs'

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

  async function writeOptionalToolbarScreenshots({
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
      'toolbar capture must use the local product fixture',
    )
    assert.equal(state.shellMode, 'toolbar', 'toolbar capture requires the normal workspace surface')
    assert.equal(product.getVisible(), true, 'toolbar capture requires the visible product view')

    await waitForViewLayout(window, shell, product, 1280, 800, 'toolbar')
    productContents.setZoomFactor(1)
    shellContents.setZoomFactor(1)
    shellContents.send(IPC_CHANNELS.state, {
      ...shellStateSnapshot(),
      shellMode: 'toolbar',
      theme: { mode: 'light', forcedColors: false, reduceTransparency: true },
    })
    await Promise.all([
      shellContents.executeJavaScript(`new Promise((resolve) => {
        document.documentElement.dataset.visualCapture = 'true'
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      })`),
      productContents.executeJavaScript(`new Promise((resolve) => {
        document.documentElement.dataset.visualCapture = 'true'
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      })`),
    ])

    try {
      assert.equal(
        await shellContents.executeJavaScript(
          "document.documentElement.dataset.theme === 'light' && document.body.dataset.shellMode === 'toolbar'",
        ),
        true,
        'toolbar capture did not settle into its canonical light state',
      )
      const [shellImage, productImage] = await Promise.all([
        shellContents.capturePage(),
        productContents.capturePage(),
      ])
      assert.deepEqual(shellImage.getSize(), { width: 1280, height: TOOLBAR_HEIGHT })
      assert.deepEqual(productImage.getSize(), {
        width: 1280,
        height: 800 - TOOLBAR_HEIGHT,
      })
      const toolbarPath = companionScreenshotPath(screenshotPath, 'toolbar')
      const productPath = companionScreenshotPath(screenshotPath, 'product')
      await Promise.all([
        writeFile(toolbarPath, shellImage.toPNG(), { mode: 0o600 }),
        writeFile(productPath, productImage.toPNG(), { mode: 0o600 }),
      ])
    } finally {
      await Promise.all([
        shellContents.executeJavaScript("delete document.documentElement.dataset.visualCapture"),
        productContents.executeJavaScript("delete document.documentElement.dataset.visualCapture"),
      ])
      pushShellState()
    }
    return true
  }

  const SHELL_CHROME_CONTRACT_SCRIPT = `(() => {
    const overlayActive = document.documentElement.dataset.overlayActive === 'true'
    const region = (selector) => getComputedStyle(document.querySelector(selector)).webkitAppRegion
    const hitRect = (selector) => {
      const bounds = document.querySelector(selector).getBoundingClientRect()
      return { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom }
    }
    function envNumber(name) {
      const probe = document.createElement('div')
      probe.style.position = 'absolute'
      probe.style.width = 'env(' + name + ', -1px)'
      document.body.append(probe)
      const value = Number.parseFloat(getComputedStyle(probe).width)
      probe.remove()
      return Number.isFinite(value) ? value : -1
    }
    return {
      overlayActive,
      brandRegion: region('.brand'),
      spacerRegion: region('.command-spacer'),
      downloadsRegion: region('#downloads-button'),
      moreRegion: region('#more-menu-button'),
      statusRegion: region('#connection-status'),
      downloads: hitRect('#downloads-button'),
      more: hitRect('#more-menu-button'),
      status: hitRect('#connection-status'),
      brand: hitRect('.brand'),
      statusVisible: document.querySelector('#connection-status').getBoundingClientRect().width > 0,
      titlebarAreaX: envNumber('titlebar-area-x'),
      titlebarAreaWidth: envNumber('titlebar-area-width'),
      titlebarAreaHeight: envNumber('titlebar-area-height'),
      wcoReady: document.documentElement.dataset.wcoReady,
      paddingRight: Number.parseFloat(getComputedStyle(document.querySelector('.command-surface')).paddingRight),
      moreRight: document.querySelector('#more-menu-button').getBoundingClientRect().right,
      surfaceRight: document.querySelector('.command-surface').getBoundingClientRect().right,
    }
  })()`

  function overlayChromeSettled(chromeContract, overlayIsActive) {
    if (!chromeContract || chromeContract.overlayActive !== overlayIsActive) return false
    if (overlayIsActive !== true) return chromeContract.wcoReady === 'false'
    if (chromeContract.wcoReady === 'true') {
      return chromeContract.titlebarAreaWidth > 0 && chromeContract.titlebarAreaHeight > 0
    }
    return (
      chromeContract.wcoReady === 'false' &&
      chromeContract.paddingRight >= 139 &&
      chromeContract.moreRight <= chromeContract.surfaceRight - 139
    )
  }

  function assertShellChromeContract(chromeContract, overlayIsActive) {
    assert.equal(chromeContract.overlayActive, overlayIsActive)
    assert.equal(chromeContract.downloadsRegion, 'no-drag')
    assert.equal(chromeContract.moreRegion, 'no-drag')
    assert.equal(chromeContract.statusRegion, 'no-drag')
    if (overlayIsActive !== true) {
      assert.equal(chromeContract.wcoReady, 'false')
      assert.notEqual(chromeContract.brandRegion, 'drag')
      assert.notEqual(chromeContract.spacerRegion, 'drag')
      return
    }
    if (chromeContract.wcoReady === 'true') {
      assert.ok(chromeContract.titlebarAreaWidth > 0, 'win32 overlay must expose a positive WCO width')
      assert.ok(
        chromeContract.titlebarAreaHeight > 0,
        'win32 overlay must expose a positive WCO height',
      )
      assert.equal(chromeContract.brandRegion, 'drag')
      assert.equal(chromeContract.spacerRegion, 'drag')
      const safeLeft = chromeContract.titlebarAreaX
      const safeRight = chromeContract.titlebarAreaX + chromeContract.titlebarAreaWidth
      const safeTop = 0
      const safeBottom = chromeContract.titlebarAreaHeight
      const names = ['downloads', 'more', 'brand']
      if (chromeContract.statusVisible) names.push('status')
      for (const name of names) {
        assert.ok(chromeContract[name].left >= safeLeft - 1, `${name} left escaped WCO safe area`)
        assert.ok(chromeContract[name].right <= safeRight + 1, `${name} right escaped WCO safe area`)
        assert.ok(chromeContract[name].top >= safeTop - 1, `${name} top escaped WCO safe area`)
        assert.ok(chromeContract[name].bottom <= safeBottom + 1, `${name} bottom escaped WCO safe area`)
      }
      return
    }
    assert.equal(chromeContract.wcoReady, 'false')
    assert.ok(chromeContract.paddingRight >= 139, 'unready overlay must reserve caption-button space')
    assert.notEqual(chromeContract.brandRegion, 'drag')
    assert.notEqual(chromeContract.spacerRegion, 'drag')
    assert.ok(
      chromeContract.moreRight <= chromeContract.surfaceRight - 139,
      'More button entered the unready caption reserve',
    )
  }

  async function waitForShellChromeContract(shellContents, overlayIsActive, message) {
    let chromeContract = null
    await waitForCondition(
      async () => {
        chromeContract = await shellContents.executeJavaScript(SHELL_CHROME_CONTRACT_SCRIPT)
        return overlayChromeSettled(chromeContract, overlayIsActive)
      },
      message,
    ).catch((error) => {
      throw new Error(`${error.message}; last state: ${JSON.stringify(chromeContract)}`)
    })
    assertShellChromeContract(chromeContract, overlayIsActive)
    return chromeContract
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
    assert.equal(
      await shellContents.executeJavaScript(
        'document.documentElement.dataset.initialTransparencyAllowed',
      ),
      'false',
      'shell enabled transparency before receiving an authoritative native theme',
    )
    await waitForCondition(
      () => shellContents.executeJavaScript('window.__auroraSmokeStates.length > 0'),
      'trusted shell did not receive an initial state snapshot',
    )

    await waitForShellChromeContract(
      shellContents,
      state.overlayActive,
      'shell did not report caption overlay chrome contract',
    )

    let unreadyOverlay = null
    await waitForCondition(
      async () => {
        unreadyOverlay = await shellContents.executeJavaScript(`(() => {
          const root = document.documentElement
          root.dataset.overlayActive = 'true'
          root.dataset.wcoReady = 'false'
          const surface = document.querySelector('.command-surface')
          const more = document.querySelector('#more-menu-button').getBoundingClientRect()
          const surfaceBox = surface.getBoundingClientRect()
          return {
            brandRegion: getComputedStyle(document.querySelector('.brand')).webkitAppRegion,
            moreRegion: getComputedStyle(document.querySelector('#more-menu-button')).webkitAppRegion,
            paddingRight: Number.parseFloat(getComputedStyle(surface).paddingRight),
            moreRight: more.right,
            surfaceRight: surfaceBox.right,
          }
        })()`)
        return (
          unreadyOverlay &&
          unreadyOverlay.paddingRight >= 139 &&
          unreadyOverlay.brandRegion !== 'drag' &&
          unreadyOverlay.moreRegion === 'no-drag'
        )
      },
      'unready overlay did not keep controls out of the caption-button reserve',
    ).catch((error) => {
      throw new Error(`${error.message}; last state: ${JSON.stringify(unreadyOverlay)}`)
    })
    assert.ok(
      unreadyOverlay.moreRight <= unreadyOverlay.surfaceRight - 139,
      'More button entered the unready caption reserve',
    )
    pushShellState()
    await waitForShellChromeContract(
      shellContents,
      state.overlayActive,
      'shell did not restore chrome contract after unready overlay probe',
    )

    const wcoSyncBefore = Number.parseInt(
      await shellContents.executeJavaScript('document.documentElement.dataset.wcoSyncCount || "0"'),
      10,
    )
    const overlayApiPresent = await shellContents.executeJavaScript(
      'Boolean(navigator.windowControlsOverlay && typeof navigator.windowControlsOverlay.addEventListener === "function")',
    )
    await shellContents.executeJavaScript(`(() => {
      window.dispatchEvent(new Event('resize'))
      const overlay = navigator.windowControlsOverlay
      if (overlay && typeof overlay.dispatchEvent === 'function') {
        overlay.dispatchEvent(new Event('geometrychange'))
      }
    })()`)
    await waitForCondition(
      async () => {
        const count = Number.parseInt(
          await shellContents.executeJavaScript('document.documentElement.dataset.wcoSyncCount || "0"'),
          10,
        )
        return count >= wcoSyncBefore + (overlayApiPresent ? 2 : 1)
      },
      'WCO geometry listeners did not remeasure after resize/geometrychange',
    )

    shellContents.send(IPC_CHANNELS.state, {
      ...shellStateSnapshot(),
      theme: { mode: 'dark', forcedColors: false, reduceTransparency: true },
    })
    let reducedTransparencyStyle = null
    await waitForCondition(
      async () => {
        reducedTransparencyStyle = await shellContents.executeJavaScript(`(() => {
          const surface = document.querySelector('.command-surface')
          const style = getComputedStyle(surface)
          return {
            attribute: document.documentElement.dataset.reduceTransparency,
            allowTransparencyClass: surface.classList.contains('allow-transparency'),
            modifierClass: surface.classList.contains('reduce-transparency'),
            backdropFilter: style.backdropFilter,
            backgroundColor: style.backgroundColor,
          }
        })()`)
        return (
          reducedTransparencyStyle.attribute === 'true' &&
          reducedTransparencyStyle.allowTransparencyClass === false &&
          reducedTransparencyStyle.modifierClass === true &&
          reducedTransparencyStyle.backdropFilter === 'none' &&
          reducedTransparencyStyle.backgroundColor !== 'rgba(0, 0, 0, 0)'
        )
      },
      'reduced-transparency CSS did not settle into its opaque state',
    ).catch((error) => {
      throw new Error(`${error.message}; last state: ${JSON.stringify(reducedTransparencyStyle)}`)
    })
    assert.equal(reducedTransparencyStyle.attribute, 'true')
    assert.equal(reducedTransparencyStyle.allowTransparencyClass, false)
    assert.equal(reducedTransparencyStyle.modifierClass, true)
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
          const surface = document.querySelector('.command-surface')
          const style = getComputedStyle(surface)
          const iconStyle = getComputedStyle(document.querySelector('#more-menu-button .fluent-icon'))
          return {
            attribute: document.documentElement.dataset.forcedColors,
            allowTransparencyClass: surface.classList.contains('allow-transparency'),
            backdropFilter: style.backdropFilter,
            backgroundColor: style.backgroundColor,
            iconBackgroundColor: iconStyle.backgroundColor,
            iconForcedColorAdjust: iconStyle.forcedColorAdjust,
          }
        })()`)
        return (
          forcedColorsStyle.attribute === 'true' &&
          forcedColorsStyle.allowTransparencyClass === false &&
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
    assert.equal(forcedColorsStyle.allowTransparencyClass, false)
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
        '打开下载文件夹',
        '本地模式与工作区设置…',
        '服务器与设置…',
        '开机自启',
        '检查更新',
        '关于从简',
      ],
    )
    if (process.platform === 'darwin') {
      assert.equal(menuTemplate.filter((item) => item.accelerator).length, 0)
    } else {
      assert.deepEqual(
        menuTemplate.filter((item) => item.accelerator).map((item) => item.accelerator),
        ['Alt+Left', 'Alt+Right', 'CmdOrCtrl+R', 'CmdOrCtrl+Plus', 'CmdOrCtrl+-', 'CmdOrCtrl+0'],
      )
      assert.equal(
        menuTemplate.filter((item) => item.accelerator).every((item) => item.registerAccelerator === false),
        true,
      )
    }
    assert.equal(menuTemplate.filter((item) => typeof item.click === 'function').length, 13)
    assert.equal(menuTemplate[0].enabled, navigationSnapshot().canGoBack)
    assert.equal(menuTemplate[1].enabled, navigationSnapshot().canGoForward)

    const previousMenuOpenCount = state.smokeMenuOpenCount
    await clickElementWithInput(window, shellContents, '#more-menu-button')
    await waitForCondition(
      () => state.smokeMenuOpenCount === previousMenuOpenCount + 1,
      'More button did not invoke the native-menu command stub',
    )
    assert.equal(state.shellMode, 'toolbar', 'native More menu changed the shell mode')

    await clickElementWithInput(window, shellContents, '#downloads-button')
    await waitForCondition(
      () => smokeShellView.getBounds().height > TOOLBAR_HEIGHT,
      'downloads button did not expand the shell view',
    )
    let downloadsFocusSnapshot = null
    await waitForCondition(
      async () => {
        downloadsFocusSnapshot = await shellContents.executeJavaScript(`({
          shellMode: document.body.dataset.shellMode,
          ariaExpanded: document.querySelector('#downloads-button')?.getAttribute('aria-expanded'),
          activeElement: document.activeElement?.id || document.activeElement?.tagName || null,
        })`)
        downloadsFocusSnapshot.shellFocused = shellContents.isFocused()
        return (
          downloadsFocusSnapshot.shellFocused === true &&
          downloadsFocusSnapshot.shellMode === 'downloads' &&
          downloadsFocusSnapshot.ariaExpanded === 'true' &&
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
            bounds.top >= ${TOOLBAR_HEIGHT} &&
            bounds.right <= innerWidth &&
            bounds.bottom <= innerHeight,
          noHorizontalOverflow: document.documentElement.scrollWidth === innerWidth,
          emptyVisible: empty.hidden === false && empty.clientHeight > 0,
          emptyFits: empty.scrollHeight <= empty.clientHeight,
          statusTextPresent:
            getComputedStyle(document.querySelector('#connection-label')).display !== 'none' &&
            document.querySelector('#connection-label').textContent.trim().length > 0,
        }
      })()`),
      {
        insideViewport: true,
        noHorizontalOverflow: true,
        emptyVisible: true,
        emptyFits: true,
        statusTextPresent: true,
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
      () => smokeShellView.getBounds().height === TOOLBAR_HEIGHT,
      'Escape did not collapse the downloads view',
    )
    await waitForCondition(
      async () =>
        await shellContents.executeJavaScript(
          "document.body.dataset.shellMode === 'toolbar' && document.querySelector('#downloads-button')?.getAttribute('aria-expanded') === 'false'",
        ),
      'downloads close did not restore toolbar state',
    )
    await shellContents.executeJavaScript(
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

    await sendKeyWithInput(window, productContents, 'F6')
    await waitForCondition(
      async () =>
        shellContents.isFocused() &&
        (await shellContents.executeJavaScript(
          "document.activeElement?.id === 'downloads-button'",
        )),
      'F6 did not move focus from the product view into the desktop app bar',
    )
    await sendKeyWithInput(window, shellContents, 'F6')
    await waitForCondition(
      () => productContents.isFocused(),
      'F6 did not return focus from the desktop app bar to the product view',
    )

    await writeOptionalToolbarScreenshots({
      window,
      shell: smokeShellView,
      product: smokeProductView,
      shellContents,
      productContents,
    })

    window.setMinimumSize(1, 1)
    await waitForViewLayout(window, smokeShellView, smokeProductView, 520, 360, 'toolbar')
    await waitForViewLayout(window, smokeShellView, smokeProductView, 1366, 768, 'toolbar')
    await shellContents.executeJavaScript('window.dispatchEvent(new Event("resize"))')
    await waitForShellChromeContract(
      shellContents,
      state.overlayActive,
      'shell chrome contract drifted after resize',
    )
    if (state.overlayActive && typeof window.maximize === 'function' && typeof window.unmaximize === 'function') {
      window.maximize()
      await waitForCondition(
        () => window.isMaximized() === true,
        'window did not enter maximized state',
      )
      await shellContents.executeJavaScript('window.dispatchEvent(new Event("resize"))')
      await waitForShellChromeContract(
        shellContents,
        state.overlayActive,
        'shell chrome contract drifted after maximize',
      )
      window.unmaximize()
      await waitForCondition(
        () => window.isMaximized() === false,
        'window did not leave maximized state',
      )
      await waitForViewLayout(window, smokeShellView, smokeProductView, 1366, 768, 'toolbar')
      await waitForShellChromeContract(
        shellContents,
        state.overlayActive,
        'shell chrome contract drifted after unmaximize',
      )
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
