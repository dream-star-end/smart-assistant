/**
 * Cross-process file lock for hash-anchored edits (OCV5-1402).
 *
 * Lock files live strictly under `path.join(os.tmpdir(), 'oc-hash-edit-locks', `${sha256(realPath)}.lock`)`
 * (never inside project directories). Uses a persistent `unref()`-ed `python3` `fcntl.flock(LOCK_EX)`
 * helper for kernel-level cross-process exclusion combined with an in-process FIFO mutex queue, and
 * degrades cleanly to atomic lock-directory retries if `python3` is unavailable.
 */
import { type ChildProcessByStdio, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync, rmSync, rmdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'

export const HASH_EDIT_LOCK_DIR_NAME = 'oc-hash-edit-locks'
export const HASH_EDIT_LOCK_WAIT_MS = 15_000
export const HASH_EDIT_STALE_LOCK_AGE_MS = 60_000

export interface CrossProcessLockOptions {
  lockWaitMs?: number
  disablePythonFlock?: boolean
}

export const PYTHON_FLOCK_HELPER_SCRIPT = [
  'import fcntl, json, os, sys, threading',
  'held, cancelled = {}, set()',
  'state_lock, out_lock = threading.Lock(), threading.Lock()',
  'def emit(obj):',
  '    with out_lock:',
  '        sys.stdout.write(json.dumps(obj) + "\\n"); sys.stdout.flush()',
  'def close_fd(fd):',
  '    try: fcntl.flock(fd, fcntl.LOCK_UN)',
  '    finally: os.close(fd)',
  'def acquire(req_id, lock_path):',
  '    fd = None',
  '    try:',
  '        fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)',
  '        fcntl.flock(fd, fcntl.LOCK_EX)',
  '        with state_lock:',
  '            if req_id in cancelled:',
  '                cancelled.discard(req_id); close_fd(fd); return',
  '            held[req_id] = fd',
  '        emit({"id": req_id, "ok": True})',
  '    except Exception as exc:',
  '        with state_lock: cancelled.discard(req_id)',
  '        if fd is not None:',
  '            try: os.close(fd)',
  '            except Exception: pass',
  '        emit({"id": req_id, "ok": False, "error": str(exc)})',
  'for raw in sys.stdin:',
  '    raw = raw.strip()',
  '    if not raw: continue',
  '    try: msg = json.loads(raw)',
  '    except Exception: continue',
  '    op, req_id = msg.get("op"), msg.get("id")',
  '    if op == "lock":',
  '        threading.Thread(target=acquire, args=(req_id, msg["path"]), daemon=True).start()',
  '    elif op in ("unlock", "cancel"):',
  '        token = msg.get("token")',
  '        with state_lock:',
  '            fd = held.pop(token, None)',
  '            if fd is None and op == "cancel": cancelled.add(token)',
  '        if fd is not None: close_fd(fd)',
  '        if op == "unlock": emit({"id": req_id, "ok": True})',
].join('\n')

export function resolveLockFilePath(filePath: string): string {
  const abs = path.resolve(filePath)
  let canonical = abs
  try {
    canonical = realpathSync(abs)
  } catch {
    // Target may not exist yet; canonicalize parent directory when available.
    try {
      canonical = path.join(realpathSync(path.dirname(abs)), path.basename(abs))
    } catch {
      // Keep resolved absolute path as canonical key.
    }
  }
  const digest = createHash('sha256').update(canonical, 'utf8').digest('hex')
  const lockDir = path.join(os.tmpdir(), HASH_EDIT_LOCK_DIR_NAME)
  mkdirSync(lockDir, { recursive: true, mode: 0o700 })
  return path.join(lockDir, `${digest}.lock`)
}

interface PendingFlockRequest {
  resolve: () => void
  reject: (err: Error) => void
  timer?: NodeJS.Timeout
}

interface PythonFlockHelper {
  child: ChildProcessByStdio<Writable, Readable, Readable>
  pending: Map<number, PendingFlockRequest>
  activeLocks: number
  nextId: number
  stdoutBuf: string
  closed: boolean
  onProcessExit: () => void
}

const inProcessQueues = new Map<string, Promise<void>>()
let pythonFlockHelper: PythonFlockHelper | null = null
let pythonFlockUnavailable = false

function syncHelperRefState(helper: PythonFlockHelper): void {
  if (helper.closed) return
  const fn = helper.activeLocks > 0 || helper.pending.size > 0 ? 'ref' : 'unref'
  helper.child[fn]()
  ;(helper.child.stdin as Writable & { ref?: () => void; unref?: () => void })[fn]?.()
  ;(helper.child.stdout as Readable & { ref?: () => void; unref?: () => void })[fn]?.()
  ;(helper.child.stderr as Readable & { ref?: () => void; unref?: () => void })[fn]?.()
}

function teardownPythonFlockHelper(helper: PythonFlockHelper, err: Error): void {
  if (helper.closed) return
  helper.closed = true
  process.removeListener('exit', helper.onProcessExit)
  if (pythonFlockHelper === helper) pythonFlockHelper = null
  for (const [, req] of helper.pending) {
    if (req.timer) clearTimeout(req.timer)
    req.reject(err)
  }
  helper.pending.clear()
}

function getPythonFlockHelper(): PythonFlockHelper | null {
  if (pythonFlockUnavailable || process.platform === 'win32') return null
  if (pythonFlockHelper && !pythonFlockHelper.closed) return pythonFlockHelper
  let child: ChildProcessByStdio<Writable, Readable, Readable>
  try {
    child = spawn('python3', ['-u', '-c', PYTHON_FLOCK_HELPER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch {
    // python3 unavailable; caller falls back to atomic lock directory.
    pythonFlockUnavailable = true
    return null
  }
  const onProcessExit = () => {
    try {
      child.kill()
    } catch {
      // Best-effort helper shutdown on parent exit.
    }
  }
  process.once('exit', onProcessExit)
  const helper: PythonFlockHelper = {
    child,
    pending: new Map(),
    activeLocks: 0,
    nextId: 1,
    stdoutBuf: '',
    closed: false,
    onProcessExit,
  }
  pythonFlockHelper = helper
  syncHelperRefState(helper)
  child.stdin.on('error', () => {
    // Ignore EPIPE during helper teardown.
  })
  child.stderr.on('data', () => {
    // Drain stderr to prevent pipe backpressure.
  })
  child.stdout.on('data', (chunk: Buffer) => {
    helper.stdoutBuf += chunk.toString('utf8')
    let nl = helper.stdoutBuf.indexOf('\n')
    while (nl >= 0) {
      const line = helper.stdoutBuf.slice(0, nl).trim()
      helper.stdoutBuf = helper.stdoutBuf.slice(nl + 1)
      if (line.length > 0) {
        try {
          const msg = JSON.parse(line) as { id?: number; ok?: boolean; error?: string }
          const req = typeof msg.id === 'number' ? helper.pending.get(msg.id) : undefined
          if (req && typeof msg.id === 'number') {
            helper.pending.delete(msg.id)
            if (req.timer) clearTimeout(req.timer)
            if (msg.ok) req.resolve()
            else req.reject(new Error(msg.error || 'python3 flock request failed'))
          }
        } catch {
          // Ignore malformed stdout line from helper.
        }
      }
      nl = helper.stdoutBuf.indexOf('\n')
    }
    syncHelperRefState(helper)
  })
  child.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'EACCES') pythonFlockUnavailable = true
    teardownPythonFlockHelper(helper, err)
  })
  child.on('close', (code) => {
    teardownPythonFlockHelper(helper, new Error(`python3 flock helper closed (code=${String(code)})`))
  })
  return helper
}

function sendFlockCommand(
  helper: PythonFlockHelper,
  payload: Record<string, unknown>,
  waitMs: number,
  onTimeout?: (id: number) => void,
): Promise<number> {
  if (helper.closed || !helper.child.stdin.writable) {
    return Promise.reject(new Error('python3 flock helper is not writable'))
  }
  const id = helper.nextId++
  return new Promise<number>((resolve, reject) => {
    const req: PendingFlockRequest = { resolve: () => resolve(id), reject }
    if (waitMs > 0) {
      req.timer = setTimeout(() => {
        if (!helper.pending.has(id)) return
        helper.pending.delete(id)
        onTimeout?.(id)
        syncHelperRefState(helper)
        reject(new Error(`Timed out waiting for file lock after ${waitMs}ms`))
      }, waitMs)
    }
    helper.pending.set(id, req)
    syncHelperRefState(helper)
    try {
      helper.child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
    } catch (err) {
      helper.pending.delete(id)
      if (req.timer) clearTimeout(req.timer)
      syncHelperRefState(helper)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

async function acquirePythonFlock(
  lockFilePath: string,
  lockWaitMs: number,
): Promise<(() => Promise<void>) | null> {
  const helper = getPythonFlockHelper()
  if (!helper) return null
  helper.activeLocks++
  syncHelperRefState(helper)
  let token = -1
  try {
    token = await sendFlockCommand(helper, { op: 'lock', path: lockFilePath }, lockWaitMs, (id) => {
      if (!helper.closed && helper.child.stdin.writable) {
        try {
          helper.child.stdin.write(`${JSON.stringify({ op: 'cancel', token: id })}\n`)
        } catch {
          // Best-effort cancellation on timeout.
        }
      }
    })
  } catch (err) {
    helper.activeLocks = Math.max(0, helper.activeLocks - 1)
    syncHelperRefState(helper)
    if (pythonFlockUnavailable || helper.closed) return null
    throw err
  }
  let released = false
  return async () => {
    if (released) return
    released = true
    try {
      if (!helper.closed && helper.child.stdin.writable) {
        await sendFlockCommand(helper, { op: 'unlock', token }, 5_000)
      }
    } catch {
      // OS releases flock automatically if helper closed.
    } finally {
      helper.activeLocks = Math.max(0, helper.activeLocks - 1)
      syncHelperRefState(helper)
    }
  }
}

async function acquireAtomicDirLock(
  lockFilePath: string,
  lockWaitMs: number,
): Promise<() => Promise<void>> {
  const lockDirPath = `${lockFilePath}.d`
  const deadline = Date.now() + lockWaitMs
  while (true) {
    try {
      mkdirSync(lockDirPath, { mode: 0o700 })
      let released = false
      return async () => {
        if (released) return
        released = true
        try {
          rmdirSync(lockDirPath)
        } catch {
          // Best-effort atomic lock directory removal.
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err
      try {
        if (Date.now() - statSync(lockDirPath).mtimeMs > HASH_EDIT_STALE_LOCK_AGE_MS) {
          rmSync(lockDirPath, { recursive: true, force: true })
          continue
        }
      } catch {
        // Released concurrently; retry immediately.
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for atomic file lock (${lockDirPath}) after ${lockWaitMs}ms`)
      }
      await new Promise((r) => setTimeout(r, 10 + Math.floor(Math.random() * 15)))
    }
  }
}

export async function withCrossProcessFileLock<T>(
  filePath: string,
  fn: () => Promise<T> | T,
  opts?: CrossProcessLockOptions,
): Promise<T> {
  const lockFilePath = resolveLockFilePath(filePath)
  const lockWaitMs = opts?.lockWaitMs ?? HASH_EDIT_LOCK_WAIT_MS
  const prev = inProcessQueues.get(lockFilePath) ?? Promise.resolve()
  let releaseInProcess!: () => void
  const current = new Promise<void>((resolve) => {
    releaseInProcess = resolve
  })
  const tail = prev.then(() => current)
  inProcessQueues.set(lockFilePath, tail)
  await prev
  try {
    const releaseCrossProcess =
      (!opts?.disablePythonFlock ? await acquirePythonFlock(lockFilePath, lockWaitMs) : null) ??
      (await acquireAtomicDirLock(lockFilePath, lockWaitMs))
    try {
      return await fn()
    } finally {
      await releaseCrossProcess()
    }
  } finally {
    releaseInProcess()
    if (inProcessQueues.get(lockFilePath) === tail) inProcessQueues.delete(lockFilePath)
  }
}
