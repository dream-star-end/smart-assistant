/** Node-only content addressing and request verification; schemas are universal. */
import { createHash } from 'node:crypto'
import { type JsonValue, canonicalizePayload } from '../modelAuthority.js'
import {
  type AgentRemoteBinding,
  type AgentRemoteRequest,
  RequestSchema,
  requireRemote,
  validateRemote,
} from '../agentRemote.js'

export {
  AGENT_REMOTE_VERSION,
  AGENT_REMOTE_CAPABILITIES,
  CapabilitySchema,
  type AgentRemoteCapability,
  WorkerSchema,
  type AgentRemoteWorker,
  EnvironmentSchema,
  type AgentRemoteEnvironment,
  BindingSchema,
  type AgentRemoteBinding,
  LeaseSchema,
  type AgentRemoteLeaseToken,
  CommandSchema,
  type AgentRemoteCommand,
  RequestSchema,
  type AgentRemoteRequest,
  JobRefSchema,
  type AgentRemoteJobRef,
  ResultSchema,
  type AgentRemoteResult,
  ReceiptSchema,
  type AgentRemoteReceipt,
  EventBodySchema,
  EventSchema,
  type AgentRemoteEvent,
  type AgentRemoteOperationState,
  AgentRemoteError,
  requireRemote,
  validateRemote,
  requiredRemoteCapabilities,
  remoteTerminal,
} from '../agentRemote.js'

export function remoteCanonical(value: unknown): string {
  return canonicalizePayload(value as JsonValue)
}
/** Epoch/owner are transport claims, excluded so a retry cannot create new work. */
export function agentRemoteContentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}
export function agentRemotePayloadHash(
  request: Omit<AgentRemoteRequest, 'payloadHash' | 'lease'>,
): string {
  return createHash('sha256')
    .update('agent-remote-operation-v1\n')
    .update(remoteCanonical(request))
    .digest('hex')
}
export function verifyRemoteRequest(value: unknown): asserts value is AgentRemoteRequest {
  validateRemote<AgentRemoteRequest>(RequestSchema, value)
  const { payloadHash, lease: _lease, ...semantic } = value
  requireRemote(payloadHash === agentRemotePayloadHash(semantic), 'payload-hash-mismatch')
}
/** Stable across epoch/owner; bindingRevision is checked via semantic hash instead. */
export function agentRemoteOperationKey(binding: AgentRemoteBinding, operationId: string): string {
  return remoteCanonical([
    binding.principalId,
    binding.sessionId,
    binding.environmentId,
    binding.environmentGeneration,
    operationId,
  ])
}
