/**
 * L2 leaf hook for checking whether a session is registered as an assistant
 * orchestrator without importing L3 `promptSlots.ts` (`R2-upward`).
 */
export type AssistantOrchestratorChecker = (sessionKey: string | undefined) => boolean

let activeAssistantOrchestratorChecker: AssistantOrchestratorChecker | null = null

export function registerAssistantOrchestratorChecker(
  fn: AssistantOrchestratorChecker | null,
): void {
  activeAssistantOrchestratorChecker = fn
}

export function isRegisteredAssistantOrchestrator(sessionKey: string | undefined): boolean {
  if (!sessionKey || !activeAssistantOrchestratorChecker) return false
  try {
    return activeAssistantOrchestratorChecker(sessionKey) === true
  } catch {
    return false
  }
}
