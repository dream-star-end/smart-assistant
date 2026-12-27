import { engineWireRoute } from '../providers/engineRouting.js'
import { boxClaudeRunner, type SessionWorkspaceMode } from '@openclaude/protocol'
import type { DraftPreparationHint } from '../agent-sandbox/draftPreparation.js'
import type { EnginePreheatPreparation, EnginePreheatRequest } from './enginePreheatClient.js'

export function makeEnginePreheatPreparation(deps: {
  resolveAllowedModel: (uid: bigint, model: string) => Promise<{ canonicalModel: string; engine: string } | null>
  listGroups: (model: string) => Promise<Array<{ id: bigint; kind: string }>>
  hasOfficial: (groupId: bigint) => Promise<boolean>
  /** Master composition supplies its own project store; never infer unbound on missing storage. */
  loadProjectBinding: (sessionId: string) => Promise<{ userId: string; boardProjectId: string | null } | null>
  preheatRemotePool?: (input: {
    uid: string
    sessionKey: string
    canonicalModelId: string
  }) => Promise<unknown>
}): (uid: bigint, args: EnginePreheatRequest) => Promise<EnginePreheatPreparation | null> {
  return async (uid, args) => {
    if (!args.modelId) return null
    try {
      const model = await deps.resolveAllowedModel(uid, args.modelId)
      if (!model) return null
      const isRemote =
        model.canonicalModel.endsWith('-remote') ||
        boxClaudeRunner(model.canonicalModel) === 'interactive'
      if (isRemote) {
        if (args.codexOnly) return null
        if (deps.preheatRemotePool && args.sessionId) {
          const sessionKey = `agent:${args.agentId || 'main'}:webchat:dm:${args.sessionId}`
          void deps.preheatRemotePool({
            uid: uid.toString(),
            sessionKey,
            canonicalModelId: model.canonicalModel,
          }).catch(() => {})
        }
        return { modelId: model.canonicalModel }
      }
      if (engineWireRoute(model.engine).protocol !== 'codex-relay') {
        return args.codexOnly ? null : { modelId: model.canonicalModel }
      }
      for (const group of await deps.listGroups(model.canonicalModel)) {
        // Never skip a preferred API group or mint a route token for speculation.
        if (group.kind !== 'official_oauth') return null
        if (await deps.hasOfficial(group.id)) {
          // A cold preheat has no project cwd or turn snapshot. Admission must
          // replace it for a bound board, wasting a spawn and blocking on teardown.
          // Skip speculation only; never forward a guessed project or relax admission.
          const bind = await deps.loadProjectBinding(args.sessionId)
          if (bind && (bind.userId !== 'c:' + uid.toString() || bind.boardProjectId)) return null
          return { modelId: model.canonicalModel, codexRouteHint: { kind: 'official_oauth' } }
        }
      }
    } catch { /* An uncertain authorization/route never starts speculative work. */ }
    return null
  }
}


/** Workspace policy is server-owned; no row is inserted for speculation. */
export function makeDraftEnginePreparation(deps: {
  loadWorkspaceMode: (uid: bigint, sessionId: string) => Promise<SessionWorkspaceMode | null>
  preheat: (args: EnginePreheatRequest) => Promise<void>
}): (uid: bigint, hint: DraftPreparationHint, isCurrent: () => boolean) => Promise<void> {
  return async (uid, hint, isCurrent) => {
    if (!isCurrent()) return
    const mode = await deps.loadWorkspaceMode(uid, hint.sessionId)
    if (!isCurrent()) return
    await deps.preheat({
      userId: 'c:'.concat(uid.toString()), sessionId: hint.sessionId,
      agentId: hint.agentId, modelId: hint.modelId, effortLevel: hint.effortLevel,
      // Same new-row contract as migration 0198. Existing owned rows retain their policy.
      workspaceMode: mode ?? 'isolated_v1', isCurrent,
    })
  }
}
