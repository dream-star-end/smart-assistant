import type { Pool } from 'pg'
import type { CommercialConfig } from '../config.js'
import { createHttpSitesEdgeClient } from './edgeClient.js'
import { createPgSitesRepo } from './repo.js'
import { SitesService } from './service.js'
import { createPgSitesOverhaulRepo } from './siteOverhaulRepo.js'
import type { SiteVisitorAiPort } from './siteOverhaulTypes.js'
import { SiteThumbnailService } from './siteThumbnailService.js'

export interface CreateSitesOptions {
  visitorAiPort?: SiteVisitorAiPort
  enableCronLoop?: boolean
  cronIntervalMs?: number
}

export function startSiteCronScheduler(
  sitesService: SitesService,
  opts?: { intervalMs?: number },
): { stop: () => Promise<void> } {
  return sitesService.startCronScheduler(opts?.intervalMs)
}

export function wrapAppendCostCreditsWithSiteReferral<
  T extends (requestId: string, rawUserId: string, costCredits: string, sessionId?: string | null, ...rest: never[]) => unknown,
>(sitesService: SitesService, appendFn: T): T {
  const wrapped = (
    requestId: string,
    rawUserId: string,
    costCredits: string,
    sessionId?: string | null,
    ...rest: never[]
  ) => {
    if (sitesService.enabled && !sessionId?.startsWith('site:')) {
      const bare = rawUserId.startsWith('c:') ? rawUserId.slice(2) : rawUserId
      const uidNum = Number(bare)
      if (Number.isSafeInteger(uidNum) && uidNum > 0) {
        void sitesService.recordReferredUserActivation(uidNum).catch(() => undefined)
      }
    }
    return appendFn(requestId, rawUserId, costCredits, sessionId, ...rest)
  }
  return wrapped as T
}

export function createSitesFromConfig(
  cfg: CommercialConfig,
  pool: Pool,
  opts: CreateSitesOptions = {},
): SitesService {
  const enabled = Boolean(cfg.OC_SITES_ENABLED && cfg.OC_SITES_EDGE_PUSH_URL && cfg.OC_SITES_EDGE_SECRET)
  const service = new SitesService({
    enabled,
    baseDomain: cfg.OC_SITES_BASE_DOMAIN,
    maxPerUser: cfg.OC_SITES_MAX_PER_USER,
    maxSiteBytes: cfg.OC_SITES_MAX_SITE_BYTES,
    edgeSecret: cfg.OC_SITES_EDGE_SECRET ?? undefined,
    repo: enabled ? createPgSitesRepo(pool) : undefined,
    overhaulRepo: enabled ? createPgSitesOverhaulRepo(pool) : undefined,
    visitorAiPort: opts.visitorAiPort,
    thumbnailService: enabled ? new SiteThumbnailService({ baseDomain: cfg.OC_SITES_BASE_DOMAIN }) : undefined,
    edge:
      enabled && cfg.OC_SITES_EDGE_PUSH_URL && cfg.OC_SITES_EDGE_SECRET
        ? createHttpSitesEdgeClient({
            baseUrl: cfg.OC_SITES_EDGE_PUSH_URL,
            secret: cfg.OC_SITES_EDGE_SECRET,
            maxSiteBytes: cfg.OC_SITES_MAX_SITE_BYTES,
          })
        : undefined,
  })
  if (enabled && opts.enableCronLoop === true) {
    service.startCronLoop(opts.cronIntervalMs)
  }
  return service
}
