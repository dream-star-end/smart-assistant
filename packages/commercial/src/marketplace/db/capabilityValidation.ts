import {
  type MarketplaceCapabilityRef,
  type MarketplacePluginType,
  marketplaceCapabilityStorageKind,
} from '@openclaude/protocol'
import { isAcceptedFunctionalVerificationState } from '../../connectors/spec/review.js'
import { ConnectorSpecError } from '../../connectors/spec/types.js'
import { getPool } from '../../db/index.js'
import { type QueryRunner, query } from '../../db/queries.js'
import { lockMarketplaceListing, lockMarketplaceVersion } from '../locking.js'
import {
  type ArtifactKind,
  type CallerOrgId,
  loadVerifiedMarketplacePlugin,
  MarketplaceError,
  orgCanSee,
} from './typesAndErrors.js'

export interface CapabilityRequirementInput {
  slug: string
  kind: 'skill' | 'connector'
  required: boolean
}

export function capabilityRequirementsFromManifest(
  manifest: unknown,
  agentSlug: string,
): CapabilityRequirementInput[] {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    throw new MarketplaceError('INVALID_CAPABILITY', '智能体 manifest 缺失')
  const raw = manifest as { capabilities?: unknown; skillDeps?: unknown }
  let refs: MarketplaceCapabilityRef[]
  if (Array.isArray(raw.capabilities)) {
    refs = raw.capabilities as MarketplaceCapabilityRef[]
  } else if (Array.isArray(raw.skillDeps)) {
    refs = raw.skillDeps.map((slug) => ({
      kind: 'skill',
      slug,
      optional: false,
    })) as MarketplaceCapabilityRef[]
  } else {
    refs = []
  }
  if (refs.length > 32) throw new MarketplaceError('INVALID_CAPABILITY', '智能体能力依赖最多 32 项')
  const out: CapabilityRequirementInput[] = []
  const seen = new Set<string>()
  for (const ref of refs) {
    const storageKind =
      ref?.kind === 'skill' || ref?.kind === 'plugin'
        ? marketplaceCapabilityStorageKind(ref.kind)
        : ref?.kind
    if (
      (storageKind !== 'skill' && storageKind !== 'connector') ||
      typeof ref.slug !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{1,63}$/.test(ref.slug) ||
      typeof ref.optional !== 'boolean'
    )
      throw new MarketplaceError('INVALID_CAPABILITY', '智能体能力依赖格式不合法')
    if (ref.slug === agentSlug)
      throw new MarketplaceError('INVALID_CAPABILITY', '智能体不能依赖自身')
    const key = `${storageKind}:${ref.slug}`
    if (seen.has(key)) throw new MarketplaceError('INVALID_CAPABILITY', `能力依赖重复：${ref.slug}`)
    seen.add(key)
    out.push({ slug: ref.slug, kind: storageKind, required: !ref.optional })
  }
  return out
}

export async function validateCapabilityRequirements(
  runner: QueryRunner,
  requirements: readonly CapabilityRequirementInput[],
  callerOrgId: CallerOrgId,
): Promise<void> {
  if (requirements.length === 0) return
  const rows = await runner.query<{
    slug: string
    kind: ArtifactKind
    plugin_type: MarketplacePluginType | null
    state: string
    current_approved_version_id: string | null
    version_status: string | null
    security_review_state: string | null
    functional_verify_state: string | null
    exec_revoked_at: Date | null
  }>(
    `SELECT l.slug, l.kind, l.plugin_type, l.state, l.current_approved_version_id::text,
            v.status AS version_status, v.security_review_state,
            v.functional_verify_state, v.exec_revoked_at
       FROM marketplace_skill_listings l
       LEFT JOIN marketplace_skill_versions v ON v.id = l.current_approved_version_id
      WHERE l.slug = ANY($1::text[]) AND (l.org_id IS NULL OR l.org_id = $2::bigint)`,
    [requirements.map((item) => item.slug), callerOrgId],
  )
  const bySlug = new Map(rows.rows.map((row) => [row.slug, row]))
  for (const requirement of requirements) {
    const row = bySlug.get(requirement.slug)
    if (!row || row.kind !== requirement.kind)
      throw new MarketplaceError(
        'INVALID_CAPABILITY',
        `能力不存在或类型不匹配：${requirement.slug}`,
      )
    if (!requirement.required) continue
    const available =
      row.state === 'active' &&
      row.current_approved_version_id !== null &&
      row.version_status === 'approved'
    if (!available)
      throw new MarketplaceError('INVALID_CAPABILITY', `必需能力尚未上架：${requirement.slug}`)
    if (requirement.kind === 'connector') {
      if (
        row.security_review_state !== 'security_approved' ||
        !isAcceptedFunctionalVerificationState(row.functional_verify_state ?? '') ||
        row.exec_revoked_at !== null
      )
        throw new MarketplaceError(
          'INVALID_CAPABILITY',
          `必需插件尚未通过可信审核：${requirement.slug}`,
        )
      try {
        await loadVerifiedMarketplacePlugin(
          Number(row.current_approved_version_id),
          row.plugin_type,
          runner,
        )
      } catch (error) {
        if (error instanceof ConnectorSpecError)
          throw new MarketplaceError(
            'INVALID_CAPABILITY',
            `必需插件签名不可验证：${requirement.slug}`,
          )
        throw error
      }
    }
  }
}

export interface CapabilityApprovalRequirement extends CapabilityRequirementInput {
  currentVersionId: string | null
}

export interface CapabilityApprovalGraph {
  rootSlug: string
  rootKind: ArtifactKind
  requirements: CapabilityApprovalRequirement[]
}

type LockedMarketplaceVersionRow = NonNullable<Awaited<ReturnType<typeof lockMarketplaceVersion>>>
type LockedMarketplaceListingRow = NonNullable<Awaited<ReturnType<typeof lockMarketplaceListing>>>

export async function loadCapabilityApprovalGraph(
  versionId: string,
  runner: QueryRunner = getPool(),
): Promise<CapabilityApprovalGraph | null> {
  const root = await runner.query<{ slug: string; kind: ArtifactKind }>(
    `SELECT v.slug, l.kind FROM marketplace_skill_versions v
      JOIN marketplace_skill_listings l ON l.slug = v.slug WHERE v.id = $1`,
    [versionId],
  )
  const row = root.rows[0]
  if (!row) return null
  const requirements =
    row.kind === 'agent'
      ? await runner.query<{
          slug: string
          kind: 'skill' | 'connector'
          required: boolean
          current_version_id: string | null
        }>(
          `SELECT r.capability_slug AS slug, r.capability_kind AS kind, r.required,
                  l.current_approved_version_id::text AS current_version_id
             FROM marketplace_capability_requirements r
             JOIN marketplace_skill_listings l
               ON l.slug = r.capability_slug AND l.kind = r.capability_kind
            WHERE r.agent_version_id = $1
            ORDER BY r.capability_kind, r.capability_slug`,
          [versionId],
        )
      : { rows: [] }
  return {
    rootSlug: row.slug,
    rootKind: row.kind,
    requirements: requirements.rows.map((requirement) => ({
      slug: requirement.slug,
      kind: requirement.kind,
      required: requirement.required,
      currentVersionId: requirement.current_version_id,
    })),
  }
}

function sameCapabilityApprovalGraph(
  before: CapabilityApprovalGraph,
  after: CapabilityApprovalGraph,
): boolean {
  return (
    before.rootSlug === after.rootSlug &&
    before.rootKind === after.rootKind &&
    before.requirements.length === after.requirements.length &&
    before.requirements.every((requirement, index) => {
      const current = after.requirements[index]
      return (
        requirement.slug === current?.slug &&
        requirement.kind === current.kind &&
        requirement.required === current.required &&
        requirement.currentVersionId === current.currentVersionId
      )
    })
  )
}

export async function lockCapabilityApprovalGraph(
  runner: QueryRunner,
  versionId: string,
  discovered: CapabilityApprovalGraph,
): Promise<{
  rootVersion: LockedMarketplaceVersionRow
  rootListing: LockedMarketplaceListingRow
  versions: Map<string, LockedMarketplaceVersionRow>
  listings: Map<string, LockedMarketplaceListingRow>
  requirements: CapabilityApprovalRequirement[]
}> {
  const versionIds = [
    versionId,
    ...discovered.requirements.flatMap((requirement) =>
      requirement.currentVersionId ? [requirement.currentVersionId] : [],
    ),
  ]
    .filter((id, index, all) => all.indexOf(id) === index)
    .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0))
  const versions = new Map<string, LockedMarketplaceVersionRow>()
  for (const id of versionIds) {
    const version = await lockMarketplaceVersion(runner, id)
    if (version) versions.set(version.id, version)
  }

  const listingSlugs = [
    discovered.rootSlug,
    ...discovered.requirements.map((requirement) => requirement.slug),
  ]
    .filter((slug, index, all) => all.indexOf(slug) === index)
    .sort()
  const listings = new Map<string, LockedMarketplaceListingRow>()
  for (const slug of listingSlugs) {
    const listing = await lockMarketplaceListing(runner, slug)
    if (listing) listings.set(listing.slug, listing)
  }

  const current = await loadCapabilityApprovalGraph(versionId, runner)
  if (!current || !sameCapabilityApprovalGraph(discovered, current))
    throw new MarketplaceError('INSTALL_CONFLICT', '能力依赖在审核期间发生变化,请重试')
  const rootVersion = versions.get(versionId)
  const rootListing = listings.get(current.rootSlug)
  if (!rootVersion || !rootListing || rootVersion.slug !== current.rootSlug)
    throw new MarketplaceError('VERSION_NOT_FOUND', 'version 或 listing 不存在')
  return {
    rootVersion,
    rootListing,
    versions,
    listings,
    requirements: current.requirements,
  }
}

export async function validateLockedCapabilityRequirements(
  runner: QueryRunner,
  graph: Awaited<ReturnType<typeof lockCapabilityApprovalGraph>>,
): Promise<void> {
  for (const requirement of graph.requirements) {
    const listing = graph.listings.get(requirement.slug)
    if (
      !listing ||
      listing.kind !== requirement.kind ||
      !orgCanSee(listing.orgId, graph.rootListing.orgId)
    )
      throw new MarketplaceError(
        'INVALID_CAPABILITY',
        `能力不存在或类型不匹配：${requirement.slug}`,
      )
    if (!requirement.required) continue
    const version = listing.currentApprovedVersionId
      ? graph.versions.get(listing.currentApprovedVersionId)
      : undefined
    if (
      listing.state !== 'active' ||
      !version ||
      version.slug !== listing.slug ||
      version.status !== 'approved'
    )
      throw new MarketplaceError('INVALID_CAPABILITY', `必需能力尚未上架：${requirement.slug}`)
    if (requirement.kind !== 'connector') continue
    if (
      version.securityReviewState !== 'security_approved' ||
      !isAcceptedFunctionalVerificationState(version.functionalVerifyState) ||
      version.execRevokedAt !== null
    )
      throw new MarketplaceError(
        'INVALID_CAPABILITY',
        `必需插件尚未通过可信审核：${requirement.slug}`,
      )
    try {
      await loadVerifiedMarketplacePlugin(Number(version.id), listing.pluginType, runner)
    } catch (error) {
      if (error instanceof ConnectorSpecError)
        throw new MarketplaceError(
          'INVALID_CAPABILITY',
          `必需插件签名不可验证：${requirement.slug}`,
        )
      throw error
    }
  }
}

/**
 * For a set of skill slugs, return the current approved version id of each that is
 * an active, approved SKILL listing.
 */
export async function getApprovedSkillVersions(
  slugs: string[],
  callerOrgId: CallerOrgId = null,
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (slugs.length === 0) return out
  const r = await query<{ slug: string; vid: string }>(
    `SELECT l.slug, l.current_approved_version_id::text AS vid
       FROM marketplace_skill_listings l
       JOIN marketplace_skill_versions v ON v.id = l.current_approved_version_id
      WHERE l.slug = ANY($1::text[]) AND l.kind = 'skill'
            AND l.state = 'active' AND v.status = 'approved'
            AND (l.org_id IS NULL OR l.org_id = $2::bigint)`,
    [slugs, callerOrgId],
  )
  for (const row of r.rows) out.set(row.slug, row.vid)
  return out
}
