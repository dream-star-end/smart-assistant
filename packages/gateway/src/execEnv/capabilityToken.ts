/**
 * OCP-04 Capability Token mint/verify, lease_epoch fencing, minimal revocation table,
 * and controlled active-turn reissue (`occap1`).
 *
 * Wire format:
 *   occap1.<base64url(canonicalJSON(claim))>.<base64url(rfc2104HmacSha256(secret, headerAndPayload))>
 *
 * Invariants:
 * - R3-crypto: reuses `rfc2104HmacSha256` & `constantTimeBytesEqual` from `./scopedCapabilityToken.js`.
 * - R3-env: zero `process.env` reads; secrets and LimitRegistry passed via options.
 * - OCP-01: TTL and revocation table bounds live in `@openclaude/kernel` `LimitRegistry`.
 */
import {
  type LimitDeclaration,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'
import {
  type CapabilityTokenClaim,
  CapabilityTokenClaimSchema,
  LeaseEpochSchema,
  ProcessIdSchema,
  remoteCanonicalJson,
} from '@openclaude/protocol'
import { Value } from '@sinclair/typebox/value'
import { constantTimeBytesEqual, rfc2104HmacSha256 } from './scopedCapabilityToken.js'

export const CAPABILITY_TOKEN_PREFIX = 'occap1'
const MIN_SECRET_BYTES = 16
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

export const CAPABILITY_TOKEN_LIMIT_IDS = {
  defaultTtlSec: 'capability_token.default_ttl_sec',
  maxTtlSec: 'capability_token.max_ttl_sec',
  maxRevocations: 'capability_token.max_revocations',
} as const

export const CAPABILITY_TOKEN_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: CAPABILITY_TOKEN_LIMIT_IDS.defaultTtlSec,
    domain: 'gateway.capability_token',
    tier: 'L1_protocol',
    unit: 'sec',
    rationale: 'Default short-lived capability token lifetime unless actively renewed',
    onHit: 'fail_loud',
    owner: 'gateway-exec-env',
    tunable: true,
    value: 60,
  }),
  Object.freeze({
    id: CAPABILITY_TOKEN_LIMIT_IDS.maxTtlSec,
    domain: 'gateway.capability_token',
    tier: 'L1_protocol',
    unit: 'sec',
    rationale: 'Upper bound on capability token TTL to prevent long-lived bearer secrets',
    onHit: 'fail_loud',
    owner: 'gateway-exec-env',
    tunable: true,
    value: 300,
  }),
  Object.freeze({
    id: CAPABILITY_TOKEN_LIMIT_IDS.maxRevocations,
    domain: 'gateway.capability_token',
    tier: 'L0_physical',
    unit: 'entries',
    rationale: 'Bound in-memory process revocation table to protect gateway heap under churn',
    onHit: 'fail_loud',
    owner: 'gateway-exec-env',
    tunable: true,
    value: 10_000,
  }),
])

export function createCapabilityTokenLimitRegistry(onLimitHit?: LimitHitHandler): LimitRegistry {
  return createLimitRegistry({ initial: CAPABILITY_TOKEN_LIMITS, ...(onLimitHit ? { onLimitHit } : {}) })
}

export interface CapabilityTokenClaimInput {
  readonly process_id: string
  readonly lease_epoch: string
  readonly capability_ref: string
  readonly sub: string
  readonly aud: string
  readonly exp: number
}

export type CapabilityTokenFailureCode =
  | 'INVALID_SIGNATURE'
  | 'MALFORMED_TOKEN'
  | 'INVALID_CLAIM'
  | 'EXPIRED'
  | 'EXPIRED_INACTIVE'
  | 'REVOKED'
  | 'EPOCH_FENCED'
  | 'AUDIENCE_MISMATCH'
  | 'POLICY_DENIED'

export interface VerifyCapabilityTokenOptions {
  /** Current epoch time in seconds (defaults to Math.floor(Date.now() / 1000)). */
  readonly nowSec?: number
  readonly expectedAud?: string
  readonly expectedSub?: string
  readonly expectedProcessId?: string
  readonly expectedCapabilityRef?: string
  readonly minLeaseEpoch?: string
  readonly isRevoked?: (claim: CapabilityTokenClaim) => boolean
}

export type CapabilityTokenVerifyResult =
  | { readonly ok: true; readonly claim: CapabilityTokenClaim }
  | { readonly ok: false; readonly code: CapabilityTokenFailureCode; readonly reason: string }

export interface CapabilityTokenAuthorityOptions {
  readonly secret: Uint8Array | string
  /** Clock returning epoch milliseconds (defaults to Date.now). */
  readonly now?: () => number
  readonly limits?: LimitRegistry
}

export type MintCapabilityTokenInput = Omit<CapabilityTokenClaimInput, 'exp'> & { readonly ttlSec?: number }

export interface ReissueCapabilityTokenInput {
  readonly token: string
  readonly currentLeaseEpoch: string
  readonly isTurnActive: boolean | (() => boolean)
  readonly isPolicyAllowed: boolean | ((claim: CapabilityTokenClaim) => boolean)
  readonly ttlSec?: number
  readonly expectedAud?: string
}

export type CapabilityTokenReissueResult =
  | { readonly ok: true; readonly token: string; readonly claim: CapabilityTokenClaim }
  | { readonly ok: false; readonly code: CapabilityTokenFailureCode; readonly reason: string }

export interface CapabilityTokenAuthority {
  mint(input: MintCapabilityTokenInput): { readonly token: string; readonly claim: CapabilityTokenClaim }
  verify(token: string, opts?: Omit<VerifyCapabilityTokenOptions, 'isRevoked'>): CapabilityTokenVerifyResult
  revoke(processId: string, maxEpoch: string): void
  isRevoked(processId: string, leaseEpoch: string): boolean
  reissueIfActive(input: ReissueCapabilityTokenInput): CapabilityTokenReissueResult
  readonly revocationCount: number
  readonly limits: LimitRegistry
}

function normalizeSecret(secret: Uint8Array | string): Buffer | null {
  if (typeof secret !== 'string' && !(secret instanceof Uint8Array)) return null
  const buf = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : Buffer.from(secret)
  return buf.length >= MIN_SECRET_BYTES ? buf : null
}

function assertValidSecret(secret: Uint8Array | string): Buffer {
  const buf = normalizeSecret(secret)
  if (!buf) throw new TypeError(`Capability token secret must be at least ${MIN_SECRET_BYTES} bytes`)
  return buf
}

function validateAndFreezeClaim(raw: unknown): CapabilityTokenClaim | null {
  if (!Value.Check(CapabilityTokenClaimSchema, raw)) return null
  const { process_id, lease_epoch, capability_ref, sub, aud, exp } = raw
  return Object.freeze({ process_id, lease_epoch, capability_ref, sub, aud, exp })
}

function signClaim(secretBuf: Buffer, claim: CapabilityTokenClaim): string {
  const payloadB64 = Buffer.from(remoteCanonicalJson(claim), 'utf8').toString('base64url')
  const signingInput = `${CAPABILITY_TOKEN_PREFIX}.${payloadB64}`
  const sigB64 = rfc2104HmacSha256(secretBuf, signingInput).toString('base64url')
  return `${signingInput}.${sigB64}`
}

const fail = (
  code: CapabilityTokenFailureCode,
  reason: string,
): { readonly ok: false; readonly code: CapabilityTokenFailureCode; readonly reason: string } => ({
  ok: false,
  code,
  reason,
})

function evalFlag(pred: boolean | (() => boolean)): boolean {
  if (typeof pred !== 'function') return Boolean(pred)
  try {
    return Boolean(pred())
  } catch {
    return false
  }
}

function verifySignedClaim(secretBuf: Buffer, token: string): CapabilityTokenVerifyResult {
  if (typeof token !== 'string' || token.length === 0) return fail('MALFORMED_TOKEN', 'Empty capability token')
  const parts = token.split('.')
  if (parts.length !== 3) return fail('MALFORMED_TOKEN', 'Capability token must have 3 segments')
  const [prefix, payloadB64, sigB64] = parts
  if (
    prefix !== CAPABILITY_TOKEN_PREFIX ||
    !payloadB64 ||
    !sigB64 ||
    !BASE64URL_RE.test(payloadB64) ||
    !BASE64URL_RE.test(sigB64)
  ) {
    return fail('MALFORMED_TOKEN', 'Invalid capability token prefix or base64url encoding')
  }

  const expectedSigB64 = rfc2104HmacSha256(secretBuf, `${prefix}.${payloadB64}`).toString('base64url')
  if (!constantTimeBytesEqual(Buffer.from(sigB64, 'utf8'), Buffer.from(expectedSigB64, 'utf8'))) {
    return fail('INVALID_SIGNATURE', 'Capability token signature verification failed')
  }

  let decodedUtf8: string
  let parsed: unknown
  try {
    decodedUtf8 = Buffer.from(payloadB64, 'base64url').toString('utf8')
    parsed = JSON.parse(decodedUtf8)
  } catch {
    return fail('INVALID_CLAIM', 'Capability token payload is not valid JSON')
  }

  const claim = validateAndFreezeClaim(parsed)
  if (!claim || remoteCanonicalJson(claim) !== decodedUtf8) {
    return fail('INVALID_CLAIM', 'Capability token claim failed schema or canonical JSON validation')
  }
  return { ok: true, claim }
}

function ensureCapabilityTokenLimits(registry?: LimitRegistry): LimitRegistry {
  const target = registry ?? createCapabilityTokenLimitRegistry()
  for (const decl of CAPABILITY_TOKEN_LIMITS) if (!target.has(decl.id)) target.register(decl)
  return target
}

export function mintCapabilityToken(secret: Uint8Array | string, claim: CapabilityTokenClaimInput): string {
  const secretBuf = assertValidSecret(secret)
  const validated = validateAndFreezeClaim(claim)
  if (!validated) throw new TypeError('Invalid capability token claim')
  return signClaim(secretBuf, validated)
}

export function verifyCapabilityToken(
  secret: Uint8Array | string,
  token: string,
  opts: VerifyCapabilityTokenOptions = {},
): CapabilityTokenVerifyResult {
  const secretBuf = normalizeSecret(secret)
  if (!secretBuf) return fail('INVALID_SIGNATURE', 'Capability token signature verification failed')

  const signed = verifySignedClaim(secretBuf, token)
  if (!signed.ok) return signed
  const { claim } = signed

  if (opts.isRevoked && !evalFlag(() => !opts.isRevoked!(claim))) {
    return fail('REVOKED', 'Capability token has been revoked')
  }
  if (opts.minLeaseEpoch !== undefined) {
    if (!Value.Check(LeaseEpochSchema, opts.minLeaseEpoch)) {
      return fail('EPOCH_FENCED', 'Invalid minimum lease_epoch fence')
    }
    if (BigInt(claim.lease_epoch) < BigInt(opts.minLeaseEpoch)) {
      return fail('EPOCH_FENCED', 'Capability token lease_epoch is behind minimum lease_epoch')
    }
  }
  if (opts.expectedAud !== undefined && claim.aud !== opts.expectedAud) {
    return fail('AUDIENCE_MISMATCH', 'Capability token audience mismatch')
  }
  if (opts.expectedSub !== undefined && claim.sub !== opts.expectedSub) {
    return fail('POLICY_DENIED', 'Capability token subject mismatch')
  }
  if (opts.expectedProcessId !== undefined && claim.process_id !== opts.expectedProcessId) {
    return fail('POLICY_DENIED', 'Capability token process_id mismatch')
  }
  if (opts.expectedCapabilityRef !== undefined && claim.capability_ref !== opts.expectedCapabilityRef) {
    return fail('POLICY_DENIED', 'Capability token capability_ref mismatch')
  }

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
  if (typeof nowSec !== 'number' || !Number.isFinite(nowSec) || nowSec < 0) {
    return fail('EXPIRED', 'Invalid verification clock')
  }
  return nowSec >= claim.exp ? fail('EXPIRED', 'Capability token has expired') : { ok: true, claim }
}

export function createCapabilityTokenAuthority(opts: CapabilityTokenAuthorityOptions): CapabilityTokenAuthority {
  const secretBuf = assertValidSecret(opts.secret)
  const clockMs = opts.now ?? (() => Date.now())
  const limits = ensureCapabilityTokenLimits(opts.limits)
  const revokedMaxEpoch = new Map<string, bigint>()
  const currentNowSec = (): number => Math.floor(clockMs() / 1000)

  const resolveValidatedTtl = (requestedTtlSec?: number): number | null => {
    const ttl = requestedTtlSec ?? Math.floor(limits.resolve(CAPABILITY_TOKEN_LIMIT_IDS.defaultTtlSec))
    if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl < 1) return null
    return limits.enforce(CAPABILITY_TOKEN_LIMIT_IDS.maxTtlSec, ttl).exceeded ? null : ttl
  }

  const isRevoked = (processId: string, leaseEpoch: string): boolean => {
    if (!Value.Check(ProcessIdSchema, processId) || !Value.Check(LeaseEpochSchema, leaseEpoch)) return true
    const maxEpoch = revokedMaxEpoch.get(processId)
    return maxEpoch !== undefined && BigInt(leaseEpoch) <= maxEpoch
  }

  const revoke = (processId: string, maxEpoch: string): void => {
    if (!Value.Check(ProcessIdSchema, processId)) throw new TypeError('Invalid processId for revocation')
    if (!Value.Check(LeaseEpochSchema, maxEpoch)) throw new TypeError('Invalid maxEpoch for revocation')
    const nextEpoch = BigInt(maxEpoch)
    const existing = revokedMaxEpoch.get(processId)
    if (existing !== undefined) {
      if (nextEpoch > existing) revokedMaxEpoch.set(processId, nextEpoch)
      return
    }
    if (limits.enforce(CAPABILITY_TOKEN_LIMIT_IDS.maxRevocations, revokedMaxEpoch.size + 1).exceeded) {
      throw new RangeError('Capability token revocation table limit exceeded')
    }
    revokedMaxEpoch.set(processId, nextEpoch)
  }

  const mint = (input: MintCapabilityTokenInput) => {
    const ttl = resolveValidatedTtl(input.ttlSec)
    if (ttl === null) throw new RangeError('Requested capability token TTL is invalid or exceeds limit')
    const claim = validateAndFreezeClaim({
      process_id: input.process_id,
      lease_epoch: input.lease_epoch,
      capability_ref: input.capability_ref,
      sub: input.sub,
      aud: input.aud,
      exp: currentNowSec() + ttl,
    })
    if (!claim) throw new TypeError('Invalid capability token claim')
    if (isRevoked(claim.process_id, claim.lease_epoch)) {
      throw new Error('Cannot mint capability token for revoked process/epoch')
    }
    return { token: signClaim(secretBuf, claim), claim }
  }

  const verify = (token: string, verifyOpts: Omit<VerifyCapabilityTokenOptions, 'isRevoked'> = {}) =>
    verifyCapabilityToken(secretBuf, token, {
      ...verifyOpts,
      nowSec: verifyOpts.nowSec ?? currentNowSec(),
      isRevoked: (claim) => isRevoked(claim.process_id, claim.lease_epoch),
    })

  const reissueIfActive = (input: ReissueCapabilityTokenInput): CapabilityTokenReissueResult => {
    const signed = verifySignedClaim(secretBuf, input.token)
    if (!signed.ok) return signed
    const { claim } = signed

    if (isRevoked(claim.process_id, claim.lease_epoch)) {
      return fail('REVOKED', 'Capability token process/epoch has been revoked')
    }
    if (!Value.Check(LeaseEpochSchema, input.currentLeaseEpoch) || claim.lease_epoch !== input.currentLeaseEpoch) {
      return fail('EPOCH_FENCED', 'Capability token lease_epoch does not match current lease_epoch')
    }
    if (input.expectedAud !== undefined && claim.aud !== input.expectedAud) {
      return fail('POLICY_DENIED', 'Capability token audience mismatch')
    }
    if (!evalFlag(input.isTurnActive)) {
      return fail('EXPIRED_INACTIVE', 'Turn is inactive; refusing to reissue capability token')
    }
    const allowed =
      typeof input.isPolicyAllowed === 'function'
        ? evalFlag(() => (input.isPolicyAllowed as (c: CapabilityTokenClaim) => boolean)(claim))
        : Boolean(input.isPolicyAllowed)
    if (!allowed) return fail('POLICY_DENIED', 'Policy denied capability token reissue')

    const ttl = resolveValidatedTtl(input.ttlSec)
    if (ttl === null) return fail('POLICY_DENIED', 'Requested TTL is invalid or exceeds capability token TTL cap')

    const nextClaim = validateAndFreezeClaim({ ...claim, exp: currentNowSec() + ttl })
    if (!nextClaim) return fail('INVALID_CLAIM', 'Failed to construct reissued capability token claim')
    return { ok: true, token: signClaim(secretBuf, nextClaim), claim: nextClaim }
  }

  return {
    mint,
    verify,
    revoke,
    isRevoked,
    reissueIfActive,
    get revocationCount() {
      return revokedMaxEpoch.size
    },
    limits,
  }
}
