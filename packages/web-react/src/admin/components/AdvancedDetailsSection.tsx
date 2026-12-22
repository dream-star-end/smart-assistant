import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Badge } from "../../components/ui";
import { cn } from "../../lib/utils";

/**
 * 渐进式披露折叠区（Clarvy Atelier 工艺）：
 * 默认收起底层工程/技术细节（如原始 Prometheus 计数器、长周期 cohort 漏斗、主机堆叠分布、原始配置等），
 * 让管理员首屏只看简单易懂的白话结论与核心操作；需要深入排障时一键展开，零能力丢失。
 */
export function AdvancedDetailsSection({
  title = "高级技术与工程明细",
  hint = "默认收起以保持界面清爽，深入排查时点击展开",
  badgeText,
  defaultOpen = false,
  children,
  className,
}: {
  title?: string;
  hint?: string;
  badgeText?: string;
  defaultOpen?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <section className={cn("oc-surface-card overflow-hidden rounded-xl", className)}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="oc-btn-tactile flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left outline-none transition-colors hover:bg-hover/60 focus-visible:ring-2 focus-visible:ring-ring sm:px-5"
      >
        <div className="flex min-w-0 items-center gap-3">
          <span className="oc-icon-badge size-8 shrink-0 rounded-lg text-muted">
            <SlidersHorizontal size={15} strokeWidth={1.9} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-section font-semibold tracking-tight text-fg">{title}</span>
              {badgeText && (
                <Badge tone="neutral" size="sm">
                  {badgeText}
                </Badge>
              )}
            </div>
            {hint && (
              <p className="mt-0.5 truncate text-meta text-muted" title={hint}>
                {hint}
              </p>
            )}
          </div>
        </div>
        <span className="flex shrink-0 items-center gap-1.5 text-meta font-medium text-muted">
          <span className="hidden sm:inline">{open ? "收起明细" : "查看明细"}</span>
          <ChevronDown
            size={16}
            className={cn("transition-transform duration-200", open && "rotate-180")}
          />
        </span>
      </button>
      {open && (
        <div className="border-t border-border/80 bg-bg/40 px-4 py-4 sm:px-5 sm:py-5">
          {children}
        </div>
      )}
    </section>
  );
}
