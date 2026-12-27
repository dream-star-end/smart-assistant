/**
 * T-31 — Claude 账号池健康度 + 熔断。
 *
 * 规约(见 01-SPEC F-6.3/F-6.5/F-6.6,02-ARCH §5.1):
 *   - onSuccess:清连续失败计数器 + success_count++ + health += 10 (cap 100)
 *                + last_used_at = NOW() + last_error = NULL
 *   - onFailure:连续失败计数器 INCR + fail_count++ + health -= 20 (floor 0)
 *                + last_error = msg + last_used_at = NOW()(表示"最后一次尝试使用
 *                的时间",包括失败)。**连续** 3 次失败(状态从 active 切换时)
 *                → status=cooldown + cooldown_until = now + 10min
 *   - halfOpen:周期性扫 cooldown_until < NOW() 的账号 → status=active + health=50
 *   - manualDisable / manualEnable:超管手工干预
 *
 * Redis 缓存语义(05-ARCH §3):
 *   - `acct:health:<id>` TTL 60s —— 热点账号绕过 DB 读 health_score
 *   - `acct:fail:<id>` TTL 600s(= 默认 cooldown 周期)—— 连续失败计数器,
 *     onSuccess / halfOpen / manualDisable 都会清,熔断触发后也清,
 *     这样下一轮 half-open 后从 0 重新开始累积
 *
 * 错误边界:
 *   - accountId 不存在 → 所有写入类 API 返 null(不抛)+ 清 Redis 计数器防脏数据
 *   - health 变化失败(DB 错)→ 透传给调用方(hot-path 通常由 scheduler 捕获)
 *
 * 与 T-30/T-32 的边界:
 *   - 本模块**不管** OAuth token、解密、调度选择;只管 health/status 变更
 *   - status='disabled'/'banned' 下,onSuccess/onFailure 仍会更新计数 + health,
 *     但**不会**改 status(只有 manualEnable 能救回 disabled;banned 永久)
 */

import type { QueryResultRow } from "pg";
import { query } from "../db/queries.js";
import { getRuntimeChannel } from "../configRegistry/runtimeChannel.js";
import type { AccountStatus } from "./store.js";
import {
  DEFAULT_POLICY,
  decide,
  decideProbe,
  type PolicyConfig,
  type Transition,
} from "./policy/decide.js";
import { recordPoolEvent } from "./policy/events.js";
import type { ProbeResult } from "./policy/registry.js";
import { outcomeLabel, type CooldownReason, type PoolOutcome } from "./policy/outcome.js";

/** 连续失败多少次后熔断。规约值 3,可测试覆盖。 */
export const DEFAULT_FAIL_THRESHOLD = 3;
/** 熔断持续时长 —— 10 分钟。 */
export const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
/** Redis health 缓存 TTL —— 60s。 */
export const DEFAULT_HEALTH_TTL_SEC = 60;
/** Redis 连续失败计数器 TTL —— 与 cooldown 一致 10min。 */
export const DEFAULT_FAIL_WINDOW_SEC = 10 * 60;

export interface AccountHealth {
  id: bigint;
  status: AccountStatus;
  health_score: number;
  cooldown_until: Date | null;
}

/**
 * Redis 抽象 —— 只用到 get/set/incr/expire/del 5 个命令。
 * 生产注入 ioredis,测试用 InMemoryHealthRedis。
 */
export interface HealthRedis {
  get(key: string): Promise<string | null>;
  set(key: string, val: string, opts?: { exSec?: number }): Promise<void>;
  incr(key: string): Promise<number>;
  expire(key: string, sec: number): Promise<void>;
  del(key: string): Promise<void>;
}

export interface HealthDeps {
  redis: HealthRedis;
  now?: () => Date;
  /** 熔断阈值(连续失败次数),默认 3 */
  failThreshold?: number;
  /** 熔断时长(ms),默认 10min */
  cooldownMs?: number;
  /** Redis health 缓存 TTL(秒),默认 60 */
  healthTtlSec?: number;
  /** 连续失败计数器 TTL(秒),默认 600 */
  failWindowSec?: number;
}

export function healthKey(accountId: bigint | string): string {
  return `acct:health:${String(accountId)}`;
}
export function failKey(accountId: bigint | string): string {
  return `acct:fail:${String(accountId)}`;
}

interface RawHealthRow extends QueryResultRow {
  id: string;
  status: AccountStatus;
  health_score: number;
  cooldown_until: Date | null;
}

interface RawStateRow extends RawHealthRow {
  backoff_level: number | null;
  cooldown_reason: CooldownReason | null;
  provider: string;
}

function parseHealth(row: RawHealthRow): AccountHealth {
  return {
    id: BigInt(row.id),
    status: row.status,
    health_score: row.health_score,
    cooldown_until: row.cooldown_until,
  };
}

export class AccountHealthTracker {
  private readonly redis: HealthRedis;
  private readonly now: () => Date;
  private readonly failThreshold: number;
  private readonly cooldownMs: number;
  private readonly healthTtlSec: number;
  private readonly failWindowSec: number;
  private readonly policy: PolicyConfig;

  constructor(deps: HealthDeps) {
    this.redis = deps.redis;
    this.now = deps.now ?? ((): Date => new Date());
    this.failThreshold = deps.failThreshold ?? DEFAULT_FAIL_THRESHOLD;
    this.cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.healthTtlSec = deps.healthTtlSec ?? DEFAULT_HEALTH_TTL_SEC;
    this.failWindowSec = deps.failWindowSec ?? DEFAULT_FAIL_WINDOW_SEC;
    // OCV5-424:阈值/时长仍可按 deps 覆盖,但状态机统一走 policy/decide。
    this.policy = {
      ...DEFAULT_POLICY,
      failThreshold: this.failThreshold,
      upstreamBaseMs: this.cooldownMs,
    };
  }

  /**
   * 成功回调:清连续失败计数 + 积分恢复 + 退避级别归零(走共享 policy/decide)。
   *
   * @returns 账号当前 health;不存在返 null
   */
  async onSuccess(accountId: bigint | string): Promise<AccountHealth | null> {
    return this.applyOutcome(accountId, { kind: "success" });
  }

  /**
   * 失败回调(未分类的上游失败 = upstream_error):health −20,窗口内连续
   * failThreshold 次且当前 active → cooldown(reason=upstream,10min·2^level)。
   *
   * @param errorMsg 可选的错误信息,会写 last_error 列;不想覆盖则传 null
   */
  async onFailure(
    accountId: bigint | string,
    errorMsg: string | null = null,
  ): Promise<AccountHealth | null> {
    return this.applyOutcome(accountId, { kind: "upstream_error", detail: errorMsg }, { errorMsg });
  }

  /**
   * OCV5-424 — 所有服务池共用的结果上报入口(claude_accounts 侧)。
   *
   * 读当前状态 → policy/decide 求下一状态 → 以 `status = 读到的旧值` 为守卫写回
   * (与管理员停用等并发写不互相覆盖;守卫失败重读重算一次)。策略层永不写
   * disabled/banned。状态有变化时写 pool_events(best-effort)。
   */
  async applyOutcome(
    accountId: bigint | string,
    outcome: PoolOutcome,
    opts: { errorMsg?: string | null } = {},
  ): Promise<AccountHealth | null> {
    const id = String(accountId);
    let consecutiveFailures: number | undefined;
    if (outcome.kind === "upstream_error") {
      consecutiveFailures = await this.redis.incr(failKey(id));
      if (consecutiveFailures === 1) {
        // 第一次失败才设 TTL,避免每次失败都续期"永远过期不了"
        await this.redis.expire(failKey(id), this.failWindowSec);
      }
    }
    // 调用方显式传了 errorMsg(含 null = 保留旧 last_error)就照用;否则用分类标签。
    const errorMsg =
      outcome.kind === "success"
        ? null
        : "errorMsg" in opts
          ? (opts.errorMsg ?? null)
          : outcome.kind === "client_error" || outcome.kind === "network"
            ? null
            : outcomeLabel(outcome);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cur = await query<RawStateRow>(
        `SELECT id::text AS id, status, health_score, cooldown_until, backoff_level, cooldown_reason, provider
         FROM claude_accounts WHERE id = $1`,
        [id],
      );
      if (cur.rowCount === 0) {
        await this.redis.del(failKey(id));
        await this.redis.del(healthKey(id));
        return null;
      }
      const row = cur.rows[0];
      const tr = decide(
        {
          status: row.status,
          healthScore: row.health_score,
          backoffLevel: row.backoff_level ?? 0,
          consecutiveFailures,
        },
        outcome,
        this.now(),
        this.policy,
      );
      const written = await this.writeTransition(id, row, tr, errorMsg, true);
      if (written === null) continue; // 并发改了 status,重读重算
      if (tr.resetFailures) await this.redis.del(failKey(id));
      await this.redis.set(healthKey(id), String(written.health_score), { exSec: this.healthTtlSec });
      if (tr.changed) {
        await recordPoolEvent({
          service: row.provider,
          memberKind: "account",
          memberId: id,
          outcome: outcomeLabel(outcome),
          fromStatus: row.status,
          toStatus: tr.status,
          reason: tr.cooldownReason,
          until: tr.cooldownUntil,
        });
      }
      return written;
    }
    // 两次都撞并发:返回当前值,不强写(下一次上报会再判)。
    const res = await query<RawHealthRow>(
      "SELECT id::text AS id, status, health_score, cooldown_until FROM claude_accounts WHERE id = $1",
      [id],
    );
    return res.rowCount === 0 ? null : parseHealth(res.rows[0]);
  }

  /** 按 Transition 写回一行;`status` 守卫不匹配返 null。 */
  private async writeTransition(
    id: string,
    prev: RawStateRow,
    tr: Transition,
    errorMsg: string | null,
    touchLastUsed: boolean,
  ): Promise<AccountHealth | null> {
    const res = await query<RawHealthRow>(
      `UPDATE claude_accounts
       SET status = $3,
           health_score = $4,
           backoff_level = $5,
           cooldown_until = CASE WHEN $6::boolean THEN $7::timestamptz ELSE cooldown_until END,
           cooldown_reason = CASE WHEN $6::boolean THEN $8::text ELSE cooldown_reason END,
           next_probe_at = CASE WHEN $6::boolean THEN $9::timestamptz ELSE next_probe_at END,
           success_count = success_count + $10,
           fail_count = fail_count + $11,
           last_error = CASE WHEN $10 = 1 THEN NULL ELSE COALESCE($12, last_error) END,
           last_used_at = CASE WHEN $13::boolean THEN NOW() ELSE last_used_at END,
           updated_at = NOW()
       WHERE id = $1 AND status = $2
       RETURNING id::text AS id, status, health_score, cooldown_until`,
      [
        id,
        prev.status,
        tr.status,
        tr.healthScore,
        tr.backoffLevel,
        tr.changed,
        tr.cooldownUntil,
        tr.cooldownReason,
        tr.needsProbe ? tr.cooldownUntil : null,
        tr.successDelta,
        tr.failDelta,
        errorMsg,
        touchLastUsed,
      ],
    );
    if (res.rowCount === 0) return null;
    return parseHealth(res.rows[0]);
  }

  /**
   * OCV5-424 — 到期待探测的认证/凭证类冷却账号(本实例 channel 内)。
   */
  async listDueProbes(limit: number): Promise<Array<{ id: bigint; provider: string; reason: CooldownReason }>> {
    const res = await query<{ id: string; provider: string; cooldown_reason: CooldownReason }>(
      `SELECT id::text AS id, provider, cooldown_reason
       FROM claude_accounts
       WHERE status = 'cooldown'
         AND cooldown_reason IN ('auth', 'credential')
         AND cooldown_until IS NOT NULL
         AND cooldown_until < NOW()
         AND NOT (provider IN ('codex', 'grok') AND runtime_channel <> $1)
       ORDER BY cooldown_until
       LIMIT $2`,
      [getRuntimeChannel(), limit],
    );
    return res.rows.map((r) => ({ id: BigInt(r.id), provider: r.provider, reason: r.cooldown_reason }));
  }

  /**
   * OCV5-424 — 探测结果落库:成功 → active(health 50);失败 → 同原因加大退避;
   * transient(出口/上游暂时不可判)→ 不加级,authBaseMs 后再探。
   *
   * 只处理仍处于认证/凭证冷却且已到期的行:探测期间管理员手工启用/停用,或刷新路径
   * 自己已经把冷却往后推(cooldown_until > now,即已经加过一级)的,一律不再覆盖。
   */
  async applyProbeResult(
    accountId: bigint | string,
    result: ProbeResult,
  ): Promise<AccountHealth | null> {
    const id = String(accountId);
    const cur = await query<RawStateRow>(
      `SELECT id::text AS id, status, health_score, cooldown_until, backoff_level, cooldown_reason, provider
       FROM claude_accounts WHERE id = $1`,
      [id],
    );
    if (cur.rowCount === 0) return null;
    const row = cur.rows[0];
    const now = this.now();
    if (row.status !== "cooldown" || (row.cooldown_reason !== "auth" && row.cooldown_reason !== "credential")) {
      return parseHealth(row);
    }
    if (!result.ok && row.cooldown_until !== null && row.cooldown_until.getTime() > now.getTime()) {
      return parseHealth(row);
    }
    let tr: Transition;
    if (!result.ok && "transient" in result) {
      const until = new Date(now.getTime() + this.policy.authBaseMs);
      tr = {
        status: "cooldown",
        healthScore: row.health_score,
        backoffLevel: row.backoff_level ?? 0,
        cooldownUntil: until,
        cooldownReason: row.cooldown_reason,
        needsProbe: true,
        resetFailures: false,
        successDelta: 0,
        failDelta: 0,
        changed: true,
      };
    } else {
      tr = decideProbe(
        {
          status: row.status,
          healthScore: row.health_score,
          backoffLevel: row.backoff_level ?? 0,
          cooldownReason: row.cooldown_reason,
        },
        result.ok,
        now,
        this.policy,
      );
    }
    const detail = result.ok ? null : result.detail.slice(0, 200);
    const written = await this.writeTransition(id, row, tr, detail, false);
    if (written === null) return null;
    if (result.ok) {
      await this.redis.del(failKey(id));
      await this.redis.set(healthKey(id), String(written.health_score), { exSec: this.healthTtlSec });
    }
    await recordPoolEvent({
      service: row.provider,
      memberKind: "account",
      memberId: id,
      outcome: result.ok ? "probe_ok" : `probe_${"transient" in result ? "transient" : "failed"}:${detail}`,
      fromStatus: row.status,
      toStatus: tr.status,
      reason: tr.cooldownReason,
      until: tr.cooldownUntil,
    });
    return written;
  }

  /**
   * 半开恢复:所有 cooldown_until < NOW() 的 cooldown 账号 → active + health=50。
   *
   * @returns 恢复的账号列表(可能为空)
   */
  async halfOpen(): Promise<AccountHealth[]> {
    const res = await query<RawHealthRow>(
      // 0098 channel 划分:codex 行的状态权威按 runtime_channel 归属,本实例的
      // 自动半开恢复不越权翻其他 channel 的 codex 行(claude 行维持共享池语义
      // 不过滤)。与 v3 侧 fix/v3-codex-channel-filter 的 halfOpen 守卫对称。
      `UPDATE claude_accounts
       SET status = 'active',
           health_score = 50,
           cooldown_until = NULL,
           cooldown_reason = NULL,
           next_probe_at = NULL,
           updated_at = NOW()
       WHERE status = 'cooldown'
         AND cooldown_until IS NOT NULL
         AND cooldown_until < NOW()
         -- OCV5-424:认证/凭证类冷却到期要先探测(recovery actor),不直接半开。
         AND (cooldown_reason IS NULL OR cooldown_reason NOT IN ('auth', 'credential'))
         AND NOT (provider IN ('codex', 'grok') AND runtime_channel <> $1)
       RETURNING id::text AS id, status, health_score, cooldown_until`,
      [getRuntimeChannel()],
    );
    const recovered = res.rows.map(parseHealth);
    for (const h of recovered) {
      await this.redis.set(healthKey(h.id.toString()), String(h.health_score), {
        exSec: this.healthTtlSec,
      });
      await this.redis.del(failKey(h.id.toString()));
    }
    return recovered;
  }

  /**
   * 超管手工禁用账号(status='disabled',保留 health 以便 UI 展示历史)。
   * 清 Redis 计数 + 缓存。
   */
  async manualDisable(
    accountId: bigint | string,
    reason: string | null = null,
  ): Promise<AccountHealth | null> {
    const id = String(accountId);
    const res = await query<RawHealthRow>(
      `UPDATE claude_accounts
       SET status = 'disabled',
           disabled_by = 'admin',
           cooldown_reason = NULL,
           next_probe_at = NULL,
           last_error = COALESCE($2, last_error),
           updated_at = NOW()
       WHERE id = $1
       RETURNING id::text AS id, status, health_score, cooldown_until`,
      [id, reason],
    );
    if (res.rowCount === 0) return null;
    await this.redis.del(healthKey(id));
    await this.redis.del(failKey(id));
    return parseHealth(res.rows[0]);
  }

  /**
   * 把 status='cooldown' 的账号强制恢复到 active(等价 halfOpen 对单账号的处理):
   *   status='active' + health_score=50 + cooldown_until=NULL,
   *   并写 Redis healthKey=50 + 清 failKey。
   *
   * 与 halfOpen 的区别:不要求 cooldown_until 已过期(也允许 cooldown_until IS NULL),
   * 用于 admin "重置冷却" 路径 —— halfOpen 的 SQL 守卫(`cooldown_until IS NOT NULL
   * AND < NOW()`)对 cooldown_until=NULL 的账号无效,会让 admin 之前清空 cooldown_until
   * 但 status 仍 'cooldown' 的账号永久卡死,本方法专门兜底这类状态。
   *
   * 与 manualEnable 的区别:manualEnable 把 health 拉到 100 + 清 last_error,
   * 含义是"超管认定账号完全没问题";本方法只把 health 拉到 50,语义是"从冷却恢复观察",
   * 与 halfOpen 一致,且不动 last_error(留给调用方按需清)。
   *
   * 行为:
   *   - 仅在 status='cooldown' 时生效;disabled / banned / active 一律返 null,无副作用
   *   - rowCount=0(账号不在 cooldown,或 id 不存在)→ 返 null,不写 Redis
   *
   * Redis 写入是 best-effort:DB 已是权威状态(`status='active'`),Redis 失败不应让
   * 整个 admin 操作 throw。否则会陷入"DB 已恢复 → 异常 → admin 重试看到 status='active'
   * → 走非 cooldown 分支 → 永远不再清 stale failKey"的死局,而 stale failKey 会让下
   * 一次失败立即重新熔断。失败时仅 console.warn 留痕,不影响调用方。
   */
  async recoverFromCooldown(
    accountId: bigint | string,
  ): Promise<AccountHealth | null> {
    const id = String(accountId);
    const res = await query<RawHealthRow>(
      `UPDATE claude_accounts
       SET status = 'active',
           health_score = 50,
           cooldown_until = NULL,
           cooldown_reason = NULL,
           next_probe_at = NULL,
           updated_at = NOW()
       WHERE id = $1 AND status = 'cooldown'
       RETURNING id::text AS id, status, health_score, cooldown_until`,
      [id],
    );
    if (res.rowCount === 0) return null;
    const h = parseHealth(res.rows[0]);
    try {
      await this.redis.set(healthKey(id), String(h.health_score), {
        exSec: this.healthTtlSec,
      });
      await this.redis.del(failKey(id));
    } catch (err) {
      console.warn(
        `[recoverFromCooldown] Redis cleanup best-effort failed for account ${id}:`,
        err,
      );
    }
    return h;
  }

  /**
   * 超管手工启用账号(status='active' + health=100 + 清 cooldown_until + 清 last_error)。
   */
  async manualEnable(accountId: bigint | string): Promise<AccountHealth | null> {
    const id = String(accountId);
    const res = await query<RawHealthRow>(
      `UPDATE claude_accounts
       SET status = 'active',
           health_score = 100,
           cooldown_until = NULL,
           cooldown_reason = NULL,
           next_probe_at = NULL,
           backoff_level = 0,
           disabled_by = NULL,
           last_error = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id::text AS id, status, health_score, cooldown_until`,
      [id],
    );
    if (res.rowCount === 0) return null;
    await this.redis.set(healthKey(id), "100", { exSec: this.healthTtlSec });
    await this.redis.del(failKey(id));
    return parseHealth(res.rows[0]);
  }

  /**
   * 读账号 health_score —— 先 Redis,miss 回 DB 并回填。
   * 不存在返 null。
   */
  async getHealthScore(accountId: bigint | string): Promise<number | null> {
    const id = String(accountId);
    const cached = await this.redis.get(healthKey(id));
    if (cached !== null) {
      const n = Number(cached);
      if (Number.isFinite(n) && n >= 0 && n <= 100) return n;
    }
    const res = await query<{ health_score: number }>(
      `SELECT health_score FROM claude_accounts WHERE id = $1`,
      [id],
    );
    if (res.rowCount === 0) return null;
    const score = res.rows[0].health_score;
    await this.redis.set(healthKey(id), String(score), { exSec: this.healthTtlSec });
    return score;
  }

  /** 测试/调试辅助:读 Redis 里当前的连续失败计数。 */
  async peekFailCount(accountId: bigint | string): Promise<number> {
    const raw = await this.redis.get(failKey(String(accountId)));
    if (raw === null) return 0;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
}

/**
 * 内存版 HealthRedis —— 仅用于测试。带 TTL 支持,过期后 get 返 null。
 *
 * 不是完整 Redis 语义(比如 LRU、pipelining),但对 health 场景够用。
 */
export class InMemoryHealthRedis implements HealthRedis {
  private readonly store = new Map<string, { val: string; expAt: number | null }>();

  private cleanIfExpired(key: string): void {
    const e = this.store.get(key);
    if (!e) return;
    if (e.expAt !== null && e.expAt <= Date.now()) this.store.delete(key);
  }

  async get(key: string): Promise<string | null> {
    this.cleanIfExpired(key);
    return this.store.get(key)?.val ?? null;
  }

  async set(key: string, val: string, opts?: { exSec?: number }): Promise<void> {
    const expAt = opts?.exSec !== undefined ? Date.now() + opts.exSec * 1000 : null;
    this.store.set(key, { val, expAt });
  }

  async incr(key: string): Promise<number> {
    this.cleanIfExpired(key);
    const cur = this.store.get(key);
    const n = (cur ? Number(cur.val) : 0) + 1;
    this.store.set(key, { val: String(n), expAt: cur?.expAt ?? null });
    return n;
  }

  async expire(key: string, sec: number): Promise<void> {
    const cur = this.store.get(key);
    if (!cur) return;
    cur.expAt = Date.now() + sec * 1000;
  }

  async del(key: string): Promise<void> {
    this.store.delete(key);
  }

  /** 测试辅助:看 key 的 TTL 毫秒(负数 = 不存在,null = 永不过期)。 */
  ttlMs(key: string): number | null {
    const e = this.store.get(key);
    if (!e) return -1;
    if (e.expAt === null) return null;
    return e.expAt - Date.now();
  }

  /** 测试辅助:全部 key,便于 snapshot。 */
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.store.entries()) {
      if (v.expAt !== null && v.expAt <= Date.now()) continue;
      out[k] = v.val;
    }
    return out;
  }
}

/**
 * ioredis → HealthRedis 适配。ioredis 的 `set(k,v,'EX',sec)` 签名固定,
 * 不要和 ioredis 通用 Pipeline 搞混。
 */
export function wrapIoredisForHealth(r: {
  get: (k: string) => Promise<string | null>;
  set: (
    k: string,
    v: string,
    mode?: "EX",
    ex?: number,
  ) => Promise<"OK" | null>;
  incr: (k: string) => Promise<number>;
  expire: (k: string, sec: number) => Promise<number>;
  del: (k: string) => Promise<number>;
}): HealthRedis {
  return {
    async get(key) {
      return r.get(key);
    },
    async set(key, val, opts) {
      if (opts?.exSec !== undefined) {
        await r.set(key, val, "EX", opts.exSec);
      } else {
        await r.set(key, val);
      }
    },
    async incr(key) {
      return r.incr(key);
    },
    async expire(key, sec) {
      await r.expire(key, sec);
    },
    async del(key) {
      await r.del(key);
    },
  };
}
