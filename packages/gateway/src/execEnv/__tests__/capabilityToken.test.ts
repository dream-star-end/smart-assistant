import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'
import { type LimitHitEvent, createLimitRegistry } from '@openclaude/kernel'
import {
  CAPABILITY_TOKEN_LIMIT_IDS,
  CAPABILITY_TOKEN_PREFIX,
  createCapabilityTokenAuthority,
  mintCapabilityToken,
  rfc2104HmacSha256,
  verifyCapabilityToken,
  type CapabilityTokenClaimInput,
} from '../index.js'

const TEST_SIGNING_KEY = randomBytes(32)
const OTHER_SIGNING_KEY = randomBytes(32)

function baseClaim(overrides: Partial<CapabilityTokenClaimInput> = {}): CapabilityTokenClaimInput {
  return {
    process_id: 'proc-alpha:1',
    lease_epoch: '5',
    capability_ref: 'fs.write@1.0.0',
    sub: 'agent/coding-assistant',
    aud: 'exec-env/tool-broker',
    exp: 1_700_000_060,
    ...overrides,
  }
}

describe('OCP-04 capabilityToken mint/verify & lease_epoch fencing', () => {
  it('mints occap1.<canonicalJson>.<hmac> and verifies round-trip claims', () => {
    const keyCopy = Uint8Array.from(TEST_SIGNING_KEY)
    const claim = baseClaim()
    const token = mintCapabilityToken(keyCopy, claim)
    const parts = token.split('.')
    assert.equal(parts.length, 3)
    assert.equal(parts[0], CAPABILITY_TOKEN_PREFIX)

    // Canonical JSON sorts object keys lexicographically by UTF-8 byte order.
    const decoded = Buffer.from(parts[1]!, 'base64url').toString('utf8')
    assert.equal(
      decoded,
      '{"aud":"exec-env/tool-broker","capability_ref":"fs.write@1.0.0","exp":1700000060,"lease_epoch":"5","process_id":"proc-alpha:1","sub":"agent/coding-assistant"}',
    )

    // Mutating caller key copy after minting does not affect independent verification.
    keyCopy.fill(0)
    const res = verifyCapabilityToken(TEST_SIGNING_KEY, token, {
      nowSec: 1_700_000_059,
      expectedAud: 'exec-env/tool-broker',
      minLeaseEpoch: '5',
    })
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.deepEqual(res.claim, claim)
      assert.equal(Object.isFrozen(res.claim), true)
    }
  })

  it('rejects tampered payload, tampered signature, wrong secret, malformed & non-canonical tokens', () => {
    const token = mintCapabilityToken(TEST_SIGNING_KEY, baseClaim())
    const [prefix, payloadB64, sigB64] = token.split('.')

    // Tampered payload
    const forgedPayload = Buffer.from(
      JSON.stringify(baseClaim({ aud: 'exec-env/admin' })),
      'utf8',
    ).toString('base64url')
    const tamperedPayload = verifyCapabilityToken(
      TEST_SIGNING_KEY,
      `${prefix}.${forgedPayload}.${sigB64}`,
      { nowSec: 1_700_000_000 },
    )
    assert.equal(tamperedPayload.ok, false)
    if (!tamperedPayload.ok) assert.equal(tamperedPayload.code, 'INVALID_SIGNATURE')

    // Tampered signature
    const flippedSig = `${sigB64!.slice(0, -1)}${sigB64!.endsWith('A') ? 'B' : 'A'}`
    const tamperedSig = verifyCapabilityToken(
      TEST_SIGNING_KEY,
      `${prefix}.${payloadB64}.${flippedSig}`,
      { nowSec: 1_700_000_000 },
    )
    assert.equal(tamperedSig.ok, false)
    if (!tamperedSig.ok) assert.equal(tamperedSig.code, 'INVALID_SIGNATURE')

    // Wrong secret (both full-length and short)
    for (const wrong of [OTHER_SIGNING_KEY, 'short-wrong']) {
      const res = verifyCapabilityToken(wrong, token, { nowSec: 1_700_000_000 })
      assert.equal(res.ok, false)
      if (!res.ok) assert.equal(res.code, 'INVALID_SIGNATURE')
    }

    // Malformed format / wrong prefix
    for (const bad of ['', 'not-a-token', `octk1.${payloadB64}.${sigB64}`, `${prefix}.${payloadB64}.bad+sig`]) {
      const res = verifyCapabilityToken(TEST_SIGNING_KEY, bad, { nowSec: 1_700_000_000 })
      assert.equal(res.ok, false)
      if (!res.ok) assert.equal(res.code, 'MALFORMED_TOKEN')
    }

    // Non-canonical JSON payload signed with valid secret must still be rejected
    const nonCanonicalJson = JSON.stringify({
      sub: 'agent/coding-assistant',
      process_id: 'proc-alpha:1',
      lease_epoch: '5',
      capability_ref: 'fs.write@1.0.0',
      aud: 'exec-env/tool-broker',
      exp: 1_700_000_060,
    })
    const nonCanonB64 = Buffer.from(nonCanonicalJson, 'utf8').toString('base64url')
    const nonCanonSig = rfc2104HmacSha256(TEST_SIGNING_KEY, `${prefix}.${nonCanonB64}`).toString('base64url')
    const nonCanonRes = verifyCapabilityToken(
      TEST_SIGNING_KEY,
      `${prefix}.${nonCanonB64}.${nonCanonSig}`,
      { nowSec: 1_700_000_000 },
    )
    assert.equal(nonCanonRes.ok, false)
    if (!nonCanonRes.ok) assert.equal(nonCanonRes.code, 'INVALID_CLAIM')
  })

  it('rejects invalid claims or short secrets at mint time without leaking secret', () => {
    const shortSecret = 'too-short-key'
    assert.throws(
      () => mintCapabilityToken(shortSecret, baseClaim()),
      (err: unknown) => err instanceof TypeError && !err.message.includes(shortSecret),
    )

    const badClaims: unknown[] = [
      baseClaim({ lease_epoch: '0' }),
      baseClaim({ lease_epoch: '01' }),
      baseClaim({ lease_epoch: '9223372036854775808' }),
      baseClaim({ capability_ref: 'fs.write' }),
      baseClaim({ exp: 0 }),
      baseClaim({ exp: 12.5 }),
      { ...baseClaim(), extra: 'forbidden' },
    ]
    for (const invalid of badClaims) {
      assert.throws(
        () => mintCapabilityToken(TEST_SIGNING_KEY, invalid as CapabilityTokenClaimInput),
        TypeError,
      )
    }
  })

  it('enforces exp boundary, expectedAud, and BigInt lease_epoch fencing', () => {
    const token = mintCapabilityToken(TEST_SIGNING_KEY, baseClaim({ lease_epoch: '9', exp: 1_000 }))

    // Valid strictly before exp; expired at exp and after
    assert.equal(verifyCapabilityToken(TEST_SIGNING_KEY, token, { nowSec: 999 }).ok, true)
    for (const nowSec of [1_000, 1_001]) {
      const res = verifyCapabilityToken(TEST_SIGNING_KEY, token, { nowSec })
      assert.equal(res.ok, false)
      if (!res.ok) assert.equal(res.code, 'EXPIRED')
    }

    // Audience mismatch
    const audMismatch = verifyCapabilityToken(TEST_SIGNING_KEY, token, {
      nowSec: 900,
      expectedAud: 'exec-env/other',
    })
    assert.equal(audMismatch.ok, false)
    if (!audMismatch.ok) assert.equal(audMismatch.code, 'AUDIENCE_MISMATCH')

    // BigInt lease_epoch comparison: '9' < '10' (unlike string comparison where '9' > '10')
    const fenced = verifyCapabilityToken(TEST_SIGNING_KEY, token, {
      nowSec: 900,
      minLeaseEpoch: '10',
    })
    assert.equal(fenced.ok, false)
    if (!fenced.ok) assert.equal(fenced.code, 'EPOCH_FENCED')

    // 64-bit PG bigint boundary
    const bigToken = mintCapabilityToken(
      TEST_SIGNING_KEY,
      baseClaim({ lease_epoch: '9223372036854775806', exp: 1_000 }),
    )
    const bigFenced = verifyCapabilityToken(TEST_SIGNING_KEY, bigToken, {
      nowSec: 900,
      minLeaseEpoch: '9223372036854775807',
    })
    assert.equal(bigFenced.ok, false)
    if (!bigFenced.ok) assert.equal(bigFenced.code, 'EPOCH_FENCED')

    // Malformed minLeaseEpoch fails closed
    const badFence = verifyCapabilityToken(TEST_SIGNING_KEY, token, {
      nowSec: 900,
      minLeaseEpoch: 'not-an-epoch',
    })
    assert.equal(badFence.ok, false)
    if (!badFence.ok) assert.equal(badFence.code, 'EPOCH_FENCED')
  })
})

describe('OCP-04 capabilityToken authority: revocation & controlled active-turn reissue', () => {
  it('enforces monotonic process/epoch revocation and LimitRegistry max_revocations cap', async () => {
    let nowMs = 1_700_000_000_000
    const limitHits: LimitHitEvent[] = []
    const limits = createLimitRegistry({
      onLimitHit: (ev) => {
        limitHits.push(ev)
      },
      initial: [
        {
          id: CAPABILITY_TOKEN_LIMIT_IDS.maxRevocations,
          domain: 'gateway.capability_token',
          tier: 'L0_physical',
          unit: 'entries',
          rationale: 'Tight test bound to verify fail-closed revocation table enforcement',
          onHit: 'fail_loud',
          owner: 'gateway-exec-env',
          tunable: true,
          value: 2,
        },
      ],
    })

    const auth = createCapabilityTokenAuthority({
      secret: TEST_SIGNING_KEY,
      now: () => nowMs,
      limits,
    })

    const mintedE4 = auth.mint({
      process_id: 'proc-1',
      lease_epoch: '4',
      capability_ref: 'fs.write@1.0.0',
      sub: 'agent/coding-assistant',
      aud: 'exec-env/broker',
    })
    const mintedE6 = auth.mint({
      process_id: 'proc-1',
      lease_epoch: '6',
      capability_ref: 'fs.write@1.0.0',
      sub: 'agent/coding-assistant',
      aud: 'exec-env/broker',
    })
    const otherProc = auth.mint({
      process_id: 'proc-2',
      lease_epoch: '4',
      capability_ref: 'fs.write@1.0.0',
      sub: 'agent/coding-assistant',
      aud: 'exec-env/broker',
    })

    auth.revoke('proc-1', '5')
    // Attempting to lower watermark must not un-revoke epoch 4
    auth.revoke('proc-1', '2')

    const v4 = auth.verify(mintedE4.token)
    assert.equal(v4.ok, false)
    if (!v4.ok) assert.equal(v4.code, 'REVOKED')

    assert.equal(auth.verify(mintedE6.token).ok, true)
    assert.equal(auth.verify(otherProc.token).ok, true)

    // Refuses minting for already-revoked epoch
    assert.throws(() =>
      auth.mint({
        process_id: 'proc-1',
        lease_epoch: '5',
        capability_ref: 'fs.write@1.0.0',
        sub: 'agent/coding-assistant',
        aud: 'exec-env/broker',
      }),
    )

    // Cap enforcement: 2nd entry fits, 3rd fails closed without evicting proc-1
    auth.revoke('proc-2', '1')
    assert.equal(auth.revocationCount, 2)
    assert.throws(() => auth.revoke('proc-3', '1'), RangeError)
    assert.equal(auth.revocationCount, 2)
    assert.equal(auth.isRevoked('proc-1', '5'), true)
    await Promise.resolve()
    assert.equal(
      limitHits.some((h) => h.limitId === CAPABILITY_TOKEN_LIMIT_IDS.maxRevocations),
      true,
    )
  })

  it('reissues short-lived token only when active, allowed, unrevoked, and epoch matches', async () => {
    let nowMs = 1_700_000_000_000
    const limitHits: LimitHitEvent[] = []
    const limits = createLimitRegistry({
      onLimitHit: (ev) => {
        limitHits.push(ev)
      },
    })
    const secretText = `cap-secret-${randomBytes(16).toString('hex')}`
    const auth = createCapabilityTokenAuthority({
      secret: secretText,
      now: () => nowMs,
      limits,
    })

    const initial = auth.mint({
      process_id: 'proc-active',
      lease_epoch: '12',
      capability_ref: 'shell.exec@1.0.0',
      sub: 'agent/coding-assistant',
      aud: 'exec-env/broker',
      ttlSec: 30,
    })

    // Advance past initial short TTL: original token is expired (never relaxed)
    nowMs += 35_000
    const origExpired = auth.verify(initial.token)
    assert.equal(origExpired.ok, false)
    if (!origExpired.ok) assert.equal(origExpired.code, 'EXPIRED')

    // Active turn + policy allowed + matching lease_epoch -> controlled reissue succeeds
    const reissued = auth.reissueIfActive({
      token: initial.token,
      currentLeaseEpoch: '12',
      isTurnActive: () => true,
      isPolicyAllowed: (c) => c.capability_ref === 'shell.exec@1.0.0',
      ttlSec: 45,
    })
    assert.equal(reissued.ok, true)
    if (reissued.ok) {
      assert.notEqual(reissued.token, initial.token)
      assert.equal(reissued.claim.process_id, initial.claim.process_id)
      assert.equal(reissued.claim.lease_epoch, initial.claim.lease_epoch)
      assert.equal(reissued.claim.capability_ref, initial.claim.capability_ref)
      assert.equal(reissued.claim.sub, initial.claim.sub)
      assert.equal(reissued.claim.aud, initial.claim.aud)
      assert.equal(reissued.claim.exp, Math.floor(nowMs / 1000) + 45)
      assert.equal(auth.verify(reissued.token).ok, true)
    }

    // Original token remains expired
    assert.equal(auth.verify(initial.token).ok, false)

    // Fail-closed matrix + verify no secret or raw token leaks into reasons
    const assertFailed = (
      res: ReturnType<typeof auth.reissueIfActive>,
      expectedCode: string,
    ) => {
      assert.equal(res.ok, false)
      if (!res.ok) {
        assert.equal(res.code, expectedCode)
        assert.equal(res.reason.includes(secretText), false)
        assert.equal(res.reason.includes(initial.token), false)
      }
    }

    // 1. Inactive turn (boolean false and throwing predicate)
    assertFailed(
      auth.reissueIfActive({
        token: initial.token,
        currentLeaseEpoch: '12',
        isTurnActive: false,
        isPolicyAllowed: true,
      }),
      'EXPIRED_INACTIVE',
    )
    assertFailed(
      auth.reissueIfActive({
        token: initial.token,
        currentLeaseEpoch: '12',
        isTurnActive: () => {
          throw new Error('session state unavailable')
        },
        isPolicyAllowed: true,
      }),
      'EXPIRED_INACTIVE',
    )

    // 2. Policy denied (false and throwing callback)
    assertFailed(
      auth.reissueIfActive({
        token: initial.token,
        currentLeaseEpoch: '12',
        isTurnActive: true,
        isPolicyAllowed: false,
      }),
      'POLICY_DENIED',
    )
    assertFailed(
      auth.reissueIfActive({
        token: initial.token,
        currentLeaseEpoch: '12',
        isTurnActive: true,
        isPolicyAllowed: () => {
          throw new Error('policy engine error')
        },
      }),
      'POLICY_DENIED',
    )

    // 3. TTL exceeding LimitRegistry max_ttl_sec (300s) -> fail-closed POLICY_DENIED
    assertFailed(
      auth.reissueIfActive({
        token: initial.token,
        currentLeaseEpoch: '12',
        isTurnActive: true,
        isPolicyAllowed: true,
        ttlSec: 3600,
      }),
      'POLICY_DENIED',
    )
    await Promise.resolve()
    assert.equal(
      limitHits.some((h) => h.limitId === CAPABILITY_TOKEN_LIMIT_IDS.maxTtlSec),
      true,
    )

    // 4. Stale / mismatched lease_epoch -> EPOCH_FENCED
    assertFailed(
      auth.reissueIfActive({
        token: initial.token,
        currentLeaseEpoch: '13',
        isTurnActive: true,
        isPolicyAllowed: true,
      }),
      'EPOCH_FENCED',
    )

    // 5. Wrong-secret / tampered token -> INVALID_SIGNATURE
    const foreignToken = mintCapabilityToken(OTHER_SIGNING_KEY, baseClaim({ lease_epoch: '12' }))
    assertFailed(
      auth.reissueIfActive({
        token: foreignToken,
        currentLeaseEpoch: '12',
        isTurnActive: true,
        isPolicyAllowed: true,
      }),
      'INVALID_SIGNATURE',
    )

    // 6. Revoked process/epoch -> REVOKED
    auth.revoke('proc-active', '12')
    assertFailed(
      auth.reissueIfActive({
        token: initial.token,
        currentLeaseEpoch: '12',
        isTurnActive: true,
        isPolicyAllowed: true,
      }),
      'REVOKED',
    )
  })
})
