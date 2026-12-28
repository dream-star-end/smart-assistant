import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import type { Pool } from 'pg'
import { matchObservabilitySql } from '../../__tests__/helpers/fakePoolSql.js'
import { generatePersona } from '../../account-pool/persona.js'
import type { AccountScheduler, PickResult } from '../../account-pool/scheduler.js'
import { type ContainerIdentityRepo, hashSecret } from '../../auth/containerIdentity.js'
import { signAccess } from '../../auth/jwt.js'
import type { PreCheckRedis } from '../../billing/preCheck.js'
import { type ModelPricing, PricingCache } from '../../billing/pricing.js'
import { resetPool, setPoolOverride } from '../../db/index.js'
import type { RequestContext } from '../../http/handlers.js'
import {
  resetClaudeIdentityGuardForTest,
  setClaudeIdentityGuardRuntimeForTest,
} from '../../http/proxy/claudeIdentityGuard.js'
import {
  VISITOR_AI_MAX_WALL_MS,
  createSiteVisitorAiPort,
  resolveVisitorMaxTokens,
} from '../../http/siteVisitorAiAdapter.js'
import { HttpError, sendError } from '../../http/util.js'
import type { RateLimitRedis } from '../../middleware/rateLimit.js'
import { dispatchSitesBrowserRoute } from '../browserHttp.js'
import { createSitesFromConfig, startSiteCronScheduler } from '../assemble.js'
import { makeSitesInternalHandler } from '../internalHttp.js'
import type { CommitPublishInput, PublishReservation, PublishReservationInput, SitesRepo } from '../repo.js'
import { SitesService } from '../service.js'
import { createPgSitesOverhaulRepo, type SitesOverhaulRepo } from '../siteOverhaulRepo.js'
import {
  type SiteAttributionSummary, type SiteCronRunResult, type SiteReferralEventType,
  type SiteRuntimeLogEntry, type SiteSsoScope, type SiteVisitorAiPort, type SitesEdgeClientExtended,
  type StoredSiteCronJobRow, assertReadOnlySiteSql, computeNextCronRunAt, parseVisitorAiParams,
} from '../siteOverhaulTypes.js'
import {
  type EdgeMetaEnvelope, SITE_BUNDLE_MAGIC, SitesError, type UserSiteRow,
  decodeSiteBundle, encodeSiteBundle,
} from '../types.js'

const HERE = dirname(fileURLToPath(import.meta.url))
function resolveSitesOverhaulMigrationPath(): string {
  const migrationsDir = resolve(HERE, '../../db/migrations')
  const matched = readdirSync(migrationsDir)
    .filter((f) => /(?:^|_)(?:commercial_)?sites_overhaul_p0_p2\.sql$/.test(f))
    .sort()
    .at(-1)
  if (matched) return resolve(migrationsDir, matched)
  const commercial = resolve(migrationsDir, '0352_commercial_sites_overhaul_p0_p2.sql')
  return existsSync(commercial)
    ? commercial
    : resolve(migrationsDir, '0356_sites_overhaul_p0_p2.sql')
}
const SITES_OVERHAUL_MIGRATION = resolveSitesOverhaulMigrationPath()
const EDGE_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const JWT_SECRET = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'

function makeBundle(html = '<h1>Hello</h1>', withApi = false): Buffer {
  const files = [{ path: 'index.html', content: Buffer.from(html, 'utf8') }]
  if (withApi) {
    files.push({
      path: '__oc_server/api.mjs',
      content: Buffer.from('export default () => ({ status: 200, body: { ok: true } })', 'utf8'),
    })
  }
  return encodeSiteBundle(files).gzipped
}

function makeRawBundleWithEntry(relPath: string, content: Buffer): Buffer {
  const files = [
    { path: 'index.html', content: Buffer.from('<h1>Hi</h1>', 'utf8') },
    { path: relPath, content },
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const manifest = files.map((f) => ({
    path: f.path,
    size: f.content.length,
    sha256: createHash('sha256').update(f.content).digest('hex'),
  }))
  const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8')
  const header = Buffer.allocUnsafe(SITE_BUNDLE_MAGIC.length + 4)
  SITE_BUNDLE_MAGIC.copy(header, 0)
  header.writeUInt32BE(manifestBuf.length, SITE_BUNDLE_MAGIC.length)
  return gzipSync(Buffer.concat([header, manifestBuf, ...files.map((f) => f.content)]))
}

function pkceS256Challenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url')
}

interface FakeHarness {
  repo: SitesRepo
  overhaulRepo: SitesOverhaulRepo
  edge: SitesEdgeClientExtended
  edgeState: {
    lastMeta: EdgeMetaEnvelope | null
    lastSqlCall: { sql: string; readOnly?: boolean } | null
    cronCalls: Array<{ slug: string; path: string; jobId: string }>
    logs: SiteRuntimeLogEntry[]
    backupBytes: Buffer
  }
  setUserActive: (userId: number, active: boolean) => void
  setUserCreatedAt: (userId: number, createdAt: Date) => void
  setUserRealActivity: (userId: number, active: boolean) => void
  setCustomDomainVerified: (slug: string, domain: string) => void
  forceJobDue: (jobId: string) => void
  setClaimDueCronErrorOnce: (err: Error | null) => void
  renameSiteDirect: (oldSlug: string, newSlug: string) => void
  ssoCodeCount: () => number
}

function createFakeHarness(): FakeHarness {
  const sites = new Map<string, UserSiteRow>()
  const cronJobs = new Map<string, StoredSiteCronJobRow>()
  const ssoCodes = new Map<string, {
    siteId: string; userId: number; redirectOrigin: string
    codeChallenge: string | null; scopes?: SiteSsoScope[]; expiresAt: Date
  }>()
  const referrals: Array<{
    siteId: string; slug: string; slot: string
    eventType: SiteReferralEventType; visitorKey: string | null; referredUserId: number | null; createdAt: Date
  }> = []
  const users = new Map<number, {
    id: number; email: string; displayName: string; active: boolean; createdAt: Date; hasRealActivity: boolean
  }>([
    [1, { id: 1, email: 'owner@example.com', displayName: 'Alice Owner', active: true, createdAt: new Date(Date.now() - 86_400_000), hasRealActivity: true }],
    [2, { id: 2, email: 'visitor@example.com', displayName: 'Bob Visitor', active: true, createdAt: new Date(Date.now() - 86_400_000), hasRealActivity: false }],
    [3, { id: 3, email: 'newuser@example.com', displayName: 'Carol New', active: true, createdAt: new Date(), hasRealActivity: false }],
  ])
  let rev = 0
  let claimDueCronErrorOnce: Error | null = null
  const edgeState: FakeHarness['edgeState'] = {
    lastMeta: null, lastSqlCall: null, cronCalls: [],
    logs: [
      { id: 'l1', ts: '2026-11-28T00:00:00.000Z', stream: 'http', level: 'info', method: 'GET', path: '/', status: 200, durationMs: 4, message: 'GET / 200' },
      { id: 'l2', ts: '2026-11-28T00:01:00.000Z', stream: 'stderr', level: 'error', message: 'boom' },
    ],
    backupBytes: Buffer.from('SQLite format 3\u0000mock-backup-bytes', 'utf8'),
  }

  const repo: SitesRepo = {
    async listByUser(uid) { return [...sites.values()].filter((s) => s.userId === uid && s.edgeRevision > 0) },
    async getByUserAndSlug(uid, slug) { const s = sites.get(slug); return s && s.userId === uid && s.edgeRevision > 0 ? s : null },
    async listUnleasedPendingByUser() { return [] },
    async tryClaimReconcileLease() { return null },
    async reconcileFromEdge() { return null },
    async beginPublishReservation(input: PublishReservationInput): Promise<PublishReservation> {
      const existing = sites.get(input.slug) ?? null
      rev += 1
      if (existing) {
        return { siteId: existing.id, ownerUserId: existing.userId, accessRole: 'owner', leaseId: randomUUID(), isNewPlaceholder: false, edgeRevision: rev, baseRevision: existing.edgeRevision, existing }
      }
      const id = randomUUID()
      const now = new Date()
      sites.set(input.slug, {
        id, slug: input.slug, userId: input.userId, accessRole: 'owner', title: input.title,
        visibility: input.visibility, passwordSalt: input.passwordSalt, passwordHash: input.passwordHash,
        spaMode: input.spaMode, allowIndexing: input.allowIndexing !== false, sourceDir: input.sourceDir ?? null,
        customDomain: null, customDomainVerified: false, customDomainToken: null,
        originSessionId: input.originSessionId ?? null, hasServerApi: input.hasServerApi,
        envDigest: '', fileCount: 0, sizeBytes: 0, contentSha256: '', edgeRevision: 0,
        createdAt: now, updatedAt: now, lastPublishedAt: now,
      })
      return { siteId: id, ownerUserId: input.userId, accessRole: 'owner', leaseId: randomUUID(), isNewPlaceholder: true, edgeRevision: rev, baseRevision: 0, existing: null }
    },
    async commitPublish(input: CommitPublishInput): Promise<UserSiteRow> {
      const cur = [...sites.values()].find((s) => s.id === input.siteId)!
      const nextOriginSessionId =
        input.bindOriginSession && input.originSessionId
          ? input.originSessionId
          : cur.originSessionId && cur.originSessionId.length > 0
            ? cur.originSessionId
            : (input.originSessionId ?? null)
      const updated: UserSiteRow = {
        ...cur, title: input.title, visibility: input.visibility,
        passwordSalt: input.passwordSalt, passwordHash: input.passwordHash, spaMode: input.spaMode,
        allowIndexing: input.allowIndexing !== undefined ? input.allowIndexing : cur.allowIndexing,
        sourceDir: input.sourceDir !== undefined ? input.sourceDir : cur.sourceDir,
        originSessionId: nextOriginSessionId, hasServerApi: input.hasServerApi,
        fileCount: input.fileCount, sizeBytes: input.sizeBytes, contentSha256: input.contentSha256,
        edgeRevision: input.edgeRevision, updatedAt: new Date(), lastPublishedAt: new Date(),
      }
      sites.set(cur.slug, updated)
      return updated
    },
    async abortPublishPlaceholder() {},
    async releaseLease() {},
    async prepareMetaUpdate(uid, slug) {
      const site = sites.get(slug)
      if (!site || site.userId !== uid) throw new SitesError('SITE_NOT_FOUND', 'not found', 404)
      rev += 1
      return { site, leaseId: randomUUID(), nextRevision: rev }
    },
    async commitMetaUpdate(input) {
      const cur = [...sites.values()].find((s) => s.id === input.siteId)!
      const updated: UserSiteRow = {
        ...cur, title: input.title, visibility: input.visibility,
        passwordSalt: input.passwordSalt, passwordHash: input.passwordHash, spaMode: input.spaMode,
        allowIndexing: input.allowIndexing !== undefined ? input.allowIndexing : cur.allowIndexing,
        sourceDir: input.sourceDir !== undefined ? input.sourceDir : cur.sourceDir,
        customDomain: input.customDomain, customDomainVerified: input.customDomainVerified,
        customDomainToken: input.customDomainToken, edgeRevision: input.edgeRevision, updatedAt: new Date(),
      }
      sites.set(cur.slug, updated)
      return updated
    },
    async prepareRename() { throw new Error('unused') },
    async commitRename() { throw new Error('unused') },
    async abortRenameReservation() {},
    async prepareDelete() { throw new Error('unused') },
    async commitDelete() {},
    async listSiteEnvRows() { return [] },
    async upsertSiteEnvRow() { throw new Error('unused') },
    async deleteSiteEnvRow() { return false },
  }

  const overhaulRepo: SitesOverhaulRepo = {
    async getPublicSiteBySlug(slug) {
      const s = sites.get(slug)
      if (!s || s.edgeRevision <= 0) return null
      return {
        id: s.id, slug: s.slug, userId: s.userId, title: s.title, visibility: s.visibility,
        customDomain: s.customDomain, customDomainVerified: s.customDomainVerified,
        allowIndexing: s.allowIndexing !== false,
      }
    },
    async getActiveUserProfile(uid) {
      const u = users.get(uid)
      return u?.active ? { id: u.id, displayName: u.displayName, email: u.email } : null
    },
    async listCronJobs(siteId) { return [...cronJobs.values()].filter((j) => j.siteId === siteId) },
    async getCronJob(siteId, jobId) { const j = cronJobs.get(jobId); return j && j.siteId === siteId ? j : null },
    async upsertCronJob(input) {
      const now = new Date()
      if (input.id) {
        const cur = cronJobs.get(input.id)
        if (!cur || cur.siteId !== input.siteId) throw new SitesError('SITE_NOT_FOUND', 'missing', 404)
        const upd: StoredSiteCronJobRow = { ...cur, name: input.name, cronExpr: input.cronExpr, path: input.path, enabled: input.enabled, nextRunAt: input.nextRunAt, updatedAt: now }
        cronJobs.set(upd.id, upd)
        return upd
      }
      const id = randomUUID()
      const row: StoredSiteCronJobRow = {
        id, siteId: input.siteId, userId: input.userId, name: input.name, cronExpr: input.cronExpr,
        path: input.path, enabled: input.enabled, lastRunAt: null, lastStatus: null, lastDurationMs: null,
        lastError: null, nextRunAt: input.nextRunAt, createdAt: now, updatedAt: now,
      }
      cronJobs.set(id, row)
      return row
    },
    async deleteCronJob(siteId, jobId) {
      const cur = cronJobs.get(jobId)
      if (!cur || cur.siteId !== siteId) return false
      cronJobs.delete(jobId)
      return true
    },
    async claimDueCronJobs(limit, now = new Date()) {
      if (claimDueCronErrorOnce) {
        const err = claimDueCronErrorOnce
        claimDueCronErrorOnce = null
        throw err
      }
      const leaseUntil = new Date(now.getTime() + 90_000)
      const out: Array<StoredSiteCronJobRow & { slug: string }> = []
      for (const job of cronJobs.values()) {
        if (!job.enabled || !job.nextRunAt || job.nextRunAt.getTime() > now.getTime()) continue
        const site = [...sites.values()].find((s) => s.id === job.siteId)
        if (!site || site.visibility === 'disabled') continue
        const claimed: StoredSiteCronJobRow = { ...job, nextRunAt: leaseUntil, updatedAt: now }
        cronJobs.set(claimed.id, claimed)
        out.push({ ...claimed, slug: site.slug })
        if (out.length >= limit) break
      }
      return out
    },
    async recordCronRunResult(input) {
      const cur = cronJobs.get(input.jobId)
      if (!cur) return null
      const scheduleUnchanged =
        input.expectedCronExpr === undefined ||
        (cur.cronExpr === input.expectedCronExpr &&
          (cur.nextRunAt?.getTime() ?? null) === (input.expectedNextRunAt?.getTime() ?? null))
      const upd: StoredSiteCronJobRow = {
        ...cur, lastRunAt: input.ranAt ?? new Date(), lastStatus: input.status,
        lastDurationMs: input.durationMs, lastError: input.error,
        nextRunAt: !cur.enabled ? null : scheduleUnchanged ? input.nextRunAt : cur.nextRunAt,
        updatedAt: new Date(),
      }
      cronJobs.set(upd.id, upd)
      return upd
    },
    async recordReferredUserActivation(userId, siteId) {
      const user = users.get(userId)
      if (!user || !user.active) return false
      const signups = referrals.filter(
        (r) => r.eventType === 'signup' && r.referredUserId === userId && (!siteId || r.siteId === siteId),
      )
      if (signups.length === 0) return false
      let inserted = false
      for (const sr of signups) {
        const hasSiteCreated = [...sites.values()].some(
          (s) => s.userId === userId && s.edgeRevision > 0 && s.createdAt.getTime() >= sr.createdAt.getTime(),
        )
        if (!user.hasRealActivity && !hasSiteCreated) continue
        const dup = referrals.some(
          (r) => r.siteId === sr.siteId && r.eventType === 'active' && r.referredUserId === userId,
        )
        if (dup) continue
        referrals.push({
          siteId: sr.siteId, slug: sr.slug, slot: sr.slot, eventType: 'active',
          visitorKey: sr.visitorKey, referredUserId: userId, createdAt: new Date(),
        })
        inserted = true
      }
      return inserted
    },
    async recordReferralEvent(input) {
      if (input.eventType === 'click') {
        referrals.push({ ...input, referredUserId: null, createdAt: new Date() })
        return true
      }
      if (input.referredUserId === null) return false
      if (input.eventType === 'active') {
        return overhaulRepo.recordReferredUserActivation(input.referredUserId, input.siteId)
      }
      if (!input.visitorKey) return false
      const user = users.get(input.referredUserId)
      const site = [...sites.values()].find((s) => s.id === input.siteId && s.edgeRevision > 0)
      if (!user || !user.active || !site) return false
      const click = referrals.find(
        (r) => r.siteId === input.siteId && r.eventType === 'click' && r.visitorKey === input.visitorKey,
      )
      if (!click) return false
      const nowMs = Date.now()
      if (
        user.createdAt.getTime() < site.createdAt.getTime() ||
        user.createdAt.getTime() < click.createdAt.getTime() - 5_000 ||
        user.createdAt.getTime() < nowMs - 35 * 60_000
      ) {
        return false
      }
      const dup = referrals.some(
        (r) => r.siteId === input.siteId && r.eventType === 'signup' && r.referredUserId === input.referredUserId,
      )
      if (dup) return false
      referrals.push({
        siteId: site.id, slug: site.slug, slot: click.slot, eventType: 'signup',
        visitorKey: input.visitorKey, referredUserId: user.id, createdAt: new Date(),
      })
      return true
    },
    async getSiteAttribution(siteId): Promise<SiteAttributionSummary> {
      const bySlot = new Map<string, { clicks: number; signups: Set<number>; active: Set<number> }>()
      const allSignups = new Set<number>()
      const allActive = new Set<number>()
      let clicks = 0
      for (const r of referrals.filter((x) => x.siteId === siteId)) {
        const s = bySlot.get(r.slot) ?? { clicks: 0, signups: new Set(), active: new Set() }
        bySlot.set(r.slot, s)
        if (r.eventType === 'click') { clicks += 1; s.clicks += 1 }
        if (r.eventType === 'signup' && r.referredUserId !== null) {
          allSignups.add(r.referredUserId); s.signups.add(r.referredUserId)
        }
        if (r.eventType === 'active' && r.referredUserId !== null) {
          allActive.add(r.referredUserId); s.active.add(r.referredUserId)
        }
      }
      return {
        clicks, signups: allSignups.size, activeUsers: allActive.size,
        bySlot: [...bySlot.entries()].map(([slot, v]) => ({ slot, clicks: v.clicks, signups: v.signups.size, activeUsers: v.active.size })),
      }
    },
    async storeSsoCode(input) {
      ssoCodes.set(input.codeHash, {
        siteId: input.siteId, userId: input.userId, redirectOrigin: input.redirectOrigin,
        codeChallenge: input.codeChallenge, scopes: input.scopes, expiresAt: input.expiresAt,
      })
    },
    async consumeSsoCode(codeHash, now = new Date()) {
      const row = ssoCodes.get(codeHash)
      if (!row) return null
      ssoCodes.delete(codeHash)
      if (row.expiresAt.getTime() <= now.getTime()) return null
      return {
        siteId: row.siteId, userId: row.userId,
        redirectOrigin: row.redirectOrigin, codeChallenge: row.codeChallenge,
        ...(row.scopes ? { scopes: row.scopes } : {}),
      }
    },
  }

  const edge: SitesEdgeClientExtended = {
    async pushBundle(args) { edgeState.lastMeta = args.meta; return {} },
    async updateMeta(args) { edgeState.lastMeta = args.meta },
    async deleteSite() {},
    async renameSite() {},
    async getAnalytics({ days = 30 }) { return { days, totals: { uniqueVisitors: 5, requests: 20, pageViews: 12 }, series: [] } },
    async inspectDb() { return { connected: true, hasDatabaseFile: true, sizeBytes: 1024, tables: [], selectedTable: null, columns: [], rows: [] } },
    async executeDbSql(args) {
      edgeState.lastSqlCall = { sql: args.sql, readOnly: args.readOnly }
      return { columns: ['id', 'name'], rows: [{ id: 1, name: 'a' }, { id: 2, name: 'b' }, { id: 3, name: 'c' }], changes: 0, lastInsertRowid: null, rowCount: 3, durationMs: 7 }
    },
    async getSiteStatus({ slug }) { const s = sites.get(slug); return { exists: Boolean(s), revision: s?.edgeRevision ?? 0, tombstoneRevision: 0 } },
    async probeHealthz() { return { ok: true, sandboxOk: true, bwrapVersion: '0.4.1', sqliteOk: true } },
    async getSiteLogs({ level }) { return { logs: level === 'error' ? edgeState.logs.filter((l) => l.level === 'error') : edgeState.logs } },
    async downloadDbBackup() { return edgeState.backupBytes },
    async invokeSiteCron(args): Promise<SiteCronRunResult> {
      edgeState.cronCalls.push({ slug: args.slug, path: args.path, jobId: args.jobId ?? '' })
      return { status: 200, durationMs: 18, bodyPreview: '{"ok":true}' }
    },
  }

  return {
    repo, overhaulRepo, edge, edgeState,
    setUserActive(uid, active) { const u = users.get(uid); if (u) u.active = active },
    setUserCreatedAt(uid, createdAt) { const u = users.get(uid); if (u) u.createdAt = createdAt },
    setUserRealActivity(uid, active) { const u = users.get(uid); if (u) u.hasRealActivity = active },
    setCustomDomainVerified(slug, domain) { const s = sites.get(slug); if (s) sites.set(slug, { ...s, customDomain: domain, customDomainVerified: true }) },
    forceJobDue(jobId) { const j = cronJobs.get(jobId); if (j) cronJobs.set(jobId, { ...j, nextRunAt: new Date(Date.now() - 60_000) }) },
    setClaimDueCronErrorOnce(err) { claimDueCronErrorOnce = err },
    renameSiteDirect(oldSlug, newSlug) {
      const s = sites.get(oldSlug)
      if (!s) return
      sites.delete(oldSlug)
      sites.set(newSlug, { ...s, slug: newSlug })
    },
    ssoCodeCount: () => ssoCodes.size,
  }
}

function createFakeBillingPool(getUserCredits: () => bigint) {
  const queries: Array<{ sql: string; params: unknown[] }> = []
  const handle = (sql: string, params: unknown[]) => {
    queries.push({ sql, params })
    const head = sql.trim().slice(0, 64).toUpperCase()
    if (head === 'BEGIN' || head === 'COMMIT' || head === 'ROLLBACK' || head.startsWith('SET LOCAL')) {
      return { rows: [], rowCount: 0 }
    }
    if (head.startsWith('SELECT PG_ADVISORY_XACT_LOCK(')) return { rows: [], rowCount: 1 }
    if (head.startsWith('SELECT 1 FROM TURN_WAIVERS')) return { rows: [], rowCount: 0 }
    if (head.startsWith('SELECT (RFJ.STATE IN')) return { rows: [{ retained: false }], rowCount: 1 }
    if (head.startsWith('INSERT INTO REQUEST_FINALIZE_JOURNAL') || head.startsWith('UPDATE REQUEST_FINALIZE_JOURNAL')) {
      return { rows: [], rowCount: 1 }
    }
    if (head.startsWith('INSERT INTO USAGE_RECORDS')) return { rows: [{ id: '1' }], rowCount: 1 }
    if (head.startsWith('SELECT U.CREDITS::TEXT AS WALLET')) {
      return { rows: [{ wallet: getUserCredits().toString(), period: '0' }], rowCount: 1 }
    }
    if (head.startsWith('SELECT (O.CREDITS + COALESCE(OS.PERIOD_CREDITS') || head.startsWith('SELECT M.ORG_ID::TEXT AS ORG_ID') || head.startsWith('SELECT ID::TEXT AS ID, PERIOD_CREDITS::TEXT AS PERIOD_CREDITS')) {
      return { rows: [], rowCount: 0 }
    }
    if (head.startsWith('SELECT CREDITS')) return { rows: [{ credits: getUserCredits().toString() }], rowCount: 1 }
    if (head.startsWith('UPDATE USERS SET CREDITS') || head.startsWith('UPDATE USAGE_RECORDS SET LEDGER_ID')) {
      return { rows: [], rowCount: 1 }
    }
    if (head.startsWith('INSERT INTO CREDIT_LEDGER')) return { rows: [{ id: '101' }], rowCount: 1 }
    if (/FROM\s+ACCOUNT_GROUPS\b/i.test(sql)) {
      const now = new Date()
      return {
        rows: [{
          id: '1', label: 'oauth-default', kind: 'official_oauth', provider: 'claude',
          enabled: true, priority: 10, models: ['claude-sonnet-4-6'], created_at: now, updated_at: now,
        }],
        rowCount: 1,
      }
    }
    if (/FROM\s+SYSTEM_SETTINGS\b/i.test(sql)) return { rows: [], rowCount: 0 }
    const obs = matchObservabilitySql(sql.trim())
    if (obs) return obs
    throw new Error(`unknown SQL in fakeBillingPool: ${sql.trim().slice(0, 120)}`)
  }
  const client = {
    query: async (sql: string, params: unknown[] = []) => handle(sql, params),
    release: () => {},
  }
  const pool = {
    queries,
    query: async (sql: string, params: unknown[] = []) => handle(sql, params),
    connect: async () => client,
    end: async () => {},
  }
  return pool as unknown as Pool & { queries: typeof queries }
}

describe('Slice 2: Control-Plane Overhaul, Hardened SSO, Real Visitor AI Proxy, Cron & Attribution', () => {
  test('sites overhaul SQL migration (0352|0356) adds user_site_sso_codes, NOT NULL site_id & dedup index on user_site_referrals without destructive DDL', () => {
    const sql = readFileSync(SITES_OVERHAUL_MIGRATION, 'utf8')
    assert.match(sql, /^--\s*order-dependency:\s*(?:0349_user_site_collaborators|0345_commercial_user_site_collaborators)/m)
    assert.match(sql, /CREATE TABLE IF NOT EXISTS user_site_cron_jobs/i)
    assert.match(sql, /CREATE TABLE IF NOT EXISTS user_site_referrals/i)
    assert.match(sql, /site_id UUID NOT NULL REFERENCES user_sites\(id\) ON DELETE CASCADE/i)
    assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS idx_user_site_referrals_user_dedup/i)
    assert.match(sql, /CREATE TABLE IF NOT EXISTS user_site_sso_codes/i)
    assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_user_site_sso_codes_expires/i)
    assert.match(sql, /column_name = 'allow_indexing'/i)
    assert.match(sql, /column_name = 'source_dir'/i)
    assert.doesNotMatch(sql, /\bDROP\s+(?:TABLE|COLUMN|INDEX)\b|\bTRUNCATE\b|\bDELETE\s+FROM\b|\bALTER\s+COLUMN\b.*\bTYPE\b/i)
  })

  test('Blocker #2: control-plane encodeSiteBundle and decodeSiteBundle hard-reject .oc-site-dev', () => {
    assert.throws(
      () => encodeSiteBundle([
        { path: 'index.html', content: Buffer.from('<h1>ok</h1>', 'utf8') },
        { path: '.oc-site-dev/site.sqlite', content: Buffer.from('secret-db', 'utf8') },
      ]),
      (err: unknown) => err instanceof SitesError && err.code === 'INVALID_BUNDLE',
    )
    assert.throws(
      () => encodeSiteBundle([
        { path: 'index.html', content: Buffer.from('<h1>ok</h1>', 'utf8') },
        { path: 'nested/.oc-site-dev/api.mjs', content: Buffer.from('export default () => {}', 'utf8') },
      ]),
      (err: unknown) => err instanceof SitesError && err.code === 'INVALID_BUNDLE',
    )
    const crafted = makeRawBundleWithEntry('.oc-site-dev/site.sqlite', Buffer.from('SQLite format 3', 'utf8'))
    assert.throws(
      () => decodeSiteBundle(crafted),
      (err: unknown) => err instanceof SitesError && err.code === 'INVALID_BUNDLE',
    )
  })

  test('assertReadOnlySiteSql allows SELECT/WITH/EXPLAIN and inspection PRAGMAs but blocks writes and multi-statements', () => {
    assert.equal(assertReadOnlySiteSql('  SELECT * FROM items LIMIT 10; '), 'SELECT * FROM items LIMIT 10')
    assert.equal(assertReadOnlySiteSql("SELECT 'DELETE FROM fake' AS note FROM items"), "SELECT 'DELETE FROM fake' AS note FROM items")
    assert.equal(assertReadOnlySiteSql('WITH cte AS (SELECT id FROM items) SELECT * FROM cte'), 'WITH cte AS (SELECT id FROM items) SELECT * FROM cte')
    for (const query of ["SELECT REPLACE(name, 'a', 'b') FROM items", 'PRAGMA table_info(items)', 'PRAGMA user_version']) {
      assert.equal(assertReadOnlySiteSql(query), query)
    }
    assert.equal(assertReadOnlySiteSql('EXPLAIN QUERY PLAN SELECT * FROM items'), 'EXPLAIN QUERY PLAN SELECT * FROM items')
    for (const sql of [
      'DELETE FROM items', 'UPDATE items SET x = 1', 'INSERT INTO items VALUES (1)', 'DROP TABLE items',
      'PRAGMA "main".synchronous = OFF', 'PRAGMA "synchronous" = OFF',
      'PRAGMA [synchronous] = OFF', 'PRAGMA [user_version] = 999',
      'PRAGMA user_version=1', 'PRAGMA synchronous(OFF)', 'PRAGMA writable_schema', 'ATTACH DATABASE "/tmp/x.db" AS x', 'SELECT 1; DROP TABLE items',
      'WITH t AS (SELECT 1) DELETE FROM items', 'SELECT load_extension("evil")', '/* unterminated SELECT 1',
    ]) {
      assert.throws(() => assertReadOnlySiteSql(sql), SitesError, `should block: ${sql}`)
    }
  })

  test('computeNextCronRunAt parses 5-field expressions and rejects invalid ones', () => {
    const base = new Date('2026-11-28T10:07:30.000Z')
    assert.equal(computeNextCronRunAt('*/15 * * * *', base).toISOString(), '2026-11-28T10:15:00.000Z')
    assert.equal(computeNextCronRunAt('30 12 * * *', base).toISOString(), '2026-11-28T12:30:00.000Z')
    assert.throws(() => computeNextCronRunAt('* * * *'), SitesError)
    assert.throws(() => computeNextCronRunAt('99 * * * *'), SitesError)
  })

  describe('HTTP end-to-end (browserHttp + sitesPublicAndOauthRoutes + internalHttp)', () => {
    let harness: FakeHarness
    let service: SitesService
    let server: ReturnType<typeof createServer>
    let baseUrl = ''
    let ownerJwt = ''
    let visitorJwt = ''
    let newUserJwt = ''
    let aiPortActive: SiteVisitorAiPort | undefined
    const containerSecret = 'a'.repeat(64)
    const containerToken = `oc-v3.1.${containerSecret}`

    before(async () => {
      harness = createFakeHarness()
      const proxyPort: SiteVisitorAiPort = {
        invokeChat(req, signal) {
          if (!aiPortActive) throw new SitesError('VISITOR_AI_UPSTREAM_UNAVAILABLE', 'upstream disabled', 503)
          return aiPortActive.invokeChat(req, signal)
        },
      }
      service = new SitesService({
        enabled: true, baseDomain: 'congjianai.com', edgeSecret: EDGE_SECRET,
        repo: harness.repo, overhaulRepo: harness.overhaulRepo, edge: harness.edge,
        visitorAiPort: proxyPort, visitorAiUserPerMin: 20, visitorAiSitePerMin: 50,
      })
      ownerJwt = (await signAccess({ sub: '1', role: 'user' }, JWT_SECRET)).token
      visitorJwt = (await signAccess({ sub: '2', role: 'user' }, JWT_SECRET)).token
      newUserJwt = (await signAccess({ sub: '3', role: 'user' }, JWT_SECRET)).token

      const identityRepo: ContainerIdentityRepo = {
        async findActiveByHostAndBoundIp(hostUuid, boundIp) {
          return {
            id: 1, user_id: 1, host_uuid: hostUuid, bound_ip: boundIp,
            secret_hash: hashSecret(containerSecret),
          }
        },
      }
      const internalHandler = makeSitesInternalHandler({ identityRepo, sites: service })

      server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        try {
          if ((req.url ?? '').startsWith('/internal/v3/sites/')) {
            await internalHandler(req, res, { hostUuid: 'h1', boundIp: '172.30.0.10' })
            return
          }
          const ctx = { requestId: 'req-1', clientIp: '127.0.0.1', authBoundIp: '127.0.0.1', userAgent: 'test', log: {} } as RequestContext
          await dispatchSitesBrowserRoute(req, res, ctx, {
            jwtSecret: JWT_SECRET,
            sites: service,
            verifyActiveAccount: async (uid) => (await harness.overhaulRepo.getActiveUserProfile(Number(uid))) !== null,
          })
        } catch (err) {
          if (err instanceof HttpError) {
            sendError(res, err.status, err.code, err.message, 'req-1', undefined, err.extraHeaders)
            return
          }
          sendError(res, 500, 'INTERNAL', (err as Error).message, 'req-1')
        }
      })
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    })

    after(async () => {
      service.stopCronLoop()
      server.closeAllConnections?.()
      await new Promise<void>((r) => server.close(() => r()))
    })

    test('origin_session_id anti-drift lock, sourceDir, allowIndexing via internal & browser HTTP', async () => {
      const b64 = (obj: object) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
      const r1 = await fetch(`${baseUrl}/internal/v3/sites/publish`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${containerToken}`,
          'x-oc-site-meta': b64({ slug: 'demo-app', title: 'Demo', originSessionId: 'sess-original' }),
          'x-oc-site-source-dir': '/home/agent/projects/demo-app',
          'x-oc-site-allow-indexing': '1',
        },
        body: new Uint8Array(makeBundle('<h1>v1</h1>', true)),
      })
      assert.equal(r1.status, 200)
      const d1 = (await r1.json()) as { site: { originSessionId: string; sourceDir: string; allowIndexing: boolean } }
      assert.equal(d1.site.originSessionId, 'sess-original')
      assert.equal(d1.site.sourceDir, '/home/agent/projects/demo-app')
      assert.equal(d1.site.allowIndexing, true)
      assert.equal(harness.edgeState.lastMeta?.allowIndexing, true)

      const r2 = await fetch(`${baseUrl}/internal/v3/sites/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${containerToken}`, 'x-oc-site-meta': b64({ slug: 'demo-app', originSessionId: 'sess-drifted' }) },
        body: new Uint8Array(makeBundle('<h1>v2</h1>', true)),
      })
      assert.equal(((await r2.json()) as { site: { originSessionId: string } }).site.originSessionId, 'sess-original')

      const r3 = await fetch(`${baseUrl}/internal/v3/sites/demo-app`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${containerToken}`,
          'x-oc-site-meta': b64({ originSessionId: 'sess-rebound' }),
          'x-oc-site-bind-origin': '1',
          'x-oc-site-allow-indexing': '0',
          'x-oc-site-source-dir': '/home/agent/projects/demo-app-v2',
        },
        body: new Uint8Array(makeBundle('<h1>v3</h1>', true)),
      })
      const d3 = (await r3.json()) as { site: { originSessionId: string; sourceDir: string; allowIndexing: boolean } }
      assert.equal(d3.site.originSessionId, 'sess-rebound')
      assert.equal(d3.site.sourceDir, '/home/agent/projects/demo-app-v2')
      assert.equal(d3.site.allowIndexing, false)

      const p1 = await fetch(`${baseUrl}/api/sites/demo-app`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ allowIndexing: true }),
      })
      assert.equal(((await p1.json()) as { site: { allowIndexing: boolean } }).site.allowIndexing, true)

      const p2 = await fetch(`${baseUrl}/api/sites/demo-app`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ visibility: 'password', password: 'secret-pass' }),
      })
      assert.equal(((await p2.json()) as { site: { allowIndexing: boolean } }).site.allowIndexing, false)

      await fetch(`${baseUrl}/api/sites/demo-app`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ visibility: 'public', allowIndexing: true }),
      })

      // Publish a second site for pairwise sub & cross-site checks
      const rOther = await fetch(`${baseUrl}/internal/v3/sites/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${containerToken}`, 'x-oc-site-meta': b64({ slug: 'second-app', title: 'Second' }) },
        body: new Uint8Array(makeBundle('<h1>second</h1>', false)),
      })
      assert.equal(rOther.status, 200)
    })

    test('Blockers #4/#5/#6/#7 + R2-2/R2-5/R2-8: mandatory S256 PKCE, explicit AI scope consent, custom-domain OPTIONS+POST ?slug=, AES-GCM opaque tokens & atomic consume', async () => {
      harness.setCustomDomainVerified('demo-app', 'app.partner.example')
      const validState = `st_${randomUUID()}`
      const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_extra_entropy_12345'
      const challenge = pkceS256Challenge(verifier)
      const pkceQs = `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`

      // R2-5: missing PKCE challenge or non-S256 method rejected with 400
      for (const badPkce of ['', `&code_challenge=${challenge}`, `&code_challenge=${challenge}&code_challenge_method=plain`]) {
        const r = await fetch(
          `${baseUrl}/api/sites/oauth/authorize?slug=demo-app&redirect_uri=${encodeURIComponent('https://demo-app.congjianai.com/cb')}&state=${validState}${badPkce}`,
          { headers: { Authorization: `Bearer ${visitorJwt}` }, redirect: 'manual' },
        )
        assert.equal(r.status, 400, `expected 400 for bad PKCE "${badPkce}", got ${r.status}`)
      }

      // R2-2: invalid scope rejected with 400
      const badScope = await fetch(
        `${baseUrl}/api/sites/oauth/authorize?slug=demo-app&redirect_uri=${encodeURIComponent('https://demo-app.congjianai.com/cb')}&state=${validState}${pkceQs}&scope=admin`,
        { headers: { Authorization: `Bearer ${visitorJwt}` }, redirect: 'manual' },
      )
      assert.equal(badScope.status, 400)

      // B6: missing or short state rejected with 400
      for (const badState of ['', 'short', 'has space here']) {
        const q = badState ? `&state=${encodeURIComponent(badState)}` : ''
        const r = await fetch(
          `${baseUrl}/api/sites/oauth/authorize?slug=demo-app&redirect_uri=${encodeURIComponent('https://demo-app.congjianai.com/cb')}${q}${pkceQs}`,
          { headers: { Authorization: `Bearer ${visitorJwt}` }, redirect: 'manual' },
        )
        assert.equal(r.status, 400, `expected 400 for bad state "${badState}", got ${r.status}`)
      }

      // B6: open redirects AND production 127.0.0.1 loopback rejected by default
      for (const bad of [
        'https://evil.example/cb', 'https://demo-app.congjianai.com.evil.example/cb',
        'https://other-app.congjianai.com/cb', 'http://demo-app.congjianai.com/cb',
        'javascript:alert(1)', 'http://127.0.0.1:4173/cb',
      ]) {
        const r = await fetch(
          `${baseUrl}/api/sites/oauth/authorize?slug=demo-app&redirect_uri=${encodeURIComponent(bad)}&state=${validState}${pkceQs}`,
          { headers: { Authorization: `Bearer ${visitorJwt}` }, redirect: 'manual' },
        )
        assert.ok(r.status === 400 || r.status === 403, `expected 400/403 for ${bad}, got ${r.status}`)
      }

      // B6: explicit dev opt-in allows loopback redirect (with mandatory S256 PKCE)
      const devService = new SitesService({
        enabled: true, baseDomain: 'congjianai.com', edgeSecret: EDGE_SECRET,
        repo: harness.repo, overhaulRepo: harness.overhaulRepo, edge: harness.edge,
        allowLoopbackRedirect: true,
      })
      const devIssued = await devService.authorizeSso({
        userId: 2, slug: 'demo-app', redirectUri: 'http://127.0.0.1:4173/cb',
        state: validState, codeChallenge: challenge, codeChallengeMethod: 'S256',
      })
      assert.match(devIssued.redirectUrl, /^http:\/\/127\.0\.0\.1:4173\/cb\?/)

      // B7: unauthenticated GET pre-validates before returning continuation page
      const unauthBad = await fetch(
        `${baseUrl}/api/sites/oauth/authorize?slug=demo-app&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&state=${validState}${pkceQs}`,
        { headers: { Accept: 'text/html' }, redirect: 'manual' },
      )
      assert.equal(unauthBad.status, 403)

      // B7: unauthenticated GET with valid params + Accept: text/html returns 200 same-origin continuation HTML
      const unauthHtml = await fetch(
        `${baseUrl}/api/sites/oauth/authorize?slug=demo-app&redirect_uri=${encodeURIComponent('https://demo-app.congjianai.com/cb?x=1&y=<tag>')}&state=${validState}${pkceQs}`,
        { headers: { Accept: 'text/html' }, redirect: 'manual' },
      )
      assert.equal(unauthHtml.status, 200)
      assert.match(unauthHtml.headers.get('content-type') ?? '', /^text\/html/)
      assert.equal(unauthHtml.headers.get('cache-control'), 'no-store')
      assert.match(unauthHtml.headers.get('content-security-policy') ?? '', /script-src 'nonce-/)
      const htmlText = await unauthHtml.text()
      assert.ok(htmlText.includes('/api/auth/refresh'))
      assert.ok(htmlText.includes('/api/sites/oauth/authorize'))
      assert.ok(htmlText.includes('/?returnTo='))
      assert.ok(htmlText.includes('"requiresAiConsent":false'))
      assert.ok(!htmlText.includes('<tag>'), 'must safely escape angle brackets in JSON payload')

      // R2-2: scope=profile ai NEVER auto-302s even with Cookie: oc_session! HTML renders consent card; non-HTML gets 403 CONSENT_REQUIRED
      const aiConsentHtmlRes = await fetch(
        `${baseUrl}/api/sites/oauth/authorize?slug=demo-app&redirect_uri=${encodeURIComponent('https://demo-app.congjianai.com/cb')}&state=${validState}${pkceQs}&scope=${encodeURIComponent('profile ai')}`,
        { headers: { Accept: 'text/html', Cookie: `oc_session=${visitorJwt}` }, redirect: 'manual' },
      )
      assert.equal(aiConsentHtmlRes.status, 200, 'AI scope must render consent page instead of 302')
      const aiConsentHtml = await aiConsentHtmlRes.text()
      assert.ok(aiConsentHtml.includes('"requiresAiConsent":true'))
      assert.ok(aiConsentHtml.includes('允许授权并继续'))
      assert.ok(aiConsentHtml.includes('拒绝并返回'))

      const aiNonHtmlGet = await fetch(
        `${baseUrl}/api/sites/oauth/authorize?slug=demo-app&redirect_uri=${encodeURIComponent('https://demo-app.congjianai.com/cb')}&state=${validState}${pkceQs}&scope=${encodeURIComponent('profile ai')}`,
        { headers: { Authorization: `Bearer ${visitorJwt}`, Accept: 'application/json' }, redirect: 'manual' },
      )
      assert.equal(aiNonHtmlGet.status, 403)
      assert.equal(((await aiNonHtmlGet.json()) as { error: { code: string } }).error.code, 'CONSENT_REQUIRED')

      // R2-2: POST /api/sites/oauth/authorize rejects unconfirmed AI scope & cross-site Origin
      const aiPostUnconfirmed = await fetch(`${baseUrl}/api/sites/oauth/authorize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${visitorJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'demo-app', redirectUri: 'https://demo-app.congjianai.com/cb',
          state: validState, codeChallenge: challenge, codeChallengeMethod: 'S256', scope: 'profile ai',
        }),
      })
      assert.equal(aiPostUnconfirmed.status, 403)
      assert.equal(((await aiPostUnconfirmed.json()) as { error: { code: string } }).error.code, 'CONSENT_REQUIRED')

      const crossOriginPost = await fetch(`${baseUrl}/api/sites/oauth/authorize`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${visitorJwt}`,
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          slug: 'demo-app', redirectUri: 'https://demo-app.congjianai.com/cb',
          state: validState, codeChallenge: challenge, codeChallengeMethod: 'S256',
          scope: 'profile ai', aiConsentConfirmed: true,
        }),
      })
      assert.equal(crossOriginPost.status, 403)

      // B7: POST /api/sites/oauth/authorize requires Bearer token (rejects cookie-only CSRF)
      const postCookieOnly = await fetch(`${baseUrl}/api/sites/oauth/authorize`, {
        method: 'POST',
        headers: { Cookie: `oc_session=${visitorJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'demo-app', redirectUri: 'https://demo-app.congjianai.com/cb',
          state: validState, codeChallenge: challenge, codeChallengeMethod: 'S256',
        }),
      })
      assert.equal(postCookieOnly.status, 401)

      // Valid plain profile-only POST authorize with same-host Origin
      const postOk = await fetch(`${baseUrl}/api/sites/oauth/authorize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${visitorJwt}`, Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'demo-app', redirectUri: 'https://demo-app.congjianai.com/auth/cb',
          state: validState, codeChallenge: challenge, codeChallengeMethod: 'S256',
        }),
      })
      assert.equal(postOk.status, 200)
      const postData = (await postOk.json()) as { redirectUrl: string; code: string; expiresAt: string }
      const loc = new URL(postData.redirectUrl)
      assert.equal(loc.searchParams.get('state'), validState)
      const code = loc.searchParams.get('code')!
      assert.equal(code, postData.code)

      // B4: code is AES-256-GCM opaque (no plaintext JSON / userId in any segment)
      for (const seg of code.split('.')) {
        const decoded = Buffer.from(seg, 'base64url').toString('utf8')
        assert.ok(!decoded.includes('userId'), 'code must not leak userId')
        assert.ok(!decoded.includes('demo-app'), 'code must not expose plaintext slug')
        assert.throws(() => JSON.parse(decoded))
      }

      // R2-5: missing code_verifier rejected 403 even with matching Origin, without burning code
      const originNoVerifier = await fetch(`${baseUrl}/api/sites/oauth/token?slug=demo-app`, {
        method: 'POST',
        headers: { Origin: 'https://demo-app.congjianai.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      })
      assert.equal(originNoVerifier.status, 403)

      // B5: wrong Origin rejected 403 even with valid code_verifier, without burning code
      const wrongOrigin = await fetch(`${baseUrl}/api/sites/oauth/token?slug=demo-app`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, code_verifier: verifier }),
      })
      assert.equal(wrongOrigin.status, 403)

      // B5: cross-process atomic exchange on a SECOND SitesService instance sharing overhaulRepo
      const secondInstance = new SitesService({
        enabled: true, baseDomain: 'congjianai.com', edgeSecret: EDGE_SECRET,
        repo: harness.repo, overhaulRepo: harness.overhaulRepo, edge: harness.edge,
      })
      const [firstSwap, replaySwap] = await Promise.allSettled([
        secondInstance.exchangeSsoCode({ code, origin: 'https://demo-app.congjianai.com', codeVerifier: verifier }),
        service.exchangeSsoCode({ code, origin: 'https://demo-app.congjianai.com', codeVerifier: verifier }),
      ])
      const fulfilled = [firstSwap, replaySwap].filter((r) => r.status === 'fulfilled')
      const rejected = [firstSwap, replaySwap].filter((r) => r.status === 'rejected')
      assert.equal(fulfilled.length, 1, 'exactly one cross-process slot may consume the code')
      assert.equal(rejected.length, 1, 'cross-process replay must fail')

      // B4 + R2-2: visitorToken is AES-256-GCM opaque, pairwise sub differs across sites, default scopes=['profile']
      const tokBody = (fulfilled[0] as PromiseFulfilledResult<{ token: string; scopes: SiteSsoScope[]; user: { sub: string; displayName: string } }>).value
      assert.match(tokBody.token, /^ocsv1\.[A-Za-z0-9_-]+$/)
      assert.match(tokBody.user.sub, /^clv_[a-f0-9]{24}$/)
      assert.equal(tokBody.user.displayName, 'Bob Visitor')
      assert.deepEqual(tokBody.scopes, ['profile'])
      const rawTokDecoded = Buffer.from(tokBody.token.slice('ocsv1.'.length), 'base64url').toString('utf8')
      assert.ok(!rawTokDecoded.includes('userId'))
      assert.ok(!rawTokDecoded.includes('visitor@example.com'))
      assert.throws(() => JSON.parse(rawTokDecoded))

      // Tampering with ciphertext fails GCM authentication
      const tampered = `${tokBody.token.slice(0, -2)}${tokBody.token.endsWith('AA') ? 'BB' : 'AA'}`
      assert.equal(service.verifyVisitorToken('demo-app', tampered), null)

      // Same user on second-app gets a different pairwise sub, while internal decrypt restores userId=2
      const secondAuth = await service.authorizeSso({
        userId: 2, slug: 'second-app', redirectUri: 'https://second-app.congjianai.com/cb',
        state: validState, codeChallenge: challenge, codeChallengeMethod: 'S256',
      })
      const secondTok = await secondInstance.exchangeSsoCode({
        code: secondAuth.code, origin: 'https://second-app.congjianai.com', codeVerifier: verifier,
      })
      assert.notEqual(secondTok.user.sub, tokBody.user.sub, 'pairwise sub must isolate cross-site identity')
      assert.equal(service.verifyVisitorToken('second-app', secondTok.token)?.userId, 2)

      // R2-8 + R2-5: Verified custom domain end-to-end: OPTIONS /api/sites/oauth/token?slug=demo-app -> 204 CORS -> POST with Origin + code_verifier -> 200; missing verifier -> 403
      const customAuthRes = await fetch(
        `${baseUrl}/api/sites/oauth/authorize?slug=demo-app&redirect_uri=${encodeURIComponent('https://app.partner.example/cb')}&state=${validState}${pkceQs}`,
        { headers: { Cookie: `oc_session=${visitorJwt}` }, redirect: 'manual' },
      )
      assert.equal(customAuthRes.status, 302)
      const customCode = new URL(customAuthRes.headers.get('location')!).searchParams.get('code')!

      const customOptNoSlug = await fetch(`${baseUrl}/api/sites/oauth/token`, {
        method: 'OPTIONS', headers: { Origin: 'https://app.partner.example' },
      })
      assert.equal(customOptNoSlug.status, 403)

      const customOptWithSlug = await fetch(`${baseUrl}/api/sites/oauth/token?slug=demo-app`, {
        method: 'OPTIONS', headers: { Origin: 'https://app.partner.example' },
      })
      assert.equal(customOptWithSlug.status, 204)
      assert.equal(customOptWithSlug.headers.get('access-control-allow-origin'), 'https://app.partner.example')

      const customNoVerifier = await fetch(`${baseUrl}/api/sites/oauth/token?slug=demo-app`, {
        method: 'POST',
        headers: { Origin: 'https://app.partner.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: customCode }),
      })
      assert.equal(customNoVerifier.status, 403)

      const customSwapOk = await fetch(`${baseUrl}/api/sites/oauth/token?slug=demo-app`, {
        method: 'POST',
        headers: { Origin: 'https://app.partner.example', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: customCode, code_verifier: verifier }),
      })
      assert.equal(customSwapOk.status, 200)
      assert.equal(customSwapOk.headers.get('access-control-allow-origin'), 'https://app.partner.example')
      const customTokData = (await customSwapOk.json()) as { token: string; scopes: SiteSsoScope[] }
      assert.match(customTokData.token, /^ocsv1\./)
      assert.deepEqual(customTokData.scopes, ['profile'])

      // B5: non-browser server-side exchange with S256 PKCE (no Origin header)
      const pkceAuth = await fetch(`${baseUrl}/api/sites/oauth/authorize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${visitorJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'demo-app', redirectUri: 'https://demo-app.congjianai.com/cb',
          state: validState, codeChallenge: challenge, codeChallengeMethod: 'S256',
        }),
      })
      assert.equal(pkceAuth.status, 200)
      const { code: pkceCode } = (await pkceAuth.json()) as { code: string }

      const badVerNoOrigin = await fetch(`${baseUrl}/api/sites/oauth/token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pkceCode, code_verifier: 'wrong-verifier-0000000000000000000000000000000000000000' }),
      })
      assert.equal(badVerNoOrigin.status, 403)

      const pkceOk = await fetch(`${baseUrl}/api/sites/oauth/token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pkceCode, code_verifier: verifier }),
      })
      assert.equal(pkceOk.status, 200)
      const pkceReplay = await fetch(`${baseUrl}/api/sites/oauth/token`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pkceCode, code_verifier: verifier }),
      })
      assert.equal(pkceReplay.status, 401)
    })

    test('Blocker #12 + R2-1/R2-2/R2-3/R2-4: real visitor AI proxy with scope gate, OAuth privacy isolation, abort slot/reservation cleanup & mid-stream error propagation', async () => {
      const state = `st_${randomUUID()}`
      const verifier = 'visitor_ai_pkce_verifier_0123456789abcdef_0123456789abcdef'
      const challenge = pkceS256Challenge(verifier)

      // 0a. Issue profile-only login token (MUST be rejected 403 VISITOR_AI_SCOPE_REQUIRED before precheck)
      const profileAuth = await fetch(`${baseUrl}/api/sites/oauth/authorize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${visitorJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'demo-app', redirectUri: 'https://demo-app.congjianai.com/cb',
          state, codeChallenge: challenge, codeChallengeMethod: 'S256', scope: 'profile',
        }),
      })
      assert.equal(profileAuth.status, 200)
      const { code: profileCode } = (await profileAuth.json()) as { code: string }
      const profileTokRes = await fetch(`${baseUrl}/api/sites/oauth/token?slug=demo-app`, {
        method: 'POST', headers: { Origin: 'https://demo-app.congjianai.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: profileCode, code_verifier: verifier }),
      })
      const { token: profileOnlyToken } = (await profileTokRes.json()) as { token: string }

      // 0b. Issue explicitly consented AI token (scope="profile ai", aiConsentConfirmed=true)
      const aiAuthRes = await fetch(`${baseUrl}/api/sites/oauth/authorize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${visitorJwt}`, Origin: baseUrl, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'demo-app', redirectUri: 'https://demo-app.congjianai.com/cb',
          state, codeChallenge: challenge, codeChallengeMethod: 'S256',
          scope: 'profile ai', aiConsentConfirmed: true,
        }),
      })
      assert.equal(aiAuthRes.status, 200)
      const { code } = (await aiAuthRes.json()) as { code: string }
      const tokRes = await fetch(`${baseUrl}/api/sites/oauth/token?slug=demo-app`, {
        method: 'POST', headers: { Origin: 'https://demo-app.congjianai.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, code_verifier: verifier }),
      })
      const tokPayload = (await tokRes.json()) as { token: string; scopes: SiteSsoScope[] }
      const visitorToken = tokPayload.token
      assert.deepEqual(tokPayload.scopes, ['profile', 'ai'])

      // Real local Anthropic-compatible upstream HTTP server supporting normal, thinking+text, mid-stream error, and stalled stream modes
      const upstreamRequests: Array<{
        model: string
        max_tokens?: number
        thinking?: unknown
        output_config?: unknown
        system?: unknown
        messages: unknown[]
      }> = []
      let upstreamMode: 'ok' | 'thinking_and_text' | 'mid_error' | 'stall_before_first' | 'stall_mid_stream' = 'ok'
      const upstreamServer = createServer(async (req, res) => {
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          model: string
          max_tokens?: number
          thinking?: unknown
          output_config?: unknown
          system?: unknown
          messages: unknown[]
        }
        upstreamRequests.push(parsed)
        if (upstreamMode === 'stall_before_first') {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          const timer = setTimeout(() => { if (!res.writableEnded) res.end() }, 15_000)
          res.on('close', () => clearTimeout(timer))
          return
        }
        if (upstreamMode === 'stall_mid_stream') {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
          res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_stall_1', model: parsed.model, role: 'assistant', usage: { input_tokens: 12, output_tokens: 0 } } })}\n\n`)
          const timer = setTimeout(() => { if (!res.writableEnded) res.end() }, 15_000)
          res.on('close', () => clearTimeout(timer))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_real_1', model: parsed.model, role: 'assistant', usage: { input_tokens: 120, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n\n`)
        if (upstreamMode === 'thinking_and_text') {
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Step 1. ' } })}\n\n`)
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Step 2.' } })}\n\n`)
        }
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } })}\n\n`)
        if (upstreamMode === 'mid_error') {
          res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'upstream exploded mid-stream' } })}\n\n`)
          res.end()
          return
        }
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Clarvy!' } })}\n\n`)
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })}\n\n`)
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
        res.end()
      })
      await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', () => r()))
      const upstreamUrl = `http://127.0.0.1:${(upstreamServer.address() as { port: number }).port}/v1/messages`

      let userCredits = 50_000n
      const billingPool = createFakeBillingPool(() => userCredits)
      setPoolOverride(billingPool)

      const flashPricing: ModelPricing = {
        model_id: 'deepseek-v4-flash',
        display_name: 'DeepSeek V4 Flash',
        input_per_mtok: 100n,
        output_per_mtok: 500n,
        cache_read_per_mtok: 10n,
        cache_write_per_mtok: 100n,
        multiplier: '1.000',
        enabled: true,
        sort_order: 10,
        visibility: 'public',
        extra_system_prompt: null,
        default_effort: null,
        updated_at: new Date('2026-11-28T00:00:00Z'),
      }
      const adminPricing: ModelPricing = { ...flashPricing, model_id: 'deepseek-v4-pro', visibility: 'admin' }
      const oauthPricing: ModelPricing = { ...flashPricing, model_id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', visibility: 'public' }
      const pricing = new PricingCache()
      pricing._setForTests([flashPricing, adminPricing, oauthPricing])

      let reserveCalls = 0
      let releaseReservationCalls = 0
      let reserveGate: (() => Promise<void>) | null = null
      const preCheckRedis: PreCheckRedis = {
        async atomicReserve(input) {
          reserveCalls += 1
          if (reserveGate) await reserveGate()
          if (input.balance <= 0n) return { ok: false, locked: 0n, needed: BigInt(input.maxCost) }
          return { ok: true, locked: BigInt(input.maxCost), needed: BigInt(input.maxCost) }
        },
        async releaseReservation() {
          releaseReservationCalls += 1
          return true
        },
      }
      let rlCount = 0
      const rateLimitRedis: RateLimitRedis = {
        async incr() { rlCount += 1; return rlCount },
        async expire() { return 1 },
      }
      let oauthReleased = 0
      const scheduler = {
        async pick(): Promise<PickResult> {
          return {
            account_id: 7n,
            slotId: 'slot-oauth-test-1',
            plan: 'max',
            token: Buffer.from('oauth-test-access-token', 'utf8'),
            refresh: null,
            expires_at: new Date(Date.now() + 3_600_000),
            egress_proxy: null,
            egress_target: null,
            egress_proxy_id: null,
            egress_host_uuid: null,
            pinned_user_id: 'a'.repeat(64),
            account_uuid: null,
            persona: generatePersona(),
          }
        },
        async release() { oauthReleased += 1 },
      } as unknown as AccountScheduler
      const costCreditsCalls: Array<{ requestId: string; userId: string; costCredits: string; sessionId?: string | null }> = []

      const realPort = createSiteVisitorAiPort({
        pgPool: billingPool,
        cfg: { PLATFORM_HMAC_SECRET: 'test-platform-hmac-secret-0123456789abcdef' },
        pricing,
        preCheckRedis,
        scheduler,
        rateLimitRedis,
        staticProviderKeys: { opencodego: 'test-go-key', deepseek: 'test-ds-key' },
        apiKeyPoolEnabled: false,
        upstreamEndpoint: upstreamUrl,
        maxConcurrentPerUid: 1,
        loadUserModelAuthz: async () => ({ role: 'user', grantedModelIds: new Set(), deniedModelIds: new Set() }),
        appendCostCredits: async (requestId, userId, costCredits, sessionId) => {
          costCreditsCalls.push({ requestId, userId, costCredits, sessionId })
        },
        fetchImpl: (_input, init) => fetch(upstreamUrl, init),
      })

      const prevPort = aiPortActive
      aiPortActive = realPort
      setClaudeIdentityGuardRuntimeForTest({ enabled: false })
      try {
        // R2-2: profile-only login token rejected 403 VISITOR_AI_SCOPE_REQUIRED BEFORE preCheck/upstream
        const reserveBeforeScopeDeny = reserveCalls
        const scopeDenied = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
          method: 'POST',
          headers: { Origin: 'https://demo-app.congjianai.com', Authorization: `Bearer ${profileOnlyToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'should not spend credits' }] }),
        })
        assert.equal(scopeDenied.status, 403)
        assert.equal(((await scopeDenied.json()) as { error: { code: string } }).error.code, 'VISITOR_AI_SCOPE_REQUIRED')
        assert.equal(reserveCalls, reserveBeforeScopeDeny, 'profile-only token must never reach preCheck')

        // 1. JSON mode end-to-end
        const jsonRes = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
          method: 'POST',
          headers: { Origin: 'https://demo-app.congjianai.com', Authorization: `Bearer ${visitorToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: [
              { role: 'system', content: 'Be brief' },
              { role: 'user', content: 'Say hello' },
            ],
            max_tokens: 256,
          }),
        })
        assert.equal(jsonRes.status, 200)
        assert.equal(jsonRes.headers.get('access-control-allow-origin'), 'https://demo-app.congjianai.com')
        const jsonBody = (await jsonRes.json()) as {
          object: string
          choices: Array<{ message: { role: string; content: string }; finish_reason: string }>
          usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
        }
        assert.equal(jsonBody.object, 'chat.completion')
        assert.equal(jsonBody.choices[0]!.message.content, 'Hello Clarvy!')
        assert.equal(jsonBody.choices[0]!.finish_reason, 'stop')
        assert.equal(jsonBody.usage.prompt_tokens, 120)
        assert.equal(jsonBody.usage.completion_tokens, 45)
        assert.equal(upstreamRequests[0]!.system, 'Be brief')
        assert.equal(upstreamRequests[0]!.max_tokens, 256)
        assert.deepEqual(upstreamRequests[0]!.thinking, { type: 'disabled' }, 'default visitor route must disable hidden thinking unless caller opts in')
        assert.equal(costCreditsCalls.length, 1)
        assert.equal(costCreditsCalls[0]!.userId, '2')
        assert.equal(costCreditsCalls[0]!.sessionId, 'site:demo-app')
        assert.ok(billingPool.queries.some((q) => /INSERT INTO credit_ledger/i.test(q.sql)))

        // R2-1: OAuth route preserves fp3 protocol envelope with isolated empty context (NO user.md / Memory Index / Skills)
        const reqCountBeforeOauth = upstreamRequests.length
        const oauthRes = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
          method: 'POST',
          headers: { Origin: 'https://demo-app.congjianai.com', Authorization: `Bearer ${visitorToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'claude-sonnet-4-6',
            messages: [
              { role: 'system', content: 'Site assistant' },
              { role: 'user', content: 'hello oauth' },
            ],
          }),
        })
        assert.equal(oauthRes.status, 200)
        assert.equal(oauthReleased, 1)
        const oauthOutbound = upstreamRequests[reqCountBeforeOauth]!
        assert.equal(oauthOutbound.max_tokens, 128_000, 'omitted max_tokens must use model native output limit (128k for claude-sonnet-4-6)')
        assert.equal(oauthOutbound.thinking, undefined, 'explicit non-default model must not force thinking:disabled')
        assert.ok(Array.isArray(oauthOutbound.system), 'OAuth route must emit structured protocol envelope system blocks')
        const systemText = (oauthOutbound.system as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n')
        assert.ok(systemText.includes('x-anthropic-billing-header: cc_version='), 'fp3 protocol envelope must be preserved')
        assert.ok(systemText.includes('[platform-context-unavailable]'), 'isolated context must inject PLATFORM_CONTEXT_UNAVAILABLE')
        assert.ok(!systemText.includes('## User'), 'must never leak personal user.md profile')
        assert.ok(!systemText.includes('## Memory Index'), 'must never leak personal memory index')
        assert.ok(!systemText.includes('## Skills'), 'must never leak personal skills')

        // 2. SSE streaming mode end-to-end (default route omits max_tokens -> native 384k cap)
        const reqCountBeforeSse = upstreamRequests.length
        const sseRes = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
          method: 'POST',
          headers: { Origin: 'https://demo-app.congjianai.com', Authorization: `Bearer ${visitorToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'stream please' }], stream: true }),
        })
        assert.equal(sseRes.status, 200)
        assert.match(sseRes.headers.get('content-type') ?? '', /^text\/event-stream/)
        const sseText = await sseRes.text()
        assert.ok(sseText.includes('"object":"chat.completion.chunk"'))
        assert.ok(sseText.includes('Hello '))
        assert.ok(sseText.includes('Clarvy!'))
        assert.ok(sseText.includes('data: [DONE]'))
        assert.equal(upstreamRequests[reqCountBeforeSse]!.max_tokens, 384_000, 'default deepseek-v4-flash must use native 384k output cap')
        assert.deepEqual(upstreamRequests[reqCountBeforeSse]!.thinking, { type: 'disabled' })
        assert.equal(costCreditsCalls.length, 3)

        // 2b. thinking_delta passthrough (SSE delta.reasoning_content + JSON message.reasoning_content) + explicit large max_tokens & thinking
        upstreamMode = 'thinking_and_text'
        const reqCountBeforeThink = upstreamRequests.length
        const thinkSseRes = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
          method: 'POST',
          headers: { Origin: 'https://demo-app.congjianai.com', Authorization: `Bearer ${visitorToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: [{ role: 'user', content: 'derive' }],
            max_tokens: 32_768,
            thinking: { type: 'enabled', budget_tokens: 16_000 },
            stream: true,
          }),
        })
        assert.equal(thinkSseRes.status, 200)
        const thinkSseText = await thinkSseRes.text()
        assert.ok(thinkSseText.includes('"reasoning_content":"Step 1. "'), 'SSE must forward thinking_delta as delta.reasoning_content')
        assert.ok(thinkSseText.includes('"reasoning_content":"Step 2."'))
        assert.ok(thinkSseText.includes('"content":"Hello "'))
        assert.equal(upstreamRequests[reqCountBeforeThink]!.max_tokens, 32_768, 'explicit max_tokens > 4096 must never be downgraded')
        assert.deepEqual(upstreamRequests[reqCountBeforeThink]!.thinking, { type: 'enabled', budget_tokens: 16_000 })

        const thinkJsonRes = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
          method: 'POST',
          headers: { Origin: 'https://demo-app.congjianai.com', Authorization: `Bearer ${visitorToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: [{ role: 'user', content: 'derive json' }],
            max_completion_tokens: 65_536,
            stream: false,
          }),
        })
        assert.equal(thinkJsonRes.status, 200)
        const thinkJsonBody = (await thinkJsonRes.json()) as {
          choices: Array<{ message: { role: string; content: string; reasoning_content?: string } }>
        }
        assert.equal(thinkJsonBody.choices[0]!.message.reasoning_content, 'Step 1. Step 2.')
        assert.equal(thinkJsonBody.choices[0]!.message.content, 'Hello Clarvy!')
        assert.equal(upstreamRequests[reqCountBeforeThink + 1]!.max_tokens, 65_536)
        upstreamMode = 'ok'

        // 2c. Model-native max_tokens resolution (including OpenCode Go bridge caps) & parameter validation invariants
        assert.ok(VISITOR_AI_MAX_WALL_MS < 300_000, 'visitor AI wall cap must stay strictly below preCheck 300s reservation TTL')
        assert.equal(resolveVisitorMaxTokens('deepseek-v4-flash'), 384_000)
        assert.equal(resolveVisitorMaxTokens('deepseek-v4-flash', 200_000), 200_000)
        assert.equal(resolveVisitorMaxTokens('deepseek-v4-flash', 500_000), 384_000)
        assert.equal(resolveVisitorMaxTokens('kimi-k2.7-code'), 32_768)
        assert.equal(resolveVisitorMaxTokens('kimi-k2.7-code', 65_536), 32_768)
        assert.equal(resolveVisitorMaxTokens('glm-5.3-go'), 32_000)
        assert.equal(resolveVisitorMaxTokens('opencode-grok-4.7'), 32_000)
        assert.equal(resolveVisitorMaxTokens('MiniMax-M4'), 262_144)
        assert.equal(resolveVisitorMaxTokens('k3-256k', undefined, 2_000), 260_144)
        assert.equal(resolveVisitorMaxTokens('claude-sonnet-4-6'), 128_000)
        assert.equal(resolveVisitorMaxTokens('future-unknown-model'), 65_536)
        assert.equal(resolveVisitorMaxTokens('future-unknown-model', 200_000), 200_000)
        const parsedParams = parseVisitorAiParams({
          messages: [{ role: 'user', content: 'hi' }],
          max_tokens: 131_072,
          reasoning_effort: 'high',
        })
        assert.equal(parsedParams.maxTokens, 131_072)
        assert.equal(parsedParams.reasoningEffort, 'high')
        assert.throws(
          () => parseVisitorAiParams({ messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'bogus' } }),
          /thinking\.type/,
        )
        assert.throws(
          () => parseVisitorAiParams({ messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'ultra' }),
          /reasoning_effort/,
        )

        // 2d. Control-plane bounded JSON collector & unified idle/wall timeout enforcement (isolated so timeout & byte cap never race)
        const baseBoundedDeps = {
          pgPool: billingPool,
          cfg: { PLATFORM_HMAC_SECRET: 'test-platform-hmac-secret-0123456789abcdef' },
          pricing,
          preCheckRedis,
          scheduler,
          rateLimitRedis,
          staticProviderKeys: { opencodego: 'test-go-key', deepseek: 'test-ds-key' },
          apiKeyPoolEnabled: false,
          upstreamEndpoint: upstreamUrl,
          maxConcurrentPerUid: 2,
          loadUserModelAuthz: async () => ({ role: 'user' as const, grantedModelIds: new Set<string>(), deniedModelIds: new Set<string>() }),
          appendCostCredits: async () => undefined,
          fetchImpl: (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => fetch(upstreamUrl, init),
        }
        const byteCapPort = createSiteVisitorAiPort({
          ...baseBoundedDeps,
          idleTimeoutMs: 5_000,
          maxWallMs: 10_000,
          maxJsonContentBytes: 8,
        })
        const oversizeJson = await byteCapPort.invokeChat({
          slug: 'demo-app', siteId: 'site-1', visitorUserId: 2, visitorSub: 'clv_sub',
          messages: [{ role: 'user', content: 'too large for 8-byte cap' }], stream: false,
        })
        assert.equal(oversizeJson.kind, 'json')
        assert.equal(oversizeJson.status, 502)
        assert.equal((oversizeJson.body as { error: { code: string } }).error.code, 'VISITOR_AI_RESPONSE_TOO_LARGE')

        const timeoutPort = createSiteVisitorAiPort({
          ...baseBoundedDeps,
          idleTimeoutMs: 80,
          maxWallMs: 500,
        })
        upstreamMode = 'stall_before_first'
        const stalledJson = await timeoutPort.invokeChat({
          slug: 'demo-app', siteId: 'site-1', visitorUserId: 2, visitorSub: 'clv_sub',
          messages: [{ role: 'user', content: 'stall json' }], stream: false,
        })
        assert.equal(stalledJson.kind, 'json')
        assert.equal(stalledJson.status, 504)
        assert.equal((stalledJson.body as { error: { code: string } }).error.code, 'UPSTREAM_TIMEOUT')

        const stalledPreHeaderSse = await timeoutPort.invokeChat({
          slug: 'demo-app', siteId: 'site-1', visitorUserId: 2, visitorSub: 'clv_sub',
          messages: [{ role: 'user', content: 'stall before headers' }], stream: true,
        })
        assert.equal(stalledPreHeaderSse.kind, 'json')
        assert.equal(stalledPreHeaderSse.status, 504)
        assert.equal((stalledPreHeaderSse.body as { error: { code: string } }).error.code, 'UPSTREAM_TIMEOUT')

        upstreamMode = 'stall_mid_stream'
        const stalledSse = await timeoutPort.invokeChat({
          slug: 'demo-app', siteId: 'site-1', visitorUserId: 2, visitorSub: 'clv_sub',
          messages: [{ role: 'user', content: 'stall mid sse' }], stream: true,
        })
        assert.equal(stalledSse.kind, 'sse')
        let stalledSseOut = ''
        for await (const ch of stalledSse.stream) stalledSseOut += typeof ch === 'string' ? ch : Buffer.from(ch).toString('utf8')
        assert.ok(stalledSseOut.includes('UPSTREAM_TIMEOUT'), 'stalled SSE must emit UPSTREAM_TIMEOUT error frame')
        assert.ok(!stalledSseOut.includes('data: [DONE]'), 'stalled SSE must not emit [DONE]')
        upstreamMode = 'ok'

        // R2-4: mid-stream event: error AFTER partial text_delta MUST fail JSON (502) and emit SSE error without [DONE]/stop
        upstreamMode = 'mid_error'
        const midErrJson = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
          method: 'POST',
          headers: { Origin: 'https://demo-app.congjianai.com', Authorization: `Bearer ${visitorToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'mid err json' }], stream: false }),
        })
        assert.equal(midErrJson.status, 502)
        const midErrBody = (await midErrJson.json()) as { error: { code: string; message: string } }
        assert.equal(midErrBody.error.code, 'UPSTREAM_STREAM_INTERRUPTED')

        const midErrSse = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
          method: 'POST',
          headers: { Origin: 'https://demo-app.congjianai.com', Authorization: `Bearer ${visitorToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'mid err sse' }], stream: true }),
        })
        assert.equal(midErrSse.status, 200)
        const midErrSseText = await midErrSse.text()
        assert.ok(midErrSseText.includes('event: error'), 'SSE must emit event: error on mid-stream interruption')
        assert.ok(midErrSseText.includes('UPSTREAM_STREAM_INTERRUPTED'))
        assert.ok(!midErrSseText.includes('data: [DONE]'), 'SSE must not emit [DONE] after error')
        assert.ok(!midErrSseText.includes('"finish_reason":"stop"'), 'SSE must not emit finish_reason:stop after error')
        upstreamMode = 'ok'

        // R2-3a: pre-aborted signal returns 499 immediately without reserving credits or calling upstream
        const preAbortedAc = new AbortController()
        preAbortedAc.abort()
        const upBeforePreAbort = upstreamRequests.length
        const preAbortedRes = await realPort.invokeChat(
          { slug: 'demo-app', siteId: 'site-1', visitorUserId: 2, visitorSub: 'clv_sub', messages: [{ role: 'user', content: 'cancelled' }] },
          preAbortedAc.signal,
        )
        assert.equal(preAbortedRes.kind, 'json')
        assert.equal(preAbortedRes.status, 499)
        assert.equal(upstreamRequests.length, upBeforePreAbort)

        // R2-3b: abort DURING preCheck releases reservation & concurrency slot without calling upstream
        const precheckAbortAc = new AbortController()
        const relBeforePrecheckAbort = releaseReservationCalls
        const upBeforePrecheckAbort = upstreamRequests.length
        reserveGate = async () => {
          precheckAbortAc.abort()
          await new Promise((r) => setTimeout(r, 15))
        }
        const precheckAbortedRes = await realPort.invokeChat(
          { slug: 'demo-app', siteId: 'site-1', visitorUserId: 2, visitorSub: 'clv_sub', messages: [{ role: 'user', content: 'abort in precheck' }] },
          precheckAbortAc.signal,
        )
        reserveGate = null
        assert.equal(precheckAbortedRes.kind, 'json')
        assert.equal(precheckAbortedRes.status, 499)
        assert.equal(upstreamRequests.length, upBeforePrecheckAbort, 'aborted precheck must not dispatch upstream')
        assert.ok(releaseReservationCalls > relBeforePrecheckAbort, 'aborted precheck must release reservation')

        // R2-3c: abort BEFORE first upstream chunk releases reservation & concurrency slot (maxConcurrentPerUid=1)
        upstreamMode = 'stall_before_first'
        const stallAbortAc = new AbortController()
        const relBeforeStallAbort = releaseReservationCalls
        setTimeout(() => stallAbortAc.abort(), 30)
        const stallAbortedRes = await realPort.invokeChat(
          { slug: 'demo-app', siteId: 'site-1', visitorUserId: 2, visitorSub: 'clv_sub', messages: [{ role: 'user', content: 'abort before first chunk' }] },
          stallAbortAc.signal,
        )
        upstreamMode = 'ok'
        assert.equal(stallAbortedRes.kind, 'json')
        assert.equal(stallAbortedRes.status, 499)
        assert.ok(releaseReservationCalls > relBeforeStallAbort, 'aborted stalled stream must release reservation')

        // Verify same visitorUserId=2 is NOT stuck on maxConcurrentPerUid=1 slot after aborts!
        const afterAbortOk = await realPort.invokeChat({
          slug: 'demo-app', siteId: 'site-1', visitorUserId: 2, visitorSub: 'clv_sub',
          messages: [{ role: 'user', content: 'slot is free' }],
        })
        assert.equal(afterAbortOk.kind, 'json')
        assert.equal(afterAbortOk.status, 200)

        // 3. Unauthorized admin-only model rejected 403 via real authorizeProxyIdentity
        const deniedRes = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
          method: 'POST',
          headers: { Origin: 'https://demo-app.congjianai.com', Authorization: `Bearer ${visitorToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-v4-pro', messages: [{ role: 'user', content: 'admin model' }] }),
        })
        assert.equal(deniedRes.status, 403)

        // 4. Zero balance rejected 402 via real preCheck
        userCredits = 0n
        const poorRes = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
          method: 'POST',
          headers: { Origin: 'https://demo-app.congjianai.com', Authorization: `Bearer ${visitorToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'broke' }] }),
        })
        assert.equal(poorRes.status, 402)
      } finally {
        resetClaudeIdentityGuardForTest()
        aiPortActive = prevPort
        resetPool()
        upstreamServer.closeAllConnections?.()
        await new Promise<void>((r) => upstreamServer.close(() => r()))
      }

      // Also confirm CORS / banned-user / missing-port / rate-limit guards
      const noTok = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
        method: 'POST', headers: { Origin: 'https://demo-app.congjianai.com', 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(noTok.status, 401)

      harness.setUserActive(2, false)
      const banned = await fetch(`${baseUrl}/api/sites/demo-app/visitor-ai`, {
        method: 'POST',
        headers: { Origin: 'https://demo-app.congjianai.com', Authorization: `Bearer ${visitorToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(banned.status, 403)
      harness.setUserActive(2, true)

      const noPortSvc = new SitesService({
        enabled: true, baseDomain: 'congjianai.com', edgeSecret: EDGE_SECRET,
        repo: harness.repo, overhaulRepo: harness.overhaulRepo, edge: harness.edge,
      })
      await assert.rejects(
        () => noPortSvc.invokeVisitorAi({
          slug: 'demo-app', origin: 'https://demo-app.congjianai.com', visitorToken,
          body: { messages: [{ role: 'user', content: 'hi' }] }, verifyActiveUser: async () => true,
        }),
        (err: unknown) => err instanceof SitesError && err.code === 'VISITOR_AI_UPSTREAM_UNAVAILABLE' && err.status === 503,
      )
    })

    test('Blockers #11, #13 & #15: Cron PG error recovery, Logs/DB/Backup, siteId attribution isolation across rename/recreate & authenticated-only signup/active', async () => {
      harness.edgeState.logs.push(
        { id: 'l-json-pw', ts: '2026-11-28T00:02:00.000Z', stream: 'stdout', level: 'info', message: '{"password":"SyntheticPassword123"}' },
        { id: 'l-json-ck', ts: '2026-11-28T00:02:01.000Z', stream: 'stdout', level: 'info', message: '{"cookie":"session=SyntheticSession123"}' },
        { id: 'l-hdr-ck', ts: '2026-11-28T00:02:02.000Z', stream: 'stderr', level: 'error', message: 'Cookie: theme=dark; sid=SyntheticSession123' },
      )
      const logsRes = await fetch(`${baseUrl}/api/sites/demo-app/logs?limit=50&level=error`, { headers: { Authorization: `Bearer ${ownerJwt}` } })
      assert.equal(logsRes.status, 200)
      const errorLogs = ((await logsRes.json()) as { logs: SiteRuntimeLogEntry[] }).logs
      assert.equal(errorLogs.length, 2)
      const allLogsRes = await fetch(`${baseUrl}/api/sites/demo-app/logs?limit=50&level=all`, { headers: { Authorization: `Bearer ${ownerJwt}` } })
      assert.equal(allLogsRes.status, 200)
      const allMemberLogs = ((await allLogsRes.json()) as { logs: SiteRuntimeLogEntry[] }).logs
      assert.equal(allMemberLogs.length, 5)
      for (const entry of allMemberLogs) {
        assert.equal(entry.message.includes('SyntheticPassword123'), false, entry.message)
        assert.equal(entry.message.includes('SyntheticSession123'), false, entry.message)
      }

      const writeBlocked = await fetch(`${baseUrl}/api/sites/demo-app/db/query`, {
        method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: 'DELETE FROM users' }),
      })
      assert.equal(writeBlocked.status, 400)

      const qRes = await fetch(`${baseUrl}/api/sites/demo-app/db/query`, {
        method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT id, name FROM users', limit: 2 }),
      })
      const qJson = (await qRes.json()) as { result: { rowCount: number; truncated: boolean } }
      assert.equal(harness.edgeState.lastSqlCall?.readOnly, true)
      assert.equal(qJson.result.rowCount, 2)
      assert.equal(qJson.result.truncated, true)

      const bRes = await fetch(`${baseUrl}/api/sites/demo-app/db/backup`, { headers: { Authorization: `Bearer ${ownerJwt}` } })
      assert.equal(bRes.status, 200)
      assert.ok(Buffer.from(await bRes.arrayBuffer()).equals(harness.edgeState.backupBytes))

      const created = (await (await fetch(`${baseUrl}/api/sites/demo-app/cron`, {
        method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Daily refresh', cronExpr: '*/15 * * * *', path: '/api/__cron/refresh' }),
      })).json()) as { job: { id: string }; jobs: unknown[] }
      assert.equal(created.jobs.length, 1)

      // B13: first PG claim failure caught without unhandledRejection, next tick recovers!
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
      process.on('unhandledRejection', onUnhandled)
      try {
        harness.forceJobDue(created.job.id)
        harness.setClaimDueCronErrorOnce(new Error('PG connection terminated unexpectedly'))
        assert.equal(await service.runDueCronTick(), 0)
        const beforeCalls = harness.edgeState.cronCalls.length
        assert.equal(await service.runDueCronTick(), 1)
        assert.equal(harness.edgeState.cronCalls.length, beforeCalls + 1)
        assert.equal(unhandled.length, 0)
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }

      // B15 + R2-7: anonymous click allowed; anonymous signup/active REJECTED 401; inactive user REJECTED 403
      const anonClick = await fetch(`${baseUrl}/api/sites/referrals/track`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'demo-app', slot: 'hero-cta', eventType: 'click', visitorKey: 'v1' }),
      })
      assert.equal(anonClick.status, 200)

      for (const forbiddenEvt of ['signup', 'active'] as const) {
        const anonRes = await fetch(`${baseUrl}/api/sites/referrals/track`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slug: 'demo-app', slot: 'hero-cta', eventType: forbiddenEvt }),
        })
        assert.equal(anonRes.status, 401, `anonymous ${forbiddenEvt} must be 401`)
      }

      harness.setUserActive(2, false)
      const inactiveSignup = await fetch(`${baseUrl}/api/sites/referrals/track`, {
        method: 'POST', headers: { Authorization: `Bearer ${visitorJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'demo-app', slot: 'hero-cta', eventType: 'signup', visitorKey: 'v1' }),
      })
      assert.equal(inactiveSignup.status, 403)
      harness.setUserActive(2, true)

      // R2-7(1): Existing old account (created 1 day ago) logging in & reporting signup -> recorded: false!
      const oldAcctSignup = await fetch(`${baseUrl}/api/sites/referrals/track`, {
        method: 'POST', headers: { Authorization: `Bearer ${visitorJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'demo-app', slot: 'hero-cta', eventType: 'signup', visitorKey: 'v1' }),
      })
      assert.equal(oldAcctSignup.status, 200)
      assert.deepEqual(await oldAcctSignup.json(), { ok: true, recorded: false })

      // R2-7(2): Freshly registered user (user 3, created AFTER click 'v1') reporting signup -> recorded: true (and deduplicated!)
      harness.setUserCreatedAt(3, new Date())
      harness.setUserRealActivity(3, false)
      const newSignup1 = await fetch(`${baseUrl}/api/sites/referrals/track`, {
        method: 'POST', headers: { Authorization: `Bearer ${newUserJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'demo-app', slot: 'tampered-slot', eventType: 'signup', visitorKey: 'v1' }),
      })
      assert.equal(newSignup1.status, 200)
      assert.deepEqual(await newSignup1.json(), { ok: true, recorded: true })

      const newSignupDup = await fetch(`${baseUrl}/api/sites/referrals/track`, {
        method: 'POST', headers: { Authorization: `Bearer ${newUserJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'demo-app', slot: 'hero-cta', eventType: 'signup', visitorKey: 'v1' }),
      })
      assert.equal(newSignupDup.status, 200)
      assert.deepEqual(await newSignupDup.json(), { ok: true, recorded: false })

      // R2-7(3): Newly registered user with ZERO chat/creation activity calling active -> recorded: false!
      const prematureActive = await fetch(`${baseUrl}/api/sites/referrals/track`, {
        method: 'POST', headers: { Authorization: `Bearer ${newUserJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'demo-app', slot: 'hero-cta', eventType: 'active', visitorKey: 'v1' }),
      })
      assert.equal(prematureActive.status, 200)
      assert.deepEqual(await prematureActive.json(), { ok: true, recorded: false })

      // R2-7(4): After real chat/usage activity, active records once (reusing original click slot 'hero-cta') & deduplicates!
      harness.setUserRealActivity(3, true)
      const realActive1 = await fetch(`${baseUrl}/api/sites/referrals/track`, {
        method: 'POST', headers: { Authorization: `Bearer ${newUserJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'demo-app', slot: 'tampered-slot', eventType: 'active', visitorKey: 'v1' }),
      })
      assert.equal(realActive1.status, 200)
      assert.deepEqual(await realActive1.json(), { ok: true, recorded: true })
      assert.equal(await service.recordReferredUserActivation(3), false, 'duplicate server activation must be idempotent')

      const attrBefore = (await (await fetch(`${baseUrl}/api/sites/demo-app/attribution?days=30`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      })).json()) as { attribution: SiteAttributionSummary }
      assert.equal(attrBefore.attribution.clicks, 1)
      assert.equal(attrBefore.attribution.signups, 1)
      assert.equal(attrBefore.attribution.activeUsers, 1)
      assert.deepEqual(attrBefore.attribution.bySlot, [{ slot: 'hero-cta', clicks: 1, signups: 1, activeUsers: 1 }])

      // B11: rename site -> history stays with immutable site_id; new site reusing old slug starts at zero!
      harness.renameSiteDirect('demo-app', 'demo-renamed')
      const attrAfterRename = (await (await fetch(`${baseUrl}/api/sites/demo-renamed/attribution?days=30`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      })).json()) as { attribution: SiteAttributionSummary }
      assert.equal(attrAfterRename.attribution.clicks, 1)
      assert.equal(attrAfterRename.attribution.signups, 1)
      assert.equal(attrAfterRename.attribution.activeUsers, 1)

      const analyticsRenamed = (await (await fetch(`${baseUrl}/api/sites/demo-renamed/analytics?days=30`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      })).json()) as { analytics: { attribution?: SiteAttributionSummary } }
      assert.equal(analyticsRenamed.analytics.attribution?.signups, 1)

      // New site created with old slug 'demo-app' gets a brand-new siteId and ZERO inherited attribution
      const b64 = (obj: object) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
      const recreateRes = await fetch(`${baseUrl}/internal/v3/sites/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${containerToken}`, 'x-oc-site-meta': b64({ slug: 'demo-app', title: 'New Demo' }) },
        body: new Uint8Array(makeBundle('<h1>brand new</h1>', false)),
      })
      assert.equal(recreateRes.status, 200)
      const attrReused = (await (await fetch(`${baseUrl}/api/sites/demo-app/attribution?days=30`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      })).json()) as { attribution: SiteAttributionSummary }
      assert.equal(attrReused.attribution.clicks, 0)
      assert.equal(attrReused.attribution.signups, 0)
      assert.equal(attrReused.attribution.activeUsers, 0)
      assert.deepEqual(attrReused.attribution.bySlot, [])
    })

    test('Steward B1 & B2: dual-slot standby zero-claim + leader handoff drain, and mid-run schedule edit preserves new nextRunAt', async () => {
      // 1) createSitesFromConfig must NOT eagerly start background cron loop on standby slots
      let standbyPoolQueries = 0
      const standbyPool = {
        query: async () => { standbyPoolQueries += 1; return { rows: [], rowCount: 0 } },
        connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => {} }),
      } as unknown as Pool
      const standbySvc = createSitesFromConfig(
        {
          OC_SITES_ENABLED: true,
          OC_SITES_BASE_DOMAIN: 'congjianai.com',
          OC_SITES_MAX_PER_USER: 10,
          OC_SITES_MAX_SITE_BYTES: 25 * 1024 * 1024,
          OC_SITES_EDGE_PUSH_URL: 'http://127.0.0.1:9',
          OC_SITES_EDGE_SECRET: EDGE_SECRET,
        } as never,
        standbyPool,
      )
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(standbyPoolQueries, 0, 'standby slot must never claim due cron jobs without leader scheduler start')
      standbySvc.stopCronLoop()

      // 2) Dual-slot leader handoff: slot A runs, drains in-flight job on stop(), then never claims again while slot B takes over
      const dualHarness = createFakeHarness()
      const b64 = (obj: object) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
      let slotAClaims = 0
      let slotBClaims = 0
      let inFlightFinished = false
      let releaseEdgeRun: (() => void) | null = null
      let edgeEnteredResolve: (() => void) | null = null
      const edgeEntered = new Promise<void>((r) => { edgeEnteredResolve = r })

      const makeSlotService = (onClaim: () => void) =>
        new SitesService({
          enabled: true,
          baseDomain: 'congjianai.com',
          edgeSecret: EDGE_SECRET,
          repo: dualHarness.repo,
          overhaulRepo: {
            ...dualHarness.overhaulRepo,
            async claimDueCronJobs(limit, now) {
              onClaim()
              return dualHarness.overhaulRepo.claimDueCronJobs(limit, now)
            },
          },
          edge: {
            ...dualHarness.edge,
            async invokeSiteCron(args) {
              edgeEnteredResolve?.()
              if (releaseEdgeRun) {
                await new Promise<void>((r) => { releaseEdgeRun = r })
                releaseEdgeRun = null
              }
              inFlightFinished = true
              return dualHarness.edge.invokeSiteCron!(args)
            },
          },
        })

      const slotAService = makeSlotService(() => { slotAClaims += 1 })
      const slotBService = makeSlotService(() => { slotBClaims += 1 })
      await slotAService.publishSite(1, { gzippedBundle: makeBundle('<h1>cron</h1>', true), slug: 'handoff-site' })
      const { job: handoffJob } = await slotAService.upsertCronJob(1, 'handoff-site', {
        name: 'Sync', cronExpr: '*/15 * * * *', path: '/api/__cron/sync',
      })
      dualHarness.forceJobDue(handoffJob.id)
      releaseEdgeRun = () => {}

      const leaderHandleA = startSiteCronScheduler(slotAService, { intervalMs: 1_000 })
      // Trigger tick while leader A is active; slot B is standby (no scheduler started -> 0 claims)
      const tickAPromise = slotAService.runDueCronTick(new Date(), { fromScheduler: true })
      await edgeEntered
      assert.equal(slotBClaims, 0, 'standby slot B must have zero claims while slot A is leader')

      // Initiate leader handoff on A while edge invocation is still in flight: stop() must wait for drain!
      let stopResolved = false
      const stopPromise = leaderHandleA.stop().then(() => { stopResolved = true })
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(stopResolved, false, 'leader stop() must wait for in-flight cron invocation to drain')
      ;(releaseEdgeRun as () => void)()
      await Promise.all([tickAPromise, stopPromise])
      assert.equal(stopResolved, true)
      assert.equal(inFlightFinished, true)

      const claimsAfterStopA = slotAClaims
      // Even if a stray scheduler tick fires on A after stop(), fromScheduler guard prevents claiming
      assert.equal(await slotAService.runDueCronTick(new Date(), { fromScheduler: true }), 0)
      assert.equal(slotAClaims, claimsAfterStopA, 'demoted slot A must never claim again after handoff')

      // Promote slot B -> slot B claims and executes cleanly
      dualHarness.forceJobDue(handoffJob.id)
      const leaderHandleB = startSiteCronScheduler(slotBService, { intervalMs: 1_000 })
      assert.equal(await slotBService.runDueCronTick(), 1)
      assert.equal(slotBClaims, 1)
      await leaderHandleB.stop()

      // 3) Steward B2: claim -> user edits cronExpr while execution is in flight -> old execution finishes -> new nextRunAt preserved!
      // Verify BOTH on service layer AND on createPgSitesOverhaulRepo SQL guard!
      let resumeSlowCron!: () => void
      let slowCronStarted!: () => void
      const slowCronEntered = new Promise<void>((r) => { slowCronStarted = r })
      const raceHarness = createFakeHarness()
      const raceSvc = new SitesService({
        enabled: true,
        baseDomain: 'congjianai.com',
        edgeSecret: EDGE_SECRET,
        repo: raceHarness.repo,
        overhaulRepo: raceHarness.overhaulRepo,
        edge: {
          ...raceHarness.edge,
          async invokeSiteCron(args) {
            slowCronStarted()
            await new Promise<void>((r) => { resumeSlowCron = r })
            return raceHarness.edge.invokeSiteCron!(args)
          },
        },
      })
      await raceSvc.publishSite(1, { gzippedBundle: makeBundle('<h1>race</h1>', true), slug: 'race-site' })
      const { job: initialJob } = await raceSvc.upsertCronJob(1, 'race-site', {
        name: 'RaceJob', cronExpr: '*/5 * * * *', path: '/api/__cron/race',
      })
      raceHarness.forceJobDue(initialJob.id)
      const inFlightTick = raceSvc.runDueCronTick(new Date())
      await slowCronEntered

      // User updates schedule to '0 6 * * *' while old '*/5 * * * *' run is mid-flight!
      const { job: editedJob } = await raceSvc.upsertCronJob(1, 'race-site', {
        id: initialJob.id, name: 'RaceJob', cronExpr: '0 6 * * *', path: '/api/__cron/race', enabled: true,
      })
      const userSavedNextRunAt = editedJob.nextRunAt
      assert.ok(userSavedNextRunAt, 'updated schedule must compute new nextRunAt')

      resumeSlowCron()
      await inFlightTick

      const [afterJob] = await raceSvc.listCronJobs(1, 'race-site')
      assert.equal(afterJob!.lastStatus, 200, 'completed run status must still be recorded')
      assert.equal(afterJob!.cronExpr, '0 6 * * *')
      assert.equal(afterJob!.nextRunAt, userSavedNextRunAt, 'old execution must NOT overwrite user-edited nextRunAt')

      // Direct stateful mock-PG verification of createPgSitesOverhaulRepo SQL conditional CASE guard
      let pgRow = {
        id: 'job-pg-1', site_id: 'site-pg-1', user_id: 1, slug: 'race-site', name: 'PgJob',
        cron_expr: '*/5 * * * *', path: '/api/__cron/p', enabled: true,
        last_run_at: null as Date | null, last_status: null as number | null,
        last_duration_ms: null as number | null, last_error: null as string | null,
        next_run_at: new Date('2026-11-28T09:55:00.000Z') as Date | null,
        created_at: new Date('2026-11-28T09:00:00.000Z'), updated_at: new Date('2026-11-28T09:00:00.000Z'),
      }
      const statefulPgClient = {
        async query(sql: string, params: unknown[] = []) {
          const norm = sql.trim().toUpperCase()
          if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') return { rows: [], rowCount: 0 }
          if (norm.startsWith('WITH DUE AS')) {
            pgRow = { ...pgRow, next_run_at: params[2] as Date }
            return { rows: [{ ...pgRow }], rowCount: 1 }
          }
          if (norm.startsWith('UPDATE USER_SITE_CRON_JOBS') && sql.includes('WHERE id = $1 AND site_id = $2')) {
            pgRow = {
              ...pgRow, name: params[2] as string, cron_expr: params[3] as string,
              path: params[4] as string, enabled: params[5] as boolean, next_run_at: params[6] as Date | null,
            }
            return { rows: [{ ...pgRow }], rowCount: 1 }
          }
          if (norm.startsWith('UPDATE USER_SITE_CRON_JOBS') && sql.includes('next_run_at IS NOT DISTINCT FROM $9')) {
            const checkGuard = Boolean(params[6])
            const expExpr = params[7] as string | null
            const expNext = params[8] as Date | null
            const unchanged =
              !checkGuard ||
              (pgRow.cron_expr === expExpr && (pgRow.next_run_at?.getTime() ?? null) === (expNext?.getTime() ?? null))
            pgRow = {
              ...pgRow,
              last_run_at: params[1] as Date,
              last_status: params[2] as number | null,
              last_duration_ms: params[3] as number,
              last_error: params[4] as string | null,
              next_run_at: !pgRow.enabled ? null : unchanged ? (params[5] as Date | null) : pgRow.next_run_at,
            }
            return { rows: [{ ...pgRow }], rowCount: 1 }
          }
          throw new Error(`unexpected SQL in pgCronRace test: ${sql}`)
        },
        release() {},
      }
      const pgRepo = createPgSitesOverhaulRepo({
        query: (sql: string, params?: unknown[]) => statefulPgClient.query(sql, params),
        connect: async () => statefulPgClient,
      } as unknown as Pool)
      const [claimedPgJob] = await pgRepo.claimDueCronJobs(1, new Date('2026-11-28T10:00:00.000Z'))
      const updatedScheduleDate = new Date('2026-11-29T06:00:00.000Z')
      await pgRepo.upsertCronJob({
        id: 'job-pg-1', siteId: 'site-pg-1', userId: 1, name: 'PgJob',
        cronExpr: '0 6 * * *', path: '/api/__cron/p', enabled: true, nextRunAt: updatedScheduleDate, maxJobsPerSite: 20,
      })
      const recordedPg = await pgRepo.recordCronRunResult({
        jobId: 'job-pg-1', status: 200, durationMs: 25, error: null,
        nextRunAt: new Date('2026-11-28T10:05:00.000Z'),
        expectedCronExpr: claimedPgJob!.cronExpr,
        expectedNextRunAt: claimedPgJob!.nextRunAt,
      })
      assert.equal(recordedPg!.nextRunAt?.toISOString(), updatedScheduleDate.toISOString())
      assert.equal(recordedPg!.lastStatus, 200)
    })

    test('Steward B3: bounded PassThrough backpressure pauses slow SSE reader, resumes on drain, and aborts cleanly on disconnect', async () => {
      let emittedChunks = 0
      let upstreamCancelled = false
      const totalChunks = 16
      const chunkText = 'X'.repeat(180)

      const bpPricing = new PricingCache()
      bpPricing._setForTests([{
        model_id: 'deepseek-v4-flash',
        display_name: 'DeepSeek V4 Flash',
        input_per_mtok: 100n,
        output_per_mtok: 500n,
        cache_read_per_mtok: 10n,
        cache_write_per_mtok: 100n,
        multiplier: '1.000',
        enabled: true,
        sort_order: 1,
        visibility: 'public',
        extra_system_prompt: null,
        default_effort: null,
        updated_at: new Date('2026-11-28T00:00:00Z'),
      }])
      const bpPool = createFakeBillingPool(() => 50_000n)
      setPoolOverride(bpPool)
      let bpReleased = 0
      const bpPreCheck: PreCheckRedis = {
        async atomicReserve(input) { return { ok: true, locked: BigInt(input.maxCost), needed: BigInt(input.maxCost) } },
        async releaseReservation() { bpReleased += 1; return true },
      }
      const bpRl: RateLimitRedis = { async incr() { return 1 }, async expire() { return 1 } }
      const bpSched = { async pick() { throw new Error('unused') }, async release() {} } as unknown as AccountScheduler

      const makeSlowUpstreamResponse = (signal?: AbortSignal | null) => {
        emittedChunks = 0
        upstreamCancelled = false
        const enc = new TextEncoder()
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            signal?.addEventListener('abort', () => {
              upstreamCancelled = true
              try { controller.error(new DOMException('Aborted', 'AbortError')) } catch {}
            }, { once: true })
            controller.enqueue(enc.encode(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_bp', model: 'deepseek-v4-flash', role: 'assistant', usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n\n`))
          },
          pull(controller) {
            if (signal?.aborted) {
              upstreamCancelled = true
              controller.error(new DOMException('Aborted', 'AbortError'))
              return
            }
            if (emittedChunks < totalChunks) {
              emittedChunks += 1
              controller.enqueue(enc.encode(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: `${emittedChunks}:${chunkText}` } })}\n\n`))
              return
            }
            controller.enqueue(enc.encode(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })}\n\n`))
            controller.enqueue(enc.encode(`event: message_stop\ndata: {"type":"message_stop"}\n\n`))
            controller.close()
          },
          cancel() { upstreamCancelled = true },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
      }

      const bpPort = createSiteVisitorAiPort({
        pgPool: bpPool,
        pricing: bpPricing,
        preCheckRedis: bpPreCheck,
        scheduler: bpSched,
        rateLimitRedis: bpRl,
        staticProviderKeys: { opencodego: 'k', deepseek: 'k' },
        apiKeyPoolEnabled: false,
        maxConcurrentPerUid: 1,
        responseHighWaterMarkBytes: 256,
        loadUserModelAuthz: async () => ({ role: 'user', grantedModelIds: new Set(), deniedModelIds: new Set() }),
        fetchImpl: async (_input, init) => makeSlowUpstreamResponse(init?.signal),
      })

      try {
        // Phase A: Slow reader pauses after 1st frame -> bounded 256B PassThrough fills -> upstream pull() pauses (< totalChunks)!
        const sse1 = await bpPort.invokeChat({
          slug: 'demo-app', siteId: 'site-1', visitorUserId: 2, visitorSub: 'clv_sub',
          stream: true, messages: [{ role: 'user', content: 'backpressure test' }],
        })
        assert.equal(sse1.kind, 'sse')
        const iter1 = sse1.stream[Symbol.asyncIterator]()
        const firstFrame = await iter1.next()
        assert.equal(firstFrame.done, false)
        await new Promise((r) => setTimeout(r, 50))
        const pausedAt = emittedChunks
        assert.ok(pausedAt < totalChunks, `upstream must pause under backpressure (emitted ${pausedAt} of ${totalChunks})`)

        // Resume reading -> drains PassThrough -> upstream resumes and emits all remaining chunks to [DONE]!
        const frames: string[] = [String(firstFrame.value)]
        while (true) {
          const next = await iter1.next()
          if (next.done) break
          frames.push(String(next.value))
        }
        assert.equal(emittedChunks, totalChunks, 'resumed slow reader must receive all upstream chunks')
        assert.ok(frames.join('').includes('data: [DONE]'))

        // Phase B: Slow reader pauses under backpressure, then disconnects -> upstream cancelled & concurrency slot freed!
        const disconnectAc = new AbortController()
        const relBefore = bpReleased
        const sse2 = await bpPort.invokeChat(
          {
            slug: 'demo-app', siteId: 'site-1', visitorUserId: 2, visitorSub: 'clv_sub',
            stream: true, messages: [{ role: 'user', content: 'disconnect while backpressured' }],
          },
          disconnectAc.signal,
        )
        assert.equal(sse2.kind, 'sse')
        const iter2 = sse2.stream[Symbol.asyncIterator]()
        await iter2.next()
        await new Promise((r) => setTimeout(r, 40))
        assert.ok(emittedChunks < totalChunks, 'second stream backpressured before disconnect')

        disconnectAc.abort()
        while (!(await iter2.next()).done) { /* drain until generator exits on abort */ }
        assert.equal(upstreamCancelled, true, 'disconnecting slow client must cancel upstream stream')
        assert.ok(bpReleased > relBefore, 'disconnecting slow client must release preCheck reservation')

        // Slot must be immediately usable for next call (maxConcurrentPerUid=1)
        const verifySlotFree = await bpPort.invokeChat({
          slug: 'demo-app', siteId: 'site-1', visitorUserId: 2, visitorSub: 'clv_sub',
          stream: false, messages: [{ role: 'user', content: 'slot free after backpressure disconnect' }],
        })
        assert.equal(verifySlotFree.kind, 'json')
        assert.equal(verifySlotFree.status, 200)
      } finally {
        resetPool()
      }
    })
  })
})
