/** Shared wire fields and lease windows; no signing or verification runtime. */
/**
 * bridge 注入到 inbound.message 上的字段名。
 *
 * **一切入口先无条件 strip 同名字段**(方案 §2):bridge 先 strip 再注入;HTTP inbound /
 * cron / delegate / 本地 WS 只 strip 不注入 —— 客户端自带的同名字段必须永不被信任。
 * 收口成常量 = 任何入口漏 strip 都是一次 grep 可查的事实,而不是散落字面量。
 */
export const MODEL_AUTHORITY_FIELD = '__oc_model_authority'

/**
 * turn lease 是 50min 的滚动签名窗口，不是 turn/delegate 总运行时长。
 * 活跃长 turn 在 30min 时续签，任务本身没有总墙钟期限。
 * 常量名为 wire 兼容保留。
 */
export const PLATFORM_MAX_TURN_MS = 45 * 60_000
export const TURN_LEASE_GRACE_MS = 5 * 60_000
export const TURN_LEASE_TTL_MS = PLATFORM_MAX_TURN_MS + TURN_LEASE_GRACE_MS

/**
 * 兼容既有 caller token / pending permission 的有限保留窗口。
 * 不是逻辑 turn 的总执行上限；活跃 turn 通过短 lease 与 caller token 滚动续期。
 */
export const AUTHORITY_TURN_MAX_LIFETIME_MS = 12 * 60 * 60_000

/** 首次续签时机。保留 20min 失败重试余量，不把瞬时 master 抖动变成用户故障。 */
export const TURN_LEASE_RENEW_AFTER_MS = 30 * 60_000

/** Signed Box context-owner token. Absent means the server did not issue it. */
export const BOX_NATIVE_CONTEXT_OWNER = 'box-native-v1' as const
export type BoxNativeContextOwner = typeof BOX_NATIVE_CONTEXT_OWNER

/** gateway runtime capability:容器具备 durable inbox + tombstone 端点。 */
export const DURABLE_TURN_DISPATCH_CAPABILITY = 'durable-turn-dispatch-v1'
