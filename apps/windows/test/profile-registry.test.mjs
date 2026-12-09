import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  dispatchOpenClaudeDeepLink,
  parseOpenClaudeDeepLink,
} from '../src/desktop-protocol.mjs'
import {
  exchangeNativeOAuthCode,
  refreshNativeProductAccessToken,
} from '../src/productAccessToken.mjs'
import {
  AUTH_FLOW_TTL_MS,
  AuthFlowRegistry,
  bindProfileCredentialCleanup,
  createMemorySecureStore,
  createSafeStorageSecureStore,
  dispatchStorageKey,
  parseSecureRefreshTokenKey,
  profilePartition,
  purgeProfileCredentials,
  resolveProductPartition,
  secureRefreshTokenKey,
  sessionStorageKey,
} from '../src/profileRegistry.mjs'
import {
  BUILTIN_PROD_INSTANCE_UID,
  PINNED_APP_ORIGIN,
  ProfileOriginRegistry,
  classifyTopLevelNavigation,
  isPinnedOrigin,
  validateProfileOrigin,
} from '../src/security-policy.mjs'

const VERIFIER = 'v'.repeat(43)
const CODE = 'C'.repeat(43)
const STATE = `nat_${'a'.repeat(32)}`
const STATE2 = `nat_${'b'.repeat(32)}`
const STATE3 = `nat_${'c'.repeat(32)}`

function registry() {
  const r = new ProfileOriginRegistry()
  r.register('dogfood-sg', 'https://v3-dev-sg.example.com')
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
  assert.throws(() => r.register('clone', 'https://v3-dev-sg.example.com'), TypeError)
  assert.throws(() => r.register('claude-clone', 'https://claudeai.chat'), TypeError)
  assert.equal(r.register('dogfood-sg', 'https://v3-dev-sg.example.com'), 'https://v3-dev-sg.example.com')
})

test('Finding #6: deleting and recreating same profileId with different origin mints new instanceUid, purges old credentials & pending flows', async () => {
  const r = new ProfileOriginRegistry()
  const store = createMemorySecureStore()
  bindProfileCredentialCleanup(r, store)
  const f = new AuthFlowRegistry({ registry: r })

  r.register('team', 'https://old-team.example.com')
  const oldUid = r.instanceUidOf('team')
  assert.ok(oldUid)
  const oldKey = secureRefreshTokenKey('team', '42', oldUid)
  await store.set(oldKey, 'OLD-ORIGIN-SECRET-RT')
  f.begin({ profileId: 'team', state: STATE, codeVerifier: VERIFIER })
  assert.equal(f.pendingCount(), 1)

  // Unregister deletes profile, purges pending flows synchronously, and triggers async credential purge
  assert.equal(r.unregister('team'), true)
  assert.equal(f.pendingCount(), 0, 'pending auth flows purged on profile removal')
  await purgeProfileCredentials(store, { profileId: 'team', instanceUid: oldUid })
  assert.equal(await store.get(oldKey), null, 'credentials purged on profile removal')

  // Re-register SAME profileId with a NEW origin
  r.register('team', 'https://evil-new-team.example.com')
  const newUid = r.instanceUidOf('team')
  assert.notEqual(newUid, oldUid, 'new registration MUST get a distinct non-reusable instanceUid')
  assert.throws(() => r.register('other', 'https://other.example.com', { instanceUid: oldUid }), TypeError, 'old instanceUid cannot be reused')

  // Even if an attacker somehow kept the old key in store, the new profile CANNOT read it
  await store.set(oldKey, 'STALE-SECRET')
  let fetched = 0
  const res = await refreshNativeProductAccessToken({
    registry: r,
    profileId: 'team',
    userId: '42',
    secureStore: store,
    fetchImpl: async () => { fetched++; return jsonResponse(200, {}) },
  })
  assert.deepEqual(res, { ok: false, error: 'no-refresh-token' })
  assert.equal(fetched, 0, 'old refresh token NEVER sent to new origin')

  // Partition isolation also changes with instanceUid
  assert.notEqual(profilePartition('team', oldUid), profilePartition('team', newUid))
  r.setActive('team')
  assert.equal(resolveProductPartition(r, 'persist:clarvy-product'), profilePartition('team', newUid))
  r.setActive('prod')
  assert.equal(resolveProductPartition(r, 'persist:clarvy-product'), 'persist:clarvy-product')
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
  const rtKeys = new Set(pairs.map(([p, u]) => secureRefreshTokenKey(p, u, uid)))
  assert.equal(sessKeys.size, pairs.length, 'sessionStorageKey must be collision-free')
  assert.equal(dispKeys.size, pairs.length, 'dispatchStorageKey must be collision-free')
  assert.equal(rtKeys.size, pairs.length, 'secureRefreshTokenKey must be collision-free')

  for (const [p, u] of pairs) {
    assert.deepEqual(parseSecureRefreshTokenKey(secureRefreshTokenKey(p, u, uid)), { profileId: p, instanceUid: uid, userId: u })
  }
  assert.notEqual(secureRefreshTokenKey('a_', '1', uid), secureRefreshTokenKey('a', '_1', uid))
  assert.notEqual(sessionStorageKey('a_', '1'), sessionStorageKey('a', '_1'))
  assert.notEqual(dispatchStorageKey('a_', '1'), dispatchStorageKey('a', '_1'))

  // Invalid inputs & trailing garbage rejected
  for (const bad of [['prod', '4.2'], ['prod', '../x'], ['prod', 'a__b'], ['prod', ''], ['a__b', '1'], ['', '1'], ['Prod', '1'], ['prod', 'x'.repeat(65)]]) {
    assert.throws(() => sessionStorageKey(...bad), TypeError, JSON.stringify(bad))
    assert.throws(() => secureRefreshTokenKey(bad[0], bad[1], uid), TypeError, JSON.stringify(bad))
  }
  assert.throws(() => secureRefreshTokenKey('prod', '1', undefined), TypeError, 'instanceUid is required')
  assert.equal(parseSecureRefreshTokenKey(`${secureRefreshTokenKey('prod', '1', uid)}|extra`), null)
  assert.equal(parseSecureRefreshTokenKey('openclaude.rt.prod.1'), null)
  assert.equal(parseSecureRefreshTokenKey('other.rt|4:prod|8:uid12345|1:1'), null)
})

test('security-policy classifiers: unregistered https origin denied by default, registered one allowed', () => {
  const target = 'https://v3-dev-sg.example.com/chat'
  const before = classifyTopLevelNavigation({ windowKind: 'main', currentUrl: 'https://v3-dev-sg.example.com/', targetUrl: target, appOrigin: 'https://v3-dev-sg.example.com' })
  assert.notEqual(before, 'allow')
  assert.equal(isPinnedOrigin(target, 'https://v3-dev-sg.example.com'), false)
  return import('../src/security-policy.mjs').then(({ defaultProfileOriginRegistry }) => {
    defaultProfileOriginRegistry.register('dogfood-policy-test', 'https://v3-dev-sg.example.com')
    try {
      assert.equal(
        classifyTopLevelNavigation({ windowKind: 'main', currentUrl: 'https://v3-dev-sg.example.com/', targetUrl: target, appOrigin: 'https://v3-dev-sg.example.com' }),
        'allow',
      )
      assert.equal(isPinnedOrigin(target, 'https://v3-dev-sg.example.com'), true)
      assert.notEqual(
        classifyTopLevelNavigation({ windowKind: 'main', currentUrl: 'https://v3-dev-sg.example.com/', targetUrl: 'https://claudeai.chat/', appOrigin: 'https://v3-dev-sg.example.com' }),
        'allow',
      )
    } finally {
      defaultProfileOriginRegistry.unregister('dogfood-policy-test')
    }
    assert.equal(isPinnedOrigin(target, 'https://v3-dev-sg.example.com'), false)
  })
})

test('deep link open: default stays PINNED, follows the ACTIVE registered profile, rejects cross-origin', () => {
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://open?path=/chat/1'), { action: 'open', targetUrl: 'https://claudeai.chat/chat/1' })
  const r = registry()
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://open?path=/chat/1', { registry: r }), { action: 'open', targetUrl: 'https://claudeai.chat/chat/1' })
  r.setActive('dogfood-sg')
  assert.deepEqual(parseOpenClaudeDeepLink('openclaude://open?path=/chat/1', { registry: r }), { action: 'open', targetUrl: 'https://v3-dev-sg.example.com/chat/1' })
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

  // 1. Unknown state + legitimate profile_hint → REJECTED, ZERO flows consumed!
  const unknownState = parseOpenClaudeDeepLink(
    cb(`code=${CODE}&state=${STATE3}&profile_hint=${encodeURIComponent('https://v3-dev-sg.example.com')}`),
    { authFlows: f },
  )
  assert.deepEqual(unknownState, { action: 'ignore', reason: 'unknown-auth-state' })
  assert.equal(f.pendingCount(), 2, 'unknown state MUST NOT consume any pending flow')

  // 2. Known state + WRONG profile_hint (cross-profile swap) → REJECTED, ZERO flows consumed!
  const wrongHint = parseOpenClaudeDeepLink(
    cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://claudeai.chat')}`),
    { authFlows: f },
  )
  assert.deepEqual(wrongHint, { action: 'ignore', reason: 'unknown-auth-state' })
  assert.equal(f.pendingCount(), 2, 'mismatched triad MUST NOT consume any pending flow')

  // 3. Known state + missing profile_hint on auth-exchange → REJECTED, ZERO flows consumed!
  const missingHint = parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}`), { authFlows: f })
  assert.deepEqual(missingHint, { action: 'ignore', reason: 'invalid-query' })
  assert.equal(f.pendingCount(), 2)

  // 4. Exact (state, profileId, origin) match → ACCEPTED and consumed once!
  const ok = parseOpenClaudeDeepLink(
    cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://v3-dev-sg.example.com')}`),
    { authFlows: f },
  )
  assert.deepEqual(ok, {
    action: 'auth-exchange',
    profileId: 'dogfood-sg',
    instanceUid: dogfoodUid,
    origin: 'https://v3-dev-sg.example.com',
    code: CODE,
    state: STATE,
    codeVerifier: VERIFIER,
  })
  assert.equal(f.pendingCount(), 1)

  // 5. Replay fails
  assert.equal(
    parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://v3-dev-sg.example.com')}`), { authFlows: f }).action,
    'ignore',
  )
})

test('auth callback: expiry, duplicate state, error callbacks and malformed inputs', () => {
  const { f, tick } = flows()
  f.begin({ profileId: 'dogfood-sg', state: STATE, codeVerifier: VERIFIER })
  assert.throws(() => f.begin({ profileId: 'dogfood-sg', state: STATE, codeVerifier: VERIFIER }), TypeError, 'duplicate state rejected')
  assert.throws(() => f.begin({ profileId: 'dogfood-sg', state: 'bad-state', codeVerifier: VERIFIER }), TypeError)
  assert.throws(() => f.begin({ profileId: 'nope', state: STATE2, codeVerifier: VERIFIER }), TypeError)
  assert.throws(() => f.begin({ profileId: 'prod', state: STATE2, codeVerifier: 'short' }), TypeError)

  tick(AUTH_FLOW_TTL_MS + 1)
  assert.equal(
    parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://v3-dev-sg.example.com')}`), { authFlows: f }).action,
    'ignore',
  )

  // Error callback with exact bound state succeeds (with or without matching profile_hint)
  f.begin({ profileId: 'prod', state: STATE2, codeVerifier: VERIFIER })
  const badHintErr = parseOpenClaudeDeepLink(
    cb(`error=denied&state=${STATE2}&profile_hint=${encodeURIComponent('https://v3-dev-sg.example.com')}`),
    { authFlows: f },
  )
  assert.equal(badHintErr.action, 'ignore', 'mismatched profile_hint on error callback is rejected without consuming')
  assert.equal(f.pendingCount(), 1)
  const goodErr = parseOpenClaudeDeepLink(
    cb(`error=denied&state=${STATE2}&profile_hint=${encodeURIComponent('https://claudeai.chat')}`),
    { authFlows: f },
  )
  assert.equal(goodErr.action, 'auth-callback-error')
  assert.equal(goodErr.profileId, 'prod')
  assert.equal(goodErr.error, 'denied')
})

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, async json() { return body } }
}

test('Finding #8: concurrent native refreshes serialize & 401 REFRESH_RACE / stale 401 never wipe newer rotated tokens', async () => {
  const r = registry()
  const uid = r.instanceUidOf('dogfood-sg')
  const key = secureRefreshTokenKey('dogfood-sg', '42', uid)
  const store = createMemorySecureStore()
  await store.set(key, 'RT-1')

  // 1. Two concurrent refreshes serialize: call 2 waits for call 1 and sends RT-2 (NOT RT-1!)
  const sentTokens = []
  let callNum = 0
  const [res1, res2] = await Promise.all([
    refreshNativeProductAccessToken({
      registry: r, profileId: 'dogfood-sg', userId: '42', secureStore: store,
      fetchImpl: async (_url, init) => {
        sentTokens.push(init.headers['x-openclaude-refresh-token'])
        const n = ++callNum
        await new Promise((resolve) => setTimeout(resolve, 20))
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
  assert.equal(res1.ok, true)
  assert.equal(res2.ok, true)
  assert.deepEqual(sentTokens, ['RT-1', 'RT-2'], 'second call MUST wait and use rotated RT-2')
  assert.equal(await store.get(key), 'RT-3')

  // 2. 401 REFRESH_RACE MUST NOT delete the stored refresh token
  const raceRes = await refreshNativeProductAccessToken({
    registry: r, profileId: 'dogfood-sg', userId: '42', secureStore: store,
    fetchImpl: async () => jsonResponse(401, { error: { code: 'REFRESH_RACE' } }),
  })
  assert.equal(raceRes.ok, false)
  assert.equal(raceRes.retryable, true)
  assert.equal(await store.get(key), 'RT-3', 'REFRESH_RACE must preserve stored token')

  // 3. Stale 401 INVALID_REFRESH MUST NOT delete if store was updated concurrently to RT-4 (CAS check)
  const staleRes = await refreshNativeProductAccessToken({
    registry: r, profileId: 'dogfood-sg', userId: '42', secureStore: store,
    fetchImpl: async () => {
      await store.set(key, 'RT-4') // simulate another writer persisting a newer token
      return jsonResponse(401, { error: { code: 'INVALID_REFRESH' } })
    },
  })
  assert.equal(staleRes.ok, false)
  assert.equal(await store.get(key), 'RT-4', 'CAS delete must not wipe a newer token')

  // 4. Terminal 401 INVALID_REFRESH when token is unchanged DOES clear it
  const terminalRes = await refreshNativeProductAccessToken({
    registry: r, profileId: 'dogfood-sg', userId: '42', secureStore: store,
    fetchImpl: async () => jsonResponse(401, { error: { code: 'INVALID_REFRESH' } }),
  })
  assert.equal(terminalRes.ok, false)
  assert.equal(await store.get(key), null, 'terminal revocation clears unchanged token')
})

test('Finding #4: dispatchOpenClaudeDeepLink + exchangeNativeOAuthCode handle BOTH session login and GitHub link terminal states', async () => {
  const r = registry()
  const dogfoodUid = r.instanceUidOf('dogfood-sg')
  const f = new AuthFlowRegistry({ registry: r })
  const store = createMemorySecureStore()

  // 1. Session login deep link -> routed -> exchanged -> persisted under (profileId, instanceUid, userId)
  f.begin({ profileId: 'dogfood-sg', state: STATE, codeVerifier: VERIFIER })
  let captured = null
  const d1 = dispatchOpenClaudeDeepLink(
    cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://v3-dev-sg.example.com')}`),
    { registry: r, authFlows: f, onAuthExchange: (p) => { captured = p } },
  )
  assert.equal(d1.handled, true)
  assert.equal(captured.profileId, 'dogfood-sg')
  const sessionRes = await exchangeNativeOAuthCode({
    registry: r,
    profileId: captured.profileId,
    instanceUid: captured.instanceUid,
    code: captured.code,
    codeVerifier: captured.codeVerifier,
    secureStore: store,
    fetchImpl: async () => jsonResponse(200, { access_token: 'jwt-login', refresh_token: 'RT-LOGIN', user: { id: 77 } }),
  })
  assert.equal(sessionRes.ok, true)
  assert.equal(sessionRes.kind, 'session')
  assert.equal(await store.get(secureRefreshTokenKey('dogfood-sg', '77', dogfoodUid)), 'RT-LOGIN')

  // 2. GitHub account link terminal state `{ linked: 'github', user: { id: '77' } }` succeeds and preserves existing RT!
  f.begin({ profileId: 'dogfood-sg', state: STATE2, codeVerifier: VERIFIER })
  let linkCaptured = null
  const d2 = dispatchOpenClaudeDeepLink(
    cb(`code=${CODE}&state=${STATE2}&profile_hint=${encodeURIComponent('https://v3-dev-sg.example.com')}`),
    { registry: r, authFlows: f, onAuthExchange: (p) => { linkCaptured = p } },
  )
  assert.equal(d2.handled, true)
  let sentAuth = ''
  const linkRes = await exchangeNativeOAuthCode({
    registry: r,
    profileId: linkCaptured.profileId,
    instanceUid: linkCaptured.instanceUid,
    code: linkCaptured.code,
    codeVerifier: linkCaptured.codeVerifier,
    accessToken: 'jwt-login',
    secureStore: store,
    fetchImpl: async (_u, init) => {
      sentAuth = init.headers.authorization
      return jsonResponse(200, { linked: 'github', user: { id: '77' } })
    },
  })
  assert.equal(sentAuth, 'Bearer jwt-login')
  assert.equal(linkRes.ok, true)
  assert.equal(linkRes.kind, 'link')
  assert.equal(linkRes.linked, 'github')
  assert.equal(linkRes.userId, '77')
  assert.equal(await store.get(secureRefreshTokenKey('dogfood-sg', '77', dogfoodUid)), 'RT-LOGIN', 'link exchange must not clobber refresh token')

  // 3. Hostile user id in session login fails closed
  const bad = await exchangeNativeOAuthCode({
    registry: r, profileId: 'dogfood-sg', code: CODE, codeVerifier: VERIFIER, secureStore: store,
    fetchImpl: async () => jsonResponse(200, { access_token: 'a', refresh_token: 'b', user: { id: '../../x' } }),
  })
  assert.equal(bad.ok, false)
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
  const k1 = secureRefreshTokenKey('dogfood-sg', '1', 'uid-aaaaaaaa')
  const k2 = secureRefreshTokenKey('prod', '1', BUILTIN_PROD_INSTANCE_UID)
  await store.set(k1, 'V1')
  await store.set(k2, 'V2')
  assert.equal(await store.get(k1), 'V1')
  assert.equal(await store.deleteIfEquals(k1, 'WRONG'), false)
  assert.equal(await store.get(k1), 'V1')
  assert.equal(await store.deleteIfEquals(k1, 'V1'), true)
  assert.equal(await store.get(k1), null)
  assert.deepEqual(await store.keys(), [k2])
})
