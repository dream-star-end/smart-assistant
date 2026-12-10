/**
 * OCV5-1176: 组织部门与团队数据层 (`org_teams` / `org_team_members`)。
 *
 * 所有 SQL 均强制绑定 `org_id = $N::bigint`,从结构上杜绝跨租户 IDOR。
 * 团队月度支出 `month_org_spent` 统一按 `mapOrgMonthSpendByMember` 口径聚合团队内活跃成员本月支出。
 */

import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { query, tx, type QueryRunner } from "../db/queries.js";
import { mapOrgMonthSpendByMember } from "./orgBilling.js";
import { recordOrgAuditEvent } from "./orgAudit.js";
import {
  OrgError,
  isOrgAvatarColor,
  maskDirectoryEmail,
  type OrgAvatarColor,
  type OrgMemberTeamBadge,
  type OrgRole,
  type OrgTeamRole,
} from "./types.js";

const TEAM_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const BIGINT_ID_RE = /^[1-9][0-9]{0,19}$/;

export interface OrgTeamLeadItem {
  user_id: string;
  display_name: string | null;
  email: string;
}

export interface OrgTeamMemberItem {
  user_id: string;
  display_name: string | null;
  email: string;
  org_role: OrgRole;
  team_role: OrgTeamRole;
  added_at: string;
}

export interface OrgTeamView {
  id: string;
  name: string;
  slug: string;
  description: string;
  color: OrgAvatarColor;
  monthly_budget: string | null;
  month_org_spent: string;
  member_count: number;
  leads: OrgTeamLeadItem[];
  members: OrgTeamMemberItem[];
  created_at: string;
  updated_at: string;
}

interface RawTeamRow {
  id: string;
  org_id: string;
  name: string;
  slug: string;
  description: string;
  color: OrgAvatarColor;
  monthly_budget: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawTeamMemberJoinRow {
  team_id: string;
  user_id: string;
  display_name: string | null;
  email: string;
  org_role: OrgRole;
  team_role: OrgTeamRole;
  added_at: Date | string;
}

export interface ListOrgTeamsOptions {
  viewerRole?: OrgRole;
  viewerUserId?: string;
  /** 若为 true,仅返回 viewerUserId 所属的团队(用于 !allow_member_directory 下的 member 视角)。 */
  onlyViewerTeams?: boolean;
  runner?: QueryRunner;
}

function formatEmailForViewer(
  rawEmail: string,
  memberUserId: string,
  viewerRole?: OrgRole,
  viewerUserId?: string,
): string {
  if (viewerRole === "member" && memberUserId !== viewerUserId) {
    return maskDirectoryEmail(rawEmail);
  }
  return rawEmail;
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

async function hydrateTeams(
  orgId: string,
  teamRows: RawTeamRow[],
  opts: ListOrgTeamsOptions = {},
): Promise<OrgTeamView[]> {
  if (teamRows.length === 0) return [];
  const teamIds = teamRows.map((t) => t.id);
  const membersRes = await query<RawTeamMemberJoinRow>(
    `SELECT tm.team_id::text AS team_id,
            tm.user_id::text AS user_id,
            u.display_name,
            u.email,
            m.org_role,
            tm.team_role,
            tm.added_at
       FROM org_team_members tm
       JOIN org_memberships m
         ON m.org_id = tm.org_id AND m.user_id = tm.user_id AND m.status = 'active'
       JOIN users u ON u.id = tm.user_id
      WHERE tm.org_id = $1::bigint
        AND tm.team_id = ANY($2::bigint[])
      ORDER BY CASE tm.team_role WHEN 'lead' THEN 0 ELSE 1 END,
               tm.added_at ASC,
               tm.user_id ASC`,
    [orgId, teamIds],
    opts.runner,
  );
  const spentByMember = await mapOrgMonthSpendByMember(orgId, opts.runner);

  const byTeam = new Map<string, RawTeamMemberJoinRow[]>();
  for (const row of membersRes.rows) {
    const list = byTeam.get(row.team_id) ?? [];
    list.push(row);
    byTeam.set(row.team_id, list);
  }

  return teamRows.map((t) => {
    const rawMembers = byTeam.get(t.id) ?? [];
    let teamSpent = 0n;
    const leads: OrgTeamLeadItem[] = [];
    const members: OrgTeamMemberItem[] = [];

    for (const m of rawMembers) {
      teamSpent += spentByMember.get(m.user_id) ?? 0n;
      const email = formatEmailForViewer(m.email, m.user_id, opts.viewerRole, opts.viewerUserId);
      const item: OrgTeamMemberItem = {
        user_id: m.user_id,
        display_name: m.display_name,
        email,
        org_role: m.org_role,
        team_role: m.team_role,
        added_at: toIso(m.added_at),
      };
      members.push(item);
      if (m.team_role === "lead") {
        leads.push({ user_id: m.user_id, display_name: m.display_name, email });
      }
    }

    return {
      id: t.id,
      name: t.name,
      slug: t.slug,
      description: t.description,
      color: t.color,
      monthly_budget: t.monthly_budget,
      month_org_spent: teamSpent.toString(),
      member_count: members.length,
      leads,
      members,
      created_at: toIso(t.created_at),
      updated_at: toIso(t.updated_at),
    };
  });
}

/**
 * 列出某 org 下的团队(含成员、负责人、本月团队总支出)。
 */
export async function listOrgTeams(
  orgId: string | bigint,
  opts: ListOrgTeamsOptions = {},
): Promise<OrgTeamView[]> {
  const orgIdStr = String(orgId);
  if (opts.onlyViewerTeams) {
    if (!opts.viewerUserId) return [];
    const r = await query<RawTeamRow>(
      `SELECT t.id::text AS id, t.org_id::text AS org_id, t.name, t.slug, t.description,
              t.color, t.monthly_budget::text AS monthly_budget, t.created_at, t.updated_at
         FROM org_teams t
        WHERE t.org_id = $1::bigint
          AND EXISTS (
            SELECT 1 FROM org_team_members tm
             WHERE tm.team_id = t.id
               AND tm.org_id = t.org_id
               AND tm.user_id = $2::bigint
          )
        ORDER BY t.name ASC, t.id ASC`,
      [orgIdStr, opts.viewerUserId],
      opts.runner,
    );
    return hydrateTeams(orgIdStr, r.rows, opts);
  }

  const r = await query<RawTeamRow>(
    `SELECT t.id::text AS id, t.org_id::text AS org_id, t.name, t.slug, t.description,
            t.color, t.monthly_budget::text AS monthly_budget, t.created_at, t.updated_at
       FROM org_teams t
      WHERE t.org_id = $1::bigint
      ORDER BY t.name ASC, t.id ASC`,
    [orgIdStr],
    opts.runner,
  );
  return hydrateTeams(orgIdStr, r.rows, opts);
}

/** 查询某 org 内各成员的团队徽章映射(供 listMembers / directory / my_membership 复用)。 */
export async function mapMemberTeamsByOrg(
  orgId: string | bigint,
  runner?: QueryRunner,
): Promise<Map<string, OrgMemberTeamBadge[]>> {
  const r = await query<{
    user_id: string;
    id: string;
    name: string;
    slug: string;
    color: OrgAvatarColor;
    team_role: OrgTeamRole;
  }>(
    `SELECT tm.user_id::text AS user_id,
            t.id::text AS id,
            t.name,
            t.slug,
            t.color,
            tm.team_role
       FROM org_team_members tm
       JOIN org_teams t ON t.id = tm.team_id AND t.org_id = tm.org_id
      WHERE tm.org_id = $1::bigint
      ORDER BY CASE tm.team_role WHEN 'lead' THEN 0 ELSE 1 END, t.name ASC, t.id ASC`,
    [String(orgId)],
    runner,
  );
  const out = new Map<string, OrgMemberTeamBadge[]>();
  for (const row of r.rows) {
    const list = out.get(row.user_id) ?? [];
    list.push({
      id: row.id,
      name: row.name,
      slug: row.slug,
      color: row.color,
      team_role: row.team_role,
    });
    out.set(row.user_id, list);
  }
  return out;
}

function validateTeamName(raw: string): string {
  const name = raw.trim();
  if (name.length < 1 || name.length > 80) {
    throw new OrgError(400, "VALIDATION", "team name must be 1..80 characters");
  }
  return name;
}

function validateTeamDescription(raw: string | undefined): string {
  const desc = (raw ?? "").trim();
  if (desc.length > 300) {
    throw new OrgError(400, "VALIDATION", "team description must be at most 300 characters");
  }
  return desc;
}

function validateTeamColor(raw: OrgAvatarColor | undefined): OrgAvatarColor {
  if (raw === undefined) return "terracotta";
  if (!isOrgAvatarColor(raw)) {
    throw new OrgError(400, "VALIDATION", "invalid team color");
  }
  return raw;
}

function validateTeamBudget(raw: bigint | null | undefined): bigint | null {
  if (raw === undefined || raw === null) return null;
  if (raw <= 0n) {
    throw new OrgError(400, "VALIDATION", "team monthly_budget must be > 0 or null");
  }
  return raw;
}

async function resolveTeamSlugInTx(
  client: PoolClient,
  orgId: string,
  name: string,
  explicitSlug: string | undefined,
  excludeTeamId?: string,
): Promise<string> {
  if (explicitSlug !== undefined && explicitSlug.trim().length > 0) {
    const slug = explicitSlug.trim();
    if (!TEAM_SLUG_RE.test(slug)) {
      throw new OrgError(
        400,
        "VALIDATION",
        "team slug must be 1..64 lowercase alphanumeric or hyphen chars",
      );
    }
    const conflict = await client.query<{ id: string }>(
      `SELECT id::text AS id FROM org_teams
        WHERE org_id = $1::bigint AND lower(slug) = lower($2)
          AND ($3::bigint IS NULL OR id <> $3::bigint)
        LIMIT 1`,
      [orgId, slug, excludeTeamId ?? null],
    );
    if (conflict.rows.length > 0) {
      throw new OrgError(409, "TEAM_SLUG_TAKEN", "team slug already exists in this organization");
    }
    return slug;
  }

  const asciiBase = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  const base = asciiBase.length > 0 ? asciiBase : `team-${randomBytes(3).toString("hex")}`;

  const existing = await client.query<{ id: string }>(
    `SELECT id::text AS id FROM org_teams
      WHERE org_id = $1::bigint AND lower(slug) = lower($2)
        AND ($3::bigint IS NULL OR id <> $3::bigint)
      LIMIT 1`,
    [orgId, base, excludeTeamId ?? null],
  );
  if (existing.rows.length === 0) return base;
  return `${base}-${randomBytes(2).toString("hex")}`;
}

async function assertActiveOrgMembersInTx(
  client: PoolClient,
  orgId: string,
  userIds: readonly string[],
): Promise<void> {
  if (userIds.length === 0) return;
  for (const uid of userIds) {
    if (!BIGINT_ID_RE.test(uid)) {
      throw new OrgError(400, "VALIDATION", `invalid member user_id: ${uid}`);
    }
  }
  const r = await client.query<{ user_id: string }>(
    `SELECT user_id::text AS user_id
       FROM org_memberships
      WHERE org_id = $1::bigint
        AND status = 'active'
        AND user_id = ANY($2::bigint[])`,
    [orgId, userIds],
  );
  if (r.rows.length !== userIds.length) {
    throw new OrgError(
      400,
      "INVALID_TEAM_MEMBER",
      "all team members and leads must be active members of this organization",
    );
  }
}

export interface CreateOrgTeamInput {
  orgId: string | bigint;
  actorUserId: string | bigint;
  name: string;
  slug?: string;
  description?: string;
  color?: OrgAvatarColor;
  monthlyBudget?: bigint | null;
  memberIds?: string[];
  leadIds?: string[];
}

/**
 * 创建部门/团队并可选初始化成员与负责人,同事务写审计日志 `team.created`。
 */
export async function createOrgTeam(input: CreateOrgTeamInput): Promise<OrgTeamView> {
  const orgId = String(input.orgId);
  const actorUserId = String(input.actorUserId);
  const name = validateTeamName(input.name);
  const description = validateTeamDescription(input.description);
  const color = validateTeamColor(input.color);
  const monthlyBudget = validateTeamBudget(input.monthlyBudget);

  const desiredMembers = new Map<string, OrgTeamRole>();
  for (const uid of input.memberIds ?? []) {
    desiredMembers.set(String(uid).trim(), "member");
  }
  for (const uid of input.leadIds ?? []) {
    desiredMembers.set(String(uid).trim(), "lead");
  }

  return tx(async (client) => {
    const slug = await resolveTeamSlugInTx(client, orgId, name, input.slug);
    await assertActiveOrgMembersInTx(client, orgId, [...desiredMembers.keys()]);

    const teamRes = await client.query<RawTeamRow>(
      `INSERT INTO org_teams (org_id, name, slug, description, color, monthly_budget, created_by)
       VALUES ($1::bigint, $2, $3, $4, $5, $6::bigint, $7::bigint)
       RETURNING id::text AS id, org_id::text AS org_id, name, slug, description, color,
                 monthly_budget::text AS monthly_budget, created_at, updated_at`,
      [
        orgId,
        name,
        slug,
        description,
        color,
        monthlyBudget === null ? null : monthlyBudget.toString(),
        actorUserId,
      ],
    );
    const teamRow = teamRes.rows[0]!;

    if (desiredMembers.size > 0) {
      const uids = [...desiredMembers.keys()];
      const roles = [...desiredMembers.values()];
      await client.query(
        `INSERT INTO org_team_members (team_id, org_id, user_id, team_role)
         SELECT $1::bigint, $2::bigint, u, r
           FROM unnest($3::bigint[], $4::text[]) AS t(u, r)`,
        [teamRow.id, orgId, uids, roles],
      );
    }

    await recordOrgAuditEvent(
      {
        orgId,
        actorUserId,
        action: "team.created",
        targetType: "team",
        targetId: teamRow.id,
        summary: `创建团队「${name}」`,
        metadata: { slug, color, member_count: desiredMembers.size },
      },
      client,
    );

    const hydrated = await hydrateTeams(orgId, [teamRow], { runner: client });
    return hydrated[0]!;
  });
}

export interface UpdateOrgTeamPatch {
  name?: string;
  slug?: string;
  description?: string;
  color?: OrgAvatarColor;
  monthlyBudget?: bigint | null;
}

/**
 * 更新团队属性(严格校验 `WHERE id = $1 AND org_id = $2` 防跨租户 IDOR),写审计日志 `team.updated`。
 */
export async function updateOrgTeam(
  orgId: string | bigint,
  teamId: string | bigint,
  patch: UpdateOrgTeamPatch,
  actorUserId: string | bigint,
): Promise<OrgTeamView> {
  const orgIdStr = String(orgId);
  const teamIdStr = String(teamId);
  const actorStr = String(actorUserId);

  return tx(async (client) => {
    const cur = await client.query<RawTeamRow>(
      `SELECT id::text AS id, org_id::text AS org_id, name, slug, description, color,
              monthly_budget::text AS monthly_budget, created_at, updated_at
         FROM org_teams
        WHERE id = $1::bigint AND org_id = $2::bigint
        FOR UPDATE`,
      [teamIdStr, orgIdStr],
    );
    if (cur.rows.length === 0) {
      throw new OrgError(404, "NOT_FOUND", "team not found");
    }
    const existing = cur.rows[0]!;

    const hasPatch =
      patch.name !== undefined ||
      patch.slug !== undefined ||
      patch.description !== undefined ||
      patch.color !== undefined ||
      patch.monthlyBudget !== undefined;

    let updatedRow = existing;
    if (hasPatch) {
      const nextName = patch.name !== undefined ? validateTeamName(patch.name) : existing.name;
      const nextSlug =
        patch.slug !== undefined
          ? await resolveTeamSlugInTx(client, orgIdStr, nextName, patch.slug, teamIdStr)
          : existing.slug;
      const nextDesc =
        patch.description !== undefined
          ? validateTeamDescription(patch.description)
          : existing.description;
      const nextColor = patch.color !== undefined ? validateTeamColor(patch.color) : existing.color;
      let nextBudget = existing.monthly_budget;
      if (patch.monthlyBudget !== undefined) {
        const b = validateTeamBudget(patch.monthlyBudget);
        nextBudget = b === null ? null : b.toString();
      }

      const r = await client.query<RawTeamRow>(
        `UPDATE org_teams
            SET name = $1,
                slug = $2,
                description = $3,
                color = $4,
                monthly_budget = $5::bigint,
                updated_at = NOW()
          WHERE id = $6::bigint
            AND org_id = $7::bigint
          RETURNING id::text AS id, org_id::text AS org_id, name, slug, description, color,
                    monthly_budget::text AS monthly_budget, created_at, updated_at`,
        [nextName, nextSlug, nextDesc, nextColor, nextBudget, teamIdStr, orgIdStr],
      );
      updatedRow = r.rows[0]!;

      await recordOrgAuditEvent(
        {
          orgId: orgIdStr,
          actorUserId: actorStr,
          action: "team.updated",
          targetType: "team",
          targetId: teamIdStr,
          summary: `更新团队「${updatedRow.name}」设置`,
          metadata: { slug: updatedRow.slug, color: updatedRow.color },
        },
        client,
      );
    }

    const hydrated = await hydrateTeams(orgIdStr, [updatedRow], { runner: client });
    return hydrated[0]!;
  });
}

/**
 * 删除某 org 下的团队(`WHERE id = $1 AND org_id = $2` 防跨租户 IDOR),写审计日志 `team.deleted`。
 */
export async function deleteOrgTeam(
  orgId: string | bigint,
  teamId: string | bigint,
  actorUserId: string | bigint,
): Promise<void> {
  const orgIdStr = String(orgId);
  const teamIdStr = String(teamId);

  await tx(async (client) => {
    const r = await client.query<{ id: string; name: string; slug: string }>(
      `DELETE FROM org_teams
        WHERE id = $1::bigint AND org_id = $2::bigint
        RETURNING id::text AS id, name, slug`,
      [teamIdStr, orgIdStr],
    );
    if (r.rows.length === 0) {
      throw new OrgError(404, "NOT_FOUND", "team not found");
    }
    const deleted = r.rows[0]!;
    await recordOrgAuditEvent(
      {
        orgId: orgIdStr,
        actorUserId: String(actorUserId),
        action: "team.deleted",
        targetType: "team",
        targetId: teamIdStr,
        summary: `删除团队「${deleted.name}」`,
        metadata: { name: deleted.name, slug: deleted.slug },
      },
      client,
    );
  });
}

export interface TeamMemberSyncItem {
  user_id: string;
  team_role?: OrgTeamRole;
}

/**
 * 全量同步团队成员及负责人(`PUT /api/org/teams/:teamId/members`),事务内强验归属与 active 成员资格。
 */
export async function setOrgTeamMembers(
  orgId: string | bigint,
  teamId: string | bigint,
  members: readonly TeamMemberSyncItem[],
  actorUserId: string | bigint,
): Promise<OrgTeamView> {
  const orgIdStr = String(orgId);
  const teamIdStr = String(teamId);

  const desired = new Map<string, OrgTeamRole>();
  for (const item of members) {
    const uid = String(item.user_id ?? "").trim();
    const role = item.team_role ?? "member";
    if (role !== "lead" && role !== "member") {
      throw new OrgError(400, "VALIDATION", "team_role must be lead or member");
    }
    desired.set(uid, role);
  }
  const userIds = [...desired.keys()];

  return tx(async (client) => {
    const cur = await client.query<RawTeamRow>(
      `SELECT id::text AS id, org_id::text AS org_id, name, slug, description, color,
              monthly_budget::text AS monthly_budget, created_at, updated_at
         FROM org_teams
        WHERE id = $1::bigint AND org_id = $2::bigint
        FOR UPDATE`,
      [teamIdStr, orgIdStr],
    );
    if (cur.rows.length === 0) {
      throw new OrgError(404, "NOT_FOUND", "team not found");
    }
    await assertActiveOrgMembersInTx(client, orgIdStr, userIds);

    if (userIds.length === 0) {
      await client.query(
        "DELETE FROM org_team_members WHERE team_id = $1::bigint AND org_id = $2::bigint",
        [teamIdStr, orgIdStr],
      );
    } else {
      await client.query(
        `DELETE FROM org_team_members
          WHERE team_id = $1::bigint
            AND org_id = $2::bigint
            AND NOT (user_id = ANY($3::bigint[]))`,
        [teamIdStr, orgIdStr, userIds],
      );
      const roles = userIds.map((uid) => desired.get(uid)!);
      await client.query(
        `INSERT INTO org_team_members (team_id, org_id, user_id, team_role)
         SELECT $1::bigint, $2::bigint, u, r
           FROM unnest($3::bigint[], $4::text[]) AS t(u, r)
         ON CONFLICT (team_id, user_id)
         DO UPDATE SET team_role = EXCLUDED.team_role`,
        [teamIdStr, orgIdStr, userIds, roles],
      );
    }

    const updatedRes = await client.query<RawTeamRow>(
      `UPDATE org_teams
          SET updated_at = NOW()
        WHERE id = $1::bigint AND org_id = $2::bigint
        RETURNING id::text AS id, org_id::text AS org_id, name, slug, description, color,
                  monthly_budget::text AS monthly_budget, created_at, updated_at`,
      [teamIdStr, orgIdStr],
    );
    const updatedTeam = updatedRes.rows[0]!;

    await recordOrgAuditEvent(
      {
        orgId: orgIdStr,
        actorUserId: String(actorUserId),
        action: "team.members.updated",
        targetType: "team",
        targetId: teamIdStr,
        summary: `同步团队「${updatedTeam.name}」成员（共 ${desired.size} 人）`,
        metadata: {
          member_count: desired.size,
          lead_count: [...desired.values()].filter((r) => r === "lead").length,
        },
      },
      client,
    );

    const hydrated = await hydrateTeams(orgIdStr, [updatedTeam], { runner: client });
    return hydrated[0]!;
  });
}
