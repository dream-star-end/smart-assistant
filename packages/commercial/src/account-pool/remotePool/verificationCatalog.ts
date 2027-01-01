/**
 * Private uncached verification CatalogSource for `remote-driver-v4` (`OCV5-749`, R12).
 *
 * Allows commissioning turns on allowed `-remote` models even when `model_catalog.state` is
 * `'disabled'` with `pool_auto_disabled = TRUE` (chicken-and-egg bootstrap before the first
 * verified profile activates the offer), while rejecting global admin disables
 * (`state = 'disabled' AND pool_auto_disabled = FALSE`).
 */
import type { RemoteProbeSnapshot } from '@openclaude/protocol'
import type { Pool, PoolClient } from 'pg'
import { scopeFromAuthz, type UserModelAuthzLoader } from '../../types/userModelScope.js'
import {
  type ModelCapabilityProfile,
  type ModelCatalogEntry,
  type ModelCatalogPricing,
  ModelCatalogSnapshot,
  type ModelEngine,
  parseCapabilityProfile,
} from '../../billing/modelCatalog.js'
import type { ModelVisibility } from '../../billing/pricing.js'
import type { CatalogSource } from '../../http/proxy/modelAuthorityGate.js'
import {
  computeAggregatedRemoteCatalogState,
  countEligibleEnabledRemoteOffers,
  isPureRemoteAutoRecoveryTransition,
} from '../remoteBrainPool.js'
import { resolveProbedUpstreamModel } from './modelResolution.js'
import { loadRemoteDriverRegistry } from './registry.js'
import { isCommercialDeployment, isCommercialRemotePoolEnabled } from '../../configRegistry/modelAvailability.js'
import { verificationSponsorUid } from './verificationBudget.js'
import { syncPoolBindingEnabledForCanonicalModel } from './logicalModelBindingsSync.js'

function need(condition: unknown, code = 'REMOTE_VERIFICATION_CATALOG_INVALID'): asserts condition {
  if (!condition) throw new Error(code)
}

export interface CreateDriverVerificationCatalogInput {
  readonly pool: Pool
  readonly sponsorUid?: 1 | 3
  readonly source: CatalogSource
  readonly loadAuthz: UserModelAuthzLoader
  readonly driverId: string
  readonly canonicalModel: string
  readonly verifiedProbe: RemoteProbeSnapshot
  readonly fence: () => Promise<void>
  readonly registryPath?: string
}

function deriveBaseSlug(canonicalModel: string): string {
  return canonicalModel.endsWith('-remote')
    ? canonicalModel.slice(0, -'-remote'.length)
    : canonicalModel
}

function buildCapabilityProfileFromProbe(
  driverId: string,
  canonicalModel: string,
  resolvedUpstreamModel: string,
  rawRowProfile: unknown,
  verifiedProbe: RemoteProbeSnapshot,
): ModelCapabilityProfile {
  if (rawRowProfile && typeof rawRowProfile === 'object' && !Array.isArray(rawRowProfile)) {
    return parseCapabilityProfile(canonicalModel, rawRowProfile)
  }
  const probedModel = verifiedProbe.models.find((m) => m.upstreamModelId === resolvedUpstreamModel)
  // Native turn-only modes are retained in the probe but are not catalog
  // defaults or platform reasoning levels, even during first commissioning.
  const observed = probedModel?.supportedEfforts ?? []
  const supported = driverId === 'codex'
    ? observed.filter((effort) => effort !== 'ultra' && effort !== 'persistent')
    : observed.length ? [...observed] : ['low']
  const codexDefault = probedModel?.defaultEffort && supported.includes(probedModel.defaultEffort)
    ? probedModel.defaultEffort
    : null
  return parseCapabilityProfile(canonicalModel, {
    supports_vision: false,
    reasoning: {
      supported,
      codex_model_default: codexDefault,
    },
    ccb: {
      capability_zero: driverId === 'cc',
      supports_thinking: false,
      ...(driverId === 'cc' ? { context_owner: 'box-native-v1' } : {}),
    },
  })
}

export type VerificationCatalogHandle = ReturnType<typeof createDriverVerificationCatalog>

export function createDriverVerificationCatalog(
  input: CreateDriverVerificationCatalogInput,
): CatalogSource {
  const regMap = loadRemoteDriverRegistry(input.registryPath)
  const reg = regMap.get(input.driverId)
  need(reg !== undefined, 'REMOTE_DRIVER_NOT_REGISTERED')
  const expectedEngine = reg.authorityEngine as ModelEngine

  return {
    async assertFresh(): Promise<ModelCatalogSnapshot> {
      await input.fence()
      const live = await input.source.assertFresh()
      const uid = verificationSponsorUid()
      need((input.sponsorUid ?? 3) === uid, 'REMOTE_VERIFICATION_SPONSOR_DENIED')
      const authz = await input.loadAuthz(BigInt(uid), live.securityEpoch)
      need(
        authz.role === 'admin' && !authz.deniedModelIds?.has(input.canonicalModel) &&
          (uid !== 1 || String(authz.uid) === String(uid)),
        'REMOTE_VERIFICATION_MODEL_DENIED',
      )

      const catRes = await input.pool.query<Record<string, any>>(
        `SELECT entry_id::text AS entry_id, model_id, engine, provider_id, upstream_model_id,
                context_window, capability_profile, capability_schema_version, state, lock_version,
                placement, pool_auto_disabled
           FROM model_catalog
          WHERE model_id = $1
            AND state IN ('active', 'disabled', 'staged')
          ORDER BY entry_id DESC
          LIMIT 1`,
        [input.canonicalModel],
      )
      need(catRes.rows.length === 1, 'REMOTE_VERIFICATION_CATALOG_ROW_MISSING')
      const catRow = catRes.rows[0]!
      need(catRow.placement === 'remote_pool', 'REMOTE_VERIFICATION_PLACEMENT_INVALID')
      need(catRow.engine === expectedEngine, 'REMOTE_VERIFICATION_ENGINE_MISMATCH')
      need(
        !(catRow.state === 'disabled' && catRow.pool_auto_disabled === false),
        'REMOTE_VERIFICATION_MODEL_ADMIN_DISABLED',
      )

      const baseSlug = deriveBaseSlug(input.canonicalModel)
      const allowAutoDisabledBootstrap =
        catRow.state === 'disabled' && catRow.pool_auto_disabled === true
      const priceRes = await input.pool.query<Record<string, any>>(
        `SELECT p.model_id, p.display_name,
                p.input_per_mtok::text       AS input_per_mtok,
                p.output_per_mtok::text      AS output_per_mtok,
                p.cache_read_per_mtok::text  AS cache_read_per_mtok,
                p.cache_write_per_mtok::text AS cache_write_per_mtok,
                p.multiplier::text           AS multiplier,
                p.visibility, p.sort_order, p.default_effort,
                p.min_plan_code,
                sp.tier AS min_plan_tier,
                sp.name AS min_plan_name,
                p.promo_label
           FROM model_pricing p
           LEFT JOIN subscription_plans sp ON sp.code = p.min_plan_code
          WHERE p.model_id IN ($1, $2)
            AND ($3::boolean OR p.enabled = TRUE)
          ORDER BY CASE WHEN p.model_id = $1 THEN 0 ELSE 1 END
          LIMIT 1`,
        [input.canonicalModel, baseSlug, allowAutoDisabledBootstrap],
      )
      need(priceRes.rows.length === 1, 'REMOTE_VERIFICATION_PRICING_MISSING')
      const priceRow = priceRes.rows[0]!

      const rawUpstream = String(catRow.upstream_model_id ?? baseSlug)
      const resolvedUpstream = resolveProbedUpstreamModel(
        input.driverId,
        rawUpstream,
        input.verifiedProbe,
      )
      need(resolvedUpstream !== null, 'REMOTE_VERIFICATION_MODEL_NOT_PROBED')

      const capabilityProfile = buildCapabilityProfileFromProbe(
        input.driverId,
        input.canonicalModel,
        resolvedUpstream,
        catRow.capability_profile,
        input.verifiedProbe,
      )

      const entry: ModelCatalogEntry = {
        entryId: Number(catRow.entry_id),
        modelId: input.canonicalModel,
        engine: expectedEngine,
        providerId: catRow.provider_id ? String(catRow.provider_id) : null,
        upstreamModelId: resolvedUpstream,
        contextWindow: catRow.context_window == null ? null : Number(catRow.context_window),
        capabilityProfile,
        capabilitySchemaVersion: Number(catRow.capability_schema_version ?? 1),
        state: 'active',
        lockVersion: Number(catRow.lock_version ?? 0),
        placement: 'remote_pool',
      }

      const pricingEntry: ModelCatalogPricing = {
        modelId: input.canonicalModel,
        displayName: String(priceRow.display_name),
        inputPerMtok: BigInt(priceRow.input_per_mtok),
        outputPerMtok: BigInt(priceRow.output_per_mtok),
        cacheReadPerMtok: BigInt(priceRow.cache_read_per_mtok),
        cacheWritePerMtok: BigInt(priceRow.cache_write_per_mtok),
        multiplier: String(priceRow.multiplier),
        visibility: priceRow.visibility as ModelVisibility,
        sortOrder: Number(priceRow.sort_order),
        defaultEffort: priceRow.default_effort ? String(priceRow.default_effort) : null,
        minPlanCode: priceRow.min_plan_code ? String(priceRow.min_plan_code) : null,
        minPlanTier:
          priceRow.min_plan_tier == null || priceRow.min_plan_tier === ''
            ? null
            : Number(priceRow.min_plan_tier),
        minPlanName: priceRow.min_plan_name ? String(priceRow.min_plan_name) : null,
        promoLabel: priceRow.promo_label ? String(priceRow.promo_label) : null,
      }

      const snapshot = new ModelCatalogSnapshot({
        entries: [entry],
        aliases: new Map(),
        pricing: new Map([[input.canonicalModel, pricingEntry]]),
        securityEpoch: live.securityEpoch,
        loadedAt: live.loadedAt,
      })
      if (uid === 1) {
        need(snapshot.canUseModel(scopeFromAuthz(uid, authz), input.canonicalModel),
          'REMOTE_VERIFICATION_MODEL_DENIED')
      }
      return snapshot
    },
  }
}

interface PlannedCatalogOfferSync {
  readonly canonicalModelId: string
  readonly entryId: number
  readonly prevState: 'staged' | 'active' | 'disabled'
  readonly nextState: 'staged' | 'active' | 'disabled'
  readonly isPureRemoteAutoRecovery: boolean
}

/**
 * Production's app role cannot lock or mutate model_catalog. Only a separately
 * staged, admin-priced row may go live through the existing pricing trigger.
 * Keep temporary loss of supply separate from an administrator's disable: the
 * V4 placement fence blocks new work until reverified. No legacy fallback.
 */
async function syncCommercialOffer(
  runner: Pool | PoolClient, canonical: string,
): Promise<string | null> {
  if (!canonical.endsWith('-remote')) throw new Error('REMOTE_VERIFICATION_PLACEMENT_INVALID')
  const result = await runner.query<{
    entry_id: string; state: string; visibility: string; enabled: boolean
  }>(
    `SELECT c.entry_id::text, c.state, m.visibility, m.enabled
       FROM model_catalog c JOIN model_pricing m ON m.model_id = c.model_id
      WHERE c.model_id = $1 AND c.placement = 'remote_pool'
        AND c.state IN ('active','staged','disabled')
      FOR UPDATE OF m`, [canonical],
  )
  if (!result.rows.length) return null
  need(result.rows.length === 1, 'REMOTE_VERIFICATION_CATALOG_INVALID')
  const row = result.rows[0]!
  if (row.state === 'disabled') return 'disabled'
  need(row.visibility === 'admin' || row.visibility === 'hidden', 'REMOTE_VERIFICATION_MODEL_DENIED')
  const supplied = isCommercialRemotePoolEnabled() &&
    await countEligibleEnabledRemoteOffers(canonical, runner) > 0
  if (row.state === 'staged' && supplied) {
    // fn_model_pricing_enabled_route locks the catalog and bumps the security epoch.
    // Guard the exact staged version and re-read the result before committing.
    const activated = await runner.query(
      `UPDATE model_pricing m SET enabled = TRUE, updated_at = NOW()
        WHERE m.model_id = $1 AND NOT m.enabled AND m.visibility = 'admin'
          AND m.input_per_mtok > 0 AND m.output_per_mtok > 0
          AND EXISTS (SELECT 1 FROM model_catalog c
                       WHERE c.entry_id = $2 AND c.model_id = m.model_id
                         AND c.state = 'staged' AND c.placement = 'remote_pool')
        RETURNING enabled`, [canonical, row.entry_id],
    )
    need(activated.rows[0]?.enabled === true, 'REMOTE_VERIFICATION_ACTIVATION_DENIED')
    const active = await runner.query(
      "SELECT 1 FROM model_catalog WHERE entry_id = $1 AND state = 'active' AND placement = 'remote_pool'",
      [row.entry_id],
    )
    need(active.rows.length === 1, 'REMOTE_VERIFICATION_ACTIVATION_DENIED')
  }
  await syncPoolBindingEnabledForCanonicalModel(runner, canonical, supplied)
  return supplied ? 'active' : row.state
}

export async function syncProfileOffersCatalogState(
  pool: Pool,
  profileId: string,
): Promise<Array<{ canonicalModelId: string; catalogState: string }>> {
  const offers = (
    await pool.query<{ canonical_model_id: string }>(
      `SELECT DISTINCT canonical_model_id
         FROM remote_model_offers
        WHERE profile_id = $1
        ORDER BY canonical_model_id ASC`,
      [profileId],
    )
  ).rows
  if (offers.length === 0) return []

  const results: Array<{ canonicalModelId: string; catalogState: string }> = []
  // Lock in canonical order; a staged entry must pass through active before
  // disabling it and synchronizing its binding on the same transaction.
  async function inCatalogOrder<T>(items: readonly T[], visit: (item: T) => Promise<void>) {
    for (let start = 0; start < items.length; start += 8) {
      const batch = items.slice(start, start + 8)
      for (const item of batch) await visit(item)
    }
  }
  const runSync = async (runner: Pool | PoolClient, inTransaction: boolean): Promise<void> => {
    const planned: PlannedCatalogOfferSync[] = []
    await inCatalogOrder(offers, async (row) => {
      const canonicalModelId = String(row.canonical_model_id)
      if (isCommercialDeployment()) {
        need(inTransaction, 'REMOTE_VERIFICATION_TRANSACTION_REQUIRED')
        const catalogState = await syncCommercialOffer(runner, canonicalModelId)
        if (catalogState) results.push({ canonicalModelId, catalogState })
        return
      }
      const nextActive = await countEligibleEnabledRemoteOffers(canonicalModelId, runner)
      const catRes = await runner.query<{
        entry_id: string
        state: 'staged' | 'active' | 'disabled'
        pool_auto_disabled: boolean
      }>(
        `SELECT entry_id::text AS entry_id, state, pool_auto_disabled
           FROM model_catalog
          WHERE model_id = $1
            AND placement = 'remote_pool'
            AND state IN ('active', 'disabled', 'staged')
          ORDER BY entry_id DESC
          LIMIT 1
          FOR UPDATE`,
        [canonicalModelId],
      )
      if (catRes.rows.length === 0) return
      const cat = catRes.rows[0]!
      const agg = computeAggregatedRemoteCatalogState({
        prevActiveOfferCount: cat.state === 'active' ? 1 : 0,
        nextActiveOfferCount: nextActive,
        existingCatalogState: cat.state,
        executionEnabled: nextActive > 0,
        poolAutoDisabled: Boolean(cat.pool_auto_disabled),
      })
      if (agg.globalAdminDisabled) {
        results.push({ canonicalModelId, catalogState: 'disabled' })
        return
      }
      if (cat.state !== agg.catalogState) {
        planned.push({
          canonicalModelId,
          entryId: Number(cat.entry_id),
          prevState: cat.state,
          nextState: agg.catalogState,
          isPureRemoteAutoRecovery: isPureRemoteAutoRecoveryTransition({
            prevState: cat.state,
            nextState: agg.catalogState,
            poolAutoDisabled: Boolean(cat.pool_auto_disabled),
          }),
        })
      }
      results.push({ canonicalModelId, catalogState: agg.catalogState })
    })

    if (planned.length === 0) return

    // OCV5-961: Pure remote-pool auto-recovery (`disabled` with `pool_auto_disabled=TRUE` ->
    // `active`) is an availability widening that must NOT bump global `model_security_epoch`
    // and 409-evict unrelated in-flight turns (e.g. `deepseek-v4-flash`). Any tightening
    // (`active -> disabled`, `staged -> disabled`) or first-time activation (`staged -> active`)
    // still bumps `model_security_epoch` via `fn_model_catalog_after()`.
    const suppressGlobalEpochBump =
      inTransaction && planned.every((item) => item.isPureRemoteAutoRecovery)
    if (suppressGlobalEpochBump) {
      await runner.query("SELECT set_config('openclaude.epoch_bumped', '1', true)")
    }

    await inCatalogOrder(planned, async (item) => {
      if (item.prevState === 'staged' && item.nextState === 'disabled') {
        await runner.query(
          `UPDATE model_catalog
              SET state = 'active'
            WHERE entry_id = $1
              AND state = 'staged'`,
          [item.entryId],
        )
        await runner.query(
          `UPDATE model_catalog
              SET state = 'disabled',
                  pool_auto_disabled = TRUE
            WHERE entry_id = $1
              AND state = 'active'`,
          [item.entryId],
        )
      } else {
        await runner.query(
          `UPDATE model_catalog
              SET state = $2,
                  pool_auto_disabled = CASE WHEN $2 = 'disabled' THEN TRUE ELSE FALSE END
            WHERE entry_id = $1
              AND state IS DISTINCT FROM $2`,
          [item.entryId, item.nextState],
        )
      }
      if (item.nextState === 'active' || item.nextState === 'disabled') {
        await syncPoolBindingEnabledForCanonicalModel(
          runner,
          item.canonicalModelId,
          item.nextState === 'active',
        )
      }
    })

    if (suppressGlobalEpochBump) {
      await runner.query("SELECT pg_notify('model_catalog_changed', ''), pg_notify('pricing_changed', '')")
    }
  }

  // Run all offer updates in a single PG transaction so `fn_model_security_epoch_bump()`'s
  // transaction-local `openclaude.epoch_bumped` guard collapses N tightening transitions into
  // at most ONE `model_security_epoch` bump (and zero for pure remote auto-recovery).
  if (typeof pool.connect === 'function') {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await runSync(client, true)
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  } else {
    await runSync(pool, false)
  }

  return results
}
