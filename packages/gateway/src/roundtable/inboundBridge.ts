/**
 * Gateway inbound dispatch bridge for Roundtable Phase 1.
 * Intercepts eligible `team` / `expertTeam.executionMode === 'council'` turns
 * after `resolveSwarmTurnContext` and before `this.sessions.submit`.
 */
import { roundtableEnabled as isRoundtableRuntimeEnabled } from '../gatewayRuntimeSettings.js'
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import {
  isHiddenSystemAgentId,
  type ExpertTeamPayload,
  type OutboundMessage,
  type SwarmSnapshot,
} from '@openclaude/protocol'
import type { AgentDef } from '@openclaude/storage'
import { isSystemCallbackClientMessageId } from '@openclaude/protocol/idleRecoveryError'
import { _buildTurnStatusFrame, _inheritOutboundRouting } from '../contracts/turnPresentation.js'
import type { SwarmTurnContext } from '../inbound/turnPreamble.js'
import type { ExtendedInboundMessage, ExtractedTurnOptions, InboundDispatchHost } from '../inbound/types.js'
import { isEngineLocalTurnExempt } from '../modelAuthority.js'
import type { PromptQueueTurnLifecycle } from '../promptQueueCoordinator.js'
import type { PromptQueueExecutionFence } from '../session/types.js'
import { takeDurableEventOrdinal } from '../session/sessionUtils.js'
import type { AgentSession } from '../sessionTypes.js'
import { createGatewayRoundtableExecutors } from './gatewayExecutors.js'
import { RoundtableLeaderProgress } from './leaderProgress.js'
import { consumeReviewRequest, startLeaderExecution } from './leaderExecution.js'
import { collectPlannerCandidates, resolveRoundtablePlannerEffort } from './planner.js'
import { buildRoundtableRoster } from './rosterBuilder.js'
import {
  getOrCreateDefaultRoundtableManager,
  RoundtableManager,
} from './roundtableManager.js'
import {
  resolveRoundtableJudgeEffort,
  resolveRoundtableMemberEffort,
  RoundtableSession,
} from './roundtableRuntime.js'
import {
  activateRoundtableTurnDispatch,
  persistRoundtableTurn,
  persistSidebandRoundtableConclusion,
  type RoundtableTurnReservation,
} from './turnPersistence.js'
import type { RoundtableCallbacks, RoundtableTurnOutcome, RoundtableUsageTotals } from './types.js'

function pickNonEmptyUsageTotals(usage?: RoundtableUsageTotals): RoundtableUsageTotals | undefined {
  if (!usage) return undefined
  if (
    (usage.cost ?? 0) > 0 ||
    (usage.inputTokens ?? 0) > 0 ||
    (usage.outputTokens ?? 0) > 0 ||
    (usage.totalTokens ?? 0) > 0
  ) {
    return usage
  }
  return undefined
}

export { roundtableEnabled as isRoundtableRuntimeEnabled } from '../gatewayRuntimeSettings.js'

export function shouldInterceptRoundtableTurn(opts: {
  swarmCtx: SwarmTurnContext
  safeExpertTeam?: ExpertTeamPayload
  adapter?: ChannelAdapter
  env?: NodeJS.ProcessEnv
}): boolean {
  if (!isRoundtableRuntimeEnabled(opts.env)) return false
  if (opts.adapter) return false
  if (!opts.swarmCtx.topLevelCollabEligible) return false
  return (
    opts.swarmCtx.effectiveCollabMode === 'team' ||
    opts.safeExpertTeam?.executionMode === 'council'
  )
}

export interface ExecuteRoundtableInboundTurnOpts {
  host: InboundDispatchHost
  frame: ExtendedInboundMessage
  agent: AgentDef
  session: AgentSession
  sessionKey: string
  finalText: string
  turnOpts: ExtractedTurnOptions
  turnExecutionModel?: string
  chatProjectId?: string | null
  /** Authoritative board project UUID for `OPENCLAUDE_PROJECT_ID` / `project_search`. */
  boardProjectId?: string | null
  out: OutboundMessage & { _userId?: string }
  promptQueueLifecycle?: PromptQueueTurnLifecycle
  promptQueueExecutionFence?: PromptQueueExecutionFence
  manager?: RoundtableManager
  injectContinuation?: Parameters<typeof startLeaderExecution>[3]
}

export async function executeRoundtableInboundTurn(
  opts: ExecuteRoundtableInboundTurnOpts,
): Promise<RoundtableTurnOutcome> {
  const {
    host,
    frame,
    agent,
    session,
    sessionKey,
    finalText,
    turnOpts,
    turnExecutionModel,
    boardProjectId,
    out,
    promptQueueLifecycle,
    promptQueueExecutionFence,
  } = opts

  const manager = opts.manager ?? getOrCreateDefaultRoundtableManager()
  const safeClientMessageId = turnOpts.safeClientMessageId
  const externalTurnGuard = await host.sessions.beginExternalTurn(session, {
    queueTurn: Boolean(promptQueueLifecycle),
    ...(promptQueueExecutionFence ? { queueExecutionFence: promptQueueExecutionFence } : {}),
    ...(safeClientMessageId ? { clientMessageId: safeClientMessageId } : {}),
  })

  if (promptQueueLifecycle) {
    host._promptQueueLifecycleByFrame.delete(frame as object)
    host._promptQueueExecutionFenceByFrame.delete(frame as object)
  }

  const turnStartedAt = Date.now()
  const safeTraceId = typeof out.traceId === 'string' ? out.traceId : undefined
  const persistModel =
    turnExecutionModel ?? turnOpts.safeModel ?? agent.model ?? host.deps.config.defaults.model

  const currentRun = host._runLog.start({
    agentId: session.agentId,
    sessionKey,
    taskType: 'chat',
  })

  if (safeClientMessageId) {
    host._outboundRing.beginActiveTurn(sessionKey, safeClientMessageId)
  }

  let wasAborted = externalTurnGuard.signal.aborted
  const onExternalAbort = () => {
    wasAborted = true
    void manager.interruptSession(sessionKey, 'user_stop')
  }
  if (!externalTurnGuard.signal.aborted) {
    externalTurnGuard.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const consumeStopBeforeStart = (): boolean => {
    const preStartStopped = Boolean(
      safeClientMessageId && host.sessions.consumePreStartStop?.(session.peerId, safeClientMessageId),
    )
    if (externalTurnGuard.signal.aborted || preStartStopped) {
      wasAborted = true
      return true
    }
    return false
  }

  let reservation: RoundtableTurnReservation | null = null
  let latestSnapshot: SwarmSnapshot | null = null
  let activeRtSession: RoundtableSession | null = null
  let leader: RoundtableLeaderProgress | undefined
  let confirmedConclusion: RoundtableSession | undefined
  let conclusionAcked = false
  let delayedConclusion: (() => Promise<void>) | undefined

  // Planning (including a stop before opening) is a normal leader response.
  // A turn can finish or fail before a board has ever been shown.
  const visibleSnapshot = (rt?: RoundtableSession | null) =>
    latestSnapshot ?? (rt && rt.getRound() > 0 ? rt.buildSnapshot() : null)

  const completeStoppedBeforeStart = async (
    paused?: RoundtableSession,
  ): Promise<RoundtableTurnOutcome> => {
    const pausedSnapshot = visibleSnapshot(paused)
    const pausedUsage = pickNonEmptyUsageTotals(paused?.getUsageTotals())
    if (reservation && !reservation.cancelledBeforeStart) {
      await persistRoundtableTurn({
        host,
        session,
        sessionKey,
        reservation,
        userText: finalText,
        assistantText: '',
        status: 'interrupted',
        snapshot: pausedSnapshot,
        turnStartedAt,
        clientMessageId: safeClientMessageId,
        requestId: turnOpts.safeRequestId,
        model: persistModel,
        traceId: safeTraceId,
        ...(pausedUsage ? { usageTotals: pausedUsage } : {}),
      })
    }
    host.deliver({ ...out, blocks: [], isFinal: true }, undefined)
    host._runLog.complete(currentRun, { status: 'completed', cost: 0 })
    if (frame.idempotencyKey && frame._idempotencyPreReserved === true) {
      host._updateWechatIdempotency(frame.idempotencyKey, { completed: true })
    }
    return {
      roundtableId: paused?.roundtableId ?? '',
      stage: 'paused_for_user',
      round: paused?.getRound() ?? 0,
      cycle: paused?.getCycle() ?? 1,
      summaryText: '',
      totalCostUsd: 0,
      pausedByUserStop: true,
    }
  }

  let activeTurnOut: (OutboundMessage & { _userId?: string }) | null = out
  const baseSidebandOut: OutboundMessage & { _userId?: string } = {
    type: 'outbound.message',
    sessionKey,
    channel: frame.channel,
    peer: frame.peer,
    blocks: [],
    isFinal: false,
    ...(out.traceId ? { traceId: out.traceId } : {}),
    _userId: turnOpts.activeUserId,
  }

  const handOff = async (rt: RoundtableSession, eligible: boolean) => {
    if (wasAborted || manager.getBySessionKey(sessionKey) !== rt || promptQueueLifecycle?.signal.aborted) return
    // A queued tape or an intervening user turn must never silently start work.
    const started = eligible ? await startLeaderExecution(host, session, rt, opts.injectContinuation)
      : rt.claimLeaderExecution() ? false : undefined
    if (started === false && manager.getBySessionKey(sessionKey) === rt && !session._activeClientTurnCount) {
      host.deliver({
        ...baseSidebandOut, isFinal: true,
        blocks: [
          { kind: 'swarm_snapshot', blockId: `rt-${rt.roundtableId}`, snapshot: rt.buildSnapshot() },
          { kind: 'text', text: '未能确认主模型已接手。请先查看对话进度，若尚未启动，可从圆桌决议手动转交。' },
        ],
      }, undefined)
    }
  }
  let turnError: unknown
  try {
    if (typeof frame._onSyntheticQueued === 'function') {
      try {
        frame._onSyntheticQueued()
      } catch {
        // ignore synthetic queue callback errors
      }
    }

    reservation = await activateRoundtableTurnDispatch({
      host,
      frame: frame as object,
      session,
      sessionKey,
      requestId: turnOpts.safeRequestId,
    })

    const paused = manager.getPausedBySessionKey(sessionKey)
    if (reservation.cancelledBeforeStart || consumeStopBeforeStart()) {
      return await completeStoppedBeforeStart(paused)
    }

    const callbacks: RoundtableCallbacks = {
      onSnapshot(snapshot: SwarmSnapshot) {
        if (snapshot.roundtable?.stage === 'planning' || snapshot.roundtable?.round === 0) return
        if (!latestSnapshot && activeTurnOut && leader) {
          leader.openBoard(snapshot)
          host.deliver(_buildTurnStatusFrame(_inheritOutboundRouting(activeTurnOut), { status: 'working' }), undefined)
        }
        latestSnapshot = snapshot
        const targetOut = activeTurnOut ?? baseSidebandOut
        host.deliver(
          {
            ...targetOut,
            blocks: [
              {
                kind: 'swarm_snapshot',
                blockId: `rt-${snapshot.swarmId}`,
                snapshot,
              },
            ],
            isFinal: false,
          },
          undefined,
        )
      },
      async onControlConcluded(outcome: RoundtableTurnOutcome, snapshot: SwarmSnapshot) {
        // A fast chair verdict can arrive while the paused turn is still
        // persisting. Deliver it after the original terminal and lock release.
        if (activeTurnOut) {
          delayedConclusion = async () => { await callbacks.onControlConcluded?.(outcome, snapshot) }
          return
        }
        const stillCurrent = session.turns === reservation?.turnIndex && !session._activeClientTurnCount
        const usageTotals = pickNonEmptyUsageTotals(
          outcome.usageTotals ?? activeRtSession?.getUsageTotals(),
        )
        const persisted = await persistSidebandRoundtableConclusion({
          host,
          session,
          sessionKey,
          snapshot,
          summaryText: outcome.summaryText,
          model: persistModel,
          traceId: safeTraceId,
          ...(usageTotals ? { usageTotals } : {}),
        })
        host.deliver(
          {
            ...baseSidebandOut,
            blocks: [
              {
                kind: 'swarm_snapshot',
                blockId: `rt-${snapshot.swarmId}`,
                snapshot,
              },
              {
                kind: 'text',
                text: outcome.summaryText,
                ...(persisted.messageId ? { messageId: persisted.messageId } : {}),
              },
            ],
            isFinal: true,
          },
          undefined,
        )
        if (activeRtSession) await handOff(activeRtSession, stillCurrent && persisted.outcome === 'acked')
      },
    }

    let outcome: RoundtableTurnOutcome

    if (paused) {
      activeRtSession = paused
      host.log.info('roundtable_resume_from_user_message', {
        sessionKey,
        roundtableId: paused.roundtableId,
        round: paused.getRound(),
        cycle: paused.getCycle(),
      })
      outcome = await paused.resumeFromUserMessage(finalText, callbacks)
    } else {
      leader = new RoundtableLeaderProgress(reservation.messageId, () => takeDurableEventOrdinal(session), (block) => {
        if (activeTurnOut && !wasAborted) {
          host.deliver({ ...activeTurnOut, blocks: [block], isFinal: false }, undefined)
        }
      })
      host.deliver(_buildTurnStatusFrame(_inheritOutboundRouting(out), {
        status: 'working', detail: '正在梳理议题，准备邀请专家',
      }), undefined)
      const agentsConfig = await host._getAgentsConfig()
      const workspaceDir = session.workspaceCwd || agent.cwd || process.cwd()
      const leaderModel = persistModel
      const requireLocalEngines = !isEngineLocalTurnExempt()
      const fallbackMembers = await buildRoundtableRoster({
        expertTeam: turnOpts.safeExpertTeam,
        agentsConfig,
        parentAgentId: agent.id,
        leaderModel,
        requireLocalEngines,
      })
      const requestedSlugs = new Set(
        (turnOpts.safeExpertTeam?.memberSlugs ?? []).filter((slug) => !isHiddenSystemAgentId(slug)),
      )
      const hasLockedExpertTeam =
        requestedSlugs.size > 0 &&
        agentsConfig.agents.some((a) => requestedSlugs.has(a.id))
      const lockedMembers = hasLockedExpertTeam ? fallbackMembers : undefined
      const plannerContext = await collectPlannerCandidates({
        agentsConfig,
        requireLocalEngines,
        lockedMembers,
      })
      if (consumeStopBeforeStart()) {
        return await completeStoppedBeforeStart()
      }

      const roundtableId = RoundtableManager.newRoundtableId()
      const executors = createGatewayRoundtableExecutors({
        onPlannerBlock(block) {
          if (activeTurnOut && !wasAborted && !latestSnapshot) leader?.accept(block)
        },
        host: {
          _runDelegateTask: (input) => host._runDelegateTask(input),
          get _delegateQueueWaiters() {
            return host._delegateQueueWaiters
          },
          ...(host._interruptDelegationsForParent
            ? {
                _interruptDelegationsForParent: (key: string) =>
                  host._interruptDelegationsForParent!(key),
              }
            : {}),
          sessions: host.sessions,
        },
        roundtableId,
        parentAgentId: agent.id,
        projectId: boardProjectId ?? session.projectId ?? undefined,
      })

      const rtSession = new RoundtableSession({
        roundtableId,
        userInstruction: safeClientMessageId && !isSystemCallbackClientMessageId(safeClientMessageId) &&
          !frame.content.recovery && !turnOpts.safeRoundtableHandoff && !frame._onSyntheticQueued
          ? frame.content.text : undefined,
        reviewRequest: consumeReviewRequest(session, safeClientMessageId, frame.content.text ?? '', leaderModel),
        sessionKey,
        sessionId: frame.peer.id,
        topic: finalText,
        workspaceDir,
        leaderModel,
        parentAgentId: agent.id,
        traceId: safeTraceId,
        effort: turnOpts.safeEffortLevel ?? undefined,
        expertTeam: turnOpts.safeExpertTeam,
        members: lockedMembers ?? [],
        fallbackMembers,
        plannerContext,
        callbacks,
        runPlannerTurn: executors.runPlannerTurn,
        runMemberTurn: executors.runMemberTurn,
        runJudgeTurn: executors.runJudgeTurn,
        resolveAgentDef: async (id) => {
          const cfg = await host._getAgentsConfig()
          return cfg.agents.find((a) => a.id === id)
        },
        log: host.log,
      })
      activeRtSession = rtSession
      manager.register(rtSession)
      host.log.info('roundtable_started', {
        sessionKey,
        roundtableId,
        parentEffort: turnOpts.safeEffortLevel ?? undefined,
        plannerEffort: resolveRoundtablePlannerEffort(turnOpts.safeEffortLevel ?? undefined),
        memberDefaultEffort: resolveRoundtableMemberEffort(turnOpts.safeEffortLevel ?? undefined),
        judgeEffort: resolveRoundtableJudgeEffort(turnOpts.safeEffortLevel ?? undefined),
        lockedExpertTeam: hasLockedExpertTeam,
        members: (lockedMembers ?? fallbackMembers).map((m) => ({
          name: m.name,
          model: m.model,
          family: m.family,
        })),
      })
      outcome = await rtSession.runInitial()
    }

    const finalSnapshot = visibleSnapshot(activeRtSession)
    const persistStatus = wasAborted || outcome.pausedByUserStop ? 'interrupted' : 'completed'
    const usageTotals = pickNonEmptyUsageTotals(
      outcome.usageTotals ?? activeRtSession?.getUsageTotals(),
    )
    const persisted = await persistRoundtableTurn({
      host,
      session,
      sessionKey,
      reservation,
      userText: finalText,
      assistantText: outcome.summaryText,
      leader,
      status: persistStatus,
      snapshot: finalSnapshot,
      turnStartedAt,
      clientMessageId: safeClientMessageId,
      requestId: turnOpts.safeRequestId,
      model: persistModel,
      traceId: safeTraceId,
      ...(usageTotals ? { usageTotals } : {}),
    })

    host.deliver(
      {
        ...out,
        blocks: [
          ...(finalSnapshot
            ? [
                {
                  kind: 'swarm_snapshot' as const,
                  blockId: `rt-${finalSnapshot.swarmId}`,
                  snapshot: finalSnapshot,
                },
              ]
            : []),
          { kind: 'text', text: outcome.summaryText, messageId: leader?.finalMessageId ?? reservation.messageId },
        ],
        isFinal: false,
      },
      undefined,
    )
    host.deliver({ ...out, blocks: [], isFinal: true }, undefined)

    if (persistStatus === 'completed' && outcome.stage === 'concluded') {
      confirmedConclusion = activeRtSession
      conclusionAcked = persisted === 'acked'
    }
    host._runLog.complete(currentRun, {
      status: 'completed',
      cost: outcome.totalCostUsd,
    })
    if (frame.idempotencyKey && frame._idempotencyPreReserved === true) {
      host._updateWechatIdempotency(frame.idempotencyKey, { completed: true })
    }
    return outcome
  } catch (err) {
    turnError = err
    const msg = err instanceof Error ? err.message : String(err)
    const errorText = `[error] 圆桌运行异常：${msg}`
    if (reservation && !reservation.cancelledBeforeStart) {
      const errorUsage = pickNonEmptyUsageTotals(activeRtSession?.getUsageTotals())
      await persistRoundtableTurn({
        host,
        session,
        sessionKey,
        reservation,
        userText: finalText,
        assistantText: errorText,
        leader,
        status: 'crashed',
        snapshot: visibleSnapshot(activeRtSession),
        turnStartedAt,
        clientMessageId: safeClientMessageId,
        requestId: turnOpts.safeRequestId,
        model: persistModel,
        traceId: safeTraceId,
        errorCode: 'ROUNDTABLE_EXECUTION_ERROR',
        errorDetail: msg,
        ...(errorUsage ? { usageTotals: errorUsage } : {}),
      }).catch((persistErr) =>
        host.log.warn('roundtable_error_persist_failed', { sessionKey }, persistErr as Error),
      )
    }
    host._runLog.complete(currentRun, { status: 'failed', error: msg })
    host.deliver(
      {
        ...out,
        blocks: [
          {
            kind: 'text',
            text: errorText,
            ...(reservation ? { messageId: leader?.finalMessageId ?? reservation.messageId } : {}),
          },
        ],
        isFinal: true,
      },
      undefined,
    )
    throw err
  } finally {
    externalTurnGuard.signal.removeEventListener('abort', onExternalAbort)
    activeTurnOut = null
    leader = undefined
    session._currentDispatch = undefined
    if (safeClientMessageId) {
      host._recordRingEvictions(host._outboundRing.endActiveTurn(sessionKey, safeClientMessageId))
    }
    externalTurnGuard.finish(turnError || wasAborted ? 'errored' : 'completed')
    if (promptQueueLifecycle) {
      try {
        await promptQueueLifecycle.onSettled(turnError)
      } catch (err) {
        host.log.error('prompt queue settlement failed after roundtable turn', { sessionKey }, err as Error)
      } finally {
        promptQueueExecutionFence?.release()
      }
    }
    // Only after tape ACK, terminal frame, external lock and queue fence release.
    if (!turnError && confirmedConclusion) {
      await handOff(confirmedConclusion, conclusionAcked && session.turns === reservation?.turnIndex)
    } else if (!turnError && delayedConclusion) {
      await delayedConclusion()
    }
  }
}
