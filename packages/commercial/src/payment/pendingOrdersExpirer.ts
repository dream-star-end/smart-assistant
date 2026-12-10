/**
 * A1 — pending 订单 expirer sweeper。
 *
 * 设计:
 *   - 60s interval setInterval,默认 runOnStart=true(部署即清历史脏单)
 *   - timer.unref() — 不阻止进程退出
 *   - 每 tick 调 expirePendingOrders(),失败 console.warn 不抛
 *   - 单进程:同 v3 单 commercial 部署假设,不需要分布式锁
 *
 * 修复对象:
 *   payment/orders.ts:expirePendingOrders 已实现且 export,但全 commercial 代码
 *   内没有任何调度器调用它,导致 pending 订单永远不会被推到 expired。
 *
 * 与 markOrderPaid 的关系:
 *   markOrderPaid 不在事务内对 expires_at 做硬防线(避免用户超时几秒扫码就硬失败
 *   的体验回归);过期单的清理由本 sweeper 负责,订单被推 expired 后 markOrderPaid
 *   走 status!=='pending' 分支自然拒付。这等价于"60s 宽容尾巴",兼顾价格冻结漏
 *   洞修复 + 用户超时体验。详见 markOrderPaid 内的注释。
 */

import {
  expireOrderByNoIfPending,
  expirePendingOrders,
  listExpiredPendingWechatOrders,
  markOrderPaid,
  type OrderRow,
  type PaymentProvider,
} from "./orders.js";
import type { WechatPayV3Client } from "./wechat/client.js";

export const DEFAULT_INTERVAL_MS = 60_000;
export const MIN_INTERVAL_MS = 1000;
const DEFAULT_WECHAT_BATCH_LIMIT = 50;

export interface SweeperHandle {
  stop(): void;
  /** 测试用:立即跑一次 expire + 微信查单对账,返回受影响(过期)行数。 */
  runNow(): Promise<number>;
}

export interface SweeperOptions {
  intervalMs?: number;
  /** 默认 true:boot 后立即清一次历史脏单(部署修复立即生效)。 */
  runOnStart?: boolean;
  onError?: (err: unknown) => void;
  /** 测试用注入:覆盖默认 expirePendingOrders 调用(便于无 DB 单元测试)。 */
  expireFn?: () => Promise<number>;
  /** 主计费微信支付 V3 客户端：对超时 pending 的 wechat_v3 单先查单核验，已付则补单、确认关闭才过期。 */
  wechatPay?: WechatPayV3Client;
  /** 单轮最多处理的超时微信订单数（默认 50）。 */
  wechatBatchLimit?: number;
  /** 测试用注入：覆盖默认 listExpiredPendingWechatOrders（支持 afterId 游标轮转防饥饿）。 */
  listExpiredWechatOrdersFn?: (limit: number, afterId?: string) => Promise<OrderRow[]>;
  /** 测试用注入：覆盖默认 expireOrderByNoIfPending。 */
  expireOrderByNoIfPendingFn?: (
    orderNo: string,
    expectedProvider: PaymentProvider,
  ) => Promise<boolean>;
  /** 测试用注入：覆盖默认 markOrderPaid。 */
  markOrderPaidFn?: typeof markOrderPaid;
}

export interface ReconcileWechatResult {
  settled: number;
  expired: number;
  keptPending: number;
  /** 本轮扫描的最后一个订单 id，用于跨轮游标轮转，防持续 unknown 的旧单饿死后续漏通知订单。 */
  nextCursorId?: string;
}

function defaultOnError(err: unknown): void {
  // eslint-disable-next-line no-console
  console.warn("[pendingOrdersExpirer] expire failed:", err);
}

/**
 * 对超时仍为 pending 的主计费 `wechat_v3` 订单逐单查单对账：
 * - `status === 'paid'` 且全部交易要素校验通过 → `markOrderPaid` 自动幂等入账（不丢账）
 * - `status === 'closed' | 'not_found'`（且经验签） → 安全置 `expired`
 * - `status === 'pending'` → 调 `closeOrder`；仅当 `closed === true`（已验签关单或复查证实关闭/不存在）才置 `expired`
 * - `status === 'unknown'` 或网络/验签异常 → 保留 `pending` 待下轮复核
 */
export async function reconcileExpiredPendingWechatOrders(
  wechatPay: WechatPayV3Client,
  opts: {
    batchLimit?: number;
    afterId?: string;
    onError?: (err: unknown) => void;
    listExpiredWechatOrdersFn?: (limit: number, afterId?: string) => Promise<OrderRow[]>;
    expireOrderByNoIfPendingFn?: (
      orderNo: string,
      expectedProvider: PaymentProvider,
    ) => Promise<boolean>;
    markOrderPaidFn?: typeof markOrderPaid;
  } = {},
): Promise<ReconcileWechatResult> {
  const onError = opts.onError ?? defaultOnError;
  const batchLimit = opts.batchLimit ?? DEFAULT_WECHAT_BATCH_LIMIT;
  const listFn = opts.listExpiredWechatOrdersFn ?? listExpiredPendingWechatOrders;
  const expireOneFn = opts.expireOrderByNoIfPendingFn ?? expireOrderByNoIfPending;
  const markPaidFn = opts.markOrderPaidFn ?? markOrderPaid;

  let settled = 0;
  let expired = 0;
  let keptPending = 0;

  let candidates = await listFn(batchLimit, opts.afterId);
  if (candidates.length === 0 && opts.afterId !== undefined) {
    // 已扫到尾部，立刻回绕到头部避免空轮
    candidates = await listFn(batchLimit, undefined);
  }
  for (const order of candidates) {
    try {
      const q = await wechatPay.queryOrder(order.order_no);
      if (q.status === "paid") {
        const rawMchId = typeof q.raw.mchid === "string" ? q.raw.mchid.trim() : "";
        const rawAppId = typeof q.raw.appid === "string" ? q.raw.appid.trim() : "";
        const rawOutTradeNo =
          typeof q.raw.out_trade_no === "string" ? q.raw.out_trade_no.trim() : "";
        const rawAmount =
          q.raw.amount && typeof q.raw.amount === "object"
            ? (q.raw.amount as Record<string, unknown>)
            : undefined;
        const rawCurrency = rawAmount?.currency;
        const providerOrder =
          typeof q.providerOrder === "string" && q.providerOrder.trim().length > 0
            ? q.providerOrder.trim()
            : null;

        if (
          q.signatureVerified &&
          providerOrder &&
          q.amountCents === order.amount_cents &&
          rawMchId === wechatPay.config.mchId &&
          rawAppId === wechatPay.config.appId &&
          rawOutTradeNo === order.order_no &&
          rawCurrency === "CNY"
        ) {
          const res = await markPaidFn({
            orderNo: order.order_no,
            providerOrder,
            expectedProvider: "wechat_v3",
            expectedAmountCents: q.amountCents,
            expectedAppid: rawAppId,
            expectedAppidRef: wechatPay.config.appId,
            callbackPayload: {
              source: "pending_orders_expirer_reconcile",
              resource: q.raw,
              reconciled_at: new Date().toISOString(),
            },
          });
          if (res.newlyPaid) settled++;
        } else {
          keptPending++;
          onError(
            new Error(
              `[pendingOrdersExpirer] wechat_v3 paid receipt verification failed for order ${order.order_no}; keeping pending for manual reconciliation`,
            ),
          );
        }
        continue;
      }

      if ((q.status === "closed" || q.status === "not_found") && q.signatureVerified) {
        if (await expireOneFn(order.order_no, "wechat_v3")) {
          expired++;
        }
        continue;
      }

      if (q.status === "pending" && q.signatureVerified) {
        const closeRes = await wechatPay.closeOrder(order.order_no);
        if (closeRes.closed === true) {
          if (await expireOneFn(order.order_no, "wechat_v3")) {
            expired++;
          }
        } else {
          keptPending++;
        }
        continue;
      }

      // status === 'unknown' or unverified response -> preserve pending for next tick
      keptPending++;
    } catch (err) {
      keptPending++;
      onError(err);
    }
  }

  const lastCandidate = candidates[candidates.length - 1];
  const nextCursorId =
    candidates.length >= batchLimit && lastCandidate ? lastCandidate.id.toString() : undefined;

  return { settled, expired, keptPending, nextCursorId };
}

/**
 * 启动 sweeper。返回 handle 可调 stop()。
 */
export function startPendingOrdersExpirer(opts: SweeperOptions = {}): SweeperHandle {
  const interval = Math.max(MIN_INTERVAL_MS, opts.intervalMs ?? DEFAULT_INTERVAL_MS);
  const onError = opts.onError ?? defaultOnError;
  const expireFn = opts.expireFn ?? expirePendingOrders;
  const runOnStart = opts.runOnStart ?? true;
  let stopped = false;
  let wechatCursorId: string | undefined;

  async function runOneTick(): Promise<number> {
    let hupiExpired = 0;
    try {
      hupiExpired = await expireFn();
    } catch (err) {
      onError(err);
    }
    let wechatExpired = 0;
    if (opts.wechatPay) {
      try {
        const wx = await reconcileExpiredPendingWechatOrders(opts.wechatPay, {
          batchLimit: opts.wechatBatchLimit,
          afterId: wechatCursorId,
          onError,
          listExpiredWechatOrdersFn: opts.listExpiredWechatOrdersFn,
          expireOrderByNoIfPendingFn: opts.expireOrderByNoIfPendingFn,
          markOrderPaidFn: opts.markOrderPaidFn,
        });
        wechatExpired = wx.expired;
        wechatCursorId = wx.nextCursorId;
      } catch (err) {
        onError(err);
      }
    }
    return hupiExpired + wechatExpired;
  }

  const timer = setInterval(() => {
    if (stopped) return;
    void runOneTick();
  }, interval);
  if (typeof timer.unref === "function") timer.unref();

  if (runOnStart) {
    void runOneTick();
  }

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    runNow: runOneTick,
  };
}
