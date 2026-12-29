import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  FlaskConical,
  RefreshCw,
  ShieldCheck,
  Store,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiErrorMessage } from "../../lib/api";
import { qrDataUrl } from "../../lib/qr";
import { type PublicCheckoutDto, sitePayApi, sitePayChannel } from "../../lib/sitePayApi";
import { formatCentsYuan } from "../../lib/utils";
import { Alert, Badge, Button, Card, Skeleton, Spinner, TimeAgo, buttonVariants, useToast } from "../ui";

function remainingCheckoutMs(expiresAt: string | undefined, now = Date.now()): number {
  if (!expiresAt) return 0;
  const t = new Date(expiresAt).getTime();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, t - now);
}

function formatCheckoutCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";

const STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  pending: { label: "待支付", tone: "warning" },
  paid: { label: "支付成功", tone: "success" },
  expired: { label: "已过期", tone: "neutral" },
  refund_pending: { label: "退款处理中", tone: "warning" },
  refunded: { label: "已原路退回", tone: "danger" },
  canceled: { label: "已取消", tone: "neutral" },
};

const POLL_INTERVAL_MS = 3_000;
const MAX_POLL_DURATION_MS = 5 * 60 * 1000;

/**
 * 严格校验规范化绝对 HTTPS URL（用于回跳站点 returnUrl，修 #19）：
 * 拒绝相对路径、`http:`、`javascript:`、`//` 与携带内嵌凭据的链接。
 */
export function safeHttpsAbsoluteUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("/") || !/^https:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function isAllowedH5Hostname(hostname: string, allowedDomains: readonly string[]): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  if (!normalized) return false;
  return allowedDomains.some(
    (domain) => normalized === domain || normalized.endsWith(`.${domain}`),
  );
}

/**
 * 按支付通道严格校验 H5 支付跳转链接：
 * - 强制 `https:` 协议；
 * - 拒绝携带 `username`/`password` 凭据的 URL；
 * - 按 provider 执行点边界域名白名单校验，未知通道一律拒绝。
 */
export function safeProviderH5Url(
  raw: string | null | undefined,
  provider: string | null | undefined,
): string | null {
  const allowedDomains = sitePayChannel(provider)?.h5Domains;
  if (!allowedDomains || !raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("/") || !/^https:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    if (!isAllowedH5Hostname(parsed.hostname, allowedDomains)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function isRenderableImageUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return /^(https?:\/\/|data:image\/)/i.test(raw.trim());
}

function resolveCheckoutQr(rawUrl: string | null | undefined): {
  src: string | null;
  isWeixinNative: boolean;
  encodeFailed: boolean;
} {
  const raw = rawUrl?.trim();
  if (!raw) return { src: null, isWeixinNative: false, encodeFailed: false };
  if (isRenderableImageUrl(raw)) {
    return { src: raw, isWeixinNative: false, encodeFailed: false };
  }
  if (/^weixin:\/\//i.test(raw)) {
    try {
      return { src: qrDataUrl(raw, 220), isWeixinNative: true, encodeFailed: false };
    } catch {
      return { src: null, isWeixinNative: true, encodeFailed: true };
    }
  }
  return { src: null, isWeixinNative: false, encodeFailed: false };
}

export type SitePayCheckoutPageProps = {
  orderNo: string;
};

export function SitePayCheckoutPage({ orderNo }: SitePayCheckoutPageProps) {
  const toast = useToast();
  const [checkout, setCheckout] = useState<PublicCheckoutDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [mockBusy, setMockBusy] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [qrFailed, setQrFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [redirectSecs, setRedirectSecs] = useState<number | null>(null);
  const [pollTimedOut, setPollTimedOut] = useState(false);
  const pollStartedAtRef = useRef<number>(Date.now());

  const fetchCheckout = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setErr(null);
      }
      try {
        const res = await sitePayApi.getPublicCheckout(orderNo);
        setCheckout(res.checkout);
        setErr(null);
      } catch (e) {
        if (!silent) {
          setErr(apiErrorMessage(e, "无法获取收银台订单信息，请检查链接是否有效"));
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [orderNo],
  );

  const checkoutStatus = checkout?.status;
  const checkoutExpiresAt = checkout?.expiresAt;
  const checkoutQrcodeUrl = checkout?.qrcodeUrl;

  useEffect(() => {
    pollStartedAtRef.current = Date.now();
    setPollTimedOut(false);
    void fetchCheckout(false);
  }, [fetchCheckout]);

  useEffect(() => {
    if (checkoutStatus && checkoutStatus !== "pending") {
      setPollTimedOut(false);
    }
  }, [checkoutStatus]);

  useEffect(() => {
    if (checkoutQrcodeUrl !== undefined) {
      setQrFailed(false);
    }
  }, [checkoutQrcodeUrl]);

  // 倒计时刷新（仅 pending 时每秒更新）
  useEffect(() => {
    if (checkoutStatus !== "pending" || !checkoutExpiresAt) return;
    if (remainingCheckoutMs(checkoutExpiresAt) <= 0) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [checkoutStatus, checkoutExpiresAt]);

  // 每 3s 轮询订单状态（上限 5 分钟，超时后显式切为「同步超时」态并提示手动刷新）
  useEffect(() => {
    if (checkoutStatus !== "pending" || pollTimedOut) return;
    const id = window.setInterval(() => {
      if (Date.now() - pollStartedAtRef.current >= MAX_POLL_DURATION_MS) {
        window.clearInterval(id);
        setPollTimedOut(true);
        return;
      }
      void fetchCheckout(true);
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [checkoutStatus, fetchCheckout, pollTimedOut]);

  const handleManualRefresh = useCallback(() => {
    pollStartedAtRef.current = Date.now();
    setPollTimedOut(false);
    void fetchCheckout(false);
  }, [fetchCheckout]);

  // 支付成功后若存在严格 HTTPS 规范化 returnUrl，3 秒倒计时自动回跳
  const safeReturnUrl = safeHttpsAbsoluteUrl(checkout?.returnUrl);
  useEffect(() => {
    if (checkout?.status !== "paid" || !safeReturnUrl) {
      setRedirectSecs(null);
      return;
    }
    setRedirectSecs(3);
    const id = window.setInterval(() => {
      setRedirectSecs((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          window.clearInterval(id);
          window.location.assign(safeReturnUrl);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [checkout?.status, safeReturnUrl]);

  async function handleMockPay() {
    setMockBusy(true);
    try {
      await sitePayApi.mockPayOrder(orderNo);
      toast("模拟支付成功，正在同步订单状态", "success");
      await fetchCheckout(false);
    } catch (e) {
      toast(apiErrorMessage(e, "模拟支付失败", "toast"), "error");
    } finally {
      setMockBusy(false);
    }
  }

  async function handleCopyPaymentCode(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(true);
      toast("已复制支付链接", "success");
      window.setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      toast("复制失败，请手动复制", "error");
    }
  }

  const statusMeta = checkout
    ? (STATUS_META[checkout.status] ?? { label: checkout.status, tone: "neutral" as BadgeTone })
    : null;
  const remainingMs = checkout?.expiresAt ? remainingCheckoutMs(checkout.expiresAt, now) : 0;
  const isLocallyExpired = Boolean(
    checkout && checkout.status === "pending" && checkout.expiresAt && remainingMs <= 0,
  );
  const safeH5Url = safeProviderH5Url(checkout?.h5Url, checkout?.provider);
  const resolvedQr = useMemo(() => resolveCheckoutQr(checkout?.qrcodeUrl), [checkout?.qrcodeUrl]);
  const qrBroken = qrFailed || resolvedQr.encodeFailed;
  const hasQrImage = Boolean(resolvedQr.src);

  return (
    <div
      className="flex min-h-dvh flex-col items-center justify-center bg-bg px-4 py-8 text-fg"
      data-testid="site-pay-checkout-page"
    >
      <div className="w-full max-w-md space-y-4">
        {/* 顶部安全品牌栏 */}
        <div className="flex items-center justify-between px-1">
          <div className="flex items-center gap-2 text-meta font-semibold text-fg">
            <span className="oc-icon-badge oc-icon-badge-accent size-7 rounded-lg">
              <ShieldCheck size={15} aria-hidden="true" />
            </span>
            <span>微信支付</span>
          </div>
          <span className="text-caption text-faint">安全收款</span>
        </div>

        <Card padding="lg" className="space-y-5">
          {loading && !checkout ? (
            <div className="space-y-4">
              <Skeleton className="h-5 w-36" />
              <Skeleton className="h-8 w-48" />
              <Skeleton className="mx-auto size-48 rounded-2xl" />
            </div>
          ) : err && !checkout ? (
            <div className="space-y-4 py-2">
              <Alert tone="danger" icon={<AlertTriangle size={16} />} title="加载订单失败">
                {err}
              </Alert>
              <Button
                variant="secondary"
                size="md"
                className="w-full"
                onClick={() => void fetchCheckout(false)}
              >
                <RefreshCw size={15} aria-hidden="true" />
                重新加载
              </Button>
            </div>
          ) : checkout ? (
            <>
              {/* 站点与商品抬头 */}
              <div className="space-y-3 border-b border-border/80 pb-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="inline-flex items-center gap-1.5 text-caption font-medium text-muted">
                      <Store size={13} className="shrink-0 text-faint" aria-hidden="true" />
                      <span className="truncate" data-testid="checkout-site-title">
                        {checkout.siteTitle || checkout.slug}
                      </span>
                    </div>
                    <h1
                      className="text-title font-semibold tracking-tight text-fg"
                      data-testid="checkout-product-title"
                    >
                      {checkout.title}
                    </h1>
                  </div>
                  {statusMeta && (
                    <Badge tone={isLocallyExpired ? "neutral" : statusMeta.tone} data-testid="checkout-status-badge">
                      {isLocallyExpired ? "已过期" : statusMeta.label}
                    </Badge>
                  )}
                </div>

                <div className="oc-surface-recessed flex items-baseline justify-between gap-2 rounded-xl px-3.5 py-2.5">
                  <span className="text-caption text-muted">应付金额</span>
                  <span
                    className="text-xl font-semibold tracking-tight tabular-nums text-fg"
                    data-testid="checkout-amount"
                  >
                    {formatCentsYuan(checkout.amountCents)}
                  </span>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-faint">
                  <span className="font-mono">订单号：{checkout.orderNo}</span>
                  {checkout.status === "pending" && checkout.expiresAt && !isLocallyExpired && (
                    <span
                      className="inline-flex items-center gap-1 tabular-nums text-muted"
                      data-testid="checkout-countdown"
                    >
                      <Clock size={12} aria-hidden="true" />
                      剩余 {formatCheckoutCountdown(remainingMs)}
                    </span>
                  )}
                </div>
              </div>

              {/* 支付主区域 */}
              {checkout.status === "paid" ? (
                <CheckoutPaidState
                  checkout={checkout}
                  safeReturnUrl={safeReturnUrl}
                  redirectSecs={redirectSecs}
                />
              ) : checkout.status === "refund_pending" ? (
                <CheckoutRefundPendingState
                  safeReturnUrl={safeReturnUrl}
                  onRefresh={() => void fetchCheckout(false)}
                />
              ) : checkout.status === "expired" ||
                checkout.status === "canceled" ||
                checkout.status === "refunded" ||
                isLocallyExpired ? (
                <CheckoutClosedState status={checkout.status} safeReturnUrl={safeReturnUrl} />
              ) : (
                <div className="flex flex-col items-center gap-4">
                  <div className="flex w-full flex-col items-center gap-3">
                    {hasQrImage && resolvedQr.src && !qrBroken ? (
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
                    ) : qrBroken ? (
                      <Alert tone="warning" density="compact" className="w-full">
                        二维码加载失败，请检查网络后点击下方刷新；若已完成支付，到账后会自动确认。
                      </Alert>
                    ) : null}

                    {safeH5Url && (
                      <a
                        href={safeH5Url}
                        className={buttonVariants({
                          variant: "primary",
                          size: "md",
                          className: "w-full",
                        })}
                        data-testid="checkout-h5-link"
                      >
                        <ExternalLink size={15} aria-hidden="true" />
                        前往微信支付
                      </a>
                    )}

                    {checkout.qrcodeUrl && (resolvedQr.isWeixinNative || !hasQrImage) && (
                      <div className="oc-surface-recessed w-full space-y-2 rounded-xl border border-border/75 p-3">
                        <p className="text-caption font-medium text-muted">
                          {resolvedQr.isWeixinNative
                            ? "微信支付链接（可扫码支付，或复制链接备用）"
                            : "微信支付链接（可复制至微信内打开或扫码支付）"}
                        </p>
                        <div className="flex items-center gap-2">
                          <code className="min-w-0 flex-1 truncate font-mono text-caption text-fg">
                            {checkout.qrcodeUrl}
                          </code>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => void handleCopyPaymentCode(checkout.qrcodeUrl!)}
                          >
                            {copiedCode ? <Check size={13} /> : <Copy size={13} />}
                            {copiedCode ? "已复制" : "复制"}
                          </Button>
                        </div>
                      </div>
                    )}

                    {!hasQrImage && !safeH5Url && !checkout.qrcodeUrl && !checkout.devMockAvailable && (
                      <Alert tone="warning" density="compact" className="w-full">
                        支付凭证正在生成中，请稍候或点击下方刷新状态。
                      </Alert>
                    )}

                    {pollTimedOut ? (
                      <Alert
                        tone="warning"
                        density="compact"
                        className="w-full"
                        data-testid="checkout-poll-timeout"
                        title="同步超时"
                        action={
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={loading}
                            onClick={handleManualRefresh}
                          >
                            <RefreshCw size={13} aria-hidden="true" />
                            手动刷新结果
                          </Button>
                        }
                      >
                        自动查询已停止，如已完成付款请点击「手动刷新结果」核对最新订单状态。
                      </Alert>
                    ) : (
                      <div className="flex items-center gap-1.5 text-meta text-muted">
                        <Spinner size={13} />
                        <span>请完成支付，每 3 秒自动同步结果…</span>
                      </div>
                    )}
                  </div>

                  {/* 本地开发 Mock 模拟支付入口 */}
                  {checkout.devMockAvailable && (
                    <div className="w-full space-y-2 rounded-xl border border-warning/35 bg-warning-soft/50 p-3.5">
                      <div className="flex items-center gap-1.5 text-caption font-semibold text-warning">
                        <FlaskConical size={14} aria-hidden="true" />
                        <span>本地开发模拟支付通道已启用</span>
                      </div>
                      <p className="text-caption leading-relaxed text-muted">
                        仅在开发/测试环境可见，点击后将直接模拟支付成功。
                      </p>
                      <Button
                        variant="primary"
                        size="md"
                        className="w-full"
                        loading={mockBusy}
                        onClick={() => void handleMockPay()}
                        data-testid="site-pay-mock-btn"
                      >
                        <FlaskConical size={15} aria-hidden="true" />
                        本地模拟支付成功
                      </Button>
                    </div>
                  )}

                  <div className="flex w-full items-center justify-between border-t border-border/70 pt-3">
                    {safeReturnUrl ? (
                      <a
                        href={safeReturnUrl}
                        className="inline-flex items-center gap-1 text-caption font-medium text-muted transition-colors hover:text-fg"
                      >
                        <ArrowLeft size={13} aria-hidden="true" />
                        取消并返回
                      </a>
                    ) : (
                      <span className="text-caption text-faint">付款后将自动确认</span>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={handleManualRefresh}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      手动刷新结果
                    </Button>
                  </div>
                </div>
              )}
            </>
          ) : null}
        </Card>

        <p className="px-2 text-center text-caption text-faint">
          本订单由平台托管收款，保障交易安全。
        </p>
      </div>
    </div>
  );
}

function CheckoutPaidState({
  checkout,
  safeReturnUrl,
  redirectSecs,
}: {
  checkout: PublicCheckoutDto;
  safeReturnUrl: string | null;
  redirectSecs: number | null;
}) {
  return (
    <div className="flex flex-col items-center gap-3 py-4 text-center" data-testid="checkout-paid-state">
      <span className="oc-icon-badge oc-icon-badge-success size-12 rounded-2xl">
        <CheckCircle2 size={24} aria-hidden="true" />
      </span>
      <div className="space-y-1">
        <h2 className="text-title font-semibold text-fg">支付已完成</h2>
        <p className="text-meta text-muted">
          实付 {formatCentsYuan(checkout.amountCents)}
          {checkout.paidAt ? (
            <>
              {" "}
              · <TimeAgo value={checkout.paidAt} format="relative" />
            </>
          ) : null}
        </p>
      </div>
      {safeReturnUrl ? (
        <div className="w-full space-y-2 pt-2">
          <a
            href={safeReturnUrl}
            className={buttonVariants({ variant: "primary", size: "md", className: "w-full" })}
            data-testid="checkout-return-link"
          >
            <ArrowLeft size={15} aria-hidden="true" />
            返回原站点
          </a>
          {redirectSecs !== null && redirectSecs > 0 && (
            <p className="text-caption tabular-nums text-faint">{redirectSecs} 秒后自动返回站点…</p>
          )}
        </div>
      ) : (
        <p className="text-caption text-faint">您现在可以返回原页面继续使用服务。</p>
      )}
    </div>
  );
}

function CheckoutRefundPendingState({
  safeReturnUrl,
  onRefresh,
}: {
  safeReturnUrl: string | null;
  onRefresh: () => void;
}) {
  return (
    <div className="flex flex-col items-center gap-3 py-4 text-center" data-testid="checkout-refund-pending-state">
      <span className="oc-icon-badge oc-icon-badge-warning size-12 rounded-2xl">
        <Clock size={24} aria-hidden="true" />
      </span>
      <div className="space-y-1">
        <h2 className="text-title font-semibold text-fg">退款处理中</h2>
        <p className="text-meta leading-relaxed text-muted">
          退款申请正在处理中，完成后将原路退回您的付款账户。
        </p>
      </div>
      <div className="flex w-full flex-col gap-2 pt-1">
        <Button variant="secondary" size="md" className="w-full" onClick={onRefresh}>
          <RefreshCw size={14} aria-hidden="true" />
          刷新退款进度
        </Button>
        {safeReturnUrl && (
          <a href={safeReturnUrl} className={buttonVariants({ variant: "ghost", size: "md", className: "w-full" })}>
            <ArrowLeft size={15} aria-hidden="true" />
            返回原站点
          </a>
        )}
      </div>
    </div>
  );
}

function CheckoutClosedState({
  status,
  safeReturnUrl,
}: {
  status: PublicCheckoutDto["status"];
  safeReturnUrl: string | null;
}) {
  const title = status === "refunded" ? "已原路退回" : status === "canceled" ? "订单已取消" : "订单已过期";
  const desc = status === "refunded" ? "该笔订单款项已确认原路退回。" : "请返回原站点重新发起支付。";
  return (
    <div className="flex flex-col items-center gap-3 py-4 text-center">
      <span className="oc-icon-badge oc-icon-badge-danger size-12 rounded-2xl">
        <XCircle size={24} aria-hidden="true" />
      </span>
      <div className="space-y-1">
        <h2 className="text-title font-semibold text-fg">{title}</h2>
        <p className="text-meta text-muted">{desc}</p>
      </div>
      {safeReturnUrl && (
        <a
          href={safeReturnUrl}
          className={buttonVariants({ variant: "secondary", size: "md", className: "mt-1 w-full" })}
        >
          <ArrowLeft size={15} aria-hidden="true" />
          返回原站点
        </a>
      )}
    </div>
  );
}
