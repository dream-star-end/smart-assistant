/**
 * RoundtableInlineCard — 时间线内嵌圆桌讨论摘要卡（与 SwarmInlineCard 同款视觉语言）。
 */
import type { RoundtableHandoffPayload, SwarmSnapshot } from "@openclaude/protocol/browser";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Lock,
  MessageSquare,
  Users,
  Zap,
} from "lucide-react";
import { cn } from "../../lib/utils";
import { useDeveloperMode } from "../../lib/developerMode";
import { Badge } from "../ui";
import { ModelFamilyIcon } from "../ui/ModelFamilyIcons";
import { InlineActivityWave, InlineBoardHeader, inlineSeat, timelineMarker, timelineRow } from "../ui/InlineBoardParts";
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
  memberFailureText,
  humanizeSwarmModel,
  isSwarmActive,
  memberInitial,
  swarmMemberStyle,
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

function resolveTopTone(
  isConcluded: boolean,
  isPaused: boolean,
  phase: SwarmSnapshot["phase"],
): "accent" | "success" | "warning" | "danger" {
  if (isConcluded) return "success";
  if (isPaused) return "warning";
  if (phase === "error") return "danger";
  return "accent";
}

function resolveStageTextClass(tone: "accent" | "success" | "warning" | "danger"): string {
  switch (tone) {
    case "success":
      return "text-success";
    case "warning":
      return "text-warning";
    case "danger":
      return "text-danger";
    default:
      return "text-accent";
  }
}

function RoundtableInlineFooter({
  seatCount,
  totalPosts,
  costLabel,
}: {
  seatCount: number;
  totalPosts: number;
  costLabel: string | null;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border py-2 text-caption text-faint">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 tabular-nums">
        <span className="inline-flex items-center gap-1">
          <Users size={11} aria-hidden />
          {seatCount} 席位
        </span>
        <span className="opacity-40" aria-hidden>
          ·
        </span>
        <span className="inline-flex items-center gap-1">
          <MessageSquare size={11} aria-hidden />
          {totalPosts} 条发言
        </span>
      </div>
      {costLabel && (
        <span
          className="inline-flex items-center text-caption text-muted tabular-nums"
          title="本次圆桌累计模型费用估算"
        >
          {costLabel}
        </span>
      )}
    </div>
  );
}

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
  const [devMode] = useDeveloperMode();
  const rtStage = roundtableStageMeta(rtMeta?.stage, devMode);
  const topTone = resolveTopTone(rtStage.isConcluded, rtStage.isPaused, snapshot.phase);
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
  const costLabel = formatRoundtableCostUsd(rtMeta?.totalCostUsd, { developerMode: devMode });
  const blindRevealed = Boolean(rtMeta?.blindOpeningRevealed);

  return (
    <div
      data-testid="swarm-inline-card"
      data-board-mode="roundtable"
      data-swarm-id={snapshot.swarmId}
      data-active={active ? "true" : undefined}
      data-swarm-inline-active={active ? "true" : undefined}
      className="@container oc-swarm-studio-card oc-inline-board min-w-0 px-1"
    >
      <InlineBoardHeader
        mode="roundtable"
        title={rtMeta?.resolutionTitle || wb?.topic || snapshot.title || "圆桌讨论"}
        tone={topTone}
        collapsed={collapsed}
        onToggle={onToggleCollapsed}
        onOpen={clickable ? () => onOpen() : undefined}
      >
        <span className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-faint">
          <span
            data-testid="roundtable-inline-stage-badge"
            className={cn(
              "inline-flex items-center gap-1.5 pl-0.5 font-medium",
              resolveStageTextClass(topTone),
            )}
          >
            <span
              className="oc-swarm-live-dot inline-block size-1.5 shrink-0 rounded-full"
              data-tone={topTone}
              aria-hidden
            />
            <span>{rtStage.label}</span>
          </span>

          {rtMeta && (
            <span
              data-testid="roundtable-inline-cycle-round"
              className="text-meta text-faint tabular-nums"
            >
              {isPlanning || rtMeta.round === 0
                ? "会前摸排"
                : `周期 ${rtMeta.cycle} · 第 ${rtMeta.round}/${maxRounds} 轮`}
            </span>
          )}

          {consensusCount > 0 && (
            <span
              data-testid="roundtable-inline-consensus-count"
              className="inline-flex items-center gap-0.5 font-medium text-success tabular-nums"
            >
              <CheckCircle2 size={11} aria-hidden />
              共识 {consensusCount}
            </span>
          )}

          {conflictCount > 0 && (
            <span
              data-testid="roundtable-inline-conflict-count"
              className="inline-flex items-center gap-0.5 font-medium text-warning tabular-nums"
            >
              <Zap size={11} aria-hidden />
              分歧 {conflictCount}
            </span>
          )}

          {failedCount > 0 && (
            <span
              data-testid="roundtable-inline-failed-count"
              className="inline-flex items-center gap-0.5 font-medium text-danger tabular-nums"
            >
              <AlertTriangle size={11} aria-hidden />
              {failedCount} 席异常
            </span>
          )}

          {collapsed && costLabel && (
            <span className="text-meta text-faint tabular-nums">{costLabel}</span>
          )}
        </span>
      </InlineBoardHeader>

      {rtStage.isConcluded && (onRoundtableHandoff || onSaveRoundtableTicket) && (
        <div className="pb-3">
          <RoundtableHandoffBar
            snapshot={snapshot}
            compact
            onHandoff={onRoundtableHandoff}
            onSaveTicket={onSaveRoundtableTicket}
          />
        </div>
      )}

      {!collapsed && (
        <div>
          <div className="space-y-3 pb-3.5">
            {isPlanning && liveMembers.length === 0 && (
              <div
                data-testid="roundtable-inline-planning"
                data-tone="accent"
                className="flex items-center gap-3 border-t border-border py-3 text-body text-fg"
              >
                <InlineActivityWave label="摸排中" />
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
                className="flex items-start gap-2 border-t border-border pt-3 text-meta text-muted [overflow-wrap:anywhere]"
              >
                <span className="shrink-0 font-medium text-fg/85">组局说明</span>
                <span className="min-w-0 flex-1 leading-relaxed">{planningRationale}</span>
              </div>
            )}

            {liveMembers.length > 0 && (
              <div
                className="min-w-0"
                data-testid="roundtable-inline-seat-grid"
              >
                {liveMembers.map((member) => {
                  const style = swarmMemberStyle(member.name, member.role);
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
                  const isWorking = active && !rtStage.isPaused && !rtStage.isConcluded && member.status === "working" && !isFailed;
                  const isSilentConcluded =
                    !isFailed &&
                    !isWorking &&
                    rtMeta?.stage === "concluded" &&
                    (member.stepCount ?? 0) === 0;
                  const errorText = memberFailureText(member);

                  return (
                    <button
                      key={member.name}
                      type="button"
                      data-testid={`roundtable-inline-seat-${member.name}`}
                      data-failed={isFailed ? "true" : undefined}
                      data-timeout={isTimedOut ? "true" : undefined}
                      data-tone={isWorking ? "accent" : undefined}
                      onClick={() => onOpen({ focusMember: member.name })}
                      disabled={!clickable}
                      className={cn(
                        inlineSeat,
                        isFailed ? "oc-callout-danger" : isWorking ? "oc-swarm-seat-working" : "oc-studio-well",
                      )}
                    >
                      <span className={cn(
                        "relative mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full text-section font-semibold",
                        style.avatar,
                      )}>
                        {memberInitial(displayName)}
                        <span className={cn(
                          "absolute bottom-0 right-0 size-2 rounded-full ring-2 ring-surface",
                          isFailed ? "bg-danger" : isWorking ? "bg-accent" : "bg-faint",
                        )} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-section font-semibold text-fg">{displayName}</span>
                          {isFailed ? (
                            <Badge
                              tone="danger"
                              size="sm"
                              data-testid={`roundtable-inline-seat-failed-${member.name}`}
                              className="shrink-0 gap-0.5 px-1.5 py-0 text-micro"
                            >
                              <AlertTriangle size={9} aria-hidden />
                              {isTimedOut ? "超时" : "异常"}
                            </Badge>
                          ) : isWorking ? (
                            <InlineActivityWave testId={`roundtable-inline-seat-working-${member.name}`} label="思考中" />
                          ) : isSilentConcluded ? (
                            <span
                              data-testid={`roundtable-inline-seat-absent-${member.name}`}
                              className="shrink-0 text-caption text-muted"
                            >
                              未发言
                            </span>
                          ) : null}
                        </div>

                        {isFailed ? (
                          <p
                            data-testid={`roundtable-inline-seat-error-${member.name}`}
                            className="line-clamp-2 break-words text-caption leading-snug text-danger"
                            title={errorText}
                          >
                            {errorText}
                          </p>
                        ) : seatSubtitle ? (
                          <p
                            data-testid={`roundtable-inline-seat-subtitle-${member.name}`}
                            className="mt-0.5 line-clamp-2 text-body text-muted [overflow-wrap:anywhere]"
                            title={seatSubtitleTitle || seatSubtitle}
                          >
                            {seatSubtitle}
                          </p>
                        ) : null}
                        {(modelText || effortLabel) && (
                          <div className="mt-1 flex items-center gap-2 text-meta text-faint">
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
                                className="shrink-0 text-caption"
                              >
                                {effortLabel}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {recentPosts.length > 0 && (
              <div className="border-t border-border pt-1">
                <div className="flex min-h-11 items-center justify-between text-title">
                  <span className="font-semibold text-fg">最新圆桌发言</span>
                  {clickable && snapshot.totalPosts > recentPosts.length && (
                    <button
                      type="button"
                      onClick={() => onOpen()}
                      className="inline-flex min-h-11 items-center gap-1 text-meta font-medium text-accent hover:underline"
                    >
                      <span>全部 {snapshot.totalPosts} 条</span>
                      <ArrowRight size={11} aria-hidden />
                    </button>
                  )}
                </div>
                <div className="oc-inline-timeline">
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
                          timelineRow,
                          "w-full text-left text-meta transition-colors outline-none focus-visible:bg-hover/70",
                          clickable && "cursor-pointer hover:bg-hover/70",
                        )}
                      >
                        <span className={cn(timelineMarker, "bg-accent")} aria-hidden />
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-medium text-fg">{speakerName}</span>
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
                        </div>
                        <span className="col-start-1 min-w-0 truncate text-body text-muted @[520px]:col-start-2 @[520px]:row-start-1">
                          {isBlind ? (
                            <span className="inline-flex items-center gap-1 text-caption text-muted">
                              <Lock size={11} aria-hidden />
                              已提交独立盲投，待统一亮牌
                            </span>
                          ) : (
                            post.text.replace(/\s+/g, " ").trim().slice(0, 140)
                          )}
                        </span>
                        <span className="col-start-2 row-start-1 text-caption text-faint tabular-nums @[520px]:col-start-3">
                          #{post.seq}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Quiet Soft Studio footer bar */}
          <RoundtableInlineFooter
            seatCount={liveMembers.length}
            totalPosts={snapshot.totalPosts}
            costLabel={costLabel}
          />
        </div>
      )}
    </div>
  );
}
