import type {
  AssistantInflightPushReason,
  AssistantScheduleItem,
  AssistantScheduleListResponse,
  AssistantScheduleMutateResponse,
  AssistantSchedulePatchRequest,
} from '@openclaude/protocol'
import { isHiddenSystemAgentId } from '../agentVisibility.js'
import type { CronJobUpdates, CronJobWithMeta } from '../cronCrud.js'
import { frequencyQuotaError, validateCronSchedule } from '../cronExpr.js'
import { parseOriginWebchatSessionKey, type CronOriginFireResult } from '../cronOriginSession.js'
import type { CronScheduler } from '../cronScheduler.js'
import {
  deriveDefaultCronLabel,
  isUserInitiatedCronJob,
  type CronDeliveryContext,
  type CronJob,
  type CronRunStatus,
} from '../cronTypes.js'
import { isWithinQuietHours } from './callbackDelivery.js'
import type { AssistantCallbackInbox } from './callbackInbox.js'
import type { MasterChatAppsPushInput } from './masterSessionsBridge.js'
import { AssistantError, type Body, field, sameAssistantUserId } from './operations.js'
import { isAssistantOrchestratorSession } from './orchestratorGuard.js'

const SYSTEM_SCHEDULE_ID_PREFIXES = [
  'system:',
  'system-',
  'sys:',
  'self-evolve',
  'autodream',
  'auto-dream',
] as const

const REMINDER_BROADCAST_PREFIX_RE =
  /^请直接输出以下提醒内容[,，]\s*不要添加任何额外文字[:：]\s*(?:⏰\s*提醒[:：]\s*)?/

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
    if (validateCronSchedule(schedule) || frequencyQuotaError(schedule)) {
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
      if (!cron) return { ok: true, items: [] }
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
): { label: string; summary: string } {
  const cleanPrompt = (job.prompt ?? '').trim().replace(REMINDER_BROADCAST_PREFIX_RE, '').trim()
  const label = (job.label?.trim() || deriveDefaultCronLabel(job.prompt || '') || '定时提醒').slice(0, 100)
  const summary = (cleanPrompt || label).slice(0, 600)
  return { label, summary }
}

export function formatAssistantCronChatAppsText(
  job: Pick<CronJob, 'label' | 'prompt'>,
): string {
  const { label, summary } = summarizeAssistantCronContent(job)
  return summary === label ? `⏰ ${label}` : `⏰ ${label}\n${summary.slice(0, 500)}`
}

export interface AssistantCronOriginDeliveryOptions {
  inbox: AssistantCallbackInbox
  normalizeUserId?: (userId: string) => string
  emitInflightPush?: (userId: string, reason: AssistantInflightPushReason, jobId?: string) => void
  pushChatAppsNotification?: (userId: string, input: MasterChatAppsPushInput) => void
  now?: () => number
  fallbackUserId?: string
}

/**
 * Intercepts origin-session cron deliveries aimed at an assistant orchestrator session:
 * - Inside user quiet hours: captures as a silent `quiet_pill` callback + pushes
 *   `sys.assistant_inflight` (`reason: 'callback'`) without waking the main thread.
 * - Outside quiet hours: delivers normally and, if `chatAppsSyncEnabled` is on,
 *   fire-and-forget pushes a concise reminder/briefing summary to bound chat apps.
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
  const rawUid =
    (typeof job.sourceUserId === 'string' && job.sourceUserId.trim()) ||
    opts.inbox.modes().find(m => m.sessionKey === origin.sessionKey)?.userId ||
    opts.fallbackUserId?.trim() ||
    'default'
  const uid = opts.normalizeUserId ? opts.normalizeUserId(rawUid) : rawUid
  const prefs = opts.inbox.getPreferences(uid)
  const nowMs = opts.now ? opts.now() : Date.now()
  const cronCallbackJobId = `cron-${job.id}-${delivery.dueMinuteKey}`

  if (isWithinQuietHours(prefs, nowMs)) {
    const { label, summary } = summarizeAssistantCronContent(job)
    opts.inbox.enqueueCallback({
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
      opts.emitInflightPush?.(uid, 'callback', cronCallbackJobId)
    } catch (err) {
      void err
    }
    return { kind: 'injected' }
  }

  const result = await deliver()
  if (result.kind === 'injected' && prefs.chatAppsSyncEnabled && opts.pushChatAppsNotification) {
    try {
      opts.pushChatAppsNotification(uid, {
        outboundId: cronCallbackJobId,
        kind: 'callback',
        text: formatAssistantCronChatAppsText(job),
      })
    } catch (err) {
      void err
    }
  }
  return result
}
