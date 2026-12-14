import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import {
  attachProductContextMenu,
  buildProductContextMenuTemplate,
} from '../src/context-menu.mjs'
import { PINNED_APP_ORIGIN } from '../src/security-policy.mjs'

test('editable inputs expose undo, redo, cut, copy, paste, and selectAll respecting editFlags', () => {
  const template = buildProductContextMenuTemplate(
    {
      isEditable: true,
      editFlags: {
        canUndo: true,
        canRedo: false,
        canCut: true,
        canCopy: true,
        canPaste: true,
        canSelectAll: true,
      },
    },
    { isPackaged: true },
  )

  const roles = template.filter((item) => item.role).map((item) => [item.role, item.enabled])
  assert.deepEqual(roles, [
    ['undo', true],
    ['redo', false],
    ['cut', true],
    ['copy', true],
    ['paste', true],
    ['selectAll', true],
  ])
  assert.equal(template.some((item) => item.id === 'context-inspect-element'), false)
})

test('selected non-editable text offers copy and selectAll without edit-only roles', () => {
  const template = buildProductContextMenuTemplate(
    {
      isEditable: false,
      selectionText: '你好，从简',
      editFlags: { canCopy: true, canSelectAll: true },
    },
    { isPackaged: true },
  )
  assert.deepEqual(
    template.map((item) => item.role),
    ['copy', 'selectAll'],
  )
})

test('safe external links offer openExternal and copy link, while dangerous schemes are ignored', () => {
  const calls = []
  const safeTemplate = buildProductContextMenuTemplate(
    { linkURL: 'https://docs.example.com/guide' },
    {
      isPackaged: true,
      actions: {
        openExternal: (url) => calls.push(['open', url]),
        copyText: (text) => calls.push(['copy', text]),
      },
    },
  )
  assert.deepEqual(
    safeTemplate.map((item) => item.id),
    ['context-open-link', 'context-copy-link'],
  )
  safeTemplate[0].click()
  safeTemplate[1].click()
  assert.deepEqual(calls, [
    ['open', 'https://docs.example.com/guide'],
    ['copy', 'https://docs.example.com/guide'],
  ])

  for (const unsafeUrl of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<h1>x</h1>',
    'http://insecure.example.com/',
  ]) {
    const template = buildProductContextMenuTemplate({ linkURL: unsafeUrl }, { isPackaged: true })
    assert.deepEqual(template, [], unsafeUrl)
  }
})

test('images offer copy image and Save As (downloadURL) only for policy-allowed image URLs', () => {
  const calls = []
  const allowedTemplate = buildProductContextMenuTemplate(
    {
      mediaType: 'image',
      srcURL: `${PINNED_APP_ORIGIN}/api/media-signed/pic.png?sig=abc`,
      x: 120,
      y: 240,
    },
    {
      isPackaged: true,
      appOrigin: PINNED_APP_ORIGIN,
      actions: {
        copyImageAt: (x, y) => calls.push(['copyImageAt', x, y]),
        downloadURL: (url) => calls.push(['downloadURL', url]),
      },
    },
  )
  assert.deepEqual(
    allowedTemplate.map((item) => item.id),
    ['context-copy-image', 'context-save-image'],
  )
  allowedTemplate[0].click()
  allowedTemplate[1].click()
  assert.deepEqual(calls, [
    ['copyImageAt', 120, 240],
    ['downloadURL', `${PINNED_APP_ORIGIN}/api/media-signed/pic.png?sig=abc`],
  ])

  // Untrusted origin image may still copy pixels, but never triggers downloadURL
  const untrustedTemplate = buildProductContextMenuTemplate(
    {
      mediaType: 'image',
      srcURL: 'https://untrusted.example.com/pic.png',
      x: 10,
      y: 20,
    },
    { isPackaged: true, appOrigin: PINNED_APP_ORIGIN },
  )
  assert.deepEqual(
    untrustedTemplate.map((item) => item.id),
    ['context-copy-image'],
  )
})

test('packaged builds never expose DevTools/Inspect Element; unpackaged builds may include it', () => {
  let inspected = null
  const packaged = buildProductContextMenuTemplate(
    { x: 5, y: 6 },
    {
      isPackaged: true,
      actions: { inspectElement: (x, y) => { inspected = [x, y] } },
    },
  )
  assert.equal(packaged.length, 0)

  const unpackaged = buildProductContextMenuTemplate(
    { x: 5, y: 6 },
    {
      isPackaged: false,
      actions: { inspectElement: (x, y) => { inspected = [x, y] } },
    },
  )
  assert.deepEqual(
    unpackaged.map((item) => item.id),
    ['context-inspect-element'],
  )
  unpackaged[0].click()
  assert.deepEqual(inspected, [5, 6])
})

test('attachProductContextMenu wires webContents context-menu event to Menu popup and skips empty menus', () => {
  const wc = new EventEmitter()
  wc.isDestroyed = () => false
  const actions = []
  wc.copyImageAt = (x, y) => actions.push(['copyImageAt', x, y])
  wc.downloadURL = (url) => actions.push(['downloadURL', url])
  wc.inspectElement = (x, y) => actions.push(['inspectElement', x, y])

  const popups = []
  const MenuImpl = {
    buildFromTemplate(template) {
      return {
        template,
        popup(opts) {
          popups.push({ template, opts })
        },
      }
    },
  }
  const clipboardImpl = {
    writeText(text) {
      actions.push(['clipboard', text])
    },
  }
  const fakeWindow = { id: 'main' }

  const detach = attachProductContextMenu(wc, {
    MenuImpl,
    clipboardImpl,
    isPackaged: true,
    appOrigin: PINNED_APP_ORIGIN,
    getWindow: () => fakeWindow,
    openExternal: (url) => actions.push(['openExternal', url]),
  })

  // Blank context in packaged mode -> no popup
  wc.emit('context-menu', {}, {})
  assert.equal(popups.length, 0)

  // Link + image context -> popup shown and actions invoke WebContents/clipboard/openExternal
  wc.emit('context-menu', {}, {
    linkURL: 'https://example.org/docs',
    mediaType: 'image',
    srcURL: `blob:${PINNED_APP_ORIGIN}/img-1`,
    x: 42,
    y: 84,
  })
  assert.equal(popups.length, 1)
  assert.strictEqual(popups[0].opts.window, fakeWindow)

  const byId = Object.fromEntries(
    popups[0].template.filter((item) => item.id).map((item) => [item.id, item]),
  )
  byId['context-open-link'].click()
  byId['context-copy-link'].click()
  byId['context-copy-image'].click()
  byId['context-save-image'].click()
  assert.deepEqual(actions, [
    ['openExternal', 'https://example.org/docs'],
    ['clipboard', 'https://example.org/docs'],
    ['copyImageAt', 42, 84],
    ['downloadURL', `blob:${PINNED_APP_ORIGIN}/img-1`],
  ])

  detach()
})
