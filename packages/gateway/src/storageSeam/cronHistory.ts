// Read-only seam for both office duties and the cron writer. Never swallow corrupt or unreadable history.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { paths } from '@openclaude/storage'
import type { CronRunRecord } from '../cronTypes.js'

export const RUN_HISTORY_FILE = join(paths.home, 'cron', 'run-history.json')

export function isEnoentError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT'
}

function parseRunHistoryObject(parsed: unknown): Record<string, CronRunRecord[]> {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid run-history.json payload')
  }
  const out: Record<string, CronRunRecord[]> = {}
  for (const [jobId, rows] of Object.entries(parsed)) {
    if (!Array.isArray(rows)) continue
    out[jobId] = rows.filter(
      (r): r is CronRunRecord =>
        typeof r === 'object' &&
        r !== null &&
        typeof (r as CronRunRecord).id === 'string' &&
        typeof (r as CronRunRecord).startedAt === 'number' &&
        typeof (r as CronRunRecord).finishedAt === 'number',
    )
  }
  return out
}

/** Strict loader for read-modify-write paths: only ENOENT is treated as empty; EIO/corrupt JSON throws. */
export async function loadRunHistoryStrict(): Promise<Record<string, CronRunRecord[]>> {
  let raw: string
  try {
    raw = await readFile(RUN_HISTORY_FILE, 'utf-8')
  } catch (err) {
    if (isEnoentError(err)) return {}
    throw err
  }
  return parseRunHistoryObject(JSON.parse(raw) as unknown)
}

export async function readArchivedCronOutput(outputFile: string): Promise<string> {
  return readFile(join(paths.cronOutputsDir, outputFile), 'utf8')
}
