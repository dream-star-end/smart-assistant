import { boxClaudeRunner, type ModelAuthorityEngine } from '@openclaude/protocol/portable'

/** Session warm-up is not a turn. Only a route-pinned thread must wait for
 * the matching route before startup/reconnect can consult the rollout store.
 * Keep the choice exhaustive when the catalog adds an engine. */
type PreheatRoute = 'model-only' | 'pinned-thread'
const PREHEAT_ROUTES: Readonly<Partial<Record<string, PreheatRoute>>> = Object.freeze({
  ccb: 'model-only',
  codex: 'pinned-thread',
  grok: 'model-only',
  cursor: 'model-only',
  zcode: 'model-only',
  antigravity: 'model-only',
  pi: 'model-only',
} satisfies Record<ModelAuthorityEngine, PreheatRoute>)

/** A missing projection on a non-enforcing host retains the legacy fallback. */
export function preheatRequiresRoute(engine: string | undefined): boolean {
  return typeof engine === 'string' && PREHEAT_ROUTES[engine] === 'pinned-thread'
}

/** Remote-pool catalog ids always end in `-remote` (remoteBrainPool toRemotePoolModelId). */
export function isRemoteChatModel(model: string): boolean {
  return model.endsWith('-remote') || boxClaudeRunner(model) === 'interactive'
}
