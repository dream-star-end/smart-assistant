import { Check, RefreshCw } from "lucide-react";
import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import type { AuthSession, OrgTopupResult } from "../../lib/types";
import { cn, formatCentsYuan, formatCredits } from "../../lib/utils";
import { HupijiaoPaymentEntry } from "../../lib/payment/HupijiaoPaymentEntry";
import { Alert, Button, CopyChip, Modal, Spinner, useConfirm } from "../ui";
import { OrgPaymentRecoveryActions } from "./OrgPayQr";
import { orgErrText } from "./orgShared";

const POLL_INTERVAL_MS = 3000;
/** 二维码轮询上限（防悬挂）：超时后停轮询并提示手动核对或联系客服。 */
export const ORG_TOPUP_POLL_MAX_MS = 5 * 60 * 1000;
/** 大额充值二次确认门槛：≥ ¥1,000（100,000 分）。 */
export const LARGE_TOPUP_CONFIRM_CENTS = 100_000n;

/** 预设充值面额（元）。 */
const PRESETS_YUAN = ["100", "500", "1000", "2000", "5000"];

/**
 * 元（字符串输入）→ 分（字符串大数）。纯字符串 / BigInt，绝不经浮点。
 * 允许 "123" 或 "123.4" / "123.45"（最多两位小数）。非法或 ≤0 返回 null。
 * 导出供单测覆盖换算边界。
 */
export function yuanToCents(input: string): string | null {
  const s = input.trim();
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const frac = (m[2] ?? "").padEnd(2, "0");
  try {
    const cents = BigInt(m[1]) * 100n + BigInt(frac || "0");
    return cents > 0n ? cents.toString() : null;
  } catch {
    return null;
  }
}

/**
 * 组织充值预估到账积分（平台标准比例：1 分 = 1 积分，即 ¥1 = 100 积分，约合 ¥100 / 万积分）。
 * 纯字符串 / BigInt 校验，非法或非正返回 null。
 */
export function estimateTopupCredits(amountCents: string): string | null {
  const s = amountCents.trim();
  if (!/^\d+$/.test(s)) return null;
  try {
    const v = BigInt(s);
    return v > 0n ? v.toString() : null;
  } catch {
    return null;
  }
}

/** 两个字符串大数比较：a > b。非法项按 0 处理。 */
function gt(a: string, b: string): boolean {
  const norm = (v: string) => (/^-?\d+$/.test(v) ? v : "0");
  try {
    return BigInt(norm(a)) > BigInt(norm(b));
  } catch {
    return false;
  }
}

/**
 * 到账积分 = 到账后余额 − 基线（字符串大数相减）。非法或非正返回 null。
 * 当订单接口未返回 credits 时，作为余额差值兜底展示。
 */
export function creditedDelta(after: string, baseline: string): string | null {
  const norm = (v: string) => (/^-?\d+$/.test(v) ? v : "0");
  try {
    const delta = BigInt(norm(after)) - BigInt(norm(baseline));
    return delta > 0n ? delta.toString() : null;
  } catch {
    return null;
  }
}

type TopupOrderWithExpiry = OrgTopupResult & { expiresAt?: string };

type Stage =
  | { kind: "input" }
  | { kind: "qr"; result: TopupOrderWithExpiry; amountCents: string; baseline: string }
  | { kind: "paid"; amountCents: string; credited: string | null };

function TopupInputStage({
  amount,
  amountCents,
  estimatedCredits,
  creating,
  onAmountChange,
  onSubmit,
}: {
  amount: string;
  amountCents: string | null;
  estimatedCredits: string | null;
  creating: boolean;
  onAmountChange: (next: string) => void;
  onSubmit: () => void;
}) {
  return (
    <div className="flex flex-col gap-3.5">
      <div>
        <label
          htmlFor="org-topup-amount"
          className="mb-1.5 block text-meta font-medium text-muted"
        >
          充值金额（元）
        </label>
        <div className="oc-field-control flex items-center gap-2 rounded-xl border border-border-control/30 px-3.5 focus-within:border-accent focus-within:ring-2 focus-within:ring-ring/20">
          <span className="text-lg font-semibold text-faint">¥</span>
          <input
            id="org-topup-amount"
            inputMode="decimal"
            value={amount}
            onChange={(e) => onAmountChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onSubmit();
              }
            }}
            placeholder="输入充值金额"
            className="h-11 w-full bg-transparent text-lg font-semibold tabular-nums text-fg outline-none placeholder:font-normal placeholder:text-fg/40 placeholder:text-sm"
          />
        </div>
        {amountCents && estimatedCredits && (
          <p
            className="mt-1.5 text-caption tabular-nums text-muted"
            data-testid="org-topup-estimate"
          >
            实付 <span className="font-medium text-fg">{formatCentsYuan(amountCents)}</span>
            {" · "}预计到账{" "}
            <span className="font-semibold text-accent">
              {formatCredits(estimatedCredits)} 积分
            </span>
            （¥1 = 100 积分，约合 ¥100 / 万积分）
          </p>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        {PRESETS_YUAN.map((y) => (
          <button
            key={y}
            type="button"
            onClick={() => onAmountChange(y)}
            className={cn(
              // 触屏补 44px 命中高(t-762 settings#5:此前 28px);桌面 hover 可用时零变化。
              "oc-btn-tactile rounded-full border px-3.5 py-1.5 text-meta font-medium tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
              amount === y
                ? "oc-badge-craft border-accent bg-accent-soft text-accent"
                : "oc-surface-card text-muted hover:border-border-strong hover:text-fg",
            )}
          >
            ¥{y}
          </button>
        ))}
      </div>

      <Button variant="primary" onClick={onSubmit} disabled={!amountCents || creating}>
        {creating ? <Spinner size={15} /> : null}
        发起充值
      </Button>
      <p
        className="oc-surface-recessed rounded-lg px-3 py-2 text-caption leading-relaxed text-faint"
        data-testid="org-topup-rate-note"
      >
        组织钱包充值按平台标准比例（¥1 = 100 积分，约合 ¥100 / 万积分）实时折算，支付成功后即时入账组织钱包，
        可在「概览 → 组织钱包余额」与「账单与发票」中核对到账记录。
      </p>
    </div>
  );
}

function TopupQrStage({
  stage,
  showRecovery,
  checking,
  creating,
  onManualCheck,
  onReorder,
  onBack,
}: {
  stage: Extract<Stage, { kind: "qr" }>;
  showRecovery: boolean;
  checking: boolean;
  creating: boolean;
  onManualCheck: () => void;
  onReorder: () => void;
  onBack: () => void;
}) {
  const estCredits = estimateTopupCredits(stage.amountCents);
  return (
    <div className="flex flex-col items-center gap-3.5">
      <div className="oc-surface-recessed w-full rounded-xl px-4 py-3 text-center">
        <div className="text-xl font-semibold tracking-tight tabular-nums text-fg">
          {formatCentsYuan(stage.amountCents)}
        </div>
        {estCredits && (
          <div className="mt-0.5 text-caption tabular-nums text-muted">
            预计入账 {formatCredits(estCredits)} 积分
          </div>
        )}
        {stage.result.orderNo && (
          <div className="mt-1.5 flex items-center justify-center gap-1.5 text-caption text-faint">
            <span>订单号</span>
            <CopyChip
              value={stage.result.orderNo}
              label={stage.result.orderNo}
              className="bg-surface text-fg"
            />
          </div>
        )}
      </div>
      <div className="oc-surface-card flex w-full flex-col items-center rounded-xl p-4">
        <HupijiaoPaymentEntry
          qrcodeUrl={stage.result.qr}
          mobileUrl={stage.result.mobileUrl}
          pendingPayment={{ orderNo: stage.result.orderNo, label: "组织充值" }}
          expiresAt={stage.result.expiresAt}
          onReorder={onReorder}
        />
      </div>
      {showRecovery && (
        <OrgPaymentRecoveryActions
          checking={checking}
          onManualCheck={onManualCheck}
          onReorder={onReorder}
          reorderBusy={creating}
          checkTestId="org-topup-manual-check"
          reorderTestId="org-topup-reorder"
        />
      )}
      <Button variant="ghost" size="sm" onClick={onBack} className="text-muted">
        <RefreshCw size={14} /> 改充值金额
      </Button>
    </div>
  );
}

function TopupPaidStage({
  amountCents,
  credited,
  onClose,
}: {
  amountCents: string;
  credited: string | null;
  onClose: () => void;
}) {
  return (
    <div className="oc-surface-card flex flex-col items-center gap-3 rounded-xl px-5 py-6 text-center">
      <span className="oc-icon-badge oc-icon-badge-success size-12 rounded-2xl">
        <Check size={24} strokeWidth={2.25} />
      </span>
      <div className="text-title font-semibold tabular-nums text-fg">
        已到账 {formatCentsYuan(amountCents)}
      </div>
      <p className="text-meta text-muted" data-testid="org-topup-credited">
        {credited
          ? `入账 ${formatCredits(credited)} 积分，组织钱包余额已更新。`
          : "组织钱包余额已更新。"}
      </p>
      <Button variant="primary" size="sm" onClick={onClose} className="mt-1">
        完成
      </Button>
    </div>
  );
}

async function pollTopupOrderOnce(
  auth: AuthSession,
  orderNo: string,
  baseline: string,
): Promise<{ status: "paid"; credited: string | null } | { status: "expired" | "pending" }> {
  if (orderNo && typeof api.getOrder === "function") {
    try {
      const order = await api.getOrder(auth, orderNo);
      if (order?.status === "paid") {
        let credited =
          order.credits && /^\d+$/.test(order.credits) && BigInt(order.credits) > 0n
            ? order.credits
            : null;
        if (!credited) {
          try {
            credited = creditedDelta(await api.getOrgBalance(auth), baseline);
          } catch {
            /* ignore */
          }
        }
        return { status: "paid", credited };
      }
      if (
        order?.status === "expired" ||
        order?.status === "canceled" ||
        order?.status === "cancelled"
      ) {
        return { status: "expired" };
      }
      if (order && typeof order.status === "string") {
        return { status: "pending" };
      }
    } catch {
      /* 查单端点不可用时兜底查组织余额 */
    }
  }
  const now = await api.getOrgBalance(auth);
  if (gt(now, baseline)) {
    return { status: "paid", credited: creditedDelta(now, baseline) };
  }
  return { status: "pending" };
}

function useTopupQrPoll({
  stage,
  pollRef,
  stopPoll,
  checkPaymentStatus,
  onTimeout,
}: {
  stage: Stage;
  pollRef: MutableRefObject<number | null>;
  stopPoll: () => void;
  checkPaymentStatus: (
    orderNo: string,
    cents: string,
    baseline: string,
  ) => Promise<"paid" | "expired" | "pending">;
  onTimeout: () => void;
}) {
  useEffect(() => {
    if (stage.kind !== "qr") return;
    const { baseline, amountCents: cents, result } = stage;
    const startedAt = Date.now();
    stopPoll();
    let cancelled = false;
    let inflight = false;
    const tick = async () => {
      if (inflight || cancelled) return;
      if (Date.now() - startedAt > ORG_TOPUP_POLL_MAX_MS) {
        stopPoll();
        if (!cancelled) onTimeout();
        return;
      }
      inflight = true;
      try {
        await checkPaymentStatus(result.orderNo, cents, baseline);
      } catch {
        // 单次轮询失败不致命（网络抖动 / 端点暂不可用），下个 tick 继续。
      } finally {
        inflight = false;
      }
    };
    pollRef.current = window.setInterval(tick, POLL_INTERVAL_MS);
    void tick();
    return () => {
      cancelled = true;
      stopPoll();
    };
  }, [stage, checkPaymentStatus, onTimeout, pollRef, stopPoll]);
}

/**
 * 组织充值（三段）：填额 → 扫码 → 到账。金额/积分全程字符串大数（yuanToCents / BigInt，
 * 绝不数值化）。
 * - 付款前按平台标准比例（¥1 = 100 积分，约合 ¥100 / 万积分）实时展示预计到账积分；
 * - ≥ ¥1,000 大额充值在下单前触发二次核对确认；
 * - 到账判定优先轮询 GET /api/payment/orders/:order_no（api.getOrder），精准识别
 *   paid / expired / canceled，避免团队并发消费干扰余额基线；无 orderNo 时兜底查余额。
 */
export function OrgTopupDialog({
  open,
  auth,
  baselineCredits,
  onClose,
  onPaid,
}: {
  open: boolean;
  auth: AuthSession;
  /** 打开时的组织钱包余额（到账检测基线兜底）。 */
  baselineCredits: string;
  onClose: () => void;
  /** 到账后回调（刷新概览 / 顶栏）。 */
  onPaid: () => void;
}) {
  const [stage, setStage] = useState<Stage>({ kind: "input" });
  const [amount, setAmount] = useState("");
  const [creating, setCreating] = useState(false);
  const [checking, setChecking] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [orderExpired, setOrderExpired] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);
  const [confirm, confirmEl] = useConfirm();

  const stopPoll = useCallback(() => {
    if (pollRef.current != null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  // 关闭面板：复位到填额段并清轮询（下次打开是干净状态）。
  useEffect(() => {
    if (!open) {
      stopPoll();
      setStage({ kind: "input" });
      setAmount("");
      setErr(null);
      setCreating(false);
      setChecking(false);
      setTimedOut(false);
      setOrderExpired(false);
    }
  }, [open, stopPoll]);

  // 卸载时兜底清轮询。
  useEffect(() => () => stopPoll(), [stopPoll]);

  const amountCents = yuanToCents(amount);
  const estimatedCredits = amountCents ? estimateTopupCredits(amountCents) : null;

  const createTopupOrder = useCallback(
    async (cents: string) => {
      setErr(null);
      setTimedOut(false);
      setOrderExpired(false);
      setCreating(true);
      try {
        const result = (await api.orgTopup(auth, cents)) as TopupOrderWithExpiry;
        // 基线优先取实时余额（防概览快照过期）；失败则用打开时快照。
        let baseline = baselineCredits;
        try {
          baseline = await api.getOrgBalance(auth);
        } catch {
          /* getOrgBalance 不可用：退化用快照基线 */
        }
        setStage({ kind: "qr", result, amountCents: cents, baseline });
      } catch (e) {
        setErr(orgErrText(e, "发起充值失败，请稍后重试。"));
      } finally {
        setCreating(false);
      }
    },
    [auth, baselineCredits],
  );

  const submit = useCallback(async () => {
    if (creating) return;
    const cents = yuanToCents(amount);
    if (!cents) {
      setErr("请输入有效充值金额（元，最多两位小数）。");
      return;
    }
    const est = estimateTopupCredits(cents);
    if (BigInt(cents) >= LARGE_TOPUP_CONFIRM_CENTS) {
      const ok = await confirm({
        title: "确认发起大额组织充值？",
        body: `本次充值金额为 ${formatCentsYuan(cents)}${est ? `（预计到账约 ${formatCredits(est)} 积分）` : ""}，支付成功后将直接入账组织钱包。请核对金额后再下单。`,
        confirmText: "确认并下单",
        cancelText: "返回核对",
      });
      if (ok !== true) return;
    }
    await createTopupOrder(cents);
  }, [amount, confirm, createTopupOrder, creating]);

  const checkPaymentStatus = useCallback(
    async (
      orderNo: string,
      cents: string,
      baseline: string,
    ): Promise<"paid" | "expired" | "pending"> => {
      const outcome = await pollTopupOrderOnce(auth, orderNo, baseline);
      if (outcome.status === "paid") {
        stopPoll();
        setTimedOut(false);
        setOrderExpired(false);
        setErr(null);
        setStage({ kind: "paid", amountCents: cents, credited: outcome.credited });
        onPaid();
        return "paid";
      }
      if (outcome.status === "expired") {
        stopPoll();
        setOrderExpired(true);
        setErr("订单已失效，请重新下单。若您已完成扣款，请复制订单号联系客服核对。");
        return "expired";
      }
      return "pending";
    },
    [auth, onPaid, stopPoll],
  );

  const handlePollTimeout = useCallback(() => {
    setTimedOut(true);
    setErr("等待支付结果超时。若已完成扣款，请点击下方「我已支付，立即核对」或复制订单号联系客服。");
  }, []);

  // 进入 QR 段：优先轮询订单状态接口判定到账，避免并发消费干扰余额基线。
  useTopupQrPoll({
    stage,
    pollRef,
    stopPoll,
    checkPaymentStatus,
    onTimeout: handlePollTimeout,
  });

  const handleManualCheck = useCallback(async () => {
    if (stage.kind !== "qr" || checking) return;
    setChecking(true);
    try {
      const outcome = await checkPaymentStatus(
        stage.result.orderNo,
        stage.amountCents,
        stage.baseline,
      );
      if (outcome === "pending") {
        setErr("暂未查询到到账记录，请稍候几秒再试，或复制上方订单号联系客服核对。");
      }
    } catch (e) {
      setErr(orgErrText(e, "查单失败，请稍后重试或联系客服核对订单号。"));
    } finally {
      setChecking(false);
    }
  }, [checkPaymentStatus, checking, stage]);

  const backToInput = () => {
    stopPoll();
    setErr(null);
    setTimedOut(false);
    setOrderExpired(false);
    setStage({ kind: "input" });
  };

  const title =
    stage.kind === "paid" ? "充值成功" : stage.kind === "qr" ? "微信支付" : "组织充值";

  return (
    <>
      <Modal open={open} onOpenChange={(o) => !o && onClose()} title={title} className="max-w-md">
        <div>
          {err && (
            <Alert tone="warning" className="mb-3 text-meta">
              {err}
            </Alert>
          )}

          {stage.kind === "input" && (
            <TopupInputStage
              amount={amount}
              amountCents={amountCents}
              estimatedCredits={estimatedCredits}
              creating={creating}
              onAmountChange={setAmount}
              onSubmit={() => void submit()}
            />
          )}

          {stage.kind === "qr" && (
            <TopupQrStage
              stage={stage}
              showRecovery={Boolean(timedOut || orderExpired || err)}
              checking={checking}
              creating={creating}
              onManualCheck={() => void handleManualCheck()}
              onReorder={() => void createTopupOrder(stage.amountCents)}
              onBack={backToInput}
            />
          )}

          {stage.kind === "paid" && (
            <TopupPaidStage
              amountCents={stage.amountCents}
              credited={stage.credited}
              onClose={onClose}
            />
          )}
        </div>
      </Modal>
      {confirmEl}
    </>
  );
}
