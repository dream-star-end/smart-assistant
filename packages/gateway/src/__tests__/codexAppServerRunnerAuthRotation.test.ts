/**
 * OCV5-1371 — CodexAppServerRunner auth.json fingerprint recycle & single-retry
 * on zero-output usageLimitExceeded + end-to-end rate_limited error taxonomy.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/codexAppServerRunnerAuthRotation.test.ts
 */
import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import type { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { SessionStreamEvent } from '../ccbMessageParser.js'
import { CodexAdapter, buildCodexBillingEvent } from '../engine/codexAdapter.js'
import {
  CodexAppServerRunner,
  __setCodexAppServerSpawnForTests,
} from '../engine/codexAppServerRunner.js'
import { _setCodexDelegateContextRefreshMsForTests } from '../engine/codexTurnExecution.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { type AgentSession, SessionManager } from '../sessionManager.js'
import { _buildEngineErrorFrame } from '../turnFrames.js'
import { handleV3CodexRelayLocal, V3_CODEX_RELAY_PREFIX } from '../v3CodexRelay.js'
import {
  type V3MasterSink,
  type V3MasterSinkPayload,
  setV3MasterSinkSingleton,
} from '../v3MasterSink.js'

type JsonRpcRequest = { jsonrpc: string; id: number | string; method: string; params?: unknown }

class FakeCodexProc extends EventEmitter {
  pid: number
  killed = false
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  written: JsonRpcRequest[] = []
  onRequest: ((req: JsonRpcRequest, proc: FakeCodexProc) => void) | null = null
  stdin = Object.assign(new EventEmitter(), {
    write: (line: string, callback?: (error?: Error | null) => void) => {
      const req = JSON.parse(line) as JsonRpcRequest
      this.written.push(req)
      this.onRequest?.(req, this)
      if (callback) setImmediate(() => callback())
      return true
    },
  })

  constructor(pid: number) {
    super()
    this.pid = pid
  }

  kill(sig: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.killed) return true
    this.killed = true
    this.signalCode = sig
    setImmediate(() => {
      this.exitCode = 0
      this.emit('close', 0, sig)
    })
    return true
  }

  reply(obj: unknown): void {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8'))
  }

  respondTo(id: number | string, result: unknown): void {
    this.reply({ jsonrpc: '2.0', id, result })
  }

  respondError(id: number | string, code: number, message: string): void {
    this.reply({ jsonrpc: '2.0', id, error: { code, message } })
  }

  notify(method: string, params: unknown): void {
    this.reply({ jsonrpc: '2.0', method, params })
  }
}

interface AuthSandbox {
  codexHome: string
  roDir: string
  writeAuth: (payload: Record<string, unknown>) => void
  cleanup: () => void
}

function makeAuthSandbox(initialPayload?: Record<string, unknown>): AuthSandbox {
  const codexHome = mkdtempSync(join(tmpdir(), 'oc-codex-auth-home-'))
  const roDir = mkdtempSync(join(tmpdir(), 'oc-codex-auth-ro-'))
  const target = join(roDir, 'auth.json')
  const link = join(codexHome, 'auth.json')
  let seq = 0
  const writeAuth = (payload: Record<string, unknown>) => {
    const tmp = join(roDir, `auth.json.tmp.${++seq}`)
    writeFileSync(tmp, JSON.stringify(payload), 'utf8')
    renameSync(tmp, target)
  }
  if (initialPayload) {
    writeAuth(initialPayload)
    symlinkSync(target, link)
  }
  return {
    codexHome,
    roDir,
    writeAuth,
    cleanup: () => {
      rmSync(codexHome, { recursive: true, force: true })
      rmSync(roDir, { recursive: true, force: true })
    },
  }
}

let savedCodexHome: string | undefined
const cleanups: Array<() => void> = []

function setCodexHome(dir: string | undefined): void {
  if (savedCodexHome === undefined && 'CODEX_HOME' in process.env) {
    savedCodexHome = process.env.CODEX_HOME
  }
  if (dir === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = dir
}

afterEach(() => {
  __setCodexAppServerSpawnForTests(null)
  setV3MasterSinkSingleton(null)
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!()
    } catch {
      /* ignore cleanup errors in tests */
    }
  }
  if (savedCodexHome === undefined) delete process.env.CODEX_HOME
  else process.env.CODEX_HOME = savedCodexHome
  savedCodexHome = undefined
})

function makeConfigStub(): OpenClaudeConfig {
  return {
    version: 1,
    gateway: { bind: '127.0.0.1', port: 0, accessToken: '' },
    auth: { mode: 'subscription', claudeCodePath: '' },
    sessions: { dbPath: '' },
  } as unknown as OpenClaudeConfig
}

function makeCapturingSink(): { sink: V3MasterSink; payloads: V3MasterSinkPayload[] } {
  const payloads: V3MasterSinkPayload[] = []
  const sink = {
    persistOrQueue: async (payload: V3MasterSinkPayload) => {
      payloads.push(payload)
      return { ok: true }
    },
    attemptOnce: async () => {
      throw new Error('not used in this test')
    },
  } as unknown as V3MasterSink
  return { sink, payloads }
}

describe('OCV5-1371: CodexAppServerRunner auth.json recycle & usage-limit retry', () => {
  test('recycles warm process when auth.json rotates between turns, preserves threadId, and clears stale rateLimits', async () => {
    const auth = makeAuthSandbox({ tokens: { access_token: 'acct-A-tok' } })
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-warm-'))
    cleanups.push(() => auth.cleanup(), () => rmSync(workDir, { recursive: true, force: true }))
    setCodexHome(auth.codexHome)

    const procs: FakeCodexProc[] = []
    let nextPid = 41_000
    let turnCounter = 0

    __setCodexAppServerSpawnForTests((() => {
      const procIndex = procs.length
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') {
          proc.respondTo(req.id, {})
        } else if (req.method === 'thread/start') {
          proc.respondTo(req.id, { thread: { id: 'thr-warm-1' } })
        } else if (req.method === 'thread/resume') {
          proc.respondTo(req.id, {})
        } else if (req.method === 'turn/start') {
          const turnId = `turn-${++turnCounter}`
          proc.respondTo(req.id, { turn: { id: turnId, status: 'inProgress' } })
          setImmediate(() => {
            if (procIndex === 0 && turnCounter === 2) {
              // Emit a 100% rateLimits update on proc #0 right after turn 2 completes,
              // simulating a late notification from Account A before rotation.
              proc.notify('account/rateLimits/updated', {
                rateLimits: {
                  primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_900_000_000 },
                },
              })
            }
            proc.notify('item/agentMessage/delta', {
              threadId: 'thr-warm-1',
              turnId,
              itemId: `msg-${turnId}`,
              delta: `reply-proc-${procIndex}-turn-${turnCounter}`,
            })
            proc.notify('turn/completed', {
              threadId: 'thr-warm-1',
              turn: { id: turnId, status: 'completed', durationMs: 5 },
            })
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:warm-rotate',
      agentId: 'main',
      cwd: workDir,
    })
    const messages: Array<Record<string, unknown>> = []
    runner.on('message', (m) => messages.push(m as Record<string, unknown>))

    try {
      await runner.submit('turn 1', 'req-1')
      assert.equal(procs.length, 1)

      // Unchanged auth.json -> must reuse proc #0
      await runner.submit('turn 2', 'req-2')
      assert.equal(procs.length, 1)

      // Inject another late 100% rateLimits snapshot on proc #0 after turn 2 settled
      procs[0]!.notify('account/rateLimits/updated', {
        rateLimits: {
          primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: 1_900_000_000 },
        },
      })

      // Rotate auth.json atomically to Account B
      auth.writeAuth({ tokens: { access_token: 'acct-B-tok' } })

      await runner.submit('turn 3', 'req-3')
      assert.equal(procs.length, 2, 'warm proc must be recycled after auth.json changed')
      assert.equal(procs[0]!.killed, true, 'old proc must be killed')
      const resumeReq = procs[1]!.written.find((r) => r.method === 'thread/resume')
      assert.ok(resumeReq, 'new proc must resume existing threadId')
      assert.equal((resumeReq.params as { threadId?: string }).threadId, 'thr-warm-1')

      const results = messages.filter((m) => m.type === 'result')
      assert.equal(results.length, 3)
      assert.equal(results[2]!.is_error, false)
      assert.equal(results[2]!.result, 'reply-proc-1-turn-3')
      assert.equal(
        results[2]!.rateLimits,
        undefined,
        'stale Account A rateLimits must be cleared when recycling for auth change',
      )
    } finally {
      await runner.shutdown()
    }
  })

  test('invalidates preheated process and unannounced thread when auth.json rotates before first submit', async () => {
    const auth = makeAuthSandbox({ tokens: { access_token: 'preheat-A' } })
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-preheat-'))
    cleanups.push(() => auth.cleanup(), () => rmSync(workDir, { recursive: true, force: true }))
    setCodexHome(auth.codexHome)

    const procs: FakeCodexProc[] = []
    let nextPid = 42_000

    __setCodexAppServerSpawnForTests((() => {
      const idx = procs.length
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') {
          proc.respondTo(req.id, {})
        } else if (req.method === 'thread/start') {
          proc.respondTo(req.id, { thread: { id: `thr-preheat-${idx}` } })
        } else if (req.method === 'turn/start') {
          proc.respondTo(req.id, { turn: { id: `turn-${idx}`, status: 'inProgress' } })
          setImmediate(() => {
            proc.notify('item/agentMessage/delta', {
              threadId: `thr-preheat-${idx}`,
              turnId: `turn-${idx}`,
              itemId: `msg-${idx}`,
              delta: 'ok-after-preheat-rotate',
            })
            proc.notify('turn/completed', {
              threadId: `thr-preheat-${idx}`,
              turn: { id: `turn-${idx}`, status: 'completed', durationMs: 4 },
            })
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:preheat-rotate',
      agentId: 'main',
      cwd: workDir,
    })
    const sessionIds: string[] = []
    runner.on('session_id', (id) => sessionIds.push(String(id)))

    try {
      await runner.preheat()
      assert.equal(procs.length, 1)
      assert.deepEqual(sessionIds, [], 'preheat thread remains unannounced')

      // Rotate auth.json after preheat completes
      auth.writeAuth({ tokens: { access_token: 'preheat-B' } })

      await runner.submit('hello', 'req-preheat')
      assert.equal(procs.length, 2, 'preheated proc must be recycled when auth.json rotated')
      assert.equal(procs[0]!.killed, true)
      assert.ok(
        procs[1]!.written.some((r) => r.method === 'thread/start'),
        'fresh proc must start a clean thread after discarding unannounced preheat thread',
      )
      assert.ok(
        !procs[1]!.written.some((r) => r.method === 'thread/resume'),
        'must not resume discarded unannounced preheat thread',
      )
      assert.deepEqual(sessionIds, ['thr-preheat-1'])
    } finally {
      await runner.shutdown()
    }
  })

  test('no auth.json on disk (fingerprint null) is a pure no-op and reuses warm proc', async () => {
    const auth = makeAuthSandbox() // no auth.json written
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-noauth-'))
    cleanups.push(() => auth.cleanup(), () => rmSync(workDir, { recursive: true, force: true }))
    setCodexHome(auth.codexHome)

    const procs: FakeCodexProc[] = []
    let nextPid = 43_000
    let turnNum = 0

    __setCodexAppServerSpawnForTests((() => {
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') proc.respondTo(req.id, {})
        else if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: 'thr-null' } })
        else if (req.method === 'turn/start') {
          const turnId = `t-${++turnNum}`
          proc.respondTo(req.id, { turn: { id: turnId, status: 'inProgress' } })
          setImmediate(() => {
            proc.notify('turn/completed', {
              threadId: 'thr-null',
              turn: { id: turnId, status: 'completed', durationMs: 2 },
            })
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:noauth',
      agentId: 'main',
      cwd: workDir,
    })

    try {
      await runner.submit('t1', 'req-1')
      await runner.submit('t2', 'req-2')
      assert.equal(procs.length, 1)
    } finally {
      await runner.shutdown()
    }
  })

  test('usageLimitExceeded with zero output waits for auth.json rotation, recycles proc, and retries ONCE transparently', async () => {
    const auth = makeAuthSandbox({ tokens: { access_token: 'acct-exhausted' } })
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-retry-ok-'))
    cleanups.push(() => auth.cleanup(), () => rmSync(workDir, { recursive: true, force: true }))
    setCodexHome(auth.codexHome)

    const procs: FakeCodexProc[] = []
    let nextPid = 44_000

    __setCodexAppServerSpawnForTests((() => {
      const idx = procs.length
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') {
          proc.respondTo(req.id, {})
        } else if (req.method === 'thread/start') {
          proc.respondTo(req.id, { thread: { id: 'thr-retry-1' } })
        } else if (req.method === 'thread/resume') {
          proc.respondTo(req.id, {})
        } else if (req.method === 'turn/start') {
          const turnId = `turn-${idx}`
          proc.respondTo(req.id, { turn: { id: turnId, status: 'inProgress' } })
          setImmediate(() => {
            if (idx === 0) {
              // Account A sends 100% rate limits + usageLimitExceeded failure with zero output
              proc.notify('account/rateLimits/updated', {
                rateLimits: {
                  primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_900_000_000 },
                },
              })
              proc.notify('turn/completed', {
                threadId: 'thr-retry-1',
                turn: {
                  id: turnId,
                  status: 'failed',
                  durationMs: 10,
                  error: {
                    message: 'You’ve hit your usage limit. Upgrade to Pro or try again later.',
                    codexErrorInfo: 'usageLimitExceeded',
                  },
                },
              })
              // Simulate async host codexDisableFanout rotating auth.json 20ms later
              setTimeout(() => {
                auth.writeAuth({ tokens: { access_token: 'acct-fresh-B' } })
              }, 20)
            } else {
              proc.notify('item/agentMessage/delta', {
                threadId: 'thr-retry-1',
                turnId,
                itemId: 'msg-b',
                delta: 'recovered from account B',
              })
              proc.notify('turn/completed', {
                threadId: 'thr-retry-1',
                turn: { id: turnId, status: 'completed', durationMs: 12 },
              })
            }
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:usage-retry-ok',
      agentId: 'main',
      cwd: workDir,
      authRotationPollIntervalMs: 5,
      authRotationWaitWindowMs: 500,
    })
    const messages: Array<Record<string, unknown>> = []
    runner.on('message', (m) => messages.push(m as Record<string, unknown>))

    try {
      await runner.submit('solve this', 'req-retry-ok')
      assert.equal(procs.length, 2, 'must spawn replacement proc after auth.json rotation')
      assert.equal(procs[0]!.killed, true)
      assert.ok(procs[1]!.written.some((r) => r.method === 'thread/resume'))
      assert.equal(procs[1]!.written.filter((r) => r.method === 'turn/start').length, 1)

      const results = messages.filter((m) => m.type === 'result')
      assert.equal(results.length, 1, 'upper layers must see exactly one terminal result frame')
      assert.equal(results[0]!.is_error, false)
      assert.equal(results[0]!.result, 'recovered from account B')
      assert.equal(results[0]!.requestId, 'req-retry-ok')
      assert.equal(
        results[0]!.rateLimits,
        undefined,
        'Account A 100% rateLimits must not leak onto Account B success billing frame',
      )
    } finally {
      await runner.shutdown()
    }
  })

  test('usageLimitExceeded retry falls back to thread/start if fresh thread has no persisted rollout yet', async () => {
    const auth = makeAuthSandbox({ tokens: { access_token: 'acct-A' } })
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-missing-rollout-'))
    cleanups.push(() => auth.cleanup(), () => rmSync(workDir, { recursive: true, force: true }))
    setCodexHome(auth.codexHome)

    const procs: FakeCodexProc[] = []
    let nextPid = 45_000

    __setCodexAppServerSpawnForTests((() => {
      const idx = procs.length
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') {
          proc.respondTo(req.id, {})
        } else if (req.method === 'thread/start') {
          proc.respondTo(req.id, { thread: { id: `thr-fresh-${idx}` } })
        } else if (req.method === 'thread/resume') {
          proc.respondError(req.id, -32600, 'no rollout found for thread id thr-fresh-0')
        } else if (req.method === 'turn/start') {
          const tid = (req.params as { threadId?: string }).threadId ?? `thr-fresh-${idx}`
          proc.respondTo(req.id, { turn: { id: `turn-${idx}`, status: 'inProgress' } })
          setImmediate(() => {
            if (idx === 0) {
              auth.writeAuth({ tokens: { access_token: 'acct-B' } })
              proc.notify('turn/completed', {
                threadId: tid,
                turn: {
                  id: `turn-${idx}`,
                  status: 'failed',
                  durationMs: 5,
                  error: { message: 'usage_limit_reached', codexErrorInfo: 'other' },
                },
              })
            } else {
              proc.notify('item/agentMessage/delta', {
                threadId: tid,
                turnId: `turn-${idx}`,
                itemId: 'msg-fallback',
                delta: 'fresh-thread-ok',
              })
              proc.notify('turn/completed', {
                threadId: tid,
                turn: { id: `turn-${idx}`, status: 'completed', durationMs: 5 },
              })
            }
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:missing-rollout',
      agentId: 'main',
      cwd: workDir,
      authRotationPollIntervalMs: 5,
      authRotationWaitWindowMs: 200,
    })
    const messages: Array<Record<string, unknown>> = []
    const sessionIds: string[] = []
    runner.on('message', (m) => messages.push(m as Record<string, unknown>))
    runner.on('session_id', (id) => sessionIds.push(String(id)))

    try {
      await runner.submit('first message', 'req-fresh')
      assert.equal(procs.length, 2)
      assert.ok(procs[1]!.written.some((r) => r.method === 'thread/resume'))
      assert.ok(procs[1]!.written.some((r) => r.method === 'thread/start'))
      assert.deepEqual(sessionIds, ['thr-fresh-0', 'thr-fresh-1'])
      const results = messages.filter((m) => m.type === 'result')
      assert.equal(results.length, 1)
      assert.equal(results[0]!.is_error, false)
      assert.equal(results[0]!.result, 'fresh-thread-ok')
    } finally {
      await runner.shutdown()
    }
  })

  test('strictly retries at most once even if replacement account also hits usageLimitExceeded and auth rotates again', async () => {
    const auth = makeAuthSandbox({ tokens: { access_token: 'acct-1' } })
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-max-once-'))
    cleanups.push(() => auth.cleanup(), () => rmSync(workDir, { recursive: true, force: true }))
    setCodexHome(auth.codexHome)

    const procs: FakeCodexProc[] = []
    let nextPid = 46_000

    __setCodexAppServerSpawnForTests((() => {
      const idx = procs.length
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') proc.respondTo(req.id, {})
        else if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: 'thr-once' } })
        else if (req.method === 'thread/resume') proc.respondTo(req.id, {})
        else if (req.method === 'turn/start') {
          proc.respondTo(req.id, { turn: { id: `turn-${idx}`, status: 'inProgress' } })
          setImmediate(() => {
            // Rotate auth.json on BOTH failures — runner must still stop after 1 retry
            auth.writeAuth({ tokens: { access_token: `acct-${idx + 2}` } })
            proc.notify('turn/completed', {
              threadId: 'thr-once',
              turn: {
                id: `turn-${idx}`,
                status: 'failed',
                durationMs: 4,
                error: {
                  message: 'You’ve hit your usage limit.',
                  codexErrorInfo: 'usageLimitExceeded',
                },
              },
            })
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:max-once',
      agentId: 'main',
      cwd: workDir,
      authRotationPollIntervalMs: 5,
      authRotationWaitWindowMs: 200,
    })
    const messages: Array<Record<string, unknown>> = []
    runner.on('message', (m) => messages.push(m as Record<string, unknown>))

    try {
      await runner.submit('hi', 'req-max-once')
      assert.equal(procs.length, 2, 'must spawn at most 2 procs (initial + 1 auth-switch retry)')
      const results = messages.filter((m) => m.type === 'result')
      assert.equal(results.length, 1)
      assert.equal(results[0]!.is_error, true)
      assert.equal(results[0]!.errorClass, 'rate_limited')
    } finally {
      await runner.shutdown()
    }
  })

  for (const status of ['failed', 'completed', 'interrupted'] as const) {
    test(`relay replay before turn/start ACK: ${status} emits once without mixed quota or whole-turn retry`, async () => {
      const auth = makeAuthSandbox({ tokens: { access_token: 'acct-A' } })
      cleanups.push(() => auth.cleanup())
      setCodexHome(auth.codexHome)
      const threadId = 'thr-replayed'
      const turnId = `turn-replayed-${status}`
      const proc = new FakeCodexProc(46_900)
      let started!: (req: JsonRpcRequest) => void
      const start = new Promise<JsonRpcRequest>(resolve => { started = resolve })
      let spawns = 0
      __setCodexAppServerSpawnForTests((() => {
        if (++spawns > 1) throw new Error('unexpected entire turn retry')
        proc.onRequest = req => {
          if (req.method === 'initialize') proc.respondTo(req.id, {})
          if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: threadId } })
          if (req.method === 'turn/start') started(req)
        }
        return proc
      }) as unknown as typeof spawn)
      const runner = new CodexAppServerRunner({
        sessionKey: 'agent:main:webchat:dm:relay-replay', agentId: 'main', cwd: auth.codexHome,
      })
      const results: Array<Record<string, unknown>> = []
      runner.on('message', m => { if (m.type === 'result') results.push(m as Record<string, unknown>) })
      const marker = 'x-openclaude-codex-replayed'
      const server = createServer((req, res) => {
        void handleV3CodexRelayLocal(req, res, { masterBaseUrl: 'http://master.internal', containerToken: 'test' }, {
          fetchImpl: async () => new Response('from B', {
            status: status === 'failed' ? 429 : 200, headers: { [marker]: '1' },
          }),
        })
      })
      try {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        const address = server.address()
        assert.ok(address && typeof address !== 'string')
        const completion = runner.submit('run', 'req-replay')
        const req = await start
        const metadata = status === 'completed'
          ? { session_id: threadId, thread_id: 'child', turn_id: 'child-turn', root_turn_id: turnId }
          : { thread_id: threadId, turn_id: turnId }
        const response = await fetch(`http://127.0.0.1:${address.port}${V3_CODEX_RELAY_PREFIX}/backend-api/codex/responses`, {
          method: 'POST', headers: { 'x-codex-turn-metadata': JSON.stringify(metadata) },
        })
        assert.equal(await response.text(), 'from B')
        auth.writeAuth({ tokens: { access_token: 'acct-B' } })
        proc.respondTo(req.id, { turn: { id: turnId, status: 'inProgress' } })
        await new Promise<void>(resolve => setImmediate(resolve))
        proc.notify('account/rateLimits/updated', {
          rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_900_000_000 } },
        })
        if (status === 'completed') {
          proc.notify('item/agentMessage/delta', { threadId, turnId, itemId: 'msg-b', delta: 'answer B' })
          const total = { inputTokens: 20, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 25 }
          proc.notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last: total, total } })
        }
        const error = status === 'failed' ? { message: 'usage limit', codexErrorInfo: 'usageLimitExceeded' } : undefined
        proc.notify('turn/completed', { threadId, turn: { id: turnId, status, error } })
        await completion
        assert.equal(spawns, 1)
        assert.equal(results.length, 1)
        assert.equal(results[0]!.rateLimits, undefined)
        assert.equal(response.headers.get(marker), null)
        if (status === 'failed') assert.equal(results[0]!.errorClass, 'rate_limited')
        if (status === 'interrupted') assert.equal(results[0]!.billing_terminal_code, 'USER_CANCELLED')
        if (status === 'completed') {
          assert.equal(results[0]!.result, 'answer B')
          assert.equal((results[0]!.usage as { total_tokens: number }).total_tokens, 25)
        }
      } finally {
        await runner.shutdown()
        server.close()
      }
    })
  }

  test('pool exhausted (auth.json unchanged past wait window) stops promptly and emits errorClass: rate_limited', async () => {
    const auth = makeAuthSandbox({ tokens: { access_token: 'only-acct' } })
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-timeout-'))
    cleanups.push(() => auth.cleanup(), () => rmSync(workDir, { recursive: true, force: true }))
    setCodexHome(auth.codexHome)

    const procs: FakeCodexProc[] = []
    let nextPid = 47_000

    __setCodexAppServerSpawnForTests((() => {
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') proc.respondTo(req.id, {})
        else if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: 'thr-exhaust' } })
        else if (req.method === 'turn/start') {
          proc.respondTo(req.id, { turn: { id: 't-exhaust', status: 'inProgress' } })
          setImmediate(() => {
            proc.notify('turn/completed', {
              threadId: 'thr-exhaust',
              turn: {
                id: 't-exhaust',
                status: 'failed',
                durationMs: 4,
                error: {
                  message: 'You’ve hit your usage limit. Please try again later.',
                  codexErrorInfo: 'usageLimitExceeded',
                },
              },
            })
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:exhausted',
      agentId: 'main',
      cwd: workDir,
      authRotationPollIntervalMs: 5,
      authRotationWaitWindowMs: 30,
    })
    const messages: Array<Record<string, unknown>> = []
    runner.on('message', (m) => messages.push(m as Record<string, unknown>))

    try {
      await runner.submit('hi', 'req-exhaust')
      assert.equal(procs.length, 1, 'must not recycle proc when auth.json did not rotate')
      assert.equal(procs[0]!.killed, false)
      const results = messages.filter((m) => m.type === 'result')
      assert.equal(results.length, 1)
      assert.equal(results[0]!.is_error, true)
      assert.equal(results[0]!.errorClass, 'rate_limited')
    } finally {
      await runner.shutdown()
    }
  })

  test('does NOT retry when visible assistant text OR tool calls already occurred before usageLimitExceeded', async () => {
    for (const mode of ['assistant-text', 'tool-call'] as const) {
      let authReads = 0
      let currentFp = 'fp-A'
      const workDir = mkdtempSync(join(tmpdir(), `oc-codex-1371-partial-${mode}-`))
      cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))

      const procs: FakeCodexProc[] = []
      let nextPid = 48_000

      __setCodexAppServerSpawnForTests((() => {
        const proc = new FakeCodexProc(++nextPid)
        proc.onRequest = (req) => {
          if (req.method === 'initialize') proc.respondTo(req.id, {})
          else if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: 'thr-part' } })
          else if (req.method === 'turn/start') {
            proc.respondTo(req.id, { turn: { id: 't-part', status: 'inProgress' } })
            setImmediate(() => {
              if (mode === 'assistant-text') {
                proc.notify('item/agentMessage/delta', {
                  threadId: 'thr-part',
                  turnId: 't-part',
                  itemId: 'msg-part',
                  delta: 'partial answer ',
                })
              } else {
                proc.notify('item/started', {
                  threadId: 'thr-part',
                  turnId: 't-part',
                  item: { id: 'cmd-1', type: 'commandExecution', command: 'echo hi' },
                })
              }
              currentFp = 'fp-B'
              proc.notify('turn/completed', {
                threadId: 'thr-part',
                turn: {
                  id: 't-part',
                  status: 'failed',
                  durationMs: 8,
                  error: {
                    message: 'You’ve hit your usage limit.',
                    codexErrorInfo: 'usageLimitExceeded',
                  },
                },
              })
            })
          }
        }
        procs.push(proc)
        return proc as unknown as ReturnType<typeof spawn>
      }) as unknown as typeof spawn)

      const runner = new CodexAppServerRunner({
        sessionKey: `agent:main:webchat:dm:partial-${mode}`,
        agentId: 'main',
        cwd: workDir,
        readAuthFingerprint: () => {
          authReads++
          return currentFp
        },
        authRotationPollIntervalMs: 5,
        authRotationWaitWindowMs: 200,
      })
      const messages: Array<Record<string, unknown>> = []
      runner.on('message', (m) => messages.push(m as Record<string, unknown>))

      try {
        await runner.submit('do work', `req-${mode}`)
        assert.equal(procs.length, 1, `${mode}: must not recycle/retry after side effects or output`)
        // Only the initial spawn fingerprint capture should have occurred (zero post-failure polling)
        assert.equal(authReads, 1, `${mode}: must not poll auth.json after partial output/tool`)
        const results = messages.filter((m) => m.type === 'result')
        assert.equal(results.length, 1, mode)
        assert.equal(results[0]!.is_error, true, mode)
        assert.equal(results[0]!.errorClass, 'rate_limited', mode)
      } finally {
        await runner.shutdown()
      }
    }
  })

  test('interrupt() during auth-rotation wait aborts immediately as USER_CANCELLED without retrying', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-abort-'))
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))

    const procs: FakeCodexProc[] = []
    let nextPid = 49_000

    __setCodexAppServerSpawnForTests((() => {
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') proc.respondTo(req.id, {})
        else if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: 'thr-abort' } })
        else if (req.method === 'turn/start') {
          proc.respondTo(req.id, { turn: { id: 't-abort', status: 'inProgress' } })
          setImmediate(() => {
            proc.notify('turn/completed', {
              threadId: 'thr-abort',
              turn: {
                id: 't-abort',
                status: 'failed',
                durationMs: 3,
                error: {
                  message: 'You’ve hit your usage limit.',
                  codexErrorInfo: 'usageLimitExceeded',
                },
              },
            })
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    let authReads = 0
    let runnerRef: CodexAppServerRunner | null = null
    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:abort-wait',
      agentId: 'main',
      cwd: workDir,
      readAuthFingerprint: () => {
        authReads++
        // 1st read = spawn capture; 2nd read = entry into waitForCodexAuthRotation
        if (authReads === 2) {
          setTimeout(() => runnerRef?.interrupt(), 15)
        }
        return 'fp-static'
      },
      authRotationPollIntervalMs: 50,
      authRotationWaitWindowMs: 10_000,
    })
    runnerRef = runner
    const messages: Array<Record<string, unknown>> = []
    runner.on('message', (m) => messages.push(m as Record<string, unknown>))

    try {
      const t0 = Date.now()
      await runner.submit('hi', 'req-abort')
      const elapsed = Date.now() - t0
      assert.ok(authReads >= 2, 'must have entered auth-rotation wait before interrupt')
      assert.ok(elapsed < 2_000, `interrupt must abort rotation wait promptly (elapsed=${elapsed}ms)`)
      assert.equal(procs.length, 1)
      const results = messages.filter((m) => m.type === 'result')
      assert.equal(results.length, 1)
      assert.equal(results[0]!.is_error, true)
      assert.equal(results[0]!.stop_reason, 'interrupted')
      assert.equal(results[0]!.billing_terminal_code, 'USER_CANCELLED')
    } finally {
      await runner.shutdown()
    }
  })

  test('interrupt() racing just before turn/completed(usageLimitExceeded) skips auth-rotation wait and retry', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-abort-race-'))
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))

    const procs: FakeCodexProc[] = []
    let nextPid = 49_500
    let authReads = 0
    let runnerRef: CodexAppServerRunner | null = null

    __setCodexAppServerSpawnForTests((() => {
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') proc.respondTo(req.id, {})
        else if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: 'thr-race' } })
        else if (req.method === 'turn/interrupt') proc.respondTo(req.id, {})
        else if (req.method === 'turn/start') {
          proc.respondTo(req.id, { turn: { id: 't-race', status: 'inProgress' } })
          // Interrupt arrives while activeTurnId is set, right before turn/completed(failed)
          setImmediate(() => {
            runnerRef?.interrupt()
            proc.notify('turn/completed', {
              threadId: 'thr-race',
              turn: {
                id: 't-race',
                status: 'failed',
                durationMs: 3,
                error: {
                  message: 'You’ve hit your usage limit.',
                  codexErrorInfo: 'usageLimitExceeded',
                },
              },
            })
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:abort-race',
      agentId: 'main',
      cwd: workDir,
      readAuthFingerprint: () => {
        authReads++
        return authReads === 1 ? 'fp-A' : 'fp-B'
      },
      authRotationPollIntervalMs: 50,
      authRotationWaitWindowMs: 10_000,
    })
    runnerRef = runner
    const messages: Array<Record<string, unknown>> = []
    runner.on('message', (m) => messages.push(m as Record<string, unknown>))

    try {
      const t0 = Date.now()
      await runner.submit('hi', 'req-race')
      assert.ok(Date.now() - t0 < 2_000, 'must not wait for rotation after interrupt()')
      assert.equal(authReads, 1, 'must not poll auth.json after turn was interrupted')
      assert.equal(procs.length, 1)
      const results = messages.filter((m) => m.type === 'result')
      assert.equal(results.length, 1)
      assert.equal(results[0]!.is_error, true)
      assert.equal(results[0]!.errorClass, 'rate_limited')
    } finally {
      await runner.shutdown()
    }
  })

  test('CodexAdapter + SessionManager end-to-end: auth.json rotation recovers within the single turn with zero retrying/error frames', async () => {
    const auth = makeAuthSandbox({ tokens: { access_token: 'acct-e2e-A' } })
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-e2e-ok-'))
    cleanups.push(() => auth.cleanup(), () => rmSync(workDir, { recursive: true, force: true }))
    setCodexHome(auth.codexHome)

    const procs: FakeCodexProc[] = []
    let nextPid = 51_000
    __setCodexAppServerSpawnForTests((() => {
      const idx = procs.length
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') proc.respondTo(req.id, {})
        else if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: 'thr-1371-e2e-ok' } })
        else if (req.method === 'thread/resume') proc.respondTo(req.id, {})
        else if (req.method === 'model/list') proc.respondTo(req.id, { data: [] })
        else if (req.method === 'turn/start') {
          const turnId = `turn-1371-ok-${idx}`
          proc.respondTo(req.id, { turn: { id: turnId, status: 'inProgress' } })
          setImmediate(() => {
            if (idx === 0) {
              proc.notify('turn/completed', {
                threadId: 'thr-1371-e2e-ok',
                turn: {
                  id: turnId,
                  status: 'failed',
                  durationMs: 4,
                  error: {
                    message: 'You’ve hit your usage limit. Upgrade to Pro or try again later.',
                    codexErrorInfo: 'usageLimitExceeded',
                  },
                },
              })
              setTimeout(() => {
                auth.writeAuth({ tokens: { access_token: 'acct-e2e-B' } })
              }, 20)
            } else {
              proc.notify('account/rateLimits/updated', {
                rateLimits: {
                  primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_900_000_000 },
                },
              })
              proc.notify('item/agentMessage/delta', {
                threadId: 'thr-1371-e2e-ok',
                turnId,
                itemId: 'msg-e2e-ok',
                delta: 'seamless failover reply',
              })
              proc.notify('turn/completed', {
                threadId: 'thr-1371-e2e-ok',
                turn: { id: turnId, status: 'completed', durationMs: 6 },
              })
            }
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const captured = makeCapturingSink()
    setV3MasterSinkSingleton(captured.sink)

    const adapter = new CodexAdapter({
      sessionKey: 'agent:main:webchat:dm:codex-1371-e2e-ok',
      agentId: 'main',
      agentBaseDir: workDir,
      model: 'gpt-6.3-astra',
    } as EngineCreateOpts)
    const sm = new SessionManager(makeConfigStub())
    const session = {
      sessionKey: 'agent:main:webchat:dm:codex-1371-e2e-ok',
      agentId: 'main',
      channel: 'webchat',
      userId: 'user-3',
      peerId: 'codex-1371-e2e-ok',
      title: 'Codex usageLimitExceeded failover',
      startedAt: Date.now(),
      runner: adapter,
      ccbSessionId: null,
      lock: Promise.resolve(),
      lastUsedAt: 0,
      totalCostUSD: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      turns: 0,
      _lastCcbCumulativeCost: 0,
      toolUseIdToName: new Map(),
      executionTarget: { kind: 'local' },
      providerTag: 'codex',
      model: 'gpt-6.3-astra',
    } as unknown as AgentSession

    try {
      const events: SessionStreamEvent[] = []
      await sm.submit(session, 'hello', (e) => events.push(e), undefined, undefined, '00112233445566778899aabbccddeeff')
      await sm.awaitPendingPersistence()

      assert.equal(procs.length, 2, 'runner must recycle into proc #2 after auth.json rotates')
      assert.equal(procs[0]!.killed, true)
      assert.equal(captured.payloads.length, 1)
      assert.equal(captured.payloads[0]!.status, 'completed')
      assert.equal(captured.payloads[0]!.text, 'seamless failover reply')
      assert.equal(events.filter((e) => e.kind === 'error').length, 0)
      assert.equal(
        events.filter(
          (e) =>
            e.kind === 'turn_status' &&
            typeof e.status === 'object' &&
            e.status?.status === 'retrying',
        ).length,
        0,
      )
      const billingEvents = events.filter((e) => e.kind === 'codex_billing')
      assert.equal(billingEvents.length, 1)
      const billing = billingEvents[0]!
      if (billing.kind === 'codex_billing') {
        assert.equal(billing.authRotatedInTurn, true, 'in-turn rotation must stamp authRotatedInTurn=true on billing')
        assert.equal(billing.rateLimits?.util5h, 25)
      }
    } finally {
      await adapter.shutdown()
    }
  })

  test('CodexAdapter + SessionManager end-to-end: usageLimitExceeded persists and surfaces rate_limited (not engine_error) with bounded retries', async () => {
    const auth = makeAuthSandbox() // no auth.json -> skips rotation wait immediately
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-e2e-'))
    cleanups.push(() => auth.cleanup(), () => rmSync(workDir, { recursive: true, force: true }))
    setCodexHome(auth.codexHome)

    let turnStarts = 0
    let nextPid = 50_000
    __setCodexAppServerSpawnForTests((() => {
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') proc.respondTo(req.id, {})
        else if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: 'thr-1371-e2e' } })
        else if (req.method === 'thread/resume') proc.respondTo(req.id, {})
        else if (req.method === 'model/list') proc.respondTo(req.id, { data: [] })
        else if (req.method === 'turn/start') {
          turnStarts++
          const turnId = `turn-1371-${turnStarts}`
          proc.respondTo(req.id, { turn: { id: turnId, status: 'inProgress' } })
          setImmediate(() => {
            proc.notify('turn/completed', {
              threadId: 'thr-1371-e2e',
              turn: {
                id: turnId,
                status: 'failed',
                durationMs: 5,
                error: {
                  message: 'You’ve hit your usage limit. Upgrade to Pro or try again later.',
                  codexErrorInfo: 'usageLimitExceeded',
                },
              },
            })
          })
        }
      }
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const captured = makeCapturingSink()
    setV3MasterSinkSingleton(captured.sink)

    const adapter = new CodexAdapter({
      sessionKey: 'agent:main:webchat:dm:codex-1371-e2e',
      agentId: 'main',
      agentBaseDir: workDir,
      model: 'gpt-6.3-astra',
    } as EngineCreateOpts)
    const sm = new SessionManager(makeConfigStub())
    ;(sm as unknown as { _transientRetryDelayMs: () => number })._transientRetryDelayMs = () => 0

    const session = {
      sessionKey: 'agent:main:webchat:dm:codex-1371-e2e',
      agentId: 'main',
      channel: 'webchat',
      userId: 'user-3',
      peerId: 'codex-1371-e2e',
      title: 'Codex usageLimitExceeded',
      startedAt: Date.now(),
      runner: adapter,
      ccbSessionId: null,
      lock: Promise.resolve(),
      lastUsedAt: 0,
      totalCostUSD: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheCreationTokens: 0,
      turns: 0,
      _lastCcbCumulativeCost: 0,
      toolUseIdToName: new Map(),
      executionTarget: { kind: 'local' },
      providerTag: 'codex',
      model: 'gpt-6.3-astra',
    } as unknown as AgentSession

    try {
      const events: SessionStreamEvent[] = []
      await sm.submit(session, 'hello', (e) => events.push(e))
      await sm.awaitPendingPersistence()

      // Bounded by AUTOMATIC_TURN_RETRY_LIMIT (1 initial + 5 retries = 6 attempts max, never infinite)
      assert.ok(turnStarts >= 1 && turnStarts <= 6, `bounded retries expected, got ${turnStarts}`)
      assert.equal(captured.payloads.length, 1)
      assert.equal(captured.payloads[0]!.errorCode, 'rate_limited')

      const errEvents = events.filter((e) => e.kind === 'error')
      assert.equal(errEvents.length, 1)
      const errEvent = errEvents[0]!
      if (errEvent.kind === 'error') {
        assert.equal(errEvent.errorClass, 'rate_limited')
        assert.equal(errEvent.errorCode, 'rate_limited')
        const wire = _buildEngineErrorFrame(
          {
            sessionKey: session.sessionKey,
            channel: 'webchat',
            peer: { id: session.peerId, kind: 'dm' },
          },
          errEvent,
        )
        assert.equal(wire.code, 'rate_limited')
      }
    } finally {
      await adapter.shutdown()
    }
  })

  test('Defect #1 regression: early proc exit or shutdown before auth.json rotation still clears stale Account A rateLimits on respawn', async () => {
    for (const exitKind of ['early-close', 'shutdown'] as const) {
      const auth = makeAuthSandbox({ tokens: { access_token: `acct-A-${exitKind}` } })
      const workDir = mkdtempSync(join(tmpdir(), `oc-codex-1371-d1-${exitKind}-`))
      cleanups.push(() => auth.cleanup(), () => rmSync(workDir, { recursive: true, force: true }))
      setCodexHome(auth.codexHome)

      const procs: FakeCodexProc[] = []
      let nextPid = exitKind === 'early-close' ? 52_000 : 52_500
      let turnCounter = 0

      __setCodexAppServerSpawnForTests((() => {
        const proc = new FakeCodexProc(++nextPid)
        proc.onRequest = (req) => {
          if (req.method === 'initialize') proc.respondTo(req.id, {})
          else if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: `thr-d1-${exitKind}` } })
          else if (req.method === 'thread/resume') proc.respondTo(req.id, {})
          else if (req.method === 'turn/start') {
            const turnId = `t-d1-${++turnCounter}`
            proc.respondTo(req.id, { turn: { id: turnId, status: 'inProgress' } })
            setImmediate(() => {
              proc.notify('turn/completed', {
                threadId: `thr-d1-${exitKind}`,
                turn: { id: turnId, status: 'completed', durationMs: 3 },
              })
            })
          }
        }
        procs.push(proc)
        return proc as unknown as ReturnType<typeof spawn>
      }) as unknown as typeof spawn)

      const runner = new CodexAppServerRunner({
        sessionKey: `agent:main:webchat:dm:d1-${exitKind}`,
        agentId: 'main',
        cwd: workDir,
      })
      const messages: Array<Record<string, unknown>> = []
      runner.on('message', (m) => messages.push(m as Record<string, unknown>))

      try {
        await runner.submit('turn 1', 'req-d1-1')
        assert.equal(procs.length, 1)

        // Late unconsumed 100% rateLimits from Account A arrives after Turn 1 completes
        procs[0]!.notify('account/rateLimits/updated', {
          rateLimits: {
            primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_900_000_000 },
          },
        })

        // Proc #0 disappears BEFORE Turn 2 (so ensureSpawned skips warm-proc recycle check)
        if (exitKind === 'early-close') {
          procs[0]!.exitCode = 0
          procs[0]!.emit('close', 0, null)
        } else {
          await runner.shutdown()
        }

        // Rotate auth.json to Account B while proc is null
        auth.writeAuth({ tokens: { access_token: `acct-B-${exitKind}` } })

        await runner.submit('turn 2', 'req-d1-2')
        assert.equal(procs.length, 2, `${exitKind}: must respawn fresh proc`)
        const results = messages.filter((m) => m.type === 'result')
        assert.equal(results.length, 2, exitKind)
        assert.equal(
          results[1]!.rateLimits,
          undefined,
          `${exitKind}: stale Account A 100% rateLimits must be cleared when respawning under rotated auth.json`,
        )
        assert.equal(
          'authRotatedInTurn' in results[1]!,
          false,
          `${exitKind}: between-turn respawn must NOT stamp authRotatedInTurn`,
        )
      } finally {
        await runner.shutdown()
      }
    }
  })

  test('Defect #1 contrast: respawn under UNCHANGED auth.json preserves cross-turn rateLimits stickiness', async () => {
    const auth = makeAuthSandbox({ tokens: { access_token: 'acct-same' } })
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-d1-same-'))
    cleanups.push(() => auth.cleanup(), () => rmSync(workDir, { recursive: true, force: true }))
    setCodexHome(auth.codexHome)

    const procs: FakeCodexProc[] = []
    let nextPid = 53_000
    let turnCounter = 0

    __setCodexAppServerSpawnForTests((() => {
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') proc.respondTo(req.id, {})
        else if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: 'thr-d1-same' } })
        else if (req.method === 'thread/resume') proc.respondTo(req.id, {})
        else if (req.method === 'turn/start') {
          const turnId = `t-same-${++turnCounter}`
          proc.respondTo(req.id, { turn: { id: turnId, status: 'inProgress' } })
          setImmediate(() => {
            proc.notify('turn/completed', {
              threadId: 'thr-d1-same',
              turn: { id: turnId, status: 'completed', durationMs: 3 },
            })
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:d1-same',
      agentId: 'main',
      cwd: workDir,
    })
    const messages: Array<Record<string, unknown>> = []
    runner.on('message', (m) => messages.push(m as Record<string, unknown>))

    try {
      await runner.submit('t1', 'req-same-1')
      procs[0]!.notify('account/rateLimits/updated', {
        rateLimits: {
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_900_000_000 },
        },
      })
      await runner.shutdown()
      // auth.json unchanged -> respawn same account preserves unconsumed snapshot
      await runner.submit('t2', 'req-same-2')
      assert.equal(procs.length, 2)
      const results = messages.filter((m) => m.type === 'result')
      assert.equal(results.length, 2)
      assert.equal((results[1]!.rateLimits as { util5h?: number } | undefined)?.util5h, 42)
    } finally {
      await runner.shutdown()
    }
  })

  test('Defect #2 regression: buildCodexBillingEvent omits authRotatedInTurn normally and forwards true only when rotated in-turn', () => {
    const normal = buildCodexBillingEvent(
      { is_error: false, duration_ms: 10, rateLimits: { util5h: 15 } },
      '00112233445566778899aabbccddeeff',
      'oceng-000000000000000000000000000000000000000000000001',
    )
    assert.equal('authRotatedInTurn' in normal, false)
    assert.equal(normal.rateLimits?.util5h, 15)

    const rotated = buildCodexBillingEvent(
      { is_error: false, duration_ms: 20, rateLimits: { util5h: 25 }, authRotatedInTurn: true },
      '00112233445566778899aabbccddeeff',
      'oceng-000000000000000000000000000000000000000000000001',
    )
    assert.equal(rotated.authRotatedInTurn, true)
    assert.equal(rotated.rateLimits?.util5h, 25)
  })

  test('Defect #3 regression: ensureThreadAttached failure after auth rotation cleans up rebuilt delegate refresh timer (no setInterval leak)', async () => {
    const auth = makeAuthSandbox({ tokens: { access_token: 'acct-d3-A' } })
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1371-d3-'))
    cleanups.push(
      () => _setCodexDelegateContextRefreshMsForTests(null),
      () => auth.cleanup(),
      () => rmSync(workDir, { recursive: true, force: true }),
    )
    setCodexHome(auth.codexHome)
    _setCodexDelegateContextRefreshMsForTests(10)

    const procs: FakeCodexProc[] = []
    let nextPid = 54_000

    __setCodexAppServerSpawnForTests((() => {
      const idx = procs.length
      const proc = new FakeCodexProc(++nextPid)
      proc.onRequest = (req) => {
        if (req.method === 'initialize') proc.respondTo(req.id, {})
        else if (req.method === 'thread/start') proc.respondTo(req.id, { thread: { id: 'thr-d3' } })
        else if (req.method === 'thread/resume') {
          // Non-missing-rollout error -> bubbles out of ensureThreadAttached after nextStop started
          proc.respondError(req.id, -32603, 'simulated thread/resume backend failure')
        } else if (req.method === 'turn/start') {
          proc.respondTo(req.id, { turn: { id: `t-d3-${idx}`, status: 'inProgress' } })
          setImmediate(() => {
            auth.writeAuth({ tokens: { access_token: 'acct-d3-B' } })
            proc.notify('turn/completed', {
              threadId: 'thr-d3',
              turn: {
                id: `t-d3-${idx}`,
                status: 'failed',
                durationMs: 4,
                error: {
                  message: 'You’ve hit your usage limit.',
                  codexErrorInfo: 'usageLimitExceeded',
                },
              },
            })
          })
        }
      }
      procs.push(proc)
      return proc as unknown as ReturnType<typeof spawn>
    }) as unknown as typeof spawn)

    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:d3-timer',
      agentId: 'main',
      cwd: workDir,
      authRotationPollIntervalMs: 5,
      authRotationWaitWindowMs: 200,
    })
    let refreshCalls = 0
    const origRefresh = (runner as unknown as { refreshDelegateContext: (...args: unknown[]) => Promise<void> }).refreshDelegateContext.bind(runner)
    ;(runner as unknown as { refreshDelegateContext: (...args: unknown[]) => Promise<void> }).refreshDelegateContext = async (...args: unknown[]) => {
      refreshCalls++
      return origRefresh(...args)
    }
    const messages: Array<Record<string, unknown>> = []
    runner.on('message', (m) => messages.push(m as Record<string, unknown>))

    try {
      await runner.submit('trigger resume error', 'req-d3')
      assert.equal(procs.length, 2)
      const results = messages.filter((m) => m.type === 'result')
      assert.equal(results.length, 1)
      assert.equal(results[0]!.is_error, true)
      assert.equal(results[0]!.authRotatedInTurn, true)

      const countAtSettle = refreshCalls
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(
        refreshCalls,
        countAtSettle,
        'rebuilt delegate context refresh setInterval must be stopped on ensureThreadAttached error',
      )
    } finally {
      await runner.shutdown()
    }
  })
})
