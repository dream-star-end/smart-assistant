import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  MOBILE_AUTH_CALLBACK_URI,
  MOBILE_DEEP_LINK_SCHEME,
  buildMobileRefreshTokenKey,
  createMemoryPreferencesBridge,
  createMemorySecureStorageBridge,
  createMobileAuthCredentialAdapter,
  createMobileCrossTabSyncAdapter,
  createMobileHostAdapters,
  createMobileKeyValueStorageAdapter,
  createMobileRefreshLockAdapter,
  createMobileRuntimeEnvAdapter,
  createMobileSessionStorageAdapter,
  buildMobileDispatchStoreKey,
  buildMobileSessionStoreKey,
  generateMobilePkcePair,
  parseMobileAuthCallbackUrl,
  parseMobileRefreshTokenKey,
} from '../src/index.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const mobileRoot = path.resolve(here, '..')

function createMockCapacitorPlugin() {
  const emitter = new EventEmitter()
  return {
    addListener(eventName, handler) {
      emitter.on(eventName, handler)
      return {
        remove() {
          emitter.removeListener(eventName, handler)
        },
      }
    },
    emit(eventName, payload) {
      emitter.emit(eventName, payload)
    },
    listenerCount(eventName) {
      return emitter.listenerCount(eventName)
    },
  }
}

test('capacitor.config.ts declares appId, appName, webDir, and openclaude://auth/callback deep link', () => {
  const configText = fs.readFileSync(path.join(mobileRoot, 'capacitor.config.ts'), 'utf8')
  assert.match(configText, /appId:\s*['"]chat\.claudeai\.clarvy['"]/)
  assert.match(configText, /appName:\s*['"]Clarvy['"]/)
  assert.match(configText, /webDir:\s*['"]\.\.\/\.\.\/packages\/web-react\/dist['"]/)
  assert.match(configText, /openclaude:\/\/auth\/callback/)
})

test('mobileAuthCredential isolates refresh tokens by (profileId, origin, userId) with injective keys', async () => {
  const k1 = buildMobileRefreshTokenKey({
    profileId: 'a_',
    origin: 'https://claudeai.chat/',
    userId: '1',
  })
  const k2 = buildMobileRefreshTokenKey({
    profileId: 'a',
    origin: 'https://claudeai.chat',
    userId: '_1',
  })
  assert.notEqual(k1, k2)
  assert.deepEqual(parseMobileRefreshTokenKey(k1), {
    profileId: 'a_',
    origin: 'https://claudeai.chat',
    userId: '1',
  })
  assert.deepEqual(parseMobileRefreshTokenKey(k2), {
    profileId: 'a',
    origin: 'https://claudeai.chat',
    userId: '_1',
  })
  assert.equal(parseMobileRefreshTokenKey('openclaude.mobile.rt|invalid'), null)

  let nowMs = 1_000_000
  const bridge = createMemorySecureStorageBridge()
  const scopes = new Map([
    ['prod', { profileId: 'prod', origin: 'https://claudeai.chat', userId: 'u-1' }],
    ['dogfood', { profileId: 'dogfood', origin: 'https://v3-dev-sg.claudeai.chat', userId: 'u-1' }],
  ])
  const auth = createMobileAuthCredentialAdapter({
    bridge,
    resolveScope: (id) => scopes.get(id),
    now: () => nowMs,
  })
  assert.equal(auth.mode, 'token')

  await auth.setRefreshToken('prod', 'rt-prod-1', nowMs + 60_000)
  await auth.setRefreshToken('dogfood', 'rt-dogfood-1', nowMs + 60_000)
  await auth.setRefreshToken(
    { profileId: 'prod', origin: 'https://claudeai.chat', userId: 'u-2' },
    'rt-prod-u2',
    nowMs + 10_000,
  )

  assert.equal(await auth.getRefreshToken('prod'), 'rt-prod-1')
  assert.equal(await auth.getRefreshToken('dogfood'), 'rt-dogfood-1')
  assert.equal(
    await auth.getRefreshToken({ profileId: 'prod', origin: 'https://claudeai.chat', userId: 'u-2' }),
    'rt-prod-u2',
  )

  // Expired token is purged and returns null
  nowMs += 20_000
  assert.equal(
    await auth.getRefreshToken({ profileId: 'prod', origin: 'https://claudeai.chat', userId: 'u-2' }),
    null,
  )
  assert.equal(await auth.getRefreshToken('prod'), 'rt-prod-1')

  // Purge by profile does not affect other profiles
  const purged = await auth.purgeProfileCredentials({
    profileId: 'dogfood',
    origin: 'https://v3-dev-sg.claudeai.chat',
  })
  assert.equal(purged, 1)
  assert.equal(await auth.getRefreshToken('dogfood'), null)
  assert.equal(await auth.getRefreshToken('prod'), 'rt-prod-1')

  await auth.clearRefreshToken('prod')
  assert.equal(await auth.getRefreshToken('prod'), null)
})

test('mobileRuntimeEnv tracks lifecycle/network and completes System Browser PKCE via openclaude://auth/callback', async () => {
  const appPlugin = createMockCapacitorPlugin()
  const networkPlugin = createMockCapacitorPlugin()
  const openedUrls = []
  let browserCloseCount = 0
  const browserPlugin = {
    async open({ url }) {
      openedUrls.push(url)
    },
    async close() {
      browserCloseCount += 1
    },
  }

  const fetchCalls = []
  const env = createMobileRuntimeEnvAdapter({
    clientVersion: '0.5.0',
    clientBuildId: 'mobile-build-1',
    platform: 'ios',
    appPlugin,
    browserPlugin,
    networkPlugin,
    fetchImpl: async (input, init) => {
      fetchCalls.push({ input, headers: Object.fromEntries(init.headers.entries()) })
      return { ok: true, status: 200 }
    },
    createWebSocket: (url, protocols) => ({ url, protocols }),
  })

  assert.equal(env.clientKind, 'mobile')
  assert.equal(env.clientVersion, '0.5.0')
  assert.equal(env.clientBuildId, 'mobile-build-1')
  assert.equal(env.isBackground(), false)
  assert.equal(env.isOnline(), true)

  appPlugin.emit('appStateChange', { isActive: false })
  assert.equal(env.isBackground(), true)
  appPlugin.emit('appStateChange', { isActive: true })
  assert.equal(env.isBackground(), false)

  networkPlugin.emit('networkStatusChange', { connected: false })
  assert.equal(env.isOnline(), false)
  networkPlugin.emit('networkStatusChange', { connected: true })
  assert.equal(env.isOnline(), true)

  // Fetch injects native mobile headers without dropping caller headers
  await env.fetch('https://claudeai.chat/api/client/bootstrap', {
    headers: { 'x-custom': '1' },
  })
  assert.equal(fetchCalls[0].headers['x-openclaude-client-kind'], 'mobile')
  assert.equal(fetchCalls[0].headers['x-openclaude-client-version'], '0.5.0')
  assert.equal(fetchCalls[0].headers['x-openclaude-client-mode'], 'native')
  assert.equal(fetchCalls[0].headers['x-custom'], '1')

  // WebSocket factory delegates cleanly
  assert.deepEqual(env.createWebSocket('wss://claudeai.chat/ws', ['v5']), {
    url: 'wss://claudeai.chat/ws',
    protocols: ['v5'],
  })

  // PKCE + Deep Link matching
  const { codeVerifier, codeChallenge } = generateMobilePkcePair()
  assert.equal(codeVerifier.length, 43)
  assert.equal(codeChallenge.length, 43)

  const state = `nat_${'f'.repeat(32)}`
  const code = 'C'.repeat(43)
  const authorizeUrl = `https://v3-dev-sg.claudeai.chat/api/auth/linuxdo/start?state=${state}&code_challenge=${codeChallenge}`

  const authPromise = env.openSystemBrowserAuth({
    authorizeUrl,
    state,
    profileId: 'dogfood',
    origin: 'https://v3-dev-sg.claudeai.chat',
    codeVerifier,
    timeoutMs: 5_000,
  })
  assert.equal(openedUrls[0], authorizeUrl)
  assert.equal(env.pendingAuthCount(), 1)

  // Forged callback with wrong profile_hint is rejected WITHOUT consuming the pending flow
  const forged = env.handleDeepLink(
    `${MOBILE_AUTH_CALLBACK_URI}?code=${code}&state=${state}&profile_hint=${encodeURIComponent('https://claudeai.chat')}`,
  )
  assert.equal(forged.handled, false)
  assert.equal(forged.reason, 'origin-mismatch')
  assert.equal(env.pendingAuthCount(), 1)

  // Unknown state is rejected
  const unknown = env.handleDeepLink(
    `${MOBILE_AUTH_CALLBACK_URI}?code=${code}&state=nat_${'0'.repeat(32)}&profile_hint=${encodeURIComponent('https://v3-dev-sg.claudeai.chat')}`,
  )
  assert.equal(unknown.handled, false)
  assert.equal(unknown.reason, 'unknown-state')
  assert.equal(env.pendingAuthCount(), 1)

  // Valid deep link via Capacitor App.appUrlOpen completes flow and closes browser
  appPlugin.emit('appUrlOpen', {
    url: `${MOBILE_AUTH_CALLBACK_URI}?code=${code}&state=${state}&profile_hint=${encodeURIComponent('https://v3-dev-sg.claudeai.chat')}`,
  })
  const result = await authPromise
  assert.deepEqual(result, {
    ok: true,
    code,
    state,
    codeVerifier,
    profileId: 'dogfood',
    origin: 'https://v3-dev-sg.claudeai.chat',
  })
  assert.equal(browserCloseCount, 1)
  assert.equal(env.pendingAuthCount(), 0)

  // Replay of same callback is rejected (single use)
  const replay = env.handleDeepLink(
    `${MOBILE_AUTH_CALLBACK_URI}?code=${code}&state=${state}&profile_hint=${encodeURIComponent('https://v3-dev-sg.claudeai.chat')}`,
  )
  assert.equal(replay.handled, false)
  assert.equal(replay.reason, 'unknown-state')

  env.dispose()
  assert.equal(appPlugin.listenerCount('appStateChange'), 0)
  assert.equal(appPlugin.listenerCount('appUrlOpen'), 0)
  assert.equal(networkPlugin.listenerCount('networkStatusChange'), 0)
})

test('parseMobileAuthCallbackUrl rejects malformed URLs and accepts error callbacks', () => {
  assert.equal(MOBILE_DEEP_LINK_SCHEME, 'openclaude')
  assert.equal(parseMobileAuthCallbackUrl('https://evil.example/auth/callback').ok, false)
  assert.equal(parseMobileAuthCallbackUrl('openclaude://auth/callback?code=short&state=nat_12345678').ok, false)
  assert.equal(parseMobileAuthCallbackUrl('openclaude://auth/callback\n').ok, false)

  const errParsed = parseMobileAuthCallbackUrl(
    `openclaude://auth/callback?error=access_denied&state=nat_${'1'.repeat(32)}`,
  )
  assert.equal(errParsed.ok, true)
  assert.equal(errParsed.kind, 'error')
  assert.equal(errParsed.error, 'access_denied')
})

test('mobileKeyValueStorage namespaces keys through Preferences bridge', async () => {
  const bridge = createMemoryPreferencesBridge()
  const kv = createMobileKeyValueStorageAdapter({ bridge, namespace: 'clarvy:test:' })

  assert.equal(await kv.getItem('auth_hint'), null)
  await kv.setItem('auth_hint', '1')
  await kv.setItem('active_profile', 'dogfood')
  assert.equal(await kv.getItem('auth_hint'), '1')
  assert.deepEqual((await kv.keys()).sort(), ['active_profile', 'auth_hint'])
  assert.equal((await bridge.get({ key: 'clarvy:test:auth_hint' })).value, '1')

  await kv.removeItem('auth_hint')
  assert.equal(await kv.getItem('auth_hint'), null)
  await assert.rejects(() => kv.getItem(''), TypeError)
})

test('mobileRefreshLock serializes concurrent calls per profileId without blocking other profiles', async () => {
  const lock = createMobileRefreshLockAdapter()
  const events = []
  let release
  const held = new Promise((resolve) => { release = resolve })

  const p1 = lock.withRefreshLock('prod', async () => {
    events.push('prod:1:start')
    await held
    events.push('prod:1:end')
    return 'r1'
  })
  const p2 = lock.withRefreshLock('prod', async () => {
    events.push('prod:2:start')
    events.push('prod:2:end')
    return 'r2'
  })
  const pOther = lock.withRefreshLock('dogfood', async () => {
    events.push('dogfood:1:start')
    events.push('dogfood:1:end')
    return 'd1'
  })

  try {
    await pOther
    assert.equal(lock.activeLockCount(), 1)
    assert.deepEqual(events, ['prod:1:start', 'dogfood:1:start', 'dogfood:1:end'])
  } finally {
    release()
  }
  assert.deepEqual(await Promise.all([p1, p2, pOther]), ['r1', 'r2', 'd1'])
  assert.ok(events.indexOf('prod:1:end') < events.indexOf('prod:2:start'))
  assert.ok(events.indexOf('dogfood:1:end') < events.indexOf('prod:1:end'))
  assert.equal(lock.activeLockCount(), 0)

  // Rejection still releases lock for subsequent callers
  await assert.rejects(
    lock.withRefreshLock('prod', async () => {
      throw new Error('boom')
    }),
    /boom/,
  )
  const recovered = await lock.withRefreshLock('prod', async () => 'ok')
  assert.equal(recovered, 'ok')
  assert.equal(lock.activeLockCount(), 0)
})

test('mobileCrossTabSync is a deterministic noop and createMobileHostAdapters wires all 6 adapters', async () => {
  const sync = createMobileCrossTabSyncAdapter()
  assert.equal(sync.mode, 'noop')
  assert.equal(typeof sync.channelName, 'string')
  assert.equal(typeof sync.tabId, 'string')
  const seen = []
  const unsub = sync.subscribe((ev) => seen.push(ev))
  sync.publishSessionPersisted({ sessionId: 's1', writeEpoch: 1, updatedAt: Date.now() })
  sync.publishSessionDeleted({ sessionId: 's1' })
  sync.publishAuthLogout()
  unsub()
  sync.close()
  assert.deepEqual(seen, [])

  const bundle = createMobileHostAdapters({ clientVersion: '0.5.0', userId: 'u-mobile' })
  assert.equal(bundle.authCredential.mode, 'token')
  assert.equal(bundle.runtimeEnv.clientKind, 'mobile')
  assert.equal(typeof bundle.keyValueStorage.getItem, 'function')
  assert.equal(typeof bundle.refreshLock.withRefreshLock, 'function')
  assert.equal(typeof bundle.crossTabSync.subscribe, 'function')
  assert.equal(bundle.sessionStorage.userId, 'u-mobile')
  await bundle.sessionStorage.putSessionDurably({
    id: 'sess-1',
    agentId: 'main',
    title: 'Hello',
    messages: [],
    createdAt: 1,
    lastAt: 2,
    _writeEpoch: 1,
  })
  assert.equal((await bundle.sessionStorage.getSession('sess-1'))?.title, 'Hello')
  bundle.runtimeEnv.dispose()
})

test('mobileSessionStorage enforces writeEpoch fencing, bounded persistence, v1 migration, dispatch claims, and wipe', async () => {
  const bridge = createMemoryPreferencesBridge()
  const nowMs = 10_000
  const remoteNewer = []

  // Seed a legacy v1 array envelope with inline _pendingDispatches to verify migration + hydration
  await bridge.set({
    key: buildMobileSessionStoreKey('prod', 'u-1'),
    value: JSON.stringify([
      {
        id: 'legacy-s1',
        agentId: 'main',
        title: 'Legacy V1',
        messages: [
          { id: 'm1', role: 'user', text: '1', ts: 1 },
          { id: 'm2', role: 'assistant', text: '2', ts: 2 },
          { id: 'm3', role: 'user', text: '3', ts: 3 },
        ],
        createdAt: 100,
        lastAt: 200,
        _writeEpoch: 3,
        _pendingDispatches: [
          {
            msgId: 'm3',
            enqueuedAt: 200,
            payload: {
              type: 'inbound.message',
              idempotencyKey: 'm3:0',
              channel: 'webchat',
              peer: { id: 'legacy-s1', kind: 'dm' },
              agentId: 'main',
              content: { text: '3' },
              ts: 200,
            },
          },
        ],
      },
    ]),
  })

  const store = createMobileSessionStorageAdapter({
    profileId: 'prod',
    userId: 'u-1',
    bridge,
    maxSessions: 2,
    maxMessagesPerSession: 2,
    now: () => nowMs,
    onRemoteNewerSession: (newer) => remoteNewer.push(newer),
  })

  // Hydration migrates inline _pendingDispatches into dispatch store & trims messages to maxMessagesPerSession=2
  const hydrated = await store.getAllForHydration()
  assert.equal(hydrated.length, 1)
  assert.equal(hydrated[0].id, 'legacy-s1')
  assert.equal(hydrated[0].messages.length, 2)
  assert.equal(hydrated[0]._pendingDispatches?.length, 1)
  assert.ok(await bridge.get({ key: buildMobileDispatchStoreKey('prod', 'u-1') }))

  // Stale writeEpoch (2 < 3) is fenced and triggers onRemoteNewerSession
  const staleRes = await store.putSessionWithResult({
    id: 'legacy-s1',
    agentId: 'main',
    title: 'Stale',
    messages: [],
    createdAt: 100,
    lastAt: 250,
    _writeEpoch: 2,
  })
  assert.equal(staleRes.written, false)
  assert.equal(staleRes.writeEpoch, 3)
  assert.equal(remoteNewer.length, 1)

  // Bounded maxSessions=2 evicts oldest idle session but protects sessions with pending dispatches
  await store.putSessionDurably({
    id: 'idle-old',
    agentId: 'main',
    title: 'Idle Old',
    messages: [],
    createdAt: 10,
    lastAt: 50,
    _writeEpoch: 1,
  })
  await store.putSessionDurably({
    id: 'idle-new',
    agentId: 'main',
    title: 'Idle New',
    messages: [],
    createdAt: 300,
    lastAt: 400,
    _writeEpoch: 1,
  })
  const remainingIds = (await store.getAll()).map((s) => s.id).sort()
  assert.deepEqual(remainingIds, ['idle-new', 'legacy-s1'])

  // Claim pending dispatch on steer channel, then release, then settle attempt-aware
  const steerClaim = await store.claimPendingDispatch(
    'legacy-s1',
    {
      msgId: 'm3',
      enqueuedAt: 200,
      _steerPendingKey: 'steer:m3',
      payload: hydrated[0]._pendingDispatches[0].payload,
    },
    { channel: 'steer', claimToken: 'steer-tok-1' },
  )
  assert.equal(steerClaim.status, 'acquired')

  // Chat claim conflicts while steer holds pending key without override
  const chatConflict = await store.claimPendingDispatch(
    'legacy-s1',
    { msgId: 'm3', enqueuedAt: 200, payload: hydrated[0]._pendingDispatches[0].payload },
    { channel: 'chat', claimToken: 'chat-tok-1' },
  )
  assert.equal(chatConflict.status, 'conflict_other_channel')

  await store.deletePendingDispatch('legacy-s1', 'm3', { terminal: true })
  assert.deepEqual(await store.getPendingDispatches(), [])

  // Wipe clears persistence and turns store into dead no-op
  await store.wipe()
  assert.deepEqual(await store.getAll(), [])
  assert.equal((await bridge.get({ key: buildMobileSessionStoreKey('prod', 'u-1') })).value, null)
})
