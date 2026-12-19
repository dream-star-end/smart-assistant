import { denyNativeAtDepth } from './engine/nativeAdmission.js'
import { sameRemoteExecutionBackend } from '@openclaude/protocol'
import { promptPrivacyFingerprint } from './promptPrivacyPolicy.js'
import { createCcbTranscriptRestoreSocket, type CcbTranscriptRestoreSocket } from './ccbTranscriptRestore.js'
import type { PromptPrivacyPolicy } from '@openclaude/protocol'
import { PassiveStageTiming } from './passiveStageTiming.js'
import { fastServiceTierRoute } from '@openclaude/protocol'
import { identityCompatEnvironment, isProjectSearchEnabled, paths as storagePaths } from '@openclaude/storage'
import { CCB_ADVISOR_HERMETIC_ENV } from './advisorMode.js'
import { boxAutoCompactWindowEnv } from './boxContextBudget.js'
import { systemHelpEnvironment } from './systemHelpEnvironment.js'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import type { OpenClaudeConfig } from '@openclaude/storage'
import { createLogger } from './logger.js'
import { ccbStdinUserContent } from './ccbNativeCompaction.js'
import { isV3ContainerRuntime } from './hostStaticProviders.js'
import type { GoalStateSnapshot, ServiceTier } from '@openclaude/protocol'
import { renderCcbGoalPrompt } from './goalPrompt.js'
import {
  killProcessGroup as killRunnerProcessGroup,
  shutdownTimeoutMs as runnerShutdownTimeoutMs,
} from './processGroupShutdown.js'
import { relocateCcbJsonlToCwd, relocateCcbJsonlToCwdManaged } from './engine/ccbTranscriptRelocate.js'
import { projectCcbMcpAvailability } from './ccbMcpAvailability.js'
import { buildPromptContext, type IntelligentUiApplied } from './promptSlots.js'
import { isRegisteredAssistantOrchestrator } from './engine/assistantOrchestratorHook.js'
import { PROMPT_FREEZE_TOUCH_MS, recordContextEvalEvent, touchFrozenPrompt } from './promptFreeze.js'
export { recordContextEvalEvent }
import { resolveMcpMemoryLaunch } from './mcpMemoryEntry.js'
import type { ExecutionTarget } from './remoteTarget.js'
import type { RepoSnapshot } from './sessionRepoWorkspace.js'
import { type SpawnOpts, type TerminalBackend, createBackend } from './terminalBackend.js'
import {
  type LearningContextPaths,
  buildHermeticNoToolsContext,
  buildRemoteToolLaneEnv,
  collectConfiguredMcpTools,
  finalizeExtraPromptArtifact,
  readSessionRepoSnapshot,
  refreshCcbBrokerHookSettings,
  resolveHarnessBinaryLaunch,
  setupCcbBrokerHookAndSettings,
  writeDelegateContextTokenFile,
  writeLearningMcpConfig,
} from './learningContextBuilder.js'
import {
  _officialCcProxyLane,
  BOX_NATIVE_CONTEXT_OWNER,
  MODEL_EXECUTION_DESCRIPTOR_ENV,
  type CcbExecutionDescriptor,
  shouldRecycleForVisionCapability,
  type TurnModelAuthority,
  type TurnUpstreamHeaders,
  _buildAnthropicCustomHeadersEnv,
  _buildCcbServiceTierEnv,
  _buildCcbSpawnTraceEnv,
  _buildCcbUsageAttributionEnv,
  _buildUpdateEnvStdinLine,
  _ccbUpstreamIsEgress,
  _withTraceIdHeader,
  buildRemoteTargetEnv,
  renewTurnHeaderBundle,
  resolveTurnRuntime,
  assertCcbAdvisorCatalogLock,
  type SubprocessRunnerOpts,
  type SdkMessage,
  type PermissionResponse,
  isOfficialClaudeCursorSandLoopbackEnv,
  usesStaticFirstPromptLayout,
  resolveCcbHarness,
  BoxNativeHarnessError,
  applyBoxNativeHarness,
  buildOfficialCcProxySpawnEnv,
  officialCcProxySpawnFingerprint,
  MAX_STDERR_BUF_BYTES,
  redactCrashStderrTail,
  CCB_PLATFORM_DISALLOWED_TOOLS as CCB_LANE_DISALLOWED_TOOLS,
} from './subprocessSpawnConfig.js'
import {
  CCB_TRANSCRIPT_RETENTION_DAYS,
  appendMaxTurnsCliArgs,
  buildCcbSessionSettings,
  buildCcbTurnStdinEnvUpdateVars,
  buildRunnerHarnessCliArgs,
  isCcbAdvisorHermeticProfile,
  resolveFinalizedProviderEnv,
} from './subprocess/spawnEnvBuilder.js'
import {
  _isOfficialClaudeAbortResult,
  extractNewlineDelimitedLines,
  isLiveInlinePushProcess,
  writeControlInterruptRequest,
  writeControlPermissionResponse,
  writeInlineDelegateUserMessage,
  writeTurnStdinLineOrDestroy,
} from './subprocess/stdioLineFraming.js'
import {
  RUNNER_BACKOFF_BASE_MS,
  RUNNER_BACKOFF_MAX_MS,
  RUNNER_SHUTDOWN_GRACE_DEFAULT_MS,
  RUNNER_STABLE_UPTIME_MS,
  _boxCcOneShotExitSkipsCrashLoop,
  _isExpectedOfficialClaudeAbortExit,
  _shutdownOriginFrames,
  advanceCrashBackoffState,
  assertCrashBackoffGateOpen,
  classifySubprocessExitOutcome,
  drainProcessGroupWithBoundedSigkill,
  evaluateStderrDataChunk,
  type RunnerExitInfo,
} from './subprocess/processGroupSupervisor.js'
export {
  _officialCcProxyLane,
  _buildCcbServiceTierEnv,
  _buildCcbSpawnTraceEnv,
  _buildCcbUsageAttributionEnv,
  DEFAULT_SECONDARY_UTILITY_MODEL,
  DEFAULT_CCB_SUBAGENT_MODEL,
  isCcbRoutableSubagentModel,
  resolveCcbSubagentModel,
  resolveSecondaryUtilityModel,
  _buildSecondaryUtilityModelEnv,
  CCB_SUBAGENT_MODEL_ENV,
  _buildCcbSubagentModelEnv,
  buildCcbSpawnProcessEnv,
  finalizeCcbSpawnEnv,
  MODEL_EXECUTION_DESCRIPTOR_ENV,
  BOX_NATIVE_CONTEXT_OWNER,
  BOX_NATIVE_CONTEXT_MODEL,
  shouldRecycleForVisionCapability,
  AuthorityHeaderRejected,
  _buildAnthropicCustomHeadersEnv,
  _buildUpdateEnvStdinLine,
  AdvisorExecutionLockError,
  assertCcbAdvisorCatalogLock,
  buildHostSpawnProviderEnv,
  CCB_PLATFORM_DISALLOWED_TOOLS,
  OFFICIAL_CC_PLATFORM_DISALLOWED_TOOLS,
  isOfficialClaudeCursorSandLoopbackEnv,
  ccbOfficialCcEnabled,
  usesStaticFirstPromptLayout,
  resolveCcbHarness,
  BoxNativeHarnessError,
  projectCcbExecutionDescriptor,
  applyBoxNativeHarness,
  assertOfficialCcSpawnPreconditions,
  buildOfficialCcProxySpawnEnv,
  officialCcProxySpawnFingerprint,
  resolveClaudeCodeLaunch,
  buildCcbCliArgs,
  buildOfficialClaudeCliArgs,
  appendCrashStderrTail,
  redactCrashStderrTail,
} from './subprocessSpawnConfig.js'
export type {
  UsageAttributionTag,
  CcbExecutionDescriptor,
  TurnModelAuthority,
  TurnUpstreamHeaders,
  HostSpawnProviderEnvInput,
  HostSpawnProviderEnv,
  SubprocessRunnerOpts,
  SdkMessage,
  PermissionResponse,
  CcbCliArgsInput,
  OfficialClaudeCliArgsInput,
} from './subprocessSpawnConfig.js'

export {
  CCB_TRANSCRIPT_RETENTION_DAYS,
  _boxCcOneShotExitSkipsCrashLoop,
  _isExpectedOfficialClaudeAbortExit,
  _isOfficialClaudeAbortResult,
  _shutdownOriginFrames,
  appendMaxTurnsCliArgs,
  buildCcbSessionSettings,
  isCcbAdvisorHermeticProfile,
  renderCcbGoalPrompt,
}

const runnerLog = createLogger({ module: 'subprocessRunner' })

function applyOrchestratorCliArgs(
  args: string[],
  harness: 'ccb' | 'official-cc',
  assistantOrchestrator: boolean,
  hermeticNoTools: boolean | undefined,
): string[] {
  if (!assistantOrchestrator || hermeticNoTools) return args
  const out = [...args]
  const toolsIdx = out.indexOf('--tools')
  if (toolsIdx >= 0 && toolsIdx + 1 < out.length) {
    out[toolsIdx + 1] = ''
    if (!out.includes('--strict-mcp-config')) {
      out.splice(toolsIdx + 2, 0, '--strict-mcp-config')
    }
    return out
  }
  const insertAt =
    harness === 'ccb' && out.length > 0 && out[out.length - 1] === ''
      ? out.length - 1
      : harness === 'official-cc' && out.includes('--add-dir')
        ? out.indexOf('--add-dir')
        : out.length
  out.splice(insertAt, 0, '--tools', '', '--strict-mcp-config')
  return out
}

export type CcbSpawnForTests = (opts: SpawnOpts) => ChildProcessWithoutNullStreams
let ccbSpawnForTests: CcbSpawnForTests | null = null
export function __setCcbSpawnForTests(fn: CcbSpawnForTests | null): void {
  ccbSpawnForTests = fn
}

let transcriptRestoreSocketFactory = createCcbTranscriptRestoreSocket
export function __setCcbTranscriptRestoreSocketFactoryForTests(fn: typeof createCcbTranscriptRestoreSocket | null): void {
  transcriptRestoreSocketFactory = fn ?? createCcbTranscriptRestoreSocket
}

export class SubprocessRunner extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null
  /** 本 turn 解析后的 descriptor；首次 spawn 也必须看到，不能等 stdin 才补。 */
  private currentExecutionDescriptorEnv = ''
  private currentExecutionDescriptor: CcbExecutionDescriptor | undefined
  /** Header bundle last written for the current turn. Cleared on shutdown. */
  private currentTurnHeaders: TurnUpstreamHeaders | undefined
  /** OCV5-570: the running CCB's ANTHROPIC_BASE_URL is the gateway's egress (set at spawn). */
  private spawnedUpstreamIsEgress = false
  private spawnedExecutionDescriptor: CcbExecutionDescriptor | undefined
  private spawnedAssistantOrchestrator: boolean | null = null
  private spawnGeneration = 0
  private processTiming: PassiveStageTiming | undefined
  private stdoutBuf = ''
  /** Running byte count for stderr within a single "line" window — caps runaway stderr. */
  private stderrBufBytes = 0
  /** Whole-line raw stderr tail of this generation, for the crash log only. */
  private stderrTail = ''
  private currentSessionId: string | null = null
  /**
   * Count of `_oc_telemetry` lines silently dropped because their `session_id`
   * field was missing or empty. Design rule: telemetry session_id is runtime
   * expected but implementation tolerates absence (drop + count, don't error).
   * See docs/ccb-telemetry-refactor-plan.md §3.1 + §5.1.
   */
  private missingSessionIdCount = 0
  private starting = false
  private closed = false
  private shuttingDown = false
  /** Processes intentionally recycled before a new turn starts in submit(); their
   * shutdown exit (including SIGKILL escalation) must not emit `'exit'` onto the
   * new turn's already-attached listener as a fake `SERVICE_RESTART`. */
  private readonly suppressedExitProcs = new WeakSet<ChildProcessWithoutNullStreams>()
  /** Current process generation's stdout-close barrier. A bounded shutdown
   * may return while an escaped descendant still owns the pipe; persistence
   * awaits this promise so those late paid bytes remain part of the turn. */
  private outputDrainPromise: Promise<void> = Promise.resolve()
  private resolveOutputDrain: (() => void) | null = null
  // ── Crash-loop supervision (exponential backoff) ──
  // Every time the subprocess exits unexpectedly (or start() throws before a
  // successful spawn) we increment _consecutiveCrashes and push _backoffUntil
  // forward. Subsequent start() calls refuse until the backoff window expires,
  // protecting the host from runaway fork/spawn storms when a config is broken
  // or CCB immediately segfaults. The counter resets to 0 when the process
  // either shuts down cleanly OR stayed up long enough to be considered stable
  // (STABLE_UPTIME_MS), so isolated crashes after a long run don't immediately
  // trigger seconds-long backoffs.
  private _consecutiveCrashes = 0
  private _backoffUntil = 0
  private _lastStartAt = 0
  private static BACKOFF_BASE_MS = 500
  private static BACKOFF_MAX_MS = 30_000
  private static STABLE_UPTIME_MS = 5 * 60_000
  /** True once we force-killed due to stderr overflow; prevents double-kill. */
  private overflowKilled = false
  private transcriptRestoreSocket: CcbTranscriptRestoreSocket | null = null
  private sessionDir: string | null = null
  private revokeBrokerHook: (() => void) | null = null; private brokerHookSlotPath: string | null = null; private brokerHookTurnFresh = false; private lastWorkspaceCwd: string | null = null
  private advisorHomeDir: string | null = null
  private advisorConfigDir: string | null = null
  /** Stable path inherited by MCP + Bash; contents are re-minted every turn. */
  private delegateContextFile: string | null = null
  private delegateContextTraceId: string | undefined
  private platformGoal: GoalStateSnapshot | null = null
  /** Intelligent UI(OCV5-361):本次 spawn 的 extra-prompt 里 INTELLIGENT_UI 段的指纹(没有 = false)。
   *  undefined = 还没组装过 / 组装失败;sessionManager 用它判断开关切换后是否需要重启。 */
  private _promptIntelligentUi: IntelligentUiApplied | undefined = undefined
  private _promptPolicyFingerprint: string | undefined
  /** OCV5-755: CCB context snapshot for this spawn ('' = CCB uses live values). */
  private _ccbContextFreezeFile = ''
  private _promptFreezeActive = false
  private _promptFreezeTouchedAt = 0
  private promptPolicy: PromptPrivacyPolicy | undefined
  get promptPolicyFingerprint(): string | undefined { return this._promptPolicyFingerprint }
  assertPromptPrivacyStopped(): void {
    if (this.proc) throw new Error("助手隐私刷新仍在等待旧进程终结，请稍后重试。")
  }
  setPromptPrivacy(policy: PromptPrivacyPolicy): void { this.promptPolicy = structuredClone(policy) }
  clearPromptPrivacy(): void { this.promptPolicy = undefined }
  /** Exact stock-CLI abort result observed for the current process. Official
   * Claude Code exits 1 after emitting it; that is an expected recycle, not a
   * process crash. Reset on every spawn. */
  private boxCcControlPath: string | null = null
  private officialAbortResultObserved = false
  /** engine=ccb official-cc: headers applied at next spawn (stock CLI cannot
   * hot-update env). Cursor Sand official-cc leaves this unset. */
  private pendingOfficialSpawnEnv: Record<string, string> | null = null
  private spawnedOfficialHeaderFingerprint: string | undefined
  /** Timestamp of last stdout activity — used for liveness detection */
  public lastActivityAt: number = Date.now()

  /** Explicit ccb harness for a not-yet-spawned runner that carries the signed token. */
  pinBoxNativeHarness(descriptor: CcbExecutionDescriptor | undefined): 'ccb' | 'official-cc' {
    if (this.opts.cc5BridgePort) {
      if (descriptor?.canonicalModel !== this.opts.cc5BridgePort.canonicalModel ||
          descriptor.contextOwner !== BOX_NATIVE_CONTEXT_OWNER ||
          !descriptor.executionBackend ||
          !sameRemoteExecutionBackend(descriptor.executionBackend, this.opts.executionBackend) ||
          !sameRemoteExecutionBackend(descriptor.executionBackend, this.opts.cc5BridgePort.executionBackend)) {
        throw new Error('CC5_TEST_AUTHORITY_REQUIRED')
      }
      return 'official-cc'
    }
    if (descriptor?.executionBackend || this.opts.executionBackend) throw new Error('CC5_BACKEND_TRANSPORT_REQUIRED')
    const next = applyBoxNativeHarness({
      model: this.opts.model,
      descriptor,
      harness: this.opts.harness,
      spawned: this.proc !== null,
    })
    if (descriptor?.contextOwner === BOX_NATIVE_CONTEXT_OWNER) {
      if (next !== 'ccb') throw new BoxNativeHarnessError('BOX_NATIVE_CONTEXT_MISMATCH')
      this.opts.harness = 'ccb'
    }
    return resolveCcbHarness(this.opts.harness)
  }

  constructor(private opts: SubprocessRunnerOpts) {
    super()
    this.currentSessionId = opts.resumeSessionId ?? null
  }

  get sessionId(): string | null {
    return this.currentSessionId
  }

  /** Forget the cached CCB session id. Next start() will NOT pass --resume,
   *  forcing CCB to allocate a fresh session. Used by sessionManager when a
   *  previous run failed with "No conversation found with session ID: ..." —
   *  without this, the runner keeps re-requesting the same dead id every
   *  restart and perpetually crashes. */
  clearSessionId(): void {
    this.currentSessionId = null
  }

  /** Steer the next spawn's `--resume` at a known-durable prior id. */
  setResumeSessionId(sessionId: string): void {
    this.currentSessionId = sessionId
  }

  /** Update config (e.g. after OAuth token refresh). Takes effect on next start(). */
  updateConfig(config: OpenClaudeConfig): void {
    this.opts.config = config
  }

  /** Current effort level (used by sessionManager.getOrCreate to detect changes
   *  before deciding whether to recycle the subprocess). */
  get effortLevel(): string | undefined {
    return this.opts.effortLevel
  }

  get promptIntelligentUi(): IntelligentUiApplied | undefined {
    return this._promptIntelligentUi
  }

  /** Update effort level. Caller is responsible for restarting the subprocess
   *  (via shutdown(); next submit() auto-restarts) for the new value to take
   *  effect — env vars are only read at process startup. */
  setEffortLevel(level: string | undefined): void {
    this.opts.effortLevel = level
  }

  /** OCV5-434 GPT Fast for OpenCode Go /responses models: carried as
   *  CLAUDE_CODE_EXTRA_BODY={"service_tier":"priority"} (read once at spawn, like effort).
   *  Any other model keeps standard. */
  private _serviceTier: ServiceTier | null = null
  get serviceTier(): ServiceTier | null {
    return this._serviceTier
  }

  /** Returns 'restart' when a running subprocess must be recycled for the new value to apply
   *  (the caller folds it into its single shutdown, like setEffortLevel). `model` is the
   *  turn's effective canonical model. */
  setServiceTier(tier: ServiceTier | null, model: string | undefined): 'restart' | 'applied' | 'unchanged' {
    const next: ServiceTier | null =
      tier === 'fast' && fastServiceTierRoute(model) === 'opencode-responses' ? 'fast' : null
    if (next === this._serviceTier) return 'unchanged'
    this._serviceTier = next
    return this.isRunning ? 'restart' : 'applied'
  }

  /** Current model id (used by sessionManager.submit to detect changes
   *  before deciding whether to recycle the subprocess). 2026-04-26 v1.0.4
   *  起新增,配合 InboundMessage.model 让用户在前端 pill 切模型生效。 */
  get model(): string | undefined {
    return this.opts.model
  }

  /** Update model. Caller is responsible for restarting the subprocess
   *  (via shutdown(); next submit() auto-restarts) for the new value to take
   *  effect — model is only passed as `--model` cli arg at spawn time. */
  setModel(model: string | undefined): void {
    this.opts.model = model
  }

  /** Current resolved toolsets. Toolsets are consumed only when writing the
   *  MCP config before subprocess spawn, so callers must restart the runner
   *  after changing this value. */
  get toolsets(): string[] | undefined {
    return this.opts.agentToolsets
  }

  /** Update resolved toolsets for the next spawn. Pure opts mutator, parallel
   *  to setModel / setEffortLevel; no subprocess side effects. */
  setToolsets(toolsets: string[] | undefined): void {
    this.opts.agentToolsets = toolsets
  }

  /** Current execution target (used by sessionManager to detect changes). */
  get executionTarget(): ExecutionTarget {
    return this.opts.executionTarget ?? { kind: 'local' }
  }

  /** Update execution target. Caller must restart the subprocess (shutdown()
   *  + next submit() auto-restarts) for OC_REMOTE_* env to be re-read. */
  setExecutionTarget(target: ExecutionTarget): void {
    this.opts.executionTarget = target
  }

  /** V3 S12e CG8 — current trace id stash(opts-only, no in-flight effect).
   *  See SubprocessRunnerOpts.traceId JSDoc for lifecycle. */
  get traceId(): string | undefined {
    return this.opts.traceId
  }

  /** V3 S12e CG8 — update trace id stash. Caller is responsible for the
   *  restart-on-effort/model-change path; on its own this is a pure mutator
   *  with NO subprocess side effects(parallel to setEffortLevel / setModel).
   *  The new value will land in `OPENCLAUDE_TRACE_ID` env at the *next* spawn
   *  (or re-spawn triggered elsewhere in this submit's lock). */
  setTraceId(traceId: string | undefined): void {
    this.opts.traceId = traceId
  }

  /** Platform-owned session goal. CCB consumes it only through the existing
   * merged extra-prompt file on the next process spawn. */
  setGoalState(goal: GoalStateSnapshot | null): boolean {
    const next = goal ? structuredClone(goal) : null
    if (JSON.stringify(this.platformGoal) === JSON.stringify(next)) return false
    this.platformGoal = next
    return true
  }

  /** Phase 5:本进程启动时是否绑定到 ready repo workspace。
   *  null = 未 ready-bound(未绑 / cloning / failed / 还没 start);
   *  非 null = 本 runner 当前活跃进程在 spawn 时拿到的 ready snapshot,
   *  recycle 决策(sessionManager.recyclePeerForRepoChange)用此字段比版本。 */
  private _boundRepoBinding: { selectionVersion: number; workspaceDir: string } | null = null

  getBoundRepoBinding(): { selectionVersion: number; workspaceDir: string } | null {
    return this._boundRepoBinding
  }

  /** True if the subprocess is currently alive or being started */
  get isRunning(): boolean {
    return (this.proc !== null && !this.closed) || this.starting
  }

  /** Shared in-flight spawn so concurrent callers (session preheat + submit)
   * await the SAME start instead of the second caller returning early while
   * `starting` is still true and then throwing on `!this.proc`. */
  private _startPromise: Promise<void> | null = null
  /** Bumped by shutdown() so a late _startInternal cannot publish a proc after abort. */
  private _startEpoch = 0

  async start(): Promise<void> {
    if (this.opts.cc5BridgePort && !this.currentExecutionDescriptor) {
      throw new Error('CC5_TEST_AUTHORITY_REQUIRED')
    }
    if (this.proc) return
    const inflight = this._startPromise
    if (inflight) return inflight
    const started = this._startInternal()
    this._startPromise = started
    try {
      await started
    } finally {
      if (!this.proc && this._startPromise === started) {
        this.starting = false
        this._boundRepoBinding = null
      }
      if (this._startPromise === started) this._startPromise = null
    }
  }

  private async _startInternal(): Promise<void> {
    const epoch = this._startEpoch
    let generationRestoreSocket: CcbTranscriptRestoreSocket | null = null
    let restoreSocketTransferred = false
    try {

    if (this.proc || this.starting) return
    assertCrashBackoffGateOpen({
      consecutiveCrashes: this._consecutiveCrashes,
      backoffUntil: this._backoffUntil,
      lastStartAt: this._lastStartAt,
    })

    const timing = new PassiveStageTiming({ engine: 'ccb', traceId: this.opts.traceId,
      sessionKey: this.opts.sessionKey, model: this.opts.model, generation: ++this.spawnGeneration },
      (fields) => runnerLog.info('engine_process_timing', { ...fields }))
    timing.once('prepare_started')
    this.starting = true
    this.closed = false
    this.officialAbortResultObserved = false
    this.overflowKilled = false
    this.stdoutBuf = ''
    this.stderrBufBytes = 0
    this.stderrTail = ''

    // Wrap the entire setup in try/catch so ANY pre-spawn failure (config
    // resolution, buildLearningContext, backend.spawn, …) records a crash and
    // triggers backoff. Without this, a start() that throws before `this.proc`
    // is assigned would never bump _consecutiveCrashes, and the caller could
    // retry immediately and re-throw, burning CPU.
    try {
    const assistantOrchestrator = isRegisteredAssistantOrchestrator(this.opts.sessionKey)
    let proc: ReturnType<TerminalBackend['spawn']>
    let spawnOpts: SpawnOpts
    try {
    if (this.opts.cc5BridgePort) {
      // The remote model gets what a local chat gets: this prompt, and tools from these files run here.
      const { learning, profile, env: laneEnv } = await this.prepareRemoteToolContext()
      const laneCwd = learning.workingDir ?? this.opts.agentBaseDir
      const laneProfile = resolve(this.sessionDir!, 'lane-profile.json')
      writeFileSync(laneProfile, JSON.stringify({
        version: 1,
        platformPrompt: learning.extraPromptFile ? readFileSync(learning.extraPromptFile, 'utf8') : '',
        host: profile,
      }), { mode: 0o600, flag: 'wx' })
      spawnOpts = await this.opts.cc5BridgePort.prepare({ cwd: laneCwd, laneProfile, env: laneEnv })
      this._boundRepoBinding = null
      this.spawnedUpstreamIsEgress = false
      this.pendingOfficialSpawnEnv = null
      this.spawnedOfficialHeaderFingerprint = undefined
      this.spawnedAssistantOrchestrator = null
      if (this.promptPolicy) {
        this._promptPolicyFingerprint = promptPrivacyFingerprint(
          this.promptPolicy,
          this.opts.sessionId ?? this.promptPolicy.profile?.sessionId,
        )
      }
    } else {
    if (this.opts.boxResidentCc && !this.boxCcControlPath) {
      if (!this.opts.prepareBoxCc) {
        this.starting = false
        throw new Error('BOX_CC_CONTROL_REQUIRED')
      }
      this.boxCcControlPath = await this.opts.prepareBoxCc()
    }
    const harness = resolveCcbHarness(this.opts.harness)
    if (this.opts.boxResidentCc) {
      this.starting = false
      throw new Error('CURSOR_BOX_CC_BRIDGE_RETIRED: box-resident cursor bridge is retired')
    }
    let launchBinary: ReturnType<typeof resolveHarnessBinaryLaunch>
    try {
      launchBinary = resolveHarnessBinaryLaunch({ harness, opts: this.opts })
    } catch (err) {
      this.starting = false
      throw err
    }
    const { command, binaryDir, ccbEntry, ccbRuntime } = launchBinary

    // ─── Phase 5: read repo snapshot ONCE before learning context + spawn args ──
    const { repoSnapshot, effectiveAddDir, boundRepoBinding } = readSessionRepoSnapshot({
      opts: this.opts,
      log: runnerLog,
    })
    this._boundRepoBinding = boundRepoBinding

    // ─── L1/L2/L3: prepare learning-loop context for the subprocess ───
    let learningContext: LearningContextPaths
    try {
      learningContext = await this.buildLearningContext(repoSnapshot)
    } catch (err) {
      this.starting = false
      // _boundRepoBinding 已在 439-444 落字段;start() 抛错没真正 spawn,清掉
      // 避免 isRunning=false + binding!=null 的不变量割裂。
      this._boundRepoBinding = null
      throw err
    }

    if (epoch !== this._startEpoch) return
    const restrictedMemorySources = isV3ContainerRuntime()
    // Claude Code resolves `--resume <uuid>` ONLY under
    // `$CLAUDE_CONFIG_DIR/projects/<sanitize(cwd)>/`. Our resume-map probe
    // (`ccbJsonlArtifact`) scans every project dir, so the two disagree the
    // moment a session's spawn cwd changes between turns (isolated_v1 unbound
    // first turn → project-bound follow-up; repo clone becoming ready; desktop
    // OPENCLAUDE_ENGINE_CWD). Make the transcript visible where CCB will look
    // before we hand it the id, otherwise CCB exits 1 with "No conversation
    // found" and the gateway loops on STALE_RESUME_ID (2026-09-07 incident).
    // Docker backend pins cwd to /workspace inside the container; the host
    // projection would be meaningless there, so only the local backend runs it.
    const spawnCwd = learningContext.workingDir ?? effectiveAddDir
    const backendType = this.opts.config.terminal?.type ?? 'local'
    if (this.currentSessionId && !this.opts.hermeticNoTools && backendType === 'local') {
      const relocation = isV3ContainerRuntime() && harness === 'ccb'
        ? await relocateCcbJsonlToCwdManaged({ innerId: this.currentSessionId, cwd: spawnCwd })
        : relocateCcbJsonlToCwd({ innerId: this.currentSessionId, cwd: spawnCwd })
      if (relocation?.relocated) {
        runnerLog.info('resume transcript relocated for spawn cwd', {
          sessionKey: this.opts.sessionKey,
          resumeId: this.currentSessionId,
          from: relocation.from,
          cwd: spawnCwd,
        })
      }
    }
    if (epoch !== this._startEpoch) return
    const previousRestoreSocket = this.transcriptRestoreSocket
    if (previousRestoreSocket) {
      await previousRestoreSocket.close()
      if (this.transcriptRestoreSocket === previousRestoreSocket) this.transcriptRestoreSocket = null
    }
    if (epoch !== this._startEpoch) return
    if (isV3ContainerRuntime() && harness === 'ccb' && this.currentSessionId && this.opts.peerId && !this.opts.hermeticNoTools) {
      generationRestoreSocket = await transcriptRestoreSocketFactory({
        peerId: this.opts.peerId, agentId: this.opts.agentId, nativeSessionId: this.currentSessionId,
      })
      if (epoch !== this._startEpoch) return
      this.transcriptRestoreSocket = generationRestoreSocket
    }
    const args = applyOrchestratorCliArgs(
      buildRunnerHarnessCliArgs({
        harness,
        denyNative: denyNativeAtDepth(this.opts.delegationDepth),
        opts: this.opts,
        readOnlyTurn: this.readOnlyTurn,
        maxTurns: this.maxTurns,
        currentSessionId: this.currentSessionId,
        restrictedMemorySources,
        effectiveAddDir,
        learningContext,
        ccbRuntime,
        ccbEntry,
      }),
      harness,
      assistantOrchestrator,
      this.opts.hermeticNoTools,
    )

    let finalizedProviderEnv: Record<string, string>
    try {
      const resolvedEnv = resolveFinalizedProviderEnv({ harness, opts: this.opts })
      finalizedProviderEnv = resolvedEnv.finalizedProviderEnv
      if (resolvedEnv.hostSpawnRouting.routing === 'host-static') {
        runnerLog.info('host static provider direct routing injected', {
          sessionKey: this.opts.sessionKey,
          model: this.opts.model,
          provider: resolvedEnv.hostSpawnRouting.providerId,
        })
      }
    } catch (err) {
      this.starting = false
      this._boundRepoBinding = null
      throw err
    }
    if (isCcbAdvisorHermeticProfile(this.opts)) {
      try {
        await assertCcbAdvisorCatalogLock({
          lock: this.opts.advisorExecutionLock,
          model: this.opts.model,
        })
      } catch (err) {
        this.starting = false
        this._boundRepoBinding = null
        throw err
      }
    }

      spawnOpts = {
        command,
        args,
        ccbBinaryDir: binaryDir,
        workspaceHostDir: learningContext.workingDir ?? effectiveAddDir,
        subprocessCwd: learningContext.workingDir ?? effectiveAddDir,
        env: {
          ...finalizedProviderEnv,
          OC_SESSION_KEY: this.opts.sessionKey,
          OPENCLAUDE_SESSION_KEY: this.opts.sessionKey,
          OPENCLAUDE_AGENT_ID: this.opts.agentId,
          OPENCLAUDE_SYSTEM_HELP_CONTEXT_FILE: this.opts.systemHelpContextFile ?? '',
          ...systemHelpEnvironment(this.opts.systemHelpContextFile, this.opts.config.gateway?.port),
          OC_AGENT_ID: this.opts.agentId,
          ...identityCompatEnvironment(this.opts.identityCompat),
          ...(this.delegateContextFile ? { OPENCLAUDE_DELEGATE_CONTEXT_FILE: this.delegateContextFile } : {}),
          ...(this.opts.skillEvalExclude ? { OPENCLAUDE_SKILL_EVAL_EXCLUDE: this.opts.skillEvalExclude } : {}),
          ...(this.opts.skillEvalDraft ? { OPENCLAUDE_SKILL_EVAL_DRAFT_NAME: this.opts.skillEvalDraft.name, OPENCLAUDE_SKILL_EVAL_DRAFT_DIR: this.opts.skillEvalDraft.dir } : {}),
          CLAUDE_CODE_EFFORT_LEVEL: this.opts.effortLevel ?? '',
          ..._buildCcbServiceTierEnv(this._serviceTier),
          ...(this.opts.hermeticNoTools || this.readOnlyTurn || assistantOrchestrator ? { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1' } : {}),
          ...(this.readOnlyTurn || assistantOrchestrator ? { ENABLE_SEARCH_EXTRA_TOOLS: 'false' } : {}),
          IS_SANDBOX: '1',
          ...(harness === 'ccb' ? { FEATURE_VERIFICATION_AGENT: '1' } : {}),
          CLAUDE_CODE_DISABLE_CRON: '1',
          OPENCLAUDE_PROMPT_LAYOUT: usesStaticFirstPromptLayout(harness, this.opts.boxResidentCc)
            ? '2'
            : '',
          OPENCLAUDE_CONTEXT_FREEZE_FILE: this._ccbContextFreezeFile,
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: boxAutoCompactWindowEnv(this.opts.model, storagePaths.home),
          ...(harness === 'official-cc'
            ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
            : {}),
          ...(generationRestoreSocket ? {
            OPENCLAUDE_TRANSCRIPT_RECOVERY_SOCKET: generationRestoreSocket.socketPath,
            OPENCLAUDE_TRANSCRIPT_RECOVERY_PEER: this.opts.peerId!,
            OPENCLAUDE_TRANSCRIPT_RECOVERY_AGENT: this.opts.agentId,
          } : {}),
          ...(isV3ContainerRuntime() ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', ...(harness === 'ccb' ? { OPENCLAUDE_TRANSCRIPT_INTEGRITY: '1' } : {}) } : {}),
          ...buildRemoteTargetEnv(this.opts.executionTarget),
          ...(harness === 'ccb'
            ? _buildCcbUsageAttributionEnv(this.opts.usageAttribution)
            : { CLAUDE_CODE_EXTRA_METADATA: '' }),
          ..._buildCcbSpawnTraceEnv(this.opts.traceId),
          [MODEL_EXECUTION_DESCRIPTOR_ENV]: this.currentExecutionDescriptorEnv,
          ...(isCcbAdvisorHermeticProfile(this.opts)
            ? {
                ...(this.advisorHomeDir ? { HOME: this.advisorHomeDir } : {}),
                ...(this.advisorConfigDir ? { CLAUDE_CONFIG_DIR: this.advisorConfigDir } : {}),
                ...(this.advisorHomeDir
                  ? {
                      XDG_CONFIG_HOME: resolve(this.advisorHomeDir, '.config'),
                      XDG_CACHE_HOME: resolve(this.advisorHomeDir, '.cache'),
                    }
                  : {}),
                [CCB_ADVISOR_HERMETIC_ENV]: '1',
                CLAUDE_CODE_UNATTENDED_RETRY: '0',
              }
            : {}),
          ...(harness === 'official-cc' && !this.opts.boxResidentCc && this.pendingOfficialSpawnEnv
            ? this.pendingOfficialSpawnEnv
            : {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
        detached: true,
      }
      this.spawnedUpstreamIsEgress = _ccbUpstreamIsEgress(spawnOpts.env as NodeJS.ProcessEnv)
      const officialSpawnTrace = harness === 'official-cc' && !this.opts.boxResidentCc && this.pendingOfficialSpawnEnv
        ? this.egressTraceId()
        : undefined
      if (officialSpawnTrace !== undefined) {
        const env = spawnOpts.env as Record<string, string>
        env.ANTHROPIC_CUSTOM_HEADERS = _withTraceIdHeader(env.ANTHROPIC_CUSTOM_HEADERS ?? '', officialSpawnTrace)
      }
    }
      const backend: TerminalBackend = createBackend(this.opts.config.terminal)
      if (epoch !== this._startEpoch) return
      timing.once('spawn_requested')
      proc = ccbSpawnForTests ? ccbSpawnForTests(spawnOpts) : backend.spawn(spawnOpts)
      timing.once('spawned')
    } catch (err) {
      this.starting = false
      // 见 449 catch 同理:spawn 抛错时 binding 字段已置位,清掉保不变量。
      this._boundRepoBinding = null
      throw err
    }

    if (epoch !== this._startEpoch) {
      try {
        proc.kill('SIGKILL')
      } catch {
        /* best-effort: start was aborted by shutdown */
      }
      this.starting = false
      return
    }
    this.processTiming = timing
    this.proc = proc as unknown as ChildProcessWithoutNullStreams
    // Capture the resolver by value: a retired generation (official-cc abort
    // recycle) may close stdout after a newer process already owns the shared
    // field, and must not settle the newer barrier.
    let resolveThisDrain!: () => void
    this.outputDrainPromise = new Promise<void>((resolve) => {
      resolveThisDrain = resolve
    })
    this.resolveOutputDrain = resolveThisDrain
    this.spawnedExecutionDescriptor = this.currentExecutionDescriptor
    this.spawnedAssistantOrchestrator = assistantOrchestrator
    if (resolveCcbHarness(this.opts.harness) === 'official-cc' && this.pendingOfficialSpawnEnv) {
      this.spawnedOfficialHeaderFingerprint = officialCcProxySpawnFingerprint(
        this.pendingOfficialSpawnEnv,
        this.opts.traceId,
      )
    }
    // Emit BEFORE any stdout listener is attached, so subscribers (e.g. session
    // manager's per-CCB cost-tracker reset) run strictly before any 'message'
    // or 'session_id' event of the new process can arrive.
    //
    // `resumed` tells consumers whether CCB will restore historical state on
    // start. When --resume is passed CCB calls restoreCostStateForSession
    // which sets STATE.totalCostUSD back to the persisted cumulative — so the
    // gateway's per-session cost-delta baseline must NOT be reset to 0.
    this.emit('spawn', { resumed: !!this.currentSessionId })

    // The OS process 'exit' event can precede delivery of bytes already in
    // its stdout pipe. Forward the runner-level exit only after stdout closes,
    // which is Node's guarantee that every preceding data chunk was emitted.
    // Crash persistence can then snapshot a closed stream rather than guess
    // with a timer and risk omitting a paid final JSONL frame.
    let pendingExitInfo: RunnerExitInfo | null = null
    let stdoutClosed = false
    let exitForwarded = false
    const forwardDrainedExit = () => {
      if (exitForwarded || !stdoutClosed || !pendingExitInfo) return
      exitForwarded = true
      // The direct child may exit before a descendant releases stdout. If a
      // bounded shutdown detaches it, the eventual stdout-close callback must
      // not finalize a newly spawned turn.
      this._forwardDrainedExitForProcess(proc, pendingExitInfo)
    }

    proc.stdin.on('error', (err) =>
      runnerLog.warn('stdin error', { sessionKey: this.opts.sessionKey }, err),
    )
    proc.stdout.setEncoding('utf-8')
    proc.stdout.on('data', (chunk: string) => {
      // A terminal shutdown deadline can detach an old proc whose escaped
      // descendant still owns stdout. Never parse those late bytes against a
      // newly spawned runner state.
      if (this.proc !== proc) return
      if (chunk.length > 0) timing.once('first_stdout')
      this.handleStdout(chunk, timing)
    })
    proc.stdout.once('close', () => {
      // A process killed immediately after writing a complete JSON object may
      // omit the conventional trailing newline. Feed one delimiter through
      // the normal parser before declaring the stream drained.
      if (this.proc === proc && this.stdoutBuf.length > 0) this.handleStdout('\n', timing)
      stdoutClosed = true
      resolveThisDrain()
      if (this.resolveOutputDrain === resolveThisDrain) this.resolveOutputDrain = null
      forwardDrainedExit()
    })

    proc.stderr.setEncoding('utf-8')
    this.stderrBufBytes = 0
    proc.stderr.on('data', (chunk: string) => {
      if (this.proc !== proc) return
      this.lastActivityAt = Date.now()
      const evaluated = evaluateStderrDataChunk({
        chunk,
        prevTail: this.stderrTail,
        prevBufBytes: this.stderrBufBytes,
      })
      this.stderrTail = evaluated.nextTail
      this.stderrBufBytes = evaluated.nextBufBytes
      if (evaluated.overflowSize !== null) {
        this.handleStderrOverflow(evaluated.overflowSize)
        return
      }
      this.emit('stderr', chunk)
    })

    const restoreSocket = generationRestoreSocket
    proc.on('exit', (code, signal) => {
      if (restoreSocket) { void restoreSocket.close().catch(() => {}); if (this.transcriptRestoreSocket === restoreSocket) this.transcriptRestoreSocket = null }
      if (this.proc !== proc) {
        runnerLog.info('stale subprocess exit ignored', {
          sessionKey: this.opts.sessionKey,
          code,
          signal,
        })
        return
      }
      this.spawnedExecutionDescriptor = undefined
      this.spawnedAssistantOrchestrator = null
      this.closed = true
      this._boundRepoBinding = null
      const { crashed, skipCrashLoop } = classifySubprocessExitOutcome({
        harness: this.opts.harness ?? 'ccb',
        boxResidentCc: this.opts.boxResidentCc === true,
        shuttingDown: this.shuttingDown,
        abortResultObserved: this.officialAbortResultObserved,
        code,
        signal,
      })
      if (crashed && !skipCrashLoop) {
        this._recordCrash({ code, signal })
      } else {
        this._consecutiveCrashes = 0
        this._backoffUntil = 0
        this._lastStartAt = 0
      }
      pendingExitInfo = { code, signal, crashed }
      forwardDrainedExit()
    })
    restoreSocketTransferred = true


    proc.on('error', (err) => {
      if (this.proc !== proc) {
        runnerLog.info('stale subprocess error ignored', {
          sessionKey: this.opts.sessionKey,
          err: err.message,
        })
        return
      }
      this.emit('error', err)
    })

    // Spawn succeeded — record timestamp for STABLE_UPTIME_MS check. A crash
    // more than STABLE_UPTIME_MS after this point is treated as a fresh failure
    // (counter resets) rather than compounding on past crashes.
    this._lastStartAt = Date.now()
    this.starting = false
    } catch (err) {
      // Any failure between backoff-gate-pass and spawn-succeeded is a "start
      // failed" crash. Record it so the gate fires on the next call.
      this.starting = false
      this._recordCrash({ startError: err instanceof Error ? err.message : String(err) })
      if (this.opts.cc5BridgePort) await this.opts.cc5BridgePort.close()
      throw err
    }

    } finally {
      if (!restoreSocketTransferred && generationRestoreSocket) {
        if (this.transcriptRestoreSocket === generationRestoreSocket) this.transcriptRestoreSocket = null
        await generationRestoreSocket.close().catch(() => {})
      }
    }
}

  /**
   * Bump the crash counter and compute the next backoff window.
   * Called from the exit handler (crashed=true) and the start() catch block.
   *
   * Backoff = BASE * 2^(n-1), clamped to MAX. First crash → 500ms, second →
   * 1s, third → 2s, … up to 30s. Counters reset on graceful shutdown (see
   * exit handler) or when the previous run was stable for STABLE_UPTIME_MS.
   */
  private _recordCrash(
    detail: { code?: number | null; signal?: NodeJS.Signals | null; startError?: string } = {},
  ): void {
    const tracker = {
      consecutiveCrashes: this._consecutiveCrashes,
      backoffUntil: this._backoffUntil,
      lastStartAt: this._lastStartAt,
    }
    const { consecutiveCrashes, backoffMs } = advanceCrashBackoffState(tracker, Date.now(), {
      baseMs: RUNNER_BACKOFF_BASE_MS,
      maxMs: RUNNER_BACKOFF_MAX_MS,
      stableUptimeMs: RUNNER_STABLE_UPTIME_MS,
    })
    this._consecutiveCrashes = tracker.consecutiveCrashes
    this._backoffUntil = tracker.backoffUntil
    this._lastStartAt = tracker.lastStartAt
    runnerLog.warn('ccb.crash — scheduling exponential backoff', {
      sessionKey: this.opts.sessionKey,
      consecutiveCrashes,
      backoffMs,
      ...(detail.code !== undefined ? { exitCode: detail.code } : {}),
      ...(detail.signal ? { signal: detail.signal } : {}),
      ...(detail.startError ? { startError: redactCrashStderrTail(detail.startError).slice(0, 500) } : {}),
      ...(this.stderrTail ? { stderrTail: redactCrashStderrTail(this.stderrTail) } : {}),
    })
  }

  private handleStdout(chunk: string, timing = this.processTiming): void {
    this.lastActivityAt = Date.now()
    if (this._promptFreezeActive && this.lastActivityAt - this._promptFreezeTouchedAt >= PROMPT_FREEZE_TOUCH_MS) {
      this._promptFreezeTouchedAt = this.lastActivityAt
      touchFrozenPrompt(storagePaths.home, this.opts.sessionKey, this.lastActivityAt)
    }

    const extracted = extractNewlineDelimitedLines(this.stdoutBuf, chunk)
    this.stdoutBuf = extracted.remainingBuf

    for (const trimmed of extracted.lines) {
      try {
        const msg = JSON.parse(trimmed) as SdkMessage
        if (msg.type === 'system' && (msg as { subtype?: string }).subtype === 'init') {
          timing?.once('sdk_init_received')
        }
        if ((msg as { type?: string }).type === '_oc_telemetry') {
          const telemetryMsg = msg as SdkMessage & {
            type: '_oc_telemetry'
            session_id?: string
          }
          if (typeof telemetryMsg.session_id !== 'string' || telemetryMsg.session_id.length === 0) {
            this.missingSessionIdCount++
          } else {
            this.emit('telemetry', telemetryMsg)
          }
        } else {
          if (this.opts.harness === 'official-cc' && _isOfficialClaudeAbortResult(msg) && !this.opts.cc5BridgePort) {
            this.officialAbortResultObserved = true
            this.retireOfficialAbortedProcess()
          }
          if (msg.session_id && msg.session_id !== this.currentSessionId) {
            this.currentSessionId = msg.session_id
            this.emit('session_id', this.currentSessionId)
          }
          this.emit('message', msg)
        }
      } catch (err) {
        this.emit('parse_error', { line: trimmed, err })
      }
    }
  }

  /**
   * Called when non-user-visible stderr accumulates beyond its line guard.
   * Emits an `overflow` event with details and kills the subprocess group.
   * Idempotent — a second trigger during the same kill window is a no-op.
   */
  private handleStderrOverflow(size: number): void {
    if (this.overflowKilled || this.closed) return
    this.overflowKilled = true
    const proc = this.proc
    const pid = proc?.pid
    const info = { stream: 'stderr' as const, size, cap: MAX_STDERR_BUF_BYTES, pid, sessionKey: this.opts.sessionKey }
    runnerLog.error('ccb.stderr_overflow — force-killing subprocess', info)
    this.emit('overflow', info)
    // Trigger an exit path: force-kill the process group so MCP children die too.
    try {
      if (proc) {
        killRunnerProcessGroup(proc, 'SIGKILL')
      }
    } catch (err) {
      runnerLog.warn('overflow kill failed', { sessionKey: this.opts.sessionKey }, err)
    }
  }

  // 发送一条 user message。CCB stream-json 输入格式:每行一个 SDK user message JSON
  // content 可以是单个字符串(全文本),也可以是完整的 Anthropic content block 数组(支持图片/多模态)
  //
  // PR2 v1.0.66 — `_requestId` 形参为兼容 sessionManager.submit 的统一签名而存在
  // (CodexAppServerRunner 才真用)。CCB 路径不消费,纯 noop;打前缀下划线表明
  // 参数有意忽略,不报 unused warning。
  //
  // 模型权威批次 §4 —— **每个 turn 先写 `update_environment_variables`,再写 user message**:
  //   · 同一条 stdin、按行顺序处理 ⇒ 本 turn 的第一个 `/v1/messages` 必带本 turn 的凭据 header;
  //   · CCB 每请求现读该 env ⇒ turn 内的重试 / 工具循环 / compact 全部复用同一张 lease,
  //     不需要每请求重签;
  //   · 无凭据的 turn 写**空串**清位 —— 上一 turn 的 envelope 绝不允许泄漏到下一 turn。
  // 凭据解析失败(header 值非法 / 本地 catalog 取不到)→ **不发本 turn**(fail-closed)。
  async submit(
    userTextOrBlocks: string | Array<{ type: string; [key: string]: unknown }>,
    _requestId?: string,
    authority?: TurnModelAuthority,
    turnKey?: string,
    traceId?: string | null,
  ): Promise<void> {
    const turnTraceId = traceId === null ? undefined : traceId ?? this.opts.traceId
    const turnTiming = new PassiveStageTiming({ engine: 'ccb', traceId: turnTraceId,
      sessionKey: this.opts.sessionKey, model: this.opts.model },
      (fields) => runnerLog.info('engine_submit_timing', { ...fields, generation: this.spawnGeneration }))
    turnTiming.once('submit_received')
    // 先解析 + 校验凭据:抛在这里 = 一行都没写 = 本 turn 没发出去(fail-closed)。
    // 也保证下方两次 write 之间**没有 await**(不给交叠 turn 插队的窗口)。
    const runtime = await resolveTurnRuntime(
      authority,
      this.opts.model,
      process.env,
      this.opts.authorityEngine ?? 'ccb',
    )
    turnTiming.once('runtime_resolved')
    if (this.opts.cc5BridgePort) {
      if (!authority || !turnKey
        || runtime.descriptor?.canonicalModel !== this.opts.cc5BridgePort.canonicalModel
        || !runtime.descriptor.executionBackend
        || !sameRemoteExecutionBackend(runtime.descriptor.executionBackend, this.opts.executionBackend)
        || typeof userTextOrBlocks !== 'string' || this.readOnlyTurn || this.consultTurnBinding) {
        throw new Error('CC5_TEST_AUTHORITY_REQUIRED')
      }
      this.pinBoxNativeHarness(runtime.descriptor)
    } else this.pinBoxNativeHarness(runtime.descriptor)
    if (isCcbAdvisorHermeticProfile(this.opts)) {
      await assertCcbAdvisorCatalogLock({
        lock: this.opts.advisorExecutionLock,
        model: this.opts.model,
      })
    }
    if (
      this.proc &&
      shouldRecycleForVisionCapability(this.spawnedExecutionDescriptor, runtime.descriptor)
    ) {
      // vision 决定 spawn-time prompt/upload fallback；长驻进程不能只靠 stdin env 热改。
      await this.shutdown({ suppressExit: true })
    }
    const assistantOrchestrator = isRegisteredAssistantOrchestrator(this.opts.sessionKey)
    if (
      this.proc &&
      this.spawnedAssistantOrchestrator !== null &&
      this.spawnedAssistantOrchestrator !== assistantOrchestrator
    ) {
      await this.shutdown({ suppressExit: true })
    }
    if (this.pendingConsultRespawn) {
      this.pendingConsultRespawn = false
      await this.shutdown({ suppressExit: true })
    }
    this.currentExecutionDescriptor = runtime.descriptor
    this.currentExecutionDescriptorEnv = runtime.descriptor
      ? JSON.stringify(runtime.descriptor)
      : ''
    const harness = resolveCcbHarness(this.opts.harness)
    const officialCcProxyLane = _officialCcProxyLane({
      harness,
      authorityEngine: this.opts.authorityEngine,
      boxResidentCc: this.opts.boxResidentCc === true,
    })
    if (officialCcProxyLane) {
      const spawnEnv = buildOfficialCcProxySpawnEnv({
        headers: runtime.headers,
        usageAttribution: this.opts.usageAttribution,
        turnKey,
        executionDescriptorEnv: this.currentExecutionDescriptorEnv,
      })
      const fingerprint = officialCcProxySpawnFingerprint(spawnEnv, this.opts.traceId)
      if (this.proc && this.spawnedOfficialHeaderFingerprint !== fingerprint) {
        await this.shutdown({ suppressExit: true })
      }
      this.pendingOfficialSpawnEnv = spawnEnv
    }
    this.currentTurnHeaders = runtime.headers
    const envUpdateVars = buildCcbTurnStdinEnvUpdateVars({
      harness,
      headers: runtime.headers,
      opts: this.opts,
      turnKey,
      currentExecutionDescriptorEnv: this.currentExecutionDescriptorEnv,
    })

    turnTiming.once('recycle_complete')
    // Admission durably reserves and marks possible remote effects BEFORE any
    // local bridge /session/open can launch the native TUI.
    if (this.opts.cc5BridgePort) {
      try {
        await this.opts.cc5BridgePort.admit({ authority: authority!, turnKey: turnKey!, model: this.opts.model! })
      } catch (err) {
        await this.shutdown()
        throw err
      }
    }
    if (!this.proc) await this.start()
    turnTiming.once('process_available')
    if (!this.proc) throw new Error('failed to start agent subprocess')
    if (!this.opts.cc5BridgePort) { this.refreshDelegateContext(turnTraceId); await this.refreshTurnBrokerHook() }
    const envUpdateLine = envUpdateVars
      ? _buildUpdateEnvStdinLine({
          ...envUpdateVars,
          ..._buildAnthropicCustomHeadersEnv(runtime.headers, this.egressTraceId()),
        })
      : null
    const content = ccbStdinUserContent(userTextOrBlocks)
    const userMsg = {
      type: 'user',
      message: {
        role: 'user',
        content,
      },
    }
    // Writable.write 的失败大多经 callback 异步报告，try/catch 只能抓同步 throw。
    // CCB 两行逐一等 callback。Official CC 2.1.259 does not implement CCB's
    // private update_environment_variables control line; its only allowed
    // deployment is the credential-bound Cursor loopback relay, which does not
    // consume the authority headers. We still resolved runtime above on every
    // turn (fail-closed), but do not pretend descriptor/headers/attribution are
    // hot-updated in the stock process.
    if (envUpdateLine) await this.writeTurnLineOrDestroy(envUpdateLine, 'authority_env')
    await this.writeTurnLineOrDestroy(`${JSON.stringify(userMsg)}\n`, 'user_message')
    turnTiming.once('user_stdin_written')
  }

  /**
   * Replace only the current turn's rolling lease while CCB is running.
   * StructuredIO applies update_environment_variables concurrently with a
   * live query and every subsequent `/v1/messages` call reads the new header.
   */
  async updateTurnLease(leaseEnvelope: string): Promise<void> {
    if (this.opts.cc5BridgePort) {
      await this.opts.cc5BridgePort.renew(leaseEnvelope)
      return
    }
    if (resolveCcbHarness(this.opts.harness) === 'official-cc') {
      if (
        this.opts.authorityEngine === 'cursor'
        && this.opts.providerEnvOverride
        && isOfficialClaudeCursorSandLoopbackEnv(this.opts.providerEnvOverride)
      ) {
        // CcbAdapter still renews the master lease to prove control-plane
        // liveness. The stock CLI cannot hot-apply env changes, and the bound
        // loopback Cursor relay does not consume this header, so there is no
        // subprocess write in this narrowly-scoped lane.
        void leaseEnvelope
        this.refreshRollingDelegateContext()
        return
      }
      if (this.opts.authorityEngine === 'cursor') {
        throw new Error('OFFICIAL_CC_LEASE_NOOP_OUTSIDE_CURSOR_SAND')
      }
      if (this.opts.boxResidentCc) {
        // The box CLI never sees these headers. Marking the process stale here
        // would only make the next turn kill a healthy box process.
        void leaseEnvelope
        this.refreshRollingDelegateContext()
        return
      }
      // engine=ccb official-cc: stock CLI cannot hot-apply. Stash the renewed
      // bundle and invalidate the spawn fingerprint so the next submit recycles.
      // Box keeps the same-turn authority; every other turn stays lease-only.
      const renewed = renewTurnHeaderBundle(this.currentTurnHeaders, leaseEnvelope)
      this.currentTurnHeaders = renewed
      const headerEnv = _buildAnthropicCustomHeadersEnv(renewed)
      this.pendingOfficialSpawnEnv = {
        ...(this.pendingOfficialSpawnEnv ?? {}),
        ...headerEnv,
      }
      this.spawnedOfficialHeaderFingerprint = undefined
      this.refreshRollingDelegateContext()
      return
    }
    const renewed = renewTurnHeaderBundle(this.currentTurnHeaders, leaseEnvelope)
    this.currentTurnHeaders = renewed
    const envUpdateLine = _buildUpdateEnvStdinLine(
      _buildAnthropicCustomHeadersEnv(renewed, this.egressTraceId()),
    )
    if (!this.proc) throw new Error('cannot renew turn lease without a running CCB subprocess')
    await this.writeTurnLineOrDestroy(envUpdateLine, 'authority_env')
    this.refreshRollingDelegateContext()
  }

  /** The turn trace for CCB's egress requests (OCV5-570), or undefined when CCB's upstream is not egress. */
  private egressTraceId(): string | undefined {
    return this.spawnedUpstreamIsEgress ? this.opts.traceId : undefined
  }

  private async writeTurnLineOrDestroy(
    line: string,
    phase: 'authority_env' | 'user_message',
  ): Promise<void> {
    await writeTurnStdinLineOrDestroy({
      proc: this.proc,
      line,
      phase,
      sessionKey: this.opts.sessionKey,
      onWriteErrorLog: (msg, fields, err) => runnerLog.error(msg, fields, err),
    })
  }

  async writeDelegateUserMessage(
    content: string,
  ): Promise<{ ok: boolean; processAlive: boolean; unknown?: boolean }> {
    if (this.opts.cc5BridgePort) return { ok: false, processAlive: this.isRunning }
    return writeInlineDelegateUserMessage({
      proc: this.proc,
      getCurrentProc: () => this.proc,
      isClosed: () => this.closed,
      content,
    })
  }

  private isInlinePushProcLive(proc: ChildProcessWithoutNullStreams | null): boolean {
    return isLiveInlinePushProcess(proc, this.proc, this.closed)
  }

  // ─── Build per-session learning-loop context files ───
  /** Shared container-only tool context. This does not spawn a model or contact the remote node.
   * Keep it alive until the host's process group has a verified stop proof. */
  async prepareRemoteToolContext(remoteOpts?: { supportsVision?: boolean; promptOnly?: boolean }): Promise<{
    learning: LearningContextPaths
    profile: {
      cwd: string
      mcpConfigPath: string | null
      settingsPath: string | null
      disallowedTools: string[]
    }
    env: Record<string, string>
    refreshMcpCaller: (traceId?: string) => void
    refreshBrokerHook?: (opts?: { readonly force?: boolean; readonly readOnly?: boolean }) => Promise<void>
    revokeBrokerHook?: () => void
    cleanup: () => void
  }> {
    const prevDescriptor = this.currentExecutionDescriptor
    if (remoteOpts?.supportsVision !== undefined) {
      this.currentExecutionDescriptor = {
        ...(prevDescriptor ?? ({} as CcbExecutionDescriptor)),
        supportsVision: remoteOpts.supportsVision,
      }
    }
    const promptOnly = Boolean(remoteOpts?.promptOnly)
    let learning: LearningContextPaths
    try {
      learning = await this.buildLearningContext(null, true, promptOnly)
    } finally {
      if (remoteOpts?.supportsVision !== undefined) {
        this.currentExecutionDescriptor = prevDescriptor
      }
    }
    if (promptOnly) {
      return {
        learning,
        profile: {
          cwd: learning.workingDir ?? this.opts.agentBaseDir,
          mcpConfigPath: learning.mcpConfigFile ?? null,
          settingsPath: null,
          disallowedTools: [...CCB_LANE_DISALLOWED_TOOLS],
        },
        env: {},
        refreshMcpCaller: (traceId?: string) => this.refreshDelegateContext(traceId),
        cleanup: () => this.cleanupSessionDir(),
      }
    }
    if (!learning.mcpConfigFile || !learning.settingsFile) {
      this.cleanupSessionDir()
      throw new Error('CC5_TOOL_CONTEXT_UNAVAILABLE')
    }
    const { env: laneEnv, profile } = buildRemoteToolLaneEnv({
      opts: this.opts,
      workingDir: learning.workingDir ?? this.opts.agentBaseDir,
      mcpConfigFile: learning.mcpConfigFile,
      settingsFile: learning.settingsFile,
      disallowedTools: CCB_LANE_DISALLOWED_TOOLS,
    })
    return {
      learning,
      profile,
      env: laneEnv,
      refreshMcpCaller: (traceId?: string) => this.refreshDelegateContext(traceId),
      refreshBrokerHook: (opts?: { readonly force?: boolean; readonly readOnly?: boolean }) =>
        this.refreshRemoteTurnBrokerHook(opts),
      revokeBrokerHook: () => this.revokeTurnBrokerHook(),
      cleanup: () => this.cleanupSessionDir(),
    }
  }

  private async buildLearningContext(
    repoSnapshot: RepoSnapshot | null = null,
    toolOnly = false,
    promptOnly = false,
  ): Promise<LearningContextPaths> {
    const out: LearningContextPaths = {}
    this.cleanupSessionDir()
    const safeDirName = this.opts.sessionKey.replace(/[^a-zA-Z0-9_-]/g, '_')
    const sessionDir = mkdtempSync(resolve(tmpdir(), `openclaude-${safeDirName}-`))
    this.sessionDir = sessionDir
    this._ccbContextFreezeFile = ''
    this._promptFreezeActive = false

    if (this.opts.hermeticNoTools) {
      const hermetic = buildHermeticNoToolsContext({
        sessionDir,
        isAdvisorHermetic: isCcbAdvisorHermeticProfile(this.opts),
      })
      this.advisorHomeDir = hermetic.advisorHomeDir
      this.advisorConfigDir = hermetic.advisorConfigDir
      return hermetic.result
    }

    const assistantOrchestrator = isRegisteredAssistantOrchestrator(this.opts.sessionKey)
    const effectiveProvider = this.opts.agentProvider ?? this.opts.config.provider
    const { allowedMcpIds, configuredTools } = collectConfiguredMcpTools({
      config: this.opts.config,
      effectiveProvider,
      agentToolsets: this.opts.agentToolsets,
      agentMcpServers: this.opts.agentMcpServers,
      readOnly: this.readOnlyTurn,
      assistantOrchestrator,
    })

    // Built-in openclaude-memory launch resolved once before prompt projection.
    let mcpLaunch: ReturnType<typeof resolveMcpMemoryLaunch> = null
    try {
      mcpLaunch = resolveMcpMemoryLaunch(this.opts.config.auth.claudeCodePath, {
        fallback: toolOnly ? 'node-tsx' : 'npx-tsx',
      })
    } catch (err) {
      runnerLog.warn(
        'failed to resolve built-in mcp-memory launch',
        { sessionKey: this.opts.sessionKey, agentId: this.opts.agentId },
        err,
      )
    }
    const projectedMcpTools = projectCcbMcpAvailability({
      readOnly: this.readOnlyTurn,
      assistantOrchestrator,
      configuredTools,
      mcpLaunch,
      skillEvalMode: this.opts.skillEvalMode,
      skillTrainRunId: this.opts.skillTrainRunId,
      projectSearchEnabled: isProjectSearchEnabled(process.env),
    })

    const privacyEpoch = this._startEpoch
    this._promptIntelligentUi = undefined
    this._promptPolicyFingerprint = undefined
    let resolvedWorkspaceCwd = this.opts.agentBaseDir
    const harness = resolveCcbHarness(this.opts.harness)
    try {
      const promptResult = await buildPromptContext({
        promptPolicy: this.promptPolicy,
        agentId: this.opts.agentId,
        sessionKey: this.opts.sessionKey,
        persona: this.opts.persona,
        identityCompat: this.opts.identityCompat?.assets,
        provider: effectiveProvider === 'claude-subscription' ? 'claude-subscription' : 'ccb',
        model: this.opts.model,
        modelSupportsVision: this.currentExecutionDescriptor?.supportsVision,
        availableMcpTools: projectedMcpTools,
        effortLevel: this.opts.effortLevel,
        repoSnapshot,
        skillEvalExclude: this.opts.skillEvalExclude,
        skillEvalDraft: this.opts.skillEvalDraft,
        sessionId: this.opts.sessionId,
        projectId: this.opts.projectId,
        cacheLayout: usesStaticFirstPromptLayout(harness, this.opts.boxResidentCc)
          ? 'static-first'
          : 'legacy',
      })
      const finalized = await finalizeExtraPromptArtifact({
        sessionDir,
        opts: this.opts,
        effectiveProvider,
        harness,
        projectedMcpTools,
        repoSnapshot,
        modelSupportsVision: this.currentExecutionDescriptor?.supportsVision,
        platformGoal: this.platformGoal,
        promptResult,
        log: runnerLog,
      })
      resolvedWorkspaceCwd = finalized.workingDir
      this.lastWorkspaceCwd = finalized.workingDir
      this._ccbContextFreezeFile = finalized.freeze.ccbContextFreezeFile
      this._promptFreezeActive = finalized.freeze.promptFreezeActive
      this._promptFreezeTouchedAt = finalized.freeze.promptFreezeTouchedAt
      if (finalized.extraPromptFile) out.extraPromptFile = finalized.extraPromptFile
      if (this.promptPolicy && privacyEpoch !== this._startEpoch) {
        throw new Error('PROMPT_PRIVACY_SPAWN_STALE')
      }
      this._promptIntelligentUi = promptResult.intelligentUi ?? false
      this._promptPolicyFingerprint = promptResult.promptPolicyFingerprint
    } catch (err) {
      if (this.opts.identityCompat?.assets || this.promptPolicy) throw err
      runnerLog.warn(
        'failed to build extra prompt',
        { sessionKey: this.opts.sessionKey, agentId: this.opts.agentId },
        err,
      )
    }

    try {
      const mcpWritten = writeLearningMcpConfig({
        sessionDir,
        opts: this.opts,
        effectiveProvider,
        allowedMcpIds,
        mcpLaunch,
        readOnly: this.readOnlyTurn,
        assistantOrchestrator,
        toolOnly,
        engineEnv: { OPENCLAUDE_ENGINE: 'ccb' },
        log: runnerLog,
      })
      if (mcpWritten.delegateContextFile) this.delegateContextFile = mcpWritten.delegateContextFile
      if (mcpWritten.mcpConfigFile) out.mcpConfigFile = mcpWritten.mcpConfigFile
    } catch (err) {
      if (this.readOnlyTurn) throw err
      runnerLog.warn(
        'failed to write mcp config',
        { sessionKey: this.opts.sessionKey, agentId: this.opts.agentId },
        err,
      )
    }
    if (promptOnly) {
      return out
    }
    const settingsFile = await this.setupInitialBrokerHookAndSettings(sessionDir, resolvedWorkspaceCwd)
    if (settingsFile) out.settingsFile = settingsFile
    return out
  }

  private async setupInitialBrokerHookAndSettings(
    sessionDir: string,
    workspaceCwd: string,
  ): Promise<string | undefined> {
    const res = await setupCcbBrokerHookAndSettings({
      sessionDir,
      sessionKey: this.opts.sessionKey,
      agentId: this.opts.agentId,
      getGatewayPort: () => this.opts.config.gateway.port,
      readOnly: this.readOnlyTurn,
      hermeticNoTools: Boolean(this.opts.hermeticNoTools),
      workspaceCwd,
      prevSlotPath: this.brokerHookSlotPath,
      revokePrev: () => this.revokeTurnBrokerHook(),
      buildSessionSettings: buildCcbSessionSettings,
      log: runnerLog,
    })
    this.revokeBrokerHook = res.revoke
    this.brokerHookSlotPath = res.slotPath
    this.brokerHookTurnFresh = res.fresh
    return res.settingsFile
  }

  private async refreshRemoteTurnBrokerHook(opts?: {
    readonly force?: boolean
    readonly readOnly?: boolean
  }): Promise<void> {
    if (opts?.readOnly !== undefined && opts.readOnly !== this.readOnlyTurn) {
      this.readOnlyTurn = opts.readOnly
      this.brokerHookTurnFresh = false
    }
    if (opts?.force) {
      this.brokerHookTurnFresh = false
    }
    await this.refreshTurnBrokerHook()
  }

  private async refreshTurnBrokerHook(): Promise<void> {
    if (this.brokerHookTurnFresh) {
      this.brokerHookTurnFresh = false
      return
    }
    const prevRevoke = this.revokeBrokerHook
    this.revokeBrokerHook = null
    this.brokerHookTurnFresh = false
    const res = await refreshCcbBrokerHookSettings({
      sessionDir: this.sessionDir,
      sessionKey: this.opts.sessionKey,
      getGatewayPort: () => this.opts.config.gateway.port,
      readOnly: this.readOnlyTurn,
      hermeticNoTools: Boolean(this.opts.hermeticNoTools),
      workspaceCwd: this.lastWorkspaceCwd ?? this.opts.agentBaseDir,
      slotPath: this.brokerHookSlotPath,
      prevRevoke,
      revokeAll: () => this.revokeTurnBrokerHook(),
      buildSessionSettings: buildCcbSessionSettings,
    })
    this.revokeBrokerHook = res.revoke
    this.brokerHookSlotPath = res.slotPath
  }
  revokeTurnBrokerHook(): void { this.revokeBrokerHook?.(); this.revokeBrokerHook = null; this.brokerHookTurnFresh = false }

  sendPermissionResponse(requestId: string, response: PermissionResponse): boolean {
    return writeControlPermissionResponse(this.proc, requestId, response)
  }

  getTelemetryDiagnostics(): { missingSessionIdCount: number } {
    return { missingSessionIdCount: this.missingSessionIdCount }
  }

  interrupt(): boolean {
    if (this.opts.cc5BridgePort?.interrupt) {
      void this.opts.cc5BridgePort.interrupt().catch(() => {})
      return true
    }
    return writeControlInterruptRequest(this.proc)
  }

  /**
   * Official Claude Code (`official-cc` harness) answers a cooperative Stop
   * with one `aborted_streaming` result and then exits 1 on its own a few
   * seconds later. Between those two points the process is still alive, so a
   * follow-up submit() would happily write into it and then observe the
   * exit(1) as a RUNNER_CRASHED terminal for the new turn.
   *
   * Detach the current process generation right away: `this.proc` is dropped
   * so `isRunning` reports false and the next submit() spawns a fresh CLI
   * (--resume keeps the transcript). The old process keeps its stdout listener
   * (identity-guarded) and gets its own bounded reaper so a CLI that never
   * exits cannot leak. The trailing exit is already classified as an expected
   * recycle by `_isExpectedOfficialClaudeAbortExit`; because `this.proc` no
   * longer points at it, that exit is also not forwarded as a runner 'exit'.
   */
  private retireOfficialAbortedProcess(): void {
    const proc = this.proc
    if (!proc) return
    runnerLog.info('official-cc abort result observed; retiring process generation', {
      sessionKey: this.opts.sessionKey,
      pid: proc.pid,
    })
    // The exit handler and the stdout-close handler both bail on
    // `this.proc !== proc`; the stdout-close handler still resolves the drain
    // barrier captured for this generation.
    this.proc = null
    this.spawnedExecutionDescriptor = undefined
    this._boundRepoBinding = null
    this.closed = true
    try { proc.stdin.end() } catch {}
    const reaper = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        runnerLog.warn('official-cc did not exit after abort result; killing process group', {
          sessionKey: this.opts.sessionKey,
          pid: proc.pid,
        })
        killRunnerProcessGroup(proc, 'SIGKILL')
      }
    }, runnerShutdownTimeoutMs(
      'OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS',
      RUNNER_SHUTDOWN_GRACE_DEFAULT_MS,
    ))
    reaper.unref?.()
    proc.once('exit', () => clearTimeout(reaper))
  }

  private cleanupSessionDir(): void {
    this.revokeTurnBrokerHook(); this.brokerHookSlotPath = null
    if (this.sessionDir) { try { rmSync(this.sessionDir, { recursive: true, force: true }) } catch {}; this.sessionDir = null; this.advisorHomeDir = null; this.advisorConfigDir = null }
    this.delegateContextFile = null; this.delegateContextTraceId = undefined
  }

  private consultTurnBinding:
    | { turnKey: string; turnIndex: number; configVersion: string }
    | undefined
  private pendingConsultRespawn = false
  private readOnlyTurn = false
  private maxTurns: number | undefined

  /** Tool schemas and MCP children are spawn-scoped. Recycle on both edges. */
  setReadOnly(readOnly: boolean): void {
    if (readOnly !== this.readOnlyTurn && this.proc) this.pendingConsultRespawn = true
    this.readOnlyTurn = readOnly
  }

  /** CLI `--max-turns` is spawn-scoped. Recycle if changed on an active subprocess. */
  setMaxTurns(maxTurns: number | undefined): void {
    const normalized =
      typeof maxTurns === 'number' && Number.isFinite(maxTurns) && maxTurns > 0
        ? Math.max(1, Math.floor(maxTurns))
        : undefined
    if (normalized !== this.maxTurns && this.proc) this.pendingConsultRespawn = true
    this.maxTurns = normalized
  }

  get maxTurnsLimit(): number | undefined {
    return this.maxTurns
  }

  private consultTurnReceipt: string | undefined

  setConsultTurn(
    binding: { turnKey: string; turnIndex: number; configVersion: string } | undefined,
  ): void {
    const prev = this.consultTurnBinding?.turnKey
    if (prev !== binding?.turnKey) this.consultTurnReceipt = undefined
    this.consultTurnBinding = binding
    if (binding && prev && prev !== binding.turnKey && this.proc) {
      this.pendingConsultRespawn = true
    }
  }

  private refreshRollingDelegateContext(): void {
    this.refreshDelegateContext(this.delegateContextTraceId)
  }

  /** Refresh caller binding at turn boundary or mid-turn lease renewal while preserving consult receipt. */
  private refreshDelegateContext(traceId?: string): void {
    this.delegateContextTraceId = traceId
    if (!this.delegateContextFile) return
    this.consultTurnReceipt = writeDelegateContextTokenFile({
      delegateContextFile: this.delegateContextFile,
      agentId: this.opts.agentId,
      sessionKey: this.opts.sessionKey,
      delegationDepth: this.opts.delegationDepth ?? 0,
      traceId,
      consult: this.consultTurnBinding,
      existingReceipt: this.consultTurnReceipt,
    })
  }

  /** Forward a fully-drained child exit only while that exact child still owns
   * runner state. Kept as one method so the late-exit race is directly
   * regression-testable without spawning a real CCB process. */
  private _forwardDrainedExitForProcess(
    proc: ChildProcessWithoutNullStreams,
    info: RunnerExitInfo,
  ): boolean {
    if (this.suppressedExitProcs.has(proc)) {
      this.suppressedExitProcs.delete(proc)
      if (this.proc === proc) this.proc = null
      return false
    }
    if (this.proc !== proc) {
      runnerLog.info('stale drained subprocess exit ignored', {
        sessionKey: this.opts.sessionKey,
        code: info.code,
        signal: info.signal,
      })
      return false
    }
    this.emit('exit', info)
    if (this.proc === proc) this.proc = null
    return true
  }

  async shutdown(opts?: { suppressExit?: boolean }): Promise<void> {
    this.currentTurnHeaders = undefined
    // Drop shared in-flight start so a hung preheat cannot be reused by submit().
    this._startEpoch += 1
    this._startPromise = null
    this.starting = false
    // Revoke first; remote proof and local shutdown proceed independently.
    let remoteStopFailure: unknown
    const remoteStop = this.opts.cc5BridgePort?.close().catch((error: unknown) => { remoteStopFailure = error })
    try {
    await (async () => {
    // Always clean up the session directory, even if there is no live process
    // (failed starts, already-exited runners, crash paths).
    if (!this.proc) {
      // Phase 5:无活进程,binding 也跟着清。否则 start 在 starting 中 throw 后留下
      // stale binding,下次 isRunning=false 但 binding 还在,sessionManager 决策表会读错。
      this._boundRepoBinding = null
      this.cleanupSessionDir()
      return
    }
    if (opts?.suppressExit === true) {
      this.suppressedExitProcs.add(this.proc)
    }
    this.shuttingDown = true
    // Who is recycling a live engine process is the single most useful fact
    // when a turn later terminates as `子进程被信号 SIGKILL 终止`; the caller
    // chain is otherwise invisible in production logs.
    runnerLog.info('subprocess shutdown requested', {
      sessionKey: this.opts.sessionKey,
      pid: this.proc.pid,
      harness: this.opts.harness ?? 'ccb',
      origin: _shutdownOriginFrames(new Error().stack),
    })
    const proc = this.proc
    const closed = await drainProcessGroupWithBoundedSigkill(proc)
    if (!closed) {
      runnerLog.error('subprocess close did not arrive after process-group SIGKILL', {
        sessionKey: this.opts.sessionKey,
        pid: proc.pid,
      })
      proc.once('close', () => {
        if (this.proc === proc) this.proc = null
        this.spawnedExecutionDescriptor = undefined
        this.spawnedOfficialHeaderFingerprint = undefined
        this.spawnedAssistantOrchestrator = null
        this.closed = true
        this.shuttingDown = false
        this._boundRepoBinding = null
        this.cleanupSessionDir()
      })
      return
    }
    if (this.proc === proc) this.proc = null
    this.spawnedExecutionDescriptor = undefined
    this.spawnedOfficialHeaderFingerprint = undefined
    this.spawnedAssistantOrchestrator = null
    this.closed = true
    this.shuttingDown = false
    // Phase 5:本进程已死,清掉 ready binding。下次 start() 会按当时 repo state 重新评估。
    this._boundRepoBinding = null
    this.cleanupSessionDir()
    })()
    } finally {
      await remoteStop
    }
    if (remoteStopFailure) throw new Error('CC5_REMOTE_STOP_UNPROVEN')
  }

  /** Capture-by-value barrier for the current process generation. */
  waitForOutputDrain(): Promise<void> {
    return this.outputDrainPromise
  }
}
