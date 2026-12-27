/**
 * Commercial user-route admission. This boundary owns the live-account gate;
 * bearer-only consumers can use requestIdentity without loading the DB.
 */
import type { IncomingMessage } from "node:http";
import { query } from "../db/queries.js";
import { HttpError } from "../http/util.js";
import { admitClaims, type AuthedUser, type ClaimPolicy } from "./requestIdentity.js";

type Credentials = { readonly jwtSecret: string | Uint8Array };
export type RouteAdmission = ClaimPolicy | "admin-live";

export function admitRequest(
  policy: RouteAdmission,
  req: IncomingMessage,
  deps: Credentials,
): Promise<AuthedUser> {
  switch (policy) {
    case "signed-in":
    case "admin-read":
      return admitClaims(policy, req, deps.jwtSecret);
    case "admin-live":
      return admitLiveAdmin(req, deps.jwtSecret);
    default:
      throw new TypeError("Unknown route admission policy");
  }
}

/**
 * 同 requireAdmin,再额外查 DB 确认 (role, status) 未变。用于任何破坏性写操作。
 *
 * 三种失败路径:
 *   - JWT/role claim 不是 admin      → 403 FORBIDDEN("admin role required")
 *   - DB 里用户行不存在              → 403 FORBIDDEN("admin account not found")
 *   - DB 里 role != 'admin'          → 403 FORBIDDEN("admin role revoked in DB")
 *   - DB 里 status != 'active'       → 403 FORBIDDEN("admin account not active: <status>")
 *
 * 为什么查 users.status(而不仅仅是 role)?被 ban 的 admin(banned / deleting /
 * deleted)即使 role 列还挂着 'admin',也不应能继续动账 —— 这是故意对齐 v3 的
 * "status=active 是所有授权操作的共同前置"不变量。
 */
async function admitLiveAdmin(
  req: IncomingMessage,
  jwtSecret: string | Uint8Array,
): Promise<AuthedUser> {
  const user = await admitClaims("admin-read", req, jwtSecret);
  const r = await query<{ role: string; status: string }>(
    "SELECT role, status FROM users WHERE id = $1",
    [user.id],
  );
  if (r.rows.length === 0) {
    // JWT 合法但 DB 里用户已被删 —— 不可能出现的话那就是 DB 数据漂移,务必 403 不放过
    throw new HttpError(403, "FORBIDDEN", "admin account not found");
  }
  const row = r.rows[0];
  if (row.role !== "admin") {
    throw new HttpError(403, "FORBIDDEN", "admin role revoked in DB");
  }
  if (row.status !== "active") {
    throw new HttpError(403, "FORBIDDEN", `admin account not active: ${row.status}`);
  }
  return user;
}
