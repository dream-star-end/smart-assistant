import Database from 'better-sqlite3'
import type { AssistantDispatchResponse, AssistantNotifyPolicy, AssistantRouteDecision } from '@openclaude/protocol'

export interface Operation {
  operationId: string
  requestHash: string
  userId: string
  jobId: string
  agentId: string
  sessionKey?: string
  status: AssistantDispatchResponse['status']
  routeDecision?: AssistantRouteDecision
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
export class OperationConflict extends Error {
  constructor() { super('ASSISTANT_OPERATION_CONFLICT') }
}

const columns = `id, user_id AS userId, origin_session_key AS originSessionKey,
  job_id AS jobId, terminal_version AS terminalVersion, notify_policy AS notifyPolicy,
  state, payload_json AS payloadJson, created_at AS createdAt, delivered_at AS deliveredAt,
  read_at AS readAt`
type CallbackRow = Omit<CallbackItem, 'payload'> & { payloadJson: string }
function decode({ payloadJson, ...row }: CallbackRow): CallbackItem {
  return { ...row, payload: JSON.parse(payloadJson) }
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
        route_decision_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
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
    `)
    const inboxCols = this.db.prepare<[], { name: string }>('PRAGMA table_info(assistant_callback_inbox)').all()
    if (!inboxCols.some(c => c.name === 'read_at')) {
      this.db.exec('ALTER TABLE assistant_callback_inbox ADD COLUMN read_at INTEGER')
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
    const row = this.db.prepare<[string], Omit<Operation, 'routeDecision'> & { json: string | null }>(
      `SELECT operation_id AS operationId, request_hash AS requestHash, user_id AS userId,
       job_id AS jobId, agent_id AS agentId, session_key AS sessionKey, status,
       route_decision_json AS json, created_at AS createdAt, updated_at AS updatedAt
       FROM assistant_operations WHERE ${column}=?`).get(key)
    if (!row) return
    const { json, ...op } = row
    return { ...op, sessionKey: op.sessionKey ?? undefined, routeDecision: json ? JSON.parse(json) : undefined }
  }

  getOperation(operationId: string) { return this.find('operation_id', operationId) }
  byJob(jobId: string) { return jobId ? this.find('job_id', jobId) : undefined }

  upsertOperation(input: OperationInput) {
    const now = Date.now()
    const result = this.db.prepare(`INSERT INTO assistant_operations
      (operation_id,request_hash,user_id,job_id,agent_id,session_key,status,route_decision_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(operation_id) DO NOTHING`)
      .run(input.operationId, input.requestHash, input.userId, input.jobId, input.agentId,
        input.sessionKey ?? null, input.status, JSON.stringify(input.routeDecision ?? null), now, now)
    const operation = this.getOperation(input.operationId)!
    if (operation.userId !== input.userId || operation.requestHash !== input.requestHash) throw new OperationConflict()
    return { reused: !result.changes, operation }
  }

  // Only the owner of the initial empty reservation can bind the async receipt.
  bindOperation(input: OperationInput) {
    const result = this.db.prepare(`UPDATE assistant_operations SET job_id=?, agent_id=?, session_key=?,
      status=?, route_decision_json=?, updated_at=? WHERE operation_id=? AND user_id=? AND request_hash=? AND job_id=''`)
      .run(input.jobId, input.agentId, input.sessionKey ?? null, input.status,
        JSON.stringify(input.routeDecision ?? null), Date.now(), input.operationId, input.userId, input.requestHash)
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
    type RawOp = Omit<Operation, 'routeDecision'> & { json: string | null }
    const rows = userId
      ? this.db.prepare<[string], RawOp>(
          `SELECT operation_id AS operationId, request_hash AS requestHash, user_id AS userId,
           job_id AS jobId, agent_id AS agentId, session_key AS sessionKey, status,
           route_decision_json AS json, created_at AS createdAt, updated_at AS updatedAt
           FROM assistant_operations WHERE user_id=? AND job_id!='' AND status IN ('queued','running')`,
        ).all(userId)
      : this.db.prepare<[], RawOp>(
          `SELECT operation_id AS operationId, request_hash AS requestHash, user_id AS userId,
           job_id AS jobId, agent_id AS agentId, session_key AS sessionKey, status,
           route_decision_json AS json, created_at AS createdAt, updated_at AS updatedAt
           FROM assistant_operations WHERE job_id!='' AND status IN ('queued','running')`,
        ).all()
    return rows.map(({ json, ...op }) => ({
      ...op,
      sessionKey: op.sessionKey ?? undefined,
      routeDecision: json ? JSON.parse(json) : undefined,
    }))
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
