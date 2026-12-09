/**
 * OCV5-1176: 可分享组织邀请链接 (`org_invite_links`) 与邀请预览 (`previewOrgInvitation`) 数据层。
 *
 *   - createOrgInviteLink  : 生成 32B 明文 token(仅当次返回),存 sha256 hash 与 8 字符 token_prefix
 *   - listOrgInviteLinks   : 查询某 org 邀请链接列表并派生 active|revoked|expired|exhausted 状态
 *   - revokeOrgInviteLink  : 撤销某 org 下的邀请链接(`WHERE id = $1 AND org_id = $2` 防跨租户 IDOR)
 *   - previewOrgInvitation : 不消耗 token 预览邮件邀请或邀请链接卡片信息
 */

import { createHash, randomBytes } from "node:crypto";
import { query, tx } from "../db/queries.js";
import { recordOrgAuditEvent } from "./orgAudit.js";
import {
  OrgError,
  isEmailDomainAllowed,
  maskDirectoryEmail,
  type OrgAvatarColor,
  type OrgRole,
} from "./types.js";

export type OrgInviteLinkStatus = "active" | "revoked" | "expired" | "exhausted";

export interface OrgInviteLinkView {
  id: string;
  label: string;
  token_prefix: string;
  org_role: Exclude<OrgRole, "owner">;
  team_id: string | null;
  team_name: string | null;
  max_uses: number | null;
  used_count: number;
  status: OrgInviteLinkStatus;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  invite_url?: string;
  raw_token?: string;
}

export interface OrgInvitationPreviewView {
  valid: boolean;
  kind: "email" | "link";
  org_name: string;
  org_description: string;
  avatar_color: OrgAvatarColor;
  org_role: Exclude<OrgRole, "owner">;
  team_name: string | null;
  expires_at: string;
  email_hint: string | null;
  allowed_email_domains: string[];
}

export function hashInviteToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function toIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

interface RawInviteLinkRow {
  id: string;
  label: string;
  token_prefix: string;
  org_role: Exclude<OrgRole, "owner">;
  team_id: string | null;
  team_name: string | null;
  max_uses: number | null;
  used_count: number;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  created_at: Date | string;
}

function deriveInviteLinkStatus(row: RawInviteLinkRow, nowMs: number): OrgInviteLinkStatus {
  if (row.revoked_at !== null) return "revoked";
  if (new Date(row.expires_at).getTime() <= nowMs) return "expired";
  if (row.max_uses !== null && row.used_count >= row.max_uses) return "exhausted";
  return "active";
}

function toInviteLinkView(row: RawInviteLinkRow, nowMs: number): OrgInviteLinkView {
  return {
    id: row.id,
    label: row.label,
    token_prefix: row.token_prefix,
    org_role: row.org_role,
    team_id: row.team_id,
    team_name: row.team_name,
    max_uses: row.max_uses,
    used_count: row.used_count,
    status: deriveInviteLinkStatus(row, nowMs),
    expires_at: toIso(row.expires_at),
    revoked_at: row.revoked_at ? toIso(row.revoked_at) : null,
    created_at: toIso(row.created_at),
  };
}

export interface CreateOrgInviteLinkInput {
  orgId: string | bigint;
  createdBy: string | bigint;
  callerRole: OrgRole;
  label?: string;
  orgRole?: Exclude<OrgRole, "owner">;
  teamId?: string | bigint | null;
  maxUses?: number | null;
  expiresInDays?: number;
  baseUrl?: string;
}

function normalizeCreateInviteLinkInput(input: CreateOrgInviteLinkInput) {
  const label = (input.label ?? "").trim();
  if (label.length > 100) {
    throw new OrgError(400, "VALIDATION", "invite link label must be at most 100 characters");
  }
  const orgRole = input.orgRole ?? "member";
  if (orgRole !== "admin" && orgRole !== "member") {
    throw new OrgError(400, "VALIDATION", "org_role must be admin or member");
  }
  if (orgRole === "admin" && input.callerRole !== "owner") {
    throw new OrgError(403, "FORBIDDEN", "only the organization owner can create admin invite links");
  }
  const expiresInDays = input.expiresInDays ?? 7;
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 30) {
    throw new OrgError(400, "VALIDATION", "expires_in_days must be an integer between 1 and 30");
  }
  const maxUses = input.maxUses === undefined ? null : input.maxUses;
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses <= 0)) {
    throw new OrgError(400, "VALIDATION", "max_uses must be a positive integer or null");
  }
  const teamId =
    input.teamId != null && String(input.teamId).trim() !== "" ? String(input.teamId) : null;
  return {
    orgId: String(input.orgId),
    createdBy: String(input.createdBy),
    label,
    orgRole,
    expiresInDays,
    maxUses,
    teamId,
  };
}

/**
 * 创建可分享邀请链接:仅 owner 可建 `admin` 角色链接。明文 `raw_token` 与 `invite_url` 只在本次返回。
 */
export async function createOrgInviteLink(
  input: CreateOrgInviteLinkInput,
): Promise<OrgInviteLinkView> {
  const norm = normalizeCreateInviteLinkInput(input);
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = hashInviteToken(rawToken);
  const tokenPrefix = rawToken.slice(0, 8);
  const expiresAt = new Date(Date.now() + norm.expiresInDays * 24 * 60 * 60 * 1000);
  const cleanBase = (input.baseUrl ?? "").replace(/\/$/, "");
  const inviteUrl = `${cleanBase}/org?orgInvite=${encodeURIComponent(rawToken)}`;

  return tx(async (client) => {
    let teamName: string | null = null;
    if (norm.teamId !== null) {
      const t = await client.query<{ id: string; name: string }>(
        "SELECT id::text AS id, name FROM org_teams WHERE id = $1::bigint AND org_id = $2::bigint",
        [norm.teamId, norm.orgId],
      );
      if (t.rows.length === 0) {
        throw new OrgError(404, "TEAM_NOT_FOUND", "team not found in this organization");
      }
      teamName = t.rows[0]!.name;
    }

    const r = await client.query<{ id: string; created_at: Date | string }>(
      `INSERT INTO org_invite_links (
         org_id, token_hash, token_prefix, label, org_role, team_id, max_uses, expires_at, created_by
       )
       VALUES ($1::bigint, $2, $3, $4, $5, $6::bigint, $7, $8::timestamptz, $9::bigint)
       RETURNING id::text AS id, created_at`,
      [
        norm.orgId,
        tokenHash,
        tokenPrefix,
        norm.label,
        norm.orgRole,
        norm.teamId,
        norm.maxUses,
        expiresAt.toISOString(),
        norm.createdBy,
      ],
    );
    const created = r.rows[0]!;

    await recordOrgAuditEvent(
      {
        orgId: norm.orgId,
        actorUserId: norm.createdBy,
        action: "invite_link.created",
        targetType: "invite_link",
        targetId: created.id,
        summary: `创建邀请链接${norm.label ? `「${norm.label}」` : ` (${tokenPrefix}…)`}`,
        metadata: {
          token_prefix: tokenPrefix,
          org_role: norm.orgRole,
          team_id: norm.teamId,
          max_uses: norm.maxUses,
          expires_in_days: norm.expiresInDays,
        },
      },
      client,
    );

    return {
      id: created.id,
      label: norm.label,
      token_prefix: tokenPrefix,
      org_role: norm.orgRole,
      team_id: norm.teamId,
      team_name: teamName,
      max_uses: norm.maxUses,
      used_count: 0,
      status: "active",
      expires_at: expiresAt.toISOString(),
      revoked_at: null,
      created_at: toIso(created.created_at),
      invite_url: inviteUrl,
      raw_token: rawToken,
    };
  });
}

/**
 * 列出某 org 的全部邀请链接(按创建时间倒序,不含明文 token)。
 */
export async function listOrgInviteLinks(orgId: string | bigint): Promise<OrgInviteLinkView[]> {
  const r = await query<RawInviteLinkRow>(
    `SELECT l.id::text AS id,
            l.label,
            l.token_prefix,
            l.org_role,
            l.team_id::text AS team_id,
            t.name AS team_name,
            l.max_uses,
            l.used_count,
            l.expires_at,
            l.revoked_at,
            l.created_at
       FROM org_invite_links l
       LEFT JOIN org_teams t ON t.id = l.team_id AND t.org_id = l.org_id
      WHERE l.org_id = $1::bigint
      ORDER BY l.created_at DESC, l.id DESC`,
    [String(orgId)],
  );
  const nowMs = Date.now();
  return r.rows.map((row) => toInviteLinkView(row, nowMs));
}

/**
 * 撤销某 org 下的邀请链接(`WHERE id = $1 AND org_id = $2` 防跨租户 IDOR)。
 */
export async function revokeOrgInviteLink(
  orgId: string | bigint,
  linkId: string | bigint,
  actorUserId: string | bigint,
): Promise<void> {
  const orgIdStr = String(orgId);
  const linkIdStr = String(linkId);

  await tx(async (client) => {
    const r = await client.query<{ id: string; label: string; token_prefix: string }>(
      `UPDATE org_invite_links
          SET revoked_at = NOW()
        WHERE id = $1::bigint
          AND org_id = $2::bigint
          AND revoked_at IS NULL
        RETURNING id::text AS id, label, token_prefix`,
      [linkIdStr, orgIdStr],
    );
    if (r.rows.length === 0) {
      throw new OrgError(404, "NOT_FOUND", "invite link not found or already revoked");
    }
    const row = r.rows[0]!;
    await recordOrgAuditEvent(
      {
        orgId: orgIdStr,
        actorUserId: String(actorUserId),
        action: "invite_link.revoked",
        targetType: "invite_link",
        targetId: linkIdStr,
        summary: `撤销邀请链接${row.label ? `「${row.label}」` : ` (${row.token_prefix}…)`}`,
        metadata: { token_prefix: row.token_prefix },
      },
      client,
    );
  });
}

async function previewEmailInvitationByHash(
  tokenHash: string,
): Promise<OrgInvitationPreviewView | null> {
  const emailRes = await query<{
    email: string;
    org_role: Exclude<OrgRole, "owner">;
    expires_at: Date | string;
    accepted_at: Date | string | null;
    revoked_at: Date | string | null;
    expired: boolean;
    org_name: string;
    org_description: string;
    org_status: string;
    avatar_color: OrgAvatarColor;
    allowed_email_domains: string[];
    team_name: string | null;
  }>(
    `SELECT i.email, i.org_role, i.expires_at, i.accepted_at, i.revoked_at,
            (i.expires_at <= NOW()) AS expired,
            o.name AS org_name, o.description AS org_description, o.status AS org_status,
            o.avatar_color, o.allowed_email_domains, t.name AS team_name
       FROM org_invitations i
       JOIN orgs o ON o.id = i.org_id
       LEFT JOIN org_teams t ON t.id = i.team_id AND t.org_id = i.org_id
      WHERE i.token_hash = $1
      LIMIT 1`,
    [tokenHash],
  );
  if (emailRes.rows.length === 0) return null;
  const row = emailRes.rows[0]!;
  if (row.accepted_at !== null || row.revoked_at !== null || row.org_status !== "active") {
    throw new OrgError(404, "INVITATION_INVALID", "invitation not found, already used, or revoked");
  }
  if (row.expired) {
    throw new OrgError(410, "INVITATION_EXPIRED", "invitation has expired");
  }
  if (!isEmailDomainAllowed(row.email, row.allowed_email_domains ?? [])) {
    throw new OrgError(
      403,
      "DOMAIN_NOT_ALLOWED",
      "invitation email domain is no longer allowed by organization policy",
    );
  }
  return {
    valid: true,
    kind: "email",
    org_name: row.org_name,
    org_description: row.org_description,
    avatar_color: row.avatar_color,
    org_role: row.org_role,
    team_name: row.team_name,
    expires_at: toIso(row.expires_at),
    email_hint: maskDirectoryEmail(row.email),
    allowed_email_domains: row.allowed_email_domains ?? [],
  };
}

async function previewInviteLinkByHash(tokenHash: string): Promise<OrgInvitationPreviewView> {
  const linkRes = await query<{
    org_role: Exclude<OrgRole, "owner">;
    max_uses: number | null;
    used_count: number;
    expires_at: Date | string;
    revoked_at: Date | string | null;
    expired: boolean;
    org_name: string;
    org_description: string;
    org_status: string;
    avatar_color: OrgAvatarColor;
    allowed_email_domains: string[];
    team_name: string | null;
  }>(
    `SELECT l.org_role, l.max_uses, l.used_count, l.expires_at, l.revoked_at,
            (l.expires_at <= NOW()) AS expired,
            o.name AS org_name, o.description AS org_description, o.status AS org_status,
            o.avatar_color, o.allowed_email_domains, t.name AS team_name
       FROM org_invite_links l
       JOIN orgs o ON o.id = l.org_id
       LEFT JOIN org_teams t ON t.id = l.team_id AND t.org_id = l.org_id
      WHERE l.token_hash = $1
      LIMIT 1`,
    [tokenHash],
  );
  if (linkRes.rows.length === 0) {
    throw new OrgError(404, "INVITATION_INVALID", "invitation not found");
  }
  const link = linkRes.rows[0]!;
  if (link.revoked_at !== null || link.org_status !== "active") {
    throw new OrgError(404, "INVITATION_INVALID", "invite link is invalid or revoked");
  }
  if (link.expired) {
    throw new OrgError(410, "INVITATION_EXPIRED", "invite link has expired");
  }
  if (link.max_uses !== null && link.used_count >= link.max_uses) {
    throw new OrgError(410, "INVITE_LINK_EXHAUSTED", "invite link has reached its maximum uses");
  }
  return {
    valid: true,
    kind: "link",
    org_name: link.org_name,
    org_description: link.org_description,
    avatar_color: link.avatar_color,
    org_role: link.org_role,
    team_name: link.team_name,
    expires_at: toIso(link.expires_at),
    email_hint: null,
    allowed_email_domains: link.allowed_email_domains ?? [],
  };
}

/**
 * GET /api/org/invitations/preview?token=...
 * 不消耗 token,支持邮件邀请 (`org_invitations`) 与可分享邀请链接 (`org_invite_links`) 预览。
 */
export async function previewOrgInvitation(rawToken: string): Promise<OrgInvitationPreviewView> {
  if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
    throw new OrgError(400, "VALIDATION", "token is required");
  }
  const tokenHash = hashInviteToken(rawToken.trim());
  const emailPreview = await previewEmailInvitationByHash(tokenHash);
  if (emailPreview) return emailPreview;
  return previewInviteLinkByHash(tokenHash);
}
