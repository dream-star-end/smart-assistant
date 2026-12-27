// Pure directory projection shared by the read-only HTTP resolver and the
// engine's launch owner. Only the launch owner creates private directories.
import { createHash } from 'node:crypto'
import { join } from 'node:path'

export function antigravityRootPath(override: string | undefined, fallback: string): string {
  return join(override?.trim() || fallback, 'antigravity-cli')
}

/** Per-OpenClaude-session persistent brain directory (OCV5-809). Isolates swarm
 *  rosters/boards and worker transcripts so session A cannot observe session B. */
export function antigravitySessionBrainDir(
  root: string,
  sessionKey: string,
): string {
  const digest = createHash('sha256').update(sessionKey).digest('hex').slice(0, 32)
  return join(root, 'session-brains', digest)
}
