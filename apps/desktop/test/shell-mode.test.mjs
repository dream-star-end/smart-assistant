import assert from 'node:assert/strict'
import test from 'node:test'

import {
  canFocusProduct,
  canOpenDownloads,
  canOpenMoreMenu,
  canOpenSettings,
  hasProductRecoveryState,
  isModalShellMode,
  normalizeShellMode,
  shellModeAfterDownloadsClose,
  shellModeAfterSettingsClose,
  shouldShowProduct,
  shouldShowShell,
} from '../src/shell-mode.mjs'
import { calculateViewBounds } from '../src/window-layout.mjs'

test('modal shell overlays keep product visible for downloads/settings and only hide product on offline', () => {
  for (const mode of ['downloads', 'settings']) {
    assert.equal(isModalShellMode(mode), true)
    assert.equal(shouldShowShell(mode), true)
    assert.equal(shouldShowProduct(mode), true)
    assert.equal(canFocusProduct(mode), false)
    assert.equal(canOpenMoreMenu(mode), false)
  }

  assert.equal(isModalShellMode('offline'), true)
  assert.equal(shouldShowShell('offline'), true)
  assert.equal(shouldShowProduct('offline'), false)
  assert.equal(canFocusProduct('offline'), false)
  assert.equal(canOpenMoreMenu('offline'), false)

  assert.equal(isModalShellMode('toolbar'), false)
  assert.equal(shouldShowShell('toolbar'), false)
  assert.equal(shouldShowProduct('toolbar'), true)
  assert.equal(canFocusProduct('toolbar'), true)
  assert.equal(canOpenMoreMenu('toolbar'), true)
  assert.equal(normalizeShellMode('attacker-mode'), 'toolbar')
})

test('downloads stay accessible in offline/recovery state and restore offline view on close', () => {
  const offline = { network: 'offline', error: { kind: 'offline' } }
  const loadFailed = { network: 'unknown', error: { kind: 'load-failed' } }

  for (const state of [offline, loadFailed]) {
    assert.equal(hasProductRecoveryState(state), true)
    assert.equal(canOpenDownloads(state), true)
    assert.equal(shellModeAfterDownloadsClose(state), 'offline')
  }
})

test('settings modal can open even from offline state and restores prior surface cleanly', () => {
  const offline = { network: 'offline', error: { kind: 'offline' } }
  const healthy = { network: 'online', error: null }
  assert.equal(canOpenSettings(offline), true)
  assert.equal(canOpenSettings(healthy), true)
  assert.equal(shellModeAfterSettingsClose(offline), 'offline')
  assert.equal(shellModeAfterSettingsClose(healthy), 'toolbar')

  const bounds = calculateViewBounds({ width: 1000, height: 700 }, { shellMode: 'settings' })
  assert.deepEqual(bounds.shell, { x: 0, y: 0, width: 1000, height: 700 })
  assert.deepEqual(bounds.product, { x: 0, y: 0, width: 1000, height: 700 })
})

test('downloads return to the product only for a healthy product state', () => {
  const healthy = { network: 'online', error: null }
  assert.equal(hasProductRecoveryState(healthy), false)
  assert.equal(canOpenDownloads(healthy), true)
  assert.equal(shellModeAfterDownloadsClose(healthy), 'toolbar')
})
