import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { join, sep } from 'node:path'
import { atomicWriteJson } from '@openclaude/kernel'
import { collectBundleFromRelease, readJsonIfExists } from './edgeHealthAndDbBackup.js'
import type { StoredSiteMeta } from './edgeServerHandlers.js'
import { SitesError } from './types.js'

export const DEFAULT_MAX_RETAINED_SITE_DEPLOYMENTS = 5
export const MIN_RETAINED_SITE_DEPLOYMENTS = 2
export const MAX_RETAINED_SITE_DEPLOYMENTS_CAP = 20

export function resolveMaxRetainedSiteDeployments(
  raw = process.env.OC_SITES_MAX_RETAINED_DEPLOYMENTS,
): number {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed || !/^-?\d+$/.test(trimmed)) return DEFAULT_MAX_RETAINED_SITE_DEPLOYMENTS
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_RETAINED_SITE_DEPLOYMENTS
  return Math.max(MIN_RETAINED_SITE_DEPLOYMENTS, Math.min(MAX_RETAINED_SITE_DEPLOYMENTS_CAP, parsed))
}

export const MAX_RETAINED_SITE_DEPLOYMENTS = resolveMaxRetainedSiteDeployments()

export interface StoredEdgeDeployment {
  revision: number
  siteId: string | null
  contentSha256: string
  fileCount: number
  sizeBytes: number
  hasServerApi: boolean
  serverApiSha256: string
  publishedAt: string
  actorUserId?: number | null
  actorLabel?: string | null
  note?: string | null
  rollbackFromRevision?: number | null
}

export interface EdgeDeploymentListItem extends StoredEdgeDeployment {
  isCurrent: boolean
}

export interface EdgeDeploymentListResponse {
  activeRevision: number
  deployments: EdgeDeploymentListItem[]
}

export interface SiteDeploymentDto {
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

export interface SiteDeploymentsListDto {
  activeRevision: number
  currentRevision: number
  deployments: SiteDeploymentDto[]
}

interface DeploymentsLedgerFile {
  deployments: StoredEdgeDeployment[]
}

const RELEASE_REV_RE = /^rev-(\d+)$/

function normalizeStoredDeployment(raw: unknown): StoredEdgeDeployment | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (
    typeof r.revision !== 'number' ||
    !Number.isSafeInteger(r.revision) ||
    r.revision <= 0 ||
    typeof r.contentSha256 !== 'string' ||
    typeof r.fileCount !== 'number' ||
    typeof r.sizeBytes !== 'number' ||
    typeof r.publishedAt !== 'string'
  ) {
    return null
  }
  return {
    revision: r.revision,
    siteId: typeof r.siteId === 'string' && r.siteId ? r.siteId : null,
    contentSha256: r.contentSha256,
    fileCount: Math.max(0, Math.trunc(r.fileCount)),
    sizeBytes: Math.max(0, Math.trunc(r.sizeBytes)),
    hasServerApi: Boolean(r.hasServerApi),
    serverApiSha256: typeof r.serverApiSha256 === 'string' ? r.serverApiSha256 : '',
    publishedAt: r.publishedAt,
    actorUserId:
      typeof r.actorUserId === 'number' && Number.isSafeInteger(r.actorUserId) && r.actorUserId > 0
        ? r.actorUserId
        : null,
    actorLabel: typeof r.actorLabel === 'string' && r.actorLabel.trim() ? r.actorLabel.trim().slice(0, 120) : null,
    note: typeof r.note === 'string' && r.note.trim() ? r.note.trim().slice(0, 200) : null,
    rollbackFromRevision:
      typeof r.rollbackFromRevision === 'number' &&
      Number.isSafeInteger(r.rollbackFromRevision) &&
      r.rollbackFromRevision > 0
        ? r.rollbackFromRevision
        : null,
  }
}

export function resolveActiveReleaseRevision(siteDir: string, fallbackRevision: number): number {
  const currentLink = join(siteDir, 'current')
  if (!existsSync(currentLink)) return fallbackRevision
  try {
    const resolved = realpathSync(currentLink)
    const parts = resolved.split(sep)
    const leaf = parts[parts.length - 1] ?? ''
    const match = RELEASE_REV_RE.exec(leaf)
    if (match) {
      const rev = Number(match[1])
      if (Number.isSafeInteger(rev) && rev > 0) return rev
    }
  } catch {
    return fallbackRevision
  }
  return fallbackRevision
}

async function readDeploymentsLedger(siteDir: string): Promise<StoredEdgeDeployment[]> {
  const parsed = await readJsonIfExists<DeploymentsLedgerFile>(join(siteDir, 'deployments.json'))
  if (!parsed || !Array.isArray(parsed.deployments)) return []
  const seen = new Set<number>()
  const out: StoredEdgeDeployment[] = []
  for (const raw of parsed.deployments) {
    const item = normalizeStoredDeployment(raw)
    if (!item || seen.has(item.revision)) continue
    seen.add(item.revision)
    out.push(item)
  }
  return out
}

export async function recordDeploymentAndPruneReleases(args: {
  siteDir: string
  entry: StoredEdgeDeployment
  isSameLiveOwner: boolean
  maxRetained?: number
}): Promise<StoredEdgeDeployment[]> {
  const maxRetained =
    args.maxRetained !== undefined && Number.isFinite(args.maxRetained)
      ? Math.max(1, Math.min(MAX_RETAINED_SITE_DEPLOYMENTS_CAP, Math.trunc(args.maxRetained)))
      : resolveMaxRetainedSiteDeployments()
  const releasesDir = join(args.siteDir, 'releases')
  const prev = args.isSameLiveOwner ? await readDeploymentsLedger(args.siteDir) : []
  const filteredPrev = prev.filter((item) => {
    if (item.revision === args.entry.revision) return false
    if (args.entry.siteId && item.siteId && item.siteId !== args.entry.siteId) return false
    return existsSync(join(releasesDir, `rev-${item.revision}`))
  })
  const nextList = [args.entry, ...filteredPrev]
    .sort((a, b) => b.revision - a.revision)
    .slice(0, maxRetained)

  await atomicWriteJson(
    join(args.siteDir, 'deployments.json'),
    { deployments: nextList },
    { indent: 0, createDir: false, syncDir: false },
  )

  const keepNames = new Set<string>()
  for (const item of nextList) {
    keepNames.add(`rev-${item.revision}`)
    if (item.hasServerApi) keepNames.add(`rev-${item.revision}-server`)
  }
  for (const entry of readdirSync(releasesDir)) {
    if (!keepNames.has(entry)) {
      rmSync(join(releasesDir, entry), { recursive: true, force: true })
    }
  }
  return nextList
}

export async function listAvailableDeployments(args: {
  siteDir: string
  curMeta: StoredSiteMeta
}): Promise<EdgeDeploymentListResponse> {
  const releasesDir = join(args.siteDir, 'releases')
  const activeRevision = resolveActiveReleaseRevision(args.siteDir, args.curMeta.revision)
  const stored = await readDeploymentsLedger(args.siteDir)
  const valid = stored.filter((item) => {
    if (args.curMeta.siteId && item.siteId && item.siteId !== args.curMeta.siteId) return false
    return existsSync(join(releasesDir, `rev-${item.revision}`))
  })

  if (!valid.some((item) => item.revision === activeRevision) && existsSync(join(releasesDir, `rev-${activeRevision}`))) {
    valid.unshift({
      revision: activeRevision,
      siteId: args.curMeta.siteId ?? null,
      contentSha256: args.curMeta.contentSha256,
      fileCount: args.curMeta.fileCount,
      sizeBytes: args.curMeta.sizeBytes,
      hasServerApi: Boolean(args.curMeta.hasServerApi),
      serverApiSha256: '',
      publishedAt: args.curMeta.updatedAt,
      actorUserId: null,
      actorLabel: null,
      note: null,
      rollbackFromRevision: null,
    })
  }

  valid.sort((a, b) => b.revision - a.revision)
  return {
    activeRevision,
    deployments: valid.map((item) => ({
      ...item,
      isCurrent: item.revision === activeRevision,
    })),
  }
}

export async function collectDeploymentSnapshotBundle(args: {
  siteDir: string
  curMeta: StoredSiteMeta
  targetRevision: number
  maxSiteBytes: number
}): Promise<{ gzipped: Buffer; snapshot: EdgeDeploymentListItem }> {
  if (!Number.isSafeInteger(args.targetRevision) || args.targetRevision <= 0) {
    throw new SitesError('INVALID_INPUT', '无效的历史版本号', 400)
  }
  const list = await listAvailableDeployments({ siteDir: args.siteDir, curMeta: args.curMeta })
  const snapshot = list.deployments.find((item) => item.revision === args.targetRevision)
  if (!snapshot) {
    throw new SitesError(
      'SITE_NOT_FOUND',
      `未找到可恢复的历史版本 v${args.targetRevision}（可能已超过保留上限）`,
      404,
    )
  }
  const siteRoot = realpathSync(args.siteDir)
  const releasePath = join(args.siteDir, 'releases', `rev-${args.targetRevision}`)
  if (!existsSync(releasePath)) {
    throw new SitesError('SITE_NOT_FOUND', `历史版本 v${args.targetRevision} 文件已不存在`, 404)
  }
  const releaseReal = realpathSync(releasePath)
  if (!releaseReal.startsWith(siteRoot + sep)) {
    throw new SitesError('SITE_NOT_FOUND', '非法历史版本目录', 404)
  }
  let serverEntryReal: string | null = null
  const serverCandidate = join(args.siteDir, 'releases', `rev-${args.targetRevision}-server`, 'api.mjs')
  if (snapshot.hasServerApi && existsSync(serverCandidate)) {
    const resolved = realpathSync(serverCandidate)
    if (resolved.startsWith(siteRoot + sep)) serverEntryReal = resolved
  }
  const gzipped = await collectBundleFromRelease(releaseReal, serverEntryReal, args.maxSiteBytes)
  return { gzipped, snapshot }
}
