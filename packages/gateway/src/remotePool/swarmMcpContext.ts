import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { antigravityRoot } from '../engine/antigravityPlatform.js'
import type { RemoteSwarmMcpContext } from '../remoteSwarm/types.js'
import type { RemoteSwarmLocation } from '../remoteSwarmLocks.js'
import type { RemoteSwarmRuntime } from '../remoteSwarmRuntime.js'

/** Process-local registry binding active coordinator & worker sessions to their
 *  HMAC-signed RemoteSwarm caller tokens for MCP subprocess env injection. */
export const activeMcpContexts = new Map<string, RemoteSwarmMcpContext>()

/** Process-local registry mapping coordinator session keys to their active RemoteSwarmRuntime. */
export const activeRuntimeBySession = new Map<string, RemoteSwarmRuntime>()

export function lookupRemoteSwarmMcpContext(sessionKey: string): RemoteSwarmMcpContext | undefined {
  return activeMcpContexts.get(sessionKey.trim())
}

export function lookupRemoteSwarmRuntimeForSession(
  sessionKey: string,
): RemoteSwarmRuntime | undefined {
  return activeRuntimeBySession.get(sessionKey.trim())
}

export function deterministicSwarmUuid(seed: string): string {
  const hex = createHash('sha256').update(`remote-swarm-v1:${seed}`, 'utf8').digest('hex')
  const p1 = hex.slice(0, 8)
  const p2 = hex.slice(8, 12)
  const p3 = `4${hex.slice(13, 16)}`
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0')
  const p4 = `${variant}${hex.slice(18, 20)}`
  const p5 = hex.slice(20, 32)
  return `${p1}-${p2}-${p3}-${p4}-${p5}`
}

export function remoteSwarmLocationForSession(
  sessionKey: string,
  rootBase: string = antigravityRoot(),
): RemoteSwarmLocation {
  const slot = `s-${createHash('sha256').update(sessionKey.trim(), 'utf8').digest('hex').slice(0, 16)}`
  const brainDir = join(rootBase, 'remote-swarm', slot, 'brain')
  const swarmId = deterministicSwarmUuid(sessionKey.trim())
  const swarmDir = join(brainDir, swarmId, '.system_generated', 'swarm')
  return { brainDir, swarmId, swarmDir }
}
