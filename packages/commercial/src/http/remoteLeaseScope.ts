import type { TurnLease } from '@openclaude/protocol'
import type { PoolClient } from 'pg'
import { REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION } from '../billing/remoteNativeBillingIdentity.js'

/**
 * Only for an already bound remote turn, never a new admission. Caller holds
 * the active dispatch lock; the epoch stays read-only. The original epoch stays in BOTH signed
 * objects; this proof cannot grant new model access or rebase an egress ticket.
 */
export async function proveUnrelatedRemoteEpochs(
  client: PoolClient,
  lease: TurnLease,
  current: bigint,
  turnKey: string,
  requestId: string,
  dispatchId: string,
  attempt: number,
): Promise<boolean | null> {
  const from = BigInt(lease.securityEpoch)
  if (current <= from) return null
  const { rows } = await client.query<{ allowed: boolean; bound: boolean }>(
    `SELECT (
        SELECT count(*) = $2::bigint - $1::bigint
           AND (SELECT epoch FROM model_security_epoch WHERE id) = $2::bigint
          FROM remote_lease_epoch_scope
         WHERE epoch > $1 AND epoch <= $2
           AND cardinality(models) > 0 AND array_position(models, NULL) IS NULL
           AND NOT (models && $3::text[])
      ) AS allowed, EXISTS (
        SELECT 1 FROM request_finalize_journal j
        JOIN remote_agent_bindings b
          ON b.operation_id = (j.ctx#>>'{remoteDriverV4,scope,operationId}')::uuid
         AND b.generation::text = j.ctx#>>'{remoteDriverV4,scope,generation}'
         AND b.run_id::text = j.ctx#>>'{remoteDriverV4,scope,runId}'
         AND b.auth_epoch::text = j.ctx#>>'{remoteDriverV4,scope,authEpoch}'
         AND b.canonical_model_id = $4 AND b.uid = j.user_id
         AND b.container_db_id = j.container_id
         AND b.remote_protocol_version = 4 AND b.state = 'running'
       WHERE j.request_id = $5 AND j.user_id = $6 AND j.container_id = $7
         AND j.dispatch_id = $8 AND j.attempt_no = $9 AND j.state = 'inflight'
         AND j.ctx->>'remoteNativeBillingRecovery' = $10
         AND j.ctx#>>'{remoteDriverV4,authorityTurnId}' = $11
         AND j.ctx#>>'{remoteDriverV4,turnKey}' = $12
         AND j.ctx#>>'{remoteDriverV4,authority,securityEpoch}' = $1::bigint::text
         AND j.ctx#>>'{remoteDriverV4,scope,backendKind}' = 'remote-driver-v4'
         AND j.ctx#>'{remoteDriverV4,input}' <> 'null'::jsonb
         AND j.ctx#>'{remoteDriverV4,receipt}' = 'null'::jsonb
      ) AS bound`,
    [from.toString(), current.toString(), [lease.canonicalModel, ...(lease.auxModels ?? [])],
      lease.canonicalModel, requestId, lease.uid, lease.containerId, dispatchId, attempt,
      REMOTE_DRIVER_V4_BILLING_RECOVERY_VERSION, lease.authorityTurnId, turnKey],
  )
  return rows[0]?.bound ? rows[0].allowed === true : null
}
