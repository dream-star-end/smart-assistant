import { stat } from 'node:fs/promises'
import type { IndexMediaOptions } from './mediaVectorStore.js'

// Erasing a path invalidates any in-flight work in this process even when
// there are no persisted rows yet. The authority callback additionally
// checks ownership and withdrawal across process boundaries.
type Job = { cancelled: boolean; digest?: string }
const pending = new Map<string, Set<Job>>()

export function cancelMediaWrites(path: string, digest?: string) {
  for (const job of pending.get(path) ?? []) {
    if (digest === undefined || !job.digest || job.digest === digest) job.cancelled = true
  }
}

export function beginMediaWrite(path: string, opts?: IndexMediaOptions) {
  let version: Awaited<ReturnType<typeof stat>> | undefined
  const jobs = pending.get(path) ?? new Set<Job>()
  const job: Job = { cancelled: false, digest: opts?.expectedSha256 }
  jobs.add(job)
  pending.set(path, jobs)
  return {
    match(sha: string, source: Awaited<ReturnType<typeof stat>>) {
      version = source
      if (job.digest && job.digest !== sha) return false
      job.digest = sha
      return true
    },
    async allowed() {
      if (job.cancelled || opts?.signal?.aborted) return false
      if (opts?.stillAllowed && !(await opts.stillAllowed().catch(() => false))) return false
      if (version) {
        const latest = await stat(path).catch(() => undefined)
        if (!latest || latest.dev !== version.dev || latest.ino !== version.ino || latest.ctimeMs !== version.ctimeMs) return false
      }
      return !job.cancelled && !opts?.signal?.aborted
    },
    done() {
      jobs.delete(job)
      if (!jobs.size) pending.delete(path)
    },
  }
}

export type MediaWrite = ReturnType<typeof beginMediaWrite>
