import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import pg from 'pg'
import { BoxDurableJournal } from '../../packages/commercial/src/http/proxy/boxDurableJournal.js'

// Same run states as BoxDurableJournal admission. Settlement alone does not close a tool chain.
export const ACTIVE_BOX_STATES = [
  'reserved',
  'starting',
  'running',
  'unknown',
  'handoff',
  'resuming',
  'linked',
]
export const IDLE_COUNTS_SQL = `SELECT
  (SELECT count(*)::int FROM turn_dispatches WHERE status IN ('admitted','accepted','rejecting')) AS dispatches,
  (SELECT count(*)::int FROM muse_media_jobs WHERE status IN ('queued','running')) AS muse,
  (SELECT count(*)::int FROM media_generation_jobs WHERE status IN ('dispatching','running','reconnecting')) AS media,
  (SELECT count(*)::int FROM studio_tasks WHERE status='leased') AS studio`
export const IDLE_JOURNAL_SQL = `SELECT request_id,user_id::text,container_id::text,state,ctx
  FROM request_finalize_journal
  WHERE state IN ('inflight','finalizing') OR ctx->>'boxState'=ANY($1::text[])`

type Row = {
  request_id: string
  user_id: string
  container_id: string
  state: string
  ctx: Record<string, unknown>
}
type Counts = { dispatches: number; muse: number; media: number; studio: number }
type Stats = { started_at: string; total_current: number }
type Deps = {
  pool: Pick<pg.Pool, 'query'>
  journal: Pick<BoxDurableJournal, 'readIdleProof'>
  stats: () => Promise<Stats>
}
function validStats(s: Stats) {
  assert.ok(s && typeof s.started_at === 'string' && s.started_at.length > 0)
  assert.ok(Number.isSafeInteger(s.total_current) && s.total_current >= 0)
}
export async function readIdleSnapshot({ pool, journal, stats }: Deps) {
  const before = await stats()
  validStats(before)
  const counts = (await pool.query<Counts>(IDLE_COUNTS_SQL)).rows
  assert.equal(counts.length, 1)
  for (const key of ['dispatches', 'muse', 'media', 'studio'] as const) {
    assert.ok(Number.isSafeInteger(counts[0]![key]) && counts[0]![key] >= 0, `invalid ${key} count`)
  }
  const rows = (await pool.query<Row>(IDLE_JOURNAL_SQL, [ACTIVE_BOX_STATES])).rows
  let unresolved = 0
  let neverLaunched = 0
  for (const row of rows) {
    const ctx = row.ctx
    // A durable prestart stop is the only unsettled row that can be proved never launched.
    if (
      !ctx ||
      ctx.boxState !== 'prestart_stopped' ||
      ['boxLaunchPermit', 'boxOwnerRequestId', 'boxResumeRequestId'].some((k) =>
        Object.hasOwn(ctx, k),
      )
    ) {
      unresolved++
      continue
    }
    const proof = await journal.readIdleProof({
      uid: BigInt(row.user_id),
      containerId: BigInt(row.container_id),
      sessionId: String(ctx.boxSessionId),
      turnKey: String(ctx.boxTurnKey),
    })
    if (
      proof.status === 'failed' &&
      proof.requestIds.length === 1 &&
      proof.requestIds[0] === row.request_id
    )
      neverLaunched++
    else unresolved++
  }
  const after = await stats()
  validStats(after)
  assert.equal(after.started_at, before.started_at, 'egress changed during snapshot')
  return {
    at: new Date().toISOString(),
    ...counts[0]!,
    unresolved,
    neverLaunched,
    httpBefore: before.total_current,
    httpAfter: after.total_current,
    free:
      Object.values(counts[0]!).every((n) => n === 0) &&
      unresolved === 0 &&
      before.total_current === 0 &&
      after.total_current === 0,
  }
}

// Fixed production policy: two snapshots 15s apart, bounded wait, no force/allow-inflight switch.
export async function waitForIdle(
  read: () => Promise<{ free: boolean }>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => number = Date.now,
) {
  const deadline = now() + 600_000
  let quiet = 0
  while (now() <= deadline) {
    const snapshot = await read()
    console.log(JSON.stringify(snapshot))
    assert.equal(typeof snapshot.free, 'boolean', 'invalid idle snapshot')
    quiet = snapshot.free ? quiet + 1 : 0
    if (quiet === 2 && now() <= deadline) return
    await sleep(15_000)
  }
  throw new Error('commercial cutover idle timeout; live activation refused')
}

export const DEFAULT_ORDINARY_CUTOVER_FENCE_TTL_MS = 90_000
export const MIN_ORDINARY_CUTOVER_FENCE_TTL_MS = 1_000
export const MAX_ORDINARY_CUTOVER_FENCE_TTL_MS = 300_000
const FENCE_OWNER_RE = /^[A-Za-z0-9._:@/-]{1,128}$/

export function privateControlPortForSlot(slot: 'A' | 'B'): number {
  return slot === 'A' ? 18896 : 18897
}

export function resolveOrdinaryCutoverFenceTtlMs(raw: unknown): number {
  const parsed =
    typeof raw === 'string' ? Number(raw.trim()) : typeof raw === 'number' ? raw : Number.NaN
  if (
    Number.isInteger(parsed) &&
    parsed >= MIN_ORDINARY_CUTOVER_FENCE_TTL_MS &&
    parsed <= MAX_ORDINARY_CUTOVER_FENCE_TTL_MS
  ) {
    return parsed
  }
  return DEFAULT_ORDINARY_CUTOVER_FENCE_TTL_MS
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function assertLoopbackControlBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl)
  assert.ok(parsed.protocol === 'http:' || parsed.protocol === 'https:', 'invalid control protocol')
  assert.ok(
    parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]' ||
      parsed.hostname === 'localhost',
    `private cutover control URL must stay on loopback: ${parsed.hostname}`,
  )
  return parsed.origin
}

export type CutoverFenceInterruptCode =
  | 'FENCE_LEASE_EXPIRED'
  | 'FENCE_EPOCH_MISMATCH'
  | 'FENCE_LOST'
  | 'NON_SURVIVABLE_IN_FLIGHT'

export class CutoverFenceInterruptedError extends Error {
  readonly code: CutoverFenceInterruptCode

  constructor(code: CutoverFenceInterruptCode, message: string) {
    super(message)
    this.name = 'CutoverFenceInterruptedError'
    this.code = code
  }
}

export interface PrivateSlotCutoverFenceLease {
  readonly slot: 'A' | 'B'
  readonly ownerId: string
  readonly expiresAtMs: number
  readonly epoch: number | null
  readonly nonSurvivableInFlight?: number
}

export interface PrivateSlotCutoverFenceClientOptions {
  readonly slot: 'A' | 'B'
  readonly ownerId: string
  readonly secret: string
  readonly ttlMs?: number
  readonly initialEpoch?: number | null
  readonly controlBaseUrl?: string
  readonly fetchImpl?: typeof globalThis.fetch
  readonly now?: () => number
}

export interface VerifyCutoverFenceOptions {
  readonly requireZeroNonSurvivable?: boolean
}

export interface PrivateSlotCutoverFenceClient {
  readonly slot: 'A' | 'B'
  readonly ownerId: string
  readonly ttlMs: number
  getHeldEpoch(): number | null
  negotiateCapabilities(): Promise<void>
  acquire(): Promise<PrivateSlotCutoverFenceLease>
  renew(): Promise<PrivateSlotCutoverFenceLease>
  acquireOrRenew(): Promise<PrivateSlotCutoverFenceLease>
  verifyActive(options?: VerifyCutoverFenceOptions): Promise<PrivateSlotCutoverFenceLease>
  releaseOwned(): Promise<{ released: boolean; conflict: boolean }>
}

/**
 * Client for the live Master private control port (`controlAndDesktopListeners.ts` ->
 * `deploy/cutoverReadiness.ts` -> `defaultCutoverInFlightTracker`), speaking the canonical
 * `x-oc-egress-secret` + `{ enabled, ownerId, ttlMs, renewOnly, expectedEpoch }` protocol.
 */
export function createPrivateSlotCutoverFenceClient(
  options: PrivateSlotCutoverFenceClientOptions,
): PrivateSlotCutoverFenceClient {
  assert.ok(
    options.slot === 'A' || options.slot === 'B',
    `invalid active slot: ${String(options.slot)}`,
  )
  const ownerId = options.ownerId.trim()
  assert.ok(FENCE_OWNER_RE.test(ownerId), `invalid cutover fence ownerId: ${ownerId}`)
  const secret = options.secret.trim()
  assert.ok(secret.length > 0 && !hasControlChar(secret), 'missing or invalid OC_EGRESS_SECRET')
  const ttlMs = resolveOrdinaryCutoverFenceTtlMs(options.ttlMs)
  const baseUrl = assertLoopbackControlBaseUrl(
    options.controlBaseUrl ??
      process.env.OC_V5_CUTOVER_CONTROL_BASE_URL ??
      `http://127.0.0.1:${privateControlPortForSlot(options.slot)}`,
  )
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const now = options.now ?? Date.now
  let heldEpoch: number | null =
    typeof options.initialEpoch === 'number' &&
    Number.isInteger(options.initialEpoch) &&
    options.initialEpoch > 0
      ? options.initialEpoch
      : null
  let heldExpiresAtMs: number | null = null
  let serverSupportsEpoch = heldEpoch !== null
  let hasAcquired = heldEpoch !== null

  const sendEnableRequest = async (renewOnly: boolean): Promise<PrivateSlotCutoverFenceLease> => {
    if (renewOnly && heldExpiresAtMs !== null && now() >= heldExpiresAtMs) {
      throw new CutoverFenceInterruptedError(
        'FENCE_LEASE_EXPIRED',
        `cutover-fence lease on slot ${options.slot} expired before renewal (${now()} >= ${heldExpiresAtMs})`,
      )
    }
    const reqBody: Record<string, unknown> = { enabled: true, ownerId, ttlMs }
    if (renewOnly) {
      if (serverSupportsEpoch || heldEpoch !== null) {
        reqBody.renewOnly = true
      }
      if (heldEpoch !== null) {
        reqBody.expectedEpoch = heldEpoch
      }
    }
    const res = await fetchImpl(`${baseUrl}/internal/v5/cutover-fence`, {
      method: 'POST',
      headers: {
        'x-oc-egress-secret': secret,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(reqBody),
      signal: AbortSignal.timeout(5_000),
    })
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (res.status === 409) {
      if (body.error === 'FENCE_LEASE_EXPIRED' || body.error === 'FENCE_EPOCH_MISMATCH') {
        throw new CutoverFenceInterruptedError(
          body.error,
          `cutover fence continuity broken on slot ${options.slot}: ${String(body.error)}`,
        )
      }
      throw new Error(
        `cutover fence owner conflict on slot ${options.slot}: held by ${String(body.ownerId ?? 'unknown')}`,
      )
    }
    assert.equal(res.status, 200, `cutover-fence acquire/renew failed with HTTP ${res.status}`)
    assert.equal(body.ok, true, 'cutover-fence acquire/renew not ok')
    assert.equal(body.slot, options.slot, 'cutover-fence slot mismatch')
    assert.equal(body.fencing, true, 'cutover-fence did not activate fencing')
    const actualOwner = body.ownerId ?? body.fenceOwnerId
    assert.equal(actualOwner, ownerId, `cutover-fence owner mismatch: ${String(actualOwner)}`)
    const expiresAtMs = Number(body.expiresAtMs ?? body.fenceExpiresAtMs)
    assert.ok(Number.isFinite(expiresAtMs) && expiresAtMs > now(), 'cutover-fence expiry invalid')
    const rawEpoch = body.fenceEpoch ?? body.epoch
    const returnedEpoch =
      typeof rawEpoch === 'number' && Number.isInteger(rawEpoch) && rawEpoch > 0 ? rawEpoch : null
    if (returnedEpoch !== null) {
      serverSupportsEpoch = true
    }
    if (renewOnly && heldEpoch !== null && returnedEpoch !== null && returnedEpoch !== heldEpoch) {
      throw new CutoverFenceInterruptedError(
        'FENCE_EPOCH_MISMATCH',
        `cutover-fence epoch changed across renewal on slot ${options.slot}: expected ${heldEpoch}, got ${returnedEpoch}`,
      )
    }
    if (!renewOnly || heldEpoch === null) {
      heldEpoch = returnedEpoch
    }
    heldExpiresAtMs = expiresAtMs
    hasAcquired = true
    return { slot: options.slot, ownerId, expiresAtMs, epoch: heldEpoch }
  }

  return {
    slot: options.slot,
    ownerId,
    ttlMs,

    getHeldEpoch() {
      return heldEpoch
    },

    async negotiateCapabilities() {
      const res = await fetchImpl(`${baseUrl}/internal/v5/cutover-readiness?capabilities=1`, {
        method: 'GET',
        headers: { 'x-oc-egress-secret': secret },
        signal: AbortSignal.timeout(5_000),
      })
      assert.equal(
        res.status,
        200,
        `cutover-readiness capability check failed with HTTP ${res.status}`,
      )
      const body = (await res.json()) as Record<string, unknown>
      assert.equal(body.ok, true, 'cutover-readiness capability response not ok')
      assert.equal(body.slot, options.slot, 'cutover-readiness slot mismatch')
      assert.equal(
        body.fenceOwnerSupported,
        true,
        'active slot does not support ownerId cutover fence',
      )
      assert.equal(body.fenceTtlSupported, true, 'active slot does not support TTL cutover fence')
      if (body.fenceEpochSupported === true) {
        serverSupportsEpoch = true
      }
    },

    async acquire() {
      heldEpoch = null
      heldExpiresAtMs = null
      hasAcquired = false
      return sendEnableRequest(false)
    },

    async renew() {
      return sendEnableRequest(true)
    },

    async acquireOrRenew() {
      return hasAcquired ? sendEnableRequest(true) : sendEnableRequest(false)
    },

    async verifyActive(verifyOpts?: VerifyCutoverFenceOptions) {
      const res = await fetchImpl(`${baseUrl}/internal/v5/cutover-readiness`, {
        method: 'GET',
        headers: { 'x-oc-egress-secret': secret },
        signal: AbortSignal.timeout(5_000),
      })
      assert.equal(res.status, 200, `cutover-readiness verify failed with HTTP ${res.status}`)
      const body = (await res.json()) as Record<string, unknown>
      assert.equal(body.ok, true, 'cutover-readiness response not ok')
      assert.equal(body.slot, options.slot, 'cutover-readiness slot mismatch')
      if (body.fencing !== true || body.fenceOwnerId !== ownerId) {
        throw new CutoverFenceInterruptedError(
          'FENCE_LOST',
          `cutover-fence owner lost on slot ${options.slot} (fencing=${String(body.fencing)} owner=${String(body.fenceOwnerId)})`,
        )
      }
      const expiresAtMs = Number(body.fenceExpiresAtMs)
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now()) {
        throw new CutoverFenceInterruptedError(
          'FENCE_LEASE_EXPIRED',
          `cutover-fence lease expired on slot ${options.slot}`,
        )
      }
      const rawEpoch = body.fenceEpoch ?? body.epoch
      const returnedEpoch =
        typeof rawEpoch === 'number' && Number.isInteger(rawEpoch) && rawEpoch > 0 ? rawEpoch : null
      if (heldEpoch !== null && returnedEpoch !== null && returnedEpoch !== heldEpoch) {
        throw new CutoverFenceInterruptedError(
          'FENCE_EPOCH_MISMATCH',
          `cutover-fence epoch mismatch on slot ${options.slot}: expected ${heldEpoch}, got ${returnedEpoch}`,
        )
      }
      if (heldEpoch === null && returnedEpoch !== null) {
        heldEpoch = returnedEpoch
      }
      heldExpiresAtMs = expiresAtMs
      const nonSurvivableInFlight =
        typeof body.nonSurvivableInFlight === 'number' &&
        Number.isFinite(body.nonSurvivableInFlight)
          ? body.nonSurvivableInFlight
          : 0
      if (verifyOpts?.requireZeroNonSurvivable && nonSurvivableInFlight > 0) {
        throw new CutoverFenceInterruptedError(
          'NON_SURVIVABLE_IN_FLIGHT',
          `non-survivable work still in flight (${nonSurvivableInFlight}) on slot ${options.slot}`,
        )
      }
      return { slot: options.slot, ownerId, expiresAtMs, epoch: heldEpoch, nonSurvivableInFlight }
    },

    async releaseOwned() {
      const res = await fetchImpl(`${baseUrl}/internal/v5/cutover-fence`, {
        method: 'POST',
        headers: {
          'x-oc-egress-secret': secret,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: false, ownerId }),
        signal: AbortSignal.timeout(5_000),
      })
      if (res.status === 409) {
        return { released: false, conflict: true }
      }
      assert.equal(res.status, 200, `cutover-fence owner release failed with HTTP ${res.status}`)
      const body = (await res.json()) as Record<string, unknown>
      assert.equal(body.ok, true, 'cutover-fence release not ok')
      assert.equal(body.fencing, false, 'cutover-fence still active after owner release')
      heldEpoch = null
      heldExpiresAtMs = null
      hasAcquired = false
      return { released: true, conflict: false }
    },
  }
}

export interface WaitForCommercialCutoverIdleOptions {
  read: () => Promise<{ free: boolean }>
  engageCutoverFence?: () => Promise<unknown>
  renewCutoverFence?: () => Promise<unknown>
  verifyCutoverFence?: (options?: VerifyCutoverFenceOptions) => Promise<unknown>
  releaseCutoverFence?: () => Promise<unknown>
  /**
   * Hold the owner-bound finite-TTL admission fence after the two idle snapshots pass
   * so new non-survivable work stays blocked until the new service takes over (OCV5-1185 B4).
   * Defaults to `true`. On any error or timeout, `releaseCutoverFence` still releases our lease.
   */
  keepFenceOnSuccess?: boolean
  fenceTtlMs?: number
  pollIntervalMs?: number
  timeoutMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/**
 * Commercial cutover idle gate with generation-continuous finite-TTL admission fence (OCV5-1185 B4).
 * If the fence lease ever expires or suffers a generation gap, all prior idle snapshots are
 * discarded (`quiet = 0`) and draining restarts from scratch under a new fence generation;
 * returning requires unbroken lease continuity AND `nonSurvivableInFlight === 0`.
 */
export async function waitForCommercialCutoverIdle(options: WaitForCommercialCutoverIdleOptions) {
  const keepFenceOnSuccess = options.keepFenceOnSuccess ?? true
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const pollIntervalMs = options.pollIntervalMs ?? 15_000
  const timeoutMs = options.timeoutMs ?? 600_000
  const renew = options.renewCutoverFence ?? options.engageCutoverFence
  const renewSliceMs =
    typeof options.fenceTtlMs === 'number' && options.fenceTtlMs > 0
      ? Math.max(250, Math.floor(options.fenceTtlMs / 3))
      : pollIntervalMs

  if (options.engageCutoverFence) {
    await options.engageCutoverFence()
  }
  try {
    const deadline = now() + timeoutMs
    let quiet = 0
    let polls = 0

    const recoverFromFenceInterruption = async (err: CutoverFenceInterruptedError) => {
      quiet = 0
      polls = 0
      if (err.code !== 'NON_SURVIVABLE_IN_FLIGHT' && options.engageCutoverFence) {
        await options.engageCutoverFence()
      }
    }

    while (now() <= deadline) {
      try {
        if (polls > 0 && renew) {
          await renew()
        }
        if (options.verifyCutoverFence) {
          await options.verifyCutoverFence({ requireZeroNonSurvivable: false })
        }
      } catch (err) {
        if (err instanceof CutoverFenceInterruptedError) {
          await recoverFromFenceInterruption(err)
          if (now() > deadline) break
        } else {
          throw err
        }
      }

      polls++
      const snapshot = await options.read()
      console.log(JSON.stringify(snapshot))
      assert.equal(typeof snapshot.free, 'boolean', 'invalid idle snapshot')
      quiet = snapshot.free ? quiet + 1 : 0

      if (quiet === 2 && now() <= deadline) {
        let verifiedContinuousReady = false
        try {
          if (renew) {
            await renew()
          }
          if (options.verifyCutoverFence) {
            await options.verifyCutoverFence({ requireZeroNonSurvivable: true })
          }
          verifiedContinuousReady = true
        } catch (err) {
          if (err instanceof CutoverFenceInterruptedError) {
            await recoverFromFenceInterruption(err)
          } else {
            throw err
          }
        }
        if (verifiedContinuousReady) {
          if (!keepFenceOnSuccess && options.releaseCutoverFence) {
            await options.releaseCutoverFence()
          }
          return
        }
      }

      let remaining = pollIntervalMs
      while (remaining > 0) {
        const step = Math.min(remaining, renewSliceMs)
        await sleep(step)
        remaining -= step
        if (remaining > 0 && now() <= deadline && renew) {
          try {
            await renew()
          } catch (err) {
            if (err instanceof CutoverFenceInterruptedError) {
              await recoverFromFenceInterruption(err)
              break
            }
            throw err
          }
        }
      }
    }
    throw new Error('commercial cutover idle timeout; live activation refused')
  } catch (err) {
    if (options.releaseCutoverFence) {
      await options.releaseCutoverFence().catch(() => {})
    }
    throw err
  }
}

// Legacy units may have an npx MainPID. The listener must be that process or its
// verified descendant, and must itself execute from the expected immutable release.
export function verifyListeners(
  listeners: string,
  mainPid: number,
  expectedCwd: string,
  processInfo: (pid: number) => { parent: number; cwd: string },
) {
  assert.ok(listeners.trim(), 'missing egress listener')
  const pids = new Set<number>()
  for (const line of listeners.trim().split('\n')) {
    const matches = [...line.matchAll(/pid=([0-9]+),/g)]
    assert.ok(matches.length > 0, 'listener owner missing')
    let serving = 0
    for (const match of matches) {
      const listenerPid = Number(match[1])
      // Socket activation retains a copy in PID1. It is not the serving worker;
      // every socket must still have a verified worker from this exact unit.
      if (listenerPid === 1 && line.includes('"systemd",pid=1,')) continue
      assert.equal(processInfo(listenerPid).cwd, expectedCwd)
      let pid = listenerPid
      const seen = new Set<number>()
      while (pid !== mainPid) {
        assert.ok(pid > 1 && !seen.has(pid), 'listener outside serving unit')
        seen.add(pid)
        pid = processInfo(pid).parent
      }
      pids.add(listenerPid)
      serving++
    }
    assert.ok(serving > 0, 'socket has no serving worker')
  }
  return [...pids].sort((a, b) => a - b).join(',')
}

export async function runCommercialCutoverIdleCli(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
) {
  if (argv[0] === '--verify-renew-fence') {
    const slot = argv[1] as 'A' | 'B'
    const ownerId = argv[2] ?? env.OC_V5_CUTOVER_FENCE_OWNER_ID ?? ''
    const ttlMs = resolveOrdinaryCutoverFenceTtlMs(
      argv[3] ?? env.OC_V5_ORDINARY_CUTOVER_FENCE_TTL_MS,
    )
    const rawEpoch = argv[4] ?? env.OC_V5_CUTOVER_FENCE_EXPECTED_EPOCH ?? ''
    const parsedEpoch =
      rawEpoch.trim().length > 0 &&
      Number.isInteger(Number(rawEpoch.trim())) &&
      Number(rawEpoch.trim()) > 0
        ? Number(rawEpoch.trim())
        : null
    const client = createPrivateSlotCutoverFenceClient({
      slot,
      ownerId,
      secret: env.OC_EGRESS_SECRET ?? '',
      ttlMs,
      initialEpoch: parsedEpoch,
      controlBaseUrl: env.OC_V5_CUTOVER_CONTROL_BASE_URL,
    })
    await client.verifyActive({ requireZeroNonSurvivable: true })
    await client.renew()
    await client.verifyActive({ requireZeroNonSurvivable: true })
    return
  }

  if (argv[0] === '--release-owned-fence') {
    const slot = argv[1] as 'A' | 'B'
    const ownerId = argv[2] ?? env.OC_V5_CUTOVER_FENCE_OWNER_ID ?? ''
    const client = createPrivateSlotCutoverFenceClient({
      slot,
      ownerId,
      secret: env.OC_EGRESS_SECRET ?? '',
      controlBaseUrl: env.OC_V5_CUTOVER_CONTROL_BASE_URL,
    })
    await client.releaseOwned()
    return
  }

  const [expectedMaster, expectedEgress, argOwnerId] = argv
  const release = /^\/opt\/openclaude\/openclaude-v5-releases\/rel-[a-f0-9]+-[0-9]{8}-[0-9]{6}$/
  assert.ok(expectedMaster && release.test(expectedMaster))
  assert.ok(expectedEgress && release.test(expectedEgress))
  assert.ok(env.DATABASE_URL, 'missing database configuration')
  const ownerId = (
    argOwnerId ??
    env.OC_V5_CUTOVER_FENCE_OWNER_ID ??
    `ordinary-cutover:${process.pid}:${Date.now()}`
  ).trim()
  assert.ok(FENCE_OWNER_RE.test(ownerId), 'invalid cutover fence ownerId')
  const ttlMs = resolveOrdinaryCutoverFenceTtlMs(env.OC_V5_ORDINARY_CUTOVER_FENCE_TTL_MS)
  const pollIntervalMs =
    env.OC_V5_CUTOVER_IDLE_POLL_MS && Number(env.OC_V5_CUTOVER_IDLE_POLL_MS) > 0
      ? Math.floor(Number(env.OC_V5_CUTOVER_IDLE_POLL_MS))
      : 15_000
  const timeoutMs =
    env.OC_V5_CUTOVER_IDLE_TIMEOUT_MS && Number(env.OC_V5_CUTOVER_IDLE_TIMEOUT_MS) > 0
      ? Math.floor(Number(env.OC_V5_CUTOVER_IDLE_TIMEOUT_MS))
      : 600_000

  const pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    options: '-c default_transaction_read_only=on',
    max: 2,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
  })
  const props = (unit: string) =>
    Object.fromEntries(
      execFileSync('systemctl', ['show', unit, '-p', 'ActiveState,SubState,MainPID'], {
        encoding: 'utf8',
        timeout: 5000,
      })
        .trim()
        .split('\n')
        .map((x) => x.split('=')),
    )
  const running = (unit: string, expected: string) => {
    const p = props(unit)
    assert.equal(p.ActiveState, 'active')
    assert.equal(p.SubState, 'running')
    assert.ok(Number(p.MainPID) > 0)
    assert.equal(readlinkSync(`/proc/${p.MainPID}/cwd`), expected)
    return Number(p.MainPID)
  }
  const identity = async (): Promise<{ slot: 'A' | 'B'; tag: string }> => {
    const { rows } = await pool.query(
      'SELECT phase,active_slot,active_release,candidate_slot,candidate_release FROM deploy_state WHERE singleton=true',
    )
    assert.equal(rows.length, 1)
    const s = rows[0]
    assert.equal(s.phase, 'stable')
    assert.equal(s.candidate_slot, null)
    assert.equal(s.candidate_release, null)
    assert.equal(s.active_release, expectedMaster)
    assert.ok(s.active_slot === 'A' || s.active_slot === 'B')
    const slot: 'A' | 'B' = s.active_slot
    const master = running(
      slot === 'A' ? 'openclaude-v5.service' : 'openclaude-v5-b.service',
      expectedMaster!,
    )
    const units = [
      'openclaude-v5-egress.service',
      'openclaude-v5-egress@A.service',
      'openclaude-v5-egress@B.service',
    ]
    const active = units.filter((unit) => {
      const p = props(unit)
      assert.ok(!['activating', 'deactivating', 'reloading'].includes(p.ActiveState))
      return p.ActiveState === 'active'
    })
    assert.equal(active.length, 1)
    const egress = running(active[0]!, expectedEgress!)
    const listeners = execFileSync('ss', ['-Hltnp', 'sport = :18892'], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim()
    const listenerPids = verifyListeners(listeners, egress, expectedEgress!, (pid) => {
      const parent = readFileSync(`/proc/${pid}/status`, 'utf8').match(/^PPid:\s+([0-9]+)$/m)
      assert.ok(parent, 'missing process parent')
      return { parent: Number(parent[1]), cwd: readlinkSync(`/proc/${pid}/cwd`) }
    })
    return { slot, tag: `${master}:${egress}:${listenerPids}:${slot}` }
  }
  try {
    assert.equal(
      (await pool.query('SHOW default_transaction_read_only')).rows[0]
        .default_transaction_read_only,
      'on',
    )
    const initial = await identity()
    const fenceClient = createPrivateSlotCutoverFenceClient({
      slot: initial.slot,
      ownerId,
      secret: env.OC_EGRESS_SECRET ?? '',
      ttlMs,
      controlBaseUrl: env.OC_V5_CUTOVER_CONTROL_BASE_URL,
    })
    await fenceClient.negotiateCapabilities()
    const egressStatsUrl =
      env.OC_V5_CUTOVER_EGRESS_STATS_URL || 'http://172.31.0.1:18892/internal/v5/egress-stats'
    const stats = async () => {
      const response = await fetch(egressStatsUrl, { signal: AbortSignal.timeout(5000) })
      assert.equal(response.status, 200)
      const body = (await response.json()) as { ok: boolean; role: string; inflight: Stats }
      assert.equal(body.ok, true)
      assert.equal(body.role, 'egress')
      return body.inflight
    }
    const journal = new BoxDurableJournal(pool)
    await waitForCommercialCutoverIdle({
      keepFenceOnSuccess: true,
      fenceTtlMs: fenceClient.ttlMs,
      pollIntervalMs,
      timeoutMs,
      engageCutoverFence: () => fenceClient.acquire(),
      renewCutoverFence: () => fenceClient.renew(),
      verifyCutoverFence: (verifyOpts) => fenceClient.verifyActive(verifyOpts),
      releaseCutoverFence: () => fenceClient.releaseOwned(),
      read: async () => {
        assert.equal((await identity()).tag, initial.tag, 'serving identity changed')
        const snapshot = await readIdleSnapshot({ pool, journal, stats })
        assert.equal((await identity()).tag, initial.tag, 'serving identity changed')
        return snapshot
      },
    })
    const epochOutFile = env.OC_V5_CUTOVER_FENCE_EPOCH_FILE?.trim()
    const heldEpoch = fenceClient.getHeldEpoch()
    if (epochOutFile && heldEpoch !== null) {
      writeFileSync(epochOutFile, `${heldEpoch}\n`, { encoding: 'utf8', mode: 0o600 })
    }
    if (heldEpoch !== null) {
      console.log(
        JSON.stringify({ fenceOwnerId: ownerId, fenceSlot: initial.slot, fenceEpoch: heldEpoch }),
      )
    }
  } finally {
    await pool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCommercialCutoverIdleCli().catch(() => {
    console.error('commercial idle proof unavailable or busy; refusing activation')
    process.exitCode = 1
  })
}
