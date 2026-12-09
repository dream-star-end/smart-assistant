import { availablePluginSlugs, isMarketplaceArtifactAvailable as isPluginArtifactAvailable, isPluginAvailable } from '../plugins/catalogPolicy.js'
import {
  PLATFORM_ADMIN_AGENT_SLUGS,
  isPlatformPresetPaused,
  pausedPlatformPresetAgentSlugs,
} from './seedPlatformAgents.js'
import { PLATFORM_OFFICIAL_SKILL_SLUGS } from './platformOfficialSkillsCatalog.js'
import type { ArtifactKind, PublishInput } from './marketplacePublishTypes.js'
import {
  type MarketplaceCapabilityInstallOutcome,
  type MarketplaceCapabilityRef,
  type MarketplacePluginType,
  type MarketplaceReviewSource,
  isMarketplacePluginType,
  marketplaceCapabilityKind,
  marketplaceCapabilityStorageKind,
  marketplaceReviewSource,
} from '@openclaude/protocol'
import { isDefaultConnectorArtifact, isDefaultConnectorSlug } from '../connectors/defaults/index.js'
import {
  OFFICIAL_MARKET_CONNECTORS,
  OFFICIAL_MARKET_CONNECTOR_SLUGS,
  isOfficialConnectorArtifact,
} from '../connectors/official/index.js'
import { projectSignedConnectorContract } from '../connectors/spec/projection.js'
import {
  isAcceptedFunctionalVerificationState,
  listVerifiedContractsWithMeta,
  loadVerifiedContractWithMeta,
} from '../connectors/spec/review.js'
import { ConnectorSpecError } from '../connectors/spec/types.js'
import { getPool } from '../db/index.js'
import { type QueryRunner, query, tx } from '../db/queries.js'
import { getActiveMembership } from '../org/memberships.js'
import {
  COMPILED_KNOWLEDGE_PLANET_PLUGIN,
  KNOWLEDGE_PLANET_PLUGIN_SLUG,
  KNOWLEDGE_PLANET_PLUGIN_VERSION,
  isOfficialKnowledgePlanetPluginIdentity,
} from '../plugins/knowledgePlanetContract.js'
import {
  listVerifiedRuntimePluginContracts,
  loadVerifiedRuntimePluginContract,
} from '../plugins/review.js'
import {
  COMPILED_WEIBO_PLUGIN,
  WEIBO_PLUGIN_SLUG,
  WEIBO_PLUGIN_VERSION,
  isOfficialWeiboPluginIdentity,
} from '../plugins/weiboContract.js'
import {
  COMPILED_ZHIHU_PLUGIN,
  ZHIHU_PLUGIN_SLUG,
  ZHIHU_PLUGIN_VERSION,
  isOfficialZhihuPluginIdentity,
} from '../plugins/zhihuContract.js'
import {
  BILI_ACCOUNT_PLUGIN_SLUG,
  BILI_ACCOUNT_PLUGIN_VERSION,
  COMPILED_BILI_ACCOUNT_PLUGIN,
  isOfficialBiliAccountPluginIdentity,
} from '../plugins/biliAccountContract.js'
import {
  COMPILED_DOUYIN_PLUGIN,
  DOUYIN_PLUGIN_SLUG,
  DOUYIN_PLUGIN_VERSION,
  isOfficialDouyinPluginIdentity,
} from '../plugins/douyinContract.js'
import {
  LITERATURE_PLUGIN_SLUG,
  LITERATURE_PLUGIN_VERSION,
} from '../plugins/literatureDb/builtinArtifact.js'
import {
  COMPILED_LITERATURE_PLUGIN,
  isOfficialLiteraturePluginIdentity,
} from '../plugins/literatureDb/builtinContract.js'
import {
  lockMarketplaceListing,
  lockMarketplaceMutationSet,
  lockMarketplaceVersion,
} from './locking.js'
/**
 * Postgres data layer for the station-internal skill marketplace (migration 0087).
 *
 * Invariants enforced here (the security-hardened design):
 *  - slug is owner-locked: only the first publisher owns it (anti-squat).
 *  - approved versions are immutable; an update = a NEW pending version.
 *  - installs pin (version_id, artifact_hash); soft-deleted, never physically.
 *  - reviewer must differ from submitter.
 *  - only `approved` versions of `active` listings are searchable / installable.
 */
import type { RiskFlag } from './skillScanner.js'

/** Re-exported from `./marketplacePublishTypes.ts` for backward compatibility. */
export type { ArtifactKind, PublishInput }

/** Compose existing plugin availability with the same preset execution policy. */
function isMarketplaceArtifactAvailable(kind: string, slug: string): boolean {
  return isPluginArtifactAvailable(kind, slug) && (kind !== 'agent' || !isPlatformPresetPaused(slug))
}

async function loadVerifiedMarketplacePlugin(
  versionId: number,
  pluginType: MarketplacePluginType | null,
  runner: QueryRunner,
): Promise<
  | Awaited<ReturnType<typeof loadVerifiedContractWithMeta>>
  | Awaited<ReturnType<typeof loadVerifiedRuntimePluginContract>>
> {
  if (pluginType === 'declarative-http') return loadVerifiedContractWithMeta(versionId, runner)
  if (pluginType === 'sandboxed-local' || pluginType === 'managed-browser')
    return loadVerifiedRuntimePluginContract(versionId, runner)
  throw new ConnectorSpecError('WRONG_ARTIFACT_KIND', 'unknown Plugin subtype')
}

function marketplacePluginType(kind: ArtifactKind, value: unknown): MarketplacePluginType | null {
  if (kind === 'connector') {
    if (!isMarketplacePluginType(value))
      throw new MarketplaceError('KIND_MISMATCH', '插件 listing 缺少合法子类型')
    return value
  }
  if (value != null)
    throw new MarketplaceError('KIND_MISMATCH', `${kind} listing 不能声明插件子类型`)
  return null
}

export class MarketplaceError extends Error {
  constructor(
    readonly code:
      | 'SLUG_OWNED_BY_OTHER'
      | 'LISTING_REVOKED'
      | 'DUPLICATE_VERSION'
      | 'VERSION_NOT_FOUND'
      | 'NOT_PENDING'
      | 'REVIEWER_IS_AUTHOR'
      | 'NOT_INSTALLABLE'
      | 'KIND_MISMATCH'
      | 'ARTIFACT_MISMATCH'
      | 'INVALID_CAPABILITY'
      | 'INSTALL_CONFLICT',
    message: string,
  ) {
    super(message)
    this.name = 'MarketplaceError'
  }
}

/** Structured transient concurrency-drift conflict; retryable by installMarketplaceBundle. */
export class RetryableInstallConflictError extends MarketplaceError {
  readonly retryable = true as const
  constructor(message: string) {
    super('INSTALL_CONFLICT', message)
    this.name = 'RetryableInstallConflictError'
  }
}

function isPgUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505'
}

export type InstallScopeMode = 'preserve' | 'replace' | 'merge' | 'legacy_union'

const VALID_AGENT_SCOPE_ID_RE = /^[A-Za-z0-9_-]+$/
export const DEFAULT_INSTALL_AGENT_IDS = ['main']

export function normalizeInstallAgentIds(
  input: unknown,
  fallback: readonly string[] = DEFAULT_INSTALL_AGENT_IDS,
): string[] {
  const raw = Array.isArray(input) ? input : fallback
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || !VALID_AGENT_SCOPE_ID_RE.test(id) || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  if (out.length > 0) return out
  const fallbackOut =
    raw === fallback
      ? DEFAULT_INSTALL_AGENT_IDS
      : normalizeInstallAgentIds(fallback, DEFAULT_INSTALL_AGENT_IDS)
  return fallbackOut.length > 0 ? fallbackOut : DEFAULT_INSTALL_AGENT_IDS
}

function mergeAgentIds(a: readonly string[], b: readonly string[]): string[] {
  return normalizeInstallAgentIds([...a, ...b], DEFAULT_INSTALL_AGENT_IDS)
}

function normalizeCapabilityScopeCache(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const out: string[] = []
  for (const item of input) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || !VALID_AGENT_SCOPE_ID_RE.test(id) || out.includes(id)) continue
    out.push(id)
  }
  return out
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505'
}

/**
 * Agent-kind marketplace is v5-only. v3 is skill-only (its vanilla UI + container
 * image lack the agent surface), but v3/v5 share one PG including the marketplace
 * tables — so an approved agent listing is, without this gate, discoverable AND
 * installable from v3 where it cannot work (no research baseline skills / CLIs).
 * Every agent-kind surface (search / detail / install, public + internal) gates on
 * this single predicate, keyed on the runtime channel. After v5 graduates to v3
 * the channel collapses and the gate is a no-op.
 */
export function marketplaceAgentsEnabled(
  channel: string = process.env.OC_RUNTIME_CHANNEL?.trim() || 'v3',
): boolean {
  return channel === 'v5'
}

/** Connector marketplace is v5-only until the v5 product line graduates. */
export function marketplaceConnectorsEnabled(
  channel: string = process.env.OC_RUNTIME_CHANNEL?.trim() || 'v3',
): boolean {
  return channel === 'v5'
}

/**
 * caller 的 org 归属(V1 单 org)。null = 无归属 / 只看公开目录。
 *
 * org 可见性 / 越权判定的**单一权威**:任何 listing 枚举/读取/安装校验都传这个值 →
 * 走 orgVisibleFrag 谓词。它决定"我能看见/装哪些 org-private listing"。
 */
export type CallerOrgId = string | null

/**
 * org listing 可见性谓词片段(单一收口):listing 别名 alias 的行对 caller 可见 iff
 * 公开(org_id IS NULL)或属于 caller 的 org($idx)。
 *
 * callerOrgId 传 null 时,`alias.org_id = NULL::bigint` 对任何行都为 UNKNOWN(≠true),
 * 故整个谓词退化为"仅公开"——无需分支 SQL,null 天然 fail-closed(只见公开)。
 * 这正是防泄露 oracle 所需:无 org 归属者永远看不到、也搜不出任何 org-private listing。
 */
function orgVisibleFrag(alias: string, idx: number): string {
  return `(${alias}.org_id IS NULL OR ${alias}.org_id = $${idx}::bigint)`
}

/**
 * 从 uid 解析 caller 的 active org id(复用批次 A 的 getActiveMembership,不重写成员 SQL)。
 * marketplaceRoutes / internalMarketplaceAgent 现有 handler 都 requireAuth 拿 uid,
 * 需要 org 可见性时调本函数。无 active 归属 → null(只见公开)。
 *
 * 注:这里按成员 active 归属解析(getActiveMembership 语义),不额外判 org.status;org
 * 停用的强制点在 /api/org/*(requireOrgRole 403)与 sync 的 org 分支(见
 * listActiveInstalledArtifacts 内 JOIN orgs status='active')。停用 org 成员仍能浏览/个人
 * 安装本 org 私有技能属良性边界(是本 org 自己的内容),不构成跨 org 泄露。
 */
export async function resolveCallerOrgId(userId: string | number): Promise<CallerOrgId> {
  const m = await getActiveMembership(String(userId))
  return m?.org_id ?? null
}

/** Opaque catalog invalidation token. Clients compare equality only. */
export async function getMarketplaceCatalogRevision(): Promise<string> {
  const r = await query<{ revision: string }>(
    `SELECT revision::text
       FROM marketplace_catalog_revision
      WHERE singleton = TRUE`,
  )
  const revision = r.rows[0]?.revision
  if (!revision) throw new Error('marketplace catalog revision row missing')
  return revision
}
interface CapabilityRequirementInput {
  slug: string
  kind: 'skill' | 'connector'
  required: boolean
}

function capabilityRequirementsFromManifest(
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

async function validateCapabilityRequirements(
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
      WHERE l.slug = ANY($1::text[]) AND ${orgVisibleFrag('l', 2)}`,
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

interface CapabilityApprovalRequirement extends CapabilityRequirementInput {
  currentVersionId: string | null
}

interface CapabilityApprovalGraph {
  rootSlug: string
  rootKind: ArtifactKind
  requirements: CapabilityApprovalRequirement[]
}

type LockedMarketplaceVersionRow = NonNullable<Awaited<ReturnType<typeof lockMarketplaceVersion>>>
type LockedMarketplaceListingRow = NonNullable<Awaited<ReturnType<typeof lockMarketplaceListing>>>

async function loadCapabilityApprovalGraph(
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

async function lockCapabilityApprovalGraph(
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

async function validateLockedCapabilityRequirements(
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
  if (kind === 'connector' && !marketplaceConnectorsEnabled())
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
      // org_id 仅在首次创建 listing 时落(ON CONFLICT DO NOTHING → 已存在的 listing 保留
      // 其原 org_id,可见性不因新版本发布而变;与 owner/kind 同为 listing 级不可变属性)。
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
    // slug is kind-locked: an existing skill slug can't be republished as an agent.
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
      // ai_review_state 在 INSERT 内原子写入(而非发布后再 UPDATE),消除「pending 但
      // ai_review_state=NULL」的时序窗口。默认 'queued';platform seed 传 queueAiReview:false
      // → NULL → worker 永不 claim(见 PublishInput.queueAiReview 注释)。
      const aiReviewState = input.queueAiReview === false ? null : 'queued'
      const ins = await query<{ id: string }>(
        // category/use_cases/outcome_examples/human_md 是 storefront 元数据(0127),与工件解耦:
        // 缺省 → null/[](平台 seed 只填 category/use_cases,存量行由运维回填)。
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
          [ins.rows[0].id, JSON.stringify(requirements)],
          c,
        )
      }
      return { versionId: ins.rows[0].id }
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

/**
 * Narrow deploy-seed bypass for the one version-controlled Knowledge Planet
 * artifact. It is intentionally not parameterized by slug/hash/type, so ordinary
 * publication callers cannot turn a user artifact into a platform-reserved one.
 */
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

/** Narrow platform-seed bypass for the exact version-controlled Weibo artifact. */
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

/** Narrow platform-seed bypass for the exact version-controlled Zhihu artifact. */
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

/** Narrow platform-seed bypass for the exact version-controlled Bilibili account artifact (OCV5-402). */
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

/** Narrow platform-seed bypass for the exact version-controlled Douyin artifact (OCV5-553). */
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

/** Narrow platform-seed bypass for the exact version-controlled Literature DB artifact (OCV5-524). */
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

/**
 * Narrow platform-seed bypass for the exact version-controlled official market connectors
 * (`connectors/official/`, OCV5-402: `bili`). Slug, version, artifact hash and plugin type
 * must all match the code constant; the version enters review as pending without AI queueing.
 */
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

export interface PendingVersionRow {
  versionId: string
  slug: string
  kind: ArtifactKind
  pluginType: MarketplacePluginType | null
  version: string
  name: string
  description: string
  tags: string[]
  /** Generic raw artifact (skill: the SKILL.md; agent: the manifest). */
  rawArtifact: string
  artifactHash: string
  /** Skill-only SKILL.md (null for agents). */
  rawSkillMd: string | null
  /** Structured per-kind metadata (agent: model/toolsets/skillDeps). */
  manifest: unknown
  riskFlags: RiskFlag[]
  submittedBy: string
  ownerUserId: string
  createdAt: string
  rawBundle: Record<string, string> | null
  benchmark: { withPassRate: number; withoutPassRate: number; cases: number } | null
  /** 人向商品层元数据(storefront;存量/平台 seed 可能为 null/[])。 */
  category: string | null
  useCases: string[]
  outcomeExamples: string[]
  humanMd: string | null
  /** AI 审核意见(escalate/warn 降级/解析失败/skip 时的原因),供人审「供参考」展示;null=AI 未表态。 */
  aiNote: string | null
}

// Admin-only: the full artifact (raw_artifact) is included so the reviewer can
// read exactly the bytes that will install — review is the human governance step
// over the static scan, and it can't be done without the full content. kind +
// manifest let the reviewer judge an agent (capabilities/skillDeps), not just a skill.
export async function listPendingVersions(limit = 100): Promise<PendingVersionRow[]> {
  const r = await query<{
    id: string
    slug: string
    kind: string
    plugin_type: string | null
    version: string
    name: string
    description: string
    tags: RiskFlag[] | unknown
    raw_artifact: string
    artifact_hash: string
    raw_skill_md: string | null
    manifest: unknown
    risk_flags: RiskFlag[] | unknown
    submitted_by: string
    owner_user_id: string
    created_at: string
    raw_bundle: unknown
    benchmark: unknown
    category: string | null
    use_cases: unknown
    outcome_examples: unknown
    human_md: string | null
    ai_note: string | null
  }>(
    `SELECT v.id::text, v.slug, l.kind, l.plugin_type, v.version, v.name, v.description, v.tags,
            v.raw_artifact, v.artifact_hash, v.raw_skill_md, v.manifest, v.raw_bundle, v.benchmark,
            v.risk_flags, v.submitted_by::text, l.owner_user_id::text, v.created_at::text,
            v.category, v.use_cases, v.outcome_examples, v.human_md, v.ai_note
       FROM marketplace_skill_versions v
       JOIN marketplace_skill_listings l ON l.slug = v.slug
      WHERE v.status = 'pending'
      ORDER BY v.created_at ASC
      LIMIT $1`,
    [Math.min(limit, 500)],
  )
  return r.rows.map((x) => ({
    versionId: x.id,
    slug: x.slug,
    kind: x.kind as ArtifactKind,
    pluginType: marketplacePluginType(x.kind as ArtifactKind, x.plugin_type),
    version: x.version,
    name: x.name,
    description: x.description,
    tags: (x.tags as string[]) ?? [],
    rawArtifact: x.raw_artifact,
    artifactHash: x.artifact_hash,
    rawSkillMd: x.raw_skill_md,
    manifest: x.manifest ?? null,
    riskFlags: (x.risk_flags as RiskFlag[]) ?? [],
    submittedBy: x.submitted_by,
    ownerUserId: x.owner_user_id,
    createdAt: x.created_at,
    rawBundle: (x.raw_bundle as Record<string, string> | null) ?? null,
    benchmark:
      (x.benchmark as { withPassRate: number; withoutPassRate: number; cases: number } | null) ??
      null,
    category: x.category ?? null,
    useCases: (x.use_cases as string[]) ?? [],
    outcomeExamples: (x.outcome_examples as string[]) ?? [],
    humanMd: x.human_md ?? null,
    aiNote: x.ai_note ?? null,
  }))
}

/**
 * Approve/reject a pending version. Reviewer must differ from submitter unless an admin-only
 * caller opts in.
 *
 * `source` 记录最终决策来源(review_source 列):
 *   - 'human'(默认):admin 人审。reviewerUserId 为 admin uid,写 reviewed_by。
 *   - 'ai':AI 自动审批(marketplace/aiReview.ts)。reviewerUserId 传 null → reviewed_by=NULL
 *     (schema 允许;AI 非任何用户,不占平台账号),并同事务把 ai_review_state 落 'done' +
 *     ai_note + ai_reviewed_at —— worker claim 时已置 'running',这里在同一 status='pending'
 *     守卫下原子翻到终态,无需二次写。AI 从不是发布者本人,故 reviewerUserId=null 时跳过
 *     REVIEWER_IS_AUTHOR 检查(否则 BigInt(null) 会抛)。
 */
export async function reviewVersion(args: {
  versionId: string
  reviewerUserId: number | null
  approve: boolean
  note?: string
  allowSelfReview?: boolean
  source?: 'human' | 'ai'
  /** source='ai' 时落 ai_note(AI 审批意见);human 路径忽略(不覆盖既有 ai_note)。 */
  aiNote?: string | null
}): Promise<void> {
  const source = args.source ?? 'human'
  const discovered = await loadCapabilityApprovalGraph(args.versionId)
  if (!discovered) throw new MarketplaceError('VERSION_NOT_FOUND', 'version 不存在')
  await tx(async (c) => {
    const graph = await lockCapabilityApprovalGraph(c, args.versionId, discovered)
    const row = graph.rootVersion
    const lockedListing = graph.rootListing
    // connector 必须走 connectorReview 的原子安全审+功能验收流程；approve/reject 都禁止旁路。
    if (lockedListing.kind === 'connector')
      throw new MarketplaceError('KIND_MISMATCH', 'connector 必须使用专用审核流程')
    if (row.status !== 'pending') throw new MarketplaceError('NOT_PENDING', '该版本已被审核')
    if (
      args.reviewerUserId != null &&
      !args.allowSelfReview &&
      BigInt(row.submittedBy) === BigInt(args.reviewerUserId)
    )
      throw new MarketplaceError('REVIEWER_IS_AUTHOR', '审核人不能是发布者本人')

    if (args.approve && lockedListing.kind === 'agent')
      await validateLockedCapabilityRequirements(c, graph)

    const isAi = source === 'ai'
    await query(
      `UPDATE marketplace_skill_versions
          SET status = $2, reviewed_by = $3, reviewed_at = NOW(), review_note = $4,
              review_source = $5,
              ai_review_state = CASE WHEN $6::boolean THEN 'done' ELSE ai_review_state END,
              ai_note = CASE WHEN $6::boolean THEN $7 ELSE ai_note END,
              ai_reviewed_at = CASE WHEN $6::boolean THEN NOW() ELSE ai_reviewed_at END
        WHERE id = $1`,
      [
        args.versionId,
        args.approve ? 'approved' : 'rejected',
        args.reviewerUserId,
        args.note ?? null,
        source,
        isAi,
        isAi ? (args.aiNote ?? null) : null,
      ],
      c,
    )
    if (args.approve) {
      const listing = await query(
        `UPDATE marketplace_skill_listings
            SET current_approved_version_id = $2,
                state = CASE WHEN state = 'unlisted' THEN 'active' ELSE state END,
                revoked_reason = CASE WHEN state = 'unlisted' THEN NULL ELSE revoked_reason END,
                updated_at = NOW()
          WHERE slug = $1 AND state <> 'revoked'`,
        [row.slug, args.versionId],
        c,
      )
      if ((listing.rowCount ?? 0) === 0)
        throw new MarketplaceError('LISTING_REVOKED', `slug "${row.slug}" 已被平台下架`)
    }
  })
}

export interface ReviewVersionBatchResult {
  versionId: string
  ok: boolean
  code?: MarketplaceError['code']
  message?: string
}

/** Batch review helper. Keeps single-version semantics by reusing reviewVersion. */
export async function reviewVersions(args: {
  versionIds: string[]
  reviewerUserId: number
  approve: boolean
  note?: string
  allowSelfReview?: boolean
}): Promise<ReviewVersionBatchResult[]> {
  const results: ReviewVersionBatchResult[] = []
  for (const versionId of args.versionIds) {
    try {
      await reviewVersion({
        versionId,
        reviewerUserId: args.reviewerUserId,
        approve: args.approve,
        note: args.note,
        allowSelfReview: args.allowSelfReview,
      })
      results.push({ versionId, ok: true })
    } catch (e) {
      if (!(e instanceof MarketplaceError)) throw e
      results.push({ versionId, ok: false, code: e.code, message: e.message })
    }
  }
  return results
}

/**
 * Platform-official seed approval. Marks (slug, version) approved + points the
 * listing's current_approved_version_id at it. UNLIKE {@link reviewVersion} this
 * does NOT enforce reviewer≠author: it is for PLATFORM-AUTHORED official content
 * seeded from version control (the built-in research agents), which is trusted at
 * source and has no user submission to peer-review. Idempotent — re-approving an
 * already-approved version just re-points current_approved_version_id (no-op-ish).
 * Throws VERSION_NOT_FOUND if the (slug, version) is absent. Marketplace SQL stays
 * the single authority here (callers never hand-write listing/version SQL).
 */
export async function approvePlatformVersion(
  slug: string,
  version: string,
  expectedArtifactHash: string,
  expectedKind: 'agent' | 'skill' = 'agent',
): Promise<void> {
  const target = await query<{ id: string }>(
    'SELECT id::text FROM marketplace_skill_versions WHERE slug = $1 AND version = $2',
    [slug, version],
  )
  const versionId = target.rows[0]?.id
  if (!versionId)
    throw new MarketplaceError('VERSION_NOT_FOUND', `version ${slug}@${version} 不存在`)
  const discovered = await loadCapabilityApprovalGraph(versionId)
  if (!discovered)
    throw new MarketplaceError('VERSION_NOT_FOUND', `version ${slug}@${version} 不存在`)
  await tx(async (c) => {
    const graph = await lockCapabilityApprovalGraph(c, versionId, discovered)
    const row = graph.rootVersion
    // 只批准预期类型(agent 或 skill)+ 内容必须与代码定义一致。否则可能把一个
    // 早已存在的同名同版本(他人/历史/被拒)版本误批成「官方」——绝不批准外来内容。
    if (graph.rootListing.kind !== expectedKind)
      throw new MarketplaceError(
        'KIND_MISMATCH',
        `platform seed 期望 ${expectedKind} 类,实际 ${graph.rootListing.kind}(${slug}@${version})`,
      )
    if (graph.rootListing.state === 'revoked')
      throw new MarketplaceError('LISTING_REVOKED', `slug "${slug}" 已被平台下架`)
    if (row.slug !== slug || row.version !== version)
      throw new MarketplaceError('VERSION_NOT_FOUND', `version ${slug}@${version} 不存在`)
    if (row.artifactHash !== expectedArtifactHash)
      throw new MarketplaceError(
        'ARTIFACT_MISMATCH',
        `platform seed artifact 不匹配,拒绝批准外来内容(${slug}@${version})`,
      )
    await validateLockedCapabilityRequirements(c, graph)
    await query(
      `UPDATE marketplace_skill_versions
          SET status = 'approved', reviewed_by = submitted_by, reviewed_at = NOW(),
              review_note = 'platform-official seed', review_source = 'platform'
        WHERE id = $1`,
      [row.id],
      c,
    )
    await query(
      `UPDATE marketplace_skill_listings
          SET current_approved_version_id = $2,
              state = CASE WHEN state = 'unlisted' THEN 'active' ELSE state END,
              updated_at = NOW()
        WHERE slug = $1 AND state <> 'revoked'`,
      [slug, row.id],
      c,
    )
  })
}

// ── AI 自动审批数据层(worker=marketplace/aiReview.ts;SQL 单一权威留在本文件)──────
//
// 单一权威:worker 直接扫版本表(不建第二张 job 表)。状态机与列语义见 0107 迁移头注。
// claim 用 FOR UPDATE SKIP LOCKED(仿 research/store.ts claimNextJob),即便多实例并跑
// 也不会认领同一行;escalate/skip 只翻 ai_review_state(绝不碰 status),status 由
// reviewVersion(approve/reject)或人审改写 —— 职责单一,写回互不越界。

/** worker claim 到的待审版本(PendingVersionRow 的全部字段 + 已 claim 次数)。 */
export interface AiReviewCandidate extends PendingVersionRow {
  /** 本次 claim 后的累计尝试次数(僵尸回收判据)。 */
  aiAttempts: number
}

function mapAiCandidateRow(x: {
  id: string
  slug: string
  kind: string
  plugin_type: string | null
  version: string
  name: string
  description: string
  tags: unknown
  raw_artifact: string
  artifact_hash: string
  raw_skill_md: string | null
  manifest: unknown
  risk_flags: unknown
  submitted_by: string
  owner_user_id: string
  created_at: string
  raw_bundle: unknown
  benchmark: unknown
  category: string | null
  use_cases: unknown
  outcome_examples: unknown
  human_md: string | null
  ai_note: string | null
  ai_attempts: number | string
}): AiReviewCandidate {
  return {
    versionId: x.id,
    slug: x.slug,
    kind: x.kind as ArtifactKind,
    pluginType: marketplacePluginType(x.kind as ArtifactKind, x.plugin_type),
    version: x.version,
    name: x.name,
    description: x.description,
    tags: (x.tags as string[]) ?? [],
    rawArtifact: x.raw_artifact,
    artifactHash: x.artifact_hash,
    rawSkillMd: x.raw_skill_md,
    manifest: x.manifest ?? null,
    riskFlags: (x.risk_flags as RiskFlag[]) ?? [],
    submittedBy: x.submitted_by,
    ownerUserId: x.owner_user_id,
    createdAt: x.created_at,
    rawBundle: (x.raw_bundle as Record<string, string> | null) ?? null,
    benchmark:
      (x.benchmark as { withPassRate: number; withoutPassRate: number; cases: number } | null) ??
      null,
    category: x.category ?? null,
    useCases: (x.use_cases as string[]) ?? [],
    outcomeExamples: (x.outcome_examples as string[]) ?? [],
    humanMd: x.human_md ?? null,
    aiNote: x.ai_note ?? null,
    aiAttempts:
      typeof x.ai_attempts === 'string' ? Number.parseInt(x.ai_attempts, 10) : x.ai_attempts,
  }
}

/**
 * Claim 下一个 pending+queued 版本给本 worker 处理:置 running / ai_locked_at=NOW() /
 * ai_attempts+1,返回全量内容(供 LLM 审)。无候选返回 null。FOR UPDATE SKIP LOCKED
 * 保证并发 worker 不抢同一行。
 */
export async function claimNextAiReview(): Promise<AiReviewCandidate | null> {
  return tx(async (c) => {
    const sel = await query<{ id: string }>(
      `SELECT id::text AS id
         FROM marketplace_skill_versions
        WHERE status = 'pending' AND ai_review_state = 'queued'
        ORDER BY created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED`,
      [],
      c,
    )
    const id = sel.rows[0]?.id
    if (!id) return null
    await query(
      `UPDATE marketplace_skill_versions
          SET ai_review_state = 'running', ai_locked_at = NOW(), ai_attempts = ai_attempts + 1
        WHERE id = $1`,
      [id],
      c,
    )
    const full = await query<Parameters<typeof mapAiCandidateRow>[0]>(
      `SELECT v.id::text, v.slug, l.kind, l.plugin_type, v.version, v.name, v.description, v.tags,
              v.raw_artifact, v.artifact_hash, v.raw_skill_md, v.manifest, v.raw_bundle, v.benchmark,
              v.risk_flags, v.submitted_by::text, l.owner_user_id::text, v.created_at::text,
              v.category, v.use_cases, v.outcome_examples, v.human_md, v.ai_note, v.ai_attempts
         FROM marketplace_skill_versions v
         JOIN marketplace_skill_listings l ON l.slug = v.slug
        WHERE v.id = $1`,
      [id],
      c,
    )
    const row = full.rows[0]
    return row ? mapAiCandidateRow(row) : null
  })
}

/**
 * 僵尸回收:running 且 ai_locked_at 超过 staleMs 的行(worker 崩在半路)。attempts≥maxAttempts
 * → 'skipped'(转人工,不再重试);否则回 'queued' 重新排队。返回两类计数。
 */
export async function recoverStaleAiReviews(
  staleMs: number,
  maxAttempts: number,
): Promise<{ requeued: number; skipped: number }> {
  const r = await query<{ ai_review_state: string }>(
    `UPDATE marketplace_skill_versions
        SET ai_review_state = CASE WHEN ai_attempts >= $2 THEN 'skipped' ELSE 'queued' END,
            ai_note = CASE WHEN ai_attempts >= $2
                           THEN 'AI 审核多次未完成(疑似中断),已转人工复核' ELSE ai_note END,
            ai_reviewed_at = CASE WHEN ai_attempts >= $2 THEN NOW() ELSE ai_reviewed_at END,
            ai_locked_at = NULL
      WHERE status = 'pending'
        AND ai_review_state = 'running'
        AND ai_locked_at < NOW() - ($1 * INTERVAL '1 millisecond')
    RETURNING ai_review_state`,
    [staleMs, maxAttempts],
  )
  let requeued = 0
  let skipped = 0
  for (const row of r.rows) {
    if (row.ai_review_state === 'skipped') skipped++
    else requeued++
  }
  return { requeued, skipped }
}

/**
 * ESCALATE:LLM 给出 escalate / warn 降级 / 输出解析失败 —— 保持 pending 进人审队列,
 * 只把 ai_review_state 落 'done' + 记录 AI 意见。**绝不改 status**。仅当行仍 'running'
 * (本 worker 持有)时生效,避免覆盖并发人审已翻的终态。
 */
export async function finishAiReviewEscalate(versionId: string, note: string): Promise<void> {
  await query(
    `UPDATE marketplace_skill_versions
        SET ai_review_state = 'done', ai_note = $2, ai_reviewed_at = NOW(), ai_locked_at = NULL
      WHERE id = $1 AND ai_review_state = 'running'`,
    [versionId, note],
  )
}

/**
 * SKIP:worker 无法给出可用决策(缺 key / 网络失败重试耗尽 / 写回时版本已被人审抢先)。
 * 保持 pending,ai_review_state 落 'skipped' + 原因。同样只在 'running' 时生效。
 */
export async function markAiReviewSkipped(versionId: string, note: string): Promise<void> {
  await query(
    `UPDATE marketplace_skill_versions
        SET ai_review_state = 'skipped', ai_note = $2, ai_reviewed_at = NOW(), ai_locked_at = NULL
      WHERE id = $1 AND ai_review_state = 'running'`,
    [versionId, note],
  )
}

/**
 * 缺 key 时的兜底:把所有 queued 且未 claim 的版本批量置 'skipped'(转人工),避免
 * 无人处理的 queued backlog 无声堆积。返回处理行数(worker 仅在 >0 时记日志)。
 */
export async function skipQueuedAiReviews(note: string): Promise<number> {
  const r = await query(
    `UPDATE marketplace_skill_versions
        SET ai_review_state = 'skipped', ai_note = $1, ai_reviewed_at = NOW()
      WHERE status = 'pending' AND ai_review_state = 'queued'`,
    [note],
  )
  return r.rowCount ?? 0
}

/** admin「AI 审批记录」:AI 最终决策过(approved/rejected)的版本,按 reviewed_at DESC。 */
export interface AiReviewRecord {
  versionId: string
  slug: string
  kind: ArtifactKind
  pluginType: MarketplacePluginType | null
  version: string
  name: string
  /** AI 的最终裁决落到 status:'approved' | 'rejected'。 */
  status: string
  aiNote: string | null
  reviewedAt: string | null
}

export async function listRecentAiReviews(limit = 50): Promise<AiReviewRecord[]> {
  const r = await query<{
    id: string
    slug: string
    kind: string
    plugin_type: string | null
    version: string
    name: string
    status: string
    ai_note: string | null
    reviewed_at: string | null
  }>(
    `SELECT v.id::text, v.slug, l.kind, l.plugin_type, v.version, v.name, v.status, v.ai_note,
            v.reviewed_at::text
       FROM marketplace_skill_versions v
       JOIN marketplace_skill_listings l ON l.slug = v.slug
      WHERE v.review_source = 'ai'
      ORDER BY v.reviewed_at DESC NULLS LAST
      LIMIT $1`,
    [Math.min(Math.max(1, limit), 200)],
  )
  return r.rows.map((x) => ({
    versionId: x.id,
    slug: x.slug,
    kind: x.kind as ArtifactKind,
    pluginType: marketplacePluginType(x.kind as ArtifactKind, x.plugin_type),
    version: x.version,
    name: x.name,
    status: x.status,
    aiNote: x.ai_note ?? null,
    reviewedAt: x.reviewed_at ?? null,
  }))
}

/**
 * 评分归因(好评率)透出的最小样本数:总样本(up+down)< 本阈值 → 服务端直接返回
 * rating=null(前端零判断,权威在服务端)。评分本就是"诚实弱信号",样本太少时任何
 * 好评率都是噪声,不透出好过误导。
 */
export const RATING_MIN_SAMPLE = 5

/**
 * 把聚合出的 up/down 计数按 RATING_MIN_SAMPLE 阈值收敛为对外 rating 形状:
 * 样本不足 → null(catalog/detail 单一收口,两处调用不再各自判阈值)。
 */
function toRating(up: number, down: number): { up: number; down: number } | null {
  return up + down >= RATING_MIN_SAMPLE ? { up, down } : null
}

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
  /** 当前活跃安装数(卸载不计;每用户同 slug 至多一条活跃安装,即≈使用人数)。 */
  installCount: number
  /** 发布者自报评测摘要(聚合值;展示须标注"发布者提供,未经平台验证")。null=未提供。 */
  benchmark: { withPassRate: number; withoutPassRate: number; cases: number } | null
  /** 人向分类 id(卡片徽章;null=未分类)。outcomeExamples/humanMd 只在 detail,卡片保持轻。 */
  category: string | null
  /** 适用场景(卡片透出;参与 embed 检索文本)。 */
  useCases: string[]
  /** 平台精选权重(越小越靠前;null=非精选)。目录排序服务端权威,前端信任此序。 */
  featuredRank: number | null
  /** 近 30 天使用事件数(真实使用信号;无事件=0)。 */
  usage30d: number
  /** 近 30 天 distinct 使用人数(≈"多少人在用";无事件=0)。 */
  users30d: number
  /** 评分归因(好评率原始计数;样本 <RATING_MIN_SAMPLE → null,前端不渲染)。 */
  rating: { up: number; down: number } | null
  /** True only after exact platform provenance + signed contract verification. */
  official?: boolean
}

/** Current approved version of every active listing — the searchable catalog.
 *  `kind` lets a caller scope the catalog to skills or agents. */
// 搜索候选集硬上限:search 是"全量拉回内存 → 关键词过滤/embedding 相似度"的实现,
// 无上限时目录增长线性劣化(每次搜索全表 + 全量 embedding cache lookup)。
// 500 覆盖上市初期数个量级;命中上限时告警日志 —— 那是"该把检索下沉到 SQL/pgvector"
// 的偿还触发条件,不是调大数字。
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
    // install_count / usage / rating 全部走一次性聚合 JOIN(而非逐行 correlated 子查询):
    // 目录上限 500 行,逐行子查询会对共享 search 端点放大 500 次扫描。三个信号子查询各按 slug
    // GROUP BY 一次算,与目录做 hash join:
    //   ic = 当前活跃安装数;us = 近 30 天使用事件数 / distinct 用户数;
    //   rt = 评分归因(response_rating.trace_id ⋈ usage.trace_id;先 DISTINCT 去重同 turn 同
    //        slug 的多次 view —— 一个被评分的 turn 用过某 slug 只记一次 up/down)。
    // 【正确性红线】us / rt 两个 usage 子查询都必须 layer='hub':user 层 slug 是用户私有命名空间
    //   (自建技能目录名),不过滤会让同名 user 技能的使用/评分污染市场信号。行为测试锁死。
    // org 可见性收口:org-private listing 仅本 org 成员可搜出(callerOrgId=null → 仅公开)。
    // 目录排序服务端权威:平台精选(featured_rank ASC NULLS LAST)领衔 → 30 天使用人数(users30d
    // DESC)→ 安装数(DESC)→ 新版本(v.id DESC)。前端不再自行排序,信任此序。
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
                             -- 公开评分口径只认显式评分:隐式弱信号(implicit)不进上架分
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
            AND ${orgVisibleFrag('l', 2)}
      ORDER BY l.featured_rank ASC NULLS LAST, us.users_n DESC NULLS LAST,
               ic.n DESC NULLS LAST, v.id DESC
      LIMIT ${SEARCH_CATALOG_CAP + 1}`,
    [kind ?? null, callerOrgId, availablePluginSlugs()],
  )
  if (r.rows.length > SEARCH_CATALOG_CAP) {
    // eslint-disable-next-line no-console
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
    // lifecycle 列只是快筛；公开目录必须经过与 bind/execute 相同的工件 hash、策略、
    // key 与签名权威校验。批量读取避免目录上限 500 条时产生 N+1。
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
  /** Generic raw artifact (skill: the SKILL.md; agent: the manifest). */
  rawArtifact: string
  /** Skill-only: the SKILL.md (null for agents). Kept for the skill read path. */
  rawSkillMd: string | null
  /** Structured per-kind metadata (agent: model/toolsets/skillDeps); null for skills. */
  manifest: unknown
  riskFlags: RiskFlag[]
  /** Public review vocabulary (DB `human` is projected to `manual`). */
  reviewSource: MarketplaceReviewSource | null
  installCount: number
  /** 附属文件(references/assets/evals;null = 无)。 */
  rawBundle: Record<string, string> | null
  /** 发布者自报评测摘要(展示须标注"发布者提供")。 */
  benchmark: { withPassRate: number; withoutPassRate: number; cases: number } | null
  /** 人向商品层元数据(detail 透出全部;存量/平台 seed 可能为 null/[])。 */
  category: string | null
  useCases: string[]
  outcomeExamples: string[]
  humanMd: string | null
  /** 平台精选权重(null=非精选)。 */
  featuredRank: number | null
  /** 近 30 天使用事件数(与卡片同口径)。 */
  usage30d: number
  /** 近 30 天 distinct 使用人数(与卡片同口径)。 */
  users30d: number
  /** 评分归因(样本 <RATING_MIN_SAMPLE → null)。 */
  rating: { up: number; down: number } | null
  /** connector-only：官方身份比预装更宽；官方 Plugin 仍可能需要用户安装。 */
  official?: boolean
  /** connector-only：精确命中平台默认工件，无需也不允许走市场安装。 */
  preinstalled?: boolean
  connectorContract?: {
    authMode: string
    approvedOrigins: string[]
    actions: Array<{ id: string; effect: string }>
  } | null
}

/**
 * Public detail for an active listing's current approved version (incl. the full artifact for the confirm dialog).
 *
 * org 可见性收口:org-private listing 对非本 org caller **返回 null**(路由层据此 404,
 * 不是 403——对齐既有 hidden/pending listing 的处理语义,不泄露存在性 oracle)。
 * callerOrgId=null → 仅公开 listing。
 */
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
    // detail 是单行读:usage/rating 用 LEFT JOIN LATERAL 按 l.slug 直取(命中 idx_mkt_usage_slug_time,
    // 不做全表 GROUP BY),与 install_count 的单 slug 相关子查询同量级。rt 内先 DISTINCT 去重同
    // turn 同 slug 的多次 view(与 catalog 同语义);LATERAL 聚合恒返一行,LEFT JOIN 不会放大结果。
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
                         -- 公开评分口径只认显式评分(与 catalog 聚合同步改)
                         AND NOT ('implicit' = ANY(r.tags))) d
            ) rt ON true
      WHERE l.slug = $1 AND l.state = 'active' AND v.status = 'approved'
            AND (l.kind <> 'connector' OR (
              v.security_review_state = 'security_approved'
              AND v.functional_verify_state IN ('verified','declarative_verified')
              AND v.exec_revoked_at IS NULL
            ))
            AND ${orgVisibleFrag('l', 2)}`,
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
    // connector 的 manifest 仅保存 publisher 提议的安全决定，不能作为公开已批准事实；
    // 用户面只暴露下面由已签 exec_contract 生成的 connectorContract 投影。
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

export interface MarketplaceBundleInstallResult extends MarketplaceCapabilityInstallOutcome {
  slug: string
  kind: ArtifactKind
  pluginType: MarketplacePluginType | null
  version: string
  name: string
}

interface BundleRequirementRow {
  slug: string
  kind: 'skill' | 'connector'
  required: boolean
}

function orgCanSee(orgId: string | null, callerOrgId: CallerOrgId): boolean {
  return orgId == null || (callerOrgId != null && BigInt(orgId) === BigInt(callerOrgId))
}

async function verifyLockedInstallTarget(
  runner: QueryRunner,
  version: NonNullable<Awaited<ReturnType<typeof lockMarketplaceVersion>>>,
  listing: NonNullable<Awaited<ReturnType<typeof lockMarketplaceListing>>>,
  callerOrgId: CallerOrgId,
  opts: { allowPreinstalledConnector?: boolean } = {},
): Promise<void> {
  if (
    version.slug !== listing.slug ||
    !orgCanSee(listing.orgId, callerOrgId) ||
    version.status !== 'approved' ||
    listing.state !== 'active' ||
    listing.currentApprovedVersionId !== version.id ||
    !isMarketplaceArtifactAvailable(listing.kind, listing.slug)
  )
    throw new MarketplaceError('NOT_INSTALLABLE', `工件不可安装：${version.slug}`)
  if (listing.kind === 'agent' && !marketplaceAgentsEnabled())
    throw new MarketplaceError('NOT_INSTALLABLE', 'agent 类市场仅在 v5 可用')
  if (listing.kind !== 'connector') return
  if (!isPluginAvailable(version.slug))
    throw new MarketplaceError('NOT_INSTALLABLE', '插件已下架')
  if (!marketplaceConnectorsEnabled())
    throw new MarketplaceError('NOT_INSTALLABLE', 'connector 类市场仅在 v5 可用')
  if (isDefaultConnectorSlug(version.slug) && opts.allowPreinstalledConnector !== true)
    throw new MarketplaceError('NOT_INSTALLABLE', '官方预装插件，无需安装')
  if (
    version.securityReviewState !== 'security_approved' ||
    !isAcceptedFunctionalVerificationState(version.functionalVerifyState) ||
    version.execRevokedAt !== null
  )
    throw new MarketplaceError('NOT_INSTALLABLE', `插件尚未完成可信审核：${version.slug}`)
  try {
    await loadVerifiedMarketplacePlugin(Number(version.id), listing.pluginType, runner)
  } catch (error) {
    if (error instanceof ConnectorSpecError)
      throw new MarketplaceError('NOT_INSTALLABLE', `插件执行契约不可验证：${version.slug}`)
    throw error
  }
}

async function replacePinnedInstall(
  runner: QueryRunner,
  userId: number,
  version: NonNullable<Awaited<ReturnType<typeof lockMarketplaceVersion>>>,
  agentIds: readonly string[],
  audit?: { source: string; installedBy: number },
): Promise<boolean> {
  // Keep the legacy non-empty projection valid until normalized bindings are
  // recomputed later in this transaction. Old-source rollback readers therefore
  // never reinterpret a transient [] as the default "main" scope.
  const compatibilityScope = agentIds.length > 0 ? agentIds : DEFAULT_INSTALL_AGENT_IDS
  const existing = await runner.query<{ id: string }>(
    `SELECT id::text FROM marketplace_installs
      WHERE user_id = $1 AND slug = $2 AND uninstalled_at IS NULL
      FOR UPDATE`,
    [userId, version.slug],
  )
  if (existing.rows[0])
    await runner.query('UPDATE marketplace_installs SET uninstalled_at = NOW() WHERE id = $1', [
      existing.rows[0].id,
    ])
  try {
    await runner.query(
      `INSERT INTO marketplace_installs
         (user_id, slug, version_id, artifact_hash, installed_by, install_source, agent_ids)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
      [
        userId,
        version.slug,
        version.id,
        version.artifactHash,
        audit?.installedBy ?? userId,
        audit?.source ?? 'web',
        JSON.stringify(compatibilityScope),
      ],
    )
  } catch (error) {
    if (isUniqueViolation(error))
      throw new MarketplaceError('INSTALL_CONFLICT', '安装状态冲突,请重试')
    throw error
  }
  return existing.rows[0] !== undefined
}

async function replaceManualBindings(
  runner: QueryRunner,
  args: {
    userId: number
    slug: string
    kind: 'skill' | 'connector'
    agentIds?: string[]
    scopeMode: InstallScopeMode
    hadExistingInstall: boolean
  },
): Promise<void> {
  const existing = await runner.query<{ agent_slug: string }>(
    `SELECT agent_slug FROM marketplace_agent_capability_bindings
      WHERE user_id = $1 AND capability_slug = $2 AND capability_kind = $3
        AND source = 'manual'
      ORDER BY agent_slug
      FOR UPDATE`,
    [args.userId, args.slug, args.kind],
  )
  const oldIds = existing.rows.map((row) => row.agent_slug)
  const supplied = args.agentIds === undefined ? [] : normalizeInstallAgentIds(args.agentIds, [])
  let finalIds: string[]
  if (args.scopeMode === 'replace')
    finalIds = supplied.length ? supplied : DEFAULT_INSTALL_AGENT_IDS
  else if (args.scopeMode === 'merge') finalIds = mergeAgentIds(oldIds, supplied)
  else if (args.scopeMode === 'legacy_union') {
    // Pre-capability-graph clients send the compatibility union back as agentIds.
    // Strip dependency-owned scopes instead of persisting them as manual provenance.
    // With no explicit list, an existing install preserves its manual scope while a
    // first install keeps the historical main-Agent default.
    if (args.agentIds === undefined && args.hadExistingInstall) finalIds = oldIds
    else {
      const dependencyOwned = await runner.query<{ agent_slug: string }>(
        `SELECT agent_slug FROM marketplace_agent_capability_bindings
          WHERE user_id = $1 AND capability_slug = $2 AND capability_kind = $3
            AND source = 'agent_dependency'
          ORDER BY agent_slug
          FOR UPDATE`,
        [args.userId, args.slug, args.kind],
      )
      const automatic = new Set(dependencyOwned.rows.map((row) => row.agent_slug))
      const alreadyManual = new Set(oldIds)
      finalIds = supplied.filter((agentId) => !automatic.has(agentId) || alreadyManual.has(agentId))
      if (!args.hadExistingInstall && finalIds.length === 0) finalIds = DEFAULT_INSTALL_AGENT_IDS
    }
  } else
    finalIds = oldIds.length
      ? oldIds
      : supplied.length
        ? supplied
        : args.hadExistingInstall
          ? []
          : DEFAULT_INSTALL_AGENT_IDS

  await runner.query(
    `DELETE FROM marketplace_agent_capability_bindings
      WHERE user_id = $1 AND capability_slug = $2 AND capability_kind = $3
        AND source = 'manual'`,
    [args.userId, args.slug, args.kind],
  )
  await runner.query(
    `INSERT INTO marketplace_agent_capability_bindings
       (user_id, agent_slug, capability_slug, capability_kind, source, source_agent_version_id)
     SELECT $1, x.agent_slug, $2, $3, 'manual', NULL
       FROM unnest($4::text[]) AS x(agent_slug)`,
    [args.userId, args.slug, args.kind, finalIds],
  )
}

async function recomputeInstallScopeCache(
  runner: QueryRunner,
  userId: number,
  slugs: readonly string[],
): Promise<void> {
  if (slugs.length === 0) return
  await runner.query(
    `UPDATE marketplace_installs i
        SET agent_ids = (
          SELECT jsonb_agg(x.agent_slug ORDER BY x.agent_slug)
            FROM (
              SELECT DISTINCT b.agent_slug
                FROM marketplace_agent_capability_bindings b
               WHERE b.user_id = i.user_id AND b.capability_slug = i.slug
            ) x
        )
       WHERE i.user_id = $1 AND i.slug = ANY($2::text[]) AND i.uninstalled_at IS NULL
         AND EXISTS (
           SELECT 1 FROM marketplace_agent_capability_bindings b
            WHERE b.user_id = i.user_id AND b.capability_slug = i.slug
         )`,
    [userId, slugs],
  )
  // Plugins are account-level capabilities: removing the Agent composition must
  // not invalidate an authorized connection by deleting its install entitlement.
  // Retain an orphaned Plugin with a rollback-safe legacy projection until the user
  // explicitly uninstalls it (which already requires unbinding active accounts).
  await runner.query(
    `UPDATE marketplace_installs i SET agent_ids = '["main"]'::jsonb
       FROM marketplace_skill_listings l
      WHERE i.user_id = $1 AND i.slug = ANY($2::text[]) AND i.uninstalled_at IS NULL
         AND l.slug = i.slug AND l.kind = 'connector'
         AND NOT EXISTS (
           SELECT 1 FROM marketplace_agent_capability_bindings b
            WHERE b.user_id = i.user_id AND b.capability_slug = i.slug
         )`,
    [userId, slugs],
  )
  // An orphaned Skill has no account-level authorization to preserve. Soft
  // deletion retains audit history and, unlike an empty active scope, is safe if
  // the source is rolled back to the legacy non-empty reader.
  await runner.query(
    `UPDATE marketplace_installs i SET uninstalled_at = NOW()
       FROM marketplace_skill_listings l
      WHERE i.user_id = $1 AND i.slug = ANY($2::text[]) AND i.uninstalled_at IS NULL
         AND l.slug = i.slug AND l.kind = 'skill'
         AND NOT EXISTS (
           SELECT 1 FROM marketplace_agent_capability_bindings b
            WHERE b.user_id = i.user_id AND b.capability_slug = i.slug
         )`,
    [userId, slugs],
  )
}

/** Install an Agent and all required Skill/Plugin capabilities as one transaction. */
export async function installMarketplaceBundle(args: {
  userId: number
  versionId: string
  agentIds?: string[]
  scopeMode?: InstallScopeMode
  callerOrgId?: CallerOrgId
  /** Internal seed/migration audit metadata, written atomically with the root install. */
  installAudit?: { source: string; installedBy: number }
  /** Integration-test-only failure point; never populated by an HTTP route. */
  failureInjector?: () => void | Promise<void>
  /** Internal optimistic-discovery retry counter. */
  retryAttempt?: number
}): Promise<MarketplaceBundleInstallResult> {
  if (
    args.installAudit &&
    (typeof args.installAudit.source !== 'string' ||
      args.installAudit.source.length < 1 ||
      args.installAudit.source.length > 128 ||
      !Number.isSafeInteger(args.installAudit.installedBy) ||
      args.installAudit.installedBy <= 0)
  )
    throw new MarketplaceError('INSTALL_CONFLICT', '安装审计元数据无效')
  const callerOrgId = args.callerOrgId ?? null
  const located = await query<{ slug: string; kind: ArtifactKind }>(
    `SELECT v.slug, l.kind FROM marketplace_skill_versions v
      JOIN marketplace_skill_listings l ON l.slug = v.slug WHERE v.id = $1`,
    [args.versionId],
  )
  const root = located.rows[0]
  if (!root) throw new MarketplaceError('NOT_INSTALLABLE', '工件不可安装(未上架/已下架/非当前版本)')
  if (!isMarketplaceArtifactAvailable(root.kind, root.slug))
    throw new MarketplaceError('NOT_INSTALLABLE', '工件当前不可用')
  if (normalizeCapabilityScopeCache(args.agentIds).some(isPlatformPresetPaused))
    throw new MarketplaceError('NOT_INSTALLABLE', '不可分配给当前停用的预设')
  const discovered = await query<{ slug: string; kind: 'skill' | 'connector'; required: boolean }>(
    `SELECT capability_slug AS slug, capability_kind AS kind, required
       FROM marketplace_capability_requirements WHERE agent_version_id = $1
       ORDER BY capability_kind, capability_slug`,
    [args.versionId],
  )
  const requirements: BundleRequirementRow[] = root.kind === 'agent' ? discovered.rows : []
  const existingDependencies =
    root.kind === 'agent'
      ? await query<{ slug: string; kind: 'skill' | 'connector' }>(
          `SELECT capability_slug AS slug, capability_kind AS kind
             FROM marketplace_agent_capability_bindings
            WHERE user_id = $1 AND agent_slug = $2 AND source = 'agent_dependency'`,
          [args.userId, root.slug],
        )
      : { rows: [] as Array<{ slug: string; kind: 'skill' | 'connector' }> }
  const existingManual =
    root.kind === 'skill' || root.kind === 'connector'
      ? await query<{ agent_slug: string }>(
          `SELECT agent_slug FROM marketplace_agent_capability_bindings
            WHERE user_id = $1 AND capability_slug = $2 AND capability_kind = $3
              AND source = 'manual'`,
          [args.userId, root.slug, root.kind],
        )
      : { rows: [] as Array<{ agent_slug: string }> }
  const suppliedAgentIds =
    root.kind === 'agent'
      ? [root.slug]
      : normalizeInstallAgentIds(args.agentIds, DEFAULT_INSTALL_AGENT_IDS)
  try {
    return await tx(async (c) => {
      await c.query("SELECT set_config('openclaude.capability_writer', 'normalized', true)")
      await lockMarketplaceMutationSet(c, {
        userId: args.userId,
        artifactSlugs: [
          root.slug,
          ...requirements.map((item) => item.slug),
          ...existingDependencies.rows.map((item) => item.slug),
        ],
        agentSlugs: [...suppliedAgentIds, ...existingManual.rows.map((row) => row.agent_slug)],
      })

      if (
        PLATFORM_ADMIN_AGENT_SLUGS.includes(root.slug) ||
        suppliedAgentIds.some((id) => PLATFORM_ADMIN_AGENT_SLUGS.includes(id))
      ) {
        const adminCheck = await c.query<{ ok: number }>(
          "SELECT 1 AS ok FROM users WHERE id = $1::bigint AND role = 'admin' AND status = 'active' AND deleted_at IS NULL FOR SHARE",
          [args.userId],
        )
        if (adminCheck.rows.length !== 1)
          throw new MarketplaceError('NOT_INSTALLABLE', '工件不可安装(未上架/已下架/非当前版本)')
      }

      if (root.kind === 'agent') {
        const now = await c.query<{ slug: string; kind: 'skill' | 'connector' }>(
          `SELECT capability_slug AS slug, capability_kind AS kind
           FROM marketplace_agent_capability_bindings
          WHERE user_id = $1 AND agent_slug = $2 AND source = 'agent_dependency'
          ORDER BY capability_kind, capability_slug`,
          [args.userId, root.slug],
        )
        const before = [...existingDependencies.rows].sort((a, b) =>
          `${a.kind}:${a.slug}`.localeCompare(`${b.kind}:${b.slug}`),
        )
        if (
          now.rows.length !== before.length ||
          now.rows.some(
            (item, index) => item.slug !== before[index]?.slug || item.kind !== before[index]?.kind,
          )
        )
          throw new RetryableInstallConflictError('能力绑定在安装期间发生变化,请重试')
      } else {
        const now = await c.query<{ agent_slug: string }>(
          `SELECT agent_slug FROM marketplace_agent_capability_bindings
          WHERE user_id = $1 AND capability_slug = $2 AND capability_kind = $3
            AND source = 'manual'
          ORDER BY agent_slug`,
          [args.userId, root.slug, root.kind],
        )
        const before = existingManual.rows.map((row) => row.agent_slug).sort()
        if (
          now.rows.length !== before.length ||
          now.rows.some((item, index) => item.agent_slug !== before[index])
        )
          throw new RetryableInstallConflictError('手动归属在安装期间发生变化,请重试')
      }

      const currentRefs = await c.query<BundleRequirementRow & { version_id: string | null }>(
        `SELECT r.capability_slug AS slug, r.capability_kind AS kind, r.required,
              l.current_approved_version_id::text AS version_id
         FROM marketplace_capability_requirements r
         JOIN marketplace_skill_listings l
           ON l.slug = r.capability_slug AND l.kind = r.capability_kind
        WHERE r.agent_version_id = $1
        ORDER BY r.capability_kind, r.capability_slug`,
        [args.versionId],
      )
      const refs = root.kind === 'agent' ? currentRefs.rows : []
      if (
        refs.length !== requirements.length ||
        refs.some(
          (ref, index) =>
            ref.slug !== requirements[index]?.slug ||
            ref.kind !== requirements[index]?.kind ||
            ref.required !== requirements[index]?.required,
        )
      )
        throw new RetryableInstallConflictError('能力依赖在安装期间发生变化,请重试')

      const versionIds = [
        args.versionId,
        ...refs.flatMap((ref) => (ref.version_id ? [ref.version_id] : [])),
      ]
        .filter((id, index, all) => all.indexOf(id) === index)
        .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0))
      const versions = new Map<
        string,
        NonNullable<Awaited<ReturnType<typeof lockMarketplaceVersion>>>
      >()
      for (const versionId of versionIds) {
        const version = await lockMarketplaceVersion(c, versionId)
        if (version) versions.set(version.id, version)
      }
      const listings = new Map<
        string,
        NonNullable<Awaited<ReturnType<typeof lockMarketplaceListing>>>
      >()
      for (const slug of [...new Set([root.slug, ...refs.map((ref) => ref.slug)])].sort()) {
        const listing = await lockMarketplaceListing(c, slug)
        if (listing) listings.set(slug, listing)
      }
      if (refs.some((ref) => listings.get(ref.slug)?.currentApprovedVersionId !== ref.version_id))
        throw new RetryableInstallConflictError('能力版本在安装期间发生变化,请重试')

      const version = versions.get(args.versionId)
      const rootListing = listings.get(root.slug)
      if (!version || !rootListing || version.slug !== root.slug || rootListing.kind !== root.kind)
        throw new MarketplaceError('NOT_INSTALLABLE', '工件不可安装(版本不存在)')
      await verifyLockedInstallTarget(c, version, rootListing, callerOrgId)

      const installableRefs: Array<
        BundleRequirementRow & { versionId: string; preinstalled: boolean }
      > = []
      const skippedOptional: MarketplaceCapabilityInstallOutcome['skippedOptional'] = []
      for (const ref of refs) {
        const depListing = listings.get(ref.slug)
        const depVersion = ref.version_id ? versions.get(ref.version_id) : undefined
        try {
          if (!depListing || depListing.kind !== ref.kind || !depVersion)
            throw new MarketplaceError('NOT_INSTALLABLE', `能力不可安装：${ref.slug}`)
          const preinstalled =
            ref.kind === 'connector' &&
            isDefaultConnectorArtifact(depVersion.slug, depVersion.artifactHash)
          await verifyLockedInstallTarget(c, depVersion, depListing, callerOrgId, {
            allowPreinstalledConnector: preinstalled,
          })
          installableRefs.push({ ...ref, versionId: depVersion.id, preinstalled })
        } catch (error) {
          if (ref.required) throw error
          if (!(error instanceof MarketplaceError)) throw error
          skippedOptional.push({
            slug: ref.slug,
            kind: marketplaceCapabilityKind(ref.kind),
            optional: true,
            reason: 'unavailable',
          })
        }
      }

      const scopeMode: InstallScopeMode =
        args.scopeMode ?? (args.agentIds !== undefined ? 'replace' : 'preserve')
      const hadExistingRootInstall = await replacePinnedInstall(
        c,
        args.userId,
        version,
        rootListing.kind === 'agent' ? DEFAULT_INSTALL_AGENT_IDS : [],
        args.installAudit,
      )
      if (rootListing.kind === 'skill' || rootListing.kind === 'connector') {
        await replaceManualBindings(c, {
          userId: args.userId,
          slug: root.slug,
          kind: rootListing.kind,
          agentIds: args.agentIds,
          scopeMode,
          hadExistingInstall: hadExistingRootInstall,
        })
      } else {
        await c.query(
          `DELETE FROM marketplace_agent_capability_bindings
          WHERE user_id = $1 AND agent_slug = $2 AND source = 'agent_dependency'`,
          [args.userId, root.slug],
        )
        if (refs.length > 0)
          await c.query(
            `INSERT INTO marketplace_agent_capability_bindings
             (user_id, agent_slug, capability_slug, capability_kind, source, source_agent_version_id)
           SELECT $1, $2, x.slug, x.kind, 'agent_dependency', $3
             FROM jsonb_to_recordset($4::jsonb) AS x(slug text, kind text)`,
            [args.userId, root.slug, version.id, JSON.stringify(refs)],
          )
      }
      for (const ref of installableRefs) {
        if (ref.preinstalled) continue
        const depVersion = versions.get(ref.versionId)!
        await replacePinnedInstall(c, args.userId, depVersion, [])
      }
      const capabilitySlugs = [
        ...(rootListing.kind === 'agent' ? [] : [root.slug]),
        ...refs.map((ref) => ref.slug),
        ...existingDependencies.rows.map((ref) => ref.slug),
      ]
      await recomputeInstallScopeCache(c, args.userId, capabilitySlugs)
      if (args.failureInjector) await args.failureInjector()

      const installedConnectors = [
        ...(rootListing.kind === 'connector' ? [{ slug: root.slug, versionId: version.id }] : []),
        ...installableRefs
          .filter((ref) => ref.kind === 'connector')
          .map((ref) => ({ slug: ref.slug, versionId: ref.versionId })),
      ]
      const activeConnections =
        installedConnectors.length === 0
          ? new Set<string>()
          : new Set(
              (
                await c.query<{ provider: string }>(
                  `SELECT DISTINCT c.provider
                   FROM connections c
                   JOIN jsonb_to_recordset($2::jsonb) AS x(provider text, version_id text)
                     ON x.provider = c.provider
                    AND x.version_id::bigint = c.connector_version_id
                  WHERE c.user_id = $1 AND c.revoked_at IS NULL
                    AND c.status = 'active'`,
                  [
                    args.userId,
                    JSON.stringify(
                      installedConnectors.map((item) => ({
                        provider: item.slug,
                        version_id: item.versionId,
                      })),
                    ),
                  ],
                )
              ).rows.map((row) => row.provider),
            )
      const needsAuthorization = installedConnectors
        .map((item) => item.slug)
        .filter((slug) => !activeConnections.has(slug))
      const requiredConnectorSlugs = [
        ...(rootListing.kind === 'connector' ? [root.slug] : []),
        ...installableRefs
          .filter((ref) => ref.required && ref.kind === 'connector')
          .map((ref) => ref.slug),
      ]
      return {
        slug: version.slug,
        kind: rootListing.kind,
        pluginType: rootListing.pluginType,
        version: version.version,
        name: version.name,
        installedCapabilities: installableRefs.map((ref) => ({
          slug: ref.slug,
          kind: marketplaceCapabilityKind(ref.kind),
          optional: !ref.required,
        })),
        skippedOptional,
        needsAuthorization,
        ready: requiredConnectorSlugs.every((slug) => activeConnections.has(slug)),
      }
    })
  } catch (error) {
    if (error instanceof RetryableInstallConflictError && (args.retryAttempt ?? 0) < 2)
      return installMarketplaceBundle({ ...args, retryAttempt: (args.retryAttempt ?? 0) + 1 })
    throw error
  }
}

/** Backward-compatible single-result wrapper; Agent callers still receive atomic bundles. */
export async function installApprovedVersion(args: {
  userId: number
  versionId: string
  agentIds?: string[]
  scopeMode?: InstallScopeMode
  callerOrgId?: CallerOrgId
  installAudit?: { source: string; installedBy: number }
}): Promise<{ slug: string; version: string; name: string }> {
  const result = await installMarketplaceBundle(args)
  return { slug: result.slug, version: result.version, name: result.name }
}

export interface AgentCapabilityReadinessItem {
  slug: string
  kind: 'skill' | 'plugin'
  optional: boolean
  installed: boolean
  bound: boolean
  status: 'ready' | 'missing' | 'revoked' | 'needs_authorization'
  repairable: boolean
}

export interface AgentCapabilityReadiness {
  installed: boolean
  ready: boolean
  requirements: AgentCapabilityReadinessItem[]
  needsAuthorization: string[]
}

interface AgentCapabilityReadinessTarget {
  slug: string
  targetVersionId: string | null
  preset: boolean
}

interface ResolvedAgentCapabilityReadinessTarget extends AgentCapabilityReadinessTarget {
  key: string
  versionId: string | null
  installed: boolean
}

interface AgentCapabilityReadinessRow {
  target_key: string
  target_slug: string
  target_preset: boolean
  target_installed: boolean
  slug: string | null
  kind: 'skill' | 'connector' | null
  required: boolean | null
  listing_state: string | null
  listing_org_id: string | null
  current_version_id: string | null
  current_artifact_hash: string | null
  current_version_status: string | null
  current_security_state: string | null
  current_functional_state: string | null
  current_exec_revoked_at: Date | null
  install_version_id: string | null
  install_artifact_hash: string | null
  version_artifact_hash: string | null
  install_version_status: string | null
  install_security_state: string | null
  install_functional_state: string | null
  install_exec_revoked_at: Date | null
  bound: boolean | null
  authorized: boolean | null
}

function agentCapabilityReadinessKey(slug: string, preset: boolean): string {
  return `${preset ? 'preset' : 'installed'}:${slug}`
}

/**
 * Load a user's Agent composition graph in a bounded number of queries. The turn
 * sync path can contain many Agents, so per-Agent root/membership/requirement and
 * per-Plugin contract reads are deliberately prohibited here.
 */
async function getAgentCapabilityReadinessBatch(
  userId: number,
  targets: readonly AgentCapabilityReadinessTarget[],
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<Map<string, AgentCapabilityReadiness>> {
  if (targets.length === 0) return new Map()
  const uniqueTargets = [
    ...new Map(
      targets.map((target) => [agentCapabilityReadinessKey(target.slug, target.preset), target]),
    ).values(),
  ]
  const resolvedRows = await query<{
    target_key: string
    slug: string
    target_version_id: string | null
    preset: boolean
    version_id: string | null
    installed: boolean
  }>(
    `WITH requested AS (
       SELECT target_key, slug, target_version_id, preset
         FROM jsonb_to_recordset($2::jsonb)
           AS x(target_key text, slug text, target_version_id text, preset boolean)
     )
     SELECT r.target_key, r.slug, r.target_version_id, r.preset,
            COALESCE(
              NULLIF(r.target_version_id, '')::bigint,
              CASE WHEN r.preset THEN l.current_approved_version_id ELSE i.version_id END,
              l.current_approved_version_id
            )::text AS version_id,
            (r.preset OR i.version_id IS NOT NULL) AS installed
       FROM requested r
       LEFT JOIN LATERAL (
         SELECT mi.version_id
           FROM marketplace_installs mi
          WHERE mi.user_id = $1 AND mi.slug = r.slug AND mi.uninstalled_at IS NULL
          LIMIT 1
       ) i ON TRUE
       LEFT JOIN marketplace_skill_listings l ON l.slug = r.slug AND l.kind = 'agent'`,
    [
      userId,
      JSON.stringify(
        uniqueTargets.map((target) => ({
          target_key: agentCapabilityReadinessKey(target.slug, target.preset),
          slug: target.slug,
          target_version_id: target.targetVersionId,
          preset: target.preset,
        })),
      ),
    ],
    runner,
  )
  const resolved: ResolvedAgentCapabilityReadinessTarget[] = resolvedRows.rows.map((row) => ({
    key: row.target_key,
    slug: row.slug,
    targetVersionId: row.target_version_id,
    preset: row.preset,
    versionId: row.version_id,
    installed: row.installed,
  }))
  const membership = await getActiveMembership(String(userId), runner)
  const activeOrgId = membership?.org_id ?? null
  const rows = await query<AgentCapabilityReadinessRow>(
    `WITH targets AS (
       SELECT target_key, target_slug, version_id, preset, installed
         FROM jsonb_to_recordset($3::jsonb)
           AS x(target_key text, target_slug text, version_id bigint,
                preset boolean, installed boolean)
     )
     SELECT t.target_key, t.target_slug, t.preset AS target_preset,
            t.installed AS target_installed,
            r.capability_slug AS slug, r.capability_kind AS kind, r.required,
            l.state AS listing_state, l.org_id::text AS listing_org_id,
            l.current_approved_version_id::text AS current_version_id,
            cv.artifact_hash AS current_artifact_hash,
            cv.status AS current_version_status,
            cv.security_review_state AS current_security_state,
            cv.functional_verify_state AS current_functional_state,
            cv.exec_revoked_at AS current_exec_revoked_at,
            i.version_id::text AS install_version_id,
            i.artifact_hash AS install_artifact_hash,
            iv.artifact_hash AS version_artifact_hash,
            iv.status AS install_version_status,
            iv.security_review_state AS install_security_state,
            iv.functional_verify_state AS install_functional_state,
            iv.exec_revoked_at AS install_exec_revoked_at,
            CASE WHEN i.install_source = 'org'
              THEN COALESCE(i.agent_ids ? t.target_slug, FALSE)
              ELSE EXISTS (
                SELECT 1 FROM marketplace_agent_capability_bindings b
                 WHERE b.user_id = $1 AND b.agent_slug = t.target_slug
                   AND b.capability_slug = r.capability_slug
                   AND b.capability_kind = r.capability_kind
              ) END AS bound,
            CASE WHEN r.capability_kind = 'connector' THEN EXISTS (
              SELECT 1 FROM connections c
               WHERE c.user_id = $1 AND c.provider = r.capability_slug
                 AND c.connector_version_id = COALESCE(i.version_id, l.current_approved_version_id)
                 AND c.revoked_at IS NULL AND c.status = 'active'
            ) ELSE TRUE END AS authorized
       FROM targets t
       LEFT JOIN marketplace_capability_requirements r ON r.agent_version_id = t.version_id
       LEFT JOIN marketplace_skill_listings l
         ON l.slug = r.capability_slug AND l.kind = r.capability_kind
       LEFT JOIN LATERAL (
         SELECT candidate.version_id, candidate.artifact_hash, candidate.agent_ids,
                candidate.install_source
           FROM (
             SELECT pi.version_id, pi.artifact_hash, pi.agent_ids,
                    'personal'::text AS install_source, 0 AS priority
               FROM marketplace_installs pi
              WHERE pi.user_id = $1 AND pi.slug = r.capability_slug
                AND pi.uninstalled_at IS NULL
             UNION ALL
             SELECT oi.version_id, oi.artifact_hash, oi.agent_ids,
                    'org'::text AS install_source, 1 AS priority
               FROM org_installs oi
               JOIN orgs o ON o.id = oi.org_id AND o.status = 'active'
              WHERE oi.org_id = $2::bigint AND oi.slug = r.capability_slug
                AND oi.uninstalled_at IS NULL AND r.capability_kind = 'skill'
           ) candidate
          ORDER BY candidate.priority
          LIMIT 1
       ) i ON TRUE
       LEFT JOIN marketplace_skill_versions iv ON iv.id = i.version_id
       LEFT JOIN marketplace_skill_versions cv ON cv.id = l.current_approved_version_id
      ORDER BY t.target_key, r.required DESC, r.capability_kind, r.capability_slug`,
    [
      userId,
      activeOrgId,
      JSON.stringify(
        resolved.map((target) => ({
          target_key: target.key,
          target_slug: target.slug,
          version_id: target.versionId,
          preset: target.preset,
          installed: target.installed,
        })),
      ),
    ],
    runner,
  )

  // One DB read verifies every unique Plugin version used anywhere in this user's
  // Agent graph. Invalid contracts are absent from the map and therefore fail closed.
  const connectorVersionIds = [
    ...new Set(
      rows.rows.flatMap((row) =>
        row.kind === 'connector'
          ? [row.current_version_id, row.install_version_id]
              .filter((id): id is string => id !== null)
              .map(Number)
          : [],
      ),
    ),
  ]
  const verifiedConnectors = await listVerifiedContractsWithMeta(connectorVersionIds, runner)
  const result = new Map<string, AgentCapabilityReadiness>()
  for (const target of resolved) {
    result.set(target.key, {
      installed: target.installed,
      ready: target.installed,
      requirements: [],
      needsAuthorization: [],
    })
  }
  for (const row of rows.rows) {
    if (row.slug === null || row.kind === null || row.required === null) continue
    const readiness = result.get(row.target_key)
    if (!readiness) continue
    const currentTargetVisible = row.listing_org_id === null || row.listing_org_id === activeOrgId
    let currentTargetInstallable =
      currentTargetVisible &&
      isMarketplaceArtifactAvailable(row.kind, row.slug) &&
      row.listing_state === 'active' &&
      row.current_version_id !== null &&
      row.current_artifact_hash !== null &&
      row.current_version_status === 'approved'
    if (currentTargetInstallable && row.kind === 'connector') {
      currentTargetInstallable =
        row.current_security_state === 'security_approved' &&
        isAcceptedFunctionalVerificationState(row.current_functional_state ?? '') &&
        row.current_exec_revoked_at === null &&
        verifiedConnectors.has(Number(row.current_version_id))
    }
    const preinstalled =
      row.kind === 'connector' &&
      row.current_artifact_hash !== null &&
      isDefaultConnectorArtifact(row.slug, row.current_artifact_hash)
    const usingPreinstalled = row.install_version_id === null && preinstalled
    const selectedVersionId =
      row.install_version_id ?? (usingPreinstalled ? row.current_version_id : null)
    const selectedArtifactHash =
      row.install_version_id !== null ? row.version_artifact_hash : row.current_artifact_hash
    const selectedStatus =
      row.install_version_id !== null ? row.install_version_status : row.current_version_status
    const selectedSecurityState =
      row.install_version_id !== null ? row.install_security_state : row.current_security_state
    const selectedFunctionalState =
      row.install_version_id !== null ? row.install_functional_state : row.current_functional_state
    const selectedExecRevokedAt =
      row.install_version_id !== null ? row.install_exec_revoked_at : row.current_exec_revoked_at
    const capabilityInstalled = selectedVersionId !== null
    let artifactReady =
      capabilityInstalled &&
      isMarketplaceArtifactAvailable(row.kind, row.slug) &&
      (usingPreinstalled || row.install_artifact_hash === selectedArtifactHash) &&
      selectedStatus === 'approved' &&
      row.listing_state === 'active'
    if (artifactReady && row.kind === 'connector') {
      artifactReady =
        selectedSecurityState === 'security_approved' &&
        isAcceptedFunctionalVerificationState(selectedFunctionalState ?? '') &&
        selectedExecRevokedAt === null &&
        verifiedConnectors.has(Number(selectedVersionId))
    }
    const status: AgentCapabilityReadinessItem['status'] =
      row.target_installed && !row.bound && (!row.target_preset || row.kind === 'skill')
        ? 'missing'
        : !capabilityInstalled
          ? 'missing'
          : !artifactReady
            ? 'revoked'
            : row.kind === 'connector' && !row.authorized
              ? 'needs_authorization'
              : 'ready'
    readiness.requirements.push({
      slug: row.slug,
      kind: marketplaceCapabilityKind(row.kind),
      optional: !row.required,
      installed: capabilityInstalled,
      bound: row.bound === true,
      status,
      repairable: (status === 'missing' || status === 'revoked') && currentTargetInstallable,
    })
  }
  for (const readiness of result.values()) {
    readiness.ready =
      readiness.installed &&
      readiness.requirements.every((item) => item.optional || item.status === 'ready')
    readiness.needsAuthorization = readiness.requirements
      .filter((item) => item.status === 'needs_authorization')
      .map((item) => item.slug)
  }
  return result
}

/**
 * User-safe composition projection. Bindings describe desired composition only;
 * connector authorization remains account-level and is reported as readiness,
 * never as a per-Agent access-control promise.
 */
export async function getAgentCapabilityReadiness(
  userId: number,
  agentSlug: string,
  targetVersionId: string | null,
  opts: { preset?: boolean } = {},
): Promise<AgentCapabilityReadiness> {
  const preset = opts.preset === true
  const readiness = await getAgentCapabilityReadinessBatch(userId, [
    { slug: agentSlug, targetVersionId, preset },
  ])
  return (
    readiness.get(agentCapabilityReadinessKey(agentSlug, preset)) ?? {
      installed: preset,
      ready: false,
      requirements: [],
      needsAuthorization: [],
    }
  )
}

/** Bounded list projection for picker/installed surfaces. Results align with inputs. */
export async function getAgentCapabilityReadinessMany(
  userId: number,
  targets: readonly { slug: string; versionId: string | null; preset?: boolean }[],
): Promise<AgentCapabilityReadiness[]> {
  const readiness = await getAgentCapabilityReadinessBatch(
    userId,
    targets.map((target) => ({
      slug: target.slug,
      targetVersionId: target.versionId,
      preset: target.preset === true,
    })),
  )
  return targets.map((target) => {
    const preset = target.preset === true
    return (
      readiness.get(agentCapabilityReadinessKey(target.slug, preset)) ?? {
        installed: preset,
        ready: false,
        requirements: [],
        needsAuthorization: [],
      }
    )
  })
}
export async function getInstallableVersionTarget(
  versionId: string,
  callerOrgId: CallerOrgId = null,
): Promise<{
  slug: string
  kind: ArtifactKind
  version: string
} | null> {
  const r = await query<{
    slug: string
    kind: string
    version: string
    security_review_state: string
    functional_verify_state: string
    exec_revoked_at: Date | null
  }>(
    // org 可见性收口:org-private 版本对非本 org caller 视同不存在(→ 路由 NOT_INSTALLABLE 404)。
    `SELECT v.slug, l.kind, v.version, v.security_review_state,
            v.functional_verify_state, v.exec_revoked_at
       FROM marketplace_skill_versions v
       JOIN marketplace_skill_listings l ON l.slug = v.slug
      WHERE v.id = $1 AND v.status = 'approved' AND l.state = 'active'
            AND l.current_approved_version_id = v.id
            AND ${orgVisibleFrag('l', 2)}`,
    [versionId, callerOrgId],
  )
  const row = r.rows[0]
  if (!row || !isMarketplaceArtifactAvailable(row.kind, row.slug)) return null
  if (row.kind === 'agent' && !marketplaceAgentsEnabled())
    throw new MarketplaceError('NOT_INSTALLABLE', 'agent 类市场仅在 v5 可用')
  if (row.kind === 'connector') {
    if (!marketplaceConnectorsEnabled())
      throw new MarketplaceError('NOT_INSTALLABLE', 'connector 类市场仅在 v5 可用')
    if (isDefaultConnectorSlug(row.slug))
      throw new MarketplaceError('NOT_INSTALLABLE', '官方预装插件，无需安装')
    if (
      row.security_review_state !== 'security_approved' ||
      !isAcceptedFunctionalVerificationState(row.functional_verify_state) ||
      row.exec_revoked_at !== null
    )
      throw new MarketplaceError('NOT_INSTALLABLE', 'connector 尚未完成安全与功能审核')
  }
  return { slug: row.slug, kind: row.kind as ArtifactKind, version: row.version }
}

export async function updateInstalledAgentScope(
  userId: number,
  slug: string,
  agentIds: string[],
): Promise<boolean> {
  const finalScope = normalizeInstallAgentIds(agentIds, DEFAULT_INSTALL_AGENT_IDS)
  if (finalScope.some(isPlatformPresetPaused))
    throw new MarketplaceError('NOT_INSTALLABLE', '不可分配给当前停用的预设')
  const before = await query<{ agent_slug: string }>(
    `SELECT agent_slug FROM marketplace_agent_capability_bindings
      WHERE user_id = $1 AND capability_slug = $2 AND source = 'manual'
      ORDER BY agent_slug`,
    [userId, slug],
  )
  return tx(async (c) => {
    await c.query("SELECT set_config('openclaude.capability_writer', 'normalized', true)")
    await lockMarketplaceMutationSet(c, {
      userId,
      artifactSlugs: [slug],
      agentSlugs: [...before.rows.map((row) => row.agent_slug), ...finalScope],
    })
    const current = await c.query<{ agent_slug: string }>(
      `SELECT agent_slug FROM marketplace_agent_capability_bindings
        WHERE user_id = $1 AND capability_slug = $2 AND source = 'manual'
        ORDER BY agent_slug`,
      [userId, slug],
    )
    if (
      current.rows.length !== before.rows.length ||
      current.rows.some((row, index) => row.agent_slug !== before.rows[index]?.agent_slug)
    )
      throw new MarketplaceError('INSTALL_CONFLICT', '手动归属在修改期间发生变化,请重试')
    const pin = await query<{ version_id: string }>(
      `SELECT version_id::text FROM marketplace_installs
        WHERE user_id = $1 AND slug = $2 AND uninstalled_at IS NULL`,
      [userId, slug],
      c,
    )
    const versionId = pin.rows[0]?.version_id
    if (!versionId) return false
    const version = await lockMarketplaceVersion(c, versionId)
    if (!version || version.slug !== slug) return false
    const listing = await lockMarketplaceListing(c, slug)
    if (listing?.kind !== 'skill' && listing?.kind !== 'connector') return false
    const existing = await query<{ id: string }>(
      `SELECT id::text FROM marketplace_installs
        WHERE user_id = $1 AND slug = $2 AND uninstalled_at IS NULL
        FOR UPDATE`,
      [userId, slug],
      c,
    )
    const row = existing.rows[0]
    if (!row) return false
    await c.query(
      `DELETE FROM marketplace_agent_capability_bindings
        WHERE user_id = $1 AND capability_slug = $2 AND capability_kind = $3
          AND source = 'manual'`,
      [userId, slug, listing.kind],
    )
    await c.query(
      `INSERT INTO marketplace_agent_capability_bindings
         (user_id, agent_slug, capability_slug, capability_kind, source, source_agent_version_id)
       SELECT $1, x.agent_slug, $2, $3, 'manual', NULL
         FROM unnest($4::text[]) AS x(agent_slug)`,
      [userId, slug, listing.kind, finalScope],
    )
    await recomputeInstallScopeCache(c, userId, [slug])
    return true
  })
}

export async function recordUninstall(
  userId: number,
  slug: string,
  reason:
    | 'not_needed'
    | 'poor_quality'
    | 'missing_capability'
    | 'install_error'
    | 'other'
    | 'prefer_not_say' = 'prefer_not_say',
): Promise<boolean> {
  const located = await query<{ version_id: string; kind: ArtifactKind }>(
    `SELECT i.version_id::text, l.kind
       FROM marketplace_installs i
       JOIN marketplace_skill_listings l ON l.slug = i.slug
      WHERE i.user_id = $1 AND i.slug = $2 AND i.uninstalled_at IS NULL`,
    [userId, slug],
  )
  const preflight = located.rows[0]
  if (!preflight) return false
  const dependencyBindings =
    preflight.kind === 'agent'
      ? await query<{ slug: string; kind: 'skill' | 'connector' }>(
          `SELECT capability_slug AS slug, capability_kind AS kind
             FROM marketplace_agent_capability_bindings
            WHERE user_id = $1 AND agent_slug = $2 AND source = 'agent_dependency'
            ORDER BY capability_kind, capability_slug`,
          [userId, slug],
        )
      : { rows: [] as Array<{ slug: string; kind: 'skill' | 'connector' }> }
  const manualBindings =
    preflight.kind === 'skill' || preflight.kind === 'connector'
      ? await query<{ agent_slug: string }>(
          `SELECT agent_slug FROM marketplace_agent_capability_bindings
            WHERE user_id = $1 AND capability_slug = $2 AND capability_kind = $3
              AND source = 'manual' ORDER BY agent_slug`,
          [userId, slug, preflight.kind],
        )
      : { rows: [] as Array<{ agent_slug: string }> }
  return tx(async (c) => {
    await c.query("SELECT set_config('openclaude.capability_writer', 'normalized', true)")
    await lockMarketplaceMutationSet(c, {
      userId,
      artifactSlugs: [slug, ...dependencyBindings.rows.map((row) => row.slug)],
      agentSlugs: [
        ...(preflight.kind === 'agent' ? [slug] : []),
        ...manualBindings.rows.map((row) => row.agent_slug),
      ],
    })
    if (preflight.kind === 'agent') {
      const current = await c.query<{ slug: string; kind: 'skill' | 'connector' }>(
        `SELECT capability_slug AS slug, capability_kind AS kind
           FROM marketplace_agent_capability_bindings
          WHERE user_id = $1 AND agent_slug = $2 AND source = 'agent_dependency'
          ORDER BY capability_kind, capability_slug`,
        [userId, slug],
      )
      if (
        current.rows.length !== dependencyBindings.rows.length ||
        current.rows.some(
          (row, index) =>
            row.slug !== dependencyBindings.rows[index]?.slug ||
            row.kind !== dependencyBindings.rows[index]?.kind,
        )
      )
        throw new MarketplaceError('INSTALL_CONFLICT', '能力绑定在卸载期间发生变化,请重试')
    } else {
      const current = await c.query<{ agent_slug: string }>(
        `SELECT agent_slug FROM marketplace_agent_capability_bindings
          WHERE user_id = $1 AND capability_slug = $2 AND capability_kind = $3
            AND source = 'manual' ORDER BY agent_slug`,
        [userId, slug, preflight.kind],
      )
      if (
        current.rows.length !== manualBindings.rows.length ||
        current.rows.some((row, index) => row.agent_slug !== manualBindings.rows[index]?.agent_slug)
      )
        throw new MarketplaceError('INSTALL_CONFLICT', '手动归属在卸载期间发生变化,请重试')
    }
    // advisory lock 后先定位 pin（不取 install 行锁），再遵循 version → listing → install/connection。
    const pin = await query<{ version_id: string }>(
      `SELECT version_id::text FROM marketplace_installs
        WHERE user_id = $1 AND slug = $2 AND uninstalled_at IS NULL`,
      [userId, slug],
      c,
    )
    const versionId = pin.rows[0]?.version_id
    if (!versionId) return false
    const version = await lockMarketplaceVersion(c, versionId)
    if (!version || version.slug !== slug)
      throw new MarketplaceError('INSTALL_CONFLICT', '安装 pin 已损坏，请联系平台处理')
    const listing = await lockMarketplaceListing(c, slug)
    if (!listing)
      throw new MarketplaceError('INSTALL_CONFLICT', '安装 listing 已不存在，请联系平台处理')
    if (listing.kind === 'connector') {
      if (!marketplaceConnectorsEnabled())
        throw new MarketplaceError('NOT_INSTALLABLE', 'connector 类市场仅在 v5 可用')
      if (isDefaultConnectorSlug(slug))
        throw new MarketplaceError('NOT_INSTALLABLE', '官方预装插件不可卸载')
    }

    const install = await query<{ id: string }>(
      `SELECT id::text FROM marketplace_installs
        WHERE user_id = $1 AND slug = $2 AND uninstalled_at IS NULL
        FOR UPDATE`,
      [userId, slug],
      c,
    )
    const installId = install.rows[0]?.id
    if (!installId) return false
    if (listing.kind === 'connector') {
      const bindings = await query(
        `SELECT id FROM connections
          WHERE user_id = $1 AND provider = $2 AND connector_version_id IS NOT NULL
            AND revoked_at IS NULL
          FOR UPDATE`,
        [userId, slug],
        c,
      )
      if ((bindings.rowCount ?? 0) > 0)
        throw new MarketplaceError('INSTALL_CONFLICT', '请先在「管理中心 → 插件」解绑该插件的全部账号')
    }
    await query(
      `UPDATE marketplace_installs
          SET uninstalled_at = NOW(), uninstall_reason=$2
        WHERE id = $1`,
      [installId, reason],
      c,
    )
    if (listing.kind === 'agent') {
      await c.query(
        `DELETE FROM marketplace_agent_capability_bindings
          WHERE user_id = $1 AND agent_slug = $2 AND source = 'agent_dependency'`,
        [userId, slug],
      )
      await recomputeInstallScopeCache(
        c,
        userId,
        dependencyBindings.rows.map((row) => row.slug),
      )
    } else if (listing.kind === 'skill' || listing.kind === 'connector') {
      await c.query(
        `DELETE FROM marketplace_agent_capability_bindings
          WHERE user_id = $1 AND capability_slug = $2 AND capability_kind = $3
            AND source = 'manual'`,
        [userId, slug, listing.kind],
      )
    }
    return true
  })
}
export interface InstalledRow {
  slug: string
  kind: ArtifactKind
  pluginType: MarketplacePluginType | null
  version: string
  versionId: string
  name: string
  artifactHash: string
  /** Explicit user-authored bindings only; excludes Agent dependency provenance. */
  manualAgentIds: string[]
  /** Compatibility projection: manual + Agent dependency bindings. */
  agentIds: string[]
  installedAt: string
  listingState: string
  /** listing 当前上架版本(升级可见性;listing 无 approved 版本时为 null)。 */
  latestVersion: string | null
  latestVersionId: string | null
}

export async function listInstalled(userId: number): Promise<InstalledRow[]> {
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
    // cv = listing 当前上架版本(升级可见性:安装 pin 旧 versionId,新版获批后
    // latest_version_id ≠ version_id 即「可更新」)。LEFT JOIN:revoked/无 approved 时为 null。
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
  )
  // agent 类仅 v5:v3 渠道滤掉已装 agent(共享 installs 跨渠道,见 listActiveInstalledAgents)。
  const agentsOk = marketplaceAgentsEnabled()
  const connectorsOk = marketplaceConnectorsEnabled()
  return r.rows
    .filter((x) => isMarketplaceArtifactAvailable(x.kind, x.slug) && (agentsOk || x.kind !== 'agent') && (connectorsOk || x.kind !== 'connector'))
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
  /** pending | approved | rejected */
  status: string
  /** 审核备注(拒绝理由等;管理员输入,前端须按纯文本渲染)。 */
  reviewNote: string | null
  /** Public review vocabulary (DB `human` is projected to `manual`). */
  reviewSource: MarketplaceReviewSource | null
  createdAt: string
  reviewedAt: string | null
  /** 该版本是否 listing 当前上架版本。 */
  isCurrent: boolean
  /** listing 状态(active/revoked) —— 已通过但被下架时给发布者可见。 */
  listingState: string
}

/** 我的发布记录上限:只展示最近 N 条(超出的老提交对状态闭环无增量价值)。 */
const MY_PUBLISHES_LIMIT = 50

/**
 * 发布者视角的自有提交列表(发布闭环:提交→pending→approved/rejected+理由 全程可见)。
 * 身份口径与发布写入一致(submitted_by = uid)。不含正文 —— 状态可见性接口,
 * 防 50 × SKILL.md 的 payload 膨胀;重发编辑时正文从「我的技能」再导入。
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
      LIMIT ${MY_PUBLISHES_LIMIT}`,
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
 * 读取指定版本的完整草稿详情（含 manifest / rawSkillMd / rawBundle / 人向展示字段），
 * 供作者本人或管理员在「我的发布」跨刷新重填草稿使用（已上架、待审核与被退回版本均可读）。
 * 权限校验由调用方路由严格执行（submittedBy / ownerUserId === caller || admin）。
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

/**
 * Publisher self-unlist: remove an active approved listing from search/install/sync without
 * using the admin kill-switch state. Owners may later publish a new version; approval relists
 * `unlisted` listings, while `revoked` remains terminal.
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
    if (listing.kind === 'connector' && !marketplaceConnectorsEnabled())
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
    if (listing.kind === 'connector' && !marketplaceConnectorsEnabled())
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
export interface InstalledArtifact {
  slug: string
  version: string
  rawSkillMd: string
  artifactHash: string
  agentIds: string[]
  /** 附属文件(容器侧独立验 bundleHash 后落盘 hub)。 */
  bundle: Record<string, string> | null
}

/**
 * Active SKILL installs of a user, with the full SKILL.md, for container-side hub
 * reconciliation. Excludes revoked listings — that is the kill-switch: a revoked
 * skill drops out of this list and the next container sync removes it.
 *
 * Hard-scoped to kind='skill' with a non-null raw_skill_md so an approved agent
 * (whose raw_skill_md is NULL) can never leak into the skill hub feed. Agent
 * delivery is a separate M3 reconcile against agents.yaml.
 *
 * 企业版 P3.1(方案 §5):个人 install ∪ caller **active org(且 org active)** 的
 * org_installs。同 slug 冲突时**个人优先**(priority 0 < 1:用户自留地不被组织覆盖)。
 * org 分支 JOIN orgs status='active' —— 成员离开(getActiveMembership 返 null → 无 org 行)
 * 或 org 停用(JOIN 滤掉)→ 该分支自然为空 → 容器 sync 差集比对删除,无需主动清理。
 * 个人分支不做 org 可见性过滤:个人 install 是安装时已按可见性授权的自留地,离开 org 后
 * 仍保留(与"个人优先"一致),不构成新增泄露(内容安装时已合法取得)。
 * org install 的 agent_ids 与个人 install 同语义,容器侧 sidecar 零改动。
 */
export async function listActiveInstalledArtifacts(
  userId: number,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<InstalledArtifact[]> {
  const membership = await getActiveMembership(String(userId), runner)
  const orgId = membership?.org_id ?? null
  const r = await query<{
    slug: string
    version: string
    raw_skill_md: string
    artifact_hash: string
    agent_ids: unknown
    raw_bundle: unknown
  }>(
    `SELECT DISTINCT ON (m.slug) m.slug, m.version, m.raw_skill_md, m.artifact_hash,
            m.agent_ids, m.raw_bundle
       FROM (
         -- 个人 install(priority 0 = 同 slug 优先)
         SELECT i.slug, v.version, v.raw_skill_md, i.artifact_hash, i.agent_ids, v.raw_bundle,
                0 AS priority
           FROM marketplace_installs i
           JOIN marketplace_skill_versions v ON v.id = i.version_id
           JOIN marketplace_skill_listings l ON l.slug = i.slug
          WHERE i.user_id = $1 AND i.uninstalled_at IS NULL AND l.state = 'active'
                AND l.kind = 'skill' AND v.raw_skill_md IS NOT NULL
                AND i.artifact_hash = v.artifact_hash
                -- Normalized writes retire orphan dependencies; this remains a
                -- defense against malformed legacy rows during rollback/cutover.
                AND jsonb_array_length(i.agent_ids) > 0
         UNION ALL
         -- org install(priority 1):仅当 caller 有 active org 且该 org active
         SELECT oi.slug, v.version, v.raw_skill_md, oi.artifact_hash, oi.agent_ids, v.raw_bundle,
                1 AS priority
           FROM org_installs oi
           JOIN orgs o ON o.id = oi.org_id AND o.status = 'active'
           JOIN marketplace_skill_versions v ON v.id = oi.version_id
           JOIN marketplace_skill_listings l ON l.slug = oi.slug
          WHERE oi.org_id = $2::bigint AND oi.uninstalled_at IS NULL AND l.state = 'active'
                AND l.kind = 'skill' AND v.raw_skill_md IS NOT NULL
                AND oi.artifact_hash = v.artifact_hash
       ) m
      ORDER BY m.slug, m.priority`,
    [userId, orgId],
    runner,
  )
  return r.rows.flatMap((x) => {
    const originalScope = normalizeCapabilityScopeCache(x.agent_ids)
    const agentIds = originalScope.filter((id) => !isPlatformPresetPaused(id))
    // Never reinterpret an office-only Skill as a main-Agent grant. The stored
    // bindings remain untouched and become visible again after policy restore.
    if (originalScope.length > 0 && agentIds.length === 0) return []
    return [{
      slug: x.slug,
      version: x.version,
      rawSkillMd: x.raw_skill_md,
      artifactHash: x.artifact_hash,
      agentIds,
      bundle: (x.raw_bundle as Record<string, string> | null) ?? null,
    }]
  })
}

export interface InstalledAgent {
  slug: string
  version: string
  /** Immutable marketplace version used by the runtime readiness graph. */
  versionId: string
  /** Canonical agent manifest JSON (raw_artifact). */
  rawManifest: string
  artifactHash: string
}

/**
 * Active AGENT installs of a user, with the full manifest, for container-side
 * agents.yaml reconciliation (the agent analogue of listActiveInstalledArtifacts).
 * Excludes revoked listings (kill-switch) + requires a non-null raw_artifact.
 */
export async function listActiveInstalledAgents(
  userId: number,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<InstalledAgent[]> {
  // agent 类仅 v5。marketplace_installs 是 v3/v5 共享且非渠道隔离:同一用户在 v5 装过、
  // 或本次门控前已装的 agent,若不在此过滤,会经容器 sync(reconcileAgents → agents.yaml)
  // 在 v3 容器复活(v3 无对应能力 → 坏 agent),也会出现在 v3 my-agents。v3 渠道直接返空。
  if (!marketplaceAgentsEnabled()) return []
  const r = await query<{
    slug: string
    version: string
    version_id: string
    raw_artifact: string
    artifact_hash: string
  }>(
    `SELECT i.slug, v.version, i.version_id::text, v.raw_artifact, v.artifact_hash
       FROM marketplace_installs i
       JOIN marketplace_skill_versions v ON v.id = i.version_id
       JOIN marketplace_skill_listings l ON l.slug = i.slug
      WHERE i.user_id = $1 AND i.uninstalled_at IS NULL AND l.state = 'active'
            AND l.kind = 'agent' AND v.raw_artifact IS NOT NULL
            AND (
              i.artifact_hash = v.artifact_hash
              OR (
                i.artifact_hash = marketplace_required_plugin_legacy_gate_hash(v.artifact_hash)
                AND EXISTS (
                  SELECT 1 FROM marketplace_capability_requirements r
                   WHERE r.agent_version_id = i.version_id
                     AND r.capability_kind = 'connector'
                     AND r.required
                )
              )
            )`,
    [userId],
    runner,
  )
  return r.rows.filter((x) => !isPlatformPresetPaused(x.slug)).map((x) => ({
    slug: x.slug,
    version: x.version,
    versionId: x.version_id,
    rawManifest: x.raw_artifact,
    artifactHash: x.artifact_hash,
  }))
}

/**
 * 平台预设 agent 的 current approved manifest(与 listActiveInstalledAgents 同形,
 * 供 my-agents 与容器 sync 合并)。预设不 pin 版本 —— 恒取 listing 当前上架版本;
 * revoke / 无 approved 版本的 slug 自动缺席(kill-switch 优先于预设)。
 */
export async function listPlatformPresetAgents(
  slugs: readonly string[],
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<InstalledAgent[]> {
  if (slugs.length === 0 || !marketplaceAgentsEnabled()) return []
  const r = await query<{
    slug: string
    version: string
    version_id: string
    raw_artifact: string
    artifact_hash: string
  }>(
    `SELECT l.slug, v.version, v.id::text AS version_id, v.raw_artifact, v.artifact_hash
       FROM marketplace_skill_listings l
       JOIN marketplace_skill_versions v ON v.id = l.current_approved_version_id
      WHERE l.slug = ANY($1::text[]) AND l.state = 'active' AND l.kind = 'agent'
            AND v.status = 'approved' AND v.raw_artifact IS NOT NULL`,
    [slugs],
    runner,
  )
  return r.rows.filter((x) => !isPlatformPresetPaused(x.slug)).map((x) => ({
    slug: x.slug,
    version: x.version,
    versionId: x.version_id,
    rawManifest: x.raw_artifact,
    artifactHash: x.artifact_hash,
  }))
}

async function filterRuntimeReadyAgents(
  userId: number,
  agents: readonly InstalledAgent[],
  preset: boolean,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<InstalledAgent[]> {
  const readiness = await getAgentCapabilityReadinessBatch(
    userId,
    agents.map((agent) => ({
      slug: agent.slug,
      targetVersionId: agent.versionId,
      preset,
    })),
    runner,
  )
  return agents.filter(
    (agent) => readiness.get(agentCapabilityReadinessKey(agent.slug, preset))?.ready === true,
  )
}

/**
 * Runtime authority for user-installed Agents. Catalog/UI callers deliberately use
 * listActiveInstalledAgents so an unready Agent remains visible and repairable;
 * execution/sync callers use this fail-closed projection instead.
 */
export async function listRuntimeReadyInstalledAgents(
  userId: number,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<InstalledAgent[]> {
  return filterRuntimeReadyAgents(
    userId,
    await listActiveInstalledAgents(userId, runner),
    false,
    runner,
  )
}

/** Runtime-ready projection of evergreen platform presets for one user. */
export async function listRuntimeReadyPlatformPresetAgents(
  userId: number,
  slugs: readonly string[],
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<InstalledAgent[]> {
  return filterRuntimeReadyAgents(
    userId,
    await listPlatformPresetAgents(slugs, runner),
    true,
    runner,
  )
}

/**
 * Latency-sensitive runtime authority: load installed + evergreen preset Agents,
 * then evaluate their complete capability graph in one user-scoped batch. Preset
 * slugs retain priority even when their current version is unready; a stale
 * personal pin for the same slug must never become a fallback execution path.
 */
export async function listRuntimeReadyAgentSets(
  userId: number,
  presetSlugs: readonly string[],
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<{ installed: InstalledAgent[]; presets: InstalledAgent[]; denied: Set<string> }> {
  const installed = await listActiveInstalledAgents(userId, runner)
  const presets = await listPlatformPresetAgents(presetSlugs, runner)
  // Configuration reserves the slug, not the success of the catalog lookup.
  // Otherwise a temporarily missing/invalid preset row could fail open to an
  // older personal install with the same slug.
  const reservedSlugs = [...new Set([...presetSlugs, ...pausedPlatformPresetAgentSlugs()])]
  const presetSet = new Set(reservedSlugs)
  const personalCandidates = installed.filter((agent) => !presetSet.has(agent.slug))
  const readiness = await getAgentCapabilityReadinessBatch(
    userId,
    [
      ...presets.map((agent) => ({
        slug: agent.slug,
        targetVersionId: agent.versionId,
        preset: true,
      })),
      ...personalCandidates.map((agent) => ({
        slug: agent.slug,
        targetVersionId: agent.versionId,
        preset: false,
      })),
    ],
    runner,
  )
  const readyPresets = presets.filter(
    (agent) => readiness.get(agentCapabilityReadinessKey(agent.slug, true))?.ready === true,
  )
  const readyInstalled = personalCandidates.filter(
    (agent) => readiness.get(agentCapabilityReadinessKey(agent.slug, false))?.ready === true,
  )
  const denied = new Set<string>(reservedSlugs)
  for (const agent of readyPresets) {
    denied.delete(agent.slug)
  }
  for (const agent of personalCandidates) {
    if (readiness.get(agentCapabilityReadinessKey(agent.slug, false))?.ready !== true) {
      denied.add(agent.slug)
    }
  }
  return { presets: readyPresets, installed: readyInstalled, denied }
}

/**
 * Container reconciliation authority. Skills and runtime-ready Agents must come
 * from one PostgreSQL snapshot: otherwise a concurrent uninstall/revoke can let
 * readiness observe the old graph while the skill feed observes the new graph,
 * briefly publishing an executable Agent without a required capability.
 */
export async function loadMarketplaceRuntimeSnapshot(
  userId: number,
  presetSlugs: readonly string[],
  pool = getPool(),
): Promise<{
  skills: InstalledArtifact[]
  agentSets: { installed: InstalledAgent[]; presets: InstalledAgent[]; denied: Set<string> }
}> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const skills = await listActiveInstalledArtifacts(userId, client)
    const agentSets = await listRuntimeReadyAgentSets(userId, presetSlugs, client)
    await client.query('COMMIT')
    return { skills, agentSets }
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // Preserve the original read failure if the connection was already lost.
    }
    throw error
  } finally {
    client.release()
  }
}

/**
 * For a set of skill slugs, return the current approved version id of each that is
 * an active, approved SKILL listing. Used to (a) validate an agent's skillDeps all
 * resolve to approved skills, and (b) auto-install them with the agent.
 */
export async function getApprovedSkillVersions(
  slugs: string[],
  callerOrgId: CallerOrgId = null,
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (slugs.length === 0) return out
  const r = await query<{ slug: string; vid: string }>(
    // org 可见性收口:skillDep 解析(发布校验 + agent 装配时自动装依赖)只认 caller 可见的
    // skill(公开 ∪ 本 org 私有)。org-private 依赖对非本 org caller 不解析 → 视为未上架,
    // 与 install 层的可见性双重防护一致(不会把他 org 私有技能经依赖旁路装进容器)。
    `SELECT l.slug, l.current_approved_version_id::text AS vid
       FROM marketplace_skill_listings l
       JOIN marketplace_skill_versions v ON v.id = l.current_approved_version_id
      WHERE l.slug = ANY($1::text[]) AND l.kind = 'skill'
            AND l.state = 'active' AND v.status = 'approved'
            AND ${orgVisibleFrag('l', 2)}`,
    [slugs, callerOrgId],
  )
  for (const row of r.rows) out.set(row.slug, row.vid)
  return out
}

/** Kill-switch: revoke a listing. Returns the user_ids with an active install (to notify). */
export async function revokeListing(slug: string, reason: string): Promise<number[]> {
  return tx(async (c) => {
    // kill-switch 同样遵循 version → listing；按 id 排序锁住该 slug 全部版本。
    await query(
      'SELECT id FROM marketplace_skill_versions WHERE slug = $1 ORDER BY id FOR UPDATE',
      [slug],
      c,
    )
    const listing = await lockMarketplaceListing(c, slug)
    if (!listing) return []
    if (listing.kind === 'connector' && !marketplaceConnectorsEnabled())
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
/** 平台精选权重上下界:1 最靠前、9999 最靠后、null=取消精选(数据不变量的单一权威)。 */
export const FEATURED_RANK_MIN = 1
export const FEATURED_RANK_MAX = 9999

/**
 * 平台精选权重写入(运维/超管面)。目录排序服务端权威(featured_rank ASC NULLS LAST →
 * 热度 → 新旧),写此值即调整卡片排序;storefront 元数据,不进 artifact、不影响安装快照。
 *
 *  - listing 必须存在且 state='active':非上架(revoked/unlisted/pending)条目不参与精选。
 *  - rank ∈ [FEATURED_RANK_MIN, FEATURED_RANK_MAX] 的整数,或 null(取消)。范围校验在此收口
 *    (DB 层是数据不变量的权威;路由层另做 400 校验只为给 HTTP 一个干净状态码)。
 *
 * 错误语义复用既有 MarketplaceError code(与 ownerUnlist/revoke 家族一致):
 *   - listing 不存在        → VERSION_NOT_FOUND(路由映射 404)
 *   - listing 非 active     → LISTING_REVOKED  (路由映射 409)
 *   - rank 越界(契约违背)  → 普通 Error(路由已前置校验,此为内部脚本兜底,映射 500)
 */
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
    if (row.kind === 'connector' && !marketplaceConnectorsEnabled())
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
