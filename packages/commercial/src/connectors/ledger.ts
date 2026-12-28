/** Human approval and denial CAS for connector/plugin write confirmations.
 * Keep existing SDK entry points on the same ledger and listener set used
 * by the plugin runtime, including the distinct legacy denial semantics. */
import type { Pool } from 'pg'
import { getPool } from '../db/index.js'
import { ConnectorError } from './errors.js'
import { getLedgerRow, decryptLedgerParams, type LedgerStatus } from '../plugins/writeLedger.js'

export {
  NON_TERMINAL_LIMIT, type LedgerStatus, TERMINAL_STATUSES,
  isTerminalStatus, ledgerParamsAad, type LedgerRow,
  type ExecuteClassification, classifyForExecute, type ProposeWriteInput,
  type ProposedWrite, type ConnectorWritePendingCreatedEvent, type ConnectorWritePendingCreatedListener,
  onConnectorWritePendingCreated, proposeWrite, writeFinalizeStatus,
  getLedgerRow, decryptLedgerParams, type BeginExecuteOutcome,
  beginExecute, armPluginWriteDispatch, finalizeExecute,
} from '../plugins/writeLedger.js'

export const WRITE_CONFIRM_TTL_MS = 10 * 60 * 1000 // propose → 确认窗口
export const EXECUTE_WINDOW_MS = 10 * 60 * 1000 // approve → 执行窗口

// ─── approve / deny ──────────────────────────────────────────────────────

/**
 * approve:CAS pending→approved(复核 TTL;params 完整性经 decrypt+hash 复核),
 * expires_at 重设 now()+10min。返回终状态;非法状态给出稳定错误码。
 */
export async function approveConfirmation(
  id: string,
  userId: number,
  pool: Pool = getPool(),
): Promise<{ status: LedgerStatus }> {
  const row = await getLedgerRow(id, userId, pool)
  if (!row) throw new ConnectorError('CONFIRMATION_NOT_FOUND', 'no such confirmation')
  if (row.status === 'pending' && row.expires_at.getTime() > Date.now()) {
    // 完整性复核:密文/AAD 被动过 → 解密抛 AeadError;hash 不符 → INTERNAL。
    decryptLedgerParams(row)
  }
  const r = await pool.query<{ status: LedgerStatus }>(
    `UPDATE connector_write_ledger
        SET status = 'approved', approved_at = now(),
            expires_at = now() + interval '10 minutes'
      WHERE id = $1::uuid AND user_id = $2 AND status = 'pending' AND expires_at > now()
      RETURNING status`,
    [id, userId],
  )
  if ((r.rowCount ?? 0) > 0) return { status: 'approved' }
  // CAS 失败 → 重读分类
  const cur = await getLedgerRow(id, userId, pool)
  if (!cur) throw new ConnectorError('CONFIRMATION_NOT_FOUND', 'no such confirmation')
  if (cur.status === 'approved') return { status: 'approved' } // 幂等重复点击
  if (cur.status === 'pending' || cur.status === 'expired') {
    throw new ConnectorError('CONFIRMATION_EXPIRED', 'confirmation window elapsed')
  }
  throw new ConnectorError('CONFIRMATION_ALREADY_FINALIZED', `status=${cur.status}`)
}

/** deny:pending|approved → denied(销毁 params)。幂等:已 denied → 原样返回。 */
export async function denyConfirmation(
  id: string,
  userId: number,
  pool: Pool = getPool(),
): Promise<{ status: LedgerStatus }> {
  const r = await pool.query<{ status: LedgerStatus }>(
    `UPDATE connector_write_ledger
        SET status = 'denied', finished_at = now(),
            params_enc = NULL, params_nonce = NULL
      WHERE id = $1::uuid AND user_id = $2 AND status IN ('pending','approved')
      RETURNING status`,
    [id, userId],
  )
  if ((r.rowCount ?? 0) > 0) return { status: 'denied' }
  const cur = await getLedgerRow(id, userId, pool)
  if (!cur) throw new ConnectorError('CONFIRMATION_NOT_FOUND', 'no such confirmation')
  if (cur.status === 'denied') return { status: 'denied' }
  if (cur.status === 'executing') throw new ConnectorError('CONFIRMATION_IN_PROGRESS', 'executing')
  throw new ConnectorError('CONFIRMATION_ALREADY_FINALIZED', `status=${cur.status}`)
}

/**
 * Atomic pending-only approve CAS for unified Pending Decisions.
 * Transitions ONLY `pending -> approved` (never weakens existing `approveConfirmation`).
 * Same-decision replay (`already approved`) returns `{ status: 'approved', idempotentReplay: true }`;
 * opposite decision (`denied`) or other terminal states throw `CONFIRMATION_ALREADY_FINALIZED`.
 */
export async function approvePendingConfirmationCas(
  id: string,
  userId: number,
  pool: Pool = getPool(),
): Promise<{ status: 'approved'; idempotentReplay: boolean }> {
  const row = await getLedgerRow(id, userId, pool)
  if (!row) throw new ConnectorError('CONFIRMATION_NOT_FOUND', 'no such confirmation')
  if (row.status === 'pending' && row.expires_at.getTime() > Date.now()) {
    decryptLedgerParams(row)
  }
  const r = await pool.query<{ status: LedgerStatus }>(
    `UPDATE connector_write_ledger
        SET status = 'approved', approved_at = now(),
            expires_at = now() + interval '10 minutes'
      WHERE id = $1::uuid AND user_id = $2 AND status = 'pending' AND expires_at > now()
      RETURNING status`,
    [id, userId],
  )
  if ((r.rowCount ?? 0) > 0) return { status: 'approved', idempotentReplay: false }
  const cur = await getLedgerRow(id, userId, pool)
  if (!cur) throw new ConnectorError('CONFIRMATION_NOT_FOUND', 'no such confirmation')
  if (cur.status === 'approved') return { status: 'approved', idempotentReplay: true }
  if (cur.status === 'pending' || cur.status === 'expired') {
    throw new ConnectorError('CONFIRMATION_EXPIRED', 'confirmation window elapsed')
  }
  throw new ConnectorError('CONFIRMATION_ALREADY_FINALIZED', `status=${cur.status}`)
}

/**
 * Atomic pending-only deny CAS for unified Pending Decisions.
 * Unlike legacy `denyConfirmation` (which intentionally permits revoking `approved`),
 * this helper ONLY transitions `pending -> denied` (`WHERE status = 'pending' AND expires_at > now()`),
 * so concurrent approve + deny races yield deterministic 409 conflict instead of overwriting `approved`.
 */
export async function denyPendingConfirmationCas(
  id: string,
  userId: number,
  pool: Pool = getPool(),
): Promise<{ status: 'denied'; idempotentReplay: boolean }> {
  const r = await pool.query<{ status: LedgerStatus }>(
    `UPDATE connector_write_ledger
        SET status = 'denied', finished_at = now(),
            params_enc = NULL, params_nonce = NULL
      WHERE id = $1::uuid AND user_id = $2 AND status = 'pending' AND expires_at > now()
      RETURNING status`,
    [id, userId],
  )
  if ((r.rowCount ?? 0) > 0) return { status: 'denied', idempotentReplay: false }
  const cur = await getLedgerRow(id, userId, pool)
  if (!cur) throw new ConnectorError('CONFIRMATION_NOT_FOUND', 'no such confirmation')
  if (cur.status === 'denied') return { status: 'denied', idempotentReplay: true }
  if (cur.status === 'pending' || cur.status === 'expired') {
    throw new ConnectorError('CONFIRMATION_EXPIRED', 'confirmation window elapsed')
  }
  if (cur.status === 'executing') throw new ConnectorError('CONFIRMATION_IN_PROGRESS', 'executing')
  throw new ConnectorError('CONFIRMATION_ALREADY_FINALIZED', `status=${cur.status}`)
}
