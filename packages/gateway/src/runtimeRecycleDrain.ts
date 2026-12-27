// Public compatibility for the standalone check and the two-phase coordinator.
export {
  type RuntimeRecycleDrainDeps,
  type RuntimeRecycleDrainDecision,
  attemptRuntimeRecycleDrain,
} from './contracts/recycleAttempt.js'
export {
  type RuntimeRecycleDrainMode,
  type RuntimeRecycleDrainAttemptOptions,
  RuntimeRecycleDrainCoordinator,
} from './contracts/recycleCoordinator.js'
