import type {
  SystemActionChange,
  SystemActionDetail,
  SystemActionPreview,
  SystemActionRiskTier,
  SystemActionSummary,
} from "@openclaude/protocol/browser";
import { AlertTriangle, ArrowRight, Ban, CheckCircle2, Clock, Info, ShieldAlert } from "lucide-react";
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

const UUID_SCOPE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WEB_SESSION_SCOPE_RE = /^web[a-z0-9_-]{6,}$/i;
const OPAQUE_ID_SCOPE_RE = /^[A-Za-z0-9_-]{12,}$/;

function isOpaqueScopeId(scope: string): boolean {
  const trimmed = scope.trim();
  if (!trimmed) return true;
  if (/[\s\u4e00-\u9fff]/.test(trimmed)) return false;
  return (
    UUID_SCOPE_RE.test(trimmed) ||
    WEB_SESSION_SCOPE_RE.test(trimmed) ||
    OPAQUE_ID_SCOPE_RE.test(trimmed)
  );
}

type PairedPreviewRow =
  | { kind: "changed"; label: string; before: string; after: string }
  | { kind: "same"; label: string; value: string }
  | { kind: "single"; label: string; value: string };

function pairPreviewChanges(
  before: SystemActionPreview["before"],
  after: SystemActionPreview["after"],
): PairedPreviewRow[] {
  const rows: PairedPreviewRow[] = [];
  const usedAfter = new Set<number>();

  for (const b of before) {
    const matchIdx = after.findIndex((a, idx) => !usedAfter.has(idx) && a.label === b.label);
    if (matchIdx >= 0) {
      usedAfter.add(matchIdx);
      const a = after[matchIdx];
      if (b.value !== a.value) {
        rows.push({
          kind: "changed",
          label: b.label,
          before: b.value || "未设置",
          after: a.value || "清空",
        });
      } else {
        rows.push({
          kind: "same",
          label: b.label,
          value: a.value || "未设置",
        });
      }
    } else {
      rows.push({
        kind: "single",
        label: b.label,
        value: b.value || "未设置",
      });
    }
  }

  for (let i = 0; i < after.length; i++) {
    if (usedAfter.has(i)) continue;
    const a = after[i];
    rows.push({
      kind: "single",
      label: a.label,
      value: a.value || "清空",
    });
  }

  return rows;
}

function plainTitle(s: string): string {
  // Frame's title supports inline Markdown. Action labels always remain plain text.
  return s.replaceAll("[", "［").replaceAll("]", "］").replaceAll("`", "｀").replaceAll("*", "＊");
}

function Price({ preview, compact = false }: { preview: SystemActionPreview; compact?: boolean }) {
  const p = preview.price;
  const hasRates = Boolean(p.rates?.length);
  if (p.kind === "none" && !hasRates) {
    if (!p.label && !p.note) return null;
    return (
      <p className={compact ? "text-caption text-faint" : "text-caption text-muted"}>
        {p.label}
        {p.note ? ` · ${p.note}` : ""}
      </p>
    );
  }
  let amount = "";
  if (p.kind === "fixed" && /^\d{1,24}$/.test(p.amountFen ?? "")) {
    const n = BigInt(p.amountFen!);
    amount = `${p.unit === "CNY" ? "¥" : ""}${n / 100n}.${String(n % 100n).padStart(2, "0")}${p.unit === "credits" ? " 积分" : ""}`;
  }
  return (
    <div className="space-y-1.5 rounded-lg border border-border/60 bg-surface-2/50 px-3 py-2 text-body">
      <p className="font-medium text-fg">
        {p.label}
        {amount ? ` · ${amount}` : ""}
      </p>
      {p.rates?.map((r, i) => (
        <p className="text-caption text-muted" key={`${i}:${r.label}`}>
          {r.label}：{r.value}
        </p>
      ))}
      {p.note && <p className="text-caption text-muted">{p.note}</p>}
    </div>
  );
}

function Preview({ value, inModal = false }: { value: SystemActionPreview; inModal?: boolean }) {
  const tier = resolveRiskTier(value);
  const riskMeta = RISK_META[tier];
  const showScope = Boolean(value.scope.trim()) && (inModal || !isOpaqueScopeId(value.scope));
  const diffRows = pairPreviewChanges(value.before, value.after);
  return (
    <div className="space-y-3" data-risk-tier={tier}>
      <p className="whitespace-pre-wrap text-body leading-relaxed text-muted">
        {value.description}
      </p>
      {showScope && (
        <dl className="rounded-lg border border-border/60 bg-surface-2/50 px-3 py-1.5 text-caption">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
            <dt className="shrink-0 text-muted">影响范围</dt>
            <dd className="min-w-0 break-all font-medium text-fg">{value.scope}</dd>
          </div>
        </dl>
      )}
      {diffRows.length > 0 && (
        <dl
          className="divide-y divide-border/50 rounded-lg border border-border/60 bg-surface-2/50 px-3 py-1"
          aria-label="变更明细"
        >
          {diffRows.map((row, i) => (
            <div
              key={`${i}:${row.label}`}
              className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5 text-caption"
            >
              <dt className="shrink-0 text-muted">{row.label}</dt>
              <dd className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 text-right">
                {row.kind === "changed" ? (
                  <>
                    <span className="max-w-full whitespace-pre-wrap break-words text-faint line-through">
                      {row.before}
                    </span>
                    <ArrowRight size={11} className="shrink-0 text-faint" aria-hidden />
                    <span className="max-w-full whitespace-pre-wrap break-words font-medium text-fg">
                      {row.after}
                    </span>
                  </>
                ) : (
                  <span
                    className={
                      row.kind === "single"
                        ? "max-w-full whitespace-pre-wrap break-words font-medium text-fg"
                        : "max-w-full whitespace-pre-wrap break-words text-fg"
                    }
                  >
                    {row.value}
                  </span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <Price preview={value} compact={!inModal} />
      {tier === "high" ? (
        <div
          className="oc-callout oc-callout-danger flex items-start gap-2 rounded-md px-3.5 py-2.5 text-danger"
          role="note"
        >
          <ShieldAlert size={15} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0 space-y-1">
            <p className="text-body font-semibold">高风险操作提醒</p>
            {inModal ? (
              <>
                <p className="text-caption leading-relaxed text-danger">
                  再次确认：此操作将立即生效且可能不可撤销，请确认影响范围与后果无误。
                </p>
                {value.consequences.length > 0 && (
                  <ul className="space-y-1 pt-0.5 text-caption leading-relaxed text-danger">
                    {value.consequences.map((v, i) => (
                      <li key={`${i}:${v}`}>{v}</li>
                    ))}
                  </ul>
                )}
              </>
            ) : value.consequences.length > 0 ? (
              <>
                <p className="text-caption leading-relaxed text-danger">{value.consequences[0]}</p>
                {value.consequences.length > 1 && (
                  <p className="text-caption text-danger/80">
                    另有 {value.consequences.length - 1} 项后果，点「查看并确认」核对全部。
                  </p>
                )}
              </>
            ) : (
              <p className="text-caption leading-relaxed text-danger">
                此操作影响较大或不可逆，确认前请仔细核对变更内容。
              </p>
            )}
          </div>
        </div>
      ) : (
        value.consequences.length > 0 && (
          <div className={riskMeta.consequencesClass}>
            {inModal ? (
              <>
                <p className={riskMeta.consequencesHeadingClass}>确认后会发生什么</p>
                <ul className="space-y-1 text-body">
                  {value.consequences.map((v, i) => (
                    <li key={`${i}:${v}`}>{v}</li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-caption leading-relaxed">
                {value.consequences[0]}
                {value.consequences.length > 1
                  ? `（共 ${value.consequences.length} 项后果，确认前可查看全部）`
                  : ""}
              </p>
            )}
          </div>
        )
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

function CompactTerminalCard({
  detail,
  expired,
  busy,
  onRefresh,
}: {
  detail: SystemActionDetail;
  expired: boolean;
  busy: boolean;
  onRefresh: () => void;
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
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-surface-2 text-muted"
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
          {isExpired && (
            <Button
              size="sm"
              variant="ghost"
              className="oc-iui-btn !h-7 !px-2 text-caption"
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
  const isCompactTerminal =
    allowed &&
    !error &&
    Boolean(detail) &&
    !detail?.preview &&
    (expired || detail?.state === "denied" || detail?.state === "expired");
  if (isCompactTerminal && detail) {
    return (
      <CompactTerminalCard
        detail={detail}
        expired={expired}
        busy={busy}
        onRefresh={() => void refresh()}
      />
    );
  }
  return (
    <>
      <Frame
        kind="form"
        className={previewTier === "high" && !expired ? "border-status-failed/30" : undefined}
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
        <div className="space-y-3.5 px-4 pb-4">
          {!allowed && <p className="text-body text-muted">请在本人登录的会话中核验并操作。</p>}
          {allowed && !detail && !error && (
            <output className="block text-body text-muted">正在读取操作详情…</output>
          )}
          {allowed && detail?.preview && <Preview value={detail.preview} />}
          {detail && <ResultBanner detail={detail} />}
          {detail?.state === "unknown" && (
            <div className="oc-callout oc-callout-warning flex items-start gap-2 rounded-md px-3.5 py-2.5 text-warning">
              <AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden />
              <div className="min-w-0 space-y-1 text-body">
                <p>先核对实际结果，再决定下一步；请勿重复执行。</p>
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
            <p className="text-body text-muted" role="alert">
              {error}
            </p>
          )}
          {allowed && (
            <div className="flex flex-wrap justify-end gap-2">
              {detail?.state === "unknown" && actions?.reconcile && (
                <Button
                  variant="accent"
                  size="sm"
                  className="oc-iui-btn is-primary"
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
