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
