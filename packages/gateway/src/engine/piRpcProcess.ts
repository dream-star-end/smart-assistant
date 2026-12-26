/**
 * Long-lived `pi --mode rpc` subprocess manager with strict LF-only UTF-8 JSONL framing
 * (no `node:readline`, preventing U+2028/U+2029 record splitting), stderr overflow guards,
 * RPC request/response correlation, and graceful stdin-EOF + process-group teardown.
 */
import { type ChildProcessByStdio, spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { createLogger } from '../logger.js'
import {
  detachChildStdio,
  killProcessGroup,
  shutdownTimeoutMs,
  waitForCloseWithin,
} from '../processGroupShutdown.js'
import { asText, envMs, recordOf } from './piHelpers.js'
import { type PiPlatformProjection, resolvePiCliBin } from './piPlatform.js'
import { isRegisteredAssistantOrchestrator } from './assistantOrchestratorHook.js'

const log = createLogger({ module: 'piAdapter' })

const PI_STDERR_BUFFER_MAX_BYTES = 256 * 1024
const PI_STDERR_OVERFLOW_MAX_BYTES = 4 * 1024 * 1024
const PI_SHUTDOWN_GRACE_DEFAULT_MS = 3_000
const PI_SHUTDOWN_FINAL_DRAIN_DEFAULT_MS = 3_000
const PI_INIT_TIMEOUT_DEFAULT_MS = 15_000

interface PendingRpcRequest {
  command: string
  resolve: (response: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export interface PiRpcProcessCallbacks {
  sessionKey: string
  onActivity(): void
  onEvent(type: string, record: Record<string, unknown>): void
  onParseError(payload: { line: string; err: unknown }): void
  onOverflow(info: { engine: 'pi'; bytes: number; sample: string }): void
  onProcessError(err: Error): void
  onProcessClose(info: {
    code: number | null
    signal: NodeJS.Signals | null
    crashed: boolean
    exitMessage: string
  }): void
}

export class PiRpcProcess {
  private proc: ChildProcessByStdio<Writable, Readable, Readable> | null = null
  private stdoutDecoder: StringDecoder | null = null
  private stdoutBuffer = ''
  private stderrBuf = ''
  private stderrTotalBytes = 0
  private rpcSeq = 0
  private readonly pendingRpc = new Map<string, PendingRpcRequest>()
  private drain: Promise<void> = Promise.resolve()
  private resolveDrain: (() => void) | null = null
  private shuttingDown = false
  fingerprint: string | null = null

  constructor(private readonly cb: PiRpcProcessCallbacks) {}

  get isAlive(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null)
  }

  waitForOutputDrain(): Promise<void> {
    if (!this.proc || this.proc.exitCode !== null) return Promise.resolve()
    return this.drain
  }

  async start(args: {
    provider: string
    upstreamModel: string
    effort?: string
    resumeId?: string | null
    resumeMode?: 'session' | 'fork'
    cwd: string
    projection: PiPlatformProjection
    fingerprint: string
  }): Promise<{ sessionId: string | null }> {
    const cliBin = resolvePiCliBin(process.env, args.projection.openClaudeHome)
    const assistantOrchestrator =
      args.projection.assistantOrchestrator === true ||
      isRegisteredAssistantOrchestrator(this.cb.sessionKey)
    const cliArgs: string[] = [
      '--mode',
      'rpc',
      '--provider',
      args.provider,
      '--model',
      args.upstreamModel,
      '--agent-dir',
      args.projection.launchAgentDir,
      '--session-dir',
      args.projection.sessionDir,
      '--no-context-files',
      ...(assistantOrchestrator
        ? ['--no-builtin-tools', '--no-extensions', '-e', 'builtin:mcp', '--no-skills']
        : []),
      '--append-system-prompt',
      args.projection.systemPromptPath,
    ]
    if (args.effort) cliArgs.push('--thinking', args.effort)
    if (args.resumeId) {
      cliArgs.push(args.resumeMode === 'fork' ? '--fork' : '--session', args.resumeId)
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PI_CODING_AGENT_DIR: args.projection.launchAgentDir,
      PI_CODING_AGENT_SESSION_DIR: args.projection.sessionDir,
    }

    this.stderrBuf = ''
    this.stderrTotalBytes = 0
    this.stdoutBuffer = ''
    this.stdoutDecoder = new StringDecoder('utf8')
    this.drain = new Promise<void>((resolve) => {
      this.resolveDrain = resolve
    })

    const child = spawn(cliBin, cliArgs, {
      cwd: args.cwd,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessByStdio<Writable, Readable, Readable>

    this.proc = child
    this.fingerprint = args.fingerprint
    this.shuttingDown = false

    child.stdout.on('data', (chunk: Buffer) => {
      if (this.proc === child) this.handleStdoutChunk(chunk)
    })
    child.stdout.on('end', () => {
      if (this.proc === child) this.flushStdoutDecoder()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (this.proc !== child) return
      const text = chunk.toString('utf8')
      this.stderrTotalBytes += chunk.byteLength
      if (this.stderrBuf.length < PI_STDERR_BUFFER_MAX_BYTES) {
        this.stderrBuf += text.slice(0, PI_STDERR_BUFFER_MAX_BYTES - this.stderrBuf.length)
      }
      if (this.stderrTotalBytes > PI_STDERR_OVERFLOW_MAX_BYTES) {
        log.warn('pi stderr overflow — killing process group', {
          sessionKey: this.cb.sessionKey,
          stderrTotalBytes: this.stderrTotalBytes,
        })
        this.cb.onOverflow({
          engine: 'pi',
          bytes: this.stderrTotalBytes,
          sample: this.stderrBuf.slice(-512),
        })
        killProcessGroup(child, 'SIGKILL')
      }
    })
    child.on('error', (err) => {
      if (this.proc !== child) return
      this.rejectAllPendingRpc(err)
      this.cb.onProcessError(err)
      this.finalizeHandle(child)
    })
    child.on('close', (code, signal) => {
      if (this.proc !== child) return
      this.flushStdoutDecoder()
      const crashed = !this.shuttingDown && code !== 0
      const exitMessage = this.stderrBuf.trim()
        ? `Pi process exited (code=${String(code)}, signal=${String(signal)}): ${this.stderrBuf.trim().slice(-500)}`
        : `Pi process exited unexpectedly (code=${String(code)}, signal=${String(signal)})`
      this.rejectAllPendingRpc(new Error(exitMessage))
      this.cb.onProcessClose({ code, signal, crashed, exitMessage })
      this.finalizeHandle(child)
    })

    const stateResp = await this.sendCommand(
      { id: 'init-state', type: 'get_state' },
      envMs('OC_PI_INIT_TIMEOUT_MS', PI_INIT_TIMEOUT_DEFAULT_MS),
    )
    if (stateResp.success === false) {
      const msg =
        typeof stateResp.error === 'string' && stateResp.error.trim()
          ? stateResp.error.trim()
          : 'Pi get_state failed'
      throw new Error(msg)
    }
    const rawId = recordOf(stateResp.data)?.sessionId
    const sessionId = typeof rawId === 'string' && rawId.trim().length > 0 ? rawId.trim() : null
    return { sessionId }
  }

  sendAbort(): void {
    const child = this.proc
    if (!child || child.killed || child.exitCode !== null) return
    if (child.stdin.writable) {
      try {
        child.stdin.write(`${JSON.stringify({ id: `abort-${++this.rpcSeq}`, type: 'abort' })}\n`)
      } catch {
        killProcessGroup(child, 'SIGTERM')
      }
    } else {
      killProcessGroup(child, 'SIGTERM')
    }
  }

  escalateTerminate(): void {
    const child = this.proc
    if (child && !child.killed && child.exitCode === null) {
      killProcessGroup(child, 'SIGTERM')
    }
  }

  sendCommand(cmd: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const child = this.proc
    if (!child || child.killed || child.exitCode !== null || !child.stdin.writable) {
      return Promise.reject(new Error('Pi RPC process is not writable'))
    }
    const id = typeof cmd.id === 'string' && cmd.id ? cmd.id : `rpc-${++this.rpcSeq}`
    const payload = `${JSON.stringify({ ...cmd, id })}\n`
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id)
        reject(new Error(`Pi RPC command '${String(cmd.type)}' timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pendingRpc.set(id, { command: String(cmd.type ?? ''), resolve, reject, timer })
      try {
        child.stdin.write(payload, 'utf8', (err) => {
          if (err) {
            const pending = this.pendingRpc.get(id)
            if (pending) {
              this.pendingRpc.delete(id)
              clearTimeout(pending.timer)
              pending.reject(err)
            }
          }
        })
      } catch (err) {
        const pending = this.pendingRpc.get(id)
        if (pending) {
          this.pendingRpc.delete(id)
          clearTimeout(pending.timer)
          pending.reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
    })
  }

  async teardown(): Promise<void> {
    const child = this.proc
    this.shuttingDown = true
    if (child && !child.killed && child.exitCode === null) {
      const closeBarrier = this.waitForOutputDrain()
      try {
        if (child.stdin.writable) child.stdin.end()
      } catch {
        // Ignore broken pipe during shutdown.
      }
      const grace = shutdownTimeoutMs(
        'OPENCLAUDE_PI_SHUTDOWN_GRACE_MS',
        PI_SHUTDOWN_GRACE_DEFAULT_MS,
      )
      let closed = await waitForCloseWithin(closeBarrier, Math.min(grace, 1_000))
      if (!closed) {
        killProcessGroup(child, 'SIGTERM')
        closed = await waitForCloseWithin(closeBarrier, grace)
      }
      if (!closed) {
        killProcessGroup(child, 'SIGKILL')
        const finalDrain = shutdownTimeoutMs(
          'OPENCLAUDE_PI_SHUTDOWN_FINAL_DRAIN_MS',
          PI_SHUTDOWN_FINAL_DRAIN_DEFAULT_MS,
        )
        await waitForCloseWithin(closeBarrier, finalDrain)
      }
      detachChildStdio(child)
    }
    this.rejectAllPendingRpc(new Error('Pi RPC process shut down'))
    if (child) this.finalizeHandle(child)
  }

  private finalizeHandle(child: ChildProcessByStdio<Writable, Readable, Readable>): void {
    if (this.proc === child) {
      this.proc = null
      this.fingerprint = null
      this.stdoutDecoder = null
      this.stdoutBuffer = ''
    }
    this.resolveDrain?.()
    this.resolveDrain = null
  }

  /** Strict LF-only UTF-8 framing (NEVER Node `readline`, which splits on U+2028/U+2029). */
  private handleStdoutChunk(chunk: Buffer): void {
    if (!this.stdoutDecoder) this.stdoutDecoder = new StringDecoder('utf8')
    this.stdoutBuffer += this.stdoutDecoder.write(chunk)
    this.drainStdoutLines()
  }

  private flushStdoutDecoder(): void {
    if (this.stdoutDecoder) {
      this.stdoutBuffer += this.stdoutDecoder.end()
      this.stdoutDecoder = null
    }
    this.drainStdoutLines()
    if (this.stdoutBuffer.length > 0) {
      let tail = this.stdoutBuffer
      this.stdoutBuffer = ''
      if (tail.endsWith('\r')) tail = tail.slice(0, -1)
      if (tail.length > 0) this.handleJsonLine(tail)
    }
  }

  private drainStdoutLines(): void {
    for (;;) {
      const nl = this.stdoutBuffer.indexOf('\n')
      if (nl === -1) break
      let line = this.stdoutBuffer.slice(0, nl)
      this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (line.length > 0) this.handleJsonLine(line)
    }
  }

  private handleJsonLine(line: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (err) {
      this.cb.onParseError({ line, err })
      return
    }
    const record = recordOf(parsed)
    if (!record) return

    const type = typeof record.type === 'string' ? record.type : ''
    if (type === 'response') {
      const id = typeof record.id === 'string' ? record.id : null
      if (id) {
        const pending = this.pendingRpc.get(id)
        if (pending) {
          this.cb.onActivity()
          this.pendingRpc.delete(id)
          clearTimeout(pending.timer)
          pending.resolve(record)
          return
        }
      }
      if (record.command === 'parse' && record.success === false) {
        this.cb.onParseError({
          line: asText(record.error),
          err: new Error(asText(record.error) || 'Pi RPC parse error'),
        })
      }
      return
    }
    this.cb.onEvent(type, record)
  }

  private rejectAllPendingRpc(err: Error): void {
    for (const [id, pending] of this.pendingRpc) {
      this.pendingRpc.delete(id)
      clearTimeout(pending.timer)
      pending.reject(err)
    }
  }
}
