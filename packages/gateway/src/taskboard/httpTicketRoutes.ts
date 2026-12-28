/**
 * Taskboard `/api/board/tickets*` CRUD and ticket lifecycle/move/audit action handlers
 * extracted from `taskboard/http.ts` (OCV5-1185 P2-1C).
 */
import type { ServerResponse } from 'node:http'
import { isEngineLocalTurnExempt } from '../gatewayRuntimeSettings.js'
import { createComment } from './db/comments.js'
import {
  type TaskboardDb,
  TaskboardNotFound,
  TaskboardValidationError,
  TaskboardVersionConflict,
} from './db/index.js'
import { getDefaultPipeline, getPipeline, getStage, listStages } from './db/pipelines.js'
import { getActiveLease, getLatestRunMetadata } from './db/runs.js'
import { createTicket, listTickets, updateTicket } from './db/tickets.js'
import {
  type Actor,
  type AuthorKind,
  TICKET_SOURCES,
  type Ticket,
  type TicketSource,
  type TicketStatus,
  normalizeTicketPriority,
  normalizeTicketSeverity,
  normalizeTicketStatusCsv,
  normalizeTicketType,
  normalizeTicketTypeCsv,
} from './domain.js'
import { hasPendingTaskboardExecution } from './executionState.js'
import { stageLoopCountOnProgress } from './guardrails.js'
import {
  finishActiveRun,
  handleClaim,
  handlePatrol,
  handleStop,
  requestHumanRunStop,
} from './httpRelationAndRunRoutes.js'
import {
  type TaskboardHttpContext,
  asBoolean,
  asNullableNumber,
  asNullableString,
  asString,
  asStringArray,
  enrichTaskboardRuns,
  resolveProject,
  sendError,
  sendJson,
  unwrapEnum,
  unwrapEnumCsv,
} from './httpShared.js'
import {
  AUDIT_EVIDENCE_MAX,
  AUDIT_REASON_MAX,
  HUMAN_ACTOR_ID,
  actorIdOf,
  applyBacklogApproval,
  applyHumanAckAdvance,
  auditIdentity,
  auditText,
  currentStage,
  nextStage,
  parseLimit,
  parseOffset,
  previousAiStage,
  recordActivity,
  recordAudit,
  requireExpectedVersion,
  requireTicket,
} from './httpValidators.js'
import { handleMove } from './httpTicketMoveRoutes.js'
import { taskboardRunControls } from './runControl.js'
import { TaskboardTransitionDenied, assertTransition } from './stateMachine.js'

export type TicketAction =
  | 'ready'
  | 'claim'
  | 'advance'
  | 'block'
  | 'approve'
  | 'reject'
  | 'done'
  | 'cancel'
  | 'comment'
  | 'patrol'
  | 'stop'
  | 'move'

export function handleListTickets(res: ServerResponse, url: URL, db: TaskboardDb): void {
  let projectId = url.searchParams.get('projectId') ?? undefined
  if (projectId) {
    const project = resolveProject(db, projectId)
    if (!project) throw new TaskboardNotFound('project', projectId)
    projectId = project.id
  }
  const status = unwrapEnumCsv(url.searchParams.get('status'), normalizeTicketStatusCsv)
  const type = unwrapEnumCsv(url.searchParams.get('type'), normalizeTicketTypeCsv)
  const priority = unwrapEnum(url.searchParams.get('priority'), normalizeTicketPriority)
  const result = listTickets(db, {
    projectId,
    status,
    type,
    priority,
    assignee: url.searchParams.get('assignee') ?? undefined,
    stageId: url.searchParams.get('stageId') ?? undefined,
    label: url.searchParams.get('label') ?? undefined,
    q: url.searchParams.get('q') ?? undefined,
    limit: parseLimit(url),
    offset: parseOffset(url),
  })
  sendJson(res, 200, result)
}

export function handleCreateTicket(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
): void {
  if ('identifier' in body || 'version' in body || 'id' in body) {
    throw new TaskboardValidationError('identifier / version / id must not be sent')
  }
  const projectRef = asString(body.projectId)
  const title = asString(body.title)
  const typeRaw = asString(body.type)
  if (!projectRef || !title || !typeRaw) {
    throw new TaskboardValidationError('projectId, type and title are required')
  }
  const typeRes = normalizeTicketType(typeRaw)
  if (!typeRes.ok) throw new TaskboardValidationError(typeRes.message)
  const type = typeRes.value
  const project = resolveProject(db, projectRef)
  if (!project) throw new TaskboardNotFound('project', projectRef)

  let pipelineId = asNullableString(body.pipelineId) ?? null
  let stageId = asNullableString(body.stageId) ?? null
  if (!pipelineId) {
    const pipeline = getDefaultPipeline(db, project.id, type)
    if (pipeline) {
      pipelineId = pipeline.id
      if (!stageId) {
        const first = listStages(db, pipeline.id)[0]
        stageId = first?.id ?? null
      }
    }
  }

  const priority = unwrapEnum(asString(body.priority), normalizeTicketPriority)
  const severity = unwrapEnum(asNullableString(body.severity), normalizeTicketSeverity)
  const sourceRaw = asString(body.source)
  if (sourceRaw && !(TICKET_SOURCES as readonly string[]).includes(sourceRaw)) {
    throw new TaskboardValidationError(
      `invalid source: "${sourceRaw}". Allowed values: ${TICKET_SOURCES.join(', ')}`,
    )
  }

  const statusRaw = asString(body.status)
  let status: TicketStatus | undefined
  if (statusRaw) {
    if (statusRaw !== 'backlog' && statusRaw !== 'ready') {
      throw new TaskboardValidationError('status must be backlog or ready')
    }
    if (statusRaw === 'ready' && actor !== 'human') {
      throw new TaskboardTransitionDenied(
        'actor_denied',
        '直接开工只有人能做，AI 不能把新建单据标为待执行。',
      )
    }
    status = statusRaw
  }

  const ticket = createTicket(db, {
    projectId: project.id,
    type,
    title,
    body: asString(body.body) ?? '',
    status,
    priority: priority ?? 'P2',
    severity: severity ?? null,
    labels: asStringArray(body.labels) ?? [],
    assignee: asNullableString(body.assignee) ?? null,
    reporter: asString(body.reporter) ?? HUMAN_ACTOR_ID,
    source: (sourceRaw as TicketSource | undefined) ?? 'manual',
    originSessionKey: asNullableString(body.originSessionKey) ?? null,
    dueDate: asNullableNumber(body.dueDate) ?? null,
    startDate: asNullableNumber(body.startDate) ?? null,
    pipelineId,
    stageId,
  })
  recordActivity(
    db,
    ticket.id,
    actor,
    actorIdOf(actor),
    'ticket_created',
    'status',
    null,
    ticket.status,
  )
  sendJson(res, 201, { ok: true, ticket })
}

export async function handleGetTicket(
  res: ServerResponse,
  url: URL,
  db: TaskboardDb,
  idOrIdent: string,
  ctx: TaskboardHttpContext,
): Promise<void> {
  const ticket = requireTicket(db, idOrIdent)
  const expand = (url.searchParams.get('expand') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const extra: { pipeline?: ReturnType<typeof getPipeline>; stage?: ReturnType<typeof getStage> } =
    {}
  if (expand.includes('pipeline')) {
    extra.pipeline = ticket.pipelineId ? getPipeline(db, ticket.pipelineId) : null
  }
  if (expand.includes('stage')) {
    extra.stage = ticket.stageId ? getStage(db, ticket.stageId) : null
  }
  if (expand.includes('execution')) {
    const run = getActiveLease(db, ticket.id) ?? getLatestRunMetadata(db, ticket.id)
    const execution = run
      ? { ...(await enrichTaskboardRuns(ctx, [run]))[0], outputMd: null, summary: null }
      : null
    sendJson(res, 200, { ticket, ...extra, execution })
    return
  }
  sendJson(res, 200, { ticket, ...extra })
}

export function handlePatchTicket(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  idOrIdent: string,
): void {
  const ticket = requireTicket(db, idOrIdent)
  const expectedVersion = requireExpectedVersion(body)
  const severityRaw = asNullableString(body.severity)
  const updated = updateTicket(db, ticket.id, expectedVersion, {
    title: asString(body.title),
    body: asString(body.body),
    priority: unwrapEnum(asString(body.priority), normalizeTicketPriority),
    severity: severityRaw === null ? null : unwrapEnum(severityRaw, normalizeTicketSeverity),
    labels: asStringArray(body.labels),
    assignee: asNullableString(body.assignee),
    dueDate: asNullableNumber(body.dueDate),
    startDate: asNullableNumber(body.startDate),
    blockedReason: asNullableString(body.blockedReason),
  })
  recordActivity(db, ticket.id, actor, actorIdOf(actor), 'field_updated')
  sendJson(res, 200, { ok: true, ticket: updated })
}

export async function handleTicketAction(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  idOrIdent: string,
  action: TicketAction,
  ctx: TaskboardHttpContext,
): Promise<void> {
  const ticket = requireTicket(db, idOrIdent)
  // Comments and the separate field-only PATCH never start or transition a run.
  if (action === 'comment') return handleComment(res, body, db, actor, ticket)
  const activeExecution = getActiveLease(db, ticket.id)
  const control = activeExecution?.leaseOwner
    ? taskboardRunControls.get(activeExecution.id, ticket.id, activeExecution.leaseOwner)
    : undefined
  const runningControl = control ?? taskboardRunControls.getActiveForTicket(ticket.id)
  if (actor !== 'human' && runningControl?.signal.aborted) {
    return sendError(res, 409, '本次执行已停止', { code: 'USER_CANCELLED' })
  }
  const cancelRunningRun = asBoolean(body.cancelRunningRun) ?? false
  const canStopBeforeAction =
    actor === 'human' &&
    (action === 'done' || action === 'cancel' || action === 'block' || action === 'ready') &&
    cancelRunningRun
  if (canStopBeforeAction && hasPendingTaskboardExecution(db, ticket.id)) {
    const expectedVersion = requireExpectedVersion(body)
    if (expectedVersion !== ticket.version) {
      throw new TaskboardVersionConflict(ticket.id, expectedVersion, ticket.version)
    }
    const activeRun = getActiveLease(db, ticket.id)
    if (!activeRun) {
      return sendError(res, 409, '上一轮执行仍在收尾，请稍后重试', { code: 'active_execution', retryAfterMs: 2_000 })
    }
    const stopped = requestHumanRunStop(db, ticket.id, expectedVersion, activeRun.id)
    if (stopped.kind === 'conflict') {
      return sendError(res, 409, stopped.message, { code: stopped.code })
    }
    if (stopped.kind !== 'terminal') {
      return sendError(res, 409, '已请求停止本次执行，收尾完成后请再次操作。', {
        code: 'stop_pending', retryAfterMs: 2_000,
        detail: { ticket: stopped.ticket, runId: activeRun.id },
      })
    }
    if (hasPendingTaskboardExecution(db, ticket.id)) {
      return sendError(res, 409, '上一轮执行仍在收尾，请稍后重试', { code: 'active_execution', retryAfterMs: 2_000 })
    }
  } else if (
    ((actor === 'human' && action !== 'stop' && action !== 'move') ||
      (actor === 'agent' &&
        action === 'cancel' &&
        (ctx.allowAgentCancelWithAudit ?? isEngineLocalTurnExempt())) ||
      (actor === 'agent' &&
        (action === 'approve' || action === 'reject') &&
        (ctx.allowAgentVerbalApprove ?? isEngineLocalTurnExempt()))) &&
    hasPendingTaskboardExecution(db, ticket.id)
  ) {
    const message = activeExecution && !runningControl?.signal.aborted
      ? '请先停止本次执行，收尾完成后再操作'
      : '上一轮执行仍在收尾，请稍后刷新工单再重试'
    return sendError(res, 409, message, { code: 'active_execution', retryAfterMs: 2_000 })
  }
  if (action === 'patrol') await handlePatrol(res, body, db, actor, ticket, ctx)
  else if (action === 'stop') handleStop(res, body, db, actor, ticket)
  else if (action === 'claim') handleClaim(res, body, db, actor, ticket)
  else if (action === 'ready') handleReady(res, body, db, actor, ticket)
  else if (action === 'advance') handleAdvance(res, body, db, actor, ticket)
  else if (action === 'block') handleBlock(res, body, db, actor, ticket)
  else if (action === 'approve') handleApprove(res, body, db, actor, ticket, ctx)
  else if (action === 'reject') handleReject(res, body, db, actor, ticket, ctx)
  else if (action === 'done') handleDone(res, body, db, actor, ticket, ctx)
  else if (action === 'move') handleMove(res, body, db, actor, ticket)
  else handleCancel(res, body, db, actor, ticket, ctx)
}

function handleComment(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
): void {
  const text = asString(body.body)
  if (!text || !text.trim()) throw new TaskboardValidationError('comment body is required')
  const authorKind: AuthorKind = actor
  const comment = createComment(db, {
    ticketId: ticket.id,
    authorKind,
    author:
      asString(body.author) ??
      actorIdOf(actor, asString(body.owner), currentStage(db, ticket)?.agentId),
    body: text,
    runId: asNullableString(body.runId) ?? null,
  })
  sendJson(res, 200, { ok: true, comment })
}

function handleReady(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
): void {
  const expectedVersion = requireExpectedVersion(body)
  const actorId = actorIdOf(actor, asString(body.owner) ?? asString(body.author))
  const updated = db
    .transaction(() => {
      const current = requireTicket(db, ticket.id)
      if (current.version !== expectedVersion) {
        throw new TaskboardVersionConflict(ticket.id, expectedVersion, current.version)
      }
      if (hasPendingTaskboardExecution(db, ticket.id)) return null
      if (current.status === 'backlog') {
        return applyBacklogApproval(db, current, expectedVersion, actor, actorId)
      }
      const stage = currentStage(db, current)
      assertTransition({
        from: current.status,
        to: 'ready',
        actor,
        autoClose: stage?.autoClose,
        stageOnSuccess: stage?.onSuccess,
      })
      const result = updateTicket(db, current.id, expectedVersion, {
        status: 'ready',
        ...(current.status === 'done' || current.status === 'canceled' ? { closedAt: null } : {}),
      })
      recordActivity(
        db,
        current.id,
        actor,
        actorId,
        'status_changed',
        'status',
        current.status,
        'ready',
      )
      return result
    })
    .immediate()
  if (!updated) {
    sendError(res, 409, '上一轮执行仍在收尾，请稍后重试', { code: 'active_execution', retryAfterMs: 2_000 })
    return
  }
  sendJson(res, 200, { ok: true, ticket: updated })
}

function handleAdvance(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
): void {
  const expectedVersion = requireExpectedVersion(body)
  const stage = currentStage(db, ticket)
  if (!stage) throw new TaskboardValidationError('ticket has no stage')
  const nxt = stage.onSuccess === 'advance' ? nextStage(db, stage) : null
  let to: TicketStatus
  let nextStageId = ticket.stageId
  if (stage.onSuccess === 'wait_human') {
    to = 'waiting_human'
  } else if (stage.onSuccess === 'stay') {
    to = 'ready'
  } else if (!nxt) {
    to = stage.autoClose ? 'done' : 'waiting_human'
  } else if (nxt.kind !== 'ai') {
    to = 'waiting_human'
    nextStageId = nxt.id
  } else {
    to = 'ready'
    nextStageId = nxt.id
  }
  const stageLoopCount = stageLoopCountOnProgress(
    ticket.stageLoopCount,
    ticket.stageId,
    nextStageId,
    to,
  )
  assertTransition({
    from: ticket.status,
    to,
    actor,
    stageOnSuccess: stage.onSuccess,
    autoClose: stage.autoClose,
  })
  const actorId = actorIdOf(actor, asString(body.owner) ?? asString(body.author), stage.agentId)
  const updated = db.transaction(() => {
    const active = getActiveLease(db, ticket.id)
    const runId = asString(body.runId) ?? active?.id ?? null
    finishActiveRun(db, ticket, body)
    const summary = asString(body.summary) ?? asString(body.outputMd)
    if (summary) {
      createComment(db, {
        ticketId: ticket.id,
        authorKind: actor,
        author: actorId,
        body: summary,
        runId,
      })
    }
    const next = updateTicket(db, ticket.id, expectedVersion, {
      status: to,
      stageId: nextStageId,
      stageLoopCount,
      closedAt: to === 'done' ? Date.now() : undefined,
    })
    recordActivity(
      db,
      ticket.id,
      actor,
      actorId,
      nextStageId && nextStageId !== ticket.stageId ? 'stage_advanced' : 'status_changed',
      'status',
      ticket.status,
      to,
    )
    return next
  })()
  sendJson(res, 200, { ok: true, ticket: updated })
}

function handleBlock(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
): void {
  const expectedVersion = requireExpectedVersion(body)
  const reason = auditText(body.reason, 'reason', AUDIT_REASON_MAX)
  if (!reason) throw new TaskboardValidationError('reason is required')
  const evidence = auditText(body.evidence, 'evidence', AUDIT_EVIDENCE_MAX)
  const stage = currentStage(db, ticket)
  assertTransition({
    from: ticket.status,
    to: 'blocked',
    actor,
    autoClose: stage?.autoClose,
    stageOnSuccess: stage?.onSuccess,
    audit: { reason, evidence },
  })
  const who = auditIdentity(actor, body, stage?.agentId)
  const actorId = who.actorId
  const updated = db.transaction(() => {
    const next = updateTicket(db, ticket.id, expectedVersion, {
      status: 'blocked',
      blockedReason: reason,
    })
    recordActivity(db, ticket.id, actor, actorId, 'status_changed', 'status', ticket.status, 'blocked')
    if (actor !== 'human') {
      recordAudit(db, ticket, actor, who, 'block_audit', 'blocked', reason, evidence)
    }
    return next
  })()
  sendJson(res, 200, { ok: true, ticket: updated })
}

function handleApprove(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
  ctx: TaskboardHttpContext,
): void {
  const expectedVersion = requireExpectedVersion(body)
  const stage = currentStage(db, ticket)
  const who = auditIdentity(actor, body, stage?.agentId)
  const actorId = who.actorId
  if (ticket.status === 'backlog') {
    const updated = applyBacklogApproval(db, ticket, expectedVersion, actor, actorId)
    ctx.onTicketDecisionChanged?.()
    sendJson(res, 200, { ok: true, ticket: updated })
    return
  }
  const close = asBoolean(body.close)
  const reason = auditText(body.reason, 'reason', AUDIT_REASON_MAX)
  const evidence = auditText(body.evidence, 'evidence', AUDIT_EVIDENCE_MAX)
  const allowAgentVerbalApprove = ctx.allowAgentVerbalApprove ?? isEngineLocalTurnExempt()
  const nxt = stage ? nextStage(db, stage) : null
  const isLast = !nxt
  const shouldClose =
    close === true || (isLast && close !== false && ticket.status === 'waiting_human')
  if (shouldClose) {
    if (actor === 'agent' && !stage?.autoClose && (!reason || !evidence)) {
      throw new TaskboardValidationError(
        'agent 落实口头验收关单必须同时提供 reason（口头批准原话/理由）与 evidence（会话/证据链接），会写入审计记录',
      )
    }
    assertTransition({
      from: ticket.status,
      to: 'done',
      actor,
      autoClose: stage?.autoClose,
      audit: { reason, evidence },
    })
    const updated = db.transaction(() => {
      const next = updateTicket(db, ticket.id, expectedVersion, {
        status: 'done',
        closedAt: Date.now(),
      })
      recordActivity(db, ticket.id, actor, actorId, 'status_changed', 'status', ticket.status, 'done')
      if (actor !== 'human' || reason || evidence) {
        recordAudit(db, ticket, actor, who, 'close_audit', 'done', reason, evidence)
      }
      return next
    })()
    ctx.onTicketDecisionChanged?.()
    sendJson(res, 200, { ok: true, ticket: updated })
    return
  }
  if (
    actor === 'agent' &&
    allowAgentVerbalApprove &&
    ticket.status === 'waiting_human' &&
    (!reason || !evidence)
  ) {
    throw new TaskboardValidationError(
      'agent 落实口头审批推进待确认单据必须同时提供 reason（口头审批原话/理由）与 evidence（会话/证据链接），会写入审计记录',
    )
  }
  assertTransition({
    from: ticket.status,
    to: 'ready',
    actor,
    autoClose: stage?.autoClose,
    allowAgentVerbalApprove,
    audit: { reason, evidence },
  })
  const updated = db.transaction(() => {
    const next = applyHumanAckAdvance(db, ticket, expectedVersion, actor, actorId, {
      allowAgentVerbalApprove,
      audit: { reason, evidence },
    })
    if (actor === 'agent') {
      recordAudit(db, ticket, actor, who, 'verbal_approve_audit', 'ready', reason, evidence)
    }
    return next
  })()
  ctx.onTicketDecisionChanged?.()
  sendJson(res, 200, { ok: true, ticket: updated })
}

function handleReject(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
  ctx: TaskboardHttpContext,
): void {
  const expectedVersion = requireExpectedVersion(body)
  const reason = auditText(body.reason, 'reason', AUDIT_REASON_MAX)
  if (!reason) throw new TaskboardValidationError('reason is required')
  const evidence = auditText(body.evidence, 'evidence', AUDIT_EVIDENCE_MAX)
  const allowAgentVerbalApprove = ctx.allowAgentVerbalApprove ?? isEngineLocalTurnExempt()
  const stage = currentStage(db, ticket)
  assertTransition({
    from: ticket.status,
    to: 'ready',
    actor,
    autoClose: stage?.autoClose,
    allowAgentVerbalApprove,
    audit: { reason, evidence },
  })
  let targetStageId = asNullableString(body.targetStageId) ?? null
  if (!targetStageId && stage) {
    targetStageId = previousAiStage(db, stage)?.id ?? ticket.stageId
  }
  if (targetStageId) {
    const target = getStage(db, targetStageId)
    if (!target) throw new TaskboardNotFound('stage', targetStageId)
    if (stage && target.pipelineId !== stage.pipelineId) {
      throw new TaskboardValidationError('targetStageId is not on the current pipeline')
    }
  }
  const who = auditIdentity(actor, body, stage?.agentId)
  const updated = db.transaction(() => {
    const next = updateTicket(db, ticket.id, expectedVersion, {
      status: 'ready',
      stageId: targetStageId,
      blockedReason: null,
    })
    createComment(db, {
      ticketId: ticket.id,
      authorKind: actor,
      author: who.actorId,
      body: reason,
    })
    recordActivity(
      db,
      ticket.id,
      actor,
      who.actorId,
      'status_changed',
      'status',
      ticket.status,
      'ready',
    )
    if (actor === 'agent') {
      recordAudit(db, ticket, actor, who, 'verbal_approve_audit', 'ready', reason, evidence)
    }
    return next
  })()
  ctx.onTicketDecisionChanged?.()
  sendJson(res, 200, { ok: true, ticket: updated })
}

function handleDone(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
  ctx: TaskboardHttpContext,
): void {
  const expectedVersion = requireExpectedVersion(body)
  const stage = currentStage(db, ticket)
  const reason = auditText(body.reason, 'reason', AUDIT_REASON_MAX)
  const evidence = auditText(body.evidence, 'evidence', AUDIT_EVIDENCE_MAX)
  if (actor === 'agent' && !stage?.autoClose && (!reason || !evidence)) {
    throw new TaskboardValidationError(
      'agent 关单必须同时提供 reason（关单理由）与 evidence（证据链接），会写入审计记录',
    )
  }
  assertTransition({
    from: ticket.status,
    to: 'done',
    actor,
    autoClose: stage?.autoClose ?? false,
    audit: { reason, evidence },
  })
  const who = auditIdentity(actor, body, stage?.agentId)
  const actorId = who.actorId
  const updated = db.transaction(() => {
    const next = updateTicket(db, ticket.id, expectedVersion, {
      status: 'done',
      closedAt: Date.now(),
    })
    recordActivity(db, ticket.id, actor, actorId, 'status_changed', 'status', ticket.status, 'done')
    if (actor !== 'human' || reason || evidence) {
      recordAudit(db, ticket, actor, who, 'close_audit', 'done', reason, evidence)
    }
    return next
  })()
  if (ticket.status === 'waiting_human' || ticket.status === 'backlog') {
    ctx.onTicketDecisionChanged?.()
  }
  sendJson(res, 200, { ok: true, ticket: updated })
}

function handleCancel(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
  ctx: TaskboardHttpContext,
): void {
  const expectedVersion = requireExpectedVersion(body)
  const stage = currentStage(db, ticket)
  const allowAgentCancelWithAudit = ctx.allowAgentCancelWithAudit ?? isEngineLocalTurnExempt()
  if (actor === 'agent') {
    if (!allowAgentCancelWithAudit) {
      assertTransition({
        from: ticket.status,
        to: 'canceled',
        actor,
        autoClose: stage?.autoClose,
        allowAgentCancelWithAudit: false,
      })
    }
    const reason = auditText(body.reason, 'reason', AUDIT_REASON_MAX)
    const evidence = auditText(body.evidence, 'evidence', AUDIT_EVIDENCE_MAX)
    if (!reason || !evidence) {
      throw new TaskboardValidationError(
        'agent 取消单据必须同时提供 reason（取消理由）与 evidence（证据链接），会写入审计记录',
      )
    }
    assertTransition({
      from: ticket.status,
      to: 'canceled',
      actor,
      autoClose: stage?.autoClose,
      allowAgentCancelWithAudit: true,
      audit: { reason, evidence },
    })
    const who = auditIdentity(actor, body, stage?.agentId)
    const updated = db.transaction(() => {
      const next = updateTicket(db, ticket.id, expectedVersion, {
        status: 'canceled',
        closedAt: Date.now(),
        blockedReason: reason,
      })
      recordActivity(
        db,
        ticket.id,
        actor,
        who.actorId,
        'status_changed',
        'status',
        ticket.status,
        'canceled',
      )
      recordAudit(db, ticket, actor, who, 'cancel_audit', 'canceled', reason, evidence)
      return next
    })()
    if (ticket.status === 'waiting_human' || ticket.status === 'backlog') {
      ctx.onTicketDecisionChanged?.()
    }
    sendJson(res, 200, { ok: true, ticket: updated })
    return
  }

  const rawReason = asNullableString(body.reason)
  const reason = auditText(rawReason, 'reason', AUDIT_REASON_MAX)
  const evidence = auditText(body.evidence, 'evidence', AUDIT_EVIDENCE_MAX)
  assertTransition({
    from: ticket.status,
    to: 'canceled',
    actor,
    autoClose: stage?.autoClose,
    allowAgentCancelWithAudit,
    audit: { reason, evidence },
  })
  const who = auditIdentity(actor, body, stage?.agentId)
  const updated = db.transaction(() => {
    const next = updateTicket(db, ticket.id, expectedVersion, {
      status: 'canceled',
      closedAt: Date.now(),
      blockedReason: rawReason === undefined ? ticket.blockedReason : rawReason,
    })
    recordActivity(
      db,
      ticket.id,
      actor,
      who.actorId,
      'status_changed',
      'status',
      ticket.status,
      'canceled',
    )
    if (reason || evidence) {
      recordAudit(db, ticket, actor, who, 'cancel_audit', 'canceled', reason, evidence)
    }
    return next
  })()
  if (ticket.status === 'waiting_human' || ticket.status === 'backlog') {
    ctx.onTicketDecisionChanged?.()
  }
  sendJson(res, 200, { ok: true, ticket: updated })
}
