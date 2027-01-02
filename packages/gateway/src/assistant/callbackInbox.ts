import { OperationConflict } from '../contracts/assistantErrors.js'
import { AutonomyStore } from './autonomy.js'
import { randomUUID } from 'node:crypto'
import type {
  AssistantArtifactRef,
  AssistantConfirmationKind,
  AssistantDispatchRequest,
  AssistantDispatchResponse,
  AssistantLearningSummary,
  AssistantMetricsResponse,
  AssistantNotifyPolicy,
  AssistantPreferences,
  AssistantPreferencesPatch,
  AssistantRouteDecision,
  AssistantRoutingMetrics,
} from '@openclaude/protocol'
import Database from 'better-sqlite3'
import { AssistantContextStore } from './contextStore.js'
import { AssistantClusterStore } from './clusterStore.js'
import { ReceiptLedger } from './receiptLedger.js'
import { OfficeControl } from './officeControl.js'
import { OfficeRecords } from './officeRecords.js'
import {
  type AssistantMetricEventType,
  getAssistantLearningSummary,
  getAssistantMetrics,
  getAssistantPreferences,
  recordAssistantMetric,
  resetAssistantLearningSignals,
  updateAssistantPreferences,
} from './preferencesStore.js'
import {
  type AssistantRoutingMetricInput,
  ensureAssistantRoutingMetricsSchema,
  getAssistantRoutingMetrics,
  recordAssistantRoutingMetric,
} from './routingMetrics.js'

export type { AssistantMetricEventType, AssistantRoutingMetricInput }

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
  createdAt?: number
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

export { OperationConflict }

const columns = `id, user_id AS userId, origin_session_key AS originSessionKey,
  job_id AS jobId, terminal_version AS terminalVersion, notify_policy AS notifyPolicy,
  state, payload_json AS payloadJson, created_at AS createdAt, delivered_at AS deliveredAt,
  read_at AS readAt`
// Only replaceable office snapshots participate. Match the partial index
// exactly to avoid reparsing long reports on every feed refresh. Admission,
// delivery and the receipt ledger never consult this presentation filter.
const officeTopic = `CASE
  WHEN NOT ((notify_policy='quiet_pill' AND (job_id GLOB 'review-*' OR job_id GLOB 'report-*'
    OR job_id GLOB 'follow-*' OR job_id GLOB 'watch-*'))
    OR (notify_policy='immediate' AND state IN ('delivered','read') AND job_id GLOB 'quota-anomaly-*')) THEN NULL
  WHEN NOT json_valid(payload_json) THEN NULL
  WHEN json_extract(payload_json,'$.office') IS NOT 1
    OR json_extract(payload_json,'$.error') IS NOT NULL
    OR json_extract(payload_json,'$.riskAlert') OR json_extract(payload_json,'$.deliveryFailed') THEN NULL
  WHEN job_id GLOB 'review-*' THEN 'review'
  WHEN job_id GLOB 'quota-anomaly-hourly_spike-*' THEN 'quota-hour'
  WHEN job_id GLOB 'quota-anomaly-daily_spike-*' THEN 'quota-day'
  WHEN job_id GLOB 'quota-anomaly-*' THEN 'quota-legacy'
  ELSE json_extract(payload_json,'$.officeTopic') END`
// Rank before pagination AND read filtering so reading today's summary
// cannot resurrect yesterday's. Isolate every account and parent session.
const currentFeed = `user_id=@uid AND id NOT IN (
  SELECT id FROM (
    SELECT id, row_number() OVER (
      PARTITION BY origin_session_key, ${officeTopic} ORDER BY created_at DESC, id DESC
    ) AS position FROM assistant_callback_inbox
    WHERE user_id=@uid AND ${officeTopic} IS NOT NULL
  ) WHERE position > 1
)`
const unreadFeed = `${currentFeed} AND read_at IS NULL AND state!='read'
  AND (@parent IS NULL OR origin_session_key=@parent)`

// A personal cluster's direct receipts are a view of outstanding reviews, not a
// second task list. Resolve the current jobs once per query, before LIMIT and
// independently of read state. No changes to raw history, delivery or audit.
const reviewJob = "json_extract(record,'$.reviewJobId')"
const reviewNode = "json_extract(record,'$.reviewNodeId')"
const activeReview = `${reviewJob} IS NOT NULL AND json_type(record,'$.review')='object'
  AND json_extract(record,'$.state')!='closed'`
const experienceReceipts = `AND (job_id NOT GLOB 'cluster-notify-*-direct_*' OR job_id IN (
  SELECT ${reviewJob} FROM assistant_cluster_outcomes o
  JOIN assistant_cluster_nodes n ON n.user_id=o.user_id AND n.id=${reviewNode}
  WHERE o.user_id=@uid AND ${activeReview} AND COALESCE(n.pause_source,'')!='archive'
))`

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

export class AssistantCallbackInbox {
  readonly autonomy: AutonomyStore
  readonly cluster: AssistantClusterStore
  private readonly db: Database.Database
  readonly context: AssistantContextStore
  readonly control: OfficeControl
  readonly receipts: ReceiptLedger
  readonly officeRecords: OfficeRecords

  constructor(path: string) {
    this.db = new Database(path, { timeout: 500 })
    this.db.pragma('journal_mode = WAL')
    this.officeRecords = new OfficeRecords(this.db)
    this.receipts = new ReceiptLedger(this.db)
    this.control = new OfficeControl(this.db)
    this.autonomy = new AutonomyStore(this.db)
    this.cluster = new AssistantClusterStore(this.db)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_office_watch (
        user_id TEXT PRIMARY KEY, watching INTEGER NOT NULL, checked_at INTEGER, signals TEXT NOT NULL DEFAULT '[]'
      );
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
      CREATE INDEX IF NOT EXISTS assistant_cluster_receipts ON assistant_callback_inbox(user_id, id DESC)
        WHERE job_id GLOB 'cluster-notify-*';
      CREATE INDEX IF NOT EXISTS assistant_cluster_review_receipts
        ON assistant_cluster_outcomes(user_id,${reviewJob},${reviewNode}) WHERE ${activeReview};
      CREATE INDEX IF NOT EXISTS assistant_pending ON assistant_callback_inbox(user_id, state, id);
      CREATE INDEX IF NOT EXISTS assistant_office_topic_v1
        ON assistant_callback_inbox(user_id,origin_session_key,${officeTopic},created_at DESC,id DESC)
        WHERE ${officeTopic} IS NOT NULL;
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
      CREATE INDEX IF NOT EXISTS assistant_confirmations_user_status ON assistant_confirmations(user_id, status, expires_at);
      CREATE TABLE IF NOT EXISTS assistant_coordination_policy (
        user_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), updated_at INTEGER NOT NULL
      );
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
        adaptive_routing_enabled INTEGER NOT NULL DEFAULT 1,
        desktop_notifications_enabled INTEGER NOT NULL DEFAULT 0,
        learning_reset_at INTEGER,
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
      CREATE INDEX IF NOT EXISTS assistant_metrics_user_time ON assistant_metrics(user_id, created_at);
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
    if (!prefCols.some(c => c.name === 'adaptive_routing_enabled')) {
      this.db.exec('ALTER TABLE assistant_preferences ADD COLUMN adaptive_routing_enabled INTEGER NOT NULL DEFAULT 1')
    }
    if (!prefCols.some(c => c.name === 'desktop_notifications_enabled')) {
      this.db.exec('ALTER TABLE assistant_preferences ADD COLUMN desktop_notifications_enabled INTEGER NOT NULL DEFAULT 0')
    }
    if (!prefCols.some(c => c.name === 'learning_reset_at')) {
      this.db.exec('ALTER TABLE assistant_preferences ADD COLUMN learning_reset_at INTEGER')
    }
    ensureAssistantRoutingMetricsSchema(this.db)
    this.context = new AssistantContextStore(this.db)
  }

  close() { this.db.close() }

  officeState(userId: string) {
    const row = this.db.prepare<[string], { watching: number; checkedAt: number | null; signals: string }>(
      'SELECT watching, checked_at checkedAt, signals FROM assistant_office_watch WHERE user_id=?',
    ).get(userId)
    return { watching: row?.watching !== 0, checkedAt: row?.checkedAt ?? null,
      signals: JSON.parse(row?.signals ?? '[]') as string[] }
  }

  setOfficeWatch(userId: string, enabled: boolean) {
    this.db.prepare(`INSERT INTO assistant_office_watch(user_id,watching) VALUES(?,?)
      ON CONFLICT(user_id) DO UPDATE SET watching=excluded.watching, checked_at=NULL, signals='[]'`)
      .run(userId, Number(enabled))
  }

  recordOfficeCheck(userId: string, now: number, signals: string[]) {
    this.db.prepare(`INSERT INTO assistant_office_watch(user_id,watching,checked_at,signals) VALUES(?,1,?,?)
      ON CONFLICT(user_id) DO UPDATE SET checked_at=excluded.checked_at, signals=excluded.signals WHERE watching=1`)
      .run(userId, now, JSON.stringify(signals))
  }

  callbackForJob(userId: string, jobId: string) {
    const row = this.db.prepare<[string, string], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? AND job_id=? ORDER BY id DESC LIMIT 1`).get(userId, jobId)
    return row ? decode(row) : undefined
  }

  markUndelivered(ids: number[]) {
    const update = this.db.prepare(`UPDATE assistant_callback_inbox SET notify_policy='quiet_pill',
      payload_json=json_set(payload_json,'$.deliveryFailed',1) WHERE id=? AND state='pending'`)
    this.db.transaction(() => { for (const id of ids) update.run(id) })()
  }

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
    this.db.transaction(() => {
      const removed = this.db.prepare(`DELETE FROM assistant_operations WHERE operation_id=? AND user_id=? AND request_hash=? AND job_id=''`)
        .run(input.operationId, input.userId, input.requestHash)
      if (removed.changes) this.receipts.forget(input.userId, input.operationId)
    })()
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
    if (existing) {
      const stored = decodeConfirmation(existing)
      if (stored.parentSessionKey !== input.parentSessionKey ||
          JSON.stringify(stored.request) !== JSON.stringify(input.request)) throw new OperationConflict()
      return stored
    }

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
    // Budget confirmation cards are retired (OCV5-1361); exclude any legacy rows cleanly.
    const rows = this.db.prepare<[string, number], RawConfirmationRow>(
      `SELECT ${CONFIRMATION_COLUMNS} FROM assistant_confirmations
       WHERE user_id=? AND status='pending' AND confirmation_kind!='budget' AND expires_at > ?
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

  // Stale preference patches and learning resets must never re-enable an opt-out.
  sessionCoordinationEnabled(userId: string): boolean {
    const row = this.db.prepare<[string], { enabled: number }>(
      'SELECT enabled FROM assistant_coordination_policy WHERE user_id=?',
    ).get(userId)
    return row === undefined || row.enabled === 1
  }

  getPreferences(userId: string): AssistantPreferences {
    return getAssistantPreferences(this.db, userId)
  }

  updatePreferences(
    userId: string,
    patch: AssistantPreferencesPatch,
    now = Date.now(),
  ): AssistantPreferences {
    const enabled = patch.sessionCoordinationEnabled
    if (enabled === undefined) return updateAssistantPreferences(this.db, userId, patch, now)
    return this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO assistant_coordination_policy(user_id, enabled, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled, updated_at=excluded.updated_at
      `).run(userId, enabled ? 1 : 0, now)
      return updateAssistantPreferences(this.db, userId, patch, now)
    })()
  }

  recordMetric(input: {
    userId: string
    event: AssistantMetricEventType
    jobId?: string
    durationMs?: number
    createdAt?: number
  }): void {
    recordAssistantMetric(this.db, input)
  }

  getLearningSummary(userId: string, nowMs = Date.now()): AssistantLearningSummary {
    return getAssistantLearningSummary(this.db, userId, nowMs)
  }

  resetLearningSignals(userId: string, nowMs = Date.now()): AssistantLearningSummary {
    return resetAssistantLearningSignals(this.db, userId, nowMs)
  }

  getMetrics(userId: string, windowHours = 24, now = Date.now()): AssistantMetricsResponse {
    return getAssistantMetrics(this.db, userId, windowHours, now)
  }

  recordRoutingMetric(input: AssistantRoutingMetricInput): void {
    recordAssistantRoutingMetric(this.db, input)
  }

  getRoutingMetrics(userId: string, windowHours = 24, now = Date.now()): AssistantRoutingMetrics {
    return getAssistantRoutingMetrics(this.db, userId, windowHours, now)
  }

  // Read the durable receipt, not the last page of the activity feed. An
  // automatic delivery is not a read, even after a gateway restart.
  latestQuotaAlert(userId: string, prefix: string) {
    return this.db.prepare<[string, string], Pick<CallbackItem, 'createdAt' | 'state' | 'readAt' | 'notifyPolicy'>>(
      `SELECT created_at AS createdAt, state, read_at AS readAt, notify_policy AS notifyPolicy
       FROM assistant_callback_inbox WHERE user_id=? AND job_id GLOB ? ORDER BY id DESC LIMIT 1`,
    ).get(userId, prefix + '*')
  }

  hasCallbackForJob(userId: string, jobId: string): boolean {
    if (!jobId) return false
    const row = this.db.prepare<[string, string], { n: number }>(
      'SELECT 1 AS n FROM assistant_callback_inbox WHERE user_id=? AND job_id=? LIMIT 1',
    ).get(userId, jobId)
    return Boolean(row)
  }

  private clusterFeed(userId: string) {
    return this.cluster.experienceOnly(userId) ? experienceReceipts : ''
  }

  // Only expose delivery metadata, never callback bodies, recipients or external delivery claims.
  clusterReceipts(userId: string) {
    return this.db.prepare<{ uid: string }, {
      id: number; jobId: string; state: 'pending' | 'delivered' | 'read'
      createdAt: number; readAt: number | null; deliveredAt: number | null; quiet: number; failed: number | null
    }>(`SELECT id, job_id AS jobId, state, created_at AS createdAt, read_at AS readAt,
             delivered_at AS deliveredAt, notify_policy='quiet_pill' AS quiet,
             CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.deliveryFailed')=1 END AS failed
        FROM assistant_callback_inbox WHERE user_id=@uid AND job_id GLOB 'cluster-notify-*'
        ${this.clusterFeed(userId)} ORDER BY id DESC LIMIT 30`).all({ uid: userId }).map(({jobId, quiet, failed, ...row}) => ({
      // Exhausted delivery also uses quiet_pill to stop retries, but was not intentional silence.
      ...(failed ? { deliveryFailed: true } : {}),
      ...(/-direct_(?:[a-f0-9]{2}){1,64}$/.test(jobId) ? {
        directJobId: jobId, directRunId: Buffer.from(jobId.slice(jobId.lastIndexOf('_') + 1),'hex').toString('utf8'),
      } : {}),
      ...row, nodeId: jobId.slice('cluster-notify-'.length, jobId.lastIndexOf('-')), quiet: !!quiet,
    }))
  }

  enqueueCallback(input: CallbackInput) {
    const keys = [input.userId, input.originSessionKey, input.jobId, input.terminalVersion] as const
    const result = this.db.prepare(`INSERT INTO assistant_callback_inbox
      (user_id,origin_session_key,job_id,terminal_version,notify_policy,payload_json,created_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,origin_session_key,job_id,terminal_version) DO NOTHING`)
      .run(...keys, input.notifyPolicy, JSON.stringify(input.payload), input.createdAt ?? Date.now())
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

  countUnread(userId: string, parent?: string) {
    return this.db.prepare<{uid:string;parent:string|null}, { n: number }>(
      `SELECT count(*) AS n FROM assistant_callback_inbox WHERE ${unreadFeed} ${this.clusterFeed(userId)}`,
    ).get({ uid: userId, parent: parent ?? null })!.n
  }

  listUnreadCompleted(userId: string, limit = 50, parent?: string) {
    return this.db.prepare<{uid:string;parent:string|null;limit:number}, CallbackRow>(
      `SELECT ${columns} FROM assistant_callback_inbox WHERE ${unreadFeed} ${this.clusterFeed(userId)} ORDER BY id DESC LIMIT @limit`,
    ).all({ uid: userId, parent: parent ?? null, limit }).map(decode)
  }

  listRecentUpdates(userId: string, limit = 50) {
    return this.db.prepare<{uid:string;limit:number}, CallbackRow>(
      `SELECT ${columns} FROM assistant_callback_inbox WHERE ${currentFeed} ${this.clusterFeed(userId)} ORDER BY id DESC LIMIT @limit`,
    ).all({ uid: userId, limit }).map(decode)
  }

  history(userId: string, before: number, limit = 51) {
    return this.db.prepare<[string, number, number], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? AND id<? ORDER BY id DESC LIMIT ?`).all(userId, before, limit).map(decode)
  }

  listRecentItems(userId: string, limit = 50) {
    return this.db.prepare<[string, number], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? ORDER BY id DESC LIMIT ?`).all(userId, limit).map(decode)
  }

  listRecentItemsWithArtifacts(userId: string, limit = 200, from?: { createdAt: number; id: number }) {
    // Cursor points to the first unreturned callback, sometimes partway through its files.
    return this.db.prepare<unknown[], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? AND payload_json LIKE '%"artifacts"%'
      ${from ? 'AND (created_at, id) <= (?, ?)' : ''}
      ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(userId, ...(from ? [from.createdAt, from.id] : []), limit).map(decode)
  }
}
