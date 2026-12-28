/**
 * Native engines and the MCP fallback must not advertise competing tools.
 * Inputs are the connection's already-normalized engine and delegation data.
 * These discovery decisions never replace the separate CallTool checks.
 */
/** True only for the already-normalized engine id `antigravity`. */
export function isLocalCliToolEnabled(engineId: string): boolean {
  return engineId === 'antigravity'
}

// Both question tools use the same engine bridge. Discovery, delegation
// depth and ask_user's explicit escape flag remain separate checks.
export function usesCursorQuestionBridge(engineId: string): boolean {
  return engineId === 'cursor'
}

export function shouldListPresentOptions(engineId: string, delegationDepth: number): boolean {
  return usesCursorQuestionBridge(engineId) && delegationDepth <= 0
}

export function shouldListAskUser(engineId: string, delegationDepth: number, allowEscape: boolean): boolean {
  // Keep the original "> 0" guard: malformed legacy depth is not normalized here.
  return !(delegationDepth > 0) && usesCursorQuestionBridge(engineId) && allowEscape
}

/** Archival reads and writes use the same disclosure policy. The lexical
 * fallback is independent of this decision. Never scan another backend's input. */
export function allowsArchivalEmbedding(
  providerId: string, text: string, canDisclose: (text: string) => boolean,
): boolean {
  return providerId !== 'gemini' || canDisclose(text)
}
