/**
 * P0 v2.1 §4.4 legacy write public security gate adapter.
 *
 * Wraps non-CapabilitySpec legacy write operations (the 20 legacy writes alongside the 3 native
 * `WriteCapabilitySpec` writes = all 23 writes) so every `prepare` and `execute` enters the
 * authoritative `evaluateSystemPolicy` gate:
 *   1. §4.1 prohibited agent effects fail closed (`FORBIDDEN`, 0 business/external side effects);
 *   2. Real-time ACL + 10-field `admissionSnapshot` narrowing + `writeControls` domain/op circuit breakers;
 *   3. Only explicitly allowlisted reversible self-service operations may use direct apply;
 *   4. Marks `wrappedByLegacyWriteGate: true` for mechanical inventory/test verification.
 */
import type { SystemActionRiskTier } from '@openclaude/protocol'
import {
  type PolicyDecision,
  type PolicyDeploymentFlavor,
  type PolicyEntrySurface,
  type PolicyOperationMeta,
  type PolicySubject,
  evaluateSystemPolicy,
  isProhibitedAgentOperation,
} from '../auth/policyEngine.js'
import {
  type SystemActionExecutionContext,
  type SystemActor,
  type SystemOperation,
  SystemOperationRejected,
} from './operations.js'
import {
  DEFAULT_SYSTEM_ACTION_WRITE_CONTROLS,
  type SystemActionWriteControls,
  isWriteBlockedByControls,
} from './writeControls.js'

export interface LegacyWriteGateOptions {
  readonly flavor?: PolicyDeploymentFlavor
  readonly serviceEnabled?: boolean | (() => boolean)
  readonly governanceServiceEnabled?: boolean | (() => boolean)
  readonly writeControls?: SystemActionWriteControls | (() => SystemActionWriteControls)
  readonly entrySurface?: PolicyEntrySurface
  readonly clientProtocolVersion?: 1 | 2
  readonly resolveSubject?: (
    actor: SystemActor,
    execution?: SystemActionExecutionContext,
  ) => Promise<PolicySubject> | PolicySubject
  readonly resolveOperationMeta?: (
    op: SystemOperation,
    args: unknown,
    effectiveTier: SystemActionRiskTier,
  ) => Partial<PolicyOperationMeta>
  readonly evaluatePolicy?: typeof evaluateSystemPolicy
}

export interface LegacyWriteGatedOperation extends SystemOperation {
  readonly wrappedByLegacyWriteGate: true
  readonly policyId: string
  readonly riskTier: SystemActionRiskTier
}

const DIRECT_LEGACY_WRITES = new Set([
  'notifications.mark-read',
  'sessions.archive.update',
  'sessions.project.move',
  'projects.create',
  'projects.update',
  'projects.restore',
  'admin.pools.flow-enable',
])

export function enforceMinimumLegacyRiskTier(
  tier: SystemActionRiskTier | undefined,
  operationId?: string,
): SystemActionRiskTier {
  if (tier === 'low' && operationId && DIRECT_LEGACY_WRITES.has(operationId)) return 'low'
  return tier === 'high' ? 'high' : 'medium'
}

/** Mechanical predicate: true when a write operation is wrapped by `wrapLegacyWriteOperation`. */
export function isLegacyWriteGatedOperation(op: SystemOperation): op is LegacyWriteGatedOperation {
  return op.effect === 'write' && op.wrappedByLegacyWriteGate === true
}

/** Mechanical predicate: true when a write operation was adapted from native `WriteCapabilitySpec`. */
export function isNativeWriteCapabilityOperation(op: SystemOperation): boolean {
  if (op.effect !== 'write' || isLegacyWriteGatedOperation(op)) return false
  if (op.capabilitySpecKind === 'write') return true
  return (
    typeof op.policyId === 'string' &&
    op.policyId.trim().length > 0 &&
    typeof op.prepareWithRisk === 'function'
  )
}

/** Mechanical predicate: true when a write operation is protected by either native `WriteCapabilitySpec` or Legacy Adapter. */
export function isProtectedWriteOperation(op: SystemOperation): boolean {
  return isNativeWriteCapabilityOperation(op) || isLegacyWriteGatedOperation(op)
}

export function throwIfPolicyDecisionDenied(decision: PolicyDecision): void {
  if (decision.allowed) return
  if (decision.code === 'UNAVAILABLE') {
    throw new SystemOperationRejected('UNAVAILABLE')
  }
  if (decision.code === 'CONFIRMATION_REQUIRED') {
    throw new SystemOperationRejected('CONFIRMATION_REQUIRED')
  }
  if (decision.code === 'CLIENT_UPGRADE_REQUIRED') {
    throw new SystemOperationRejected('CLIENT_UPGRADE_REQUIRED')
  }
  if (decision.reason === 'EPOCH_MISMATCH') {
    throw new SystemOperationRejected('EPOCH_MISMATCH')
  }
  if (decision.reason.includes('REVOKED')) {
    throw new SystemOperationRejected('AUTHORIZATION_REVOKED')
  }
  throw new SystemOperationRejected('FORBIDDEN')
}

function resolveMaybeFn<T>(value: T | (() => T) | undefined, fallback: T): T {
  if (value === undefined) return fallback
  return typeof value === 'function' ? (value as () => T)() : value
}

/**
 * Wrap a single legacy write `SystemOperation` with the P0 v2.1 public policy gate.
 * Idempotent if the operation is already wrapped.
 */
export function wrapLegacyWriteOperation(
  op: SystemOperation,
  opts?: LegacyWriteGateOptions,
): LegacyWriteGatedOperation {
  if (op.effect !== 'write') {
    throw new Error(`wrapLegacyWriteOperation requires a write operation, got: ${op.id}`)
  }
  if (isLegacyWriteGatedOperation(op)) {
    return op
  }

  const baseRiskTier = enforceMinimumLegacyRiskTier(op.riskTier, op.id)
  const floorTier = (tier: SystemActionRiskTier): SystemActionRiskTier =>
    baseRiskTier === 'high' ? 'high' : enforceMinimumLegacyRiskTier(tier, baseRiskTier === 'low' ? op.id : undefined)
  const evaluate = opts?.evaluatePolicy ?? evaluateSystemPolicy
  const policyId =
    typeof op.policyId === 'string' && op.policyId.trim().length > 0 ? op.policyId : op.id

  const evaluateEffectiveTier = (actor: SystemActor, args: unknown): SystemActionRiskTier => {
    const rawTier = op.resolveRiskTier ? op.resolveRiskTier(actor, args) : baseRiskTier
    return floorTier(rawTier)
  }

  const assertPolicy = async (
    actor: SystemActor,
    args: unknown,
    execution?: SystemActionExecutionContext,
  ): Promise<void> => {
    const effectiveTier = evaluateEffectiveTier(actor, args)
    const extraMeta = opts?.resolveOperationMeta?.(op, args, effectiveTier)

    // Hard §4.1 prohibited agent-effect boundary: always fail closed with 0 side effects.
    if (isProhibitedAgentOperation(op.id, extraMeta?.prohibitedCategory)) {
      throw new SystemOperationRejected('FORBIDDEN')
    }

    const writeControls = resolveMaybeFn(opts?.writeControls, DEFAULT_SYSTEM_ACTION_WRITE_CONTROLS)
    const writeBlocked = isWriteBlockedByControls(writeControls, op.id, op.topic).blocked
    const serviceEnabled = resolveMaybeFn(opts?.serviceEnabled, true)
    const governanceServiceEnabled =
      opts?.governanceServiceEnabled === undefined
        ? undefined
        : resolveMaybeFn(opts.governanceServiceEnabled, serviceEnabled)

    const subject: PolicySubject = opts?.resolveSubject
      ? await opts.resolveSubject(actor, execution)
      : {
          userId: actor.userId,
          role: actor.role,
          userStatus: 'active',
          ...(execution?.admissionSnapshot !== undefined
            ? { admission: execution.admissionSnapshot }
            : {}),
        }

    const operationMeta: PolicyOperationMeta = {
      id: op.id,
      effect: 'write',
      registered: true,
      roles: op.roles,
      riskTier: effectiveTier,
      ...(op.minProtocolVersion !== undefined ? { minProtocolVersion: op.minProtocolVersion } : {}),
      ...(op.id.startsWith('admin.') ? { domain: 'admin' } : {}),
      ...extraMeta,
    }

    const clientProtocolVersion =
      opts?.clientProtocolVersion ?? (op.minProtocolVersion === 2 ? 2 : undefined)

    const decision = evaluate({
      channel: 'normal',
      subject,
      environment: {
        flavor: opts?.flavor ?? 'dogfood',
        serviceEnabled,
        ...(governanceServiceEnabled !== undefined ? { governanceServiceEnabled } : {}),
        entrySurface: opts?.entrySurface ?? 'agent_system_help',
        writeCircuitBreakerOpen: writeBlocked,
      },
      operation: operationMeta,
      commandKind: 'prepare',
      ...(clientProtocolVersion !== undefined ? { clientProtocolVersion } : {}),
    })

    throwIfPolicyDecisionDenied(decision)
  }

  const wrapped: LegacyWriteGatedOperation = {
    ...op,
    policyId,
    riskTier: baseRiskTier,
    ...(op.maxRiskTier !== undefined
      ? { maxRiskTier: floorTier(op.maxRiskTier) }
      : {}),
    wrappedByLegacyWriteGate: true as const,
    resolveRiskTier: (actor, args) => evaluateEffectiveTier(actor, args),
    ...(op.resolveRiskTierAsync
      ? {
          resolveRiskTierAsync: async (actor, args) =>
            floorTier(await op.resolveRiskTierAsync!(actor, args)),
        }
      : {}),
    authorize: async (actor, args) => {
      await assertPolicy(actor, args)
      await op.authorize(actor, args)
    },
    prepare: async (actor, args) => {
      if (!op.prepare) throw new SystemOperationRejected('UNAVAILABLE')
      await assertPolicy(actor, args)
      const prepared = await op.prepare(actor, args)
      if (prepared.preview.riskTier !== undefined) {
        const flooredTier = prepared.preview.destructive
          ? 'high'
          : floorTier(prepared.preview.riskTier)
        return {
          ...prepared,
          preview: {
            ...prepared.preview,
            riskTier: flooredTier,
          },
        }
      }
      return prepared
    },
    authorizeExecution: async (actor, execution) => {
      if (!op.authorizeExecution) throw new SystemOperationRejected('CONFLICT')
      await assertPolicy(actor, execution.args, execution)
      await op.authorizeExecution(actor, execution)
    },
    execute: async (actor, execution) => {
      if (!op.execute) throw new SystemOperationRejected('CONFLICT')
      await assertPolicy(actor, execution.args, execution)
      return op.execute(actor, execution)
    },
  }

  return wrapped
}

/**
 * Batch adapter for an operation list:
 * - Read operations pass through unchanged;
 * - Native `WriteCapabilitySpec` operations pass through unchanged (already natively gated);
 * - All remaining legacy write operations are wrapped by `wrapLegacyWriteOperation`.
 */
export function wrapLegacyWriteOperations(
  ops: readonly SystemOperation[],
  opts?: LegacyWriteGateOptions,
): SystemOperation[] {
  return ops.map(op => {
    if (op.effect !== 'write') return op
    if (isNativeWriteCapabilityOperation(op)) return op
    return wrapLegacyWriteOperation(op, opts)
  })
}
