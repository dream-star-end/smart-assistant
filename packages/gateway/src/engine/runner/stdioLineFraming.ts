/**
 * Cohesive CCB / Official-CC Stdio JSONL Line Framing & Control Channel Writer (OCV5-1185 P2-1C).
 *
 * Extracted from `subprocessRunner.ts` (zero `process.env`, zero `syncIo`, zero `emptyCatch`, zero `typeEscape`).
 */
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { ccbStdinUserContent } from '../../ccbNativeCompaction.js'
import type { PermissionResponse, SdkMessage } from '../../subprocessSpawnConfig.js'

const guardedStdin = new WeakSet<object>()

export function guardStdinErrors(
  stdin: { on?: (event: 'error', fn: (err: Error) => void) => unknown } | null | undefined,
): void {
  if (!stdin || typeof stdin.on !== 'function') return
  if (guardedStdin.has(stdin)) return
  guardedStdin.add(stdin)
  stdin.on('error', (err) => {
    void err
  })
}

/**
 * Exact official Claude Code 2.1.x cooperative-Stop terminal shape.
 * Only this frame may turn its following exit(1) into an expected recycle.
 */
export function _isOfficialClaudeAbortResult(msg: SdkMessage): boolean {
  const result = msg as SdkMessage & {
    terminal_reason?: string
    stop_reason?: string | null
  }
  return (
    result.type === 'result' &&
    result.is_error === true &&
    result.subtype === 'error_during_execution' &&
    result.terminal_reason === 'aborted_streaming' &&
    (result.stop_reason === null || result.stop_reason === undefined)
  )
}

/**
 * Scans `chunk` in place without pre-concatenating `stdoutBuf + chunk`, extracting
 * complete newline-delimited lines and returning only the trailing unterminated suffix.
 */
export function extractNewlineDelimitedLines(
  stdoutBuf: string,
  chunk: string,
): { readonly lines: readonly string[]; readonly remainingBuf: string } {
  const lines: string[] = []
  let offset = 0
  let pendingPrefix = stdoutBuf
  let firstLineConsumesBuf = pendingPrefix.length > 0

  while (true) {
    const nlIdx = chunk.indexOf('\n', offset)
    if (nlIdx < 0) break
    const tail = chunk.slice(offset, nlIdx)
    const fullLine = firstLineConsumesBuf ? pendingPrefix + tail : tail
    if (firstLineConsumesBuf) {
      pendingPrefix = ''
      firstLineConsumesBuf = false
    }
    const trimmed = fullLine.trim()
    if (trimmed.length > 0) {
      lines.push(trimmed)
    }
    offset = nlIdx + 1
  }

  let remainingBuf = pendingPrefix
  if (offset < chunk.length) {
    const trailing = offset === 0 ? chunk : chunk.slice(offset)
    remainingBuf += trailing
  }
  return { lines, remainingBuf }
}

export async function writeTurnStdinLineOrDestroy(input: {
  readonly proc: ChildProcessWithoutNullStreams | null
  readonly line: string
  readonly phase: 'authority_env' | 'user_message'
  readonly sessionKey: string
  readonly onWriteErrorLog: (
    msg: string,
    fields: Record<string, unknown>,
    err: Error,
  ) => void
}): Promise<void> {
  const { proc } = input
  if (!proc) throw new Error('CCB subprocess disappeared before stdin write')
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const done = (err?: Error | null): void => {
      if (settled) return
      settled = true
      if (!err) {
        resolve()
        return
      }
      // Keep one report for this write and preserve the original turn error.
      const fields: Record<string, unknown> = { sessionKey: input.sessionKey, phase: input.phase }
      try {
        proc.stdin.destroy(err)
      } catch {
        fields.stdinDestroyFailed = true
      }
      try {
        proc.kill('SIGKILL')
      } catch {
        fields.killFailed = true
      }
      input.onWriteErrorLog(
        'CCB stdin write failed — destroying subprocess and refusing turn',
        fields,
        err,
      )
      reject(err)
    }
    try {
      proc.stdin.write(input.line, done)
    } catch (err) {
      done(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

export function isLiveInlinePushProcess(
  proc: ChildProcessWithoutNullStreams | null,
  currentProc: ChildProcessWithoutNullStreams | null,
  closed: boolean,
): proc is ChildProcessWithoutNullStreams {
  if (!proc || currentProc !== proc || closed) return false
  if (proc.killed || proc.exitCode != null) return false
  return proc.signalCode == null
}

export async function writeInlineDelegateUserMessage(input: {
  readonly proc: ChildProcessWithoutNullStreams | null
  readonly getCurrentProc: () => ChildProcessWithoutNullStreams | null
  readonly isClosed: () => boolean
  readonly content: string
}): Promise<{ ok: boolean; processAlive: boolean; unknown?: boolean }> {
  const { proc } = input
  if (!isLiveInlinePushProcess(proc, input.getCurrentProc(), input.isClosed())) {
    return { ok: false, processAlive: false }
  }
  const stdin = proc.stdin
  if (!stdin || stdin.writable === false || stdin.destroyed) {
    return { ok: false, processAlive: true }
  }
  guardStdinErrors(stdin)
  const userMsg = {
    type: 'user',
    message: {
      role: 'user',
      content: ccbStdinUserContent(input.content),
    },
    parent_tool_use_id: null,
  }
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (err?: Error | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (typeof proc.off === 'function') proc.off('close', onClose)
        if (typeof stdin.off === 'function') stdin.off('error', onError)
        if (err) reject(err)
        else resolve()
      }
      const timer = setTimeout(() => finish(new Error('ccb stdin write timeout')), 2_000)
      timer.unref?.()
      const onClose = (): void => finish(new Error('ccb process closed during inline push'))
      const onError = (err: Error): void => finish(err)
      if (typeof proc.once === 'function') proc.once('close', onClose)
      if (typeof stdin.once === 'function') stdin.once('error', onError)
      try {
        stdin.write(`${JSON.stringify(userMsg)}\n`, (err) => finish(err))
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)))
      }
    })
    if (!isLiveInlinePushProcess(proc, input.getCurrentProc(), input.isClosed())) {
      return { ok: false, processAlive: false }
    }
    return { ok: true, processAlive: true }
  } catch (err) {
    const live = isLiveInlinePushProcess(
      input.getCurrentProc(),
      input.getCurrentProc(),
      input.isClosed(),
    )
    const message = err instanceof Error ? err.message : ''
    if (live && message.includes('stdin write timeout')) {
      return { ok: false, processAlive: true, unknown: true }
    }
    return { ok: false, processAlive: live }
  }
}

export function writeControlPermissionResponse(
  proc: ChildProcessWithoutNullStreams | null,
  requestId: string,
  response: PermissionResponse,
): boolean {
  if (!proc) return false
  try {
    const payload = {
      type: 'control_response',
      response: { request_id: requestId, subtype: 'success', response },
    }
    proc.stdin.write(`${JSON.stringify(payload)}\n`)
    return true
  } catch {
    return false
  }
}

export function writeControlInterruptRequest(
  proc: ChildProcessWithoutNullStreams | null,
): boolean {
  if (!proc) return false
  try {
    const req = {
      type: 'control_request',
      request_id: `int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      request: { subtype: 'interrupt' },
    }
    proc.stdin.write(`${JSON.stringify(req)}\n`)
    return true
  } catch {
    return false
  }
}
