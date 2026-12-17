/**
 * 企业版(P3.1 / OCV5-1176)org 成员归属与通讯录数据层。
 *
 *   - getActiveMembership : 用户当前 active membership(V1 单 org,至多一行)
 *   - getMembership       : 某 org 内某用户的成员行(任意状态)
 *   - listMembers         : 某 org 全体成员 JOIN users + 本月支出 + 所属团队徽章
 *   - getOrgDirectory     : 组织成员通讯录(受 allow_member_directory 控制 + member 视角邮箱脱敏)
 *   - countActiveMembers  : 席位计数
 *   - updateMember        : org_role / billing_enabled / status / billing_delegate / monthly_org_budget
 *   - removeMember        : 移除成员(结构防线:拒绝移除 owner)
 *   - transferOwner       : owner 转让(先降后升,owner partial unique 下安全)
 */

import type { PoolClient } from "pg";
import {
  bumpAuthzEpoch,
  lockAuthzEpochRowsInOrder,
  recordRevokedActionScope,
} from "../auth/revocationEpochs.js";
import { query, tx, type QueryRunner } from "../db/queries.js";
import { getPool } from "../db/index.js";
import { mapOrgMonthSpendByMember } from "./orgBilling.js";
import { recordOrgAuditEvent } from "./orgAudit.js";
import { listOrgTeams, mapMemberTeamsByOrg, type OrgTeamView } from "./orgTeams.js";
import {
  OrgError,
  maskDirectoryEmail,
  type OrgMemberTeamBadge,
  type OrgRole,
  type MembershipStatus,
} from "./types.js";

export interface MembershipRow {
  org_id: string;
  user_id: string;
  org_role: OrgRole;
  status: MembershipStatus;
  billing_enabled: boolean;
  /** §17.3 财务委派伪角色。授予/回收 owner-only(updateMember 数据层判)。 */
  billing_delegate: boolean;
  /** §17.4 成员月度 org 预算(分/积分);null=不限。 */
  monthly_org_budget: bigint | null;
  invited_by: string | null;
  joined_at: Date;
}

export interface MemberView extends MembershipRow {
  email: string;
  display_name: string | null;
  user_status: string; // users.status(平台账号状态,便于 admin 面识别被封成员)
  /** §17.4 本自然月(Asia/Shanghai)该成员从 org 两桶花掉的额度(分/积分)。 */
  month_org_spent: bigint;
  /** OCV5-1176: 成员所属团队徽章列表。 */
  teams: OrgMemberTeamBadge[];
}

const MEMBERSHIP_COLUMNS = `org_id::text AS org_id, user_id::text AS user_id, org_role,
  status, billing_enabled, billing_delegate,
  monthly_org_budget::text AS monthly_org_budget,
  invited_by::text AS invited_by, joined_at`;

/** DB 原始行(monthly_org_budget 走 ::text,大数不失真;JS 侧再转 bigint)。 */
type RawMembershipRow = Omit<MembershipRow, "monthly_org_budget"> & {
  monthly_org_budget: string | null;
};

/** DB 行 → MembershipRow(monthly_org_budget ::text → bigint | null)。 */
function toMembershipRow(r: RawMembershipRow): MembershipRow {
  return {
    ...r,
    monthly_org_budget: r.monthly_org_budget === null ? null : BigInt(r.monthly_org_budget),
  };
}

/** 用户当前 active membership(uq_user_active_org 保证至多一行)。无 → null。 */
export async function getActiveMembership(
  userId: string | bigint,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<MembershipRow | null> {
  const r = await query<RawMembershipRow>(
    `SELECT ${MEMBERSHIP_COLUMNS} FROM org_memberships
      WHERE user_id = $1::bigint AND status = 'active' LIMIT 1`,
    [String(userId)],
    runner,
  );
  return r.rows[0] ? toMembershipRow(r.rows[0]) : null;
}

/** 某 org 内某用户的成员行(任意状态)。无 → null。 */
export async function getMembership(
  orgId: string | bigint,
  userId: string | bigint,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<MembershipRow | null> {
  const r = await query<RawMembershipRow>(
    `SELECT ${MEMBERSHIP_COLUMNS} FROM org_memberships
      WHERE org_id = $1::bigint AND user_id = $2::bigint`,
    [String(orgId), String(userId)],
    runner,
  );
  return r.rows[0] ? toMembershipRow(r.rows[0]) : null;
}

/** 席位计数:某 org 的 active 成员数。 */
export async function countActiveMembers(
  orgId: string | bigint,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<number> {
  const r = await query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM org_memberships WHERE org_id = $1::bigint AND status = 'active'`,
    [String(orgId)],
    runner,
  );
  return Number(r.rows[0]!.n);
}

/**
 * 列出某 org 全体成员(JOIN users 出 email/display_name + 本月支出 + 所属团队徽章)。
 */
export async function listMembers(orgId: string | bigint): Promise<MemberView[]> {
  const [r, spentByMember, teamsByUser] = await Promise.all([
    query<
      Omit<MemberView, "monthly_org_budget" | "month_org_spent" | "teams"> & {
        monthly_org_budget: string | null;
      }
    >(
      `SELECT m.org_id::text AS org_id, m.user_id::text AS user_id, m.org_role,
              m.status, m.billing_enabled, m.billing_delegate,
              m.monthly_org_budget::text AS monthly_org_budget,
              m.invited_by::text AS invited_by, m.joined_at,
              u.email, u.display_name, u.status AS user_status
         FROM org_memberships m
         JOIN users u ON u.id = m.user_id
        WHERE m.org_id = $1::bigint
        ORDER BY CASE m.org_role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
                 m.joined_at ASC`,
      [String(orgId)],
    ),
    mapOrgMonthSpendByMember(orgId),
    mapMemberTeamsByOrg(orgId),
  ]);
  return r.rows.map((row) => ({
    ...row,
    monthly_org_budget: row.monthly_org_budget === null ? null : BigInt(row.monthly_org_budget),
    month_org_spent: spentByMember.get(row.user_id) ?? 0n,
    teams: teamsByUser.get(row.user_id) ?? [],
  }));
}

export interface OrgDirectoryMemberView {
  user_id: string;
  display_name: string | null;
  email: string;
  org_role: OrgRole;
  joined_at: string;
  teams: OrgMemberTeamBadge[];
}

export interface OrgDirectoryResponseView {
  directory_enabled: boolean;
  members: OrgDirectoryMemberView[];
  teams: OrgTeamView[];
}

/**
 * GET /api/org/directory:
 * - 若 callerRole === 'member' 且 org.allow_member_directory === false,返回 { directory_enabled: false, members: [], teams: [] }。
 * - 否则返回活跃成员通讯录与团队列表;member 视角下他人邮箱脱敏为 `u***@domain.com`,自己邮箱保持完整。
 */
export async function getOrgDirectory(
  orgId: string | bigint,
  callerUserId: string | bigint,
  callerRole: OrgRole,
): Promise<OrgDirectoryResponseView> {
  const orgIdStr = String(orgId);
  const callerIdStr = String(callerUserId);

  const orgRes = await query<{ allow_member_directory: boolean }>(
    "SELECT allow_member_directory FROM orgs WHERE id = $1::bigint",
    [orgIdStr],
  );
  if (orgRes.rows.length === 0) {
    throw new OrgError(404, "NOT_FOUND", "org not found");
  }
  const directoryAllowed = orgRes.rows[0]!.allow_member_directory;

  if (callerRole === "member" && !directoryAllowed) {
    return { directory_enabled: false, members: [], teams: [] };
  }

  const [membersRes, teamsByUser, teams] = await Promise.all([
    query<{
      user_id: string;
      display_name: string | null;
      email: string;
      org_role: OrgRole;
      joined_at: Date | string;
    }>(
      `SELECT m.user_id::text AS user_id,
              u.display_name,
              u.email,
              m.org_role,
              m.joined_at
         FROM org_memberships m
         JOIN users u ON u.id = m.user_id
        WHERE m.org_id = $1::bigint AND m.status = 'active'
        ORDER BY CASE m.org_role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
                 m.joined_at ASC`,
      [orgIdStr],
    ),
    mapMemberTeamsByOrg(orgIdStr),
    listOrgTeams(orgIdStr, { viewerRole: callerRole, viewerUserId: callerIdStr }),
  ]);

  const members: OrgDirectoryMemberView[] = membersRes.rows.map((row) => ({
    user_id: row.user_id,
    display_name: row.display_name,
    email:
      callerRole === "member" && row.user_id !== callerIdStr
        ? maskDirectoryEmail(row.email)
        : row.email,
    org_role: row.org_role,
    joined_at: row.joined_at instanceof Date ? row.joined_at.toISOString() : String(row.joined_at),
    teams: teamsByUser.get(row.user_id) ?? [],
  }));

  return { directory_enabled: true, members, teams };
}

export interface UpdateMemberPatch {
  orgRole?: OrgRole;
  billingEnabled?: boolean;
  status?: MembershipStatus;
  /** §17.3 财务委派:授予/回收 **owner-only**(数据层事务内判,同 org_role 纪律)。 */
  billingDelegate?: boolean;
  /**
   * §17.4 成员月度 org 预算(admin 可改,支出策略非动钱)。
   *   - bigint > 0 → 设上限;null → 清除(不限);undefined → 不改。
   */
  monthlyOrgBudget?: bigint | null;
}

/**
 * 授权矩阵(单一权威,在锁内行上判定):caller 能否管理(改/踢)目标成员。
 */
export function assertCanManage(callerRole: OrgRole, targetRole: OrgRole): void {
  if (targetRole === "owner") {
    throw new OrgError(403, "OWNER_IMMUTABLE", "cannot manage the organization owner");
  }
  if (callerRole === "owner") return;
  if (callerRole === "admin" && targetRole === "member") return;
  throw new OrgError(403, "FORBIDDEN", "insufficient role to manage this member");
}

export interface MemberActor {
  role: OrgRole;
  userId: string;
}

function assertUpdateMemberRoleGuards(
  targetCurrentRole: OrgRole,
  patch: UpdateMemberPatch,
  actor: MemberActor,
): void {
  if (targetCurrentRole === "owner") {
    throw new OrgError(403, "OWNER_IMMUTABLE", "the organization owner row cannot be modified here");
  }
  assertCanManage(actor.role, targetCurrentRole);
  if (patch.orgRole !== undefined && actor.role !== "owner") {
    throw new OrgError(403, "FORBIDDEN", "only the owner can change member roles");
  }
  if (patch.billingEnabled !== undefined && actor.role !== "owner") {
    throw new OrgError(403, "FORBIDDEN", "only the owner can change member billing");
  }
  if (patch.orgRole !== undefined && patch.orgRole === "owner") {
    throw new OrgError(400, "VALIDATION", "cannot promote to owner via member update; use transfer-owner");
  }
  if (patch.billingDelegate !== undefined && actor.role !== "owner") {
    throw new OrgError(403, "FORBIDDEN", "only the owner can grant or revoke billing delegation");
  }
}

async function lockAndVerifyReactivatingMemberInTx(
  client: PoolClient,
  orgId: string,
  userId: string,
): Promise<{ maxMembers: number; orgStatus: string }> {
  // Maintain global lock order: users -> orgs -> org_memberships
  await client.query("SELECT id FROM users WHERE id = $1::bigint FOR UPDATE", [userId]);
  const orgRes = await client.query<{ status: string; max_members: number }>(
    "SELECT status, max_members FROM orgs WHERE id = $1::bigint FOR UPDATE",
    [orgId],
  );
  if (orgRes.rows.length === 0) {
    throw new OrgError(404, "NOT_FOUND", "org not found");
  }
  return { maxMembers: orgRes.rows[0]!.max_members, orgStatus: orgRes.rows[0]!.status };
}

async function assertSeatAndSingleOrgOnReactivateInTx(
  client: PoolClient,
  orgId: string,
  userId: string,
  orgMeta: { maxMembers: number; orgStatus: string },
): Promise<void> {
  if (orgMeta.orgStatus !== "active") {
    throw new OrgError(409, "ORG_UNAVAILABLE", "organization is not active");
  }
  const otherActive = await client.query<{ org_id: string }>(
    `SELECT m.org_id::text AS org_id
       FROM org_memberships m
      WHERE m.user_id = $1::bigint AND m.status = 'active' AND m.org_id <> $2::bigint
      LIMIT 1`,
    [userId, orgId],
  );
  if (otherActive.rows.length > 0) {
    // Never mutate another tenant's membership rows (including suspended orgs' owner rows)
    throw new OrgError(
      409,
      "ALREADY_IN_ORG",
      "member already has an active membership in another organization",
    );
  }
  const subRes = await client.query<{ seats: number }>(
    `SELECT seats FROM org_subscriptions
      WHERE org_id = $1::bigint AND status = 'active' AND period_end > NOW()`,
    [orgId],
  );
  const subSeats = subRes.rows[0]?.seats ?? null;
  const cap = subSeats == null ? orgMeta.maxMembers : Math.min(subSeats, orgMeta.maxMembers);
  const activeCount = await countActiveMembers(orgId, client);
  if (activeCount >= cap) {
    throw new OrgError(
      409,
      "SEATS_FULL",
      "organization has no available seats; add seats or raise the member cap before reactivating",
    );
  }
}

/**
 * 更新成员的 org_role / billing_enabled / status / billing_delegate / monthly_org_budget。
 */
export async function updateMember(
  orgId: string | bigint,
  userId: string | bigint,
  patch: UpdateMemberPatch,
  client: PoolClient,
  actor: MemberActor,
): Promise<MembershipRow> {
  const orgIdStr = String(orgId);
  const userIdStr = String(userId);
  const membershipScopeId = `${orgIdStr}:${userIdStr}`;
  if (patch.status !== undefined && !["active", "suspended"].includes(patch.status)) {
    throw new OrgError(400, "VALIDATION", "member status must be active or suspended");
  }
  const hasAnyPatchField =
    patch.orgRole !== undefined ||
    patch.billingEnabled !== undefined ||
    patch.billingDelegate !== undefined ||
    patch.monthlyOrgBudget !== undefined ||
    patch.status !== undefined;
  if (hasAnyPatchField) {
    // §3.5 global lock order: authz_revocation_epochs -> users -> orgs -> org_memberships
    await lockAuthzEpochRowsInOrder(client, [
      { scopeKind: "org_membership", scopeId: membershipScopeId },
    ]);
  }
  const lockedOrgMeta =
    patch.status === "active"
      ? await lockAndVerifyReactivatingMemberInTx(client, orgIdStr, userIdStr)
      : null;

  const cur = await client.query<RawMembershipRow>(
    `SELECT org_id::text AS org_id, user_id::text AS user_id, org_role,
            status, billing_enabled, billing_delegate,
            monthly_org_budget::text AS monthly_org_budget,
            invited_by::text AS invited_by, joined_at
       FROM org_memberships
      WHERE org_id = $1::bigint AND user_id = $2::bigint FOR UPDATE`,
    [orgIdStr, userIdStr],
  );
  if (cur.rows.length === 0) throw new OrgError(404, "NOT_FOUND", "member not found");
  const before = toMembershipRow(cur.rows[0]!);
  assertUpdateMemberRoleGuards(before.org_role, patch, actor);

  if (patch.status === "active" && before.status !== "active" && lockedOrgMeta !== null) {
    await assertSeatAndSingleOrgOnReactivateInTx(client, orgIdStr, userIdStr, lockedOrgMeta);
  }

  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (col: string, val: unknown): void => {
    params.push(val);
    sets.push(`${col} = $${params.length}`);
  };
  if (patch.orgRole !== undefined) {
    if (!["admin", "member"].includes(patch.orgRole)) {
      throw new OrgError(400, "VALIDATION", "org_role must be admin or member");
    }
    push("org_role", patch.orgRole);
  }
  if (patch.billingEnabled !== undefined) push("billing_enabled", patch.billingEnabled);
  if (patch.billingDelegate !== undefined) push("billing_delegate", patch.billingDelegate);
  if (patch.monthlyOrgBudget !== undefined) {
    if (patch.monthlyOrgBudget !== null && patch.monthlyOrgBudget <= 0n) {
      throw new OrgError(400, "VALIDATION", "monthly_org_budget must be a positive integer or null");
    }
    push("monthly_org_budget", patch.monthlyOrgBudget === null ? null : patch.monthlyOrgBudget.toString());
  }
  if (patch.status !== undefined) {
    push("status", patch.status);
  }
  if (sets.length === 0) return before;

  params.push(orgIdStr, userIdStr);
  // sast-ignore: SEC-SAST-SQL-INTERPOLATION -- fixed column whitelist with $N bind parameters; unit tests assert `UPDATE org_memberships SET ... billing_enabled = $`
  const r = await client.query<RawMembershipRow>(
    `UPDATE org_memberships SET ${sets.join(", ")}
      WHERE org_id = $${params.length - 1} AND user_id = $${params.length}
      RETURNING org_id::text AS org_id, user_id::text AS user_id, org_role,
                status, billing_enabled, billing_delegate,
                monthly_org_budget::text AS monthly_org_budget,
                invited_by::text AS invited_by, joined_at`,
    params,
  );
  const after = toMembershipRow(r.rows[0]!);

  // P0 §2.4 #12: bump membership epoch only when at least one authz/budget attribute actually changed.
  const authzChanged =
    before.org_role !== after.org_role ||
    before.status !== after.status ||
    before.billing_delegate !== after.billing_delegate ||
    before.billing_enabled !== after.billing_enabled ||
    before.monthly_org_budget !== after.monthly_org_budget;
  if (authzChanged) {
    const epochOpts =
      before.status !== after.status && after.status === "suspended"
        ? { tombstone: true }
        : before.status !== after.status && after.status === "active"
          ? { restore: true }
          : undefined;
    await bumpAuthzEpoch(client, "org_membership", membershipScopeId, epochOpts);
  }
  return after;
}

/**
 * 移除成员。授权矩阵在事务内 FOR UPDATE 后判定;自离豁免管理矩阵(owner 除外)。
 */
export async function removeMember(
  orgId: string | bigint,
  userId: string | bigint,
  client: PoolClient,
  actor: MemberActor,
): Promise<MembershipRow> {
  const orgIdStr = String(orgId);
  const userIdStr = String(userId);
  const membershipScopeId = `${orgIdStr}:${userIdStr}`;
  // §3.5 global lock order: authz_revocation_epochs -> org_memberships -> revoked_action_scopes
  await lockAuthzEpochRowsInOrder(client, [
    { scopeKind: "org_membership", scopeId: membershipScopeId },
  ]);
  const cur = await client.query<RawMembershipRow>(
    `SELECT org_id::text AS org_id, user_id::text AS user_id, org_role,
            status, billing_enabled, billing_delegate,
            monthly_org_budget::text AS monthly_org_budget,
            invited_by::text AS invited_by, joined_at
       FROM org_memberships
      WHERE org_id = $1::bigint AND user_id = $2::bigint FOR UPDATE`,
    [orgIdStr, userIdStr],
  );
  if (cur.rows.length === 0) throw new OrgError(404, "NOT_FOUND", "member not found");
  if (actor.userId !== userIdStr) {
    assertCanManage(actor.role, cur.rows[0]!.org_role);
  }
  if (cur.rows[0]!.org_role === "owner") {
    throw new OrgError(
      403,
      "OWNER_IMMUTABLE",
      "cannot remove the organization owner; transfer ownership first",
    );
  }
  await client.query(
    `DELETE FROM org_memberships WHERE org_id = $1::bigint AND user_id = $2::bigint`,
    [orgIdStr, userIdStr],
  );
  // P0 §2.4 #13: durable tombstone in authz_revocation_epochs (NEVER delete epoch row) + scope barrier.
  await bumpAuthzEpoch(client, "org_membership", membershipScopeId, { tombstone: true });
  await recordRevokedActionScope(client, {
    scopeKey: `membership:${orgIdStr}:${userIdStr}`,
    reason: "org_member_removed",
    actorId: /^[0-9]{1,19}$/.test(actor.userId) ? actor.userId : null,
  });
  return toMembershipRow(cur.rows[0]!);
}

/**
 * owner 转让:currentOwnerId → newOwnerId。两者必须是同 org 的活跃成员。
 */
export async function transferOwner(
  orgId: string | bigint,
  currentOwnerId: string | bigint,
  newOwnerId: string | bigint,
): Promise<void> {
  const orgIdStr = String(orgId);
  const currentOwnerIdStr = String(currentOwnerId);
  const newOwnerIdStr = String(newOwnerId);
  if (currentOwnerIdStr === newOwnerIdStr) {
    throw new OrgError(400, "VALIDATION", "new owner must differ from current owner");
  }
  const orderedUserIds =
    BigInt(currentOwnerIdStr) < BigInt(newOwnerIdStr)
      ? [currentOwnerIdStr, newOwnerIdStr]
      : [newOwnerIdStr, currentOwnerIdStr];

  await tx(async (client) => {
    // P0 §2.4 #14 & §3.5: lock epochs & org_memberships in ascending user_id::bigint order.
    await lockAuthzEpochRowsInOrder(
      client,
      orderedUserIds.map((uid) => ({
        scopeKind: "org_membership" as const,
        scopeId: `${orgIdStr}:${uid}`,
      })),
    );
    const lockedMembers = await client.query<{
      user_id: string;
      org_role: OrgRole;
      status: MembershipStatus;
    }>(
      `SELECT user_id::text AS user_id, org_role, status
         FROM org_memberships
        WHERE org_id = $1::bigint AND user_id = ANY($2::bigint[])
        ORDER BY user_id ASC
        FOR UPDATE`,
      [orgIdStr, orderedUserIds],
    );
    const curRow = lockedMembers.rows.find((row) => row.user_id === currentOwnerIdStr);
    if (!curRow || curRow.org_role !== "owner") {
      throw new OrgError(403, "FORBIDDEN", "caller is not the organization owner");
    }
    const nextRow = lockedMembers.rows.find((row) => row.user_id === newOwnerIdStr);
    if (!nextRow) {
      throw new OrgError(404, "NOT_FOUND", "new owner is not a member of this org");
    }
    if (nextRow.status !== "active") {
      throw new OrgError(400, "MEMBER_NOT_ACTIVE", "new owner must be an active member");
    }
    await client.query(
      `UPDATE org_memberships SET org_role = 'admin'
        WHERE org_id = $1::bigint AND user_id = $2::bigint`,
      [orgIdStr, currentOwnerIdStr],
    );
    await client.query(
      `UPDATE org_memberships SET org_role = 'owner'
        WHERE org_id = $1::bigint AND user_id = $2::bigint`,
      [orgIdStr, newOwnerIdStr],
    );
    for (const uid of orderedUserIds) {
      await bumpAuthzEpoch(client, "org_membership", `${orgIdStr}:${uid}`);
    }
    await recordOrgAuditEvent(
      {
        orgId: orgIdStr,
        actorUserId: currentOwnerIdStr,
        action: "member.owner_transferred",
        targetType: "member",
        targetId: newOwnerIdStr,
        summary: `转让组织拥有者权限至用户 #${newOwnerIdStr}`,
        metadata: {
          previous_owner_id: currentOwnerIdStr,
          new_owner_id: newOwnerIdStr,
        },
      },
      client,
    );
  });
}
