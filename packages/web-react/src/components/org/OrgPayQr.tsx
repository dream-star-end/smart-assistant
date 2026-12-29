import { Check, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { AuthSession, OrgPayResult } from "../../lib/types";
import { formatCentsYuan } from "../../lib/utils";
import { HupijiaoPaymentEntry } from "../../lib/payment/HupijiaoPaymentEntry";
import { Alert, Button, CopyChip, Spinner } from "../ui";
import { orgErrText } from "./orgShared";

const POLL_INTERVAL_MS = 3000;
/** 轮询上限(防悬挂)：超时停轮询，提示手动核对或联系客服。 */
export const ORG_PAY_QR_POLL_MAX_MS = 5 * 60 * 1000;

type OrgPayOrderWithExpiry = OrgPayResult & { expiresAt?: string };

function isExpiredOrderStatus(status: string | undefined): boolean {
  return status === "expired" || status === "canceled" || status === "cancelled";
}

function useOrgPayQrPoll({
  auth,
  orderNo,
  onPaid,
  onExpired,
  onTimeout,
  onReset,
}: {
  auth: AuthSession;
  orderNo: string;
  onPaid: () => void;
  onExpired: () => void;
  onTimeout: () => void;
  onReset: () => void;
}) {
  useEffect(() => {
    onReset();
    const startedAt = Date.now();
    let cancelled = false;
    let inflight = false;
    let timer: number | null = null;
    const stop = () => {
      if (timer != null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const tick = async () => {
      if (inflight || cancelled) return;
      if (Date.now() - startedAt > ORG_PAY_QR_POLL_MAX_MS) {
        stop();
        if (!cancelled) onTimeout();
        return;
      }
      inflight = true;
      try {
        const o = await api.getOrder(auth, orderNo);
        if (cancelled) return;
        if (o.status === "paid") {
          stop();
          onPaid();
        } else if (isExpiredOrderStatus(o.status)) {
          stop();
          onExpired();
        }
      } catch {
        // 单次轮询失败不致命(网络抖动 / 端点暂不可用)，下个 tick 继续。
      } finally {
        inflight = false;
      }
    };
    timer = window.setInterval(tick, POLL_INTERVAL_MS);
    void tick();
    return () => {
      cancelled = true;
      stop();
    };
  }, [auth, orderNo, onPaid, onExpired, onTimeout, onReset]);
}

export function OrgPaymentRecoveryActions({
  checking,
  onManualCheck,
  onReorder,
  reorderBusy = false,
  checkTestId = "org-pay-qr-manual-check",
  reorderTestId = "org-pay-qr-reorder",
}: {
  checking: boolean;
  onManualCheck: () => void;
  onReorder?: () => void;
  reorderBusy?: boolean;
  checkTestId?: string;
  reorderTestId?: string;
}) {
  return (
    <div className="flex w-full flex-wrap items-center justify-center gap-2">
      <Button
        variant="primary"
        size="sm"
        disabled={checking}
        onClick={onManualCheck}
        data-testid={checkTestId}
      >
        {checking ? <Spinner size={14} /> : null}
        我已支付，立即核对
      </Button>
      {onReorder && (
        <Button
          variant="secondary"
          size="sm"
          disabled={reorderBusy}
          onClick={onReorder}
          data-testid={reorderTestId}
        >
          {reorderBusy ? <Spinner size={14} /> : <RefreshCw size={14} />}
          重新下单
        </Button>
      )}
    </div>
  );
}

function OrgPayQrActions({
  showRecovery,
  checking,
  onManualCheck,
  onReorder,
  onBack,
  backLabel,
}: {
  showRecovery: boolean;
  checking: boolean;
  onManualCheck: () => void;
  onReorder?: () => void;
  onBack?: () => void;
  backLabel: string;
}) {
  return (
    <>
      {showRecovery && (
        <OrgPaymentRecoveryActions
          checking={checking}
          onManualCheck={onManualCheck}
          onReorder={onReorder}
        />
      )}
      {onBack && (
        <Button variant="ghost" size="sm" onClick={onBack} className="text-muted">
          <RefreshCw size={14} /> {backLabel}
        </Button>
      )}
    </>
  );
}

function OrgPayQrSummary({
  amountCents,
  note,
  orderNo,
}: {
  amountCents: string;
  note: string;
  orderNo: string;
}) {
  return (
    <div className="oc-surface-recessed w-full rounded-xl px-4 py-3 text-center">
      <div className="text-xl font-semibold tracking-tight tabular-nums text-fg">
        {formatCentsYuan(amountCents)}
      </div>
      <div className="mt-0.5 text-meta text-faint">{note}</div>
      {orderNo && (
        <div className="mt-1.5 flex items-center justify-center gap-1.5 text-caption text-faint">
          <span>订单号</span>
          <CopyChip value={orderNo} label={orderNo} className="bg-surface text-fg" />
        </div>
      )}
    </div>
  );
}

export type OrgPayQrProps = {
  auth: AuthSession;
  order: OrgPayOrderWithExpiry;
  /** 应付金额(分，字符串大数)；用于大字展示。 */
  amountCents: string;
  /** 订单用途文案(如「订阅 企业标准 · 5 席」)。 */
  note: string;
  /** 订单过期时间（透传倒计时；缺省读取 order.expiresAt）。 */
  expiresAt?: string;
  /** 到账回调(须稳定)。 */
  onPaid: () => void;
  /** 重新下单回调（过期或二维码加载失败时一键重发）。 */
  onReorder?: () => void;
  onBack?: () => void;
  backLabel?: string;
};

/**
 * 企业席位订单「扫码 + 到账」段(创建向导 / 订阅 / 加席共用，单一权威)。
 * 到账判定 = 轮询 GET /api/payment/orders/:order_no(api.getOrder),status→'paid' 即到账；
 * expired/canceled 停轮询提示。轮询在到账 / 超时 / 卸载(cleanup)时统一清定时器，无悬挂。
 *
 * `onPaid` 须稳定引用(调用方 useCallback)，否则效果重启会重置轮询计时。
 */
export function OrgPayQr({
  auth,
  order,
  amountCents,
  note,
  expiresAt,
  onPaid,
  onReorder,
  onBack,
  backLabel = "返回",
}: OrgPayQrProps) {
  const [err, setErr] = useState<string | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  const [orderExpired, setOrderExpired] = useState(false);
  const [checking, setChecking] = useState(false);

  const effectiveExpiresAt = expiresAt ?? order.expiresAt;

  const handleReset = useCallback(() => {
    setErr(null);
    setTimedOut(false);
    setOrderExpired(false);
  }, []);

  const handleTimeout = useCallback(() => {
    setTimedOut(true);
    setErr("等待支付结果超时。若已完成支付，请点击下方「我已支付，立即核对」，或复制订单号联系客服。");
  }, []);

  const handleExpired = useCallback(() => {
    setOrderExpired(true);
    setErr("订单已失效，请重新下单。若已完成扣款，请复制订单号联系客服核对。");
  }, []);

  useOrgPayQrPoll({
    auth,
    orderNo: order.orderNo,
    onPaid,
    onExpired: handleExpired,
    onTimeout: handleTimeout,
    onReset: handleReset,
  });

  const handleManualCheck = useCallback(async () => {
    if (checking) return;
    setChecking(true);
    try {
      const o = await api.getOrder(auth, order.orderNo);
      if (o.status === "paid") {
        setErr(null);
        onPaid();
      } else if (isExpiredOrderStatus(o.status)) {
        handleExpired();
      } else {
        setErr("暂未查询到到账记录，请稍候几秒再试，或复制上方订单号联系客服核对。");
      }
    } catch (e) {
      setErr(orgErrText(e, "查单失败，请稍后重试或复制订单号联系客服核对。"));
    } finally {
      setChecking(false);
    }
  }, [auth, checking, handleExpired, onPaid, order.orderNo]);

  return (
    <div className="flex flex-col items-center gap-3.5">
      {err && (
        <Alert tone="warning" className="w-full text-meta">
          {err}
        </Alert>
      )}
      <OrgPayQrSummary amountCents={amountCents} note={note} orderNo={order.orderNo} />
      <div className="oc-surface-card flex w-full flex-col items-center rounded-xl p-4">
        <HupijiaoPaymentEntry
          qrcodeUrl={order.qr}
          mobileUrl={order.mobileUrl}
          pendingPayment={{ orderNo: order.orderNo, label: note }}
          expiresAt={effectiveExpiresAt}
          onReorder={onReorder}
        />
      </div>
      <OrgPayQrActions
        showRecovery={Boolean(timedOut || orderExpired || err)}
        checking={checking}
        onManualCheck={() => void handleManualCheck()}
        onReorder={onReorder}
        onBack={onBack}
        backLabel={backLabel}
      />
    </div>
  );
}

/** 到账成功卡(向导 / 订阅 / 加席共用)。 */
export function OrgPaySuccess({
  title,
  subtitle,
  onDone,
  doneLabel = "完成",
}: {
  title: string;
  subtitle?: string;
  onDone: () => void;
  doneLabel?: string;
}) {
  return (
    <div className="oc-surface-card flex flex-col items-center gap-3 rounded-xl px-5 py-6 text-center">
      <span className="oc-icon-badge oc-icon-badge-success size-12 rounded-2xl">
        <Check size={24} strokeWidth={2.25} />
      </span>
      <div className="text-title font-semibold text-fg">{title}</div>
      {subtitle && <p className="max-w-xs text-meta text-muted">{subtitle}</p>}
      <Button variant="primary" size="sm" onClick={onDone} className="mt-1">
        {doneLabel}
      </Button>
    </div>
  );
}
