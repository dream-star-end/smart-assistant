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
  {
    slug: "auditor",
    displayName: "审查专家",
    nickname: "火眼眼",
    avatarUrl: "/assets/experts/auditor.webp",
    category: "coding-dev",
    tagline: "以鹰眼标准审查代码与方案，在缺陷到达生产前精准拦截",
    description:
      "专注安全漏洞、并发竞态、边界退化、架构越界与逻辑漏洞审查，按严重度分级输出可验证的复现路径与最小修复建议。",
    capabilities: ["代码审查", "质量把关", "安全体检", "边界核验"],
    samplePrompts: [
      "帮我逐文件审查这次改动，重点排查权限绕过、空指针、竞态和性能回退",
      "对照这份接口设计文档，检查是否存在向后不兼容变更或遗漏的异常分支",
      "帮我给上线前的核心支付链路做一轮风险清点，按 P0/P1/P2 给出核查清单",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.rose,
    accentTone: "rose",
  },
  {
    slug: "explorer",
    displayName: "探索专家",
    nickname: "探索者",
    avatarUrl: "/assets/experts/explorer.webp",
    category: "research-academic",
    tagline: "高速信息侦察与代码探索专家，先查明真相再做关键决策",
    description:
      "擅长在庞大代码库与多源公开资料中快速定位关键线索、绘制依赖关系图谱、交叉核验事实来源，为后续执行扫清盲区。",
    capabilities: ["情报调研", "源码定位", "竞品拆解", "脉络梳理"],
    samplePrompts: [
      "帮我快速摸清这个系统的核心调用链路，列出关键入口文件和数据流向",
      "调研市面上 5 款同类产品在定价和核心体验上的差异，整理成对比矩阵",
      "沿着这个配置项在仓库里全量追踪它的默认值、覆盖来源和所有消费点",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.violet,
    accentTone: "violet",
  },
  {
    slug: "personal-butler",
    displayName: "个人管家",
    nickname: "大总管",
    avatarUrl: "/assets/experts/personal-butler.webp",
    category: "daily-tools",
    tagline: "贴心细致的个人事务管家，统筹日程、行程、清单与生活决策",
    description:
      "帮你管理日常待办、差旅行程、学习计划与长期习惯追踪，擅长把琐碎事项排程有序，并在关键节点主动提醒取舍。",
    capabilities: ["日程规划", "差旅行程", "清单统筹", "生活参谋"],
    samplePrompts: [
      "帮我规划一次 4 天 3 晚的 Kyoto 自由行，兼顾路线顺畅、美食预订和节奏松弛",
      "把我本周的工作截止项和个人安排排成一份张弛有度的时间块计划表",
      "我要筹备一场 15 人的家庭聚餐，帮我列一份采购清单、预算表和提前准备节奏",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.amber,
    accentTone: "amber",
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
      "由科研专家牵头，联动探索专家与审查专家并行检索、精读原文并交叉核验引用与方法学严谨性，端到端产出高可信研究综述。",
    capabilities: ["并行检索", "交叉核验", "综述成稿", "蜂群协作"],
    memberSlugs: ["research-assistant", "auditor", "explorer"],
    collabMode: "swarm",
    samplePrompts: [
      "围绕「大模型推理加速」近两年顶会论文，分工检索、精读方法并输出带溯源引用的对比综述",
      "帮我深度拆解这两篇核心论文的实验差异，同时核验它们的统计显著性与结论边界",
      "针对我的开题方向，并行梳理国内外研究现状、技术瓶颈和 3 个可落地的创新切入点",
    ],
    systemHint:
      "启用「科研论文精读团」蜂群协作：由科研专家统筹综述结构，探索专家负责多源文献线索扩展，审查专家独立核验方法学假设与引用接地。",
  },
  {
    id: "team-engineering",
    name: "全栈研发攻坚团",
    nickname: "工程突击队",
    avatarUrl: "/assets/experts/team-engineering.webp",
    category: "coding-dev",
    description:
      "编程专家、探索专家与审查专家协同作战：先由探索专家摸清仓库脉络，再并行推进实现与自审，确保复杂需求一次交付到位。",
    capabilities: ["并行研发", "脉络探索", "上线把关", "蜂群协作"],
    memberSlugs: ["coding-assistant", "explorer", "auditor"],
    collabMode: "swarm",
    samplePrompts: [
      "帮我端到端交付这个跨前后端的新功能：先摸清现有架构，再分工实现并通过审查与测试",
      "定位这个线上性能瓶颈，探索调用链、给出优化实现，并独立验证无回归风险",
      "帮我对这个老旧模块做渐进式重构：拆分职责、补齐测试，并逐项做上线前审查",
    ],
    systemHint:
      "启用「全栈研发攻坚团」蜂群协作：探索专家先行绘制代码上下文，编程专家负责精确实现与测试，审查专家对 diff 进行安全与边界复核。",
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
      "启用「商业研报办公团」团队协作：科研专家负责事实与数据核查，通用专家打磨叙事与表达，办公专家统筹最终文档、表格与 PPT 成品交付。",
  },
  {
    id: "team-review",
    name: "代码质量审计团",
    nickname: "质检双雄",
    avatarUrl: "/assets/experts/team-review.webp",
    category: "coding-dev",
    description:
      "审查专家与编程专家双人互审机制：审查专家负责深挖安全、边界与架构隐患，编程专家即时落地最小修复并补齐回归测试。",
    capabilities: ["红蓝互审", "漏洞拦截", "回归测试", "团队协作"],
    memberSlugs: ["auditor", "coding-assistant"],
    collabMode: "team",
    samplePrompts: [
      "对当前分支的 PR 做一轮严格代码审计，标出所有阻断级问题并直接给出修复补丁与测试",
      "全面体检认证与权限模块，找出潜在越权路径并补齐对应的自动化安全测试",
      "审阅这段高频核心逻辑的并发安全性与内存开销，完成优化并给出压测验证",
    ],
    systemHint:
      "启用「代码质量审计团」团队协作：审查专家按严重度列出全部缺陷与复现路径，编程专家负责修复并补齐验证证据。",
  },
];

export const EXPERT_SCENARIOS: readonly ExpertScenarioCollection[] = [
  {
    id: "scene-research",
    title: "科研学术",
    subtitle: "文献检索、论文精读与严谨溯源",
    backdropUrl: "/assets/experts/scene-research.webp",
    themeClass: "expert-scene--research",
    itemSlugs: ["research-assistant", "explorer", "team:team-research"],
  },
  {
    id: "scene-coding",
    title: "软件工程",
    subtitle: "源码理解、功能研发与代码审计",
    backdropUrl: "/assets/experts/scene-coding.webp",
    themeClass: "expert-scene--coding",
    itemSlugs: ["coding-assistant", "auditor", "team:team-engineering"],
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
    subtitle: "事务统筹、灵感协作与质量把关",
    backdropUrl: "/assets/experts/scene-daily.webp",
    themeClass: "expert-scene--daily",
    itemSlugs: ["main", "personal-butler", "team:team-review"],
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
