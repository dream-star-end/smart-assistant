import type { IdentityCompatProfile, IdentityCompatProjection } from '@openclaude/protocol'
import { resolveConfigWithLegacy, type IdentityAgentAlias } from '../configRegistry/index.js'
import type { FlavorIdentity } from '../flavor/assertFlavor.js'
import type { loadMarketplaceRuntimeSnapshot } from '../marketplace/marketplaceDb.js'

/**
 * Sole registration authority for the inspected selfhost uid3 namespace.
 * Installation/readiness NEVER controls whether this registration exists.
 * Callers pass the result of boot assertFlavorIdentity, not a request/env hint.
 */
const SELFHOST_U3_BUTLER: Readonly<IdentityCompatProfile> = Object.freeze({
  profileId: 'selfhost-u3-butler-v1',
  legacyAgentId: 'butler',
  canonicalAgentId: 'personal-butler',
  localPersonaPath: 'agents/butler/CLAUDE.md',
  localSkillStorageId: 'butler',
})

/**
 * Data-driven (`identity_agent_aliases_json`, filtered by authenticated uid). Legacy fallback when
 * nothing is configured: the selfhost uid3 butler registration.
 */
export function registeredIdentityCompatProfiles(
  identity: FlavorIdentity | undefined,
  authenticatedUid: bigint | number,
  env?: NodeJS.ProcessEnv,
): readonly IdentityCompatProfile[] {
  const uid = BigInt(authenticatedUid).toString()
  const aliases = resolveConfigWithLegacy<readonly IdentityAgentAlias[]>(
    'identity_agent_aliases_json',
    () => (identity?.status === 'ok' && identity.flavor === 'selfhost' && uid === '3'
      ? [{ uid: '3', ...SELFHOST_U3_BUTLER }] : undefined),
    env ? { env } : undefined,
  )
  return aliases.filter((a) => a.uid === uid).map(({ uid: _uid, ...profile }) => ({ ...profile }))
}

export type MarketplaceRuntimeSnapshot = Awaited<ReturnType<typeof loadMarketplaceRuntimeSnapshot>>

/** A positive ready-membership check in the caller's same read-only PG snapshot. */
export function projectIdentityCompat(
  authenticatedUid: bigint | number,
  profiles: readonly IdentityCompatProfile[],
  snapshot: MarketplaceRuntimeSnapshot,
): IdentityCompatProjection {
  const ready = new Set([...snapshot.agentSets.presets, ...snapshot.agentSets.installed].map((agent) => agent.slug))
  return {
    schema: 1,
    userId: authenticatedUid.toString(),
    profiles: profiles.map((profile) => ({
      profile,
      readiness: ready.has(profile.canonicalAgentId) ? 'ready' : 'unavailable',
    })),
  }
}
