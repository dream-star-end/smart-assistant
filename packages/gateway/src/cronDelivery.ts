/**
 * Cron sideband delivery adapter helpers, `[SILENT]` / `HEARTBEAT_OK` output
 * suppression, delivery failure classification, archived delivery retry,
 * completed output delivery, engine-error pause handling, and project fail-closed preflight.
 *
 * Dependency direction: imports only `cronTypes.ts`, `cronStore.ts`, `cronProject.ts`, and `logger.ts`.
 */

import { basename } from 'node:path'
import {
  formatCronProjectFailClosedNotice,
  normalizeCronProject,
  resolveCronFireProject,
  type CronProjectPorts,
  type CronProjectResolution,
} from './cronProject.js'
import {
  disableCronJobInFile,
  readArchivedCronOutput,
  readOccurrence,
  settleOccurrence,
} from './cronStore.js'
import {
  CREDIT_FAIL_PAUSE_THRESHOLD,
  HEARTBEAT_OK_SILENT_MAX_CHARS,
  cronDeliveryId,
  humanizeCronErrorCode,
  isUserInitiatedCronJob,
  stableCronErrorClass,
  summarizeCronOutput,
  type CronDeliveryContext,
  type CronJob,
  type CronRetryEntry,
  type CronRunCapture,
  type CronRunDurabilityHooks,
  type CronRunOutcome,
} from './cronTypes.js'
import { createLogger } from './logger.js'

const logger = createLogger({ module: 'cron' })

export { cronDeliveryId, formatCronProjectFailClosedNotice }

export type CronDeliverFn = (
  text: string,
  job: CronJob,
  delivery?: CronDeliveryContext,
) => void | Promise<void>

/** Production adapter boundary: completion means the adapter promise resolved;
 * rejection must propagate to the durable cron delivery outbox. */
export async function deliverCronViaAdapter<T>(
  adapter: { send(value: T): Promise<void> },
  value: T,
): Promise<void> {
  await adapter.send(value)
}

/** Unknown delivery exceptions are transient by default. A delivery adapter
 * may explicitly tag a stable code with retryable=false for a permanent target
 * rejection. Transient delivery retries retain the immutable archived payload
 * and back off indefinitely; they never re-run the Agent. */
export function deliveryFailureOutcome(err: unknown):
  | { kind: 'terminal_failure'; code: string }
  | { kind: 'retryable_failure'; code: string } {
  const tagged =
    typeof err === 'object' && err !== null
      ? (err as { code?: unknown; retryable?: unknown })
      : null
  const code =
    typeof tagged?.code === 'string' && /^[A-Z0-9_]{1,48}$/.test(tagged.code)
      ? tagged.code
      : 'DELIVERY_TRANSIENT'
  return tagged?.retryable === false
    ? { kind: 'terminal_failure', code }
    : { kind: 'retryable_failure', code }
}

function isHeartbeatOkSilent(trimmed: string): boolean {
  if (trimmed.length > HEARTBEAT_OK_SILENT_MAX_CHARS) return false
  const lastLine = trimmed.split(/\r?\n/).pop()!.trim()
  if (lastLine === 'HEARTBEAT_OK') return true
  return /(?:^|[^A-Za-z0-9_])HEARTBEAT_OK$/.test(lastLine)
}

/**
 * Silent cron output: archived but not delivered.
 * - `[SILENT]` prefix on full output or final text segment (all jobs)
 * - Standalone `[SILENT]` line at the end of full output (all jobs)
 * - HEARTBEAT_OK exact trimmed match (all jobs, baseline)
 * - Relaxed last-line / token-boundary suffix + ≤200 chars: **heartbeat only**
 *   (evaluated on full output and, when provided, final text segment).
 *   Non-heartbeat jobs must not swallow `检查已完成。HEARTBEAT_OK`.
 */
export function classifySilentCronOutput(
  output: string,
  opts?: { heartbeat?: boolean; finalSegment?: string },
): {
  silent: boolean
  reason?: 'silent' | 'heartbeat_ok'
} {
  const trimmed = output.trim()
  if (!trimmed) return { silent: false }
  if (trimmed.startsWith('[SILENT]')) return { silent: true, reason: 'silent' }
  if (opts?.heartbeat === true) {
    if (isHeartbeatOkSilent(trimmed)) return { silent: true, reason: 'heartbeat_ok' }
  } else if (trimmed === 'HEARTBEAT_OK') {
    return { silent: true, reason: 'heartbeat_ok' }
  }
  const finalTrimmed = opts?.finalSegment?.trim()
  if (finalTrimmed) {
    if (finalTrimmed.startsWith('[SILENT]')) return { silent: true, reason: 'silent' }
    if (opts?.heartbeat === true && isHeartbeatOkSilent(finalTrimmed)) {
      return { silent: true, reason: 'heartbeat_ok' }
    }
  }
  const lastLine = trimmed.split(/\r?\n/).pop()!.trim()
  if (/^\[SILENT\](?:\s|$)/.test(lastLine)) {
    return { silent: true, reason: 'silent' }
  }
  return { silent: false }
}

/**
 * Project fail-closed preflight for a scheduled or manual cron fire.
 * When `projectPorts` are wired, delegates to `resolveCronFireProject`;
 * otherwise falls back to static `normalizeCronProject` validation.
 */
export async function resolveCronJobProject(
  job: CronJob,
  projectPorts?: CronProjectPorts,
): Promise<CronProjectResolution> {
  if (projectPorts) return resolveCronFireProject(job, projectPorts)
  const norm = normalizeCronProject(job)
  if (norm.projectMode === 'fixed' && !norm.boardProjectId) {
    return { ok: false, mode: 'fixed', reason: 'fixed_project_missing' }
  }
  return {
    ok: true,
    boardProjectId: norm.boardProjectId,
    mode: norm.projectMode,
    source: norm.projectMode === 'fixed' ? 'job_fixed' : 'follow_no_ports',
  }
}

/**
 * Status-change notice delivery helper: overrides `deliver='local'` to `'webchat'`
 * so critical state-change notices remain user-visible. Failures are logged and swallowed.
 */
export async function deliverCronStatusNotice(args: {
  text: string
  job: CronJob
  deliveryContext: CronDeliveryContext
  onDeliver: CronDeliverFn
  warnLabel: string
  overrideLocal?: boolean
  extraMeta?: Record<string, unknown>
}): Promise<boolean> {
  const {
    text,
    job,
    deliveryContext,
    onDeliver,
    warnLabel,
    overrideLocal = true,
    extraMeta,
  } = args
  const targetJob =
    overrideLocal && (job.deliver ?? 'local') === 'local' ? { ...job, deliver: 'webchat' } : job
  try {
    await onDeliver(text, targetJob, deliveryContext)
    return true
  } catch (err) {
    logger.warn(`${warnLabel} for ${job.id}`, {
      jobId: job.id,
      ...extraMeta,
      errorClass: stableCronErrorClass(err),
    })
    return false
  }
}

export async function deliverOriginSessionDroppedNotice(args: {
  job: CronJob
  delivery: CronDeliveryContext
  reason: 'gone' | 'exhausted'
  onDeliver: CronDeliverFn
}): Promise<void> {
  const { job, delivery, reason, onDeliver } = args
  if (!isUserInitiatedCronJob(job)) return
  const label = job.label || job.id
  const text =
    reason === 'gone'
      ? `⏭️ 定时任务「${label}」已跳过：创建它的对话已不存在，无法回到原对话续跑。${job.oneshot ? '' : '任务已自动停用。'}如仍需要请重新创建。`
      : `⏸️ 定时任务「${label}」已放弃本次续跑：多次重试仍无法注入原对话（如会话持续占线或网络异常）。请稍后在原对话手动继续或重新创建任务。`
  await deliverCronStatusNotice({
    text,
    job,
    deliveryContext: delivery,
    onDeliver,
    warnLabel: 'origin-session drop notice failed',
  })
}

export async function deliverNeedsConfirmationNotice(args: {
  job: CronJob
  deliveryContext: CronDeliveryContext
  onDeliver: CronDeliverFn
  fromRecovery: boolean
}): Promise<boolean> {
  const { job, deliveryContext, onDeliver, fromRecovery } = args
  if (!isUserInitiatedCronJob(job)) return true
  const label = job.label || job.id
  const prefix = fromRecovery ? '上次执行中断' : '执行中断'
  return deliverCronStatusNotice({
    text: `⏸️ 定时任务「${label}」${prefix}，外部操作结果无法确认。为避免重复操作已自动暂停；请确认结果后再重新启用。`,
    job,
    deliveryContext,
    onDeliver,
    warnLabel: 'needs-confirmation notice failed',
  })
}

export async function handleCronProjectFailClosed(args: {
  job: CronJob
  project: Extract<CronProjectResolution, { ok: false }>
  deliveryContext: CronDeliveryContext
  onDeliver: CronDeliverFn
  capture?: CronRunCapture
}): Promise<CronRunOutcome> {
  const { job, project, deliveryContext, onDeliver, capture } = args
  logger.warn(`job ${job.id} project fail-closed`, {
    jobId: job.id,
    reason: project.reason,
    projectMode: project.mode,
    board_project_id: job.boardProjectId ?? null,
  })
  if (capture) capture.error = humanizeCronErrorCode(project.reason.toUpperCase())
  if (isUserInitiatedCronJob(job) && !capture?.skipAutoDisable) {
    let autoDisabled = false
    if (!job.oneshot && job.enabled !== false) {
      job.enabled = false
      try {
        await disableCronJobInFile(job.id, job)
        autoDisabled = true
      } catch (err) {
        logger.warn(`job ${job.id} project fail-closed disable failed`, {
          jobId: job.id,
          reason: project.reason,
          errorClass: stableCronErrorClass(err),
        })
      }
    }
    await deliverCronStatusNotice({
      text: formatCronProjectFailClosedNotice(job, project.reason, autoDisabled),
      job,
      deliveryContext,
      onDeliver,
      warnLabel: 'project fail-closed notice failed',
      extraMeta: { reason: project.reason },
    })
  }
  return { kind: 'terminal_failure', code: project.reason.toUpperCase() }
}

export async function handleCronEngineApiError(args: {
  job: CronJob
  trimmed: string
  code: string
  deliveryContext: CronDeliveryContext
  creditFailStreak: Map<string, number>
  onDeliver: CronDeliverFn
  capture?: CronRunCapture
}): Promise<CronRunOutcome> {
  const { job, trimmed, code, deliveryContext, creditFailStreak, onDeliver, capture } = args
  if (capture) capture.error = summarizeCronOutput(trimmed)
  logger.warn(`job ${job.id} produced engine API error, suppressing delivery`, {
    jobId: job.id,
    code,
  })
  if (code === 'insufficient_credits' && !capture?.skipAutoDisable) {
    const fails = (creditFailStreak.get(job.id) ?? 0) + 1
    creditFailStreak.set(job.id, fails)
    if (fails >= CREDIT_FAIL_PAUSE_THRESHOLD) {
      creditFailStreak.delete(job.id)
      job.enabled = false
      await disableCronJobInFile(job.id, job)
      logger.warn(`job ${job.id} auto-paused after consecutive insufficient-credit failures`, {
        jobId: job.id,
        fails,
      })
      const label = job.label || job.id
      await deliverCronStatusNotice({
        text: `⏸️ 定时任务「${label}」已自动暂停:连续 ${fails} 次因积分余额不足执行失败。充值后在管理中心重新启用该任务,或直接在对话里让我帮你重新开启。`,
        job,
        deliveryContext,
        onDeliver,
        warnLabel: 'pause notice delivery failed',
        overrideLocal: false,
      })
    }
  }
  return { kind: 'terminal_failure', code: code.toUpperCase() }
}

export async function deliverCompletedCronOutput(args: {
  job: CronJob
  trimmed: string
  archivedOutputFile: string
  project: Extract<CronProjectResolution, { ok: true }>
  durability: CronRunDurabilityHooks
  deliveryContext: CronDeliveryContext
  onDeliver: CronDeliverFn
  capture?: CronRunCapture
}): Promise<CronRunOutcome> {
  const {
    job,
    trimmed,
    archivedOutputFile,
    project,
    durability,
    deliveryContext,
    onDeliver,
    capture,
  } = args
  logger.info(`job ${job.id} completed`, {
    jobId: job.id,
    chars: trimmed.length,
    deliver: job.deliver ?? 'local',
    board_project_id: project.boardProjectId,
    projectMode: project.mode,
    source: project.source,
  })
  if ((job.deliver ?? 'local') === 'local') {
    if (capture) capture.delivered = false
    await durability.markDelivered?.()
    return { kind: 'completed' }
  }
  try {
    await durability.stageDelivery(archivedOutputFile)
  } catch (err) {
    logger.warn(`delivery outbox persistence failed for ${job.id}`, {
      jobId: job.id,
      errorClass: stableCronErrorClass(err),
    })
    return { kind: 'terminal_failure', code: 'DELIVERY_OUTBOX_WRITE_FAILED' }
  }
  logger.info(`delivering job ${job.id} to ${job.deliver}`, {
    jobId: job.id,
    deliver: job.deliver,
  })
  try {
    await onDeliver(trimmed, job, deliveryContext)
    if (capture) capture.delivered = true
    await durability.markDelivered?.()
    return { kind: 'completed' }
  } catch (err) {
    if (capture) {
      capture.error =
        err instanceof Error && err.message.trim()
          ? summarizeCronOutput(err.message)
          : '投递结果失败'
    }
    const failure = deliveryFailureOutcome(err)
    logger.warn(`delivery failed for ${job.id}`, {
      jobId: job.id,
      code: failure.code,
      errorClass: stableCronErrorClass(err),
      retryable: failure.kind === 'retryable_failure',
    })
    if (failure.kind === 'retryable_failure') {
      return { ...failure, retry: { phase: 'delivery', outputFile: archivedOutputFile } }
    }
    await durability.markDeliveryTerminal?.()
    return failure
  }
}

export async function retryArchivedDeliveryJob(
  job: CronJob,
  retry: CronRetryEntry,
  onDeliver: CronDeliverFn,
): Promise<CronRunOutcome> {
  if (
    retry.phase !== 'delivery' ||
    !retry.outputFile ||
    retry.outputFile !== basename(retry.outputFile)
  ) {
    return { kind: 'terminal_failure', code: 'DELIVERY_PAYLOAD_INVALID' }
  }
  const deliveryId = retry.deliveryId ?? cronDeliveryId(job.id, retry.dueMinuteKey)
  let text: string
  try {
    text = await readArchivedCronOutput(retry.outputFile)
  } catch (err) {
    const missing =
      typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT'
    logger.warn(`delivery payload read failed for ${job.id}`, {
      jobId: job.id,
      code: missing ? 'DELIVERY_PAYLOAD_MISSING' : 'DELIVERY_PAYLOAD_READ_FAILED',
      errorClass: stableCronErrorClass(err),
    })
    if (missing) {
      const occurrence = readOccurrence(deliveryId)
      if (occurrence) settleOccurrence(occurrence, 'delivery_terminal')
      return { kind: 'terminal_failure', code: 'DELIVERY_PAYLOAD_MISSING' }
    }
    return {
      kind: 'retryable_failure',
      code: 'DELIVERY_PAYLOAD_READ_FAILED',
      retry: { phase: 'delivery', outputFile: retry.outputFile },
    }
  }
  try {
    await onDeliver(text.trim(), job, { dueMinuteKey: retry.dueMinuteKey, deliveryId })
    const occurrence = readOccurrence(deliveryId)
    if (occurrence) settleOccurrence(occurrence)
    return { kind: 'completed' }
  } catch (err) {
    const failure = deliveryFailureOutcome(err)
    logger.warn(`archived delivery failed for ${job.id}`, {
      jobId: job.id,
      code: failure.code,
      errorClass: stableCronErrorClass(err),
      retryable: failure.kind === 'retryable_failure',
    })
    if (failure.kind === 'retryable_failure') {
      return { ...failure, retry: { phase: 'delivery', outputFile: retry.outputFile } }
    }
    const occurrence = readOccurrence(deliveryId)
    if (occurrence) settleOccurrence(occurrence, 'delivery_terminal')
    return failure
  }
}
