import { X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { cn } from "../../lib/utils";
import {
  resolveComposerTrayItems,
  type ComposerTrayItem,
  type ComposerTrayTone,
} from "./composerTray";

const TONE_ICON_CLASS: Record<ComposerTrayTone, string> = {
  neutral: "text-muted",
  accent: "text-accent",
  info: "text-info",
  warning: "text-warning",
  danger: "text-danger",
};

const TONE_ACTION_CLASS: Record<ComposerTrayTone, string> = {
  neutral: "border-border bg-surface/80 text-muted hover:border-border-strong hover:bg-hover hover:text-fg",
  accent: "border-accent/25 bg-accent-soft/75 text-accent hover:bg-accent-soft",
  info: "border-info/25 bg-info-soft/75 text-info hover:bg-info-soft",
  warning: "border-warning/25 bg-warning-soft/75 text-warning hover:bg-warning-soft",
  danger: "border-border bg-surface/80 text-danger hover:border-border-strong hover:bg-hover",
};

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
        "flex flex-col divide-y divide-border/60 text-caption text-muted",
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
                className={cn("inline-flex shrink-0 items-center", TONE_ICON_CLASS[tone])}
              >
                {item.icon}
              </span>
            )}
            <span className="min-w-0 shrink truncate font-medium text-fg">{item.label}</span>
            {item.detail && (
              <>
                <span aria-hidden="true" className="shrink-0 text-faint">
                  ·
                </span>
                <span className="min-w-0 shrink-[2] truncate text-faint">{item.detail}</span>
              </>
            )}
          </>
        );

        return (
          <div
            key={item.id}
            data-testid={!hasCustomNode && item.onClick ? undefined : itemTestId}
            data-tone={tone}
            className="flex min-h-7 min-w-0 items-center gap-2 px-3 py-1 sm:px-3.5 [@media(hover:none)]:min-h-10"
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
                className="oc-btn-tactile -mx-1 flex min-h-6 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 text-left outline-none transition-colors hover:bg-hover/80 hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-9"
              >
                {structuredContent}
              </button>
            ) : (
              <div
                aria-label={item.ariaLabel}
                title={itemTitle}
                className="flex min-w-0 flex-1 items-center gap-1.5"
              >
                {structuredContent}
              </div>
            )}

            {hasRightControls && (
              <div className="flex shrink-0 items-center gap-1">
                {item.action && (
                  <button
                    type="button"
                    data-testid={item.action.testId}
                    aria-label={item.action.ariaLabel}
                    title={item.action.title ?? item.action.label}
                    disabled={item.action.disabled}
                    onClick={item.action.onClick}
                    className={cn(
                      "oc-btn-tactile inline-flex h-5.5 shrink-0 items-center rounded-full border px-2 text-micro font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [@media(hover:none)]:min-h-9 [@media(hover:none)]:px-2.5",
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
                    className="oc-btn-tactile inline-flex size-5 shrink-0 items-center justify-center rounded-full text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-9"
                  >
                    <X size={12} strokeWidth={1.9} aria-hidden="true" />
                  </button>
                )}
                {showOverflowToggle && (
                  <button
                    type="button"
                    data-testid="composer-tray-overflow-toggle"
                    aria-expanded={isExpanded}
                    title={isExpanded ? "收起多余状态" : `展开其余 ${hiddenCount} 项`}
                    onClick={() => setExpanded((v) => !v)}
                    className="oc-btn-tactile inline-flex h-5.5 shrink-0 items-center rounded-full border border-border bg-surface/80 px-2 font-mono text-micro font-medium tabular-nums text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-9 [@media(hover:none)]:px-2.5"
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
