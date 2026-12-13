/** Add independent help to the unchanged durable-dispatch envelope, only after capability attestation and trusted admission source check. */
import { DISPATCH_AUTHORITY_FIELD, SYSTEM_HELP_BOOTSTRAP_FIELD } from '@openclaude/protocol'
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
    if (input.admission !== undefined) {
      try {
        validatedAdmission = validateAdmissionSnapshot(input.admission)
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

