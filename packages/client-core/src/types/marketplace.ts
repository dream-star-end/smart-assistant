import type {
  MarketplaceArtifactKind,
  MarketplaceCapabilityInstallOutcome,
  MarketplaceCapabilityReadiness,
  MarketplaceCapabilityRef,
  MarketplacePluginType,
  MarketplaceReviewSource,
} from '@openclaude/protocol/browser'

export type {
  MarketplaceCapabilityReadiness,
  MarketplaceCapabilityRef,
} from '@openclaude/protocol/browser'

// ── AI 市场（marketplace，见 packages/commercial/src/marketplace） ──────────

/** 静态安全扫描命中项（发布被拦截时返回，前端做友好提示）。 */
export type MarketplaceRiskFlag = {
  category: string;
  severity: string;
  code: string;
  message: string;
  sample?: string;
  block: boolean;
};

/** 市场目录卡片（GET /api/marketplace/search 的 results 项）。 */
export type MarketplaceCard = {
  slug: string;
  /** 加法兼容投影；存量 `kind=connector` 在产品层展示为 plugin。 */
  artifactKind?: MarketplaceArtifactKind;
  pluginType?: MarketplacePluginType | null;
  kind: MarketplaceKind;
  name: string;
  description: string;
  tags: string[];
  /** 仅 embedding 检索时带回，用于排序展示，可忽略。 */
  score?: number;
  /** 当前活跃安装数（≈使用人数；旧后端可能不带）。 */
  installCount?: number;
  /** 平台预设 agent(开箱即用,无需安装)。 */
  preset?: boolean;
  /** 平台验证的官方身份；不等于预装，官方 Plugin 仍可能需要用户安装。 */
  official?: boolean;
  /** 官方默认连接器：平台预装，无 install/uninstall。 */
  preinstalled?: boolean;
  /** 发布者自报评测摘要(仅有数据时渲染徽记;展示须标注"发布者提供·未经平台验证")。 */
  benchmark?: { withPassRate: number; withoutPassRate: number; cases: number } | null;
  // ── 人向商品层（storefront 元数据；权威枚举见 @openclaude/protocol taxonomy） ──
  // 全部可选:旧后端/存量 NULL 数据缺字段时 UI 优雅降级(显示未分类/不渲染该区块)。
  /** 分类 id(∈ MARKETPLACE_CATEGORIES;缺/未知 → 未分类)。 */
  category?: string | null;
  /** 适用场景(1-4 条),卡片透出用于分类导航与「为什么适配你」的解释。 */
  useCases?: string[];
  /** 平台精选权重(越小越靠前;null/缺省=非精选)。只由平台运维脚本写入。 */
  featuredRank?: number | null;
  // ── 真实使用信号（批2;全部可选,旧后端缺字段 → UI 优雅降级不渲染） ──
  /** 近 30 天技能使用事件数（skill_view 计次;缺/0 时卡片沿用安装数徽章）。 */
  usage30d?: number;
  /** 近 30 天去重使用人数(>0 → 卡片以「30天 N 人在用」替代安装数徽章位)。 */
  users30d?: number;
  /** 使用后评分聚合;样本(up+down)<5 时**服务端直接返回 null**(前端零阈值判断,权威在服务端)。 */
  rating?: { up: number; down: number } | null;
};

/** 市场检索响应。method=all 为空查询返全部目录（分页返回）。 */
export type MarketplaceSearchResult = {
  results: MarketplaceCard[];
  method: "all" | "keyword" | "embed";
  total?: number;
  offset?: number;
  limit?: number;
  hasMore?: boolean;
};

/** 市场条目类型（技能 / 智能体）。 */
export type MarketplaceKind = "skill" | "agent" | "connector";

export type MarketplaceInstallResult = MarketplaceCapabilityInstallOutcome & {
  ok: boolean;
  slug: string;
  kind: MarketplaceKind;
  artifactKind?: MarketplaceArtifactKind;
  pluginType?: MarketplacePluginType | null;
  version: string;
  note: string;
  installedDeps: number;
};

/** 市场条目详情（GET /api/marketplace/:slug 的 detail，含完整工件供安装确认）。 */
export type MarketplaceDetail = {
  slug: string;
  artifactKind?: MarketplaceArtifactKind;
  pluginType?: MarketplacePluginType | null;
  kind: MarketplaceKind;
  state: string;
  ownerUserId: string;
  version: string;
  versionId: string;
  name: string;
  description: string;
  tags: string[];
  artifactHash: string;
  /** 通用原始工件（技能=SKILL.md；智能体=manifest）。 */
  rawArtifact: string;
  /** 技能专有：SKILL.md（智能体为 null）。 */
  rawSkillMd?: string | null;
  /** 结构化元数据（智能体：model/toolsets/skillDeps；技能为 null）。 */
  manifest?: unknown;
  capabilityReadiness?: MarketplaceCapabilityReadiness;
  /** @deprecated Legacy servers may include scanner diagnostics; storefronts must not render them. */
  riskFlags?: MarketplaceRiskFlag[];
  /** 审核来源；旧后端缺字段时 UI 使用不夸大的通用文案。 */
  reviewSource?: MarketplaceReviewSource | null;
  installCount: number;
  /** 平台预设 agent(开箱即用,无需安装)。 */
  preset?: boolean;
  /** 平台验证的官方身份；不等于预装。 */
  official?: boolean;
  /** 精确平台默认 Plugin：开箱即用，无 install/uninstall。 */
  preinstalled?: boolean;
  connectorContract?: {
    authMode: string;
    approvedOrigins: string[];
    actions: Array<{ id: string; effect: string }>;
  } | null;
  /** 附属文件(references/assets/evals;path → content)。 */
  rawBundle?: Record<string, string> | null;
  /** 发布者自报评测摘要(展示须标注"发布者提供")。 */
  benchmark?: { withPassRate: number; withoutPassRate: number; cases: number } | null;
  // ── 人向商品层（detail 透出全部 storefront 字段；全部可选,缺则优雅降级） ──
  /** 分类 id(∈ MARKETPLACE_CATEGORIES;缺/未知 → 未分类)。 */
  category?: string | null;
  /** 适用场景(1-4 条)。 */
  useCases?: string[];
  /** 效果示例(0-4 条):「给它什么→得到什么」的具体产出示例。 */
  outcomeExamples?: string[];
  /** 人向富介绍(Markdown 渲染;≤16384 字)。 */
  humanMd?: string | null;
  /** 平台精选权重(越小越靠前;null=非精选)。 */
  featuredRank?: number | null;
  // ── 真实使用信号（批2;全部可选,旧后端缺字段 → UI 优雅降级不渲染） ──
  /** 近 30 天技能使用事件数（skill_view 计次）。 */
  usage30d?: number;
  /** 近 30 天去重使用人数。 */
  users30d?: number;
  /** 使用后评分聚合;样本(up+down)<5 时**服务端直接返回 null**(前端零阈值判断,权威在服务端)。 */
  rating?: { up: number; down: number } | null;
};

/** 已安装条目（GET /api/marketplace/installed 的 installed 项）。 */
export type MarketplaceInstalled = {
  slug: string;
  artifactKind?: MarketplaceArtifactKind;
  pluginType?: MarketplacePluginType | null;
  kind: MarketplaceKind;
  version: string;
  versionId: string;
  name: string;
  artifactHash: string;
  /** 用户显式分配的归属；不含 Agent 依赖自动带来的绑定。 */
  manualAgentIds?: string[];
  /** 兼容展示投影：手动归属 + Agent 依赖归属。 */
  agentIds?: string[];
  installedAt: string;
  listingState: string;
  /** listing 当前上架版本（升级可见性；旧后端/无上架版本时缺省）。 */
  latestVersion?: string | null;
  latestVersionId?: string | null;
  capabilityReadiness?: MarketplaceCapabilityReadiness;
};

/** 我的发布记录（GET /api/marketplace/my-publishes 的 publishes 项）。 */
export type MarketplaceMyPublish = {
  versionId: string;
  slug: string;
  artifactKind?: MarketplaceArtifactKind;
  pluginType?: MarketplacePluginType | null;
  kind: MarketplaceKind;
  version: string;
  name: string;
  /** pending | approved | rejected */
  status: string;
  /** 审核备注（拒绝理由等）。 */
  reviewNote?: string | null;
  reviewSource?: MarketplaceReviewSource | null;
  createdAt: string;
  reviewedAt?: string | null;
  /** 该版本是否 listing 当前上架版本。 */
  isCurrent: boolean;
  /** listing 状态（active/unlisted/revoked）。 */
  listingState: string;
};

/** 批量审核结果（POST /api/admin/marketplace/review-batch）。 */
export type MarketplaceReviewBatchResult = {
  ok: boolean;
  reviewed: number;
  failed: number;
  results: Array<{ versionId: string; ok: boolean; code?: string; message?: string }>;
};

/** 待审版本（GET /api/admin/marketplace/pending 的 pending 项，含完整工件供审核）。 */
export type MarketplacePending = {
  versionId: string;
  slug: string;
  kind: MarketplaceKind;
  version: string;
  name: string;
  description: string;
  tags: string[];
  /** 通用原始工件（技能=SKILL.md；智能体=manifest）。 */
  rawArtifact: string;
  artifactHash: string;
  rawSkillMd?: string | null;
  manifest?: unknown;
  riskFlags: MarketplaceRiskFlag[];
  submittedBy: string;
  ownerUserId: string;
  createdAt: string;
  rawBundle?: Record<string, string> | null;
  benchmark?: { withPassRate: number; withoutPassRate: number; cases: number } | null;
  /** AI 审核意见（escalate/warn 降级/解析失败时的原因）；人审展开区「供参考」展示。 */
  aiNote?: string | null;
  // ── 人向商品层（审核队列透出全部 storefront 字段;缺 category/useCases 打「缺失」徽章） ──
  /** 分类 id(∈ MARKETPLACE_CATEGORIES;缺/未知 → 未分类)。 */
  category?: string | null;
  useCases?: string[];
  outcomeExamples?: string[];
  humanMd?: string | null;
};

/** AI 自动审批记录项（GET /api/admin/marketplace/ai-reviews；review_source='ai'）。 */
export type MarketplaceAiReview = {
  versionId: string;
  slug: string;
  kind: MarketplaceKind;
  version: string;
  name: string;
  /** AI 最终裁决落到 status。 */
  status: "approved" | "rejected" | string;
  aiNote?: string | null;
  reviewedAt?: string | null;
};

/** 我的智能体项（GET /api/marketplace/my-agents：默认全能助手 + 已安装）。 */
export type MarketplaceMyAgent = {
  id: string;
  slug: string;
  name: string;
  description: string;
  avatarEmoji?: string | null;
  model?: string | null;
  version?: string | null;
  installed: boolean;
  isDefault?: boolean;
  /** 平台预设(编程/办公/科研):开箱即用、不可卸载、恒为最新上架版本。 */
  preset?: boolean;
  capabilityReadiness?: MarketplaceCapabilityReadiness;
};

/**
 * 人向商品层发布字段（两条发布路径对称）。这些是发布级 storefront 元数据,
 * **不进 SKILL.md 工件 / agent manifest** —— 后端在 validateAgentManifest 前从
 * manifestInput 剔除,前端只负责按契约传上去。
 */
export type MarketplaceHumanMetaInput = {
  /** 分类 id(必填,须 ∈ MARKETPLACE_CATEGORIES)。 */
  category?: string;
  /** 适用场景(必填 1-4 条,每条 trim 后 4-120 字)。 */
  useCases?: string[];
  /** 效果示例(选填 0-4 条,每条 trim 后 ≤200 字)。 */
  outcomeExamples?: string[];
  /** 人向富介绍(选填,≤16384 字,Markdown)。 */
  humanMd?: string;
};

/** 智能体发布入参（POST /api/marketplace/agent/publish；manifest 白名单字段 + storefront 元数据）。 */
export type MarketplaceAgentPublishInput = MarketplaceHumanMetaInput & {
  slug: string;
  version: string;
  name: string;
  description: string;
  tags: string[];
  model: string;
  toolsets: string[];
  capabilities: MarketplaceCapabilityRef[];
  skillDeps: string[];
  persona: string;
  displayName?: string;
  avatarEmoji?: string;
  greeting?: string;
};

/** 连接器技术发布入参；securityDecision 是发布者建议，最终以平台审核签名决定为准。 */
export type MarketplaceConnectorPublishInput = MarketplaceHumanMetaInput & {
  version: string;
  spec: Record<string, unknown>;
  securityDecision: Record<string, unknown>;
  tags: string[];
};

/** 发布入参（POST /api/marketplace/publish；含 storefront 元数据）。 */
export type MarketplacePublishInput = MarketplaceHumanMetaInput & {
  slug: string;
  version: string;
  name: string;
  description: string;
  body: string;
  tags: string[];
  /** 附属文本文件(references/ assets/ evals/;scripts 暂不支持)。 */
  files?: Array<{ path: string; content: string }>;
  /** 发布者自报评测摘要(来自本地评测 last-run,可选)。 */
  benchmark?: { withPassRate: number; withoutPassRate: number; cases: number };
};

/** 发布响应（200 已提交待审）。 */
export type MarketplacePublishResult = {
  ok: boolean;
  versionId: string;
  status: string;
  riskFlags: MarketplaceRiskFlag[];
  note: string;
};
