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
}
export class OperationConflict extends Error {
  constructor() { super('ASSISTANT_OPERATION_CONFLICT') }
}

const columns = `id, user_id AS userId, origin_session_key AS originSessionKey,
  job_id AS jobId, terminal_version AS terminalVersion, notify_policy AS notifyPolicy,
  state, payload_json AS payloadJson, created_at AS createdAt, delivered_at AS deliveredAt`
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
        payload_json TEXT NOT NULL, created_at INTEGER NOT NULL, delivered_at INTEGER,
        UNIQUE(user_id, origin_session_key, job_id, terminal_version)
      );
      CREATE INDEX IF NOT EXISTS assistant_pending ON assistant_callback_inbox(user_id, state, id);
      CREATE TABLE IF NOT EXISTS assistant_orchestrators (
        session_key TEXT PRIMARY KEY, user_id TEXT NOT NULL
      );
    `)
  }

  close() { this.db.close() }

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

  enqueueCallback(input: CallbackInput) {
    const keys = [input.userId, input.originSessionKey, input.jobId, input.terminalVersion] as const
    const result = this.db.prepare(`INSERT INTO assistant_callback_inbox
      (user_id,origin_session_key,job_id,terminal_version,notify_policy,payload_json,created_at)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,origin_session_key,job_id,terminal_version) DO NOTHING`)
      .run(...keys, input.notifyPolicy, JSON.stringify(input.payload), Date.now())
    const row = this.db.prepare<unknown[], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? AND origin_session_key=? AND job_id=? AND terminal_version=?`).get(...keys)!
    return { reused: !result.changes, item: decode(row) }
  }

  peekPending(userId: string, originSessionKey?: string, limit = 50, pushOnly = false) {
    return this.db.prepare<unknown[], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? AND state='pending' AND (? IS NULL OR origin_session_key=?) AND (?=0 OR notify_policy!='quiet_pill') ORDER BY id LIMIT ?`)
      .all(userId, originSessionKey ?? null, originSessionKey ?? null, Number(pushOnly), limit).map(decode)
  }

  pendingOrigins() {
    return this.db.prepare<[], { userId: string; originSessionKey: string }>(`SELECT DISTINCT
      user_id AS userId, origin_session_key AS originSessionKey FROM assistant_callback_inbox
      WHERE state='pending' AND notify_policy!='quiet_pill'`).all()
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
    return this.db.prepare(`UPDATE assistant_callback_inbox SET state='read'
      WHERE user_id=? AND job_id=? AND state='delivered'`).run(userId, jobId).changes
  }

  countUnread(userId: string) {
    return this.db.prepare<[string], { n: number }>(
      "SELECT count(*) AS n FROM assistant_callback_inbox WHERE user_id=? AND state!='read'").get(userId)!.n
  }

  listRecentItems(userId: string, limit = 50) {
    return this.db.prepare<[string, number], CallbackRow>(`SELECT ${columns} FROM assistant_callback_inbox
      WHERE user_id=? ORDER BY id DESC LIMIT ?`).all(userId, limit).map(decode)
  }
}
