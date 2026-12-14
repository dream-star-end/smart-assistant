import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CAPTION_OVERLAY_HEIGHT,
  MAC_TRAFFIC_LIGHT_POSITION,
  applyCaptionOverlay,
  buildDesktopUserAgent,
  captionOverlayColors,
  captionOverlayOptions,
  createWindowWithCaptionFallback,
  hasCaptionOverlayKeys,
  overlayWindowOptions,
  shouldUseCaptionOverlay,
  shouldUseMacTrafficLights,
} from '../src/desktop-chrome.mjs'
import { TOOLBAR_HEIGHT } from '../src/window-layout.mjs'

test('caption overlay is Windows-only and locked to the 44px app bar height', () => {
  assert.equal(CAPTION_OVERLAY_HEIGHT, TOOLBAR_HEIGHT)
  assert.equal(CAPTION_OVERLAY_HEIGHT, 44)
  assert.equal(shouldUseCaptionOverlay({ platform: 'win32' }), true)
  assert.equal(shouldUseCaptionOverlay({ platform: 'darwin' }), false)
  assert.equal(shouldUseCaptionOverlay({ platform: 'linux' }), false)
  assert.equal(shouldUseMacTrafficLights({ platform: 'darwin' }), true)
  assert.equal(shouldUseMacTrafficLights({ platform: 'win32' }), false)
  assert.equal(overlayWindowOptions({ platform: 'linux' }).overlayActive, false)
  assert.deepEqual(overlayWindowOptions({ platform: 'linux' }).windowOptions, {})
  assert.equal(overlayWindowOptions({ platform: 'darwin' }).overlayActive, false)
  assert.deepEqual(overlayWindowOptions({ platform: 'darwin' }).windowOptions, {
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { ...MAC_TRAFFIC_LIGHT_POSITION },
  })
})

test('overlay colors stay opaque including forced-colors high-contrast pairs', () => {
  const light = captionOverlayColors({ dark: false, forcedColors: false })
  const dark = captionOverlayColors({ dark: true, forcedColors: false })
  const forcedLight = captionOverlayColors({ dark: false, forcedColors: true })
  const forcedDark = captionOverlayColors({ dark: true, forcedColors: true })
  for (const colors of [light, dark, forcedLight, forcedDark]) {
    assert.match(colors.color, /^#[0-9a-f]{6}$/)
    assert.match(colors.symbolColor, /^#[0-9a-f]{6}$/)
  }
  assert.deepEqual(forcedLight, { color: '#ffffff', symbolColor: '#000000' })
  assert.deepEqual(forcedDark, { color: '#000000', symbolColor: '#ffffff' })
  assert.equal(captionOverlayOptions({ dark: false }).height, 44)
})

test('createWindowWithCaptionFallback uses overlay options only on the Windows success path', () => {
  const calls = []
  const created = createWindowWithCaptionFallback({
    platform: 'win32',
    theme: { dark: true, forcedColors: false },
    extraOptions: { width: 1280, height: 800, show: false },
    createWindow: (options) => {
      calls.push(options)
      return { id: 'overlay' }
    },
  })
  assert.equal(created.overlayActive, true)
  assert.equal(created.window.id, 'overlay')
  assert.equal(calls[0].titleBarStyle, 'hidden')
  assert.equal(calls[0].titleBarOverlay.height, 44)
  assert.equal(calls[0].width, 1280)
  assert.equal(hasCaptionOverlayKeys(calls[0]), true)
})

test('overlay constructor failure recreates a window without hidden or overlay keys', () => {
  const calls = []
  const created = createWindowWithCaptionFallback({
    platform: 'win32',
    theme: { dark: false, forcedColors: true },
    extraOptions: { width: 800, height: 600 },
    createWindow: (options) => {
      calls.push({ ...options })
      if (hasCaptionOverlayKeys(options)) throw new Error('overlay unsupported')
      return { id: 'standard' }
    },
  })
  assert.equal(created.overlayActive, false)
  assert.equal(created.window.id, 'standard')
  assert.equal(calls.length, 2)
  assert.equal(hasCaptionOverlayKeys(calls[0]), true)
  assert.equal(hasCaptionOverlayKeys(calls[1]), false)
  assert.equal('titleBarStyle' in calls[1], false)
  assert.equal('titleBarOverlay' in calls[1], false)
  assert.equal(calls[1].width, 800)
})

test('macOS creation requests hiddenInset traffic lights without WCO overlay and falls back cleanly on error', () => {
  const calls = []
  const created = createWindowWithCaptionFallback({
    platform: 'darwin',
    extraOptions: { width: 1000, height: 700 },
    createWindow: (options) => {
      calls.push(options)
      return { id: 'mac' }
    },
  })
  assert.equal(created.overlayActive, false)
  assert.equal(calls[0].titleBarStyle, 'hiddenInset')
  assert.deepEqual(calls[0].trafficLightPosition, { x: 14, y: 14 })
  assert.equal('titleBarOverlay' in calls[0], false)

  const fallbackCalls = []
  const recovered = createWindowWithCaptionFallback({
    platform: 'darwin',
    extraOptions: { width: 900, height: 600 },
    createWindow: (options) => {
      fallbackCalls.push({ ...options })
      if (hasCaptionOverlayKeys(options)) throw new Error('hiddenInset unsupported')
      return { id: 'mac-fallback' }
    },
  })
  assert.equal(recovered.overlayActive, false)
  assert.equal(recovered.window.id, 'mac-fallback')
  assert.equal(fallbackCalls.length, 2)
  assert.equal(hasCaptionOverlayKeys(fallbackCalls[1]), false)
})

test('Linux creation never requests custom titlebar or overlay options', () => {
  const calls = []
  const created = createWindowWithCaptionFallback({
    platform: 'linux',
    extraOptions: { width: 1000, height: 700 },
    createWindow: (options) => {
      calls.push(options)
      return { id: 'linux' }
    },
  })
  assert.equal(created.overlayActive, false)
  assert.equal(hasCaptionOverlayKeys(calls[0]), false)
})

test('buildDesktopUserAgent appends ClarvyDesktop/version (platform; arch) idempotently', () => {
  const base = 'Mozilla/5.0 AppleWebKit/537.36 Electron/43.3.0 Chrome/136.0.0.0 Safari/537.36'
  const winUa = buildDesktopUserAgent(base, { appVersion: '0.5.0', platform: 'win32', arch: 'x64' })
  assert.equal(winUa, `${base} ClarvyDesktop/0.5.0 (win32; x64)`)
  // Idempotent when already present
  assert.equal(
    buildDesktopUserAgent(winUa, { appVersion: '0.5.0', platform: 'win32', arch: 'x64' }),
    winUa,
  )
  const macUa = buildDesktopUserAgent(base, {
    appVersion: '0.6.1',
    platform: 'darwin',
    arch: 'arm64',
  })
  assert.equal(macUa, `${base} ClarvyDesktop/0.6.1 (darwin; arm64)`)
})

test('applyCaptionOverlay updates only an active overlay and keeps opaque colors', () => {
  const calls = []
  const window = { setTitleBarOverlay: (value) => calls.push(value) }
  assert.equal(
    applyCaptionOverlay(window, {
      overlayActive: true,
      nativeTheme: { shouldUseDarkColors: false, inForcedColorsMode: true },
    }),
    true,
  )
  assert.deepEqual(calls[0], {
    height: 44,
    color: '#ffffff',
    symbolColor: '#000000',
  })
  assert.equal(applyCaptionOverlay(window, { overlayActive: false, nativeTheme: {} }), false)
})
