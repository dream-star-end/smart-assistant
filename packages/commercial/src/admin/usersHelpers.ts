export const USER_STATUSES = ["active", "banned", "deleting", "deleted"] as const;
export type UserStatus = (typeof USER_STATUSES)[number];
export const USER_ROLES = ["user", "admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export interface AdminUserRowView {
  id: string;
  email: string;
  email_verified: boolean;
  display_name: string | null;
  avatar_url: string | null;
  role: UserRole;
  credits: string;
  status: UserStatus;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** 注册时间窗口 chip(全部按 Asia/Shanghai 自然日切)。 */
export const REGISTERED_WITHIN_VALUES = ["today", "yesterday", "7d", "30d"] as const;
export type RegisteredWithin = (typeof REGISTERED_WITHIN_VALUES)[number];

/**
 * 漏斗状态 chip。语义:
 *   - unverified  : email_verified=FALSE
 *   - no_topup    : 从未充值过(credit_ledger reason=topup AND delta>0 NOT EXISTS)
 *   - no_request  : 从未发起过 LLM 请求(usage_records NOT EXISTS)
 *   - silent_24h  : 注册满 24h AND 既无充值又无请求
 *
 * 全部默认拼 deleted_at IS NULL —— 漏斗筛选只看活用户,删除状态不在新用户跟踪范围。
 */
export const FUNNEL_STATES = [
  "unverified",
  "no_topup",
  "no_request",
  "silent_24h",
] as const;
export type FunnelState = (typeof FUNNEL_STATES)[number];

export interface ListUsersInput {
  /** 可选:ILIKE 匹配 email(添加 `%` 前后)。 */
  q?: string;
  /** 可选:单值或数组。 */
  status?: UserStatus | UserStatus[];
  /** 默认 50,上限 200 */
  limit?: number;
  /** offset 分页(保留兼容,新路径建议走 cursor) */
  offset?: number;
  /**
   * cursor 分页(id DESC):传上一页最后一行的 id,返回 id < cursor 的行。
   * 优于 offset — 不会 scan 已跳过的行。与 q/status 兼容,cursor 仅影响排序位置。
   */
  cursor?: string;
  /** Phase B:注册时间窗口 chip,与 q/status 可叠加。 */
  registered_within?: RegisteredWithin;
  /** Phase B:漏斗状态 chip,与 q/status/registered_within 可叠加。 */
  funnel_state?: FunnelState;
}

export interface ListUsersResult {
  rows: AdminUserRowView[];
  /** cursor 模式下:若本页满页,给出下页 cursor(最后一行 id);否则 null 表示到底。 */
  next_cursor: string | null;
}

/** R2 新增:list 行 + 运营关心的"动态"字段。 */
export interface AdminUserWithStatsRowView extends AdminUserRowView {
  /** 今日请求数(usage_records since date_trunc('day', NOW())) */
  today_requests: number;
  /** 今日错误请求数(status != 'success') */
  today_errors: number;
  /** 累计充值(cents,SUM(delta) WHERE reason='topup' AND delta > 0)  */
  total_topup_cents: string;
  /** 最近一次 usage_records.created_at(ISO string) ,null 表示从未调用过 */
  last_active_at: string | null;
  /** 当前活跃容器数(v3 state='active' + v2 status='running')。0 = 灰显不可点。 */
  containers_active: number;
}

export interface ListUsersWithStatsResult {
  rows: AdminUserWithStatsRowView[];
  next_cursor: string | null;
}

/** 允许的 status 值白名单,避免任意字符串被发进 SQL。 */
export function assertStatus(s: string): asserts s is UserStatus {
  if (!(USER_STATUSES as readonly string[]).includes(s)) {
    throw new RangeError("invalid_status");
  }
}

/**
 * bigint-string 强校验:正则只把住"全数字 + 无前导 0 + 长度 ≤ 20",但 20 位可能
 * 越过 PG `bigint` 上限 (9223372036854775807)。R2 Codex M4:否则 DB 会抛 22003
 * numeric_value_out_of_range → HTTP 500。这里加 BigInt 上界,失败抛 RangeError
 * 让 handler 翻成 400 VALIDATION。
 */
const PG_BIGINT_MAX = 9223372036854775807n;
export function isValidBigintString(s: string): boolean {
  if (!/^[1-9][0-9]{0,19}$/.test(s)) return false;
  try {
    return BigInt(s) <= PG_BIGINT_MAX;
  } catch {
    return false;
  }
}
