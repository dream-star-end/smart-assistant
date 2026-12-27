/**
 * Taskboard ticket collections (`runs`, `relations`, `comments`, `activity`, `timeline`),
 * run-context inspection, lease claim/finish, human run-stop, and manual patrol execution
 * routes extracted from `taskboard/http.ts` (OCV5-1185 P2-1C).
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { loadProjectContext, readProjectRunContextFile } from '@openclaude/storage'
import { listActivities } from './db/activity.js'
import { createComment, listComments } from './db/comments.js'
import {
  type TaskboardDb,
  TaskboardLeaseHeld,
  TaskboardNotFound,
  TaskboardValidationError,
  TaskboardVersionConflict,
} from './db/index.js'
import { getStage } from './db/pipelines.js'
import { addRelation, listRelations } from './db/relations.js'
import {
  acquireLease,
  getActiveLease,
  getLatestRunMetadata,
  getRun,
  insertRun,
  listRuns,
  updateRun,
} from './db/runs.js'
import { getSettings, getUsage } from './db/settings.js'
import { getTicketByIdOrIdentifier, updateTicket } from './db/tickets.js'
import { listTicketTimelinePage } from './db/timeline.js'
import {
  type Actor,
  RELATION_KINDS,
  type RelationKind,
  type RunStatus,
  type Ticket,
  alignedLeaseTtlMs,
  buildPatrolSessionKey,
} from './domain.js'
import { hasPendingTaskboardExecution } from './executionState.js'
import { getSharedPatrolSlots } from './guardrails.js'
import {
  type TaskboardHttpContext,
  asNullableString,
  asString,
  enrichTaskboardRuns,
  sendError,
  sendJson,
} from './httpShared.js'
import {
  HUMAN_ACTOR_ID,
  actorIdOf,
  currentStage,
  parseCsvEnums,
  parseLimit,
  parseOffset,
  readJsonBody,
  recordActivity,
  requireExpectedVersion,
  requireTicket,
} from './httpValidators.js'
import { taskboardRunControls } from './runControl.js'
import { assertTaskboardStagesRunnable } from './stagePreflight.js'
import { assertTransition } from './stateMachine.js'

export type TicketCollection = 'runs' | 'relations' | 'comments' | 'activity' | 'timeline'

// ── Manual Patrol Background Execution Hook ─────────────────────────────────

export interface PatrolExecutionJob {
  ticketId: string
  runId: string
  stageId: string
  agentId: string | null
  trigger: 'manual'
  sessionKey: string
}

export type PatrolExecutionHandler = (job: PatrolExecutionJob) => void

let _patrolHandler: PatrolExecutionHandler | null = null

export function setPatrolExecutionHandler(handler: PatrolExecutionHandler | null): void {
  _patrolHandler = handler
}

/**
 * The HTTP entry is process-wide but each listener owns only its own binding.
 * A draining listener must not clear the replacement listener's handler.
 */
export function bindPatrolExecution() {
  let owned: PatrolExecutionHandler | null = null
  return {
    setPatrolExecutionHandler(handler: PatrolExecutionHandler) {
      // Give each generation a distinct identity even when a callback is reused.
      owned = (job) => handler(job)
      setPatrolExecutionHandler(owned)
    },
    stop() {
      if (owned && _patrolHandler === owned) setPatrolExecutionHandler(null)
      owned = null
    },
  }
}

export function enqueuePatrolExecution(job: PatrolExecutionJob): void {
  const handler = _patrolHandler
  if (!handler) return
  queueMicrotask(() => {
    try {
      handler(job)
    } catch {
      /* never crash HTTP response if background patrol stub throws */
    }
  })
}

// ── Run Context & Ticket Collections / Relations / Timeline ─────────────────

export async function handleGetRunContext(
  res: ServerResponse,
  db: TaskboardDb,
  runId: string,
): Promise<void> {
  const run = getRun(db, runId)
  if (!run) throw new TaskboardNotFound('run', runId)
  const ticket = getTicketByIdOrIdentifier(db, run.ticketId)
  const projectId = ticket?.projectId ?? null
  let snapshot = null
  if (projectId && (run.contextSnapshotId || run.id)) {
    snapshot =
      (run.contextSnapshotId
        ? await readProjectRunContextFile(projectId, run.contextSnapshotId)
        : null) ?? (await readProjectRunContextFile(projectId, run.id))
  }
  let currentVersion: number | null = null
  if (projectId) {
    try {
      currentVersion = (await loadProjectContext(projectId)).version
    } catch {
      currentVersion = null
    }
  }
  sendJson(res, 200, {
    runId: run.id,
    contextSnapshotId: run.contextSnapshotId ?? null,
    contextSha256: run.contextSha256 ?? null,
    contextVersion: run.contextVersion ?? null,
    currentVersion,
    changed:
      run.contextVersion != null &&
      currentVersion != null &&
      run.contextVersion !== currentVersion,
    snapshot,
    disclaimer: '仅审计、不可逐字重放',
  })
}

export async function handleTicketCollection(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  db: TaskboardDb,
  actor: Actor,
  idOrIdent: string,
  collection: TicketCollection,
  ctx: TaskboardHttpContext,
): Promise<void> {
  const ticket = requireTicket(db, idOrIdent)
  if (collection === 'runs') {
    if (method !== 'GET') return sendError(res, 405, 'method not allowed')
    const status = parseCsvEnums(
      url.searchParams.get('status'),
      ['queued', 'running', 'succeeded', 'failed', 'timeout', 'skipped'] as const,
      'status',
    )
    const result = listRuns(db, {
      ticketId: ticket.id,
      stageId: url.searchParams.get('stageId') ?? undefined,
      status: status as RunStatus[] | undefined,
      limit: parseLimit(url),
      offset: parseOffset(url),
    })
    return sendJson(res, 200, { ...result, items: await enrichTaskboardRuns(ctx, result.items) })
  }
  if (collection === 'relations') {
    if (method === 'GET') return sendJson(res, 200, { items: listRelations(db, ticket.id) })
    if (method === 'POST') {
      const body = await readJsonBody(req)
      return handleAddRelation(res, body, db, actor, ticket)
    }
    return sendError(res, 405, 'method not allowed')
  }
  if (collection === 'comments') {
    if (method !== 'GET') return sendError(res, 405, 'method not allowed')
    return sendJson(res, 200, {
      items: listComments(db, ticket.id, {
        limit: parseLimit(url, 100, 500),
        offset: parseOffset(url),
      }),
    })
  }
  if (collection === 'activity') {
    if (method !== 'GET') return sendError(res, 405, 'method not allowed')
    return sendJson(res, 200, {
      items: listActivities(db, ticket.id, {
        limit: parseLimit(url, 100, 500),
        offset: parseOffset(url),
      }),
    })
  }
  if (method !== 'GET') return sendError(res, 405, 'method not allowed')
  return handleTimeline(res, url, db, ticket, ctx)
}

export function handleAddRelation(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
): void {
  const toRef = asString(body.toTicketId)
  const kindRaw = asString(body.kind)
  if (!toRef || !kindRaw) throw new TaskboardValidationError('toTicketId and kind are required')
  if (!(RELATION_KINDS as readonly string[]).includes(kindRaw)) {
    throw new TaskboardValidationError(`invalid relation kind: ${kindRaw}`)
  }
  const to = requireTicket(db, toRef)
  const relation = addRelation(db, {
    fromTicketId: ticket.id,
    toTicketId: to.id,
    kind: kindRaw as RelationKind,
  })
  recordActivity(
    db,
    ticket.id,
    actor,
    actorIdOf(actor),
    'relation_added',
    'relation',
    null,
    `${kindRaw}:${to.identifier}`,
  )
  sendJson(res, 201, { ok: true, relation })
}

export async function handleTimeline(
  res: ServerResponse,
  url: URL,
  db: TaskboardDb,
  ticket: Ticket,
  ctx: TaskboardHttpContext,
): Promise<void> {
  const limit = parseLimit(url, 100, 500)
  if (url.searchParams.get('window') === 'latest') {
    const page = listTicketTimelinePage(db, ticket.id, {
      limit,
      before: url.searchParams.get('before'),
      ifHead: url.searchParams.get('ifHead'),
    })
    const runs = page.items.flatMap((item) => (item.kind === 'run' ? [item.run] : []))
    const enriched = await enrichTaskboardRuns(ctx, runs)
    const byId = new Map(enriched.map((run) => [run.id, run]))
    sendJson(res, 200, {
      ...page,
      items: page.items.map((item) =>
        item.kind === 'run' ? { ...item, run: byId.get(item.run.id) ?? item.run } : item,
      ),
    })
    return
  }
  const comments = listComments(db, ticket.id, { limit: 500, offset: 0 })
  const activities = listActivities(db, ticket.id, { limit: 500, offset: 0 })
  const runs = listRuns(db, { ticketId: ticket.id, limit: 200, offset: 0 }).items
  type Item =
    | { kind: 'activity'; createdAt: number; activity: (typeof activities)[number] }
    | { kind: 'run'; createdAt: number; run: (typeof runs)[number] }
    | { kind: 'comment'; createdAt: number; comment: (typeof comments)[number] }
  const items: Item[] = [
    ...activities.map((activity) => ({
      kind: 'activity' as const,
      createdAt: activity.createdAt,
      activity,
    })),
    ...runs.map((run) => ({ kind: 'run' as const, createdAt: run.createdAt, run })),
    ...comments.map((comment) => ({
      kind: 'comment' as const,
      createdAt: comment.createdAt,
      comment,
    })),
  ]
  items.sort((a, b) => a.createdAt - b.createdAt || a.kind.localeCompare(b.kind))
  const window = items.slice(0, limit)
  const enriched = await enrichTaskboardRuns(
    ctx,
    window.flatMap((item) => (item.kind === 'run' ? [item.run] : [])),
  )
  const byId = new Map(enriched.map((run) => [run.id, run]))
  sendJson(res, 200, {
    items: window.map((item) =>
      item.kind === 'run' ? { ...item, run: byId.get(item.run.id) ?? item.run } : item,
    ),
  })
}

// ── Run Lease Claim / Finish / Human Stop / Manual Patrol ───────────────────

export function handleClaim(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
): void {
  const expectedVersion = requireExpectedVersion(body)
  const stage = currentStage(db, ticket)
  if (!stage) throw new TaskboardValidationError('ticket has no stage')
  const owner = asString(body.owner) ?? actorIdOf(actor, null, stage.agentId)
  const held = getActiveLease(db, ticket.id)
  if (held) {
    throw new TaskboardLeaseHeld(
      ticket.id,
      held.leaseOwner ?? 'unknown',
      held.leaseExpiresAt ?? 0,
    )
  }
  assertTransition({
    from: ticket.status,
    to: 'running',
    actor,
    hasLease: true,
    autoClose: stage.autoClose,
  })
  const result = db.transaction(() => {
    const run = acquireLease(
      db,
      ticket.id,
      stage.id,
      owner,
      alignedLeaseTtlMs(stage.timeoutSec),
      {
        agentId: stage.agentId,
        trigger: 'transition',
      },
    )
    const updated = updateTicket(db, ticket.id, expectedVersion, { status: 'running' })
    recordActivity(
      db,
      ticket.id,
      actor,
      owner,
      'status_changed',
      'status',
      ticket.status,
      'running',
    )
    return { run, ticket: updated }
  })()
  sendJson(res, 200, { ok: true, ticket: result.ticket })
}

export function finishActiveRun(
  db: TaskboardDb,
  ticket: Ticket,
  body: Record<string, unknown>,
  status: 'succeeded' | 'failed' = 'succeeded',
): void {
  const runId = asString(body.runId)
  const run = runId ? getRun(db, runId) : getActiveLease(db, ticket.id)
  if (!run) return
  const now = Date.now()
  updateRun(db, run.id, {
    status,
    summary: asNullableString(body.summary) ?? run.summary,
    outputMd: asNullableString(body.outputMd) ?? run.outputMd,
    finishedAt: now,
    durationMs: run.startedAt != null ? now - run.startedAt : null,
    leaseOwner: null,
    leaseExpiresAt: null,
  })
}

function recordHumanRunStop(
  db: TaskboardDb,
  current: Ticket,
  runId: string,
  expectedVersion: number,
): Ticket {
  const closed = current.status === 'done' || current.status === 'canceled'
  if (!closed && current.status !== 'blocked') {
    assertTransition({ from: current.status, to: 'blocked', actor: 'human' })
  }
  const updated = closed
    ? current
    : updateTicket(db, current.id, expectedVersion, {
        status: 'blocked',
        blockedReason: '用户停止本次执行',
      })
  if (closed) {
    recordActivity(db, current.id, 'human', HUMAN_ACTOR_ID, 'run_stop_requested', null, null, runId)
  } else {
    recordActivity(
      db,
      current.id,
      'human',
      HUMAN_ACTOR_ID,
      'status_changed',
      'status',
      current.status,
      'blocked',
    )
  }
  createComment(db, {
    ticketId: current.id,
    authorKind: 'human',
    author: HUMAN_ACTOR_ID,
    runId,
    body: closed
      ? '已请求停止仍在运行的本次执行，保留单据关闭状态与已有输出。'
      : '已请求停止本次执行，正在保留输出并收尾。结束后可重试。',
  })
  return updated
}

export function requestHumanRunStop(
  db: TaskboardDb,
  ticketId: string,
  expectedVersion: number,
  runId: string,
) {
  const outcome = db
    .transaction(() => {
      const current = requireTicket(db, ticketId)
      const run = getRun(db, runId)
      if (!run || run.ticketId !== current.id) throw new TaskboardNotFound('run', runId)
      if (run.status !== 'running' && run.status !== 'queued') {
        const latest = getLatestRunMetadata(db, current.id)
        const active = getActiveLease(db, current.id)
        if (latest?.id !== run.id || (active && active.id !== run.id)) {
          return { kind: 'terminal' as const, ticket: current, run }
        }
        const closing = taskboardRunControls.getActiveForTicket(current.id)
        if (!closing || closing.runId !== run.id || closing.rootSessionKey !== run.sessionKey) {
          return { kind: 'terminal' as const, ticket: current, run }
        }
        if (
          closing.humanStopRegistered &&
          (current.status === 'blocked' ||
            current.status === 'done' ||
            current.status === 'canceled')
        ) {
          return { kind: 'pending' as const, ticket: current, run }
        }
        if (current.version !== expectedVersion) {
          throw new TaskboardVersionConflict(current.id, expectedVersion, current.version)
        }
        const updated = recordHumanRunStop(db, current, run.id, expectedVersion)
        return { kind: 'requested' as const, ticket: updated, run, control: closing }
      }
      const now = Date.now()
      const active = getActiveLease(db, current.id, now)
      if (!active || active.id !== run.id || !run.leaseOwner) {
        return {
          kind: 'conflict' as const,
          code: 'run_changed',
          message: '当前执行已变化，请刷新后操作',
        }
      }
      const control = taskboardRunControls.get(run.id, current.id, run.leaseOwner)
      if (!control) {
        return {
          kind: 'conflict' as const,
          code: 'run_control_unavailable',
          message: '当前执行控制不可用，请等待执行收尾后重试',
        }
      }
      if (
        control.humanStopRegistered &&
        (current.status === 'blocked' || current.status === 'done' || current.status === 'canceled')
      ) {
        return { kind: 'pending' as const, ticket: current, run }
      }
      if (current.version !== expectedVersion) {
        throw new TaskboardVersionConflict(current.id, expectedVersion, current.version)
      }
      const updated = recordHumanRunStop(db, current, run.id, expectedVersion)
      return { kind: 'requested' as const, ticket: updated, run, control }
    })
    .immediate()
  if (outcome.kind === 'requested') outcome.control.registerHumanStop()
  return outcome
}

export function handleStop(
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
  const runId = asString(body.runId)
  if (!runId) throw new TaskboardValidationError('runId is required')
  const outcome = requestHumanRunStop(db, ticket.id, expectedVersion, runId)
  if (outcome.kind === 'conflict') {
    sendError(res, 409, outcome.message, { code: outcome.code })
    return
  }
  sendJson(res, outcome.kind === 'terminal' ? 200 : 202, {
    ok: true,
    state: outcome.kind === 'terminal' ? 'terminal' : 'stopping',
    ticket: outcome.ticket,
    run: outcome.run,
  })
}

export async function handlePatrol(
  res: ServerResponse,
  body: Record<string, unknown>,
  db: TaskboardDb,
  actor: Actor,
  ticket: Ticket,
  ctx: TaskboardHttpContext,
): Promise<void> {
  const expectedVersion = requireExpectedVersion(body)
  if (ticket.version !== expectedVersion) {
    throw new TaskboardVersionConflict(ticket.id, expectedVersion, ticket.version)
  }
  if (hasPendingTaskboardExecution(db, ticket.id)) {
    return sendError(res, 409, '上一轮执行仍在收尾，请稍后重试', { code: 'active_execution' })
  }
  let settings = getSettings(db)
  if (settings.patrolPaused) {
    throw new TaskboardValidationError('patrol is paused')
  }
  const stageRef = asNullableString(body.stageId) ?? ticket.stageId
  if (!stageRef) throw new TaskboardValidationError('ticket has no stage')
  const stage = getStage(db, stageRef)
  if (!stage) throw new TaskboardNotFound('stage', stageRef)
  if (stage.kind !== 'ai') throw new TaskboardValidationError('stage is not an ai stage')
  await assertTaskboardStagesRunnable(ctx.preflightStages, [stage])
  settings = getSettings(db)
  if (settings.patrolPaused) {
    return sendError(res, 409, '巡检已暂停，请先恢复巡检', { code: 'patrol_paused' })
  }

  const usage = getUsage(db)
  const slots = getSharedPatrolSlots()
  slots.setLimit(settings.maxConcurrentRuns)
  if (
    usage.activeRuns >= settings.maxConcurrentRuns ||
    slots.getActive() >= settings.maxConcurrentRuns
  ) {
    insertRun(db, {
      ticketId: ticket.id,
      stageId: stage.id,
      agentId: stage.agentId,
      trigger: 'manual',
      status: 'skipped',
      skipReason: 'concurrency_full',
    })
    sendError(res, 429, 'taskboard concurrency full', { code: 'concurrency_full' })
    return
  }

  if (ticket.status !== 'running') {
    assertTransition({
      from: ticket.status,
      to: 'running',
      actor,
      hasLease: true,
      autoClose: stage.autoClose,
    })
  }

  const owner = actorIdOf(actor, asString(body.owner), stage.agentId)
  const result = db
    .transaction(() => {
      const fresh = requireTicket(db, ticket.id)
      if (fresh.version !== expectedVersion) {
        throw new TaskboardVersionConflict(ticket.id, expectedVersion, fresh.version)
      }
      if (hasPendingTaskboardExecution(db, ticket.id)) return { kind: 'busy' } as const
      const freshStage = getStage(db, stage.id)
      if (!freshStage || JSON.stringify(freshStage) !== JSON.stringify(stage)) {
        return { kind: 'stage_changed' } as const
      }
      const liveSettings = getSettings(db)
      if (liveSettings.patrolPaused) return { kind: 'paused' } as const
      if (
        getUsage(db).activeRuns >= liveSettings.maxConcurrentRuns ||
        slots.getActive() >= liveSettings.maxConcurrentRuns
      ) {
        return { kind: 'full' } as const
      }
      const run = acquireLease(
        db,
        ticket.id,
        stage.id,
        owner,
        alignedLeaseTtlMs(stage.timeoutSec),
        {
          agentId: stage.agentId,
          trigger: 'manual',
        },
      )
      const agentId = run.agentId ?? stage.agentId ?? 'unknown'
      const sessionKey = buildPatrolSessionKey(agentId, ticket.id, stage.id, run.id)
      const withKey = updateRun(db, run.id, { sessionKey })
      const updated =
        ticket.status === 'running'
          ? ticket
          : updateTicket(db, ticket.id, expectedVersion, { status: 'running' })
      if (updated.status === 'running' && ticket.status !== 'running') {
        recordActivity(
          db,
          ticket.id,
          actor,
          owner,
          'status_changed',
          'status',
          ticket.status,
          'running',
        )
      }
      return { kind: 'claimed', run: withKey, ticket: updated } as const
    })
    .immediate()
  if (result.kind === 'busy') {
    return sendError(res, 409, '上一轮执行仍在收尾，请稍后重试', { code: 'active_execution' })
  }
  if (result.kind === 'stage_changed') {
    return sendError(res, 409, '阶段配置已更新，请刷新后重试', {
      code: 'stage_configuration_changed',
    })
  }
  if (result.kind === 'paused') {
    return sendError(res, 409, '巡检已暂停，请先恢复巡检', { code: 'patrol_paused' })
  }
  if (result.kind === 'full') {
    return sendError(res, 429, 'taskboard concurrency full', { code: 'concurrency_full' })
  }

  enqueuePatrolExecution({
    ticketId: result.ticket.id,
    runId: result.run.id,
    stageId: stage.id,
    agentId: result.run.agentId,
    trigger: 'manual',
    sessionKey: result.run.sessionKey ?? '',
  })
  sendJson(res, 202, { ok: true, run: result.run, ticket: result.ticket })
}
