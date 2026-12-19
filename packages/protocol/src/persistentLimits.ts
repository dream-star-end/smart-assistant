/**
 * @deprecated Persistent mode no longer enforces duration or token limits (OCV5-1396).
 * Retained solely for wire/backward compatibility with legacy clients and stored snapshots.
 */
export type PersistentLimits = Readonly<{ minutes: number; tokens: number }>
/**
 * @deprecated Persistent mode no longer enforces duration or token limits (OCV5-1396).
 */
export const DEFAULT_PERSISTENT_LIMITS: PersistentLimits = Object.freeze({ minutes: 60, tokens: 1_000_000 })
/**
 * @deprecated Persistent mode no longer enforces duration or token limits (OCV5-1396).
 */
export const PERSISTENT_LIMIT_BOUNDS = {
  minutes: { minimum: 1, maximum: 1440 },
  tokens: { minimum: 1000, maximum: 100_000_000 },
} as const

/**
 * @deprecated Persistent mode no longer enforces duration or token limits (OCV5-1396).
 * Retained to validate and safely ignore legacy `persistentLimits` payloads on the wire.
 */
export function parsePersistentLimits(value: unknown): PersistentLimits | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 2 || !Object.hasOwn(value, 'minutes') || !Object.hasOwn(value, 'tokens')) return
  const { minutes, tokens } = value as Record<string, unknown>
  const bounds = PERSISTENT_LIMIT_BOUNDS
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) ||
      minutes < bounds.minutes.minimum || minutes > bounds.minutes.maximum ||
      typeof tokens !== 'number' || !Number.isSafeInteger(tokens) ||
      tokens < bounds.tokens.minimum || tokens > bounds.tokens.maximum) return
  return { minutes, tokens }
}
