/**
 * OCV5-1176: 组织级安全与操作审计日志数据层 (`org_audit_events`)。
 *
 *   - recordOrgAuditEvent : 写入单条组织审计日志(支持同事务 client 或默认 pool)
 *   - listOrgAuditEvents  : 按 org_id 查询审计日志(支持 limit / category / q 过滤,JOIN users)
 */

import { query, type QueryRunner } from "../db/queries.js";
import { getPool } from "../db/index.js";
import { OrgError } from "./types.js";

export type OrgAuditCategory = "all" | "member" | "team" | "policy" | "skill" | "billing";

export const ORG_AUDIT_CATEGORIES: readonly OrgAuditCategory[] = [
  "all",
  "member",
  "team",
  "policy",
  "skill",
  "billing",
];

export function isOrgAuditCategory(v: unknown): v is OrgAuditCategory {
  return typeof v === "string" && (ORG_AUDIT_CATEGORIES as readonly string[]).includes(v);
}

export interface RecordOrgAuditInput {
  orgId: string | bigint;
  actorUserId?: string | bigint | null;
  action: string;
  targetType?: string;
  targetId?: string | bigint | null;
  summary?: string;
  metadata?: Record<string, unknown>;
}

export interface OrgAuditEventView {
  id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  summary: string;
  metadata: Record<string, unknown>;
  actor_user_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  created_at: string;
}

/**
 * 写入一条组织级操作审计日志。可传入事务 PoolClient 以与业务写操作原子提交。
 */
export async function recordOrgAuditEvent(
  input: RecordOrgAuditInput,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<string> {
  const action = input.action.trim();
  if (!action) {
    throw new OrgError(400, "VALIDATION", "audit action is required");
  }
  const targetType = (input.targetType ?? "org").trim() || "org";
  const targetId = input.targetId != null ? String(input.targetId) : null;
  const actorId = input.actorUserId != null ? String(input.actorUserId) : null;
  const summary = (input.summary ?? "").trim();
  const metadataJson = JSON.stringify(input.metadata ?? {});

  const r = await query<{ id: string }>(
    `INSERT INTO org_audit_events (
       org_id, actor_user_id, action, target_type, target_id, summary, metadata
     )
     VALUES ($1::bigint, $2::bigint, $3, $4, $5, $6, $7::jsonb)
     RETURNING id::text AS id`,
    [String(input.orgId), actorId, action, targetType, targetId, summary, metadataJson],
    runner,
  );
  return r.rows[0]!.id;
}

export interface ListOrgAuditOpts {
  limit?: number;
  category?: OrgAuditCategory;
  q?: string;
}

function categoryPredicate(category: OrgAuditCategory): string | null {
  switch (category) {
    case "all":
      return null;
    case "member":
      return `(e.action LIKE 'member.%' OR e.action LIKE 'invitation.%' OR e.action LIKE 'invite_link.%' OR e.target_type IN ('member', 'invitation', 'invite_link'))`;
    case "team":
      return `(e.action LIKE 'team.%' OR e.target_type = 'team')`;
    case "policy":
      return `(e.action LIKE 'org.%' OR e.action LIKE 'policy.%' OR e.target_type IN ('org', 'policy', 'settings'))`;
    case "skill":
      return `(e.action LIKE 'skill.%' OR e.target_type = 'skill')`;
    case "billing":
      return `(e.action LIKE 'billing.%' OR e.action LIKE 'invoice.%' OR e.action LIKE 'subscription.%' OR e.target_type IN ('billing', 'invoice', 'subscription', 'order'))`;
  }
}

function escapeLikePattern(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}

interface RawAuditEventRow {
  id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  summary: string;
  metadata: Record<string, unknown> | null;
  actor_user_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  created_at: Date | string;
}

/**
 * 查询某组织的审计日志列表(严格按 org_id 隔离,LEFT JOIN users 返回操作者姓名与邮箱)。
 */
export async function listOrgAuditEvents(
  orgId: string | bigint,
  opts: ListOrgAuditOpts = {},
): Promise<OrgAuditEventView[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const category = opts.category ?? "all";
  if (!isOrgAuditCategory(category)) {
    throw new OrgError(400, "VALIDATION", "invalid audit category");
  }

  const conditions: string[] = ["e.org_id = $1::bigint"];
  const params: unknown[] = [String(orgId)];

  const catSql = categoryPredicate(category);
  if (catSql) {
    conditions.push(catSql);
  }

  const qTrimmed = opts.q?.trim() ?? "";
  if (qTrimmed.length > 0) {
    params.push(`%${escapeLikePattern(qTrimmed)}%`);
    const idx = params.length;
    conditions.push(
      `(e.action ILIKE $${idx} ESCAPE '\\' OR e.summary ILIKE $${idx} ESCAPE '\\' OR COALESCE(e.target_id, '') ILIKE $${idx} ESCAPE '\\' OR COALESCE(u.email, '') ILIKE $${idx} ESCAPE '\\' OR COALESCE(u.display_name, '') ILIKE $${idx} ESCAPE '\\')`,
    );
  }

  params.push(limit);
  const limitIdx = params.length;

  const r = await query<RawAuditEventRow>(
    `SELECT e.id::text AS id,
            e.action,
            e.target_type,
            e.target_id,
            e.summary,
            e.metadata,
            e.actor_user_id::text AS actor_user_id,
            u.display_name AS actor_name,
            u.email AS actor_email,
            e.created_at
       FROM org_audit_events e
       LEFT JOIN users u ON u.id = e.actor_user_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT $${limitIdx}`,
    params,
  );

  return r.rows.map((row) => ({
    id: row.id,
    action: row.action,
    target_type: row.target_type,
    target_id: row.target_id,
    summary: row.summary,
    metadata:
      row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
        ? row.metadata
        : {},
    actor_user_id: row.actor_user_id,
    actor_name: row.actor_name,
    actor_email: row.actor_email,
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }));
}
