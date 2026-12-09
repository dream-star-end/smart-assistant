/**
 * OCV5-1168 device-bound ReauthProof (native confirmation path of browserConfirmation.ts &
 * system-assistant/browserHttp.ts) — covers T2 Finding #2 in full:
 *   - explicit `operation` (`challenge` / `confirm` / `deny` / `reconcile`) signed & verified
 *   - server-issued single-use `serverChallenge` bound to `(userId, actionId, previewHash, deviceId, operation)`
 *   - explicit `userVerified: true` + `userVerification` (`biometric` | `os_passcode`)
 *   - `enrolled_cert` vs `registered_device` trust tiers & live `desktop_devices` revocation check
 *   - anti-hijack `409 DEVICE_KEY_CONFLICT` on live binding overwrite/downgrade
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
import { bindNativeDevice, loadNativeDeviceBinding, parseNativeDeviceInput } from '../auth/nativeDeviceBinding.js'
import {
  issueNativeReauthChallenge, parseReauthProofHeader, reauthSigningPayload,
  type ReauthOperation, type ReauthProof,
} from '../auth/nativeReauthProof.js'
import { makeSystemActionsBrowserHandler } from '../system-assistant/browserHttp.js'
import { SystemOperationRegistry } from '../system-assistant/operations.js'
import { SystemActionsService } from '../system-assistant/service.js'
import {
  JWT_SECRET, TEST_KMS_KEY, makeDeviceKey, makeFakeDb, makeReq, makeRes, type DeviceKey,
} from './helpers/nativeAuthFakes.js'

const USER = '765'
const FAMILY = 'ec73b85d-f9ec-4d3b-b878-36c6754e6aa7'
const FAMILY2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const DEVICE = '3f2c1d9e-8a4b-4c6d-9e1f-0a1b2c3d4e5f'
const ACTION = '9b2f6f0e-1c3d-4e5f-8a7b-6c5d4e3f2a1b'
const PREVIEW = createHash('sha256').update('preview').digest('hex')
const CERT_FP = 'ab'.repeat(32)
const RAW_RT = randomBytes(32).toString('base64url')
const rtHash = createHash('sha256').update(Buffer.from(RAW_RT, 'base64url')).digest('hex')
const RAW_RT2 = randomBytes(32).toString('base64url')
const rtHash2 = createHash('sha256').update(Buffer.from(RAW_RT2, 'base64url')).digest('hex')

async function setup(alg: 'ed25519' | 'p256' = 'ed25519', opts: { enrolled?: boolean } = {}) {
  const db = makeFakeDb()
  db.users.set(USER, { role: 'user', status: 'active' })
  db.families.push({ userId: USER, familyId: FAMILY, sessionId: '91', role: 'user', live: true, rawTokenHash: rtHash })
  if (opts.enrolled) {
    db.enrolledDevices.push({ id: DEVICE, userId: USER, certFp: CERT_FP, live: true })
  }
  const dk = makeDeviceKey(alg)
  await bindNativeDevice(
    { userId: USER, deviceId: DEVICE, publicKey: dk.publicKey, rawRefreshToken: RAW_RT, ...(opts.enrolled ? { certFp: CERT_FP } : {}) },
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

  function proof(dkey: DeviceKey = dk, overrides: Partial<ReauthProof> = {}, resign = true): string {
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
  return { db, dk, deps, issueChallenge, proof, request, expected, access }
}

const denied = (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'REAUTH_PROOF_REQUIRED'

describe('ReauthProof — acceptance', () => {
  for (const alg of ['ed25519', 'p256'] as const) {
    test(`valid ${alg} proof with serverChallenge + operation + userVerified yields principal`, async () => {
      const f = await setup(alg)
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

  test('enrolled_cert binding: verifies live desktop_devices cert; revoking cert fails closed', async () => {
    const f = await setup('ed25519', { enrolled: true })
    const b = await loadNativeDeviceBinding(USER, DEVICE, { runner: f.db.runner, key: TEST_KMS_KEY })
    assert.equal(b?.trustTier, 'enrolled_cert')
    assert.equal(b?.certFp, CERT_FP)
    const sc1 = await f.issueChallenge('confirm')
    await requireNativeConfirmationPrincipalFromRequest(
      f.request(f.proof(f.dk, { serverChallenge: sc1 })),
      { ...f.expected, requireEnrolledCert: true },
      f.deps,
    )
    // Revoking the desktop device certificate immediately rejects future proofs
    f.db.enrolledDevices[0]!.live = false
    const sc2 = await f.issueChallenge('confirm')
    await assert.rejects(
      requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc2 })), f.expected, f.deps),
      denied,
    )
  })

  test('requireEnrolledCert rejects registered_device software keys', async () => {
    const f = await setup('ed25519', { enrolled: false })
    const sc = await f.issueChallenge('confirm')
    await assert.rejects(
      requireNativeConfirmationPrincipalFromRequest(
        f.request(f.proof(f.dk, { serverChallenge: sc })),
        { ...f.expected, requireEnrolledCert: true },
        f.deps,
      ),
      denied,
    )
  })
})

describe('ReauthProof — adversarial (Finding #2)', () => {
  test('arbitrary client-invented self-signature (unissued serverChallenge) is always rejected', async () => {
    const f = await setup()
    // Signed with the real device key, fresh timestamp, valid nonce — but serverChallenge was NOT issued by server!
    const forged = f.proof(f.dk, { serverChallenge: randomBytes(32).toString('base64url') })
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(forged), f.expected, f.deps), denied)
  })

  test('proof signed for `challenge` or `deny` CANNOT be replayed on `confirm` (operation binding)', async () => {
    const f = await setup()
    for (const op of ['challenge', 'deny', 'reconcile'] as const) {
      const sc = await f.issueChallenge(op)
      const h = f.proof(f.dk, { operation: op, serverChallenge: sc })
      await assert.rejects(
        requireNativeConfirmationPrincipalFromRequest(f.request(h), { ...f.expected, operation: 'confirm' }, f.deps),
        denied,
      )
      // And using a challenge issued for `challenge` while claiming `operation: 'confirm'` also fails
      const crossOp = f.proof(f.dk, { operation: 'confirm', serverChallenge: sc })
      await assert.rejects(
        requireNativeConfirmationPrincipalFromRequest(f.request(crossOp), { ...f.expected, operation: 'confirm' }, f.deps),
        denied,
      )
    }
  })

  test('reusing a consumed serverChallenge even with a brand-new nonce is rejected', async () => {
    const f = await setup()
    const sc = await f.issueChallenge('confirm')
    await requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc })), f.expected, f.deps)
    // Second proof has fresh nonce + fresh signature, but reuses the same serverChallenge
    await assert.rejects(
      requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc })), f.expected, f.deps),
      denied,
    )
  })

  test('replayed nonce (even with a new serverChallenge) is rejected', async () => {
    const f = await setup()
    const nonce = randomBytes(24).toString('base64url')
    const sc1 = await f.issueChallenge('confirm')
    const sc2 = await f.issueChallenge('confirm')
    await requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc1, nonce })), f.expected, f.deps)
    await assert.rejects(
      requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc2, nonce })), f.expected, f.deps),
      denied,
    )
  })

  test('concurrent replays: exactly one wins', async () => {
    const f = await setup()
    const sc = await f.issueChallenge('confirm')
    const h = f.proof(f.dk, { serverChallenge: sc })
    const results = await Promise.allSettled([1, 2, 3, 4].map(() => requireNativeConfirmationPrincipalFromRequest(f.request(h), f.expected, f.deps)))
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  })

  test('an invalid signature does NOT burn the valid serverChallenge or nonce', async () => {
    const f = await setup()
    const other = makeDeviceKey('ed25519')
    const sc = await f.issueChallenge('confirm')
    const nonce = randomBytes(24).toString('base64url')
    await assert.rejects(
      requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(other, { serverChallenge: sc, nonce })), f.expected, f.deps),
      denied,
    )
    // Real key still succeeds with the same serverChallenge + nonce
    await requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc, nonce })), f.expected, f.deps)
  })

  test('tampering with any signed field invalidates the signature', async () => {
    const f = await setup()
    const sc = await f.issueChallenge('confirm')
    const base = JSON.parse(Buffer.from(f.proof(f.dk, { serverChallenge: sc }), 'base64url').toString('utf8')) as ReauthProof
    const mutations: Array<Record<string, unknown>> = [
      { nonce: randomBytes(24).toString('base64url') },
      { timestamp: base.timestamp + 1 },
      { biometricAt: base.biometricAt + 1 },
      { userVerification: 'os_passcode' },
      { userVerified: false },
      { operation: 'deny' },
      { previewHash: createHash('sha256').update('other').digest('hex') },
    ]
    for (const m of mutations) {
      const header = Buffer.from(JSON.stringify({ ...base, ...m })).toString('base64url')
      const expected = typeof m.previewHash === 'string' ? { ...f.expected, previewHash: m.previewHash } : f.expected
      await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(header), expected, f.deps), denied, JSON.stringify(m))
    }
  })

  test('stale / far-future timestamps or biometric gesture are rejected', async () => {
    const f = await setup()
    const now = Date.now()
    for (const o of [
      { timestamp: now - 5 * 60_000 - 5_000 },
      { biometricAt: now - 5 * 60_000 - 5_000 },
      { timestamp: now + 31_000 },
      { biometricAt: now + 31_000 },
      { timestamp: now - 10_000, biometricAt: now + 25_000 },
    ]) {
      const sc = await f.issueChallenge('confirm')
      await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc, ...o })), f.expected, f.deps), denied)
    }
  })

  test('revoked family, disabled account, role drift or structural abuse fail closed', async () => {
    const f = await setup()
    const sc1 = await f.issueChallenge('confirm')
    f.db.families[0]!.live = false
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc1 })), f.expected, f.deps), denied)
    f.db.families[0]!.live = true
    f.db.users.set(USER, { role: 'user', status: 'banned' })
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc1 })), f.expected, f.deps), denied)
    f.db.users.set(USER, { role: 'changed', status: 'active' })
    await assert.rejects(requireNativeConfirmationPrincipalFromRequest(f.request(f.proof(f.dk, { serverChallenge: sc1 })), f.expected, f.deps), denied)

    // userVerified: false rejected at parse time
    const badUv = Buffer.from(JSON.stringify({
      ...JSON.parse(Buffer.from(f.proof(f.dk, { serverChallenge: sc1 }), 'base64url').toString()),
      userVerified: false,
    })).toString('base64url')
    assert.equal(parseReauthProofHeader(badUv), null)
  })
})

describe('Device binding security (anti-hijack & enrolled cert)', () => {
  test('device_id / device_public_key / device_cert_fp validation', () => {
    const dk = makeDeviceKey('p256')
    assert.equal(parseNativeDeviceInput({}), null)
    assert.deepEqual(parseNativeDeviceInput({ device_id: DEVICE, device_public_key: dk.publicKey, device_cert_fp: CERT_FP }), { deviceId: DEVICE, publicKey: dk.publicKey, certFp: CERT_FP })
    for (const body of [
      { device_id: DEVICE },
      { device_public_key: dk.publicKey },
      { device_cert_fp: CERT_FP },
      { device_id: DEVICE, device_public_key: dk.publicKey, device_cert_fp: 'not-hex' },
      { device_id: DEVICE, device_public_key: 'AAAA' },
    ]) assert.throws(() => parseNativeDeviceInput(body), (e: unknown) => (e as { status?: number }).status === 400)
  })

  test('un-enrolled certFp → 403 DEVICE_NOT_ENROLLED; another live session cannot hijack/downgrade a bound device (409)', async () => {
    const f = await setup('ed25519', { enrolled: true })
    // Second live session for same user
    f.db.families.push({ userId: USER, familyId: FAMILY2, sessionId: '92', role: 'user', live: true, rawTokenHash: rtHash2 })
    const attackerKey = makeDeviceKey('ed25519')

    // Trying to hijack DEVICE with a different key while FAMILY is still live → 409 DEVICE_KEY_CONFLICT
    await assert.rejects(
      bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: attackerKey.publicKey, rawRefreshToken: RAW_RT2 }, { runner: f.db.runner, key: TEST_KMS_KEY }),
      (e: unknown) => (e as { status?: number; code?: string }).status === 409 && (e as { code?: string }).code === 'DEVICE_KEY_CONFLICT',
    )
    // Trying to downgrade enrolled_cert → registered_device from another live session even with same key → 409
    await assert.rejects(
      bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: f.dk.publicKey, rawRefreshToken: RAW_RT2 }, { runner: f.db.runner, key: TEST_KMS_KEY }),
      (e: unknown) => (e as { status?: number; code?: string }).status === 409,
    )
    // Bogus certFp → 403 DEVICE_NOT_ENROLLED
    await assert.rejects(
      bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: f.dk.publicKey, certFp: 'ff'.repeat(32), rawRefreshToken: RAW_RT }, { runner: f.db.runner, key: TEST_KMS_KEY }),
      (e: unknown) => (e as { status?: number; code?: string }).status === 403 && (e as { code?: string }).code === 'DEVICE_NOT_ENROLLED',
    )
    // Once original family is revoked, re-binding succeeds
    f.db.families[0]!.live = false
    const rebound = await bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: attackerKey.publicKey, rawRefreshToken: RAW_RT2 }, { runner: f.db.runner, key: TEST_KMS_KEY })
    assert.equal(rebound.publicKey, attackerKey.publicKey)
  })
})

describe('End-to-end native confirmation via makeSystemActionsBrowserHandler', () => {
  test('reauth-challenge -> challenge -> confirm works; Web gets 404 on reauth-challenge; cross-op replay fails', async (t) => {
    const db = makeFakeDb()
    db.users.set(USER, { role: 'user', status: 'active' })
    db.families.push({ userId: USER, familyId: FAMILY, sessionId: '91', role: 'user', live: true, rawTokenHash: rtHash })
    const dk = makeDeviceKey('ed25519')
    await bindNativeDevice({ userId: USER, deviceId: DEVICE, publicKey: dk.publicKey, rawRefreshToken: RAW_RT }, { runner: db.runner })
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
      return Buffer.from(JSON.stringify({ ...p, signature: dk.signer(reauthSigningPayload(p)) })).toString('base64url')
    }

    // Web caller gets 404 on native-only /reauth-challenge
    await assert.rejects(
      handle(makeReq({ method: 'POST', url: `/api/auth/system-actions/${proposal.id}/reauth-challenge`, headers: { authorization: `Bearer ${access}` }, body: { deviceId: DEVICE, operation: 'challenge' } }), makeRes().res),
      (e: unknown) => (e as { status?: number }).status === 404,
    )

    // 1. Native caller fetches serverChallenge for `challenge`
    const rcRes = makeRes()
    await handle(
      makeReq({ method: 'POST', url: `/api/auth/system-actions/${proposal.id}/reauth-challenge`, headers: { authorization: `Bearer ${access}`, 'x-openclaude-client-mode': 'native' }, body: { deviceId: DEVICE, operation: 'challenge' } }),
      rcRes.res,
    )
    assert.equal(rcRes.statusCode, 200)
    const { serverChallenge, previewHash } = JSON.parse(rcRes.body) as { serverChallenge: string; previewHash: string }

    // 2. Native caller calls /challenge with ReauthProof(operation='challenge', serverChallenge)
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

    // 3. Replaying a proof signed for `challenge` on `/confirm` fails 403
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

    // 4. Native caller calls /confirm with ReauthProof(operation='confirm', serverChallenge=ledgerNonce)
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
