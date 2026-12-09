/**
 * ToolBrokerServer durable-WAL file I/O (OCV5-1153 P1-5a).
 *
 * Extracted from toolBroker.ts (file-size ratchet) — owns every disk touch of the idempotency
 * WAL:
 *   • async `node:fs/promises` hot path (default) with a per-`idempotencyKey` Promise serial
 *     queue: same-key `writeAttempt → writeResult` (and disk WAL reads) run strictly in
 *     submission order, different keys run fully concurrently;
 *   • legacy synchronous `node:fs` path kept 1:1 as the `OC_TOOL_BROKER_SYNC_WAL=1` rollback;
 *   • `shutdown()` drains every in-flight WAL op so a graceful exit never leaves a half-written
 *     attempt/result.
 *
 * Generic over the record shapes so this module needs no import from toolBroker.ts (no cycle).
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { type FileHandle, lstat, open, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const SAFE_WAL_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/

export function walSafeKey(idempotencyKey: string): string {
  if (SAFE_WAL_KEY_RE.test(idempotencyKey)) {
    return idempotencyKey
  }
  return createHash('sha256').update(idempotencyKey, 'utf8').digest('hex')
}

export type WalJsonRead<T> = { readonly exists: boolean; readonly data?: T; readonly corrupt?: boolean }

function fsyncDirSync(dirPath: string): void {
  let dirFd: number | undefined
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0)
    dirFd = openSync(dirPath, flags)
    fsyncSync(dirFd)
  } finally {
    if (dirFd !== undefined) closeSync(dirFd)
  }
}

export async function fsyncDirAsync(dirPath: string): Promise<void> {
  let dirHandle: FileHandle | undefined
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0)
    dirHandle = await open(dirPath, flags)
    await dirHandle.sync()
  } finally {
    if (dirHandle !== undefined) await dirHandle.close()
  }
}

function writeAllSync(fd: number, buf: Buffer): void {
  let offset = 0
  while (offset < buf.length) {
    offset += writeSync(fd, buf, offset, buf.length - offset)
  }
}

function readRegularJsonFileSync<T>(filePath: string): WalJsonRead<T> {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(filePath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { exists: false }
    throw err
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { exists: true, corrupt: true }
  }
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as T
    return { exists: true, data: parsed }
  } catch {
    return { exists: true, corrupt: true }
  }
}

async function readRegularJsonFileAsync<T>(filePath: string): Promise<WalJsonRead<T>> {
  let stat: Stats
  try {
    stat = await lstat(filePath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { exists: false }
    throw err
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { exists: true, corrupt: true }
  }
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as T
    return { exists: true, data: parsed }
  } catch {
    return { exists: true, corrupt: true }
  }
}

interface WalRecord {
  readonly idempotencyKey: string
}

/** External durable adapter shape (hot-path methods may be sync or async). */
export interface WalIoAdapter<A extends WalRecord, R extends WalRecord> {
  writeAttempt(record: A): 'created' | 'exists' | Promise<'created' | 'exists'>
  writeResult(record: R): void | Promise<void>
}

export interface BrokerWalIoOptions<A extends WalRecord, R extends WalRecord> {
  readonly walDir?: string
  readonly syncWal: boolean
  readonly adapter?: WalIoAdapter<A, R>
}

const OPEN_NEW_FLAGS =
  fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0) | fsConstants.O_WRONLY

export class BrokerWalIo<A extends WalRecord, R extends WalRecord> {
  private readonly queues = new Map<string, Promise<void>>()
  private readonly walDir?: string
  private readonly syncWal: boolean
  private readonly adapter?: WalIoAdapter<A, R>

  constructor(opts: BrokerWalIoOptions<A, R>) {
    this.walDir = opts.walDir
    this.syncWal = opts.syncWal
    this.adapter = opts.adapter
  }

  /**
   * Per-`idempotencyKey` Promise serial queue. The queue tail never rejects; the returned promise
   * carries the op result (or rejection).
   */
  enqueue<T>(idempotencyKey: string, op: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(idempotencyKey) ?? Promise.resolve()
    const next = prev.then(op, op)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.queues.set(idempotencyKey, tail)
    void tail.then(() => {
      if (this.queues.get(idempotencyKey) === tail) this.queues.delete(idempotencyKey)
    })
    return next
  }

  /** Drains all in-flight ops (including ops enqueued while draining). Safe to call repeatedly. */
  async shutdown(): Promise<void> {
    while (this.queues.size > 0) {
      await Promise.allSettled([...this.queues.values()])
      await Promise.resolve()
    }
  }

  /** Number of idempotency keys with pending WAL ops (observability / tests). */
  get pendingKeyCount(): number {
    return this.queues.size
  }

  readJson<T>(idempotencyKey: string, filePath: string): Promise<WalJsonRead<T>> {
    return this.enqueue(idempotencyKey, async () =>
      this.syncWal ? readRegularJsonFileSync<T>(filePath) : await readRegularJsonFileAsync<T>(filePath),
    )
  }

  writeAttempt(record: A): Promise<'created' | 'exists'> {
    return this.enqueue(record.idempotencyKey, async () => {
      if (this.adapter !== undefined) {
        return await this.adapter.writeAttempt(record)
      }
      return this.syncWal ? this.writeAttemptSync(record) : await this.writeAttemptAsync(record)
    })
  }

  writeResult(record: R): Promise<void> {
    return this.enqueue(record.idempotencyKey, async () => {
      if (this.adapter !== undefined) {
        await this.adapter.writeResult(record)
        return
      }
      if (this.syncWal) {
        this.writeResultSync(record)
        return
      }
      await this.writeResultAsync(record)
    })
  }

  private async writeAttemptAsync(record: A): Promise<'created' | 'exists'> {
    if (this.walDir === undefined) return 'created'
    const attemptPath = join(this.walDir, `${walSafeKey(record.idempotencyKey)}.attempt.json`)
    let fh: FileHandle
    try {
      fh = await open(attemptPath, OPEN_NEW_FLAGS, 0o600)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        return 'exists'
      }
      throw err
    }
    try {
      await fh.writeFile(Buffer.from(JSON.stringify(record), 'utf8'))
      await fh.sync()
    } finally {
      await fh.close()
    }
    await fsyncDirAsync(this.walDir)
    return 'created'
  }

  private async writeResultAsync(record: R): Promise<void> {
    if (this.walDir === undefined) return
    const safeKey = walSafeKey(record.idempotencyKey)
    const resultPath = join(this.walDir, `${safeKey}.result.json`)
    const tmpPath = join(this.walDir, `.${safeKey}.${randomUUID()}.tmp`)
    let fh: FileHandle | undefined
    try {
      fh = await open(tmpPath, OPEN_NEW_FLAGS, 0o600)
      await fh.writeFile(Buffer.from(JSON.stringify(record), 'utf8'))
      await fh.sync()
      await fh.close()
      fh = undefined
      await rename(tmpPath, resultPath)
      await fsyncDirAsync(this.walDir)
    } catch (err) {
      if (fh !== undefined) {
        try {
          await fh.close()
        } catch {
          // Ignore close failure on cleanup path.
        }
      }
      try {
        await unlink(tmpPath)
      } catch {
        // Ignore temp cleanup failure.
      }
      throw err
    }
  }

  private writeAttemptSync(record: A): 'created' | 'exists' {
    if (this.walDir === undefined) return 'created'
    const attemptPath = join(this.walDir, `${walSafeKey(record.idempotencyKey)}.attempt.json`)
    let fd: number
    try {
      fd = openSync(attemptPath, OPEN_NEW_FLAGS, 0o600)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        return 'exists'
      }
      throw err
    }
    try {
      writeAllSync(fd, Buffer.from(JSON.stringify(record), 'utf8'))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    fsyncDirSync(this.walDir)
    return 'created'
  }

  private writeResultSync(record: R): void {
    if (this.walDir === undefined) return
    const safeKey = walSafeKey(record.idempotencyKey)
    const resultPath = join(this.walDir, `${safeKey}.result.json`)
    const tmpPath = join(this.walDir, `.${safeKey}.${randomUUID()}.tmp`)
    let fd: number | undefined
    try {
      fd = openSync(tmpPath, OPEN_NEW_FLAGS, 0o600)
      writeAllSync(fd, Buffer.from(JSON.stringify(record), 'utf8'))
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(tmpPath, resultPath)
      fsyncDirSync(this.walDir)
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close failure on cleanup path.
        }
      }
      try {
        unlinkSync(tmpPath)
      } catch {
        // Ignore temp cleanup failure.
      }
      throw err
    }
  }
}
