import { X } from "lucide-react";
import type { ReactNode } from "react";

export function formatClusterTime(at?: number | null): string {
  if (!at) return "暂无";
  try {
    return new Date(at).toLocaleString("zh-CN", {
      month: "2-digit", day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "刚刚";
  }
}

export function InspectorShell({
  ariaLabel,
  onClose,
  children,
}: {
  ariaLabel: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <>
      <button
        type="button"
        data-testid="cluster-inspector-backdrop"
        aria-label="点击空白关闭检查器"
        onClick={onClose}
        className="fixed inset-0 z-30 bg-black/25 backdrop-blur-[1px] md:hidden"
      />
      <aside
        data-testid="cluster-inspector"
        aria-label={ariaLabel}
        onPointerDown={(e) => e.stopPropagation()}
        className="oc-sheet-in-bottom md:oc-sheet-in-right fixed inset-x-2 bottom-2 top-auto z-40 flex max-h-[72dvh] w-auto flex-col overflow-hidden rounded-2xl border border-border-strong bg-surface/95 shadow-pop backdrop-blur-md md:absolute md:inset-x-auto md:bottom-20 md:right-3 md:top-16 md:z-30 md:max-h-none md:w-[392px] md:max-w-[calc(100vw-24px)]"
      >
        {children}
      </aside>
    </>
  );
}

export function InspectorHeader({
  icon,
  iconClass,
  title,
  badge,
  subtitle,
  actions,
  onClose,
}: {
  icon: ReactNode;
  iconClass: string;
  title: string;
  badge?: string;
  subtitle: string;
  actions?: ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${iconClass}`}>
          {icon}
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h2 className="truncate text-title font-semibold text-fg">{title}</h2>
            {badge && (
              <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-micro font-semibold text-accent">
                {badge}
              </span>
            )}
          </div>
          <p className="truncate text-caption text-faint">{subtitle}</p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {actions}
        <button
          type="button"
          aria-label="关闭检查器"
          onClick={onClose}
          className="rounded-lg p-1 text-faint transition-colors hover:bg-hover hover:text-fg"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
