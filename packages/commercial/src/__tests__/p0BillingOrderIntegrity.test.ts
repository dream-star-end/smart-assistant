/**
 * W2 P0/P1 资金与权益完整性回归单测（纯内存事务假池，零外部依赖）：
 *   - 09-01 (P0): getOrgSpendableForUser 按成员 monthly_org_budget 钳制并与 preCheck 总可用一致
 *   - 09-05 (P1): 成员月度企业支出口径排除 subscription_expire 清零与 admin_adjust 调账
 *   - 09-02 (P0): 个人订阅乱序履约禁止低档覆盖有效高档，实付金额幂等退回持久钱包
 *   - 09-03 (P0): 企业加席履约在锁内复核档位/周期/积分快照，失配时不动订阅并将实付退回 org_wallet
 *   - 09-04 (P1): 企业加席履约在锁内重算 orgs.max_members 容量，超限时不动席位/期内池并退回实付
 *   - 09-07 (P1): 订阅/加量包/轮转写路径统一遵守全局单向锁序 orgs → org_subscriptions → users → user_subscriptions
 *   - 09-08 (P1): 支付与订阅事务内套餐读取全部复用事务 client，单连接池零重入
 */

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { installOrgLedgerPort } from "../billing/orgLedger.js";
import { readTotalSpendableBalance } from "../billing/preCheck.js";
import { spendTwoBucket } from "../billing/spend.js";
import {
  applySubscriptionOrRefundTx,
  applyUpgradeOrRefundTx,
  creditPeriodBucketTx,
  grantSubscriptionTx,
  rolloverExpiredSubscriptions,
} from "../billing/subscription.js";
import { resetPool, setPoolOverride } from "../db/index.js";
import { tx } from "../db/queries.js";
import {
  getOrgSpendableForUser,
  mapOrgMonthSpendByMember,
  sumMemberOrgMonthSpend,
} from "../org/orgBilling.js";
import {
  addOrgSeatsTx,
  grantOrgSubscriptionTx,
  rolloverExpiredOrgSubscriptions,
} from "../org/orgSubscriptions.js";
import { OrgError } from "../org/types.js";
import { markOrderPaid, type OrderKind, type OrderStatus, type PaymentProvider } from "../payment/orders.js";

installOrgLedgerPort();

interface FakeUser {
  id: string;
  credits: bigint;
}

interface FakeUserSub {
  id: string;
  userId: string;
  planCode: string;
  status: "active" | "expired";
  periodStart: Date;
  periodEnd: Date;
  periodCredits: bigint;
}

interface FakeOrg {
  id: string;
  status: "active" | "suspended" | "deleting" | "deleted";
  credits: bigint;
  maxMembers: number;
  lowBalanceNotifiedAt: Date | null;
  createdBy: string | null;
}

interface FakeOrgMembership {
  orgId: string;
  userId: string;
  orgRole: "owner" | "admin" | "member";
  status: "active" | "suspended";
  billingEnabled: boolean;
  monthlyOrgBudget: bigint | null;
}

interface FakeOrgSub {
  id: string;
  orgId: string;
  planCode: string;
  seats: number;
  status: "active" | "expired";
  periodStart: Date;
  periodEnd: Date;
  periodCredits: bigint;
}

interface FakePlan {
  code: string;
  name: string;
  priceCents: bigint;
  monthlyCredits: bigint;
  periodDays: number;
  tier: number;
  sortOrder: number;
  enabled: boolean;
  scope: "user" | "org";
  minSeats: number | null;
}

interface FakeOrder {
  id: string;
  orderNo: string;
  userId: string;
  provider: PaymentProvider;
  providerOrder: string | null;
  amountCents: bigint;
  credits: bigint;
  status: OrderStatus;
  kind: OrderKind;
  planCode: string | null;
  fromPlanCode: string | null;
  orgId: string | null;
  orgName: string | null;
  planSeats: number | null;
  paidAt: Date | null;
  expiresAt: Date;
  ledgerId: string | null;
  refundedLedgerId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface FakeLedgerRow {
  id: string;
  userId: string;
  orgId: string | null;
  delta: bigint;
  balanceAfter: bigint;
  reason: string;
  bucket: "wallet" | "period" | "org_wallet" | "org_period";
  refType: string | null;
  refId: string | null;
  memo: string | null;
  createdAt: Date;
}

function defaultPlans(): Map<string, FakePlan> {
  const plans: FakePlan[] = [
    {
      code: "free",
      name: "免费版",
      priceCents: 0n,
      monthlyCredits: 300n,
      periodDays: 30,
      tier: 0,
      sortOrder: 100,
      enabled: true,
      scope: "user",
      minSeats: null,
    },
    {
      code: "pro",
      name: "Pro",
      priceCents: 8800n,
      monthlyCredits: 10000n,
      periodDays: 30,
      tier: 2,
      sortOrder: 90,
      enabled: true,
      scope: "user",
      minSeats: null,
    },
    {
      code: "max",
      name: "Max",
      priceCents: 29800n,
      monthlyCredits: 35000n,
      periodDays: 30,
      tier: 3,
      sortOrder: 80,
      enabled: true,
      scope: "user",
      minSeats: null,
    },
    {
      code: "ultra",
      name: "Ultra",
      priceCents: 49800n,
      monthlyCredits: 60000n,
      periodDays: 30,
      tier: 4,
      sortOrder: 70,
      enabled: true,
      scope: "user",
      minSeats: null,
    },
    {
      code: "org-pro",
      name: "企业标准",
      priceCents: 8800n,
      monthlyCredits: 10000n,
      periodDays: 30,
      tier: 1,
      sortOrder: 69,
      enabled: true,
      scope: "org",
      minSeats: 2,
    },
    {
      code: "org-max",
      name: "企业专业",
      priceCents: 29800n,
      monthlyCredits: 35000n,
      periodDays: 30,
      tier: 2,
      sortOrder: 68,
      enabled: true,
      scope: "org",
      minSeats: 2,
    },
  ];
  return new Map(plans.map((p) => [p.code, p]));
}

function qr<Row extends QueryResultRow>(rows: Row[]): QueryResult<Row> {
  return {
    command: "SELECT",
    rowCount: rows.length,
    oid: 0,
    fields: [],
    rows,
  } as QueryResult<Row>;
}

function parseSqlExcludedReasons(sql: string): Set<string> {
  const m = sql.match(/cl\.reason\s+NOT\s+IN\s*\(([^)]+)\)/i);
  if (!m) return new Set();
  const out = new Set<string>();
  for (const part of m[1].split(",")) {
    const cleaned = part.trim().replace(/^'|'$/g, "");
    if (cleaned) out.add(cleaned);
  }
  return out;
}

function createBillingHarness(opts?: { strictSingleConnection?: boolean }) {
  const strictSingleConnection = opts?.strictSingleConnection ?? true;
  const users = new Map<string, FakeUser>();
  const userSubs = new Map<string, FakeUserSub>();
  const orgs = new Map<string, FakeOrg>();
  const memberships: FakeOrgMembership[] = [];
  const orgSubs = new Map<string, FakeOrgSub>();
  const plans = defaultPlans();
  const orders = new Map<string, FakeOrder>();
  const ledger: FakeLedgerRow[] = [];
  let nextLedgerId = 1;
  let nextSubId = 1;
  let nextOrderId = 1;

  let checkedOutClients = 0;
  let maxConcurrentCheckouts = 0;
  let poolDirectQueriesWhileInTx = 0;
  const sqlLog: string[] = [];
  const txLockSequences: string[][] = [];
  let currentTxLocks: string[] | null = null;

  function toOrderDbRow(o: FakeOrder) {
    return {
      id: o.id,
      order_no: o.orderNo,
      user_id: o.userId,
      provider: o.provider,
      provider_order: o.providerOrder,
      amount_cents: o.amountCents.toString(),
      credits: o.credits.toString(),
      status: o.status,
      kind: o.kind,
      plan_code: o.planCode,
      from_plan_code: o.fromPlanCode,
      org_id: o.orgId,
      org_name: o.orgName,
      plan_seats: o.planSeats,
      paid_at: o.paidAt,
      expires_at: o.expiresAt,
      ledger_id: o.ledgerId,
      refunded_ledger_id: o.refundedLedgerId,
      created_at: o.createdAt,
      updated_at: o.updatedAt,
    };
  }

  function recordForUpdateTable(normSql: string): void {
    if (!currentTxLocks || !/\bFOR UPDATE\b/i.test(normSql)) return;
    const m = normSql.match(/\bFROM\s+([a-z_]+)/i);
    if (m) currentTxLocks.push(m[1]);
  }

  async function executeSql<Row extends QueryResultRow>(
    rawSql: string,
    params: readonly unknown[] = [],
    viaClient: boolean,
  ): Promise<QueryResult<Row>> {
    const sql = rawSql.replace(/\s+/g, " ").trim();
    sqlLog.push(sql);

    if (!viaClient && checkedOutClients > 0) {
      poolDirectQueriesWhileInTx += 1;
      if (strictSingleConnection) {
        throw new Error(`POOL_REENTRANCY_VIOLATION: pool.query() called inside active tx: ${sql}`);
      }
    }

    if (sql === "BEGIN") {
      currentTxLocks = [];
      return qr<Row>([]);
    }
    if (sql === "COMMIT" || sql === "ROLLBACK") {
      if (currentTxLocks) {
        txLockSequences.push([...currentTxLocks]);
        currentTxLocks = null;
      }
      return qr<Row>([]);
    }

    recordForUpdateTable(sql);

    // 1. subscription_plans
    if (sql.includes("FROM subscription_plans WHERE code = $1")) {
      const code = String(params[0]);
      const p = plans.get(code);
      const requireOrgScope = sql.includes("scope = 'org'");
      if (!p || (requireOrgScope && p.scope !== "org")) return qr<Row>([]);
      return qr<Row>([
        {
          code: p.code,
          name: p.name,
          price_cents: p.priceCents.toString(),
          monthly_credits: p.monthlyCredits.toString(),
          period_days: p.periodDays,
          tier: p.tier,
          sort_order: p.sortOrder,
          enabled: p.enabled,
          min_seats: p.minSeats,
        } as unknown as Row,
      ]);
    }

    // 2. getOrgSpendableForUser
    if (sql.startsWith("SELECT (o.credits + COALESCE(os.period_credits, 0))::text AS spendable")) {
      const uid = String(params[0]);
      const now = Date.now();
      const m = memberships.find((row) => {
        if (row.userId !== uid || row.status !== "active" || !row.billingEnabled) return false;
        const o = orgs.get(row.orgId);
        return o !== undefined && o.status === "active";
      });
      if (!m) return qr<Row>([]);
      const o = orgs.get(m.orgId)!;
      const os = orgSubs.get(m.orgId);
      const osCredits =
        os && os.status === "active" && os.periodEnd.getTime() > now ? os.periodCredits : 0n;
      return qr<Row>([
        {
          spendable: (o.credits + osCredits).toString(),
          org_id: m.orgId,
          monthly_org_budget: m.monthlyOrgBudget === null ? null : m.monthlyOrgBudget.toString(),
        } as unknown as Row,
      ]);
    }

    // 3. sumMemberOrgMonthSpend
    if (sql.startsWith("SELECT COALESCE(SUM(-cl.delta), 0)::text AS spent FROM credit_ledger cl")) {
      const orgId = String(params[0]);
      const uid = String(params[1]);
      const excluded = parseSqlExcludedReasons(sql);
      let spent = 0n;
      for (const row of ledger) {
        if (
          row.orgId === orgId &&
          row.userId === uid &&
          (row.bucket === "org_period" || row.bucket === "org_wallet") &&
          row.delta < 0n &&
          !excluded.has(row.reason)
        ) {
          spent += -row.delta;
        }
      }
      return qr<Row>([{ spent: spent.toString() } as unknown as Row]);
    }

    // 4. mapOrgMonthSpendByMember
    if (
      sql.startsWith(
        "SELECT cl.user_id::text AS user_id, COALESCE(SUM(-cl.delta), 0)::text AS spent FROM credit_ledger cl",
      )
    ) {
      const orgId = String(params[0]);
      const excluded = parseSqlExcludedReasons(sql);
      const totals = new Map<string, bigint>();
      for (const row of ledger) {
        if (
          row.orgId === orgId &&
          (row.bucket === "org_period" || row.bucket === "org_wallet") &&
          row.delta < 0n &&
          !excluded.has(row.reason)
        ) {
          totals.set(row.userId, (totals.get(row.userId) ?? 0n) + -row.delta);
        }
      }
      return qr<Row>(
        [...totals.entries()].map(([user_id, spent]) => ({
          user_id,
          spent: spent.toString(),
        })) as unknown as Row[],
      );
    }

    // 5. getBalanceBreakdown (personal wallet + period)
    if (sql.startsWith("SELECT u.credits::text AS wallet")) {
      const uid = String(params[0]);
      const u = users.get(uid);
      if (!u) return qr<Row>([]);
      const us = userSubs.get(uid);
      const period =
        us && us.status === "active" && us.periodEnd.getTime() > Date.now() ? us.periodCredits : 0n;
      return qr<Row>([
        { wallet: u.credits.toString(), period: period.toString() } as unknown as Row,
      ]);
    }

    // 6. users queries & updates
    if (sql.startsWith("SELECT id::text AS id FROM users WHERE id = ANY($1::bigint[])")) {
      const ids = (params[0] as string[]).map(String);
      const rows = ids
        .filter((id) => users.has(id))
        .sort((a, b) => Number(BigInt(a) - BigInt(b)))
        .map((id) => ({ id }));
      return qr<Row>(rows as unknown as Row[]);
    }
    if (sql.startsWith("SELECT id::text AS id FROM users WHERE id = $1")) {
      const uid = String(params[0]);
      const u = users.get(uid);
      return u ? qr<Row>([{ id: u.id } as unknown as Row]) : qr<Row>([]);
    }
    if (sql.startsWith("SELECT credits::text AS credits FROM users WHERE id = $1")) {
      const uid = String(params[0]);
      const u = users.get(uid);
      return u ? qr<Row>([{ credits: u.credits.toString() } as unknown as Row]) : qr<Row>([]);
    }
    if (sql.startsWith("UPDATE users SET credits = $1 WHERE id = $2")) {
      const u = users.get(String(params[1]));
      if (u) u.credits = BigInt(String(params[0]));
      return qr<Row>([]);
    }

    // 7. user_subscriptions queries & writes
    if (sql.startsWith("SELECT user_id::text AS user_id FROM user_subscriptions WHERE status = 'active' AND period_end < NOW()")) {
      const limit = Number(params[0]);
      const now = Date.now();
      const rows = [...userSubs.values()]
        .filter((s) => s.status === "active" && s.periodEnd.getTime() < now)
        .sort((a, b) => a.periodEnd.getTime() - b.periodEnd.getTime())
        .slice(0, limit)
        .map((s) => ({ user_id: s.userId }));
      return qr<Row>(rows as unknown as Row[]);
    }
    if (sql.startsWith("SELECT id::text AS id, user_id::text AS user_id, period_credits::text AS period_credits FROM user_subscriptions WHERE user_id = ANY($1::bigint[])")) {
      const ids = new Set((params[0] as string[]).map(String));
      const now = Date.now();
      const rows = [...userSubs.values()]
        .filter((s) => ids.has(s.userId) && s.status === "active" && s.periodEnd.getTime() < now)
        .sort((a, b) => Number(BigInt(a.userId) - BigInt(b.userId)))
        .map((s) => ({
          id: s.id,
          user_id: s.userId,
          period_credits: s.periodCredits.toString(),
        }));
      return qr<Row>(rows as unknown as Row[]);
    }
    if (sql.includes("FROM user_subscriptions WHERE user_id = $1")) {
      const uid = String(params[0]);
      const s = userSubs.get(uid);
      if (!s) return qr<Row>([]);
      if (sql.includes("status = 'active'") && s.status !== "active") return qr<Row>([]);
      if (sql.includes("period_end > NOW()") && s.periodEnd.getTime() <= Date.now()) {
        return qr<Row>([]);
      }
      return qr<Row>([
        {
          id: s.id,
          user_id: s.userId,
          plan_code: s.planCode,
          status: s.status,
          period_start: s.periodStart,
          period_end: s.periodEnd,
          period_credits: s.periodCredits.toString(),
        } as unknown as Row,
      ]);
    }
    if (sql.startsWith("INSERT INTO user_subscriptions")) {
      const uid = String(params[0]);
      const planCode = String(params[1]);
      const periodDays = Number(params[2]);
      const periodCredits = BigInt(String(params[3]));
      const now = new Date();
      userSubs.set(uid, {
        id: String(nextSubId++),
        userId: uid,
        planCode,
        status: "active",
        periodStart: now,
        periodEnd: new Date(now.getTime() + periodDays * 86_400_000),
        periodCredits,
      });
      return qr<Row>([]);
    }
    if (sql.startsWith("UPDATE user_subscriptions SET plan_code = $2, status = 'active'")) {
      const uid = String(params[0]);
      const s = userSubs.get(uid);
      if (s) {
        const now = new Date();
        s.planCode = String(params[1]);
        s.status = "active";
        s.periodStart = now;
        s.periodEnd = new Date(now.getTime() + Number(params[2]) * 86_400_000);
        s.periodCredits = BigInt(String(params[3]));
      }
      return qr<Row>([]);
    }
    if (sql.startsWith("UPDATE user_subscriptions SET plan_code = $2, period_credits = $3")) {
      const uid = String(params[0]);
      const s = userSubs.get(uid);
      if (s) {
        s.planCode = String(params[1]);
        s.periodCredits = BigInt(String(params[2]));
      }
      return qr<Row>([]);
    }
    if (sql.startsWith("UPDATE user_subscriptions SET period_credits = $1, updated_at = NOW() WHERE id = $2")) {
      const id = String(params[1]);
      for (const s of userSubs.values()) {
        if (s.id === id) s.periodCredits = BigInt(String(params[0]));
      }
      return qr<Row>([]);
    }

    // 8. orgs queries & updates
    if (sql.startsWith("SELECT id::text AS id FROM orgs WHERE id = ANY($1::bigint[])")) {
      const ids = (params[0] as string[]).map(String);
      const rows = ids
        .filter((id) => orgs.has(id))
        .sort((a, b) => Number(BigInt(a) - BigInt(b)))
        .map((id) => ({ id }));
      return qr<Row>(rows as unknown as Row[]);
    }
    if (sql.startsWith("SELECT id::text AS id, max_members FROM orgs WHERE id = $1::bigint")) {
      const o = orgs.get(String(params[0]));
      return o
        ? qr<Row>([{ id: o.id, max_members: o.maxMembers } as unknown as Row])
        : qr<Row>([]);
    }
    if (sql.startsWith("SELECT id::text AS id FROM orgs WHERE id = $1::bigint")) {
      const o = orgs.get(String(params[0]));
      return o ? qr<Row>([{ id: o.id } as unknown as Row]) : qr<Row>([]);
    }
    if (sql.startsWith("SELECT credits::text AS credits, status FROM orgs WHERE id = $1::bigint")) {
      const o = orgs.get(String(params[0]));
      return o
        ? qr<Row>([{ credits: o.credits.toString(), status: o.status } as unknown as Row])
        : qr<Row>([]);
    }
    if (sql.startsWith("SELECT credits::text AS credits FROM orgs WHERE id = $1::bigint")) {
      const o = orgs.get(String(params[0]));
      if (!o || (sql.includes("status = 'active'") && o.status !== "active")) return qr<Row>([]);
      return qr<Row>([{ credits: o.credits.toString() } as unknown as Row]);
    }
    if (sql.startsWith("UPDATE orgs SET low_balance_notified_at = NULL")) {
      const o = orgs.get(String(params[0]));
      if (o) o.lowBalanceNotifiedAt = null;
      return qr<Row>([]);
    }
    if (sql.startsWith("UPDATE orgs SET credits = $1, low_balance_notified_at = NULL")) {
      const o = orgs.get(String(params[1]));
      if (o) {
        o.credits = BigInt(String(params[0]));
        o.lowBalanceNotifiedAt = null;
      }
      return qr<Row>([]);
    }
    if (sql.startsWith("UPDATE orgs SET credits = $1, updated_at = NOW() WHERE id = $2::bigint")) {
      const o = orgs.get(String(params[1]));
      if (o) o.credits = BigInt(String(params[0]));
      return qr<Row>([]);
    }

    // 9. org_subscriptions queries & writes
    if (sql.startsWith("SELECT org_id::text AS org_id FROM org_subscriptions WHERE status = 'active' AND period_end < NOW()")) {
      const limit = Number(params[0]);
      const now = Date.now();
      const rows = [...orgSubs.values()]
        .filter((s) => s.status === "active" && s.periodEnd.getTime() < now)
        .sort((a, b) => a.periodEnd.getTime() - b.periodEnd.getTime())
        .slice(0, limit)
        .map((s) => ({ org_id: s.orgId }));
      return qr<Row>(rows as unknown as Row[]);
    }
    if (sql.startsWith("SELECT id::text AS id, org_id::text AS org_id, period_credits::text AS period_credits FROM org_subscriptions WHERE org_id = ANY($1::bigint[])")) {
      const ids = new Set((params[0] as string[]).map(String));
      const now = Date.now();
      const rows = [...orgSubs.values()]
        .filter((s) => ids.has(s.orgId) && s.status === "active" && s.periodEnd.getTime() < now)
        .sort((a, b) => Number(BigInt(a.orgId) - BigInt(b.orgId)))
        .map((s) => ({
          id: s.id,
          org_id: s.orgId,
          period_credits: s.periodCredits.toString(),
        }));
      return qr<Row>(rows as unknown as Row[]);
    }
    if (sql.includes("FROM org_subscriptions WHERE org_id = $1::bigint")) {
      const oid = String(params[0]);
      const s = orgSubs.get(oid);
      if (!s) return qr<Row>([]);
      if (sql.includes("status = 'active'") && s.status !== "active") return qr<Row>([]);
      if (sql.includes("period_end > NOW()") && s.periodEnd.getTime() <= Date.now()) {
        return qr<Row>([]);
      }
      return qr<Row>([
        {
          id: s.id,
          org_id: s.orgId,
          plan_code: s.planCode,
          seats: s.seats,
          status: s.status,
          period_start: s.periodStart,
          period_end: s.periodEnd,
          period_credits: s.periodCredits.toString(),
        } as unknown as Row,
      ]);
    }
    if (sql.startsWith("INSERT INTO org_subscriptions")) {
      const oid = String(params[0]);
      const planCode = String(params[1]);
      const seats = Number(params[2]);
      const periodDays = Number(params[3]);
      const periodCredits = BigInt(String(params[4]));
      const now = new Date();
      orgSubs.set(oid, {
        id: String(nextSubId++),
        orgId: oid,
        planCode,
        seats,
        status: "active",
        periodStart: now,
        periodEnd: new Date(now.getTime() + periodDays * 86_400_000),
        periodCredits,
      });
      return qr<Row>([]);
    }
    if (sql.startsWith("UPDATE org_subscriptions SET plan_code = $2, seats = $3, status = 'active'")) {
      const oid = String(params[0]);
      const s = orgSubs.get(oid);
      if (s) {
        const now = new Date();
        s.planCode = String(params[1]);
        s.seats = Number(params[2]);
        s.status = "active";
        s.periodStart = now;
        s.periodEnd = new Date(now.getTime() + Number(params[3]) * 86_400_000);
        s.periodCredits = BigInt(String(params[4]));
      }
      return qr<Row>([]);
    }
    if (sql.startsWith("UPDATE org_subscriptions SET seats = $1, period_credits = $2")) {
      const id = String(params[2]);
      for (const s of orgSubs.values()) {
        if (s.id === id) {
          s.seats = Number(params[0]);
          s.periodCredits = BigInt(String(params[1]));
        }
      }
      return qr<Row>([]);
    }
    if (sql.startsWith("UPDATE org_subscriptions SET period_credits = 0, status = 'expired'")) {
      const ids = new Set((params[0] as string[]).map(String));
      for (const s of orgSubs.values()) {
        if (ids.has(s.id)) {
          s.periodCredits = 0n;
          s.status = "expired";
        }
      }
      return qr<Row>([]);
    }
    if (sql.startsWith("UPDATE org_subscriptions SET period_credits = $1, updated_at = NOW() WHERE id = $2")) {
      const id = String(params[1]);
      for (const s of orgSubs.values()) {
        if (s.id === id) s.periodCredits = BigInt(String(params[0]));
      }
      return qr<Row>([]);
    }

    // 10. resolveOrgLedgerActor
    if (sql.startsWith("SELECT COALESCE( (SELECT user_id FROM org_memberships")) {
      const oid = String(params[0]);
      const owner = memberships.find((m) => m.orgId === oid && m.orgRole === "owner");
      const uid = owner?.userId ?? orgs.get(oid)?.createdBy ?? null;
      return qr<Row>([{ uid } as unknown as Row]);
    }

    // 11. orders SELECT / UPDATE
    if (sql.includes("FROM orders WHERE order_no = $1 FOR UPDATE")) {
      const orderNo = String(params[0]);
      const o = orders.get(orderNo);
      return o ? qr<Row>([toOrderDbRow(o) as unknown as Row]) : qr<Row>([]);
    }
    if (sql.startsWith("UPDATE orders SET status = 'paid'")) {
      const providerOrder = params[0] === null ? null : String(params[0]);
      const ledgerId = params[2] === null ? null : String(params[2]);
      const id = String(params[3]);
      let found: FakeOrder | undefined;
      for (const o of orders.values()) {
        if (o.id === id) {
          o.status = "paid";
          o.paidAt = new Date();
          if (providerOrder !== null) o.providerOrder = providerOrder;
          o.ledgerId = ledgerId;
          o.updatedAt = new Date();
          found = o;
          break;
        }
      }
      return found ? qr<Row>([toOrderDbRow(found) as unknown as Row]) : qr<Row>([]);
    }

    // 12. credit_ledger INSERT variants
    if (sql.startsWith("INSERT INTO credit_ledger")) {
      const id = String(nextLedgerId++);
      if (sql.includes("(user_id, org_id, delta, balance_after, reason, bucket, ref_type, ref_id, memo)")) {
        const reason = sql.includes("'refund', 'org_wallet'") ? "refund" : "topup";
        ledger.push({
          id,
          userId: String(params[0]),
          orgId: String(params[1]),
          delta: BigInt(String(params[2])),
          balanceAfter: BigInt(String(params[3])),
          reason,
          bucket: "org_wallet",
          refType: "order",
          refId: params[4] === null ? null : String(params[4]),
          memo: params[5] === null ? null : String(params[5]),
          createdAt: new Date(),
        });
        return qr<Row>([{ id } as unknown as Row]);
      }
      if (sql.includes("'org_period', 'subscription'")) {
        ledger.push({
          id,
          userId: String(params[0]),
          orgId: String(params[6]),
          delta: BigInt(String(params[1])),
          balanceAfter: BigInt(String(params[2])),
          reason: String(params[3]),
          bucket: "org_period",
          refType: "subscription",
          refId: params[4] === null ? null : String(params[4]),
          memo: params[5] === null ? null : String(params[5]),
          createdAt: new Date(),
        });
        return qr<Row>([{ id } as unknown as Row]);
      }
      if (sql.includes("'period', 'subscription'")) {
        ledger.push({
          id,
          userId: String(params[0]),
          orgId: null,
          delta: BigInt(String(params[1])),
          balanceAfter: BigInt(String(params[2])),
          reason: String(params[3]),
          bucket: "period",
          refType: "subscription",
          refId: params[4] === null ? null : String(params[4]),
          memo: params[5] === null ? null : String(params[5]),
          createdAt: new Date(),
        });
        return qr<Row>([{ id } as unknown as Row]);
      }
      if (sql.includes("'refund', 'wallet', 'order'")) {
        ledger.push({
          id,
          userId: String(params[0]),
          orgId: null,
          delta: BigInt(String(params[1])),
          balanceAfter: BigInt(String(params[2])),
          reason: "refund",
          bucket: "wallet",
          refType: "order",
          refId: params[3] === null ? null : String(params[3]),
          memo: params[4] === null ? null : String(params[4]),
          createdAt: new Date(),
        });
        return qr<Row>([{ id } as unknown as Row]);
      }
      if (sql.includes("'topup', 'wallet', 'order'")) {
        ledger.push({
          id,
          userId: String(params[0]),
          orgId: null,
          delta: BigInt(String(params[1])),
          balanceAfter: BigInt(String(params[2])),
          reason: "topup",
          bucket: "wallet",
          refType: "order",
          refId: params[3] === null ? null : String(params[3]),
          memo: params[4] === null ? null : String(params[4]),
          createdAt: new Date(),
        });
        return qr<Row>([{ id } as unknown as Row]);
      }
      // spendTwoBucket generic insertLedger
      if (sql.includes("(user_id, delta, balance_after, reason, bucket, ref_type, ref_id, memo, org_id, workload)")) {
        ledger.push({
          id,
          userId: String(params[0]),
          orgId: params[8] === null ? null : String(params[8]),
          delta: BigInt(String(params[1])),
          balanceAfter: BigInt(String(params[2])),
          reason: String(params[3]),
          bucket: String(params[4]) as FakeLedgerRow["bucket"],
          refType: params[5] === null ? null : String(params[5]),
          refId: params[6] === null ? null : String(params[6]),
          memo: params[7] === null ? null : String(params[7]),
          createdAt: new Date(),
        });
        return qr<Row>([{ id } as unknown as Row]);
      }
    }

    throw new Error(`Unhandled SQL in billing harness: ${sql}`);
  }

  const fakePool = {
    async query<Row extends QueryResultRow = QueryResultRow>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<QueryResult<Row>> {
      return executeSql<Row>(sql, params, false);
    },
    async connect(): Promise<PoolClient> {
      if (strictSingleConnection && checkedOutClients >= 1) {
        throw new Error("POOL_REENTRANCY_VIOLATION: second pool.connect() while tx holds sole connection");
      }
      checkedOutClients += 1;
      if (checkedOutClients > maxConcurrentCheckouts) {
        maxConcurrentCheckouts = checkedOutClients;
      }
      let released = false;
      const client = {
        async query<Row extends QueryResultRow = QueryResultRow>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<QueryResult<Row>> {
          return executeSql<Row>(sql, params, true);
        },
        release(): void {
          if (!released) {
            released = true;
            checkedOutClients -= 1;
          }
        },
      };
      return client as unknown as PoolClient;
    },
    async end(): Promise<void> {
      /* noop */
    },
  };

  setPoolOverride(fakePool as unknown as Pool);

  return {
    users,
    userSubs,
    orgs,
    memberships,
    orgSubs,
    plans,
    orders,
    ledger,
    sqlLog,
    txLockSequences,
    getStats: () => ({
      checkedOutClients,
      maxConcurrentCheckouts,
      poolDirectQueriesWhileInTx,
    }),
    addUser(id: string, credits = 0n) {
      users.set(id, { id, credits });
    },
    addOrg(id: string, cfg?: Partial<Omit<FakeOrg, "id">>) {
      orgs.set(id, {
        id,
        status: cfg?.status ?? "active",
        credits: cfg?.credits ?? 0n,
        maxMembers: cfg?.maxMembers ?? 10,
        lowBalanceNotifiedAt: cfg?.lowBalanceNotifiedAt ?? null,
        createdBy: cfg?.createdBy ?? null,
      });
    },
    addOrder(input: Omit<FakeOrder, "id" | "status" | "paidAt" | "ledgerId" | "refundedLedgerId" | "updatedAt" | "providerOrder"> & {
      status?: OrderStatus;
      providerOrder?: string | null;
    }): FakeOrder {
      const row: FakeOrder = {
        id: String(nextOrderId++),
        status: input.status ?? "pending",
        providerOrder: input.providerOrder ?? null,
        paidAt: null,
        ledgerId: null,
        refundedLedgerId: null,
        updatedAt: input.createdAt,
        ...input,
      };
      orders.set(row.orderNo, row);
      return row;
    },
    addLedgerRow(row: Omit<FakeLedgerRow, "id" | "createdAt"> & { createdAt?: Date }) {
      ledger.push({
        id: String(nextLedgerId++),
        createdAt: row.createdAt ?? new Date(),
        ...row,
      });
    },
  };
}

afterEach(async () => {
  await resetPool();
});

// ============================================================================
// 09-01 (P0) + 09-05 (P1): 成员月预算预检与续费清零口径统一
// ============================================================================

describe("09-01 + 09-05 — 企业成员月预算预检与非消费清零排除", () => {
  test("getOrgSpendableForUser: 预算为 null / 剩 0 / 剩 7 / 超支 / 组织池小于余量", async () => {
    const h = createBillingHarness();
    h.addUser("1", 0n);
    h.addUser("2", 0n);
    h.addUser("3", 3n);
    h.addUser("4", 0n);
    h.addOrg("10", { credits: 600n });
    h.orgSubs.set("10", {
      id: "1",
      orgId: "10",
      planCode: "org-pro",
      seats: 5,
      status: "active",
      periodStart: new Date(Date.now() - 86_400_000),
      periodEnd: new Date(Date.now() + 29 * 86_400_000),
      periodCredits: 400n, // org 两池合计 1000
    });
    // 成员 1: 不限额 → 保留原值 1000（且不触发第二次 ledger SUM 查询）
    h.memberships.push({
      orgId: "10",
      userId: "1",
      orgRole: "member",
      status: "active",
      billingEnabled: true,
      monthlyOrgBudget: null,
    });
    // 成员 2: 月预算 500，已花 500 → 预检必须为 0
    h.memberships.push({
      orgId: "10",
      userId: "2",
      orgRole: "member",
      status: "active",
      billingEnabled: true,
      monthlyOrgBudget: 500n,
    });
    h.addLedgerRow({
      userId: "2",
      orgId: "10",
      delta: -500n,
      balanceAfter: 500n,
      reason: "chat",
      bucket: "org_period",
      refType: "usage_record",
      refId: "u-2",
      memo: null,
    });
    // 成员 3: 月预算 500，已花 493（剩 7），个人钱包 3 → 组织可用 7，总可用 10
    h.memberships.push({
      orgId: "10",
      userId: "3",
      orgRole: "member",
      status: "active",
      billingEnabled: true,
      monthlyOrgBudget: 500n,
    });
    h.addLedgerRow({
      userId: "3",
      orgId: "10",
      delta: -493n,
      balanceAfter: 7n,
      reason: "chat",
      bucket: "org_wallet",
      refType: "usage_record",
      refId: "u-3",
      memo: null,
    });
    // 成员 4: 月预算 500，已超支 650 → 钳为 0（绝不返负）
    h.memberships.push({
      orgId: "10",
      userId: "4",
      orgRole: "member",
      status: "active",
      billingEnabled: true,
      monthlyOrgBudget: 500n,
    });
    h.addLedgerRow({
      userId: "4",
      orgId: "10",
      delta: -650n,
      balanceAfter: 0n,
      reason: "chat",
      bucket: "org_wallet",
      refType: "usage_record",
      refId: "u-4",
      memo: null,
    });

    const sqlBeforeUnlimited = h.sqlLog.length;
    assert.equal(await getOrgSpendableForUser("1"), 1000n);
    assert.equal(h.sqlLog.length - sqlBeforeUnlimited, 1, "未设预算时不额外查 credit_ledger");

    assert.equal(await getOrgSpendableForUser("2"), 0n);
    assert.equal(await readTotalSpendableBalance("2"), 0n, "预算用尽且个人为 0 时总可用必须为 0");

    assert.equal(await getOrgSpendableForUser("3"), 7n);
    assert.equal(await readTotalSpendableBalance("3"), 10n, "剩 7 预算 + 个人 3 = 10");

    assert.equal(await getOrgSpendableForUser("4"), 0n);

    // 组织总池缩为 5（小于成员 3 剩余预算 7）→ min(5, 7) = 5
    h.orgs.get("10")!.credits = 5n;
    h.orgSubs.get("10")!.periodCredits = 0n;
    assert.equal(await getOrgSpendableForUser("3"), 5n);
  });

  test("09-05: 财务经办人续费清零旧池(subscription_expire)与调账(admin_adjust)不计入月消费", async () => {
    const h = createBillingHarness();
    h.addUser("20", 1000n);
    h.addOrg("11", { credits: 500n });
    h.memberships.push({
      orgId: "11",
      userId: "20",
      orgRole: "member",
      status: "active",
      billingEnabled: true,
      monthlyOrgBudget: 500n,
    });
    // 旧期内池余 800
    h.orgSubs.set("11", {
      id: "101",
      orgId: "11",
      planCode: "org-pro",
      seats: 2,
      status: "active",
      periodStart: new Date(Date.now() - 25 * 86_400_000),
      periodEnd: new Date(Date.now() + 5 * 86_400_000),
      periodCredits: 800n,
    });

    // 经办人续订 org-pro → 写入 delta=-800, reason='subscription_expire', user_id=20
    await tx((c) =>
      grantOrgSubscriptionTx(c, {
        orgId: "11",
        planCode: "org-pro",
        seats: 2,
        operatorUserId: "20",
        orderRef: "ord-renew-1",
      }),
    );
    // 管理员调减 org_wallet -300（非消费性负流水）
    h.addLedgerRow({
      userId: "20",
      orgId: "11",
      delta: -300n,
      balanceAfter: 200n,
      reason: "admin_adjust",
      bucket: "org_wallet",
      refType: "org",
      refId: "11",
      memo: "manual adjust",
    });

    // 清零流水与调账流水均应被排除，真实消费仍为 0
    const spentBeforeChat = await sumMemberOrgMonthSpend(undefined, "11", "20");
    assert.equal(spentBeforeChat, 0n);
    assert.equal((await mapOrgMonthSpendByMember("11")).get("20"), undefined);
    assert.equal(await getOrgSpendableForUser("20"), 500n);

    // 校验 SQL 过滤器显式排除了 subscription_expire 与 admin_adjust
    const sumSql = h.sqlLog.find((s) => s.includes("SUM(-cl.delta)"));
    assert.ok(sumSql && /NOT\s+IN\s*\([^)]*'subscription_expire'[^)]*'admin_adjust'/i.test(sumSql));

    // 下一笔 20 真实消费必须从 org 扣，不动个人钱包 1000
    const spendRes = await tx((c) =>
      spendTwoBucket(c, {
        userId: "20",
        amount: 20n,
        reason: "chat",
        orgId: "11",
        monthlyOrgBudget: 500n,
      }),
    );
    assert.equal(spendRes.fromOrgPeriod, 20n);
    assert.equal(spendRes.fromWallet, 0n);
    assert.equal(h.users.get("20")!.credits, 1000n);

    // 再叠加一笔媒体消费 30（flow_media）→ 合法消费正常累计为 50
    await tx((c) =>
      spendTwoBucket(c, {
        userId: "20",
        amount: 30n,
        reason: "flow_media",
        orgId: "11",
        monthlyOrgBudget: 500n,
      }),
    );
    assert.equal(await sumMemberOrgMonthSpend(undefined, "11", "20"), 50n);
    assert.equal((await mapOrgMonthSpendByMember("11")).get("20"), 50n);
    assert.equal(await getOrgSpendableForUser("20"), 450n);
  });
});

// ============================================================================
// 09-02 (P0): 个人订阅乱序履约不覆盖有效高档
// ============================================================================

describe("09-02 — 个人订阅乱序履约禁止低档覆盖有效高档", () => {
  test("高档先履约、低档后到达: 保留高档及剩余额度，低档实付退回钱包且重投幂等", async () => {
    const h = createBillingHarness();
    h.addUser("30", 100n);
    const now = new Date();
    h.userSubs.set("30", {
      id: "1",
      userId: "30",
      planCode: "free",
      status: "active",
      periodStart: new Date(now.getTime() - 86_400_000),
      periodEnd: new Date(now.getTime() + 29 * 86_400_000),
      periodCredits: 300n,
    });

    const ordMax = h.addOrder({
      orderNo: "20261222-max00001",
      userId: "30",
      provider: "wechat_v3",
      amountCents: 29800n,
      credits: 35000n,
      kind: "subscription",
      planCode: "max",
      fromPlanCode: null,
      orgId: null,
      orgName: null,
      planSeats: null,
      expiresAt: new Date(now.getTime() + 900_000),
      createdAt: now,
    });
    const ordPro = h.addOrder({
      orderNo: "20261222-pro00001",
      userId: "30",
      provider: "wechat_v3",
      amountCents: 8800n,
      credits: 10000n,
      kind: "subscription",
      planCode: "pro",
      fromPlanCode: null,
      orgId: null,
      orgName: null,
      planSeats: null,
      expiresAt: new Date(now.getTime() + 900_000),
      createdAt: now,
    });

    // 1) 高档 Max 先履约
    const rMax = await markOrderPaid({
      orderNo: ordMax.orderNo,
      providerOrder: "wx-max-1",
      expectedProvider: "wechat_v3",
      expectedAmountCents: 29800n,
      callbackPayload: {},
    });
    assert.equal(rMax.newlyPaid, true);
    assert.equal(rMax.ledgerId, null);
    const subAfterMax = h.userSubs.get("30")!;
    assert.equal(subAfterMax.planCode, "max");
    assert.equal(subAfterMax.periodCredits, 35000n);
    const maxPeriodEndMs = subAfterMax.periodEnd.getTime();

    // 2) 低档 Pro 后到达 → 不得覆盖 Max，实付 8800（非赠送 10000）退回持久钱包
    const rPro = await markOrderPaid({
      orderNo: ordPro.orderNo,
      providerOrder: "wx-pro-1",
      expectedProvider: "wechat_v3",
      expectedAmountCents: 8800n,
      callbackPayload: {},
    });
    assert.equal(rPro.newlyPaid, true);
    assert.equal(rPro.order.status, "paid");
    assert.notEqual(rPro.ledgerId, null, "冲突降档退款必须回写 orders.ledger_id");

    const subAfterPro = h.userSubs.get("30")!;
    assert.equal(subAfterPro.planCode, "max", "有效高档未被覆盖");
    assert.equal(subAfterPro.periodCredits, 35000n, "高档剩余额度未被清零");
    assert.equal(subAfterPro.periodEnd.getTime(), maxPeriodEndMs, "高档到期时间不变");
    assert.equal(h.users.get("30")!.credits, 100n + 8800n, "按实付金额退回持久钱包");

    const refundRows = h.ledger.filter((l) => l.reason === "refund" && l.bucket === "wallet");
    assert.equal(refundRows.length, 1);
    assert.equal(refundRows[0].delta, 8800n);
    assert.equal(refundRows[0].refType, "order");
    assert.equal(refundRows[0].refId, ordPro.orderNo);
    assert.equal(refundRows[0].id, rPro.ledgerId!.toString());

    // 3) 重复投递 Pro 回调 → 严格幂等，不二次退款
    const replay = await markOrderPaid({
      orderNo: ordPro.orderNo,
      providerOrder: "wx-pro-1",
      expectedProvider: "wechat_v3",
      expectedAmountCents: 8800n,
      callbackPayload: {},
    });
    assert.equal(replay.newlyPaid, false);
    assert.equal(replay.ledgerId, rPro.ledgerId);
    assert.equal(h.users.get("30")!.credits, 8900n);
  });

  test("低→高、同档续费、高档过期后买低档均正常履约", async () => {
    const h = createBillingHarness();
    h.addUser("31", 0n);
    const now = new Date();

    // 低(Pro) → 高(Max)
    const o1 = h.addOrder({
      orderNo: "20261222-seq-pro",
      userId: "31",
      provider: "hupijiao",
      amountCents: 8800n,
      credits: 10000n,
      kind: "subscription",
      planCode: "pro",
      fromPlanCode: null,
      orgId: null,
      orgName: null,
      planSeats: null,
      expiresAt: new Date(now.getTime() + 900_000),
      createdAt: now,
    });
    await markOrderPaid({ orderNo: o1.orderNo, expectedProvider: "hupijiao", callbackPayload: {} });
    assert.equal(h.userSubs.get("31")!.planCode, "pro");

    // 同档续费 Pro
    const o2 = h.addOrder({
      orderNo: "20261222-seq-pro2",
      userId: "31",
      provider: "hupijiao",
      amountCents: 8800n,
      credits: 10000n,
      kind: "subscription",
      planCode: "pro",
      fromPlanCode: null,
      orgId: null,
      orgName: null,
      planSeats: null,
      expiresAt: new Date(now.getTime() + 900_000),
      createdAt: now,
    });
    const r2 = await markOrderPaid({
      orderNo: o2.orderNo,
      expectedProvider: "hupijiao",
      callbackPayload: {},
    });
    assert.equal(r2.ledgerId, null, "同档续费走期内桶发放，不退钱包");
    assert.equal(h.userSubs.get("31")!.planCode, "pro");

    // 升买高档 Max
    const o3 = h.addOrder({
      orderNo: "20261222-seq-max",
      userId: "31",
      provider: "hupijiao",
      amountCents: 29800n,
      credits: 35000n,
      kind: "subscription",
      planCode: "max",
      fromPlanCode: null,
      orgId: null,
      orgName: null,
      planSeats: null,
      expiresAt: new Date(now.getTime() + 900_000),
      createdAt: now,
    });
    await markOrderPaid({ orderNo: o3.orderNo, expectedProvider: "hupijiao", callbackPayload: {} });
    assert.equal(h.userSubs.get("31")!.planCode, "max");
    assert.equal(h.userSubs.get("31")!.periodCredits, 35000n);

    // Max 过期后再购 Pro → 合法放行
    h.userSubs.get("31")!.periodEnd = new Date(Date.now() - 60_000);
    const o4 = h.addOrder({
      orderNo: "20261222-seq-pro-after-exp",
      userId: "31",
      provider: "hupijiao",
      amountCents: 8800n,
      credits: 10000n,
      kind: "subscription",
      planCode: "pro",
      fromPlanCode: null,
      orgId: null,
      orgName: null,
      planSeats: null,
      expiresAt: new Date(now.getTime() + 900_000),
      createdAt: now,
    });
    const r4 = await markOrderPaid({
      orderNo: o4.orderNo,
      expectedProvider: "hupijiao",
      callbackPayload: {},
    });
    assert.equal(r4.ledgerId, null);
    assert.equal(h.userSubs.get("31")!.planCode, "pro");
    assert.equal(h.userSubs.get("31")!.periodCredits, 10000n);
    assert.equal(h.users.get("31")!.credits, 0n);
  });
});

// ============================================================================
// 09-03 (P0) + 09-04 (P1): 企业加席快照校验与席位容量锁内重算
// ============================================================================

describe("09-03 + 09-04 — 企业加席档位/周期/积分快照与席位上限保护", () => {
  test("09-03: 换档(升/降)、同档换期、改价失配均不动当前订阅，实付退回 org_wallet 且重投幂等", async () => {
    const h = createBillingHarness();
    h.addUser("40", 0n);
    h.addOrg("100", { credits: 0n, maxMembers: 20 });
    const t0 = new Date(Date.now() - 120_000);
    const tOrder = new Date(Date.now() - 60_000);
    const tRenew = new Date(Date.now() - 10_000);
    const tEnd = new Date(Date.now() + 29 * 86_400_000);

    // 场景 A: 下单时 org-pro，履约前已切到 org-max（向上换档）→ 绝不按 org-max 错发 35000/席
    h.orgSubs.set("100", {
      id: "1",
      orgId: "100",
      planCode: "org-max",
      seats: 2,
      status: "active",
      periodStart: tRenew,
      periodEnd: tEnd,
      periodCredits: 70000n,
    });
    const ordUpSwitch = h.addOrder({
      orderNo: "20261222-seat-up",
      userId: "40",
      provider: "wechat_v3",
      amountCents: 26400n, // 3 × 8800（实付）
      credits: 30000n, // 3 × 10000（含赠送）
      kind: "upgrade",
      planCode: "org-pro",
      fromPlanCode: null,
      orgId: "100",
      orgName: null,
      planSeats: 3,
      expiresAt: new Date(Date.now() + 900_000),
      createdAt: tOrder,
    });
    const rUp = await markOrderPaid({
      orderNo: ordUpSwitch.orderNo,
      providerOrder: "wx-seat-up",
      expectedProvider: "wechat_v3",
      expectedAmountCents: 26400n,
      callbackPayload: {},
    });
    assert.equal(rUp.order.status, "paid");
    assert.notEqual(rUp.ledgerId, null);
    assert.equal(h.orgSubs.get("100")!.seats, 2, "换档后新订阅席位不被篡改");
    assert.equal(h.orgSubs.get("100")!.periodCredits, 70000n, "新档期内池不被错发");
    assert.equal(h.orgs.get("100")!.credits, 26400n, "仅退回实付 amount_cents，不把赠送积分当现金退");

    // 重复投递幂等
    const replayUp = await markOrderPaid({
      orderNo: ordUpSwitch.orderNo,
      providerOrder: "wx-seat-up",
      expectedProvider: "wechat_v3",
      expectedAmountCents: 26400n,
      callbackPayload: {},
    });
    assert.equal(replayUp.newlyPaid, false);
    assert.equal(h.orgs.get("100")!.credits, 26400n);

    // 场景 B: 向下换档（下单 org-max，履约前切回 org-pro）→ 不少发也不乱改，退实付 29800
    h.orgSubs.set("100", {
      id: "1",
      orgId: "100",
      planCode: "org-pro",
      seats: 4,
      status: "active",
      periodStart: t0,
      periodEnd: tEnd,
      periodCredits: 40000n,
    });
    const ordDownSwitch = h.addOrder({
      orderNo: "20261222-seat-down",
      userId: "40",
      provider: "wechat_v3",
      amountCents: 29800n,
      credits: 35000n,
      kind: "upgrade",
      planCode: "org-max",
      fromPlanCode: null,
      orgId: "100",
      orgName: null,
      planSeats: 1,
      expiresAt: new Date(Date.now() + 900_000),
      createdAt: tOrder,
    });
    await markOrderPaid({
      orderNo: ordDownSwitch.orderNo,
      providerOrder: "wx-seat-down",
      expectedProvider: "wechat_v3",
      expectedAmountCents: 29800n,
      callbackPayload: {},
    });
    assert.equal(h.orgSubs.get("100")!.seats, 4);
    assert.equal(h.orgSubs.get("100")!.periodCredits, 40000n);
    assert.equal(h.orgs.get("100")!.credits, 26400n + 29800n);

    // 场景 C: 同档换期（org-pro 在下单后被续订，period_start > order.created_at）→ 不改新周期，退实付 8800
    h.orgSubs.get("100")!.periodStart = tRenew;
    const ordRenewed = h.addOrder({
      orderNo: "20261222-seat-period",
      userId: "40",
      provider: "wechat_v3",
      amountCents: 8800n,
      credits: 10000n,
      kind: "upgrade",
      planCode: "org-pro",
      fromPlanCode: null,
      orgId: "100",
      orgName: null,
      planSeats: 1,
      expiresAt: new Date(Date.now() + 900_000),
      createdAt: tOrder,
    });
    await markOrderPaid({
      orderNo: ordRenewed.orderNo,
      providerOrder: "wx-seat-period",
      expectedProvider: "wechat_v3",
      expectedAmountCents: 8800n,
      callbackPayload: {},
    });
    assert.equal(h.orgSubs.get("100")!.seats, 4);
    assert.equal(h.orgSubs.get("100")!.periodCredits, 40000n);
    assert.equal(h.orgs.get("100")!.credits, 26400n + 29800n + 8800n);

    // 场景 D: 同档同期但计划每席积分已改价（credits 快照失配）→ 退实付 8800
    h.orgSubs.get("100")!.periodStart = t0;
    h.plans.get("org-pro")!.monthlyCredits = 12000n;
    const ordRepriced = h.addOrder({
      orderNo: "20261222-seat-reprice",
      userId: "40",
      provider: "wechat_v3",
      amountCents: 8800n,
      credits: 10000n,
      kind: "upgrade",
      planCode: "org-pro",
      fromPlanCode: null,
      orgId: "100",
      orgName: null,
      planSeats: 1,
      expiresAt: new Date(Date.now() + 900_000),
      createdAt: tOrder,
    });
    await markOrderPaid({
      orderNo: ordRepriced.orderNo,
      providerOrder: "wx-seat-reprice",
      expectedProvider: "wechat_v3",
      expectedAmountCents: 8800n,
      callbackPayload: {},
    });
    assert.equal(h.orgSubs.get("100")!.seats, 4);
    assert.equal(h.orgSubs.get("100")!.periodCredits, 40000n);
    assert.equal(h.orgs.get("100")!.credits, 26400n + 29800n + 8800n + 8800n);

    // 场景 E: 同档同期、积分匹配、未超上限 → 正常加席入池
    h.plans.get("org-pro")!.monthlyCredits = 10000n;
    const ordOk = h.addOrder({
      orderNo: "20261222-seat-ok",
      userId: "40",
      provider: "wechat_v3",
      amountCents: 17600n,
      credits: 20000n,
      kind: "upgrade",
      planCode: "org-pro",
      fromPlanCode: null,
      orgId: "100",
      orgName: null,
      planSeats: 2,
      expiresAt: new Date(Date.now() + 900_000),
      createdAt: tOrder,
    });
    const rOk = await markOrderPaid({
      orderNo: ordOk.orderNo,
      providerOrder: "wx-seat-ok",
      expectedProvider: "wechat_v3",
      expectedAmountCents: 17600n,
      callbackPayload: {},
    });
    assert.equal(rOk.ledgerId, null);
    assert.equal(h.orgSubs.get("100")!.seats, 6);
    assert.equal(h.orgSubs.get("100")!.periodCredits, 60000n);
  });

  test("09-04: 9/10 席位下两笔 +1 扩席单依次履约，仅首笔加席，第二笔超上限退回实付", async () => {
    const h = createBillingHarness();
    h.addUser("41", 0n);
    h.addOrg("101", { credits: 0n, maxMembers: 10, lowBalanceNotifiedAt: new Date() });
    const t0 = new Date(Date.now() - 120_000);
    const tOrder = new Date(Date.now() - 60_000);
    h.orgSubs.set("101", {
      id: "2",
      orgId: "101",
      planCode: "org-pro",
      seats: 9,
      status: "active",
      periodStart: t0,
      periodEnd: new Date(Date.now() + 29 * 86_400_000),
      periodCredits: 90000n,
    });

    const o1 = h.addOrder({
      orderNo: "20261222-cap-1",
      userId: "41",
      provider: "wechat_v3",
      amountCents: 8800n,
      credits: 10000n,
      kind: "upgrade",
      planCode: "org-pro",
      fromPlanCode: null,
      orgId: "101",
      orgName: null,
      planSeats: 1,
      expiresAt: new Date(Date.now() + 900_000),
      createdAt: tOrder,
    });
    const o2 = h.addOrder({
      orderNo: "20261222-cap-2",
      userId: "41",
      provider: "wechat_v3",
      amountCents: 8800n,
      credits: 10000n,
      kind: "upgrade",
      planCode: "org-pro",
      fromPlanCode: null,
      orgId: "101",
      orgName: null,
      planSeats: 1,
      expiresAt: new Date(Date.now() + 900_000),
      createdAt: tOrder,
    });

    // 首笔: 9 + 1 = 10 <= 10 → 正常加席
    const r1 = await markOrderPaid({
      orderNo: o1.orderNo,
      providerOrder: "wx-cap-1",
      expectedProvider: "wechat_v3",
      expectedAmountCents: 8800n,
      callbackPayload: {},
    });
    assert.equal(r1.ledgerId, null);
    assert.equal(h.orgSubs.get("101")!.seats, 10);
    assert.equal(h.orgSubs.get("101")!.periodCredits, 100000n);

    // 第二笔: 10 + 1 = 11 > 10 → 禁止突破 max_members，退回实付 8800 到 org_wallet
    const r2 = await markOrderPaid({
      orderNo: o2.orderNo,
      providerOrder: "wx-cap-2",
      expectedProvider: "wechat_v3",
      expectedAmountCents: 8800n,
      callbackPayload: {},
    });
    assert.equal(r2.order.status, "paid");
    assert.notEqual(r2.ledgerId, null);
    assert.equal(h.orgSubs.get("101")!.seats, 10, "席位不得突破组织上限");
    assert.equal(h.orgSubs.get("101")!.periodCredits, 100000n, "超限单不发期内池积分");
    assert.equal(h.orgs.get("101")!.credits, 8800n);

    // 直接调用 addOrgSeatsTx 遇限额下调 → 抛 SEAT_ABOVE_MAX 且不误清 low_balance_notified_at
    const notifiedAt = new Date();
    h.orgs.get("101")!.lowBalanceNotifiedAt = notifiedAt;
    await assert.rejects(
      () => tx((c) => addOrgSeatsTx(c, { orgId: "101", seats: 1, operatorUserId: "41" })),
      (err: unknown) => err instanceof OrgError && err.code === "SEAT_ABOVE_MAX",
    );
    assert.equal(h.orgs.get("101")!.lowBalanceNotifiedAt, notifiedAt);
  });
});

// ============================================================================
// 09-08 (P1) + 09-07 (P1): 事务单连接零重入 & 全局单向锁序验证
// ============================================================================

describe("09-08 + 09-07 — 事务连接池零重入与全局单向锁序", () => {
  test("09-08: 订阅/降档退款/升档/失效加量包/企业加席在严格单连接池下零重入", async () => {
    const h = createBillingHarness({ strictSingleConnection: true });
    h.addUser("50", 0n);
    const now = new Date();

    // 1) 个人 subscription 发放（orders.ts: getPlan(..., client)）
    const oSub = h.addOrder({
      orderNo: "20261222-reent-sub",
      userId: "50",
      provider: "hupijiao",
      amountCents: 29800n,
      credits: 35000n,
      kind: "subscription",
      planCode: "max",
      fromPlanCode: null,
      orgId: null,
      orgName: null,
      planSeats: null,
      expiresAt: new Date(now.getTime() + 900_000),
      createdAt: now,
    });
    await markOrderPaid({ orderNo: oSub.orderNo, expectedProvider: "hupijiao", callbackPayload: {} });

    // 2) 个人 subscription 降档冲突退款（orders.ts + applySubscriptionOrRefundTx: getPlan(..., client)）
    const oDown = h.addOrder({
      orderNo: "20261222-reent-down",
      userId: "50",
      provider: "hupijiao",
      amountCents: 8800n,
      credits: 10000n,
      kind: "subscription",
      planCode: "pro",
      fromPlanCode: null,
      orgId: null,
      orgName: null,
      planSeats: null,
      expiresAt: new Date(now.getTime() + 900_000),
      createdAt: now,
    });
    await markOrderPaid({ orderNo: oDown.orderNo, expectedProvider: "hupijiao", callbackPayload: {} });

    // 3) 个人 upgrade（orders.ts + applyUpgradeOrRefundTx: getPlan(..., client)）
    const oUp = h.addOrder({
      orderNo: "20261222-reent-up",
      userId: "50",
      provider: "hupijiao",
      amountCents: 20000n,
      credits: 60000n,
      kind: "upgrade",
      planCode: "ultra",
      fromPlanCode: "max",
      orgId: null,
      orgName: null,
      planSeats: null,
      expiresAt: new Date(now.getTime() + 900_000),
      createdAt: now,
    });
    await markOrderPaid({ orderNo: oUp.orderNo, expectedProvider: "hupijiao", callbackPayload: {} });
    assert.equal(h.userSubs.get("50")!.planCode, "ultra");

    // 4) 过期周期加量包 pack（creditPeriodBucketTx: getPlan(FREE_PLAN_CODE, client)）
    h.userSubs.get("50")!.periodEnd = new Date(Date.now() - 60_000);
    const oPack = h.addOrder({
      orderNo: "20261222-reent-pack",
      userId: "50",
      provider: "hupijiao",
      amountCents: 5000n,
      credits: 5000n,
      kind: "pack",
      planCode: "pack-50",
      fromPlanCode: null,
      orgId: null,
      orgName: null,
      planSeats: null,
      expiresAt: new Date(now.getTime() + 900_000),
      createdAt: now,
    });
    await markOrderPaid({ orderNo: oPack.orderNo, expectedProvider: "hupijiao", callbackPayload: {} });
    assert.equal(h.userSubs.get("50")!.planCode, "free");
    assert.equal(h.userSubs.get("50")!.periodCredits, 5300n);

    const stats = h.getStats();
    assert.equal(stats.poolDirectQueriesWhileInTx, 0, "事务内绝不可向连接池直接发查询");
    assert.equal(stats.maxConcurrentCheckouts, 1, "单连接池全程仅占 1 条连接");
    assert.equal(stats.checkedOutClients, 0, "所有连接均已归还");
  });

  test("09-07: 所有订阅/加量包/轮转写路径严格遵循 orgs → org_subscriptions → users → user_subscriptions", async () => {
    const h = createBillingHarness({ strictSingleConnection: true });
    h.addUser("60", 100n);
    h.addOrg("200", { credits: 0n, maxMembers: 10, createdBy: "60" });
    h.memberships.push({
      orgId: "200",
      userId: "60",
      orgRole: "owner",
      status: "active",
      billingEnabled: true,
      monthlyOrgBudget: null,
    });

    const rank: Record<string, number> = {
      orgs: 1,
      org_subscriptions: 2,
      users: 3,
      user_subscriptions: 4,
    };

    const assertMonotonic = (label: string, locks: string[]) => {
      const domainLocks = locks.filter((t) => t in rank);
      assert.ok(domainLocks.length >= 2, `${label}: expected >= 2 domain locks, got ${JSON.stringify(locks)}`);
      for (let i = 1; i < domainLocks.length; i += 1) {
        assert.ok(
          rank[domainLocks[i]] >= rank[domainLocks[i - 1]],
          `${label}: lock order violation ${domainLocks[i - 1]} -> ${domainLocks[i]} in ${JSON.stringify(domainLocks)}`,
        );
      }
    };

    // 1) grantSubscriptionTx
    await tx((c) =>
      grantSubscriptionTx(c, {
        userId: "60",
        planCode: "pro",
        grantCredits: 10000n,
        periodDays: 30,
      }),
    );
    assertMonotonic("grantSubscriptionTx", h.txLockSequences.at(-1)!);

    // 2) applySubscriptionOrRefundTx
    await tx((c) =>
      applySubscriptionOrRefundTx(c, {
        userId: "60",
        targetPlanCode: "max",
        targetTier: 3,
        grantCredits: 35000n,
        periodDays: 30,
        paidAmountCents: 29800n,
      }),
    );
    assertMonotonic("applySubscriptionOrRefundTx", h.txLockSequences.at(-1)!);

    // 3) applyUpgradeOrRefundTx
    await tx((c) =>
      applyUpgradeOrRefundTx(c, {
        userId: "60",
        targetPlanCode: "ultra",
        targetTier: 4,
        fromPlanCode: "max",
        grantCredits: 60000n,
        paidAmountCents: 20000n,
      }),
    );
    assertMonotonic("applyUpgradeOrRefundTx", h.txLockSequences.at(-1)!);

    // 4) creditPeriodBucketTx
    await tx((c) =>
      creditPeriodBucketTx(c, {
        userId: "60",
        amount: 5000n,
        memo: "pack",
      }),
    );
    assertMonotonic("creditPeriodBucketTx", h.txLockSequences.at(-1)!);

    // 5) rolloverExpiredSubscriptions
    h.userSubs.get("60")!.periodEnd = new Date(Date.now() - 60_000);
    const rolledUsers = await rolloverExpiredSubscriptions(50);
    assert.deepEqual(rolledUsers, [60n]);
    assertMonotonic("rolloverExpiredSubscriptions", h.txLockSequences.at(-1)!);

    // 6) addOrgSeatsTx + rolloverExpiredOrgSubscriptions
    h.orgSubs.set("200", {
      id: "5",
      orgId: "200",
      planCode: "org-pro",
      seats: 2,
      status: "active",
      periodStart: new Date(Date.now() - 60_000),
      periodEnd: new Date(Date.now() + 29 * 86_400_000),
      periodCredits: 20000n,
    });
    await tx((c) => addOrgSeatsTx(c, { orgId: "200", seats: 1, operatorUserId: "60" }));
    assertMonotonic("addOrgSeatsTx", h.txLockSequences.at(-1)!);

    h.orgSubs.get("200")!.periodEnd = new Date(Date.now() - 60_000);
    const rolledOrgs = await rolloverExpiredOrgSubscriptions(50);
    assert.deepEqual(rolledOrgs, [200n]);
    assert.equal(h.orgSubs.get("200")!.status, "expired");
    assert.equal(h.orgSubs.get("200")!.periodCredits, 0n);
    assertMonotonic("rolloverExpiredOrgSubscriptions", h.txLockSequences.at(-1)!);
  });
});
