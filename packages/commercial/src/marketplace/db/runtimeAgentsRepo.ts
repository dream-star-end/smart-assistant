import { getPool } from '../../db/index.js'
import { type QueryRunner, query } from '../../db/queries.js'
import { getActiveMembership } from '../../org/memberships.js'
import { isPlatformPresetPaused, pausedPlatformPresetAgentSlugs } from '../seedPlatformAgents.js'
import {
  agentCapabilityReadinessKey,
  getAgentCapabilityReadinessBatch,
} from './readinessRepo.js'
import {
  isMarketplaceAgentsChannelEnabled,
  normalizeCapabilityScopeCache,
} from './typesAndErrors.js'

export interface InstalledArtifact {
  slug: string
  version: string
  rawSkillMd: string
  artifactHash: string
  agentIds: string[]
  bundle: Record<string, string> | null
}

/**
 * Active SKILL installs of a user, with the full SKILL.md, for container-side hub
 * reconciliation.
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
         SELECT i.slug, v.version, v.raw_skill_md, i.artifact_hash, i.agent_ids, v.raw_bundle,
                0 AS priority
           FROM marketplace_installs i
           JOIN marketplace_skill_versions v ON v.id = i.version_id
           JOIN marketplace_skill_listings l ON l.slug = i.slug
          WHERE i.user_id = $1 AND i.uninstalled_at IS NULL AND l.state = 'active'
                AND l.kind = 'skill' AND v.raw_skill_md IS NOT NULL
                AND i.artifact_hash = v.artifact_hash
                AND jsonb_array_length(i.agent_ids) > 0
         UNION ALL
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
    if (originalScope.length > 0 && agentIds.length === 0) return []
    return [
      {
        slug: x.slug,
        version: x.version,
        rawSkillMd: x.raw_skill_md,
        artifactHash: x.artifact_hash,
        agentIds,
        bundle: (x.raw_bundle as Record<string, string> | null) ?? null,
      },
    ]
  })
}

export interface InstalledAgent {
  slug: string
  version: string
  versionId: string
  rawManifest: string
  artifactHash: string
}

/**
 * Active AGENT installs of a user, with the full manifest, for container-side
 * agents.yaml reconciliation.
 */
export async function listActiveInstalledAgents(
  userId: number,
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<InstalledAgent[]> {
  if (!isMarketplaceAgentsChannelEnabled()) return []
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
  return r.rows
    .filter((x) => !isPlatformPresetPaused(x.slug))
    .map((x) => ({
      slug: x.slug,
      version: x.version,
      versionId: x.version_id,
      rawManifest: x.raw_artifact,
      artifactHash: x.artifact_hash,
    }))
}

export async function listPlatformPresetAgents(
  slugs: readonly string[],
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<InstalledAgent[]> {
  if (slugs.length === 0 || !isMarketplaceAgentsChannelEnabled()) return []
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
  return r.rows
    .filter((x) => !isPlatformPresetPaused(x.slug))
    .map((x) => ({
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

export async function listRuntimeReadyAgentSets(
  userId: number,
  presetSlugs: readonly string[],
  runner: QueryRunner = getPool() as unknown as QueryRunner,
): Promise<{ installed: InstalledAgent[]; presets: InstalledAgent[]; denied: Set<string> }> {
  const installed = await listActiveInstalledAgents(userId, runner)
  const presets = await listPlatformPresetAgents(presetSlugs, runner)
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
