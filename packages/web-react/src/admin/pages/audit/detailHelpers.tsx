import { ChevronLeft, ChevronRight, type LucideIcon, X } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { Button, IconButton, Sheet } from "../../../components/ui";

const DETAIL_KEY_LABELS: Record<string, string> = {
  path: "路径",
  route: "路由",
  method: "方法",
  reason: "原因",
  reason_code: "原因码",
  message: "说明",
  msg: "说明",
  error: "错误",
  code: "错误码",
  status: "状态",
  image: "镜像",
  tag: "版本",
  host: "主机",
  host_id: "主机",
  container: "容器",
  ip: "IP",
  action: "动作",
  target: "对象",
  user_id: "用户",
  count: "数量",
  duration_ms: "耗时(ms)",
};

function formatSummaryVal(v: unknown): string {
  if (v == null) return "—";
  if (typeof v === "string") return v.length > 36 ? `${v.slice(0, 36)}…` : v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `${v.length} 项`;
  if (typeof v === "object") return `${Object.keys(v as Record<string, unknown>).length} 个字段`;
  return String(v);
}

/** 将 detail 对象提炼为可读的一行语义摘要，避免列表单元直接展示截断裸 JSON。 */
export function summarizeDetail(detail: unknown): string {
  if (detail == null) return "—";
  if (typeof detail === "string") {
    const trimmed = detail.trim();
    return trimmed || "—";
  }
  if (Array.isArray(detail)) {
    return detail.length === 0 ? "—" : `共 ${detail.length} 条明细`;
  }
  if (typeof detail === "object") {
    const entries = Object.entries(detail as Record<string, unknown>).filter(
      ([, v]) => v !== undefined && v !== null && v !== "",
    );
    if (entries.length === 0) return "—";
    const top = entries.slice(0, 3).map(([k, v]) => {
      const label = DETAIL_KEY_LABELS[k] ?? k;
      return `${label}：${formatSummaryVal(v)}`;
    });
    const suffix = entries.length > 3 ? ` 等 ${entries.length} 项` : "";
    return `${top.join(" · ")}${suffix}`;
  }
  return String(detail);
}

/** 审计详情右侧抽屉：统一支持「上一条 / 下一条」连续翻阅与键盘快捷切换。 */
export function AuditDetailSheet({
  open,
  onClose,
  title,
  description,
  icon: Icon,
  iconTone = "accent",
  index,
  total,
  onPrev,
  onNext,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  icon: LucideIcon;
  iconTone?: "accent" | "info" | "danger" | "warning";
  index: number;
  total: number;
  onPrev: () => void;
  onNext: () => void;
  children: ReactNode;
}) {
  const hasPrev = index > 0;
  const hasNext = index >= 0 && index < total - 1;

  // 支持 ← / → 快捷键连续翻阅（焦点位于输入框时不拦截）。
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (e.key === "ArrowLeft" && hasPrev) {
        e.preventDefault();
        onPrev();
      } else if (e.key === "ArrowRight" && hasNext) {
        e.preventDefault();
        onNext();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, hasPrev, hasNext, onPrev, onNext]);

  const badgeToneClass =
    iconTone === "danger"
      ? "oc-icon-badge-danger"
      : iconTone === "warning"
        ? "oc-icon-badge-warning"
        : iconTone === "info"
          ? "oc-icon-badge-info"
          : "oc-icon-badge-accent";

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      side="right"
      srTitle={`${title}抽屉`}
      className="oc-surface-popover w-[42rem] max-w-[94vw] bg-surface"
    >
      <div className="flex items-start justify-between gap-3 border-b border-border/80 bg-sidebar/45 px-5 py-4 dark:bg-elevated/45">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className={`oc-icon-badge ${badgeToneClass} size-9 shrink-0 rounded-xl`}>
            <Icon size={16} strokeWidth={1.95} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-title font-semibold tracking-tight text-fg">{title}</h2>
              {total > 0 && index >= 0 && (
                <span className="oc-surface-recessed rounded-full px-2 py-0.5 font-mono text-caption tabular-nums text-muted">
                  第 {index + 1} / {total} 条
                </span>
              )}
            </div>
            {description && <p className="mt-0.5 text-caption text-muted">{description}</p>}
          </div>
        </div>
        <IconButton
          size="sm"
          aria-label="关闭"
          onClick={onClose}
          className="oc-icon-btn-tactile"
        >
          <X size={16} />
        </IconButton>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>

      <div className="flex items-center justify-between gap-2 border-t border-border/80 bg-sidebar/40 px-5 py-3 dark:bg-elevated/40">
        <div className="flex items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            disabled={!hasPrev}
            onClick={onPrev}
            className="oc-btn-tactile gap-1 max-sm:min-h-11"
          >
            <ChevronLeft size={14} />
            上一条
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={!hasNext}
            onClick={onNext}
            className="oc-btn-tactile gap-1 max-sm:min-h-11"
          >
            下一条
            <ChevronRight size={14} />
          </Button>
        </div>
        <Button variant="ghost" size="sm" onClick={onClose} className="max-sm:min-h-11">
          关闭
        </Button>
      </div>
    </Sheet>
  );
}
