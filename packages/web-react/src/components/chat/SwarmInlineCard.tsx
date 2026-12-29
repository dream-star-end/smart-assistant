/** Inline swarm progress and discussion, separate from the immersive board. */
import { isArchivedSwarmMember } from "../../lib/chat/swarmMemberState";
import type {
  RoundtableHandoffPayload,
  SwarmMemberSnapshot,
  SwarmPhase,
  SwarmSnapshot,
} from "@openclaude/protocol/browser";
import { AlertTriangle, Check, ChevronRight, Circle, Clock3 } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/utils";
import { useDeveloperMode } from "../../lib/developerMode";
import { Spinner } from "../ui";
import { StatusPill } from "../ui/StatusPill";
import { InlineBoardHeader } from "../ui/InlineBoardParts";
import "../ui/liveActivity.css";
import { RoundtableInlineCard } from "./RoundtableInlineCard";
import { isRoundtableSnapshot } from "./roundtableUtils";
import { SwarmElapsedTicker } from "./SwarmElapsedTicker";
import { StudioActivityFeed, StudioQuietFooter } from "./SwarmInlineStudioFeed";
import { liveCrew, resolveStudioRoleMeta } from "../ui/clarvyCrewIdentity";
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

function swarmTopTintTone(active: boolean, phase: SwarmPhase): "accent" | "success" | "warning" | "danger" {
  if (active) return "accent";
  if (phase === "completed") return "success";
  return phase === "error" ? "danger" : "warning";
}

function SwarmActiveStatusSummary({
  snapshot,
  collapsed,
  counts,
  phaseLabel,
}: {
  snapshot: SwarmSnapshot;
  collapsed: boolean;
  counts: ReturnType<typeof summarizeSwarmCounts>;
  phaseLabel: string;
}) {
  // A failed live seat can still carry a stale "working" or "waiting" status.
  const crew = liveCrew(snapshot.members);
  const working = crew.working.length;
  const waiting = crew.waiting.length;
  return (
    <span className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-faint tabular-nums", collapsed && "mt-1")}>
      <span className="inline-flex items-center gap-2 pl-0.5 text-muted">
        <StatusPill tone="running" decorative className="ring-2 ring-accent/10" />
        {working > 0 ? `${working} 人执行中` : phaseLabel}
      </span>
      {(collapsed || !working) && waiting > 0 && (
        <span className="inline-flex items-center gap-1.5">
          <Circle size={10} aria-hidden />{waiting} 人待命
        </span>
      )}
      {collapsed && counts.killed > 0 && (
        <span className="inline-flex items-center gap-1">
          <Check size={14} className="text-success" aria-hidden />{counts.killed} 人完成
        </span>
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
            active
            data-testid="swarm-inline-elapsed"
            className="font-mono text-micro text-muted tabular-nums"
          />
        </>
      )}
    </span>
  );
}

function SwarmStatusSummary({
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
  const [devMode] = useDeveloperMode();
  const phase = swarmPhaseMeta(snapshot.phase);
  const tintTone = swarmTopTintTone(active, snapshot.phase);

  if (active) {
    return (
      <SwarmActiveStatusSummary
        snapshot={snapshot}
        collapsed={collapsed}
        counts={counts}
        phaseLabel={phase.label}
      />
    );
  }

  return (
    <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-faint">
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
          title={
            devMode
              ? `存在未合入改动的隔离工作树：${dirtyWorktrees.join(", ")}`
              : `存在待合并的独立修改：${dirtyWorktrees.join(", ")}`
          }
        >
          <AlertTriangle size={10} aria-hidden />
          {devMode ? `${dirtyWorktrees.length} 未合入 worktree` : `${dirtyWorktrees.length} 项改动待合并`}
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
    </span>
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
  const liveMembers = useMemo(() => snapshot.members.filter((m) => !isArchivedSwarmMember(m)), [snapshot.members]);
  const killedMembers = useMemo(() => snapshot.members.filter((m) => isArchivedSwarmMember(m)), [snapshot.members]);
  const dirtyWorktrees = useMemo(() => getPreservedDirtyWorktrees(snapshot), [snapshot]);

  const [everActive, setEverActive] = useState(active);
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const [showActivity, setShowActivity] = useState(false);
  const [showMetrics, setShowMetrics] = useState(false);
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
  const topTintTone = swarmTopTintTone(active, snapshot.phase);

  // Only fold idle members during live work; never hide failures in the standby group.
  const { primaryMembers, demotedStandby, overflowWorkingCount } = useMemo(() => {
    const working = liveMembers.filter((m) => m.status === "working" && !m.failed);
    if (!active || !working.length) {
      return { primaryMembers: liveMembers, demotedStandby: [], overflowWorkingCount: 0 };
    }
    const maxVisible = showAllActive ? working.length : 3;
    return {
      primaryMembers: [...liveMembers.filter((m) => m.failed || m.status === "stopped" || m.delegateState === "queued"), ...working.slice(0, maxVisible)],
      demotedStandby: liveMembers.filter((m) => m.status === "waiting" && !m.failed && m.delegateState !== "queued"),
      overflowWorkingCount: Math.max(0, working.length - maxVisible),
    };
  }, [liveMembers, active, showAllActive]);

  const seatTitle = (m: SwarmMemberSnapshot) => m.displayName?.trim() || resolveStudioRoleMeta(m).title;
  const titleCounts = new Map<string, number>();
  for (const member of primaryMembers) {
    const title = seatTitle(member);
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  }
  const renderMemberCard = (member: SwarmMemberSnapshot) => (
    <StudioMemberSeatCard
      key={member.name}
      member={member}
      showMetrics={showMetrics}
      showName={(titleCounts.get(seatTitle(member)) ?? 0) > 1}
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

  const summary = (
    <SwarmStatusSummary
      snapshot={snapshot}
      active={active}
      collapsed={collapsed}
      counts={counts}
      dirtyWorktrees={dirtyWorktrees}
    />
  );
  return (
    <div
      data-testid="swarm-inline-card"
      data-swarm-id={snapshot.swarmId}
      data-active={active ? "true" : undefined}
      data-swarm-inline-active={active ? "true" : undefined}
      className="@container oc-swarm-studio-card oc-inline-board oc-surface-card min-w-0 rounded-2xl px-3 py-1 sm:px-5"
    >
      <InlineBoardHeader
        mode="swarm"
        title={snapshot.title || "蜂群协作"}
        tone={topTintTone}
        collapsed={collapsed}
        onToggle={() => setUserCollapsed(!collapsed)}
        onOpen={onOpenBoard ? () => openWith() : undefined}
        tools={!collapsed && (
          <button
            type="button"
            title="耗时与用量详情"
            aria-expanded={showMetrics}
            data-testid="swarm-inline-telemetry-toggle"
            className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg text-meta text-faint tabular-nums hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setShowMetrics((v) => !v)}
          >
            <Clock3 size={14} aria-hidden className="hidden @[352px]:block" />
            <span className="sr-only">耗时与用量详情</span>
            <SwarmElapsedTicker
              active={active}
              startedAt={snapshot.startedAt}
              endedAt={snapshot.updatedAt}
              data-testid="swarm-inline-elapsed"
            />
          </button>
        )}
        extra={!active && swarmMode && onExitSwarmMode && (
          <button
            type="button"
            data-testid="swarm-inline-switch-solo-btn"
            onClick={onExitSwarmMode}
            title="关闭蜂群编排，后续追问按单兵直接作答"
            className="inline-flex min-h-10 items-center rounded-lg px-2 py-1 text-caption font-medium text-muted hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 sm:min-h-0 sm:px-0"
          >
            切回单兵继续追问
          </button>
        )}
      >
        {(collapsed || !active) && summary}
      </InlineBoardHeader>
      {!collapsed && (
        <div>
          <StudioQuietFooter
            expanded={showMetrics}
            active={active}
            totalMembers={snapshot.members.length}
            isolatedWorktrees={counts.isolatedWorktrees}
            dirtyWorktrees={dirtyWorktrees}
            failedCount={counts.failed}
            telemetrySummary={telemetrySummary}
          />
          <div>
            {snapshot.members.length > 0 ? (
              <div>
                {primaryMembers.length > 0 && (
                  <div className="mb-2 grid grid-cols-1" data-testid="swarm-member-grid">
                    {primaryMembers.map(renderMemberCard)}
                  </div>
                )}

                {overflowWorkingCount > 0 && (
                  <button
                    type="button"
                    data-testid="swarm-active-overflow-toggle"
                    onClick={() => setShowAllActive(true)}
                    className="w-full min-h-11 border-t border-border text-center text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
                  >
                    还有 {overflowWorkingCount} 位成员并行推进中 · 展开全部
                  </button>
                )}
              </div>
            ) : active ? (
              <div className="flex items-center gap-2 border-t border-border py-2.5 text-meta text-muted">
                <Spinner size={12} />
                <span>协调者正在拆分任务并安排协作成员…</span>
              </div>
            ) : null}
            <StudioArchivedOrStandbyBar
              summary={active && summary}
              standbyMembers={demotedStandby}
              killedMembers={killedMembers}
              renderMember={renderMemberCard}
              actions={recentPosts.length > 0 && (
                <button
                  type="button"
                  className="ml-auto inline-flex min-h-11 items-center gap-1 rounded-lg hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
                  aria-expanded={showActivity}
                  onClick={() => setShowActivity((v) => !v)}
                >
                  最新动态
                  <ChevronRight size={14} aria-hidden className={showActivity ? "-rotate-90" : "rotate-90"} />
                </button>
              )}
            />
            {showActivity && (
              <StudioActivityFeed
                snapshot={snapshot}
                recentPosts={recentPosts}
                clickable={Boolean(onOpenBoard)}
                openWith={openWith}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
});
