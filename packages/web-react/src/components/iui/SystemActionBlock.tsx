import { Preview, RISK_META, resolveRiskTier } from "./SystemActionPreview";
import type { SystemActionChange, SystemActionDetail, SystemActionSummary } from "@openclaude/protocol/browser";
import { AlertTriangle, ArrowRight, Ban, CheckCircle2, Clock, Info, ShieldAlert, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  getReplyCardCount,
  registerReplyCard,
  subscribeReplyCardCount,
} from "../../lib/systemActionReply";
import { useChatInteraction, useToolCardActions } from "../../lib/chat/tool/context";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";

const REVERIFY_OPERATION = "admin.pools.antigravity-reverify";
const LABELS: Record<SystemActionSummary["state"], string> = {
  prepared: "待你确认",
  approved_waiting_browser: "待本设备执行",
  executing: "处理中",
  succeeded: "已完成",
  failed: "未完成",
  denied: "已忽略",
  expired: "已过期",
  unknown: "结果待核对",
};

function actionErrorMessage(
  err: unknown,
  fallback: string,
  reverifyStep?: "challenge" | "confirm",
): string {
  const code =
    err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : undefined;
  switch (code) {
    case "BROWSER_CONFIRMATION_REQUIRED":
      if (reverifyStep === "challenge")
        return "复验未提交。当前网址或登录状态未通过验证。请在浏览器中直接打开你的从简站点，用本人账号登录并回到此会话。";
      if (reverifyStep === "confirm")
        return "复验结果尚未核实，请勿重复执行。请在浏览器中直接打开你的从简站点，用本人账号登录后回到此会话刷新状态。";
      return "请在官方网页登录本人账号后重新确认（当前访问地址或登录状态未通过校验）。";
    case "REAUTH_PROOF_REQUIRED":
      return "请在本机重新验证身份后再确认。";
    case "UNAVAILABLE":
      return "该确认服务暂时不可用，请稍后重试。";
    default:
      return fallback;
  }
}

function ReceiptChanges({ changes }: { changes?: SystemActionChange[] }) {
  if (!changes?.length) return null;
  return (
    <dl
      className="oc-surface-recessed mt-2.5 divide-y divide-border/45 rounded-xl px-3.5"
      aria-label="变更明细"
    >
      {changes.map((c, i) => {
        const hasTransition = c.before !== undefined && c.before !== "" && c.before !== c.after;
        return (
          <div
            key={`${i}:${c.label}`}
            className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2 text-meta"
          >
            <dt className="shrink-0 text-muted">{c.label}</dt>
            <dd className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 text-right">
              {hasTransition && (
                <>
                  <span className="max-w-full break-words text-faint line-through">{c.before}</span>
                  <ArrowRight size={12} className="shrink-0 text-faint" aria-hidden />
                </>
              )}
              <span className="max-w-full break-words font-medium text-fg">
                {c.after || "已清空"}
              </span>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function CompactReceiptCard({ detail }: { detail: SystemActionDetail }) {
  const result = detail.result!;
  return (
    <section
      className="oc-iui my-2 rounded-xl border border-border bg-surface px-3.5 py-3 shadow-xs"
      data-iui="system-action-receipt"
      aria-label={detail.title}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-success/12 text-success"
            aria-hidden
          >
            <CheckCircle2 size={13} />
          </span>
          <span className="truncate text-body font-medium text-fg">{detail.title}</span>
        </div>
        <Badge tone="success" size="sm" className="shrink-0">
          已生效
        </Badge>
      </div>
      <output className="mt-1.5 block text-body leading-relaxed text-muted">
        {result.summary}
      </output>
      <ReceiptChanges changes={result.changes} />
    </section>
  );
}

function CompactTerminalCard({
  detail,
  expired,
  busy,
  onRefresh,
  onReinitiate,
}: {
  detail: SystemActionDetail;
  expired: boolean;
  busy: boolean;
  onRefresh: () => void;
  onReinitiate?: () => void;
}) {
  const isExpired = expired || detail.state === "expired";
  const subtitle =
    detail.result?.summary ||
    (isExpired ? "确认窗口已过期，如需执行请重新发起。" : "已忽略此操作，未作任何更改。");
  return (
    <section
      className="oc-iui my-2 rounded-xl border border-border bg-surface px-3.5 py-2.5 shadow-xs"
      data-iui={isExpired ? "system-action-expired" : "system-action-denied"}
      aria-label={detail.title}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-hover text-muted"
            aria-hidden
          >
            {isExpired ? <Clock size={13} /> : <Ban size={13} />}
          </span>
          <span className="truncate text-body font-medium text-fg">{detail.title}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Badge tone="neutral" size="sm">
            {isExpired ? "已过期" : "已忽略"}
          </Badge>
          {isExpired && onReinitiate && (
            <Button
              size="sm"
              variant="secondary"
              className="h-7 px-2 text-caption"
              disabled={busy}
              onClick={onReinitiate}
            >
              重新发起
            </Button>
          )}
          {isExpired && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-caption"
              disabled={busy}
              onClick={onRefresh}
            >
              刷新状态
            </Button>
          )}
        </div>
      </div>
      <p className="mt-1 text-caption leading-relaxed text-muted">{subtitle}</p>
    </section>
  );
}

function ResultBanner({ detail }: { detail: SystemActionDetail }) {
  if (!detail.result || detail.state === "unknown") return null;
  if (detail.state === "succeeded" && detail.result.completion === "done") {
    return (
      <div className="oc-callout oc-callout-success flex items-start gap-2 rounded-md px-3.5 py-2.5">
        <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-success" aria-hidden />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-caption font-semibold text-success">已生效</p>
          <output className="block text-body text-fg">{detail.result.summary}</output>
          <ReceiptChanges changes={detail.result.changes} />
        </div>
      </div>
    );
  }
  if (detail.state === "succeeded") {
    return (
      <div className="oc-callout oc-callout-info flex items-start gap-2 rounded-md px-3.5 py-2.5">
        <Info size={15} className="mt-0.5 shrink-0 text-info" aria-hidden />
        <div className="min-w-0 flex-1">
          <output className="block text-body text-fg">{detail.result.summary}</output>
          <ReceiptChanges changes={detail.result.changes} />
        </div>
      </div>
    );
  }
  if (detail.state === "failed") {
    return (
      <div className="oc-callout oc-callout-danger flex items-start gap-2 rounded-md px-3.5 py-2.5">
        <AlertTriangle size={15} className="mt-0.5 shrink-0 text-danger" aria-hidden />
        <output className="block min-w-0 text-body text-danger">{detail.result.summary}</output>
      </div>
    );
  }
  return <output className="block text-body text-fg">{detail.result.summary}</output>;
}

function SystemActionConfirmModal({
  confirmation,
  busy,
  expired,
  reverifyDialog,
  modalTier,
  modalRiskMeta,
  onClose,
  onConfirm,
}: {
  confirmation: { scope: string; detail: SystemActionDetail; nonce: string } | null;
  busy: boolean;
  expired: boolean;
  reverifyDialog: boolean;
  modalTier: ReturnType<typeof resolveRiskTier> | null;
  modalRiskMeta: (typeof RISK_META)[keyof typeof RISK_META] | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open={Boolean(confirmation)}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      size="sm"
      mobile={reverifyDialog ? "fullscreen" : "sheet"}
      title={confirmation?.detail.preview?.title ?? "确认系统操作"}
      description={
        reverifyDialog
          ? expired
            ? "本次确认已过期，请取消并重新发起复验。"
            : "复验尚未执行。授权后可能无法撤销，请核对账号、费用和后果。"
          : modalRiskMeta?.modalDescription ?? "请核对范围、费用和后果，确认后才会执行。"
      }
      headerActions={
        modalRiskMeta ? (
          <Badge tone={modalRiskMeta.tone} size="sm" data-risk-tier={modalTier}>
            {modalRiskMeta.label}
          </Badge>
        ) : undefined
      }
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant={modalTier === "high" ? "danger" : "primary"}
            loading={busy}
            disabled={expired || !confirmation?.detail.preview}
            onClick={onConfirm}
          >
            {reverifyDialog ? "确认复验" : modalRiskMeta?.confirmLabel ?? "确认执行"}
          </Button>
        </>
      }
    >
      {confirmation?.detail.preview && <Preview value={confirmation.detail.preview} inModal />}
    </Modal>
  );
}

function SystemActionFooterBar({
  replyHintMode,
  hasActionButtons,
  viewLabel,
  detail,
  canReconcile,
  expired,
  previewTier,
  isReverify,
  busy,
  chatBusy,
  error,
  onReconcile,
  onDeny,
  onOpenConfirmation,
  onReinitiate,
  onRefresh,
}: {
  replyHintMode: "single" | "multiple" | null;
  hasActionButtons: boolean;
  viewLabel: string;
  detail: SystemActionDetail | null;
  canReconcile: boolean;
  expired: boolean;
  previewTier: ReturnType<typeof resolveRiskTier> | null;
  isReverify: boolean;
  busy: boolean;
  chatBusy: boolean;
  error: string;
  onReconcile: () => void;
  onDeny: () => void;
  onOpenConfirmation: () => void;
  onReinitiate?: () => void;
  onRefresh: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 border-t border-border/50 pt-3">
      {replyHintMode === "single" ? (
        <p className="min-w-0 flex-1 text-caption leading-relaxed text-faint">
          可点「{viewLabel}」，也可在本会话输入「确认」或「帮我确认」
        </p>
      ) : replyHintMode === "multiple" ? (
        <p className="min-w-0 flex-1 text-caption leading-relaxed text-faint">
          当前有多项待确认操作，请点击卡片按钮逐项确认
        </p>
      ) : (
        <span />
      )}
      {hasActionButtons && (
        <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2">
          {detail?.state === "unknown" && canReconcile && (
            <Button variant="primary" size="sm" loading={busy} onClick={onReconcile}>
              核对结果
            </Button>
          )}
          {detail?.state === "prepared" && !expired && (
            <>
              <Button size="sm" variant="ghost" disabled={busy} onClick={onDeny}>
                暂时不用
              </Button>
              <Button
                size="sm"
                variant={previewTier === "high" ? "danger" : "primary"}
                aria-haspopup={isReverify ? "dialog" : undefined}
                loading={busy}
                onClick={onOpenConfirmation}
              >
                {viewLabel}
              </Button>
            </>
          )}
          {expired && onReinitiate && (
            <Button size="sm" variant="secondary" disabled={busy || chatBusy} onClick={onReinitiate}>
              重新发起
            </Button>
          )}
          {(error || expired || detail?.state === "unknown") && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onRefresh}>
              刷新状态
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** Only server-fetched details enter the card. Model JSON can supply an opaque id, never parameters. */
export function SystemActionBlock({
  proposalId,
  readOnly = false,
}: {
  proposalId: string;
  readOnly?: boolean;
}) {
  const actions = useToolCardActions().systemActions;
  const { sendUserText, busy: chatBusy } = useChatInteraction();
  const scopeKey = `${actions?.identityKey ?? "unavailable"}:${proposalId}:${readOnly}`;
  const scope = useRef(scopeKey);
  scope.current = scopeKey;
  const [record, setRecord] = useState<{ scope: string; detail: SystemActionDetail } | null>(null);
  const [challenge, setChallenge] = useState<{
    scope: string;
    detail: SystemActionDetail;
    nonce: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [, tick] = useState(0);
  const detail = record?.scope === scopeKey ? record.detail : null;
  const confirmation = challenge?.scope === scopeKey ? challenge : null;
  const isReverify = detail?.operationId === REVERIFY_OPERATION;
  const reverifyDialog = confirmation?.detail.operationId === REVERIFY_OPERATION;
  const viewLabel = isReverify ? "查看复验" : "查看并确认";
  const allowed = !readOnly && Boolean(actions);
  const active = detail && ["prepared", "approved_waiting_browser"].includes(detail.state);
  const expired = Boolean(active && detail.expiresAt <= Date.now()) || detail?.state === "expired";
  const replyAvailable = useRef(false);
  replyAvailable.current = !busy && !confirmation && !expired && !error;
  const mountedReplyCardCount = useSyncExternalStore(
    useCallback((onStoreChange) => subscribeReplyCardCount(actions, onStoreChange), [actions]),
    useCallback(() => getReplyCardCount(actions), [actions]),
    () => 0,
  );

  const accept = useCallback(
    (d: SystemActionDetail, key: string) => {
      if (scope.current !== key || d.id !== proposalId) return;
      setRecord({ scope: key, detail: d });
    },
    [proposalId],
  );
  async function refresh(options?: { preserveError?: boolean }) {
    if (!allowed || !actions) return;
    const key = scopeKey;
    try {
      const d = await actions.getDetail(proposalId);
      if (scope.current !== key) return;
      if (d.id !== proposalId) throw new Error("mismatched action");
      accept(d, key);
      if (!options?.preserveError || d.state !== "prepared") {
        setError("");
      }
    } catch {
      if (scope.current === key && !options?.preserveError) {
        setError("暂时无法核验这项操作，请刷新状态后再试。");
      }
    }
  }
  useEffect(() => {
    setRecord(null);
    setChallenge(null);
    setError("");
    setBusy(false);
    if (!allowed || !actions) return;
    let mounted = true;
    actions
      .getDetail(proposalId)
      .then((d) => {
        if (!mounted || scope.current !== scopeKey) return;
        if (d.id !== proposalId) {
          setError("这项操作无法核验。");
          return;
        }
        setRecord({ scope: scopeKey, detail: d });
      })
      .catch(() => {
        if (mounted && scope.current === scopeKey)
          setError("暂时无法核验这项操作，请刷新状态后再试。");
      });
    return () => {
      mounted = false;
    };
  }, [scopeKey, allowed, actions, proposalId]);
  useEffect(() => {
    if (!active || !detail) return;
    const timer = setTimeout(
      () => tick((n) => n + 1),
      Math.max(0, detail.expiresAt - Date.now()) + 10,
    );
    return () => clearTimeout(timer);
  }, [detail, active]);
  useEffect(() => {
    if (
      !allowed ||
      !actions ||
      !["executing", "approved_waiting_browser"].includes(detail?.state ?? "")
    )
      return;
    let fetching = false;
    const timer = setInterval(() => {
      if (fetching || document.hidden || scope.current !== scopeKey) return;
      fetching = true;
      actions
        .getDetail(proposalId)
        .then((d) => accept(d, scopeKey))
        .catch(() => {})
        .finally(() => {
          fetching = false;
        });
    }, 5000);
    return () => clearInterval(timer);
  }, [allowed, actions, detail?.state, proposalId, scopeKey, accept]);

  // Count other pending cards too: never guess which action "确认" refers to.
  useLayoutEffect(() => {
    if (!allowed || !actions || !detail || !active || expired) return;
    let present = true;
    const unregister = registerReplyCard(actions, {
      detail,
      available: () => present && scope.current === scopeKey && replyAvailable.current,
      begin: () => { setBusy(true); setError(""); },
      finish: (result, stage, failure) => {
        if (!present || scope.current !== scopeKey) return;
        setBusy(false);
        if (result) {
          setRecord({ scope: scopeKey, detail: { ...detail, ...result, preview: null } });
        } else {
          setError(actionErrorMessage(failure, stage === "challenge"
            ? "操作未提交，请刷新卡片核对状态。"
            : "结果尚未核实，请刷新状态，勿重复执行。", isReverify ? stage : undefined));
          void refresh({ preserveError: true });
        }
      },
    });
    return () => { present = false; unregister(); };
  }, [actions, allowed, active, detail, expired, scopeKey]);

  async function openConfirmation() {
    if (!actions || !allowed || busy || expired || detail?.state !== "prepared") return;
    const key = scopeKey;
    setBusy(true);
    setError("");
    try {
      const c = await actions.getConfirmation(proposalId);
      if (scope.current !== key) return;
      if (
        c.detail.id !== proposalId ||
        c.detail.state !== "prepared" ||
        !c.detail.preview ||
        c.detail.expiresAt <= Date.now()
      )
        throw new Error("not confirmable");
      accept(c.detail, key);
      setChallenge({ ...c, scope: key });
    } catch (err) {
      if (scope.current === key) {
        setError(
          actionErrorMessage(
            err,
            "操作或价格可能已变化，请刷新并重新查看。",
            isReverify ? "challenge" : undefined,
          ),
        );
        void refresh({ preserveError: true });
      }
    } finally {
      if (scope.current === key) setBusy(false);
    }
  }
  async function confirm() {
    if (!actions || !confirmation || busy || expired || !confirmation.detail.preview) return;
    // A backgrounded tab can resume before its expiry timer has fired.
    if (confirmation.detail.expiresAt <= Date.now()) {
      tick((n) => n + 1);
      return;
    }
    const key = scopeKey;
    const c = confirmation;
    setBusy(true);
    setError("");
    // Discard the challenge after one attempt, including a transport failure.
    setChallenge(null);
    try {
      const result = await actions.confirm(proposalId, {
        nonce: c.nonce,
        previewHash: c.detail.previewHash,
      });
      if (scope.current !== key) return;
      if (result.id !== proposalId) throw new Error("mismatched action");
      setRecord({ scope: key, detail: { ...c.detail, ...result, preview: null } });
    } catch (err) {
      if (scope.current === key) {
        setError(
          actionErrorMessage(
            err,
            "结果尚未核实，请刷新状态，勿重复执行。",
            reverifyDialog ? "confirm" : undefined,
          ),
        );
        void refresh({ preserveError: true });
      }
    } finally {
      if (scope.current === key) setBusy(false);
    }
  }
  async function reconcile() {
    if (!actions?.reconcile || !allowed || busy || detail?.state !== "unknown") return;
    const key = scopeKey;
    setBusy(true);
    setError("");
    try {
      const result = await actions.reconcile(proposalId);
      if (scope.current === key && result.id === proposalId)
        setRecord({ scope: key, detail: { ...detail, ...result, preview: null } });
    } catch {
      if (scope.current === key) setError("暂时无法核对结果，请稍后再试；不要重复执行。");
    } finally {
      if (scope.current === key) setBusy(false);
    }
  }
  async function deny() {
    if (!actions || !allowed || busy || detail?.state !== "prepared") return;
    const key = scopeKey;
    setBusy(true);
    try {
      const result = await actions.deny(proposalId);
      if (scope.current === key && result.id === proposalId)
        setRecord({ scope: key, detail: { ...detail, ...result, preview: null } });
    } catch (err) {
      if (scope.current === key) {
        setError(actionErrorMessage(err, "尚未确认是否已忽略，请刷新状态。"));
      }
    } finally {
      if (scope.current === key) setBusy(false);
    }
  }
  const status = expired
    ? "已过期"
    : detail?.state === "succeeded"
      ? detail.result?.completion === "awaiting_user"
        ? "待你完成"
        : detail.result?.completion === "accepted"
          ? "已提交"
          : LABELS.succeeded
      : detail
        ? LABELS[detail.state]
        : allowed
          ? "核验中"
          : "只读记录";
  const previewTier = allowed && detail?.preview ? resolveRiskTier(detail.preview) : null;
  const previewRiskMeta = previewTier ? RISK_META[previewTier] : null;
  const modalTier = confirmation?.detail.preview
    ? resolveRiskTier(confirmation.detail.preview)
    : null;
  const modalRiskMeta = modalTier ? RISK_META[modalTier] : null;
  const statusTone = expired
    ? null
    : detail?.state === "succeeded" && detail.result?.completion === "done"
      ? ("success" as const)
      : detail?.state === "failed"
        ? ("danger" as const)
        : detail?.state === "unknown"
          ? ("warning" as const)
          : null;
  const isCompactReceipt =
    allowed &&
    !expired &&
    !error &&
    detail?.state === "succeeded" &&
    detail.result?.completion === "done" &&
    !detail.preview;
  if (isCompactReceipt && detail) {
    return <CompactReceiptCard detail={detail} />;
  }
  const isCompactTerminal =
    allowed &&
    !error &&
    Boolean(detail) &&
    !detail?.preview &&
    (expired || detail?.state === "denied" || detail?.state === "expired");
  const handleReinitiate =
    !readOnly && sendUserText && detail
      ? () => void sendUserText(`请重新发起「${detail.title}」操作确认。`)
      : undefined;
  if (isCompactTerminal && detail) {
    return (
      <CompactTerminalCard
        detail={detail}
        expired={expired}
        busy={busy || Boolean(chatBusy)}
        onRefresh={() => void refresh()}
        onReinitiate={handleReinitiate}
      />
    );
  }
  const headerIconClass =
    (previewTier === "high" && !expired) || detail?.state === "failed"
      ? "oc-badge-danger text-danger"
      : detail?.state === "unknown"
        ? "bg-warning-soft text-warning"
        : detail?.state === "succeeded" || previewTier === "low"
          ? "bg-success-soft text-success"
          : "bg-accent-soft text-accent";
  const headerIcon =
    previewTier === "high" && !expired ? (
      <ShieldAlert size={14} strokeWidth={2} />
    ) : detail?.state === "failed" || detail?.state === "unknown" ? (
      <AlertTriangle size={14} strokeWidth={2} />
    ) : detail?.state === "succeeded" ? (
      <CheckCircle2 size={14} strokeWidth={2} />
    ) : (
      <ShieldCheck size={14} strokeWidth={2} />
    );
  const canShowReplyHint = Boolean(
    allowed &&
      detail?.replySessionId &&
      detail.replyAgentId &&
      detail.state === "prepared" &&
      detail.executor === "master" &&
      !expired &&
      !error &&
      !busy &&
      !confirmation,
  );
  const replyHintMode: "single" | "multiple" | null = !canShowReplyHint
    ? null
    : mountedReplyCardCount > 1
      ? "multiple"
      : mountedReplyCardCount === 1
        ? "single"
        : null;
  const hasActionButtons = Boolean(
    allowed &&
      ((detail?.state === "unknown" && actions?.reconcile) ||
        (detail?.state === "prepared" && !expired) ||
        error ||
        expired ||
        detail?.state === "unknown"),
  );
  return (
    <>
      <section
        className={cn(
          "oc-iui my-2 overflow-hidden rounded-2xl border bg-surface shadow-soft",
          previewTier === "high" && !expired ? "border-status-failed/30" : "border-border",
        )}
        data-iui="system-action"
        aria-label={detail?.title ?? "系统操作"}
      >
        <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border/60 bg-hover/30 px-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span
              className={cn(
                "flex size-7 shrink-0 items-center justify-center rounded-lg",
                headerIconClass,
              )}
              aria-hidden
            >
              {headerIcon}
            </span>
            <h3 className="min-w-0 text-title font-semibold leading-snug tracking-[-0.01em] text-fg">
              {detail?.title ?? "系统操作"}
            </h3>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {previewRiskMeta && !expired && (
              <Badge tone={previewRiskMeta.tone} size="sm" data-risk-tier={previewTier}>
                {previewRiskMeta.label}
              </Badge>
            )}
            <Badge tone={statusTone ?? "neutral"} size="sm">
              {status}
            </Badge>
          </div>
        </header>
        <div className="space-y-3 px-4 py-3.5">
          {!allowed && <p className="text-body text-muted">请在本人登录的会话中核验并操作。</p>}
          {allowed && !detail && !error && (
            <output className="block text-body text-muted">正在读取操作详情…</output>
          )}
          {allowed && detail?.preview && (
            <Preview
              value={detail.preview}
              inModal={false}
              showFullConsequences={Boolean(detail.replySessionId) || isReverify}
            />
          )}
          {detail && <ResultBanner detail={detail} />}
          {detail?.state === "unknown" && (
            <div className="oc-callout oc-callout-warning flex items-start gap-2.5 rounded-xl px-3.5 py-2.5">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden />
              <div className="min-w-0 space-y-1 text-body">
                <p className="font-medium text-warning">先核对实际结果，再决定下一步；请勿重复执行。</p>
                {detail.result?.summary && (
                  <output className="block text-caption text-muted">{detail.result.summary}</output>
                )}
                {error && !error.includes("勿重复执行") && !error.includes("不要重复执行") && (
                  <p className="text-caption text-muted" role="alert">
                    {error}
                  </p>
                )}
              </div>
            </div>
          )}
          {error && detail?.state !== "unknown" && (
            <p
              className={
                isReverify
                  ? "oc-callout oc-callout-warning rounded-xl px-3.5 py-2.5 text-body text-warning"
                  : "text-body text-muted"
              }
              role="alert"
            >
              {error}
            </p>
          )}
          {(replyHintMode !== null || hasActionButtons) && (
            <SystemActionFooterBar
              replyHintMode={replyHintMode}
              hasActionButtons={hasActionButtons}
              viewLabel={viewLabel}
              detail={detail}
              canReconcile={Boolean(actions?.reconcile)}
              expired={expired}
              previewTier={previewTier}
              isReverify={isReverify}
              busy={busy}
              chatBusy={Boolean(chatBusy)}
              error={error}
              onReconcile={() => void reconcile()}
              onDeny={() => void deny()}
              onOpenConfirmation={() => void openConfirmation()}
              onReinitiate={handleReinitiate}
              onRefresh={() => void refresh()}
            />
          )}
          {allowed &&
            !expired &&
            detail &&
            (["approved_waiting_browser", "executing"].includes(detail.state) ||
              (detail.state === "succeeded" && detail.result?.completion === "awaiting_user")) &&
            actions?.renderContinuation?.(proposalId)}
        </div>
      </section>
      <SystemActionConfirmModal
        confirmation={confirmation}
        busy={busy}
        expired={expired}
        reverifyDialog={reverifyDialog}
        modalTier={modalTier}
        modalRiskMeta={modalRiskMeta}
        onClose={() => setChallenge(null)}
        onConfirm={() => void confirm()}
      />
    </>
  );
}
