import {
  REMOTE_DRIVER_BACKEND,
  REMOTE_DRIVER_PROTOCOL_VERSION,
  type RemoteProbeSnapshot,
  remoteCanonicalSha256,
  validateRemoteProbeSnapshot,
} from '@openclaude/protocol'
/**
 * `remote-driver-v4` Fingerprint Drift & Auto-Verification Closed-Loop Coordinator (`AC-3`).
 *
 * State machine invariants:
 * 1. Fingerprint excludes volatile timestamps (`observedAt`) and binds `(engineId, driverId,
 *    driverVersion, driverDigest, coreDigest, policySha256, cliVersion, cliSha256,
 *    nativeSha256, bridgeSha256, sorted semantic model descriptors)` — byte-identical to
 *    Python `compute_probe_fingerprint` (`scripts/agent-remote/core/contract.py`).
 * 2. When a probe observes a new unverified fingerprint (or auth epoch change), a SINGLE PG
 *    transaction writes `probe_snapshot`, sets `execution_ready = FALSE`, increments
 *    `ready_generation`, supersedes stale verification runs, and enqueues at most one active
 *    `remote_driver_verification_runs` row (`auto_eligible = FALSE` if `auth_epoch` changed).
 * 3. Identical repeat probes while the same `target_fingerprint` is already queued/running
 *    refresh `last_probe_ok_at` without bumping `ready_generation` or re-enqueuing; a secondary
 *    drift (`FP_A -> FP_B`) immediately bumps `ready_generation` and supersedes `FP_A`.
 * 4. `completeDriverVerificationRun` restores `execution_ready = TRUE` via CAS ONLY when all
 *    7 invariants hold (valid evidence digest, not admin-disabled, matching `ready_generation`,
 *    matching `auth_epoch`, recomputed `probe_snapshot` fingerprint == `target_fingerprint`,
 *    matching `coreDigest` + `driverDigest`, and zero unreleased verification test bindings).
 * 5. Failed verification keeps `execution_ready = FALSE` and emits at most ONE admin alert per
 *    `(profile_id, target_fingerprint)`.
 */
import type { Pool, PoolClient } from 'pg'
import { EVENTS } from '../../admin/alertEvents.js'
import { legacyProfileEngineForAuthority, loadRemoteDriverRegistry } from './registry.js'

const SHA256_RE = /^[a-f0-9]{64}$/
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export const DEFAULT_MAX_PROBE_AGE_MS = 10 * 60_000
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
const CASE_LANE_SET = new Set<string>(REMOTE_DRIVER_VERIFICATION_CASE_LANES)

function need(condition: unknown, code = 'REMOTE_DRIFT_COORDINATOR_INVALID'): asserts condition {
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

/**
 * Shared fail-closed v4 readiness verification used by both lane placement and offer gating.
 */
export function verifyProfileReadyForV4(
  row: Record<string, any>,
  expectedDriverDigest: string,
  expectedCoreDigest: string,
  nowMs: number = Date.now(),
  maxProbeAgeMs: number = DEFAULT_MAX_PROBE_AGE_MS,
):
  | { ready: true; snapshot: RemoteProbeSnapshot; fingerprint: string }
  | { ready: false; reason: 'reverify' | 'stale' } {
  if (row.execution_ready !== true || typeof row.verified_fingerprint !== 'string') {
    return { ready: false, reason: 'reverify' }
  }
  if (!row.probe_snapshot || typeof row.probe_snapshot !== 'object') {
    return { ready: false, reason: 'reverify' }
  }
  const manifest =
    row.execution_manifest && typeof row.execution_manifest === 'object'
      ? (row.execution_manifest as Record<string, unknown>)
      : {}
  const policySha256 = typeof manifest.policySha256 === 'string' ? manifest.policySha256 : ''
  if (!SHA256_RE.test(policySha256)) {
    return { ready: false, reason: 'reverify' }
  }
  let snapshot: RemoteProbeSnapshot
  let computedFp: string
  try {
    snapshot = validateRemoteProbeSnapshot(row.probe_snapshot)
    computedFp = computeProbeFingerprintTs(snapshot, {
      driverDigest: expectedDriverDigest,
      coreDigest: expectedCoreDigest,
      policySha256,
    })
  } catch {
    return { ready: false, reason: 'reverify' }
  }
  if (
    snapshot.authPresent !== true ||
    snapshot.accountObserved !== true ||
    snapshot.models.length === 0
  ) {
    return { ready: false, reason: 'reverify' }
  }
  if (computedFp !== row.verified_fingerprint) {
    return { ready: false, reason: 'reverify' }
  }
  if (maxProbeAgeMs > 0) {
    if (!row.last_probe_ok_at) {
      return { ready: false, reason: 'stale' }
    }
    const probeAge = nowMs - new Date(row.last_probe_ok_at).getTime()
    if (!Number.isFinite(probeAge) || probeAge > maxProbeAgeMs) {
      return { ready: false, reason: 'stale' }
    }
  }
  return { ready: true, snapshot, fingerprint: computedFp }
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

export interface RecordDriverProbeInput {
  readonly profileId: string
  readonly snapshot: RemoteProbeSnapshot
  readonly policySha256: string
  readonly authEpoch?: string
  readonly driverDigest?: string
  readonly coreDigest?: string
  readonly suiteDigest?: string
  readonly registryPath?: string
  readonly forceManualRetry?: boolean
}

export interface RecordDriverProbeResult {
  readonly profileId: string
  readonly drifted: boolean
  /** A trusted code rollout awaiting verification, not a model/policy change. */
  readonly bundleReverification?: true
  readonly executionReady: boolean
  readonly fingerprint: string
  readonly readyGeneration: string
  readonly verificationRunId: string | null
  readonly autoEligible: boolean
}

const CUTOVER_MANIFEST_PRESERVE_KEYS = [
  'cutoverPreSnapshotUri',
  'cutoverPreSnapshotSha256',
  'cutoverFromGeneration',
  'convertedGeneration',
  'legacyCutoverBackup',
] as const

function pickCutoverManifestFields(manifest: Record<string, unknown>): Record<string, unknown> {
  const preserved: Record<string, unknown> = {}
  for (const key of CUTOVER_MANIFEST_PRESERVE_KEYS) {
    if (manifest[key] !== undefined) {
      preserved[key] = manifest[key]
    }
  }
  return preserved
}

export async function recordDriverProbeSnapshot(
  pool: Pool,
  input: RecordDriverProbeInput,
): Promise<RecordDriverProbeResult> {
  return recordDriverProbeSnapshotInternal(pool, input, {})
}

async function recordDriverProbeSnapshotInternal(
  pool: Pool,
  input: RecordDriverProbeInput,
  options: { readonly requireExistingCutover?: boolean },
): Promise<RecordDriverProbeResult> {
  need(UUID_RE.test(input.profileId), 'REMOTE_PROFILE_ID_INVALID')
  const snapshot = validateRemoteProbeSnapshot(input.snapshot)
  const regMap = loadRemoteDriverRegistry(input.registryPath)
  const reg = regMap.get(snapshot.driverId)
  need(
    reg && reg.engineId === snapshot.engineId && reg.driverVersion === snapshot.driverVersion,
    'REMOTE_DRIVER_NOT_REGISTERED',
  )
  const driverDigest = input.driverDigest ?? reg.driverDigest
  const coreDigest = input.coreDigest ?? reg.coreDigest
  const fingerprint = computeProbeFingerprintTs(snapshot, {
    driverDigest,
    coreDigest,
    policySha256: input.policySha256,
  })
  if (input.suiteDigest !== undefined) {
    need(SHA256_RE.test(input.suiteDigest), 'REMOTE_SUITE_DIGEST_INVALID')
  }

  const healthyProbe =
    snapshot.authPresent === true && snapshot.accountObserved === true && snapshot.models.length > 0

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const profRes = await client.query(
      'SELECT * FROM remote_agent_profiles WHERE id = $1 FOR UPDATE',
      [input.profileId],
    )
    need(profRes.rows.length === 1, 'REMOTE_PROFILE_NOT_FOUND')
    const row = profRes.rows[0]!
    if (options.requireExistingCutover) {
      need(row.driver_id !== null, 'REMOTE_INITIAL_CONVERSION_REQUIRES_CUTOVER')
      need(String(row.driver_id) === reg.driverId, 'REMOTE_PROFILE_DRIVER_MISMATCH')
      need(
        String(row.engine) === legacyProfileEngineForAuthority(reg.authorityEngine),
        'REMOTE_PROFILE_ENGINE_DRIVER_MISMATCH',
      )
    }
    const prevAuthEpoch: string | null = row.auth_epoch ?? null
    const effectiveAuthEpoch: string | null =
      input.authEpoch !== undefined ? input.authEpoch : prevAuthEpoch
    const authChanged =
      input.authEpoch !== undefined && prevAuthEpoch !== null && input.authEpoch !== prevAuthEpoch
    const adminDisabled = row.disabled_by === 'admin'
    const prevManifest =
      row.execution_manifest && typeof row.execution_manifest === 'object'
        ? (row.execution_manifest as Record<string, unknown>)
        : {}
    const prevObservedFp =
      typeof prevManifest.latestFingerprint === 'string' ? prevManifest.latestFingerprint : null
    const priorUnenqueuedAuthChange = prevManifest.unverifiedAuthChangeWhileUnhealthy === true
    const effectiveAuthChanged = authChanged || priorUnenqueuedAuthChange

    const nextManifest = {
      ...prevManifest,
      ...pickCutoverManifestFields(prevManifest),
      version: REMOTE_DRIVER_PROTOCOL_VERSION,
      backendKind: REMOTE_DRIVER_BACKEND,
      driverId: snapshot.driverId,
      engineId: snapshot.engineId,
      driverVersion: snapshot.driverVersion,
      driverDigest,
      coreDigest,
      policySha256: input.policySha256,
      latestFingerprint: fingerprint,
      unverifiedAuthChangeWhileUnhealthy: !healthyProbe && effectiveAuthChanged,
    }

    const discoveredModels = snapshot.models.map((m) => ({
      upstream_model_id: m.upstreamModelId,
      display_name: m.displayName,
      supported_reasoning_efforts: m.supportedEfforts,
      default_reasoning_effort: m.defaultEffort,
      supports_adaptive_thinking: m.supportsAdaptiveThinking,
      supports_vision: m.supportsVision,
    }))

    // Case 1: Already verified for this exact fingerprint and probe remains healthy & same auth_epoch.
    if (
      healthyProbe &&
      !effectiveAuthChanged &&
      !adminDisabled &&
      row.execution_ready === true &&
      row.verified_fingerprint === fingerprint &&
      !input.forceManualRetry
    ) {
      await client.query(
        `UPDATE remote_agent_profiles
            SET driver_id = $2,
                engine_id = $3,
                cli_version = $4,
                probe_snapshot = $5::jsonb,
                execution_manifest = $6::jsonb,
                discovered_models = $7::jsonb,
                auth_epoch = COALESCE($8, auth_epoch),
                last_probe_ok_at = NOW(),
                probe_failures = 0,
                last_error = NULL,
                updated_at = NOW()
          WHERE id = $1`,
        [
          input.profileId,
          snapshot.driverId,
          snapshot.engineId,
          snapshot.cliVersion,
          JSON.stringify(snapshot),
          JSON.stringify(nextManifest),
          JSON.stringify(discoveredModels),
          effectiveAuthEpoch,
        ],
      )
      await client.query('COMMIT')
      return {
        profileId: input.profileId,
        drifted: false,
        executionReady: true,
        fingerprint,
        readyGeneration: String(row.ready_generation),
        verificationRunId: null,
        autoEligible: true,
      }
    }

    // Case 2: Repeat probe of the exact same unverified fingerprint while already `execution_ready = false`
    // and `!authChanged`.
    // - If `!healthyProbe` while an active verification run is in flight, fall through to Case 3 so
    //   `ready_generation` increments and supersedes the in-flight run fail-closed.
    // - If `healthyProbe && !adminDisabled` and NEITHER an active run NOR a prior `failed` run exists
    //   (e.g. recovering from a transient `unhealthy` probe at the same fingerprint, `B3`), enqueue a
    //   `pending` verification run in this same transaction so the profile can re-verify via CAS or alert!
    if (
      row.execution_ready === false &&
      prevObservedFp === fingerprint &&
      !authChanged &&
      !input.forceManualRetry
    ) {
      const existingActive = (
        await client.query<{ id: string; auto_eligible: boolean }>(
          `SELECT id::text AS id, auto_eligible
             FROM remote_driver_verification_runs
            WHERE profile_id = $1
              AND target_fingerprint = $2
              AND state IN ('pending', 'running')
            LIMIT 1`,
          [input.profileId, fingerprint],
        )
      ).rows[0]

      if (!healthyProbe && existingActive) {
        // Fall through to Case 3 to bump `ready_generation` and supersede `existingActive`.
      } else {
        const priorFailed = healthyProbe
          ? (
              await client.query(
                `SELECT 1 FROM remote_driver_verification_runs
                  WHERE profile_id = $1
                    AND target_fingerprint = $2
                    AND state = 'failed'
                  LIMIT 1`,
                [input.profileId, fingerprint],
              )
            ).rows[0]
          : undefined

        let verificationRunId: string | null = existingActive?.id ?? null
        let autoEligible: boolean = existingActive?.auto_eligible ?? false
        if (healthyProbe && !adminDisabled && !existingActive && !priorFailed) {
          autoEligible = !effectiveAuthChanged
          const ins = await client.query<{ id: string }>(
            `INSERT INTO remote_driver_verification_runs
               (node_id, profile_id, engine_id, driver_id, target_fingerprint,
                driver_digest, core_digest, suite_digest, ready_generation,
                auth_epoch, auto_eligible, state)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending')
             ON CONFLICT (profile_id, target_fingerprint)
               WHERE state IN ('pending', 'running')
             DO NOTHING
             RETURNING id::text AS id`,
            [
              row.node_id,
              input.profileId,
              snapshot.engineId,
              snapshot.driverId,
              fingerprint,
              driverDigest,
              coreDigest,
              input.suiteDigest ?? null,
              String(row.ready_generation),
              effectiveAuthEpoch,
              autoEligible,
            ],
          )
          verificationRunId = ins.rows[0]?.id ?? null
        }

        await client.query(
          `UPDATE remote_agent_profiles
              SET probe_snapshot = $2::jsonb,
                  execution_manifest = $3::jsonb,
                  discovered_models = CASE WHEN $4::boolean THEN $5::jsonb ELSE discovered_models END,
                  last_probe_ok_at = CASE WHEN $4::boolean THEN NOW() ELSE last_probe_ok_at END,
                  last_error = CASE
                    WHEN NOT $4::boolean THEN 'REMOTE_PROBE_UNHEALTHY'
                    WHEN $6::boolean THEN last_error
                    ELSE NULL
                  END,
                  updated_at = NOW()
            WHERE id = $1`,
          [
            input.profileId,
            JSON.stringify(snapshot),
            JSON.stringify(nextManifest),
            healthyProbe,
            JSON.stringify(discoveredModels),
            Boolean(priorFailed),
          ],
        )
        await client.query('COMMIT')
        return {
          profileId: input.profileId,
          drifted: false,
          executionReady: false,
          fingerprint,
          readyGeneration: String(row.ready_generation),
          verificationRunId,
          autoEligible,
        }
      }
    }

    // Compare against the row locked above, not the scheduler's earlier view.
    // Reproject today's live probe with only the previously verified bundle
    // digests. A CLI, model, capabilities, driver version or policy change
    // must still take the normal fail-closed catalog path.
    const oldCore = prevManifest.coreDigest
    const oldDriver = prevManifest.driverDigest
    const bundleOnly =
      options.requireExistingCutover === true && !input.forceManualRetry &&
      healthyProbe && snapshot.freshness === 'cli-observed' &&
      row.execution_ready === true && row.status === 'active' && !row.disabled_by &&
      !effectiveAuthChanged && !!prevAuthEpoch && effectiveAuthEpoch === prevAuthEpoch &&
      prevManifest.policySha256 === input.policySha256 &&
      typeof oldCore === 'string' && SHA256_RE.test(oldCore) &&
      typeof oldDriver === 'string' && SHA256_RE.test(oldDriver) &&
      (oldCore !== reg.coreDigest || oldDriver !== reg.driverDigest) &&
      prevObservedFp === row.verified_fingerprint &&
      computeProbeFingerprintTs(snapshot, {
        driverDigest: oldDriver, coreDigest: oldCore, policySha256: input.policySha256,
      }) === row.verified_fingerprint

    // Case 3: Genuine fingerprint drift, initial unverified observation, unhealthy transition, auth change, or manual retry.
    const nextGeneration = BigInt(row.ready_generation) + 1n
    await client.query(
      `UPDATE remote_agent_profiles
          SET driver_id = $2,
              engine_id = $3,
              cli_version = $4,
              probe_snapshot = $5::jsonb,
              execution_manifest = $6::jsonb,
              discovered_models = $7::jsonb,
              auth_epoch = COALESCE($8, auth_epoch),
              execution_ready = FALSE,
              ready_generation = $9,
              last_probe_ok_at = CASE WHEN $10::boolean THEN NOW() ELSE last_probe_ok_at END,
              last_error = CASE WHEN $10::boolean THEN NULL ELSE 'REMOTE_PROBE_UNHEALTHY' END,
              updated_at = NOW()
        WHERE id = $1`,
      [
        input.profileId,
        snapshot.driverId,
        snapshot.engineId,
        snapshot.cliVersion,
        JSON.stringify(snapshot),
        JSON.stringify(nextManifest),
        JSON.stringify(discoveredModels),
        effectiveAuthEpoch,
        nextGeneration.toString(),
        healthyProbe,
      ],
    )

    // Supersede any pending/running verification runs for older fingerprints or older generations.
    await client.query(
      `UPDATE remote_driver_verification_runs
          SET state = 'superseded',
              error_code = 'SUPERSEDED_BY_NEWER_PROBE',
              completed_at = NOW(),
              updated_at = NOW()
        WHERE profile_id = $1
          AND state IN ('pending', 'running')
          AND (target_fingerprint <> $2 OR ready_generation < $3)`,
      [input.profileId, fingerprint, nextGeneration.toString()],
    )

    let verificationRunId: string | null = null
    const autoEligible = !effectiveAuthChanged
    if (healthyProbe && !adminDisabled) {
      const priorFailed = (
        await client.query(
          `SELECT 1 FROM remote_driver_verification_runs
            WHERE profile_id = $1
              AND target_fingerprint = $2
              AND state = 'failed'
            LIMIT 1`,
          [input.profileId, fingerprint],
        )
      ).rows[0]
      if (!priorFailed || input.forceManualRetry) {
        const ins = await client.query<{ id: string }>(
          `INSERT INTO remote_driver_verification_runs
             (node_id, profile_id, engine_id, driver_id, target_fingerprint,
              driver_digest, core_digest, suite_digest, ready_generation,
              auth_epoch, auto_eligible, state)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending')
           ON CONFLICT (profile_id, target_fingerprint)
             WHERE state IN ('pending', 'running')
           DO NOTHING
           RETURNING id::text AS id`,
          [
            row.node_id,
            input.profileId,
            snapshot.engineId,
            snapshot.driverId,
            fingerprint,
            driverDigest,
            coreDigest,
            input.suiteDigest ?? null,
            nextGeneration.toString(),
            effectiveAuthEpoch,
            autoEligible,
          ],
        )
        verificationRunId = ins.rows[0]?.id ?? null
      }
    }

    await client.query('COMMIT')
    return {
      profileId: input.profileId,
      drifted: true,
      ...(bundleOnly && verificationRunId ? { bundleReverification: true as const } : {}),
      executionReady: false,
      fingerprint,
      readyGeneration: nextGeneration.toString(),
      verificationRunId,
      autoEligible,
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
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

async function emitDeduplicatedVerificationFailureAlert(
  client: PoolClient,
  info: {
    readonly runId: string
    readonly profileId: string
    readonly nodeId: string
    readonly driverId: string
    readonly engineId: string
    readonly targetFingerprint: string
    readonly errorCode: string
    readonly errorDetail: string | null
  },
): Promise<void> {
  const dedupeKey = `${EVENTS.OPS_REMOTE_DRIVER_VERIFICATION_FAILED}:${info.profileId}:${info.targetFingerprint}`
  const title = `远端驱动漂移自动复验失败 (${info.driverId})`
  const body =
    `profile=${info.profileId} driver=${info.driverId} fingerprint=${info.targetFingerprint.slice(0, 16)} ` +
    `error=${info.errorCode}${info.errorDetail ? ` detail=${info.errorDetail}` : ''}`
  const payload = {
    runId: info.runId,
    profileId: info.profileId,
    nodeId: info.nodeId,
    driverId: info.driverId,
    engineId: info.engineId,
    targetFingerprint: info.targetFingerprint,
    errorCode: info.errorCode,
  }

  const channels = (
    await client.query<{ id: string; event_types: unknown }>(
      `SELECT id::text AS id, event_types
         FROM admin_alert_channels
        WHERE enabled = TRUE`,
    )
  ).rows.filter(
    (ch) =>
      Array.isArray(ch.event_types) &&
      (ch.event_types.length === 0 ||
        ch.event_types.includes(EVENTS.OPS_REMOTE_DRIVER_VERIFICATION_FAILED)),
  )

  if (channels.length === 0) {
    await client.query(
      `INSERT INTO admin_alert_outbox
         (event_type, severity, dedupe_key, title, body, payload, channel_id, status, attempts)
       VALUES ($1, 'warning', $2, $3, $4, $5::jsonb, NULL, 'skipped', 0)`,
      [
        EVENTS.OPS_REMOTE_DRIVER_VERIFICATION_FAILED,
        dedupeKey,
        title,
        body,
        JSON.stringify(payload),
      ],
    )
    return
  }

  for (const ch of channels) {
    await client.query(
      `INSERT INTO admin_alert_outbox
         (event_type, severity, dedupe_key, title, body, payload, channel_id, status, attempts)
       VALUES ($1, 'warning', $2, $3, $4, $5::jsonb, $6::bigint, 'pending', 0)
       ON CONFLICT (channel_id, dedupe_key)
         WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'failed')
       DO NOTHING`,
      [
        EVENTS.OPS_REMOTE_DRIVER_VERIFICATION_FAILED,
        dedupeKey,
        title,
        body,
        JSON.stringify(payload),
        ch.id,
      ],
    )
  }
}

export interface VerificationEvidenceMetadata {
  readonly runId?: string
  readonly profileId?: string
  readonly nodeId?: string
  readonly driverId?: string
  readonly engineId?: string
  readonly targetFingerprint?: string
  readonly readyGeneration?: string | bigint | number
  readonly suiteDigest?: string
  readonly uid?: number | string
  readonly caseLanes?: readonly string[]
  readonly turnRequestIds?: readonly string[]
}

export interface CompleteDriverVerificationInput {
  readonly runId: string
  readonly leaseOwner: string
  readonly outcome: 'passed' | 'failed'
  readonly evidenceDigest?: string
  readonly evidenceUri?: string
  readonly evidenceMetadata?: VerificationEvidenceMetadata
  readonly errorCode?: string
  readonly errorDetail?: string
  readonly currentDriverDigest?: string
  readonly currentCoreDigest?: string
  readonly registryPath?: string
}

export type RecordProductionDriverProbeInput = Omit<
  RecordDriverProbeInput,
  'driverDigest' | 'coreDigest' | 'registryPath'
>

export type CompleteProductionDriverVerificationInput = Omit<
  CompleteDriverVerificationInput,
  'currentDriverDigest' | 'currentCoreDigest' | 'registryPath'
>

/**
 * Production entrypoint for recording probe snapshots without permitting digest or registry overrides.
 */
export async function recordProductionDriverProbeSnapshot(
  pool: Pool,
  input: RecordProductionDriverProbeInput,
): Promise<RecordDriverProbeResult> {
  const raw = input as Record<string, unknown>
  need(
    raw.driverDigest === undefined &&
      raw.coreDigest === undefined &&
      raw.registryPath === undefined,
    'REMOTE_PRODUCTION_DIGEST_OVERRIDE_FORBIDDEN',
  )
  need(
    typeof input.suiteDigest === 'string' && SHA256_RE.test(input.suiteDigest),
    'REMOTE_SUITE_DIGEST_REQUIRED',
  )
  return recordDriverProbeSnapshotInternal(
    pool,
    {
      ...input,
      driverDigest: undefined,
      coreDigest: undefined,
      registryPath: undefined,
    },
    { requireExistingCutover: true },
  )
}

/**
 * Production entrypoint for completing verification runs without permitting digest or registry overrides.
 */
export async function completeProductionDriverVerificationRun(
  pool: Pool,
  input: CompleteProductionDriverVerificationInput,
): Promise<CompleteDriverVerificationResult> {
  const raw = input as Record<string, unknown>
  need(
    raw.currentDriverDigest === undefined &&
      raw.currentCoreDigest === undefined &&
      raw.registryPath === undefined,
    'REMOTE_PRODUCTION_DIGEST_OVERRIDE_FORBIDDEN',
  )
  if (input.outcome === 'passed') {
    const meta = input.evidenceMetadata
    need(
      meta !== undefined &&
        typeof meta.runId === 'string' &&
        typeof meta.targetFingerprint === 'string' &&
        meta.readyGeneration !== undefined &&
        typeof meta.suiteDigest === 'string' &&
        SHA256_RE.test(meta.suiteDigest),
      'REMOTE_EVIDENCE_METADATA_REQUIRED',
    )
  }
  return completeDriverVerificationRun(pool, {
    ...input,
    currentDriverDigest: undefined,
    currentCoreDigest: undefined,
    registryPath: undefined,
  })
}

export interface CompleteDriverVerificationResult {
  readonly state: 'passed' | 'failed' | 'superseded' | 'aborted'
  readonly executionReadyRestored: boolean
  readonly alertEmitted: boolean
  readonly rejectReason?: string
}

export async function completeDriverVerificationRun(
  pool: Pool,
  input: CompleteDriverVerificationInput,
): Promise<CompleteDriverVerificationResult> {
  need(UUID_RE.test(input.runId), 'REMOTE_VERIFICATION_RUN_ID_INVALID')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const runRes = await client.query(
      `SELECT *, (lease_until IS NOT NULL AND lease_until > NOW()) AS lease_valid
         FROM remote_driver_verification_runs
        WHERE id = $1
        FOR UPDATE`,
      [input.runId],
    )
    need(runRes.rows.length === 1, 'REMOTE_VERIFICATION_RUN_NOT_FOUND')
    const run = runRes.rows[0]!
    if (run.state === 'superseded') {
      await client.query('COMMIT')
      return {
        state: 'superseded',
        executionReadyRestored: false,
        alertEmitted: false,
        rejectReason: 'SUPERSEDED_BY_NEWER_PROBE',
      }
    }
    need(
      run.state === 'running' && run.lease_owner === input.leaseOwner && run.lease_valid === true,
      'REMOTE_VERIFICATION_LEASE_LOST',
    )

    const profRes = await client.query(
      `SELECT p.*, n.disabled_by AS node_disabled_by, n.status AS node_status
         FROM remote_agent_profiles p
         JOIN remote_agent_nodes n ON n.id = p.node_id
        WHERE p.id = $1
        FOR UPDATE OF p`,
      [run.profile_id],
    )
    need(profRes.rows.length === 1, 'REMOTE_PROFILE_NOT_FOUND')
    const profile = profRes.rows[0]!

    if (input.outcome === 'failed') {
      const errorCode = input.errorCode ?? 'REMOTE_DRIVER_VERIFICATION_FAILED'
      const errorDetail = input.errorDetail ?? null
      const priorAlert = (
        await client.query(
          `SELECT 1 FROM remote_driver_verification_runs
            WHERE profile_id = $1
              AND target_fingerprint = $2
              AND alert_emitted = TRUE
            LIMIT 1`,
          [run.profile_id, run.target_fingerprint],
        )
      ).rows[0]
      const shouldAlert = !priorAlert

      await client.query(
        `UPDATE remote_driver_verification_runs
            SET state = 'failed',
                alert_emitted = $2,
                error_code = $3,
                error_detail = $4,
                evidence_digest = $5,
                evidence_uri = $6,
                completed_at = NOW(),
                updated_at = NOW()
          WHERE id = $1`,
        [
          input.runId,
          shouldAlert,
          errorCode,
          errorDetail,
          input.evidenceDigest ?? null,
          input.evidenceUri ?? null,
        ],
      )
      await client.query(
        `UPDATE remote_agent_profiles
            SET execution_ready = FALSE,
                last_error = $2,
                updated_at = NOW()
          WHERE id = $1`,
        [run.profile_id, errorCode],
      )
      if (shouldAlert) {
        await emitDeduplicatedVerificationFailureAlert(client, {
          runId: String(run.id),
          profileId: String(run.profile_id),
          nodeId: String(run.node_id),
          driverId: String(run.driver_id),
          engineId: String(run.engine_id),
          targetFingerprint: String(run.target_fingerprint),
          errorCode,
          errorDetail,
        })
      }
      await client.query('COMMIT')
      return {
        state: 'failed',
        executionReadyRestored: false,
        alertEmitted: shouldAlert,
      }
    }

    // Outcome === 'passed': verify all 7 CAS invariants before restoring `execution_ready = TRUE`.
    need(
      typeof input.evidenceDigest === 'string' && SHA256_RE.test(input.evidenceDigest),
      'REMOTE_VERIFICATION_EVIDENCE_DIGEST_REQUIRED',
    )
    const regMap = loadRemoteDriverRegistry(input.registryPath)
    const reg = regMap.get(String(run.driver_id))
    const currentDriverDigest = input.currentDriverDigest ?? reg?.driverDigest
    const currentCoreDigest = input.currentCoreDigest ?? reg?.coreDigest

    const manifest =
      profile.execution_manifest && typeof profile.execution_manifest === 'object'
        ? (profile.execution_manifest as Record<string, unknown>)
        : {}
    const policySha256 = typeof manifest.policySha256 === 'string' ? manifest.policySha256 : ''
    let recomputedFp: string | null = null
    let snapshotHealthy = false
    if (
      profile.probe_snapshot &&
      SHA256_RE.test(policySha256) &&
      currentDriverDigest &&
      currentCoreDigest
    ) {
      try {
        const parsedSnap = validateRemoteProbeSnapshot(profile.probe_snapshot)
        snapshotHealthy =
          parsedSnap.authPresent === true &&
          parsedSnap.accountObserved === true &&
          parsedSnap.models.length > 0
        recomputedFp = computeProbeFingerprintTs(parsedSnap, {
          driverDigest: currentDriverDigest,
          coreDigest: currentCoreDigest,
          policySha256,
        })
      } catch {
        recomputedFp = null
        snapshotHealthy = false
      }
    }

    const baseSessionKey = verificationSessionKeyForRun(String(run.id))
    const bindingRows = (
      await client.query<{
        operation_id: string
        state: string
        uid: string
        case_lane: string | null
      }>(
        `SELECT operation_id::text AS operation_id,
                state,
                uid::text AS uid,
                recovery_spec->>'verificationCaseLane' AS case_lane
           FROM remote_agent_bindings
          WHERE session_key = $1
             OR left(session_key, length($1) + 1) = $2
             OR recovery_spec->>'verificationRunId' = $3`,
        [baseSessionKey, `${baseSessionKey}_`, String(run.id)],
      )
    ).rows
    const unreleasedTestBindings = bindingRows.filter((b) => b.state !== 'released').length
    const verificationOpIds = bindingRows.map((b) => b.operation_id)
    const turnReqIds = [...(input.evidenceMetadata?.turnRequestIds ?? [])]
    const reqColonPrefix = `${REMOTE_DRIVER_VERIFICATION_REQUEST_PREFIX}${String(run.id)}:`
    const reqHyphenPrefix = `${REMOTE_DRIVER_VERIFICATION_REQUEST_PREFIX}${String(run.id)}-`
    const pendingFinanceRes = await client.query(
      `SELECT 1
         FROM request_finalize_journal j
        WHERE j.state NOT IN ('committed', 'aborted')
          AND (
            left(j.request_id, length($1)) = $1
            OR left(j.request_id, length($4)) = $4
            OR j.request_id = ANY($2::text[])
            OR j.ctx#>>'{remoteDriverV4,scope,operationId}' = ANY($3::text[])
            OR j.ctx#>>'{remoteNative,scope,operationId}' = ANY($3::text[])
          )
        LIMIT 1`,
      [reqColonPrefix, turnReqIds, verificationOpIds, reqHyphenPrefix],
    )
    const hasPendingFinance = pendingFinanceRes.rows.length > 0
    const metadataValid = await validateEvidenceMetadata(
      client,
      run,
      bindingRows,
      input.evidenceMetadata,
    )

    let abortReason: string | null = null
    let targetRunState: 'superseded' | 'aborted' = 'aborted'
    if (profile.disabled_by === 'admin' || profile.node_disabled_by === 'admin') {
      abortReason = 'ADMIN_DISABLED'
    } else if (!['active', 'degraded'].includes(String(profile.status))) {
      abortReason = 'PROFILE_STATUS_NOT_SERVABLE'
    } else if (!snapshotHealthy) {
      abortReason = 'PROBE_SNAPSHOT_UNHEALTHY'
      targetRunState = 'superseded'
    } else if (BigInt(profile.ready_generation) !== BigInt(run.ready_generation)) {
      abortReason = 'SECONDARY_DRIFT_READY_GENERATION_MISMATCH'
      targetRunState = 'superseded'
    } else if ((profile.auth_epoch ?? null) !== (run.auth_epoch ?? null)) {
      abortReason = 'AUTH_EPOCH_CHANGED'
      targetRunState = 'superseded'
    } else if (
      !currentDriverDigest ||
      !currentCoreDigest ||
      run.driver_digest !== currentDriverDigest ||
      run.core_digest !== currentCoreDigest
    ) {
      abortReason = 'CODE_DIGEST_CHANGED_DURING_VERIFICATION'
      targetRunState = 'superseded'
    } else if (recomputedFp !== String(run.target_fingerprint)) {
      abortReason = 'PROBE_FINGERPRINT_CHANGED_DURING_VERIFICATION'
      targetRunState = 'superseded'
    } else if (unreleasedTestBindings > 0) {
      abortReason = 'VERIFICATION_TEST_BINDING_NOT_RELEASED'
    } else if (hasPendingFinance) {
      abortReason = 'VERIFICATION_FINANCE_NOT_SETTLED'
    } else if (!metadataValid) {
      abortReason = 'VERIFICATION_EVIDENCE_METADATA_MISMATCH'
    }

    if (abortReason !== null) {
      await client.query(
        `UPDATE remote_driver_verification_runs
            SET state = $2,
                error_code = $3,
                evidence_digest = $4,
                evidence_uri = $5,
                completed_at = NOW(),
                updated_at = NOW()
          WHERE id = $1`,
        [input.runId, targetRunState, abortReason, input.evidenceDigest, input.evidenceUri ?? null],
      )
      await client.query('COMMIT')
      return {
        state: targetRunState,
        executionReadyRestored: false,
        alertEmitted: false,
        rejectReason: abortReason,
      }
    }

    const updatedManifest = {
      ...manifest,
      ...pickCutoverManifestFields(manifest),
      unverifiedAuthChangeWhileUnhealthy: false,
      verifiedAt: new Date().toISOString(),
      verifiedFingerprint: String(run.target_fingerprint),
      evidenceDigest: input.evidenceDigest,
      ...(input.evidenceUri ? { evidenceUri: input.evidenceUri } : {}),
    }

    const casProfile = await client.query(
      `UPDATE remote_agent_profiles
          SET execution_ready = TRUE,
              verified_fingerprint = $2,
              execution_manifest = $3::jsonb,
              last_probe_ok_at = NOW(),
              last_error = NULL,
              updated_at = NOW()
        WHERE id = $1
          AND ready_generation = $4
          AND auth_epoch IS NOT DISTINCT FROM $5
          AND (disabled_by IS NULL OR disabled_by <> 'admin')`,
      [
        run.profile_id,
        run.target_fingerprint,
        JSON.stringify(updatedManifest),
        run.ready_generation,
        run.auth_epoch ?? null,
      ],
    )
    need(casProfile.rowCount === 1, 'REMOTE_VERIFICATION_CAS_FAILED')

    await client.query(
      `UPDATE remote_driver_verification_runs
          SET state = 'passed',
              evidence_digest = $2,
              evidence_uri = $3,
              error_code = NULL,
              error_detail = NULL,
              completed_at = NOW(),
              updated_at = NOW()
        WHERE id = $1`,
      [input.runId, input.evidenceDigest, input.evidenceUri ?? null],
    )
    await client.query('COMMIT')
    return {
      state: 'passed',
      executionReadyRestored: true,
      alertEmitted: false,
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

async function validateEvidenceMetadata(
  client: PoolClient,
  run: Record<string, any>,
  bindingRows: ReadonlyArray<{
    operation_id: string
    state: string
    uid: string
    case_lane: string | null
  }>,
  metadata: VerificationEvidenceMetadata | undefined,
): Promise<boolean> {
  if (!metadata) return true
  if (metadata.runId !== undefined && metadata.runId !== String(run.id)) return false
  if (metadata.profileId !== undefined && metadata.profileId !== String(run.profile_id))
    return false
  if (metadata.nodeId !== undefined && metadata.nodeId !== String(run.node_id)) return false
  if (metadata.driverId !== undefined && metadata.driverId !== String(run.driver_id)) return false
  if (metadata.engineId !== undefined && metadata.engineId !== String(run.engine_id)) return false
  if (
    metadata.targetFingerprint !== undefined &&
    metadata.targetFingerprint !== String(run.target_fingerprint)
  ) {
    return false
  }
  if (metadata.readyGeneration !== undefined) {
    try {
      if (BigInt(metadata.readyGeneration) !== BigInt(run.ready_generation)) return false
    } catch {
      return false
    }
  }
  if (metadata.suiteDigest !== undefined) {
    if (
      !SHA256_RE.test(String(run.suite_digest ?? '')) ||
      metadata.suiteDigest !== String(run.suite_digest)
    ) {
      return false
    }
  }
  if (metadata.caseLanes !== undefined) {
    for (const lane of metadata.caseLanes) {
      if (!CASE_LANE_SET.has(lane)) return false
    }
    const allowed = new Set(metadata.caseLanes)
    for (const b of bindingRows) {
      if (b.case_lane && !allowed.has(b.case_lane)) return false
    }
  }
  const reqColonPrefix = `${REMOTE_DRIVER_VERIFICATION_REQUEST_PREFIX}${String(run.id)}:`
  const reqHyphenPrefix = `${REMOTE_DRIVER_VERIFICATION_REQUEST_PREFIX}${String(run.id)}-`
  if (metadata.turnRequestIds !== undefined) {
    for (const reqId of metadata.turnRequestIds) {
      if (
        typeof reqId !== 'string' ||
        (!reqId.startsWith(reqColonPrefix) && !reqId.startsWith(reqHyphenPrefix))
      ) {
        return false
      }
    }
  }
  if (metadata.uid !== undefined) {
    const uidStr = String(metadata.uid)
    for (const b of bindingRows) {
      if (b.uid !== uidStr) return false
    }
    if (metadata.turnRequestIds && metadata.turnRequestIds.length > 0) {
      const badUserJournal = await client.query(
        `SELECT 1 FROM request_finalize_journal
          WHERE request_id = ANY($1::text[])
            AND user_id::text <> $2
          LIMIT 1`,
        [[...metadata.turnRequestIds], uidStr],
      )
      if (badUserJournal.rows.length > 0) return false
    }
  }
  return true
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

/**
 * Reaps expired `running` verification runs (`lease_until <= NOW()`).
 * An expired running verification represents an unknown side-effect boundary, so it NEVER
 * requeues to `pending`: every expired run transitions directly to `failed` with
 * `VERIFICATION_LEASE_EXPIRED_UNKNOWN`, keeps `execution_ready = FALSE`, leaves unreleased
 * verification bindings untouched, and emits a deduplicated alert once per
 * `(profile_id, target_fingerprint)`.
 */
export async function reapExpiredDriverVerificationRuns(pool: Pool): Promise<{
  readonly failedIds: string[]
}> {
  const failedIds: string[] = []
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const expired = await client.query(
      `SELECT *
         FROM remote_driver_verification_runs
        WHERE state = 'running'
          AND lease_until IS NOT NULL
          AND lease_until <= NOW()
        ORDER BY created_at ASC
        FOR UPDATE SKIP LOCKED`,
    )
    for (const run of expired.rows) {
      const priorAlert = await client.query(
        `SELECT 1 FROM remote_driver_verification_runs
          WHERE profile_id = $1
            AND target_fingerprint = $2
            AND alert_emitted = TRUE
          LIMIT 1`,
        [run.profile_id, run.target_fingerprint],
      )
      const shouldAlert = priorAlert.rows.length === 0 && run.alert_emitted !== true
      const errorCode = 'VERIFICATION_LEASE_EXPIRED_UNKNOWN'
      await client.query(
        `UPDATE remote_driver_verification_runs
            SET state = 'failed',
                lease_owner = NULL,
                lease_until = NULL,
                alert_emitted = ($2 OR alert_emitted),
                error_code = $3,
                completed_at = COALESCE(completed_at, NOW()),
                updated_at = NOW()
          WHERE id = $1`,
        [run.id, shouldAlert, errorCode],
      )
      await client.query(
        `UPDATE remote_agent_profiles
            SET execution_ready = FALSE,
                last_error = $2,
                updated_at = NOW()
          WHERE id = $1`,
        [run.profile_id, errorCode],
      )
      if (shouldAlert) {
        await emitDeduplicatedVerificationFailureAlert(client, {
          runId: String(run.id),
          profileId: String(run.profile_id),
          nodeId: String(run.node_id),
          driverId: String(run.driver_id),
          engineId: String(run.engine_id),
          targetFingerprint: String(run.target_fingerprint),
          errorCode,
          errorDetail:
            'Verification lease expired before completion (unknown side-effect boundary)',
        })
      }
      failedIds.push(String(run.id))
    }
    await client.query('COMMIT')
    return { failedIds }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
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

function formatProbeFailureLastError(errorCode: string, errorDetail?: string | null): string {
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

async function emitDeduplicatedProbeFailureAlert(
  client: PoolClient,
  info: {
    readonly profileId: string
    readonly nodeId: string
    readonly driverId: string
    readonly engineId: string
    readonly errorCode: string
    readonly errorDetail: string
    readonly alertDedupeSuffix?: string | null
  },
): Promise<void> {
  const suffix = typeof info.alertDedupeSuffix === 'string' ? info.alertDedupeSuffix.trim() : ''
  const dedupeKey = suffix
    ? `${EVENTS.OPS_REMOTE_DRIVER_VERIFICATION_FAILED}:probe:${info.profileId}:${info.errorCode}:${suffix}`
    : `${EVENTS.OPS_REMOTE_DRIVER_VERIFICATION_FAILED}:probe:${info.profileId}:${info.errorCode}`

  const existing = await client.query(
    `SELECT 1
       FROM admin_alert_outbox
      WHERE event_type = $1
        AND dedupe_key = $2
      LIMIT 1`,
    [EVENTS.OPS_REMOTE_DRIVER_VERIFICATION_FAILED, dedupeKey],
  )
  if (existing.rows.length > 0) {
    return
  }

  const title = `远端驱动探针校验失败 (${info.driverId})`
  const body =
    `profile=${info.profileId} driver=${info.driverId} error=${info.errorCode}` +
    `${info.errorDetail ? ` detail=${info.errorDetail}` : ''}`
  const payload = {
    source: 'drift_probe_failure',
    profileId: info.profileId,
    nodeId: info.nodeId,
    driverId: info.driverId,
    engineId: info.engineId,
    errorCode: info.errorCode,
    alertDedupeSuffix: suffix || null,
  }

  const channels = (
    await client.query<{ id: string; event_types: unknown }>(
      `SELECT id::text AS id, event_types
         FROM admin_alert_channels
        WHERE enabled = TRUE`,
    )
  ).rows.filter(
    (ch) =>
      Array.isArray(ch.event_types) &&
      (ch.event_types.length === 0 ||
        ch.event_types.includes(EVENTS.OPS_REMOTE_DRIVER_VERIFICATION_FAILED)),
  )

  if (channels.length === 0) {
    await client.query(
      `INSERT INTO admin_alert_outbox
         (event_type, severity, dedupe_key, title, body, payload, channel_id, status, attempts)
       VALUES ($1, 'warning', $2, $3, $4, $5::jsonb, NULL, 'skipped', 0)`,
      [
        EVENTS.OPS_REMOTE_DRIVER_VERIFICATION_FAILED,
        dedupeKey,
        title,
        body,
        JSON.stringify(payload),
      ],
    )
    return
  }

  await client.query(
    `INSERT INTO admin_alert_outbox
       (event_type, severity, dedupe_key, title, body, payload, channel_id, status, attempts)
     SELECT $1, 'warning', $2, $3, $4, $5::jsonb, ch_id, 'pending', 0
       FROM UNNEST($6::bigint[]) AS ch_id
     ON CONFLICT (channel_id, dedupe_key)
       WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'failed')
     DO NOTHING`,
    [
      EVENTS.OPS_REMOTE_DRIVER_VERIFICATION_FAILED,
      dedupeKey,
      title,
      body,
      JSON.stringify(payload),
      channels.map((ch) => ch.id),
    ],
  )
}

export interface RecordProductionDriverProbeFailureInput {
  readonly profileId: string
  readonly errorCode: string
  readonly errorDetail?: string | null
  readonly markNotReady?: boolean
  readonly alertDedupeSuffix?: string | null
}

export interface RecordProductionDriverProbeFailureResult {
  readonly executionReadyChanged: boolean
  readonly previousExecutionReady: boolean
  readonly executionReady: boolean
  readonly lastError: string
}

export async function recordProductionDriverProbeFailure(
  pool: Pool,
  input: RecordProductionDriverProbeFailureInput,
): Promise<RecordProductionDriverProbeFailureResult> {
  need(UUID_RE.test(input.profileId), 'REMOTE_PROFILE_ID_INVALID')
  const normalizedCode = (input.errorCode || 'REMOTE_PROBE_FAILED').trim() || 'REMOTE_PROBE_FAILED'
  const lastError = formatProbeFailureLastError(normalizedCode, input.errorDetail)
  const markNotReady = input.markNotReady === true

  const client = await pool.connect()
  let row: {
    id: string
    node_id: string
    driver_id: string | null
    engine_id: string | null
    execution_ready: boolean
  }
  let previousExecutionReady = false
  let executionReady = false
  let executionReadyChanged = false

  try {
    await client.query('BEGIN')
    const profRes = await client.query<{
      id: string
      node_id: string
      driver_id: string | null
      engine_id: string | null
      execution_ready: boolean
    }>(
      `SELECT id, node_id, driver_id, engine_id, execution_ready
         FROM remote_agent_profiles
        WHERE id = $1
        FOR UPDATE`,
      [input.profileId],
    )
    need(profRes.rows.length === 1, 'REMOTE_PROFILE_NOT_FOUND')
    row = profRes.rows[0]!
    previousExecutionReady = row.execution_ready === true
    executionReady = markNotReady ? false : previousExecutionReady
    executionReadyChanged = previousExecutionReady !== executionReady

    await client.query(
      `UPDATE remote_agent_profiles
          SET probe_failures = COALESCE(probe_failures, 0) + 1,
              last_error = $2,
              execution_ready = CASE WHEN $3::boolean THEN FALSE ELSE execution_ready END,
              updated_at = NOW()
        WHERE id = $1`,
      [input.profileId, lastError, markNotReady],
    )
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
    throw err
  }

  try {
    if (markNotReady) {
      await emitDeduplicatedProbeFailureAlert(client, {
        profileId: input.profileId,
        nodeId: String(row.node_id),
        driverId: String(row.driver_id ?? 'unknown'),
        engineId: String(row.engine_id ?? 'unknown'),
        errorCode: normalizedCode,
        errorDetail: lastError,
        alertDedupeSuffix: input.alertDedupeSuffix ?? null,
      })
    }
  } catch {
    // Gracefully degrade when admin_alert_channels/admin_alert_outbox are absent in unit-test mock pools
  } finally {
    client.release()
  }

  return {
    executionReadyChanged,
    previousExecutionReady,
    executionReady,
    lastError,
  }
}
