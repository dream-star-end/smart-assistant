/**
 * 审计/事件表统一 retention(审计体系整改批)。
 *
 * 动机:评审发现核心审计表全部无清理(admin_audit/agent_audit/compute_host_audit/
 * turn_traces/rate_limit_events 无界增长),而外围事件表反而各自长了 sweeper
 * (account_refresh_events 28d / provider_health 30min / wechat_audit 7d)。
 * 本模块把"哪张表保留多久"收敛为单一权威注册表 + 一个每日 sweeper,新增事件表
 * 只需在注册表加一行,不再各自造轮子。
 *
 * 政策取值:
 *   - security_events   180d  安全复盘窗口(半年足够;有告警面做实时性)
 *   - agent_audit        90d  工具失败遥测,排障价值随时间衰减
 *   - agent_tool_rollup_reports 90d 工具成功/失败聚合;counts 由 FK 级联清理
 *   - compute_host_audit 90d  遥测已退出本表(0129),剩真实生命周期事件,量级小,
 *                             90d 覆盖"host 出事回看历史"场景
 *   - turn_traces        90d  请求ID→用户/会话反查,计费争议窗口内必须在
 *   - rate_limit_events  30d  限流命中信号,只喂告警聚合
 *   - skill_retrieval_shadow_events 30d 技能检索 shadow 排名/使用弱信号
 *   - prompt_queue_mutations 30d 队列幂等/冲突审计,覆盖常见离线重放窗口
 *   - connector_write_ledger 90d  写确认账本**终态**行(带 status 谓词;活跃态不删)
 *   - plugin_automation_runs 90d  无人值守回复终态审计;生成/发送中状态不删
 *   - plugin_automation_rules 90d 已软删规则;仅在关联运行审计全部离场后删除
 *   - refresh_tokens     过期后 30d  auth 死行回收(列=expires_at;revoked 未过期行
 *                             保留给重用检测,见注册表内注释)
 *   - admin_alert_outbox 90d  告警投递队列 sent/failed 终态行(带 status 谓词)
 *   - admin_audit        永久  合规审计,显式登记在 PERMANENT_AUDIT_TABLES,
 *                             不允许出现在删除政策里(sweeper 有 fail-fast 断言)
 *   - account_refresh_events / provider_health 已有各自 sweeper,不重复纳管(避免双清理权威)
 *   - wechat_audit **例外**:0066 迁移与旧注释都声称"daemon 定期 DELETE WHERE received_at
 *     < NOW-7d",但全仓无任何 DELETE FROM wechat_audit —— 声明的 sweeper 从未实现(无界增长)。
 *     且 received_at 是 BIGINT epoch-ms(非 timestamptz),用不了本表的通用 TTL 策略。故在
 *     retentionRegistry.ts 登记为 `deferred`(带 owner+到期日),由 D3 反向对账门盯住,
 *     待 wechat 子系统补真实 bespoke sweeper 后转正。
 *
 * 运维:COMMERCIAL_AUDIT_RETENTION_SWEEP_DISABLED=1 一键关停(UX 铁律:限流/清理类
 * 默认宽松 + env 可回滚)。天数可经 COMMERCIAL_AUDIT_RETENTION_OVERRIDES 覆盖,
 * 格式 `table=days,table=days`(只允许注册表内的表,防 env 注入任意表名)。
 */

import { retentionOverrides } from "../configRegistry/telemetrySettings.js";
import { query } from "../db/queries.js";

export interface RetentionPolicy {
  /** 表名(标识符来自本常量表,永不来自用户输入——SQL 内直接拼接的前提) */
  table: string;
  /** 时间列名(同上,常量) */
  column: string;
  days: number;
  /**
   * 可选附加 WHERE 谓词(**常量,来自本注册表,永不来自用户输入**——SQL 直接拼接的前提)。
   * 用于只清"终态"行的表(如 connector_write_ledger:活跃态行仍持 params 密文,
   * 由 connectorSweeper 转终态后才可删)。
   */
  predicate?: string;
}

export const AUDIT_RETENTION_POLICIES: readonly RetentionPolicy[] = [
  { table: "security_events", column: "created_at", days: 180 },
  { table: "agent_audit", column: "occurred_at", days: 90 },
  // OCV5-561 Muse job audit (prompt preview + outcome); rate limits only look back one day.
  { table: "muse_media_jobs", column: "queued_at", days: 180 },
  // OCV5-1206 Google Flow job audit (prompt sha256 + billing snapshot).
  { table: "flow_media_jobs", column: "queued_at", days: 180 },
  // OCV5-591 media studio activity log / push source.
  { table: "studio_events", column: "ts", days: 180 },
  { table: "agent_tool_rollup_reports", column: "created_at", days: 90 },
  { table: "compute_host_audit", column: "ts", days: 90 },
  { table: "turn_traces", column: "created_at", days: 90 },
  { table: "rate_limit_events", column: "created_at", days: 30 },
  { table: "skill_retrieval_shadow_events", column: "created_at", days: 30 },
  { table: "prompt_queue_mutations", column: "created_at", days: 30 },
  { table: "product_friction_events", column: "updated_at", days: 30 },
  { table: "turn_runtime_observations", column: "observed_at", days: 90 },
  { table: "turn_upstream_performance", column: "observed_at", days: 90 },
  { table: "telemetry_metric_rollups", column: "bucket_start", days: 180 },
  // OCV5-424 0306: shared pool policy transition audit, kept 30 days (docs/ocv5-424-pool-policy.md;
  // pool_events_at_idx serves the sweep).
  { table: "pool_events", column: "at", days: 30 },
  { table: "response_rating_nudges", column: "updated_at", days: 180 },
  { table: "telemetry_readiness_evidence", column: "created_at", days: 180 },
  { table: "memory_usage_events", column: "observed_at", days: 30 },
  { table: "image_generation_attempts", column: "started_at", days: 30, predicate: "outcome<>'pending'" },
  { table: "selfheal_wecom_inbound_dedupe", column: "received_at", days: 90 },
  // 0279(2026-09-08):外接 API-key 请求的用户消息审计(最后一条用户输入 ≤4KB + 请求指纹
  // + 结果)。管理员裁定 90 天,与 agent_audit 同档;仅 admin 可读。
  { table: "api_key_message_audit", column: "created_at", days: 90 },
  // P1#11:连接器写账本 90 天终态 retention 统一收口到这里(connectorSweeper 只做
  // 活跃→终态转换,不再自删)。谓词保证只删终态行——活跃态(pending/approved/executing)
  // 仍持 params 密文,绝不在此删除。
  {
    table: "connector_write_ledger",
    column: "created_at",
    days: 90,
    predicate: "status IN ('succeeded','failed','unknown','expired','denied')",
  },
  {
    table: "plugin_automation_runs",
    column: "finished_at",
    days: 90,
    predicate: "status IN ('succeeded','skipped','failed','unknown')",
  },
  {
    table: "plugin_automation_rules",
    column: "deleted_at",
    days: 90,
    predicate:
      "deleted_at IS NOT NULL AND NOT EXISTS (" +
      "SELECT 1 FROM plugin_automation_runs par WHERE par.rule_id = plugin_automation_rules.id)",
  },
  // 2026-07-16 巡检批:本注册表是仓内 retention 的单一权威,收口范围从"审计/事件表"
  // 扩到"无自有 sweeper 的有界状态表"——与其为下面两张表各造一个清理调度器(第二机制),
  // 不如沿用同一注册表 + 同一 sweeper。
  //
  // refresh_tokens:巡检发现全库 3.9 万行中 97% 是过期/吊销死行(最老 04-20),全仓无
  // 任何删除路径。谓词按 expires_at 过期 30d 才删:revoked 未过期的行**故意保留**——
  // 旋转家族的"吊销 token 被重用 → 撤全家族"防盗检测依赖能查到该行,等自然过期再入围。
  { table: "refresh_tokens", column: "expires_at", days: 30 },
  // admin_alert_outbox:投递队列的 sent/failed 终态行此前无任何回收。pending/带
  // next_attempt_at 的活跃行绝不在此删除(谓词钉死终态)。
  {
    table: "admin_alert_outbox",
    column: "created_at",
    days: 90,
    predicate: "status IN ('sent','failed')",
  },
  // OCV5-832 / OCV5-856: browser_handoff 待拍板持久表(默认 30min 过期)。
  // 过期后保留 30 天(覆盖幂等重放与排障回溯)，随后由 auditRetentionSweeper 定期清理；
  // 未过期的活跃 pending 行绝不删除(expires_at < NOW() - 30d 自然兜底)。
  {
    table: "pending_browser_handoffs",
    column: "expires_at",
    days: 30,
  },
  // OCV5-885: context compaction & prompt context decision observability events (90d TTL, aligned with turn_runtime_observations).
  {
    table: "context_eval_events",
    column: "observed_at",
    days: 90,
  },
  // OCV5-890 / OCV5-913 (0350/0354): terminal multipart CAS upload sessions (30d TTL; active 'open' uploads never swept).
  // Note: `session_placement_migrations` is intentionally excluded from TTL deletion and registered as
  // DURABLE in `retentionRegistry.ts` because `migrationCoordinator.ts` relies on reading back authoritative
  // terminal (`committed`/`aborted`) rows during post-crash credential/ExecEnv reconciliation.
  {
    table: "artifact_blob_uploads",
    column: "updated_at",
    days: 30,
    predicate: "status IN ('completed','aborted')",
  },
  // OCV5-1176 (20261210002000): organization-scoped governance audit events (member/team/invite/role
  // changes). Kept 365d — one full governance review year — then swept like other audit streams.
  {
    table: "org_audit_events",
    column: "created_at",
    days: 365,
  },
] as const;

/** 显式声明永久保留的审计表——出现在删除政策里=编程错误。 */
export const PERMANENT_AUDIT_TABLES: readonly string[] = ["admin_audit"] as const;

/**
 * v5 自愈体系(RFC §7 [解 M-retention])运维业务账本 —— **永久保留(ops-ledger 档)**。
 *
 * incident/repair 账本是独立运维业务账本,**不冒充 admin_audit 合规域**(那是人类管理员
 * 操作留痕),自成 'ops-ledger':为满足"永久可回溯"整链(核心账本 + 进度时间线 + 投递/
 * 收件人快照)一律不删(repair 量级小,无存储压力)。
 *
 * 与 TTL policies(会 DELETE)、PERMANENT_AUDIT_TABLES **三者互斥**,由下方 fail-fast 断言强制:
 * 任一 ops-ledger 表若被误加进删除政策或与合规永久表重名,resolveRetentionPolicies 抛错拒启。
 */
export const PERMANENT_OPS_LEDGER_TABLES: readonly string[] = [
  // OCV5-1381: keep consumed epochs and per-user volume proofs together.
  // Expiring either would lose replay protection or the restored startup baseline.
  "v5_move_batches",
  "v5_move_bindings",
  // OCV5-746 / OCV5-749: native usage boundaries, turn receipt uniqueness, and drift
  // verification run + alert deduplication ledgers must survive master restarts.
  "remote_native_threads",
  "remote_native_turns",
  "remote_driver_verification_runs",
  "incidents",
  "codex_repairs",
  "codex_repair_events",
  "incident_recipients",
  "incident_deliveries",
  "selfheal_user_impact_evidence",
  "selfheal_user_notice_proposals",
  "selfheal_user_notice_recipients",
  // 批D D3:自愈放行请求账本。量小、账本性质(与 codex_repairs 同档),永久可回溯放行
  // 决策链,不删。
  "selfheal_release_requests",
  // 每个 release fuse epoch（含尚未裁决的 pending uncertainty）都是永久防重放/
  // 防丢失栅栏；删除会让迟到 callback 重拉闸或让并发 epoch 消失。
  "selfheal_release_fuse_epochs",
  // 0213 默认模型迁移的精确 before-image + 条件补偿栅栏。量小且属于发布运维账本,
  // 永久保留以证明迁移/补偿未覆盖迁移后的用户选择。
  "model_default_transition_snapshots",
  // 0214 旧模型下线的 catalog/pricing 精确 before-image。证明下线只做 disabled+hidden、
  // 从未 retired，并为条件补偿提供不可变比对锚点。
  "model_legacy_disable_snapshots",
  // 2026-09-05 OCV5-113: migration before-images / release verification /
  // P0 containment debt. Same class as model_default_transition_snapshots —
  // small, immutable ops ledgers; deleting them would drop rollback proof.
  "model_dsv4pro_transition_snapshots",
  // 2026-10-06 OCV5-322: before-images of the 0296 MiniMax-M3 / gpt-5.6-sol transition (rollback proof).
  "model_0296_transition_snapshots",
  "model_flash_opencode_subject_snapshots",
  "model_flash_opencode_transition",
  "model_k3_256k_transition",
  "model_pricing_0234_backup",
  "model_pricing_0238_backup",
  "model_pricing_0245_backup",
  "model_pricing_0256_backup",
  // 2026-09-06 selfhost sync: 0269/0270 Cursor repricing before-images. Same class —
  // the exact manual-compensation anchor named in each migration header.
  "model_pricing_0269_backup",
  "model_pricing_0270_backup",
  // 2026-09-03 Cursor cache-write repricing before-image. Handmade live table,
  // same class as the other model_pricing_*_backup ledgers: permanent rollback
  // proof. Do not DROP or TTL.
  "model_pricing_0903_cw_backup",
  // 2026-10-14 OCV5-392: ids of usage_records rows 0304 backfilled with workload
  // 'auto_dream' (old value NULL by construction). Rollback anchor for
  // db/rollbacks/0304_billing_workload_column.sql; same class as the backups above.
  "billing_workload_0304_backup",
  "emergency_containment_authorizations",
  "emergency_containment_debts",
  "verification_runs",
  "verification_sponsored_requests",
  "release_verification_evidence",
  "release_egress_transitions",
] as const;

// 模块加载即校验:合规永久表与运维永久账本表名不得重叠(命名域彻底分离,防混淆)。
{
  const overlap = PERMANENT_OPS_LEDGER_TABLES.filter((t) => PERMANENT_AUDIT_TABLES.includes(t));
  if (overlap.length > 0) {
    throw new Error(
      `[auditRetention] ops-ledger 永久表与合规审计永久表重叠: ${overlap.join(",")} — 命名域必须分离`,
    );
  }
}

export const AUDIT_RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface AuditRetentionSweeperHandle {
  /** 停止新 tick，并等待当前 tick 离开共享数据域。 */
  stop(): Promise<void>;
  /** 测试/运维用:立即跑一轮,返回 per-table 删除行数。 */
  runNow(): Promise<Record<string, number>>;
}

export interface AuditRetentionSweeperOptions {
  intervalMs?: number;
  /** 首次 boot 立即异步跑一轮(默认 false；不会阻塞 gateway 启动)。 */
  runOnStart?: boolean;
  onError?: (table: string, err: unknown) => void;
  /** env 覆盖串,默认读 process.env.COMMERCIAL_AUDIT_RETENTION_OVERRIDES。 */
  overrides?: string;
  /** 测试用注入:覆盖默认的 DELETE 执行(便于无 DB 单元测试;同 refreshEventsSweeper 惯例)。 */
  purgeFn?: (p: RetentionPolicy) => Promise<number>;
  /** 测试用注入:覆盖 session_goals 终态清理(默认 = sweepTerminalSessionGoals)。 */
  sessionGoalsPurgeFn?: () => Promise<number>;
  /** 测试用注入:覆盖 wechat_audit 7 天清理(默认 = sweepWechatAudit)。 */
  wechatAuditPurgeFn?: () => Promise<number>;
}

function defaultOnError(table: string, err: unknown): void {
  // eslint-disable-next-line no-console
  console.warn(`[auditRetentionSweeper] purge ${table} failed:`, err);
}

/** 解析 env 覆盖串;未注册的表名忽略并 warn(不给 env 开任意表删除的口子)。 */
export function resolveRetentionPolicies(overrides?: string): RetentionPolicy[] {
  const map = new Map(AUDIT_RETENTION_POLICIES.map((p) => [p.table, { ...p }]));
  const raw = overrides ?? retentionOverrides();
  for (const pair of raw.split(",")) {
    const [table, daysStr] = pair.split("=").map((s) => s?.trim());
    if (!table) continue;
    const days = Number(daysStr);
    const p = map.get(table);
    if (!p) {
      // eslint-disable-next-line no-console
      console.warn(`[auditRetentionSweeper] override 忽略未注册表: ${table}`);
      continue;
    }
    if (Number.isFinite(days) && days >= 1) p.days = Math.floor(days);
  }
  const resolved = [...map.values()];
  // fail-fast 断言:永久表(合规审计 + 运维账本)绝不允许出现在删除政策里(防未来误加)。
  for (const p of resolved) {
    if (PERMANENT_AUDIT_TABLES.includes(p.table)) {
      throw new Error(`[auditRetentionSweeper] ${p.table} 声明为永久保留(合规审计),禁止配置删除政策`);
    }
    if (PERMANENT_OPS_LEDGER_TABLES.includes(p.table)) {
      throw new Error(`[auditRetentionSweeper] ${p.table} 声明为永久保留(ops-ledger 运维账本),禁止配置删除政策`);
    }
  }
  return resolved;
}

async function purgeTable(p: RetentionPolicy): Promise<number> {
  // 标识符与谓词均来自常量注册表(resolveRetentionPolicies 已过滤 env 注入,
  // env 只能改 days、不能改 table/column/predicate),可安全拼接。
  const extra = p.predicate ? ` AND (${p.predicate})` : "";
  const r = await query(
    `DELETE FROM ${p.table} WHERE ${p.column} < NOW() - ($1 || ' days')::interval${extra}`,
    [String(p.days)],
  );
  return r.rowCount ?? 0;
}

/** session_goals 终态离场窗口(天)与单 tick 批量上限。 */
export const SESSION_GOALS_SWEEP_DAYS = 90;
export const SESSION_GOALS_SWEEP_BATCH = 5000;

/**
 * 批D D3:session_goals **终态行离场**(bespoke sweep,由 auditRetentionSweeper tick 驱动)。
 *
 * session_goals.session_id FK 到 client_sessions ON DELETE CASCADE,但 client_sessions 仅
 * **软删**(deleted_at),从不硬删 → 终态目标行会随软删会话无限滞留。清理规则:status 为终态
 * (completed/cleared)且(会话已软删 **或** 该目标 90d 未再变更)。幂等 + 单 tick 批量上限
 * (CTE LIMIT,避免长事务)。90d 覆盖计费/归因回看窗口,终态目标无长期保留价值。
 *
 * 为何不进 AUDIT_RETENTION_POLICIES:那是"单列时间 TTL",本清理需 JOIN client_sessions 读
 * deleted_at,属 bespoke 形态;为不新增独立调度器(会触发 scheduler 隔离门,需改部署白名单),
 * 挂在已在册的 auditRetentionSweeper tick 内执行。在 retentionRegistry.ts 登记为 bespoke-sweeper。
 */
export async function sweepTerminalSessionGoals(
  runQuery: (sql: string, params: unknown[]) => Promise<{ rowCount: number | null }>,
  days = SESSION_GOALS_SWEEP_DAYS,
  batch = SESSION_GOALS_SWEEP_BATCH,
): Promise<number> {
  const sql = `
    WITH victims AS (
      SELECT sg.session_id
        FROM session_goals sg
        JOIN client_sessions cs ON cs.id = sg.session_id
       WHERE sg.status IN ('completed','cleared')
         AND (cs.deleted_at IS NOT NULL
              OR sg.updated_at < NOW() - ($1 || ' days')::interval)
       LIMIT $2
    )
    DELETE FROM session_goals sg
     USING victims v
     WHERE sg.session_id = v.session_id`;
  const r = await runQuery(sql, [String(days), batch]);
  return r.rowCount ?? 0;
}

/** wechat_audit 保留窗口(天)与单 tick 批量上限。 */
export const WECHAT_AUDIT_SWEEP_DAYS = 7;
export const WECHAT_AUDIT_SWEEP_BATCH = 5000;

/**
 * OCV5-537(DAT-8):wechat_audit 入站原始 payload 审计的 7 天离场。0066 迁移与旧注释一直声称
 * "daemon 定期 DELETE WHERE received_at < NOW-7d",但从未实现(无界增长)。received_at 是
 * BIGINT epoch-ms,用不了单列 timestamptz TTL,故按 session_goals 的做法挂在本 tick 内。
 * 7 天之后 (account_id, message_id) 去重随之失效,与 0066 的原始设计一致。
 */
export async function sweepWechatAudit(
  runQuery: (sql: string, params: unknown[]) => Promise<{ rowCount: number | null }>,
  days = WECHAT_AUDIT_SWEEP_DAYS,
  batch = WECHAT_AUDIT_SWEEP_BATCH,
): Promise<number> {
  const sql = `
    DELETE FROM wechat_audit
     WHERE ctid IN (
       SELECT ctid FROM wechat_audit
        WHERE received_at < (EXTRACT(EPOCH FROM NOW()) * 1000)::bigint - $1::bigint * 86400000
        LIMIT $2)`;
  const r = await runQuery(sql, [String(days), batch]);
  return r.rowCount ?? 0;
}

export function startAuditRetentionSweeper(
  opts: AuditRetentionSweeperOptions = {},
): AuditRetentionSweeperHandle {
  const interval = Math.max(60_000, opts.intervalMs ?? AUDIT_RETENTION_INTERVAL_MS);
  const onError = opts.onError ?? defaultOnError;
  const purgeFn = opts.purgeFn ?? purgeTable;
  const sessionGoalsPurgeFn =
    opts.sessionGoalsPurgeFn ??
    (() => sweepTerminalSessionGoals((sql, params) => query(sql, params)));
  const wechatAuditPurgeFn =
    opts.wechatAuditPurgeFn ?? (() => sweepWechatAudit((sql, params) => query(sql, params)));
  const policies = resolveRetentionPolicies(opts.overrides);
  let stopped = false;
  let inflight: Promise<Record<string, number>> | null = null;

  async function runOneTick(): Promise<Record<string, number>> {
    const deleted: Record<string, number> = {};
    for (const p of policies) {
      if (stopped) break;
      try {
        deleted[p.table] = await purgeFn(p);
      } catch (err) {
        onError(p.table, err);
        deleted[p.table] = -1;
      }
    }
    // bespoke:session_goals 终态离场(JOIN client_sessions,非单列 TTL,故不在 policies 里)。
    if (!stopped) {
      try {
        deleted["session_goals"] = await sessionGoalsPurgeFn();
      } catch (err) {
        onError("session_goals", err);
        deleted["session_goals"] = -1;
      }
    }
    if (!stopped) {
      try {
        deleted.wechat_audit = await wechatAuditPurgeFn();
      } catch (err) {
        onError("wechat_audit", err);
        deleted.wechat_audit = -1;
      }
    }
    const summary = Object.entries(deleted)
      .filter(([, n]) => n !== 0)
      .map(([t, n]) => `${t}=${n}`)
      .join(" ");
    if (summary) {
      // eslint-disable-next-line no-console
      console.log(`[auditRetentionSweeper] purged: ${summary}`);
    }
    return deleted;
  }

  function runSerializedTick(): Promise<Record<string, number>> {
    if (stopped) return Promise.resolve({});
    if (inflight) return inflight;
    const tick = runOneTick();
    inflight = tick;
    void tick.then(
      () => { if (inflight === tick) inflight = null; },
      () => { if (inflight === tick) inflight = null; },
    );
    return tick;
  }

  const timer = setInterval(() => {
    if (stopped) return;
    void runSerializedTick();
  }, interval);
  if (typeof timer.unref === "function") timer.unref();

  if (opts.runOnStart) void runSerializedTick();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (inflight) await inflight;
    },
    runNow: runSerializedTick,
  };
}
