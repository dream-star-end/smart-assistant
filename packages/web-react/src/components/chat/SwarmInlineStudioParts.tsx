/**
 * SwarmInlineStudioParts — Compact member rows and archived/standby strips
 * for SwarmInlineCard.
 */
import { isArchivedSwarmMember } from "../../lib/chat/swarmMemberState";
import type {
  SwarmMemberSnapshot,
  SwarmPhase,
} from "@openclaude/protocol/browser";
import { ChevronRight, CircleCheck, Clock3, GitBranch } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "../../lib/utils";
import { CrewAvatar } from "../ui/ClarvyCrew";
import { SolarIcon } from "../ui/SolarIcons";
import { resolveStudioRoleMeta } from "../ui/clarvyCrewIdentity";
import { SwarmElapsedTicker } from "./SwarmElapsedTicker";
import {
  memberFailureText,
  humanizeSwarmModel,
  stripLeadingSwarmMentions,
  swarmMemberVisualState,
  swarmWorkspaceBadge,
} from "./swarmUtils";

export type OpenBoardExtra = {
  focusMember?: string | null;
  focusChannel?: string | null;
  focusSeq?: number | null;
};

export function cleanProtocolPrefix(text: string): string {
  return stripLeadingSwarmMentions(text)
    .replace(/^\[(?:done|stall|steer)\](?:\s|:|：)*/i, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function humanizeStudioActivity(activityText: string, working: boolean, killed: boolean, failed?: boolean): string {
  const trimmed = activityText.trim();
  if (!trimmed || trimmed === "等待讨论板消息") {
    if (killed) return "已完成阶段任务并归档";
    if (failed) return "执行遇到异常，点击查看诊断";
    return working ? "正在专注推进当前任务" : "等待协作同步";
  }
  if (working && !failed && trimmed === "执行 Bash") return "正在运行命令";
  if (trimmed === "启动处理中..." || trimmed === "启动处理中…" || trimmed === "运行中") {
    return "正在推进当前任务…";
  }
  return trimmed;
}

function seatStateLabel(opts: {
  working: boolean;
  killed: boolean;
  failed: boolean;
  interrupted: boolean;
  stopped: boolean;
  role: SwarmMemberSnapshot["role"];
}): string {
  if (opts.killed) return "已完工";
  if (opts.failed) return "异常";
  if (opts.interrupted) return "已中断";
  if (opts.stopped) return "已暂停";
  if (opts.working) return "执行中";
  return opts.role === "verifier" ? "待复验" : "待命";
}

export function StudioMemberSeatCard({
  member,
  phase,
  active,
  startedAt,
  showMetrics,
  showName,
  clickable,
  onSelect,
}: {
  member: SwarmMemberSnapshot;
  phase: SwarmPhase;
  active: boolean;
  startedAt?: number;
  showMetrics: boolean;
  showName: boolean;
  clickable: boolean;
  onSelect: () => void;
}) {
  const killed = isArchivedSwarmMember(member);
  const failed = !killed && Boolean(member.failed);
  const queued = active && member.delegateState === "queued" && !failed && !killed;
  const working = member.status === "working" && active && !failed && !killed && !queued;
  const interrupted = phase === "interrupted" && !killed;
  const visual = swarmMemberVisualState(member, phase);
  const roleMeta = resolveStudioRoleMeta(member);
  const fullModel = humanizeSwarmModel(member.model);
  const title = member.displayName?.trim() || roleMeta.title;
  const wsBadge = swarmWorkspaceBadge(member.workspace);
  const activity = failed && !killed ? memberFailureText(member) : humanizeStudioActivity(visual.activityText, working, killed, failed);
  const command = working && /^运行命令\s*·\s*(.+)$/.exec(activity)?.[1];
  const hasLiveTicker =
    working &&
    ((typeof member.elapsedMs === "number" && Number.isFinite(member.elapsedMs) && member.elapsedMs >= 0) ||
      Boolean(member.lastActiveAt || startedAt));

  const status = queued ? "排队中" : seatStateLabel({ working, killed, failed, interrupted, stopped: member.status === "stopped", role: member.role });
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={!clickable}
      data-desk={roleMeta.desk}
      data-working={working || undefined}
      data-failed={failed || undefined}
      data-tone={failed ? "danger" : undefined}
      className="-mx-2 flex min-h-11 min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left motion-safe:transition-colors enabled:hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring @[352px]:gap-2.5"
      title={[member.name, fullModel, activity, wsBadge?.title].filter(Boolean).join(" · ")}
    >
      <span className="relative inline-flex shrink-0">
        <CrewAvatar kind={roleMeta.desk} size="message" resting={!working} />
        <span
          aria-label={visual.statusLabel}
          title={visual.statusLabel}
          data-testid={`swarm-member-dot-${member.name}`}
          className={cn("absolute right-0 bottom-0 size-1.5 rounded-full ring-2 ring-surface", visual.dotClass, working && "sr-only")}
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block min-w-0 @[480px]:flex @[480px]:items-baseline @[480px]:gap-3">
          <span className="block min-w-0 @[480px]:max-w-[42%]">
            <span className="block truncate text-section font-semibold text-fg">{title}</span>
            {title !== member.name && (
              <span className={showName || !working ? "block truncate text-caption text-faint" : "sr-only"}>
                {member.name}
              </span>
            )}
          </span>
          <span className={cn("line-clamp-2 min-w-0 flex-1 text-meta [overflow-wrap:anywhere] @[480px]:text-body",
            failed ? "text-danger" : interrupted ? "text-warning" : "text-muted")}>
            {command ? <>正在运行 <code className="rounded bg-code px-1 py-0.5 font-mono text-meta">{command}</code></> : activity}
          </span>
        </span>
        {showMetrics && hasLiveTicker && (
          <SwarmElapsedTicker
            baseElapsedMs={member.elapsedMs}
            startedAt={member.elapsedMs == null ? (member.lastActiveAt ?? startedAt) : undefined}
            active={working}
            approx={Boolean(member.telemetryPartial)}
            prefix="成员计时 "
            className="block text-caption text-faint tabular-nums"
            data-testid={`swarm-member-live-elapsed-${member.name}`}
          />
        )}
      </span>
      <span className="flex max-w-[36%] flex-wrap items-center justify-end gap-x-1.5 gap-y-0.5 text-meta text-faint tabular-nums [overflow-wrap:anywhere]">
        <span className={cn(working && "sr-only", failed ? "text-danger" : interrupted && "text-warning")}>{status}</span>
        {!hasLiveTicker && member.stepCount > 0 && !killed && <span>{member.stepCount} 步</span>}
        {wsBadge && (
          <span title={wsBadge.title} className="inline-flex items-center gap-1">
            <GitBranch size={12} aria-hidden /><span className="sr-only">{wsBadge.label}</span>
          </span>
        )}
        {member.unreadCount > 0 && active && (
          <span className="inline-flex items-center gap-1" title={`${member.unreadCount} 条未读讨论`}>
            <SolarIcon name="quickAsk" size={14} tone="inherit" className="hidden @[352px]:block" />
            {member.unreadCount} 条未读
          </span>
        )}
      </span>
      {clickable && <ChevronRight size={14} aria-hidden className="shrink-0 text-faint" />}
    </button>
  );
}

export function StudioArchivedOrStandbyBar({
  summary, standbyMembers, killedMembers, renderMember, actions,
}: {
  summary?: ReactNode;
  standbyMembers: readonly SwarmMemberSnapshot[];
  killedMembers: readonly SwarmMemberSnapshot[];
  renderMember: (member: SwarmMemberSnapshot) => ReactNode;
  actions?: ReactNode;
}) {
  const [standbyOpen, setStandbyOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const groups = [
    { id: "killed", label: "已完成", members: killedMembers, open: archiveOpen, setOpen: setArchiveOpen, Icon: CircleCheck },
    { id: "standby", label: "待命", members: standbyMembers, open: standbyOpen, setOpen: setStandbyOpen, Icon: Clock3 },
  ].filter(({ members }) => members.length > 0);
  if (!summary && !groups.length && !actions) return null;
  return (
    <>
      <div className="flex min-h-11 flex-wrap items-center gap-x-2 border-t border-border text-meta text-faint @[352px]:gap-x-4">
        {summary}
        {groups.map(({ id, label, members, open, setOpen, Icon }) => (
          <div key={id} data-testid={`swarm-${id}-section`}>
            <button
              type="button"
              data-testid={`swarm-${id}-toggle`}
              aria-label={`${label}成员 ${members.length}`}
              aria-expanded={open}
              onClick={() => setOpen(!open)}
              className="flex min-h-11 items-center gap-1.5 rounded-lg hover:text-fg focus-visible:ring-2 focus-visible:ring-ring aria-expanded:font-semibold aria-expanded:text-fg"
            >
              <Icon size={15} aria-hidden className="hidden @[352px]:block" />
              {members.length} 人{label}
              <ChevronRight size={13} aria-hidden className={open ? "-rotate-90" : "rotate-90"} />
            </button>
          </div>
        ))}
        {actions}
      </div>
      {groups.map(({ id, members, open }) => open && (
        <div key={id} className="mb-2 grid grid-cols-1" data-testid={`swarm-${id}-grid`}>
          {members.map(renderMember)}
        </div>
      ))}
    </>
  );
}
