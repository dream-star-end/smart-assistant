/**
 * Idempotent DB seeding runner for platform official marketplace agents.
 *
 * Extracted from `seedPlatformAgents.ts` so `marketplaceDb.ts` can read
 * `isPlatformPresetPaused` / `pausedPlatformPresetAgentSlugs` from the pure
 * catalog/policy module without creating a circular dependency.
 */
import { marketplaceArtifactHash, skillContentHash } from '@openclaude/storage'

import { query } from '../db/queries.js'
import { assertFlavorIdentity } from '../flavor/assertFlavor.js'
import {
  type AgentManifest,
  VETTED_AGENT_TOOLSETS,
  canonicalizeAgentManifest,
  validateAgentManifest,
} from './agentManifest.js'
import {
  MarketplaceError,
  approvePlatformVersion,
  publishSkillVersion,
  revokeListing,
} from './marketplaceDb.js'
import {
  DEPRECATED_GENERAL_AGENT_SLUGS,
  DEPRECATED_RESEARCH_AGENT_SLUGS,
  PLATFORM_ADMIN_AGENTS,
  PLATFORM_GENERAL_AGENTS,
  PLATFORM_RESEARCH_AGENTS,
  type PlatformAgentDef,
  type SeedPlatformAgentsDeps,
  type SeedPlatformAgentsResult,
  isPlatformPresetPaused,
} from './seedPlatformAgents.js'
import { scanSkillArtifact } from './skillScanner.js'

export type { SeedPlatformAgentsDeps, SeedPlatformAgentsResult }

/** 取最早的 active admin 作为平台 owner。无则返回 null。 */
async function resolveDefaultOwner(): Promise<number | null> {
  const r = await query<{ id: string }>(
    "SELECT id::text FROM users WHERE role = 'admin' AND status = 'active' ORDER BY id ASC LIMIT 1",
  )
  return r.rows[0] ? Number(r.rows[0].id) : null
}

/**
 * 幂等 seed 一组平台官方 agent 到市场 + 幂等下架一组已废弃 slug。共享核心:两条对外入口
 * (科研 / 通用)都走它,只是喂不同的 defs / deprecated。任何单个 agent 失败只记录、不抛
 * (不阻断启动)。返回结果供调用方 log。
 */
async function seedAgentDefs(
  defs: PlatformAgentDef[],
  deprecatedSlugs: readonly string[],
  deps: SeedPlatformAgentsDeps,
): Promise<SeedPlatformAgentsResult> {
  deps.signal?.throwIfAborted()
  assertFlavorIdentity()
  const out: SeedPlatformAgentsResult = {
    ownerUserId: null,
    seeded: [],
    skipped: [],
    deprecated: [],
    errors: [],
  }

  if (!deps.listPublicModels) {
    out.errors.push({ slug: '*', error: 'no pricing (listPublicModels missing) — skip seed' })
    return out
  }

  const ownerUserId = deps.ownerUserId ?? (await resolveDefaultOwner())
  if (ownerUserId == null) {
    out.errors.push({ slug: '*', error: 'no active admin owner — skip seed' })
    return out
  }
  out.ownerUserId = ownerUserId

  // 与两条发布入口同源:公开目录中的 GPT-5.6 也是合法 agent 模型。
  const allowedModels = new Set(deps.listPublicModels().map((m) => m.id))

  for (const def of defs) {
    deps.signal?.throwIfAborted()
    // A release policy pauses the preset identity as well as its fixed model.
    // Keep the approved artifact untouched so a later release can restore it.
    if (isPlatformPresetPaused(def.slug)) {
      out.skipped.push(def.slug)
      continue
    }
    try {
      const result = validateAgentManifest(def.body, {
        vettedToolsets: VETTED_AGENT_TOOLSETS,
        allowedModels,
      })
      if (!result.ok) {
        out.errors.push({ slug: def.slug, error: `invalid manifest: ${result.errors.join('; ')}` })
        continue
      }
      const manifest: AgentManifest = result.manifest

      // Platform presets have no per-user install row, so the 0151 legacy hash
      // gate cannot hide one during a source rollback. Keep required Plugins out
      // of evergreen presets while that rollback contract exists; installable
      // marketplace Agents remain free to declare them.
      if (manifest.capabilities.some((ref) => ref.kind === 'plugin' && !ref.optional)) {
        out.errors.push({
          slug: def.slug,
          error: 'required Plugin is not rollback-safe for a platform preset',
        })
        continue
      }

      // persona 过与发布路由相同的静态安全扫描(注入/泄密/…)。
      const scan = scanSkillArtifact({
        name: manifest.name,
        description: manifest.description,
        tags: manifest.tags,
        body: manifest.persona,
      })
      if (scan.blocked) {
        out.errors.push({
          slug: def.slug,
          error: `persona blocked by scanner: ${scan.flags.map((f) => f.code).join(',')}`,
        })
        continue
      }

      const rawArtifact = canonicalizeAgentManifest(manifest)
      const artifactHash = marketplaceArtifactHash(rawArtifact)
      // 复用发布路由的同一套插入。已存在同 (slug, version) → DUPLICATE_VERSION,视为已 seed,
      // 继续走 approvePlatformVersion 确保其 approved(幂等)。approvePlatformVersion 会校验
      // 已存在版本的 artifact_hash 与本次一致(否则拒批),防止把外来/历史同名版本误批成官方。
      let freshlyPublished = false
      try {
        await publishSkillVersion({
          slug: def.slug,
          ownerUserId,
          version: manifest.version,
          name: manifest.name,
          description: manifest.description,
          tags: manifest.tags,
          rawSkillMd: null,
          rawArtifact,
          manifest,
          kind: 'agent',
          artifactHash,
          embeddingHash: skillContentHash({
            name: manifest.name,
            description: manifest.description,
            tags: manifest.tags,
            use_cases: def.useCases,
          }),
          riskFlags: scan.flags,
          policyVersion: scan.policyVersion,
          submittedBy: ownerUserId,
          // 人向商品层元数据:category/useCases 常量(storefront,不进 manifest、不影响 artifactHash,
          // 故不触发重发版;approvePlatformVersion 只校验 artifact_hash 一致)。存量行由运维回填。
          category: def.category,
          useCases: def.useCases,
          // platform seed 立即 approvePlatformVersion,绝不走 AI 审批(红线):不入 AI 队列
          // → ai_review_state 恒 NULL → worker 永不 claim,结构性隔离(非时序竞态)。
          queueAiReview: false,
        })
        freshlyPublished = true
      } catch (e) {
        if (!(e instanceof MarketplaceError && e.code === 'DUPLICATE_VERSION')) throw e
      }

      // 平台自审批(官方内容,不走 reviewer≠author);幂等 + 校验内容一致。
      await approvePlatformVersion(def.slug, manifest.version, artifactHash)
      ;(freshlyPublished ? out.seeded : out.skipped).push(def.slug)
    } catch (e) {
      out.errors.push({ slug: def.slug, error: e instanceof Error ? e.message : String(e) })
    }
  }

  // 幂等下架已废弃的旧平台 agent。revokeListing 对已 revoked / 不存在的 slug 是无害幂等;
  // 仅平台 owner 持有这些 slug,不会误撤用户内容。单个失败只记录。
  const activeSlugs = new Set(defs.map((a) => a.slug))
  for (const slug of deprecatedSlugs) {
    deps.signal?.throwIfAborted()
    if (activeSlugs.has(slug)) continue // 防御:废弃集与在用集若重叠则跳过
    try {
      await revokeListing(slug, 'deprecated platform agent')
      out.deprecated.push(slug)
    } catch (e) {
      out.errors.push({
        slug,
        error: `revoke failed: ${e instanceof Error ? e.message : String(e)}`,
      })
    }
  }

  return out
}

/**
 * 幂等 seed 平台官方**科研** agent(科研助手)。调用方应 **gated on research_config.enabled**:
 * 研究开关关闭时科研能力本就 503,避免装到只会报错的 agent。
 */
export async function seedPlatformResearchAgents(
  deps: SeedPlatformAgentsDeps,
): Promise<SeedPlatformAgentsResult> {
  return seedAgentDefs(PLATFORM_RESEARCH_AGENTS, DEPRECATED_RESEARCH_AGENT_SLUGS, deps)
}

/**
 * 幂等 seed 平台官方**通用** agent(办公助手 + 编程助手)。能力全走容器内已就绪的本地
 * 能力(办公:渲染 CLI;编程:内置工具 + git/node/python),不依赖 research_config,故
 * **无条件** seed(仅受 marketplaceAgentsEnabled 的 v5 渠道门控约束)。
 */
export async function seedPlatformGeneralAgents(
  deps: SeedPlatformAgentsDeps,
): Promise<SeedPlatformAgentsResult> {
  // 管理员专属预设随通用 seed 同一启动入口(internalProxyBootstrap 仅调用本函数)一并幂等上架;
  // 上架≠对外可见:admin 门控在 platformPresets/marketplaceRoutes/sync/agentModelAuthority 四面实时核验。
  return seedAgentDefs(
    [...PLATFORM_GENERAL_AGENTS, ...PLATFORM_ADMIN_AGENTS],
    DEPRECATED_GENERAL_AGENT_SLUGS,
    deps,
  )
}

/**
 * 幂等 seed 管理员专属「平台运维专家」(platform-admin-ops)。与通用 seed 同一启动入口、同一幂等核心;
 * 上架(approved listing)只是事实,可见/可装/可执行的 admin 门控在 platformPresets / marketplaceRoutes /
 * internalMarketplaceSync / agentModelAuthority 四面实时核验,seed 本身不赋予任何普通租户访问。
 */
export async function seedPlatformAdminAgents(
  deps: SeedPlatformAgentsDeps,
): Promise<SeedPlatformAgentsResult> {
  return seedAgentDefs(PLATFORM_ADMIN_AGENTS, [], deps)
}
