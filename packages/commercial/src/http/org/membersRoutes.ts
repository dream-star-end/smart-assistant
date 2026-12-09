/**
 * `/api/org/*` 成员管理路由(批次 A + OCV5-1176 治理与审计增强)。
 *
 * 所有 gated 路由的鉴权由 routes.ts 分发器统一先跑 requireOrgRole(minRole),
 * 本文件 handler 只拿 OrgRouteAuth(userId/orgId/orgRole/billingEnabled)做业务。
 * org 由 auth.orgId 推导,handler **不接受**客户端传 org_id(防 IDOR)。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, sendJson, readJsonBody } from "../util.js";
import { query, tx } from "../../db/queries.js";
import type { CommercialHttpDeps, RequestContext } from "../handlers.js";
import { OrgError, parseSafePgBigint, type OrgRole } from "../../org/types.js";
import { getOrgById, getOrgSummary } from "../../org/orgs.js";
import {
  listMembers,
  updateMember,
  removeMember,
  transferOwner,
  type MemberView,
} from "../../org/memberships.js";
import {
  createInvitation,
  acceptInvitation,
  revokeInvitation,
  listInvitations,
  type InvitationView,
} from "../../org/invitations.js";
import { recordOrgAuditEvent } from "../../org/orgAudit.js";
import { createInboxMessage } from "../../inbox/inbox.js";
import { serializeOrgSummaryResponse } from "./governanceRoutes.js";
import type { OrgRoute, OrgRouteAuth } from "./routeTypes.js";

// ─── 小工具 ────────────────────────────────────────────────────────

function gated(auth: OrgRouteAuth): {
  userId: string;
  orgId: string;
  orgRole: OrgRole;
  billingEnabled: boolean;
  billingDelegate: boolean;
} {
  if (auth.orgId === undefined || auth.orgRole === undefined || auth.billingEnabled === undefined) {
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

function parseMonthlyBudget(raw: unknown): bigint | null {
  if (raw === null) return null;
  try {
    return parseSafePgBigint(raw, "monthly_org_budget", { allowZero: false });
  } catch (err) {
    throwOrg(err);
  }
}

function throwOrg(err: unknown): never {
  if (err instanceof OrgError) throw new HttpError(err.status, err.code, err.message);
  throw err;
}

function serializeMember(m: MemberView): Record<string, unknown> {
  return {
    user_id: m.user_id,
    email: m.email,
    display_name: m.display_name,
    org_role: m.org_role,
    status: m.status,
    billing_enabled: m.billing_enabled,
    billing_delegate: m.billing_delegate,
    monthly_org_budget: m.monthly_org_budget === null ? null : m.monthly_org_budget.toString(),
    month_org_spent: m.month_org_spent.toString(),
    user_status: m.user_status,
    invited_by: m.invited_by,
    joined_at: m.joined_at instanceof Date ? m.joined_at.toISOString() : m.joined_at,
    teams: m.teams ?? [],
  };
}

function serializeInvitation(i: InvitationView): Record<string, unknown> {
  return {
    id: i.id,
    email: i.email,
    org_role: i.org_role,
    team_id: i.team_id ?? null,
    team_name: i.team_name ?? null,
    status: i.status,
    invited_by: i.invited_by,
    expires_at: i.expires_at instanceof Date ? i.expires_at.toISOString() : i.expires_at,
    accepted_at: i.accepted_at ? new Date(i.accepted_at).toISOString() : null,
    revoked_at: i.revoked_at ? new Date(i.revoked_at).toISOString() : null,
    created_at: i.created_at instanceof Date ? i.created_at.toISOString() : i.created_at,
  };
}

// ─── GET /api/org(member)—— 组织概要 ───────────────────────────────

async function handleOrgSummary(
  _req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const caller = gated(auth);
  const summary = await getOrgSummary(caller.orgId, caller.userId);
  if (!summary) throw new HttpError(404, "NOT_FOUND", "org not found");
  sendJson(res, 200, {
    org: serializeOrgSummaryResponse(summary, caller),
  });
}

// ─── GET /api/org/members(admin)────────────────────────────────────

async function handleListMembers(
  _req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId } = gated(auth);
  const members = await listMembers(orgId);
  sendJson(res, 200, { members: members.map(serializeMember) });
}

// ─── PATCH /api/org/members/:uid(admin)─────────────────────────────

function parseMemberPatchBody(b: Record<string, unknown>) {
  const patch: {
    orgRole?: OrgRole;
    billingEnabled?: boolean;
    status?: "active" | "suspended";
    billingDelegate?: boolean;
    monthlyOrgBudget?: bigint | null;
  } = {};
  if (b.org_role !== undefined) {
    if (b.org_role !== "admin" && b.org_role !== "member") {
      throw new HttpError(400, "VALIDATION", "org_role must be admin or member");
    }
    patch.orgRole = b.org_role;
  }
  if (b.billing_enabled !== undefined) {
    if (typeof b.billing_enabled !== "boolean") {
      throw new HttpError(400, "VALIDATION", "billing_enabled must be boolean");
    }
    patch.billingEnabled = b.billing_enabled;
  }
  if (b.billing_delegate !== undefined) {
    if (typeof b.billing_delegate !== "boolean") {
      throw new HttpError(400, "VALIDATION", "billing_delegate must be boolean");
    }
    patch.billingDelegate = b.billing_delegate;
  }
  if (b.monthly_org_budget !== undefined) {
    patch.monthlyOrgBudget = parseMonthlyBudget(b.monthly_org_budget);
  }
  if (b.status !== undefined) {
    if (b.status !== "active" && b.status !== "suspended") {
      throw new HttpError(400, "VALIDATION", "status must be active or suspended");
    }
    patch.status = b.status;
  }
  if (
    patch.orgRole === undefined &&
    patch.billingEnabled === undefined &&
    patch.status === undefined &&
    patch.billingDelegate === undefined &&
    patch.monthlyOrgBudget === undefined
  ) {
    throw new HttpError(400, "VALIDATION", "no updatable fields provided");
  }
  return patch;
}

async function handlePatchMember(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
  params: Record<string, string>,
): Promise<void> {
  const { orgId, orgRole, userId } = gated(auth);
  const uid = requireBigintId(params.uid, "uid");
  const b = asObject(await readJsonBody(req));
  const patch = parseMemberPatchBody(b);

  try {
    const updated = await tx(async (client) => {
      const m = await updateMember(orgId, uid, patch, client, { role: orgRole, userId });
      await recordOrgAuditEvent(
        {
          orgId,
          actorUserId: userId,
          action: "member.updated",
          targetType: "member",
          targetId: uid,
          summary: `更新成员 #${uid} 权限或配额设置`,
          metadata: {
            org_role: m.org_role,
            status: m.status,
            billing_enabled: m.billing_enabled,
            billing_delegate: m.billing_delegate,
            monthly_org_budget:
              m.monthly_org_budget === null ? null : m.monthly_org_budget.toString(),
          },
        },
        client,
      );
      return m;
    });
    sendJson(res, 200, {
      member: {
        user_id: updated.user_id,
        org_role: updated.org_role,
        status: updated.status,
        billing_enabled: updated.billing_enabled,
        billing_delegate: updated.billing_delegate,
        monthly_org_budget:
          updated.monthly_org_budget === null ? null : updated.monthly_org_budget.toString(),
      },
    });
  } catch (err) {
    throwOrg(err);
  }
}

// ─── DELETE /api/org/members/:uid(admin)────────────────────────────

async function handleRemoveMember(
  _req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
  params: Record<string, string>,
): Promise<void> {
  const { orgId, orgRole, userId } = gated(auth);
  const uid = requireBigintId(params.uid, "uid");
  try {
    await tx(async (client) => {
      const removed = await removeMember(orgId, uid, client, { role: orgRole, userId });
      await recordOrgAuditEvent(
        {
          orgId,
          actorUserId: userId,
          action: "member.removed",
          targetType: "member",
          targetId: uid,
          summary: `移除组织成员 #${uid}`,
          metadata: { removed_role: removed.org_role },
        },
        client,
      );
    });
    sendJson(res, 200, { removed: true, user_id: uid });
  } catch (err) {
    throwOrg(err);
  }
}

// ─── POST /api/org/leave(member)────────────────────────────────────

async function handleLeave(
  _req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId, orgRole, userId } = gated(auth);
  if (orgRole === "owner") {
    throw new HttpError(403, "OWNER_MUST_TRANSFER", "owner must transfer ownership before leaving");
  }
  try {
    await tx(async (client) => {
      await removeMember(orgId, userId, client, { role: orgRole, userId });
      await recordOrgAuditEvent(
        {
          orgId,
          actorUserId: userId,
          action: "member.left",
          targetType: "member",
          targetId: userId,
          summary: `成员 #${userId} 自主退出组织`,
          metadata: { previous_role: orgRole },
        },
        client,
      );
    });
    sendJson(res, 200, { left: true });
  } catch (err) {
    throwOrg(err);
  }
}

// ─── POST /api/org/transfer-owner(owner)────────────────────────────

async function handleTransferOwner(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId, userId } = gated(auth);
  const b = asObject(await readJsonBody(req));
  const newOwnerId = requireBigintId(
    typeof b.user_id === "string" ? b.user_id : String(b.user_id ?? ""),
    "user_id",
  );
  try {
    await transferOwner(orgId, userId, newOwnerId);
    sendJson(res, 200, { transferred: true, new_owner: newOwnerId });
  } catch (err) {
    throwOrg(err);
  }
}

// ─── POST /api/org/invitations(admin)───────────────────────────────

function parseCreateInvitationInput(
  b: Record<string, unknown>,
  callerRole: OrgRole,
): { email: string; orgRole: "admin" | "member"; teamId: string | null } {
  if (typeof b.email !== "string" || b.email.trim().length === 0) {
    throw new HttpError(400, "VALIDATION", "email is required");
  }
  const orgRole = b.org_role === undefined ? "member" : b.org_role;
  if (orgRole !== "admin" && orgRole !== "member") {
    throw new HttpError(400, "VALIDATION", "org_role must be admin or member");
  }
  if (orgRole === "admin" && callerRole !== "owner") {
    throw new HttpError(403, "FORBIDDEN", "only the owner can invite admins");
  }
  const teamId =
    b.team_id === undefined || b.team_id === null || b.team_id === ""
      ? null
      : requireBigintId(
          typeof b.team_id === "string" ? b.team_id.trim() : String(b.team_id),
          "team_id",
        );
  return { email: b.email, orgRole, teamId };
}

async function notifySingleInviteeBestEffort(
  deps: CommercialHttpDeps,
  orgId: string,
  inviterUserId: string,
  email: string,
  orgRole: "admin" | "member",
  rawToken: string,
): Promise<void> {
  const baseUrl = (deps.verifyEmailUrlBase ?? "").replace(/\/$/, "");
  const link = `${baseUrl}/?orgInvite=${encodeURIComponent(rawToken)}`;
  const org = await getOrgById(orgId);
  const orgName = org?.name ?? "组织";
  const roleLabel = orgRole === "admin" ? "管理员" : "成员";

  try {
    await deps.mailer.send({
      to: email,
      subject: `[从简] 邀请你加入组织「${orgName}」`,
      text:
        `你好,\n\n` +
        `${orgName} 邀请你加入其从简组织(角色:${roleLabel})。\n\n` +
        `请点击以下链接接受邀请(需用被邀请的邮箱 ${email} 登录):\n\n` +
        `    ${link}\n\n` +
        `邀请 7 天内有效。若这不是你预期的邀请,忽略此邮件即可。`,
    });
  } catch {
    /* best-effort */
  }

  try {
    const u = await query<{ id: string; status: string }>(
      `SELECT id::text AS id, status FROM users WHERE lower(email) = lower($1) LIMIT 1`,
      [email],
    );
    const row = u.rows[0];
    if (row && row.status === "active") {
      await createInboxMessage(inviterUserId, {
        audience: "user",
        user_id: row.id,
        title: `邀请加入组织「${orgName}」`,
        body_md: `${orgName} 邀请你加入其组织(角色:${roleLabel})。请在设置中打开组织邀请以接受。`,
        level: "notice",
      });
    }
  } catch {
    /* best-effort */
  }
}

async function handleCreateInvitation(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId, userId, orgRole: callerRole } = gated(auth);
  const b = asObject(await readJsonBody(req));
  const { email, orgRole, teamId } = parseCreateInvitationInput(b, callerRole);

  let result;
  try {
    result = await createInvitation({ orgId, email, orgRole, invitedBy: userId, teamId });
  } catch (err) {
    throwOrg(err);
  }

  await notifySingleInviteeBestEffort(
    deps,
    orgId,
    userId,
    result.email,
    orgRole,
    result.rawToken,
  );

  sendJson(res, 201, {
    invitation: {
      id: result.id,
      email: result.email,
      org_role: result.orgRole,
      team_id: result.teamId,
      team_name: result.teamName,
      expires_at: result.expiresAt.toISOString(),
    },
  });
}

// ─── GET /api/org/invitations(admin)────────────────────────────────

async function handleListInvitations(
  _req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId } = gated(auth);
  const rows = await listInvitations(orgId);
  sendJson(res, 200, { invitations: rows.map(serializeInvitation) });
}

// ─── DELETE /api/org/invitations/:id(admin)─────────────────────────

async function handleRevokeInvitation(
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
    await revokeInvitation(orgId, id);
    await recordOrgAuditEvent({
      orgId,
      actorUserId: userId,
      action: "invitation.revoked",
      targetType: "invitation",
      targetId: id,
      summary: `撤销待处理邮件邀请 #${id}`,
    });
    sendJson(res, 200, { revoked: true, id });
  } catch (err) {
    throwOrg(err);
  }
}

// ─── POST /api/org/invitations/accept(null — 受邀者尚非成员)─────────

async function handleAcceptInvitation(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const b = asObject(await readJsonBody(req));
  if (typeof b.token !== "string" || b.token.length === 0) {
    throw new HttpError(400, "VALIDATION", "token is required");
  }
  try {
    const r = await acceptInvitation(b.token, auth.userId);
    sendJson(res, 200, { joined: true, org_id: r.orgId, org_role: r.orgRole });
  } catch (err) {
    throwOrg(err);
  }
}

// ─── 路由表 ────────────────────────────────────────────────────────

export const memberRoutes: OrgRoute[] = [
  { method: "GET", pattern: "/api/org", minRole: "member", handler: handleOrgSummary },
  { method: "GET", pattern: "/api/org/members", minRole: "admin", handler: handleListMembers },
  { method: "PATCH", pattern: "/api/org/members/:uid", minRole: "admin", handler: handlePatchMember },
  {
    method: "DELETE",
    pattern: "/api/org/members/:uid",
    minRole: "admin",
    handler: handleRemoveMember,
  },
  { method: "POST", pattern: "/api/org/leave", minRole: "member", handler: handleLeave },
  {
    method: "POST",
    pattern: "/api/org/transfer-owner",
    minRole: "owner",
    handler: handleTransferOwner,
  },
  {
    method: "POST",
    pattern: "/api/org/invitations",
    minRole: "admin",
    handler: handleCreateInvitation,
  },
  {
    method: "GET",
    pattern: "/api/org/invitations",
    minRole: "admin",
    handler: handleListInvitations,
  },
  {
    method: "DELETE",
    pattern: "/api/org/invitations/:id",
    minRole: "admin",
    handler: handleRevokeInvitation,
  },
  {
    method: "POST",
    pattern: "/api/org/invitations/accept",
    minRole: null,
    handler: handleAcceptInvitation,
  },
];
