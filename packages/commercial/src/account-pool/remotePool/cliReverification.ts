import type { RemoteProbeSnapshot } from '@openclaude/protocol'
import type { PoolClient } from 'pg'
import { computeProbeFingerprintTs } from './driftVerification.js'

const RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/**
 * The caller holds the profile lock and has revalidated its old snapshot.
 * This is a decision to defer catalog reconciliation, never to approve the new
 * binary, rebase a lease, or place a new lane. Only an existing v4 execution
 * pinned to that passed generation needs draining.
 */
export async function hasPinnedCliUpgrade(
  client: PoolClient,
  previous: RemoteProbeSnapshot,
  current: RemoteProbeSnapshot,
  baseline: {
    profileId: string
    generation: string
    authEpoch: string
    fingerprint: string
    suiteDigest: string
    driverDigest: string
    coreDigest: string
    policySha256: string
  },
): Promise<boolean> {
  if (
    current.source !== previous.source ||
    current.accountHint !== previous.accountHint ||
    current.planType !== previous.planType ||
    current.cliSha256 === previous.cliSha256 ||
    !RELEASE.test(previous.cliVersion) || !RELEASE.test(current.cliVersion) ||
    current.cliVersion.localeCompare(previous.cliVersion, 'en', { numeric: true }) <= 0
  ) return false

  // Only the CLI release may differ. The fingerprint still covers the model
  // set and capabilities, native/bridge binaries, driver, core and policy.
  const projected = { ...current, cliVersion: previous.cliVersion, cliSha256: previous.cliSha256 }
  if (computeProbeFingerprintTs(projected, baseline) !== baseline.fingerprint) return false

  const { rows } = await client.query(
    `SELECT 1 AS pinned
       FROM remote_agent_bindings b
       JOIN remote_driver_verification_runs r
         ON r.profile_id = b.profile_id AND r.node_id = b.node_id
        AND r.driver_id = b.driver_id AND r.engine_id = b.engine_id
        AND b.auth_epoch = r.auth_epoch AND b.probe_fingerprint = r.target_fingerprint
        AND b.driver_digest = r.driver_digest AND b.core_digest = r.core_digest
      WHERE b.profile_id = $1 AND r.ready_generation = $2 AND r.auth_epoch = $3
        AND r.target_fingerprint = $4 AND r.suite_digest = $5 AND r.state = 'passed'
        AND b.backend_kind = 'remote-driver-v4' AND b.remote_protocol_version = 4
        AND b.state = 'running'
      LIMIT 1`,
    [baseline.profileId, baseline.generation, baseline.authEpoch, baseline.fingerprint, baseline.suiteDigest],
  )
  return rows.length > 0
}
