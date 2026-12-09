/**
 * 企业版(P3.1 / OCV5-1176)org 子系统共享类型 + 错误 + 角色序 + 治理辅助纯函数。
 *
 * 单独抽出避免 orgs/memberships/invitations/orgTeams/orgInviteLinks/orgAudit/requireOrgRole
 * 之间的循环依赖:它们都依赖 OrgRole / OrgError / 颜色与邮箱脱敏辅助,但彼此不应互相 import 全部。
 */

export type OrgRole = "owner" | "admin" | "member";
export type OrgStatus = "active" | "suspended" | "deleting" | "deleted";
export type MembershipStatus = "active" | "suspended";
export type OrgAvatarColor = "terracotta" | "ink" | "forest" | "ocean" | "amber" | "plum";
export type OrgTeamRole = "lead" | "member";

export const ORG_AVATAR_COLORS: readonly OrgAvatarColor[] = [
  "terracotta",
  "ink",
  "forest",
  "ocean",
  "amber",
  "plum",
];

export function isOrgAvatarColor(v: unknown): v is OrgAvatarColor {
  return typeof v === "string" && (ORG_AVATAR_COLORS as readonly string[]).includes(v);
}

export interface OrgMemberTeamBadge {
  id: string;
  name: string;
  slug: string;
  color: OrgAvatarColor;
  team_role: OrgTeamRole;
}

/**
 * 路由鉴权门槛(§17.3):真实 org 角色 + 计费伪角色 'billing'。
 *   - 真实角色('owner'/'admin'/'member')走角色序 roleAtLeast。
 *   - 伪角色 'billing' = owner ∥ billing_delegate(财务委派),不进角色序,由 requireOrgRole
 *     单独判定。伪角色只用于计费写面(topup/subscribe/seats/invoice 写),让 owner 可把
 *     计费能力授予非 admin 的财务成员而不放开成员管理。
 */
export type OrgRoleGate = OrgRole | "billing";

/** 角色权限序:owner > admin > member。数值仅用于比较,不外泄。 */
const ROLE_RANK: Record<OrgRole, number> = { owner: 3, admin: 2, member: 1 };

export function roleRank(role: OrgRole): number {
  return ROLE_RANK[role] ?? 0;
}

/** role 是否 ≥ min(owner ≥ admin ≥ member)。 */
export function roleAtLeast(role: OrgRole, min: OrgRole): boolean {
  return roleRank(role) >= roleRank(min);
}

/**
 * org 子系统的结构化领域错误。
 *
 * 数据层抛 OrgError(status + code + message),HTTP 层原样映射到 HttpError,
 * 保证前端拿到稳定的 code(前端据此做 toast / 引导)。故意携带 status 让 HTTP
 * 层无需维护一张"错误 → 状态码"映射表(避免第二套并行机制)。
 */
export class OrgError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "OrgError";
    this.status = status;
    this.code = code;
  }
}

/** 通讯录非管理员视角 / 邀请预览的邮箱掩码脱敏:user@domain.com → u***@domain.com。 */
export function maskDirectoryEmail(email: string): string {
  const trimmed = email.trim();
  const atIdx = trimmed.indexOf("@");
  if (atIdx <= 0 || atIdx === trimmed.length - 1) return "***";
  const firstChar = trimmed[0]!;
  const domain = trimmed.slice(atIdx + 1);
  return `${firstChar}***@${domain}`;
}

const EMAIL_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * 归一化并校验邮箱域名白名单:去前导 `@`、trim、lowercase、校验合法域名格式、去重。
 */
export function normalizeAllowedEmailDomains(domains: readonly string[]): string[] {
  if (domains.length > 50) {
    throw new OrgError(400, "VALIDATION", "allowed_email_domains may contain at most 50 domains");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of domains) {
    if (typeof raw !== "string") {
      throw new OrgError(400, "VALIDATION", "allowed_email_domains items must be strings");
    }
    const cleaned = raw.trim().replace(/^@+/, "").toLowerCase();
    if (!cleaned) continue;
    if (cleaned.length > 253 || !EMAIL_DOMAIN_RE.test(cleaned)) {
      throw new OrgError(400, "VALIDATION", `invalid email domain: ${raw}`);
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

/**
 * 判断受邀/加入者邮箱是否满足组织 `allowed_email_domains`。空数组表示不限制域名。
 */
export function isEmailDomainAllowed(email: string, allowedDomains: readonly string[]): boolean {
  if (!allowedDomains || allowedDomains.length === 0) return true;
  const trimmed = email.trim().toLowerCase();
  const atIdx = trimmed.lastIndexOf("@");
  if (atIdx <= 0 || atIdx === trimmed.length - 1) return false;
  const domain = trimmed.slice(atIdx + 1);
  return allowedDomains.some((d) => d.trim().toLowerCase() === domain);
}

/** PostgreSQL signed 64-bit BIGINT 上限 (`2^63 - 1`)。 */
export const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;

/**
 * 安全解析预算/阈值字段为 PG `BIGINT`:
 * - JSON number 必须通过 `Number.isSafeInteger`（防止超出 `2^53 - 1` 静默舍入写错金额）;
 * - 十进制字符串必须匹配 `/^[0-9]+$/`;
 * - 值不得超过 PostgreSQL signed `BIGINT` 上限 `9223372036854775807`。
 */
export function parseSafePgBigint(
  raw: unknown,
  field: string,
  opts?: { allowZero?: boolean },
): bigint {
  const allowZero = opts?.allowZero === true;
  let v: bigint;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) {
      throw new OrgError(
        400,
        "VALIDATION",
        `${field} exceeds JS safe integer precision; pass a decimal string within PostgreSQL bigint range`,
      );
    }
    if (raw < 0) {
      throw new OrgError(
        400,
        "VALIDATION",
        `${field} must be a ${allowZero ? "non-negative" : "positive"} integer`,
      );
    }
    v = BigInt(raw);
  } else if (typeof raw === "string" && /^[0-9]+$/.test(raw.trim())) {
    v = BigInt(raw.trim());
  } else {
    throw new OrgError(
      400,
      "VALIDATION",
      `${field} must be a ${allowZero ? "non-negative" : "positive"} integer`,
    );
  }

  if (!allowZero && v <= 0n) {
    throw new OrgError(400, "VALIDATION", `${field} must be > 0 (use null to clear)`);
  }
  if (v > MAX_PG_BIGINT) {
    throw new OrgError(
      400,
      "VALIDATION",
      `${field} exceeds PostgreSQL bigint maximum (${MAX_PG_BIGINT.toString()})`,
    );
  }
  return v;
}
