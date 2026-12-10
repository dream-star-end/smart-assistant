import {
  type MarketplaceCapabilityInstallOutcome,
  type MarketplacePluginType,
  marketplaceCapabilityKind,
} from '@openclaude/protocol'
import {
  isDefaultConnectorArtifact,
  isDefaultConnectorSlug,
} from '../../connectors/defaults/index.js'
import { isAcceptedFunctionalVerificationState } from '../../connectors/spec/review.js'
import { ConnectorSpecError } from '../../connectors/spec/types.js'
import { type QueryRunner, query, tx } from '../../db/queries.js'
import { isPluginAvailable } from '../../plugins/catalogPolicy.js'
import {
  lockMarketplaceListing,
  lockMarketplaceMutationSet,
  lockMarketplaceVersion,
} from '../locking.js'
import { PLATFORM_ADMIN_AGENT_SLUGS, isPlatformPresetPaused } from '../seedPlatformAgents.js'
import {
  type ArtifactKind,
  type CallerOrgId,
  DEFAULT_INSTALL_AGENT_IDS,
  type InstallScopeMode,
  isMarketplaceAgentsChannelEnabled,
  isMarketplaceArtifactAvailable,
  isMarketplaceConnectorsChannelEnabled,
  isUniqueViolation,
  loadVerifiedMarketplacePlugin,
  MarketplaceError,
  mergeAgentIds,
  normalizeCapabilityScopeCache,
  normalizeInstallAgentIds,
  orgCanSee,
  RetryableInstallConflictError,
} from './typesAndErrors.js'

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
  if (listing.kind === 'agent' && !isMarketplaceAgentsChannelEnabled())
    throw new MarketplaceError('NOT_INSTALLABLE', 'agent 类市场仅在 v5 可用')
  if (listing.kind !== 'connector') return
  if (!isPluginAvailable(version.slug))
    throw new MarketplaceError('NOT_INSTALLABLE', '插件已下架')
  if (!isMarketplaceConnectorsChannelEnabled())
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
  installAudit?: { source: string; installedBy: number }
  failureInjector?: () => void | Promise<void>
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
    `SELECT v.slug, l.kind, v.version, v.security_review_state,
            v.functional_verify_state, v.exec_revoked_at
       FROM marketplace_skill_versions v
       JOIN marketplace_skill_listings l ON l.slug = v.slug
      WHERE v.id = $1 AND v.status = 'approved' AND l.state = 'active'
            AND l.current_approved_version_id = v.id
            AND (l.org_id IS NULL OR l.org_id = $2::bigint)`,
    [versionId, callerOrgId],
  )
  const row = r.rows[0]
  if (!row || !isMarketplaceArtifactAvailable(row.kind, row.slug)) return null
  if (row.kind === 'agent' && !isMarketplaceAgentsChannelEnabled())
    throw new MarketplaceError('NOT_INSTALLABLE', 'agent 类市场仅在 v5 可用')
  if (row.kind === 'connector') {
    if (!isMarketplaceConnectorsChannelEnabled())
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
      if (!isMarketplaceConnectorsChannelEnabled())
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
