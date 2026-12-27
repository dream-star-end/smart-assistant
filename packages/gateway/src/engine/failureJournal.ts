/** Private per-gateway spool, independent of the turn tape, provider process,
 * remote generation and the success/failure of master persistence. */
import { constants, mkdtempSync, rmSync } from 'node:fs'
import { lstat, mkdir, open, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { paths } from '@openclaude/storage/paths'
import { useIsolatedFailureJournal } from '../gatewayRuntimeSettings.js'
import { createLogger } from '../logger.js'

const log = createLogger({ module: 'engineFailureJournal' })
const FLAGS = constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY |
  constants.O_NOFOLLOW | constants.O_NONBLOCK

export class FailureJournal {
  private tail = Promise.resolve()
  private pending = 0
  private warnAfter = 0

  constructor(
    readonly directory: string,
    private readonly maxBytes = 4 * 1024 * 1024,
  ) {}

  /** Only pre-projected records from failureEvidence. Never take an Error,
   * argv, a wire frame or runner options here. Bound queued memory too. */
  append(line: string): void {
    const bytes = Buffer.byteLength(line)
    if (this.pending >= 256 || bytes > Math.min(16_384, this.maxBytes)) {
      this.warn('capacity', line)
      return
    }
    this.pending++
    this.tail = this.tail.then(() => this.write(line, bytes))
      .catch(() => this.warn('write', line))
      .finally(() => { this.pending-- })
  }

  drain(): Promise<void> { return this.tail }

  private warn(reason: string, evidence: string): void {
    if (Date.now() < this.warnAfter) return
    this.warnAfter = Date.now() + 60_000
    try {
      log.warn('engine failure journal unavailable', { reason, evidence })
    } catch {
      // Even a broken logging sink must not poison subsequent writes.
      return
    }
  }

  private async write(line: string, bytes: number): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const dir = await lstat(this.directory)
    if (!dir.isDirectory() || (dir.mode & 0o077)) throw new Error('UNSAFE_EVIDENCE_DIRECTORY')
    const path = (i: number) => join(this.directory, `failures.${i}.jsonl`)
    for (let pass = 0; pass < 2; pass++) {
      const fd = await open(path(0), FLAGS, 0o600)
      try {
        const stat = await fd.stat()
        if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)) {
          throw new Error('UNSAFE_EVIDENCE_FILE')
        }
        if (stat.size + bytes <= this.maxBytes) {
          await fd.appendFile(line)
          await fd.datasync()
          return
        }
      } finally {
        await fd.close()
      }
      // Rename over the oldest generation; never truncate an open file.
      for (let i = 3; i > 0; i--) {
        try { await rename(path(i - 1), path(i)) } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        }
      }
    }
    throw new Error('EVIDENCE_ROTATION_FAILED')
  }
}

function defaultJournalDirectory(): string {
  // node:test inherits OPENCLAUDE_HOME, including when an individual file is
  // run without the gateway fixture. Never put synthetic failures in that spool.
  if (!useIsolatedFailureJournal()) return join(paths.logsDir, 'engine-failures')
  const dir = mkdtempSync(join(tmpdir(), 'oc-test-engine-failures-'))
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export const engineFailureJournal = new FailureJournal(defaultJournalDirectory())
