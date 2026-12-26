// A gateway owns one user's CODEX_HOME. A new gateway has no warm processes
// to invalidate; neither the catalog nor any account data belongs in this token.
let generation = 0

export function getCodexNativeGeneration(): number {
  return generation
}

/** Mark existing local runners stale without interrupting work in progress. */
export function bumpCodexNativeGeneration(): void {
  generation++
}
