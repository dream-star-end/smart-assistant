import { type ExpertTeamExecutionMode, SWARM_PLAYBOOK_CATALOG, type SwarmPlaybookCatalogEntry, type SwarmPlaybookId } from "@openclaude/protocol/swarmPlaybookCatalog";
import { type ExpertTeamPayload, sanitizeExpertTeamPayload } from "@openclaude/protocol/expertTeamTypes";

export type { ExpertTeamExecutionMode, SwarmPlaybookId };

export type ExpertCategoryId =
  | "research-academic"
  | "coding-dev"
  | "product-growth"
  | "data-business"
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
  avatarEmoji?: string;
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
  avatarEmoji?: string;
  category: ExpertCategoryId;
  description: string;
  capabilities: readonly string[];
  memberSlugs: readonly string[];
  collabMode: "swarm" | "team";
  executionMode: ExpertTeamExecutionMode;
  playbookId?: SwarmPlaybookId;
  roles?: readonly string[];
  readOnlyRoles?: readonly string[];
  guardrailSummary?: string;
  guardrailBadges?: readonly string[];
  readOnly?: boolean;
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

export const EXPERT_TEAM_EXECUTION_MODE_LABELS: Readonly<
  Record<ExpertTeamExecutionMode, string>
> = Object.freeze({
  swarm_playbook: "并行蜂群",
  council: "圆桌会诊",
  team_crew: "专家协作",
});

export const EXPERT_CATEGORIES: readonly ExpertCategoryMeta[] = [
  {
    id: "research-academic",
    label: "科研学术",
    description: "文献检索、论文精读、受控实验与深度审计",
  },
  {
    id: "coding-dev",
    label: "软件研发",
    description: "代码实现、架构安全审计、自动化 QA 与建站交付",
  },
  {
    id: "product-growth",
    label: "产品与增长",
    description: "需求调研、PRD 策划、SEO 诊断与全渠道发布",
  },
  {
    id: "data-business",
    label: "数据与商业",
    description: "BI 统计分析、实验归因、行业研报与投研建模",
  },
  {
    id: "office-docs",
    label: "效率办公",
    description: "周报公文、汇报 PPT、表格整理与合同合规审阅",
  },
  {
    id: "daily-tools",
    label: "日常与创作",
    description: "事务统筹、圆桌决策、深度写作与知识图谱整理",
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

const PLAYBOOK_CATALOG_MAP = new Map<SwarmPlaybookId, SwarmPlaybookCatalogEntry>(
  SWARM_PLAYBOOK_CATALOG.map((entry) => [entry.id, entry]),
);

function derivePlaybookTeamMeta(playbookId: SwarmPlaybookId): Pick<
  ExpertTeamPreset,
  | "playbookId"
  | "executionMode"
  | "roles"
  | "readOnlyRoles"
  | "guardrailSummary"
  | "guardrailBadges"
  | "readOnly"
> {
  const entry = PLAYBOOK_CATALOG_MAP.get(playbookId);
  if (!entry) {
    throw new Error(`[expertCatalog] unknown SwarmPlaybookId: ${playbookId}`);
  }
  return {
    playbookId: entry.id,
    executionMode: entry.executionMode,
    roles: entry.roles,
    readOnlyRoles: entry.readOnlyRoles,
    guardrailSummary: entry.guardrailSummary,
    guardrailBadges: entry.guardrailBadges,
    readOnly: entry.allWorkersReadOnly,
  };
}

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
  {
    slug: "security-architect",
    displayName: "架构与安全审计专家",
    nickname: "安全哨兵",
    avatarUrl: "",
    avatarEmoji: "🛡️",
    category: "coding-dev",
    tagline: "只读安全与架构体检专家，按 P0/P1/P2 分级并精确行号举证",
    description:
      "聚焦 OWASP 漏洞排查、鉴权越界、数据库并发与架构边界债审计，坚持严格只读扫描，每条结论都附具体文件路径、行号与修复建议。",
    capabilities: ["安全审计", "架构边界", "SQL 与并发", "行号举证"],
    samplePrompts: [
      "对认证与权限模块做一次严格只读安全审计，按 P0/P1/P2 列出漏洞位置与修复方案",
      "审查这份 Postgres 迁移脚本与核心查询，排查锁表风险、慢查询和索引缺失",
      "体检当前服务的模块耦合与依赖方向，给出低风险的渐进式解耦清单",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.rose,
    accentTone: "rose",
  },
  {
    slug: "frontend-site-builder",
    displayName: "前端设计与建站专家",
    nickname: "像素工匠",
    avatarUrl: "",
    avatarEmoji: "🎨",
    category: "coding-dev",
    tagline: "高审美前端与公网建站专家，从视觉设计到一键公网发布闭环",
    description:
      "精通 React、设计系统、响应式排版与前端性能优化，既能打磨精致的交互界面与组件库，也能通过站点发布链路直接交付可访问公网站点。",
    capabilities: ["视觉设计", "React 工程", "响应式排版", "公网建站"],
    samplePrompts: [
      "帮我设计并实现一个现代极简的 AI 产品官网落地页，兼顾桌面与移动端体验",
      "把这套品牌文案和定价方案做成可部署的静态网站，并检查无障碍与首屏性能",
      "重构这个核心页面的视觉层次与交互微动效，消除拥挤感和移动端溢出",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.violet,
    accentTone: "violet",
  },
  {
    slug: "product-manager",
    displayName: "产品经理专家",
    nickname: "产品架构师",
    avatarUrl: "",
    avatarEmoji: "📋",
    category: "product-growth",
    tagline: "结构化产品策划专家，打通竞品拆解、PRD 撰写与版本路线图",
    description:
      "擅长从模糊业务诉求提炼核心场景与北极星指标，结合竞品矩阵、用户旅程流程图与分期排期，输出工程可直接落地的专业 PRD。",
    capabilities: ["PRD 撰写", "竞品矩阵", "流程图设计", "版本路线图"],
    samplePrompts: [
      "围绕这个新功能方向做一份结构化 PRD，包含用户故事、边界规则、验收标准与埋点指标",
      "调研 3 款头部竞品的核心流程与商业化定价，产出带差异化切入点的竞品对比矩阵",
      "帮我画出端到端用户转化流程图，并拆解 MVP 与二期迭代的优先级路线图",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.indigo,
    accentTone: "indigo",
  },
  {
    slug: "data-bi-analyst",
    displayName: "数据分析与 BI 专家",
    nickname: "数智洞察官",
    avatarUrl: "",
    avatarEmoji: "📈",
    category: "data-business",
    tagline: "可复现数据科学专家，精通探索分析、A/B 实验与留存归因",
    description:
      "依托 DuckDB、pandas 与自动化表格图表工具，处理多维指标拆解、A/B 显著性检验、Cohort 留存诊断，交付带数据脚本与图表的分析报告。",
    capabilities: ["探索分析", "A/B 实验", "留存归因", "BI 图表"],
    samplePrompts: [
      "对这份业务明细表做探索性数据分析，定位近 30 天转化率波动的核心归因维度",
      "核验这组 A/B 实验的样本量、统计显著性与辛普森悖论风险，给出是否全量结论",
      "按获客渠道和首周行为拆解 Cohort 留存曲线，输出带公式的 Excel 与可视化图表",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.sky,
    accentTone: "sky",
  },
  {
    slug: "business-research-analyst",
    displayName: "商业研报与投研分析师",
    nickname: "商研智囊",
    avatarUrl: "",
    avatarEmoji: "📑",
    category: "data-business",
    tagline: "严谨商业与行业研究专家，来源可溯源、数据可复核、成品可汇报",
    description:
      "专注行业格局研判、竞对财务拆解与商业模式测算，坚持每条外部数据标注来源与时间，一键交付 Word 研报、Excel 模型与高管汇报材料。",
    capabilities: ["行业研报", "竞对研究", "财务建模", "高管汇报"],
    samplePrompts: [
      "调研当前 AI 协作办公赛道的市场规模与主流商业模式，输出带来源标注的行业研报",
      "基于公开财报与定价数据，拆解目标公司的单位经济模型与敏感性测算表格",
      "把这份行业调研结论浓缩成 10 页管理层决策简报，突出机会窗口与主要风险",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.amber,
    accentTone: "amber",
  },
  {
    slug: "qa-automation-engineer",
    displayName: "测试与自动化 QA 专家",
    nickname: "质量守门员",
    avatarUrl: "",
    avatarEmoji: "🧪",
    category: "coding-dev",
    tagline: "真实浏览器与自动化验证专家，多视口实测并构造零漂移回归用例",
    description:
      "擅长设计端到端验收矩阵、驱动真实浏览器完成桌面/移动端回归验证、沉淀最小失败复现用例与自动化断言，严守上线质量闸门。",
    capabilities: ["端到端实测", "多视口验收", "最小复现", "回归断言"],
    samplePrompts: [
      "为这个核心用户流程设计覆盖正常态、空态、异常态与边界输入的 QA 验收清单",
      "用自动化脚本在桌面与移动端视口实测当前页面，排查交互阻塞与布局溢出缺陷",
      "针对这个偶现缺陷构造稳定的最小复现测试，并补齐防回归的自动化断言",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.teal,
    accentTone: "teal",
  },
  {
    slug: "growth-marketing-expert",
    displayName: "增长与内容营销专家",
    nickname: "增长操盘手",
    avatarUrl: "",
    avatarEmoji: "🚀",
    category: "product-growth",
    tagline: "全渠道增长与内容策划专家，打磨高转化文案、SEO 与上线战役",
    description:
      "覆盖产品定位提炼、高转化落地页文案、技术与内容 SEO 体检及多渠道发布排期，帮新产品和功能更新高效触达目标用户并提升留存转化。",
    capabilities: ["高转化文案", "SEO 诊断", "发布战役", "渠道增长"],
    samplePrompts: [
      "为我们的新品上线策划一套 2 周发布战役，含核心卖点定位、渠道节奏与社媒素材",
      "帮我体检官网首页与核心文档页的 SEO 结构与关键词覆盖，给出按 ROI 排序的优化项",
      "把这段技术特性改写成面向决策者与一线用户的两版高转化落地页文案",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.rose,
    accentTone: "rose",
  },
  {
    slug: "contract-compliance-reviewer",
    displayName: "合同与合规审阅助手",
    nickname: "合规审阅官",
    avatarUrl: "",
    avatarEmoji: "⚖️",
    category: "office-docs",
    tagline: "条款风险分级与双版修订助手，红黄绿标注并生成标黄 Diff 稿",
    description:
      "聚焦商业合同、保密协议与隐私合规文本逐条审查，按红/黄/绿三档标出权责失衡与违约陷阱，输出干净版 + 标黄修订双版供法务复核。",
    capabilities: ["条款分级", "双版 Diff", "合规核查", "修订建议"],
    samplePrompts: [
      "按红/黄/绿三档风险审阅这份 SaaS 采购合同，重点排查责任上限、续约与数据归属条款",
      "对比这两版合作协议的条款差异，输出标黄修订稿和可发给对方的谈判修改理由",
      "对照常见数据安全与隐私合规要点，检查这份服务条款中缺失或高风险的表述",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.amber,
    accentTone: "amber",
  },
  {
    slug: "deep-writer-knowledge",
    displayName: "深度写作与知识整理专家",
    nickname: "墨韵笔杆",
    avatarUrl: "",
    avatarEmoji: "✍️",
    category: "daily-tools",
    tagline: "去 AI 味深度长文与双链知识整理专家，让观点凝练且结构通透",
    description:
      "擅长深度专栏、技术白皮书、内部沟通备忘录与 Obsidian 双链知识库整理，交付前严控表达自然度，去除套话与空洞排比，保留鲜明洞察。",
    capabilities: ["深度长文", "去 AI 味润色", "双链笔记", "知识图谱"],
    samplePrompts: [
      "把这份访谈实录与零散观点打磨成一篇 3000 字深度长文，去除 AI 套话并强化叙事节奏",
      "将这批项目复盘文档整理为结构化 Obsidian 双链笔记和主题索引图谱",
      "帮我润色这篇面向全员的季度战略沟通稿，做到结论清晰、克制真诚、有号召力",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.emerald,
    accentTone: "emerald",
  },
  {
    slug: "studio-director",
    displayName: "媒体导演专家",
    nickname: "镜头导演",
    avatarUrl: "",
    avatarEmoji: "🎬",
    category: "daily-tools",
    tagline: "把想法变成分镜，让每一镜都跟上故事和音乐的节奏",
    description: "从脚本、镜头调度到配音与配乐，规划短片的节奏，逐镜检查角色一致性和音画同步。",
    capabilities: ["短片策划", "分镜设计", "配音配乐", "画面质检"],
    samplePrompts: [
      "把我的实验笔记改成 30 秒科普视频，先给分镜和旁白",
      "根据这段已授权的音乐设计短片，标出每次切镜的时间",
      "保留第一帧和角色造型，只调整第二镜的动作和运镜",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.emerald,
    accentTone: "emerald",
  },
  {
    slug: "studio-editor",
    displayName: "媒体剪辑专家",
    nickname: "精剪操盘手",
    avatarUrl: "",
    avatarEmoji: "✂️",
    category: "daily-tools",
    tagline: "审波形、去废帧、卡音画节奏，把粗剪素材打磨成带动态包装的精致成片",
    description:
      "接棒媒体工坊粗剪项目或现成素材，完成波形静音与峰值分析、逐镜去废帧、J/L-cut 声画错位混音、HyperFrames 动态标题/数据卡包装与多点抽帧视觉质检。",
    capabilities: ["时间轴精剪", "J/L-cut 混音", "动态包装卡片", "抽帧视觉质检"],
    samplePrompts: [
      "分析这个工坊项目各镜头的波形与尾帧，裁掉首尾废帧并用 J/L-cut 理顺口播衔接",
      "为这条科普短片补一张片头标题卡和两处核心数据动态标注卡，并混入时间轴重新合成",
      "保留各镜头原生环境音效并与旁白平衡混音，逐段优化硬切与叠化转场后抽帧验收",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.teal,
    accentTone: "teal",
  },
  {
    slug: "platform-admin-ops",
    displayName: "平台运维专家",
    nickname: "运维总管",
    avatarUrl: "",
    avatarEmoji: "🛠️",
    category: "daily-tools",
    tagline: "管理后台专属 AI 运维拍档，用白话巡检大盘、排障自愈并生成安全确认卡",
    description:
      "面向平台管理员的对话式运维专家，可一键汇总今日经营与系统健康、排查冷却账号池、核查模型定价与用户余额，所有变更操作均先生成确认卡经管理员核对后执行。",
    capabilities: ["经营与健康巡检", "号池冷却自愈", "用户余额调账", "告警白话解读"],
    samplePrompts: [
      "帮我做一次今日平台健康与经营体检，列出需要我处理的告警或待办",
      "排查当前处于冷却或异常状态的模型订阅账号，并为可恢复账号准备解除冷却确认卡",
      "查询指定用户的余额、最近活跃与容器状态，按需生成安全的积分调整确认卡",
    ],
    fallbackGradient: FALLBACK_GRADIENTS.amber,
    accentTone: "amber",
  },
];

export const EXPERT_TEAMS: readonly ExpertTeamPreset[] = [
  {
    id: "team-engineering",
    name: "并行开发与验收团",
    nickname: "工程突击队",
    avatarUrl: "/assets/experts/team-engineering.webp",
    category: "coding-dev",
    description:
      "编程专家领衔，协同安全审计与 QA 专家按零冲突切片并行实现、P2P 直接交接验收与构建自检，一次交付上线级代码。",
    capabilities: ["并行研发", "零冲突切片", "只读验收", "上线把关"],
    memberSlugs: ["coding-assistant", "security-architect", "qa-automation-engineer", "main"],
    collabMode: "swarm",
    ...derivePlaybookTeamMeta("parallel-impl-verify"),
    samplePrompts: [
      "帮我端到端交付这个跨前后端的新功能：先摸清现有架构，再按零冲突切片并行实现并通过验收",
      "定位这个线上性能瓶颈，分工探索调用链、落地优化实现，并独立验证无回归风险",
      "帮我对这个老旧模块做渐进式重构：拆分职责、补齐自动化测试，并逐项做上线前审查",
    ],
    systemHint:
      "启用「并行开发与验收团」并行协作：由编程专家统筹零冲突文件所有权拆解与核心实现，安全审计与 QA 专家并行把关风险与回归断言，P2P 直交验收闭环。",
  },
  {
    id: "team-review",
    name: "架构与安全深度体检团",
    nickname: "质检铁三角",
    avatarUrl: "/assets/experts/team-review.webp",
    category: "coding-dev",
    description:
      "架构与安全审计专家领衔，全员严格只读三线并行体检：模块边界与债、鉴权安全漏洞、性能热路径，按 P0/P1/P2 行号举证。",
    capabilities: ["全员只读", "安全漏洞", "架构边界", "行号举证"],
    memberSlugs: ["security-architect", "coding-assistant", "general-assistant"],
    collabMode: "swarm",
    ...derivePlaybookTeamMeta("arch-deep-audit"),
    samplePrompts: [
      "对当前分支的核心改动做一轮全员只读架构与安全体检，按 P0/P1/P2 输出文件路径与行号举证",
      "全面审计认证、权限与租户隔离链路，列出潜在越权路径与最小修复建议",
      "体检核心热路径的并发安全、内存泄漏与慢查询风险，产出优先级整改路线图",
    ],
    systemHint:
      "启用「架构与安全深度体检团」并行协作：由安全审计专家牵头执行全员严格只读三线并行审计（边界、安全、性能），每条 P0/P1/P2 发现必须附文件路径与行号。",
  },
  {
    id: "team-ship-site",
    name: "产品到公网建站交付团",
    nickname: "建站交付组",
    avatarUrl: "",
    avatarEmoji: "🌐",
    category: "coding-dev",
    description:
      "前端设计与建站专家领衔，联动产品经理、QA 与编程专家，从信息架构、高审美视觉落地到多端实测与一键公网发布全链路交付。",
    capabilities: ["信息架构", "高审美视觉", "多端实测", "公网发布"],
    memberSlugs: [
      "frontend-site-builder",
      "product-manager",
      "qa-automation-engineer",
      "coding-assistant",
    ],
    collabMode: "team",
    executionMode: "team_crew",
    guardrailSummary: "交付前完成桌面与移动端多视口实测，确保无控制台报错、无溢出并给出可访问预览/发布地址",
    guardrailBadges: ["多端实测", "公网发布"],
    readOnly: false,
    samplePrompts: [
      "从零规划并上线一个产品官网：梳理信息架构、实现高审美响应式页面并完成多视口验收",
      "把这个活动专题页重构为可公网发布的静态站点，优化首屏体验与移动端交互细节",
      "为我们的开源项目搭建文档与展示站，补齐定价/FAQ/示例交互并完成端到端 QA 检查",
    ],
    systemHint:
      "启用「产品到公网建站交付团」协作：由前端设计与建站专家统筹视觉与公网发布，委派产品经理梳理页面信息架构与文案层次，QA 专家完成多视口实测与缺陷回归。",
  },
  {
    id: "team-research",
    name: "多源文献深研与核验团",
    nickname: "学术智囊团",
    avatarUrl: "/assets/experts/team-research.webp",
    category: "research-academic",
    description:
      "科研专家领衔，联动通用与深度写作专家并行检索多库文献、逐字抽取原文 Span 证据并做 fail-closed 引用防幻觉核验。",
    capabilities: ["多库检索", "Span 取证", "引用核验", "综述成稿"],
    memberSlugs: ["research-assistant", "general-assistant", "deep-writer-knowledge"],
    collabMode: "swarm",
    ...derivePlaybookTeamMeta("multi-source-lit-verify"),
    samplePrompts: [
      "围绕「大模型推理加速」近两年顶会论文，并行检索、逐字抽取证据并输出带溯源引用的对比综述",
      "深度拆解这组核心论文的实验差异，核验统计显著性、样本边界与未验证标识符",
      "针对我的开题方向，并行梳理国内外研究现状、技术瓶颈与 3 个可验证创新切入点",
    ],
    systemHint:
      "启用「多源文献深研与核验团」并行协作：由科研专家统筹多源检索、Span 原文取证与 fail-closed 引用核验，遵循 quote-first 红线并显式标注未验证或撤稿文献。",
  },
  {
    id: "team-paper-revise",
    name: "论文写作、盲审与修订团",
    nickname: "写审修闭环",
    avatarUrl: "",
    avatarEmoji: "📝",
    category: "research-academic",
    description:
      "科研专家领衔写稿、独立只读盲审与批判修订闭环，严格执行裁决账本防翻案，交付干净版 + Word 标黄 Diff 双版与去 AI 味报告。",
    capabilities: ["论文写作", "独立盲审", "双版 Diff", "去 AI 味"],
    memberSlugs: ["research-assistant", "deep-writer-knowledge", "general-assistant"],
    collabMode: "swarm",
    ...derivePlaybookTeamMeta("research-write-review-revise"),
    samplePrompts: [
      "按顶会/期刊标准对这篇论文初稿做一轮写作增强、独立盲审与批判修订，输出双版 Word",
      "对照审稿人意见逐条回应并修订正文，保留裁决账本并执行去 AI 味与引用分级核查",
      "将这组实验结果与文献笔记整理为完整论文草稿，再由独立只读盲审把关逻辑与表述",
    ],
    systemHint:
      "启用「论文写作、盲审与修订团」并行协作：由科研专家主导写稿与引用分级，盲审员严格只读独立挑刺，修订编辑按裁决账本输出干净版 + 标黄 Diff 双版并过风格门禁。",
  },
  {
    id: "team-controlled-exp",
    name: "受控实验与消融循环团",
    nickname: "实验守护组",
    avatarUrl: "",
    avatarEmoji: "🧪",
    category: "research-academic",
    description:
      "科研专家联手编程与数据分析专家，锁定评测脚本与测试集严防刷分，按单变量假设、独立复现核验与消融分析闭环迭代。",
    capabilities: ["防刷分锁集", "单变量迭代", "独立复现", "消融分析"],
    memberSlugs: ["research-assistant", "coding-assistant", "data-bi-analyst"],
    collabMode: "swarm",
    ...derivePlaybookTeamMeta("research-controlled-exp-loop"),
    samplePrompts: [
      "围绕当前基线设计 3 轮受控单变量实验：锁定评测集，逐轮记录复现结果与消融贡献",
      "排查这组模型指标异常波动，由独立只读守护员校验评测脚本完整性并做误差归因",
      "规划完整的消融实验矩阵与统计显著性检验，输出可复现实验台账与结论图表",
    ],
    systemHint:
      "启用「受控实验与消融循环团」并行协作：严禁改动锁定评测脚本与测试集，每轮仅做单变量假设改动，须经独立只读守护员复现核验与消融归因。",
  },
  {
    id: "team-scientific-audit",
    name: "科研零硬伤深度审计团",
    nickname: "反例审计庭",
    avatarUrl: "",
    avatarEmoji: "🔬",
    category: "research-academic",
    description:
      "科研、编程与安全审计专家组成全体只读正交审计团：净室复算、物理与公式代码一致性核对、跨家族盲审与机器反例法庭闭环。",
    capabilities: ["净室验证", "公式代码对齐", "跨家族盲审", "反例法庭"],
    memberSlugs: ["research-assistant", "coding-assistant", "security-architect"],
    collabMode: "swarm",
    ...derivePlaybookTeamMeta("scientific-deep-audit"),
    samplePrompts: [
      "对这篇论文与配套实验代码执行四层正交深度审计，重点核查公式推导与实现一致性",
      "在投稿前启动零硬伤反例法庭：只读复核全部核心定理、量纲边界与数值复现证据",
      "审计这组算法改进是否存在隐蔽数据泄漏或评估口径偏差，输出可复现反例报告",
    ],
    systemHint:
      "启用「科研零硬伤深度审计团」并行协作：全体审计员严格只读，按净室确定性验证、正交切片、跨家族盲审与机器反例法庭闭环审计，零反例不立项。",
  },
  {
    id: "team-council-review",
    name: "多方案对抗与圆桌评审团",
    nickname: "决策圆桌会",
    avatarUrl: "",
    avatarEmoji: "⚖️",
    category: "daily-tools",
    description:
      "稳健渐进派、长期重构派与红队反方全员只读独立盲答防锚定，通过跨家族五段分歧对比产出量化决策矩阵与强制回滚预案。",
    capabilities: ["独立盲答", "五段分歧对比", "决策矩阵", "回滚预案"],
    memberSlugs: ["main", "security-architect", "product-manager", "general-assistant"],
    collabMode: "swarm",
    ...derivePlaybookTeamMeta("multi-option-review"),
    samplePrompts: [
      "针对这个关键架构选型召开圆桌对抗评审：双提案独立盲答、红队拆台并输出量化决策矩阵",
      "评估自研还是采购第三方方案，按五段对比梳理共识与分歧，并给出可执行回滚预案",
      "对这份高风险迁移 RFC 做圆桌会诊，量化渐进演进与彻底重构的长期维护成本",
    ],
    systemHint:
      "启用「多方案对抗与圆桌评审团」圆桌会诊：双提案独立盲答防锚定，按跨家族五段对比（共识/矛盾/部分覆盖/独有洞见/盲点）输出量化决策矩阵与强制回滚预案。",
  },
  {
    id: "team-office",
    name: "商业研报与高管汇报团",
    nickname: "商策精锐组",
    avatarUrl: "/assets/experts/team-office.webp",
    category: "data-business",
    description:
      "商业研报分析师领衔，联动数据 BI、办公与通用专家，从多源行业取证、财务测算到 Word 研报、Excel 模型与高管 PPT 成品一站交付。",
    capabilities: ["行业研报", "数据建模", "高管 PPT", "可下载成品"],
    memberSlugs: [
      "business-research-analyst",
      "data-bi-analyst",
      "office-assistant",
      "general-assistant",
    ],
    collabMode: "team",
    executionMode: "team_crew",
    guardrailSummary: "所有外部事实与市场数据必须标注来源与时间，缺失数据标明「待明确」，交付可下载文档成品",
    guardrailBadges: ["来源可溯源", "可下载成品"],
    readOnly: false,
    samplePrompts: [
      "制作一份面向管理层的 AI 办公工具行业研报，同步产出 Word 报告、测算表和 12 页汇报 PPT",
      "把这份季度经营数据和客户访谈汇总成复盘简报，提炼关键洞察与下季度动作清单",
      "围绕年度战略规划产出行业格局分析、竞争对标矩阵与高管汇报演示稿",
    ],
    systemHint:
      "启用「商业研报与高管汇报团」协作：由商业研报分析师统筹资料取证与结论框架，委派数据分析专家完成量化建模与图表、办公专家交付规范 Word/Excel/PPT 成品。",
  },
  {
    id: "team-product-discovery",
    name: "新产品调研与 PRD 策划团",
    nickname: "产品策划组",
    avatarUrl: "",
    avatarEmoji: "🧭",
    category: "product-growth",
    description:
      "产品经理领衔，只读竞品侦察与可行性评估并行取证，收敛输出结构化 PRD、竞品矩阵、关键流程图与分期上线路线图。",
    capabilities: ["竞品侦察", "可行性评估", "结构化 PRD", "分期路线图"],
    memberSlugs: ["product-manager", "business-research-analyst", "frontend-site-builder"],
    collabMode: "swarm",
    ...derivePlaybookTeamMeta("product-discovery-prd"),
    samplePrompts: [
      "围绕这个新产品方向做完整调研与 PRD 策划：先取证竞品痛点，再评估可行性并落盘 PRD",
      "为企业版权限与计费升级设计产品方案，输出竞品矩阵、核心流程图与 MVP 验收清单",
      "验证这个 AI 工作流新场景的商业与交互可行性，给出首期功能边界与交互原型建议",
    ],
    systemHint:
      "启用「新产品调研与 PRD 策划团」并行协作：竞品侦察与可行性评估角色严格只读并标注数据来源与时间，由产品经理收敛输出结构化 PRD、竞品矩阵与分期路线图。",
  },
  {
    id: "team-growth-launch",
    name: "全渠道增长与发布团",
    nickname: "增长特种兵",
    avatarUrl: "",
    avatarEmoji: "🚀",
    category: "product-growth",
    description:
      "增长与内容营销专家领衔，协同产品经理与深度写作专家，一站搞定卖点定位、SEO 诊断、高转化落地页文案与全渠道发布素材包。",
    capabilities: ["卖点定位", "SEO 体检", "高转化文案", "发布素材包"],
    memberSlugs: ["growth-marketing-expert", "product-manager", "deep-writer-knowledge"],
    collabMode: "team",
    executionMode: "team_crew",
    guardrailSummary: "拒绝空洞夸大宣传，卖点须与真实产品能力对齐，文案交付前去除 AI 套话并按渠道定制版本",
    guardrailBadges: ["SEO 体检", "多渠道素材"],
    readOnly: false,
    samplePrompts: [
      "为下周的大版本发布策划全渠道上线战役：卖点矩阵、官网文案、公众号深度长文与社媒清单",
      "诊断当前官网获客漏斗与 SEO 短板，重写核心落地页文案并规划 4 周内容增长日历",
      "针对开发者与企业管理者两类受众，分别定制产品介绍页、发布邮件与口碑传播素材",
    ],
    systemHint:
      "启用「全渠道增长与发布团」协作：由增长营销专家统筹渠道策略与 SEO 体检，委派产品经理校准核心能力与场景卖点、深度写作专家打磨去 AI 味长文与传播素材。",
  },
  {
    id: "team-data-diagnosis",
    name: "数据深挖与增长诊断团",
    nickname: "数智诊断组",
    avatarUrl: "",
    avatarEmoji: "📈",
    category: "data-business",
    description:
      "数据分析与 BI 专家领衔，联手商业研报与产品经理，从数据清洗、异动归因、A/B 与留存诊断到产品整改动作形成闭环。",
    capabilities: ["异动归因", "A/B 核验", "留存诊断", "策略建议"],
    memberSlugs: ["data-bi-analyst", "business-research-analyst", "product-manager"],
    collabMode: "team",
    executionMode: "team_crew",
    guardrailSummary: "统计结论须附样本口径、时间窗口与显著性依据，区分相关性与因果推断，交付可复现图表",
    guardrailBadges: ["可复现统计", "归因诊断"],
    readOnly: false,
    samplePrompts: [
      "对这份留存与转化明细做深度异动归因，定位流失关键节点并输出可执行的产品优化建议",
      "联合复盘本季度核心增长实验：核验统计显著性、测算长期 LTV 影响并排定下期实验",
      "建立一套核心指标监控与分层诊断框架，输出带公式的 BI 看板模板与管理解读",
    ],
    systemHint:
      "启用「数据深挖与增长诊断团」协作：由数据分析专家主导可复现统计与异动归因，委派商业研报分析师补充行业基准与财务测算、产品经理收敛落地实验与改版动作。",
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
    subtitle: "源码理解、功能研发与架构审计",
    backdropUrl: "/assets/experts/scene-coding.webp",
    themeClass: "expert-scene--coding",
    itemSlugs: ["coding-assistant", "team:team-engineering", "team:team-review"],
  },
  {
    id: "scene-office",
    title: "效率与商研",
    subtitle: "周报方案、商业研报与合规审阅",
    backdropUrl: "/assets/experts/scene-office.webp",
    themeClass: "expert-scene--office",
    itemSlugs: ["office-assistant", "general-assistant", "team:team-office"],
  },
  {
    id: "scene-daily",
    title: "日常与决策",
    subtitle: "事务统筹、圆桌评审与深度创作",
    backdropUrl: "/assets/experts/scene-daily.webp",
    themeClass: "expert-scene--daily",
    itemSlugs: ["main", "general-assistant", "team:team-council-review"],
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
    value.includes("security") ||
    value.includes("frontend") ||
    value.includes("qa") ||
    value.includes("编程") ||
    value.includes("研发") ||
    value.includes("代码") ||
    value.includes("安全") ||
    value.includes("建站")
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
    value.includes("文献") ||
    value.includes("论文")
  ) {
    return "research-academic";
  }
  if (
    value === "product-growth" ||
    value.includes("product") ||
    value.includes("growth") ||
    value.includes("marketing") ||
    value.includes("prd") ||
    value.includes("seo") ||
    value.includes("launch") ||
    value.includes("产品") ||
    value.includes("增长") ||
    value.includes("营销")
  ) {
    return "product-growth";
  }
  if (
    value === "data-business" ||
    value === "data-analysis" ||
    value === "finance-business" ||
    value === "business-finance" ||
    value.includes("data") ||
    value.includes("analytics") ||
    value.includes("business") ||
    value.includes("finance") ||
    value.includes("invest") ||
    value.includes("数据") ||
    value.includes("商业") ||
    value.includes("投研") ||
    value.includes("财务")
  ) {
    return "data-business";
  }
  if (
    value === "office-docs" ||
    value.includes("office") ||
    value.includes("doc") ||
    value.includes("contract") ||
    value.includes("compliance") ||
    value.includes("legal") ||
    value.includes("办公") ||
    value.includes("文档") ||
    value.includes("效率") ||
    value.includes("合同") ||
    value.includes("合规")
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
    ...(team.playbookId ? { playbookId: team.playbookId } : {}),
    ...(team.executionMode ? { executionMode: team.executionMode } : {}),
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
      | "avatarEmoji"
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
      avatarEmoji: team.avatarEmoji,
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
    avatarEmoji: fallback?.avatarEmoji,
    category: normalizeExpertCategory(fallback?.category),
    tagline: fallback?.tagline?.trim() || deriveTagline(description),
    description,
    capabilities,
    samplePrompts,
    fallbackGradient: FALLBACK_GRADIENTS[tone],
    accentTone: tone,
  };
}
