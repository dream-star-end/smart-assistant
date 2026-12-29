/**
 * Standalone SessionManager must be able to start tracking and persist delivery
 * receipts before the full gateway has installed its event observers.
 */
import { MemoryDir, beginMemoryTurnObservation, paths, recordMemoryUsageEvent } from '@openclaude/storage'
import { ignoresMemory } from '../engine/memoryPromptPolicy.js'
import type { MemoryControlsPort } from '../contracts/featurePorts.js'
import { resolveOptionalGatewayPort } from '../gatewayTypes.js'
import { bindTurnMemoryJournal } from '../turnMemoryJournal.js'

const journal = bindTurnMemoryJournal({
  memoryDir: agentId => new MemoryDir(agentId).dirPath(),
  profilePath: () => paths.sharedUserMd,
  ignoresMemory, beginMemoryTurnObservation, recordMemoryUsageEvent,
})

export const beginMemoryTurnTracking = journal.beginMemoryTurnTracking

export function recordProvidedMemoryHints(
  sessionKey: string, agentId: string, turnIndex: number, resultCount: number,
): Promise<void> {
  const recorder = resolveOptionalGatewayPort<MemoryControlsPort>('memoryControls') ?? journal
  return recorder.recordProvidedMemoryHints(sessionKey, agentId, turnIndex, resultCount)
}
