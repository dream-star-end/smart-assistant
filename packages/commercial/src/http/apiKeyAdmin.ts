/**
 * V3 CC 外接 plan Phase 4(2026-05-18)— Management API `/api/me/api-keys`。
 *
 * 见 docs/V3_CC_EXTERNAL_ENDPOINT_PLAN_2026-05-18.md §3.3 + §7 Phase 4。
 *
 * 三个 JWT-authed endpoints,用户自管自己的 CC 外接 API key:
 *
 *   GET    /api/me/api-keys       → list 未撤销 key(无 secret / 无 keyHash)
 *   POST   /api/me/api-keys       → 创建新 key,**返完整明文一次**
 *   DELETE /api/me/api-keys/:id   → 软撤销(set revoked_at)
 *   PATCH  /api/me/api-keys/:id   → 0277 改名 / 临时禁用 / 单 key 积分上限
 *   GET    /api/me/api-keys/usage → 0277 消耗报表(窗口 + 可选钉单 key)
 *   GET    /api/me/api-keys/usage/recent → 最近明细游标分页(before / limit)
 *
 * 关键不变量(plan §4 invariant #1):**list 响应严禁含 secret / keyHash**。
 *   - repo 层用 `ApiKeySummary`(没有 keyHash 字段)从 TS 类型上锁;
 *   - HTTP 层显式 `map → key_prefix only`,与 `ApiKeyRow.keyHash` 物理隔离。
 *
 * 路由职责:本文件只暴露 handler。注册放在 router.ts 的 `/api/me/*` 块:
 *   { method: 'GET',    path: '/api/me/api-keys',           handler: handleListMyApiKeys },
 *   { method: 'POST',   path: '/api/me/api-keys',           handler: handleCreateMyApiKey },
 *   { method: 'DELETE', pathPrefix: '/api/me/api-keys/',    handler: handleRevokeMyApiKey },
 *
 * Repo 工厂在每个 handler 内即时构造(`makePgApiKeyRepo(getPool())`),与 inbox /
 * preferences 等同型 handler 风格一致 —— 避免 `CommercialHttpDeps` 越长越像
 * service locator(Codex Phase 4 plan-review NIT 采纳)。
 *
 * Phase 6 临时门控:管理面 admin-only(plan §3.4)。
 *   - boss 上线决策:首期只让 admin 体验,后续观察稳定后再开放给普通用户。
 *   - 实现:`requireAuth` 之后立刻 `requireAdmin(user)` —— 三个 handler 共用一行。
 *   - 错误码:`403 ADMIN_ONLY`(管理面 HTTP 显式 code,不存在 enumeration 风险 ——
 *     用户自己 JWT 已知道自己 role)。
 *   - 这是 Layer 1;Layer 2 在 ApiKeyIdentityStrategy.resolve 内,即使 DB 残留
 *     非 admin 的 key 也兜底拒绝。两层都被破口才能失守。
 *   - **去 gate 步骤**:见 plan §3.4 "未来去 gate" — 删 `requireAdmin` 3 处调用
 *     + 删 strategy 内的 admin 校验 + 测试改回 user role 即可。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  HttpError,
  readJsonBody,
  sendJson,
} from "./util.js";
import type { CommercialHttpDeps, RequestContext } from "./handlers.js";
import type { AuthedUser } from "./auth.js";
import { admitRequest } from "../middleware/requestAdmission.js";
import {
  makePgApiKeyRepo,
  ApiKeyRepoError,
  type ApiKeyCreateOptions,
  type ApiKeyPatch,
  type ApiKeySummary,
  type CreatedApiKey,
} from "../auth/apiKeyRepo.js";
import { isDeveloperApiPublic } from "../auth/developerApiPolicy.js";
import { apiKeyPoolConfiguredServices } from "../account-pool/apiKeyPool.js";
import { getPool } from "../db/index.js";
import {
  getApiKeyUsageReport,
  isUsageWindow,
  listApiKeyUsageRecent,
  parseApiKeyIdQuery,
  USAGE_RECENT_PAGE_DEFAULT_LIMIT,
  USAGE_RECENT_PAGE_MAX_LIMIT,
  type UsageWindow,
} from "../billing/apiKeyUsageReport.js";
import {
  AUDIT_LIST_DEFAULT_LIMIT,
  AUDIT_LIST_MAX_LIMIT,
  listApiKeyMessageAudit,
} from "../billing/apiKeyMessageAudit.js";
import type { ModelCatalogSnapshot } from "../billing/modelCatalog.js";
import {
  projectDeveloperApiModels,
  toPublicDeveloperApiModel,
} from "./proxy/externalModels.js";

const ALLOWED_AUDIT_PROTOCOLS = new Set([
  "openai_chat",
  "openai_responses",
  "anthropic",
  "gemini",
]);

/** list / create / patch 共用的对外形状(0277 + OCV5-1117; BigInt → 字符串)。 */
function apiKeyToJson(r: ApiKeySummary) {
  return {
    id: r.id.toString(),
    label: r.label,
    key_prefix: r.keyPrefix,
    created_at: r.createdAt.toISOString(),
    last_used_at: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
    disabled_at: r.disabledAt ? r.disabledAt.toISOString() : null,
    credit_limit: r.creditLimit === null ? null : r.creditLimit.toString(),
    spent_credits: r.spentCredits.toString(),
    expires_at: r.expiresAt ? r.expiresAt.toISOString() : null,
    allowed_models: r.allowedModels ?? null,
    rpm_limit: r.rpmLimit ?? null,
  };
}

/**
 * PostgreSQL `BIGINT` 上限(2^63 - 1)。
 *
 * Path regex `[1-9][0-9]{0,19}` 接受 1..20 位数字,理论最大值 99999999999999999999
 * 远超 BIGINT。若直接交给 DB 会触发 numeric range error → 500。这里在 handler
 * 边界把超界 id 显式归一到 404,既阻断错误传播,也避免暴露 "id 是 BIGINT" 的内部
 * 实现细节(Codex Phase 4 plan-review MINOR 2 采纳)。
 */
const PG_BIGINT_MAX = 9223372036854775807n;

/**
 * Developer API 管理面访问门控(OCV5-1117):
 *   - 当 `isDeveloperApiPublic` 为 true（个人版 selfhost 默认开放或显式配置
 *     `OC_DEVELOPER_API_PUBLIC=1`）时，所有已登录用户均可用；
 *   - 否则（商业版默认门控）仅 admin 可用，普通用户返 403 `ADMIN_ONLY`。
 */
function requireDeveloperApiAccess(user: AuthedUser, deps: CommercialHttpDeps): void {
  if (isDeveloperApiPublic({ isSelfhost: deps.isSelfhostV5 })) return;
  if (user.role !== "admin") {
    throw new HttpError(
      403,
      "ADMIN_ONLY",
      "Developer API is currently restricted to admin users",
    );
  }
}

function parseCreditLimitField(raw: unknown): bigint | null {
  if (raw === null) return null;
  const str =
    typeof raw === "number" && Number.isSafeInteger(raw)
      ? String(raw)
      : typeof raw === "string"
        ? raw.trim()
        : "";
  if (!/^[1-9][0-9]{0,19}$/.test(str) || BigInt(str) > PG_BIGINT_MAX) {
    throw new HttpError(400, "INVALID_LIMIT", "credit_limit must be a positive integer or null");
  }
  return BigInt(str);
}

function parseExpiresAtField(raw: unknown, opts: { requireFuture: boolean }): Date | null {
  if (raw === null) return null;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new HttpError(400, "INVALID_EXPIRES_AT", "expires_at must be an ISO datetime string or null");
  }
  const d = new Date(raw.trim());
  if (Number.isNaN(d.getTime())) {
    throw new HttpError(400, "INVALID_EXPIRES_AT", "expires_at must be a valid ISO datetime string");
  }
  if (opts.requireFuture && d.getTime() <= Date.now()) {
    throw new HttpError(400, "INVALID_EXPIRES_AT", "expires_at must be in the future");
  }
  return d;
}

function parseAllowedModelsField(raw: unknown): string[] | null {
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) {
    throw new HttpError(
      400,
      "INVALID_ALLOWED_MODELS",
      "allowed_models must be null or a non-empty array of 1..100 model IDs",
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new HttpError(400, "INVALID_ALLOWED_MODELS", "allowed_models entries must be strings");
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > 120) {
      throw new HttpError(
        400,
        "INVALID_ALLOWED_MODELS",
        "allowed_models entries must be 1..120 chars",
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function parseRpmLimitField(raw: unknown): number | null {
  if (raw === null) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 10_000) {
    throw new HttpError(400, "INVALID_RPM_LIMIT", "rpm_limit must be an integer between 1 and 10000 or null");
  }
  return raw;
}

/** ────────────────────────────────────────────────────────────────────────
 * GET /api/me/api-keys
 *
 * 返当前 JWT user 所有未撤销 key 的元信息;字段限定为 prefix/label/timestamp/策略。
 * **没有任何**与 secret 或 keyHash 相关的字段 —— invariant #1 的 HTTP 层落锁。
 * ──────────────────────────────────────────────────────────────────────── */
export async function handleListMyApiKeys(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const user = await admitRequest("signed-in", req, deps);
  requireDeveloperApiAccess(user, deps);
  const repo = makePgApiKeyRepo(getPool());
  const rows = await repo.list(BigInt(user.id));
  sendJson(res, 200, { keys: rows.map(apiKeyToJson) });
}

/** ────────────────────────────────────────────────────────────────────────
 * POST /api/me/api-keys { label, credit_limit?, expires_at?, allowed_models?, rpm_limit? }
 *
 * 创建新 key,**返完整明文 `sk-oc.<prefix>.<secret>` 一次**(后续无法再查)。
 * ──────────────────────────────────────────────────────────────────────── */
export async function handleCreateMyApiKey(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const user = await admitRequest("signed-in", req, deps);
  requireDeveloperApiAccess(user, deps);
  const body = await readJsonBody(req);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "INVALID_BODY", "body must be a JSON object");
  }
  const b = body as {
    label?: unknown;
    credit_limit?: unknown;
    expires_at?: unknown;
    allowed_models?: unknown;
    rpm_limit?: unknown;
  };
  if (typeof b.label !== "string") {
    throw new HttpError(400, "INVALID_LABEL", "label must be a string");
  }

  const opts: ApiKeyCreateOptions = {};
  if (b.credit_limit !== undefined) {
    opts.creditLimit = parseCreditLimitField(b.credit_limit);
  }
  if (b.expires_at !== undefined) {
    opts.expiresAt = parseExpiresAtField(b.expires_at, { requireFuture: true });
  }
  if (b.allowed_models !== undefined) {
    opts.allowedModels = parseAllowedModelsField(b.allowed_models);
  }
  if (b.rpm_limit !== undefined) {
    opts.rpmLimit = parseRpmLimitField(b.rpm_limit);
  }

  const repo = makePgApiKeyRepo(getPool());
  let created: CreatedApiKey;
  try {
    created = await repo.create(BigInt(user.id), b.label, opts);
  } catch (err) {
    if (err instanceof ApiKeyRepoError) {
      if (err.code === "LABEL_INVALID") {
        throw new HttpError(400, "INVALID_LABEL", err.message);
      }
      if (err.code === "LIMIT_INVALID") {
        throw new HttpError(400, "INVALID_LIMIT", err.message);
      }
      if (err.code === "EXPIRES_INVALID") {
        throw new HttpError(400, "INVALID_EXPIRES_AT", err.message);
      }
      if (err.code === "ALLOWED_MODELS_INVALID") {
        throw new HttpError(400, "INVALID_ALLOWED_MODELS", err.message);
      }
      if (err.code === "RPM_LIMIT_INVALID") {
        throw new HttpError(400, "INVALID_RPM_LIMIT", err.message);
      }
      if (err.code === "PREFIX_COLLISION_RETRIES_EXHAUSTED") {
        throw new HttpError(500, "INTERNAL", "key generation failed; please retry");
      }
    }
    throw err;
  }

  sendJson(res, 201, {
    id: created.id.toString(),
    label: created.label,
    key_prefix: created.keyPrefix,
    plaintext: created.plaintext,
    created_at: created.createdAt.toISOString(),
    last_used_at: null,
    disabled_at: null,
    credit_limit: created.creditLimit === null ? null : created.creditLimit.toString(),
    spent_credits: "0",
    expires_at: created.expiresAt ? created.expiresAt.toISOString() : null,
    allowed_models: created.allowedModels ?? null,
    rpm_limit: created.rpmLimit ?? null,
  });
}

/** `/api/me/api-keys/:id` 路径解析,PATCH / DELETE 共用;非法 → 404(不暴露存在性)。 */
function parseKeyIdPath(req: IncomingMessage): bigint {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const m = url.pathname.match(/^\/api\/me\/api-keys\/([1-9][0-9]{0,19})$/);
  if (!m) {
    throw new HttpError(404, "NOT_FOUND", "expected /api/me/api-keys/:id");
  }
  const id = BigInt(m[1]!);
  if (id > PG_BIGINT_MAX) {
    throw new HttpError(404, "NOT_FOUND", "api key not found");
  }
  return id;
}

/** ────────────────────────────────────────────────────────────────────────
 * PATCH /api/me/api-keys/:id { label?, disabled?, credit_limit?, expires_at?, allowed_models?, rpm_limit? }
 * ──────────────────────────────────────────────────────────────────────── */
export async function handleUpdateMyApiKey(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const user = await admitRequest("signed-in", req, deps);
  requireDeveloperApiAccess(user, deps);
  const id = parseKeyIdPath(req);
  const body = await readJsonBody(req);
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "INVALID_BODY", "body must be a JSON object");
  }
  const b = body as {
    label?: unknown;
    disabled?: unknown;
    credit_limit?: unknown;
    expires_at?: unknown;
    allowed_models?: unknown;
    rpm_limit?: unknown;
  };
  const patch: ApiKeyPatch = {};
  if (b.label !== undefined) {
    if (typeof b.label !== "string") {
      throw new HttpError(400, "INVALID_LABEL", "label must be a string");
    }
    patch.label = b.label;
  }
  if (b.disabled !== undefined) {
    if (typeof b.disabled !== "boolean") {
      throw new HttpError(400, "INVALID_BODY", "disabled must be a boolean");
    }
    patch.disabled = b.disabled;
  }
  if (b.credit_limit !== undefined) {
    patch.creditLimit = parseCreditLimitField(b.credit_limit);
  }
  if (b.expires_at !== undefined) {
    patch.expiresAt = parseExpiresAtField(b.expires_at, { requireFuture: false });
  }
  if (b.allowed_models !== undefined) {
    patch.allowedModels = parseAllowedModelsField(b.allowed_models);
  }
  if (b.rpm_limit !== undefined) {
    patch.rpmLimit = parseRpmLimitField(b.rpm_limit);
  }
  if (Object.keys(patch).length === 0) {
    throw new HttpError(400, "INVALID_BODY", "nothing to update");
  }

  const repo = makePgApiKeyRepo(getPool());
  let updated: ApiKeySummary | null;
  try {
    updated = await repo.update(BigInt(user.id), id, patch);
  } catch (err) {
    if (err instanceof ApiKeyRepoError) {
      if (err.code === "LABEL_INVALID") throw new HttpError(400, "INVALID_LABEL", err.message);
      if (err.code === "LIMIT_INVALID") throw new HttpError(400, "INVALID_LIMIT", err.message);
      if (err.code === "EXPIRES_INVALID") throw new HttpError(400, "INVALID_EXPIRES_AT", err.message);
      if (err.code === "ALLOWED_MODELS_INVALID") throw new HttpError(400, "INVALID_ALLOWED_MODELS", err.message);
      if (err.code === "RPM_LIMIT_INVALID") throw new HttpError(400, "INVALID_RPM_LIMIT", err.message);
    }
    throw err;
  }
  if (!updated) {
    throw new HttpError(404, "NOT_FOUND", "api key not found");
  }
  sendJson(res, 200, apiKeyToJson(updated));
}

/** ────────────────────────────────────────────────────────────────────────
 * GET /api/me/api-keys/models (OCV5-1117)
 *
 * 返回当前用户通过 Developer API 可调用的模型列表、价格、能力与 3 协议基础端点。
 * ──────────────────────────────────────────────────────────────────────── */
export async function handleListMyDeveloperApiModels(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const user = await admitRequest("signed-in", req, deps);
  requireDeveloperApiAccess(user, deps);

  let catalogSnapshot: ModelCatalogSnapshot | null = null;
  if (deps.modelCatalog) {
    try {
      catalogSnapshot = deps.modelCatalog.assertFreshCached
        ? await deps.modelCatalog.assertFreshCached(2_000)
        : await deps.modelCatalog.assertFresh();
    } catch {
      catalogSnapshot = null;
    }
  }

  const uid = BigInt(user.id);
  const authz = deps.loadUserModelAuthz
    ? await deps.loadUserModelAuthz(uid, catalogSnapshot?.securityEpoch)
    : {
        uid,
        role: user.role,
        grantedModelIds: new Set<string>(),
      };

  const models = projectDeveloperApiModels({
    pricing: deps.pricing,
    catalogSnapshot,
    authz,
    uid,
    anthropicApiKeyConfigured: apiKeyPoolConfiguredServices().has("anthropic"),
    includeCursor: Boolean(deps.externalApiKeyProxy),
  });

  sendJson(res, 200, {
    models: models.map(toPublicDeveloperApiModel),
    endpoints: {
      openai_base_url: "/api/v1",
      anthropic_base_url: "/api",
      anthropic_legacy_base_url: "/api/anthropic",
      gemini_base_url: "/api",
    },
  });
}

/** ────────────────────────────────────────────────────────────────────────
 * GET /api/me/api-keys/usage?window=24h|7d|30d&key_id=<id>(0277)
 * ──────────────────────────────────────────────────────────────────────── */
export async function handleGetMyApiKeyUsage(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const user = await admitRequest("signed-in", req, deps);
  requireDeveloperApiAccess(user, deps);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const window = parseUsageWindowQuery(url);
  const parsedKey = parseApiKeyIdQuery(url.searchParams.get("key_id"));
  if (!parsedKey.ok) {
    throw new HttpError(400, "INVALID_USAGE_QUERY", "key_id must be a positive integer");
  }
  const report = await getApiKeyUsageReport(user.id, window, parsedKey.keyId);
  sendJson(res, 200, report);
}

/** `?window=24h|7d|30d`(缺省 7d);非法 → 400 INVALID_USAGE_QUERY。usage / usage/recent 共用。 */
function parseUsageWindowQuery(url: URL): UsageWindow {
  const raw = url.searchParams.get("window");
  if (raw === null || raw === "") return "7d";
  if (!isUsageWindow(raw)) {
    throw new HttpError(400, "INVALID_USAGE_QUERY", "window must be 24h, 7d or 30d");
  }
  return raw;
}

/** ────────────────────────────────────────────────────────────────────────
 * GET /api/me/api-keys/usage/recent?window=24h|7d|30d&key_id=<id>&before=<usage_records.id>&limit=<1..200>
 * ──────────────────────────────────────────────────────────────────────── */
export async function handleListMyApiKeyUsageRecent(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const user = await admitRequest("signed-in", req, deps);
  requireDeveloperApiAccess(user, deps);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const window = parseUsageWindowQuery(url);
  const parsedKey = parseApiKeyIdQuery(url.searchParams.get("key_id"));
  if (!parsedKey.ok) {
    throw new HttpError(400, "INVALID_USAGE_QUERY", "key_id must be a positive integer");
  }
  const parsedBefore = parseApiKeyIdQuery(url.searchParams.get("before"));
  if (!parsedBefore.ok) {
    throw new HttpError(400, "INVALID_USAGE_QUERY", "before must be a positive integer");
  }
  const rawLimit = url.searchParams.get("limit");
  let limit = USAGE_RECENT_PAGE_DEFAULT_LIMIT;
  if (rawLimit !== null && rawLimit !== "") {
    if (!/^[1-9][0-9]{0,3}$/.test(rawLimit) || Number(rawLimit) > USAGE_RECENT_PAGE_MAX_LIMIT) {
      throw new HttpError(
        400,
        "INVALID_USAGE_QUERY",
        `limit must be 1..${USAGE_RECENT_PAGE_MAX_LIMIT}`,
      );
    }
    limit = Number(rawLimit);
  }
  const page = await listApiKeyUsageRecent(user.id, window, parsedKey.keyId, {
    beforeId: parsedBefore.keyId,
    limit,
  });
  sendJson(res, 200, page);
}

/** ────────────────────────────────────────────────────────────────────────
 * GET /api/me/api-keys/messages?key_id=<id>&before=<id>&limit=<n>&errors_only=1&protocol=<p>
 * ──────────────────────────────────────────────────────────────────────── */
export async function handleListMyApiKeyMessages(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const user = await admitRequest("signed-in", req, deps);
  requireDeveloperApiAccess(user, deps);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const parsedKey = parseApiKeyIdQuery(url.searchParams.get("key_id"));
  if (!parsedKey.ok) {
    throw new HttpError(400, "INVALID_AUDIT_QUERY", "key_id must be a positive integer");
  }
  const parsedBefore = parseApiKeyIdQuery(url.searchParams.get("before"));
  if (!parsedBefore.ok) {
    throw new HttpError(400, "INVALID_AUDIT_QUERY", "before must be a positive integer");
  }
  const rawLimit = url.searchParams.get("limit");
  let limit = AUDIT_LIST_DEFAULT_LIMIT;
  if (rawLimit !== null && rawLimit !== "") {
    if (!/^[1-9][0-9]{0,3}$/.test(rawLimit) || Number(rawLimit) > AUDIT_LIST_MAX_LIMIT) {
      throw new HttpError(400, "INVALID_AUDIT_QUERY", `limit must be 1..${AUDIT_LIST_MAX_LIMIT}`);
    }
    limit = Number(rawLimit);
  }
  const rawProtocol = url.searchParams.get("protocol");
  let protocol: string | null = null;
  if (rawProtocol !== null && rawProtocol.trim() !== "") {
    const p = rawProtocol.trim();
    if (!ALLOWED_AUDIT_PROTOCOLS.has(p)) {
      throw new HttpError(
        400,
        "INVALID_AUDIT_QUERY",
        "protocol must be one of openai_chat, openai_responses, anthropic, gemini",
      );
    }
    protocol = p;
  }
  const errorsOnly = url.searchParams.get("errors_only") === "1";
  const page = await listApiKeyMessageAudit(getPool(), user.id, {
    apiKeyId: parsedKey.keyId,
    beforeId: parsedBefore.keyId,
    limit,
    errorsOnly,
    protocol,
  });
  sendJson(res, 200, page);
}

/** ────────────────────────────────────────────────────────────────────────
 * DELETE /api/me/api-keys/:id
 * ──────────────────────────────────────────────────────────────────────── */
export async function handleRevokeMyApiKey(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const user = await admitRequest("signed-in", req, deps);
  requireDeveloperApiAccess(user, deps);
  const id = parseKeyIdPath(req);

  const repo = makePgApiKeyRepo(getPool());
  const ok = await repo.revoke(BigInt(user.id), id);
  if (!ok) {
    throw new HttpError(404, "NOT_FOUND", "api key not found");
  }
  sendJson(res, 200, { ok: true });
}
