// Google Flow media bridge — PostgreSQL persistence for jobs & bridge credentials (OCV5-1206).

import type { Pool } from 'pg'

import type { FlowJobStatus, FlowKind, FlowMode } from './protocol.js'

export interface FlowFileRecord {
  mime: string
  bytes: number
  sha256: string
  name?: string
  layer_index?: number
}

export interface FlowJobInsert {
  id: string
  userId: string
  containerId: string | null
  sessionKey: string | null
  kind: FlowKind
  mode: FlowMode
  model: string
  aspect: string
  durationSec: number | null
  promptSha256: string
  sourceCount: number
  priceCredits: bigint
}

export interface FlowJobFinish {
  status: 'succeeded' | 'failed' | 'cancelled'
  errorCode: string | null
  upstreamErrorCode: string | null
  files: FlowFileRecord[] | null
  flowMediaIds: string[] | null
  flowProjectId: string | null
  flowCredits: number | null
}

export interface FlowJobRecord {
  id: string
  userId: string
  kind: FlowKind
  mode: FlowMode | null
  model: string | null
  aspect: string | null
  durationSec: number | null
  status: FlowJobStatus
  errorCode: string | null
  upstreamErrorCode: string | null
  files: FlowFileRecord[] | null
  flowMediaIds: string[] | null
  flowProjectId: string | null
  flowCredits: number | null
  priceCredits: bigint | null
  costCredits: bigint | null
  debitedCredits: bigint | null
  ledgerId: bigint | null
  queuedAt: string
  startedAt: string | null
  finishedAt: string | null
}

export interface FlowStore {
  insertJob(row: FlowJobInsert): Promise<void>
  markDispatched(id: string, credentialId: string): Promise<void>
  markRunning(id: string, credentialId: string): Promise<void>
  finishJob(id: string, fin: FlowJobFinish): Promise<void>
  findJob(userId: string, id: string): Promise<FlowJobRecord | null>
  countRecent(userId: string, kind: FlowKind): Promise<{ hour: number; day: number }>
  openCredits(userId: string): Promise<bigint>
  failOrphans(graceMs: number, ownIds: string[]): Promise<number>
  findCredential(tokenSha256: Buffer): Promise<{ id: string } | null>
  touchCredential(id: string, bridgeVersion: string, hostnameHash: string | null): Promise<void>
}

export function createPgFlowStore(pool: Pool): FlowStore {
  return {
    async insertJob(row) {
      await pool.query(
        `INSERT INTO flow_media_jobs
           (id, user_id, container_id, session_key, kind, mode, model, aspect, duration_sec,
            prompt_sha256, source_count, status, price_credits)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'queued', $12)
         ON CONFLICT (id) DO NOTHING`,
        [
          row.id,
          row.userId,
          row.containerId,
          row.sessionKey,
          row.kind,
          row.mode,
          row.model,
          row.aspect,
          row.durationSec,
          row.promptSha256,
          row.sourceCount,
          row.priceCredits.toString(),
        ],
      )
    },

    async markDispatched(id, credentialId) {
      await pool.query(
        `UPDATE flow_media_jobs
            SET status = 'dispatched', credential_id = $2
          WHERE id = $1 AND status = 'queued'`,
        [id, credentialId],
      )
    },

    async markRunning(id, credentialId) {
      await pool.query(
        `UPDATE flow_media_jobs
            SET status = 'running', credential_id = $2, started_at = COALESCE(started_at, NOW())
          WHERE id = $1 AND status IN ('queued', 'dispatched', 'running')`,
        [id, credentialId],
      )
    },

    async finishJob(id, fin) {
      await pool.query(
        `UPDATE flow_media_jobs
            SET status = $2,
                error_code = $3,
                upstream_error_code = $4,
                files = COALESCE($5::jsonb, files),
                flow_media_ids = COALESCE($6, flow_media_ids),
                flow_project_id = COALESCE($7, flow_project_id),
                flow_credits = COALESCE($8, flow_credits),
                finished_at = COALESCE(finished_at, NOW())
          WHERE id = $1 AND status IN ('queued', 'dispatched', 'running')`,
        [
          id,
          fin.status,
          fin.errorCode,
          fin.upstreamErrorCode,
          fin.files ? JSON.stringify(fin.files) : null,
          fin.flowMediaIds,
          fin.flowProjectId,
          fin.flowCredits,
        ],
      )
    },

    async findJob(userId, id) {
      const r = await pool.query<{
        id: string
        user_id: string
        kind: FlowKind
        mode: FlowMode | null
        model: string | null
        aspect: string | null
        duration_sec: number | null
        status: FlowJobStatus
        error_code: string | null
        upstream_error_code: string | null
        files: FlowFileRecord[] | null
        flow_media_ids: string[] | null
        flow_project_id: string | null
        flow_credits: number | null
        price_credits: string | null
        cost_credits: string | null
        debited_credits: string | null
        ledger_id: string | null
        queued_at: Date
        started_at: Date | null
        finished_at: Date | null
      }>(
        `SELECT id, user_id, kind, mode, model, aspect, duration_sec, status,
                error_code, upstream_error_code, files, flow_media_ids, flow_project_id,
                flow_credits, price_credits::text, cost_credits::text, debited_credits::text,
                ledger_id::text, queued_at, started_at, finished_at
           FROM flow_media_jobs
          WHERE id = $1 AND user_id = $2`,
        [id, userId],
      )
      const row = r.rows[0]
      if (!row) return null
      return {
        id: row.id,
        userId: row.user_id,
        kind: row.kind,
        mode: row.mode,
        model: row.model,
        aspect: row.aspect,
        durationSec: row.duration_sec,
        status: row.status,
        errorCode: row.error_code,
        upstreamErrorCode: row.upstream_error_code,
        files: row.files,
        flowMediaIds: row.flow_media_ids,
        flowProjectId: row.flow_project_id,
        flowCredits: row.flow_credits,
        priceCredits: row.price_credits !== null ? BigInt(row.price_credits) : null,
        costCredits: row.cost_credits !== null ? BigInt(row.cost_credits) : null,
        debitedCredits: row.debited_credits !== null ? BigInt(row.debited_credits) : null,
        ledgerId: row.ledger_id !== null ? BigInt(row.ledger_id) : null,
        queuedAt: row.queued_at.toISOString(),
        startedAt: row.started_at ? row.started_at.toISOString() : null,
        finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
      }
    },

    async countRecent(userId, kind) {
      const r = await pool.query<{ hour: string; day: string }>(
        `SELECT
           COUNT(*) FILTER (WHERE queued_at >= NOW() - INTERVAL '1 hour')::text AS hour,
           COUNT(*) FILTER (WHERE queued_at >= NOW() - INTERVAL '1 day')::text AS day
         FROM flow_media_jobs
         WHERE user_id = $1 AND kind = $2 AND status <> 'cancelled'`,
        [userId, kind],
      )
      return {
        hour: Number(r.rows[0]?.hour ?? 0),
        day: Number(r.rows[0]?.day ?? 0),
      }
    },

    async openCredits(userId) {
      const r = await pool.query<{ total: string }>(
        `SELECT COALESCE(SUM(price_credits), 0)::text AS total
           FROM flow_media_jobs
          WHERE user_id = $1 AND status IN ('queued', 'dispatched', 'running')`,
        [userId],
      )
      return BigInt(r.rows[0]?.total ?? '0')
    },

    async failOrphans(graceMs, ownIds) {
      const graceSec = Math.max(0, Math.floor(graceMs / 1000))
      const r = await pool.query(
        `UPDATE flow_media_jobs
            SET status = 'failed',
                error_code = 'FLOW_MASTER_RESTARTED',
                finished_at = NOW()
          WHERE status IN ('queued', 'dispatched', 'running')
            AND COALESCE(started_at, queued_at) < NOW() - ($1::int * INTERVAL '1 second')
            AND NOT (id = ANY($2::text[]))`,
        [graceSec, ownIds],
      )
      return r.rowCount ?? 0
    },

    async findCredential(tokenSha256) {
      const r = await pool.query<{ id: string }>(
        `SELECT id FROM flow_bridge_credentials
          WHERE token_sha256 = $1 AND revoked_at IS NULL`,
        [tokenSha256],
      )
      return r.rows[0] ?? null
    },

    async touchCredential(id, bridgeVersion, hostnameHash) {
      await pool.query(
        `UPDATE flow_bridge_credentials
            SET last_seen_at = NOW(),
                last_bridge_version = $2,
                last_hostname_hash = COALESCE($3, last_hostname_hash)
          WHERE id = $1`,
        [id, bridgeVersion, hostnameHash],
      )
    },
  }
}
