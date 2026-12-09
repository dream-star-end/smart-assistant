import {
  Activity,
  Bell,
  BookOpen,
  Boxes,
  Building2,
  Container,
  CreditCard,
  History,
  Layers,
  LayoutDashboard,
  Mail,
  MessageSquare,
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
  type LucideIcon,
} from "lucide-react";

/**
 * 管理后台纯元数据与路由白名单（无页面组件动态导入，OCV5-1150 破环）。
 * 各 `admin/pages/*` 与 `admin/router.tsx` 单向依赖本模块；`admin/registry.tsx` 仅负责
 * 把每页懒加载 `Component` 挂载到本表之上。
 */
export type AdminGroup =
  | "经营驾驶舱"
  | "账号与调度"
  | "运行资源"
  | "财务与商业"
  | "用户声音与体验"
  | "用户触达"
  | "内容运营"
  | "系统配置"
  | "运行与事故"
  | "审计与安全";

/** 侧栏分组渲染顺序（权威）。 */
export const ADMIN_GROUP_ORDER: AdminGroup[] = [
  "经营驾驶舱",
  "账号与调度",
  "运行资源",
  "财务与商业",
  "用户声音与体验",
  "用户触达",
  "内容运营",
  "系统配置",
  "运行与事故",
  "审计与安全",
];

export type AdminPageMeta = {
  /** tab key（深链 #tab=<key>，与旧 vanilla 一致；含大写如 accountGroups/modelGrants）。 */
  key: string;
  /** 侧栏 / 页头标题。 */
  title: string;
  group: AdminGroup;
  /** 一句话描述（侧栏 tooltip + 页头副标题）。 */
  desc: string;
  icon: LucideIcon;
  /** 仅在 deployEnv=dogfood 治理控制面启用时展示于侧栏（prod 自动隐藏防泄漏）。 */
  dogfoodOnly?: boolean;
  /** @deprecated 旧字段名，等价于 `dogfoodOnly`；保留以向后兼容。 */
  selfhostOnly?: boolean;
};

export type AdminVisibilityOptions = {
  selfhostGovernance?: boolean;
};

export const ADMIN_PAGE_METAS: readonly AdminPageMeta[] = [
  // ── 经营驾驶舱 ──
  { key: "dashboard", title: "总览", group: "经营驾驶舱", desc: "收入、用量、资源和告警", icon: LayoutDashboard },
  { key: "users", title: "用户", group: "经营驾驶舱", desc: "增长、留存、余额和详情", icon: Users },
  // ── 账号与调度 ──
  // OCV5-424: 服务池 and 订阅账号 are one tab (each service: subscription accounts with quota + API keys).
  { key: "pools", title: "服务池", group: "账号与调度", desc: "各服务的订阅账号、使用额度与 API key", icon: Boxes },
  { key: "remotePools", title: "远端服务池", group: "账号与调度", desc: "远端 Agent 底座节点（CC 交互模式 / Codex / Antigravity / Grok）探测与模型上架", icon: Server },
  { key: "accountGroups", title: "账号分组", group: "账号与调度", desc: "容量、权重和调度边界", icon: Layers },
  { key: "egressProxies", title: "代理池", group: "账号与调度", desc: "出口线路和失败冷却", icon: Network },
  // ── 运行资源 ──
  { key: "containers", title: "容器", group: "运行资源", desc: "运行态、日志和重启动作", icon: Container },
  { key: "hosts", title: "虚机池", group: "运行资源", desc: "磁盘、容量和调度状态", icon: Server },
  // ── 财务与商业 ──
  { key: "ledger", title: "积分流水", group: "财务与商业", desc: "账务明细和 CSV 导出", icon: ScrollText },
  { key: "orders", title: "订单", group: "财务与商业", desc: "支付状态和回调详情", icon: ShoppingCart },
  { key: "pricing", title: "模型与服务商", group: "财务与商业", desc: "模型定价、可见性与服务商健康", icon: Tag },
  { key: "plans", title: "充值套餐", group: "财务与商业", desc: "金额、积分和排序", icon: CreditCard },
  { key: "org", title: "组织", group: "财务与商业", desc: "组织账户、成员和开票申请", icon: Building2 },
  { key: "modelGrants", title: "用户模型授权", group: "财务与商业", desc: "按用户放行特殊模型", icon: ShieldCheck },
  { key: "sitePay", title: "站点支付与结算", group: "财务与商业", desc: "站点收款双关口 AI 审批、提现打款与三层巡检告警", icon: Wallet },
  // ── 用户声音与体验 ──
  { key: "feedback", title: "反馈与评分", group: "用户声音与体验", desc: "用户反馈、响应评分与处理闭环", icon: MessageSquare },
  { key: "autoDreamFindings", title: "平台优化发现", group: "用户声音与体验", desc: "Auto‑Dream 匿名聚合的平台改进建议", icon: WandSparkles },
  { key: "productFriction", title: "产品摩擦", group: "用户声音与体验", desc: "用户可见失败、恢复与受影响范围", icon: Activity },
  // ── 用户触达 ──
  { key: "inbox", title: "站内信", group: "用户触达", desc: "发送、历史和触达记录", icon: Mail },
  // ── 内容运营 ──
  { key: "marketplace", title: "AI 市场", group: "内容运营", desc: "审核投稿、上架和下架", icon: Store },
  { key: "blog", title: "经验分享", group: "内容运营", desc: "AI 审核结果复核、发布与下架用户经验文章", icon: PenLine },
  { key: "tutorials", title: "教程工作室", group: "内容运营", desc: "审核用户教程投稿，并登记外部案例评测 / 改进罗盘", icon: BookOpen },
  // ── 系统配置 ──
  { key: "literature", title: "文献检索", group: "系统配置", desc: "检索服务连接、配额和运行数据", icon: BookOpen },
  { key: "settings", title: "系统设置", group: "系统配置", desc: "配置风险、变更预览和审计", icon: Settings },
  // ── 运行与事故 ──
  { key: "health", title: "健康与 SLO", group: "运行与事故", desc: "业务 SLO、服务依赖和当前行动", icon: Activity },
  { key: "alerts", title: "告警", group: "运行与事故", desc: "当前行动、确认、静默和投递", icon: Bell },
  { key: "contentReviews", title: "内容记录", group: "审计与安全", desc: "违规说明、申诉和累计封号", icon: ShieldCheck },
  { key: "selfheal", title: "自愈修复", group: "运行与事故", desc: "异常事故、持续时间与自动修复审计", icon: Wrench },
  // ── 审计与安全 ──
  { key: "audit", title: "审计与安全", group: "审计与安全", desc: "管理操作、安全事件与主机审计", icon: History },
];

/** 个人版自托管专属页元数据：不进默认 29 商业通用页列表，仅在服务端探测确认启用后按需注入。 */
export const SELFHOST_GOVERNANCE_META: AdminPageMeta = {
  key: "governance",
  title: "自治治理",
  group: "审计与安全",
  desc: "零看码审批台、物理总闸开关、熔断解锁与健康驾驶舱",
  icon: ShieldAlert,
  dogfoodOnly: true,
};

/** tab key 白名单（路由回落判定；默认仅含 29 个商业通用页）。 */
export const adminTabKeys = new Set(ADMIN_PAGE_METAS.map((p) => p.key));

/** Retired tab keys still reached by old links / bookmarks → their current tab. */
export const ADMIN_TAB_ALIASES: Readonly<Record<string, string>> = { accounts: "pools" };

/** 取某 tab 的纯元数据；非法 key 回落 dashboard（第一页）。 */
export function getAdminPageMeta(tab: string): AdminPageMeta {
  const key = ADMIN_TAB_ALIASES[tab] ?? tab;
  return ADMIN_PAGE_METAS.find((p) => p.key === key) ?? ADMIN_PAGE_METAS[0]!;
}

/** 供页面层按旧函数名迁移消费的元数据别名。 */
export const getAdminPage = getAdminPageMeta;
