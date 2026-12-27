/**
 * Shared TypeScript contracts for `remote-driver-v4` master relay, SSH/local host transport,
 * container lane, and `RemoteEngineAdapter`.
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type {
  RemoteControlReply,
  RemotePoolBinding,
  RemoteDriverUsagePolicy,
  RemotePendingToolRequest,
  RemotePresentationItem,
  RemoteProbeSnapshot,
  RemoteReceiptV4,
  RemoteSecurityEvent,
} from '@openclaude/protocol'
import type { Cc5FinanceTerminalOutcome } from '../cc5Finance.js'
import type { RemoteNodeAdmissionReason, RemoteResourceCode } from '../remoteNodeMemory.js'

// Existing gateway imports and protocol consumers must see one implementation.
export { assertRemotePoolBinding, remotePoolBackendOf, type RemotePoolBinding } from '@openclaude/protocol'

export function remotePoolNeed(condition: unknown, code = 'REMOTE_POOL_CONTRACT_INVALID'): asserts condition {
  if (!condition) {
    throw new Error(code)
  }
}

export interface RemotePoolNodeManifest {
  readonly version: 4
  readonly root: string
  readonly driverId: string
  readonly engineId: string
  readonly operationId: string
  readonly runId: string
  readonly generation: string
  readonly profileId: string
  readonly authEpoch: string
  readonly model: string
  readonly driverDigest: string
  readonly coreDigest: string
  readonly nativeSessionId?: string | null
  readonly maxConcurrentLanes?: number
  readonly maxSliceMemoryBytes?: number
  readonly slotGroupId?: string
}

export interface RemotePoolLaneSpec {
  readonly controllerPath: string
  readonly controllerSha256: string
  readonly manifest: RemotePoolNodeManifest
  readonly driverContext: Record<string, unknown>
  readonly verifiedProbe: RemoteProbeSnapshot
  readonly registryPath?: string
}

export interface RemotePoolPreflight {
  readonly memoryOk: boolean
  readonly code?: RemoteResourceCode
  readonly activeSessions: number
}

export interface RemotePoolProbeOutput {
  readonly snapshot: RemoteProbeSnapshot
  readonly driverDigest: string
  readonly coreDigest: string
  readonly probeFingerprint: string
}

export interface RemotePoolHostPort {
  preflight(): Promise<RemotePoolPreflight>
  provision(tools: unknown, defaultsContext?: Readonly<Record<string, unknown>>): Promise<void>
  recycleApp?(): Promise<{ appStopped: true; noHostEffect?: boolean }>
  reprovisionApp?(tools: unknown, defaultsContext?: Readonly<Record<string, unknown>>): Promise<void>
  open(role: 'launch' | 'tool-socket'): ChildProcessWithoutNullStreams
  stop(): Promise<{ remoteStopped: true; noHostEffect?: boolean }>
  probe?(context: Record<string, unknown>, probeRoot?: string): Promise<RemotePoolProbeOutput>
}

export interface RemotePoolFinanceTurn {
  readonly requestId: string
  beforeHostStart(): Promise<void>
  beforeDispatch(input: {
    readonly sequence: number
    readonly inputSha256: string
    readonly serviceTier?: 'standard' | 'fast' | 'ultrafast'
  }): Promise<void>
  bindNativeThread(
    nativeSessionId: string,
    newlyCreated: boolean,
  ): Promise<Readonly<Record<string, number>> | null>
  abandonUndispatched(cause?: {
    failureCode: 'INTERNAL_ERROR'
    diagnostic: string
  }): Promise<Cc5FinanceTerminalOutcome>
  terminal(receipt: RemoteReceiptV4): Promise<Cc5FinanceTerminalOutcome>
  stop(input: {
    nodeAdmissionRejected?: boolean
    nodeAdmissionReason?: RemoteNodeAdmissionReason
    readonly hostStartAttempted: boolean
    readonly userSubmitted: boolean
    readonly remoteStopped: boolean
  }): Promise<void>
}

export interface RemotePoolFinancePort {
  admit(input: {
    binding: Readonly<RemotePoolBinding>
    authorityEnvelope: string
    leaseEnvelope: string
    turnKey: string
    sessionKey: string
    usagePolicy: RemoteDriverUsagePolicy
  }): Promise<RemotePoolFinanceTurn>
}

export type RemoteRelayedFrame =
  | { readonly kind: 'security'; readonly event: RemoteSecurityEvent }
  | { readonly kind: 'presentation'; readonly item: RemotePresentationItem }
  | { readonly kind: 'control_reply'; readonly reply: RemoteControlReply }
  | { readonly kind: 'tool_request'; readonly request: RemotePendingToolRequest }
  | { readonly kind: 'tool_cancel'; readonly callId: string; readonly reason?: string }
  | {
      readonly kind: 'turn_settled'
      readonly receipt: RemoteReceiptV4
      readonly outcome: Cc5FinanceTerminalOutcome
    }
  | { readonly kind: 'relay_error'; readonly code: string }
