import {
  type ExpertTeamPayload,
  sanitizeExpertTeamPayload,
} from "@openclaude/protocol/browser";

export type ExpertCategoryId =
  | "coding-dev"
  | "research-academic"
  | "office-docs"
  | "daily-tools";

export type ExpertAccentTone =
  | "emerald"
  | "sky"
  | "indigo"
  | "amber"
  | "violet"
  | "rose"
  | "teal";

export interface ExpertDisplayMeta {
  slug: string;
  displayName: string;
  nickname: string;
  avatarUrl: string;
  category: ExpertCategoryId;
  tagline: string;
  description: string;
  capabilities: readonly string[];
  samplePrompts: readonly string[];
  fallbackGradient: string;
  accentTone: ExpertAccentTone;
}

export interface ExpertTeamPreset {
  id: string;
  name: string;
  nickname: string;
  avatarUrl: string;
  category: ExpertCategoryId;
  description: string;
  capabilities: readonly string[];
  memberSlugs: readonly string[];
  collabMode: "swarm" | "team";
  samplePrompts: readonly string[];
  systemHint: string;
}

export interface ExpertScenarioCollection {
  id: string;
  title: string;
  subtitle: string;
  backdropUrl: string;
  themeClass: string;
  itemSlugs: readonly string[];
}

export interface ExpertCategoryMeta {
  id: ExpertCategoryId;
  label: string;
  description: string;
}

export const EXPERT_CATEGORIES: readonly ExpertCategoryMeta[] = [
  {
    id: "research-academic",
    label: "科研学术",
    description: "文献检索、论文精读与方法验证",
  },
  {
    id: "coding-dev",
    label: "软件研发",
    description: "代码实现、架构拆解与质量审计",
  },
  {
    id: "office-docs",
    label: "效率办公",
    description: "周报公文、汇报 PPT 与数据整理",
  },
  {
    id: "daily-tools",
    label: "日常全能",
    description: "事务统筹、头脑风暴与多场景协作",
  },
];

const FALLBACK_GRADIENTS: Record<ExpertAccentTone, string> = {
  emerald: "linear-gradient(135deg, hsl(156 54% 44%), hsl(172 58% 36%))",
  sky: "linear-gradient(135deg, hsl(204 78% 48%), hsl(220 72% 46%))",
  indigo: "linear-gradient(135deg, hsl(234 66% 54%), hsl(256 62% 52%))",
  amber: "linear-gradient(135deg, hsl(34 86% 50%), hsl(20 80% 46%))",
  violet: "linear-gradient(135deg, hsl(268 62% 56%), hsl(290 54% 48%))",
  rose: "linear-gradient(135deg, hsl(348 74% 54%), hsl(10 74% 52%))",
  teal: "linear-gradient(135deg, hsl(178 60% 40%), hsl(196 68% 42%))",
};

const TONE_CYCLE: readonly ExpertAccentTone[] = [
  "indigo",
  "sky",
  "emerald",
  "amber",
  "violet",
  "rose",
  "teal",
];

/**
 * Pure display metadata enhancement layer for platform-seeded experts
 * (avatars, taglines, capability tags, sample prompts).
 *
 * Authoritative availability MUST come from `/api/marketplace/my-agents` and
 * `/api/agents`; never synthesize installed experts from this catalog alone.
 */
export const EXPERT_CATALOG: readonly ExpertDisplayMeta[] = [
  {
    slug: "main",
    displayName: "全能助手",
    nickname: "全能搭档",
    avatarUrl: "/assets/experts/main.webp",
    category: "daily-tools",
    tagline: "通用全能协作伙伴，随时应对写作、分析、编程与日常决策",
    description:
      "内置全套常用工具与多模态理解能力，既能快速处理日常问答与文档整理，也能按需调动各类技能完成复杂交付。",
    capabilities: ["多场景协作", "任务拆解", "文档整理", "工具编排"],
    samplePrompts: [
      "把这段零散记录整理成结构化表格，标出负责人、截止日期和待确认事项",
      "帮我起草一封简洁得体的项目延期同步邮件，说明原因、影响和新的排期",
      "我要在周末完成一次 20 分钟的产品分享，帮我搭出清晰的大纲和开场话术",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.emerald,
    accentTone: "emerald",
  },
  {
    slug: "coding-assistant",
    displayName: "编程专家",
    nickname: "代码匠",
    avatarUrl: "/assets/experts/coding-assistant.webp",
    category: "coding-dev",
    tagline: "端到端工程研发专家，读懂代码库、定位根因并验证交付",
    description:
      "擅长阅读大型仓库上下文、设计稳健改动方案、编写高质量实现与单元测试，并跑通构建和断言验证，确保代码开箱可用。",
    capabilities: ["代码实现", "根因调试", "单元测试", "架构重构"],
    samplePrompts: [
      "帮我读懂这个仓库的目录结构和核心数据流，指出实现新功能应该从哪里改",
      "这段报错只在并发场景偶现，帮我分析根因、构造最小复现用例并彻底修复",
      "给这个核心模块补齐边界条件和异常路径的单元测试，并确保全部通过",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.indigo,
    accentTone: "indigo",
  },
  {
    slug: "research-assistant",
    displayName: "科研专家",
    nickname: "学术通",
    avatarUrl: "/assets/experts/research-assistant.webp",
    category: "research-academic",
    tagline: "一站式科研文献专家，多源检索、精读拆解且全程引用可溯源",
    description:
      "覆盖选题澄清、多源学术检索、论文精读、方法学批判与综述写作全流程，坚持证据分级与引用接地，杜绝无出处臆造。",
    capabilities: ["文献检索", "论文精读", "综述写作", "引用溯源"],
    samplePrompts: [
      "帮我检索这个研究方向近三年的代表性文献，并整理成可溯源的综述提纲",
      "把这篇论文的研究假设、实验设计、核心结论和主要局限逐条拆清楚",
      "帮我把宽泛的研究想法收敛成 2 到 3 个可验证的实验假设与评估指标",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.sky,
    accentTone: "sky",
  },
  {
    slug: "office-assistant",
    displayName: "办公专家",
    nickname: "效率官",
    avatarUrl: "/assets/experts/office-assistant.webp",
    category: "office-docs",
    tagline: "端到端文档交付专家，搞定周报方案、汇报 PPT 与表格分析",
    description:
      "专注职场高频文档与数据处理，从读取会议纪要和原始表格到产出排版精致的 Word、PPT、Excel 与 PDF 成品一步到位。",
    capabilities: ["公文周报", "汇报 PPT", "表格分析", "会议纪要"],
    samplePrompts: [
      "把下面这批本周进展要点整理成一份条理清晰的周报，并输出可下载文档",
      "根据这段会议记录提炼核心结论、行动项、责任人和时间节点",
      "帮我规划一份 10 页的季度业务复盘 PPT 大纲，每页给出标题和图表建议",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.amber,
    accentTone: "amber",
  },
  {
    slug: "general-assistant",
    displayName: "通用专家",
    nickname: "灵感手",
    avatarUrl: "/assets/experts/general-assistant.webp",
    category: "daily-tools",
    tagline: "轻快敏锐的思考搭档，擅长信息提炼、方案构思与表达润色",
    description:
      "面向跨领域日常协作与内容构思，擅长把模糊想法快速梳理成可执行清单、多角度对比选项，并润色出自然流畅的中文表达。",
    capabilities: ["灵感发散", "要点提炼", "文案润色", "方案对比"],
    samplePrompts: [
      "帮我把这个初步想法拆成可落地的三阶段行动清单，并标出最关键的风险点",
      "把下面两份材料的核心差异总结成一页决策备忘录，方便团队快速拍板",
      "帮我把这段产品介绍改写得更口语、有画面感，分别给三个不同风格版本",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.teal,
    accentTone: "teal",
  },
];

export const EXPERT_TEAMS: readonly ExpertTeamPreset[] = [
  {
    id: "team-research",
    name: "科研论文精读团",
    nickname: "学术智囊团",
    avatarUrl: "/assets/experts/team-research.webp",
    category: "research-academic",
    description:
      "由科研专家牵头，联动通用专家与办公专家分工检索、精读对比并产出结构化文献综述与可交付报告。",
    capabilities: ["并行检索", "交叉核验", "综述成稿", "专家团协作"],
    memberSlugs: ["research-assistant", "general-assistant", "office-assistant"],
    collabMode: "swarm",
    samplePrompts: [
      "围绕「大模型推理加速」近两年顶会论文，分工检索、精读方法并输出带溯源引用的对比综述",
      "帮我深度拆解这两篇核心论文的实验差异，同时核验它们的统计显著性与结论边界",
      "针对我的开题方向，并行梳理国内外研究现状、技术瓶颈和 3 个可落地的创新切入点",
    ],
    systemHint:
      "启用「科研论文精读团」协作：由科研专家统筹文献检索、证据分级与方法学批判，委派通用专家提炼观点差异与结构大纲，委派办公专家整理最终可交付文档与表格。",
  },
  {
    id: "team-engineering",
    name: "全栈研发攻坚团",
    nickname: "工程突击队",
    avatarUrl: "/assets/experts/team-engineering.webp",
    category: "coding-dev",
    description:
      "编程专家领衔，协同通用专家与全能助手分工拆解需求、推进代码实现与边界验证，确保复杂需求一次交付到位。",
    capabilities: ["并行研发", "方案拆解", "上线把关", "专家团协作"],
    memberSlugs: ["coding-assistant", "general-assistant", "main"],
    collabMode: "swarm",
    samplePrompts: [
      "帮我端到端交付这个跨前后端的新功能：先摸清现有架构，再分工实现并通过审查与测试",
      "定位这个线上性能瓶颈，探索调用链、给出优化实现，并独立验证无回归风险",
      "帮我对这个老旧模块做渐进式重构：拆分职责、补齐测试，并逐项做上线前审查",
    ],
    systemHint:
      "启用「全栈研发攻坚团」协作：由编程专家牵头分析代码上下文、负责精确实现与测试验证，按需委派通用专家梳理设计方案与边界清单，交付前执行严格复核。",
  },
  {
    id: "team-office",
    name: "商业研报办公团",
    nickname: "商策精锐组",
    avatarUrl: "/assets/experts/team-office.webp",
    category: "office-docs",
    description:
      "办公专家联手科研专家与通用专家组队协作，从资料搜集、行业洞察到数据图表与高管汇报 PPT/Word 成品一站式交付。",
    capabilities: ["行业洞察", "研报撰写", "PPT 成品", "团队协作"],
    memberSlugs: ["office-assistant", "research-assistant", "general-assistant"],
    collabMode: "team",
    samplePrompts: [
      "帮我做一份面向管理层的 AI 办公工具行业研报，同步产出 Word 报告和 12 页汇报 PPT",
      "把这份季度经营数据和客户访谈汇总成复盘简报，提炼关键洞察与下季度动作清单",
      "围绕新品发布筹备全套对外材料：核心卖点梳理、新闻通稿与内部宣讲提纲",
    ],
    systemHint:
      "启用「商业研报办公团」团队协作：由办公专家统筹最终文档、表格与 PPT 成品交付，按需委派科研专家完成事实与数据核查、通用专家打磨叙事结构与表达。",
  },
  {
    id: "team-review",
    name: "代码质量审计团",
    nickname: "质检双雄",
    avatarUrl: "/assets/experts/team-review.webp",
    category: "coding-dev",
    description:
      "编程专家领衔、通用专家协同复核：深挖安全、并发与边界缺陷，按严重度分级输出修复补丁并补齐回归测试。",
    capabilities: ["深度审计", "漏洞拦截", "回归测试", "团队协作"],
    memberSlugs: ["coding-assistant", "general-assistant"],
    collabMode: "team",
    samplePrompts: [
      "对当前分支的 PR 做一轮严格代码审计，标出所有阻断级问题并直接给出修复补丁与测试",
      "全面体检认证与权限模块，找出潜在越权路径并补齐对应的自动化安全测试",
      "审阅这段高频核心逻辑的并发安全性与内存开销，完成优化并给出压测验证",
    ],
    systemHint:
      "启用「代码质量审计团」团队协作：由编程专家领衔逐项排查安全、并发与边界缺陷并落地最小修复与测试，委派通用专家交叉梳理风险分级与验收清单，必要时发起独立审查。",
  },
];

export const EXPERT_SCENARIOS: readonly ExpertScenarioCollection[] = [
  {
    id: "scene-research",
    title: "科研学术",
    subtitle: "文献检索、论文精读与严谨溯源",
    backdropUrl: "/assets/experts/scene-research.webp",
    themeClass: "expert-scene--research",
    itemSlugs: ["research-assistant", "general-assistant", "team:team-research"],
  },
  {
    id: "scene-coding",
    title: "软件工程",
    subtitle: "源码理解、功能研发与代码审计",
    backdropUrl: "/assets/experts/scene-coding.webp",
    themeClass: "expert-scene--coding",
    itemSlugs: ["coding-assistant", "team:team-engineering", "team:team-review"],
  },
  {
    id: "scene-office",
    title: "效率办公",
    subtitle: "周报方案、汇报 PPT 与商业研报",
    backdropUrl: "/assets/experts/scene-office.webp",
    themeClass: "expert-scene--office",
    itemSlugs: ["office-assistant", "general-assistant", "team:team-office"],
  },
  {
    id: "scene-daily",
    title: "日常全能",
    subtitle: "事务统筹、灵感协作与文档交付",
    backdropUrl: "/assets/experts/scene-daily.webp",
    themeClass: "expert-scene--daily",
    itemSlugs: ["main", "general-assistant", "office-assistant"],
  },
];

const CATALOG_MAP = new Map<string, ExpertDisplayMeta>(
  EXPERT_CATALOG.map((item) => [item.slug, item]),
);

const TEAM_MAP = new Map<string, ExpertTeamPreset>(
  EXPERT_TEAMS.map((team) => [team.id, team]),
);

function hashSlug(slug: string): number {
  let hash = 0;
  for (let i = 0; i < slug.length; i += 1) {
    hash = (hash * 31 + slug.charCodeAt(i)) >>> 0;
  }
  return hash;
}

export function normalizeExpertCategory(raw?: string | null): ExpertCategoryId {
  if (!raw) return "daily-tools";
  const value = raw.trim().toLowerCase();
  if (
    value === "coding-dev" ||
    value.includes("code") ||
    value.includes("coding") ||
    value.includes("dev") ||
    value.includes("engineer") ||
    value.includes("编程") ||
    value.includes("研发") ||
    value.includes("代码")
  ) {
    return "coding-dev";
  }
  if (
    value === "research-academic" ||
    value.includes("research") ||
    value.includes("academic") ||
    value.includes("science") ||
    value.includes("paper") ||
    value.includes("科研") ||
    value.includes("学术") ||
    value.includes("文献")
  ) {
    return "research-academic";
  }
  if (
    value === "office-docs" ||
    value.includes("office") ||
    value.includes("doc") ||
    value.includes("business") ||
    value.includes("finance") ||
    value.includes("marketing") ||
    value.includes("办公") ||
    value.includes("文档") ||
    value.includes("商业") ||
    value.includes("效率")
  ) {
    return "office-docs";
  }
  return "daily-tools";
}

export function resolveExpertTeam(idOrRef: string): ExpertTeamPreset | undefined {
  const normalized = idOrRef.replace(/^team:/, "").trim();
  return TEAM_MAP.get(normalized);
}

/**
 * Filter preset expert teams against authoritative available agent slugs:
 * - Hide any team whose lead expert (`memberSlugs[0]`) is unavailable (e.g. research disabled).
 * - Strip unavailable non-lead members so team cards never advertise unseeded/gated agents.
 */
export function resolveAvailableExpertTeams(
  availableSlugs: ReadonlySet<string>,
): ExpertTeamPreset[] {
  const out: ExpertTeamPreset[] = [];
  for (const team of EXPERT_TEAMS) {
    const leadSlug = team.memberSlugs[0];
    if (!leadSlug || !availableSlugs.has(leadSlug)) continue;
    const filteredMembers = team.memberSlugs.filter((slug) => availableSlugs.has(slug));
    if (filteredMembers.length === 0) continue;
    out.push({
      ...team,
      memberSlugs: filteredMembers,
    });
  }
  return out;
}

/** Build the sanitized wire payload for an active expert team turn. */
export function buildExpertTeamWirePayload(
  team: ExpertTeamPreset,
  leadAgentId?: string,
): ExpertTeamPayload | undefined {
  return sanitizeExpertTeamPayload({
    id: team.id,
    name: team.name,
    leadAgentId: leadAgentId?.trim() || team.memberSlugs[0],
    memberSlugs: [...team.memberSlugs],
    collabMode: team.collabMode,
    systemHint: team.systemHint,
  });
}

export function resolveExpertAvatarUrl(slug: string): string {
  const raw = slug.trim();
  if (!raw) return "";
  const normalized = raw.replace(/^team:/, "");
  const knownExpert = CATALOG_MAP.get(normalized);
  if (knownExpert) return knownExpert.avatarUrl;
  const knownTeam = TEAM_MAP.get(normalized);
  if (knownTeam) return knownTeam.avatarUrl;
  return "";
}

function deriveTagline(description?: string): string {
  const trimmed = (description ?? "").trim();
  if (!trimmed) return "社区创作者发布的专属领域专家";
  const split = trimmed.split(/[。！？\n]/)[0]?.trim() ?? trimmed;
  return split.length > 48 ? `${split.slice(0, 48)}…` : split;
}

export function resolveExpertMeta(
  slug: string,
  fallback?: Partial<
    Pick<
      ExpertDisplayMeta,
      | "displayName"
      | "nickname"
      | "avatarUrl"
      | "category"
      | "tagline"
      | "description"
      | "capabilities"
      | "samplePrompts"
    >
  >,
): ExpertDisplayMeta {
  const trimmed = slug.trim();
  const normalized = trimmed.replace(/^team:/, "");
  const known = CATALOG_MAP.get(normalized);
  if (known) {
    return known;
  }

  const team = TEAM_MAP.get(normalized);
  if (team) {
    return {
      slug: team.id,
      displayName: team.name,
      nickname: team.nickname,
      avatarUrl: team.avatarUrl,
      category: team.category,
      tagline: deriveTagline(team.description),
      description: team.description,
      capabilities: team.capabilities,
      samplePrompts: team.samplePrompts,
      fallbackGradient: FALLBACK_GRADIENTS.indigo,
      accentTone: "indigo",
    };
  }

  const tone = TONE_CYCLE[hashSlug(normalized || "expert") % TONE_CYCLE.length];
  const displayName = fallback?.displayName?.trim() || normalized || "专属专家";
  const description =
    fallback?.description?.trim() ||
    "社区创作者发布的专属领域专家，可在对话中随时召唤协作，处理垂直场景任务。";
  const capabilities =
    fallback?.capabilities && fallback.capabilities.length > 0
      ? fallback.capabilities
      : ["垂直专长", "场景协作"];
  const samplePrompts =
    fallback?.samplePrompts && fallback.samplePrompts.length > 0
      ? fallback.samplePrompts
      : [
          `请先介绍一下你作为「${displayName}」最擅长的 3 类任务，以及怎么配合你效率最高`,
          `我手头有一个新需求，请你按「${displayName}」的专业流程先帮我拆解关键步骤`,
          "帮我检查下面这份材料的思路是否完整，并给出可直接落地的改进建议",
        ];

  return {
    slug: normalized || "custom-expert",
    displayName,
    nickname: fallback?.nickname?.trim() || "社区专家",
    avatarUrl: fallback?.avatarUrl?.trim() || "",
    category: normalizeExpertCategory(fallback?.category),
    tagline: fallback?.tagline?.trim() || deriveTagline(description),
    description,
    capabilities,
    samplePrompts,
    fallbackGradient: FALLBACK_GRADIENTS[tone],
    accentTone: tone,
  };
}
