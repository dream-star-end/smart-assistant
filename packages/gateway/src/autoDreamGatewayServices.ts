/**
 * Auto-Dream's gateway composition. Pin one optimizer client per service, but
 * resolve the gateway's inflight store lazily: it may not exist until boot.
 */
import { runRuntimeHygieneGc, type RuntimeHygieneGcOptions } from '@openclaude/storage'
import { AutoDreamService, formatAutoDreamReceipt, type AutoDreamDeps } from './autoDream.js'
import { AutoDreamOptimizerService, type AutoDreamOptimizerDeps } from './autoDreamOptimizer.js'
import { AutoDreamOptimizerClient } from './autoDreamOptimizerClient.js'
import { postInboxMessage } from './v3InboxPost.js'

export function createDreamService(ports: {
  runModel: AutoDreamDeps['runModel']
  inflightSurface: () => RuntimeHygieneGcOptions['inflightSurface']
  log: NonNullable<AutoDreamDeps['log']>
}): AutoDreamService {
  return new AutoDreamService({
    runModel: ports.runModel,
    notifyResult: (report) =>
      postInboxMessage({
        ...formatAutoDreamReceipt(report),
        category: 'automation',
        threadKey: 'auto-dream',
      }),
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
