// Google Flow media bridge — runtime assembly from CommercialConfig (OCV5-1206).

import type { Pool } from 'pg'

import { readTotalSpendableBalance } from '../billing/preCheck.js'
import { spendTwoBucket } from '../billing/spend.js'
import { resolveOrgBillingContext } from '../org/orgBilling.js'
import type { CommercialConfig } from '../config.js'
import { instanceStatePath } from '../configRegistry/instancePaths.js'
import type { LeaderBundle } from '../deploy/leaderBundle.js'
import { rootLogger } from '../logging/logger.js'
import { createFlowBilling } from './billing.js'
import { type FlowBridgeHttpHandler, makeFlowBridgeHttpHandler } from './bridgeHttp.js'
import { FlowServicePool, SLOTS } from './servicePool.js'
import { flowPoolContainerName } from './poolContainer.js'
import { FlowBridgeHub } from './hub.js'
import { FLOW_LIMITS, parseFlowAllowedUids, resolveFlowPricingConfig } from './protocol.js'
import { createPgFlowStore } from './store.js'

export const FLOW_DEFAULT_STATE_ROOT = instanceStatePath('flow-media')
/**
 * Default orphan grace (900s) exceeds both max single-job timeout (600s) and default
 * queue wait (600s) with headroom so legitimate long-running videos are never killed.
 */
export const FLOW_DEFAULT_ORPHAN_GRACE_SEC = Math.max(900, FLOW_LIMITS.max_timeout_sec + 300)
export const FLOW_ORPHAN_SWEEP_INTERVAL_MS = 60_000

export interface FlowRuntimeAssembly {
  hub?: FlowBridgeHub
  bridgeHttp?: FlowBridgeHttpHandler
}

export async function createFlowFromConfig(
  cfg: CommercialConfig,
  pool: Pool,
  personalStudio = false,
  leaderBundle?: LeaderBundle,
): Promise<FlowRuntimeAssembly> {
  if (!cfg.OC_FLOW_BRIDGE_ENABLED) return {}

  const log = rootLogger.child({ subsys: 'flowAssemble' })
  const store = createPgFlowStore(pool)
  const pricing = resolveFlowPricingConfig({
    multiplier: cfg.OC_FLOW_CREDIT_MULTIPLIER,
    imagePriceCredits: cfg.OC_FLOW_PRICE_IMAGE_CREDITS,
    maxVideoFlowCredits: cfg.OC_FLOW_MAX_VIDEO_FLOW_CREDITS,
  })
  const billing = createFlowBilling(pool, pricing, {
    spendable: readTotalSpendableBalance,
    resolveOrgBillingContext,
    spendTwoBucket,
  })
  const stateRoot = cfg.OC_FLOW_STATE_ROOT ?? FLOW_DEFAULT_STATE_ROOT
  const poolUid = cfg.OC_FLOW_POOL_UID ?? (personalStudio ? 3 : undefined)
  const poolContainer = poolUid !== undefined ? flowPoolContainerName(poolUid) : undefined
  let servicePool: FlowServicePool | undefined
  try {
    if (poolContainer) servicePool = new FlowServicePool(stateRoot, poolContainer)
  } catch {
    log.error('flow_service_pool_invalid', {})
    return {}
  }
  const hub = new FlowBridgeHub({
    store,
    billing,
    personalStudio,
    ...(poolUid !== undefined ? { poolUid } : {}),
    ...(poolContainer ? { poolContainer } : {}),
    stateRoot,
    servicePool,
    allowedUids: parseFlowAllowedUids(cfg.OC_FLOW_ALLOWED_UIDS),
    // Only managed slots can run in parallel on a single browser worker.
    // An explicitly configured site/queue cap always wins.
    concurrency: cfg.OC_FLOW_CONCURRENCY ?? (servicePool ? SLOTS.length : 1),
    queueMax: cfg.OC_FLOW_QUEUE_MAX ?? 60,
    queueWaitMs: (cfg.OC_FLOW_QUEUE_WAIT_SEC ?? 600) * 1000,
    userInflightMax: cfg.OC_FLOW_USER_INFLIGHT_MAX ?? (servicePool ? 24 : 12),
    quotas: {
      imagePerHour: cfg.OC_FLOW_IMAGE_PER_HOUR ?? 0,
      imagePerDay: cfg.OC_FLOW_IMAGE_PER_DAY ?? 0,
      videoPerHour: cfg.OC_FLOW_VIDEO_PER_HOUR ?? 0,
      videoPerDay: cfg.OC_FLOW_VIDEO_PER_DAY ?? 0,
    },
    orphanGraceMs: (cfg.OC_FLOW_ORPHAN_GRACE_SEC ?? FLOW_DEFAULT_ORPHAN_GRACE_SEC) * 1000,
  })

  try {
    await hub.start({ skipOrphanSweep: Boolean(leaderBundle) })
  } catch (err) {
    log.error('flow_hub_start_failed', {
      error: err instanceof Error ? err.message : String(err),
    })
    return {}
  }

  if (leaderBundle) {
    leaderBundle.add({
      name: 'flowOrphanSweep',
      domain: 'v5-owned',
      required: false,
      start: () => hub.startOrphanSweepLoop(FLOW_ORPHAN_SWEEP_INTERVAL_MS),
    })
  }

  const bridgeHttp = makeFlowBridgeHttpHandler({ store, hub })
  log.info('flow_bridge_ready', {
    multiplier: pricing.multiplier,
    imagePriceCredits: pricing.imagePriceCredits,
    maxVideoFlowCredits: pricing.maxVideoFlowCredits,
    orphanSweepMode: leaderBundle ? 'leaderBundle' : 'eager',
  })
  return { hub, bridgeHttp }
}
