// Historical named imports. Delivery and presentation depend on the narrow
// terminal adapters directly, not on each other's implementation.
export { formatJobTerminalMarkdown, RESULT_REF_MAX } from './terminalMarkdown.js'
export { buildJobTerminalFromSnapshot, resultRefFromSnapshot } from './terminalSnapshot.js'
export {
  parseParentEngine, isHeartbeatSilentOutput, resultOkFromSnapshot, isJobTerminalFailure,
  injectPayloadFromJobTerminal, laneForCallback,
} from './contracts/callbackPolicy.js'
