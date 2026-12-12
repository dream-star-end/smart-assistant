/**
 * SwarmInlineCard — Soft Studio in-timeline collaboration card for Antigravity native swarms.
 *
 * Replaces heavy dashboard chrome with calm editorial hierarchy:
 * - Soft ambient top glow & quiet ghost CTA ("沉浸看板") instead of saturated telemetry headers
 * - Role-distinct Soft Studio seats; in multi-worker bursts (>3 live, ≥2 working) active workers
 *   take the primary grid while standby & completed members fold into a compact status strip
 * - Warm completed archive ribbon (replacing cold "已回收" jargon)
 * - Column-aligned de-noised activity feed without triple-pill clutter
 * - Quiet collapsible telemetry capsule in the footer (elapsed / tokens / cache)
 */
import type {
  RoundtableHandoffPayload,
  SwarmMemberSnapshot,
  SwarmPhase,
  SwarmSnapshot,
} from "@openclaude/protocol/browser";
import { AlertTriangle, ChevronUp, ExternalLink } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/utils";
import { Spinner } from "../ui";
import { SolarIcon } from "../ui/SolarIcons";
import "./liveActivity.css";
import "./swarmInlineStudio.css";
import { RoundtableInlineCard } from "./RoundtableInlineCard";
import { isRoundtableSnapshot } from "./roundtableUtils";
import { SwarmElapsedTicker } from "./SwarmElapsedTicker";
import { StudioActivityFeed, StudioQuietFooter } from "./SwarmInlineStudioFeed";
import {
  StudioArchivedOrStandbyBar,
  StudioMemberSeatCard,
  type OpenBoardExtra,
} from "./SwarmInlineStudioParts";
import {
  getPreservedDirtyWorktrees,
  isSwarmActive,
  summarizeSwarmCounts,
  summarizeSwarmTelemetry,
  swarmPhaseMeta,
  type SwarmOpenRequest,
} from "./swarmUtils";

function swarmHeaderIconTone(active: boolean, phase: SwarmPhase): string {
  if (active) return "oc-icon-badge-accent";
  if (phase === "completed") return "oc-icon-badge-success";
  return phase === "error" ? "oc-icon-badge-danger" : "oc-icon-badge-warning";
}

function swarmTopTintTone(active: boolean, phase: SwarmPhase): "accent" | "success" | "warning" | "danger" {
  if (active) return "accent";
  if (phase === "completed") return "success";
  return phase === "error" ? "danger" : "warning";
}

function HeaderStatusSubline({
  snapshot,
  active,
  collapsed,
  counts,
  dirtyWorktrees,
}: {
  snapshot: SwarmSnapshot;
  active: boolean;
  collapsed: boolean;
  counts: ReturnType<typeof summarizeSwarmCounts>;
  dirtyWorktrees: readonly string[];
}) {
  const phase = swarmPhaseMeta(snapshot.phase);
  const tintTone = swarmTopTintTone(active, snapshot.phase);

  if (active) {
    return (
      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-faint">
        <span className="inline-flex items-center gap-1.5 pl-0.5 font-medium text-accent">
          <span className="oc-swarm-live-dot inline-block size-1.5 shrink-0 rounded-full" data-tone={tintTone} aria-hidden />
          <span>{counts.working > 0 ? `${counts.working} 人推进中` : phase.label}</span>
        </span>
        {counts.waiting > 0 && (
          <>
            <span className="opacity-40">·</span>
            <span className="tabular-nums">{counts.waiting} 人待命</span>
          </>
        )}
        {counts.killed > 0 && (
          <>
            <span className="opacity-40">·</span>
            <span className="tabular-nums">{counts.killed} 项已完成</span>
          </>
        )}
        {collapsed && counts.failed > 0 && (
          <>
            <span className="opacity-40">·</span>
            <span className="font-medium text-danger tabular-nums">{counts.failed} 异常</span>
          </>
        )}
        {collapsed && (
          <>
            <span className="opacity-40">·</span>
            <SwarmElapsedTicker
              startedAt={snapshot.startedAt}
              endedAt={snapshot.updatedAt}
              active={active}
              data-testid="swarm-inline-elapsed"
              className="font-mono text-micro text-muted tabular-nums"
            />
          </>
        )}
      </div>
    );
  }

  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-faint">
      <span
        className={cn(
          "inline-flex items-center gap-1.5 pl-0.5 font-medium",
          snapshot.phase === "completed"
            ? "text-success"
            : snapshot.phase === "error"
              ? "text-danger"
              : "text-warning",
        )}
      >
        <span className="oc-swarm-live-dot inline-block size-1.5 shrink-0 rounded-full" data-tone={tintTone} aria-hidden />
        <span>{phase.label}</span>
      </span>
      {counts.total > 0 && (
        <>
          <span className="opacity-40">·</span>
          <span className="tabular-nums">
            {counts.total <= 1 && snapshot.totalPosts === 0 ? "单兵直答" : `${counts.total} 位成员`}
          </span>
        </>
      )}
      {snapshot.totalPosts > 0 && (
        <>
          <span className="opacity-40">·</span>
          <span className="tabular-nums">{snapshot.totalPosts} 条动态</span>
        </>
      )}
      {collapsed && dirtyWorktrees.length > 0 && (
        <span
          data-testid="swarm-dirty-worktree-notice"
          className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0 text-micro font-medium text-warning tabular-nums"
          title={`存在未合入改动的隔离工作树：${dirtyWorktrees.join(", ")}`}
        >
          <AlertTriangle size={10} aria-hidden />
          {dirtyWorktrees.length} 未合入 worktree
        </span>
      )}
      {collapsed && (
        <>
          <span className="opacity-40">·</span>
          <SwarmElapsedTicker
            startedAt={snapshot.startedAt}
            endedAt={snapshot.updatedAt}
            active={false}
            prefix="总耗时 "
            data-testid="swarm-inline-elapsed"
            className="font-mono text-micro text-muted tabular-nums"
          />
        </>
      )}
    </div>
  );
}

export const SwarmInlineCard = memo(function SwarmInlineCard({
  snapshot,
  cardId,
  blockId,
  onOpenBoard,
  swarmMode = false,
  onExitSwarmMode,
  onRoundtableHandoff,
  onSaveRoundtableTicket,
}: {
  snapshot: SwarmSnapshot;
  cardId?: string;
  blockId?: string;
  onOpenBoard?: (req: SwarmOpenRequest) => void;
  swarmMode?: boolean;
  onExitSwarmMode?: () => void;
  onRoundtableHandoff?: (handoff: RoundtableHandoffPayload, targetMode: "swarm" | "solo") => void;
  onSaveRoundtableTicket?: (snapshot: SwarmSnapshot) => Promise<void> | void;
}) {
  const openWith = (extra?: OpenBoardExtra) =>
    onOpenBoard?.({ snapshot, cardId, blockId, ...extra });
  const isRoundtable = isRoundtableSnapshot(snapshot);
  const active = isSwarmActive(snapshot.phase);
  const counts = summarizeSwarmCounts(snapshot.members);
  const recentPosts = snapshot.posts.slice(-3);
  const liveMembers = useMemo(() => snapshot.members.filter((m) => m.status !== "killed"), [snapshot.members]);
  const killedMembers = useMemo(() => snapshot.members.filter((m) => m.status === "killed"), [snapshot.members]);
  const dirtyWorktrees = useMemo(() => getPreservedDirtyWorktrees(snapshot), [snapshot]);

  const [everActive, setEverActive] = useState(active);
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const [showKilled, setShowKilled] = useState(false);
  const [showAllActive, setShowAllActive] = useState(false);
  const prevPhaseRef = useRef(snapshot.phase);

  useEffect(() => {
    if (active) setEverActive(true);
    const prev = prevPhaseRef.current;
    prevPhaseRef.current = snapshot.phase;
    if ((prev === "starting" || prev === "running") && snapshot.phase === "completed") {
      setUserCollapsed(null);
    }
  }, [active, snapshot.phase]);

  // Auto-collapse when completed (yielding viewport to the final answer) until the user manually toggles open.
  const collapsed = userCollapsed ?? (snapshot.phase === "completed" ? true : !active && !everActive);
  const telemetrySummary = useMemo(() => summarizeSwarmTelemetry(snapshot.members), [snapshot.members]);
  const iconBadgeTone = swarmHeaderIconTone(active, snapshot.phase);
  const topTintTone = swarmTopTintTone(active, snapshot.phase);

  // Active-first partitioning when multiple workers run in parallel inside a larger swarm (>3 live).
  const { primaryMembers, demotedStandby, overflowWorkingCount } = useMemo(() => {
    const workingOrFailed = liveMembers.filter((m) => (m.status === "working" && active) || Boolean(m.failed));
    const useActiveFirst = workingOrFailed.length >= 2 && liveMembers.length > 3;
    if (!useActiveFirst) {
      return { primaryMembers: liveMembers, demotedStandby: [] as SwarmMemberSnapshot[], overflowWorkingCount: 0 };
    }
    const standby = liveMembers.filter((m) => !(m.status === "working" && active) && !m.failed);
    const maxVisible = showAllActive ? workingOrFailed.length : 3;
    return {
      primaryMembers: workingOrFailed.slice(0, maxVisible),
      demotedStandby: standby,
      overflowWorkingCount: Math.max(0, workingOrFailed.length - maxVisible),
    };
  }, [liveMembers, active, showAllActive]);

  const gridColsClass =
    primaryMembers.length === 1
      ? "grid-cols-1"
      : primaryMembers.length === 2
        ? "grid-cols-1 @[420px]:grid-cols-2"
        : "grid-cols-1 @[420px]:grid-cols-2 @[600px]:grid-cols-3";

  const renderMemberCard = (member: SwarmMemberSnapshot) => (
    <StudioMemberSeatCard
      key={member.name}
      member={member}
      phase={snapshot.phase}
      active={active}
      startedAt={snapshot.startedAt}
      clickable={Boolean(onOpenBoard)}
      onSelect={() => openWith({ focusMember: member.name })}
    />
  );

  if (isRoundtable) {
    return (
      <RoundtableInlineCard
        snapshot={snapshot}
        collapsed={collapsed}
        onToggleCollapsed={() => setUserCollapsed(!collapsed)}
        clickable={Boolean(onOpenBoard)}
        onOpen={openWith}
        onRoundtableHandoff={onRoundtableHandoff}
        onSaveRoundtableTicket={onSaveRoundtableTicket}
      />
    );
  }

  return (
    <div
      data-testid="swarm-inline-card"
      data-swarm-id={snapshot.swarmId}
      data-active={active ? "true" : undefined}
      data-swarm-inline-active={active ? "true" : undefined}
      className={cn(
        "@container oc-swarm-studio-card group relative overflow-hidden rounded-2xl transition-[border-color,box-shadow,background-color] duration-200",
        !active && "animate-in",
      )}
    >
      {/* Top soft ambient header: wraps cleanly on narrow mobile so titles never clip to 6 chars */}
      <div
        className="oc-swarm-studio-top flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3.5 @[520px]:flex-nowrap"
        data-tone={topTintTone}
      >
        <button
          type="button"
          onClick={() => setUserCollapsed(!collapsed)}
          aria-expanded={!collapsed}
          className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            data-testid="swarm-header-icon"
            className={cn(
              "oc-icon-badge oc-swarm-studio-orb relative size-9 shrink-0 rounded-xl",
              iconBadgeTone,
            )}
          >
            <SolarIcon name="swarm" size={17} tone="inherit" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="line-clamp-2 text-title font-semibold tracking-[-0.012em] text-fg @[520px]:line-clamp-1 @[520px]:truncate">
              {snapshot.title || "蜂群协作"}
            </div>
            <HeaderStatusSubline
              snapshot={snapshot}
              active={active}
              collapsed={collapsed}
              counts={counts}
              dirtyWorktrees={dirtyWorktrees}
            />
          </div>
        </button>

        <div className="flex w-full shrink-0 items-center justify-end gap-1.5 @[520px]:w-auto">
          {!active && swarmMode && onExitSwarmMode && (
            <button
              type="button"
              data-testid="swarm-inline-switch-solo-btn"
              onClick={onExitSwarmMode}
              title="关闭蜂群编排，后续追问按单兵直接作答"
              className="oc-spring-press hidden rounded-full border border-border-strong bg-surface px-2.5 py-1 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg sm:inline-flex"
            >
              切回单兵继续追问
            </button>
          )}
          {onOpenBoard && (
            <button
              type="button"
              onClick={() => openWith()}
              data-testid="swarm-open-board-btn"
              className="oc-swarm-studio-cta oc-spring-press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-border-strong bg-surface px-3 text-caption font-medium text-fg transition-colors hover:bg-hover dark:bg-elevated outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ExternalLink size={12} strokeWidth={1.85} className="opacity-70" aria-hidden />
              <span>沉浸看板</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setUserCollapsed(!collapsed)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? "展开协作详情" : "收起协作详情"}
            data-testid="swarm-collapse-toggle"
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-faint transition-colors hover:bg-hover hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronUp
              size={15}
              className={cn("transition-transform duration-200", collapsed && "rotate-180")}
              aria-hidden
            />
          </button>
        </div>
      </div>

      {/* Expanded Soft Studio body */}
      {!collapsed && (
        <div>
          <div className="space-y-3 px-4 pb-3.5">
            {snapshot.members.length > 0 ? (
              <div className="space-y-2.5">
                {primaryMembers.length > 0 && (
                  <div className={cn("grid gap-2.5", gridColsClass)} data-testid="swarm-member-grid">
                    {primaryMembers.map(renderMemberCard)}
                  </div>
                )}

                {overflowWorkingCount > 0 && (
                  <button
                    type="button"
                    data-testid="swarm-active-overflow-toggle"
                    onClick={() => setShowAllActive(true)}
                    className="w-full rounded-xl border border-dashed border-border-strong bg-bg/60 px-3 py-1.5 text-center text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
                  >
                    还有 {overflowWorkingCount} 位成员并行推进中 · 展开全部
                  </button>
                )}

                <StudioArchivedOrStandbyBar
                  standbyMembers={demotedStandby}
                  killedMembers={killedMembers}
                  posts={snapshot.posts}
                  showKilled={showKilled}
                  onToggleKilled={() => setShowKilled((v) => !v)}
                  clickable={Boolean(onOpenBoard)}
                  onFocusMember={(name) => openWith({ focusMember: name })}
                  renderKilledCard={renderMemberCard}
                />
              </div>
            ) : (
              <div className="flex items-center gap-2 rounded-xl border border-dashed border-border bg-bg/60 px-3.5 py-2.5 text-meta text-muted">
                <Spinner size={12} />
                <span>协调者正在拆分任务并安排协作成员…</span>
              </div>
            )}

            <StudioActivityFeed
              snapshot={snapshot}
              recentPosts={recentPosts}
              clickable={Boolean(onOpenBoard)}
              openWith={openWith}
            />
          </div>

          <StudioQuietFooter
            snapshot={snapshot}
            active={active}
            totalMembers={snapshot.members.length}
            isolatedWorktrees={counts.isolatedWorktrees}
            dirtyWorktrees={dirtyWorktrees}
            failedCount={counts.failed}
            telemetrySummary={telemetrySummary}
          />
        </div>
      )}
    </div>
  );
});
