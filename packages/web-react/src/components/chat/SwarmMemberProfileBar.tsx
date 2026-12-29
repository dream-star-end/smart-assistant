/**
 * SwarmMemberProfileBar — Collapsible member telemetry & error dossier strip
 * rendered at the top of SwarmBoardDrawer's feed when a member is focused.
 */
import { isArchivedSwarmMember } from "../../lib/chat/swarmMemberState";
import type { SwarmMemberSnapshot, SwarmPhase } from "@openclaude/protocol/browser";
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  Clock3,
  Cpu,
  FolderGit2,
  GitBranch,
  Hash,
  Wrench,
} from "lucide-react";
import { memo, useState } from "react";
import { cn } from "../../lib/utils";
import { useDeveloperMode } from "../../lib/developerMode";
import { Badge } from "../ui";
import { ModelFamilyIcon } from "../ui/ModelFamilyIcons";
import "../ui/swarmInlineStudio.css";
import { CrewAvatar, deskPalette } from "../ui/ClarvyCrew";
import { crewNames, resolveStudioRoleMeta } from "../ui/clarvyCrewIdentity";
import {
  memberFailureText,
  formatCompactTokenCount,
  formatTelemetryDuration,
  formatTelemetryTokens,
  humanizeSwarmModel,
  swarmMemberVisualState,
  swarmWorkspaceBadge,
} from "./swarmUtils";

function formatWorkspaceChipText(
  wsBadge: ReturnType<typeof swarmWorkspaceBadge>,
  member: SwarmMemberSnapshot,
  devMode: boolean,
): string | undefined {
  const wsLabel = devMode
    ? wsBadge?.label ?? "worktree"
    : wsBadge?.label === "worktree" || !wsBadge?.label
      ? "独立工作副本"
      : wsBadge.label;
  return member.workspaceBranch
    ? `${wsLabel} · ${member.workspaceBranch}`
    : wsLabel || member.workspacePath;
}

type SwarmMemberTelemetryChipsProps = {
  member: SwarmMemberSnapshot;
  devMode: boolean;
  modelText: string | null;
  wsBadge: ReturnType<typeof swarmWorkspaceBadge>;
  elapsedText: string | null;
  tokensText: string | null;
  approxPrefix: string;
  cacheRead: number;
  cacheRate: number | null;
  thinkingTokens: number;
  onJumpSeq?: (seq: number) => void;
};

function SwarmMemberTelemetryChips({
  member,
  devMode,
  modelText,
  wsBadge,
  elapsedText,
  tokensText,
  approxPrefix,
  cacheRead,
  cacheRate,
  thinkingTokens,
  onJumpSeq,
}: SwarmMemberTelemetryChipsProps) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-micro text-muted">
      {modelText && (
        <span className="oc-studio-well inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 sm:hidden">
          <ModelFamilyIcon model={member.model ?? modelText} size={11} className="shrink-0" />
          {modelText}
        </span>
      )}
      {(wsBadge || member.workspaceBranch || member.workspacePath) && (
        <span
          data-testid="swarm-member-profile-workspace"
          title={member.workspacePath || member.workspaceBranch || wsBadge?.title}
          className="inline-flex max-w-full items-center gap-1 rounded-full bg-info-soft px-2.5 py-0.5 font-mono text-info"
        >
          {member.workspacePath ? <FolderGit2 size={10} className="shrink-0" /> : <GitBranch size={10} className="shrink-0" />}
          <span className="truncate">{formatWorkspaceChipText(wsBadge, member, devMode)}</span>
        </span>
      )}
      {elapsedText && (
        <span className="oc-studio-well inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono tabular-nums">
          <Clock3 size={10} aria-hidden className="text-faint" />
          {approxPrefix}
          {elapsedText}
        </span>
      )}
      {tokensText && (
        <span className="oc-studio-well inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono tabular-nums">
          <Activity size={10} aria-hidden className="text-faint" />
          {approxPrefix}
          {tokensText}
        </span>
      )}
      {cacheRead > 0 && (
        <span
          data-testid="swarm-member-profile-cache"
          title={`缓存读取 ${formatCompactTokenCount(cacheRead)} tokens`}
          className="oc-studio-well inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono tabular-nums"
        >
          缓存 {formatCompactTokenCount(cacheRead)}
          {cacheRate !== null ? ` (${cacheRate}%)` : ""}
        </span>
      )}
      {thinkingTokens > 0 && (
        <span
          title="思考过程 Token"
          className="oc-studio-well inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono tabular-nums"
        >
          <Cpu size={10} aria-hidden className="text-faint" />
          思考 {formatCompactTokenCount(thinkingTokens)}
        </span>
      )}
      {typeof member.toolCalls === "number" && (
        <span className="oc-studio-well inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono tabular-nums">
          <Wrench size={10} aria-hidden className="text-faint" />
          {approxPrefix}
          {member.toolCalls} 次工具
        </span>
      )}
      {member.stepCount > 0 && (
        <span className="oc-studio-well inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono tabular-nums">
          {member.stepCount} 步
        </span>
      )}
      {member.lastPostSeq !== undefined && onJumpSeq && (
        <button
          type="button"
          onClick={() => onJumpSeq(member.lastPostSeq!)}
          className="inline-flex items-center gap-0.5 rounded-full bg-accent-soft px-2.5 py-0.5 font-mono font-medium text-accent transition-colors hover:bg-accent/20"
        >
          <Hash size={10} />
          最近讨论 #{member.lastPostSeq}
        </button>
      )}
    </div>
  );
}

export const SwarmMemberProfileBar = memo(function SwarmMemberProfileBar({
  member,
  activeSwarm,
  phase,
  stopRequested = false,
  onJumpSeq,
}: {
  member: SwarmMemberSnapshot;
  activeSwarm: boolean;
  phase?: SwarmPhase;
  stopRequested?: boolean;
  onJumpSeq?: (seq: number) => void;
}) {
  const [devMode] = useDeveloperMode();
  const [collapsed, setCollapsed] = useState(false);
  const identity = resolveStudioRoleMeta(member);
  const killed = isArchivedSwarmMember(member);
  const effectivePhase: SwarmPhase = phase ?? (activeSwarm ? "running" : "completed");
  const visual = swarmMemberVisualState(member, effectivePhase, stopRequested);
  const modelText = humanizeSwarmModel(member.model);
  const wsBadge = swarmWorkspaceBadge(member.workspace);
  const elapsedText = formatTelemetryDuration(member.elapsedMs);
  const tokensText = formatTelemetryTokens(member.inputTokens, member.outputTokens);
  const approxPrefix = member.telemetryPartial ? "~" : "";

  const cacheRead =
    typeof member.cacheReadTokens === "number" && Number.isFinite(member.cacheReadTokens) && member.cacheReadTokens > 0
      ? member.cacheReadTokens
      : 0;
  const inputCount =
    typeof member.inputTokens === "number" && Number.isFinite(member.inputTokens) && member.inputTokens >= 0
      ? member.inputTokens
      : 0;
  const cacheRate =
    cacheRead > 0 && inputCount + cacheRead > 0
      ? Math.min(100, Math.round((cacheRead / (inputCount + cacheRead)) * 100))
      : null;
  const thinkingTokens =
    typeof member.thinkingTokens === "number" && Number.isFinite(member.thinkingTokens) && member.thinkingTokens > 0
      ? member.thinkingTokens
      : 0;

  return (
    <div
      data-testid="swarm-member-profile-bar"
      style={deskPalette[identity.desk]}
      className="border-b border-border/70 bg-[color-mix(in_oklch,var(--bot-shell)_9%,var(--surface))] px-3.5 py-2.5 sm:px-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <CrewAvatar
          kind={identity.desk}
          size={collapsed ? "row" : "profile"}
          working={activeSwarm && member.status === "working" && !member.failed && !stopRequested}
          resting={killed || !activeSwarm}
        />
        <span className="min-w-0 flex-1 basis-24">
          <span className="block truncate text-body font-semibold text-fg">
            {member.displayName?.trim() || identity.title}
            <span className="ml-1.5 hidden text-caption font-normal text-faint lg:inline">从简小队 · {crewNames[identity.desk]}</span>
          </span>
          <span className="block truncate text-caption text-muted" title={member.name}>@{member.name}</span>
        </span>
        <Badge tone={visual.badgeTone} size="sm" className="shrink-0">
          {visual.statusLabel}
        </Badge>
        {modelText && (
          <span className="hidden min-w-0 max-w-[25%] items-center gap-1 truncate text-caption text-muted sm:inline-flex">
            <ModelFamilyIcon model={member.model ?? modelText} size={13} className="shrink-0" />
            <span className="truncate">{modelText}</span>
          </span>
        )}
        <button
          type="button"
          data-testid="swarm-member-profile-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
          className="ml-auto inline-flex min-h-11 shrink-0 items-center gap-1 rounded-full px-2 py-1 text-caption text-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <span>{collapsed ? "展开档案" : "收起档案"}</span>
          <ChevronDown
            size={12}
            className={cn("transition-transform duration-150", !collapsed && "rotate-180")}
          />
        </button>
      </div>

      {!collapsed && (
        <div className="mt-2 space-y-2 text-caption">
          {/* Member failure summary or activity */}
          {!killed && member.lastError && (
            <div
              data-testid="swarm-member-profile-error"
              data-tone="danger"
              className="oc-studio-tint flex items-start gap-2 rounded-xl px-3 py-2 text-danger"
            >
              <AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed">
                {memberFailureText(member)}
              </span>
            </div>
          )}

          {member.activity && member.activity !== member.lastError && (
            <p
              data-testid="swarm-member-profile-activity"
              className="whitespace-pre-wrap break-words leading-relaxed text-fg/90"
            >
              <span className="mr-1.5 text-faint">当前动作:</span>
              {member.activity}
            </p>
          )}

          {/* Metadata & telemetry chips */}
          <SwarmMemberTelemetryChips
            member={member}
            devMode={devMode}
            modelText={modelText}
            wsBadge={wsBadge}
            elapsedText={elapsedText}
            tokensText={tokensText}
            approxPrefix={approxPrefix}
            cacheRead={cacheRead}
            cacheRate={cacheRate}
            thinkingTokens={thinkingTokens}
            onJumpSeq={onJumpSeq}
          />
        </div>
      )}
    </div>
  );
});
