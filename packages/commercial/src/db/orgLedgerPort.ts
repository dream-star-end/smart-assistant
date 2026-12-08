/**
 * L2 `platform-pg` (`scope: ["master", "egress"]`) dependency-inversion port for organization
 * billing ledger / order mutations.
 *
 * Implemented and registered by `billing/orgLedger.ts` (`L3 billing`, `authorities: ["billing-sql"]`,
 * `scope: ["master", "egress"]`) so `admin/orgs.ts`, `org/orgProvision.ts`, and
 * `org/orgSubscriptions.ts` never issue direct billing-table writes (`R3-billing-sql`), never add
 * `R2-same-layer` imports to `billing`, and never introduce `R2-scope` violations (OCV5-1152).
 *
 * All `*InTx(client, ...)` methods MUST reuse the caller-supplied `PoolClient` transaction and
 * preserve the global lock order (`orgs -> org_subscriptions -> users -> credit_ledger`).
 */

import type { PoolClient } from "pg";

export type AdjustOrgWalletCreditsTxResult =
  | {
      status: "ok";
      balanceBefore: bigint;
      balanceAfter: bigint;
      ledgerId: bigint;
    }
  | { status: "not_found" }
  | { status: "insufficient_credits"; balance: bigint };

export interface AdjustOrgWalletCreditsTxInput {
  orgId: string;
  adminId: string;
  delta: bigint;
  memo: string;
}

export interface RecordOrgPeriodLedgerTxInput {
  orgId: string;
  userId: string;
  delta: bigint;
  balanceAfter: bigint;
  reason: "subscription" | "subscription_expire";
  refId: string | null;
  memo: string;
}

export interface OrgLedgerPort {
  adjustOrgWalletCreditsInTx(
    client: PoolClient,
    input: AdjustOrgWalletCreditsTxInput,
  ): Promise<AdjustOrgWalletCreditsTxResult>;
  lockOrgAndClearLowBalanceInTx(client: PoolClient, orgId: string): Promise<boolean>;
  recordOrgPeriodLedgerInTx(
    client: PoolClient,
    input: RecordOrgPeriodLedgerTxInput,
  ): Promise<bigint>;
  lockPayerUserInTx(client: PoolClient, payerUserId: string): Promise<boolean>;
  bindProvisionedOrderOrgInTx(
    client: PoolClient,
    args: { orgId: string; orderId: string },
  ): Promise<void>;
}

let activeOrgLedgerPort: OrgLedgerPort | null = null;

export function registerOrgLedgerPort(port: OrgLedgerPort | null): void {
  activeOrgLedgerPort = port;
}

export function getOrgLedgerPort(): OrgLedgerPort {
  if (!activeOrgLedgerPort) {
    throw new Error(
      "[orgLedgerPort] OrgLedgerPort is not registered; import billing/orgLedger.ts or call installOrgLedgerPort() during bootstrap",
    );
  }
  return activeOrgLedgerPort;
}
