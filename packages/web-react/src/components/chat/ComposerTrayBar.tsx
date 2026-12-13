import { ChevronDown, ChevronUp, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { cn } from "../../lib/utils";
import {
  resolveComposerTrayItems,
  type ComposerTrayItem,
  type ComposerTrayTone,
} from "./composerTray";

const TONE_ICON_BADGE_CLASS: Record<ComposerTrayTone, string> = {
  neutral: "bg-fg/[0.055] text-muted ring-fg/[0.08] dark:bg-fg/[0.08] dark:ring-fg/[0.12]",
  accent:
    "bg-surface text-fg ring-fg/[0.09] shadow-[0_1px_2px_rgba(0,0,0,0.04)] dark:bg-elevated dark:text-fg dark:ring-fg/[0.14]",
  info: "bg-surface text-muted ring-fg/[0.08] shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:bg-elevated dark:text-fg/85 dark:ring-fg/[0.12]",
  warning: "bg-warning/10 text-warning ring-warning/18 dark:bg-warning/16 dark:ring-warning/25",
  danger: "bg-status-failed/10 text-danger ring-danger/18 dark:bg-status-failed/16 dark:ring-danger/25",
};

const TONE_ACTION_CLASS: Record<ComposerTrayTone, string> = {
  neutral:
    "border-border bg-surface/95 text-muted shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:border-border-strong hover:bg-surface hover:text-fg dark:bg-elevated/90 dark:hover:bg-elevated",
  accent:
    "border-border bg-surface text-fg/85 shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:border-border-strong hover:bg-surface hover:text-fg dark:border-fg/[0.12] dark:bg-elevated/95 dark:text-fg/90 dark:hover:border-fg/[0.2] dark:hover:bg-elevated",
  info: "border-border bg-surface text-muted shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:border-border-strong hover:bg-surface hover:text-fg dark:border-fg/[0.12] dark:bg-elevated/95 dark:text-fg/85 dark:hover:border-fg/[0.2] dark:hover:bg-elevated",
  warning:
    "border-warning/25 bg-surface/95 text-warning shadow-[0_1px_2px_rgba(0,0,0,0.04)] hover:border-warning/40 hover:bg-surface dark:bg-elevated/90 dark:hover:bg-elevated",
  danger:
    "border-status-failed/25 bg-surface/95 text-danger shadow-[0_1px_2px_rgba(0,0,0,0.04)] hover:border-status-failed/40 hover:bg-surface dark:bg-elevated/90 dark:hover:bg-elevated",
};

const STACK_ICON_Z_CLASS = ["z-[3]", "z-[2]", "z-[1]"] as const;

/** 触屏端使用透明伪元素扩充纵向/横向命中热区，保持视觉胶囊精巧不膨胀。 */
const TOUCH_HIT_SLOP_CLASS =
  "relative [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-x-1 [@media(hover:none)]:before:-inset-y-1.5 [@media(hover:none)]:before:content-['']";

function formatHiddenSummary(hiddenItems: readonly ComposerTrayItem[]): string {
  const labels = hiddenItems.map((it) => it.label.trim()).filter(Boolean);
  if (labels.length === 0) return "";
  if (labels.length === 1) return labels[0];
  if (labels.length === 2) return `${labels[0]} · ${labels[1]}`;
  return `${labels[0]} 等 ${labels.length} 项`;
}

export function ComposerTrayBar({
  items,
  maxVisible = 1,
  expanded: controlledExpanded,
  onExpandedChange,
  className,
}: {
  items: readonly ComposerTrayItem[];
  maxVisible?: number;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  className?: string;
}) {
  const ordered = useMemo(() => resolveComposerTrayItems(items), [items]);
  const limit = Math.max(1, maxVisible);
  const hiddenItems = useMemo(() => ordered.slice(limit), [ordered, limit]);
  const hiddenCount = hiddenItems.length;
  const hasOverflow = hiddenCount > 0;
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(false);

  const isControlled = controlledExpanded !== undefined;
  const rawExpanded = isControlled ? controlledExpanded : uncontrolledExpanded;

  const setExpandedState = (next: boolean) => {
    if (!isControlled) setUncontrolledExpanded(next);
    onExpandedChange?.(next);
  };

  useEffect(() => {
    if (!hasOverflow && rawExpanded) {
      if (!isControlled) setUncontrolledExpanded(false);
      onExpandedChange?.(false);
    }
  }, [hasOverflow, rawExpanded, isControlled, onExpandedChange]);

  if (ordered.length === 0) return null;

  const isExpanded = hasOverflow && rawExpanded;
  const isStacked = hasOverflow && !isExpanded;
  const stackDepth = isStacked ? Math.min(2, hiddenCount) : 0;
  const visibleItems = isExpanded ? ordered : ordered.slice(0, limit);
  const hiddenSummary = isStacked ? formatHiddenSummary(hiddenItems) : "";
  const stackedIconItems = isStacked
    ? ordered.filter((entry) => Boolean(entry.icon)).slice(0, 3)
    : [];
  const toggleExpanded = () => setExpandedState(!isExpanded);

  return (
    <div
      data-testid="composer-tray-header"
      data-stacked={isStacked ? "true" : undefined}
      data-stack-depth={stackDepth > 0 ? String(stackDepth) : undefined}
      className={cn(
        "flex flex-col divide-y divide-border/45 text-meta text-muted",
        className,
      )}
    >
      {visibleItems.map((item, idx) => {
        const tone: ComposerTrayTone = item.tone ?? "neutral";
        const itemTestId = item.testId ?? `composer-tray-item-${item.id}`;
        const customNode = item.render ? item.render() : null;
        const hasCustomNode = customNode !== null && customNode !== undefined && customNode !== false;
        const detail = item.summary?.detail ?? item.detail;
        const itemTitle = item.title ?? (detail ? `${item.label} · ${detail}` : item.label);
        const dismissLabel = item.dismissLabel ?? `关闭 ${item.label}`;
        const isPrimaryStackedRow = idx === 0 && isStacked;
        const showOverflowToggle = idx === 0 && hasOverflow;
        const showDismiss = Boolean(item.onDismiss) && !isPrimaryStackedRow;
        const useIconStack = isPrimaryStackedRow && !hasCustomNode && stackedIconItems.length >= 2;
        const showInlinePreviewChip = isPrimaryStackedRow && !hasCustomNode && Boolean(hiddenSummary);
        const expandByRowClick = isPrimaryStackedRow && !hasCustomNode && !item.onClick;
        const hasRightControls = Boolean(item.action || showDismiss || showOverflowToggle);

        const leadingIconNode = useIconStack ? (
          <span
            aria-hidden="true"
            data-testid="composer-tray-icon-stack"
            className="inline-flex shrink-0 items-center -space-x-1.5"
          >
            {stackedIconItems.map((entry, iconIdx) => {
              const entryTone: ComposerTrayTone = entry.tone ?? "neutral";
              return (
                <span
                  key={entry.id}
                  className={cn(
                    "relative inline-flex size-5 shrink-0 items-center justify-center rounded-full ring-1 ring-inset shadow-[0_0_0_2px_color-mix(in_srgb,var(--fg)_3.2%,var(--bg)),0_1px_2px_rgba(0,0,0,0.05)] dark:shadow-[0_0_0_2px_color-mix(in_srgb,var(--fg)_4%,var(--sidebar)),0_1px_2px_rgba(0,0,0,0.28)]",
                    STACK_ICON_Z_CLASS[iconIdx] ?? "z-[1]",
                    TONE_ICON_BADGE_CLASS[entryTone],
                  )}
                >
                  {entry.icon}
                </span>
              );
            })}
          </span>
        ) : item.summary ? item.summary.leading : item.icon ? (
          <span
            aria-hidden="true"
            className={cn(
              "inline-flex size-5 shrink-0 items-center justify-center rounded-full ring-1 ring-inset",
              TONE_ICON_BADGE_CLASS[tone],
            )}
          >
            {item.icon}
          </span>
        ) : null;

        const previewChipBadge = showInlinePreviewChip ? (
          <span
            data-testid="composer-tray-stacked-preview"
            className="hidden h-[21px] max-w-[196px] shrink-0 items-center gap-1 rounded-full border border-fg/[0.08] bg-surface/85 px-2 text-caption font-medium leading-none text-muted shadow-[0_1px_1px_rgba(0,0,0,0.02)] dark:border-fg/[0.12] dark:bg-elevated/85 dark:text-fg/80 sm:inline-flex"
          >
            <span aria-hidden="true" className="shrink-0 font-semibold text-faint">
              +
            </span>
            <span className="truncate">{hiddenSummary}</span>
          </span>
        ) : null;

        const structuredContent = (
          <>
            {leadingIconNode}
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="max-w-[58%] shrink-0 truncate text-meta font-semibold tracking-[-0.01em] text-fg">
                {item.label}
              </span>
              {detail && (
                <>
                  <span aria-hidden="true" className="shrink-0 text-fg/25">
                    ·
                  </span>
                  <span className="min-w-0 flex-1 truncate text-caption font-normal text-muted/75">
                    {detail}
                  </span>
                </>
              )}
            </span>
          </>
        );

        const interactiveMainButton = !hasCustomNode && Boolean(item.onClick);

        return (
          <div
            key={item.id}
            data-testid={interactiveMainButton ? undefined : itemTestId}
            data-tone={tone}
            className={cn(
              "flex min-h-8 min-w-0 items-center gap-2 py-1 pl-3.5 pr-2.5 sm:pl-4 sm:pr-3",
              idx > 0 && "animate-in",
            )}
          >
            {hasCustomNode ? (
              <div className="flex min-w-0 flex-1 items-center">{customNode}</div>
            ) : item.onClick ? (
              <>
                <button
                  type="button"
                  data-testid={itemTestId}
                  data-tone={tone}
                  aria-label={item.ariaLabel}
                  title={itemTitle}
                  onClick={item.onClick}
                  className="oc-btn-tactile -mx-1.5 flex min-h-6 min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-0.5 text-left outline-none transition-colors hover:bg-fg/[0.045] hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-8"
                >
                  {structuredContent}
                </button>
                {showInlinePreviewChip && (
                  <button
                    type="button"
                    title={`展开查看：${hiddenSummary}`}
                    onClick={toggleExpanded}
                    className="oc-btn-tactile hidden shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex"
                  >
                    {previewChipBadge}
                  </button>
                )}
              </>
            ) : expandByRowClick ? (
              <button
                type="button"
                aria-label={item.ariaLabel ?? `${itemTitle}，点击展开全部 ${ordered.length} 项`}
                aria-expanded={false}
                title={`${itemTitle}（点击展开全部 ${ordered.length} 项）`}
                onClick={toggleExpanded}
                className="oc-btn-tactile -mx-1.5 flex min-h-6 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-1.5 py-0.5 text-left outline-none transition-colors hover:bg-fg/[0.045] hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-8"
              >
                {structuredContent}
                {previewChipBadge}
              </button>
            ) : (
              <div
                aria-label={item.ariaLabel}
                title={itemTitle}
                className="flex min-w-0 flex-1 items-center gap-2"
              >
                {structuredContent}
              </div>
            )}

            {hasRightControls && (
              <div className="flex shrink-0 items-center gap-1.5">
                {item.action && (
                  <button
                    type="button"
                    data-testid={item.action.testId}
                    aria-label={item.action.ariaLabel}
                    title={item.action.title ?? item.action.label}
                    disabled={item.action.disabled}
                    onClick={item.action.onClick}
                    className={cn(
                      "oc-btn-tactile inline-flex h-6 shrink-0 items-center rounded-full border px-2.5 text-caption font-medium leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
                      TOUCH_HIT_SLOP_CLASS,
                      TONE_ACTION_CLASS[tone],
                    )}
                  >
                    {item.action.label}
                  </button>
                )}
                {showDismiss && (
                  <button
                    type="button"
                    aria-label={dismissLabel}
                    title={dismissLabel}
                    onClick={item.onDismiss}
                    className="oc-btn-tactile -my-1 -mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-faint/80 transition-colors hover:bg-fg/[0.06] hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:-my-1.5 [@media(hover:none)]:-ml-1.5 [@media(hover:none)]:-mr-2 [@media(hover:none)]:size-9"
                  >
                    <X size={13} strokeWidth={1.85} aria-hidden="true" />
                  </button>
                )}
                {showOverflowToggle && (
                  <button
                    type="button"
                    data-testid="composer-tray-overflow-toggle"
                    aria-expanded={isExpanded}
                    aria-label={
                      isExpanded
                        ? "收起多余状态"
                        : `展开全部 ${ordered.length} 项（另有 ${hiddenCount} 项）`
                    }
                    title={
                      isExpanded
                        ? "收起多余状态"
                        : `展开其余 ${hiddenCount} 项${hiddenSummary ? `：${hiddenSummary}` : ""}`
                    }
                    onClick={toggleExpanded}
                    className={cn(
                      "oc-btn-tactile inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-border bg-surface/95 px-2 text-caption font-medium leading-none text-fg/80 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:border-border-strong hover:bg-surface hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:border-fg/[0.12] dark:bg-elevated/95 dark:text-fg/85 dark:hover:border-fg/[0.2] dark:hover:bg-elevated",
                      TOUCH_HIT_SLOP_CLASS,
                    )}
                  >
                    {isExpanded ? (
                      <>
                        <span>收起</span>
                        <ChevronUp size={12} strokeWidth={2.1} aria-hidden="true" className="shrink-0 text-muted/80" />
                      </>
                    ) : (
                      <>
                        <span className="hidden sm:inline">展开</span>
                        <span
                          data-testid="composer-tray-stack-count"
                          className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-fg px-1 font-mono text-micro font-semibold tabular-nums leading-none text-surface"
                        >
                          {ordered.length}
                        </span>
                        <ChevronDown size={12} strokeWidth={2.1} aria-hidden="true" className="shrink-0 text-muted/80" />
                      </>
                    )}
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
