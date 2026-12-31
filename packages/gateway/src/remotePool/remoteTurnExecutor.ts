/**
 * Single-turn execution coordinator for `RemoteContainerLane`:
 * validates turn authority/content, coordinates relay admission, lease renewal,
 * active turn poll loop, concurrent tool pump, and broker/host tool delivery.
 */
import {
  isRemoteDriverChildSessionKey,
  remoteCodexBaseId,
  remoteCanonicalSha256,
  type AuthorityKeyring,
  type ModelAuthorityPayload,
  type PromptPrivacyPolicy,
  type RemoteDriverExecutionBackend,
  type RemoteDriverTurnContentBlock,
  type RemotePendingToolRequest,
} from '@openclaude/protocol'
import type { TurnParams } from '../engine/engineAdapter.js'
import { isTopLevelCollabAgent, isTopLevelInteractiveSessionKey } from '../contracts/engineCollaboration.js'
import type { RemoteConsultBinding } from '../callerIdentity.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import {
  isAllowedInReadOnlyTurn,
  isEffectiveSwarmReadOnlyTurn,
  type RemoteLaneToolBroker,
  type SelfhostRemoteLaneBrokerBinding,
} from './containerLaneBroker.js'
import { REMOTE_DRIVER_CONTRACT, normalizeRemoteEffort, validateRemoteCodexTurn } from './driverContract.js'
import type { RemoteObservationGate } from './observationGate.js'
import {
  adoptRenewedAdmittedLease,
  startTurnLeaseRenewal,
  verifyDeliveryLease,
  verifyTurnAuthorityAndLease,
  type RemoteAdmittedIdentity,
} from './remoteLeaseManager.js'
import {
  RemoteStreamUnsupportedError,
  pauseRemoteTransport,
  type RemotePoolRelayClient,
} from './remotePoolTransport.js'
import {
  buildWireCatalogTools,
  extractRemoteTurnContent,
  extractRemoteTurnPrompt,
  normalizeRemoteServiceTier,
  resolveRemoteTurnVisionContent,
  type ActiveLaneTurn,
  type LaneToolHost,
  type RemoteContainerLaneOptions,
  type RemoteContainerTurnOutcome,
  type RemoteTurnHandlers,
} from './remoteToolHostLifecycle.js'
import { isConcurrentReadOnlyToolCall } from './swarmReadOnlyLeasePolicy.js'
import {
  REMOTE_V4_PROMPT_MAX_BYTES,
  REMOTE_V4_TOOL_INPUT_MAX_BYTES,
  cc5RemotePrompt,
  toHostSessionUuid,
  validateCc5NativeToolInput,
  type Cc5ToolCatalog,
  type Cc5ToolResult,
} from './toolCatalog.js'
import {
  DEFAULT_REMOTE_READ_ONLY_CONCURRENCY,
  RemoteToolScheduler,
  executeLaneToolViaBrokerOrHost,
  runConcurrentToolPump,
  settleScheduledToolOutcome,
} from './toolExecutionPool.js'
import { remotePoolNeed, type RemotePoolBinding } from './types.js'

const POLL_IDLE_MS = 15
const TOOL_IDLE_MS = 20
const STREAM_RECONNECT_BACKOFF_MS: readonly number[] = [10, 25, 50]
const STREAM_TOOL_SAFETY_WAIT_MS = 2_000

export interface LaneToolCatalogFingerprintInput {
  readonly supportsVision?: boolean
  readonly swarmMcpKey: string
  readonly agentToolsets?: readonly string[]
  readonly assistantOrchestrator?: boolean
}

/** Preserve toolset boundaries: a single name may contain a comma. */
export function laneToolsetsKey(toolsets: readonly string[] | undefined): string {
  return JSON.stringify([...(toolsets ?? [])].sort())
}

/** Deterministic cache key for container-side ToolHost + compiled `Cc5ToolCatalog` reuse. */
export function computeLaneToolCatalogFingerprint(
  input: LaneToolCatalogFingerprintInput,
): string {
  const visionFlag =
    input.supportsVision === true ? '1' : input.supportsVision === false ? '0' : 'u'
  const toolsetsKey = laneToolsetsKey(input.agentToolsets)
  const orchestratorFlag = input.assistantOrchestrator ? '1' : '0'
  return `v:${visionFlag}|s:${input.swarmMcpKey}|t:${toolsetsKey}|o:${orchestratorFlag}`
}

export interface LaneWirePromptCache {
  catalogRef?: Cc5ToolCatalog
  wireTools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
  instructionsCatalogRef?: Cc5ToolCatalog
  instructionsBasePrompt?: string
  instructionsPromptCwd?: string
  instructions?: string
}

/**
 * Reuse compiled wire tool declarations & composed remote prompt across continuation turns
 * when catalog, base prompt, and workspace CWD are unchanged.
 */
export function resolveCachedWireToolsAndInstructions(
  cache: LaneWirePromptCache,
  input: {
    readonly catalog: Cc5ToolCatalog
    readonly basePrompt: string
    readonly promptCwd: string
    readonly maxPromptBytes?: number
  },
): {
  readonly wireTools: Array<{
    name: string
    description: string
    inputSchema: Record<string, unknown>
  }>
  readonly instructions: string
  readonly wireToolsHit: boolean
  readonly instructionsHit: boolean
} {
  let wireToolsHit = false
  let wireTools = cache.wireTools
  if (cache.catalogRef === input.catalog && wireTools !== undefined) {
    wireToolsHit = true
  } else {
    wireTools = buildWireCatalogTools(input.catalog)
    cache.catalogRef = input.catalog
    cache.wireTools = wireTools
  }

  let instructionsHit = false
  let instructions = cache.instructions
  if (
    cache.instructionsCatalogRef === input.catalog &&
    cache.instructionsBasePrompt === input.basePrompt &&
    cache.instructionsPromptCwd === input.promptCwd &&
    instructions !== undefined
  ) {
    instructionsHit = true
  } else {
    instructions = cc5RemotePrompt(
      input.basePrompt,
      input.catalog,
      input.promptCwd,
      input.maxPromptBytes ?? REMOTE_V4_PROMPT_MAX_BYTES,
    )
    cache.instructionsCatalogRef = input.catalog
    cache.instructionsBasePrompt = input.basePrompt
    cache.instructionsPromptCwd = input.promptCwd
    cache.instructions = instructions
  }

  return { wireTools, instructions, wireToolsHit, instructionsHit }
}

/**
 * Non-destructive helper to prewarm container-side ToolHost & compiled tool catalog
 * without touching active turns or tearing down the lane.
 */
export async function preheatLaneToolCatalog(input: {
  readonly isStopped: () => boolean
  readonly isFenced: () => boolean
  readonly hasActiveTurn: () => boolean
  readonly isCatalogWarm: () => boolean
  /** Undefined means a foreground turn or revision superseded this warm-up. */
  readonly ensureTools: () => Promise<Cc5ToolCatalog | undefined>
}): Promise<boolean> {
  if (input.isStopped() || input.isFenced() || input.hasActiveTurn()) {
    return false
  }
  if (input.isCatalogWarm()) {
    return true
  }
  const catalog = await input.ensureTools()
  return catalog !== undefined && !input.isStopped() && !input.isFenced()
}

export interface ValidatedLaneTurnSubmission {
  readonly authority: string
  readonly lease: string
  readonly turnKey: string
  readonly payload: ModelAuthorityPayload
  readonly prompt: string
  readonly readOnly: boolean
  readonly consult?: Readonly<RemoteConsultBinding>
  readonly codexTurnEffort?: 'ultra' | 'persistent'
  readonly serviceTier?: 'standard' | 'fast' | 'ultrafast'
  readonly content?: readonly RemoteDriverTurnContentBlock[]
}

export function validateLaneTurnSubmission(input: {
  readonly params: TurnParams
  readonly hermeticNoTools?: boolean
  readonly parent?: Pick<EngineCreateOpts, 'agentId' | 'sessionKey' | 'delegationDepth' | 'advisorExecutionLock'>
  readonly failure?: Error
  readonly isStopping: boolean
  readonly keyring: AuthorityKeyring
  readonly binding: Readonly<RemotePoolBinding>
  readonly backend: RemoteDriverExecutionBackend
  readonly seenAuthorityTurnIds: Set<string>
}): ValidatedLaneTurnSubmission {
  // V4 never runs a locked/no-tools advisor child. A top-level parent can
  // request consultation only through the local, authenticated ToolHost.
  remotePoolNeed(!input.hermeticNoTools && !input.parent?.advisorExecutionLock, 'REMOTE_ADAPTER_PROFILE_UNSUPPORTED')
  const { consultTurn } = input.params
  if (consultTurn !== undefined) {
    const parent = input.parent
    remotePoolNeed(
      parent && parent.sessionKey === input.binding.sessionKey &&
        REMOTE_DRIVER_CONTRACT.authorityCapabilities[input.binding.authorityEngine]?.supportsAdvisor === true &&
        !input.params.collabAgentPolicy && !input.params.antigravitySwarmCompaction?.swarmMode &&
        isTopLevelCollabAgent(parent.agentId) && isTopLevelInteractiveSessionKey(parent.sessionKey) &&
        !isRemoteDriverChildSessionKey(parent.sessionKey) && (parent.delegationDepth ?? 0) === 0 &&
        Number.isSafeInteger(consultTurn?.turnIndex) && consultTurn.turnIndex > 0 &&
        typeof consultTurn.configVersion === 'string' && consultTurn.configVersion.trim().length > 0,
      'REMOTE_CONSULT_PARENT_INVALID',
    )
  }
  remotePoolNeed(!input.failure, input.failure?.message ?? 'REMOTE_LANE_FENCED')
  remotePoolNeed(!input.isStopping, 'REMOTE_LANE_CLOSED')
  const authority = input.params.modelAuthority?.authorityEnvelope
  const lease = input.params.modelAuthority?.leaseEnvelope
  const turnKey = input.params.turnKey
  remotePoolNeed(
    typeof authority === 'string' &&
      typeof lease === 'string' &&
      typeof turnKey === 'string' &&
      /^[a-f0-9]{64}$/.test(turnKey),
    'REMOTE_TURN_AUTHORITY_MISSING',
  )
  const prompt = extractRemoteTurnPrompt(input.params.input)
  remotePoolNeed(prompt.trim().length > 0, 'REMOTE_PROMPT_EMPTY')

  const serviceTier = normalizeRemoteServiceTier(input.params.serviceTier)
  const content = extractRemoteTurnContent(input.params.input)
  const payload = verifyTurnAuthorityAndLease({
    authority,
    lease,
    keyring: input.keyring,
    binding: input.binding,
    backend: input.backend,
    seenAuthorityTurnIds: input.seenAuthorityTurnIds,
  })
  const policy = input.params.collabAgentPolicy
  const codexTurnEffort = validateRemoteCodexTurn(input.binding, payload.executionDescriptor.capabilityProfile, {
    effort: typeof policy === 'object' ? policy?.effort : undefined,
    serviceTier,
    readOnly: input.params.readOnly,
  })
  return {
    authority,
    lease,
    turnKey,
    payload,
    prompt,
    readOnly: input.params.readOnly === true,
    ...(consultTurn ? { consult: Object.freeze({
      turnKey, turnIndex: consultTurn.turnIndex, configVersion: consultTurn.configVersion,
      traceId: input.params.traceId,
    }) } : {}),
    ...(codexTurnEffort ? { codexTurnEffort } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(content !== undefined ? { content } : {}),
  }
}

export interface ServeToolDeliveryContext {
  readonly turn: ActiveLaneTurn
  readonly delivery: {
    readonly authority: string
    readonly lease: string
    readonly turnKey: string
    readonly request: RemotePendingToolRequest
    readonly cancelled?: boolean
    readonly cancelReason?: string
  }
  readonly handlers: RemoteTurnHandlers
  readonly scheduler: RemoteToolScheduler
  readonly loopSignal: AbortSignal
  readonly binding: Readonly<RemotePoolBinding>
  readonly sessionKey: string
  readonly keyring: AuthorityKeyring
  readonly observation: RemoteObservationGate
  readonly client: RemotePoolRelayClient
  readonly laneOptions: RemoteContainerLaneOptions
  readonly getAdmitted: () => RemoteAdmittedIdentity | undefined
  readonly getClientToolName: (remoteAlias: string) => string | undefined
  readonly getToolInputSchema: (remoteAlias: string) => Record<string, unknown> | undefined
  readonly getSelfhostBrokerBinding: () => SelfhostRemoteLaneBrokerBinding | undefined
  readonly getDefaultBroker: () => RemoteLaneToolBroker | undefined
  readonly getHost: () => LaneToolHost | undefined
  readonly ensureToolsForRecovery: () => Promise<void>
  readonly activeBrokerCallIds: Set<string>
  readonly isStopping: () => boolean
  readonly getFailure: () => Error | undefined
}

function validateToolDeliveryAdmission(ctx: ServeToolDeliveryContext): {
  readonly admitted: RemoteAdmittedIdentity
  readonly clientToolName: string
} {
  const admitted = ctx.getAdmitted()
  remotePoolNeed(
    admitted !== undefined &&
      ctx.delivery.authority === admitted.authority &&
      ctx.delivery.turnKey === admitted.turnKey,
    'REMOTE_TOOL_ADMISSION_MISMATCH',
  )
  verifyDeliveryLease(ctx.delivery, admitted, ctx.turn.payload, ctx.keyring)
  const req = ctx.delivery.request
  remotePoolNeed(
    req.server === REMOTE_DRIVER_CONTRACT.toolBridge.serverName &&
      req.argsHash === remoteCanonicalSha256(req.arguments),
    'REMOTE_TOOL_REQUEST_INVALID',
  )
  validateCc5NativeToolInput(
    `mcp__ocbridge__${req.name}`,
    req.arguments,
    REMOTE_V4_TOOL_INPUT_MAX_BYTES,
  )
  const clientToolName = ctx.getClientToolName(req.name)
  remotePoolNeed(typeof clientToolName === 'string', 'REMOTE_TOOL_NOT_IN_CATALOG')
  if (ctx.delivery.cancelled === true) {
    ctx.scheduler.cancel(req.callId, ctx.delivery.cancelReason)
  }
  return { admitted, clientToolName }
}

async function rejectReadOnlyToolDelivery(
  ctx: ServeToolDeliveryContext,
  clientToolName: string,
): Promise<void> {
  const req = ctx.delivery.request
  const result: Cc5ToolResult = {
    content: [{ type: 'text', text: `Tool ${clientToolName} is disabled in read-only mode.` }],
    isError: true,
  }
  ctx.handlers.onToolExecuting?.({
    callId: req.callId,
    clientToolName,
    remoteAlias: req.name,
    arguments: req.arguments,
    queueMs: 0,
  })
  ctx.handlers.onToolExecuted?.({
    callId: req.callId,
    clientToolName,
    remoteAlias: req.name,
    result,
    queueMs: 0,
    execMs: 0,
    terminationReason: 'tool_error',
  })
  await ctx.client.toolResult(req.callId, result)
  await ctx.client.toolAck(req.callId)
}

export async function serveLaneToolDelivery(ctx: ServeToolDeliveryContext): Promise<void> {
  const { admitted, clientToolName } = validateToolDeliveryAdmission(ctx)
  const req = ctx.delivery.request
  await ctx.observation.authorize(req, ctx.laneOptions.toolAuthorizeTimeoutMs ?? 5_000)

  const selfhostBrokerBinding = ctx.getSelfhostBrokerBinding()
  const defaultBroker = ctx.getDefaultBroker()
  const broker = ctx.laneOptions.brokerTransport ?? selfhostBrokerBinding?.externalTransport
  if (!broker && defaultBroker) {
    await defaultBroker.waitForHostIsolation()
    if (!ctx.getHost() && !ctx.isStopping()) {
      await ctx.ensureToolsForRecovery()
    }
  }
  const host = ctx.getHost()
  remotePoolNeed(
    (broker !== undefined || host !== undefined) && !ctx.isStopping(),
    'REMOTE_TOOLHOST_CLOSED',
  )

  const readOnlyTurn = isEffectiveSwarmReadOnlyTurn(ctx.turn.readOnly, ctx.sessionKey)
  if (
    readOnlyTurn &&
    !isAllowedInReadOnlyTurn(clientToolName, req.arguments, { sessionKey: ctx.sessionKey })
  ) {
    await rejectReadOnlyToolDelivery(ctx, clientToolName)
    return
  }

  const outcome = await ctx.scheduler.run<Cc5ToolResult>({
    callId: req.callId,
    readOnlyConcurrent: isConcurrentReadOnlyToolCall(clientToolName, req.arguments),
    parentSignal: ctx.loopSignal,
    execute: async ({ signal, queueMs }) => {
      ctx.handlers.onToolExecuting?.({
        callId: req.callId,
        clientToolName,
        remoteAlias: req.name,
        arguments: req.arguments,
        queueMs,
      })
      ctx.activeBrokerCallIds.add(req.callId)
      try {
        return await executeLaneToolViaBrokerOrHost({
          callId: req.callId,
          clientToolName,
          arguments: req.arguments,
          schema: ctx.getToolInputSchema(req.name),
          authorityTurnId: admitted.authorityTurnId,
          turnKey: admitted.turnKey,
          nativeSessionUuid: toHostSessionUuid(ctx.binding.operationId, req.nativeSessionId),
          sessionKey: ctx.sessionKey,
          readOnly: readOnlyTurn,
          signal,
          broker,
          brokerLeaseId: ctx.laneOptions.execEnvLeaseId ?? ctx.binding.operationId,
          fencing:
            ctx.laneOptions.fencingTokenProvider?.() ??
            selfhostBrokerBinding?.fencingTokenProvider?.(),
          issueCapabilityToken:
            ctx.laneOptions.issueCapabilityToken ?? selfhostBrokerBinding?.issueCapabilityToken,
          laneBroker: defaultBroker,
          host,
          hasPerCallCancel: () => ctx.scheduler.getCancelReason(req.callId) !== undefined,
        })
      } finally {
        ctx.activeBrokerCallIds.delete(req.callId)
      }
    },
  })
  if (outcome.kind === 'aborted') return

  const settled = settleScheduledToolOutcome(clientToolName, outcome)
  ctx.handlers.onToolExecuted?.({
    callId: req.callId,
    clientToolName,
    remoteAlias: req.name,
    result: settled.result,
    queueMs: outcome.queueMs,
    execMs: outcome.execMs,
    ...(settled.terminationReason !== undefined
      ? { terminationReason: settled.terminationReason }
      : {}),
    ...(settled.cancelReason !== undefined ? { cancelReason: settled.cancelReason } : {}),
  })
  if (ctx.isStopping() || ctx.getFailure() !== undefined) return
  await ctx.client.toolResult(req.callId, settled.result)
  await ctx.client.toolAck(req.callId)
}

export interface ActiveTurnLoopContext {
  readonly turn: ActiveLaneTurn
  readonly initialSeq: number
  readonly handlers: RemoteTurnHandlers
  readonly client: RemotePoolRelayClient
  readonly observation: RemoteObservationGate
  readonly isStopping: () => boolean
  readonly getFailure: () => Error | undefined
  readonly fence: (reason: string | Error) => void
  readonly propagateToolCancel: (callId: string, reason: string) => void
  readonly streamHeartbeatMs?: number
  readonly serveDelivery: (
    delivery: ServeToolDeliveryContext['delivery'],
    scheduler: RemoteToolScheduler,
    loopSignal: AbortSignal,
  ) => Promise<void>
}

function applyPolledRelayFrame(
  ctx: ActiveTurnLoopContext,
  frame: Awaited<ReturnType<RemotePoolRelayClient['poll']>>[number]['frame'],
  scheduler: RemoteToolScheduler,
): RemoteContainerTurnOutcome | null {
  if (frame.kind === 'security') {
    ctx.observation.ingestSecurityEvent(frame.event)
    ctx.handlers.onSecurityEvent(frame.event)
    return null
  }
  if (frame.kind === 'presentation') {
    ctx.handlers.onPresentationItem(frame.item)
    return null
  }
  if (frame.kind === 'control_reply') {
    ctx.handlers.onControlReply?.(frame.reply)
    return null
  }
  if (frame.kind === 'tool_cancel') {
    scheduler.cancel(frame.callId, frame.reason, (cid, rsn) => ctx.propagateToolCancel(cid, rsn))
    return null
  }
  if (frame.kind === 'turn_settled') {
    ctx.observation.endTurn()
    return {
      kind: 'settled',
      receipt: frame.receipt,
      outcome: frame.outcome,
      nativeSessionId: ctx.turn.nativeSessionId!,
    }
  }
  if (frame.kind === 'relay_error') {
    throw new Error(frame.code)
  }
  return null
}

function isFatalControlError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  return (
    err.message === 'REMOTE_SCOPE_REJECTED' ||
    err.message === 'REMOTE_RELAY_FENCED' ||
    err.message === 'REMOTE_POLL_SEQ_INVALID' ||
    err.message === 'REMOTE_POLL_INVALID' ||
    err.message === 'REMOTE_LANE_CLOSED' ||
    err.message === 'REMOTE_LEASE_EXPIRED' ||
    err.message === 'REMOTE_CONTROL_RESPONSE_LIMIT' ||
    err.message === 'REMOTE_STREAM_FRAME_INVALID'
  )
}

export async function runActiveTurnPollAndToolPump(
  ctx: ActiveTurnLoopContext,
): Promise<RemoteContainerTurnOutcome> {
  let afterSeq = ctx.initialSeq
  let pollInFlight: Promise<RemoteContainerTurnOutcome | null> | undefined
  let settledOutcome: RemoteContainerTurnOutcome | null = null
  let pumpFatalError: Error | undefined
  const loopAbort = new AbortController()
  const scheduler = new RemoteToolScheduler({ maxReadOnly: DEFAULT_REMOTE_READ_ONLY_CONCURRENCY })
  const onTurnAbort = () => loopAbort.abort(ctx.turn.abort.signal.reason)
  ctx.turn.abort.signal.addEventListener('abort', onTurnAbort, { once: true })

  let streamActive = false
  let streamDegraded = !ctx.client.supportsEventStream
  let toolWakePending = false
  let toolWakeResolvers: Array<() => void> = []

  const wakeToolPump = (): void => {
    toolWakePending = true
    if (toolWakeResolvers.length === 0) return
    const waiters = toolWakeResolvers
    toolWakeResolvers = []
    for (const resolve of waiters) resolve()
  }

  const waitForToolWakeup = (): Promise<void> => {
    if (loopAbort.signal.aborted || settledOutcome !== null) return Promise.resolve()
    if (toolWakePending) {
      toolWakePending = false
      return Promise.resolve()
    }
    if (streamDegraded) {
      return pauseRemoteTransport(TOOL_IDLE_MS)
    }
    return new Promise<void>((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(safetyTimer)
        loopAbort.signal.removeEventListener('abort', finish)
        const idx = toolWakeResolvers.indexOf(finish)
        if (idx >= 0) toolWakeResolvers.splice(idx, 1)
        toolWakePending = false
        resolve()
      }
      const safetyTimer = setTimeout(finish, STREAM_TOOL_SAFETY_WAIT_MS)
      safetyTimer.unref()
      loopAbort.signal.addEventListener('abort', finish, { once: true })
      toolWakeResolvers.push(finish)
    })
  }

  const applySeqFrame = (
    seq: number,
    frame: Awaited<ReturnType<RemotePoolRelayClient['poll']>>[number]['frame'],
  ): RemoteContainerTurnOutcome | null => {
    if (seq <= afterSeq) return null
    afterSeq = seq
    const out = applyPolledRelayFrame(ctx, frame, scheduler)
    if (out) {
      settledOutcome = out
      loopAbort.abort()
      wakeToolPump()
      return settledOutcome
    }
    return null
  }

  const pollOnce = (): Promise<RemoteContainerTurnOutcome | null> => {
    if (settledOutcome) return Promise.resolve(settledOutcome)
    return (pollInFlight ??= (async () => {
      try {
        for (const row of await ctx.client.poll(afterSeq)) {
          const out = applySeqFrame(row.seq, row.frame)
          if (out) return out
        }
        return null
      } finally {
        pollInFlight = undefined
      }
    })())
  }

  const runPollingFallbackLoop = async (): Promise<RemoteContainerTurnOutcome> => {
    streamActive = false
    streamDegraded = true
    wakeToolPump()
    while (!loopAbort.signal.aborted) {
      const out = await pollOnce()
      if (out) return out
      const failure = ctx.getFailure()
      if (failure) throw failure
      await pauseRemoteTransport(POLL_IDLE_MS)
    }
    if (settledOutcome) return settledOutcome
    throw ctx.getFailure() ?? pumpFatalError ?? new Error('REMOTE_TURN_ABORTED')
  }

  const eventLoop = async (): Promise<RemoteContainerTurnOutcome> => {
    if (streamDegraded) {
      return await runPollingFallbackLoop()
    }

    let consecutiveReconnectFailures = 0
    while (!loopAbort.signal.aborted && !settledOutcome) {
      const failure = ctx.getFailure()
      if (failure) throw failure

      let streamFrameError: Error | undefined
      let receivedAnyEvent = false
      const streamAbort = new AbortController()
      const forwardLoopAbort = () => streamAbort.abort(loopAbort.signal.reason)
      if (loopAbort.signal.aborted) streamAbort.abort(loopAbort.signal.reason)
      else loopAbort.signal.addEventListener('abort', forwardLoopAbort, { once: true })

      try {
        await ctx.client.streamEvents(afterSeq, {
          signal: streamAbort.signal,
          ...(ctx.streamHeartbeatMs !== undefined ? { heartbeatMs: ctx.streamHeartbeatMs } : {}),
          onOpen: () => {
            streamActive = true
          },
          onEvent: (ev) => {
            if (settledOutcome || streamAbort.signal.aborted) return
            receivedAnyEvent = true
            consecutiveReconnectFailures = 0
            try {
              if (ev.kind === 'frame') {
                applySeqFrame(ev.seq, ev.frame)
              } else if (ev.kind === 'tool_ready') {
                wakeToolPump()
              } else if (ev.kind === 'error') {
                streamFrameError = new Error(ev.code)
                streamAbort.abort(streamFrameError)
              }
            } catch (err) {
              streamFrameError = err instanceof Error ? err : new Error('REMOTE_STREAM_APPLY_FAILED')
              streamAbort.abort(streamFrameError)
            }
          },
        })
      } catch (err) {
        streamActive = false
        if (settledOutcome) return settledOutcome
        if (streamFrameError) throw streamFrameError
        if (err instanceof RemoteStreamUnsupportedError) {
          ctx.client.markStreamUnsupported()
          return await runPollingFallbackLoop()
        }
        if (isFatalControlError(err)) {
          throw err
        }
        if (loopAbort.signal.aborted) break
        const backoff = STREAM_RECONNECT_BACKOFF_MS[consecutiveReconnectFailures]
        consecutiveReconnectFailures += 1
        wakeToolPump()
        if (backoff === undefined) {
          return await runPollingFallbackLoop()
        }
        await pauseRemoteTransport(backoff)
        continue
      } finally {
        streamActive = false
        loopAbort.signal.removeEventListener('abort', forwardLoopAbort)
      }

      if (settledOutcome) return settledOutcome
      if (streamFrameError) throw streamFrameError
      if (loopAbort.signal.aborted) break

      // Stream ended cleanly before `turn_settled` (e.g., server restart / socket EOF):
      // reconnect from `afterSeq` without dropping frames, degrading to poll if repeated.
      wakeToolPump()
      if (!receivedAnyEvent) {
        const backoff = STREAM_RECONNECT_BACKOFF_MS[consecutiveReconnectFailures]
        consecutiveReconnectFailures += 1
        if (backoff === undefined) {
          return await runPollingFallbackLoop()
        }
        await pauseRemoteTransport(backoff)
      }
    }

    if (settledOutcome) return settledOutcome
    throw ctx.getFailure() ?? pumpFatalError ?? new Error('REMOTE_TURN_ABORTED')
  }

  const toolPump = () =>
    runConcurrentToolPump({
      signal: loopAbort.signal,
      isSettled: () => settledOutcome !== null,
      isStopping: ctx.isStopping,
      toolNext: () => ctx.client.toolNext(),
      pollOnce: () => (streamActive && !streamDegraded ? Promise.resolve(null) : pollOnce()),
      pauseIdle: waitForToolWakeup,
      serveDelivery: (d) =>
        ctx.serveDelivery(d as ServeToolDeliveryContext['delivery'], scheduler, loopAbort.signal),
      onFatalError: (err) => {
        pumpFatalError = err
        ctx.fence(err.message)
        loopAbort.abort(err)
        wakeToolPump()
      },
    })

  try {
    const [outcome] = await Promise.all([
      eventLoop().catch((err) => {
        if (settledOutcome) return settledOutcome
        if (!ctx.turn.cancelRequested) {
          ctx.fence(err instanceof Error ? err.message : 'REMOTE_POLL_FAILED')
        }
        throw err
      }),
      toolPump().catch((err) => {
        if (settledOutcome) return
        ctx.fence(err instanceof Error ? err.message : 'REMOTE_TOOL_PUMP_FAILED')
        throw err
      }),
    ])
    return outcome
  } finally {
    loopAbort.abort()
    wakeToolPump()
    ctx.turn.abort.signal.removeEventListener('abort', onTurnAbort)
  }
}

export interface PreparedTurnExecutionContext {
  readonly turn: ActiveLaneTurn
  readonly validated: {
    readonly payload: ModelAuthorityPayload
    readonly prompt: string
    readonly effort?: string
    readonly codexTurnEffort?: ValidatedLaneTurnSubmission['codexTurnEffort']
    readonly serviceTier?: 'standard' | 'fast' | 'ultrafast'
    readonly content?: readonly RemoteDriverTurnContentBlock[]
  }
  readonly handlers: RemoteTurnHandlers
  readonly binding: Readonly<RemotePoolBinding>
  readonly opts: EngineCreateOpts
  readonly laneOptions: RemoteContainerLaneOptions
  readonly keyring: AuthorityKeyring
  readonly client: RemotePoolRelayClient
  readonly observation: RemoteObservationGate
  readonly activeBrokerCallIds: Set<string>
  readonly getFailure: () => Error | undefined
  readonly isStopping: () => boolean
  readonly isActiveTurn: () => boolean
  readonly getConfigEpoch: () => number
  readonly getStagedPromptPrivacy: () => PromptPrivacyPolicy | undefined
  readonly getResolvedPromptCwd: () => string | undefined
  readonly getBoundNativeSessionId: () => string | undefined
  readonly setBoundNativeSessionId: (nativeSessionId: string) => void
  readonly isRemoteAdmissionAttempted: () => boolean
  readonly isRemoteAppStoppedProven: () => boolean
  readonly prepareCatalogAndPrompt: (
    supportsVision: boolean | undefined,
    frozenPolicy: PromptPrivacyPolicy | undefined,
  ) => Promise<{ readonly catalog: Cc5ToolCatalog; readonly requiresStopProof: boolean }>
  readonly admitTurnOnRelay: (
    turn: ActiveLaneTurn,
    catalog: Cc5ToolCatalog,
    effort?: string,
  ) => Promise<{
    admittedReply: Awaited<ReturnType<RemotePoolRelayClient['admit']>>
    instructions: string
  }>
  readonly getAdmitted: () => RemoteAdmittedIdentity | undefined
  readonly setAdmitted: (next: RemoteAdmittedIdentity) => void
  readonly getClientToolName: (remoteAlias: string) => string | undefined
  readonly getToolInputSchema: (remoteAlias: string) => Record<string, unknown> | undefined
  readonly getSelfhostBrokerBinding: () => SelfhostRemoteLaneBrokerBinding | undefined
  readonly getDefaultBroker: () => RemoteLaneToolBroker | undefined
  readonly getHost: () => LaneToolHost | undefined
  readonly ensureToolsForRecovery: () => Promise<void>
  readonly sendInterrupt: (turn: ActiveLaneTurn) => Promise<void>
  readonly propagateToolCancel: (callId: string, reason: string) => void
  readonly fence: (reason: string | Error) => void
}

function bindAdmittedSessionAndStartLease(
  ctx: PreparedTurnExecutionContext,
  admittedReply: Awaited<ReturnType<RemotePoolRelayClient['admit']>>,
): void {
  const { turn, handlers } = ctx
  turn.nativeSessionId = admittedReply.nativeSessionId
  ctx.setBoundNativeSessionId(admittedReply.nativeSessionId)
  ctx.observation.bindSession(admittedReply.nativeSessionId)
  ctx.observation.beginTurn()
  handlers.onNativeSession(admittedReply.nativeSessionId)
  if (admittedReply.countersBaseline !== undefined) {
    handlers.onAdmittedBaseline?.(admittedReply.countersBaseline)
  }
  turn.stopLease = startTurnLeaseRenewal({
    sessionKey: ctx.opts.sessionKey,
    turnKey: turn.turnKey,
    leaseHolder: turn.lease,
    renewLease: ctx.laneOptions.renewLease,
    leaseRenewAfterMs: ctx.laneOptions.leaseRenewAfterMs,
    isActive: () => ctx.isActiveTurn() && !ctx.isStopping(),
    renewOnRelay: (nextLease) => ctx.client.renew(nextLease),
    onRenewalFailure: handlers.onRenewalFailure,
    onRenewed: (nextLease) => {
      const admitted = ctx.getAdmitted()
      if (!ctx.isActiveTurn() || admitted?.turnKey !== turn.turnKey) return
      ctx.setAdmitted(adoptRenewedAdmittedLease(admitted, nextLease))
    },
    onFence: (code) => ctx.fence(code),
  })
}

function makeServeDeliveryHandler(
  ctx: PreparedTurnExecutionContext,
): ActiveTurnLoopContext['serveDelivery'] {
  return (delivery, scheduler, loopSignal) =>
    serveLaneToolDelivery({
      turn: ctx.turn,
      delivery,
      handlers: ctx.handlers,
      scheduler,
      loopSignal,
      binding: ctx.binding,
      sessionKey: ctx.opts.sessionKey,
      keyring: ctx.keyring,
      observation: ctx.observation,
      client: ctx.client,
      laneOptions: ctx.laneOptions,
      getAdmitted: ctx.getAdmitted,
      getClientToolName: ctx.getClientToolName,
      getToolInputSchema: ctx.getToolInputSchema,
      getSelfhostBrokerBinding: ctx.getSelfhostBrokerBinding,
      getDefaultBroker: ctx.getDefaultBroker,
      getHost: ctx.getHost,
      ensureToolsForRecovery: ctx.ensureToolsForRecovery,
      activeBrokerCallIds: ctx.activeBrokerCallIds,
      isStopping: ctx.isStopping,
      getFailure: ctx.getFailure,
    })
}

export async function executePreparedRemoteTurn(
  ctx: PreparedTurnExecutionContext,
): Promise<RemoteContainerTurnOutcome> {
  const { turn, validated, handlers } = ctx
  const failure = ctx.getFailure()
  remotePoolNeed(!failure && !ctx.isStopping(), failure?.message ?? 'REMOTE_LANE_CLOSED')
  const staged = ctx.getStagedPromptPrivacy()
  const frozenPolicy = staged ? structuredClone(staged) : undefined
  const epochAtStart = ctx.getConfigEpoch()
  const supportsVision = validated.payload.executionDescriptor.supportsVision
  const resolvedContent = await resolveRemoteTurnVisionContent({
    content: validated.content,
    supportsVision,
    driverId: ctx.binding.driverId,
    authorityEngine: ctx.binding.authorityEngine,
    opts: ctx.opts,
    laneOptions: ctx.laneOptions,
    resolvedPromptCwd: ctx.getResolvedPromptCwd(),
  })

  const { catalog, requiresStopProof } = await ctx.prepareCatalogAndPrompt(
    supportsVision,
    frozenPolicy,
  )
  if (turn.cancelRequested || turn.abort.signal.aborted) {
    return { kind: 'abandoned', nativeSessionId: ctx.getBoundNativeSessionId() ?? 'unassigned' }
  }
  remotePoolNeed(ctx.getConfigEpoch() === epochAtStart, 'PROMPT_PRIVACY_TURN_SUPERSEDED')
  if (requiresStopProof && ctx.isRemoteAdmissionAttempted()) {
    remotePoolNeed(ctx.isRemoteAppStoppedProven(), 'REMOTE_APP_STOP_UNPROVEN')
  }

  // A native override never enters initialize/resume or the cached effort.
  // Re-state the signed model default on a subsequent 'follow' turn so a
  // warm Codex thread cannot carry persistent/ultra into another request.
  const normalizedEffort = validated.codexTurnEffort ? undefined : normalizeRemoteEffort(validated.effort)
  const descriptor = validated.payload.executionDescriptor
  const turnEffort = validated.codexTurnEffort ?? normalizedEffort ??
    (ctx.binding.authorityEngine === REMOTE_DRIVER_CONTRACT.drivers.codex?.authorityEngine &&
      remoteCodexBaseId(ctx.binding.canonicalModel) === ctx.binding.upstreamModel &&
      descriptor.codexDefaultEffort && descriptor.supportedEfforts.includes(descriptor.codexDefaultEffort)
      ? normalizeRemoteEffort(descriptor.codexDefaultEffort) : undefined)
  const { admittedReply, instructions } = await ctx.admitTurnOnRelay(
    turn,
    catalog,
    normalizedEffort,
  )
  bindAdmittedSessionAndStartLease(ctx, admittedReply)

  if (turn.cancelRequested || turn.abort.signal.aborted) {
    ctx.observation.endTurn()
    turn.stopLease?.()
    await ctx.client.abandon(turn.turnKey)
    return { kind: 'abandoned', nativeSessionId: admittedReply.nativeSessionId }
  }

  turn.dispatched = true
  await ctx.client.command({
    kind: 'newTurn',
    commandId: `turn-${turn.authorityTurnId}`,
    model: ctx.binding.upstreamModel,
    prompt: validated.prompt,
    nativeSessionId: admittedReply.nativeSessionId,
    ...(turnEffort ? { effort: turnEffort } : {}),
    ...(validated.serviceTier ? { serviceTier: validated.serviceTier } : {}),
    ...(resolvedContent && resolvedContent.length > 0 ? { content: resolvedContent } : {}),
    instructions,
  })
  handlers.onSubmitted()

  if (turn.cancelRequested && !turn.interruptSent) {
    turn.interruptSent = true
    void ctx.sendInterrupt(turn).catch((err) => {
      void err
    })
  }

  return await runActiveTurnPollAndToolPump({
    turn,
    initialSeq: admittedReply.seq,
    handlers,
    client: ctx.client,
    observation: ctx.observation,
    isStopping: ctx.isStopping,
    getFailure: ctx.getFailure,
    fence: ctx.fence,
    propagateToolCancel: ctx.propagateToolCancel,
    streamHeartbeatMs: ctx.laneOptions.streamHeartbeatMs,
    serveDelivery: makeServeDeliveryHandler(ctx),
  })
}
