/** Pure, read-only session projection shared by HTTP and the delegate overlay.
 * It cannot load a job store, signal a process or cancel a delegation. */
import type { CronJob } from '../cron.js'

export const INTERNAL_SESSION_BG_STATE_RE =
  /^\/internal\/sessions\/([^/]+)\/background-state$/
export const INTERNAL_SESSION_DELEGATE_CANCEL_RE =
  /^\/internal\/sessions\/([^/]+)\/inflight-delegates\/([^/]+)\/cancel$/
export const INTERNAL_SESSION_BG_CMD_CANCEL_RE =
  /^\/internal\/sessions\/([^/]+)\/bg-commands\/([^/]+)\/cancel$/

export const INTERNAL_SESSION_ULTRA_RE = /^\/internal\/sessions\/([^/]+)\/codex-ultra$/

export function sessionIdFromParentKey(parentSessionKey: string): string {
  if (!parentSessionKey) return ''
  const last = parentSessionKey.split(':').pop()
  return last || parentSessionKey
}

export interface SessionOriginCronItem {
  id: string
  name: string
  enabled: boolean
  schedule: string
  message?: string
  nextRunAt: number | null
  lastRunAt?: number | null
  oneshot?: boolean
  resume: 'origin-session'
  sourceSessionKey: string
}

export type CronJobsWithMetaReader = () => Promise<
  Array<CronJob & { nextRunAt?: string | number; lastRunAt?: string | number }>
>

function parseCronMetaTs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim())
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

function projectOriginCron(
  job: Awaited<ReturnType<CronJobsWithMetaReader>>[number],
  sourceSessionKey: string,
): SessionOriginCronItem | null {
  const enabled = job.enabled !== false
  const nextRunAt = parseCronMetaTs(job.nextRunAt)
  const lastRunAt = parseCronMetaTs(job.lastRunAt)
  // 已触发完成的一次性续跑会先标为 enabled=false，等下一轮 60s tick 才从 cron.yaml 移除；
  // 窗口期内直接过滤，避免前端残留「已暂停」卡片。手动暂停且未执行过的一次性任务仍保留。
  if (job.oneshot && !enabled && nextRunAt === null && lastRunAt !== null) return null
  const rawPrompt = typeof job.prompt === 'string' ? job.prompt.replace(/\s+/g, ' ').trim() : ''
  const name = (typeof job.label === 'string' ? job.label.trim() : '') || rawPrompt.slice(0, 80) || job.id
  const message = rawPrompt ? rawPrompt.slice(0, 240) : undefined
  return {
    id: job.id,
    name,
    enabled,
    schedule: job.schedule,
    ...(message ? { message } : {}),
    nextRunAt,
    ...(lastRunAt !== null ? { lastRunAt } : {}),
    ...(job.oneshot ? { oneshot: true } : {}),
    resume: 'origin-session',
    sourceSessionKey,
  }
}

export async function listSessionOriginCrons(
  sessionId: string,
  listJobsWithMeta?: CronJobsWithMetaReader,
): Promise<SessionOriginCronItem[]> {
  const sid = sessionId.trim()
  if (!sid || !listJobsWithMeta) return []
  let jobs: Array<CronJob & { nextRunAt?: string | number; lastRunAt?: string | number }>
  try {
    jobs = await listJobsWithMeta()
  } catch {
    return []
  }
  const items: SessionOriginCronItem[] = []
  for (const job of jobs) {
    if (job.resume !== 'origin-session') continue
    if (typeof job.sourceSessionKey !== 'string' || !job.sourceSessionKey.trim()) continue
    if (sessionIdFromParentKey(job.sourceSessionKey) !== sid) continue
    const item = projectOriginCron(job, job.sourceSessionKey)
    if (item) items.push(item)
  }
  items.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
    if (a.nextRunAt !== null && b.nextRunAt !== null) return a.nextRunAt - b.nextRunAt
    if (a.nextRunAt !== null) return -1
    if (b.nextRunAt !== null) return 1
    return a.id.localeCompare(b.id)
  })
  return items
}
