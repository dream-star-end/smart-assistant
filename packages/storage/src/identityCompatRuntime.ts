/** Per-admission authenticated identity authority. Never a display/sync cache. */
import { createHash } from 'node:crypto'
import { parseTurnPromptProof, type TurnPromptProof } from '@openclaude/protocol'
import { IdentityCompatError, parseIdentityCompatProjection, resolveIdentityCompat, assertIdentityCompatReady, type IdentityCompatProjection } from '@openclaude/protocol'
import { readAgentsConfig, type AgentDef, type AgentsConfig } from './config.js'
import { resolveIdentityCompatAssets, type IdentityCompatAssets } from './identityCompatAssets.js'
import { bindIdentityProjection, identityCompatUserId } from './marketplaceSettings.js'

export interface IdentityCompatRuntimeContext { assets?: IdentityCompatAssets; fingerprint?: string }

export async function fetchIdentityCompatProjection(turn?: {
  sessionId: string
  surface: 'webchat' | 'taskboard' | 'other'
  receive: (proof: TurnPromptProof) => void
}): Promise<IdentityCompatProjection | undefined> {
  const identity = bindIdentityProjection()
  if (!identity) return undefined
  try {
    const scope = turn && turn.surface + ':' + createHash('sha256').update(turn.sessionId).digest('hex')
    const response = await identity.read(scope)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const body = await response.json() as { identityCompat?: unknown; turnPromptProof?: unknown }
    const projection = parseIdentityCompatProjection(body.identityCompat, identity.uid)
    if (turn && scope) {
      const proof = parseTurnPromptProof(body.turnPromptProof, scope)
      if (proof) turn.receive(proof)
    }
    return projection
  } catch (error) {
    if (error instanceof IdentityCompatError) throw error
    throw new IdentityCompatError('COMPAT_AUTHORITY_UNAVAILABLE', 'identity compatibility authority unavailable')
  }
}

export async function resolveRuntimeExecutionAgent(
  requested: AgentDef,
  cfg?: AgentsConfig,
  projection?: IdentityCompatProjection,
): Promise<{ agent: AgentDef; context: IdentityCompatRuntimeContext }> {
  const authority = projection ?? await fetchIdentityCompatProjection()
  if (!authority) return { agent: requested, context: {} }
  const resolution = resolveIdentityCompat(requested.id, authority)
  assertIdentityCompatReady(resolution)
  if (!resolution.profile) return { agent: requested, context: {} }
  const config = cfg ?? await readAgentsConfig()
  const canonical = config.agents.find((agent) => agent.id === resolution.executionAgentId)
  if (!canonical || canonical.source !== 'marketplace') throw new IdentityCompatError('COMPAT_CONFIG_CONFLICT', 'registered canonical agent missing from local projection')
  const assets = await resolveIdentityCompatAssets({ profile: resolution.profile })
  const soul = assets.buildSoul()
  return {
    // Preserve a caller's already-capped execution overrides ONLY when it already
    // resolved the canonical definition. Legacy fields are not execution authority.
    agent: requested.id === canonical.id && Array.isArray(requested.toolsets)
      ? { ...canonical, toolsets: requested.toolsets, permissionMode: assets.effectivePermissionMode }
      : { ...canonical, permissionMode: assets.effectivePermissionMode },
    context: { assets, fingerprint: `${JSON.stringify(resolution.profile)}:${soul.canonicalPersonaSha256}:${soul.localManualSha256}` },
  }
}

/** Explicit empty value clears inherited/stale derived context on every engine. */
export function identityCompatEnvironment(context?: IdentityCompatRuntimeContext): Record<string, string> {
  const profile = context?.assets ? JSON.stringify(context.assets.profile) : ''
  const uid = context?.assets ? identityCompatUserId() : undefined
  return { OC_IDENTITY_COMPAT_PROFILE: profile, ...(uid ? { OC_USER_ID: uid } : {}) }
}
