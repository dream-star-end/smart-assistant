import { isArchivedSwarmMember } from "./swarmMemberState";
import type { SwarmBoardPost, SwarmMemberSnapshot, SwarmPhase, SwarmSnapshot } from "@openclaude/protocol/browser";
import { formatInterruptedActivity } from "./swarmReducer";
import { isSwarmActive } from "./swarmDetect";

export type SwarmPostSemantic = {
  kind: "done" | "stall" | "control_kill" | "steer";
  subKind?: "confirmed" | "requested" | "pending";
  label: string;
  tone: "success" | "warning" | "danger" | "info" | "neutral";
  calloutClass: string;
};

const LEADING_MENTIONS_PREFIX_RE = /^(?:@#?[A-Za-z0-9][A-Za-z0-9._:-]{0,63}(?:[,，:：]|\s)+)+/;
const STRICT_CONTROL_KILL_TAG_RE = /^\[control:kill:(confirmed|requested|pending)\](?:\s|$|:|：)/i;
const DONE_TAG_RE = /^\[done\](?:\s|$|:|：)/i;
const STALL_TAG_RE = /^\[stall\](?:\s|$|:|：)/i;
const STEER_TAG_RE = /^\[steer\](?:\s|$|:|：)/i;

type TrustedKillStatus = "confirmed" | "requested" | "pending";

function isTrustedKillStatus(raw: string | undefined): raw is TrustedKillStatus {
  return raw === "confirmed" || raw === "requested" || raw === "pending";
}

function splitCleanTargets(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim().replace(/^@/, ""))
    .filter(Boolean);
}

function nonEmptyMetaStr(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

type StructuredControlLike = NonNullable<SwarmBoardPost["control"]> & {
  kind?: unknown;
  state?: unknown;
};

function extractControlTargets(rawCtrl: StructuredControlLike): string[] {
  if (Array.isArray(rawCtrl.targets) && rawCtrl.targets.length > 0) {
    return rawCtrl.targets.map((t) => String(t).trim().replace(/^@/, "")).filter(Boolean);
  }
  const single = nonEmptyMetaStr(rawCtrl.target);
  return single ? splitCleanTargets(single) : [];
}

function extractStructuredKillControl(ctrl: StructuredControlLike): {
  status: TrustedKillStatus;
  targets: string[];
  reason?: string;
} | null {
  const action = (nonEmptyMetaStr(ctrl.action) ?? nonEmptyMetaStr(ctrl.kind) ?? "").toLowerCase();
  if (action !== "kill" && action !== "terminate") return null;
  const rawStatus = (nonEmptyMetaStr(ctrl.status) ?? nonEmptyMetaStr(ctrl.state) ?? "").toLowerCase();
  if (!isTrustedKillStatus(rawStatus)) return null;
  const targets = extractControlTargets(ctrl);
  const reason = nonEmptyMetaStr(ctrl.reason);
  return { status: rawStatus, targets, ...(reason ? { reason } : {}) };
}

function extractControlKindKillFallback(post: SwarmBoardPost): {
  status: TrustedKillStatus;
  targets: string[];
  reason?: string;
} | null {
  if (nonEmptyMetaStr(post.kind)?.toLowerCase() !== "control") return null;
  const body = stripLeadingSwarmMentions(post.text);
  const strictMatch = STRICT_CONTROL_KILL_TAG_RE.exec(body);
  if (!strictMatch) return null;
  const status = strictMatch[1]!.toLowerCase() as TrustedKillStatus;
  const kvMatch = /^\[control:kill:(?:confirmed|requested|pending)\]\s*target=([^\s(]+)(?:\s*\(([^)]*)\))?/i.exec(body);
  const targets = kvMatch?.[1] ? splitCleanTargets(kvMatch[1]) : [];
  const reason = kvMatch?.[2]?.trim() || undefined;
  return { status, targets, ...(reason ? { reason } : {}) };
}

/**
 * Extract verified server-authored kill control metadata (OCV5-945 B13).
 *
 * Ordinary member/user text containing `[control:kill...]` without structured
 * `post.control` (or `post.kind === "control"` with an explicit enum status)
 * MUST return `null` so worker prose can never spoof "系统回收" or member stop state.
 */
export function extractTrustedKillControl(post: SwarmBoardPost): {
  status: TrustedKillStatus;
  targets: string[];
  reason?: string;
} | null {
  const ctrl = post.control;
  if (ctrl && typeof ctrl === "object" && !Array.isArray(ctrl)) {
    return extractStructuredKillControl(ctrl);
  }
  return extractControlKindKillFallback(post);
}

function isTrustedSteerControl(post: SwarmBoardPost): boolean {
  const ctrl = post.control;
  if (!ctrl || typeof ctrl !== "object" || Array.isArray(ctrl)) return false;
  const rec: StructuredControlLike = ctrl;
  const action = (nonEmptyMetaStr(rec.action) ?? nonEmptyMetaStr(rec.kind) ?? "").toLowerCase();
  return action === "steer";
}

export function stripLeadingSwarmMentions(text: string): string {
  return text.trimStart().replace(LEADING_MENTIONS_PREFIX_RE, "");
}

/** 识别讨论板帖子的一等语义标记（仅可信控制事件才归类为 `control_kill`，防普通成员文本伪造）。 */
export function classifySwarmPost(post: SwarmBoardPost): SwarmPostSemantic | null {
  const trustedKill = extractTrustedKillControl(post);
  if (trustedKill) {
    if (trustedKill.status === "requested" || trustedKill.status === "pending") {
      return {
        kind: "control_kill",
        subKind: trustedKill.status,
        label: "请求停止成员",
        tone: "warning",
        calloutClass: "oc-callout oc-callout-warning",
      };
    }
    return {
      kind: "control_kill",
      subKind: "confirmed",
      label: "已回收成员",
      tone: "neutral",
      calloutClass: "oc-callout",
    };
  }
  const body = stripLeadingSwarmMentions(post.text);
  if (DONE_TAG_RE.test(body)) {
    return { kind: "done", label: "阶段完结", tone: "success", calloutClass: "oc-callout oc-callout-success" };
  }
  if (STALL_TAG_RE.test(body)) {
    return { kind: "stall", label: "停滞预警", tone: "warning", calloutClass: "oc-callout oc-callout-warning" };
  }
  if (isTrustedSteerControl(post) || STEER_TAG_RE.test(body) || post.agent.trim().toLowerCase().startsWith("user:")) {
    return { kind: "steer", label: "人工指令", tone: "info", calloutClass: "oc-callout oc-callout-info" };
  }
  return null;
}

export function humanizeSwarmPostDisplay(post: SwarmBoardPost): {
  senderLabel: string;
  isSystemSender: boolean;
  displayText: string;
} {
  const trustedKill = extractTrustedKillControl(post);
  if (trustedKill) {
    const verb = trustedKill.status === "requested" || trustedKill.status === "pending" ? "已请求停止成员" : "已回收成员";
    if (trustedKill.targets.length > 0) {
      const targetList = trustedKill.targets.map((t) => `@${t}`).join("、");
      return {
        senderLabel: "系统回收",
        isSystemSender: true,
        displayText: `${verb} ${targetList}${trustedKill.reason ? `（原因：${trustedKill.reason}）` : ""}`.trim(),
      };
    }
    const body = stripLeadingSwarmMentions(post.text);
    const cleaned = body
      .replace(/^\[control:kill(?::[a-z_]+)?\]\s*/i, "")
      .replace(/\s*请调用\s*swarm\{[^}]*\}[^。]*。?/gi, "")
      .replace(/\s*请评估是否需要重新分派未完成工作。?/g, "")
      .trim();
    return {
      senderLabel: "系统回收",
      isSystemSender: true,
      displayText: cleaned || verb,
    };
  }
  if (isTrustedSteerControl(post) || post.agent.trim().toLowerCase().startsWith("user:")) {
    return {
      senderLabel: "人工指令",
      isSystemSender: true,
      displayText: post.text.trimStart().replace(/^\[steer\]\s*/i, ""),
    };
  }
  return {
    senderLabel: `@${post.agent}`,
    isSystemSender: false,
    displayText: post.text,
  };
}

export function extractPendingKillTargets(
  posts: readonly SwarmBoardPost[],
  members: readonly SwarmMemberSnapshot[],
): Set<string> {
  const liveNames = new Set(members.filter((m) => !isArchivedSwarmMember(m)).map((m) => m.name.toLowerCase()));
  const pending = new Set<string>();
  for (const p of posts) {
    const trustedKill = extractTrustedKillControl(p);
    if (!trustedKill) continue;
    const candidates =
      trustedKill.targets.length > 0
        ? trustedKill.targets.map((t) => t.toLowerCase())
        : p.mentions.map((m) => m.toLowerCase()).filter((m) => m !== "coordinator" && m !== "all");
    for (const target of candidates) {
      if (!liveNames.has(target)) continue;
      if (trustedKill.status === "requested" || trustedKill.status === "pending") pending.add(target);
      else if (trustedKill.status === "confirmed") pending.delete(target);
    }
  }
  return pending;
}

export function swarmMemberVisualState(
  member: SwarmMemberSnapshot,
  phase: SwarmPhase,
  fallbackStatusLabel: string,
  stopRequested = false,
): {
  statusLabel: string;
  dotClass: string;
  badgeTone: "danger" | "accent" | "warning" | "neutral" | "success";
  activityText: string;
} {
  const active = isSwarmActive(phase);
  const working = member.status === "working" && active;
  const killed = isArchivedSwarmMember(member);
  const interrupted = phase === "interrupted" && !killed;
  if (killed) {
    return {
      statusLabel: member.delegateState === "completed" ? "已完成" : fallbackStatusLabel,
      dotClass: "bg-faint",
      badgeTone: "neutral",
      activityText: member.activity || "已回收",
    };
  }
  if (member.failed) {
    return {
      statusLabel: "异常",
      dotClass: "bg-danger",
      badgeTone: "danger",
      activityText: member.lastError || "执行异常",
    };
  }
  if (interrupted) {
    return {
      statusLabel: "已中断",
      dotClass: "bg-warning",
      badgeTone: "warning",
      activityText: formatInterruptedActivity(member.activity),
    };
  }
  if (stopRequested) {
    return {
      statusLabel: "请求停止中",
      dotClass: "bg-warning",
      badgeTone: "warning",
      activityText: member.activity || "请求停止中…",
    };
  }
  if (active && member.delegateState === "queued") {
    return { statusLabel: "排队中", dotClass: "bg-warning", badgeTone: "warning", activityText: member.activity || "排队中" };
  }
  if (working) {
    return {
      statusLabel: "运行中",
      dotClass: "bg-accent",
      badgeTone: "accent",
      activityText: member.activity || "运行中",
    };
  }
  return {
    statusLabel: fallbackStatusLabel,
    dotClass: "bg-success",
    badgeTone: "success",
    activityText: member.activity || fallbackStatusLabel,
  };
}

export function getPreservedDirtyWorktrees(snapshot: SwarmSnapshot): string[] {
  const raw = (snapshot as SwarmSnapshot & { preservedDirtyWorktrees?: unknown }).preservedDirtyWorktrees;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function detectSwarmBriefPost(
  post: SwarmBoardPost,
  members?: readonly SwarmMemberSnapshot[],
): { isBrief: boolean; targetMember: string | null; preview: string } {
  const rawKind = (post as SwarmBoardPost & { kind?: unknown }).kind;
  const explicitBrief = typeof rawKind === "string" && rawKind.trim().toLowerCase() === "brief";
  const trimmed = post.text.trim();
  const firstLine = trimmed.split("\n")[0]?.trim() ?? "";
  const firstMentionMatch = /^@([A-Za-z0-9][A-Za-z0-9._-]{0,63})\b/.exec(firstLine);
  const firstTarget = firstMentionMatch?.[1] && firstMentionMatch[1].toLowerCase() !== "all" ? firstMentionMatch[1] : null;
  const agentLower = post.agent.trim().toLowerCase();
  const authorMember = members?.find((m) => m.name.toLowerCase() === agentLower);
  const isCoordinator = agentLower === "coordinator" || authorMember?.role === "coordinator";
  const heuristicBrief =
    !explicitBrief &&
    isCoordinator &&
    trimmed.length > 280 &&
    Boolean(firstTarget) &&
    classifySwarmPost(post) === null;
  if (!explicitBrief && !heuristicBrief) {
    return { isBrief: false, targetMember: null, preview: "" };
  }
  const targetMember = firstTarget ?? post.mentions.find((m) => m.toLowerCase() !== "all") ?? null;
  const previewSource = trimmed
    .replace(/^@[A-Za-z0-9][A-Za-z0-9._-]{0,63}\s*/, "")
    .replace(/[#*`>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const preview = previewSource.length > 76 ? `${previewSource.slice(0, 75)}…` : previewSource;
  return { isBrief: true, targetMember, preview };
}

export function detectSwarmP2PHandoff(
  post: SwarmBoardPost,
  members?: readonly SwarmMemberSnapshot[],
): { from: string; to: string; crossWorker: boolean } | null {
  const fromLower = post.agent.trim().toLowerCase();
  if (!fromLower || fromLower.startsWith("user:") || fromLower === "gateway-monitor" || /^monitor(?:-\d+)?$/.test(fromLower)) {
    return null;
  }
  const sem = classifySwarmPost(post);
  if (sem?.kind === "control_kill" || sem?.kind === "stall") return null;
  if (detectSwarmBriefPost(post, members).isBrief) return null;
  const target = post.mentions.find((m) => {
    const ml = m.toLowerCase();
    return ml !== "all" && ml !== fromLower;
  });
  if (!target) return null;
  const fromRole = members?.find((m) => m.name.toLowerCase() === fromLower)?.role;
  const toRole = members?.find((m) => m.name.toLowerCase() === target.toLowerCase())?.role;
  const fromCoord = fromLower === "coordinator" || fromRole === "coordinator";
  const toCoord = target.toLowerCase() === "coordinator" || toRole === "coordinator";
  if (fromCoord) return null;
  return { from: post.agent, to: target, crossWorker: !toCoord };
}
