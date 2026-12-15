/** Resolve canonical actor from one current durable-dispatch snapshot, never request identity fields. */
import type { ContainerIdentity } from '../auth/containerIdentity.js'
import { assertExpectedAuthzEpoch, isAnyActionScopeRevoked } from '../auth/revocationEpochs.js'
import type { QueryRunner } from '../db/queries.js'
import type { SystemActor } from './operations.js'
import {
  intersectAdmissionGrantCapabilities,
  SystemHelpGrantError,
  validateAdmissionSnapshot,
  type SystemHelpAdmissionSnapshot,
  type SystemHelpCommandKind,
  type SystemHelpIdentityScope,
  type SystemHelpScope,
} from './helpGrant.js'

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 32 || code === 127) return true
  }
  return false
}

/** Admission and refresh both resolve the actor here, with session ownership,
 * active runtime and the durable producer fenced in a single PG snapshot.
 * This read never initializes epochs or changes any session state. */
export async function readInteractiveProposalActor(runner: QueryRunner, proof: SystemHelpIdentityScope) {
  const result = await runner.query<{
    role: 'user' | 'admin'
    user_epoch: string | null
    session_epoch: string | null
    generation: string
  }>(
    `SELECT u.role, ue.epoch::text AS user_epoch, se.epoch::text AS session_epoch,
            encode(sha256(convert_to(ac.container_internal_id, 'UTF8')), 'hex') AS generation
       FROM turn_dispatches td
       JOIN users u ON u.id=td.user_id AND u.status='active' AND u.deleted_at IS NULL
       JOIN client_sessions cs ON cs.id=td.session_id AND cs.user_id=('c:' || td.user_id::text)
         AND cs.agent_id=td.agent_id AND cs.deleted_at IS NULL
       JOIN agent_containers ac ON ac.id=td.agent_container_id AND ac.user_id=td.user_id
         AND ac.runtime_kind='docker' AND ac.state='active' AND ac.container_internal_id<>''
       LEFT JOIN authz_revocation_epochs ue ON ue.scope_kind='user' AND ue.scope_id=td.user_id::text
       LEFT JOIN authz_revocation_epochs se ON se.scope_kind='session' AND se.scope_id=td.session_id
      WHERE td.dispatch_id=$1::uuid AND td.attempt_no=$2 AND td.user_id=$3 AND td.agent_container_id=$4
        AND td.owner_id=$5 AND td.lease_epoch=$6 AND td.session_id=$7 AND td.agent_id=$8
        AND td.runtime_kind='docker' AND td.status='admitted'
        AND td.terminal_at IS NULL AND td.producer_fenced_at IS NULL
        AND ue.tombstoned_at IS NULL AND se.tombstoned_at IS NULL`,
    [proof.dispatchId, proof.attemptNo, proof.uid, proof.containerId, proof.ownerId,
      proof.dispatchLeaseEpoch, proof.sessionId, proof.agentId],
  )
  return result.rows.length === 1 ? result.rows[0] : undefined
}

export async function resolveCurrentSystemHelpActor(
  runner: QueryRunner,
  identity: Pick<ContainerIdentity, 'userId' | 'containerId'>,
  proof: SystemHelpIdentityScope & { allowedKinds?: readonly SystemHelpCommandKind[] },
  expectedSecurityEpoch?: string,
): Promise<{ actor: SystemActor; scope: SystemHelpScope }> {
  if (proof.uid !== String(identity.userId) || proof.containerId !== String(identity.containerId)) {
    throw new SystemHelpGrantError('INVALID_CONTEXT')
  }
  let validatedAdmission: SystemHelpAdmissionSnapshot | undefined
  if (proof.admission !== undefined) {
    validatedAdmission = validateAdmissionSnapshot(proof.admission)
    if (hasControlOrWhitespace(proof.sessionId)) {
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }
  }
  const result = await runner.query<{
    user_id: string
    role: 'user' | 'admin'
    session_id: string
    agent_id: string
    dispatch_id: string
    attempt_no: number
    owner_id: string
    dispatch_lease_epoch: string
    security_epoch: string
  }>(
    `SELECT u.id::text AS user_id, u.role, td.session_id, td.agent_id,
       td.dispatch_id::text AS dispatch_id, td.attempt_no, td.owner_id,
       td.lease_epoch::text AS dispatch_lease_epoch, se.epoch::text AS security_epoch
      FROM turn_dispatches td
      JOIN users u ON u.id=td.user_id AND u.status='active' AND u.deleted_at IS NULL AND u.role IN ('user','admin')
      JOIN client_sessions cs ON cs.id=td.session_id AND cs.user_id=('c:' || td.user_id::text) AND cs.agent_id=td.agent_id AND cs.deleted_at IS NULL
      JOIN model_security_epoch se ON se.id=TRUE
     WHERE td.dispatch_id=$1::uuid AND td.attempt_no=$2::integer
       AND td.user_id=$3::bigint AND td.agent_container_id=$4::bigint AND td.runtime_kind='docker'
       AND td.owner_id=$5 AND td.lease_epoch=$6::bigint AND td.session_id=$7 AND td.agent_id=$8
       AND td.status IN ('admitted','accepted') AND td.terminal_at IS NULL AND td.producer_fenced_at IS NULL
       AND ($9::text IS NULL OR se.epoch::text=$9)
       AND ($10::text IS NULL OR EXISTS (
         SELECT 1 FROM agent_containers ac
          WHERE ac.id=td.agent_container_id AND ac.user_id=td.user_id
            AND ac.runtime_kind='docker' AND ac.state='active' AND ac.container_internal_id<>''
            AND encode(sha256(convert_to(ac.container_internal_id, 'UTF8')), 'hex')=$10
       ))`,
    [
      proof.dispatchId,
      proof.attemptNo,
      proof.uid,
      proof.containerId,
      proof.ownerId,
      proof.dispatchLeaseEpoch,
      proof.sessionId,
      proof.agentId,
      expectedSecurityEpoch ?? null,
      validatedAdmission?.containerGeneration ?? null,
    ],
  )
  const row = result.rows[0]
  if (
    result.rows.length !== 1 ||
    !row ||
    row.user_id !== proof.uid ||
    row.session_id !== proof.sessionId ||
    row.agent_id !== proof.agentId ||
    row.dispatch_id !== proof.dispatchId ||
    row.attempt_no !== proof.attemptNo ||
    row.owner_id !== proof.ownerId ||
    row.dispatch_lease_epoch !== proof.dispatchLeaseEpoch ||
    !['user', 'admin'].includes(row.role) ||
    !/^(0|[1-9][0-9]{0,18})$/.test(row.security_epoch)
  ) {
    throw new SystemHelpGrantError('INVALID_CONTEXT')
  }

  let effectiveRole: 'user' | 'admin' = row.role
  let effectiveAllowedKinds: readonly SystemHelpCommandKind[] | undefined

  if (validatedAdmission !== undefined) {
    const userEpoch = await assertExpectedAuthzEpoch(runner, 'user', row.user_id, validatedAdmission.userAuthzEpoch)
    if (!userEpoch.ok) throw new SystemHelpGrantError('INVALID_CONTEXT')

    const sessionEpoch = await assertExpectedAuthzEpoch(
      runner,
      'session',
      row.session_id,
      validatedAdmission.sessionAgentEpoch,
    )
    if (!sessionEpoch.ok) throw new SystemHelpGrantError('INVALID_CONTEXT')

    const revokedKeys = [
      `user:${row.user_id}`,
      `session:${row.session_id}`,
      `dispatch:${row.dispatch_id}`,
    ]

    if (validatedAdmission.orgScopeCap !== null) {
      const orgId = validatedAdmission.orgScopeCap.orgId
      const orgEpoch = await assertExpectedAuthzEpoch(runner, 'org', orgId, validatedAdmission.orgGlobalEpoch)
      if (!orgEpoch.ok) throw new SystemHelpGrantError('INVALID_CONTEXT')

      const membershipEpoch = await assertExpectedAuthzEpoch(
        runner,
        'org_membership',
        `${orgId}:${row.user_id}`,
        validatedAdmission.orgMembershipEpoch,
      )
      if (!membershipEpoch.ok) throw new SystemHelpGrantError('INVALID_CONTEXT')

      revokedKeys.push(`org:${orgId}`, `membership:${orgId}:${row.user_id}`)
    }

    if (await isAnyActionScopeRevoked(runner, revokedKeys)) {
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }

    const intersected = intersectAdmissionGrantCapabilities(
      {
        role: row.role,
        org: validatedAdmission.orgScopeCap
          ? {
              orgId: validatedAdmission.orgScopeCap.orgId,
              orgRole: validatedAdmission.orgScopeCap.orgRoleCap,
              canManageBilling: validatedAdmission.orgScopeCap.canManageBillingCap,
            }
          : null,
      },
      validatedAdmission,
    )
    effectiveRole = intersected.role
    if (proof.allowedKinds !== undefined) {
      const proofKinds = new Set<SystemHelpCommandKind>(proof.allowedKinds)
      effectiveAllowedKinds = intersected.allowedKinds.filter(kind => proofKinds.has(kind))
    } else {
      effectiveAllowedKinds = intersected.allowedKinds
    }
    if (effectiveAllowedKinds.length === 0) {
      throw new SystemHelpGrantError('INVALID_CONTEXT')
    }
  }

  return {
    actor: { userId: row.user_id, role: effectiveRole, sessionId: row.session_id, agentId: row.agent_id },
    scope: {
      uid: row.user_id,
      containerId: String(identity.containerId),
      sessionId: row.session_id,
      agentId: row.agent_id,
      dispatchId: row.dispatch_id,
      attemptNo: row.attempt_no,
      ownerId: row.owner_id,
      dispatchLeaseEpoch: row.dispatch_lease_epoch,
      securityEpoch: row.security_epoch,
      ...(validatedAdmission ? { admission: validatedAdmission } : {}),
      ...(effectiveAllowedKinds ? { allowedKinds: effectiveAllowedKinds } : {}),
    },
  }
}

