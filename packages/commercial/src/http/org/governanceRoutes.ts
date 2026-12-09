/**
 * OCV5-1176: `/api/org/settings`、批量邀请、可分享邀请链接、邀请预览与组织操作审计日志路由。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, sendJson, readJsonBody } from "../util.js";
import { query } from "../../db/queries.js";
import type { CommercialHttpDeps, RequestContext } from "../handlers.js";
import { OrgError, isOrgAvatarColor, parseSafePgBigint, type OrgRole } from "../../org/types.js";
import {
  getOrgById,
  updateOrgSettings,
  type OrgSettingsPatchInput,
  type OrgSummary,
} from "../../org/orgs.js";
import {
  createBatchInvitations,
  type CreateBatchInvitationsResult,
} from "../../org/invitations.js";
import {
  createOrgInviteLink,
  listOrgInviteLinks,
  revokeOrgInviteLink,
  previewOrgInvitation,
} from "../../org/orgInviteLinks.js";
import {
  isOrgAuditCategory,
  listOrgAuditEvents,
  type OrgAuditCategory,
} from "../../org/orgAudit.js";
import { createInboxMessage } from "../../inbox/inbox.js";
import type { OrgRoute, OrgRouteAuth } from "./routeTypes.js";

function gated(auth: OrgRouteAuth): {
  userId: string;
  orgId: string;
  orgRole: OrgRole;
  billingEnabled: boolean;
  billingDelegate: boolean;
} {
  if (
    auth.orgId === undefined ||
    auth.orgRole === undefined ||
    auth.billingEnabled === undefined
  ) {
    throw new HttpError(500, "INTERNAL", "missing org auth context");
  }
  return {
    userId: auth.userId,
    orgId: auth.orgId,
    orgRole: auth.orgRole,
    billingEnabled: auth.billingEnabled,
    billingDelegate: auth.billingDelegate ?? auth.orgRole === "owner",
  };
}

function requireBigintId(raw: string | undefined, field: string): string {
  if (!raw || !/^[1-9][0-9]{0,19}$/.test(raw)) {
    throw new HttpError(400, "VALIDATION", `invalid ${field}`, {
      issues: [{ path: field, message: raw ?? "" }],
    });
  }
  return raw;
}

function asObject(body: unknown): Record<string, unknown> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "VALIDATION", "request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

function throwOrg(err: unknown): never {
  if (err instanceof OrgError) throw new HttpError(err.status, err.code, err.message);
  throw err;
}

/** 统一序列化 OrgSummary(GET /api/org 与 PATCH /api/org/settings 共享)。 */
export function serializeOrgSummaryResponse(
  summary: OrgSummary,
  caller: { orgRole: OrgRole; billingEnabled: boolean; billingDelegate: boolean },
): Record<string, unknown> {
  return {
    id: summary.id,
    name: summary.name,
    status: summary.status,
    role: caller.orgRole,
    billing_enabled: caller.billingEnabled,
    billing_delegate: caller.billingDelegate,
    member_count: summary.member_count,
    max_members: summary.max_members,
    credits: summary.credits,
    slug: summary.slug,
    description: summary.description,
    avatar_color: summary.avatar_color,
    team_count: summary.team_count,
    default_member_monthly_budget: summary.default_member_monthly_budget,
    default_billing_enabled: summary.default_billing_enabled,
    allowed_email_domains: summary.allowed_email_domains,
    allow_member_directory: summary.allow_member_directory,
    low_balance_threshold: summary.low_balance_threshold,
    settings_version: Number(summary.settings_version ?? "1"),
    created_at:
      summary.created_at instanceof Date
        ? summary.created_at.toISOString()
        : String(summary.created_at),
    updated_at:
      summary.updated_at instanceof Date
        ? summary.updated_at.toISOString()
        : String(summary.updated_at),
    ...(summary.my_membership ? { my_membership: summary.my_membership } : {}),
  };
}

function parsePositiveOrNullBigint(raw: unknown, field: string): bigint | null {
  if (raw === null) return null;
  try {
    return parseSafePgBigint(raw, field, { allowZero: false });
  } catch (err) {
    throwOrg(err);
  }
}

function parseNonNegativeBigint(raw: unknown, field: string): bigint {
  try {
    return parseSafePgBigint(raw, field, { allowZero: true });
  } catch (err) {
    throwOrg(err);
  }
}

function parseOrgSettingsBody(b: Record<string, unknown>): OrgSettingsPatchInput {
  const patch: OrgSettingsPatchInput = {};
  if (b.name !== undefined) {
    if (typeof b.name !== "string") throw new HttpError(400, "VALIDATION", "name must be string");
    patch.name = b.name;
  }
  if (b.slug !== undefined) {
    if (b.slug !== null && typeof b.slug !== "string") {
      throw new HttpError(400, "VALIDATION", "slug must be string or null");
    }
    patch.slug = b.slug;
  }
  if (b.description !== undefined) {
    if (typeof b.description !== "string") {
      throw new HttpError(400, "VALIDATION", "description must be string");
    }
    patch.description = b.description;
  }
  if (b.avatar_color !== undefined) {
    if (!isOrgAvatarColor(b.avatar_color)) {
      throw new HttpError(400, "VALIDATION", "invalid avatar_color");
    }
    patch.avatar_color = b.avatar_color;
  }
  if (b.default_member_monthly_budget !== undefined) {
    patch.default_member_monthly_budget = parsePositiveOrNullBigint(
      b.default_member_monthly_budget,
      "default_member_monthly_budget",
    );
  }
  if (b.default_billing_enabled !== undefined) {
    if (typeof b.default_billing_enabled !== "boolean") {
      throw new HttpError(400, "VALIDATION", "default_billing_enabled must be boolean");
    }
    patch.default_billing_enabled = b.default_billing_enabled;
  }
  if (b.allowed_email_domains !== undefined) {
    if (
      !Array.isArray(b.allowed_email_domains) ||
      !b.allowed_email_domains.every((d) => typeof d === "string")
    ) {
      throw new HttpError(400, "VALIDATION", "allowed_email_domains must be an array of strings");
    }
    patch.allowed_email_domains = b.allowed_email_domains as string[];
  }
  if (b.allow_member_directory !== undefined) {
    if (typeof b.allow_member_directory !== "boolean") {
      throw new HttpError(400, "VALIDATION", "allow_member_directory must be boolean");
    }
    patch.allow_member_directory = b.allow_member_directory;
  }
  if (b.low_balance_threshold !== undefined) {
    patch.low_balance_threshold = parseNonNegativeBigint(
      b.low_balance_threshold,
      "low_balance_threshold",
    );
  }
  if (b.expected_settings_version !== undefined) {
    try {
      patch.expected_settings_version = parseSafePgBigint(
        b.expected_settings_version,
        "expected_settings_version",
        { allowZero: false },
      );
    } catch (err) {
      throwOrg(err);
    }
  }
  if (b.if_unmodified_since !== undefined) {
    if (typeof b.if_unmodified_since !== "string" || b.if_unmodified_since.trim().length === 0) {
      throw new HttpError(400, "VALIDATION", "if_unmodified_since must be a non-empty ISO timestamp");
    }
    patch.if_unmodified_since = b.if_unmodified_since.trim();
  }
  return patch;
}

async function handlePatchSettings(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const caller = gated(auth);
  const b = asObject(await readJsonBody(req));
  const patch = parseOrgSettingsBody(b);
  const updatableKeys = Object.keys(patch).filter(
    (k) => k !== "if_unmodified_since" && k !== "expected_settings_version",
  );
  if (updatableKeys.length === 0) {
    throw new HttpError(400, "VALIDATION", "no updatable settings provided");
  }
  try {
    const summary = await updateOrgSettings(caller.orgId, patch, {
      userId: caller.userId,
      role: caller.orgRole,
    });
    sendJson(res, 200, { org: serializeOrgSummaryResponse(summary, caller) });
  } catch (err) {
    throwOrg(err);
  }
}

function parseOptionalTeamId(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const s = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
  return requireBigintId(s, "team_id");
}

async function notifyBatchInviteesBestEffort(
  deps: CommercialHttpDeps,
  orgId: string,
  inviterUserId: string,
  invited: ReadonlyArray<{ email: string; org_role: OrgRole; rawToken: string }>,
): Promise<void> {
  if (invited.length === 0) return;
  const baseUrl = (deps.verifyEmailUrlBase ?? "").replace(/\/$/, "");
  const org = await getOrgById(orgId);
  const orgName = org?.name ?? "组织";

  for (const item of invited) {
    const link = `${baseUrl}/org?orgInvite=${encodeURIComponent(item.rawToken)}`;
    const roleLabel = item.org_role === "admin" ? "管理员" : "成员";
    try {
      await deps.mailer.send({
        to: item.email,
        subject: `[从简] 邀请你加入组织「${orgName}」`,
        text: `你好,\n\n${orgName} 邀请你加入其从简组织(角色:${roleLabel})。\n\n请点击以下链接接受邀请(需用被邀请的邮箱 ${item.email} 登录):\n\n    ${link}\n\n邀请 7 天内有效。`,
      });
    } catch {
      /* best-effort */
    }
    try {
      const u = await query<{ id: string; status: string }>(
        "SELECT id::text AS id, status FROM users WHERE lower(email) = lower($1) LIMIT 1",
        [item.email],
      );
      if (u.rows[0]?.status === "active") {
        await createInboxMessage(inviterUserId, {
          audience: "user",
          user_id: u.rows[0].id,
          title: `邀请加入组织「${orgName}」`,
          body_md: `${orgName} 邀请你加入其组织(角色:${roleLabel})。请打开组织与团队页面接受邀请。`,
          level: "notice",
        });
      }
    } catch {
      /* best-effort */
    }
  }
}

async function handleBatchInvitations(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId, userId, orgRole: callerRole } = gated(auth);
  const b = asObject(await readJsonBody(req));
  if (!Array.isArray(b.emails)) {
    throw new HttpError(400, "VALIDATION", "emails must be an array");
  }
  const orgRole = b.org_role === undefined ? "member" : b.org_role;
  if (orgRole !== "admin" && orgRole !== "member") {
    throw new HttpError(400, "VALIDATION", "org_role must be admin or member");
  }
  const teamId = parseOptionalTeamId(b.team_id);

  let result: CreateBatchInvitationsResult;
  try {
    result = await createBatchInvitations({
      orgId,
      emails: b.emails as string[],
      orgRole,
      teamId,
      invitedBy: userId,
      callerRole,
    });
  } catch (err) {
    throwOrg(err);
  }

  await notifyBatchInviteesBestEffort(deps, orgId, userId, result.invited);

  sendJson(res, 200, {
    invited: result.invited.map(({ id, email, org_role, expires_at }) => ({
      id,
      email,
      org_role,
      expires_at,
    })),
    skipped: result.skipped,
  });
}

async function handleListInviteLinks(
  _req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId } = gated(auth);
  const links = await listOrgInviteLinks(orgId);
  sendJson(res, 200, { links });
}

async function handleCreateInviteLink(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId, userId, orgRole: callerRole } = gated(auth);
  const b = asObject(await readJsonBody(req));
  if (b.label !== undefined && typeof b.label !== "string") {
    throw new HttpError(400, "VALIDATION", "label must be a string");
  }
  const orgRole = b.org_role === undefined ? "member" : b.org_role;
  if (orgRole !== "admin" && orgRole !== "member") {
    throw new HttpError(400, "VALIDATION", "org_role must be admin or member");
  }
  const teamId = parseOptionalTeamId(b.team_id);

  let maxUses: number | null | undefined;
  if (b.max_uses !== undefined) {
    if (b.max_uses === null) {
      maxUses = null;
    } else if (typeof b.max_uses === "number" && Number.isInteger(b.max_uses) && b.max_uses > 0) {
      maxUses = b.max_uses;
    } else {
      throw new HttpError(400, "VALIDATION", "max_uses must be a positive integer or null");
    }
  }

  let expiresInDays: number | undefined;
  if (b.expires_in_days !== undefined) {
    if (
      typeof b.expires_in_days !== "number" ||
      !Number.isInteger(b.expires_in_days) ||
      b.expires_in_days < 1 ||
      b.expires_in_days > 30
    ) {
      throw new HttpError(400, "VALIDATION", "expires_in_days must be an integer between 1 and 30");
    }
    expiresInDays = b.expires_in_days;
  }

  try {
    const link = await createOrgInviteLink({
      orgId,
      createdBy: userId,
      callerRole,
      label: b.label as string | undefined,
      orgRole,
      teamId,
      maxUses,
      expiresInDays,
      baseUrl: deps.verifyEmailUrlBase,
    });
    sendJson(res, 201, { link });
  } catch (err) {
    throwOrg(err);
  }
}

async function handleRevokeInviteLink(
  _req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
  params: Record<string, string>,
): Promise<void> {
  const { orgId, userId } = gated(auth);
  const id = requireBigintId(params.id, "id");
  try {
    await revokeOrgInviteLink(orgId, id, userId);
    sendJson(res, 200, { revoked: true, id });
  } catch (err) {
    throwOrg(err);
  }
}

async function handlePreviewInvitation(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const token = url.searchParams.get("token") ?? "";
  if (token.trim().length === 0) {
    throw new HttpError(400, "VALIDATION", "token query parameter is required");
  }
  try {
    const preview = await previewOrgInvitation(token);
    sendJson(res, 200, preview);
  } catch (err) {
    throwOrg(err);
  }
}

async function handleListAuditEvents(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId } = gated(auth);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const sp = url.searchParams;

  let limit: number | undefined;
  const limitRaw = sp.get("limit");
  if (limitRaw !== null && limitRaw !== "") {
    if (!/^[1-9][0-9]{0,2}$/.test(limitRaw)) {
      throw new HttpError(400, "VALIDATION", "invalid limit");
    }
    limit = Number(limitRaw);
  }

  let category: OrgAuditCategory | undefined;
  const catRaw = sp.get("category");
  if (catRaw !== null && catRaw !== "") {
    if (!isOrgAuditCategory(catRaw)) {
      throw new HttpError(400, "VALIDATION", "invalid audit category");
    }
    category = catRaw;
  }

  const q = sp.get("q") ?? undefined;

  try {
    const events = await listOrgAuditEvents(orgId, { limit, category, q });
    sendJson(res, 200, { events });
  } catch (err) {
    throwOrg(err);
  }
}

export const governanceRoutes: OrgRoute[] = [
  { method: "PATCH", pattern: "/api/org/settings", minRole: "admin", handler: handlePatchSettings },
  {
    method: "POST",
    pattern: "/api/org/invitations/batch",
    minRole: "admin",
    handler: handleBatchInvitations,
  },
  {
    method: "GET",
    pattern: "/api/org/invite-links",
    minRole: "admin",
    handler: handleListInviteLinks,
  },
  {
    method: "POST",
    pattern: "/api/org/invite-links",
    minRole: "admin",
    handler: handleCreateInviteLink,
  },
  {
    method: "DELETE",
    pattern: "/api/org/invite-links/:id",
    minRole: "admin",
    handler: handleRevokeInviteLink,
  },
  {
    method: "GET",
    pattern: "/api/org/invitations/preview",
    minRole: null,
    handler: handlePreviewInvitation,
  },
  {
    method: "GET",
    pattern: "/api/org/audit",
    minRole: "admin",
    handler: handleListAuditEvents,
  },
];
