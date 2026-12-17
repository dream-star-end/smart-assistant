import {
  type RemoteProbeSnapshot,
  validateRemoteProbeSnapshot,
  remoteCanonicalSha256,
  REMOTE_DRIVER_PROTOCOL_VERSION,
} from '@openclaude/protocol'
import type { Pool } from 'pg'

export const SHA256_RE = /^[a-f0-9]{64}$/
export const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export const REMOTE_DRIVER_VERIFICATION_SESSION_PREFIX = 'agent:v4verify:webchat:dm:rv_'
export const REMOTE_DRIVER_VERIFICATION_REQUEST_PREFIX = 'rdv-'
export const REMOTE_DRIVER_VERIFICATION_CASE_LANES = [
  'g1',
  'g2',
  'g3',
  'g4pre',
  'g4mid',
  'g4disc',
  'g4stop',
  'g5',
  'g6a',
  'g6b',
  'g7old',
  'g7new',
  's1',
  's2',
  's3',
  's4',
] as const
export type RemoteDriverVerificationCaseLane =
  (typeof REMOTE_DRIVER_VERIFICATION_CASE_LANES)[number]
export const CASE_LANE_SET = new Set<string>(REMOTE_DRIVER_VERIFICATION_CASE_LANES)

export function need(condition: unknown, code = 'REMOTE_DRIFT_COORDINATOR_INVALID'): asserts condition {
  if (!condition) throw new Error(code)
}

export function verificationSessionKeyForRun(runId: string): string {
  need(UUID_RE.test(runId), 'REMOTE_VERIFICATION_RUN_ID_INVALID')
  return `${REMOTE_DRIVER_VERIFICATION_SESSION_PREFIX}${runId.toLowerCase().replaceAll('-', '')}`
}

export function verificationSessionKeyForCaseLane(runId: string, caseLane: string): string {
  need(UUID_RE.test(runId), 'REMOTE_VERIFICATION_RUN_ID_INVALID')
  need(
    typeof caseLane === 'string' && CASE_LANE_SET.has(caseLane),
    'REMOTE_VERIFICATION_CASE_LANE_INVALID',
  )
  return `${REMOTE_DRIVER_VERIFICATION_SESSION_PREFIX}${runId.toLowerCase().replaceAll('-', '')}_${caseLane}`
}

export function verificationTurnRequestId(
  runId: string,
  caseLane: string,
  turnIndex: number | string,
): string {
  need(UUID_RE.test(runId), 'REMOTE_VERIFICATION_RUN_ID_INVALID')
  need(
    typeof caseLane === 'string' && CASE_LANE_SET.has(caseLane),
    'REMOTE_VERIFICATION_CASE_LANE_INVALID',
  )
  const turnStr = typeof turnIndex === 'number' ? String(turnIndex) : turnIndex
  need(/^[1-9][0-9]{0,5}$/.test(turnStr), 'REMOTE_VERIFICATION_TURN_INDEX_INVALID')
  return `${REMOTE_DRIVER_VERIFICATION_REQUEST_PREFIX}${runId}-${caseLane}-${turnStr}`
}

export function isReservedVerificationSessionKey(sessionKey: string): boolean {
  return (
    typeof sessionKey === 'string' &&
    (sessionKey.startsWith(REMOTE_DRIVER_VERIFICATION_SESSION_PREFIX) ||
      sessionKey.startsWith('remote-driver-verify:'))
  )
}

export function computeProbeFingerprintTs(
  rawSnapshot: RemoteProbeSnapshot,
  digests: {
    readonly driverDigest: string
    readonly coreDigest: string
    readonly policySha256: string
  },
): string {
  const snapshot = validateRemoteProbeSnapshot(rawSnapshot)
  need(
    SHA256_RE.test(digests.driverDigest) &&
      SHA256_RE.test(digests.coreDigest) &&
      SHA256_RE.test(digests.policySha256),
    'REMOTE_PROBE_DIGEST_INVALID',
  )
  const modelsSem = [...snapshot.models]
    .sort((a, b) =>
      a.upstreamModelId < b.upstreamModelId ? -1 : a.upstreamModelId > b.upstreamModelId ? 1 : 0,
    )
    .map((m) => ({
      upstreamModelId: m.upstreamModelId,
      supportedEfforts: [...m.supportedEfforts],
      defaultEffort: m.defaultEffort ?? null,
      supportsAdaptiveThinking: m.supportsAdaptiveThinking,
      supportsVision: m.supportsVision,
    }))

  return remoteCanonicalSha256({
    version: REMOTE_DRIVER_PROTOCOL_VERSION,
    engineId: snapshot.engineId,
    driverId: snapshot.driverId,
    driverVersion: snapshot.driverVersion,
    driverDigest: digests.driverDigest,
    coreDigest: digests.coreDigest,
    policySha256: digests.policySha256,
    cliVersion: snapshot.cliVersion,
    cliSha256: snapshot.cliSha256,
    nativeSha256: snapshot.nativeSha256 ?? null,
    bridgeSha256: snapshot.bridgeSha256 ?? null,
    models: modelsSem,
  })
}

export interface VerificationRunView {
  readonly id: string
  readonly nodeId: string
  readonly profileId: string
  readonly engineId: string
  readonly driverId: string
  readonly targetFingerprint: string
  readonly driverDigest: string
  readonly coreDigest: string
  readonly suiteDigest: string | null
  readonly readyGeneration: string
  readonly authEpoch: string | null
  readonly autoEligible: boolean
  readonly state: 'pending' | 'running' | 'passed' | 'failed' | 'superseded' | 'aborted'
  readonly leaseOwner: string | null
  readonly attemptCount: number
  readonly alertEmitted: boolean
}

function mapRunRow(r: Record<string, any>): VerificationRunView {
  return {
    id: String(r.id),
    nodeId: String(r.node_id),
    profileId: String(r.profile_id),
    engineId: String(r.engine_id),
    driverId: String(r.driver_id),
    targetFingerprint: String(r.target_fingerprint),
    driverDigest: String(r.driver_digest),
    coreDigest: String(r.core_digest),
    suiteDigest: r.suite_digest ? String(r.suite_digest) : null,
    readyGeneration: String(r.ready_generation),
    authEpoch: r.auth_epoch ? String(r.auth_epoch) : null,
    autoEligible: Boolean(r.auto_eligible),
    state: r.state,
    leaseOwner: r.lease_owner ? String(r.lease_owner) : null,
    attemptCount: Number(r.attempt_count ?? 0),
    alertEmitted: Boolean(r.alert_emitted),
  }
}

export async function claimDriverVerificationRun(
  pool: Pool,
  input: {
    readonly leaseOwner: string
    readonly leaseMs?: number
    readonly profileId?: string
    readonly allowManual?: boolean
    readonly maxAttempts?: number
  },
): Promise<VerificationRunView | null> {
  need(
    typeof input.leaseOwner === 'string' && input.leaseOwner.trim().length > 0,
    'REMOTE_VERIFICATION_OWNER_INVALID',
  )
  const leaseMs = Math.min(15 * 60_000, Math.max(5_000, Math.floor(input.leaseMs ?? 5 * 60_000)))
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? 1))
  const res = await pool.query(
    `WITH candidate AS (
       SELECT r.id
         FROM remote_driver_verification_runs r
         JOIN remote_agent_profiles p ON p.id = r.profile_id
         JOIN remote_agent_nodes n ON n.id = r.node_id
        WHERE ($3::uuid IS NULL OR r.profile_id = $3::uuid)
          AND (r.auto_eligible = TRUE OR $4::boolean = TRUE)
          AND r.attempt_count < $5
          AND (p.disabled_by IS NULL OR p.disabled_by <> 'admin')
          AND (n.disabled_by IS NULL OR n.disabled_by <> 'admin')
          AND (
            r.state = 'pending'
            OR (r.state = 'running' AND r.lease_until IS NOT NULL AND r.lease_until <= NOW())
          )
        ORDER BY r.created_at ASC
        FOR UPDATE OF r SKIP LOCKED
        LIMIT 1
     )
     UPDATE remote_driver_verification_runs r
        SET state = 'running',
            lease_owner = $1,
            lease_until = NOW() + ($2::bigint * INTERVAL '1 millisecond'),
            attempt_count = r.attempt_count + 1,
            updated_at = NOW()
       FROM candidate c
      WHERE r.id = c.id
      RETURNING r.*`,
    [
      input.leaseOwner.trim(),
      leaseMs,
      input.profileId ?? null,
      Boolean(input.allowManual),
      maxAttempts,
    ],
  )
  if (res.rows.length === 0) return null
  return mapRunRow(res.rows[0]!)
}

/**
 * Renews a running verification lease only if owned by `leaseOwner`, not yet expired
 * under DB `NOW()`, and still within the hard `maxTotalDurationMs` ceiling since `created_at`.
 */
export async function renewDriverVerificationLease(
  pool: Pool,
  input: {
    readonly runId: string
    readonly leaseOwner: string
    readonly leaseMs?: number
    readonly maxTotalDurationMs?: number
  },
): Promise<{ renewed: boolean; leaseUntil: string | null }> {
  need(UUID_RE.test(input.runId), 'REMOTE_VERIFICATION_RUN_ID_INVALID')
  need(
    typeof input.leaseOwner === 'string' && input.leaseOwner.trim().length > 0,
    'REMOTE_VERIFICATION_OWNER_INVALID',
  )
  const rawMaxTotal = input.maxTotalDurationMs ?? 45 * 60_000
  need(
    typeof rawMaxTotal === 'number' &&
      Number.isSafeInteger(rawMaxTotal) &&
      rawMaxTotal > 0 &&
      rawMaxTotal <= 4 * 3600_000,
    'REMOTE_VERIFICATION_MAX_DURATION_INVALID',
  )
  const leaseMs = Math.min(15 * 60_000, Math.max(5_000, Math.floor(input.leaseMs ?? 5 * 60_000)))
  const res = await pool.query<{ lease_until: string }>(
    `UPDATE remote_driver_verification_runs
        SET lease_until = NOW() + ($3::bigint * INTERVAL '1 millisecond'),
            updated_at = NOW()
      WHERE id = $1
        AND state = 'running'
        AND lease_owner = $2
        AND lease_until IS NOT NULL
        AND lease_until > NOW()
        AND created_at + ($4::bigint * INTERVAL '1 millisecond') > NOW()
      RETURNING lease_until::text AS lease_until`,
    [input.runId, input.leaseOwner.trim(), leaseMs, rawMaxTotal],
  )
  if (res.rows.length === 0) {
    return { renewed: false, leaseUntil: null }
  }
  return { renewed: true, leaseUntil: res.rows[0]!.lease_until }
}

const REMOTE_PROBE_DIGEST_MISMATCH_CODES = new Set([
  'REMOTE_PROBE_CORE_DIGEST_MISMATCH',
  'REMOTE_PROBE_DRIVER_DIGEST_MISMATCH',
])

const UPPER_SNAKE_CODE_RE = /^[A-Z][A-Z0-9_]{2,80}$/
const EMBEDDED_REMOTE_CODE_RE = /\b(REMOTE_[A-Z0-9_]{2,80})\b/
const LEADING_UPPER_CODE_RE = /^\s*([A-Z][A-Z0-9_]{2,80})\b/

export function extractRemoteProbeErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const rawCode = (err as { code?: unknown }).code
    if (typeof rawCode === 'string') {
      const trimmed = rawCode.trim()
      if (UPPER_SNAKE_CODE_RE.test(trimmed)) return trimmed
    }
  }
  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : String(err ?? '')
  const trimmed = message.trim()
  if (UPPER_SNAKE_CODE_RE.test(trimmed)) return trimmed
  const remoteMatch = EMBEDDED_REMOTE_CODE_RE.exec(trimmed)
  if (remoteMatch?.[1]) return remoteMatch[1]
  const leadingMatch = LEADING_UPPER_CODE_RE.exec(trimmed)
  if (leadingMatch?.[1]) return leadingMatch[1]
  return 'REMOTE_PROBE_FAILED'
}

export function isRemoteProbeDigestMismatchError(err: unknown): boolean {
  return REMOTE_PROBE_DIGEST_MISMATCH_CODES.has(extractRemoteProbeErrorCode(err))
}

export function formatProbeFailureLastError(errorCode: string, errorDetail?: string | null): string {
  const code = errorCode.trim() || 'REMOTE_PROBE_FAILED'
  const detail = typeof errorDetail === 'string' ? errorDetail.trim() : ''
  let raw: string
  if (detail) {
    raw = detail.includes(code) ? detail : `${code}: ${detail}`
  } else if (code === 'REMOTE_PROBE_CORE_DIGEST_MISMATCH') {
    raw = `${code}: 远端驱动核心包摘要与服务端不一致`
  } else if (code === 'REMOTE_PROBE_DRIVER_DIGEST_MISMATCH') {
    raw = `${code}: 远端驱动包摘要与服务端不一致`
  } else {
    raw = code
  }
  return raw.length > 500 ? `${raw.slice(0, 497)}...` : raw
}
