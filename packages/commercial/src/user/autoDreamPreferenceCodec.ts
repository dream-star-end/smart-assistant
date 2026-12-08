/**
 * Pure Auto-Dream preference codec and feature-resolver registration hook.
 * Extracted to eliminate the value-import cycle between `user/autoDream.ts` and
 * `user/preferences.ts` (OCV5-1152).
 */

export const AUTO_DREAM_MINIMUM_PLAN_CODE = 'max'
export const AUTO_DREAM_LEGACY_MIN_INTERVAL_HOURS = 24
export const AUTO_DREAM_OPTIMIZER_MIN_INTERVAL_HOURS = 24 * 7
export const AUTO_DREAM_MIN_NEW_SESSIONS = 5

export interface AutoDreamFeature {
  eligible: boolean
  available: boolean
  enabled: boolean
  optimizer_enabled: boolean
  legacy_enabled: boolean
  effective: boolean
  telemetry_ready: boolean | null
  telemetry_blockers: string[]
  minimum_plan_code: typeof AUTO_DREAM_MINIMUM_PLAN_CODE
  min_interval_hours: number
  min_new_sessions: number
}

export type AutoDreamMode = 'legacy_memory_v1' | 'optimizer_v2'

/** Mutual exclusion is the rollback safety boundary: an old runtime only
 * understands auto_dream_enabled, so V2 consent must persist it as false. */
export function normalizeAutoDreamPreferencePatch(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const patch = { ...raw }
  if (patch.auto_optimizer_enabled === true) {
    patch.auto_dream_enabled = false
  } else if (patch.auto_dream_enabled === true) {
    patch.auto_optimizer_enabled = false
  } else if (patch.auto_optimizer_enabled === false) {
    patch.auto_dream_enabled = false
  }
  return patch
}

export type AutoDreamFeatureResolver = (
  userId: bigint | number | string,
  enabled: boolean,
  optimizerEnabled?: boolean,
) => Promise<{ eligible: boolean; available: boolean }>

let registeredFeatureResolver: AutoDreamFeatureResolver | null = null

export function registerAutoDreamFeatureResolver(resolver: AutoDreamFeatureResolver | null): void {
  registeredFeatureResolver = resolver
}

export async function resolveAutoDreamFeature(
  userId: bigint | number | string,
  enabled: boolean,
  optimizerEnabled = false,
): Promise<{ eligible: boolean; available: boolean }> {
  if (!registeredFeatureResolver) {
    throw new Error(
      '[autoDreamPreferenceCodec] AutoDream feature resolver not registered; wire via governanceAndOpsModule or pass deps.feature',
    )
  }
  return registeredFeatureResolver(userId, enabled, optimizerEnabled)
}
