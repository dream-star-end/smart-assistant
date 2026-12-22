import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildDesktopUserAgent,
  nativeWindowOptions,
  productBackgroundColor,
  resolveThemeModeFromColor,
} from '../src/desktop-chrome.mjs'

for (const platform of ['win32', 'darwin', 'linux']) {
  test(platform + ': OS owns dragging and window controls; saved state cannot override the caption', () => {
    const bounds = {
      x: -1250, y: 0, width: 1200, height: 680, frame: false, titleBarStyle: 'hidden',
      titleBarOverlay: true, trafficLightPosition: { x: 1, y: 2 }, title: 'Remote page',
    }
    const options = nativeWindowOptions({ platform, minWidth: 680, minHeight: 420, bounds })
    assert.deepEqual(options, {
      x: -1250, y: 0, width: 1200, height: 680, minWidth: 680, minHeight: 420,
      frame: true, title: '从简', show: false, autoHideMenuBar: platform === 'win32',
      backgroundColor: '#f8f8f7',
    })
  })
}

test('first launch lets the OS position the window and uses a dark backing surface in dark mode', () => {
  const options = nativeWindowOptions({ bounds: { width: 960, height: 720 }, platform: 'darwin', dark: true })
  assert.equal('x' in options, false)
  assert.equal('y' in options, false)
  assert.equal(options.backgroundColor, '#161618')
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

test('productBackgroundColor switches cleanly between light and dark themes', () => {
  assert.equal(productBackgroundColor(false), '#f8f8f7')
  assert.equal(productBackgroundColor(true), '#161618')
})

test('resolveThemeModeFromColor maps web theme-color hex and rgb values to dark/light', () => {
  assert.equal(resolveThemeModeFromColor('#161618'), 'dark')
  assert.equal(resolveThemeModeFromColor('#1e1e21'), 'dark')
  assert.equal(resolveThemeModeFromColor('#f8f8f7'), 'light')
  assert.equal(resolveThemeModeFromColor('#ffffff'), 'light')
  assert.equal(resolveThemeModeFromColor('#000'), 'dark')
  assert.equal(resolveThemeModeFromColor('#fff'), 'light')
  assert.equal(resolveThemeModeFromColor('rgb(22, 22, 24)'), 'dark')
  assert.equal(resolveThemeModeFromColor('rgb(248, 248, 247)'), 'light')
  assert.equal(resolveThemeModeFromColor(''), null)
  assert.equal(resolveThemeModeFromColor('not-a-color'), null)
})
