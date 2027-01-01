import type { SystemActionPreview, SystemActionRiskTier } from "@openclaude/protocol/browser";
import { ArrowRight, ShieldAlert } from "lucide-react";

export const RISK_META: Record<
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
    consequencesClass: "oc-callout oc-callout-danger rounded-xl px-3.5 py-2.5",
    consequencesHeadingClass: "text-meta font-semibold text-danger",
  },
  medium: {
    label: "需确认",
    tone: "warning",
    modalDescription: "请核对影响范围、变更内容和后果，确认后才会执行。",
    confirmLabel: "确认执行",
    consequencesClass: "oc-callout oc-callout-warning rounded-xl px-3.5 py-2.5 text-muted",
    consequencesHeadingClass: "mb-1 text-meta font-semibold text-warning",
  },
  low: {
    label: "低风险",
    tone: "success",
    modalDescription: "低风险常规变更，确认后会立即生效。",
    confirmLabel: "确认执行",
    consequencesClass: "oc-surface-recessed rounded-xl px-3.5 py-2.5 text-muted",
    consequencesHeadingClass: "mb-1 text-meta font-semibold text-fg",
  },
};

// Older card details may carry a high-risk flag outside the preview. It may
// raise the displayed risk and require a second confirmation, never lower it.
type PreviewSource = { preview: SystemActionPreview | null; riskTier?: unknown };

export function resolveRiskTier({ preview, riskTier }: PreviewSource): SystemActionRiskTier {
  if (preview?.destructive || preview?.riskTier === "high" || riskTier === "high") return "high";
  if (preview?.riskTier === "low") return "low";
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

export function plainTitle(s: string): string {
  // Frame's title supports inline Markdown. Action labels always remain plain text.
  return s.replaceAll("[", "［").replaceAll("]", "］").replaceAll("`", "｀").replaceAll("*", "＊");
}

function formatPriceAmount(p: SystemActionPreview["price"]): string {
  if (p.kind !== "fixed" || !/^\d{1,24}$/.test(p.amountFen ?? "")) return "";
  const n = BigInt(p.amountFen!);
  return `${p.unit === "CNY" ? "¥" : ""}${n / 100n}.${String(n % 100n).padStart(2, "0")}${p.unit === "credits" ? " 积分" : ""}`;
}

function PriceSection({ preview }: { preview: SystemActionPreview }) {
  const p = preview.price;
  const hasRates = Boolean(p.rates?.length);
  if (p.kind === "none" && !hasRates) {
    if (!p.label && !p.note) return null;
    return (
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 px-3.5 py-2 text-caption text-faint">
        <span className="shrink-0 text-muted">费用</span>
        <span className="min-w-0 text-right">
          {p.label}
          {p.note ? ` · ${p.note}` : ""}
        </span>
      </div>
    );
  }
  const amount = formatPriceAmount(p);
  return (
    <div className="space-y-1 bg-hover/35 px-3.5 py-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 text-meta">
        <span className="shrink-0 text-muted">费用</span>
        <span className="min-w-0 text-right font-medium text-fg tabular-nums">
          {p.label}
          {amount ? ` · ${amount}` : ""}
        </span>
      </div>
      {p.rates?.map((r, i) => (
        <p className="text-right text-caption text-muted tabular-nums" key={`${i}:${r.label}`}>
          {r.label}：{r.value}
        </p>
      ))}
      {p.note && <p className="text-right text-caption text-faint">{p.note}</p>}
    </div>
  );
}

export function Preview({
  detail,
  inModal = false,
  showFullConsequences = inModal,
}: {
  detail: PreviewSource;
  inModal?: boolean;
  showFullConsequences?: boolean;
}) {
  const value = detail.preview;
  if (!value) return null;
  const tier = resolveRiskTier(detail);
  const riskMeta = RISK_META[tier];
  const showScope = Boolean(value.scope.trim()) && (inModal || !isOpaqueScopeId(value.scope));
  const diffRows = pairPreviewChanges(value.before, value.after);
  const hasPrice =
    value.price.kind !== "none" ||
    Boolean(value.price.rates?.length) ||
    Boolean(value.price.label) ||
    Boolean(value.price.note);
  const hasDetails = showScope || diffRows.length > 0 || hasPrice;

  return (
    <div className="space-y-3" data-risk-tier={tier}>
      {value.description.trim() && (
        <p className="whitespace-pre-wrap text-body leading-relaxed text-muted">
          {value.description}
        </p>
      )}
      {hasDetails && (
        <div className="oc-surface-recessed divide-y divide-border/50 overflow-hidden rounded-xl">
          {showScope && (
            <dl className="px-3.5 py-2 text-meta">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                <dt className="shrink-0 text-muted">影响范围</dt>
                <dd className="min-w-0 break-all text-right font-medium text-fg">{value.scope}</dd>
              </div>
            </dl>
          )}
          {diffRows.length > 0 && (
            <dl className="divide-y divide-border/45 px-3.5" aria-label="变更明细">
              {diffRows.map((row, i) => (
                <div
                  key={`${i}:${row.label}`}
                  className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2 text-meta"
                >
                  <dt className="shrink-0 text-muted">{row.label}</dt>
                  <dd className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 text-right">
                    {row.kind === "changed" ? (
                      <>
                        <span className="max-w-full whitespace-pre-wrap break-words text-faint line-through">
                          {row.before}
                        </span>
                        <ArrowRight size={12} className="shrink-0 text-faint" aria-hidden />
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
          {hasPrice && <PriceSection preview={value} />}
        </div>
      )}
      {tier === "high" ? (
        <div
          className="oc-callout oc-callout-danger flex items-start gap-2.5 rounded-xl px-3.5 py-2.5"
          role="note"
        >
          <ShieldAlert size={15} className="mt-0.5 shrink-0 text-danger" aria-hidden />
          <div className="min-w-0 space-y-1">
            <p className="text-meta font-semibold text-danger">高风险操作提醒</p>
            {inModal && (
              <p className="text-meta leading-relaxed text-fg/90">
                再次确认：此操作将立即生效且可能不可撤销，请确认影响范围与后果无误。
              </p>
            )}
            {showFullConsequences ? (
              value.consequences.length > 0 ? (
                <ul className="space-y-1 text-meta leading-relaxed text-muted">
                  {value.consequences.map((v, i) => (
                    <li key={`${i}:${v}`} className="flex items-start gap-1.5">
                      <span className="select-none text-faint" aria-hidden>
                        •
                      </span>
                      <span className="min-w-0">{v}</span>
                    </li>
                  ))}
                </ul>
              ) : !inModal ? (
                <p className="text-meta leading-relaxed text-muted">
                  此操作影响较大或不可逆，确认前请仔细核对变更内容。
                </p>
              ) : null
            ) : value.consequences.length > 0 ? (
              <>
                <p className="text-meta leading-relaxed text-muted">{value.consequences[0]}</p>
                {value.consequences.length > 1 && (
                  <p className="text-caption text-faint">
                    另有 {value.consequences.length - 1} 项后果，点「查看并确认」核对全部。
                  </p>
                )}
              </>
            ) : (
              <p className="text-meta leading-relaxed text-muted">
                此操作影响较大或不可逆，确认前请仔细核对变更内容。
              </p>
            )}
          </div>
        </div>
      ) : (
        value.consequences.length > 0 && (
          <div className={riskMeta.consequencesClass}>
            {showFullConsequences ? (
              <>
                <p className={riskMeta.consequencesHeadingClass}>确认后会发生什么</p>
                <ul className="space-y-1 text-meta leading-relaxed text-muted">
                  {value.consequences.map((v, i) => (
                    <li key={`${i}:${v}`} className="flex items-start gap-1.5">
                      <span className="select-none text-faint" aria-hidden>
                        •
                      </span>
                      <span className="min-w-0">{v}</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-meta leading-relaxed text-muted">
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
