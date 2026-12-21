import { isDeepStrictEqual } from 'node:util'
import type { Pool } from 'pg'
import {
  normalizeUsageWithPolicy,
  validateUsagePolicy,
  type AuthorityKeyring,
  type RemoteDriverUsagePolicy,
  type RemoteReceiptV4,
  type TurnReceiptV5,
} from '@openclaude/protocol'
import { assertRemotePoolBinding, type RemotePoolBinding } from '@openclaude/gateway/remote-pool'
import type { UserModelAuthzLoader } from '../auth/userModelAuthz.js'
import type { CatalogSource } from '../http/proxy/modelAuthorityGate.js'
import type { Logger } from '../logging/logger.js'
import type { TokenUsage } from './calculator.js'
import { parseBillingPricing, type PersistedBillingPricingV1 } from './persistedBillingPricing.js'
import {
  type preCheckWithCost,
  releasePreCheck,
  type PreCheckRedis,
  type ReservationHandle,
} from './preCheck.js'
import type { settleUsageAndLedger } from './proxyBilling.js'
import {
  isOptionalRemoteDriverServiceTier,
  resolveRemoteDriverServiceTier,
  scopeFromBinding,
  validateContextV4Input,
  validateContextV4TurnReceiptV5,
  validateDriverReceiptForScope,
  type RemoteDriverScopeV4,
} from './remoteDriverReceiptV5.js'

export const REMOTE_DRIVER_RESERVATION_CREDITS = 100n
export const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
export const HASH_RE = /^[a-f0-9]{64}$/
export const IDENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
export const STALE_SETTLEMENT_MS = 5 * 60_000
export const NULL_RECEIPT_TERMINAL_GRACE_MS = 60_000
export const NULL_RECEIPT_VANISHED_GRACE_MS = 5 * 60_000

export function need(condition: unknown, code = 'REMOTE_DRIVER_BILLING_REJECTED'): asserts condition {
  if (!condition) throw new Error(code)
}

export function asObject(value: unknown, code = 'REMOTE_DRIVER_BILLING_REJECTED'): Record<string, unknown> {
  need(value && typeof value === 'object' && !Array.isArray(value), code)
  return value as Record<string, unknown>
}

export interface RemoteDriverJournalContextV4 {
  v: 4
  scope: RemoteDriverScopeV4
  requestId: string
  turnKey: string
  authorityTurnId: string
  dispatchId: string
  attemptNo: number
  sessionId: string
  mode?: 'chat' | 'delegate'
  parentTurnKey?: string | null
  parentSessionId?: string | null
  delegateAgentId?: string | null
  pricing: PersistedBillingPricingV1
  billingRevision: string
  authority: {
    kind: 'bridge_signed'
    executionRevision: string
    projectionRevision: null
    securityEpoch: string
  }
  usagePolicy: RemoteDriverUsagePolicy
  serviceTier?: 'standard' | 'fast' | 'ultrafast'
  hostStartAttempted: boolean
  input: { sequence: number; inputSha256: string; serviceTier?: 'standard' | 'fast' | 'ultrafast' } | null
  native?: {
    sessionId: string
    baseline: Record<string, number> | null
  }
  receipt: RemoteReceiptV4 | null
  turnReceiptV5?: TurnReceiptV5
  reserved: boolean
  reservedCredits: string
}

export interface RemoteDriverTurnFinanceDeps {
  pool: Pool
  preCheckRedis: PreCheckRedis
  catalog: CatalogSource
  keyring: AuthorityKeyring | (() => AuthorityKeyring)
  loadUserModelAuthz: UserModelAuthzLoader
  log: Logger
  registryPath?: string
  now?: () => number
}

export interface RemoteDriverFinanceFixtures {
  reserve?: typeof preCheckWithCost
  release?: typeof releasePreCheck
  settle?: typeof settleUsageAndLedger
}

export function parseContextV4(raw: unknown): RemoteDriverJournalContextV4 {
  const c = asObject(raw)
  need(
    c.v === 4 &&
      typeof c.requestId === 'string' &&
      /^[A-Za-z0-9_-]{1,64}$/.test(c.requestId) &&
      typeof c.turnKey === 'string' &&
      HASH_RE.test(c.turnKey) &&
      typeof c.authorityTurnId === 'string' &&
      /^[a-f0-9]{32}$/.test(c.authorityTurnId) &&
      typeof c.dispatchId === 'string' &&
      UUID_RE.test(c.dispatchId) &&
      typeof c.attemptNo === 'number' &&
      Number.isSafeInteger(c.attemptNo) &&
      c.attemptNo > 0 &&
      typeof c.sessionId === 'string' &&
      c.sessionId.length > 0 &&
      c.sessionId.length <= 256 &&
      (c.mode === undefined || c.mode === 'chat' || c.mode === 'delegate') &&
      (c.parentTurnKey === undefined ||
        c.parentTurnKey === null ||
        (typeof c.parentTurnKey === 'string' && HASH_RE.test(c.parentTurnKey))) &&
      (c.parentSessionId === undefined ||
        c.parentSessionId === null ||
        (typeof c.parentSessionId === 'string' && c.parentSessionId.length <= 256)) &&
      (c.delegateAgentId === undefined ||
        c.delegateAgentId === null ||
        (typeof c.delegateAgentId === 'string' && c.delegateAgentId.length <= 128)) &&
      typeof c.billingRevision === 'string' &&
      c.billingRevision.length > 0 &&
      isOptionalRemoteDriverServiceTier(c.serviceTier) &&
      typeof c.hostStartAttempted === 'boolean' &&
      typeof c.reserved === 'boolean' &&
      typeof c.reservedCredits === 'string' &&
      /^\d+$/.test(c.reservedCredits) &&
      BigInt(c.reservedCredits) <= REMOTE_DRIVER_RESERVATION_CREDITS,
  )
  const s = asObject(c.scope)
  const bindingCandidate = { ...(s as unknown as RemotePoolBinding), capability: '0'.repeat(64) }
  assertRemotePoolBinding(bindingCandidate)
  const scope = scopeFromBinding(bindingCandidate, undefined, false)
  const usagePolicy = validateUsagePolicy(c.usagePolicy)
  need(parseBillingPricing(c.pricing, scope.canonicalModel))
  const a = asObject(c.authority)
  need(
    a.kind === 'bridge_signed' &&
      typeof a.executionRevision === 'string' &&
      a.executionRevision.length > 0 &&
      a.projectionRevision === null &&
      typeof a.securityEpoch === 'string' &&
      /^\d+$/.test(a.securityEpoch),
  )
  if (c.input !== null) validateContextV4Input(c.input)
  if (c.native !== undefined) {
    const n = asObject(c.native)
    need(typeof n.sessionId === 'string' && IDENT_RE.test(n.sessionId))
    if (usagePolicy.mode === 'cumulative') {
      need(n.baseline !== null && typeof n.baseline === 'object' && !Array.isArray(n.baseline))
      normalizeUsageWithPolicy(
        usagePolicy,
        n.baseline as Record<string, number>,
        n.baseline as Record<string, number>,
      )
    } else {
      need(n.baseline === null)
    }
  }
  let validatedReceipt: RemoteReceiptV4 | null = null
  if (c.receipt !== null) {
    validatedReceipt = validateDriverReceiptForScope(c.receipt, scope, usagePolicy)
    need(
      validatedReceipt.authorityTurnId === c.authorityTurnId &&
        validatedReceipt.turnKey === c.turnKey &&
        validatedReceipt.requestId === c.requestId &&
        c.native !== undefined &&
        validatedReceipt.nativeSessionId === (c.native as RemoteDriverJournalContextV4['native'])!.sessionId &&
        isDeepStrictEqual(
          validatedReceipt.countersBaseline,
          (c.native as RemoteDriverJournalContextV4['native'])!.baseline,
        ),
    )
  }
  validateContextV4TurnReceiptV5(c.turnReceiptV5, scope, validatedReceipt)
  return structuredClone(raw) as RemoteDriverJournalContextV4
}

export function durableServiceTierOf(
  c: RemoteDriverJournalContextV4,
  receipt?: RemoteReceiptV4 | null,
): 'standard' | 'fast' | 'ultrafast' {
  return resolveRemoteDriverServiceTier({
    inputTier: c.input?.serviceTier,
    contextTier: c.serviceTier,
    pricingTier: Reflect.get(c.pricing, 'serviceTier'),
    scopeTier: Reflect.get(c.scope, 'serviceTier'),
    receiptTier: receipt ? Reflect.get(receipt, 'serviceTier') : undefined,
  })
}

export function reservationHandle(c: RemoteDriverJournalContextV4): ReservationHandle {
  return { userId: c.scope.uid, requestId: c.requestId }
}

export async function releaseSoftReservation(
  redis: PreCheckRedis,
  c: RemoteDriverJournalContextV4,
  log: Logger,
  release = releasePreCheck,
): Promise<void> {
  try {
    await release(redis, reservationHandle(c))
  } catch {
    try {
      log.warn('remote_driver_v4_precheck_release_failed', { requestId: c.requestId })
    } catch {
      /* ignore logger errors during best-effort precheck release */
    }
  }
}

export function usageOf(c: RemoteDriverJournalContextV4): TokenUsage {
  const u = c.receipt!.usage
  return {
    input_tokens: u.inputTokens,
    output_tokens: u.outputTokens,
    cache_read_tokens: u.cacheReadTokens,
    cache_write_tokens: u.cacheWriteTokens,
  }
}

export function sanitizeBillingDiagnostic(err: unknown): string {
  if (err instanceof Error) {
    if (/^[A-Z][A-Z0-9_]{1,63}$/.test(err.message)) return err.message
    const pgCode = (err as { code?: unknown }).code
    if (typeof pgCode === 'string' && /^[A-Z0-9_]{1,32}$/i.test(pgCode)) return `PG_${pgCode.toUpperCase()}`
    if (err.name && /^[A-Za-z0-9_]{1,40}$/.test(err.name)) return `ERR_${err.name.toUpperCase()}`
  }
  return 'UNKNOWN_ERROR'
}

export function matchesCommittedContextV4(
  stored: RemoteDriverJournalContextV4,
  c: RemoteDriverJournalContextV4,
): boolean {
  if (
    stored.v !== c.v ||
    stored.requestId !== c.requestId ||
    stored.turnKey !== c.turnKey ||
    stored.authorityTurnId !== c.authorityTurnId ||
    stored.dispatchId !== c.dispatchId ||
    stored.attemptNo !== c.attemptNo ||
    stored.sessionId !== c.sessionId ||
    (stored.mode ?? 'chat') !== (c.mode ?? 'chat') ||
    (stored.parentTurnKey ?? null) !== (c.parentTurnKey ?? null) ||
    (stored.parentSessionId ?? null) !== (c.parentSessionId ?? null) ||
    (stored.delegateAgentId ?? null) !== (c.delegateAgentId ?? null) ||
    stored.billingRevision !== c.billingRevision ||
    stored.hostStartAttempted !== c.hostStartAttempted
  ) {
    return false
  }
  if (
    stored.pricing.v !== c.pricing.v ||
    stored.pricing.modelId !== c.pricing.modelId ||
    stored.pricing.inputPerMtok !== c.pricing.inputPerMtok ||
    stored.pricing.outputPerMtok !== c.pricing.outputPerMtok ||
    stored.pricing.cacheReadPerMtok !== c.pricing.cacheReadPerMtok ||
    stored.pricing.cacheWritePerMtok !== c.pricing.cacheWritePerMtok ||
    stored.pricing.multiplier !== c.pricing.multiplier
  ) {
    return false
  }
  if (
    !isDeepStrictEqual(stored.authority, c.authority) ||
    !isDeepStrictEqual(stored.usagePolicy, c.usagePolicy) ||
    !isDeepStrictEqual({ ...stored.scope, expiresAt: 0 }, { ...c.scope, expiresAt: 0 }) ||
    !isDeepStrictEqual(stored.native, c.native) ||
    !isDeepStrictEqual(stored.receipt, c.receipt)
  ) {
    return false
  }
  if (stored.input === null || c.input === null) {
    if (stored.input !== c.input) return false
  } else if (
    stored.input.sequence !== c.input.sequence ||
    stored.input.inputSha256 !== c.input.inputSha256 ||
    (stored.input.serviceTier ?? undefined) !== (c.input.serviceTier ?? undefined)
  ) {
    return false
  }
  if (stored.turnReceiptV5 && c.turnReceiptV5) {
    return stored.turnReceiptV5.semanticDigest === c.turnReceiptV5.semanticDigest
  }
  return true
}

export interface JournalRow {
  state: string
  ctx: Record<string, unknown>
  updated_at?: Date
}

export interface ProofRow extends JournalRow {
  usage_id: string
  ledger_id: string | null
  cost_credits: string
  account_id: string | null
  model: string
  container_id: string
  session_id: string
  turn_key: string
  dispatch_id: string
  attempt_no: number
  status: string
  input_tokens: string
  output_tokens: string
  cache_read_tokens: string
  cache_write_tokens: string
  price_snapshot: Record<string, unknown>
  execution_revision: string
  security_epoch: string
  authority_kind: string
}
