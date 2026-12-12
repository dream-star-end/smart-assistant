export type SiteTemplateCategory = "all" | "brand" | "event" | "workspace";
export type SiteTemplateCategoryId = Exclude<SiteTemplateCategory, "all">;

export type SiteTemplateId =
  | "vetra-ai-saas"
  | "positivus-agency"
  | "nearme-arch-studio"
  | "photo-folio"
  | "bento-portfolio"
  | "summit-events"
  | "shadcn-admin"
  | "circle-workspace"
  | "chatllm-studio";

export interface SiteTemplateItem {
  id: SiteTemplateId;
  title: string;
  category: SiteTemplateCategoryId;
  tag: string;
  styleLabel: string;
  paletteDescription: string;
  highlights: readonly [string, string, string];
  description: string;
  designBlueprint: string;
  sourceRepo: string;
  sourceUrl: string;
  license: "MIT";
  previewPath: string;
  coverPath: string;
  prompt: string;
}

export const SITE_TEMPLATE_CATEGORIES: ReadonlyArray<{
  id: SiteTemplateCategory;
  label: string;
}> = [
  { id: "all", label: "全部" },
  { id: "brand", label: "商业与品牌" },
  { id: "event", label: "展示与作品集" },
  { id: "workspace", label: "数据与工具" },
];

/**
 * 实景模板预览 iframe 的严格沙箱策略：允许脚本运行、表单交互与导出下载，
 * 绝不授予 `allow-same-origin` 或 `allow-top-navigation`，确保预览页无法访问主站凭据或跳转顶层窗口。
 */
export const SITE_TEMPLATE_IFRAME_SANDBOX = "allow-scripts allow-forms allow-downloads";

type SiteTemplateSeed = Omit<SiteTemplateItem, "previewPath" | "coverPath" | "prompt">;

function formatTemplatePromptBody(seed: SiteTemplateSeed, customNote?: string): string {
  const note = customNote?.trim() ?? "";
  const lines = [
    `请参考「${seed.title}」（${seed.tag} · ${seed.styleLabel}风格，开源参考 ${seed.sourceRepo}）实景样板的视觉质感与交互完成度，为我打造一个同等水准的完整可交互网站，完成后直接发布上线并给出访问链接。`,
    ...(note ? [`\n【我的定制改造要求】\n${note}`] : []),
    "\n【视觉与配色规范】",
    `- 整体气质：${seed.styleLabel}，拒绝模板感与简陋线框，注重精致排版留白、层级对比与微动效细节。`,
    `- 核心色板：${seed.paletteDescription}（若定制要求指定了新行业或配色，请在保持同等高级协调度的前提下自然替换）。`,
    "\n【版式结构与设计蓝图】",
    seed.designBlueprint,
    "\n【必须落地的真实交互模块】",
    ...seed.highlights.map((item, idx) => `${idx + 1}. ${item}`),
    "\n【交付标准】",
    "- 首屏即具备画册级视觉冲击力与真实可操作控件，桌面端与移动端均完整自适应。",
    "- 所有筛选、切换、弹窗、表单与状态保存均使用真实前端交互与本地持久化（或后端接口），不使用假按钮或占位文本。",
    "- 生成完毕后自动自检页面布局与交互可用性，并直接发布上线。",
  ];
  return lines.join("\n");
}

/**
 * 将模板样板的视觉规范、版式蓝图与核心交互编织为高执行力的中文建站指令；
 * 若用户补充了 `customNote`，会在指令开头重点强调定制改造方向。
 */
export function buildSiteTemplatePrompt(template: SiteTemplateItem, customNote?: string): string {
  return formatTemplatePromptBody(template, customNote);
}

const TEMPLATE_SEEDS: ReadonlyArray<SiteTemplateSeed> = [
  {
    id: "vetra-ai-saas",
    title: "星穹智联 · AI 营销官网",
    category: "brand",
    tag: "智能营销",
    styleLabel: "深空流光",
    paletteDescription: "深空黑与冷白构建基底，电光蓝与青紫渐变勾勒轨道和光晕",
    highlights: ["星轨与数据看板", "聚光卡片与渠道集成", "月年付数字滚动定价"],
    description:
      "面向成长型团队的 AI 营销与智能体 SaaS 旗舰官网，覆盖内容策划、渠道分发与增长复盘。",
    designBlueprint:
      "深色磨砂吸顶导航下以星轨环绕大字主张，电光蓝辉光衬托控制台预览。中段排布鼠标聚光功能卡、双列数据对比看板与波纹生态集成图，下接支持月付/年付数字滚动切换的双栏定价卡与试用弹窗。",
    sourceRepo: "Shreyas-29/vetra",
    sourceUrl: "https://github.com/Shreyas-29/vetra",
    license: "MIT",
  },
  {
    id: "positivus-agency",
    title: "奇点创意 · 品牌增长机构",
    category: "brand",
    tag: "品牌营销",
    styleLabel: "波普编辑风",
    paletteDescription: "亮白底色搭配酸橙绿高光、墨黑硬边与雾灰色块",
    highlights: ["硬边描边服务矩阵", "六步流程手风琴", "客户证言轮播与报价"],
    description:
      "高辨识度数字营销与品牌创意机构官网，串联增长服务、暗色案例、流程折叠与在线报价。",
    designBlueprint:
      "亮白底色配粗体双栏大标题与酸橙绿矢量插画开场，分节标题采用荧光底标强化视觉节奏。服务卡交替使用黑白绿底色与硬朗黑边投影，依次衔接着力案例、六步流程手风琴、团队网格、Swiper 证言轮播与咨询报价表单。",
    sourceRepo: "manulthanura/Positivus",
    sourceUrl: "https://github.com/manulthanura/Positivus",
    license: "MIT",
  },
  {
    id: "nearme-arch-studio",
    title: "境筑空间 · 建筑设计事务所",
    category: "brand",
    tag: "建筑空间",
    styleLabel: "建筑画报",
    paletteDescription: "瓷白与深海蓝交替，钴蓝点亮交互，浅灰承托建筑摄影",
    highlights: ["全幅建筑摄影宣言", "六类作品筛选灯箱", "明暗切换与项目咨询"],
    description:
      "以全幅实景摄影呈现住宅、商业与公共空间设计语言，从精选案例自然过渡到理念与洽谈。",
    designBlueprint:
      "固定磨砂顶栏下铺满全屏建筑实景摄影，居中双行巨幅标题配主次行动按钮。中段提供六大空间分类筛选与悬停放大作品网格，点击打开高清作品大图，随后以图文对分讲述设计方法论并以项目咨询表单收尾。",
    sourceRepo: "nearmelab/3dinterior",
    sourceUrl: "https://github.com/nearmelab/3dinterior",
    license: "MIT",
  },
  {
    id: "photo-folio",
    title: "素影志 · 极简摄影画廊",
    category: "event",
    tag: "摄影策展",
    styleLabel: "留白画册",
    paletteDescription: "纸白、墨黑、石灰色与朱砂红印记",
    highlights: ["十二月摄影日历", "全屏键盘滑动灯箱", "明暗两套画册主题"],
    description:
      "固定左栏朱砂印章配双列画幅的极简摄影策展站，支持按系列浏览、月度日历回看与全屏赏析。",
    designBlueprint:
      "宣纸白底搭配固定左侧目录栏、朱砂印章标识与典雅宋体标题，右侧以高呼吸感双列画廊陈列十二幅摄影作品；支持按专题系列筛选或切换十二个月摄影日历，点击任意作品进入支持滑动与键盘翻页的全屏灯箱，并内置明暗双主题切换。",
    sourceRepo: "XD-QIN/astro-photo-folio",
    sourceUrl: "https://github.com/XD-QIN/astro-photo-folio",
    license: "MIT",
  },
  {
    id: "bento-portfolio",
    title: "林川 · 创意工程师主页",
    category: "event",
    tag: "个人作品集",
    styleLabel: "像素便当盒",
    paletteDescription: "炭黑底与石墨灰卡片，点缀朱红、金黄、天蓝、紫罗兰与草绿",
    highlights: ["五色主题与旋转头像", "可拖动像素地球仪", "双时区时钟与互动实验"],
    description:
      "经典 Bento Grid 便当盒创意个人主页，聚合个人介绍、交互地球仪、插画集、像素画板与留言互动。",
    designBlueprint:
      "深炭网格画布上错落排布四列圆角便当盒卡片：左上大卡呈现人物宣言与悬浮像素头像，周围分布技能标签、双时区实时时钟、可拖动缩放的 D3 像素地球仪、互动插画集、像素实验室画板与五色强调主题切换条。",
    sourceRepo: "Ladvace/astro-bento-portfolio",
    sourceUrl: "https://github.com/Ladvace/astro-bento-portfolio",
    license: "MIT",
  },
  {
    id: "summit-events",
    title: "声浪现场 · 演出与峰会日程",
    category: "event",
    tag: "音乐与活动",
    styleLabel: "黑金现场",
    paletteDescription: "舞台黑、荧光柠檬黄、暖白与随海报变化的霓虹色光",
    highlights: ["海报轮播与悬停变色", "月份类型组合筛选", "场次收藏与日历导出"],
    description:
      "高张力暗黑大型演出与创意峰会发布页，支持海报悬停氛围变色、多维日程筛选与导出个人日历。",
    designBlueprint:
      "舞台黑背景叠加现场摄影与荧光柠檬黄大字报主标题，四幅横排活动海报以 Swiper 轮播展开且悬停实时切换背景色光；亮黄滚动文字条分隔下方月份与类型筛选栏及双栏日程表，支持原位展开活动详情、收藏场次与导出 ICS 日历。",
    sourceRepo: "99points/astrojs-event-template",
    sourceUrl: "https://github.com/99points/astrojs-event-template",
    license: "MIT",
  },
  {
    id: "shadcn-admin",
    title: "星云中台 · SaaS 经营驾驶舱",
    category: "workspace",
    tag: "经营分析",
    styleLabel: "极简中台",
    paletteDescription: "瓷白与雾灰为底，墨蓝文字搭配靛蓝、薄荷绿与琥珀色",
    highlights: ["交互营收与渠道图表", "客户订单检索分页", "快捷指令与明暗切换"],
    description:
      "高完成度现代化 SaaS 经营数据中台，涵盖关键营收指标、交互图表、客户订单检索、详情抽屉与数据导出。",
    designBlueprint:
      "可折叠左侧业务导航配顶部全局搜索与明暗切换开关；首屏四张 KPI 卡片直观展示本月营收、付费订阅、订单与实时在线，下接宽幅月度营收趋势图与最近成交动态；客户及订单页支持多条件检索、分页与右侧详情抽屉，并支持一键导出明细。",
    sourceRepo: "satnaing/shadcn-admin",
    sourceUrl: "https://github.com/satnaing/shadcn-admin",
    license: "MIT",
  },
  {
    id: "circle-workspace",
    title: "脉搏协作 · 敏捷研发工作台",
    category: "workspace",
    tag: "研发协作",
    styleLabel: "暗色看板",
    paletteDescription: "石墨黑底与深灰卡片，紫蓝强调色搭配彩色状态环",
    highlights: ["跨列拖拽与列表切换", "多维筛选与分诊流转", "议题抽屉与迭代助手"],
    description:
      "高密度 Linear 风格研发协作工作台，支持看板拖拽流转、分诊收件箱、多维筛选与内置迭代助手。",
    designBlueprint:
      "左侧导航聚合全部议题、我的议题、分诊台与项目标签，顶部双层工具栏承载多维筛选、看板/列表视图切换与新建议题按钮；主画布按待处理/进行中/待审查/已完成四列排布高信噪比卡片并支持拖拽流转，右侧可滑出议题详情抽屉与迭代摘要助手。",
    sourceRepo: "ln-dev7/circle",
    sourceUrl: "https://github.com/ln-dev7/circle",
    license: "MIT",
  },
  {
    id: "chatllm-studio",
    title: "灵犀工坊 · AI 智能体创作台",
    category: "workspace",
    tag: "智能创作",
    styleLabel: "极简对话台",
    paletteDescription: "冰川灰与象牙白分层，电光蓝强调交互，翠绿标记完成状态",
    highlights: ["双模式中文流式演示", "可展开工具调用轨迹", "模型目录与公式高亮"],
    description:
      "克制留白的 AI 对话与智能体创作工坊，支持对话/智能体双模式、实时执行轨迹、表格代码渲染与模型切换。",
    designBlueprint:
      "左侧分组展示历史会话与模型目录入口，中央主舞台以舒朗留白呈现对话气泡、可展开的智能体工具调用时间线（读取/计算/撰写）及 Markdown 表格、数学公式与代码高亮；底部悬浮输入区整合模式切换、快捷场景预设与参数控制。",
    sourceRepo: "Ryan-yang125/ChatLLM-Web",
    sourceUrl: "https://github.com/Ryan-yang125/ChatLLM-Web",
    license: "MIT",
  },
];

export const SITE_TEMPLATES: ReadonlyArray<SiteTemplateItem> = TEMPLATE_SEEDS.map((seed) => ({
  ...seed,
  previewPath: `/site-templates/${seed.id}/index.html`,
  coverPath: `/site-templates/${seed.id}/cover.webp`,
  prompt: formatTemplatePromptBody(seed),
}));
