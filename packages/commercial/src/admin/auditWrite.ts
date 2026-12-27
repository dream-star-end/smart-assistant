/** The single transaction-aware audit writer. No admin route or read-side
 * modules are initialized by ledger, marketplace and invoice writers. */
import type { QueryRunner } from "../db/queries.js";
import { getPool } from "../db/index.js";
import { EVENTS } from "../types/alertEvents.js";
import { incrAdminAuditWriteFailure } from "../observability/counter.js";
import {
  ADMIN_AUDIT_ACTIONS,
  isAdminAuditAction,
  type AdminAuditAction,
} from "./auditWritePolicy.js";
import { redactSensitive } from "./auditPayload.js";

// ─── audit write failure alerter hook (injected by bootstrap to avoid audit ↔ alertOutbox cycle) ─

export interface AuditWriteFailureAlertEvent {
  event_type: string;
  severity: "info" | "warning" | "critical";
  title: string;
  body: string;
  payload?: Record<string, unknown>;
  dedupe_key?: string | null;
}

export type AuditWriteFailureAlerter = (event: AuditWriteFailureAlertEvent) => void;

let auditWriteFailureAlerter: AuditWriteFailureAlerter | null = null;

/**
 * Registers the alert-outbox enqueue callback invoked when `writeAdminAudit` fails.
 * Wired during bootstrap (`governanceAndOpsModule`); falls back to stderr if unregistered.
 */
export function registerAuditWriteFailureAlerter(alerter: AuditWriteFailureAlerter | null): void {
  auditWriteFailureAlerter = alerter;
}

// ─── writeAdminAudit ───────────────────────────────────────────────

export interface WriteAdminAuditInput {
  adminId: bigint | number | string;
  /** 注册表字面量(auditActions.ts)。新增 action 先登记再用。 */
  action: AdminAuditAction;
  /** 受影响对象定位符,如 `user:123` / `account:7` / `model:claude-opus-4-7`。可空。 */
  target?: string | null;
  /** 变更前的关键字段快照。JSON.stringify 可序列化。可空(新建场景)。 */
  before?: unknown;
  /** 变更后的关键字段快照。可空(删除场景 → after 可填 null 表示"已删除"元信息)。 */
  after?: unknown;
  /** 超管请求 IP。从 RequestContext.clientIp 取,不接受 body 传入。 */
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * 写 admin_audit 一行,返 id。mode='tx' 的 action **必须在业务事务内调用**(把 tx 内的
 * client 作为 runner),避免"业务成功但审计丢失";mode='best-effort' 的 action 请用
 * writeAdminAuditBestEffort,不要直接调本函数再自行 catch(会漏 Prometheus 计数)。
 */
export async function writeAdminAudit(
  runner: QueryRunner,
  input: WriteAdminAuditInput,
): Promise<bigint> {
  // 运行时兜底:类型系统被 as-cast 绕过时 fail-fast(未登记 action 是编程错误,
  // 宁可炸在开发/测试期,不让野字符串污染枚举空间)。
  if (!isAdminAuditAction(input.action)) {
    throw new Error(`[adminAudit] unregistered action: ${String(input.action)} — 先在 auditActions.ts 登记`);
  }
  try {
    const r = await runner.query<{ id: string }>(
      `INSERT INTO admin_audit(admin_id, action, target, before, after, ip, user_agent)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)
       RETURNING id::text AS id`,
      [
        String(input.adminId),
        input.action,
        input.target ?? null,
        input.before === undefined ? null : JSON.stringify(redactSensitive(input.before)),
        input.after === undefined ? null : JSON.stringify(redactSensitive(input.after)),
        input.ip ?? null,
        input.userAgent ?? null,
      ],
    );
    return BigInt(r.rows[0].id);
  } catch (err) {
    // T-63 告警:审计写入失败是合规红线事故 —— critical。
    // 业务 tx 会被调用方 rollback;alert 走独立 pool 连接(safeEnqueueAlert 内部
    // 用 query() 而非 tx runner),不受 rollback 影响。
    const msg = err instanceof Error ? err.message : String(err);
    const alertEvent: AuditWriteFailureAlertEvent = {
      event_type: EVENTS.SECURITY_ADMIN_AUDIT_WRITE_FAILED,
      severity: "critical",
      title: "admin_audit 写入失败",
      body: `admin=#${input.adminId} action=\`${input.action}\` target=\`${input.target ?? "-"}\` 审计写入抛错,业务已回滚。\n\nerror: ${msg.slice(0, 300)}`,
      payload: {
        admin_id: String(input.adminId),
        action: input.action,
        target: input.target ?? null,
        error: msg.slice(0, 500),
      },
      // dedupe 按 (action, 分钟桶):避免同一故障在短时间内重复告警
      dedupe_key: `security.admin_audit_write_failed:${input.action}:${new Date().toISOString().slice(0, 16)}`,
    };
    if (auditWriteFailureAlerter) {
      try {
        auditWriteFailureAlerter(alertEvent);
      } catch (alertErr) {
        // eslint-disable-next-line no-console
        console.error("[adminAudit] failure alerter threw:", alertErr);
      }
    } else {
      // eslint-disable-next-line no-console
      console.error("[adminAudit] write failed (alerter unregistered):", alertEvent.body);
    }
    throw err;
  }
}

// ─── writeAdminAuditBestEffort — best-effort 政策的中央执行点 ────────

/** 各 admin 模块请求上下文的最小审计投影(accounts.AdminAuditCtx 结构兼容)。 */
export interface AdminAuditRequestCtx {
  adminId: bigint | number | string;
  ip?: string | null;
  userAgent?: string | null;
  /** 可选:审计写失败回调(生产应挂监控)。默认 stderr。 */
  onAuditError?: (err: unknown) => void;
}

function defaultAuditErrorLog(err: unknown): void {
  // eslint-disable-next-line no-console
  console.error("[adminAudit] best-effort write failed:", err);
}

/**
 * 业务成功后补写审计;失败不冒泡。此前 accounts/accountGroups/egressProxies/
 * computeHosts/containers 各自复制粘贴同款 helper——整改批收口到这里,失败行为
 * 单一权威:writeAdminAudit 内部发 critical 告警 → 本函数 catch → Prometheus
 * 计数 + onAuditError(或 stderr)。
 *
 * mode='tx' 的 action 走到这里=编程错误(敏感操作不得降级为 best-effort),
 * 同步抛 —— 这是注册表政策的运行时执行点。
 */
export async function writeAdminAuditBestEffort(
  ctx: AdminAuditRequestCtx,
  action: AdminAuditAction,
  target: string | null,
  before: unknown,
  after: unknown,
): Promise<void> {
  if (isAdminAuditAction(action) && ADMIN_AUDIT_ACTIONS[action].mode === "tx") {
    throw new Error(
      `[adminAudit] action=${action} 注册为 mode='tx'(fail-closed),禁止走 best-effort — 在业务事务内调 writeAdminAudit`,
    );
  }
  try {
    await writeAdminAudit(getPool(), {
      adminId: ctx.adminId,
      action,
      target,
      before,
      after,
      ip: ctx.ip ?? null,
      userAgent: ctx.userAgent ?? null,
    });
  } catch (err) {
    // 两路上报,保证不管 HTTP 层有没有传 onAuditError,运维都能看到:
    //   1) Prometheus counter(admin_audit_write_failures_total{action=...})→ 告警
    //   2) ctx.onAuditError(或 stderr)→ 详细错误
    incrAdminAuditWriteFailure(action);
    (ctx.onAuditError ?? defaultAuditErrorLog)(err);
  }
}
