/**
 * OCV5-1168 Header Refresh Rotation: credential lookup order, Web unchanged, cookie helpers.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { clearRefreshCookie, readRefreshCookie, setRefreshCookie } from '../http/cookies.js'
import { readRefreshCredentials } from '../http/routes/authRoutes.js'
import { readNativeRefreshHeader } from '../auth/nativeAuth.js'
import { makeReq, makeRes } from './helpers/nativeAuthFakes.js'

const N = { 'X-OpenClaude-Client-Mode': 'native' }

describe('readRefreshCredentials', () => {
  test('native: header > body; the oc_rt cookie is never a native credential', async () => {
    const all = makeReq({ method: 'POST', headers: { ...N, 'X-OpenClaude-Refresh-Token': 'HDR', cookie: 'oc_rt=CK' }, body: { refresh_token: 'BODY' } })
    assert.deepEqual(await readRefreshCredentials(all), { token: 'HDR', native: true })
    const bodyCookie = makeReq({ method: 'POST', headers: { ...N, cookie: 'oc_rt=CK' }, body: { refresh_token: 'BODY' } })
    assert.deepEqual(await readRefreshCredentials(bodyCookie), { token: 'BODY', native: true })
    const bodyOnlyNoToken = makeReq({ method: 'POST', headers: { ...N, cookie: 'oc_rt=CK' }, body: {} })
    assert.deepEqual(await readRefreshCredentials(bodyOnlyNoToken), { token: null, native: true })
    // XSS guard: native header + browser-attached HttpOnly cookie must NOT yield a refresh token
    // (that would let same-origin script read the rotated token from the JSON response).
    const cookieOnly = makeReq({ method: 'POST', headers: { ...N, cookie: 'oc_rt=CK' } })
    assert.deepEqual(await readRefreshCredentials(cookieOnly), { token: null, native: true })
    assert.deepEqual(await readRefreshCredentials(makeReq({ method: 'POST', headers: N })), { token: null, native: true })
  })

  test('web (default): cookie > body, body never read when a cookie exists, header ignored', async () => {
    const both = makeReq({ method: 'POST', headers: { cookie: 'oc_rt=CK' }, body: { refresh_token: 'BODY' } })
    assert.deepEqual(await readRefreshCredentials(both), { token: 'CK', native: false })
    const headerIgnored = makeReq({ method: 'POST', headers: { 'X-OpenClaude-Refresh-Token': 'HDR' } })
    assert.deepEqual(await readRefreshCredentials(headerIgnored), { token: null, native: false })
    const legacyBody = makeReq({ method: 'POST', body: { refresh_token: 'LEG' } })
    assert.deepEqual(await readRefreshCredentials(legacyBody), { token: 'LEG', native: false })
    // invalid JSON body is irrelevant when the web cookie is present (no new failure mode)
    const garbage = makeReq({ method: 'POST', headers: { cookie: 'oc_rt=CK' } })
    assert.deepEqual(await readRefreshCredentials(garbage), { token: 'CK', native: false })
  })

  test('body-only client_mode=native is honoured only on the legacy no-cookie body path', async () => {
    const r = makeReq({ method: 'POST', body: { refresh_token: 'B', client_mode: 'native' } })
    assert.deepEqual(await readRefreshCredentials(r), { token: 'B', native: true })
    const withCookie = makeReq({ method: 'POST', headers: { cookie: 'oc_rt=CK' }, body: { refresh_token: 'B', client_mode: 'native' } })
    assert.deepEqual(await readRefreshCredentials(withCookie), { token: 'CK', native: false })
  })

  test('refresh header is bounded and must be unique', () => {
    assert.equal(readNativeRefreshHeader(makeReq({ headers: { 'X-OpenClaude-Refresh-Token': 'x'.repeat(2049) } })), null)
    assert.equal(readNativeRefreshHeader(makeReq({ headers: { 'X-OpenClaude-Refresh-Token': '   ' } })), null)
    const dup = makeReq({ headers: { 'X-OpenClaude-Refresh-Token': 'a' } })
    dup.rawHeaders.push('x-openclaude-refresh-token', 'b')
    assert.equal(readNativeRefreshHeader(dup), null)
    assert.equal(readNativeRefreshHeader(makeReq({ headers: { 'X-OpenClaude-Refresh-Token': ' tok ' } })), 'tok')
  })
})

describe('Web cookie model is byte-for-byte unchanged', () => {
  test('oc_rt attributes', () => {
    const r = makeRes()
    setRefreshCookie(r.res, 'tok', 2592000, { persistent: true })
    assert.equal(r.headers['Set-Cookie'], 'oc_rt=tok; Max-Age=2592000; Path=/api/auth; HttpOnly; SameSite=Strict; Secure')
    const c = makeRes()
    clearRefreshCookie(c.res)
    assert.equal(c.headers['Set-Cookie'], 'oc_rt=; Max-Age=0; Path=/api/auth; HttpOnly; SameSite=Strict; Secure')
    assert.equal(readRefreshCookie(makeReq({ headers: { cookie: 'a=1; oc_rt=zzz' } })), 'zzz')
  })
})
