/**
 * Authoritative billing-layer `request_finalize_journal` mutation & evidence helpers (OCV5-1152 —
 * clears `R3-billing-sql` from `dispatch/turnDispatchReconciler.ts`,
 * `http/internalTurnLeaseRenew.ts`, and `ws/userChatBridge.ts`).
 *
 * Hard transaction invariant: `*InTx(client, ...)` functions strictly reuse the caller-owned
 * `PoolClient` / `Queryable` and NEVER start an inner transaction.
 */

import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { permanentCodexWaiverReason } from "./billingContracts.js";

export interface JournalQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>>;
}

export interface AbortedJournalRowRef {
  userId: string;
  requestId: string;
}

/**
 * CAS a dispatch's `inflight` journal rows to permanent no-execution waiver `aborted` inside the
 * caller's locked dispatch transaction, guarded by `NOT EXISTS (usage_records)`.
 */
export async function abortNeverExecutedJournalForDispatchInTx(
  client: JournalQueryable,
  dispatchId: string,
): Promise<AbortedJournalRowRef[]> {
  const reason = permanentCodexWaiverReason("dispatch_never_executed");
  const res = await client.query<{ user_id: string; request_id: string }>(
    `UPDATE request_finalize_journal
        SET state='aborted', error_msg=$2, failure_code='INTERNAL_ERROR',
            final_credits=0, ctx=ctx - 'settlementClaimId' - 'gatewayExitedAt' - 'gatewayExitReason', updated_at=NOW()
      WHERE dispatch_id=$1 AND state='inflight'
        AND NOT EXISTS (SELECT 1 FROM usage_records ur WHERE ur.dispatch_id=$1)
      RETURNING user_id, request_id`,
    [dispatchId, reason],
  );
  return res.rows.map((r) => ({ userId: r.user_id, requestId: r.request_id }));
}

/**
 * CAS a session-deleted dispatch's `inflight` journal rows to permanent waiver `aborted` inside
 * the caller's `auto_closed:session_deleted` transaction, enforcing all money-safety guards
 * (never touches `finalizing`/`committed`, remote-native/box recovery rows, or rows with
 * usage_records / turn_tape_settlement_jobs / antigravity_relay_usage evidence).
 */
export async function abortSessionDeletedJournalForDispatchInTx(
  client: JournalQueryable,
  dispatchId: string,
): Promise<AbortedJournalRowRef[]> {
  const reason = permanentCodexWaiverReason("session_deleted");
  const res = await client.query<{ user_id: string; request_id: string }>(
    `UPDATE request_finalize_journal rfj
        SET state='aborted', error_msg=$2, failure_code='INTERNAL_ERROR',
            final_credits=0,
            ctx=rfj.ctx - 'settlementClaimId' - 'gatewayExitedAt' - 'gatewayExitReason',
            updated_at=NOW()
      WHERE rfj.dispatch_id=$1
        AND rfj.state='inflight'
        AND NOT (rfj.ctx ? 'remoteNativeBillingRecovery')
        AND COALESCE(rfj.ctx->>'boxInvocationRecovery', '') <> 'v1'
        AND NOT EXISTS (
          SELECT 1 FROM usage_records ur
           WHERE (ur.request_id = rfj.request_id AND ur.user_id = rfj.user_id)
              OR ur.dispatch_id = $1
        )
        AND NOT EXISTS (
          SELECT 1 FROM turn_tape_settlement_jobs sj
           WHERE sj.dispatch_id = $1
        )
        AND NOT (
          rfj.ctx->>'source' = 'delegate_antigravity'
          AND EXISTS (
            SELECT 1 FROM antigravity_relay_usage aru
             WHERE aru.request_id = rfj.request_id AND aru.user_id = rfj.user_id
          )
        )
      RETURNING rfj.user_id, rfj.request_id`,
    [dispatchId, reason],
  );
  return res.rows.map((r) => ({ userId: r.user_id, requestId: r.request_id }));
}

/**
 * Reopen an `aborted` journal row back to `inflight` if and only if no `usage_records` proof
 * exists for `(user_id, request_id)`.
 */
export async function reopenUnprovenAbortedJournal(
  pgPool: JournalQueryable,
  requestId: string,
  uidStr: string,
): Promise<boolean> {
  const reopened = await pgPool.query(
    `UPDATE request_finalize_journal
        SET state='inflight', error_msg=NULL, failure_code=NULL,
            final_credits=NULL, updated_at=NOW()
      WHERE request_id=$1 AND user_id=$2 AND state='aborted'
        AND NOT EXISTS (
          SELECT 1 FROM usage_records ur
           WHERE ur.user_id=$2 AND ur.request_id=$1
        )`,
    [requestId, uidStr],
  );
  return reopened.rowCount === 1;
}

export interface LeaseRenewJournalEvidence {
  conflicting: boolean;
  matching: boolean;
  bindable: string[];
}

/**
 * First-bind journal evidence check for `/internal/v3/turn-lease/renew` inside the caller's
 * transaction (bounded window, scalar existence checks, at most 2 `FOR UPDATE` Codex candidates).
 */
export async function inspectLeaseRenewFinalizeJournalInTx(
  client: PoolClient,
  args: {
    userId: string | bigint | number;
    containerId: string | bigint | number;
    authorityTurnId: string;
    turnKey: string;
    sinceMs: number;
  },
): Promise<LeaseRenewJournalEvidence | undefined> {
  const evidence = await client.query<LeaseRenewJournalEvidence>(
    `SELECT
       EXISTS(SELECT 1 FROM request_finalize_journal
         WHERE user_id=$1 AND container_id=$2 AND ctx->>'authorityTurnId'=$3
           AND created_at >= to_timestamp($5::double precision / 1000)
           AND ctx->>'turnKey' IS NOT NULL AND ctx->>'turnKey'<>$4
         LIMIT 1) AS conflicting,
       EXISTS(SELECT 1 FROM request_finalize_journal
         WHERE user_id=$1 AND container_id=$2 AND ctx->>'authorityTurnId'=$3
           AND created_at >= to_timestamp($5::double precision / 1000)
           AND ctx->>'turnKey'=$4 LIMIT 1) AS matching,
       ARRAY(SELECT request_id FROM request_finalize_journal
         WHERE user_id=$1 AND container_id=$2 AND ctx->>'authorityTurnId'=$3
           AND created_at >= to_timestamp($5::double precision / 1000)
           AND ctx->>'turnKey' IS NULL AND ctx->>'source'='codex_bridge'
           AND state='inflight'
         ORDER BY request_id LIMIT 2 FOR UPDATE) AS bindable`,
    [args.userId, args.containerId, args.authorityTurnId, args.turnKey, args.sinceMs],
  );
  return evidence.rows[0];
}

/**
 * Atomically bind `ctx.turnKey` on a legacy `codex_bridge` inflight journal row inside the
 * caller's transaction. Returns `true` iff exactly one row was updated.
 */
export async function bindLegacyCodexTurnKeyInTx(
  client: PoolClient,
  args: { requestId: string; turnKey: string },
): Promise<boolean> {
  const bound = await client.query(
    `UPDATE request_finalize_journal
        SET ctx=jsonb_set(ctx,'{turnKey}',to_jsonb($2::text),true), updated_at=NOW()
      WHERE request_id=$1 AND state='inflight'
        AND ctx->>'source'='codex_bridge' AND ctx->>'turnKey' IS NULL`,
    [args.requestId, args.turnKey],
  );
  return bound.rowCount === 1;
}
