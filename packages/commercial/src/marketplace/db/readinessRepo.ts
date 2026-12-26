import { marketplaceCapabilityKind } from '@openclaude/protocol'
import { isDefaultConnectorArtifact } from '../../plugins/contracts/defaults/index.js'
import { isAcceptedFunctionalVerificationState } from '../../plugins/contracts/verification.js'
import { verifiedConnectorCatalog } from '../connectorReview.js'
import { getPool } from '../../db/index.js'
import { type QueryRunner, query } from '../../db/queries.js'
import { getActiveMembership } from '../../org/memberships.js'
import { isMarketplaceArtifactAvailable } from './typesAndErrors.js'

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

export interface AgentCapabilityReadinessTarget {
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

export function agentCapabilityReadinessKey(slug: string, preset: boolean): string {
  return `${preset ? 'preset' : 'installed'}:${slug}`
}

/**
 * Load a user's Agent composition graph in a bounded number of queries.
 */
export async function getAgentCapabilityReadinessBatch(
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
  const verifiedConnectors = await verifiedConnectorCatalog.verifiedIds(connectorVersionIds, runner)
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
  runner?: QueryRunner,
): Promise<AgentCapabilityReadiness[]> {
  const readiness = await getAgentCapabilityReadinessBatch(
    userId,
    targets.map((target) => ({
      slug: target.slug,
      targetVersionId: target.versionId,
      preset: target.preset === true,
    })),
    runner,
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
