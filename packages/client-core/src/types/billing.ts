// P3.5 计费/账单中心已接入真实 v5 契约：余额走 /api/me 的 credits（字符串大数），
// 账单流水走 /api/me/usage 的 credit_ledger（keyset 分页），充值走 /api/payment/*。
// 旧的本地 Billing/BillingLedgerEntry（分为单位、number）已废弃删除——计费 surface
// 全程消费下方 v5 wire 类型，绝不再数值化大数。

/** agent_subscriptions.status（后端权威：commercial/src/agent/subscriptions.ts）。 */
export type AgentSubscriptionStatus = "active" | "expired" | "canceled" | "suspended";

/** agent_containers.status（后端权威：commercial/src/agent/subscriptions.ts）。 */
export type AgentContainerStatus = "provisioning" | "running" | "stopped" | "removed" | "error";

/** Agent 订阅/容器状态（GET /api/agent/status）。 */
export type AgentStatus = {
  /** false = 系统未开 agent 运行时；true + subscription=null = 用户未订阅。 */
  runtimeReady: boolean;
  /**
   * true = 按需容器模型(v5 ccb 单底座):无 legacy 订阅,容器随 user-chat-bridge WS 连接
   * ensureRunning 起、按 turn 计费。前端跳过订阅 gate 直连 WS,冷启由 useChatSocket 4503 重试处理。
   */
  ondemand: boolean;
  subscription: {
    id: string;
    plan: string;
    status: AgentSubscriptionStatus | string;
    startAt: string;
    endAt: string;
    autoRenew: boolean;
    lastRenewedAt: string | null;
  } | null;
  container: {
    id: string;
    subscriptionId: string | null;
    dockerId: string | null;
    dockerName: string | null;
    image: string | null;
    status: AgentContainerStatus | string;
    lastStartedAt: string | null;
    lastStoppedAt: string | null;
    volumeGcAt: string | null;
    lastError: string | null;
  } | null;
};

/**
 * Agent 开通受理（POST /api/agent/open，202 provisioning）。
 * 402（余额不足，issues 带 shortfall）/ 409（已订阅，issues 带 subscription_id+end_at）
 * 经 ApiError 抛出，调用方按 status 分支。balanceAfter 为字符串大数，勿数值化。
 */
export type AgentOpenResult = {
  subscriptionId: string;
  containerId: string;
  status: string;
  startAt: string;
  endAt: string;
  balanceAfter: string;
  ledgerId: string;
  dockerName: string;
  workspaceVolume: string;
  homeVolume: string;
};

/** Agent 退订（POST /api/agent/cancel）。404 = 未订阅（经 ApiError 抛出）。 */
export type AgentCancelResult = {
  subscriptionId: string;
  endAt: string;
  autoRenew: false;
  wasAutoRenew: boolean;
};

// ─── 用量统计（GET /api/me/usage，commercial REST，snake_case 透传） ─────────
//
// 设计取舍：这是一个 ~25 字段的只读聚合 read-model，后端 wire 形态即唯一权威。
// 若强行 snake→camel 适配会引入第二套必须与后端同步演进的并行 schema（drift 风险），
// 故此处刻意保留 snake_case 类型镜像 wire，不做适配。**所有大数（token / credit /
// cost）后端均以字符串返回，本类型一律 string，严禁 Number() 化。**

export type UsageSummary = {
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
  requests_total: string;
  /** 名义账单（按 pricing 计），可能 != 实扣（clamp / billing_failed）。 */
  billed_credits: string;
  /** 实际扣款（credit_ledger delta<0 聚合）。 */
  debited_credits: string;
};

export type UsageLegacyUnattributed = {
  requests: string;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
  billed_credits: string;
};

export type UsageSavings = {
  /** 节省积分（字符串大数）；savings_unavailable=true 时为 null。 */
  savings_credits: string | null;
  savings_is_estimate: boolean;
  savings_unavailable: boolean;
  savings_rows_skipped: number;
};

/** 会话行内的组队(delegate)per-agent×model 明细(积分降序)。 */
export type UsageDelegateDetail = {
  /** 委派目标 agent id(如 coder / hidden-reviewer);展示经 agentDisplayName 解析。 */
  delegate_agent_id: string | null;
  model: string;
  requests: string;
  billed_credits: string;
};

export type UsageSessionRow = {
  session_id: string;
  requests: string;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
  billed_credits: string;
  last_used_at: string;
  /** 组队(delegate)并入部分的积分小计(字符串大数;无组队时 "0")。
   *  可选:兼容尚未升级的后端。 */
  delegate_credits?: string;
  /** 组队并入的请求次数(字符串大数;无组队时 "0")。 */
  delegate_requests?: string;
  /** 该行完全由 delegate 行构成(孤儿 delegate 独立行 / 纯组队归组行)。 */
  delegate_only?: boolean;
  /** per-agent×model 组队明细;仅含 delegate 行时下发。 */
  delegates?: UsageDelegateDetail[];
};

export type UsageSessionsPage = {
  rows: UsageSessionRow[];
  limit: number;
  offset: number;
  has_more: boolean;
};

export type UsageLedgerRow = {
  id: string;
  delta: string;
  balance_after: string;
  reason: string;
  /** 0304 OCV5-392: 'auto_dream' = memory consolidation. */
  workload?: string | null;
  ref_type: string | null;
  ref_id: string | null;
  memo: string | null;
  /** 对话扣费行:模型展示名(#1237)。非 usage_record 行或旧后端为空。 */
  model_name?: string | null;
  /** 对话扣费行:所属会话标题(本人且未删除)。 */
  session_title?: string | null;
  created_at: string;
};

export type UsageLedger = {
  rows: UsageLedgerRow[];
  /** keyset 游标：下一页传 ledger_before=next_before；null = 到底。 */
  next_before: string | null;
};

export type UsageResponse = {
  summary: UsageSummary;
  legacy_unattributed: UsageLegacyUnattributed;
  savings: UsageSavings;
  cache: { hit_rate: number | null };
  sessions: UsageSessionsPage;
  ledger: UsageLedger;
  cutoff_started_at: string | null;
};

/** getUsage 查询参数（分页 / keyset 游标）。 */
export type UsageQuery = {
  sessionsLimit?: number;
  sessionsOffset?: number;
  ledgerLimit?: number;
  /** credit_ledger id keyset 游标（取上一页 ledger.next_before）。 */
  ledgerBefore?: string;
  /** WorkProject id snapshot filter; "none" = unattributed historical rows. */
  boardProjectId?: string;
};

// ─── 用量报表（GET /api/me/usage/report，图表化窗口口径） ────────────────────
// 与 /api/me/usage 同信封风格；**所有数字字段全程字符串大数，绝不数值化当权威**。
// trend 已由后端补零升序（24h=24 个 hour 桶，7d/30d=day 桶）。

export type UsageReportWindow = "24h" | "7d" | "30d";

/** 窗口口径 summary（对应 4 张 Stat 卡 + Token 构成环图）。 */
export type UsageReportSummary = {
  requests: string;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
  credits: string;
};

/** 用量趋势单桶。bucket 形如「YYYY-MM-DD」或「MM-DD HH:00」。 */
export type UsageReportTrendPoint = {
  bucket: string;
  /** 自然日口径下的 YYYY-MM-DD（7d/30d 等于 bucket；24h 缺省）。 */
  date?: string;
  requests: string;
  credits: string;
};

/** 按模型积分构成单项。 */
export type UsageReportModel = {
  model: string;
  requests: string;
  credits: string;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
};

/** 账本收支趋势单桶（credited=入账 / debited=支出，字符串大数）。 */
export type UsageReportLedgerTrendPoint = {
  bucket: string;
  credited: string;
  debited: string;
};

/** 支出构成单项（按 credit_ledger.reason 归组）。 */
export type UsageReportLedgerReason = {
  reason: string;
  debited: string;
};

export type UsageReportLedger = {
  trend: UsageReportLedgerTrendPoint[];
  by_reason: UsageReportLedgerReason[];
};

export type UsageReport = {
  window: UsageReportWindow;
  summary: UsageReportSummary;
  trend: UsageReportTrendPoint[];
  models: UsageReportModel[];
  ledger: UsageReportLedger;
};

// ─── API Keys（GET/POST/DELETE /api/me/api-keys，commercial REST） ───────────
// 注意：当前后端 admin-only rollout —— 普通用户调用返 403（requireAdmin）。

/** API key 摘要（列表项），不含明文与 hash。 */
export type ApiKeySummary = {
  id: string;
  label: string;
  keyPrefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** 0277：临时禁用时间；非 null 表示已禁用（可恢复）。 */
  disabledAt: string | null;
  /** 0277：单 key 名义积分上限（字符串大数）；null = 不限。 */
  creditLimit: string | null;
  /** 0277：经该 key 已结算的名义积分累计（字符串大数）。 */
  spentCredits: string;
  /** 过期时间（ISO datetime）；null/缺省 = 永不过期。 */
  expiresAt?: string | null;
  /** 允许调用的模型白名单；null/缺省 = 全部模型。 */
  allowedModels?: string[] | null;
  /** 每分钟请求上限（RPM）；null/缺省 = 使用默认限流。 */
  rpmLimit?: number | null;
};

/** 新建 API key（201）。`plaintext` 完整明文仅此一次返回，之后无法再取。 */
export type CreatedApiKey = {
  id: string;
  label: string;
  keyPrefix: string;
  /** `sk-oc.<prefix>.<secret>` —— 仅创建时返回一次，必须立即引导用户保存。 */
  plaintext: string;
  createdAt: string;
  creditLimit?: string | null;
  spentCredits?: string;
  disabledAt?: string | null;
  lastUsedAt?: string | null;
  expiresAt?: string | null;
  allowedModels?: string[] | null;
  rpmLimit?: number | null;
};

/** POST /api/me/api-keys 可选限制参数。 */
export type CreateApiKeyInput = {
  creditLimit?: string | number | null;
  expiresAt?: string | null;
  allowedModels?: string[] | null;
  rpmLimit?: number | null;
};

/** PATCH /api/me/api-keys/:id 可改字段；缺省不动。 */
export type ApiKeyPatch = {
  label?: string;
  disabled?: boolean;
  /** null 清除上限；字符串为正整数。 */
  creditLimit?: string | null;
  /** ISO datetime 或 null 清除过期时间。 */
  expiresAt?: string | null;
  /** 非空模型 ID 数组或 null 清除限制。 */
  allowedModels?: string[] | null;
  /** 正整数 1..10000 或 null 清除自定义限流。 */
  rpmLimit?: number | null;
};

/** 开发者 API 支持的协议类型。 */
export type DeveloperApiProtocol = "openai_chat" | "openai_responses" | "anthropic" | "gemini";

/** 开发者 API 模型家族分组。 */
export type DeveloperApiModelFamily = "gpt" | "gemini" | "claude" | "other";

/** GET /api/me/api-keys/models 单条模型元数据（与后端契约同形）。 */
export type DeveloperApiModel = {
  id: string;
  canonical_id: string;
  aliases: string[];
  display_name: string;
  family: DeveloperApiModelFamily;
  native_protocol: DeveloperApiProtocol;
  context_window: number | null;
  supports_vision: boolean;
  supports_thinking: boolean;
  supports_tools: boolean;
  reasoning_levels: string[];
  pricing: {
    input_per_mtok: number;
    output_per_mtok: number;
    cache_read_per_mtok: number;
    cache_write_per_mtok: number;
    multiplier: string;
  };
};

/** GET /api/me/api-keys/models 响应体。 */
export type DeveloperApiModelsResponse = {
  models: DeveloperApiModel[];
  endpoints: {
    openai_base_url: string;
    anthropic_base_url: string;
    anthropic_legacy_base_url: string;
    gemini_base_url: string;
  };
};

/** GET /api/me/api-keys/usage：按 key 拆分单行（含已撤销 key 的历史消耗）。 */
export type ApiKeyUsageByKey = {
  api_key_id: string;
  label: string | null;
  key_prefix: string | null;
  revoked: boolean;
  disabled: boolean;
  requests: string;
  credits: string;
  input_tokens: string;
  output_tokens: string;
  last_used_at: string | null;
};

/** 最近请求明细单行（含失败/被拒的 0 积分行）。 */
export type ApiKeyUsageRecent = {
  id: string;
  created_at: string;
  api_key_id: string | null;
  label: string | null;
  model: string;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_tokens: string;
  cost_credits: string;
  status: string;
  protocol?: string | null;
};

export type ApiKeyUsageReport = {
  window: UsageReportWindow;
  key_id: string | null;
  summary: UsageReportSummary;
  trend: UsageReportTrendPoint[];
  by_key: ApiKeyUsageByKey[];
  by_model: UsageReportModel[];
  recent: ApiKeyUsageRecent[];
};

// ─── 充值 / 计费（GET /api/payment/*，commercial REST，虎皮椒扫码） ──────────
// 金额一律「分」字符串大数，credits 字符串大数，全程勿数值化。

/** 充值套餐（GET /api/payment/plans，公开端点；带 token 则按用户过滤首充档）。 */
export type PaymentPlan = {
  code: string;
  label: string;
  /** 金额（分），字符串。 */
  amountCents: string;
  /** 到账积分，字符串。 */
  credits: string;
};

/** 创建虎皮椒订单（POST /api/payment/hupi/create）。409 = 首充已用过（FIRST_TOPUP_USED）。 */
export type HupiCreateResult = {
  orderNo: string;
  /** 扫码 URL（PC 端展二维码）。 */
  qrcodeUrl: string;
  /** 移动端跳转 URL（可能 null）。 */
  mobileUrl: string | null;
  amountCents: string;
  credits: string;
  expiresAt: string;
};

// ─── 月度订阅（0096） ────────────────────────────────────────────────────

/** 套餐档（GET /api/subscription/plans）。金额/积分字符串大数。 */
export type SubscriptionPlanWire = {
  code: string;
  name: string;
  priceCents: string;
  monthlyCredits: string;
  periodDays: number;
  /** 档位高低（升档判定）。 */
  tier: number;
};

/** 当前订阅 + 双钱包余额（GET /api/subscription/me）。 */
export type MySubscription = {
  planCode: string;
  planName: string;
  status: string;
  periodStart: string;
  periodEnd: string;
  /** 当期套餐期内桶余额。 */
  periodCredits: string;
  monthlyCredits: string;
  priceCents: string;
  tier: number;
  paid: boolean;
  /** 双钱包明细：wallet 持久钱包 + period 期内桶 = total 总可用。 */
  balance: { wallet: string; period: string; total: string };
};

/** 订单视图（GET /api/payment/orders/:orderNo，轮询）。status: pending|paid|expired|... */
export type PaymentOrder = {
  orderNo: string;
  status: string;
  amountCents: string;
  credits: string;
  expiresAt: string;
  paidAt: string | null;
  createdAt: string;
  provider: string;
};
