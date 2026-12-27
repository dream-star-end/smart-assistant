/**
 * Cron job execution helpers: origin-session inject/ACK/settle, isolated
 * session preparation, and post-submit output finalization.
 *
 * Dependency direction: imports `cronTypes`, `cronStore`, `cronDelivery`,
 * `cronRecovery`, `cronModelPolicy`, `cronOriginSession`, `cronOriginEpochHelper`,
 * `cronProject`, and lower gateway primitives.
 */

import {
  type AgentDef,
  type OpenClaudeConfig,
  resolveRuntimeExecutionAgent,
} from '@openclaude/storage'
import {
  classifySilentCronOutput,
  deliverCompletedCronOutput,
  deliverCronStatusNotice,
  deliverOriginSessionDroppedNotice,
  handleCronEngineApiError,
  handleCronProjectFailClosed,
  resolveCronJobProject,
  type CronDeliverFn,
} from './cronDelivery.js'
import { checkCronOriginModelConflict, resolveCronJobExecution } from './cronModelPolicy.js'
import { fireCronOriginWithEpochBump } from './cronOriginEpochHelper.js'
import { isLegacyCronOriginLane, type CronOriginFireResult } from './cronOriginSession.js'
import type { CronProjectPorts, CronProjectResolution } from './cronProject.js'
import {
  ackLegacyCronInject,
  patchLegacyCronNotifyIntentIfStamped,
  stampLegacyCronGeneration,
} from './cronRecovery.js'
import {
  archiveCronOutput,
  disableCronJobInFile,
  readOccurrence,
  writeOccurrence,
} from './cronStore.js'
import {
  CronExecutionRejectedError,
  REPORT_PREFIX,
  humanizeCronErrorCode,
  isUserInitiatedCronJob,
  stableCronErrorClass,
  summarizeCronOutput,
  type CronDeliveryContext,
  type CronJob,
  type CronRunCapture,
  type CronRunDurabilityHooks,
  type CronRunOutcome,
} from './cronTypes.js'
import { isCronDelegateClaimDenied } from './contracts/cronDelegateLease.js'
import type { DelegateJobStore } from './delegateJobs.js'
import { NOTIFY_MAX_CALLBACK_EPOCH } from './contracts/cronDelegateLease.js'
import { isDelegateNotifierEffective, isEngineLocalTurnExempt } from './gatewayRuntimeSettings.js'
import type { CodexProviderConfigOverride } from './engine/routeOverrides.js'
import { _buildSafeCodexRouteOverride } from './routeOverrides.js'
import { classifyDelegateOutputError } from './errorClassify.js'
import { localExecutionOverride } from './localExecution.js'
import { createLogger } from './logger.js'
import { createRunContextDescriptor } from './runContextPersist.js'
import type { SessionRegistryPort as SessionManager } from './contracts/sessionRegistryPort.js'

const logger = createLogger({ module: 'cron' })

export type PreparedIsolatedRun =
  | { kind: 'outcome'; outcome: CronRunOutcome }
  | {
      kind: 'ready'
      project: Extract<CronProjectResolution, { ok: true }>
      sessionKey: string
      session: Awaited<ReturnType<SessionManager['getOrCreate']>>
      cronModel: string | undefined
      cronEffort: string | undefined
      codexRoute?: CodexProviderConfigOverride
    }

function extractRejectedCode(err: unknown): 'SCHEDULER_STOPPED' | 'FENCE_REJECTED' | null {
  if (err instanceof CronExecutionRejectedError) return err.code
  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code
    if (code === 'SCHEDULER_STOPPED' || code === 'FENCE_REJECTED') return code
  }
  return null
}

async function fireAndAckOriginSessionJob(args: {
  delegateJobs: DelegateJobStore | undefined
  resolveDelegateJobId: (job: CronJob, ctx: CronDeliveryContext) => string | undefined
  onOriginSessionFire: (job: CronJob, ctx: CronDeliveryContext) => Promise<CronOriginFireResult>
  onDeliver: CronDeliverFn
  job: CronJob
  deliveryContext: CronDeliveryContext
  project: Extract<CronProjectResolution, { ok: true }>
}): Promise<CronOriginFireResult> {
  const {
    delegateJobs,
    resolveDelegateJobId,
    onOriginSessionFire,
    onDeliver,
    job,
    deliveryContext,
    project,
  } = args
  const dlgJobId = resolveDelegateJobId(job, deliveryContext)
  const dlgSnap = dlgJobId && delegateJobs ? delegateJobs.snapshotOf(dlgJobId) : undefined
  const injectAcked = dlgSnap?.callbackState === 'delivered'
  const legacyOwned = isLegacyCronOriginLane(dlgSnap?.notifyLane)
  const useLegacyLeg = !isDelegateNotifierEffective() || (legacyOwned && !injectAcked)
  let result: CronOriginFireResult
  try {
    if (injectAcked) {
      result = { kind: 'injected' }
    } else {
      await resolveRuntimeExecutionAgent({ id: job.agent })
      if (useLegacyLeg && dlgJobId) stampLegacyCronGeneration(delegateJobs, dlgJobId)
      result = await fireCronOriginWithEpochBump({
        useLegacyLeg,
        maxCallbackEpoch: NOTIFY_MAX_CALLBACK_EPOCH,
        job,
        project,
        deliveryContext,
        readOccurrence,
        writeOccurrence,
        onOriginSessionFire,
        notifyOriginSessionDropped: (j, c, r) =>
          deliverOriginSessionDroppedNotice({ job: j, delivery: c, reason: r, onDeliver }),
        logger,
      })
    }
  } catch (err) {
    logger.warn(`job ${job.id} origin-session inject threw`, {
      jobId: job.id,
      errorClass: stableCronErrorClass(err),
    })
    return { kind: 'retryable_failure', code: 'ORIGIN_SESSION_INJECT_FAILED' }
  }
  if (result.kind === 'retryable_failure' || result.kind === 'terminal_failure') return result
  if (!injectAcked && useLegacyLeg && result.kind === 'injected' && dlgJobId && delegateJobs) {
    if (!ackLegacyCronInject(delegateJobs, dlgJobId)) {
      logger.warn(`job ${job.id} origin-session inject ack failed`, { jobId: job.id })
      return { kind: 'retryable_failure', code: 'ORIGIN_SESSION_ACK_FAILED' }
    }
  }
  return result
}

async function archiveAndSettleOriginSessionJob(args: {
  job: CronJob
  durability: CronRunDurabilityHooks
  deliveryContext: CronDeliveryContext
  project: Extract<CronProjectResolution, { ok: true }>
  onDeliver: CronDeliverFn
  skipped: boolean
}): Promise<CronRunOutcome> {
  const { job, durability, deliveryContext, project, onDeliver, skipped } = args
  let archivedName: string
  try {
    archivedName = await archiveCronOutput(
      job.id,
      skipped
        ? `[origin-session skipped]\n${job.prompt}\n`
        : `[origin-session injected]\n${job.prompt}\n`,
    )
  } catch (err) {
    logger.warn(`job ${job.id} origin-session output archive failed`, {
      jobId: job.id,
      errorClass: stableCronErrorClass(err),
    })
    return { kind: 'terminal_failure', code: 'OUTPUT_ARCHIVE_FAILED' }
  }
  try {
    await durability.markCompleted?.(archivedName)
    await durability.markDelivered?.()
  } catch (err) {
    logger.warn(`job ${job.id} origin-session durability mark failed`, {
      jobId: job.id,
      errorClass: stableCronErrorClass(err),
    })
    return { kind: 'retryable_failure', code: 'ORIGIN_SESSION_SETTLE_FAILED' }
  }
  if (skipped) {
    if (!job.oneshot && job.enabled !== false) {
      job.enabled = false
      try {
        await disableCronJobInFile(job.id, job)
      } catch (err) {
        logger.warn(`job ${job.id} origin-session gone disable failed`, {
          jobId: job.id,
          errorClass: stableCronErrorClass(err),
        })
      }
    }
    await deliverOriginSessionDroppedNotice({
      job,
      delivery: deliveryContext,
      reason: 'gone',
      onDeliver,
    })
  }
  logger.info(`job ${job.id} origin-session ${skipped ? 'skipped' : 'injected'}`, {
    jobId: job.id,
    board_project_id: project.boardProjectId,
    projectMode: project.mode,
    source: project.source,
  })
  return skipped ? { kind: 'silent' } : { kind: 'completed' }
}

export async function runOriginSessionJobImpl(args: {
  isStopped: () => boolean
  delegateJobs: DelegateJobStore | undefined
  afterOriginClaim?: () => void | Promise<void>
  resolveDelegateJobId: (job: CronJob, ctx: CronDeliveryContext) => string | undefined
  onOriginSessionFire: (job: CronJob, ctx: CronDeliveryContext) => Promise<CronOriginFireResult>
  onDeliver: CronDeliverFn
  job: CronJob
  durability: CronRunDurabilityHooks
  deliveryContext: CronDeliveryContext
  project: Extract<CronProjectResolution, { ok: true }>
}): Promise<CronRunOutcome> {
  const {
    isStopped,
    delegateJobs,
    afterOriginClaim,
    resolveDelegateJobId,
    onOriginSessionFire,
    onDeliver,
    job,
    durability,
    deliveryContext,
    project,
  } = args
  job.projectMode = project.mode
  job.boardProjectId = project.mode === 'fixed' ? project.boardProjectId : null
  try {
    await durability.consumeOccurrence()
  } catch (err) {
    logger.warn(`job ${job.id} origin-session occurrence persist failed`, {
      jobId: job.id,
      errorClass: stableCronErrorClass(err),
    })
    return { kind: 'retryable_failure', code: 'OCCURRENCE_PERSIST_FAILED' }
  }
  if (isStopped()) return { kind: 'terminal_failure', code: 'SCHEDULER_STOPPED' }
  const result = await fireAndAckOriginSessionJob({
    delegateJobs,
    resolveDelegateJobId,
    onOriginSessionFire,
    onDeliver,
    job,
    deliveryContext,
    project,
  })
  if (result.kind === 'retryable_failure' || result.kind === 'terminal_failure') return result
  try {
    await durability.markSubmitStarted?.()
  } catch (err) {
    if (isCronDelegateClaimDenied(err)) {
      logger.warn(`job ${job.id} origin-session delegate claim denied`, {
        jobId: job.id,
        reason: err.reason,
        state: err.state,
      })
      return {
        kind: 'terminal_failure',
        code: err.reason === 'terminal' ? 'DELEGATE_JOB_TERMINAL' : 'DELEGATE_CLAIM_DENIED',
      }
    }
    logger.warn(`job ${job.id} origin-session markSubmitStarted failed`, {
      jobId: job.id,
      errorClass: stableCronErrorClass(err),
    })
    return { kind: 'retryable_failure', code: 'ORIGIN_SESSION_SETTLE_FAILED' }
  }
  if (afterOriginClaim) await afterOriginClaim()
  if (!isDelegateNotifierEffective() && result.kind === 'injected' && delegateJobs) {
    patchLegacyCronNotifyIntentIfStamped(delegateJobs, deliveryContext.deliveryId)
  }
  return archiveAndSettleOriginSessionJob({
    job,
    durability,
    deliveryContext,
    project,
    onDeliver,
    skipped: result.kind === 'fallback',
  })
}

export async function prepareCronRunJobImpl(args: {
  config: OpenClaudeConfig
  sessions: SessionManager
  projectPorts?: CronProjectPorts
  onDeliver: CronDeliverFn
  runOffice?: (project: Extract<CronProjectResolution, { ok: true }>) => Promise<CronRunOutcome>
  hasOriginSessionFire: boolean
  runOriginSessionJob: (
    job: CronJob,
    durability: CronRunDurabilityHooks,
    deliveryContext: CronDeliveryContext,
    project: Extract<CronProjectResolution, { ok: true }>,
  ) => Promise<CronRunOutcome>
  job: CronJob
  agent: AgentDef
  durability: CronRunDurabilityHooks
  deliveryContext: CronDeliveryContext
  capture?: CronRunCapture
}): Promise<PreparedIsolatedRun> {
  const {
    config,
    sessions,
    projectPorts,
    onDeliver,
    hasOriginSessionFire,
    runOriginSessionJob,
    job,
    agent,
    durability,
    deliveryContext,
    capture,
  } = args
  const project = await resolveCronJobProject(job, projectPorts)
  if (!project.ok) {
    return {
      kind: 'outcome',
      outcome: await handleCronProjectFailClosed({
        job,
        project,
        deliveryContext,
        onDeliver,
        capture,
      }),
    }
  }
  logger.info(`job ${job.id} project`, {
    jobId: job.id,
    board_project_id: project.boardProjectId,
    projectMode: project.mode,
    source: project.source,
  })
  const originConflict = checkCronOriginModelConflict(job)
  if (originConflict) {
    logger.error(`job ${job.id} origin-session model/effort conflict rejected`, {
      jobId: job.id,
      agent: agent.id,
      model: job.model,
      effort: job.effort,
    })
    if (capture) capture.error = originConflict
    if (isUserInitiatedCronJob(job) && !capture?.skipAutoDisable) {
      const label = job.label || job.id
      await deliverCronStatusNotice({
        text: `⚠️ 定时任务「${label}」未执行：${originConflict}。请移除该任务的 model/effort 或改用独立会话模式。`,
        job,
        deliveryContext,
        onDeliver,
        warnLabel: 'origin conflict notice failed',
      })
    }
    return {
      kind: 'outcome',
      outcome: { kind: 'terminal_failure', code: 'CRON_ORIGIN_MODEL_CONFLICT' },
    }
  }
  if (job.resume === 'origin-session' && job.sourceSessionKey && hasOriginSessionFire) {
    const originOutcome = await runOriginSessionJob(job, durability, deliveryContext, project)
    if (capture) {
      if (originOutcome.kind === 'completed') {
        capture.summary = '已投递到原对话执行'
        capture.delivered = true
      } else if (originOutcome.kind === 'silent') {
        capture.summary = '原对话不可用，已跳过本次投递'
      } else {
        capture.error = humanizeCronErrorCode(originOutcome.code)
      }
    }
    return { kind: 'outcome', outcome: originOutcome }
  }
  if (args.runOffice) return { kind: 'outcome', outcome: await args.runOffice(project) }
  return prepareIsolatedCronSession({
    config,
    sessions,
    onDeliver,
    job,
    agent,
    project,
    deliveryContext,
    capture,
  })
}

export async function prepareIsolatedCronSession(args: {
  config: OpenClaudeConfig
  sessions: SessionManager
  onDeliver: CronDeliverFn
  job: CronJob
  agent: AgentDef
  project: Extract<CronProjectResolution, { ok: true }>
  deliveryContext: CronDeliveryContext
  capture?: CronRunCapture
}): Promise<PreparedIsolatedRun> {
  const { config, sessions, onDeliver, job, agent, project, deliveryContext, capture } = args
  const sessionKey = `agent:${agent.id}:cron:dm:${job.id}:${deliveryContext.deliveryId}`
  const executionAgent = (await resolveRuntimeExecutionAgent(agent)).agent
  const modelResolution = await resolveCronJobExecution({
    jobId: job.id,
    explicitModel: job.model,
    explicitEffort: job.effort,
    agent: executionAgent,
    defaultModel: config.defaults.model,
  })
  if (!modelResolution.ok) {
    logger.error(`job ${job.id} model resolution rejected (no silent downgrade)`, {
      jobId: job.id,
      agent: agent.id,
      code: modelResolution.code,
      reason: modelResolution.message,
    })
    if (capture) capture.error = modelResolution.message
    if (!modelResolution.retryable && isUserInitiatedCronJob(job) && !capture?.skipAutoDisable) {
      const label = job.label || job.id
      await deliverCronStatusNotice({
        text: `⚠️ 定时任务「${label}」未执行：${modelResolution.message}`,
        job,
        deliveryContext,
        onDeliver,
        warnLabel: 'model rejection notice failed',
      })
    }
    return {
      kind: 'outcome',
      outcome: {
        kind: modelResolution.retryable ? 'retryable_failure' : 'terminal_failure',
        code: modelResolution.code,
      },
    }
  }
  try {
    const session = await sessions.getOrCreate({
      sessionKey,
      agent: executionAgent,
      ...(modelResolution.model ? { model: modelResolution.model } : {}),
      ...localExecutionOverride(modelResolution.execution),
      channel: 'cron',
      peerId: job.id,
      title: job.heartbeat ? '[heartbeat]' : `[cron] ${job.id}`,
      workload: 'cron',
      projectId: project.boardProjectId,
      runContext: createRunContextDescriptor({
        runId: `cron:${job.id}:${deliveryContext.deliveryId}`,
        boardProjectId: project.boardProjectId,
        channel: 'cron',
        agentId: agent.id,
        sessionKey,
        persistSnapshot: Boolean(project.boardProjectId),
      }),
    })
    // Isolated selfhost turns have no inbound bridge frame. Pin the official
    // loopback relay per submit; a job cannot provide a route or upstream URL.
    let codexRoute: CodexProviderConfigOverride | undefined
    if (isEngineLocalTurnExempt() && session.runner?.capabilities?.resumeKind === 'codex-thread') {
      const route = _buildSafeCodexRouteOverride({
        agent: executionAgent,
        model: modelResolution.model ?? session.model,
        authority: modelResolution.execution,
        officialRelayPort: config.gateway?.port ?? 0,
        rawRoute: { kind: 'official_oauth' },
      })
      if (!route || !session.runner.setCodexRoute) {
        logger.warn('isolated cron Codex relay unavailable before submit', { jobId: job.id })
        await sessions.destroySession(sessionKey)
        return { kind: 'outcome', outcome: { kind: 'retryable_failure', code: 'CRON_CODEX_ROUTE_UNAVAILABLE' } }
      }
      codexRoute = route
    }
    return {
      kind: 'ready',
      codexRoute,
      project,
      sessionKey,
      session,
      cronModel: modelResolution.model,
      cronEffort: modelResolution.effort,
    }
  } catch (err) {
    logger.warn(`job ${job.id} session creation failed`, {
      jobId: job.id,
      errorClass: stableCronErrorClass(err),
    })
    return { kind: 'outcome', outcome: { kind: 'retryable_failure', code: 'SESSION_CREATE_FAILED' } }
  }
}

export function createCronOutputCollector(recordEvent?: (event: unknown) => void): {
  onEvent: (e: {
    kind: string
    block?: { kind: string; text?: string; parentToolUseId?: string; messageId?: string }
  }) => void
  getOutput: () => { output: string; finalSegment: string }
} {
  let output = ''
  let currentSegment = ''
  let currentSegmentMessageId: string | undefined
  let finalSegment = ''
  return {
    onEvent: (e) => {
      recordEvent?.(e)
      if (e.kind !== 'block' || !e.block) return
      if (e.block.kind === 'tool_use' || e.block.kind === 'tool_result') {
        currentSegment = ''
        currentSegmentMessageId = undefined
        return
      }
      if (e.block.kind === 'text' && typeof e.block.text === 'string') {
        output += e.block.text
        if (!e.block.parentToolUseId) {
          const msgId = e.block.messageId
          if (currentSegment.length > 0 && msgId !== currentSegmentMessageId) currentSegment = ''
          currentSegmentMessageId = msgId
          currentSegment += e.block.text
          if (currentSegment.trim()) finalSegment = currentSegment
        }
      }
    },
    getOutput: () => ({ output, finalSegment }),
  }
}

async function handleIsolatedSubmitError(args: {
  jobId: string
  submitError: unknown
  durability: CronRunDurabilityHooks
  capture?: CronRunCapture
}): Promise<CronRunOutcome> {
  const { jobId, submitError, durability, capture } = args
  if (capture) {
    capture.error =
      submitError instanceof Error && submitError.message.trim()
        ? summarizeCronOutput(submitError.message)
        : '执行过程中发生异常'
  }
  logger.warn(`job ${jobId} submit failed after execution began`, {
    jobId,
    errorClass: stableCronErrorClass(submitError),
  })
  if (await durability.recoverInterruptedExecution?.()) {
    return { kind: 'retryable_failure', code: 'SAFE_CHECKPOINT_RECOVERY' }
  }
  return { kind: 'terminal_failure', code: 'EXECUTION_ERROR' }
}

export async function finalizeIsolatedCronRun(args: {
  job: CronJob
  durability: CronRunDurabilityHooks
  deliveryContext: CronDeliveryContext
  project: Extract<CronProjectResolution, { ok: true }>
  creditFailStreak: Map<string, number>
  onDeliver: CronDeliverFn
  capture?: CronRunCapture
  output: string
  finalSegment: string
  submitError: unknown
}): Promise<CronRunOutcome> {
  const {
    job,
    durability,
    deliveryContext,
    project,
    creditFailStreak,
    onDeliver,
    capture,
    output,
    finalSegment,
    submitError,
  } = args
  const rejectedCode = extractRejectedCode(submitError)
  if (rejectedCode) {
    logger.warn(`job ${job.id} skipped submit`, { jobId: job.id, code: rejectedCode })
    return { kind: 'terminal_failure', code: rejectedCode }
  }
  let archivedOutputFile: string | null = null
  try {
    archivedOutputFile = await archiveCronOutput(job.id, output)
    if (capture) capture.outputFile = archivedOutputFile
  } catch (err) {
    logger.warn(`job ${job.id} output archive failed`, {
      jobId: job.id,
      errorClass: stableCronErrorClass(err),
    })
  }
  if (submitError !== null) {
    return handleIsolatedSubmitError({ jobId: job.id, submitError, durability, capture })
  }
  const trimmed = output.trim()
  if (!trimmed) {
    logger.warn(`job ${job.id} produced empty output`, { jobId: job.id })
    return { kind: 'terminal_failure', code: 'EMPTY_OUTPUT' }
  }
  const silent = classifySilentCronOutput(output, {
    heartbeat: job.heartbeat === true,
    finalSegment,
  })
  if (silent.silent) {
    if (job.id.startsWith(REPORT_PREFIX)) {
      if (capture) capture.error = '固定简报没有取得正文，未当作已交付。'
      return { kind: 'terminal_failure', code: 'OFFICE_REPORT_MISSING' }
    }
    if (!archivedOutputFile) return { kind: 'terminal_failure', code: 'OUTPUT_ARCHIVE_FAILED' }
    if (capture) capture.summary = summarizeCronOutput(trimmed)
    await durability.markCompleted?.(archivedOutputFile)
    await durability.markDelivered?.()
    logger.info(`job ${job.id} silent/empty, not delivering`, {
      jobId: job.id,
      reason: silent.reason,
    })
    return { kind: 'silent' }
  }
  const apiErr = classifyDelegateOutputError(trimmed)
  if (apiErr) {
    return handleCronEngineApiError({
      job,
      trimmed,
      code: apiErr.code,
      deliveryContext,
      creditFailStreak,
      onDeliver,
      capture,
    })
  }
  creditFailStreak.delete(job.id)
  if (capture) capture.summary = summarizeCronOutput(trimmed)
  if (!archivedOutputFile) return { kind: 'terminal_failure', code: 'OUTPUT_ARCHIVE_FAILED' }
  await durability.markCompleted?.(archivedOutputFile)
  return deliverCompletedCronOutput({
    job,
    trimmed,
    archivedOutputFile,
    project,
    durability,
    deliveryContext,
    onDeliver,
    capture,
  })
}
