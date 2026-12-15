/**
 * End-to-end verification for OCV5-1347 slice 2:
 *   Codex `turn/completed` (`status: 'failed'`, `codexErrorInfo: 'modelNotFound'` /
 *   unsupported-model wording) → `CodexAppServerRunner` → `CodexAdapter` →
 *   `SessionManager.submit` / `turnCompletedPersist` → `_buildEngineErrorFrame`
 *   lands on `model_not_available` with zero automatic retries.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/codexModelNotFoundClassify.test.ts
 */
import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import type { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { supportsAutomaticTurnRecovery } from '@openclaude/protocol'
import type { OpenClaudeConfig } from '@openclaude/storage'
import type { SessionStreamEvent } from '../ccbMessageParser.js'
import { CodexAdapter } from '../engine/codexAdapter.js'
import { __setCodexAppServerSpawnForTests } from '../engine/codexAppServerRunner.js'
import type { EngineEvent } from '../engine/engineEvents.js'
import type { EngineCreateOpts } from '../engine/registry.js'
import { type AgentSession, SessionManager } from '../sessionManager.js'
import { _buildEngineErrorFrame } from '../turnFrames.js'
import {
  type V3MasterSink,
  type V3MasterSinkPayload,
  setV3MasterSinkSingleton,
} from '../v3MasterSink.js'

type JsonRpcRequest = { jsonrpc: string; id: number | string; method: string; params?: unknown }

class FakeCodexProc extends EventEmitter {
  killed = false
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  written: JsonRpcRequest[] = []
  onRequest: ((req: JsonRpcRequest) => void) | null = null
  stdin = Object.assign(new EventEmitter(), {
    write: (line: string, callback?: (error?: Error | null) => void) => {
      const req = JSON.parse(line) as JsonRpcRequest
      this.written.push(req)
      this.onRequest?.(req)
      if (callback) setImmediate(() => callback())
      return true
    },
  })
  kill(_sig?: string): void {
    this.killed = true
    setImmediate(() => this.emit('close', 0, null))
  }
  reply(obj: unknown): void {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8'))
  }
  respondTo(id: number | string, result: unknown): void {
    this.reply({ jsonrpc: '2.0', id, result })
  }
  notify(method: string, params: unknown): void {
    this.reply({ jsonrpc: '2.0', method, params })
  }
}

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

function installFakeCodexAppServer(turnError: { message?: string; codexErrorInfo?: unknown }) {
  const procs: FakeCodexProc[] = []
  const turnStartCalls: JsonRpcRequest[] = []
  __setCodexAppServerSpawnForTests((() => {
    const proc = new FakeCodexProc()
    proc.onRequest = (req) => {
      if (req.method === 'initialize') {
        proc.respondTo(req.id, {})
      } else if (req.method === 'thread/start') {
        proc.respondTo(req.id, { thread: { id: 'thr-1347' } })
      } else if (req.method === 'model/list') {
        proc.respondTo(req.id, { data: [] })
      } else if (req.method === 'turn/start') {
        turnStartCalls.push(req)
        proc.respondTo(req.id, { turn: { id: 'turn-1347', status: 'inProgress' } })
        setImmediate(() => {
          proc.notify('turn/completed', {
            threadId: 'thr-1347',
            turn: {
              id: 'turn-1347',
              status: 'failed',
              durationMs: 12,
              error: turnError,
            },
          })
        })
      } else if (req.method === 'turn/interrupt') {
        proc.respondTo(req.id, {})
      }
    }
    procs.push(proc)
    return proc as unknown as ReturnType<typeof spawn>
  }) as unknown as typeof spawn)
  return { procs, turnStartCalls }
}

afterEach(() => {
  __setCodexAppServerSpawnForTests(null)
  setV3MasterSinkSingleton(null)
})

describe('OCV5-1347 — Codex modelNotFound end-to-end classification without retries', () => {
  for (const scenario of [
    {
      name: 'real production ChatGPT Codex unsupported model log + codexErrorInfo="modelNotFound"',
      turnError: {
        message:
          "The 'gpt-6.3-astra-400k' model is not supported when using Codex with a ChatGPT account.",
        codexErrorInfo: 'modelNotFound',
      },
    },
    {
      name: 'localized error message + structured object codexErrorInfo',
      turnError: {
        message: '当前账号暂不支持所选模型',
        codexErrorInfo: { modelNotFound: { model: 'gpt-6.3-astra-400k' } },
      },
    },
  ]) {
    test(scenario.name, async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1347-'))
      const fake = installFakeCodexAppServer(scenario.turnError)
      const captured = makeCapturingSink()
      setV3MasterSinkSingleton(captured.sink)

      const adapter = new CodexAdapter({
        sessionKey: 'agent:main:webchat:dm:codex-1347',
        agentId: 'main',
        agentBaseDir: workDir,
        model: 'gpt-6.3-astra-400k',
      } as EngineCreateOpts)
      const sm = new SessionManager(makeConfigStub())
      const session = {
        sessionKey: 'agent:main:webchat:dm:codex-1347',
        agentId: 'main',
        channel: 'webchat',
        userId: 'user-3',
        peerId: 'codex-1347',
        title: 'Codex modelNotFound',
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
        model: 'gpt-6.3-astra-400k',
      } as unknown as AgentSession

      try {
        const events: SessionStreamEvent[] = []
        await sm.submit(session, 'hello', (e) => events.push(e))
        await sm.awaitPendingPersistence()

        assert.equal(fake.turnStartCalls.length, 1, 'must not automatically retry modelNotFound')
        assert.equal(
          events.some(
            (e) =>
              e.kind === 'turn_status' &&
              typeof e.status === 'object' &&
              e.status?.status === 'retrying',
          ),
          false,
          'must not emit retrying status',
        )

        assert.equal(captured.payloads.length, 1)
        assert.equal(captured.payloads[0]!.errorCode, 'model_not_available')

        const errEvents = events.filter((e) => e.kind === 'error')
        assert.equal(errEvents.length, 1)
        const errEvent = errEvents[0]!
        assert.equal(errEvent.kind, 'error')
        if (errEvent.kind === 'error') {
          assert.equal(errEvent.errorClass, 'model_not_available')
          assert.equal(errEvent.errorCode, 'model_not_available')
          const wire = _buildEngineErrorFrame(
            {
              sessionKey: session.sessionKey,
              channel: 'webchat',
              peer: { id: session.peerId, kind: 'dm' },
            },
            errEvent,
          )
          assert.equal(wire.code, 'model_not_available')
          assert.equal(wire.message, '当前模型不可用，请切换模型后再试')
        }
        assert.equal(supportsAutomaticTurnRecovery('model_not_available'), false)
      } finally {
        await adapter.shutdown()
        rmSync(workDir, { recursive: true, force: true })
      }
    })
  }

  test('CodexAdapter contrast: capacity + codexErrorInfo="other" stays model_capacity and recoverable', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'oc-codex-1347-cap-'))
    installFakeCodexAppServer({
      message: 'Selected model is at capacity. Please try a different model.',
      codexErrorInfo: 'other',
    })
    const adapter = new CodexAdapter({
      sessionKey: 'agent:main:webchat:dm:codex-1347-cap',
      agentId: 'main',
      agentBaseDir: workDir,
      model: 'gpt-6.3-astra',
    } as EngineCreateOpts)
    try {
      const events: EngineEvent[] = []
      const turn = adapter.submitTurn({
        input: 'hi',
        onEvent: (e) => events.push(e),
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      })
      await turn.submitted
      const summary = await turn.summary
      assert.ok(summary)
      assert.equal(summary.isError, true)
      assert.equal(summary.errorClass, 'model_capacity')
      assert.equal(supportsAutomaticTurnRecovery(summary.errorClass!), true)
    } finally {
      await adapter.shutdown()
      rmSync(workDir, { recursive: true, force: true })
    }
  })
})
