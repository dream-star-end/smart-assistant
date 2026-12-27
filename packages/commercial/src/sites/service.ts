import { randomBytes } from 'node:crypto'
import { timingSafeBufEqual } from '../crypto/digest.js'
import { shouldStartDefaultSiteThumbnails } from '../configRegistry/siteRuntime.js'
import type { SitePayPublishHookInput } from '../site-pay/types.js'
import type { SiteDeploymentsListDto } from './edgeDeployments.js'
import { deriveSiteDbEnvKey } from './envCrypto.js'
import type { SitesRepo } from './repo.js'
import {
  assertSiteCanEdit,
  defaultResolveTxtWithTimeout,
  type PublishSiteInput,
  type SetSiteEnvVarInput,
  type SitesServiceConfig,
  type SitesSummaryResponse,
  sitesLog,
  type UpdateSiteInput,
} from './serviceHelpers.js'
import {
  listSiteDeploymentsWithDeps,
  rollbackSiteDeploymentWithDeps,
  type SiteRollbackResultDto,
} from './siteDeploymentsService.js'
import {
  deleteEnvVarWithDeps,
  deleteSiteWithDeps,
  listEnvVarsWithDeps,
  renameSiteWithDeps,
  setEnvVarWithDeps,
  type SiteMetadataDeps,
  updateSiteWithDeps,
  verifyCustomDomainWithDeps,
} from './siteMetadataService.js'
import type { SitesOverhaulRepo } from './siteOverhaulRepo.js'
import { SitesOverhaulService } from './siteOverhaulService.js'
import type {
  SiteAttributionSummary,
  SiteCronJobDto,
  SiteCronRunResult,
  SiteCronUpsertInput,
  SiteLogsLevelFilter,
  SiteProbeApiResult,
  SitePublicLookup,
  SiteReadOnlyDbQueryResult,
  SiteReferralTrackInput,
  SiteRuntimeLogEntry,
  SiteSsoTokenResponse,
  SitesEdgeClientExtended,
  SiteVisitorAiPort,
  SiteVisitorAiResult,
  SiteVisitorTokenClaims,
} from './siteOverhaulTypes.js'
import { publishSiteWithDeps, type SitePublishDeps } from './sitePublishService.js'
import { reconcilePendingSitesByUserWithDeps } from './siteReconcileService.js'
import {
  acceptInviteWithDeps,
  addCollaboratorByEmailWithDeps,
  createInviteWithDeps,
  createPreviewSessionWithDeps,
  getSharingStateWithDeps,
  leaveSiteWithDeps,
  previewInviteWithDeps,
  removeCollaboratorWithDeps,
  revokeInviteWithDeps,
  type SiteSharingDeps,
  updateCollaboratorRoleWithDeps,
} from './siteSharingService.js'
import { type SiteThumbnailCaptureTarget, SiteThumbnailService } from './siteThumbnailService.js'
import {
  DEFAULT_SITE_MAX_PER_USER,
  DEFAULT_SITE_MAX_TOTAL_BYTES,
  decodeSiteBundle,
  SITE_PREVIEW_BOOT_TTL_SEC,
  type SiteAccessRole,
  type SiteAnalyticsResponse,
  type SiteCollaboratorDto,
  type SiteCollaboratorRole,
  type SiteDbInspectResponse,
  type SiteDbQueryResponse,
  type SiteEnvVarDto,
  type SiteInviteDto,
  type SiteInvitePreviewDto,
  type SitePreviewSessionDto,
  type SiteThumbnailLookupResult,
  type SiteThumbnailRefreshDto,
  SitesError,
  signSitePreviewToken,
  toUserSiteDto,
  type UserSiteDto,
  type UserSiteRow,
  validateSiteSlug,
} from './types.js'

export type {
  PublishSiteInput,
  SetSiteEnvVarInput,
  SitesServiceConfig,
  SitesSummaryResponse,
  UpdateSiteInput,
}

export class SitesService {
  readonly enabled: boolean
  readonly baseDomain: string
  readonly maxPerUser: number
  readonly maxSiteBytes: number
  private readonly edgeSecret: string
  private readonly dbEnvKey: Buffer | null
  private readonly repo?: SitesRepo
  private readonly edge?: SitesEdgeClientExtended
  private readonly resolveTxt: (hostname: string) => Promise<string[][]>
  private readonly slugLocks = new Map<string, Promise<void>>()
  private readonly overhaulRepo?: SitesOverhaulRepo
  private readonly overhaul: SitesOverhaulService
  private readonly thumbnails?: SiteThumbnailService
  private sitePayBeforePublishHook?: (input: {
    siteId: string
    slug: string
    contentSha256: string
    serverApiSha256: string
    edgeRevision: number
  }) => Promise<void>
  private sitePayPublishHook?: (input: SitePayPublishHookInput) => Promise<void>
  private sitePayDeleteGuard?: (siteId: string) => Promise<void>

  constructor(cfg: SitesServiceConfig) {
    this.enabled = cfg.enabled
    this.baseDomain = cfg.baseDomain
    this.maxPerUser = cfg.maxPerUser ?? DEFAULT_SITE_MAX_PER_USER
    this.maxSiteBytes = cfg.maxSiteBytes ?? DEFAULT_SITE_MAX_TOTAL_BYTES
    this.edgeSecret = cfg.edgeSecret ?? ''
    this.dbEnvKey = this.edgeSecret ? deriveSiteDbEnvKey(this.edgeSecret) : null
    this.repo = cfg.repo
    this.edge = cfg.edge
    this.overhaulRepo = cfg.overhaulRepo
    this.resolveTxt = cfg.resolveTxt ?? defaultResolveTxtWithTimeout
    const startDefaultThumbnails = shouldStartDefaultSiteThumbnails()
    this.thumbnails =
      cfg.thumbnailService !== undefined
        ? (cfg.thumbnailService ?? undefined)
        : startDefaultThumbnails
          ? new SiteThumbnailService({ baseDomain: this.baseDomain })
          : undefined
    this.overhaul = new SitesOverhaulService({
      baseDomain: this.baseDomain,
      getSecret: () => this.edgeSecret,
      requireReady: () => this.requireReady(),
      reconcileUser: (uid) => this.reconcilePendingByUser(uid),
      overhaulRepo: cfg.overhaulRepo,
      visitorAiPort: cfg.visitorAiPort,
      visitorAiUserPerMin: cfg.visitorAiUserPerMin,
      visitorAiSitePerMin: cfg.visitorAiSitePerMin,
      allowLoopbackRedirect: cfg.allowLoopbackRedirect,
    })
  }

  setSitePayBeforePublishHook(
    hook:
      | ((input: {
          siteId: string
          slug: string
          contentSha256: string
          serverApiSha256: string
          edgeRevision: number
        }) => Promise<void>)
      | undefined,
  ): void {
    this.sitePayBeforePublishHook = hook
  }

  setSitePayPublishHook(
    hook: ((input: SitePayPublishHookInput) => Promise<void>) | undefined,
  ): void {
    this.sitePayPublishHook = hook
  }

  setSitePayDeleteGuard(guard: ((siteId: string) => Promise<void>) | undefined): void {
    this.sitePayDeleteGuard = guard
  }

  verifyEdgeSecret(provided: string): boolean {
    if (!this.edgeSecret || !provided) return false
    const a = Buffer.from(this.edgeSecret, 'utf8')
    const b = Buffer.from(provided, 'utf8')
    if (a.length !== b.length) return false
    return timingSafeBufEqual(a, b)
  }

  private triggerSitePayPublishHook(input: SitePayPublishHookInput): void {
    const hook = this.sitePayPublishHook
    if (!hook) return
    void hook(input).catch((err) => {
      sitesLog.warn('site_pay_publish_hook_failed', {
        siteId: input.siteId,
        slug: input.slug,
        edgeRevision: input.edgeRevision,
        err: err instanceof Error ? err.message : String(err),
      })
    })
  }

  private async withSlugLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.slugLocks.get(slug) ?? Promise.resolve()
    let release!: () => void
    const cur = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(
      () => cur,
      () => cur,
    )
    this.slugLocks.set(slug, tail)
    try {
      await prev
    } catch (err) {
      sitesLog.warn('slug_lock_prev_rejected', {
        slug,
        err: err instanceof Error ? err.message : String(err),
      })
    }
    try {
      return await fn()
    } finally {
      release()
      if (this.slugLocks.get(slug) === tail) {
        this.slugLocks.delete(slug)
      }
    }
  }

  private async withTwoSlugLocks<T>(slugA: string, slugB: string, fn: () => Promise<T>): Promise<T> {
    if (slugA === slugB) return this.withSlugLock(slugA, fn)
    const [first, second] = slugA < slugB ? [slugA, slugB] : [slugB, slugA]
    return this.withSlugLock(first, () => this.withSlugLock(second, fn))
  }

  private requireReady(): { repo: SitesRepo; edge: SitesEdgeClientExtended } {
    if (!this.enabled || !this.repo || !this.edge) {
      throw new SitesError('SITES_DISABLED', '持久化站点托管功能尚未开启', 503)
    }
    return { repo: this.repo, edge: this.edge }
  }

  private requireEnvSecrets(): { edgeSecret: string; dbEnvKey: Buffer } {
    if (!this.edgeSecret || !this.dbEnvKey) {
      throw new SitesError('INTERNAL', '未配置站点环境变量加密密钥', 500)
    }
    return { edgeSecret: this.edgeSecret, dbEnvKey: this.dbEnvKey }
  }

  private async reconcilePendingByUser(userId: number): Promise<void> {
    await reconcilePendingSitesByUserWithDeps(
      {
        enabled: this.enabled,
        repo: this.repo,
        edge: this.edge,
        requireEnvSecrets: () => this.requireEnvSecrets(),
        withSlugLock: (slug, fn) => this.withSlugLock(slug, fn),
        withTwoSlugLocks: (a, b, fn) => this.withTwoSlugLocks(a, b, fn),
      },
      userId,
    )
  }

  private getPublishDeps(): SitePublishDeps {
    return {
      baseDomain: this.baseDomain,
      maxPerUser: this.maxPerUser,
      maxSiteBytes: this.maxSiteBytes,
      overhaulRepo: this.overhaulRepo,
      requireReady: () => this.requireReady(),
      requireEnvSecrets: () => this.requireEnvSecrets(),
      reconcilePendingByUser: (uid) => this.reconcilePendingByUser(uid),
      withSlugLock: (slug, fn) => this.withSlugLock(slug, fn),
      getSitePayBeforePublishHook: () => this.sitePayBeforePublishHook,
      triggerSitePayPublishHook: (input) => this.triggerSitePayPublishHook(input),
      recordReferredUserActivation: (uid) => this.overhaul.recordReferredUserActivation(uid),
      scheduleThumbnailCapture: (row) => this.scheduleThumbnailCapture(row),
    }
  }

  private getMetadataDeps(): SiteMetadataDeps {
    return {
      baseDomain: this.baseDomain,
      resolveTxt: this.resolveTxt,
      requireReady: () => this.requireReady(),
      requireEnvSecrets: () => this.requireEnvSecrets(),
      reconcilePendingByUser: (uid) => this.reconcilePendingByUser(uid),
      withSlugLock: (slug, fn) => this.withSlugLock(slug, fn),
      withTwoSlugLocks: (a, b, fn) => this.withTwoSlugLocks(a, b, fn),
      getSite: (uid, slug) => this.getSite(uid, slug),
      scheduleThumbnailCapture: (row) => this.scheduleThumbnailCapture(row),
      deleteSiteThumbnail: async (siteId) => {
        if (this.thumbnails) await this.thumbnails.deleteThumbnail(siteId)
      },
      getSitePayDeleteGuard: () => this.sitePayDeleteGuard,
    }
  }

  private getSharingDeps(): SiteSharingDeps {
    return {
      baseDomain: this.baseDomain,
      requireReady: () => this.requireReady(),
      requireEnvSecrets: () => this.requireEnvSecrets(),
      reconcilePendingByUser: (uid) => this.reconcilePendingByUser(uid),
      withSlugLock: (slug, fn) => this.withSlugLock(slug, fn),
    }
  }

  async listSummary(userId: number): Promise<SitesSummaryResponse> {
    if (!this.enabled || !this.repo) {
      return {
        enabled: false,
        baseDomain: this.baseDomain,
        maxPerUser: this.maxPerUser,
        maxSiteBytes: this.maxSiteBytes,
        sites: [],
      }
    }
    await this.reconcilePendingByUser(userId)
    const rows = await this.repo.listByUser(userId)
    const sites = await Promise.all(
      rows.map((r) => this.attachThumbnailMeta(toUserSiteDto(r, this.baseDomain))),
    )
    return {
      enabled: true,
      baseDomain: this.baseDomain,
      maxPerUser: this.maxPerUser,
      maxSiteBytes: this.maxSiteBytes,
      sites,
    }
  }

  async getSite(userId: number, rawSlug: string): Promise<UserSiteDto> {
    const { repo } = this.requireReady()
    const slug = validateSiteSlug(rawSlug)
    await this.reconcilePendingByUser(userId)
    const row = await repo.getByUserAndSlug(userId, slug)
    if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
    return await this.attachThumbnailMeta(toUserSiteDto(row, this.baseDomain))
  }

  publishSite(userId: number, input: PublishSiteInput): Promise<UserSiteDto> {
    return publishSiteWithDeps(this.getPublishDeps(), userId, input)
  }

  updateSite(userId: number, rawSlug: string, patch: UpdateSiteInput): Promise<UserSiteDto> {
    return updateSiteWithDeps(this.getMetadataDeps(), userId, rawSlug, patch)
  }

  verifyCustomDomain(userId: number, rawSlug: string): Promise<UserSiteDto> {
    return verifyCustomDomainWithDeps(this.getMetadataDeps(), userId, rawSlug)
  }

  renameSite(userId: number, rawOldSlug: string, rawNewSlug: string): Promise<UserSiteDto> {
    return renameSiteWithDeps(this.getMetadataDeps(), userId, rawOldSlug, rawNewSlug)
  }

  listEnvVars(userId: number, rawSlug: string): Promise<SiteEnvVarDto[]> {
    return listEnvVarsWithDeps(this.getMetadataDeps(), userId, rawSlug)
  }

  setEnvVar(
    userId: number,
    rawSlug: string,
    input: SetSiteEnvVarInput,
  ): Promise<{ envVar: SiteEnvVarDto; envVars: SiteEnvVarDto[] }> {
    return setEnvVarWithDeps(this.getMetadataDeps(), userId, rawSlug, input)
  }

  deleteEnvVar(userId: number, rawSlug: string, rawKey: string): Promise<SiteEnvVarDto[]> {
    return deleteEnvVarWithDeps(this.getMetadataDeps(), userId, rawSlug, rawKey)
  }

  async getAnalytics(
    userId: number,
    rawSlug: string,
    days = 30,
  ): Promise<SiteAnalyticsResponse> {
    const { repo, edge } = this.requireReady()
    const slug = validateSiteSlug(rawSlug)
    await this.reconcilePendingByUser(userId)
    const row = await repo.getByUserAndSlug(userId, slug)
    if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
    const analytics = await edge.getAnalytics({
      slug: row.slug,
      siteId: row.id,
      expectedRevision: row.edgeRevision,
      days,
    })
    const attribution = await this.overhaul.getAttributionForSiteId(row.id, days)
    return { ...analytics, attribution }
  }

  get allowLoopbackRedirect(): boolean { return this.overhaul.allowLoopbackRedirect }
  setVisitorAiPort(port: SiteVisitorAiPort | undefined): void { this.overhaul.setVisitorAiPort(port) }
  getSiteLogs(userId: number, slug: string, opts?: { limit?: number; level?: SiteLogsLevelFilter }): Promise<SiteRuntimeLogEntry[]> { return this.overhaul.getSiteLogs(userId, slug, opts) }
  queryDbReadOnly(userId: number, slug: string, input: { sql: string; limit?: number }): Promise<SiteReadOnlyDbQueryResult> { return this.overhaul.queryDbReadOnly(userId, slug, input) }
  downloadDbBackup(userId: number, slug: string): Promise<{ slug: string; filename: string; buffer: Buffer }> { return this.overhaul.downloadDbBackup(userId, slug) }
  assertCanRestoreDbBackup(userId: number, slug: string): Promise<void> { return this.overhaul.assertCanRestoreDbBackup(userId, slug) }
  restoreDbBackup(userId: number, slug: string, buffer: Buffer) { return this.overhaul.restoreDbBackup(userId, slug, buffer) }
  probeSiteApi(userId: number, slug: string): Promise<SiteProbeApiResult> { return this.overhaul.probeSiteApi(userId, slug) }
  listCronJobs(userId: number, slug: string): Promise<SiteCronJobDto[]> { return this.overhaul.listCronJobs(userId, slug) }
  upsertCronJob(userId: number, slug: string, input: SiteCronUpsertInput): Promise<{ job: SiteCronJobDto; jobs: SiteCronJobDto[] }> { return this.overhaul.upsertCronJob(userId, slug, input) }
  deleteCronJob(userId: number, slug: string, jobId: string): Promise<{ ok: true; jobs: SiteCronJobDto[] }> { return this.overhaul.deleteCronJob(userId, slug, jobId) }
  runCronJobNow(userId: number, slug: string, jobId: string): Promise<{ run: SiteCronRunResult; job: SiteCronJobDto }> { return this.overhaul.runCronJobNow(userId, slug, jobId) }
  runDueCronTick(now?: Date, opts?: { fromScheduler?: boolean }): Promise<number> { return this.overhaul.runDueCronTick(now, opts) }
  startCronScheduler(intervalMs?: number): { stop: () => Promise<void> } { return this.overhaul.startCronScheduler(intervalMs) }
  startCronLoop(intervalMs?: number): () => void { return this.overhaul.startCronLoop(intervalMs) }
  stopCronLoop(): void { this.overhaul.stopCronLoop() }
  stopCronLoopAndDrain(): Promise<void> { return this.overhaul.stopCronLoopAndDrain() }
  trackReferral(input: SiteReferralTrackInput): Promise<{ ok: true; recorded: boolean }> { return this.overhaul.trackReferral(input) }
  recordReferredUserActivation(userId: number): Promise<boolean> { return this.overhaul.recordReferredUserActivation(userId) }
  getAttribution(userId: number, slug: string, days = 30): Promise<SiteAttributionSummary> { return this.overhaul.getAttribution(userId, slug, days) }
  lookupPublicSite(slug: string): Promise<SitePublicLookup | null> { return this.overhaul.lookupPublicSite(slug) }
  prevalidateSsoAuthorize(args: Parameters<SitesOverhaulService['prevalidateSsoAuthorize']>[0]) { return this.overhaul.prevalidateSsoAuthorize(args) }
  authorizeSso(args: Parameters<SitesOverhaulService['authorizeSso']>[0]) { return this.overhaul.authorizeSso(args) }
  exchangeSsoCode(args: { code: string; origin?: string; codeVerifier?: string; nowSec?: number }): Promise<SiteSsoTokenResponse & { allowedOrigin: string; slug: string }> { return this.overhaul.exchangeSsoCode(args) }
  verifyVisitorToken(slug: string, token: string | undefined, nowSec?: number): SiteVisitorTokenClaims | null { return this.overhaul.verifyVisitorToken(slug, token, nowSec) }
  assertValidSiteOriginForSlug(slug: string, origin: string | undefined): Promise<{ site: SitePublicLookup; allowedOrigin: string }> { return this.overhaul.assertValidSiteOriginForSlug(slug, origin) }
  invokeVisitorAi(args: { slug: string; origin: string | undefined; visitorToken: string | undefined; body: Record<string, unknown>; verifyActiveUser: (userId: number) => Promise<boolean>; signal?: AbortSignal }): Promise<{ result: SiteVisitorAiResult; allowedOrigin: string }> { return this.overhaul.invokeVisitorAi(args) }

  async inspectDb(
    userId: number,
    rawSlug: string,
    opts?: { table?: string; limit?: number },
  ): Promise<SiteDbInspectResponse> {
    const { repo, edge } = this.requireReady()
    const slug = validateSiteSlug(rawSlug)
    await this.reconcilePendingByUser(userId)
    const row = await repo.getByUserAndSlug(userId, slug)
    if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
    return edge.inspectDb({
      slug: row.slug,
      siteId: row.id,
      expectedRevision: row.edgeRevision,
      table: opts?.table,
      limit: opts?.limit,
    })
  }

  async executeDbSql(
    userId: number,
    rawSlug: string,
    input: { sql: string; params?: unknown[] },
  ): Promise<SiteDbQueryResponse> {
    const { repo, edge } = this.requireReady()
    const slug = validateSiteSlug(rawSlug)
    await this.reconcilePendingByUser(userId)
    const row = await repo.getByUserAndSlug(userId, slug)
    if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
    assertSiteCanEdit(row, '执行数据库 SQL')
    return edge.executeDbSql({
      slug: row.slug,
      siteId: row.id,
      expectedRevision: row.edgeRevision,
      sql: input.sql,
      params: input.params,
    })
  }

  async pullSiteBundle(
    userId: number,
    rawSlug: string,
  ): Promise<{ site: UserSiteDto; gzippedBundle: Buffer }> {
    const { repo, edge } = this.requireReady()
    if (!edge.pullBundle) {
      throw new SitesError('EDGE_UNAVAILABLE', '当前边缘节点不支持拉取站点包', 501)
    }
    const slug = validateSiteSlug(rawSlug)
    await this.reconcilePendingByUser(userId)
    const row = await repo.getByUserAndSlug(userId, slug)
    if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
    assertSiteCanEdit(row, '拉取站点代码')
    const gzippedBundle = await edge.pullBundle({
      slug: row.slug,
      siteId: row.id,
      expectedRevision: row.edgeRevision,
    })
    decodeSiteBundle(gzippedBundle, this.maxSiteBytes)
    return { site: toUserSiteDto(row, this.baseDomain), gzippedBundle }
  }

  createPreviewSession(
    userId: number,
    rawSlug: string,
    parentOriginRaw: string,
  ): Promise<SitePreviewSessionDto> {
    return createPreviewSessionWithDeps(this.getSharingDeps(), userId, rawSlug, parentOriginRaw)
  }

  private async attachThumbnailMeta(dto: UserSiteDto): Promise<UserSiteDto> {
    if (!this.thumbnails) return dto
    const meta = await this.thumbnails.readThumbnailMeta(dto.id)
    return {
      ...dto,
      hasThumbnail: Boolean(meta),
      thumbnailUpdatedAt: meta?.capturedAt ?? null,
    }
  }

  private buildThumbnailCaptureTarget(row: UserSiteRow): SiteThumbnailCaptureTarget {
    const siteOrigin = `https://${row.slug}.${this.baseDomain}`
    let targetUrl = `${siteOrigin}/`
    if (this.edgeSecret) {
      const nowSec = Math.floor(Date.now() / 1000)
      const bootCode = signSitePreviewToken({
        secret: this.edgeSecret,
        kind: 'boot',
        siteId: row.id,
        slug: row.slug,
        parentOrigin: siteOrigin,
        aclVersion: Math.max(1, row.previewAclVersion ?? 1, row.previewAclTargetVersion ?? 1),
        nonce: randomBytes(16).toString('hex'),
        expSec: nowSec + SITE_PREVIEW_BOOT_TTL_SEC,
      })
      targetUrl = `${siteOrigin}/__oc_site_preview_bootstrap?code=${encodeURIComponent(bootCode)}`
    } else if (row.customDomain && row.customDomainVerified) {
      targetUrl = `https://${row.customDomain}/`
    }
    return {
      siteId: row.id,
      slug: row.slug,
      revision: row.edgeRevision,
      targetUrl,
      customDomain: row.customDomain,
      customDomainVerified: row.customDomainVerified,
    }
  }

  private scheduleThumbnailCapture(row: UserSiteRow, opts?: { force?: boolean }): void {
    if (!this.thumbnails || row.visibility === 'disabled') return
    try {
      this.thumbnails.enqueueBackground(this.buildThumbnailCaptureTarget(row), opts)
    } catch (err) {
      sitesLog.warn('failed to enqueue site thumbnail capture', {
        siteId: row.id,
        slug: row.slug,
        err: err instanceof Error ? err.message : String(err),
      })
    }
  }

  async getSiteThumbnail(userId: number, rawSlug: string): Promise<SiteThumbnailLookupResult> {
    const { repo } = this.requireReady()
    const slug = validateSiteSlug(rawSlug)
    await this.reconcilePendingByUser(userId)
    const row = await repo.getByUserAndSlug(userId, slug)
    if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
    if (!this.thumbnails) {
      return { status: 'unavailable' }
    }
    const cached = await this.thumbnails.readThumbnail(row.id)
    if (cached) {
      const revalidating = cached.meta.revision < row.edgeRevision && row.visibility !== 'disabled'
      if (revalidating) {
        this.scheduleThumbnailCapture(row)
      }
      return {
        status: 'ready',
        buffer: cached.buffer,
        contentType: 'image/webp',
        etag: `"${cached.meta.sha256}"`,
        meta: cached.meta,
        ...(revalidating ? { revalidating: true } : {}),
      }
    }
    if (row.visibility === 'disabled') {
      return { status: 'unavailable' }
    }
    this.scheduleThumbnailCapture(row)
    return { status: 'pending', revision: row.edgeRevision }
  }

  async refreshSiteThumbnail(
    userId: number,
    rawSlug: string,
    opts?: { timeoutMs?: number },
  ): Promise<SiteThumbnailRefreshDto> {
    const { repo } = this.requireReady()
    const slug = validateSiteSlug(rawSlug)
    await this.reconcilePendingByUser(userId)
    const row = await repo.getByUserAndSlug(userId, slug)
    if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
    assertSiteCanEdit(row, '刷新站点封面')
    if (row.visibility === 'disabled') {
      throw new SitesError('SITE_DISABLED', '已下线站点无法刷新封面，请先恢复上线', 409)
    }
    if (!this.thumbnails) {
      throw new SitesError('THUMBNAIL_BROWSER_UNAVAILABLE', '站点封面截图服务暂不可用', 503)
    }
    const meta = await this.thumbnails.capture(this.buildThumbnailCaptureTarget(row), {
      force: true,
      timeoutMs: opts?.timeoutMs ?? 15_000,
    })
    return {
      ok: true,
      capturedAt: meta.capturedAt,
      revision: meta.revision,
      sha256: meta.sha256,
    }
  }

  getSharingState(
    userId: number,
    rawSlug: string,
  ): Promise<{
    site: UserSiteDto
    collaborators: SiteCollaboratorDto[]
    invites: SiteInviteDto[]
  }> {
    return getSharingStateWithDeps(this.getSharingDeps(), userId, rawSlug)
  }

  addCollaboratorByEmail(
    userId: number,
    rawSlug: string,
    input: { email: string; role?: SiteCollaboratorRole },
  ): Promise<{ collaborator: SiteCollaboratorDto; collaborators: SiteCollaboratorDto[] }> {
    return addCollaboratorByEmailWithDeps(this.getSharingDeps(), userId, rawSlug, input)
  }

  updateCollaboratorRole(
    userId: number,
    rawSlug: string,
    targetUserId: number,
    rawRole: SiteCollaboratorRole,
  ): Promise<{ collaborator: SiteCollaboratorDto; collaborators: SiteCollaboratorDto[] }> {
    return updateCollaboratorRoleWithDeps(
      this.getSharingDeps(),
      userId,
      rawSlug,
      targetUserId,
      rawRole,
    )
  }

  removeCollaborator(
    userId: number,
    rawSlug: string,
    targetUserId: number,
  ): Promise<{ ok: true; collaborators: SiteCollaboratorDto[] }> {
    return removeCollaboratorWithDeps(this.getSharingDeps(), userId, rawSlug, targetUserId)
  }

  leaveSite(userId: number, rawSlug: string): Promise<{ ok: true; slug: string }> {
    return leaveSiteWithDeps(this.getSharingDeps(), userId, rawSlug)
  }

  createInvite(
    userId: number,
    rawSlug: string,
    input: {
      role?: SiteCollaboratorRole
      expiresInHours?: number | null
      maxUses?: number | null
    },
  ): Promise<{ invite: SiteInviteDto; token: string; invites: SiteInviteDto[] }> {
    return createInviteWithDeps(this.getSharingDeps(), userId, rawSlug, input)
  }

  revokeInvite(
    userId: number,
    rawSlug: string,
    inviteId: string,
  ): Promise<{ ok: true; invites: SiteInviteDto[] }> {
    return revokeInviteWithDeps(this.getSharingDeps(), userId, rawSlug, inviteId)
  }

  previewInvite(userId: number, rawToken: string): Promise<SiteInvitePreviewDto> {
    return previewInviteWithDeps(this.getSharingDeps(), userId, rawToken)
  }

  acceptInvite(
    userId: number,
    rawToken: string,
  ): Promise<{ site: UserSiteDto; role: SiteAccessRole; alreadyMember: boolean }> {
    return acceptInviteWithDeps(this.getSharingDeps(), userId, rawToken)
  }

  private getDeploymentsDeps() {
    return {
      requireReady: () => this.requireReady(),
      reconcilePendingByUser: (uid: number) => this.reconcilePendingByUser(uid),
      assertCanEdit: (row: UserSiteRow, label: string) => assertSiteCanEdit(row, label),
      publishRollbackBundle: (uid: number, args: Parameters<typeof this.publishSite>[1]) =>
        this.publishSite(uid, args),
    }
  }

  listDeployments(userId: number, rawSlug: string): Promise<SiteDeploymentsListDto> {
    return listSiteDeploymentsWithDeps(this.getDeploymentsDeps(), userId, rawSlug)
  }

  rollbackDeployment(
    userId: number,
    rawSlug: string,
    input: { targetRevision: number; expectedRevision?: number },
  ): Promise<SiteRollbackResultDto> {
    return rollbackSiteDeploymentWithDeps(this.getDeploymentsDeps(), userId, rawSlug, input)
  }

  deleteSite(userId: number, rawSlug: string): Promise<{ ok: true; slug: string }> {
    return deleteSiteWithDeps(this.getMetadataDeps(), userId, rawSlug)
  }
}
