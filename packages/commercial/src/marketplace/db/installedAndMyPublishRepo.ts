import {
  type MarketplacePluginType,
  type MarketplaceReviewSource,
  marketplaceReviewSource,
} from '@openclaude/protocol'
import { type QueryRunner, query } from '../../db/queries.js'
import {
  type ArtifactKind,
  isMarketplaceAgentsChannelEnabled,
  isMarketplaceArtifactAvailable,
  isMarketplaceConnectorsChannelEnabled,
  marketplacePluginType,
  normalizeCapabilityScopeCache,
} from './typesAndErrors.js'

export interface InstalledRow {
  slug: string
  kind: ArtifactKind
  pluginType: MarketplacePluginType | null
  version: string
  versionId: string
  name: string
  artifactHash: string
  manualAgentIds: string[]
  agentIds: string[]
  installedAt: string
  listingState: string
  latestVersion: string | null
  latestVersionId: string | null
}

export async function listInstalled(userId: number, runner?: QueryRunner): Promise<InstalledRow[]> {
  const r = await query<{
    slug: string
    kind: string
    plugin_type: string | null
    version: string
    version_id: string
    name: string
    artifact_hash: string
    manual_agent_ids: unknown
    agent_ids: unknown
    installed_at: string
    state: string
    latest_version: string | null
    latest_version_id: string | null
  }>(
    `SELECT i.slug, l.kind, l.plugin_type, v.version, i.version_id::text, v.name, i.artifact_hash,
            COALESCE((
              SELECT jsonb_agg(b.agent_slug ORDER BY b.agent_slug)
                FROM marketplace_agent_capability_bindings b
               WHERE b.user_id = i.user_id AND b.capability_slug = i.slug
                 AND b.capability_kind = l.kind AND b.source = 'manual'
            ), '[]'::jsonb) AS manual_agent_ids,
            i.agent_ids,
            i.installed_at::text, l.state,
            cv.version AS latest_version, cv.id::text AS latest_version_id
       FROM marketplace_installs i
       JOIN marketplace_skill_versions v ON v.id = i.version_id
       JOIN marketplace_skill_listings l ON l.slug = i.slug
       LEFT JOIN marketplace_skill_versions cv ON cv.id = l.current_approved_version_id
      WHERE i.user_id = $1 AND i.uninstalled_at IS NULL
      ORDER BY i.installed_at DESC`,
    [userId],
    runner,
  )
  const agentsOk = isMarketplaceAgentsChannelEnabled()
  const connectorsOk = isMarketplaceConnectorsChannelEnabled()
  return r.rows
    .filter(
      (x) =>
        isMarketplaceArtifactAvailable(x.kind, x.slug) &&
        (agentsOk || x.kind !== 'agent') &&
        (connectorsOk || x.kind !== 'connector'),
    )
    .map((x) => ({
      slug: x.slug,
      kind: x.kind as ArtifactKind,
      pluginType: marketplacePluginType(x.kind as ArtifactKind, x.plugin_type),
      version: x.version,
      versionId: x.version_id,
      name: x.name,
      artifactHash: x.artifact_hash,
      manualAgentIds: normalizeCapabilityScopeCache(x.manual_agent_ids),
      agentIds: normalizeCapabilityScopeCache(x.agent_ids),
      installedAt: x.installed_at,
      listingState: x.state,
      latestVersion: x.latest_version,
      latestVersionId: x.latest_version_id,
    }))
}

export interface MyPublishRow {
  versionId: string
  slug: string
  kind: ArtifactKind
  pluginType: MarketplacePluginType | null
  version: string
  name: string
  status: string
  reviewNote: string | null
  reviewSource: MarketplaceReviewSource | null
  createdAt: string
  reviewedAt: string | null
  isCurrent: boolean
  listingState: string
}

/**
 * 发布者视角的自有提交列表(最近 50 条)。
 */
export async function listMyPublishes(userId: number): Promise<MyPublishRow[]> {
  const r = await query<{
    id: string
    slug: string
    kind: string
    plugin_type: string | null
    version: string
    name: string
    status: string
    review_note: string | null
    review_source: string | null
    created_at: string
    reviewed_at: string | null
    is_current: boolean | null
    state: string
  }>(
    `SELECT v.id::text, v.slug, l.kind, l.plugin_type, v.version, v.name, v.status,
            v.review_note, v.review_source, v.created_at::text, v.reviewed_at::text,
            (l.current_approved_version_id = v.id) AS is_current, l.state
       FROM marketplace_skill_versions v
       JOIN marketplace_skill_listings l ON l.slug = v.slug
      WHERE v.submitted_by = $1
      ORDER BY v.id DESC
      LIMIT 50`,
    [userId],
  )
  return r.rows.map((x) => ({
    versionId: x.id,
    slug: x.slug,
    kind: x.kind as ArtifactKind,
    pluginType: marketplacePluginType(x.kind as ArtifactKind, x.plugin_type),
    version: x.version,
    name: x.name,
    status: x.status,
    reviewNote: x.review_note,
    reviewSource: marketplaceReviewSource(x.review_source),
    createdAt: x.created_at,
    reviewedAt: x.reviewed_at,
    isCurrent: x.is_current === true,
    listingState: x.state,
  }))
}

export interface MyPublishVersionDetail extends MyPublishRow {
  submittedBy: string
  ownerUserId: string
  description: string
  tags: string[]
  rawArtifact: string
  rawSkillMd: string | null
  manifest: unknown
  rawBundle: Record<string, string> | null
  benchmark: { withPassRate: number; withoutPassRate: number; cases: number } | null
  category: string | null
  useCases: string[]
  outcomeExamples: string[]
  humanMd: string | null
}

/**
 * 读取指定版本的完整草稿详情。
 */
export async function getMyPublishVersionDetail(
  versionId: string,
  runner?: QueryRunner,
): Promise<MyPublishVersionDetail | null> {
  const r = await query<{
    id: string
    slug: string
    kind: string
    plugin_type: string | null
    version: string
    name: string
    description: string
    tags: unknown
    status: string
    review_note: string | null
    review_source: string | null
    created_at: string
    reviewed_at: string | null
    is_current: boolean | null
    state: string
    submitted_by: string
    owner_user_id: string
    raw_artifact: string
    raw_skill_md: string | null
    manifest: unknown
    raw_bundle: unknown
    benchmark: unknown
    category: string | null
    use_cases: unknown
    outcome_examples: unknown
    human_md: string | null
  }>(
    `SELECT v.id::text, v.slug, l.kind, l.plugin_type, v.version, v.name, v.description,
            v.tags, v.status, v.review_note, v.review_source, v.created_at::text, v.reviewed_at::text,
            (l.current_approved_version_id = v.id) AS is_current, l.state,
            v.submitted_by::text, l.owner_user_id::text,
            v.raw_artifact, v.raw_skill_md, v.manifest, v.raw_bundle, v.benchmark,
            v.category, v.use_cases, v.outcome_examples, v.human_md
       FROM marketplace_skill_versions v
       JOIN marketplace_skill_listings l ON l.slug = v.slug
      WHERE v.id = $1`,
    [versionId],
    runner,
  )
  const x = r.rows[0]
  if (!x) return null
  return {
    versionId: x.id,
    slug: x.slug,
    kind: x.kind as ArtifactKind,
    pluginType: marketplacePluginType(x.kind as ArtifactKind, x.plugin_type),
    version: x.version,
    name: x.name,
    description: x.description,
    tags: Array.isArray(x.tags) ? (x.tags as string[]) : [],
    status: x.status,
    reviewNote: x.review_note,
    reviewSource: marketplaceReviewSource(x.review_source),
    createdAt: x.created_at,
    reviewedAt: x.reviewed_at,
    isCurrent: x.is_current === true,
    listingState: x.state,
    submittedBy: x.submitted_by,
    ownerUserId: x.owner_user_id,
    rawArtifact: x.raw_artifact,
    rawSkillMd: x.raw_skill_md,
    manifest: x.manifest ?? null,
    rawBundle: (x.raw_bundle as Record<string, string> | null) ?? null,
    benchmark:
      (x.benchmark as { withPassRate: number; withoutPassRate: number; cases: number } | null) ??
      null,
    category: x.category ?? null,
    useCases: Array.isArray(x.use_cases) ? (x.use_cases as string[]) : [],
    outcomeExamples: Array.isArray(x.outcome_examples) ? (x.outcome_examples as string[]) : [],
    humanMd: x.human_md ?? null,
  }
}
