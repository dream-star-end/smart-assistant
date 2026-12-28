import { billingLane } from '../providers/billingLanes.js'
import { autoDreamSelection } from '../types/billingOperations.js'
import { getModelCatalogCache } from './modelCatalogRuntime.js'

import { autoDreamOptimizerRuntime, DEEPSEEK_AUTO_DREAM_MODEL } from '@openclaude/protocol'
export { DEEPSEEK_AUTO_DREAM_MODEL }
export { MINIMAX_AUTO_DREAM_MODEL, TERRA_AUTO_DREAM_MODEL } from '@openclaude/protocol'
// OCV5-322: the default and the legacy organizer moved off MiniMax M3 so that model can be taken offline.
// MiniMax stays in the optimizer map: a row that still names it resolves while the model is active.
export const DEFAULT_AUTO_DREAM_MODEL = DEEPSEEK_AUTO_DREAM_MODEL
export const LEGACY_AUTO_DREAM_MODEL = DEEPSEEK_AUTO_DREAM_MODEL

export interface AutoDreamModelOption {
  value: string
  label: string
}

export function isAutoDreamOptimizerModel(
  modelId: string,
  canonicalModel: string,
  engine: string,
): boolean {
  return canonicalModel === modelId && autoDreamOptimizerRuntime(modelId)?.engine === engine
}

/** Auto-Dream defaults to DeepSeek V4 Flash while retaining the other rollback-compatible models. */
export async function listAutoDreamModelOptions(): Promise<AutoDreamModelOption[]> {
  const cache = await getModelCatalogCache()
  const snapshot = await cache.assertFresh()
  const out: AutoDreamModelOption[] = []
  for (const id of snapshot.activeModelIds()) {
    const descriptor = snapshot.resolve(id)
    const pricing = snapshot.billingPricingFor(id)
    if (!descriptor || !pricing) continue
    if (
      !isAutoDreamOptimizerModel(id, descriptor.canonicalModel, descriptor.engine) ||
      pricing.visibility !== 'public'
    )
      continue
    out.push({ value: descriptor.canonicalModel, label: pricing.display_name })
  }
  return out.sort(
    (a, b) => a.label.localeCompare(b.label, 'zh-CN') || a.value.localeCompare(b.value),
  )
}

export async function resolveAutoDreamModel(modelId: string): Promise<AutoDreamModelOption | null> {
  const models = await listAutoDreamModelOptions()
  return models.find((row) => row.value === modelId) ?? null
}

/** Existing V1 users stay on the former CCB path until they explicitly consent to V2. */
export async function resolveLegacyAutoDreamModel(): Promise<AutoDreamModelOption | null> {
  const cache = await getModelCatalogCache()
  const snapshot = await cache.assertFresh()
  const descriptor = snapshot.resolve(LEGACY_AUTO_DREAM_MODEL)
  const pricing = snapshot.billingPricingFor(LEGACY_AUTO_DREAM_MODEL)
  if (
    !descriptor ||
    !pricing ||
    !billingLane(descriptor.engine).proxy ||
    descriptor.canonicalModel !== LEGACY_AUTO_DREAM_MODEL ||
    pricing.visibility !== 'public' ||
    !snapshot.activeModelIds().includes(LEGACY_AUTO_DREAM_MODEL)
  ) {
    return null
  }
  return { value: descriptor.canonicalModel, label: pricing.display_name }
}

export async function assertAutoDreamModelSelectable(modelId: string): Promise<void> {
  if (!(await resolveAutoDreamModel(modelId))) {
    throw new Error(`auto-dream model '${modelId}' is not an active public optimizer model`)
  }
}

const optimizerPolicy = { assertSelectable: assertAutoDreamModelSelectable }

export function installAutoDreamSelection(): void {
  autoDreamSelection.install(optimizerPolicy)
}
