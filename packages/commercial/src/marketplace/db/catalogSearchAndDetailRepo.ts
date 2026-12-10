import {
  type MarketplacePluginType,
  type MarketplaceReviewSource,
  marketplaceReviewSource,
} from '@openclaude/protocol'
import { isDefaultConnectorArtifact } from '../../connectors/defaults/index.js'
import { projectSignedConnectorContract } from '../../connectors/spec/projection.js'
import {
  listVerifiedContractsWithMeta,
  loadVerifiedContractWithMeta,
} from '../../connectors/spec/review.js'
import { ConnectorSpecError } from '../../connectors/spec/types.js'
import { getPool } from '../../db/index.js'
import { query } from '../../db/queries.js'
import { isOfficialBiliAccountPluginIdentity } from '../../plugins/biliAccountContract.js'
import { availablePluginSlugs } from '../../plugins/catalogPolicy.js'
import { isOfficialDouyinPluginIdentity } from '../../plugins/douyinContract.js'
import { isOfficialKnowledgePlanetPluginIdentity } from '../../plugins/knowledgePlanetContract.js'
import { isOfficialLiteraturePluginIdentity } from '../../plugins/literatureDb/builtinContract.js'
import {
  listVerifiedRuntimePluginContracts,
  loadVerifiedRuntimePluginContract,
} from '../../plugins/review.js'
import { isOfficialWeiboPluginIdentity } from '../../plugins/weiboContract.js'
import { isOfficialZhihuPluginIdentity } from '../../plugins/zhihuContract.js'
import { PLATFORM_OFFICIAL_SKILL_SLUGS } from '../platformOfficialSkillsCatalog.js'
import type { RiskFlag } from '../skillScanner.js'
import {
  type ArtifactKind,
  type CallerOrgId,
  isMarketplaceArtifactAvailable,
  marketplacePluginType,
  toRating,
} from './typesAndErrors.js'

export interface ApprovedSearchRow {
  versionId: string
  slug: string
  kind: ArtifactKind
  pluginType: MarketplacePluginType | null
  name: string
  description: string
  tags: string[]
  artifactHash: string
  embeddingHash: string
  installCount: number
  benchmark: { withPassRate: number; withoutPassRate: number; cases: number } | null
  category: string | null
  useCases: string[]
  featuredRank: number | null
  usage30d: number
  users30d: number
  rating: { up: number; down: number } | null
  official?: boolean
}

const SEARCH_CATALOG_CAP = 500

export async function listApprovedForSearch(
  kind?: ArtifactKind,
  callerOrgId: CallerOrgId = null,
): Promise<ApprovedSearchRow[]> {
  const r = await query<{
    id: string
    slug: string
    kind: string
    plugin_type: string | null
    name: string
    description: string
    tags: unknown
    artifact_hash: string
    embedding_hash: string
    benchmark: unknown
    install_count: string | null
    category: string | null
    use_cases: unknown
    featured_rank: number | string | null
    usage30d: string | null
    users30d: string | null
    rating_up: string | null
    rating_down: string | null
    review_source: string | null
  }>(
    `SELECT v.id::text, v.slug, l.kind, l.plugin_type, v.name, v.description, v.tags, v.artifact_hash, v.embedding_hash,
            v.benchmark, ic.n::text AS install_count,
            v.category, v.use_cases, l.featured_rank,
            us.usage_n::text AS usage30d, us.users_n::text AS users30d,
            rt.up_n::text AS rating_up, rt.down_n::text AS rating_down,
            v.review_source
       FROM marketplace_skill_listings l
       JOIN marketplace_skill_versions v ON v.id = l.current_approved_version_id
       LEFT JOIN (SELECT slug, count(*) AS n FROM marketplace_installs
                   WHERE uninstalled_at IS NULL GROUP BY slug) ic ON ic.slug = l.slug
       LEFT JOIN (SELECT slug, count(*) AS usage_n, count(DISTINCT user_id) AS users_n
                    FROM marketplace_skill_usage_events
                   WHERE created_at >= NOW() - INTERVAL '30 days'
                     AND layer = 'hub'
                   GROUP BY slug) us ON us.slug = l.slug
       LEFT JOIN (SELECT slug,
                         count(*) FILTER (WHERE rating = 'up')   AS up_n,
                         count(*) FILTER (WHERE rating = 'down') AS down_n
                    FROM (SELECT DISTINCT e.slug, r.user_id, r.message_id, r.rating
                            FROM marketplace_skill_usage_events e
                            JOIN response_rating r ON r.trace_id = e.trace_id
                           WHERE e.trace_id IS NOT NULL AND e.layer = 'hub'
                             AND NOT ('implicit' = ANY(r.tags))) d
                   GROUP BY slug) rt ON rt.slug = l.slug
      WHERE l.state = 'active' AND v.status = 'approved'
            AND (l.kind <> 'connector' OR (
              v.security_review_state = 'security_approved'
              AND v.functional_verify_state IN ('verified','declarative_verified')
              AND v.exec_revoked_at IS NULL
            ))
            AND ($1::text IS NULL OR l.kind = $1)
            AND ($3::text[] IS NULL OR l.kind <> 'connector' OR l.slug = ANY($3::text[]))
            AND (l.org_id IS NULL OR l.org_id = $2::bigint)
      ORDER BY l.featured_rank ASC NULLS LAST, us.users_n DESC NULLS LAST,
               ic.n DESC NULLS LAST, v.id DESC
      LIMIT 501`,
    [kind ?? null, callerOrgId, availablePluginSlugs()],
  )
  if (r.rows.length > SEARCH_CATALOG_CAP) {
    console.warn(
      `[marketplace] search catalog exceeded cap (${SEARCH_CATALOG_CAP}); older listings invisible to search — move retrieval into SQL/pgvector`,
    )
    r.rows.length = SEARCH_CATALOG_CAP
  }
  const out: ApprovedSearchRow[] = []
  const pool = getPool()
  const declarativeVersionIds = r.rows
    .filter((row) => row.kind === 'connector' && row.plugin_type === 'declarative-http')
    .map((row) => Number(row.id))
  const runtimeVersionIds = r.rows
    .filter(
      (row) =>
        row.kind === 'connector' &&
        (row.plugin_type === 'sandboxed-local' || row.plugin_type === 'managed-browser'),
    )
    .map((row) => Number(row.id))
  const [verifiedDeclarative, verifiedRuntimeContracts] = await Promise.all([
    listVerifiedContractsWithMeta(declarativeVersionIds, pool),
    listVerifiedRuntimePluginContracts(runtimeVersionIds, pool),
  ])
  for (const x of r.rows) {
    if (!isMarketplaceArtifactAvailable(x.kind, x.slug)) continue
    if (
      x.kind === 'connector' &&
      !(x.plugin_type === 'declarative-http'
        ? verifiedDeclarative.has(Number(x.id))
        : verifiedRuntimeContracts.has(Number(x.id)))
    )
      continue
    const verifiedRuntime = verifiedRuntimeContracts.get(Number(x.id))
    const officialManagedBrowser =
      x.kind === 'connector' &&
      (isOfficialKnowledgePlanetPluginIdentity({
        slug: x.slug,
        pluginType: x.plugin_type,
        artifactHash: x.artifact_hash,
        execContractHash: verifiedRuntime?.execContractHash ?? null,
        reviewSource: x.review_source,
      }) ||
        isOfficialWeiboPluginIdentity({
          slug: x.slug,
          pluginType: x.plugin_type,
          artifactHash: x.artifact_hash,
          execContractHash: verifiedRuntime?.execContractHash ?? null,
          reviewSource: x.review_source,
        }) ||
        isOfficialZhihuPluginIdentity({
          slug: x.slug,
          pluginType: x.plugin_type,
          artifactHash: x.artifact_hash,
          execContractHash: verifiedRuntime?.execContractHash ?? null,
          reviewSource: x.review_source,
        }) ||
        isOfficialBiliAccountPluginIdentity({
          slug: x.slug,
          pluginType: x.plugin_type,
          artifactHash: x.artifact_hash,
          execContractHash: verifiedRuntime?.execContractHash ?? null,
          reviewSource: x.review_source,
        }) ||
        isOfficialDouyinPluginIdentity({
          slug: x.slug,
          pluginType: x.plugin_type,
          artifactHash: x.artifact_hash,
          execContractHash: verifiedRuntime?.execContractHash ?? null,
          reviewSource: x.review_source,
        }) ||
        isOfficialLiteraturePluginIdentity({
          slug: x.slug,
          pluginType: x.plugin_type,
          artifactHash: x.artifact_hash,
          execContractHash: verifiedRuntime?.execContractHash ?? null,
          reviewSource: x.review_source,
        }))
    const officialPlatformSkill =
      x.kind === 'skill' &&
      x.review_source === 'platform' &&
      PLATFORM_OFFICIAL_SKILL_SLUGS.has(x.slug)
    out.push({
      versionId: x.id,
      slug: x.slug,
      kind: x.kind as ArtifactKind,
      pluginType: marketplacePluginType(x.kind as ArtifactKind, x.plugin_type),
      name: x.name,
      description: x.description,
      tags: (x.tags as string[]) ?? [],
      artifactHash: x.artifact_hash,
      embeddingHash: x.embedding_hash,
      installCount: Number.parseInt(x.install_count ?? '0', 10) || 0,
      benchmark:
        (x.benchmark as { withPassRate: number; withoutPassRate: number; cases: number } | null) ??
        null,
      category: x.category ?? null,
      useCases: (x.use_cases as string[]) ?? [],
      featuredRank: x.featured_rank == null ? null : Number(x.featured_rank),
      usage30d: Number.parseInt(x.usage30d ?? '0', 10) || 0,
      users30d: Number.parseInt(x.users30d ?? '0', 10) || 0,
      rating: toRating(
        Number.parseInt(x.rating_up ?? '0', 10) || 0,
        Number.parseInt(x.rating_down ?? '0', 10) || 0,
      ),
      ...(officialManagedBrowser || officialPlatformSkill ? { official: true } : {}),
    })
  }
  return out
}

export interface ListingDetail {
  slug: string
  kind: ArtifactKind
  pluginType: MarketplacePluginType | null
  state: string
  ownerUserId: string
  version: string
  versionId: string
  name: string
  description: string
  tags: string[]
  artifactHash: string
  rawArtifact: string
  rawSkillMd: string | null
  manifest: unknown
  riskFlags: RiskFlag[]
  reviewSource: MarketplaceReviewSource | null
  installCount: number
  rawBundle: Record<string, string> | null
  benchmark: { withPassRate: number; withoutPassRate: number; cases: number } | null
  category: string | null
  useCases: string[]
  outcomeExamples: string[]
  humanMd: string | null
  featuredRank: number | null
  usage30d: number
  users30d: number
  rating: { up: number; down: number } | null
  official?: boolean
  preinstalled?: boolean
  connectorContract?: {
    authMode: string
    approvedOrigins: string[]
    actions: Array<{ id: string; effect: string }>
  } | null
}

export async function getListingDetail(
  slug: string,
  callerOrgId: CallerOrgId = null,
): Promise<ListingDetail | null> {
  const r = await query<{
    slug: string
    kind: string
    plugin_type: string | null
    state: string
    owner_user_id: string
    version: string
    vid: string
    name: string
    description: string
    tags: unknown
    artifact_hash: string
    raw_artifact: string
    raw_skill_md: string | null
    manifest: unknown
    risk_flags: unknown
    review_source: string | null
    raw_bundle: unknown
    benchmark: unknown
    install_count: string
    category: string | null
    use_cases: unknown
    outcome_examples: unknown
    human_md: string | null
    featured_rank: number | string | null
    usage30d: string
    users30d: string
    rating_up: string
    rating_down: string
  }>(
    `SELECT l.slug, l.kind, l.plugin_type, l.state, l.owner_user_id::text, v.version, v.id::text AS vid,
            v.name, v.description, v.tags, v.artifact_hash, v.raw_artifact, v.raw_skill_md,
            v.manifest, v.risk_flags, v.review_source, v.raw_bundle, v.benchmark,
            v.category, v.use_cases, v.outcome_examples, v.human_md, l.featured_rank,
            (SELECT count(*) FROM marketplace_installs i
              WHERE i.slug = l.slug AND i.uninstalled_at IS NULL)::text AS install_count,
            us.usage_n::text AS usage30d, us.users_n::text AS users30d,
            rt.up_n::text AS rating_up, rt.down_n::text AS rating_down
       FROM marketplace_skill_listings l
       JOIN marketplace_skill_versions v ON v.id = l.current_approved_version_id
       LEFT JOIN LATERAL (
              SELECT count(*) AS usage_n, count(DISTINCT u.user_id) AS users_n
                FROM marketplace_skill_usage_events u
               WHERE u.slug = l.slug AND u.created_at >= NOW() - INTERVAL '30 days'
                 AND u.layer = 'hub'
            ) us ON true
       LEFT JOIN LATERAL (
              SELECT count(*) FILTER (WHERE d.rating = 'up')   AS up_n,
                     count(*) FILTER (WHERE d.rating = 'down') AS down_n
                FROM (SELECT DISTINCT r.user_id, r.message_id, r.rating
                        FROM marketplace_skill_usage_events e
                        JOIN response_rating r ON r.trace_id = e.trace_id
                       WHERE e.trace_id IS NOT NULL AND e.slug = l.slug
                         AND e.layer = 'hub'
                         AND NOT ('implicit' = ANY(r.tags))) d
            ) rt ON true
      WHERE l.slug = $1 AND l.state = 'active' AND v.status = 'approved'
            AND (l.kind <> 'connector' OR (
              v.security_review_state = 'security_approved'
              AND v.functional_verify_state IN ('verified','declarative_verified')
              AND v.exec_revoked_at IS NULL
            ))
            AND (l.org_id IS NULL OR l.org_id = $2::bigint)`,
    [slug, callerOrgId],
  )
  const x = r.rows[0]
  if (!x || !isMarketplaceArtifactAvailable(x.kind, x.slug)) return null
  let connectorContract: ListingDetail['connectorContract'] = null
  let verifiedRuntimeExecContractHash: string | null = null
  if (x.kind === 'connector') {
    try {
      if (x.plugin_type === 'declarative-http') {
        const verified = await loadVerifiedContractWithMeta(Number(x.vid), getPool())
        connectorContract = projectSignedConnectorContract(verified.contract)
      } else if (x.plugin_type === 'sandboxed-local' || x.plugin_type === 'managed-browser') {
        const verified = await loadVerifiedRuntimePluginContract(Number(x.vid), getPool())
        verifiedRuntimeExecContractHash = verified.execContractHash
        const approvedOrigins =
          verified.pluginType === 'managed-browser'
            ? [...verified.contract.runtime.network.origins]
            : [
                ...new Set(
                  Object.values(verified.contract.runtime.brokerPolicy?.actions ?? {}).flatMap(
                    (action) => [...action.httpRead.origins],
                  ),
                ),
              ].sort()
        connectorContract = {
          authMode: verified.pluginType === 'managed-browser' ? 'managed_browser' : 'none',
          approvedOrigins,
          actions: verified.contract.actions.map((action) => ({
            id: action.id,
            effect: action.effect,
          })),
        }
      } else return null
    } catch (error) {
      if (error instanceof ConnectorSpecError) return null
      throw error
    }
  }
  const preinstalled = x.kind === 'connector' && isDefaultConnectorArtifact(x.slug, x.artifact_hash)
  const officialPlatformSkill =
    x.kind === 'skill' &&
    x.review_source === 'platform' &&
    PLATFORM_OFFICIAL_SKILL_SLUGS.has(x.slug)
  return {
    slug: x.slug,
    kind: x.kind as ArtifactKind,
    pluginType: marketplacePluginType(x.kind as ArtifactKind, x.plugin_type),
    state: x.state,
    ownerUserId: x.owner_user_id,
    version: x.version,
    versionId: x.vid,
    name: x.name,
    description: x.description,
    tags: (x.tags as string[]) ?? [],
    artifactHash: x.artifact_hash,
    rawArtifact: x.raw_artifact,
    rawSkillMd: x.raw_skill_md,
    manifest: x.kind === 'connector' ? null : (x.manifest ?? null),
    riskFlags: (x.risk_flags as RiskFlag[]) ?? [],
    reviewSource: marketplaceReviewSource(x.review_source),
    installCount: Number.parseInt(x.install_count, 10) || 0,
    rawBundle: (x.raw_bundle as Record<string, string> | null) ?? null,
    benchmark:
      (x.benchmark as { withPassRate: number; withoutPassRate: number; cases: number } | null) ??
      null,
    category: x.category ?? null,
    useCases: (x.use_cases as string[]) ?? [],
    outcomeExamples: (x.outcome_examples as string[]) ?? [],
    humanMd: x.human_md ?? null,
    featuredRank: x.featured_rank == null ? null : Number(x.featured_rank),
    usage30d: Number.parseInt(x.usage30d ?? '0', 10) || 0,
    users30d: Number.parseInt(x.users30d ?? '0', 10) || 0,
    rating: toRating(
      Number.parseInt(x.rating_up ?? '0', 10) || 0,
      Number.parseInt(x.rating_down ?? '0', 10) || 0,
    ),
    ...(officialPlatformSkill ? { official: true } : {}),
    ...(x.kind === 'connector'
      ? {
          official:
            preinstalled ||
            isOfficialKnowledgePlanetPluginIdentity({
              slug: x.slug,
              pluginType: x.plugin_type,
              artifactHash: x.artifact_hash,
              execContractHash: verifiedRuntimeExecContractHash,
              reviewSource: x.review_source,
            }) ||
            isOfficialWeiboPluginIdentity({
              slug: x.slug,
              pluginType: x.plugin_type,
              artifactHash: x.artifact_hash,
              execContractHash: verifiedRuntimeExecContractHash,
              reviewSource: x.review_source,
            }) ||
            isOfficialZhihuPluginIdentity({
              slug: x.slug,
              pluginType: x.plugin_type,
              artifactHash: x.artifact_hash,
              execContractHash: verifiedRuntimeExecContractHash,
              reviewSource: x.review_source,
            }) ||
            isOfficialBiliAccountPluginIdentity({
              slug: x.slug,
              pluginType: x.plugin_type,
              artifactHash: x.artifact_hash,
              execContractHash: verifiedRuntimeExecContractHash,
              reviewSource: x.review_source,
            }) ||
            isOfficialDouyinPluginIdentity({
              slug: x.slug,
              pluginType: x.plugin_type,
              artifactHash: x.artifact_hash,
              execContractHash: verifiedRuntimeExecContractHash,
              reviewSource: x.review_source,
            }) ||
            isOfficialLiteraturePluginIdentity({
              slug: x.slug,
              pluginType: x.plugin_type,
              artifactHash: x.artifact_hash,
              execContractHash: verifiedRuntimeExecContractHash,
              reviewSource: x.review_source,
            }),
          preinstalled,
          connectorContract,
        }
      : {}),
  }
}
