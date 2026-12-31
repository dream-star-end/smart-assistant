/**
 * Inbound session-start stage: ticketless local execution resolution, chat project
 * workspace lookup, session creation, and cross-pool migration finalization (OCV5-928).
 */
import type { OutboundError } from '@openclaude/protocol'
import { finalizeInboundCrossPoolMigration } from '../crossPoolCheckpoint.js'
import type {
  LocalExecutionDecision,
  liveSessionReuseSkipReason,
  localExecutionOverride,
  readLiveRunnerModel,
  resolveLocalExecutionIfEnforced,
} from '../localExecution.js'
import type { TurnExecutionDescriptor } from '../modelAuthority.js'
import type { resolveChatRunWorkspace } from '../projectWorkspace.js'
import type { createRunContextDescriptor, webchatRunId } from '../runContextPersist.js'
import type { savePendingCheckpointWithGeneration } from '../sessionCheckpointStore.js'
import type { PromptQueueExecutionFence } from '../session/types.js'
import type { AgentSession } from '../sessionTypes.js'
import type { getDispatchContext } from '../turnDispatchInbox.js'
import { buildProjectUnavailableMessage } from './precheck.js'
import type {
  ExtendedInboundMessage,
  ExtractedTurnOptions,
  InboundDispatchHost,
} from './types.js'

export type EarlyRejectDeliverFn = (args: {
  sessionKey: string
  userId: string
  code: OutboundError['code']
  message: string
  legacyErrorText: string
}) => void

export async function resolveLocalExecutionForTurn(opts: {
  host: InboundDispatchHost
  sessionKey: string
  turnOpts: ExtractedTurnOptions
  turnAuthority: TurnExecutionDescriptor | undefined
  deliverEarlyReject: EarlyRejectDeliverFn
  resolveLocalExecutionIfEnforced: typeof resolveLocalExecutionIfEnforced
  readLiveRunnerModel: typeof readLiveRunnerModel
  liveSessionReuseSkipReason: typeof liveSessionReuseSkipReason
}): Promise<{ ok: true; localExec?: LocalExecutionDecision } | { ok: false }> {
  const { host, sessionKey, turnOpts, turnAuthority } = opts
  if (turnAuthority !== undefined) return { ok: true, localExec: undefined }
  try {
    const localExec = await opts.resolveLocalExecutionIfEnforced({
      agent: turnOpts.effectiveAgent,
      kind: 'turn',
      model: turnOpts.safeModel,
      sessionKey,
      resolveLiveSessionModel:
        turnOpts.safeModel === undefined
          ? () => opts.readLiveRunnerModel(host.sessions.getByKey(sessionKey))
          : undefined,
      resolveLiveSessionSkipReason:
        turnOpts.safeModel === undefined
          ? () => opts.liveSessionReuseSkipReason(host.sessions.getByKey(sessionKey))
          : undefined,
      defaultModel: host.deps.config.defaults.model,
      warn: (message, fields) => host.log.warn(message, { sessionKey, ...fields }),
    })
    return { ok: true, localExec }
  } catch (err) {
    const mapped = host._mapLocalExecutionError(err)
    if (!mapped) throw err
    opts.deliverEarlyReject({
      sessionKey,
      userId: turnOpts.activeUserId,
      code: 'upstream_failed',
      message: '模型服务暂时不可用，请稍后重试或切换模型',
      legacyErrorText: '[error] 模型服务暂时不可用，请稍后重试或切换模型',
    })
    return { ok: false }
  }
}

export interface StartInboundSessionDeps {
  resolveChatRunWorkspace: typeof resolveChatRunWorkspace
  createRunContextDescriptor: typeof createRunContextDescriptor
  webchatRunId: typeof webchatRunId
  localExecutionOverride: typeof localExecutionOverride
  userSentTurnFrames: WeakSet<object>
  sessionStartFailureCode: (err: unknown) => string
  sessionStartFailureErrorCode: (code: string) => OutboundError['code']
  sessionStartFailureMessage: (code: string) => string
  getDispatchContext: typeof getDispatchContext
  savePendingCheckpointWithGeneration: typeof savePendingCheckpointWithGeneration
}

type ChatRunWorkspaceResult = Awaited<ReturnType<typeof resolveChatRunWorkspace>>

function buildGetOrCreateSessionArgs(opts: {
  frame: ExtendedInboundMessage
  sessionKey: string
  turnTraceId: string
  turnOpts: ExtractedTurnOptions
  turnAuthority: TurnExecutionDescriptor | undefined
  localExec: LocalExecutionDecision | undefined
  chatWorkspace: ChatRunWorkspaceResult
  promptQueueExecutionFence?: PromptQueueExecutionFence
  deps: StartInboundSessionDeps
}) {
  const { frame, sessionKey, turnTraceId, turnOpts, turnAuthority, chatWorkspace, deps } = opts
  const webchatRunContext = deps.createRunContextDescriptor({
    runId: deps.webchatRunId(frame.peer.id, turnTraceId),
    boardProjectId: chatWorkspace.projectId,
    channel: frame.channel,
    agentId: turnOpts.effectiveAgent.id,
    sessionKey,
    cwdSource: chatWorkspace.cwdSource,
    workspaceSpec: chatWorkspace.spec,
    workspaceCwd: chatWorkspace.workspaceCwd ?? null,
    persistSnapshot: Boolean(chatWorkspace.projectId && chatWorkspace.bound),
  })
  return {
    sessionKey,
    agent: turnOpts.effectiveAgent,
    channel: frame.channel,
    peerId: frame.peer.id,
    userId: turnOpts.activeUserId,
    workspaceMode: turnOpts.safeWorkspaceMode ?? undefined,
    ...(chatWorkspace.workspaceCwd ? { workspaceCwd: chatWorkspace.workspaceCwd } : {}),
    ...(chatWorkspace.desktopProjectRoot !== undefined
      ? { desktopProjectRoot: chatWorkspace.desktopProjectRoot }
      : {}),
    projectId: chatWorkspace.projectId,
    contextFingerprint: chatWorkspace.contextFingerprint,
    assetsRevision: chatWorkspace.assetsRevision,
    runContext: webchatRunContext,
    title: (frame.content.text ?? '').slice(0, 50).trim() || undefined,
    effortLevel: turnOpts.safeEffortLevel,
    model: turnOpts.safeModel,
    ...(turnOpts.safeModelSwitchId ? { modelSwitchId: turnOpts.safeModelSwitchId } : {}),
    ...deps.localExecutionOverride(opts.localExec),
    ...(turnAuthority !== undefined
      ? {
          executionAuthority: {
            canonicalModel: turnAuthority.canonicalModel,
            engine: turnAuthority.engine,
            supportsVision: turnAuthority.supportsVision,
            source: 'bridge_signed' as const,
            ...(turnAuthority.executionBackend
              ? { executionBackend: turnAuthority.executionBackend }
              : {}),
          },
          ...(turnAuthority.poolMigration ? { poolMigration: turnAuthority.poolMigration } : {}),
        }
      : {}),
    ...(opts.promptQueueExecutionFence
      ? { promptQueueExecutionFence: opts.promptQueueExecutionFence }
      : {}),
  }
}

export async function startInboundSession(opts: {
  host: InboundDispatchHost
  frame: ExtendedInboundMessage
  sessionKey: string
  turnTraceId: string
  turnOpts: ExtractedTurnOptions
  turnAuthority: TurnExecutionDescriptor | undefined
  localExec: LocalExecutionDecision | undefined
  promptQueueExecutionFence?: PromptQueueExecutionFence
  deliverEarlyReject: EarlyRejectDeliverFn
  deps: StartInboundSessionDeps
}): Promise<{ ok: false } | { ok: true; session: AgentSession; chatWorkspace: ChatRunWorkspaceResult }> {
  const { host, frame, sessionKey, turnTraceId, turnOpts, turnAuthority, deps } = opts
  const cronBoardOverride =
    typeof frame._cronBoardProjectId === 'string' ? frame._cronBoardProjectId : undefined
  const chatWorkspace = await deps.resolveChatRunWorkspace({
    sessionId: frame.peer.id,
    ...(cronBoardOverride ? { boardProjectId: cronBoardOverride } : {}),
    ...(typeof frame._chatProjectId === 'string' ? { chatProjectId: frame._chatProjectId } : {}),
  })
  // Binding can change between admission and this lookup. The browser's
  // intent is only a fence, never the source of a workspace or permission.
  const draft = frame.draftChatProjectId
  // undefined: feature off (use master receipt). null: explicitly unbound
  // after admission (do NOT fall back to a stale master receipt).
  const current = chatWorkspace.chatProjectId === undefined ? frame._chatProjectId : chatWorkspace.chatProjectId
  const changed = draft !== undefined && current !== draft
  if (chatWorkspace.unavailable || changed) {
    host.log.warn('project context unavailable; turn held', {
      sessionKey,
      reason: chatWorkspace.unavailable ?? 'draft_project_changed',
      ...(chatWorkspace.unavailableCode ? { errorCode: chatWorkspace.unavailableCode } : {}),
      traceId: turnTraceId,
    })
    const msg = buildProjectUnavailableMessage(chatWorkspace)
    opts.deliverEarlyReject({
      sessionKey,
      userId: turnOpts.activeUserId,
      code: 'project_context_unavailable',
      message: msg.message,
      legacyErrorText: msg.legacyErrorText,
    })
    return { ok: false }
  }
  const rejectSessionStart = (err: unknown): undefined => {
    if (!deps.userSentTurnFrames.has(frame)) throw err
    const code = deps.sessionStartFailureCode(err)
    const message = deps.sessionStartFailureMessage(code)
    host.log.warn(
      'session create failed; turn rejected',
      { sessionKey, code, traceId: turnTraceId },
      err as Error,
    )
    opts.deliverEarlyReject({
      sessionKey,
      userId: turnOpts.activeUserId,
      code: deps.sessionStartFailureErrorCode(code),
      message,
      legacyErrorText: `[error] ${message}`,
    })
    return undefined
  }
  const createArgs = buildGetOrCreateSessionArgs({ ...opts, chatWorkspace })
  const session = await host.sessions.getOrCreate(createArgs).catch(rejectSessionStart)
  if (!session) return { ok: false }
  const migRes = finalizeInboundCrossPoolMigration(
    frame,
    turnAuthority,
    sessionKey,
    (f) => host.deliver(f as never),
    {
      dispatchContext: deps.getDispatchContext(frame),
      clientMessageId: turnOpts.safeClientMessageId,
      userId: turnOpts.activeUserId,
      saveCheckpoint: deps.savePendingCheckpointWithGeneration,
    },
  )
  if (migRes.fatalError) {
    rejectSessionStart(new Error(migRes.fatalError))
    return { ok: false }
  }
  return { ok: true, session, chatWorkspace }
}
