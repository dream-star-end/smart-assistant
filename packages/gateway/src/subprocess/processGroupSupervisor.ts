// Compatibility names; the engine owns this part of process launch.
export {
  RUNNER_SHUTDOWN_GRACE_DEFAULT_MS,
  RUNNER_SHUTDOWN_FINAL_DRAIN_DEFAULT_MS,
  RUNNER_BACKOFF_BASE_MS,
  RUNNER_BACKOFF_MAX_MS,
  RUNNER_STABLE_UPTIME_MS,
  type RunnerExitInfo,
  type CrashBackoffTrackerState,
  _shutdownOriginFrames,
  _isExpectedOfficialClaudeAbortExit,
  _boxCcOneShotExitSkipsCrashLoop,
  assertCrashBackoffGateOpen,
  advanceCrashBackoffState,
  evaluateStderrDataChunk,
  classifySubprocessExitOutcome,
  drainProcessGroupWithBoundedSigkill,
} from '../engine/runner/processGroupSupervisor.js'
