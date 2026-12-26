// Resolve a trusted coordinator binding without importing the worker scheduler.
// No filesystem discovery or root defaults here: the owner supplies the root.
import { join } from 'node:path'
import { sha256Hex } from '@openclaude/kernel'
import type { RemoteSwarmLocation } from '../remoteSwarmLocks.js'
import type { RemoteSwarmRuntime } from '../remoteSwarmRuntime.js'

/** Process-local registry mapping coordinator session keys to their active RemoteSwarmRuntime. */
export const activeRuntimeBySession = new Map<string, RemoteSwarmRuntime>()

let defaultRuntimeFactory: (() => RemoteSwarmRuntime) | null = null

export function setDefaultRemoteSwarmRuntimeFactory(
  factory: (() => RemoteSwarmRuntime) | null,
): void {
  defaultRuntimeFactory = factory
}

export function resolveDefaultRemoteSwarmRuntime(): RemoteSwarmRuntime | null {
  return defaultRuntimeFactory ? defaultRuntimeFactory() : null
}

export function lookupRemoteSwarmRuntimeForSession(
  sessionKey: string,
): RemoteSwarmRuntime | undefined {
  return activeRuntimeBySession.get(sessionKey.trim())
}

export function deterministicSwarmUuid(seed: string): string {
  const hex = sha256Hex(`remote-swarm-v1:${seed}`)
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
  rootBase: string,
): RemoteSwarmLocation {
  const slot = `s-${sha256Hex(sessionKey.trim()).slice(0, 16)}`
  const brainDir = join(rootBase, 'remote-swarm', slot, 'brain')
  const swarmId = deterministicSwarmUuid(sessionKey.trim())
  const swarmDir = join(brainDir, swarmId, '.system_generated', 'swarm')
  return { brainDir, swarmId, swarmDir }
}
