// ─── 媒体签名（commercial REST） ─────────────────────────────────────────────

/**
 * POST /api/media-sign → 容器内路径 → opaque 签名 URL 映射。
 * `urls` 仅含通过 ACL（isContainerPathAllowed）的路径，被拒路径会被 **静默跳过**
 * （key 缺失即未签发，调用方需自行判断缺漏）。expMs = 绝对过期时间戳（ms）。
 */
export type MediaSignResult = {
  urls: Record<string, string>;
  expMs: number;
};

// ─── 用户文献库(research_documents,master 直存)。管理中心「文献」分区已下线(OCV5-360),
//     类型与 api.listResearchLibrary 等方法保留以便回滚恢复,后端路由与数据未动。 ──

/** 文献库单篇(GET /api/me/research/library 的 documents 项)。 */
export type ResearchLibraryDoc = {
  docId: string;
  title: string | null;
  lang: string;
  spanCount: number;
  createdAt: string;
};

/** 上传入库结果(POST /api/me/research/library):成功回 outline,扫描件回 needsOcr。 */
export type ResearchLibraryUploadResult = {
  docId?: string;
  title?: string | null;
  lang?: string;
  spanCount?: number;
  needsOcr?: boolean;
  reason?: string;
};

// ── 用户画像文档（GET/PUT /api/agents/:id/memory/user） ─────────────────────
//
// 用户画像 = 共享的 `~/.openclaude/user.md`(所有智能体通用),去 § 化后是单文档纯
// markdown,单文本编辑 + 乐观锁 409。核心记忆已改为 memdir 文件列表(见下方 Memory* 类型)。

/** 用户画像读取响应（version 为乐观锁令牌，PUT 回传以检测并发写）。 */
export type MemoryDocResponse = {
  target: string;
  text: string;
  /** 乐观锁版本；后端权威。缺省（旧后端）时前端按空串处理，不参与冲突检测。 */
  version?: string;
  charCount?: number;
  limit?: number;
};

/** 用户画像写入冲突（后端 409：智能体在用户编辑期间改动了画像）。 */
export type MemoryConflict = { text: string; version: string; charCount: number; limit: number };

/**
 * PUT 用户画像结果：成功带新 version（更新基线），或 409 冲突数据（刷新基线后以用户版本为准）。
 * 用判别式 `ok` 分流，让上层无需 catch 也能区分「写成功」与「版本冲突」。
 */
export type PutMemoryResult =
  | { ok: true; version: string; charCount?: number; limit?: number }
  | { ok: false; conflict: MemoryConflict };

// ── 核心记忆 memdir（GET/PUT/DELETE /api/agents/:id/memory/{memory,files/:file}） ──
//
// 核心记忆改为「每条一个 frontmatter 文件 + MEMORY.md 纯索引」(memdir 范式)。
//  - GET .../memory/memory → 索引文本 + 文件元数据列表(kind='index')；
//  - GET/PUT/DELETE .../memory/files/:file → 逐文件正文读写删,PUT 带乐观锁 version。

/** memdir 单个记忆文件的元数据（来自后端逐文件解析 frontmatter；version 由 GET file 单取）。 */
export type MemoryFileMeta = {
  /** 磁盘文件名（如 `user-preferences.md`），路由 :file 段。 */
  file: string;
  /** frontmatter `name`（缺省回落文件名）。 */
  name: string;
  /** frontmatter `description`（一句话摘要，决定未来会话是否召回）。 */
  description: string;
  /** frontmatter `type`：user | feedback | project | reference。 */
  type: string;
  /** 最近修改时间（epoch ms），前端做相对时间展示。 */
  mtimeMs: number;
  /** 文件字节大小。 */
  size: number;
  /** OCV5-840: 兼容后端可选扩展字节数/过期/30天命中元数据。 */
  bytes?: number;
  expiresAt?: string | null;
  expired?: boolean;
  hitCount30d?: number;
};

/** GET .../memory/memory 响应：只读索引文本 + 文件列表（core 记忆改列表后不再是可编辑 blob）。 */
export type MemoryIndexResponse = {
  kind: "index";
  /** MEMORY.md 索引正文（首行 marker + 每条一行钩子），只读折叠预览。 */
  text: string;
  files: MemoryFileMeta[];
  /** 索引乐观锁版本（当前 UI 不写索引，保留兼容）。 */
  version?: string;
};

export type MemoryUsageDashboard = {
  window: { days: number; from: string; to: string };
  totals: {
    events: number;
    sessions: number;
    hits: number;
    noMatch: number;
    errors: number;
    denied: number;
    freshnessGaps: number;
  };
  byOperation: Array<{
    operation: string;
    memoryType: string;
    events: number;
    sessions: number;
    hits: number;
    noMatch: number;
    p50Ms: number;
    p95Ms: number;
  }>;
  recentSessions: Array<{
    sessionKey: string;
    title: string;
    lastAt: number;
    events: number;
    searches: number;
    writes: number;
    freshnessGaps: number;
  }>;
};

/** 上下文读取结果（GET .../memory/context）：只有来源元信息，不含正文。 */
export type MemoryContextRead =
  | {
      status: "ready";
      sources: Array<{
        kind: "core-index" | "project-memory";
        locator: string;
        bytes: number;
        sourceVersion: string;
        expires: string[];
      }>;
    }
  | { status: "unavailable"; reason: string };

/** OpenViking B1 网关门面视图：面板与进行中的对话各自能读到哪些记忆来源。 */
export type MemoryContextView = {
  facade: "enabled" | "disabled";
  cli: "cli_lease_blocked";
  mode: "legacy" | "formal";
  panel: MemoryContextRead;
  turns: Array<{
    startedAt: number;
    projectBound: boolean;
    memoryPolicy: { allowed: boolean; reason: string };
    context: MemoryContextRead;
  }>;
};

/** GET .../memory/files/:file 响应：正文 + 乐观锁 version（sha256 前 16 位）。 */
export type MemoryFileContent = { content: string; version: string };

/** PUT 记忆文件 409 冲突：文件已被别处修改，携最新正文与 version 供刷新基线。 */
export type MemoryFileConflict = { content: string; version: string };

/** PUT 记忆文件结果：成功带新 version，或 409 冲突（刷新基线后重存）。 */
export type PutMemoryFileResult =
  | { ok: true; version: string }
  | { ok: false; conflict: MemoryFileConflict };

/** GET .../auto-dream-report：不含整理模型、prompt、原始会话/记忆正文或内部错误。 */
export type AutoDreamMemoryChange = {
  file: string;
  action: "created" | "updated" | "deleted";
  type?: "user" | "feedback" | "project" | "reference";
};

export type AutoDreamLastReport = {
  status: "success" | "failed";
  finishedAt: string;
  sessionsReviewed: number;
  summary: string;
  created: AutoDreamMemoryChange[];
  updated: AutoDreamMemoryChange[];
  deleted: AutoDreamMemoryChange[];
};

export type AutoDreamReportResponse = {
  status: "idle" | "running" | "success" | "failed";
  mode?: "legacy_memory_v1" | "optimizer_v2";
  startedAt?: string;
  pendingSessions: number;
  /** A bounded preview; never promise how many conversations the next run will use. */
  pendingVerification?: boolean;
  excludedSources?: number;
  unpairedSources?: number;
  sourceBreakdown?: {
    unknownOwnerOrDeleted: number;
    unsupported: number;
    scopeMismatch: number;
    legacyWithoutSource: number;
  };
  lastReport?: AutoDreamLastReport;
};

export type AutoDreamOptimizerProposal = {
  id: string;
  fingerprint: string;
  category: string;
  action: string;
  title: string;
  reason: string;
  targetId: string;
  before: string;
  after: string;
  beforeFingerprint: string;
  state: "pending" | "applied" | "dismissed" | "conflict";
  createdAt: string;
  appliedAt?: string;
  error?: string;
};

export type AutoDreamOptimizerState = {
  schemaVersion: 2;
  status: "idle" | "running" | "success" | "failed" | "cancelled";
  runId?: string;
  startedAt?: string;
  finishedAt?: string;
  lastSuccessAt?: string;
  sessionsProcessedThroughSeq?: number;
  sessionsReviewed: number;
  pagesReviewed: number;
  summary?: string;
  error?: string;
  cancelRequestedAt?: string;
  proposals: AutoDreamOptimizerProposal[];
};

/** 技能列表项（GET /api/skills 的 skills 项）。 */
export type SkillSummary = {
  name: string;
  description?: string;
  version?: string;
  tags?: string[];
  source?: string;
  /** 精确来源层（shared/legacy/hub…）；用于区分自建与市场安装。平台层后端已剔除。 */
  layer?: string;
  writable?: boolean;
  agentIds?: string[];
  /** OCV5-840: 技能体量与冷热使用元数据（均可选，旧容器 fail-open）。 */
  bytes?: number;
  useCount30d?: number;
  lastUsedAt?: number | null;
  tier?: "hot" | "warm" | "cold";
};

// ── OCV5-840 上下文健康体检、确定性清理与可逆归档箱 ──────────────────────────

export type ArchivedMemoryEntry = {
  id: string;
  batchId: string;
  slug: string;
  file: string;
  originalRelPath: string;
  archivedRelPath: string;
  archivedAt: string;
  reason: string;
  actor: string;
  bytes: number;
  title?: string;
  type?: string;
};

export type ArchivedSkillEntry = {
  id: string;
  batchId: string;
  name: string;
  archivedRelPath: string;
  archivedAt: string;
  reason: string;
  actor: string;
  bytes: number;
  description?: string;
};

export type ContextHealthSlot = {
  id: "claude_md" | "user_md" | "core_memory" | "skills" | "archival";
  label: string;
  bytes: number;
  softLimitBytes: number;
  hardLimitBytes: number;
  itemCount: number;
  status: "healthy" | "warning" | "critical";
  detail?: string;
};

export type ContextSlimCandidateKind =
  | "expired_memory"
  | "oversized_memory"
  | "cold_skill"
  | "oversized_skill"
  | "skill_history"
  | "stale_archival";

export type ContextSlimCandidate = {
  id: string;
  kind: ContextSlimCandidateKind;
  target: string;
  label: string;
  bytes: number;
  reason: string;
  safeAutoArchive: boolean;
  actionable: boolean;
  /** false 表示永久裁剪（不可撤销，不进入归档箱）；缺省按 kind 兜底。 */
  reversible?: boolean;
  meta?: Record<string, unknown>;
};

export type ContextHygieneRunRecord = {
  runId: string;
  batchId: string | null;
  agentId: string;
  mode: "manual" | "auto";
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  expiredMemoriesArchived: number;
  coldSkillsArchived: number;
  skillHistoriesPruned: number;
  archivalDecayed: number;
  archivalCleaned: number;
  bytesFreed: number;
  archivedMemoryFiles: string[];
  archivedSkillNames: string[];
  /** OCV5-841: L2 语义级自动合并统计与人话摘要（可选）。 */
  mergedMemoryGroups?: number;
  mergedMemorySources?: number;
  semanticSummary?: string;
  errors: string[];
};

export type ContextHealthReport = {
  agentId: string;
  generatedAt: string;
  status: "healthy" | "warning" | "critical";
  totalBytes: number;
  reclaimableBytes: number;
  slots: ContextHealthSlot[];
  summary: {
    coreMemoryCount: number;
    coreMemoryBytes: number;
    coreMemoryIndexBytes: number;
    expiredMemoryCount: number;
    oversizedMemoryCount: number;
    activeSkillCount: number;
    activeSkillBytes: number;
    coldSkillCount: number;
    oversizedSkillCount: number;
    skillHistoryCount: number;
    skillHistoryBytes: number;
    claudeMdBytes: number;
    userMdBytes: number;
    archivalCount: number;
    archivalBytes: number;
    staleArchivalCount: number;
    archivedMemoryCount: number;
    archivedSkillCount: number;
  };
  slimCandidates: ContextSlimCandidate[];
  recentRuns: ContextHygieneRunRecord[];
};

export type ContextHygieneRunOptions = {
  dryRun?: boolean;
  archiveExpiredMemories?: boolean;
  archiveColdSkills?: boolean;
  coldSkillDays?: number;
  pruneSkillHistory?: boolean;
  /** 仅裁剪指定技能的历史快照，严禁波及未勾选技能。 */
  pruneSkillHistoryNames?: string[];
  maxSkillHistoryVersions?: number;
  decayArchival?: boolean;
  /** 仅清理指定 ID 的过期归档检索条目。 */
  pruneArchivalIds?: string[];
};

/** 评测用例(skill 目录 evals/evals.json)。 */
export type SkillEvalCase = {
  id: string;
  prompt: string;
  assertions: string[];
  expectedOutput?: string;
};

export type SkillEvalsFile = {
  version: 1;
  cases: SkillEvalCase[];
  /** P3 每日自动回归 opt-in(消耗积分,默认关;UI 开启时须确认成本)。 */
  autoRegression?: boolean;
};

export type SkillRunUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  turns: number;
};

/** 评测 run(GET /api/skill-eval/:runId 的 run)。 */
export type SkillEvalRun = {
  runId: string;
  skillName: string;
  mode: "baseline" | "draft";
  trainRunId?: string | null;
  model: string;
  status: "queued" | "running" | "grading" | "done" | "failed";
  progress: { done: number; total: number };
  cases: SkillEvalCase[];
  results: Array<{
    caseId: string;
    arm: "with" | "without" | "draft";
    output: string;
    usage: SkillRunUsage;
    assertions: Array<{ text: string; passed: boolean; evidence: string }>;
    error?: string;
  }>;
  benchmark: {
    passRate: Partial<Record<"with" | "without" | "draft", number>>;
    counts: Partial<Record<"with" | "without" | "draft", { passed: number; total: number }>>;
    avgOutputTokens: Partial<Record<"with" | "without" | "draft", number>>;
    preference?: { draft: number; current: number; tie: number };
    verdict: string;
  } | null;
  usage: SkillRunUsage;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
};

/**
 * AI 生成评测用例 job(GET /api/skill-eval-gen/:runId)。
 * 生成绝不落库 —— done 时只回草稿 cases,前端灌进编辑器变 dirty 态,保存仍走
 * PUT /api/skills/:name/evals(唯一写路径)。异步轻量 job,同技能不并发。
 */
export type SkillEvalGenJob = {
  status: "running" | "done" | "failed";
  /** 仅 done:草稿用例(id 已由服务端归一化为 gen-1..n,避免与现有用例冲突)。 */
  cases?: SkillEvalCase[];
  /** 失败原因,或"无真实使用记录,按声明场景推导"之类提示。 */
  note?: string;
  usage?: SkillRunUsage;
};

/** 训练 run(GET /api/skill-training/:runId 的 run)。 */
export type SkillTrainRun = {
  runId: string;
  skillName: string | null;
  status: "queued" | "running" | "diff_ready" | "merged" | "discarded" | "failed";
  phase: string;
  proposalCount: number;
  toolCalls: number;
  usage?: SkillRunUsage;
  autoEval?: boolean;
  evalRunId?: string | null;
  error: string | null;
  summary: string | null;
  startedAt: number;
  finishedAt: number | null;
};

/**
 * 启动训练 run 响应(POST /api/skills/:name/train)。
 * P3:`feedbackRefs` = 本次训练命中的「用户差评过的真实使用记录」引用条数,前端据此
 * 提示「优先分析这些失败案例」。**旧后端不返回该字段 → undefined,前端不渲染提示**(容错)。
 */
export type SkillTrainStartResult = {
  ok: boolean;
  runId: string;
  /** 命中的差评真实使用记录条数(>0 时前端提示;缺省=旧后端,不提示)。 */
  feedbackRefs?: number;
};

/** 训练草稿摘要/详情。 */
export type SkillDraftSummary = {
  name: string;
  op: "create" | "update" | "delete";
  baseVersion: string | null;
  rationale: string;
  authoredBy: "ai" | "user";
  updatedAt: string;
};

export type SkillDraftDetail = {
  draft: {
    meta: { name: string; description: string; tags?: string[] };
    body: string;
    rawContent: string;
    evalsJson?: string;
    record: SkillDraftSummary & { runId: string; createdAt: string };
  };
  current: { body: string; description: string; version?: string } | null;
};

/** 技能详情（GET /api/skills/:name 的 skill）。 */
export type SkillDetail = SkillSummary & {
  body?: string;
  /** skill 目录下的文件相对路径（一套技能是一个目录，含 SKILL.md + 可能的附属文件）。 */
  files?: string[];
};

/** 技能目录单文件读取响应（GET /api/skills/:name?file=<rel>）。 */
export type SkillFileResponse = {
  path: string;
  content: string;
  /** 二进制文件保护：检测到二进制扩展名或前 8KB 含 NUL 字节时为 true，content 为空串。 */
  isBinary?: boolean;
  /** 超大文本文件保护：超过读取上限（默认 512KB）安全截断时为 true。 */
  truncated?: boolean;
  /** 磁盘文件真实字节数。 */
  size?: number;
};

// ── 站内信（inbox） ──────────────────────────────────────────────────
export type InboxLevel = "info" | "notice" | "promo" | "warning";

export type InboxCategory = "user" | "automation" | "billing" | "operations" | "marketing";
export type InboxCategoryFilter = "all" | InboxCategory;
export type InboxUnreadByCategory = Partial<Record<InboxCategory, number>>;
export type InboxUnreadSnapshot = {
  unreadCount: number;
  unreadByCategory?: InboxUnreadByCategory;
};

/** 站内信一条消息（GET /api/me/messages，后端 InboxMessageView 原样 wire）。 */
export type InboxMessage = {
  id: string;
  audience: "all" | "user";
  user_id: string | null;
  title: string;
  /** markdown 正文（前端经 <Markdown> 渲染）。 */
  body_md: string;
  level: InboxLevel;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  read: boolean;
  category?: InboxCategory | string;
  thread_key?: string | null;
  thread_count?: number;
  source_type?: string | null;
  source_id?: string | null;
  source_phase?: string | null;
};
