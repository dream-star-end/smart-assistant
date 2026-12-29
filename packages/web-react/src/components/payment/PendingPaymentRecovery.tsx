import { Check, CircleAlert, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { AuthSession } from "../../lib/types";
import {
  clearPendingPayment,
  loadPendingPayment,
  savePendingPayment,
  type PendingPayment,
} from "../../lib/pendingPayment";
import { Button, CopyChip, Spinner } from "../ui";

const POLL_INTERVAL_MS = 3000;
/** 全局恢复查单自动轮询上限（3 分钟）：超时后停止自动轮询，切为安抚+手动核对态。 */
export const RECOVERY_POLL_TIMEOUT_MS = 3 * 60 * 1000; // limit-registered: web.payment.recovery_poll_timeout_ms
const ORDER_NO_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** 从恢复 URL（?order_no=）解析 pending 单。 */
export function pendingPaymentFromUrl(
  href: string = typeof window === "undefined" ? "" : window.location.href,
): PendingPayment | null {
  if (!href) return null;
  try {
    const url = new URL(href);
    const orderNo = url.searchParams.get("order_no") ?? url.searchParams.get("orderNo");
    if (!orderNo || !ORDER_NO_PATTERN.test(orderNo)) return null;
    const label = url.searchParams.get("order_label");
    return {
      orderNo,
      label: label && label.trim() ? label : "微信支付",
    };
  } catch {
    return null;
  }
}

function stripOrderParamsFromUrl(): void {
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("order_no") && !url.searchParams.has("orderNo")) return;
    url.searchParams.delete("order_no");
    url.searchParams.delete("orderNo");
    url.searchParams.delete("order_label");
    window.history.replaceState(window.history.state, "", url.toString());
  } catch {
    /* ignore */
  }
}

type RecoveryResult =
  | { kind: "paid"; label: string }
  | { kind: "failed"; message: string; orderNo: string }
  | { kind: "dismissed"; label: string; orderNo: string }
  | null;

function usePendingPaymentPolling(
  auth: AuthSession,
  pending: PendingPayment | null,
  timedOut: boolean,
  applyOrderOutcome: (target: PendingPayment, status: string) => "paid" | "failed" | "pending",
  onTimeout: () => void,
) {
  useEffect(() => {
    if (!pending || timedOut) return;
    let cancelled = false;
    let timer: number | null = null;
    const startedAt = Date.now();
    const tick = async () => {
      if (Date.now() - startedAt >= RECOVERY_POLL_TIMEOUT_MS) {
        if (!cancelled) onTimeout();
        return;
      }
      try {
        const order = await api.getOrder(auth, pending.orderNo);
        if (cancelled) return;
        const outcome = applyOrderOutcome(pending, order.status);
        if (outcome !== "pending") return;
      } catch {
        // 返回瞬间网络可能尚未恢复；保留订单并继续轮询。
      }
      if (cancelled) return;
      if (Date.now() - startedAt + POLL_INTERVAL_MS >= RECOVERY_POLL_TIMEOUT_MS) {
        timer = window.setTimeout(() => {
          if (!cancelled) onTimeout();
        }, Math.max(0, RECOVERY_POLL_TIMEOUT_MS - (Date.now() - startedAt)));
      } else {
        timer = window.setTimeout(tick, POLL_INTERVAL_MS);
      }
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [applyOrderOutcome, auth, onTimeout, pending, timedOut]);
}

function getRecoveryViewModel(
  pending: PendingPayment | null,
  timedOut: boolean,
  result: RecoveryResult,
  manualHint: string | null,
) {
  const testId = pending
    ? timedOut
      ? "payment-recovery-timeout"
      : "payment-recovery-pending"
    : `payment-recovery-${result?.kind}`;
  const orderNoToCopy = pending
    ? pending.orderNo
    : result?.kind === "failed" || result?.kind === "dismissed"
      ? result.orderNo
      : null;
  const title = pending
    ? timedOut
      ? `暂未收到${pending.label}结果`
      : `正在确认${pending.label}结果…`
    : result?.kind === "paid"
      ? `${result.label}成功`
      : result?.kind === "dismissed"
        ? `已暂停核对${result.label}`
        : "支付未完成";
  const subtitle = pending
    ? timedOut
      ? manualHint ?? "自动核对已超时。如已完成支付，请点击「手动刷新」核对，或复制订单号联系客服。"
      : "到账后会自动更新，无需重复下单。"
    : result?.kind === "paid"
      ? "套餐与余额已更新。"
      : result?.kind === "dismissed"
        ? manualHint ?? "若已完成支付，到账后仍会自动生效。请保留下方订单号以便随时核对。"
        : result?.message;
  return { testId, orderNoToCopy, title, subtitle };
}

function RecoveryStatusIcon({
  pending,
  timedOut,
  result,
}: {
  pending: PendingPayment | null;
  timedOut: boolean;
  result: RecoveryResult;
}) {
  if (pending && !timedOut) {
    return (
      <span className="oc-icon-badge oc-icon-badge-accent h-8 w-8 shrink-0 rounded-sm" aria-hidden>
        <Spinner size={16} />
      </span>
    );
  }
  if (result?.kind === "paid") {
    return (
      <span className="oc-icon-badge oc-icon-badge-success h-8 w-8 shrink-0 rounded-sm" aria-hidden>
        <Check size={16} strokeWidth={2} />
      </span>
    );
  }
  return (
    <span className="oc-icon-badge oc-icon-badge-warning h-8 w-8 shrink-0 rounded-sm" aria-hidden>
      <CircleAlert size={16} strokeWidth={1.75} />
    </span>
  );
}

function RecoveryBannerActions({
  pending,
  timedOut,
  result,
  checking,
  onManualRefresh,
  onDismiss,
  onClearResult,
}: {
  pending: PendingPayment | null;
  timedOut: boolean;
  result: RecoveryResult;
  checking: boolean;
  onManualRefresh: (target: PendingPayment) => void;
  onDismiss: () => void;
  onClearResult: (clearHint: boolean) => void;
}) {
  if (pending) {
    return (
      <>
        {timedOut && (
          <Button
            variant="primary"
            size="sm"
            disabled={checking}
            onClick={() => onManualRefresh(pending)}
            data-testid="payment-recovery-refresh"
          >
            {checking ? <Spinner size={14} /> : <RefreshCw size={14} />}
            手动刷新
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          onClick={onDismiss}
          className="shrink-0 text-muted"
          data-testid="payment-recovery-dismiss"
        >
          暂不等待
        </Button>
      </>
    );
  }
  if (result?.kind === "dismissed") {
    return (
      <>
        <Button
          variant="secondary"
          size="sm"
          disabled={checking}
          onClick={() => onManualRefresh({ orderNo: result.orderNo, label: result.label })}
          data-testid="payment-recovery-recheck"
        >
          {checking ? <Spinner size={14} /> : <RefreshCw size={14} />}
          立即核对
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onClearResult(true)}
          className="shrink-0 text-muted"
          data-testid="payment-recovery-close"
        >
          关闭
        </Button>
      </>
    );
  }
  if (!result) return null;
  return (
    <Button variant="secondary" size="sm" onClick={() => onClearResult(false)} className="shrink-0">
      知道了
    </Button>
  );
}

function PendingPaymentBanner({
  pending,
  timedOut,
  result,
  manualHint,
  checking,
  onManualRefresh,
  onDismiss,
  onClearResult,
}: {
  pending: PendingPayment | null;
  timedOut: boolean;
  result: RecoveryResult;
  manualHint: string | null;
  checking: boolean;
  onManualRefresh: (target: PendingPayment) => void;
  onDismiss: () => void;
  onClearResult: (clearHint: boolean) => void;
}) {
  const { testId, orderNoToCopy, title, subtitle } = getRecoveryViewModel(
    pending,
    timedOut,
    result,
    manualHint,
  );
  return (
    <div
      className="oc-surface-popover fixed inset-x-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] z-[var(--z-toast)] mx-auto flex max-w-md flex-col gap-2.5 rounded-2xl px-4 py-3"
      role="status"
      aria-live="polite"
      data-testid={testId}
    >
      <div className="flex items-start gap-3">
        <RecoveryStatusIcon pending={pending} timedOut={timedOut} result={result} />
        <div className="min-w-0 flex-1">
          <div className="text-section font-semibold text-fg">{title}</div>
          <div className="mt-0.5 text-meta text-faint">{subtitle}</div>
          {orderNoToCopy && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-caption text-faint">
              <span>订单号</span>
              <CopyChip value={orderNoToCopy} label={orderNoToCopy} className="bg-surface text-fg" />
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <RecoveryBannerActions
          pending={pending}
          timedOut={timedOut}
          result={result}
          checking={checking}
          onManualRefresh={onManualRefresh}
          onDismiss={onDismiss}
          onClearResult={onClearResult}
        />
      </div>
    </div>
  );
}

/** 手机跳出收银台再返回时的全局查单入口；不依赖原支付弹窗仍挂载。 */
export function PendingPaymentRecovery({
  auth,
  onPaid,
}: {
  auth: AuthSession;
  onPaid: () => void;
}) {
  const [pending, setPending] = useState<PendingPayment | null>(() => {
    const fromUrl = pendingPaymentFromUrl();
    if (fromUrl) {
      savePendingPayment(fromUrl);
      return fromUrl;
    }
    return loadPendingPayment();
  });
  const [timedOut, setTimedOut] = useState(false);
  const [checking, setChecking] = useState(false);
  const [manualHint, setManualHint] = useState<string | null>(null);
  const [result, setResult] = useState<RecoveryResult>(null);

  useEffect(() => {
    stripOrderParamsFromUrl();
  }, []);

  const handleTimeout = useCallback(() => {
    setTimedOut(true);
    setManualHint(null);
  }, []);

  const applyOrderOutcome = useCallback(
    (target: PendingPayment, status: string): "paid" | "failed" | "pending" => {
      if (status === "paid") {
        clearPendingPayment(target.orderNo);
        setPending(null);
        setTimedOut(false);
        setManualHint(null);
        setResult({ kind: "paid", label: target.label });
        onPaid();
        window.dispatchEvent(new Event("openclaude:billing-paid"));
        return "paid";
      }
      if (status === "expired" || status === "canceled" || status === "cancelled") {
        clearPendingPayment(target.orderNo);
        setPending(null);
        setTimedOut(false);
        setManualHint(null);
        setResult({
          kind: "failed",
          message: "订单已失效，请重新发起支付；若已扣款请凭订单号联系客服。",
          orderNo: target.orderNo,
        });
        return "failed";
      }
      return "pending";
    },
    [onPaid],
  );

  usePendingPaymentPolling(auth, pending, timedOut, applyOrderOutcome, handleTimeout);

  const handleManualRefresh = useCallback(
    async (target: PendingPayment) => {
      if (checking) return;
      setChecking(true);
      setManualHint(null);
      try {
        const order = await api.getOrder(auth, target.orderNo);
        const outcome = applyOrderOutcome(target, order.status);
        if (outcome === "pending") {
          setManualHint("暂未查询到到账结果，请稍后再试或复制订单号联系客服核对。");
        }
      } catch {
        setManualHint("查单失败，请检查网络后重试，或复制订单号联系客服核对。");
      } finally {
        setChecking(false);
      }
    },
    [applyOrderOutcome, auth, checking],
  );

  const handleDismiss = useCallback(() => {
    if (!pending) return;
    clearPendingPayment(pending.orderNo);
    setPending(null);
    setTimedOut(false);
    setManualHint(null);
    setResult({ kind: "dismissed", label: pending.label, orderNo: pending.orderNo });
  }, [pending]);

  if (!pending && !result) return null;

  return (
    <PendingPaymentBanner
      pending={pending}
      timedOut={timedOut}
      result={result}
      manualHint={manualHint}
      checking={checking}
      onManualRefresh={(target) => void handleManualRefresh(target)}
      onDismiss={handleDismiss}
      onClearResult={(clearHint) => {
        setResult(null);
        if (clearHint) setManualHint(null);
      }}
    />
  );
}
