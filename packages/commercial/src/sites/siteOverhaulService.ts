import { randomBytes } from 'node:crypto'
import { NONCE_BYTES, TAG_BYTES, decrypt, encrypt } from '../crypto/aead.js'
import { sha256HexUtf8, timingSafeHexEqual } from '../crypto/digest.js'
import { rootLogger } from '../logging/logger.js'
import { assertValidSqliteBackupBuffer } from './edgeDbRestore.js'
import { redactLogMessage } from './edgeLogsRing.js'
import type { SiteDbRestoreResult } from './edgeSharedTypes.js'
import type { SitesRepo } from './repo.js'
import type { SitesOverhaulRepo } from './siteOverhaulRepo.js'
import {
  SITE_DB_READONLY_DEFAULT_LIMIT, SITE_DB_READONLY_MAX_LIMIT, SITE_LOGS_DEFAULT_LIMIT,
  SITE_LOGS_MAX_LIMIT, SITE_MAX_CRON_JOBS_PER_SITE, SITE_SSO_CODE_TTL_SEC,
  SITE_VISITOR_TOKEN_PREFIX, SITE_VISITOR_TOKEN_TTL_SEC,
  type SiteAttributionSummary, type SiteCronJobDto, type SiteCronRunResult,
  type SiteCronUpsertInput, type SiteLogsLevelFilter, type SiteProbeApiResult,
  type SitePublicLookup, type SiteReadOnlyDbQueryResult, type SiteReferralTrackInput,
  type SiteRuntimeLogEntry, type SiteSsoScope, type SiteSsoTokenResponse, type SiteVisitorAiPort,
  type SiteVisitorAiResult, type SiteVisitorTokenClaims, type SitesEdgeClientExtended,
  type StoredSiteCronJobRow, assertReadOnlySiteSql, computeNextCronRunAt, createSiteOverhaulError,
  isAllowedSiteOrigin, normalizeCronJobName, normalizeReferralSlot, normalizeStoredSsoScopes,
  parseCronExpression, parseReferralEventType, parseSiteSsoScopes, parseVisitorAiParams,
  toSiteCronJobDto, validateCronPath, validateSiteSsoPkceChallenge, validateSiteSsoPkceVerifier,
  validateSiteSsoRedirectUri, validateSiteSsoState,
} from './siteOverhaulTypes.js'
import { SitesError, type UserSiteRow, siteHmacSha256Hex, validateSiteSlug } from './types.js'

const overhaulLog = rootLogger.child({ module: 'sites.overhaul' })
export const DEFAULT_AI_USER_RPM = 40
export const DEFAULT_AI_SITE_RPM = 600
const AI_RATE_WINDOW_MS = 60_000
const SSO_CODE_AEAD_TAG = 'oc-site-sso-code-aead-v2'
const VISITOR_TOKEN_AEAD_TAG = 'oc-site-visitor-tok-aead-v2'

interface SlidingRateBucket {
  timestamps: number[]
}

export interface SitesOverhaulServiceDeps {
  baseDomain: string
  getSecret: () => string
  requireReady: () => { repo: SitesRepo; edge: SitesEdgeClientExtended }
  reconcileUser: (userId: number) => Promise<void>
  overhaulRepo?: SitesOverhaulRepo
  visitorAiPort?: SiteVisitorAiPort
  visitorAiUserPerMin?: number
  visitorAiSitePerMin?: number
  allowLoopbackRedirect?: boolean
}

interface SsoCodePayload {
  v: 2
  kind: 'code'
  siteId: string
  slug: string
  userId: number
  sub: string
  displayName: string
  redirectOrigin: string
  codeChallenge: string
  scopes?: SiteSsoScope[]
  nonce: string
  expSec: number
}

interface VisitorTokenPayload {
  v: 2
  kind: 'vtok'
  siteId: string
  slug: string
  userId: number
  sub: string
  displayName: string
  scopes?: SiteSsoScope[]
  expSec: number
}

function isValidSsoCodePayload(p: SsoCodePayload | null, nowSec: number): p is SsoCodePayload {
  return Boolean(
    p && p.v === 2 && p.kind === 'code' && p.siteId && p.slug &&
    typeof p.codeChallenge === 'string' && p.codeChallenge.length >= 43 &&
    Number.isSafeInteger(p.userId) && p.userId > 0 && p.nonce && p.expSec > nowSec,
  )
}

function isValidVisitorTokenPayload(
  p: VisitorTokenPayload | null,
  expectedSlug: string,
  nowSec: number,
): p is VisitorTokenPayload {
  return Boolean(
    p && p.v === 2 && p.kind === 'vtok' && p.slug === expectedSlug && p.siteId &&
    Number.isSafeInteger(p.userId) && p.userId > 0 &&
    typeof p.sub === 'string' && p.sub.startsWith('clv_') && p.expSec > nowSec,
  )
}

function assertMemberCanEdit(row: UserSiteRow, actionLabel: string): void {
  const role = row.accessRole ?? 'owner'
  if (role !== 'owner' && role !== 'editor') {
    throw new SitesError('FORBIDDEN', `仅站点所有者或协作者可${actionLabel}`, 403)
  }
}

function deriveOpaqueKey(secret: string, domainTag: string): Buffer {
  return Buffer.from(siteHmacSha256Hex(secret, domainTag), 'hex')
}

function sealOpaqueEnvelope(secret: string, domainTag: string, payload: object): string {
  const key = deriveOpaqueKey(secret, domainTag)
  const aad = Buffer.from(domainTag, 'utf8')
  const { ciphertext, nonce } = encrypt(JSON.stringify(payload), key, aad)
  return Buffer.concat([nonce, ciphertext]).toString('base64url')
}

function unsealOpaqueEnvelope<T>(secret: string, domainTag: string, opaque: string): T | null {
  if (typeof opaque !== 'string' || !/^[A-Za-z0-9_-]{40,4096}$/.test(opaque)) return null
  const raw = Buffer.from(opaque, 'base64url')
  if (raw.length < NONCE_BYTES + TAG_BYTES) return null
  const nonce = raw.subarray(0, NONCE_BYTES)
  const ciphertext = raw.subarray(NONCE_BYTES)
  try {
    const key = deriveOpaqueKey(secret, domainTag)
    const aad = Buffer.from(domainTag, 'utf8')
    return JSON.parse(decrypt(ciphertext, nonce, key, aad)) as T
  } catch {
    return null
  }
}

function matchesPkceS256(verifier: string, challenge: string): boolean {
  const digestB64Url = Buffer.from(sha256HexUtf8(verifier), 'hex').toString('base64url')
  return timingSafeHexEqual(sha256HexUtf8(digestB64Url), sha256HexUtf8(challenge))
}

export class SitesOverhaulService {
  private readonly aiUserBuckets = new Map<string, SlidingRateBucket>()
  private readonly aiSiteBuckets = new Map<string, SlidingRateBucket>()
  private visitorAiPort?: SiteVisitorAiPort
  private cronTimer: NodeJS.Timeout | null = null
  private cronTickInFlight = false
  private cronStopping = false
  private cronInFlightPromise: Promise<number> | null = null

  constructor(private readonly deps: SitesOverhaulServiceDeps) {
    this.visitorAiPort = deps.visitorAiPort
  }

  setVisitorAiPort(port: SiteVisitorAiPort | undefined): void {
    this.visitorAiPort = port
  }

  get allowLoopbackRedirect(): boolean {
    return this.deps.allowLoopbackRedirect === true
  }

  private requireSecret(): string {
    const secret = this.deps.getSecret()
    if (!secret) throw new SitesError('INTERNAL', '未配置站点签名密钥', 500)
    return secret
  }

  private requireOverhaulRepo(): SitesOverhaulRepo {
    if (!this.deps.overhaulRepo) {
      throw new SitesError('INTERNAL', '当前存储层未启用站点扩展能力', 501)
    }
    return this.deps.overhaulRepo
  }

  private async loadSiteForMember(userId: number, rawSlug: string): Promise<UserSiteRow> {
    const { repo } = this.deps.requireReady()
    const slug = validateSiteSlug(rawSlug)
    await this.deps.reconcileUser(userId)
    const row = await repo.getByUserAndSlug(userId, slug)
    if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
    return row
  }

  async getSiteLogs(
    userId: number,
    rawSlug: string,
    opts?: { limit?: number; level?: SiteLogsLevelFilter },
  ): Promise<SiteRuntimeLogEntry[]> {
    const { edge } = this.deps.requireReady()
    if (!edge.getSiteLogs) {
      throw new SitesError('EDGE_UNAVAILABLE', '当前边缘节点不支持运行日志查询', 501)
    }
    const row = await this.loadSiteForMember(userId, rawSlug)
    const limit = Math.max(1, Math.min(SITE_LOGS_MAX_LIMIT, Math.trunc(opts?.limit ?? SITE_LOGS_DEFAULT_LIMIT)))
    const level: SiteLogsLevelFilter = opts?.level === 'error' ? 'error' : 'all'
    const res = await edge.getSiteLogs({
      slug: row.slug, siteId: row.id, expectedRevision: row.edgeRevision, limit, level,
    })
    const entries = Array.isArray(res?.logs) ? res.logs : []
    return entries.map((entry) => ({
      ...entry,
      ...(entry.path ? { path: redactLogMessage(entry.path) } : {}),
      message: redactLogMessage(entry.message),
    }))
  }

  async queryDbReadOnly(
    userId: number,
    rawSlug: string,
    input: { sql: string; limit?: number },
  ): Promise<SiteReadOnlyDbQueryResult> {
    const { edge } = this.deps.requireReady()
    const cleanedSql = assertReadOnlySiteSql(input.sql)
    const row = await this.loadSiteForMember(userId, rawSlug)
    const limit = Math.max(
      1,
      Math.min(SITE_DB_READONLY_MAX_LIMIT, Math.trunc(input.limit ?? SITE_DB_READONLY_DEFAULT_LIMIT)),
    )
    const startedAt = Date.now()
    const raw = await edge.executeDbSql({
      slug: row.slug, siteId: row.id, expectedRevision: row.edgeRevision,
      sql: cleanedSql, params: [], readOnly: true, limit,
    })
    const durationMs =
      typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs)
        ? Math.max(0, Math.round(raw.durationMs))
        : Math.max(0, Date.now() - startedAt)
    const allRows = Array.isArray(raw.rows) ? raw.rows : []
    const truncated = Boolean(raw.truncated) || allRows.length > limit
    const rows = allRows.length > limit ? allRows.slice(0, limit) : allRows
    return {
      columns: Array.isArray(raw.columns) ? raw.columns : [],
      rows,
      rowCount: rows.length,
      truncated,
      durationMs,
    }
  }

  async downloadDbBackup(
    userId: number,
    rawSlug: string,
  ): Promise<{ slug: string; filename: string; buffer: Buffer }> {
    const { edge } = this.deps.requireReady()
    if (!edge.downloadDbBackup) {
      throw new SitesError('EDGE_UNAVAILABLE', '当前边缘节点不支持数据库备份下载', 501)
    }
    const row = await this.loadSiteForMember(userId, rawSlug)
    assertMemberCanEdit(row, '下载数据库备份')
    const buffer = await edge.downloadDbBackup({
      slug: row.slug, siteId: row.id, expectedRevision: row.edgeRevision,
    })
    return { slug: row.slug, filename: `${row.slug}-backup.sqlite`, buffer }
  }

  async assertCanRestoreDbBackup(userId: number, rawSlug: string): Promise<void> {
    const { edge } = this.deps.requireReady()
    if (!edge.restoreSiteDb) {
      throw new SitesError('EDGE_UNAVAILABLE', '当前边缘节点不支持数据库备份恢复', 501)
    }
    const row = await this.loadSiteForMember(userId, rawSlug)
    assertMemberCanEdit(row, '恢复数据库备份')
  }

  async restoreDbBackup(
    userId: number,
    rawSlug: string,
    buffer: Buffer,
  ): Promise<SiteDbRestoreResult> {
    const { edge } = this.deps.requireReady()
    if (!edge.restoreSiteDb) {
      throw new SitesError('EDGE_UNAVAILABLE', '当前边缘节点不支持数据库备份恢复', 501)
    }
    const row = await this.loadSiteForMember(userId, rawSlug)
    assertMemberCanEdit(row, '恢复数据库备份')
    assertValidSqliteBackupBuffer(buffer)
    return edge.restoreSiteDb({
      slug: row.slug, siteId: row.id, expectedRevision: row.edgeRevision, buffer,
    })
  }

  async probeSiteApi(userId: number, rawSlug: string): Promise<SiteProbeApiResult> {
    const { edge } = this.deps.requireReady()
    const row = await this.loadSiteForMember(userId, rawSlug)
    let sandboxOk = true
    let healthError: string | undefined
    if (edge.probeHealthz || edge.getHealthz) {
      try {
        const probe = edge.probeHealthz
          ? await edge.probeHealthz({ probe: true })
          : await edge.getHealthz!({ probe: true })
        sandboxOk = Boolean(probe.ok && probe.sandboxOk)
        healthError = probe.error
      } catch (err) {
        return { ok: false, sandboxOk: false, message: err instanceof Error ? err.message : '边缘沙箱健康探针不可达' }
      }
    } else {
      sandboxOk = Boolean((await edge.getSiteStatus({ slug: row.slug, siteId: row.id })).exists)
    }
    if (!sandboxOk) return { ok: false, sandboxOk: false, message: healthError || '边缘沙箱探针失败' }
    if (row.hasServerApi && edge.invokeSiteCron) {
      try {
        const res = await edge.invokeSiteCron({
          slug: row.slug, siteId: row.id, path: '/api/health', jobId: 'publish-probe',
        })
        const ok = res.status < 500
        return {
          ok, sandboxOk: true, apiStatus: res.status,
          message: ok ? `服务端 API 沙箱探活正常 (HTTP ${res.status})` : `服务端 API 返回异常 (HTTP ${res.status})`,
        }
      } catch (err) {
        return { ok: false, sandboxOk: false, message: err instanceof Error ? err.message : '服务端 API 探活失败' }
      }
    }
    return { ok: true, sandboxOk: true, message: '边缘沙箱与静态站点状态正常' }
  }

  async listCronJobs(userId: number, rawSlug: string): Promise<SiteCronJobDto[]> {
    const oRepo = this.requireOverhaulRepo()
    const row = await this.loadSiteForMember(userId, rawSlug)
    return (await oRepo.listCronJobs(row.id)).map((j) => toSiteCronJobDto(j, row.slug))
  }

  async upsertCronJob(
    userId: number,
    rawSlug: string,
    input: SiteCronUpsertInput,
  ): Promise<{ job: SiteCronJobDto; jobs: SiteCronJobDto[] }> {
    const oRepo = this.requireOverhaulRepo()
    const row = await this.loadSiteForMember(userId, rawSlug)
    assertMemberCanEdit(row, '管理定时任务')
    const name = normalizeCronJobName(input.name)
    const parsedCron = parseCronExpression(input.cronExpr)
    const cronPath = validateCronPath(input.path)
    const enabled = input.enabled !== false
    const nextRunAt = enabled ? computeNextCronRunAt(parsedCron.normalized) : null
    const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim().slice(0, 64) : undefined
    const saved = await oRepo.upsertCronJob({
      ...(id ? { id } : {}),
      siteId: row.id, userId: row.userId, name, cronExpr: parsedCron.normalized,
      path: cronPath, enabled, nextRunAt, maxJobsPerSite: SITE_MAX_CRON_JOBS_PER_SITE,
    })
    const all = await oRepo.listCronJobs(row.id)
    return { job: toSiteCronJobDto(saved, row.slug), jobs: all.map((j) => toSiteCronJobDto(j, row.slug)) }
  }

  async deleteCronJob(
    userId: number,
    rawSlug: string,
    jobId: string,
  ): Promise<{ ok: true; jobs: SiteCronJobDto[] }> {
    const oRepo = this.requireOverhaulRepo()
    const row = await this.loadSiteForMember(userId, rawSlug)
    assertMemberCanEdit(row, '删除定时任务')
    if (!jobId || typeof jobId !== 'string' || jobId.length > 64) {
      throw new SitesError('INVALID_INPUT', '无效的定时任务 ID', 400)
    }
    await oRepo.deleteCronJob(row.id, jobId)
    return { ok: true, jobs: (await oRepo.listCronJobs(row.id)).map((j) => toSiteCronJobDto(j, row.slug)) }
  }

  async runCronJobNow(
    userId: number,
    rawSlug: string,
    jobId: string,
  ): Promise<{ run: SiteCronRunResult; job: SiteCronJobDto }> {
    const oRepo = this.requireOverhaulRepo()
    const { edge } = this.deps.requireReady()
    if (!edge.invokeSiteCron) {
      throw new SitesError('EDGE_UNAVAILABLE', '当前边缘节点不支持触发站点定时任务', 501)
    }
    const row = await this.loadSiteForMember(userId, rawSlug)
    assertMemberCanEdit(row, '手动触发定时任务')
    const existing = await oRepo.getCronJob(row.id, jobId)
    if (!existing) throw new SitesError('SITE_NOT_FOUND', '未找到对应的定时任务', 404)
    const { run, updated } = await this.executeCronJob(existing, row.slug, edge, oRepo)
    return { run, job: toSiteCronJobDto(updated ?? existing, row.slug) }
  }

  private async executeCronJob(
    job: StoredSiteCronJobRow,
    slug: string,
    edge: SitesEdgeClientExtended,
    oRepo: SitesOverhaulRepo,
  ): Promise<{ run: SiteCronRunResult; updated: StoredSiteCronJobRow | null }> {
    const startedAt = Date.now()
    const nextRunAt = job.enabled ? computeNextCronRunAt(job.cronExpr) : null
    const scheduleGuard = { expectedCronExpr: job.cronExpr, expectedNextRunAt: job.nextRunAt }
    try {
      const run = await edge.invokeSiteCron!({ slug, siteId: job.siteId, path: job.path, jobId: job.id })
      const lastError = run.status >= 400 ? `HTTP ${run.status}: ${run.bodyPreview.slice(0, 240)}` : null
      const updated = await oRepo.recordCronRunResult({
        jobId: job.id, status: run.status, durationMs: run.durationMs, error: lastError, nextRunAt, ...scheduleGuard,
      })
      return { run, updated }
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedAt)
      await oRepo
        .recordCronRunResult({
          jobId: job.id, status: 500, durationMs,
          error: err instanceof Error ? err.message : String(err), nextRunAt, ...scheduleGuard,
        })
        .catch(() => undefined)
      throw err
    }
  }

  async runDueCronTick(now = new Date(), opts?: { fromScheduler?: boolean }): Promise<number> {
    if (this.cronTickInFlight || (opts?.fromScheduler && this.cronStopping) || !this.deps.overhaulRepo) return 0
    let edge: SitesEdgeClientExtended
    try {
      edge = this.deps.requireReady().edge
    } catch {
      return 0
    }
    if (!edge.invokeSiteCron) return 0
    this.cronTickInFlight = true
    const runPromise = (async () => {
      try {
        let due: Array<StoredSiteCronJobRow & { slug: string }>
        try {
          due = await this.deps.overhaulRepo!.claimDueCronJobs(10, now)
        } catch (err) {
          overhaulLog.warn('site_cron_claim_failed', {
            err: err instanceof Error ? err.message : String(err),
          })
          return 0
        }
        if (due.length === 0) return 0
        const oRepo = this.deps.overhaulRepo!
        await Promise.allSettled(
          due.map((job) =>
            this.executeCronJob(job, job.slug, edge, oRepo).catch((err) => {
              overhaulLog.warn('site_cron_tick_job_failed', {
                jobId: job.id, slug: job.slug, err: err instanceof Error ? err.message : String(err),
              })
            }),
          ),
        )
        return due.length
      } finally {
        this.cronTickInFlight = false
        this.cronInFlightPromise = null
      }
    })()
    this.cronInFlightPromise = runPromise
    return runPromise
  }

  startCronScheduler(intervalMs = 30_000): { stop: () => Promise<void> } {
    this.cronStopping = false
    this.startCronLoop(intervalMs)
    return { stop: () => this.stopCronLoopAndDrain() }
  }

  startCronLoop(intervalMs = 30_000): () => void {
    this.cronStopping = false
    if (this.cronTimer) return () => this.stopCronLoop()
    const period = Math.max(1_000, Math.trunc(intervalMs))
    this.cronTimer = setInterval(() => {
      void this.runDueCronTick(new Date(), { fromScheduler: true }).catch((err) => {
        overhaulLog.warn('site_cron_tick_failed', {
          err: err instanceof Error ? err.message : String(err),
        })
      })
    }, period)
    this.cronTimer.unref()
    return () => this.stopCronLoop()
  }

  stopCronLoop(): void {
    this.cronStopping = true
    if (this.cronTimer) {
      clearInterval(this.cronTimer)
      this.cronTimer = null
    }
  }

  async stopCronLoopAndDrain(): Promise<void> {
    this.stopCronLoop()
    if (this.cronInFlightPromise) {
      await this.cronInFlightPromise.catch(() => undefined)
    }
  }

  async trackReferral(input: SiteReferralTrackInput): Promise<{ ok: true; recorded: boolean }> {
    const slug = validateSiteSlug(input.slug)
    const slot = normalizeReferralSlot(input.slot)
    const eventType = parseReferralEventType(input.eventType)
    const referredUserId =
      typeof input.referredUserId === 'number' &&
      Number.isSafeInteger(input.referredUserId) &&
      input.referredUserId > 0
        ? input.referredUserId
        : null
    if ((eventType === 'signup' || eventType === 'active') && referredUserId === null) {
      throw new SitesError('FORBIDDEN', '仅已登录活跃用户可上报注册或活跃转化事件', 401)
    }
    const oRepo = this.deps.overhaulRepo
    if (!oRepo) return { ok: true, recorded: false }
    const site = await oRepo.getPublicSiteBySlug(slug)
    if (!site) return { ok: true, recorded: false }
    const visitorKey =
      typeof input.visitorKey === 'string' && input.visitorKey.trim()
        ? input.visitorKey.trim().slice(0, 128)
        : null
    const recorded =
      eventType === 'active'
        ? await oRepo.recordReferredUserActivation(referredUserId!, site.id)
        : await oRepo.recordReferralEvent({
            siteId: site.id,
            slug: site.slug,
            slot,
            eventType,
            visitorKey,
            referredUserId: eventType === 'click' ? null : referredUserId,
          })
    return { ok: true, recorded }
  }

  async recordReferredUserActivation(userId: number): Promise<boolean> {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !this.deps.overhaulRepo) return false
    return this.deps.overhaulRepo.recordReferredUserActivation(userId)
  }

  async getAttribution(userId: number, rawSlug: string, days = 30): Promise<SiteAttributionSummary> {
    const row = await this.loadSiteForMember(userId, rawSlug)
    return this.getAttributionForSiteId(row.id, days)
  }

  async getAttributionForSiteId(siteId: string, days = 30): Promise<SiteAttributionSummary> {
    if (!this.deps.overhaulRepo) return { clicks: 0, signups: 0, activeUsers: 0, bySlot: [] }
    return this.deps.overhaulRepo.getSiteAttribution(siteId, days)
  }

  async lookupPublicSite(rawSlug: string): Promise<SitePublicLookup | null> {
    const slug = validateSiteSlug(rawSlug)
    return this.deps.overhaulRepo ? this.deps.overhaulRepo.getPublicSiteBySlug(slug) : null
  }

  deriveVisitorSub(siteId: string, userId: number): string {
    const secret = this.requireSecret()
    return `clv_${siteHmacSha256Hex(secret, `oc-site-sso-sub-v1:${siteId}:${userId}`).slice(0, 24)}`
  }

  async prevalidateSsoAuthorize(args: {
    slug: string
    redirectUri: string
    state: string
    codeChallenge?: string
    codeChallengeMethod?: string
    scope?: unknown
    allowLoopbackRedirect?: boolean
  }): Promise<{
    site: SitePublicLookup
    targetUrl: URL
    state: string
    codeChallenge: string
    scopes: SiteSsoScope[]
    requiresAiConsent: boolean
  }> {
    const slug = validateSiteSlug(args.slug)
    const state = validateSiteSsoState(args.state)
    const codeChallenge = validateSiteSsoPkceChallenge(args.codeChallenge, args.codeChallengeMethod)
    const scopes = parseSiteSsoScopes(args.scope)
    const oRepo = this.requireOverhaulRepo()
    const site = await oRepo.getPublicSiteBySlug(slug)
    if (!site || site.visibility === 'disabled') {
      throw new SitesError('SITE_NOT_FOUND', `未找到可用站点 "${slug}"`, 404)
    }
    const allowLoopback = args.allowLoopbackRedirect ?? this.allowLoopbackRedirect
    const targetUrl = validateSiteSsoRedirectUri(args.redirectUri, site, this.deps.baseDomain, {
      allowLoopbackRedirect: allowLoopback,
    })
    return { site, targetUrl, state, codeChallenge, scopes, requiresAiConsent: scopes.includes('ai') }
  }

  async authorizeSso(args: {
    userId: number
    slug: string
    redirectUri: string
    state: string
    codeChallenge?: string
    codeChallengeMethod?: string
    scope?: unknown
    aiConsentConfirmed?: boolean
    allowLoopbackRedirect?: boolean
    nowSec?: number
  }): Promise<{ redirectUrl: string; code: string; expiresAt: string }> {
    const secret = this.requireSecret()
    const oRepo = this.requireOverhaulRepo()
    const { site, targetUrl, state, codeChallenge, scopes, requiresAiConsent } = await this.prevalidateSsoAuthorize(args)
    if (requiresAiConsent && args.aiConsentConfirmed !== true) {
      throw createSiteOverhaulError(
        'CONSENT_REQUIRED',
        '该站点申请使用您的从简额度调用 AI 模型，需在主站明确点击确认授权',
        403,
      )
    }
    const profile = await oRepo.getActiveUserProfile(args.userId)
    if (!profile) throw new SitesError('FORBIDDEN', '当前用户账号不可用', 403)
    const displayName = (profile.displayName ?? '').trim().slice(0, 64) || '从简用户'
    const nowSec = args.nowSec ?? Math.floor(Date.now() / 1000)
    const expSec = nowSec + SITE_SSO_CODE_TTL_SEC
    const redirectOrigin = targetUrl.origin.toLowerCase()
    const payload: SsoCodePayload = {
      v: 2, kind: 'code', siteId: site.id, slug: site.slug, userId: profile.id,
      sub: this.deriveVisitorSub(site.id, profile.id), displayName,
      redirectOrigin, codeChallenge, scopes,
      nonce: randomBytes(16).toString('hex'), expSec,
    }
    const code = sealOpaqueEnvelope(secret, SSO_CODE_AEAD_TAG, payload)
    await oRepo.storeSsoCode({
      codeHash: sha256HexUtf8(code), siteId: site.id, userId: profile.id,
      redirectOrigin, codeChallenge, scopes, expiresAt: new Date(expSec * 1000),
    })
    targetUrl.searchParams.set('code', code)
    targetUrl.searchParams.set('state', state)
    return { redirectUrl: targetUrl.toString(), code, expiresAt: new Date(expSec * 1000).toISOString() }
  }

  private verifyExchangeHolderProof(
    payload: SsoCodePayload,
    rawOrigin: string | undefined,
    rawVerifier: string | undefined,
  ): void {
    const origin = typeof rawOrigin === 'string' && rawOrigin.trim() ? rawOrigin.trim() : undefined
    if (origin) {
      let normalizedOrigin = ''
      try { normalizedOrigin = new URL(origin).origin.toLowerCase() } catch { normalizedOrigin = '' }
      if (!normalizedOrigin || normalizedOrigin !== payload.redirectOrigin) {
        throw new SitesError('FORBIDDEN', 'Origin 与授权重定向来源不匹配', 403)
      }
    }
    const verifier = validateSiteSsoPkceVerifier(rawVerifier)
    if (!verifier || !matchesPkceS256(verifier, payload.codeChallenge)) {
      throw new SitesError('FORBIDDEN', 'PKCE code_verifier 缺失或不匹配', 403)
    }
  }

  async exchangeSsoCode(args: {
    code: string
    origin?: string
    codeVerifier?: string
    nowSec?: number
  }): Promise<SiteSsoTokenResponse & { allowedOrigin: string; slug: string }> {
    const secret = this.requireSecret()
    const oRepo = this.requireOverhaulRepo()
    if (typeof args.code !== 'string' || !args.code.trim()) {
      throw new SitesError('INVALID_INPUT', '缺少授权码 code', 400)
    }
    const rawCode = args.code.trim()
    const payload = unsealOpaqueEnvelope<SsoCodePayload>(secret, SSO_CODE_AEAD_TAG, rawCode)
    const nowSec = args.nowSec ?? Math.floor(Date.now() / 1000)
    if (!isValidSsoCodePayload(payload, nowSec)) {
      throw new SitesError('INVALID_INPUT', '授权码无效或已过期', 401)
    }
    const scopes = normalizeStoredSsoScopes(payload.scopes)
    this.verifyExchangeHolderProof(payload, args.origin, args.codeVerifier)
    const consumed = await oRepo.consumeSsoCode(sha256HexUtf8(rawCode), new Date(nowSec * 1000))
    if (!consumed) {
      throw new SitesError('INVALID_INPUT', '授权码无效、已过期或已被使用', 401)
    }
    if (
      consumed.siteId !== payload.siteId ||
      consumed.userId !== payload.userId ||
      consumed.redirectOrigin !== payload.redirectOrigin ||
      (consumed.codeChallenge ?? null) !== payload.codeChallenge ||
      (consumed.scopes !== undefined && normalizeStoredSsoScopes(consumed.scopes).join(' ') !== scopes.join(' '))
    ) {
      throw new SitesError('FORBIDDEN', '授权码绑定信息校验失败', 403)
    }
    const tokenExpSec = nowSec + SITE_VISITOR_TOKEN_TTL_SEC
    const tokenPayload: VisitorTokenPayload = {
      v: 2, kind: 'vtok', siteId: payload.siteId, slug: payload.slug, userId: payload.userId,
      sub: payload.sub, displayName: payload.displayName, scopes, expSec: tokenExpSec,
    }
    return {
      token: SITE_VISITOR_TOKEN_PREFIX + sealOpaqueEnvelope(secret, VISITOR_TOKEN_AEAD_TAG, tokenPayload),
      expiresAt: new Date(tokenExpSec * 1000).toISOString(),
      user: { sub: payload.sub, displayName: payload.displayName },
      scopes,
      allowedOrigin: payload.redirectOrigin,
      slug: payload.slug,
    }
  }

  verifyVisitorToken(
    expectedSlug: string,
    rawToken: string | undefined,
    nowSec?: number,
  ): SiteVisitorTokenClaims | null {
    const secret = this.deps.getSecret()
    if (!secret || typeof rawToken !== 'string' || !rawToken.startsWith(SITE_VISITOR_TOKEN_PREFIX)) return null
    const payload = unsealOpaqueEnvelope<VisitorTokenPayload>(
      secret, VISITOR_TOKEN_AEAD_TAG, rawToken.slice(SITE_VISITOR_TOKEN_PREFIX.length),
    )
    const now = nowSec ?? Math.floor(Date.now() / 1000)
    if (!isValidVisitorTokenPayload(payload, expectedSlug, now)) return null
    return {
      siteId: payload.siteId, slug: payload.slug, userId: payload.userId,
      sub: payload.sub, displayName: payload.displayName || '从简用户',
      scopes: normalizeStoredSsoScopes(payload.scopes), expSec: payload.expSec,
    }
  }

  private consumeRateSlot(
    buckets: Map<string, SlidingRateBucket>,
    key: string,
    limit: number,
    nowMs: number,
  ): boolean {
    const cutoff = nowMs - AI_RATE_WINDOW_MS
    let bucket = buckets.get(key)
    if (!bucket) {
      if (buckets.size > 4096) buckets.clear()
      bucket = { timestamps: [] }
      buckets.set(key, bucket)
    }
    bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff)
    if (bucket.timestamps.length >= limit) return false
    bucket.timestamps.push(nowMs)
    return true
  }

  async assertValidSiteOriginForSlug(
    rawSlug: string,
    origin: string | undefined,
  ): Promise<{ site: SitePublicLookup; allowedOrigin: string }> {
    const slug = validateSiteSlug(rawSlug)
    const site = await this.requireOverhaulRepo().getPublicSiteBySlug(slug)
    if (!site || site.visibility === 'disabled') {
      throw new SitesError('SITE_NOT_FOUND', `未找到可用站点 "${slug}"`, 404)
    }
    if (!origin || !isAllowedSiteOrigin(origin, site, this.deps.baseDomain, { allowLoopbackRedirect: this.allowLoopbackRedirect })) {
      throw new SitesError('FORBIDDEN', 'Origin 不属于该站点合法域名', 403)
    }
    return { site, allowedOrigin: new URL(origin.trim()).origin }
  }

  async invokeVisitorAi(args: {
    slug: string
    origin: string | undefined
    visitorToken: string | undefined
    body: Record<string, unknown>
    verifyActiveUser: (userId: number) => Promise<boolean>
    signal?: AbortSignal
  }): Promise<{ result: SiteVisitorAiResult; allowedOrigin: string }> {
    const { site, allowedOrigin } = await this.assertValidSiteOriginForSlug(args.slug, args.origin)
    const claims = this.verifyVisitorToken(site.slug, args.visitorToken)
    if (!claims || claims.siteId !== site.id) {
      throw new SitesError('FORBIDDEN', '缺少有效站点访客令牌，请先完成从简账号登录', 401)
    }
    if (!claims.scopes.includes('ai')) {
      throw createSiteOverhaulError('VISITOR_AI_SCOPE_REQUIRED', '当前访客凭证仅用于身份识别，未获授权消费从简 AI 额度', 403)
    }
    if (!(await args.verifyActiveUser(claims.userId))) {
      throw new SitesError('FORBIDDEN', '当前平台账号已停用，无法调用访客 AI', 403)
    }
    const nowMs = Date.now()
    const userCap = this.deps.visitorAiUserPerMin ?? DEFAULT_AI_USER_RPM
    const siteCap = this.deps.visitorAiSitePerMin ?? DEFAULT_AI_SITE_RPM
    if (
      !this.consumeRateSlot(this.aiUserBuckets, `${site.id}:${claims.userId}`, userCap, nowMs) ||
      !this.consumeRateSlot(this.aiSiteBuckets, site.id, siteCap, nowMs)
    ) {
      throw new SitesError('RATE_LIMITED', '访客 AI 调用过于频繁，请稍后再试', 429, true)
    }
    const params = parseVisitorAiParams(args.body)
    const port = this.visitorAiPort
    if (!port) {
      throw new SitesError('VISITOR_AI_UPSTREAM_UNAVAILABLE', '当前实例未配置站点访客 AI 上游模型执行器', 503)
    }
    const result = await port.invokeChat(
      {
        slug: site.slug, siteId: site.id, visitorUserId: claims.userId, visitorSub: claims.sub,
        ...(params.model ? { model: params.model } : {}),
        messages: params.messages, stream: params.stream,
        ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
        ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
        ...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
        ...(params.reasoningEffort !== undefined ? { reasoningEffort: params.reasoningEffort } : {}),
      },
      args.signal,
    )
    return { result, allowedOrigin }
  }
}
