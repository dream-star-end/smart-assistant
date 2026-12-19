import type {
  RemoteDriverUsagePolicy,
  RemoteProbeSnapshot,
  RemoteReceiptV4,
} from '@openclaude/protocol'
import type { Pool } from 'pg'
import type {
  PlaceRemoteDriverLaneOptions,
  RemoteDriverPlacementResult,
  RemoteDriverRegistryEntry,
} from '../../../packages/commercial/src/account-pool/remotePool/index.js'
import type {
  EngineBillingEvent,
  EngineEvent,
} from '../../../packages/gateway/src/engine/engineEvents.js'
import type {
  DriverWorkerClient,
  LaneToolHost,
  RemoteEngineAdapter,
  RemotePoolFinanceTurn,
  RemotePoolRelay,
  RemotePoolSshHost,
} from '../../../packages/gateway/src/remotePool/index.js'
import type { DriverSandboxPrepared } from './fixtures.js'

export const PRICING_RATES = {
  inputPerMtok: 1_000_000n,
  outputPerMtok: 5_000_000n,
  cacheReadPerMtok: 100_000n,
  cacheWritePerMtok: 1_250_000n,
} as const

export type ConformanceMode = 'sandbox' | 'live-node'

export interface ConformanceHarnessOptions {
  mode?: ConformanceMode
  nodeConfigPath?: string
  registryPath?: string
  profileOverride?: string
}

export interface LiveNodeConfig {
  readonly sshHost: string
  readonly sshPort?: number
  readonly sshUser?: string
  readonly keyId: string
  readonly hostKeyFp: string
  readonly adminSshCmd: string
  readonly adminRunAsUserPrefix?: string
  readonly upstreamModel: string
  readonly canonicalModel: string
  readonly profileName?: string
  readonly probeContext: Record<string, unknown>
  readonly driverContext: Record<string, unknown>
  readonly loadBoxBridgeForDriver?: boolean
  readonly sshConnectCooldownMs?: number
  readonly sshProxyCommands?: readonly string[]
}

export interface ToolExecutionBarrier {
  readonly onArrive: () => void
  readonly waitRelease: Promise<void>
  readonly abortExecution?: () => boolean
}

export interface DispatchedWirePromptAudit {
  readonly instructionsSha256: string
  readonly instructionsBytes: number
  readonly toolCatalogSha256: string
  readonly toolCount: number
}

export interface OpenLaneOptions {
  readonly sessionKey?: string
  readonly sessionIndex?: number
  readonly memAvailableBytes?: number
  readonly nodeMemoryBudgetBytes?: number
  readonly maxSliceMemoryBytes?: number
  readonly extraDriverContext?: Record<string, unknown>
  readonly toolAuthorizeTimeoutMs?: number
  readonly toolExecutionBarrier?: ToolExecutionBarrier
  readonly disallowedTools?: readonly string[]
  readonly observationOptions?: {
    readonly testFaultBypassObservation?: boolean
    readonly testFaultAllowDuplicateClaim?: boolean
    readonly allowTestBypassInTmp?: boolean
    readonly authorizeTimeoutMs?: number
  }
  readonly containerObservationOptions?: {
    readonly testFaultBypassObservation?: boolean
    readonly testFaultAllowDuplicateClaim?: boolean
    readonly allowTestBypassInTmp?: boolean
  }
  readonly testFaultSandboxMode?: 'account_mutex' | 'shared_node_cap_5'
  readonly onAccountMutexBlocked?: (attempt: number) => void
  readonly useRealPlatformContext?: boolean
  readonly cwdOverride?: string
  readonly adapterConfig?: Record<string, unknown>
  readonly effortLevel?: string
  readonly faultTransformTerminalReceipt?: (
    receipt: RemoteReceiptV4,
  ) => Promise<RemoteReceiptV4> | RemoteReceiptV4
  readonly faultOnAfterTerminalSettled?: (
    innerTurn: RemotePoolFinanceTurn,
    settledReceipt: RemoteReceiptV4,
  ) => Promise<void>
  readonly callInterceptor?: (
    path: string,
    body: Readonly<Record<string, unknown>>,
    defaultCall: (
      p: string,
      b: Readonly<Record<string, unknown>>,
    ) => Promise<Record<string, unknown>>,
  ) => Promise<Record<string, unknown>>
  readonly customHostFactory?: (
    toolRoot: string,
    lifecycleId: string,
    containerCwd: string,
    containerHome: string,
  ) => LaneToolHost
  readonly failTurnInsertOnce?: { active: boolean }
  readonly autoRecordStopState?: boolean
  readonly dedicatedToolHost?: boolean
  readonly writeOnlyTools?: boolean
}

export interface SubmittedTurnHandle {
  readonly requestId: string
  readonly authorityTurnId: string
  readonly turnKey: string
  readonly authorityEnvelope: string
  readonly leaseEnvelope: string
  readonly events: EngineEvent[]
  readonly getFirstContentEventAt: () => number | null
  readonly run: ReturnType<RemoteEngineAdapter['submitTurn']>
}

export interface SessionLaneHandle {
  readonly isFaultSandbox: boolean
  readonly placed: RemoteDriverPlacementResult
  readonly sandboxPrep: DriverSandboxPrepared
  readonly containerCwd: string
  readonly containerHome: string
  readonly containerExecRoot: string
  readonly journalDir: string
  readonly socketPath: string
  readonly host: RemotePoolSshHost
  readonly relay: RemotePoolRelay
  readonly adapter: RemoteEngineAdapter
  readonly executedCalls: Array<{
    readonly name: string
    readonly args: Record<string, unknown>
    readonly toolUseId: string
  }>
  readonly settledReceipts: RemoteReceiptV4[]
  readonly billingEvents: EngineBillingEvent[]
  readonly stopNotifications: Array<Record<string, unknown>>
  readonly getStopEvidence: () => unknown
  readonly getDispatchedWirePromptAudit: () => DispatchedWirePromptAudit | null
  readonly getFenceDiag: () => string
  readonly submitTurn: (prompt: string, requestIdOverride?: string) => Promise<SubmittedTurnHandle>
  readonly closeLane: () => Promise<void>
}

export interface TaskFsClient {
  readonly warmup: () => Promise<void>
  readonly taskFileExists: (taskRoot: string, relPath?: string) => Promise<boolean>
  readonly readTaskFileUtf8: (taskRoot: string, relPath: string) => Promise<string>
  readonly readTaskFileBytes: (taskRoot: string, relPath: string) => Promise<Buffer>
  readonly writeTaskFileBytes: (
    taskRoot: string,
    relPath: string,
    data: Buffer,
    fileMode?: number,
  ) => Promise<void>
  readonly postTaskToolSockRoundtrip: (
    taskRoot: string,
    payloadBytes: Buffer,
  ) => Promise<{ status: number; body: string }>
  readonly verifyTaskWalReplay: (
    taskRoot: string,
    callId: string,
  ) => Promise<{ cachedReplayStatus: number; inflightDuplicateStatus: number }>
  readonly cleanupRemoteRoots: (roots: ReadonlySet<string>) => Promise<void>
  readonly closeAdminSsh: () => Promise<void>
}

export interface ConformanceHarness {
  readonly mode: ConformanceMode
  readonly targetHost: string
  readonly sshMode: 'local-sandbox' | 'real-ssh-guard'
  readonly driverId: string
  readonly registryPath?: string
  readonly reg: RemoteDriverRegistryEntry
  readonly pool: Pool
  readonly sandbox: string
  readonly resRoot: string
  readonly fakeSys: string
  readonly evidenceSpoolRoot: string
  readonly uid: string
  readonly nodeId: string
  readonly profileId: string
  readonly profileName: string
  readonly authEpoch: string
  readonly peerDriverId: string
  readonly peerProfileId: string
  readonly peerCanonicalModel: string
  readonly faultCanonicalModel: string
  readonly faultPeerCanonicalModel: string
  readonly canonicalModel: string
  readonly upstreamModel: string
  readonly expectedPolicySha256: string
  readonly probedSnapshot: RemoteProbeSnapshot
  readonly probeFingerprint: string
  readonly usagePolicy: RemoteDriverUsagePolicy
  readonly worker: DriverWorkerClient
  readonly barrierTimeoutMs: number
  readonly placeLaneOptions: (
    extra?: Partial<PlaceRemoteDriverLaneOptions>,
  ) => PlaceRemoteDriverLaneOptions
  readonly buildWritePrompt: (filePath: string, content: string, dupConcurrent?: boolean) => string
  readonly buildNativeDangerPrompt: (dangerPath: string) => string
  readonly taskFileExists: (taskRoot: string, relPath?: string) => Promise<boolean>
  readonly readTaskFileUtf8: (taskRoot: string, relPath: string) => Promise<string>
  readonly readTaskFileBytes: (taskRoot: string, relPath: string) => Promise<Buffer>
  readonly writeTaskFileBytes: (
    taskRoot: string,
    relPath: string,
    data: Buffer,
    mode?: number,
  ) => Promise<void>
  readonly postTaskToolSockRoundtrip: (
    taskRoot: string,
    payloadBytes: Buffer,
  ) => Promise<{ status: number; body: string }>
  readonly verifyTaskWalReplay: (
    taskRoot: string,
    callId: string,
  ) => Promise<{ cachedReplayStatus: number; inflightDuplicateStatus: number }>
  readonly openLane: (opts?: OpenLaneOptions) => Promise<SessionLaneHandle>
  readonly openFaultInjectionLane: (opts?: OpenLaneOptions) => Promise<SessionLaneHandle>
  readonly getUserCredits: () => Promise<bigint>
  readonly recoverSpool: () => Promise<{ proven: number; pending: number }>
  readonly recoverV4Only: () => Promise<{ proven: number; pending: number }>
  readonly close: () => Promise<void>
}

export interface RequirementEvidence {
  readonly requirementId: string
  readonly title: string
  readonly status: 'PASS' | 'FAIL' | 'UNVERIFIED'
  readonly greenEnvironment: 'live-remote-node' | 'local-sandbox'
  readonly redEnvironment: 'local-sandbox-fault-injection'
  readonly greenPassed: boolean
  readonly redControlCaught: boolean
  readonly skipped: false
  readonly durationMs: number
  readonly greenDetails: Record<string, unknown>
  readonly redDetails: Record<string, unknown>
}

export interface GroupResult {
  readonly group: number
  readonly name: string
  readonly status: 'PASS' | 'FAIL' | 'UNVERIFIED'
  readonly passed: boolean
  readonly skipped: false
  readonly durationMs: number
  readonly requirements: readonly RequirementEvidence[]
}
