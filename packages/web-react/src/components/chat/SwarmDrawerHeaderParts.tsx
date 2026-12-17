import type { SwarmSnapshot } from "@openclaude/protocol/browser";
import { Activity, AlertTriangle, OctagonX, ShieldAlert } from "lucide-react";
import { cn } from "../../lib/utils";
import { Button } from "../ui";
import "../ui/swarmInlineStudio.css";
import { SwarmElapsedTicker } from "./SwarmElapsedTicker";
import type { detectSwarmAlerts, summarizeSwarmCounts } from "./swarmUtils";

export function drawerIconBadgeClass(active: boolean, phase: SwarmSnapshot["phase"]): string {
  if (active) return "oc-icon-badge-accent";
  if (phase === "completed") return "oc-icon-badge-success";
  return phase === "error" ? "oc-icon-badge-danger" : "oc-icon-badge-warning";
}

export function drawerHeaderTone(
  active: boolean,
  phase: SwarmSnapshot["phase"],
): "accent" | "success" | "warning" | "danger" {
  if (active) return "accent";
  if (phase === "completed") return "success";
  return phase === "error" ? "danger" : "warning";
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
  const headerTone = drawerHeaderTone(active, snapshot.phase);
  return (
    <>
      <div
        data-testid="swarm-drawer-mobile-meta"
        className="mt-1 flex items-center gap-1.5 truncate text-caption text-faint sm:hidden"
      >
        <span className="inline-flex items-center gap-1.5 tabular-nums">
          <span className="oc-swarm-live-dot inline-block size-1.5 shrink-0 rounded-full" data-tone={headerTone} aria-hidden />
          {counts.working > 0
            ? `${counts.working}/${totalMembers} 活跃`
            : `${counts.live}/${totalMembers} 成员`}
        </span>
        <span aria-hidden="true" className="opacity-50">·</span>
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
            <span aria-hidden="true" className="opacity-50">·</span>
            <span className="truncate text-warning" title={dirtyWorktrees.join(", ")}>
              {dirtyWorktrees.length} 项改动待合并
            </span>
          </>
        )}
      </div>
      <div className="mt-1.5 hidden flex-wrap items-center gap-1.5 text-micro text-muted sm:flex">
        <span className="oc-studio-well inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 tabular-nums">
          <span className="oc-swarm-live-dot inline-block size-1.5 shrink-0 rounded-full" data-tone={headerTone} aria-hidden />
          <span>
            {counts.working > 0
              ? `${counts.working} 推进中 · ${counts.waiting} 待命`
              : `${counts.live} 名成员`}
            {counts.killed > 0 ? ` · ${counts.killed} 已归档` : ""}
          </span>
        </span>
        <span className="oc-studio-well inline-flex items-center rounded-full px-2 py-0.5 tabular-nums text-faint">
          {snapshot.totalPosts} 条讨论
        </span>
        <span className="oc-studio-well inline-flex items-center rounded-full px-2 py-0.5 font-mono tabular-nums text-muted">
          <SwarmElapsedTicker
            startedAt={snapshot.startedAt}
            endedAt={snapshot.updatedAt}
            active={active}
            prefix={active ? undefined : "总耗时 "}
            data-testid="swarm-drawer-elapsed"
          />
        </span>
        {totalTokensLabel && (
          <span
            data-testid="swarm-drawer-total-tokens"
            title={
              cacheHitRatePct != null
                ? `整群总 Token · 缓存命中率 ${cacheHitRatePct}%`
                : "整群输入 / 输出 Token 汇总"
            }
            className="oc-studio-well inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono tabular-nums text-muted"
          >
            <Activity size={10} aria-hidden className="text-faint" />
            <span>{totalTokensLabel}</span>
            {cacheHitRatePct != null && (
              <span className="rounded-full bg-hover px-1.5 py-0 text-micro text-faint">
                缓存 {cacheHitRatePct}%
              </span>
            )}
          </span>
        )}
        {counts.failed > 0 && (
          <span
            data-tone="danger"
            className="oc-studio-tint inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium text-danger"
          >
            <AlertTriangle size={10} aria-hidden />
            {counts.failed} 成员异常
          </span>
        )}
        {dirtyWorktrees.length > 0 && (
          <span
            data-testid="swarm-drawer-dirty-worktrees"
            data-tone="warning"
            className="oc-studio-tint inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium text-warning"
            title={dirtyWorktrees.join(", ")}
          >
            <AlertTriangle size={10} aria-hidden />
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
      data-tone="danger"
      className="oc-studio-tint flex flex-wrap items-center justify-between gap-2 border-x-0 border-t-0 px-3.5 py-2 sm:px-4"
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
          className="min-h-11 rounded-full sm:min-h-8"
        >
          取消
        </Button>
        <Button
          type="button"
          size="sm"
          variant="danger"
          data-testid="swarm-abort-confirm-btn"
          onClick={onConfirm}
          className="min-h-11 rounded-full sm:min-h-8"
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
  const tone = alerts.failedMembers.length > 0 ? "danger" : "warning";
  return (
    <div
      data-testid="swarm-alert-banner"
      data-tone={tone}
      className={cn(
        "oc-studio-tint flex flex-wrap items-center justify-between gap-2 border-x-0 border-t-0 px-3.5 py-1.5 text-caption sm:px-4",
        tone === "danger" ? "text-danger" : "text-warning",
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
          className="oc-swarm-studio-cta oc-spring-press shrink-0 rounded-full border border-border-strong bg-surface px-2.5 py-0.5 text-caption font-medium text-fg transition-colors hover:bg-hover dark:bg-elevated [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
        >
          {alerts.primaryFocusMember ? `聚焦 @${alerts.primaryFocusMember}` : "查看预警"}
        </button>
      )}
    </div>
  );
}
