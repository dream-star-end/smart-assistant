/**
 * 企业版(P3.1)org 授权谓词 —— `/api/org/*` 的单一鉴权收口。
 *
 * requireAuth(JWT)→ 一次 JOIN 点查 org_memberships JOIN orgs → 校验 minRole。
 * fail-closed:任何 DB 异常按 500 处理(不放行);无行 / 角色不足 → 403。
 *
 * 设计对齐 requireAdminVerifyDb 的"每请求 DB 复核撤权即时生效"哲学:org 角色不进
 * JWT(方案 §1.1 裁决),`/api/org/*` 全是低 QPS 管理面,一次索引点查换来撤权/停用
 * 立即生效,且完全避开 AccessPayload 兼容性问题。
 *
 * org 由服务端从 caller 的 membership **推导**,不接受客户端传 org_id(防新增 IDOR 面)。
 */

import type { IncomingMessage } from "node:http";
import type { Pool } from "pg";
import { admitClaims } from "../auth/requestIdentity.js";
import { HttpError } from "../http/util.js";
import { rootLogger, type Logger } from "../logging/logger.js";
import { roleAtLeast, type OrgRole, type OrgRoleGate } from "./types.js";

const orgRoleLog: Logger = rootLogger.child({ subsys: "requireOrgRole" });

export interface MultiActiveOrgAlertEvent {
  readonly severity: "P0";
  readonly code: "MULTIPLE_ACTIVE_ORG_MEMBERSHIPS";
  readonly userId: string;
  readonly orgIds: readonly string[];
  readonly matchedCount: number;
}

export interface RequireOrgRoleOptions {
  readonly logger?: Pick<Logger, "error">;
  readonly onMultiActiveOrgAlert?: (event: MultiActiveOrgAlertEvent) => void;
}

export interface OrgAuthContext {
  userId: string;
  orgId: string;
  orgRole: OrgRole;
  /** 消费开关（org_memberships.billing_enabled）：该成员是否允许消费组织额度。 */
  billingEnabled: boolean;
  /** 原始委派位（org_memberships.billing_delegate）：owner 未显式设位时仍保持 false。 */
  rawBillingDelegate: boolean;
  /** 有效计费管理资格（派生值）：orgRole === 'owner' || rawBillingDelegate。 */
  canManageBilling: boolean;
  /**
   * 兼容别名（等于 canManageBilling）：保留以 100% 兼容既有调用方。
   */
  billingDelegate: boolean;
}

/**
 * 校验 caller 至少具备 minRole 的 org 角色。成功返回 OrgAuthContext。
 *
 * 失败路径:
 *   - token 缺失/失效           → 401(requireAuth 抛出,直接透传)
 *   - 无 active 成员归属 / org 非 active → 403 FORBIDDEN
 *   - >= 2 条 active 组织归属   → 403 FORBIDDEN (fail-closed + P0 安全告警日志)
 *   - 角色低于 minRole          → 403 FORBIDDEN
 *   - DB 异常                   → 500 INTERNAL(fail-closed,不放行)
 */
export async function requireOrgRole(
  req: IncomingMessage,
  jwtSecret: string | Uint8Array,
  pool: Pool,
  minRole: OrgRoleGate,
  options?: RequireOrgRoleOptions,
): Promise<OrgAuthContext> {
  const user = await admitClaims("signed-in", req, jwtSecret); // 401 on bad token(透传)

  let rows: Array<{
    org_id: string;
    org_role: OrgRole;
    billing_enabled: boolean;
    billing_delegate: boolean;
  }>;
  try {
    const r = await pool.query<{
      org_id: string;
      org_role: OrgRole;
      billing_enabled: boolean;
      billing_delegate: boolean;
    }>(
      `SELECT m.org_id::text AS org_id, m.org_role, m.billing_enabled, m.billing_delegate
         FROM org_memberships m
         JOIN orgs o ON o.id = m.org_id
        WHERE m.user_id = $1::bigint AND m.status = 'active' AND o.status = 'active'
        ORDER BY m.org_id ASC
        LIMIT 2`,
      [user.id],
    );
    rows = r.rows;
  } catch {
    // fail-closed:DB 异常不放行,也不外泄内部原因
    throw new HttpError(500, "INTERNAL", "org membership lookup failed");
  }

  if (rows.length === 0) {
    throw new HttpError(403, "FORBIDDEN", "no active organization membership");
  }
  if (rows.length >= 2) {
    const alertEvent: MultiActiveOrgAlertEvent = {
      severity: "P0",
      code: "MULTIPLE_ACTIVE_ORG_MEMBERSHIPS",
      userId: user.id,
      orgIds: rows.map((item) => item.org_id),
      matchedCount: rows.length,
    };
    const log = options?.logger ?? orgRoleLog;
    try {
      log.error("P0 security alert: multiple active organization memberships detected", {
        ...alertEvent,
      });
    } catch {
      /* never mask fail-closed 403 on logger failure */
    }
    try {
      options?.onMultiActiveOrgAlert?.(alertEvent);
    } catch {
      /* never mask fail-closed 403 on hook failure */
    }
    throw new HttpError(403, "FORBIDDEN", "multiple active organization memberships");
  }

  const row = rows[0]!;
  // 严格区分三字段：billing_enabled（消费开关）、rawBillingDelegate（原始委派位）、
  // canManageBilling（owner || rawBillingDelegate）。
  const rawBillingDelegate = row.billing_delegate === true;
  const canManageBilling = row.org_role === "owner" || rawBillingDelegate;
  if (minRole === "billing") {
    // 计费伪角色:owner ∥ 财务委派,否则 403(错误信息说明需 owner 或财务委派)。
    if (!canManageBilling) {
      throw new HttpError(403, "FORBIDDEN", "requires organization owner or billing delegate");
    }
  } else if (!roleAtLeast(row.org_role, minRole)) {
    throw new HttpError(403, "FORBIDDEN", "insufficient organization role");
  }
  return {
    userId: user.id,
    orgId: row.org_id,
    orgRole: row.org_role,
    billingEnabled: row.billing_enabled === true,
    rawBillingDelegate,
    canManageBilling,
    billingDelegate: canManageBilling,
  };
}
