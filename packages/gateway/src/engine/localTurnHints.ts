import { AstraTurnRecall } from './astraTurnRecall.js'
import type { EngineAdapter, TurnParams } from './engineAdapter.js'
import type { EngineCreateOpts } from './registry.js'
import { isRegisteredAssistantOrchestrator } from './assistantOrchestratorHook.js'

/** These adapters already have their own skill and team catalogs. Never
 * serialize the dynamic suffix into the static platform cache or user tape. */
export class LocalTurnHints {
  private readonly recall = new AstraTurnRecall()

  bind(opts: EngineCreateOpts, ...args: Parameters<NonNullable<EngineAdapter['bindTurnRecall']>>) {
    const [, allowed, , delivery] = args
    if (!delivery?.narrow || !allowed || !delivery.current() || opts.hermeticNoTools ||
        opts.executionBackend || opts.executionTarget?.kind === 'remote' || opts.delegationDepth ||
        opts.skillEvalMode || opts.projectId || opts.agentId === 'advisor' ||
        opts.agentId.startsWith('stage-') || isRegisteredAssistantOrchestrator(opts.sessionKey)) return
    return this.recall.bind(...args)
  }

  append(input: string, params: Pick<TurnParams, 'readOnly' | 'consultTurn'>,
    fits?: (suffix: string) => boolean): string {
    if (params.readOnly || params.consultTurn) return input
    return this.recall.append(input, { skills: [], directory: '' }, fits)
  }
}
