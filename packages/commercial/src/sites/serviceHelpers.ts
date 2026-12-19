import { createHash } from 'node:crypto'
import dns from 'node:dns'
import { rootLogger } from '../logging/logger.js'
import type { SitesEdgeClient } from './edgeClient.js'
import {
  computeEnvMapDigest,
  decryptSiteSecretFromDb,
  sealEdgeEnvMap,
} from './envCrypto.js'
import type {
  SitesRepo,
  StoredSiteCollaboratorRow,
  StoredSiteEnvVarRow,
  StoredSiteInviteRow,
} from './repo.js'
import type { SitesOverhaulRepo } from './siteOverhaulRepo.js'
import type {
  SitesEdgeClientExtended,
  SiteVisitorAiPort,
} from './siteOverhaulTypes.js'
import type { SiteThumbnailService } from './siteThumbnailService.js'
import {
  type EdgeMetaEnvelope,
  SITE_MAX_ENV_TOTAL_BYTES,
  SITE_MAX_ENV_VARS,
  type SiteCollaboratorDto,
  type SiteEnvVarDto,
  type SiteInviteDto,
  SitesError,
  type SiteVisibility,
  type UserSiteDto,
  type UserSiteRow,
} from './types.js'

export const sitesLog = rootLogger.child({ module: 'sites.service' })

export interface SitesServiceConfig {
  enabled: boolean
  baseDomain: string
  maxPerUser?: number
  maxSiteBytes?: number
  edgeSecret?: string
  repo?: SitesRepo
  edge?: SitesEdgeClientExtended
  overhaulRepo?: SitesOverhaulRepo
  visitorAiPort?: SiteVisitorAiPort
  visitorAiUserPerMin?: number
  visitorAiSitePerMin?: number
  allowLoopbackRedirect?: boolean
  resolveTxt?: (hostname: string) => Promise<string[][]>
  thumbnailService?: SiteThumbnailService | null
}

export interface PublishSiteInput {
  slug?: string
  title?: string
  visibility?: SiteVisibility
  password?: string
  spaMode?: boolean
  allowIndexing?: boolean
  sourceDir?: string | null
  originSessionId?: string | null
  bindOriginSession?: boolean
  expectedSiteId?: string
  expectedBaseRevision?: number
  expectedBaseContentSha256?: string
  forceOverwrite?: boolean
  deployNote?: string
  rollbackFromRevision?: number
  gzippedBundle: Buffer
}

export interface UpdateSiteInput {
  title?: string
  visibility?: SiteVisibility
  password?: string
  spaMode?: boolean
  allowIndexing?: boolean
  sourceDir?: string | null
  customDomain?: string | null
}

export interface SetSiteEnvVarInput {
  key: string
  value: string
  isSecret?: boolean
}

export interface SitesSummaryResponse {
  enabled: boolean
  baseDomain: string
  maxPerUser: number
  maxSiteBytes: number
  sites: UserSiteDto[]
}

export function effectiveAllowIndexing(
  visibility: SiteVisibility,
  allowIndexing?: boolean,
): boolean {
  return visibility === 'public' ? allowIndexing !== false : false
}

export function hasAnySiteUpdateField(patch: UpdateSiteInput): boolean {
  return (
    patch.title !== undefined ||
    patch.visibility !== undefined ||
    patch.password !== undefined ||
    patch.spaMode !== undefined ||
    patch.allowIndexing !== undefined ||
    patch.sourceDir !== undefined ||
    patch.customDomain !== undefined
  )
}

export function isOwnerOnlySitePatch(patch: UpdateSiteInput): boolean {
  return (
    patch.visibility !== undefined ||
    patch.password !== undefined ||
    patch.customDomain !== undefined ||
    patch.allowIndexing !== undefined ||
    patch.sourceDir !== undefined
  )
}

export function buildEdgeMetaFromSite(args: {
  site: UserSiteRow
  envDigest: string
  customDomain: string | null
  previewAclVersion?: number
  title?: string
  visibility?: SiteVisibility
  passwordSalt?: string | null
  passwordHash?: string | null
  spaMode?: boolean
  allowIndexing?: boolean
}): EdgeMetaEnvelope {
  const vis = args.visibility ?? args.site.visibility
  return {
    siteId: args.site.id,
    title: args.title ?? args.site.title,
    visibility: vis,
    passwordSalt: args.passwordSalt !== undefined ? args.passwordSalt : args.site.passwordSalt,
    passwordHash: args.passwordHash !== undefined ? args.passwordHash : args.site.passwordHash,
    spaMode: args.spaMode ?? args.site.spaMode,
    allowIndexing: effectiveAllowIndexing(vis, args.allowIndexing ?? args.site.allowIndexing),
    customDomain: args.customDomain,
    hasServerApi: args.site.hasServerApi,
    envDigest: args.envDigest,
    contentSha256: args.site.contentSha256,
    previewAclVersion:
      args.previewAclVersion ??
      Math.max(1, args.site.previewAclVersion ?? 1, args.site.previewAclTargetVersion ?? 1),
    expectedBaseRevision: args.site.edgeRevision,
  }
}

export async function defaultResolveTxtWithTimeout(
  hostname: string,
  timeoutMs = 5_000,
): Promise<string[][]> {
  return await new Promise<string[][]>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('DNS_TIMEOUT')), timeoutMs)
    dns.promises.resolveTxt(hostname).then(
      (rows) => {
        clearTimeout(timer)
        resolve(rows)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

export function extractBundleContentSummary(
  files: ReadonlyArray<{ path: string; content: Buffer }>,
): { contentSummary: string | null; scriptSha256: string } {
  const parts: string[] = []
  let remaining = 4000
  const scriptHash = createHash('sha256')
  const prioritized = [...files].sort((a, b) => {
    const rank = (p: string): number => {
      if (p === 'index.html') return 0
      if (p.endsWith('.html')) return 1
      if (p.endsWith('.md') || p.endsWith('.txt')) return 2
      if (p.endsWith('.js') || p.endsWith('.mjs') || p.endsWith('.json')) return 3
      return 4
    }
    return rank(a.path) - rank(b.path) || a.path.localeCompare(b.path)
  })
  for (const file of prioritized) {
    if (/\.html?$/i.test(file.path)) {
      const html = file.content.toString('utf8')
      const inlineScripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
      for (const m of inlineScripts) {
        scriptHash.update(`inline:${file.path}\0`)
        scriptHash.update(m[1] ?? '')
        scriptHash.update('\0')
      }
    } else if (/\.(m?js|cjs|ts|tsx|jsx)$/i.test(file.path)) {
      scriptHash.update(`file:${file.path}\0`)
      scriptHash.update(file.content)
      scriptHash.update('\0')
    }

    if (remaining <= 0) continue
    if (!/\.(html?|md|txt|json|m?js|css)$/i.test(file.path)) continue
    let text = file.content.toString('utf8')
    if (/\.html?$/i.test(file.path)) {
      text = text
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
    }
    const normalized = text.replace(/\s+/g, ' ').trim()
    if (!normalized) continue
    const chunk = `[${file.path}] ${normalized.slice(0, Math.min(remaining, 1200))}`
    parts.push(chunk)
    remaining -= chunk.length + 1
  }
  return {
    contentSummary: parts.length > 0 ? parts.join('\n').slice(0, 4000) : null,
    scriptSha256: scriptHash.digest('hex'),
  }
}

export function toEnvDtos(rows: StoredSiteEnvVarRow[]): SiteEnvVarDto[] {
  return rows.map((r) => ({
    key: r.key,
    value: r.isSecret ? null : (r.plainValue ?? ''),
    isSecret: r.isSecret,
    hasValue: true,
    updatedAt: r.updatedAt.toISOString(),
  }))
}

export function toCollaboratorDtos(rows: StoredSiteCollaboratorRow[]): SiteCollaboratorDto[] {
  return rows.map((r) => ({
    userId: r.userId,
    email: r.email,
    displayName: r.displayName,
    role: r.role,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }))
}

export function toInviteDtos(rows: StoredSiteInviteRow[]): SiteInviteDto[] {
  return rows.map((r) => ({
    id: r.id,
    role: r.role,
    maxUses: r.maxUses,
    useCount: r.useCount,
    expiresAt: r.expiresAt ? r.expiresAt.toISOString() : null,
    createdAt: r.createdAt.toISOString(),
  }))
}

export function assertSiteOwner(row: UserSiteRow, actionLabel: string): void {
  if ((row.accessRole ?? 'owner') !== 'owner') {
    throw new SitesError('FORBIDDEN', `仅站点所有者可${actionLabel}`, 403)
  }
}

export function assertSiteCanEdit(row: UserSiteRow, actionLabel: string): void {
  const role = row.accessRole ?? 'owner'
  if (role !== 'owner' && role !== 'editor') {
    throw new SitesError('FORBIDDEN', `仅站点所有者或协作者可${actionLabel}`, 403)
  }
}

export async function releaseLeaseBestEffort(
  repo: SitesRepo,
  siteId: string,
  userId: number,
  leaseId: string,
  clearPending?: boolean,
): Promise<void> {
  try {
    await repo.releaseLease(siteId, userId, leaseId, clearPending)
  } catch (err) {
    sitesLog.warn('sites_release_lease_failed', {
      siteId,
      userId,
      err: err instanceof Error ? err.message : String(err),
    })
  }
}

export async function abortPublishPlaceholderBestEffort(
  repo: SitesRepo,
  siteId: string,
  userId: number,
  leaseId: string,
): Promise<void> {
  try {
    await repo.abortPublishPlaceholder(siteId, userId, leaseId)
  } catch (err) {
    sitesLog.warn('sites_abort_publish_placeholder_failed', {
      siteId,
      userId,
      err: err instanceof Error ? err.message : String(err),
    })
  }
}

export async function abortRenameReservationBestEffort(
  repo: SitesRepo,
  siteId: string,
  userId: number,
  leaseId: string,
  targetSlug: string,
  clearPending?: boolean,
): Promise<void> {
  try {
    await repo.abortRenameReservation(siteId, userId, leaseId, targetSlug, clearPending)
  } catch (err) {
    sitesLog.warn('sites_abort_rename_reservation_failed', {
      siteId,
      userId,
      targetSlug,
      err: err instanceof Error ? err.message : String(err),
    })
  }
}

export async function restoreEnvRowBestEffort(
  repo: SitesRepo,
  siteId: string,
  userId: number,
  key: string,
  prevRow: StoredSiteEnvVarRow | undefined,
): Promise<void> {
  try {
    if (prevRow) {
      await repo.upsertSiteEnvRow({
        siteId,
        userId,
        key: prevRow.key,
        isSecret: prevRow.isSecret,
        plainValue: prevRow.plainValue,
        ciphertext: prevRow.ciphertext,
        nonce: prevRow.nonce,
        maxEnvVars: SITE_MAX_ENV_VARS,
      })
    } else {
      await repo.deleteSiteEnvRow(siteId, userId, key)
    }
  } catch (err) {
    sitesLog.warn('sites_restore_env_row_failed', {
      siteId,
      userId,
      key,
      err: err instanceof Error ? err.message : String(err),
    })
  }
}

export function buildEdgeEnvPayloadFromRows(
  requireEnvSecrets: () => { edgeSecret: string; dbEnvKey: Buffer },
  userId: number,
  siteId: string,
  slug: string,
  rows: StoredSiteEnvVarRow[],
): { digest: string; sealedB64: string; totalBytes: number } {
  if (rows.length === 0) {
    return { digest: '', sealedB64: '', totalBytes: 0 }
  }
  const { edgeSecret, dbEnvKey } = requireEnvSecrets()
  const envMap: Record<string, string> = {}
  let totalBytes = 0
  for (const row of rows) {
    const val = row.isSecret
      ? (() => {
          if (!row.ciphertext || !row.nonce) {
            throw new SitesError('INTERNAL', `站点密钥 ${row.key} 数据损坏`, 500)
          }
          return decryptSiteSecretFromDb({
            key: dbEnvKey,
            userId,
            siteId,
            envKey: row.key,
            ciphertext: row.ciphertext,
            nonce: row.nonce,
          })
        })()
      : (row.plainValue ?? '')
    totalBytes += Buffer.byteLength(row.key, 'utf8') + Buffer.byteLength(val, 'utf8')
    envMap[row.key] = val
  }
  if (totalBytes > SITE_MAX_ENV_TOTAL_BYTES) {
    throw new SitesError(
      'QUOTA_EXCEEDED',
      `站点环境变量总大小超过 ${SITE_MAX_ENV_TOTAL_BYTES} 字节上限`,
      413,
    )
  }
  return {
    digest: computeEnvMapDigest(envMap, siteId, edgeSecret),
    sealedB64: sealEdgeEnvMap(edgeSecret, slug, envMap),
    totalBytes,
  }
}

export async function buildEdgeEnvPayload(
  requireEnvSecrets: () => { edgeSecret: string; dbEnvKey: Buffer },
  repo: SitesRepo,
  userId: number,
  siteId: string,
  slug: string,
): Promise<{ digest: string; sealedB64: string; totalBytes: number }> {
  const rows = await repo.listSiteEnvRows(siteId, userId)
  return buildEdgeEnvPayloadFromRows(requireEnvSecrets, userId, siteId, slug, rows)
}

export async function pushMetaWithLeaseHandling(args: {
  repo: SitesRepo
  edge: SitesEdgeClient
  site: UserSiteRow
  userId: number
  leaseId: string
  nextRevision: number
  meta: EdgeMetaEnvelope
  encryptedEnvB64?: string
  preserveTargetOnAmbiguous?: boolean
}): Promise<'committed'> {
  try {
    await args.edge.updateMeta({
      slug: args.site.slug,
      revision: args.nextRevision,
      meta: args.meta,
      encryptedEnvB64: args.encryptedEnvB64,
    })
    return 'committed'
  } catch (err) {
    if (err instanceof SitesError && err.code === 'EDGE_UNAVAILABLE') {
      try {
        const status = await args.edge.getSiteStatus({ slug: args.site.slug, siteId: args.site.id })
        if (
          status.exists &&
          status.meta?.siteId === args.site.id &&
          status.revision === args.nextRevision
        ) {
          return 'committed'
        }
        if (
          status.exists &&
          (!status.meta?.siteId || status.meta.siteId === args.site.id) &&
          status.revision === args.site.edgeRevision
        ) {
          await releaseLeaseBestEffort(
            args.repo,
            args.site.id,
            args.userId,
            args.leaseId,
            !args.preserveTargetOnAmbiguous,
          )
        } else {
          await releaseLeaseBestEffort(args.repo, args.site.id, args.userId, args.leaseId, false)
        }
      } catch (probeErr) {
        await releaseLeaseBestEffort(args.repo, args.site.id, args.userId, args.leaseId, false)
        if (args.preserveTargetOnAmbiguous) {
          throw err
        }
        throw probeErr instanceof SitesError ? probeErr : err
      }
    } else if (err instanceof SitesError && err.code === 'STALE_REVISION') {
      await releaseLeaseBestEffort(args.repo, args.site.id, args.userId, args.leaseId, false)
    } else {
      await releaseLeaseBestEffort(args.repo, args.site.id, args.userId, args.leaseId, true)
    }
    throw err
  }
}
