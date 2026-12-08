/**
 * Transport-level RTT probing and authoritative profile slot reconciliation for `remote-driver-v4`.
 *
 * Root causes fixed (OCV5-1133 Wave 2):
 * 1. Legacy `probeRemoteAgentNodeLive` timed full cold-SSH + Python + CLI discovery (`codex app-server
 *    model/list`, ~5-11s) and persisted that wall-clock duration as network `rtt_ms_p50` (and
 *    fabricated `rtt_ms_p95 = round(rtt * 1.4)`), crushing healthy remote nodes to 0.3x routing weight.
 * 2. Periodic v4 `driftScheduler` updated `remote_agent_profiles.last_probe_ok_at` but never refreshed
 *    `remote_agent_nodes.rtt_ms_p50`, `rtt_ms_p95`, or `last_probe_at`, leaving older nodes frozen for
 *    weeks and pure-v4 nodes (`kl-mirror`) permanently `NULL`.
 * 3. `remote_agent_profiles.hot_slots` / `active_slots` were never incremented on lane placement or
 *    activation (only decremented on revoke), leaving all active profiles permanently at `hot_slots = 0`.
 */
import { createConnection } from 'node:net'
import { performance } from 'node:perf_hooks'

export interface NodeTransportRttMeasurement {
  readonly rttMsP50: number
  readonly rttMsP95: number
  readonly samplesMs: readonly number[]
}

export interface MeasureNodeTransportRttInput {
  readonly sshHost: string
  readonly sshPort: number
  readonly sampleCount?: number
  readonly timeoutMs?: number
  /** Optional injectable single-probe timer for deterministic tests or custom mux RTT probes. */
  readonly probeOnce?: (host: string, port: number, timeoutMs: number) => Promise<number | null>
}

export type NodeRttProbeFn = (
  input: Pick<MeasureNodeTransportRttInput, 'sshHost' | 'sshPort'>,
) => Promise<NodeTransportRttMeasurement | null>

const DEFAULT_SAMPLE_COUNT = 3
const DEFAULT_SAMPLE_TIMEOUT_MS = 2_000
const MAX_PLAUSIBLE_TRANSPORT_RTT_MS = 5_000

/** Nearest-rank percentile over positive RTT samples (clamped to >= 1 ms). */
export function computePercentileMs(samples: readonly number[], percentile: number): number {
  const clean = samples
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b)
  if (clean.length === 0) return 0
  const p = Math.max(0, Math.min(100, percentile))
  const rank = Math.ceil((p / 100) * clean.length)
  const idx = Math.max(0, Math.min(clean.length - 1, rank - 1))
  return Math.max(1, Math.round(clean[idx]!))
}

/**
 * Single non-destructive TCP handshake RTT probe to `sshHost:sshPort` (1 network RTT).
 * Avoids cold SSH auth, forced-command `guard.py` restrictions, Python boot, and CLI startup.
 */
export function measureTcpHandshakeOnce(
  host: string,
  port: number,
  timeoutMs = DEFAULT_SAMPLE_TIMEOUT_MS,
): Promise<number | null> {
  if (!host || !Number.isSafeInteger(port) || port <= 0 || port > 65535) {
    return Promise.resolve(null)
  }
  return new Promise<number | null>((resolve) => {
    let settled = false
    const started = performance.now()
    const socket = createConnection({ host, port })
    const finish = (value: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.destroy()
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), Math.max(100, timeoutMs))
    timer.unref()
    socket.once('connect', () => {
      const elapsed = Math.max(1, Math.round(performance.now() - started))
      finish(elapsed)
    })
    socket.once('error', () => finish(null))
  })
}

/**
 * Measures pure network transport RTT (p50 & p95) to a remote node's SSH endpoint across
 * `sampleCount` lightweight TCP handshakes, completely decoupled from CLI discovery latency.
 */
export async function measureNodeTransportRtt(
  input: MeasureNodeTransportRttInput,
): Promise<NodeTransportRttMeasurement | null> {
  const sampleCount = Math.max(1, Math.min(7, Math.floor(input.sampleCount ?? DEFAULT_SAMPLE_COUNT)))
  const timeoutMs = Math.max(100, Math.min(5_000, Math.floor(input.timeoutMs ?? DEFAULT_SAMPLE_TIMEOUT_MS)))
  const probe = input.probeOnce ?? measureTcpHandshakeOnce

  const samplesMs: number[] = []
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = await probe(input.sshHost, input.sshPort, timeoutMs)
    if (
      typeof sample === 'number' &&
      Number.isFinite(sample) &&
      sample > 0 &&
      sample <= MAX_PLAUSIBLE_TRANSPORT_RTT_MS
    ) {
      samplesMs.push(Math.max(1, Math.round(sample)))
    }
  }
  if (samplesMs.length === 0) return null
  return {
    rttMsP50: computePercentileMs(samplesMs, 50),
    rttMsP95: computePercentileMs(samplesMs, 95),
    samplesMs,
  }
}

export interface NodeRttQueryable {
  query<R = any>(
    sql: string,
    params?: any[],
  ): Promise<{ readonly rows: readonly R[]; readonly rowCount?: number | null }>
}

/**
 * Persist transport RTT and refresh `remote_agent_nodes.last_probe_at` without touching
 * node status or overwriting valid RTTs when a transport probe returned null.
 */
export async function recordNodeTransportRtt(
  db: NodeRttQueryable,
  input: {
    readonly nodeId: string
    readonly rttMsP50: number | null
    readonly rttMsP95: number | null
  },
): Promise<void> {
  const p50 =
    typeof input.rttMsP50 === 'number' && Number.isFinite(input.rttMsP50) && input.rttMsP50 > 0
      ? Math.max(1, Math.round(input.rttMsP50))
      : null
  const p95 =
    typeof input.rttMsP95 === 'number' && Number.isFinite(input.rttMsP95) && input.rttMsP95 > 0
      ? Math.max(p50 ?? 1, Math.round(input.rttMsP95))
      : p50
  await db.query(
    `UPDATE remote_agent_nodes
        SET rtt_ms_p50 = COALESCE($2, rtt_ms_p50),
            rtt_ms_p95 = COALESCE($3, rtt_ms_p95),
            last_probe_at = NOW(),
            updated_at = NOW()
      WHERE id = $1`,
    [input.nodeId, p50, p95],
  )
}

export interface ReconciledProfileSlots {
  readonly profileId: string
  readonly hotSlots: number
  readonly activeSlots: number
}

/**
 * Reconciles `remote_agent_profiles.hot_slots` and `active_slots` authoritatively from
 * live `remote_agent_bindings` rows (pg-mem and PostgreSQL compatible).
 *
 * Semantics:
 * - `hot_slots`: count of live `'running'` lane bindings currently warm/hot on the profile.
 * - `active_slots`: count of all non-released lane bindings (`state <> 'released'`).
 */
export async function reconcileRemoteProfileSlotCounts(
  db: NodeRttQueryable,
  profileId: string,
): Promise<ReconciledProfileSlots | null> {
  const agg = await db.query<{ hot_slots: number | string; active_slots: number | string }>(
    `SELECT COALESCE(SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END), 0)::int AS hot_slots,
            COALESCE(SUM(CASE WHEN state <> 'released' THEN 1 ELSE 0 END), 0)::int AS active_slots
       FROM remote_agent_bindings
      WHERE profile_id = $1`,
    [profileId],
  )
  const row = agg.rows[0]
  if (!row) return null
  const hotSlots = Math.max(0, Math.trunc(Number(row.hot_slots ?? 0)))
  const activeSlots = Math.max(0, Math.trunc(Number(row.active_slots ?? 0)))
  await db.query(
    `UPDATE remote_agent_profiles
        SET hot_slots = $2,
            active_slots = $3,
            updated_at = NOW()
      WHERE id = $1
        AND (hot_slots IS DISTINCT FROM $2 OR active_slots IS DISTINCT FROM $3)`,
    [profileId, hotSlots, activeSlots],
  )
  return { profileId, hotSlots, activeSlots }
}
