/**
 * Transactional alert production. Fan-out, opt-in dedupe locking and the
 * durable inbox fallback are shared by master and egress producers. Dispatch,
 * acknowledgment and audited management remain in admin/alertOutbox.
 */
import { query, tx } from "./queries.js";
import {
  listDispatchableChannels,
  type AlertChannelRow,
  type Severity,
} from "./alertSubscriptions.js";

const SEVERITY_ORDER: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };

export interface AlertEventInput {
  event_type: string; // e.g. "payment.first_topup"
  severity: Severity;
  title: string;
  body: string; // Markdown
  payload?: Record<string, unknown>;
  /**
   * 去重 key;null = 不去重(每次都 enqueue)。
   * 建议形式:`${event_type}:${target_id}:${bucket}` 例如
   *   'account_pool.all_down:all:2026-04-23T09:00'   (每 15min 桶)
   *   'payment.first_topup:user:123'                (一人一次)
  */
  dedupe_key?: string | null;
  /**
   * 是否让 dedupe_key 覆盖该通道内的全部历史状态。默认 false,保留状态恢复后可用
   * 同 key 再次告警的既有语义;只用于 key 自带时间桶且要求桶内最多发送一次的事件。
   */
  dedupe_all_statuses?: boolean;
}

// ─── silence 判定 ─────────────────────────────────────────────────────

export interface SilenceMatcher {
  event_type?: string;
  severity?: Severity;
  rule_id?: string;
}

function matcherMatches(m: SilenceMatcher, e: AlertEventInput, rule_id?: string): boolean {
  if (m.event_type !== undefined && m.event_type !== e.event_type) return false;
  if (m.severity !== undefined && m.severity !== e.severity) return false;
  if (m.rule_id !== undefined && m.rule_id !== rule_id) return false;
  return true;
}

/**
 * 返回命中的 silence reason(首条),或 null。读当前活跃静默窗口(ends_at > now)。
 */
export async function findActiveSilence(
  event: AlertEventInput,
  rule_id?: string,
): Promise<{ id: string; reason: string } | null> {
  const r = await query<{ id: string; matcher: unknown; reason: string }>(
    `SELECT id::text AS id, matcher, reason FROM admin_alert_silences
      WHERE starts_at <= NOW() AND ends_at > NOW()
      ORDER BY id`,
  );
  for (const row of r.rows) {
    if (!row.matcher || typeof row.matcher !== "object") continue;
    if (matcherMatches(row.matcher as SilenceMatcher, event, rule_id)) {
      return { id: row.id, reason: row.reason };
    }
  }
  return null;
}

// ─── channel 过滤:订阅 + 等级 + 启用 ──────────────────────────────────

function channelSubscribes(channel: AlertChannelRow, event: AlertEventInput): boolean {
  if (!channel.enabled) return false;
  if (SEVERITY_ORDER[event.severity] < SEVERITY_ORDER[channel.severity_min]) return false;
  if (channel.event_types.length === 0) return true; // 空 = 订阅全部
  return channel.event_types.includes(event.event_type);
}

// ─── inbox 兜底 / critical 镜像 ───────────────────────────────────────

/**
 * 系统告警 inbox 收件人 = users.id=1(boss admin,全库最早注册)。
 * 与 scripts/v5-monitor.sh 的 BOSS_UID / inbox/onboarding.ts resolveSystemAdminId
 * "取最小 admin id" 同一语义。写死 1 是**刻意保持系统 A(shell)/系统 B(TS)
 * 单一收件人**:shell 无法 import TS resolveSystemAdminId,若两侧各算一次会分裂。
 */
const SYSTEM_INBOX_UID = "1";

/**
 * OCV5-365:实际收件人。uid=1 是 active admin(商业版 boss)时照旧取 1,与 shell 侧
 * BOSS_UID 一致;否则(个人版 uid=1 是种子普通用户,admin 是 2 号系统种子 + 运营本人)
 * 取最小的非系统种子 active admin。查不到 admin 时退回 1,保持原行为。
 */
async function resolveAlertInboxUid(): Promise<string> {
  try {
    const r = await query<{ id: string }>(
      `SELECT id::text AS id FROM users
        WHERE role = 'admin' AND status = 'active'
        ORDER BY (id = 1) DESC, (email LIKE '%@system.openclaude') ASC, id ASC
        LIMIT 1`,
    );
    return r.rows[0]?.id ?? SYSTEM_INBOX_UID;
  } catch {
    return SYSTEM_INBOX_UID;
  }
}

/**
 * OCV5-365:零通道兜底按 dedupe_key 去重的时间窗。outbox 路径靠 ON CONFLICT 去重,
 * 兜底路径原先每次都写,个人版因此每天约 300 条(磁盘告警按小时分桶却每 5 分钟写一条)。
 * 同 key 24h 内只写一次;key 本身带时间桶的事件(按小时/按天)不受影响。
 */
const INBOX_FALLBACK_DEDUPE_WINDOW_HOURS = 24;

/** admin_alert 的 severity → inbox_messages.level(0046 CHECK: info|notice|promo|warning)。 */
function severityToInboxLevel(sev: Severity): "info" | "warning" {
  // inbox level 枚举无 'critical' → critical 落 'warning'(最高等级),与站内信 UI 一致。
  return sev === "info" ? "info" : "warning";
}

function normalizeThreadSegment(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * 路由 admin_alert 站内信分类:
 *   - billing.* → 'billing'
 *   - 其余系统/运维/健康/风控/支付监控告警 → 'operations'
 */
export function resolveAdminAlertInboxCategory(eventType: string): "billing" | "operations" {
  return eventType.startsWith("billing.") ? "billing" : "operations";
}

const ALERT_THREAD_ID_KEYS = ["host_id", "account_id", "provider"] as const;

/**
 * 为 admin_alert 生成稳定的 inbox thread_key(满足 PostgreSQL CHECK `^[a-z0-9:_-]{1,160}$`)。
 */
export function resolveAdminAlertThreadKey(
  event: Pick<AlertEventInput, "event_type" | "payload">,
): string {
  const normalizedType = normalizeThreadSegment(event.event_type) || "unknown";
  let targetSegment = "";
  const payload = event.payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    for (const key of ALERT_THREAD_ID_KEYS) {
      const value = payload[key];
      if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
        const normalized = normalizeThreadSegment(String(value));
        if (normalized) {
          targetSegment = normalized;
          break;
        }
      }
    }
  }
  const rawKey = targetSegment
    ? `admin-alert:${normalizedType}:${targetSegment}`
    : `admin-alert:${normalizedType}`;
  return rawKey.slice(0, 160);
}

/**
 * 送达不变量兜底:直接往 inbox_messages 写一条系统站内信(收件人见 resolveAlertInboxUid)。
 * opts.dedupe=true(零通道兜底)时同 dedupe_key 24h 内只写一次,命中去重返回 false。
 *
 * **刻意用最小参数化 INSERT,而非复用 inbox/inbox.ts 的 createInboxMessage()**:
 *   1. createInboxMessage 带 zod 校验 + 收件人 status='active' 门 + 可选邮件快照;
 *      这些对"最后一道兜底"不合适 —— active 门在 boss 账号异常时会让告警**再次蒸发**
 *      (正是本方案要根治的),邮件快照更是无关开销。兜底必须无条件落库。
 *   2. 与 shell 侧(v5-monitor.sh send_inbox / v5-daily-check.sh)保持**同一最小
 *      写入形状**(audience='user', user_id=1, created_by=1):系统 A/B 单一 inbox 规则。
 *
 * 失败绝不抛(与 safeEnqueueAlert 容错哲学一致):兜底本身失败只 warn,不能反噬调用方。
 * title/body 预截断到 0046 的 CHECK 边界(title 1..200 / body 1..16384 字符)。
 */
async function writeSystemInbox(
  event: AlertEventInput,
  note: string,
  opts: { dedupe?: boolean } = {},
): Promise<boolean> {
  try {
    // char_length(CJK)按字符计,slice 按 UTF-16 code unit;对常见告警文案足够安全,
    // 留足余量(190 / 16000)避免边界超限。note 拼进正文,标注兜底缘由。
    const title = `${event.title}`.replace(/[\r\n]+/g, " ").slice(0, 190) || event.event_type;
    const body = `${event.body}\n\n${note}`.slice(0, 16000) || note;
    const level = severityToInboxLevel(event.severity);
    const category = resolveAdminAlertInboxCategory(event.event_type);
    const threadKey = resolveAdminAlertThreadKey(event);
    const uid = await resolveAlertInboxUid();
    const dedupeKey = opts.dedupe ? event.dedupe_key ?? null : null;
    if (!dedupeKey) {
      await query(
        `INSERT INTO inbox_messages (audience, user_id, title, body_md, level, category, thread_key, created_by)
         VALUES ('user', $1::bigint, $2, $3, $4, $5, $6, $1::bigint)`,
        [uid, title, body, level, category, threadKey],
      );
      return true;
    }
    // source_id 留 NULL:ux_inbox_source 对 NULL 不判重,去重只靠这里的窗口检查;
    // advisory 锁把同 key 的并发兜底串行化,避免两条一起落库。
    return await tx(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `admin-alert-inbox:${dedupeKey}`,
      ]);
      const r = await client.query(
        `INSERT INTO inbox_messages
           (audience, user_id, title, body_md, level, category, thread_key, created_by, source_type, source_phase)
         SELECT 'user', $1::bigint, $2, $3, $4, $5, $6, $1::bigint, 'admin_alert', $7
          WHERE NOT EXISTS (
            SELECT 1 FROM inbox_messages
             WHERE source_type = 'admin_alert' AND source_phase = $7
               AND created_at > NOW() - make_interval(hours => $8::int)
          )`,
        [uid, title, body, level, category, threadKey, dedupeKey, INBOX_FALLBACK_DEDUPE_WINDOW_HOURS],
      );
      return (r.rowCount ?? 0) > 0;
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[admin/alerts] inbox fallback/mirror write failed event=${event.event_type}:`,
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

// ─── enqueue ─────────────────────────────────────────────────────────

export interface EnqueueResult {
  enqueued: number; // 新建的 pending 行数
  suppressed: number; // 因静默被建成 suppressed 的行数
  deduped: number; // ON CONFLICT 跳过的行数
  skipped_no_channels: boolean; // 没任何可投递通道(也没建行)
  silenceReason: string | null;
  /**
   * 送达不变量兜底(方案 §2.3-1):零订阅通道时告警会"蒸发",此时写一条
   * inbox_messages 保证有落点。true = 本次触发了兜底 inbox 写入;同 dedupe_key
   * 24h 内已兜底过(OCV5-365)或写库失败为 false。
   */
  inbox_fallback: boolean;
  /**
   * critical 双落点:severity=critical 且本次真新建了 outbox 行时,额外写一条
   * inbox 镜像,保证 critical 永远同时落在「通道 + 站内信」。true = 本次写了镜像。
   * 与 inbox_fallback 互斥(零通道走 fallback,有通道走 mirror)。
   */
  inbox_mirror: boolean;
}

// The fence is per channel, not per fan-out: each insert commits
// independently. A failed subscriber cannot roll back a sibling.
async function insertDelivery(
  event: AlertEventInput,
  payload: Record<string, unknown>,
  channelId: string,
  status: "pending" | "suppressed",
): Promise<boolean> {
  const params = [
    event.event_type,
    event.severity,
    event.dedupe_key ?? null,
    event.title,
    event.body,
    JSON.stringify(payload),
    channelId,
    status,
  ] as const;
  const insertSql = `INSERT INTO admin_alert_outbox(
       event_type, severity, dedupe_key, title, body, payload,
       channel_id, status, next_attempt_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6::jsonb,
       $7::bigint, $8, NOW()
     )
     ON CONFLICT (channel_id, dedupe_key)
       WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'failed')
       DO NOTHING
     RETURNING id::text AS id`;
  if (event.dedupe_all_statuses === true && event.dedupe_key) {
    return tx(async (client) => {
      // The partial unique index intentionally permits a new row after
      // sent/suppressed. Opt-in bucketed events need a stronger fence, so
      // serialize the check+insert per channel/key. The existence check is
      // a separate statement after the lock to observe a preceding commit
      // under READ COMMITTED.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
        [`admin-alert-dedupe:${channelId}:${event.dedupe_key}`],
      );
      const existing = await client.query(
        `SELECT 1 FROM admin_alert_outbox
          WHERE channel_id=$1::bigint AND dedupe_key=$2
          LIMIT 1`,
        [channelId, event.dedupe_key],
      );
      if ((existing.rowCount ?? 0) > 0) return false;
      const r = await client.query<{ id: string }>(insertSql, [...params]);
      return (r.rowCount ?? 0) > 0;
    });
  }
  const r = await query<{ id: string }>(insertSql, params);
  return (r.rowCount ?? 0) > 0;
}

/**
 * 把一个事件 fan-out 到所有订阅的通道。幂等(dedupe_key 同 → ON CONFLICT DO NOTHING)。
 * 失败 / 无通道时不抛:观察者模式下调用方不应被告警拖垮。
 *
 * @param rule_id 若来自规则 scheduler,传进来给静默匹配用;被动事件可留空。
 */
export async function enqueueAlert(
  event: AlertEventInput,
  rule_id?: string,
): Promise<EnqueueResult> {
  const channels = await listDispatchableChannels();
  const subscribed = channels.filter((c) => channelSubscribes(c, event));
  if (subscribed.length === 0) {
    // 送达不变量(方案 §2.3-1):零订阅通道 → 告警本会"蒸发"。写 inbox 兜底保证有
    // 落点。**无条件写**(不看 silence):silence 抑的是"主动投递通道",inbox 是被动
    // 留痕的最后一道 durability,与之正交(shell 侧 send_inbox 也不受 silence 影响)。
    const wrote = await writeSystemInbox(event, "(未配置告警通道,站内信兜底)", { dedupe: true });
    return {
      enqueued: 0,
      suppressed: 0,
      deduped: 0,
      skipped_no_channels: true,
      silenceReason: null,
      inbox_fallback: wrote,
      inbox_mirror: false,
    };
  }

  const silence = await findActiveSilence(event, rule_id);
  const payload = event.payload ?? {};
  let enqueued = 0;
  let suppressed = 0;
  let deduped = 0;

  // 2026-04-23 Codex FAIL finding #3:原实现把所有 channel INSERT 包在单个 tx 里,
  // 任何一个 channel 出错(比如 FK race —— admin 刚把该 channel 删了)会回滚全部,
  // 其它健康 channel 也收不到告警。outbox 是本来就设计为最终一致的(per-row
  // retry + indempotency),逐 channel 独立 INSERT 才是正确的解耦。每条 INSERT
  // 自己就是一个隐式 tx(pool.query 走 autocommit),失败只影响那一行。
  for (const ch of subscribed) {
    const status = silence ? "suppressed" : "pending";
    try {
      const inserted = await insertDelivery(event, payload, ch.id, status);
      if (!inserted) {
        deduped++;
        continue;
      }
      if (status === "suppressed") suppressed++;
      else enqueued++;
    } catch (err) {
      // 单 channel 失败(FK race / 23503 / 23514)不拖累兄弟 channel。记一条 warn。
      // eslint-disable-next-line no-console
      console.warn(
        `[admin/alerts] enqueue per-channel failed channel_id=${ch.id} event=${event.event_type}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  // critical 双落点(方案 §2.3-1):severity=critical 时,除通道投递外**恒**写一条
  // inbox 镜像,保证 critical 永远同时落「通道 + 站内信」。去重语义:每次 enqueue 最多
  // 镜像一次(与 fan-out 行数无关),且仅当本次真新建了行(enqueued+suppressed>0)——
  // 若全部 ON CONFLICT 去重(deduped),说明上一轮 enqueue 已镜像过,不再重复,避免
  // 轮询规则每 tick 刷 inbox。"无论通道投递与否"含 suppressed:silence 抑主动投递,
  // 不抑 critical 的被动 inbox 留痕。
  let inbox_mirror = false;
  if (event.severity === "critical" && enqueued + suppressed > 0) {
    inbox_mirror = await writeSystemInbox(event, "(critical 告警,站内信镜像 · 双落点)");
  }

  return {
    enqueued,
    suppressed,
    deduped,
    skipped_no_channels: false,
    silenceReason: silence?.reason ?? null,
    inbox_fallback: false,
    inbox_mirror,
  };
}

/**
 * 非阻塞被动事件分发:fire-and-forget,吞所有异常。
 *
 * 被动告警(支付回调、容器失败、管理员改 pricing 等)绝不能因为 DB/alert 子系统
 * 问题把主路径拖挂。此 wrapper 只负责 log warn,不抛。
 *
 * 用法:
 *   import { safeEnqueueAlert } from "../db/alertEnqueue.js";
 *   safeEnqueueAlert({ event_type: EVENTS.PAYMENT_FIRST_TOPUP, ... });
 */
export function safeEnqueueAlert(event: AlertEventInput): void {
  // 故意不 await — 调用方不等待 outbox 写入完成。
  void (async () => {
    try {
      await enqueueAlert(event);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[admin/alerts] safeEnqueueAlert failed event=${event.event_type}:`,
        err instanceof Error ? err.message : err,
      );
    }
  })();
}
