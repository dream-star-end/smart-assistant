/**
 * OCV5-1198 regression tests:
 *  1. Headless channels (cron / delegate / auto-dream) auto-deny engine
 *     `permission_request` events so `waitingForUserInput` cannot suppress
 *     the liveness watchdog forever and leak `memory-barrier.lock` + CLI.
 *  2. `handleTurnIdleTimeoutError` escalates from `interrupt()` to `shutdown()`
 *     and never blocks `finally` forever when a wedged turn refuses to settle.
 *  3. `CronScheduler.removeJob()` interrupts and destroys any in-flight
 *     isolated cron session for that jobId.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

const isolatedHome = mkdtempSync(join(tmpdir(), 'oc-headless-leak-'))
process.env.OPENCLAUDE_HOME = isolatedHome

after(() => {
  rmSync(isolatedHome, { recursive: true, force: true })
})

const { CronScheduler } = await import('../cronScheduler.js')
const {
  TurnIdleTimeoutError,
  handleTurnIdleTimeoutError,
  isHeadlessNoPermissionChannel,
  wrapOnEventForHeadlessPermissionAutoDeny,
} = await import('../session/submitLifecycle.js')
import type { AgentSession } from '../sessionTypes.js'

describe('OCV5-1198 headless permission_request auto-deny', () => {
  it('auto-denies permission_request on cron, delegate, and auto-dream while forwarding event', () => {
    for (const channel of ['cron', 'delegate', 'auto-dream'] as const) {
      assert.equal(isHeadlessNoPermissionChannel(channel), true)
      const responses: Array<{ requestId: string; response: unknown }> = []
      const forwarded: unknown[] = []
      const session = {
        channel,
        sessionKey: `agent:main:${channel}:dm:job-1`,
        runner: {
          sendPermissionResponse(requestId: string, response: unknown) {
            responses.push({ requestId, response })
            return true
          },
        },
      } as unknown as Pick<AgentSession, 'channel' | 'sessionKey' | 'runner'>

      const wrapped = wrapOnEventForHeadlessPermissionAutoDeny({
        session,
        onEvent: (e) => forwarded.push(e),
      })
      const permEvent = {
        kind: 'permission_request' as const,
        request: {
          requestId: 'req-42',
          toolName: 'Bash',
          toolUseId: 'tool-99',
          input: { command: 'echo hi' },
          permissionSuggestions: [],
        },
      }
      wrapped(permEvent)

      assert.equal(responses.length, 1, `${channel} must send deny response`)
      assert.equal(responses[0]!.requestId, 'req-42')
      assert.deepEqual(responses[0]!.response, {
        behavior: 'deny',
        message: `Permission prompts are not supported in headless ${channel} sessions`,
        toolUseID: 'tool-99',
      })
      assert.equal(forwarded.length, 1, 'downstream collector/tape must still observe event')
      assert.equal(forwarded[0], permEvent)
    }
  })

  it('does NOT auto-deny permission_request on interactive channels (webchat / wechat)', () => {
    for (const channel of ['webchat', 'wechat', 'telegram']) {
      assert.equal(isHeadlessNoPermissionChannel(channel), false)
      let called = false
      const original = () => {}
      const wrapped = wrapOnEventForHeadlessPermissionAutoDeny({
        session: {
          channel,
          sessionKey: `agent:main:${channel}:dm:u1`,
          runner: {
            sendPermissionResponse() {
              called = true
              return true
            },
          },
        } as unknown as Pick<AgentSession, 'channel' | 'sessionKey' | 'runner'>,
        onEvent: original,
      })
      assert.equal(wrapped, original)
      assert.equal(called, false)
    }
  })
})

describe('OCV5-1198 handleTurnIdleTimeoutError bounded drain & escalation', () => {
  it('escalates to runner.shutdown() and detaches wedged turn so finally releases locks', async () => {
    let interrupted = 0
    let shutdownCalls = 0
    const errors: unknown[] = []
    const abort = new AbortController()
    const timeoutErr = new TurnIdleTimeoutError('idle timeout (900s no output)')
    abort.abort(timeoutErr)

    const session = {
      sessionKey: 'agent:main:cron:dm:stuck',
      runner: {
        interrupt() {
          interrupted += 1
          return true
        },
        async shutdown() {
          shutdownCalls += 1
        },
      },
    } as unknown as AgentSession

    // A turn promise that never settles even after interrupt() and shutdown().
    const wedgedTurnRun = new Promise<void>(() => {})
    let finallyRan = false
    const startedAt = Date.now()
    try {
      await handleTurnIdleTimeoutError({
        err: timeoutErr,
        session,
        traceId: 'trace-wedged',
        logicalTurnAbort: abort,
        logicalTurnRun: wedgedTurnRun,
        onEvent: (e) => errors.push(e),
        trackPersistence: () => {},
        drainGraceMs: 40,
        shutdownGraceMs: 40,
      })
    } finally {
      finallyRan = true
    }

    assert.equal(finallyRan, true, 'finally block must execute to release memory-barrier.lock')
    assert.equal(interrupted, 1)
    assert.equal(
      shutdownCalls,
      1,
      'must escalate to runner.shutdown() when interrupt() does not drain',
    )
    assert.ok(Date.now() - startedAt < 2_000, 'bounded escalation must not hang')
    assert.equal(errors.length, 1)
  })

  it('does NOT call runner.shutdown() when interrupt() drains the turn within grace', async () => {
    let shutdownCalls = 0
    let interruptCalls = 0
    let drained = false
    const abort = new AbortController()
    const timeoutErr = new TurnIdleTimeoutError('idle timeout (300s no output)')
    abort.abort(timeoutErr)

    let settleTurn!: () => void
    const turnRun = new Promise<void>((resolve) => {
      settleTurn = resolve
    })
    const session = {
      sessionKey: 'agent:main:webchat:dm:clean',
      runner: {
        interrupt() {
          interruptCalls += 1
          setImmediate(() => {
            drained = true
            settleTurn()
          })
          return true
        },
        async shutdown() {
          shutdownCalls += 1
        },
      },
    } as unknown as AgentSession

    await handleTurnIdleTimeoutError({
      err: timeoutErr,
      session,
      traceId: 'trace-clean',
      logicalTurnAbort: abort,
      logicalTurnRun: turnRun,
      onEvent: () => {},
      trackPersistence: () => {},
      drainGraceMs: 500,
      shutdownGraceMs: 500,
    })
    assert.equal(interruptCalls, 1)
    assert.equal(drained, true, 'idle handler must wait for the interrupted turn')
    assert.equal(shutdownCalls, 0)
  })
})

describe('OCV5-1198 CronScheduler.removeJob reaps in-flight isolated session', () => {
  it('interrupts and destroys active isolated session when job is removed mid-run', async () => {
    const dir = isolatedHome
    // Seed cron.yaml with the job so removeCronJobImpl finds and removes it.
    writeFileSync(
      join(dir, 'cron.yaml'),
      `jobs:\n  - id: stuck-job-1\n    agent: main\n    schedule: "*/5 * * * *"\n    prompt: "check"\n    enabled: true\n    deliver: local\n`,
      'utf8',
    )
    writeFileSync(join(dir, 'agents.yaml'), 'agents:\n  - id: main\n    name: Main\n', 'utf8')

    const interrupted: string[] = []
    const destroyed: string[] = []
    let releaseSubmit!: () => void
    let markSubmitted!: () => void
    const submitted = new Promise<void>((r) => {
      markSubmitted = r
    })
    const submitGate = new Promise<void>((r) => {
      releaseSubmit = r
    })

    const activeKey = 'agent:main:cron:dm:stuck-job-1:cron.manual.test'
    const sched = new CronScheduler(
      { defaults: { model: 'deepseek-v4-flash' } } as any,
      {
        getOrCreate: async () => ({
          sessionKey: activeKey,
          agentId: 'main',
          channel: 'cron',
          runner: { interrupt: () => true, sendPermissionResponse: () => true },
        }),
        submit: async () => {
          markSubmitted()
          await submitGate
        },
        interrupt: (key: string) => {
          interrupted.push(key)
          return true
        },
        destroySession: async (key: string) => {
          destroyed.push(key)
          releaseSubmit()
        },
      } as any,
      async () => {},
    )

    // Start an isolated run in the background, then delete the job while it is stuck.
    const runPromise = sched.runJobNow('stuck-job-1')
    await submitted
    const removed = await sched.removeJob('stuck-job-1')
    assert.equal(removed, true)
    await runPromise

    assert.ok(
      interrupted.some((k) => k.includes('stuck-job-1')),
      `expected interrupt for stuck-job-1, got ${JSON.stringify(interrupted)}`,
    )
    assert.ok(
      destroyed.some((k) => k.includes('stuck-job-1')),
      `expected destroySession for stuck-job-1, got ${JSON.stringify(destroyed)}`,
    )
  })
})
