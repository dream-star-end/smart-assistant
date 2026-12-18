import { randomBytes } from 'node:crypto'
import type { SitesRepo } from './repo.js'
import {
  assertSiteCanEdit,
  assertSiteOwner,
  buildEdgeEnvPayload,
  buildEdgeMetaFromSite,
  pushMetaWithLeaseHandling,
  releaseLeaseBestEffort,
  toCollaboratorDtos,
  toInviteDtos,
} from './serviceHelpers.js'
import type { SitesEdgeClientExtended } from './siteOverhaulTypes.js'
import {
  hashSiteInviteToken,
  normalizePreviewParentOrigin,
  parseSiteCollaboratorRole,
  SITE_MAX_ACTIVE_INVITES,
  SITE_MAX_COLLABORATORS,
  SITE_PREVIEW_BOOT_TTL_SEC,
  SITE_PREVIEW_TTL_SEC,
  type SiteAccessRole,
  type SiteCollaboratorDto,
  type SiteCollaboratorRole,
  type SiteInviteDto,
  type SiteInvitePreviewDto,
  type SitePreviewSessionDto,
  SitesError,
  signSitePreviewToken,
  toUserSiteDto,
  type UserSiteDto,
  validateSiteSlug,
} from './types.js'

export interface SiteSharingDeps {
  readonly baseDomain: string
  requireReady(): { repo: SitesRepo; edge: SitesEdgeClientExtended }
  requireEnvSecrets(): { edgeSecret: string; dbEnvKey: Buffer }
  reconcilePendingByUser(userId: number): Promise<void>
  withSlugLock<T>(slug: string, fn: () => Promise<T>): Promise<T>
}

export async function syncPreviewAclToEdgeWithDeps(
  deps: SiteSharingDeps,
  ownerUserId: number,
  slug: string,
): Promise<void> {
  const { repo, edge } = deps.requireReady()
  await deps.withSlugLock(slug, async () => {
    const { site, leaseId, nextRevision } = await repo.prepareMetaUpdate(ownerUserId, slug, 'meta')
    const currentAcl = Math.max(1, site.previewAclVersion ?? 1)
    const targetAcl = Math.max(currentAcl, site.previewAclTargetVersion ?? 1)
    if (currentAcl >= targetAcl) {
      await releaseLeaseBestEffort(repo, site.id, ownerUserId, leaseId, true)
      return
    }
    const envPayload = await buildEdgeEnvPayload(
      () => deps.requireEnvSecrets(),
      repo,
      ownerUserId,
      site.id,
      slug,
    )
    const meta = buildEdgeMetaFromSite({
      site,
      envDigest: envPayload.digest,
      customDomain: site.customDomainVerified ? site.customDomain : null,
      previewAclVersion: targetAcl,
    })
    await pushMetaWithLeaseHandling({
      repo,
      edge,
      site,
      userId: ownerUserId,
      leaseId,
      nextRevision,
      meta,
      encryptedEnvB64: envPayload.sealedB64,
    })
    try {
      await repo.commitMetaUpdate({
        siteId: site.id,
        userId: ownerUserId,
        leaseId,
        title: site.title,
        visibility: site.visibility,
        passwordSalt: site.passwordSalt,
        passwordHash: site.passwordHash,
        spaMode: site.spaMode,
        customDomain: site.customDomain,
        customDomainVerified: site.customDomainVerified,
        customDomainToken: site.customDomainToken,
        envDigest: envPayload.digest,
        previewAclVersion: targetAcl,
        edgeRevision: nextRevision,
      })
    } catch (err) {
      await releaseLeaseBestEffort(repo, site.id, ownerUserId, leaseId, false)
      throw err
    }
  })
}

export async function createPreviewSessionWithDeps(
  deps: SiteSharingDeps,
  userId: number,
  rawSlug: string,
  parentOriginRaw: string,
): Promise<SitePreviewSessionDto> {
  const { repo } = deps.requireReady()
  const { edgeSecret } = deps.requireEnvSecrets()
  const slug = validateSiteSlug(rawSlug)
  const parentOrigin = normalizePreviewParentOrigin(parentOriginRaw)
  await deps.reconcilePendingByUser(userId)
  const row = await repo.getByUserAndSlug(userId, slug)
  if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
  assertSiteCanEdit(row, '使用实时预览编辑')
  const nowSec = Math.floor(Date.now() / 1000)
  const bootExpSec = nowSec + SITE_PREVIEW_BOOT_TTL_SEC
  const sessionExpSec = nowSec + SITE_PREVIEW_TTL_SEC
  const bootCode = signSitePreviewToken({
    secret: edgeSecret,
    kind: 'boot',
    siteId: row.id,
    slug: row.slug,
    parentOrigin,
    aclVersion: Math.max(1, row.previewAclVersion ?? 1, row.previewAclTargetVersion ?? 1),
    nonce: randomBytes(16).toString('hex'),
    expSec: bootExpSec,
  })
  const siteOrigin = `https://${row.slug}.${deps.baseDomain}`
  return {
    bootstrapUrl: `${siteOrigin}/__oc_site_preview_bootstrap?code=${encodeURIComponent(bootCode)}`,
    siteOrigin,
    siteUrl: siteOrigin,
    expiresAt: new Date(sessionExpSec * 1000).toISOString(),
  }
}

export async function getSharingStateWithDeps(
  deps: SiteSharingDeps,
  userId: number,
  rawSlug: string,
): Promise<{
  site: UserSiteDto
  collaborators: SiteCollaboratorDto[]
  invites: SiteInviteDto[]
}> {
  const { repo } = deps.requireReady()
  const slug = validateSiteSlug(rawSlug)
  await deps.reconcilePendingByUser(userId)
  const row = await repo.getByUserAndSlug(userId, slug)
  if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
  const collaborators = repo.listCollaborators
    ? toCollaboratorDtos(await repo.listCollaborators(row.id))
    : []
  const invites =
    (row.accessRole ?? 'owner') === 'owner' && repo.listActiveInvites
      ? toInviteDtos(await repo.listActiveInvites(row.id, userId))
      : []
  return {
    site: toUserSiteDto(row, deps.baseDomain),
    collaborators,
    invites,
  }
}

export async function addCollaboratorByEmailWithDeps(
  deps: SiteSharingDeps,
  userId: number,
  rawSlug: string,
  input: { email: string; role?: SiteCollaboratorRole },
): Promise<{ collaborator: SiteCollaboratorDto; collaborators: SiteCollaboratorDto[] }> {
  const { repo } = deps.requireReady()
  if (!repo.upsertCollaboratorByEmail || !repo.listCollaborators) {
    throw new SitesError('INTERNAL', '当前存储层未启用协作管理', 501)
  }
  const slug = validateSiteSlug(rawSlug)
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : ''
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new SitesError('INVALID_INPUT', '请输入合法的邮箱地址', 400)
  }
  const role = parseSiteCollaboratorRole(input.role, 'editor')
  await deps.reconcilePendingByUser(userId)
  const row = await repo.getByUserAndSlug(userId, slug)
  if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
  assertSiteOwner(row, '添加协作者')
  const saved = await repo.upsertCollaboratorByEmail({
    siteId: row.id,
    ownerUserId: userId,
    email,
    role,
    maxCollaborators: SITE_MAX_COLLABORATORS,
  })
  await syncPreviewAclToEdgeWithDeps(deps, userId, slug)
  const all = await repo.listCollaborators(row.id)
  return {
    collaborator: toCollaboratorDtos([saved])[0]!,
    collaborators: toCollaboratorDtos(all),
  }
}

export async function updateCollaboratorRoleWithDeps(
  deps: SiteSharingDeps,
  userId: number,
  rawSlug: string,
  targetUserId: number,
  rawRole: SiteCollaboratorRole,
): Promise<{ collaborator: SiteCollaboratorDto; collaborators: SiteCollaboratorDto[] }> {
  const { repo } = deps.requireReady()
  if (!repo.updateCollaboratorRole || !repo.listCollaborators) {
    throw new SitesError('INTERNAL', '当前存储层未启用协作管理', 501)
  }
  if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
    throw new SitesError('INVALID_INPUT', '无效的用户 ID', 400)
  }
  const slug = validateSiteSlug(rawSlug)
  const role = parseSiteCollaboratorRole(rawRole)
  await deps.reconcilePendingByUser(userId)
  const row = await repo.getByUserAndSlug(userId, slug)
  if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
  assertSiteOwner(row, '修改协作者角色')
  const saved = await repo.updateCollaboratorRole({
    siteId: row.id,
    ownerUserId: userId,
    targetUserId,
    role,
  })
  await syncPreviewAclToEdgeWithDeps(deps, userId, slug)
  const all = await repo.listCollaborators(row.id)
  return {
    collaborator: toCollaboratorDtos([saved])[0]!,
    collaborators: toCollaboratorDtos(all),
  }
}

export async function removeCollaboratorWithDeps(
  deps: SiteSharingDeps,
  userId: number,
  rawSlug: string,
  targetUserId: number,
): Promise<{ ok: true; collaborators: SiteCollaboratorDto[] }> {
  const { repo } = deps.requireReady()
  if (!repo.removeCollaborator || !repo.listCollaborators) {
    throw new SitesError('INTERNAL', '当前存储层未启用协作管理', 501)
  }
  if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
    throw new SitesError('INVALID_INPUT', '无效的用户 ID', 400)
  }
  const slug = validateSiteSlug(rawSlug)
  await deps.reconcilePendingByUser(userId)
  const row = await repo.getByUserAndSlug(userId, slug)
  if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
  assertSiteOwner(row, '移除协作者')
  await repo.removeCollaborator({ siteId: row.id, ownerUserId: userId, targetUserId })
  await syncPreviewAclToEdgeWithDeps(deps, userId, slug)
  const all = await repo.listCollaborators(row.id)
  return { ok: true, collaborators: toCollaboratorDtos(all) }
}

export async function leaveSiteWithDeps(
  deps: SiteSharingDeps,
  userId: number,
  rawSlug: string,
): Promise<{ ok: true; slug: string }> {
  const { repo } = deps.requireReady()
  if (!repo.leaveSiteCollaborator) {
    throw new SitesError('INTERNAL', '当前存储层未启用协作管理', 501)
  }
  const slug = validateSiteSlug(rawSlug)
  await deps.reconcilePendingByUser(userId)
  const row = await repo.getByUserAndSlug(userId, slug)
  if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
  if ((row.accessRole ?? 'owner') === 'owner') {
    throw new SitesError('INVALID_INPUT', '站点所有者不能退出自己的站点', 400)
  }
  await repo.leaveSiteCollaborator(row.id, userId)
  await syncPreviewAclToEdgeWithDeps(deps, row.userId, slug)
  return { ok: true, slug }
}

export async function createInviteWithDeps(
  deps: SiteSharingDeps,
  userId: number,
  rawSlug: string,
  input: {
    role?: SiteCollaboratorRole
    expiresInHours?: number | null
    maxUses?: number | null
  },
): Promise<{ invite: SiteInviteDto; token: string; invites: SiteInviteDto[] }> {
  const { repo } = deps.requireReady()
  if (!repo.createInvite || !repo.listActiveInvites) {
    throw new SitesError('INTERNAL', '当前存储层未启用邀请链接', 501)
  }
  const slug = validateSiteSlug(rawSlug)
  const role = parseSiteCollaboratorRole(input.role, 'editor')
  let expiresAt: Date | null = null
  if (input.expiresInHours !== null) {
    const hours = input.expiresInHours === undefined ? 24 * 7 : Number(input.expiresInHours)
    if (!Number.isFinite(hours) || hours < 1 || hours > 24 * 365) {
      throw new SitesError('INVALID_INPUT', '邀请链接有效期需在 1 小时至 365 天之间', 400)
    }
    expiresAt = new Date(Date.now() + Math.trunc(hours * 3600 * 1000))
  }
  let maxUses: number | null = null
  if (input.maxUses !== undefined && input.maxUses !== null) {
    const parsedMax = Math.trunc(Number(input.maxUses))
    if (!Number.isSafeInteger(parsedMax) || parsedMax < 1 || parsedMax > 1000) {
      throw new SitesError('INVALID_INPUT', '最大使用次数需为 1–1000 的正整数', 400)
    }
    maxUses = parsedMax
  }
  await deps.reconcilePendingByUser(userId)
  const row = await repo.getByUserAndSlug(userId, slug)
  if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
  assertSiteOwner(row, '创建协作邀请链接')
  const token = randomBytes(24).toString('base64url')
  const tokenHash = hashSiteInviteToken(token)
  const created = await repo.createInvite({
    siteId: row.id,
    ownerUserId: userId,
    tokenHash,
    role,
    maxUses,
    expiresAt,
    maxActiveInvites: SITE_MAX_ACTIVE_INVITES,
  })
  const active = await repo.listActiveInvites(row.id, userId)
  return {
    invite: toInviteDtos([created])[0]!,
    token,
    invites: toInviteDtos(active),
  }
}

export async function revokeInviteWithDeps(
  deps: SiteSharingDeps,
  userId: number,
  rawSlug: string,
  inviteId: string,
): Promise<{ ok: true; invites: SiteInviteDto[] }> {
  const { repo } = deps.requireReady()
  if (!repo.revokeInvite || !repo.listActiveInvites) {
    throw new SitesError('INTERNAL', '当前存储层未启用邀请链接', 501)
  }
  const slug = validateSiteSlug(rawSlug)
  if (!inviteId || typeof inviteId !== 'string' || inviteId.length > 64) {
    throw new SitesError('INVALID_INPUT', '无效的邀请 ID', 400)
  }
  await deps.reconcilePendingByUser(userId)
  const row = await repo.getByUserAndSlug(userId, slug)
  if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
  assertSiteOwner(row, '撤销协作邀请链接')
  await repo.revokeInvite({ siteId: row.id, ownerUserId: userId, inviteId })
  const active = await repo.listActiveInvites(row.id, userId)
  return { ok: true, invites: toInviteDtos(active) }
}

export async function previewInviteWithDeps(
  deps: SiteSharingDeps,
  userId: number,
  rawToken: string,
): Promise<SiteInvitePreviewDto> {
  const { repo } = deps.requireReady()
  if (!repo.lookupInviteByTokenHash) {
    throw new SitesError('INTERNAL', '当前存储层未启用邀请链接', 501)
  }
  const token = typeof rawToken === 'string' ? rawToken.trim() : ''
  if (!token || token.length < 16 || token.length > 128) {
    throw new SitesError('INVITE_INVALID', '邀请链接无效或已过期', 404)
  }
  const lookup = await repo.lookupInviteByTokenHash(hashSiteInviteToken(token), userId)
  if (!lookup) {
    throw new SitesError('INVITE_INVALID', '邀请链接无效、已过期或已被撤销', 404)
  }
  return {
    valid: true,
    site: {
      id: lookup.site.id,
      slug: lookup.site.slug,
      title: lookup.site.title,
      url: `https://${lookup.site.slug}.${deps.baseDomain}`,
    },
    role: lookup.invite.role,
    ownerEmail: lookup.ownerEmail,
    ownerDisplayName: lookup.ownerDisplayName,
    expiresAt: lookup.invite.expiresAt ? lookup.invite.expiresAt.toISOString() : null,
    alreadyRole: lookup.alreadyRole,
  }
}

export async function acceptInviteWithDeps(
  deps: SiteSharingDeps,
  userId: number,
  rawToken: string,
): Promise<{ site: UserSiteDto; role: SiteAccessRole; alreadyMember: boolean }> {
  const { repo } = deps.requireReady()
  if (!repo.acceptInviteByTokenHash) {
    throw new SitesError('INTERNAL', '当前存储层未启用邀请链接', 501)
  }
  const token = typeof rawToken === 'string' ? rawToken.trim() : ''
  if (!token || token.length < 16 || token.length > 128) {
    throw new SitesError('INVITE_INVALID', '邀请链接无效或已过期', 404)
  }
  const result = await repo.acceptInviteByTokenHash(
    hashSiteInviteToken(token),
    userId,
    SITE_MAX_COLLABORATORS,
  )
  return {
    site: toUserSiteDto(result.site, deps.baseDomain),
    role: result.role,
    alreadyMember: result.alreadyMember,
  }
}
