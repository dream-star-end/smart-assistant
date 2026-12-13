/**
 * 企业版(P3.1 / OCV5-1176)org 邀请数据层(支持单封邮件邀请、批量邀请、以及兼容邀请链接统一接受)。
 *
 *   - createInvitation       : 生成 32B token → sha256 存 hash,校验席位 + 域名白名单 + team_id
 *   - createBatchInvitations : 最多 20 邮箱批量邀请(逐个校验格式/域名/已在组/剩余席位,仅 owner 可发 admin)
 *   - acceptInvitation       : 同一事务 FOR UPDATE 匹配 org_invitations 或 org_invite_links,
 *                              套用 org 默认结算与月度预算策略 + 可选自动入队 team_id + 写审计日志
 *   - revokeInvitation       : 撤销 pending 邀请
 *   - listInvitations        : 某 org 邀请列表(含 team_id / team_name 与派生 status)
 */

import { randomBytes, createHash } from "node:crypto";
import type { PoolClient } from "pg";
import {
  bumpAuthzEpoch,
  lockAuthzEpochRowsInOrder,
} from "../auth/revocationEpochs.js";
import { query, tx } from "../db/queries.js";
import { OrgError, isEmailDomainAllowed, type OrgRole } from "./types.js";
import { countActiveMembers } from "./memberships.js";
import { recordOrgAuditEvent } from "./orgAudit.js";

/** 邀请有效期:7 天。 */
export const INVITATION_TTL_SECONDS = 7 * 24 * 60 * 60;

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function seatCap(subSeats: number | null, maxMembers: number): number {
  return subSeats == null ? maxMembers : Math.min(subSeats, maxMembers);
}

async function activeSubSeats(client: PoolClient, orgId: string): Promise<number | null> {
  const r = await client.query<{ seats: number }>(
    `SELECT seats FROM org_subscriptions
      WHERE org_id = $1::bigint AND status = 'active' AND period_end > NOW()`,
    [orgId],
  );
  return r.rows[0]?.seats ?? null;
}

async function loadOrgInvitePolicyInTx(
  client: PoolClient,
  orgId: string,
): Promise<{ cap: number; allowedDomains: string[] }> {
  const o = await client.query<{ max_members: number; allowed_email_domains: string[] | null }>(
    `SELECT max_members, allowed_email_domains
       FROM orgs
      WHERE id = $1::bigint
      FOR UPDATE`,
    [orgId],
  );
  if (o.rows.length === 0) throw new OrgError(404, "NOT_FOUND", "org not found");
  const row = o.rows[0]!;
  return {
    cap: seatCap(await activeSubSeats(client, orgId), row.max_members),
    allowedDomains: row.allowed_email_domains ?? [],
  };
}

async function verifyOrgTeamInTx(
  client: PoolClient,
  orgId: string,
  rawTeamId: string | bigint | null | undefined,
): Promise<{ teamId: string | null; teamName: string | null }> {
  if (rawTeamId == null || String(rawTeamId).trim() === "") {
    return { teamId: null, teamName: null };
  }
  const teamId = String(rawTeamId).trim();
  if (!/^[1-9][0-9]{0,19}$/.test(teamId)) {
    throw new OrgError(400, "VALIDATION", "invalid team_id");
  }
  const r = await client.query<{ id: string; name: string }>(
    "SELECT id::text AS id, name FROM org_teams WHERE id = $1::bigint AND org_id = $2::bigint",
    [teamId, orgId],
  );
  if (r.rows.length === 0) {
    throw new OrgError(404, "TEAM_NOT_FOUND", "team not found in this organization");
  }
  return { teamId: r.rows[0]!.id, teamName: r.rows[0]!.name };
}

export type InvitationStatus = "pending" | "accepted" | "revoked" | "expired";

export interface InvitationRow {
  id: string;
  org_id: string;
  email: string;
  org_role: OrgRole;
  team_id: string | null;
  team_name: string | null;
  invited_by: string | null;
  expires_at: Date;
  accepted_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}

export interface InvitationView extends InvitationRow {
  status: InvitationStatus;
}

export interface CreateInvitationInput {
  orgId: string | bigint;
  email: string;
  orgRole: Exclude<OrgRole, "owner">;
  invitedBy: string | bigint;
  teamId?: string | bigint | null;
}

export interface CreateInvitationResult {
  id: string;
  rawToken: string;
  email: string;
  orgRole: OrgRole;
  teamId: string | null;
  teamName: string | null;
  expiresAt: Date;
}

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

async function replacePendingEmailInviteInTx(
  client: PoolClient,
  params: {
    orgId: string;
    email: string;
    orgRole: Exclude<OrgRole, "owner">;
    teamId: string | null;
    invitedBy: string;
    expiresAt: Date;
  },
): Promise<{ id: string; rawToken: string }> {
  // Serialize concurrent same-(org, email) invite replacements within the transaction
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext('org_invite_replace'), hashtext($1 || ':' || $2))`,
    [params.orgId, params.email],
  );
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = hashToken(rawToken);
  await client.query(
    `UPDATE org_invitations SET revoked_at = NOW()
      WHERE org_id = $1::bigint AND lower(email) = $2
        AND accepted_at IS NULL AND revoked_at IS NULL`,
    [params.orgId, params.email],
  );
  const r = await client.query<{ id: string }>(
    `INSERT INTO org_invitations (org_id, email, org_role, team_id, token_hash, invited_by, expires_at)
     VALUES ($1::bigint, $2, $3, $4::bigint, $5, $6::bigint, $7::timestamptz)
     RETURNING id::text AS id`,
    [
      params.orgId,
      params.email,
      params.orgRole,
      params.teamId,
      tokenHash,
      params.invitedBy,
      params.expiresAt.toISOString(),
    ],
  );
  return { id: r.rows[0]!.id, rawToken };
}

/**
 * 创建单封邮件邀请。同 org 同 email 的 pending 旧邀请先撤销(同事务),再插入新行。
 */
export async function createInvitation(
  input: CreateInvitationInput,
): Promise<CreateInvitationResult> {
  const email = input.email.trim().toLowerCase();
  if (email.length === 0 || email.length > 320 || !email.includes("@")) {
    throw new OrgError(400, "VALIDATION", "invalid invitee email");
  }
  if (!["admin", "member"].includes(input.orgRole)) {
    throw new OrgError(400, "VALIDATION", "org_role must be admin or member");
  }
  const orgId = String(input.orgId);
  const invitedBy = String(input.invitedBy);
  const expiresAt = new Date(Date.now() + INVITATION_TTL_SECONDS * 1000);

  return tx(async (client) => {
    const policy = await loadOrgInvitePolicyInTx(client, orgId);
    if (!isEmailDomainAllowed(email, policy.allowedDomains)) {
      throw new OrgError(
        400,
        "DOMAIN_NOT_ALLOWED",
        "invitee email domain is not allowed by organization policy",
      );
    }
    const { teamId, teamName } = await verifyOrgTeamInTx(client, orgId, input.teamId);
    const existingMember = await client.query<{ status: string }>(
      `SELECT m.status
         FROM org_memberships m
         JOIN users u ON u.id = m.user_id
        WHERE m.org_id = $1::bigint AND lower(u.email) = $2
        LIMIT 1`,
      [orgId, email],
    );
    if (existingMember.rows.length > 0) {
      if (existingMember.rows[0]!.status === "active") {
        throw new OrgError(409, "ALREADY_MEMBER", "user is already an active member of this organization");
      }
      throw new OrgError(
        409,
        "MEMBER_SUSPENDED",
        "user is currently suspended in this organization; reactivate their membership directly instead of inviting",
      );
    }
    const active = await countActiveMembers(orgId, client);
    if (active >= policy.cap) {
      throw new OrgError(
        409,
        "SEATS_FULL",
        "organization has no available seats; add seats or raise the member cap",
      );
    }

    const { id, rawToken } = await replacePendingEmailInviteInTx(client, {
      orgId,
      email,
      orgRole: input.orgRole,
      teamId,
      invitedBy,
      expiresAt,
    });

    await recordOrgAuditEvent(
      {
        orgId,
        actorUserId: invitedBy,
        action: "member.invited",
        targetType: "invitation",
        targetId: id,
        summary: `邀请 ${email} 加入组织（角色：${input.orgRole}）`,
        metadata: { email, org_role: input.orgRole, team_id: teamId },
      },
      client,
    );

    return { id, rawToken, email, orgRole: input.orgRole, teamId, teamName, expiresAt };
  });
}

export interface CreateBatchInvitationsInput {
  orgId: string | bigint;
  emails: readonly string[];
  orgRole: Exclude<OrgRole, "owner">;
  teamId?: string | bigint | null;
  invitedBy: string | bigint;
  callerRole: OrgRole;
}

export interface BatchInvitedItem {
  id: string;
  email: string;
  org_role: OrgRole;
  expires_at: string;
  rawToken: string;
}

export interface BatchSkippedItem {
  email: string;
  reason: string;
}

export interface CreateBatchInvitationsResult {
  invited: BatchInvitedItem[];
  skipped: BatchSkippedItem[];
}

function classifyBatchEmailSkipReason(params: {
  rawStr: string;
  email: string;
  seen: Set<string>;
  allowedDomains: readonly string[];
  activeEmails: ReadonlySet<string>;
  suspendedEmails: ReadonlySet<string>;
  seatsTaken: number;
  seatCap: number;
}): string | null {
  if (!params.email || params.email.length > 320 || !SIMPLE_EMAIL_RE.test(params.email)) {
    return "INVALID_EMAIL";
  }
  if (params.seen.has(params.email)) {
    return "DUPLICATE_EMAIL";
  }
  params.seen.add(params.email);
  if (!isEmailDomainAllowed(params.email, params.allowedDomains)) {
    return "DOMAIN_NOT_ALLOWED";
  }
  if (params.activeEmails.has(params.email)) {
    return "ALREADY_MEMBER";
  }
  if (params.suspendedEmails.has(params.email)) {
    return "MEMBER_SUSPENDED";
  }
  if (params.seatsTaken >= params.seatCap) {
    return "SEATS_FULL";
  }
  return null;
}

/**
 * 批量创建邮件邀请(单次最多 20 个邮箱;仅 owner 可发 admin 角色批量邀请)。
 */
export async function createBatchInvitations(
  input: CreateBatchInvitationsInput,
): Promise<CreateBatchInvitationsResult> {
  if (!Array.isArray(input.emails) || input.emails.length === 0 || input.emails.length > 20) {
    throw new OrgError(400, "VALIDATION", "emails must be an array of 1..20 email addresses");
  }
  if (!["admin", "member"].includes(input.orgRole)) {
    throw new OrgError(400, "VALIDATION", "org_role must be admin or member");
  }
  if (input.orgRole === "admin" && input.callerRole !== "owner") {
    throw new OrgError(403, "FORBIDDEN", "only the organization owner can invite admins");
  }

  const orgId = String(input.orgId);
  const invitedBy = String(input.invitedBy);

  return tx(async (client) => {
    const policy = await loadOrgInvitePolicyInTx(client, orgId);
    const { teamId } = await verifyOrgTeamInTx(client, orgId, input.teamId);
    const active = await countActiveMembers(orgId, client);

    const existingMembersRes = await client.query<{ email: string; status: string }>(
      `SELECT lower(u.email) AS email, m.status
         FROM org_memberships m
         JOIN users u ON u.id = m.user_id
        WHERE m.org_id = $1::bigint`,
      [orgId],
    );
    const activeEmails = new Set(
      existingMembersRes.rows.filter((r) => r.status === "active").map((r) => r.email),
    );
    const suspendedEmails = new Set(
      existingMembersRes.rows.filter((r) => r.status !== "active").map((r) => r.email),
    );

    const invited: BatchInvitedItem[] = [];
    const skipped: BatchSkippedItem[] = [];
    const seen = new Set<string>();
    const expiresAt = new Date(Date.now() + INVITATION_TTL_SECONDS * 1000);

    for (const rawItem of input.emails) {
      const rawStr = typeof rawItem === "string" ? rawItem.trim() : "";
      const email = rawStr.toLowerCase();
      const skipReason = classifyBatchEmailSkipReason({
        rawStr,
        email,
        seen,
        allowedDomains: policy.allowedDomains,
        activeEmails,
        suspendedEmails,
        seatsTaken: active + invited.length,
        seatCap: policy.cap,
      });
      if (skipReason !== null) {
        skipped.push({ email: skipReason === "INVALID_EMAIL" ? rawStr : email, reason: skipReason });
        continue;
      }

      const created = await replacePendingEmailInviteInTx(client, {
        orgId,
        email,
        orgRole: input.orgRole,
        teamId,
        invitedBy,
        expiresAt,
      });
      invited.push({
        id: created.id,
        email,
        org_role: input.orgRole,
        expires_at: expiresAt.toISOString(),
        rawToken: created.rawToken,
      });
    }

    await recordOrgAuditEvent(
      {
        orgId,
        actorUserId: invitedBy,
        action: "member.batch_invited",
        targetType: "invitation",
        targetId: null,
        summary: `批量邀请成员（成功 ${invited.length} 人，跳过 ${skipped.length} 人）`,
        metadata: {
          invited_count: invited.length,
          skipped_count: skipped.length,
          org_role: input.orgRole,
          team_id: teamId,
        },
      },
      client,
    );

    return { invited, skipped };
  });
}

export interface AcceptInvitationResult {
  orgId: string;
  orgRole: OrgRole;
}

interface JoinOrgInTxParams {
  orgId: string;
  userId: string;
  orgRole: OrgRole;
  invitedBy: string | null;
  teamId: string | null;
  expectedEmail: string | null;
  via: "email" | "invite_link";
  /**
   * Optional hook invoked AFTER `users` and `orgs` row locks are held (strictly preserving
   * `users -> orgs -> org_memberships -> org_invitations/org_invite_links` global lock order)
   * and BEFORE inserting `org_memberships`, preventing deadlocks with concurrent `createInvitation`.
   */
  afterOrgLocked?: () => Promise<{
    orgRole: OrgRole;
    invitedBy: string | null;
    teamId: string | null;
    expectedEmail: string | null;
  }>;
}

function sortBigIntIdsAscending(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort((a, b) => {
    const left = BigInt(a);
    const right = BigInt(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

async function lockAndVerifyJoiningUserInTx(
  client: PoolClient,
  userId: string,
  targetOrgId: string,
): Promise<{
  email: string;
  emailVerified: boolean;
  org: {
    status: string;
    max_members: number;
    default_billing_enabled: boolean;
    default_member_monthly_budget: string | null;
    allowed_email_domains: string[] | null;
  };
  suspendedOldOrgIds: string[];
}> {
  // Unlocked probe of current active memberships so we lock epochs & orgs in strict ascending §3.5 order.
  const probedOld = await client.query<{ org_id: string }>(
    `SELECT org_id::text AS org_id
       FROM org_memberships
      WHERE user_id = $1::bigint AND status = 'active'
      ORDER BY org_id ASC`,
    [userId],
  );
  const probedOrgIds = sortBigIntIdsAscending([
    ...probedOld.rows.map((r) => r.org_id),
    targetOrgId,
  ]);
  await lockAuthzEpochRowsInOrder(client, [
    { scopeKind: "user", scopeId: userId },
    ...probedOrgIds.map((oid) => ({
      scopeKind: "org_membership" as const,
      scopeId: `${oid}:${userId}`,
    })),
  ]);

  const u = await client.query<{ email: string; status: string; email_verified: boolean }>(
    "SELECT email, status, email_verified FROM users WHERE id = $1::bigint FOR UPDATE",
    [userId],
  );
  if (u.rows.length === 0 || u.rows[0]!.status !== "active") {
    throw new OrgError(403, "FORBIDDEN", "account is not active");
  }
  const userEmail = u.rows[0]!.email.trim().toLowerCase();
  const emailVerified = u.rows[0]!.email_verified === true;

  // Re-read active memberships under users FOR UPDATE to capture any concurrent join before our lock.
  const activeRes = await client.query<{ org_id: string }>(
    `SELECT org_id::text AS org_id
       FROM org_memberships
      WHERE user_id = $1::bigint AND status = 'active'
      ORDER BY org_id ASC`,
    [userId],
  );
  const activeOldOrgIds = sortBigIntIdsAscending(activeRes.rows.map((r) => r.org_id));
  const probedSet = new Set(probedOrgIds);
  const newlyDiscoveredOrgIds = activeOldOrgIds.filter((oid) => !probedSet.has(oid));
  if (newlyDiscoveredOrgIds.length > 0) {
    await lockAuthzEpochRowsInOrder(
      client,
      newlyDiscoveredOrgIds.map((oid) => ({
        scopeKind: "org_membership" as const,
        scopeId: `${oid}:${userId}`,
      })),
    );
  }

  // Lock all involved orgs (old + target) in strict ascending org_id::bigint order (§2.4 #15 & §3.5).
  const allOrgIds = sortBigIntIdsAscending([...activeOldOrgIds, targetOrgId]);
  const orgsRes = await client.query<{
    id: string;
    status: string;
    max_members: number;
    default_billing_enabled: boolean;
    default_member_monthly_budget: string | null;
    allowed_email_domains: string[] | null;
  }>(
    `SELECT id::text AS id, status, max_members, default_billing_enabled,
            default_member_monthly_budget::text AS default_member_monthly_budget,
            allowed_email_domains
       FROM orgs
      WHERE id = ANY($1::bigint[])
      ORDER BY id ASC
      FOR UPDATE`,
    [allOrgIds],
  );
  const orgsById = new Map(orgsRes.rows.map((row) => [row.id, row]));

  for (const oldOrgId of activeOldOrgIds) {
    const oldOrg = orgsById.get(oldOrgId);
    if (oldOrg?.status === "active") {
      throw new OrgError(409, "ALREADY_IN_ORG", "you already belong to an organization");
    }
  }

  const targetOrg = orgsById.get(targetOrgId);
  if (!targetOrg || targetOrg.status !== "active") {
    throw new OrgError(409, "ORG_UNAVAILABLE", "organization is not accepting members");
  }

  const suspendedOldOrgIds: string[] = [];
  if (activeOldOrgIds.length > 0) {
    const suspendedRes = await client.query<{ org_id: string }>(
      `UPDATE org_memberships
          SET status = 'suspended'
        WHERE user_id = $1::bigint
          AND status = 'active'
          AND org_id = ANY($2::bigint[])
        RETURNING org_id::text AS org_id`,
      [userId, activeOldOrgIds],
    );
    suspendedOldOrgIds.push(...sortBigIntIdsAscending(suspendedRes.rows.map((r) => r.org_id)));
  }

  return { email: userEmail, emailVerified, org: targetOrg, suspendedOldOrgIds };
}

async function joinOrgWithPolicyInTx(
  client: PoolClient,
  p: JoinOrgInTxParams,
): Promise<OrgRole> {
  const {
    email: userEmail,
    emailVerified,
    org,
    suspendedOldOrgIds,
  } = await lockAndVerifyJoiningUserInTx(client, p.userId, p.orgId);

  const resolvedToken = p.afterOrgLocked
    ? await p.afterOrgLocked()
    : {
        orgRole: p.orgRole,
        invitedBy: p.invitedBy,
        teamId: p.teamId,
        expectedEmail: p.expectedEmail,
      };

  if (
    resolvedToken.expectedEmail !== null &&
    userEmail !== resolvedToken.expectedEmail.trim().toLowerCase()
  ) {
    throw new OrgError(403, "EMAIL_MISMATCH", "invitation was issued to a different email address");
  }

  const allowedDomains = org.allowed_email_domains ?? [];

  if (!isEmailDomainAllowed(userEmail, allowedDomains)) {
    throw new OrgError(
      403,
      "DOMAIN_NOT_ALLOWED",
      "your email domain is not allowed to join this organization",
    );
  }
  if (p.via === "invite_link" && allowedDomains.length > 0 && !emailVerified) {
    throw new OrgError(
      403,
      "EMAIL_NOT_VERIFIED",
      "please verify your email address before joining an organization with domain restrictions",
    );
  }

  // Reject suspended members attempting to self-reactivate or retain old privileges via any invitation
  const existingTargetMembership = await client.query<{ status: string }>(
    `SELECT status
       FROM org_memberships
      WHERE org_id = $1::bigint AND user_id = $2::bigint
      FOR UPDATE`,
    [p.orgId, p.userId],
  );
  if (existingTargetMembership.rows.length > 0) {
    if (existingTargetMembership.rows[0]!.status === "active") {
      throw new OrgError(409, "ALREADY_IN_ORG", "you already belong to this organization");
    }
    throw new OrgError(
      403,
      "MEMBER_SUSPENDED",
      "your membership in this organization is suspended; ask an organization administrator to reactivate your account",
    );
  }

  const cap = seatCap(await activeSubSeats(client, p.orgId), org.max_members);
  const active = await countActiveMembers(p.orgId, client);
  if (active >= cap) {
    throw new OrgError(
      409,
      "SEATS_FULL",
      "organization has no available seats; ask an owner to add seats",
    );
  }

  await client.query(
    `INSERT INTO org_memberships (
       org_id, user_id, org_role, status, billing_enabled, billing_delegate, monthly_org_budget, invited_by
     )
     VALUES ($1::bigint, $2::bigint, $3, 'active', $4, FALSE, $5::bigint, $6::bigint)`,
    [
      p.orgId,
      p.userId,
      resolvedToken.orgRole,
      org.default_billing_enabled,
      org.default_member_monthly_budget,
      resolvedToken.invitedBy,
    ],
  );

  // P0 §2.4 #15: bump suspended old org membership(s) with tombstone and target org membership with
  // restore in strict ascending org_id::bigint order to defeat A -> B -> A ABA replay.
  const epochOps: Array<{ orgId: string; mode: "tombstone" | "restore" }> = [
    ...suspendedOldOrgIds
      .filter((oid) => oid !== p.orgId)
      .map((oid) => ({ orgId: oid, mode: "tombstone" as const })),
    { orgId: p.orgId, mode: "restore" as const },
  ].sort((a, b) => {
    const left = BigInt(a.orgId);
    const right = BigInt(b.orgId);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const op of epochOps) {
    await bumpAuthzEpoch(
      client,
      "org_membership",
      `${op.orgId}:${p.userId}`,
      op.mode === "tombstone" ? { tombstone: true } : { restore: true },
    );
  }

  if (resolvedToken.teamId !== null) {
    const teamCheck = await client.query<{ id: string }>(
      "SELECT id::text AS id FROM org_teams WHERE id = $1::bigint AND org_id = $2::bigint",
      [resolvedToken.teamId, p.orgId],
    );
    if (teamCheck.rows.length > 0) {
      await client.query(
        `INSERT INTO org_team_members (team_id, org_id, user_id, team_role)
         VALUES ($1::bigint, $2::bigint, $3::bigint, 'member')
         ON CONFLICT (team_id, user_id) DO NOTHING`,
        [resolvedToken.teamId, p.orgId, p.userId],
      );
    }
  }

  await recordOrgAuditEvent(
    {
      orgId: p.orgId,
      actorUserId: p.userId,
      action: "member.joined",
      targetType: "member",
      targetId: p.userId,
      summary: `成员 ${userEmail} 加入组织（角色：${resolvedToken.orgRole}）`,
      metadata: {
        via: p.via,
        org_role: resolvedToken.orgRole,
        team_id: resolvedToken.teamId,
      },
    },
    client,
  );
  return resolvedToken.orgRole;
}

async function tryAcceptEmailInvitationInTx(
  client: PoolClient,
  tokenHash: string,
  userIdStr: string,
): Promise<AcceptInvitationResult | null> {
  // Unlocked lookup first so locks are acquired strictly in global order: users -> orgs -> org_invitations
  const probe = await client.query<{ id: string; org_id: string }>(
    `SELECT id::text AS id, org_id::text AS org_id
       FROM org_invitations
      WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL
      LIMIT 1`,
    [tokenHash],
  );
  if (probe.rows.length === 0) return null;
  const targetOrgId = probe.rows[0]!.org_id;
  let lockedInvId = "";

  const finalRole = await joinOrgWithPolicyInTx(client, {
    orgId: targetOrgId,
    userId: userIdStr,
    orgRole: "member",
    invitedBy: null,
    teamId: null,
    expectedEmail: null,
    via: "email",
    afterOrgLocked: async () => {
      const inv = await client.query<{
        id: string;
        email: string;
        org_role: OrgRole;
        team_id: string | null;
        invited_by: string | null;
        accepted_at: Date | string | null;
        revoked_at: Date | string | null;
        expired: boolean;
      }>(
        `SELECT id::text AS id, email, org_role,
                team_id::text AS team_id, invited_by::text AS invited_by,
                accepted_at, revoked_at,
                (expires_at <= NOW()) AS expired
           FROM org_invitations
          WHERE token_hash = $1 AND org_id = $2::bigint
          FOR UPDATE`,
        [tokenHash, targetOrgId],
      );
      if (inv.rows.length === 0) {
        throw new OrgError(404, "INVITATION_INVALID", "invitation not found, already used, or revoked");
      }
      const row = inv.rows[0]!;
      if (row.accepted_at !== null || row.revoked_at !== null) {
        throw new OrgError(404, "INVITATION_INVALID", "invitation not found, already used, or revoked");
      }
      if (row.expired) {
        throw new OrgError(410, "INVITATION_EXPIRED", "invitation has expired");
      }
      lockedInvId = row.id;
      return {
        orgRole: row.org_role,
        invitedBy: row.invited_by,
        teamId: row.team_id,
        expectedEmail: row.email,
      };
    },
  });

  await client.query("UPDATE org_invitations SET accepted_at = NOW() WHERE id = $1::bigint", [
    lockedInvId,
  ]);
  return { orgId: targetOrgId, orgRole: finalRole };
}

async function acceptInviteLinkInTx(
  client: PoolClient,
  tokenHash: string,
  userIdStr: string,
): Promise<AcceptInvitationResult> {
  // Unlocked lookup first so locks are acquired strictly in global order: users -> orgs -> org_invite_links
  const probe = await client.query<{ id: string; org_id: string }>(
    `SELECT id::text AS id, org_id::text AS org_id
       FROM org_invite_links
      WHERE token_hash = $1
      LIMIT 1`,
    [tokenHash],
  );
  if (probe.rows.length === 0) {
    throw new OrgError(404, "INVITATION_INVALID", "invitation not found, already used, or revoked");
  }
  const targetOrgId = probe.rows[0]!.org_id;
  let lockedLinkId = "";

  const finalRole = await joinOrgWithPolicyInTx(client, {
    orgId: targetOrgId,
    userId: userIdStr,
    orgRole: "member",
    invitedBy: null,
    teamId: null,
    expectedEmail: null,
    via: "invite_link",
    afterOrgLocked: async () => {
      const linkRes = await client.query<{
        id: string;
        org_role: OrgRole;
        team_id: string | null;
        max_uses: number | null;
        used_count: number;
        revoked_at: Date | string | null;
        created_by: string | null;
        expired: boolean;
      }>(
        `SELECT id::text AS id, org_role,
                team_id::text AS team_id, max_uses, used_count, revoked_at,
                created_by::text AS created_by,
                (expires_at <= NOW()) AS expired
           FROM org_invite_links
          WHERE token_hash = $1 AND org_id = $2::bigint
          FOR UPDATE`,
        [tokenHash, targetOrgId],
      );
      if (linkRes.rows.length === 0) {
        throw new OrgError(404, "INVITATION_INVALID", "invitation not found, already used, or revoked");
      }
      const link = linkRes.rows[0]!;
      if (link.revoked_at !== null) {
        throw new OrgError(404, "INVITATION_INVALID", "invite link has been revoked");
      }
      if (link.expired) {
        throw new OrgError(410, "INVITATION_EXPIRED", "invite link has expired");
      }
      if (link.max_uses !== null && link.used_count >= link.max_uses) {
        throw new OrgError(410, "INVITE_LINK_EXHAUSTED", "invite link has reached its maximum uses");
      }
      lockedLinkId = link.id;
      return {
        orgRole: link.org_role,
        invitedBy: link.created_by,
        teamId: link.team_id,
        expectedEmail: null,
      };
    },
  });

  await client.query(
    "UPDATE org_invite_links SET used_count = used_count + 1 WHERE id = $1::bigint",
    [lockedLinkId],
  );
  return { orgId: targetOrgId, orgRole: finalRole };
}

/**
 * 接受邀请(同时兼容邮件邀请 token 与 `org_invite_links` 可分享邀请链接 token)。
 */
export async function acceptInvitation(
  rawToken: string,
  userId: string | bigint,
): Promise<AcceptInvitationResult> {
  if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
    throw new OrgError(400, "VALIDATION", "token is required");
  }
  const tokenHash = hashToken(rawToken.trim());
  const userIdStr = String(userId);

  return tx(async (client) => {
    const emailAccepted = await tryAcceptEmailInvitationInTx(client, tokenHash, userIdStr);
    if (emailAccepted) return emailAccepted;
    return acceptInviteLinkInTx(client, tokenHash, userIdStr);
  });
}

/** 撤销 pending 邀请。目标不属于该 org / 已终结 → 404。 */
export async function revokeInvitation(
  orgId: string | bigint,
  invitationId: string | bigint,
): Promise<void> {
  const r = await query(
    `UPDATE org_invitations SET revoked_at = NOW()
      WHERE id = $1::bigint AND org_id = $2::bigint
        AND accepted_at IS NULL AND revoked_at IS NULL`,
    [String(invitationId), String(orgId)],
  );
  if (r.rowCount === 0) {
    throw new OrgError(404, "NOT_FOUND", "no pending invitation to revoke");
  }
}

/** 列出某 org 的邀请(含关联 team_name),派生 status。默认按创建时间倒序。 */
export async function listInvitations(orgId: string | bigint): Promise<InvitationView[]> {
  const r = await query<InvitationRow>(
    `SELECT i.id::text AS id,
            i.org_id::text AS org_id,
            i.email,
            i.org_role,
            i.team_id::text AS team_id,
            t.name AS team_name,
            i.invited_by::text AS invited_by,
            i.expires_at,
            i.accepted_at,
            i.revoked_at,
            i.created_at
       FROM org_invitations i
       LEFT JOIN org_teams t ON t.id = i.team_id AND t.org_id = i.org_id
      WHERE i.org_id = $1::bigint
      ORDER BY i.created_at DESC`,
    [String(orgId)],
  );
  const now = Date.now();
  return r.rows.map((row) => {
    let status: InvitationStatus;
    if (row.accepted_at) status = "accepted";
    else if (row.revoked_at) status = "revoked";
    else if (new Date(row.expires_at).getTime() <= now) status = "expired";
    else status = "pending";
    return { ...row, status };
  });
}
