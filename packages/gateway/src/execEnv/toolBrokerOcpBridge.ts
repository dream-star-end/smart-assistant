/**
 * OCP-04/05 ToolBroker execution bridge: enforces short-lived `occap1` capability token
 * authorization + `lease_epoch` fencing before tool execution, and spills oversized tool
 * output to `ArtifactStore` with a strict `BoundedTruncationReceipt` (zero silent truncation).
 */
import {
  type LimitDeclaration,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'
import type { CapabilityTokenClaim } from '@openclaude/protocol'
import { type ArtifactDigest, assertBoundedTruncationReceipt } from '@openclaude/protocol/ocp'
import type { ArtifactMeta, ArtifactStore } from '@openclaude/storage'
import type { CapabilityTokenAuthority, CapabilityTokenFailureCode } from './capabilityToken.js'

export const TOOL_BROKER_OCP_BRIDGE_LIMIT_IDS = {
  defaultMaxInlineBytes: 'tool_broker_ocp_bridge.output.default_max_inline_bytes',
} as const

export const TOOL_BROKER_OCP_BRIDGE_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: TOOL_BROKER_OCP_BRIDGE_LIMIT_IDS.defaultMaxInlineBytes,
    domain: 'gateway.tool_broker_ocp_bridge',
    tier: 'L2_budget',
    unit: 'bytes',
    rationale:
      'Bound inline tool output preview bytes while spilling full lossless payload into ArtifactStore',
    onHit: 'truncate_with_ref',
    owner: 'gateway-exec-env',
    tunable: true,
    value: 64 * 1024,
  }),
])

export function createToolBrokerOcpBridgeLimitRegistry(
  onLimitHit?: LimitHitHandler,
): LimitRegistry {
  return createLimitRegistry({
    initial: TOOL_BROKER_OCP_BRIDGE_LIMITS,
    ...(onLimitHit ? { onLimitHit } : {}),
  })
}

export type ToolBrokerOcpBoundedReceipt =
  | { readonly truncated: false; readonly shown: number; readonly total: number }
  | {
      readonly truncated: true
      readonly shown: number
      readonly total: number
      readonly artifactRef: ArtifactDigest
    }

export interface ToolBrokerOcpBoundedOutput {
  readonly text: string
  readonly receipt: ToolBrokerOcpBoundedReceipt
}

export type ToolBrokerOcpFormatOutputFn = (options: {
  text: string
  maxInlineBytes: number
  store: ArtifactStore
  meta?: ArtifactMeta
}) => Promise<ToolBrokerOcpBoundedOutput>

export interface ToolBrokerOcpBridgeOptions {
  readonly tokenAuthority: CapabilityTokenAuthority
  readonly artifactStore: ArtifactStore
  readonly maxInlineBytes?: number
  readonly limits?: LimitRegistry
  /** Optional bounded output formatter (compatible with `formatBoundedOutputWithArtifact`). */
  readonly formatOutput?: ToolBrokerOcpFormatOutputFn
}

export interface ToolBrokerOcpAuthorizeAndExecuteInput {
  readonly token: string
  readonly expectedAud: string
  readonly currentLeaseEpoch: string
  readonly expectedSub?: string
  readonly expectedProcessId?: string
  readonly expectedCapabilityRef?: string
  readonly nowSec?: number
  readonly maxInlineBytes?: number
  readonly artifactMeta?: ArtifactMeta
  readonly execute: (claim: CapabilityTokenClaim) => Promise<string> | string
}

export type ToolBrokerOcpExecutionResult =
  | {
      readonly ok: false
      readonly executed: false
      readonly code: CapabilityTokenFailureCode
      readonly reason: string
    }
  | {
      readonly ok: true
      readonly executed: true
      readonly claim: CapabilityTokenClaim
      readonly text: string
      readonly receipt: ToolBrokerOcpBoundedReceipt
    }

export interface ToolBrokerOcpBridge {
  authorizeAndExecute(
    input: ToolBrokerOcpAuthorizeAndExecuteInput,
  ): Promise<ToolBrokerOcpExecutionResult>
  readonly maxInlineBytes: number
  readonly limits: LimitRegistry
}

function assertValidByteBudget(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('maxInlineBytes must be a non-negative safe integer')
  }
  return value
}

function ensureBridgeLimits(registry?: LimitRegistry): LimitRegistry {
  const target = registry ?? createToolBrokerOcpBridgeLimitRegistry()
  for (const decl of TOOL_BROKER_OCP_BRIDGE_LIMITS) {
    if (!target.has(decl.id)) target.register(decl)
  }
  return target
}

async function defaultSpillBoundedOutput(options: {
  text: string
  maxInlineBytes: number
  store: ArtifactStore
  meta?: ArtifactMeta
}): Promise<ToolBrokerOcpBoundedOutput> {
  const budget = assertValidByteBudget(options.maxInlineBytes)
  const total = Buffer.byteLength(options.text, 'utf8')
  if (total <= budget) {
    const receipt: ToolBrokerOcpBoundedReceipt = { truncated: false, shown: total, total }
    assertBoundedTruncationReceipt(receipt)
    return { text: options.text, receipt }
  }

  const { digest } = await options.store.put(options.text, options.meta)
  const buf = Buffer.alloc(budget)
  const shown = buf.write(options.text, 'utf8')
  const receipt: ToolBrokerOcpBoundedReceipt = {
    truncated: true,
    shown,
    total,
    artifactRef: digest,
  }
  assertBoundedTruncationReceipt(receipt)
  return { text: buf.toString('utf8', 0, shown), receipt }
}

export function createToolBrokerOcpBridge(
  options: ToolBrokerOcpBridgeOptions,
): ToolBrokerOcpBridge {
  const limits = ensureBridgeLimits(options.limits)
  const defaultInlineBytes = assertValidByteBudget(
    options.maxInlineBytes ?? limits.resolve(TOOL_BROKER_OCP_BRIDGE_LIMIT_IDS.defaultMaxInlineBytes),
  )
  const formatOutput = options.formatOutput ?? defaultSpillBoundedOutput

  const authorizeAndExecute = async (
    input: ToolBrokerOcpAuthorizeAndExecuteInput,
  ): Promise<ToolBrokerOcpExecutionResult> => {
    const inlineBudget = assertValidByteBudget(input.maxInlineBytes ?? defaultInlineBytes)
    const verified = options.tokenAuthority.verify(input.token, {
      expectedAud: input.expectedAud,
      minLeaseEpoch: input.currentLeaseEpoch,
      ...(input.expectedSub !== undefined ? { expectedSub: input.expectedSub } : {}),
      ...(input.expectedProcessId !== undefined
        ? { expectedProcessId: input.expectedProcessId }
        : {}),
      ...(input.expectedCapabilityRef !== undefined
        ? { expectedCapabilityRef: input.expectedCapabilityRef }
        : {}),
      ...(input.nowSec !== undefined ? { nowSec: input.nowSec } : {}),
    })
    if (!verified.ok) {
      return { ok: false, executed: false, code: verified.code, reason: verified.reason }
    }

    const rawOutput = await input.execute(verified.claim)
    if (typeof rawOutput !== 'string') {
      throw new TypeError('Tool execution output must be a string')
    }
    const totalBytes = Buffer.byteLength(rawOutput, 'utf8')
    if (totalBytes > inlineBudget) {
      limits.enforce(TOOL_BROKER_OCP_BRIDGE_LIMIT_IDS.defaultMaxInlineBytes, totalBytes)
    }

    const bounded = await formatOutput({
      text: rawOutput,
      maxInlineBytes: inlineBudget,
      store: options.artifactStore,
      meta: {
        processId: verified.claim.process_id,
        leaseEpoch: verified.claim.lease_epoch,
        capabilityRef: verified.claim.capability_ref,
        aud: verified.claim.aud,
        ...(input.artifactMeta ?? {}),
      },
    })
    assertBoundedTruncationReceipt(bounded.receipt)

    return {
      ok: true,
      executed: true,
      claim: verified.claim,
      text: bounded.text,
      receipt: bounded.receipt,
    }
  }

  return {
    authorizeAndExecute,
    get maxInlineBytes() {
      return defaultInlineBytes
    },
    limits,
  }
}
