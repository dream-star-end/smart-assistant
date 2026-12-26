/**
 * Thin stdio ⇄ Unix-socket proxy for `oc-memory-daemon` (OCV5-1153 / P1-5b).
 *
 * Engine CLIs (CCB / Codex / Antigravity / Grok / ZCode) keep launching a plain MCP
 * stdio command; that command is now this proxy instead of a full Node + MCP SDK +
 * @openclaude/storage process. It pipes bytes between stdin/stdout and the daemon's
 * socket and nothing else — NO MCP SDK, NO storage, NO JSON-RPC parsing — so a
 * proxy costs ~12–15 MiB RSS / one short-lived PID instead of 45–60 MiB.
 *
 * Imports are restricted to node builtins plus the two dependency-free helper modules
 * (daemonProtocol.ts, sessionContext.ts). Keep it that way: the proxy bundle size
 * is the whole point.
 *
 * Failure policy: every problem BEFORE the daemon acks (socket dir not private,
 * daemon cannot start, fingerprint mismatch, daemon busy, handshake timeout) falls
 * back to running the legacy per-session server as a child with inherited stdio —
 * never to a half-open transport. After the ack the socket is the transport; if it
 * dies the proxy exits so the engine sees an ordinary MCP disconnect (and reaps /
 * restarts exactly as it would for a crashed per-session server).
 */
import { type ChildProcess, spawn } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'

import {
  type DaemonHandshakeResult,
  isDaemonModeEnabled,
  resolveDaemonSocketPath,
  tryDaemonHandshake,
} from './daemonProtocol.js'
import { type StdioLaunchSession, createStdioLaunchSession } from './sessionContext.js'

export { buildDaemonEnv } from './sessionContext.js'

export interface StdioProxyOptions {
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  readonly stdin: Readable
  readonly stdout: Writable
  /** Command that starts the full server: `[bin, ...args]`; `--daemon --socket p` is appended for the daemon. */
  readonly serverCmd: readonly string[]
  readonly uid?: number
  /** Overall budget for finding or starting a daemon. Default 8 s. */
  readonly startTimeoutMs?: number
  /** Per-window check interval (ms) for monitoring stdout drain progress. Default 250 ms. */
  readonly stdoutFlushTimeoutMs?: number
  /** Consecutive no-progress check windows before declaring stdout permanently wedged. Default 6. */
  readonly stdoutMaxStalledChecks?: number
  readonly onExit: (code: number) => void
}

const RETRY_DELAY_MS = 50
const STDOUT_WRITE_SLICE_BYTES = 16 * 1024
export const STDOUT_FLUSH_TIMEOUT_MS = 5_000
export const STDOUT_MAX_STALLED_CHECKS = 12

type ProxySessionOptions = Omit<StdioProxyOptions, 'env' | 'cwd'> & {
  readonly session: StdioLaunchSession
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const warn = (line: string): void => {
  try {
    process.stderr.write(`[oc-memory-proxy] ${line}\n`)
  } catch {
    /* stderr gone */
  }
}

/** The socket dir must be ours and private, or we refuse to send our env into it. */
function ensurePrivateSocketDir(dir: string, uid: number | undefined): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return false
    if (uid !== undefined && st.uid !== uid) return false
    if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700)
    return true
  } catch {
    return false
  }
}

function socketLooksTrusted(path: string, uid: number | undefined): boolean {
  try {
    const st = lstatSync(path)
    return st.isSocket() && (uid === undefined || st.uid === uid)
  } catch {
    return false
  }
}

function spawnDaemon(
  serverCmd: readonly string[],
  socketPath: string,
  daemonEnv: StdioLaunchSession['daemonEnv'],
): void {
  const [bin, ...args] = serverCmd
  const child = spawn(bin!, [...args, '--daemon', '--socket', socketPath], {
    cwd: '/',
    detached: true,
    stdio: 'ignore',
    env: daemonEnv,
  })
  child.on('error', () => undefined)
  child.unref()
}

function runLegacy(opts: ProxySessionOptions, why: string): void {
  warn(`falling back to per-session server (${why})`)
  const [bin, ...args] = opts.serverCmd
  let child: ChildProcess
  try {
    child = spawn(bin!, args, {
      ...opts.session.legacyChildOptions(),
      stdio: ['inherit', 'inherit', 'inherit'],
    })
  } catch (err) {
    warn(`legacy spawn failed: ${String(err)}`)
    opts.onExit(1)
    return
  }
  child.on('error', (err) => {
    warn(`legacy spawn failed: ${String(err)}`)
    opts.onExit(1)
  })
  child.on('exit', (code, signal) => opts.onExit(code ?? (signal ? 1 : 0)))
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(sig, () => child.kill(sig))
  }
}

export async function runStdioProxy(opts: StdioProxyOptions): Promise<void> {
  const { env, cwd, ...io } = opts
  return runProxySession({ ...io, session: createStdioLaunchSession(env, cwd) })
}

async function runProxySession(opts: ProxySessionOptions): Promise<void> {
  const { daemonEnv } = opts.session
  if (!isDaemonModeEnabled(daemonEnv)) {
    runLegacy(opts, 'OC_MCP_MEMORY_DAEMON=0')
    return
  }
  const uid = opts.uid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined)
  const socketPath = resolveDaemonSocketPath(daemonEnv, uid ?? 0)
  if (!ensurePrivateSocketDir(dirname(socketPath), uid)) {
    runLegacy(opts, `socket dir ${dirname(socketPath)} is not a private dir owned by us`)
    return
  }
  const deadline = Date.now() + (opts.startTimeoutMs ?? 8_000)
  let spawned = false
  let result: DaemonHandshakeResult = { kind: 'unavailable' }
  while (Date.now() < deadline) {
    if (socketLooksTrusted(socketPath, uid)) {
      result = await tryDaemonHandshake(socketPath, opts.session.helloFields)
      if (result.kind !== 'unavailable') break
    }
    if (!spawned) {
      spawned = true
      try {
        spawnDaemon(opts.serverCmd, socketPath, daemonEnv)
      } catch (err) {
        runLegacy(opts, `cannot start daemon: ${String(err)}`)
        return
      }
    }
    await sleep(RETRY_DELAY_MS)
  }
  if (result.kind !== 'ok') {
    runLegacy(opts, result.kind === 'refused' ? result.reason : 'daemon did not come up in time')
    return
  }

  const { socket, leftover } = result
  let settled = false
  let closing = false
  let stdoutWriteFailed = false
  const outboundQueue: Buffer[] = []
  let queuedOutboundBytes = 0
  let pendingStdoutBytes = 0
  let pendingStdoutWrites = 0
  let drainPaused = false
  let completedWriteSlices = 0
  let stalledTimer: ReturnType<typeof setTimeout> | null = null
  let lastObservedWritableLength = 0
  let lastObservedRemainingBytes = 0
  let lastObservedCompletedSlices = 0
  let stalledChecks = 0

  const checkWindowMs = Math.max(1, opts.stdoutFlushTimeoutMs ?? STDOUT_FLUSH_TIMEOUT_MS)
  const maxStalledChecks = Math.max(1, opts.stdoutMaxStalledChecks ?? STDOUT_MAX_STALLED_CHECKS)

  const isStdoutUnwritable = () =>
    opts.stdout.destroyed || !opts.stdout.writable || opts.stdout.writableEnded

  const totalRemainingBytes = () => queuedOutboundBytes + pendingStdoutBytes

  const hasUndeliveredBytes = () =>
    queuedOutboundBytes > 0 ||
    pendingStdoutBytes > 0 ||
    pendingStdoutWrites > 0 ||
    opts.stdout.writableLength > 0

  const exitCodeForStdoutTeardown = () => (stdoutWriteFailed || hasUndeliveredBytes() ? 1 : 0)

  const clearStalledWatchdog = () => {
    if (stalledTimer !== null) {
      clearTimeout(stalledTimer)
      stalledTimer = null
    }
    stalledChecks = 0
  }

  const unpipeStdin = () => {
    try {
      opts.stdin.unpipe(socket)
    } catch {
      /* stream already torn down */
    }
  }

  const settleExit = (code: number) => {
    if (settled) return
    settled = true
    clearStalledWatchdog()
    outboundQueue.length = 0
    queuedOutboundBytes = 0
    unpipeStdin()
    opts.stdout.off('error', onStdoutError)
    opts.stdout.off('close', onStdoutClose)
    opts.stdout.off('drain', onStdoutDrain)
    opts.stdin.off('error', onStdinError)
    socket.off('data', onSocketData)
    socket.off('error', onSocketError)
    socket.off('close', onSocketClose)
    socket.destroy()
    opts.onExit(code)
  }

  const noteDrainProgress = () => {
    const curWritable = opts.stdout.writableLength
    const curRemaining = totalRemainingBytes()
    if (
      completedWriteSlices > lastObservedCompletedSlices ||
      curRemaining < lastObservedRemainingBytes ||
      curWritable < lastObservedWritableLength
    ) {
      lastObservedCompletedSlices = completedWriteSlices
      lastObservedRemainingBytes = curRemaining
      lastObservedWritableLength = curWritable
      stalledChecks = 0
    }
  }

  const maybeFinishClosing = () => {
    if (settled) return
    if (!hasUndeliveredBytes()) {
      clearStalledWatchdog()
      if (closing) {
        settleExit(stdoutWriteFailed ? 1 : 0)
      }
    }
  }

  // OCV5-1185 B8: Post-FIN stalled-drain watchdog runs ONLY after the daemon socket closes
  // (`closing === true`). Active connections rely strictly on `socket.pause()` / `'drain'`
  // backpressure so a healthy slow OS-pipe reader can never be killed mid-session.
  const scheduleStalledCheck = () => {
    if (settled || !closing || stalledTimer !== null || !hasUndeliveredBytes()) return
    stalledTimer = setTimeout(() => {
      stalledTimer = null
      if (settled || !closing) return
      if (!hasUndeliveredBytes()) {
        settleExit(stdoutWriteFailed ? 1 : 0)
        return
      }
      if (stdoutWriteFailed || isStdoutUnwritable()) {
        settleExit(1)
        return
      }
      const curWritable = opts.stdout.writableLength
      const curRemaining = totalRemainingBytes()
      if (
        completedWriteSlices > lastObservedCompletedSlices ||
        curRemaining < lastObservedRemainingBytes ||
        curWritable < lastObservedWritableLength
      ) {
        lastObservedCompletedSlices = completedWriteSlices
        lastObservedRemainingBytes = curRemaining
        lastObservedWritableLength = curWritable
        stalledChecks = 0
        scheduleStalledCheck()
        return
      }
      stalledChecks += 1
      if (stalledChecks >= maxStalledChecks) {
        settleExit(1)
        return
      }
      scheduleStalledCheck()
    }, checkWindowMs)
    stalledTimer.unref()
  }

  const ensurePostCloseStalledWatchdog = () => {
    if (settled || !closing || !hasUndeliveredBytes() || stalledTimer !== null) return
    lastObservedWritableLength = opts.stdout.writableLength
    lastObservedRemainingBytes = totalRemainingBytes()
    lastObservedCompletedSlices = completedWriteSlices
    stalledChecks = 0
    scheduleStalledCheck()
  }

  const pumpOutboundQueue = (): void => {
    while (!settled && !drainPaused && outboundQueue.length > 0) {
      if (stdoutWriteFailed || isStdoutUnwritable()) {
        stdoutWriteFailed = true
        settleExit(1)
        return
      }
      const slice = outboundQueue.shift()!
      queuedOutboundBytes = Math.max(0, queuedOutboundBytes - slice.length)
      pendingStdoutBytes += slice.length
      pendingStdoutWrites += 1
      let canContinue = true
      try {
        canContinue = opts.stdout.write(slice, (err) => {
          if (err) {
            stdoutWriteFailed = true
            settleExit(1)
            return
          }
          pendingStdoutBytes = Math.max(0, pendingStdoutBytes - slice.length)
          pendingStdoutWrites = Math.max(0, pendingStdoutWrites - 1)
          completedWriteSlices += 1
          noteDrainProgress()
          if (!settled && !drainPaused && outboundQueue.length > 0) {
            pumpOutboundQueue()
          }
          maybeFinishClosing()
        })
      } catch {
        stdoutWriteFailed = true
        settleExit(1)
        return
      }
      if (!canContinue) {
        drainPaused = true
        break
      }
    }
  }

  const writeToStdout = (chunk: Buffer): boolean => {
    if (chunk.length === 0) return !drainPaused
    if (settled) return false
    if (stdoutWriteFailed || isStdoutUnwritable()) {
      stdoutWriteFailed = true
      settleExit(1)
      return false
    }
    for (let offset = 0; offset < chunk.length; offset += STDOUT_WRITE_SLICE_BYTES) {
      const slice = chunk.subarray(
        offset,
        Math.min(chunk.length, offset + STDOUT_WRITE_SLICE_BYTES),
      )
      outboundQueue.push(slice)
      queuedOutboundBytes += slice.length
    }
    pumpOutboundQueue()
    return !settled && !drainPaused
  }

  // OCV5-1160 / OCV5-1185 B8: distinguish broken pipes from healthy slow readers, and never
  // report exit 0 when buffered daemon response bytes were dropped or left undelivered.
  function onStdoutError(err: NodeJS.ErrnoException): void {
    if (
      err?.code === 'EPIPE' ||
      err?.code === 'ERR_STREAM_DESTROYED' ||
      err?.code === 'EOF' ||
      isStdoutUnwritable()
    ) {
      const code = exitCodeForStdoutTeardown()
      stdoutWriteFailed = true
      settleExit(code)
      return
    }
    stdoutWriteFailed = true
    settleExit(1)
  }

  function onStdoutClose(): void {
    settleExit(exitCodeForStdoutTeardown())
  }

  function onStdoutDrain(): void {
    drainPaused = false
    noteDrainProgress()
    pumpOutboundQueue()
    if (!settled && !closing && !drainPaused) {
      socket.resume()
    }
    maybeFinishClosing()
  }

  function onStdinError(): void {
    settleExit(exitCodeForStdoutTeardown())
  }

  function onSocketData(chunk: Buffer): void {
    if (!writeToStdout(chunk) && !settled && !closing) {
      socket.pause()
    }
  }

  function onSocketError(): void {
    settleExit(1)
  }

  function onSocketClose(): void {
    if (settled || closing) return
    closing = true
    unpipeStdin()
    if (stdoutWriteFailed || (isStdoutUnwritable() && hasUndeliveredBytes())) {
      settleExit(1)
      return
    }
    if (!hasUndeliveredBytes() || isStdoutUnwritable()) {
      settleExit(0)
      return
    }
    ensurePostCloseStalledWatchdog()
  }

  opts.stdout.on('error', onStdoutError)
  opts.stdout.on('close', onStdoutClose)
  opts.stdout.on('drain', onStdoutDrain)
  opts.stdin.on('error', onStdinError)
  socket.on('data', onSocketData)
  socket.on('error', onSocketError)
  socket.on('close', onSocketClose)

  if (isStdoutUnwritable()) {
    settleExit(leftover.length > 0 ? 1 : 0)
    return
  }
  let canResumeSocket = true
  if (leftover.length > 0) {
    canResumeSocket = writeToStdout(leftover)
    if (settled) return
  }
  opts.stdin.pipe(socket)
  if (canResumeSocket) {
    socket.resume()
  }
}

/** Resolve `[bin, ...args]` of the full server (`oc-memory-mcp.cjs`) next to this bundle. */
export function resolveServerCmd(env: NodeJS.ProcessEnv): readonly string[] | null {
  const raw = env.OC_MCP_MEMORY_DAEMON_CMD?.trim()
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every((p) => typeof p === 'string')
      ) {
        return parsed as string[]
      }
    } catch {
      /* fall through to the default */
    }
    return null
  }
  if (typeof __dirname === 'string') return [process.execPath, join(__dirname, 'oc-memory-mcp.cjs')]
  return null
}

/** Process entry used by `stdioProxyEntry.ts` (the bundle `dist/oc-memory-proxy.cjs`). */
export function runStdioProxyMain(): void {
  process.stderr.on('error', () => undefined)
  process.on('uncaughtException', (err) => {
    warn(`uncaughtException: ${String(err)}`)
    process.exit(1)
  })
  const session = createStdioLaunchSession()
  const serverCmd = resolveServerCmd(session.daemonEnv)
  if (!serverCmd) {
    warn('cannot locate oc-memory-mcp.cjs next to the proxy (set OC_MCP_MEMORY_DAEMON_CMD)')
    process.exit(1)
  }
  void runProxySession({
    session,
    stdin: process.stdin,
    stdout: process.stdout,
    serverCmd,
    onExit: (code) => process.exit(code),
  })
}
