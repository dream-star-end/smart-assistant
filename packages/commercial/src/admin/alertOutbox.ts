/**
 * T-63 — 告警 outbox:durable fan-out 队列。
 *
 * 核心 API:
 *   - enqueueAlert(event)  fan-out 到所有订阅的 channels(过滤 severity + event_types + 静默)
 *   - claimReadyAlerts()   dispatcher 捞 status IN(pending, failed) 且 next_attempt_at <= now 的
 *   - markSent / markFailed
 *
 * 去重:
 *   - dedupe_key 非空时:PG 唯一约束 idx_aao_dedupe_pending 保证同 (channel, dedupe_key)
 *     只有一条 pending/failed 行。ON CONFLICT DO NOTHING 忽略重复 enqueue。
 *   - 已 sent / suppressed 的行不参与冲突判定,即"5 分钟前发过一次,现在再发一次"不会被误挡。
 *     业务层自己控制 dedupe_key 的时间窗口编码(例如 'account_pool.all_down:2026-04-23T09:00').
 *   - 明确设置 dedupe_all_statuses=true 的周期事件按 key 跨 sent/suppressed 状态去重。
 *
 * 静默:
 *   - enqueueAlert 时一次性查 admin_alert_silences 判定 → 命中则 status='suppressed',
 *     attempts=0,next_attempt_at=NOW(),不再重试。
 *
 * 重试:
 *   - dispatcher markFailed 时用指数退避:min(60s * 2^attempts, 30min),上限重试 10 次后放弃(status=failed, 不再 claim)
 */

import type { PoolClient } from "pg";
import { query, tx } from "../db/queries.js";
import type { Severity } from "../db/alertSubscriptions.js";
import type { AlertEventInput, SilenceMatcher } from "../db/alertEnqueue.js";
export {
  enqueueAlert, safeEnqueueAlert, findActiveSilence,
  resolveAdminAlertInboxCategory, resolveAdminAlertThreadKey,
  type AlertEventInput, type EnqueueResult,
} from "../db/alertEnqueue.js";
import { writeCondition, coerceConditionLevel } from "../selfheal/conditions.js";

export type AlertStatus = "pending" | "sent" | "failed" | "suppressed" | "skipped";

/** 最大重试次数,超过 status=failed 不再 claim(人工介入或 UI 可手动 retry)。 */
export const MAX_ATTEMPTS = 10;

export interface OutboxRowView {
  id: string;
  event_type: string;
  severity: Severity;
  status: AlertStatus;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  channel_id: string | null;
  attempts: number;
  last_error: string | null;
  next_attempt_at: string;
  created_at: string;
  sent_at: string | null;
}

export interface OutboxDispatchRow extends OutboxRowView {
  /** 关联 channel 的部分字段(单表 JOIN,省 dispatcher 再查一次) */
  channel: {
    id: string;
    channel_type: string;
    label: string;
    enabled: boolean;
    activation_status: string;
    has_context_token: boolean;
  } | null;
}

function parsePayload(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  return {};
}

// ─── dispatcher API ──────────────────────────────────────────────────

/**
 * 捞 ready 的 outbox 行,按 next_attempt_at 顺序。
 * LIMIT 避免一口气吃太多行。调用方在 worker loop 里反复调。
 *
 * `channelType`(可选):只认领关联通道 channel_type 等于该值的行。**单一 claim
 * 权威源**,不派生并行 claim 函数。用于类型分区的 dispatcher —— 每个 dispatcher 只
 * 认领自己能处理的类型,消除"类型无关 claim 让 A dispatcher 误碰 B 类型行"的 split-brain。
 *   - 不传(undefined):认领所有类型(含 channel 已删的 NULL 行 → markFailed 'channel missing'),
 *     保持既有 iLink/telegram catch-all worker 语义不变。
 *   - 传 'wecom_bot' 单值 / ['wecom_bot','wecom_aibot'] 数组:仅认领这些类型的行
 *     (channel 已删的 NULL 行不匹配 → 由 CASCADE 删除,不需认领)。数组用 = ANY()
 *     支持一个 dispatcher 认领多种同族类型(企微 webhook + 智能机器人长连接)。
 */
export async function claimReadyAlerts(
  limit = 20,
  channelType?: string | readonly string[],
): Promise<OutboxDispatchRow[]> {
  const params: unknown[] = [MAX_ATTEMPTS, limit];
  let typeClause = "";
  if (channelType !== undefined) {
    if (Array.isArray(channelType)) {
      // 空数组按「认领无」处理(避免 = ANY('{}') 认领全部的反直觉语义)。
      if (channelType.length === 0) return [];
      params.push(channelType);
      typeClause = `AND c.channel_type = ANY($${params.length}::text[])`;
    } else {
      params.push(channelType);
      typeClause = `AND c.channel_type = $${params.length}`;
    }
  }
  const r = await query<Record<string, unknown>>(
    `SELECT o.id::text AS id,
            o.event_type, o.severity, o.status,
            o.title, o.body, o.payload,
            o.channel_id::text AS channel_id,
            o.attempts, o.last_error,
            o.next_attempt_at, o.created_at, o.sent_at,
            c.id::text AS c_id,
            c.channel_type AS c_type,
            c.label AS c_label,
            c.enabled AS c_enabled,
            c.activation_status AS c_status,
            (c.context_token IS NOT NULL AND length(c.context_token) > 0) AS c_has_ctx
       FROM admin_alert_outbox o
       LEFT JOIN admin_alert_channels c ON c.id = o.channel_id
      WHERE o.status IN ('pending', 'failed')
        AND o.next_attempt_at <= NOW()
        AND o.attempts < $1
        ${typeClause}
      ORDER BY o.next_attempt_at ASC, o.id ASC
      LIMIT $2`,
    params,
  );
  return r.rows.map(toDispatchRow);
}

function toDispatchRow(r: Record<string, unknown>): OutboxDispatchRow {
  const base: OutboxRowView = {
    id: String(r.id),
    event_type: r.event_type as string,
    severity: r.severity as Severity,
    status: r.status as AlertStatus,
    title: r.title as string,
    body: r.body as string,
    payload: parsePayload(r.payload),
    channel_id: (r.channel_id as string | null) ?? null,
    attempts: Number(r.attempts ?? 0),
    last_error: (r.last_error as string | null) ?? null,
    next_attempt_at: (r.next_attempt_at as Date).toISOString(),
    created_at: (r.created_at as Date).toISOString(),
    sent_at: r.sent_at ? (r.sent_at as Date).toISOString() : null,
  };
  const channel =
    r.c_id === null || r.c_id === undefined
      ? null
      : {
          id: String(r.c_id),
          channel_type: r.c_type as string,
          label: r.c_label as string,
          enabled: r.c_enabled as boolean,
          activation_status: r.c_status as string,
          has_context_token: Boolean(r.c_has_ctx),
        };
  return { ...base, channel };
}

export async function markSent(id: string | number | bigint): Promise<void> {
  await query(
    `UPDATE admin_alert_outbox SET status = 'sent', sent_at = NOW(), last_error = NULL
      WHERE id = $1 AND status IN ('pending', 'failed')`,
    [String(id)],
  );
}

/**
 * 指数退避 + jitter:attempts+1 后,
 *   next = now + min(60s * 2^attempts, 30min) * (0.8 + random()*0.4)
 *
 * jitter(±20%)用来打散"同一时刻一批告警同时 fail → 同秒重试"的 thundering herd:
 * iLink 侧 5xx 恢复后 N 条 failed 一起到期会瞬间打回去一次,再失败再同步。
 * 乘一个 [0.8, 1.2) 区间的随机因子,让到期时间在目标值 ±20% 内散开。
 *
 * `random()` 每行求值一次(PG 的 VOLATILE 函数语义);不同行会拿到不同随机值,
 * 即使 attempts 相同也不会撞。上限仍是硬 30min * 1.2 = 36min,实际很少触及
 * 因为 attempts ≥ 6 时 60s*2^6=64min 已超过 30min,会被 LEAST 钳住。
 */
export async function markFailed(id: string | number | bigint, err: string): Promise<void> {
  await query(
    `UPDATE admin_alert_outbox
        SET status = 'failed',
            attempts = attempts + 1,
            last_error = $2,
            next_attempt_at = NOW() + LEAST(
              INTERVAL '60 seconds' * POWER(2, attempts),
              INTERVAL '30 minutes'
            ) * (0.8 + random() * 0.4)
      WHERE id = $1 AND status IN ('pending', 'failed')`,
    [String(id), err.slice(0, 1000)],
  );
}

/**
 * 直接往指定 channel 插一条 outbox 行,**绕过订阅 / silence 过滤**。
 *
 * 用途:`/api/admin/alerts/channels/:id/test` —— admin 点"测试"要无条件发到该 channel,
 * 不受 event_types 订阅 / severity_min / silence 窗口影响。enqueueAlert 的 fan-out
 * 语义在这里不合适。
 *
 * 仍受 PG unique partial index idx_aao_dedupe_pending 保护:传 dedupe_key 重复会 DO NOTHING。
 * 测试路径通常用 nonce 保证每次都能落行。
 */
export async function enqueueAlertToChannel(
  channelId: string | number | bigint,
  event: AlertEventInput,
): Promise<{ enqueued: boolean }> {
  const payload = event.payload ?? {};
  const r = await query<{ id: string }>(
    `INSERT INTO admin_alert_outbox(
       event_type, severity, dedupe_key, title, body, payload,
       channel_id, status, next_attempt_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6::jsonb,
       $7::bigint, 'pending', NOW()
     )
     ON CONFLICT (channel_id, dedupe_key)
       WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'failed')
       DO NOTHING
     RETURNING id::text AS id`,
    [
      event.event_type,
      event.severity,
      event.dedupe_key ?? null,
      event.title,
      event.body,
      JSON.stringify(payload),
      String(channelId),
    ],
  );
  return { enqueued: (r.rowCount ?? 0) > 0 };
}

/** 通道 inactive / 删除:把属于它的 pending/failed 行标 skipped。 */
export async function skipPendingForChannel(channelId: string | number | bigint): Promise<number> {
  const r = await query(
    `UPDATE admin_alert_outbox
        SET status = 'skipped', last_error = 'channel disabled or removed', sent_at = NOW()
      WHERE channel_id = $1 AND status IN ('pending', 'failed')`,
    [String(channelId)],
  );
  return r.rowCount ?? 0;
}

// ─── 前端展示 API ─────────────────────────────────────────────────────

export interface ListOutboxInput {
  before?: string | number | bigint;
  limit?: number;
  event_type?: string;
  status?: AlertStatus;
}

export interface ListOutboxResult {
  rows: OutboxRowView[];
  next_before: string | null;
}

export const OUTBOX_DEFAULT_LIMIT = 50;
export const OUTBOX_MAX_LIMIT = 200;
const ID_RE = /^[1-9][0-9]{0,19}$/;
const EVENT_RE = /^[a-z][a-z0-9_]*\.[a-z0-9_]+$/;

export async function listOutbox(input: ListOutboxInput): Promise<ListOutboxResult> {
  let limit = input.limit ?? OUTBOX_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) limit = OUTBOX_DEFAULT_LIMIT;
  if (limit > OUTBOX_MAX_LIMIT) limit = OUTBOX_MAX_LIMIT;

  const where: string[] = [];
  const params: unknown[] = [];
  if (input.before !== undefined) {
    const s = String(input.before);
    if (!ID_RE.test(s)) throw new RangeError("invalid before");
    params.push(s);
    where.push(`id < $${params.length}`);
  }
  if (input.event_type !== undefined) {
    if (!EVENT_RE.test(input.event_type)) throw new RangeError("invalid event_type");
    params.push(input.event_type);
    where.push(`event_type = $${params.length}`);
  }
  if (input.status !== undefined) {
    const allowed: AlertStatus[] = ["pending", "sent", "failed", "suppressed", "skipped"];
    if (!allowed.includes(input.status)) throw new RangeError("invalid status");
    params.push(input.status);
    where.push(`status = $${params.length}`);
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  params.push(limit);

  const r = await query<Record<string, unknown>>(
    // ORDER BY admin_alert_outbox.id —— SELECT 有 \`id::text AS id\`,qualify 避免
    // PG 按 text 别名排(同型 bug 在 users.ts 暴露过)。
    `SELECT id::text AS id, event_type, severity, status, title, body, payload,
            channel_id::text AS channel_id, attempts, last_error,
            next_attempt_at, created_at, sent_at
       FROM admin_alert_outbox
       ${whereClause}
      ORDER BY admin_alert_outbox.id DESC
      LIMIT $${params.length}`,
    params,
  );
  const rows = r.rows.map((row) => ({
    id: String(row.id),
    event_type: row.event_type as string,
    severity: row.severity as Severity,
    status: row.status as AlertStatus,
    title: row.title as string,
    body: row.body as string,
    payload: parsePayload(row.payload),
    channel_id: (row.channel_id as string | null) ?? null,
    attempts: Number(row.attempts ?? 0),
    last_error: (row.last_error as string | null) ?? null,
    next_attempt_at: (row.next_attempt_at as Date).toISOString(),
    created_at: (row.created_at as Date).toISOString(),
    sent_at: row.sent_at ? (row.sent_at as Date).toISOString() : null,
  }));
  const next = rows.length === limit ? rows[rows.length - 1].id : null;
  return { rows, next_before: next };
}

// ─── silences CRUD ──────────────────────────────────────────────────

export interface SilenceRowView {
  id: string;
  matcher: SilenceMatcher;
  starts_at: string;
  ends_at: string;
  reason: string;
  created_by: string | null;
  created_at: string;
  active: boolean;
}

export interface CreateSilenceInput {
  createdBy: bigint | number | string;
  matcher: SilenceMatcher;
  startsAt?: Date;
  endsAt: Date;
  reason: string;
  ip?: string | null;
  userAgent?: string | null;
}

const REASON_RE = /^[^\n\r]{1,200}$/;

export async function createSilence(input: CreateSilenceInput): Promise<SilenceRowView> {
  const starts = input.startsAt ?? new Date();
  if (!(input.endsAt instanceof Date) || input.endsAt.getTime() <= starts.getTime()) {
    throw new RangeError("ends_at must be after starts_at");
  }
  if (!REASON_RE.test(input.reason)) throw new RangeError("reason must be 1-200 chars, single line");
  // matcher 字段白名单 + 类型
  const m = input.matcher ?? {};
  const cleaned: SilenceMatcher = {};
  if (m.event_type !== undefined) {
    if (typeof m.event_type !== "string" || !/^[a-z][a-z0-9_]*\.[a-z0-9_]+$/.test(m.event_type)) {
      throw new RangeError("invalid matcher.event_type");
    }
    cleaned.event_type = m.event_type;
  }
  if (m.severity !== undefined) {
    if (!["info", "warning", "critical"].includes(m.severity)) {
      throw new RangeError("invalid matcher.severity");
    }
    cleaned.severity = m.severity;
  }
  if (m.rule_id !== undefined) {
    if (typeof m.rule_id !== "string" || !/^[a-z][a-z0-9_.]{0,63}$/.test(m.rule_id)) {
      throw new RangeError("invalid matcher.rule_id");
    }
    cleaned.rule_id = m.rule_id;
  }
  if (Object.keys(cleaned).length === 0) {
    throw new RangeError("matcher must have at least one field");
  }

  return tx(async (client: PoolClient) => {
    const r = await client.query<{ id: string; created_at: Date }>(
      `INSERT INTO admin_alert_silences(matcher, starts_at, ends_at, reason, created_by)
       VALUES ($1::jsonb, $2, $3, $4, $5::bigint)
       RETURNING id::text AS id, created_at`,
      [JSON.stringify(cleaned), starts, input.endsAt, input.reason, String(input.createdBy)],
    );
    const row = r.rows[0];

    // 写审计
    const { writeAdminAudit } = await import("./audit.js");
    await writeAdminAudit(client, {
      adminId: input.createdBy,
      action: "alert_silence.create",
      target: `silence:${row.id}`,
      after: { matcher: cleaned, starts_at: starts.toISOString(), ends_at: input.endsAt.toISOString(), reason: input.reason },
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
    });
    return {
      id: row.id,
      matcher: cleaned,
      starts_at: starts.toISOString(),
      ends_at: input.endsAt.toISOString(),
      reason: input.reason,
      created_by: String(input.createdBy),
      created_at: row.created_at.toISOString(),
      active: starts.getTime() <= Date.now() && input.endsAt.getTime() > Date.now(),
    };
  });
}

export async function deleteSilence(
  adminId: bigint | number | string,
  id: string | number | bigint,
  ip?: string | null,
  userAgent?: string | null,
): Promise<void> {
  await tx(async (client: PoolClient) => {
    const before = await client.query<{ reason: string }>(
      `SELECT reason FROM admin_alert_silences WHERE id = $1 FOR UPDATE`,
      [String(id)],
    );
    if (before.rows.length === 0) return; // 幂等
    await client.query(`DELETE FROM admin_alert_silences WHERE id = $1`, [String(id)]);
    const { writeAdminAudit } = await import("./audit.js");
    await writeAdminAudit(client, {
      adminId,
      action: "alert_silence.delete",
      target: `silence:${id}`,
      before: { reason: before.rows[0].reason },
      ip: ip ?? null,
      userAgent: userAgent ?? null,
    });
  });
}

export async function listSilences(): Promise<SilenceRowView[]> {
  const r = await query<{
    id: string;
    matcher: SilenceMatcher;
    starts_at: Date;
    ends_at: Date;
    reason: string;
    created_by: string | null;
    created_at: Date;
  }>(
    // ORDER BY admin_alert_silences.id —— SELECT 有 \`id::text AS id\`,qualify
    // 避免按 text 别名排(同型 bug 防御)。
    `SELECT id::text AS id, matcher, starts_at, ends_at, reason,
            created_by::text AS created_by, created_at
       FROM admin_alert_silences
       ORDER BY admin_alert_silences.id DESC LIMIT 200`,
  );
  const now = Date.now();
  return r.rows.map((r) => ({
    id: r.id,
    matcher: r.matcher,
    starts_at: r.starts_at.toISOString(),
    ends_at: r.ends_at.toISOString(),
    reason: r.reason,
    created_by: r.created_by,
    created_at: r.created_at.toISOString(),
    active: r.starts_at.getTime() <= now && r.ends_at.getTime() > now,
  }));
}

// ─── rule_state helpers(给 rules scheduler 用)──────────────────────

export interface RuleStateRow {
  rule_id: string;
  firing: boolean;
  /** M8.3/P2-21:ack 三态. firing=true,acked=false → 'open'; firing=true,acked=true → 'acked'; firing=false → 'resolved'(acked 无意义). */
  acked: boolean;
  acked_at: string | null;
  /** admin user id(BIGINT serialized as string),不做 FK,保留删账号不挂. */
  acked_by: string | null;
  dedupe_key: string | null;
  last_transition_at: string | null;
  last_evaluated_at: string | null;
  last_payload: Record<string, unknown>;
  classification: "firing" | "recovered" | "stale" | "healthy";
  stale: boolean;
  classification_basis: { stale_after_minutes: number; recovered_within_hours: number };
}

/**
 * 原子翻转 rule state;返回 true 表示"发生了 false→true 或 true→false 翻转"。
 *
 * v5 自愈体系(0133)后:检测状态单写权威下沉为 PG function
 * `write_alert_condition`(TS 与 shell 都只调它),此处经 `writeCondition` adapter
 * 走同一 function。**导出签名/返回形状完全不变**(alertRules.ts / providerHealthScheduler /
 * alertOutboxAck.integ.test 依赖)。ack 重置语义(同 phase 保留 ack、firing 翻转清 ack)
 * 由 function 保证,与旧手写 SQL 字节等价。
 *
 * polled rule 归 `mode='probe'`(可重复求值);level 从 payload.severity 取(缺省
 * 'warning'),供 incident 派生投影用。observedAt=now。
 */
export async function transitionRuleState(
  rule_id: string,
  firing: boolean,
  dedupe_key: string | null,
  payload: Record<string, unknown>,
): Promise<{ transitioned: boolean; previous: boolean }> {
  const level = coerceConditionLevel((payload as { severity?: unknown }).severity);
  const r = await writeCondition(rule_id, {
    mode: "probe",
    firing,
    level,
    snapshot: payload,
    observedAt: new Date(),
    dedupeKey: dedupe_key,
  });
  return { transitioned: r.transitioned, previous: r.previousFiring };
}

export async function listRuleStates(): Promise<RuleStateRow[]> {
  const r = await query<{
    rule_id: string;
    firing: boolean;
    acked: boolean;
    acked_at: Date | null;
    acked_by: string | null;
    dedupe_key: string | null;
    last_transition_at: Date | null;
    last_evaluated_at: Date | null;
    last_payload: unknown;
  }>(
    `SELECT rule_id, firing,
            acked, acked_at, acked_by::text AS acked_by,
            dedupe_key, last_transition_at, last_evaluated_at, last_payload
       FROM admin_alert_rule_state ORDER BY rule_id`,
  );
  const now = Date.now();
  const staleAfterMs = 15 * 60 * 1000;
  const recoveredWithinMs = 24 * 60 * 60 * 1000;
  return r.rows.map((row) => {
    const stale = row.last_evaluated_at === null || now-row.last_evaluated_at.getTime() > staleAfterMs;
    return {
      rule_id: row.rule_id,
      firing: row.firing,
      acked: row.acked,
      acked_at: row.acked_at ? row.acked_at.toISOString() : null,
      acked_by: row.acked_by,
      dedupe_key: row.dedupe_key,
      last_transition_at: row.last_transition_at ? row.last_transition_at.toISOString() : null,
      last_evaluated_at: row.last_evaluated_at ? row.last_evaluated_at.toISOString() : null,
      last_payload: parsePayload(row.last_payload),
      stale,
      classification: stale
        ? "stale"
        : row.firing
          ? "firing"
          : row.last_transition_at !== null && now-row.last_transition_at.getTime() <= recoveredWithinMs
            ? "recovered"
            : "healthy",
      classification_basis: { stale_after_minutes: 15, recovered_within_hours: 24 },
    };
  });
}

// ─── M8.3/P2-21:retry + ack ─────────────────────────────────────────

/**
 * 手动 retry 一条 outbox 行:把 status=failed && attempts<MAX_ATTEMPTS 的行
 * next_attempt_at 拉到 NOW(),让 dispatcher 下个 tick 立刻重试。
 *
 * 返回 retried=true 当且仅当真有一行被更新。其他场景(不存在 / 非 failed /
 * 已超 MAX_ATTEMPTS)返回 retried=false,HTTP 层翻 409。
 *
 * 不重置 attempts:重试预算靠 MAX_ATTEMPTS 控制,人工 retry 也耗预算。
 */
export async function retryOutbox(
  id: string | number | bigint,
): Promise<{ retried: boolean }> {
  const r = await query(
    `UPDATE admin_alert_outbox
        SET next_attempt_at = NOW()
      WHERE id = $1
        AND status = 'failed'
        AND attempts < $2`,
    [String(id), MAX_ATTEMPTS],
  );
  return { retried: (r.rowCount ?? 0) > 0 };
}

/**
 * Ack 一条 firing rule:`acked=true, acked_at=NOW(), acked_by=adminId`。
 * 已 ack 的 idempotent(不抛、不写 audit、不改 acked_at/acked_by)。
 *
 * 抛 RangeError(code='NOT_FIRING')当:
 *   - rule_state 行不存在(从未 firing 过)
 *   - 行存在但 firing=false(已 resolved,ack 无意义)
 * HTTP 层翻 409。
 *
 * audit 仅在首次 ack(acked=false→true)时写,target='rule:${rule_id}',
 * after.previous_acked=false。
 */
export async function ackRule(
  rule_id: string,
  adminId: bigint | number | string,
  ip?: string | null,
  userAgent?: string | null,
): Promise<{ acked: boolean; alreadyAcked: boolean }> {
  return tx(async (client: PoolClient) => {
    const cur = await client.query<{ firing: boolean; acked: boolean }>(
      `SELECT firing, acked FROM admin_alert_rule_state WHERE rule_id = $1 FOR UPDATE`,
      [rule_id],
    );
    if (cur.rows.length === 0 || !cur.rows[0].firing) {
      const e = new RangeError("rule is not firing");
      (e as { code?: string }).code = "NOT_FIRING";
      throw e;
    }
    if (cur.rows[0].acked) {
      // 已 ack — 幂等,不写 audit。
      return { acked: true, alreadyAcked: true };
    }
    await client.query(
      `UPDATE admin_alert_rule_state
          SET acked = TRUE, acked_at = NOW(), acked_by = $2::bigint
        WHERE rule_id = $1`,
      [rule_id, String(adminId)],
    );
    const { writeAdminAudit } = await import("./audit.js");
    await writeAdminAudit(client, {
      adminId,
      action: "alert_rule.ack",
      target: `rule:${rule_id}`,
      after: { previous_acked: false },
      ip: ip ?? null,
      userAgent: userAgent ?? null,
    });
    return { acked: true, alreadyAcked: false };
  });
}
