import type { MarketplaceCard, SkillSummary } from "./types";

/** 技能商店 7 大消费级分类（对标参考图 1，动态隐藏空类目）。 */
export type SkillStoreCategory =
  | "效率工具"
  | "内容创作"
  | "数据分析"
  | "研发编程"
  | "科研学术"
  | "办公文档"
  | "自动化";

export const SKILL_STORE_CATEGORIES: readonly SkillStoreCategory[] = [
  "效率工具",
  "内容创作",
  "数据分析",
  "研发编程",
  "科研学术",
  "办公文档",
  "自动化",
] as const;

/** 16 枚定制技能 App 图标键（对应 `/assets/skills/<key>.webp`）。 */
export type SkillIconAssetKey =
  | "office-suite"
  | "document-writing"
  | "office-spreadsheet"
  | "slides"
  | "site-design-craft"
  | "site-publishing"
  | "deep-research"
  | "data-analysis"
  | "coding-suite"
  | "browser"
  | "scheduled-tasks"
  | "memory-management"
  | "media-studio"
  | "web-context"
  | "pdf-tools"
  | "skill-authoring";

export const SKILL_ICON_ASSET_KEYS: readonly SkillIconAssetKey[] = [
  "office-suite",
  "document-writing",
  "office-spreadsheet",
  "slides",
  "site-design-craft",
  "site-publishing",
  "deep-research",
  "data-analysis",
  "coding-suite",
  "browser",
  "scheduled-tasks",
  "memory-management",
  "media-studio",
  "web-context",
  "pdf-tools",
  "skill-authoring",
] as const;

export interface SkillCatalogEntry {
  slug: string;
  displayName: string;
  summary: string;
  category: SkillStoreCategory;
  iconKey: SkillIconAssetKey;
  /** 精选权重：越大越靠前（0~100）。 */
  featuredWeight: number;
  tags: readonly string[];
  samplePrompts: readonly [string, string, string];
}

export type SkillMetaInput = Pick<SkillSummary, "name" | "description" | "tags"> & {
  slug?: string | null;
  category?: string | null;
  useCases?: readonly string[] | null;
};

export interface ResolvedSkillIconAsset {
  key: SkillIconAssetKey;
  url: string;
}

export interface ResolvedSkillMeta {
  displayName: string;
  summary: string;
  category: SkillStoreCategory;
  iconKey: SkillIconAssetKey;
  iconUrl: string;
  featuredWeight: number;
  samplePrompts: readonly [string, string, string];
  matchedCatalog: boolean;
}

export function skillIconUrl(key: SkillIconAssetKey): string {
  return `/assets/skills/${key}.webp`;
}

/**
 * 核心平台/种子/热门技能目录元数据：
 * 提供人话中文展示名、简明简介、消费级分类、定制 WebP 图标键、精选排序权重与 3 条真实可点击示例句。
 */
export const SKILL_CATALOG_META: Readonly<Record<string, SkillCatalogEntry>> = {
  "office-suite": {
    slug: "office-suite",
    displayName: "全能办公套件",
    summary: "一站式生成与精修 Word、Excel、PPT 办公文档，自动统一版式与专业图表。",
    category: "办公文档",
    iconKey: "office-suite",
    featuredWeight: 100,
    tags: ["办公", "文档", "表格", "演示"],
    samplePrompts: [
      "帮我把这份项目进度整理成一份带执行摘要的季度汇报文档",
      "根据这组销售数据生成一份高管复盘 PPT 大纲与配套数据表",
      "帮我起草一份对外合作方案书，包含里程碑排期和预算清单",
    ],
  },
  "deep-research": {
    slug: "deep-research",
    displayName: "深度研究与调研",
    summary: "多源信息检索、交叉核验与结构化长文输出，快速产出带引用的深度研报。",
    category: "科研学术",
    iconKey: "deep-research",
    featuredWeight: 99,
    tags: ["深度调研", "研报", "溯源"],
    samplePrompts: [
      "帮我深度调研 2026 年多智能体协作框架的演进趋势并列出核心对比表",
      "检索近一年端侧大模型的代表方案，总结性能瓶颈与落地案例",
      "围绕企业知识库 RAG 架构写一份带参考来源的技术选型报告",
    ],
  },
  "coding-suite": {
    slug: "coding-suite",
    displayName: "全栈研发套件",
    summary: "覆盖需求拆解、代码实现、重构优化与测试验证的工程级开发流。",
    category: "研发编程",
    iconKey: "coding-suite",
    featuredWeight: 98,
    tags: ["全栈开发", "重构", "工程规范"],
    samplePrompts: [
      "帮我梳理这个模块的核心逻辑，设计一套低耦合的重构方案",
      "检查当前接口的边界异常处理，补齐单元测试并验证通过",
      "帮我实现一个带乐观更新与错误回滚的状态管理 Hook",
    ],
  },
  "document-writing": {
    slug: "document-writing",
    displayName: "专业文档撰写",
    summary: "高质量起草与润色方案书、周报、纪要与公文，条理清晰、即写即发。",
    category: "办公文档",
    iconKey: "document-writing",
    featuredWeight: 96,
    tags: ["写作", "润色", "公文"],
    samplePrompts: [
      "把下面这几段零散会议记录整理成结构清晰的纪要与待办清单",
      "帮我润色这份产品发布公告，语气更克制专业且突出核心价值",
      "起草一份面向客户的项目验收报告模板，包含成果亮点与后续支持",
    ],
  },
  "office-spreadsheet": {
    slug: "office-spreadsheet",
    displayName: "智能电子表格",
    summary: "自动清洗数据、编写动态公式、透视汇总并输出规范美观的 Excel 工作簿。",
    category: "数据分析",
    iconKey: "office-spreadsheet",
    featuredWeight: 95,
    tags: ["Excel", "透视表", "财务建模"],
    samplePrompts: [
      "帮我建一张带自动求和与同比公式的月度预算跟踪 Excel 表",
      "清洗这份原始订单明细，按区域和渠道做透视汇总并标出异常值",
      "做一个 SaaS 订阅收入测算模型，支持调整留存率与客单价参数",
    ],
  },
  "data-analysis": {
    slug: "data-analysis",
    displayName: "数据分析与洞察",
    summary: "快速探索结构化数据、定位异常波动、绘制清晰图表并提炼业务结论。",
    category: "数据分析",
    iconKey: "data-analysis",
    featuredWeight: 94,
    tags: ["统计分析", "可视化", "经营复盘"],
    samplePrompts: [
      "分析这份月度运营数据，找出转化率下滑的关键环节并给出建议",
      "对比近四个季度的营收与毛利变化，输出核心图表和三点结论",
      "帮我对用户留存队列做分层分析，识别高价值客群的共同特征",
    ],
  },
  slides: {
    slug: "slides",
    displayName: "演示文稿制作",
    summary: "从主题提纲到排版成稿，快速生成视觉统一、逻辑紧凑的高质感 PPT。",
    category: "内容创作",
    iconKey: "slides",
    featuredWeight: 93,
    tags: ["PPT", "汇报", "视觉排版"],
    samplePrompts: [
      "把这份产品路线图做成 10 页精炼的年度规划演示文稿",
      "帮我设计一套面向投资人的融资路演 PPT 结构与每页核心金句",
      "优化这页汇报幻灯片的信息层级，让关键指标一目了然",
    ],
  },
  "research-slides": {
    slug: "research-slides",
    displayName: "学术与汇报演示",
    summary: "将研究论文或技术方案提炼为结构严谨、图文并茂的演讲幻灯片。",
    category: "科研学术",
    iconKey: "slides",
    featuredWeight: 90,
    tags: ["学术汇报", "答辩", "PPT"],
    samplePrompts: [
      "把这篇论文的方法与实验结果整理成 12 页组会汇报 PPT",
      "帮我提炼这篇技术白皮书的核心亮点，制作一版 5 分钟闪电演讲稿",
      "为我的毕业答辩规划清晰的逻辑主线和问答预案",
    ],
  },
  browser: {
    slug: "browser",
    displayName: "智能浏览器助手",
    summary: "自动操作网页完成检索、表单核验、信息采集与多页面对比任务。",
    category: "自动化",
    iconKey: "browser",
    featuredWeight: 92,
    tags: ["网页操作", "信息采集", "巡检"],
    samplePrompts: [
      "帮我打开这几个竞品官网，对比它们的定价方案和核心功能差异",
      "自动巡检这个线上页面的关键流程是否正常加载并截屏反馈",
      "从这个公开榜单页面提取前 20 条记录并整理成结构化表格",
    ],
  },
  "scheduled-tasks": {
    slug: "scheduled-tasks",
    displayName: "定时任务与巡检",
    summary: "将日报汇总、竞品监测与系统巡检设为定时任务，按时自动执行并推送结果。",
    category: "自动化",
    iconKey: "scheduled-tasks",
    featuredWeight: 91,
    tags: ["定时触发", "自动巡检", "日报"],
    samplePrompts: [
      "帮我建一个每天早上 9 点运行的行业动态速览定时任务",
      "每周五下午自动汇总本周项目进展与待办风险并生成周报草稿",
      "设计一个每小时检查关键服务健康状态并在异常时告警的巡检流程",
    ],
  },
  "site-design-craft": {
    slug: "site-design-craft",
    displayName: "网站视觉与交互设计",
    summary: "打造兼具高级审美与清晰层次的现代网页界面、落地页与设计规范。",
    category: "内容创作",
    iconKey: "site-design-craft",
    featuredWeight: 90,
    tags: ["网页设计", "UI", "落地页"],
    samplePrompts: [
      "帮我设计一个极简消费级风格的新品发布官网首页与视觉规范",
      "审视当前页面的排版留白与色彩对比，给出 3 条立竿见影的改版建议",
      "为一个独立开发者的作品集网站规划首屏构图与明暗双主题配色",
    ],
  },
  "site-publishing": {
    slug: "site-publishing",
    displayName: "一键站点发布",
    summary: "将生成的网页应用、文档站或互动展示页快速打包部署为可分享链接。",
    category: "效率工具",
    iconKey: "site-publishing",
    featuredWeight: 88,
    tags: ["部署上线", "在线预览", "托管"],
    samplePrompts: [
      "把我刚做好的互动演示页面发布成一个可直接访问的线上链接",
      "检查当前静态站点的资源路径与构建配置，确保部署后正常打开",
      "帮我更新已上线产品介绍页的内容并重新发布一个新版本",
    ],
  },
  "media-studio": {
    slug: "media-studio",
    displayName: "多媒体创作工坊",
    summary: "一站式策划与生成配图、海报视觉、分镜脚本与音视频创意素材。",
    category: "内容创作",
    iconKey: "media-studio",
    featuredWeight: 91,
    tags: ["生图", "视频创意", "海报"],
    samplePrompts: [
      "为我的科技播客设计一张极简质感的封面主视觉与配色方案",
      "把这段产品卖点改编成 30 秒短视频分镜脚本和画面提示词",
      "帮我批量生成 4 张风格统一的社交媒体配图方案",
    ],
  },
  "muse-media": {
    slug: "muse-media",
    displayName: "Muse 视觉创意",
    summary: "调用多媒体工作流生成高质感商业配图、品牌图标与宣传视频素材。",
    category: "内容创作",
    iconKey: "media-studio",
    featuredWeight: 86,
    tags: ["视觉生成", "多媒体", "品牌"],
    samplePrompts: [
      "生成一组风格统一的 3D 磨砂玻璃质感应用图标方案",
      "帮我为新品发布会准备主视觉 KV 的构图方案与生成提示词",
      "把这张产品草图扩展成多角度展示图脚本",
    ],
  },
  "minimax-media": {
    slug: "minimax-media",
    displayName: "音视频与配音制作",
    summary: "生成自然流畅的中文配音、旁白解说与创意短视频素材。",
    category: "内容创作",
    iconKey: "media-studio",
    featuredWeight: 82,
    tags: ["配音", "音频", "视频"],
    samplePrompts: [
      "把这段产品介绍改写成适合口播的 60 秒旁白并生成配音",
      "为我的知识科普视频设计开场白与节奏停顿标注",
      "制作一段温暖克制风格的品牌宣传片解说音频",
    ],
  },
  "pdf-tools": {
    slug: "pdf-tools",
    displayName: "PDF 深度处理",
    summary: "精准解析扫描件与复杂排版 PDF，支持提取表格、合并拆分与关键信息摘要。",
    category: "办公文档",
    iconKey: "pdf-tools",
    featuredWeight: 89,
    tags: ["PDF", "OCR", "表格提取"],
    samplePrompts: [
      "提取这份 PDF 合同中的付款节点、违约条款与核心风险点",
      "把这份年报 PDF 里的主要财务表格提取出来并转成可编辑格式",
      "帮我快速总结这份 80 页行业白皮书的 5 条核心结论",
    ],
  },
  "office-pdf": {
    slug: "office-pdf",
    displayName: "PDF 文档处理",
    summary: "高质量生成、排版、合并与提取 PDF 文档，适配报告导出与资料归档。",
    category: "办公文档",
    iconKey: "pdf-tools",
    featuredWeight: 88,
    tags: ["PDF", "导出", "归档"],
    samplePrompts: [
      "把这份 Markdown 报告排版并导出为带页眉页码的精美 PDF",
      "帮我从这份 PDF 招标书中整理出资质要求和提交时间表",
      "对比这两版 PDF 协议的关键条款差异并逐条列出",
    ],
  },
  "scansci-pdf": {
    slug: "scansci-pdf",
    displayName: "学术 PDF 精读解析",
    summary: "精准识别学术论文中的数学公式、多栏版面与实验图表，还原高保真文本。",
    category: "科研学术",
    iconKey: "pdf-tools",
    featuredWeight: 85,
    tags: ["论文解析", "公式识别", "PDF"],
    samplePrompts: [
      "解析这篇扫描版论文的公式与实验表，整理出核心方法流程",
      "提取这篇 PDF 论文中所有消融实验数据并汇总成对比表",
      "帮我把这篇英文顶会论文的 Method 章节逐段精读并解释符号定义",
    ],
  },
  "memory-management": {
    slug: "memory-management",
    displayName: "长期记忆管理",
    summary: "沉淀你的偏好、项目背景与常用约定，让助手越用越懂你的工作习惯。",
    category: "效率工具",
    iconKey: "memory-management",
    featuredWeight: 87,
    tags: ["记忆", "偏好", "上下文"],
    samplePrompts: [
      "帮我回顾一下你记住了哪些关于我当前项目的关键背景信息",
      "把我们刚确定的代码风格与沟通习惯整理存入长期记忆",
      "清理已经过期的旧项目记忆，只保留当前仍在推进的核心上下文",
    ],
  },
  "web-context": {
    slug: "web-context",
    displayName: "网页内容精炼提取",
    summary: "一键抓取长文章、技术文档与资讯正文，去除噪音并提炼结构化笔记。",
    category: "效率工具",
    iconKey: "web-context",
    featuredWeight: 87,
    tags: ["网页摘要", "资料收集", "正文提取"],
    samplePrompts: [
      "帮我提取这篇长文的核心观点、关键数据与可落地建议",
      "把这三个官方文档页面的配置差异整理成一张速查对照表",
      "读取这篇文章并按「背景-方案-结论」三段式生成读书卡片",
    ],
  },
  "skill-authoring": {
    slug: "skill-authoring",
    displayName: "技能创作工坊",
    summary: "把反复使用的好流程沉淀为标准技能包，支持评测用例与持续迭代优化。",
    category: "效率工具",
    iconKey: "skill-authoring",
    featuredWeight: 84,
    tags: ["创建技能", "工作流沉淀", "评测"],
    samplePrompts: [
      "把我常用的周报写作标准封装成一个可复用的个人技能",
      "帮我审查当前这个技能的触发描述，让它在正确场景下稳定生效",
      "为我新建的技能设计 3 条覆盖边界情况的评测用例",
    ],
  },
  "skill-management": {
    slug: "skill-management",
    displayName: "技能体系管理",
    summary: "整理已有技能目录、排查冲突与冗余，让能力库保持清爽高效。",
    category: "效率工具",
    iconKey: "skill-authoring",
    featuredWeight: 74,
    tags: ["技能治理", "目录整理"],
    samplePrompts: [
      "帮我体检当前已启用的技能列表，看看有没有功能重叠的技能",
      "帮我梳理最常用的高频技能，建议哪些低频技能可以先收纳",
      "检查我的自建技能简介是否清晰易懂，给出优化文案",
    ],
  },
  "skill-search": {
    slug: "skill-search",
    displayName: "技能发现助手",
    summary: "按任务目标快速匹配最合适的现成技能，避免重复造轮子。",
    category: "效率工具",
    iconKey: "skill-authoring",
    featuredWeight: 72,
    tags: ["技能检索", "推荐"],
    samplePrompts: [
      "我要做一套竞品数据分析与汇报，推荐哪几个技能组合最顺手",
      "帮我找找有没有适合处理英文文献精读和引用整理的技能",
      "有哪些技能适合帮我自动化每天的资讯汇总任务",
    ],
  },
  "research-report": {
    slug: "research-report",
    displayName: "深度调研报告",
    summary: "围绕复杂议题进行多轮证据收集与综合研判，输出结构严谨的正式调研报告。",
    category: "科研学术",
    iconKey: "deep-research",
    featuredWeight: 95,
    tags: ["行业研究", "专题报告", "引用核验"],
    samplePrompts: [
      "帮我写一份关于 AI 编程助手商业化路径的深度调研报告",
      "调研国内外主流企业级知识管理产品，输出优劣势矩阵与建议",
      "整理近半年具身智能领域的代表性融资与技术突破事件",
    ],
  },
  "scientific-writing": {
    slug: "scientific-writing",
    displayName: "学术论文写作",
    summary: "辅助撰写与润色中英文学术论文，把控逻辑严谨性、术语规范与投稿表达。",
    category: "科研学术",
    iconKey: "document-writing",
    featuredWeight: 86,
    tags: ["论文写作", "润色", "学术规范"],
    samplePrompts: [
      "帮我润色这段英文论文的 Abstract 和 Introduction，提升学术表达质感",
      "对照顶会审稿意见，帮我起草一份条理清晰、有理有据的 Rebuttal",
      "把我的实验观察整理成结构规范的 Discussion 与 Limitations 段落",
    ],
  },
  "scientific-figures": {
    slug: "scientific-figures",
    displayName: "科研图表绘制",
    summary: "生成符合顶刊发表标准的高清统计图、消融对比图与架构示意图。",
    category: "科研学术",
    iconKey: "data-analysis",
    featuredWeight: 83,
    tags: ["论文插图", "可视化", "出版级"],
    samplePrompts: [
      "把这组模型消融实验结果画成一张出版级配色的高清对比图",
      "帮我优化这张多子图排版，统一字体字号并突出显著性差异",
      "为我的论文方法章节设计一张清晰直观的系统架构流程示意图",
    ],
  },
  "scientific-deep-audit": {
    slug: "scientific-deep-audit",
    displayName: "科研严密性审查",
    summary: "模拟严苛审稿人视角，全面核查实验设计、统计口径、公式推导与引用一致性。",
    category: "科研学术",
    iconKey: "deep-research",
    featuredWeight: 80,
    tags: ["审稿自查", "统计核验", "论文质量"],
    samplePrompts: [
      "以顶会审稿人的视角审查我这篇论文初稿，列出最容易被拒的 5 个隐患",
      "核查本文的实验表格数据与正文描述是否存在前后不一致",
      "检查这份实验设计是否存在数据泄漏或基线对比不公平的问题",
    ],
  },
  "research-experiment-loop": {
    slug: "research-experiment-loop",
    displayName: "科研实验迭代循环",
    summary: "围绕研究假设自动规划消融实验、记录指标演进并迭代优化方案。",
    category: "科研学术",
    iconKey: "deep-research",
    featuredWeight: 78,
    tags: ["实验管理", "消融分析", "科研迭代"],
    samplePrompts: [
      "帮我针对这个核心假设设计一轮最小可验证的对比实验方案",
      "汇总前 3 轮实验指标日志，分析瓶颈并规划下一轮调参方向",
      "整理本阶段全部实验记录，输出可复现的参数配置清单",
    ],
  },
  "research-tournament": {
    slug: "research-tournament",
    displayName: "多视角方案推演",
    summary: "从多条竞争性思路并行推演与交叉评审，筛选出最优研究或产品方案。",
    category: "科研学术",
    iconKey: "deep-research",
    featuredWeight: 76,
    tags: ["多方案对比", "深度评审"],
    samplePrompts: [
      "针对这个开放性难题提出 3 条截然不同的技术路线并逐项打分对比",
      "用正反辩论的方式推演这个新功能上线后的潜在收益与风险",
      "比较这几种架构方案在成本、延迟与可维护性上的综合表现",
    ],
  },
  "research-writing-style": {
    slug: "research-writing-style",
    displayName: "学术表达风格校准",
    summary: "贴合目标期刊或领域惯例优化行文节奏，消除生硬翻译腔与冗余表达。",
    category: "科研学术",
    iconKey: "document-writing",
    featuredWeight: 75,
    tags: ["学术风格", "去AI味", "润色"],
    samplePrompts: [
      "帮我把这段初稿改写得更贴近 Nature/Science 风格的精炼表达",
      "检查这段英文综述里有哪些过度夸张或不够严谨的措辞并给出替换",
      "统一整篇文章的术语口径和时态规范",
    ],
  },
  "oc-lit": {
    slug: "oc-lit",
    displayName: "文献检索与综述",
    summary: "快速检索高相关学术文献，梳理研究脉络、代表论文与方法演进图谱。",
    category: "科研学术",
    iconKey: "deep-research",
    featuredWeight: 84,
    tags: ["文献检索", "综述", "学术"],
    samplePrompts: [
      "检索近三年关于长上下文注意力优化的高引论文并按方法分类",
      "帮我围绕这个研究课题整理一份 15 篇必读经典文献清单",
      "对比这 5 篇相关论文在数据集、核心假设和结论上的异同",
    ],
  },
  "oc-litrag": {
    slug: "oc-litrag",
    displayName: "文献库问答检索",
    summary: "基于已沉淀的个人文献库进行精准语义检索与带页码引用的问答。",
    category: "科研学术",
    iconKey: "deep-research",
    featuredWeight: 79,
    tags: ["文献库", "知识问答", "引用"],
    samplePrompts: [
      "在我的文献库中查找所有讨论到量化误差补偿的段落并标明出处",
      "综合我收藏的这几篇论文，回答为什么该方法在小样本下更稳定",
      "提取文献库里所有用到该基准数据集的实验结果汇总成表",
    ],
  },
  "oc-cite": {
    slug: "oc-cite",
    displayName: "引用格式与校验",
    summary: "自动规范 BibTeX、APA、GB/T 7714 等参考文献格式并核对元数据完整性。",
    category: "科研学术",
    iconKey: "document-writing",
    featuredWeight: 75,
    tags: ["参考文献", "BibTeX", "引文核验"],
    samplePrompts: [
      "把这批论文链接整理成规范的 BibTeX 条目并补齐年份和期刊名",
      "将文末的参考文献列表统一转换为 GB/T 7714 国家标准格式",
      "检查正文引用编号与文末参考文献是否一一对应",
    ],
  },
  "oc-ingest": {
    slug: "oc-ingest",
    displayName: "资料入库与建档",
    summary: "将零散 PDF、笔记与网页资料批量结构化归档，沉淀为可检索知识库。",
    category: "效率工具",
    iconKey: "memory-management",
    featuredWeight: 74,
    tags: ["资料入库", "知识管理", "归档"],
    samplePrompts: [
      "把我上传的这几份行业资料解析入库并按主题打好标签",
      "整理这批会议材料的核心摘要，方便后续随时检索引用",
      "检查最近入库的资料有哪些重复文档并帮我合并归档",
    ],
  },
  "code-review": {
    slug: "code-review",
    displayName: "代码质量审查",
    summary: "从正确性、安全边界、性能与可维护性四维度审阅改动，直击关键隐患。",
    category: "研发编程",
    iconKey: "coding-suite",
    featuredWeight: 88,
    tags: ["Code Review", "安全审计", "重构"],
    samplePrompts: [
      "帮我做一次严格的代码审查，重点找出并发竞态与空指针隐患",
      "评估这次 PR 的改动范围，指出可能破坏兼容性的接口变更",
      "检查这段接口鉴权和入参校验代码是否存在安全漏洞",
    ],
  },
  debugging: {
    slug: "debugging",
    displayName: "疑难故障排查",
    summary: "通过日志证据与最小复现定位根因，告别盲目猜改，给出可验证的修复方案。",
    category: "研发编程",
    iconKey: "coding-suite",
    featuredWeight: 86,
    tags: ["排障", "根因分析", "日志"],
    samplePrompts: [
      "帮我分析这段线上报错堆栈，定位真正根因并给出最小修复方案",
      "接口偶发超时但无明显异常日志，帮我制定一步步排查命令清单",
      "这个测试在 CI 偶尔失败，帮我排查异步时序和状态污染原因",
    ],
  },
  testing: {
    slug: "testing",
    displayName: "自动化测试编写",
    summary: "围绕核心业务路径与边界条件编写高信号单测与集成测试，稳住回归质量。",
    category: "研发编程",
    iconKey: "coding-suite",
    featuredWeight: 84,
    tags: ["单元测试", "回归测试", "覆盖率"],
    samplePrompts: [
      "为这个核心服务补齐覆盖正常流、异常流和边界值的单元测试",
      "帮我把这段容易抖动的异步测试改写得稳定、快速且易于维护",
      "梳理这次需求改动的高风险路径，生成一份精简的回归测试清单",
    ],
  },
  "blog-writer": {
    slug: "blog-writer",
    displayName: "专栏与博客创作",
    summary: "把技术实践、产品思考或经验故事打磨成结构吸睛、读感流畅的深度长文。",
    category: "内容创作",
    iconKey: "document-writing",
    featuredWeight: 86,
    tags: ["公众号", "技术博客", "长文创作"],
    samplePrompts: [
      "把我们这次系统重构的复盘写成一篇有案例、有数据的深度技术博客",
      "帮我构思 5 个不标题党但足够吸引点击的专栏文章标题与导语",
      "将这份产品更新日志改写成面向普通用户的公众号推文",
    ],
  },
  "stock-analysis": {
    slug: "stock-analysis",
    displayName: "股票与财报分析",
    summary: "结合行情走势、财务报表与公告信息，输出结构清晰的个股与行业研报。",
    category: "数据分析",
    iconKey: "data-analysis",
    featuredWeight: 92,
    tags: ["财报", "金融分析", "投研"],
    samplePrompts: [
      "帮我分析苹果近四个季度的营收结构、毛利率变化与现金流表现",
      "对比两家云厂商最新季报的核心增长引擎与资本开支趋势",
      "提取这份年报中的核心风险提示与管理层业绩指引",
    ],
  },
  ths: {
    slug: "ths",
    displayName: "A股行情与投研",
    summary: "快速检索 A 股行情、板块资金与财报指标，辅助完成日常投研与复盘。",
    category: "数据分析",
    iconKey: "data-analysis",
    featuredWeight: 85,
    tags: ["A股", "行情", "板块复盘"],
    samplePrompts: [
      "梳理今天涨幅居前的行业板块及背后的核心催化逻辑",
      "查询这几只关注标的近一年估值分位与最新季报业绩增速",
      "帮我整理一份本周持仓股的关键公告与下周重要事件日历",
    ],
  },
  "manage-taskboard": {
    slug: "manage-taskboard",
    displayName: "任务看板协同",
    summary: "拆解项目目标、追踪多任务进度与阻塞风险，让复杂推进井井有条。",
    category: "效率工具",
    iconKey: "scheduled-tasks",
    featuredWeight: 81,
    tags: ["项目管理", "任务拆解", "进度追踪"],
    samplePrompts: [
      "把下个月的新版本上线计划拆解成可追踪的任务卡片与截止时间",
      "汇总当前看板上所有进行中和受阻的任务，给出优先级调整建议",
      "帮我生成一份面向团队同步的本周任务完成率简报",
    ],
  },
  "app-connectors": {
    slug: "app-connectors",
    displayName: "外部应用连接助手",
    summary: "安全调用已授权的飞书、Notion、GitHub 等外部应用，打通跨工具工作流。",
    category: "效率工具",
    iconKey: "browser",
    featuredWeight: 80,
    tags: ["连接器", "跨应用", "集成"],
    samplePrompts: [
      "帮我看看目前已经连接了哪些外部应用，分别能执行什么操作",
      "从已绑定的知识库里检索本周项目文档并汇总关键更新",
      "把刚整理好的会议待办同步整理成可直接写入项目管理工具的清单",
    ],
  },
  "connector-authoring": {
    slug: "connector-authoring",
    displayName: "自定义插件开发",
    summary: "快速定义外部 API 与 MCP 连接器规范，把你的私有系统接入助手生态。",
    category: "研发编程",
    iconKey: "skill-authoring",
    featuredWeight: 73,
    tags: ["MCP", "OpenAPI", "插件开发"],
    samplePrompts: [
      "帮我把这份内部 REST API 文档封装成标准的连接器配置",
      "检查这个自定义连接器的鉴权方式与只读/写操作权限分级是否合理",
      "为新开发的连接器编写 3 条端到端调用验证用例",
    ],
  },
  "wechat-notify": {
    slug: "wechat-notify",
    displayName: "微信消息通知",
    summary: "在长任务完成、定时巡检出结果或触发关键提醒时，第一时间推送至微信。",
    category: "自动化",
    iconKey: "scheduled-tasks",
    featuredWeight: 77,
    tags: ["微信推送", "任务提醒", "通知"],
    samplePrompts: [
      "帮我配置任务完成后的微信提醒摘要格式，只推送核心结论",
      "设计一条定时早报流程，每天整理完重点新闻后推送给我",
      "测试一下当前的微信通知通道是否工作正常",
    ],
  },
  "cursor-cli": {
    slug: "cursor-cli",
    displayName: "多引擎代码协作",
    summary: "协同调用专业编程工具完成大仓库检索、批量重构与并行代码实现。",
    category: "研发编程",
    iconKey: "coding-suite",
    featuredWeight: 76,
    tags: ["代码协作", "大仓库", "CLI"],
    samplePrompts: [
      "帮我在大仓库里定位所有调用该旧接口的位置并规划安全迁移方案",
      "并行完成前端类型定义和对应单元测试的同步更新",
      "审查这一批跨文件重构改动，确保没有遗漏引用",
    ],
  },
  "multi-model-review": {
    slug: "multi-model-review",
    displayName: "多模型交叉评审",
    summary: "引入多视角独立复核复杂方案、代码或关键文档，大幅降低盲区与遗漏。",
    category: "研发编程",
    iconKey: "coding-suite",
    featuredWeight: 78,
    tags: ["交叉复核", "方案评审", "质检"],
    samplePrompts: [
      "对这份核心架构设计方案做一次多视角交叉评审，找出隐藏风险",
      "从安全、性能与可维护性三个角度复核这段关键业务逻辑",
      "对比两版对外发布文案，综合各方意见输出最终定稿",
    ],
  },
  ssh: {
    slug: "ssh",
    displayName: "远程主机运维",
    summary: "安全诊断远程服务器状态、查看服务日志与执行规范化的运维巡检命令。",
    category: "自动化",
    iconKey: "coding-suite",
    featuredWeight: 74,
    tags: ["运维", "服务器", "巡检"],
    samplePrompts: [
      "帮我检查远程主机的磁盘、内存与核心进程健康状况",
      "排查服务重启后的最新错误日志，总结可能原因与恢复建议",
      "生成一份安全可控的线上发布与回滚操作清单",
    ],
  },
  "system-info": {
    slug: "system-info",
    displayName: "运行环境体检",
    summary: "快速查看当前工作区环境、工具链版本与资源占用，定位环境依赖问题。",
    category: "效率工具",
    iconKey: "skill-authoring",
    featuredWeight: 70,
    tags: ["环境诊断", "系统状态"],
    samplePrompts: [
      "帮我检查当前工作区已安装的开发工具版本与运行时环境",
      "排查为什么本地构建脚本提示依赖缺失并给出修复步骤",
      "汇总当前工作空间的磁盘占用情况，找出可以清理的缓存目录",
    ],
  },
  "platform-capabilities": {
    slug: "platform-capabilities",
    displayName: "平台能力向导",
    summary: "快速了解专家、技能、插件与自动化等全套能力，帮你找到最快上手路径。",
    category: "效率工具",
    iconKey: "skill-authoring",
    featuredWeight: 72,
    tags: ["新手引导", "能力介绍"],
    samplePrompts: [
      "我想用它高效完成日常办公和周报，推荐最值得先开启的能力",
      "技能、插件和专家之间有什么区别，我该怎么搭配使用",
      "教我怎么把一个常用流程沉淀成可复用的专属技能",
    ],
  },
  market: {
    slug: "market",
    displayName: "行情与市场洞察",
    summary: "追踪市场动态、竞品格局与价格走势，快速生成面向决策的商业简报。",
    category: "数据分析",
    iconKey: "data-analysis",
    featuredWeight: 79,
    tags: ["市场分析", "商业洞察", "竞品"],
    samplePrompts: [
      "梳理这个细分赛道的最新市场动态与头部玩家策略变化",
      "帮我整理一份面向管理层的季度市场机会与风险简报",
      "对比几家主要竞品的定价体系与目标客群定位",
    ],
  },
};

/** 市场分类英文/中文别名映射至 7 大消费级商店分类（完整覆盖后端 8 个 MARKETPLACE_CATEGORIES）。 */
const MARKETPLACE_CATEGORY_MAP: Readonly<Record<string, SkillStoreCategory>> = {
  "daily-tools": "效率工具",
  "skill-pack": "效率工具",
  "实用工具": "效率工具",
  "技能包合集": "效率工具",
  efficiency: "效率工具",
  productivity: "效率工具",
  tools: "效率工具",
  utility: "效率工具",
  general: "效率工具",
  "效率工具": "效率工具",
  "效率": "效率工具",
  "design-creative": "内容创作",
  "设计创意": "内容创作",
  content: "内容创作",
  creation: "内容创作",
  writing: "内容创作",
  media: "内容创作",
  design: "内容创作",
  marketing: "内容创作",
  "内容创作": "内容创作",
  "创作": "内容创作",
  "设计": "内容创作",
  "data-analysis": "数据分析",
  "finance-business": "数据分析",
  "金融商业": "数据分析",
  data: "数据分析",
  analytics: "数据分析",
  finance: "数据分析",
  business: "数据分析",
  bi: "数据分析",
  "数据分析": "数据分析",
  "数据": "数据分析",
  "商业运营": "数据分析",
  "coding-dev": "研发编程",
  "编程开发": "研发编程",
  coding: "研发编程",
  dev: "研发编程",
  development: "研发编程",
  engineering: "研发编程",
  code: "研发编程",
  programming: "研发编程",
  "研发编程": "研发编程",
  "开发": "研发编程",
  "编程": "研发编程",
  "research-academic": "科研学术",
  research: "科研学术",
  academic: "科研学术",
  science: "科研学术",
  literature: "科研学术",
  "科研学术": "科研学术",
  "科研": "科研学术",
  "学术": "科研学术",
  "office-docs": "办公文档",
  office: "办公文档",
  document: "办公文档",
  documents: "办公文档",
  docs: "办公文档",
  "办公文档": "办公文档",
  "办公": "办公文档",
  automation: "自动化",
  workflow: "自动化",
  ops: "自动化",
  devops: "自动化",
  agent: "自动化",
  "自动化": "自动化",
  "系统": "自动化",
};

const ICON_RULES: ReadonlyArray<{
  key: SkillIconAssetKey;
  category: SkillStoreCategory;
  pattern: RegExp;
}> = [
  {
    key: "pdf-tools",
    category: "办公文档",
    pattern: /(?:\b(?:pdf|ocr)\b|扫描|合同提取|论文解析)/i,
  },
  {
    key: "office-spreadsheet",
    category: "数据分析",
    pattern: /(?:\b(?:excel|xlsx|spreadsheet|csv)\b|透视表|电子表格|财务表|算表)/i,
  },
  {
    key: "slides",
    category: "内容创作",
    pattern: /(?:\b(?:slide|slides|ppt|pptx|keynote)\b|演示文稿|幻灯片|路演|汇报胶片)/i,
  },
  {
    key: "office-suite",
    category: "办公文档",
    pattern: /(?:\b(?:office|microsoft\s*365|m365|outlook|word|docx)\b|办公套件)/i,
  },
  {
    key: "site-publishing",
    category: "效率工具",
    pattern: /(?:\b(?:site-publish|deploy-site|vercel|netlify|hosting)\b|部署上线|站点发布|网页发布)/i,
  },
  {
    key: "site-design-craft",
    category: "内容创作",
    pattern: /(?:\b(?:site-design|figma|ui|ux|web\s*design|landing\s*page)\b|网页设计|界面设计|排版设计|海报设计|视觉)/i,
  },
  {
    key: "media-studio",
    category: "内容创作",
    pattern: /(?:\b(?:media|video|audio|voice|image|poster|muse|minimax)\b|生图|视频|配音|播客|多媒体|剪辑)/i,
  },
  {
    key: "deep-research",
    category: "科研学术",
    pattern: /(?:\b(?:research|paper|arxiv|academic|literature|citation|bib|science|scientific|study)\b|科研|论文|文献|学术|深度调研|研报|综述)/i,
  },
  {
    key: "data-analysis",
    category: "数据分析",
    pattern: /(?:\b(?:data|stock|finance|quant|grid|moomoo|ths|chart|analytics|metric|bi|sql|databricks)\b|数据|分析|金融|股票|财报|网格|交易|统计|指标)/i,
  },
  {
    key: "scheduled-tasks",
    category: "自动化",
    pattern: /(?:\b(?:schedule|scheduled|cron|zapier|workflow|hook|auto|automation|bot|notify|taskboard|pipeline|sync)\b|定时|巡检|自动化|工作流|提醒|通知|推送|同步)/i,
  },
  {
    key: "browser",
    category: "自动化",
    pattern: /(?:\b(?:browser|playwright|puppeteer|scrape|crawl|hubspot|crm|asana)\b|浏览器|网页操作|抓取|表单)/i,
  },
  {
    key: "coding-suite",
    category: "研发编程",
    pattern: /(?:\b(?:code|coding|dev|git|github|api|react|typescript|javascript|python|cli|sdk|debug|debugging|test|testing|review|refactor|frontend|backend|docker|k8s|ssh)\b|开发|编程|代码|工程|调试|测试|脚本|重构|审查)/i,
  },
  {
    key: "memory-management",
    category: "效率工具",
    pattern: /(?:\b(?:memory|recall|knowledge|ingest|note|notion)\b|记忆|知识库|归档|备忘)/i,
  },
  {
    key: "web-context",
    category: "效率工具",
    pattern: /(?:\b(?:web-context|web|url|article|rss|bookmark|extract)\b|网页|链接|正文提取|资讯)/i,
  },
  {
    key: "document-writing",
    category: "办公文档",
    pattern: /(?:\b(?:write|writing|blog|doc|mail|email|meeting|summary|translate|copywriting|seo)\b|写作|翻译|文档|周报|纪要|润色|草稿|公文|博客|推文)/i,
  },
  {
    key: "skill-authoring",
    category: "效率工具",
    pattern: /(?:\b(?:skill|authoring|template|prompt|plugin|connector)\b|技能|模板|提示词|插件)/i,
  },
];

const DEFAULT_ICON_BY_CATEGORY: Record<SkillStoreCategory, SkillIconAssetKey> = {
  效率工具: "skill-authoring",
  内容创作: "media-studio",
  数据分析: "data-analysis",
  研发编程: "coding-suite",
  科研学术: "deep-research",
  办公文档: "document-writing",
  自动化: "scheduled-tasks",
};

function normalizeSlugKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, "-");
}

function lookupCatalogEntry(skill: SkillMetaInput): SkillCatalogEntry | null {
  const candidates = [skill.slug, skill.name].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  for (const candidate of candidates) {
    const exact = SKILL_CATALOG_META[candidate.trim()];
    if (exact) return exact;
    const normalized = normalizeSlugKey(candidate);
    const byNorm = SKILL_CATALOG_META[normalized];
    if (byNorm) return byNorm;
  }
  return null;
}

/** 解析技能所属的 7 大消费级分类之一。 */
export function resolveSkillCategory(skill: SkillMetaInput): SkillStoreCategory {
  const catalog = lookupCatalogEntry(skill);
  if (catalog) return catalog.category;

  const rawCategory = (skill.category ?? "").trim();
  if (rawCategory) {
    const mapped =
      MARKETPLACE_CATEGORY_MAP[rawCategory] ??
      MARKETPLACE_CATEGORY_MAP[rawCategory.toLowerCase()];
    if (mapped) return mapped;
  }

  for (const tag of skill.tags ?? []) {
    const trimmed = tag.trim();
    if (!trimmed) continue;
    const mapped =
      MARKETPLACE_CATEGORY_MAP[trimmed] ??
      MARKETPLACE_CATEGORY_MAP[trimmed.toLowerCase()];
    if (mapped) return mapped;
  }

  const combined = `${skill.slug ?? ""} ${skill.name} ${(skill.tags ?? []).join(" ")} ${skill.description ?? ""}`;
  for (const rule of ICON_RULES) {
    if (rule.pattern.test(combined)) {
      return rule.category;
    }
  }
  return "效率工具";
}

/**
 * 精准匹配技能名/slug 或语义类别，返回 `/assets/skills/<key>.webp` 定制 App 图标路径。
 */
export function resolveSkillIconAsset(skill: SkillMetaInput): ResolvedSkillIconAsset {
  const catalog = lookupCatalogEntry(skill);
  if (catalog) {
    return { key: catalog.iconKey, url: skillIconUrl(catalog.iconKey) };
  }

  const tagText = (skill.tags ?? []).join(" ");
  const nameText = `${skill.slug ?? ""} ${skill.name}`;
  const fullText = `${nameText} ${tagText} ${skill.description ?? ""}`;

  // 优先匹配技能名与标签，再匹配描述全文
  for (const rule of ICON_RULES) {
    if (rule.pattern.test(nameText)) {
      return { key: rule.key, url: skillIconUrl(rule.key) };
    }
  }
  if (tagText) {
    for (const rule of ICON_RULES) {
      if (rule.pattern.test(tagText)) {
        return { key: rule.key, url: skillIconUrl(rule.key) };
      }
    }
  }
  for (const rule of ICON_RULES) {
    if (rule.pattern.test(fullText)) {
      return { key: rule.key, url: skillIconUrl(rule.key) };
    }
  }

  const category = resolveSkillCategory(skill);
  const fallbackKey = DEFAULT_ICON_BY_CATEGORY[category];
  return { key: fallbackKey, url: skillIconUrl(fallbackKey) };
}

/** 为技能或分类生成 3 条真实自然可点击的「试试这样问我」示例句。 */
export function buildCatalogSamplePrompts(
  skill: SkillMetaInput,
  displayTitle?: string,
): readonly [string, string, string] {
  const catalog = lookupCatalogEntry(skill);
  if (catalog) {
    return catalog.samplePrompts;
  }

  const title = (displayTitle?.trim() || skill.name.trim() || "这个技能").slice(0, 22);
  const useCases = (skill.useCases ?? [])
    .map((u) => u.trim())
    .filter((u) => u.length >= 4);

  const category = resolveSkillCategory(skill);
  const templatesByCategory: Record<SkillStoreCategory, readonly [string, string, string]> = {
    效率工具: [
      `帮我用「${title}」快速梳理当前手头这项任务的执行步骤与重点`,
      `结合「${title}」，把我下面提供的零散信息整理成清晰清单`,
      `演示一下「${title}」在日常工作里最省时间的典型用法`,
    ],
    内容创作: [
      `请用「${title}」为我规划一版结构清晰、风格统一的创作方案`,
      `结合「${title}」，帮我打磨这段内容并提升表达质感与可读性`,
      `基于「${title}」快速生成一份可直接对外展示的成稿初版`,
    ],
    数据分析: [
      `请用「${title}」分析我提供的这组数据，指出核心趋势与异常波动`,
      `按「${title}」的框架，生成一份面向决策层的结构化数据简报`,
      `帮我用「${title}」对比近两个周期的关键指标并给出优化建议`,
    ],
    研发编程: [
      `请用「${title}」帮我审查当前模块的实现，找出边界风险并给修复方案`,
      `基于「${title}」起草一份清晰的开发实现步骤与自检测试清单`,
      `帮我用「${title}」排查这段报错日志，定位根因并输出修复代码`,
    ],
    科研学术: [
      `请用「${title}」梳理该研究方向的最新进展并整理核心方法对比表`,
      `按「${title}」的方法，帮我精读这篇论文并提炼创新点与局限`,
      `用「${title}」拟定一份结构严谨的文献综述大纲与检索词`,
    ],
    办公文档: [
      `请用「${title}」把下面的要点整理成逻辑清晰、可直接发出的成稿`,
      `结合「${title}」润色这段汇报文稿，提炼出 3 条高管关心的结论`,
      `帮我用「${title}」起草一份结构完整的工作汇报与后续行动计划`,
    ],
    自动化: [
      `请用「${title}」把这项重复性流程拆解成可自动执行的步骤与触发条件`,
      `用「${title}」检查当前自动化流程的异常兜底和提醒机制是否完备`,
      `结合「${title}」设计一条从采集、处理到结果汇总的自动化链路`,
    ],
  };

  const base = templatesByCategory[category];
  if (useCases.length === 0) return base;

  const merged: string[] = [];
  for (const uc of useCases) {
    if (merged.length >= 3) break;
    const text = uc.endsWith("？") || uc.endsWith("。") ? uc : `帮我用「${title}」完成：${uc}`;
    if (!merged.includes(text)) merged.push(text);
  }
  for (const fallback of base) {
    if (merged.length >= 3) break;
    if (!merged.includes(fallback)) merged.push(fallback);
  }
  return [merged[0] ?? base[0], merged[1] ?? base[1], merged[2] ?? base[2]];
}

/** 计算精选推荐权重（越高越靠前；后端显式 featuredRank 1,2,3... 越小越靠前且优先于未设榜技能）。 */
export function getSkillFeaturedWeight(
  skill: SkillMetaInput & {
    featuredRank?: number | null;
    useCount30d?: number;
    users30d?: number;
    installCount?: number;
    official?: boolean;
  },
): number {
  const catalog = lookupCatalogEntry(skill);
  let organicScore = catalog ? catalog.featuredWeight : 40;
  if (skill.official) organicScore += 8;
  if (typeof skill.useCount30d === "number" && skill.useCount30d > 0) {
    organicScore += Math.min(25, Math.round(Math.log2(skill.useCount30d + 1) * 5));
  }
  if (typeof skill.users30d === "number" && skill.users30d > 0) {
    organicScore += Math.min(18, Math.round(Math.log2(skill.users30d + 1) * 4));
  } else if (typeof skill.installCount === "number" && skill.installCount > 0) {
    organicScore += Math.min(12, Math.round(Math.log2(skill.installCount + 1) * 3));
  }
  if (typeof skill.featuredRank === "number" && Number.isFinite(skill.featuredRank) && skill.featuredRank > 0) {
    // 显式精选名次（如官方 seed 的 1..26）进入独立高权重分层，确保名次越小越靠前且不被活跃度冲乱；同名次用自然分决胜。
    const rankClamped = Math.min(skill.featuredRank, 900);
    return 10000 - rankClamped * 10 + organicScore / 1000;
  }
  return organicScore;
}

/** 一次解析技能全部消费级商店元数据（展示名、摘要、分类、图标、精选权重与示例句）。 */
export function resolveSkillCatalogMeta(skill: SkillMetaInput): ResolvedSkillMeta {
  const catalog = lookupCatalogEntry(skill);
  const icon = resolveSkillIconAsset(skill);
  const category = resolveSkillCategory(skill);
  const displayName = catalog?.displayName ?? skill.name;
  const summary = (skill.description ?? "").trim() || catalog?.summary || "开箱即用的专业能力，点击查看详情与示例用法。";
  const samplePrompts = buildCatalogSamplePrompts(skill, displayName);
  return {
    displayName,
    summary,
    category,
    iconKey: icon.key,
    iconUrl: icon.url,
    featuredWeight: catalog?.featuredWeight ?? 40,
    samplePrompts,
    matchedCatalog: catalog !== null,
  };
}

/** 将 MarketplaceCard 转为 SkillMetaInput 以便统一元数据解析。 */
export function marketplaceCardToMetaInput(card: MarketplaceCard): SkillMetaInput {
  return {
    slug: card.slug,
    name: card.name || card.slug,
    description: card.description,
    tags: card.tags,
    category: card.category,
    useCases: card.useCases,
  };
}
