/** Shared wire contract, bounded parsing and cancellable retry policy.
 * The caller chooses the endpoint and local/remote proof at every attempt. */
import { createLimitRegistry } from '@openclaude/kernel'
import type { MasterRequest, postTurnLease } from '../transport/masterRpc.js'

const limits = createLimitRegistry()
limits.register({
  id: 'gateway.turn_lease.attempt_timeout', domain: 'gateway.turn_lease',
  tier: 'L1_protocol', unit: 'ms', value: 10_000, owner: 'gateway',
  rationale: 'Bound an individual renewal attempt, not the logical turn',
  onHit: 'fail_loud',
})
limits.register({
  id: 'gateway.turn_lease.response_bytes', domain: 'gateway.turn_lease',
  tier: 'L1_protocol', unit: 'bytes', value: 32 * 1024, owner: 'gateway',
  rationale: 'Bound the renewal envelope before decoding either success or rejection',
  onHit: 'fail_loud',
})
const ATTEMPT_TIMEOUT_MS = limits.resolve('gateway.turn_lease.attempt_timeout')
const MAX_RESPONSE_BYTES = limits.resolve('gateway.turn_lease.response_bytes')

export interface RenewedTurnLease {
  lease: string
  expiresAt: number
  securityEpoch?: number
}

export interface RenewTurnLeaseErrorDetails {
  readonly reason?: string
  readonly fromEpoch?: number
  readonly currentEpoch?: number
}

export class RenewTurnLeaseError extends Error {
  readonly retryable: boolean
  readonly reason?: string
  readonly fromEpoch?: number
  readonly currentEpoch?: number
  constructor(
    readonly status: number,
    readonly code: string,
    details?: RenewTurnLeaseErrorDetails,
  ) {
    super(`turn lease renewal rejected: ${code}`)
    this.name = 'RenewTurnLeaseError'
    this.retryable = status === 429 || status >= 500
    if (details?.reason) this.reason = details.reason
    if (details?.fromEpoch !== undefined) this.fromEpoch = details.fromEpoch
    if (details?.currentEpoch !== undefined) this.currentEpoch = details.currentEpoch
  }
}
export interface RenewTurnLeaseOpts {
  env?: NodeJS.ProcessEnv
  fetcher?: MasterRequest
  signal?: AbortSignal
  /** Remote-v4 callers must use the stronger journal/binding epoch proof. */
  remote?: boolean
}

export type RenewAttempt = (
  turnKey: string, lease: string, opts?: RenewTurnLeaseOpts,
) => Promise<RenewedTurnLease>

export async function requestTurnLease(
  endpoint: { baseUrl: string; bearer: string } | null,
  send: typeof postTurnLease,
  turnKey: string,
  lease: string,
  opts: RenewTurnLeaseOpts,
): Promise<RenewedTurnLease> {
  if (!endpoint?.baseUrl || !endpoint.bearer) throw new RenewTurnLeaseError(400, 'RENEWAL_NOT_CONFIGURED')
  const response = await send(endpoint, {
    turnKey, lease, remote: opts.remote, signal: opts.signal,
  }, ATTEMPT_TIMEOUT_MS, opts.fetcher)
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of response.body) {
    const bytes = chunk instanceof Buffer ? chunk : Buffer.from(chunk)
    total += bytes.length
    if (total > MAX_RESPONSE_BYTES) throw new Error('turn lease renewal response too large')
    chunks.push(bytes)
  }
  const text = Buffer.concat(chunks, total).toString('utf8')
  if (response.statusCode !== 200) throw renewalRejection(response.statusCode, text)
  return parseRenewedLease(text)
}

function readEpoch(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function renewalRejection(statusCode: number, text: string): RenewTurnLeaseError {
  let code = 'RENEWAL_REJECTED'
  let reason: string | undefined
  let fromEpoch: number | undefined
  let currentEpoch: number | undefined
  try {
    const error = JSON.parse(text)?.error
    if (typeof error?.code === 'string' && /^[A-Z_]{1,64}$/.test(error.code)) code = error.code
    if (typeof error?.reason === 'string' && /^[a-z0-9_]{1,64}$/.test(error.reason)) reason = error.reason
    fromEpoch = readEpoch(error?.fromEpoch)
    currentEpoch = readEpoch(error?.currentEpoch)
  } catch {
    // Invalid error bodies must never escape the typed rejection boundary.
    code = 'RENEWAL_REJECTED'
  }
  return new RenewTurnLeaseError(statusCode, code, { reason, fromEpoch, currentEpoch })
}

function parseRenewedLease(text: string): RenewedTurnLease {
  const body = JSON.parse(text) as { lease?: unknown; expiresAt?: unknown; securityEpoch?: unknown }
  if (typeof body.lease !== 'string' || body.lease.length === 0 ||
    typeof body.expiresAt !== 'number' || !Number.isSafeInteger(body.expiresAt)) {
    throw new Error('turn lease renewal response malformed')
  }
  const securityEpoch = readEpoch(body.securityEpoch)
  return {
    lease: body.lease,
    expiresAt: body.expiresAt,
    ...(securityEpoch !== undefined ? { securityEpoch } : {}),
  }
}

export interface RefreshTurnModelAuthorityLeaseOpts extends RenewTurnLeaseOpts {
  retryDelayMs?: number
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>
  onRetry?: (error: unknown, failures: number) => void
}
function assertActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error('turn lease renewal aborted')
}
function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  assertActive(signal)
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason) }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Preserve the latest credential before the caller attempts a fallible stdin update.
 * Transport/control-plane outages do not impose a new task deadline. Stop and
 * the logical-turn watchdog own cancellation; signed policy rejects fail closed. */
export async function advanceTurnLease(
  turnKey: string,
  authority: { leaseEnvelope: string; securityEpoch?: number },
  attempt: RenewAttempt,
  opts: RefreshTurnModelAuthorityLeaseOpts,
): Promise<RenewedTurnLease> {
  let failures = 0
  for (;;) {
    assertActive(opts.signal)
    try {
      const renewed = await attempt(turnKey, authority.leaseEnvelope, opts)
      assertActive(opts.signal)
      authority.leaseEnvelope = renewed.lease
      if (renewed.securityEpoch !== undefined) authority.securityEpoch = renewed.securityEpoch
      return renewed
    } catch (error) {
      assertActive(opts.signal)
      if (error instanceof RenewTurnLeaseError && !error.retryable) throw error
      failures += 1
      opts.onRetry?.(error, failures)
      await (opts.wait ?? waitForRetry)(opts.retryDelayMs ?? 60_000, opts.signal)
    }
  }
}
