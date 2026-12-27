/**
 * Priority hints only, never model payloads or general retry requests.
 * An item is consumed durably BEFORE I/O. Only an authenticated, unambiguous
 * pre-dispatch refusal can reinsert it. A crash or unknown outcome cannot.
 */
import { existsSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteJson, createLimitRegistry, sha256Hex } from '@openclaude/kernel'
import { acquireKernelFileLock } from '@openclaude/storage'

export class UndispatchedConsolidation extends Error {
  constructor() {
    super('AUTO_DREAM_ENHANCED_DEFERRED')
  }
}

const limits = createLimitRegistry()
const budget = (key: string, unit: string, value: number, rationale: string) => {
  const id = `auto_dream.deferred.${key}`
  limits.register({
    id, unit, value, rationale, domain: 'auto_dream.deferred', tier: 'L2_budget',
    owner: 'gateway-memory', onHit: 'backpressure',
  })
  return limits.resolve(id)
}

export const deferredLifetime = budget('lifetime', 'ms', 7 * 86_400_000,
  'Expire outstanding priority after one week without extending it on subsequent refusals')
export const deferredCapacity = budget('capacity', 'entries', 16,
  'Retain at most four default daily L2 call budgets of opaque priority hints per agent')

export const deferredFilename = 'semantic-deferred.json'
type Entry = { key: string; since: number }
type Version = { file: string; sha256: string }
type Options = {
  agentId: string
  userId?: string
  agentDir: string
  model?: string
  enhanced?: true
  authorizationEpoch?: string
  isStillAuthorized?: () => Promise<boolean>
}

/** Scope, authorization incarnation and exact source set all enter one digest.
 * No names, IDs, prompts, plaintext, access grants or attempt IDs are stored. */
export function deferredKey(opts: Options, kind: 'merge' | 'distill', sources: Version[]): string {
  return sha256Hex(JSON.stringify([
    'core-l2-v1', opts.agentId, opts.userId, opts.model, opts.authorizationEpoch, kind,
    sources.map(({ file, sha256 }) => [file, sha256] as const).sort(([a], [b]) => a.localeCompare(b)),
  ]))
}

async function editEntries<T>(
  file: string, now: number, edit: (entries: Entry[]) => T,
): Promise<T> {
  const lockFile = `${file}.lock`
  try {
    if (!(await lstat(lockFile)).isFile()) throw new Error('AUTO_DREAM_INVALID_DEFERRED_LOCK')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }
  const lock = await acquireKernelFileLock(lockFile)
  try {
    let entries: Entry[] = []
    let before = '[]'
    try {
      const stat = await lstat(file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > deferredCapacity * 256)
        throw new Error('AUTO_DREAM_INVALID_DEFERRED_FILE')
      const raw: unknown = JSON.parse(await readFile(file, 'utf8'))
      if (!Array.isArray(raw)) throw new Error('AUTO_DREAM_INVALID_DEFERRED_FILE')
      before = JSON.stringify(raw)
      for (const row of raw) {
        if (entries.length === deferredCapacity) break
        if (typeof row?.key !== 'string' || !/^[a-f0-9]{64}$/.test(row.key) ||
            !Number.isSafeInteger(row.since) || row.since > now || now - row.since >= deferredLifetime ||
            entries.some((e) => e.key === row.key)) continue
        entries.push({ key: row.key, since: row.since })
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
    const result = edit(entries)
    if (JSON.stringify(entries) !== before) await atomicWriteJson(file, entries)
    return result
  } finally {
    await lock.release()
  }
}

export async function openDeferredPriority(opts: Options, valid: Set<string>, now: number) {
  const file = join(opts.agentDir, deferredFilename)
  const enabled = Boolean(opts.enhanced && opts.authorizationEpoch?.trim() &&
    opts.userId && opts.model && opts.isStillAuthorized)
  // Ordinary non-enhanced runs without prior hints must incur no queue writes.
  const hasQueue = existsSync(file)
  if ((enabled || hasQueue) && !(await lstat(opts.agentDir)).isDirectory())
    throw new Error('AUTO_DREAM_INVALID_DEFERRED_ROOT')
  const rows: Entry[] = !enabled && !hasQueue ? [] : await editEntries(file, now, (entries) => {
    for (let i = entries.length - 1; i >= 0; --i) {
      if (!enabled || !valid.has(entries[i]!.key)) entries.splice(i, 1)
    }
    return entries
  })
  const order = new Map(rows.map((entry, index) => [entry.key, index] as const))
  return {
    rank: (key: string) => order.get(key) ?? deferredCapacity,
    queued: (key: string) => order.has(key),
    async claim(key: string) {
      if (!order.has(key)) return true
      return editEntries(file, now, (entries) => {
        const index = entries.findIndex((entry) => entry.key === key)
        if (index < 0) return false
        entries.splice(index, 1)
        return true
      })
    },
    async defer(key: string) {
      if (!enabled || !valid.has(key)) return false
      const since = rows.find((e) => e.key === key)?.since ?? now
      return editEntries(file, now, (entries) => {
        if (entries.some((e) => e.key === key)) return true
        if (entries.length >= deferredCapacity) return false
        entries.push({ key, since })
        return true
      })
    },
    async invalidate() {
      if (existsSync(file)) await editEntries(file, now, (entries) => { entries.length = 0 })
    },
  }
}
