import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import type {
  AssistantArtifactRef,
  AssistantConfirmationKind,
  AssistantDispatchRequest,
  AssistantDispatchResponse,
  AssistantMetricsResponse,
  AssistantNotifyPolicy,
  AssistantPreferences,
  AssistantPreferencesPatch,
  AssistantRouteDecision,
} from '@openclaude/protocol'

export const DEFAULT_CONFIRMATION_TTL_MS = 15 * 60_000

export interface Operation {
  operationId: string
  requestHash: string
  userId: string
  jobId: string
  agentId: string
  sessionKey?: string
  status: AssistantDispatchResponse['status']
  routeDecision?: AssistantRouteDecision
  request?: AssistantDispatchRequest
  createdAt: number
  updatedAt: number
}
type OperationInput = Omit<Operation, 'createdAt' | 'updatedAt'>

export interface CallbackInput {
  userId: string
  originSessionKey: string
  jobId: string
  terminalVersion: number
  notifyPolicy: AssistantNotifyPolicy
  payload: Record<string, unknown>
}
export interface CallbackItem extends CallbackInput {
  id: number
  state: 'pending' | 'delivered' | 'read'
  createdAt: number
  deliveredAt: number | null
  readAt?: number | null
}
export interface PrimarySessionRecord {
  userId: string
  sessionId: string
  agentId: string
  title: string
  createdAt: number
  updatedAt: number
}

export type ConfirmationStatus = 'pending' | 'confirmed' | 'cancelled' | 'expired'

export interface ConfirmationRecord {
  confirmationId: string
  operationId: string
  userId: string
  parentSessionKey: string
  request: AssistantDispatchRequest
  routeDecision: AssistantRouteDecision
  confirmationKind: AssistantConfirmationKind
  reason: string
  riskAlert: boolean
  injectionRisk: boolean
  status: ConfirmationStatus
  expiresAt: number
  createdAt: number
  updatedAt: number
}

export type AssistantMetricEventType =
  | 'dispatches'
  | 'confirmations_requested'
  | 'confirmations_approved'
  | 'confirmations_cancelled'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'retries'

export class OperationConflict extends Error {
  constructor() { super('ASSISTANT_OPERATION_CONFLICT') }
}

const DEFAULT_PREFERENCES: Omit<AssistantPreferences, 'updatedAt'> = {
  defaultNotifyPolicy: 'immediate',
  quietHoursEnabled: false,
  quietHoursStart: '22:00',
  quietHoursEnd: '08:00',
  timezoneOffsetMinutes: 480,
  budgetNoticeEnabled: true,
  chatAppsSyncEnabled: false,
}

const columns = `id, user_id AS userId, origin_session_key AS originSessionKey,
  job_id AS jobId, terminal_version AS terminalVersion, notify_policy AS notifyPolicy,
  state, payload_json AS payloadJson, created_at AS createdAt, delivered_at AS deliveredAt,
  read_at AS readAt`
type CallbackRow = Omit<CallbackItem, 'payload'> & { payloadJson: string }
function decode({ payloadJson, ...row }: CallbackRow): CallbackItem {
  return { ...row, payload: JSON.parse(payloadJson) }
}

type RawOperationRow = Omit<Operation, 'routeDecision' | 'request'> & {
  json: string | null
  requestJson: string | null
}
function decodeOperation({ json, requestJson, ...op }: RawOperationRow): Operation {
  return {
    ...op,
    sessionKey: op.sessionKey ?? undefined,
    routeDecision: json ? JSON.parse(json) : undefined,
    request: requestJson ? JSON.parse(requestJson) : undefined,
  }
}

const CONFIRMATION_COLUMNS = `confirmation_id AS confirmationId, operation_id AS operationId,
  user_id AS userId, parent_session_key AS parentSessionKey, request_json AS requestJson,
  route_decision_json AS routeDecisionJson, confirmation_kind AS confirmationKind,
  reason, risk_alert AS riskAlert, injection_risk AS injectionRisk, status,
  expires_at AS expiresAt, created_at AS createdAt, updated_at AS updatedAt`

interface RawConfirmationRow {
  confirmationId: string
  operationId: string
  userId: string
  parentSessionKey: string
  requestJson: string
  routeDecisionJson: string
  confirmationKind?: string | null
  reason: string
  riskAlert: number
  injectionRisk: number
  status: ConfirmationStatus
  expiresAt: number
  createdAt: number
  updatedAt: number
}

function decodeConfirmation(row: RawConfirmationRow): ConfirmationRecord {
  return {
    confirmationId: row.confirmationId,
    operationId: row.operationId,
    userId: row.userId,
    parentSessionKey: row.parentSessionKey,
    request: JSON.parse(row.requestJson) as AssistantDispatchRequest,
    routeDecision: JSON.parse(row.routeDecisionJson) as AssistantRouteDecision,
    confirmationKind: row.confirmationKind === 'budget' ? 'budget' : 'risk',
    reason: row.reason,
    riskAlert: row.riskAlert === 1,
    injectionRisk: row.injectionRisk === 1,
    status: row.status,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

interface RawPreferencesRow {
  defaultNotifyPolicy: AssistantNotifyPolicy
  quietHoursEnabled: number
  quietHoursStart: string
  quietHoursEnd: string
  timezoneOffsetMinutes: number
  budgetNoticeEnabled: number
  chatAppsSyncEnabled: number
  updatedAt: number
}

export class AssistantCallbackInbox {
  private readonly db: Database.Database

  constructor(path: string) {
    this.db = new Database(path, { timeout: 500 })
    this.db.pragma('journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_operations (
        operation_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, user_id TEXT NOT NULL,
        job_id TEXT NOT NULL, agent_id TEXT NOT NULL, session_key TEXT, status TEXT NOT NULL,
        route_decision_json TEXT, request_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS assistant_job ON assistant_operations(job_id);
      CREATE TABLE IF NOT EXISTS assistant_callback_inbox (
        id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, origin_session_key TEXT NOT NULL,
        job_id TEXT NOT NULL, terminal_version INTEGER NOT NULL,
        notify_policy TEXT NOT NULL CHECK(notify_policy IN ('immediate','quiet_pill','digest')),
        state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','delivered','read')),
        payload_json TEXT NOT NULL, created_at INTEGER NOT NULL, delivered_at INTEGER, read_at INTEGER,
        UNIQUE(user_id, origin_session_key, job_id, terminal_version)
      );
      CREATE INDEX IF NOT EXISTS assistant_pending ON assistant_callback_inbox(user_id, state, id);
      CREATE TABLE IF NOT EXISTS assistant_orchestrators (
        session_key TEXT PRIMARY KEY, user_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_primary_sessions (
        user_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, agent_id TEXT NOT NULL,
        title TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_confirmations (
        confirmation_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        parent_session_key TEXT NOT NULL,
        request_json TEXT NOT NULL,
        route_decision_json TEXT NOT NULL,
        confirmation_kind TEXT NOT NULL DEFAULT 'risk',
        reason TEXT NOT NULL,
        risk_alert INTEGER NOT NULL,
        injection_risk INTEGER NOT NULL,
        status TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS assistant_confirmations_user_status
        ON assistant_confirmations(user_id, status, expires_at);
      CREATE TABLE IF NOT EXISTS assistant_preferences (
        user_id TEXT PRIMARY KEY,
        default_notify_policy TEXT NOT NULL DEFAULT 'immediate'
          CHECK(default_notify_policy IN ('immediate','quiet_pill','digest')),
        quiet_hours_enabled INTEGER NOT NULL DEFAULT 0,
        quiet_hours_start TEXT NOT NULL DEFAULT '22:00',
        quiet_hours_end TEXT NOT NULL DEFAULT '08:00',
        timezone_offset_minutes INTEGER NOT NULL DEFAULT 480,
        budget_notice_enabled INTEGER NOT NULL DEFAULT 1,
        chat_apps_sync_enabled INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        job_id TEXT,
        duration_ms INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS assistant_metrics_user_time
        ON assistant_metrics(user_id, created_at);
    `)
    const inboxCols = this.db.prepare<[], { name: string }>('PRAGMA table_info(assistant_callback_inbox)').all()
    if (!inboxCols.some(c => c.name === 'read_at')) {
      this.db.exec('ALTER TABLE assistant_callback_inbox ADD COLUMN read_at INTEGER')
    }
    const opCols = this.db.prepare<[], { name: string }>('PRAGMA table_info(assistant_operations)').all()
    if (!opCols.some(c => c.name === 'request_json')) {
      this.db.exec('ALTER TABLE assistant_operations ADD COLUMN request_json TEXT')
    }
    const confirmCols = this.db.prepare<[], { name: string }>('PRAGMA table_info(assistant_confirmations)').all()
    if (!confirmCols.some(c => c.name === 'confirmation_kind')) {
      this.db.exec("ALTER TABLE assistant_confirmations ADD COLUMN confirmation_kind TEXT NOT NULL DEFAULT 'risk'")
    }
    const prefCols = this.db.prepare<[], { name: string }>('PRAGMA table_info(assistant_preferences)').all()
    if (!prefCols.some(c => c.name === 'chat_apps_sync_enabled')) {
      this.db.exec('ALTER TABLE assistant_preferences ADD COLUMN chat_apps_sync_enabled INTEGER NOT NULL DEFAULT 0')
    }
  }

  close() { this.db.close() }

  getPrimarySession(userId: string): PrimarySessionRecord | undefined {
    return this.db.prepare<[string], PrimarySessionRecord>(
      `SELECT user_id AS userId, session_id AS sessionId, agent_id AS agentId, title,
       created_at AS createdAt, updated_at AS updatedAt
       FROM assistant_primary_sessions WHERE user_id=?`,
    ).get(userId)
  }

  setPrimarySession(input: {
    userId: string
    sessionId: string
    agentId: string
    title: string
  }): PrimarySessionRecord {
    const now = Date.now()
    this.db.prepare(
      `INSERT INTO assistant_primary_sessions (user_id, session_id, agent_id, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         session_id=excluded.session_id,
         agent_id=excluded.agent_id,
         title=excluded.title,
         updated_at=excluded.updated_at`,
    ).run(input.userId, input.sessionId, input.agentId, input.title, now, now)
    return this.getPrimarySession(input.userId)!
  }

  listPrimarySessions(): PrimarySessionRecord[] {
    return this.db.prepare<[], PrimarySessionRecord>(
      `SELECT user_id AS userId, session_id AS sessionId, agent_id AS agentId, title,
       created_at AS createdAt, updated_at AS updatedAt
       FROM assistant_primary_sessions`,
    ).all()
  }

  setMode(userId: string, sessionKey: string, enabled: boolean) {
    if (enabled) {
      this.db.prepare('INSERT INTO assistant_orchestrators VALUES (?,?) ON CONFLICT(session_key) DO NOTHING')
        .run(sessionKey, userId)
    } else {
      this.db.prepare('DELETE FROM assistant_orchestrators WHERE session_key=? AND user_id=?')
        .run(sessionKey, userId)
    }
  }

  modes() {
    return this.db.prepare<[], { sessionKey: string; userId: string }>(
      'SELECT session_key AS sessionKey, user_id AS userId FROM assistant_orchestrators').all()
  }

  private find(column: 'operation_id' | 'job_id', key: string): Operation | undefined {
    const row = this.db.prepare<[string], RawOperationRow>(
      `SELECT operation_id AS operationId, request_hash AS requestHash, user_id AS userId,
       job_id AS jobId, agent_id AS agentId, session_key AS sessionKey, status,
       route_decision_json AS json, request_json AS requestJson,
       created_at AS createdAt, updated_at AS updatedAt
       FROM assistant_operations WHERE ${column}=?`,
    ).get(key)
    return row ? decodeOperation(row) : undefined
  }

  getOperation(operationId: string) { return this.find('operation_id', operationId) }
  byJob(jobId: string) { return jobId ? this.find('job_id', jobId) : undefined }

  upsertOperation(input: OperationInput) {
    const now = Date.now()
    const requestJson = input.request ? JSON.stringify(input.request) : null
    const result = this.db.prepare(`INSERT INTO assistant_operations
      (operation_id,request_hash,user_id,job_id,agent_id,session_key,status,route_decision_json,request_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(operation_id) DO NOTHING`)
      .run(
        input.operationId,
        input.requestHash,
        input.userId,
        input.jobId,
        input.agentId,
        input.sessionKey ?? null,
        input.status,
        JSON.stringify(input.routeDecision ?? null),
        requestJson,
        now,
        now,
      )
    const operation = this.getOperation(input.operationId)!
    if (operation.userId !== input.userId || operation.requestHash !== input.requestHash) throw new OperationConflict()
    return { reused: !result.changes, operation }
  }

  // Only the owner of the initial empty reservation can bind the async receipt.
  bindOperation(input: OperationInput) {
    const requestJson = input.request ? JSON.stringify(input.request) : null
    const result = this.db.prepare(`UPDATE assistant_operations SET job_id=?, agent_id=?, session_key=?,
      status=?, route_decision_json=?, request_json=COALESCE(?, request_json), updated_at=?
      WHERE operation_id=? AND user_id=? AND request_hash=? AND job_id=''`)
      .run(
        input.jobId,
        input.agentId,
        input.sessionKey ?? null,
        input.status,
        JSON.stringify(input.routeDecision ?? null),
        requestJson,
        Date.now(),
        input.operationId,
        input.userId,
        input.requestHash,
      )
    if (!result.changes) throw new OperationConflict()
    return this.getOperation(input.operationId)!
  }

  releaseRejected(input: Pick<Operation, 'operationId' | 'userId' | 'requestHash'>) {
    this.db.prepare(`DELETE FROM assistant_operations WHERE operation_id=? AND user_id=? AND request_hash=? AND job_id=''`)
      .run(input.operationId, input.userId, input.requestHash)
  }

  updateOperationStatus(jobId: string, status: AssistantDispatchResponse['status']) {
    if (!jobId) return 0
    return this.db.prepare(
      'UPDATE assistant_operations SET status=?, updated_at=? WHERE job_id=?',
    ).run(status, Date.now(), jobId).changes
  }

  listActiveOperations(userId?: string): Operation[] {
    const rows = userId
      ? this.db.prepare<[string], RawOperationRow>(
          `SELECT operation_id AS operationId, request_hash AS requestHash, user_id AS userId,
           job_id AS jobId, agent_id AS agentId, session_key AS sessionKey, status,
           route_decision_json AS json, request_json AS requestJson,
           created_at AS createdAt, updated_at AS updatedAt
           FROM assistant_operations WHERE user_id=? AND job_id!='' AND status IN ('queued','running')`,
        ).all(userId)
      : this.db.prepare<[], RawOperationRow>(
          `SELECT operation_id AS operationId, request_hash AS requestHash, user_id AS userId,
           job_id AS jobId, agent_id AS agentId, session_key AS sessionKey, status,
           route_decision_json AS json, request_json AS requestJson,
           created_at AS createdAt, updated_at AS updatedAt
           FROM assistant_operations WHERE job_id!='' AND status IN ('queued','running')`,
        ).all()
    return rows.map(decodeOperation)
  }

  createConfirmation(input: {
    confirmationId?: string
    operationId: string
    userId: string
    parentSessionKey: string
    request: AssistantDispatchRequest
    routeDecision: AssistantRouteDecision
    confirmationKind?: AssistantConfirmationKind
    reason: string
    ttlMs?: number
    now?: number
  }): ConfirmationRecord {
    const now = input.now ?? Date.now()
    const existing = this.db.prepare<[string, string, number], RawConfirmationRow>(
      `SELECT ${CONFIRMATION_COLUMNS} FROM assistant_confirmations
       WHERE user_id=? AND operation_id=? AND status='pending' AND expires_at > ?
       ORDER BY created_at DESC LIMIT 1`,
    ).get(input.userId, input.operationId, now)
    if (existing) return decodeConfirmation(existing)

    const confirmationId = input.confirmationId ?? `cfm-${randomUUID()}`
    const confirmationKind: AssistantConfirmationKind = input.confirmationKind === 'budget' ? 'budget' : 'risk'
    const expiresAt = now + (input.ttlMs ?? DEFAULT_CONFIRMATION_TTL_MS)
    this.db.prepare(
      `INSERT INTO assistant_confirmations (
        confirmation_id, operation_id, user_id, parent_session_key,
        request_json, route_decision_json, confirmation_kind, reason, risk_alert, injection_risk,
        status, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    ).run(
      confirmationId,
      input.operationId,
      input.userId,
      input.parentSessionKey,
      JSON.stringify(input.request),
      JSON.stringify(input.routeDecision),
      confirmationKind,
      input.reason,
      input.routeDecision.riskAlert ? 1 : 0,
      input.routeDecision.injectionRisk ? 1 : 0,
      expiresAt,
      now,
      now,
    )
    return this.getConfirmation(confirmationId)!
  }

  getConfirmation(confirmationId: string): ConfirmationRecord | undefined {
    if (!confirmationId) return undefined
    const row = this.db.prepare<[string], RawConfirmationRow>(
      `SELECT ${CONFIRMATION_COLUMNS} FROM assistant_confirmations WHERE confirmation_id=?`,
    ).get(confirmationId)
    return row ? decodeConfirmation(row) : undefined
  }

  listPendingConfirmations(userId: string, now = Date.now()): ConfirmationRecord[] {
    const rows = this.db.prepare<[string, number], RawConfirmationRow>(
      `SELECT ${CONFIRMATION_COLUMNS} FROM assistant_confirmations
       WHERE user_id=? AND status='pending' AND expires_at > ?
       ORDER BY created_at DESC`,
    ).all(userId, now)
    return rows.map(decodeConfirmation)
  }

  claimConfirmationForApprove(
    confirmationId: string,
    userId: string,
    now = Date.now(),
  ):
    | { ok: true; confirmation: ConfirmationRecord }
    | { ok: false; status: 404 | 409 | 410; code: 'CONFIRMATION_NOT_FOUND' | 'CONFIRMATION_EXPIRED' | 'CONFIRMATION_ALREADY_RESOLVED' } {
    return this.db.transaction(() => {
      const result = this.db.prepare(
        `UPDATE assistant_confirmations SET status='confirmed', updated_at=?
         WHERE confirmation_id=? AND user_id=? AND status='pending' AND expires_at > ?`,
      ).run(now, confirmationId, userId, now)
      if (result.changes === 1) {
        return { ok: true as const, confirmation: this.getConfirmation(confirmationId)! }
      }
      const row = this.getConfirmation(confirmationId)
      if (!row || row.userId !== userId) {
        return { ok: false as const, status: 404 as const, code: 'CONFIRMATION_NOT_FOUND' as const }
      }
      if (row.status === 'pending' && row.expiresAt <= now) {
        this.db.prepare(
          `UPDATE assistant_confirmations SET status='expired', updated_at=?
           WHERE confirmation_id=? AND status='pending'`,
        ).run(now, confirmationId)
        return { ok: false as const, status: 410 as const, code: 'CONFIRMATION_EXPIRED' as const }
      }
      return { ok: false as const, status: 409 as const, code: 'CONFIRMATION_ALREADY_RESOLVED' as const }
    }).immediate()
  }

  revertConfirmationToPending(confirmationId: string, userId: string): void {
    this.db.prepare(
      `UPDATE assistant_confirmations SET status='pending', updated_at=?
       WHERE confirmation_id=? AND user_id=? AND status='confirmed'`,
    ).run(Date.now(), confirmationId, userId)
  }

  cancelConfirmation(
    confirmationId: string,
    userId: string,
    now = Date.now(),
  ):
    | { ok: true; confirmation: ConfirmationRecord }
    | { ok: false; status: 404 | 409; code: 'CONFIRMATION_NOT_FOUND' | 'CONFIRMATION_ALREADY_RESOLVED' } {
    return this.db.transaction(() => {
      const result = this.db.prepare(
        `UPDATE assistant_confirmations SET status='cancelled', updated_at=?
         WHERE confirmation_id=? AND user_id=? AND status='pending'`,
      ).run(now, confirmationId, userId)
      if (result.changes === 1) {
        return { ok: true as const, confirmation: this.getConfirmation(confirmationId)! }
      }
      const row = this.getConfirmation(confirmationId)
      if (!row || row.userId !== userId) {
        return { ok: false as const, status: 404 as const, code: 'CONFIRMATION_NOT_FOUND' as const }
      }
      return { ok: false as const, status: 409 as const, code: 'CONFIRMATION_ALREADY_RESOLVED' as const }
    }).immediate()
  }

  markConfirmationConfirmedByOperation(userId: string, operationId: string): number {
    return this.db.prepare(
      `UPDATE assistant_confirmations SET status='confirmed', updated_at=?
       WHERE user_id=? AND operation_id=? AND status='pending'`,
    ).run(Date.now(), userId, operationId).changes
  }

  getPreferences(userId: string): AssistantPreferences {
    const row = this.db.prepare<[string], RawPreferencesRow>(
      `SELECT default_notify_policy AS defaultNotifyPolicy,
       quiet_hours_enabled AS quietHoursEnabled,
       quiet_hours_start AS quietHoursStart,
       quiet_hours_end AS quietHoursEnd,
       timezone_offset_minutes AS timezoneOffsetMinutes,
       budget_notice_enabled AS budgetNoticeEnabled,
       chat_apps_sync_enabled AS chatAppsSyncEnabled,
       updated_at AS updatedAt
       FROM assistant_preferences WHERE user_id=?`,
    ).get(userId)
    if (!row) {
      return { ...DEFAULT_PREFERENCES, updatedAt: 0 }
    }
    return {
      defaultNotifyPolicy: row.defaultNotifyPolicy,
      quietHoursEnabled: row.quietHoursEnabled === 1,
      quietHoursStart: row.quietHoursStart,
      quietHoursEnd: row.quietHoursEnd,
      timezoneOffsetMinutes: row.timezoneOffsetMinutes,
      budgetNoticeEnabled: row.budgetNoticeEnabled === 1,
      chatAppsSyncEnabled: row.chatAppsSyncEnabled === 1,
      updatedAt: row.updatedAt,
    }
  }

  updatePreferences(
    userId: string,
    patch: AssistantPreferencesPatch,
    now = Date.now(),
  ): AssistantPreferences {
    const current = this.getPreferences(userId)
    const next: AssistantPreferences = {
      defaultNotifyPolicy: patch.defaultNotifyPolicy ?? current.defaultNotifyPolicy,
      quietHoursEnabled: patch.quietHoursEnabled ?? current.quietHoursEnabled,
      quietHoursStart: patch.quietHoursStart ?? current.quietHoursStart,
      quietHoursEnd: patch.quietHoursEnd ?? current.quietHoursEnd,
      timezoneOffsetMinutes: patch.timezoneOffsetMinutes ?? current.timezoneOffsetMinutes,
      budgetNoticeEnabled: patch.budgetNoticeEnabled ?? current.budgetNoticeEnabled,
      chatAppsSyncEnabled: patch.chatAppsSyncEnabled ?? current.chatAppsSyncEnabled,
      updatedAt: now,
    }
    this.db.prepare(
      `INSERT INTO assistant_preferences (
        user_id, default_notify_policy, quiet_hours_enabled, quiet_hours_start,
        quiet_hours_end, timezone_offset_minutes, budget_notice_enabled,
        chat_apps_sync_enabled, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        default_notify_policy=excluded.default_notify_policy,
        quiet_hours_enabled=excluded.quiet_hours_enabled,
        quiet_hours_start=excluded.quiet_hours_start,
        quiet_hours_end=excluded.quiet_hours_end,
        timezone_offset_minutes=excluded.timezone_offset_minutes,
        budget_notice_enabled=excluded.budget_notice_enabled,
        chat_apps_sync_enabled=excluded.chat_apps_sync_enabled,
        updated_at=excluded.updated_at`,
    ).run(
      userId,
      next.defaultNotifyPolicy,
      next.quietHoursEnabled ? 1 : 0,
      next.quietHoursStart,
      next.quietHoursEnd,
      next.timezoneOffsetMinutes,
      next.budgetNoticeEnabled ? 1 : 0,
      next.chatAppsSyncEnabled ? 1 : 0,
      next.updatedAt,
    )
    return next
  }

  recordMetric(input: {
    userId: string
    event: AssistantMetricEventType
    jobId?: string
    durationMs?: number
    createdAt?: number
  }): void {
    const duration =
      typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs >= 0
        ? Math.round(input.durationMs)
        : null
    this.db.prepare(
      `INSERT INTO assistant_metrics (user_id, event_type, job_id, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(input.userId, input.event, input.jobId ?? null, duration, input.createdAt ?? Date.now())
  }

  getMetrics(userId: string, windowHours = 24, now = Date.now()): AssistantMetricsResponse {
    const clampedHours = Math.max(1, Math.min(168, Math.floor(windowHours)))
    const since = now - clampedHours * 3_600_000
    const rows = this.db.prepare<[string, number], { eventType: string; cnt: number }>(
      `SELECT event_type AS eventType, COUNT(*) AS cnt
       FROM assistant_metrics
       WHERE user_id=? AND created_at >= ?
       GROUP BY event_type`,
    ).all(userId, since)
    const countMap = new Map(rows.map(r => [r.eventType, r.cnt]))
    const avgRow = this.db.prepare<[string, number], { avgMs: number | null }>(
      `SELECT AVG(duration_ms) AS avgMs
       FROM assistant_metrics
       WHERE user_id=? AND created_at >= ? AND duration_ms IS NOT NULL
         AND event_type IN ('completed','failed','cancelled')`,
    ).get(userId, since)
    return {
      ok: true,
      windowHours: clampedHours,
      counts: {
        dispatches: countMap.get('dispatches') ?? 0,
        confirmationsRequested: countMap.get('confirmations_requested') ?? 0,
        confirmationsApproved: countMap.get('confirmations_approved') ?? 0,
        confirmationsCancelled: countMap.get('confirmations_cancelled') ?? 0,
        completed: countMap.get('completed') ?? 0,
        failed: countMap.get('failed') ?? 0,
        cancelled: countMap.get('cancelled') ?? 0,
        retries: countMap.get('retries') ?? 0,
      },
      avgDurationMs: typeof avgRow?.avgMs === 'number' ? Math.round(avgRow.avgMs) : null,
      updatedAt: now,
    }
  }

  hasCallbackForJob(userId: string, jobId: string): boolean {
    if (!jobId) return false
    const row = this.db.prepare<[string, string], { n: number }>(
      'SELECT 1 AS n FROM assistant_callback_inbox WHERE user_id=? AND job_id=? LIMIT 1',
    ).get(userId, jobId)
    return Boolean(row)
  }

  enqueueCallback(input: CallbackInput) {
    const keys = [input.userId, input.originSessionKey, input.jobId, input.terminalVersion] as const
    const result = this.db.prepare(`INSERT INTO assistant_callback_inbox
      (user_id,origin_session_key,job_id,terminal_version,notify_policy,payload_json,created_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,origin_session_key,job_id,terminal_version) DO NOTHING`)
      .run(...keys, input.notifyPolicy, JSON.stringify(input.payload), Date.now())
    const row = this.db.prepare<unknown[], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? AND origin_session_key=? AND job_id=? AND terminal_version=?`).get(...keys)!
    let item = decode(row)
    if (!result.changes && item.state === 'pending' && item.payload._reconciled === true && input.payload._reconciled !== true) {
      this.db.prepare(`UPDATE assistant_callback_inbox SET payload_json=?, notify_policy=?
        WHERE id=? AND state='pending'`).run(JSON.stringify(input.payload), input.notifyPolicy, item.id)
      const updated = this.db.prepare<[number], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox WHERE id=?`).get(item.id)!
      item = decode(updated)
    }
    return { reused: !result.changes, item }
  }

  patchCallbackArtifacts(id: number, artifacts: readonly AssistantArtifactRef[]): boolean {
    if (!artifacts.length) return false
    const row = this.db.prepare<[number], { payloadJson: string }>(
      'SELECT payload_json AS payloadJson FROM assistant_callback_inbox WHERE id=?',
    ).get(id)
    if (!row) return false
    const parsed = JSON.parse(row.payloadJson) as Record<string, unknown>
    parsed.artifacts = artifacts
    return this.db.prepare(
      'UPDATE assistant_callback_inbox SET payload_json=? WHERE id=?',
    ).run(JSON.stringify(parsed), id).changes === 1
  }

  peekPending(userId: string, originSessionKey?: string, limit = 50, pushOnly = false) {
    return this.db.prepare<unknown[], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? AND state='pending' AND (? IS NULL OR origin_session_key=?) AND (?=0 OR notify_policy!='quiet_pill') ORDER BY id LIMIT ?`)
      .all(userId, originSessionKey ?? null, originSessionKey ?? null, Number(pushOnly), limit).map(decode)
  }

  peekPendingByPolicy(userId: string, originSessionKey: string, policy: AssistantNotifyPolicy, limit = 50) {
    return this.db.prepare<[string, string, AssistantNotifyPolicy, number], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? AND origin_session_key=? AND state='pending' AND notify_policy=? ORDER BY id LIMIT ?`)
      .all(userId, originSessionKey, policy, limit).map(decode)
  }

  pendingOrigins() {
    return this.db.prepare<[], { userId: string; originSessionKey: string }>(`SELECT DISTINCT
      user_id AS userId, origin_session_key AS originSessionKey FROM assistant_callback_inbox
      WHERE state='pending' AND notify_policy!='quiet_pill'`).all()
  }

  pendingOriginsByPolicy() {
    return this.db.prepare<[], { userId: string; originSessionKey: string; notifyPolicy: AssistantNotifyPolicy }>(`SELECT DISTINCT
      user_id AS userId, origin_session_key AS originSessionKey, notify_policy AS notifyPolicy
      FROM assistant_callback_inbox WHERE state='pending' AND notify_policy!='quiet_pill'`).all()
  }

  // Atomic drain for a local consumer. Remote injection uses peek + explicit ack after admission.
  drainCoalescedBatch(userId: string, originSessionKey: string, limit = 10) {
    return this.db.transaction(() => {
      const batch = this.peekPending(userId, originSessionKey, limit)
      this.markDelivered(batch.map(item => item.id))
      return batch
    }).immediate()
  }

  markDelivered(ids: number | readonly number[]) {
    const list = typeof ids === 'number' ? [ids] : ids
    if (!list.length) return 0
    return this.db.prepare(`UPDATE assistant_callback_inbox SET state='delivered', delivered_at=?
      WHERE state='pending' AND id IN (${list.map(() => '?').join(',')})`).run(Date.now(), ...list).changes
  }

  markRead(userId: string, jobId: string) {
    const now = Date.now()
    return this.db.prepare(`UPDATE assistant_callback_inbox
      SET read_at=COALESCE(read_at, ?),
          state=CASE WHEN notify_policy='quiet_pill' OR state='delivered' THEN 'read' ELSE state END
      WHERE user_id=? AND job_id=? AND read_at IS NULL AND state!='read'`).run(now, userId, jobId).changes
  }

  markAllRead(userId: string) {
    const now = Date.now()
    return this.db.prepare(`UPDATE assistant_callback_inbox
      SET read_at=COALESCE(read_at, ?),
          state=CASE WHEN notify_policy='quiet_pill' OR state='delivered' THEN 'read' ELSE state END
      WHERE user_id=? AND read_at IS NULL AND state!='read'`).run(now, userId).changes
  }

  countUnread(userId: string) {
    return this.db.prepare<[string], { n: number }>(
      "SELECT count(*) AS n FROM assistant_callback_inbox WHERE user_id=? AND read_at IS NULL AND state!='read'").get(userId)!.n
  }

  listUnreadCompleted(userId: string, limit = 50) {
    return this.db.prepare<[string, number], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? AND read_at IS NULL AND state IN ('pending','delivered') ORDER BY id DESC LIMIT ?`).all(userId, limit).map(decode)
  }

  listRecentItems(userId: string, limit = 50) {
    return this.db.prepare<[string, number], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? ORDER BY id DESC LIMIT ?`).all(userId, limit).map(decode)
  }
}
