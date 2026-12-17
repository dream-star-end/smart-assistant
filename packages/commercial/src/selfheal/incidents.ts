/**
 * v5 自愈体系切片① — incident 生命周期(open → repairing → resolved)。
 *
 * incident 是 alert_conditions 的**只读派生投影**:reconciler 单向据 condition 当前值
 * open/resolve/update。全部走 DB 级 CAS + 幂等键,重叠 tick / 崩溃重放安全。
 *
 * 事故生命周期本身不再产生任何用户通知。用户通知只允许在可信全自动修复完成、
 * 精确影响证据被冻结且管理员企微审批后，由 userNoticeApproval 单独定向发送。
 *
 * 审计账本永久保留(见 auditRetention PERMANENT_OPS_LEDGER_TABLES),不进 admin_audit 合规域。
 */

import type { PoolClient } from "pg";
import type { IncidentPolicy } from "./policy.js";

export type IncidentStatus = "open" | "repairing" | "resolved";
export type IncidentSeverity = "info" | "warning" | "critical";
export type ResolveSource = "probe" | "codex" | "admin" | "auto";

const SEVERITY_RANK: Record<IncidentSeverity, number> = { info: 0, warning: 1, critical: 2 };

/** 取两个 severity 的较高者(info < warning < critical)。 */
export function maxSeverity(a: IncidentSeverity, b: IncidentSeverity): IncidentSeverity {
  return SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b;
}

// ─── delivery materialize(同事务)────────────────────────────────────

/**
 * 为一次 incident 状态变化写 durable delivery 行(同事务)。
 *   - 'ws' 通道:所有 audience 都建(sweeper 按 audience 分流 broadcastAll/ToUsers)。
 *   - 'inbox' 通道:**仅 audience='all'** 建。inbox 唯一键 (source_type,source_id,source_phase)
 *     天然是"每 incident-phase 一条广播公告",与 audience='all' 语义闭合;定向 audience
 *     (user_ids/surface_cohort)的 per-recipient inbox 兜底需 per-user delivery 模型,
 *     归 **切片②**(此处 ws 已覆盖在线用户)。
 * 唯一键 (incident_id, incident_rev, channel) ON CONFLICT DO NOTHING 挡重叠 tick 重复。
 */
/**
 * open 时把收件人快照钉进 incident_recipients(open/resolved 复用同一批)。
 *   - audience='all'        → 不填(广播,sweeper 走 broadcastAll)。
 *   - audience='user_ids'   → 从 condition snapshot 的 user_id / user_ids 提取。
 *   - audience='surface_cohort' → 切片① 暂等同广播(不 materialize),留 TODO:
 *       接明确 usage SQL(固定 lookback)按 surface 归因在线用户(RFC M-recipients)。
 */
async function materializeRecipients(
  client: PoolClient,
  incidentId: string,
  policy: IncidentPolicy,
  snapshot: Record<string, unknown> | null | undefined,
): Promise<void> {
  if (policy.audience !== "user_ids") {
    // 'all' 广播 / 'surface_cohort'(切片① TODO 见下)均不 materialize。
    // TODO 切片②: surface_cohort → 明确 usage SQL 归因 + 固定 lookback,materialize 定向快照。
    return;
  }
  const ids = extractUserIds(snapshot);
  if (ids.length === 0) return;
  await client.query(
    `INSERT INTO incident_recipients (incident_id, user_id)
     SELECT $1::bigint, uid
       FROM unnest($2::bigint[]) AS uid
     ON CONFLICT (incident_id, user_id) DO NOTHING`,
    [incidentId, ids],
  );
}

function extractUserIds(snapshot: Record<string, unknown> | null | undefined): string[] {
  if (!snapshot) return [];
  const out = new Set<string>();
  const single = snapshot.user_id;
  if (typeof single === "string" || typeof single === "number") out.add(String(single));
  const many = snapshot.user_ids;
  if (Array.isArray(many)) {
    for (const v of many) {
      if (typeof v === "string" || typeof v === "number") out.add(String(v));
    }
  }
  // 仅保留纯数字 id(防脏 snapshot 注入非法值,::bigint 会抛)。
  return [...out].filter((s) => /^[0-9]+$/.test(s));
}

// ─── open ────────────────────────────────────────────────────────────

export interface OpenIncidentInput {
  severity: IncidentSeverity;
  opsDetail: string | null;
  /** 触发该 incident 的 condition 快照(materialize user_ids 收件人用)。 */
  snapshot?: Record<string, unknown> | null;
}

export interface OpenIncidentResult {
  incidentId: string;
  /** true=本次新建(已 materialize 收件人+opened delivery);false=已存在活跃 incident(no-op)。 */
  created: boolean;
  rev: number;
  severity: IncidentSeverity;
}

/**
 * 打开 incident(幂等):INSERT ON CONFLICT(活跃唯一索引 ux_incidents_active_key)。
 * 同 condition_key 至多一条未 resolved。新建时同事务 materialize 收件人 + opened delivery。
 */
export async function openIncident(
  conditionKey: string,
  policy: IncidentPolicy,
  input: OpenIncidentInput,
  client: PoolClient,
): Promise<OpenIncidentResult> {
  const ins = await client.query<{ id: string; rev: string }>(
    `INSERT INTO incidents
       (dedupe_key, condition_key, policy_id, status, severity, surface, audience,
        user_title, user_message, ops_detail)
     VALUES ($1, $1, $2::bigint, 'open', $3, $4, $5, $6, $7, $8)
     ON CONFLICT (dedupe_key) WHERE status <> 'resolved'
       DO NOTHING
     RETURNING id::text AS id, rev::text AS rev`,
    [
      conditionKey,
      policy.id,
      input.severity,
      policy.surface,
      policy.audience,
      policy.userTitle,
      policy.userMessage,
      input.opsDetail,
    ],
  );

  if (ins.rows.length > 0) {
    const row = ins.rows[0];
    const rev = Number(row.rev);
    await materializeRecipients(client, row.id, policy, input.snapshot);
    return { incidentId: row.id, created: true, rev, severity: input.severity };
  }

  // 已存在活跃 incident → no-op,回读现值。
  const cur = await client.query<{ id: string; rev: string; severity: IncidentSeverity }>(
    `SELECT id::text AS id, rev::text AS rev, severity
       FROM incidents WHERE dedupe_key = $1 AND status <> 'resolved'
      LIMIT 1`,
    [conditionKey],
  );
  const row = cur.rows[0];
  return {
    incidentId: row.id,
    created: false,
    rev: Number(row.rev),
    severity: row.severity,
  };
}

// ─── update(severity/文案变化 → rev++)────────────────────────────────

export interface UpdateIncidentResult {
  updated: boolean;
  rev: number;
}

/**
 * bump incident rev(condition.level 变导致 severity/文案变化时)。CAS WHERE status<>'resolved'。
 * 仅更新事故审计投影；不触发用户通知。
 */
export async function updateIncident(
  incidentId: string,
  fields: { severity: IncidentSeverity; userTitle: string; userMessage: string; opsDetail: string | null },
  client: PoolClient,
): Promise<UpdateIncidentResult> {
  const r = await client.query<{ rev: string }>(
    `UPDATE incidents
        SET severity = $2, user_title = $3, user_message = $4, ops_detail = $5,
            rev = rev + 1, updated_at = NOW()
      WHERE id = $1::bigint AND status <> 'resolved'
      RETURNING rev::text AS rev`,
    [incidentId, fields.severity, fields.userTitle, fields.userMessage, fields.opsDetail],
  );
  if (r.rows.length === 0) return { updated: false, rev: 0 };
  const rev = Number(r.rows[0].rev);
  return { updated: true, rev };
}

// ─── resolve ─────────────────────────────────────────────────────────

export interface ResolveIncidentResult {
  resolved: boolean;
  rev: number;
  /**
   * 批1b F8:该 incident 下存在 status='deploying' 的 release request → resolve **推迟**
   * (deferred=true, resolved=false, 不改 incident)。部署已在途,resolve 与 deploying 非真互斥:
   * probe 抢先关 incident 会与 deployed/deploy_failed receipt 竞态。调用方 sweeper/reconciler
   * 对 resolved=false 天然容忍(下轮重试);admin 路径据 deferred 单独回报"部署中不可 resolve"。
   */
  deferred?: boolean;
}

/**
 * resolve incident(CAS:WHERE status<>'resolved',幂等)。rev++、置 resolved_at/resolve_source。
 * 同事务写 resolved delivery(供 sweeper 推恢复通知)。
 *
 * H2-cancel(收尾批 A2):**同事务**把该 incident 的活跃修复推进 cancel_requested——
 * incident 已恢复/关闭,不该再让 codex 继续改生产。范围:
 *   - pending/dispatched/acked/running → cancel_requested(逐行 repair_event kind='cancel')。
 *     `pending` 也走 cancel_requested 而非直接 cancelled:关闭派单竞态(dispatcher 可能
 *     已 POST 未 markDispatched;个人版可能已接单),由 sweeper postCancel 统一走远端确认。
 *   - `verifying` 不取消(成功归因路径,verify fence 自会裁决)。
 * 后续驱动(postCancel → cancelling → cancelled,失联 fail-closed)在 sweeper 既有 cancel 流。
 */
export async function resolveIncident(
  incidentId: string,
  source: ResolveSource,
  client: PoolClient,
): Promise<ResolveIncidentResult> {
  return resolveIncidentGuarded(incidentId, source, client, false);
}

/**
 * probe 专用 resolve:condition 翻 false 且**无 verifying repair** 时才收口。
 * verifying 是 codex 归因的裁决窗口——sweeper 在同一事务里做
 * `repair=succeeded + resolveIncident(source='codex')`;probe 在窗口内抢先
 * resolve 会把自愈成功永久记成 probe 恢复(incident.resolve_source 是归因与
 * 0137 用户通知门的读取源)。守卫必须钉在同一条 UPDATE 里:先 SELECT 判
 * verifying 再 UPDATE 是 TOCTOU——判定与 resolve 之间 repair 可能刚进
 * verifying。CAS 落空不是错误:repair 离开 verifying(succeeded 路径 sweeper
 * 已同事务 resolve;failed/inconclusive 终态后行不再 verifying)后,下一轮
 * reconciler 的 probe resolve 自然收口,无死锁。
 * admin/suppression/codex 路径不走本函数(admin 收口必须能压过 verifying)。
 */
export async function resolveIncidentByProbe(
  incidentId: string,
  client: PoolClient,
): Promise<ResolveIncidentResult> {
  return resolveIncidentGuarded(incidentId, "probe", client, true);
}

async function resolveIncidentGuarded(
  incidentId: string,
  source: ResolveSource,
  client: PoolClient,
  skipWhileVerifying: boolean,
): Promise<ResolveIncidentResult> {
  // 批1b F8:该 incident 下存在 status='deploying' 的 release request → **推迟 resolve**。
  // 部署已在途(个人版执行权威),resolve×deploying 非真互斥:probe/auto 抢先关 incident 会与
  // deployed/deploy_failed/deploy_unknown receipt 竞态,把归因/熔断裁决打乱。任何 mutation 之前
  // 就返回 deferred,连 codex_repairs cancel_requested 也不做(部署中的 repair 不得被撤)。
  const deploying = await client.query<{ one: number }>(
    `SELECT 1 AS one FROM selfheal_release_requests rr
       JOIN codex_repairs cr ON cr.id = rr.repair_id
      WHERE cr.incident_id = $1::bigint AND rr.status = 'deploying'
      LIMIT 1`,
    [incidentId],
  );
  if (deploying.rows.length > 0) {
    return { resolved: false, rev: 0, deferred: true };
  }
  const r = await client.query<{ rev: string }>(
    `UPDATE incidents
        SET status = 'resolved', resolved_at = NOW(), resolve_source = $2,
            rev = rev + 1, updated_at = NOW()
      WHERE id = $1::bigint AND status <> 'resolved'
        AND ($3::boolean = FALSE OR NOT EXISTS (
              SELECT 1 FROM codex_repairs r
               WHERE r.incident_id = incidents.id
                 AND (
                   -- tier2 归因窗口:done→verifying 期间让位给 codex 收口。
                   r.status = 'verifying'
                   -- tier1 全活跃窗口:动作执行期(pending..running)也让位——
                   -- 动作刚重启服务、monitor 抢先写 false 时,probe 不能在
                   -- machine done 之前把 incident 关掉(否则 done 必 409)。
                   OR (r.tier = 'tier1'
                       AND r.status IN ('pending','dispatched','acked','running'))
                 )))
      RETURNING rev::text AS rev`,
    [incidentId, source, skipWhileVerifying],
  );
  if (r.rows.length === 0) return { resolved: false, rev: 0 };
  const rev = Number(r.rows[0].rev);
  // H2-cancel:活跃修复 → cancel_requested(同事务;verifying 有意不含)。
  // 批1b:排除有 **deploying** 状态 release request 的 repair —— 部署已在途,不能中途
  // 撤销(个人版是执行权威,结果由 receipt 裁决;与 adminReleaseRepair 唯一活跃约束闭合)。
  // queued/accepted 的请求会在下方同事务置 cancelled,其 repair 仍走 cancel_requested,
  // cancel webhook 由现有 sweeper cancel 通道投递(body 带 rrid,§3.2 兼取消 release job)。
  const cancelled = await client.query<{ id: string }>(
    `UPDATE codex_repairs
        SET status = 'cancel_requested', updated_at = NOW()
      WHERE incident_id = $1::bigint
        AND status IN ('pending','dispatched','acked','running')
        AND NOT EXISTS (
          SELECT 1 FROM selfheal_release_requests rr
           WHERE rr.repair_id = codex_repairs.id AND rr.status = 'deploying'
        )
      RETURNING id::text AS id`,
    [incidentId],
  );
  if (cancelled.rows.length > 0) {
    await client.query(
      `INSERT INTO codex_repair_events (repair_id, kind, message, detail)
       SELECT rid, 'cancel', $2, '{}'::jsonb
         FROM unnest($1::bigint[]) AS rid`,
      [cancelled.rows.map((row) => row.id), "incident resolved — cancel requested"],
    );
  }
  // 批1b F2:只对**个人版从未收到**的 queued 请求(delivered_at IS NULL)直接 CAS cancelled
  //(乐观撤单安全:个人版侧无对应 release job)。`accepted` 请求个人版已 202 收下,可能已
  // pre-claim/在途——**不**在此单方置 cancelled(否则与个人版权威分叉);其 repair 已随上方
  // cancel_requested 进 cancel 流,由 sweeper postCancel 拿 releaseCancel 裁决收口(cancelled/
  // not_found→置 cancelled;too_late→留给 receipt)。deploying 早在函数首已 defer,不到这里。
  await client.query(
    `UPDATE selfheal_release_requests rr
        SET status = 'cancelled', updated_at = NOW(), resolved_at = NOW(), resolved_by = $2
       FROM codex_repairs cr
      WHERE rr.repair_id = cr.id AND cr.incident_id = $1::bigint
        AND rr.status = 'queued' AND rr.delivered_at IS NULL`,
    [incidentId, source],
  );
  return { resolved: true, rev };
}
