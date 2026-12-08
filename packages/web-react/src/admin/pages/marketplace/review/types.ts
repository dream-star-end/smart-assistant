import { isMarketplaceCategoryId } from "@openclaude/protocol/marketplaceTaxonomy";
import { benchmarkSuspect } from "../../../../lib/marketplace";
import type { MarketplaceKind, MarketplacePending } from "../../../../lib/types";
import { friendlyRiskFlags } from "../../../../lib/riskFlags";

export type ReviewKindFilter = "all" | "skill" | "agent" | "connector";
export type ReviewRiskFilter = "all" | "ai-clean" | "needs-attention";
export type ReviewDetailTab = "overview" | "content" | "security";

export const EVALS_HINT = "附带 evals/ 评测用例（发布者提供，未复跑验证）";

export const QUICK_REJECT_REASONS: ReadonlyArray<{ label: string; text: string }> = [
  {
    label: "说明/场景不具体",
    text: "能力简介或适用场景不够具体，请补充清晰的触发条件与真实使用场景后重新提交。",
  },
  {
    label: "正文过短或缺少步骤",
    text: "技能正文或专家人设过于简略，缺少可执行的工作步骤与输出约束，请完善后重试。",
  },
  {
    label: "存在敏感或安全风险",
    text: "内容包含内网地址、敏感凭证或风险指令，请排查移除后重新提交。",
  },
  {
    label: "分类不匹配",
    text: "当前所选分类与实际能力定位不符，请调整为最贴合的分类后再提交。",
  },
  {
    label: "插件声明不完整",
    text: "插件的固定域名白名单（apiOrigins）或动作读写声明不完整，请核对技术声明与安全决策后重试。",
  },
];

export function benchmarkSuspectHint(b: {
  withPassRate: number;
  withoutPassRate: number;
  cases: number;
}) {
  return `自报实测 ${Math.round(b.withoutPassRate * 100)}%→${Math.round(b.withPassRate * 100)}%（${b.cases} 用例）：增益≤0 或通过率<50%。发布者提供·未经平台验证`;
}

export function humanMetaMissing(r: MarketplacePending): boolean {
  return !isMarketplaceCategoryId(r.category) || !(r.useCases && r.useCases.length > 0);
}

export function waitedDays(createdAt: string): number {
  const t = new Date(createdAt).getTime();
  if (Number.isNaN(t)) return 0;
  return Math.max(0, Math.floor((Date.now() - t) / 86_400_000));
}

export function kindLabel(kind: MarketplaceKind): string {
  if (kind === "agent") return "专家";
  if (kind === "connector") return "插件";
  return "技能";
}

export function needsAttention(r: MarketplacePending): boolean {
  return (
    r.kind === "connector" ||
    (r.riskFlags?.length ?? 0) > 0 ||
    Boolean(r.aiNote?.trim()) ||
    benchmarkSuspect(r.benchmark) ||
    humanMetaMissing(r)
  );
}

export type QueueStatusChip = {
  label: string;
  tone: "success" | "warning" | "danger" | "info";
};

/**
 * 左侧待审队列单一高辨识度状态胶囊：避免一行堆 5-6 枚徽章造成视觉轰炸。
 */
export function queueStatusChip(
  r: MarketplacePending,
  connectorVerified: ReadonlySet<string>,
): QueueStatusChip {
  const flags = friendlyRiskFlags(r.riskFlags);
  if (flags.some((f) => f.tone === "danger")) {
    return { label: `${flags.length} 项高危风险`, tone: "danger" };
  }
  if (r.kind === "connector" && !connectorVerified.has(r.versionId)) {
    return { label: "需功能验收", tone: "warning" };
  }
  if (flags.length > 0) {
    return { label: `${flags.length} 项风险提示`, tone: "warning" };
  }
  if (r.aiNote?.trim()) {
    return { label: "需重点核查", tone: "warning" };
  }
  if (benchmarkSuspect(r.benchmark) || humanMetaMissing(r)) {
    return { label: "信息待核对", tone: "warning" };
  }
  return { label: "AI 建议通过", tone: "success" };
}
