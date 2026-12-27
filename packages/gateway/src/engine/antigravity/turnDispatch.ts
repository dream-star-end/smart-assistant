/**
 * Turn dispatch, persistent warm-pool spawning, and preheat orchestration
 * extracted from AntigravityAdapter to keep each module compact and single-purpose (OCV5-1133).
 */
import { antigravityNodeOptionsSetting } from '../../gatewayRuntimeSettings.js'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS, antigravityCliModelId } from '@openclaude/protocol'
import { createLogger } from '../../logger.js'
import { decideEngineCwd } from '../../engineCwd.js'
import { isRegisteredAssistantOrchestrator } from '../assistantOrchestratorHook.js'
import type { EngineCreateOpts } from '../registry.js'
import type { TurnParams } from '../engineAdapter.js'
import {
  ANTIGRAVITY_MEMORY_MCP_TOOLS,
  antigravityRoot,
  cleanupAntigravityLaunch,
  projectAntigravityPlatform,
  type AntigravityPlatformInput,
  type AntigravityPlatformProjection,
} from '../antigravityPlatform.js'
import {
  prepareAntigravityNativeTrajectory,
  verifyAntigravityNativeBinary,
  type AntigravityNativeBinding,
} from '../antigravityNativeTrajectory.js'
import {
  antigravityNodeOptions,
  validateAntigravityRoute,
  type AntigravityDeliveryDependencies,
  type AntigravityRouteOverride,
  type AntigravityTimingTestHooks,
  type TurnContext,
} from './types.js'
import { ensureToolBackfiller } from './streamProtocol.js'
import {
  ensureSwarmWatcher,
  ensureThinkingWatcher,
  spawnAntigravityChild,
  type AntigravityLifecycleHost,
} from './turnLifecycle.js'
import {
  sharedAntigravityTrajectoryBaselineCache,
  type ComposedPlatformContent,
} from './turnPrepCache.js'
import { buildAntigravityProjectionFingerprint } from './projectionReuse.js'
import { AntigravityLocalRouteProxy } from './localRouteProxy.js'
import {
  AntigravityPersistentProcess,
  resolveAntigravityPersistentIdleMs,
  resolveAntigravityPersistentMode,
} from './persistentProcess.js'

const log = createLogger({ module: 'antigravityAdapter' })

export interface AntigravityPreheatOptions {
  readonly reason?: string
  readonly model?: string
  readonly effort?: string
  readonly route?: AntigravityRouteOverride | null
}

export interface AntigravityDispatchHost {
  readonly opts: EngineCreateOpts
  readonly deliveryDeps: AntigravityDeliveryDependencies
  readonly lifecycleHost: AntigravityLifecycleHost
  resolveHostBin(): string | null
  getTimingHooks(): AntigravityTimingTestHooks | null
  getRoute(): AntigravityRouteOverride | null
  getNativeId(): string | null
  getCurrentModel(): string | undefined
  getCurrentEffort(): string | undefined
  getToolsets?(): readonly string[] | undefined
  getTraceId(): string | undefined
  getActive(): TurnContext | null
  getPersistentProc(): AntigravityPersistentProcess | null
  setPersistentProc(proc: AntigravityPersistentProcess | null): void
  retirePersistentProcess(reason: string): Promise<void>
  cliBin(): string
  retireIfAborted(ctx: TurnContext): boolean
  buildTurnProjection(
    ctx: TurnContext,
    route: AntigravityRouteOverride,
    readOnly: boolean,
    hermeticNoTools: boolean,
    workspaceCwd: string,
  ): AntigravityPlatformProjection
  buildTurnSpawnEnv(
    projection: AntigravityPlatformProjection,
    cloudCodeUrl: string,
    readOnly: boolean,
    hermeticNoTools: boolean,
    turnReapTag: string,
  ): NodeJS.ProcessEnv
  composePlatformContent(
    repoSnapshot: ReturnType<NonNullable<EngineCreateOpts['getRepoSnapshot']>> | null,
    availableMcpTools: string[],
    cwdDecision: ReturnType<typeof decideEngineCwd>,
    readOnly?: boolean,
    overrides?: { model?: string; effort?: string },
  ): Promise<ComposedPlatformContent>
  emitSpawnEvent(payload: { resumed: boolean; argv: string[]; persistent?: boolean; preheated?: boolean }): void
}

export function buildAntigravityPlatformInput(
  host: AntigravityDispatchHost,
  route: AntigravityRouteOverride,
  readOnly: boolean,
  hermeticNoTools: boolean,
  workspaceCwd: string,
  extra?: {
    traceId?: string
    consultTurn?: TurnParams['consultTurn']
    turnKey?: string
    swarmPlaybookPolicy?: NonNullable<TurnParams['antigravitySwarmCompaction']>['playbookPolicy']
  },
): AntigravityPlatformInput {
  const opts = host.opts
  return {
    systemHelpContextFile: opts.systemHelpContextFile,
    credential: {
      accessToken: route.accessToken,
      accessTokenExpiresAt: route.accessTokenExpiresAt,
      ...(route.idToken ? { idToken: route.idToken } : {}),
    },
    identityCompat: opts.identityCompat,
    agentId: opts.agentId,
    projectId: opts.projectId,
    sessionKey: opts.sessionKey,
    traceId: extra?.traceId,
    gatewayPort: opts.config.gateway.port,
    gatewayToken: opts.config.gateway.accessToken ?? '',
    delegationDepth: opts.delegationDepth ?? 0,
    ...(extra?.consultTurn && extra?.turnKey
      ? {
          consultTurn: {
            turnKey: extra.turnKey,
            turnIndex: extra.consultTurn.turnIndex,
            configVersion: extra.consultTurn.configVersion,
          },
        }
      : {}),
    claudeCodePath: opts.config.auth.claudeCodePath,
    skillEvalMode: opts.skillEvalMode,
    skillEvalExclude: opts.skillEvalExclude,
    skillEvalDraft: opts.skillEvalDraft,
    skillTrainRunId: opts.skillTrainRunId,
    hostBin: readOnly || isRegisteredAssistantOrchestrator(opts.sessionKey) ? null : host.resolveHostBin(),
    readOnly,
    hermeticNoTools,
    assistantOrchestrator: isRegisteredAssistantOrchestrator(opts.sessionKey),
    workspaceCwd,
    requestedConversationId: host.getNativeId(),
    swarmPlaybookPolicy: extra?.swarmPlaybookPolicy,
    config: opts.config,
    effectiveProvider: opts.agentProvider ?? opts.config.provider ?? 'antigravity',
    agentToolsets: host.getToolsets ? host.getToolsets() : opts.agentToolsets,
    agentMcpServers: opts.agentMcpServers,
  }
}

export function buildPersistentLaunchFingerprint(
  cliBin: string,
  cliModel: string,
  cwd: string,
  platformInput: AntigravityPlatformInput,
): string {
  const { credential: _cred, traceId: _trace, ...invariantInput } = platformInput
  const projectionFp = buildAntigravityProjectionFingerprint(invariantInput)
  return createHash('sha256')
    .update(
      JSON.stringify([
        'agy-persistent-v1',
        cliBin,
        cliModel,
        cwd,
        projectionFp,
        antigravityNodeOptions(antigravityNodeOptionsSetting()),
      ]),
      'utf8',
    )
    .digest('hex')
}

export function buildAntigravityCliArgs(cliModel: string, conversationId: string | null): string[] {
  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--model', cliModel,
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
  ]
  if (conversationId) args.push('--conversation', conversationId)
  return args
}

export async function prepareNativeTrajectoryForTurn(
  host: AntigravityDispatchHost,
  ctx: TurnContext,
  bin: string,
  conversationsDir: string,
  line: string,
): Promise<AntigravityNativeBinding> {
  const customPrepare = host.deliveryDeps.nativeTrajectory?.prepare
  if (customPrepare) {
    return customPrepare({
      cliPath: bin,
      conversationsDir,
      requestedResumeId: ctx.requestedConversationId ?? undefined,
      message: JSON.parse(line).message as { content: string },
    })
  }
  if (ctx.requestedConversationId) {
    const cached = sharedAntigravityTrajectoryBaselineCache.lookupResumed(
      conversationsDir,
      ctx.requestedConversationId,
      bin,
    )
    if (cached.hit !== 'miss') return cached.binding
    const binding = await prepareAntigravityNativeTrajectory({
      cliPath: bin,
      conversationsDir,
      requestedResumeId: ctx.requestedConversationId,
      message: JSON.parse(line).message as { content: string },
    })
    sharedAntigravityTrajectoryBaselineCache.recordPrepared(
      conversationsDir,
      ctx.requestedConversationId,
      bin,
      binding,
    )
    return binding
  }
  return prepareAntigravityNativeTrajectory({
    cliPath: bin,
    conversationsDir,
    message: JSON.parse(line).message as { content: string },
  })
}

export async function runAntigravityPreheat(
  host: AntigravityDispatchHost,
  opts?: AntigravityPreheatOptions,
): Promise<void> {
  const active = host.getActive()
  if (active && !active.terminal && !active.abandoned) return
  const hermeticNoTools = host.opts.hermeticNoTools === true
  const effectiveModel = opts?.model ?? host.getCurrentModel()
  const effectiveEffort = opts?.effort ?? host.getCurrentEffort()
  const cliModel = antigravityCliModelId(effectiveModel, effectiveEffort)
  const repoSnapshot = host.opts.sessionId && host.opts.getRepoSnapshot
    ? host.opts.getRepoSnapshot(host.opts.sessionId)
    : null
  const cwdDecision = decideEngineCwd({
    agentBaseDir: host.opts.agentBaseDir,
    repoSnapshot,
    projectBound: Boolean(host.opts.projectId),
  })
  const bin = host.cliBin()
  const assistantOrchestrator = isRegisteredAssistantOrchestrator(host.opts.sessionKey)
  const expectedMcpTools = !hermeticNoTools && Boolean(host.opts.config.gateway.accessToken)
    ? assistantOrchestrator
      ? [...ASSISTANT_ORCHESTRATOR_ALLOWED_MCP_TOOLS]
      : [...ANTIGRAVITY_MEMORY_MCP_TOOLS]
    : []

  await Promise.allSettled([
    host.composePlatformContent(repoSnapshot, expectedMcpTools, cwdDecision, hermeticNoTools, {
      model: effectiveModel,
      effort: effectiveEffort,
    }),
    verifyAntigravityNativeBinary(bin),
    (async () => {
      const nativeId = host.getNativeId()
      if (!nativeId) return
      const conversationsDir = join(antigravityRoot(), 'home', '.gemini', 'antigravity-cli', 'conversations')
      const lookup = sharedAntigravityTrajectoryBaselineCache.lookupResumed(conversationsDir, nativeId, bin)
      if (lookup.hit === 'miss') {
        const binding = await prepareAntigravityNativeTrajectory({
          cliPath: bin,
          conversationsDir,
          requestedResumeId: nativeId,
          message: { content: '' },
        })
        sharedAntigravityTrajectoryBaselineCache.recordPrepared(conversationsDir, nativeId, bin, binding)
      }
    })(),
  ])

  const activeAfterPrep = host.getActive()
  if (activeAfterPrep && !activeAfterPrep.terminal && !activeAfterPrep.abandoned) return
  if (resolveAntigravityPersistentMode() !== 'on' || hermeticNoTools || !cliModel) return
  const rawRoute = opts?.route !== undefined ? opts.route : host.getRoute()
  if (!rawRoute) return
  let route: AntigravityRouteOverride
  try {
    route = validateAntigravityRoute(rawRoute)
  } catch {
    return
  }

  const nativeId = host.getNativeId()
  const platformInput = buildAntigravityPlatformInput(host, route, false, false, cwdDecision.cwd, {
    traceId: host.getTraceId(),
  })
  const persistentFingerprint = buildPersistentLaunchFingerprint(bin, cliModel, cwdDecision.cwd, platformInput)
  if (host.getPersistentProc()?.canServe(persistentFingerprint, nativeId)) return

  await host.retirePersistentProcess('preheat_rebuild')
  const activeAfterRetire = host.getActive()
  if (activeAfterRetire && !activeAfterRetire.terminal && !activeAfterRetire.abandoned) return

  let projection: AntigravityPlatformProjection | null = null
  let routeProxy: AntigravityLocalRouteProxy | null = null
  try {
    projection = projectAntigravityPlatform(platformInput)
    routeProxy = await AntigravityLocalRouteProxy.start(route.baseUrl)
    const args = buildAntigravityCliArgs(cliModel, nativeId)
    const turnReapTag = randomUUID()
    const env = host.buildTurnSpawnEnv(projection, routeProxy.baseUrl, false, false, turnReapTag)
    const persistent = new AntigravityPersistentProcess({
      bin,
      args,
      env,
      cwd: cwdDecision.cwd,
      projection,
      routeProxy,
      fingerprint: persistentFingerprint,
      initialResumeId: nativeId,
      sessionKey: host.opts.sessionKey,
      turnReapTag,
      idleMs: resolveAntigravityPersistentIdleMs(host.getTimingHooks()?.persistentIdleMs),
      onDetached: (inst) => { if (host.getPersistentProc() === inst) host.setPersistentProc(null) },
    })
    persistent.enterPreheatedIdle()
    host.setPersistentProc(persistent)
    host.emitSpawnEvent({ resumed: Boolean(nativeId), argv: [...args], persistent: true, preheated: true })
    log.info('antigravity_persistent_preheated', {
      sessionKey: host.opts.sessionKey,
      reason: opts?.reason ?? 'unspecified',
      pid: persistent.pid,
      resumed: Boolean(nativeId),
      cliModel,
    })
  } catch (err) {
    routeProxy?.close()
    if (projection) cleanupAntigravityLaunch(projection, { persistSummaryCache: false })
    log.warn('antigravity_preheat_spawn_failed', {
      sessionKey: host.opts.sessionKey,
      err: String((err as Error)?.message ?? err),
    })
  }
}

export async function dispatchAntigravityTurnProcess(params: {
  readonly host: AntigravityDispatchHost
  readonly ctx: TurnContext
  readonly route: AntigravityRouteOverride
  readonly platformInput: AntigravityPlatformInput
  readonly bin: string
  readonly args: string[]
  readonly cwd: string
  readonly line: string
  readonly readOnly: boolean
  readonly hermeticNoTools: boolean
  readonly persistentEligible: boolean
  readonly persistentFingerprint: string | null
  readonly reusablePersistent: AntigravityPersistentProcess | null
}): Promise<void> {
  const { host, ctx, route, platformInput, bin, args, cwd, line, readOnly, hermeticNoTools, persistentEligible, persistentFingerprint } = params
  let reusablePersistent = params.reusablePersistent

  const spawnSingleTurnFallback = (fallbackReason?: string): void => {
    if (ctx.terminal || ctx.abandoned) return
    if (fallbackReason) {
      ctx.timing.once('pre_output_fallback')
      ctx.timing = ctx.timing.fork(2)
      log.info('antigravity_single_turn_fallback_spawn', {
        sessionKey: host.opts.sessionKey,
        traceId: ctx.params.traceId,
        reason: fallbackReason,
        conversationId: ctx.requestedConversationId,
      })
    }
    if (!ctx.projection) {
      host.buildTurnProjection(ctx, route, readOnly, hermeticNoTools, cwd)
    }
    const activeProj = ctx.projection!
    if (ctx.requestedConversationId) {
      ensureSwarmWatcher(ctx, ctx.requestedConversationId, host.lifecycleHost)
      ensureThinkingWatcher(ctx, ctx.requestedConversationId, host.lifecycleHost)
      ensureToolBackfiller(ctx)?.captureStartOffset()
    }
    const env = host.buildTurnSpawnEnv(activeProj, route.baseUrl, readOnly, hermeticNoTools, ctx.turnReapTag)
    ctx.timing.once('process_cold')
    spawnAntigravityChild(ctx, { bin, args, env, cwd, line }, host.lifecycleHost)
  }

  if (!persistentEligible || !persistentFingerprint) {
    spawnSingleTurnFallback()
    return
  }

  let fallbackTriggered = false
  const onPreOutputFallback = (reason: string): void => {
    if (fallbackTriggered || ctx.terminal || ctx.abandoned) return
    fallbackTriggered = true
    spawnSingleTurnFallback(reason)
  }

  if (reusablePersistent && reusablePersistent.canServe(persistentFingerprint, host.getNativeId())) {
    const res = reusablePersistent.dispatchTurn(
      ctx,
      { line, route, platformInput, host: host.lifecycleHost, onPreOutputFallback },
      true,
    )
    if (res.dispatched) {
      log.info('antigravity_persistent_turn_reused', {
        sessionKey: host.opts.sessionKey,
        traceId: ctx.params.traceId,
        pid: reusablePersistent.pid,
        completedTurns: reusablePersistent.completedTurns,
        conversationId: reusablePersistent.conversationId,
      })
      return
    }
    if (res.retirement) {
      // A fresh lease may reuse the sticky path. Finish shutting down its old
      // reader before installing new credentials, and honour stop while waiting.
      await res.retirement
      if (host.retireIfAborted(ctx)) return
    }
    onPreOutputFallback(res.reason)
    return
  }

  if (reusablePersistent) {
    reusablePersistent = null
    host.buildTurnProjection(ctx, route, readOnly, hermeticNoTools, cwd)
  }
  const activeProjection = ctx.projection!
  let routeProxy: AntigravityLocalRouteProxy | null = null
  try {
    routeProxy = await AntigravityLocalRouteProxy.start(route.baseUrl)
    if (host.retireIfAborted(ctx)) {
      routeProxy.close()
      return
    }
    const env = host.buildTurnSpawnEnv(activeProjection, routeProxy.baseUrl, readOnly, hermeticNoTools, ctx.turnReapTag)
    const persistent = new AntigravityPersistentProcess({
      bin,
      args,
      env,
      cwd,
      projection: activeProjection,
      routeProxy,
      fingerprint: persistentFingerprint,
      initialResumeId: ctx.requestedConversationId,
      sessionKey: host.opts.sessionKey,
      turnReapTag: ctx.turnReapTag,
      idleMs: resolveAntigravityPersistentIdleMs(host.getTimingHooks()?.persistentIdleMs),
      onDetached: (inst) => { if (host.getPersistentProc() === inst) host.setPersistentProc(null) },
    })
    host.setPersistentProc(persistent)
    host.emitSpawnEvent({ resumed: args.includes('--conversation'), argv: [...args], persistent: true })
    const res = persistent.dispatchTurn(
      ctx,
      { line, route, platformInput, host: host.lifecycleHost, onPreOutputFallback },
      false,
    )
    if (!res.dispatched) onPreOutputFallback(res.reason)
  } catch (err) {
    routeProxy?.close()
    log.warn('antigravity_persistent_spawn_fallback', {
      sessionKey: host.opts.sessionKey,
      traceId: ctx.params.traceId,
      err: String((err as Error)?.message ?? err),
    })
    spawnSingleTurnFallback('persistent_spawn_error')
  }
}
