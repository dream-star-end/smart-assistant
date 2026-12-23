/**
 * Server-side feature flags that the web UI needs to see.
 *
 * The 4 OCV5-630 temporary rollout env vars (chips / recipeSchedule / unfiledSuggest /
 * timelineShadow) expired on 2026-12-22 and were retired in OCV5-1562:
 *   - `chips` and `recipeSchedule` graduated to always-on (`true`)
 *   - `unfiledSuggest` and `timelineShadow` retired as off (`false`)
 *
 * Their boolean wire fields remain on `ServerFeatures` for REST contract backward
 * compatibility with existing web, desktop, and mobile clients.
 *
 * Adding a new active env-driven flag: register it in `SERVER_FEATURE_ENV` and
 * `deploy/v5/feature-flags-registry.json`.
 */

export const SERVER_FEATURE_KEYS = [
  /** P5b: 「记住这条 / 存为项目技能」 on finished assistant messages (graduated ON). */
  'chips',
  /** P5c: one-click scheduled recipes on the project home (graduated ON). */
  'recipeSchedule',
  /** P5: suggest a project for unfiled chats (retired OFF). */
  'unfiledSuggest',
  /** OCV5-630 timeline lifecycle shadow projector toggle (retired OFF; explicit local override still works). */
  'timelineShadow',
] as const

export type ServerFeatureKey = (typeof SERVER_FEATURE_KEYS)[number]

/** Active env-var-driven server feature flags (empty after OCV5-1562 retirement of OCV5-630 flags). */
export const SERVER_FEATURE_ENV: Readonly<Partial<Record<ServerFeatureKey, string>>> = Object.freeze({})

/** Graduated/retired default states for wire-compatibility keys without active env switches. */
export const RETIRED_SERVER_FEATURE_DEFAULTS: Readonly<Record<ServerFeatureKey, boolean>> = Object.freeze({
  chips: true,
  recipeSchedule: true,
  unfiledSuggest: false,
  timelineShadow: false,
})

export type OptionalServerFeatureKey = 'taskboard' | 'filecardSniff'
export type ServerFeatures = Readonly<
  Record<ServerFeatureKey, boolean> & Partial<Record<OptionalServerFeatureKey, boolean>>
>

const KEYS = SERVER_FEATURE_KEYS
const OPTIONAL_KEYS: readonly OptionalServerFeatureKey[] = ['taskboard', 'filecardSniff']

export const SERVER_FEATURES_OFF: ServerFeatures = Object.freeze(
  Object.fromEntries(KEYS.map((k) => [k, false])) as Record<ServerFeatureKey, boolean>,
)

/** 1 / true / yes / on (case-insensitive, trimmed) are on; anything else is off. */
export function isEnvFlagOn(value: string | undefined | null): boolean {
  const v = (value ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

export function readServerFeatures(
  env: Readonly<Record<string, string | undefined>>,
): ServerFeatures {
  return Object.fromEntries(
    KEYS.map((k) => {
      const envName = SERVER_FEATURE_ENV[k]
      return [k, envName ? isEnvFlagOn(env[envName]) : RETIRED_SERVER_FEATURE_DEFAULTS[k]]
    }),
  ) as Record<ServerFeatureKey, boolean>
}

/** Container env entries the master adds for active env-driven flags that are on (`<FLAG>=1`). */
export function serverFeatureContainerEnv(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const out: string[] = []
  for (const k of KEYS) {
    const envName = SERVER_FEATURE_ENV[k]
    if (envName && isEnvFlagOn(env[envName])) {
      out.push(`${envName}=1`)
    }
  }
  return out
}

/**
 * Parse a `GET /api/features` body. Fails closed: only a literal `true` under
 * `features.<key>` turns a flag on; unknown keys are ignored.
 */
export function parseServerFeatures(body: unknown): ServerFeatures {
  const raw =
    body && typeof body === 'object' ? (body as { features?: unknown }).features : undefined
  if (!raw || typeof raw !== 'object') return SERVER_FEATURES_OFF
  const r = raw as Record<string, unknown>
  const out = Object.fromEntries(KEYS.map((k) => [k, r[k] === true])) as Record<
    ServerFeatureKey,
    boolean
  > &
    Partial<Record<OptionalServerFeatureKey, boolean>>
  for (const optKey of OPTIONAL_KEYS) {
    if (typeof r[optKey] === 'boolean') {
      out[optKey] = r[optKey]
    }
  }
  return out
}
