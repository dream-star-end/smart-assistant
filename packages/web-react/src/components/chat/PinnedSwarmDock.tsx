/**
 * PinnedSwarmDock — Floating live HUD docked above the Composer while an Antigravity
 * native swarm is actively running (OCV5-809). Auto-hides once the swarm completes
 * so it never duplicates the in-timeline SwarmInlineCard.
 */
import type { SwarmSnapshot } from "@openclaude/protocol/browser";
import { ArrowUpRight, MessageSquare } from "lucide-react";
import { cn } from "../../lib/utils";
import { isPreOpeningRoundtable } from "../../lib/chat/swarmBoardEvidence";
import { altKeyLabel } from "../../lib/ui/modifierKeys";
import { Badge, StatusPill } from "../ui";
import { SolarIcon } from "../ui/SolarIcons";
import "../ui/swarmInlineStudio.css";
import { CrewAvatar, CrewStack } from "../ui/ClarvyCrew";
import { liveCrew } from "../ui/clarvyCrewIdentity";
import { SwarmElapsedTicker } from "./SwarmElapsedTicker";
import {
  isRoundtableSnapshot,
  roundtableMemberDisplayName,
  roundtableStageMeta,
} from "./roundtableUtils";
import {
  isSwarmActive,
  memberInitial,
  summarizeSwarmCounts,
  swarmMemberStyle,
  swarmPhaseMeta,
  swarmStatusLabel,
  type SwarmOpenRequest,
} from "./swarmUtils";

export function PinnedSwarmDock({
  snapshot,
  cardId,
  blockId,
  onOpenBoard,
}: {
  snapshot: SwarmSnapshot | null;
  cardId?: string;
  blockId?: string;
  onOpenBoard: (req: SwarmOpenRequest) => void;
}) {
  const active = snapshot ? isSwarmActive(snapshot.phase) : false;

  if (!snapshot || !active || isPreOpeningRoundtable(snapshot)) return null;

  const isRoundtable = isRoundtableSnapshot(snapshot);
  const rtMeta = snapshot.roundtable;
  const rtStage = isRoundtable ? roundtableStageMeta(rtMeta?.stage) : null;
  const counts = summarizeSwarmCounts(snapshot.members);
  const phase = swarmPhaseMeta(snapshot.phase);
  const last = snapshot.posts.at(-1);
  const latestPost = isRoundtable && last?.tag === "briefing" ? null : last;
  const crew = isRoundtable ? null : liveCrew(snapshot.members);
  const liveMembers = snapshot.members.filter((m) => m.status !== "killed").slice(0, 6);
  const latestPostBlind = Boolean(
    isRoundtable && latestPost?.blindHidden && !rtMeta?.blindOpeningRevealed,
  );

  return (
    <div
      className="mx-auto mb-2 w-full min-w-0 max-w-3xl px-4"
      data-testid="pinned-swarm-dock"
      data-board-mode={isRoundtable ? "roundtable" : "swarm"}
    >
      <div
        data-active="true"
        className="oc-swarm-studio-card oc-hover-lift relative flex min-h-11 min-w-0 max-w-full items-center gap-2.5 overflow-hidden rounded-2xl px-3.5 py-2"
      >
        {/* Main clickable area opens the immersive Swarm/Roundtable Board */}
        <button
          type="button"
          onClick={() => onOpenBoard({ snapshot, cardId, blockId })}
          className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded-lg"
        >
          {crew ? (
            crew.faces.length ? <CrewStack members={crew.faces} /> : <CrewAvatar kind="captain" size="message" />
          ) : (
            <span className="oc-icon-badge oc-icon-badge-accent oc-swarm-studio-orb relative size-7 shrink-0 rounded-xl">
              <SolarIcon name="team" size={14} tone="inherit" />
            </span>
          )}

          <div className="min-w-0 flex-1 overflow-hidden">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 flex-1 truncate text-meta font-semibold text-fg">
                {snapshot.title || (isRoundtable ? "圆桌讨论" : "蜂群协作")}
              </span>
              <Badge
                tone={isRoundtable && rtStage ? rtStage.tone : phase.tone}
                size="sm"
                className="shrink-0 gap-1.5 rounded-full py-0 text-micro"
              >
                <span
                  className="oc-swarm-live-dot inline-block size-1.5 shrink-0 rounded-full"
                  data-tone={isRoundtable && rtStage ? rtStage.tone : phase.tone}
                  aria-hidden
                />
                <span>
                  {isRoundtable && rtStage
                    ? `${rtStage.label}${rtMeta ? ` · 第 ${rtMeta.round} 轮` : ""}`
                    : crew ? (crew.live.length ? crew.detail : "编排中")
                      : counts.working ? `${counts.working} 推进中` : `${counts.live} 成员`}
                </span>
              </Badge>
              <SwarmElapsedTicker
                startedAt={snapshot.startedAt}
                active={active}
                className="hidden shrink-0 font-mono text-micro text-faint tabular-nums sm:inline"
              />
            </div>

            {latestPost ? (
              <div className="mt-0.5 flex min-w-0 items-center gap-1 overflow-hidden text-caption text-muted">
                <span className="shrink-0 font-mono text-micro text-faint/80 tabular-nums">#{latestPost.seq}</span>
                <span className="max-w-[55%] truncate font-medium text-fg/80">{latestPost.agent}:</span>
                <span className="min-w-0 flex-1 truncate">
                  {latestPostBlind
                    ? "已提交独立盲投观点，待统一亮牌…"
                    : latestPost.text.replace(/\s+/g, " ").trim()}
                </span>
              </div>
            ) : (
              <div className="mt-0.5 truncate text-caption text-faint">
                {isRoundtable ? "席位正在独立盲投思考中…" : "等待成员发布首条协作进展…"}
              </div>
            )}
          </div>

          {/* Mini member status stack on sm+ */}
          {isRoundtable && liveMembers.length > 0 && (
            <div className="hidden shrink-0 items-center -space-x-1.5 sm:flex" aria-hidden>
              {liveMembers.map((m) => {
                const st = swarmMemberStyle(m.name, m.role);
                const isWorking = m.status === "working";
                const labelName = roundtableMemberDisplayName(m);
                return (
                  <span
                    key={m.name}
                    title={`${labelName} · ${swarmStatusLabel(m.status)}${m.activity ? ` · ${m.activity}` : ""}`}
                    className={cn(
                      "relative flex size-6 items-center justify-center rounded-full border-2 border-surface text-micro font-semibold",
                      st.avatar,
                      isWorking && "ring-1 ring-accent/40",
                    )}
                  >
                    {memberInitial(labelName)}
                    {isWorking && (
                      <StatusPill
                        status="running"
                        decorative
                        className="absolute -bottom-0.5 -right-0.5 ring-2 ring-surface"
                      />
                    )}
                  </span>
                );
              })}
            </div>
          )}

          {/* Post counter + shortcut cue (quiet Soft Studio outline CTA) */}
          <span className="oc-swarm-studio-cta oc-spring-press inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-border-strong bg-surface px-2.5 text-caption font-medium text-fg transition-colors hover:bg-hover dark:bg-elevated">
            <MessageSquare size={11} strokeWidth={1.75} className="shrink-0 opacity-70" />
            <span className="tabular-nums">{snapshot.totalPosts}</span>
            <span className="hidden md:inline">{isRoundtable ? "圆桌" : "看板"}</span>
            <kbd className="oc-kbd hidden px-1 py-0 text-micro lg:inline">
              {altKeyLabel()}S
            </kbd>
            <ArrowUpRight size={11} strokeWidth={1.75} className="shrink-0 opacity-70" />
          </span>
        </button>
      </div>
    </div>
  );
}
