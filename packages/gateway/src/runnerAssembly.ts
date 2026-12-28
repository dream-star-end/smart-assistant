/**
 * Built-in factories, then the remote wrapper which consumes those factories.
 * No SessionManager import: the session supplies its own persistence and Pi
 * projection. All adapters see the same catalog rejection and prompt sources.
 */
import { bindPiSessionServices } from './engine/builtins.js'
import './remotePool/registerRemoteDriver.js'
import { buildPromptContext, readProjectPromptSlots } from './promptSlots.js'
import { residentTurnServices } from './residentTurnServices.js'
import { resolveExecutionModel } from './localExecution.js'
import type { PiSessionServices } from './engine/piAdapter.js'

export function assembleSessionRunners(
  session: Pick<PiSessionServices, 'persistRunContextSnapshot' | 'projectPiPlatform'>,
) {
  return Object.freeze({
    pi: bindPiSessionServices(session, buildPromptContext),
    residentTurnServices,
    resolveExecutionModel,
    readProjectPromptSlots,
  })
}
