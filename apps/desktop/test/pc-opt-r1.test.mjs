import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import {
  MAX_FORWARDED_DROP_BYTES,
  buildForwardDroppedFileScript,
  buildProductDropBridgeScript,
  describeDroppedFileError,
  forwardDroppedLocalFile,
} from '../src/desktop-drop.mjs'
import {
  DEFAULT_ZOOM_FACTOR,
  DesktopSettingsStore,
  ZOOM_FACTOR_MAX,
  ZOOM_FACTOR_MIN,
  normalizeDesktopSettings,
  normalizeZoomFactor,
} from '../src/desktop-settings.mjs'
import { BAR_URL, PILOT_ORIGIN, clearPilotAssetCache, pilotResponse } from '../src/pilot/assets.mjs'
import {
  SHELL_CSP,
  SHELL_ORIGIN,
  SHELL_URL,
  clearShellAssetCache,
  createShellResponse,
} from '../src/shell-protocol.mjs'
import {
  DOWNLOAD_PROGRESS_THROTTLE_MS,
  createDownloadProgressThrottle,
  handleDesktopShortcut,
} from '../src/windows-integration.mjs'

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createMiniDomNode(tagName, id = '') {
  const listeners = new Map()
  const attributes = new Map()
  const classSet = new Set()
  const node = {
    tagName: String(tagName || '').toUpperCase(),
    id,
    hidden: false,
    disabled: false,
    checked: false,
    value: '',
    max: 0,
    title: '',
    textContent: '',
    dataset: {},
    style: {},
    parentNode: null,
    children: [],
    replaceChildrenCalls: 0,
    insertBeforeCalls: 0,
    appendCalls: 0,
    get firstChild() {
      return node.children[0] ?? null
    },
    get nextSibling() {
      if (!node.parentNode) return null
      const idx = node.parentNode.children.indexOf(node)
      return idx >= 0 ? (node.parentNode.children[idx + 1] ?? null) : null
    },
    get className() {
      return [...classSet].join(' ')
    },
    set className(val) {
      classSet.clear()
      for (const token of String(val || '').split(/\s+/).filter(Boolean)) classSet.add(token)
    },
    classList: {
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classSet.has(c)) classSet.delete(c)
          else classSet.add(c)
        } else if (force) {
          classSet.add(c)
        } else {
          classSet.delete(c)
        }
      },
      contains: (c) => classSet.has(c),
    },
    setAttribute: (k, v) => attributes.set(k, String(v)),
    getAttribute: (k) => attributes.get(k) ?? null,
    removeAttribute: (k) => attributes.delete(k),
    addEventListener: (type, fn) => {
      const list = listeners.get(type) || []
      list.push(fn)
      listeners.set(type, list)
    },
    dispatchEvent: async (event) => {
      const list = listeners.get(event.type) || []
      for (const fn of list) await fn(event)
    },
    click: async () => {
      if (node.disabled) return
      await node.dispatchEvent({ type: 'click', preventDefault: () => {} })
    },
    _detachFromParent() {
      if (!node.parentNode) return
      const idx = node.parentNode.children.indexOf(node)
      if (idx >= 0) node.parentNode.children.splice(idx, 1)
      node.parentNode = null
    },
    append: (...nodes) => {
      node.appendCalls += 1
      for (const child of nodes) {
        if (child && typeof child._detachFromParent === 'function') child._detachFromParent()
        if (child) child.parentNode = node
        node.children.push(child)
      }
    },
    prepend: (...nodes) => {
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        const child = nodes[i]
        if (child && typeof child._detachFromParent === 'function') child._detachFromParent()
        if (child) child.parentNode = node
        node.children.unshift(child)
      }
    },
    insertBefore: (newNode, refNode) => {
      node.insertBeforeCalls += 1
      if (newNode && typeof newNode._detachFromParent === 'function') newNode._detachFromParent()
      if (newNode) newNode.parentNode = node
      const idx = refNode ? node.children.indexOf(refNode) : -1
      if (idx >= 0) node.children.splice(idx, 0, newNode)
      else node.children.push(newNode)
      return newNode
    },
    replaceChildren: (...nodes) => {
      node.replaceChildrenCalls += 1
      for (const existing of node.children) {
        if (existing) existing.parentNode = null
      }
      node.children = []
      for (const child of nodes) {
        if (child && typeof child._detachFromParent === 'function') child._detachFromParent()
        if (child) child.parentNode = node
        node.children.push(child)
      }
    },
    remove: () => {
      node._detachFromParent()
    },
    contains: (target) => {
      let cur = target
      while (cur) {
        if (cur === node) return true
        cur = cur.parentNode
      }
      return false
    },
    closest: (selector) => {
      const cls = selector.startsWith('.') ? selector.slice(1) : null
      let cur = node
      while (cur) {
        if (cls && cur.classList?.contains(cls)) return cur
        cur = cur.parentNode
      }
      return null
    },
    querySelectorAll: () => [],
    focus: () => {
      globalThis.document.activeElement = node
    },
    scrollIntoView: () => {},
  }
  return node
}

test('A2: createDownloadProgressThrottle throttles high-frequency updates to 150ms and flushes immediately on interrupted/done/cancel', () => {
  assert.equal(DOWNLOAD_PROGRESS_THROTTLE_MS, 150)

  let nowMs = 1000
  let nextTimerId = 1
  const timers = new Map()
  const flushTimes = []

  const throttle = createDownloadProgressThrottle(() => flushTimes.push(nowMs), {
    intervalMs: DOWNLOAD_PROGRESS_THROTTLE_MS,
    now: () => nowMs,
    setTimeoutImpl: (fn, delay) => {
      const id = nextTimerId++
      timers.set(id, { fn, runAt: nowMs + delay })
      return { id, unref() {} }
    },
    clearTimeoutImpl: (handle) => {
      if (handle) timers.delete(handle.id)
    },
  })

  function advanceTo(targetMs) {
    while (true) {
      let earliest = null
      for (const [id, entry] of timers.entries()) {
        if (entry.runAt <= targetMs && (!earliest || entry.runAt < earliest.runAt)) {
          earliest = { id, ...entry }
        }
      }
      if (!earliest) break
      timers.delete(earliest.id)
      nowMs = earliest.runAt
      earliest.fn()
    }
    nowMs = targetMs
  }

  // Simulate download start immediate flush at t = 1000
  throttle.flush()
  assert.deepEqual(flushTimes, [1000])

  // Simulate 200 high-frequency 'updated' ticks (every 5ms across 1000ms)
  for (let tick = 1; tick <= 200; tick += 1) {
    advanceTo(1000 + tick * 5)
    throttle.schedule()
  }
  // Flush final trailing tick if pending
  advanceTo(2200)

  // 1 initial flush + at most 7 throttled flushes over 1000ms (150ms cadence)
  assert.equal(flushTimes.length, 8)
  for (let i = 1; i < flushTimes.length; i += 1) {
    assert.ok(flushTimes[i] - flushTimes[i - 1] >= 150, `interval #${i} must be >= 150ms`)
  }
  assert.equal(timers.size, 0)

  // Interrupted / done immediate flush clears pending timer
  nowMs = 3000
  throttle.flush()
  nowMs = 3010
  throttle.schedule()
  assert.equal(throttle.hasPending(), true)
  assert.equal(timers.size, 1)
  nowMs = 3025
  throttle.flush()
  assert.equal(throttle.hasPending(), false)
  assert.equal(timers.size, 0)
  assert.equal(flushTimes.at(-1), 3025)

  // Cancel (used on setShellMode / profile switch) clears pending timer cleanly
  nowMs = 3035
  throttle.schedule()
  assert.equal(throttle.hasPending(), true)
  throttle.cancel()
  assert.equal(throttle.hasPending(), false)
  assert.equal(timers.size, 0)
})

test('A2: hidden shell skips downloadsList DOM rebuild; visible shell updates download items in-place without recreating nodes', async () => {
  const elements = new Map()
  const ids = [
    'connection-label',
    'connection-status',
    'downloads-badge',
    'downloads-button',
    'downloads-close',
    'downloads-dialog',
    'downloads-empty',
    'downloads-layer',
    'downloads-list',
    'downloads-scrim',
    'loading-track',
    'more-menu-button',
    'offline-message',
    'offline-network',
    'offline-retry',
    'offline-server',
    'offline-settings',
    'offline-title',
    'offline-workspace',
    'retry-label',
    'open-downloads-folder',
    'workspace-title',
    'update-pill',
    'update-pill-label',
    'settings-button',
    'settings-profile-dot',
    'settings-profile-label',
    'settings-layer',
    'settings-scrim',
    'settings-dialog',
    'settings-close',
    'advanced-server-disclosure',
    'advanced-server-summary',
    'active-env-badge',
    'profiles-list',
    'add-profile-form',
    'profile-origin-input',
    'profile-name-input',
    'add-profile-submit',
    'profile-feedback',
    'setting-auto-launch',
    'setting-close-to-tray',
    'setting-remote-access',
    'open-local-settings-btn',
    'update-section',
    'update-platform',
    'app-version-label',
    'update-verify-badge',
    'update-status-text',
    'update-progress-container',
    'update-progress-track',
    'update-progress-fill',
    'update-progress-bytes',
    'update-progress-speed',
    'update-sha-text',
    'check-update-btn',
    'download-update-btn',
    'cancel-update-download-btn',
    'reveal-update-download-btn',
    'open-update-download-btn',
    'update-install-hint',
  ]
  for (const id of ids) elements.set(id, createMiniDomNode('div', id))
  elements.get('downloads-dialog').append(elements.get('downloads-list'), elements.get('downloads-close'))

  const createdTags = []
  const docElement = createMiniDomNode('html')
  docElement.dataset.auroraFixture = 'unit-test'
  const body = createMiniDomNode('body')

  globalThis.document = {
    documentElement: docElement,
    body,
    activeElement: null,
    getElementById: (id) => elements.get(id) || null,
    querySelector: () => null,
    createElement: (tag) => {
      createdTags.push(tag)
      return createMiniDomNode(tag)
    },
    createDocumentFragment: () => createMiniDomNode('fragment'),
    addEventListener: () => {},
  }
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.getComputedStyle = () => ({ width: '0px', height: '0px' })

  const { initializeShell } = await import('../src/shell/shell.mjs')
  const sentCommands = []
  let onStateListener = null
  const previousBridge = globalThis.auroraDesktop
  const previousNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  if (!previousNavigatorDesc) {
    Object.defineProperty(globalThis, 'navigator', {
      value: { onLine: true },
      configurable: true,
      writable: true,
    })
  }
  globalThis.auroraDesktop = {
    subscribe: (fn) => {
      onStateListener = fn
      return () => {}
    },
    send: (cmd) => {
      sentCommands.push(cmd)
      return true
    },
  }
  try {
    initializeShell()
    assert.equal(typeof onStateListener, 'function')

    const downloadsList = elements.get('downloads-list')

    // 1. Hidden shellMode ('toolbar'): initial entry inserts once; 19 rapid progress ticks cause 0 DOM work
    createdTags.length = 0
    onStateListener({
      shellMode: 'toolbar',
      downloads: [
        { id: 'dl-1', name: 'report.pdf', state: 'progressing', progress: 0.05, canShow: false },
      ],
    })
    assert.equal(downloadsList.children.length, 1)
    assert.equal(downloadsList.replaceChildrenCalls, 0)
    const hiddenLi = downloadsList.children[0]
    const hiddenProgress = hiddenLi.children[1].children[1].children.find((c) => c.tagName === 'PROGRESS')
    assert.equal(hiddenProgress.value, 0.05)

    const tagsAfterFirst = createdTags.length
    const insertsAfterFirst = downloadsList.insertBeforeCalls
    const appendsAfterFirst = downloadsList.appendCalls
    for (let i = 2; i <= 20; i += 1) {
      onStateListener({
        shellMode: 'toolbar',
        downloads: [
          { id: 'dl-1', name: 'report.pdf', state: 'progressing', progress: i / 20, canShow: false },
        ],
      })
    }
    assert.equal(downloadsList.children.length, 1)
    assert.equal(downloadsList.children[0], hiddenLi)
    assert.equal(downloadsList.replaceChildrenCalls, 0)
    assert.equal(downloadsList.insertBeforeCalls, insertsAfterFirst)
    assert.equal(downloadsList.appendCalls, appendsAfterFirst)
    assert.equal(createdTags.length, tagsAfterFirst)
    assert.equal(hiddenProgress.value, 0.05, 'hidden toolbar mode skips progress DOM churn until visible')

    // 1b. Sanitized download state changes in hidden toolbar mode still render (smokeRunner contract)
    onStateListener({
      shellMode: 'toolbar',
      downloads: [
        { id: 'smoke-progressing', name: 'unknown-size.zip', state: 'progressing', progress: null, canShow: false },
        { id: 'smoke-failed', name: 'moved.txt', state: 'failed', progress: null, canShow: false },
      ],
    })
    assert.equal(downloadsList.children.length, 2)
    assert.equal(downloadsList.children[0].dataset.downloadId, 'smoke-progressing')
    assert.equal(downloadsList.children[1].dataset.downloadId, 'smoke-failed')
    assert.equal(downloadsList.children[0].children[1].children[1].children[1].textContent, '正在下载')
    assert.equal(downloadsList.children[1].children[1].children[1].children[0].textContent, '文件不可用')

    // 2. Switch to visible 'downloads' mode with 1 completed + 1 active download
    onStateListener({
      shellMode: 'downloads',
      downloads: [
        { id: 'dl-active', name: 'video.mp4', state: 'progressing', progress: 0.1, canShow: false },
        { id: 'dl-done', name: 'archive.zip', state: 'completed', progress: 1, canShow: true },
      ],
    })
    assert.equal(downloadsList.children.length, 2)
    const activeLi = downloadsList.children[0]
    const doneLi = downloadsList.children[1]
    const doneShowBtn = doneLi.children.find((c) => c.className === 'show-download-button')
    assert.ok(doneShowBtn, 'completed item should render show button')
    assert.equal(activeLi.dataset.downloadId, 'dl-active')
    assert.equal(doneLi.dataset.downloadId, 'dl-done')

    // 3. Push 10 progress ticks while visible: exact same <li> & <button> instances preserved, 0 new <li>/<button>
    const beforeCreatedLi = createdTags.filter((t) => t === 'li').length
    const beforeCreatedBtn = createdTags.filter((t) => t === 'button').length
    const beforeReplace = downloadsList.replaceChildrenCalls
    const beforeInsert = downloadsList.insertBeforeCalls
    const beforeAppend = downloadsList.appendCalls

    for (let pct = 20; pct <= 90; pct += 10) {
      onStateListener({
        shellMode: 'downloads',
        downloads: [
          { id: 'dl-active', name: 'video.mp4', state: 'progressing', progress: pct / 100, canShow: false },
          { id: 'dl-done', name: 'archive.zip', state: 'completed', progress: 1, canShow: true },
        ],
      })
    }

    assert.equal(downloadsList.children[0], activeLi)
    assert.equal(downloadsList.children[1], doneLi)
    assert.equal(
      doneLi.children.find((c) => c.className === 'show-download-button'),
      doneShowBtn,
      'hover/click target button on completed item must remain the exact same DOM node',
    )
    assert.equal(createdTags.filter((t) => t === 'li').length, beforeCreatedLi)
    assert.equal(createdTags.filter((t) => t === 'button').length, beforeCreatedBtn)
    assert.equal(downloadsList.replaceChildrenCalls, beforeReplace)
    assert.equal(downloadsList.insertBeforeCalls, beforeInsert)
    assert.equal(downloadsList.appendCalls, beforeAppend)

    const activeCopy = activeLi.children[1]
    const activeMeta = activeCopy.children[1]
    const activeProgress = activeMeta.children.find((c) => c.tagName === 'PROGRESS')
    const activeStatus = activeMeta.children.find((c) => c.tagName === 'SPAN')
    assert.equal(activeProgress.value, 0.9)
    assert.equal(activeStatus.textContent, '90%')

    // 4. Transition active download to completed in-place: <progress> removed, show button added, click works
    onStateListener({
      shellMode: 'downloads',
      downloads: [
        { id: 'dl-active', name: 'video.mp4', state: 'completed', progress: 1, canShow: true },
        { id: 'dl-done', name: 'archive.zip', state: 'completed', progress: 1, canShow: true },
      ],
    })
    assert.equal(downloadsList.children[0], activeLi)
    assert.equal(activeLi.dataset.state, 'completed')
    assert.equal(activeMeta.children.find((c) => c.tagName === 'PROGRESS'), undefined)
    const activeShowBtn = activeLi.children.find((c) => c.className === 'show-download-button')
    assert.ok(activeShowBtn)
    await activeShowBtn.click()
    assert.deepEqual(sentCommands.at(-1), { type: 'show-download', id: 'dl-active' })

    // 5. Prepend a new download: existing completed <li> nodes stay attached and identical
    onStateListener({
      shellMode: 'downloads',
      downloads: [
        { id: 'dl-new', name: 'slides.pptx', state: 'progressing', progress: 0.25, canShow: false },
        { id: 'dl-active', name: 'video.mp4', state: 'completed', progress: 1, canShow: true },
        { id: 'dl-done', name: 'archive.zip', state: 'completed', progress: 1, canShow: true },
      ],
    })
    assert.equal(downloadsList.children.length, 3)
    assert.equal(downloadsList.children[0].dataset.downloadId, 'dl-new')
    assert.equal(downloadsList.children[1], activeLi)
    assert.equal(downloadsList.children[2], doneLi)
  } finally {
    globalThis.auroraDesktop = previousBridge
    if (!previousNavigatorDesc) {
      delete globalThis.navigator
    }
  }
})

test('A3: folder drop dispatches dragend on window/document before stopping propagation and leaves default file:// navigation unprevented', () => {
  const captureListeners = new Map()
  const bubbleListeners = new Map()
  const eventsLog = []

  const fakeWindow = {
    addEventListener(type, fn, capture = false) {
      const target = capture ? captureListeners : bubbleListeners
      const list = target.get(type) || []
      list.push(fn)
      target.set(type, list)
    },
    dispatchEvent(event) {
      eventsLog.push(`window:${event.type}`)
      for (const fn of bubbleListeners.get(event.type) || []) fn(event)
      return true
    },
  }
  const fakeDocument = {
    querySelectorAll: () => [],
    querySelector: () => null,
    dispatchEvent(event) {
      eventsLog.push(`document:${event.type}`)
      return true
    },
  }

  // Simulate GlobalFileDropOverlay listening for window dragend and bubbling drop
  let overlayVisible = true
  fakeWindow.addEventListener('dragend', () => {
    overlayVisible = false
  })
  let bubbleDropRan = false
  fakeWindow.addEventListener('drop', () => {
    bubbleDropRan = true
  })

  const sandbox = {
    window: fakeWindow,
    document: fakeDocument,
    Event: class FakeEvent {
      constructor(type) {
        this.type = type
      }
    },
    CustomEvent: class FakeCustomEvent {
      constructor(type, init) {
        this.type = type
        this.detail = init?.detail
      }
    },
  }
  vm.runInNewContext(buildProductDropBridgeScript(), sandbox)

  let stoppedImmediate = false
  let defaultPrevented = false
  const folderDropEvent = {
    dataTransfer: {
      items: [
        {
          kind: 'file',
          webkitGetAsEntry: () => ({ isDirectory: true }),
        },
      ],
    },
    stopImmediatePropagation() {
      stoppedImmediate = true
      eventsLog.push('stopImmediatePropagation')
    },
    preventDefault() {
      defaultPrevented = true
    },
  }

  for (const fn of captureListeners.get('drop') || []) {
    fn(folderDropEvent)
    if (stoppedImmediate) break
  }

  assert.equal(overlayVisible, false, 'GlobalFileDropOverlay must reset via dragend on folder drop')
  assert.equal(stoppedImmediate, true)
  assert.equal(defaultPrevented, false, 'must not preventDefault so Chromium emits will-navigate file://')
  assert.equal(bubbleDropRan, false)
  assert.deepEqual(eventsLog, [
    'window:clarvy:desktop-drag-intent',
    'window:dragend',
    'document:dragend',
    'stopImmediatePropagation',
  ])
})

test('A3: file:// fallback gives clear guidance for >25MB/unreadable files and uses async fetch/Uint8Array decoding', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'clarvy-drop-a3-'))
  try {
    const bigFile = path.join(dir, 'large-video.mp4')
    await writeFile(bigFile, 'x')

    const fakeWc = {
      isDestroyed: () => false,
      executeJavaScript: async () => assert.fail('must not execute script for >25MB file'),
    }
    const tooLargeRes = await forwardDroppedLocalFile(bigFile, fakeWc, {
      statImpl: async () => ({ isDirectory: () => false, isFile: () => true, size: MAX_FORWARDED_DROP_BYTES + 5 * 1024 * 1024 }),
    })
    assert.equal(tooLargeRes.ok, false)
    assert.equal(tooLargeRes.reason, 'too-large')
    assert.equal(tooLargeRes.name, 'large-video.mp4')
    const notice = describeDroppedFileError(tooLargeRes)
    assert.ok(notice)
    assert.match(notice.message, /large-video\.mp4/)
    assert.match(notice.message, /25 MB/)
    assert.match(notice.detail, /＋/)

    const unreadableRes = await forwardDroppedLocalFile(bigFile, fakeWc, {
      statImpl: async () => ({ isDirectory: () => false, isFile: () => true, size: 128 }),
      readFileImpl: async () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      },
    })
    assert.equal(unreadableRes.ok, false)
    assert.equal(unreadableRes.reason, 'read-failed')
    assert.ok(describeDroppedFileError(unreadableRes))

    // Verify generated script has no blocking charCodeAt for-loop and works via fetch('data:...') AND CSP fallback
    const payloadText = 'Hello Clarvy A3 binary payload'
    const script = buildForwardDroppedFileScript({
      name: 'notes.txt',
      mimeType: 'text/plain',
      base64: Buffer.from(payloadText, 'utf8').toString('base64'),
    })
    assert.equal(script.includes('for (let i = 0; i < bin.length'), false)
    assert.match(script, /fetch\('data:'/)
    assert.match(script, /Uint8Array\.from/)

    // Path 1: fetch('data:...') succeeds
    let deliveredViaFetch = null
    const fetchResult = await vm.runInNewContext(script, {
      fetch,
      File,
      atob,
      Uint8Array,
      document: { querySelector: () => null },
      window: {
        __clarvyDeliverDroppedFiles: (files) => {
          deliveredViaFetch = files
          return true
        },
      },
    })
    assert.equal(fetchResult, true)
    assert.equal(deliveredViaFetch.length, 1)
    assert.equal(deliveredViaFetch[0].name, 'notes.txt')
    assert.equal(await deliveredViaFetch[0].text(), payloadText)

    // Path 2: fetch throws (e.g. CSP connect-src blocks data:), falls back cleanly to Uint8Array
    let deliveredViaFallback = null
    const fallbackResult = await vm.runInNewContext(script, {
      fetch: async () => {
        throw new Error('CSP blocked data: fetch')
      },
      File,
      atob,
      Uint8Array,
      document: { querySelector: () => null },
      window: {
        __clarvyDeliverDroppedFiles: (files) => {
          deliveredViaFallback = files
          return true
        },
      },
    })
    assert.equal(fallbackResult, true)
    assert.equal(deliveredViaFallback.length, 1)
    assert.equal(await deliveredViaFallback[0].text(), payloadText)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('A5: handleDesktopShortcut binds F5, Ctrl/Cmd+Shift+R, and Ctrl/Shift+F5 without breaking IME or platform rules', () => {
  const hits = []
  const actions = {
    reload: () => hits.push('reload'),
    reloadIgnoringCache: () => hits.push('hard-reload'),
  }

  assert.equal(handleDesktopShortcut({ type: 'keyDown', key: 'F5' }, actions, 'win32'), true)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', key: 'F5' }, actions, 'darwin'), true)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', control: true, shift: true, key: 'R' }, actions, 'win32'), true)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', control: true, shift: true, key: 'r' }, actions, 'linux'), true)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', meta: true, shift: true, key: 'r' }, actions, 'darwin'), true)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', control: true, key: 'F5' }, actions, 'win32'), true)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', shift: true, key: 'F5' }, actions, 'win32'), true)

  // Cross-platform non-interference & IME guard
  assert.equal(handleDesktopShortcut({ type: 'keyDown', control: true, shift: true, key: 'r' }, actions, 'darwin'), false)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', meta: true, shift: true, key: 'r' }, actions, 'win32'), false)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', key: 'F5', isComposing: true }, actions, 'win32'), false)
  assert.equal(handleDesktopShortcut({ type: 'keyDown', alt: true, key: 'F5' }, actions, 'win32'), false)

  assert.deepEqual(hits, [
    'reload',
    'reload',
    'hard-reload',
    'hard-reload',
    'hard-reload',
    'hard-reload',
    'hard-reload',
  ])
})

test('A6: DesktopSettingsStore clamps, persists, restores per-profile zoomFactor, and resets cleanly to 1', async () => {
  assert.equal(ZOOM_FACTOR_MIN, 0.5)
  assert.equal(ZOOM_FACTOR_MAX, 3)
  assert.equal(DEFAULT_ZOOM_FACTOR, 1)
  assert.equal(normalizeZoomFactor(0.1), 0.5)
  assert.equal(normalizeZoomFactor(5.5), 3)
  assert.equal(normalizeZoomFactor(1.256), 1.26)
  assert.equal(normalizeZoomFactor(Number.NaN), 1)
  assert.equal(normalizeZoomFactor('1.5'), 1)

  const sanitized = normalizeDesktopSettings({
    customProfiles: [{ id: 'dogfood', name: 'Dogfood', origin: 'https://v3-dev.example.com' }],
    zoomFactorByProfile: {
      prod: 1.25,
      dogfood: 4.5,
      ghost: 1.5,
      invalid: 'bad',
    },
  })
  assert.deepEqual(sanitized.zoomFactorByProfile, { prod: 1.25, dogfood: 3 })

  const dir = await mkdtemp(path.join(os.tmpdir(), 'clarvy-zoom-persist-'))
  try {
    const store = new DesktopSettingsStore({ userDataPath: dir })
    await store.load()
    await store.upsertCustomProfile({ id: 'corp', name: 'Corp', origin: 'https://corp.example.com' })
    await store.setZoomFactor(1.25, 'prod')
    await store.setZoomFactor(0.85, 'corp')

    const reloaded = new DesktopSettingsStore({ userDataPath: dir })
    await reloaded.load()
    assert.equal(reloaded.getZoomFactorForProfile('prod'), 1.25)
    assert.equal(reloaded.getZoomFactorForProfile('corp'), 0.85)

    // Ctrl/Cmd+0 reset persists back to 1
    await reloaded.setZoomFactor(1, 'prod')
    const afterReset = new DesktopSettingsStore({ userDataPath: dir })
    await afterReset.load()
    assert.equal(afterReset.getZoomFactorForProfile('prod'), 1)
    assert.equal(afterReset.getZoomFactorForProfile('corp'), 0.85)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('A6: app:// shell-protocol and pilot/assets serve cached buffers with 0 repeated disk reads and root isolation', async () => {
  const rootA = path.join(os.tmpdir(), 'clarvy-cache-root-a')
  const rootB = path.join(os.tmpdir(), 'clarvy-cache-root-b')
  clearShellAssetCache(rootA)
  clearShellAssetCache(rootB)
  clearPilotAssetCache(rootA)
  clearPilotAssetCache(rootB)

  // 1. shell-protocol.mjs
  let shellReadsA = 0
  let shellReadsB = 0
  const readShellA = async () => {
    shellReadsA += 1
    return Buffer.from('<html>root-a</html>', 'utf8')
  }
  const readShellB = async () => {
    shellReadsB += 1
    return Buffer.from('<html>root-b</html>', 'utf8')
  }

  const r1 = await createShellResponse({ method: 'GET', url: SHELL_URL }, { rootDirectory: rootA, readFileImpl: readShellA })
  const r2 = await createShellResponse({ method: 'GET', url: SHELL_URL }, { rootDirectory: rootA, readFileImpl: readShellA })
  const r3 = await createShellResponse({ method: 'GET', url: SHELL_URL }, { rootDirectory: rootB, readFileImpl: readShellB })
  const traversal = await createShellResponse(
    { method: 'GET', url: `${SHELL_ORIGIN}/../index.html` },
    { rootDirectory: rootA, readFileImpl: readShellA },
  )

  assert.equal(shellReadsA, 1, 'second shell request must hit memory cache with 0 disk reads')
  assert.equal(shellReadsB, 1, 'different rootDirectory must stay cache-isolated')
  assert.equal(await r1.text(), '<html>root-a</html>')
  assert.equal(await r2.text(), '<html>root-a</html>')
  assert.equal(await r3.text(), '<html>root-b</html>')
  assert.equal(r2.headers.get('content-security-policy'), SHELL_CSP)
  assert.equal(r2.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(r2.headers.get('cache-control'), 'no-store')
  assert.equal(traversal.status, 404)

  // 2. pilot/assets.mjs
  let pilotReadsA = 0
  let pilotReadsB = 0
  const readPilotA = async () => {
    pilotReadsA += 1
    return Buffer.from('<html>pilot-a</html>', 'utf8')
  }
  const readPilotB = async () => {
    pilotReadsB += 1
    return Buffer.from('<html>pilot-b</html>', 'utf8')
  }

  const p1 = await pilotResponse({ method: 'GET', url: BAR_URL }, { rootDirectory: rootA, readFileImpl: readPilotA })
  const p2 = await pilotResponse({ method: 'GET', url: BAR_URL }, { rootDirectory: rootA, readFileImpl: readPilotA })
  const p3 = await pilotResponse({ method: 'GET', url: BAR_URL }, { rootDirectory: rootB, readFileImpl: readPilotB })
  const p404 = await pilotResponse({ method: 'GET', url: `${PILOT_ORIGIN}/../secret.txt` }, { rootDirectory: rootA, readFileImpl: readPilotA })

  assert.equal(pilotReadsA, 1, 'second pilot request must hit memory cache with 0 disk reads')
  assert.equal(pilotReadsB, 1, 'different pilot rootDirectory must stay cache-isolated')
  assert.equal(await p1.text(), '<html>pilot-a</html>')
  assert.equal(await p2.text(), '<html>pilot-a</html>')
  assert.equal(await p3.text(), '<html>pilot-b</html>')
  assert.equal(p2.headers.get('x-content-type-options'), 'nosniff')
  assert.match(p2.headers.get('content-security-policy') || '', /default-src 'none'/)
  assert.equal(p404.status, 404)

  clearShellAssetCache(rootA)
  clearShellAssetCache(rootB)
  clearPilotAssetCache(rootA)
  clearPilotAssetCache(rootB)
})

test('A2/A3/A5/A6 wiring checks in main.mjs', async () => {
  const mainSrc = await readFile(path.join(desktopRoot, 'src/main.mjs'), 'utf8')

  // A2: 150ms throttle + interrupted/done flush + setShellMode cancel/flush + menu refresh gating
  assert.match(mainSrc, /createDownloadProgressThrottle/)
  assert.match(mainSrc, /state === 'interrupted'[\s\S]*downloadProgressThrottle\.flush\(\)/)
  assert.match(mainSrc, /downloadProgressThrottle\.schedule\(\)/)
  assert.match(mainSrc, /if \(downloadProgressThrottle\.hasPending\(\)\)/)
  assert.match(mainSrc, /function menuSyncKey\(/)
  assert.match(mainSrc, /if \(!force && nextKey === lastMenuSyncKey\) return false/)

  // A3: non-silent file:// fallback error notice
  assert.match(mainSrc, /describeDroppedFileError\(result\)/)

  // A5: reloadIgnoringCache + nativeTheme forwarded to Pilot & Pilot smoke
  assert.match(mainSrc, /reloadIgnoringCache:\s*\(\)\s*=>\s*reloadProduct\(\{\s*ignoreCache:\s*true\s*\}\)/)
  assert.match(mainSrc, /runPilotSmoke\(\{[^}]*\bnativeTheme\b/)
  assert.match(mainSrc, /createPilotController\(\s*\{[^}]*\bnativeTheme\b/)

  // A6: zoom persistence & restore on create/swap/dom-ready & flush on profile switch/quit
  assert.match(mainSrc, /applyPersistedProductZoom\(localProductView\.webContents/)
  assert.match(mainSrc, /applyPersistedProductZoom\(nextView\.webContents/)
  assert.match(mainSrc, /scheduleZoomPersist\(profileOriginRegistry\.activeProfileId/)
  assert.match(mainSrc, /flushPendingZoomPersist\(\)/)
})
