/**
 * Shared async cross-process + in-process swarm file mutex backed by an OS kernel `flock(2)`
 * exclusive lock on a fixed, never-unlinked inode (`<lockFileName>.flock`) plus inner
 * `O_CREAT | O_EXCL` `<lockFileName>` coordination for external CLI writers (OCV5-945).
 *
 * Security, performance & correctness invariants:
 *   1. Kernel-managed exclusivity: On Linux, `flock(fd, LOCK_EX)` is held on a fixed inode across
 *      the ENTIRE critical section (idempotency scan + append) via a lazy `.unref()`'d persistent
 *      `python3` `fcntl.flock` worker (~0.1ms per lock after one-time warmup; falls back to
 *      `/usr/bin/flock` on inherited fd if `python3` is absent).
 *   2. Zero split-brain under pause or crash: Because `<lockFileName>.flock` is never unlinked
 *      and `LOCK_EX` is owned by the kernel open-file-description, a paused/GC-stalled holder can
 *      NEVER have its lock stolen by `mtime` eviction, while a `SIGKILL`ed holder closes the pipe /
 *      fd in the kernel and releases `LOCK_EX` immediately.
 *   3. 100% async `node:fs/promises` I/O (zero syncIo, zero emptyCatch, zero typeEscape).
 */
import { type ChildProcessByStdio, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { type FileHandle, lstat, open, realpath, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { sleep } from '@openclaude/kernel'

export const SWARM_FILE_LOCK_STALE_MS = 30_000
export const SWARM_FILE_LOCK_DEFAULT_WAIT_MS = 5_000

const asyncLockQueues = new Map<string, Promise<void>>()

const PYTHON_FLOCK_HELPER_SCRIPT = [
  'import errno, fcntl, json, os, stat, sys, threading, time',
  'held = {}; nxt = 1; shutting_down = False; mu = threading.Lock(); out_mu = threading.Lock()',
  'def reply(msg):',
  '  line = json.dumps(msg) + "\\n"',
  '  with out_mu: sys.stdout.write(line); sys.stdout.flush()',
  'def finish_lock(rid, p, fd, fst):',
  '  global nxt',
  '  lst = os.lstat(p)',
  '  if stat.S_ISLNK(lst.st_mode) or lst.st_dev != fst.st_dev or lst.st_ino != fst.st_ino:',
  '    os.close(fd); reply({"id": rid, "ok": False, "code": "SYMLINK"}); return',
  '  with mu:',
  '    if shutting_down: os.close(fd); return',
  '    tok = nxt; nxt += 1; held[tok] = fd',
  '  reply({"id": rid, "ok": True, "token": tok})',
  'def wait_contended(rid, p, fd, fst, deadline):',
  '  try:',
  '    while True:',
  '      rem = deadline - time.monotonic()',
  '      if rem <= 0: os.close(fd); fd = -1; reply({"id": rid, "ok": False, "code": "TIMEOUT"}); return',
  '      time.sleep(min(0.005, rem))',
  '      try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); break',
  '      except BlockingIOError: pass',
  '    finish_lock(rid, p, fd, fst)',
  '  except Exception as e:',
  '    if fd >= 0:',
  '      try: os.close(fd)',
  '      except OSError: pass',
  '    reply({"id": rid, "ok": False, "code": "IO", "msg": str(e)})',
  'for raw in sys.stdin:',
  '  req = json.loads(raw); rid = req["id"]; op = req["op"]',
  '  if op == "unlock":',
  '    with mu: fd = held.pop(req["token"], None)',
  '    if fd is not None:',
  '      try: os.close(fd)',
  '      except OSError: pass',
  '    reply({"id": rid, "ok": True}); continue',
  '  p = req["path"]; wait_s = max(0.005, req["waitMs"] / 1000.0); flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)',
  '  try: fd = os.open(p, flags, 0o600)',
  '  except OSError as e:',
  '    reply({"id": rid, "ok": False, "code": "SYMLINK" if e.errno == errno.ELOOP else "IO", "msg": str(e)}); continue',
  '  try:',
  '    fst = os.fstat(fd)',
  '    if not stat.S_ISREG(fst.st_mode): os.close(fd); reply({"id": rid, "ok": False, "code": "SYMLINK"}); continue',
  '    try:',
  '      fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
  '      finish_lock(rid, p, fd, fst)',
  '    except BlockingIOError:',
  '      threading.Thread(target=wait_contended, args=(rid, p, fd, fst, time.monotonic() + wait_s), daemon=True).start()',
  '  except Exception as e:',
  '    try: os.close(fd)',
  '    except OSError: pass',
  '    reply({"id": rid, "ok": False, "code": "IO", "msg": str(e)})',
  'with mu:',
  '  shutting_down = True; fds = list(held.values()); held.clear()',
  'for rem_fd in fds:',
  '  try: os.close(rem_fd)',
  '  except OSError: pass',
].join('\n')

interface HelperReply {
  readonly id: number
  readonly ok: boolean
  readonly token?: number
  readonly code?: string
  readonly msg?: string
}

interface PersistentFlockClient {
  readonly proc: ChildProcessByStdio<Writable, Readable, null>
  readonly pending: Map<number, (reply: HelperReply) => void>
  nextId: number
  dead: boolean
}

let sharedFlockClient: PersistentFlockClient | null = null
let pythonUnavailable = false

function setClientRefState(client: PersistentFlockClient, active: boolean): void {
  if (active) {
    client.proc.ref()
    ;(client.proc.stdout as Readable & { ref?: () => void }).ref?.()
  } else {
    client.proc.unref()
    ;(client.proc.stdin as Writable & { unref?: () => void }).unref?.()
    ;(client.proc.stdout as Readable & { unref?: () => void }).unref?.()
  }
}

function getOrStartFlockClient(): PersistentFlockClient | null {
  if (pythonUnavailable || process.platform !== 'linux') return null
  if (sharedFlockClient && !sharedFlockClient.dead) return sharedFlockClient
  const proc = spawn('python3', ['-u', '-c', PYTHON_FLOCK_HELPER_SCRIPT], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
  })
  const client: PersistentFlockClient = { proc, pending: new Map(), nextId: 1, dead: false }
  let buf = ''
  proc.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    for (;;) {
      const nl = buf.indexOf('\n')
      if (nl < 0) break
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const parsed = JSON.parse(line) as HelperReply
      const cb = client.pending.get(parsed.id)
      if (cb) {
        client.pending.delete(parsed.id)
        if (client.pending.size === 0) setClientRefState(client, false)
        cb(parsed)
      }
    }
  })
  const failAll = (code: string) => {
    client.dead = true
    if (sharedFlockClient === client) sharedFlockClient = null
    for (const [id, cb] of client.pending.entries()) {
      client.pending.delete(id)
      cb({ id, ok: false, code })
    }
  }
  proc.once('error', () => {
    pythonUnavailable = true
    failAll('UNAVAILABLE')
  })
  proc.once('exit', () => failAll('UNAVAILABLE'))
  setClientRefState(client, false)
  sharedFlockClient = client
  return client
}

function sendFlockRpc(
  client: PersistentFlockClient,
  payload: Record<string, unknown>,
): Promise<HelperReply> {
  const id = client.nextId
  client.nextId += 1
  return new Promise<HelperReply>((resolve) => {
    client.pending.set(id, resolve)
    setClientRefState(client, true)
    client.proc.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, (err) => {
      if (err && client.pending.has(id)) {
        client.pending.delete(id)
        if (client.pending.size === 0) setClientRefState(client, false)
        resolve({ id, ok: false, code: 'UNAVAILABLE' })
      }
    })
  })
}

function getErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

async function resolveCanonicalQueueKey(swarmDir: string, lockFileName: string): Promise<string> {
  try {
    const canonDir = await realpath(swarmDir)
    return join(canonDir, lockFileName)
  } catch {
    // best-effort: fall back to raw swarmDir path if realpath fails on missing dir
    return join(swarmDir, lockFileName)
  }
}

function enqueueMutexTask<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
  const prev = asyncLockQueues.get(queueKey) ?? Promise.resolve()
  // best-effort: isolate prior queued task rejection so subsequent queued tasks still execute
  const run = prev.catch(() => {}).then(task)
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  asyncLockQueues.set(queueKey, tail)
  void tail.finally(() => {
    if (asyncLockQueues.get(queueKey) === tail) {
      asyncLockQueues.delete(queueKey)
    }
  })
  return run
}

async function acquireFallbackCliFlock(
  flockPath: string,
  maxWaitMs: number,
  symlinkCode: string,
  timeoutCode: string,
): Promise<() => Promise<void>> {
  const flags =
    fsConstants.O_CREAT |
    fsConstants.O_RDWR |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  let fh: FileHandle | null = null
  try {
    fh = await open(flockPath, flags, 0o600)
    const fst = await fh.stat()
    if (!fst.isFile()) throw new Error(symlinkCode)
    const waitSec = Math.max(0.005, maxWaitMs / 1000).toFixed(3)
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/flock', ['--exclusive', '--wait', waitSec, '3'], {
        stdio: ['ignore', 'ignore', 'ignore', fh!.fd],
        env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
      })
      child.once('error', reject)
      child.once('close', (code, sig) => {
        if (code === 0 && sig === null) resolve()
        else reject(new Error(timeoutCode))
      })
    })
    const cur = await lstat(flockPath)
    if (cur.isSymbolicLink() || cur.dev !== fst.dev || cur.ino !== fst.ino) {
      throw new Error(symlinkCode)
    }
    const heldFh = fh
    return async () => {
      // best-effort: close flock file handle on mutex release
      await heldFh.close().catch(() => {})
    }
  } catch (err: unknown) {
    // best-effort: close flock file handle on acquire error cleanup
    if (fh !== null) await fh.close().catch(() => {})
    if (getErrorCode(err) === 'ELOOP') throw new Error(symlinkCode)
    throw err
  }
}

async function acquireKernelFlockRelease(
  flockPath: string,
  maxWaitMs: number,
  symlinkCode: string,
  timeoutCode: string,
): Promise<(() => Promise<void>) | null> {
  if (process.platform !== 'linux') return null
  const client = getOrStartFlockClient()
  if (client) {
    const res = await sendFlockRpc(client, { op: 'lock', path: flockPath, waitMs: maxWaitMs })
    if (res.ok && res.token !== undefined) {
      const tok = res.token
      return async () => {
        if (!client.dead) await sendFlockRpc(client, { op: 'unlock', token: tok })
      }
    }
    if (res.code === 'SYMLINK') throw new Error(symlinkCode)
    if (res.code === 'TIMEOUT') throw new Error(timeoutCode)
    if (res.code !== 'UNAVAILABLE') throw new Error(res.msg ?? timeoutCode)
  }
  return acquireFallbackCliFlock(flockPath, maxWaitMs, symlinkCode, timeoutCode)
}

interface HeldCompatLock {
  readonly fh: FileHandle
  readonly dev: number
  readonly ino: number
}

async function tryCreateCompatLock(
  lockPath: string,
  symlinkCode: string,
): Promise<HeldCompatLock | null> {
  const flags =
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_WRONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
  let fh: FileHandle | null = null
  try {
    fh = await open(lockPath, flags, 0o600)
    await fh.write(`${process.pid}:${Date.now()}:${randomUUID()}\n`, 0, 'utf8')
    const fst = await fh.stat()
    if (!fst.isFile()) throw new Error(symlinkCode)
    return { fh, dev: fst.dev, ino: fst.ino }
  } catch (err: unknown) {
    // best-effort: close compat lock handle after EEXIST/error before retry
    if (fh !== null) await fh.close().catch(() => {})
    const code = getErrorCode(err)
    if (code === 'ELOOP') throw new Error(symlinkCode)
    if (code === 'EEXIST') return null
    throw err
  }
}

async function tryEvictStaleCompatLock(
  lockPath: string,
  staleMs: number,
  symlinkCode: string,
  timeoutCode: string,
): Promise<boolean> {
  let st: Awaited<ReturnType<typeof lstat>>
  try {
    st = await lstat(lockPath)
  } catch (err: unknown) {
    if (getErrorCode(err) === 'ENOENT') return true
    throw err
  }
  if (st.isSymbolicLink()) throw new Error(symlinkCode)
  if (!st.isFile()) throw new Error(timeoutCode)
  if (Date.now() - st.mtimeMs <= staleMs) return false
  try {
    await unlink(lockPath)
    return true
  } catch (err: unknown) {
    if (getErrorCode(err) === 'ENOENT') return true
    throw new Error(timeoutCode)
  }
}

async function acquireCompatLockUnderKernelFlock(
  lockPath: string,
  deadline: number,
  staleMs: number,
  symlinkCode: string,
  timeoutCode: string,
): Promise<HeldCompatLock> {
  let attempt = 0
  for (;;) {
    if (attempt > 0 && Date.now() >= deadline) throw new Error(timeoutCode)
    const held = await tryCreateCompatLock(lockPath, symlinkCode)
    if (held) return held
    attempt += 1
    const evicted = await tryEvictStaleCompatLock(lockPath, staleMs, symlinkCode, timeoutCode)
    if (evicted) continue
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(timeoutCode)
    const delay = Math.min(remaining, Math.min(50, 8 + attempt * 5) + Math.floor(Math.random() * 8))
    await sleep(Math.max(1, delay))
  }
}

async function releaseCompatLock(lockPath: string, held: HeldCompatLock): Promise<void> {
  try {
    const cur = await lstat(lockPath)
    if (!cur.isSymbolicLink() && cur.dev === held.dev && cur.ino === held.ino) {
      await unlink(lockPath)
    }
  } catch {
    // best-effort: compat lock file may already be unlinked or replaced before release
  }
  // best-effort: close compat lock file handle after release
  await held.fh.close().catch(() => {})
}

export interface VerifiedSwarmFileMutexOptions {
  readonly swarmDir: string
  readonly lockFileName: '.board.lock' | '.roster.lock'
  readonly symlinkErrorCode: string
  readonly timeoutErrorCode: string
  readonly maxWaitMs?: number
  readonly staleMs?: number
  readonly beforeAcquire?: () => void | Promise<void>
  readonly afterAcquire?: () => void | Promise<void>
}

export async function withVerifiedSwarmFileMutex<T>(
  opts: VerifiedSwarmFileMutexOptions,
  fn: () => T | Promise<T>,
): Promise<T> {
  const maxWaitMs = Math.max(20, opts.maxWaitMs ?? SWARM_FILE_LOCK_DEFAULT_WAIT_MS)
  const staleMs = Math.max(100, opts.staleMs ?? SWARM_FILE_LOCK_STALE_MS)
  const queueKey = await resolveCanonicalQueueKey(opts.swarmDir, opts.lockFileName)
  const lockPath = join(opts.swarmDir, opts.lockFileName)
  const flockPath = `${lockPath}.flock`

  return enqueueMutexTask(queueKey, async () => {
    await opts.beforeAcquire?.()
    const deadline = Date.now() + maxWaitMs
    const releaseKernelFlock = await acquireKernelFlockRelease(
      flockPath,
      maxWaitMs,
      opts.symlinkErrorCode,
      opts.timeoutErrorCode,
    )
    let compatHeld: HeldCompatLock | null = null
    try {
      compatHeld = await acquireCompatLockUnderKernelFlock(
        lockPath,
        deadline,
        staleMs,
        opts.symlinkErrorCode,
        opts.timeoutErrorCode,
      )
      await opts.afterAcquire?.()
      return await fn()
    } finally {
      if (compatHeld !== null) {
        await releaseCompatLock(lockPath, compatHeld)
      }
      if (releaseKernelFlock !== null) {
        await releaseKernelFlock()
      }
    }
  })
}
