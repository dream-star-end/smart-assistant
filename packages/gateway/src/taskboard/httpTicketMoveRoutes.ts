/**
 * Taskboard `/api/board/tickets/:id/move` drag-and-drop stage move handler
 * extracted from `taskboard/httpTicketRoutes.ts` (OCV5-1185 P2-1C).
 */
import type { ServerResponse } from 'node:http'
import { createActivity } from './db/activity.js'
import { createComment } from './db/comments.js'
import {
  type TaskboardDb,
  TaskboardNotFound,
  TaskboardValidationError,
  TaskboardVersionConflict,
} from './db/index.js'
import { getStage, listStages } from './db/pipelines.js'
import { getActiveLease } from './db/runs.js'
import { updateTicket } from './db/tickets.js'
import type { Actor, Ticket } from './domain.js'
import { hasPendingTaskboardExecution } from './executionState.js'
import { stageLoopCountOnProgress } from './guardrails.js'
import { requestHumanRunStop } from './httpRelationAndRunRoutes.js'
import { asBoolean, asString, sendError, sendJson } from './httpShared.js'
import {
  TaskboardMoveDenied,
  actorIdOf,
  applyHumanAckAdvance,
  currentStage,
  recordActivity,
  requireExpectedVersion,
  toMoveStageRef,
} from './httpValidators.js'
import {
  formatMoveComment,
  interpretMove,
  isHumanReviewStage,
  publicStageRef,
} from './moveIntent.js'
import { listOpenBlockers } from './patrol.js'
import { assertTransition } from './stateMachine.js'

export function handleMove(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
): void {
  if (actor !== 'human') {
    sendError(res, 403, 'forbidden', { code: 'forbidden' })
    return
  }
  const expectedVersion = requireExpectedVersion(body)
  if (expectedVersion !== ticket.version) {
    throw new TaskboardVersionConflict(ticket.id, expectedVersion, ticket.version)
  }

  const toStageRaw = body.toStageId
  if (toStageRaw !== null && toStageRaw !== undefined && typeof toStageRaw !== 'string') {
    throw new TaskboardValidationError('toStageId must be a string or null')
  }
  const toStageId = toStageRaw === undefined ? null : (toStageRaw as string | null)
  const reason = asString(body.reason) ?? null
  const confirmSkippedStages = asBoolean(body.confirmSkippedStages) ?? false
  const cancelRunningRun = asBoolean(body.cancelRunningRun) ?? false

  if (toStageId) {
    const target = getStage(db, toStageId)
    if (!target) throw new TaskboardNotFound('stage', toStageId)
    if (ticket.pipelineId && target.pipelineId !== ticket.pipelineId) {
      throw new TaskboardMoveDenied(
        422,
        'stage_pipeline_mismatch',
        '目标阶段不属于该单据当前流水线。',
        { toStageId, pipelineId: ticket.pipelineId, stagePipelineId: target.pipelineId },
      )
    }
  }

  if (!ticket.pipelineId && toStageId !== null) {
    throw new TaskboardMoveDenied(422, 'no_interpretable_intent', '单据未挂流水线,无法解析拖动。', {
      why: 'no_pipeline',
    })
  }
  const stages = ticket.pipelineId ? listStages(db, ticket.pipelineId).map(toMoveStageRef) : []
  const parsed = interpretMove({
    status: ticket.status,
    stageId: ticket.stageId,
    pipelineId: ticket.pipelineId,
    toStageId,
    stages,
  })
  if (!parsed.ok) {
    throw new TaskboardMoveDenied(422, parsed.code, parsed.why, parsed.detail ?? { why: parsed.why })
  }
  const intent = parsed.intent

  if (intent.action === 'noop') {
    sendJson(res, 200, {
      ticket,
      move: {
        action: 'noop',
        label: intent.label,
        fromStageId: intent.fromStageId,
        toStageId: intent.toStageId,
        skippedStages: [],
        abandonedStage: null,
        commentId: null,
      },
    })
    return
  }

  const activeRun = getActiveLease(db, ticket.id)
  if (!activeRun && hasPendingTaskboardExecution(db, ticket.id)) {
    sendError(res, 409, '上一轮执行仍在收尾，请稍后刷新工单再移动', { code: 'active_execution', retryAfterMs: 2_000 })
    return
  }
  if (activeRun && !cancelRunningRun) {
    throw new TaskboardMoveDenied(
      409,
      'running_run_active',
      '单据正在执行,移动前必须取消当前 run。',
      { runId: activeRun?.id ?? null },
    )
  }

  const blockers = listOpenBlockers(db, ticket.id)
  const movingForward = intent.action === 'skip_forward' || intent.action === 'ack_advance'
  if (ticket.status === 'blocked' && blockers.length > 0 && movingForward) {
    throw new TaskboardMoveDenied(
      422,
      'blocked_dependency',
      '存在未解除的阻塞依赖,不能往后续站移动。',
      {
        blockers: blockers.map((b) => ({
          id: b.id,
          identifier: b.identifier,
          title: b.title,
          status: b.status,
        })),
      },
    )
  }

  if (intent.requiresConfirm && !confirmSkippedStages) {
    const humanReviewSkippedStages = intent.skippedStages
      .filter(isHumanReviewStage)
      .map((s) => publicStageRef(s))
    throw new TaskboardMoveDenied(
      422,
      'confirm_required',
      intent.abandonedStage
        ? '这次拖动会放弃当前站的工作，需要 confirmSkippedStages=true 确认。'
        : '这次拖动会跳过中间站,需要 confirmSkippedStages=true 确认。',
      {
        action: intent.action,
        skippedStages: intent.skippedStages.map((s) => publicStageRef(s)),
        abandonedStage: publicStageRef(intent.abandonedStage),
        humanReviewSkippedStages,
        warning: intent.warning,
      },
    )
  }
  if (intent.requiresReason && !reason?.trim()) {
    throw new TaskboardMoveDenied(
      422,
      'reason_required',
      '打回必须填写理由,目标站 agent 要能读到要改什么。',
      { action: intent.action },
    )
  }

  if (activeRun && cancelRunningRun) {
    const stopped = requestHumanRunStop(db, ticket.id, expectedVersion, activeRun.id)
    if (stopped.kind === 'conflict') {
      throw new TaskboardMoveDenied(409, stopped.code, stopped.message)
    }
    if (stopped.kind !== 'terminal') {
      sendError(res, 409, '已请求停止本次执行，收尾完成后请再次移动任务。', {
        code: 'stop_pending', retryAfterMs: 2_000,
        detail: { ticket: stopped.ticket, runId: activeRun.id },
      })
      return
    }
  }
  const actorId = actorIdOf(actor)
  const fromStage = currentStage(db, ticket)
  const toStage = intent.toStageId ? getStage(db, intent.toStageId) : null
  const result = db.transaction(() => {
    let updated: Ticket
    if (intent.action === 'ack_advance') {
      updated = applyHumanAckAdvance(db, ticket, expectedVersion, actor, actorId)
    } else {
      if (intent.toStatus !== ticket.status) {
        assertTransition({
          from: ticket.status,
          to: intent.toStatus,
          actor,
          autoClose: fromStage?.autoClose,
          stageOnSuccess: fromStage?.onSuccess,
        })
      }
      const nextStageId = intent.action === 'return_to_backlog' ? ticket.stageId : intent.toStageId
      const stageLoopCount = stageLoopCountOnProgress(
        ticket.stageLoopCount,
        ticket.stageId,
        nextStageId,
        intent.toStatus,
      )
      const approving = ticket.status === 'backlog' && intent.toStatus === 'ready'
      const returning = intent.toStatus === 'backlog'
      updated = updateTicket(db, ticket.id, expectedVersion, {
        status: intent.toStatus,
        stageId: nextStageId,
        stageLoopCount,
        closedAt:
          ticket.status === 'done' || ticket.status === 'canceled' || intent.toStatus === 'backlog'
            ? null
            : undefined,
        blockedReason: intent.action === 'return_to_backlog' ? null : undefined,
        approvedBy: approving ? actorId : returning ? null : undefined,
        approvedAt: approving ? Date.now() : returning ? null : undefined,
      })
      if (approving) {
        recordActivity(
          db,
          ticket.id,
          actor,
          actorId,
          'ticket_approved',
          'status',
          ticket.status,
          'ready',
        )
      }
    }

    const comment = createComment(db, {
      ticketId: ticket.id,
      authorKind: 'human',
      author: actorId,
      body: formatMoveComment({
        action: intent.action,
        label: intent.label,
        fromStageName: fromStage?.name ?? null,
        toStageName: toStage?.name ?? null,
        toBacklog: intent.action === 'return_to_backlog',
        reason,
        skippedStages: intent.skippedStages,
        abandonedStage: intent.abandonedStage,
      }),
    })
    createActivity(db, {
      ticketId: ticket.id,
      actor: 'human',
      actorId,
      action: `move:${intent.action}`,
      field: 'stage',
      fromValue: ticket.stageId,
      toValue: intent.toStageId,
    })
    if (intent.action !== 'ack_advance' && updated.status !== ticket.status) {
      recordActivity(
        db,
        ticket.id,
        'human',
        actorId,
        'status_changed',
        'status',
        ticket.status,
        updated.status,
      )
    }
    return { ticket: updated, commentId: comment.id }
  })()

  sendJson(res, 200, {
    ticket: result.ticket,
    move: {
      action: intent.action,
      label: intent.label,
      fromStageId: intent.fromStageId,
      toStageId: intent.toStageId,
      skippedStages: intent.skippedStages.map((s) => publicStageRef(s)),
      abandonedStage: publicStageRef(intent.abandonedStage),
      commentId: result.commentId,
    },
  })
}
