import type { GrokRouteOverride } from './routeOverrides.js'
import { freezeGrokExecutionDescriptor } from '@openclaude/protocol'
import { isV3ContainerRuntime } from '../hostStaticProviders.js'
import { systemHelpEnvironment } from '../contracts/engineSystemHelp.js'
import { PassiveStageTiming } from '../contracts/engineStageTiming.js'
import { identityCompatEnvironment, paths, type IdentityCompatRuntimeContext } from '@openclaude/storage'
/**
 * First-class adapter for xAI's official Grok CLI. The CLI runs once per turn
 * in headless streaming-json mode; subscription credentials never enter the
 * user container. Instead the master supplies an opaque, one-turn relay token.
 */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { synthesizeEmptyFailedToolPreview, type GoalStateSnapshot, type OutboundContentBlock } from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { ExecutionTarget } from '../remoteTarget.js'
import {
  observeForcedUnattendedPermissionMode,
  type EngineAdapter,
  type EngineCapabilities,
  type EngineTurnRun,
  type NativeModelHandoffArtifact,
  type PermissionModeDegradationNotice,
  type TurnParams,
} from './engineAdapter.js'
import type {
  EngineBillingEvent,
  EngineEvent,
  PartialSnapshot,
  PhantomSignals,
  SegmentRecord,
  TurnSummary,
  TurnToolEntry,
} from './engineEvents.js'
import { engineSessionId } from './engineSessionId.js'
import { ENGINE_IDLE_TIMEOUT_MS, pickTurnSilentBackstopMs } from './engineIdleTimeouts.js'
import { ModelProgressEmitter } from './modelProgressEmitter.js'
import { type EngineCreateOpts, registerEngine } from './registry.js'
import { BINARY_BLOCK_OMITTED_NOTICE, countBinaryInputBlocks, isBinaryInputBlock } from './promptInput.js'
import { buildCodexEnv } from './codexShared.js'
import { createLogger } from '../logger.js'
import { detachChildStdio, killProcessGroup, shutdownTimeoutMs, waitForCloseWithin } from '../processGroupShutdown.js'
import { grokProductToolInput, grokProductToolName, grokProductToolOutput } from './grokToolNormalize.js'
import { decideEngineCwd } from '../engineCwd.js'
import { persistRunContextSnapshot } from '../runContextPersist.js'
import { LocalTurnHints } from './localTurnHints.js'
import { buildPromptContext, memoryInstructionsFingerprint } from '../promptSlots.js'
import { GROK_PREAMBLE, prepareGrokHome, projectGrokPlatform } from './grokPlatform.js'
import {
  buildResumedEnvelopeInputsKey,
  clearResumedEnvelopeState,
  decideResumedEnvelopeElision,
  resumedEnvelopePreamble,
  writeResumedEnvelopeState,
} from './resumedEnvelopeDedup.js'
import { renderCcbGoalPrompt } from '../contracts/engineGoalPrompt.js'
import { bindRouteTrace } from '../relayTrace.js'
import {
  CREDIT_EXHAUSTED_DETAIL,
  runningCostFenForUsage,
  shouldAbortForCreditBudget,
} from '../creditExhaustion.js'

const log = createLogger({ module: 'grokAdapter' })

const GROK_SHUTDOWN_GRACE_DEFAULT_MS = 3_000
const GROK_SHUTDOWN_FINAL_DRAIN_DEFAULT_MS = 3_000
const GROK_UPSTREAM_MODEL = 'grok-4.7'
const GROK_FAST_UPSTREAM_MODEL = 'grok-4.7-build-fast'

function grokUpstreamModel(model: string | undefined): string {
  return model === 'grok-build-fast' ? GROK_FAST_UPSTREAM_MODEL : GROK_UPSTREAM_MODEL
}

/**
 * Fast 不和标准档共用 GROK_HOME。标准档的常驻 leader 会把 --model 当成
 * 切模型，而它内存里的清单要等自己刷新后才认得 grok-4.7-build-fast，
 * 在那之前固定回 unknown model id。独立 home 会自己拉一份模型清单再启动。
 */
function grokRuntimeHome(baseHome: string, model: string | undefined): string {
  if (model !== 'grok-build-fast') return baseHome
  const home = join(baseHome, 'fast')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const config = join(baseHome, 'config.toml')
  if (existsSync(config)) {
    const target = join(home, 'config.toml')
    writeFileSync(target, readFileSync(config), { mode: 0o600 })
    chmodSync(target, 0o600)
  }
  return home
}

function seedFastCatalog(baseHome: string, fastHome: string, listUrl: string | undefined): void {
  const src = join(baseHome, 'models_cache.json')
  const dest = join(fastHome, 'models_cache.json')
  if (!existsSync(src) || existsSync(dest)) return
  let parsed: {
    models?: Record<string, { info?: { base_url?: string }; api_key?: string | null }>
    origin?: string
    fetched_at?: string
  }
  try {
    parsed = JSON.parse(readFileSync(src, 'utf8')) as typeof parsed
  } catch {
    return
  }
  if (!parsed.models?.[GROK_FAST_UPSTREAM_MODEL]) return
  const base = listUrl?.replace(/\/models$/, '')
  if (listUrl) parsed.origin = listUrl
  parsed.fetched_at = new Date().toISOString()
  for (const entry of Object.values(parsed.models)) {
    if (!entry) continue
    entry.api_key = null
    if (base && entry.info) entry.info.base_url = base
  }
  writeFileSync(dest, JSON.stringify(parsed), { mode: 0o600 })
  chmodSync(dest, 0o600)
}

function ensureFastCatalog(bin: string, env: NodeJS.ProcessEnv, fastHome: string): void {
  const dest = join(fastHome, 'models_cache.json')
  if (existsSync(dest)) {
    try {
      const parsed = JSON.parse(readFileSync(dest, 'utf8')) as { models?: Record<string, unknown> }
      if (parsed.models?.[GROK_FAST_UPSTREAM_MODEL]) return
    } catch {
      // Fall through and ask the CLI to fetch.
    }
  }
  try {
    spawnSync(bin, ['models'], { env, timeout: 8_000, stdio: 'ignore' })
  } catch {
    // The turn reports the model error if the catalog is still empty.
  }
}
const ROUTE_TOKEN_RE = /^[0-9a-f]{64}$/
const PROCESS_KEEPALIVE_INTERVAL_DEFAULT_MS = 30_000
const PROCESS_KEEPALIVE_INTERVAL_MIN_MS = 5_000
const PROCESS_KEEPALIVE_INTERVAL_MAX_MS = 120_000
// Liveness adds its ordinary idle window after the last heartbeat. Cap the
// synthetic portion so that both together fit inside the silence budget.
const PID_GRACE_MS = Math.max(0, pickTurnSilentBackstopMs('grok') - ENGINE_IDLE_TIMEOUT_MS.grok)
const FIRST_STDOUT_DEFAULT_MS = 90_000
const FIRST_STDOUT_MIN_MS = 20
const FIRST_STDOUT_MAX_MS = 600_000

type GrokProcessKeepaliveTestHooks = {
  intervalMs?: number
  firstStdoutMs?: number
}

interface GrokLaunchSpec {
  cwd: string
  readOnlyWorkspaceCwd?: string
  env: NodeJS.ProcessEnv
  bin: string
  promptFile: string
}

let processKeepaliveTestHooks: GrokProcessKeepaliveTestHooks | null = null

function parseProcessKeepaliveIntervalMs(): number {
  const raw = process.env.OPENCLAUDE_GROK_PROCESS_KEEPALIVE_MS
  if (!raw) return PROCESS_KEEPALIVE_INTERVAL_DEFAULT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return PROCESS_KEEPALIVE_INTERVAL_DEFAULT_MS
  return Math.min(
    PROCESS_KEEPALIVE_INTERVAL_MAX_MS,
    Math.max(PROCESS_KEEPALIVE_INTERVAL_MIN_MS, Math.floor(parsed)),
  )
}

function resolvedProcessKeepaliveIntervalMs(): number {
  return processKeepaliveTestHooks?.intervalMs ?? parseProcessKeepaliveIntervalMs()
}

function parseFirstStdoutMs(): number {
  const raw = process.env.OPENCLAUDE_GROK_FIRST_STDOUT_MS
  if (!raw) return FIRST_STDOUT_DEFAULT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return FIRST_STDOUT_DEFAULT_MS
  return Math.min(FIRST_STDOUT_MAX_MS, Math.max(FIRST_STDOUT_MIN_MS, Math.floor(parsed)))
}

function resolvedFirstStdoutMs(): number {
  return processKeepaliveTestHooks?.firstStdoutMs ?? parseFirstStdoutMs()
}

function isPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const GROK_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const GROK_CHECKPOINT_MAX_BYTES = 32 * 1024 * 1024
const GROK_SUMMARY_PREFIX = 'This session is being continued from a previous conversation'

function findNativeSummaryCarrier(value: unknown, depth = 0): string | null {
  if (depth > 16) return null
  if (typeof value === 'string') {
    const text = value.trim()
    return text.startsWith(GROK_SUMMARY_PREFIX) ? text : null
  }
  if (Array.isArray(value)) {
    for (let index = value.length - 1; index >= 0; index -= 1) {
      const found = findNativeSummaryCarrier(value[index], depth + 1)
      if (found) return found
    }
    return null
  }
  if (!value || typeof value !== 'object') return null
  for (const child of Object.values(value as Record<string, unknown>)) {
    const found = findNativeSummaryCarrier(child, depth + 1)
    if (found) return found
  }
  return null
}

export async function readLatestGrokNativeHandoff(
  grokHome: string,
  sessionId: string,
  compactStartedAt: number,
): Promise<NativeModelHandoffArtifact> {
  if (!GROK_SESSION_ID_RE.test(sessionId)) throw new Error('GROK_COMPACTION_SESSION_INVALID')
  const sessionsRoot = realpathSync(join(grokHome, 'sessions'))
  let latest: { mtimeMs: number; summaryText: string } | null = null
  for (const group of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!group.isDirectory() || group.isSymbolicLink()) continue
    const checkpointDir = resolve(sessionsRoot, group.name, sessionId, 'compaction_checkpoints')
    if (!checkpointDir.startsWith(`${sessionsRoot}/`) || !existsSync(checkpointDir)) continue
    const canonicalDir = realpathSync(checkpointDir)
    if (canonicalDir !== checkpointDir) continue
    for (const entry of readdirSync(canonicalDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.json')) continue
      const file = resolve(canonicalDir, entry.name)
      const info = lstatSync(file)
      if (!info.isFile() || info.isSymbolicLink() || info.size > GROK_CHECKPOINT_MAX_BYTES) continue
      if (info.mtimeMs + 5_000 < compactStartedAt) continue
      let parsed: unknown
      try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { continue }
      const row = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
      if (!row || row.schema_version !== 1 || !Array.isArray(row.compacted_history)) continue
      const summaryText = findNativeSummaryCarrier(row.compacted_history)
      if (!summaryText) continue
      if (!latest || info.mtimeMs >= latest.mtimeMs) latest = { mtimeMs: info.mtimeMs, summaryText }
    }
  }
  if (!latest) throw new Error('GROK_NATIVE_COMPACTION_NOT_EXPORTED')
  return { summaryText: latest.summaryText, source: 'grok', compactStartedAt }
}
const EMPTY_SIGNALS: Readonly<PhantomSignals> = Object.freeze({
  apiState: 'unknown',
  skipReason: null,
})
export type { GrokRouteOverride } from './routeOverrides.js'

type GrokEvent = Record<string, unknown> & { type?: unknown }

function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** Prefer the official toolName. ACP `kind` is often "other"/"read"/"execute". */
function grokNativeToolName(event: GrokEvent): string {
  const toolName = asText(event.toolName)
  if (toolName) return toolName
  const title = asText(event.title)
  if (title && !['read', 'other', 'execute', 'edit'].includes(title.toLowerCase())) return title
  const kind = asText(event.kind)
  if (kind && !['read', 'other', 'execute', 'edit'].includes(kind.toLowerCase())) return kind
  return title || kind || 'GrokTool'
}

function promptText(input: TurnParams['input']): string {
  if (typeof input === 'string') return input
  return input
    .map((block) => {
      if (block.type === 'text' && typeof block.text === 'string') return block.text
      // P0-2:base64 二进制 block 绝不 stringify 进纯文本 prompt,占位替换。
      if (isBinaryInputBlock(block)) return BINARY_BLOCK_OMITTED_NOTICE
      return asText(block)
    })
    .filter(Boolean)
    .join('\n')
}

function snapshotOf(ctx: GrokTurnContext | null): PartialSnapshot {
  if (!ctx) {
    return {
      assistantText: '',
      thinkingText: '',
      completedTools: [],
      assistantSegments: [],
      thinkingSegments: [],
      runtimeEvents: [],
    }
  }
  return {
    assistantText: ctx.assistantText,
    thinkingText: ctx.thinkingText,
    completedTools: [...ctx.tools.values()].map((tool) => structuredClone(tool)),
    assistantSegments: ctx.assistantSegments.map((segment) => ({ ...segment })),
    thinkingSegments: ctx.thinkingSegments.map((segment) => ({ ...segment })),
    runtimeEvents: [],
  }
}

function grokUsage(event: GrokEvent): {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
} {
  const raw = event.usage && typeof event.usage === 'object'
    ? event.usage as Record<string, unknown>
    : {}
  const safe = (value: unknown): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : 0
  const inputTokens = safe(raw.input_tokens ?? raw.inputTokens)
  const outputTokens = safe(raw.output_tokens ?? raw.outputTokens)
  const cacheReadTokens = safe(raw.cache_read_input_tokens ?? raw.cacheReadInputTokens)
  const cacheWriteTokens = safe(raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens)
  const reasoningTokens = safe(raw.reasoning_tokens ?? raw.reasoningTokens)
  const reportedTotal = safe(raw.total_tokens ?? raw.totalTokens)
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens: reportedTotal || inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  }
}

function authError(detail: string): boolean {
  return /authenticat|credentials|\b401\b|unauthorized|token (?:is )?(?:expired|invalid|revoked)|not logged in/i.test(detail)
}

function assembleGrokPrompt(
  preamble: string,
  platformContent: string,
  input: string,
  goal: GoalStateSnapshot | null,
  opts?: { elidePlatformContext?: boolean },
): string {
  const goalText = renderCcbGoalPrompt(goal)
  if (opts?.elidePlatformContext) {
    const withGoal = goalText ? `${goalText}\n\n${input}` : input
    return `${resumedEnvelopePreamble('grok')}\n\n${withGoal}`
  }
  const body = platformContent ? `${platformContent}\n\n${input}` : input
  const withGoal = goalText ? `${goalText}\n\n${body}` : body
  return `${preamble}\n${withGoal}`
}

// OCV5-460 (INC-20261016-GROK-PROMPT-OFFLOAD): without --verbatim, Grok CLI 1.0.13 keeps
// only ~20 KB of a --prompt-file prompt inline, cuts the middle and tells the model to
// read_file the whole request from sessions/<id>/prompts/. The platform context alone is
// ~30 KB, so every turn made the model read its own request back from disk. --verbatim
// sends the file as given but also drops the CLI's <user_query> wrapper, which the
// grok-build system prompt names as the user's request, so the adapter adds it here.
function grokUserQuery(prompt: string): string {
  return `<user_query>\n${prompt}\n</user_query>`
}

interface GrokTurnContext {
  timing: PassiveStageTiming
  processTiming: PassiveStageTiming | null
  params: TurnParams
  readonly canonicalModel: string | undefined
  readonly upstreamModelId: string
  startedAt: number
  proc: ChildProcessByStdio<null, Readable, Readable> | null
  promptDir: string | null
  assistantText: string
  thinkingText: string
  assistantSegments: SegmentRecord[]
  thinkingSegments: SegmentRecord[]
  lastContentKind: 'text' | 'thought' | null
  tools: Map<string, TurnToolEntry>
  toolStartedAt: Map<string, number>
  finalizedToolIds: Set<string>
  pendingToolIds: Set<string>
  stderr: string
  terminal: boolean
  procClosed: boolean
  abandoned: boolean
  resolveDrain: (() => void) | null
  interrupted: boolean
  creditExhausted: boolean
  errorDetail: string | null
  lastUsage: ReturnType<typeof grokUsage>
  resolveSummary: (summary: TurnSummary | null) => void
  sawStdout: boolean
  sawEnd: boolean
  spawnedWithResume: boolean
  resumeRetried: boolean
  /** Watchdog dropped a hung `--resume` and will cold-start this turn. The
   *  prompt was built for native resume (no PG tape). Do not commit a new
   *  native session id even if the retry `end`s successfully. */
  droppedNativeResume: boolean
  replacingProc: boolean
  spawnGeneration: number
  firstStdoutTimer: NodeJS.Timeout | null
  launchSpec: GrokLaunchSpec | null
  promptInputsKey: string | null
  elidedPlatformContext: boolean
  fullPromptText: string | null
  /** Ends this turn's route-token trace binding for the container relay (OCV5-580). */
  releaseRelayTrace: (() => void) | null
  /** OCV5-1146 (P0-2c): per-turn edge-triggered model_progress heartbeat state machine. */
  modelProgress: ModelProgressEmitter
}

function cleanupPromptDir(ctx: GrokTurnContext): void {
  // Every caller is the end of the turn's process, so its relay requests stop naming this turn too.
  ctx.releaseRelayTrace?.()
  ctx.releaseRelayTrace = null
  const promptDir = ctx.promptDir
  if (!promptDir) return
  ctx.promptDir = null
  try {
    rmSync(promptDir, { recursive: true, force: true })
  } catch {
    // Best effort. The directory is mode 0700 and contains only this turn's
    // mode-0600 prompt; a later container recycle removes any residue.
  }
}

export class GrokAdapter extends EventEmitter implements EngineAdapter {
  readonly engineId = 'grok'
  readonly capabilities: EngineCapabilities = {
    billingMode: 'engine-reported',
    supportsEffort: true,
    resumeKind: 'grok-session',
    needsServerRequestId: true,
    historyMode: 'native-resume',
    // grok-build 以 --always-approve 驱动:用户 permissionMode 不会到达底座。
    permissionModel: 'forced-unattended',
    emitsCallUsage: false,
    emitsToolInputDeltas: false,
    supportsNativeCompact: true,
    nativeCompactMode: 'slash_compact',
    multimodalInput: 'text-only',
    supportsAdvisor: false,
    promptSlotProfile: 'grok',
    supportsLiteratureSlot: true,
  }

  readonly supportsScopedMemoryHints = true
  private readonly turnHints = new LocalTurnHints()
  bindTurnRecall(...args: Parameters<NonNullable<EngineAdapter['bindTurnRecall']>>) {
    return this.turnHints.bind(this.opts, ...args)
  }
  private readonly opts: EngineCreateOpts
  private readonly stableEngineSessionId: string
  private route: GrokRouteOverride | null = null
  private active: GrokTurnContext | null = null
  private nativeId: string | null
  private currentModel: string | undefined
  private currentEffort: string | undefined
  private currentToolsets: string[] | undefined
  private currentTarget: ExecutionTarget = { kind: 'local' }
  private traceId: string | undefined
  private drain: Promise<void> = Promise.resolve()
  private processKeepaliveTimer: NodeJS.Timeout | null = null
  private activityAt = 0
  private pidGraceUntil = 0
  permissionModeDegradation?: PermissionModeDegradationNotice
  private platformGoal: GoalStateSnapshot | null = null

  get lastActivityAt(): number { return this.activityAt }
  set lastActivityAt(at: number) {
    // Also covers submit reset and genuine progress from a delegated child.
    this.activityAt = at
    this.pidGraceUntil = at + PID_GRACE_MS
  }

  constructor(opts: EngineCreateOpts) {
    super()
    this.opts = { ...opts }
    this.stableEngineSessionId = engineSessionId(opts.sessionKey)
    this.nativeId = opts.resumeSessionId ?? null
    this.currentModel = opts.model
    this.currentEffort = opts.effortLevel
    this.currentToolsets = opts.agentToolsets
    observeForcedUnattendedPermissionMode({ adapter: this, sessionKey: opts.sessionKey, requestedMode: opts.permissionMode, warn: (m, meta) => log.warn(m, meta) })
  }

  start(): Promise<void> {
    return Promise.resolve()
  }

  setGrokRoute(route: GrokRouteOverride | null | undefined): void {
    this.route = route ? { ...route } : null
  }

  submitTurn(params: TurnParams): EngineTurnRun {
    if (params.permissionMode !== undefined) observeForcedUnattendedPermissionMode({ adapter: this, sessionKey: this.opts.sessionKey, requestedMode: params.permissionMode, warn: (m, meta) => log.warn(m, meta) })
    const canonicalModel = this.currentModel
    const frozen = params.grokExecutionDescriptor
      ? freezeGrokExecutionDescriptor(params.grokExecutionDescriptor, {
          canonicalModel: canonicalModel ?? '',
          billingRequestId: params.requestId ?? '',
          ...(params.grokExecutionDescriptor.routeTokenHash !== undefined
            ? {routeTokenHash: createHash('sha256').update(this.route?.routeToken ?? '').digest('hex')} : {}),
        })
      : undefined
    if (!frozen && isV3ContainerRuntime()) throw new Error('GROK_EXECUTION_DESCRIPTOR_REQUIRED')
    // Only an explicit legacy non-container runtime may retain static mapping.
    const upstreamModelId = frozen?.upstreamModelId ?? grokUpstreamModel(canonicalModel)
    let resolveSummary!: (summary: TurnSummary | null) => void
    const summary = new Promise<TurnSummary | null>((resolve) => { resolveSummary = resolve })
    const ctx: GrokTurnContext = {
      processTiming: null,
      timing: new PassiveStageTiming({ engine: 'grok', traceId: params.traceId,
        sessionKey: this.opts.sessionKey, model: this.currentModel },
        (fields) => log.info('engine_turn_timing', { ...fields })),
      params,
      canonicalModel,
      upstreamModelId,
      startedAt: Date.now(),
      proc: null,
      promptDir: null,
      assistantText: '',
      thinkingText: '',
      assistantSegments: [],
      thinkingSegments: [],
      lastContentKind: null,
      tools: new Map(),
      toolStartedAt: new Map(),
      finalizedToolIds: new Set(),
      pendingToolIds: new Set(),
      stderr: '',
      terminal: false,
      procClosed: false,
      abandoned: false,
      resolveDrain: null,
      interrupted: false,
      creditExhausted: false,
      errorDetail: null,
      lastUsage: grokUsage({}),
      resolveSummary,
      sawStdout: false,
      sawEnd: false,
      spawnedWithResume: false,
      resumeRetried: false,
      droppedNativeResume: false,
      replacingProc: false,
      spawnGeneration: 0,
      firstStdoutTimer: null,
      launchSpec: null,
      promptInputsKey: null,
      elidedPlatformContext: false,
      fullPromptText: null,
      releaseRelayTrace: null,
      modelProgress: null as unknown as ModelProgressEmitter,
    }
    ctx.modelProgress = new ModelProgressEmitter(
      (phase) => this.emit('model_progress', phase),
      { isFinalized: () => ctx.terminal || ctx.abandoned || this.active !== ctx },
    )
    this.active = ctx
    this.lastActivityAt = Date.now()
    this.drain = new Promise<void>((resolve) => { ctx.resolveDrain = resolve })
    const submitted = this.spawnTurn(ctx).catch((err) => {
      // Only ever settle this turn's own barrier: shutdown() may have already
      // abandoned it, in which case `active` and `drain` belong to a later turn
      // that this failure says nothing about.
      cleanupPromptDir(ctx)
      if (!ctx.abandoned) {
        this.forceEnd(ctx)
        if (this.active === ctx) this.active = null
      }
      ctx.resolveDrain?.()
      ctx.resolveDrain = null
      throw err
    })
    return {
      submitted,
      summary,
      end: () => this.forceEnd(ctx),
      getPartialSnapshot: () => snapshotOf(ctx),
      getPhantomSignals: () => ({ ...EMPTY_SIGNALS }),
      get finalized() { return ctx.terminal },
      get pendingToolCalls() { return ctx.pendingToolIds.size },
    }
  }

  private async spawnTurn(ctx: GrokTurnContext): Promise<void> {
    const route = this.route
    if (!route || !ROUTE_TOKEN_RE.test(route.routeToken)) {
      throw new Error('GROK_ROUTE_REQUIRED: missing master-owned Grok relay route')
    }
    let parsed: URL
    try {
      parsed = new URL(route.baseUrl)
    } catch {
      throw new Error('GROK_ROUTE_INVALID: malformed relay base URL')
    }
    if (
      parsed.protocol !== 'http:' ||
      parsed.hostname !== '127.0.0.1' ||
      parsed.pathname !== `/internal/v5/grok-relay/route/${route.routeToken}/v1` ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      throw new Error('GROK_ROUTE_INVALID: relay must be token-bound loopback')
    }

    this.emitOmittedBinaryNotice(ctx)

    let repoSnapshot = null
    if (this.opts.sessionId && this.opts.getRepoSnapshot) {
      repoSnapshot = this.opts.getRepoSnapshot(this.opts.sessionId)
    }
    const cwdDecision = decideEngineCwd({
      agentBaseDir: this.opts.agentBaseDir,
      repoSnapshot,
      projectBound: Boolean(this.opts.projectId),
    })
    const cwd = cwdDecision.cwd
    const platform = projectGrokPlatform({
        systemHelpContextFile: this.opts.systemHelpContextFile,
      identityCompat: this.opts.identityCompat,
      agentId: this.opts.agentId,
      projectId: this.opts.projectId,
      sessionKey: this.opts.sessionKey,
      traceId: ctx.params.traceId,
      gatewayPort: this.opts.config.gateway.port,
      gatewayToken: this.opts.config.gateway.accessToken ?? '',
      delegationDepth: this.opts.delegationDepth ?? 0,
      readOnly: ctx.params.readOnly,
      ...(ctx.params.consultTurn && ctx.params.turnKey
        ? {
            consultTurn: {
              turnKey: ctx.params.turnKey,
              turnIndex: ctx.params.consultTurn.turnIndex,
              configVersion: ctx.params.consultTurn.configVersion,
            },
          }
        : {}),
      claudeCodePath: this.opts.config.auth.claudeCodePath,
      skillEvalMode: this.opts.skillEvalMode,
      skillEvalExclude: this.opts.skillEvalExclude,
      skillEvalDraft: this.opts.skillEvalDraft,
      skillTrainRunId: this.opts.skillTrainRunId,
    })
    const composed = await this.composePromptParts(
      ctx.params,
      repoSnapshot,
      platform.advertisedMcpTools,
      ctx.canonicalModel,
      cwdDecision,
    )
    const ocHome = process.env.OPENCLAUDE_HOME?.trim() || paths.home
    ctx.promptInputsKey = composed.inputsKey
    ctx.fullPromptText = composed.fullPrompt
    const elideDecision = decideResumedEnvelopeElision({
      openClaudeHome: ocHome,
      engine: 'grok',
      sessionKey: this.opts.sessionKey,
      requestedResumeId: this.nativeId,
      inputsKey: composed.inputsKey,
    })
    ctx.elidedPlatformContext = Boolean(this.nativeId) && elideDecision.elide
    log.info('grok_prompt_context_mode', {
      sessionKey: this.opts.sessionKey,
      traceId: ctx.params.traceId,
      resumeId: this.nativeId,
      decision: ctx.elidedPlatformContext ? 'elide_resumed' : 'full_inject',
      reason: elideDecision.reason,
      savedBytes: ctx.elidedPlatformContext ? composed.platformBytes : 0,
    })
    const prompt = ctx.elidedPlatformContext ? composed.resumedPrompt : composed.fullPrompt
    const promptDir = mkdtempSync(join(tmpdir(), 'oc-grok-prompt-'))
    const promptFile = join(promptDir, 'prompt.md')
    try {
      writeFileSync(promptFile, grokUserQuery(prompt), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    } catch (err) {
      try { rmSync(promptDir, { recursive: true, force: true }) } catch { /* best effort */ }
      throw err
    }
    ctx.promptDir = promptDir
    const isolatedEnv = buildCodexEnv()
    for (const key of Object.keys(isolatedEnv)) {
      if (key.startsWith('XAI_') || key.startsWith('GROK_') || key.startsWith('CODEX_')) {
        delete isolatedEnv[key]
      }
    }
    const env: NodeJS.ProcessEnv = {
      ...systemHelpEnvironment(this.opts.systemHelpContextFile, this.opts.config.gateway.port),
      ...isolatedEnv,
      PATH: '/run/oc/platform/current/bin:/usr/local/bin:/usr/bin:/bin',
      OC_AGENT_ID: this.opts.agentId,
      OPENCLAUDE_AGENT_ID: this.opts.agentId,
      ...identityCompatEnvironment(this.opts.identityCompat),
      OC_SESSION_KEY: this.opts.sessionKey,
      OPENCLAUDE_ENGINE: 'grok',
      ...(process.env.OPENCLAUDE_HOME?.trim()
        ? { OPENCLAUDE_HOME: process.env.OPENCLAUDE_HOME.trim() }
        : isolatedEnv.OPENCLAUDE_HOME
          ? { OPENCLAUDE_HOME: isolatedEnv.OPENCLAUDE_HOME }
          : {}),
      ...(platform.delegateContextFile
        ? {
            OPENCLAUDE_GATEWAY_PORT: String(this.opts.config.gateway.port),
            OPENCLAUDE_DELEGATE_CONTEXT_FILE: platform.delegateContextFile,
          }
        : {}),
      XAI_API_KEY: route.routeToken,
      GROK_XAI_API_BASE_URL: route.baseUrl,
      GROK_CLI_CHAT_PROXY_BASE_URL: route.baseUrl,
      GROK_MODELS_BASE_URL: route.baseUrl,
      GROK_MODELS_LIST_URL: `${route.baseUrl.replace(/\/$/, '')}/models`,
      GROK_CLI_AUTO_UPDATE: 'false',
      GROK_TELEMETRY_ENABLED: 'false',
      // Native Grok also discovers project/compat MCPs beyond --tools. Keep
      // discovery away from the user's repo and home for this restricted turn.
      ...(ctx.params.readOnly ? { HOME: promptDir } : {}),
      GROK_HOME: (() => {
        const runtimeHome = grokRuntimeHome(platform.launchHome, ctx.canonicalModel)
        const stableRoot = ctx.canonicalModel === 'grok-build-fast'
          ? join(platform.grokHome, 'fast')
          : platform.grokHome
        const stableSessions = join(stableRoot, 'sessions')
        mkdirSync(stableSessions, { recursive: true, mode: 0o700 })
        const dest = join(runtimeHome, 'sessions')
        if (dest !== stableSessions && !existsSync(dest)) symlinkSync(stableSessions, dest)
        return runtimeHome
      })(),
      ...(this.traceId ? { OPENCLAUDE_TRACE_ID: this.traceId } : {}),
    }
    const bin = process.env.OC_GROK_CLI_BIN?.trim()
      || (existsSync('/usr/local/bin/grok-native') ? '/usr/local/bin/grok-native' : 'grok')
    ctx.launchSpec = {
      cwd: ctx.params.readOnly ? promptDir : cwd,
      ...(ctx.params.readOnly ? { readOnlyWorkspaceCwd: cwd } : {}),
      env, bin, promptFile,
    }
    if (ctx.canonicalModel === 'grok-build-fast' && env.GROK_HOME) {
      seedFastCatalog(platform.grokHome, env.GROK_HOME, env.GROK_MODELS_LIST_URL)
      ensureFastCatalog(bin, env, env.GROK_HOME)
    }
    ctx.releaseRelayTrace = bindRouteTrace(route.routeToken, this.traceId)
    this.spawnGrokChild(ctx, { resume: Boolean(this.nativeId) })
  }

  private grokCliArgs(ctx: GrokTurnContext, resume: boolean): string[] {
    const spec = ctx.launchSpec
    if (!spec) throw new Error('GROK_LAUNCH_SPEC_MISSING')
    const args = [
      '--agent', 'grok-build',
      '--model', ctx.upstreamModelId,
      '--prompt-file', spec.promptFile,
      '--verbatim',
      '--output-format', 'streaming-json',
      '--always-approve',
      '--no-subagents',
      '--no-memory',
      '--cwd', spec.cwd,
    ]
    // --tools is the native model-visible builtin allowlist. In particular,
    // no shell, image generation, editor, or subagent can bypass the MCP gate.
    if (ctx.params.readOnly) {
      args.push('--tools', 'read_file,grep,list_dir')
      args.push('--rules', `This turn is read-only. The user's workspace is ${JSON.stringify(spec.readOnlyWorkspaceCwd)}. Read and search it using absolute paths. Only the supplied read-only platform MCP tools may be used.`)
    }
    if (resume && this.nativeId) args.push('--resume', this.nativeId)
    if (this.currentEffort && ['low', 'medium', 'high'].includes(this.currentEffort)) {
      args.push('--reasoning-effort', this.currentEffort)
    }
    return args
  }

  private spawnGrokChild(ctx: GrokTurnContext, opts: { resume: boolean }): void {
    const spec = ctx.launchSpec
    if (!spec) throw new Error('GROK_LAUNCH_SPEC_MISSING')
    const resume = opts.resume && Boolean(this.nativeId)
    const args = this.grokCliArgs(ctx, resume)
    ctx.processTiming = ctx.timing.fork(ctx.spawnGeneration + 1)
    ctx.processTiming.once('spawn_requested')
    let proc: ChildProcessByStdio<null, Readable, Readable>
    try {
      proc = spawn(spec.bin, args, { cwd: spec.cwd, env: spec.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    } catch (err) {
      cleanupPromptDir(ctx)
      throw err
    }
    ctx.processTiming.once('spawned')
    ctx.proc = proc
    ctx.procClosed = false
    ctx.sawStdout = false
    ctx.spawnedWithResume = resume
    const generation = ++ctx.spawnGeneration
    if (ctx.abandoned) {
      // shutdown() gave up on this turn while we were still composing the
      // prompt. Nobody will read this process and it carries the turn's route
      // token, so it must not outlive the turn it belongs to.
      cleanupPromptDir(ctx)
      killProcessGroup(proc, 'SIGKILL')
      detachChildStdio(proc)
      try { proc.unref() } catch { /* already detached */ }
      return
    }
    this.emit('spawn', { resumed: resume, argv: [...args] })
    this.ensureProcessKeepalive()
    this.armFirstStdoutWatchdog(ctx)

    let stdoutBuffer = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk: string) => {
      if (ctx.spawnGeneration !== generation || ctx.replacingProc || ctx.abandoned || this.active !== ctx) return
      this.noteStdout(ctx)
      stdoutBuffer += chunk
      for (;;) {
        const newline = stdoutBuffer.indexOf('\n')
        if (newline < 0) break
        const line = stdoutBuffer.slice(0, newline).trim()
        stdoutBuffer = stdoutBuffer.slice(newline + 1)
        if (line) this.handleLine(ctx, line)
      }
    })
    proc.stderr.setEncoding('utf8')
    proc.stderr.on('data', (chunk: string) => {
      if (ctx.spawnGeneration !== generation) return
      ctx.stderr += chunk
    })
    proc.once('error', (err) => {
      if (ctx.spawnGeneration !== generation) return
      if (ctx.replacingProc) return
      if (this.active === ctx) this.stopProcessKeepalive()
      this.clearFirstStdoutTimer(ctx)
      cleanupPromptDir(ctx)
      // An abandoned turn has already been finalized and `active` has moved on;
      // surfacing this would report a later turn as failed.
      if (ctx.abandoned) return
      if (!ctx.terminal) this.finishError(ctx, String(err))
      this.emit('error', err)
    })
    proc.once('close', (code, signal) => {
      if (ctx.spawnGeneration !== generation) return
      if (ctx.replacingProc) {
        ctx.procClosed = true
        // Stop during the replacement window: do not leave the turn hanging
        // for a second spawn that retryResumeWithoutNative will skip.
        if (!ctx.interrupted || ctx.terminal || ctx.abandoned) return
        ctx.replacingProc = false
      }
      if (this.active === ctx) this.stopProcessKeepalive()
      this.clearFirstStdoutTimer(ctx)
      cleanupPromptDir(ctx)
      // shutdown() may have already given up on this process and finalized
      // the turn, in which case `active` belongs to a later turn that this
      // handler must not touch.
      if (ctx.abandoned) return
      ctx.procClosed = true
      if (stdoutBuffer.trim()) this.handleLine(ctx, stdoutBuffer.trim())
      ctx.resolveDrain?.()
      ctx.resolveDrain = null
      if (!ctx.sawEnd) this.forgetDirtyNativeSession()
      const crashed = !ctx.interrupted && code !== 0
      if (!ctx.terminal) {
        const detail = ctx.errorDetail || ctx.stderr.trim() || `grok exited with code ${String(code)}`
        this.finishError(ctx, detail)
      }
      this.emit('exit', { code, signal, crashed })
      if (this.active === ctx) this.active = null
    })
  }

  private noteStdout(ctx: GrokTurnContext): void {
    if (this.active !== ctx || ctx.abandoned || ctx.terminal || ctx.interrupted || ctx.replacingProc) return
    if (!ctx.sawStdout) {
      ctx.processTiming?.once('first_stdout')
      ctx.sawStdout = true
      this.clearFirstStdoutTimer(ctx)
      this.ensureProcessKeepalive()
    }
    this.lastActivityAt = Date.now()
    this.emit('activity')
  }

  private forgetDirtyNativeSession(): void {
    this.nativeId = null
  }

  private clearFirstStdoutTimer(ctx: GrokTurnContext): void {
    if (!ctx.firstStdoutTimer) return
    clearTimeout(ctx.firstStdoutTimer)
    ctx.firstStdoutTimer = null
  }

  private armFirstStdoutWatchdog(ctx: GrokTurnContext): void {
    this.clearFirstStdoutTimer(ctx)
    if (!ctx.spawnedWithResume || ctx.resumeRetried || ctx.sawStdout) return
    const ms = resolvedFirstStdoutMs()
    if (ms <= 0) return
    ctx.firstStdoutTimer = setTimeout(() => {
      void this.retryResumeWithoutNative(ctx)
    }, ms)
    ctx.firstStdoutTimer.unref()
  }

  private async retryResumeWithoutNative(ctx: GrokTurnContext): Promise<void> {
    if (this.active !== ctx || ctx.terminal || ctx.abandoned || ctx.sawStdout || ctx.resumeRetried || ctx.interrupted) return
    ctx.resumeRetried = true
    ctx.droppedNativeResume = true
    ctx.replacingProc = true
    this.clearFirstStdoutTimer(ctx)
    this.stopProcessKeepalive()
    this.forgetDirtyNativeSession()
    log.warn('grok resume produced no stdout; retrying without --resume', {
      sessionKey: this.opts.sessionKey,
    })
    const dying = ctx.proc
    const generation = ctx.spawnGeneration
    if (dying && !dying.killed) killProcessGroup(dying, 'SIGKILL')
    await waitForCloseWithin(
      new Promise<void>((resolve) => {
        const poll = (): void => {
          if (
            ctx.procClosed
            || ctx.spawnGeneration !== generation
            || ctx.abandoned
            || ctx.terminal
            || ctx.interrupted
          ) {
            resolve()
            return
          }
          setTimeout(poll, 20)
        }
        poll()
      }),
      shutdownTimeoutMs('OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS', GROK_SHUTDOWN_FINAL_DRAIN_DEFAULT_MS),
    )
    if (this.active !== ctx || ctx.terminal || ctx.abandoned || ctx.interrupted) {
      ctx.replacingProc = false
      return
    }
    ctx.replacingProc = false
    ctx.proc = null
    ctx.procClosed = false
    if (ctx.elidedPlatformContext && ctx.fullPromptText && ctx.launchSpec?.promptFile) {
      try {
        writeFileSync(ctx.launchSpec.promptFile, grokUserQuery(ctx.fullPromptText), { encoding: 'utf8', mode: 0o600 })
        ctx.elidedPlatformContext = false
      } catch {
        // Best-effort full-prompt restore before cold retry
      }
    }
    try {
      this.spawnGrokChild(ctx, { resume: false })
    } catch (err) {
      this.finishError(ctx, String(err))
    }
  }

  /** P0-2:输入含图片等二进制 block 时,除 prompt 占位替换外,再向用户发一条
   *  可见 assistant 提示(走常规 segment 机制,live 流与持久化 tape 一致)。 */
  private emitOmittedBinaryNotice(ctx: GrokTurnContext): void {
    const omitted = countBinaryInputBlocks(ctx.params.input)
    if (omitted === 0) return
    log.warn('binary input blocks omitted from text-only grok prompt', {
      sessionKey: this.opts.sessionKey,
      omitted,
    })
    const text = `${BINARY_BLOCK_OMITTED_NOTICE}\n\n`
    const segment: SegmentRecord = {
      index: ctx.assistantSegments.length,
      text,
      ts: Date.now(),
      eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
    }
    ctx.assistantSegments.push(segment)
    ctx.assistantText += text
    // lastContentKind 保持不变(null):模型首段 text 仍会新开自己的 segment。
    const messageIdBase = ctx.params.assistantMessageId
    ctx.params.onEvent({
      kind: 'block',
      block: {
        kind: 'text',
        text,
        ...(messageIdBase ? { messageId: `${messageIdBase}-s${segment.index}` } : {}),
      },
    })
  }

  private async composePromptParts(
    params: TurnParams,
    repoSnapshot: ReturnType<NonNullable<EngineCreateOpts['getRepoSnapshot']>> | null,
    availableMcpTools: string[],
    canonicalModel: string | undefined,
    cwdDecision: ReturnType<typeof decideEngineCwd>,
  ): Promise<{ fullPrompt: string; resumedPrompt: string; inputsKey: string | null; platformBytes: number }> {
    const input = promptText(params.input)
    try {
      const platform = await buildPromptContext({
        agentId: this.opts.agentId,
        sessionKey: this.opts.sessionKey,
        persona: this.opts.persona,
        identityCompat: this.opts.identityCompat?.assets,
        provider: 'grok',
        model: canonicalModel,
        repoSnapshot: repoSnapshot ?? undefined,
        availableMcpTools,
        skillEvalExclude: this.opts.skillEvalExclude,
        skillEvalDraft: this.opts.skillEvalDraft,
        sessionId: typeof this.opts.sessionId === 'string' ? this.opts.sessionId : undefined,
        projectId: this.opts.projectId,
      })
      await persistRunContextSnapshot({
        descriptor: this.opts.runContext,
        applied: platform.applied,
        promptContentSha256: platform.contentSha256,
        frozen: platform.frozenProjectContext,
        cwd: cwdDecision.cwd,
        cwdSource: cwdDecision.source,
        sessionRepoOverlay: cwdDecision.sessionRepoOverlay,
      })
      const platformContent = platform.content || ''
      const platformBytes = Buffer.byteLength(platformContent, 'utf8')
      const inputsKey = buildResumedEnvelopeInputsKey({
        engine: 'grok',
        preamble: GROK_PREAMBLE,
        agentId: this.opts.agentId,
        projectId: this.opts.projectId,
        sessionId: typeof this.opts.sessionId === 'string' ? this.opts.sessionId : undefined,
        cwd: cwdDecision.cwd,
        cwdSource: cwdDecision.source,
        sessionRepoOverlay: cwdDecision.sessionRepoOverlay,
        availableMcpTools,
        identityCompatFingerprint: this.opts.identityCompat?.fingerprint,
        repoSnapshot,
        skillEvalMode: this.opts.skillEvalMode,
        skillEvalExclude: this.opts.skillEvalExclude,
        skillEvalDraft: this.opts.skillEvalDraft,
        intelligentUi: platform.intelligentUi,
        promptPolicyFingerprint: platform.promptPolicyFingerprint,
        frozenProjectContext: platform.frozenProjectContext,
        readOnly: params.readOnly,
        applied: platform.applied,
        memoryInstructionsFingerprint: memoryInstructionsFingerprint(this.opts.agentId, this.opts.sessionKey),
      })
      log.info('prompt_context_built', {
        sessionKey: this.opts.sessionKey,
        agentId: this.opts.agentId,
        backend: 'grok',
        prompt_bytes: platformBytes,
        prompt_sha256: createHash('sha256').update(platformContent, 'utf8').digest('hex').slice(0, 12),
        board_project_id: this.opts.runContext?.boardProjectId ?? this.opts.projectId ?? null,
      })
      const withHints = this.turnHints.append(input, params)
      return {
        fullPrompt: assembleGrokPrompt(GROK_PREAMBLE, platformContent, withHints, this.platformGoal),
        resumedPrompt: assembleGrokPrompt(GROK_PREAMBLE, platformContent, withHints, this.platformGoal, { elidePlatformContext: true }),
        inputsKey,
        platformBytes,
      }
    } catch {
      if (this.opts.identityCompat?.assets) throw new Error('COMPAT_CONFIG_CONFLICT: identity prompt assembly failed')
      let persona = ''
      if (this.opts.persona) {
        try { persona = readFileSync(this.opts.persona, 'utf8').trim() } catch { persona = '' }
      }
      return {
        fullPrompt: assembleGrokPrompt(GROK_PREAMBLE, persona, input, this.platformGoal),
        resumedPrompt: assembleGrokPrompt(GROK_PREAMBLE, persona, input, this.platformGoal),
        inputsKey: null,
        platformBytes: Buffer.byteLength(persona, 'utf8'),
      }
    }
  }

  private handleLine(ctx: GrokTurnContext, line: string): void {
    let event: GrokEvent
    try {
      event = JSON.parse(line) as GrokEvent
    } catch (err) {
      this.emit('parse_error', { line, err })
      return
    }
    const type = event.type
    if (type === 'text') {
      const text = asText(event.data)
      if (!text) return
      ctx.modelProgress.markContentOrTool()
      if (text.trim()) ctx.timing.once('first_text')
      if (ctx.lastContentKind !== 'text') {
        ctx.assistantSegments.push({ index: ctx.assistantSegments.length, text: '', ts: Date.now(), eventOrdinal: ctx.params.nextDurableEventOrdinal?.() })
      }
      ctx.lastContentKind = 'text'
      ctx.assistantText += text
      const segment = ctx.assistantSegments.at(-1)!
      segment.text += text
      const messageIdBase = ctx.params.assistantMessageId
      ctx.params.onEvent({
        kind: 'block',
        block: {
          kind: 'text',
          text,
          ...(messageIdBase ? { messageId: `${messageIdBase}-s${segment.index}` } : {}),
        },
      })
      return
    }
    if (type === 'thought') {
      const text = asText(event.data)
      if (!text) return
      ctx.modelProgress.markThinkingStart()
      if (text.trim()) ctx.timing.once('first_thinking')
      if (ctx.lastContentKind !== 'thought') {
        ctx.thinkingSegments.push({ index: ctx.thinkingSegments.length, text: '', ts: Date.now(), eventOrdinal: ctx.params.nextDurableEventOrdinal?.() })
      }
      ctx.lastContentKind = 'thought'
      ctx.thinkingText += text
      const segment = ctx.thinkingSegments.at(-1)!
      segment.text += text
      const messageIdBase = ctx.params.thinkingMessageId
      ctx.params.onEvent({
        kind: 'block',
        block: {
          kind: 'thinking',
          text,
          ...(messageIdBase ? { messageId: `${messageIdBase}-s${segment.index}` } : {}),
        },
      })
      return
    }
    ctx.lastContentKind = null
    if (type === 'tool_call') {
      ctx.modelProgress.markContentOrTool()
      this.observeToolCall(ctx, event)
      return
    }
    if (type === 'tool_call_update') {
      ctx.modelProgress.markContentOrTool()
      this.observeToolUpdate(ctx, event)
      return
    }
    if (type === 'plan') {
      ctx.modelProgress.markContentOrTool()
      const entries = Array.isArray(event.entries) ? event.entries : []
      const steps = entries.map((entry) => {
        const raw = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {}
        const status: 'completed' | 'inProgress' | 'pending' = raw.status === 'completed'
          ? 'completed'
          : raw.status === 'in_progress'
            ? 'inProgress'
            : 'pending'
        return { step: asText(raw.step || raw.title || raw.content), status }
      }).filter((entry) => entry.step)
      ctx.params.onEvent({ kind: 'block', block: { kind: 'plan', steps, partial: false } })
      return
    }
    if (type === 'usage') {
      ctx.lastUsage = grokUsage(event)
      ctx.params.onEvent({ kind: 'usage', usage: {
        totalTokens: ctx.lastUsage.totalTokens,
        inputTokens: ctx.lastUsage.inputTokens,
        outputTokens: ctx.lastUsage.outputTokens,
        cacheReadTokens: ctx.lastUsage.cacheReadTokens,
        cacheCreationTokens: ctx.lastUsage.cacheWriteTokens,
      } })
      void this.maybeAbortForCredits(ctx)
      return
    }
    if (type === 'error') {
      if (!ctx.creditExhausted) {
        ctx.errorDetail = asText(event.message) || asText(event.data) || 'Grok CLI error'
      }
      if (event.usage && typeof event.usage === 'object') ctx.lastUsage = grokUsage(event)
      return
    }
    if (type === 'end') {
      if (event.usage && typeof event.usage === 'object') ctx.lastUsage = grokUsage(event)
      ctx.sawEnd = true
      this.clearFirstStdoutTimer(ctx)
      const sessionId = typeof event.sessionId === 'string' ? event.sessionId : null
      if (ctx.interrupted || ctx.droppedNativeResume) {
        // Hung --resume cold-starts reuse a prompt that skipped PG tape.
        // Committing the new native id would pin later turns to an empty
        // Grok session and permanently skip history injection.
        this.forgetDirtyNativeSession()
      } else if (sessionId) {
        this.nativeId = sessionId
        this.emit('session_id', sessionId)
      }
      this.finish(ctx, event)
    }
  }

  private observeToolCall(ctx: GrokTurnContext, event: GrokEvent): void {
    const id = typeof event.toolCallId === 'string' && event.toolCallId
      ? event.toolCallId
      : `grok-tool-${ctx.tools.size + 1}`
    const nativeName = grokNativeToolName(event)
    const inputJson = grokProductToolInput(nativeName, event.rawInput ?? null)
    const toolName = grokProductToolName(nativeName, event.rawInput ?? null)
    const tool: TurnToolEntry = {
      toolUseId: id,
      blockId: id,
      toolName,
      inputJson: structuredClone(inputJson),
      inputPreview: asText(inputJson).slice(0, 500),
      output: '',
      completed: false,
      isError: false,
      durationMs: 0,
      ts: Date.now(),
      arrivedAt: Date.now(),
      eventOrdinal: ctx.params.nextDurableEventOrdinal?.(),
    }
    ctx.tools.set(id, tool)
    ctx.toolStartedAt.set(id, Date.now())
    ctx.pendingToolIds.add(id)
    ctx.params.toolUseIdToName.set(id, toolName)
    const block: OutboundContentBlock = { kind: 'tool_use', blockId: id, toolName, inputJson: structuredClone(inputJson), inputPreview: tool.inputPreview, partial: true }
    ctx.params.onEvent({ kind: 'block', block })
    ctx.params.onEvent({ kind: 'tool_use_detected', tool: { name: toolName, id, input: inputJson && typeof inputJson === 'object' ? structuredClone(inputJson) as Record<string, any> : {} } })
  }

  private observeToolUpdate(ctx: GrokTurnContext, event: GrokEvent): void {
    const id = typeof event.toolCallId === 'string' ? event.toolCallId : ''
    if (!id) return
    if (!ctx.tools.has(id)) this.observeToolCall(ctx, { ...event, type: 'tool_call' })
    const tool = ctx.tools.get(id)!
    if (event.rawInput !== undefined) {
      const nativeName = grokNativeToolName(event) || tool.toolName
      tool.toolName = grokProductToolName(nativeName, event.rawInput)
      tool.inputJson = structuredClone(grokProductToolInput(nativeName, event.rawInput))
      tool.inputPreview = asText(tool.inputJson).slice(0, 500)
      ctx.params.toolUseIdToName.set(id, tool.toolName)
      ctx.params.onEvent({ kind: 'block', block: { kind: 'tool_use', blockId: id, toolName: tool.toolName, inputJson: structuredClone(tool.inputJson), inputPreview: tool.inputPreview, partial: false } })
    }
    const status = asText(event.status).toLowerCase()
    if (!['completed', 'complete', 'failed', 'error'].includes(status) || ctx.finalizedToolIds.has(id)) return
    const outputJson = event.rawOutput ?? event.content ?? null
    const rawOutput = grokProductToolOutput(outputJson)
    const isError = status === 'failed' || status === 'error'
    const taskId = (() => {
      const input = tool.inputJson
      if (input && typeof input === 'object' && !Array.isArray(input) && 'task_id' in input) {
        const value = (input as { task_id?: unknown }).task_id
        return typeof value === 'string' ? value : undefined
      }
      return undefined
    })()
    const output =
      isError && !rawOutput.trim()
        ? synthesizeEmptyFailedToolPreview({
            toolName: tool.toolName,
            engine: 'grok',
            taskId,
            status,
          })
        : rawOutput
    tool.output = output
    tool.outputJson = structuredClone(outputJson)
    tool.completed = true
    tool.isError = isError
    tool.durationMs = Date.now() - (ctx.toolStartedAt.get(id) ?? Date.now())
    tool.ts = Date.now()
    ctx.finalizedToolIds.add(id)
    ctx.pendingToolIds.delete(id)
    const terminationReason = isError ? 'tool_error' as const : undefined
    ctx.params.onEvent({ kind: 'block', block: { kind: 'tool_result', toolUseBlockId: id, toolName: tool.toolName, isError, output, outputJson: structuredClone(outputJson), preview: output.slice(0, 500) } })
    ctx.params.onEvent({ kind: 'tool_result_detected', result: { toolUseId: id, toolName: tool.toolName, preview: output.slice(0, 500), isError, durationMs: tool.durationMs, inputPreview: tool.inputPreview, ...(terminationReason ? { terminationReason } : {}) } })
  }

  private emitBilling(ctx: GrokTurnContext, status: 'success' | 'error'): void {
    const requestId = ctx.params.requestId
    if (!requestId || !/^[0-9a-f]{32}$/.test(requestId)) return
    const usage = ctx.lastUsage
    // Grok's reasoning_tokens is a subset of output_tokens, while the legacy
    // billing wire expects disjoint output and reasoning counters and folds
    // them together on the commercial master.
    const nonReasoningOutputTokens = Math.max(0, usage.outputTokens - usage.reasoningTokens)
    const billing: EngineBillingEvent = {
      requestId,
      ...(ctx.params.turnKey && /^[0-9a-f]{64}$/.test(ctx.params.turnKey) ? { turnKey: ctx.params.turnKey } : {}),
      ...(ctx.params.usageAttribution?.parentTurnKey ? { parentTurnKey: ctx.params.usageAttribution.parentTurnKey } : {}),
      ...(ctx.params.usageAttribution?.parentSessionId ? { parentSessionId: ctx.params.usageAttribution.parentSessionId } : {}),
      ...(ctx.params.usageAttribution?.delegateAgentId ? { delegateAgentId: ctx.params.usageAttribution.delegateAgentId } : {}),
      engineSessionId: this.stableEngineSessionId,
      status,
      // P1-11 审计:'CODEX_ERROR' 是刻意保留的字面量,不是笔误。engine-reported
      // 计费帧的 terminalCode 联合类型由 protocol(losslessTurnTape.DurableCodexBilling
      // / frames.ts billing schema)锁定为 'USER_CANCELLED' | 'CODEX_ERROR',且
      // commercial userChatBridge 按字面量匹配、未知值会被强转回 'CODEX_ERROR'。
      // 语义 = "engine 非用户取消的终态错误";引入 'GROK_ERROR' 需要先动 wire 契约。
      ...(status === 'error' ? { terminalCode: ctx.interrupted ? 'USER_CANCELLED' : 'CODEX_ERROR' } : {}),
      durationMs: Date.now() - ctx.startedAt,
      usage: {
        input_tokens: usage.inputTokens,
        output_tokens: nonReasoningOutputTokens,
        cache_read_input_tokens: usage.cacheReadTokens,
        cache_creation_input_tokens: usage.cacheWriteTokens,
        reasoning_output_tokens: usage.reasoningTokens,
      },
    }
    this.emit('billing', billing)
  }

  private abortTurnForCredits(ctx: GrokTurnContext): void {
    if (ctx.terminal || ctx.creditExhausted) return
    ctx.creditExhausted = true
    ctx.errorDetail = CREDIT_EXHAUSTED_DETAIL
    if (ctx.proc && !ctx.proc.killed) killProcessGroup(ctx.proc, 'SIGINT')
  }

  private async maybeAbortForCredits(ctx: GrokTurnContext): Promise<void> {
    if (ctx.creditExhausted || ctx.terminal) return
    const budget = ctx.params.creditBudgetFen
    if (budget === undefined) return
    const fen = await runningCostFenForUsage({
      modelId: ctx.canonicalModel,
      usage: {
        inputTokens: ctx.lastUsage.inputTokens,
        outputTokens: ctx.lastUsage.outputTokens,
        cacheReadTokens: ctx.lastUsage.cacheReadTokens,
        cacheCreationTokens: ctx.lastUsage.cacheWriteTokens,
      },
      agentId: this.opts.agentId,
      composeAgentMultiplier: true,
    })
    if (this.active !== ctx || ctx.terminal || ctx.creditExhausted) return
    if (fen === null || !shouldAbortForCreditBudget(fen, budget)) return
    this.abortTurnForCredits(ctx)
  }

  private finish(ctx: GrokTurnContext, end: GrokEvent | null): void {
    if (this.active === ctx) this.stopProcessKeepalive()
    if (ctx.terminal) return
    ctx.modelProgress.finalize()
    const creditExhausted = ctx.creditExhausted
    const upstreamStopReason = typeof end?.stopReason === 'string' ? end.stopReason : null
    if (upstreamStopReason === 'cancelled' && !creditExhausted) ctx.interrupted = true
    if (ctx.interrupted && ctx.errorDetail === null && !creditExhausted) ctx.errorDetail = 'Grok turn cancelled'
    const stopReason = creditExhausted ? 'error' : ctx.interrupted ? 'interrupted' : upstreamStopReason
    ctx.terminal = true
    const isError = ctx.errorDetail !== null
    if (
      !creditExhausted &&
      !isError &&
      !ctx.interrupted &&
      !ctx.abandoned &&
      !ctx.droppedNativeResume &&
      !ctx.elidedPlatformContext &&
      this.nativeId &&
      ctx.promptInputsKey
    ) {
      writeResumedEnvelopeState(process.env.OPENCLAUDE_HOME?.trim() || paths.home, {
        v: 1,
        engine: 'grok',
        sessionKey: this.opts.sessionKey,
        resumeId: this.nativeId,
        inputsKey: ctx.promptInputsKey,
        updatedAt: Date.now(),
      })
    }
    ctx.params.sessionTotals.turns += 1
    // Charge the tokens already consumed; master clamp still applies. Do not
    // mark USER_CANCELLED or the remaining work would be a free overage.
    this.emitBilling(ctx, creditExhausted ? 'success' : isError ? 'error' : 'success')
    if (creditExhausted) {
      ctx.params.onEvent({
        kind: 'error',
        error: ctx.errorDetail || CREDIT_EXHAUSTED_DETAIL,
        errorClass: 'insufficient_credits',
      })
    } else if (isError) {
      ctx.params.onEvent({ kind: 'error', error: ctx.errorDetail! })
    }
    ctx.params.onEvent({ kind: 'final', meta: {
      inputTokens: ctx.lastUsage.inputTokens,
      outputTokens: ctx.lastUsage.outputTokens,
      cacheReadTokens: ctx.lastUsage.cacheReadTokens,
      cacheCreationTokens: ctx.lastUsage.cacheWriteTokens,
      totalTokens: ctx.lastUsage.totalTokens,
      stopReason: stopReason ?? undefined,
      cost: 0,
    } })
    ctx.resolveSummary({
      usage: {
        cost: 0,
        inputTokens: ctx.lastUsage.inputTokens,
        outputTokens: ctx.lastUsage.outputTokens,
        cacheReadTokens: ctx.lastUsage.cacheReadTokens,
        cacheCreationTokens: ctx.lastUsage.cacheWriteTokens,
        totalTokens: ctx.lastUsage.totalTokens,
      },
      assistantText: ctx.assistantText,
      thinkingText: ctx.thinkingText,
      assistantSegments: ctx.assistantSegments.map((segment) => ({ ...segment })),
      thinkingSegments: ctx.thinkingSegments.map((segment) => ({ ...segment })),
      tools: [...ctx.tools.values()].map((tool) => structuredClone(tool)),
      runtimeEvents: [],
      stopReason,
      numTurns: typeof end?.num_turns === 'number' && Number.isFinite(end.num_turns) && end.num_turns >= 0
        ? Math.floor(end.num_turns)
        : 1,
      isError,
      ...(isError ? { errorKind: authError(ctx.errorDetail!) ? 'auth' as const : 'other' as const, errorDetail: ctx.errorDetail! } : {}),
      // Grok has no CCB-style "session ID not found" refusal. A crash / no
      // `end` is dirty native state, not a stale-resume-id signal. Borrowing
      // that flag trips sessionManager's STALE_RESUME_ID short-circuit and
      // never reaches the Grok resume-map eviction.
      staleResumeId: false,
      phantomSignals: { ...EMPTY_SIGNALS },
    })
  }

  private finishError(ctx: GrokTurnContext, detail: string): void {
    if (ctx.terminal) return
    ctx.errorDetail = detail
    this.finish(ctx, null)
  }

  private forceEnd(ctx: GrokTurnContext): void {
    if (this.active === ctx) this.stopProcessKeepalive()
    this.clearFirstStdoutTimer(ctx)
    if (ctx.terminal) return
    ctx.modelProgress.finalize()
    ctx.terminal = true
    ctx.resolveSummary(null)
  }

  private stopProcessKeepalive(): void {
    if (!this.processKeepaliveTimer) return
    clearInterval(this.processKeepaliveTimer)
    this.processKeepaliveTimer = null
  }

  private ensureProcessKeepalive(): void {
    if (this.processKeepaliveTimer) return
    const ctx = this.active
    if (!ctx || ctx.terminal || ctx.abandoned || !ctx.proc) return
    const intervalMs = resolvedProcessKeepaliveIntervalMs()
    if (intervalMs <= 0) return
    this.processKeepaliveTimer = setInterval(() => { this.tickProcessKeepalive() }, intervalMs)
    this.processKeepaliveTimer.unref()
  }

  private tickProcessKeepalive(): void {
    try {
      const ctx = this.active
      const pid = ctx?.proc?.pid
      if (!ctx || ctx.terminal || ctx.abandoned || ctx.interrupted || ctx.replacingProc || !isPidAlive(pid)) {
        this.stopProcessKeepalive()
        return
      }
      // After the first stdout byte, official Grok can think for minutes with
      // no further JSON. Keepalive then prevents the 15-minute idle watchdog
      // from killing a live CLI. Before first stdout a --resume hang is not
      // thinking: do not refresh activity, so liveness can still fire, and the
      // first-stdout watchdog can cold-start without --resume.
      if (!ctx.sawStdout) return
      // Bypass the real-progress setter: a surviving PID cannot renew itself.
      const at = Math.min(Date.now(), this.pidGraceUntil)
      if (at <= this.activityAt) return
      this.activityAt = at
      this.emit('activity')
    } catch {
      // Keepalive must never throw into the interval.
    }
  }

  interrupt(): boolean {
    const ctx = this.active
    if (!ctx?.proc || ctx.proc.killed) return false
    ctx.interrupted = true
    if (!ctx.sawEnd) this.forgetDirtyNativeSession()
    this.clearFirstStdoutTimer(ctx)
    killProcessGroup(ctx.proc, 'SIGINT')
    return true
  }

  /** Stop has to reach a terminal state even when a tool descendant escapes
   * the CLI's process group and keeps this turn's stdout open. Escalate to a
   * process-group SIGKILL, then put a deadline on the close barrier: an
   * unbounded wait leaves the turn without a terminal event and the client
   * stuck in "stopping" indefinitely. */
  async shutdown(): Promise<void> {
    const ctx = this.active
    if (!ctx) return
    if (ctx.procClosed) {
      await this.waitForOutputDrain()
      return
    }
    const grace = shutdownTimeoutMs(
      'OPENCLAUDE_GROK_SHUTDOWN_GRACE_MS',
      GROK_SHUTDOWN_GRACE_DEFAULT_MS,
    )
    const closeBarrier = this.drain
    let proc = ctx.proc
    if (!proc) {
      // Stop can land while submitTurn() is still composing the prompt. There
      // is nothing to signal yet and the barrier only resolves through a child
      // that does not exist, so give the spawn a bounded chance to appear
      // instead of either blocking Stop or stranding a CLI we could have
      // killed a moment later.
      if (await waitForCloseWithin(closeBarrier, grace)) return
      proc = ctx.proc
      if (!proc) {
        log.error('grok turn never spawned a child before shutdown', {
          sessionKey: this.opts.sessionKey,
        })
        this.abandonTurn(ctx, null, 'grok never started')
        return
      }
    }
    killProcessGroup(proc, 'SIGTERM')
    let closed = await waitForCloseWithin(closeBarrier, grace)
    if (!closed) {
      killProcessGroup(proc, 'SIGKILL')
      closed = await waitForCloseWithin(
        closeBarrier,
        shutdownTimeoutMs(
          'OPENCLAUDE_GROK_SHUTDOWN_FINAL_DRAIN_MS',
          GROK_SHUTDOWN_FINAL_DRAIN_DEFAULT_MS,
        ),
      )
    }
    if (closed) return
    log.error('grok stdout never closed after process-group SIGKILL', {
      sessionKey: this.opts.sessionKey,
      pid: proc.pid,
    })
    this.abandonTurn(ctx, proc, 'grok did not exit after SIGKILL')
  }
  /** Finish a turn we can no longer reach, in full, right here.
   *
   * Leaving any of it to 'close' is what makes an escaped descendant
   * dangerous: it can hold the pipe for hours, and by then the barrier and
   * `active` belong to a later turn that a stale handler would resolve and
   * terminate early. */
  private abandonTurn(
    ctx: GrokTurnContext,
    proc: ChildProcessByStdio<null, Readable, Readable> | null,
    detail: string,
  ): void {
    if (this.active === ctx) this.stopProcessKeepalive()
    this.clearFirstStdoutTimer(ctx)
    if (!ctx.sawEnd) this.forgetDirtyNativeSession()
    cleanupPromptDir(ctx)
    ctx.abandoned = true
    if (proc) detachChildStdio(proc)
    if (!ctx.terminal) this.finishError(ctx, detail)
    ctx.resolveDrain?.()
    ctx.resolveDrain = null
    if (this.active === ctx) this.active = null
    if (proc) {
      try { proc.unref() } catch { /* already detached */ }
    }
  }

  waitForOutputDrain(): Promise<void> { return this.drain }
  readCompactionHandoffSince(compactStartedAt: number): Promise<NativeModelHandoffArtifact> {
    if (!this.nativeId) return Promise.reject(new Error('GROK_COMPACTION_SESSION_NOT_READY'))
    return readLatestGrokNativeHandoff(grokRuntimeHome(prepareGrokHome(), this.currentModel), this.nativeId, compactStartedAt)
  }

  get nativeSessionId(): string | null { return this.nativeId }
  clearSessionId(): void {
    this.nativeId = null
    clearResumedEnvelopeState(process.env.OPENCLAUDE_HOME?.trim() || paths.home, 'grok', this.opts.sessionKey)
  }
  setResumeSessionId(sessionId: string): void { this.nativeId = sessionId }
  setModel(model: string | undefined): void {
    const nextFast = model === 'grok-build-fast'
    const currentFast = this.currentModel === 'grok-build-fast'
    if (nextFast !== currentFast) this.nativeId = null
    this.currentModel = model
  }
  get model(): string | undefined { return this.currentModel }
  setEffortLevel(level: string | undefined): void { this.currentEffort = level }
  get effortLevel(): string | undefined { return this.currentEffort }
  setTraceId(traceId: string | undefined): void { this.traceId = traceId }
  setGoalState(goal: GoalStateSnapshot | null): Promise<void> {
    this.platformGoal = goal ? structuredClone(goal) : null
    return Promise.resolve()
  }
  updateConfig(config: OpenClaudeConfig): void { this.opts.config = config }
  setToolsets(toolsets: string[] | undefined): void { this.currentToolsets = toolsets }
  get toolsets(): string[] | undefined { return this.currentToolsets }
  setExecutionTarget(target: ExecutionTarget): void {
    if (target.kind !== 'local') throw new Error('Grok engine supports local execution only')
    this.currentTarget = target
  }
  get executionTarget(): ExecutionTarget { return this.currentTarget }
  sendPermissionResponse(_requestId: string, _response: unknown): boolean { return false }
  getPartialSnapshot(): PartialSnapshot { return snapshotOf(this.active) }
  get pendingToolCalls(): number { return this.active?.pendingToolIds.size ?? 0 }
  get isRunning(): boolean { return !!this.active?.proc && !this.active.proc.killed && !this.active.terminal }
  getBoundRepoBinding(): { selectionVersion: number; workspaceDir: string } | null { return null }
}

export const _internals = {
  promptText,
  assembleGrokPrompt,
  promptWithStoredGoal(adapter: GrokAdapter, platformContent: string, input: string): string {
    const goal = (adapter as unknown as { platformGoal: GoalStateSnapshot | null }).platformGoal
    return assembleGrokPrompt(GROK_PREAMBLE, platformContent, input, goal)
  },
  PROCESS_KEEPALIVE_INTERVAL_DEFAULT_MS,
  PROCESS_KEEPALIVE_INTERVAL_MIN_MS,
  PROCESS_KEEPALIVE_INTERVAL_MAX_MS,
  FIRST_STDOUT_DEFAULT_MS,
  setProcessKeepaliveTestHooks(hooks: GrokProcessKeepaliveTestHooks | null): void {
    processKeepaliveTestHooks = hooks
  },
}

registerEngine('grok', (opts) => new GrokAdapter(opts))
