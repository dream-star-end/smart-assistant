import { Check, Copy, ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { reportClientFrictionOnce } from "../clientFriction";
import { savePendingPayment, type PendingPayment } from "../pendingPayment";
import { qrDataUrl } from "../qr";
import { formatCentsYuan } from "../utils";
import { Alert, Button, Input, Spinner, buttonVariants, useToast } from "../../components/ui";

export type PaymentClientKind = "desktop" | "mobile" | "wechat";

type PaymentNavigator = Pick<Navigator, "maxTouchPoints" | "platform" | "userAgent"> & {
  userAgentData?: { mobile?: boolean };
};

const MOBILE_UA = /Android|iPhone|iPad|iPod|IEMobile|Mobile|Opera Mini|webOS/i;
const MOBILE_PAYMENT_ALLOWED_DOMAINS = [
  "xunhupay.com",
  "hupijiao.com",
  "dpweixin.com",
  "tenpay.com",
  "weixin.qq.com",
] as const;
const ORDER_NO_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function isAllowedMobilePaymentHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  if (!normalized) return false;
  return MOBILE_PAYMENT_ALLOWED_DOMAINS.some(
    (domain) => normalized === domain || normalized.endsWith(`.${domain}`),
  );
}

export function safeMobilePaymentUrl(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (!url.hostname || url.username || url.password) return null;
  if (!isAllowedMobilePaymentHost(url.hostname)) return null;
  return url.toString();
}

type ResolvedQr = {
  src: string | null;
  isWeixinNative: boolean;
  encodeFailed: boolean;
};

function resolvePaymentQr(rawUrl: string): ResolvedQr {
  const raw = rawUrl.trim();
  if (!raw) return { src: null, isWeixinNative: false, encodeFailed: false };
  if (/^(https?:\/\/|data:image\/)/i.test(raw)) {
    return { src: raw, isWeixinNative: false, encodeFailed: false };
  }
  if (/^weixin:\/\//i.test(raw)) {
    try {
      return { src: qrDataUrl(raw, 220), isWeixinNative: true, encodeFailed: false };
    } catch {
      return { src: null, isWeixinNative: true, encodeFailed: true };
    }
  }
  return { src: null, isWeixinNative: false, encodeFailed: true };
}

/** 同步识别终端，仅用于给二维码配正确操作提示。 */
export function paymentClientKind(
  nav: PaymentNavigator | undefined = typeof navigator === "undefined"
    ? undefined
    : (navigator as PaymentNavigator),
): PaymentClientKind {
  if (!nav) return "desktop";
  // 微信 WebView 也是 mobile；必须先判微信，避免被 userAgentData.mobile 提前吃掉。
  if (/MicroMessenger/i.test(nav.userAgent)) return "wechat";
  if (nav.userAgentData?.mobile === true || MOBILE_UA.test(nav.userAgent)) return "mobile";
  // iPadOS 的 Safari 可能伪装成 Macintosh；限定 MacIntel + 多点触控，避免泛化触摸屏判断。
  if (nav.platform === "MacIntel" && nav.maxTouchPoints > 1) return "mobile";
  return "desktop";
}

/** 当前订单恢复 URL（含 order_no），系统浏览器打开后 PendingPaymentRecovery 可续轮询。 */
export function paymentRecoveryUrl(
  orderNo: string,
  href: string = typeof window === "undefined" ? "https://localhost/" : window.location.href,
): string {
  const url = new URL(href);
  if (ORDER_NO_PATTERN.test(orderNo)) url.searchParams.set("order_no", orderNo);
  return url.toString();
}

export function remainingPaymentMs(expiresAt: string | undefined, now = Date.now()): number {
  if (!expiresAt) return 0;
  const t = new Date(expiresAt).getTime();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, t - now);
}

export function formatPaymentCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** 支付入口：兼容微信商家支付 V3（weixin:// Native 二维码 + mobileUrl=null）与虎皮椒备选通道。 */
export function HupijiaoPaymentEntry({
  qrcodeUrl,
  mobileUrl,
  pendingPayment,
  amountCents,
  expiresAt,
  onReorder,
  token,
}: {
  qrcodeUrl: string;
  mobileUrl: string | null;
  pendingPayment: PendingPayment;
  amountCents?: string;
  expiresAt?: string;
  onReorder?: () => void;
  token?: string | null;
}) {
  const client = paymentClientKind();
  const toast = useToast();
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  // 二维码是第三方图片或本地编码数据，加载/编码失败时不能只剩一张裂图（审计 SET-31）：给出说明与「重新获取」。
  const [qrFailed, setQrFailed] = useState(false);
  const remaining = expiresAt ? remainingPaymentMs(expiresAt, now) : null;
  const expired = remaining === 0;
  const recoveryUrl = paymentRecoveryUrl(pendingPayment.orderNo);
  const resolvedQr = useMemo(() => resolvePaymentQr(qrcodeUrl), [qrcodeUrl]);
  const qrBroken = qrFailed || resolvedQr.encodeFailed;
  const hasValidQr = Boolean(resolvedQr.src) && !qrBroken;
  const safeMobileHref = safeMobilePaymentUrl(mobileUrl);
  const showsQrCard =
    !expired &&
    hasValidQr &&
    (client === "desktop" || ((client === "mobile" || client === "wechat") && mobileUrl === null));

  // 换了订单（重新下单）→ 新的二维码 URL，失败态复位。
  useEffect(() => {
    void qrcodeUrl; // Each replacement order invalidates the previous QR state.
    setQrFailed(false);
    setCopyFailed(false);
    setCopied(false);
  }, [qrcodeUrl]);

  useEffect(() => {
    if (!expiresAt) return;
    if (remainingPaymentMs(expiresAt) <= 0) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [expiresAt]);

  async function copyRecoveryLink() {
    savePendingPayment(pendingPayment);
    const url = paymentRecoveryUrl(pendingPayment.orderNo);
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      setCopied(false);
      setCopyFailed(true);
      toast("自动复制失败，请长按下方链接手动复制", "error");
    }
  }

  const meta = (
    <div className="flex w-full flex-col items-center gap-1.5 text-center" data-testid="payment-order-meta">
      {amountCents ? (
        <div
          className="text-xl font-semibold tracking-tight tabular-nums text-fg"
          data-testid="payment-order-amount"
        >
          {formatCentsYuan(amountCents)}
        </div>
      ) : null}
      {remaining != null ? (
        <p
          className="oc-surface-recessed rounded-full px-3 py-0.5 text-caption font-medium tabular-nums text-muted"
          data-testid="payment-countdown"
        >
          {expired
            ? "订单已过期，请重新下单"
            : `剩余有效时间 ${formatPaymentCountdown(remaining)} · 过期后请重新下单`}
        </p>
      ) : (
        <p className="text-meta text-faint">过期后请重新下单</p>
      )}
    </div>
  );

  const reorderBtn = onReorder ? (
    <Button
      variant="primary"
      size="md"
      className="w-full"
      data-testid="payment-reorder"
      onClick={() => onReorder()}
    >
      重新下单
    </Button>
  ) : null;

  const qrFailedView = (
    <div className="flex w-full flex-col items-center gap-2">
      {meta}
      <Alert tone="warning" className="w-full text-meta" data-testid="payment-qr-failed">
        二维码加载失败，请检查网络后重新获取；若已完成支付，到账后会自动确认。
      </Alert>
      {onReorder ? (
        <Button
          variant="secondary"
          size="md"
          className="w-full"
          data-testid="payment-qr-retry"
          onClick={() => onReorder()}
        >
          <RefreshCw size={16} /> 重新获取二维码
        </Button>
      ) : null}
    </div>
  );

  useEffect(() => {
    if (!showsQrCard) return;
    reportClientFrictionOnce(
      `payment:qr_shown:${pendingPayment.orderNo}`,
      {
        surface: "payment",
        stage: "qr_shown",
        code: "QR_SHOWN",
        outcome: "succeeded",
        sessionId: pendingPayment.orderNo,
      },
      token,
    );
  }, [showsQrCard, pendingPayment.orderNo, token]);

  if (client === "wechat") {
    if (mobileUrl === null) {
      if (expired) {
        return (
          <div className="flex w-full flex-col items-center gap-2">
            {meta}
            {reorderBtn}
          </div>
        );
      }
      if (qrBroken) {
        return qrFailedView;
      }
      if (resolvedQr.src) {
        return (
          <>
            {meta}
            <div className="oc-surface-card rounded-2xl bg-white p-3.5">
              <img
                src={resolvedQr.src}
                alt="微信支付二维码"
                width={200}
                height={200}
                className="size-[200px] rounded-md object-contain"
                onError={() => setQrFailed(true)}
              />
            </div>
            <p className="text-center text-meta text-muted" data-testid="wechat-qr-hint">
              长按二维码识别或截屏扫码支付
            </p>
            <div className="flex items-center gap-1.5 text-meta text-faint">
              <Spinner size={13} /> 到账后自动确认…
            </div>
          </>
        );
      }
    }
    return (
      <div className="flex w-full flex-col items-center gap-2">
        {meta}
        <Alert tone="warning" className="w-full text-meta" data-testid="wechat-payment-browser-hint">
          当前支付通道不支持在微信内直接发起，请复制链接后在系统浏览器打开。
        </Alert>
        {expired ? (
          reorderBtn
        ) : (
          <>
            <Button
              variant="primary"
              size="md"
              className="w-full"
              data-testid="wechat-copy-payment-link"
              onClick={() => void copyRecoveryLink()}
            >
              {copied ? <Check size={16} strokeWidth={2} /> : <Copy size={16} strokeWidth={1.75} />}{" "}
              {copied ? "已复制" : "复制链接"}
            </Button>
            {copyFailed && (
              <div className="w-full space-y-1.5" data-testid="wechat-copy-fallback">
                <p className="text-caption text-warning">
                  自动复制受限，请长按或全选下方链接手动复制：
                </p>
                <Input
                  readOnly
                  value={recoveryUrl}
                  aria-label="支付恢复链接"
                  onFocus={(e) => e.currentTarget.select()}
                  onClick={(e) => e.currentTarget.select()}
                  className="font-mono text-base md:text-sm"
                />
              </div>
            )}
            <p className="text-center text-meta text-faint">
              在系统浏览器打开后自动恢复本次订单
            </p>
          </>
        )}
      </div>
    );
  }

  if (expired) {
    return (
      <div className="flex w-full flex-col items-center gap-2">
        {meta}
        {reorderBtn}
      </div>
    );
  }

  if (client === "mobile") {
    if (safeMobileHref) {
      return (
        <div className="flex w-full flex-col items-center gap-2">
          {meta}
          <a
            href={safeMobileHref}
            className={buttonVariants({ variant: "primary", size: "md", className: "w-full" })}
            data-testid="mobile-payment-link"
            onClick={() => savePendingPayment(pendingPayment)}
          >
            <ExternalLink size={16} /> 前往微信支付
          </a>
          <p className="text-center text-meta text-faint">将跳转至微信支付，完成后返回本页自动确认。</p>
        </div>
      );
    }
    if (mobileUrl === null) {
      if (qrBroken) {
        return qrFailedView;
      }
      if (resolvedQr.src) {
        return (
          <>
            {meta}
            <div className="oc-surface-card rounded-2xl bg-white p-3.5">
              <img
                src={resolvedQr.src}
                alt="微信支付二维码"
                width={200}
                height={200}
                className="size-[200px] rounded-md object-contain"
                onError={() => setQrFailed(true)}
              />
            </div>
            <p className="text-center text-meta text-muted" data-testid="mobile-qr-hint">
              截屏保存后打开微信扫一扫支付，或使用另一台设备扫码
            </p>
            <div className="flex items-center gap-1.5 text-meta text-faint">
              <Spinner size={13} /> 到账后自动确认…
            </div>
          </>
        );
      }
    }
    return (
      <div className="flex w-full flex-col items-center gap-2">
        {meta}
        <Alert tone="warning" className="w-full text-meta" data-testid="mobile-payment-unavailable">
          当前订单无法在手机端发起，请改用电脑或另一台设备扫码支付。
        </Alert>
      </div>
    );
  }

  if (qrBroken || !resolvedQr.src) {
    return qrFailedView;
  }

  return (
    <>
      {meta}
      <div className="oc-surface-card rounded-2xl bg-white p-3.5">
        <img
          src={resolvedQr.src}
          alt="微信支付二维码"
          width={200}
          height={200}
          className="size-[200px] rounded-md object-contain"
          onError={() => setQrFailed(true)}
        />
      </div>
      <div className="flex items-center gap-1.5 text-meta text-muted">
        <Spinner size={13} /> 请用微信扫码支付，到账后自动确认…
      </div>
    </>
  );
}
