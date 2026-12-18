/**
 * Cron runtime CRUD operations (`addJob`, `removeJob`, `updateJob`,
 * `listJobsWithMeta`, `listJobRuns`) and job update normalization.
 *
 * Dependency direction: imports only `cronTypes`, `cronExpr`, `cronStore`,
 * `cronModelPolicy`, `cronProject`, `agentVisibility`, `logger`, and `@openclaude/storage`.
 */

import { paths } from '@openclaude/storage'
import { isHiddenSystemAgentId } from './agentVisibility.js'
import {
  computeNextRun,
  frequencyQuotaError,
  getMaxJobs,
  validateCronSchedule,
} from './cronExpr.js'
import {
  checkCronOriginModelConflict,
  CronRouteError,
  normalizeCronEffortField,
  normalizeCronModelField,
} from './cronModelPolicy.js'
import { normalizeCronProject } from './cronProject.js'
import {
  atomicWriteYaml,
  ensureCronFile,
  ensureCronFileUnlocked,
  loadLastRun,
  loadRunHistory,
  removeJobRunHistory,
  withCronYamlLock,
} from './cronStore.js'
import {
  MAX_RUN_HISTORY_PER_JOB,
  type CronFile,
  type CronJob,
  type CronRunRecord,
  type CronRunStatus,
  type CronRunTrigger,
} from './cronTypes.js'
import { createLogger } from './logger.js'

const logger = createLogger({ module: 'cron' })

export type CronJobUpdates = Partial<
  Pick<
    CronJob,
    | 'enabled'
    | 'schedule'
    | 'prompt'
    | 'label'
    | 'deliver'
    | 'oneshot'
    | 'projectMode'
    | 'boardProjectId'
    | 'model'
    | 'effort'
    | 'resume'
    | 'sourceSessionKey'
    | 'sourceUserId'
  >
>

export type CronJobWithMeta = CronJob & {
  nextRunAt?: string
  lastRunAt?: string
  officeUsage?: CronRunRecord['officeUsage']
  officeChecks?: { total: number; skipped: number }
  lastRunStatus?: CronRunStatus
  lastRunDurationMs?: number
  lastRunSummary?: string | null
  lastRunError?: string | null
  lastRunTrigger?: CronRunTrigger
  lastRunFinishedAt?: string
}

function applyCronJobUpdates(
  job: CronJob,
  updates: CronJobUpdates,
  assertDeliverValue: (value: string) => void,
): void {
  if (updates.enabled !== undefined) job.enabled = updates.enabled
  if (updates.projectMode !== undefined || updates.boardProjectId !== undefined) {
    const next = normalizeCronProject({
      projectMode: updates.projectMode ?? job.projectMode,
      boardProjectId:
        updates.projectMode === 'follow_session'
          ? null
          : updates.boardProjectId !== undefined
            ? updates.boardProjectId
            : job.boardProjectId,
    })
    job.projectMode = next.projectMode
    job.boardProjectId = next.boardProjectId
  }
  if (updates.schedule) {
    const schedErr = validateCronSchedule(updates.schedule)
    if (schedErr) throw new Error(`Invalid cron schedule "${updates.schedule}": ${schedErr}`)
    const freqErr = frequencyQuotaError(updates.schedule)
    if (freqErr) throw new Error(freqErr)
    job.schedule = updates.schedule
  }
  if (updates.prompt) job.prompt = updates.prompt
  if (updates.label !== undefined) job.label = updates.label || undefined
  if (updates.deliver !== undefined) {
    if (updates.deliver !== job.deliver) assertDeliverValue(updates.deliver)
    job.deliver = updates.deliver
  }
  if (updates.oneshot !== undefined) job.oneshot = !!updates.oneshot
  if (updates.resume === 'isolated') {
    Reflect.deleteProperty(job, 'resume')
    Reflect.deleteProperty(job, 'sourceSessionKey')
    Reflect.deleteProperty(job, 'sourceUserId')
  } else if (updates.resume === 'origin-session') {
    job.resume = 'origin-session'
    if (updates.sourceSessionKey) job.sourceSessionKey = updates.sourceSessionKey
    if (updates.sourceUserId) job.sourceUserId = updates.sourceUserId
  }
}

function applyCronModelEffortUpdates(
  job: CronJob,
  updates: Pick<CronJobUpdates, 'model' | 'effort'>,
): void {
  if (updates.model !== undefined) {
    const modelCheck = normalizeCronModelField(updates.model)
    if (!modelCheck.ok) throw new Error(`Invalid cron model: ${modelCheck.error}`)
    if (modelCheck.value !== undefined) job.model = modelCheck.value
    else Reflect.deleteProperty(job, 'model')
  }
  if (updates.effort !== undefined) {
    const effortCheck = normalizeCronEffortField(updates.effort)
    if (!effortCheck.ok) throw new Error(`Invalid cron effort: ${effortCheck.error}`)
    if (effortCheck.value !== undefined) job.effort = effortCheck.value
    else Reflect.deleteProperty(job, 'effort')
  }
}

export async function addCronJobImpl(
  job: CronJob,
  assertDeliverValue: (value: string) => void,
  checkRoute: (job: CronJob) => Promise<void>,
): Promise<CronFile> {
  const schedErr = validateCronSchedule(job.schedule)
  if (schedErr) throw new Error(`Invalid cron schedule "${job.schedule}": ${schedErr}`)
  const freqErr = frequencyQuotaError(job.schedule)
  if (freqErr) throw new Error(freqErr)
  if (job.deliver !== undefined) assertDeliverValue(job.deliver)
  const modelCheck = normalizeCronModelField(job.model)
  if (!modelCheck.ok) throw new Error(`Invalid cron model: ${modelCheck.error}`)
  const effortCheck = normalizeCronEffortField(job.effort)
  if (!effortCheck.ok) throw new Error(`Invalid cron effort: ${effortCheck.error}`)
  const { model: _oldModel, effort: _oldEffort, ...baseJob } = job
  const normalizedJob: CronJob = {
    ...baseJob,
    ...(modelCheck.value !== undefined ? { model: modelCheck.value } : {}),
    ...(effortCheck.value !== undefined ? { effort: effortCheck.value } : {}),
  }
  const originConflict = checkCronOriginModelConflict(normalizedJob)
  if (originConflict) throw new Error(originConflict)
  await checkRoute(normalizedJob)
  return withCronYamlLock(async () => {
    const file = await ensureCronFileUnlocked()
    const filtered = file.jobs.filter((j) => j.id !== job.id)
    const maxJobs = getMaxJobs()
    if (filtered.length >= maxJobs) {
      throw new Error(
        `Invalid cron schedule: reminder limit reached (${filtered.length}/${maxJobs} jobs). Delete an existing reminder before creating a new one, or raise OC_CRON_MAX_JOBS.`,
      )
    }
    filtered.push(normalizedJob)
    file.jobs = filtered
    await atomicWriteYaml(paths.cronYaml, file)
    logger.info(`added job ${job.id}`, { jobId: job.id, schedule: job.schedule })
    return file
  })
}

export async function removeCronJobImpl(id: string): Promise<CronFile | null> {
  const removed = await withCronYamlLock(async () => {
    const file = await ensureCronFileUnlocked()
    const before = file.jobs.length
    file.jobs = file.jobs.filter((j) => j.id !== id)
    if (file.jobs.length === before) return null
    await atomicWriteYaml(paths.cronYaml, file)
    return file
  })
  if (!removed) return null
  await removeJobRunHistory(id)
  logger.info(`removed job ${id}`, { jobId: id })
  return removed
}

export async function updateCronJobImpl(
  id: string,
  updates: CronJobUpdates,
  assertDeliverValue: (value: string) => void,
  checkRoute: (job: CronJob) => Promise<void>,
): Promise<CronFile | null> {
  const apply = (job: CronJob) => {
    applyCronJobUpdates(job, updates, assertDeliverValue)
    applyCronModelEffortUpdates(job, updates)
    const conflict = checkCronOriginModelConflict(job)
    if (conflict) throw new Error(conflict)
  }
  // Identity/catalog lookups can block on the master. Never hold the scheduler's
  // YAML lock across them. Re-merge unrelated edits and fence route changes.
  const route = (j: CronJob) => JSON.stringify([
    j.enabled !== false, j.agent, j.model, j.effort, j.resume, j.sourceSessionKey,
  ])
  let checked: string | undefined
  const changesExecution = updates.enabled !== undefined || updates.model !== undefined ||
    updates.effort !== undefined || updates.resume !== undefined || updates.schedule !== undefined ||
    updates.oneshot !== undefined || updates.prompt !== undefined
  if (changesExecution && updates.enabled !== false) {
    const existing = (await ensureCronFile()).jobs.find(j => j.id === id)
    if (!existing) return null
    const candidate = { ...existing }
    apply(candidate)
    checked = route(candidate)
    await checkRoute(candidate)
  }
  return withCronYamlLock(async () => {
    const file = await ensureCronFileUnlocked()
    const job = file.jobs.find((j) => j.id === id)
    if (!job) return null
    apply(job)
    if (checked !== undefined && route(job) !== checked) {
      throw new CronRouteError('CRON_ROUTE_CHANGED', 409, '任务配置已更改，请刷新后重试')
    }
    await atomicWriteYaml(paths.cronYaml, file)
    logger.info(`updated job ${id}`, { jobId: id })
    return file
  })
}

export async function listCronJobsWithMetaImpl(): Promise<CronJobWithMeta[]> {
  const file = await ensureCronFile()
  const [lastRun, runHistory] = await Promise.all([loadLastRun(), loadRunHistory()])
  const now = new Date()
  return (file.jobs ?? []).map((job) => {
    const lastMinKey = lastRun[job.id]
    const lastRunAt = lastMinKey ? new Date(lastMinKey * 60_000).toISOString() : undefined
    const nextRunAt = job.enabled !== false ? computeNextRun(job.schedule, now) : undefined
    const latestRun = runHistory[job.id]?.[0]
    const checks = job.officeBaseline ? (runHistory[job.id] ?? []).filter(r => r.officeCheck) : []
    return {
      ...job,
      nextRunAt,
      lastRunAt,
      ...(checks.length ? { officeChecks: { total: checks.length, skipped: checks.filter(r => r.officeCheck?.skipped).length } } : {}),
      ...(latestRun
        ? {
            ...(latestRun.officeUsage ? { officeUsage: latestRun.officeUsage } : {}),
            lastRunStatus: latestRun.status,
            lastRunDurationMs: latestRun.durationMs,
            lastRunSummary: latestRun.summary ?? null,
            lastRunError: latestRun.error ?? null,
            lastRunTrigger: latestRun.trigger,
            lastRunFinishedAt: new Date(latestRun.finishedAt).toISOString(),
          }
        : {}),
    }
  })
}

export async function listCronJobRunsImpl(
  id: string,
  limit = MAX_RUN_HISTORY_PER_JOB,
): Promise<CronRunRecord[] | null> {
  const file = await ensureCronFile()
  const job = (file.jobs ?? []).find((j) => j.id === id)
  if (!job || isHiddenSystemAgentId(job.agent)) return null
  const history = await loadRunHistory()
  const capped = Math.max(
    1,
    Math.min(MAX_RUN_HISTORY_PER_JOB, Math.floor(limit) || MAX_RUN_HISTORY_PER_JOB),
  )
  return (history[id] ?? []).slice(0, capped)
}
