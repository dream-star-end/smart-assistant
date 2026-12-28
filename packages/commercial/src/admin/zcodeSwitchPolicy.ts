/** Pure capability projection and optimistic switch guards; no I/O. */
import { glm53Efforts, glm53SwitchTarget } from '../providers/engineRouting.js'
import { CatalogConflictError } from './catalogPolicy.js'

export type Glm53ZaiLiveRow = {
  entry_id: string
  engine: string
  provider_id: string | null
  upstream_model_id: string | null
  context_window: number | null
  capability_profile: unknown
  capability_schema_version: number
  state: string
  lock_version: number
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CatalogConflictError(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

export function glm53ZaiCapabilityProfileForEngine(
  liveProfile: unknown,
  engine: 'ccb' | 'zcode',
): Record<string, unknown> {
  const profile = asRecord(liveProfile, 'glm-5.3-zai capability_profile')
  const reasoning = asRecord(profile.reasoning, 'glm-5.3-zai capability_profile.reasoning')
  asRecord(profile.ccb, 'glm-5.3-zai capability_profile.ccb')
  return {
    ...profile,
    reasoning: {
      ...reasoning,
      // ZCode 0.16.3's Anthropic transport emits reasoning parts but has no
      // per-turn effort control. Advertising high/max would create a UI knob
      // that the adapter must ignore. CCB rollback restores the proven pair.
      supported: glm53Efforts(engine),
      codex_model_default: null,
    },
  }
}

export function glm53ZaiSupportedEfforts(profile: unknown): string[] {
  const root = asRecord(profile, 'glm-5.3-zai capability_profile')
  const reasoning = asRecord(root.reasoning, 'glm-5.3-zai capability_profile.reasoning')
  if (
    !Array.isArray(reasoning.supported) ||
    !reasoning.supported.every((v) => typeof v === 'string')
  ) {
    throw new CatalogConflictError(
      'glm-5.3-zai capability_profile.reasoning.supported must be strings',
    )
  }
  return [...reasoning.supported]
}

export function checkGlm53Switch(
  upstream: string,
  live: Glm53ZaiLiveRow,
  direction: 'ccb-to-zcode' | 'zcode-to-ccb',
  expectedLockVersion: number,
): { engine: 'ccb' | 'zcode'; provider_id: 'zai' | 'zcode' } {
  if (live.upstream_model_id !== upstream) {
    throw new CatalogConflictError('glm-5.3-zai upstream_model_id must remain glm-5.3')
  }
  if (live.context_window !== 1000000) {
    throw new CatalogConflictError('glm-5.3-zai context_window must remain 1000000')
  }
  if (live.state !== 'active') {
    throw new CatalogConflictError('glm-5.3-zai must be active to switch engine')
  }
  if (live.lock_version !== expectedLockVersion) {
    throw new CatalogConflictError(
      `lock_version mismatch (expected ${expectedLockVersion}, current ${live.lock_version})`,
    )
  }
  const target = glm53SwitchTarget(live, direction)
  if (!target) {
    const expected = direction === 'ccb-to-zcode' ? 'ccb/zai' : 'zcode/zcode'
    throw new CatalogConflictError(`precondition failed: glm-5.3-zai is not ${expected}`)
  }
  return target
}
