/**
 * OCV5-915 P3-2 — Container-Authoritative `GatewayToolBrokerRuntime` (`rt-misc` rank 2).
 *
 * Owns in-memory `ExecEnvLeaseManager`, ephemeral `ScopedCapabilityTokenAuthority`
 * (`randomBytes(32)` strictly in memory — NEVER in `process.env`, `requireCapabilityToken: true`),
 * turn-epoch-bound `octh1.*` / `octm1.*` tokens (with S2 `workspaceCwd` binding and S3 sliding
 * renewal), `ToolBrokerDiskSpillStore` + session-bound `SpillOwnershipStore`,
 * `BrokerBashJobManager` (S1 active/finished capacity separation), `ToolBrokerServer`,
 * bridge WS `ContainerLinkToolBrokerHost`, Antigravity/CCB/Cursor hook providers, and Gate 4 approval.
 */
import { registerAntigravityLocalToolCheck } from './engine/antigravityBrokerHook.js'
import { assistantInvokeDenial, assistantToolDenial } from './assistant/orchestratorGuard.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  computeSchemaFilteredArgsSha256, computeToolIdempotencyKey,
  type ExecEnvHostKind, type ExecutionPolicyEnvelope, type ExecutionPolicyMode, type ToolCallEnvelope,
} from '@openclaude/protocol'
import type { ToolBrokerWireFrame } from '@openclaude/protocol/exec-env'
import { paths, type ArtifactStore } from '@openclaude/storage'
import { loadActionPolicy, type AiReviewHook, type LoadedActionPolicy } from './actionPolicyEngine.js'
import { resolveGuardMode, type GuardMode } from './agentEfficiencyGuard.js'
import { isAllowedInReadOnlyTurn, isEffectiveSwarmReadOnlyTurn } from './remotePool/containerLaneBroker.js'
import {
  ExecEnvLeaseManager, ScopedCapabilityTokenAuthority,
  TOOL_BROKER_DEFAULT_DETACHED_FALLBACK_MS, TOOL_BROKER_DEFAULT_MAX_CONCURRENCY,
  TOOL_BROKER_DEFAULT_MAX_INLINE_PAYLOAD_BYTES, ToolBrokerPolicyError, ToolBrokerServer,
  type CapabilityTokenAuthority, type ExecEnvLeaseRecord, type RegisteredToolDefinition,
  type ToolBrokerResultEnvelope,
} from './execEnv/index.js'
import { ToolBrokerDiskSpillStore } from './execEnv/toolBrokerDiskSpill.js'
import {
  PendingHookEvaluationTracker, ToolBrokerApprovalCoordinator, ToolBrokerBridgeRegistry,
  checkHookSessionPolicyList, computeMcpEffectiveTimeout, denyHookResponse, evaluateHookShellAndPolicy,
  mapMcpResultHttpStatus, readAuthorizedSpillSlice,
  type GatewayToolBrokerRuntimeOptions as BaseGatewayToolBrokerRuntimeOptions, type HookEvaluateInput,
  type HookEvaluateResult, type McpExecuteInput, type McpExecuteResult, type SpillReadInput, type SpillReadResult,
  type ToolBrokerApprovalBridge, type ToolBrokerApprovalCardContext, type ToolBrokerPermissionResponseInput,
} from './toolBrokerApprovals.js'
import { BrokerBashJobManager } from './toolBrokerBashJobs.js'
import {
  ALLOWED_BROKER_TOOL_ENV_KEYS, ActiveTurnKeepaliveRegistry, CallScopedOwnerMap, DEFAULT_TURN_KEEPALIVE_INTERVAL_MS,
  TurnRuntimeEnvRegistry, buildDefaultBrokerToolEnv, buildScrubbedSessionToolEnv, registerDefaultBrokerLocalTools,
  parseCowSandboxHotpathMode,
  type BoundSystemHelpAttempt, type CowSandboxHotpathMode, type CowSandboxHotpathStats, type GatewayPortAuthority, type TurnCowSandboxBinding,
} from './toolBrokerLocalTools.js'
import {
  createGatewayToolBrokerOcpWiring, executeRuntimeInvokeRequest, recordRuntimeMcpSpillPreview,
  registerRuntimeAntigravityHookProvider, registerRuntimeEfficiencyHookProvider,
  registerRuntimeRemoteLaneBrokerProvider, type GatewayCowSandboxRunnerConfig, type GatewayToolBrokerOcpWiring,
} from './toolBrokerOcpWiring.js'
import {
  SessionLeaseStore, SpillOwnershipStore, TOOL_BROKER_APPROVAL_REQUEST_PREFIX,
  TOOL_BROKER_HOOK_TOKEN_PREFIX, TOOL_BROKER_MCP_TOKEN_PREFIX, TurnScopedTokenStore,
  isPlainRecord, parseToolBrokerApprovalDecision, scrubToolBrokerEnv, stricterPolicyMode,
  validateAndUnwrapToolWrapper,
  type TurnScopedBrokerTokenClaims, type TurnTokenRevokedEvent,
} from './toolBrokerSessionStore.js'

type NativeHookVeto = (tool: string, callId: string | undefined, args: Readonly<Record<string, unknown>>) => boolean
export interface GatewayToolBrokerRuntimeOptions extends BaseGatewayToolBrokerRuntimeOptions {
  readonly bindNativeAdmission?: (parent: string) => NativeHookVeto | undefined
  readonly turnKeepaliveIntervalMs?: number
  /**
   * OCV5-1153 rollback switch (`OC_TOOL_BROKER_SYNC_WAL=1`): force the legacy synchronous WAL /
   * DiskSpill path in the embedded ToolBrokerServer. Resolved by the composition root (this module
   * never reads `process.env`); omitted → async `node:fs/promises` path.
   */
  readonly syncWal?: boolean
  /** PR-1 B4: Authoritative live listening port + readiness + rebound generation resolver. */
  readonly resolveGatewayPortAuthority?: () => GatewayPortAuthority
  /** PR-1 B2: Authoritative per-session immutable System Help attempt resolver (captured once at issuance). */
  readonly resolveSystemHelpAttempt?: (sessionKey: string) => BoundSystemHelpAttempt | undefined
  /** OCP-05: Override root directory for content-addressed ArtifactStore spills. */
  readonly artifactDir?: string
  /** OCP-04: Expected audience for `occap1.*` capability tokens (default `exec-env/tool-broker`). */
  readonly ocpCapabilityAud?: string
  readonly cowSandboxMode?: CowSandboxHotpathMode
  readonly cowSandboxRunner?: GatewayCowSandboxRunnerConfig
}

export {
  ALLOWED_BROKER_TOOL_ENV_KEYS, DEFAULT_TURN_KEEPALIVE_INTERVAL_MS, TOOL_BROKER_APPROVAL_REQUEST_PREFIX,
  TOOL_BROKER_HOOK_TOKEN_PREFIX, TOOL_BROKER_MCP_TOKEN_PREFIX,
  buildScrubbedSessionToolEnv, parseToolBrokerApprovalDecision, scrubToolBrokerEnv,
}
export type {
  BoundSystemHelpAttempt, GatewayPortAuthority,
  HookEvaluateInput, HookEvaluateResult, McpExecuteInput, McpExecuteResult,
  SpillReadInput, SpillReadResult, ToolBrokerApprovalBridge, ToolBrokerApprovalCardContext,
  ToolBrokerPermissionResponseInput, TurnScopedBrokerTokenClaims,
}

const DEFAULT_SINGLE_USE_TTL_MS = 30_000

type VerifiedTurnContext =
  | { readonly ok: true; readonly claims: TurnScopedBrokerTokenClaims; readonly lease: ExecEnvLeaseRecord }
  | { readonly ok: false; readonly status: 401 | 403; readonly code: string; readonly message: string }
type HookHttpResponse = { readonly status: number; readonly body: HookEvaluateResult & { readonly ok: boolean } }
export interface IssueTurnTokenInput {
  readonly sessionKey: string
  readonly mode?: ExecutionPolicyMode
  readonly turnEpoch?: number
  readonly turnId?: string
  readonly ttlMs?: number
  readonly workspaceCwd?: string
  readonly systemHelpContextFile?: string
  readonly systemHelpAttempt?: BoundSystemHelpAttempt
  readonly gatewayPort?: number
  readonly gatewayPortMode?: 'hint' | 'authoritative'
}

export class GatewayToolBrokerRuntime {
  readonly execEnvId: string
  readonly hostKind: ExecEnvHostKind
  readonly walDir: string
  readonly credDir: string
  readonly leaseManager: ExecEnvLeaseManager
  readonly capabilityAuthority: ScopedCapabilityTokenAuthority
  readonly ocpCapabilityAuthority: CapabilityTokenAuthority
  readonly artifactStore: ArtifactStore
  readonly spillStore: ToolBrokerDiskSpillStore
  readonly bashJobs: BrokerBashJobManager
  readonly server: ToolBrokerServer

  private readonly ocpWiring: GatewayToolBrokerOcpWiring
  private readonly cowSandboxMode: CowSandboxHotpathMode
  private readonly cowSandboxStats = { attempted: 0, sandboxExecuted: 0, shadowVerified: 0, fallbackToHost: 0, errors: 0 }
  private readonly clock: () => number
  private readonly explicitLoadedActionPolicy?: LoadedActionPolicy
  private readonly actionPolicyPath?: string
  private readonly aiReviewHook?: AiReviewHook
  private readonly trustedStrongModels?: readonly string[]
  private readonly defaultMainModel?: string
  private readonly shellHookGuardMode: GuardMode
  private readonly baseToolEnv: Readonly<Record<string, string | undefined>>
  private readonly turnTokens: TurnScopedTokenStore
  private readonly sessionLeases: SessionLeaseStore
  private readonly spillOwners: SpillOwnershipStore
  private readonly approvals: ToolBrokerApprovalCoordinator
  private readonly bridgeRegistry: ToolBrokerBridgeRegistry
  private readonly pendingHooks = new PendingHookEvaluationTracker()
  private readonly bindNativeAdmission: GatewayToolBrokerRuntimeOptions['bindNativeAdmission']
  private readonly nativeGrants = new Map<string, NativeHookVeto>()
  private readonly turnKeepalives: ActiveTurnKeepaliveRegistry
  private readonly turnRuntimeEnv: TurnRuntimeEnvRegistry
  private readonly activeCallWorkspaceCwd = new CallScopedOwnerMap<string>()
  private unregisterAntigravityHook: (() => void) | null = null
  private unregisterEfficiencyHook: (() => void) | null = null
  private unregisterRemoteLaneBroker: (() => void) | null = null

  constructor(opts: GatewayToolBrokerRuntimeOptions = {}) {
    this.bindNativeAdmission = opts.bindNativeAdmission
    this.clock = opts.clock ?? (() => Date.now())
    this.execEnvId = opts.execEnvId ?? `env-local-${randomUUID().slice(0, 12)}`
    this.hostKind = opts.hostKind ?? 'local-docker'
    const homeDir = opts.homeDir ?? paths.home
    this.walDir = opts.walDir ?? join(homeDir, 'exec-env-broker-wal')
    this.credDir = opts.credDir ?? join(homeDir, 'tool-broker-runtime', 'turn-creds')
    this.explicitLoadedActionPolicy = opts.loadedActionPolicy
    this.actionPolicyPath = opts.actionPolicyPath
    this.aiReviewHook = opts.aiReviewHook
    this.trustedStrongModels = opts.trustedStrongModels
    this.defaultMainModel = opts.defaultMainModel
    this.shellHookGuardMode = opts.shellHookGuardMode ?? resolveGuardMode()
    const detachedFallbackAfterMs = Math.max(1, Math.floor(opts.detachedFallbackAfterMs ?? TOOL_BROKER_DEFAULT_DETACHED_FALLBACK_MS))
    this.baseToolEnv = opts.baseToolEnv ?? buildDefaultBrokerToolEnv(homeDir, {
      gatewayPort: opts.gatewayPort,
      baselineSkillsDir: opts.baselineSkillsDir,
    })
    this.turnKeepalives = new ActiveTurnKeepaliveRegistry(opts.turnKeepaliveIntervalMs)
    this.turnRuntimeEnv = new TurnRuntimeEnvRegistry({
      gatewayPort: opts.gatewayPort,
      resolveGatewayPort: opts.resolveGatewayPort,
      resolveGatewayPortAuthority: opts.resolveGatewayPortAuthority,
      resolveSystemHelpContextFile: opts.resolveSystemHelpContextFile,
      resolveSystemHelpAttempt: opts.resolveSystemHelpAttempt,
    })
    this.turnTokens = new TurnScopedTokenStore({
      secret: randomBytes(32),
      clock: this.clock,
      onTurnRevoked: (scope) => { this.handleTurnTokenRevoked(scope) },
    })
    this.leaseManager = new ExecEnvLeaseManager({ clock: this.clock })
    this.capabilityAuthority = new ScopedCapabilityTokenAuthority({
      secret: randomBytes(32),
      defaultTtlMs: DEFAULT_SINGLE_USE_TTL_MS,
      maxConsumedNonces: opts.maxConsumedNonces ?? 10_000,
      clock: this.clock,
    })
    this.cowSandboxMode = opts.cowSandboxMode ?? parseCowSandboxHotpathMode(this.baseToolEnv.OC_OCP_COW_SANDBOX_MODE) ?? 'off'
    this.ocpWiring = createGatewayToolBrokerOcpWiring({
      walDir: this.walDir, artifactDir: opts.artifactDir, ocpCapabilityAud: opts.ocpCapabilityAud, clock: this.clock,
      ...(opts.cowSandboxRunner ? { cowSandboxRunner: opts.cowSandboxRunner } : {}),
    })
    this.ocpCapabilityAuthority = this.ocpWiring.ocpCapabilityAuthority
    this.artifactStore = this.ocpWiring.artifactStore
    this.spillStore = new ToolBrokerDiskSpillStore(this.walDir)
    this.spillOwners = new SpillOwnershipStore(this.walDir, this.clock)
    this.bashJobs = new BrokerBashJobManager(this.clock, { survivableStdioDir: join(this.walDir, 'bash-job-logs'), envId: this.execEnvId })
    this.approvals = new ToolBrokerApprovalCoordinator({
      approvalBridge: opts.approvalBridge,
      detachedFallbackAfterMs,
      leaseManager: this.leaseManager,
      clock: this.clock,
      log: opts.log,
    })
    this.server = new ToolBrokerServer({
      channelKind: this.hostKind === 'local-docker' ? 'loopback_http' : 'ws_tunnel',
      leaseManager: this.leaseManager,
      requireFencingToken: true,
      capabilityAuthority: this.capabilityAuthority,
      ocpCapabilityAuthority: this.ocpCapabilityAuthority,
      ocpCapabilityAud: this.ocpWiring.ocpCapabilityAud,
      ocpArtifactSpill: this.ocpWiring.ocpArtifactSpill,
      requireCapabilityToken: true,
      authorizeBeforeExecute: (req) => this.authorizeMcpBeforeExecute(req),
      ...(this.explicitLoadedActionPolicy
        ? { loadedActionPolicy: this.explicitLoadedActionPolicy }
        : { actionPolicyLoader: () => this.loadAuthoritativeActionPolicy() }),
      aiReviewHook: this.aiReviewHook,
      trustedStrongModels: this.trustedStrongModels,
      defaultMainModel: this.defaultMainModel,
      shellHookGuardMode: this.shellHookGuardMode,
      detachedFallbackAfterMs,
      maxConcurrentToolCalls: opts.maxConcurrentToolCalls ?? TOOL_BROKER_DEFAULT_MAX_CONCURRENCY,
      maxInlinePayloadBytes: opts.maxInlinePayloadBytes ?? TOOL_BROKER_DEFAULT_MAX_INLINE_PAYLOAD_BYTES,
      walDir: this.walDir,
      clock: this.clock,
      ...(opts.syncWal !== undefined ? { syncWal: opts.syncWal } : {}),
      approvalHandler: (req, signal) => this.approvals.requestApproval(req, signal),
      onDetachedApprovalCard: (card) => this.approvals.handleDetachedApprovalCard(card),
    })
    this.sessionLeases = new SessionLeaseStore({
      leaseManager: this.leaseManager,
      execEnvId: this.execEnvId,
      hostKind: this.hostKind,
      clock: this.clock,
      onPolicyApplied: (leaseId, policy) => this.server.setPolicy(leaseId, policy),
      onLeaseReplaced: (oldLeaseId) => {
        const oldLease = this.leaseManager.getLease(oldLeaseId)
        if (oldLease) this.ocpWiring.revokeOcpCapabilityLease(oldLeaseId, oldLease.brainGen)
        this.server.markLeaseDisconnected(oldLeaseId, 'lease_expired_replaced')
        this.bashJobs.reapLease(oldLeaseId)
      },
    })
    this.bridgeRegistry = new ToolBrokerBridgeRegistry({ server: this.server, leaseManager: this.leaseManager, rebindAuthority: this.capabilityAuthority })
    if (opts.registerDefaultMcpTools !== false) {
      registerDefaultBrokerLocalTools({
        registerTool: (def) => this.registerTool(def), bashJobs: this.bashJobs,
        baseToolEnv: this.baseToolEnv, homeDir, hostBin: opts.hostBin,
        resolveWorkspaceCwd: (ctx) =>
          this.activeCallWorkspaceCwd.get(ctx.leaseId, ctx.callId) ?? this.sessionLeases.getWorkspaceCwd(ctx.sessionKey),
        resolveTurnEnv: (ctx) => this.turnRuntimeEnv.resolveForExecution(ctx),
        resolveGatewayPort: () => this.turnRuntimeEnv.resolveGatewayPort(),
        cowSandboxMode: () => this.cowSandboxMode,
        resolveCowSandboxRunner: (ctx) => this.resolveCowSandboxForTurn(ctx),
        recordCowSandboxStat: (k) => { this.cowSandboxStats[k] += 1 },
      })
    }
    if (opts.registerAntigravityHook === true) this.registerAsAntigravityHookProvider()
    if (opts.registerEfficiencyHook === true) this.registerAsEfficiencyHookProvider()
    if (opts.registerRemoteLaneBroker === true) this.registerAsRemoteLaneBrokerProvider()
  }

  loadAuthoritativeActionPolicy(): LoadedActionPolicy {
    // Keep disk-backed policies hot-reloadable; only loadActionPolicy caches by file identity.
    return this.explicitLoadedActionPolicy ?? loadActionPolicy({ policyPath: this.actionPolicyPath })
  }

  get activeTurnKeepaliveCount(): number { return this.turnKeepalives.activeCount }
  getCowSandboxHotpathStats(): CowSandboxHotpathStats { return { mode: this.cowSandboxMode, ...this.cowSandboxStats } }
  private resolveCowSandboxForTurn(ctx: { readonly sessionKey: string; readonly leaseId: string }): TurnCowSandboxBinding {
    const lease = this.leaseManager.getLease(ctx.leaseId) ?? this.ensureSessionLease(ctx.sessionKey, { leaseId: ctx.leaseId })
    return {
      runner: this.ocpWiring.cowSandboxRunner,
      issueCapabilityToken: (toolName, action) => {
        const issued = this.ocpWiring.issueOcpCapabilityToken({ sessionKey: ctx.sessionKey, toolName, ...(action ? { action } : {}), lease })
        return { token: issued.token, leaseEpoch: issued.leaseEpoch, leaseId: lease.leaseId, capabilityRef: issued.capabilityRef }
      },
      verifyShadowToken: (token, leaseEpoch, leaseId) => this.ocpWiring.ocpCapabilityAuthority.verify(token, {
        expectedAud: this.ocpWiring.ocpCapabilityAud, minLeaseEpoch: leaseEpoch, expectedSub: ctx.sessionKey, expectedProcessId: leaseId,
      }).ok,
    }
  }
  get activeTurnEnvBindingCount(): number { return this.turnRuntimeEnv.activeBindingCount }

  registerAsAntigravityHookProvider(): () => void {
    this.unregisterAntigravityHook?.()
    const unregister = registerRuntimeAntigravityHookProvider({
      turnTokens: this.turnTokens,
      turnRuntimeEnv: this.turnRuntimeEnv,
      turnKeepalives: this.turnKeepalives,
      credDir: this.credDir,
      issueTurnHookToken: (input) => this.issueTurnHookToken(input),
      issueTurnMcpToken: (input) => this.issueTurnMcpToken(input),
      renewActiveTurnToken: (tokenId) => this.renewActiveTurnToken(tokenId),
    })
    const unregisterCheck = registerAntigravityLocalToolCheck((sessionKey) => {
      const policy = this.sessionLeases.getBaselinePolicy(sessionKey)
      const mode = this.effectiveSessionMode(sessionKey, 'normal')
      const action = this.loadAuthoritativeActionPolicy()
      const localToolsAllowed = mode === 'normal' && !policy.allowedTools.length && !policy.deniedTools?.length &&
        policy.allowNetworkEgress && policy.allowWorkspaceWrite && policy.allowSubprocessSpawn &&
        policy.maxToolCallsPerTurn === undefined && !this.explicitLoadedActionPolicy && action.source === 'default'
      const policyFingerprint = createHash('sha256').update(JSON.stringify([
        mode, policy, action.source, action.source === 'file' || this.explicitLoadedActionPolicy ? action.policy : null,
      ])).digest('hex')
      return { localToolsAllowed, policyFingerprint }
    })
    this.unregisterAntigravityHook = () => { unregisterCheck(); unregister() }
    return () => { this.unregisterAntigravityHook?.(); this.unregisterAntigravityHook = null }
  }

  registerAsEfficiencyHookProvider(): () => void {
    this.unregisterEfficiencyHook?.()
    this.unregisterEfficiencyHook = registerRuntimeEfficiencyHookProvider({
      credDir: this.credDir,
      turnRuntimeEnv: this.turnRuntimeEnv,
      turnKeepalives: this.turnKeepalives,
      issueTurnHookToken: (input) => this.issueTurnHookToken(input),
      renewActiveTurnToken: (tokenId) => this.renewActiveTurnToken(tokenId),
    })
    return () => { this.unregisterEfficiencyHook?.(); this.unregisterEfficiencyHook = null }
  }

  registerAsRemoteLaneBrokerProvider(): () => void {
    this.unregisterRemoteLaneBroker?.()
    this.unregisterRemoteLaneBroker = registerRuntimeRemoteLaneBrokerProvider({
      ensureSessionLease: (sessionKey, opts) => this.ensureSessionLease(sessionKey, opts),
      issueSingleUseCapabilityToken: (input) => this.issueSingleUseCapabilityToken(input),
    })
    return () => { this.unregisterRemoteLaneBroker?.(); this.unregisterRemoteLaneBroker = null }
  }

  registerTool(def: RegisteredToolDefinition): void {
    this.server.registerTool(def)
  }

  ensureSessionLease(
    sessionKey: string,
    opts?: {
      readonly leaseId?: string
      readonly tenantId?: string
      readonly policy?: ExecutionPolicyEnvelope
      readonly mode?: ExecutionPolicyMode
      readonly ttlMs?: number
      readonly workspaceCwd?: string
    },
  ): ExecEnvLeaseRecord {
    const lease = this.sessionLeases.ensureSessionLease(sessionKey, opts)
    if (!opts?.policy && opts?.mode) this.sessionLeases.tightenBaselineMode(sessionKey, opts.mode)
    return lease
  }

  setSessionWorkspaceCwd(sessionKey: string, workspaceCwd: string): string | undefined { return this.sessionLeases.setWorkspaceCwd(sessionKey, workspaceCwd) }
  getSessionWorkspaceCwd(sessionKey: string): string | undefined { return this.sessionLeases.getWorkspaceCwd(sessionKey) }
  getSessionLease(sessionKey: string): ExecEnvLeaseRecord | null { return this.sessionLeases.getSessionLease(sessionKey) }
  setSessionPolicy(sessionKey: string, policy: ExecutionPolicyEnvelope): ExecutionPolicyEnvelope { return this.sessionLeases.setBaselinePolicy(sessionKey, policy) }
  tightenSessionMode(sessionKey: string, mode: ExecutionPolicyMode): ExecutionPolicyEnvelope { return this.sessionLeases.tightenBaselineMode(sessionKey, mode) }

  async rebindSessionBrain(
    sessionKey: string,
    nextBrainGen: number,
    nextFencingToken = `ft_${randomBytes(16).toString('hex')}`,
  ): Promise<ExecEnvLeaseRecord> {
    const lease = this.ensureSessionLease(sessionKey)
    this.leaseManager.quiesceBrain(lease.leaseId)
    await this.leaseManager.exportAttachmentDigest(lease.leaseId)
    const rebound = (await this.leaseManager.rebindBrain(lease.leaseId, nextBrainGen, nextFencingToken)).lease
    this.sessionLeases.noteReboundBrainGen(sessionKey, rebound.brainGen)
    this.bashJobs.reapSession(sessionKey)
    return rebound
  }

  issueSingleUseCapabilityToken(input: {
    readonly sessionKey: string
    readonly callId: string
    readonly toolName: string
    readonly ttlMs?: number
  }): { readonly token: string; readonly lease: ExecEnvLeaseRecord } {
    const lease = this.ensureSessionLease(input.sessionKey)
    const issued = this.capabilityAuthority.issueToken({
      callId: input.callId,
      toolName: input.toolName,
      sessionKey: input.sessionKey,
      leaseId: lease.leaseId,
      brainGen: lease.brainGen,
      ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
    })
    return { token: issued.token, lease }
  }

  issueOcpCapabilityToken(input: {
    readonly sessionKey: string
    readonly toolName: string
    readonly ttlSec?: number
    readonly capabilityVersion?: string
    readonly aud?: string
  }): { readonly token: string; readonly lease: ExecEnvLeaseRecord; readonly leaseEpoch: string; readonly capabilityRef: string } {
    const lease = this.ensureSessionLease(input.sessionKey)
    const minted = this.ocpWiring.issueOcpCapabilityToken({
      sessionKey: input.sessionKey, toolName: input.toolName, lease,
      ttlSec: input.ttlSec, capabilityVersion: input.capabilityVersion, aud: input.aud,
    })
    return { ...minted, lease }
  }

  revokeOcpCapabilityLease(sessionKeyOrLeaseId: string, maxEpoch?: number | string): boolean {
    const lease = this.sessionLeases.getSessionLease(sessionKeyOrLeaseId) ?? this.leaseManager.getLease(sessionKeyOrLeaseId)
    if (!lease) return false
    this.ocpWiring.revokeOcpCapabilityLease(lease.leaseId, maxEpoch ?? lease.brainGen)
    return true
  }

  async readArtifact(artifactRef: string): Promise<Buffer> { return await this.ocpWiring.readArtifact(artifactRef) }
  async readArtifactText(artifactRef: string): Promise<string> { return await this.ocpWiring.readArtifactText(artifactRef) }

  issueTurnHookToken(input: IssueTurnTokenInput) {
    return this.issueTurnScopedToken('hook', input)
  }

  issueTurnMcpToken(input: IssueTurnTokenInput) {
    return this.issueTurnScopedToken('mcp', input)
  }

  private effectiveSessionMode(sessionKey: string, mode: ExecutionPolicyMode): ExecutionPolicyMode {
    const base = stricterPolicyMode(this.sessionLeases.getBaselinePolicy(sessionKey).mode, mode)
    return isEffectiveSwarmReadOnlyTurn(false, sessionKey) ? stricterPolicyMode(base, 'read_only') : base
  }

  private issueTurnScopedToken(kind: 'hook' | 'mcp', input: IssueTurnTokenInput) {
    const lease = this.ensureSessionLease(input.sessionKey, { workspaceCwd: input.workspaceCwd })
    const resolvedCwd = input.workspaceCwd ?? this.sessionLeases.getWorkspaceCwd(input.sessionKey)
    const effectiveMode = this.effectiveSessionMode(input.sessionKey, input.mode ?? 'normal')
    const issued = this.turnTokens.issue({
      kind, sessionKey: input.sessionKey, lease, mode: effectiveMode,
      turnEpoch: input.turnEpoch, turnId: input.turnId, ttlMs: input.ttlMs, workspaceCwd: resolvedCwd,
    })
    try {
      this.turnRuntimeEnv.bindIssuedToken(issued.claims.tokenId, input.sessionKey, issued.claims.turnId, {
        systemHelpContextFile: input.systemHelpContextFile,
        systemHelpAttempt: input.systemHelpAttempt,
        gatewayPort: input.gatewayPort,
        gatewayPortMode: input.gatewayPortMode,
      })
      if (kind === 'hook') {
        const grant = this.bindNativeAdmission?.(input.sessionKey)
        if (grant) this.nativeGrants.set(issued.claims.tokenId, grant)
      }
    } catch (err) { issued.revoke(); throw err }
    return { ...issued, lease }
  }

  verifyTurnScopedToken(token: string, expectedKind: 'hook' | 'mcp'): TurnScopedBrokerTokenClaims { return this.turnTokens.verify(token, expectedKind, this.leaseManager) }
  renewActiveTurnToken(tokenId: string): number | null { return this.turnRuntimeEnv.verifyBoundRuntimeActive(tokenId).ok ? this.turnTokens.renewActiveTurn(tokenId, this.leaseManager) : null }
  handleGatewayPortRebound(nextPort: number | undefined, generation?: number): void { this.turnRuntimeEnv.handleGatewayPortRebound(nextPort, generation) }
  revokeTurnToken(tokenId: string): void { this.turnTokens.revokeToken(tokenId) }
  revokeTurnScope(sessionKey: string, turnId: string): number { return this.turnTokens.revokeTurn(sessionKey, turnId) }

  async handleInvokeRequest(input: {
    readonly capabilityToken?: string
    readonly leaseId?: string
    readonly fencingToken?: string
    readonly brainGen?: number
    readonly sessionKey?: string
    readonly call: ToolCallEnvelope
    readonly mainModel?: string
  }): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
    return await executeRuntimeInvokeRequest({
      leaseManager: this.leaseManager, server: this.server, spillOwners: this.spillOwners, input,
    })
  }

  private verifyTurnContext(token: string, expectedKind: 'hook' | 'mcp'): VerifiedTurnContext {
    let claims: TurnScopedBrokerTokenClaims
    try {
      claims = this.verifyTurnScopedToken(token, expectedKind)
    } catch (err) {
      return {
        ok: false,
        status: 401,
        code: err instanceof ToolBrokerPolicyError ? err.code : 'TOOL_BROKER_TURN_TOKEN_INVALID',
        message: err instanceof Error ? err.message : String(err),
      }
    }
    const lease = this.leaseManager.getLease(claims.leaseId)
    if (!lease || lease.state !== 'active' || this.clock() > lease.expiresAtMs) {
      return { ok: false, status: 403, code: 'EXEC_LEASE_EXPIRED', message: 'Lease inactive or expired' }
    }
    return { ok: true, claims, lease }
  }

  private authorizeHookRequest(
    hookToken: string,
    rawToolName: string,
    rawArgs: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ):
    | { readonly ok: false; readonly response: HookHttpResponse }
    | { readonly ok: true; readonly claims: TurnScopedBrokerTokenClaims; readonly lease: ExecEnvLeaseRecord; readonly effectiveName: string; readonly effectiveArgs: Readonly<Record<string, unknown>> } {
    const auth = this.verifyTurnContext(hookToken, 'hook')
    if (!auth.ok) {
      return { ok: false, response: { status: auth.status, body: { ok: false, decision: 'deny', code: auth.code, reason: auth.message } } }
    }
    const boundActive = this.turnRuntimeEnv.verifyBoundRuntimeActive(auth.claims.tokenId)
    if (!boundActive.ok) {
      return { ok: false, response: denyHookResponse(boundActive.errorCode, boundActive.errorMessage) }
    }
    if (signal?.aborted) {
      return { ok: false, response: denyHookResponse('HOOK_EVALUATION_CANCELLED', String(signal.reason || 'session_stopped')) }
    }
    const sessionPolicy = this.sessionLeases.getBaselinePolicy(auth.claims.sessionKey)
    const effectiveMode = this.effectiveSessionMode(auth.claims.sessionKey, auth.claims.mode)
    const validated = validateAndUnwrapToolWrapper(
      rawToolName,
      rawArgs,
      effectiveMode,
      (name, args) => isAllowedInReadOnlyTurn(name, args, { sessionKey: auth.claims.sessionKey }),
    )
    if (!validated.ok) return { ok: false, response: denyHookResponse(validated.code, validated.reason) }
    const denial = assistantToolDenial(auth.claims.sessionKey, rawToolName, validated.effectiveName)
    if (denial) return { ok: false, response: denyHookResponse(denial.code, denial.reason) }
    const listDenied = checkHookSessionPolicyList(sessionPolicy, rawToolName, validated.effectiveName)
    if (listDenied) return { ok: false, response: listDenied }
    return { ok: true, claims: auth.claims, lease: auth.lease, effectiveName: validated.effectiveName, effectiveArgs: validated.effectiveArgs }
  }

  async handleHookEvaluate(hookToken: string, input: HookEvaluateInput): Promise<HookHttpResponse> {
    const rawArgs = isPlainRecord(input.arguments) ? input.arguments : {}
    const initial = this.authorizeHookRequest(hookToken, input.toolName, rawArgs)
    if (!initial.ok) return initial.response
    const pending = this.pendingHooks.begin(initial.claims.sessionKey, initial.claims.turnId, initial.claims.tokenId)
    try {
      const evalRes = await evaluateHookShellAndPolicy({
        sessionKey: initial.claims.sessionKey, effectiveName: initial.effectiveName, effectiveArgs: initial.effectiveArgs,
        input, shellHookGuardMode: this.shellHookGuardMode, defaultMainModel: this.defaultMainModel,
        loadActionPolicy: () => this.loadAuthoritativeActionPolicy(), trustedStrongModels: this.trustedStrongModels, aiReviewHook: this.aiReviewHook,
      })
      if (evalRes.denied) return evalRes.denied
      const postPolicy = this.authorizeHookRequest(hookToken, input.toolName, rawArgs, pending.signal)
      if (!postPolicy.ok) return postPolicy.response

      let approvalStatus: HookEvaluateResult['approvalStatus'] = 'not_required'
      if (evalRes.policyEval.tier === 'human_approval') {
        const denied = await this.approvals.resolveHookHumanApproval({
          lease: postPolicy.lease, sessionKey: postPolicy.claims.sessionKey, turnId: postPolicy.claims.turnId,
          grantId: postPolicy.claims.tokenId, signal: pending.signal, callId: input.callId ?? `hook_${randomUUID().slice(0, 12)}`,
          effectiveName: postPolicy.effectiveName, effectiveArgs: postPolicy.effectiveArgs, command: evalRes.command, policyEval: evalRes.policyEval,
        })
        if (denied) return denied
        approvalStatus = 'approved'
      }

      const finalAuth = this.authorizeHookRequest(hookToken, input.toolName, rawArgs, pending.signal)
      if (!finalAuth.ok) return finalAuth.response
      const grant = this.nativeGrants.get(finalAuth.claims.tokenId)
      const tool = finalAuth.effectiveName
      if (this.bindNativeAdmission && /^(?:Agent|Task|invoke_subagent)$/i.test(tool) &&
          (finalAuth.claims.mode !== 'normal' || !grant?.(tool, input.callId, finalAuth.effectiveArgs))) {
        return denyHookResponse('NATIVE_LAUNCH_DENIED', '当前回合无原生分工授权、额度不足或预留无法确认。请勿重复发起。')
      }
      const mintedToken = input.mintCapabilityToken
        ? this.capabilityAuthority.issueToken({
            callId: input.callId ?? `hook_${randomUUID().slice(0, 12)}`, toolName: finalAuth.effectiveName,
            sessionKey: finalAuth.claims.sessionKey, leaseId: finalAuth.lease.leaseId, brainGen: finalAuth.lease.brainGen,
          }).token
        : undefined
      return {
        status: 200,
        body: {
          ok: true, decision: 'allow', approvalStatus, evaluation: evalRes.policyEval,
          ...(evalRes.effMessage ? { message: evalRes.effMessage } : {}),
          ...(mintedToken ? { capabilityToken: mintedToken } : {}),
        },
      }
    } finally {
      pending.finish()
    }
  }

  private checkMcpModeAccess(
    sessionKey: string, tokenMode: ExecutionPolicyMode, toolName: string, args: Readonly<Record<string, unknown>>,
  ): { readonly status: number; readonly body: { readonly ok: false; readonly errorCode: string; readonly errorMessage: string } } | null {
    const denial = assistantInvokeDenial(sessionKey, toolName)
    if (denial) return denial
    const effectiveMode = this.effectiveSessionMode(sessionKey, tokenMode)
    if (effectiveMode === 'hermetic_no_tools') return { status: 403, body: { ok: false, errorCode: 'EXEC_POLICY_HERMETIC_NO_TOOLS', errorMessage: `Tool "${toolName}" blocked in hermetic_no_tools mode` } }
    if (effectiveMode === 'read_only' && !isAllowedInReadOnlyTurn(toolName, args, { sessionKey })) {
      return { status: 403, body: { ok: false, errorCode: 'EXEC_POLICY_READ_ONLY_DENIED', errorMessage: `Tool "${toolName}" is forbidden in read_only mode` } }
    }
    return null
  }

  private async recordMcpSpillPreview(
    result: ToolBrokerResultEnvelope,
    sessionKey: string,
    leaseId: string,
  ): Promise<string | undefined> {
    return await recordRuntimeMcpSpillPreview({
      result, sessionKey, leaseId, spillOwners: this.spillOwners, server: this.server,
    })
  }

  async handleMcpExecute(
    mcpToken: string,
    input: McpExecuteInput,
  ): Promise<{
    readonly status: number
    readonly body: McpExecuteResult | { readonly ok: false; readonly errorCode: string; readonly errorMessage: string }
  }> {
    const auth = this.verifyTurnContext(mcpToken, 'mcp')
    if (!auth.ok) {
      return { status: auth.status, body: { ok: false, errorCode: auth.code, errorMessage: auth.message } }
    }
    const { claims, lease } = auth
    const boundActive = this.turnRuntimeEnv.verifyBoundRuntimeActive(claims.tokenId)
    if (!boundActive.ok) {
      return { status: 403, body: { ok: false, errorCode: boundActive.errorCode, errorMessage: boundActive.errorMessage } }
    }
    const args = isPlainRecord(input.arguments) ? input.arguments : {}
    const modeDenied = this.checkMcpModeAccess(claims.sessionKey, claims.mode, input.toolName, args)
    if (modeDenied) return modeDenied
    // B02: Bind WAL identity to cryptographically verified claims.turnId (never untrusted body.turnId).
    const turnId = claims.turnId
    const callId = input.callId?.trim() || `mcp_call_${randomUUID().slice(0, 12)}`
    const idempotencyKey = computeToolIdempotencyKey(lease.leaseId, turnId, callId)
    const catalogEntry = this.server.listCatalog().find((e) => e.canonicalName === input.toolName)
    const argsSha256 = computeSchemaFilteredArgsSha256(args, catalogEntry?.inputSchema ?? null)
    const cap = this.capabilityAuthority.issueToken({ callId, toolName: input.toolName, sessionKey: claims.sessionKey, leaseId: lease.leaseId, brainGen: lease.brainGen })
    const effectiveTimeoutMs = computeMcpEffectiveTimeout(input.toolName, args, input.timeoutMs)
    const turnWorkspaceCwd = claims.workspaceCwd ?? this.sessionLeases.getWorkspaceCwd(claims.sessionKey)

    let result: ToolBrokerResultEnvelope
    try {
      result = await this.server.invoke(
        {
          schemaVersion: 1,
          leaseId: lease.leaseId,
          turnId,
          callId,
          idempotencyKey,
          canonicalName: input.toolName,
          arguments: args,
          argsSha256,
          attestation: {
            kind: 'gateway_signed_grant',
            argsSha256,
            observedAt: new Date(this.clock()).toISOString(),
            grantId: claims.tokenId,
          },
          ...(effectiveTimeoutMs !== undefined ? { timeoutMs: effectiveTimeoutMs } : {}),
          fencingToken: lease.fencingToken,
          brainGen: lease.brainGen,
          sessionKey: claims.sessionKey,
          capabilityToken: cap.token,
          ...(input.mainModel ? { mainModel: input.mainModel } : {}),
        },
        {
          onInFlightReserved: () => {
            const releaseCallCwd = turnWorkspaceCwd
              ? this.activeCallWorkspaceCwd.acquire(lease.leaseId, callId, turnWorkspaceCwd)
              : () => {}
            let releaseCallEnv: () => void
            try {
              releaseCallEnv = this.turnRuntimeEnv.bindActiveCallForToken(lease.leaseId, callId, claims.tokenId)
            } catch (err) {
              releaseCallCwd()
              throw err
            }
            return () => {
              releaseCallCwd()
              releaseCallEnv()
            }
          },
        },
      )
    } catch (err) {
      if (err instanceof ToolBrokerPolicyError) {
        return { status: 403, body: { ok: false, errorCode: err.code, errorMessage: err.message } }
      }
      throw err
    }

    const preview = await this.recordMcpSpillPreview(result, claims.sessionKey, lease.leaseId)
    return {
      status: mapMcpResultHttpStatus(result),
      body: { ok: result.status === 'ok', result, ...(preview !== undefined ? { preview } : {}) },
    }
  }

  private handleTurnTokenRevoked(scope: TurnTokenRevokedEvent): void {
    if (scope.tokenId) this.nativeGrants.delete(scope.tokenId)
    this.turnRuntimeEnv.handleTurnRevoked(scope)
    if (scope.turnFullyRevoked) this.turnKeepalives.stop(scope.sessionKey, scope.turnId)
    const grantScope = scope.turnFullyRevoked ? undefined : scope.tokenId
    const reason = 'TOOL_BROKER_TURN_TOKEN_REVOKED'
    if (scope.turnFullyRevoked || scope.kind === 'hook') {
      this.pendingHooks.cancelTurn(scope.sessionKey, scope.turnId, reason, grantScope)
    }
    this.approvals.cancelTurnWaiters(scope.sessionKey, scope.turnId, reason, grantScope)
    if (scope.turnFullyRevoked || scope.kind === 'mcp') {
      this.server.cancelTurn(scope.sessionKey, scope.turnId, reason, grantScope)
      if (scope.turnFullyRevoked || scope.kindFullyRevoked) {
        this.bashJobs.reapTurn(scope.sessionKey, scope.turnId)
      }
    }
  }

  private authorizeMcpBeforeExecute(input: {
    readonly call: ToolCallEnvelope
    readonly sessionKey: string
    readonly leaseId: string
    readonly turnId: string
    readonly grantId?: string
  }): { readonly ok: true } | { readonly ok: false; readonly errorCode: string; readonly errorMessage: string } {
    const grantId = input.grantId
    if (!grantId || (!grantId.startsWith('mcp_') && !grantId.startsWith('hook_'))) return { ok: true }
    const active = this.turnTokens.verifyGrantActive(
      grantId,
      { sessionKey: input.sessionKey, turnId: input.turnId, leaseId: input.leaseId },
      this.leaseManager,
    )
    if (!active.ok) return { ok: false, errorCode: active.code, errorMessage: active.message }
    const boundActive = this.turnRuntimeEnv.verifyBoundRuntimeActive(grantId)
    if (!boundActive.ok) return boundActive
    const modeDenied = this.checkMcpModeAccess(
      input.sessionKey,
      active.mode,
      input.call.canonicalName,
      input.call.arguments,
    )
    if (modeDenied) return { ok: false, errorCode: modeDenied.body.errorCode, errorMessage: modeDenied.body.errorMessage }
    return { ok: true }
  }

  async handleSpillRead(authToken: string, input: SpillReadInput): Promise<{ readonly status: number; readonly body: SpillReadResult }> {
    let claims: TurnScopedBrokerTokenClaims
    try {
      claims = this.verifyTurnScopedToken(authToken, authToken.startsWith(`${TOOL_BROKER_HOOK_TOKEN_PREFIX}.`) ? 'hook' : 'mcp')
    } catch (err) {
      return { status: 401, body: { ok: false, errorCode: err instanceof ToolBrokerPolicyError ? err.code : 'TOOL_BROKER_TURN_TOKEN_INVALID', errorMessage: err instanceof Error ? err.message : String(err) } }
    }
    return await readAuthorizedSpillSlice({ sessionKey: claims.sessionKey, input, spillOwners: this.spillOwners, server: this.server })
  }

  attachBridgeSocket(socketKey: object, sendRaw: (frame: string) => void): void { this.bridgeRegistry.attach(socketKey, sendRaw) }
  handleBridgeWireFrame(socketKey: object, frame: ToolBrokerWireFrame, sendRaw: (raw: string) => void): void { this.bridgeRegistry.handleWireFrame(socketKey, frame, sendRaw) }
  detachBridgeSocket(socketKey: object, reason = 'bridge_ws_disconnected'): void { this.bridgeRegistry.detach(socketKey, reason) }
  handlePermissionResponse(input: ToolBrokerPermissionResponseInput): boolean { return this.approvals.handlePermissionResponse(input) }
  isToolBrokerApprovalRequestId(requestId: string): boolean { return requestId.startsWith(TOOL_BROKER_APPROVAL_REQUEST_PREFIX) }

  captureActiveTurnIds(sessionKey: string): string[] {
    const turnIds = new Set<string>([
      ...this.turnTokens.listActiveTurnIds(sessionKey),
      ...this.pendingHooks.listActiveTurnIds(sessionKey),
      ...this.approvals.listActiveTurnIds(sessionKey),
      ...this.bashJobs.listActiveEphemeralTurnIds(sessionKey),
      ...this.server.listActiveTurnIds(sessionKey),
    ])
    return [...turnIds]
  }

  cancelTurnCalls(sessionKey: string, turnIds: Iterable<string>, reason = 'user_stop'): number {
    let count = 0
    for (const turnId of turnIds) {
      if (!turnId) continue
      count += this.turnTokens.revokeTurn(sessionKey, turnId)
      this.pendingHooks.cancelTurn(sessionKey, turnId, reason)
      this.approvals.cancelTurnWaiters(sessionKey, turnId, reason)
      this.server.cancelTurn(sessionKey, turnId, reason)
      this.bashJobs.reapTurn(sessionKey, turnId)
    }
    return count
  }

  cancelActiveTurnCalls(sessionKey: string, reason = 'user_stop'): string[] {
    const turnIds = this.captureActiveTurnIds(sessionKey)
    if (turnIds.length > 0) this.cancelTurnCalls(sessionKey, turnIds, reason)
    return turnIds
  }

  cancelSessionCalls(sessionKey: string, reason = 'session_stopped'): void {
    this.pendingHooks.cancelSession(sessionKey, reason)
    const lease = this.sessionLeases.getSessionLease(sessionKey)
    if (lease) {
      this.server.markLeaseDisconnected(lease.leaseId, reason)
      if (reason === 'session_destroyed' || reason === 'broker_runtime_disposed') {
        this.ocpWiring.revokeOcpCapabilityLease(lease.leaseId, lease.brainGen)
      }
    }
    this.turnTokens.revokeSession(sessionKey)
    this.turnRuntimeEnv.revokeSession(sessionKey)
    this.bashJobs.reapSession(sessionKey, {
      includeSurvivors: reason === 'session_destroyed' || reason === 'broker_runtime_disposed',
    })
    this.approvals.cancelSessionWaiters(sessionKey, reason)
  }

  dispose(): void {
    this.turnKeepalives.disposeAll(); this.turnRuntimeEnv.disposeAll(); this.activeCallWorkspaceCwd.clear()
    this.unregisterAntigravityHook?.(); this.unregisterAntigravityHook = null
    this.nativeGrants.clear(); this.unregisterEfficiencyHook?.(); this.unregisterEfficiencyHook = null
    this.unregisterRemoteLaneBroker?.(); this.unregisterRemoteLaneBroker = null
    this.bridgeRegistry.disposeAll('broker_runtime_disposed')
    for (const sessionKey of this.sessionLeases.listSessionKeys()) this.cancelSessionCalls(sessionKey, 'broker_runtime_disposed')
    this.bashJobs.disposeAll()
    // Drain in-flight async WAL/Spill writes so a graceful exit never leaves a half-written
    // attempt/result (OCV5-1153). Fire-and-forget: dispose() stays synchronous for callers.
    void this.server.shutdown().catch(() => undefined)
  }
}
