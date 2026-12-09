import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { defaultBootstrapCachePath } from '../src/desktopBootstrap.mjs'
import {
  createOpenUrlQueue,
  dispatchOpenClaudeDeepLink,
} from '../src/desktop-protocol.mjs'
import { resolveLogsDirectory } from '../src/host/log.mjs'
import { resolveWorkspacesPath } from '../src/host/workspace/workspaces.mjs'
import { resolveIdentityDirectory } from '../src/identity.mjs'
import { AuthFlowRegistry, generatePkcePair } from '../src/profileRegistry.mjs'
import { ProfileOriginRegistry } from '../src/security-policy.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(here, '..')

test('macOS standard paths map config/identity to ~/Library/Application Support/Clarvy and logs to ~/Library/Logs/Clarvy', () => {
  const homeDir = '/Users/alice'

  assert.equal(
    resolveIdentityDirectory({ platform: 'darwin', env: {}, homeDir }),
    '/Users/alice/Library/Application Support/Clarvy/identity',
  )
  assert.equal(
    resolveIdentityDirectory({ platform: 'darwin', env: { HOME: '/Users/bob' } }),
    '/Users/bob/Library/Application Support/Clarvy/identity',
  )
  assert.equal(
    defaultBootstrapCachePath({ platform: 'darwin', env: {}, homeDir }),
    '/Users/alice/Library/Application Support/Clarvy/bootstrap.json',
  )
  assert.equal(
    resolveLogsDirectory({ platform: 'darwin', env: {}, homeDir }),
    '/Users/alice/Library/Logs/Clarvy',
  )
  assert.equal(
    resolveWorkspacesPath({ platform: 'darwin', env: {}, homeDir }),
    '/Users/alice/Library/Application Support/Clarvy/workspaces.json',
  )
})

test('explicit overrides and win32/linux paths remain 100% compatible', () => {
  assert.equal(
    resolveIdentityDirectory({
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\sam\\AppData\\Local' },
    }),
    'C:\\Users\\sam\\AppData\\Local\\Clarvy\\identity',
  )
  assert.equal(
    resolveIdentityDirectory({ platform: 'linux', userDataPath: '/var/lib/clarvy', env: {} }),
    path.join('/var/lib/clarvy', 'identity'),
  )
  assert.equal(
    resolveLogsDirectory({
      platform: 'darwin',
      env: { CLARVY_LOG_DIR: '/custom/logs' },
      homeDir: '/Users/alice',
    }),
    '/custom/logs',
  )
  assert.equal(
    defaultBootstrapCachePath({
      platform: 'darwin',
      env: { OPENCLAUDE_DESKTOP_BOOTSTRAP_CACHE: '/custom/bootstrap.json' },
      homeDir: '/Users/alice',
    }),
    '/custom/bootstrap.json',
  )
  assert.equal(
    defaultBootstrapCachePath({
      platform: 'linux',
      env: { XDG_CACHE_HOME: '/home/dev/.cache' },
    }),
    path.join('/home/dev/.cache', 'clarvy-bootstrap.json'),
  )
  assert.equal(
    resolveWorkspacesPath({
      platform: 'darwin',
      filePath: '/override/workspaces.json',
      homeDir: '/Users/alice',
    }),
    '/override/workspaces.json',
  )
  assert.equal(
    resolveWorkspacesPath({
      platform: 'linux',
      userDataPath: '/home/dev/.config/clarvy',
      env: {},
    }),
    path.join('/home/dev/.config/clarvy', 'workspaces.json'),
  )
})

test('macOS open-url queue buffers cold-start URLs before ready and routes open + auth/callback after markReady', () => {
  const registry = new ProfileOriginRegistry()
  registry.register('dogfood', 'https://v3-dev-sg.claudeai.chat')
  registry.setActive('dogfood')
  const authFlows = new AuthFlowRegistry({ registry })

  const state = `nat_${'a'.repeat(32)}`
  const code = 'B'.repeat(43)
  const { codeVerifier } = generatePkcePair()
  authFlows.begin({ profileId: 'dogfood', state, codeVerifier, flowKind: 'session' })

  const opened = []
  const exchanged = []
  const ignored = []

  const queue = createOpenUrlQueue({
    onUrl: (raw) =>
      dispatchOpenClaudeDeepLink(raw, {
        registry,
        authFlows,
        onOpen: (parsed) => opened.push(parsed.targetUrl),
        onAuthExchange: (parsed) => exchanged.push(parsed),
        onIgnore: (reason) => ignored.push(reason),
      }).handled,
  })

  const fakeApp = new EventEmitter()
  const detach = queue.attachToApp(fakeApp)

  const openEvent = { prevented: false, preventDefault() { this.prevented = true } }
  const authEvent = { prevented: false, preventDefault() { this.prevented = true } }

  // Cold-start open-url events arrive before app.whenReady()
  fakeApp.emit('open-url', openEvent, 'openclaude://open?path=%2Fchat%2Fabc')
  fakeApp.emit(
    'open-url',
    authEvent,
    `openclaude://auth/callback?code=${code}&state=${state}&profile_hint=${encodeURIComponent('https://v3-dev-sg.claudeai.chat')}`,
  )

  assert.equal(openEvent.prevented, true)
  assert.equal(authEvent.prevented, true)
  assert.equal(queue.isReady(), false)
  assert.equal(queue.pendingCount(), 2)
  assert.equal(opened.length, 0)
  assert.equal(exchanged.length, 0)

  // Flush after ready
  const flushed = queue.markReady()
  assert.equal(queue.isReady(), true)
  assert.equal(queue.pendingCount(), 0)
  assert.equal(flushed.length, 2)
  assert.deepEqual(opened, ['https://v3-dev-sg.claudeai.chat/chat/abc'])
  assert.equal(exchanged.length, 1)
  assert.equal(exchanged[0].profileId, 'dogfood')
  assert.equal(exchanged[0].origin, 'https://v3-dev-sg.claudeai.chat')
  assert.equal(exchanged[0].code, code)
  assert.equal(exchanged[0].codeVerifier, codeVerifier)
  assert.deepEqual(ignored, [])

  // Warm open-url dispatches immediately after ready
  const warmEvent = { prevented: false, preventDefault() { this.prevented = true } }
  fakeApp.emit('open-url', warmEvent, 'openclaude://open?path=%2Fsettings')
  assert.equal(warmEvent.prevented, true)
  assert.deepEqual(opened, [
    'https://v3-dev-sg.claudeai.chat/chat/abc',
    'https://v3-dev-sg.claudeai.chat/settings',
  ])

  // Duplicate markReady is a safe no-op
  assert.deepEqual(queue.markReady(), [])

  detach()
  authFlows.dispose()
})

test('macOS electron-builder config and entitlements plist declare hardenedRuntime and openclaude scheme', () => {
  const builderYml = fs.readFileSync(path.join(desktopRoot, 'electron-builder.yml'), 'utf8')
  assert.match(builderYml, /^mac:\s*$/m)
  assert.match(builderYml, /category:\s*public\.app-category\.productivity/)
  assert.match(builderYml, /hardenedRuntime:\s*true/)
  assert.match(builderYml, /entitlements:\s*build\/entitlements\.mac\.plist/)
  assert.match(builderYml, /entitlementsInherit:\s*build\/entitlements\.mac\.plist/)
  assert.match(builderYml, /target:\s*dmg/)
  assert.match(builderYml, /target:\s*zip/)
  assert.match(builderYml, /- arm64/)
  assert.match(builderYml, /- x64/)
  assert.match(builderYml, /CFBundleURLSchemes:[\s\S]*?- openclaude/)

  const plistPath = path.join(desktopRoot, 'build', 'entitlements.mac.plist')
  const plist = fs.readFileSync(plistPath, 'utf8')
  assert.match(plist, /<plist version="1\.0">/)
  assert.match(plist, /com\.apple\.security\.cs\.allow-jit/)
  assert.match(plist, /com\.apple\.security\.network\.client/)
})
