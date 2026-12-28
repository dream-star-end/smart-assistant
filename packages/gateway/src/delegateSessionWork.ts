/**
 * Session background work has two different ownership contracts:
 * - client reads check active session membership for the authenticated user;
 * - verified master reads may include both container-local and master-owned
 *   delegate rows for a session already authorized at the bridge.
 * Do not share the unfiltered overlay with the client path.
 */
import type { CronJob } from './cron.js'
import { cancelSingleDelegateJob, type DelegateCancelHost } from './delegateCancel.js'
import {
  handleInflightDelegatesRequest,
  INFLIGHT_GET_DEFAULT_LIMIT,
  sessionIdFromParentKey,
  type DelegateInflightSurfaceStore,
} from './delegateInflightSurface.js'
import type { DelegateJobStore } from './delegateJobs.js'
import {
  cancelSessionBgCommand,
  listSessionBgCommands,
  type SessionBgCommandsOps,
} from './sessionBgCommands.js'
import { isDelegateInflightSurfaceEffective } from './gatewayRuntimeSettings.js'

type SessionActive = (id: string, userId: string) => Promise<boolean>

export interface DelegateReaders {
  delegateJobs(): DelegateJobStore | undefined
  ensureDelegateInflightSurface(): DelegateInflightSurfaceStore
}

export function bindClientBackgroundWork(isSessionActive: SessionActive) {
  return {
    isSessionActive,
    isDelegateInflightSurfaceEffective,
    handleInflightDelegatesRequest,
    listSessionBgCommands,
    cancelSessionBgCommand,
    cancelSingleDelegateJob,
    // Only expose the current gateway's jobs to client reads. The master
    // overlay below is for verified internal requests, never this route.
    clientSources(io: DelegateReaders, enabled: boolean) {
      return {
        store: enabled ? io.ensureDelegateInflightSurface() : null,
        overlayJobs: () => io.delegateJobs()?.listNonTerminal() ?? [],
        resolveJob: (jobId: string) => io.delegateJobs()?.snapshotOf(jobId),
      }
    },
  }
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

export interface VerifiedSessionWorkDeps extends Partial<DelegateReaders> {
  delegateCancelHost?: () => DelegateCancelHost
  listCronJobsWithMeta?: CronJobsWithMetaReader
  bgCommandsRegistryDir?: string
  bgCommandsOps?: SessionBgCommandsOps
}

function refreshDelegateOverlay(surface: DelegateInflightSurfaceStore, jobs: DelegateJobStore): void {
  try {
    const nonTerminal = jobs.listNonTerminal()
    const rebuildOpts = { resolveJob: (id: string) => jobs.snapshotOf(id) }
    if (typeof surface.syncFromJobsIfNeeded === 'function') {
      surface.syncFromJobsIfNeeded(nonTerminal, rebuildOpts)
    } else {
      surface.rebuildFromJobs(nonTerminal, rebuildOpts)
    }
  } catch {
    // Overlay is advisory; the caller still reads the persisted session page.
    return
  }
}

export function readVerifiedSessionWork(
  deps: VerifiedSessionWorkDeps,
  sessionId: string,
  searchParams: URLSearchParams,
) {
  let delegates: unknown[] = []
  let nextCursor: string | null = null
  let truncated = false
  try {
    const surface = deps.ensureDelegateInflightSurface?.()
    const jobs = deps.delegateJobs?.()
    if (surface) {
      if (jobs) refreshDelegateOverlay(surface, jobs)
      const rawLimit = Number(searchParams.get('limit') ?? '')
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : INFLIGHT_GET_DEFAULT_LIMIT
      const cursor = searchParams.get('cursor') || undefined
      // Single-tenant container: master already verified PG ownership of `sessionId`.
      // Omit userId filter so container-local 'default' vs 'master:<uid>' rows both match.
      // Read-only poll path: zero SQLite writes to prevent SQLITE_BUSY contention & card flicker.
      const page = surface.listForSessionId(sessionId, { limit, cursor, readOnly: true })
      delegates = page.items
      nextCursor = page.nextCursor
      truncated = page.truncated
    }
  } catch {
    delegates = []
  }

  const bgCommands = listSessionBgCommands(
    sessionId,
    deps.bgCommandsRegistryDir,
    deps.bgCommandsOps,
  )
  return { delegates, nextCursor, truncated, bgCommands }
}

export function cancelVerifiedDelegate(deps: VerifiedSessionWorkDeps, sessionId: string, jobId: string) {
  const host = deps.delegateCancelHost?.()
  if (!host) {
    return { ok: false, status: 503, code: 'UNAVAILABLE', error: 'delegate cancel unavailable' } as const
  }
  return cancelSingleDelegateJob(host, sessionId, jobId)
}

export function cancelVerifiedCommand(deps: VerifiedSessionWorkDeps, sessionId: string, jobId: string) {
  return cancelSessionBgCommand(sessionId, jobId, deps.bgCommandsRegistryDir, deps.bgCommandsOps)
}
