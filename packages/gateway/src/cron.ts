/**
 * Cron — thin backward-compatible facade for the `gateway-cron` subsystem.
 *
 * Re-exports 100% of the public API previously housed in the 3,326-line monolith:
 *   - `cronTypes.ts`     — pure types, constants, error class, delivery id & helpers
 *   - `cronExpr.ts`      — crontab matcher/validator, bounded catch-up, quotas & wake-index
 *   - `cronStore.ts`     — cron.yaml, last-run/retry/run-history JSON (via `@openclaude/kernel`), occurrences & tapes
 *   - `cronDelivery.ts`  — sideband delivery adapter, `[SILENT]`/`HEARTBEAT_OK` filter, project preflight & retry
 *   - `cronRecovery.ts`  — occurrence recovery, tape replay safety, retry planning, delegate heartbeat & epoch state
 *   - `cronJobRunner.ts` — origin-session / isolated job execution & scheduled durability hooks
 *   - `cronScheduler.ts` — `CronScheduler` main loop, trigger execution & runtime CRUD
 */

export type { CronDeliverValue } from './cronChannels.js'

export {
  CRON_MAX_ATTEMPTS,
  CronExecutionRejectedError,
  DEFAULT_CRON_LABEL_MAX_CHARS,
  HEARTBEAT_OK_SILENT_MAX_CHARS,
  catalogRejectOutcome,
  cronDeliveryId,
  deriveDefaultCronLabel,
  isUserInitiatedCronJob,
  type CronDelegateHeartbeat,
  type CronDeliveryContext,
  type CronFile,
  type CronJob,
  type CronRetryEntry,
  type CronRunOutcome,
  type CronRunRecord,
  type CronRunStatus,
  type CronRunTrigger,
} from './cronTypes.js'

export {
  computeNextRun,
  countMinuteHitsPerHour,
  cronMatches,
  deriveCronIndexPayload,
  frequencyQuotaError,
  getCatchupMinutes,
  getMaxJobs,
  getMaxPerHour,
  resolveCronOccurrence,
  resolveDueMinute,
  validateCronSchedule,
} from './cronExpr.js'

export {
  classifySilentCronOutput,
  deliverCronViaAdapter,
  deliveryFailureOutcome,
} from './cronDelivery.js'

export { ensureCronFile, isUntouchedDefaultCronJob } from './cronStore.js'

export {
  backfillCronOccurrenceDelegateJobs,
  classifyCronOccurrenceRecovery,
  cronExecutionTapeIsReplaySafe,
  planCronRetry,
  startCronDelegateHeartbeat,
} from './cronRecovery.js'

export { CronScheduler } from './cronScheduler.js'
