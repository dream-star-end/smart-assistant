/**
 * GET /internal/v3/marketplace/sync — container-side hub reconciliation source.
 *
 * The container's mcp-memory calls this (with its container token) to fetch the
 * user's currently-installed, non-revoked marketplace skills (full SKILL.md +
 * artifact_hash). The container then writes/removes its hub/skills/<slug>/SKILL.md
 * accordingly. Pull model = same UID, no master-writes-volume; revoked skills
 * drop out of the list and get removed on the next sync (kill-switch).
 *
 * Auth reuses verifyContainerIdentity — identical to internalSkillEmbed.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

import { sendJson as kernelSendJson } from '@openclaude/kernel'
import {
  ContainerIdentityError,
  type ContainerIdentityRepo,
  verifyContainerIdentity,
} from '../auth/containerIdentity.js'
import { type Logger, rootLogger } from '../logging/logger.js'
import { loadMarketplaceRuntimeSnapshot } from '../marketplace/marketplaceDb.js'
import { marketplaceArtifactHash } from '@openclaude/storage'
import { canonicalBundleJson } from '../marketplace/bundle.js'
import { isActiveAdminUser, platformPresetAgentSlugs } from '../marketplace/platformPresets.js'
import { PLATFORM_ADMIN_AGENT_SLUGS } from '../marketplace/seedPlatformAgents.js'
import { REQUEST_ID_HEADER, ensureRequestId, setSecurityHeaders } from './util.js'
import type { FlavorIdentity } from '../flavor/assertFlavor.js'
import { projectIdentityCompat, registeredIdentityCompatProfiles } from '../identity/identityCompat.js'

export const MARKETPLACE_SYNC_PATH = '/internal/v3/marketplace/sync'

export interface MarketplaceSyncCtx {
  hostUuid: string
  boundIp: string
}

export type MarketplaceSyncHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: MarketplaceSyncCtx,
) => Promise<void>

export interface MarketplaceSyncDeps {
  identityRepo: ContainerIdentityRepo
  logger?: Logger
  /** Boot-verified deployment identity, never supplied by the HTTP caller. */
  flavorIdentity?: FlavorIdentity
  loadRuntimeSnapshot?: typeof loadMarketplaceRuntimeSnapshot
  loadPresetSlugs?: typeof platformPresetAgentSlugs
  /** 实时核验 active admin(默认查 PG users);测试注入。仅管理员容器下发 platform-admin-ops。 */
  loadIsAdmin?: (userId: number) => Promise<boolean>
}

function sendJson(res: ServerResponse, status: number, body: unknown, requestId: string): void {
  kernelSendJson(res, status, { ...(body as object), requestId })
}

export function makeMarketplaceSyncHandler(deps: MarketplaceSyncDeps): MarketplaceSyncHandler {
  const log = (deps.logger ?? rootLogger).child({ subsys: 'internalMarketplaceSync' })
  return async function handle(req, res, ctx) {
    setSecurityHeaders(res)
    const requestId = ensureRequestId(req)
    res.setHeader(REQUEST_ID_HEADER, requestId)

    let identity: Awaited<ReturnType<typeof verifyContainerIdentity>>
    try {
      identity = await verifyContainerIdentity(deps.identityRepo, ctx, req.headers.authorization)
    } catch (err) {
      if (err instanceof ContainerIdentityError) {
        log.child({ requestId }).warn('identity_failed', { errcode: err.code })
        sendJson(
          res,
          401,
          { error: { code: 'UNAUTHORIZED', message: 'identity verification failed' } },
          requestId,
        )
        return
      }
      throw err
    }

    try {
      // agents = 平台预设(current approved,evergreen)∪ 用户已装;同 slug 预设优先。
      // 与 my-agents 的合并规则一致 —— 预设对所有用户容器恒下发,无需安装。
      // 管理员专属预设(platform-admin-ops)只下发给**实时核验为 active admin** 的用户容器;
      // 核验失败/异常一律按非管理员(fail-closed)。
      const isAdmin = await (deps.loadIsAdmin ?? isActiveAdminUser)(identity.userId)
      const presetSlugs = await (deps.loadPresetSlugs ?? platformPresetAgentSlugs)({
        includeAdmin: isAdmin,
      })
      // Skill feed + Agent readiness 必须来自同一个 PG 快照；否则并发卸载/撤销会
      // 短暂下发“Agent 仍可执行、必需 Skill 已消失”的撕裂组合。
      const snapshot = await (deps.loadRuntimeSnapshot ?? loadMarketplaceRuntimeSnapshot)(
        identity.userId,
        presetSlugs,
      )
      const { skills, agentSets } = snapshot
      const identityCompat = projectIdentityCompat(
        identity.userId,
        registeredIdentityCompatProfiles(deps.flavorIdentity, identity.userId),
        snapshot,
      )
      // bundle 完整性:master 侧对 canonical JSON 计算 hash,容器侧独立复算比对。
      const skillsOut = skills.map((sk) => {
        if (!sk.bundle) return sk
        return { ...sk, bundleHash: marketplaceArtifactHash(canonicalBundleJson(sk.bundle)) }
      })
      // 防御:被降权管理员遗留的 admin 专属安装行、或旁路装上的行,非管理员一律不下发。
      const installedAgents = isAdmin
        ? agentSets.installed
        : agentSets.installed.filter((a) => !PLATFORM_ADMIN_AGENT_SLUGS.includes(a.slug))
      const agents = [...agentSets.presets, ...installedAgents]
      sendJson(res, 200, { skills: skillsOut, agents, identityCompat }, requestId)
    } catch (err) {
      log
        .child({ requestId, uid: identity.userId })
        .error('marketplace_sync_failed', { err: err as Error })
      sendJson(res, 500, { error: { code: 'INTERNAL', message: 'sync failed' } }, requestId)
    }
  }
}
