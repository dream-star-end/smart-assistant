import type {
  SitesSummaryResponseContract,
  UserSiteAccessRoleContract,
  UserSiteCustomDomainStatusContract,
  UserSiteItemContract,
  UserSiteVisibilityContract,
} from '@openclaude/protocol/httpContractsTypes'

// ── 教程工作室（公开目录仍走 /api/tutorials；快照/评测字段集中于此便于对齐） ─

export type CommunityTutorialCategory = "research" | "coding" | "general";
export type CommunityTutorialStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "withdrawn"
  | "draft"
  | "takedown";
export type TutorialKind = "markdown" | "snapshot";

/** 公开快照轨迹：inline 脱敏消息、分页清单，或公开 blob ref。 */
export type TutorialSnapshotPageRef = {
  role?: string;
  sha256: string;
  bytes?: number;
  messageCount?: number;
};

export type TutorialSnapshotPayload = {
  schemaVersion?: number;
  sanitizerVersion?: string;
  messageCount?: number;
  messages?: unknown[];
  manifest?: unknown;
  inlinePages?: unknown;
  pages?: TutorialSnapshotPageRef[];
  artifacts?: Array<{
    title?: string;
    name?: string;
    role?: string;
    sha256: string;
    bytes?: number;
    mimeType?: string;
    mime?: string;
  }>;
  publicRef?: string | null;
};

export type TutorialBlobRef = {
  sha256: string;
  role: string;
  kind: string;
  mime: string;
  bytes: number;
};

export type TutorialArtifact = {
  sha256: string;
  name: string;
  mime: string;
  bytes: number;
  role?: string | null;
  kind?: string | null;
  embedUrl?: string | null;
  downloadUrl?: string | null;
  interactive?: boolean;
};

export type CommunityTutorialSummary = {
  id: string;
  title: string;
  summary: string;
  category: CommunityTutorialCategory;
  authorName: string;
  publishedAt: string;
  kind?: TutorialKind;
  /** 正文第一张图（封面）；没有图为 null。 */
  coverSha?: string | null;
  readMinutes?: number;
};

export type CommunityTutorialDetail = CommunityTutorialSummary & {
  bodyMarkdown: string;
  snapshot?: TutorialSnapshotPayload | null;
  artifacts?: TutorialArtifact[];
  refs?: TutorialBlobRef[];
};

export type CommunityTutorialMine = {
  id: string;
  title: string;
  summary: string;
  category: CommunityTutorialCategory;
  bodyMarkdown: string;
  status: CommunityTutorialStatus;
  reviewNote: string | null;
  createdAt: string;
  reviewedAt: string | null;
  publishedAt: string | null;
  kind?: TutorialKind;
  snapshot?: TutorialSnapshotPayload | null;
  artifacts?: TutorialArtifact[];
  /** pending 且在等人工（AI 拿不准、出错或审核关闭）。 */
  needsHuman?: boolean;
  reviewSource?: "human" | "ai" | null;
  viewCount?: number;
  coverSha?: string | null;
  readMinutes?: number;
  /** 正文版本：改过再审或修改通过时 +1。 */
  contentVersion?: number;
  /** 已发布帖最近一次修改（在审或没通过）；线上仍是旧版。 */
  edit?: CommunityTutorialEdit | null;
};

export type CommunityTutorialEdit = {
  id: string;
  status: "pending" | "rejected";
  needsHuman: boolean;
  reviewNote: string | null;
  title: string;
  summary: string;
  category: CommunityTutorialCategory;
  bodyMarkdown: string;
  createdAt: string;
  reviewedAt: string | null;
};

/** 提交修改的结果：inplace = 稿件回到待审；pending = 已发布帖的修改在审，线上仍是旧版。 */
export type CommunityTutorialReviseResult = {
  id: string;
  mode: "inplace" | "pending";
  revisionId: string;
  contentVersion: number;
};

export type CommunityTutorialPending = CommunityTutorialMine & {
  authorName: string;
  /** 审核时原样带回（p:<正文版本> / r:<修改稿 id>），作者中途改过服务端返回 409。 */
  reviewToken?: string;
};

export type CommunityTutorialDraft = {
  title: string;
  summary: string;
  category: CommunityTutorialCategory;
  bodyMarkdown: string;
};

export type TutorialSnapshotArtifactDraft = {
  name: string;
  mimeType: string;
  contentBase64: string;
  sourcePath: string;
};

export type TutorialSnapshotDraft = {
  sourceSessionId: string;
  title: string;
  summary: string;
  category: CommunityTutorialCategory;
  bodyMarkdown: string;
  selectedArtifacts: TutorialSnapshotArtifactDraft[];
};

export type TutorialLeak = {
  rule: string;
  field: string;
};

export type TutorialLeakReport = {
  leaks?: TutorialLeak[];
  strippedRoles?: string[];
  findings?: Array<{ type?: string; code?: string; message: string }>;
  notes?: string[];
};

export type TutorialSnapshotSubmitResult = {
  tutorial: {
    id: string;
    status: "pending" | "draft";
    createdAt: string;
    kind?: TutorialKind;
    sanitizerVersion?: string;
  };
  leakReport?: TutorialLeakReport | null;
};

export type CommunityTutorialPage<T> = {
  tutorials: T[];
  nextCursor: string | null;
  /** 公开列表第一页带符合筛选的总篇数。 */
  total?: number | null;
};

/** POST /api/tutorials/images 的返回。 */
/** 对话写博客的投稿预检（POST /api/tutorials/precheck）。block = 投稿会被拒；warn = 能投但会转人工。 */
export type CommunityBlogPrecheckIssue = {
  code: string;
  level: "block" | "warn";
  field: string;
  message: string;
  where?: string;
};

export type CommunityBlogPrecheck = {
  issues: CommunityBlogPrecheckIssue[];
  quota: { pendingLeft: number; dailyLeft: number };
};

export type TutorialImageUpload = {
  sha256: string;
  mime: string;
  bytes: number;
  width: number;
  height: number;
};

export type BlogModerationDimension = "violation" | "ad" | "leak" | "low_quality";

/** 一次 AI 审核结论（PR-B）。 */
export type BlogModeration = {
  verdict: "pass" | "reject" | "uncertain" | "error";
  mode: "shadow" | "on";
  applied: boolean;
  categories: Partial<
    Record<
      BlogModerationDimension,
      { choice: string | null; confidence: number | null; yes: number | null }
    >
  >;
  images?: Array<{
    sha256: string;
    violation: string | null;
    ad: string | null;
    confidence: number | null;
  }>;
  reason: string | null;
  adminNote: string | null;
  injection?: boolean;
  createdAt: string;
};

/** 管理端「经验分享」列表行。 */
export type AdminBlogPost = CommunityTutorialPending & {
  imageCount?: number;
  bodyChars?: number;
  moderation?: BlogModeration | null;
  /** 已发布帖的修改稿（内容是修改稿的，线上仍是旧版）。 */
  editId?: string | null;
};

export type BlogModerationStats = {
  mode: "off" | "shadow" | "on";
  vision: boolean;
  today: { autoApproved: number; autoRejected: number; toHuman: number };
};

export type BlogModerationRecord = BlogModeration & {
  id: string;
  publicationId: string;
  title: string;
  authorName: string;
  postStatus: CommunityTutorialStatus;
  /** 判的是已发布帖的一份修改稿。 */
  revisionId?: string | null;
};

export type TutorialEvalSpec = {
  id: string;
  publicId?: string;
  title?: string;
  sourcePlatform: string;
  sourceUrl: string;
  collectedAt: string;
  frozenPrompt?: string;
  materials?: string;
  frozenMaterials?: unknown;
  authScope: string;
  rubricJson?: unknown;
  rubric?: unknown;
  createdAt: string;
};

export type TutorialEvalSpecDraft = {
  publicId: string;
  title: string;
  sourcePlatform: string;
  sourceUrl: string;
  collectedAt: string;
  frozenPrompt: string;
  frozenMaterials: { items: unknown[] };
  rubric: { checks: unknown[] } | unknown;
};

export type TutorialEvalJobStatus =
  | "queued"
  | "running"
  | "failed"
  | "completed"
  | "passed"
  | "compass_pending"
  | "compass_running"
  | "compass_ready";

export type TutorialEvalJob = {
  id: string;
  specId: string;
  status: TutorialEvalJobStatus;
  publicationId?: string | null;
  result?: string | null;
  error?: string | null;
  createdAt: string;
  updatedAt?: string;
  completedAt?: string | null;
  created?: boolean;
};

export type TutorialEvalCompassItem = {
  id: string;
  cluster?: string;
  clusterKey?: string;
  severity: string;
  summary: string;
  fix?: string;
  reusableFix?: string | null;
  jobId?: string | null;
  evalJobId?: string | null;
};

export type TutorialEvalRecordInput = {
  jobId: string;
  result?: "passed" | "failed";
  evidence?: unknown;
  status?: TutorialEvalJobStatus;
  cluster?: string;
  severity?: string;
  summary?: string;
  fix?: string;
  notes?: string;
};

export type UserSiteVisibility = UserSiteVisibilityContract;

export type UserSiteCustomDomainStatus = UserSiteCustomDomainStatusContract;

export type UserSiteAccessRole = UserSiteAccessRoleContract;
export type UserSiteCollaboratorRole = "editor" | "viewer";

/** Contract item + web-only optional thumbnail hints (not part of the shared wire contract yet). */
export type UserSiteItem = UserSiteItemContract & {
  hasThumbnail?: boolean;
  thumbnailUpdatedAt?: string | null;
};

export type SitesSummaryResponse = Omit<SitesSummaryResponseContract, "sites"> & {
  sites: UserSiteItem[];
};
