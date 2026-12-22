/**
 * OCV5-926 — Single-source-of-truth proof and atomic CAS waiver for durable
 * Codex `request_finalize_journal` rows whose turn has already reached a
 * non-completed terminal state with zero billing/usage evidence.
 *
 * Money-safety invariants (enforced atomically inside the CAS UPDATE WHERE):
 *   1. Only `rfj.state = 'inflight'` is eligible (never crosses `finalizing`,
 *      `committed`, or `aborted`).
 *   2. Never touches `remoteNativeBillingRecovery`, `boxInvocationRecovery='v1'`,
 *      or `delegate_antigravity` rows with `antigravity_relay_usage`.
 *   3. Zero `usage_records` for `(request_id, user_id)` OR `dispatch_id`.
 *   4. Zero `turn_tape_settlement_jobs` for `dispatch_id`.
 *   5. `turn_dispatches` is `status = 'terminal'`, non-completed outcome
 *      (`interrupted` | `crashed` | `not_accepted` | `executed_error`), and
 *      `terminal_at IS NOT NULL`.
 *   6. Either `td.outcome = 'not_accepted'`, OR a finalized turn tape exists
 *      for `(dispatch_id, attempt_no)` with `status IN ('interrupted','crashed')`,
 *      empty `engine_billings = []`, and 0 tokens — AND no tape on `dispatch_id`
 *      completed, has non-empty/malformed `engine_billings`, or has non-zero tokens.
 */

import type { Pool } from 'pg'
import { query } from '../db/queries.js'
import {
  DURABLE_CODEX_RECOVERY_VERSION,
  permanentCodexWaiverReason,
} from './billingContracts.js'

/** Short grace after `turn_dispatches.terminal_at` for periodic reconciler sweep. */
export const DEFAULT_TERMINAL_NO_BILLING_GRACE_MS = 30_000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function zeroUsageJsonSql(alias: string): string {
  return `(
    ${alias}.usage IS NULL
    OR (
      jsonb_typeof(${alias}.usage) = 'object'
      AND COALESCE(NULLIF(${alias}.usage->>'inputTokens', ''), '0') = '0'
      AND COALESCE(NULLIF(${alias}.usage->>'outputTokens', ''), '0') = '0'
      AND COALESCE(NULLIF(${alias}.usage->>'cacheReadTokens', ''), '0') = '0'
      AND COALESCE(NULLIF(${alias}.usage->>'cacheCreationTokens', ''), '0') = '0'
    )
  )`
}

function nonzeroUsageJsonSql(alias: string): string {
  return `(
    ${alias}.usage IS NOT NULL
    AND (
      jsonb_typeof(${alias}.usage) <> 'object'
      OR COALESCE(NULLIF(${alias}.usage->>'inputTokens', ''), '0') <> '0'
      OR COALESCE(NULLIF(${alias}.usage->>'outputTokens', ''), '0') <> '0'
      OR COALESCE(NULLIF(${alias}.usage->>'cacheReadTokens', ''), '0') <> '0'
      OR COALESCE(NULLIF(${alias}.usage->>'cacheCreationTokens', ''), '0') <> '0'
    )
  )`
}

function buildTerminalNoBillingWhereSql(durableVersionParam: string): string {
  return `
        AND td.dispatch_id = rfj.dispatch_id
        AND td.user_id = rfj.user_id
        AND rfj.state = 'inflight'
        AND COALESCE(rfj.ctx->>'durableBillingRecovery', '') = ${durableVersionParam}
        AND NOT (rfj.ctx ? 'remoteNativeBillingRecovery')
        AND COALESCE(rfj.ctx->>'boxInvocationRecovery', '') <> 'v1'
        AND NOT EXISTS (
          SELECT 1 FROM usage_records ur
           WHERE (ur.request_id = rfj.request_id AND ur.user_id = rfj.user_id)
              OR ur.dispatch_id = rfj.dispatch_id
        )
        AND NOT (
          rfj.ctx->>'source' = 'delegate_antigravity'
          AND EXISTS (
            SELECT 1 FROM antigravity_relay_usage aru
             WHERE aru.request_id = rfj.request_id AND aru.user_id = rfj.user_id
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM turn_tape_settlement_jobs sj
           WHERE sj.dispatch_id = rfj.dispatch_id
        )
        AND td.status = 'terminal'
        AND td.outcome IN ('interrupted', 'crashed', 'not_accepted', 'executed_error')
        AND td.terminal_at IS NOT NULL
        AND (
          td.outcome = 'not_accepted'
          OR EXISTS (
            SELECT 1 FROM client_session_turn_tapes t
             WHERE t.dispatch_id = rfj.dispatch_id
               AND (rfj.attempt_no IS NULL OR t.attempt_no IS NULL OR t.attempt_no = rfj.attempt_no)
               AND t.finalized_at IS NOT NULL
               AND t.status IN ('interrupted', 'crashed')
               AND jsonb_typeof(t.engine_billings) = 'array'
               AND jsonb_array_length(t.engine_billings) = 0
               AND ${zeroUsageJsonSql('t')}
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM client_session_turn_tapes t2
           WHERE t2.dispatch_id = rfj.dispatch_id
             AND (
               t2.status = 'completed'
               OR t2.engine_billings IS NULL
               OR jsonb_typeof(t2.engine_billings) <> 'array'
               OR jsonb_array_length(t2.engine_billings) > 0
               OR ${nonzeroUsageJsonSql('t2')}
             )
        )`
}

export type DrainedCodexJournalOutcome =
  | { kind: 'aborted'; failureCode: 'USER_CANCELLED' | 'INTERNAL_ERROR' }
  | { kind: 'already_committed' }
  | { kind: 'already_aborted' }
  | { kind: 'still_inflight' }

async function probeJournalUsageState(
  pool: Pick<Pool, 'query'>,
  requestId: string,
  userIdStr: string,
): Promise<{ state: string; has_usage: boolean } | undefined> {
  const probe = await pool.query<{ state: string; has_usage: boolean }>(
    `SELECT rfj.state,
            EXISTS (
              SELECT 1 FROM usage_records ur
               WHERE (ur.request_id = rfj.request_id AND ur.user_id = rfj.user_id)
                  OR (rfj.dispatch_id IS NOT NULL AND ur.dispatch_id = rfj.dispatch_id)
            ) AS has_usage
       FROM request_finalize_journal rfj
      WHERE rfj.request_id = $1 AND rfj.user_id = $2`,
    [requestId, userIdStr],
  )
  return probe.rows[0]
}

function classifyExistingJournalState(
  row: { state: string; has_usage: boolean } | undefined,
): DrainedCodexJournalOutcome | null {
  if (!row) return { kind: 'still_inflight' }
  if (row.state === 'committed' || row.has_usage) return { kind: 'already_committed' }
  if (row.state === 'aborted') return { kind: 'already_aborted' }
  if (row.state !== 'inflight') return { kind: 'still_inflight' }
  return null
}

/**
 * Link A (`expireDrain`): reconcile a single leftover Codex turn journal after
 * WS drain timeout. Only aborts when PG atomically proves the dispatch is
 * terminal with zero billing/usage evidence; leaves still-running or billed
 * turns untouched.
 */
export async function reconcileDrainedCodexJournal(
  pool: Pick<Pool, 'query'>,
  input: {
    requestId: string
    userId: bigint
    dispatchId: string
    attemptNo?: number | null
  },
): Promise<DrainedCodexJournalOutcome> {
  if (!UUID_RE.test(input.dispatchId)) return { kind: 'still_inflight' }
  const userIdStr = input.userId.toString()
  const existing = classifyExistingJournalState(
    await probeJournalUsageState(pool, input.requestId, userIdStr),
  )
  if (existing !== null) return existing

  const userCancelledReason = permanentCodexWaiverReason('user_cancelled_ws_detached')
  const terminalReason = permanentCodexWaiverReason('terminal_dispatch_ws_detached')
  const res = await pool.query<{ failure_code: string | null }>(
    `UPDATE request_finalize_journal rfj
        SET state = 'aborted',
            error_msg = CASE WHEN td.failure_code = 'USER_CANCELLED' THEN $4 ELSE $5 END,
            failure_code = CASE
              WHEN td.failure_code = 'USER_CANCELLED' THEN 'USER_CANCELLED'
              ELSE 'INTERNAL_ERROR'
            END,
            final_credits = 0,
            ctx = rfj.ctx - 'settlementClaimId' - 'gatewayExitedAt' - 'gatewayExitReason',
            updated_at = NOW()
       FROM turn_dispatches td
      WHERE rfj.request_id = $1
        AND rfj.user_id = $2
        AND rfj.dispatch_id = $3::uuid
        ${buildTerminalNoBillingWhereSql('$6')}
      RETURNING rfj.failure_code`,
    [
      input.requestId,
      userIdStr,
      input.dispatchId,
      userCancelledReason,
      terminalReason,
      DURABLE_CODEX_RECOVERY_VERSION,
    ],
  )
  if (res.rowCount === 1) {
    return {
      kind: 'aborted',
      failureCode:
        res.rows[0]?.failure_code === 'USER_CANCELLED' ? 'USER_CANCELLED' : 'INTERNAL_ERROR',
    }
  }
  const after = classifyExistingJournalState(
    await probeJournalUsageState(pool, input.requestId, userIdStr),
  )
  return after ?? { kind: 'still_inflight' }
}

/**
 * Link B (`finalizeJournalReconciler`): periodic sweep for durable Codex
 * `inflight` rows whose turn already terminated with zero billing evidence
 * (e.g. early `USER_CANCELLED` or crash before `turn/start`, even when WS never
 * disconnected or process restarted before `expireDrain`).
 */
export async function waiveTerminalNoBillingDurableJournals(
  graceMs: number = DEFAULT_TERMINAL_NO_BILLING_GRACE_MS,
): Promise<Array<{ request_id: string }>> {
  const safeGraceMs = String(Math.max(0, Math.floor(graceMs)))
  const userCancelledReason = permanentCodexWaiverReason(
    'terminal_dispatch_user_cancelled_no_billing',
  )
  const terminalReason = permanentCodexWaiverReason('terminal_dispatch_no_billing')
  const res = await query<{ request_id: string }>(
    `UPDATE request_finalize_journal rfj
        SET state = 'aborted',
            error_msg = CASE WHEN td.failure_code = 'USER_CANCELLED' THEN $3 ELSE $4 END,
            failure_code = CASE
              WHEN td.failure_code = 'USER_CANCELLED' THEN 'USER_CANCELLED'
              ELSE 'INTERNAL_ERROR'
            END,
            final_credits = 0,
            ctx = rfj.ctx - 'settlementClaimId' - 'gatewayExitedAt' - 'gatewayExitReason',
            updated_at = NOW()
       FROM turn_dispatches td
      WHERE rfj.dispatch_id IS NOT NULL
        ${buildTerminalNoBillingWhereSql('$1')}
        AND td.terminal_at < NOW() - ($2::bigint * INTERVAL '1 millisecond')
      RETURNING rfj.request_id`,
    [
      DURABLE_CODEX_RECOVERY_VERSION,
      safeGraceMs,
      userCancelledReason,
      terminalReason,
    ],
  )
  const sessionDeletedReason = permanentCodexWaiverReason('session_deleted')
  const sessionDeletedRes = await query<{ request_id: string }>(
    `UPDATE request_finalize_journal rfj
        SET state = 'aborted',
            error_msg = $3,
            failure_code = 'INTERNAL_ERROR',
            final_credits = 0,
            ctx = rfj.ctx - 'settlementClaimId' - 'gatewayExitedAt' - 'gatewayExitReason',
            updated_at = NOW()
       FROM turn_dispatches td
      WHERE rfj.dispatch_id IS NOT NULL
        AND td.dispatch_id = rfj.dispatch_id
        AND td.user_id = rfj.user_id
        AND rfj.state = 'inflight'
        AND COALESCE(rfj.ctx->>'durableBillingRecovery', '') = $1
        AND NOT (rfj.ctx ? 'remoteNativeBillingRecovery')
        AND COALESCE(rfj.ctx->>'boxInvocationRecovery', '') <> 'v1'
        AND NOT EXISTS (
          SELECT 1 FROM usage_records ur
           WHERE (ur.request_id = rfj.request_id AND ur.user_id = rfj.user_id)
              OR ur.dispatch_id = rfj.dispatch_id
        )
        AND NOT (
          rfj.ctx->>'source' = 'delegate_antigravity'
          AND EXISTS (
            SELECT 1 FROM antigravity_relay_usage aru
             WHERE aru.request_id = rfj.request_id AND aru.user_id = rfj.user_id
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM turn_tape_settlement_jobs sj
           WHERE sj.dispatch_id = rfj.dispatch_id
        )
        AND td.status = 'manual_reconcile'
        AND td.conflict_reason = 'session_deleted'
        AND td.resolution = 'auto_closed:session_deleted'
        AND td.resolved_at IS NOT NULL
        AND td.resolved_at < NOW() - ($2::bigint * INTERVAL '1 millisecond')
        AND NOT EXISTS (
          SELECT 1 FROM client_session_turn_tapes t2
           WHERE t2.dispatch_id = rfj.dispatch_id
             AND (
               t2.status = 'completed'
               OR t2.engine_billings IS NULL
               OR jsonb_typeof(t2.engine_billings) <> 'array'
               OR jsonb_array_length(t2.engine_billings) > 0
               OR ${nonzeroUsageJsonSql('t2')}
             )
        )
      RETURNING rfj.request_id`,
    [DURABLE_CODEX_RECOVERY_VERSION, safeGraceMs, sessionDeletedReason],
  )
  return [...res.rows, ...sessionDeletedRes.rows]
}
