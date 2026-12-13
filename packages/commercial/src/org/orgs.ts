/**
 * 企业版(P3.1 / OCV5-1176)org 主表数据层。
 *
 * 职责:orgs 行的 CRUD 原语 + 单 org 概要聚合 + 组织治理配置更新。
 *   - createOrg         : 在调用方事务内原子建 org + owner membership(owner 唯一权威)
 *   - getOrgById        : 单行点查
 *   - getOrgSummary     : GET /api/org 概要(org + 活跃成员数 + 团队数 + 调用者 my_membership)
 *   - updateOrg         : 超管面受控字段更新(name/status/max_members)
 *   - updateOrgSettings : 组织工作台治理配置更新(slug/描述/配色/默认预算与结算/域名白名单/通讯录/低余额阈值)
 */

import type { PoolClient } from "pg";
import {
  bumpAuthzEpoch,
  ensureAuthzEpochRow,
  lockAuthzEpochRowsInOrder,
  recordRevokedActionScope,
} from "../auth/revocationEpochs.js";
import { query, tx, type QueryRunner } from "../db/queries.js";
import { getPool } from "../db/index.js";
import { sumMemberOrgMonthSpend } from "./orgBilling.js";
import { recordOrgAuditEvent } from "./orgAudit.js";
import {
  OrgError,
  isOrgAvatarColor,
  normalizeAllowedEmailDomains,
  type OrgAvatarColor,
  type OrgMemberTeamBadge,
  type OrgRole,
  type OrgStatus,
  type OrgTeamRole,
} from "./types.js";

const ORG_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])$/;

export interface OrgRow {
  id: string;
  name: string;
  status: OrgStatus;
  credits: string; // BIGINT cents → ::text
  max_members: number;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  slug?: string | null;
  description?: string;
  avatar_color?: OrgAvatarColor;
  default_member_monthly_budget?: string | null;
  default_billing_enabled?: boolean;
  allowed_email_domains?: string[];
  allow_member_directory?: boolean;
  low_balance_threshold?: string;
  settings_version?: string;
}

export interface OrgDetailRow extends OrgRow {
  slug: string | null;
  description: string;
  avatar_color: OrgAvatarColor;
  default_member_monthly_budget: string | null;
  default_billing_enabled: boolean;
  allowed_email_domains: string[];
  allow_member_directory: boolean;
  low_balance_threshold: string;
  settings_version?: string;
}

export interface OrgMyMembershipView {
  org_role: OrgRole;
  billing_enabled: boolean;
  billing_delegate: boolean;
  monthly_org_budget: string | null;
  month_org_spent: string;
  joined_at: string;
  teams: OrgMemberTeamBadge[];
}

export interface OrgSummary extends OrgDetailRow {
  member_count: number;
  team_count: number;
  my_membership?: OrgMyMembershipView;
}

export interface CreateOrgInput {
  name: string;
  /** 该 org 的 owner(写入 owner membership)。 */
  ownerUserId: string | bigint;
  /** 审计:创建操作者(admin id)。orgs.created_by,仅审计。 */
  createdBy?: string | bigint | null;
  /** 席位上限,默认 100。 */
  maxMembers?: number;
}

/**
 * 原子建 org + owner membership。**必须在调用方事务内执行**(传入 client),
 * 以便与 admin_audit 等写操作同一事务提交/回滚。
 */
export async function createOrg(input: CreateOrgInput, client: PoolClient): Promise<OrgDetailRow> {
  const name = input.name.trim();
  if (name.length === 0 || name.length > 200) {
    throw new OrgError(400, "VALIDATION", "org name must be 1..200 chars");
  }
  const maxMembers = input.maxMembers ?? 100;
  if (!Number.isInteger(maxMembers) || maxMembers <= 0) {
    throw new OrgError(400, "VALIDATION", "max_members must be a positive integer");
  }

  const orgRes = await client.query<OrgDetailRow>(
    `INSERT INTO orgs (name, max_members, created_by)
     VALUES ($1, $2, $3::bigint)
     RETURNING id::text AS id, name, status, credits::text AS credits,
               max_members, created_by::text AS created_by, created_at, updated_at,
               slug, description, avatar_color,
               default_member_monthly_budget::text AS default_member_monthly_budget,
               default_billing_enabled, allowed_email_domains, allow_member_directory,
               low_balance_threshold::text AS low_balance_threshold`,
    [name, maxMembers, input.createdBy != null ? String(input.createdBy) : null],
  );
  const org = orgRes.rows[0]!;

  const ownerUserIdStr = String(input.ownerUserId);
  await client.query(
    `INSERT INTO org_memberships (org_id, user_id, org_role, status, billing_enabled)
     VALUES ($1::bigint, $2::bigint, 'owner', 'active', TRUE)`,
    [org.id, ownerUserIdStr],
  );

  await ensureAuthzEpochRow(client, "org", org.id);
  await bumpAuthzEpoch(client, "org_membership", `${org.id}:${ownerUserIdStr}`, {
    restore: true,
  });

  return org;
}

export async function getOrgById(
  orgId: string | bigint,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<OrgDetailRow | null> {
  const r = await query<OrgDetailRow>(
    `SELECT id::text AS id, name, status, credits::text AS credits,
            max_members, created_by::text AS created_by, created_at, updated_at,
            slug, description, avatar_color,
            default_member_monthly_budget::text AS default_member_monthly_budget,
            default_billing_enabled, allowed_email_domains, allow_member_directory,
            low_balance_threshold::text AS low_balance_threshold,
            settings_version::text AS settings_version
       FROM orgs
      WHERE id = $1::bigint`,
    [String(orgId)],
    runner,
  );
  return r.rows[0] ?? null;
}

async function fetchMyMembership(
  orgId: string,
  callerUserId: string,
  runner: QueryRunner,
): Promise<OrgMyMembershipView | undefined> {
  const mRes = await query<{
    org_role: OrgRole;
    billing_enabled: boolean;
    billing_delegate: boolean;
    monthly_org_budget: string | null;
    joined_at: Date | string;
  }>(
    `SELECT org_role, billing_enabled, billing_delegate,
            monthly_org_budget::text AS monthly_org_budget, joined_at
       FROM org_memberships
      WHERE org_id = $1::bigint AND user_id = $2::bigint
      LIMIT 1`,
    [orgId, callerUserId],
    runner,
  );
  const spent = await sumMemberOrgMonthSpend(runner, orgId, callerUserId);
  const teamsRes = await query<{
    id: string;
    name: string;
    slug: string;
    color: OrgAvatarColor;
    team_role: OrgTeamRole;
  }>(
    `SELECT t.id::text AS id, t.name, t.slug, t.color, tm.team_role
       FROM org_team_members tm
       JOIN org_teams t ON t.id = tm.team_id AND t.org_id = tm.org_id
      WHERE tm.org_id = $1::bigint AND tm.user_id = $2::bigint
      ORDER BY CASE tm.team_role WHEN 'lead' THEN 0 ELSE 1 END, t.name ASC, t.id ASC`,
    [orgId, callerUserId],
    runner,
  );

  const m = mRes.rows[0];
  if (!m) return undefined;
  return {
    org_role: m.org_role,
    billing_enabled: m.billing_enabled,
    billing_delegate: m.org_role === "owner" || m.billing_delegate,
    monthly_org_budget: m.monthly_org_budget,
    month_org_spent: spent.toString(),
    joined_at: m.joined_at instanceof Date ? m.joined_at.toISOString() : String(m.joined_at),
    teams: teamsRes.rows,
  };
}

/** GET /api/org 概要:org 行 + 活跃成员数 + 团队数 + 可选调用者 my_membership。 */
export async function getOrgSummary(
  orgId: string | bigint,
  callerUserId?: string | bigint,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<OrgSummary | null> {
  const orgIdStr = String(orgId);
  const r = await query<OrgDetailRow & { member_count: string; team_count: string }>(
    `SELECT o.id::text AS id, o.name, o.status, o.credits::text AS credits,
            o.max_members, o.created_by::text AS created_by, o.created_at, o.updated_at,
            o.slug, o.description, o.avatar_color,
            o.default_member_monthly_budget::text AS default_member_monthly_budget,
            o.default_billing_enabled, o.allowed_email_domains, o.allow_member_directory,
            o.low_balance_threshold::text AS low_balance_threshold,
            o.settings_version::text AS settings_version,
            (SELECT COUNT(*) FROM org_memberships m
              WHERE m.org_id = o.id AND m.status = 'active')::text AS member_count,
            (SELECT COUNT(*) FROM org_teams t
              WHERE t.org_id = o.id)::text AS team_count
       FROM orgs o
      WHERE o.id = $1::bigint`,
    [orgIdStr],
    runner,
  );
  const row = r.rows[0];
  if (!row) return null;
  const { member_count, team_count, ...org } = row;
  const myMembership =
    callerUserId !== undefined
      ? await fetchMyMembership(orgIdStr, String(callerUserId), runner)
      : undefined;

  return {
    ...org,
    allowed_email_domains: org.allowed_email_domains ?? [],
    member_count: Number(member_count),
    team_count: Number(team_count),
    ...(myMembership ? { my_membership: myMembership } : {}),
  };
}

export interface UpdateOrgPatch {
  name?: string;
  status?: OrgStatus;
  maxMembers?: number;
}

/**
 * 受控更新 org 的 name/status/max_members。**在调用方事务内执行**(与 audit 同事务)。
 */
export async function updateOrg(
  orgId: string | bigint,
  patch: UpdateOrgPatch,
  client: PoolClient,
  opts?: { actorId?: string | bigint | null },
): Promise<OrgDetailRow> {
  const orgIdStr = String(orgId);
  if (patch.status !== undefined) {
    // §3.5 global lock order: authz_revocation_epochs -> orgs -> org_memberships
    await lockAuthzEpochRowsInOrder(client, [{ scopeKind: "org", scopeId: orgIdStr }]);
  }
  const cur = await client.query<OrgDetailRow>(
    `SELECT id::text AS id, name, status, credits::text AS credits,
            max_members, created_by::text AS created_by, created_at, updated_at,
            slug, description, avatar_color,
            default_member_monthly_budget::text AS default_member_monthly_budget,
            default_billing_enabled, allowed_email_domains, allow_member_directory,
            low_balance_threshold::text AS low_balance_threshold
       FROM orgs
      WHERE id = $1::bigint
      FOR UPDATE`,
    [orgIdStr],
  );
  if (cur.rows.length === 0) throw new OrgError(404, "NOT_FOUND", "org not found");
  const existing = cur.rows[0]!;

  let nextName = existing.name;
  if (patch.name !== undefined) {
    nextName = patch.name.trim();
    if (nextName.length === 0 || nextName.length > 200) {
      throw new OrgError(400, "VALIDATION", "org name must be 1..200 chars");
    }
  }

  let nextStatus = existing.status;
  if (patch.status !== undefined) {
    if (!["active", "suspended", "deleting", "deleted"].includes(patch.status)) {
      throw new OrgError(400, "VALIDATION", "invalid org status");
    }
    nextStatus = patch.status;
  }

  let nextMaxMembers = existing.max_members;
  if (patch.maxMembers !== undefined) {
    if (!Number.isInteger(patch.maxMembers) || patch.maxMembers <= 0) {
      throw new OrgError(400, "VALIDATION", "max_members must be a positive integer");
    }
    const activeCount = await client.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM org_memberships WHERE org_id = $1::bigint AND status = 'active'`,
      [orgIdStr],
    );
    if (patch.maxMembers < Number(activeCount.rows[0]!.n)) {
      throw new OrgError(
        400,
        "SEAT_BELOW_ACTIVE",
        `max_members (${patch.maxMembers}) below current active member count (${activeCount.rows[0]!.n})`,
      );
    }
    nextMaxMembers = patch.maxMembers;
  }

  if (patch.name === undefined && patch.status === undefined && patch.maxMembers === undefined) {
    return existing;
  }

  const r = await client.query<OrgDetailRow>(
    `UPDATE orgs
        SET name = $1,
            status = $2,
            max_members = $3,
            updated_at = NOW()
      WHERE id = $4::bigint
      RETURNING id::text AS id, name, status, credits::text AS credits,
                max_members, created_by::text AS created_by, created_at, updated_at,
                slug, description, avatar_color,
                default_member_monthly_budget::text AS default_member_monthly_budget,
                default_billing_enabled, allowed_email_domains, allow_member_directory,
                low_balance_threshold::text AS low_balance_threshold,
                settings_version::text AS settings_version`,
    [nextName, nextStatus, nextMaxMembers, orgIdStr],
  );

  if (patch.status === "deleted") {
    await client.query(
      `UPDATE org_memberships SET status = 'suspended'
        WHERE org_id = $1::bigint AND status = 'active'`,
      [orgIdStr],
    );
  }

  // P0 §2.4 #11: only bump org epoch when status actually changes (name/maxMembers edits do not revoke).
  if (existing.status !== nextStatus) {
    if (nextStatus === "deleted") {
      await bumpAuthzEpoch(client, "org", orgIdStr, { tombstone: true });
      const rawActorId = opts?.actorId != null ? String(opts.actorId) : null;
      await recordRevokedActionScope(client, {
        scopeKey: `org:${orgIdStr}`,
        reason: "org_deleted",
        actorId: rawActorId !== null && /^[0-9]{1,19}$/.test(rawActorId) ? rawActorId : null,
      });
    } else if (existing.status === "deleted") {
      await bumpAuthzEpoch(client, "org", orgIdStr, { restore: true });
    } else {
      await bumpAuthzEpoch(client, "org", orgIdStr);
    }
  }
  return r.rows[0]!;
}

export interface OrgSettingsPatchInput {
  name?: string;
  slug?: string | null;
  description?: string;
  avatar_color?: OrgAvatarColor;
  default_member_monthly_budget?: bigint | null;
  default_billing_enabled?: boolean;
  allowed_email_domains?: string[];
  allow_member_directory?: boolean;
  low_balance_threshold?: bigint;
  expected_settings_version?: bigint;
  if_unmodified_since?: string;
}

function normalizeOrgSlug(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (!ORG_SLUG_RE.test(trimmed)) {
    throw new OrgError(
      400,
      "VALIDATION",
      "slug must be 3..48 lowercase alphanumeric or hyphen chars",
    );
  }
  return trimmed;
}

interface ResolvedOrgSettingsValues {
  changedFields: string[];
  normalizedSlug: string | null | undefined;
  name: string;
  slug: string | null;
  description: string;
  avatarColor: OrgAvatarColor;
  defaultBudget: string | null;
  defaultBillingEnabled: boolean;
  allowedDomains: string[];
  allowDirectory: boolean;
  lowBalanceThreshold: string;
}

function resolveOrgProfileFields(
  patch: OrgSettingsPatchInput,
  current: OrgDetailRow,
  changedFields: string[],
): {
  normalizedSlug: string | null | undefined;
  name: string;
  slug: string | null;
  description: string;
  avatarColor: OrgAvatarColor;
} {
  let name = current.name;
  if (patch.name !== undefined) {
    name = patch.name.trim();
    if (name.length === 0 || name.length > 200) {
      throw new OrgError(400, "VALIDATION", "org name must be 1..200 chars");
    }
    if (name !== current.name) changedFields.push("name");
  }

  let normalizedSlug: string | null | undefined;
  let slug = current.slug;
  if (patch.slug !== undefined) {
    normalizedSlug = normalizeOrgSlug(patch.slug);
    slug = normalizedSlug;
    if (slug !== current.slug) changedFields.push("slug");
  }

  let description = current.description;
  if (patch.description !== undefined) {
    description = patch.description.trim();
    if (description.length > 500) {
      throw new OrgError(400, "VALIDATION", "description must be at most 500 chars");
    }
    if (description !== current.description) changedFields.push("description");
  }

  let avatarColor = current.avatar_color;
  if (patch.avatar_color !== undefined) {
    if (!isOrgAvatarColor(patch.avatar_color)) {
      throw new OrgError(400, "VALIDATION", "invalid avatar_color");
    }
    avatarColor = patch.avatar_color;
    if (avatarColor !== current.avatar_color) changedFields.push("avatar_color");
  }
  return { normalizedSlug, name, slug, description, avatarColor };
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function resolveOrgSettingsValues(
  patch: OrgSettingsPatchInput,
  current: OrgDetailRow,
  actorRole: OrgRole,
): ResolvedOrgSettingsValues {
  const changedFields: string[] = [];
  const profile = resolveOrgProfileFields(patch, current, changedFields);

  let defaultBudget = current.default_member_monthly_budget;
  if (patch.default_member_monthly_budget !== undefined) {
    const b = patch.default_member_monthly_budget;
    if (b !== null && b <= 0n) {
      throw new OrgError(400, "VALIDATION", "default_member_monthly_budget must be > 0 or null");
    }
    defaultBudget = b === null ? null : b.toString();
    if (defaultBudget !== current.default_member_monthly_budget) {
      changedFields.push("default_member_monthly_budget");
    }
  }

  let defaultBillingEnabled = current.default_billing_enabled;
  if (patch.default_billing_enabled !== undefined) {
    if (patch.default_billing_enabled !== current.default_billing_enabled && actorRole !== "owner") {
      throw new OrgError(
        403,
        "FORBIDDEN",
        "only the organization owner can change default_billing_enabled",
      );
    }
    defaultBillingEnabled = patch.default_billing_enabled;
    if (defaultBillingEnabled !== current.default_billing_enabled) {
      changedFields.push("default_billing_enabled");
    }
  }

  let allowedDomains = current.allowed_email_domains ?? [];
  if (patch.allowed_email_domains !== undefined) {
    const nextDomains = normalizeAllowedEmailDomains(patch.allowed_email_domains);
    if (!sameStringList(nextDomains, allowedDomains)) {
      changedFields.push("allowed_email_domains");
    }
    allowedDomains = nextDomains;
  }

  let allowDirectory = current.allow_member_directory;
  if (patch.allow_member_directory !== undefined) {
    allowDirectory = patch.allow_member_directory;
    if (allowDirectory !== current.allow_member_directory) {
      changedFields.push("allow_member_directory");
    }
  }

  let lowBalanceThreshold = current.low_balance_threshold;
  if (patch.low_balance_threshold !== undefined) {
    if (patch.low_balance_threshold < 0n) {
      throw new OrgError(400, "VALIDATION", "low_balance_threshold must be >= 0");
    }
    lowBalanceThreshold = patch.low_balance_threshold.toString();
    if (lowBalanceThreshold !== current.low_balance_threshold) {
      changedFields.push("low_balance_threshold");
    }
  }

  return {
    changedFields,
    ...profile,
    defaultBudget,
    defaultBillingEnabled,
    allowedDomains,
    allowDirectory,
    lowBalanceThreshold,
  };
}

/**
 * PATCH /api/org/settings:校验唯一 slug / 域名白名单 / owner 专属结算策略,同事务写审计日志。
 */
export async function updateOrgSettings(
  orgId: string | bigint,
  patch: OrgSettingsPatchInput,
  actor: { userId: string | bigint; role: OrgRole },
): Promise<OrgSummary> {
  const orgIdStr = String(orgId);
  const actorUserId = String(actor.userId);

  return tx(async (client) => {
    const cur = await client.query<OrgDetailRow>(
      `SELECT id::text AS id, name, status, credits::text AS credits,
              max_members, created_by::text AS created_by, created_at, updated_at,
              slug, description, avatar_color,
              default_member_monthly_budget::text AS default_member_monthly_budget,
              default_billing_enabled, allowed_email_domains, allow_member_directory,
              low_balance_threshold::text AS low_balance_threshold,
              settings_version::text AS settings_version
         FROM orgs
        WHERE id = $1::bigint
        FOR UPDATE`,
      [orgIdStr],
    );
    if (cur.rows.length === 0) {
      throw new OrgError(404, "NOT_FOUND", "org not found");
    }
    const currentRow = cur.rows[0]!;
    if (patch.expected_settings_version !== undefined) {
      const currentVer = BigInt(currentRow.settings_version ?? "1");
      if (patch.expected_settings_version !== currentVer) {
        throw new OrgError(
          409,
          "SETTINGS_CONFLICT",
          "organization settings were modified by another administrator; please refresh and retry",
        );
      }
    }
    if (patch.if_unmodified_since !== undefined) {
      const expectedMs = Date.parse(patch.if_unmodified_since);
      if (Number.isNaN(expectedMs)) {
        throw new OrgError(400, "VALIDATION", "if_unmodified_since must be a valid ISO timestamp");
      }
      const currentMs =
        currentRow.updated_at instanceof Date
          ? currentRow.updated_at.getTime()
          : Date.parse(String(currentRow.updated_at));
      if (expectedMs !== currentMs) {
        throw new OrgError(
          409,
          "SETTINGS_CONFLICT",
          "organization settings were modified by another administrator; please refresh and retry",
        );
      }
    }
    const resolved = resolveOrgSettingsValues(patch, currentRow, actor.role);

    if (resolved.normalizedSlug !== undefined && resolved.normalizedSlug !== null) {
      const taken = await client.query<{ id: string }>(
        `SELECT id::text AS id FROM orgs
          WHERE lower(slug) = lower($1) AND id <> $2::bigint AND status != 'deleted'
          LIMIT 1`,
        [resolved.normalizedSlug, orgIdStr],
      );
      if (taken.rows.length > 0) {
        throw new OrgError(409, "SLUG_TAKEN", "organization slug is already taken");
      }
    }

    if (resolved.changedFields.length > 0) {
      let resetLowBalanceNotified = false;
      if (resolved.changedFields.includes("low_balance_threshold")) {
        const oldThreshold = BigInt(currentRow.low_balance_threshold);
        const newThreshold = BigInt(resolved.lowBalanceThreshold);
        if (newThreshold === 0n || oldThreshold === 0n || newThreshold > oldThreshold) {
          // 关闭预警 / 从 0 重新开启 / 调高阈值 → 清去重戳以便按新阈值重新评估
          resetLowBalanceNotified = true;
        } else {
          // 调低正阈值时:若当前总可用余额已 >= 新阈值,清去重戳以便后续再次跌破新阈值时重新预警;
          // 若当前仍低于新阈值且此前已发过预警,则保留原戳避免重复打扰。
          const subRes = await client.query<{ period_credits: string }>(
            `SELECT COALESCE(SUM(period_credits), 0)::text AS period_credits
               FROM org_subscriptions
              WHERE org_id = $1::bigint AND status = 'active' AND period_end > NOW()`,
            [orgIdStr],
          );
          const spendable =
            BigInt(currentRow.credits) + BigInt(subRes.rows[0]?.period_credits ?? "0");
          resetLowBalanceNotified = spendable >= newThreshold;
        }
      }

      try {
        await client.query(
          `UPDATE orgs
              SET name = $1,
                  slug = $2,
                  description = $3,
                  avatar_color = $4,
                  default_member_monthly_budget = $5::bigint,
                  default_billing_enabled = $6,
                  allowed_email_domains = $7::text[],
                  allow_member_directory = $8,
                  low_balance_threshold = $9::bigint,
                  low_balance_notified_at = CASE WHEN $10::boolean THEN NULL ELSE low_balance_notified_at END,
                  settings_version = settings_version + 1,
                  updated_at = NOW()
            WHERE id = $11::bigint`,
          [
            resolved.name,
            resolved.slug,
            resolved.description,
            resolved.avatarColor,
            resolved.defaultBudget,
            resolved.defaultBillingEnabled,
            resolved.allowedDomains,
            resolved.allowDirectory,
            resolved.lowBalanceThreshold,
            resetLowBalanceNotified,
            orgIdStr,
          ],
        );
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr.code === "23505") {
          throw new OrgError(409, "SLUG_TAKEN", "organization slug is already taken");
        }
        throw err;
      }

      await recordOrgAuditEvent(
        {
          orgId: orgIdStr,
          actorUserId,
          action: "org.settings.updated",
          targetType: "org",
          targetId: orgIdStr,
          summary: "更新组织设置与治理策略",
          metadata: { changed_fields: resolved.changedFields },
        },
        client,
      );
    }

    const summary = await getOrgSummary(orgIdStr, actorUserId, client);
    if (!summary) throw new OrgError(404, "NOT_FOUND", "org not found");
    return summary;
  });
}
