import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

// =============================================================================
// Cross-Process flock Write Lock (os.tmpdir()/oc-hash-edit-locks/<sha256>.lock)
// =============================================================================

const LOCK_DIR_NAME = 'oc-hash-edit-locks'
const DEFAULT_LOCK_TIMEOUT_MS = 15_000
const STALE_DIR_LOCK_MS = 60_000

export function resolveCanonicalLockTarget(filePath: string): string {
  const abs = path.resolve(filePath)
  try {
    return fs.realpathSync(abs)
  } catch {
    const parent = path.dirname(abs)
    try {
      return path.join(fs.realpathSync(parent), path.basename(abs))
    } catch {
      return abs
    }
  }
}

export function getFileLockPath(filePath: string): string {
  const canonical = resolveCanonicalLockTarget(filePath)
  const hash = createHash('sha256').update(canonical, 'utf8').digest('hex')
  return path.join(os.tmpdir(), LOCK_DIR_NAME, `${hash}.lock`)
}

const PYTHON_FLOCK_HELPER_SCRIPT = `
import fcntl, json, os, sys, threading, time

held = {}
cancelled = set()
mu = threading.Lock()
out_mu = threading.Lock()

def send(obj):
    line = json.dumps(obj, separators=(",", ":")) + "\\n"
    with out_mu:
        sys.stdout.write(line)
        sys.stdout.flush()

def acquire_worker(req_id, lock_path, timeout_ms):
    fd = None
    try:
        os.makedirs(os.path.dirname(lock_path), mode=0o700, exist_ok=True)
        fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        deadline = time.monotonic() + (timeout_ms / 1000.0)
        while True:
            with mu:
                if req_id in cancelled:
                    cancelled.discard(req_id)
                    os.close(fd)
                    fd = None
                    send({"id": req_id, "ok": False, "error": "Lock cancelled"})
                    return
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    with mu:
                        cancelled.discard(req_id)
                    os.close(fd)
                    fd = None
                    send({"id": req_id, "ok": False, "error": f"Timed out acquiring flock after {timeout_ms}ms"})
                    return
                time.sleep(0.005)
        with mu:
            if req_id in cancelled:
                cancelled.discard(req_id)
                was_cancelled = True
            else:
                held[req_id] = fd
                was_cancelled = False
        if was_cancelled:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
            os.close(fd)
            fd = None
            send({"id": req_id, "ok": False, "error": "Lock cancelled"})
            return
        fd = None
        send({"id": req_id, "ok": True})
    except Exception as exc:
        with mu:
            cancelled.discard(req_id)
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        send({"id": req_id, "ok": False, "error": str(exc)})

for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    try:
        msg = json.loads(raw)
    except Exception:
        continue
    op = msg.get("op")
    req_id = msg.get("id")
    if op == "lock":
        t = threading.Thread(
            target=acquire_worker,
            args=(req_id, msg["path"], int(msg.get("timeoutMs", 15000))),
            daemon=True,
        )
        t.start()
    elif op == "unlock":
        with mu:
            fd = held.pop(req_id, None)
            if fd is None:
                cancelled.add(req_id)
        if fd is not None:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(fd)
            except OSError:
                pass
        send({"id": req_id, "ok": True})
`.trim()

interface HelperPendingRequest {
  resolve: () => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface RefableStream {
  ref?: () => void
  unref?: () => void
}

class PythonFlockClient {
  private child: ChildProcess
  private nextId = 1
  private buffer = ''
  private pending = new Map<number, HelperPendingRequest>()
  private heldIds = new Set<number>()
  private closed = false

  constructor() {
    this.child = spawn('python3', ['-u', '-c', PYTHON_FLOCK_HELPER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'ignore'],
    })

    this.child.stdout?.setEncoding('utf8')
    this.child.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk
      let nl = this.buffer.indexOf('\n')
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl).trim()
        this.buffer = this.buffer.slice(nl + 1)
        if (line.length > 0) {
          this.handleResponseLine(line)
        }
        nl = this.buffer.indexOf('\n')
      }
    })

    this.child.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        pythonFlockUnavailable = true
      }
      this.handleCrash(err)
    })

    this.child.once('exit', (code, signal) => {
      this.handleCrash(
        new Error(
          `python3 flock helper exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
        ),
      )
    })

    this.updateRef()
  }

  private updateRef(): void {
    if (this.closed) return
    const active = this.pending.size > 0 || this.heldIds.size > 0
    const stdoutRef = this.child.stdout as unknown as RefableStream | null
    const stdinRef = this.child.stdin as unknown as RefableStream | null
    if (active) {
      this.child.ref?.()
      stdoutRef?.ref?.()
      stdinRef?.ref?.()
      this.child.stdout?.resume()
    } else {
      this.child.stdout?.pause()
      stdoutRef?.unref?.()
      stdinRef?.unref?.()
      this.child.unref?.()
    }
  }

  private handleResponseLine(line: string): void {
    let parsed: { id?: number; ok?: boolean; error?: string }
    try {
      parsed = JSON.parse(line) as {
        id?: number
        ok?: boolean
        error?: string
      }
    } catch {
      return
    }
    const id = parsed.id
    if (typeof id !== 'number') return
    const req = this.pending.get(id)
    if (!req) return
    this.pending.delete(id)
    clearTimeout(req.timer)
    if (parsed.ok) {
      req.resolve()
    } else {
      req.reject(new Error(parsed.error ?? 'flock helper operation failed'))
    }
    this.updateRef()
  }

  private handleCrash(err: Error): void {
    if (this.closed) return
    this.closed = true
    if (sharedFlockClient === this) {
      sharedFlockClient = null
    }
    for (const req of this.pending.values()) {
      clearTimeout(req.timer)
      req.reject(err)
    }
    this.pending.clear()
    this.heldIds.clear()
  }

  isAlive(): boolean {
    return !this.closed && this.child.exitCode === null && !this.child.killed
  }

  async acquire(lockPath: string, timeoutMs: number): Promise<number> {
    if (!this.isAlive() || !this.child.stdin?.writable) {
      throw new Error('python3 flock helper is not running')
    }
    const id = this.nextId++
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        try {
          this.child.stdin?.write(`${JSON.stringify({ op: 'unlock', id })}\n`)
        } catch {
          // ignore
        }
        this.updateRef()
        reject(new Error(`Timed out waiting for flock helper (${timeoutMs}ms)`))
      }, timeoutMs + 2_000)

      this.pending.set(id, { resolve, reject, timer })
      this.updateRef()
      try {
        this.child.stdin?.write(
          `${JSON.stringify({ op: 'lock', id, path: lockPath, timeoutMs })}\n`,
        )
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        this.updateRef()
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
    this.heldIds.add(id)
    this.updateRef()
    return id
  }

  async release(id: number): Promise<void> {
    this.heldIds.delete(id)
    if (!this.isAlive() || !this.child.stdin?.writable) {
      this.updateRef()
      return
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id)
          this.updateRef()
          resolve()
        }, 2_000)
        this.pending.set(id, { resolve, reject, timer })
        this.updateRef()
        this.child.stdin?.write(`${JSON.stringify({ op: 'unlock', id })}\n`)
      })
    } catch {
      // Best-effort unlock; if helper died, kernel already released flock.
    } finally {
      this.updateRef()
    }
  }

  shutdown(): void {
    if (this.closed) return
    this.closed = true
    if (sharedFlockClient === this) {
      sharedFlockClient = null
    }
    try {
      this.child.stdin?.end()
    } catch {
      // ignore
    }
    try {
      this.child.kill()
    } catch {
      // ignore
    }
  }
}

let sharedFlockClient: PythonFlockClient | null = null
let pythonFlockUnavailable = false
const inProcessLockQueues = new Map<string, Promise<void>>()

function getOrCreateFlockClient(): PythonFlockClient | null {
  if (process.platform !== 'linux' || pythonFlockUnavailable) {
    return null
  }
  if (sharedFlockClient?.isAlive()) {
    return sharedFlockClient
  }
  try {
    sharedFlockClient = new PythonFlockClient()
    return sharedFlockClient
  } catch {
    pythonFlockUnavailable = true
    return null
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function withDirLockFallback<T>(
  lockFilePath: string,
  timeoutMs: number,
  fn: () => T | Promise<T>,
): Promise<T> {
  const lockDirParent = path.dirname(lockFilePath)
  fs.mkdirSync(lockDirParent, { recursive: true, mode: 0o700 })
  const dirLockPath = `${lockFilePath}.d`
  const deadline = Date.now() + timeoutMs
  let acquired = false

  while (!acquired) {
    try {
      fs.mkdirSync(dirLockPath, { mode: 0o700 })
      acquired = true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') {
        throw err
      }
      try {
        const stat = fs.statSync(dirLockPath)
        if (Date.now() - stat.mtimeMs > STALE_DIR_LOCK_MS) {
          fs.rmdirSync(dirLockPath)
          continue
        }
      } catch {
        // Lock directory may have just been released; retry immediately
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out acquiring fallback file lock after ${timeoutMs}ms`,
        )
      }
      await sleepMs(5 + Math.floor(Math.random() * 15))
    }
  }

  try {
    return await fn()
  } finally {
    try {
      fs.rmdirSync(dirLockPath)
    } catch {
      // ignore
    }
  }
}

export async function withFileWriteLock<T>(
  filePath: string,
  fn: () => T | Promise<T>,
  options?: {
    timeoutMs?: number
    forceFallback?: boolean
  },
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const canonical = resolveCanonicalLockTarget(filePath)
  const lockFilePath = getFileLockPath(canonical)

  // Step 1: In-process FIFO queue per canonical path
  const prev = inProcessLockQueues.get(canonical) ?? Promise.resolve()
  let releaseQueue!: () => void
  const current = new Promise<void>(resolve => {
    releaseQueue = resolve
  })
  const tail = prev.then(() => current)
  inProcessLockQueues.set(canonical, tail)

  await prev
  try {
    // Step 2: Cross-process flock via resident python3 helper (Linux), or dir-lock fallback
    if (!options?.forceFallback) {
      const client = getOrCreateFlockClient()
      if (client) {
        let lockId: number | null = null
        try {
          lockId = await client.acquire(lockFilePath, timeoutMs)
        } catch (err) {
          // If python3 wasn't available at spawn time, degrade gracefully to dir lock
          if (pythonFlockUnavailable) {
            return await withDirLockFallback(lockFilePath, timeoutMs, fn)
          }
          throw err
        }
        try {
          return await fn()
        } finally {
          if (lockId !== null) {
            await client.release(lockId)
          }
        }
      }
    }
    return await withDirLockFallback(lockFilePath, timeoutMs, fn)
  } finally {
    releaseQueue()
    if (inProcessLockQueues.get(canonical) === tail) {
      inProcessLockQueues.delete(canonical)
    }
  }
}

export function shutdownFlockHelperForTesting(): void {
  sharedFlockClient?.shutdown()
  sharedFlockClient = null
}
