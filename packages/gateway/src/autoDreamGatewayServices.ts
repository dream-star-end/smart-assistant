/**
 * Auto-Dream's gateway composition. Pin one optimizer client per service, but
 * resolve the gateway's inflight store lazily: it may not exist until boot.
 */
import { _runAutoDreamModel, _runAutoDreamOptimizerModel, _hydrateAutoDreamOptimizerProposals } from './autoDreamRunner.js'
import { memoryDecisionForEnv, runRuntimeHygieneGc, type RuntimeHygieneGcOptions } from '@openclaude/storage'
import { AutoDreamService, type AutoDreamDeps } from './autoDream.js'
import { AutoDreamOptimizerService, type AutoDreamOptimizerDeps } from './autoDreamOptimizer.js'
import { scheduleMediaBackfill } from './mediaBackfill.js'
import { AutoDreamOptimizerClient } from './autoDreamOptimizerClient.js'

/** Only the auto-dream composition owns model runners. Agent HTTP handlers cannot dispatch them. */
export const dreamOperations = Object.freeze({
  run: _runAutoDreamModel,
  optimize: _runAutoDreamOptimizerModel,
  hydrate: _hydrateAutoDreamOptimizerProposals,
})

export function createDreamService(ports: {
  runModel: AutoDreamDeps['runModel']
  inflightSurface: () => RuntimeHygieneGcOptions['inflightSurface']
  log: NonNullable<AutoDreamDeps['log']>
}): AutoDreamService {
  return new AutoDreamService({
    indexMedia: scheduleMediaBackfill,
    decideLearning: memoryDecisionForEnv() ?? undefined,
    runModel: ports.runModel,
    // The durable lastReport is available in memory settings. Background
    // learning must not create an inbox item or an unread notification.
    runRuntimeGc: (nowMs) =>
      runRuntimeHygieneGc({ nowMs, inflightSurface: ports.inflightSurface(), log: ports.log }),
    log: ports.log,
  })
}

type WithClient<T> = T extends (input: infer Input) => infer Result
  ? (input: Input, client: AutoDreamOptimizerClient) => Result
  : never

export function createDreamOptimizer(ports: {
  loadAuditDataset: AutoDreamOptimizerDeps['loadAuditDataset']
  runModel: WithClient<AutoDreamOptimizerDeps['runModel']>
  destroySession: (sessionKey: string) => Promise<void>
  hydrateProposals: AutoDreamOptimizerDeps['hydrateProposals']
  applyProposal: WithClient<AutoDreamOptimizerDeps['applyProposal']>
  log: NonNullable<AutoDreamOptimizerDeps['log']>
}): AutoDreamOptimizerService {
  const client = new AutoDreamOptimizerClient()
  return new AutoDreamOptimizerService({
    loadAuditDataset: ports.loadAuditDataset,
    runModel: (input) => ports.runModel(input, client),
    finishModelRun: (input) =>
      ports.destroySession(`auto-dream-optimizer:${input.runId}:reduce`).then(() => undefined),
    hydrateProposals: ports.hydrateProposals,
    reportPlatformFindings: (input) => client.reportFindings(input),
    applyProposal: (input) => ports.applyProposal(input, client),
    log: ports.log,
  })
}
