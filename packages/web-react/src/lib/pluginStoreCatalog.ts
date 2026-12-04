import { REMOTE_MCP_PRESETS, type RemoteMcpPreset } from "./remoteMcpPresets";

export type PluginBrandKey =
  | "github"
  | "notion"
  | "feishu"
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
  | "generic";

export type PluginHeroTheme = "sky" | "mint" | "violet" | "amber" | "rose" | "slate";

export type PluginStoreSectionId =
  | "popular"
  | "office"
  | "travel-search"
  | "social"
  | "dev-data";

export interface PluginSamplePrompt {
  mention: string;
  prompt: string;
}

export interface PluginStoreMeta {
  slug: string;
  displayName: string;
  tagline: string;
  description?: string;
  developer: string;
  section: PluginStoreSectionId;
  brandKey: PluginBrandKey;
  heroTheme: PluginHeroTheme;
  capabilities: readonly string[];
  samplePrompts: readonly PluginSamplePrompt[];
  popular?: boolean;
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
  { id: "popular", label: "热门" },
  { id: "office", label: "效率办公" },
  { id: "travel-search", label: "出行与搜索" },
  { id: "social", label: "社区内容" },
  { id: "dev-data", label: "研发与数据" },
];

const SECTION_LABEL_MAP: Readonly<Record<PluginStoreSectionId, string>> = Object.fromEntries(
  PLUGIN_STORE_SECTIONS.map((s) => [s.id, s.label]),
) as Readonly<Record<PluginStoreSectionId, string>>;

export function getPluginSectionLabel(section: PluginStoreSectionId): string {
  return SECTION_LABEL_MAP[section] ?? "实用插件";
}

// Curated everyday consumer presets from REMOTE_MCP_PRESETS to fold into the unified Plugin Store
// (exclude bailian-custom & bailian-amap-maps to avoid clutter/duplication; deduplicate feishu-official-mcp if built-in feishu exists)
export const CONSUMER_STORE_PRESET_SLUGS: readonly string[] = [
  "amap-maps",
  "bocha-search",
  "bailian-websearch",
  "bailian-webfetch",
  "baidu-maps",
  "tencent-maps",
  "dingtalk-mcp-plaza",
  "wecom-official-mcp",
  "modelscope-hosted",
  "feishu-official-mcp",
];

const CURATED_ENTRIES: readonly PluginStoreMeta[] = [
  {
    slug: "github",
    displayName: "GitHub",
    tagline: "检索代码仓库、梳理变更记录与协作进度",
    description:
      "连接 GitHub 账号后，可直接在对话中浏览仓库代码、追踪 Issue 讨论并总结最近的 Pull Request 变更。",
    developer: "GitHub",
    section: "dev-data",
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
    slug: "notion",
    displayName: "Notion",
    tagline: "搜索笔记、整理知识库并自动沉淀会议纪要",
    description:
      "连接 Notion 工作区，让助手快速查找历史文档、汇总多维数据库，并把对话结论整理成结构化页面。",
    developer: "Notion",
    section: "office",
    brandKey: "notion",
    heroTheme: "slate",
    capabilities: ["文档全文检索", "知识库整理", "会议纪要归档", "任务看板查询"],
    samplePrompts: [
      { mention: "Notion", prompt: "找出我上个月的产品评审笔记，提炼出还没落地的待办事项" },
      { mention: "Notion", prompt: "把今天的项目讨论整理成结构化会议纪要，按结论和行动项分栏" },
      { mention: "Notion", prompt: "搜索知识库里关于新员工入职的文档，汇总成一份快速指南" },
    ],
    popular: true,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "feishu",
    displayName: "飞书",
    tagline: "联动飞书文档、日程与表格，团队协作更省心",
    description:
      "连接飞书后，助手可帮你检索云文档与知识库、整理多维表格数据，并快速梳理近期会议安排。",
    developer: "飞书",
    section: "office",
    brandKey: "feishu",
    heroTheme: "mint",
    capabilities: ["云文档检索", "多维表格梳理", "团队知识库", "日程与纪要"],
    samplePrompts: [
      { mention: "飞书", prompt: "查一下本周的团队周报文档，帮我提炼各小组的关键进展与风险" },
      { mention: "飞书", prompt: "从需求排期多维表格里筛选本周即将到期的事项并按负责人汇总" },
      { mention: "飞书", prompt: "结合今天的日程和相关飞书文档，帮我准备下午会议的开场提纲" },
    ],
    popular: true,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "imap",
    displayName: "邮箱",
    tagline: "智能整理收件箱、提炼重要邮件并起草回复",
    description:
      "连接个人或工作邮箱后，可快速汇总未读重要邮件、查找历史往来与附件线索，并帮你起草得体的回复。",
    developer: "邮件服务",
    section: "office",
    brandKey: "mail",
    heroTheme: "rose",
    capabilities: ["未读邮件摘要", "历史信件检索", "账单与行程提取", "邮件草稿撰写"],
    samplePrompts: [
      { mention: "邮箱", prompt: "帮我梳理今天收到的未读邮件，标出需要优先回复的事项" },
      { mention: "邮箱", prompt: "找一下最近三个月的机票和酒店确认邮件，整理成行程清单" },
      { mention: "邮箱", prompt: "根据客户刚发来的需求变更邮件，帮我起草一封礼貌清晰的确认回复" },
    ],
    popular: true,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "webdav",
    displayName: "网盘与云存储",
    tagline: "浏览云端文件夹，随时查找并整理常用资料",
    description:
      "接入个人云盘或私有存储目录，在对话中直接查找文件、归纳资料目录并辅助整理学习与工作素材。",
    developer: "云存储",
    section: "office",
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
    section: "social",
    brandKey: "zsxq",
    heroTheme: "mint",
    capabilities: ["星球精华汇总", "主题帖检索", "问答观点提炼", "圈子动态追踪"],
    samplePrompts: [
      { mention: "知识星球", prompt: "总结我关注的星球本周最热门的 5 条精华帖和核心观点" },
      { mention: "知识星球", prompt: "搜一下星球里近期关于个人效率工具的讨论，整理成一份清单" },
      { mention: "知识星球", prompt: "把最近一周未读的问答按主题归类，挑出最值得精读的几条" },
    ],
    popular: true,
    connectActionLabel: "扫码授权安装",
  },
  {
    slug: "weibo",
    displayName: "微博",
    tagline: "追踪实时热点话题，速览关注动态与舆论风向",
    description:
      "连接微博账号后，可快速了解当下热搜脉络、梳理关注博主的近期分享，并帮你提炼话题讨论焦点。",
    developer: "微博",
    section: "social",
    brandKey: "weibo",
    heroTheme: "amber",
    capabilities: ["实时热点速览", "关注动态梳理", "话题讨论总结", "精选内容查找"],
    samplePrompts: [
      { mention: "微博", prompt: "帮我看看今天微博上有哪些值得关注的科技和数码热点" },
      { mention: "微博", prompt: "汇总我关注的几位财经博主这周分享的核心观点" },
      { mention: "微博", prompt: "搜一下大家对最新上映电影的真实评价，总结主要好评和槽点" },
    ],
    popular: true,
    connectActionLabel: "扫码授权安装",
  },
  {
    slug: "zhihu",
    displayName: "知乎",
    tagline: "检索高赞深度回答，快速梳理专业问答与见解",
    description:
      "连接知乎账号后，可围绕关心的问题收集多方高赞回答、整理收藏夹干货，帮你更全面地理解复杂话题。",
    developer: "知乎",
    section: "social",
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
    section: "social",
    brandKey: "bili",
    heroTheme: "rose",
    capabilities: ["关注动态速览", "收藏夹整理", "视频要点提炼", "热门内容发现"],
    samplePrompts: [
      { mention: "哔哩哔哩", prompt: "看看我关注的 UP 主这周更新了哪些值得一看的干货视频" },
      { mention: "哔哩哔哩", prompt: "帮我整理收藏夹里的学习类视频，挑出最适合周末先看的 3 个" },
      { mention: "哔哩哔哩", prompt: "搜一下 B 站近期口碑最好的摄影入门教程并总结各自亮点" },
    ],
    popular: true,
    connectActionLabel: "扫码授权安装",
  },
  {
    slug: "bili",
    displayName: "哔哩哔哩视频助手",
    tagline: "提取 B 站视频字幕与要点，长视频几分钟读完",
    description:
      "快速读取哔哩哔哩视频信息与字幕内容，将一小时的课程、访谈或评测整理成清晰易读的文字笔记。",
    developer: "哔哩哔哩",
    section: "social",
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
    section: "social",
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
    section: "dev-data",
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
    slug: "tonghuashun",
    displayName: "同花顺行情",
    tagline: "查看实时行情、财报要点与板块异动解读",
    description:
      "获取股票行情、公司公告与财务指标概览，帮你更高效地跟踪关注板块和梳理企业基本面信息。",
    developer: "同花顺",
    section: "dev-data",
    brandKey: "finance",
    heroTheme: "amber",
    capabilities: ["实时行情速查", "板块热点梳理", "财报关键指标", "公告要点解读"],
    samplePrompts: [
      { mention: "同花顺行情", prompt: "梳理今天消费电子板块的整体表现和资金关注度较高的个股" },
      { mention: "同花顺行情", prompt: "汇总最近一份季报里的营收增速、毛利率变化与主要业务亮点" },
      { mention: "同花顺行情", prompt: "整理我关注清单里这几家公司本周发布的重要公告摘要" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "linear",
    displayName: "Linear",
    tagline: "跟进研发任务与迭代节奏，快速整理项目进度",
    description:
      "连接 Linear 团队空间后，可快速检索任务状态、汇总当前迭代进度并辅助拆分需求与排查阻塞项。",
    developer: "Linear",
    section: "dev-data",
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
    slug: "amap-maps",
    displayName: "高德地图",
    tagline: "查实时天气、找周边好去处与精准路线规划",
    description:
      "接入高德地图出行服务，在对话中随时查询城市天气、搜索高分餐厅与景点，并规划驾车、公交或步行路线。",
    developer: "高德地图",
    section: "travel-search",
    brandKey: "amap",
    heroTheme: "sky",
    capabilities: ["实时天气查询", "周边吃喝玩乐", "多方式路线规划", "地点距离测算"],
    samplePrompts: [
      { mention: "高德地图", prompt: "查今天上海陆家嘴天气，并推荐周边评分高的安静咖啡馆" },
      { mention: "高德地图", prompt: "帮我规划从北京南站到国贸的地铁和打车方案，对比耗时" },
      { mention: "高德地图", prompt: "找一下杭州西湖附近适合亲子游玩的景点，排一条顺路半日游路线" },
    ],
    popular: true,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "bocha-search",
    displayName: "博查联网搜索",
    tagline: "面向中文场景的实时全网搜索与信息精炼",
    description:
      "为日常问答和资料调研提供实时中文全网检索，快速抓取最新资讯、行业动态并提炼清晰可靠的参考要点。",
    developer: "博查 AI",
    section: "travel-search",
    brandKey: "bocha",
    heroTheme: "sky",
    capabilities: ["实时全网检索", "中文资讯汇总", "多源观点比对", "带来源摘要"],
    samplePrompts: [
      { mention: "博查联网搜索", prompt: "查一下本周国内科技圈最重要的 5 条新闻，并分别总结亮点" },
      { mention: "博查联网搜索", prompt: "对比今年几款热门家用洗地机的核心参数和真实用户口碑" },
      { mention: "博查联网搜索", prompt: "搜一下近期各地家电以旧换新补贴的最新申请条件和截止时间" },
    ],
    popular: true,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "bailian-websearch",
    displayName: "百炼联网搜索",
    tagline: "一键联网查实时资讯、百科事实与最新动态",
    description:
      "由阿里云百炼提供的实时联网搜索能力，适合快速核查最新政策、赛事结果、生活百科与行业趋势。",
    developer: "阿里云百炼",
    section: "travel-search",
    brandKey: "bailian",
    heroTheme: "violet",
    capabilities: ["实时资讯检索", "生活百科核查", "行业动态追踪", "热点事件速览"],
    samplePrompts: [
      { mention: "百炼联网搜索", prompt: "帮我查一下今年国庆假期的放假调休安排和高速免费时段" },
      { mention: "百炼联网搜索", prompt: "搜一下近期新能源汽车销量排行和各品牌最新主力车型动态" },
      { mention: "百炼联网搜索", prompt: "查一下去日本自由行最新的电子签证办理流程和所需材料" },
    ],
    popular: true,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "bailian-webfetch",
    displayName: "百炼网页精读",
    tagline: "读取长文网页并提炼重点，告别冗长排版",
    description:
      "把冗长的文章、公告或研报页面整理成干净易读的摘要与要点清单，帮你几秒抓住文章核心。",
    developer: "阿里云百炼",
    section: "travel-search",
    brandKey: "bailian",
    heroTheme: "violet",
    capabilities: ["长文要点提炼", "网页内容净化", "结构化笔记", "多篇对比阅读"],
    samplePrompts: [
      { mention: "百炼网页精读", prompt: "帮我精读这篇行业深度报告，提炼出 5 条最关键的数据与结论" },
      { mention: "百炼网页精读", prompt: "读取这个产品发布页，帮我整理核心新功能清单和价格档位" },
      { mention: "百炼网页精读", prompt: "把这篇长攻略提炼成按天排列的行程清单和注意事项" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "baidu-maps",
    displayName: "百度地图",
    tagline: "查地点、看天气与多城出行路线轻松安排",
    description:
      "接入百度地图出行服务，快速搜索地标商户、查询多日天气并生成省时顺路的出行建议。",
    developer: "百度地图",
    section: "travel-search",
    brandKey: "baidu",
    heroTheme: "sky",
    capabilities: ["地点商户检索", "城市天气预报", "出行路线规划", "周边生活服务"],
    samplePrompts: [
      { mention: "百度地图", prompt: "帮我查成都春熙路附近评价高且适合聚餐的川菜馆" },
      { mention: "百度地图", prompt: "看看本周末广州的天气情况，推荐两个不怕下雨的室内好去处" },
      { mention: "百度地图", prompt: "规划从深圳北站到南山科技园的公共交通路线并估算时间" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "tencent-maps",
    displayName: "腾讯地图",
    tagline: "精准查找周边地点与商圈，规划舒心出行路线",
    description:
      "由腾讯位置服务提供的地点搜索与路径规划能力，帮你轻松探索周边商圈、测算通勤时间并规划日常出行。",
    developer: "腾讯位置服务",
    section: "travel-search",
    brandKey: "tencent",
    heroTheme: "mint",
    capabilities: ["精准地点搜索", "通勤时间估算", "周边商圈探索", "路线方案规划"],
    samplePrompts: [
      { mention: "腾讯地图", prompt: "找一下上海静安寺周边步行十分钟内的书店和甜品店" },
      { mention: "腾讯地图", prompt: "帮我估算早高峰从望京到中关村开车和坐地铁分别要多久" },
      { mention: "腾讯地图", prompt: "规划一条南京夫子庙到老门东的顺路散步游览路线" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "dingtalk-mcp-plaza",
    displayName: "钉钉",
    tagline: "衔接日程、待办与审批表格，让办公更顺手",
    description:
      "连接钉钉办公服务，在对话里直接梳理日程待办、查看表格记录并协同跟进日常办公审批事项。",
    developer: "钉钉",
    section: "office",
    brandKey: "dingtalk",
    heroTheme: "sky",
    capabilities: ["日程安排查询", "待办事项管理", "智能表格联动", "审批进度跟进"],
    samplePrompts: [
      { mention: "钉钉", prompt: "帮我列出明天上午的所有日程，并提醒需要提前准备的材料" },
      { mention: "钉钉", prompt: "梳理我本周还未完成的待办事项，按紧急程度排个顺序" },
      { mention: "钉钉", prompt: "查一下项目进度表里最近更新的记录，汇总成简短的同步消息" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "wecom-official-mcp",
    displayName: "企业微信",
    tagline: "联动企微文档、日程、会议与微盘高效协同",
    description:
      "连接企业微信办公能力，在对话中随时查阅文档与微盘文件、跟进日程会议并整理团队协作信息。",
    developer: "企业微信",
    section: "office",
    brandKey: "wecom",
    heroTheme: "mint",
    capabilities: ["企业文档查阅", "日程与会议安排", "智能表整理", "微盘资料查找"],
    samplePrompts: [
      { mention: "企业微信", prompt: "帮我查一下今天下午的会议日程，并找到对应的会前参考文档" },
      { mention: "企业微信", prompt: "在微盘里找一下最新的客户方案模板，列出主要章节结构" },
      { mention: "企业微信", prompt: "整理智能表里本周新增的客户反馈，归纳出前三类高频问题" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "modelscope-hosted",
    displayName: "魔搭工具箱",
    tagline: "按需接入魔搭社区精选中文工具，开箱即用",
    description:
      "连接魔搭社区托管的各类实用工具服务，无需繁琐本地配置即可为助手扩展更多中文效率与创作能力。",
    developer: "魔搭 ModelScope",
    section: "dev-data",
    brandKey: "modelscope",
    heroTheme: "violet",
    capabilities: ["社区精选扩展", "免本地部署", "多元中文工具", "按需灵活接入"],
    samplePrompts: [
      { mention: "魔搭工具箱", prompt: "看看当前已接入的魔搭工具都能帮我完成哪些实用任务" },
      { mention: "魔搭工具箱", prompt: "用工具帮我整理这段资料并输出成清晰易读的结构化摘要" },
      { mention: "魔搭工具箱", prompt: "结合刚接入的工具能力，帮我一步步完成今天的素材处理" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
  {
    slug: "feishu-official-mcp",
    displayName: "飞书云文档",
    tagline: "直连飞书文档、多维表格与知识库高效协同",
    description:
      "接入飞书云文档与知识库服务，方便助手直接检索文档内容、整理多维表格并沉淀会议记录。",
    developer: "飞书",
    section: "office",
    brandKey: "feishu",
    heroTheme: "mint",
    capabilities: ["云文档检索", "多维表格整理", "知识库阅读", "团队日程协同"],
    samplePrompts: [
      { mention: "飞书云文档", prompt: "帮我查找最近更新的产品方案文档，提炼出核心改动点" },
      { mention: "飞书云文档", prompt: "梳理多维表格里的本周任务状态，列出需要重点跟进的事项" },
      { mention: "飞书云文档", prompt: "根据知识库里的项目背景资料，起草一份简洁的对外介绍" },
    ],
    popular: false,
    connectActionLabel: "安装并连接",
  },
];

export const PLUGIN_STORE_CATALOG: Readonly<Record<string, PluginStoreMeta>> = Object.fromEntries(
  CURATED_ENTRIES.map((entry) => [entry.slug, entry]),
);

const EXACT_BRAND_BY_SLUG: Readonly<Record<string, PluginBrandKey>> = {
  github: "github",
  notion: "notion",
  feishu: "feishu",
  "feishu-official-mcp": "feishu",
  lark: "feishu",
  imap: "mail",
  mail: "mail",
  email: "mail",
  gmail: "mail",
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
  [/tonghuashun|finance|stock|quant|同花顺|行情|股票|财报|财经|金融/, "finance"],
  [/linear/, "linear"],
  [/webdav|nextcloud|网盘|云盘|云存储/, "webdav"],
  [/imap|smtp|mail|email|邮箱|邮件/, "mail"],
];

const MARKETPLACE_CATEGORY_TO_SECTION: Readonly<Record<string, PluginStoreSectionId>> = {
  "office-docs": "office",
  "coding-dev": "dev-data",
  "data-analysis": "dev-data",
  "research-academic": "dev-data",
  "finance-business": "dev-data",
  "design-creative": "social",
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
    case "amap":
    case "baidu":
    case "tencent":
    case "bailian":
    case "bocha":
      return "travel-search";
    case "zsxq":
    case "weibo":
    case "zhihu":
    case "bili":
    case "douyin":
      return "social";
    case "feishu":
    case "notion":
    case "mail":
    case "webdav":
    case "dingtalk":
    case "wecom":
      return "office";
    case "github":
    case "linear":
    case "literature":
    case "finance":
    case "modelscope":
      return "dev-data";
    default: {
      if (/地图|天气|出行|搜索|检索/.test(haystack)) return "travel-search";
      if (/社媒|社区|视频|热点|内容|笔记分享/.test(haystack)) return "social";
      if (/办公|文档|日程|邮件|邮箱|网盘|审批|表格/.test(haystack)) return "office";
      return "dev-data";
    }
  }
}

function inferHeroTheme(brand: PluginBrandKey, section: PluginStoreSectionId): PluginHeroTheme {
  switch (brand) {
    case "github":
    case "notion":
      return "slate";
    case "feishu":
    case "tencent":
    case "wecom":
    case "zsxq":
      return "mint";
    case "bailian":
    case "modelscope":
    case "literature":
    case "linear":
      return "violet";
    case "weibo":
    case "finance":
      return "amber";
    case "mail":
    case "bili":
    case "douyin":
      return "rose";
    case "amap":
    case "baidu":
    case "bocha":
    case "dingtalk":
    case "webdav":
    case "zhihu":
      return "sky";
    default: {
      if (section === "office") return "mint";
      if (section === "travel-search") return "sky";
      if (section === "social") return "rose";
      return "violet";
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
    if (slug === "feishu-official-mcp" && existing.has("feishu")) continue;
    const preset = presetBySlug.get(slug);
    if (preset) result.push(preset);
  }
  return result;
}

export function formatPluginPromptText(sample: PluginSamplePrompt): string {
  return `@${sample.mention} ${sample.prompt}`;
}
