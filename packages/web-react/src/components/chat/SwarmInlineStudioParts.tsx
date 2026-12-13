/**
 * SwarmInlineStudioParts — Soft Studio member seats and archived/standby strips
 * for SwarmInlineCard.
 */
import type {
  SwarmMemberSnapshot,
  SwarmPhase,
} from "@openclaude/protocol/browser";
import { CircleCheck, Clock3, GitBranch } from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "../../lib/utils";
import { InlineActivityWave } from "./InlineBoardParts";
import { deskPalette, SwarmDeskBot, type DeskKind } from "./SwarmDeskBot";
import { SwarmElapsedTicker } from "./SwarmElapsedTicker";
import {
  humanizeSwarmModel,
  stripLeadingSwarmMentions,
  swarmMemberVisualState,
  swarmRoleLabel,
  swarmWorkspaceBadge,
} from "./swarmUtils";

export type OpenBoardExtra = {
  focusMember?: string | null;
  focusChannel?: string | null;
  focusSeq?: number | null;
};

type StudioRole = { title: string; short: string; desk: DeskKind };

const ROLE_SPECS: ReadonlyArray<StudioRole & { test: RegExp }> = [
  { test: /(?:gateway|(?:^|[-_.])gw(?:$|[-_.]))/i, title: "网关开发", short: "网关", desk: "operator" },
  { test: /(?:web|ui|front|chat|view|page|design|css|(?:^|[-_.])fe(?:$|[-_.]))/i, title: "前端执行", short: "前端", desk: "developer" },
  { test: /(?:api|back|server|route|auth(?!or)|worker|(?:^|[-_.])be(?:$|[-_.]))/i, title: "后端执行", short: "后端", desk: "operator" },
  { test: /(?:disk|ops|db|sql|pg|storage|audit|clean|infra|patrol)/i, title: "巡检执行", short: "巡检", desk: "operator" },
  { test: /(?:scout|explore|research|scan|read|search)/i, title: "探索侦察", short: "侦察", desk: "writer" },
  { test: /(?:integrat|merge|release|ship|deploy)/i, title: "集成收口", short: "集成", desk: "developer" },
];

export function resolveStudioRoleMeta(member: Pick<SwarmMemberSnapshot, "name" | "role">): StudioRole {
  const { name, role } = member;
  if (role === "coordinator" || name.toLowerCase() === "coordinator") {
    return { title: "统筹协调", short: "统筹", desk: "writer" };
  }
  if (role === "verifier" || /verif|review|qa|test|check/i.test(name)) {
    return { title: "质量校验", short: "校验", desk: "developer" };
  }
  const spec = ROLE_SPECS.find((item) => item.test.test(name));
  if (spec) return spec;
  const label = swarmRoleLabel(role);
  return role === "worker" ? { title: "交付主笔", short: "执行", desk: "writer" }
    : { title: label, short: label, desk: role === "monitor" ? "operator" : "writer" };
}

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
  role: SwarmMemberSnapshot["role"];
}): string {
  if (opts.killed) return "已完工";
  if (opts.failed) return "异常";
  if (opts.interrupted) return "已中断";
  if (opts.working) return "执行中";
  return opts.role === "verifier" ? "待复验" : "待命";
}

export function StudioMemberSeatCard({
  member,
  phase,
  active,
  startedAt,
  tiled = false,
  showName,
  clickable,
  onSelect,
}: {
  member: SwarmMemberSnapshot;
  phase: SwarmPhase;
  active: boolean;
  startedAt?: number;
  tiled?: boolean;
  showName: boolean;
  clickable: boolean;
  onSelect: () => void;
}) {
  const working = member.status === "working" && active && !member.failed;
  const killed = member.status === "killed";
  const failed = !killed && Boolean(member.failed);
  const interrupted = phase === "interrupted" && !killed;
  const visual = swarmMemberVisualState(member, phase);
  const roleMeta = resolveStudioRoleMeta(member);
  const fullModel = humanizeSwarmModel(member.model);
  const title = member.displayName?.trim() || roleMeta.title;
  const wsBadge = swarmWorkspaceBadge(member.workspace);
  const activity = humanizeStudioActivity(visual.activityText, working, killed, failed);
  const hasLiveTicker =
    working &&
    ((typeof member.elapsedMs === "number" && Number.isFinite(member.elapsedMs) && member.elapsedMs >= 0) ||
      Boolean(member.lastActiveAt || startedAt));

  const status = seatStateLabel({ working, killed, failed, interrupted, role: member.role });
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={!clickable}
      data-desk={roleMeta.desk}
      data-working={working || undefined}
      data-failed={failed || undefined}
      style={deskPalette[roleMeta.desk]}
      className={cn(
        "flex min-h-[4.5rem] min-w-0 items-center gap-1 rounded-2xl border py-1.5 pr-2.5 pl-0.5 text-left @[352px]:gap-2",
        "motion-safe:transition-colors enabled:hover:border-[var(--desk-tone)] enabled:hover:shadow-soft focus-visible:ring-2 focus-visible:ring-ring",
        tiled && "@[560px]:flex-col @[560px]:gap-1 @[560px]:px-2 @[560px]:pt-1 @[560px]:pb-3.5 @[560px]:text-center",
        failed ? "border-danger bg-danger-soft" : working
          ? "border-[color-mix(in_oklch,var(--bot-shell)_28%,var(--border))] bg-[color-mix(in_oklch,var(--bot-shell)_15%,var(--surface))]"
          : "border-border bg-surface",
      )}
      title={[member.name, fullModel, activity, wsBadge?.title].filter(Boolean).join(" · ")}
    >
      <SwarmDeskBot kind={roleMeta.desk} tiled={tiled} working={working} />
      <span className={cn("min-w-0 flex-1", tiled && "@[560px]:w-full")}>
        <span className="block truncate text-section font-semibold text-fg">{title}</span>
        {title !== member.name && (
          <span className={showName || !working ? "block truncate text-caption text-faint" : "sr-only"}>
            {member.name}
          </span>
        )}
        <span className={cn("mt-0.5 line-clamp-2 text-meta [overflow-wrap:anywhere]",
          failed ? "text-danger" : interrupted ? "text-warning" : "text-muted")}>
          {activity}
        </span>
      </span>
      <span className={cn(
        "flex max-w-[30%] flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-caption text-faint tabular-nums [overflow-wrap:anywhere] [&_.oc-swarm-wave]:text-[color:var(--desk-tone)]",
        tiled && "@[560px]:mt-1.5 @[560px]:max-w-full",
      )}>
        <span
          aria-label={visual.statusLabel}
          title={visual.statusLabel}
          data-testid={`swarm-member-dot-${member.name}`}
          className={cn("size-2 rounded-full ring-2 ring-surface", visual.dotClass, working && "sr-only")}
        />
        {working ? <InlineActivityWave label={status} /> : (
          <span className={cn(failed ? "text-danger" : interrupted && "text-warning")}>{status}</span>
        )}
        {hasLiveTicker ? (
          <SwarmElapsedTicker
            baseElapsedMs={member.elapsedMs}
            startedAt={member.elapsedMs == null ? (member.lastActiveAt ?? startedAt) : undefined}
            active={working}
            approx={Boolean(member.telemetryPartial)}
            data-testid={`swarm-member-live-elapsed-${member.name}`}
          />
        ) : (
          member.stepCount > 0 && !killed && <span>{member.stepCount} 步</span>
        )}
        {wsBadge && (
          <span title={wsBadge.title} className="inline-flex items-center gap-1">
            <GitBranch size={12} aria-hidden /><span className="sr-only">{wsBadge.label}</span>
          </span>
        )}
        {member.unreadCount > 0 && active && (
          <span className="text-accent" title={`${member.unreadCount} 条未读讨论`}>+{member.unreadCount}</span>
        )}
      </span>
    </button>
  );
}

export function StudioArchivedOrStandbyBar({
  standbyMembers, killedMembers, renderMember, actions,
}: {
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
  if (!groups.length && !actions) return null;
  return (
    <>
      <div className="-mx-3 flex flex-wrap items-center gap-x-2 border-t border-border px-3 text-caption text-faint @[352px]:gap-x-3 @[352px]:text-meta sm:-mx-5 sm:px-5">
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
              <Icon size={15} aria-hidden />
              {members.length} 人{label}
            </button>
          </div>
        ))}
        {actions}
      </div>
      {groups.map(({ id, members, open }) => open && (
        <div key={id} className="mb-3 grid grid-cols-1 gap-2" data-testid={`swarm-${id}-grid`}>
          {members.map(renderMember)}
        </div>
      ))}
    </>
  );
}
