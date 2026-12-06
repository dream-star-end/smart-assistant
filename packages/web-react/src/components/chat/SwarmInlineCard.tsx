/**
 * SwarmInlineCard — In-timeline architectural overview card for Antigravity native swarms (OCV5-809).
 *
 * Crafted in Aurora design language: crisp hairline surface, luminous gradient crest when active,
 * interactive bento member telemetry grid (click any worker to inspect its board threads),
 * live 1s member ticker when working, folded `brief` dispatch rows, `@from → @to` P2P badges,
 * honest `interrupted` state, and smooth auto-collapse upon `completed` so the final answer
 * immediately owns the viewport.
 */
import type {
  RoundtableHandoffPayload,
  SwarmBoardPost,
  SwarmMemberSnapshot,
  SwarmPhase,
  SwarmSnapshot,
} from "@openclaude/protocol/browser";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
  Clock3,
  FileText,
  GitBranch,
  Hash,
  MessageSquare,
  Users,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/utils";
import { Badge, Button, Spinner } from "../ui";
import { AtelierIcon } from "../ui/AtelierIcons";
import { ModelFamilyIcon } from "../ui/ModelFamilyIcons";
import { SolarIcon } from "../ui/SolarIcons";
import "./liveActivity.css";
import { RoundtableInlineCard } from "./RoundtableInlineCard";
import { isRoundtableSnapshot } from "./roundtableUtils";
import { SwarmElapsedTicker } from "./SwarmElapsedTicker";
import {
  classifySwarmPost,
  detectSwarmBriefPost,
  detectSwarmP2PHandoff,
  formatPostClock,
  formatTelemetryTokens,
  getPreservedDirtyWorktrees,
  humanizeSwarmModel,
  humanizeSwarmPostDisplay,
  isSwarmActive,
  memberInitial,
  summarizeSwarmCounts,
  summarizeSwarmTelemetry,
  swarmMemberStyle,
  swarmMemberVisualState,
  swarmPhaseMeta,
  swarmRoleLabel,
  swarmWorkspaceBadge,
  tokenizeSwarmInlineText,
  type SwarmOpenRequest,
} from "./swarmUtils";

function InlineRichLine({
  text,
  onClickMember,
  onClickChannel,
}: {
  text: string;
  onClickMember?: (name: string) => void;
  onClickChannel?: (channel: string) => void;
}) {
  const firstLine = text.replace(/\s+/g, " ").trim().slice(0, 180);
  const tokens = tokenizeSwarmInlineText(firstLine);
  return (
    <span>
      {tokens.map((tok, idx) => {
        if (tok.kind === "mention") {
          if (tok.target === "all") {
            return (
              <span
                key={idx}
                className="mx-0.5 inline-flex items-center rounded bg-warning-soft px-1 py-0 text-caption font-medium text-warning"
              >
                {tok.value}
              </span>
            );
          }
          return (
            <button
              key={idx}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onClickMember?.(tok.target);
              }}
              className="mx-0.5 inline-flex items-center rounded bg-accent-soft px-1 py-0 text-caption font-medium text-accent transition-colors hover:bg-accent/20"
            >
              {tok.value}
            </button>
          );
        }
        if (tok.kind === "channel_mention") {
          return (
            <button
              key={idx}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onClickChannel?.(tok.channel);
              }}
              className="mx-0.5 inline-flex items-center rounded bg-info-soft px-1 py-0 text-caption font-medium text-info transition-colors hover:bg-info/20"
            >
              {tok.value}
            </button>
          );
        }
        if (tok.kind === "seq") {
          return (
            <span
              key={idx}
              className="mx-0.5 inline-flex items-center rounded bg-hover px-1 py-0 font-mono text-caption text-muted"
            >
              {tok.value}
            </span>
          );
        }
        return <span key={idx}>{tok.value}</span>;
      })}
      {text.trim().length > 180 ? "…" : ""}
    </span>
  );
}

function swarmHeaderIconTone(active: boolean, phase: SwarmPhase): string {
  if (active) return "oc-icon-badge-accent";
  if (phase === "completed") return "oc-icon-badge-success";
  return phase === "error" ? "oc-icon-badge-danger" : "oc-icon-badge-warning";
}

function formatSwarmHeaderMemberCount(
  counts: ReturnType<typeof summarizeSwarmCounts>,
  active: boolean,
  totalPosts: number,
): string {
  if (counts.working > 0) return `${counts.working} 运行中 / ${counts.live} 活跃`;
  if (!active && counts.total <= 1 && totalPosts === 0) return "单兵直答";
  return counts.live > 0 ? `${counts.live} 名成员` : `${counts.total} 名成员`;
}

function InlineMemberCardFooter({
  member,
  phase,
  killed,
  working,
  hasLiveTicker,
  startedAt,
  activityText,
}: {
  member: SwarmMemberSnapshot;
  phase: SwarmPhase;
  killed: boolean;
  working: boolean;
  hasLiveTicker: boolean;
  startedAt?: number;
  activityText: string;
}) {
  const textTone =
    !killed && member.failed
      ? "text-danger"
      : phase === "interrupted" && !killed
        ? "text-warning"
        : working
          ? "font-medium text-accent"
          : "text-muted";
  return (
    <div className="flex items-center gap-2 text-caption">
      <span
        className={cn("min-w-0 flex-1 truncate", textTone)}
        title={!killed && member.lastError ? member.lastError : activityText}
      >
        {activityText}
      </span>
      {hasLiveTicker && (
        <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-micro text-accent tabular-nums">
          <Clock3 size={9} aria-hidden />
          <SwarmElapsedTicker
            baseElapsedMs={member.elapsedMs}
            startedAt={member.elapsedMs == null ? (member.lastActiveAt ?? startedAt) : undefined}
            active={working}
            format="telemetry"
            approx={Boolean(member.telemetryPartial)}
            data-testid={`swarm-member-live-elapsed-${member.name}`}
          />
        </span>
      )}
    </div>
  );
}

function InlineMemberModelMeta({
  member,
  modelText,
  killed,
}: {
  member: SwarmMemberSnapshot;
  modelText: string;
  killed: boolean;
}) {
  if (!modelText && !(member.stepCount > 0 && !killed)) return null;
  return (
    <div className="flex items-center gap-1 truncate text-micro text-faint">
      {modelText && (
        <span className="inline-flex min-w-0 items-center gap-1 truncate">
          <ModelFamilyIcon model={member.model ?? modelText} size={13} className="shrink-0 text-muted" />
          <span className="truncate">{modelText}</span>
        </span>
      )}
      {member.stepCount > 0 && !killed && (
        <span className="hidden shrink-0 font-mono text-faint/70 tabular-nums sm:inline">
          {modelText ? "· " : ""}
          {member.stepCount} 步
        </span>
      )}
    </div>
  );
}

function SwarmInlinePulsePostRow({
  post,
  members,
  clickable,
  openWith,
}: {
  post: SwarmBoardPost;
  members: readonly SwarmMemberSnapshot[];
  clickable: boolean;
  openWith: (extra?: { focusMember?: string | null; focusChannel?: string | null; focusSeq?: number | null }) => void;
}) {
  const style = swarmMemberStyle(post.agent);
  const clock = formatPostClock(post.time);
  const semantic = classifySwarmPost(post);
  const briefMeta = detectSwarmBriefPost(post, members);
  const p2p = detectSwarmP2PHandoff(post, members);
  const display = humanizeSwarmPostDisplay(post);
  return (
    <div
      onClick={() => openWith({ focusChannel: post.channel, focusSeq: post.seq })}
      className={cn("flex items-start gap-2 px-3 py-2 text-meta transition-colors", clickable && "cursor-pointer hover:bg-hover/60")}
    >
      <span className="mt-0.5 shrink-0 font-mono text-micro text-faint tabular-nums">#{post.seq}</span>
      <span className={cn("shrink-0 rounded-md border px-1.5 py-0 text-caption font-medium", display.isSystemSender ? "border-border bg-hover text-muted" : style.badge)}>
        {display.isSystemSender ? display.senderLabel : post.agent}
      </span>
      {briefMeta.isBrief && (
        <span data-testid={`swarm-inline-brief-badge-${post.seq}`} className="inline-flex shrink-0 items-center gap-0.5 rounded bg-accent-soft px-1.5 py-0 text-micro font-medium text-accent">
          <FileText size={9} aria-hidden />
          <span>任务书</span>
          {briefMeta.targetMember && (
            <>
              <ArrowRight size={8} aria-hidden />
              <span className="font-mono">@{briefMeta.targetMember}</span>
            </>
          )}
        </span>
      )}
      {p2p?.crossWorker && (
        <span data-testid={`swarm-inline-p2p-${post.seq}`} className="inline-flex shrink-0 items-center gap-0.5 rounded bg-info-soft px-1.5 py-0 font-mono text-micro font-medium text-info">
          @{p2p.from} → @{p2p.to}
        </span>
      )}
      {semantic && <Badge tone={semantic.tone} size="sm" className="shrink-0 py-0 text-micro">{semantic.label}</Badge>}
      {post.channel && post.channel !== "main" && <span className="shrink-0 rounded bg-hover px-1 py-0 text-micro text-muted">#{post.channel}</span>}
      <span className="min-w-0 flex-1 truncate text-fg/90 leading-snug">
        {briefMeta.isBrief ? (
          <span className="text-caption text-muted">{briefMeta.preview || "派单任务书（点击查看详情）"}</span>
        ) : (
          <InlineRichLine
            text={display.displayText}
            onClickMember={(name) => openWith({ focusMember: name })}
            onClickChannel={(ch) => openWith({ focusChannel: ch })}
          />
        )}
      </span>
      {clock && <span className="hidden shrink-0 font-mono text-micro text-faint tabular-nums sm:inline">{clock}</span>}
    </div>
  );
}

function SwarmInlineBoardPulse({
  snapshot,
  recentPosts,
  clickable,
  openWith,
}: {
  snapshot: SwarmSnapshot;
  recentPosts: readonly SwarmBoardPost[];
  clickable: boolean;
  openWith: (extra?: { focusMember?: string | null; focusChannel?: string | null; focusSeq?: number | null }) => void;
}) {
  if (recentPosts.length === 0) return null;
  return (
    <div className="overflow-hidden rounded-xl border border-border/60 bg-bg/50">
      <div className="flex items-center justify-between border-b border-border/60 px-3 py-1.5">
        <span className="flex items-center gap-1.5 text-caption font-medium text-muted">
          <MessageSquare size={12} strokeWidth={1.65} className="text-faint" aria-hidden />
          实时协作讨论板
        </span>
        {clickable && snapshot.totalPosts > recentPosts.length && (
          <button
            type="button"
            onClick={() => openWith()}
            className="text-caption font-medium text-accent transition-opacity hover:opacity-80"
          >
            查看全部 {snapshot.totalPosts} 条 →
          </button>
        )}
      </div>
      <div className="divide-y divide-border/50">
        {recentPosts.map((post) => (
          <SwarmInlinePulsePostRow
            key={post.seq}
            post={post}
            members={snapshot.members}
            clickable={clickable}
            openWith={openWith}
          />
        ))}
      </div>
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
  const openWith = (extra?: { focusMember?: string | null; focusChannel?: string | null; focusSeq?: number | null }) =>
    onOpenBoard?.({ snapshot, cardId, blockId, ...extra });
  const isRoundtable = isRoundtableSnapshot(snapshot);
  const active = isSwarmActive(snapshot.phase);
  const phase = swarmPhaseMeta(snapshot.phase);
  const counts = summarizeSwarmCounts(snapshot.members);
  const visibleChannels = snapshot.channels.filter((c) => !c.archived);
  const recentPosts = snapshot.posts.slice(-3);
  const liveMembers = snapshot.members.filter((m) => m.status !== "killed");
  const killedMembers = snapshot.members.filter((m) => m.status === "killed");
  const dirtyWorktrees = useMemo(() => getPreservedDirtyWorktrees(snapshot), [snapshot]);

  const [everActive, setEverActive] = useState(active);
  const [userCollapsed, setUserCollapsed] = useState<boolean | null>(null);
  const [showKilled, setShowKilled] = useState(false);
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
  const totalTokensLabel = telemetrySummary.hasTokens
    ? `${telemetrySummary.partial ? "~" : ""}${formatTelemetryTokens(
        telemetrySummary.inputTokens,
        telemetrySummary.outputTokens,
      )}`
    : "";
  const iconBadgeTone = swarmHeaderIconTone(active, snapshot.phase);

  const renderMemberCard = (member: SwarmMemberSnapshot) => {
    const style = swarmMemberStyle(member.name, member.role);
    const working = member.status === "working" && active;
    const killed = member.status === "killed";
    const visual = swarmMemberVisualState(member, snapshot.phase);
    const modelText = humanizeSwarmModel(member.model);
    const wsBadge = swarmWorkspaceBadge(member.workspace);
    const hasLiveTicker =
      working &&
      ((typeof member.elapsedMs === "number" && Number.isFinite(member.elapsedMs) && member.elapsedMs >= 0) ||
        Boolean(member.lastActiveAt || snapshot.startedAt));

    return (
      <button
        key={member.name}
        type="button"
        onClick={() => openWith({ focusMember: member.name })}
        disabled={!onOpenBoard}
        className={cn(
          "oc-stagger-in oc-spring-press flex flex-col gap-1.5 rounded-xl border bg-bg/70 p-2.5 text-left transition-[background-color,border-color,color,opacity] duration-150 hover:bg-hover",
          "outline-none focus-visible:ring-2 focus-visible:ring-ring",
          working
            ? "border-accent/40 hover:border-accent/55"
            : killed
              ? "border-border/50 opacity-70 hover:opacity-95"
              : "border-border/60 hover:border-border-strong",
        )}
      >
        <div className="flex items-center gap-2">
          <span className={cn("relative flex size-6 shrink-0 items-center justify-center rounded-md text-caption font-semibold", style.avatar)}>
            {memberInitial(member.name)}
            <span
              aria-label={visual.statusLabel}
              title={visual.statusLabel}
              data-testid={`swarm-member-dot-${member.name}`}
              className={cn("absolute -bottom-0.5 -right-0.5 size-2 rounded-full ring-2 ring-surface", visual.dotClass)}
            />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-meta font-semibold text-fg">@{member.name}</span>
              <span className="shrink-0 text-micro text-faint">{swarmRoleLabel(member.role)}</span>
              {wsBadge && (
                <span
                  title={active ? wsBadge.title : "独立工作区"}
                  className="inline-flex shrink-0 items-center gap-0.5 text-micro text-muted"
                >
                  <GitBranch size={9} aria-hidden />
                  {wsBadge.label}
                </span>
              )}
            </div>
            <InlineMemberModelMeta member={member} modelText={modelText} killed={killed} />
          </div>
          {member.unreadCount > 0 && active && (
            <span
              title={`${member.unreadCount} 条未读讨论`}
              className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 font-mono text-micro font-medium text-accent tabular-nums"
            >
              +{member.unreadCount}
            </span>
          )}
        </div>
        <InlineMemberCardFooter
          member={member}
          phase={snapshot.phase}
          killed={killed}
          working={working}
          hasLiveTicker={hasLiveTicker}
          startedAt={snapshot.startedAt}
          activityText={visual.activityText}
        />
      </button>
    );
  };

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
        "group relative overflow-hidden rounded-2xl border border-border bg-surface shadow-soft transition-[background-color,border-color,color,opacity] duration-200",
        active
          ? "oc-border-breathe"
          : "animate-in hover:border-border-strong",
      )}
    >
      {/* Header bar: Row 1 gives the title full readable width; Row 2 separates stats+fold from primary CTA */}
      <div className="flex flex-col gap-2 px-3.5 py-2.5">
        <button
          type="button"
          onClick={() => setUserCollapsed(!collapsed)}
          aria-expanded={!collapsed}
          data-testid="swarm-collapse-toggle"
          className="flex min-w-0 items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded-lg"
        >
          <span
            data-testid="swarm-header-icon"
            className={cn(
              "oc-icon-badge relative size-7 shrink-0 rounded-lg",
              iconBadgeTone,
            )}
          >
            <SolarIcon name="swarm" size={15} tone="inherit" />
          </span>
          <span className="min-w-0 flex-1 truncate text-section font-semibold tracking-[-0.01em] text-fg">
            {snapshot.title || "蜂群协作"}
          </span>
          <Badge tone={phase.tone} className="shrink-0">
            {phase.label}
          </Badge>
        </button>

        <div className="flex items-center justify-between gap-2 sm:pl-9">
          <button
            type="button"
            onClick={() => setUserCollapsed(!collapsed)}
            aria-expanded={!collapsed}
            className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-left text-caption text-faint outline-none transition-colors hover:text-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded"
          >
            <span className="inline-flex items-center gap-1 tabular-nums">
              <Users size={11} />
              {formatSwarmHeaderMemberCount(counts, active, snapshot.totalPosts)}
            </span>
            {visibleChannels.length > 1 && (
              <span className="inline-flex items-center gap-0.5 tabular-nums">
                <Hash size={11} />
                {visibleChannels.length} 频道
              </span>
            )}
            <span className="inline-flex items-center gap-1 tabular-nums">
              <MessageSquare size={11} />
              {snapshot.totalPosts} 条讨论
            </span>
            {dirtyWorktrees.length > 0 ? (
              <span
                data-testid="swarm-dirty-worktree-notice"
                className="inline-flex items-center gap-0.5 rounded bg-warning-soft px-1.5 py-0 font-medium text-warning tabular-nums"
                title={`存在未合入改动的隔离工作树：${dirtyWorktrees.join(", ")}`}
              >
                <AlertTriangle size={10} />
                {dirtyWorktrees.length} 未合入 worktree
              </span>
            ) : counts.isolatedWorktrees > 0 ? (
              <span
                className={cn(
                  "inline-flex items-center gap-0.5 tabular-nums",
                  active ? "text-info" : "text-faint",
                )}
                title={active ? "成员使用独立 git worktree 隔离修改" : "独立 git worktree 已干净收口"}
              >
                <GitBranch size={11} />
                {counts.isolatedWorktrees} 独立 worktree
              </span>
            ) : null}
            <SwarmElapsedTicker
              startedAt={snapshot.startedAt}
              endedAt={snapshot.updatedAt}
              active={active}
              prefix={active ? undefined : "总耗时 "}
              data-testid="swarm-inline-elapsed"
              className="font-mono tabular-nums text-muted"
            />
            {totalTokensLabel && (
              <span
                data-testid="swarm-inline-total-tokens"
                title={
                  telemetrySummary.cacheHitRatePct != null
                    ? `整群总 Token · 缓存命中率 ${telemetrySummary.cacheHitRatePct}%`
                    : "整群输入 / 输出 Token 汇总"
                }
                className="inline-flex items-center gap-0.5 font-mono tabular-nums text-muted"
              >
                <Activity size={11} aria-hidden className="text-faint" />
                <span>{totalTokensLabel}</span>
                {telemetrySummary.cacheHitRatePct != null && (
                  <span className="text-micro text-faint">· 缓存 {telemetrySummary.cacheHitRatePct}%</span>
                )}
              </span>
            )}
            {counts.failed > 0 && (
              <span className="inline-flex items-center gap-0.5 text-danger">
                <AlertTriangle size={11} />
                {counts.failed} 异常
              </span>
            )}
            <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-muted">
              <span>{collapsed ? "展开" : "收起"}</span>
              <ChevronRight
                size={12}
                className={cn(
                  "shrink-0 transition-transform duration-200",
                  collapsed ? "rotate-90" : "-rotate-90",
                )}
              />
            </span>
          </button>

          <div className="flex shrink-0 items-center gap-1.5">
            {!active && swarmMode && onExitSwarmMode && (
              <button
                type="button"
                data-testid="swarm-inline-switch-solo-btn"
                onClick={onExitSwarmMode}
                title="关闭蜂群编排，后续追问按单兵直接作答"
                className="oc-spring-press hidden rounded-lg border border-border/80 bg-surface px-2 py-1 text-caption font-medium text-muted transition-colors hover:border-border-strong hover:text-fg sm:inline-flex"
              >
                切回单兵继续追问
              </button>
            )}
            {onOpenBoard && (
              <Button
                type="button"
                variant={active ? "accent" : "ghost"}
                size="sm"
                onClick={() => openWith()}
                className={cn(
                  "oc-btn-tactile oc-spring-press shrink-0 gap-1 rounded-lg px-2.5 text-caption font-semibold",
                  active
                    ? "oc-btn-accent-craft text-accent-fg"
                    : "border border-accent/25 bg-accent-soft text-accent hover:bg-accent/15",
                )}
                data-testid="swarm-open-board-btn"
              >
                <AtelierIcon name="sparkles" size={13} />
                <span>沉浸看板</span>
                <ArrowUpRight size={12} strokeWidth={1.65} />
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Expanded body: Single-layer Member Grid + Folded Killed Members + Live Board Pulse */}
      {!collapsed && (
        <div className="space-y-3 border-t border-border/70 px-3.5 py-3">
          {/* Member Matrix */}
          {snapshot.members.length > 0 ? (
            <div className="space-y-2">
              {liveMembers.length > 0 && (
                <div
                  className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
                  data-testid="swarm-member-grid"
                >
                  {liveMembers.map(renderMemberCard)}
                </div>
              )}

              {killedMembers.length > 0 && (
                <div className="space-y-2" data-testid="swarm-killed-section">
                  <button
                    type="button"
                    data-testid="swarm-killed-toggle"
                    aria-expanded={showKilled}
                    onClick={() => setShowKilled((v) => !v)}
                    className="oc-spring-press flex w-full items-center gap-2 rounded-xl border border-border/60 bg-bg/60 px-2.5 py-1.5 text-left text-caption text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden>
                      {killedMembers.slice(0, 4).map((m) => {
                        const st = swarmMemberStyle(m.name, m.role);
                        return (
                          <span
                            key={m.name}
                            className={cn(
                              "flex size-5 items-center justify-center rounded-full text-micro font-semibold ring-2 ring-surface opacity-75",
                              st.avatar,
                            )}
                          >
                            {memberInitial(m.name)}
                          </span>
                        );
                      })}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium">
                      已回收 {killedMembers.length} 名成员
                    </span>
                    <span className="shrink-0 text-micro text-faint">
                      {showKilled ? "收起" : "展开"}
                    </span>
                    <ChevronRight
                      size={13}
                      className={cn(
                        "shrink-0 text-faint transition-transform duration-150",
                        showKilled && "rotate-90",
                      )}
                    />
                  </button>
                  {showKilled && (
                    <div
                      className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
                      data-testid="swarm-killed-grid"
                    >
                      {killedMembers.map(renderMemberCard)}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-xl border border-dashed border-border bg-surface px-3 py-2.5 text-meta text-muted">
              <Spinner size={12} />
              <span>协调者正在拆分任务并招募蜂群成员…</span>
            </div>
          )}

          {/* Live Board Pulse Strip */}
          <SwarmInlineBoardPulse
            snapshot={snapshot}
            recentPosts={recentPosts}
            clickable={Boolean(onOpenBoard)}
            openWith={openWith}
          />
        </div>
      )}
    </div>
  );
});
