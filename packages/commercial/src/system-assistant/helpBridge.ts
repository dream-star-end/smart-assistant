/** Add independent help to the unchanged durable-dispatch envelope, only after capability attestation and trusted admission source check. */
import { DISPATCH_AUTHORITY_FIELD, SYSTEM_HELP_BOOTSTRAP_FIELD } from '@openclaude/protocol'
import { ensureAuthzEpochRow } from '../auth/revocationEpochs.js'
import type { QueryRunner } from '../db/queries.js'
import { mintDispatchEnvelope } from '../dispatch/dispatchSigner.js'
import {
  allowedKindsForSource,
  validateAdmissionSnapshot,
  type SystemHelpAdmissionSnapshot,
  type SystemHelpAdmissionSource,
  type SystemHelpExecMode,
  type SystemHelpIdentityScope,
} from './helpGrant.js'

type MintInput = Parameters<typeof mintDispatchEnvelope>[1]

interface AdmittedHelpDispatch {
  sessionId: string
  clientMessageId: string
  dispatchId: string
  attemptNo: number
  requestHash: string
  billingRequestId: string
  agentId: string
  leaseOwnerId: string
  leaseEpoch: number
}

// Only the fresh interactive WS admission path populates this sidecar. Never
// deserialize it from chat content, cron claims, recovery or a forwarded frame.
const interactiveCaps = new WeakMap<AdmittedHelpDispatch, SystemHelpAdmissionSnapshot>()

export async function bindInteractiveProposalAdmission(
  runner: QueryRunner,
  record: AdmittedHelpDispatch,
  uid: bigint,
  containerId: number,
): Promise<void> {
  const userId = uid.toString()
  const read = () => runner.query<{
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
    [record.dispatchId, record.attemptNo, userId, containerId, record.leaseOwnerId, record.leaseEpoch,
      record.sessionId, record.agentId],
  )
  let { rows } = await read()
  const first = rows[0]
  if (!first || rows.length !== 1) return
  // Pre-epoch accounts/sessions: initialize only on a new trusted admission.
  // Never restore a tombstone or synthesize a value on refresh / grant use.
  if (first.user_epoch === null || first.session_epoch === null) {
    if (first.user_epoch === null) await ensureAuthzEpochRow(runner, 'user', userId)
    if (first.session_epoch === null) await ensureAuthzEpochRow(runner, 'session', record.sessionId)
    rows = (await read()).rows
  }
  const row = rows[0]
  if (!row || rows.length !== 1 || row.generation !== first.generation || row.role !== first.role ||
      (first.user_epoch !== null && first.user_epoch !== row.user_epoch) ||
      (first.session_epoch !== null && first.session_epoch !== row.session_epoch)) return
  interactiveCaps.set(record, validateAdmissionSnapshot({
    source: 'interactive_main',
    execMode: 'interactive',
    allowedKinds: ['catalog', 'read', 'prepare', 'result', 'lookup-by-key'],
    actorRoleCap: row.role,
    orgScopeCap: null,
    userAuthzEpoch: row.user_epoch,
    orgMembershipEpoch: null,
    orgGlobalEpoch: null,
    sessionAgentEpoch: row.session_epoch,
    containerGeneration: row.generation,
  }))
}

function defaultExecModeForSource(source: SystemHelpAdmissionSource): SystemHelpExecMode | null {
  switch (source) {
    case 'interactive_main':
      return 'interactive'
    case 'swarm_readonly':
      return 'swarm_readonly'
    case 'subagent':
      return 'subagent'
    case 'delegate':
      return 'delegate'
    default:
      return null
  }
}

export function systemHelpDispatchFields(input: {
  record: AdmittedHelpDispatch | undefined
  signer: Parameters<typeof mintDispatchEnvelope>[0] | undefined
  uid: MintInput['uid']
  containerId: MintInput['containerId'] | undefined
  connectionChallenge: string | null
  supported: boolean
  admission?: SystemHelpAdmissionSnapshot
  source?: SystemHelpAdmissionSource
  execMode?: SystemHelpExecMode
  issueBootstrap?: (scope: SystemHelpIdentityScope) => { token: string; expiresAt: number }
  onUnavailable(): void
}): Record<string, unknown> {
  const { record, signer, uid, containerId, connectionChallenge } = input
  if (!record || !signer || containerId === undefined || connectionChallenge === null) return {}
  const fields: Record<string, unknown> = {
    [DISPATCH_AUTHORITY_FIELD]: mintDispatchEnvelope(signer, {
      uid,
      containerId,
      connectionChallenge,
      sessionId: record.sessionId,
      clientMessageId: record.clientMessageId,
      dispatchId: record.dispatchId,
      attemptNo: record.attemptNo,
      payloadHash: record.requestHash,
      billingRequestId: record.billingRequestId,
    }),
  }
  if (input.supported && input.issueBootstrap) {
    let canIssue = false
    let validatedAdmission: SystemHelpAdmissionSnapshot | undefined
    const admission = input.admission ?? interactiveCaps.get(record)
    if (admission !== undefined) {
      try {
        validatedAdmission = validateAdmissionSnapshot(admission)
        const sourceMatches = input.source === undefined || input.source === validatedAdmission.source
        const execModeMatches = input.execMode === undefined || input.execMode === validatedAdmission.execMode
        canIssue =
          sourceMatches &&
          execModeMatches &&
          allowedKindsForSource(validatedAdmission.source, validatedAdmission.execMode).length > 0
      } catch {
        canIssue = false
      }
    } else if (input.source !== undefined) {
      const resolvedExecMode = input.execMode ?? defaultExecModeForSource(input.source)
      canIssue =
        resolvedExecMode !== null &&
        allowedKindsForSource(input.source, resolvedExecMode).length > 0
    }
    if (canIssue) {
      try {
        const scope: SystemHelpIdentityScope = {
          uid: uid.toString(),
          containerId: containerId.toString(),
          sessionId: record.sessionId,
          agentId: record.agentId,
          dispatchId: record.dispatchId,
          attemptNo: record.attemptNo,
          ownerId: record.leaseOwnerId,
          dispatchLeaseEpoch: String(record.leaseEpoch),
          ...(validatedAdmission ? { admission: validatedAdmission } : {}),
        }
        fields[SYSTEM_HELP_BOOTSTRAP_FIELD] = input.issueBootstrap(scope).token
      } catch {
        try {
          input.onUnavailable()
        } catch {
          /* advisory only */
        }
      }
    }
  }
  return fields
}

