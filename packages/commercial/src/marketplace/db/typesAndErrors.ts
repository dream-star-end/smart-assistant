import { isMarketplacePluginType, type MarketplacePluginType } from '@openclaude/protocol'
import { loadVerifiedContractWithMeta } from '../../connectors/spec/review.js'
import { ConnectorSpecError } from '../../plugins/contracts/verification.js'
import { type QueryRunner, query } from '../../db/queries.js'
import { getActiveMembership } from '../../org/memberships.js'
import { isMarketplaceArtifactAvailable as isPluginArtifactAvailable } from '../../plugins/catalogPolicy.js'
import { loadVerifiedRuntimePluginContract } from '../../plugins/review.js'
import type { ArtifactKind, PublishInput } from '../marketplacePublishTypes.js'
import { isPlatformPresetPaused } from '../seedPlatformAgents.js'

export type { ArtifactKind, PublishInput }

let runtimeChannelResolver: () => string = () => 'v3'

export function setMarketplaceRuntimeChannelResolver(resolver: () => string): void {
  runtimeChannelResolver = resolver
}

export function isMarketplaceAgentsChannelEnabled(
  channel: string = runtimeChannelResolver(),
): boolean {
  return channel === 'v5'
}

export function isMarketplaceConnectorsChannelEnabled(
  channel: string = runtimeChannelResolver(),
): boolean {
  return channel === 'v5'
}

/** Compose existing plugin availability with the same preset execution policy. */
export function isMarketplaceArtifactAvailable(kind: string, slug: string): boolean {
  return (
    isPluginArtifactAvailable(kind, slug) && (kind !== 'agent' || !isPlatformPresetPaused(slug))
  )
}

export async function loadVerifiedMarketplacePlugin(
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

export function marketplacePluginType(
  kind: ArtifactKind,
  value: unknown,
): MarketplacePluginType | null {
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

export function isPgUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505'
}

export function isUniqueViolation(err: unknown): boolean {
  return isPgUniqueViolation(err)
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

export function mergeAgentIds(a: readonly string[], b: readonly string[]): string[] {
  return normalizeInstallAgentIds([...a, ...b], DEFAULT_INSTALL_AGENT_IDS)
}

export function normalizeCapabilityScopeCache(input: unknown): string[] {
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

/**
 * caller 的 org 归属(V1 单 org)。null = 无归属 / 只看公开目录。
 */
export type CallerOrgId = string | null

export function orgCanSee(orgId: string | null, callerOrgId: CallerOrgId): boolean {
  return orgId == null || (callerOrgId != null && BigInt(orgId) === BigInt(callerOrgId))
}

/**
 * 评分归因(好评率)透出的最小样本数:总样本(up+down)< 本阈值 → 服务端直接返回 rating=null。
 */
export const RATING_MIN_SAMPLE = 5

export function toRating(up: number, down: number): { up: number; down: number } | null {
  return up + down >= RATING_MIN_SAMPLE ? { up, down } : null
}

/** 平台精选权重上下界:1 最靠前、9999 最靠后、null=取消精选(数据不变量的单一权威)。 */
export const FEATURED_RANK_MIN = 1
export const FEATURED_RANK_MAX = 9999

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
