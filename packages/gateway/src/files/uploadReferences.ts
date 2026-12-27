/** Shared read-only reference evidence for retention and upload admission.
 * A partial or container-local result cannot authorize deletion. */
import { constants as fsConstants } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { join } from 'node:path'
import { createLimitRegistry } from '@openclaude/kernel'
import type { scanRecentClientSessionMessages } from '@openclaude/storage'
import { hasContainerIdentity } from '../contracts/containerIdentity.js'
import { hostIdentitySettings } from '../settings/containerRuntime.js'

export const PUBLISHED_NAME = /^[a-f0-9]{64}\.[a-z0-9]{1,32}$/
const MEDIA_REF = /(?:\/api\/media\/|\/uploads\/)([A-Za-z0-9._-]+)/g
const limits = createLimitRegistry()
limits.registerMany([
  {
    id: 'gateway.upload_reference_scan.max_jsonl_files', domain: 'gateway.upload_reference_scan', owner: 'gateway',
    value: 20_000, unit: 'files', tier: 'L2_budget', onHit: 'fail_loud',
    rationale: 'Incomplete traversal must retain uploaded media if the file budget is reached.',
  },
  {
    id: 'gateway.upload_reference_scan.max_jsonl_bytes', domain: 'gateway.upload_reference_scan', owner: 'gateway',
    value: 32 * 1024 * 1024, unit: 'bytes', tier: 'L2_budget', onHit: 'fail_loud',
    rationale: 'Refuse to certify a reference scan if any JSONL file exceeds the per-file budget.',
  },
  {
    id: 'gateway.upload_reference_scan.max_walk_depth', domain: 'gateway.upload_reference_scan', owner: 'gateway',
    value: 6, unit: 'directories', tier: 'L2_budget', onHit: 'fail_loud',
    rationale: 'Bound traversal beneath the allowed root; deeper trees remain uncertified.',
  },
])
const MAX_JSONL_FILES = limits.resolve('gateway.upload_reference_scan.max_jsonl_files')
const MAX_JSONL_BYTES = limits.resolve('gateway.upload_reference_scan.max_jsonl_bytes')
const MAX_WALK_DEPTH = limits.resolve('gateway.upload_reference_scan.max_walk_depth')
const READ_CHUNK_BYTES = 256 * 1024
// Longer than /api/media/ + 64 hex + dot + 32 extension characters.
const REF_OVERLAP_BYTES = 256

export interface RefScan {
  names: Set<string>
  complete: boolean
}

export function collectMediaNames(text: string, into: Set<string>): void {
  MEDIA_REF.lastIndex = 0
  for (const match of text.matchAll(MEDIA_REF)) {
    const name = match[1]
    if (PUBLISHED_NAME.test(name)) into.add(name)
  }
}

export async function safeLstat(path: string): Promise<Stats | null> {
  try {
    return await lstat(path)
  } catch {
    return null
  }
}

export async function readReachedSize(size: number, pull: () => Promise<number>): Promise<boolean> {
  let off = 0
  while (off < size) {
    const n = await pull()
    if (n <= 0) return false
    off += n
  }
  return true
}

async function readCapped(path: string, into: Set<string>): Promise<boolean> {
  const st = await safeLstat(path)
  if (!st?.isFile() || st.size > MAX_JSONL_BYTES) return false
  let fd: Awaited<ReturnType<typeof open>> | undefined
  let complete = false
  try {
    const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    fd = handle
    const opened = await handle.stat()
    if (!opened.isFile() || opened.size > MAX_JSONL_BYTES) return false
    const buf = Buffer.alloc(Math.min(READ_CHUNK_BYTES, opened.size))
    let off = 0
    let tail = ''
    complete = await readReachedSize(opened.size, async () => {
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, opened.size - off), off)
      if (bytesRead <= 0) return 0
      off += bytesRead
      const text = tail + buf.toString('utf8', 0, bytesRead)
      collectMediaNames(text, into)
      tail = text.slice(-REF_OVERLAP_BYTES)
      await yieldToEventLoop()
      return bytesRead
    })
  } catch {
    complete = false
  } finally {
    try {
      await fd?.close()
    } catch {
      complete = false
    }
  }
  return complete
}

/**
 * Walk recent jsonl files. Symlinks are not followed. `uploads` and
 * `generated` directories are skipped. Hitting the file cap or an oversized
 * file marks the scan incomplete.
 */
export async function scanJsonlTree(root: string, into: Set<string>): Promise<boolean> {
  let complete = true
  let visited = 0
  const stack: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) break
    if (current.depth > MAX_WALK_DEPTH) {
      complete = false
      continue
    }
    try {
      for await (const entry of await opendir(current.dir)) {
        if (entry.isSymbolicLink()) continue
        const path = join(current.dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === 'uploads' || entry.name === 'generated') continue
          stack.push({ dir: path, depth: current.depth + 1 })
          continue
        }
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
        visited++
        if (visited > MAX_JSONL_FILES) return false
        if (!await readCapped(path, into)) complete = false
      }
    } catch {
      complete = false
    }
  }
  return complete
}

export function bindUploadReferenceScan(readMessages: typeof scanRecentClientSessionMessages) {
  return async function scanRefsForUploads(opts: {
    userId: string | null
    sessionsDb: string
    sinceMs: number
    jsonlRoots: string[]
  }): Promise<RefScan> {
    const names = new Set<string>()
    // A container cannot see the master's authoritative recent sessions.
    const dbOk = !hasContainerIdentity(hostIdentitySettings()) && await readMessages({
      sessionsDb: opts.sessionsDb, userId: opts.userId, sinceMs: opts.sinceMs,
    }, body => collectMediaNames(body, names))
    let jsonlOk = true
    for (const root of opts.jsonlRoots) {
      if (!await scanJsonlTree(root, names)) jsonlOk = false
    }
    return { names, complete: dbOk && jsonlOk }
  }
}
