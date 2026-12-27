import { readFeatureSetting } from '../db/featureSettingRead.js'
import {
  LEGACY_AUTO_DREAM_MODEL,
  resolveAutoDreamModel,
  resolveLegacyAutoDreamModel,
} from '../billing/autoDreamModels.js'
import {
  type AutoDreamMode, type AutoDreamPolicyReads,
  isAutoDreamEligible, readAutoDreamFeature, readAutoDreamPolicy,
} from '../user/autoDream.js'
import { registerAutoDreamFeatureResolver } from '../user/autoDreamPreferenceCodec.js'
export { normalizeAutoDreamPreferencePatch } from '../user/autoDreamPreferenceCodec.js'

async function resolveConfiguredAutoDreamModel() {
  const setting = await readFeatureSetting('auto_dream_model')
  let model: Awaited<ReturnType<typeof resolveAutoDreamModel>> = null
  try {
    model = await resolveAutoDreamModel(setting.value)
  } catch {
    model = null
  }
  return { modelId: setting.value, model }
}

export async function resolveAutoDreamModelForMode(mode: AutoDreamMode) {
  if (mode === 'legacy_memory_v1') {
    let model: Awaited<ReturnType<typeof resolveLegacyAutoDreamModel>> = null
    try {
      model = await resolveLegacyAutoDreamModel()
    } catch {
      model = null
    }
    return { modelId: LEGACY_AUTO_DREAM_MODEL, model }
  }
  return resolveConfiguredAutoDreamModel()
}

const reads: AutoDreamPolicyReads = {
  eligible: isAutoDreamEligible,
  model: resolveAutoDreamModelForMode,
  async telemetry(userId) {
    const { evaluateTelemetryReadiness } = await import('../analytics/telemetryReadiness.js')
    return evaluateTelemetryReadiness(userId)
  },
  async snapshot(userId) {
    const { getAutoDreamPreferences } = await import('../user/preferences.js')
    return getAutoDreamPreferences(userId)
  },
  async installed(userId) {
    const { listInstalled } = await import('../marketplace/marketplaceDb.js')
    return listInstalled(userId)
  },
}

export function getAutoDreamFeature(userId: bigint | number | string, enabled: boolean, optimizerEnabled = false) {
  return readAutoDreamFeature(reads, userId, enabled, optimizerEnabled)
}

export function getAutoDreamPolicy(userId: bigint | number | string) {
  return readAutoDreamPolicy(reads, userId)
}

registerAutoDreamFeatureResolver(getAutoDreamFeature)
