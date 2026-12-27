/** Site edge settings. These readers never take a module-load snapshot.
 * Edge modules retain their own startup fallback and re-read at their original call sites.
 */
import { createLimitRegistry } from '@openclaude/kernel'
const limits = createLimitRegistry()
limits.registerMany([
  {
    id: 'commercial.site_history.default_max_retained_site_deployments', value: 5,
    domain: 'commercial.site_history', tier: 'L2_budget', owner: 'commercial-sites',
    unit: 'deployments', onHit: 'truncate_with_ref',
    rationale: 'Default rollback history for one deployed site',
  },
  {
    id: 'commercial.site_history.min_retained_site_deployments', value: 2,
    domain: 'commercial.site_history', tier: 'L2_budget', owner: 'commercial-sites',
    unit: 'deployments', onHit: 'truncate_with_ref',
    rationale: 'Keep the current and prior releases available for rollback',
  },
  {
    id: 'commercial.site_history.max_retained_site_deployments_cap', value: 20,
    domain: 'commercial.site_history', tier: 'L2_budget', owner: 'commercial-sites',
    unit: 'deployments', onHit: 'truncate_with_ref',
    rationale: 'Bound on-disk release history per site and keep the active deployment reference',
  },
])

export const DEFAULT_MAX_RETAINED_SITE_DEPLOYMENTS = limits.resolve('commercial.site_history.default_max_retained_site_deployments')
export const MIN_RETAINED_SITE_DEPLOYMENTS = limits.resolve('commercial.site_history.min_retained_site_deployments')
export const MAX_RETAINED_SITE_DEPLOYMENTS_CAP = limits.resolve('commercial.site_history.max_retained_site_deployments_cap')

export function resolveMaxRetainedSiteDeployments(
  raw = process.env.OC_SITES_MAX_RETAINED_DEPLOYMENTS,
): number {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return DEFAULT_MAX_RETAINED_SITE_DEPLOYMENTS
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_RETAINED_SITE_DEPLOYMENTS
  return Math.max(MIN_RETAINED_SITE_DEPLOYMENTS, Math.min(MAX_RETAINED_SITE_DEPLOYMENTS_CAP, parsed))
}

function boundedPositiveInt(value: string | undefined, fallback: number, max: number): number {
  const raw = value?.trim()
  if (!raw || !/^\d+$/.test(raw)) return fallback
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 1 ? Math.min(max, n) : fallback
}

export function resolveRealtimeClientsPerSite(fallback = 256): number {
  return boundedPositiveInt(process.env.OC_SITES_REALTIME_MAX_CLIENTS, fallback, 4096)
}

export function resolveSiteOutboundFetchLimit(fallback = 64): number {
  return boundedPositiveInt(process.env.OC_SITES_GLOBAL_MAX_OUTBOUND_FETCHES, fallback, 512)
}

export function resolveSiteAdmissionLimits(fallback = {
  globalMaxConcurrent: 48,
  globalMaxQueue: 96,
  perSiteMaxConcurrent: 24,
  perSiteMaxQueue: 64,
}) {
  return {
    globalMaxConcurrent: boundedPositiveInt(
      process.env.OC_SITES_GLOBAL_MAX_CONCURRENT, fallback.globalMaxConcurrent, 512,
    ),
    globalMaxQueue: boundedPositiveInt(process.env.OC_SITES_GLOBAL_MAX_QUEUE, fallback.globalMaxQueue, 2048),
    perSiteMaxConcurrent: boundedPositiveInt(
      process.env.OC_SITES_PER_SITE_MAX_CONCURRENT, fallback.perSiteMaxConcurrent, 256,
    ),
    perSiteMaxQueue: boundedPositiveInt(process.env.OC_SITES_PER_SITE_MAX_QUEUE, fallback.perSiteMaxQueue, 1024),
  }
}

export function shouldStartDefaultSiteThumbnails(): boolean {
  return !(process.env.VITEST ||
    process.env.NODE_ENV === 'test' ||
    process.env.NODE_TEST_CONTEXT ||
    process.execArgv.includes('--test'))
}

export function siteSqliteModuleCandidates(): string[] {
  return [
    process.env.OC_SITES_SQLITE_MODULE_PATH?.trim(),
    'better-sqlite3',
    '/opt/openclaude/openclaude-v5/node_modules/better-sqlite3',
    '/opt/openclaude/openclaude-v5-selfhost/node_modules/better-sqlite3',
  ].filter((x): x is string => Boolean(x))
}

/** Non-secret startup settings only. Edge credential validation precedes this read. */
export function edgeListenerSettings(defaultMaxSiteBytes: number, env: NodeJS.ProcessEnv = process.env) {
  return {
    bind: env.OC_SITES_EDGE_BIND?.trim() || '127.0.0.1',
    port: Number.parseInt(env.OC_SITES_EDGE_PORT?.trim() || '18980', 10),
    dataRoot: env.OC_SITES_EDGE_DATA_ROOT?.trim() || '/var/lib/openclaude-sites',
    baseDomain: env.OC_SITES_BASE_DOMAIN?.trim() || 'congjianai.com',
    maxSiteBytes: Number.parseInt(env.OC_SITES_MAX_SITE_BYTES?.trim() || String(defaultMaxSiteBytes), 10),
    controlPlaneOrigin: env.OC_SITES_CONTROL_ORIGIN?.trim() || undefined,
  }
}

export function siteEdgeSecret(env: NodeJS.ProcessEnv = process.env): string {
  return env.OC_SITES_EDGE_SECRET?.trim() ?? ''
}

/** One startup source. The caller must validate the secret before reading listener settings. */
export function edgeStartupInputs(env: NodeJS.ProcessEnv = process.env) {
  return {
    secret: siteEdgeSecret(env),
    listener: (defaultMaxSiteBytes: number) => edgeListenerSettings(defaultMaxSiteBytes, env),
  }
}
