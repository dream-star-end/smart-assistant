import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  dispatchOpenClaudeDeepLink,
  parseOpenClaudeDeepLink,
} from '../src/desktop-protocol.mjs'
import {
  establishNativeWebSession,
  exchangeNativeOAuthCode,
  refreshNativeProductAccessToken,
  resolveActiveProductAccessToken,
} from '../src/productAccessToken.mjs'
import {
  AUTH_FLOW_TTL_MS,
  AuthFlowRegistry,
  bindProfileCredentialCleanup,
  buildProfileRefreshTokenKey,
  createMemorySecureStore,
  createNativeAuthController,
  createSafeStorageSecureStore,
  dispatchStorageKey,
  parseSecureRefreshTokenKey,
  profilePartition,
  resolveProductPartition,
  secureRefreshTokenKey,
  sessionStorageKey,
} from '../src/profileRegistry.mjs'
import {
  BUILTIN_PROD_INSTANCE_UID,
  PINNED_APP_ORIGIN,
  PINNED_APP_URL,
  ProfileOriginRegistry,
  classifyTopLevelNavigation,
  isPinnedOrigin,
  resolveStartUrl,
  validateProfileOrigin,
} from '../src/security-policy.mjs'

const VERIFIER = 'v'.repeat(43)
const CODE = 'C'.repeat(43)
const STATE = `nat_${'a'.repeat(32)}`
const STATE2 = `nat_${'b'.repeat(32)}`
const STATE3 = `nat_${'c'.repeat(32)}`
const DOGFOOD_ORIGIN = 'https://v3-dev-sg.example.com'

function registry() {
  const r = new ProfileOriginRegistry()
  r.register('dogfood-sg', DOGFOOD_ORIGIN)
  return r
}

test('ProfileOriginRegistry: built-in prod pinned origin is default, has stable uid, non-removable', () => {
  const r = new ProfileOriginRegistry()
  assert.equal(PINNED_APP_ORIGIN, 'https://claudeai.chat')
  assert.equal(r.activeOrigin, PINNED_APP_ORIGIN)
  assert.equal(r.activeProfileId, 'prod')
  assert.equal(r.activeInstanceUid, BUILTIN_PROD_INSTANCE_UID)
  assert.equal(r.unregister('prod'), false)
  assert.equal(r.hasOrigin('https://claudeai.chat'), true)
})

test('ProfileOriginRegistry: registration whitelist (https or loopback http only)', () => {
  const r = new ProfileOriginRegistry()
  assert.equal(r.register('local', 'http://127.0.0.1:8787'), 'http://127.0.0.1:8787')
  assert.equal(r.register('local2', 'http://localhost:3000'), 'http://localhost:3000')
  assert.equal(r.register('stg', 'https://stg.example.com:8443'), 'https://stg.example.com:8443')
  for (const bad of [
    'http://evil.example.com', 'http://localhost.evil.test', 'http://localhost@evil.test', 'https://user:pw@x.example.com',
    'https://x.example.com/path', 'https://x.example.com/?a=1', 'https://x.example.com/#h', 'ftp://x.example.com',
    'file:///etc/passwd', 'javascript:alert(1)', 'openclaude://open', '', ' https://x.example.com', 'https://', null, undefined, 42,
  ]) {
    assert.throws(() => r.register('bad', bad), TypeError, String(bad))
  }
  for (const badId of ['', 'A', '-x', 'a b', 'a/b', 'a__b', 'x'.repeat(64), null]) {
    assert.throws(() => r.register(badId, 'https://ok.example.com'), TypeError, String(badId))
  }
  assert.equal(validateProfileOrigin('https://X.Example.com'), 'https://x.example.com')
})

test('ProfileOriginRegistry: id/origin/instanceUid conflicts are rejected (no shadowing)', () => {
  const r = registry()
  assert.throws(() => r.register('dogfood-sg', 'https://other.example.com'), TypeError)
  assert.throws(() => r.register('clone', DOGFOOD_ORIGIN), TypeError)
  assert.throws(() => r.register('claude-clone', 'https://claudeai.chat'), TypeError)
  assert.equal(r.register('dogfood-sg', DOGFOOD_ORIGIN), DOGFOOD_ORIGIN)
})

test('Residual #5: cross-restart persisted (instanceUid -> origin) check, origin-encoded keys & non-swallowing async purge', async () => {
  const r1 = new ProfileOriginRegistry()
  const store = createMemorySecureStore()
  bindProfileCredentialCleanup(r1, store)
  const f = new AuthFlowRegistry({ registry: r1 })

  r1.register('team', 'https://old-team.example.com')
  const oldUid = r1.instanceUidOf('team')
  const oldKey = buildProfileRefreshTokenKey('team', '42', oldUid, 'https://old-team.example.com')
  await store.set(oldKey, 'OLD-ORIGIN-SECRET-RT')
  f.begin({ profileId: 'team', state: STATE, codeVerifier: VERIFIER })

  // Snapshot persisted bindings before restart
  const persistedBindings = r1.exportPersistedBindings()

  // Simulate process restart with persisted bindings:
  // 1) Restoring same instanceUid for a DIFFERENT origin MUST fail!
  const rRestart = new ProfileOriginRegistry({ persistedBindings })
  assert.throws(
    () => rRestart.register('team', 'https://evil-new-team.example.com', { instanceUid: oldUid, restore: true }),
    TypeError,
    'tampered restore pointing persisted instanceUid at a different origin MUST be rejected',
  )
  // 2) Restoring same instanceUid for the SAME origin succeeds!
  assert.equal(
    rRestart.register('team', 'https://old-team.example.com', { instanceUid: oldUid, restore: true }),
    'https://old-team.example.com',
  )

  // 3) Even with identical (profileId, instanceUid, userId), different origins produce distinct keys!
  assert.notEqual(
    secureRefreshTokenKey('team', '42', oldUid, 'https://old-team.example.com'),
    secureRefreshTokenKey('team', '42', oldUid, 'https://evil-new-team.example.com'),
  )

  // 4) Deleting via await unregisterProfile awaits credential purge & flow purge synchronously
  assert.equal(await r1.unregisterProfile('team'), true)
  assert.equal(f.pendingCount(), 0, 'pending auth flows purged on profile removal')
  assert.equal(await store.get(oldKey), null, 'credentials purged by awaited unregisterProfile')

  // 5) Re-register SAME profileId with NEW origin mints fresh instanceUid; cannot read old key
  r1.register('team', 'https://evil-new-team.example.com')
  const newUid = r1.instanceUidOf('team')
  assert.notEqual(newUid, oldUid)
  assert.throws(() => r1.register('other', 'https://other.example.com', { instanceUid: oldUid }), TypeError)

  await store.set(oldKey, 'STALE-SECRET')
  let fetched = 0
  const res = await refreshNativeProductAccessToken({
    registry: r1,
    profileId: 'team',
    userId: '42',
    secureStore: store,
    fetchImpl: async () => { fetched++; return jsonResponse(200, {}) },
  })
  assert.deepEqual(res, { ok: false, error: 'no-refresh-token' })
  assert.equal(fetched, 0, 'old refresh token NEVER sent to new origin')

  // 6) Cleanup storage failure MUST propagate (never silently swallowed!)
  const rFail = new ProfileOriginRegistry()
  rFail.register('flaky', 'https://flaky.example.com')
  const failingStore = {
    async keys() { throw new Error('DPAPI_DISK_IO_ERROR') },
    async delete() {},
  }
  bindProfileCredentialCleanup(rFail, failingStore)
  await assert.rejects(() => rFail.unregisterProfile('flaky'), /DPAPI_DISK_IO_ERROR/)

  // Partition isolation also changes with instanceUid
  assert.notEqual(profilePartition('team', oldUid), profilePartition('team', newUid))
  r1.setActive('team')
  assert.equal(resolveProductPartition(r1, 'persist:clarvy-product'), profilePartition('team', newUid))
  r1.setActive('prod')
  assert.equal(resolveProductPartition(r1, 'persist:clarvy-product'), 'persist:clarvy-product')
})

test('Finding #7: injective length-prefixed storage keys prevent boundary collisions like (a_,1) vs (a,_1)', () => {
  const uid = 'uid-12345678'
  const pairs = [
    ['a_', '1'], ['a', '_1'],
    ['a-', '1'], ['a', '-1'],
    ['a_b', 'c'], ['a', 'b_c'],
    ['prod', '42'], ['dogfood-sg', '42'], ['prod', '43'],
  ]
  const sessKeys = new Set(pairs.map(([p, u]) => sessionStorageKey(p, u)))
  const dispKeys = new Set(pairs.map(([p, u]) => dispatchStorageKey(p, u)))
  const rtKeys = new Set(pairs.map(([p, u]) => secureRefreshTokenKey(p, u, uid, DOGFOOD_ORIGIN)))
  assert.equal(sessKeys.size, pairs.length)
  assert.equal(dispKeys.size, pairs.length)
  assert.equal(rtKeys.size, pairs.length)

  for (const [p, u] of pairs) {
    assert.deepEqual(
      parseSecureRefreshTokenKey(secureRefreshTokenKey(p, u, uid, DOGFOOD_ORIGIN)),
      { profileId: p, instanceUid: uid, origin: DOGFOOD_ORIGIN, userId: u },
    )
  }
  assert.notEqual(secureRefreshTokenKey('a_', '1', uid, DOGFOOD_ORIGIN), secureRefreshTokenKey('a', '_1', uid, DOGFOOD_ORIGIN))
  assert.notEqual(sessionStorageKey('a_', '1'), sessionStorageKey('a', '_1'))
  assert.notEqual(dispatchStorageKey('a_', '1'), dispatchStorageKey('a', '_1'))

  for (const bad of [['prod', '4.2'], ['prod', '../x'], ['prod', 'a__b'], ['prod', ''], ['a__b', '1'], ['', '1'], ['Prod', '1'], ['prod', 'x'.repeat(65)]]) {
    assert.throws(() => sessionStorageKey(...bad), TypeError, JSON.stringify(bad))
    assert.throws(() => secureRefreshTokenKey(bad[0], bad[1], uid, DOGFOOD_ORIGIN), TypeError, JSON.stringify(bad))
  }
  assert.throws(() => secureRefreshTokenKey('prod', '1', undefined, DOGFOOD_ORIGIN), TypeError, 'instanceUid required')
  assert.throws(() => secureRefreshTokenKey('prod', '1', uid, undefined), TypeError, 'origin required')
  assert.throws(() => secureRefreshTokenKey('prod', '1', uid, 'http://evil.example.com'), TypeError, 'invalid origin rejected')
  assert.equal(parseSecureRefreshTokenKey(`${secureRefreshTokenKey('prod', '1', uid, DOGFOOD_ORIGIN)}|extra`), null)
  assert.equal(parseSecureRefreshTokenKey('openclaude.rt.prod.1'), null)
})

test('security-policy classifiers: unregistered https origin denied by default, registered one allowed', () => {
  const target = `${DOGFOOD_ORIGIN}/chat`
  const before = classifyTopLevelNavigation({ windowKind: 'main', currentUrl: `${DOGFOOD_ORIGIN}/`, targetUrl: target, appOrigin: DOGFOOD_ORIGIN })
  assert.notEqual(before, 'allow')
  assert.equal(isPinnedOrigin(target, DOGFOOD_ORIGIN), false)
  return import('../src/security-policy.mjs').then(({ defaultProfileOriginRegistry }) => {
    defaultProfileOriginRegistry.register('dogfood-policy-test', DOGFOOD_ORIGIN)
    try {
      assert.equal(
        classifyTopLevelNavigation({ windowKind: 'main', currentUrl: `${DOGFOOD_ORIGIN}/`, targetUrl: target, appOrigin: DOGFOOD_ORIGIN }),
        'allow',
      )
      assert.equal(isPinnedOrigin(target, DOGFOOD_ORIGIN), true)
      assert.notEqual(
        classifyTopLevelNavigation({ windowKind: 'main', currentUrl: `${DOGFOOD_ORIGIN}/`, targetUrl: 'https://claudeai.chat/', appOrigin: DOGFOOD_ORIGIN }),
        'allow',
      )
    } finally {
      defaultProfileOriginRegistry.unregister('dogfood-policy-test')
    }
    assert.equal(isPinnedOrigin(target, DOGFOOD_ORIGIN), false)
  })
})

test('deep link open: default stays PINNED, follows the ACTIVE registered profile, rejects cross-origin', () => {
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://open?path=/chat/1'), { action: 'open', targetUrl: 'https://claudeai.chat/chat/1' })
  const r = registry()
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://open?path=/chat/1', { registry: r }), { action: 'open', targetUrl: 'https://claudeai.chat/chat/1' })
  r.setActive('dogfood-sg')
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://open?path=/chat/1', { registry: r }), { action: 'open', targetUrl: `${DOGFOOD_ORIGIN}/chat/1` })
  for (const evil of ['//evil.test/x', 'https://evil.test/x', '/\\evil.test', '\\\\evil.test', 'chat']) {
    assert.equal(parseOpenClaudeDeepLink(`openclaude://open?path=${encodeURIComponent(evil)}`, { registry: r }).action, 'ignore', evil)
  }
  assert.equal(parseOpenClaudeDeepLink('openclaude://open?path=/a&path=/b', { registry: r }).action, 'ignore')
})

function flows(r = registry()) {
  let t = 1_000_000
  const f = new AuthFlowRegistry({ registry: r, now: () => t })
  return { r, f, tick: (ms) => { t += ms } }
}
const cb = (q) => `openclaude://auth/callback?${q}`

test('Finding #5: strict (state, profileId, origin) binding — unknown state or mismatched hint NEVER consumes a pending flow', () => {
  const { r, f } = flows()
  const dogfoodUid = r.instanceUidOf('dogfood-sg')
  f.begin({ profileId: 'dogfood-sg', state: STATE, codeVerifier: VERIFIER })
  f.begin({ profileId: 'prod', state: STATE2, codeVerifier: 'p'.repeat(43) })

  assert.deepEqual(
    parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE3}&profile_hint=${encodeURIComponent(DOGFOOD_ORIGIN)}`), { authFlows: f }),
    { action: 'ignore', reason: 'unknown-auth-state' },
  )
  assert.equal(f.pendingCount(), 2)

  assert.deepEqual(
    parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://claudeai.chat')}`), { authFlows: f }),
    { action: 'ignore', reason: 'unknown-auth-state' },
  )
  assert.equal(f.pendingCount(), 2)

  assert.deepEqual(parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}`), { authFlows: f }), { action: 'ignore', reason: 'invalid-query' })
  assert.equal(f.pendingCount(), 2)

  const ok = parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent(DOGFOOD_ORIGIN)}`), { authFlows: f })
  assert.deepEqual(ok, {
    action: 'auth-exchange',
    profileId: 'dogfood-sg',
    instanceUid: dogfoodUid,
    origin: DOGFOOD_ORIGIN,
    code: CODE,
    state: STATE,
    codeVerifier: VERIFIER,
    flowKind: 'session',
  })
  assert.equal(f.pendingCount(), 1)
  assert.equal(parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent(DOGFOOD_ORIGIN)}`), { authFlows: f }).action, 'ignore')
})

test('auth callback: expiry, duplicate state, link flow token requirement and error callbacks', () => {
  const { f, tick } = flows()
  f.begin({ profileId: 'dogfood-sg', state: STATE, codeVerifier: VERIFIER })
  assert.throws(() => f.begin({ profileId: 'dogfood-sg', state: STATE, codeVerifier: VERIFIER }), TypeError)
  assert.throws(() => f.begin({ profileId: 'dogfood-sg', state: STATE2, codeVerifier: VERIFIER, flowKind: 'link' }), TypeError, 'link flow needs accessToken')

  tick(AUTH_FLOW_TTL_MS + 1)
  assert.equal(parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent(DOGFOOD_ORIGIN)}`), { authFlows: f }).action, 'ignore')

  f.begin({ profileId: 'prod', state: STATE2, codeVerifier: VERIFIER })
  assert.equal(parseOpenClaudeDeepLink(cb(`error=denied&state=${STATE2}&profile_hint=${encodeURIComponent(DOGFOOD_ORIGIN)}`), { authFlows: f }).action, 'ignore')
  assert.equal(f.pendingCount(), 1)
  const goodErr = parseOpenClaudeDeepLink(cb(`error=denied&state=${STATE2}&profile_hint=${encodeURIComponent('https://claudeai.chat')}`), { authFlows: f })
  assert.equal(goodErr.action, 'auth-callback-error')
  assert.equal(goodErr.profileId, 'prod')
})

function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    async json() { return body },
  }
}

test('Finding #8: concurrent native refreshes serialize & 401 REFRESH_RACE / stale 401 never wipe newer rotated tokens', async () => {
  const r = registry()
  const uid = r.instanceUidOf('dogfood-sg')
  const key = secureRefreshTokenKey('dogfood-sg', '42', uid, DOGFOOD_ORIGIN)
  const store = createMemorySecureStore()
  await store.set(key, 'RT-1')

  const sentTokens = []
  let callNum = 0
  let release
  const held = new Promise((resolve) => { release = resolve })
  const both = Promise.all([
    refreshNativeProductAccessToken({
      registry: r, profileId: 'dogfood-sg', userId: '42', secureStore: store,
      fetchImpl: async (_url, init) => {
        sentTokens.push(init.headers['x-openclaude-refresh-token'])
        const n = ++callNum
        await held
        return jsonResponse(200, { access_token: `jwt-${n}`, refresh_token: `RT-${n + 1}`, refresh_exp: 99 })
      },
    }),
    refreshNativeProductAccessToken({
      registry: r, profileId: 'dogfood-sg', userId: '42', secureStore: store,
      fetchImpl: async (_url, init) => {
        sentTokens.push(init.headers['x-openclaude-refresh-token'])
        const n = ++callNum
        return jsonResponse(200, { access_token: `jwt-${n}`, refresh_token: `RT-${n + 1}`, refresh_exp: 99 })
      },
    }),
  ])
  try {
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(sentTokens, ['RT-1'], 'second refresh must still be queued')
  } finally {
    release()
  }
  const [res1, res2] = await both
  assert.equal(res1.ok, true)
  assert.equal(res2.ok, true)
  assert.deepEqual(sentTokens, ['RT-1', 'RT-2'])
  assert.equal(await store.get(key), 'RT-3')

  const raceRes = await refreshNativeProductAccessToken({
    registry: r, profileId: 'dogfood-sg', userId: '42', secureStore: store,
    fetchImpl: async () => jsonResponse(401, { error: { code: 'REFRESH_RACE' } }),
  })
  assert.equal(raceRes.retryable, true)
  assert.equal(await store.get(key), 'RT-3')

  const staleRes = await refreshNativeProductAccessToken({
    registry: r, profileId: 'dogfood-sg', userId: '42', secureStore: store,
    fetchImpl: async () => {
      await store.set(key, 'RT-4')
      return jsonResponse(401, { error: { code: 'INVALID_REFRESH' } })
    },
  })
  assert.equal(staleRes.ok, false)
  assert.equal(await store.get(key), 'RT-4')

  await refreshNativeProductAccessToken({
    registry: r, profileId: 'dogfood-sg', userId: '42', secureStore: store,
    fetchImpl: async () => jsonResponse(401, { error: { code: 'INVALID_REFRESH' } }),
  })
  assert.equal(await store.get(key), null)
})

test('Residual #4: end-to-end native begin -> openclaude://auth/callback -> exchange -> session token injection & GitHub link with Bearer', async () => {
  const r = registry()
  r.setActive('dogfood-sg')
  const dogfoodUid = r.instanceUidOf('dogfood-sg')
  const f = new AuthFlowRegistry({ registry: r })
  const store = createMemorySecureStore()
  const openedUrls = []
  const injectedSessions = []
  const linkedEvents = []
  const navigated = []
  const exchangeRequests = []

  const controller = createNativeAuthController({
    registry: r,
    authFlows: f,
    secureStore: store,
    exchangeCode: exchangeNativeOAuthCode,
    openExternal: (url) => openedUrls.push(url),
    onSessionAccessToken: (ex) => { injectedSessions.push(ex) },
    onLinkComplete: (ex) => { linkedEvents.push(ex) },
    onNavigate: (url) => { navigated.push(url) },
    fetchImpl: async (url, init) => {
      const u = new URL(url)
      if (u.pathname === '/api/auth/linuxdo/start') {
        assert.equal(u.searchParams.get('client_mode'), 'native')
        assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
        assert.equal(u.searchParams.get('redirect_uri'), 'openclaude://auth/callback')
        assert.equal(u.searchParams.get('code_challenge')?.length, 43)
        return jsonResponse(302, {}, { location: `https://connect.linux.do/oauth2/authorize?state=${STATE}` })
      }
      if (u.pathname === '/api/auth/github/start') {
        assert.equal(init.method, 'POST')
        assert.equal(init.headers.authorization, 'Bearer jwt-from-login')
        return jsonResponse(200, { authorizeUrl: `https://github.com/login/oauth/authorize?state=${STATE2}`, state: STATE2 })
      }
      if (u.pathname === '/api/auth/oauth/exchange') {
        const body = JSON.parse(init.body)
        exchangeRequests.push({ url, headers: init.headers, body })
        if (init.headers.authorization === 'Bearer jwt-from-login') {
          return jsonResponse(200, { linked: 'github', user: { id: '77' } })
        }
        return jsonResponse(200, { access_token: 'jwt-from-login', access_exp: 9999999, refresh_token: 'RT-FROM-LOGIN', refresh_exp: 99999999, user: { id: '77' } })
      }
      throw new Error(`unexpected fetch: ${url}`)
    },
  })

  // 1. Real LinuxDo login initiation -> binds state BEFORE opening browser
  const startedLogin = await controller.beginNativeOAuthLogin({ profileId: 'dogfood-sg', provider: 'linuxdo' })
  assert.equal(startedLogin.ok, true)
  assert.equal(startedLogin.state, STATE)
  assert.equal(openedUrls[0], `https://connect.linux.do/oauth2/authorize?state=${STATE}`)
  assert.equal(f.pendingCount(), 1)

  // 2. Deep-link callback arrives -> routed -> exchanged -> access_token injected + refresh_token persisted
  let exchangePromise
  const d1 = dispatchOpenClaudeDeepLink(
    cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent(DOGFOOD_ORIGIN)}`),
    { registry: r, authFlows: f, onAuthExchange: (p) => { exchangePromise = controller.handleAuthExchange(p) } },
  )
  assert.equal(d1.handled, true)
  const loginExchanged = await exchangePromise
  assert.equal(loginExchanged.ok, true)
  assert.equal(loginExchanged.kind, 'session')
  assert.equal(injectedSessions.length, 1)
  assert.equal(injectedSessions[0].accessToken, 'jwt-from-login')
  assert.equal(controller.getSessionAccessToken('dogfood-sg')?.accessToken, 'jwt-from-login')
  assert.equal(await store.get(secureRefreshTokenKey('dogfood-sg', '77', dogfoodUid, DOGFOOD_ORIGIN)), 'RT-FROM-LOGIN')
  assert.equal(navigated[0], `${DOGFOOD_ORIGIN}/?source=native_oauth`)

  // 3. Real GitHub account link initiation -> automatically reuses injected session access_token!
  const startedLink = await controller.beginNativeOAuthLogin({ profileId: 'dogfood-sg', provider: 'github' })
  assert.equal(startedLink.ok, true)
  assert.equal(startedLink.flowKind, 'link')
  assert.equal(startedLink.state, STATE2)

  // 4. GitHub deep-link callback arrives -> forwards initiating Bearer token to /oauth/exchange -> link succeeds, RT untouched!
  let linkPromise
  const d2 = dispatchOpenClaudeDeepLink(
    cb(`code=${CODE}&state=${STATE2}&profile_hint=${encodeURIComponent(DOGFOOD_ORIGIN)}`),
    { registry: r, authFlows: f, onAuthExchange: (p) => { linkPromise = controller.handleAuthExchange(p) } },
  )
  assert.equal(d2.handled, true)
  const linkExchanged = await linkPromise
  assert.equal(linkExchanged.ok, true)
  assert.equal(linkExchanged.kind, 'link')
  assert.equal(linkExchanged.linked, 'github')
  assert.equal(exchangeRequests[1].headers.authorization, 'Bearer jwt-from-login')
  assert.equal(linkedEvents.length, 1)
  assert.equal(navigated[1], `${DOGFOOD_ORIGIN}/?github_linked=1`)
  assert.equal(await store.get(secureRefreshTokenKey('dogfood-sg', '77', dogfoodUid, DOGFOOD_ORIGIN)), 'RT-FROM-LOGIN')
})

test('Residual #4: main.mjs exports beginNativeOAuthLogin and wires authFlowRegistry + nativeAuthController + deep link', () => {
  const mainPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/main.mjs')
  const src = readFileSync(mainPath, 'utf8')
  assert.match(src, /export async function beginNativeOAuthLogin/)
  assert.match(src, /export function getProfileSessionAccessToken/)
  assert.match(src, /createNativeAuthController/)
  assert.match(src, /dispatchOpenClaudeDeepLink\(raw,\s*\{[\s\S]*authFlows:\s*authFlowRegistry/)
  assert.match(src, /openclaude:native-oauth-begin/)
})

test('createSafeStorageSecureStore: encrypted round-trip, CAS deleteIfEquals, and keys() purge', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'oc-safe-store-'))
  const fakeSafeStorage = {
    encryptString: (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8')
      assert.ok(s.startsWith('ENC:'))
      return s.slice(4)
    },
  }
  const store = createSafeStorageSecureStore({ directory: dir, safeStorage: fakeSafeStorage })
  const k1 = secureRefreshTokenKey('dogfood-sg', '1', 'uid-aaaaaaaa', DOGFOOD_ORIGIN)
  const k2 = secureRefreshTokenKey('prod', '1', BUILTIN_PROD_INSTANCE_UID, PINNED_APP_ORIGIN)
  await store.set(k1, 'V1')
  await store.set(k2, 'V2')
  assert.equal(await store.get(k1), 'V1')
  assert.equal(await store.deleteIfEquals(k1, 'WRONG'), false)
  assert.equal(await store.get(k1), 'V1')
  assert.equal(await store.deleteIfEquals(k1, 'V1'), true)
  assert.equal(await store.get(k1), null)
  assert.deepEqual(await store.keys(), [k2])
})

test('resolveStartUrl honors active registered HTTPS profile in packaged mode and fails closed on non-HTTPS', () => {
  const r = new ProfileOriginRegistry()
  r.register('dogfood', DOGFOOD_ORIGIN)
  r.setActive('dogfood')
  assert.equal(
    resolveStartUrl({ isPackaged: true, devUrl: 'http://localhost:5173/evil', registry: r }),
    `${DOGFOOD_ORIGIN}/`,
  )
  assert.equal(resolveStartUrl({ isPackaged: false, registry: r }), `${DOGFOOD_ORIGIN}/`)

  // Loopback HTTP profile is allowed in dev mode but rejected (fail-closed to PINNED_APP_URL) in packaged mode
  r.register('local-dev', 'http://127.0.0.1:8787')
  r.setActive('local-dev')
  assert.equal(resolveStartUrl({ isPackaged: true, registry: r }), PINNED_APP_URL)
  assert.equal(resolveStartUrl({ isPackaged: false, registry: r }), 'http://127.0.0.1:8787/')
})

test('establishNativeWebSession posts to /api/auth/native/web-session with 3 headers and falls back only on 404', async () => {
  const calls = []
  const okRes = await establishNativeWebSession({
    origin: DOGFOOD_ORIGIN,
    accessToken: 'jwt-abc',
    refreshToken: 'rt-xyz',
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers })
      return { ok: true, status: 200 }
    },
  })
  assert.equal(okRes.ok, true)
  assert.equal(okRes.endpoint, 'native-web-session')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, `${DOGFOOD_ORIGIN}/api/auth/native/web-session`)
  assert.equal(calls[0].headers['x-openclaude-client-mode'], 'native')
  assert.equal(calls[0].headers.authorization, 'Bearer jwt-abc')
  assert.equal(calls[0].headers['x-openclaude-refresh-token'], 'rt-xyz')

  // 404 falls back to legacy /api/auth/session
  const fallbackCalls = []
  const fbRes = await establishNativeWebSession({
    origin: DOGFOOD_ORIGIN,
    accessToken: 'jwt-abc',
    refreshToken: 'rt-xyz',
    fetchImpl: async (url, init) => {
      fallbackCalls.push({ url, headers: init.headers })
      if (url.endsWith('/api/auth/native/web-session')) return { ok: false, status: 404 }
      return { ok: true, status: 200 }
    },
  })
  assert.equal(fbRes.ok, true)
  assert.equal(fbRes.endpoint, 'legacy-session')
  assert.equal(fallbackCalls.length, 2)
  assert.equal(fallbackCalls[1].url, `${DOGFOOD_ORIGIN}/api/auth/session`)

  // 401 does NOT fall back
  const authFailCalls = []
  const failRes = await establishNativeWebSession({
    origin: DOGFOOD_ORIGIN,
    accessToken: 'jwt-bad',
    refreshToken: 'rt-bad',
    fetchImpl: async (url) => {
      authFailCalls.push(url)
      return { ok: false, status: 401 }
    },
  })
  assert.equal(failRes.ok, false)
  assert.equal(authFailCalls.length, 1)
})

test('resolveActiveProductAccessToken prefers native refresh token renewal and falls back to cookie refresh', async () => {
  const r = registry()
  r.setActive('dogfood-sg')
  const uid = r.instanceUidOf('dogfood-sg')
  const store = createMemorySecureStore()
  const key = secureRefreshTokenKey('dogfood-sg', '99', uid, DOGFOOD_ORIGIN)
  await store.set(key, 'RT-INITIAL')

  const nativeRes = await resolveActiveProductAccessToken({
    registry: r,
    profileId: 'dogfood-sg',
    userId: '99',
    secureStore: store,
    nativeFetch: async (url, init) => {
      assert.equal(url, `${DOGFOOD_ORIGIN}/api/auth/refresh`)
      assert.equal(init.headers['x-openclaude-client-mode'], 'native')
      assert.equal(init.headers['x-openclaude-refresh-token'], 'RT-INITIAL')
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'jwt-rotated', refresh_token: 'RT-ROTATED' }),
      }
    },
    sessionFetch: async () => assert.fail('should not fall back to cookie when native succeeds'),
  })
  assert.equal(nativeRes.ok, true)
  assert.equal(nativeRes.channel, 'native')
  assert.equal(nativeRes.accessToken, 'jwt-rotated')
  assert.equal(await store.get(key), 'RT-ROTATED')

  // Without native userId, falls back to cookie session fetch
  const cookieRes = await resolveActiveProductAccessToken({
    registry: r,
    profileId: 'dogfood-sg',
    secureStore: store,
    sessionFetch: async (url) => {
      assert.equal(url, `${DOGFOOD_ORIGIN}/api/auth/refresh`)
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'jwt-cookie' }),
      }
    },
  })
  assert.equal(cookieRes.ok, true)
  assert.equal(cookieRes.channel, 'cookie')
  assert.equal(cookieRes.accessToken, 'jwt-cookie')
})

test('provider=browser: loopback PKCE authorize -> 127.0.0.1 callback -> exchange with exact redirect_uri & auto-close', async () => {
  const r = registry()
  r.setActive('dogfood-sg')
  const dogfoodUid = r.instanceUidOf('dogfood-sg')
  const f = new AuthFlowRegistry({ registry: r })
  const store = createMemorySecureStore()
  const openedUrls = []
  const exchangeBodies = []
  const injectedSessions = []
  const navigated = []
  let focused = 0
  let resolveExchangeDone
  const exchangeDone = new Promise((resolve) => {
    resolveExchangeDone = resolve
  })

  const controller = createNativeAuthController({
    registry: r,
    authFlows: f,
    secureStore: store,
    exchangeCode: exchangeNativeOAuthCode,
    openExternal: (url) => openedUrls.push(url),
    onFocusWindow: () => {
      focused += 1
    },
    onSessionAccessToken: (ex) => {
      injectedSessions.push(ex)
    },
    onNavigate: (url, ex) => {
      navigated.push(url)
      resolveExchangeDone(ex)
    },
    fetchImpl: async (url, init) => {
      assert.equal(url, `${DOGFOOD_ORIGIN}/api/auth/oauth/exchange`)
      const body = JSON.parse(init.body)
      exchangeBodies.push(body)
      return jsonResponse(200, {
        access_token: 'jwt-browser-loopback',
        access_exp: 9999999,
        refresh_token: 'RT-BROWSER-LOOPBACK',
        refresh_exp: 99999999,
        user: { id: '88' },
      })
    },
  })

  try {
    const started = await controller.beginNativeOAuthLogin({ profileId: 'dogfood-sg', provider: 'browser' })
    assert.equal(started.ok, true)
    assert.equal(started.provider, 'browser')
    assert.equal(started.callbackMode, 'loopback')
    assert.match(started.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
    assert.match(started.state, /^nat_[0-9a-f]{32}$/)
    assert.equal(controller.activeLoopbackCount(), 1)

    const authUrl = new URL(openedUrls[0])
    assert.equal(authUrl.origin, DOGFOOD_ORIGIN)
    assert.equal(authUrl.pathname, '/auth/native/authorize')
    assert.equal(authUrl.searchParams.get('client_mode'), 'native')
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(authUrl.searchParams.get('code_challenge')?.length, 43)
    assert.equal(authUrl.searchParams.get('redirect_uri'), started.redirectUri)
    assert.equal(authUrl.searchParams.get('state'), started.state)

    // Browser redirects to loopback callback URL
    const cbRes = await fetch(
      `${started.redirectUri}?code=${CODE}&state=${started.state}&profile_hint=${encodeURIComponent(DOGFOOD_ORIGIN)}`,
    )
    assert.equal(cbRes.status, 200)
    const html = await cbRes.text()
    assert.match(html, /已授权登录从简桌面端，可关闭此标签页/)

    const exchanged = await exchangeDone
    assert.equal(exchanged.ok, true)
    assert.equal(focused, 1)
    assert.equal(exchangeBodies.length, 1)
    assert.equal(exchangeBodies[0].code, CODE)
    assert.equal(exchangeBodies[0].redirect_uri, started.redirectUri)
    assert.equal(injectedSessions[0].accessToken, 'jwt-browser-loopback')
    assert.equal(
      await store.get(secureRefreshTokenKey('dogfood-sg', '88', dogfoodUid, DOGFOOD_ORIGIN)),
      'RT-BROWSER-LOOPBACK',
    )
    assert.equal(navigated[0], `${DOGFOOD_ORIGIN}/?source=native_oauth`)
    assert.equal(controller.activeLoopbackCount(), 0)
  } finally {
    controller.dispose()
    f.dispose()
  }
})

test('provider=browser: falls back to openclaude://auth/callback on loopback bind failure, and deep-link fallback preserves loopback redirect_uri', async () => {
  const r = registry()
  r.setActive('dogfood-sg')
  const f = new AuthFlowRegistry({ registry: r })
  const store = createMemorySecureStore()
  const openedUrls = []
  const exchangeBodies = []

  // Case 1: loopback bind fails -> auto-fallback to openclaude://auth/callback
  const fallbackController = createNativeAuthController({
    registry: r,
    authFlows: f,
    secureStore: store,
    exchangeCode: exchangeNativeOAuthCode,
    startLoopbackServer: async () => {
      throw new Error('EACCES bind failed')
    },
    openExternal: (url) => openedUrls.push(url),
    fetchImpl: async (_url, init) => {
      exchangeBodies.push(JSON.parse(init.body))
      return jsonResponse(200, {
        access_token: 'jwt-fallback',
        refresh_token: 'RT-FALLBACK',
        user: { id: '89' },
      })
    },
  })

  const startedFallback = await fallbackController.beginNativeOAuthLogin({ profileId: 'dogfood-sg' })
  assert.equal(startedFallback.ok, true)
  assert.equal(startedFallback.callbackMode, 'deep-link')
  assert.equal(startedFallback.redirectUri, 'openclaude://auth/callback')
  assert.equal(new URL(openedUrls[0]).searchParams.get('redirect_uri'), 'openclaude://auth/callback')

  let p1
  const d1 = dispatchOpenClaudeDeepLink(
    cb(`code=${CODE}&state=${startedFallback.state}&profile_hint=${encodeURIComponent(DOGFOOD_ORIGIN)}`),
    { registry: r, authFlows: f, onAuthExchange: (p) => { p1 = fallbackController.handleAuthExchange(p) } },
  )
  assert.equal(d1.handled, true)
  const ex1 = await p1
  assert.equal(ex1.ok, true)
  assert.equal(exchangeBodies[0].redirect_uri, 'openclaude://auth/callback')
  fallbackController.dispose()

  // Case 2: loopback started, user clicks "openclaude://auth/callback" fallback button ->
  // exchange MUST still send the original loopback redirect_uri AND close the waiting loopback server
  const deepFallbackController = createNativeAuthController({
    registry: r,
    authFlows: f,
    secureStore: store,
    exchangeCode: exchangeNativeOAuthCode,
    openExternal: () => {},
    fetchImpl: async (_url, init) => {
      exchangeBodies.push(JSON.parse(init.body))
      return jsonResponse(200, {
        access_token: 'jwt-dl-over-lb',
        refresh_token: 'RT-DL-OVER-LB',
        user: { id: '90' },
      })
    },
  })

  try {
    const startedLb = await deepFallbackController.beginNativeOAuthLogin({
      profileId: 'dogfood-sg',
      provider: 'browser',
    })
    assert.equal(startedLb.callbackMode, 'loopback')
    assert.equal(deepFallbackController.activeLoopbackCount(), 1)

    let p2
    const d2 = dispatchOpenClaudeDeepLink(
      cb(`code=${CODE}&state=${startedLb.state}&profile_hint=${encodeURIComponent(DOGFOOD_ORIGIN)}`),
      { registry: r, authFlows: f, onAuthExchange: (p) => { p2 = deepFallbackController.handleAuthExchange(p) } },
    )
    assert.equal(d2.handled, true)
    assert.equal(d2.parsed.redirectUri, startedLb.redirectUri)
    const ex2 = await p2
    assert.equal(ex2.ok, true)
    assert.equal(exchangeBodies[1].redirect_uri, startedLb.redirectUri)
    assert.equal(deepFallbackController.activeLoopbackCount(), 0)
  } finally {
    deepFallbackController.dispose()
    f.dispose()
  }
})

