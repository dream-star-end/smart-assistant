/**
 * /api/admin/settings — system_settings(超管运行时开关)。
 *
 * 设置写入、回滚与预览均须重新验证管理员，再解析 URL 与请求体。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConfigRollbackMode } from "@openclaude/protocol";
import { HttpError, sendJson, readJsonBody } from "../util.js";
import { admitRequest } from "../../middleware/requestAdmission.js";
import {
  listSystemSettings,
  getSystemSetting,
  setSystemSetting,
  rollbackSystemSetting,
  previewSystemSetting,
  isAllowedSettingKey,
  getSettingMeta,
  SystemSettingEpochConflictError,
  SystemSettingNotFoundError,
  SystemSettingValidationError,
  SystemSettingWriteGuardError,
  SystemSettingRollbackNotFoundError,
  type SystemSettingRow,
} from "../../admin/systemSettings.js";
import { invalidateRuntimeFlagsCache } from "../../admin/runtimeFlags.js";
import { applyLogLevelSetting, type LogLevelSetting } from "../../logging/logLevelSync.js";
import type { CommercialHttpDeps, RequestContext } from "../handlers.js";
import { installAutoDreamSelection, listAutoDreamModelOptions } from "../../billing/autoDreamModels.js";

installAutoDreamSelection();

function serializeSetting(
  row: SystemSettingRow<string>,
  autoDreamOptions: Awaited<ReturnType<typeof listAutoDreamModelOptions>> = [],
  auditAction: "system_settings.set" | "system_settings.rollback" = "system_settings.set",
): Record<string, unknown> {
  const baseMeta = getSettingMeta(row.key);
  const meta =
    row.key === "auto_dream_model" && baseMeta
      ? { ...baseMeta, options: autoDreamOptions }
      : baseMeta;
  return {
    key: row.key,
    value: row.value,
    description: row.description,
    updated_at: row.updated_at,
    updated_by: row.updated_by,
    is_default: row.is_default,
    meta,
    audit: {
      action: auditAction,
      target: `setting:${row.key}`,
    },
  };
}

async function safeAutoDreamOptions(): Promise<Awaited<ReturnType<typeof listAutoDreamModelOptions>>> {
  try {
    return await listAutoDreamModelOptions();
  } catch {
    return [];
  }
}

function decodeAndValidateKey(rawKey: string): string {
  let key: string;
  try {
    key = decodeURIComponent(rawKey);
  } catch {
    throw new HttpError(400, "VALIDATION", `malformed setting key: ${rawKey || "<empty>"}`, {
      issues: [{ path: "key", message: "malformed_uri_component" }],
    });
  }
  if (!isAllowedSettingKey(key)) {
    throw new HttpError(400, "VALIDATION", `unknown setting key: ${key || "<empty>"}`, {
      issues: [{ path: "key", message: "not_in_allowlist" }],
    });
  }
  return key;
}

function extractTailKey(url: URL, prefix: string): string {
  const rawTail = url.pathname.slice(prefix.length);
  return decodeAndValidateKey(rawTail);
}

function readChangeTicketHeader(req: IncomingMessage): string | null {
  const raw = req.headers["x-admin-change-ticket"];
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  return null;
}

function translateSettingError(err: unknown): never {
  if (err instanceof SystemSettingEpochConflictError) {
    throw new HttpError(409, "CONFIG_EPOCH_CONFLICT", err.message);
  }
  if (err instanceof SystemSettingNotFoundError) {
    throw new HttpError(400, "VALIDATION", err.message, {
      issues: [{ path: "key", message: "not_in_allowlist" }],
    });
  }
  if (err instanceof SystemSettingValidationError) {
    throw new HttpError(400, "VALIDATION", err.message, {
      issues: err.issues.map((m) => ({ path: "value", message: m })),
    });
  }
  if (err instanceof SystemSettingWriteGuardError) {
    throw new HttpError(403, err.code, err.message);
  }
  if (err instanceof SystemSettingRollbackNotFoundError) {
    throw new HttpError(404, "ROLLBACK_TARGET_NOT_FOUND", err.message);
  }
  throw err;
}

// ─── GET /api/admin/settings ──────────────────────────────────────
//
// 列全部 allowlist key 的当前值(行不存在 → DEFAULTS,is_default=true)。
export async function handleAdminListSettings(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const rows = await listSystemSettings();
  const options = await safeAutoDreamOptions();
  sendJson(res, 200, { rows: rows.map((row) => serializeSetting(row, options)) });
}

// ─── GET /api/admin/settings/:key ─────────────────────────────────

export async function handleAdminGetSetting(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const key = extractTailKey(url, "/api/admin/settings/");
  try {
    const row = await getSystemSetting(key);
    sendJson(res, 200, { setting: serializeSetting(row, await safeAutoDreamOptions()) });
  } catch (err) {
    if (err instanceof SystemSettingNotFoundError) {
      // 理论上 extractTailKey 已挡住未知 key,这里兜底:与 allowlist 失败一致 400。
      throw new HttpError(400, "VALIDATION", err.message, {
        issues: [{ path: "key", message: "not_in_allowlist" }],
      });
    }
    throw err;
  }
}

// The dispatcher can supply an encoded key. Direct handler calls instead parse the original path.
async function readSettingCommand(
  req: IncomingMessage,
  deps: CommercialHttpDeps,
  action: "put" | "rollback" | "preview",
  explicitKey?: string,
) {
  const admin = await admitRequest("admin-live", req, deps);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const prefix = "/api/admin/settings/";
  let key: string;
  if (action === "put") {
    key = extractTailKey(url, prefix);
  } else if (explicitKey !== undefined) {
    key = decodeAndValidateKey(explicitKey);
  } else {
    const suffix = "/" + action;
    if (!url.pathname.startsWith(prefix) || !url.pathname.endsWith(suffix)) {
      throw new HttpError(404, "NOT_FOUND", "unknown settings " + action + " path");
    }
    key = decodeAndValidateKey(
      url.pathname.slice(prefix.length, url.pathname.length - suffix.length),
    );
  }
  const body = (await readJsonBody(req)) ?? {};
  if (typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "VALIDATION", "request body must be JSON object");
  }
  const command = body as Record<string, unknown>;
  const expectedEpoch = command.expectedEpoch;
  if (expectedEpoch !== undefined && (
    typeof expectedEpoch !== "string" ||
    !/^(?:0|[1-9][0-9]{0,18})$/.test(expectedEpoch) ||
    BigInt(expectedEpoch) > 9223372036854775807n
  )) {
    throw new HttpError(400, "VALIDATION", "expectedEpoch must be a non-negative bigint string", {
      issues: [{ path: "expectedEpoch", message: "invalid_epoch" }],
    });
  }
  return { admin, key, body: command, expectedEpoch };
}

// ─── PUT /api/admin/settings/:key ─────────────────────────────────
//
// body: { value: <type-by-key>, description?: string | null }
export async function handleAdminPutSetting(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const { admin, key, body: b, expectedEpoch } = await readSettingCommand(req, deps, "put");
  if (!("value" in b)) {
    throw new HttpError(400, "VALIDATION", "value is required", {
      issues: [{ path: "value", message: "missing" }],
    });
  }
  let description: string | null | undefined;
  if (b.description !== undefined) {
    if (b.description !== null && typeof b.description !== "string") {
      throw new HttpError(400, "VALIDATION", "description must be string or null", {
        issues: [{ path: "description", message: String(b.description) }],
      });
    }
    description = b.description;
  }

  try {
    const row = await setSystemSetting(key, b.value, {
      adminId: admin.id,
      expectedEpoch,
      ip: ctx.clientIp,
      userAgent: ctx.userAgent,
      description,
      changeTicket: readChangeTicketHeader(req),
    });
    invalidateRuntimeFlagsCache();
    if (key === "log_level") applyLogLevelSetting(row.value as LogLevelSetting);
    sendJson(res, 200, { setting: serializeSetting(row, await safeAutoDreamOptions()) });
  } catch (err) {
    translateSettingError(err);
  }
}

// ─── POST /api/admin/settings/:key/rollback ───────────────────────
//
// body: { mode: "previous" | "default", targetVersion?: number, reason?: string }
export async function handleAdminRollbackSetting(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
  explicitKey?: string,
): Promise<void> {
  const { admin, key, body: b, expectedEpoch } = await readSettingCommand(req, deps, "rollback", explicitKey);
  const mode = b.mode;
  if (mode !== "previous" && mode !== "default") {
    throw new HttpError(400, "VALIDATION", "mode must be 'previous' or 'default'", {
      issues: [{ path: "mode", message: "invalid_mode" }],
    });
  }
  let targetVersion: number | undefined;
  if (b.targetVersion !== undefined) {
    if (typeof b.targetVersion !== "number" || !Number.isSafeInteger(b.targetVersion) || b.targetVersion < 0) {
      throw new HttpError(400, "VALIDATION", "targetVersion must be a non-negative integer", {
        issues: [{ path: "targetVersion", message: "invalid_target_version" }],
      });
    }
    targetVersion = b.targetVersion;
  }
  let reason: string | undefined;
  if (b.reason !== undefined) {
    if (typeof b.reason !== "string") {
      throw new HttpError(400, "VALIDATION", "reason must be string", {
        issues: [{ path: "reason", message: "invalid_reason" }],
      });
    }
    reason = b.reason;
  }

  try {
    const row = await rollbackSystemSetting(
      null,
      key,
      { mode: mode as ConfigRollbackMode, targetVersion, reason },
      {
        adminId: admin.id,
        expectedEpoch,
        ip: ctx.clientIp,
        userAgent: ctx.userAgent,
        changeTicket: readChangeTicketHeader(req),
      },
    );
    invalidateRuntimeFlagsCache();
    if (key === "log_level") applyLogLevelSetting(row.value as LogLevelSetting);
    sendJson(res, 200, {
      setting: serializeSetting(row, await safeAutoDreamOptions(), "system_settings.rollback"),
    });
  } catch (err) {
    translateSettingError(err);
  }
}

// ─── POST /api/admin/settings/:key/preview ────────────────────────
//
// body: { value: <type-by-key> } — pure validation & diff preview, zero DB writes.
export async function handleAdminPreviewSetting(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  explicitKey?: string,
): Promise<void> {
  const { key, body: b, expectedEpoch } = await readSettingCommand(req, deps, "preview", explicitKey);
  if (!("value" in b)) {
    throw new HttpError(400, "VALIDATION", "value is required", {
      issues: [{ path: "value", message: "missing" }],
    });
  }

  try {
    const preview = await previewSystemSetting(null, key, b.value, expectedEpoch);
    sendJson(res, 200, { preview });
  } catch (err) {
    translateSettingError(err);
  }
}

/**
 * Dispatcher for `POST /api/admin/settings/:key/(rollback|preview)` sub-actions.
 */
export async function handleAdminPostSettingAction(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const prefix = "/api/admin/settings/";
  const rest = url.pathname.slice(prefix.length);
  if (rest.endsWith("/rollback") && rest.length > "/rollback".length) {
    const rawKey = rest.slice(0, -"/rollback".length);
    if (!rawKey.includes("/")) {
      await handleAdminRollbackSetting(req, res, ctx, deps, rawKey);
      return;
    }
  }
  if (rest.endsWith("/preview") && rest.length > "/preview".length) {
    const rawKey = rest.slice(0, -"/preview".length);
    if (!rawKey.includes("/")) {
      await handleAdminPreviewSetting(req, res, ctx, deps, rawKey);
      return;
    }
  }
  throw new HttpError(404, "NOT_FOUND", `unknown settings action: ${url.pathname}`);
}
