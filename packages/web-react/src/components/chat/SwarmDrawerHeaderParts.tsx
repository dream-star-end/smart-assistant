import type { SwarmSnapshot } from "@openclaude/protocol/browser";
import { Activity, AlertTriangle, OctagonX, ShieldAlert } from "lucide-react";
import { cn } from "../../lib/utils";
import { Button } from "../ui";
import { SwarmElapsedTicker } from "./SwarmElapsedTicker";
import type { detectSwarmAlerts, summarizeSwarmCounts } from "./swarmUtils";

export function drawerIconBadgeClass(active: boolean, phase: SwarmSnapshot["phase"]): string {
  if (active) return "oc-icon-badge-accent";
  if (phase === "completed") return "oc-icon-badge-success";
  return phase === "error" ? "oc-icon-badge-danger" : "oc-icon-badge-warning";
}

export function SwarmDrawerHeaderMetaRow({
  snapshot,
  active,
  counts,
  totalTokensLabel,
  cacheHitRatePct,
  dirtyWorktrees,
}: {
  snapshot: SwarmSnapshot;
  active: boolean;
  counts: ReturnType<typeof summarizeSwarmCounts>;
  totalTokensLabel: string;
  cacheHitRatePct: number | null | undefined;
  dirtyWorktrees: readonly string[];
}) {
  const totalMembers = snapshot.members.length;
  return (
    <>
      <div
        data-testid="swarm-drawer-mobile-meta"
        className="mt-0.5 flex items-center gap-1.5 truncate text-caption text-faint sm:hidden"
      >
        <span className="tabular-nums">
          {counts.working > 0
            ? `${counts.working}/${totalMembers} 活跃`
            : `${counts.live}/${totalMembers} 成员`}
        </span>
        <span aria-hidden="true">·</span>
        <SwarmElapsedTicker
          startedAt={snapshot.startedAt}
          endedAt={snapshot.updatedAt}
          active={active}
          prefix={active ? undefined : "总耗时 "}
          data-testid="swarm-drawer-mobile-elapsed"
          className="font-mono tabular-nums text-muted"
        />
        {dirtyWorktrees.length > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <span className="truncate text-warning" title={dirtyWorktrees.join(", ")}>
              {dirtyWorktrees.length} 项改动待合并
            </span>
          </>
        )}
      </div>
      <div className="mt-0.5 hidden flex-wrap items-center gap-x-3 gap-y-0.5 text-caption text-faint sm:flex">
        <span className="tabular-nums">
          {counts.working > 0
            ? `${counts.working} 运行中 · ${counts.waiting} 待命`
            : `${counts.live} 名成员`}
          {counts.killed > 0 ? ` · ${counts.killed} 已回收` : ""}
        </span>
        <span className="tabular-nums">{snapshot.totalPosts} 条讨论</span>
        <SwarmElapsedTicker
          startedAt={snapshot.startedAt}
          endedAt={snapshot.updatedAt}
          active={active}
          prefix={active ? undefined : "总耗时 "}
          data-testid="swarm-drawer-elapsed"
          className="font-mono tabular-nums text-muted"
        />
        {totalTokensLabel && (
          <span
            data-testid="swarm-drawer-total-tokens"
            title={
              cacheHitRatePct != null
                ? `整群总 Token · 缓存命中率 ${cacheHitRatePct}%`
                : "整群输入 / 输出 Token 汇总"
            }
            className="inline-flex items-center gap-1 font-mono tabular-nums text-muted"
          >
            <Activity size={11} aria-hidden className="text-faint" />
            <span>{totalTokensLabel}</span>
            {cacheHitRatePct != null && (
              <span className="rounded bg-hover px-1 py-0 text-micro text-muted">
                缓存 {cacheHitRatePct}%
              </span>
            )}
          </span>
        )}
        {counts.failed > 0 && (
          <span className="inline-flex items-center gap-1 text-danger">
            <AlertTriangle size={11} />
            {counts.failed} 成员异常
          </span>
        )}
        {dirtyWorktrees.length > 0 && (
          <span
            data-testid="swarm-drawer-dirty-worktrees"
            className="inline-flex items-center gap-1 rounded bg-warning-soft px-1.5 py-0 text-warning"
            title={dirtyWorktrees.join(", ")}
          >
            <AlertTriangle size={11} />
            {dirtyWorktrees.length} 项改动待合并
          </span>
        )}
      </div>
    </>
  );
}

export function SwarmDrawerAbortConfirmBar({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div
      data-testid="swarm-abort-confirm"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-danger-soft/50 px-3.5 py-2 sm:px-4"
    >
      <span className="inline-flex items-center gap-1.5 text-caption font-semibold text-danger">
        <ShieldAlert size={14} aria-hidden />
        确认中止整轮蜂群协作？正在运行的成员将被中断，已产出的讨论记录会保留。
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={onCancel}
          className="min-h-11 sm:min-h-8"
        >
          取消
        </Button>
        <Button
          type="button"
          size="sm"
          variant="danger"
          data-testid="swarm-abort-confirm-btn"
          onClick={onConfirm}
          className="min-h-11 sm:min-h-8"
        >
          <OctagonX size={12} aria-hidden />
          确认中止
        </Button>
      </div>
    </div>
  );
}

export function SwarmDrawerAlertBanner({
  alerts,
  onFocusAlert,
}: {
  alerts: NonNullable<ReturnType<typeof detectSwarmAlerts>>;
  onFocusAlert: () => void;
}) {
  return (
    <div
      data-testid="swarm-alert-banner"
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 border-b border-border/80 px-3.5 py-1.5 text-caption sm:px-4",
        alerts.failedMembers.length > 0
          ? "oc-callout-danger bg-danger-soft/35 text-danger"
          : "oc-callout-warning bg-warning-soft/45 text-warning",
      )}
    >
      <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
        <AlertTriangle size={13} aria-hidden className="shrink-0" />
        <span className="truncate">{alerts.summary}</span>
      </span>
      {(alerts.primaryFocusMember || alerts.primaryFocusSeq) && (
        <button
          type="button"
          data-testid="swarm-alert-focus-btn"
          onClick={onFocusAlert}
          className="oc-spring-press shrink-0 rounded-md bg-surface/85 px-2 py-0.5 text-caption font-semibold text-fg transition-colors hover:bg-surface [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
        >
          {alerts.primaryFocusMember ? `聚焦 @${alerts.primaryFocusMember}` : "查看预警"}
        </button>
      )}
    </div>
  );
}
