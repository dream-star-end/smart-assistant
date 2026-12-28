/**
 * Built-in factories, then the remote wrapper which consumes those factories.
 * No SessionManager import: the session supplies its own persistence and Pi
 * projection. All adapters see the same catalog rejection and prompt sources.
 */
import './engine/ccbFactory.js'
import './engine/codexAdapter.js'
import './engine/grokAdapter.js'
import './engine/zcodeAdapter.js'
import './engine/antigravityAdapter.js'
import './remotePool/registerRemoteDriver.js'
import { buildPromptContext, readProjectPromptSlots } from './promptSlots.js'
import { residentTurnServices } from './residentTurnServices.js'
import { resolveExecutionModel } from './localExecution.js'
import { classifyRunError } from './execEnv/errorClassify.js'
import type { PiSessionServices } from './engine/piAdapter.js'

export function assembleSessionRunners(
  session: Pick<PiSessionServices, 'persistRunContextSnapshot' | 'projectPiPlatform'>,
) {
  const pi: PiSessionServices = {
    ...session,
    buildPromptContext,
    classifyError: detail => classifyRunError(detail).code,
  }
  return Object.freeze({
    pi: Object.freeze(pi),
    residentTurnServices,
    resolveExecutionModel,
    readProjectPromptSlots,
  })
}
