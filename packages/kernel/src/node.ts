/**
 * @openclaude/kernel/node: the part of the kernel that needs node:* (phase 3 plan v3.6 §3.1).
 *
 * - `withTrace` / `currentTrace`: the trace context of the current async flow (AsyncLocalStorage).
 *   Nested `withTrace` merges onto the outer context. Measured on Node 20 (OCV5-560,
 *   scripts/arch-measure/als-overhead.mjs): 3–4.5 % CPU on turn-path-shaped work, above the 1 % budget
 *   of plan §11.1, so the master turn path passes trace fields explicitly (child loggers) instead.
 *   Re-measure after moving to Node >= 24 (AsyncContextFrame).
 * - `stdSink`: warn/error to stderr, the rest to stdout (the gateway's split; commercial wrote
 *   everything to stdout and keeps doing so through its own sink).
 * - File artifact storage: immutable content-addressed blobs and retention, Node only.
 * - `createNodeLogger`: createLogger with these two wired in.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createLimitRegistry } from './limits/index.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { type LogRecord, type Logger, type LoggerOptions, createLogger } from './log.js'
import { type TraceContext, traceFields } from './trace.js'

export const KERNEL_NODE_ENTRY = '@openclaude/kernel/node'

const store = new AsyncLocalStorage<TraceContext>()

/** Run `fn` with `ctx` as the current trace context (merged onto an enclosing one). */
export function withTrace<T>(ctx: TraceContext, fn: () => T): T {
  const outer = store.getStore()
  return store.run(outer ? { ...outer, ...ctx } : ctx, fn)
}

export function currentTrace(): TraceContext | undefined {
  return store.getStore()
}

/** The current trace context as log fields (the `context` provider for createLogger). */
export function currentTraceFields(): Record<string, unknown> | undefined {
  return traceFields(store.getStore())
}

export function stdSink(record: LogRecord): void {
  const stream =
    record.level === 'warn' || record.level === 'error' ? process.stderr : process.stdout
  stream.write(`${record.line}\n`)
}

/** createLogger with the std sink and the ALS trace context, unless the caller passes its own. */
export function createNodeLogger(opts: Partial<LoggerOptions> = {}): Logger {
  return createLogger({ sink: stdSink, context: currentTraceFields, ...opts })
}

export interface FileArtifactStoreOptions {
  /** Private, store-owned directory. Share the store instance with its janitor. */
  rootDir: string
  limits?: { maxArtifactBytes?: number }
}

/** Reference metadata belongs to the caller, not the shared content blob. */
export type FileArtifactMeta = Readonly<Record<string, unknown>>

export interface FileArtifactPutResult<Digest extends string> {
  digest: Digest
  bytes: number
  deduplicated: boolean
  meta?: FileArtifactMeta
}

export interface FileArtifactStat<Digest extends string> {
  digest: Digest
  bytes: number
  /** Last successful put, including deduplication hits. */
  mtimeMs: number
}

export interface FileArtifactStore<Digest extends string> {
  put(data: string | Uint8Array, meta?: FileArtifactMeta): Promise<FileArtifactPutResult<Digest>>
  /** Missing blobs reject with ENOENT. */
  get(digest: string): Promise<Buffer>
  stat(digest: string): Promise<FileArtifactStat<Digest> | null>
  has(digest: string): Promise<boolean>
  /** Remove blobs last referenced before this epoch millisecond; return the count. */
  pruneOlderThan(cutoffMs: number): Promise<number>
}

const byteLimitId = 'storage.artifact.max_bytes'

function artifactLimits(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('maxArtifactBytes must be a non-negative integer')
  }
  const registry = createLimitRegistry()
  registry.register({
    id: byteLimitId,
    domain: 'storage.artifact',
    tier: 'L2_budget',
    unit: 'bytes',
    owner: 'storage',
    rationale: 'Bound the in-memory snapshot and disk write for each whole-blob put.',
    onHit: 'fail_loud',
    tunable: true,
    value,
  })
  return registry
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function publish(path: string, data: Buffer): Promise<boolean> {
  // Refresh retention on a hit, without reading or rewriting the blob.
  const now = new Date()
  try {
    await utimes(path, now, now)
    return true
  } catch (error) {
    if (!isMissing(error)) throw error
  }

  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, data, { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
  return false
}

async function prune(root: string, cutoffMs: number): Promise<number> {
  if (!Number.isFinite(cutoffMs)) throw new RangeError('Expected a finite cutoffMs')
  const buckets = await readdir(root, { withFileTypes: true }).catch(error => {
    if (isMissing(error)) return []
    throw error
  })
  let removed = 0
  for (const bucket of buckets) {
    if (!bucket.isDirectory() || !/^[a-f0-9]{2}$/.test(bucket.name)) continue
    const dir = join(root, bucket.name)
    for (const file of await readdir(dir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.startsWith(bucket.name) || !/^[a-f0-9]{64}$/.test(file.name)) {
        continue
      }
      const path = join(dir, file.name)
      if ((await stat(path)).mtimeMs < cutoffMs) {
        await unlink(path)
        removed++
      }
    }
  }
  return removed
}

/**
 * Node-only content-addressed file store. The protocol owner supplies its
 * branded digest parser; filesystem layout and atomic publication live here.
 */
export function createFileArtifactStore<Digest extends string>(
  { rootDir, limits }: FileArtifactStoreOptions,
  parseDigest: (input: string) => Digest,
): FileArtifactStore<Digest> {
  const root = resolve(rootDir)
  const registry = artifactLimits(limits?.maxArtifactBytes ?? 64 * 1024 * 1024)

  function pathFor(digest: Digest) {
    // Even a permissive parser must never be able to supply a path segment.
    if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
      throw new TypeError('Invalid ArtifactDigest')
    }
    const hex = digest.slice('sha256:'.length)
    return join(root, hex.slice(0, 2), hex)
  }

  // Serialize publication and pruning within this store. Reads need no lock:
  // rename makes only complete blobs visible.
  let pending = Promise.resolve()
  function mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation)
    pending = result.then(() => undefined, () => undefined)
    return result
  }

  async function put(data: string | Uint8Array, meta?: FileArtifactMeta): Promise<FileArtifactPutResult<Digest>> {
    const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
    const decision = registry.enforce(byteLimitId, bytes)
    if (decision.exceeded) {
      throw new RangeError(`${byteLimitId}: ${bytes} bytes exceeds ${decision.cap}`)
    }
    // Snapshot before yielding: a caller may reuse its buffer immediately.
    const snapshot = Buffer.from(data)
    const digest = parseDigest('sha256:' + createHash('sha256').update(snapshot).digest('hex'))
    const deduplicated = await mutate(() => publish(pathFor(digest), snapshot))
    return { digest, bytes, deduplicated, ...(meta === undefined ? {} : { meta }) }
  }

  async function inspect(input: string): Promise<FileArtifactStat<Digest> | null> {
    const digest = parseDigest(input)
    try {
      const { size, mtimeMs } = await stat(pathFor(digest))
      return { digest, bytes: size, mtimeMs }
    } catch (error) {
      if (isMissing(error)) return null
      throw error
    }
  }

  return {
    put,
    async get(input) {
      return readFile(pathFor(parseDigest(input)))
    },
    stat: inspect,
    async has(input) {
      return (await inspect(input)) !== null
    },
    pruneOlderThan: cutoffMs => mutate(() => prune(root, cutoffMs)),
  }
}
