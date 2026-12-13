import {
  Gamepad2,
  Layers3,
  LayoutDashboard,
  type LucideIcon,
  Network,
  Waves,
} from 'lucide-react'
import { SITE_TEMPLATE_IFRAME_SANDBOX } from '../../lib/siteTemplates'
import { GAME_DEMO_DISCLOSURE, GAME_DEMO_TURNS } from './gameDemoTranscript'

/** 左 35% 精简协同轨的阶段条目：展示关键工程决策与核验动作。 */
export type DemoTrackStep = {
  phase: string
  detail: string
}

/** 右 65% 真成品舞台顶栏的独立体验或源码/数据下载入口。 */
export type StageActionLink = {
  label: string
  href: string
  download?: boolean
}

export type GalleryImage = {
  src: string
  alt: string
  label: string
  shortLabel: string
  viewport: string
  width: number
  height: number
  priority?: boolean
}

/** 右 65% 真成品舞台载荷：仓内可交互作品 iframe 或多视口实机截图画廊。 */
export type Artifact =
  | {
      kind: 'iframe'
      title: string
      src: string
      coverSrc?: string
      /** 可选自定义 iframe sandbox 策略；默认沿用 SHOWCASE_IFRAME_SANDBOX，严禁包含 allow-same-origin 或 allow-top-navigation。 */
      sandbox?: string
      interactionHint: string
      primaryLink: StageActionLink
      secondaryLink: StageActionLink
    }
  | {
      kind: 'gallery'
      title: string
      images: readonly [GalleryImage, ...GalleryImage[]]
      note: string
    }

type DemoScenarioBase = {
  id: string
  /** 顶部代表作切换栏文案。 */
  tab: string
  icon: LucideIcon
  /** 窗口顶栏真实来源标签。 */
  sourceLabel: string
  /** 开源社区标杆仓库（owner/repo）。 */
  sourceRepo?: string
  /** 开源社区标杆仓库主页链接。 */
  sourceUrl?: string
  /** 开源许可证标识（如 MIT）。 */
  license?: string
  /** 左栏底部主行动按钮文案。 */
  ctaLabel: string
  /** 点击主行动按钮带入工作区的同款任务草稿。 */
  tryPrompt: string
  /** 右栏真成品舞台配置。 */
  artifact: Artifact
  /** 执行记录摘要。 */
  runMeta?: string
  /** 交付物名称。 */
  deliverable?: string
}

export type DemoTranscriptBlock =
  | { kind: 'user'; turn: number; text: string }
  | { kind: 'work'; turn: number; label: string; toolCallCount: number; steps: readonly string[] }
  | { kind: 'assistant'; turn: number; text: string }

export type DemoScenario = DemoScenarioBase &
  (
    | {
        presentation: 'interactive'
        /** 用户一句话目标。 */
        request: string
        /** 4 步精简协同执行轨。 */
        tracks: readonly DemoTrackStep[]
        /** 真实计算与适用边界说明。 */
        boundaryNote: string
      }
    | {
        presentation: 'transcript'
        /** 已脱敏的两轮生产对话结构 + 关键执行阶段归纳。 */
        transcript: readonly DemoTranscriptBlock[]
        disclosure: string
      }
  )

/**
 * 落地页第二屏 5 大 GitHub MIT 开源社区旗舰实景样板（已本土化离线适配）：
 * 全部支持舞台内即点即试、全屏独立体验与一键带入同款高执行力定制指令。
 */
export const DEMO_SCENARIOS: DemoScenario[] = [
  {
    id: 'fluid-sim',
    tab: 'GPU 流体物理',
    icon: Waves,
    presentation: 'interactive',
    sourceLabel: 'GitHub 17k+ ★ · MIT 开源',
    sourceRepo: 'PavelDoGreat/WebGL-Fluid-Simulation',
    sourceUrl: 'https://github.com/PavelDoGreat/WebGL-Fluid-Simulation',
    license: 'MIT',
    request:
      '做一个实时 GPU 流体力学交互网页：划动屏幕就能激起霓虹流体与涡旋，支持切换色盘、随机爆裂、调节涡度辉光并保存壁纸。',
    tracks: [
      { phase: '解算管线选型', detail: '对齐 PavelDoGreat WebGL Navier-Stokes 管线与 MIT 许可' },
      { phase: '离线本土重构', detail: '剥离外部 CDN 与旧 dat.GUI，打造中文磨砂玻璃悬浮控制台' },
      { phase: '首帧视觉调优', detail: '编排开屏多点流体爆裂、四套高饱和色盘与 WebGL2/1 降级' },
      { phase: '实机核验交付', detail: '完成双视口无错校验，交付独立体验页与完整源码包' },
    ],
    boundaryNote:
      '开源社区 MIT 标杆实景样板（已本土化离线适配）；浏览器本地实时 Navier-Stokes GPU 计算，需支持 WebGL。',
    runMeta: '零外部依赖 · 本地实时 GPU 流体解算与完整源码包交付',
    deliverable: 'WebGL 实时流体仿真 · PavelDoGreat/WebGL-Fluid-Simulation',
    ctaLabel: '做个同款交互',
    tryPrompt:
      '参考 PavelDoGreat/WebGL-Fluid-Simulation（MIT 开源）的交互质感与视觉完成度，帮我打造一个可实时交互的 WebGL GPU 流体物理网页：支持多点随机爆裂、色盘切换、涡度/辉光/丁达尔光束参数面板与壁纸导出，零外部 CDN 依赖并交付完整源码。',
    artifact: {
      kind: 'iframe',
      title: 'GPU 流体物理可交互作品',
      src: '/tutorials/showcase-works/fluid-sim/index.html',
      coverSrc: '/tutorials/showcase-works/fluid-sim/cover.png',
      interactionHint: '直接划动激起霓虹流体 · 切换色盘或点随机爆裂 · 展开参数调涡度与辉光',
      primaryLink: {
        label: '全屏独立体验 ↗',
        href: '/tutorials/showcase-works/fluid-sim/index.html',
      },
      secondaryLink: {
        label: '源码包 .zip',
        href: '/tutorials/showcase-works/fluid-sim/source.zip',
        download: true,
      },
    },
  },
  {
    id: 'circle-workspace',
    tab: 'Linear 级工作台',
    icon: Layers3,
    presentation: 'interactive',
    sourceLabel: 'GitHub 4.8k+ ★ · MIT 开源',
    sourceRepo: 'ln-dev7/circle',
    sourceUrl: 'https://github.com/ln-dev7/circle',
    license: 'MIT',
    request:
      '做一个 Linear 风格的敏捷研发协作工作台：按状态分列排布议题卡片，支持跨列拖拽、多维筛选、列表视图切换与右侧详情抽屉。',
    tracks: [
      { phase: '交互蓝图拆解', detail: '对标 ln-dev7/circle 高信噪比暗色看板与彩色状态环设计' },
      { phase: '双视图与筛选', detail: '实现看板/列表双视图切换、多条件过滤与议题分诊收件箱' },
      { phase: '抽屉与流转联动', detail: '打通卡片跨列拖拽状态同步、右侧详情抽屉与新建议题表单' },
      { phase: '沙箱离线交付', detail: '完成中文界面清洗、安全沙箱适配与双端交互核验' },
    ],
    boundaryNote:
      '开源社区 MIT 标杆实景样板（已本土化离线适配）；前端本地状态驱动看板拖拽与筛选，用于展示高密度协作体验。',
    runMeta: '对标 Linear 交互密度 · 看板跨列拖拽、筛选与详情抽屉全通',
    deliverable: '脉搏协作 · 敏捷研发工作台 (ln-dev7/circle)',
    ctaLabel: '搭建同款工作台',
    tryPrompt:
      '参考「脉搏协作 · 敏捷研发工作台」（ln-dev7/circle，MIT 开源）实景样板的视觉质感与交互完成度，为我打造一个同等水准的完整研发协作工作台：包含看板跨列拖拽、列表视图切换、多维筛选、新建议题与右侧详情抽屉，完成后直接发布上线。',
    artifact: {
      kind: 'iframe',
      title: 'Linear 级研发协作工作台可交互样板',
      src: '/site-templates/circle-workspace/index.html',
      coverSrc: '/site-templates/circle-workspace/cover.webp',
      sandbox: SITE_TEMPLATE_IFRAME_SANDBOX,
      interactionHint: '拖拽议题卡片跨列流转 · 多维筛选与列表视图切换 · 点击卡片滑出详情抽屉',
      primaryLink: {
        label: '全屏独立体验 ↗',
        href: '/site-templates/circle-workspace/index.html',
      },
      secondaryLink: {
        label: 'GitHub 开源仓库 ↗',
        href: 'https://github.com/ln-dev7/circle',
      },
    },
  },
  {
    id: 'shadcn-admin',
    tab: 'SaaS 经营中台',
    icon: LayoutDashboard,
    presentation: 'interactive',
    sourceLabel: 'GitHub 17.3k+ ★ · MIT 开源',
    sourceRepo: 'satnaing/shadcn-admin',
    sourceUrl: 'https://github.com/satnaing/shadcn-admin',
    license: 'MIT',
    request:
      '做一个现代化 SaaS 经营数据中台：首屏直观展示营收 KPI 与趋势图表，支持客户订单检索分页、详情抽屉、暗亮主题与快捷指令。',
    tracks: [
      { phase: '中台结构规划', detail: '基于 satnaing/shadcn-admin 组织可折叠侧栏与多模块导航' },
      { phase: '经营驾驶舱实装', detail: '搭建关键营收 KPI 卡片、月度趋势图表与最近成交动态' },
      { phase: '订单检索与抽屉', detail: '接通多条件检索分页、右侧详情抽屉与全局快捷指令面板' },
      { phase: '双主题离线交付', detail: '完成暗亮主题无缝切换、中文本土化与全视口适配验收' },
    ],
    boundaryNote:
      '开源社区 MIT 标杆实景样板（已本土化离线适配）；内置模拟经营与客户订单数据集，用于展示 SaaS 中台完成度。',
    runMeta: '极简中台架构 · 交互营收图表、订单分页抽屉与快捷指令全通',
    deliverable: '星云中台 · SaaS 经营驾驶舱 (satnaing/shadcn-admin)',
    ctaLabel: '定制我的中台',
    tryPrompt:
      '参考「星云中台 · SaaS 经营驾驶舱」（satnaing/shadcn-admin，MIT 开源）实景样板的视觉质感与交互完成度，为我打造一个同等水准的完整 SaaS 经营数据中台：涵盖 KPI 卡片、营收趋势图表、客户订单检索分页、详情抽屉、明暗主题与快捷指令，完成后直接发布上线。',
    artifact: {
      kind: 'iframe',
      title: 'SaaS 经营中台可交互样板',
      src: '/site-templates/shadcn-admin/index.html',
      coverSrc: '/site-templates/shadcn-admin/cover.webp',
      sandbox: SITE_TEMPLATE_IFRAME_SANDBOX,
      interactionHint: '切换营收分析与客户订单页 · 检索分页并点开详情抽屉 · 支持暗亮主题与快捷指令',
      primaryLink: {
        label: '全屏独立体验 ↗',
        href: '/site-templates/shadcn-admin/index.html',
      },
      secondaryLink: {
        label: 'GitHub 开源仓库 ↗',
        href: 'https://github.com/satnaing/shadcn-admin',
      },
    },
  },
  {
    id: 'markmap-studio',
    tab: '实时知识图谱',
    icon: Network,
    presentation: 'interactive',
    sourceLabel: 'GitHub 13.3k+ ★ · MIT 开源',
    sourceRepo: 'markmap/markmap',
    sourceUrl: 'https://github.com/markmap/markmap',
    license: 'MIT',
    request:
      '做一个实时 Markdown 知识图谱工作台：左侧切换研报模板或直接改写大纲，右侧即时生成可缩放折叠的思维导图并支持一键导出 SVG。',
    tracks: [
      { phase: '解析引擎集成', detail: '打包 markmap-lib 与 markmap-view 为零外网本地单包' },
      { phase: '双栏编辑台构建', detail: '设计左编右览分屏、预设研报模板与节点缩放折叠控制栏' },
      { phase: '本地导出与沙箱', detail: '打通一键导出 SVG / HTML，消除 opaque origin 存储限制' },
      { phase: '实时重绘核验', detail: '验证编辑即重绘与多视口布局，交付独立页与源码包' },
    ],
    boundaryNote:
      '开源社区 MIT 标杆实景样板（已本土化离线适配）；纯浏览器端实时 Markdown AST 解析与 SVG 渲染，无服务端依赖。',
    runMeta: 'Markdown AST 实时驱动交互式 SVG 知识图谱 · 一键导出',
    deliverable: '交互式 Markdown 知识图谱 (markmap/markmap)',
    ctaLabel: '生成我的图谱',
    tryPrompt:
      '参考 markmap/markmap（MIT 开源）实时知识图谱工作台的交互质感，帮我把指定课题或 Markdown 大纲做成双栏实时可交互思维导图应用：支持多模板切换、节点折叠缩放、自适应居中与一键导出 SVG，零外部 CDN 依赖并交付完整源码。',
    artifact: {
      kind: 'iframe',
      title: '实时知识图谱可交互作品',
      src: '/tutorials/showcase-works/markmap-studio/index.html',
      coverSrc: '/tutorials/showcase-works/markmap-studio/cover.png',
      sandbox: SITE_TEMPLATE_IFRAME_SANDBOX,
      interactionHint: '切换研报模板或直接改写左侧 Markdown · 右侧缩放折叠节点并一键导出 SVG',
      primaryLink: {
        label: '全屏独立体验 ↗',
        href: '/tutorials/showcase-works/markmap-studio/index.html',
      },
      secondaryLink: {
        label: '源码包 .zip',
        href: '/tutorials/showcase-works/markmap-studio/source.zip',
        download: true,
      },
    },
  },
  {
    id: 'underrun',
    tab: 'WebGL 科幻射击',
    icon: Gamepad2,
    presentation: 'interactive',
    sourceLabel: 'JS13k 传奇名作 · MIT 开源',
    sourceRepo: 'phoboslab/underrun',
    sourceUrl: 'https://github.com/phoboslab/underrun',
    license: 'MIT',
    request:
      '做一个带实时动态光影和程序化合成音效的 WebGL 科幻动作射击游戏：点画布启动任务，WASD 移动加鼠标瞄准射击，附完整源码。',
    tracks: [
      { phase: 'WebGL 引擎对齐', detail: '保留 phoboslab/underrun 实时动态点光源、关卡与碰撞管线' },
      { phase: '中文引导与音效', detail: '注入紧凑中文任务 HUD、键鼠操作提示与 Web Audio 合成原声' },
      { phase: '沙箱与渲染适配', detail: '兼容安全沙箱与软件光栅化兜底，保障首屏开战流畅稳定' },
      { phase: '实机通关核验', detail: '完成点击开战、WASD 射击实测，交付独立页与完整源码包' },
    ],
    boundaryNote:
      '开源社区 MIT 标杆实景样板（已本土化离线适配）；WebGL 实时动态光照与 Web Audio 合成原声，需设备支持 WebGL。',
    runMeta: 'JS13k 经典 WebGL 引擎 · 实时动态光影与合成原声交付',
    deliverable: 'UNDERRUN · WebGL 科幻动作射击 (phoboslab/underrun)',
    ctaLabel: '开发同款游戏',
    tryPrompt:
      '参考 JS13k 传奇开源作品 phoboslab/underrun（MIT 开源）的工程完成度，从零设计并开发一个带实时动态光影、程序化合成音效与完整关卡机制的 WebGL 科幻动作射击网页游戏：支持键鼠与触控操作，完成实测并交付完整源码。',
    artifact: {
      kind: 'iframe',
      title: 'UNDERRUN WebGL 科幻射击可交互作品',
      src: '/tutorials/showcase-works/underrun/index.html',
      coverSrc: '/tutorials/showcase-works/underrun/cover.png',
      interactionHint: '点画布启动任务 · WASD 移动 + 鼠标瞄准射击 · 体验实时动态光影与合成原声',
      primaryLink: {
        label: '全屏独立体验 ↗',
        href: '/tutorials/showcase-works/underrun/index.html',
      },
      secondaryLink: {
        label: '源码包 .zip',
        href: '/tutorials/showcase-works/underrun/source.zip',
        download: true,
      },
    },
  },
]

/**
 * 保留旧版真实公开对话回放结构（用于 `gameDemoTranscript.test.ts` 向后兼容校验与 `transcript`/`gallery` 分支类型约束）。
 */
export const LEGACY_GAME_TRANSCRIPT_SCENARIO: DemoScenario = {
  id: 'game',
  tab: '全栈游戏发布',
  icon: Gamepad2,
  presentation: 'transcript',
  sourceLabel: '真实公开案例 · 81 次工具调用',
  disclosure: GAME_DEMO_DISCLOSURE,
  transcript: GAME_DEMO_TURNS.flatMap((turn, index): DemoTranscriptBlock[] => [
    { kind: 'user', turn: index + 1, text: turn.userText },
    {
      kind: 'work',
      turn: index + 1,
      label: turn.workLabel,
      toolCallCount: turn.toolCallCount,
      steps: turn.steps,
    },
    { kind: 'assistant', turn: index + 1, text: turn.assistantText },
  ]),
  runMeta: '生产记录：两轮共 81 次工具调用 · 开发、实测与公网发布端到端完成',
  deliverable: '《万劫问仙》· 双端公网交付',
  ctaLabel: '开发并发布应用',
  tryPrompt:
    '从零设计并开发一个画面精致、机制完整的网页游戏或交互应用，完成桌面端与移动端触控适配、生产构建与浏览器全流程实测。',
  artifact: {
    kind: 'gallery',
    title: '《万劫问仙》实机画面',
    images: [
      {
        src: '/demo/wanjie/menu.webp',
        alt: '《万劫问仙》传承选择界面，展示太虚剑宗、九霄雷府和赤炼丹霞三种本命传承',
        label: '传承选择 · 桌面端',
        shortLabel: '传承选择',
        viewport: '桌面端 · 1200×750',
        width: 1200,
        height: 750,
        priority: true,
      },
      {
        src: '/demo/wanjie/battle.webp',
        alt: '《万劫问仙》桌面端战斗实机画面，展示自动御剑、妖物、连斩和战斗 HUD',
        label: '战斗实机 · 桌面端',
        shortLabel: '战斗实机',
        viewport: '桌面端 · 1200×750',
        width: 1200,
        height: 750,
      },
      {
        src: '/demo/wanjie/mobile.webp',
        alt: '《万劫问仙》移动端战斗实机画面，展示竖屏 HUD 与触控操作',
        label: '竖屏触控 · 移动端',
        shortLabel: '竖屏触控',
        viewport: '移动端 · 390×844',
        width: 390,
        height: 844,
      },
    ],
    note: '真实游戏截图 · 桌面与移动端双视口实测通过',
  },
}
