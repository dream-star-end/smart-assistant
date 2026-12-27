/**
 * Taskboard HTTP body parsing, field validators, audit trail helpers, stage progression helpers,
 * and structured error mapping extracted from `taskboard/http.ts` (OCV5-1185 P2-1C).
 */
import { currentAgentId } from '../gatewayRuntimeSettings.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ModelCatalogUnavailableError } from '../modelCatalogClient.js'
import { sendGatewayStructuredError } from '../contracts/httpErrorEnvelope.js'
import { createActivity } from './db/activity.js'
import { createComment } from './db/comments.js'
import {
  TaskboardCrossProjectError,
  TaskboardCycleError,
  type TaskboardDb,
  TaskboardDuplicateRelationError,
  TaskboardLeaseHeld,
  TaskboardNotFound,
  TaskboardSingleParentError,
  TaskboardValidationError,
  TaskboardVersionConflict,
  getTaskboardDb,
  isTaskboardError,
} from './db/index.js'
import { getStage, listStages } from './db/pipelines.js'
import { getTicketByIdOrIdentifier, updateTicket } from './db/tickets.js'
import {
  type Actor,
  type PipelineStage,
  TICKET_STATUS_LABEL,
  type Ticket,
} from './domain.js'
import { stageLoopCountOnProgress } from './guardrails.js'
import { TaskboardTemplateChangedError } from './httpPipelines.js'
import { type TaskboardHttpContext, asString, sendError } from './httpShared.js'
import { type AllowedMove, type MoveStageRef, listAllowedMoves } from './moveIntent.js'
import { hasOpenBlockers } from './patrol.js'
import { TaskboardPreflightError } from './stagePreflight.js'
import { TaskboardTransitionDenied, assertTransition } from './stateMachine.js'

/** Aligned with commercial `containerApiProxy` body limit (413 on overflow). */
export const TASKBOARD_MAX_BODY_BYTES = 512 * 1024

export const USER_ID = 'default'
export const HUMAN_ACTOR_ID = `user:${USER_ID}`

export const AUDIT_REASON_MAX = 2000
export const AUDIT_EVIDENCE_MAX = 4000

export function actorIdOf(
  actor: Actor,
  owner?: string | null,
  stageAgentId?: string | null,
): string {
  if (actor === 'human') return HUMAN_ACTOR_ID
  if (actor === 'system') return 'system'
  const explicit = owner?.trim()
  if (explicit) {
    return explicit.startsWith('agent:') || explicit.startsWith('user:')
      ? explicit
      : `agent:${explicit}`
  }
  const bound = stageAgentId?.trim()
  if (bound) return bound.startsWith('agent:') ? bound : `agent:${bound}`
  const envId = currentAgentId()
  if (envId) return envId.startsWith('agent:') ? envId : `agent:${envId}`
  return 'agent:unidentified'
}

export class BodyTooLargeError extends Error {
  constructor() {
    super('payload too large')
    this.name = 'BodyTooLargeError'
  }
}

export class InvalidJsonError extends Error {
  constructor() {
    super('invalid JSON')
    this.name = 'InvalidJsonError'
  }
}

export class TaskboardMoveDenied extends Error {
  override readonly name = 'TaskboardMoveDenied'
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

export function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        req.resume()
        finish(() => reject(new BodyTooLargeError()))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(() => resolve(Buffer.concat(chunks).toString('utf-8'))))
    req.on('error', (err) => finish(() => reject(err)))
  })
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req, TASKBOARD_MAX_BODY_BYTES)
  if (!raw.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    throw new TaskboardValidationError('request body must be an object')
  } catch (err) {
    if (err instanceof TaskboardValidationError) throw err
    throw new InvalidJsonError()
  }
}

export function urlOf(req: IncomingMessage): URL {
  return new URL(req.url ?? '/', 'http://127.0.0.1')
}

export function parseLimit(url: URL, fallback = 50, max = 200): number {
  const raw = url.searchParams.get('limit')
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(Math.trunc(n), 1), max)
}

export function parseOffset(url: URL): number {
  const raw = url.searchParams.get('offset')
  if (raw == null || raw === '') return 0
  const n = Number(raw)
  if (!Number.isFinite(n)) return 0
  return Math.max(Math.trunc(n), 0)
}

export function requireExpectedVersion(body: Record<string, unknown>): number {
  const v = body.expectedVersion
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    throw new TaskboardValidationError('expectedVersion is required')
  }
  return v
}

export function parseCsvEnums<T extends string>(
  raw: string | null,
  allowed: readonly T[],
  field: string,
): T[] | undefined {
  if (!raw) return undefined
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as T[]
  for (const part of parts) {
    if (!allowed.includes(part)) {
      throw new TaskboardValidationError(
        `invalid ${field}: "${part}". Allowed values: ${allowed.join(', ')}`,
      )
    }
  }
  return parts.length ? parts : undefined
}

export function requireTicket(db: TaskboardDb, idOrIdent: string): Ticket {
  const ticket = getTicketByIdOrIdentifier(db, idOrIdent)
  if (!ticket) throw new TaskboardNotFound('ticket', idOrIdent)
  return ticket
}

export function currentStage(db: TaskboardDb, ticket: Ticket): PipelineStage | null {
  if (!ticket.stageId) return null
  return getStage(db, ticket.stageId)
}

export function nextStage(db: TaskboardDb, stage: PipelineStage): PipelineStage | null {
  const stages = listStages(db, stage.pipelineId)
  return stages.find((s) => s.ordinal > stage.ordinal) ?? null
}

export function previousAiStage(db: TaskboardDb, stage: PipelineStage): PipelineStage | null {
  const stages = listStages(db, stage.pipelineId)
  const earlier = stages.filter((s) => s.ordinal < stage.ordinal && s.kind === 'ai')
  return earlier.length ? earlier[earlier.length - 1] : null
}

export function toMoveStageRef(stage: PipelineStage): MoveStageRef {
  return {
    id: stage.id,
    name: stage.name,
    kind: stage.kind,
    ordinal: stage.ordinal,
    requireHumanAck: stage.requireHumanAck,
  }
}

export function decorateTicketMoves(
  db: TaskboardDb,
  ticket: Ticket,
  stages: readonly MoveStageRef[],
): Ticket & { allowedMoves: AllowedMove[] } {
  return {
    ...ticket,
    allowedMoves: listAllowedMoves({
      status: ticket.status,
      stageId: ticket.stageId,
      pipelineId: ticket.pipelineId,
      stages,
      hasOpenBlockers: hasOpenBlockers(db, ticket.id),
    }),
  }
}

export function recordActivity(
  db: TaskboardDb,
  ticketId: string,
  actor: Actor,
  actorId: string,
  action: string,
  field?: string | null,
  fromValue?: string | null,
  toValue?: string | null,
): void {
  createActivity(db, { ticketId, actor, actorId, action, field, fromValue, toValue })
}

export function applyBacklogApproval(
  db: TaskboardDb,
  ticket: Ticket,
  expectedVersion: number,
  actor: Actor,
  actorId: string,
): Ticket {
  assertTransition({
    from: ticket.status,
    to: 'ready',
    actor,
  })
  let nextStageId = ticket.stageId
  if (!nextStageId && ticket.pipelineId) {
    nextStageId = listStages(db, ticket.pipelineId)[0]?.id ?? null
  }
  const now = Date.now()
  return db.transaction(() => {
    const updated = updateTicket(db, ticket.id, expectedVersion, {
      status: 'ready',
      stageId: nextStageId,
      approvedBy: actorId,
      approvedAt: now,
    })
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
    return updated
  })()
}

export function applyHumanAckAdvance(
  db: TaskboardDb,
  ticket: Ticket,
  expectedVersion: number,
  actor: Actor,
  actorId: string,
  opts?: {
    allowAgentVerbalApprove?: boolean
    audit?: { reason?: string | null; evidence?: string | null }
  },
): Ticket {
  const stage = currentStage(db, ticket)
  const nxt = stage ? nextStage(db, stage) : null
  assertTransition({
    from: ticket.status,
    to: 'ready',
    actor,
    autoClose: stage?.autoClose,
    allowAgentVerbalApprove: opts?.allowAgentVerbalApprove,
    audit: opts?.audit,
  })
  const nextStageId = nxt?.id ?? ticket.stageId
  const stageLoopCount = stageLoopCountOnProgress(
    ticket.stageLoopCount,
    ticket.stageId,
    nextStageId,
    'ready',
  )
  const updated = updateTicket(db, ticket.id, expectedVersion, {
    status: 'ready',
    stageId: nextStageId,
    stageLoopCount,
  })
  recordActivity(
    db,
    ticket.id,
    actor,
    actorId,
    nextStageId && nextStageId !== ticket.stageId ? 'stage_advanced' : 'status_changed',
    'status',
    ticket.status,
    'ready',
  )
  return updated
}

export function auditText(v: unknown, field: string, max: number): string | null {
  const text = asString(v)?.trim()
  if (!text) return null
  if (text.length > max) throw new TaskboardValidationError(`${field} 超过 ${max} 字符`)
  return text
}

export type AuditIdentitySource =
  | 'server_human'
  | 'client_owner'
  | 'assistant_grant'
  | 'stage_agent'
  | 'process_env'
  | 'unidentified'
  | 'system'

export interface AuditIdentity {
  actorId: string
  source: AuditIdentitySource
  claimedOwner: string | null
}

export function auditIdentity(
  actor: Actor,
  body: Record<string, unknown>,
  stageAgentId?: string | null,
): AuditIdentity {
  const claimed = asString(body.owner)?.trim() || null
  if (actor === 'human') {
    return { actorId: HUMAN_ACTOR_ID, source: 'server_human', claimedOwner: claimed }
  }
  if (actor === 'system') return { actorId: 'system', source: 'system', claimedOwner: claimed }
  if (claimed && !claimed.startsWith('agent:') && claimed.includes(':')) {
    throw new TaskboardValidationError('agent 只能以 agent:<id> 署名,不能用 user:* 等其他身份')
  }
  const actorId = actorIdOf(actor, claimed, stageAgentId)
  const source: AuditIdentitySource = claimed
    ? 'client_owner'
    : stageAgentId?.trim()
      ? 'stage_agent'
      : actorId === 'agent:unidentified'
        ? 'unidentified'
        : 'process_env'
  return { actorId, source, claimedOwner: claimed }
}

export function recordAudit(
  db: TaskboardDb,
  ticket: Ticket,
  actor: Actor,
  who: AuditIdentity,
  action: 'close_audit' | 'block_audit' | 'cancel_audit' | 'verbal_approve_audit',
  to: 'done' | 'blocked' | 'canceled' | 'ready',
  reason: string | null,
  evidence: string | null,
): void {
  const actorId = who.actorId
  const payload = {
    actor,
    actorId,
    identitySource: who.source,
    from: ticket.status,
    to,
    reason,
    evidence,
  }
  createActivity(db, {
    ticketId: ticket.id,
    actor,
    actorId,
    action,
    field: 'audit',
    fromValue: ticket.status,
    toValue: JSON.stringify(payload),
  })
  const title =
    to === 'done'
      ? '关单'
      : to === 'canceled'
        ? '取消单据'
        : to === 'ready'
          ? '落实口头审批'
          : '标记受阻'
  createComment(db, {
    ticketId: ticket.id,
    authorKind: actor,
    author: actorId,
    body: [
      `**${title}（${actor}${actor === 'agent' ? `，${who.source === 'client_owner' ? '自报身份' : '身份'} ${actorId}` : ` ${actorId}`}）**：${TICKET_STATUS_LABEL[ticket.status]} → ${TICKET_STATUS_LABEL[to]}`,
      `- 理由：${reason ?? '（未填）'}`,
      `- 证据：${evidence ?? '（未填）'}`,
    ].join('\n'),
  })
}

export function mapHttpError(res: ServerResponse, err: unknown): boolean {
  if (err instanceof TaskboardTemplateChangedError) {
    sendError(res, 409, err.message, { code: 'template_configuration_changed' })
    return true
  }
  if (err instanceof TaskboardPreflightError) {
    sendError(res, err.issue.status, err.message, { code: err.issue.code })
    return true
  }
  if (err instanceof BodyTooLargeError) {
    sendError(res, 413, 'payload too large')
    return true
  }
  if (err instanceof InvalidJsonError) {
    sendError(res, 400, 'invalid JSON')
    return true
  }
  if (err instanceof TaskboardTransitionDenied) {
    sendError(res, 403, 'forbidden', { code: 'forbidden' })
    return true
  }
  if (err instanceof TaskboardMoveDenied) {
    sendGatewayStructuredError(res, err.httpStatus, {
      code: err.code,
      message: err.message,
      extra: { code: err.code, detail: err.detail },
      legacyStringError: true,
    })
    return true
  }
  if (err instanceof TaskboardVersionConflict) {
    sendError(res, 409, err.message, {
      code: 'version_conflict',
      expectedVersion: err.expectedVersion,
      actualVersion: err.actualVersion,
    })
    return true
  }
  if (err instanceof TaskboardLeaseHeld) {
    sendError(res, 423, 'lease held', { code: 'lease_held' })
    return true
  }
  if (err instanceof TaskboardNotFound) {
    sendError(res, 404, err.message, { code: 'not_found' })
    return true
  }
  if (err instanceof TaskboardValidationError) {
    sendError(res, 400, err.message, { code: 'validation' })
    return true
  }
  if (err instanceof ModelCatalogUnavailableError) {
    sendError(res, 503, err.message, { code: 'model_catalog_unavailable' })
    return true
  }
  if (err instanceof TaskboardCrossProjectError) {
    sendError(res, 422, err.message, { code: 'cross_project' })
    return true
  }
  if (err instanceof TaskboardCycleError) {
    sendError(res, 409, err.message, { code: 'cycle' })
    return true
  }
  if (err instanceof TaskboardSingleParentError) {
    sendError(res, 409, err.message, { code: 'single_parent' })
    return true
  }
  if (err instanceof TaskboardDuplicateRelationError) {
    sendError(res, 409, err.message, { code: 'duplicate_relation' })
    return true
  }
  if (isTaskboardError(err)) {
    sendError(res, 400, err.message, { code: err.code })
    return true
  }
  return false
}

export function resolveDb(ctx: TaskboardHttpContext): TaskboardDb | null {
  if (ctx.db === null) return null
  if (ctx.db) return ctx.db
  try {
    return getTaskboardDb()
  } catch {
    return null
  }
}
