/** Master grants are short-lived, per search. Never send a query, a snippet,
 * a user id, or even a locally-derived document hash to the authority. */
import { ASSISTANT_SESSIONS_INTERNAL_PATH } from '@openclaude/protocol'
import type { sessionRecallScope } from '@openclaude/storage'
import { readContainerToken, semanticMasterBase } from './memoryRuntimeSettings.js'
import { postSemanticBatch } from './transport/memoryHttp.js'
import type { SearchBudget } from './searchBudget.js'

type Prove = Parameters<ReturnType<typeof sessionRecallScope>['masterWindow']>[2]
type Proof = NonNullable<Awaited<ReturnType<Prove>>>
type ObjectValue = Record<string, unknown>

function object(value: unknown): value is ObjectValue {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256
}

function parse(data: unknown, owner: string, project: string, peers: string[]): Proof | undefined {
  if (!object(data) || data.ok !== true || data.owner !== owner || !identifier(data.originRevision)) return
  if (data.projectId !== null && !identifier(data.projectId)) return
  if (project && data.projectId === null) return
  if (!Array.isArray(data.grants) || data.grants.length > peers.length) return
  const expected = new Set(peers)
  const grants: Proof['grants'] = new Map()
  for (const row of data.grants) {
    if (!object(row) || !identifier(row.sessionId) || !expected.delete(row.sessionId) || !identifier(row.revision)) return
    if (!Array.isArray(row.userHashes) || row.userHashes.length > 12 ||
      !row.userHashes.every(hash => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash))) return
    grants.set(row.sessionId, { revision: row.revision, userHashes: new Set(row.userHashes) })
  }
  return { projectId: data.projectId, originRevision: data.originRevision, grants }
}

export function masterProofReader(
  env: Readonly<NodeJS.ProcessEnv> | undefined, budget: SearchBudget, agentId: string,
  owner: string, project: string, current: () => Promise<boolean>,
): Prove {
  const base = semanticMasterBase(env)?.trim().replace(/\/+$/, '')
  return async (originId, peers) => {
    if (!base || !owner || peers.length > 96 || !await current()) return
    try {
      // Use the caller's complete environment; do not borrow a daemon token.
      const token = readContainerToken(env)
      if (!token) return
      const body = JSON.stringify({ action: 'memory_proof', originId, agentId, project, peers })
      const res = await budget.run(signal =>
        postSemanticBatch(base + ASSISTANT_SESSIONS_INTERNAL_PATH, token, body, 800, signal))
      if (res.statusCode !== 200 || !await current()) return
      return parse(JSON.parse(res.body), owner, project, peers)
    } catch {
      // Missing route during rolling updates, invalid proof, timeout: no new hits.
      return
    }
  }
}
