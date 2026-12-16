import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createLimitRegistry } from '@openclaude/kernel'
import { ArtifactDigest } from '@openclaude/protocol/ocp'

export interface ArtifactStoreOptions {
  /** Private, store-owned directory. Share the store instance with its janitor. */
  rootDir: string
  limits?: { maxArtifactBytes?: number }
}

/** Reference metadata belongs to the caller, not the shared content blob. */
export type ArtifactMeta = Readonly<Record<string, unknown>>

export interface ArtifactPutResult {
  digest: ArtifactDigest
  bytes: number
  deduplicated: boolean
  meta?: ArtifactMeta
}

export interface ArtifactStat {
  digest: ArtifactDigest
  bytes: number
  /** Last successful put, including deduplication hits. */
  mtimeMs: number
}

export interface ArtifactStore {
  put(data: string | Uint8Array, meta?: ArtifactMeta): Promise<ArtifactPutResult>
  /** Missing blobs reject with ENOENT. */
  get(digest: string): Promise<Buffer>
  stat(digest: string): Promise<ArtifactStat | null>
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

export function createArtifactStore({ rootDir, limits }: ArtifactStoreOptions): ArtifactStore {
  const root = resolve(rootDir)
  const registry = artifactLimits(limits?.maxArtifactBytes ?? 64 * 1024 * 1024)

  function pathFor(digest: ArtifactDigest) {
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

  async function put(data: string | Uint8Array, meta?: ArtifactMeta): Promise<ArtifactPutResult> {
    const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength
    const decision = registry.enforce(byteLimitId, bytes)
    if (decision.exceeded) {
      throw new RangeError(`${byteLimitId}: ${bytes} bytes exceeds ${decision.cap}`)
    }
    // Snapshot before yielding: a caller may reuse its buffer immediately.
    const snapshot = Buffer.from(data)
    const digest = ArtifactDigest('sha256:' + createHash('sha256').update(snapshot).digest('hex'))
    const deduplicated = await mutate(() => publish(pathFor(digest), snapshot))
    return { digest, bytes, deduplicated, ...(meta === undefined ? {} : { meta }) }
  }

  async function inspect(input: string): Promise<ArtifactStat | null> {
    const digest = ArtifactDigest(input)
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
      return readFile(pathFor(ArtifactDigest(input)))
    },
    stat: inspect,
    async has(input) {
      return (await inspect(input)) !== null
    },
    pruneOlderThan: cutoffMs => mutate(() => prune(root, cutoffMs)),
  }
}
