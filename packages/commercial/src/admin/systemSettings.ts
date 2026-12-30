/**
 * V3 Phase 4H — `system_settings` 运营运行时设置(超管 only)。
 *
 * 与其它三类设置严格分离:
 *   - user_preferences  → 一人一行,前端 GET/PATCH /api/me/preferences
 *   - model_pricing     → 模型价目,GET/PATCH /api/admin/pricing/*
 *   - **system_settings** → 全局运营开关,GET/PUT /api/admin/settings/:key
 *
 * 安全护栏:
 *   - **Key allowlist**:KEY_SCHEMAS 之外的 key 一律 400(避免攻击者写垃圾 JSONB)。
 *   - **Per-key zod schema**:value 形态严格校验。失败 400。
 *   - **同事务 admin_audit**:每次 PUT 在同一 tx 内写 audit before/after 完整快照。
 *
 * 默认值:
 *   - DEFAULTS 表里给每个 key 一个 sensible 默认。GET 命中空行 → 返默认。
 *   - 应用代码读这些 key 时也走 `getSystemSetting(key)` → 自动 fallback 到默认。
 *
 * 版本:预算中心用配置快照的 expectedEpoch 防并发覆盖；旧调用保持原有写入语义。
 */

import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import {
  PLATFORM_REASONING_EFFORTS,
  type ConfigAffectedScope,
  type ConfigPreviewResult,
  type ConfigRollbackRequest,
  type ConfigSourceProvenance,
} from "@openclaude/protocol";
import { z } from "zod";
import {
  configRegistry,
  type ConfigKeySpec,
  type ConfigWriteGuard,
} from "../configRegistry/index.js";
import { query, tx, type QueryRunner } from "../db/queries.js";
import { writeAdminAudit } from "./audit.js";
import { SENSITIVE_KEY_RE } from "./auditRedact.js";
import { safeEnqueueAlert } from "./alertOutbox.js";
import { EVENTS } from "./alertEvents.js";
import {
  CONFIG_SYNC_NOTIFY_CHANNEL,
  getConfigSyncBus,
} from "./configSyncBus.js";
import { writeCondition } from "../selfheal/conditions.js";
import { SYSTEM_MAINTENANCE_ON } from "../selfheal/conditionKeys.js";
import { rootLogger } from "../logging/logger.js";
import { autoDreamSelection } from "../types/billingOperations.js";
import {
  featureSettingDefaults, readResolvedSetting, settingTimestamp as toIsoString,
} from "../db/featureSettingRead.js";

// ─── Allowlist + per-key schema ───────────────────────────────────────

/** 全部允许的 key + 对应 zod schema(value 形态 + 范围)。 */
export const KEY_SCHEMAS = {
  /** docker 容器空闲多少分钟后被 idle sweep 回收。整数,1..1440(24h)。 */
  idle_sweep_min: z.number().int().min(1).max(1440),
  /** 是否允许新用户注册。`false` → /api/auth/register 直接 403。 */
  allow_registration: z.boolean(),
  /** 注册新用户时的默认 effort(若用户未在 /api/me/preferences 显式设置)。 */
  default_effort: z.enum(PLATFORM_REASONING_EFFORTS),
  /** 单用户每分钟 chat 请求上限。整数,1..1000。 */
  rate_limit_chat_per_min: z.number().int().min(1).max(1000),
  /** 维护模式;true → 非 admin 用户的所有 /api/* 返 503 SERVICE_UNAVAILABLE。 */
  maintenance_mode: z.boolean(),
  // ── T-63 admin 告警(WeChat 推送)总开关 + 规则阈值 ──
  /** 全局告警开关;false → 所有 polled rule tick 直接 return(passive 事件照发)。 */
  alerts_enabled: z.boolean(),
  /** risk.signup_spike 阈值:N 分钟内注册数 ≥ 此数触发。整数,1..10000。 */
  alerts_signup_spike_threshold: z.number().int().min(1).max(10_000),
  /** risk.signup_spike 时间窗口(分钟)。整数,1..240。 */
  alerts_signup_window_min: z.number().int().min(1).max(240),
  /** risk.rate_limit_spike 阈值:N 分钟内 rate_limit_events.blocked 数 ≥ 此数触发。整数,1..100000。 */
  alerts_rate_limit_spike_threshold: z.number().int().min(1).max(100_000),
  /** risk.rate_limit_spike 时间窗口(分钟)。整数,1..240。 */
  alerts_rate_limit_window_min: z.number().int().min(1).max(240),
  /** risk.login_failure_spike 阈值:N 分钟内 login 路由被限流次数 ≥ 此数触发。整数,1..10000。 */
  alerts_login_failure_spike_threshold: z.number().int().min(1).max(10_000),
  /** risk.login_failure_spike 时间窗口(分钟)。整数,1..240。 */
  alerts_login_failure_window_min: z.number().int().min(1).max(240),
  /**
   * risk.silent_new_user_cohort 阈值:过去 24h 注册但从未发过请求的人数 ≥ 此数触发。
   * 整数,1..10000。窗口固定 24h(无对应 *_window_min)。
   */
  alerts_silent_new_user_threshold: z.number().int().min(1).max(10_000),
  // ── Onboarding inbox 自动触达(R1..R6;详见 inbox/onboarding.ts)──
  /** 总开关;false → onboarding 调度器 tick 立即返回,不写任何 inbox。 */
  onboarding_enabled: featureSettingDefaults.onboarding_enabled.schema,
  /** dry-run;true → 走完整 SELECT 但事务回滚,不写 inbox(用来观察会触达多少人)。 */
  onboarding_dry_run: featureSettingDefaults.onboarding_dry_run.schema,
  // ── 邮箱域名黑名单(反薅羊毛 — 2026-05-22) ──
  /**
   * 注册/邮箱验证拒收的域名列表(精确根域 + 边界 suffix 匹配)。
   *
   * 每项必须是合法 ASCII 域名(全小写,无前后空白,无 wildcard);上限 500 项。
   * 命中规则见 `auth/register.ts:isEmailDomainBlocked`:
   *   - `domain === rule` 或 `domain.endsWith("." + rule)` 视为命中
   *   - 注册路径(POST /api/auth/register)命中 → 400 EMAIL_DOMAIN_BLOCKED
   *   - 邮箱验证路径(POST /api/auth/verify-email)在验证码校验通过后再查一次,
   *     用于挡掉上线**前**已注册未验证的 disposable 邮箱存量(避免他们仍然
   *     完成验证拿赠金)。
   *
   * 不在此规则内 — LDC SSO 合成域 `users.claudeai.chat` 走 socialLogin.ts,
   * 不经过 register/verifyEmail 路径,天然不受此规则约束。
   */
  register_email_domain_blocklist: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .min(3)
        .max(253)
        .regex(
          /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/,
          "invalid domain",
        ),
    )
    .max(500),
  // ── v3 反关联根治 — 灰度型 feature flag(从 env-only 迁过来,v1.0.207) ──
  /**
   * Phase 6 account_uuid 锚定执行模式(0070 plan §3.0)。
   *
   *   - `off`(默认):applyUpstreamAuth account_uuid 分支早退,builder HMAC 占位透出
   *   - `fail_open`:hook 重写非 null;null 时跳过(HMAC 占位)
   *   - `fail_closed`:scheduler 过滤 account_uuid IS NULL 候选;hook 强制重写
   *
   * pickUpstream 入口读一次冻结到局部常量,scheduler.pick + makeOAuthPoolUpstream
   * 同值消费,避免热改时两处读不一致(plan §5.5.4 + Codex round 2 MINOR 1)。
   */
  phase6_account_uuid_enforce: z.enum(["off", "fail_open", "fail_closed"]),
  /**
   * v3 反关联根治 — chat_session_account_pin 三态调度模式。
   *
   *   - `off`(默认):scheduler 走旧 WRH-only 路径,不查/不写 csap
   *   - `observe`:WRH 主导 pick + 同步读 csap 比对,console.log 出
   *     `evt:'session_pin_observe'` 计数 outcome ∈ {pin_miss, pin_unbound, consistent, divergent}
   *   - `enforce`:csap pin 命中 sticky;unbound 抛 SessionPinUnboundError(409)
   *     让客户端透明 x-force-repin:1 重试;pin miss 走"既往足迹优先"+ race-safe INSERT
   *
   * 灰度路线 off → observe(收集 1~3 天 outcome,divergent / (consistent + divergent)
   * < 0.5% 安全)→ enforce。
   */
  session_pin_mode: z.enum(["off", "observe", "enforce"]),
  /** OCV5-424 user affinity: max users bound to one subscription account (new bindings only). */
  pool_affinity_max_users_per_subscription: z.number().int().min(1).max(1000),
  /** OCV5-424: new requests per minute per subscription account before spilling to another. */
  pool_affinity_rate_per_min: z.number().int().min(1).max(10_000),
  /** OCV5-424: concurrent Antigravity turns per Google account before spilling. */
  pool_affinity_antigravity_inflight: z.number().int().min(1).max(100),
  /** OCV5-424: Antigravity turns per minute per Google account before spilling. */
  pool_affinity_antigravity_rate_per_min: z.number().int().min(1).max(10_000),
  /** V5 Auto-Dream background consolidator model; validated against the live catalog on write. */
  auto_dream_model: featureSettingDefaults.auto_dream_model.schema,
  /**
   * P1 desktop virtual container hot switch. Default off.
   * Ignored unless OC_DESKTOP_VIRTUAL_CONTAINER=1 (env fail-closed).
   */
  desktop_virtual_container: z.boolean(),
  /** User ids allowed to enroll (admins always allowed; "*" opens to all active users). One entry per line in admin UI. */
  desktop_allowlist: z
    .array(z.string().trim().regex(/^(?:\*|[1-9][0-9]{0,18})$/))
    .max(10_000),
  /**
   * 第三阶段 P1(OCV5-559):master 进程日志级别热改。"env" = 用启动时的 env 值
   * (LOG_LEVEL / OPENCLAUDE_LOG_LEVEL);其它值覆盖 gateway 与商用版的共享级别,≤5 秒生效。
   */
  log_level: z.enum(["env", "trace", "debug", "info", "warn", "error"]),
} as const;

export type SystemSettingKey = keyof typeof KEY_SCHEMAS;
export type SystemSettingValue<K extends SystemSettingKey = SystemSettingKey> =
  z.infer<(typeof KEY_SCHEMAS)[K]>;

/** 默认值 —— 行不存在时 GET 返这里;应用代码读不到 row 也用这套默认。 */
export const DEFAULTS: { [K in SystemSettingKey]: SystemSettingValue<K> } = {
  idle_sweep_min: 30,
  // 2026-05-25 boss 决策:关闭新用户注册(含 LDC SSO 新建账号路径)。
  // 默认 false → 部署即生效,无需 DB 操作。重开走 admin PUT /api/admin/settings/allow_registration
  // 写 true,system_settings 行存在即覆盖默认。
  allow_registration: false,
  default_effort: "medium",
  rate_limit_chat_per_min: 60,
  maintenance_mode: false,
  alerts_enabled: true,
  alerts_signup_spike_threshold: 20,
  alerts_signup_window_min: 10,
  alerts_rate_limit_spike_threshold: 200,
  alerts_rate_limit_window_min: 10,
  alerts_login_failure_spike_threshold: 30,
  alerts_login_failure_window_min: 10,
  alerts_silent_new_user_threshold: 5,
  onboarding_enabled: featureSettingDefaults.onboarding_enabled.defaultValue,
  onboarding_dry_run: featureSettingDefaults.onboarding_dry_run.defaultValue,
  // 一次性邮箱常见域名 seed(2026-05-22)。policy:concrete domains only,无
  // wildcard / forwarding service(如 33mail / anonaddy 不收录,避免误伤);
  // 后续运营调整走 admin UI,不需要发版。
  register_email_domain_blocklist: [
    "10minutemail.com",
    "10minutemail.net",
    "guerrillamail.com",
    "guerrillamail.net",
    "guerrillamail.org",
    "guerrillamail.de",
    "guerrillamail.biz",
    "sharklasers.com",
    "mailinator.com",
    "temp-mail.org",
    "tempmail.com",
    "yopmail.com",
    "maildrop.cc",
    "trashmail.com",
    "mintemail.com",
    "mohmal.com",
    "emailondeck.com",
    "fakeinbox.com",
    "getairmail.com",
    "spambox.us",
    "dropmail.me",
    "mailcatch.com",
    "nada.email",
    "mailnesia.com",
    "discard.email",
    "fakermail.com",
    "throwawaymail.com",
    "dispostable.com",
    "fakemailgenerator.com",
    "tmpmail.org",
  ],
  // 反封复盘 2026-08 — 默认 fail_open:把 OAuth 账号的真实 account_uuid 锚进
  // metadata.user_id(仅当账号已捕获 uuid;为 null 时静默跳过,不排除该号),配合
  // device_id pin + session pin enforce,强化"一号 = 一稳定设备/账号"的画像。
  // 选 fail_open 而非 fail_closed:后者会把没 uuid 的号从候选里过滤掉,影响可用性;
  // fail_open 只在有 uuid 时锚定,无 uuid 不误伤。需更严可 admin 切 fail_closed。
  phase6_account_uuid_enforce: "fail_open",
  // 反封复盘 2026-08 — 默认 enforce:同一 chat session 粘同一订阅号,消除
  // "一个用户在 Anthropic 侧叉到多个 account_uuid"的关联信号(这是切号/多号
  // 规避限额的画像)。enforce 的唯一"硬"行为是绑定账号被封后抛 409
  // SESSION_PIN_UNBOUND —— 已有 force_repin / reset_session 客户端处理路径
  // (见 http/proxy/index.ts),正是反封想要的"不在会话中途静默切号"。
  // 如需回退观察:admin PUT /api/admin/settings/session_pin_mode = "observe"|"off"。
  session_pin_mode: "enforce",
  pool_affinity_max_users_per_subscription: 8,
  pool_affinity_rate_per_min: 30,
  pool_affinity_antigravity_inflight: 3,
  pool_affinity_antigravity_rate_per_min: 20,
  auto_dream_model: featureSettingDefaults.auto_dream_model.defaultValue,
  desktop_virtual_container: false,
  desktop_allowlist: [] as string[],
  log_level: "env",
};

/**
 * 给前端做 schema 自描述(admin UI 渲染表单用)。
 *
 * kind 取值约束 — 与 `packages/web/public/modules/admin.js` 的渲染分支一一对应:
 *   - `boolean` → `<select>` (true/false)
 *   - `number`  → `<input type=number>`,根据 min/max 提示范围
 *   - `enum`    → `<select>`,选项来自 enumValues
 *   - `string_array` → `<textarea>`,一行一个;save 时按 `\n`/`,` split + trim + lowercase
 */
export const KEY_META: Record<
  SystemSettingKey,
  {
    kind: "boolean" | "number" | "enum" | "string_array" | "model";
    enumValues?: string[];
    min?: number;
    max?: number;
    description: string;
  }
> = {
  idle_sweep_min: { kind: "number", min: 1, max: 1440, description: "Docker 容器空闲多少分钟后被回收" },
  allow_registration: { kind: "boolean", description: "是否允许新用户注册" },
  default_effort: {
    kind: "enum",
    enumValues: [...PLATFORM_REASONING_EFFORTS],
    description: "新用户默认 effort(用户未自定义时)",
  },
  rate_limit_chat_per_min: { kind: "number", min: 1, max: 1000, description: "单用户每分钟 chat 请求上限" },
  maintenance_mode: { kind: "boolean", description: "true=非 admin 全部 503(维护模式)" },
  alerts_enabled: { kind: "boolean", description: "全局告警总开关(passive 事件不受此影响)" },
  alerts_signup_spike_threshold: {
    kind: "number", min: 1, max: 10000,
    description: "risk.signup_spike 阈值:N 分钟内注册数 ≥ 此数触发",
  },
  alerts_signup_window_min: {
    kind: "number", min: 1, max: 240,
    description: "risk.signup_spike 时间窗口(分钟)",
  },
  alerts_rate_limit_spike_threshold: {
    kind: "number", min: 1, max: 100000,
    description: "risk.rate_limit_spike 阈值:N 分钟内 rate_limit_events.blocked 数 ≥ 此数触发",
  },
  alerts_rate_limit_window_min: {
    kind: "number", min: 1, max: 240,
    description: "risk.rate_limit_spike 时间窗口(分钟)",
  },
  alerts_login_failure_spike_threshold: {
    kind: "number", min: 1, max: 10000,
    description: "risk.login_failure_spike 阈值:N 分钟内 login 路由限流次数 ≥ 此数触发",
  },
  alerts_login_failure_window_min: {
    kind: "number", min: 1, max: 240,
    description: "risk.login_failure_spike 时间窗口(分钟)",
  },
  alerts_silent_new_user_threshold: {
    kind: "number", min: 1, max: 10000,
    description: "risk.silent_new_user_cohort 阈值:过去 24h 注册但从未发请求的人数 ≥ 此数触发(窗口固定 24h)",
  },
  onboarding_enabled: { kind: "boolean", description: "用户激活/留存自动 inbox 触达(R1..R6)总开关" },
  onboarding_dry_run: { kind: "boolean", description: "Onboarding dry-run:走完 SELECT 但事务回滚,不写 inbox" },
  register_email_domain_blocklist: {
    kind: "string_array",
    max: 500,
    description:
      "邮箱域名黑名单(一行一个;边界 suffix 匹配 — rule `foo.com` 自动覆盖 `*.foo.com`;LDC 合成域 users.claudeai.chat 不受此约束)",
  },
  phase6_account_uuid_enforce: {
    kind: "enum",
    enumValues: ["off", "fail_open", "fail_closed"],
    description:
      "Phase 6 account_uuid 锚定执行模式。灰度 off → fail_open(hook 重写非 null)→ fail_closed(scheduler 过滤 NULL 候选)",
  },
  pool_affinity_max_users_per_subscription: {
    kind: "number", min: 1, max: 1000,
    description: "按用户粘性:每个订阅账号最多绑定的用户数(只限制新绑定;全部满时仍分给最少的账号)",
  },
  pool_affinity_rate_per_min: {
    kind: "number", min: 1, max: 10000,
    description: "按用户粘性:每个订阅账号每分钟最多接的新请求,超出本次溢出到其他账号(绑定不变)",
  },
  pool_affinity_antigravity_inflight: {
    kind: "number", min: 1, max: 100,
    description: "按用户粘性:每个 Antigravity Google 账号同时进行的轮次上限,超出本次溢出",
  },
  pool_affinity_antigravity_rate_per_min: {
    kind: "number", min: 1, max: 10000,
    description: "按用户粘性:每个 Antigravity Google 账号每分钟轮次上限,超出本次溢出",
  },
  session_pin_mode: {
    kind: "enum",
    enumValues: ["off", "observe", "enforce"],
    description:
      "csap chat_session_account_pin 三态调度。灰度 off → observe(只观测打点)→ enforce(锁 sticky;409 让客户端 x-force-repin 重试)",
  },
  auto_dream_model: {
    kind: "model",
    description: "Auto-Dream 整理与全面优化模型（统一使用 active/public 的 MiniMax M3）",
  },
  desktop_virtual_container: {
    kind: "boolean",
    description: "桌面虚拟容器热开关(还需 OC_DESKTOP_VIRTUAL_CONTAINER=1)",
  },
  desktop_allowlist: {
    kind: "string_array",
    max: 10_000,
    description: '允许 enrollment 的用户 uid 列表(admin 默认有权;填 "*" 对全体用户开放;一行一个)',
  },
  log_level: {
    kind: "enum",
    enumValues: ["env", "trace", "debug", "info", "warn", "error"],
    description: "master 日志级别热改(env = 启动时的 LOG_LEVEL / OPENCLAUDE_LOG_LEVEL);改后 ≤5 秒生效,不重启",
  },
};

export const ALLOWED_KEYS: SystemSettingKey[] =
  Object.keys(KEY_SCHEMAS) as SystemSettingKey[];

/** All writable `system_settings.key` values registered across legacy 26 + ConfigRegistry L1/L2. */
export function isAllowedSettingKey(key: string): boolean {
  return key in KEY_SCHEMAS || configRegistry.hasSettingKey(key);
}

/** Return the authoritative ConfigKeySpec for any registered setting key (or undefined if not writable). */
export function getSettingSpec(key: string): ConfigKeySpec | undefined {
  return configRegistry.getSpecBySettingKey(key);
}

export interface SettingMetaDescriptor {
  kind: "boolean" | "number" | "enum" | "string_array" | "model" | "string" | "json";
  enumValues?: string[];
  min?: number;
  max?: number;
  description: string;
}

/** Return UI metadata for any registered setting key (legacy 26 or ConfigRegistry L1/L2). */
export function getSettingMeta(key: string): SettingMetaDescriptor | undefined {
  if (key in KEY_META) {
    return KEY_META[key as SystemSettingKey];
  }
  const spec = configRegistry.getSpecBySettingKey(key);
  if (!spec) return undefined;
  return {
    kind: spec.uiMeta?.kind ?? "json",
    ...(spec.uiMeta?.enumValues ? { enumValues: [...spec.uiMeta.enumValues] } : {}),
    ...(spec.uiMeta?.min !== undefined ? { min: spec.uiMeta.min } : {}),
    ...(spec.uiMeta?.max !== undefined ? { max: spec.uiMeta.max } : {}),
    description: spec.description,
  };
}

// ─── Errors & Write Guard ────────────────────────────────────────────

export class SystemSettingNotFoundError extends Error {
  constructor(key: string) {
    super(`system setting key not in allowlist: ${key}`);
    this.name = "SystemSettingNotFoundError";
  }
}

export class SystemSettingValidationError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(issues.join("; "));
    this.name = "SystemSettingValidationError";
    this.issues = issues;
  }
}

export class SystemSettingEpochConflictError extends Error {
  constructor() {
    super("配置版本已变化或暂时无法核验，请刷新后重新预览。");
    this.name = "SystemSettingEpochConflictError";
  }
}

export class SystemSettingWriteGuardError extends Error {
  readonly code: string;
  constructor(message: string, code = "CONFIG_WRITE_GUARD_BLOCKED") {
    super(message);
    this.name = "SystemSettingWriteGuardError";
    this.code = code;
  }
}

export class SystemSettingRollbackNotFoundError extends Error {
  constructor(key: string, targetVersion?: number) {
    super(
      targetVersion !== undefined
        ? `no history version ${targetVersion} found for setting: ${key}`
        : `no previous history version found for setting: ${key}`,
    );
    this.name = "SystemSettingRollbackNotFoundError";
  }
}

/**
 * Minimal structural DB interface for transactional writes / read-only preview.
 * Accepts a `pg.Pool`, a mock pool with `connect()`, or `null` (defaults to global pool).
 */
export interface SystemSettingsDb {
  query<Row extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ): Promise<QueryResult<Row>>;
  connect?(): Promise<PoolClient>;
}

let activeWriteGuard: ConfigWriteGuard | null = null;

/**
 * Register a pre-write guard hook (Wave 2 commercial T2 interception point).
 * Default (`null`) permits selfhost admin writes after auth + audit.
 */
export function setConfigWriteGuard(guard: ConfigWriteGuard | null): void {
  activeWriteGuard = guard;
}

export function getConfigWriteGuard(): ConfigWriteGuard | null {
  return activeWriteGuard;
}

/**
 * Convenience factory for commercial deployments requiring an explicit change ticket
 * on `riskTier === 'T2'` high-risk settings.
 */
export function createCommercialT2WriteGuard(): ConfigWriteGuard {
  return (ctx) => {
    if (ctx.target.riskTier === "T2" && !ctx.changeTicket?.trim()) {
      throw new SystemSettingWriteGuardError(
        `high-risk T2 setting "${ctx.target.settingKey}" requires X-Admin-Change-Ticket`,
        "T2_CHANGE_TICKET_REQUIRED",
      );
    }
  };
}

// ─── Internal helpers ────────────────────────────────────────────────

function resolveWritableSpec(key: string): {
  spec: ConfigKeySpec | undefined;
  schema: z.ZodTypeAny;
  defaultValue: unknown;
} {
  const spec = configRegistry.getSpecBySettingKey(key);
  if (spec) {
    return { spec, schema: spec.schema, defaultValue: spec.defaultValue };
  }
  if (key in KEY_SCHEMAS) {
    const k = key as SystemSettingKey;
    return { spec: undefined, schema: KEY_SCHEMAS[k], defaultValue: DEFAULTS[k] };
  }
  throw new SystemSettingNotFoundError(key);
}

function isUndefinedTableError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  if (e.code === "42P01") return true;
  return typeof e.message === "string" && /relation\s+.+\s+does\s+not\s+exist/i.test(e.message);
}

async function runInTx<T>(
  db: SystemSettingsDb | null | undefined,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!db) {
    return tx(fn);
  }
  if (typeof db.connect === "function") {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  return fn(db as unknown as PoolClient);
}

// Reject stale previews and no-ops early. This read is deliberately not the write
// fence: acquiring the global lock before the setting upsert would invert lock order.
async function checkExpectedEpoch(
  db: Pick<SystemSettingsDb, "query"> | null | undefined,
  expected: string,
): Promise<void> {
  const sql = "SELECT epoch::text AS epoch FROM config_sync_epoch WHERE id = 1";
  try {
    const res = db ? await db.query<{ epoch: string }>(sql) : await query<{ epoch: string }>(sql);
    if ((res.rows.length ? res.rows[0].epoch : "0") !== expected) {
      throw new SystemSettingEpochConflictError();
    }
  } catch (err) {
    if (isUndefinedTableError(err)) throw new SystemSettingEpochConflictError();
    throw err;
  }
}

async function bumpConfigSyncEpochTx(
  client: PoolClient,
  key: string,
  expected?: string,
): Promise<string> {
  await client.query("SAVEPOINT sp_config_sync_epoch");
  try {
    const res = await client.query<{ epoch: string }>(
      `INSERT INTO config_sync_epoch (id, epoch, updated_at, last_key)
       VALUES (1, 1, NOW(), $1)
       ON CONFLICT (id) DO UPDATE
         SET epoch = config_sync_epoch.epoch + 1,
             updated_at = NOW(),
             last_key = EXCLUDED.last_key
       RETURNING epoch::text AS epoch`,
      [key],
    );
    // INSERT ... ON CONFLICT serializes all writers at the existing epoch row,
    // including concurrent first writes when id=1 does not exist. A mismatch
    // aborts the enclosing transaction before history, audit, NOTIFY or alerts.
    if (expected !== undefined && res.rows[0]?.epoch !== String(BigInt(expected) + 1n)) {
      throw new SystemSettingEpochConflictError();
    }
    await client.query("RELEASE SAVEPOINT sp_config_sync_epoch");
    return res.rows[0]?.epoch ?? "1";
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT sp_config_sync_epoch").catch(() => {});
    if (isUndefinedTableError(err)) {
      if (expected !== undefined) throw new SystemSettingEpochConflictError();
      return "0";
    }
    throw err;
  }
}

async function insertSettingHistoryTx(
  client: PoolClient,
  entry: {
    key: string;
    version: string;
    value: unknown;
    previousValue: unknown;
    action: "set" | "rollback_previous" | "rollback_default";
    description: string | null;
    changedBy: bigint | number | string;
  },
): Promise<void> {
  await client.query("SAVEPOINT sp_system_settings_history");
  try {
    await client.query(
      `INSERT INTO system_settings_history
         (key, version, value, previous_value, action, description, changed_by, changed_at)
       VALUES ($1, $2::bigint, $3::jsonb, $4::jsonb, $5, $6, $7::bigint, NOW())`,
      [
        entry.key,
        entry.version,
        entry.value === undefined ? null : JSON.stringify(entry.value),
        entry.previousValue === undefined ? null : JSON.stringify(entry.previousValue),
        entry.action,
        entry.description,
        String(entry.changedBy),
      ],
    );
    await client.query("RELEASE SAVEPOINT sp_system_settings_history");
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT sp_system_settings_history").catch(() => {});
    if (isUndefinedTableError(err)) {
      return;
    }
    throw err;
  }
}

async function emitConfigChangedNotifyTx(
  client: PoolClient,
  epoch: string,
  key: string,
): Promise<void> {
  await client.query("SELECT pg_notify($1, $2)", [
    CONFIG_SYNC_NOTIFY_CHANNEL,
    JSON.stringify({ epoch, key }),
  ]);
}

async function triggerLocalSyncNow(): Promise<void> {
  const bus = getConfigSyncBus();
  if (!bus) return;
  try {
    await bus.syncNow();
  } catch (err) {
    rootLogger.warn("config_sync_bus_post_write_sync_failed", {
      subsys: "systemSettings",
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

function computeAffectedScopes(spec: ConfigKeySpec | undefined): ConfigAffectedScope[] {
  const scopes: ConfigAffectedScope[] = ["master"];
  if (!spec) return scopes;
  const egressOwners = new Set([
    "provider-ops",
    "llm-proxy",
    "accounts",
    "config-sync",
    "commercial-logging",
    "platform-config",
    "platform-ratelimit",
    "dispatch",
    "catalog",
    "billing",
  ]);
  if (spec.tier === "L2") {
    scopes.push("egress", "container");
    if (spec.containerProjection?.surface === "features") {
      scopes.push("browser");
    }
  } else if (egressOwners.has(spec.owner)) {
    scopes.push("egress");
  }
  return scopes;
}

// ─── Public API ──────────────────────────────────────────────────────

export interface SystemSettingRow<K extends string = SystemSettingKey> {
  key: K;
  value: K extends SystemSettingKey ? SystemSettingValue<K> : unknown;
  description: string | null;
  updated_at: string; // ISO-8601
  updated_by: string | null; // bigint as string
  /** true ⇔ row 不存在,value 来自 DEFAULTS / env fallback。 */
  is_default: boolean;
}

/** 列出全部 legacy allowlist key 的当前值(行不存在 → DEFAULTS,is_default=true)。 */
export async function listSystemSettings(runner?: QueryRunner): Promise<SystemSettingRow[]> {
  const r = await query<{
    key: string;
    value: unknown;
    description: string | null;
    updated_at: Date;
    updated_by: string | null;
  }>(
    `SELECT key, value, description, updated_at, updated_by::text AS updated_by
       FROM system_settings`,
    undefined,
    runner,
  );
  const byKey = new Map<string, (typeof r.rows)[number]>();
  for (const row of r.rows) byKey.set(row.key, row);
  const out: SystemSettingRow[] = [];
  for (const k of ALLOWED_KEYS) {
    const row = byKey.get(k);
    if (!row) {
      out.push({
        key: k,
        value: DEFAULTS[k],
        description: null,
        updated_at: new Date(0).toISOString(),
        updated_by: null,
        is_default: true,
      } as SystemSettingRow);
      continue;
    }
    const parsed = KEY_SCHEMAS[k].safeParse(row.value);
    out.push({
      key: k,
      value: (parsed.success ? parsed.data : DEFAULTS[k]) as SystemSettingValue,
      description: row.description,
      updated_at: toIsoString(row.updated_at),
      updated_by: row.updated_by,
      is_default: false,
    } as SystemSettingRow);
  }
  return out;
}

/**
 * 读单个 key（支持既有 26 键 + 全部 ConfigRegistry L1/L2 `settingKey`）。
 * 允许 key 但行不存在 → 返默认 + `is_default=true`。
 * 不允许的 key（含全部 L0/secret 键）→ 抛 `SystemSettingNotFoundError`。
 */
export async function getSystemSetting<K extends SystemSettingKey>(
  key: K,
): Promise<SystemSettingRow<K>>;
export async function getSystemSetting(key: string): Promise<SystemSettingRow<string>>;
export async function getSystemSetting(key: string): Promise<SystemSettingRow<string>> {
  return readResolvedSetting(key, resolveWritableSpec(key));
}

export interface SetSystemSettingCtx {
  adminId: bigint | number | string;
  /** Decimal text from the configuration snapshot; omitted by legacy clients. */
  expectedEpoch?: string;
  ip?: string | null;
  userAgent?: string | null;
  /** 可选自由文本,记录改动原因(写入 description 列)。 */
  description?: string | null;
  /** 商业版 T2 高危键可选审批/变更票据。 */
  changeTicket?: string | null;
  /** 可选 DB 连接池注入（单测用；生产默认全局 PG pool）。 */
  db?: SystemSettingsDb | null;
}

// Preview, write and rollback all consult the live catalog, never a cached list of choices.
async function validateOptimizer(value: unknown): Promise<void> {
  try {
    await autoDreamSelection.get().assertSelectable(String(value));
  } catch (err) {
    throw new SystemSettingValidationError([
      err instanceof Error ? err.message : "auto-dream model is unavailable",
    ]);
  }
}

/**
 * UPSERT 单个 key（支持全部已登记 L1/L2 `settingKey`）。
 * 原子事务：`SELECT ... FOR UPDATE` → 幂等短路 → `UPSERT system_settings` →
 * bump `config_sync_epoch`（`42P01` 优雅降级）→ 写 `system_settings_history` →
 * `writeAdminAudit('system_settings.set')` → `pg_notify('system_config_changed')` →
 * 提交后立即 `getConfigSyncBus()?.syncNow()`。
 */
export async function setSystemSetting<K extends SystemSettingKey>(
  key: K,
  rawValue: unknown,
  ctx: SetSystemSettingCtx,
): Promise<SystemSettingRow<K>>;
export async function setSystemSetting(
  key: string,
  rawValue: unknown,
  ctx: SetSystemSettingCtx,
): Promise<SystemSettingRow<string>>;
export async function setSystemSetting(
  key: string,
  rawValue: unknown,
  ctx: SetSystemSettingCtx,
): Promise<SystemSettingRow<string>> {
  const { spec, schema } = resolveWritableSpec(key);
  const parsed = schema.safeParse(rawValue);
  if (!parsed.success) {
    throw new SystemSettingValidationError(
      parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`),
    );
  }
  const value = parsed.data;
  if (key === "auto_dream_model") await validateOptimizer(value);

  let mutated = false;
  const result = await runInTx(ctx.db, async (client: PoolClient) => {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('system_settings'), hashtext($1))",
      [key],
    );
    const before = await client.query<{
      value: unknown;
      description: string | null;
      updated_at: Date;
      updated_by: string | null;
    }>(
      `SELECT value, description, updated_at, updated_by::text AS updated_by
         FROM system_settings WHERE key = $1 FOR UPDATE`,
      [key],
    );
    const beforeValue = before.rows.length === 0 ? null : before.rows[0].value;
    const beforeDesc = before.rows.length === 0 ? null : before.rows[0].description;
    const newDesc = ctx.description === undefined ? beforeDesc : ctx.description;
    if (ctx.expectedEpoch !== undefined) await checkExpectedEpoch(client, ctx.expectedEpoch);

    // 幂等短路:value 与 description 均未变 → 不 bump epoch、不写历史、不审计、不 NOTIFY
    const isSameValue = JSON.stringify(beforeValue) === JSON.stringify(value);
    const isSameDesc = (beforeDesc ?? null) === (newDesc ?? null);
    if (before.rows.length > 0 && isSameValue && isSameDesc) {
      const r = before.rows[0];
      return {
        key,
        value,
        description: r.description,
        updated_at: toIsoString(r.updated_at),
        updated_by: r.updated_by,
        is_default: false,
      };
    }

    if (activeWriteGuard) {
      await activeWriteGuard({
        target: {
          id: spec?.id ?? key,
          settingKey: key,
          tier: spec?.tier ?? "L1",
          riskTier: spec?.riskTier ?? "T1",
          envKey: spec?.envKey,
        },
        adminId: ctx.adminId,
        beforeValue,
        afterValue: value,
        mode: "set",
        reason: newDesc ?? null,
        changeTicket: ctx.changeTicket ?? null,
        ip: ctx.ip ?? null,
      });
    }

    const upsert = await client.query<{
      value: unknown;
      description: string | null;
      updated_at: Date;
      updated_by: string | null;
    }>(
      `INSERT INTO system_settings (key, value, description, updated_at, updated_by)
       VALUES ($1, $2::jsonb, $3, NOW(), $4::bigint)
       ON CONFLICT (key) DO UPDATE
         SET value       = EXCLUDED.value,
             description = EXCLUDED.description,
             updated_at  = NOW(),
             updated_by  = EXCLUDED.updated_by
       RETURNING value, description, updated_at, updated_by::text AS updated_by`,
      [key, JSON.stringify(value), newDesc, String(ctx.adminId)],
    );
    const row = upsert.rows[0];

    const newEpoch = await bumpConfigSyncEpochTx(client, key, ctx.expectedEpoch);
    await insertSettingHistoryTx(client, {
      key,
      version: newEpoch,
      value,
      previousValue: beforeValue,
      action: "set",
      description: newDesc ?? null,
      changedBy: ctx.adminId,
    });

    const wholeValueSensitive = SENSITIVE_KEY_RE.test(key);
    const auditValue = (v: unknown): unknown =>
      wholeValueSensitive && v !== null && v !== undefined
        ? { __redacted: true, ...(typeof v === "string" ? { len: v.length } : {}) }
        : v;
    await writeAdminAudit(client, {
      adminId: ctx.adminId,
      action: "system_settings.set",
      target: `setting:${key}`,
      before: { value: auditValue(beforeValue), description: beforeDesc },
      after: { value: auditValue(value), description: newDesc, epoch: newEpoch },
      ip: ctx.ip ?? null,
      userAgent: ctx.userAgent ?? null,
    });

    await emitConfigChangedNotifyTx(client, newEpoch, key);
    mutated = true;

    if (!isSameValue) {
      emitSystemSettingChangeAlert(key, beforeValue, value, ctx.adminId);
    }

    return {
      key,
      value,
      description: row.description,
      updated_at: toIsoString(row.updated_at),
      updated_by: row.updated_by,
      is_default: false,
    };
  });

  if (mutated) {
    await triggerLocalSyncNow();
  }
  return result;
}

/**
 * 一键回滚单个设置键：
 * - `mode: 'previous'`：从 `system_settings_history` 恢复上一版本（或指定 `targetVersion`）；
 * - `mode: 'default'`：删除 `system_settings` DB override 行，立即恢复为 env fallback / default。
 * 同事务写历史、`admin_audit('system_settings.rollback')`、bump epoch、`pg_notify`，提交后 `syncNow()`。
 */
export async function rollbackSystemSetting(
  db: SystemSettingsDb | null | undefined,
  key: string,
  req: ConfigRollbackRequest,
  actor: SetSystemSettingCtx,
): Promise<SystemSettingRow<string>> {
  const { spec, schema, defaultValue } = resolveWritableSpec(key);
  if (req.mode !== "previous" && req.mode !== "default") {
    throw new SystemSettingValidationError(["mode: must be 'previous' or 'default'"]);
  }
  if (
    req.targetVersion !== undefined &&
    (!Number.isSafeInteger(req.targetVersion) || req.targetVersion < 0)
  ) {
    throw new SystemSettingValidationError(["targetVersion: must be a non-negative integer"]);
  }

  let mutated = false;
  const result = await runInTx(db, async (client: PoolClient) => {
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('system_settings'), hashtext($1))",
      [key],
    );
    const before = await client.query<{
      value: unknown;
      description: string | null;
      updated_at: Date;
      updated_by: string | null;
    }>(
      `SELECT value, description, updated_at, updated_by::text AS updated_by
         FROM system_settings WHERE key = $1 FOR UPDATE`,
      [key],
    );
    const beforeValue = before.rows.length === 0 ? null : before.rows[0].value;
    const beforeDesc = before.rows.length === 0 ? null : before.rows[0].description;
    const reason = req.reason ?? null;
    if (actor.expectedEpoch !== undefined) await checkExpectedEpoch(client, actor.expectedEpoch);

    let targetDbValue: unknown = null;
    let shouldDeleteRow = false;
    let historyAction: "rollback_previous" | "rollback_default";

    if (req.mode === "default") {
      shouldDeleteRow = true;
      targetDbValue = null;
      historyAction = "rollback_default";
    } else {
      historyAction = "rollback_previous";
      let histRows: Array<{
        version: string;
        value: unknown;
        previous_value: unknown;
      }>;
      try {
        if (req.targetVersion !== undefined) {
          const hr = await client.query<{
            version: string;
            value: unknown;
            previous_value: unknown;
          }>(
            `SELECT version::text AS version, value, previous_value
               FROM system_settings_history
              WHERE key = $1 AND version = $2::bigint
              ORDER BY id DESC
              LIMIT 1`,
            [key, String(req.targetVersion)],
          );
          histRows = hr.rows;
        } else {
          const hr = await client.query<{
            version: string;
            value: unknown;
            previous_value: unknown;
          }>(
            `SELECT version::text AS version, value, previous_value
               FROM system_settings_history
              WHERE key = $1
              ORDER BY id DESC
              LIMIT 1`,
            [key],
          );
          histRows = hr.rows;
        }
      } catch (err) {
        if (isUndefinedTableError(err)) {
          throw new SystemSettingRollbackNotFoundError(key, req.targetVersion);
        }
        throw err;
      }

      if (histRows.length === 0) {
        throw new SystemSettingRollbackNotFoundError(key, req.targetVersion);
      }

      const targetRaw =
        req.targetVersion !== undefined ? histRows[0]!.value : histRows[0]!.previous_value;

      if (targetRaw === null || targetRaw === undefined) {
        shouldDeleteRow = true;
        targetDbValue = null;
      } else {
        const checked = schema.safeParse(targetRaw);
        if (!checked.success) {
          throw new SystemSettingValidationError(
            checked.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`),
          );
        }
        if (key === "auto_dream_model") await validateOptimizer(checked.data);
        targetDbValue = checked.data;
      }
    }

    const effectiveAfterValue = shouldDeleteRow ? defaultValue : targetDbValue;

    if (activeWriteGuard) {
      await activeWriteGuard({
        target: {
          id: spec?.id ?? key,
          settingKey: key,
          tier: spec?.tier ?? "L1",
          riskTier: spec?.riskTier ?? "T1",
          envKey: spec?.envKey,
        },
        adminId: actor.adminId,
        beforeValue,
        afterValue: effectiveAfterValue,
        mode: historyAction,
        reason,
        changeTicket: actor.changeTicket ?? null,
        ip: actor.ip ?? null,
      });
    }

    let rowUpdatedAt = new Date().toISOString();
    let rowUpdatedBy: string | null = String(actor.adminId);
    let rowDesc: string | null = reason;

    if (shouldDeleteRow) {
      await client.query("DELETE FROM system_settings WHERE key = $1", [key]);
    } else {
      const upsert = await client.query<{
        value: unknown;
        description: string | null;
        updated_at: Date;
        updated_by: string | null;
      }>(
        `INSERT INTO system_settings (key, value, description, updated_at, updated_by)
         VALUES ($1, $2::jsonb, $3, NOW(), $4::bigint)
         ON CONFLICT (key) DO UPDATE
           SET value       = EXCLUDED.value,
               description = EXCLUDED.description,
               updated_at  = NOW(),
               updated_by  = EXCLUDED.updated_by
         RETURNING value, description, updated_at, updated_by::text AS updated_by`,
        [key, JSON.stringify(targetDbValue), reason, String(actor.adminId)],
      );
      if (upsert.rows[0]) {
        rowUpdatedAt = toIsoString(upsert.rows[0].updated_at);
        rowUpdatedBy = upsert.rows[0].updated_by;
        rowDesc = upsert.rows[0].description;
      }
    }

    const newEpoch = await bumpConfigSyncEpochTx(client, key, actor.expectedEpoch);
    await insertSettingHistoryTx(client, {
      key,
      version: newEpoch,
      value: shouldDeleteRow ? null : targetDbValue,
      previousValue: beforeValue,
      action: historyAction,
      description: reason,
      changedBy: actor.adminId,
    });

    await writeAdminAudit(client, {
      adminId: actor.adminId,
      action: "system_settings.rollback",
      target: `setting:${key}`,
      before: { value: beforeValue, description: beforeDesc },
      after: {
        mode: req.mode,
        targetVersion: req.targetVersion ?? null,
        value: effectiveAfterValue,
        restoredDefault: shouldDeleteRow,
        reason,
        epoch: newEpoch,
      },
      ip: actor.ip ?? null,
      userAgent: actor.userAgent ?? null,
    });

    await emitConfigChangedNotifyTx(client, newEpoch, key);
    mutated = true;

    if (JSON.stringify(beforeValue) !== JSON.stringify(effectiveAfterValue)) {
      emitSystemSettingChangeAlert(key, beforeValue, effectiveAfterValue, actor.adminId);
    }

    return {
      key,
      value: effectiveAfterValue,
      description: shouldDeleteRow ? null : rowDesc,
      updated_at: rowUpdatedAt,
      updated_by: shouldDeleteRow ? null : rowUpdatedBy,
      is_default: shouldDeleteRow,
    };
  });

  if (mutated) {
    await triggerLocalSyncNow();
  }
  return result;
}

/**
 * 纯校验与变更 Diff 预览（绝不写库）。
 * 返回变更前后有效值、来源溯源、受影响作用域与风险提示。
 */
export async function previewSystemSetting(
  db: SystemSettingsDb | null | undefined,
  key: string,
  rawValue: unknown,
  expectedEpoch?: string,
): Promise<ConfigPreviewResult> {
  const { spec, schema, defaultValue } = resolveWritableSpec(key);
  const parsed = schema.safeParse(rawValue);
  if (!parsed.success) {
    throw new SystemSettingValidationError(
      parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`),
    );
  }
  const candidateValue = parsed.data;
  if (key === "auto_dream_model") await validateOptimizer(candidateValue);

  let before: unknown = defaultValue;
  let provenanceBefore: ConfigSourceProvenance = "default";

  if (expectedEpoch !== undefined && !db && configRegistry.getEpoch().toString() !== expectedEpoch) {
    throw new SystemSettingEpochConflictError();
  }
  if (spec) {
    const resolved = configRegistry.resolveBySettingKey(key);
    before = resolved.value;
    provenanceBefore = resolved.provenance;
  }

  if (db && provenanceBefore !== "l0_gate_blocked") {
    try {
      const r = await db.query<{ value: unknown }>(
        "SELECT value FROM system_settings WHERE key = $1 LIMIT 1",
        [key],
      );
      if (r.rows.length > 0) {
        const checked = schema.safeParse(r.rows[0]!.value);
        if (checked.success) {
          before = checked.data;
          provenanceBefore = "db_override";
        }
      }
    } catch {
      // Preview stays non-destructive and falls back to registry snapshot on read errors
    }
  }

  if (expectedEpoch !== undefined) await checkExpectedEpoch(db, expectedEpoch);
  const warnings: string[] = [];
  let after: unknown = candidateValue;
  let provenanceAfter: ConfigSourceProvenance = "db_override";

  if (provenanceBefore === "l0_gate_blocked" && spec?.l0GateEnvKey) {
    after = spec.defaultValue;
    provenanceAfter = "l0_gate_blocked";
    warnings.push(
      `L0 fail-closed gate ${spec.l0GateEnvKey} is not set to "1"; override will be saved but remain inactive.`,
    );
  }

  const riskTier = spec?.riskTier ?? "T1";
  if (riskTier === "T2") {
    warnings.push(`High-risk T2 setting "${key}" — verify impact before applying.`);
  }
  if (key === "maintenance_mode" && candidateValue === true) {
    warnings.push("Enabling maintenance_mode returns HTTP 503 to all non-admin /api/* requests.");
  }
  if (key === "allow_registration" && candidateValue === true) {
    warnings.push("Enabling allow_registration opens public account signup.");
  }
  if (JSON.stringify(before) === JSON.stringify(after)) {
    warnings.push("No effective value change compared to current active configuration.");
  }

  return {
    key,
    tier: spec?.tier ?? "L1",
    riskTier,
    before,
    after,
    provenanceBefore,
    provenanceAfter,
    affectedScopes: computeAffectedScopes(spec),
    warnings,
  };
}

/**
 * 按 key 发对应告警:
 *   - maintenance_mode    → system.maintenance_mode_changed (warning)
 *   - 其余 alerts_* / rate_* / allow_registration 等 → 不发(太吵)
 *
 * model_pricing / topup_plans 的改动走 pricing.ts 自己的 setter,由那里发
 * system.pricing_changed。
 */
function emitSystemSettingChangeAlert(
  key: string,
  beforeValue: unknown,
  afterValue: unknown,
  adminId: bigint | number | string,
): void {
  if (key === "maintenance_mode") {
    const on = afterValue === true;
    safeEnqueueAlert({
      event_type: EVENTS.SYSTEM_MAINTENANCE_MODE_CHANGED,
      severity: "warning",
      title: on ? "维护模式已开启" : "维护模式已关闭",
      body: on
        ? `admin #${adminId} 开启了维护模式,所有非 admin 用户的 /api/* 将返 503。`
        : `admin #${adminId} 关闭了维护模式,服务恢复对外可用。`,
      payload: { key, before: beforeValue, after: afterValue, admin_id: String(adminId) },
      // dedupe 按分钟桶,避免 admin 快速开关刷屏
      dedupe_key: `system.maintenance_mode_changed:${new Date().toISOString().slice(0, 16)}`,
    });
    // selfheal 检测桥(收尾批 B1):维护开关 → condition 单写权威。开维护 firing=true
    // → reconciler 投影全站 banner incident;关维护 firing=false → 自动 resolve
    // (policy resolve_mode='manual' 不冲突:reconciler 只看 firing)。若 admin 在
    // 维护期间 resolve 该 incident,判定表按 mode='probe' 走 suppression:banner 压制、
    // 维护继续,关维护翻转时压制自动清,语义自洽。失败只警告(告警不拖垮设置写主链)。
    void writeCondition(SYSTEM_MAINTENANCE_ON, {
      mode: "probe",
      firing: on,
      level: "warning",
      snapshot: { key, admin_id: String(adminId) },
      // observedAt 缺省 → PG NOW()(单一时钟权威,免 0134 乱序守卫误伤)。
      observedAt: null,
    }).catch((err) => {
      rootLogger.warn("selfheal_maintenance_condition_write_failed", {
        subsys: "systemSettings",
        err: (err as Error)?.message ?? String(err),
      });
    });
  }
}
