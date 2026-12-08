import type {
  SystemActionChange,
  SystemActionDetail,
  SystemActionPreview,
  SystemActionRiskTier,
  SystemActionSummary,
} from "@openclaude/protocol/browser";
import { AlertTriangle, ArrowRight, CheckCircle2, Info, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useToolCardActions } from "../tool/context";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { Frame } from "./shell";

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

const RISK_META: Record<
  SystemActionRiskTier,
  {
    label: string;
    tone: "success" | "warning" | "danger";
    modalDescription: string;
    confirmLabel: string;
    consequencesClass: string;
    consequencesHeadingClass: string;
  }
> = {
  high: {
    label: "高风险操作",
    tone: "danger",
    modalDescription: "此为高风险操作，确认后可能无法撤销，请再次核对影响范围、费用与后果。",
    confirmLabel: "确认执行高风险操作",
    consequencesClass: "oc-callout oc-callout-danger rounded-md px-3.5 py-2.5 text-danger",
    consequencesHeadingClass: "mb-1 text-body font-semibold text-danger",
  },
  medium: {
    label: "需确认",
    tone: "warning",
    modalDescription: "请核对影响范围、变更内容和后果，确认后才会执行。",
    confirmLabel: "确认执行",
    consequencesClass: "oc-callout oc-callout-warning rounded-md px-3.5 py-2.5 text-muted",
    consequencesHeadingClass: "mb-1 text-body font-semibold text-warning",
  },
  low: {
    label: "低风险",
    tone: "success",
    modalDescription: "低风险常规变更，确认后会立即生效。",
    confirmLabel: "确认执行",
    consequencesClass: "oc-callout rounded-md px-3.5 py-2.5 text-muted",
    consequencesHeadingClass: "mb-1 text-body font-semibold text-fg",
  },
};

function resolveRiskTier(preview: SystemActionPreview): SystemActionRiskTier {
  if (preview.destructive || preview.riskTier === "high") return "high";
  if (preview.riskTier === "low") return "low";
  return "medium";
}

function plainTitle(s: string): string {
  // Frame's title supports inline Markdown. Action labels always remain plain text.
  return s.replaceAll("[", "［").replaceAll("]", "］").replaceAll("`", "｀").replaceAll("*", "＊");
}
function Price({ preview }: { preview: SystemActionPreview }) {
  const p = preview.price;
  let amount = "";
  if (p.kind === "fixed" && /^\d{1,24}$/.test(p.amountFen ?? "")) {
    const n = BigInt(p.amountFen!);
    amount = `${p.unit === "CNY" ? "¥" : ""}${n / 100n}.${String(n % 100n).padStart(2, "0")}${p.unit === "credits" ? " 积分" : ""}`;
  }
  return (
    <div className="space-y-2 text-body">
      <p className="font-medium text-fg">
        {p.label}
        {amount ? ` · ${amount}` : ""}
      </p>
      {p.rates?.map((r, i) => (
        <p className="text-muted" key={`${i}:${r.label}`}>
          {r.label}：{r.value}
        </p>
      ))}
      {p.note && <p className="text-muted">{p.note}</p>}
    </div>
  );
}
function Preview({ value, inModal = false }: { value: SystemActionPreview; inModal?: boolean }) {
  const tier = resolveRiskTier(value);
  const riskMeta = RISK_META[tier];
  const hasDiff = value.before.length > 0 && value.after.length > 0;
  return (
    <div className="space-y-3.5" data-risk-tier={tier}>
      {tier === "high" && (
        <div
          className="oc-callout oc-callout-danger flex items-start gap-2 rounded-md px-3.5 py-2.5 text-danger"
          role="note"
        >
          <ShieldAlert size={15} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0 space-y-0.5">
            <p className="text-body font-semibold">高风险操作提醒</p>
            <p className="text-caption leading-relaxed text-danger">
              {inModal
                ? "再次确认：此操作将立即生效且可能不可撤销，请确认下方影响范围与后果无误。"
                : "此操作影响较大或不可逆，确认前请仔细核对影响范围与变更内容。"}
            </p>
          </div>
        </div>
      )}
      <p className="whitespace-pre-wrap text-body leading-relaxed text-muted">
        {value.description}
      </p>
      <div className="oc-surface-recessed rounded-md px-3 py-1">
        <dl className="oc-iui-kv !px-0 !pb-0">
          <div>
            <dt>影响范围</dt>
            <dd>{value.scope}</dd>
          </div>
        </dl>
      </div>
      {(value.before.length > 0 || value.after.length > 0) && (
        <div className={hasDiff ? "grid grid-cols-1 gap-2.5 sm:grid-cols-2" : "space-y-2.5"}>
          {value.before.length > 0 && (
            <section aria-label="当前值" className="oc-surface-card rounded-md p-3">
              <h3 className="mb-1.5 text-caption font-semibold uppercase tracking-wide text-faint">
                当前
              </h3>
              <dl className="oc-iui-kv !px-0 !pb-0">
                {value.before.map((r, i) => (
                  <div key={`${i}:${r.label}`}>
                    <dt>{r.label}</dt>
                    <dd className="whitespace-pre-wrap break-words">{r.value || "未设置"}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
          {value.after.length > 0 && (
            <section aria-label="将更改为" className="oc-surface-card rounded-md p-3">
              <h3 className="mb-1.5 text-caption font-semibold uppercase tracking-wide text-accent">
                将更改为
              </h3>
              <dl className="oc-iui-kv !px-0 !pb-0">
                {value.after.map((r, i) => (
                  <div key={`${i}:${r.label}`}>
                    <dt>{r.label}</dt>
                    <dd className="whitespace-pre-wrap break-words">{r.value || "清空"}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
        </div>
      )}
      <Price preview={value} />
      {value.consequences.length > 0 && (
        <div className={riskMeta.consequencesClass}>
          <p className={riskMeta.consequencesHeadingClass}>确认后会发生什么</p>
          <ul className="space-y-1 text-body">
            {value.consequences.map((v, i) => (
              <li key={`${i}:${v}`}>{v}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function ReceiptChanges({ changes }: { changes?: SystemActionChange[] }) {
  if (!changes?.length) return null;
  return (
    <dl
      className="mt-2.5 divide-y divide-border/50 rounded-lg border border-border/60 bg-surface-2/50 px-3 py-1"
      aria-label="变更明细"
    >
      {changes.map((c, i) => {
        const hasTransition = c.before !== undefined && c.before !== "" && c.before !== c.after;
        return (
          <div
            key={`${i}:${c.label}`}
            className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5 text-caption"
          >
            <dt className="shrink-0 text-muted">{c.label}</dt>
            <dd className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 text-right">
              {hasTransition && (
                <>
                  <span className="max-w-full break-words text-faint line-through">{c.before}</span>
                  <ArrowRight size={11} className="shrink-0 text-faint" aria-hidden />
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

function ResultBanner({ detail }: { detail: SystemActionDetail }) {
  if (!detail.result) return null;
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

/** Only server-fetched details enter the card. Model JSON can supply an opaque id, never parameters. */
export function SystemActionBlock({
  proposalId,
  readOnly = false,
}: {
  proposalId: string;
  readOnly?: boolean;
}) {
  const actions = useToolCardActions().systemActions;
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
  const allowed = !readOnly && Boolean(actions);
  const active = detail && ["prepared", "approved_waiting_browser"].includes(detail.state);
  const expired = Boolean(active && detail.expiresAt <= Date.now()) || detail?.state === "expired";

  const accept = useCallback(
    (d: SystemActionDetail, key: string) => {
      if (scope.current !== key || d.id !== proposalId) return;
      setRecord({ scope: key, detail: d });
    },
    [proposalId],
  );
  async function refresh() {
    if (!allowed || !actions) return;
    const key = scopeKey;
    try {
      const d = await actions.getDetail(proposalId);
      if (scope.current !== key) return;
      if (d.id !== proposalId) throw new Error("mismatched action");
      accept(d, key);
      setError("");
    } catch {
      if (scope.current === key) setError("暂时无法核验这项操作，请刷新状态后再试。");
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
    } catch {
      if (scope.current === key) {
        setError("操作或价格可能已变化，请刷新并重新查看。");
        void refresh();
      }
    } finally {
      if (scope.current === key) setBusy(false);
    }
  }
  async function confirm() {
    if (!actions || !confirmation || busy || expired || !confirmation.detail.preview) return;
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
    } catch {
      if (scope.current === key) {
        setError("结果尚未核实，请刷新状态，勿重复执行。");
        void refresh();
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
    } catch {
      if (scope.current === key) setError("尚未确认是否已忽略，请刷新状态。");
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
  return (
    <>
      <Frame
        kind="form"
        title={plainTitle(detail?.title ?? "系统操作")}
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            {previewRiskMeta && !expired && (
              <Badge tone={previewRiskMeta.tone} size="sm" data-risk-tier={previewTier}>
                {previewRiskMeta.label}
              </Badge>
            )}
            {statusTone ? (
              <Badge tone={statusTone} size="sm">
                {status}
              </Badge>
            ) : (
              <span className="oc-iui-chip">{status}</span>
            )}
          </div>
        }
      >
        <div className="space-y-4 px-4 pb-4">
          {!allowed && <p className="text-body text-muted">请在本人登录的会话中核验并操作。</p>}
          {allowed && !detail && !error && (
            <output className="block text-body text-muted">正在读取操作详情…</output>
          )}
          {allowed && detail?.preview && <Preview value={detail.preview} />}
          {detail && <ResultBanner detail={detail} />}
          {detail?.state === "unknown" && (
            <div className="oc-callout oc-callout-warning rounded-md px-3.5 py-2.5 text-body text-warning">
              先核对实际结果，再决定下一步；请勿重复执行。
            </div>
          )}
          {error && (
            <p className="text-body text-muted" role="alert">
              {error}
            </p>
          )}
          {allowed && (
            <div className="flex flex-wrap justify-end gap-2">
              {detail?.state === "unknown" && actions?.reconcile && (
                <Button
                  variant="secondary"
                  size="sm"
                  className="oc-iui-btn"
                  loading={busy}
                  onClick={() => void reconcile()}
                >
                  核对结果
                </Button>
              )}
              {detail?.state === "prepared" && !expired && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="oc-iui-btn"
                    disabled={busy}
                    onClick={() => void deny()}
                  >
                    暂时不用
                  </Button>
                  <Button
                    size="sm"
                    variant={previewTier === "high" ? "danger" : "accent"}
                    className={previewTier === "high" ? "oc-iui-btn" : "oc-iui-btn is-primary"}
                    loading={busy}
                    onClick={() => void openConfirmation()}
                  >
                    查看并确认
                  </Button>
                </>
              )}
              {(error || expired || detail?.state === "unknown") && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="oc-iui-btn"
                  disabled={busy}
                  onClick={() => void refresh()}
                >
                  刷新状态
                </Button>
              )}
            </div>
          )}
          {allowed &&
            !expired &&
            detail &&
            (["approved_waiting_browser", "executing"].includes(detail.state) ||
              (detail.state === "succeeded" && detail.result?.completion === "awaiting_user")) &&
            actions?.renderContinuation?.(proposalId)}
        </div>
      </Frame>
      <Modal
        open={Boolean(confirmation)}
        onOpenChange={(open) => {
          if (!open && !busy) setChallenge(null);
        }}
        size="sm"
        mobile="sheet"
        title={confirmation?.detail.preview?.title ?? "确认系统操作"}
        description={modalRiskMeta?.modalDescription ?? "请核对范围、费用和后果，确认后才会执行。"}
        headerActions={
          modalRiskMeta ? (
            <Badge tone={modalRiskMeta.tone} size="sm" data-risk-tier={modalTier}>
              {modalRiskMeta.label}
            </Badge>
          ) : undefined
        }
        footer={
          <>
            <Button disabled={busy} onClick={() => setChallenge(null)}>
              取消
            </Button>
            <Button
              variant={modalTier === "high" ? "danger" : "accent"}
              loading={busy}
              disabled={expired || !confirmation?.detail.preview}
              onClick={() => void confirm()}
            >
              {modalRiskMeta?.confirmLabel ?? "确认执行"}
            </Button>
          </>
        }
      >
        {confirmation?.detail.preview && <Preview value={confirmation.detail.preview} inModal />}
      </Modal>
    </>
  );
}
