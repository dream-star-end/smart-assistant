/**
 * SwarmInlineStudioParts — Soft Studio member seats and archived/standby strips
 * for SwarmInlineCard.
 */
import type {
  SwarmBoardPost,
  SwarmMemberSnapshot,
  SwarmPhase,
} from "@openclaude/protocol/browser";
import {
  Check,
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
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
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
  { test: /(?:web|ui|front|chat|view|page|design|css)/i, label: "前端执行", shortLabel: "前端", tone: "accent", icon: "code" },
  { test: /(?:api|back|server|gateway|route|auth|worker)/i, label: "后端执行", shortLabel: "后端", tone: "info", icon: "server" },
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

const SEAT_PILL_TONE: Record<SeatTone, string> = {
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
  if (opts.working) return "推进中";
  return opts.role === "verifier" ? "待复验" : "待命";
}

function SeatStatusTag({
  working,
  killed,
  failed,
  interrupted,
  role,
  tone,
}: {
  working: boolean;
  killed: boolean;
  failed: boolean;
  interrupted: boolean;
  role: SwarmMemberSnapshot["role"];
  tone: SeatTone;
}) {
  const label = seatStateLabel({ working, killed, failed, interrupted, role });
  if (working && !failed) {
    return (
      <span className={cn("inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-micro font-medium", SEAT_PILL_TONE[tone])}>
        <span className="oc-swarm-wave inline-flex h-2.5 shrink-0 items-end gap-0.5" aria-hidden>
          <span />
          <span />
          <span />
        </span>
        <span>{label}</span>
      </span>
    );
  }
  if (failed && !killed) {
    return <span className="shrink-0 text-micro font-medium text-danger">{label}</span>;
  }
  if (interrupted && !killed) {
    return <span className="shrink-0 text-micro font-medium text-warning">{label}</span>;
  }
  if (killed) {
    return (
      <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-success-soft px-1.5 py-0.5 text-micro font-medium text-success">
        <Check size={9} strokeWidth={2.5} aria-hidden />
        <span>{label}</span>
      </span>
    );
  }
  return <span className="shrink-0 text-micro text-faint">{label}</span>;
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
  const working = member.status === "working" && active;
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

  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={!clickable}
      data-tone={working ? roleMeta.tone : undefined}
      className={cn(
        "oc-studio-well oc-stagger-in oc-spring-press relative flex flex-col justify-between gap-2 overflow-hidden rounded-xl p-3 text-left transition-[background-color,border-color,box-shadow] duration-150 hover:border-border-strong hover:bg-hover outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:hover:bg-transparent",
        working && "oc-swarm-seat-working hover:bg-surface dark:bg-elevated dark:hover:bg-elevated",
        killed && "opacity-80 hover:opacity-100",
      )}
    >
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={cn(
                "relative flex size-7 shrink-0 items-center justify-center rounded-lg",
                killed ? "bg-hover text-muted" : SEAT_AVATAR_TONE[roleMeta.tone],
              )}
            >
              <StudioRoleGlyph kind={roleMeta.iconKind} size={14} />
              <span
                aria-label={visual.statusLabel}
                title={visual.statusLabel}
                data-testid={`swarm-member-dot-${member.name}`}
                className={cn("absolute -bottom-0.5 -right-0.5 size-2 rounded-full ring-2 ring-surface", visual.dotClass)}
              />
            </span>
            <div className="min-w-0">
              <div className="truncate text-meta font-semibold text-fg leading-tight">{roleMeta.title}</div>
              <div className="mt-0.5 flex items-center gap-1 truncate text-micro text-faint leading-tight">
                <span className="truncate">{member.name}</span>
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
            </div>
          </div>
          <SeatStatusTag
            working={working}
            killed={killed}
            failed={failed}
            interrupted={interrupted}
            role={member.role}
            tone={roleMeta.tone}
          />
        </div>

        <p
          title={!killed && member.lastError ? member.lastError : activity}
          className={cn(
            "line-clamp-2 text-caption leading-relaxed",
            failed ? "text-danger" : interrupted ? "text-warning" : working ? "text-fg" : "text-muted",
          )}
        >
          {activity}
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 pt-0.5 text-micro text-faint">
        <span className="min-w-0 truncate" title={fullModel || undefined}>
          {shortModel || (killed ? "已归档" : "协作席位")}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 tabular-nums">
          {member.unreadCount > 0 && active && (
            <span
              title={`${member.unreadCount} 条未读讨论`}
              className="rounded-full bg-accent-soft px-1.5 py-0 font-mono text-micro font-medium text-accent"
            >
              +{member.unreadCount}
            </span>
          )}
          {hasLiveTicker ? (
            <SwarmElapsedTicker
              baseElapsedMs={member.elapsedMs}
              startedAt={member.elapsedMs == null ? (member.lastActiveAt ?? startedAt) : undefined}
              active={working}
              format="telemetry"
              approx={Boolean(member.telemetryPartial)}
              data-testid={`swarm-member-live-elapsed-${member.name}`}
              className="font-mono text-micro text-muted"
            />
          ) : (
            member.stepCount > 0 && !killed && <span className="font-mono">{member.stepCount} 步</span>
          )}
        </span>
      </div>
    </button>
  );
}

function findArchivedSummary(killedMembers: readonly SwarmMemberSnapshot[], posts: readonly SwarmBoardPost[]): string {
  if (killedMembers.length !== 1) return "";
  const target = killedMembers[0]!.name.toLowerCase();
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const post = posts[i]!;
    if (post.agent.toLowerCase() !== target) continue;
    const cleaned = cleanProtocolPrefix(post.text);
    if (cleaned) return cleaned.length > 52 ? `${cleaned.slice(0, 51)}…` : cleaned;
  }
  return "";
}

export function StudioArchivedOrStandbyBar({
  standbyMembers,
  killedMembers,
  posts,
  showKilled,
  onToggleKilled,
  clickable,
  onFocusMember,
  renderKilledCard,
}: {
  standbyMembers: readonly SwarmMemberSnapshot[];
  killedMembers: readonly SwarmMemberSnapshot[];
  posts: readonly SwarmBoardPost[];
  showKilled: boolean;
  onToggleKilled: () => void;
  clickable: boolean;
  onFocusMember: (name: string) => void;
  renderKilledCard: (member: SwarmMemberSnapshot) => ReactNode;
}) {
  const hasStandbyDemoted = standbyMembers.length > 0;
  const hasKilled = killedMembers.length > 0;
  if (!hasStandbyDemoted && !hasKilled) return null;

  if (hasStandbyDemoted) {
    return (
      <div className="space-y-2" data-testid={hasKilled ? "swarm-killed-section" : undefined}>
        <div className="oc-studio-well flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-caption">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <span className="text-micro font-medium text-faint">其他成员</span>
            {standbyMembers.map((m) => (
              <button
                key={m.name}
                type="button"
                disabled={!clickable}
                onClick={() => onFocusMember(m.name)}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-0.5 text-micro text-muted transition-colors hover:border-border-strong hover:text-fg"
              >
                <span className="truncate font-medium text-fg">{m.name}</span>
                <span className="text-faint">· {m.role === "verifier" ? "待复验" : "待命"}</span>
              </button>
            ))}
            {killedMembers.map((m) => (
              <button
                key={m.name}
                type="button"
                disabled={!clickable}
                onClick={() => onFocusMember(m.name)}
                className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2.5 py-0.5 text-micro font-medium text-success transition-opacity hover:opacity-85"
              >
                <Check size={10} strokeWidth={2.5} aria-hidden />
                <span className="truncate">{m.name}</span>
                <span className="opacity-80">· 已完工</span>
              </button>
            ))}
          </div>
          {hasKilled && (
            <button
              type="button"
              data-testid="swarm-killed-toggle"
              aria-expanded={showKilled}
              onClick={onToggleKilled}
              className="inline-flex shrink-0 items-center gap-0.5 text-micro font-medium text-faint transition-colors hover:text-fg"
            >
              <span>{showKilled ? "收起归档" : `展开归档 (${killedMembers.length})`}</span>
              <ChevronRight size={12} className={cn("transition-transform duration-150", showKilled && "rotate-90")} />
            </button>
          )}
        </div>
        {hasKilled && showKilled && (
          <div className="grid grid-cols-1 gap-2.5 @[420px]:grid-cols-2 @[600px]:grid-cols-3" data-testid="swarm-killed-grid">
            {killedMembers.map(renderKilledCard)}
          </div>
        )}
      </div>
    );
  }

  const summary = findArchivedSummary(killedMembers, posts);
  const single = killedMembers.length === 1 ? killedMembers[0]! : null;
  const heading = single
    ? `${single.name} 已完工归档`
    : `已完工归档 ${killedMembers.length} 位成员`;
  const namesHint = !single ? killedMembers.slice(0, 3).map((m) => m.name).join("、") : "";

  return (
    <div className="space-y-2" data-testid="swarm-killed-section">
      <button
        type="button"
        data-testid="swarm-killed-toggle"
        aria-expanded={showKilled}
        onClick={onToggleKilled}
        data-tone="success"
        className="oc-studio-tint oc-spring-press flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-caption text-success transition-opacity hover:opacity-90 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-success text-success-fg" aria-hidden>
          <Check size={10} strokeWidth={2.8} />
        </span>
        <span className="min-w-0 flex-1 truncate">
          <span className="font-semibold">{heading}</span>
          {(summary || namesHint) && (
            <span className="opacity-85"> · {summary || namesHint}</span>
          )}
        </span>
        <span className="inline-flex shrink-0 items-center gap-0.5 text-micro font-medium opacity-80">
          <span>{showKilled ? "收起" : "详情"}</span>
          <ChevronRight size={12} className={cn("transition-transform duration-150", showKilled && "rotate-90")} />
        </span>
      </button>
      {showKilled && (
        <div className="grid grid-cols-1 gap-2.5 @[420px]:grid-cols-2 @[600px]:grid-cols-3" data-testid="swarm-killed-grid">
          {killedMembers.map(renderKilledCard)}
        </div>
      )}
    </div>
  );
}
