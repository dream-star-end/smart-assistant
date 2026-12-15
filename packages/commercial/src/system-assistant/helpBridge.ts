/** Add independent help to the unchanged durable-dispatch envelope, only after capability attestation and trusted admission source check. */
import { DISPATCH_AUTHORITY_FIELD, SYSTEM_HELP_BOOTSTRAP_FIELD } from '@openclaude/protocol'
import { ensureAuthzEpochRow } from '../auth/revocationEpochs.js'
import type { QueryRunner } from '../db/queries.js'
import { readInteractiveProposalActor } from './helpActor.js'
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

function helpIdentity(record: AdmittedHelpDispatch, uid: string, containerId: string): SystemHelpIdentityScope {
  return {
    uid,
    containerId,
    sessionId: record.sessionId,
    agentId: record.agentId,
    dispatchId: record.dispatchId,
    attemptNo: record.attemptNo,
    ownerId: record.leaseOwnerId,
    dispatchLeaseEpoch: String(record.leaseEpoch),
  }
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
  const scope = helpIdentity(record, userId, String(containerId))
  const read = () => readInteractiveProposalActor(runner, scope)
  const first = await read()
  if (!first) return
  let row = first
  // Pre-epoch accounts/sessions: initialize only on a new trusted admission.
  // Never restore a tombstone or synthesize a value on refresh / grant use.
  if (first.user_epoch === null || first.session_epoch === null) {
    if (first.user_epoch === null) await ensureAuthzEpochRow(runner, 'user', userId)
    if (first.session_epoch === null) await ensureAuthzEpochRow(runner, 'session', record.sessionId)
    const current = await read()
    if (!current || current.generation !== first.generation || current.role !== first.role ||
        current.user_epoch !== (first.user_epoch ?? '1') ||
        current.session_epoch !== (first.session_epoch ?? '1')) return
    row = current
  }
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
          ...helpIdentity(record, uid.toString(), containerId.toString()),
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

