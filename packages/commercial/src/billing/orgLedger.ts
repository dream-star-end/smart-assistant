/**
 * Authoritative billing-layer ledger/wallet/order transaction helpers for orgs and legacy agent
 * subscriptions (OCV5-1152 — clears `R3-billing-sql` from `admin/orgs.ts`, `agent/subscriptions.ts`,
 * `org/orgProvision.ts`, and `org/orgSubscriptions.ts`).
 *
 * Hard transaction invariant: every `*InTx(client: PoolClient, ...)` helper strictly reuses the
 * caller-owned transaction connection (`client`) and NEVER opens an inner `tx()`. Global lock
 * ordering (`orgs -> org_subscriptions -> users -> credit_ledger`) is preserved verbatim.
 */

import type { PoolClient } from "pg";
import {
  type AdjustOrgWalletCreditsTxInput,
  type AdjustOrgWalletCreditsTxResult,
  type OrgLedgerPort,
  type RecordOrgPeriodLedgerTxInput,
  registerOrgLedgerPort,
} from "../db/orgLedgerPort.js";

/**
 * Lock `orgs` row `FOR UPDATE`, apply `delta`, clear `low_balance_notified_at` on positive
 * adjustment, and insert the corresponding `credit_ledger` (`bucket='org_wallet'`) row in the
 * caller's transaction.
 */
export async function adjustOrgWalletCreditsInTx(
  client: PoolClient,
  input: AdjustOrgWalletCreditsTxInput,
): Promise<AdjustOrgWalletCreditsTxResult> {
  const before = await client.query<{ credits: string }>(
    "SELECT credits::text AS credits FROM orgs WHERE id = $1::bigint FOR UPDATE",
    [input.orgId],
  );
  if (before.rows.length === 0) return { status: "not_found" };
  const balance = BigInt(before.rows[0].credits);
  const newBalance = balance + input.delta;
  if (newBalance < 0n) {
    return { status: "insufficient_credits", balance };
  }
  await client.query(
    input.delta > 0n
      ? "UPDATE orgs SET credits = $1, low_balance_notified_at = NULL, updated_at = NOW() WHERE id = $2::bigint"
      : "UPDATE orgs SET credits = $1, updated_at = NOW() WHERE id = $2::bigint",
    [newBalance.toString(), input.orgId],
  );
  const ledgerRow = await client.query<{ id: string }>(
    `INSERT INTO credit_ledger
        (user_id, org_id, delta, balance_after, reason, bucket, ref_type, ref_id, memo)
     VALUES ($1, $2::bigint, $3, $4, 'admin_adjust', 'org_wallet', 'org', $5, $6)
     RETURNING id::text AS id`,
    [
      input.adminId,
      input.orgId,
      input.delta.toString(),
      newBalance.toString(),
      input.orgId,
      input.memo,
    ],
  );
  return {
    status: "ok",
    balanceBefore: balance,
    balanceAfter: newBalance,
    ledgerId: BigInt(ledgerRow.rows[0].id),
  };
}

/**
 * Lock `orgs` row `FOR UPDATE` (prefix of global lock order `orgs -> org_subscriptions`) and clear
 * `low_balance_notified_at` when present. Returns `false` if the org does not exist.
 */
export async function lockOrgAndClearLowBalanceInTx(
  client: PoolClient,
  orgId: string,
): Promise<boolean> {
  const orgRow = await client.query<{ id: string }>(
    "SELECT id::text AS id FROM orgs WHERE id = $1::bigint FOR UPDATE",
    [orgId],
  );
  if (orgRow.rows.length === 0) return false;
  await client.query(
    "UPDATE orgs SET low_balance_notified_at = NULL WHERE id = $1::bigint AND low_balance_notified_at IS NOT NULL",
    [orgId],
  );
  return true;
}

/**
 * Insert an org period-pool `credit_ledger` (`bucket='org_period'`, `ref_type='subscription'`) row
 * inside the caller's transaction.
 */
export async function recordOrgPeriodLedgerInTx(
  client: PoolClient,
  args: RecordOrgPeriodLedgerTxInput,
): Promise<bigint> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO credit_ledger
        (user_id, delta, balance_after, reason, bucket, ref_type, ref_id, memo, org_id)
     VALUES ($1, $2, $3, $4, 'org_period', 'subscription', $5, $6, $7::bigint)
     RETURNING id::text AS id`,
    [
      args.userId,
      args.delta.toString(),
      args.balanceAfter.toString(),
      args.reason,
      args.refId,
      args.memo,
      args.orgId,
    ],
  );
  return BigInt(r.rows[0].id);
}

/**
 * Lock payer row in `users` `FOR UPDATE` inside the caller's transaction to serialize concurrent
 * org self-provisioning. Returns `false` if payer does not exist.
 */
export async function lockPayerUserInTx(
  client: PoolClient,
  payerUserId: string,
): Promise<boolean> {
  const u = await client.query<{ id: string }>(
    "SELECT id::text AS id FROM users WHERE id = $1::bigint FOR UPDATE",
    [payerUserId],
  );
  return u.rows.length > 0;
}

/** Backfill `orders.org_id` for a fulfilled `org_provision` order inside the caller's transaction. */
export async function bindProvisionedOrderOrgInTx(
  client: PoolClient,
  args: { orgId: string; orderId: string },
): Promise<void> {
  await client.query("UPDATE orders SET org_id = $1::bigint WHERE id = $2::bigint", [
    args.orgId,
    args.orderId,
  ]);
}

export interface LegacyAgentUserLockRow {
  credits: bigint;
  status: string;
}

/**
 * Lock `users` row `FOR UPDATE` inside the caller's transaction for legacy v3 agent subscription
 * provisioning.
 */
export async function lockUserForLegacyAgentSubscriptionInTx(
  client: PoolClient,
  uidStr: string,
): Promise<LegacyAgentUserLockRow | null> {
  const userRow = await client.query<{ credits: string; status: string }>(
    "SELECT credits::text AS credits, status FROM users WHERE id = $1 FOR UPDATE",
    [uidStr],
  );
  if (userRow.rows.length === 0) return null;
  return {
    credits: BigInt(userRow.rows[0].credits),
    status: userRow.rows[0].status,
  };
}

export type LegacyAgentDebitTxResult =
  | { ok: true; newBalance: bigint; ledgerId: bigint }
  | { ok: false; balance: bigint };

/**
 * Debit `users.credits` and insert the matching `credit_ledger` row (`reason='agent_subscription'`)
 * inside the caller's existing transaction (never opens a nested `tx()`).
 */
export async function debitUserForAgentSubscriptionInTx(
  client: PoolClient,
  args: {
    uidStr: string;
    currentBalance: bigint;
    price: bigint;
    subId: bigint;
    durationDays: number;
  },
): Promise<LegacyAgentDebitTxResult> {
  if (args.currentBalance < args.price) {
    return { ok: false, balance: args.currentBalance };
  }
  const newBalance = args.currentBalance - args.price;
  await client.query("UPDATE users SET credits = $1 WHERE id = $2", [
    newBalance.toString(),
    args.uidStr,
  ]);
  const ledgerRow = await client.query<{ id: string }>(
    `INSERT INTO credit_ledger
        (user_id, delta, balance_after, reason, ref_type, ref_id, memo)
     VALUES ($1, $2, $3, 'agent_subscription', 'agent_sub', $4, $5)
     RETURNING id::text AS id`,
    [
      args.uidStr,
      (-args.price).toString(),
      newBalance.toString(),
      args.subId.toString(),
      `agent subscription basic ×${args.durationDays}d`,
    ],
  );
  return {
    ok: true,
    newBalance,
    ledgerId: BigInt(ledgerRow.rows[0].id),
  };
}

const ORG_LEDGER_PORT: OrgLedgerPort = {
  adjustOrgWalletCreditsInTx,
  lockOrgAndClearLowBalanceInTx,
  recordOrgPeriodLedgerInTx,
  lockPayerUserInTx,
  bindProvisionedOrderOrgInTx,
};

export function installOrgLedgerPort(): void {
  registerOrgLedgerPort(ORG_LEDGER_PORT);
}

installOrgLedgerPort();
