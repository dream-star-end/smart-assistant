import { query, type QueryRunner } from "./queries.js";

export function normalizeSpendingUid(userId: bigint | number | string): string {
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

export interface BalanceBreakdown {
  /** 持久钱包（users.credits）。 */
  wallet: bigint;
  /** 当期套餐期内桶（无 active 订阅时 0）。 */
  period: bigint;
  /** 总可用（wallet + period）。 */
  total: bigint;
}

/**
 * 读总可用余额明细（无锁快照，仅用于展示/软预检）。
 * active 订阅的 period_credits + users.credits。
 */
export async function getBalanceBreakdown(
  userId: bigint | number | string,
  runner?: QueryRunner,
): Promise<BalanceBreakdown> {
  const uid = normalizeSpendingUid(userId);
  const r = await query<{ wallet: string; period: string }>(
    `SELECT u.credits::text AS wallet,
            COALESCE(us.period_credits, 0)::text AS period
       FROM users u
       LEFT JOIN user_subscriptions us
         ON us.user_id = u.id AND us.status = 'active' AND us.period_end > NOW()
      WHERE u.id = $1`,
    [uid],
    runner,
  );
  if (r.rows.length === 0) throw new TypeError(`user not found: ${uid}`);
  const wallet = BigInt(r.rows[0].wallet);
  const period = BigInt(r.rows[0].period);
  return { wallet, period, total: wallet + period };
}
