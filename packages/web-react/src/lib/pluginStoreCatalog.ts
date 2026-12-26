import { REMOTE_MCP_PRESETS, type RemoteMcpPreset } from "./remoteMcpPresets";

export type PluginBrandKey =
  | "github"
  | "notion"
  | "feishu"
  | "gmail"
  | "gdrive"
  | "mail"
  | "webdav"
  | "amap"
  | "baidu"
  | "tencent"
  | "bailian"
  | "bocha"
  | "dingtalk"
  | "wecom"
  | "modelscope"
  | "zsxq"
  | "weibo"
  | "zhihu"
  | "bili"
  | "douyin"
  | "literature"
  | "finance"
  | "linear"
  | "context7"
  | "deepwiki"
  | "exa"
  | "jina"
  | "pubmed"
  | "huggingface"
  | "firecrawl"
  | "microsoft"
  | "aws"
  | "cloudflare"
  | "generic";

export type PluginHeroTheme = "sky" | "mint" | "violet" | "amber" | "rose" | "slate";

export type PluginStoreSectionId = "instant" | "dev-docs" | "research-search" | "daily-work";

export interface PluginSamplePrompt {
  mention: string;
  prompt: string;
}

export interface PluginStoreMeta {
  slug: string;
  displayName: string;
  /** Original service name for saved connections, bilingual search and product matching. */
  serviceName?: string;
  tagline: string;
  description?: string;
  developer: string;
  section: PluginStoreSectionId;
  brandKey: PluginBrandKey;
  heroTheme: PluginHeroTheme;
  capabilities: readonly string[];
  samplePrompts: readonly PluginSamplePrompt[];
  popular?: boolean;
  instantInstall?: boolean;
  badgeText?: string;
  connectActionLabel?: string;
}

export interface PluginStoreFallback {
  label?: string;
  description?: string;
  developer?: string;
  section?: PluginStoreSectionId;
  category?: string | null;
  useCases?: readonly string[];
  connectActionLabel?: string;
}

export const PLUGIN_STORE_SECTIONS: ReadonlyArray<{ id: PluginStoreSectionId; label: string }> = [
  { id: "instant", label: "即装即用" },
  { id: "dev-docs", label: "研发与文档" },
  { id: "research-search", label: "科研与检索" },
  { id: "daily-work", label: "效率与日常" },
];

const SECTION_LABEL_MAP: Readonly<Record<PluginStoreSectionId, string>> = Object.fromEntries(
  PLUGIN_STORE_SECTIONS.map((s) => [s.id, s.label]),
) as Readonly<Record<PluginStoreSectionId, string>>;

export function getPluginSectionLabel(section: PluginStoreSectionId): string {
  return SECTION_LABEL_MAP[section] ?? "实用插件";
}

// Curated mature official presets surfaced directly in the Plugin Store
export const CONSUMER_STORE_PRESET_SLUGS: readonly string[] = [
  "context7",
  "deepwiki",
  "exa",
  "jina",
  "pubmed",
  "huggingface",
  "firecrawl",
  "microsoft-learn",
  "aws-docs",
  "cloudflare-docs",
  "amap-maps",
];

const TONGHUASHUN_SHARED_META = {
  displayName: "同花顺行情",
  tagline: "查看实时行情、财报要点与板块异动解读",
  description:
    "获取股票行情、公司公告与财务指标概览，帮你更高效地跟踪关注板块和梳理企业基本面信息。",
  developer: "同花顺",
  section: "research-search" as const,
  brandKey: "finance" as const,
  heroTheme: "amber" as const,
  capabilities: ["实时行情速查", "板块热点梳理", "财报关键指标", "公告要点解读"],
  samplePrompts: [
    { mention: "同花顺行情", prompt: "梳理今天消费电子板块的整体表现和资金关注度较高的个股" },
    { mention: "同花顺行情", prompt: "汇总最近一份季报里的营收增速、毛利率变化与主要业务亮点" },
    { mention: "同花顺行情", prompt: "整理我关注清单里这几家公司本周发布的重要公告摘要" },
  ],
  popular: false,
  connectActionLabel: "安装并连接",
} satisfies Omit<PluginStoreMeta, "slug">;

const CURATED_ENTRIES: readonly PluginStoreMeta[] = [
  {
    slug: "context7",
    displayName: "Context7 技术文档",
    serviceName: "Context7",
    tagline: "实时查上万开源库与框架最新官方文档",
    description: "按编程库和版本查找官方文档、接口用法和代码示例。",
    developer: "Upstash",
    section: "dev-docs",
    brandKey: "context7",
    heroTheme: "mint",
    capabilities: ["实时官方文档", "最新版本接口", "代码示例检索", "主流框架全覆盖"],
    samplePrompts: [
      { mention: "Context7", prompt: "查一下 React 19 中 useActionState 的最新用法和完整表单示例" },
      { mention: "Context7", prompt: "对比 Next.js 最新版本 App Router 的缓存配置变更与迁移要点" },
      { mention: "Context7", prompt: "帮我查 Tailwind CSS v4 自定义主题变量的标准写法" },
    ],
    popular: true,
    instantInstall: true,
    badgeText: "免配置",
    connectActionLabel: "一键启用",
  },
  {
    slug: "deepwiki",
    displayName: "DeepWiki 代码解读",
    serviceName: "DeepWiki",
    tagline: "深度解析任意 GitHub 开源仓库架构与源码",
    description: "输入公开的 GitHub 仓库，了解项目结构、模块依赖和关键代码的工作方式。",
    developer: "Devin",
    section: "dev-docs",
    brandKey: "deepwiki",
    heroTheme: "violet",
    capabilities: ["仓库架构梳理", "模块依赖解析", "源码问答定位", "快速上手开源项目"],
    samplePrompts: [
      { mention: "DeepWiki", prompt: "帮我梳理 vercel/ai 仓库的整体目录结构与流式响应核心链路" },
      { mention: "DeepWiki", prompt: "解释一下 langchain-ai/langgraph 是如何管理状态图与持久化检查点的" },
      { mention: "DeepWiki", prompt: "分析 vitejs/vite 在开发模式下的模块热更新实现原理" },
    ],
    popular: true,
    instantInstall: true,
    badgeText: "免配置",
    connectActionLabel: "一键启用",
  },
  {
    slug: "exa",
    displayName: "Exa AI 搜索",
    tagline: "高质量语义搜索，精准发现深度内容与研究线索",
    description:
      "免配置直连高质量语义搜索引擎，按真实语义理解问题而非简单词面匹配，快速找到权威博客、技术长文与行业研报。",
    developer: "Exa",
    section: "research-search",
    brandKey: "exa",
    heroTheme: "sky",
    capabilities: ["语义全网搜索", "权威信源发现", "网页正文精读", "行业调研辅助"],
    samplePrompts: [
      { mention: "Exa AI 搜索", prompt: "搜索近期关于大模型长上下文推理优化的深度技术文章并提炼核心方案" },
      { mention: "Exa AI 搜索", prompt: "找几篇对比主流向量数据库生产成本与延迟的实测评测" },
      { mention: "Exa AI 搜索", prompt: "调研今年海外最受关注的 AI 编程助手产品进展与定价策略" },
    ],
    popular: true,
    instantInstall: true,
    badgeText: "免配置",
    connectActionLabel: "一键启用",
  },
  {
    slug: "jina",
    displayName: "Jina 网页与论文",
    tagline: "网页正文精读、页面截图与 arXiv 论文检索",
    description:
      "一键将杂乱网页净化为清晰易读的正文，支持查看页面截图与实时检索 arXiv 学术预印本，兼顾资料阅读与科研追踪。",
    developer: "Jina AI",
    section: "research-search",
    brandKey: "jina",
    heroTheme: "mint",
    capabilities: ["网页正文精读", "页面截图抓取", "arXiv 论文检索", "长文结构化摘要"],
    samplePrompts: [
      { mention: "Jina 网页与论文", prompt: "精读这篇技术博客并提炼出核心架构设计与可复用的实践清单" },
      { mention: "Jina 网页与论文", prompt: "检索 arXiv 近一个月关于多智能体协作的高质量论文并按方向归类" },
      { mention: "Jina 网页与论文", prompt: "读取这个产品官网更新页，帮我总结本季度上线的新功能亮点" },
    ],
    popular: true,
    instantInstall: true,
    badgeText: "免配置",
    connectActionLabel: "一键启用",
  },
  {
    slug: "pubmed",
    displayName: "PubMed 医学文献",
    tagline: "检索权威生物医学与生命科学论文摘要和全文",
    description:
      "免配置直连全球权威生物医学文献库，按疾病、药物、临床试验或作者快速检索最新期刊研究，辅助文献综述与循证查询。",
    developer: "PubMed",
    section: "research-search",
    brandKey: "pubmed",
    heroTheme: "sky",
    capabilities: ["生物医学检索", "临床研究摘要", "期刊全文线索", "文献综述辅助"],
    samplePrompts: [
      { mention: "PubMed 医学文献", prompt: "检索近两年关于 GLP-1 类药物心血管保护作用的关键临床研究摘要" },
      { mention: "PubMed 医学文献", prompt: "查找睡眠节律与认知退化关联的高引用综述论文并总结主要结论" },
      { mention: "PubMed 医学文献", prompt: "对比近三年肿瘤免疫联合疗法在非小细胞肺癌中的代表性试验结果" },
    ],
    popular: true,
    instantInstall: true,
    badgeText: "免配置",
    connectActionLabel: "一键启用",
  },
  {
    slug: "huggingface",
    displayName: "Hugging Face 模型库",
    serviceName: "Hugging Face",
    tagline: "发现热门开源大模型、数据集、论文与体验应用",
    description: "查找开源模型、数据集和论文，比较模型用途和许可条件，浏览在线演示。",
    developer: "Hugging Face",
    section: "research-search",
    brandKey: "huggingface",
    heroTheme: "amber",
    capabilities: ["开源模型检索", "数据集速查", "每日 AI 论文", "热门应用发现"],
    samplePrompts: [
      { mention: "Hugging Face", prompt: "帮我筛选本周下载量最高的开源代码大模型，对比参数规模与开源协议" },
      { mention: "Hugging Face", prompt: "找几个高质量的中文多轮对话微调数据集，说明数据量与特点" },
      { mention: "Hugging Face", prompt: "汇总 Hugging Face 今日热门 AI 论文，用通俗语言概括各自创新点" },
    ],
    popular: true,
    instantInstall: true,
    badgeText: "免配置",
    connectActionLabel: "一键启用",
  },
  {
    slug: "firecrawl",
    displayName: "Firecrawl 网页采集",
    tagline: "把复杂网页转为干净正文与结构化数据清单",
    description:
      "免配置高效采集网页内容，自动去除广告与杂乱排版，把多页文档、价格表或长公告整理成清晰的结构化笔记与表格。",
    developer: "Firecrawl",
    section: "research-search",
    brandKey: "firecrawl",
    heroTheme: "amber",
    capabilities: ["复杂网页采集", "正文降噪整理", "结构化信息提取", "多页站点梳理"],
    samplePrompts: [
      { mention: "Firecrawl 网页采集", prompt: "提取这个软件定价页面的所有套餐档位、核心权益与计费方式，整理成对比表" },
      { mention: "Firecrawl 网页采集", prompt: "采集这份线上帮助中心的入门指南，合并成一份便于阅读的摘要" },
      { mention: "Firecrawl 网页采集", prompt: "把这篇行业白皮书网页中的关键数据指标和结论按章节提取出来" },
    ],
    popular: false,
    instantInstall: true,
    badgeText: "免配置",
    connectActionLabel: "一键启用",
  },
  {
    slug: "microsoft-learn",
    displayName: "微软开发文档",
    serviceName: "Microsoft Learn",
    tagline: "实时检索微软官方文档、云服务指南与代码示例",
    description: "查阅微软官方文档，查找 Azure、Windows、.NET 等平台的开发指南和代码示例。",
    developer: "Microsoft",
    section: "dev-docs",
    brandKey: "microsoft",
    heroTheme: "sky",
    capabilities: ["微软官方文档", "Azure 架构指南", "权威代码示例", "排错方案检索"],
    samplePrompts: [
      { mention: "Microsoft Learn", prompt: "查一下 Azure Container Apps 配置自动扩缩容与自定义域名的官方步骤" },
      { mention: "Microsoft Learn", prompt: "帮我检索 TypeScript 官方手册里关于类型收窄的最佳实践与示例" },
      { mention: "Microsoft Learn", prompt: "总结 .NET 9 中针对轻量服务性能优化的核心新特性与示例代码" },
    ],
    popular: false,
    instantInstall: true,
    badgeText: "免配置",
    connectActionLabel: "一键启用",
  },
  {
    slug: "aws-docs",
    displayName: "AWS 知识库",
    tagline: "查阅 AWS 官方文档、云服务参数与架构指南",
    description:
      "免配置直连 AWS 官方知识库，实时获取云服务配置规范、权限策略模板与高可用架构设计指南，降低云端排错成本。",
    developer: "AWS",
    section: "dev-docs",
    brandKey: "aws",
    heroTheme: "amber",
    capabilities: ["云服务手册", "架构最佳实践", "权限策略参考", "故障排查指引"],
    samplePrompts: [
      { mention: "AWS 知识库", prompt: "查一下 Amazon S3 跨区域复制的权限配置要点和常见注意事项" },
      { mention: "AWS 知识库", prompt: "对比 AWS Lambda 与 ECS Fargate 在高并发短任务场景下的选型建议" },
      { mention: "AWS 知识库", prompt: "整理 Amazon RDS PostgreSQL 开启只读副本与自动备份的官方最佳实践" },
    ],
    popular: false,
    instantInstall: true,
    badgeText: "免配置",
    connectActionLabel: "一键启用",
  },
  {
    slug: "cloudflare-docs",
    displayName: "Cloudflare 文档",
    tagline: "查 Workers、Pages 与边缘网络官方指南",
    description:
      "免配置直连 Cloudflare 开发者文档，快速查阅 Workers、Pages、R2 对象存储、D1 数据库与边缘安全防护的最新配置。",
    developer: "Cloudflare",
    section: "dev-docs",
    brandKey: "cloudflare",
    heroTheme: "amber",
    capabilities: ["Workers 开发文档", "R2 与 D1 存储", "边缘网络配置", "安全规则参考"],
    samplePrompts: [
      { mention: "Cloudflare 文档", prompt: "查一下 Cloudflare Workers 绑定 R2 存储桶和配置定时任务的完整写法" },
      { mention: "Cloudflare 文档", prompt: "帮我整理 Cloudflare Pages 接入自定义域名与分环境配置变量的步骤" },
      { mention: "Cloudflare 文档", prompt: "解释 Cloudflare D1 数据库的读写限制以及本地调试迁移命令" },
    ],
    popular: false,
    instantInstall: true,
    badgeText: "免配置",
    connectActionLabel: "一键启用",
  },
  {
    slug: "amap-maps",
    displayName: "高德地图",
    tagline: "查实时天气、找周边好去处与精准路线规划",
    description:
      "接入高德地图出行服务，在对话中随时查询城市天气、搜索高分餐厅与景点，并规划驾车、公交或步行路线。",
    developer: "高德地图",
    section: "daily-work",
    brandKey: "amap",
    heroTheme: "sky",
    capabilities: ["实时天气查询", "周边吃喝玩乐", "多方式路线规划", "地点距离测算"],
    samplePrompts: [
      { mention: "高德地图", prompt: "查今天上海陆家嘴天气，并推荐周边评分高的安静咖啡馆" },
      { mention: "高德地图", prompt: "帮我规划从北京南站到国贸的地铁和打车方案，对比耗时" },
      { mention: "高德地图", prompt: "找一下杭州西湖附近适合亲子游玩的景点，排一条顺路半日游路线" },
    ],
    popular: true,
    instantInstall: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "github",
    displayName: "GitHub 仓库检索",
    serviceName: "GitHub",
    tagline: "检索代码仓库、梳理变更记录与协作进度",
    description: "连接 GitHub 后，浏览仓库代码，查找问题讨论，总结合并请求中的改动。",
    developer: "GitHub",
    section: "dev-docs",
    brandKey: "github",
    heroTheme: "slate",
    capabilities: ["代码仓库检索", "Issue 与 PR 梳理", "提交记录查看", "项目进度汇总"],
    samplePrompts: [
      { mention: "GitHub", prompt: "汇总我最近一周参与的 Pull Request，列出待回复的评审意见" },
      { mention: "GitHub", prompt: "查一下仓库里标为高优先级的未关闭 Issue，按模块归类" },
      { mention: "GitHub", prompt: "对比最近两次发布之间的提交记录，帮我整理一份更新日志" },
    ],
    popular: true,
    connectActionLabel: "一键授权安装",
  },
  {
    slug: "linear",
    displayName: "Linear 任务管理",
    serviceName: "Linear",
    tagline: "跟进研发任务与迭代节奏，快速整理项目进度",
    description: "连接团队空间后，查看任务负责人和进度，汇总本轮迭代中尚未解决的问题。",
    developer: "Linear",
    section: "dev-docs",
    brandKey: "linear",
    heroTheme: "violet",
    capabilities: ["任务状态检索", "迭代进度汇总", "需求拆分辅助", "阻塞项提醒"],
    samplePrompts: [
      { mention: "Linear", prompt: "汇总本周期还没完成的高优先级任务，标出当前负责人和阻塞原因" },
      { mention: "Linear", prompt: "整理我名下待处理的缺陷单，按影响范围给出处理顺序建议" },
      { mention: "Linear", prompt: "根据上周完成的任务记录，帮我写一份简洁的团队研发周报" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "notion",
    displayName: "Notion 知识库",
    serviceName: "Notion",
    tagline: "搜索笔记、整理知识库并自动沉淀会议纪要",
    description: "连接工作区后，搜索笔记和项目文档，汇总数据库内容，整理会议纪要。",
    developer: "Notion",
    section: "daily-work",
    brandKey: "notion",
    heroTheme: "slate",
    capabilities: ["文档全文检索", "知识库整理", "会议纪要归档", "任务看板查询"],
    samplePrompts: [
      { mention: "Notion", prompt: "找出我上个月的产品评审笔记，提炼出还没落地的待办事项" },
      { mention: "Notion", prompt: "把今天的项目讨论整理成结构化会议纪要，按结论和行动项分栏" },
      { mention: "Notion", prompt: "搜索知识库里关于新员工入职的文档，汇总成一份快速指南" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "feishu",
    displayName: "飞书",
    tagline: "联动飞书文档、日程与表格，团队协作更省心",
    description:
      "连接飞书后，助手可帮你检索云文档与知识库、整理多维表格数据，并快速梳理近期会议安排。",
    developer: "飞书",
    section: "daily-work",
    brandKey: "feishu",
    heroTheme: "mint",
    capabilities: ["云文档检索", "多维表格梳理", "团队知识库", "日程与纪要"],
    samplePrompts: [
      { mention: "飞书", prompt: "查一下本周的团队周报文档，帮我提炼各小组的关键进展与风险" },
      { mention: "飞书", prompt: "从需求排期多维表格里筛选本周即将到期的事项并按负责人汇总" },
      { mention: "飞书", prompt: "结合今天的日程和相关飞书文档，帮我准备下午会议的开场提纲" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "imap",
    displayName: "邮箱",
    tagline: "智能整理收件箱、提炼重要邮件并起草回复",
    description:
      "连接个人或工作邮箱后，可快速汇总未读重要邮件、查找历史往来与附件线索，并帮你起草得体的回复。",
    developer: "邮件服务",
    section: "daily-work",
    brandKey: "mail",
    heroTheme: "rose",
    capabilities: ["未读邮件摘要", "历史信件检索", "账单与行程提取", "邮件草稿撰写"],
    samplePrompts: [
      { mention: "邮箱", prompt: "帮我梳理今天收到的未读邮件，标出需要优先回复的事项" },
      { mention: "邮箱", prompt: "找一下最近三个月的机票和酒店确认邮件，整理成行程清单" },
      { mention: "邮箱", prompt: "根据客户刚发来的需求变更邮件，帮我起草一封礼貌清晰的确认回复" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "webdav",
    displayName: "网盘与云存储",
    tagline: "浏览云端文件夹，随时查找并整理常用资料",
    description:
      "接入个人云盘或私有存储目录，在对话中直接查找文件、归纳资料目录并辅助整理学习与工作素材。",
    developer: "云存储",
    section: "daily-work",
    brandKey: "webdav",
    heroTheme: "sky",
    capabilities: ["云端目录浏览", "文档资料查找", "素材归纳整理", "多端文件同步"],
    samplePrompts: [
      { mention: "网盘与云存储", prompt: "帮我看看工作资料文件夹里最近一周新增了哪些文档" },
      { mention: "网盘与云存储", prompt: "找一下去年整理的季度总结材料，列出主要文件名和位置" },
      { mention: "网盘与云存储", prompt: "梳理一下我的学习资料目录，给出一套更清晰的分类整理建议" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "knowledge-planet",
    displayName: "知识星球",
    tagline: "沉淀星球精华帖，高效梳理圈子问答与观点",
    description:
      "授权知识星球账号后，可浏览已加入的星球动态、提炼高价值精华帖与问答讨论，帮你更快吸收圈内干货。",
    developer: "知识星球",
    section: "research-search",
    brandKey: "zsxq",
    heroTheme: "mint",
    capabilities: ["星球精华汇总", "主题帖检索", "问答观点提炼", "圈子动态追踪"],
    samplePrompts: [
      { mention: "知识星球", prompt: "总结我关注的星球本周最热门的 5 条精华帖和核心观点" },
      { mention: "知识星球", prompt: "搜一下星球里近期关于个人效率工具的讨论，整理成一份清单" },
      { mention: "知识星球", prompt: "把最近一周未读的问答按主题归类，挑出最值得精读的几条" },
    ],
    popular: false,
    connectActionLabel: "扫码授权安装",
  },
  {
    slug: "weibo",
    displayName: "微博",
    tagline: "追踪实时热点话题，速览关注动态与舆论风向",
    description:
      "连接微博账号后，可快速了解当下热搜脉络、梳理关注博主的近期分享，并帮你提炼话题讨论焦点。",
    developer: "微博",
    section: "daily-work",
    brandKey: "weibo",
    heroTheme: "amber",
    capabilities: ["实时热点速览", "关注动态梳理", "话题讨论总结", "精选内容查找"],
    samplePrompts: [
      { mention: "微博", prompt: "帮我看看今天微博上有哪些值得关注的科技和数码热点" },
      { mention: "微博", prompt: "汇总我关注的几位财经博主这周分享的核心观点" },
      { mention: "微博", prompt: "搜一下大家对最新上映电影的真实评价，总结主要好评和槽点" },
    ],
    popular: false,
    connectActionLabel: "扫码授权安装",
  },
  {
    slug: "zhihu",
    displayName: "知乎",
    tagline: "检索高赞深度回答，快速梳理专业问答与见解",
    description:
      "连接知乎账号后，可围绕关心的问题收集多方高赞回答、整理收藏夹干货，帮你更全面地理解复杂话题。",
    developer: "知乎",
    section: "research-search",
    brandKey: "zhihu",
    heroTheme: "sky",
    capabilities: ["高赞回答归纳", "专栏文章检索", "收藏夹整理", "多方观点对比"],
    samplePrompts: [
      { mention: "知乎", prompt: "搜一下知乎上关于选购人体工学椅的高赞建议，整理出避坑要点" },
      { mention: "知乎", prompt: "帮我梳理近期关于远程办公效率的高赞回答，总结可落地的方法" },
      { mention: "知乎", prompt: "整理我最近收藏的知乎文章，按学习主题输出一份精简笔记" },
    ],
    popular: false,
    connectActionLabel: "扫码授权安装",
  },
  {
    slug: "bili-account",
    displayName: "哔哩哔哩",
    tagline: "同步 B 站收藏与动态，快速提炼长视频看点",
    description:
      "扫码连接哔哩哔哩账号后，可查阅关注 UP 主更新与个人收藏夹，并帮你提炼长视频的核心内容与章节重点。",
    developer: "哔哩哔哩",
    section: "daily-work",
    brandKey: "bili",
    heroTheme: "rose",
    capabilities: ["关注动态速览", "收藏夹整理", "视频要点提炼", "热门内容发现"],
    samplePrompts: [
      { mention: "哔哩哔哩", prompt: "看看我关注的 UP 主这周更新了哪些值得一看的干货视频" },
      { mention: "哔哩哔哩", prompt: "帮我整理收藏夹里的学习类视频，挑出最适合周末先看的 3 个" },
      { mention: "哔哩哔哩", prompt: "搜一下 B 站近期口碑最好的摄影入门教程并总结各自亮点" },
    ],
    popular: false,
    connectActionLabel: "扫码授权安装",
  },
  {
    slug: "bili",
    displayName: "哔哩哔哩视频助手",
    tagline: "提取 B 站视频字幕与要点，长视频几分钟读完",
    description:
      "快速读取哔哩哔哩视频信息与字幕内容，将一小时的课程、访谈或评测整理成清晰易读的文字笔记。",
    developer: "哔哩哔哩",
    section: "daily-work",
    brandKey: "bili",
    heroTheme: "rose",
    capabilities: ["字幕内容提取", "长视频大纲总结", "核心金句摘录", "学习笔记生成"],
    samplePrompts: [
      { mention: "哔哩哔哩视频助手", prompt: "帮我总结这个 B 站公开课视频的核心论点，并列出时间戳章节" },
      { mention: "哔哩哔哩视频助手", prompt: "提取这段数码评测视频里的实测数据对比和最终购买建议" },
      { mention: "哔哩哔哩视频助手", prompt: "把这期播客视频改写成一篇结构清晰、方便复盘的文字笔记" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "douyin",
    displayName: "抖音",
    tagline: "洞察短视频流行趋势，提炼热门灵感与评论",
    description:
      "扫码连接抖音账号后，可浏览热门话题与创作者动态，快速梳理爆款内容结构与观众讨论焦点。",
    developer: "抖音",
    section: "daily-work",
    brandKey: "douyin",
    heroTheme: "rose",
    capabilities: ["热门趋势洞察", "创作者动态", "评论焦点总结", "选题灵感整理"],
    samplePrompts: [
      { mention: "抖音", prompt: "总结近期抖音上咖啡探店类热门视频的常见开头和叙事节奏" },
      { mention: "抖音", prompt: "看看我关注的美食创作者这周发了哪些适合在家复刻的菜谱" },
      { mention: "抖音", prompt: "梳理一下大家在热门户外露营视频评论区最常问的装备问题" },
    ],
    popular: false,
    connectActionLabel: "扫码授权安装",
  },
  {
    slug: "literature-db",
    displayName: "学术文献库",
    tagline: "一站式检索中英文论文，快速梳理研究脉络",
    description:
      "连接个人机构或学术文献库账号后，可按主题查找核心期刊与学位论文，辅助归纳摘要与综述框架。",
    developer: "学术文献服务",
    section: "research-search",
    brandKey: "literature",
    heroTheme: "violet",
    capabilities: ["中英文论文检索", "摘要重点提炼", "综述脉络梳理", "参考文献整理"],
    samplePrompts: [
      { mention: "学术文献库", prompt: "检索近三年关于多模态医学影像诊断的代表性论文并归纳主要方法" },
      { mention: "学术文献库", prompt: "帮我对比这几篇文献的实验设计与核心结论，整理成一张对比表" },
      { mention: "学术文献库", prompt: "围绕新能源储能材料方向，梳理一份入门必读文献清单" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "google-gmail",
    displayName: "Gmail 邮箱",
    serviceName: "Gmail",
    tagline: "一键授权连接 Gmail，搜索阅读邮件并辅助起草与发信",
    description: "按发件人、主题或日期搜索邮件，提取待办事项。保存草稿、发送或归档前均需确认。",
    developer: "Google",
    section: "daily-work",
    brandKey: "gmail",
    heroTheme: "rose",
    capabilities: ["邮件全文检索", "会话脉络总结", "草稿与发信确认", "标签归档管理"],
    samplePrompts: [
      { mention: "Gmail", prompt: "检索最近 7 天未读重要邮件，按发件人和主题整理出一份待办清单" },
      { mention: "Gmail", prompt: "找出上个月和客户往来的合同讨论邮件，总结最新确认的条款" },
      { mention: "Gmail", prompt: "帮我起草一封项目进度同步邮件草稿，确认无误后再发送" },
    ],
    popular: true,
    connectActionLabel: "一键授权",
  },
  {
    slug: "google-drive",
    displayName: "Google 云端硬盘",
    serviceName: "Google Drive",
    tagline: "一键授权连接云端硬盘，检索文件并协助整理目录",
    description: "按文件名、类型或修改时间查找文件，查看评论。新建文件夹、重命名或复制前均需确认。",
    developer: "Google",
    section: "daily-work",
    brandKey: "gdrive",
    heroTheme: "sky",
    capabilities: ["云盘文件检索", "元数据与评论查看", "目录新建与整理", "安全确认写入"],
    samplePrompts: [
      { mention: "Google Drive", prompt: "搜索最近两周修改过的项目方案文档，列出文件名、修改时间和链接" },
      { mention: "Google Drive", prompt: "查看这篇季度复盘文档上的最新评论，归纳出待修改事项" },
      { mention: "Google Drive", prompt: "在我的云盘下新建一个 Q4 复盘文件夹并复制模板文件进去" },
    ],
    popular: true,
    connectActionLabel: "一键授权",
  },
  {
    slug: "tonghuashun",
    ...TONGHUASHUN_SHARED_META,
  },
  {
    slug: "ths",
    ...TONGHUASHUN_SHARED_META,
  },
];

export const PLUGIN_STORE_CATALOG: Readonly<Record<string, PluginStoreMeta>> = Object.fromEntries(
  CURATED_ENTRIES.map((entry) => [entry.slug, entry]),
);

const EXACT_BRAND_BY_SLUG: Readonly<Record<string, PluginBrandKey>> = {
  context7: "context7",
  deepwiki: "deepwiki",
  exa: "exa",
  "exa-search": "exa",
  jina: "jina",
  "jina-reader": "jina",
  pubmed: "pubmed",
  huggingface: "huggingface",
  "hugging-face": "huggingface",
  hf: "huggingface",
  firecrawl: "firecrawl",
  "microsoft-learn": "microsoft",
  microsoft: "microsoft",
  mslearn: "microsoft",
  "aws-docs": "aws",
  aws: "aws",
  "aws-knowledge": "aws",
  "cloudflare-docs": "cloudflare",
  cloudflare: "cloudflare",
  github: "github",
  notion: "notion",
  feishu: "feishu",
  "feishu-official-mcp": "feishu",
  lark: "feishu",
  imap: "mail",
  mail: "mail",
  email: "mail",
  gmail: "gmail",
  "google-gmail": "gmail",
  "google-drive": "gdrive",
  gdrive: "gdrive",
  outlook: "mail",
  webdav: "webdav",
  nextcloud: "webdav",
  owncloud: "webdav",
  amap: "amap",
  "amap-maps": "amap",
  "bailian-amap-maps": "amap",
  baidu: "baidu",
  "baidu-maps": "baidu",
  tencent: "tencent",
  "tencent-maps": "tencent",
  bailian: "bailian",
  "bailian-websearch": "bailian",
  "bailian-webfetch": "bailian",
  "bailian-custom": "bailian",
  bocha: "bocha",
  "bocha-search": "bocha",
  dingtalk: "dingtalk",
  "dingtalk-mcp-plaza": "dingtalk",
  wecom: "wecom",
  "wecom-official-mcp": "wecom",
  wxwork: "wecom",
  modelscope: "modelscope",
  "modelscope-hosted": "modelscope",
  "knowledge-planet": "zsxq",
  zsxq: "zsxq",
  weibo: "weibo",
  zhihu: "zhihu",
  bili: "bili",
  "bili-account": "bili",
  bilibili: "bili",
  douyin: "douyin",
  tiktok: "douyin",
  literature: "literature",
  "literature-db": "literature",
  arxiv: "literature",
  cnki: "literature",
  scholar: "literature",
  tonghuashun: "finance",
  ths: "finance",
  finance: "finance",
  stock: "finance",
  eastmoney: "finance",
  linear: "linear",
};

const BRAND_KEYWORD_RULES: ReadonlyArray<readonly [RegExp, PluginBrandKey]> = [
  [/context7/, "context7"],
  [/deepwiki/, "deepwiki"],
  [/\bexa\b|exa\.ai/, "exa"],
  [/\bjina\b|jina\.ai/, "jina"],
  [/pubmed|医学文献/, "pubmed"],
  [/huggingface|hugging[\s-]?face/, "huggingface"],
  [/firecrawl/, "firecrawl"],
  [/microsoft|mslearn|azure/, "microsoft"],
  [/\baws\b|amazon\s+web/, "aws"],
  [/cloudflare/, "cloudflare"],
  [/github/, "github"],
  [/notion/, "notion"],
  [/feishu|lark|飞书/, "feishu"],
  [/amap|高德/, "amap"],
  [/baidu|百度/, "baidu"],
  [/tencent|腾讯/, "tencent"],
  [/bailian|dashscope|百炼|通义/, "bailian"],
  [/bocha|博查/, "bocha"],
  [/dingtalk|钉钉/, "dingtalk"],
  [/wecom|wxwork|企业微信|企微/, "wecom"],
  [/modelscope|魔搭/, "modelscope"],
  [/knowledge-planet|zsxq|知识星球|星球/, "zsxq"],
  [/weibo|微博/, "weibo"],
  [/zhihu|知乎/, "zhihu"],
  [/bili|哔哩|b站/, "bili"],
  [/douyin|抖音/, "douyin"],
  [/literature|paper|scholar|arxiv|cnki|文献|论文|学术/, "literature"],
  [/tonghuashun|\bths\b|finance|stock|quant|同花顺|行情|股票|财报|财经|金融/, "finance"],
  [/linear/, "linear"],
  [/google-?drive|gdrive|云端硬盘/, "gdrive"],
  [/gmail/, "gmail"],
  [/webdav|nextcloud|网盘|云盘|云存储/, "webdav"],
  [/imap|smtp|mail|email|邮箱|邮件/, "mail"],
];

const MARKETPLACE_CATEGORY_TO_SECTION: Readonly<Record<string, PluginStoreSectionId>> = {
  "office-docs": "daily-work",
  "coding-dev": "dev-docs",
  "data-analysis": "research-search",
  "research-academic": "research-search",
  "finance-business": "research-search",
  "design-creative": "daily-work",
};

export function resolvePluginBrandKey(slug: string, label?: string): PluginBrandKey {
  const normalizedSlug = slug.trim().toLowerCase();
  const exact = EXACT_BRAND_BY_SLUG[normalizedSlug];
  if (exact) return exact;

  const haystack = `${normalizedSlug} ${(label ?? "").trim().toLowerCase()}`.trim();
  if (!haystack) return "generic";

  for (const [pattern, brand] of BRAND_KEYWORD_RULES) {
    if (pattern.test(haystack)) return brand;
  }
  return "generic";
}

function inferSectionFromBrand(
  brand: PluginBrandKey,
  haystack: string,
  category?: string | null,
): PluginStoreSectionId {
  if (category && MARKETPLACE_CATEGORY_TO_SECTION[category]) {
    return MARKETPLACE_CATEGORY_TO_SECTION[category];
  }
  switch (brand) {
    case "context7":
    case "deepwiki":
    case "microsoft":
    case "aws":
    case "cloudflare":
    case "github":
    case "linear":
    case "modelscope":
      return "dev-docs";
    case "exa":
    case "jina":
    case "pubmed":
    case "huggingface":
    case "firecrawl":
    case "literature":
    case "finance":
    case "zhihu":
    case "zsxq":
    case "bocha":
    case "bailian":
      return "research-search";
    case "amap":
    case "baidu":
    case "tencent":
    case "feishu":
    case "notion":
    case "gmail":
    case "gdrive":
    case "mail":
    case "webdav":
    case "dingtalk":
    case "wecom":
    case "weibo":
    case "bili":
    case "douyin":
      return "daily-work";
    default: {
      if (/文档|代码|仓库|开发|架构|云服务|sdk|api|研发/.test(haystack)) return "dev-docs";
      if (/论文|文献|科研|检索|搜索|语义|医学|学术|模型|行情|股票|财报|采集/.test(haystack)) {
        return "research-search";
      }
      return "daily-work";
    }
  }
}

function inferHeroTheme(brand: PluginBrandKey, section: PluginStoreSectionId): PluginHeroTheme {
  switch (brand) {
    case "github":
    case "notion":
      return "slate";
    case "context7":
    case "jina":
    case "feishu":
    case "tencent":
    case "wecom":
    case "zsxq":
      return "mint";
    case "deepwiki":
    case "bailian":
    case "modelscope":
    case "literature":
    case "linear":
      return "violet";
    case "huggingface":
    case "firecrawl":
    case "aws":
    case "cloudflare":
    case "weibo":
    case "finance":
      return "amber";
    case "mail":
    case "gmail":
    case "bili":
    case "douyin":
      return "rose";
    case "exa":
    case "pubmed":
    case "microsoft":
    case "amap":
    case "baidu":
    case "bocha":
    case "dingtalk":
    case "gdrive":
    case "webdav":
    case "zhihu":
      return "sky";
    default: {
      if (section === "dev-docs") return "violet";
      if (section === "research-search") return "sky";
      return "mint";
    }
  }
}

function sanitizeConsumerLabel(rawLabel: string, slug: string): string {
  const cleaned = rawLabel
    .replace(/\s*[·•-]\s*$/g, "")
    .replace(/(?:官方|远程|托管)\s*MCP/gi, "")
    .replace(/\bRemote\s*MCP\b/gi, "")
    .replace(/\bMCP\b/gi, "")
    .replace(/\(\s*(?:WebSearch|WebFetch|One Key)\s*\)/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[·•\-—\s]+|[·•\-—\s]+$/g, "")
    .trim();
  return cleaned || rawLabel.trim() || slug;
}

const TECHNICAL_JARGON_RE =
  /\b(?:MCP|SSE|Streamable\s*HTTP|Bearer|Query\s*Key)\b|声明式|受管浏览器/i;

function sanitizeConsumerTagline(rawDescription: string | undefined, displayName: string): string {
  const fallbackText = `连接${displayName}，在对话中随时获取所需信息`;
  const trimmed = rawDescription?.trim();
  if (!trimmed) return fallbackText;
  if (TECHNICAL_JARGON_RE.test(trimmed)) {
    return fallbackText;
  }
  return trimmed.length > 42 ? `${trimmed.slice(0, 41)}…` : trimmed;
}

export function getPluginStoreMeta(slug: string, fallback?: PluginStoreFallback): PluginStoreMeta {
  const normalizedSlug = slug.trim().toLowerCase();
  const curated = PLUGIN_STORE_CATALOG[normalizedSlug];
  if (curated) return curated;

  const displayName = sanitizeConsumerLabel(fallback?.label ?? "", slug.trim() || "插件");
  const brandKey = resolvePluginBrandKey(normalizedSlug, fallback?.label);
  const haystack = `${normalizedSlug} ${displayName} ${fallback?.description ?? ""}`.toLowerCase();
  const section = fallback?.section ?? inferSectionFromBrand(brandKey, haystack, fallback?.category);
  const heroTheme = inferHeroTheme(brandKey, section);
  const tagline = sanitizeConsumerTagline(fallback?.description, displayName);
  const rawDescription = fallback?.description?.trim();
  const description =
    rawDescription && !TECHNICAL_JARGON_RE.test(rawDescription)
      ? rawDescription
      : `接入${displayName}后，可在对话中直接查询相关数据、整理重点并辅助完成日常任务。`;

  const cleanUseCases = (fallback?.useCases ?? [])
    .map((u) => u.trim())
    .filter((u) => u.length > 0 && !TECHNICAL_JARGON_RE.test(u));

  const samplePrompts: PluginSamplePrompt[] =
    cleanUseCases.length > 0
      ? cleanUseCases.slice(0, 3).map((prompt) => ({ mention: displayName, prompt }))
      : [
          { mention: displayName, prompt: `帮我查看${displayName}里的最新动态，并整理出重点摘要` },
          { mention: displayName, prompt: `在${displayName}中按主题检索相关资料，列出最值得关注的内容` },
          { mention: displayName, prompt: `结合${displayName}的信息，帮我梳理一份清晰的行动清单` },
        ];

  return {
    slug: slug.trim() || normalizedSlug,
    displayName,
    tagline,
    description,
    developer: fallback?.developer?.trim() || "扩展插件",
    section,
    brandKey,
    heroTheme,
    capabilities: [getPluginSectionLabel(section), "对话直连调用", "智能信息整理"],
    samplePrompts,
    popular: false,
    connectActionLabel: fallback?.connectActionLabel ?? "安装并连接",
  };
}

export function getConsumerStorePresets(
  existingPluginSlugs: ReadonlySet<string> | Iterable<string>,
): RemoteMcpPreset[] {
  const existing =
    existingPluginSlugs instanceof Set ? existingPluginSlugs : new Set(existingPluginSlugs);
  const presetBySlug = new Map<string, RemoteMcpPreset>(
    REMOTE_MCP_PRESETS.map((preset) => [preset.slug, preset]),
  );

  const result: RemoteMcpPreset[] = [];
  for (const slug of CONSUMER_STORE_PRESET_SLUGS) {
    if (existing.has(slug)) continue;
    const preset = presetBySlug.get(slug);
    if (preset) result.push(preset);
  }
  return result;
}

export function formatPluginPromptText(sample: PluginSamplePrompt): string {
  return `@${sample.mention} ${sample.prompt}`;
}
