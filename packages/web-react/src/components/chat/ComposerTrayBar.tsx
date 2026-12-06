import { X } from "lucide-react";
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
  danger: "bg-danger/10 text-danger ring-danger/18 dark:bg-danger/16 dark:ring-danger/25",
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
    "border-danger/25 bg-surface/95 text-danger shadow-[0_1px_2px_rgba(0,0,0,0.04)] hover:border-danger/40 hover:bg-surface dark:bg-elevated/90 dark:hover:bg-elevated",
};

/** 触屏端使用透明伪元素扩充纵向/横向命中热区，保持视觉胶囊精巧不膨胀。 */
const TOUCH_HIT_SLOP_CLASS =
  "relative [@media(hover:none)]:before:absolute [@media(hover:none)]:before:-inset-x-1 [@media(hover:none)]:before:-inset-y-1.5 [@media(hover:none)]:before:content-['']";

export function ComposerTrayBar({
  items,
  maxVisible = 1,
  className,
}: {
  items: readonly ComposerTrayItem[];
  maxVisible?: number;
  className?: string;
}) {
  const ordered = useMemo(() => resolveComposerTrayItems(items), [items]);
  const limit = Math.max(1, maxVisible);
  const hiddenCount = Math.max(0, ordered.length - limit);
  const hasOverflow = hiddenCount > 0;
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!hasOverflow) setExpanded(false);
  }, [hasOverflow]);

  if (ordered.length === 0) return null;

  const isExpanded = hasOverflow && expanded;
  const visibleItems = isExpanded ? ordered : ordered.slice(0, limit);

  return (
    <div
      data-testid="composer-tray-header"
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
        const itemTitle = item.title ?? (item.detail ? `${item.label} · ${item.detail}` : item.label);
        const dismissLabel = item.dismissLabel ?? `关闭 ${item.label}`;
        const showOverflowToggle = idx === 0 && hasOverflow;
        const hasRightControls = Boolean(item.action || item.onDismiss || showOverflowToggle);

        const structuredContent = (
          <>
            {item.icon && (
              <span
                aria-hidden="true"
                className={cn(
                  "inline-flex size-5 shrink-0 items-center justify-center rounded-full ring-1 ring-inset",
                  TONE_ICON_BADGE_CLASS[tone],
                )}
              >
                {item.icon}
              </span>
            )}
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="max-w-[58%] shrink-0 truncate text-[12px] font-semibold tracking-[-0.01em] text-fg">
                {item.label}
              </span>
              {item.detail && (
                <>
                  <span aria-hidden="true" className="shrink-0 text-fg/25">
                    ·
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[11.5px] font-normal text-muted/75">
                    {item.detail}
                  </span>
                </>
              )}
            </span>
          </>
        );

        return (
          <div
            key={item.id}
            data-testid={!hasCustomNode && item.onClick ? undefined : itemTestId}
            data-tone={tone}
            className="flex min-h-8 min-w-0 items-center gap-2 py-1 pl-3.5 pr-2.5 sm:pl-4 sm:pr-3"
          >
            {hasCustomNode ? (
              <div className="flex min-w-0 flex-1 items-center">{customNode}</div>
            ) : item.onClick ? (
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
                      "oc-btn-tactile inline-flex h-6 shrink-0 items-center rounded-full border px-2.5 text-[11px] font-medium leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
                      TOUCH_HIT_SLOP_CLASS,
                      TONE_ACTION_CLASS[tone],
                    )}
                  >
                    {item.action.label}
                  </button>
                )}
                {item.onDismiss && (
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
                    title={isExpanded ? "收起多余状态" : `展开其余 ${hiddenCount} 项`}
                    onClick={() => setExpanded((v) => !v)}
                    className={cn(
                      "oc-btn-tactile inline-flex h-6 shrink-0 items-center rounded-full border border-border bg-surface/95 px-2 font-mono text-[11px] font-medium tabular-nums leading-none text-muted shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition-colors hover:border-border-strong hover:bg-surface hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:bg-elevated/90 dark:hover:bg-elevated",
                      TOUCH_HIT_SLOP_CLASS,
                    )}
                  >
                    {isExpanded ? "收起" : `+${hiddenCount}`}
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
