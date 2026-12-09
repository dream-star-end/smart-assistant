/**
 * OCV5-1168 media / office-preview auth surface for native clients (incl. T2 Finding #9):
 *   - Real `handleMediaSign` route handler:
 *       * `X-OpenClaude-Client-Mode: native` authenticates strictly via Bearer (ignores oc_session
 *         cookie completely — conflicting cookie can NEVER hijack the signed ticket subject, and
 *         missing/invalid Bearer fails closed 401 without cookie fallback).
 *       * Web pure `oc_session` cookie path remains 100% intact.
 *   - `authenticateCommercialUser` (office-preview proxy) & signed URL ticket verification.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { Pool } from 'pg'
import { signAccess } from '../auth/jwt.js'
import { authenticateCommercialUser } from '../http/activeUserAuth.js'
import { getBearerToken, getSessionCookieToken } from '../http/authHelpers.js'
import { buildSignedUrl, deriveMediaSignKey, verifySignedUrl } from '../http/mediaSign.js'
import { handleMediaSign } from '../http/routes/mediaSignedRoutes.js'
import { JWT_SECRET, makeCtx, makeDeps, makeReq, makeRes } from './helpers/nativeAuthFakes.js'

const SIGN_KEY = deriveMediaSignKey('ab'.repeat(32))

function makeMediaSignDeps(activeUserIds: Set<string>) {
  const pool = {
    query: async (_sql: string, params: unknown[]) => {
      const id = String(params?.[0] ?? '')
      return activeUserIds.has(id) ? { rows: [{ id, role: 'user' }], rowCount: 1 } : { rows: [], rowCount: 0 }
    },
  } as unknown as Pool
  return makeDeps({
    jwtSecret: JWT_SECRET,
    mediaSignKey: SIGN_KEY,
    v3Supervisor: { pool } as unknown as NonNullable<ReturnType<typeof makeDeps>['v3Supervisor']>,
  })
}

function verifyReturnedTicket(signedUrl: string) {
  const u = new URL(signedUrl, 'https://x.invalid')
  return verifySignedUrl(SIGN_KEY, {
    t: u.searchParams.get('t'),
    pRaw: u.searchParams.get('p') ? encodeURIComponent(u.searchParams.get('p')!) : null,
    u: u.searchParams.get('u'),
    e: u.searchParams.get('e'),
    s: u.searchParams.get('s'),
  })
}

describe('handleMediaSign route handler — native Bearer isolation (Finding #9)', () => {
  test('native mode with conflicting Cookie (sub=100) + Bearer (sub=200) signs strictly for Bearer c:200', async () => {
    const cookieToken = (await signAccess({ sub: '100', role: 'user' }, JWT_SECRET)).token
    const bearerToken = (await signAccess({ sub: '200', role: 'user' }, JWT_SECRET)).token
    const deps = makeMediaSignDeps(new Set(['100', '200']))
    const req = makeReq({
      method: 'POST',
      url: '/api/media-sign',
      headers: {
        'x-openclaude-client-mode': 'native',
        authorization: `Bearer ${bearerToken}`,
        cookie: `oc_session=${cookieToken}`,
      },
      body: { paths: ['/home/agent/.openclaude/uploads/chart.png'] },
    })
    const out = makeRes()
    await handleMediaSign(req, out.res, makeCtx(), deps)
    assert.equal(out.statusCode, 200)
    const body = JSON.parse(out.body) as { urls: Record<string, string> }
    const signedUrl = body.urls['/home/agent/.openclaude/uploads/chart.png']
    assert.ok(signedUrl, 'expected signed URL for requested path')
    const verified = verifyReturnedTicket(signedUrl)
    assert.equal(verified.kind, 'ok')
    assert.equal(verified.userId, 'c:200', 'native signed ticket MUST bind to Bearer subject, never Cookie subject')
  })

  test('native mode with valid oc_session Cookie but missing or invalid Bearer fails closed 401', async () => {
    const cookieToken = (await signAccess({ sub: '100', role: 'user' }, JWT_SECRET)).token
    const deps = makeMediaSignDeps(new Set(['100']))
    const variants: Array<Record<string, string>> = [{}, { authorization: 'Bearer invalid.jwt.token' }]
    for (const extraHeaders of variants) {
      const req = makeReq({
        method: 'POST',
        url: '/api/media-sign',
        headers: {
          'x-openclaude-client-mode': 'native',
          cookie: `oc_session=${cookieToken}`,
          ...extraHeaders,
        },
        body: { paths: ['/home/agent/.openclaude/uploads/chart.png'] },
      })
      await assert.rejects(
        handleMediaSign(req, makeRes().res, makeCtx(), deps),
        (e: unknown) => (e as { status?: number }).status === 401,
      )
    }
  })

  test('Web mode (no native header) pure oc_session Cookie path remains 100% intact', async () => {
    const cookieToken = (await signAccess({ sub: '100', role: 'user' }, JWT_SECRET)).token
    const deps = makeMediaSignDeps(new Set(['100']))
    const req = makeReq({
      method: 'POST',
      url: '/api/media-sign',
      headers: { cookie: `oc_session=${cookieToken}` },
      body: { paths: ['/home/agent/.openclaude/uploads/chart.png'] },
    })
    const out = makeRes()
    await handleMediaSign(req, out.res, makeCtx(), deps)
    assert.equal(out.statusCode, 200)
    const body = JSON.parse(out.body) as { urls: Record<string, string> }
    const verified = verifyReturnedTicket(body.urls['/home/agent/.openclaude/uploads/chart.png']!)
    assert.equal(verified.kind, 'ok')
    assert.equal(verified.userId, 'c:100')
  })
})

describe('native preview / signed ticket helpers', () => {
  test('native Bearer works without any cookie; Web oc_session cookie still works alone', async () => {
    const token = (await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)).token
    const bearer = await authenticateCommercialUser(makeReq({ headers: { authorization: `Bearer ${token}`, 'x-openclaude-client-mode': 'native' } }), JWT_SECRET)
    assert.equal(bearer.id, '42')
    const cookie = await authenticateCommercialUser(makeReq({ headers: { cookie: `oc_session=${token}` } }), JWT_SECRET)
    assert.equal(cookie.id, '42')
    assert.equal(getBearerToken(makeReq({ headers: { authorization: `Bearer ${token}` } })), token)
    assert.equal(getSessionCookieToken(makeReq({ headers: { cookie: `a=1; oc_session=${token}` } })), token)
  })

  test('Bearer takes precedence over a stale cookie; invalid credentials never fall through', async () => {
    const good = (await signAccess({ sub: '42', role: 'user' }, JWT_SECRET)).token
    const other = (await signAccess({ sub: '99', role: 'user' }, JWT_SECRET)).token
    const u = await authenticateCommercialUser(makeReq({ headers: { authorization: `Bearer ${good}`, cookie: `oc_session=${other}` } }), JWT_SECRET)
    assert.equal(u.id, '42')
    await assert.rejects(authenticateCommercialUser(makeReq({ headers: { authorization: 'Bearer garbage', cookie: `oc_session=${good}` } }), JWT_SECRET), (e: unknown) => (e as { status?: number }).status === 401)
    await assert.rejects(authenticateCommercialUser(makeReq({}), JWT_SECRET), (e: unknown) => (e as { status?: number }).status === 401)
  })

  test('short-lived signed media ticket verifies with no credentials and rejects tamper / expiry', () => {
    const { url } = buildSignedUrl(SIGN_KEY, '/workspace/out/report.png', 'c:42', 60_000)
    const q = new URL(url, 'https://x.invalid').searchParams
    const input = { pRaw: encodeURIComponent(q.get('p') ?? ''), u: q.get('u'), e: q.get('e'), s: q.get('s') }
    assert.equal(verifySignedUrl(SIGN_KEY, input).kind, 'ok')
    assert.equal(verifySignedUrl(SIGN_KEY, { ...input, u: 'c:43' }).kind, 'forbidden')
    assert.equal(verifySignedUrl(SIGN_KEY, { ...input, pRaw: encodeURIComponent('/workspace/out/other.png') }).kind, 'forbidden')
    assert.equal(verifySignedUrl(SIGN_KEY, { ...input, nowMs: Number(q.get('e')) + 1 }).kind, 'gone')
    assert.equal(verifySignedUrl(deriveMediaSignKey('cd'.repeat(32)), input).kind, 'forbidden')
  })
})
