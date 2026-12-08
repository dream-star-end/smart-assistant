/**
 * RoundtableInlineCard — 时间线内嵌圆桌讨论摘要卡（从 SwarmInlineCard 拆出，保持两文件精简内聚）。
 */
import type { RoundtableHandoffPayload, SwarmSnapshot } from "@openclaude/protocol/browser";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  Lock,
  MessageSquare,
  Users,
  Zap,
} from "lucide-react";
import { cn } from "../../lib/utils";
import { Badge, Button } from "../ui";
import { AtelierIcon } from "../ui/AtelierIcons";
import { ModelFamilyIcon } from "../ui/ModelFamilyIcons";
import { SolarIcon } from "../ui/SolarIcons";
import { RoundtableHandoffBar } from "./RoundtableHandoffBar";
import {
  formatRoundtableCostUsd,
  formatRoundtableEffortLabel,
  roundtableMemberDisplayName,
  roundtablePostSpeakerName,
  roundtablePostTagMeta,
  roundtableStageMeta,
} from "./roundtableUtils";
import {
  humanizeSwarmModel,
  isSwarmActive,
  memberInitial,
  swarmMemberStyle,
  swarmMemberVisualState,
} from "./swarmUtils";

export type RoundtableInlineCardProps = {
  snapshot: SwarmSnapshot;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  clickable: boolean;
  onOpen: (extra?: { focusMember?: string | null; focusChannel?: string | null; focusSeq?: number | null }) => void;
  onRoundtableHandoff?: (handoff: RoundtableHandoffPayload, targetMode: "swarm" | "solo") => void;
  onSaveRoundtableTicket?: (snapshot: SwarmSnapshot) => Promise<void> | void;
};

export function RoundtableInlineCard({
  snapshot,
  collapsed,
  onToggleCollapsed,
  clickable,
  onOpen,
  onRoundtableHandoff,
  onSaveRoundtableTicket,
}: RoundtableInlineCardProps) {
  const active = isSwarmActive(snapshot.phase);
  const rtMeta = snapshot.roundtable;
  const rtStage = roundtableStageMeta(rtMeta?.stage);
  const isPlanning = rtMeta?.stage === "planning";
  const plannerModelLabel = humanizeSwarmModel(rtMeta?.plannerModel);
  const planningRationale = rtMeta?.planningRationale?.trim() || "";
  const liveMembers = snapshot.members.filter((m) => m.status !== "killed");
  const isSeatFailed = (m: (typeof liveMembers)[number]) =>
    m.status !== "killed" && Boolean(m.failed || m.lastError?.trim());
  const isSeatTimedOut = (m: (typeof liveMembers)[number]) =>
    isSeatFailed(m) && (m.activity === "本轮超时" || /超时|timeout/i.test(m.lastError ?? ""));
  const failedCount = liveMembers.filter((m) => isSeatFailed(m)).length;
  const memberByName = new Map(snapshot.members.map((m) => [m.name.toLowerCase(), m]));
  const recentPosts = snapshot.posts.slice(-3);
  const wb = rtMeta?.whiteboard;
  const consensusCount = wb?.consensus?.length ?? 0;
  const conflictCount = wb?.conflicts?.length ?? 0;
  const maxRounds = rtMeta ? Math.max(1, rtMeta.roundsPerCycle * rtMeta.maxCycles) : 9;
  const costLabel = formatRoundtableCostUsd(rtMeta?.totalCostUsd);
  const blindRevealed = Boolean(rtMeta?.blindOpeningRevealed);

  return (
    <div
      data-testid="swarm-inline-card"
      data-board-mode="roundtable"
      data-swarm-id={snapshot.swarmId}
      data-active={active ? "true" : undefined}
      data-swarm-inline-active={active ? "true" : undefined}
      className={cn(
        "group relative overflow-hidden rounded-2xl border border-border bg-surface shadow-soft transition-[background-color,border-color,color,opacity] duration-200",
        active ? "oc-border-breathe" : "animate-in hover:border-border-strong",
      )}
    >
      <div className="flex flex-col gap-2 px-3.5 py-2.5">
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-expanded={!collapsed}
          data-testid="swarm-collapse-toggle"
          className="flex min-w-0 items-center gap-2.5 text-left outline-none focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            data-testid="swarm-header-icon"
            className={cn(
              "oc-icon-badge relative size-7 shrink-0 rounded-lg",
              rtStage.isConcluded
                ? "oc-icon-badge-success"
                : rtStage.isPaused
                  ? "oc-icon-badge-warning"
                  : "oc-icon-badge-accent",
            )}
          >
            <SolarIcon name="team" size={15} tone="inherit" />
          </span>
          <span className="shrink-0 rounded-full border border-border bg-bg px-1.5 py-0 text-micro font-medium text-muted">
            圆桌
          </span>
          <span className="min-w-0 flex-1 truncate text-section font-semibold tracking-[-0.01em] text-fg">
            {rtMeta?.resolutionTitle || wb?.topic || snapshot.title || "圆桌讨论"}
          </span>
          <Badge tone={rtStage.tone} className="shrink-0" data-testid="roundtable-inline-stage-badge">
            {rtStage.label}
          </Badge>
        </button>

        <div className="flex items-center justify-between gap-2 sm:pl-9">
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-expanded={!collapsed}
            className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-left text-caption text-faint outline-none transition-colors hover:text-muted focus-visible:rounded focus-visible:ring-2 focus-visible:ring-ring"
          >
            {rtMeta && (
              <span
                data-testid="roundtable-inline-cycle-round"
                className="font-mono tabular-nums text-muted"
              >
                {isPlanning || rtMeta.round === 0
                  ? "会前摸排"
                  : `周期 ${rtMeta.cycle} · 第 ${rtMeta.round}/${maxRounds} 轮`}
              </span>
            )}
            <span className="inline-flex items-center gap-1 tabular-nums">
              <Users size={11} />
              {liveMembers.length} 席位
            </span>
            {failedCount > 0 && (
              <span
                data-testid="roundtable-inline-failed-count"
                className="inline-flex items-center gap-0.5 font-medium text-danger tabular-nums"
              >
                <AlertTriangle size={11} aria-hidden />
                {failedCount} 席异常
              </span>
            )}
            {consensusCount > 0 && (
              <span
                data-testid="roundtable-inline-consensus-count"
                className="inline-flex items-center gap-0.5 text-success tabular-nums"
              >
                <CheckCircle2 size={11} />
                共识 {consensusCount}
              </span>
            )}
            {conflictCount > 0 && (
              <span
                data-testid="roundtable-inline-conflict-count"
                className="inline-flex items-center gap-0.5 text-warning tabular-nums"
              >
                <Zap size={11} />
                分歧 {conflictCount}
              </span>
            )}
            <span className="inline-flex items-center gap-1 tabular-nums">
              <MessageSquare size={11} />
              {snapshot.totalPosts} 条发言
            </span>
            {costLabel && <span className="font-mono tabular-nums text-muted">{costLabel}</span>}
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

          {clickable && (
            <Button
              type="button"
              variant={active ? "accent" : "ghost"}
              size="sm"
              onClick={() => onOpen()}
              className={cn(
                "oc-btn-tactile oc-spring-press shrink-0 gap-1 rounded-lg px-2.5 text-caption font-semibold",
                active
                  ? "oc-btn-accent-craft text-accent-fg"
                  : "border border-accent/25 bg-accent-soft text-accent hover:bg-accent/15",
              )}
              data-testid="swarm-open-board-btn"
            >
              <AtelierIcon name="sparkles" size={13} />
              <span>打开圆桌</span>
              <ArrowUpRight size={12} strokeWidth={1.65} />
            </Button>
          )}
        </div>
      </div>

      {rtStage.isConcluded && (onRoundtableHandoff || onSaveRoundtableTicket) && (
        <div className="px-3.5 pb-2.5">
          <RoundtableHandoffBar
            snapshot={snapshot}
            compact
            onHandoff={onRoundtableHandoff}
            onSaveTicket={onSaveRoundtableTicket}
          />
        </div>
      )}

      {!collapsed && (
        <div className="space-y-3 border-t border-border/70 px-3.5 py-3">
          {isPlanning && liveMembers.length === 0 && (
            <div
              data-testid="roundtable-inline-planning"
              className="flex items-center gap-2 rounded-xl border border-accent/25 bg-accent-soft/40 px-3 py-2 text-caption text-fg/90"
            >
              <span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-accent" />
              <span className="leading-relaxed">
                {plannerModelLabel
                  ? `主模型（${plannerModelLabel}）正在摸排议题背景，动态挑选专家席位、模型与思考强度…`
                  : "主模型正在摸排议题背景，动态挑选专家席位、模型与思考强度…"}
              </span>
            </div>
          )}

          {planningRationale && liveMembers.length > 0 && (
            <div
              data-testid="roundtable-inline-rationale"
              className="flex items-start gap-2 rounded-xl border border-border/70 bg-bg/65 px-3 py-2 text-caption text-muted"
            >
              <span className="shrink-0 font-medium text-fg/85">组局说明</span>
              <span className="min-w-0 flex-1 leading-relaxed">{planningRationale}</span>
            </div>
          )}

          {liveMembers.length > 0 && (
            <div
              className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
              data-testid="roundtable-inline-seat-grid"
            >
              {liveMembers.map((member) => {
                const style = swarmMemberStyle(member.name, member.role);
                const visual = swarmMemberVisualState(member, snapshot.phase);
                const displayName = roundtableMemberDisplayName(member);
                const modelText = humanizeSwarmModel(member.model);
                const effortLabel = formatRoundtableEffortLabel(member.effort);
                const stanceText = member.stance?.trim() || "";
                const selectionReason = member.selectionReason?.trim() || "";
                const seatSubtitle = stanceText || selectionReason;
                const seatSubtitleTitle = [
                  stanceText ? `视角：${stanceText}` : "",
                  selectionReason ? `选席理由：${selectionReason}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ");
                const isFailed = isSeatFailed(member);
                const isTimedOut = isSeatTimedOut(member);
                const isWorking = active && member.status === "working" && !isFailed;
                const isSilentConcluded =
                  !isFailed &&
                  !isWorking &&
                  rtMeta?.stage === "concluded" &&
                  (member.stepCount ?? 0) === 0;
                const errorText = member.lastError?.trim() || (isTimedOut ? "本轮思考或检索超时" : "本轮执行异常");
                return (
                  <button
                    key={member.name}
                    type="button"
                    data-testid={`roundtable-inline-seat-${member.name}`}
                    data-failed={isFailed ? "true" : undefined}
                    data-timeout={isTimedOut ? "true" : undefined}
                    onClick={() => onOpen({ focusMember: member.name })}
                    disabled={!clickable}
                    className={cn(
                      "oc-spring-press flex flex-col gap-1 rounded-xl border p-2.5 text-left transition-colors",
                      isFailed
                        ? "border-danger/45 bg-danger-soft/35 hover:border-danger/60 hover:bg-danger-soft/50"
                        : "border-border/70 bg-bg/70 hover:border-border-strong hover:bg-hover",
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={cn(
                          "relative flex size-6 shrink-0 items-center justify-center rounded-full text-caption font-semibold",
                          style.avatar,
                        )}
                      >
                        {memberInitial(displayName)}
                        <span
                          className={cn(
                            "absolute -bottom-0.5 -right-0.5 size-2 rounded-full ring-2 ring-surface",
                            isFailed ? "bg-danger" : visual.dotClass,
                          )}
                        />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <div className="min-w-0 truncate text-meta font-semibold text-fg">
                            {displayName}
                          </div>
                          {isFailed ? (
                            <span
                              data-testid={`roundtable-inline-seat-failed-${member.name}`}
                              className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-danger/30 bg-danger-soft px-1.5 py-0 text-micro font-medium text-danger"
                            >
                              <AlertTriangle size={9} aria-hidden />
                              {isTimedOut ? "超时" : "异常"}
                            </span>
                          ) : isWorking ? (
                            <span
                              data-testid={`roundtable-inline-seat-working-${member.name}`}
                              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-accent/25 bg-accent-soft/75 px-1.5 py-0 text-micro font-medium text-accent"
                            >
                              <span
                                aria-hidden
                                className="size-1.5 animate-pulse rounded-full bg-accent"
                              />
                              思考中
                            </span>
                          ) : isSilentConcluded ? (
                            <span
                              data-testid={`roundtable-inline-seat-absent-${member.name}`}
                              className="inline-flex shrink-0 items-center rounded-full border border-border/80 bg-surface px-1.5 py-0 text-micro font-medium text-muted"
                            >
                              未发言
                            </span>
                          ) : null}
                        </div>
                        {(modelText || effortLabel) && (
                          <div className="flex items-center gap-1.5 text-micro text-faint">
                            {modelText && (
                              <span className="flex min-w-0 items-center gap-1 truncate">
                                <ModelFamilyIcon
                                  model={member.model ?? modelText}
                                  size={11}
                                  className="shrink-0"
                                />
                                <span className="truncate">{modelText}</span>
                              </span>
                            )}
                            {effortLabel && (
                              <span
                                data-testid={`roundtable-inline-seat-effort-${member.name}`}
                                title={`思考强度：${effortLabel}`}
                                className="inline-flex shrink-0 items-center rounded border border-border/80 bg-surface px-1 py-0 text-micro font-medium text-muted"
                              >
                                {effortLabel}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                    {isFailed ? (
                      <p
                        data-testid={`roundtable-inline-seat-error-${member.name}`}
                        className="line-clamp-2 break-words text-micro leading-snug text-danger"
                        title={errorText}
                      >
                        {errorText}
                      </p>
                    ) : seatSubtitle ? (
                      <p
                        data-testid={`roundtable-inline-seat-subtitle-${member.name}`}
                        className="truncate text-micro text-muted"
                        title={seatSubtitleTitle || seatSubtitle}
                      >
                        {seatSubtitle}
                      </p>
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}

          {recentPosts.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-border/60 bg-bg/50">
              <div className="flex items-center justify-between border-b border-border/60 px-3 py-1.5">
                <span className="flex items-center gap-1.5 text-caption font-medium text-muted">
                  <MessageSquare size={12} strokeWidth={1.65} className="text-faint" aria-hidden />
                  最新圆桌发言
                </span>
                {clickable && snapshot.totalPosts > recentPosts.length && (
                  <button
                    type="button"
                    onClick={() => onOpen()}
                    className="text-caption font-medium text-accent transition-opacity hover:opacity-80"
                  >
                    查看全部 {snapshot.totalPosts} 条 →
                  </button>
                )}
              </div>
              <div className="divide-y divide-border/50">
                {recentPosts.map((post) => {
                  const tagMeta = roundtablePostTagMeta(post.tag);
                  const isBlind = Boolean(post.blindHidden && !blindRevealed);
                  const speakerName = roundtablePostSpeakerName(
                    post.agent,
                    memberByName.get(post.agent.toLowerCase()),
                    post.tag,
                  );
                  return (
                    <button
                      key={post.seq}
                      type="button"
                      disabled={!clickable}
                      onClick={() => onOpen({ focusSeq: post.seq })}
                      className={cn(
                        "flex w-full items-center gap-2 px-3 py-2 text-left text-meta transition-colors",
                        clickable && "cursor-pointer hover:bg-hover/60",
                      )}
                    >
                      <span className="shrink-0 font-mono text-micro text-faint tabular-nums">
                        #{post.seq}
                      </span>
                      <span className="shrink-0 font-medium text-fg">{speakerName}</span>
                      {tagMeta && (
                        <span
                          className={cn(
                            "shrink-0 rounded-full border px-1.5 py-0 text-micro",
                            tagMeta.className,
                          )}
                        >
                          {tagMeta.label}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 truncate text-fg/85">
                        {isBlind ? (
                          <span className="inline-flex items-center gap-1 text-caption text-muted">
                            <Lock size={11} aria-hidden />
                            已提交独立盲投，待统一亮牌
                          </span>
                        ) : (
                          post.text.replace(/\s+/g, " ").trim().slice(0, 140)
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
