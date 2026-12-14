/**
 * OCV5-1168 native PKCE + Deep Link channel:
 *  - strict canonical 43-char S256 code_challenge validation (Finding #10)
 *  - deferred GitHub account link persistence ONLY after PKCE + caller auth in /exchange (Finding #1 P0)
 *  - unconditional active refresh family verification in /exchange even without device binding (Finding #3)
 *  - linuxdo/github native callbacks, and guarantee that Web flows are unchanged
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { describe, test } from 'node:test'
import type { Pool } from 'pg'
import type { exchangeGithubOAuth } from '../auth/github.js'
import type { exchangeLinuxdoOAuth } from '../auth/linuxdo.js'
import {
  NATIVE_REDIRECT_URI, buildNativeCallbackUrl, buildNativeErrorUrl, consumeNativeAuthCode,
  isAllowedNativeRedirectUri, isNativeClientMode, isValidCodeChallenge, issueNativeAuthCode,
  nativeStartParamsFromQuery, validateNativeStartParams, verifyPkceS256,
} from '../auth/nativeAuth.js'
import { consumeOAuthPendingState } from '../auth/oauthPendingStore.js'
import { handleGithubCallback, handleGithubStart } from '../http/oauthGithub.js'
import { handleLinuxdoCallback, handleLinuxdoStart } from '../http/oauthLinuxdo.js'
import { handleOAuthExchange } from '../http/routes/authRoutes.js'
import { signAccess } from '../auth/jwt.js'
import {
  JWT_SECRET, TEST_KMS_KEY, makeCtx, makeDeps, makeDeviceKey, makeFakeDb, makeReq, makeRes,
} from './helpers/nativeAuthFakes.js'

process.env.LINUXDO_CLIENT_ID = 'ld_client'
process.env.LINUXDO_CLIENT_SECRET = 'ld_secret'
process.env.LINUXDO_REDIRECT_URI = 'https://srv.example/api/auth/linuxdo/callback'
process.env.GITHUB_OAUTH_CLIENT_ID = 'gh_client'
process.env.GITHUB_OAUTH_CLIENT_SECRET = 'gh_secret'
process.env.GITHUB_OAUTH_REDIRECT_URI = 'https://srv.example/api/auth/github/callback'

const verifier = randomBytes(32).toString('base64url') // 43 chars
const challenge = createHash('sha256').update(verifier).digest('base64url')
const RAW_RT = 'R'.repeat(43)
const RAW_RT_HASH = createHash('sha256').update(Buffer.from(RAW_RT, 'base64url')).digest('hex')
const nativeQuery = (extra = '') =>
  `client_mode=native&code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=${encodeURIComponent(NATIVE_REDIRECT_URI)}${extra}`

function seedActiveSession(db: ReturnType<typeof makeFakeDb>, userId = '55', role = 'user', status = 'active') {
  db.users.set(userId, { role, status })
  db.families.push({
    userId,
    familyId: 'ec73b85d-f9ec-4d3b-b878-36c6754e6aa7',
    sessionId: '91',
    role,
    live: true,
    rawTokenHash: RAW_RT_HASH,
  })
}

describe('PKCE primitives & strict S256 challenge validation (Finding #10)', () => {
  test('RFC 7636 appendix B vector verifies; wrong verifier / malformed verifier do not', () => {
    const v = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    const c = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    assert.equal(verifyPkceS256(v, c), true)
    assert.equal(verifyPkceS256(`${v.slice(0, -1)}A`, c), false)
    assert.equal(verifyPkceS256('short', c), false)
    assert.equal(verifyPkceS256(`${v}!`, c), false)
    assert.equal(verifyPkceS256(undefined, c), false)
  })

  test('S256 code_challenge MUST be canonical 43-char base64url (rejects >43 chars & illegal trailing bits)', () => {
    assert.equal(isValidCodeChallenge(challenge), true)
    // 43 chars ending in 'B' (0b000001) has non-zero lower 2 trailing bits → non-canonical for 32 bytes!
    assert.equal(isValidCodeChallenge(`${'A'.repeat(42)}B`), false)
    assert.equal(isValidCodeChallenge(`${'A'.repeat(42)}C`), false)
    assert.equal(isValidCodeChallenge(`${'A'.repeat(42)}D`), false)
    assert.equal(isValidCodeChallenge(`${'A'.repeat(42)}A`), true)
    // Wrong lengths (including 44..128 which are not valid SHA-256 base64url)
    assert.equal(isValidCodeChallenge('A'.repeat(42)), false)
    assert.equal(isValidCodeChallenge('A'.repeat(44)), false)
    assert.equal(isValidCodeChallenge('A'.repeat(64)), false)
    assert.equal(isValidCodeChallenge('A'.repeat(128)), false)
  })

  test('start params: only S256 + canonical 43-char challenge + exact deep link', () => {
    const ok = validateNativeStartParams({ code_challenge: challenge, code_challenge_method: 'S256', redirect_uri: NATIVE_REDIRECT_URI })
    assert.equal(ok.redirectUri, NATIVE_REDIRECT_URI)
    const bad = [
      { code_challenge: challenge, code_challenge_method: 'plain', redirect_uri: NATIVE_REDIRECT_URI },
      { code_challenge: challenge, code_challenge_method: 's256', redirect_uri: NATIVE_REDIRECT_URI },
      { code_challenge: challenge, redirect_uri: NATIVE_REDIRECT_URI },
      { code_challenge: 'A'.repeat(42), code_challenge_method: 'S256', redirect_uri: NATIVE_REDIRECT_URI },
      { code_challenge: 'A'.repeat(44), code_challenge_method: 'S256', redirect_uri: NATIVE_REDIRECT_URI },
      { code_challenge: `${'A'.repeat(42)}B`, code_challenge_method: 'S256', redirect_uri: NATIVE_REDIRECT_URI },
      { code_challenge: `${'A'.repeat(42)}=`, code_challenge_method: 'S256', redirect_uri: NATIVE_REDIRECT_URI },
      ...[
        'openclaude://auth/callback/', 'openclaude://auth/callback?x=1', 'openclaude://auth/callback/../x', 'openclaude://auth/callbackx',
        'OpenClaude://auth/callback', 'https://evil.example/cb', 'https://srv.example/api/auth/callback', 'javascript:alert(1)',
        'openclaude://open?path=/', ' openclaude://auth/callback', '', undefined,
      ].map((redirect_uri) => ({ code_challenge: challenge, code_challenge_method: 'S256', redirect_uri })),
    ]
    for (const input of bad) {
      assert.throws(() => validateNativeStartParams(input), (e: unknown) => (e as { status?: number }).status === 400, JSON.stringify(input))
    }
  })

  test('duplicate query params are ambiguous → rejected', () => {
    const q = new URLSearchParams(nativeQuery(`&redirect_uri=${encodeURIComponent('https://evil.example')}`))
    assert.throws(() => nativeStartParamsFromQuery(q), (e: unknown) => (e as { status?: number }).status === 400)
  })

  test('native mode only via explicit header / body.client_mode', () => {
    assert.equal(isNativeClientMode(makeReq({})), false)
    assert.equal(isNativeClientMode(makeReq({ headers: { 'X-OpenClaude-Client-Mode': 'native' } })), true)
    assert.equal(isNativeClientMode(makeReq({ headers: { 'X-OpenClaude-Client-Mode': 'web' } })), false)
    assert.equal(isNativeClientMode(makeReq({}), { client_mode: 'native' }), true)
    assert.equal(isNativeClientMode(makeReq({}), { client_mode: 'Native' }), false)
    assert.equal(isNativeClientMode(makeReq({}), null), false)
  })

  test('auth_code: single use, stored only as hash, expiry and malformed codes fail', async () => {
    const db = makeFakeDb()
    const payload = { provider: 'linuxdo' as const, kind: 'link' as const, userId: '9', codeChallenge: challenge, redirectUri: NATIVE_REDIRECT_URI }
    const code = await issueNativeAuthCode(payload, { runner: db.runner, key: TEST_KMS_KEY })
    assert.match(code, /^[A-Za-z0-9_-]{43}$/)
    for (const key of db.pending.keys()) assert.ok(!key.includes(code) && /^[a-f0-9]{64}$/.test(key))
    for (const row of db.pending.values()) assert.ok(!row.payload.includes(challenge), 'payload is encrypted')
    const first = await consumeNativeAuthCode(code, { runner: db.runner, key: TEST_KMS_KEY })
    assert.equal(first?.userId, '9')
    assert.equal(first?.codeChallenge, challenge)
    assert.equal(await consumeNativeAuthCode(code, { runner: db.runner, key: TEST_KMS_KEY }), null, 'replay')
    const expired = await issueNativeAuthCode(payload, { runner: db.runner, key: TEST_KMS_KEY, now: () => Date.now() - 120_000 })
    assert.equal(await consumeNativeAuthCode(expired, { runner: db.runner, key: TEST_KMS_KEY }), null, 'expired (TTL 60s)')
    for (const bad of ['', 'x', 'a'.repeat(44), `${code}!`, undefined, 7]) {
      assert.equal(await consumeNativeAuthCode(bad, { runner: db.runner, key: TEST_KMS_KEY }), null)
    }
  })
})

function sessionPayload(userId = '55', overrides: Record<string, unknown> = {}) {
  return {
    provider: 'linuxdo' as const, kind: 'session' as const, userId, codeChallenge: challenge, redirectUri: NATIVE_REDIRECT_URI,
    session: { refresh_token: RAW_RT, refresh_exp: Math.floor(Date.now() / 1000) + 3600, remember: true, user: { id: userId, email: 'u@x.test' } },
    ...overrides,
  }
}

async function exchange(
  db: ReturnType<typeof makeFakeDb>,
  body: unknown,
  headers: Record<string, string> = {},
  poolFactory?: () => Pool,
) {
  const res = makeRes()
  let error: { status?: number; code?: string } | null = null
  try {
    await handleOAuthExchange(
      makeReq({ method: 'POST', url: '/api/auth/oauth/exchange', headers, body }),
      res.res,
      makeCtx(),
      makeDeps(),
      { runner: db.runner, key: TEST_KMS_KEY, ...(poolFactory ? { poolFactory } : {}) },
    )
  } catch (e) { error = e as { status?: number; code?: string } }
  return { res, error, json: res.body ? (JSON.parse(res.body) as Record<string, any>) : null }
}
const setCookies = (r: ReturnType<typeof makeRes>) => [r.headers['Set-Cookie']].flat().filter(Boolean)

describe('POST /api/auth/oauth/exchange (Findings #1 & #3)', () => {
  test('valid code+verifier with live refresh family → tokens in JSON, NO cookie', async () => {
    const db = makeFakeDb()
    seedActiveSession(db)
    const code = await issueNativeAuthCode(sessionPayload(), { runner: db.runner, key: TEST_KMS_KEY })
    const r = await exchange(db, { code, code_verifier: verifier, redirect_uri: NATIVE_REDIRECT_URI })
    assert.equal(r.error, null)
    assert.equal(r.res.statusCode, 200)
    assert.equal(r.json?.refresh_token, RAW_RT)
    assert.equal(typeof r.json?.refresh_exp, 'number')
    assert.equal(typeof r.json?.access_token, 'string')
    assert.equal(r.json?.user.id, '55')
    assert.deepEqual(setCookies(r.res), [])
    assert.equal(r.res.headers['Cache-Control'], 'no-store')
  })

  test('Finding #3: revoked refresh family WITHOUT device params → 401 INVALID_GRANT (never mints access_token)', async () => {
    const db = makeFakeDb()
    seedActiveSession(db)
    db.families[0]!.live = false
    const code = await issueNativeAuthCode(sessionPayload(), { runner: db.runner, key: TEST_KMS_KEY })
    const r = await exchange(db, { code, code_verifier: verifier })
    assert.equal(r.error?.status, 401)
    assert.equal(r.error?.code, 'INVALID_GRANT')
    assert.equal(r.json, null)
  })

  test('replay of the same code fails', async () => {
    const db = makeFakeDb()
    seedActiveSession(db)
    const code = await issueNativeAuthCode(sessionPayload(), { runner: db.runner, key: TEST_KMS_KEY })
    assert.equal((await exchange(db, { code, code_verifier: verifier })).error, null)
    const again = await exchange(db, { code, code_verifier: verifier })
    assert.equal(again.error?.code, 'INVALID_GRANT')
  })

  test('wrong verifier fails AND burns the code (no online guessing)', async () => {
    const db = makeFakeDb()
    seedActiveSession(db)
    const code = await issueNativeAuthCode(sessionPayload(), { runner: db.runner, key: TEST_KMS_KEY })
    const wrong = randomBytes(32).toString('base64url')
    assert.equal((await exchange(db, { code, code_verifier: wrong })).error?.code, 'INVALID_GRANT')
    assert.equal((await exchange(db, { code, code_verifier: verifier })).error?.code, 'INVALID_GRANT')
  })

  test('expired / unknown / malformed code and malformed verifier / redirect are rejected', async () => {
    const db = makeFakeDb()
    seedActiveSession(db)
    const expired = await issueNativeAuthCode(sessionPayload(), { runner: db.runner, key: TEST_KMS_KEY, now: () => Date.now() - 61_000 - 60_000 })
    assert.equal((await exchange(db, { code: expired, code_verifier: verifier })).error?.code, 'INVALID_GRANT')
    assert.equal((await exchange(db, { code: randomBytes(32).toString('base64url'), code_verifier: verifier })).error?.code, 'INVALID_GRANT')
    const live = await issueNativeAuthCode(sessionPayload(), { runner: db.runner, key: TEST_KMS_KEY })
    for (const body of [
      { code: live, code_verifier: 'short' }, { code: live }, { code_verifier: verifier }, 'str', null,
      { code: live, code_verifier: verifier, redirect_uri: 'https://evil.example/cb' },
      { code: live, code_verifier: verifier, device_id: 'not-a-uuid', device_public_key: 'x' },
    ]) {
      assert.equal((await exchange(db, body)).error?.status, 400, JSON.stringify(body))
    }
    // malformed requests above must not have burned the live code
    assert.equal((await exchange(db, { code: live, code_verifier: verifier })).error, null)
  })

  test('device binding: key is bound to (user, device) + live family; account disabled → 403', async () => {
    const db = makeFakeDb()
    seedActiveSession(db)
    const dk = makeDeviceKey('ed25519')
    const deviceId = '3f2c1d9e-8a4b-4c6d-9e1f-0a1b2c3d4e5f'
    const code = await issueNativeAuthCode(sessionPayload(), { runner: db.runner, key: TEST_KMS_KEY })
    const ok = await exchange(db, { code, code_verifier: verifier, device_id: deviceId, device_public_key: dk.publicKey })
    assert.equal(ok.error, null, JSON.stringify(ok.error))
    assert.ok(db.pending.size >= 1)
    // disabled account
    db.users.set('55', { role: 'user', status: 'banned' })
    const code2 = await issueNativeAuthCode(sessionPayload(), { runner: db.runner, key: TEST_KMS_KEY })
    assert.equal((await exchange(db, { code: code2, code_verifier: verifier })).error?.status, 403)
  })
})

function pendingHashRows(db: ReturnType<typeof makeFakeDb>): number { return db.pending.size }

describe('linuxdo native start/callback', () => {
  test('native start: validated, pending carries challenge, NO state cookie, 302 to IdP with nat_ state', async () => {
    const db = makeFakeDb()
    const res = makeRes()
    await handleLinuxdoStart(makeReq({ url: `/api/auth/linuxdo/start?${nativeQuery()}` }), res.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY })
    assert.equal(res.statusCode, 302)
    assert.deepEqual(setCookies(res), [])
    const loc = new URL(res.headers.Location as string)
    assert.equal(loc.origin, 'https://connect.linux.do')
    const state = loc.searchParams.get('state') ?? ''
    assert.match(state, /^nat_[0-9a-f]{32}$/)
    assert.equal(pendingHashRows(db), 1)
    const pending = await consumeOAuthPendingState({ provider: 'linuxdo', state, runner: db.runner, key: TEST_KMS_KEY })
    assert.deepEqual(pending, { clientMode: 'native', codeChallenge: challenge, redirectUri: NATIVE_REDIRECT_URI })
  })

  test('native start with bad params → 400, nothing stored, no redirect', async () => {
    for (const q of [
      `client_mode=native&code_challenge=${challenge}&code_challenge_method=plain&redirect_uri=${encodeURIComponent(NATIVE_REDIRECT_URI)}`,
      `client_mode=native&code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=${encodeURIComponent('https://evil.example')}`,
      `client_mode=native&code_challenge=${'A'.repeat(42)}B&code_challenge_method=S256&redirect_uri=${encodeURIComponent(NATIVE_REDIRECT_URI)}`,
      'client_mode=native',
    ]) {
      const db = makeFakeDb()
      const res = makeRes()
      await assert.rejects(handleLinuxdoStart(makeReq({ url: `/api/auth/linuxdo/start?${q}` }), res.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY }), (e: unknown) => (e as { status?: number }).status === 400)
      assert.equal(pendingHashRows(db), 0)
      assert.equal(res.headers.Location, undefined)
    }
  })

  test('web start (no client_mode) keeps the oc_oauth_ld_state cookie + hex state', async () => {
    const db = makeFakeDb()
    const res = makeRes()
    await handleLinuxdoStart(makeReq({ url: '/api/auth/linuxdo/start' }), res.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY })
    const state = new URL(res.headers.Location as string).searchParams.get('state') ?? ''
    assert.match(state, /^[0-9a-f]{32}$/)
    assert.match(String(setCookies(res)[0]), /^oc_oauth_ld_state=.*SameSite=Lax/)
  })

  async function startNative(db: ReturnType<typeof makeFakeDb>): Promise<string> {
    const res = makeRes()
    await handleLinuxdoStart(makeReq({ url: `/api/auth/linuxdo/start?${nativeQuery()}` }), res.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY })
    return new URL(res.headers.Location as string).searchParams.get('state') ?? ''
  }

  test('native callback: error / replay / unknown state → deep-link error with profile_hint, never a session', async () => {
    const db = makeFakeDb()
    const state = await startNative(db)
    const res = makeRes()
    await handleLinuxdoCallback(makeReq({ url: `/api/auth/linuxdo/callback?state=${state}&error=access_denied` }), res.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY })
    assert.equal(res.statusCode, 302)
    const loc = new URL(res.headers.Location as string)
    assert.equal(loc.searchParams.get('error'), 'denied')
    assert.equal(loc.searchParams.get('state'), state)
    assert.equal(loc.searchParams.get('profile_hint'), 'https://srv.example')
    assert.deepEqual(setCookies(res), [])
    // replay of the (now consumed) state
    const again = makeRes()
    await handleLinuxdoCallback(makeReq({ url: `/api/auth/linuxdo/callback?state=${state}&code=abc` }), again.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY })
    assert.match(String(again.headers.Location), /^openclaude:\/\/auth\/callback\?error=invalid_state&state=nat_/)
    // forged native-looking state that was never minted
    const forged = makeRes()
    await handleLinuxdoCallback(makeReq({ url: `/api/auth/linuxdo/callback?state=nat_${'0'.repeat(32)}&code=abc` }), forged.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY })
    assert.match(String(forged.headers.Location), /error=invalid_state/)
  })

  test('native callback: state minted by the WEB flow (no clientMode) is not accepted as native', async () => {
    const db = makeFakeDb()
    const webRes = makeRes()
    await handleLinuxdoStart(makeReq({ url: '/api/auth/linuxdo/start' }), webRes.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY })
    const webState = new URL(webRes.headers.Location as string).searchParams.get('state') ?? ''
    const res = makeRes()
    await handleLinuxdoCallback(makeReq({ url: `/api/auth/linuxdo/callback?state=${webState}&code=abc` }), res.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY })
    assert.equal(res.headers.Location, '/?login=1&oauth_error=invalid_state')
    assert.equal(pendingHashRows(db), 1, 'web pending untouched by the cookie-less callback')
  })

  test('web callback without matching cookie is still rejected (double-factor CSRF unchanged)', async () => {
    const res = makeRes()
    await handleLinuxdoCallback(makeReq({ url: '/api/auth/linuxdo/callback?state=abc&code=xyz' }), res.res, makeCtx(), makeDeps())
    assert.equal(res.headers.Location, '/?login=1&oauth_error=invalid_state')
  })

  test('provider exchange failure on native flow → deep-link error code', async () => {
    const db = makeFakeDb()
    const state = await startNative(db)
    const { LinuxdoOAuthError } = await import('../auth/linuxdo.js')
    const exchanger = (async () => { throw new LinuxdoOAuthError(502, 'TOKEN_FAILED', 'x') }) as unknown as typeof exchangeLinuxdoOAuth
    const res = makeRes()
    await handleLinuxdoCallback(makeReq({ url: `/api/auth/linuxdo/callback?state=${state}&code=abc` }), res.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY, exchanger })
    const loc = new URL(res.headers.Location as string)
    assert.equal(loc.searchParams.get('error'), 'token_failed')
    assert.equal(loc.searchParams.get('state'), state)
  })
})

describe('github native start/callback + deferred PKCE link persistence (Finding #1 P0)', () => {
  async function userToken(id: string): Promise<string> { return (await signAccess({ sub: id, role: 'user' }, JWT_SECRET)).token }

  test('native start (header + body): stores challenge+userId, no state cookie, nat_ state in JSON', async () => {
    const db = makeFakeDb()
    const res = makeRes()
    const req = makeReq({
      method: 'POST', url: '/api/auth/github/start',
      headers: { authorization: `Bearer ${await userToken('7')}`, 'X-OpenClaude-Client-Mode': 'native' },
      body: { code_challenge: challenge, code_challenge_method: 'S256', redirect_uri: NATIVE_REDIRECT_URI },
    })
    await handleGithubStart(req, res.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(setCookies(res), [])
    const { state, authorizeUrl } = JSON.parse(res.body) as { state: string; authorizeUrl: string }
    assert.match(state, /^nat_[0-9a-f]{32}$/)
    assert.ok(authorizeUrl.includes('github.com/login/oauth/authorize'))
    const pending = await consumeOAuthPendingState({ provider: 'github', state, runner: db.runner, key: TEST_KMS_KEY })
    assert.deepEqual(pending, { userId: '7', clientMode: 'native', codeChallenge: challenge, redirectUri: NATIVE_REDIRECT_URI })
  })

  test('native start with bad redirect_uri → 400', async () => {
    const db = makeFakeDb()
    const req = makeReq({
      method: 'POST', url: `/api/auth/github/start?client_mode=native&code_challenge=${challenge}&code_challenge_method=S256&redirect_uri=${encodeURIComponent('https://evil.example')}`,
      headers: { authorization: `Bearer ${await userToken('7')}` },
    })
    await assert.rejects(handleGithubStart(req, makeRes().res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY }), (e: unknown) => (e as { status?: number }).status === 400)
    assert.equal(pendingHashRows(db), 0)
  })

  async function runNativeGithubCallback(db: ReturnType<typeof makeFakeDb>, userId = '7') {
    const startRes = makeRes()
    await handleGithubStart(makeReq({
      method: 'POST', url: `/api/auth/github/start?${nativeQuery()}`, headers: { authorization: `Bearer ${await userToken(userId)}` },
    }), startRes.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY })
    const { state } = JSON.parse(startRes.body) as { state: string }
    let callbackWrites = 0
    const forbiddenPool = {
      query: async () => { callbackWrites++; return { rowCount: 1, rows: [] } },
    } as unknown as Pool
    const exchanger = (async () => ({
      accessToken: 'ghp_secret_repo_token', scopes: 'repo read:user', githubUser: { id: 991, login: 'octo', avatar_url: null },
    })) as unknown as typeof exchangeGithubOAuth
    const cbRes = makeRes()
    await handleGithubCallback(
      makeReq({ url: `/api/auth/github/callback?state=${state}&code=good` }),
      cbRes.res,
      makeCtx(),
      makeDeps(),
      { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY, exchanger, poolFactory: () => forbiddenPool },
    )
    assert.equal(callbackWrites, 0, 'P0: callback MUST NEVER write github_links before PKCE exchange')
    assert.equal(cbRes.statusCode, 302)
    assert.deepEqual(setCookies(cbRes), [])
    const loc = new URL(cbRes.headers.Location as string)
    assert.equal(`${loc.protocol}//${loc.host}${loc.pathname}`, 'openclaude://auth/callback')
    assert.equal(loc.searchParams.get('state'), state)
    assert.equal(loc.searchParams.get('profile_hint'), 'https://srv.example')
    return { state, code: loc.searchParams.get('code')! }
  }

  test('P0: callback stages link AEAD-encrypted; only exchange with valid PKCE + initiating Bearer persists github_links', async () => {
    const db = makeFakeDb()
    db.users.set('7', { role: 'user', status: 'active' })
    const { code } = await runNativeGithubCallback(db, '7')
    // Ensure raw GitHub accessToken is encrypted at rest in oauth_pending_states
    for (const row of db.pending.values()) {
      assert.ok(!row.payload.includes('ghp_secret_repo_token'), 'GitHub token must be AEAD-encrypted')
    }
    let savedParams: unknown[] | null = null
    const fakePool = {
      query: async (_sql: string, params?: unknown[]) => { savedParams = params ?? []; return { rowCount: 1, rows: [] } },
    } as unknown as Pool
    const r = await exchange(
      db,
      { code, code_verifier: verifier, redirect_uri: NATIVE_REDIRECT_URI },
      { authorization: `Bearer ${await userToken('7')}` },
      () => fakePool,
    )
    assert.equal(r.error, null, JSON.stringify(r.error))
    assert.deepEqual(r.json, { linked: 'github', user: { id: '7' } })
    assert.deepEqual(setCookies(r.res), [])
    assert.ok(savedParams, 'github_links persisted ONLY during exchange')
    assert.equal(savedParams![0], 7)
    assert.equal(savedParams![1], 991)
    assert.equal(savedParams![2], 'octo')
  })

  test('P0: wrong verifier, missing Bearer, or different user Bearer NEVER writes github_links', async () => {
    // 1. Wrong verifier
    const db1 = makeFakeDb()
    db1.users.set('7', { role: 'user', status: 'active' })
    const { code: c1 } = await runNativeGithubCallback(db1, '7')
    let writes = 0
    const spyPool = { query: async () => { writes++; return { rowCount: 1, rows: [] } } } as unknown as Pool
    const wrongV = await exchange(db1, { code: c1, code_verifier: randomBytes(32).toString('base64url') }, { authorization: `Bearer ${await userToken('7')}` }, () => spyPool)
    assert.equal(wrongV.error?.code, 'INVALID_GRANT')
    assert.equal(writes, 0)

    // 2. Missing Bearer
    const db2 = makeFakeDb()
    db2.users.set('7', { role: 'user', status: 'active' })
    const { code: c2 } = await runNativeGithubCallback(db2, '7')
    const noAuth = await exchange(db2, { code: c2, code_verifier: verifier }, {}, () => spyPool)
    assert.equal(noAuth.error?.status, 401)
    assert.equal(writes, 0)

    // 3. Different user's Bearer
    const db3 = makeFakeDb()
    db3.users.set('7', { role: 'user', status: 'active' })
    db3.users.set('8', { role: 'user', status: 'active' })
    const { code: c3 } = await runNativeGithubCallback(db3, '7')
    const otherUser = await exchange(db3, { code: c3, code_verifier: verifier }, { authorization: `Bearer ${await userToken('8')}` }, () => spyPool)
    assert.equal(otherUser.error?.status, 403)
    assert.equal(writes, 0)
  })

  test('web github start keeps cookie + hex state (unchanged)', async () => {
    const db = makeFakeDb()
    const res = makeRes()
    await handleGithubStart(makeReq({ method: 'POST', url: '/api/auth/github/start', headers: { authorization: `Bearer ${await userToken('7')}` } }), res.res, makeCtx(), makeDeps(), { pendingRunner: db.runner, pendingKey: TEST_KMS_KEY })
    assert.match((JSON.parse(res.body) as { state: string }).state, /^[0-9a-f]{32}$/)
    assert.match(String(setCookies(res)[0]), /^oc_oauth_gh_state=/)
  })
})

describe('RFC 8252 strict loopback redirect_uri & RFC 6749 §4.1.3 exchange binding', () => {
  const LOOPBACK_URI = 'http://127.0.0.1:49152/auth/callback'

  test('isAllowedNativeRedirectUri accepts exact deep link and 127.0.0.1:1024..65535/auth/callback, rejects all deviations', () => {
    for (const good of [
      NATIVE_REDIRECT_URI,
      'http://127.0.0.1:1024/auth/callback',
      'http://127.0.0.1:49152/auth/callback',
      'http://127.0.0.1:65535/auth/callback',
    ]) {
      assert.equal(isAllowedNativeRedirectUri(good), true, `expected allowed: ${good}`)
      const validated = validateNativeStartParams({
        code_challenge: challenge,
        code_challenge_method: 'S256',
        redirect_uri: good,
      })
      assert.equal(validated.redirectUri, good)
    }

    for (const bad of [
      'http://localhost:49152/auth/callback',
      'http://0.0.0.0:49152/auth/callback',
      'http://[::1]:49152/auth/callback',
      'https://127.0.0.1:49152/auth/callback',
      'http://127.0.0.1/auth/callback',
      'http://127.0.0.1:80/auth/callback',
      'http://127.0.0.1:1023/auth/callback',
      'http://127.0.0.1:65536/auth/callback',
      'http://127.0.0.1:01024/auth/callback',
      'http://user:pass@127.0.0.1:49152/auth/callback',
      'http://127.0.0.1:49152/auth/callback?x=1',
      'http://127.0.0.1:49152/auth/callback#frag',
      'http://127.0.0.1:49152/auth/callback/',
      'http://127.0.0.1:49152/other',
      'http://127.0.0.1:49152/auth/../auth/callback',
      'HTTP://127.0.0.1:49152/auth/callback',
      ' http://127.0.0.1:49152/auth/callback',
      null,
      123,
    ]) {
      assert.equal(isAllowedNativeRedirectUri(bad), false, `expected rejected: ${String(bad)}`)
    }
  })

  test('buildNativeCallbackUrl & buildNativeErrorUrl support loopback redirectUri and fail-closed on untrusted URI', () => {
    const state = `nat_${'a'.repeat(32)}`
    const okUrl = new URL(buildNativeCallbackUrl({ code: 'C'.repeat(43), state, profileHint: 'https://srv.example', redirectUri: LOOPBACK_URI }))
    assert.equal(`${okUrl.protocol}//${okUrl.host}${okUrl.pathname}`, LOOPBACK_URI)
    assert.equal(okUrl.searchParams.get('code'), 'C'.repeat(43))
    assert.equal(okUrl.searchParams.get('state'), state)
    assert.equal(okUrl.searchParams.get('profile_hint'), 'https://srv.example')

    const errUrl = new URL(buildNativeErrorUrl({ error: 'denied', state, profileHint: 'https://srv.example', redirectUri: LOOPBACK_URI }))
    assert.equal(`${errUrl.protocol}//${errUrl.host}${errUrl.pathname}`, LOOPBACK_URI)
    assert.equal(errUrl.searchParams.get('error'), 'denied')

    assert.throws(() => buildNativeCallbackUrl({ code: 'C'.repeat(43), state, profileHint: '', redirectUri: 'http://localhost:49152/auth/callback' }))
    assert.throws(() => buildNativeErrorUrl({ error: 'denied', state, redirectUri: 'https://evil.example/auth/callback' }))
  })

  test('exchange strictly enforces grant.redirectUri === redirect_uri (rejects omitted/mismatched loopback URI)', async () => {
    const db = makeFakeDb()
    seedActiveSession(db)

    // Matching loopback redirect_uri succeeds
    const codeOk = await issueNativeAuthCode(sessionPayload('55', { provider: 'browser', redirectUri: LOOPBACK_URI }), {
      runner: db.runner,
      key: TEST_KMS_KEY,
    })
    const ok = await exchange(db, { code: codeOk, code_verifier: verifier, redirect_uri: LOOPBACK_URI })
    assert.equal(ok.error, null, JSON.stringify(ok.error))
    assert.equal(ok.res.statusCode, 200)
    assert.equal(ok.json?.refresh_token, RAW_RT)

    // Omitting redirect_uri for a loopback code fails (RFC 6749 §4.1.3) and burns code
    const codeOmitted = await issueNativeAuthCode(sessionPayload('55', { provider: 'browser', redirectUri: LOOPBACK_URI }), {
      runner: db.runner,
      key: TEST_KMS_KEY,
    })
    const omitted = await exchange(db, { code: codeOmitted, code_verifier: verifier })
    assert.equal(omitted.error?.code, 'INVALID_GRANT')
    assert.equal((await exchange(db, { code: codeOmitted, code_verifier: verifier, redirect_uri: LOOPBACK_URI })).error?.code, 'INVALID_GRANT')

    // Different loopback port fails and burns code
    const codeWrongPort = await issueNativeAuthCode(sessionPayload('55', { provider: 'browser', redirectUri: LOOPBACK_URI }), {
      runner: db.runner,
      key: TEST_KMS_KEY,
    })
    const wrongPort = await exchange(db, { code: codeWrongPort, code_verifier: verifier, redirect_uri: 'http://127.0.0.1:49153/auth/callback' })
    assert.equal(wrongPort.error?.code, 'INVALID_GRANT')

    // Passing loopback redirect_uri for a deep-link code fails
    const codeDeepLink = await issueNativeAuthCode(sessionPayload('55', { redirectUri: NATIVE_REDIRECT_URI }), {
      runner: db.runner,
      key: TEST_KMS_KEY,
    })
    const wrongScheme = await exchange(db, { code: codeDeepLink, code_verifier: verifier, redirect_uri: LOOPBACK_URI })
    assert.equal(wrongScheme.error?.code, 'INVALID_GRANT')
  })
})
