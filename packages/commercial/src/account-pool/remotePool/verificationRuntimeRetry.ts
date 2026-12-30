import type { Pool } from 'pg'
import { DEFAULT_MAX_PROBE_AGE_MS } from './driftCoordinator.js'
import { type RemoteDriverVerificationPolicy, verificationSponsorUid } from './verificationBudget.js'
import { proveVerificationRuntime } from './verificationRuntimeProof.js'
import type { DriverVerificationExecutorDeps } from './verificationTypes.js'

export interface RuntimeRetryTarget {
  readonly profileId: string
  readonly fingerprint: string
  readonly readyGeneration: string
  readonly observedAuthEpoch: string | null
}

// Only preflight failures before worker creation qualify. Do not retry lease expiry,
// bad manifests, parity violations, aborted runs or paid verification cases.
// An additional row in this generation consumes the one retry, even if it also fails.
const eligibleRun = `
  SELECT r.id::text AS id
    FROM remote_driver_verification_runs r
    JOIN remote_agent_profiles p ON p.id = r.profile_id AND p.node_id = r.node_id
    JOIN remote_agent_nodes n ON n.id = p.node_id
   WHERE p.id = $1 AND r.target_fingerprint = $2 AND r.ready_generation = $3
     AND r.suite_digest = $4 AND r.auth_epoch = $5 AND p.auth_epoch = r.auth_epoch
     AND r.driver_id = $6 AND p.driver_id = r.driver_id AND p.engine_id = r.engine_id
     AND p.account_fingerprint IS NOT DISTINCT FROM $7
     AND p.execution_manifest->>'policySha256' = $8
     AND p.execution_manifest->>'latestFingerprint' = r.target_fingerprint
     AND p.execution_manifest->>'driverDigest' = r.driver_digest
     AND p.execution_manifest->>'coreDigest' = r.core_digest
     AND p.ready_generation = r.ready_generation AND NOT p.execution_ready
     AND p.status = 'active' AND n.status = 'active'
     AND p.disabled_by IS NULL AND n.disabled_by IS NULL
     AND p.probe_snapshot->>'authPresent' = 'true' AND p.probe_snapshot->>'accountObserved' = 'true'
     AND jsonb_array_length(p.probe_snapshot->'models') > 0
     AND p.last_probe_ok_at > NOW() - $10::double precision * INTERVAL '1 millisecond'
     AND r.state = 'failed' AND r.auto_eligible AND r.attempt_count = 1
     AND r.lease_owner LIKE 'drift-scheduler-%'
     AND r.completed_at <= NOW() - INTERVAL '2 minutes'
     AND r.error_code IN ('REMOTE_VERIFICATION_RUNTIME_REBUILD_REQUIRED',
                          'REMOTE_VERIFICATION_CONTAINER_NOT_RUNNING',
                          'REMOTE_VERIFICATION_PROFILE_NOT_AUTHORIZED')
     AND r.error_detail = r.error_code AND r.evidence_digest IS NULL
     AND NOT EXISTS (SELECT 1 FROM remote_driver_verification_runs other
                      WHERE other.profile_id = r.profile_id AND other.id <> r.id
                        AND other.ready_generation = r.ready_generation)
     AND NOT EXISTS (SELECT 1 FROM remote_agent_bindings b
                      WHERE b.profile_id = r.profile_id
                        AND b.recovery_spec->>'verificationRunId' = r.id::text)
     AND (SELECT COUNT(*) FROM remote_driver_verification_runs
           WHERE created_at >= NOW() - INTERVAL '24 hours'
             AND state IN ('running', 'passed', 'failed')) < $9`

/** Requeue, never re-enable. The ordinary claim, policy/budget, evidence and completion CAS still apply. */
export async function queueRecoveredRuntimeVerification(
  pool: Pool,
  deps: Pick<DriverVerificationExecutorDeps, 'containerSource' | 'fixtures'>,
  policy: RemoteDriverVerificationPolicy,
  target: RuntimeRetryTarget,
  suiteDigest: string,
  closing: () => boolean,
): Promise<string | null> {
  const bound = policy.authorizedProfiles[target.profileId]
  if (!policy.autoVerifyEnabled || !bound || !policy.allowedCanonicalModels[bound.driverId] ||
      !target.observedAuthEpoch || target.observedAuthEpoch !== bound.authEpoch || closing()) return null
  if ((deps.containerSource.sponsorUid ?? 3) !== policy.uid || policy.uid !== verificationSponsorUid()) return null
  const args = [
    target.profileId, target.fingerprint, target.readyGeneration, suiteDigest,
    bound.authEpoch, bound.driverId, bound.accountFingerprint, bound.policySha256, policy.maxRunsPerDay,
    DEFAULT_MAX_PROBE_AGE_MS,
  ]
  const candidate = (await pool.query<{ id: string }>(eligibleRun, args)).rows[0]
  if (!candidate) return null

  // No PG locks or new runs while waiting for the correct local deployment. A leader change
  // can interrupt this check; the normal executor repeats the proof before opening any lane.
  const container = await deps.containerSource()
  if (!container || closing()) return null
  await (deps.fixtures?.proveRuntime ?? proveVerificationRuntime)(container.dockerId)
  if (closing()) return null

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('SELECT id FROM remote_agent_profiles WHERE id = $1 FOR UPDATE', [target.profileId])
    // Repeat the eligibility check after acquiring the profile's generation lock.
    // Only retry the exact failed attempt whose runtime we just checked.
    const locked = (await client.query<{ id: string }>(eligibleRun, args)).rows[0]
    if (closing() || locked?.id !== candidate.id) {
      await client.query('ROLLBACK')
      return null
    }
    const result = await client.query<{ id: string }>(
      `INSERT INTO remote_driver_verification_runs
           (node_id, profile_id, engine_id, driver_id, target_fingerprint,
            driver_digest, core_digest, suite_digest, ready_generation, auth_epoch)
       SELECT node_id, profile_id, engine_id, driver_id, target_fingerprint,
              driver_digest, core_digest, suite_digest, ready_generation, auth_epoch
         FROM remote_driver_verification_runs
        WHERE id = $1 AND state = 'failed' AND auto_eligible
       ON CONFLICT (profile_id, target_fingerprint) WHERE state IN ('pending','running')
       DO NOTHING RETURNING id::text`,
      [candidate.id],
    )
    await client.query('COMMIT')
    return result.rows[0]?.id ?? null
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}
