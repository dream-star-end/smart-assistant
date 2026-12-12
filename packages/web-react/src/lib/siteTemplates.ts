export type SiteTemplateCategory = "all" | "brand" | "event" | "workspace";
export type SiteTemplateCategoryId = Exclude<SiteTemplateCategory, "all">;

export type SiteTemplateId =
  | "bakery-atelier"
  | "curated-goods"
  | "editorial-brand"
  | "monograph-portfolio"
  | "design-summit"
  | "wellness-booking"
  | "saas-dashboard"
  | "team-kanban"
  | "ai-studio";

export interface SiteTemplateItem {
  id: SiteTemplateId;
  title: string;
  category: SiteTemplateCategoryId;
  tag: string;
  styleLabel: string;
  palette: readonly [string, string, string];
  highlights: readonly [string, string, string];
  description: string;
  designBlueprint: string;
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
  { id: "event", label: "展示与预约" },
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
  const [bgHex, accentHex, inkHex] = seed.palette;
  const lines = [
    `请参考「${seed.title}」（${seed.tag} · ${seed.styleLabel}风格）实景样板的视觉质感与交互完成度，为我打造一个同等水准的完整可交互网站，完成后直接发布上线并给出访问链接。`,
    ...(note ? [`\n【我的定制改造要求】\n${note}`] : []),
    "\n【视觉与配色规范】",
    `- 整体气质：${seed.styleLabel}，拒绝模板感与简陋线框，注重精致排版留白、层级对比与微动效细节。`,
    `- 核心色板：主底色 ${bgHex}、强调色 ${accentHex}、正文/深色墨迹 ${inkHex}（若定制要求指定了新行业或配色，请在保持同等高级协调度的前提下自然替换）。`,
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
    id: "bakery-atelier",
    title: "窑火手作烘焙坊",
    category: "brand",
    tag: "烘焙门店",
    styleLabel: "自然手作",
    palette: ["#F8F4EC", "#A44A21", "#1E1611"],
    highlights: ["实时出炉批次", "分类菜单筛选", "自提袋结算"],
    description:
      "暖纸肌理与陶土赤色交织的独立烘焙门店官网，含每日出炉时刻表、风味菜单与门店自提预订。",
    designBlueprint:
      "顶部品牌导航与门店营业状态条；首屏左右不对称画报呈现当日主打酸种面包与「下一炉出炉倒计时」徽章；中段为可按欧包/可颂/特调切换的品类菜单网格，每款标注烘焙温度、麦粉风味与余量；右侧/底部可呼出滑出式自提袋抽屉，支持数量增减、选择取货时段并生成自提单号。",
  },
  {
    id: "curated-goods",
    title: "器物美学买手店",
    category: "brand",
    tag: "独立电商",
    styleLabel: "策展器物",
    palette: ["#F7F6F2", "#26436E", "#141413"],
    highlights: ["釉面配色切换", "商品快览弹窗", "购物袋结账"],
    description:
      "画廊策展式独立器物电商，支持多款釉色实时预览、精致单品快览与流畅购物袋结账体验。",
    designBlueprint:
      "极简留白顶栏与策展主视觉大图；分类筛选与排序工具栏下方排布高呼吸感器物商品卡片，卡片内置釉面/材质色点可即时切换商品外观与库存；点击进入商品快览弹窗查看工艺说明与尺寸参数；配套右侧购物袋抽屉，自动计算满额包邮进度并支持模拟下单确认。",
  },
  {
    id: "editorial-brand",
    title: "声物硬件官网",
    category: "brand",
    tag: "品牌官网",
    styleLabel: "工业极简",
    palette: ["#EFEFED", "#D94A1E", "#151619"],
    highlights: ["涂装版本切换", "动态声学频响", "序列号预订"],
    description:
      "克制精准的消费硬件品牌发布页，融合精密工业网格、动态声学频响曲线与限量版序列号预订。",
    designBlueprint:
      "瑞士工业风顶部规格导航；首屏展示旗舰音频设备高光主图与阳极氧化涂装色板切换器，联动整机外观与金属材质说明；技术规格区内置可交互的声学频响曲线画布与模式对比开关；底部提供带批次编号选择的限量序列号预订表单与即时预订凭证。",
  },
  {
    id: "monograph-portfolio",
    title: "光影视觉作品集",
    category: "event",
    tag: "个人作品集",
    styleLabel: "暗房画册",
    palette: ["#0C0D0F", "#E0523C", "#F3F1EC"],
    highlights: ["暗房画廊排版", "全屏 Lightbox", "EXIF 与约拍"],
    description:
      "深邃暗房美学个人视觉作品集，支持多系列作品策展、沉浸式灯箱赏析与商业约拍档期咨询。",
    designBlueprint:
      "深黑炭纸底色搭配朱砂红胶片标识，首屏以大幅摄影代表作与摄影师简介定调；主体采用非对称暗房画廊网格并支持按专题系列筛选；点击任意作品打开全屏 Lightbox 灯箱，支持键盘左右切换并呈现相机机身、镜头、光圈快门等 EXIF 拍摄参数；页尾附带商业约拍档期表单。",
  },
  {
    id: "design-summit",
    title: "未来设计大会",
    category: "event",
    tag: "活动发布页",
    styleLabel: "瑞士网格",
    palette: ["#F4F4F0", "#1B43D6", "#0F1115"],
    highlights: ["实时倒计时", "多日议程收藏", "电子参会证"],
    description:
      "高张力瑞士国际主义网格大会官网，覆盖开幕实时倒计时、多日分论坛议程收藏与专属电子参会证。",
    designBlueprint:
      "鲜明克莱因蓝与粗线网格构图，首屏大字报排版配实时精确到秒的开幕倒计时模块；嘉宾矩阵展示演讲主题与机构头衔；多日分论坛议程支持按 Day 1/2/3 与赛道筛选，并可一键收藏生成「我的日程」；在线报名后即时渲染带参会人姓名、票种与二维码的专属电子参会证。",
  },
  {
    id: "wellness-booking",
    title: "栖木空间预约",
    category: "event",
    tag: "在线预约",
    styleLabel: "松林静谧",
    palette: ["#F3F1EB", "#1F4A37", "#1A1D1B"],
    highlights: ["7 日时段选座", "服务透明计价", "预约清单改期"],
    description:
      "松林木质调疗愈与静谧空间预约站，直观展示服务明码计价、7 日空余时段选座与便捷改期管理。",
    designBlueprint:
      "温润宣纸底与松针深绿点缀，营造舒缓沉浸的到店前体验；核心区域采用双栏交互预约台：左侧挑选理疗/茶室/冥想等服务项目并即时透明计算时长与费用，右侧提供未来 7 日日期条与实时余位时段格子；提交后生成本地持久化的「我的预约清单」，支持查看详情、改期与取消。",
  },
  {
    id: "saas-dashboard",
    title: "经营数据驾驶舱",
    category: "workspace",
    tag: "数据仪表盘",
    styleLabel: "黑曜石仪表",
    palette: ["#0E1014", "#34D399", "#38BDF8"],
    highlights: ["多周期联动图表", "悬浮精准浮窗", "交易表导出 CSV"],
    description:
      "高密度暗色 SaaS 经营数据驾驶舱，支持 7/30/90 天多周期指标联动、精准悬浮读数与明细导出。",
    designBlueprint:
      "黑曜石深色精密界面搭配翡翠绿增长色与天青指标线；顶部提供时间周期切换（近 7 天/30 天/90 天）与渠道筛选器；核心 KPI 卡片以等宽数字展示营收、留存与转化环比；中间嵌入高清晰 SVG 联动趋势折线/面积图与悬浮十字准星浮窗；底部为可搜索排序的交易明细表，支持一键导出真实 CSV 文件。",
  },
  {
    id: "team-kanban",
    title: "敏捷项目看板",
    category: "workspace",
    tag: "团队协作",
    styleLabel: "纸感看板",
    palette: ["#F6F7F9", "#0F766E", "#141821"],
    highlights: ["四列拖拽流转", "右侧编辑抽屉", "实时冲刺进度"],
    description:
      "清爽纸感团队敏捷协作看板，支持四列任务拖拽流转、右侧滑出式详情抽屉与冲刺燃尽进度追踪。",
    designBlueprint:
      "浅雾灰纸感画布与青黛主色，顶部展示当前 Sprint 冲刺进度条、成员头像筛选与快捷新建任务按钮；主体为「待规划 / 进行中 / 评审中 / 已完成」四列泳道，支持拖拽卡片或一键流转状态并自动更新冲刺完成率；点击任务卡片滑出右侧编辑抽屉，可修改优先级、负责人、截止日与子任务清单。",
  },
  {
    id: "ai-studio",
    title: "墨韵 AI 创作台",
    category: "workspace",
    tag: "AI 工具站",
    styleLabel: "墨绿工坊",
    palette: ["#F7F6F2", "#1B5E4B", "#18191B"],
    highlights: ["四场景一键预设", "流式生成与导出", "历史记录回溯"],
    description:
      "温润墨绿工坊风 AI 内容创作台，内置四大高频写作预设、参数滑杆调优、流式输出与历史版本管理。",
    designBlueprint:
      "左侧配置栏提供四大创作场景一键预设（品牌文案、周报提炼、社媒脚本、英文润色）、语气风格胶囊与创意度参数调节；右侧主舞台呈现流畅打字机式流式生成结果，附带字数统计、一键复制与 Markdown 导出；底部/侧栏沉淀每次生成的历史记录卡片，支持随时点击回溯与二次润色。",
  },
];

export const SITE_TEMPLATES: ReadonlyArray<SiteTemplateItem> = TEMPLATE_SEEDS.map((seed) => ({
  ...seed,
  previewPath: `/site-templates/${seed.id}/index.html`,
  coverPath: `/site-templates/${seed.id}/cover.webp`,
  prompt: formatTemplatePromptBody(seed),
}));
