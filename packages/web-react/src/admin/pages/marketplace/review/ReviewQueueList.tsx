import { Check, X } from "lucide-react";
import type { MarketplacePending } from "../../../../lib/types";
import { cn } from "../../../../lib/utils";
import { Badge, Button, Checkbox, TimeAgo } from "../../../../components/ui";
import { kindLabel, queueStatusChip, waitedDays } from "./types";

/**
 * 审核工作台左侧待审队列：
 * - 顶部全选 + 计数条；勾选后自然浮出轻巧批量操作条（保留插件不可批量批准的安全守卫）
 * - 每条卡片克制清爽：勾选框、能力类型微标、名称与版本、提交者与等待时长、单一高辨识度状态胶囊
 */
export function ReviewQueueList({
  rows,
  activeId,
  selected,
  connectorVerified,
  busy,
  onSelectActive,
  onToggleAll,
  onToggleOne,
  onClearSelection,
  onBatchReview,
}: {
  rows: MarketplacePending[];
  activeId: string | null;
  selected: ReadonlySet<string>;
  connectorVerified: ReadonlySet<string>;
  busy: string | null;
  onSelectActive: (versionId: string) => void;
  onToggleAll: (checked: boolean) => void;
  onToggleOne: (versionId: string, checked: boolean) => void;
  onClearSelection: () => void;
  onBatchReview: (decision: "approve" | "reject") => void;
}) {
  const visibleIds = rows.map((r) => r.versionId);
  const selectedVisibleIds = visibleIds.filter((id) => selected.has(id));
  const selectedHasConnector = rows.some(
    (r) => selected.has(r.versionId) && r.kind === "connector",
  );
  const allSelected = visibleIds.length > 0 && selectedVisibleIds.length === visibleIds.length;

  return (
    <section
      aria-label="待审队列"
      className="oc-surface-card flex min-w-0 flex-col overflow-hidden rounded-2xl"
    >
      {/* 顶部全选与计数条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-surface px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <Checkbox
            label="全选"
            className="items-center text-muted"
            checked={allSelected}
            indeterminate={selectedVisibleIds.length > 0 && !allSelected}
            onChange={(e) => onToggleAll(e.currentTarget.checked)}
          />
          <span className="oc-badge-craft rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
            已选 {selectedVisibleIds.length} / {rows.length}
          </span>
        </div>
        {selectedVisibleIds.length > 0 && (
          <button
            type="button"
            onClick={onClearSelection}
            className="inline-flex min-h-8 items-center rounded-md px-1.5 text-caption text-faint outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            取消选择
          </button>
        )}
      </div>

      {/* 勾选后滑出的批量操作条 */}
      {selectedVisibleIds.length > 0 && (
        <div className="flex flex-col gap-2 border-b border-border/80 bg-accent-soft/35 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-caption font-semibold tabular-nums text-fg">
              已选 {selectedVisibleIds.length} 项
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => onBatchReview("reject")}
                loading={busy === "batch:reject"}
                disabled={busy !== null}
              >
                {busy === "batch:reject" ? null : <X size={13} strokeWidth={1.9} aria-hidden="true" />}
                批量拒绝
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => onBatchReview("approve")}
                loading={busy === "batch:approve"}
                disabled={selectedHasConnector || busy !== null}
              >
                {busy === "batch:approve" ? null : (
                  <Check size={13} strokeWidth={2} aria-hidden="true" />
                )}
                批量批准
              </Button>
            </div>
          </div>
          {selectedHasConnector && (
            <p className="text-caption leading-snug text-warning">
              插件需逐个核对安全决策并确认功能验收，不能批量批准。
            </p>
          )}
        </div>
      )}

      {/* 队列列表 */}
      <ul className="flex max-h-[calc(100dvh-260px)] min-h-0 flex-col divide-y divide-border/70 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
        {rows.map((r) => {
          const isActive = activeId === r.versionId;
          const chip = queueStatusChip(r, connectorVerified);
          const waited = waitedDays(r.createdAt);
          const rowBusy = busy === `approve:${r.versionId}` || busy === `reject:${r.versionId}`;

          return (
            <li
              key={r.versionId}
              className={cn(
                "flex items-start gap-2 px-3 py-3 transition-colors",
                isActive ? "bg-accent-soft/40" : "hover:bg-hover/50",
                rowBusy && "opacity-60",
              )}
            >
              <Checkbox
                className="shrink-0"
                controlClassName="mt-1"
                checked={selected.has(r.versionId)}
                onChange={(e) => onToggleOne(r.versionId, e.currentTarget.checked)}
                aria-label={`选择 ${r.name}`}
              />

              <button
                type="button"
                onClick={() => onSelectActive(r.versionId)}
                aria-current={isActive ? "true" : undefined}
                className="flex min-h-11 min-w-0 flex-1 flex-col gap-1.5 rounded-lg px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 rounded-sm bg-hover px-1.5 py-0.5 text-caption font-medium text-muted">
                      {kindLabel(r.kind)}
                    </span>
                    <span className="truncate text-body font-semibold tracking-tight text-fg">
                      {r.name}
                    </span>
                  </span>
                  <span className="shrink-0 font-mono text-caption tabular-nums text-faint">
                    v{r.version}
                  </span>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="truncate text-caption text-faint">
                    #{r.submittedBy} ·{" "}
                    <TimeAgo value={r.createdAt} tooltip={false} className="tabular-nums" />
                    {waited >= 1 ? ` · 等 ${waited} 天` : ""}
                  </span>
                  <Badge tone={chip.tone} size="sm">
                    {chip.label}
                  </Badge>
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
