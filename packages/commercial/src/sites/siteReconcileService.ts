import type { SitesRepo } from './repo.js'
import {
  buildEdgeEnvPayload,
  effectiveAllowIndexing,
  sitesLog,
} from './serviceHelpers.js'
import type { SitesEdgeClientExtended } from './siteOverhaulTypes.js'

export interface SiteReconcileDeps {
  readonly enabled: boolean
  readonly repo?: SitesRepo
  readonly edge?: SitesEdgeClientExtended
  requireEnvSecrets(): { edgeSecret: string; dbEnvKey: Buffer }
  withSlugLock<T>(slug: string, fn: () => Promise<T>): Promise<T>
  withTwoSlugLocks<T>(slugA: string, slugB: string, fn: () => Promise<T>): Promise<T>
}

export async function reconcilePendingSitesByUserWithDeps(
  deps: SiteReconcileDeps,
  userId: number,
): Promise<void> {
  if (!deps.enabled || !deps.repo || !deps.edge) return
  const { repo, edge } = { repo: deps.repo, edge: deps.edge }
  const pending = await repo.listUnleasedPendingByUser(userId)
  if (pending.length === 0) return
  for (const cand of pending) {
    const ownerId = cand.userId
    if (cand.opKind === 'rename' && cand.opRenameToSlug) {
      const targetSlug = cand.opRenameToSlug
      await deps.withTwoSlugLocks(cand.slug, targetSlug, async () => {
        const claimed = await repo.tryClaimReconcileLease(cand.id, ownerId)
        if (!claimed) return
        try {
          const newStatus = await edge.getSiteStatus({ slug: targetSlug, siteId: claimed.row.id })
          const oldStatus = await edge.getSiteStatus({
            slug: claimed.row.slug,
            siteId: claimed.row.id,
          })
          const newMatchesId = newStatus.meta?.siteId === claimed.row.id
          const oldMatchesId = !oldStatus.meta?.siteId || oldStatus.meta.siteId === claimed.row.id
          const oldRenamedAway =
            !oldStatus.exists ||
            oldStatus.tombstone?.op === 'rename' ||
            (oldStatus.retired?.siteId === claimed.row.id && oldStatus.retired.op === 'rename')

          if (
            newStatus.exists &&
            newMatchesId &&
            newStatus.revision >= claimed.row.edgeRevision &&
            oldRenamedAway
          ) {
            let finalRev = newStatus.revision
            const envBundle = await buildEdgeEnvPayload(
              () => deps.requireEnvSecrets(),
              repo,
              ownerId,
              claimed.row.id,
              targetSlug,
            )
            if (
              newStatus.revision === claimed.row.edgeRevision ||
              (newStatus.meta?.envDigest ?? '') !== envBundle.digest ||
              (newStatus.meta?.previewAclVersion ?? 1) <
                Math.max(claimed.row.previewAclVersion ?? 1, claimed.row.previewAclTargetVersion ?? 1)
            ) {
              if (newStatus.meta) {
                const targetAcl = Math.max(
                  claimed.row.previewAclVersion ?? 1,
                  claimed.row.previewAclTargetVersion ?? 1,
                  newStatus.meta.previewAclVersion ?? 1,
                )
                await edge.updateMeta({
                  slug: targetSlug,
                  revision: claimed.row.edgeRevision + 1,
                  meta: {
                    siteId: claimed.row.id,
                    title: newStatus.meta.title,
                    visibility: newStatus.meta.visibility,
                    passwordSalt: newStatus.meta.passwordSalt,
                    passwordHash: newStatus.meta.passwordHash,
                    spaMode: newStatus.meta.spaMode,
                    allowIndexing: effectiveAllowIndexing(
                      newStatus.meta.visibility,
                      claimed.row.allowIndexing,
                    ),
                    customDomain: newStatus.meta.customDomain ?? null,
                    hasServerApi: Boolean(newStatus.meta.hasServerApi),
                    envDigest: envBundle.digest,
                    contentSha256: newStatus.meta.contentSha256,
                    previewAclVersion: targetAcl,
                    expectedBaseRevision: newStatus.revision,
                  },
                  encryptedEnvB64: envBundle.sealedB64,
                })
                finalRev = claimed.row.edgeRevision + 1
              }
            }
            await repo.commitRename({
              siteId: claimed.row.id,
              userId: ownerId,
              leaseId: claimed.leaseId,
              newSlug: targetSlug,
              edgeRevision: finalRev,
            })
          } else if (
            oldStatus.exists &&
            oldMatchesId &&
            oldStatus.revision === claimed.row.edgeRevision &&
            !newStatus.exists
          ) {
            await repo.abortRenameReservation(
              claimed.row.id,
              ownerId,
              claimed.leaseId,
              targetSlug,
              true,
            )
          } else {
            await repo.releaseLease(claimed.row.id, ownerId, claimed.leaseId, false)
          }
        } catch (err) {
          sitesLog.warn('reconcile pending rename failed', {
            siteId: claimed.row.id,
            userId: ownerId,
            slug: claimed.row.slug,
            targetSlug,
            err,
          })
          await repo
            .releaseLease(claimed.row.id, ownerId, claimed.leaseId, false)
            .catch((relErr) =>
              sitesLog.warn('releaseLease after rename reconcile failure failed', {
                siteId: claimed.row.id,
                err: relErr,
              }),
            )
        }
      })
      continue
    }

    await deps.withSlugLock(cand.slug, async () => {
      const claimed = await repo.tryClaimReconcileLease(cand.id, ownerId)
      if (!claimed) return
      try {
        const status = await edge.getSiteStatus({ slug: claimed.row.slug, siteId: claimed.row.id })

        if (claimed.row.opKind === 'delete') {
          const tombMatchesId = status.tombstone?.siteId === claimed.row.id
          const retiredDeleteMatches =
            status.retired?.siteId === claimed.row.id &&
            status.retired.op === 'delete' &&
            status.retired.revision > claimed.row.edgeRevision
          if (!status.exists && status.tombstoneRevision > claimed.row.edgeRevision && tombMatchesId) {
            await repo.commitDelete(claimed.row.id, ownerId, claimed.leaseId, status.tombstoneRevision)
          } else if (retiredDeleteMatches && status.retired) {
            await repo.commitDelete(claimed.row.id, ownerId, claimed.leaseId, status.retired.revision)
          } else if (status.exists && status.meta?.siteId === claimed.row.id) {
            await repo.releaseLease(claimed.row.id, ownerId, claimed.leaseId, true)
          } else {
            await repo.releaseLease(claimed.row.id, ownerId, claimed.leaseId, false)
          }
          return
        }

        if (status.exists && status.revision > 0 && status.meta) {
          if (
            claimed.row.edgeRevision === 0
              ? status.meta.siteId !== claimed.row.id
              : Boolean(status.meta.siteId && status.meta.siteId !== claimed.row.id)
          ) {
            if (claimed.row.edgeRevision === 0) {
              await repo.abortPublishPlaceholder(claimed.row.id, ownerId, claimed.leaseId)
            } else {
              await repo.releaseLease(claimed.row.id, ownerId, claimed.leaseId, false)
            }
            return
          }

          const envBundle = await buildEdgeEnvPayload(
            () => deps.requireEnvSecrets(),
            repo,
            ownerId,
            claimed.row.id,
            claimed.row.slug,
          )
          let effectiveDigest = status.meta.envDigest ?? ''

          if ((claimed.row.opKind === 'env' || effectiveDigest !== envBundle.digest) && edge.syncEnv) {
            await edge.syncEnv({
              slug: claimed.row.slug,
              siteId: claimed.row.id,
              revision: status.revision,
              expectedBaseRevision: status.revision,
              envDigest: envBundle.digest,
              encryptedEnvB64: envBundle.sealedB64,
            })
            effectiveDigest = envBundle.digest
          }

          const desiredAcl = Math.max(
            1,
            claimed.row.previewAclVersion ?? 1,
            claimed.row.previewAclTargetVersion ?? 1,
            status.meta.previewAclVersion ?? 1,
          )
          let effectiveRev = status.revision
          if ((status.meta.previewAclVersion ?? 1) < desiredAcl) {
            const bumpedRev = status.revision + 1
            await edge.updateMeta({
              slug: claimed.row.slug,
              revision: bumpedRev,
              meta: {
                siteId: claimed.row.id,
                title: status.meta.title,
                visibility: status.meta.visibility,
                passwordSalt: status.meta.passwordSalt,
                passwordHash: status.meta.passwordHash,
                spaMode: status.meta.spaMode,
                allowIndexing: effectiveAllowIndexing(
                  status.meta.visibility,
                  claimed.row.allowIndexing,
                ),
                customDomain: status.meta.customDomain ?? null,
                hasServerApi: Boolean(status.meta.hasServerApi),
                envDigest: effectiveDigest,
                contentSha256: status.meta.contentSha256,
                previewAclVersion: desiredAcl,
                expectedBaseRevision: status.revision,
              },
              encryptedEnvB64: envBundle.sealedB64,
            })
            effectiveRev = bumpedRev
          }

          if (
            effectiveRev > claimed.row.edgeRevision ||
            effectiveDigest !== claimed.row.envDigest ||
            claimed.row.opKind ||
            desiredAcl > (claimed.row.previewAclVersion ?? 1)
          ) {
            const shouldSyncDomain =
              status.meta.customDomain !== null || claimed.row.customDomainVerified
            const verifiedMatch =
              claimed.row.customDomainVerified &&
              claimed.row.customDomain !== null &&
              claimed.row.customDomain === status.meta.customDomain
            await repo.reconcileFromEdge({
              siteId: claimed.row.id,
              userId: ownerId,
              leaseId: claimed.leaseId,
              title: status.meta.title,
              visibility: status.meta.visibility,
              passwordSalt: status.meta.passwordSalt,
              passwordHash: status.meta.passwordHash,
              spaMode: status.meta.spaMode,
              ...(shouldSyncDomain
                ? {
                    customDomain: status.meta.customDomain ?? null,
                    customDomainVerified: verifiedMatch,
                  }
                : {}),
              originSessionId: null,
              hasServerApi: Boolean(status.meta.hasServerApi),
              previewAclVersion: desiredAcl,
              envDigest: effectiveDigest,
              fileCount: status.meta.fileCount,
              sizeBytes: status.meta.sizeBytes,
              contentSha256: status.meta.contentSha256,
              edgeRevision: effectiveRev,
            })
          } else {
            await repo.releaseLease(claimed.row.id, ownerId, claimed.leaseId, true)
          }
        } else if (claimed.row.edgeRevision === 0) {
          await repo.abortPublishPlaceholder(claimed.row.id, ownerId, claimed.leaseId)
        } else {
          // Never delete a PG row on non-delete ops (e.g. an intermediate crash or rename tombstone).
          await repo.releaseLease(claimed.row.id, ownerId, claimed.leaseId, true)
        }
      } catch (err) {
        sitesLog.warn('reconcile pending site operation failed', {
          siteId: claimed.row.id,
          userId: ownerId,
          slug: claimed.row.slug,
          opKind: claimed.row.opKind,
          err,
        })
        await repo
          .releaseLease(claimed.row.id, ownerId, claimed.leaseId, false)
          .catch((relErr) =>
            sitesLog.warn('releaseLease after reconcile failure failed', {
              siteId: claimed.row.id,
              err: relErr,
            }),
          )
      }
    })
  }
}
