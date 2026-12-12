/**
 * RoundtableInlineCard — Soft Studio 时间线内嵌圆桌讨论摘要卡（与 SwarmInlineCard 同款视觉语言）。
 */
import type { RoundtableHandoffPayload, SwarmSnapshot } from "@openclaude/protocol/browser";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronUp,
  ExternalLink,
  Lock,
  MessageSquare,
  Users,
  Zap,
} from "lucide-react";
import { cn } from "../../lib/utils";
import { Badge } from "../ui";
import { ModelFamilyIcon } from "../ui/ModelFamilyIcons";
import { SolarIcon } from "../ui/SolarIcons";
import { RoundtableHandoffBar } from "./RoundtableHandoffBar";
import "./swarmInlineStudio.css";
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

function resolveOrbBadgeClass(tone: "accent" | "success" | "warning" | "danger"): string {
  switch (tone) {
    case "success":
      return "oc-icon-badge-success";
    case "warning":
      return "oc-icon-badge-warning";
    case "danger":
      return "oc-icon-badge-danger";
    default:
      return "oc-icon-badge-accent";
  }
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
        "@container oc-swarm-studio-card group relative overflow-hidden rounded-2xl transition-[border-color,box-shadow,background-color] duration-200",
        !active && "animate-in",
      )}
    >
      {/* Top soft ambient header — mirrors SwarmInlineCard rhythm & responsive wrapping */}
      <div
        className="oc-swarm-studio-top flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3.5 @[520px]:flex-nowrap"
        data-tone={topTone}
      >
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-expanded={!collapsed}
          className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span
            data-testid="swarm-header-icon"
            data-tone={topTone}
            className={cn(
              "oc-icon-badge oc-swarm-studio-orb relative size-9 shrink-0 rounded-xl",
              resolveOrbBadgeClass(topTone),
            )}
          >
            <SolarIcon name="team" size={17} tone="inherit" />
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="oc-studio-well shrink-0 rounded-full px-2 py-0 text-micro font-medium text-muted">
                圆桌
              </span>
              <span className="min-w-0 flex-1 line-clamp-2 text-title font-semibold tracking-[-0.012em] text-fg @[520px]:line-clamp-1 @[520px]:truncate">
                {rtMeta?.resolutionTitle || wb?.topic || snapshot.title || "圆桌讨论"}
              </span>
            </div>

            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-faint">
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
                <>
                  <span className="opacity-40" aria-hidden>
                    ·
                  </span>
                  <span
                    data-testid="roundtable-inline-cycle-round"
                    className="font-mono text-micro text-muted tabular-nums"
                  >
                    {isPlanning || rtMeta.round === 0
                      ? "会前摸排"
                      : `周期 ${rtMeta.cycle} · 第 ${rtMeta.round}/${maxRounds} 轮`}
                  </span>
                </>
              )}

              {consensusCount > 0 && (
                <>
                  <span className="opacity-40" aria-hidden>
                    ·
                  </span>
                  <span
                    data-testid="roundtable-inline-consensus-count"
                    className="inline-flex items-center gap-0.5 font-medium text-success tabular-nums"
                  >
                    <CheckCircle2 size={11} aria-hidden />
                    共识 {consensusCount}
                  </span>
                </>
              )}

              {conflictCount > 0 && (
                <>
                  <span className="opacity-40" aria-hidden>
                    ·
                  </span>
                  <span
                    data-testid="roundtable-inline-conflict-count"
                    className="inline-flex items-center gap-0.5 font-medium text-warning tabular-nums"
                  >
                    <Zap size={11} aria-hidden />
                    分歧 {conflictCount}
                  </span>
                </>
              )}

              {failedCount > 0 && (
                <>
                  <span className="opacity-40" aria-hidden>
                    ·
                  </span>
                  <span
                    data-testid="roundtable-inline-failed-count"
                    className="inline-flex items-center gap-0.5 font-medium text-danger tabular-nums"
                  >
                    <AlertTriangle size={11} aria-hidden />
                    {failedCount} 席异常
                  </span>
                </>
              )}

              {collapsed && costLabel && (
                <>
                  <span className="opacity-40" aria-hidden>
                    ·
                  </span>
                  <span className="font-mono text-micro text-muted tabular-nums">{costLabel}</span>
                </>
              )}
            </div>
          </div>
        </button>

        <div className="flex w-full shrink-0 items-center justify-end gap-1.5 @[520px]:w-auto">
          {clickable && (
            <button
              type="button"
              onClick={() => onOpen()}
              data-testid="swarm-open-board-btn"
              className="oc-swarm-studio-cta oc-spring-press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-border-strong bg-surface px-3 text-caption font-medium text-fg transition-colors hover:bg-hover dark:bg-elevated outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ExternalLink size={12} strokeWidth={1.85} className="opacity-70" aria-hidden />
              <span>打开圆桌</span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-expanded={!collapsed}
            aria-label={collapsed ? "展开圆桌详情" : "收起圆桌详情"}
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

      {rtStage.isConcluded && (onRoundtableHandoff || onSaveRoundtableTicket) && (
        <div className="px-4 pb-3">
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
          <div className="space-y-3 px-4 pb-3.5">
            {isPlanning && liveMembers.length === 0 && (
              <div
                data-testid="roundtable-inline-planning"
                data-tone="accent"
                className="oc-studio-tint flex items-center gap-2.5 rounded-xl px-3.5 py-2.5 text-caption text-fg/90"
              >
                <span className="oc-swarm-wave inline-flex h-2.5 shrink-0 items-end gap-0.5 text-accent" aria-hidden>
                  <span />
                  <span />
                  <span />
                </span>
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
                className="oc-studio-well flex items-start gap-2 rounded-xl px-3 py-2 text-caption text-muted"
              >
                <span className="shrink-0 font-medium text-fg/85">组局说明</span>
                <span className="min-w-0 flex-1 leading-relaxed">{planningRationale}</span>
              </div>
            )}

            {liveMembers.length > 0 && (
              <div
                className="grid grid-cols-1 gap-2.5 @[420px]:grid-cols-2 @[600px]:grid-cols-3"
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
                  const errorText =
                    member.lastError?.trim() || (isTimedOut ? "本轮思考或检索超时" : "本轮执行异常");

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
                        "oc-spring-press relative flex flex-col justify-between gap-2 overflow-hidden rounded-xl p-3 text-left transition-[background-color,border-color,box-shadow] duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        isFailed
                          ? "oc-callout oc-callout-danger"
                          : isWorking
                            ? "oc-swarm-seat-working hover:border-accent/40"
                            : "oc-studio-well hover:border-border-strong hover:bg-hover",
                      )}
                    >
                      <div className="space-y-1.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className={cn(
                                "relative flex size-7 shrink-0 items-center justify-center rounded-lg text-caption font-semibold",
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
                            <div className="min-w-0">
                              <div className="truncate text-meta font-semibold leading-tight text-fg">
                                {displayName}
                              </div>
                              {(modelText || effortLabel) && (
                                <div className="mt-0.5 flex items-center gap-1.5 text-micro leading-tight text-faint">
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
                            <span
                              data-testid={`roundtable-inline-seat-working-${member.name}`}
                              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-micro font-medium text-accent"
                            >
                              <span className="oc-swarm-wave inline-flex h-2.5 shrink-0 items-end gap-0.5" aria-hidden>
                                <span />
                                <span />
                                <span />
                              </span>
                              <span>思考中</span>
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
                            className="line-clamp-2 text-caption leading-relaxed text-muted"
                            title={seatSubtitleTitle || seatSubtitle}
                          >
                            {seatSubtitle}
                          </p>
                        ) : null}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {recentPosts.length > 0 && (
              <div className="oc-studio-well overflow-hidden rounded-xl">
                <div className="flex items-center justify-between px-3 pt-2.5 pb-1 text-micro text-faint">
                  <span className="font-semibold text-muted">最新圆桌发言</span>
                  {clickable && snapshot.totalPosts > recentPosts.length && (
                    <button
                      type="button"
                      onClick={() => onOpen()}
                      className="inline-flex items-center gap-0.5 font-medium text-faint transition-colors hover:text-fg"
                    >
                      <span>全部 {snapshot.totalPosts} 条</span>
                      <ArrowRight size={11} aria-hidden />
                    </button>
                  )}
                </div>
                <div className="divide-y divide-border/50 pb-1">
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
                          "grid w-full grid-cols-1 items-baseline gap-x-2.5 gap-y-0.5 px-3 py-2 text-left text-caption transition-colors outline-none focus-visible:bg-hover/70 sm:grid-cols-[auto_1fr_auto]",
                          clickable && "cursor-pointer hover:bg-hover/70",
                        )}
                      >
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
                        <span className="min-w-0 truncate text-fg/90 leading-snug">
                          {isBlind ? (
                            <span className="inline-flex items-center gap-1 text-caption text-muted">
                              <Lock size={11} aria-hidden />
                              已提交独立盲投，待统一亮牌
                            </span>
                          ) : (
                            post.text.replace(/\s+/g, " ").trim().slice(0, 140)
                          )}
                        </span>
                        <span className="hidden shrink-0 font-mono text-micro text-faint/80 tabular-nums sm:inline">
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
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 bg-bg/35 px-4 py-2 text-micro text-faint">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 tabular-nums">
              <span className="inline-flex items-center gap-1">
                <Users size={11} aria-hidden />
                {liveMembers.length} 席位
              </span>
              <span className="opacity-40" aria-hidden>
                ·
              </span>
              <span className="inline-flex items-center gap-1">
                <MessageSquare size={11} aria-hidden />
                {snapshot.totalPosts} 条发言
              </span>
            </div>
            {costLabel && (
              <span
                className="oc-studio-well inline-flex items-center rounded-full px-2.5 py-0.5 font-mono text-micro text-muted tabular-nums"
                title="本次圆桌累计模型费用估算"
              >
                {costLabel}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
