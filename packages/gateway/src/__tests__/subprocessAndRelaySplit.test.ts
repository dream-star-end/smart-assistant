import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { describe, it } from 'node:test'
import * as cursorSandRelayExports from '../engine/cursorSandRelay.js'
import {
  CURSOR_SAND_NON_RETRYABLE_SUFFIX,
  CURSOR_SAND_UPSTREAM_STALLED,
  CURSOR_SAND_UPSTREAM_TERMINATED,
  TerminalSession,
  addRetryUsage,
  classifyRelayTerminalCode,
  classifyUpstreamReadFailure,
  correctedToolBody,
  cursorSandPromptTooLongMessage,
  isCursorSandOverflow,
  looksLikeInvalidToolIntent,
  usageBlock,
  usageSnapshot,
  type TerminalEvidence,
} from '../engine/relayTerminalClassifier.js'
import {
  advanceCrashBackoffState,
  assertCrashBackoffGateOpen,
  classifySubprocessExitOutcome,
  drainProcessGroupWithBoundedSigkill,
  evaluateStderrDataChunk,
} from '../subprocess/processGroupSupervisor.js'
import {
  CCB_TRANSCRIPT_RETENTION_DAYS,
  appendMaxTurnsCliArgs,
  buildCcbSessionSettings,
  isCcbAdvisorHermeticProfile,
} from '../subprocess/spawnEnvBuilder.js'
import {
  _isOfficialClaudeAbortResult,
  extractNewlineDelimitedLines,
  writeTurnStdinLineOrDestroy,
} from '../subprocess/stdioLineFraming.js'
import * as subprocessRunnerExports from '../subprocessRunner.js'

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('cursorSandRelay & relayTerminalClassifier split export parity (OCV5-1185 P2-1C)', () => {
  it('preserves all public symbols on cursorSandRelay.ts and classifies terminal/overflow states deterministically', async () => {
    assert.equal(typeof cursorSandRelayExports.CursorSandRelay, 'function')
    assert.equal(cursorSandRelayExports.classifyRelayTerminalCode, classifyRelayTerminalCode)
    assert.equal(cursorSandRelayExports.classifyUpstreamReadFailure, classifyUpstreamReadFailure)
    assert.equal(cursorSandRelayExports.isCursorSandOverflow, isCursorSandOverflow)
    assert.equal(
      cursorSandRelayExports.cursorSandPromptTooLongMessage,
      cursorSandPromptTooLongMessage,
    )
    assert.equal(
      cursorSandRelayExports.CURSOR_SAND_NON_RETRYABLE_SUFFIX,
      CURSOR_SAND_NON_RETRYABLE_SUFFIX,
    )

    assert.equal(classifyUpstreamReadFailure(new Error('other side closed'), false), CURSOR_SAND_UPSTREAM_TERMINATED)
    assert.equal(classifyUpstreamReadFailure(new Error('timeout'), true), CURSOR_SAND_UPSTREAM_STALLED)
    assert.equal(classifyRelayTerminalCode('USER_CANCELLED'), 'USER_CANCELLED')
    assert.equal(classifyRelayTerminalCode('CURSOR_SAND_AUTH_HTTP_401: invalid jwt'), 'CURSOR_SAND_AUTH_HTTP_401')
    assert.equal(classifyRelayTerminalCode(Object.assign(new Error('aborted'), { name: 'AbortError' })), 'CURSOR_SAND_ABORTED')

    assert.equal(isCursorSandOverflow({ status: 413 }), true)
    assert.equal(isCursorSandOverflow({ errorType: 2 }), true)
    assert.equal(isCursorSandOverflow({ text: 'Context window exceeded for model' }), true)
    assert.equal(isCursorSandOverflow({ status: 500, text: 'internal error' }), false)

    // Usage accounting & retry merge
    const dst = {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 60,
      cacheWriteTokens: 10,
      usageSeen: true,
    }
    addRetryUsage(dst, {
      inputTokens: 50,
      outputTokens: 15,
      cacheReadTokens: 30,
      cacheWriteTokens: 0,
      usageSeen: true,
    })
    assert.deepEqual(usageBlock(dst), {
      input_tokens: 50,
      output_tokens: 35,
      cache_read_input_tokens: 90,
      cache_creation_input_tokens: 10,
    })
    assert.equal(usageSnapshot(dst).output_tokens, 35)

    // TerminalSession notifies at most once
    const events: TerminalEvidence[] = []
    const term = new TerminalSession(async (ev) => {
      events.push(ev)
    })
    await term.notify(dst, 'completed')
    await term.notifyCatch(dst, new Error('CURSOR_SAND_UPSTREAM_STALLED'))
    assert.equal(events.length, 1)
    assert.equal(events[0]?.outcome, 'completed')

    // Invalid tool intent detection & correction prompt builder
    const tools = [
      {
        name: 'Read',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    ]
    assert.equal(looksLikeInvalidToolIntent('tool_call: {"name":"Read"}', tools), true)
    const fixedBody = correctedToolBody({ messages: [{ role: 'user', content: 'hi' }] }, 'bad')
    assert.equal(Array.isArray(fixedBody.messages) && fixedBody.messages.length, 3)
  })
})

describe('subprocess/ split export parity, framing, backoff, and process-group cleanup (OCV5-1185 P2-1C)', () => {
  it('preserves all public compatibility symbols on subprocessRunner.ts and pure framing/backoff helpers', () => {
    assert.equal(typeof subprocessRunnerExports.SubprocessRunner, 'function')
    assert.equal(subprocessRunnerExports.CCB_TRANSCRIPT_RETENTION_DAYS, CCB_TRANSCRIPT_RETENTION_DAYS)
    assert.equal(subprocessRunnerExports.buildCcbSessionSettings, buildCcbSessionSettings)
    assert.equal(subprocessRunnerExports.appendMaxTurnsCliArgs, appendMaxTurnsCliArgs)
    assert.equal(subprocessRunnerExports.isCcbAdvisorHermeticProfile, isCcbAdvisorHermeticProfile)
    assert.equal(subprocessRunnerExports._isOfficialClaudeAbortResult, _isOfficialClaudeAbortResult)

    assert.deepEqual(buildCcbSessionSettings({ foo: 'bar' }), {
      foo: 'bar',
      cleanupPeriodDays: 120,
    })
    assert.deepEqual(appendMaxTurnsCliArgs(['--print', ''], 5, 'ccb'), [
      '--print',
      '--max-turns',
      '5',
      '',
    ])
    assert.deepEqual(appendMaxTurnsCliArgs(['--print', '--add-dir', '/w'], 3, 'official-cc'), [
      '--print',
      '--max-turns',
      '3',
      '--add-dir',
      '/w',
    ])

    // Multi-chunk newline framing without losing partial JSONL suffixes
    const step1 = extractNewlineDelimitedLines('', '{"a":1}\n{"b":')
    assert.deepEqual(step1.lines, ['{"a":1}'])
    assert.equal(step1.remainingBuf, '{"b":')
    const step2 = extractNewlineDelimitedLines(step1.remainingBuf, '2}\n  \n{"c":3}\n')
    assert.deepEqual(step2.lines, ['{"b":2}', '{"c":3}'])
    assert.equal(step2.remainingBuf, '')

    // Crash-loop exponential backoff & stable-uptime reset
    const tracker = { consecutiveCrashes: 0, backoffUntil: 0, lastStartAt: 0 }
    const b1 = advanceCrashBackoffState(tracker, 1_000, { baseMs: 500, maxMs: 30_000 })
    assert.equal(b1.consecutiveCrashes, 1)
    assert.equal(b1.backoffMs, 500)
    assert.throws(() => assertCrashBackoffGateOpen(tracker, 1_200), /crash-looping/)
    assert.doesNotThrow(() => assertCrashBackoffGateOpen(tracker, 1_600))

    tracker.lastStartAt = 2_000
    const bReset = advanceCrashBackoffState(tracker, 2_000 + 6 * 60_000, {
      baseMs: 500,
      maxMs: 30_000,
      stableUptimeMs: 5 * 60_000,
    })
    assert.equal(bReset.consecutiveCrashes, 1)

    // Stderr line reset & exit classification
    const okChunk = evaluateStderrDataChunk({ chunk: 'warn line\n', prevTail: '', prevBufBytes: 12 })
    assert.equal(okChunk.nextBufBytes, 0)
    assert.equal(okChunk.overflowSize, null)

    const officialAbortOutcome = classifySubprocessExitOutcome({
      harness: 'official-cc',
      boxResidentCc: false,
      shuttingDown: false,
      abortResultObserved: true,
      code: 1,
      signal: null,
    })
    assert.deepEqual(officialAbortOutcome, { crashed: false, skipCrashLoop: false })
  })

  it('preserves a refused turn and reports both cleanup failures without a second error', async t => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'])
    await new Promise<void>(resolve => child.once('close', () => resolve()))
    const refused = new Error('refused')
    t.mock.method(child.stdin, 'write', () => { throw refused })
    t.mock.method(child.stdin, 'destroy', () => { throw new Error('private cleanup failure') })
    const kill = t.mock.method(child, 'kill', () => { throw new Error('private cleanup failure') })
    const reports: Record<string, unknown>[] = []
    await assert.rejects(writeTurnStdinLineOrDestroy({
      proc: child,
      phase: 'user_message',
      line: 'private input',
      sessionKey: 'test',
      onWriteErrorLog: (_message, fields, error) => {
        assert.equal(error, refused)
        reports.push(fields)
      },
    }), error => error === refused)
    assert.equal(kill.mock.callCount(), 1)
    assert.deepEqual(reports, [{
      sessionKey: 'test', phase: 'user_message', stdinDestroyFailed: true, killFailed: true,
    }])
  })

  it('still observes the child close if stdin refuses EOF', async t => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'])
    const end = t.mock.method(child.stdin, 'end', () => { throw new Error('stdin refused EOF') })
    assert.equal(await drainProcessGroupWithBoundedSigkill(child), true)
    assert.equal(end.mock.callCount(), 1)
  })

  it('drains graceful stdin-EOF child cleanly and reaps stubborn detached process groups via bounded SIGKILL', async () => {
    // 1. Graceful exit when child terminates on stdin EOF
    const graceful = spawn(
      process.execPath,
      ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'],
      { detached: true, stdio: ['pipe', 'pipe', 'pipe'] },
    ) as ChildProcessWithoutNullStreams
    const gracefulClosed = await drainProcessGroupWithBoundedSigkill(graceful)
    assert.equal(gracefulClosed, true)

    // 2. Stubborn detached process group with a child member ignoring stdin EOF & SIGTERM
    const prevGrace = process.env.OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS
    const prevDrain = process.env.OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS
    process.env.OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS = '60'
    process.env.OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS = '1500'
    try {
      const script = [
        'const { spawn } = require("node:child_process");',
        'process.on("SIGTERM", () => {});',
        'const sub = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });',
        'process.stdout.write(String(sub.pid) + "\\n");',
        'setInterval(() => {}, 1000);',
      ].join(' ')
      const leader = spawn(process.execPath, ['-e', script], {
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      }) as ChildProcessWithoutNullStreams

      const leaderPid = leader.pid!
      const subPid = await new Promise<number>((resolve, reject) => {
        let buf = ''
        const timer = setTimeout(() => reject(new Error('timed out waiting for sub.pid')), 5_000)
        leader.stdout.setEncoding('utf8')
        leader.stdout.on('data', (chunk: string) => {
          buf += chunk
          const nl = buf.indexOf('\n')
          if (nl >= 0) {
            clearTimeout(timer)
            resolve(Number.parseInt(buf.slice(0, nl).trim(), 10))
          }
        })
      })

      assert.equal(isPidAlive(leaderPid), true)
      assert.equal(isPidAlive(subPid), true)

      const closed = await drainProcessGroupWithBoundedSigkill(leader)
      assert.equal(closed, true)

      // Both the detached group leader and its descendant in the same PGID must be dead
      for (let i = 0; i < 20 && (isPidAlive(leaderPid) || isPidAlive(subPid)); i++) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(isPidAlive(leaderPid), false, 'detached group leader must be reaped')
      assert.equal(isPidAlive(subPid), false, 'same-group descendant process must be reaped')
    } finally {
      if (prevGrace === undefined) {
        Reflect.deleteProperty(process.env, 'OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS')
      } else {
        process.env.OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS = prevGrace
      }
      if (prevDrain === undefined) {
        Reflect.deleteProperty(process.env, 'OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS')
      } else {
        process.env.OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS = prevDrain
      }
    }
  })
})
