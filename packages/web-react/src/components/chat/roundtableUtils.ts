import type {
  RoundtableHandoffPayload,
  RoundtableJudgeVerdict,
  RoundtablePostTag,
  RoundtableStage,
  SwarmBoardPost,
  SwarmMemberSnapshot,
  SwarmSnapshot,
} from "@openclaude/protocol/browser";
import type { PublicModel } from "../../lib/types";
import { isAntigravityModelForUi } from "../../lib/chat/swarmDetect";
import { formatCredits } from "../../lib/utils";

/** 平台统一换算口径：1 USD = 6.7905 CNY（protocol computeCost），¥1 = 100 积分。 */
const ROUNDTABLE_CREDITS_PER_USD = 679.05;

export const ROUNDTABLE_STAGE_STEPS: readonly {
  stage: RoundtableStage;
  label: string;
  shortLabel: string;
}[] = [
  { stage: "planning", label: "摸排组局", shortLabel: "摸排" },
  { stage: "opening", label: "独立盲投", shortLabel: "盲投" },
  { stage: "cross_exam", label: "交锋辩论", shortLabel: "交锋" },
  { stage: "judging", label: "圆桌主持", shortLabel: "主持" },
  { stage: "paused_for_user", label: "待你拍板", shortLabel: "拍板" },
  { stage: "concluded", label: "已决议", shortLabel: "决议" },
];

export function isRoundtableSnapshot(snapshot: SwarmSnapshot | null | undefined): boolean {
  return snapshot?.boardMode === "roundtable";
}

export function roundtableStageMeta(stage?: RoundtableStage, developerMode = false): {
  stage: RoundtableStage;
  label: string;
  tone: "accent" | "success" | "warning" | "neutral";
  index: number;
  isLive: boolean;
  isPaused: boolean;
  isConcluded: boolean;
} {
  const effective: RoundtableStage = stage ?? "opening";
  switch (effective) {
    case "planning":
      return {
        stage: "planning",
        label: "摸排组局",
        tone: "accent",
        index: 0,
        isLive: true,
        isPaused: false,
        isConcluded: false,
      };
    case "opening":
      return {
        stage: "opening",
        label: "独立盲投",
        tone: "accent",
        index: 1,
        isLive: true,
        isPaused: false,
        isConcluded: false,
      };
    case "cross_exam":
      return {
        stage: "cross_exam",
        label: "交锋辩论",
        tone: "accent",
        index: 2,
        isLive: true,
        isPaused: false,
        isConcluded: false,
      };
    case "judging":
      return {
        stage: "judging",
        label: developerMode ? "Carbon 裁判" : "圆桌主持",
        tone: "accent",
        index: 3,
        isLive: true,
        isPaused: false,
        isConcluded: false,
      };
    case "paused_for_user":
      return {
        stage: "paused_for_user",
        label: "待你拍板",
        tone: "warning",
        index: 4,
        isLive: false,
        isPaused: true,
        isConcluded: false,
      };
    case "concluded":
      return {
        stage: "concluded",
        label: "已决议",
        tone: "success",
        index: 5,
        isLive: false,
        isPaused: false,
        isConcluded: true,
      };
  }
}

export function roundtableVerdictMeta(verdict?: RoundtableJudgeVerdict): {
  label: string;
  tone: "success" | "accent" | "warning";
} | null {
  switch (verdict) {
    case "CONVERGED":
      return { label: "裁决：已收敛结案", tone: "success" };
    case "CONTINUE_FOCUSED":
      return { label: "裁决：聚焦下轮交锋", tone: "accent" };
    case "NEED_USER_DECISION":
      return { label: "裁决：等待主席拍板", tone: "warning" };
    default:
      return null;
  }
}

export function roundtablePostTagMeta(tag?: RoundtablePostTag): {
  label: string;
  className: string;
} | null {
  switch (tag) {
    case "briefing":
      return { label: "摸排简报", className: "border-accent/30 bg-accent-soft/80 text-accent" };
    case "position":
      return { label: "立论", className: "border-border-strong bg-hover text-fg" };
    case "challenge":
      return { label: "质疑", className: "border-warning/30 bg-warning-soft text-warning" };
    case "support":
      return { label: "补充", className: "border-border bg-surface text-muted" };
    case "synthesis":
      return { label: "综合", className: "border-success/30 bg-success-soft text-success" };
    case "judge":
      return { label: "裁判", className: "border-accent/30 bg-accent-soft text-accent" };
    case "user":
      return { label: "主席", className: "border-fg/20 bg-fg/[0.08] font-semibold text-fg" };
    default:
      return null;
  }
}

export function formatRoundtableEffortLabel(effort?: string): string | null {
  switch (effort?.trim().toLowerCase()) {
    case "low":
      return "轻量";
    case "medium":
      return "中等";
    case "high":
      return "深度";
    case "xhigh":
      return "极深";
    default:
      return null;
  }
}

export function formatRoundtableCostUsd(
  costUsd?: number,
  opts?: { developerMode?: boolean },
): string {
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd <= 0) return "";
  const usdText =
    costUsd < 0.001 ? "<$0.001" : costUsd < 0.1 ? `$${costUsd.toFixed(3)}` : `$${costUsd.toFixed(2)}`;
  const estCredits = Math.max(1, Math.round(costUsd * ROUNDTABLE_CREDITS_PER_USD));
  const creditsText = `约 ${formatCredits(String(estCredits))} 积分`;
  return opts?.developerMode ? `${creditsText} (${usdText})` : creditsText;
}

export function roundtableMemberDisplayName(member: SwarmMemberSnapshot): string {
  const dn = member.displayName?.trim();
  return dn || member.name;
}

export function roundtablePostSpeakerName(
  agent: string,
  member?: SwarmMemberSnapshot,
  tag?: RoundtablePostTag,
  developerMode = false,
): string {
  const lower = agent.trim().toLowerCase();
  if (tag === "user" || lower === "user") return "主席";
  if (tag === "briefing" || lower === "chair-planner") return "主模型组局";
  if (tag === "judge" || lower === "carbon-judge" || lower.includes("judge")) {
    return member?.displayName?.trim() || (developerMode ? "Carbon 裁判" : "圆桌主持人");
  }
  if (member) return roundtableMemberDisplayName(member);
  return agent;
}

export type RoundtableRoundGroup = {
  round: number;
  cycle: number;
  posts: SwarmBoardPost[];
};

export function groupRoundtablePostsByRound(
  posts: readonly SwarmBoardPost[],
): RoundtableRoundGroup[] {
  const groups = new Map<number, RoundtableRoundGroup>();
  for (const post of posts) {
    const round = typeof post.round === "number" && post.round >= 0 ? post.round : 1;
    const cycle = typeof post.cycle === "number" && post.cycle > 0 ? post.cycle : 1;
    const existing = groups.get(round);
    if (existing) {
      existing.posts.push(post);
    } else {
      groups.set(round, { round, cycle, posts: [post] });
    }
  }
  return Array.from(groups.values()).sort((a, b) => a.round - b.round);
}

export function buildRoundtableHandoffPayload(
  snapshot: SwarmSnapshot,
  targetMode: "swarm" | "solo",
): RoundtableHandoffPayload | null {
  if (!isRoundtableSnapshot(snapshot)) return null;
  const meta = snapshot.roundtable;
  const roundtableId = (meta?.roundtableId || snapshot.swarmId || "").trim();
  if (!roundtableId) return null;
  const title = (meta?.resolutionTitle || meta?.whiteboard?.topic || snapshot.title || "圆桌决议").trim();
  const resolutionPath = (meta?.resolutionPath || `roundtable/resolution-${roundtableId}.md`).trim();
  const transcriptPath = meta?.transcriptPath?.trim() || undefined;
  const summary = (meta?.resolutionSummary || meta?.whiteboard?.summary || "").trim() || undefined;
  return {
    roundtableId,
    title: title.slice(0, 240),
    resolutionPath: resolutionPath.slice(0, 512),
    ...(transcriptPath ? { transcriptPath: transcriptPath.slice(0, 512) } : {}),
    ...(summary ? { summary: summary.slice(0, 2400) } : {}),
    targetMode,
  };
}

export function buildRoundtableHandoffDraftText(handoff: RoundtableHandoffPayload): string {
  if (handoff.targetMode === "swarm") {
    return `请基于圆桌决议「${handoff.title}」启动蜂群并行执行，合理分工并逐项验证交付。`;
  }
  return `请基于圆桌决议「${handoff.title}」按单兵模式推进实施并验证交付。`;
}

export function publicModelDisplayName(model: PublicModel): string {
  return typeof model.display_name === "string" && model.display_name.trim()
    ? model.display_name.trim()
    : model.id;
}

export function pickPreferredAntigravityModel(
  models: readonly PublicModel[],
): PublicModel | null {
  const antigravityModels = models.filter((m) => isAntigravityModelForUi(m.id, models));
  if (antigravityModels.length === 0) return null;
  const exactNeon = antigravityModels.find(
    (m) => m.id === "antigravity-gemini-4-neon" || m.id === "antigravity-gemini-4-neon-remote",
  );
  if (exactNeon) return exactNeon;
  const anyNeon = antigravityModels.find((m) => /gemini-4-neon/i.test(m.id));
  if (anyNeon) return anyNeon;
  const exactCarbon = antigravityModels.find(
    (m) => m.id === "antigravity-gemini-4-carbon" || m.id === "antigravity-gemini-4-carbon-remote",
  );
  if (exactCarbon) return exactCarbon;
  const anyCarbon = antigravityModels.find((m) => /gemini-4-carbon/i.test(m.id));
  if (anyCarbon) return anyCarbon;
  return antigravityModels[0] ?? null;
}

export function buildRoundtableTicketMarkdown(snapshot: SwarmSnapshot): {
  title: string;
  body: string;
} {
  const meta = snapshot.roundtable;
  const wb = meta?.whiteboard;
  const title = (meta?.resolutionTitle || wb?.topic || snapshot.title || "圆桌决议待办").trim();
  const lines: string[] = [];
  const summary = (meta?.resolutionSummary || wb?.summary || "").trim();
  if (summary) {
    lines.push("## 决议摘要", summary, "");
  }
  if (wb?.consensus?.length) {
    lines.push("## 已达共识", ...wb.consensus.map((c) => `- ${c}`), "");
  }
  if (wb?.conflicts?.length) {
    lines.push("## 核心分歧");
    for (const item of wb.conflicts) {
      const stances = item.positions.map((p) => `${p.member}: ${p.stance}`).join(" / ");
      lines.push(`- **${item.topic}** (${item.status === "resolved" ? "已收敛" : "待讨论"}): ${stances}`);
    }
    lines.push("");
  }
  if (wb?.decisionsNeeded?.length) {
    lines.push("## 待拍板事项", ...wb.decisionsNeeded.map((d) => `- ${d}`), "");
  }
  if (meta?.resolutionPath) {
    lines.push(`决议文件：\`${meta.resolutionPath}\``);
  }
  if (meta?.transcriptPath) {
    lines.push(`完整记录：\`${meta.transcriptPath}\``);
  }
  return {
    title: title.slice(0, 160),
    body: lines.join("\n").trim() || `来自圆桌讨论「${title}」的结案待办。`,
  };
}
