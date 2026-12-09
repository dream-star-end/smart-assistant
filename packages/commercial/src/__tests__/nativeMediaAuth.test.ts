/**
 * OCV5-1168 media / office-preview auth surface for native clients: Bearer and short-lived signed
 * URL tickets work with no cookie jar, and the Web oc_session cookie path is unchanged.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { signAccess } from '../auth/jwt.js'
import { authenticateCommercialUser } from '../http/activeUserAuth.js'
import { getBearerToken, getSessionCookieToken } from '../http/authHelpers.js'
import { buildSignedUrl, deriveMediaSignKey, verifySignedUrl } from '../http/mediaSign.js'
import { JWT_SECRET, makeReq } from './helpers/nativeAuthFakes.js'

describe('native media / preview authentication', () => {
  test('native Bearer works without any cookie; Web oc_session cookie still works alone', async () => {
    const token = (await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)).token
    const bearer = await authenticateCommercialUser(makeReq({ headers: { authorization: `Bearer ${token}`, 'x-openclaude-client-mode': 'native' } }), JWT_SECRET)
    assert.equal(bearer.id, '42')
    const cookie = await authenticateCommercialUser(makeReq({ headers: { cookie: `oc_session=${token}` } }), JWT_SECRET)
    assert.equal(cookie.id, '42')
    assert.equal(getBearerToken(makeReq({ headers: { authorization: `Bearer ${token}` } })), token)
    assert.equal(getSessionCookieToken(makeReq({ headers: { cookie: `a=1; oc_session=${token}` } })), token)
  })

  test('Bearer takes precedence over a stale cookie; invalid credentials never fall through to the other', async () => {
    const good = (await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)).token
    const other = (await signAccess({ sub: '99', role: 'user' }, JWT_SECRET)).token
    const u = await authenticateCommercialUser(makeReq({ headers: { authorization: `Bearer ${good}`, cookie: `oc_session=${other}` } }), JWT_SECRET)
    assert.equal(u.id, '42')
    await assert.rejects(authenticateCommercialUser(makeReq({ headers: { authorization: 'Bearer garbage', cookie: `oc_session=${good}` } }), JWT_SECRET), (e: unknown) => (e as { status?: number }).status === 401)
    await assert.rejects(authenticateCommercialUser(makeReq({}), JWT_SECRET), (e: unknown) => (e as { status?: number }).status === 401)
  })

  test('short-lived signed media ticket verifies with no credentials and rejects tamper / expiry', () => {
    const key = deriveMediaSignKey('ab'.repeat(32))
    const { url } = buildSignedUrl(key, '/workspace/out/report.png', 'c:42', 60_000)
    const q = new URL(url, 'https://x.invalid').searchParams
    const input = { pRaw: encodeURIComponent(q.get('p') ?? ''), u: q.get('u'), e: q.get('e'), s: q.get('s') }
    const ok = verifySignedUrl(key, input)
    assert.equal(ok.kind, 'ok')
    assert.equal(verifySignedUrl(key, { ...input, u: 'c:43' }).kind, 'forbidden')
    assert.equal(verifySignedUrl(key, { ...input, pRaw: encodeURIComponent('/workspace/out/other.png') }).kind, 'forbidden')
    assert.equal(verifySignedUrl(key, { ...input, nowMs: Number(q.get('e')) + 1 }).kind, 'gone')
    assert.equal(verifySignedUrl(deriveMediaSignKey('cd'.repeat(32)), input).kind, 'forbidden')
  })
})
