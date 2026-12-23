/**
 * T-22 — 流水 + 余额(事务)。
 *
 * 原子操作走 `tx()`:
 *   - adminAdjust(user, delta, memo, admin)    可正可负,同时写 admin_audit
 *
 * (旧 debit/credit/getBalance 已删除:生产扣费统一收口 billing/spend.ts 的
 *  spendTwoBucket;本模块仅剩 adminAdjust 写路径 + listLedger 读路径。)
 *
 * Invariants:
 *   - **BIGINT / BigInt 贯穿**。pg driver 把 BIGINT 按 string 返回,我们在边界一次性转 bigint,
 *     绝不经 Number。`amount` / `delta` 必须是 bigint。
 *   - `SELECT credits FROM users WHERE id=$1 FOR UPDATE` —— 行锁直到事务结束,
 *     保证并发场景下余额读 → 校验 → UPDATE 的原子性。NOWAIT 会导致第二个事务
 *     立即失败,默认行为(阻塞等待)才能让"10 个并发 debit,5 个成功 5 个失败
 *     (ERR_INSUFFICIENT_CREDITS)"的语义成立。
 *   - ledger.balance_after 写的是"扣/加之后"的真实余额(users.credits 更新后那一份),
 *     不是"扣之前"或"当前 read 的"。consumer-side 审计时可单调校验。
 *   - credit_ledger RULE 禁了 UPDATE/DELETE:这里只做 INSERT,禁止任何 update 路径(测试里也验)。
 *   - adminAdjust.delta 必须 ≠ 0,但允许正负。
 *     (delta=0 既没意义也会让 audit trail 出噪声,直接拒)
 *   - reason 必须在 schema 的 CHECK 白名单里;类型系统 + DB CHECK 双保险。
 *
 * 错误模型:
 *   - 不走 HttpError —— 本模块是 billing 核心,可能在 chat/agent 两个上游使用,
 *     上游自己决定状态码。这里只抛 `InsufficientCreditsError`(名字暴露 code),
 *     调用方捕获后映射到 402/403/etc.
 *   - 非法入参(负数 / 越界 / reason 不在白名单)抛 TypeError — 这是调用方 bug。
 */

import type { PoolClient } from "pg";
import { tx, query as rootQuery, type QueryRunner } from "../db/queries.js";
import { writeAdminAudit } from "../admin/audit.js";

/** credit_ledger.reason 的 CHECK 白名单,和 0002 / 0077 / 0096 / 0131 / 0319 迁移保持同步。 */
export const LEDGER_REASONS = [
  "topup",
  "chat",
  "agent_chat",
  "agent_subscription",
  "refund",
  "admin_adjust",
  "promotion",
  "minimax_media",
  "image_generation",
  // 0096 双钱包订阅：subscription=期内桶发放, subscription_expire=轮转清零(负), pack=加量包进期内桶。
  "subscription",
  "subscription_expire",
  "pack",
  // 0319 (OCV5-574): Muse image/video job charged on success.
  "muse_media",
  // 0324: Media Studio compose/music charges.
  "media_studio",
  // 20261209141000 (OCV5-1172): 0% unidirectional transfer from creator site earnings (Pool B) into wallet credits (Pool A).
  "site_earnings_transfer",
  // 20261211125513 (OCV5-1206): Google Flow image/video job charged on success (1 Flow credit = 10 platform credits; image = 10).
  "flow_media",
] as const;
export type LedgerReason = (typeof LEDGER_REASONS)[number];

/**
 * credit_ledger.bucket 的 CHECK 白名单（与 0096 / 0112 / 0115 迁移的 DB CHECK 单一权威对齐）：
 *   - wallet     = users.credits 持久钱包
 *   - period     = 套餐期内桶（0096）
 *   - org_wallet = 组织钱包（0112 企业版 P3.1，balance_after=org 扣/加后 orgs.credits）
 *   - org_period = 组织席位订阅期内池（0115 企业版 P3.1 二期，balance_after=org 期内池扣/加后值）
 */
export const LEDGER_BUCKETS = ["wallet", "period", "org_wallet", "org_period"] as const;
export type LedgerBucket = (typeof LEDGER_BUCKETS)[number];

export interface LedgerRef {
  /** e.g. 'usage_record' | 'order' | 'agent_sub' | 'refund' | null */
  type?: string | null;
  /** 对应外部系统的主键 / 订单号;长度不限但建议 < 64。 */
  id?: string | null;
}

export interface DebitResult {
  /** 写入 credit_ledger 后返回的自增主键,下游 usage_records.ledger_id 用它。 */
  ledger_id: bigint;
  /** 扣/加后 users.credits 的真实值(和 ledger.balance_after 一致)。 */
  balance_after: bigint;
}

/** 扣费失败专用错误:余额不足。code 固定 ERR_INSUFFICIENT_CREDITS。 */
export class InsufficientCreditsError extends Error {
  readonly code = "ERR_INSUFFICIENT_CREDITS" as const;
  /** 当前可用余额(事务内读到的值)。 */
  readonly balance: bigint;
  /** 本次想扣的值。 */
  readonly required: bigint;
  /** 差额(required - balance),方便前端直接展示 "还差 X 积分"。 */
  readonly shortfall: bigint;
  constructor(balance: bigint, required: bigint) {
    super(`insufficient credits: balance=${balance} required=${required}`);
    this.name = "InsufficientCreditsError";
    this.balance = balance;
    this.required = required;
    this.shortfall = required - balance;
  }
}

function normalizeUserId(userId: bigint | number | string): string {
  // users.id 是 BIGINT,pg driver 以 string 返回 —— 我们也保留 string 存储式传递,
  // 这样 $1 绑定对 pg 来说是最直观的(不用 cast)。bigint 入参转 string 保持一致。
  if (typeof userId === "bigint") return userId.toString();
  if (typeof userId === "number") {
    if (!Number.isInteger(userId) || userId <= 0) {
      throw new TypeError(`user_id must be positive integer, got ${userId}`);
    }
    return String(userId);
  }
  if (!/^\d+$/.test(userId)) throw new TypeError(`user_id must be decimal digits, got ${userId}`);
  return userId;
}

function assertNonZero(name: string, v: bigint): void {
  if (v === 0n) throw new TypeError(`${name} must be != 0`);
}

export interface AdminAdjustResult extends DebitResult {
  /** 写入 admin_audit 的主键,方便排查。 */
  audit_id: bigint;
}

/**
 * 管理员手工调整积分(可正可负)。同事务内写 admin_audit。
 *
 * 规则:
 *   - delta != 0(0 没意义,直接拒)
 *   - delta < 0 且余额不足 → InsufficientCreditsError(同 debit)
 *   - memo 必传、非空(审计合规硬要求)
 *   - admin_id 必须存在 users 表且 role='admin' —— 这里不校验 role(上游路由层已过 isAdmin),
 *     但 FK(users.id)由 admin_audit 的外键保证存在
 */
export async function adminAdjust(
  userId: bigint | number | string,
  delta: bigint,
  memo: string,
  adminId: bigint | number | string,
  ref: LedgerRef = {},
  ip: string | null = null,
  userAgent: string | null = null,
): Promise<AdminAdjustResult> {
  assertNonZero("delta", delta);
  if (!memo || memo.trim().length === 0) {
    throw new TypeError("adminAdjust: memo is required (non-empty)");
  }
  const uid = normalizeUserId(userId);
  const aid = normalizeUserId(adminId);

  return tx(async (client) => {
    const before = await client.query<{ credits: string }>(
      "SELECT credits::text AS credits FROM users WHERE id = $1 FOR UPDATE",
      [uid],
    );
    if (before.rows.length === 0) {
      throw new TypeError(`user not found: ${uid}`);
    }
    const balance = BigInt(before.rows[0].credits);
    const newBalance = balance + delta;
    if (newBalance < 0n) {
      // 负调整不能把余额打成负数 —— 语义上等同"余额不足以扣"
      throw new InsufficientCreditsError(balance, -delta);
    }
    await client.query(
      "UPDATE users SET credits = $1 WHERE id = $2",
      [newBalance.toString(), uid],
    );
    const ledgerRow = await client.query<{ id: string }>(
      `INSERT INTO credit_ledger
        (user_id, delta, balance_after, reason, ref_type, ref_id, memo)
       VALUES ($1, $2, $3, 'admin_adjust', $4, $5, $6)
       RETURNING id::text AS id`,
      [
        uid,
        delta.toString(),
        newBalance.toString(),
        ref.type ?? null,
        ref.id ?? null,
        memo,
      ],
    );
    const ledgerId = BigInt(ledgerRow.rows[0].id);

    // admin_audit: before / after 只存受影响的 credits 字段 —— 完整 user 快照太大,
    // 且审计目的是 "看这次调整改了什么",credits 前后值已足够复核。
    // 整改批:此前是裸 INSERT(绕过统一写入口 → 写失败没有 critical 告警,与其它
    // 路径行为不一致);收口 writeAdminAudit(同事务 client,fail-closed 语义不变)。
    const auditId = await writeAdminAudit(client, {
      adminId: aid,
      action: "user.credits.adjust",
      target: `user:${uid}`,
      before: { credits: balance.toString() },
      after: {
        credits: newBalance.toString(),
        delta: delta.toString(),
        memo,
        ledger_id: ledgerId.toString(),
      },
      ip,
      userAgent,
    });
    return {
      ledger_id: ledgerId,
      balance_after: newBalance,
      audit_id: auditId,
    };
  });
}

// ----------- 读路径辅助(不在事务里,只读当前快照) -----------

/**
 * 读用户的 ledger 流水(按时间倒序)。分页参数 limit + created_before。
 * 仅用于前端 "账户" 页;无锁读。
 */
export interface LedgerRow {
  id: bigint;
  user_id: bigint;
  delta: bigint;
  balance_after: bigint;
  reason: LedgerReason;
  ref_type: string | null;
  ref_id: string | null;
  memo: string | null;
  created_at: Date;
}

export async function listLedger(
  userId: bigint | number | string,
  opts: { limit?: number; before?: Date } = {},
): Promise<LedgerRow[]> {
  const uid = normalizeUserId(userId);
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const before = opts.before ?? null;
  // 注意:这里按 `id DESC`(而不是 created_at DESC)。原因:
  //   created_at = transaction_timestamp(),是 tx BEGIN 时的时间,不是 INSERT 时间。
  //   在并发场景下,先 BEGIN 后拿锁 commit 的 tx 反而会有更早的 created_at,排序会错。
  //   id 是 BIGSERIAL,在 FOR UPDATE 串行化前提下严格跟 commit 顺序一致。
  // created_at 依然保留给"用户感知时间"展示,但不用它排序。
  // ORDER BY 用 qualified `cl.id`:`SELECT id::text AS id` 让 PG 优先 SELECT alias
  // 排序 → text 字典序("9" > "57")。`cl.id` 强制走 source bigint。
  // cursor 仍用 `created_at < $2`(沿用 API 合约,不改分页语义)。
  const sql = before
    ? `SELECT cl.id::text AS id, cl.user_id::text AS user_id, cl.delta::text AS delta,
              cl.balance_after::text AS balance_after, cl.reason, cl.ref_type, cl.ref_id, cl.memo, cl.created_at
         FROM credit_ledger cl
        WHERE cl.user_id = $1 AND cl.created_at < $2
        ORDER BY cl.id DESC
        LIMIT $3`
    : `SELECT cl.id::text AS id, cl.user_id::text AS user_id, cl.delta::text AS delta,
              cl.balance_after::text AS balance_after, cl.reason, cl.ref_type, cl.ref_id, cl.memo, cl.created_at
         FROM credit_ledger cl
        WHERE cl.user_id = $1
        ORDER BY cl.id DESC
        LIMIT $2`;
  const params: unknown[] = before ? [uid, before, limit] : [uid, limit];
  const r = await rootQuery<{
    id: string; user_id: string; delta: string; balance_after: string;
    reason: string; ref_type: string | null; ref_id: string | null;
    memo: string | null; created_at: Date;
  }>(sql, params);
  return r.rows.map((row) => ({
    id: BigInt(row.id),
    user_id: BigInt(row.user_id),
    delta: BigInt(row.delta),
    balance_after: BigInt(row.balance_after),
    reason: row.reason as LedgerReason,
    ref_type: row.ref_type,
    ref_id: row.ref_id,
    memo: row.memo,
    created_at: row.created_at,
  }));
}

/**
 * OCV5-1172 — 创作者站点收益（池 B）0% 手续费单向不可逆转入算力钱包（池 A: users.credits）。
 *
 * 必须由调用方在已开启的事务内调用，且严格遵循锁顺序：
 *   1) 调用方先锁 `site_creator_accounts FOR UPDATE` 并扣减 `available_cents`；
 *   2) 本函数再锁 `users FOR UPDATE` 并累加 `users.credits`；
 *   3) append-only 写入 `credit_ledger`（`bucket='wallet', reason='site_earnings_transfer'`）。
 */
export async function creditWalletFromSiteEarningsTx(
  client: PoolClient,
  userId: bigint | number | string,
  credits: bigint,
  refId: string,
  memo?: string | null,
): Promise<DebitResult> {
  if (credits <= 0n) {
    throw new TypeError(`creditWalletFromSiteEarningsTx: credits must be > 0, got ${credits}`);
  }
  if (!refId || refId.trim().length === 0) {
    throw new TypeError("creditWalletFromSiteEarningsTx: refId is required");
  }
  const uid = normalizeUserId(userId);
  const before = await client.query<{ credits: string }>(
    "SELECT credits::text AS credits FROM users WHERE id = $1 FOR UPDATE",
    [uid],
  );
  if (before.rows.length === 0) {
    throw new TypeError(`user not found: ${uid}`);
  }
  const balance = BigInt(before.rows[0].credits);
  const newBalance = balance + credits;
  await client.query(
    "UPDATE users SET credits = $1 WHERE id = $2",
    [newBalance.toString(), uid],
  );
  const ledgerRow = await client.query<{ id: string }>(
    `INSERT INTO credit_ledger
      (user_id, delta, balance_after, reason, bucket, ref_type, ref_id, memo)
     VALUES ($1, $2, $3, 'site_earnings_transfer', 'wallet', 'site_earnings_transfer', $4, $5)
     RETURNING id::text AS id`,
    [
      uid,
      credits.toString(),
      newBalance.toString(),
      refId.trim(),
      memo?.trim() || "站点收益单向转入算力钱包（0% 手续费）",
    ],
  );
  return {
    ledger_id: BigInt(ledgerRow.rows[0].id),
    balance_after: newBalance,
  };
}

export class AdminAdjustUserNotFoundError extends Error {
  readonly code = "ERR_USER_NOT_FOUND" as const;
  constructor(userId: string) {
    super(`user not found: ${userId}`);
    this.name = "AdminAdjustUserNotFoundError";
  }
}

export class AdminAdjustUserUnavailableError extends Error {
  readonly code = "ERR_USER_UNAVAILABLE" as const;
  constructor(userId: string, status: string) {
    super(`user ${userId} status ${status} cannot be adjusted`);
    this.name = "AdminAdjustUserUnavailableError";
  }
}

export interface AdminAdjustTxResult {
  balance_before: bigint;
  balance_after: bigint;
  ledger_id: string;
}

/**
 * 管理员在外部已开启事务（如 withPgActionReceipt）内原子调整用户积分余额并追加流水。
 * 保持与 adminAdjust 相同的锁序、余额非负不变量与 credit_ledger append-only 约束，
 * 将所有 billing 表写操作收口于 billing 单一权威模块（R3-billing-sql）。
 */
export async function adminAdjustCreditsInTx(
  runner: QueryRunner,
  input: {
    userId: bigint | number | string;
    delta: bigint;
    memo: string;
    refType?: string | null;
    refId?: string | null;
  },
): Promise<AdminAdjustTxResult> {
  assertNonZero("delta", input.delta);
  if (!input.memo || input.memo.trim().length === 0) {
    throw new TypeError("adminAdjustCreditsInTx: memo is required (non-empty)");
  }
  const uid = normalizeUserId(input.userId);
  const cur = (
    await rootQuery<{ status: string; credits: string }>(
      "SELECT status, credits::text AS credits FROM users WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE",
      [uid],
      runner,
    )
  ).rows[0];
  if (!cur) throw new AdminAdjustUserNotFoundError(uid);
  if (cur.status === "deleting" || cur.status === "deleted") {
    throw new AdminAdjustUserUnavailableError(uid, cur.status);
  }
  const balance = BigInt(String(cur.credits));
  const next = balance + input.delta;
  if (next < 0n) {
    throw new InsufficientCreditsError(balance, -input.delta);
  }
  await rootQuery(
    "UPDATE users SET credits = $1 WHERE id = $2::bigint",
    [next.toString(), uid],
    runner,
  );
  const ledger = (
    await rootQuery<{ id: string }>(
      `INSERT INTO credit_ledger (user_id, delta, balance_after, reason, ref_type, ref_id, memo)
       VALUES ($1::bigint, $2, $3, 'admin_adjust', $4, $5, $6) RETURNING id::text AS id`,
      [
        uid,
        input.delta.toString(),
        next.toString(),
        input.refType ?? null,
        input.refId ?? null,
        input.memo,
      ],
      runner,
    )
  ).rows[0];
  return {
    balance_before: balance,
    balance_after: next,
    ledger_id: String(ledger?.id ?? ""),
  };
}

// 内部辅助(暂未导出给外部,保留给 T-23 预检里直接在事务内 lock + debit)
export type TxClient = PoolClient;
