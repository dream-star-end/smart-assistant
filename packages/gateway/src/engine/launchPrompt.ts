import type { EngineCwdDecision } from '../engineCwd.js'
import type { bindLaunchPrompt, memoryInstructionsFingerprint, PromptSlotContext } from '../promptSlots.js'
import type { EngineCreateOpts } from './registry.js'
import { buildResumedEnvelopeInputsKey } from './resumedEnvelopeDedup.js'

export interface PromptRuntime {
  select(input: PromptSlotContext, selection?: CodexSelection): Promise<BoundLaunch>
  resolveHostBin(): string | null
  memoryInstructionsFingerprint: typeof memoryInstructionsFingerprint
}

type NativeLaunch = {
  opts: Pick<EngineCreateOpts,
    | 'agentId' | 'sessionKey' | 'persona' | 'identityCompat' | 'skillEvalExclude'
    | 'skillEvalDraft' | 'sessionId' | 'projectId' | 'runContext' | 'skillEvalMode'
  >
  model: string | undefined
  availableMcpTools: string[]
  repoSnapshot?: PromptSlotContext['repoSnapshot']
  promptPolicy?: PromptSlotContext['promptPolicy']
  engine: 'grok' | 'zcode' | 'antigravity'
}

type ResumedLaunch = NativeLaunch & {
  engine: 'grok' | 'zcode'
  cwdDecision: Pick<EngineCwdDecision, 'cwd' | 'source' | 'sessionRepoOverlay'>
  preamble: string
  readOnly?: boolean
}

type CodexSelection = NonNullable<Parameters<typeof bindLaunchPrompt>[1]>
type CodexLaunch = CodexSelection & { availableMcpTools: string[] }
type DeferredIndex = Required<Pick<PromptSlotContext, 'deferCollaborators' | 'deferSkills'>>
type BoundLaunch = ReturnType<typeof bindLaunchPrompt>

export interface LaunchPrompts {
  memoryFingerprint: PromptRuntime['memoryInstructionsFingerprint']
  resolveHostBin: PromptRuntime['resolveHostBin']
  native: (args: NativeLaunch) => Promise<BoundLaunch>
  resumed: (args: ResumedLaunch) => Promise<{
    persistRunContextSnapshot: () => ReturnType<BoundLaunch['persistRunContextSnapshot']>
    envelope: () => { prefix: string; inputsKey: string; platformBytes: number }
  }>
  codex: (selection: CodexLaunch, index: DeferredIndex) => Promise<BoundLaunch & { instructionsContent: string }>
}

/** One launch policy for the standalone and registered adapters. The runner
 * supplies the actual prompt builder, snapshot writer and memory invalidation
 * source. Only the selected projection may be persisted or hashed for reuse. */
export function createLaunchPrompts(runtime: PromptRuntime): LaunchPrompts {
  function native({ opts, model, availableMcpTools, repoSnapshot, engine, promptPolicy }: NativeLaunch) {
    return runtime.select({
      agentId: opts.agentId,
      sessionKey: opts.sessionKey,
      persona: opts.persona,
      identityCompat: opts.identityCompat?.assets,
      provider: engine,
      ...(engine === 'antigravity' && promptPolicy ? { promptPolicy } : {}),
      model,
      ...(engine === 'zcode' ? {} : { repoSnapshot: repoSnapshot ?? undefined }),
      availableMcpTools,
      skillEvalExclude: opts.skillEvalExclude,
      skillEvalDraft: opts.skillEvalDraft,
      sessionId: typeof opts.sessionId === 'string' ? opts.sessionId : undefined,
      projectId: opts.projectId,
    })
  }

  async function resumed(args: ResumedLaunch) {
    const { opts, cwdDecision, engine } = args
    const { platform, persistRunContextSnapshot } = await native(args)
    const location = {
      cwd: cwdDecision.cwd,
      cwdSource: cwdDecision.source,
      sessionRepoOverlay: cwdDecision.sessionRepoOverlay,
    }
    // The adapter owns the pre-spawn commit point. Memory invalidations may
    // race the write, so only derive the reuse key after that promise settles.
    return {
      persistRunContextSnapshot: () => persistRunContextSnapshot({ descriptor: opts.runContext, ...location }),
      envelope() {
        const prefix = platform.content || ''
        const platformBytes = Buffer.byteLength(prefix, 'utf8')
        const inputsKey = buildResumedEnvelopeInputsKey({
          engine,
          preamble: args.preamble,
          agentId: opts.agentId,
          projectId: opts.projectId,
          sessionId: typeof opts.sessionId === 'string' ? opts.sessionId : undefined,
          ...location,
          availableMcpTools: args.availableMcpTools,
          identityCompatFingerprint: opts.identityCompat?.fingerprint,
          repoSnapshot: args.repoSnapshot,
          skillEvalMode: opts.skillEvalMode,
          skillEvalExclude: opts.skillEvalExclude,
          skillEvalDraft: opts.skillEvalDraft,
          intelligentUi: platform.intelligentUi,
          promptPolicyFingerprint: platform.promptPolicyFingerprint,
          frozenProjectContext: platform.frozenProjectContext,
          readOnly: args.readOnly,
          applied: platform.applied,
          memoryInstructionsFingerprint: runtime.memoryInstructionsFingerprint(opts.agentId, opts.sessionKey),
        })
        return { prefix, platformBytes, inputsKey }
      },
    }
  }

  async function codex(selection: CodexLaunch, index: DeferredIndex) {
    const { ctx, cacheLayout, progressive, availableMcpTools } = selection
    // Keep private launch options (especially gateway credentials) out of
    // the serializable slot input. The deferred index is never enabled for
    // a non-progressive turn, even if callbacks were supplied.
    const bound = await runtime.select({
      ...(progressive ? { cacheLayout, deferCollaborators: index.deferCollaborators, deferSkills: index.deferSkills } : {}),
      promptPolicy: ctx.promptPolicy,
      agentId: ctx.agentId,
      ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
      persona: ctx.persona,
      identityCompat: ctx.identityCompat?.assets,
      provider: ctx.provider,
      model: ctx.model,
      effortLevel: ctx.effortLevel,
      repoSnapshot: ctx.repoSnapshot ?? undefined,
      availableMcpTools,
      sessionId: ctx.sessionId,
      projectId: ctx.projectId,
      frozenProjectContext: ctx.frozenProjectContext,
    }, selection)
    return { ...bound, instructionsContent: bound.preamble + bound.platform.content }
  }

  return {
    native,
    resumed,
    codex,
    memoryFingerprint: runtime.memoryInstructionsFingerprint,
    resolveHostBin: runtime.resolveHostBin,
  }
}
