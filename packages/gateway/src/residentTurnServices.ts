/**
 * Resident effects belong to the session host, never to a reloadable turn.
 * Neither frozen prompt cleanup nor observations may read a new generation's
 * configuration halfway through a submit. Pass the hot build-mode helpers
 * into beginSubmitInputs on each call, as before.
 */
import { beginSubmitInputs, readRunnerPromptRevision, submitInputCleanup } from './executionInputs.js'
import { bindAttemptObservations } from './executionObservations.js'
import { retireRunnerPrompt } from './promptPrivacyRuntime.js'

export const residentTurnServices = Object.freeze({
  beginSubmitInputs,
  readRunnerPromptRevision,
  submitInputCleanup,
  bindAttemptObservations,
  retireRunnerPrompt,
})
