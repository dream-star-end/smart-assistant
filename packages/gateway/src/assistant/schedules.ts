import { createLogger } from '../logger.js'
import type {
  AssistantInflightPushReason,
  AssistantScheduleItem,
  AssistantScheduleListResponse,
  AssistantScheduleMutateResponse,
  AssistantSchedulePatchRequest,
} from '@openclaude/protocol'
import { isHiddenSystemAgentId } from '../agentVisibility.js'
import type { CronJobUpdates, CronJobWithMeta } from '../cronCrud.js'
import { cronFrequencyError, validateCronSchedule } from '../contracts/cronSchedule.js'
import { getMaxPerHour } from '../gatewayRuntimeSettings.js'
import type { CronOriginFireResult } from '../cronOriginSession.js'
import { parseOriginWebchatSessionKey } from '../contracts/originWebchatSession.js'
import type { CronScheduler } from '../cronScheduler.js'
import { ASSISTANT_DUTY_PREFIX } from '../contracts/assistantDuty.js'
import {
  cronReminderContent,
  deriveDefaultCronLabel,
  isUserInitiatedCronJob,
} from '../contracts/cronPresentation.js'
import type { CronDeliveryContext, CronJob, CronRunStatus } from '../cronTypes.js'
import { isWithinQuietHours } from './callbackDelivery.js'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import { chatNotificationText } from './chatNotificationText.js'
import type { MasterChatAppsPushInput } from './masterSessionsBridge.js'
import { AssistantError, type Body, field, sameAssistantUserId } from './operations.js'
import { isAssistantOrchestratorSession } from './orchestratorGuard.js'

const failureLog = createLogger({ module: 'schedules' })

const SYSTEM_SCHEDULE_ID_PREFIXES = [
  'system:',
  'system-',
  'sys:',
  'self-evolve',
  'autodream',
  'auto-dream',
] as const

export type AssistantCronHandle = Pick<CronScheduler, 'listJobsWithMeta' | 'updateJob' | 'removeJob'>

export interface AssistantSchedulesPort {
  list(userId: string): Promise<AssistantScheduleListResponse>
  patch(
    userId: string,
    id: string,
    patch: AssistantSchedulePatchRequest,
  ): Promise<AssistantScheduleMutateResponse>
  delete(userId: string, id: string): Promise<AssistantScheduleMutateResponse>
}

export function isAssistantUserScheduleJob(
  job: Pick<CronJob, 'id' | 'agent' | 'heartbeat'>,
): boolean {
  if (!job || typeof job.id !== 'string' || !job.id.trim()) return false
  if (job.id.startsWith(ASSISTANT_DUTY_PREFIX)) return false
  if (isHiddenSystemAgentId(job.agent)) return false
  if (!isUserInitiatedCronJob(job)) return false
  const lower = job.id.trim().toLowerCase()
  if (SYSTEM_SCHEDULE_ID_PREFIXES.some(prefix => lower.startsWith(prefix))) return false
  if (lower.includes('self-evolve')) return false
  return true
}

function belongsToScheduleUser(
  job: Pick<CronJob, 'sourceUserId'>,
  userId: string,
): boolean {
  const owner = typeof job.sourceUserId === 'string' ? job.sourceUserId.trim() : ''
  if (!owner || owner === 'default') return true
  return sameAssistantUserId(owner, userId)
}

function parseIsoMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

function mapRunStatus(status: CronRunStatus | undefined): AssistantScheduleItem['lastStatus'] {
  if (status === 'succeeded') return 'ok'
  if (status === 'failed') return 'error'
  if (status === 'silent') return 'silent'
  return undefined
}

export function toAssistantScheduleItem(job: CronJobWithMeta): AssistantScheduleItem {
  const label = (job.label?.trim() || deriveDefaultCronLabel(job.prompt || '') || job.id).slice(0, 200)
  const lastRunAt = parseIsoMs(job.lastRunAt) ?? parseIsoMs(job.lastRunFinishedAt)
  const lastStatus = mapRunStatus(job.lastRunStatus)
  const nextRunAt = parseIsoMs(job.nextRunAt)
  return {
    id: job.id,
    label,
    schedule: job.schedule,
    enabled: job.enabled !== false,
    oneshot: job.oneshot === true,
    isOriginSession: job.resume === 'origin-session',
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    ...(lastStatus !== undefined ? { lastStatus } : {}),
    ...(nextRunAt !== undefined ? { nextRunAt } : {}),
  }
}

export function parseAssistantSchedulePatch(body: Body): AssistantSchedulePatchRequest {
  const patch: { enabled?: boolean; label?: string; schedule?: string } = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new AssistantError(400, 'INVALID_enabled')
    patch.enabled = body.enabled
  }
  const label = field(body, 'label', 200)
  if (label !== undefined) patch.label = label
  const schedule = field(body, 'schedule', 128)
  if (schedule !== undefined) {
    if (validateCronSchedule(schedule) || cronFrequencyError(schedule, getMaxPerHour())) {
      throw new AssistantError(400, 'INVALID_schedule')
    }
    patch.schedule = schedule
  }
  if (
    patch.enabled === undefined &&
    patch.label === undefined &&
    patch.schedule === undefined
  ) {
    throw new AssistantError(400, 'EMPTY_SCHEDULE_PATCH')
  }
  return patch
}

export function createAssistantSchedulesPort(
  getCron: () => AssistantCronHandle | null | undefined,
): AssistantSchedulesPort {
  const requireVisibleJob = async (
    cron: AssistantCronHandle,
    userId: string,
    id: string,
  ): Promise<CronJobWithMeta> => {
    const jobs = await cron.listJobsWithMeta()
    const match = jobs.find(j => j.id === id)
    if (!match || !isAssistantUserScheduleJob(match) || !belongsToScheduleUser(match, userId)) {
      throw new AssistantError(404, 'SCHEDULE_NOT_FOUND')
    }
    return match
  }

  return {
    async list(userId) {
      const cron = getCron()
      if (!cron) throw new AssistantError(503, 'SCHEDULES_UNAVAILABLE')
      const jobs = await cron.listJobsWithMeta()
      const items = jobs
        .filter(j => isAssistantUserScheduleJob(j) && belongsToScheduleUser(j, userId))
        .map(toAssistantScheduleItem)
      return { ok: true, items }
    },

    async patch(userId, id, patch) {
      const cron = getCron()
      if (!cron) throw new AssistantError(503, 'SCHEDULES_UNAVAILABLE')
      await requireVisibleJob(cron, userId, id)
      const updates: CronJobUpdates = {
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.schedule !== undefined ? { schedule: patch.schedule } : {}),
      }
      let ok: boolean
      try {
        ok = await cron.updateJob(id, updates)
      } catch (err) {
        const msg = err instanceof Error ? err.message : ''
        if (/invalid cron|schedule|frequency|quota|分钟|频率/i.test(msg)) {
          throw new AssistantError(400, 'INVALID_schedule')
        }
        throw err
      }
      if (!ok) throw new AssistantError(404, 'SCHEDULE_NOT_FOUND')
      const updated = (await cron.listJobsWithMeta()).find(j => j.id === id)
      if (!updated) throw new AssistantError(404, 'SCHEDULE_NOT_FOUND')
      return { ok: true, item: toAssistantScheduleItem(updated) }
    },

    async delete(userId, id) {
      const cron = getCron()
      if (!cron) throw new AssistantError(503, 'SCHEDULES_UNAVAILABLE')
      await requireVisibleJob(cron, userId, id)
      const removed = await cron.removeJob(id)
      if (!removed) throw new AssistantError(404, 'SCHEDULE_NOT_FOUND')
      return { ok: true, deletedId: id }
    },
  }
}

export function summarizeAssistantCronContent(
  job: Pick<CronJob, 'label' | 'prompt'>,
  forChatApps = false,
): { label: string; summary: string } {
  const reminder = cronReminderContent(job.prompt)
  if (reminder === undefined) {
    // POST /api/cron defaults label to a (potentially sensitive) prompt excerpt.
    // Injection is a dispatch receipt, not evidence that execution finished.
    const title = job.label?.replace(/\s+/g, ' ').trim() ?? ''
    const prompt = job.prompt.replace(/\s+/g, ' ').trim()
    const independentTitle = title && title !== deriveDefaultCronLabel(job.prompt) &&
      !prompt.includes(title) && !title.includes(prompt)
    const display = forChatApps ? chatNotificationText(job.label ?? '', 100, true) : title.slice(0, 100)
    const label = independentTitle && display ? display : '定时任务'
    return { label, summary: '已投递至原会话，请在会话中查看进展。' }
  }
  if (forChatApps) {
    const label = chatNotificationText(job.label?.trim() || reminder, 100, true) || '定时提醒'
    const summary = chatNotificationText(reminder, 500) || label
    return { label, summary }
  }
  const label = (job.label?.trim() || deriveDefaultCronLabel(job.prompt) || '定时提醒').slice(0, 100)
  const summary = (reminder || label).slice(0, 600)
  return { label, summary }
}

export function formatAssistantCronChatAppsText(
  job: Pick<CronJob, 'label' | 'prompt'>,
): string {
  const { label, summary } = summarizeAssistantCronContent(job, true)
  return summary === label ? `⏰ ${label}` : `⏰ ${label}\n${summary}`
}

export interface AssistantCronOriginDeliveryOptions {
  inbox: AssistantCallbackInbox
  normalizeUserId?: (userId: string) => string
  emitInflightPush?: (userId: string, reason: AssistantInflightPushReason, jobId?: string) => void
  pushChatAppsNotification?: (userId: string, input: MasterChatAppsPushInput) => void
  now?: () => number
  fallbackUserId?: string
}

function cronNotificationOwner(
  opts: AssistantCronOriginDeliveryOptions,
  job: Pick<CronJob, 'sourceUserId'>,
  sessionKey: string,
): string {
  const rawUid =
    (typeof job.sourceUserId === 'string' && job.sourceUserId.trim()) ||
    opts.inbox.modes().find(m => m.sessionKey === sessionKey)?.userId ||
    opts.fallbackUserId?.trim() ||
    'default'
  return opts.normalizeUserId ? opts.normalizeUserId(rawUid) : rawUid
}

/**
 * Intercepts origin-session cron deliveries aimed at an assistant orchestrator session:
 * Quiet hours silence broadcasts but never consume execution requests. Outside
 * quiet hours, chat apps may receive the reminder or a task dispatch receipt.
 */
export async function deliverAssistantCronOrigin(
  opts: AssistantCronOriginDeliveryOptions,
  job: Pick<CronJob, 'id' | 'agent' | 'label' | 'prompt' | 'sourceSessionKey' | 'sourceUserId'>,
  delivery: Pick<CronDeliveryContext, 'dueMinuteKey' | 'deliveryId'>,
  deliver: () => Promise<CronOriginFireResult>,
): Promise<CronOriginFireResult> {
  const origin = parseOriginWebchatSessionKey(job.sourceSessionKey || '')
  if (!origin || !isAssistantOrchestratorSession(origin.sessionKey)) {
    return deliver()
  }
  const uid = cronNotificationOwner(opts, job, origin.sessionKey)
  const prefs = opts.inbox.getPreferences(uid)
  const nowMs = opts.now ? opts.now() : Date.now()
  // Notifier sets dueMinuteKey=0; its deliveryId identifies the actual occurrence.
  const cronCallbackJobId = `cron-${job.id}-${delivery.dueMinuteKey || delivery.deliveryId}`

  if (isWithinQuietHours(prefs, nowMs)) {
    if (cronReminderContent(job.prompt) === undefined) return deliver()
    const { label, summary } = summarizeAssistantCronContent(job)
    const { reused } = opts.inbox.enqueueCallback({
      userId: uid,
      originSessionKey: origin.sessionKey,
      jobId: cronCallbackJobId,
      terminalVersion: 1,
      notifyPolicy: 'quiet_pill',
      payload: {
        jobId: cronCallbackJobId,
        cronJobId: job.id,
        agentId: job.agent || origin.agentId || 'main',
        goal: label,
        output: summary,
        quietedCron: true,
      },
    })
    try {
      if (!reused) opts.emitInflightPush?.(uid, 'callback', cronCallbackJobId)
    } catch (err) {
      failureLog.warn('cron_inflight_push_failed', { errorType: err instanceof Error ? err.name : typeof err })
    }
    return { kind: 'injected' }
  }

  const result = await deliver()
  if (result.kind === 'injected' && prefs.chatAppsSyncEnabled && opts.pushChatAppsNotification) {
    try {
      const kind = cronReminderContent(job.prompt) !== undefined ? 'reminder' : 'callback'
      opts.pushChatAppsNotification(uid, {
        outboundId: cronCallbackJobId,
        kind,
        text: formatAssistantCronChatAppsText(job),
      })
    } catch (err) {
      failureLog.warn('cron_chat_notification_failed', { errorType: err instanceof Error ? err.name : typeof err })
    }
  }
  return result
}
