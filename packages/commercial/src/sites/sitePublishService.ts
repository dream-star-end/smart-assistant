import type { SitePayPublishHookInput } from '../site-pay/types.js'
import type { SitesRepo } from './repo.js'
import {
  abortPublishPlaceholderBestEffort,
  assertSiteCanEdit,
  buildEdgeEnvPayload,
  effectiveAllowIndexing,
  extractBundleContentSummary,
  type PublishSiteInput,
  releaseLeaseBestEffort,
  sitesLog,
} from './serviceHelpers.js'
import type { SitesOverhaulRepo } from './siteOverhaulRepo.js'
import { normalizeSiteSourceDir, type SitesEdgeClientExtended } from './siteOverhaulTypes.js'
import {
  decodeSiteBundle,
  type EdgeMetaEnvelope,
  generateRandomSiteSlug,
  hashSitePassword,
  normalizeSiteTitle,
  parseSiteVisibility,
  type SiteAccessRole,
  SitesError,
  type SiteVisibility,
  toUserSiteDto,
  type UserSiteDto,
  type UserSiteRow,
  validateSitePasswordInput,
  validateSiteSlug,
} from './types.js'

export interface SitePublishDeps {
  readonly baseDomain: string
  readonly maxPerUser: number
  readonly maxSiteBytes: number
  readonly overhaulRepo?: SitesOverhaulRepo
  requireReady(): { repo: SitesRepo; edge: SitesEdgeClientExtended }
  requireEnvSecrets(): { edgeSecret: string; dbEnvKey: Buffer }
  reconcilePendingByUser(userId: number): Promise<void>
  withSlugLock<T>(slug: string, fn: () => Promise<T>): Promise<T>
  getSitePayBeforePublishHook():
    | ((input: {
        siteId: string
        slug: string
        contentSha256: string
        serverApiSha256: string
        edgeRevision: number
      }) => Promise<void>)
    | undefined
  triggerSitePayPublishHook(input: SitePayPublishHookInput): void
  recordReferredUserActivation(userId: number): Promise<boolean>
  scheduleThumbnailCapture(row: UserSiteRow): void
}

export async function publishSiteWithDeps(
  deps: SitePublishDeps,
  userId: number,
  input: PublishSiteInput,
): Promise<UserSiteDto> {
  const { repo, edge } = deps.requireReady()
  const decoded = decodeSiteBundle(input.gzippedBundle, deps.maxSiteBytes)

  const requestedVisibility =
    input.visibility !== undefined ? parseSiteVisibility(input.visibility) : undefined
  if (input.password !== undefined) {
    validateSitePasswordInput(input.password)
  }
  const normalizedSourceDir = normalizeSiteSourceDir(input.sourceDir)

  const explicitSlug =
    input.slug !== undefined && input.slug.trim() !== '' ? validateSiteSlug(input.slug) : null

  await deps.reconcilePendingByUser(userId)

  const attemptPublish = (slug: string): Promise<UserSiteRow> =>
    deps.withSlugLock(slug, async () => {
      const preHint = await repo.getByUserAndSlug(userId, slug)
      if (preHint) {
        assertSiteCanEdit(preHint, '发布更新')
        if ((preHint.accessRole ?? 'owner') !== 'owner') {
          if (input.visibility !== undefined || input.password !== undefined) {
            throw new SitesError('FORBIDDEN', '协作者不能修改站点访问可见性或访问口令', 403)
          }
        }
      }
      const hintVisibility: SiteVisibility = requestedVisibility ?? preHint?.visibility ?? 'public'
      const hintTitle =
        input.title !== undefined
          ? normalizeSiteTitle(input.title, slug)
          : preHint?.title || slug
      const hintSpaMode =
        input.spaMode !== undefined ? Boolean(input.spaMode) : (preHint?.spaMode ?? true)
      const hintAllowIndexing =
        input.allowIndexing !== undefined
          ? Boolean(input.allowIndexing)
          : (preHint?.allowIndexing ?? true)

      let preSalt: string | null = null
      let preHash: string | null = null
      if (hintVisibility === 'password') {
        if (input.password !== undefined) {
          const hashed = hashSitePassword(input.password)
          preSalt = hashed.salt
          preHash = hashed.hash
        } else if (
          preHint?.visibility === 'password' &&
          preHint.passwordSalt &&
          preHint.passwordHash
        ) {
          preSalt = preHint.passwordSalt
          preHash = preHint.passwordHash
        } else {
          throw new SitesError('PASSWORD_REQUIRED', '口令保护模式需要设置 4–128 位访问口令', 400)
        }
      }

      const reservation = await repo.beginPublishReservation({
        userId,
        slug,
        title: hintTitle,
        visibility: hintVisibility,
        passwordSalt: preSalt,
        passwordHash: preHash,
        spaMode: hintSpaMode,
        allowIndexing: hintAllowIndexing,
        ...(normalizedSourceDir !== undefined ? { sourceDir: normalizedSourceDir } : {}),
        originSessionId: input.originSessionId ?? null,
        bindOriginSession: input.bindOriginSession === true,
        hasServerApi: decoded.hasServerApi,
        serverApiSha256: decoded.serverApiSha256,
        ...(input.expectedSiteId !== undefined ? { expectedSiteId: input.expectedSiteId } : {}),
        ...(input.expectedBaseRevision !== undefined
          ? { expectedBaseRevision: input.expectedBaseRevision }
          : {}),
        ...(input.expectedBaseContentSha256 !== undefined
          ? { expectedBaseContentSha256: input.expectedBaseContentSha256 }
          : {}),
        ...(input.forceOverwrite ? { forceOverwrite: true } : {}),
        maxPerUser: deps.maxPerUser,
      })

      const ownerId = reservation.ownerUserId ?? userId
      const accessRole: SiteAccessRole = reservation.accessRole ?? 'owner'
      const lockedExisting = reservation.existing

      if (accessRole !== 'owner' && (input.visibility !== undefined || input.password !== undefined)) {
        await releaseLeaseBestEffort(repo, reservation.siteId, ownerId, reservation.leaseId, true)
        throw new SitesError('FORBIDDEN', '协作者不能修改站点访问可见性或访问口令', 403)
      }

      // B6 rollback safety: verify the live __oc_server/api.mjs bytes on Edge still match the
      // owner-approved PG serverApiSha256 so an out-of-band/pre-0345 write can never leave stale approvals active.
      if (
        accessRole === 'editor' &&
        (decoded.hasServerApi || lockedExisting?.hasServerApi || Boolean(lockedExisting?.serverApiSha256))
      ) {
        const releaseOnVerifyFail = async () => {
          if (reservation.isNewPlaceholder) {
            await abortPublishPlaceholderBestEffort(
              repo,
              reservation.siteId,
              ownerId,
              reservation.leaseId,
            )
          } else {
            await releaseLeaseBestEffort(
              repo,
              reservation.siteId,
              ownerId,
              reservation.leaseId,
              true,
            )
          }
        }
        if (!edge.pullBundle) {
          await releaseOnVerifyFail()
          throw new SitesError('EDGE_UNAVAILABLE', '当前边缘节点不支持校验线上服务端代码摘要', 502, true)
        }
        let liveDecoded: ReturnType<typeof decodeSiteBundle>
        try {
          const liveBuf = await edge.pullBundle({
            slug,
            siteId: reservation.siteId,
            expectedRevision: reservation.baseRevision,
          })
          liveDecoded = decodeSiteBundle(liveBuf, deps.maxSiteBytes)
        } catch (err) {
          await releaseOnVerifyFail()
          throw err
        }
        const pgHasApi = Boolean(lockedExisting?.hasServerApi)
        const pgApprovedSha = lockedExisting?.serverApiSha256 ?? ''
        if (
          liveDecoded.hasServerApi !== pgHasApi ||
          liveDecoded.serverApiSha256 !== pgApprovedSha ||
          liveDecoded.hasServerApi !== decoded.hasServerApi ||
          liveDecoded.serverApiSha256 !== decoded.serverApiSha256
        ) {
          await releaseOnVerifyFail()
          throw new SitesError(
            'FORBIDDEN',
            '站点当前线上服务端 /api/* 代码与所有者已批准摘要不一致，请先由站点所有者重新确认发布后再允许协作者更新',
            403,
          )
        }
      }

      const finalVisibility: SiteVisibility =
        accessRole === 'owner'
          ? (requestedVisibility ?? lockedExisting?.visibility ?? 'public')
          : (lockedExisting?.visibility ?? 'public')
      let finalSalt = preSalt
      let finalHash = preHash
      if (finalVisibility === 'password' && (input.password === undefined || accessRole !== 'owner')) {
        if (lockedExisting?.passwordSalt && lockedExisting.passwordHash) {
          finalSalt = lockedExisting.passwordSalt
          finalHash = lockedExisting.passwordHash
        } else if (!finalSalt || !finalHash) {
          if (reservation.isNewPlaceholder) {
            await repo.abortPublishPlaceholder(reservation.siteId, ownerId, reservation.leaseId)
          } else {
            await repo.releaseLease(reservation.siteId, ownerId, reservation.leaseId)
          }
          throw new SitesError('PASSWORD_REQUIRED', '口令保护模式需要设置 4–128 位访问口令', 400)
        }
      } else if (finalVisibility !== 'password') {
        finalSalt = null
        finalHash = null
      }

      const finalTitle =
        input.title !== undefined
          ? normalizeSiteTitle(input.title, slug)
          : lockedExisting?.title || hintTitle
      const finalSpa =
        input.spaMode !== undefined
          ? Boolean(input.spaMode)
          : (lockedExisting?.spaMode ?? hintSpaMode)
      const rawAllowIndexing =
        accessRole === 'owner' && input.allowIndexing !== undefined
          ? Boolean(input.allowIndexing)
          : (lockedExisting?.allowIndexing ?? hintAllowIndexing)
      const finalAllowIndexing = effectiveAllowIndexing(finalVisibility, rawAllowIndexing)

      const envPayload = await buildEdgeEnvPayload(
        () => deps.requireEnvSecrets(),
        repo,
        ownerId,
        reservation.siteId,
        slug,
      )
      const activeVerifiedDomain =
        lockedExisting?.customDomainVerified && lockedExisting.customDomain
          ? lockedExisting.customDomain
          : null
      const effectiveAclVersion = Math.max(
        1,
        lockedExisting?.previewAclVersion ?? 1,
        lockedExisting?.previewAclTargetVersion ?? 1,
      )
      const actorProfile =
        userId === ownerId && (preHint?.ownerDisplayName || preHint?.ownerEmail)
          ? (preHint.ownerDisplayName || preHint.ownerEmail)
          : await deps.overhaulRepo
              ?.getActiveUserProfile(userId)
              .then((u) => u?.displayName || u?.email || null)
              .catch(() => null)
      const meta: EdgeMetaEnvelope = {
        siteId: reservation.siteId,
        title: finalTitle,
        visibility: finalVisibility,
        passwordSalt: finalSalt,
        passwordHash: finalHash,
        spaMode: finalSpa,
        allowIndexing: finalAllowIndexing,
        customDomain: activeVerifiedDomain,
        hasServerApi: decoded.hasServerApi,
        envDigest: envPayload.digest,
        contentSha256: decoded.contentSha256,
        previewAclVersion: effectiveAclVersion,
        expectedBaseRevision: reservation.baseRevision,
        deployActorId: userId,
        ...(actorProfile ? { deployActorLabel: actorProfile } : {}),
        ...(input.deployNote ? { deployNote: input.deployNote } : {}),
        ...(input.rollbackFromRevision ? { rollbackFromRevision: input.rollbackFromRevision } : {}),
      }

      // OCV5-1172 #05: synchronously close old payment approval BEFORE mounting new bundle on Edge
      // whenever content or server API hashes change, so unreviewed code never serves live checkout.
      const beforePublishHook = deps.getSitePayBeforePublishHook()
      if (
        beforePublishHook &&
        (!lockedExisting ||
          decoded.contentSha256 !== lockedExisting.contentSha256 ||
          decoded.serverApiSha256 !== lockedExisting.serverApiSha256)
      ) {
        try {
          await beforePublishHook({
            siteId: reservation.siteId,
            slug,
            contentSha256: decoded.contentSha256,
            serverApiSha256: decoded.serverApiSha256,
            edgeRevision: reservation.edgeRevision,
          })
        } catch (err) {
          if (reservation.isNewPlaceholder) {
            await abortPublishPlaceholderBestEffort(
              repo,
              reservation.siteId,
              ownerId,
              reservation.leaseId,
            )
          } else {
            await releaseLeaseBestEffort(
              repo,
              reservation.siteId,
              ownerId,
              reservation.leaseId,
              true,
            )
          }
          throw err
        }
      }

      let committedOnEdge = false
      let pushResult: { needsEnvSync?: boolean; envDigest?: string } = {}
      let overriddenErr: Error | null = null
      try {
        pushResult = await edge.pushBundle({
          slug,
          revision: reservation.edgeRevision,
          gzippedBundle: input.gzippedBundle,
          meta,
          hasServerApi: decoded.hasServerApi,
        })
        committedOnEdge = true
      } catch (err) {
        if (err instanceof SitesError && err.code === 'EDGE_UNAVAILABLE') {
          try {
            const status = await edge.getSiteStatus({ slug, siteId: reservation.siteId })
            if (
              status.exists &&
              status.meta?.siteId === reservation.siteId &&
              status.revision === reservation.edgeRevision &&
              status.meta?.contentSha256 === decoded.contentSha256
            ) {
              committedOnEdge = true
            } else if (
              status.exists &&
              status.meta?.siteId &&
              status.meta.siteId !== reservation.siteId &&
              reservation.isNewPlaceholder
            ) {
              await abortPublishPlaceholderBestEffort(
                repo,
                reservation.siteId,
                ownerId,
                reservation.leaseId,
              )
              overriddenErr = new SitesError(
                'SLUG_TAKEN',
                `子域名 "${slug}" 已被占用，请更换名称`,
                409,
              )
            } else if (!status.exists && reservation.isNewPlaceholder) {
              await abortPublishPlaceholderBestEffort(
                repo,
                reservation.siteId,
                ownerId,
                reservation.leaseId,
              )
            } else if (
              status.exists &&
              (!status.meta?.siteId || status.meta.siteId === reservation.siteId) &&
              status.revision === reservation.baseRevision
            ) {
              await releaseLeaseBestEffort(
                repo,
                reservation.siteId,
                ownerId,
                reservation.leaseId,
                true,
              )
            } else {
              await releaseLeaseBestEffort(
                repo,
                reservation.siteId,
                ownerId,
                reservation.leaseId,
                false,
              )
            }
          } catch {
            await releaseLeaseBestEffort(
              repo,
              reservation.siteId,
              ownerId,
              reservation.leaseId,
              false,
            )
          }
        } else if (err instanceof SitesError && err.code === 'STALE_REVISION') {
          if (reservation.isNewPlaceholder) {
            await abortPublishPlaceholderBestEffort(
              repo,
              reservation.siteId,
              ownerId,
              reservation.leaseId,
            )
          } else {
            await releaseLeaseBestEffort(
              repo,
              reservation.siteId,
              ownerId,
              reservation.leaseId,
              false,
            )
          }
        } else if (reservation.isNewPlaceholder) {
          await abortPublishPlaceholderBestEffort(
            repo,
            reservation.siteId,
            ownerId,
            reservation.leaseId,
          )
        } else {
          await releaseLeaseBestEffort(
            repo,
            reservation.siteId,
            ownerId,
            reservation.leaseId,
            true,
          )
        }
        if (!committedOnEdge) throw overriddenErr ?? err
      }

      let committedDigest = envPayload.digest
      let markEnvPending = false
      let syncErr: Error | null = null
      if (pushResult?.needsEnvSync && edge.syncEnv) {
        try {
          await edge.syncEnv({
            slug,
            siteId: reservation.siteId,
            revision: reservation.edgeRevision,
            expectedBaseRevision: reservation.edgeRevision,
            envDigest: envPayload.digest,
            encryptedEnvB64: envPayload.sealedB64,
          })
        } catch (err) {
          committedDigest = pushResult.envDigest ?? ''
          markEnvPending = true
          syncErr = err instanceof Error ? err : new Error(String(err))
        }
      }

      const committed = await repo.commitPublish({
        siteId: reservation.siteId,
        userId: ownerId,
        leaseId: reservation.leaseId,
        title: finalTitle,
        visibility: finalVisibility,
        passwordSalt: finalSalt,
        passwordHash: finalHash,
        spaMode: finalSpa,
        allowIndexing: rawAllowIndexing,
        ...(accessRole === 'owner' && normalizedSourceDir !== undefined
          ? { sourceDir: normalizedSourceDir }
          : {}),
        originSessionId: accessRole === 'owner' ? (input.originSessionId ?? null) : null,
        bindOriginSession: accessRole === 'owner' && input.bindOriginSession === true,
        hasServerApi: decoded.hasServerApi,
        ...(accessRole === 'owner' ? { serverApiSha256: decoded.serverApiSha256 } : {}),
        previewAclVersion: effectiveAclVersion,
        envDigest: committedDigest,
        markEnvPending,
        pendingEnvDigest: markEnvPending ? envPayload.digest : null,
        fileCount: decoded.fileCount,
        sizeBytes: decoded.sizeBytes,
        contentSha256: decoded.contentSha256,
        edgeRevision: reservation.edgeRevision,
      })
      // OCV5-1172 #05/#06: Always trigger post-publish review hook once PG commit succeeds,
      // even if envSync failed afterwards, carrying extracted static content summary + server snippet.
      const serverApiFile = decoded.files.find(
        (f) => f.path === '__oc_server/api.mjs' || f.path === 'server/api.mjs',
      )
      const { contentSummary, scriptSha256 } = extractBundleContentSummary(decoded.files)
      deps.triggerSitePayPublishHook({
        siteId: committed.id,
        slug: committed.slug,
        ownerUserId: ownerId,
        title: committed.title,
        previousContentSha256: lockedExisting?.contentSha256 ?? null,
        previousServerApiSha256: lockedExisting?.serverApiSha256 ?? null,
        contentSha256: decoded.contentSha256,
        serverApiSha256: committed.serverApiSha256 ?? decoded.serverApiSha256 ?? '',
        edgeRevision: reservation.edgeRevision,
        hasServerApi: decoded.hasServerApi,
        fileSummary: decoded.files.slice(0, 60).map((f) => f.path),
        contentSummary,
        scriptSha256,
        serverApiSnippet: serverApiFile
          ? serverApiFile.content.toString('utf8').slice(0, 4000)
          : null,
      })
      if (syncErr) {
        throw new SitesError(
          'EDGE_UNAVAILABLE',
          `站点文件已发布，但环境变量同步到边缘节点失败，请重试: ${syncErr.message}`,
          502,
          true,
        )
      }
      void deps.recordReferredUserActivation(userId).catch((err) => {
        sitesLog.warn('sites_record_referred_user_activation_failed', {
          userId,
          err: err instanceof Error ? err.message : String(err),
        })
      })
      return {
        ...committed,
        accessRole,
        ownerEmail: preHint?.ownerEmail ?? committed.ownerEmail ?? null,
        ownerDisplayName: preHint?.ownerDisplayName ?? committed.ownerDisplayName ?? null,
        collaboratorCount: preHint?.collaboratorCount ?? committed.collaboratorCount ?? 0,
      }
    })

  if (explicitSlug) {
    const row = await attemptPublish(explicitSlug)
    deps.scheduleThumbnailCapture(row)
    return toUserSiteDto(row, deps.baseDomain)
  }

  for (let i = 0; i < 3; i++) {
    const candidate = generateRandomSiteSlug()
    try {
      const row = await attemptPublish(candidate)
      deps.scheduleThumbnailCapture(row)
      return toUserSiteDto(row, deps.baseDomain)
    } catch (err) {
      if (err instanceof SitesError && err.code === 'SLUG_TAKEN' && i < 2) continue
      throw err
    }
  }
  throw new SitesError('SLUG_TAKEN', '随机站点名冲突，请重试或手动指定 --slug', 409)
}
