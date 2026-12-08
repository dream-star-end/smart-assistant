import { Layers, MessageSquare, Scale, ShieldCheck, Users } from "lucide-react";
import {
  EXPERT_TEAM_EXECUTION_MODE_LABELS,
  type ExpertTeamExecutionMode,
  type ExpertTeamPreset,
  resolveExpertMeta,
} from "../../lib/expertCatalog";
import { cn } from "../../lib/utils";
import { Spinner } from "../ui";
import { ExpertAvatar } from "../ui/ExpertAvatar";
import type { ExpertStoreItem } from "./ExpertDetailView";

export interface ExpertTeamsGridProps {
  teams: readonly ExpertTeamPreset[];
  expertsBySlug: ReadonlyMap<string, ExpertStoreItem>;
  summoning: boolean;
  summoningTargetKey: string | null;
  canQuickChat: (team: ExpertTeamPreset) => boolean;
  onOpenTeamDetail: (teamId: string) => void;
  onQuickChatTeam: (teamId: string) => void;
  quickChatBtnClassName: string;
}

function executionModeStyle(mode: ExpertTeamExecutionMode): {
  label: string;
  badgeClass: string;
  icon: "layers" | "scale" | "users";
} {
  if (mode === "council") {
    return {
      label: EXPERT_TEAM_EXECUTION_MODE_LABELS.council,
      badgeClass: "bg-warning-soft text-warning",
      icon: "scale",
    };
  }
  if (mode === "swarm_playbook") {
    return {
      label: EXPERT_TEAM_EXECUTION_MODE_LABELS.swarm_playbook,
      badgeClass: "bg-accent-soft text-accent",
      icon: "layers",
    };
  }
  return {
    label: EXPERT_TEAM_EXECUTION_MODE_LABELS.team_crew,
    badgeClass: "bg-hover text-muted",
    icon: "users",
  };
}

function ExecutionModeIcon({ icon }: { icon: "layers" | "scale" | "users" }) {
  if (icon === "scale") {
    return <Scale size={11} strokeWidth={2} aria-hidden="true" className="shrink-0" />;
  }
  if (icon === "layers") {
    return <Layers size={11} strokeWidth={2} aria-hidden="true" className="shrink-0" />;
  }
  return <Users size={11} strokeWidth={2} aria-hidden="true" className="shrink-0" />;
}

export function ExpertTeamsGrid({
  teams,
  expertsBySlug,
  summoning,
  summoningTargetKey,
  canQuickChat,
  onOpenTeamDetail,
  onQuickChatTeam,
  quickChatBtnClassName,
}: ExpertTeamsGridProps) {
  return (
    <section
      aria-label="专家团列表"
      data-testid="expert-teams-grid"
      className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 sm:gap-3.5 lg:grid-cols-3 xl:grid-cols-4"
    >
      {teams.map((team) => {
        const quickChatReady = canQuickChat(team);
        const isSummoningThis = summoning && summoningTargetKey === `team:${team.id}`;
        const modeMeta = executionModeStyle(team.executionMode);
        const guardrailChips = (
          team.guardrailBadges && team.guardrailBadges.length > 0
            ? team.guardrailBadges
            : team.capabilities
        ).slice(0, 2);

        return (
          <article
            key={team.id}
            data-testid={`expert-team-card-${team.id}`}
            data-expert-team-card="true"
            data-execution-mode={team.executionMode}
            onClick={() => onOpenTeamDetail(team.id)}
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault();
                onOpenTeamDetail(team.id);
              }
            }}
            className="expert-store-card cursor-pointer"
          >
            <div className="expert-card-top">
              <div className="expert-card-avatar">
                <ExpertAvatar
                  slug={team.id}
                  name={team.name}
                  avatarUrl={team.avatarUrl}
                  fallbackEmoji={team.avatarEmoji}
                  size={48}
                  shape="circle"
                />
              </div>
              <div className="expert-card-heading min-w-0 pt-0.5">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenTeamDetail(team.id);
                  }}
                  className="expert-card-title-btn line-clamp-2 text-left text-section font-semibold leading-snug text-fg outline-none focus-visible:underline"
                >
                  {team.name}
                </button>
                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                  <span
                    data-testid={`expert-team-mode-${team.id}`}
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-micro font-medium leading-tight",
                      modeMeta.badgeClass,
                    )}
                  >
                    <ExecutionModeIcon icon={modeMeta.icon} />
                    <span>{modeMeta.label}</span>
                  </span>
                  <span className="truncate text-caption text-faint">{team.nickname}</span>
                </div>
              </div>

              <p className="expert-card-desc line-clamp-2 text-meta leading-relaxed text-muted">
                {team.description}
              </p>
            </div>

            <div className="flex flex-col gap-2.5 pt-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {guardrailChips.map((chip) => {
                  const isReadOnlyChip = chip.includes("只读");
                  return (
                    <span
                      key={chip}
                      className={cn(
                        "inline-flex max-w-full items-center gap-1 truncate rounded-md px-2 py-0.5 text-micro font-medium leading-snug",
                        isReadOnlyChip
                          ? "bg-info-soft text-info"
                          : "border border-border bg-bg text-muted",
                      )}
                    >
                      {isReadOnlyChip && (
                        <ShieldCheck size={11} strokeWidth={2} aria-hidden="true" className="shrink-0" />
                      )}
                      <span className="truncate">{chip}</span>
                    </span>
                  );
                })}
              </div>

              <div className="flex items-center justify-between gap-2">
                <div
                  className="flex shrink-0 items-center -space-x-1.5"
                  aria-label={`${team.memberSlugs.length} 位成员`}
                >
                  {team.memberSlugs.map((memberSlug) => {
                    const member = expertsBySlug.get(memberSlug);
                    const meta = resolveExpertMeta(memberSlug);
                    return (
                      <ExpertAvatar
                        key={memberSlug}
                        slug={memberSlug}
                        name={member?.name ?? meta.displayName}
                        avatarUrl={member?.avatarUrl ?? meta.avatarUrl}
                        fallbackEmoji={member?.avatarEmoji ?? meta.avatarEmoji}
                        size={20}
                        shape="circle"
                        className="ring-2 ring-surface"
                      />
                    );
                  })}
                </div>
                {quickChatReady && (
                  <button
                    type="button"
                    disabled={summoning}
                    data-loading={isSummoningThis ? "true" : undefined}
                    data-testid={`expert-team-quick-chat-${team.id}`}
                    aria-label={`与专家团对话：${team.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuickChatTeam(team.id);
                    }}
                    className={quickChatBtnClassName}
                  >
                    {isSummoningThis ? (
                      <Spinner size={12} />
                    ) : (
                      <MessageSquare size={12} strokeWidth={2} aria-hidden="true" />
                    )}
                    <span>{isSummoningThis ? "召唤中…" : "对话"}</span>
                  </button>
                )}
              </div>
            </div>
          </article>
        );
      })}
    </section>
  );
}
