import type { Pool, PoolClient } from 'pg'
import type {
  SiteAttributionSummary,
  SitePublicLookup,
  SiteReferralEventType,
  SiteSsoScope,
  StoredSiteCronJobRow,
  StoredSiteSsoCodeRow,
} from './siteOverhaulTypes.js'
import { SitesError, type SiteVisibility } from './types.js'

export interface SitesOverhaulRepo {
  getPublicSiteBySlug(slug: string): Promise<SitePublicLookup | null>
  getActiveUserProfile(
    userId: number,
  ): Promise<{ id: number; displayName: string | null; email: string } | null>
  listCronJobs(siteId: string): Promise<StoredSiteCronJobRow[]>
  getCronJob(siteId: string, jobId: string): Promise<StoredSiteCronJobRow | null>
  upsertCronJob(input: {
    id?: string
    siteId: string
    userId: number
    name: string
    cronExpr: string
    path: string
    enabled: boolean
    nextRunAt: Date | null
    maxJobsPerSite: number
  }): Promise<StoredSiteCronJobRow>
  deleteCronJob(siteId: string, jobId: string): Promise<boolean>
  claimDueCronJobs(
    limit: number,
    now?: Date,
  ): Promise<Array<StoredSiteCronJobRow & { slug: string }>>
  recordCronRunResult(input: {
    jobId: string
    status: number | null
    durationMs: number
    error: string | null
    nextRunAt: Date | null
    expectedCronExpr?: string
    expectedNextRunAt?: Date | null
    ranAt?: Date
  }): Promise<StoredSiteCronJobRow | null>
  recordReferralEvent(input: {
    siteId: string
    slug: string
    slot: string
    eventType: SiteReferralEventType
    visitorKey: string | null
    referredUserId: number | null
  }): Promise<boolean>
  recordReferredUserActivation(userId: number, siteId?: string): Promise<boolean>
  getSiteAttribution(siteId: string, days: number): Promise<SiteAttributionSummary>
  storeSsoCode(input: {
    codeHash: string
    siteId: string
    userId: number
    redirectOrigin: string
    codeChallenge: string | null
    scopes?: SiteSsoScope[]
    expiresAt: Date
  }): Promise<void>
  consumeSsoCode(codeHash: string, now?: Date): Promise<StoredSiteSsoCodeRow | null>
}

type SiteActiveUserProfile = NonNullable<Awaited<ReturnType<SitesOverhaulRepo['getActiveUserProfile']>>>
type DueSiteCronJobRow = Awaited<ReturnType<SitesOverhaulRepo['claimDueCronJobs']>>[number]
type RecordSiteCronRunInput = Parameters<SitesOverhaulRepo['recordCronRunResult']>[0]
type RecordSiteReferralInput = Parameters<SitesOverhaulRepo['recordReferralEvent']>[0]
type StoreSiteSsoCodeInput = Parameters<SitesOverhaulRepo['storeSsoCode']>[0]

interface RawCronJobRow {
  id: string
  site_id: string
  user_id: number
  slug?: string
  name: string
  cron_expr: string
  path: string
  enabled: boolean
  last_run_at: Date | null
  last_status: number | null
  last_duration_ms: number | null
  last_error: string | null
  next_run_at: Date | null
  created_at: Date
  updated_at: Date
}

interface RawPublicSiteRow {
  id: string
  slug: string
  user_id: number
  title: string
  visibility: SiteVisibility
  custom_domain: string | null
  custom_domain_verified: boolean | null
  allow_indexing: boolean | null
}

function toDateOrNull(val: Date | string | null | undefined): Date | null {
  if (!val) return null
  return val instanceof Date ? val : new Date(val)
}

function mapCronJobRow(r: RawCronJobRow): StoredSiteCronJobRow {
  return {
    id: r.id,
    siteId: r.site_id,
    userId: Number(r.user_id),
    name: r.name,
    cronExpr: r.cron_expr,
    path: r.path,
    enabled: Boolean(r.enabled),
    lastRunAt: toDateOrNull(r.last_run_at),
    lastStatus: r.last_status === null || r.last_status === undefined ? null : Number(r.last_status),
    lastDurationMs:
      r.last_duration_ms === null || r.last_duration_ms === undefined
        ? null
        : Number(r.last_duration_ms),
    lastError: r.last_error ?? null,
    nextRunAt: toDateOrNull(r.next_run_at),
    createdAt: toDateOrNull(r.created_at) ?? new Date(),
    updatedAt: toDateOrNull(r.updated_at) ?? new Date(),
  }
}

async function runInTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const out = await fn(client)
    await client.query('COMMIT')
    return out
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}

async function upsertCronJobInTx(
  client: PoolClient,
  input: Parameters<SitesOverhaulRepo['upsertCronJob']>[0],
): Promise<StoredSiteCronJobRow> {
  if (input.id) {
    const upd = await client.query<RawCronJobRow>(
      `UPDATE user_site_cron_jobs
       SET name = $3,
           cron_expr = $4,
           path = $5,
           enabled = $6,
           next_run_at = $7,
           updated_at = NOW()
       WHERE id = $1 AND site_id = $2
       RETURNING *`,
      [input.id, input.siteId, input.name, input.cronExpr, input.path, input.enabled, input.nextRunAt],
    )
    if (!upd.rows[0]) {
      throw new SitesError('SITE_NOT_FOUND', '未找到对应的定时任务', 404)
    }
    return mapCronJobRow(upd.rows[0])
  }
  const cntRes = await client.query<{ cnt: number }>(
    'SELECT COUNT(*)::int AS cnt FROM user_site_cron_jobs WHERE site_id = $1',
    [input.siteId],
  )
  if ((cntRes.rows[0]?.cnt ?? 0) >= input.maxJobsPerSite) {
    throw new SitesError(
      'QUOTA_EXCEEDED',
      `单个站点最多配置 ${input.maxJobsPerSite} 个定时任务`,
      429,
    )
  }
  const ins = await client.query<RawCronJobRow>(
    `INSERT INTO user_site_cron_jobs (
       site_id, user_id, name, cron_expr, path, enabled, next_run_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [
      input.siteId,
      input.userId,
      input.name,
      input.cronExpr,
      input.path,
      input.enabled,
      input.nextRunAt,
    ],
  )
  return mapCronJobRow(ins.rows[0]!)
}

async function pgGetPublicSiteBySlug(pool: Pool, slug: string): Promise<SitePublicLookup | null> {
  const res = await pool.query<RawPublicSiteRow>(
    `SELECT id, slug, user_id, title, visibility, custom_domain, custom_domain_verified, allow_indexing
     FROM user_sites
     WHERE slug = $1 AND edge_revision > 0
     LIMIT 1`,
    [slug],
  )
  const r = res.rows[0]
  if (!r) return null
  return {
    id: r.id,
    slug: r.slug,
    userId: Number(r.user_id),
    title: r.title,
    visibility: r.visibility,
    customDomain: r.custom_domain ?? null,
    customDomainVerified: Boolean(r.custom_domain_verified),
    allowIndexing: r.allow_indexing !== false,
  }
}

async function pgGetActiveUserProfile(
  pool: Pool,
  userId: number,
): Promise<SiteActiveUserProfile | null> {
  const res = await pool.query<{ id: number; display_name: string | null; email: string }>(
    `SELECT id, display_name, email
     FROM users
     WHERE id = $1 AND status = 'active'
     LIMIT 1`,
    [userId],
  )
  const r = res.rows[0]
  if (!r) return null
  return { id: Number(r.id), displayName: r.display_name ?? null, email: r.email }
}

async function pgListCronJobs(pool: Pool, siteId: string): Promise<StoredSiteCronJobRow[]> {
  const res = await pool.query<RawCronJobRow>(
    `SELECT * FROM user_site_cron_jobs
     WHERE site_id = $1
     ORDER BY created_at ASC, id ASC`,
    [siteId],
  )
  return res.rows.map(mapCronJobRow)
}

async function pgGetCronJob(
  pool: Pool,
  siteId: string,
  jobId: string,
): Promise<StoredSiteCronJobRow | null> {
  const res = await pool.query<RawCronJobRow>(
    `SELECT * FROM user_site_cron_jobs
     WHERE site_id = $1 AND id = $2
     LIMIT 1`,
    [siteId, jobId],
  )
  return res.rows[0] ? mapCronJobRow(res.rows[0]) : null
}

async function pgDeleteCronJob(pool: Pool, siteId: string, jobId: string): Promise<boolean> {
  const res = await pool.query(
    'DELETE FROM user_site_cron_jobs WHERE site_id = $1 AND id = $2',
    [siteId, jobId],
  )
  return (res.rowCount ?? 0) > 0
}

async function pgClaimDueCronJobs(
  pool: Pool,
  limit: number,
  now = new Date(),
): Promise<DueSiteCronJobRow[]> {
  const capped = Math.max(1, Math.min(50, Math.trunc(limit || 10)))
  const leaseUntil = new Date(now.getTime() + 90_000)
  return runInTx(pool, async (client) => {
    const res = await client.query<RawCronJobRow & { slug: string }>(
      `WITH due AS (
         SELECT j.id
         FROM user_site_cron_jobs j
         JOIN user_sites s ON s.id = j.site_id
         WHERE j.enabled = TRUE
           AND j.next_run_at IS NOT NULL
           AND j.next_run_at <= $1
           AND s.edge_revision > 0
           AND s.visibility <> 'disabled'
         ORDER BY j.next_run_at ASC
         LIMIT $2
         FOR UPDATE OF j SKIP LOCKED
       )
       UPDATE user_site_cron_jobs j
       SET next_run_at = $3,
           updated_at = NOW()
       FROM due, user_sites s
       WHERE j.id = due.id AND s.id = j.site_id
       RETURNING j.*, s.slug`,
      [now, capped, leaseUntil],
    )
    return res.rows.map((r) => ({ ...mapCronJobRow(r), slug: r.slug }))
  })
}

async function pgRecordCronRunResult(
  pool: Pool,
  input: RecordSiteCronRunInput,
): Promise<StoredSiteCronJobRow | null> {
  const ranAt = input.ranAt ?? new Date()
  const checkScheduleGuard = input.expectedCronExpr !== undefined
  const res = await pool.query<RawCronJobRow>(
    `UPDATE user_site_cron_jobs
     SET last_run_at = $2,
         last_status = $3,
         last_duration_ms = $4,
         last_error = $5,
         next_run_at = CASE
           WHEN NOT enabled THEN NULL
           WHEN ($7::boolean = FALSE)
             OR (cron_expr = $8 AND next_run_at IS NOT DISTINCT FROM $9::timestamptz)
           THEN $6
           ELSE next_run_at
         END,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [
      input.jobId,
      ranAt,
      input.status,
      Math.max(0, Math.trunc(input.durationMs)),
      input.error ? input.error.slice(0, 500) : null,
      input.nextRunAt,
      checkScheduleGuard,
      input.expectedCronExpr ?? null,
      input.expectedNextRunAt ?? null,
    ],
  )
  return res.rows[0] ? mapCronJobRow(res.rows[0]) : null
}

async function pgRecordReferredUserActivation(
  pool: Pool,
  userId: number,
  siteId?: string,
): Promise<boolean> {
  if (!Number.isSafeInteger(userId) || userId <= 0) return false
  const res = await pool.query(
    `INSERT INTO user_site_referrals (
       site_id, slug, slot, event_type, visitor_key, referred_user_id
     )
     SELECT sr.site_id, sr.slug, sr.slot, 'active', sr.visitor_key, sr.referred_user_id
     FROM user_site_referrals sr
     JOIN users u ON u.id = sr.referred_user_id AND u.status = 'active'
     WHERE sr.event_type = 'signup'
       AND sr.referred_user_id = $1
       AND ($2::uuid IS NULL OR sr.site_id = $2::uuid)
       AND (
         EXISTS (
           SELECT 1 FROM usage_records ur
           WHERE ur.user_id = $1
             AND ur.status = 'success'
             AND (ur.session_id IS NULL OR ur.session_id NOT LIKE 'site:%')
             AND ur.created_at >= sr.created_at
         )
         OR EXISTS (
           SELECT 1 FROM client_sessions cs
           WHERE cs.user_id = ('c:' || $1::text)
             AND cs.deleted_at IS NULL
             AND cs.message_count > 0
         )
         OR EXISTS (
           SELECT 1 FROM user_sites us
           WHERE us.user_id = $1
             AND us.edge_revision > 0
             AND us.created_at >= sr.created_at
         )
       )
     ON CONFLICT (site_id, event_type, referred_user_id)
     WHERE referred_user_id IS NOT NULL
     DO NOTHING`,
    [userId, siteId ?? null],
  )
  return (res.rowCount ?? 0) > 0
}

async function pgRecordReferralEvent(
  pool: Pool,
  input: RecordSiteReferralInput,
): Promise<boolean> {
  if (input.eventType === 'click') {
    const res = await pool.query(
      `INSERT INTO user_site_referrals (
         site_id, slug, slot, event_type, visitor_key, referred_user_id
       ) VALUES ($1, $2, $3, 'click', $4, NULL)`,
      [input.siteId, input.slug, input.slot, input.visitorKey],
    )
    return (res.rowCount ?? 0) > 0
  }
  if (input.referredUserId === null) return false
  if (input.eventType === 'active') {
    return pgRecordReferredUserActivation(pool, input.referredUserId, input.siteId)
  }
  if (!input.visitorKey) return false
  const res = await pool.query(
    `WITH matched_click AS (
       SELECT c.slot, c.created_at
       FROM user_site_referrals c
       WHERE c.site_id = $1
         AND c.event_type = 'click'
         AND c.visitor_key = $2
       ORDER BY c.created_at ASC
       LIMIT 1
     )
     INSERT INTO user_site_referrals (
       site_id, slug, slot, event_type, visitor_key, referred_user_id
     )
     SELECT s.id, s.slug, c.slot, 'signup', $2, u.id
     FROM matched_click c
     JOIN user_sites s ON s.id = $1 AND s.edge_revision > 0
     JOIN users u ON u.id = $3 AND u.status = 'active'
     WHERE u.created_at >= s.created_at
       AND u.created_at >= c.created_at - INTERVAL '5 seconds'
       AND u.created_at >= NOW() - INTERVAL '35 minutes'
     ON CONFLICT (site_id, event_type, referred_user_id)
     WHERE referred_user_id IS NOT NULL
     DO NOTHING`,
    [input.siteId, input.visitorKey, input.referredUserId],
  )
  return (res.rowCount ?? 0) > 0
}

async function pgGetSiteAttribution(
  pool: Pool,
  siteId: string,
  days: number,
): Promise<SiteAttributionSummary> {
  const clampedDays = Math.max(1, Math.min(90, Math.trunc(days || 30)))
  const since = new Date(Date.now() - clampedDays * 86_400_000)
  const totalsRes = await pool.query<{
    clicks: string | number
    signups: string | number
    active_users: string | number
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE event_type = 'click')::int AS clicks,
       COUNT(DISTINCT referred_user_id)
         FILTER (WHERE event_type = 'signup' AND referred_user_id IS NOT NULL)::int AS signups,
       COUNT(DISTINCT referred_user_id)
         FILTER (WHERE event_type = 'active' AND referred_user_id IS NOT NULL)::int AS active_users
     FROM user_site_referrals
     WHERE site_id = $1 AND created_at >= $2`,
    [siteId, since],
  )
  const slotRes = await pool.query<{
    slot: string
    clicks: string | number
    signups: string | number
    active_users: string | number
  }>(
    `SELECT
       slot,
       COUNT(*) FILTER (WHERE event_type = 'click')::int AS clicks,
       COUNT(DISTINCT referred_user_id)
         FILTER (WHERE event_type = 'signup' AND referred_user_id IS NOT NULL)::int AS signups,
       COUNT(DISTINCT referred_user_id)
         FILTER (WHERE event_type = 'active' AND referred_user_id IS NOT NULL)::int AS active_users
     FROM user_site_referrals
     WHERE site_id = $1 AND created_at >= $2
     GROUP BY slot
     ORDER BY clicks DESC, signups DESC, slot ASC
     LIMIT 20`,
    [siteId, since],
  )
  const t = totalsRes.rows[0]
  return {
    clicks: Number(t?.clicks ?? 0),
    signups: Number(t?.signups ?? 0),
    activeUsers: Number(t?.active_users ?? 0),
    bySlot: slotRes.rows.map((r) => ({
      slot: r.slot,
      clicks: Number(r.clicks ?? 0),
      signups: Number(r.signups ?? 0),
      activeUsers: Number(r.active_users ?? 0),
    })),
  }
}

async function pgStoreSsoCode(pool: Pool, input: StoreSiteSsoCodeInput): Promise<void> {
  await pool.query(
    `INSERT INTO user_site_sso_codes (
       code_hash, site_id, user_id, redirect_origin, code_challenge, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      input.codeHash,
      input.siteId,
      input.userId,
      input.redirectOrigin,
      input.codeChallenge,
      input.expiresAt,
    ],
  )
  await pool.query('DELETE FROM user_site_sso_codes WHERE expires_at <= NOW()').catch(() => undefined)
}

async function pgConsumeSsoCode(
  pool: Pool,
  codeHash: string,
): Promise<StoredSiteSsoCodeRow | null> {
  const res = await pool.query<{
    site_id: string
    user_id: number
    redirect_origin: string
    code_challenge: string | null
  }>(
    `DELETE FROM user_site_sso_codes
     WHERE code_hash = $1 AND expires_at > NOW()
     RETURNING site_id, user_id, redirect_origin, code_challenge`,
    [codeHash],
  )
  const r = res.rows[0]
  if (!r) return null
  return {
    siteId: r.site_id,
    userId: Number(r.user_id),
    redirectOrigin: r.redirect_origin,
    codeChallenge: r.code_challenge ?? null,
  }
}

export function createPgSitesOverhaulRepo(pool: Pool): SitesOverhaulRepo {
  return {
    getPublicSiteBySlug: (slug) => pgGetPublicSiteBySlug(pool, slug),
    getActiveUserProfile: (userId) => pgGetActiveUserProfile(pool, userId),
    listCronJobs: (siteId) => pgListCronJobs(pool, siteId),
    getCronJob: (siteId, jobId) => pgGetCronJob(pool, siteId, jobId),
    upsertCronJob: (input) => runInTx(pool, (client) => upsertCronJobInTx(client, input)),
    deleteCronJob: (siteId, jobId) => pgDeleteCronJob(pool, siteId, jobId),
    claimDueCronJobs: (limit, now) => pgClaimDueCronJobs(pool, limit, now),
    recordCronRunResult: (input) => pgRecordCronRunResult(pool, input),
    recordReferralEvent: (input) => pgRecordReferralEvent(pool, input),
    recordReferredUserActivation: (userId, siteId) => pgRecordReferredUserActivation(pool, userId, siteId),
    getSiteAttribution: (siteId, days) => pgGetSiteAttribution(pool, siteId, days),
    storeSsoCode: (input) => pgStoreSsoCode(pool, input),
    consumeSsoCode: (codeHash) => pgConsumeSsoCode(pool, codeHash),
  }
}
