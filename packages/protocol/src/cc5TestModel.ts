/** Task-only personal-edition model & formal remote-driver-v4 policy. Pure: no I/O or ambient env reads. */
export const CC5_TEST_MODEL_ID = 'cc5-remote-t1555u' as const
export const CC5_TEST_ENABLED_ENV = 'OC_SELFHOST_CC5_T1555U_ENABLED' as const
export const CC5_TEST_UID_ENV = 'OC_SELFHOST_CC5_T1555U_TEST_UID' as const
export const REMOTE_POOL_V4_ENABLED_ENV = 'OC_SELFHOST_REMOTE_POOL_V4_ENABLED' as const
/** Flavor-neutral alias (OCV5-1166); when explicitly set it wins over the legacy `OC_SELFHOST_` name. */
export const REMOTE_POOL_V4_ENABLED_NEUTRAL_ENV = 'OC_REMOTE_POOL_V4_ENABLED' as const
export const REMOTE_POOL_V4_UID_ENV = 'OC_SELFHOST_REMOTE_POOL_V4_UID' as const
export type Cc5PolicyEnvironment = Readonly<Record<string, string | undefined>>

export function isCc5TestModel(value: unknown): value is typeof CC5_TEST_MODEL_ID {
  return value === CC5_TEST_MODEL_ID
}

function positiveUid(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null
    return String(value)
  }
  const text = typeof value === 'bigint' ? String(value) : value
  if (typeof text !== 'string' || !/^[1-9][0-9]{0,18}$/.test(text)) return null
  return BigInt(text) <= 9223372036854775807n ? text : null
}

/** Grant preparation may occur while the route stays disabled/staged. */
export function isCc5ConfiguredTestUid(uid: unknown, env: Cc5PolicyEnvironment): boolean {
  const configured = positiveUid(env[CC5_TEST_UID_ENV])
  return configured !== null && positiveUid(uid) === configured
}

/** AND this with existing catalog, grants, plan, authority and lease checks. */
export function canUseCc5TestModel(uid: unknown, env: Cc5PolicyEnvironment): boolean {
  return env[CC5_TEST_ENABLED_ENV] === '1' && isCc5ConfiguredTestUid(uid, env)
}

/**
 * Resolves the single authorized selfhost UID for formal `remote-driver-v4` remote-pool chats
 * (CCB / Codex / Antigravity). Prefers explicit `OC_SELFHOST_REMOTE_POOL_V4_UID` and falls back
 * to `OC_SELFHOST_CC5_T1555U_TEST_UID` only when the dedicated v4 UID env is unset.
 */
export function resolveRemotePoolV4AuthorizedUid(env: Cc5PolicyEnvironment): string | null {
  const explicit = env[REMOTE_POOL_V4_UID_ENV]
  if (explicit !== undefined) return positiveUid(explicit)
  return positiveUid(env[CC5_TEST_UID_ENV])
}

/**
 * Formal `remote-driver-v4` enablement flag, decoupled from retired `cc5-remote-t1555u`.
 * `OC_REMOTE_POOL_V4_ENABLED` (neutral) wins when set; else when `OC_SELFHOST_REMOTE_POOL_V4_ENABLED` is explicitly set it is authoritative (`=== '1'`);
 * only when unset does it honor the legacy `OC_SELFHOST_CC5_T1555U_ENABLED === '1'` compat flag.
 */
export function isRemotePoolV4Enabled(env: Cc5PolicyEnvironment): boolean {
  const neutral = env[REMOTE_POOL_V4_ENABLED_NEUTRAL_ENV]
  if (neutral !== undefined) return neutral === '1'
  const explicit = env[REMOTE_POOL_V4_ENABLED_ENV]
  if (explicit !== undefined) return explicit === '1'
  return env[CC5_TEST_ENABLED_ENV] === '1'
}

/**
 * Authorizes a selfhost UID to use formal `remote-driver-v4` lanes (CCB / Codex / Antigravity).
 * Always ANDed with `selfhost`, authority, catalog, grants, and lease checks — never unconditional.
 */
export function canUseRemotePoolV4(uid: unknown, env: Cc5PolicyEnvironment): boolean {
  if (!isRemotePoolV4Enabled(env)) return false
  const configured = resolveRemotePoolV4AuthorizedUid(env)
  return configured !== null && positiveUid(uid) === configured
}

/** True when formal `remote-driver-v4` is enabled and has a valid authorized selfhost UID. */
export function hasAuthorizedRemotePoolV4Env(env: Cc5PolicyEnvironment): boolean {
  const uid = resolveRemotePoolV4AuthorizedUid(env)
  return uid !== null && canUseRemotePoolV4(uid, env)
}
