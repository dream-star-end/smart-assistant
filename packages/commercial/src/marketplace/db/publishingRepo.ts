import { isDefaultConnectorSlug } from '../../plugins/contracts/defaults/index.js'
import {
  isOfficialConnectorArtifact,
  OFFICIAL_MARKET_CONNECTOR_SLUGS,
  OFFICIAL_MARKET_CONNECTORS,
} from '../../plugins/contracts/official/index.js'
import { query, tx } from '../../db/queries.js'
import {
  BILI_ACCOUNT_PLUGIN_SLUG,
  BILI_ACCOUNT_PLUGIN_VERSION,
  COMPILED_BILI_ACCOUNT_PLUGIN,
} from '../../plugins/biliAccountContract.js'
import {
  COMPILED_DOUYIN_PLUGIN,
  DOUYIN_PLUGIN_SLUG,
  DOUYIN_PLUGIN_VERSION,
} from '../../plugins/douyinContract.js'
import {
  COMPILED_KNOWLEDGE_PLANET_PLUGIN,
  KNOWLEDGE_PLANET_PLUGIN_SLUG,
  KNOWLEDGE_PLANET_PLUGIN_VERSION,
} from '../../plugins/knowledgePlanetContract.js'
import {
  LITERATURE_PLUGIN_SLUG,
  LITERATURE_PLUGIN_VERSION,
} from '../../plugins/literatureDb/builtinArtifact.js'
import { COMPILED_LITERATURE_PLUGIN } from '../../plugins/literatureDb/builtinContract.js'
import {
  COMPILED_WEIBO_PLUGIN,
  WEIBO_PLUGIN_SLUG,
  WEIBO_PLUGIN_VERSION,
} from '../../plugins/weiboContract.js'
import {
  COMPILED_ZHIHU_PLUGIN,
  ZHIHU_PLUGIN_SLUG,
  ZHIHU_PLUGIN_VERSION,
} from '../../plugins/zhihuContract.js'
import { lockMarketplaceListing, lockMarketplaceVersion } from '../locking.js'
import {
  capabilityRequirementsFromManifest,
  validateCapabilityRequirements,
} from './capabilityValidation.js'
import {
  type ArtifactKind,
  FEATURED_RANK_MAX,
  FEATURED_RANK_MIN,
  isMarketplaceArtifactAvailable,
  isMarketplaceConnectorsChannelEnabled,
  isPgUniqueViolation,
  MarketplaceError,
  marketplacePluginType,
  type PublishInput,
} from './typesAndErrors.js'

/** Create the listing (owner- AND kind-locked) if new, then a pending version. */
async function publishSkillVersionInternal(
  input: PublishInput,
  allowOfficialKnowledgePlanetSeed: boolean,
): Promise<{ versionId: string }> {
  const kind: ArtifactKind = input.kind ?? 'skill'
  if (!isMarketplaceArtifactAvailable(kind, input.slug))
    throw new MarketplaceError('NOT_INSTALLABLE', '插件已下架')
  const pluginType = marketplacePluginType(kind, input.pluginType)
  const requirements =
    kind === 'agent' ? capabilityRequirementsFromManifest(input.manifest, input.slug) : []
  if (kind === 'connector' && !isMarketplaceConnectorsChannelEnabled())
    throw new MarketplaceError('NOT_INSTALLABLE', 'connector 类市场仅在 v5 可用')
  const rawArtifact = input.rawArtifact ?? input.rawSkillMd
  if (rawArtifact == null)
    throw new MarketplaceError('VERSION_NOT_FOUND', 'missing artifact content')
  if (
    isDefaultConnectorSlug(input.slug) ||
    ([
      KNOWLEDGE_PLANET_PLUGIN_SLUG,
      WEIBO_PLUGIN_SLUG,
      ZHIHU_PLUGIN_SLUG,
      BILI_ACCOUNT_PLUGIN_SLUG,
      DOUYIN_PLUGIN_SLUG,
      LITERATURE_PLUGIN_SLUG,
      ...OFFICIAL_MARKET_CONNECTOR_SLUGS,
    ].includes(input.slug) &&
      !allowOfficialKnowledgePlanetSeed)
  )
    throw new MarketplaceError(
      'SLUG_OWNED_BY_OTHER',
      `slug "${input.slug}" 为平台官方插件保留，不能发布`,
    )
  return tx(async (c) => {
    await query(
      `INSERT INTO marketplace_skill_listings (slug, owner_user_id, kind, plugin_type, org_id)
            VALUES ($1, $2, $3, $4, $5::bigint) ON CONFLICT (slug) DO NOTHING`,
      [input.slug, input.ownerUserId, kind, pluginType, input.orgId ?? null],
      c,
    )
    const listing = await query<{
      owner_user_id: string
      state: string
      kind: string
      plugin_type: string | null
      org_id: string | null
    }>(
      `SELECT owner_user_id::text, state, kind, plugin_type, org_id::text
         FROM marketplace_skill_listings WHERE slug = $1 FOR UPDATE`,
      [input.slug],
      c,
    )
    const row = listing.rows[0]
    if (!row) throw new MarketplaceError('VERSION_NOT_FOUND', 'listing vanished')
    if (BigInt(row.owner_user_id) !== BigInt(input.ownerUserId))
      throw new MarketplaceError('SLUG_OWNED_BY_OTHER', `slug "${input.slug}" 已被他人占用`)
    if (row.state === 'revoked')
      throw new MarketplaceError('LISTING_REVOKED', `slug "${input.slug}" 已被下架`)
    if (row.kind !== kind)
      throw new MarketplaceError(
        'KIND_MISMATCH',
        `slug "${input.slug}" 已是「${row.kind}」类型，不能作为「${kind}」发布`,
      )
    if (marketplacePluginType(row.kind as ArtifactKind, row.plugin_type) !== pluginType)
      throw new MarketplaceError(
        'KIND_MISMATCH',
        `slug "${input.slug}" 已是其它插件子类型，不能改写`,
      )
    await validateCapabilityRequirements(c, requirements, row.org_id)

    try {
      const aiReviewState = input.queueAiReview === false ? null : 'queued'
      const ins = await query<{ id: string }>(
        `INSERT INTO marketplace_skill_versions
           (slug, version, name, description, tags, raw_skill_md, raw_artifact, manifest,
            artifact_hash, embedding_hash, status, risk_flags, policy_version, submitted_by,
            raw_bundle, benchmark, ai_review_state,
            category, use_cases, outcome_examples, human_md)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8::jsonb,$9,$10,'pending',$11::jsonb,$12,$13,
                 $14::jsonb,$15::jsonb,$16,
                 $17,$18::jsonb,$19::jsonb,$20)
         RETURNING id::text`,
        [
          input.slug,
          input.version,
          input.name,
          input.description,
          JSON.stringify(input.tags),
          input.rawSkillMd,
          rawArtifact,
          input.manifest == null ? null : JSON.stringify(input.manifest),
          input.artifactHash,
          input.embeddingHash,
          JSON.stringify(input.riskFlags),
          input.policyVersion,
          input.submittedBy,
          input.rawBundle == null ? null : JSON.stringify(input.rawBundle),
          input.benchmark == null ? null : JSON.stringify(input.benchmark),
          aiReviewState,
          input.category ?? null,
          JSON.stringify(input.useCases ?? []),
          JSON.stringify(input.outcomeExamples ?? []),
          input.humanMd ?? null,
        ],
        c,
      )
      if (requirements.length > 0) {
        await query(
          `INSERT INTO marketplace_capability_requirements
             (agent_version_id, capability_slug, capability_kind, required)
           SELECT $1::bigint, x.slug, x.kind, x.required
             FROM jsonb_to_recordset($2::jsonb) AS x(slug text, kind text, required boolean)
           ON CONFLICT (agent_version_id, capability_slug, capability_kind)
           DO UPDATE SET required = EXCLUDED.required`,
          [ins.rows[0]!.id, JSON.stringify(requirements)],
          c,
        )
      }
      return { versionId: ins.rows[0]!.id }
    } catch (e) {
      if (isPgUniqueViolation(e))
        throw new MarketplaceError('DUPLICATE_VERSION', `版本 ${input.version} 已存在`)
      throw e
    }
  })
}

/** User/admin/Agent publication path. Platform-reserved slugs always fail closed. */
export async function publishSkillVersion(input: PublishInput): Promise<{ versionId: string }> {
  return publishSkillVersionInternal(input, false)
}

export async function publishOfficialKnowledgePlanetVersion(
  input: PublishInput,
): Promise<{ versionId: string }> {
  if (
    input.slug !== KNOWLEDGE_PLANET_PLUGIN_SLUG ||
    input.version !== KNOWLEDGE_PLANET_PLUGIN_VERSION ||
    input.kind !== 'connector' ||
    input.pluginType !== 'managed-browser' ||
    input.artifactHash !== COMPILED_KNOWLEDGE_PLANET_PLUGIN.artifactHash ||
    input.submittedBy !== input.ownerUserId ||
    input.queueAiReview !== false
  )
    throw new MarketplaceError(
      'ARTIFACT_MISMATCH',
      'Knowledge Planet platform seed identity does not match the pinned artifact',
    )
  return publishSkillVersionInternal(input, true)
}

export async function publishOfficialWeiboVersion(
  input: PublishInput,
): Promise<{ versionId: string }> {
  if (
    input.slug !== WEIBO_PLUGIN_SLUG ||
    input.version !== WEIBO_PLUGIN_VERSION ||
    input.kind !== 'connector' ||
    input.pluginType !== 'managed-browser' ||
    input.artifactHash !== COMPILED_WEIBO_PLUGIN.artifactHash ||
    input.submittedBy !== input.ownerUserId ||
    input.queueAiReview !== false
  )
    throw new MarketplaceError(
      'ARTIFACT_MISMATCH',
      'Weibo platform seed identity does not match the pinned artifact',
    )
  return publishSkillVersionInternal(input, true)
}

export async function publishOfficialZhihuVersion(
  input: PublishInput,
): Promise<{ versionId: string }> {
  if (
    input.slug !== ZHIHU_PLUGIN_SLUG ||
    input.version !== ZHIHU_PLUGIN_VERSION ||
    input.kind !== 'connector' ||
    input.pluginType !== 'managed-browser' ||
    input.artifactHash !== COMPILED_ZHIHU_PLUGIN.artifactHash ||
    input.submittedBy !== input.ownerUserId ||
    input.queueAiReview !== false
  )
    throw new MarketplaceError(
      'ARTIFACT_MISMATCH',
      'Zhihu platform seed identity does not match the pinned artifact',
    )
  return publishSkillVersionInternal(input, true)
}

export async function publishOfficialBiliAccountVersion(
  input: PublishInput,
): Promise<{ versionId: string }> {
  if (
    input.slug !== BILI_ACCOUNT_PLUGIN_SLUG ||
    input.version !== BILI_ACCOUNT_PLUGIN_VERSION ||
    input.kind !== 'connector' ||
    input.pluginType !== 'managed-browser' ||
    input.artifactHash !== COMPILED_BILI_ACCOUNT_PLUGIN.artifactHash ||
    input.submittedBy !== input.ownerUserId ||
    input.queueAiReview !== false
  )
    throw new MarketplaceError(
      'ARTIFACT_MISMATCH',
      'Bilibili account platform seed identity does not match the pinned artifact',
    )
  return publishSkillVersionInternal(input, true)
}

export async function publishOfficialDouyinVersion(
  input: PublishInput,
): Promise<{ versionId: string }> {
  if (
    input.slug !== DOUYIN_PLUGIN_SLUG ||
    input.version !== DOUYIN_PLUGIN_VERSION ||
    input.kind !== 'connector' ||
    input.pluginType !== 'managed-browser' ||
    input.artifactHash !== COMPILED_DOUYIN_PLUGIN.artifactHash ||
    input.submittedBy !== input.ownerUserId ||
    input.queueAiReview !== false
  )
    throw new MarketplaceError(
      'ARTIFACT_MISMATCH',
      'Douyin platform seed identity does not match the pinned artifact',
    )
  return publishSkillVersionInternal(input, true)
}

export async function publishOfficialLiteratureVersion(
  input: PublishInput,
): Promise<{ versionId: string }> {
  if (
    input.slug !== LITERATURE_PLUGIN_SLUG ||
    input.version !== LITERATURE_PLUGIN_VERSION ||
    input.kind !== 'connector' ||
    input.pluginType !== 'managed-browser' ||
    input.artifactHash !== COMPILED_LITERATURE_PLUGIN.artifactHash ||
    input.submittedBy !== input.ownerUserId ||
    input.queueAiReview !== false
  )
    throw new MarketplaceError(
      'ARTIFACT_MISMATCH',
      'Literature DB platform seed identity does not match the pinned artifact',
    )
  return publishSkillVersionInternal(input, true)
}

export async function publishOfficialMarketConnectorVersion(
  input: PublishInput,
): Promise<{ versionId: string }> {
  const official = OFFICIAL_MARKET_CONNECTORS.find((c) => c.slug === input.slug)
  if (
    official === undefined ||
    input.version !== official.version ||
    input.kind !== 'connector' ||
    input.pluginType !== 'declarative-http' ||
    !isOfficialConnectorArtifact(input.slug, input.artifactHash) ||
    input.submittedBy !== input.ownerUserId ||
    input.queueAiReview !== false
  )
    throw new MarketplaceError(
      'ARTIFACT_MISMATCH',
      'official connector seed identity does not match the pinned artifact',
    )
  return publishSkillVersionInternal(input, true)
}

/**
 * Publisher self-unlist: remove an active approved listing from search/install/sync without
 * using the admin kill-switch state.
 */
export async function ownerUnlistListing(
  slug: string,
  ownerUserId: number,
  reason = 'unlisted by owner',
): Promise<number[]> {
  const current = await query<{ version_id: string | null }>(
    `SELECT current_approved_version_id::text AS version_id
       FROM marketplace_skill_listings WHERE slug = $1`,
    [slug],
  )
  if (!current.rows[0]) throw new MarketplaceError('VERSION_NOT_FOUND', `slug "${slug}" 不存在`)
  const versionId = current.rows[0].version_id
  if (!versionId) throw new MarketplaceError('NOT_INSTALLABLE', `slug "${slug}" 当前未上架`)
  return tx(async (c) => {
    const version = await lockMarketplaceVersion(c, versionId)
    if (!version || version.slug !== slug)
      throw new MarketplaceError('NOT_INSTALLABLE', `slug "${slug}" 当前版本已变化`)
    const listing = await lockMarketplaceListing(c, slug)
    if (!listing) throw new MarketplaceError('VERSION_NOT_FOUND', `slug "${slug}" 不存在`)
    if (listing.kind === 'connector' && !isMarketplaceConnectorsChannelEnabled())
      throw new MarketplaceError('NOT_INSTALLABLE', 'connector 类市场仅在 v5 可用')
    if (BigInt(listing.ownerUserId) !== BigInt(ownerUserId))
      throw new MarketplaceError('SLUG_OWNED_BY_OTHER', `slug "${slug}" 不属于当前用户`)
    if (listing.state === 'revoked')
      throw new MarketplaceError('LISTING_REVOKED', `slug "${slug}" 已被平台下架`)
    if (listing.state !== 'active' || listing.currentApprovedVersionId !== version.id)
      throw new MarketplaceError('NOT_INSTALLABLE', `slug "${slug}" 当前未上架`)

    await query(
      `UPDATE marketplace_skill_listings
          SET state = 'unlisted', revoked_reason = $2, updated_at = NOW()
        WHERE slug = $1`,
      [slug, reason],
      c,
    )
    const affected = await query<{ user_id: string }>(
      `SELECT DISTINCT user_id::text FROM marketplace_installs
        WHERE slug = $1 AND uninstalled_at IS NULL`,
      [slug],
      c,
    )
    return affected.rows.map((x) => Number.parseInt(x.user_id, 10))
  })
}

/** Publisher self-withdraw: pending versions can be cancelled before admin review. */
export async function withdrawPublishVersion(
  versionId: string,
  ownerUserId: number,
): Promise<void> {
  await tx(async (c) => {
    const version = await lockMarketplaceVersion(c, versionId)
    if (!version) throw new MarketplaceError('VERSION_NOT_FOUND', 'version 不存在')
    const listing = await lockMarketplaceListing(c, version.slug)
    if (!listing) throw new MarketplaceError('VERSION_NOT_FOUND', 'listing 不存在')
    if (listing.kind === 'connector' && !isMarketplaceConnectorsChannelEnabled())
      throw new MarketplaceError('NOT_INSTALLABLE', 'connector 类市场仅在 v5 可用')
    if (
      BigInt(version.submittedBy) !== BigInt(ownerUserId) ||
      BigInt(listing.ownerUserId) !== BigInt(ownerUserId)
    ) {
      throw new MarketplaceError('SLUG_OWNED_BY_OTHER', `slug "${version.slug}" 不属于当前用户`)
    }
    if (version.status !== 'pending') throw new MarketplaceError('NOT_PENDING', '该版本已被审核')

    await query(
      `UPDATE marketplace_skill_versions
          SET status = 'rejected', reviewed_at = NOW(), review_note = '作者撤销发布',
              security_review_state = CASE
                WHEN $2::boolean AND security_review_state = 'draft' THEN 'security_rejected'
                ELSE security_review_state END,
              exec_revoked_at = CASE
                WHEN $2::boolean AND security_review_state = 'security_approved'
                  THEN COALESCE(exec_revoked_at, NOW())
                ELSE exec_revoked_at END,
              ai_review_state = CASE WHEN ai_review_state IN ('queued','running') THEN 'done' ELSE ai_review_state END
        WHERE id = $1`,
      [versionId, listing.kind === 'connector'],
      c,
    )
  })
}

/** Kill-switch: revoke a listing. Returns the user_ids with an active install (to notify). */
export async function revokeListing(slug: string, reason: string): Promise<number[]> {
  return tx(async (c) => {
    await query(
      'SELECT id FROM marketplace_skill_versions WHERE slug = $1 ORDER BY id FOR UPDATE',
      [slug],
      c,
    )
    const listing = await lockMarketplaceListing(c, slug)
    if (!listing) return []
    if (listing.kind === 'connector' && !isMarketplaceConnectorsChannelEnabled())
      throw new MarketplaceError('NOT_INSTALLABLE', 'connector 类市场仅在 v5 可用')
    await query(
      `UPDATE marketplace_skill_listings
          SET state = 'revoked', revoked_reason = $2, updated_at = NOW()
        WHERE slug = $1`,
      [slug, reason],
      c,
    )
    if (listing.kind === 'connector') {
      await query(
        `UPDATE marketplace_skill_versions
            SET exec_revoked_at = COALESCE(exec_revoked_at, NOW())
          WHERE slug = $1 AND security_review_state = 'security_approved'`,
        [slug],
        c,
      )
    }
    const affected = await query<{ user_id: string }>(
      `SELECT DISTINCT user_id::text FROM marketplace_installs
        WHERE slug = $1 AND uninstalled_at IS NULL`,
      [slug],
      c,
    )
    return affected.rows.map((x) => Number.parseInt(x.user_id, 10))
  })
}

export async function setListingFeaturedRank(slug: string, rank: number | null): Promise<void> {
  if (
    rank !== null &&
    (!Number.isInteger(rank) || rank < FEATURED_RANK_MIN || rank > FEATURED_RANK_MAX)
  ) {
    throw new Error(
      `featured_rank 越界:须为 ${FEATURED_RANK_MIN}..${FEATURED_RANK_MAX} 的整数或 null`,
    )
  }
  await tx(async (c) => {
    const listing = await query<{ state: string; kind: string }>(
      'SELECT state, kind FROM marketplace_skill_listings WHERE slug = $1 FOR UPDATE',
      [slug],
      c,
    )
    const row = listing.rows[0]
    if (!row) throw new MarketplaceError('VERSION_NOT_FOUND', `slug "${slug}" 不存在`)
    if (row.kind === 'connector' && !isMarketplaceConnectorsChannelEnabled())
      throw new MarketplaceError('NOT_INSTALLABLE', 'connector 类市场仅在 v5 可用')
    if (row.state !== 'active')
      throw new MarketplaceError(
        'LISTING_REVOKED',
        `slug "${slug}" 未上架(state=${row.state}),不可设为精选`,
      )
    await query(
      `UPDATE marketplace_skill_listings
          SET featured_rank = $2, updated_at = NOW()
        WHERE slug = $1`,
      [slug, rank],
      c,
    )
  })
}
