import assert from 'node:assert/strict'
import test from 'node:test'

import { permissionDecision } from '../src/permission-adapter.mjs'

const appOrigin = 'https://claudeai.chat'

function webContents(url = `${appOrigin}/chat`) {
  return {
    getURL: () => url,
    isDestroyed: () => false,
  }
}

test('permission adapter denies null and destroyed WebContents without dereferencing them', () => {
  assert.equal(
    permissionDecision({
      webContents: null,
      permission: 'media',
      details: { isMainFrame: true, mediaType: 'audio' },
      appOrigin,
      checkOrigin: appOrigin,
    }),
    'deny',
  )

  const destroyed = {
    isDestroyed: () => true,
    getURL: () => {
      throw new Error('destroyed WebContents must not be dereferenced')
    },
  }
  assert.equal(
    permissionDecision({
      webContents: destroyed,
      mainWebContents: destroyed,
      permission: 'clipboard-sanitized-write',
      details: { isMainFrame: true },
      appOrigin,
      checkOrigin: appOrigin,
    }),
    'deny',
  )
})

test('permission adapter maps Electron check and request details into the strict policy', () => {
  const mainWebContents = webContents()
  assert.equal(
    permissionDecision({
      webContents: mainWebContents,
      mainWebContents,
      permission: 'media',
      details: { isMainFrame: true, mediaType: 'audio', securityOrigin: appOrigin },
      appOrigin,
      checkOrigin: appOrigin,
    }),
    'allow',
  )
  assert.equal(
    permissionDecision({
      webContents: mainWebContents,
      mainWebContents,
      permission: 'media',
      details: {
        isMainFrame: true,
        mediaTypes: ['audio'],
        requestingUrl: `${appOrigin}/chat`,
        securityOrigin: appOrigin,
      },
      appOrigin,
    }),
    'allow',
  )
  assert.equal(
    permissionDecision({
      webContents: mainWebContents,
      mainWebContents,
      permission: 'notifications',
      details: {
        isMainFrame: true,
        requestingUrl: `${appOrigin}/s/chat-1`,
        securityOrigin: appOrigin,
      },
      appOrigin,
    }),
    'allow',
  )
  assert.equal(
    permissionDecision({
      webContents: mainWebContents,
      mainWebContents,
      permission: 'notifications',
      details: {
        isMainFrame: false,
        requestingUrl: `${appOrigin}/s/chat-1`,
        securityOrigin: appOrigin,
      },
      appOrigin,
    }),
    'deny',
  )
  assert.equal(
    permissionDecision({
      webContents: mainWebContents,
      mainWebContents,
      permission: 'media',
      details: {
        isMainFrame: true,
        mediaTypes: ['audio'],
        requestingUrl: `${appOrigin}/chat`,
        securityOrigin: 'https://evil.example',
      },
      appOrigin,
    }),
    'deny',
  )
})

test('fullscreen accepts the product and same-origin subframes only', () => {
  const main = webContents()
  const check = (details, checkOrigin) => permissionDecision({
    webContents: main, mainWebContents: main, permission: 'fullscreen', appOrigin, details, checkOrigin,
  })
  assert.equal(check({ isMainFrame: true }, appOrigin), 'allow')
  assert.equal(check({ isMainFrame: false, securityOrigin: appOrigin }), 'allow')
  assert.equal(check({ isMainFrame: false, requestingUrl: `${appOrigin}/video` }), 'allow')
  assert.equal(check({ isMainFrame: false }), 'deny')
  assert.equal(check({ securityOrigin: 'https://other.example' }, appOrigin), 'deny')
  assert.equal(check({ isMainFrame: false, embeddingOrigin: 'https://other.example' }, appOrigin), 'deny')
  assert.equal(check({ requestingUrl: 'about:srcdoc' }), 'deny')
})
