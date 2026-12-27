/**
 * The original CCB lane is encoded by absence, not by a literal engine
 * on the wire. Unknown engines must not silently enter that default lane.
 */
export function remotePoolLane(engine: string): { engine?: 'codex' | 'antigravity' } | null {
  if (engine === 'ccb') return {}
  if (engine === 'codex' || engine === 'antigravity') return { engine }
  return null
}
