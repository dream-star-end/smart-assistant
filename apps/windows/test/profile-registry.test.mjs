import assert from 'node:assert/strict'
import test from 'node:test'

import { parseOpenClaudeDeepLink } from '../src/desktop-protocol.mjs'
import {
  exchangeNativeOAuthCode,
  refreshNativeProductAccessToken,
} from '../src/productAccessToken.mjs'
import {
  AUTH_FLOW_TTL_MS,
  AuthFlowRegistry,
  createMemorySecureStore,
  dispatchStorageKey,
  parseSecureRefreshTokenKey,
  profilePartition,
  secureRefreshTokenKey,
  sessionStorageKey,
} from '../src/profileRegistry.mjs'
import {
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

function registry() {
  const r = new ProfileOriginRegistry()
  r.register('dogfood-sg', 'https://v3-dev-sg.example.com')
  return r
}

test('ProfileOriginRegistry: built-in prod pinned origin is default and non-removable', () => {
  const r = new ProfileOriginRegistry()
  assert.equal(PINNED_APP_ORIGIN, 'https://claudeai.chat')
  assert.equal(r.activeOrigin, PINNED_APP_ORIGIN)
  assert.equal(r.activeProfileId, 'prod')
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

test('ProfileOriginRegistry: id/origin conflicts are rejected (no origin shadowing)', () => {
  const r = registry()
  assert.throws(() => r.register('dogfood-sg', 'https://other.example.com'), TypeError)
  assert.throws(() => r.register('clone', 'https://v3-dev-sg.example.com'), TypeError)
  assert.throws(() => r.register('claude-clone', 'https://claudeai.chat'), TypeError)
  assert.equal(r.register('dogfood-sg', 'https://v3-dev-sg.example.com'), 'https://v3-dev-sg.example.com')
})

test('ProfileOriginRegistry: only registered origins are trusted; unknown / lookalike origins are not', () => {
  const r = registry()
  assert.equal(r.profileIdForOrigin('https://v3-dev-sg.example.com/x?y=1'), 'dogfood-sg')
  for (const o of ['https://v3-dev-sg.example.com.evil.test', 'http://v3-dev-sg.example.com', 'https://evil.test', 'https://claudeai.chat.evil.test', 'https://u@v3-dev-sg.example.com']) {
    assert.equal(r.hasOrigin(o), false, o)
  }
  assert.throws(() => r.setActive('nope'), TypeError)
  r.setActive('dogfood-sg')
  assert.equal(r.activeOrigin, 'https://v3-dev-sg.example.com')
  assert.equal(r.unregister('dogfood-sg'), true)
  assert.equal(r.activeProfileId, 'prod', 'removing the active profile falls back to prod')
})

test('security-policy classifiers: unregistered https origin denied by default, registered one allowed', () => {
  const target = 'https://v3-dev-sg.example.com/chat'
  const before = classifyTopLevelNavigation({ windowKind: 'main', currentUrl: 'https://v3-dev-sg.example.com/', targetUrl: target, appOrigin: 'https://v3-dev-sg.example.com' })
  assert.notEqual(before, 'allow')
  assert.equal(isPinnedOrigin(target, 'https://v3-dev-sg.example.com'), false)
  // The process-wide default registry is what the classifiers consult.
  return import('../src/security-policy.mjs').then(({ defaultProfileOriginRegistry }) => {
    defaultProfileOriginRegistry.register('dogfood-policy-test', 'https://v3-dev-sg.example.com')
    try {
      assert.equal(
        classifyTopLevelNavigation({ windowKind: 'main', currentUrl: 'https://v3-dev-sg.example.com/', targetUrl: target, appOrigin: 'https://v3-dev-sg.example.com' }),
        'allow',
      )
      assert.equal(isPinnedOrigin(target, 'https://v3-dev-sg.example.com'), true)
      // prod origin never becomes reachable from the dogfood app origin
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

test('(profileId, userId) storage keys are injective and isolated', () => {
  assert.equal(sessionStorageKey('prod', '42'), 'ocv5_sessions__prod__42')
  assert.equal(dispatchStorageKey('dogfood-sg', '42'), 'ocv5_dispatches__dogfood-sg__42')
  assert.equal(secureRefreshTokenKey('dogfood-sg', '42'), 'openclaude.rt.dogfood-sg.42')
  assert.equal(profilePartition('dogfood-sg'), 'persist:clarvy-dogfood-sg')
  const keys = new Set([
    sessionStorageKey('prod', '42'), sessionStorageKey('dogfood-sg', '42'), sessionStorageKey('prod', '43'),
    secureRefreshTokenKey('prod', '42'), secureRefreshTokenKey('dogfood-sg', '42'), secureRefreshTokenKey('a.b', '42'), secureRefreshTokenKey('a', 'b-42'),
  ])
  assert.equal(keys.size, 7)
  assert.deepEqual(parseSecureRefreshTokenKey(secureRefreshTokenKey('a.b', '42')), { profileId: 'a.b', userId: '42' })
  assert.deepEqual(parseSecureRefreshTokenKey('openclaude.rt.prod.42'), { profileId: 'prod', userId: '42' })
  for (const bad of [['prod', '4.2'], ['prod', '../x'], ['prod', 'a__b'], ['prod', ''], ['a__b', '1'], ['', '1'], ['Prod', '1'], ['prod', 'x'.repeat(65)]]) {
    assert.throws(() => sessionStorageKey(...bad), TypeError, JSON.stringify(bad))
    assert.throws(() => secureRefreshTokenKey(...bad), TypeError, JSON.stringify(bad))
  }
  assert.equal(parseSecureRefreshTokenKey('openclaude.rt.prod'), null)
  assert.equal(parseSecureRefreshTokenKey('other.rt.prod.1'), null)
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

test('auth callback routes by state/profile_hint to the profile that started the login (single use)', () => {
  const { f } = flows()
  f.begin({ profileId: 'dogfood-sg', codeVerifier: VERIFIER })
  const parsed = parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://v3-dev-sg.example.com')}`), { authFlows: f })
  assert.deepEqual(parsed, {
    action: 'auth-exchange', profileId: 'dogfood-sg', origin: 'https://v3-dev-sg.example.com', code: CODE, state: STATE, codeVerifier: VERIFIER,
  })
  // replay: flow consumed
  assert.equal(parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://v3-dev-sg.example.com')}`), { authFlows: f }).action, 'ignore')
  assert.equal(f.pendingCount(), 0)
})

test('auth callback: a hint for ANOTHER profile cannot steal a pending login', () => {
  const { f } = flows()
  f.begin({ profileId: 'dogfood-sg', codeVerifier: VERIFIER })
  const prodHint = parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://claudeai.chat')}`), { authFlows: f })
  assert.deepEqual(prodHint, { action: 'ignore', reason: 'unknown-auth-state' })
  assert.equal(f.pendingCount(), 1, 'rejected callback leaves the real flow intact')
  const unregistered = parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://evil.test')}`), { authFlows: f })
  assert.equal(unregistered.action, 'ignore')
  const noHint = parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}`), { authFlows: f })
  assert.equal(noHint.action, 'ignore', 'untagged flows need a registered profile_hint')
  assert.equal(f.pendingCount(), 1)
})

test('auth callback: state tagged flows (GitHub) bind exactly; mismatching hint/state rejected', () => {
  const { f } = flows()
  const a = f.begin({ profileId: 'dogfood-sg', codeVerifier: VERIFIER })
  f.begin({ profileId: 'prod', codeVerifier: 'p'.repeat(43) })
  assert.equal(f.bindState(a, STATE), true)
  assert.equal(f.bindState(a, 'not-a-state'), false)
  // wrong state → nothing matches, prod's untagged flow does not match a dogfood hint
  assert.equal(parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE2}&profile_hint=${encodeURIComponent('https://v3-dev-sg.example.com')}`), { authFlows: f }).action, 'ignore')
  // right state but hint of another profile
  assert.equal(parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://claudeai.chat')}`), { authFlows: f }).action, 'ignore')
  // right state, no hint → OK
  const ok = parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}`), { authFlows: f })
  assert.equal(ok.profileId, 'dogfood-sg')
})

test('auth callback: expiry, limits and ambiguity', () => {
  const { f, tick } = flows()
  f.begin({ profileId: 'dogfood-sg', codeVerifier: VERIFIER })
  tick(AUTH_FLOW_TTL_MS + 1)
  assert.equal(parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://v3-dev-sg.example.com')}`), { authFlows: f }).action, 'ignore')
  // restarting a login supersedes the previous untagged attempt for the same profile
  f.begin({ profileId: 'prod', codeVerifier: 'p'.repeat(43) })
  f.begin({ profileId: 'prod', codeVerifier: 'q'.repeat(43) })
  assert.equal(f.pendingCount(), 1)
  const routed = parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}&profile_hint=${encodeURIComponent('https://claudeai.chat')}`), { authFlows: f })
  assert.equal(routed.codeVerifier, 'q'.repeat(43))
  assert.throws(() => f.begin({ profileId: 'nope', codeVerifier: VERIFIER }), TypeError)
  assert.throws(() => f.begin({ profileId: 'prod', codeVerifier: 'short' }), TypeError)
})

test('auth callback: strict deep-link shape (no routing without authFlows, bad keys/values ignored)', () => {
  const { f } = flows()
  f.begin({ profileId: 'prod', codeVerifier: VERIFIER })
  const hint = encodeURIComponent('https://claudeai.chat')
  assert.deepEqual(parseOpenClaudeDeepLink(cb(`code=${CODE}&state=${STATE}`)), { action: 'ignore', reason: 'no-auth-flow' })
  const bad = [
    `code=${CODE}`, `state=${STATE}`, `code=${CODE}&state=${STATE}&extra=1`, `code=${CODE}&code=${CODE}&state=${STATE}`,
    `code=short&state=${STATE}`, `code=${CODE}!&state=${STATE}`, `code=${CODE}&state=${STATE.toUpperCase()}`, `code=${CODE}&state=hex${'a'.repeat(32)}`,
    `code=${CODE}&state=${STATE}&profile_hint=`, `code=${CODE}&state=${STATE}&profile_hint=${'x'.repeat(300)}`, `code=${CODE}&error=denied&state=${STATE}`,
    `error=Denied!&state=${STATE}`,
  ]
  for (const q of bad) assert.equal(parseOpenClaudeDeepLink(cb(q), { authFlows: f }).action, 'ignore', q)
  for (const raw of [
    `openclaude://auth/callback#frag?code=${CODE}&state=${STATE}`, `openclaude://auth:99/callback?code=${CODE}&state=${STATE}`,
    `openclaude://auth/callback/extra?code=${CODE}&state=${STATE}`, `openclaude://auth/other?code=${CODE}&state=${STATE}`,
    `openclaude://user:pw@auth/callback?code=${CODE}&state=${STATE}`, `https://auth/callback?code=${CODE}&state=${STATE}`,
    `openclaude://evil/callback?code=${CODE}&state=${STATE}`, `openclaude://auth/callback?code=${CODE}&state=${STATE}\n`,
  ]) assert.equal(parseOpenClaudeDeepLink(raw, { authFlows: f }).action, 'ignore', raw)
  assert.equal(f.pendingCount(), 1, 'no malformed link consumed the flow')
  const err = parseOpenClaudeDeepLink(cb(`error=denied&state=${STATE}&x=1`), { authFlows: f })
  assert.equal(err.action, 'ignore')
  const e2 = parseOpenClaudeDeepLink(cb(`error=denied&state=${STATE}&profile_hint=${hint}`), { authFlows: f })
  assert.deepEqual(e2, { action: 'ignore', reason: 'invalid-query' }, 'error links carry no profile_hint')
  const e3 = parseOpenClaudeDeepLink(cb(`error=denied&state=${STATE}`), { authFlows: f })
  assert.equal(e3.action, 'ignore', 'error link cannot route an untagged flow without a hint')
})

test('enroll deep link and legacy callers are unchanged', () => {
  const enroll = `openclaude://enroll/callback?enrollment_id=3f2c1d9e-8a4b-4c6d-9e1f-0a1b2c3d4e5f&code=${'a'.repeat(64)}`
  assert.equal(parseOpenClaudeDeepLink(enroll).action, 'enroll-callback')
  assert.equal(parseOpenClaudeDeepLink('openclaude://evil').action, 'ignore')
})

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, async json() { return body } }
}

test('native refresh: header-only transport, rotation persisted under the (profileId,userId) key, redirect refused', async () => {
  const r = registry()
  const store = createMemorySecureStore()
  await store.set(secureRefreshTokenKey('dogfood-sg', '42'), 'OLD')
  await store.set(secureRefreshTokenKey('prod', '42'), 'PROD-OLD')
  const calls = []
  const result = await refreshNativeProductAccessToken({
    registry: r, profileId: 'dogfood-sg', userId: '42', secureStore: store,
    fetchImpl: async (url, init) => { calls.push({ url, init }); return jsonResponse(200, { access_token: 'jwt', access_exp: 9, refresh_token: 'NEW', refresh_exp: 99 }) },
  })
  assert.equal(result.ok, true)
  assert.equal(calls[0].url, 'https://v3-dev-sg.example.com/api/auth/refresh')
  assert.equal(calls[0].init.headers['x-openclaude-refresh-token'], 'OLD')
  assert.equal(calls[0].init.headers['x-openclaude-client-mode'], 'native')
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(calls[0].init.body, undefined, 'token never in body/URL')
  assert.equal(await store.get(secureRefreshTokenKey('dogfood-sg', '42')), 'NEW')
  assert.equal(await store.get(secureRefreshTokenKey('prod', '42')), 'PROD-OLD', 'other profile untouched')
})

test('native refresh: unknown profile, missing token, 401 clears, malformed response fails closed', async () => {
  const r = registry()
  const store = createMemorySecureStore()
  const never = async () => { throw new Error('must not fetch') }
  assert.deepEqual(await refreshNativeProductAccessToken({ registry: r, profileId: 'ghost', userId: '1', secureStore: store, fetchImpl: never }), { ok: false, error: 'unknown-profile' })
  assert.deepEqual(await refreshNativeProductAccessToken({ registry: r, profileId: 'prod', userId: '1', secureStore: store, fetchImpl: never }), { ok: false, error: 'no-refresh-token' })
  await store.set(secureRefreshTokenKey('prod', '1'), 'T')
  const rej = await refreshNativeProductAccessToken({ registry: r, profileId: 'prod', userId: '1', secureStore: store, fetchImpl: async () => jsonResponse(401, {}) })
  assert.equal(rej.status, 401)
  assert.equal(await store.get(secureRefreshTokenKey('prod', '1')), null)
  await store.set(secureRefreshTokenKey('prod', '1'), 'T')
  const noRotate = await refreshNativeProductAccessToken({ registry: r, profileId: 'prod', userId: '1', secureStore: store, fetchImpl: async () => jsonResponse(200, { access_token: 'x' }) })
  assert.deepEqual(noRotate, { ok: false, error: 'missing-refresh-token' })
})

test('native exchange stores the refresh token under the profile that started the login', async () => {
  const r = registry()
  const store = createMemorySecureStore()
  const calls = []
  const result = await exchangeNativeOAuthCode({
    registry: r, profileId: 'dogfood-sg', code: CODE, codeVerifier: VERIFIER,
    device: { deviceId: '3f2c1d9e-8a4b-4c6d-9e1f-0a1b2c3d4e5f', publicKey: 'PK' }, secureStore: store,
    fetchImpl: async (url, init) => { calls.push({ url, init }); return jsonResponse(200, { access_token: 'jwt', refresh_token: 'RT', user: { id: 77 } }) },
  })
  assert.equal(result.ok, true)
  assert.equal(result.userId, '77')
  assert.equal(calls[0].url, 'https://v3-dev-sg.example.com/api/auth/oauth/exchange')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    code: CODE, code_verifier: VERIFIER, redirect_uri: 'openclaude://auth/callback',
    device_id: '3f2c1d9e-8a4b-4c6d-9e1f-0a1b2c3d4e5f', device_public_key: 'PK',
  })
  assert.equal(await store.get(secureRefreshTokenKey('dogfood-sg', '77')), 'RT')
  assert.equal(store._size(), 1)
  const bad = await exchangeNativeOAuthCode({ registry: r, profileId: 'dogfood-sg', code: CODE, codeVerifier: VERIFIER, secureStore: store, fetchImpl: async () => jsonResponse(200, { access_token: 'a', refresh_token: 'b', user: { id: '../../x' } }) })
  assert.equal(bad.ok, false, 'a hostile user id cannot forge a storage key')
})
