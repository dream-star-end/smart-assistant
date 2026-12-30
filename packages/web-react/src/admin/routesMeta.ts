import {
  Activity,
  Bell,
  BookOpen,
  Boxes,
  Building2,
  Container,
  CreditCard,
  Database,
  Gauge,
  HardDrive,
  History,
  Layers,
  LayoutDashboard,
  ListTree,
  type LucideIcon,
  Mail,
  MessageSquare,
  Monitor,
  Network,
  PenLine,
  ScrollText,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  ShoppingCart,
  Store,
  Tag,
  Users,
  Wallet,
  WandSparkles,
  Wrench,
} from 'lucide-react'

/**
 * 管理后台纯元数据与路由白名单（无页面组件动态导入，OCV5-1150 破环）。
 * 各 `admin/pages/*` 与 `admin/router.tsx` 单向依赖本模块；`admin/registry.tsx` 仅负责
 * 把每页懒加载 `Component` 挂载到本表之上。
 */
export type AdminGroup =
  | '经营驾驶舱'
  | '账号与调度'
  | '运行资源'
  | '财务与商业'
  | '用户声音与体验'
  | '用户触达'
  | '内容运营'
  | '系统配置'
  | '运行与事故'
  | '审计与安全'

/** 侧栏分组渲染顺序（权威）。 */
export const ADMIN_GROUP_ORDER: AdminGroup[] = [
  '经营驾驶舱',
  '账号与调度',
  '运行资源',
  '财务与商业',
  '用户声音与体验',
  '用户触达',
  '内容运营',
  '系统配置',
  '运行与事故',
  '审计与安全',
]

/** 「简洁模式」侧栏的 5 个白话分组（默认导航，降低认知负担）。 */
export type AdminSimpleGroup =
  | '核心总览'
  | '模型与额度'
  | '财务与企业'
  | '社区与用户'
  | '系统与安全'

/** 简洁分组渲染顺序（权威）。 */
export const ADMIN_SIMPLE_GROUP_ORDER: readonly AdminSimpleGroup[] = [
  '核心总览',
  '模型与额度',
  '财务与企业',
  '社区与用户',
  '系统与安全',
]

export type AdminHubId =
  | 'model-hub'
  | 'pool-hub'
  | 'finance-hub'
  | 'content-hub'
  | 'voice-hub'
  | 'ops-hub'
  | 'security-hub'
  | 'config-hub'

export type AdminPageMeta = {
  /** tab key（深链 #tab=<key>，与旧 vanilla 一致；含大写如 accountGroups/modelGrants）。 */
  key: string
  /** 侧栏 / 页头标题。 */
  title: string
  group: AdminGroup
  /** 一句话描述（侧栏 tooltip + 页头副标题），用管理员听得懂的白话。 */
  desc: string
  icon: LucideIcon
  /** 仅在 deployEnv=dogfood 治理控制面启用时展示于侧栏（prod 自动隐藏防泄漏）。 */
  dogfoodOnly?: boolean
  /** @deprecated 旧字段名，等价于 `dogfoodOnly`；保留以向后兼容。 */
  selfhostOnly?: boolean
  /** 是否在默认「简洁模式」侧栏直接展示（核心高频页）。 */
  essential?: boolean
  /** 简洁模式下归属的白话分组（低频页也有归属，用于临时附带显示当前激活项）。 */
  simpleGroup?: AdminSimpleGroup
  /** 聚合组 id：同组页面在内容区顶部以胶囊切换条一步互达。 */
  hubId?: AdminHubId
  /** 在聚合切换条中展示的短名。 */
  hubLabel?: string
  /** ⌘K 搜索用白话同义词。 */
  keywords?: readonly string[]
}

export type AdminVisibilityOptions = {
  selfhostGovernance?: boolean
}

export const ADMIN_PAGE_METAS: readonly AdminPageMeta[] = [
  // ── 经营驾驶舱 ──
  {
    key: 'dashboard',
    title: '总览',
    group: '经营驾驶舱',
    icon: LayoutDashboard,
    desc: '今天赚了多少、用了多少、有没有异常，一屏看清',
    essential: true,
    simpleGroup: '核心总览',
    keywords: ['首页', '营收', '收入', '今日数据', '大盘', '日活', '经营'],
  },
  {
    key: 'statusWall',
    title: '平台大屏',
    group: '经营驾驶舱',
    icon: Monitor,
    desc: '全平台实时态势大屏：一屏白话看清服务健康、对话体验、号池容量与自动巡检',
    essential: true,
    simpleGroup: '核心总览',
    keywords: [
      '大屏',
      '实时大屏',
      '平台大屏',
      '监控大屏',
      '态势',
      '全景',
      '平台状态',
      '系统量化评估',
      'Trace',
      'RSI',
      '自动体检',
    ],
  },
  {
    key: 'users',
    title: '用户',
    group: '经营驾驶舱',
    icon: Users,
    desc: '查用户、看余额与活跃，调余额或封禁账号',
    essential: true,
    simpleGroup: '核心总览',
    keywords: ['查用户', '调余额', '加积分', '扣积分', '封号', '解封', '注册', '留存', '邮箱'],
  },
  // ── 账号与调度 ──
  // OCV5-424: 服务池 and 订阅账号 are one tab (each service: subscription accounts with quota + API keys).
  {
    key: 'pools',
    title: '服务池',
    group: '账号与调度',
    icon: Boxes,
    desc: '各家模型的订阅账号、剩余额度和 API 密钥',
    essential: true,
    simpleGroup: '模型与额度',
    hubId: 'pool-hub',
    hubLabel: '订阅与密钥池',
    keywords: ['账号池', '订阅账号', 'API key', '密钥', '额度', '清冷却', '解除冷却', '号池'],
  },
  {
    key: 'remotePools',
    title: '远端服务池',
    group: '账号与调度',
    icon: Server,
    desc: '远端 Agent 节点的连通检测与模型上架',
    essential: false,
    simpleGroup: '模型与额度',
    hubId: 'pool-hub',
    hubLabel: '远端节点',
    keywords: ['远端节点', 'Codex', 'Antigravity', 'Grok', '节点探测', '上架模型'],
  },
  {
    key: 'accountGroups',
    title: '账号分组',
    group: '账号与调度',
    icon: Layers,
    desc: '决定请求优先走哪批账号、各占多少比重',
    essential: false,
    simpleGroup: '模型与额度',
    hubId: 'pool-hub',
    hubLabel: '调度分组',
    keywords: ['分组', '权重', '调度', '容量', '路由'],
  },
  {
    key: 'egressProxies',
    title: '代理池',
    group: '账号与调度',
    icon: Network,
    desc: '出口网络线路是否通畅，失败后自动冷却',
    essential: false,
    simpleGroup: '模型与额度',
    hubId: 'pool-hub',
    hubLabel: '出口代理',
    keywords: ['代理', '出口', '线路', 'IP', '网络'],
  },
  {
    key: 'pricing',
    title: '模型与服务商',
    group: '账号与调度',
    icon: Tag,
    desc: '模型卖多少钱、对谁可见、服务商是否健康',
    essential: true,
    simpleGroup: '模型与额度',
    hubId: 'model-hub',
    hubLabel: '模型与定价',
    keywords: ['定价', '价格', '上架模型', '下架模型', '模型可见', '服务商', '倍率'],
  },
  {
    key: 'modelGrants',
    title: '用户模型授权',
    group: '账号与调度',
    icon: ShieldCheck,
    desc: '给指定用户单独开放特殊模型',
    essential: false,
    simpleGroup: '模型与额度',
    hubId: 'model-hub',
    hubLabel: '特殊模型白名单',
    keywords: ['白名单', '授权', '特殊模型', '放行'],
  },
  // ── 运行资源 ──
  {
    key: 'containers',
    title: '容器',
    group: '运行资源',
    icon: Container,
    desc: '每位用户的工作环境是否在运行，可看日志或重启',
    essential: false,
    simpleGroup: '系统与安全',
    hubId: 'ops-hub',
    hubLabel: '用户容器',
    keywords: ['容器重启', '重启容器', '日志', '沙箱', '工作环境', '卡住'],
  },
  {
    key: 'hosts',
    title: '虚机池',
    group: '运行资源',
    icon: Server,
    desc: '服务器磁盘和容量还够不够用',
    essential: false,
    simpleGroup: '系统与安全',
    hubId: 'ops-hub',
    hubLabel: '主机容量',
    keywords: ['主机', '服务器', '磁盘', '扩容', '虚机', '容量'],
  },
  {
    key: 'siteDbHosts',
    title: '站点数据库池',
    group: '运行资源',
    icon: Database,
    desc: '管理托管站点的多节点 PostgreSQL 池、容量、备份与跨机热迁移',
    essential: false,
    simpleGroup: '系统与安全',
    hubId: 'ops-hub',
    hubLabel: '站点数据库池',
    keywords: ['数据库池', 'PostgreSQL', '站点库', 'PG', '热迁移', '备份', '加机器'],
  },
  // ── 财务与商业 ──
  {
    key: 'ledger',
    title: '积分流水',
    group: '财务与商业',
    icon: ScrollText,
    desc: '每一笔积分的进出明细，可导出表格对账',
    essential: false,
    simpleGroup: '财务与企业',
    hubId: 'finance-hub',
    hubLabel: '积分流水',
    keywords: ['流水', '账单', '对账', '导出', 'CSV', '扣费明细'],
  },
  {
    key: 'orders',
    title: '订单',
    group: '财务与商业',
    icon: ShoppingCart,
    desc: '用户充值是否到账，支付回调是否正常',
    essential: true,
    simpleGroup: '财务与企业',
    hubId: 'finance-hub',
    hubLabel: '充值订单',
    keywords: ['充值', '支付', '到账', '退款', '掉单', '回调'],
  },
  {
    key: 'plans',
    title: '充值套餐',
    group: '财务与商业',
    icon: CreditCard,
    desc: '设置充值档位：多少钱换多少积分',
    essential: true,
    simpleGroup: '财务与企业',
    hubId: 'finance-hub',
    hubLabel: '充值套餐',
    keywords: ['套餐', '档位', '优惠', '赠送积分'],
  },
  {
    key: 'org',
    title: '组织',
    group: '财务与商业',
    icon: Building2,
    desc: '企业团队账户、成员管理与开票申请',
    essential: true,
    simpleGroup: '财务与企业',
    hubId: 'finance-hub',
    hubLabel: '企业组织',
    keywords: ['企业', '团队', '开票', '发票', '成员', '组织'],
  },
  {
    key: 'sitePay',
    title: '站点支付与结算',
    group: '财务与商业',
    icon: Wallet,
    desc: '站点收款双关口 AI 审批、提现打款与三层巡检告警',
    essential: false,
    simpleGroup: '财务与企业',
    hubId: 'finance-hub',
    hubLabel: '站点支付',
    keywords: ['站点支付', '收款', '审批', '提现', '打款', '结算', '分账', '巡检', '创作者收益'],
  },
  // ── 用户声音与体验 ──
  {
    key: 'feedback',
    title: '反馈与评分',
    group: '用户声音与体验',
    icon: MessageSquare,
    desc: '用户提的意见和对回答的打分，逐条处理',
    essential: true,
    simpleGroup: '社区与用户',
    hubId: 'voice-hub',
    hubLabel: '反馈与评分',
    keywords: ['反馈', '投诉', '差评', '评分', '建议'],
  },
  {
    key: 'autoDreamFindings',
    title: '平台优化发现',
    group: '用户声音与体验',
    icon: WandSparkles,
    desc: '系统从匿名使用中自动总结出的改进建议',
    essential: false,
    simpleGroup: '社区与用户',
    hubId: 'voice-hub',
    hubLabel: '平台优化建议',
    keywords: ['优化建议', '改进', 'Auto-Dream', '洞察'],
  },
  {
    key: 'productFriction',
    title: '产品摩擦',
    group: '用户声音与体验',
    icon: Activity,
    desc: '用户遇到的报错与卡顿、是否已恢复、影响多少人',
    essential: false,
    simpleGroup: '社区与用户',
    hubId: 'voice-hub',
    hubLabel: '异常体验追踪',
    keywords: ['报错', '卡顿', '失败', '体验问题', '摩擦'],
  },
  // ── 用户触达 ──
  {
    key: 'inbox',
    title: '站内信',
    group: '用户触达',
    icon: Mail,
    desc: '给用户发通知，查看发送历史',
    essential: true,
    simpleGroup: '社区与用户',
    keywords: ['通知', '群发', '公告', '消息', '站内信'],
  },
  // ── 内容运营 ──
  {
    key: 'marketplace',
    title: 'AI 市场',
    group: '内容运营',
    icon: Store,
    desc: '审核用户投稿的专家与技能，决定上架或下架',
    essential: true,
    simpleGroup: '社区与用户',
    hubId: 'content-hub',
    hubLabel: '市场审核',
    keywords: ['市场', '投稿', '审核', '上架', '下架', '专家', '技能'],
  },
  {
    key: 'blog',
    title: '经验分享',
    group: '内容运营',
    icon: PenLine,
    desc: '复核用户经验文章，发布或撤下',
    essential: false,
    simpleGroup: '社区与用户',
    hubId: 'content-hub',
    hubLabel: '经验文章',
    keywords: ['文章', '博客', '经验', '发布'],
  },
  {
    key: 'tutorials',
    title: '教程工作室',
    group: '内容运营',
    icon: BookOpen,
    desc: '审核用户教程投稿，登记优秀案例',
    essential: false,
    simpleGroup: '社区与用户',
    hubId: 'content-hub',
    hubLabel: '实战教程',
    keywords: ['教程', '案例', '投稿'],
  },
  // ── 系统配置 ──
  {
    key: 'literature',
    title: '文献检索',
    group: '系统配置',
    icon: BookOpen,
    desc: '论文检索服务的连接、配额与使用情况',
    essential: false,
    simpleGroup: '系统与安全',
    hubId: 'config-hub',
    hubLabel: '文献服务配置',
    keywords: ['文献', '论文', '检索', '学术'],
  },
  {
    key: 'settings',
    title: '系统设置',
    group: '系统配置',
    icon: Settings,
    desc: '平台开关与参数，改之前先看影响',
    essential: true,
    simpleGroup: '系统与安全',
    hubId: 'config-hub',
    hubLabel: '常用系统设置',
    keywords: ['设置', '开关', '配置', '参数', '体验与资源预算中心', '预算', '限制', '并发', '超时'],
  },
  // ── 运行与事故 ──
  {
    key: 'health',
    title: '服务健康（SLO）',
    group: '运行与事故',
    icon: Activity,
    desc: '平台可用率目标与服务健康状态，快速发现需要处理的异常',
    essential: true,
    simpleGroup: '系统与安全',
    hubId: 'ops-hub',
    hubLabel: '运行健康',
    keywords: ['健康', '可用性', '成功率', 'SLO', '宕机', '故障', '服务健康'],
  },
  {
    key: 'alerts',
    title: '告警',
    group: '运行与事故',
    icon: Bell,
    desc: '正在发生的告警，确认、静默或通知到人',
    essential: true,
    simpleGroup: '系统与安全',
    hubId: 'ops-hub',
    hubLabel: '告警处理',
    keywords: ['告警', '报警', '静默', '确认告警', '通知'],
  },
  {
    key: 'contentReviews',
    title: '内容记录',
    group: '审计与安全',
    icon: ShieldCheck,
    desc: '违规内容说明、用户申诉与累计封号',
    essential: false,
    simpleGroup: '系统与安全',
    hubId: 'security-hub',
    hubLabel: '违规与申诉',
    keywords: ['违规', '申诉', '封号', '内容审核', '风控'],
  },
  {
    key: 'selfheal',
    title: '自愈修复',
    group: '运行与事故',
    icon: Wrench,
    desc: '系统自动发现并修复的故障记录',
    essential: false,
    simpleGroup: '系统与安全',
    hubId: 'ops-hub',
    hubLabel: '自动修复',
    keywords: ['自愈', '自动修复', '事故', '恢复'],
  },
  // ── 审计与安全 ──
  {
    key: 'audit',
    title: '审计与安全',
    group: '审计与安全',
    icon: History,
    desc: '谁在什么时候做了什么操作，以及安全事件',
    essential: true,
    simpleGroup: '系统与安全',
    hubId: 'security-hub',
    hubLabel: '安全与操作记录',
    keywords: ['审计', '操作记录', '日志', '安全事件', '登录记录'],
  },
  {
    key: 'systemEval',
    title: '系统量化评估',
    group: '审计与安全',
    icon: Gauge,
    desc: '平台 12 项核心质量指标对照、门禁健康、限流触发与数据采集质量',
    essential: false,
    simpleGroup: '系统与安全',
    hubId: 'security-hub',
    hubLabel: '系统量化评估',
    keywords: [
      '量化评估',
      '黄金指标',
      '评分卡',
      'scorecard',
      '门禁健康',
      'limit.hit',
      '埋点健康',
      'systemEval',
    ],
  },
  {
    key: 'traceWaterfall',
    title: '请求耗时瀑布（Trace）',
    group: '审计与安全',
    icon: ListTree,
    desc: '按请求编号反查排队、路由、首字响应、模型推理与工具执行各阶段耗时及诊断信息',
    essential: false,
    simpleGroup: '系统与安全',
    hubId: 'security-hub',
    hubLabel: '请求耗时瀑布',
    keywords: [
      'trace',
      'traceId',
      '请求ID',
      '瀑布',
      'waterfall',
      '耗时',
      '首字',
      'TTFT',
      '排障',
      'traceWaterfall',
    ],
  },
  {
    key: 'rsiCockpit',
    title: '评测自进化闭环（RSI）',
    group: '审计与安全',
    icon: WandSparkles,
    desc: '异常案例转评测队列、评测防篡改守卫、策略效果对比与系统运行参数面板',
    essential: false,
    simpleGroup: '系统与安全',
    hubId: 'security-hub',
    hubLabel: '评测自进化',
    keywords: [
      'RSI',
      '自进化',
      '评测闭环',
      '防改考卷',
      'Pareto',
      'Harbor',
      'LimitRegistry',
      'rsiCockpit',
    ],
  },
]

/** 个人版自托管专属页元数据：不进默认 34 个商业通用页列表，仅在服务端探测确认启用后按需注入。 */
export const SELFHOST_GOVERNANCE_META: AdminPageMeta = {
  key: 'governance',
  title: '自治治理',
  group: '审计与安全',
  desc: '需要你拍板的审批、总开关与熔断解锁',
  icon: ShieldAlert,
  dogfoodOnly: true,
  // 启用后待拍板事项不能藏进高级菜单：简洁模式下同样直接展示。
  essential: true,
  simpleGroup: '系统与安全',
  hubId: 'security-hub',
  hubLabel: '自治治理',
  keywords: ['治理', '审批', '拍板', '总闸', '熔断'],
}

export const SELFHOST_MOVE_META: AdminPageMeta = {
  key: 'hostMove',
  title: '迁移与恢复',
  group: '运行资源',
  desc: '检查个人版换机条件、备份状态及待处理项',
  icon: HardDrive,
  dogfoodOnly: true,
  essential: true,
  simpleGroup: '系统与安全',
  keywords: ['迁移', '换机', '搬家', '恢复', '备份', '灾备', '预检'],
}

export const SELFHOST_PAGE_METAS = [SELFHOST_GOVERNANCE_META, SELFHOST_MOVE_META]

/** 聚合组定义：成员顺序即胶囊切换条顺序；`primary` 为简洁侧栏中的主入口。 */
export type AdminHubDef = {
  id: AdminHubId
  title: string
  primary: string
  keys: readonly string[]
}

export const ADMIN_HUBS: readonly AdminHubDef[] = [
  { id: 'model-hub', title: '模型', primary: 'pricing', keys: ['pricing', 'modelGrants'] },
  {
    id: 'pool-hub',
    title: '账号池',
    primary: 'pools',
    keys: ['pools', 'remotePools', 'accountGroups', 'egressProxies'],
  },
  {
    id: 'finance-hub',
    title: '财务',
    primary: 'orders',
    keys: ['orders', 'ledger', 'plans', 'org', 'sitePay'],
  },
  {
    id: 'content-hub',
    title: '内容',
    primary: 'marketplace',
    keys: ['marketplace', 'tutorials', 'blog'],
  },
  {
    id: 'voice-hub',
    title: '用户声音',
    primary: 'feedback',
    keys: ['feedback', 'autoDreamFindings', 'productFriction'],
  },
  {
    id: 'ops-hub',
    title: '运行',
    primary: 'health',
    keys: ['health', 'alerts', 'containers', 'hosts', 'siteDbHosts', 'selfheal'],
  },
  {
    id: 'security-hub',
    title: '安全',
    primary: 'audit',
    keys: ['audit', 'contentReviews', 'systemEval', 'traceWaterfall', 'rsiCockpit', 'governance'],
  },
  { id: 'config-hub', title: '配置', primary: 'settings', keys: ['settings', 'literature'] },
]

/** tab key 白名单（路由回落判定；默认仅含 34 个商业通用页）。 */
export const adminTabKeys = new Set(ADMIN_PAGE_METAS.map((p) => p.key))

/** Retired tab keys still reached by old links / bookmarks → their current tab. */
export const ADMIN_TAB_ALIASES: Readonly<Record<string, string>> = { accounts: 'pools' }

/** 取某 tab 的纯元数据；非法 key 回落 dashboard（第一页）。 */
export function getAdminPageMeta(tab: string): AdminPageMeta {
  const key = ADMIN_TAB_ALIASES[tab] ?? tab
  return ADMIN_PAGE_METAS.find((p) => p.key === key) ?? ADMIN_PAGE_METAS[0]!
}

/** 供页面层按旧函数名迁移消费的元数据别名。 */
export const getAdminPage = getAdminPageMeta

// ── 简洁导航 / 聚合组（纯元数据层；registry 复用同一套算法挂载懒组件） ──

/** 简洁导航选项：在可见性之外带上当前激活 tab，确保低频页激活时侧栏绝不「迷路」。 */
export type AdminSimpleNavOptions = AdminVisibilityOptions & { activeTab?: string }

export type AdminSimpleGroupEntry<T extends AdminPageMeta = AdminPageMeta> = {
  group: AdminSimpleGroup
  pages: T[]
  /** 当前激活的低频页被临时附带进本组时，记录其 key（侧栏可加「临时」提示）。 */
  transientKey?: string
  /** 被临时附带页所属聚合组的主入口 key（侧栏可弱高亮）。 */
  transientParentKey?: string
}

function resolveTabKey(tab: string | undefined): string | undefined {
  if (!tab) return undefined
  return ADMIN_TAB_ALIASES[tab] ?? tab
}

/** 当前可见的全部页面元数据（34 个通用页 + 确认启用后的个人版专属页）。 */
export function listVisibleAdminPageMetas(opts?: AdminVisibilityOptions): AdminPageMeta[] {
  return opts?.selfhostGovernance
    ? [...ADMIN_PAGE_METAS, ...SELFHOST_PAGE_METAS]
    : [...ADMIN_PAGE_METAS]
}

/** 按 key 取聚合组定义。 */
export function getAdminHubDef(hubId: string | undefined): AdminHubDef | undefined {
  if (!hubId) return undefined
  return ADMIN_HUBS.find((h) => h.id === hubId)
}

/** 由给定页面列表构造 5 个简洁分组；激活的低频页临时附带在同聚合组成员之后。 */
export function buildSimpleAdminGroups<T extends AdminPageMeta>(
  pages: readonly T[],
  activeTab?: string,
): AdminSimpleGroupEntry<T>[] {
  const groups: AdminSimpleGroupEntry<T>[] = ADMIN_SIMPLE_GROUP_ORDER.map((group) => ({
    group,
    pages: pages.filter((p) => p.essential === true && p.simpleGroup === group),
  }))
  const activeKey = resolveTabKey(activeTab)
  const active = activeKey ? pages.find((p) => p.key === activeKey) : undefined
  if (active && active.essential !== true) {
    const hub = getAdminHubDef(active.hubId)
    const primary = hub ? pages.find((p) => p.key === hub.primary) : undefined
    const targetGroup = active.simpleGroup ?? primary?.simpleGroup ?? ADMIN_SIMPLE_GROUP_ORDER[0]
    const entry = groups.find((g) => g.group === targetGroup)
    if (entry) {
      let insertAt = entry.pages.length
      if (active.hubId) {
        const lastPeer = entry.pages.reduce((acc, p, i) => (p.hubId === active.hubId ? i : acc), -1)
        if (lastPeer >= 0) insertAt = lastPeer + 1
      }
      entry.pages = [...entry.pages.slice(0, insertAt), active, ...entry.pages.slice(insertAt)]
      entry.transientKey = active.key
      if (primary && primary.key !== active.key) entry.transientParentKey = primary.key
    }
  }
  return groups.filter((g) => g.pages.length > 0)
}

/** 由给定页面列表取某 tab 所在聚合组的全部可见成员（按聚合组顺序，含自身；无聚合组返回空）。 */
export function buildAdminHubPeers<T extends AdminPageMeta>(pages: readonly T[], tab: string): T[] {
  const key = resolveTabKey(tab)
  const page = key ? pages.find((p) => p.key === key) : undefined
  const hub = getAdminHubDef(page?.hubId)
  if (!hub) return []
  return hub.keys.flatMap((k) => {
    const found = pages.find((p) => p.key === k)
    return found ? [found] : []
  })
}

/** 纯元数据版简洁分组（AdminShell 侧栏直接消费，零页面组件依赖）。 */
export function getSimpleAdminGroupMetas(opts?: AdminSimpleNavOptions): AdminSimpleGroupEntry[] {
  return buildSimpleAdminGroups(listVisibleAdminPageMetas(opts), opts?.activeTab)
}

/** 纯元数据版聚合组成员。 */
export function getAdminHubPeerMetas(tab: string, opts?: AdminVisibilityOptions): AdminPageMeta[] {
  return buildAdminHubPeers(listVisibleAdminPageMetas(opts), tab)
}

/** 简洁模式下被收进「高级菜单」的可见页数量（用于切换按钮文案）。 */
export function countAdvancedAdminPages(opts?: AdminVisibilityOptions): number {
  return listVisibleAdminPageMetas(opts).filter((p) => p.essential !== true).length
}
