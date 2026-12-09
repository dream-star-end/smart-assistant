/**
 * OCV5-1168 device-bound ReauthProof (native confirmation path of browserConfirmation.ts).
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { describe, test } from 'node:test'
import {
  authenticateNativeConfirmationCaller, requireBrowserConfirmationPrincipal, requireNativeConfirmationPrincipalFromRequest,
} from '../auth/browserConfirmation.js'
import { signAccess } from '../auth/jwt.js'
import { bindNativeDevice, loadNativeDeviceBinding, parseNativeDeviceInput } from '../auth/nativeDeviceBinding.js'
import { parseReauthProofHeader, reauthSigningPayload, type ReauthProof } from '../auth/nativeReauthProof.js'
import {
  JWT_SECRET, TEST_KMS_KEY, makeDeviceKey, makeFakeDb, makeReq, type DeviceKey,
} from './helpers/nativeAuthFakes.js'

const USER = '765'
const FAMILY = 'ec73b85d-f9ec-4d3b-b878-36c6754e6aa7'
const DEVICE = '3f2c1d9e-8a4b-4c6d-9e1f-0a1b2c3d4e5f'
const ACTION = '9b2f6f0e-1c3d-4e5f-8a7b-6c5d4e3f2a1b'
const PREVIEW = createHash('sha256').update('preview').digest('hex')
const RAW_RT = randomBytes(32).toString('base64url')
const rtHash = createHash('sha256').update(Buffer.from(RAW_RT, 'base64url')).digest('hex')

async function setup(alg: 'ed25519' | 'p256' = 'ed25519') {
  const db = makeFakeDb()
  db.users.set(USER, { role: 'user', status: 'active' })
  db.families.push({ userId: USER, familyId: FAMILY, sessionId: '91', role: 'user', live: true, rawTokenHash: rtHash })
  const dk = makeDeviceKey(alg)
  await bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: dk.publicKey, rawRefreshToken: RAW_RT }, { runner: db.runner, key: TEST_KMS_KEY })
  const access = (await signAccess({ sub: USER, role: 'user' }, JWT_SECRET)).token
  const deps = { jwtSecret: JWT_SECRET, runner: db.runner, kmsKey: TEST_KMS_KEY }
  function proof(dkey: DeviceKey = dk, overrides: Partial<ReauthProof> = {}, resign = true): string {
    const now = Date.now()
    const p: ReauthProof = {
      v: 1, actionId: ACTION, previewHash: PREVIEW, nonce: randomBytes(24).toString('base64url'),
      timestamp: now, biometricAt: now - 1000, deviceId: DEVICE, signature: '', ...overrides,
    }
    const signature = resign ? dkey.signer(reauthSigningPayload(p)) : (overrides.signature ?? dkey.signer(reauthSigningPayload(p)))
    return Buffer.from(JSON.stringify({ ...p, signature })).toString('base64url')
  }
  function request(header: string | undefined, extra: Record<string, string | undefined> = {}) {
    const headers: Record<string, string> = {
      authorization: `Bearer ${access}`, 'content-type': 'application/json', 'x-openclaude-client-mode': 'native',
    }
    if (header !== undefined) headers['x-openclaude-reauth-proof'] = header
    for (const [k, v] of Object.entries(extra)) { if (v === undefined) delete headers[k]; else headers[k] = v }
    return makeReq({ method: 'POST', headers })
  }
  const expected = { actionId: ACTION, previewHash: PREVIEW, deviceId: DEVICE }
  return { db, dk, deps, proof, request, expected }
}
const denied = (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'REAUTH_PROOF_REQUIRED'

describe('ReauthProof — acceptance', () => {
  for (const alg of ['ed25519', 'p256'] as const) {
    test(`valid ${alg} proof yields a principal bound to the live refresh family`, async () => {
      const f = await setup(alg)
      const p = await requireNativeConfirmationPrincipalFromRequest(f.request(f.proof()), f.expected, f.deps)
      assert.equal(p.id, USER)
      assert.equal(p.role, 'user')
      assert.equal(p.refreshFamilyId, FAMILY)
      assert.equal(p.refreshSessionId, '91')
      assert.ok(p.accessJti.length > 0)
    })
  }

  test('binding is stored encrypted under (user, device) and survives lookup', async () => {
    const f = await setup()
    const b = await loadNativeDeviceBinding(USER, DEVICE, { runner: f.db.runner, key: TEST_KMS_KEY })
    assert.equal(b?.familyId, FAMILY)
    assert.equal(b?.publicKey, f.dk.publicKey)
    for (const row of f.db.pending.values()) assert.ok(!row.payload.includes(f.dk.publicKey))
    assert.equal(await loadNativeDeviceBinding('766', DEVICE, { runner: f.db.runner, key: TEST_KMS_KEY }), null, 'other user cannot see it')
  })
})

describe('ReauthProof — adversarial', () => {
  test('replayed nonce is rejected (atomic single use)', async () => {
    const f = await setup()
    const h = f.proof()
    await requireNativeConfirmationPrincipalFromRequest(f.request(h), f.expected, f.deps)
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(h), f.expected, f.deps), denied)
  })

  test('concurrent replays: exactly one wins', async () => {
    const f = await setup()
    const h = f.proof()
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => requireNativeConfirmationPrincipalFromRequest(f.request(h), f.expected, f.deps)))
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  })

  test('an invalid signature does not burn the nonce (garbage cannot pre-claim nonces)', async () => {
    const f = await setup()
    const other = makeDeviceKey('ed25519')
    const nonce = randomBytes(24).toString('base64url')
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(other, { nonce })), f.expected, f.deps), denied)
    await requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { nonce })), f.expected, f.deps)
  })

  test('tampering with any signed field invalidates the signature', async () => {
    const f = await setup()
    const base = JSON.parse(Buffer.from(f.proof(), 'base64url').toString('utf8')) as ReauthProof
    const mutations: Array<Partial<ReauthProof>> = [
      { nonce: randomBytes(24).toString('base64url') }, { timestamp: base.timestamp + 1 }, { biometricAt: base.biometricAt + 1 },
      { previewHash: createHash('sha256').update('other').digest('hex') },
    ]
    for (const m of mutations) {
      const header = Buffer.from(JSON.stringify({ ...base, ...m })).toString('base64url')
      const expected = m.previewHash ? { ...f.expected, previewHash: m.previewHash } : f.expected
      await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(header), expected, f.deps), denied, JSON.stringify(m))
    }
    // flipped signature bytes
    const sigBytes = Buffer.from(base.signature, 'base64url'); sigBytes[0] ^= 0xff
    const header = Buffer.from(JSON.stringify({ ...base, signature: sigBytes.toString('base64url') })).toString('base64url')
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(header), f.expected, f.deps), denied)
  })

  test('actionId / previewHash / deviceId must match the pending operation exactly', async () => {
    const f = await setup()
    const otherAction = '11111111-2222-4333-8444-555555555555'
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof()), { ...f.expected, actionId: otherAction }, f.deps), denied)
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof()), { ...f.expected, previewHash: 'f'.repeat(64) }, f.deps), denied)
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof()), { ...f.expected, deviceId: '11111111-2222-4333-8444-555555555555' }, f.deps), denied)
    // proof signed for a different action cannot be replayed on this one
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { actionId: otherAction })), f.expected, f.deps), denied)
  })

  test('stale / far-future timestamps or biometric gesture are rejected', async () => {
    const f = await setup()
    const now = Date.now()
    for (const o of [
      { timestamp: now - 5 * 60_000 - 5_000 }, { biometricAt: now - 5 * 60_000 - 5_000 }, { timestamp: now + 31_000 },
      { biometricAt: now + 31_000 }, { timestamp: now - 10_000, biometricAt: now + 25_000 }, { timestamp: 0 }, { timestamp: -5 },
    ]) {
      await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, o)), f.expected, f.deps), denied, JSON.stringify(o))
    }
    // edges inside tolerance are accepted
    await requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { timestamp: now - 4 * 60_000, biometricAt: now - 4 * 60_000 })), f.expected, f.deps)
    await requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { timestamp: now + 20_000, biometricAt: now })), f.expected, f.deps)
  })

  test('unbound device, wrong key, other user are rejected', async () => {
    const f = await setup()
    const stranger = '00000000-0000-4000-8000-000000000001'
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { deviceId: stranger })), { ...f.expected, deviceId: stranger }, f.deps), denied)
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(makeDeviceKey('p256'))), f.expected, f.deps), denied)
    // a different user's access token cannot use USER's device binding
    const otherAccess = (await signAccess({ sub: '766', role: 'user' }, JWT_SECRET)).token
    const req = f.request(f.proof(), { authorization: `Bearer ${otherAccess}` })
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(req, f.expected, f.deps), denied)
  })

  test('revoked family, disabled account or role drift fail closed', async () => {
    const f = await setup()
    f.db.families[0]!.live = false
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof()), f.expected, f.deps), denied)
    f.db.families[0]!.live = true
    f.db.users.set(USER, { role: 'user', status: 'banned' })
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof()), f.expected, f.deps), denied)
    f.db.users.set(USER, { role: 'changed', status: 'active' })
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof()), f.expected, f.deps), denied)
  })

  test('structural abuse: missing/duplicate/oversized/garbled headers, wrong method, content-type, no native marker', async () => {
    const f = await setup()
    const good = f.proof()
    const dup = f.request(good); dup.rawHeaders.push('x-openclaude-reauth-proof', good)
    const dupAuth = f.request(good); dupAuth.rawHeaders.push('authorization', String(dupAuth.headers.authorization))
    const get = f.request(good); get.method = 'GET'
    const reqs = [
      f.request(undefined), f.request(''), f.request('!!!notbase64!!!'), f.request('a'.repeat(5000)),
      f.request(Buffer.from('{"v":1}').toString('base64url')), f.request(Buffer.from('[]').toString('base64url')),
      f.request(Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(good, 'base64url').toString()), extra: 1 })).toString('base64url')),
      f.request(Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(good, 'base64url').toString()), v: 2 })).toString('base64url')),
      dup, dupAuth, get,
      f.request(good, { 'content-type': 'text/plain' }), f.request(good, { 'x-openclaude-client-mode': undefined }),
      f.request(good, { 'x-openclaude-client-mode': 'web' }), f.request(good, { authorization: undefined }),
      f.request(good, { authorization: 'Bearer oc-v3.container.synthetic' }),
    ]
    for (const req of reqs) await assert.rejects(requireNativeConfirmationPrincipalFromRequest(req, f.expected, f.deps), denied)
    assert.equal(parseReauthProofHeader(good)?.deviceId, DEVICE)
  })

  test('Ed25519/P-256 signatures cannot be swapped across the registered key type', async () => {
    const f = await setup('p256')
    const ed = makeDeviceKey('ed25519')
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(ed)), f.expected, f.deps), denied)
  })
})

describe('binding input validation', () => {
  test('device_id and device_public_key travel together; bad keys / ids / curves rejected', () => {
    const dk = makeDeviceKey('p256')
    assert.equal(parseNativeDeviceInput({}), null)
    assert.deepEqual(parseNativeDeviceInput({ device_id: DEVICE, device_public_key: dk.publicKey }), { deviceId: DEVICE, publicKey: dk.publicKey })
    for (const body of [
      { device_id: DEVICE }, { device_public_key: dk.publicKey }, { device_id: 'x', device_public_key: dk.publicKey },
      { device_id: DEVICE, device_public_key: 'AAAA' }, { device_id: DEVICE, device_public_key: `${dk.publicKey}=` }, { device_id: DEVICE, device_public_key: 5 },
    ]) assert.throws(() => parseNativeDeviceInput(body), (e: unknown) => (e as { status?: number }).status === 400, JSON.stringify(body))
  })

  test('binding requires a live refresh family for the same user; re-binding upserts', async () => {
    const f = await setup()
    await assert.rejects(bindNativeDevice({ userId: '999', deviceId: DEVICE, publicKey: f.dk.publicKey, rawRefreshToken: RAW_RT }, { runner: f.db.runner, key: TEST_KMS_KEY }), (e: unknown) => (e as { status?: number }).status === 401)
    const second = makeDeviceKey('ed25519')
    await bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: second.publicKey, rawRefreshToken: RAW_RT }, { runner: f.db.runner, key: TEST_KMS_KEY })
    assert.equal((await loadNativeDeviceBinding(USER, DEVICE, { runner: f.db.runner, key: TEST_KMS_KEY }))?.publicKey, second.publicKey)
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk)), f.expected, f.deps), denied, 'old key no longer valid')
  })
})

describe('Web confirmation path is untouched', () => {
  test('a native proof + Bearer without oc_rt/Origin/Sec-Fetch-Site never satisfies the web gate', async () => {
    const f = await setup()
    const req = f.request(f.proof())
    await assert.rejects(requireBrowserConfirmationPrincipal(req, { jwtSecret: JWT_SECRET, firstPartyOrigin: 'https://fixture.example', runner: f.db.runner }), /第一方/)
    const caller = await authenticateNativeConfirmationCaller(f.request(f.proof()), f.deps)
    assert.equal(caller.claims.sub, USER)
  })
})
