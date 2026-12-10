import type {
  ChatProjectContract,
  DeletedChatProjectContract,
} from '@openclaude/protocol/httpContractsTypes'

/** GET /api/chat-projects → { projects: ChatProject[] } */
export type ChatProject = ChatProjectContract;

/** GET /api/chat-projects?deleted=1 — restorable for 30 days. */
export type DeletedChatProject = DeletedChatProjectContract;

/**
 * 聊天项目资产（用户上传的参考资料 + 会话产出物）。
 * GET /api/project-assets → `{ assets: ProjectAsset[] }`；POST/PATCH 直接回 `ProjectAsset`。
 * `projectId === null` 表示未分组（侧栏虚拟 default 组）。
 */
export type ProjectAsset = {
  id: string;
  projectId: string | null;
  source: "upload" | "output";
  sessionId: string | null;
  name: string;
  url: string | null;
  containerPath: string | null;
  mime: string | null;
  sizeBytes: number | null;
  /** 内容 sha256。产出物的每个版本都带它和 url（指向那一版不可变的副本）。 */
  digest?: string | null;
  excerpt: string | null;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  /** 只在列表里、且同一源路径有多个版本时出现：列表只给最新一版，这里是版本总数。 */
  versionCount?: number;
};

/** POST /api/project-assets 请求体。`size` 对应资源字节数（响应字段是 `sizeBytes`）。 */
export type CreateProjectAssetInput = {
  projectId?: string | null;
  source: "upload" | "output";
  sessionId?: string;
  name: string;
  url?: string;
  containerPath?: string;
  mime?: string;
  size?: number;
  digest?: string;
};

/** PATCH /api/project-assets/:assetId */
export type PatchProjectAssetInput = {
  pinned?: boolean;
  name?: string;
  projectId?: string | null;
};

// ─── 容器内管理（记忆 / 定时任务 / 技能；经 commercial router 代理进用户容器） ──

export type CronRunStatus = "succeeded" | "silent" | "failed";
export type CronRunTrigger = "scheduled" | "manual";

/** 定时任务单次执行记录（GET /api/cron/:id/runs 与 POST /api/cron/:id/run）。 */
export type CronRunRecord = {
  id: string;
  jobId: string;
  trigger: CronRunTrigger;
  status: CronRunStatus;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  summary?: string | null;
  error?: string | null;
  code?: string | null;
  delivered?: boolean;
  outputFile?: string | null;
};

/** 定时任务（GET /api/cron 的 jobs 项；字段宽松，按容器 gateway 实际返回。 */
export type CronJob = {
  id: string;
  schedule?: string;
  agent?: string;
  prompt?: string;
  deliver?: string;
  enabled?: boolean;
  oneshot?: boolean;
  label?: string;
  nextRunAt?: string | number | null;
  lastRunAt?: string | number | null;
  lastRunStatus?: CronRunStatus;
  lastRunDurationMs?: number;
  lastRunSummary?: string | null;
  lastRunError?: string | null;
  lastRunTrigger?: CronRunTrigger;
  lastRunFinishedAt?: string | number | null;
  heartbeat?: boolean;
  resume?: "isolated" | "origin-session";
  projectMode?: "follow_session" | "fixed";
  boardProjectId?: string | null;
};

/** 新建定时任务入参（POST /api/cron）。 */
export type CronCreateInput = {
  schedule: string;
  prompt: string;
  deliver?: string;
  oneshot?: boolean;
  label?: string;
  agent?: string;
  projectMode?: "follow_session" | "fixed";
  boardProjectId?: string | null;
  resume?: "isolated" | "origin-session";
  originSessionKey?: string;
};

/** Webhook 触发器（GET /api/webhooks 返回项）。 */
export interface WebhookItem {
  id: string;
  label?: string;
  description?: string;
  agent: string;
  prompt: string;
  deliver?: "local" | "webchat" | "telegram";
  enabled?: boolean;
  requireSignature?: boolean;
  /** 仅在创建或重置密钥（rotateSecret）响应中一次性返回明文，列表接口不返回。 */
  secret?: string;
  /** 服务端是否已配置签名密钥。 */
  hasSecret?: boolean;
  /** 脱敏密钥前缀预览（如 whsec_a1b2••••）。 */
  secretPreview?: string;
  endpoint: string;
  ingressPath?: string;
  createdAt?: number;
  updatedAt?: number;
  lastFiredAt?: number;
  lastStatus?: "ok" | "error";
  lastError?: string;
  fireCount?: number;
}

/** 新建 Webhook 触发器入参（POST /api/webhooks）。 */
export interface WebhookCreateInput {
  id?: string;
  label?: string;
  description?: string;
  agent?: string;
  prompt: string;
  deliver?: "local" | "webchat" | "telegram";
  enabled?: boolean;
  requireSignature?: boolean;
  secret?: string;
}

/** 更新 Webhook 触发器入参（PUT /api/webhooks/:id）。 */
export interface WebhookUpdateInput {
  label?: string;
  description?: string;
  agent?: string;
  prompt?: string;
  deliver?: "local" | "webchat" | "telegram";
  enabled?: boolean;
  requireSignature?: boolean;
  rotateSecret?: boolean;
}

// ── GitHub 仓库绑定 ──────────────────────────────────────────────────
/** GitHub 账号关联状态（GET /api/me/github）。 */
export type GithubLink =
  | { linked: false }
  | { linked: true; login: string; avatar_url?: string; scopes: string };

/** 用户 GitHub 仓库（GET /api/me/github/repos）。 */
export type GithubRepo = {
  owner: { login: string };
  name: string;
  full_name: string;
  default_branch: string;
  private: boolean;
  pushed_at?: string;
};

/** 仓库分支（GET /api/me/github/repos/:owner/:repo/branches）。 */
export type GithubBranch = { name: string; commit: { sha: string } };

/** 容器克隆/绑定状态机。 */
export type RepoStatus = "pending" | "cloning" | "ready" | "failed";

/** 某会话的仓库选择（GET/PUT /api/me/sessions/:sid/github-selection）。 */
export type RepoSelection =
  | { selected: false }
  | {
      selected: true;
      owner: string;
      repo: string;
      branch: string;
      default_branch?: string;
      status: RepoStatus;
      head_sha?: string;
      error_code?: string;
      error_message?: string;
      selection_version: number;
    };
