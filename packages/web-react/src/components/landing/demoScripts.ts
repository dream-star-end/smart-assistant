import {
  ChartColumn,
  Gamepad2,
  Globe,
  LayoutDashboard,
  type LucideIcon,
  Network,
} from 'lucide-react'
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
 * 落地页第二屏 5 大旗舰真成品场景：
 * 前 4 项直接嵌入仓内可交互 WebGL / 物理仿真 / 公开数据实算看板，第 5 项呈现两轮 81 次工具调用的真实公开生产记录与双端实机画廊。
 */
export const DEMO_SCENARIOS: DemoScenario[] = [
  {
    id: 'planet',
    tab: '3D 交互星球',
    icon: Globe,
    presentation: 'interactive',
    sourceLabel: '实时 WebGL 交互作品',
    request:
      '做一个可亲手探索的 3D 外星星球网页：能拖拽旋转、调节太阳角度看昼夜海岸线交替，还能一键生成新大陆。',
    tracks: [
      { phase: '架构设计', detail: '零外部依赖单文件 WebGL 方案' },
      { phase: '着色器实现', detail: '球面射线求交、分形大陆与大气散射' },
      { phase: '交互调优', detail: '指针拖拽、昼夜光影滑块与触控适配' },
      { phase: '自检交付', detail: 'WebGL 降级兜底与源码打包' },
    ],
    boundaryNote: '浏览器本地实时 GPU 计算，非预录视频；程序化三维视觉作品，需设备支持 WebGL。',
    runMeta: '零外部依赖 · 单文件 WebGL 实时渲染与完整源码交付',
    deliverable: 'AURELIA · 程序化三维星球',
    ctaLabel: '做个同款世界',
    tryPrompt:
      '做一个可拖拽旋转的 3D 外星星球网页，支持调节太阳角度看昼夜海岸线交替、切换地貌并一键生成新大陆，交付可独立打开的网页与完整源码。',
    artifact: {
      kind: 'iframe',
      title: '3D 交互星球可交互作品',
      src: '/tutorials/showcase-works/planet/index.html',
      coverSrc: '/tutorials/showcase-works/planet/cover.png',
      interactionHint: '直接拖拽旋转 · 滑块调太阳角度看昼夜交替 · 点新世界生成大陆',
      primaryLink: {
        label: '全屏独立体验 ↗',
        href: '/tutorials/showcase-works/planet/index.html',
      },
      secondaryLink: {
        label: '源码包 .zip',
        href: '/tutorials/showcase-works/planet/source.zip',
        download: true,
      },
    },
  },
  {
    id: 'gravity',
    tab: '三体引力实验',
    icon: Network,
    presentation: 'interactive',
    sourceLabel: '实时数值引力仿真',
    request:
      '不要只用文字解释三体问题。做一个能直接拖动星体、调整质量与速度的物理实验网页，让我亲手试出混沌。',
    tracks: [
      { phase: '物理建模', detail: '二维牛顿软化引力与八字周期初值' },
      { phase: '数值积分', detail: '速度 Verlet 固定步长实时解算' },
      { phase: '交互实验室', detail: '星体拖拽干预、参数滑块与能量漂移监测' },
      { phase: '边界核验', detail: '标注教学近似范围并交付完整源码' },
    ],
    boundaryNote:
      '实时牛顿引力数值积分，非预设轨迹动画；G=1 二维软化引力教学模型，实时监测能量误差。',
    runMeta: '速度 Verlet 实时解算 · 附物理引擎源码与数值边界说明',
    deliverable: 'THREE · 三体引力实验室',
    ctaLabel: '做个交互实验',
    tryPrompt:
      '把三体引力问题做成可亲手探索的交互物理实验网页：采用速度 Verlet 实时数值积分，支持拖拽星体、调节质量与速度、暂停重置并监测能量误差，附完整源码与近似边界说明。',
    artifact: {
      kind: 'iframe',
      title: '三体引力实验可交互作品',
      src: '/tutorials/showcase-works/gravity/index.html',
      coverSrc: '/tutorials/showcase-works/gravity/cover.png',
      interactionHint: '拖拽任一星体或改质量/速度，亲眼看八字周期轨道走向混沌',
      primaryLink: {
        label: '全屏独立体验 ↗',
        href: '/tutorials/showcase-works/gravity/index.html',
      },
      secondaryLink: {
        label: '源码包 .zip',
        href: '/tutorials/showcase-works/gravity/source.zip',
        download: true,
      },
    },
  },
  {
    id: 'bike',
    tab: '交互数据看板',
    icon: LayoutDashboard,
    presentation: 'interactive',
    sourceLabel: '17,379 条公开数据实算',
    request:
      '这份城市单车出行数据里什么时候最忙？工作日与非工作日节奏差在哪？清洗对账后做成可自己筛选核对的交互看板。',
    tracks: [
      { phase: '读取原始表', detail: 'UCI 731 天日表与 17,379 行小时表' },
      { phase: '口径对账', detail: '交叉核验识别 165 个未记录小时、严守缺失不补零' },
      { phase: '多维看板', detail: '生成 24 小时需求曲线、月度全景 SVG 与可展开分母表' },
      { phase: '复算包交付', detail: '同步产出看板 HTML、报告与 CSV/JSON' },
    ],
    boundaryNote:
      '基于 2011–2012 公开数据集离线实算；165 个未记录小时按实际观测求均值不补零，日表仅作对账不重复累加。',
    runMeta: '7 项数据一致性核验全通过 · 看板与可复算附件同源交付',
    deliverable: '骑行需求探索看板',
    ctaLabel: '分析我的数据',
    tryPrompt:
      '清洗并核对我的业务明细数据：先检查缺失值、单位与统计口径，再生成可按时间与分群筛选的交互式分析看板、中文诊断报告与可复算 CSV。',
    artifact: {
      kind: 'iframe',
      title: '城市骑行需求交互数据看板',
      src: '/tutorials/cases/research-bike-demand/showcase/dashboard.html',
      coverSrc: '/tutorials/showcase-covers/research-bike-demand.png',
      interactionHint: '切换年份 / 工作日 / 用户类型，17,379 条小时记录实时重算峰值与分母表',
      primaryLink: {
        label: '独立打开看板 ↗',
        href: '/tutorials/cases/research-bike-demand/showcase/dashboard.html',
      },
      secondaryLink: {
        label: '下载可复算 CSV',
        href: '/tutorials/cases/research-bike-demand/showcase/derived.csv',
        download: true,
      },
    },
  },
  {
    id: 'brief',
    tab: '多源比较研报',
    icon: ChartColumn,
    presentation: 'interactive',
    sourceLabel: 'World Bank 官方数据实算',
    request:
      '比较印尼、菲律宾、越南的人口、人均 GDP 与互联网使用率，统一同一年份口径，出一份有官方出处、可切换维度核对的简报。',
    tracks: [
      { phase: '官方源采集', detail: '拉取 World Bank 3 项核心发展指标 JSON' },
      { phase: '同口径对齐', detail: '按 ISO3 与 2022 同一年份严格关联，0 缺失 0 混年' },
      { phase: '洞察与边界', detail: '测算 3.49 亿联网人口近似值并批注估算边界' },
      { phase: '简报交付', detail: '输出可切换视角看板、官方引用链接与对齐数据表' },
    ],
    boundaryNote:
      '2022 横截面官方指标实算；联网人数为人口×联网率派生近似值，不做伪精确综合评分或投资建议。',
    runMeta: '3 国 × 3 项官方指标 0 缺失对齐 · 结论旁直接附原始出处',
    deliverable: '东南亚三国公开数据比较简报',
    ctaLabel: '调研我的课题',
    tryPrompt:
      '围绕我要比较的目标市场或赛道，采集权威一手公开数据并按同一年份与口径严格对齐，产出一份可切换维度核对的交互比较简报、引用来源清单与明细数据表。',
    artifact: {
      kind: 'iframe',
      title: '东南亚三国多源比较交互简报',
      src: '/tutorials/cases/general-public-data-brief/showcase/dashboard.html',
      coverSrc: '/tutorials/showcase-covers/general-public-data-brief.png',
      interactionHint: '点击人口 / 人均 GDP / 联网率切换维度，看印尼、菲律宾、越南排名如何反转',
      primaryLink: {
        label: '独立打开简报 ↗',
        href: '/tutorials/cases/general-public-data-brief/showcase/dashboard.html',
      },
      secondaryLink: {
        label: '阅读完整报告 ↗',
        href: '/tutorials/cases/general-public-data-brief/showcase/report.md',
      },
    },
  },
  {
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
  },
]
