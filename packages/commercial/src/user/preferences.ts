import { isPluginAvailable } from '../configRegistry/pluginAvailability.js'
/**
 * V3 Phase 2 Task 2G — 用户偏好(`user_preferences` 表)读写。
 *
 * 见 docs/v3/02-DEVELOPMENT-PLAN.md §2.5 / §5.1,03-MVP-CHECKLIST.md Task 2G。
 *
 * 设计:
 *   - 整张表为 `user_id PK + prefs JSONB + updated_at`,默认行不存在 → 视为 `{}`。
 *   - GET 路径:select * → 找不到也返默认空对象,避免前端二状态分支。
 *   - PATCH 路径:zod strict 白名单校验 patch(只接受已知字段);未知字段 400。
 *     合法 patch 与现有 prefs 做"浅 merge"(JSONB `||`),前端可一次只发改动字段。
 *     `null` 字段 = 删除该 key(JSONB `- 'key'`)。
 *   - 返回值:始终返完整快照 + updated_at,前端用作 etag/optimistic refresh。
 *
 * 字段 allowlist(MVP,按 migration 0011 注释):
 *   theme           : 'light' | 'dark' | 'auto'
 *   default_model   : string (1..64 chars;不强校 model_id 是否在 model_pricing)
 *   default_effort  : 'low' | 'medium' | 'high' | 'xhigh' | 'max'
 *   default_swarm_mode : boolean —— Antigravity 蜂群协作模式默认偏好(OCV5-927);缺省视为关
 *   notify_email    : boolean
 *   notify_telegram : boolean
 *   wechat_show_tool_calls : boolean
 *   wechat_proactive_push  : boolean —— 定时任务/提醒主动推送到微信(未设 + 已绑微信视为开)
 *   auto_dream_enabled     : boolean —— Max+ 用户显式开启的 V5 原生后台记忆整理
 *   auto_optimizer_enabled : boolean —— 已接受 V2 全面审计与匿名平台发现上报同意
 *   hotkeys         : Record<string, string>(最多 32 条,key/value <= 64 chars)
 *   intelligent_ui  : boolean —— 个人版交互式回答(OCV5-361);缺省视为开,false = 关
 *   input_prediction: boolean —— 个人版输入预测(OCV5-375);缺省视为开,false = 关
 *   disabled_plugins: string[] —— 已停用的插件 slug(OCV5-383,管理中心 → 插件的启用开关);缺省 = 全部启用
 *   enabled_plugins : string[] —— 用户打开过的默认关闭插件 slug(OCV5-388,env OC_PLUGINS_DEFAULT_OFF)
 *
 * 不做的:
 *   - 不做 etag / If-Match 乐观锁(MVP 只返当前快照,前端"最后写入赢"够用)
 *   - 不做合并冲突保护(冲突几率 ≈ 同一用户两个 tab 同时改;最坏后果 = 后写覆盖前写)
 */

import { randomUUID } from "node:crypto";
import { scanMemoryContent } from "@openclaude/storage";
import { PERSONAL_CHAT_PLATFORMS, PLATFORM_REASONING_EFFORTS, hasPromptPrivacyControlCharacters } from "@openclaude/protocol";
import { z } from "zod";
import { query, type QueryRunner } from "../db/queries.js";
import {
  normalizeAutoDreamPreferencePatch,
  resolveAutoDreamFeature,
} from "./autoDreamPreferenceCodec.js";

// ─── zod schema ───────────────────────────────────────────────────────────

const notificationChannel = z.enum(PERSONAL_CHAT_PLATFORMS);
const chatDeliverySchema = z.object({
  primary: notificationChannel.optional(),
  backup: notificationChannel.optional(),
  quiet: z.object({
    start: z.string().length(5),
    end: z.string().length(5),
    zone: z.string().max(64),
  }).strict().optional(),
}).strict();
const themeSchema = z.enum(["light", "dark", "auto"]);
const effortSchema = z.enum(PLATFORM_REASONING_EFFORTS);
const runningSendBehaviorSchema = z.enum(["steer", "queue", "interrupt"]);
const modelSchema = z.string().min(1).max(64);
const hotkeysSchema = z
  .record(z.string().min(1).max(64), z.string().min(1).max(64))
  .refine((o) => Object.keys(o).length <= 32, {
    message: "too many hotkeys (max 32)",
  });
/** 插件 slug(v1 provider id / 声明式 slug / 运行时插件 slug / 本机插件名)。去重后最多 200 个。 */
const disabledPluginsSchema = z
  .array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "invalid plugin slug"))
  .max(200)
  .refine((a) => new Set(a).size === a.length, { message: "duplicate plugin slug" });

/** Explicit nickname consent is scoped to one conversation; absent means disabled. */
const assistantProfileFields = {
  enabled: z.boolean(),
  nickname: z.string().trim().min(1).max(80).refine(value => !hasPromptPrivacyControlCharacters(value), "不接受控制字符").refine(value => scanMemoryContent(value).ok, "称呼应为简短名称，不能包含系统指令"),
  sessionId: z.string().min(1).max(256).refine(value => !hasPromptPrivacyControlCharacters(value), "不接受控制字符"),
};
const assistantProfileSchema = z.object(assistantProfileFields).strict();
const assistantProfileReadSchema = z.object(assistantProfileFields).strip();

/**
 * 全字段 schema(GET 返回 / 内部表示)。所有字段都是可选 — DB 默认行不存在时为空对象。
 * 读回 DB JSONB 使用 `.strip()`：滚动发布新增字段后，旧实例丢弃未知字段而非整行解析失败静默清零全部用户偏好。
 */
export const PreferencesSchema = z
  .object({
    theme: themeSchema.optional(),
    default_model: modelSchema.optional(),
    default_effort: effortSchema.optional(),
    default_swarm_mode: z.boolean().optional(),
    running_send_behavior: runningSendBehaviorSchema.optional(),
    notify_email: z.boolean().optional(),
    notify_telegram: z.boolean().optional(),
    qq_proactive_push: z.boolean().optional(),
    wechat_show_tool_calls: z.boolean().optional(),
    wechat_proactive_push: z.boolean().optional(),
    auto_dream_enabled: z.boolean().optional(),
    auto_dream_enhanced: z.boolean().optional(),
    auto_optimizer_enabled: z.boolean().optional(),
    hotkeys: hotkeysSchema.optional(),
    intelligent_ui: z.boolean().optional(),
    input_prediction: z.boolean().optional(),
    disabled_plugins: disabledPluginsSchema.optional(),
    enabled_plugins: disabledPluginsSchema.optional(),
    system_assistant_profile: assistantProfileReadSchema.optional(),
    system_assistant_recommendations: z.boolean().optional(),
  })
  .strip();
export type Preferences = z.infer<typeof PreferencesSchema>;

/**
 * PATCH 输入:每字段都是 optional,且接受 `null` 表示"删除该 key"。
 * `strict()` 拒绝未知字段(整个请求 400),避免静默存垃圾。
 */
export const PreferencesPatchSchema = z
  .object({
    theme: themeSchema.nullable().optional(),
    default_model: modelSchema.nullable().optional(),
    default_effort: effortSchema.nullable().optional(),
    default_swarm_mode: z.boolean().nullable().optional(),
    running_send_behavior: runningSendBehaviorSchema.nullable().optional(),
    notify_email: z.boolean().nullable().optional(),
    notify_telegram: z.boolean().nullable().optional(),
    qq_proactive_push: z.boolean().nullable().optional(),
    wechat_show_tool_calls: z.boolean().nullable().optional(),
    wechat_proactive_push: z.boolean().nullable().optional(),
    auto_dream_enabled: z.boolean().nullable().optional(),
    auto_optimizer_enabled: z.boolean().nullable().optional(),
    hotkeys: hotkeysSchema.nullable().optional(),
    intelligent_ui: z.boolean().nullable().optional(),
    input_prediction: z.boolean().nullable().optional(),
    disabled_plugins: disabledPluginsSchema.nullable().optional(),
    enabled_plugins: disabledPluginsSchema.nullable().optional(),
    system_assistant_profile: assistantProfileSchema.nullable().optional(),
    system_assistant_recommendations: z.boolean().nullable().optional(),
  })
  .strict();
export type PreferencesPatch = z.infer<typeof PreferencesPatchSchema>;
const storagePatchSchema = PreferencesPatchSchema.extend({
  // Only owner-scoped chat settings may select destinations; never expose via generic agent patches.
  chat_delivery: chatDeliverySchema.optional(),
  auto_dream_enhanced: z.boolean().optional(),
});

export interface PreferencesSnapshot {
  prefs: Preferences;
  updated_at: string; // ISO-8601
}

// ─── DB ops ───────────────────────────────────────────────────────────────

/** Drop retired opt-ins from readback so a later toggle cannot resubmit stale product choices. */
function visiblePreferences(prefs: Preferences): Preferences {
  return prefs.enabled_plugins ? { ...prefs, enabled_plugins: prefs.enabled_plugins.filter(isPluginAvailable) } : prefs;
}

/**
 * 读 user_preferences 行;不存在 → 返回 `{ prefs: {}, updated_at: <now> }`。
 *
 * 不会 INSERT 默认行(避免每次 GET 写一次 DB),只在 PATCH 时 upsert。
 */
export async function getPreferences(userId: bigint | string): Promise<PreferencesSnapshot> {
  const { prefs, updated_at } = await getAutoDreamPreferences(userId);
  return { prefs, updated_at };
}

// Private policy projection, from the same snapshot as the consent bits.
// Neither the public PATCH schema nor the assistant can submit generation IDs.
export async function getAutoDreamPreferences(userId: bigint | string): Promise<
  PreferencesSnapshot & { authorizationEpoch?: string; learningEpoch?: string }
> {
  const r = await query<{ prefs: unknown; updated_at: Date }>(
    `SELECT prefs, updated_at FROM user_preferences WHERE user_id = $1`,
    [String(userId)],
  );
  if (r.rows.length === 0) {
    return { prefs: {}, updated_at: new Date().toISOString() };
  }
  const row = r.rows[0];
  // DB 里存的可能被外部直接 UPDATE 过 → 仍跑一次 schema 兜底,过滤掉非法字段。
  const parsed = PreferencesSchema.safeParse(row.prefs);
  const stored = (row.prefs ?? {}) as Record<string, unknown>;
  const epoch = (key: string) => {
    const value = stored[key];
    return typeof value === "string" && /^[a-f0-9]{32}$/.test(value) ? value : undefined;
  };
  return {
    prefs: visiblePreferences(parsed.success ? parsed.data : {}),
    updated_at: row.updated_at.toISOString(),
    // A genuine legacy opt-in predates generation IDs. Preserve it without
    // turning malformed metadata into a new grant. The first change rotates it.
    authorizationEpoch: stored.dream_consent_generation === undefined && stored.auto_dream_enhanced === true
      ? "0".repeat(32) : epoch("dream_consent_generation"),
    learningEpoch: epoch("dream_learning_generation"),
  };
}

/**
 * Patch 偏好。失败抛 `PreferencesError`('VALIDATION' / 'INTERNAL')。
 *
 * 实现:用 SQL 把"删除字段"和"赋值字段"分开:
 *   - null 字段 → JSONB `- 'key'` 一次次叠
 *   - 非 null 字段 → 整体 build 成一个 JSONB 对象后 `||` 浅 merge
 * 单条 INSERT ... ON CONFLICT DO UPDATE,原子。
 */
export async function patchPreferences(
  userId: bigint | string,
  rawPatch: unknown,
  expectedVersion?: string,
  expectedRole?: "user" | "admin",
  runner?: QueryRunner,
): Promise<PreferencesSnapshot> {
  if (expectedVersion !== undefined && expectedVersion !== 'missing' && !/^[1-9][0-9]{0,19}$/.test(expectedVersion)) {
    throw new PreferencesError('VALIDATION', '无效的偏好快照版本');
  }
  // The enhanced-data consent is private to the owner's settings form.
  // It must not become writable by system assistant operations or optimizer patches.
  const parsed = storagePatchSchema.safeParse(rawPatch);
  if (!parsed.success) {
    throw new PreferencesError(
      "VALIDATION",
      parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`).join("; "),
    );
  }
  const patch = parsed.data;
  if (patch.auto_dream_enhanced === true &&
      (expectedVersion !== undefined || patch.auto_dream_enabled !== true || patch.auto_optimizer_enabled !== false))
    throw new PreferencesError("VALIDATION", "请在个人设置中开启自动记忆后再授权。");
  // Disabling or switching learning modes also revokes permission to share
  // excerpts. Re-enabling ordinary learning must never restore this consent.
  if (patch.auto_dream_enabled === false || patch.auto_dream_enabled === null ||
      patch.auto_optimizer_enabled === true) patch.auto_dream_enhanced = false;
  if (patch.enabled_plugins?.some((slug) => !isPluginAvailable(slug)))
    throw new PreferencesError('VALIDATION', '不能启用已下架的插件');

  // 拆 set / unset
  const setPart: Record<string, unknown> = {};
  // Clearing a grant invalidates outstanding work even if the user re-enables
  // it before the worker's next check. Ordinary preference edits do not.
  if (patch.auto_dream_enhanced !== undefined) {
    setPart.dream_consent_generation = randomUUID().replaceAll("-", "");
  }
  if (patch.auto_dream_enabled === false || patch.auto_dream_enabled === null ||
      patch.auto_optimizer_enabled === true) {
    setPart.dream_learning_generation = randomUUID().replaceAll("-", "");
  }
  const unsetKeys: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) unsetKeys.push(k);
    else if (v !== undefined) setPart[k] = v;
  }

  if (
    Object.keys(setPart).length === 0 &&
    unsetKeys.length === 0 &&
    expectedVersion === undefined &&
    expectedRole === undefined
  ) {
    // 无 CAS 守卫的空 patch:保持幂等返回当前快照(不写 DB,不动 updated_at)
    return await getPreferences(userId);
  }

  // 构造 SQL 表达式:从 COALESCE(prefs, '{}') 起,先按顺序 - 'key',再 || setJsonb
  // 用 parameter 占位避免 SQL 注入(虽然 key 已被 zod 限制成 enum-ish,但仍按数据通道传)。
  let exprParamIdx = 2; // $1 = user_id,$2 = setJsonb,$3+ = unset keys
  // 单条 INSERT 时 EXCLUDED.prefs 拿不到旧值,所以走 ON CONFLICT DO UPDATE 时改用列名引用
  const params: unknown[] = [String(userId), JSON.stringify(setPart)];
  // 注意:JSONB 的 - 'k' 操作符按顺序应用
  let unsetExpr = "";
  for (const k of unsetKeys) {
    exprParamIdx += 1;
    params.push(k);
    unsetExpr += ` - $${exprParamIdx}`;
  }
  // 最终表达式:(COALESCE(prefs, '{}') - 'k1' - 'k2') || $2::jsonb
  const newPrefsExpr = `(COALESCE(user_preferences.prefs, '{}'::jsonb)${unsetExpr}) || $2::jsonb`;
  // INSERT 路径:不存在的旧行,COALESCE 落到 '{}',语义同上
  const insertNewExpr = `('{}'::jsonb${unsetExpr}) || $2::jsonb`;

  // A locked CTE protects an existing row from delete/reinsert between checking and writing.
  // On absent-row races, ON CONFLICT checks the real conflicting tuple instead of overwriting it.
  let prefix = '';
  let values = `VALUES ($1, ${insertNewExpr}, NOW())`;
  let conflictGuard = '';
  if (expectedVersion !== undefined) {
    params.push(expectedVersion);
    const expected = `$${params.length}`;
    prefix = `WITH current_preferences AS MATERIALIZED (
      SELECT xmin::text AS version FROM user_preferences WHERE user_id=$1 FOR UPDATE
    ) `;
    values = `SELECT $1, ${insertNewExpr}, NOW() WHERE
      (${expected}='missing' AND NOT EXISTS (SELECT 1 FROM current_preferences))
      OR EXISTS (SELECT 1 FROM current_preferences WHERE version=${expected})`;
    conflictGuard = ` WHERE user_preferences.xmin::text=${expected}`;
  }
  if (expectedRole !== undefined) {
    if (expectedVersion === undefined || !['user', 'admin'].includes(expectedRole)) {
      throw new PreferencesError('VALIDATION', '已确认的偏好修改必须提供版本与角色');
    }
    params.push(expectedRole);
    const roleParam = `$${params.length}`;
    // Lock the actor row for this same statement. Concurrent role/status changes
    // serialize with the approved mutation, rather than racing a prior ACL read.
    prefix = prefix.replace('WITH ', `WITH eligible_user AS MATERIALIZED (
      SELECT id FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL AND role=${roleParam} FOR SHARE
    ), `);
    values = values.replace('WHERE\n      ', 'WHERE EXISTS (SELECT 1 FROM eligible_user) AND (\n      ') + ')';
    conflictGuard += ' AND EXISTS (SELECT 1 FROM eligible_user)';
  }
  let r: { rows: { prefs: unknown; updated_at: Date }[] };
  try {
    r = await query<{ prefs: unknown; updated_at: Date }>(
      `${prefix}INSERT INTO user_preferences (user_id, prefs, updated_at)
       ${values}
       ON CONFLICT (user_id) DO UPDATE
         SET prefs = ${newPrefsExpr},
             updated_at = NOW()${conflictGuard}
       RETURNING prefs, updated_at`,
      params,
      runner,
    );
  } catch (err) {
    if (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23503") {
      throw new PreferencesError("VALIDATION", "用户不存在");
    }
    throw new PreferencesError(
      "INTERNAL",
      err instanceof Error ? err.message : "unknown db error",
    );
  }
  void exprParamIdx; // 仅供构造时计数

  const row = r.rows[0];
  if (!row) throw new PreferencesError('CONFLICT', '偏好已变化，请重新查看并确认。');
  const verified = PreferencesSchema.safeParse(row.prefs);
  return {
    prefs: visiblePreferences(verified.success ? verified.data : {}),
    updated_at: row.updated_at.toISOString(),
  };
}

/** 偏好操作错误。`code` 决定 HTTP status:VALIDATION → 400,FORBIDDEN → 403,UNAVAILABLE → 503,INTERNAL → 500。 */
export class PreferencesError extends Error {
  constructor(
    readonly code: "VALIDATION" | "INTERNAL" | "CONFLICT" | "FORBIDDEN" | "UNAVAILABLE",
    message: string,
  ) {
    super(message);
    this.name = "PreferencesError";
  }
}


// Private projection: do not publish routing preferences in generic preference
// snapshots. An unreadable value is not a request to broadcast everywhere.
export async function chatDeliverySnapshot(userId: string, runner?: QueryRunner) {
  const { rows } = await query<{ routing: unknown; version: string }>(
    `SELECT COALESCE(prefs->'chat_delivery','{}'::jsonb) AS routing, xmin::text AS version
       FROM user_preferences WHERE user_id=$1`,
    [userId],
    runner,
  );
  return rows[0] ?? { routing: {}, version: "missing" };
}

/** Pure read, with a database tuple version for the short-lived confirmed-action CAS. */
export async function getVersionedPreferences(
  userId: string,
  runner?: QueryRunner,
): Promise<PreferencesSnapshot & { version: string }> {
  const r = await query<{ prefs: unknown; updated_at: Date; version: string }>(
    'SELECT prefs, updated_at, xmin::text AS version FROM user_preferences WHERE user_id=$1',
    [userId],
    runner,
  );
  const row = r.rows[0];
  if (!row) return { prefs: {}, updated_at: new Date().toISOString(), version: 'missing' };
  const parsed = PreferencesSchema.safeParse(row.prefs);
  return { prefs: visiblePreferences(parsed.success ? parsed.data : {}), updated_at: row.updated_at.toISOString(), version: row.version };
}


/** Shared business validation for manual settings and approved actions; preparation performs no mutation. */
export async function resolvePreferencesPatch(userId: string, raw: unknown, deps: {
  feature?: (
    userId: string,
    mode?: { legacyEnabled: boolean; optimizerEnabled: boolean },
  ) => Promise<{ eligible: boolean; available: boolean }>
} = {}): Promise<PreferencesPatch> {
  const parsed = PreferencesPatchSchema.safeParse(raw);
  if (!parsed.success) throw new PreferencesError('VALIDATION', parsed.error.issues.map(i => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; '));
  if (parsed.data.enabled_plugins?.some((slug) => !isPluginAvailable(slug)))
    throw new PreferencesError('VALIDATION', '不能启用已下架的插件');
  const normalized = PreferencesPatchSchema.safeParse(normalizeAutoDreamPreferencePatch(parsed.data));
  if (!normalized.success) throw new PreferencesError('INTERNAL', '规范化后的偏好补丁无效');
  const legacyEnabled = normalized.data.auto_dream_enabled === true;
  const optimizerEnabled = normalized.data.auto_optimizer_enabled === true;
  if (legacyEnabled || optimizerEnabled) {
    const feature = await (deps.feature
      ? deps.feature(userId, { legacyEnabled, optimizerEnabled })
      : resolveAutoDreamFeature(userId, legacyEnabled, optimizerEnabled));
    if (!feature.eligible) throw new PreferencesError('FORBIDDEN', 'Auto-Dream 需要 Max 及以上订阅套餐');
    if (!feature.available) throw new PreferencesError('UNAVAILABLE', 'Auto-Dream 模型当前不可用，请稍后重试');
  }
  return normalized.data;
}
