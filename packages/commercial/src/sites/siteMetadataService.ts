import { randomBytes } from 'node:crypto'
import { encryptSiteSecretForDb } from './envCrypto.js'
import type { SitesRepo, StoredSiteEnvVarRow } from './repo.js'
import {
  abortRenameReservationBestEffort,
  assertSiteOwner,
  buildEdgeEnvPayload,
  buildEdgeEnvPayloadFromRows,
  buildEdgeMetaFromSite,
  effectiveAllowIndexing,
  hasAnySiteUpdateField,
  isOwnerOnlySitePatch,
  pushMetaWithLeaseHandling,
  releaseLeaseBestEffort,
  restoreEnvRowBestEffort,
  type SetSiteEnvVarInput,
  sitesLog,
  toEnvDtos,
  type UpdateSiteInput,
} from './serviceHelpers.js'
import { normalizeSiteSourceDir, type SitesEdgeClientExtended } from './siteOverhaulTypes.js'
import {
  customDomainTxtValueFor,
  type EdgeMetaEnvelope,
  hashSitePassword,
  normalizeSiteTitle,
  parseSiteVisibility,
  SITE_MAX_ENV_VALUE_BYTES,
  SITE_MAX_ENV_VARS,
  type SiteAccessRole,
  type SiteEnvVarDto,
  SitesError,
  type SiteVisibility,
  toUserSiteDto,
  type UserSiteDto,
  type UserSiteRow,
  validateCustomDomain,
  validateEnvVarKey,
  validateSitePasswordInput,
  validateSiteSlug,
} from './types.js'

export interface SiteMetadataDeps {
  readonly baseDomain: string
  readonly resolveTxt: (hostname: string) => Promise<string[][]>
  requireReady(): { repo: SitesRepo; edge: SitesEdgeClientExtended }
  requireEnvSecrets(): { edgeSecret: string; dbEnvKey: Buffer }
  reconcilePendingByUser(userId: number): Promise<void>
  withSlugLock<T>(slug: string, fn: () => Promise<T>): Promise<T>
  withTwoSlugLocks<T>(slugA: string, slugB: string, fn: () => Promise<T>): Promise<T>
  getSite(userId: number, rawSlug: string): Promise<UserSiteDto>
  scheduleThumbnailCapture(row: UserSiteRow): void
  deleteSiteThumbnail(siteId: string): Promise<void>
  getSitePayDeleteGuard(): ((siteId: string) => Promise<void>) | undefined
}

export async function updateSiteWithDeps(
  deps: SiteMetadataDeps,
  userId: number,
  rawSlug: string,
  patch: UpdateSiteInput,
): Promise<UserSiteDto> {
  const { repo, edge } = deps.requireReady()
  const slug = validateSiteSlug(rawSlug)
  if (!hasAnySiteUpdateField(patch)) {
    throw new SitesError('INVALID_INPUT', '没有需要更新的字段', 400)
  }
  if (patch.password !== undefined) {
    validateSitePasswordInput(patch.password)
  }
  const requestedVisibility =
    patch.visibility !== undefined ? parseSiteVisibility(patch.visibility) : undefined
  const normalizedSourceDir = normalizeSiteSourceDir(patch.sourceDir)
  let normalizedDomain: string | null | undefined = undefined
  if (patch.customDomain !== undefined) {
    normalizedDomain =
      patch.customDomain === null || patch.customDomain.trim() === ''
        ? null
        : validateCustomDomain(patch.customDomain, deps.baseDomain)
  }

  await deps.reconcilePendingByUser(userId)
  const touchesOwnerOnly = isOwnerOnlySitePatch(patch)

  const row = await deps.withSlugLock(slug, async () => {
    const { site, leaseId, nextRevision } = await repo.prepareMetaUpdate(
      userId,
      slug,
      'meta',
      null,
      normalizedDomain ?? null,
      !touchesOwnerOnly,
    )
    const ownerId = site.userId
    const accessRole: SiteAccessRole = site.accessRole ?? 'owner'
    if (touchesOwnerOnly && accessRole !== 'owner') {
      await releaseLeaseBestEffort(repo, site.id, ownerId, leaseId, true)
      throw new SitesError('FORBIDDEN', '仅站点所有者可修改访问权限、收录或自定义域名', 403)
    }

    const nextVisibility: SiteVisibility = requestedVisibility ?? site.visibility
    const nextTitle =
      patch.title !== undefined ? normalizeSiteTitle(patch.title, slug) : site.title
    const nextSpaMode = patch.spaMode !== undefined ? Boolean(patch.spaMode) : site.spaMode
    const persistedAllowIndexing =
      patch.allowIndexing !== undefined ? Boolean(patch.allowIndexing) : site.allowIndexing
    const nextEffectiveAllowIndexing = effectiveAllowIndexing(
      nextVisibility,
      persistedAllowIndexing,
    )

    let nextCustomDomain = site.customDomain
    let nextDomainVerified = site.customDomainVerified
    let nextDomainToken = site.customDomainToken
    if (normalizedDomain === null) {
      nextCustomDomain = null
      nextDomainVerified = false
      nextDomainToken = null
    } else if (normalizedDomain !== undefined && normalizedDomain !== site.customDomain) {
      nextCustomDomain = normalizedDomain
      nextDomainVerified = false
      nextDomainToken = randomBytes(16).toString('hex')
    } else if (normalizedDomain !== undefined && !nextDomainToken) {
      nextDomainToken = randomBytes(16).toString('hex')
    }

    const edgeCustomDomain = nextDomainVerified ? nextCustomDomain : null

    let nextSalt: string | null = null
    let nextHash: string | null = null
    if (nextVisibility === 'password') {
      if (patch.password !== undefined) {
        const hashed = hashSitePassword(patch.password)
        nextSalt = hashed.salt
        nextHash = hashed.hash
      } else if (site.passwordSalt && site.passwordHash) {
        nextSalt = site.passwordSalt
        nextHash = site.passwordHash
      } else {
        await releaseLeaseBestEffort(repo, site.id, ownerId, leaseId)
        throw new SitesError('PASSWORD_REQUIRED', '切换到口令保护模式需要设置 4–128 位访问口令', 400)
      }
    }

    const envPayload = await buildEdgeEnvPayload(
      () => deps.requireEnvSecrets(),
      repo,
      ownerId,
      site.id,
      slug,
    )
    const meta = buildEdgeMetaFromSite({
      site,
      envDigest: envPayload.digest,
      customDomain: edgeCustomDomain,
      title: nextTitle,
      visibility: nextVisibility,
      passwordSalt: nextSalt,
      passwordHash: nextHash,
      spaMode: nextSpaMode,
      allowIndexing: nextEffectiveAllowIndexing,
    })

    await pushMetaWithLeaseHandling({
      repo,
      edge,
      site,
      userId: ownerId,
      leaseId,
      nextRevision,
      meta,
      encryptedEnvB64: envPayload.sealedB64,
    })

    try {
      const committed = await repo.commitMetaUpdate({
        siteId: site.id,
        userId: ownerId,
        leaseId,
        title: nextTitle,
        visibility: nextVisibility,
        passwordSalt: nextSalt,
        passwordHash: nextHash,
        spaMode: nextSpaMode,
        ...(patch.allowIndexing !== undefined ? { allowIndexing: persistedAllowIndexing } : {}),
        ...(normalizedSourceDir !== undefined ? { sourceDir: normalizedSourceDir } : {}),
        customDomain: nextCustomDomain,
        customDomainVerified: nextDomainVerified,
        customDomainToken: nextDomainToken,
        envDigest: envPayload.digest,
        previewAclVersion: Math.max(1, site.previewAclVersion ?? 1, site.previewAclTargetVersion ?? 1),
        edgeRevision: nextRevision,
      })
      return {
        ...committed,
        accessRole,
        ownerEmail: site.ownerEmail ?? committed.ownerEmail ?? null,
        ownerDisplayName: site.ownerDisplayName ?? committed.ownerDisplayName ?? null,
        collaboratorCount: site.collaboratorCount ?? committed.collaboratorCount ?? 0,
      }
    } catch (err) {
      await releaseLeaseBestEffort(repo, site.id, ownerId, leaseId, false)
      throw err
    }
  })
  if (patch.visibility !== undefined && row.visibility !== 'disabled') {
    deps.scheduleThumbnailCapture(row)
  }
  return toUserSiteDto(row, deps.baseDomain)
}

export async function verifyCustomDomainWithDeps(
  deps: SiteMetadataDeps,
  userId: number,
  rawSlug: string,
): Promise<UserSiteDto> {
  const { repo, edge } = deps.requireReady()
  const slug = validateSiteSlug(rawSlug)
  await deps.reconcilePendingByUser(userId)

  const row = await deps.withSlugLock(slug, async () => {
    const current = await repo.getByUserAndSlug(userId, slug)
    if (!current) {
      throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
    }
    assertSiteOwner(current, '验证自定义域名')
    if (!current.customDomain) {
      throw new SitesError('INVALID_INPUT', '请先添加并保存自定义域名后再验证', 400)
    }
    if (!current.customDomainVerified) {
      if (!current.customDomainToken) {
        throw new SitesError('INVALID_INPUT', '缺少域名验证令牌，请重新保存域名后重试', 400)
      }
      const expectedTxt = customDomainTxtValueFor(current.id, current.customDomainToken)
      const txtHost = `_oc-site-verify.${current.customDomain}`
      let txtRows: string[][]
      try {
        txtRows = await deps.resolveTxt(txtHost)
      } catch {
        txtRows = []
      }
      const matched = txtRows.some((chunks) => chunks.join('').trim() === expectedTxt)
      if (!matched) {
        throw new SitesError(
          'INVALID_INPUT',
          `未在 ${txtHost} 检测到匹配的 TXT 记录 (${expectedTxt})，请等待 DNS 生效后重试`,
          400,
        )
      }
    }

    const { site, leaseId, nextRevision } = await repo.prepareMetaUpdate(
      userId,
      slug,
      'meta',
      null,
      current.customDomain,
    )
    if (
      site.id !== current.id ||
      site.customDomain !== current.customDomain ||
      site.customDomainToken !== current.customDomainToken ||
      site.edgeRevision !== current.edgeRevision
    ) {
      await releaseLeaseBestEffort(repo, site.id, userId, leaseId, true)
      throw new SitesError('STALE_REVISION', '站点域名配置在验证过程中发生变化，请重新验证', 409)
    }
    const envPayload = await buildEdgeEnvPayload(
      () => deps.requireEnvSecrets(),
      repo,
      userId,
      site.id,
      slug,
    )
    const meta = buildEdgeMetaFromSite({
      site,
      envDigest: envPayload.digest,
      customDomain: site.customDomain,
    })

    await pushMetaWithLeaseHandling({
      repo,
      edge,
      site,
      userId,
      leaseId,
      nextRevision,
      meta,
      encryptedEnvB64: envPayload.sealedB64,
    })

    try {
      return await repo.commitMetaUpdate({
        siteId: site.id,
        userId,
        leaseId,
        title: site.title,
        visibility: site.visibility,
        passwordSalt: site.passwordSalt,
        passwordHash: site.passwordHash,
        spaMode: site.spaMode,
        customDomain: site.customDomain,
        customDomainVerified: true,
        customDomainToken: site.customDomainToken,
        envDigest: envPayload.digest,
        edgeRevision: nextRevision,
      })
    } catch (err) {
      if (err instanceof SitesError && err.code === 'DOMAIN_TAKEN') {
        const revertMeta: EdgeMetaEnvelope = {
          ...meta,
          customDomain: null,
          expectedBaseRevision: nextRevision,
        }
        try {
          await edge.updateMeta({
            slug,
            revision: nextRevision + 1,
            meta: revertMeta,
            encryptedEnvB64: envPayload.sealedB64,
          })
        } catch (revertErr) {
          sitesLog.warn('sites_domain_taken_edge_revert_failed', {
            siteId: site.id,
            slug,
            err: revertErr instanceof Error ? revertErr.message : String(revertErr),
          })
        }
      }
      await releaseLeaseBestEffort(repo, site.id, userId, leaseId, false)
      throw err
    }
  })
  return toUserSiteDto(row, deps.baseDomain)
}

export async function renameSiteWithDeps(
  deps: SiteMetadataDeps,
  userId: number,
  rawOldSlug: string,
  rawNewSlug: string,
): Promise<UserSiteDto> {
  const { repo, edge } = deps.requireReady()
  const oldSlug = validateSiteSlug(rawOldSlug)
  const newSlug = validateSiteSlug(rawNewSlug)
  if (oldSlug === newSlug) {
    return deps.getSite(userId, oldSlug)
  }

  await deps.reconcilePendingByUser(userId)

  const row = await deps.withTwoSlugLocks(oldSlug, newSlug, async () => {
    const existing = await repo.getByUserAndSlug(userId, oldSlug)
    if (!existing) {
      throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${oldSlug}"`, 404)
    }
    assertSiteOwner(existing, '更改站点子域名')
    const { site, leaseId, nextRevision } = await repo.prepareRename(userId, oldSlug, newSlug)
    let committedOnEdge = false
    try {
      await edge.renameSite({
        slug: oldSlug,
        siteId: site.id,
        newSlug,
        revision: nextRevision,
        expectedBaseRevision: site.edgeRevision,
      })
      committedOnEdge = true
    } catch (err) {
      if (err instanceof SitesError && err.code === 'EDGE_UNAVAILABLE') {
        try {
          const newStatus = await edge.getSiteStatus({ slug: newSlug, siteId: site.id })
          if (
            newStatus.exists &&
            newStatus.revision === nextRevision &&
            newStatus.meta?.siteId === site.id
          ) {
            committedOnEdge = true
          } else {
            const oldStatus = await edge.getSiteStatus({ slug: oldSlug, siteId: site.id })
            if (
              oldStatus.exists &&
              oldStatus.revision === site.edgeRevision &&
              (!oldStatus.meta?.siteId || oldStatus.meta.siteId === site.id)
            ) {
              await abortRenameReservationBestEffort(repo, site.id, userId, leaseId, newSlug, true)
            } else {
              await releaseLeaseBestEffort(repo, site.id, userId, leaseId, false)
            }
          }
        } catch {
          await releaseLeaseBestEffort(repo, site.id, userId, leaseId, false)
        }
      } else if (err instanceof SitesError && err.code === 'STALE_REVISION') {
        await releaseLeaseBestEffort(repo, site.id, userId, leaseId, false)
      } else {
        await abortRenameReservationBestEffort(repo, site.id, userId, leaseId, newSlug, true)
      }
      if (!committedOnEdge) throw err
    }

    return repo.commitRename({
      siteId: site.id,
      userId,
      leaseId,
      newSlug,
      edgeRevision: nextRevision,
    })
  })
  return toUserSiteDto(row, deps.baseDomain)
}

export async function listEnvVarsWithDeps(
  deps: SiteMetadataDeps,
  userId: number,
  rawSlug: string,
): Promise<SiteEnvVarDto[]> {
  const { repo } = deps.requireReady()
  const slug = validateSiteSlug(rawSlug)
  await deps.reconcilePendingByUser(userId)
  const row = await repo.getByUserAndSlug(userId, slug)
  if (!row) throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
  assertSiteOwner(row, '查看或管理环境变量')
  const envRows = await repo.listSiteEnvRows(row.id, userId)
  return toEnvDtos(envRows)
}

export async function setEnvVarWithDeps(
  deps: SiteMetadataDeps,
  userId: number,
  rawSlug: string,
  input: SetSiteEnvVarInput,
): Promise<{ envVar: SiteEnvVarDto; envVars: SiteEnvVarDto[] }> {
  const { repo, edge } = deps.requireReady()
  const { dbEnvKey } = deps.requireEnvSecrets()
  const slug = validateSiteSlug(rawSlug)
  const key = validateEnvVarKey(input.key)
  if (typeof input.value !== 'string') {
    throw new SitesError('INVALID_INPUT', '环境变量值必须是字符串', 400)
  }
  if (Buffer.byteLength(input.value, 'utf8') > SITE_MAX_ENV_VALUE_BYTES) {
    throw new SitesError(
      'INVALID_INPUT',
      `单个环境变量值不能超过 ${SITE_MAX_ENV_VALUE_BYTES} 字节`,
      400,
    )
  }
  const isSecret = Boolean(input.isSecret)

  await deps.reconcilePendingByUser(userId)

  return deps.withSlugLock(slug, async () => {
    const { site, leaseId, nextRevision } = await repo.prepareMetaUpdate(userId, slug, 'env')
    const prevRows = await repo.listSiteEnvRows(site.id, userId)
    const prevRow = prevRows.find((r) => r.key === key)

    let savedRow: StoredSiteEnvVarRow
    let updatedRows: StoredSiteEnvVarRow[]
    let envPayload: { digest: string; sealedB64: string; totalBytes: number }
    try {
      if (isSecret) {
        const enc = encryptSiteSecretForDb({
          key: dbEnvKey,
          userId,
          siteId: site.id,
          envKey: key,
          plaintext: input.value,
        })
        savedRow = await repo.upsertSiteEnvRow({
          siteId: site.id,
          userId,
          key,
          isSecret: true,
          plainValue: null,
          ciphertext: enc.ciphertext,
          nonce: enc.nonce,
          maxEnvVars: SITE_MAX_ENV_VARS,
        })
      } else {
        savedRow = await repo.upsertSiteEnvRow({
          siteId: site.id,
          userId,
          key,
          isSecret: false,
          plainValue: input.value,
          ciphertext: null,
          nonce: null,
          maxEnvVars: SITE_MAX_ENV_VARS,
        })
      }
      updatedRows = await repo.listSiteEnvRows(site.id, userId)
      envPayload = buildEdgeEnvPayloadFromRows(
        () => deps.requireEnvSecrets(),
        userId,
        site.id,
        slug,
        updatedRows,
      )
    } catch (err) {
      await restoreEnvRowBestEffort(repo, site.id, userId, key, prevRow)
      await releaseLeaseBestEffort(repo, site.id, userId, leaseId, true)
      throw err
    }

    const meta = buildEdgeMetaFromSite({
      site,
      envDigest: envPayload.digest,
      customDomain: site.customDomainVerified ? site.customDomain : null,
    })

    try {
      await pushMetaWithLeaseHandling({
        repo,
        edge,
        site,
        userId,
        leaseId,
        nextRevision,
        meta,
        encryptedEnvB64: envPayload.sealedB64,
        preserveTargetOnAmbiguous: true,
      })
    } catch (err) {
      // Keep PG env mutation when failure is ambiguous (EDGE_UNAVAILABLE) so next reconcile converges Edge forward (P1 #10).
      if (!(err instanceof SitesError && err.code === 'EDGE_UNAVAILABLE')) {
        await restoreEnvRowBestEffort(repo, site.id, userId, key, prevRow)
      }
      throw err
    }

    await repo.commitMetaUpdate({
      siteId: site.id,
      userId,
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
      edgeRevision: nextRevision,
    })

    const envVars = toEnvDtos(updatedRows)
    const envVar = envVars.find((v) => v.key === savedRow.key)!
    return { envVar, envVars }
  })
}

export async function deleteEnvVarWithDeps(
  deps: SiteMetadataDeps,
  userId: number,
  rawSlug: string,
  rawKey: string,
): Promise<SiteEnvVarDto[]> {
  const { repo, edge } = deps.requireReady()
  const slug = validateSiteSlug(rawSlug)
  const key = validateEnvVarKey(rawKey)
  await deps.reconcilePendingByUser(userId)

  return deps.withSlugLock(slug, async () => {
    const existing = await repo.getByUserAndSlug(userId, slug)
    if (!existing) {
      throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
    }
    assertSiteOwner(existing, '管理环境变量')
    const initialRows = await repo.listSiteEnvRows(existing.id, userId)
    if (!initialRows.some((r) => r.key === key)) {
      return toEnvDtos(initialRows)
    }

    const { site, leaseId, nextRevision } = await repo.prepareMetaUpdate(userId, slug, 'env')
    const prevRows = await repo.listSiteEnvRows(site.id, userId)
    const prevRow = prevRows.find((r) => r.key === key)
    if (!prevRow) {
      await releaseLeaseBestEffort(repo, site.id, userId, leaseId, true)
      return toEnvDtos(prevRows)
    }

    await repo.deleteSiteEnvRow(site.id, userId, key)
    const updatedRows = await repo.listSiteEnvRows(site.id, userId)
    const envPayload = buildEdgeEnvPayloadFromRows(
      () => deps.requireEnvSecrets(),
      userId,
      site.id,
      slug,
      updatedRows,
    )
    const meta = buildEdgeMetaFromSite({
      site,
      envDigest: envPayload.digest,
      customDomain: site.customDomainVerified ? site.customDomain : null,
    })

    try {
      await pushMetaWithLeaseHandling({
        repo,
        edge,
        site,
        userId,
        leaseId,
        nextRevision,
        meta,
        encryptedEnvB64: envPayload.sealedB64,
        preserveTargetOnAmbiguous: true,
      })
    } catch (err) {
      if (!(err instanceof SitesError && err.code === 'EDGE_UNAVAILABLE')) {
        await restoreEnvRowBestEffort(repo, site.id, userId, key, prevRow)
      }
      throw err
    }

    await repo.commitMetaUpdate({
      siteId: site.id,
      userId,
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
      edgeRevision: nextRevision,
    })

    return toEnvDtos(updatedRows)
  })
}

export async function deleteSiteWithDeps(
  deps: SiteMetadataDeps,
  userId: number,
  rawSlug: string,
): Promise<{ ok: true; slug: string }> {
  const { repo, edge } = deps.requireReady()
  const slug = validateSiteSlug(rawSlug)
  await deps.reconcilePendingByUser(userId)
  await deps.withSlugLock(slug, async () => {
    const existing = await repo.getByUserAndSlug(userId, slug)
    if (!existing) {
      throw new SitesError('SITE_NOT_FOUND', `未找到站点 "${slug}"`, 404)
    }
    assertSiteOwner(existing, '删除站点')
    // OCV5-1172 #18: Guard against deleting a site with payment history BEFORE touching Edge
    // so we never end up with a half-deleted site (gone on Edge, blocked by FK in PG).
    const deleteGuard = deps.getSitePayDeleteGuard()
    if (deleteGuard) {
      await deleteGuard(existing.id)
    }
    const { site, leaseId, deleteRevision } = await repo.prepareDelete(userId, slug)
    let deletedOnEdge = false
    try {
      await edge.deleteSite({ slug, siteId: site.id, revision: deleteRevision })
      deletedOnEdge = true
    } catch (err) {
      if (err instanceof SitesError && err.code === 'EDGE_UNAVAILABLE') {
        try {
          const status = await edge.getSiteStatus({ slug, siteId: site.id })
          if (
            (!status.exists &&
              status.tombstoneRevision >= deleteRevision &&
              status.tombstone?.siteId === site.id) ||
            (status.retired?.siteId === site.id &&
              status.retired.op === 'delete' &&
              status.retired.revision >= deleteRevision)
          ) {
            deletedOnEdge = true
          } else if (
            status.exists &&
            (!status.meta?.siteId || status.meta.siteId === site.id) &&
            status.revision === site.edgeRevision
          ) {
            await releaseLeaseBestEffort(repo, site.id, userId, leaseId, true)
          } else {
            await releaseLeaseBestEffort(repo, site.id, userId, leaseId, false)
          }
        } catch {
          await releaseLeaseBestEffort(repo, site.id, userId, leaseId, false)
        }
      } else if (err instanceof SitesError && err.code === 'STALE_REVISION') {
        await releaseLeaseBestEffort(repo, site.id, userId, leaseId, false)
      } else {
        await releaseLeaseBestEffort(repo, site.id, userId, leaseId, true)
      }
      if (!deletedOnEdge) throw err
    }
    await repo.commitDelete(site.id, userId, leaseId, deleteRevision)
    void deps.deleteSiteThumbnail(site.id).catch((err) => {
      sitesLog.warn('sites_delete_thumbnail_failed', {
        siteId: site.id,
        err: err instanceof Error ? err.message : String(err),
      })
    })
  })
  return { ok: true, slug }
}
