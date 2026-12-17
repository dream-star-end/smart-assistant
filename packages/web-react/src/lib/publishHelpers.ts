import { ApiError, apiErrorMessage } from "./api";
import type { MarketplaceKind, MarketplaceMyPublish, MarketplaceRiskFlag } from "./types";

export type PublishStatusTone = "warning" | "success" | "danger" | "neutral" | "info";

export interface PublishStatusMeta {
  label: string;
  tone: PublishStatusTone;
  canWithdraw: boolean;
  canUnlist: boolean;
  canResubmit: boolean;
  canPublishNewVersion: boolean;
  isWithdrawn: boolean;
  isRejected: boolean;
}

export const PUBLISH_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const PUBLISH_VERSION_RE = /^\d+\.\d+\.\d+$/;

export const AGENT_TOOLSET_OPTIONS: ReadonlyArray<{
  id: "core" | "browser" | "research" | "web_context";
  label: string;
  description: string;
}> = [
  { id: "core", label: "核心工具 (core)", description: "文件读写、代码执行与基础任务编排" },
  { id: "browser", label: "浏览器 (browser)", description: "网页访问、交互操作与页面信息提取" },
  { id: "research", label: "深度研究 (research)", description: "多源信息检索与长文资料综合分析" },
  { id: "web_context", label: "网页上下文 (web_context)", description: "实时读取外部网页内容与引用" },
] as const;

export const VETTED_AGENT_TOOLSET_IDS = new Set<string>(
  AGENT_TOOLSET_OPTIONS.map((item) => item.id),
);

export const PUBLISH_KIND_META: Record<
  MarketplaceKind,
  {
    noun: string;
    modalTitle: string;
    revisionTitle: string;
    emptyText: string;
    publishActionLabel: string;
  }
> = {
  agent: {
    noun: "专家",
    modalTitle: "发布专家到社区",
    revisionTitle: "修改并发布专家新版本",
    emptyText: "还没有提交过社区专家",
    publishActionLabel: "发布专家",
  },
  skill: {
    noun: "技能",
    modalTitle: "发布技能到社区",
    revisionTitle: "修改并发布技能新版本",
    emptyText: "还没有提交过社区技能",
    publishActionLabel: "发布技能",
  },
  connector: {
    noun: "插件",
    modalTitle: "发布插件到社区",
    revisionTitle: "修改并发布插件新版本",
    emptyText: "还没有提交过社区插件",
    publishActionLabel: "发布插件",
  },
};

/**
 * 声明式连接器标准模板（static-token + identity probe + SecurityDecision）。
 * 可直接作为自定义连接器发布起点，通过服务端 compileSpec 与安全基线校验。
 */
export const CONNECTOR_SPEC_TEMPLATE: {
  spec: Record<string, unknown>;
  securityDecision: Record<string, unknown>;
} = {
  spec: {
    id: "my-api-connector",
    label: "示例 API 插件",
    description: "通过静态 API 令牌连接外部 REST 服务，提供账号身份验证与资源查询能力。",
    authMode: "static-token",
    auth: {
      apiCredentialPlacements: [{ source: "access_token", placement: "authorization-bearer" }],
    },
    originMode: "fixed-reviewed",
    credentialPipeline: {
      nodes: [{ id: "api-token", authMode: "static-token", subject: "user", audience: "api" }],
    },
    actions: [
      {
        id: "whoami",
        description: "验证当前绑定的 API 账号身份",
        request: { method: "GET", pathTemplate: "/v1/me" },
        params: { type: "object", additionalProperties: false },
        result: {
          type: "object",
          additionalProperties: false,
          properties: {
            id: { type: "string" },
            name: { type: "string" },
          },
        },
        usesSlot: "api-token",
      },
      {
        id: "list_items",
        description: "查询当前账号下的资源列表",
        request: { method: "GET", pathTemplate: "/v1/items" },
        params: { type: "object", additionalProperties: false },
        result: { type: "object", additionalProperties: false },
        usesSlot: "api-token",
      },
    ],
    identity: {
      probeActionId: "whoami",
      accountKeyPointer: "/id",
      accountHintPointer: "/name",
    },
  },
  securityDecision: {
    audience: {
      authorizationOrigins: [],
      tokenOrigins: [],
      apiOrigins: ["https://api.example.com:443"],
      unauthenticatedUploadOrigins: [],
    },
    actions: {},
  },
};

const WITHDRAWN_NOTE = "作者撤销发布";

/**
 * 将 `MarketplaceMyPublish` 行解析为统一的中文状态徽章与可执行动作集合。
 * 覆盖六种展示态：审核中 / 已上架 / 已驳回 / 已下架 / 已撤销 / 历史版本。
 */
export function resolvePublishStatusMeta(
  row: Pick<MarketplaceMyPublish, "status" | "isCurrent" | "listingState" | "reviewNote">,
): PublishStatusMeta {
  const status = (row.status || "").trim().toLowerCase();
  const listingState = (row.listingState || "").trim().toLowerCase();
  const note = (row.reviewNote ?? "").trim();

  if (status === "pending") {
    return {
      label: "审核中",
      tone: "warning",
      canWithdraw: true,
      canUnlist: false,
      canResubmit: false,
      canPublishNewVersion: false,
      isWithdrawn: false,
      isRejected: false,
    };
  }

  if (status === "withdrawn" || (status === "rejected" && note === WITHDRAWN_NOTE)) {
    return {
      label: "已撤销",
      tone: "neutral",
      canWithdraw: false,
      canUnlist: false,
      canResubmit: true,
      canPublishNewVersion: false,
      isWithdrawn: true,
      isRejected: false,
    };
  }

  if (status === "rejected") {
    return {
      label: "已驳回",
      tone: "danger",
      canWithdraw: false,
      canUnlist: false,
      canResubmit: true,
      canPublishNewVersion: false,
      isWithdrawn: false,
      isRejected: true,
    };
  }

  if (status === "approved") {
    if (listingState === "revoked") {
      return {
        label: "已撤销",
        tone: "danger",
        canWithdraw: false,
        canUnlist: false,
        canResubmit: false,
        canPublishNewVersion: false,
        isWithdrawn: true,
        isRejected: false,
      };
    }

    if (listingState === "unlisted") {
      return {
        label: "已下架",
        tone: "neutral",
        canWithdraw: false,
        canUnlist: false,
        canResubmit: true,
        canPublishNewVersion: false,
        isWithdrawn: false,
        isRejected: false,
      };
    }

    if (row.isCurrent && listingState === "active") {
      return {
        label: "已上架",
        tone: "success",
        canWithdraw: false,
        canUnlist: true,
        canResubmit: false,
        canPublishNewVersion: true,
        isWithdrawn: false,
        isRejected: false,
      };
    }

    return {
      label: "历史版本",
      tone: "neutral",
      canWithdraw: false,
      canUnlist: false,
      canResubmit: false,
      canPublishNewVersion: false,
      isWithdrawn: false,
      isRejected: false,
    };
  }

  return {
    label: status || "未知状态",
    tone: "neutral",
    canWithdraw: false,
    canUnlist: false,
    canResubmit: false,
    canPublishNewVersion: false,
    isWithdrawn: false,
    isRejected: false,
  };
}

export interface PublishSlugGroup {
  slug: string;
  /** 主展示版本：优先当前上架版本，否则取最新提交。 */
  primary: MarketplaceMyPublish;
  /** 同作品下除主版本外仍在处理中的提交（如新待审/新驳回版本），保持首屏可见可操作。 */
  inFlight: MarketplaceMyPublish[];
  /** 同作品的历史版本（默认折叠在「历史版本」中，按需展开查看）。 */
  history: MarketplaceMyPublish[];
  /** 该作品全部发布记录数。 */
  totalVersions: number;
}

export function comparePublishCreatedAtDesc(
  a: Pick<MarketplaceMyPublish, "createdAt">,
  b: Pick<MarketplaceMyPublish, "createdAt">,
): number {
  const ta = Date.parse(a.createdAt);
  const tb = Date.parse(b.createdAt);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return tb - ta;
  }
  return b.createdAt.localeCompare(a.createdAt);
}

/**
 * 按作品 `slug` 聚合发布记录：
 * - 每个作品保留 1 条主展示版本（优先当前已上架版本，否则最新提交）；
 * - 若同作品同时存在进行中的待审版本或晚于当前上架版本的驳回记录，保留在 `inFlight` 直观提示；
 * - 其余旧版本归入 `history` 折叠展示，避免历史版本流水账刷屏。
 */
export function groupPublishesBySlug(
  items: readonly MarketplaceMyPublish[],
): PublishSlugGroup[] {
  const buckets = new Map<string, MarketplaceMyPublish[]>();
  const slugOrder: string[] = [];

  for (const row of items) {
    const key = row.slug || row.versionId;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
      slugOrder.push(key);
    }
    list.push(row);
  }

  return slugOrder.map((slug) => {
    const rows = [...(buckets.get(slug) ?? [])].sort(comparePublishCreatedAtDesc);
    const activeRow =
      rows.find((r) => r.status === "approved" && r.isCurrent && r.listingState === "active") ??
      null;

    if (activeRow) {
      const inFlight: MarketplaceMyPublish[] = [];
      const history: MarketplaceMyPublish[] = [];
      const activeTs = Date.parse(activeRow.createdAt);

      for (const r of rows) {
        if (r.versionId === activeRow.versionId) continue;
        const meta = resolvePublishStatusMeta(r);
        const rowTs = Date.parse(r.createdAt);
        const isNewerOrEqual =
          !Number.isNaN(rowTs) && !Number.isNaN(activeTs)
            ? rowTs >= activeTs
            : r.createdAt >= activeRow.createdAt;
        if (r.status === "pending" || (meta.isRejected && isNewerOrEqual)) {
          inFlight.push(r);
        } else {
          history.push(r);
        }
      }

      return {
        slug,
        primary: activeRow,
        inFlight,
        history,
        totalVersions: rows.length,
      };
    }

    const [primary, ...rest] = rows;
    const inFlight: MarketplaceMyPublish[] = [];
    const history: MarketplaceMyPublish[] = [];
    for (const r of rest) {
      if (r.status === "pending") {
        inFlight.push(r);
      } else {
        history.push(r);
      }
    }

    return {
      slug,
      primary,
      inFlight,
      history,
      totalVersions: rows.length,
    };
  });
}

/** 递增 semver patch 位：`1.0.0` → `1.0.1`；非合法版本号兜底为 `1.0.0`。 */
export function bumpPatchVersion(version: string | null | undefined): string {
  const trimmed = (version ?? "").trim();
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(trimmed);
  if (!match) return "1.0.0";
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return `${major}.${minor}.${patch + 1}`;
}

function compareSemver(a: string, b: string): number {
  const pa = /^(\d+)\.(\d+)\.(\d+)$/.exec(a.trim());
  const pb = /^(\d+)\.(\d+)\.(\d+)$/.exec(b.trim());
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(pa[i]) - Number(pb[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 根据同 slug 的既有发布记录与可选基准版本号，推算下一个不冲突的 patch 版本号。 */
export function suggestNextVersionForSlug(
  slug: string,
  existingPublishes?: readonly MarketplaceMyPublish[],
  baseVersion?: string | null,
): string {
  const normalized = normalizePublishSlug(slug);
  const candidates: string[] = [];
  if (baseVersion && PUBLISH_VERSION_RE.test(baseVersion.trim())) {
    candidates.push(baseVersion.trim());
  }
  if (normalized && existingPublishes?.length) {
    for (const row of existingPublishes) {
      if (row.slug === normalized && PUBLISH_VERSION_RE.test(row.version.trim())) {
        candidates.push(row.version.trim());
      }
    }
  }
  if (candidates.length === 0) return "1.0.0";
  candidates.sort(compareSemver);
  return bumpPatchVersion(candidates[candidates.length - 1]);
}

/** 规范化发布 slug：小写字母数字与连字符，首尾不含 `-`，上限 64 字符。 */
export function normalizePublishSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

/** 解析逗号/分号分隔的标签串：去空、去重并保序。 */
export function parseCommaTags(input: string, max = 20): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of input.split(/[,，;；]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}

/** 解析按行分隔的列表文本：逐行 trim，剔除空行。 */
export function parseLineList(input: string, max?: number): string[] {
  const lines = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return typeof max === "number" ? lines.slice(0, max) : lines;
}

/** 剥离 SKILL.md 顶部的 YAML frontmatter，恢复纯正文用于编辑重发。 */
export function stripSkillFrontmatter(raw: string): string {
  const trimmed = raw.replace(/^\uFEFF/, "");
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(trimmed);
  if (!match) return trimmed;
  return trimmed.slice(match[0].length).replace(/^\r?\n/, "");
}

export interface PublishErrorDetail {
  message: string;
  riskFlags: MarketplaceRiskFlag[];
  fieldErrors: string[];
  code?: string;
  status?: number;
}

function isRiskFlag(value: unknown): value is MarketplaceRiskFlag {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.category === "string" && typeof v.message === "string";
}

/**
 * 从发布接口抛出的异常（含 422 SCAN_BLOCKED / INVALID_MANIFEST）中提取统一结构化错误详情。
 */
export function extractPublishErrorDetail(
  err: unknown,
  fallback = "发布失败，请检查填写内容后重试",
): PublishErrorDetail {
  const message = apiErrorMessage(err, fallback);
  const riskFlags: MarketplaceRiskFlag[] = [];
  const fieldErrors: string[] = [];
  let code: string | undefined;
  let status: number | undefined;

  const sources: unknown[] = [];
  if (err instanceof ApiError) {
    code = err.code;
    status = err.status;
    if (err.body && typeof err.body === "object") sources.push(err.body);
    if (err.issues?.length) {
      for (const issue of err.issues) {
        if (issue.message) {
          fieldErrors.push(issue.path ? `${issue.path}: ${issue.message}` : issue.message);
        }
      }
    }
  } else if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (typeof obj.code === "string") code = obj.code;
    if (typeof obj.status === "number") status = obj.status;
    if (obj.body && typeof obj.body === "object") sources.push(obj.body);
    sources.push(obj);
  }

  for (const src of sources) {
    if (!src || typeof src !== "object") continue;
    const record = src as Record<string, unknown>;
    if (Array.isArray(record.riskFlags)) {
      for (const flag of record.riskFlags) {
        if (isRiskFlag(flag)) riskFlags.push(flag);
      }
    }
    if (Array.isArray(record.errors)) {
      for (const item of record.errors) {
        if (typeof item === "string" && item.trim() && !fieldErrors.includes(item.trim())) {
          fieldErrors.push(item.trim());
        }
      }
    }
  }

  return {
    message,
    riskFlags,
    fieldErrors,
    ...(code ? { code } : {}),
    ...(status != null ? { status } : {}),
  };
}

/** 按作品 slug 建立发布分组索引，供「我的技能 / 我的专家 / 我的插件」卡片展示轻量社区发布状态徽章。 */
export function buildPublishGroupMap(
  items: readonly MarketplaceMyPublish[],
): Map<string, PublishSlugGroup> {
  const map = new Map<string, PublishSlugGroup>();
  for (const group of groupPublishesBySlug(items)) {
    map.set(group.slug, group);
  }
  return map;
}

