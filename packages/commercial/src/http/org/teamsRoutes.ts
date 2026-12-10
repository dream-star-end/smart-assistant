/**
 * OCV5-1176: `/api/org/directory` 与 `/api/org/teams*` 部门、团队及成员通讯录路由。
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, sendJson, readJsonBody } from "../util.js";
import type { CommercialHttpDeps, RequestContext } from "../handlers.js";
import {
  OrgError,
  isOrgAvatarColor,
  parseSafePgBigint,
  type OrgAvatarColor,
  type OrgRole,
} from "../../org/types.js";
import { getOrgById } from "../../org/orgs.js";
import { getOrgDirectory } from "../../org/memberships.js";
import {
  listOrgTeams,
  createOrgTeam,
  updateOrgTeam,
  deleteOrgTeam,
  setOrgTeamMembers,
  type TeamMemberSyncItem,
} from "../../org/orgTeams.js";
import type { OrgRoute, OrgRouteAuth } from "./routeTypes.js";

function gated(auth: OrgRouteAuth): { userId: string; orgId: string; orgRole: OrgRole } {
  if (auth.orgId === undefined || auth.orgRole === undefined) {
    throw new HttpError(500, "INTERNAL", "missing org auth context");
  }
  return { userId: auth.userId, orgId: auth.orgId, orgRole: auth.orgRole };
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

function parseOptionalPositiveBudget(raw: unknown, field: string): bigint | null {
  if (raw === null) return null;
  try {
    return parseSafePgBigint(raw, field, { allowZero: false });
  } catch (err) {
    throwOrg(err);
  }
}

function parseOptionalColor(raw: unknown): OrgAvatarColor | undefined {
  if (raw === undefined) return undefined;
  if (!isOrgAvatarColor(raw)) {
    throw new HttpError(400, "VALIDATION", "invalid team color");
  }
  return raw;
}

function parseOptionalIdList(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new HttpError(400, "VALIDATION", `${field} must be an array of user IDs`);
  }
  const out: string[] = [];
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim() : typeof item === "number" ? String(item) : "";
    out.push(requireBigintId(id, field));
  }
  return out;
}

async function handleGetDirectory(
  _req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId, userId, orgRole } = gated(auth);
  try {
    const directory = await getOrgDirectory(orgId, userId, orgRole);
    sendJson(res, 200, directory);
  } catch (err) {
    throwOrg(err);
  }
}

async function handleListTeams(
  _req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId, userId, orgRole } = gated(auth);
  let onlyViewerTeams = false;
  if (orgRole === "member") {
    const org = await getOrgById(orgId);
    if (!org) throw new HttpError(404, "NOT_FOUND", "org not found");
    onlyViewerTeams = !org.allow_member_directory;
  }
  const teams = await listOrgTeams(orgId, {
    viewerRole: orgRole,
    viewerUserId: userId,
    onlyViewerTeams,
  });
  sendJson(res, 200, { teams });
}

async function handleCreateTeam(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
): Promise<void> {
  const { orgId, userId } = gated(auth);
  const b = asObject(await readJsonBody(req));
  if (typeof b.name !== "string" || b.name.trim().length === 0) {
    throw new HttpError(400, "VALIDATION", "name is required");
  }
  if (b.slug !== undefined && typeof b.slug !== "string") {
    throw new HttpError(400, "VALIDATION", "slug must be a string");
  }
  if (b.description !== undefined && typeof b.description !== "string") {
    throw new HttpError(400, "VALIDATION", "description must be a string");
  }

  try {
    const team = await createOrgTeam({
      orgId,
      actorUserId: userId,
      name: b.name,
      slug: b.slug,
      description: b.description,
      color: parseOptionalColor(b.color),
      monthlyBudget:
        b.monthly_budget === undefined
          ? undefined
          : parseOptionalPositiveBudget(b.monthly_budget, "monthly_budget"),
      memberIds: parseOptionalIdList(b.member_ids, "member_ids"),
      leadIds: parseOptionalIdList(b.lead_ids, "lead_ids"),
    });
    sendJson(res, 201, { team });
  } catch (err) {
    throwOrg(err);
  }
}

async function handlePatchTeam(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
  params: Record<string, string>,
): Promise<void> {
  const { orgId, userId } = gated(auth);
  const teamId = requireBigintId(params.teamId, "teamId");
  const b = asObject(await readJsonBody(req));

  if (b.name !== undefined && typeof b.name !== "string") {
    throw new HttpError(400, "VALIDATION", "name must be a string");
  }
  if (b.slug !== undefined && typeof b.slug !== "string") {
    throw new HttpError(400, "VALIDATION", "slug must be a string");
  }
  if (b.description !== undefined && typeof b.description !== "string") {
    throw new HttpError(400, "VALIDATION", "description must be a string");
  }

  const hasAny =
    b.name !== undefined ||
    b.slug !== undefined ||
    b.description !== undefined ||
    b.color !== undefined ||
    b.monthly_budget !== undefined;
  if (!hasAny) {
    throw new HttpError(400, "VALIDATION", "no updatable team fields provided");
  }

  try {
    const team = await updateOrgTeam(
      orgId,
      teamId,
      {
        name: b.name as string | undefined,
        slug: b.slug as string | undefined,
        description: b.description as string | undefined,
        color: parseOptionalColor(b.color),
        monthlyBudget:
          b.monthly_budget === undefined
            ? undefined
            : parseOptionalPositiveBudget(b.monthly_budget, "monthly_budget"),
      },
      userId,
    );
    sendJson(res, 200, { team });
  } catch (err) {
    throwOrg(err);
  }
}

async function handleDeleteTeam(
  _req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
  params: Record<string, string>,
): Promise<void> {
  const { orgId, userId } = gated(auth);
  const teamId = requireBigintId(params.teamId, "teamId");
  try {
    await deleteOrgTeam(orgId, teamId, userId);
    sendJson(res, 200, { deleted: true, id: teamId });
  } catch (err) {
    throwOrg(err);
  }
}

async function handlePutTeamMembers(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  _deps: CommercialHttpDeps,
  auth: OrgRouteAuth,
  params: Record<string, string>,
): Promise<void> {
  const { orgId, userId } = gated(auth);
  const teamId = requireBigintId(params.teamId, "teamId");
  const b = asObject(await readJsonBody(req));
  if (!Array.isArray(b.members)) {
    throw new HttpError(400, "VALIDATION", "members must be an array");
  }

  const parsed: TeamMemberSyncItem[] = [];
  for (const rawItem of b.members) {
    const obj = asObject(rawItem);
    const uidRaw =
      typeof obj.user_id === "string"
        ? obj.user_id.trim()
        : typeof obj.user_id === "number"
          ? String(obj.user_id)
          : "";
    const uid = requireBigintId(uidRaw, "user_id");
    const role = obj.team_role;
    if (role !== undefined && role !== "lead" && role !== "member") {
      throw new HttpError(400, "VALIDATION", "team_role must be lead or member");
    }
    parsed.push({ user_id: uid, team_role: role });
  }

  try {
    const team = await setOrgTeamMembers(orgId, teamId, parsed, userId);
    sendJson(res, 200, { team });
  } catch (err) {
    throwOrg(err);
  }
}

export const teamsRoutes: OrgRoute[] = [
  { method: "GET", pattern: "/api/org/directory", minRole: "member", handler: handleGetDirectory },
  { method: "GET", pattern: "/api/org/teams", minRole: "member", handler: handleListTeams },
  { method: "POST", pattern: "/api/org/teams", minRole: "admin", handler: handleCreateTeam },
  { method: "PATCH", pattern: "/api/org/teams/:teamId", minRole: "admin", handler: handlePatchTeam },
  { method: "DELETE", pattern: "/api/org/teams/:teamId", minRole: "admin", handler: handleDeleteTeam },
  {
    method: "PUT",
    pattern: "/api/org/teams/:teamId/members",
    minRole: "admin",
    handler: handlePutTeamMembers,
  },
];
