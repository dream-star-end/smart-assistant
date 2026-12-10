/** /api/me 注入的 org 归属摘要(handleMe LEFT JOIN)。org suspended 仍返回(带 status)。 */
export type OrgRole = "owner" | "admin" | "member";
export type OrgStatus = "active" | "suspended" | "deleting" | "deleted";
export type OrgMembershipBrief = {
  id: string;
  name: string;
  role: OrgRole;
  status: OrgStatus;
  billing_enabled: boolean;
  /** 财务委派(三期 P3.1):owner 授予后可执行组织计费写操作(充值/订阅/加席/发票)。缺省 false。 */
  billing_delegate?: boolean;
};

// ─── 企业版(P3.1)org 自助后台 ─────────────────────────────────────────────
// 全部大数(credits / tokens / amount_cents)一律字符串,组件层禁止 Number() 化。
// org 由服务端从 caller membership 推导,前端任何请求**不带** org_id。

/** GET /api/org 概要(队长/管理员 + 成员均可读)。 */
export type OrgSummary = {
  id: string;
  name: string;
  status: OrgStatus;
  role: OrgRole;
  billing_enabled: boolean;
  member_count: number;
  max_members: number;
  /** 组织钱包余额(积分,字符串大数)。 */
  credits: string;
};

/** 成员(GET /api/org/members)。 */
export type OrgMember = {
  user_id: string;
  email: string;
  display_name: string | null;
  org_role: OrgRole;
  status: "active" | "suspended";
  billing_enabled: boolean;
  /** 财务委派标志(三期):仅 owner 可授予/回收。 */
  billing_delegate: boolean;
  /** 月度组织用量限额(积分,字符串大数;null=不限)。admin 可改。 */
  monthly_org_budget: string | null;
  /** 本月(Asia/Shanghai 自然月)该成员消耗的组织资金(积分,字符串大数)。 */
  month_org_spent: string;
  user_status: string;
  invited_by: string | null;
  joined_at: string;
};

/** 邀请(GET /api/org/invitations)。 */
export type OrgInvitation = {
  id: string;
  email: string;
  org_role: OrgRole;
  status: "pending" | "accepted" | "revoked" | "expired";
  invited_by: string | null;
  expires_at: string;
  accepted_at: string | null;
  revoked_at: string | null;
  created_at: string;
};

// ─── 报表(GET /api/org/usage?window=24h|7d|30d) ────────────────────────────
export type OrgUsageWindow = "24h" | "7d" | "30d";

/** 四项 token + 请求数 + 扣费(全部字符串大数)。 */
export type OrgUsageTotals = {
  requests: string;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
  credits: string;
};

export type OrgMemberUsage = OrgUsageTotals & {
  user_id: string;
  email: string;
  display_name: string | null;
};

export type OrgModelUsage = OrgUsageTotals & { model: string };

export type OrgUsageTrendPoint = { bucket: string; requests: string; credits: string };

export type OrgUsageReport = {
  window: OrgUsageWindow;
  summary: OrgUsageTotals;
  members: OrgMemberUsage[];
  models: OrgModelUsage[];
  trend: OrgUsageTrendPoint[];
};

// ─── 发票(GET/PUT /api/org/invoice-profile · GET/POST /api/org/invoices) ────
export type OrgInvoiceProfile = {
  org_id: string;
  title: string;
  tax_id: string | null;
  address: string | null;
  email: string | null;
  updated_by: string | null;
  updated_at: string;
};

export type OrgInvoiceProfileInput = {
  title: string;
  tax_id?: string | null;
  address?: string | null;
  email?: string | null;
};

export type OrgInvoiceRequest = {
  id: string;
  org_id: string;
  order_ids: string[];
  amount_cents: string;
  profile_snapshot: {
    title?: string;
    tax_id?: string | null;
    address?: string | null;
    email?: string | null;
  };
  status: "pending" | "issued" | "rejected";
  requested_by: string | null;
  admin_note: string | null;
  processed_by: string | null;
  processed_at: string | null;
  created_at: string;
};

// ─── 计费(批次 B 契约,前端只调用)────────────────────────────────────────
// POST /api/org/topup {amount_cents} → {ok,data:{order_no,qrcode_url,mobile_url}};
// GET /api/org/balance → {credits};
// GET /api/org/orders(keyset)。前端按此契约调用,字段名以方案 §3 为准。
export type OrgTopupResult = {
  orderNo: string;
  qr: string;
  mobileUrl: string | null;
  amountCents?: string;
};
export type OrgOrder = {
  order_no: string;
  status: string;
  amount_cents: string;
  credits: string;
  created_at: string;
  paid_at: string | null;
};
export type OrgLedgerRow = {
  id: string;
  delta: string;
  balance_after: string;
  reason: string;
  memo: string | null;
  created_at: string;
};

// ─── 技能(批次 C 契约,前端只调用)────────────────────────────────────────
// GET /api/org/skills → {installed[], available[]};POST /api/org/skills/install {slug};
// DELETE /api/org/skills/:slug。
export type OrgSkill = {
  slug: string;
  name: string;
  summary?: string | null;
  version?: string | null;
  installed_by?: string | null;
  installed_at?: string | null;
};
export type OrgSkillsResponse = { installed: OrgSkill[]; available: OrgSkill[] };

// ─── 席位订阅(二期 P3.1;批次 F 契约,前端 api.ts 做适配层)─────────────────────
// 单一 plans 权威(subscription_plans scope='org')。字段名以 F 实际为准 —— api.ts
// 的 normalizeOrgPlan / normalizeOrgSubscription 做容错适配,UI 只吃这里的归一化类型。
// 大数(每席价分 / 每席积分 / 期内池)一律字符串,组件层禁止 Number() 化。

/** 企业套餐档(GET /api/org/plans · GET /api/org/subscription.plans;无 org 也可读)。 */
export type OrgPlan = {
  code: string;
  name: string;
  /** 每席/月价格(分,字符串大数)。 */
  seatPriceCents: string;
  /** 每席入池积分(字符串大数)。 */
  perSeatCredits: string;
  /** 档位最低席位数。 */
  minSeats: number;
  /** 计费周期天数。 */
  periodDays: number;
};

/** 当前 org 订阅(GET /api/org/subscription.subscription;无订阅 → null)。 */
export type OrgSubscriptionView = {
  planCode: string;
  /** 展示名:后端 subscription 不含 plan_name 时回落 code,UI 优先用 plans 列表里的名。 */
  planName: string;
  /** 订阅状态(active / expired;到期 sweeper 置 expired 并清空期内池)。 */
  status: string;
  seats: number;
  periodStart: string;
  periodEnd: string;
  /** 期内池当前余额(字符串大数)。 */
  periodCredits: string;
} | null;

/** GET /api/org/subscription 响应:当前订阅 + 可选档列表。 */
export type OrgSubscriptionInfo = {
  subscription: OrgSubscriptionView;
  plans: OrgPlan[];
};

/** 席位订单下单结果(provision/subscribe/seats 统一形):{order_no, qrcode_url, mobile_url}。
 *  到账判定复用 GET /api/payment/orders/:order_no(api.getOrder,status→'paid')。 */
export type OrgPayResult = {
  orderNo: string;
  qr: string;
  mobileUrl: string | null;
  amountCents?: string;
};
