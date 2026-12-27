import { freezeGrokExecutionDescriptor } from '@openclaude/protocol'
import type { TurnExecutionDescriptor } from '../modelAuthority.js'

/** Only signed engine identities apply here. A model alias, fallback provider
 * or UI routing hint cannot grant the corresponding runtime capability. */
export function admitsNativeSwarm(authority?: Pick<TurnExecutionDescriptor, 'engine'>): boolean {
  return authority?.engine === 'antigravity'
}

/** Preserve the signed billing and execution generation together. Called at
 * submit preparation, not during precheck or a short-circuited image edit. */
export function freezeInboundGrokDescriptor(authority?: TurnExecutionDescriptor) {
  if (authority?.engine !== 'grok') return undefined
  const { canonicalModel, executionRevision, authorityTurnId } = authority
  const billingRequestId = authority.billingRequestId ?? ''
  return freezeGrokExecutionDescriptor(
    {
      canonicalModel,
      upstreamModelId: (authority.capabilityProfile.grok as { upstreamModelId: string }).upstreamModelId,
      billingRequestId,
      executionRevision,
      authorityTurnId,
    },
    { canonicalModel, billingRequestId },
  )
}

/** Native Codex approvals do not implement the registered CCB identity modes.
 * Unknown engines must not inherit enforcement via model/provider aliases. */
export function acceptsIdentityPermission(engineId: string, mode: unknown): boolean {
  return mode === undefined || mode === 'bypassPermissions' || engineId === 'ccb'
}
