/** Shared read side of the member spend fence. The caller supplies the transaction;
 * both settlement and pre-check therefore use identical membership and month rules. */
import { query, type QueryRunner } from "./queries.js";

/** settle 解析出的 org 计费上下文。null = 成员不在任何 active org(纯个人计费)。 */
export interface OrgBillingContext {
  /** 成员当前 active org 的 id(BIGINT ::text)。 */
  orgId: string;
  /**
   * 该成员是否花 org 钱包(org_memberships.billing_enabled)。
   *   - true  → spendTwoBucket 传 orgId,org 钱包为第 0 优先桶
   *   - false → 仍打戳 usage_records.org_id(org 语境),但个人桶付费(不传 orgId)
   */
  billingEnabled: boolean;
  /**
   * 成员月度 org 预算(§17.4,org_memberships.monthly_org_budget)。NULL=不限。
   * billingEnabled=true 时随 orgId 一并传入 spendTwoBucket:org 桶可用额钳到
   * min(org 资金, max(0, budget - 本自然月已用))。billingEnabled=false 时不参与
   * org 扣费,预算无意义(不传)。
   */
  monthlyOrgBudget: bigint | null;
}

/**
 * 解析成员在 settle 那一刻的 org 归属上下文。**tx 内、锁前**一次索引点查
 * (idx_org_memberships_user + orgs PK)。成员非 active / org 非 active → null(纯个人计费)。
 *
 * 已知并接受的竞态语义:本读不加行锁,settle 期间管理员并发改 billing_enabled/移除成员,
 * 该 turn 仍按解析时刻的归属计费(turn 边界内的毫秒窗口)。锁 membership 行会给
 * 扣费热路径引入与成员管理事务的锁交叉,收益(一个 turn 的归属精度)不值代价——
 * 权威裁决记录于方案文档 + Codex 审计 P1b。
 *
 * @param runner tx 内的 PoolClient(settle 收口传自己的事务 client),或 Pool(独立解析)。
 */
export async function resolveOrgBillingContext(
  runner: QueryRunner,
  userId: bigint | number | string,
): Promise<OrgBillingContext | null> {
  const r = await query<{
    org_id: string;
    billing_enabled: boolean;
    monthly_org_budget: string | null;
  }>(
    `SELECT m.org_id::text AS org_id, m.billing_enabled,
            m.monthly_org_budget::text AS monthly_org_budget
       FROM org_memberships m
       JOIN orgs o ON o.id = m.org_id
      WHERE m.user_id = $1::bigint AND m.status = 'active' AND o.status = 'active'
      LIMIT 1`,
    [String(userId)],
    runner,
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    orgId: row.org_id,
    billingEnabled: row.billing_enabled,
    monthlyOrgBudget: row.monthly_org_budget === null ? null : BigInt(row.monthly_org_budget),
  };
}

// ─── 成员月度 org 支出口径(单一权威)────────────────────────────────────
//
// spendTwoBucket 预算钳制(§17.4)与 listMembers 的 month_org_spent 展示共用**同一 SUM
// 口径**(方案:抽公共函数进 db/orgBillingReads.ts,两处一个权威,防口径漂移)。口径 =
// 该成员该 org 本自然月(Asia/Shanghai)从 org 两桶(org_period+org_wallet)花掉的额度
// = credit_ledger 负 delta 之和(只计支出;topup/续费/调额的正 delta 不计)。
// 时区手法抄 admin/stats.ts:101-106:date_trunc('month', NOW() AT TIME ZONE 'Asia/Shanghai')
// 得 +08:00 墙上时钟的月初(naive),再 AT TIME ZONE 'Asia/Shanghai' 转回 timestamptz 与
// created_at 类型对齐。命中 0118 partial index idx_cl_org_user_time。

/** 自然月(Asia/Shanghai)起点的 timestamptz 下界表达式。 */
const ORG_MONTH_START = `(date_trunc('month', NOW() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')`;

/**
 * org 两桶消费过滤(负 delta = 真实消费;正 delta = 充值/发放/退款,不计)+ 本自然月窗口。
 * 排除非消费性负流水(09-05):
 *   - 'subscription_expire': 续费/到期轮转清零旧 org_period 池(经办人为 owner/财务委派,非其个人消费);
 *   - 'admin_adjust': 管理员调减 org_wallet 余额(非成员消费)。
 */
const ORG_MONTH_SPEND_FILTER = `cl.bucket IN ('org_period', 'org_wallet') AND cl.delta < 0
  AND cl.reason NOT IN ('subscription_expire', 'admin_adjust')
  AND cl.created_at >= ${ORG_MONTH_START}`;

/**
 * 单成员本自然月 org 支出(spendTwoBucket 预算钳制 / getOrgSpendableForUser 预检共用)。
 * 返回 >= 0 的 bigint(无支出 → 0n)。
 */
export async function sumMemberOrgMonthSpend(
  runner: QueryRunner | undefined,
  orgId: string | bigint,
  userId: bigint | number | string,
): Promise<bigint> {
  const r = await query<{ spent: string }>(
    `SELECT COALESCE(SUM(-cl.delta), 0)::text AS spent
       FROM credit_ledger cl
      WHERE cl.org_id = $1::bigint AND cl.user_id = $2::bigint
        AND ${ORG_MONTH_SPEND_FILTER}`,
    [String(orgId), String(userId)],
    runner,
  );
  return BigInt(r.rows[0]?.spent ?? "0");
}

/**
 * 某 org 全体成员本自然月 org 支出映射(listMembers 展示用,一次 GROUP BY)。
 * 与 sumMemberOrgMonthSpend 共用 ORG_MONTH_SPEND_FILTER(单一口径)。无支出的成员不在 map 中
 * (调用方缺省 0n)。
 */
export async function mapOrgMonthSpendByMember(
  orgId: string | bigint,
  runner?: QueryRunner,
): Promise<Map<string, bigint>> {
  const r = await query<{ user_id: string; spent: string }>(
    `SELECT cl.user_id::text AS user_id, COALESCE(SUM(-cl.delta), 0)::text AS spent
       FROM credit_ledger cl
      WHERE cl.org_id = $1::bigint AND ${ORG_MONTH_SPEND_FILTER}
      GROUP BY cl.user_id`,
    [String(orgId)],
    runner,
  );
  const m = new Map<string, bigint>();
  for (const row of r.rows) m.set(row.user_id, BigInt(row.spent));
  return m;
}

/**
 * 成员可动用的 org 桶总额(preCheck 预检门用,poolside 只读)= org 期内池(0115 席位订阅)
 * + org 钱包(0112),并按成员月度预算(0118 monthly_org_budget)钳制(09-01)。
 *
 * 语义与 resolveOrgBillingContext + spendTwoBucket 的 org 桶参与条件**成对严格一致**
 * (一期审计教训:预检口径与扣费参与条件必须同增同减,否则错账/误拒):
 *   - 成员 active + billing_enabled + org active → org 桶参与;
 *   - org 期内池仅计入 active + 未过期(period_end>NOW())的 org 订阅(与 spend 0b 谓词同款,
 *     过期未轮转不计,防"到期后预检放行但扣费落不到 org 期内池");
 *   - 若成员设置了 monthly_org_budget(非 null),钳制为
 *     `min(orgTwoPools, max(0n, monthlyBudget - memberSpentThisMonth))`,未限额保留原值;
 *   - 否则 0n(org 桶不参与该成员付费)。
 */
export async function getOrgSpendableForUser(
  userId: bigint | number | string,
  runner?: QueryRunner,
): Promise<bigint> {
  const r = await query<{
    spendable: string;
    org_id: string;
    monthly_org_budget: string | null;
  }>(
    `SELECT (o.credits + COALESCE(os.period_credits, 0))::text AS spendable,
            m.org_id::text AS org_id,
            m.monthly_org_budget::text AS monthly_org_budget
       FROM org_memberships m
       JOIN orgs o ON o.id = m.org_id
       LEFT JOIN org_subscriptions os
         ON os.org_id = o.id AND os.status = 'active' AND os.period_end > NOW()
      WHERE m.user_id = $1::bigint AND m.status = 'active' AND m.billing_enabled
        AND o.status = 'active'
      LIMIT 1`,
    [String(userId)],
    runner,
  );
  const row = r.rows[0];
  if (!row) return 0n;
  const orgTwoPools = BigInt(row.spendable);
  if (row.monthly_org_budget == null) return orgTwoPools;
  const monthlyBudget = BigInt(row.monthly_org_budget);
  if (monthlyBudget <= 0n || orgTwoPools <= 0n) return 0n;
  const memberSpentThisMonth = await sumMemberOrgMonthSpend(runner, row.org_id, userId);
  const remaining = monthlyBudget > memberSpentThisMonth ? monthlyBudget - memberSpentThisMonth : 0n;
  return orgTwoPools < remaining ? orgTwoPools : remaining;
}
