/**
 * SwarmInlineStudioParts — Soft Studio member seats and archived/standby strips
 * for SwarmInlineCard.
 */
import type {
  SwarmMemberSnapshot,
  SwarmPhase,
} from "@openclaude/protocol/browser";
import {
  CircleCheck,
  Clock3,
  ChevronRight,
  Code2,
  Compass,
  Database,
  GitBranch,
  GitMerge,
  Search,
  Server,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { cn } from "../../lib/utils";
import { InlineActivityWave, inlineSeat } from "./InlineBoardParts";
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

type SeatTone = "accent" | "info" | "success" | "warning";

const ROLE_ICON_SPECS: ReadonlyArray<{
  test: RegExp;
  label: string;
  shortLabel: string;
  tone: SeatTone;
  icon: "code" | "server" | "db" | "search" | "merge";
}> = [
  { test: /(?:web|ui|front|chat|view|page|design|css|(?:^|[-_.])fe(?:$|[-_.]))/i, label: "前端执行", shortLabel: "前端", tone: "accent", icon: "code" },
  { test: /(?:api|back|server|gateway|route|auth(?!or)|worker|(?:^|[-_.])be(?:$|[-_.]))/i, label: "后端执行", shortLabel: "后端", tone: "info", icon: "server" },
  { test: /(?:disk|ops|db|sql|pg|storage|audit|clean|infra|patrol)/i, label: "巡检执行", shortLabel: "巡检", tone: "success", icon: "db" },
  { test: /(?:scout|explore|research|scan|read|search)/i, label: "探索侦察", shortLabel: "侦察", tone: "info", icon: "search" },
  { test: /(?:integrat|merge|release|ship|deploy)/i, label: "集成收口", shortLabel: "集成", tone: "warning", icon: "merge" },
];

export function resolveStudioRoleMeta(member: Pick<SwarmMemberSnapshot, "name" | "role">): {
  title: string;
  short: string;
  tone: SeatTone;
  iconKind: "compass" | "shield" | "code" | "server" | "db" | "search" | "merge" | "wrench";
} {
  const lower = member.name.toLowerCase();
  if (member.role === "coordinator" || lower === "coordinator") {
    return { title: "统筹协调", short: "统筹", tone: "warning", iconKind: "compass" };
  }
  if (member.role === "verifier" || /verif|review|qa|test|check/i.test(lower)) {
    return { title: "质量校验", short: "校验", tone: "success", iconKind: "shield" };
  }
  for (const spec of ROLE_ICON_SPECS) {
    if (spec.test.test(lower)) {
      return { title: spec.label, short: spec.shortLabel, tone: spec.tone, iconKind: spec.icon };
    }
  }
  const fallback = swarmRoleLabel(member.role);
  return {
    title: fallback === "执行者" ? "主笔执行" : fallback,
    short: fallback === "执行者" ? "执行" : fallback,
    tone: "accent",
    iconKind: "wrench",
  };
}

function StudioRoleGlyph({ kind, size = 14 }: { kind: ReturnType<typeof resolveStudioRoleMeta>["iconKind"]; size?: number }) {
  const props = { size, strokeWidth: 1.85, "aria-hidden": true as const };
  switch (kind) {
    case "compass":
      return <Compass {...props} />;
    case "shield":
      return <ShieldCheck {...props} />;
    case "code":
      return <Code2 {...props} />;
    case "server":
      return <Server {...props} />;
    case "db":
      return <Database {...props} />;
    case "search":
      return <Search {...props} />;
    case "merge":
      return <GitMerge {...props} />;
    default:
      return <Wrench {...props} />;
  }
}

const SEAT_AVATAR_TONE: Record<SeatTone, string> = {
  accent: "bg-accent-soft text-accent",
  info: "bg-info-soft text-info",
  success: "bg-success-soft text-success",
  warning: "bg-warning-soft text-warning",
};

export function compactStudioModel(raw?: string): string {
  const full = humanizeSwarmModel(raw);
  if (!full) return "";
  return full.replace(/^Gemini\s+4\s+/i, "");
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
  if (working && !failed && trimmed === "执行 Bash") return "正在执行 Bash 命令";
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
  clickable,
  onSelect,
}: {
  member: SwarmMemberSnapshot;
  phase: SwarmPhase;
  active: boolean;
  startedAt?: number;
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
  const shortModel = compactStudioModel(member.model);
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
      className={inlineSeat}
    >
      <span className={cn(
        "relative mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-full",
        killed
          ? "bg-hover text-muted"
          : roleMeta.iconKind === "code"
            ? "[color:color-mix(in_oklch,var(--accent)_65%,var(--danger))] bg-current/10"
            : SEAT_AVATAR_TONE[roleMeta.tone],
      )}>
        <StudioRoleGlyph kind={roleMeta.iconKind} size={18} />
        <span
          aria-label={visual.statusLabel}
          title={visual.statusLabel}
          data-testid={`swarm-member-dot-${member.name}`}
          className={cn("absolute bottom-0 right-0 size-2 rounded-full ring-2 ring-surface", visual.dotClass)}
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="shrink-0 text-section font-semibold text-fg">{roleMeta.title}</span>
          <span className="min-w-0 flex-1 truncate text-caption text-faint" title={member.name}>{member.name}</span>
          {working ? <InlineActivityWave label={status} /> : (
            <span className={cn("shrink-0 text-caption", failed ? "text-danger" : interrupted ? "text-warning" : "text-faint")}>
              {status}
            </span>
          )}
        </span>
        <span
          title={!killed && member.lastError ? member.lastError : activity}
          className={cn(
            "mt-0.5 line-clamp-2 text-body [overflow-wrap:anywhere]",
            failed ? "text-danger" : interrupted ? "text-warning" : working ? "text-fg" : "text-muted",
          )}
        >
          {activity}
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-meta text-faint tabular-nums">
          {shortModel && <span className="max-w-full truncate" title={fullModel}>{shortModel}</span>}
          {hasLiveTicker ? (
            <SwarmElapsedTicker
              baseElapsedMs={member.elapsedMs}
              startedAt={member.elapsedMs == null ? (member.lastActiveAt ?? startedAt) : undefined}
              active={working}
              format="telemetry"
              prefix={shortModel ? "· " : ""}
              approx={Boolean(member.telemetryPartial)}
              data-testid={`swarm-member-live-elapsed-${member.name}`}
            />
          ) : (
            member.stepCount > 0 && !killed && <span>{member.stepCount} 步</span>
          )}
          {wsBadge && (
            <span title={active ? wsBadge.title : "独立工作区"} className="inline-flex items-center gap-1 text-caption">
              <GitBranch size={11} aria-hidden />{wsBadge.label}
            </span>
          )}
          {member.unreadCount > 0 && active && (
            <span className="ml-auto text-caption font-medium text-accent" title={`${member.unreadCount} 条未读讨论`}>
              +{member.unreadCount}
            </span>
          )}
        </span>
      </span>
    </button>
  );
}

export function StudioArchivedOrStandbyBar({
  standbyMembers,
  killedMembers,
  renderMember,
}: {
  standbyMembers: readonly SwarmMemberSnapshot[];
  killedMembers: readonly SwarmMemberSnapshot[];
  renderMember: (member: SwarmMemberSnapshot) => ReactNode;
}) {
  const [standbyOpen, setStandbyOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const groups = [
    { id: "standby", label: "待命成员", members: standbyMembers, open: standbyOpen, setOpen: setStandbyOpen },
    { id: "killed", label: "已完成成员", members: killedMembers, open: archiveOpen, setOpen: setArchiveOpen },
  ];
  return (
    <>
      {groups.map(({ id, label, members, open, setOpen }) => members.length > 0 && (
        <div key={id} data-testid={`swarm-${id}-section`}>
          <button
            type="button"
            data-testid={`swarm-${id}-toggle`}
            aria-label={`${label} ${members.length}`}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="flex min-h-11 w-full items-center gap-2 border-t border-border text-body hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
          >
            {id === "standby"
              ? <Clock3 size={16} className="text-faint" aria-hidden />
              : <CircleCheck size={16} className="text-success" aria-hidden />}
            {label}
            <span className="ml-auto text-meta text-faint tabular-nums">{members.length}</span>
            <ChevronRight size={15} aria-hidden className={cn("text-faint transition-transform", open && "rotate-90")} />
          </button>
          {open && <div data-testid={`swarm-${id}-grid`}>{members.map(renderMember)}</div>}
        </div>
      ))}
    </>
  );
}
