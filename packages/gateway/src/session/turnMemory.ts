/**
 * Standalone SessionManager must be able to start tracking and persist delivery
 * receipts before the full gateway has installed its event observers.
 */
import { MemoryDir, type MemoryTurnPolicyDecision, beginMemoryTurnObservation, memoryDecisionAvailable, paths, recordMemoryUsageEvent } from '@openclaude/storage'
import { implicitMemoryTask } from '../engine/semanticIndex.js'
import { isRegisteredAssistantOrchestrator } from '../engine/assistantOrchestratorHook.js'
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

export function shouldEnableImplicitMemoryRecall(input: {
  continuity: boolean
  channel: string
  userId?: string | null
  parentSessionKey?: string | null
  sessionKey: string
  turnUserText: string
  memoryTurnPolicy: MemoryTurnPolicyDecision
  decisionAvailable?: boolean
}): boolean {
  return (
    !input.continuity &&
    input.channel === 'webchat' &&
    Boolean(input.userId) &&
    !input.parentSessionKey &&
    implicitMemoryTask(input.turnUserText, input.memoryTurnPolicy) &&
    !isRegisteredAssistantOrchestrator(input.sessionKey) &&
    (input.decisionAvailable ?? memoryDecisionAvailable())
  )
}
