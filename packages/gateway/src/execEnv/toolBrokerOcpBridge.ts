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
import {
  CAPABILITY_TOKEN_PREFIX,
  type CapabilityTokenAuthority,
  type CapabilityTokenFailureCode,
} from './capabilityToken.js'

export const DEFAULT_OCP_CAPABILITY_AUD = 'exec-env/tool-broker'
const CAPABILITY_REF_VERSION_RE = /@[0-9]+(?:\.[0-9]+){0,2}$/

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

export function isOcpCapabilityToken(token: string | undefined): token is string {
  return typeof token === 'string' && token.startsWith(`${CAPABILITY_TOKEN_PREFIX}.`)
}

export function formatOcpCapabilityRef(toolName: string, version = '1.0.0'): string {
  return CAPABILITY_REF_VERSION_RE.test(toolName) ? toolName : `${toolName}@${version}`
}

export function extractToolNameFromCapabilityRef(capabilityRef: string): string {
  const at = capabilityRef.lastIndexOf('@')
  return at > 0 ? capabilityRef.slice(0, at) : capabilityRef
}

export function mapOcpCapabilityFailureCode(code: CapabilityTokenFailureCode): string {
  switch (code) {
    case 'EXPIRED':
    case 'EXPIRED_INACTIVE':
      return 'CAPABILITY_TOKEN_EXPIRED'
    case 'INVALID_SIGNATURE':
      return 'CAPABILITY_TOKEN_SIGNATURE_INVALID'
    case 'REVOKED':
      return 'CAPABILITY_TOKEN_REVOKED'
    case 'EPOCH_FENCED':
      return 'CAPABILITY_TOKEN_EPOCH_FENCED'
    case 'AUDIENCE_MISMATCH':
      return 'CAPABILITY_TOKEN_AUDIENCE_MISMATCH'
    case 'POLICY_DENIED':
      return 'CAPABILITY_TOKEN_POLICY_DENIED'
    case 'MALFORMED_TOKEN':
    case 'INVALID_CLAIM':
      return 'CAPABILITY_TOKEN_MALFORMED'
  }
}

export interface ToolBrokerOcpCapabilityVerifyInput {
  readonly authority: CapabilityTokenAuthority
  readonly token: string
  readonly toolName: string
  readonly leaseId: string
  readonly sessionKey?: string
  readonly brainGen?: number
  readonly expectedAud?: string
  readonly nowMs?: number
}

export type ToolBrokerOcpCapabilityVerifyResult =
  | { readonly ok: true; readonly claim: CapabilityTokenClaim }
  | { readonly ok: false; readonly errorCode: string; readonly errorMessage: string }

/**
 * Fail-closed OCP-04 `occap1.*` verification helper for `ToolBrokerServer` Gate 1.
 * Enforces HMAC signature, revocation, `lease_epoch >= brainGen` fencing,
 * `process_id` (`leaseId`), `sub` (`sessionKey`), `aud`, `exp`, and `toolName` binding.
 */
export function verifyOcpCapabilityForBrokerCall(
  input: ToolBrokerOcpCapabilityVerifyInput,
): ToolBrokerOcpCapabilityVerifyResult {
  if (!isOcpCapabilityToken(input.token)) {
    return {
      ok: false,
      errorCode: 'CAPABILITY_TOKEN_MALFORMED',
      errorMessage: `Expected ${CAPABILITY_TOKEN_PREFIX}.* capability token`,
    }
  }
  let minLeaseEpoch: string | undefined
  if (input.brainGen !== undefined) {
    if (!Number.isSafeInteger(input.brainGen) || input.brainGen < 1) {
      return {
        ok: false,
        errorCode: 'CAPABILITY_TOKEN_EPOCH_FENCED',
        errorMessage: 'Invalid active brainGen for OCP lease_epoch fence',
      }
    }
    minLeaseEpoch = String(input.brainGen)
  }
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000)
  const verified = input.authority.verify(input.token, {
    expectedAud: input.expectedAud ?? DEFAULT_OCP_CAPABILITY_AUD,
    ...(input.leaseId ? { expectedProcessId: input.leaseId } : {}),
    ...(input.sessionKey ? { expectedSub: input.sessionKey } : {}),
    ...(minLeaseEpoch !== undefined ? { minLeaseEpoch } : {}),
    nowSec,
  })
  if (!verified.ok) {
    return {
      ok: false,
      errorCode: mapOcpCapabilityFailureCode(verified.code),
      errorMessage: verified.reason,
    }
  }
  const boundTool = extractToolNameFromCapabilityRef(verified.claim.capability_ref)
  if (boundTool !== input.toolName) {
    return {
      ok: false,
      errorCode: 'CAPABILITY_TOKEN_TOOL_MISMATCH',
      errorMessage: `OCP capability token bound to "${verified.claim.capability_ref}", not "${input.toolName}"`,
    }
  }
  return { ok: true, claim: verified.claim }
}

export interface ToolBrokerOcpArtifactSpillInput {
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly maxInlineBytes: number
  readonly blobId: string
  readonly sha256: string
  readonly call: {
    readonly leaseId: string
    readonly turnId: string
    readonly callId: string
    readonly canonicalName: string
  }
}

export interface ToolBrokerOcpArtifactSpillResult {
  readonly artifactRef: ArtifactDigest
  readonly preview?: string
  readonly receipt?: ToolBrokerOcpBoundedReceipt
}

export type ToolBrokerOcpArtifactSpillHook = (
  input: ToolBrokerOcpArtifactSpillInput,
) => Promise<ToolBrokerOcpArtifactSpillResult>
