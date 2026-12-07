import { rootLogger } from '../logging/logger.js'
import type { EdgeDeploymentListItem, SiteDeploymentDto, SiteDeploymentsListDto } from './edgeDeployments.js'
import type { SitesRepo } from './repo.js'
import type { SitesEdgeClientExtended } from './siteOverhaulTypes.js'
import {
  type SiteAccessRole,
  SitesError,
  type UserSiteDto,
  type UserSiteRow,
  validateSiteSlug,
} from './types.js'

const deployLog = rootLogger.child({ module: 'sites.deployments' })

export interface SiteRollbackResultDto {
  site: UserSiteDto
  rolledBackFromRevision: number
  deployments: SiteDeploymentDto[]
}

export interface SiteDeploymentsServiceDeps {
  requireReady(): { repo: SitesRepo; edge: SitesEdgeClientExtended }
  reconcilePendingByUser(userId: number): Promise<void>
  assertCanEdit(row: UserSiteRow, actionLabel: string): void
  publishRollbackBundle(
    userId: number,
    args: {
      slug: string
      gzippedBundle: Buffer
      expectedSiteId: string
      expectedBaseRevision: number
      deployNote: string
      rollbackFromRevision: number
    },
  ): Promise<UserSiteDto>
}

function evaluateRollbackPermission(
  row: UserSiteRow,
  item: EdgeDeploymentListItem,
): { canRollback: boolean; rollbackBlockedReason: string | null } {
  if (item.isCurrent) {
    return { canRollback: false, rollbackBlockedReason: null }
  }
  const role: SiteAccessRole = row.accessRole ?? 'owner'
  if (role === 'viewer') {
    return { canRollback: false, rollbackBlockedReason: '仅站点所有者或可编辑协作者可回滚版本' }
  }
  if (role === 'editor') {
    const pgHasApi = Boolean(row.hasServerApi)
    const pgApprovedSha = row.serverApiSha256 ?? ''
    const snapHasApi = Boolean(item.hasServerApi)
    const snapSha = item.serverApiSha256 ?? ''
    const compatible = pgHasApi
      ? snapHasApi && Boolean(pgApprovedSha) && snapSha === pgApprovedSha
      : !snapHasApi && pgApprovedSha === '' && snapSha === ''
    if (!compatible) {
      return {
        canRollback: false,
        rollbackBlockedReason: '该历史版本包含不同的服务端 /api/* 代码，仅站点所有者可回滚',
      }
    }
  }
  return { canRollback: true, rollbackBlockedReason: null }
}

function mapDeploymentDto(row: UserSiteRow, item: EdgeDeploymentListItem): SiteDeploymentDto {
  const perm = evaluateRollbackPermission(row, item)
  return {
    revision: item.revision,
    contentSha256: item.contentSha256,
    fileCount: item.fileCount,
    sizeBytes: item.sizeBytes,
    hasServerApi: Boolean(item.hasServerApi),
    publishedAt: item.publishedAt,
    actorUserId: item.actorUserId ?? null,
    actorLabel: item.actorLabel ?? null,
    note: item.note ?? null,
    rollbackFromRevision: item.rollbackFromRevision ?? null,
    isCurrent: item.isCurrent,
    canRollback: perm.canRollback,
    rollbackBlockedReason: perm.rollbackBlockedReason,
  }
}

export async function listSiteDeploymentsWithDeps(
  deps: SiteDeploymentsServiceDeps,
  userId: number,
  rawSlug: string,
): Promise<SiteDeploymentsListDto> {
  const { repo, edge } = deps.requireReady()
  const slug = validateSiteSlug(rawSlug)
  await deps.reconcilePendingByUser(userId)
  const row = await repo.getByUserAndSlug(userId, slug)
  if (!row) {
    throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
  }
  if (!edge.listDeployments) {
    return {
      activeRevision: row.edgeRevision,
      currentRevision: row.edgeRevision,
      deployments: [
        {
          revision: row.edgeRevision,
          contentSha256: row.contentSha256,
          fileCount: row.fileCount,
          sizeBytes: row.sizeBytes,
          hasServerApi: Boolean(row.hasServerApi),
          publishedAt: row.lastPublishedAt.toISOString(),
          actorUserId: row.userId,
          actorLabel: row.ownerDisplayName || row.ownerEmail || null,
          note: null,
          rollbackFromRevision: null,
          isCurrent: true,
          canRollback: false,
          rollbackBlockedReason: null,
        },
      ],
    }
  }
  const edgeList = await edge.listDeployments({
    slug,
    siteId: row.id,
    expectedRevision: row.edgeRevision,
  })
  return {
    activeRevision: edgeList.activeRevision,
    currentRevision: row.edgeRevision,
    deployments: edgeList.deployments.map((item) => mapDeploymentDto(row, item)),
  }
}

export async function rollbackSiteDeploymentWithDeps(
  deps: SiteDeploymentsServiceDeps,
  userId: number,
  rawSlug: string,
  input: { targetRevision: number; expectedRevision?: number },
): Promise<SiteRollbackResultDto> {
  const { repo, edge } = deps.requireReady()
  const slug = validateSiteSlug(rawSlug)
  if (!Number.isSafeInteger(input.targetRevision) || input.targetRevision <= 0) {
    throw new SitesError('INVALID_INPUT', '请指定有效的历史版本号', 400)
  }
  if (
    input.expectedRevision !== undefined &&
    (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision <= 0)
  ) {
    throw new SitesError('INVALID_INPUT', '无效的基线版本号 expectedRevision', 400)
  }
  await deps.reconcilePendingByUser(userId)
  const row = await repo.getByUserAndSlug(userId, slug)
  if (!row) {
    throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
  }
  deps.assertCanEdit(row, '回滚历史版本')
  if (input.expectedRevision !== undefined && row.edgeRevision !== input.expectedRevision) {
    throw new SitesError('STALE_REVISION', '站点已有新的发布或变更，请刷新版本列表后再回滚', 409)
  }
  if (!edge.pullDeploymentBundle) {
    throw new SitesError('EDGE_UNAVAILABLE', '当前边缘节点不支持版本快照回滚', 502, true)
  }
  if (edge.listDeployments) {
    const listed = await edge.listDeployments({
      slug,
      siteId: row.id,
      expectedRevision: row.edgeRevision,
    })
    if (listed.activeRevision === input.targetRevision) {
      throw new SitesError('INVALID_INPUT', `版本 v${input.targetRevision} 已是当前线上生效版本`, 400)
    }
  }
  const gzippedBundle = await edge.pullDeploymentBundle({
    slug,
    siteId: row.id,
    expectedRevision: row.edgeRevision,
    targetRevision: input.targetRevision,
  })
  const updatedSite = await deps.publishRollbackBundle(userId, {
    slug,
    gzippedBundle,
    expectedSiteId: row.id,
    expectedBaseRevision: input.expectedRevision ?? row.edgeRevision,
    deployNote: `回滚自版本 v${input.targetRevision}`,
    rollbackFromRevision: input.targetRevision,
  })
  deployLog.info('site rolled back to historical deployment snapshot', {
    event: 'site.deployment.rollback',
    siteId: row.id,
    slug,
    actorUserId: userId,
    actorRole: row.accessRole ?? 'owner',
    fromRevision: row.edgeRevision,
    targetRevision: input.targetRevision,
    newRevision: updatedSite.edgeRevision,
    contentSha256: updatedSite.contentSha256,
  })
  let deployments: SiteDeploymentDto[] = []
  try {
    const refreshed = await listSiteDeploymentsWithDeps(deps, userId, slug)
    deployments = refreshed.deployments
  } catch {
    deployments = []
  }
  return {
    site: updatedSite,
    rolledBackFromRevision: input.targetRevision,
    deployments,
  }
}
