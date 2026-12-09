/**
 * OCV5-1168 device-bound ReauthProof (native confirmation path of browserConfirmation.ts &
 * system-assistant/browserHttp.ts) — covers T2 R1 + R2:
 *   - explicit `operation` (`challenge` / `confirm` / `deny` / `reconcile`) signed & verified
 *   - server-issued single-use `serverChallenge` bound to `(userId, actionId, previewHash, deviceId, operation)`
 *   - explicit `userVerified: true` + `userVerification` (`biometric` | `os_passcode`)
 *   - cryptographic X.509 certificate proof-of-possession (`device_cert_pem` + `device_cert_proof` +
 *     `device_cert_proof_at`) required for `enrolled_cert`; bare `device_cert_fp` rejected
 *   - fail-closed trust anchor: software `registered_device` keys are REJECTED by default on high-risk
 *     confirmation and `/reauth-challenge`; only active `enrolled_cert` devices pass
 *   - atomic concurrent device binding: racing sessions cannot overwrite first-binder's public key
 *   - end-to-end native flow on real `makeSystemActionsBrowserHandler`
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { z } from 'zod'
import { SystemActionStore } from '../../../storage/src/systemActions.js'
import {
  authenticateNativeConfirmationCaller, requireBrowserConfirmationPrincipal, requireNativeConfirmationPrincipalFromRequest,
} from '../auth/browserConfirmation.js'
import { signAccess } from '../auth/jwt.js'
import {
  bindNativeDevice, deviceCertBindingPayload, loadNativeDeviceBinding, parseNativeDeviceInput,
} from '../auth/nativeDeviceBinding.js'
import {
  issueNativeReauthChallenge, parseReauthProofHeader, reauthSigningPayload,
  type ReauthOperation, type ReauthProof,
} from '../auth/nativeReauthProof.js'
import { makeSystemActionsBrowserHandler } from '../system-assistant/browserHttp.js'
import { SystemOperationRegistry } from '../system-assistant/operations.js'
import { SystemActionsService } from '../system-assistant/service.js'
import {
  JWT_SECRET, TEST_KMS_KEY, makeDeviceKey, makeEnrolledCert, makeFakeDb, makeReq, makeRes,
  type DeviceKey, type EnrolledCertFixture,
} from './helpers/nativeAuthFakes.js'

const USER = '765'
const FAMILY = 'ec73b85d-f9ec-4d3b-b878-36c6754e6aa7'
const FAMILY2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const DEVICE = '3f2c1d9e-8a4b-4c6d-9e1f-0a1b2c3d4e5f'
const ACTION = '9b2f6f0e-1c3d-4e5f-8a7b-6c5d4e3f2a1b'
const PREVIEW = createHash('sha256').update('preview').digest('hex')
const RAW_RT = randomBytes(32).toString('base64url')
const rtHash = createHash('sha256').update(Buffer.from(RAW_RT, 'base64url')).digest('hex')
const RAW_RT2 = randomBytes(32).toString('base64url')
const rtHash2 = createHash('sha256').update(Buffer.from(RAW_RT2, 'base64url')).digest('hex')

function makeCertPoP(cert: EnrolledCertFixture, deviceId: string, publicKey = cert.publicKey, proofAt = Date.now(), signerOverride?: (m: string) => string) {
  const msg = deviceCertBindingPayload({ deviceId, publicKey, certFp: cert.certFp, proofAt })
  const certProof = (signerOverride ?? cert.signer)(msg)
  return { certPem: cert.certPem, certProof, certProofAt: proofAt }
}

async function setup(alg: 'ed25519' | 'p256' = 'ed25519', opts: { enrolled?: boolean } = { enrolled: true }) {
  const enrolled = opts.enrolled ?? true
  const db = makeFakeDb()
  db.users.set(USER, { role: 'user', status: 'active' })
  db.families.push({ userId: USER, familyId: FAMILY, sessionId: '91', role: 'user', live: true, rawTokenHash: rtHash })
  const cert = makeEnrolledCert(alg)
  if (enrolled) {
    db.enrolledDevices.push({ id: DEVICE, userId: USER, certFp: cert.certFp, live: true })
  }
  await bindNativeDevice(
    {
      userId: USER,
      deviceId: DEVICE,
      publicKey: cert.publicKey,
      rawRefreshToken: RAW_RT,
      ...(enrolled ? makeCertPoP(cert, DEVICE) : {}),
    },
    { runner: db.runner, key: TEST_KMS_KEY },
  )
  const access = (await signAccess({ sub: USER, role: 'user' }, JWT_SECRET)).token
  const deps = { jwtSecret: JWT_SECRET, runner: db.runner, kmsKey: TEST_KMS_KEY }

  async function issueChallenge(operation: ReauthOperation = 'confirm', over: Partial<{ userId: string; actionId: string; previewHash: string; deviceId: string }> = {}) {
    const issued = await issueNativeReauthChallenge(
      {
        userId: over.userId ?? USER,
        actionId: over.actionId ?? ACTION,
        previewHash: over.previewHash ?? PREVIEW,
        deviceId: over.deviceId ?? DEVICE,
        operation,
      },
      { runner: db.runner, key: TEST_KMS_KEY },
    )
    return issued.serverChallenge
  }

  function proof(dkey: DeviceKey = cert, overrides: Partial<ReauthProof> = {}, resign = true): string {
    const now = Date.now()
    const p: ReauthProof = {
      v: 1,
      operation: 'confirm',
      actionId: ACTION,
      previewHash: PREVIEW,
      serverChallenge: randomBytes(32).toString('base64url'),
      nonce: randomBytes(24).toString('base64url'),
      timestamp: now,
      biometricAt: now - 1000,
      userVerified: true,
      userVerification: 'biometric',
      deviceId: DEVICE,
      signature: '',
      ...overrides,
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

  const expected = { operation: 'confirm' as ReauthOperation, actionId: ACTION, previewHash: PREVIEW, deviceId: DEVICE }
  return { db, dk: cert, cert, deps, issueChallenge, proof, request, expected, access }
}

const denied = (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'REAUTH_PROOF_REQUIRED'

describe('ReauthProof — enrolled_cert acceptance & fail-closed software-key rejection (Residual #3)', () => {
  for (const alg of ['ed25519', 'p256'] as const) {
    test(`valid ${alg} enrolled_cert (with real X.509 cert PoP) yields principal`, async () => {
      const f = await setup(alg, { enrolled: true })
      const b = await loadNativeDeviceBinding(USER, DEVICE, { runner: f.db.runner, key: TEST_KMS_KEY })
      assert.equal(b?.trustTier, 'enrolled_cert')
      assert.equal(b?.certFp, f.cert.certFp)

      const serverChallenge = await f.issueChallenge('confirm')
      const p = await requireNativeConfirmationPrincipalFromRequest(
        f.request(f.proof(f.dk, { serverChallenge, userVerification: 'os_passcode' })),
        { ...f.expected, serverChallenge },
        f.deps,
      )
      assert.equal(p.id, USER)
      assert.equal(p.role, 'user')
      assert.equal(p.refreshFamilyId, FAMILY)
      assert.equal(p.refreshSessionId, '91')
      assert.ok(p.accessJti.length > 0)
    })
  }

  test('fail-closed default: software registered_device key is REJECTED on high-risk confirmation even with userVerified:true + serverChallenge', async () => {
    const f = await setup('ed25519', { enrolled: false })
    const b = await loadNativeDeviceBinding(USER, DEVICE, { runner: f.db.runner, key: TEST_KMS_KEY })
    assert.equal(b?.trustTier, 'registered_device')
    const sc = await f.issueChallenge('confirm')
    await assert.rejects(
      requireNativeConfirmationPrincipalFromRequest(
        f.request(f.proof(f.dk, { serverChallenge: sc, userVerified: true })),
        f.expected,
        f.deps,
      ),
      denied,
      'software key without enrolled_cert MUST be rejected by default',
    )
  })

  test('revoking desktop_devices cert immediately fails closed on future proofs', async () => {
    const f = await setup('ed25519', { enrolled: true })
    const sc1 = await f.issueChallenge('confirm')
    await requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc1 })), f.expected, f.deps)
    f.db.enrolledDevices[0]!.live = false
    const sc2 = await f.issueChallenge('confirm')
    await assert.rejects(
      requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc2 })), f.expected, f.deps),
      denied,
    )
  })
})

describe('ReauthProof — adversarial (operation, serverChallenge, replay, tamper)', () => {
  test('arbitrary client-invented self-signature (unissued serverChallenge) is always rejected', async () => {
    const f = await setup()
    const forged = f.proof(f.dk, { serverChallenge: randomBytes(32).toString('base64url') })
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(forged), f.expected, f.deps), denied)
  })

  test('proof signed for `challenge` / `deny` / `reconcile` CANNOT be replayed on `confirm`', async () => {
    const f = await setup()
    for (const op of ['challenge', 'deny', 'reconcile'] as const) {
      const sc = await f.issueChallenge(op)
      await assert.rejects(
        requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { operation: op, serverChallenge: sc })), f.expected, f.deps),
        denied,
      )
      await assert.rejects(
        requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { operation: 'confirm', serverChallenge: sc })), f.expected, f.deps),
        denied,
      )
    }
  })

  test('reusing a consumed serverChallenge or replayed nonce is rejected; concurrent replays allow exactly 1', async () => {
    const f = await setup()
    const sc = await f.issueChallenge('confirm')
    const h = f.proof(f.dk, { serverChallenge: sc })
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => requireNativeConfirmationPrincipalFromRequest(f.request(h), f.expected, f.deps)))
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc })), f.expected, f.deps), denied)

    const nonce = randomBytes(24).toString('base64url')
    const sc1 = await f.issueChallenge('confirm')
    const sc2 = await f.issueChallenge('confirm')
    await requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc1, nonce })), f.expected, f.deps)
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc2, nonce })), f.expected, f.deps), denied)
  })

  test('invalid signature does NOT burn the valid serverChallenge or nonce', async () => {
    const f = await setup()
    const other = makeDeviceKey('ed25519')
    const sc = await f.issueChallenge('confirm')
    const nonce = randomBytes(24).toString('base64url')
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(other, { serverChallenge: sc, nonce })), f.expected, f.deps), denied)
    await requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc, nonce })), f.expected, f.deps)
  })

  test('tampering, stale/skewed timestamps, revoked family, banned account, role drift, userVerified:false all fail closed', async () => {
    const f = await setup()
    const sc = await f.issueChallenge('confirm')
    const base = JSON.parse(Buffer.from(f.proof(f.dk, { serverChallenge: sc }), 'base64url').toString('utf8')) as ReauthProof
    for (const m of [
      { nonce: randomBytes(24).toString('base64url') },
      { timestamp: base.timestamp + 1 },
      { userVerification: 'os_passcode' },
      { userVerified: false },
      { operation: 'deny' },
      { previewHash: createHash('sha256').update('other').digest('hex') },
    ] as Array<Record<string, unknown>>) {
      const header = Buffer.from(JSON.stringify({ ...base, ...m })).toString('base64url')
      const expected = typeof m.previewHash === 'string' ? { ...f.expected, previewHash: m.previewHash } : f.expected
      await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(header), expected, f.deps), denied)
    }
    assert.equal(parseReauthProofHeader(Buffer.from(JSON.stringify({ ...base, userVerified: false })).toString('base64url')), null)

    const now = Date.now()
    for (const o of [{ timestamp: now - 5 * 60_000 - 5_000 }, { biometricAt: now + 31_000 }]) {
      const s = await f.issueChallenge('confirm')
      await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: s, ...o })), f.expected, f.deps), denied)
    }

    f.db.families[0]!.live = false
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc })), f.expected, f.deps), denied)
    f.db.families[0]!.live = true
    f.db.users.set(USER, { role: 'changed', status: 'active' })
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc })), f.expected, f.deps), denied)
  })
})

describe('Device binding — cert PoP & atomic concurrent bind protection (Residuals #1 & #3)', () => {
  test('bare device_cert_fp is rejected (400); forged/wrong-key/expired/stale cert PoP is rejected (403)', async () => {
    const cert = makeEnrolledCert('ed25519')
    // Self-reported fingerprint alone MUST be rejected at parse time!
    assert.throws(
      () => parseNativeDeviceInput({ device_id: DEVICE, device_public_key: cert.publicKey, device_cert_fp: cert.certFp }),
      (e: unknown) => (e as { status?: number }).status === 400,
    )
    const validPop = makeCertPoP(cert, DEVICE)
    const parsed = parseNativeDeviceInput({
      device_id: DEVICE,
      device_public_key: cert.publicKey,
      device_cert_pem: validPop.certPem,
      device_cert_proof: validPop.certProof,
      device_cert_proof_at: validPop.certProofAt,
    })
    assert.equal(parsed?.certPem, cert.certPem)

    const db = makeFakeDb()
    db.users.set(USER, { role: 'user', status: 'active' })
    db.families.push({ userId: USER, familyId: FAMILY, sessionId: '91', role: 'user', live: true, rawTokenHash: rtHash })
    db.enrolledDevices.push({ id: DEVICE, userId: USER, certFp: cert.certFp, live: true })

    // 1. Cert signed by a DIFFERENT private key (attacker knows public certPem, lacks private key!) → 403 DEVICE_CERT_PROOF_INVALID
    const attackerKey = makeDeviceKey('ed25519')
    const forgedPop = makeCertPoP(cert, DEVICE, cert.publicKey, Date.now(), attackerKey.signer)
    await assert.rejects(
      bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: cert.publicKey, rawRefreshToken: RAW_RT, ...forgedPop }, { runner: db.runner, key: TEST_KMS_KEY }),
      (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'DEVICE_CERT_PROOF_INVALID',
    )

    // 2. Expired X.509 cert → 403 DEVICE_CERT_PROOF_INVALID
    const expiredCert = makeEnrolledCert('ed25519', { expired: true })
    db.enrolledDevices.push({ id: DEVICE, userId: USER, certFp: expiredCert.certFp, live: true })
    await assert.rejects(
      bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: expiredCert.publicKey, rawRefreshToken: RAW_RT, ...makeCertPoP(expiredCert, DEVICE) }, { runner: db.runner, key: TEST_KMS_KEY }),
      (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'DEVICE_CERT_PROOF_INVALID',
    )

    // 3. Stale proofAt (> 5 min old) → 403 DEVICE_CERT_PROOF_INVALID
    const stalePop = makeCertPoP(cert, DEVICE, cert.publicKey, Date.now() - 6 * 60_000)
    await assert.rejects(
      bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: cert.publicKey, rawRefreshToken: RAW_RT, ...stalePop }, { runner: db.runner, key: TEST_KMS_KEY }),
      (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'DEVICE_CERT_PROOF_INVALID',
    )

    // 4. Valid cert PoP but NOT registered in desktop_devices → 403 DEVICE_NOT_ENROLLED
    const unknownCert = makeEnrolledCert('p256')
    await assert.rejects(
      bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: unknownCert.publicKey, rawRefreshToken: RAW_RT, ...makeCertPoP(unknownCert, DEVICE) }, { runner: db.runner, key: TEST_KMS_KEY }),
      (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'DEVICE_NOT_ENROLLED',
    )
  })

  test('Residual #1: concurrent bindNativeDevice race for same (userId, deviceId) — 1 wins, 1 gets 409, first-binder key preserved', async () => {
    const db = makeFakeDb()
    db.users.set(USER, { role: 'user', status: 'active' })
    db.families.push({ userId: USER, familyId: FAMILY, sessionId: '91', role: 'user', live: true, rawTokenHash: rtHash })
    db.families.push({ userId: USER, familyId: FAMILY2, sessionId: '92', role: 'user', live: true, rawTokenHash: rtHash2 })
    const keyA = makeDeviceKey('ed25519')
    const keyB = makeDeviceKey('ed25519')

    const [resA, resB] = await Promise.allSettled([
      bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: keyA.publicKey, rawRefreshToken: RAW_RT }, { runner: db.runner, key: TEST_KMS_KEY }),
      bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: keyB.publicKey, rawRefreshToken: RAW_RT2 }, { runner: db.runner, key: TEST_KMS_KEY }),
    ])
    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled')
    const rejected = [resA, resB].filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1, 'exactly one concurrent binder must win')
    assert.equal(rejected.length, 1, 'concurrent loser must fail with conflict')
    assert.equal((rejected[0] as PromiseRejectedResult).reason.status, 409)
    assert.equal((rejected[0] as PromiseRejectedResult).reason.code, 'DEVICE_KEY_CONFLICT')
    const winner = (fulfilled[0] as PromiseFulfilledResult<{ publicKey: string }>).value
    const stored = await loadNativeDeviceBinding(USER, DEVICE, { runner: db.runner, key: TEST_KMS_KEY })
    assert.equal(stored?.publicKey, winner.publicKey, 'winner key must not be overwritten')
  })

  test('live enrolled_cert binding cannot be downgraded by another active session (409); succeeds after original family revoked', async () => {
    const f = await setup('ed25519', { enrolled: true })
    f.db.families.push({ userId: USER, familyId: FAMILY2, sessionId: '92', role: 'user', live: true, rawTokenHash: rtHash2 })
    const attackerKey = makeDeviceKey('ed25519')
    await assert.rejects(
      bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: f.dk.publicKey, rawRefreshToken: RAW_RT2 }, { runner: f.db.runner, key: TEST_KMS_KEY }),
      (e: unknown) => (e as { status?: number; code?: string }).status === 409 && (e as { code?: string }).code === 'DEVICE_KEY_CONFLICT',
    )
    f.db.families[0]!.live = false
    const rebound = await bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: attackerKey.publicKey, rawRefreshToken: RAW_RT2 }, { runner: f.db.runner, key: TEST_KMS_KEY })
    assert.equal(rebound.publicKey, attackerKey.publicKey)
  })
})

describe('End-to-end native confirmation via makeSystemActionsBrowserHandler', () => {
  test('software key rejected 403 on /reauth-challenge; enrolled_cert passes /reauth-challenge -> /challenge -> /confirm', async (t) => {
    const db = makeFakeDb()
    db.users.set(USER, { role: 'user', status: 'active' })
    db.families.push({ userId: USER, familyId: FAMILY, sessionId: '91', role: 'user', live: true, rawTokenHash: rtHash })
    const softDevice = randomUUID()
    const softKey = makeDeviceKey('ed25519')
    await bindNativeDevice({ userId: USER, deviceId: softDevice, publicKey: softKey.publicKey, rawRefreshToken: RAW_RT }, { runner: db.runner })

    const cert = makeEnrolledCert('ed25519')
    db.enrolledDevices.push({ id: DEVICE, userId: USER, certFp: cert.certFp, live: true })
    await bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: cert.publicKey, rawRefreshToken: RAW_RT, ...makeCertPoP(cert, DEVICE) }, { runner: db.runner })
    const access = (await signAccess({ sub: USER, role: 'user' }, JWT_SECRET)).token

    let effects = 0
    const ledger = new SystemActionStore({ dbPath: join(mkdtempSync(join(tmpdir(), 'oc-native-sys-')), 'actions.db'), key: randomBytes(32) })
    t.after(() => ledger.close())
    const schema = z.object({ enabled: z.boolean() }).strict()
    const registry = new SystemOperationRegistry([{
      id: 'fixture.native', version: 1, title: '原生确认测试', topic: 'preferences', effect: 'write', executor: 'master', roles: ['user'],
      input: { enabled: 'boolean' }, schema, frozenSchema: schema, authorize: async () => {}, authorizeExecution: async () => {},
      prepare: async (_actor, args) => ({ args, resourceKey: 'k', expectedVersion: '1', preview: {
        title: '原生确认测试', description: 'd', scope: 's', before: [], after: [], destructive: false, consequences: [], price: { kind: 'none', label: '无' },
      } }),
      execute: async () => { effects++; return { summary: 'ok', completion: 'done' } },
    }])
    const service = new SystemActionsService(ledger, registry, randomUUID())
    const proposal = await service.prepare({ userId: USER, role: 'user', sessionId: 's', agentId: 'a' }, 'fixture.native', { enabled: true }, randomUUID())
    const handle = makeSystemActionsBrowserHandler({ service, runner: db.runner, jwtSecret: JWT_SECRET, firstPartyOrigin: 'https://fixture.example' })

    const signProof = (op: ReauthOperation, serverChallenge: string, previewHash: string) => {
      const now = Date.now()
      const p: Omit<ReauthProof, 'signature'> = {
        v: 1, operation: op, actionId: proposal.id, previewHash, serverChallenge,
        nonce: randomBytes(24).toString('base64url'), timestamp: now, biometricAt: now - 500,
        userVerified: true, userVerification: 'biometric', deviceId: DEVICE,
      }
      return Buffer.from(JSON.stringify({ ...p, signature: cert.signer(reauthSigningPayload(p)) })).toString('base64url')
    }

    // Software key rejected on /reauth-challenge (fail-closed!)
    await assert.rejects(
      handle(makeReq({ method: 'POST', url: `/api/auth/system-actions/${proposal.id}/reauth-challenge`, headers: { authorization: `Bearer ${access}`, 'x-openclaude-client-mode': 'native' }, body: { deviceId: softDevice, operation: 'challenge' } }), makeRes().res),
      denied,
    )

    // Web caller gets 404 on native-only /reauth-challenge
    await assert.rejects(
      handle(makeReq({ method: 'POST', url: `/api/auth/system-actions/${proposal.id}/reauth-challenge`, headers: { authorization: `Bearer ${access}` }, body: { deviceId: DEVICE, operation: 'challenge' } }), makeRes().res),
      (e: unknown) => (e as { status?: number }).status === 404,
    )

    // 1. Enrolled cert device fetches serverChallenge for `challenge`
    const rcRes = makeRes()
    await handle(
      makeReq({ method: 'POST', url: `/api/auth/system-actions/${proposal.id}/reauth-challenge`, headers: { authorization: `Bearer ${access}`, 'x-openclaude-client-mode': 'native' }, body: { deviceId: DEVICE, operation: 'challenge' } }),
      rcRes.res,
    )
    assert.equal(rcRes.statusCode, 200)
    const { serverChallenge, previewHash } = JSON.parse(rcRes.body) as { serverChallenge: string; previewHash: string }

    // 2. Native /challenge
    const chRes = makeRes()
    await handle(
      makeReq({
        method: 'POST', url: `/api/auth/system-actions/${proposal.id}/challenge`,
        headers: { authorization: `Bearer ${access}`, 'x-openclaude-client-mode': 'native', 'x-openclaude-reauth-proof': signProof('challenge', serverChallenge, previewHash) },
        body: { deviceId: DEVICE, previewHash },
      }),
      chRes.res,
    )
    assert.equal(chRes.statusCode, 200)
    const { nonce: ledgerNonce } = JSON.parse(chRes.body) as { nonce: string }

    // 3. Cross-operation replay fails
    await assert.rejects(
      handle(
        makeReq({
          method: 'POST', url: `/api/auth/system-actions/${proposal.id}/confirm`,
          headers: { authorization: `Bearer ${access}`, 'x-openclaude-client-mode': 'native', 'x-openclaude-reauth-proof': signProof('challenge', ledgerNonce, previewHash) },
          body: { deviceId: DEVICE, previewHash, nonce: ledgerNonce },
        }),
        makeRes().res,
      ),
      denied,
    )
    assert.equal(effects, 0)

    // 4. Native /confirm succeeds
    const okRes = makeRes()
    await handle(
      makeReq({
        method: 'POST', url: `/api/auth/system-actions/${proposal.id}/confirm`,
        headers: { authorization: `Bearer ${access}`, 'x-openclaude-client-mode': 'native', 'x-openclaude-reauth-proof': signProof('confirm', ledgerNonce, previewHash) },
        body: { deviceId: DEVICE, previewHash, nonce: ledgerNonce },
      }),
      okRes.res,
    )
    assert.equal(okRes.statusCode, 200)
    assert.equal((JSON.parse(okRes.body) as { state: string }).state, 'succeeded')
    assert.equal(effects, 1)
  })
})

describe('Web confirmation path is untouched', () => {
  test('a native proof + Bearer without oc_rt/Origin/Sec-Fetch-Site never satisfies the web gate', async () => {
    const f = await setup()
    const sc = await f.issueChallenge('confirm')
    const req = f.request(f.proof(f.dk, { serverChallenge: sc }))
    await assert.rejects(requireBrowserConfirmationPrincipal(req, { jwtSecret: JWT_SECRET, firstPartyOrigin: 'https://fixture.example', runner: f.db.runner }), /第一方/)
    const caller = await authenticateNativeConfirmationCaller(f.request(f.proof(f.dk, { serverChallenge: sc })), f.deps)
    assert.equal(caller.claims.sub, USER)
  })
})
