/**
 * T-60 — 超管审计共用工具(审计体系整改批重构)。
 *
 * ### writeAdminAudit — 唯一写入口
 * 所有 admin_audit 写入必须走这里(整改批已消灭 billing/ledger 的裸 INSERT 例外)。
 * 接受任何 `QueryRunner`(pool 或 tx 内的 PoolClient),由 action 注册表
 * (auditActions.ts)声明该 action 的政策:
 *   - mode='tx':调用方必须传业务事务内的 client,审计失败 → 业务回滚(fail-closed);
 *   - mode='best-effort':业务成功后经 writeAdminAuditBestEffort 补写,失败不冒泡
 *     但有 critical 告警 + Prometheus 计数。
 * action 参数是注册表字面量类型:未登记的 action 编译不过;运行时再兜一层校验
 * (防 as-cast 绕过)。
 *
 * ### 中央脱敏
 * before/after 在入口统一过 redactSensitive(auditRedact.ts):敏感 key 的值替换为
 * {__redacted,len,last4} 元信息。调用点级脱敏(literature/research config)仍保留,
 * 双保险;此前 system_settings.set 全量 value 明文入库的缺口由本钩子闭合。
 *
 * `before` / `after`:JSON-safe 对象(建议只放受影响字段,完整行审计价值低且容量大)。
 * 超管的 ip/ua 从 RequestContext 取,永远不要从 body 接收。
 *
 * ### listAdminAudit
 * GET /api/admin/audit —— 超管查自己和同行干了啥。keyset(before=id)分页。
 * 过滤:admin_id / action 前缀 / target 精确 / created_from..created_to 时间窗。
 */

import { query } from "../db/queries.js";
export {
  type AuditWriteFailureAlertEvent, type AuditWriteFailureAlerter, type WriteAdminAuditInput,
  type AdminAuditRequestCtx, registerAuditWriteFailureAlerter, writeAdminAudit, writeAdminAuditBestEffort,
} from "./auditWrite.js";

// ─── listAdminAudit ────────────────────────────────────────────────

export interface AdminAuditRowView {
  id: string;
  admin_id: string;
  action: string;
  target: string | null;
  before: unknown;
  after: unknown;
  ip: string | null;
  user_agent: string | null;
  created_at: Date;
}

export interface ListAdminAuditInput {
  /** 可选:按 admin 过滤 */
  adminId?: string | number | bigint;
  /** 可选:按 action 前缀过滤(小写归一,LIKE prefix,命中 text_pattern_ops 索引) */
  action?: string;
  /** 可选:按 target 精确过滤(格式 `类型:id`) */
  target?: string;
  /** 可选:created_at >= from(ISO 8601) */
  createdFrom?: string;
  /** 可选:created_at <= to(ISO 8601) */
  createdTo?: string;
  /** 可选:keyset 游标(取 id < before 的行) */
  before?: string | number | bigint;
  /** 单页行数,默认 50,上限 200 */
  limit?: number;
}

export interface ListAdminAuditResult {
  rows: AdminAuditRowView[];
  next_before: string | null;
}

export const ADMIN_AUDIT_DEFAULT_LIMIT = 50;
export const ADMIN_AUDIT_MAX_LIMIT = 200;

/** action 白名单正则:字母数字+点+下划线+短横,1..64 字符。 */
const ACTION_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const ID_RE = /^[1-9][0-9]{0,19}$/;
/** target 白名单:注册 action 的 target 都是可打印 ASCII 定位符,cap 128。 */
const TARGET_RE = /^[\x20-\x7e]{1,128}$/;

function normalizeId(v: string | number | bigint | undefined): string | null {
  if (v === undefined) return null;
  if (typeof v === "bigint") return v > 0n ? v.toString() : null;
  if (typeof v === "number") {
    if (!Number.isInteger(v) || v <= 0) return null;
    return v.toString();
  }
  return ID_RE.test(v) ? v : null;
}

function parseIsoDate(v: string, err: string): Date {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new RangeError(err);
  return d;
}

export async function listAdminAudit(input: ListAdminAuditInput): Promise<ListAdminAuditResult> {
  const adminId = input.adminId === undefined ? null : normalizeId(input.adminId);
  if (input.adminId !== undefined && adminId === null) {
    throw new RangeError("invalid_admin_id");
  }
  const before = input.before === undefined ? null : normalizeId(input.before);
  if (input.before !== undefined && before === null) {
    throw new RangeError("invalid_before");
  }
  let action: string | null = null;
  if (input.action !== undefined) {
    if (!ACTION_RE.test(input.action)) throw new RangeError("invalid_action");
    // 枚举 action 全小写;入参归一后用 LIKE(可命中 text_pattern_ops 索引,
    // 旧 ILIKE 任何 btree 都服务不了,必退化扫描)。
    action = input.action.toLowerCase();
  }
  let target: string | null = null;
  if (input.target !== undefined && input.target !== "") {
    if (!TARGET_RE.test(input.target)) throw new RangeError("invalid_target");
    target = input.target;
  }
  const createdFrom =
    input.createdFrom === undefined || input.createdFrom === ""
      ? null
      : parseIsoDate(input.createdFrom, "invalid_created_from");
  const createdTo =
    input.createdTo === undefined || input.createdTo === ""
      ? null
      : parseIsoDate(input.createdTo, "invalid_created_to");

  let limit = input.limit ?? ADMIN_AUDIT_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) limit = ADMIN_AUDIT_DEFAULT_LIMIT;
  if (limit > ADMIN_AUDIT_MAX_LIMIT) limit = ADMIN_AUDIT_MAX_LIMIT;

  const where: string[] = [];
  const params: unknown[] = [];
  if (adminId !== null) { params.push(adminId); where.push(`admin_id = $${params.length}`); }
  if (action !== null) {
    // P1-8 前缀过滤。LIKE 元字符 `_`/`%`/`\` escape 必做 —— ACTION_RE 允许 `_`
    // (`system_settings.set` 是真实 action),不 escape 的话 `system_` 会匹配任意
    // 7 字符,污染审计查询。`\` 不在 ACTION_RE 字符集,但保留通用 escape。
    const liked = action.replace(/\\/g, "\\\\").replace(/[_%]/g, "\\$&");
    params.push(`${liked}%`);
    where.push(`action LIKE $${params.length} ESCAPE '\\'`);
  }
  if (target !== null) { params.push(target); where.push(`target = $${params.length}`); }
  if (createdFrom !== null) { params.push(createdFrom.toISOString()); where.push(`created_at >= $${params.length}`); }
  if (createdTo !== null) { params.push(createdTo.toISOString()); where.push(`created_at <= $${params.length}`); }
  if (before !== null) { params.push(before); where.push(`id < $${params.length}`); }
  const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  params.push(limit);
  const sql = `
    SELECT id::text       AS id,
           admin_id::text AS admin_id,
           action,
           target,
           before,
           after,
           host(ip)       AS ip,
           user_agent,
           created_at
      FROM admin_audit
      ${whereClause}
     ORDER BY admin_audit.id DESC
     LIMIT $${params.length}
  `;
  // ORDER BY admin_audit.id —— 同型 bug 防御:SELECT 里 \`id::text AS id\`,
  // PG simple-name 排序会取 text 别名(数百行后 "999">"1000")。
  const r = await query<AdminAuditRowView>(sql, params);
  const rows = r.rows;
  const nextBefore = rows.length === limit ? rows[rows.length - 1].id : null;
  return { rows, next_before: nextBefore };
}
