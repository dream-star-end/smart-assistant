import {
  assertAuthResponseCurrent,
  bearerHeaders,
  callWithRefresh,
  jsonOrThrow,
  throwApi,
} from './api'
import { fetchWithExecutionGuard } from './api/http'
import type {
  AuthSession,
  SitesSummaryResponse,
  UserSiteAccessRole,
  UserSiteCollaboratorRole,
  UserSiteItem,
  UserSiteVisibility,
} from './types'

export type SiteItem = UserSiteItem & {
  id: string
  allowIndexing?: boolean
  sourceDir?: string | null
}

export type SiteEnvVarItem = {
  key: string
  value: string | null
  isSecret: boolean
  hasValue: boolean
  updatedAt: string
}

export type SiteAnalyticsPoint = {
  date: string
  uniqueVisitors: number
  requests: number
  pageViews: number
  botRequests?: number
  apiErrors?: number
}

export type SiteAnalyticsTopPath = {
  path: string
  count: number
}

export type SiteAnalyticsTopReferer = {
  referer: string
  count: number
}

export type SiteAnalyticsEventItem = {
  name: string
  slot?: string
  count: number
}

export type SiteAttributionSlotItem = {
  slot: string
  clicks: number
  signups: number
  activeUsers?: number
}

export type SiteAttributionData = {
  clicks: number
  signups: number
  activeUsers: number
  bySlot: SiteAttributionSlotItem[]
}

export type SiteAnalyticsData = {
  days: number
  totals: {
    uniqueVisitors: number
    requests: number
    pageViews: number
    botRequests?: number
    apiErrors?: number
    eventCount?: number
  }
  series: SiteAnalyticsPoint[]
  topPaths?: SiteAnalyticsTopPath[]
  topReferers?: SiteAnalyticsTopReferer[]
  events?: SiteAnalyticsEventItem[]
  attribution?: SiteAttributionData
}

export type SiteDbTableSummary = {
  name: string
  rowCount: number
}

export type SiteDbColumnInfo = {
  name: string
  type: string
  pk: boolean
  notnull: boolean
}

export type SiteDbInspectData = {
  connected: boolean
  hasDatabaseFile: boolean
  sizeBytes: number
  tables: SiteDbTableSummary[]
  selectedTable: string | null
  columns: SiteDbColumnInfo[]
  rows: Array<Record<string, unknown>>
  truncated?: boolean
}

export type SiteDbQueryResult = {
  columns: string[]
  rows: Array<Record<string, unknown>>
  rowCount: number
  truncated?: boolean
  durationMs?: number
}

export type SiteDbRestoreResult = {
  ok: boolean
  sizeBytes: number
  pageCount: number
  tableCount: number
}

export type SiteRuntimeLogLevel = 'all' | 'error'

export type SiteRuntimeLogEntry = {
  id: string
  ts: string
  stream: 'stdout' | 'stderr' | 'http'
  level: 'info' | 'warn' | 'error'
  method?: string
  path?: string
  status?: number
  durationMs?: number
  message: string
}

export type SiteCronJobItem = {
  id: string
  slug: string
  name: string
  cronExpr: string
  path: string
  enabled: boolean
  lastRunAt: string | null
  lastStatus: number | string | null
  lastDurationMs: number | null
  lastError: string | null
  createdAt: string
  updatedAt: string
}

export type SiteCronRunResult = {
  status: number
  durationMs: number
  bodyPreview: string
}

export type SiteDetailResponse = {
  site: SiteItem
  envVars: SiteEnvVarItem[]
}

export type SiteCollaboratorItem = {
  userId: number
  email: string
  displayName: string | null
  role: UserSiteCollaboratorRole
  createdAt: string
  updatedAt: string
}

export type SiteInviteItem = {
  id: string
  role: UserSiteCollaboratorRole
  maxUses: number | null
  useCount: number
  expiresAt: string | null
  createdAt: string
}

export type SiteSharingResponse = {
  site: SiteItem
  collaborators: SiteCollaboratorItem[]
  invites: SiteInviteItem[]
}

export type SiteInvitePreview = {
  valid: boolean
  site: {
    id: string
    slug: string
    title: string
    url: string
  }
  role: UserSiteCollaboratorRole
  ownerEmail: string | null
  ownerDisplayName: string | null
  expiresAt: string | null
  alreadyRole: UserSiteAccessRole | null
}

export type SitePreviewSession = {
  bootstrapUrl: string
  siteOrigin: string
  siteUrl: string
  expiresAt: string
}

export type SiteThumbnailFetchResult =
  | { status: 'ready'; blob: Blob; etag: string | null; revalidating?: boolean }
  | { status: 'pending' }
  | { status: 'unavailable' }

export type SiteThumbnailRefreshResult = {
  ok: boolean
  capturedAt: string
  revision: number
  sha256?: string
}

export type SiteDeploymentItem = {
  revision: number
  contentSha256: string
  fileCount: number
  sizeBytes: number
  hasServerApi: boolean
  publishedAt: string
  actorUserId: number | null
  actorLabel: string | null
  note: string | null
  rollbackFromRevision: number | null
  isCurrent: boolean
  canRollback: boolean
  rollbackBlockedReason: string | null
}

export type SiteDeploymentsResponse = {
  activeRevision: number
  currentRevision: number
  deployments: SiteDeploymentItem[]
}

export type SiteRollbackResponse = {
  site: SiteItem
  rolledBackFromRevision: number
  deployments: SiteDeploymentItem[]
}

export interface SitePgDatabaseInfo {
  siteId: string
  hostId: string
  hostName: string
  hostRegion: string
  siteKey: string
  dbName: string
  roleName: string
  maxBytes: number
  sizeBytes: number
  status: 'active' | 'migrating' | 'readonly'
  createdAt: string
  updatedAt: string
}

export type SitePgTierKey = 'free' | 'lite' | 'pro' | 'max' | 'ultra'

export interface SitePgTierSpec {
  planCode: 'lite' | 'pro' | 'max' | 'ultra'
  label: string
  maxBytes: number
  quotaLabel: string
}

export interface SitePgQuotaEntitlement {
  sharedUsage?: { usedBytes: number; remainingBytes: number; siteCount: number }
  eligible: boolean
  planCode: string
  tierKey: SitePgTierKey
  planName: string
  maxBytes: number
  quotaLabel: string
  isAdmin: boolean
  tiers: SitePgTierSpec[]
}

export interface SitePgOverview {
  poolAvailable: boolean
  provisioned: boolean
  database: SitePgDatabaseInfo | null
  entitlement?: SitePgQuotaEntitlement
  canSyncQuota?: boolean
}

export const sitesApi = {
  listSites: (a: AuthSession): Promise<SitesSummaryResponse & { sites: SiteItem[] }> =>
    jsonOrThrow<SitesSummaryResponse & { sites: SiteItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard('/api/sites', {
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  getSiteDetail: (a: AuthSession, slug: string): Promise<SiteDetailResponse> =>
    jsonOrThrow<SiteDetailResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}`, {
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  updateSite: (
    a: AuthSession,
    slug: string,
    patch: {
      title?: string
      visibility?: UserSiteVisibility
      password?: string
      spaMode?: boolean
      customDomain?: string | null
      allowIndexing?: boolean
      sourceDir?: string | null
    },
  ): Promise<{ site: SiteItem }> =>
    jsonOrThrow<{ site: SiteItem }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}`, {
          method: 'PATCH',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: JSON.stringify(patch),
        }),
      ),
    ),

  renameSite: (a: AuthSession, slug: string, newSlug: string): Promise<{ site: SiteItem }> =>
    jsonOrThrow<{ site: SiteItem }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/rename`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ newSlug }),
        }),
      ),
    ),

  verifyCustomDomain: (a: AuthSession, slug: string): Promise<{ site: SiteItem }> =>
    jsonOrThrow<{ site: SiteItem }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/verify-domain`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: '{}',
        }),
      ),
    ),

  deleteSite: (a: AuthSession, slug: string): Promise<{ ok: boolean; slug: string }> =>
    jsonOrThrow<{ ok: boolean; slug: string }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}`, {
          method: 'DELETE',
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  setSiteEnvVar: (
    a: AuthSession,
    slug: string,
    input: { key: string; value: string; isSecret: boolean },
  ): Promise<{ envVar: SiteEnvVarItem; envVars: SiteEnvVarItem[] }> =>
    jsonOrThrow<{ envVar: SiteEnvVarItem; envVars: SiteEnvVarItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/env`, {
          method: 'PUT',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    ),

  deleteSiteEnvVar: (
    a: AuthSession,
    slug: string,
    key: string,
  ): Promise<{ ok: boolean; envVars: SiteEnvVarItem[] }> =>
    jsonOrThrow<{ ok: boolean; envVars: SiteEnvVarItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/env/${encodeURIComponent(key)}`, {
          method: 'DELETE',
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  getSiteAnalytics: (
    a: AuthSession,
    slug: string,
    days: 7 | 30 = 30,
  ): Promise<{ analytics: SiteAnalyticsData; attribution?: SiteAttributionData }> =>
    jsonOrThrow<{ analytics: SiteAnalyticsData; attribution?: SiteAttributionData }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/analytics?days=${days}`, {
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  getSiteAttribution: (
    a: AuthSession,
    slug: string,
    days: 7 | 30 = 30,
  ): Promise<{ attribution: SiteAttributionData }> =>
    jsonOrThrow<{ attribution: SiteAttributionData }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/attribution?days=${days}`, {
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  getSiteDbInspect: (
    a: AuthSession,
    slug: string,
    opts?: { table?: string; limit?: number },
  ): Promise<{ db: SiteDbInspectData }> => {
    const qs = new URLSearchParams()
    if (opts?.table) qs.set('table', opts.table)
    if (opts?.limit) qs.set('limit', String(opts.limit))
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return jsonOrThrow<{ db: SiteDbInspectData }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/db${suffix}`, {
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    )
  },

  querySiteDb: async (
    a: AuthSession,
    slug: string,
    input: { sql: string; limit?: number },
  ): Promise<{ result: SiteDbQueryResult }> => {
    const raw = await jsonOrThrow<{ result?: SiteDbQueryResult } & Partial<SiteDbQueryResult>>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/db/query`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    )
    const result: SiteDbQueryResult = raw.result ?? {
      columns: raw.columns ?? [],
      rows: raw.rows ?? [],
      rowCount: raw.rowCount ?? raw.rows?.length ?? 0,
      truncated: raw.truncated,
      durationMs: raw.durationMs,
    }
    return { result }
  },

  downloadSiteDbBackup: async (a: AuthSession, slug: string): Promise<Blob> => {
    const res = await callWithRefresh(a, (t) =>
      fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/db/backup`, {
        credentials: 'include',
        headers: {
          Authorization: `Bearer ${t}`,
          Accept: 'application/x-sqlite3, application/octet-stream, application/json',
        },
      }),
    )
    assertAuthResponseCurrent(res)
    if (!res.ok) await throwApi(res)
    const blob =
      typeof res.blob === 'function'
        ? await res.blob()
        : new Blob([await res.arrayBuffer()], { type: 'application/x-sqlite3' })
    assertAuthResponseCurrent(res)
    return blob
  },

  restoreSiteDbBackup: (a: AuthSession, slug: string, file: Blob): Promise<SiteDbRestoreResult> =>
    jsonOrThrow<SiteDbRestoreResult>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/db/restore`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            Authorization: `Bearer ${t}`,
            'Content-Type': 'application/x-sqlite3',
            Accept: 'application/json',
          },
          body: file,
        }),
      ),
    ),

  getSiteLogs: (
    a: AuthSession,
    slug: string,
    opts?: { limit?: number; level?: SiteRuntimeLogLevel },
  ): Promise<{ logs: SiteRuntimeLogEntry[] }> => {
    const qs = new URLSearchParams()
    qs.set('limit', String(opts?.limit ?? 200))
    qs.set('level', opts?.level ?? 'all')
    return jsonOrThrow<{ logs: SiteRuntimeLogEntry[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/logs?${qs.toString()}`, {
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    )
  },

  listSiteCronJobs: (a: AuthSession, slug: string): Promise<{ jobs: SiteCronJobItem[] }> =>
    jsonOrThrow<{ jobs: SiteCronJobItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/cron`, {
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  upsertSiteCronJob: (
    a: AuthSession,
    slug: string,
    input: {
      id?: string
      name: string
      cronExpr: string
      path: string
      enabled?: boolean
    },
  ): Promise<{ job: SiteCronJobItem; jobs: SiteCronJobItem[] }> =>
    jsonOrThrow<{ job: SiteCronJobItem; jobs: SiteCronJobItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/cron`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    ),

  deleteSiteCronJob: (
    a: AuthSession,
    slug: string,
    jobId: string,
  ): Promise<{ ok: boolean; jobs: SiteCronJobItem[] }> =>
    jsonOrThrow<{ ok: boolean; jobs: SiteCronJobItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(
          `/api/sites/${encodeURIComponent(slug)}/cron/${encodeURIComponent(jobId)}`,
          {
            method: 'DELETE',
            credentials: 'include',
            headers: bearerHeaders(t),
          },
        ),
      ),
    ),

  runSiteCronJob: (
    a: AuthSession,
    slug: string,
    jobId: string,
  ): Promise<{ run: SiteCronRunResult; job: SiteCronJobItem }> =>
    jsonOrThrow<{ run: SiteCronRunResult; job: SiteCronJobItem }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(
          `/api/sites/${encodeURIComponent(slug)}/cron/${encodeURIComponent(jobId)}/run`,
          {
            method: 'POST',
            credentials: 'include',
            headers: bearerHeaders(t, true),
            body: '{}',
          },
        ),
      ),
    ),

  getSiteSharing: (a: AuthSession, slug: string): Promise<SiteSharingResponse> =>
    jsonOrThrow<SiteSharingResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/sharing`, {
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  addSiteCollaborator: (
    a: AuthSession,
    slug: string,
    input: { email: string; role: UserSiteCollaboratorRole },
  ): Promise<{ collaborator: SiteCollaboratorItem; collaborators: SiteCollaboratorItem[] }> =>
    jsonOrThrow<{ collaborator: SiteCollaboratorItem; collaborators: SiteCollaboratorItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/collaborators`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    ),

  updateSiteCollaborator: (
    a: AuthSession,
    slug: string,
    targetUserId: number,
    role: UserSiteCollaboratorRole,
  ): Promise<{ collaborator: SiteCollaboratorItem; collaborators: SiteCollaboratorItem[] }> =>
    jsonOrThrow<{ collaborator: SiteCollaboratorItem; collaborators: SiteCollaboratorItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/collaborators/${targetUserId}`, {
          method: 'PATCH',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: JSON.stringify({ role }),
        }),
      ),
    ),

  removeSiteCollaborator: (
    a: AuthSession,
    slug: string,
    targetUserId: number,
  ): Promise<{ ok: boolean; collaborators: SiteCollaboratorItem[] }> =>
    jsonOrThrow<{ ok: boolean; collaborators: SiteCollaboratorItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/collaborators/${targetUserId}`, {
          method: 'DELETE',
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  leaveSite: (a: AuthSession, slug: string): Promise<{ ok: boolean; slug: string }> =>
    jsonOrThrow<{ ok: boolean; slug: string }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/leave`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: '{}',
        }),
      ),
    ),

  createSiteInvite: (
    a: AuthSession,
    slug: string,
    input: {
      role: UserSiteCollaboratorRole
      expiresInHours: number | null
      maxUses: number | null
    },
  ): Promise<{ invite: SiteInviteItem; token: string; invites: SiteInviteItem[] }> =>
    jsonOrThrow<{ invite: SiteInviteItem; token: string; invites: SiteInviteItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/invites`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    ),

  revokeSiteInvite: (
    a: AuthSession,
    slug: string,
    inviteId: string,
  ): Promise<{ ok: boolean; invites: SiteInviteItem[] }> =>
    jsonOrThrow<{ ok: boolean; invites: SiteInviteItem[] }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/invites/${encodeURIComponent(inviteId)}`, {
          method: 'DELETE',
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  previewSiteInvite: (a: AuthSession, token: string): Promise<{ invite: SiteInvitePreview }> =>
    jsonOrThrow<{ invite: SiteInvitePreview }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/site-invites/${encodeURIComponent(token)}`, {
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  acceptSiteInvite: (
    a: AuthSession,
    token: string,
  ): Promise<{ site: SiteItem; role: UserSiteAccessRole; alreadyMember: boolean }> =>
    jsonOrThrow<{ site: SiteItem; role: UserSiteAccessRole; alreadyMember: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/site-invites/${encodeURIComponent(token)}/accept`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: '{}',
        }),
      ),
    ),

  createSitePreviewSession: (
    a: AuthSession,
    slug: string,
  ): Promise<{ preview: SitePreviewSession }> =>
    jsonOrThrow<{ preview: SitePreviewSession }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/preview-session`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: '{}',
        }),
      ),
    ),

  fetchSiteThumbnail: async (
    a: AuthSession,
    slug: string,
    rev?: number | string,
    signal?: AbortSignal,
  ): Promise<SiteThumbnailFetchResult> => {
    const qs =
      rev !== undefined && rev !== null && String(rev).length > 0
        ? `?rev=${encodeURIComponent(String(rev))}`
        : ''
    const res = await callWithRefresh(a, (t) =>
      fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/thumbnail${qs}`, {
        credentials: 'include',
        signal,
        headers: {
          Authorization: `Bearer ${t}`,
          Accept: 'image/webp, image/*, application/json',
        },
      }),
    )
    assertAuthResponseCurrent(res)
    if (res.status === 202) {
      return { status: 'pending' }
    }
    if (res.status === 404) {
      return { status: 'unavailable' }
    }
    if (!res.ok) {
      await throwApi(res)
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    if (contentType && !contentType.startsWith('image/')) {
      return { status: 'unavailable' }
    }
    const blob =
      typeof res.blob === 'function'
        ? await res.blob()
        : new Blob([await res.arrayBuffer()], { type: 'image/webp' })
    assertAuthResponseCurrent(res)
    if (blob.size === 0) {
      return { status: 'unavailable' }
    }
    const revalidating = res.headers.get('x-thumbnail-revalidating') === '1'
    return {
      status: 'ready',
      blob,
      etag: res.headers.get('etag'),
      ...(revalidating ? { revalidating: true } : {}),
    }
  },

  refreshSiteThumbnail: (a: AuthSession, slug: string): Promise<SiteThumbnailRefreshResult> =>
    jsonOrThrow<SiteThumbnailRefreshResult>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/thumbnail/refresh`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: '{}',
        }),
      ),
    ),

  listSiteDeployments: (a: AuthSession, slug: string): Promise<SiteDeploymentsResponse> =>
    jsonOrThrow<SiteDeploymentsResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/deployments`, {
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  rollbackSiteDeployment: (
    a: AuthSession,
    slug: string,
    input: { revision: number; expectedRevision?: number },
  ): Promise<SiteRollbackResponse> =>
    jsonOrThrow<SiteRollbackResponse>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/deployments/rollback`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: JSON.stringify(input),
        }),
      ),
    ),

  getSitePgOverview: (a: AuthSession, slug: string): Promise<SitePgOverview> =>
    jsonOrThrow<SitePgOverview>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/pg`, {
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),

  provisionSitePg: (
    a: AuthSession,
    slug: string,
    preferredRegion?: string,
  ): Promise<{
    database: SitePgDatabaseInfo
    entitlement?: SitePgQuotaEntitlement
    quotaUpgraded?: boolean
  }> =>
    jsonOrThrow<{
      database: SitePgDatabaseInfo
      entitlement?: SitePgQuotaEntitlement
      quotaUpgraded?: boolean
    }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/pg/provision`, {
          method: 'POST',
          credentials: 'include',
          headers: bearerHeaders(t, true),
          body: JSON.stringify(preferredRegion ? { preferredRegion } : {}),
        }),
      ),
    ),

  destroySitePg: (a: AuthSession, slug: string): Promise<{ deleted: boolean }> =>
    jsonOrThrow<{ deleted: boolean }>(
      callWithRefresh(a, (t) =>
        fetchWithExecutionGuard(`/api/sites/${encodeURIComponent(slug)}/pg`, {
          method: 'DELETE',
          credentials: 'include',
          headers: bearerHeaders(t),
        }),
      ),
    ),
}
