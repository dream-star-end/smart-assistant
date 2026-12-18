/** Limits are per explicit root request, never a new default reasoning effort. */
export type PersistentLimits = Readonly<{ minutes: number; tokens: number }>
export const DEFAULT_PERSISTENT_LIMITS: PersistentLimits = Object.freeze({ minutes: 60, tokens: 1_000_000 })
export const PERSISTENT_LIMIT_BOUNDS = {
  minutes: { minimum: 1, maximum: 1440 },
  tokens: { minimum: 1000, maximum: 100_000_000 },
} as const

/** A lost/invalid budget must not implicitly authorize a fresh or larger one. */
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
