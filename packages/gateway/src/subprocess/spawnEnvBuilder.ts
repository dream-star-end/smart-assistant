// Compatibility names; the engine owns this part of process launch.
export {
  CCB_TRANSCRIPT_RETENTION_DAYS,
  buildCcbSessionSettings,
  isCcbAdvisorHermeticProfile,
  appendMaxTurnsCliArgs,
  buildRunnerHarnessCliArgs,
  resolveFinalizedProviderEnv,
  assembleRunnerSpawnOpts,
  buildCcbTurnStdinEnvUpdateVars,
} from '../engine/runner/spawnEnvBuilder.js'
