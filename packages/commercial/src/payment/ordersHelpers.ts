import { PAYMENT_PROVIDERS, type PaymentProvider } from "./gateway.js";

export const ORDER_KINDS = ["topup", "pack", "subscription", "upgrade", "org_provision"] as const;
export type OrderKind = (typeof ORDER_KINDS)[number];

/** 订单状态的字面量类型。数据库 CHECK 同步。 */
export const ORDER_STATUSES = [
  "pending",
  "paid",
  "expired",
  "refunded",
  "canceled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface TopupPlan {
  id: bigint;
  code: string;
  label: string;
  amount_cents: bigint;
  credits: bigint;
  sort_order: number;
  enabled: boolean;
  /** 0096：true=进 period_credits 期内桶(加量包)；false=进 users.credits 钱包(存量充值)。 */
  period_scoped: boolean;
}

export interface OrderRow {
  id: bigint;
  order_no: string;
  user_id: bigint;
  provider: PaymentProvider;
  provider_order: string | null;
  amount_cents: bigint;
  credits: bigint;
  status: OrderStatus;
  /** 0096 订单种类。 */
  kind: OrderKind;
  /** 0096 subscription/upgrade 的目标套餐档（topup/pack 为 null）。 */
  plan_code: string | null;
  /** 0096 upgrade 单的源套餐档快照（履约校验当前订阅仍 == 此档；仅 upgrade 非 null）。 */
  from_plan_code: string | null;
  /**
   * 0112/0115 企业版:org 订单归属。user_id=经办人。
   *   - org 充值/订阅/加席单:建单即落 org_id;
   *   - 自助开通单(kind='org_provision'):建单为 NULL,履约建 org 后回填。
   */
  org_id: bigint | null;
  /** 0115 企业版:自助开通单(kind='org_provision')新建 org 的名称快照;非开通单 null。 */
  org_name: string | null;
  /** 0115 企业版:org 订阅/开通/加席的席位数(subscription/org_provision=总席位;upgrade=加席增量)。 */
  plan_seats: number | null;
  paid_at: Date | null;
  expires_at: Date;
  ledger_id: bigint | null;
  refunded_ledger_id: bigint | null;
  created_at: Date;
  updated_at: Date;
}

export class PlanNotFoundError extends Error {
  readonly code = "PLAN_NOT_FOUND" as const;
  readonly planCode: string;
  constructor(planCode: string) {
    super(`topup plan not found or disabled: ${planCode}`);
    this.name = "PlanNotFoundError";
    this.planCode = planCode;
  }
}

/**
 * 「新用户首充」专用套餐 code。该套餐只允许尚未有任何 paid 订单的用户使用。
 * 入口同时由 `listPlans({ userId })` 过滤(老用户看不见) +
 * `createPendingOrder` 二次校验(老用户即使知道 code 也下不了单)双重把关。
 */
export const FIRST_TOPUP_PLAN_CODE = "plan-10";

export class FirstTopupAlreadyUsedError extends Error {
  readonly code = "FIRST_TOPUP_USED" as const;
  readonly userId: string;
  constructor(userId: string) {
    super(`user ${userId} already has paid orders, plan-10 is first-topup-only`);
    this.name = "FirstTopupAlreadyUsedError";
    this.userId = userId;
  }
}

export class OrderNotFoundError extends Error {
  readonly code = "ORDER_NOT_FOUND" as const;
  readonly orderNo: string;
  constructor(orderNo: string) {
    super(`order not found: ${orderNo}`);
    this.name = "OrderNotFoundError";
    this.orderNo = orderNo;
  }
}

export class InvalidOrderStateError extends Error {
  readonly code = "INVALID_ORDER_STATE" as const;
  readonly orderNo: string;
  readonly currentStatus: OrderStatus;
  constructor(orderNo: string, currentStatus: OrderStatus) {
    super(`order ${orderNo} is in ${currentStatus}, cannot transition to paid`);
    this.name = "InvalidOrderStateError";
    this.orderNo = orderNo;
    this.currentStatus = currentStatus;
  }
}

/**
 * 回调 payload 中声称的字段与本地订单不匹配 —— 签名验过了但业务字段被篡改。
 * 只在 markOrderPaid 事务入口做纵深防御校验,保证即使签名算法有瑕疵或密钥泄露,
 * 攻击者也无法让「100 元订单」只付 1 元进账、跨通道伪造回调或用不同流水号重放。
 *
 * field: "amount_cents" | "appid" | "provider" | "provider_order" — 区分告警语义
 */
export class OrderCallbackTamperedError extends Error {
  readonly code = "PAYMENT_CALLBACK_TAMPERED" as const;
  readonly orderNo: string;
  readonly field: "amount_cents" | "appid" | "provider" | "provider_order";
  readonly expected: string;
  readonly got: string;
  constructor(
    orderNo: string,
    field: "amount_cents" | "appid" | "provider" | "provider_order",
    expected: string,
    got: string,
  ) {
    super(
      `order ${orderNo} callback ${field} mismatch: expected=${expected} got=${got}`,
    );
    this.name = "OrderCallbackTamperedError";
    this.orderNo = orderNo;
    this.field = field;
    this.expected = expected;
    this.got = got;
  }
}

/** 校验并归一化支付通道，默认 `'hupijiao'` 保持历史单测兼容。 */
export function normalizeOrderProvider(provider?: PaymentProvider): PaymentProvider {
  if (provider === undefined) return "hupijiao";
  if (!(PAYMENT_PROVIDERS as ReadonlyArray<string>).includes(provider)) {
    throw new TypeError(`unsupported payment provider: ${String(provider)}`);
  }
  return provider;
}

/** 归一化 user_id,复用 ledger 里同样的宽容策略。 */
export function normalizeUserId(userId: bigint | number | string): string {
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

export type PlanDbRow = {
  id: string; code: string; label: string; amount_cents: string; credits: string;
  sort_order: number; enabled: boolean; period_scoped: boolean;
};

export function rowToPlan(r: PlanDbRow): TopupPlan {
  return {
    id: BigInt(r.id),
    code: r.code,
    label: r.label,
    amount_cents: BigInt(r.amount_cents),
    credits: BigInt(r.credits),
    sort_order: r.sort_order,
    enabled: r.enabled,
    period_scoped: r.period_scoped,
  };
}

export type OrderDbRow = {
  id: string; order_no: string; user_id: string; provider: PaymentProvider;
  provider_order: string | null; amount_cents: string; credits: string;
  status: OrderStatus; kind: string; plan_code: string | null; from_plan_code: string | null;
  org_id: string | null; org_name: string | null; plan_seats: number | null;
  paid_at: Date | null; expires_at: Date;
  ledger_id: string | null; refunded_ledger_id: string | null;
  created_at: Date; updated_at: Date;
};

export function rowToOrder(r: OrderDbRow): OrderRow {
  return {
    id: BigInt(r.id),
    order_no: r.order_no,
    user_id: BigInt(r.user_id),
    provider: r.provider,
    provider_order: r.provider_order,
    amount_cents: BigInt(r.amount_cents),
    credits: BigInt(r.credits),
    status: r.status,
    kind: (ORDER_KINDS as ReadonlyArray<string>).includes(r.kind) ? (r.kind as OrderKind) : "topup",
    plan_code: r.plan_code,
    from_plan_code: r.from_plan_code,
    org_id: r.org_id ? BigInt(r.org_id) : null,
    org_name: r.org_name,
    plan_seats: r.plan_seats,
    paid_at: r.paid_at,
    expires_at: r.expires_at,
    ledger_id: r.ledger_id ? BigInt(r.ledger_id) : null,
    refunded_ledger_id: r.refunded_ledger_id ? BigInt(r.refunded_ledger_id) : null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}
