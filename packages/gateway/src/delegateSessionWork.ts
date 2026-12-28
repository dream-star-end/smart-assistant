/**
 * Session background work has two different ownership contracts:
 * - client reads check active session membership for the authenticated user;
 * - verified master reads may include both container-local and master-owned
 *   delegate rows for a session already authorized at the bridge.
 * Do not share the unfiltered overlay with the client path.
 */
import type { CronJobsWithMetaReader } from './contracts/sessionBackground.js'
import { cancelSingleDelegateJob, type DelegateCancelHost } from './delegateCancel.js'
import {
  handleInflightDelegatesRequest,
  INFLIGHT_GET_DEFAULT_LIMIT,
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

export { listSessionOriginCrons, type CronJobsWithMetaReader, type SessionOriginCronItem } from './contracts/sessionBackground.js'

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
