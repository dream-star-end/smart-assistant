import { query } from '../db/queries.js'
/**
 * Post-deploy atomic switch of public glm-5.3-zai between ccb and zcode.
 * Uses audited admin catalog switchVersion. Never run from a pre-cutover migration.
 */
import { glm53Efforts } from '../providers/engineRouting.js'
import { type AdminOpsCtx, CatalogConflictError, switchVersion } from './modelCatalogOps.js'
import {
  type Glm53ZaiLiveRow,
  checkGlm53Switch,
  glm53ZaiCapabilityProfileForEngine,
  glm53ZaiSupportedEfforts,
} from './zcodeSwitchPolicy.js'

export { type Glm53ZaiLiveRow, glm53ZaiCapabilityProfileForEngine, glm53ZaiSupportedEfforts }

export const GLM53_ZAI_MODEL_ID = 'glm-5.3-zai'

const GLM53_UPSTREAM = 'glm-5.3'

async function loadLive(): Promise<Glm53ZaiLiveRow> {
  const r = await query<Glm53ZaiLiveRow>(
    `SELECT entry_id::text AS entry_id, engine, provider_id, upstream_model_id,
            context_window, capability_profile, capability_schema_version,
            state, lock_version
       FROM model_catalog
      WHERE model_id = $1 AND state IN ('staged','active','disabled')
      ORDER BY (state = 'active') DESC, (state = 'staged') DESC, entry_id DESC
      LIMIT 1`,
    [GLM53_ZAI_MODEL_ID],
  )
  const row = r.rows[0]
  if (!row) throw new CatalogConflictError('glm-5.3-zai has no live catalog row')
  return row
}

export function evaluateGlm53ZaiSwitch(
  live: Glm53ZaiLiveRow,
  direction: 'ccb-to-zcode' | 'zcode-to-ccb',
  expectedLockVersion: number,
): { engine: 'ccb' | 'zcode'; provider_id: 'zai' | 'zcode' } {
  return checkGlm53Switch(GLM53_UPSTREAM, live, direction, expectedLockVersion)
}

export async function switchGlm53ZaiEngine(
  direction: 'ccb-to-zcode' | 'zcode-to-ccb',
  expectedLockVersion: number,
  ctx: AdminOpsCtx,
): Promise<{ entry_id: string; engine: 'ccb' | 'zcode' }> {
  const live = await loadLive()
  const next = evaluateGlm53ZaiSwitch(live, direction, expectedLockVersion)
  const targetProfile = glm53ZaiCapabilityProfileForEngine(live.capability_profile, next.engine)
  const out = await switchVersion(
    {
      model_id: GLM53_ZAI_MODEL_ID,
      engine: next.engine,
      provider_id: next.provider_id,
      upstream_model_id: GLM53_UPSTREAM,
      context_window: 1000000,
      capability_profile: targetProfile,
      capability_schema_version: live.capability_schema_version,
    },
    expectedLockVersion,
    ctx,
  )
  const after = await loadLive()
  if (
    after.engine !== next.engine ||
    after.provider_id !== next.provider_id ||
    after.upstream_model_id !== GLM53_UPSTREAM ||
    JSON.stringify(glm53ZaiSupportedEfforts(after.capability_profile)) !==
      JSON.stringify(glm53Efforts(next.engine))
  ) {
    throw new CatalogConflictError('postcondition failed: glm-5.3-zai engine switch did not land')
  }
  const pricing = await query<{ n: string }>(
    'SELECT count(*)::text AS n FROM model_pricing WHERE model_id=$1 AND enabled IS TRUE',
    [GLM53_ZAI_MODEL_ID],
  )
  if (pricing.rows[0]?.n !== '1') {
    throw new CatalogConflictError('postcondition failed: glm-5.3-zai pricing row missing')
  }
  return { entry_id: out.entry_id, engine: next.engine }
}
