/**
 * Derived, disposable candidate hints for exact machine references in Core.
 * Never put an ID, filename or note text in the sidecar or in MEMORY.md.
 * A match may only prioritize a file ALREADY in the authorized index window;
 * callers must verify the reference against the current, eligible original.
 */
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { atomicWriteJson, sha256Hex } from '@openclaude/kernel'
import { scanMemoryContent } from './memoryShared.js'

const pathFor = (index: string) => join(dirname(index), '.memory-refs-v1.json')
const tag = (index: string, kind: 'id' | 'file', value: string) =>
  sha256Hex(index + '\0' + kind + ':' + value).slice(0, 32)
const validTag = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const references = /\b(?:[a-z]{3,12}-\d{3,9}|[a-f0-9]{8,40})\b/gi

/** Same bounded tokenizer for indexing, probing and live verification. */
export function memoryReferenceIds(text: string): Set<string> {
  const ids = new Set<string>()
  for (const [id] of text.matchAll(references)) {
    if (/[a-z]/i.test(id) && /\d/.test(id)) ids.add(id.toLowerCase())
    if (ids.size === 8) break
  }
  return ids
}

type Rows = Record<string, string[]>

// Repeated identifier queries need only one metadata check in parallel with
// MEMORY.md, not another open/stat/read/close cycle. Never cache originals.
const snapshots = new Map<string, { stamp: string; rows: Rows; until: number }>()
const stamp = (st: BigIntStats) => [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size, st.nlink].join(':')

async function queryRows(index: string): Promise<Rows> {
  const scope = sha256Hex(index)
  const prior = snapshots.get(scope)
  if (prior && prior.until > Date.now()) {
    const st = await lstat(pathFor(index), { bigint: true })
    if (st.isFile() && stamp(st) === prior.stamp) return prior.rows
  }
  return readRows(index, scope)
}

async function readRows(index: string, scope?: string): Promise<Rows> {
  // Keep even a damaged or untrusted sidecar within one bounded read.
  const file = await open(pathFor(index), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await file.stat({ bigint: true })
    if (!st.isFile() || st.nlink !== 1n || st.size < 2n || st.size > 96n * 1024n) return {}
    const bytes = Buffer.alloc(Number(st.size))
    if ((await file.read(bytes)).bytesRead !== bytes.length) return {}
    const data = JSON.parse(bytes.toString('utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
    const entries = Object.entries(data)
    if (entries.length > 256) return {}
    for (const [key, ids] of entries) {
      if (!validTag(key) || !Array.isArray(ids) || ids.length > 8 || !ids.every(validTag)) return {}
    }
    if (scope) {
      snapshots.set(scope, { stamp: stamp(st), rows: data, until: Date.now() + 300_000 })
      while (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value!)
    }
    return data
  } finally {
    await file.close()
  }
}

/** Queries without a machine reference do not touch the sidecar. No repairs on read. */
export async function memoryReferenceCandidates(index: string, wanted: ReadonlySet<string>) {
  if (!wanted.size) return null
  const rows: Rows = await queryRows(index).catch(() => ({}))
  const ids = new Set([...wanted].map(id => tag(index, 'id', id)))
  const hits = new Set<string>()
  for (const [key, tokens] of Object.entries(rows)) {
    if (tokens.some(token => ids.has(token))) hits.add(key)
  }
  return hits.size ? (file: string) => hits.has(tag(index, 'file', file)) : null
}

/** Called under the existing writer lock. Piggyback on bytes already being
 * parsed; never walk the directory again or retain the bodies in a map. */
export function collectMemoryReferences(index: string) {
  const rows: Rows = {}
  let count = 0
  return {
    add(file: string, content: string, body: string) {
      if (count >= 256) return
      const ids = memoryReferenceIds(body.slice(0, 2048))
      if (!ids.size || !scanMemoryContent(content).ok) return
      rows[tag(index, 'file', file)] = [...ids].map(id => tag(index, 'id', id))
      count++
    },
    async save(mode: 'replace' | 'append') {
      if (mode === 'append' && !count) return
      try {
        const prior = await readRows(index).catch(() => ({}))
        // ADD-only learning cannot trigger reconciliation or rewrite existing notes.
        const next = mode === 'append'
          ? Object.fromEntries(Object.entries({ ...prior, ...rows }).slice(0, 256))
          : rows
        if (JSON.stringify(next) !== JSON.stringify(prior))
          await atomicWriteJson(pathFor(index), next, { indent: 0, mode: 0o600, createDir: false })
      } catch {
        // Missing/invalid cache is equivalent to no extra cold candidates.
        // Never fail or roll back a successful authoritative memory write.
        return
      }
    },
  }
}
