import { isDeepStrictEqual } from 'node:util'
import { configRegistry } from '../../configRegistry/index.js'
import { isCommercialDeployment, isCommercialRemotePoolEnabled, isSelfhostDeployment } from '../../configRegistry/modelAvailability.js'
import { getPool } from '../../db/index.js'
import type { QueryRunner } from '../../db/queries.js'
import {
  codexExecutionReady,
  projectCodexRemoteCapabilities,
  projectCodexV4OfferCapabilities,
  verifiedCodexOfferProbe,
} from '../codexRemoteProfile.js'
import {
  computeAggregatedRemoteCatalogState,
  countEligibleEnabledRemoteOffers,
  isPureRemoteAutoRecoveryTransition,
} from '../remoteBrainPoolAvailability.js'
import {
  catalogEngineForRemoteEngine,
  remoteProfilePolicy,
  computeRemoteCapabilityProfileFromProbe,
  type RemoteBrainEngine,
  type RemoteModelOfferView,
  toRemotePoolModelId,
} from '../remoteBrainPoolModels.js'
import { syncPoolBindingEnabledForCanonicalModel } from '../remotePool/logicalModelBindingsSync.js'
import type { FormatRemoteDisplayNameFn } from './rowMappers.js'

interface PlannedPublishCatalogMutation {
  readonly canonicalModelId: string
  readonly catalogEngine: 'ccb' | 'codex' | 'antigravity' | 'grok'
  readonly providerId: string
  readonly upstreamModelId: string
  readonly capabilityProfile: Record<string, unknown>
  readonly contextWindow: number
  readonly enabled: boolean
  readonly aggregatedCatalogState: 'staged' | 'active' | 'disabled'
  readonly nextPoolAutoDisabled: boolean
  readonly existingEntryId: unknown
  readonly existingState: 'staged' | 'active' | 'disabled' | null
  readonly executionDrift: boolean
  readonly needsFreshCatalogEntry: boolean
  readonly hasCatalogWrite: boolean
  readonly isPureRecovery: boolean
}

async function applyPublishedOfferCatalogMutations(
  client: {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>
  },
  mutations: readonly PlannedPublishCatalogMutation[],
): Promise<void> {
  const mutating = mutations.filter((m) => m.hasCatalogWrite)
  const suppressGlobalEpochBump =
    mutating.length > 0 && mutating.every((m) => m.isPureRecovery)
  if (suppressGlobalEpochBump) {
    await client.query("SELECT set_config('openclaude.epoch_bumped', '1', true)")
  }
  // The catalog trigger checks each state edge. Both new and existing staged entries
  // must pass through active before they can be disabled.
  async function finishStaging(m: PlannedPublishCatalogMutation, entryId: unknown): Promise<void> {
    if (m.aggregatedCatalogState === 'active') {
      await client.query(
        `UPDATE model_catalog SET state = 'active', pool_auto_disabled = FALSE WHERE entry_id = $1`,
        [entryId],
      )
    } else if (m.aggregatedCatalogState === 'disabled') {
      await client.query(`UPDATE model_catalog SET state = 'active' WHERE entry_id = $1`, [entryId])
      await client.query(
        `UPDATE model_catalog SET state = 'disabled', pool_auto_disabled = $2 WHERE entry_id = $1`,
        [entryId, m.nextPoolAutoDisabled],
      )
    }
  }
  for (const m of mutations) {
    let needsFresh = m.needsFreshCatalogEntry
    if (m.existingState !== null) {
      if (m.executionDrift) {
        if (m.existingState === 'active') {
          // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Catalog state machine requires disable before retire on execution drift.
          await client.query(`UPDATE model_catalog SET state = 'disabled' WHERE entry_id = $1`, [
            m.existingEntryId,
          ])
        }
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Retire the old entry before inserting a replacement for the same canonical ID.
        await client.query(`UPDATE model_catalog SET state = 'retired' WHERE entry_id = $1`, [
          m.existingEntryId,
        ])
        needsFresh = true
      } else if (m.existingState === 'staged') {
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Refresh staged metadata before activating this specific entry.
        await client.query(
          `UPDATE model_catalog
              SET engine = $2,
                  provider_id = $3,
                  upstream_model_id = $4,
                  capability_profile = $5::jsonb,
                  context_window = $6,
                  placement = 'remote_pool'
            WHERE entry_id = $1`,
          [
            m.existingEntryId,
            m.catalogEngine,
            m.providerId,
            m.upstreamModelId,
            JSON.stringify(m.capabilityProfile),
            m.contextWindow,
          ],
        )
        await finishStaging(m, m.existingEntryId)
      } else if (
        m.existingState !== m.aggregatedCatalogState &&
        m.aggregatedCatalogState !== 'staged'
      ) {
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Apply ordered state changes and synchronize logical bindings before the next offer.
        await client.query(
          `UPDATE model_catalog
              SET state = $2,
                  placement = 'remote_pool',
                  pool_auto_disabled = $3
            WHERE entry_id = $1`,
          [m.existingEntryId, m.aggregatedCatalogState, m.nextPoolAutoDisabled],
        )
      }
    }
    if (needsFresh && (m.enabled || m.aggregatedCatalogState !== 'staged')) {
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Each replacement needs its generated entry_id for the subsequent guarded transition.
      const insCat = await client.query(
        `INSERT INTO model_catalog
           (model_id, engine, provider_id, upstream_model_id, context_window,
            capability_profile, capability_schema_version, state, placement, pool_auto_disabled)
         VALUES ($1, $2, $3, $4, $6, $5::jsonb, 1, 'staged', 'remote_pool', FALSE)
         RETURNING entry_id`,
        [
          m.canonicalModelId,
          m.catalogEngine,
          m.providerId,
          m.upstreamModelId,
          JSON.stringify(m.capabilityProfile),
          m.contextWindow,
        ],
      )
      await finishStaging(m, insCat.rows[0]!.entry_id)
    }
    if (m.aggregatedCatalogState === 'active' || m.aggregatedCatalogState === 'disabled') {
      await syncPoolBindingEnabledForCanonicalModel(
        client as unknown as QueryRunner,
        m.canonicalModelId,
        m.aggregatedCatalogState === 'active',
      )
    }
  }
  if (suppressGlobalEpochBump) {
    await client.query(
      "SELECT pg_notify('model_catalog_changed', ''), pg_notify('pricing_changed', '')",
    )
  }
}

export interface PublishRemoteOffersDeps {
  readonly formatRemoteDisplayName: FormatRemoteDisplayNameFn
  readonly defaultCanonicalModelId: (engine: RemoteBrainEngine, upstreamModelId: string) => string
  readonly remotePoolProviderId: string
}

/**
 * Publish one or more checked remote models into `remote_model_offers`, `model_catalog`
 * (`placement = 'remote_pool'`, `<slug>-remote`), and `model_pricing` (with " 远端" display name)
 * inside a SINGLE database transaction, aggregating availability across all eligible nodes/profiles.
 */
export async function publishRemoteModelOffersWithDeps(
  deps: PublishRemoteOffersDeps,
  input: {
    profile_id: string
    admin_uid?: number | bigint | null
    allowActivateExecution?: boolean
    offers: Array<{
      upstream_model_id: string
      canonical_model_id?: string
      base_display_name: string
      enabled?: boolean
    }>
  },
  pool = getPool(),
): Promise<RemoteModelOfferView[]> {
  if (!Array.isArray(input.offers) || input.offers.length === 0) {
    throw new Error('REMOTE_OFFERS_EMPTY')
  }
  const commercial = isCommercialDeployment()
  if (!isSelfhostDeployment() && !isCommercialRemotePoolEnabled()) {
    throw new Error('REMOTE_POOL_EXECUTION_DISABLED')
  }
  const executionEnabled = Boolean(
    input.allowActivateExecution ?? configRegistry.get<boolean>('remote_pool_execution_enabled'),
  )
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const profRes = await client.query(
      `SELECT p.*, n.label AS node_label, n.status AS node_status
         FROM remote_agent_profiles p
         JOIN remote_agent_nodes n ON n.id = p.node_id
        WHERE p.id = $1
        FOR UPDATE`,
      [input.profile_id],
    )
    if (profRes.rows.length === 0) throw new Error('REMOTE_PROFILE_NOT_FOUND')
    const profile = profRes.rows[0]!
    const engine = profile.engine as RemoteBrainEngine
    const policy = remoteProfilePolicy(engine)
    // A verified native snapshot is mandatory for these offers, including the
    // exact remote slug, existing price and default effort from the same source.
    const nativeCatalog = policy?.publication === 'observed-codex'
    if (policy?.probe === 'tmux' && profile.runner_mode !== policy.runner) {
      throw new Error('REMOTE_CC_PRINT_MODE_FORBIDDEN')
    }
    const codexV4Probe = commercial && nativeCatalog && profile.driver_id != null
      ? verifiedCodexOfferProbe(profile)
      : null
    if (nativeCatalog && !codexV4Probe && !codexExecutionReady(profile)) {
      throw new Error('CODEX_EXECUTION_NOT_READY')
    }
    const catalogEngine = catalogEngineForRemoteEngine(engine)
    const providerId =
      catalogEngine === 'ccb'
        ? deps.remotePoolProviderId
        : catalogEngine === 'codex'
          ? 'codex'
          : catalogEngine === 'antigravity'
            ? 'antigravity'
            : 'grok'

    const published: RemoteModelOfferView[] = []
    const plannedCatalogMutations: PlannedPublishCatalogMutation[] = []
    for (const item of input.offers) {
      const upstreamModelId = item.upstream_model_id.trim()
      const baseDisplayName = item.base_display_name.trim() || upstreamModelId
      const canonicalModelId = item.canonical_model_id
        ? toRemotePoolModelId(item.canonical_model_id)
        : deps.defaultCanonicalModelId(engine, upstreamModelId)
      if (nativeCatalog && canonicalModelId !== `${upstreamModelId}-remote`) {
        throw new Error('CODEX_CANONICAL_MODEL_MISMATCH')
      }
      const codexCapabilities = codexV4Probe ? projectCodexV4OfferCapabilities(codexV4Probe, upstreamModelId) : null
      const enabled = item.enabled !== false
      const remoteDisplayName = deps.formatRemoteDisplayName(
        baseDisplayName,
        'remote_pool',
        canonicalModelId,
      )

      const prevActiveOfferCount = await countEligibleEnabledRemoteOffers(
        canonicalModelId,
        client as unknown as QueryRunner,
      )
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Offer aliases may share a canonical ID; read current state between ordered upserts.
      const existingCat = await client.query(
        `SELECT entry_id, state, engine, provider_id, upstream_model_id, capability_profile, pool_auto_disabled, updated_by, placement FROM model_catalog WHERE model_id = $1 AND state IN ('active', 'disabled', 'staged') ORDER BY entry_id DESC LIMIT 1`,
        [canonicalModelId],
      )
      const existingState =
        existingCat.rows.length > 0
          ? (String(existingCat.rows[0]!.state) as 'staged' | 'active' | 'disabled')
          : null
      if (commercial && (existingState !== 'active' || existingCat.rows[0]?.placement !== 'remote_pool')) {
        throw new Error('REMOTE_CONTROLLED_STAGING_REQUIRED')
      }
      const existingPoolAutoDisabled =
        existingCat.rows.length > 0
          ? Boolean(existingCat.rows[0]!.pool_auto_disabled) ||
            (enabled && existingCat.rows[0]!.updated_by == null)
          : false

      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Each upsert is bracketed by eligibility counts; repeated offer keys must be applied in order.
      const offerRes = await client.query(
        `INSERT INTO remote_model_offers
           (profile_id, upstream_model_id, canonical_model_id, base_display_name, enabled, created_by_uid, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (profile_id, upstream_model_id) DO UPDATE
            SET canonical_model_id = EXCLUDED.canonical_model_id,
                base_display_name = EXCLUDED.base_display_name,
                enabled = EXCLUDED.enabled,
                updated_at = NOW()
         RETURNING *`,
        [
          input.profile_id,
          upstreamModelId,
          canonicalModelId,
          baseDisplayName,
          enabled,
          input.admin_uid ?? null,
        ],
      )

      const nextActiveOfferCount = await countEligibleEnabledRemoteOffers(
        canonicalModelId,
        client as unknown as QueryRunner,
      )
      const aggregated = computeAggregatedRemoteCatalogState({
        prevActiveOfferCount,
        nextActiveOfferCount,
        existingCatalogState: existingState,
        executionEnabled,
        poolAutoDisabled: existingPoolAutoDisabled,
      })
      const nextPoolAutoDisabled =
        aggregated.catalogState === 'disabled' && !aggregated.globalAdminDisabled

      const baseSlug = canonicalModelId.replace(/-remote$/, '')
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- A preceding offer can create the pricing row used as this offer's fallback.
      const basePricing = await client.query(
        `SELECT input_per_mtok, output_per_mtok, cache_read_per_mtok, cache_write_per_mtok,
                multiplier, visibility, sort_order, default_effort, min_plan_code, promo_label
           FROM model_pricing p
          WHERE p.model_id IN ($1, $2)
            AND (NOT $3::boolean OR (
              p.model_id = $1 AND p.enabled AND p.input_per_mtok > 0 AND p.output_per_mtok > 0
              AND p.multiplier > 0 AND EXISTS (
                SELECT 1 FROM model_catalog c
                 WHERE c.model_id = p.model_id AND c.state = 'active'
                   AND c.engine = $4 AND c.placement = 'local'
              ) AND EXISTS (
                SELECT 1 FROM model_pricing rp
                 WHERE rp.model_id = $5 AND rp.enabled AND rp.input_per_mtok > 0
                   AND rp.output_per_mtok > 0 AND rp.multiplier > 0
                   AND rp.min_plan_code IS NOT DISTINCT FROM p.min_plan_code
              )
            ))
          ORDER BY CASE WHEN p.model_id = $1 THEN 0 ELSE 1 END
          LIMIT 1`,
        [baseSlug, upstreamModelId, commercial, catalogEngine, canonicalModelId],
      )
      if (commercial && !basePricing.rows[0]) throw new Error('REMOTE_ACTIVE_BASE_PRICE_REQUIRED')
      if (nativeCatalog && !basePricing.rows[0]) throw new Error('CODEX_REMOTE_PRICE_REQUIRED')
      const bp = basePricing.rows[0] ?? {
        input_per_mtok: '300',
        output_per_mtok: '1500',
        cache_read_per_mtok: '30',
        cache_write_per_mtok: '375',
        multiplier: '1.000',
        visibility: 'public',
        sort_order: 250,
        default_effort: null,
        min_plan_code: null,
        promo_label: null,
      }

      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Read the execution descriptor after the offer write and before pricing its capabilities.
      const baseCatalog = await client.query<{
        context_window: number | null
        capability_profile: Record<string, any> | null
      }>(
        `SELECT context_window, capability_profile
           FROM model_catalog
          WHERE (model_id IN ($1, $2)
             OR (engine = $3 AND upstream_model_id = $4))
            AND (NOT $5::boolean OR (model_id = $1 AND state = 'active' AND engine = $3 AND placement = 'local'))
          ORDER BY CASE WHEN model_id = $1 THEN 0 ELSE 1 END, entry_id DESC
          LIMIT 1`,
        [baseSlug, upstreamModelId, catalogEngine, upstreamModelId, commercial],
      )
      const baseCatRow = baseCatalog.rows[0]
      if (commercial && !baseCatRow) throw new Error('REMOTE_ACTIVE_BASE_PRICE_REQUIRED')
      const probedSnapshotModels = Array.isArray(profile.probe_snapshot?.models)
        ? (profile.probe_snapshot.models as Array<Record<string, any>>)
        : []
      const probedModel = probedSnapshotModels.find(
        (m) => String(m?.upstreamModelId ?? '') === upstreamModelId,
      )
      const contextWindow =
        Number(baseCatRow?.context_window ?? 0) > 0
          ? Number(baseCatRow!.context_window)
          : (policy?.defaultWindow ?? 200000)
      const capabilityProfile = codexCapabilities ??
        (nativeCatalog
          ? projectCodexRemoteCapabilities(profile, upstreamModelId)
          : computeRemoteCapabilityProfileFromProbe({
              catalogEngine,
              upstreamModelId,
              baseCapabilityProfile: baseCatRow?.capability_profile,
              probedModel,
            }))
      const prevRow = existingCat.rows[0]
      const curState = prevRow
        ? (String(prevRow.state) as 'staged' | 'active' | 'disabled')
        : null
      const executionDrift =
        prevRow !== undefined &&
        curState !== 'staged' &&
        (String(prevRow.engine ?? '') !== catalogEngine ||
          String(prevRow.provider_id ?? '') !== providerId ||
          String(prevRow.upstream_model_id ?? '') !== upstreamModelId ||
          (commercial
            ? !isDeepStrictEqual(prevRow.capability_profile, capabilityProfile)
            : JSON.stringify(prevRow.capability_profile ?? {}) !== JSON.stringify(capabilityProfile)))
      const needsFreshCatalogEntry = prevRow === undefined
      const willInsertFresh =
        (needsFreshCatalogEntry || executionDrift) &&
        (enabled || aggregated.catalogState !== 'staged')
      const hasCatalogWrite =
        willInsertFresh ||
        executionDrift ||
        curState === 'staged' ||
        (curState !== null &&
          curState !== aggregated.catalogState &&
          aggregated.catalogState !== 'staged')
      // Commercial application credentials have read-only catalog access. The controlled
      // staging + verification path owns all execution, plan and pricing changes.
      if (commercial && (hasCatalogWrite || aggregated.catalogState !== 'active')) {
        throw new Error('REMOTE_CONTROLLED_STAGING_REQUIRED')
      }
      if (!commercial) {
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Enable the transaction-local trigger guard for this pricing upsert only.
        await client.query(`SELECT set_config('openclaude.catalog_sync', '1', true)`)
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Price each offer under its own trigger guard after recomputing eligibility.
        await client.query(
          `INSERT INTO model_pricing
             (model_id, display_name, input_per_mtok, output_per_mtok, cache_read_per_mtok,
              cache_write_per_mtok, multiplier, enabled, visibility, sort_order,
              default_effort, min_plan_code, promo_label)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           ON CONFLICT (model_id) DO UPDATE
              SET display_name = EXCLUDED.display_name,
                  enabled = EXCLUDED.enabled,
                  updated_at = NOW()`,
          [
            canonicalModelId,
            remoteDisplayName,
            bp.input_per_mtok,
            bp.output_per_mtok,
            bp.cache_read_per_mtok,
            bp.cache_write_per_mtok,
            bp.multiplier,
            aggregated.pricingEnabled,
            bp.visibility ?? 'public',
            Number(bp.sort_order ?? 250),
            nativeCatalog
              ? capabilityProfile.reasoning.codex_model_default
              : (bp.default_effort ?? null),
            bp.min_plan_code ?? null,
            bp.promo_label ?? null,
          ],
        )
        // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Restore the trigger guard before the next offer mutates eligibility.
        await client.query(`SELECT set_config('openclaude.catalog_sync', '0', true)`)
      }
      plannedCatalogMutations.push({
        canonicalModelId,
        catalogEngine,
        providerId,
        upstreamModelId,
        capabilityProfile,
        contextWindow,
        enabled,
        aggregatedCatalogState: aggregated.catalogState,
        nextPoolAutoDisabled,
        existingEntryId: prevRow?.entry_id ?? null,
        existingState: curState,
        executionDrift,
        needsFreshCatalogEntry,
        hasCatalogWrite,
        isPureRecovery: isPureRemoteAutoRecoveryTransition({
          prevState: curState,
          nextState: aggregated.catalogState,
          poolAutoDisabled: existingPoolAutoDisabled,
          executionDrift,
          needsFreshCatalogEntry,
        }),
      })

      const r = offerRes.rows[0]!
      published.push({
        id: String(r.id),
        profile_id: String(r.profile_id),
        node_id: String(profile.node_id),
        node_label: String(profile.node_label),
        engine,
        profile_name: String(profile.profile_name),
        upstream_model_id: upstreamModelId,
        canonical_model_id: canonicalModelId,
        base_display_name: baseDisplayName,
        remote_display_name: remoteDisplayName,
        enabled,
        catalog_state: aggregated.catalogState,
        placement: 'remote_pool',
        created_at: new Date(r.created_at ?? Date.now()).toISOString(),
        updated_at: new Date(r.updated_at ?? Date.now()).toISOString(),
      })
    }

    if (commercial) {
      // Tighten existing public rows outside catalog_sync so the pricing trigger
      // fences old snapshots. Never widen an explicitly hidden offer on republish.
      await client.query(
        `UPDATE model_pricing SET visibility = 'admin', updated_at = NOW(), lock_version = lock_version + 1
          WHERE model_id = ANY($1::text[]) AND visibility = 'public'`,
        [published.map((offer) => offer.canonical_model_id)],
      )
    } else {
      await applyPublishedOfferCatalogMutations(client, plannedCatalogMutations)
    }

    await client.query('COMMIT')
    return published
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      /* Preserve the original publication error. */
    }
    throw err
  } finally {
    client.release()
  }
}
