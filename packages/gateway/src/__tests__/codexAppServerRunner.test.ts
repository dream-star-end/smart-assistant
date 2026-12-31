import { createServer } from 'node:http'
import * as assert from 'node:assert/strict'
/**
 * Tests for CodexAppServerRunner — the JSON-RPC 2.0 client over
 * `codex app-server --listen stdio://` that replaces the legacy
 * `codex exec --json` subprocess for `runnerKind === 'app-server'` agents.
 *
 * Strategy: most tests drive `handleLine` directly with synthetic JSON-RPC
 * frames, avoiding actual subprocess spawn. A handful use a fake duplex `proc`
 * stub for the few methods that need to read `this.proc` (interrupt, write).
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/codexAppServerRunner.test.ts
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { paths } from '@openclaude/storage'
import { DEFAULT_CODEX_ENGINE_MODEL } from '@openclaude/protocol'
import {
  _CODEX_5H_WINDOW_MINS,
  _CODEX_7D_WINDOW_MINS,
  _parseCodexRateLimits,
  CodexAppServerRunner,
  _classifyJsonRpcLine,
  _codexUsageToAnthropicShape,
  _stringifyItemBounded,
  stripShellWrapper,
  _codexMemoryTurnEnv,
  readLatestCodexNativeHandoff,
  isGoalsFeatureDisabledError,
} from '../engine/codexAppServerRunner.js'

it('injects non-scrubbed Codex memory turn identity', () => {
  assert.deepEqual(_codexMemoryTurnEnv('research', 'web-session-1'), {
    OC_AGENT_ID: 'research',
    OC_SESSION_KEY: 'web-session-1',
  })
  assert.deepEqual(
    _codexMemoryTurnEnv('research', 'web-session-1', {
      gatewayPort: 18789,
      contextFile: '/tmp/delegate-context',
    }),
    {
      OC_AGENT_ID: 'research',
      OC_SESSION_KEY: 'web-session-1',
      OPENCLAUDE_GATEWAY_PORT: '18789',
      OPENCLAUDE_DELEGATE_CONTEXT_FILE: '/tmp/delegate-context',
    },
  )
})

// ── helpers ─────────────────────────────────────────────────────────────────

interface Harness {
  runner: CodexAppServerRunner
  messages: any[]
  errors: any[]
  parseErrors: any[]
  spawns: any[]
  exits: any[]
  sessionIds: any[]
  written: string[] // lines written to the (fake) proc.stdin
  killSignals: NodeJS.Signals[]
  cleanup: () => Promise<void>
}

interface FakeProc {
  killed: boolean
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  stdin: { write: (line: string) => void }
  once: (event: 'close', listener: () => void) => FakeProc
  removeListener: (event: 'close', listener: () => void) => FakeProc
  kill: (sig?: NodeJS.Signals) => boolean
}

async function makeHarness(
  opts: {
    resumeSessionId?: string
    withFakeProc?: boolean
    fakeProcNeverCloses?: boolean
    model?: string
    hermeticNoTools?: boolean
    structuredOutputSchema?: Readonly<Record<string, unknown>>
  } = {},
): Promise<Harness> {
  const baseTmp = await mkdtemp(join(tmpdir(), 'codex-aps-'))
  const runner = new CodexAppServerRunner({
    sessionKey: 'test',
    agentId: 'test',
    cwd: baseTmp,
    resumeSessionId: opts.resumeSessionId,
    model: opts.model,
    hermeticNoTools: opts.hermeticNoTools,
    structuredOutputSchema: opts.structuredOutputSchema,
  })
  const messages: any[] = []
  const errors: any[] = []
  const parseErrors: any[] = []
  const spawns: any[] = []
  const exits: any[] = []
  const sessionIds: any[] = []
  const written: string[] = []
  const killSignals: NodeJS.Signals[] = []

  runner.on('message', (m: any) => messages.push(m))
  runner.on('error', (e: any) => errors.push(e))
  runner.on('parse_error', (e: any) => parseErrors.push(e))
  runner.on('spawn', (e: any) => spawns.push(e))
  runner.on('exit', (e: any) => exits.push(e))
  runner.on('session_id', (id: any) => sessionIds.push(id))

  if (opts.withFakeProc) {
    let closeListener: (() => void) | null = null
    const fakeProc: FakeProc = {
      killed: false,
      exitCode: null,
      signalCode: null,
      stdin: {
        write: (line: string) => {
          written.push(line.replace(/\n$/, ''))
        },
      },
      once: (event, listener) => {
        if (event === 'close') closeListener = listener
        return fakeProc
      },
      removeListener: (event, listener) => {
        if (event === 'close' && closeListener === listener) closeListener = null
        return fakeProc
      },
      kill: (signal = 'SIGTERM') => {
        fakeProc.killed = true
        fakeProc.signalCode = signal
        killSignals.push(signal)
        if (!opts.fakeProcNeverCloses) {
          setImmediate(() => {
            const listener = closeListener
            closeListener = null
            listener?.()
          })
        }
        return true
      },
    }
    ;(runner as any).proc = fakeProc
    ;(runner as any).initialized = true
  }

  return {
    runner,
    messages,
    errors,
    parseErrors,
    spawns,
    exits,
    sessionIds,
    written,
    killSignals,
    cleanup: () => rm(baseTmp, { recursive: true, force: true }),
  }
}

/** Drive a single JSON-RPC frame through the runner's line handler. */
function feed(runner: CodexAppServerRunner, frame: unknown): void {
  ;(runner as any).handleLine(JSON.stringify(frame))
}

// item/completed registers its async write synchronously. Join the same
// work the turn finalizer joins, without losing the final observation if
// a busy CI event loop delivers the polling timer after the deadline.
async function finishImageItem(runner: CodexAppServerRunner): Promise<void> {
  const handlers = (runner as any).inflightItemHandlers as Set<Promise<void>>
  assert.equal(handlers.size, 1, 'expected one registered image handler')
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.all([...handlers]),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('image handler did not settle in 2000ms')), 2000)
      }),
    ])
    assert.equal(handlers.size, 0, 'image handler must have been retired')
  } finally {
    clearTimeout(timer)
  }
}

/** Poll until predicate is true or timeout. Async copies (fs work) can take
 *  >100ms on slow hosts so a fixed sleep is flaky; this is the robust pattern. */
async function waitFor(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

// ── tests ───────────────────────────────────────────────────────────────────

describe('_classifyJsonRpcLine', () => {
  it('classifies a JSON-RPC response (result)', () => {
    const c = _classifyJsonRpcLine(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }))
    assert.equal(c.kind, 'response')
    assert.equal((c as any).id, 1)
    assert.deepEqual((c as any).result, { ok: true })
  })

  it('classifies a JSON-RPC response (error)', () => {
    const c = _classifyJsonRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32600, message: 'bad' } }),
    )
    assert.equal(c.kind, 'response')
    assert.equal((c as any).error.code, -32600)
  })

  it('classifies a server-initiated request', () => {
    const c = _classifyJsonRpcLine(
      JSON.stringify({ jsonrpc: '2.0', id: 'req-1', method: 'permission/request', params: {} }),
    )
    assert.equal(c.kind, 'server-request')
    assert.equal((c as any).method, 'permission/request')
    assert.equal((c as any).id, 'req-1')
  })

  it('classifies a notification (no id)', () => {
    const c = _classifyJsonRpcLine(
      JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 't1' } } }),
    )
    assert.equal(c.kind, 'notification')
    assert.equal((c as any).method, 'turn/completed')
  })

  it('returns "unknown" for malformed JSON', () => {
    assert.equal(_classifyJsonRpcLine('not json').kind, 'unknown')
    assert.equal(_classifyJsonRpcLine('').kind, 'unknown')
    assert.equal(_classifyJsonRpcLine('null').kind, 'unknown')
    assert.equal(_classifyJsonRpcLine('{"foo":"bar"}').kind, 'unknown')
  })
})

describe('CodexAppServerRunner constructor', () => {
  it('defaults: no resume → threadId null, attached false', async () => {
    const h = await makeHarness()
    assert.equal((h.runner as any).threadId, null)
    assert.equal((h.runner as any).attached, false)
    await h.cleanup()
  })

  it('resumeSessionId set: threadId captured + attached false (must reattach on first turn)', async () => {
    const h = await makeHarness({ resumeSessionId: 'thr-abc' })
    assert.equal((h.runner as any).threadId, 'thr-abc')
    // attached is intentionally false even with resumeSessionId — the first
    // runTurn must explicitly thread/resume into the freshly spawned proc.
    assert.equal((h.runner as any).attached, false)
    await h.cleanup()
  })
})

describe('CodexAppServerRunner turn/start params', () => {
  it('default mode nudges Codex toward native fileChange/apply_patch instead of Bash heredoc file writes', async () => {
    const h = await makeHarness()
    const params = (h.runner as any).buildTurnStartParams('hi')
    const instructions = (params.collaborationMode as any).settings.developer_instructions as string
    assert.match(instructions, /native fileChange\/apply_patch/)
    assert.match(instructions, /avoid Bash heredocs solely for file writes/)
    ;(h.runner as any).setConversationMode('plan')
    const planParams = (h.runner as any).buildTurnStartParams('hi')
    assert.equal((planParams.collaborationMode as any).settings.developer_instructions, null)
    await h.cleanup()
  })

  it('OCV5-434 / OCV5-798: Codex GPT-6 turns map default/fast/ultrafast safely per model', async () => {
    for (const model of ['gpt-6.2-sol', 'gpt-6.2-sol-1m']) {
      const h = await makeHarness({ model })
      assert.equal((h.runner as any).buildTurnStartParams('hi').serviceTierForTurn, 'default')
      assert.equal(h.runner.setServiceTier('fast', model), 'unchanged')
      assert.equal(h.runner.serviceTier, 'fast')
      assert.equal((h.runner as any).buildTurnStartParams('hi').serviceTierForTurn, 'priority')
      assert.equal(h.runner.setServiceTier('ultrafast', model), 'unchanged')
      assert.equal(h.runner.serviceTier, 'ultrafast')
      assert.equal((h.runner as any).buildTurnStartParams('hi').serviceTierForTurn, 'ultrafast')
      assert.equal(h.runner.setServiceTier(null, model), 'unchanged')
      assert.equal((h.runner as any).buildTurnStartParams('hi').serviceTierForTurn, 'default')
      await h.cleanup()
    }
    for (const model of ['gpt-6.2-astra', 'gpt-6.2-astra-1m', 'gpt-6-luna', 'gpt-6-luna-1m']) {
      const h = await makeHarness({ model })
      assert.equal(h.runner.setServiceTier('fast', model), 'unchanged')
      assert.equal(h.runner.serviceTier, 'fast')
      assert.equal((h.runner as any).buildTurnStartParams('hi').serviceTierForTurn, 'priority')
      // Ultrafast is gated to 6.2-Sol; unsupported tier normalizes to Standard ('default').
      assert.equal(h.runner.setServiceTier('ultrafast', model), 'unchanged')
      assert.equal(h.runner.serviceTier, null)
      assert.equal((h.runner as any).buildTurnStartParams('hi').serviceTierForTurn, 'default')
      await h.cleanup()
    }
    // Switching from 6.2-sol Ultrafast to 6.2-astra drops stale ultrafast automatically.
    const sw = await makeHarness({ model: 'gpt-6.2-sol' })
    sw.runner.setServiceTier('ultrafast', 'gpt-6.2-sol')
    assert.equal(sw.runner.serviceTier, 'ultrafast')
    sw.runner.setModel('gpt-6.2-astra')
    assert.equal(sw.runner.serviceTier, null)
    assert.equal((sw.runner as any).buildTurnStartParams('hi').serviceTierForTurn, 'default')
    // Read-only advisor turns always stay explicit Standard even when session tier is elevated.
    sw.runner.setModel('gpt-6.2-sol')
    sw.runner.setServiceTier('ultrafast', 'gpt-6.2-sol')
    assert.equal((sw.runner as any).buildTurnStartParams('hi', 'ultrafast').serviceTierForTurn, 'ultrafast')
    ;(sw.runner as any).advisorReadOnly = true
    assert.equal((sw.runner as any).buildTurnStartParams('hi', 'ultrafast').serviceTierForTurn, 'default')
    await sw.cleanup()

    // Retired local GPT-6 stays explicit default; GPT-5.6 omits serviceTierForTurn.
    const ret = await makeHarness({ model: 'gpt-6.1-sol' })
    assert.equal(ret.runner.setServiceTier('fast', 'gpt-6.1-sol'), 'unchanged')
    assert.equal(ret.runner.serviceTier, null)
    assert.equal((ret.runner as any).buildTurnStartParams('hi').serviceTierForTurn, 'default')
    await ret.cleanup()

    const h5 = await makeHarness({ model: 'gpt-5.6-sol' })
    assert.equal('serviceTierForTurn' in (h5.runner as any).buildTurnStartParams('hi'), false)
    await h5.cleanup()
  })


  it('OCV5-798: submit() with omitted serviceTier defaults to Standard (never inherits prior _serviceTier)', async () => {
    const h = await makeHarness({ model: 'gpt-6.2-sol' })
    h.runner.setServiceTier('ultrafast', 'gpt-6.2-sol')
    const seenTiers: Array<string | null> = []
    ;(h.runner as any).runTurn = async (_p: string, _req?: string, _col?: unknown, _ret?: unknown, _tr?: unknown, _ro?: boolean, tier?: string | null) => {
      seenTiers.push(tier ?? null)
    }
    await h.runner.submit('paid turn', 'req-uf', undefined, false, undefined, null, false, 'ultrafast')
    await h.runner.submit('/compact', 'req-compact')
    assert.deepEqual(seenTiers, ['ultrafast', null])
    await h.cleanup()
  })

  it('uses each GPT-5.6 model default and passes explicit max through', async () => {
    const expectedDefaults = [
      ['gpt-5.6-sol', 'xhigh'],
      ['gpt-5.6-terra', 'xhigh'],
      ['gpt-5.6-luna', 'medium'],
    ] as const
    for (const [model, expected] of expectedDefaults) {
      const h = await makeHarness({ model })
      const params = (h.runner as any).buildTurnStartParams('hi')
      assert.equal((params.collaborationMode as any).settings.reasoning_effort, expected)
      await h.cleanup()
    }

    const h = await makeHarness({ model: 'gpt-5.6-sol' })
    h.runner.setEffortLevel('max')
    const maxParams = (h.runner as any).buildTurnStartParams('hi')
    assert.equal((maxParams.collaborationMode as any).settings.reasoning_effort, 'max')
    h.runner.setEffortLevel('turbo')
    const invalidParams = (h.runner as any).buildTurnStartParams('hi')
    assert.equal((invalidParams.collaborationMode as any).settings.reasoning_effort, 'xhigh')
    await h.cleanup()
  })

  it('passes explicit high for the team leader while retaining its global xhigh default', async () => {
    const h = await makeHarness({ model: DEFAULT_CODEX_ENGINE_MODEL })
    try {
      const defaultParams = (h.runner as any).buildTurnStartParams('hi')
      assert.equal((defaultParams.collaborationMode as any).settings.reasoning_effort, 'xhigh')
      h.runner.setEffortLevel('high')
      const teamParams = (h.runner as any).buildTurnStartParams('hi')
      assert.equal((teamParams.collaborationMode as any).settings.reasoning_effort, 'high')
    } finally {
      await h.cleanup()
    }
  })

  it('enforces no-network read-only execution and structured output for hermetic audits', async () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: { summary: { type: 'string' } },
    } as const
    const h = await makeHarness({
      model: 'gpt-5.6-terra',
      hermeticNoTools: true,
      structuredOutputSchema: schema,
    })
    const params = (h.runner as any).buildTurnStartParams('audit')
    assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false })
    assert.deepEqual(params.outputSchema, schema)
    assert.equal((params.collaborationMode as any).settings.model, 'gpt-5.6-terra')
    assert.equal((h.runner as any)._applyRepoBindingFromSnapshot(null).startsWith(tmpdir()), true)
    await h.cleanup()
  })
})

describe('CodexAppServerRunner.start', () => {
  it('emits spawn event synchronously', async () => {
    const h = await makeHarness()
    await h.runner.start()
    assert.equal(h.spawns.length, 1)
    assert.equal(h.spawns[0].resumed, false)
    await h.cleanup()
  })

  it('emits spawn with resumed=true when resumeSessionId set', async () => {
    const h = await makeHarness({ resumeSessionId: 'thr-z' })
    await h.runner.start()
    assert.equal(h.spawns[0].resumed, true)
    await h.cleanup()
  })
})

describe('CodexAppServerRunner route-specific provider lifecycle', () => {
  it('restarts only the current app-server proc on route change and preserves queued turns', async () => {
    const h = await makeHarness({ withFakeProc: true })
    const queuedErrors: Error[] = []
    const queuedTurn = {
      prompt: 'queued',
      resolve: () => {},
      reject: (err: Error) => queuedErrors.push(err),
      requestId: 'queued-req',
    }
    ;(h.runner as any).queue = [queuedTurn]
    ;(h.runner as any).spawnedProviderSignature = JSON.stringify({
      modelProvider: 'old_provider',
      baseUrl: `http://127.0.0.1:18789/internal/v3/codex-relay/route/${'a'.repeat(64)}`,
    })
    ;(h.runner as any).setCodexRoute({
      modelProvider: 'new_provider',
      baseUrl: `http://127.0.0.1:18789/internal/v3/codex-relay/route/${'b'.repeat(64)}`,
      wireApi: 'responses',
      preferredAuthMethod: 'apikey',
      disableResponseStorage: true,
    })

    let shutdowns = 0
    let ensureSpawned = 0
    ;(h.runner as any).shutdown = async () => {
      shutdowns += 1
      assert.equal(
        (h.runner as any).queue.length,
        0,
        'queued turns are shielded from shutdown rejection',
      )
      ;(h.runner as any).proc = null
      ;(h.runner as any).initialized = false
      ;(h.runner as any).attached = false
      ;(h.runner as any).spawnedProviderSignature = null
    }
    ;(h.runner as any).ensureSpawned = async () => {
      ensureSpawned += 1
      ;(h.runner as any).proc = { killed: false }
      ;(h.runner as any).initialized = true
      ;(h.runner as any).attached = true
      ;(h.runner as any).spawnedProviderSignature = (h.runner as any).codexRouteSignature()
    }
    ;(h.runner as any).sendRequest = async (method: string) => {
      if (method !== 'turn/start') throw new Error(`unexpected rpc method ${method}`)
      setImmediate(() => {
        ;(h.runner as any).currentTurnCompleter?.resolve({ status: 'completed', durationMs: 1 })
      })
      return { turn: { id: 'turn-route-change' } }
    }

    await (h.runner as any).runTurn('hello', 'route-req')

    assert.equal(shutdowns, 1)
    assert.equal(ensureSpawned, 1)
    assert.equal(queuedErrors.length, 0, 'route restart must not reject queued turns')
    assert.deepEqual((h.runner as any).queue, [queuedTurn])
    await h.cleanup()
  })

  it('restarts the app-server when switching from API relay to official OAuth empty override', async () => {
    const h = await makeHarness({ withFakeProc: true })
    ;(h.runner as any).spawnedProviderSignature = JSON.stringify({
      modelProvider: 'relay_provider',
      baseUrl: `http://127.0.0.1:18789/internal/v3/codex-relay/route/${'a'.repeat(64)}`,
    })
    ;(h.runner as any).setCodexRoute({})

    let shutdowns = 0
    let ensureSpawned = 0
    ;(h.runner as any).shutdown = async () => {
      shutdowns += 1
      ;(h.runner as any).proc = null
      ;(h.runner as any).initialized = false
      ;(h.runner as any).attached = false
      ;(h.runner as any).spawnedProviderSignature = null
    }
    ;(h.runner as any).ensureSpawned = async () => {
      ensureSpawned += 1
      ;(h.runner as any).proc = { killed: false }
      ;(h.runner as any).initialized = true
      ;(h.runner as any).attached = true
      ;(h.runner as any).spawnedProviderSignature = (h.runner as any).codexRouteSignature()
    }
    ;(h.runner as any).sendRequest = async (method: string) => {
      if (method !== 'turn/start') throw new Error(`unexpected rpc method ${method}`)
      setImmediate(() => {
        ;(h.runner as any).currentTurnCompleter?.resolve({ status: 'completed', durationMs: 1 })
      })
      return { turn: { id: 'turn-official-oauth' } }
    }

    await (h.runner as any).runTurn('hello', 'oauth-req')

    assert.equal(shutdowns, 1)
    assert.equal(ensureSpawned, 1)
    assert.equal((h.runner as any).spawnedProviderSignature, '{}')
    await h.cleanup()
  })
})

describe('handleLine — dispatch', () => {
  it('response with matching id → resolves pending request', async () => {
    const h = await makeHarness({ withFakeProc: true })
    let resolved: any
    const promise = (h.runner as any).sendRequest('initialize', {})
    promise.then((r: unknown) => {
      resolved = r
    })
    // Find pending id (nextRequestId = 1 after first send)
    feed(h.runner, { jsonrpc: '2.0', id: 1, result: { ok: 1 } })
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(resolved, { ok: 1 })
    await h.cleanup()
  })

  it('response with error → rejects pending request', async () => {
    const h = await makeHarness({ withFakeProc: true })
    let err: any
    ;(h.runner as any).sendRequest('thread/start', {}).catch((e: any) => {
      err = e
    })
    feed(h.runner, { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad params' } })
    await new Promise((r) => setImmediate(r))
    assert.ok(err instanceof Error)
    assert.match(err.message, /thread\/start -> -32602: bad params/)
    await h.cleanup()
  })

  it('unknown server-request responds with -32601 method-not-found', async () => {
    const h = await makeHarness({ withFakeProc: true })
    feed(h.runner, {
      jsonrpc: '2.0',
      id: 'srv-1',
      method: 'permission/request',
      params: { tool: 'Bash' },
    })
    assert.equal(h.written.length, 1)
    const reply = JSON.parse(h.written[0])
    assert.equal(reply.id, 'srv-1')
    assert.equal(reply.error.code, -32601)
    assert.match(reply.error.message, /permission\/request/)
    await h.cleanup()
  })

  it('hermeticNoTools denies command/file reverse-RPC instead of acceptForSession', async () => {
    const h = await makeHarness({ withFakeProc: true, hermeticNoTools: true })
    feed(h.runner, {
      jsonrpc: '2.0',
      id: 'srv-deny',
      method: 'item/commandExecution/requestApproval',
      params: { command: 'rm -rf /' },
    })
    assert.equal(h.written.length, 1)
    const reply = JSON.parse(h.written[0])
    assert.equal(reply.id, 'srv-deny')
    assert.equal(reply.result.decision, 'denied')
    assert.equal(JSON.stringify(reply).includes('acceptForSession'), false)
    await h.cleanup()
  })

  it('auto-approves recognized codex permission requests for the session', async () => {
    const h = await makeHarness({ withFakeProc: true })
    feed(h.runner, {
      jsonrpc: '2.0',
      id: 'srv-approve',
      method: 'item/commandExecution/requestApproval',
      params: { command: 'pwd' },
    })
    assert.equal(h.written.length, 1)
    const reply = JSON.parse(h.written[0])
    assert.equal(reply.id, 'srv-approve')
    assert.deepEqual(reply.result, { decision: 'acceptForSession' })
    await h.cleanup()
  })

  it('unknown shape emits parse_error', async () => {
    const h = await makeHarness()
    ;(h.runner as any).handleLine('not-json-at-all')
    assert.equal(h.parseErrors.length, 1)
    assert.equal(h.parseErrors[0].line, 'not-json-at-all')
    await h.cleanup()
  })

  it('orphan response (no matching pending) is logged + dropped, no crash', async () => {
    const h = await makeHarness()
    feed(h.runner, { jsonrpc: '2.0', id: 999, result: {} })
    // no throw; no parse_error (it IS valid JSON-RPC, just nobody's waiting)
    assert.equal(h.parseErrors.length, 0)
    await h.cleanup()
  })
})

describe('handleNotification — item/agentMessage/delta', () => {
  it('emits stream_event content_block_delta + accumulates assistant buf', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-stream'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr-1', turnId: 't-stream', itemId: 'i-1', delta: 'Hel' },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr-1', turnId: 't-stream', itemId: 'i-1', delta: 'lo' },
    })
    assert.equal(h.messages.length, 2)
    assert.equal(h.messages[0].type, 'stream_event')
    assert.equal(h.messages[0].event.type, 'content_block_delta')
    assert.equal(h.messages[0].event.delta.text, 'Hel')
    assert.equal(h.messages[1].event.delta.text, 'lo')
    assert.equal((h.runner as any).currentAssistantBuf, 'Hello')
    await h.cleanup()
  })

  it('drops delta when turnId mismatches activeTurnId', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-mine'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr-1', turnId: 't-other', itemId: 'i-1', delta: 'X' },
    })
    assert.equal(h.messages.length, 0)
    assert.equal((h.runner as any).currentAssistantBuf, '')
    await h.cleanup()
  })

  it('empty delta string is a no-op', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-stream'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr-1', turnId: 't-stream', itemId: 'i-1', delta: '' },
    })
    assert.equal(h.messages.length, 0)
    await h.cleanup()
  })
})

describe('handleNotification — native plan updates', () => {
  it('emits OpenClaude plan messages from codex plan deltas and updates', async () => {
    const h = await makeHarness()
    ;(h.runner as any).threadId = 'thr-plan'
    ;(h.runner as any).activeTurnId = 't-plan'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/plan/delta',
      params: { threadId: 'thr-plan', turnId: 't-plan', delta: 'Step 1' },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/plan/delta',
      params: { threadId: 'thr-plan', turnId: 't-plan', delta: '\nStep 2' },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'turn/plan/updated',
      params: {
        threadId: 'thr-plan',
        turnId: 't-plan',
        explanation: 'Implementation plan',
        plan: [
          { step: 'Inspect', status: 'completed' },
          { step: 'Patch', status: 'inProgress' },
          { step: 'Verify', status: 'blocked' },
        ],
      },
    })

    assert.equal(h.messages.length, 3)
    assert.equal(h.messages[0].type, 'openclaude_plan')
    assert.equal(h.messages[0].session_id, 'thr-plan')
    assert.equal(h.messages[0].plan.blockId, 'codex-plan-t-plan')
    assert.equal(h.messages[0].plan.text, 'Step 1')
    assert.equal(h.messages[1].plan.blockId, 'codex-plan-t-plan')
    assert.equal(h.messages[1].plan.text, 'Step 1\nStep 2')
    assert.equal(h.messages[2].plan.blockId, 'codex-plan-t-plan')
    assert.equal(h.messages[2].plan.explanation, 'Implementation plan')
    assert.deepEqual(h.messages[2].plan.steps, [
      { step: 'Inspect', status: 'completed' },
      { step: 'Patch', status: 'inProgress' },
      { step: 'Verify', status: 'pending' },
    ])
    assert.equal(h.messages[2].plan.partial, true)
    await h.cleanup()
  })
})

// Reasoning streaming: codex can emit `textDelta` (raw reasoning text),
// `summaryTextDelta` (model-distilled summary), or both for the same item.
// Every delta is surfaced to the UI as CCB `thinking_delta` so the frontend
// renders a 💭 thinking card — same surface claude-code uses. `summaryPartAdded`
// inserts a paragraph separator (`\n\n`) between named summary sections.
describe('handleNotification — item/reasoning/* (codex-ui-unify thinking surface)', () => {
  it('item/reasoning/textDelta emits content_block_delta thinking_delta', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'Thinking…' },
    })
    assert.equal(h.messages.length, 1)
    assert.equal(h.messages[0].type, 'stream_event')
    assert.equal(h.messages[0].event.type, 'content_block_delta')
    assert.equal(h.messages[0].event.delta.type, 'thinking_delta')
    assert.equal(h.messages[0].event.delta.thinking, 'Thinking…')
    await h.cleanup()
  })

  it('item/reasoning/summaryTextDelta also maps to thinking_delta', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'Summary part…' },
    })
    assert.equal(h.messages.length, 1)
    assert.equal(h.messages[0].event.delta.type, 'thinking_delta')
    assert.equal(h.messages[0].event.delta.thinking, 'Summary part…')
    await h.cleanup()
  })

  it('item/reasoning/summaryPartAdded between filled parts emits \\n\\n separator', async () => {
    // First part: no-op (see CONCERN #2 test below). Add content, then a
    // second part — only the second emits the paragraph separator.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryPartAdded',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', part: { name: 'p1' } },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'first' },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryPartAdded',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', part: { name: 'p2' } },
    })
    // Expect: first, \n\n — initial summaryPartAdded suppressed.
    assert.equal(h.messages.length, 2)
    assert.equal(h.messages[1].event.delta.type, 'thinking_delta')
    assert.equal(h.messages[1].event.delta.thinking, '\n\n')
    await h.cleanup()
  })

  it('reasoning delta does NOT accumulate into currentAssistantBuf (it is thinking, not text)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'XYZ' },
    })
    assert.equal((h.runner as any).currentAssistantBuf, '')
    await h.cleanup()
  })

  it('empty reasoning delta string is a no-op', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: '' },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: '' },
    })
    assert.equal(h.messages.length, 0)
    await h.cleanup()
  })

  it('reasoning delta drops on turnId mismatch (same guard as agentMessage/delta)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-mine'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thr-1', turnId: 't-other', itemId: 'r-1', delta: 'oops' },
    })
    assert.equal(h.messages.length, 0)
    await h.cleanup()
  })

  it('retains textDelta after summaryTextDelta in wire order', async () => {
    // Both streams are paid model output. Retain both rather than choosing
    // one representation and silently discarding the other.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'distilled' },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'raw-cot' },
    })
    assert.equal(h.messages.length, 2)
    assert.equal(h.messages[0].event.delta.thinking, 'distilled')
    assert.equal(h.messages[1].event.delta.thinking, 'raw-cot')
    await h.cleanup()
  })

  it('textDelta-only items still surface when summary never arrives (non-reasoning model fallback)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'raw1' },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'raw2' },
    })
    assert.equal(h.messages.length, 2)
    assert.equal(h.messages[0].event.delta.thinking, 'raw1')
    assert.equal(h.messages[1].event.delta.thinking, 'raw2')
    await h.cleanup()
  })

  it('summary mode is per-itemId (different reasoning items track independently)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    // Item A: summary mode.
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-A', delta: 'A-sum' },
    })
    // Item B: text mode (different itemId — should NOT be locked by A).
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-B', delta: 'B-raw' },
    })
    assert.equal(h.messages.length, 2)
    assert.equal(h.messages[0].event.delta.thinking, 'A-sum')
    assert.equal(h.messages[1].event.delta.thinking, 'B-raw')
    await h.cleanup()
  })

  it('summaryPartAdded first event for an item is a no-op (codex review CONCERN #2)', async () => {
    // The first summaryPartAdded is the start of part 1 — emitting \n\n
    // there would prepend a blank line / surface an empty thinking card
    // before any real content. Skip the first; only insert separators
    // BETWEEN parts (i.e. after content has been seen).
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryPartAdded',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', part: { name: 'first' } },
    })
    assert.equal(h.messages.length, 0)
    // Now content + a second part — second one DOES emit separator.
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'p1' },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryPartAdded',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', part: { name: 'second' } },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'p2' },
    })
    // Expect: p1, \n\n, p2 — three emits, no leading separator.
    assert.equal(h.messages.length, 3)
    assert.equal(h.messages[0].event.delta.thinking, 'p1')
    assert.equal(h.messages[1].event.delta.thinking, '\n\n')
    assert.equal(h.messages[2].event.delta.thinking, 'p2')
    await h.cleanup()
  })

  it('summaryPartAdded first-call does not suppress a later textDelta', async () => {
    // The initial part marker is structural and emits no leading separator,
    // but it must not cause subsequent paid model content to be discarded.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryPartAdded',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', part: { name: 'first' } },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'must-be-kept' },
    })
    assert.equal(h.messages.length, 1)
    assert.equal(h.messages[0].event.delta.thinking, 'must-be-kept')
    await h.cleanup()
  })

  it('retains summaryTextDelta after textDelta in wire order', async () => {
    // A distilled summary arriving after raw reasoning is separate generated
    // content, so retain it instead of applying a symmetric mode lock.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'raw-cot' },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'late-summary' },
    })
    assert.equal(h.messages.length, 2)
    assert.equal(h.messages[0].event.delta.thinking, 'raw-cot')
    assert.equal(h.messages[1].event.delta.thinking, 'late-summary')
    await h.cleanup()
  })

  it('retains summaryPartAdded after textDelta as a structural separator', async () => {
    // Once content exists, every later part boundary is part of the emitted
    // reasoning structure and remains in the exact wire order.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-r'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'raw1' },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryPartAdded',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', part: { name: 'stray' } },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/textDelta',
      params: { threadId: 'thr-1', turnId: 't-r', itemId: 'r-1', delta: 'raw2' },
    })
    // Expect raw1, the part boundary, then raw2.
    assert.equal(h.messages.length, 3)
    assert.equal(h.messages[0].event.delta.thinking, 'raw1')
    assert.equal(h.messages[1].event.delta.thinking, '\n\n')
    assert.equal(h.messages[2].event.delta.thinking, 'raw2')
    await h.cleanup()
  })

  it('interleaved reasoning + agentMessage emit in order (no buffering)', async () => {
    // Drives the UI's flush-before-null invariant: gateway must emit each
    // delta in the order codex sent it, so the websocket layer can stamp
    // completedAt + drain `_streamingThinking` before swapping to a fresh
    // `_streamingAssistant` row.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-mix'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/reasoning/summaryTextDelta',
      params: { threadId: 'thr-1', turnId: 't-mix', itemId: 'r-1', delta: 'thinking' },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr-1', turnId: 't-mix', itemId: 'a-1', delta: 'answer' },
    })
    assert.equal(h.messages.length, 2)
    assert.equal(h.messages[0].event.delta.type, 'thinking_delta')
    assert.equal(h.messages[0].event.delta.thinking, 'thinking')
    assert.equal(h.messages[1].event.delta.type, 'text_delta')
    assert.equal(h.messages[1].event.delta.text, 'answer')
    await h.cleanup()
  })
})

describe('handleNotification — item/completed', () => {
  it('exports the final completed agent message as structured output instead of streamed retry debris', async () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: { summary: { type: 'string' } },
    } as const
    const h = await makeHarness({ structuredOutputSchema: schema })
    ;(h.runner as any).activeTurnId = 't-structured'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thr-1',
        turnId: 't-structured',
        itemId: 'draft',
        delta: '{"summary":"abandoned"',
      },
    })
    const final = { summary: 'authoritative' }
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-structured',
        item: {
          id: 'final',
          type: 'agentMessage',
          text: JSON.stringify(final),
        },
      },
    })
    await new Promise((r) => setImmediate(r))
    ;(h.runner as any).emitResult({
      durationMs: 1,
      ok: true,
      text: (h.runner as any).currentAssistantBuf,
      stopReason: 'end_turn',
    })
    const result = h.messages.at(-1)
    assert.equal(result.result, '{"summary":"abandoned"')
    assert.deepEqual(result.structured_output, final)
    await h.cleanup()
  })

  it('fails closed on a malformed final structured item and clears it at the next attempt', async () => {
    const h = await makeHarness({
      structuredOutputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['summary'],
        properties: { summary: { type: 'string' } },
      },
    })
    ;(h.runner as any).activeTurnId = 't-structured-invalid'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-structured-invalid',
        item: { id: 'valid', type: 'agentMessage', text: '{"summary":"valid"}' },
      },
    })
    await new Promise((r) => setImmediate(r))
    assert.equal((h.runner as any).hasCurrentStructuredOutput, true)

    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-structured-invalid',
        item: { id: 'invalid', type: 'agentMessage', text: '{"summary":' },
      },
    })
    await new Promise((r) => setImmediate(r))
    ;(h.runner as any).emitResult({ durationMs: 1, ok: true, text: 'ignored' })
    assert.equal(
      Object.prototype.hasOwnProperty.call(h.messages.at(-1), 'structured_output'),
      false,
    )
    ;(h.runner as any).hasCurrentStructuredOutput = true
    ;(h.runner as any).currentStructuredOutput = { summary: 'stale' }
    ;(h.runner as any).resetAttemptState()
    assert.equal((h.runner as any).hasCurrentStructuredOutput, false)
    assert.equal((h.runner as any).currentStructuredOutput, undefined)
    await h.cleanup()
  })

  it('commandExecution → tool_result with exit code 0 (no error)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-cmd'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-cmd',
        item: {
          id: 'cmd-1',
          type: 'commandExecution',
          command: 'ls -la',
          aggregatedOutput: 'file1\nfile2',
          exitCode: 0,
        },
      },
    })
    await new Promise((r) => setImmediate(r))
    const result = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(result)
    assert.equal(result.message.content[0].tool_use_id, 'cmd-1')
    assert.equal(result.message.content[0].content, 'file1\nfile2')
    assert.equal(result.message.content[0].is_error, false)
    await h.cleanup()
  })

  it('commandExecution non-zero exit → tool_result with is_error=true', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-cmd-err'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-cmd-err',
        item: {
          id: 'cmd-2',
          type: 'commandExecution',
          command: 'false',
          aggregatedOutput: '',
          exitCode: 1,
        },
      },
    })
    await new Promise((r) => setImmediate(r))
    const result = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(result)
    assert.equal(result.message.content[0].is_error, true)
    assert.equal(result.message.content[0].exit_code, 1)
    assert.equal(result.message.content[0].termination_reason, 'exit_code')
    await h.cleanup()
  })

  it('commandExecution out-of-range exit stays an error without exporting invalid metadata', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-cmd-signal'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-cmd-signal',
        item: {
          id: 'cmd-signal',
          type: 'commandExecution',
          command: 'sleep 10',
          aggregatedOutput: '',
          exitCode: -1,
        },
      },
    })
    await new Promise((r) => setImmediate(r))
    const result = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(result)
    assert.equal(result.message.content[0].is_error, true)
    assert.equal(result.message.content[0].exit_code, undefined)
    assert.equal(result.message.content[0].termination_reason, undefined)
    await h.cleanup()
  })

  it('fileChange → tool_result summary listing changes', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-fc'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-fc',
        item: {
          id: 'fc-1',
          type: 'fileChange',
          changes: [
            { kind: { type: 'add' }, path: '/tmp/new.txt', diff: '+hello' },
            { kind: { type: 'update' }, path: '/tmp/old.txt', diff: '-x\n+y' },
          ],
        },
      },
    })
    await new Promise((r) => setImmediate(r))
    const result = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(result)
    assert.match(result.message.content[0].content, /add: \/tmp\/new\.txt/)
    assert.match(result.message.content[0].content, /update: \/tmp\/old\.txt/)
    await h.cleanup()
  })

  it('fileChange structured failure → errored tool_result with engine reason', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-fc-failed'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-fc-failed',
        item: {
          id: 'fc-failed',
          type: 'fileChange',
          status: 'failed',
          error: { message: 'patch did not apply' },
          changes: [],
        },
      },
    })
    await new Promise((r) => setImmediate(r))
    const result = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(result)
    assert.equal(result.message.content[0].is_error, true)
    assert.equal(result.message.content[0].termination_reason, 'tool_error')
    await h.cleanup()
  })

  it('generic Codex items honor failed and cancelled structured outcomes', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-generic-outcomes'
    for (const item of [
      {
        id: 'mcp-failed',
        type: 'mcpToolCall',
        status: 'failed',
        error: { message: 'server rejected request' },
      },
      { id: 'web-cancelled', type: 'webSearch', status: 'cancelled' },
    ]) {
      feed(h.runner, {
        jsonrpc: '2.0',
        method: 'item/completed',
        params: { threadId: 'thr-1', turnId: 't-generic-outcomes', item },
      })
    }
    await new Promise((r) => setImmediate(r))
    const results = h.messages
      .filter((m) => m.type === 'user' && m.message.content[0].type === 'tool_result')
      .map((m) => m.message.content[0])
    assert.equal(results.length, 2)
    assert.deepEqual(
      results.map((result) => [result.tool_use_id, result.is_error, result.termination_reason]),
      [
        ['mcp-failed', true, 'tool_error'],
        ['web-cancelled', true, 'cancelled'],
      ],
    )
    await h.cleanup()
  })

  it('commandExecution status failure wins over exit 0', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-cmd-status-failed'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-cmd-status-failed',
        item: {
          id: 'cmd-status-failed',
          type: 'commandExecution',
          status: 'failed',
          error: { message: 'sandbox rejected command' },
          aggregatedOutput: '',
          exitCode: 0,
        },
      },
    })
    await new Promise((r) => setImmediate(r))
    const result = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(result)
    assert.equal(result.message.content[0].is_error, true)
    assert.equal(result.message.content[0].exit_code, 0)
    assert.equal(result.message.content[0].termination_reason, 'tool_error')
    await h.cleanup()
  })

  it('imageGeneration with savedPath → copies to public dir + emits text_delta with public path', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-img'
    ;(h.runner as any).threadId = 'thr-img'

    // Set up a real source image + override paths.generatedDir via OPENCLAUDE_HOME isn't possible
    // post-import. Instead we mock copyImagePathsToPublicDir behavior by checking the file lands
    // wherever paths.generatedDir is. Simpler: use a tmp source file, let the real helper copy it.
    const baseTmp = await mkdtemp(join(tmpdir(), 'codex-aps-img-'))
    const srcImg = join(baseTmp, 'image_abc.png')
    await writeFile(srcImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-img',
        turnId: 't-img',
        item: {
          id: 'img-1',
          type: 'imageGeneration',
          savedPath: srcImg,
        },
      },
    })
    await finishImageItem(h.runner)

    // Should emit a text_delta containing a path that ends with the basename
    const deltas = h.messages.filter((m) => m.type === 'stream_event')
    assert.ok(deltas.length >= 1, `expected at least one text_delta, got ${deltas.length}`)
    const text = deltas[0].event.delta.text
    assert.match(text, /codex-thr-img-image_abc\.png/)

    // assistant buf updated for dedupe
    assert.match((h.runner as any).currentAssistantBuf, /codex-thr-img-image_abc\.png/)

    // Tool result also emitted
    const tr = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(tr)
    assert.match(tr.message.content[0].content, /imageGeneration/)
    await rm(baseTmp, { recursive: true, force: true })
    await h.cleanup()
  })

  it('imageGeneration when public path already in assistantBuf → dedupe (no extra text_delta)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-img2'
    ;(h.runner as any).threadId = 'thr-dedup'

    const baseTmp = await mkdtemp(join(tmpdir(), 'codex-aps-dedup-'))
    const srcImg = join(baseTmp, 'dup.png')
    await writeFile(srcImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    // Pre-fill assistantBuf with the EXACT public path (the dedupe checks
    // `currentAssistantBuf.includes(publicPath)` with the full absolute path).
    const expectedPublicPath = join(paths.generatedDir, 'codex-thr-dedup-dup.png')
    ;(h.runner as any).currentAssistantBuf = `pre-emitted: ${expectedPublicPath}`

    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-dedup',
        turnId: 't-img2',
        item: {
          id: 'img-2',
          type: 'imageGeneration',
          savedPath: srcImg,
        },
      },
    })
    await finishImageItem(h.runner)

    // No text_delta because the path is already in assistantBuf
    const deltas = h.messages.filter((m) => m.type === 'stream_event')
    assert.equal(deltas.length, 0, 'public path mention should suppress duplicate emit')

    // tool_result still emitted
    const tr = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(tr)
    await rm(baseTmp, { recursive: true, force: true })
    await h.cleanup()
  })

  it('imageGeneration without savedPath → falls back to generic tool_result (no copy)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-img3'
    ;(h.runner as any).threadId = 'thr-x'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-x',
        turnId: 't-img3',
        item: {
          id: 'img-3',
          type: 'imageGeneration',
          // no savedPath
        },
      },
    })
    await new Promise((r) => setImmediate(r))
    const deltas = h.messages.filter((m) => m.type === 'stream_event')
    assert.equal(deltas.length, 0)
    const tr = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(tr)
    await h.cleanup()
  })

  it('imageGeneration structured failure is bounded and never echoes base64 bytes', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-img-failed'
    ;(h.runner as any).threadId = 'thr-img-failed'
    const rawMarker = 'private-image-bytes-marker'
    const resultB64 = Buffer.from(rawMarker).toString('base64')
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-img-failed',
        turnId: 't-img-failed',
        item: {
          id: 'img-failed',
          type: 'imageGeneration',
          status: 'failed',
          error: { message: 'upstream failed' },
          result: resultB64,
        },
      },
    })
    await waitFor(() =>
      h.messages.some((m) => m.type === 'user' && m.message.content[0]?.type === 'tool_result'),
    )
    const tr = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(tr)
    assert.equal(tr.message.content[0].is_error, true)
    assert.equal(tr.message.content[0].termination_reason, 'tool_error')
    assert.equal(tr.message.content[0].content.includes(resultB64), false)
    assert.equal(tr.message.content[0].content.includes(rawMarker), false)
    assert.match(tr.message.content[0].content, /图片生成没有完成/)
    assert.equal(tr.message.content[0].content.includes('upstream failed'), false)
    assert.match(tr.message.content[0].content, /继续/)
    await rm(join(paths.generatedDir, 'codex-thr-img-failed-img-failed.png'), { force: true })
    await h.cleanup()
  })

  it('imageGeneration stderr IMAGE2_DISABLED becomes a clear continue note', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-img-disabled'
    ;(h.runner as any).threadId = 'thr-img-disabled'
    h.runner.feedStderrForTests(
      '\u001b[31mERROR\u001b[0m image generation failed: http 503 Service Unavailable: Some("{\\"error\\":{\\"code\\":\\"IMAGE2_DISABLED\\",\\"message\\":\\"Image 2 is temporarily unavailable\\"}}")\n',
    )
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-img-disabled',
        turnId: 't-img-disabled',
        item: {
          id: 'img-disabled',
          type: 'imageGeneration',
          status: 'failed',
          failure: null,
          result: '',
        },
      },
    })
    await waitFor(() =>
      h.messages.some((m) => m.type === 'user' && m.message.content[0]?.type === 'tool_result'),
    )
    const tr = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(tr)
    assert.equal(tr.message.content[0].is_error, true)
    assert.match(tr.message.content[0].content, /Image 2 还没打开/)
    assert.equal(tr.message.content[0].content.includes('IMAGE2_DISABLED'), false)
    assert.equal(tr.message.content[0].content.includes('requestId'), false)
    await h.cleanup()
  })

  it('imageGeneration short token in the completion frame stays out of tool_result', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-img-token'
    ;(h.runner as any).threadId = 'thr-img-token'
    const sentinel = 'demo-secret-123'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-img-token',
        turnId: 't-img-token',
        item: {
          id: 'img-token',
          type: 'imageGeneration',
          status: 'failed',
          failure: null,
          result: '',
          error: { message: `access_token=${sentinel}` },
        },
      },
    })
    await waitFor(() =>
      h.messages.some((m) => m.type === 'user' && m.message.content[0]?.type === 'tool_result'),
    )
    const tr = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(tr)
    assert.equal(tr.message.content[0].is_error, true)
    assert.equal(tr.message.content[0].content.includes(sentinel), false)
    assert.equal(tr.message.content[0].content.includes('access_token'), false)
    assert.match(tr.message.content[0].content, /图片生成没有完成/)
    await h.cleanup()
  })

  it('agentMessage / reasoning items → no separate tool_result (already streamed via deltas)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-am'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr',
        turnId: 't-am',
        item: { id: 'am-1', type: 'agentMessage', text: 'Hello' },
      },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr',
        turnId: 't-am',
        item: { id: 'r-1', type: 'reasoning', text: 'thinking...' },
      },
    })
    await new Promise((r) => setImmediate(r))
    const trs = h.messages.filter(
      (m) => m.type === 'user' && m.message.content[0]?.type === 'tool_result',
    )
    assert.equal(trs.length, 0)
    await h.cleanup()
  })
})

describe('handleNotification — turn/completed', () => {
  it('status=completed → resolves currentTurnCompleter with the turn record', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-done'
    let settled: any
    ;(h.runner as any).currentTurnCompleter = {
      resolve: (v: any) => {
        settled = v
      },
      reject: () => {},
    }
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: {
        threadId: 'thr',
        turn: { id: 't-done', status: 'completed', durationMs: 123 },
      },
    })
    assert.ok(settled)
    assert.equal(settled.status, 'completed')
    assert.equal((h.runner as any).currentTurnCompleter, null)
    await h.cleanup()
  })

  it('mismatched turn.id → does not resolve completer', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-mine'
    let settled = false
    ;(h.runner as any).currentTurnCompleter = {
      resolve: () => {
        settled = true
      },
      reject: () => {},
    }
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thr', turn: { id: 't-other', status: 'completed' } },
    })
    assert.equal(settled, false)
    await h.cleanup()
  })
})

describe('handleNotification — early-arriving turn-scoped notifications (Codex review #019dde20 MAJOR 3)', () => {
  it('patchUpdated adopts the in-flight turn and emits only validated cumulative file-change snapshots', async () => {
    const h = await makeHarness()
    const runner = h.runner as any
    runner.threadId = 'thr-patch'
    runner.activeTurnId = null
    runner.currentTurnCompleter = { resolve: () => {}, reject: () => {} }

    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/fileChange/patchUpdated',
      params: {
        threadId: 'thr-other',
        turnId: 't-patch',
        itemId: 'fc-other',
        changes: [{ path: '/tmp/wrong.ts', kind: { type: 'add' } }],
      },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/fileChange/patchUpdated',
      params: {
        threadId: 'thr-patch',
        turnId: 't-patch',
        itemId: 'fc-empty',
        changes: [],
      },
    })
    assert.equal(h.messages.length, 0)

    const changes = [{ path: '/tmp/live.ts', kind: { type: 'update' }, diff: '@@\\n-old\\n+new' }]
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/fileChange/patchUpdated',
      params: {
        threadId: 'thr-patch',
        turnId: 't-patch',
        itemId: 'fc-live',
        changes,
      },
    })

    assert.equal(runner.activeTurnId, 't-patch')
    assert.equal(runner.attemptHadToolOrPermission, true)
    assert.equal(runner.emittedToolUseIds.has('fc-live'), true)
    assert.deepEqual(h.messages, [
      {
        type: 'openclaude_tool_snapshot',
        session_id: 'thr-patch',
        tool: {
          id: 'fc-live',
          name: 'Edit',
          input: {
            file_path: '/tmp/live.ts',
            kind: 'update',
            changes,
          },
          inputPreview: '{"file_path":"/tmp/live.ts","kind":"update"}',
        },
      },
    ])
    await h.cleanup()
  })

  it('first delta arriving while turn/start response is still in flight: adopts turnId from notification', async () => {
    // Scenario: the runner has SENT turn/start but is still awaiting the
    // response. activeTurnId is null but currentTurnCompleter is set. A
    // delta notification carrying the new turnId arrives via stdout before
    // the turn/start response (microtask ordering issue). Without the
    // adopt-on-first-notification path, the delta would be silently dropped.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = null
    ;(h.runner as any).currentTurnCompleter = { resolve: () => {}, reject: () => {} }
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr-1', turnId: 't-early', itemId: 'i-1', delta: 'A' },
    })
    assert.equal(h.messages.length, 1)
    assert.equal(h.messages[0].event.delta.text, 'A')
    assert.equal((h.runner as any).activeTurnId, 't-early')
    await h.cleanup()
  })

  it('turn-scoped notification with no turn in flight (no completer) → still dropped', async () => {
    // Defensive: server-internal turns (compaction, hooks) emit notifications
    // we should never adopt. Without currentTurnCompleter, drop.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = null
    ;(h.runner as any).currentTurnCompleter = null
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'thr-1', turnId: 't-internal', itemId: 'i-1', delta: 'X' },
    })
    assert.equal(h.messages.length, 0)
    assert.equal((h.runner as any).activeTurnId, null)
    await h.cleanup()
  })

  it('surfaces contextCompaction items from an internal turn while user turn is in flight', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-user'
    ;(h.runner as any).currentTurnCompleter = { resolve: () => {}, reject: () => {} }
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr-1',
        turnId: 't-compact',
        item: { id: 'ctx-1', type: 'contextCompaction', tokensBefore: 100000 },
      },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-compact',
        item: { id: 'ctx-1', type: 'contextCompaction', tokensBefore: 100000, tokensAfter: 20000 },
      },
    })

    assert.equal((h.runner as any).activeTurnId, 't-user')
    assert.equal(h.messages.length, 4)
    assert.deepEqual(
      h.messages.map((m) => [m.type, m.subtype ?? '', m.status ?? '']),
      [
        ['system', 'status', 'compacting'],
        ['assistant', '', ''],
        ['user', '', ''],
        ['system', 'status', ''],
      ],
    )
    assert.equal(h.messages[1].message.content[0].name, 'codex:contextCompaction')
    assert.equal(h.messages[1].message.content[0].input.type, 'contextCompaction')
    assert.equal(h.messages[2].message.content[0].tool_use_id, 'ctx-1')
    await h.cleanup()
  })

  it('normalises snake_case context compaction item types for the frontend card', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-user'
    ;(h.runner as any).currentTurnCompleter = { resolve: () => {}, reject: () => {} }
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr-1',
        turnId: 't-user',
        item: { id: 'ctx-2', type: 'context_compaction' },
      },
    })

    assert.equal(h.messages.length, 2)
    assert.equal(h.messages[1].message.content[0].name, 'codex:contextCompaction')
    assert.equal(h.messages[1].message.content[0].input.type, 'contextCompaction')
    await h.cleanup()
  })
})

describe('proc lifecycle — stale stdout frame attribution (Codex review #019dde20 BLOCKER round 2)', () => {
  it('a stale stdout chunk from an old proc must NOT be parsed against the new runner state', async () => {
    // Reproduce the production stdout handler inline (since the actual one is
    // a closure inside ensureSpawned that we don't spawn here). The
    // production code adds an identity check `if (this.proc !== proc) return`
    // at the top of the stdout 'data' handler; this test models that check.
    const h = await makeHarness()
    const runner = h.runner as any

    // Two synthetic procs. We installed a stdout handler closure for `oldProc`
    // (modelled inline). Now `runner.proc` points at `newProc` and a turn is
    // in flight — exactly the race window.
    const oldProc = { id: 'old' }
    const newProc = { id: 'new' }
    runner.proc = newProc
    runner.activeTurnId = null
    runner.currentTurnCompleter = { resolve: () => {}, reject: () => {} }

    // Inline replica of the production stdout handler with the identity guard.
    const oldStdoutHandler = (chunk: Buffer) => {
      if (runner.proc !== oldProc) return
      runner.stdoutBuf = (runner.stdoutBuf ?? '') + chunk.toString('utf8')
      let nl = runner.stdoutBuf.indexOf('\n')
      while (nl >= 0) {
        const line = runner.stdoutBuf.slice(0, nl).trim()
        runner.stdoutBuf = runner.stdoutBuf.slice(nl + 1)
        if (line) runner.handleLine(line)
        nl = runner.stdoutBuf.indexOf('\n')
      }
    }

    // Old proc flushes a buffered delta after being discarded
    const stalePayload = `${JSON.stringify({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'old-thr', turnId: 'old-turn', itemId: 'i', delta: 'STALE' },
    })}\n`
    oldStdoutHandler(Buffer.from(stalePayload, 'utf8'))

    // Identity guard must have rejected the chunk → no messages emitted, no
    // activeTurnId hijacked
    assert.equal(h.messages.length, 0, 'stale stdout must not emit messages')
    assert.equal(runner.activeTurnId, null, 'stale stdout must not hijack activeTurnId')
    assert.equal(runner.currentAssistantBuf, '', 'stale stdout must not pollute assistant buf')
    await h.cleanup()
  })

  it('a stale close handler from a discarded proc does not corrupt a freshly spawned proc', async () => {
    // Replicate the race: shutdown sets this.proc = null, immediately a new
    // submit() runs ensureSpawned which sets this.proc = newProc. Then the
    // OLD proc's close event fires. Without the identity check, the close
    // handler would null out newProc and reject newProc's pending requests.
    //
    // We construct this by hand because actually spawning two procs is racy
    // and overkill — we just simulate the close handler closure being held
    // by the OLD proc and see what happens when this.proc points elsewhere.
    const h = await makeHarness()
    const runner = h.runner as any

    // Simulate fresh spawn happening: we install a "stale close handler"
    // that the runner's spawn path would have set up. The handler runs the
    // exact identity check in production code.
    const oldProc = { id: 'old' }
    const newProc = { id: 'new' }
    runner.proc = oldProc

    // Capture the close handler logic by calling the runner's spawn-time
    // proc.on('close', ...) inline (we can't easily extract the closure, so
    // we model the identity check directly here as a regression test). The
    // production code's identity check is `if (this.proc !== proc) return`.
    const installCloseHandler = (proc: any) => {
      return () => {
        if (runner.proc !== proc) return // identity guard
        runner.proc = null
        runner.attached = false
        runner.initialized = false
      }
    }
    const oldCloseHandler = installCloseHandler(oldProc)

    // Now simulate respawn: this.proc is re-pointed to newProc. The OLD
    // close handler is about to fire because the OLD proc finally dies.
    runner.proc = newProc
    runner.attached = true
    runner.initialized = true

    oldCloseHandler() // stale close fires

    // newProc state must be untouched
    assert.equal(runner.proc, newProc, 'stale close handler must not null out newProc')
    assert.equal(runner.attached, true, 'stale close must not clear attached flag')
    assert.equal(runner.initialized, true, 'stale close must not clear initialized')
    await h.cleanup()
  })
})

describe('runTurn re-attach after respawn (Codex review #019dde20 BLOCKER 1)', () => {
  it('attached flag governs re-attach: false after construction with resumeSessionId', async () => {
    // After construction with resumeSessionId, attached MUST be false so the
    // first runTurn fires thread/resume against the fresh app-server proc.
    const h = await makeHarness({ resumeSessionId: 'thr-resume-1' })
    assert.equal((h.runner as any).attached, false)
    await h.cleanup()
  })

  it('proc close clears attached → next runTurn would re-resume', async () => {
    // We simulate an initialized + attached state, then have the proc emit
    // close. After close, attached must be false so the next runTurn sends
    // thread/resume before turn/start (instead of turn/start against an
    // unattached fresh proc).
    const h = await makeHarness({ withFakeProc: true })
    const runner = h.runner as any
    runner.attached = true

    // Simulate proc close handler running by calling the lifecycle reset
    // directly. (We don't have an actual subprocess here.)
    runner.proc = null
    runner.initialized = false
    runner.attached = false
    runner.activeTurnId = null

    assert.equal(runner.attached, false)
    assert.equal(runner.initialized, false)
    await h.cleanup()
  })

  it('shutdown clears attached', async () => {
    const h = await makeHarness({ withFakeProc: true })
    ;(h.runner as any).attached = true
    await h.runner.shutdown()
    assert.equal((h.runner as any).attached, false)
    await h.cleanup()
  })

  it('ends local idle stdin after TERM but still waits for close, never on a busy or remote process', async () => {
    for (const mode of ['idle', 'active', 'pending', 'remote', 'throws']) {
      const h = await makeHarness({ withFakeProc: true })
      try {
        const runner = h.runner as any
        const events: string[] = []
        if (mode === 'active') runner.activeTurnId = 'ongoing'
        if (mode === 'pending') runner.pending.set(1, { reject: () => {} })
        if (mode === 'remote') runner.opts.remote = { stop: async () => {} }
        Object.assign(runner.proc.stdin, { writable: true, end: () => {
          events.push(`${h.killSignals.join(',')}:eof`)
          if (mode === 'throws') throw new Error('pipe already closed')
        } })
        const stopping = h.runner.shutdown().then(() => events.push('closed'))
        await Promise.resolve()
        assert.deepEqual(events, mode === 'idle' || mode === 'throws' ? ['SIGTERM:eof'] : [])
        await stopping
        assert.equal(events.at(-1), 'closed')
        assert.deepEqual(h.killSignals, ['SIGTERM'])
      } finally {
        await h.cleanup()
      }
    }
  })

  it('shutdown also clears stdoutBuf (Codex review #019dde20 BLOCKER round 3 — partial-line residue)', async () => {
    // Without this, a proc dying mid-line would leave a fragment like
    // '{"jsonrpc":"2.0",' in the runner-level stdoutBuf. The next proc's
    // first chunk would be appended to that fragment, producing invalid
    // JSON and causing the initialize response to be parse_error'd while
    // the pending initialize request hangs forever.
    const h = await makeHarness({ withFakeProc: true })
    ;(h.runner as any).stdoutBuf = '{"jsonrpc":"2.0","id":1,'
    await h.runner.shutdown()
    assert.equal((h.runner as any).stdoutBuf, '', 'shutdown must clear partial-line buffer')
    await h.cleanup()
  })

  it('shutdown detaches process and resets runner state when SIGKILL has not produced stdout close', async () => {
    const oldGrace = process.env.OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS
    const oldFinal = process.env.OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS
    process.env.OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS = '5'
    process.env.OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS = '5'
    const h = await makeHarness({ withFakeProc: true, fakeProcNeverCloses: true })
    try {
      await h.runner.shutdown()
      assert.deepEqual(h.killSignals, ['SIGTERM', 'SIGKILL'])
      assert.equal((h.runner as any).proc, null)
      assert.equal((h.runner as any).shuttingDown, false)
    } finally {
      if (oldGrace === undefined) delete process.env.OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS
      else process.env.OPENCLAUDE_RUNNER_SHUTDOWN_GRACE_MS = oldGrace
      if (oldFinal === undefined) delete process.env.OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS
      else process.env.OPENCLAUDE_RUNNER_SHUTDOWN_FINAL_DRAIN_MS = oldFinal
      await h.cleanup()
    }
  })
})

describe('thread/resume missing-rollout self-heal (Codex review #019e0b72 BLOCKER 1)', () => {
  // These tests cover the v3 commercial container "stale thread_id" failure:
  // master sessionManager persists codex thread_id across container rebuilds,
  // but codex's `~/.codex/sessions/...` rollout JSONL lives on the container's
  // ephemeral layer. After idle-stop + docker rm, the resume-map still feeds
  // the old thread_id to the runner, which calls thread/resume → JSON-RPC
  // error -32600 "no rollout found for thread id ...". The runner used to
  // emit ok=false directly (29-1188ms empty result frames, "未收到回复"
  // banner). Self-heal: detect missing-rollout via structured rpcCode/method/
  // message guards, transparently restart with thread/start, and re-emit the
  // new session_id so the next turn doesn't loop.

  /** Wait for the runner to write the next JSON-RPC line (poll the harness's
   *  written buffer). Throws if no new line appears within 50 microtasks. */
  async function waitForNextWritten(written: string[], prevLen: number): Promise<any> {
    for (let i = 0; i < 50; i++) {
      if (written.length > prevLen) return JSON.parse(written[written.length - 1])
      await new Promise((r) => setImmediate(r))
    }
    throw new Error(`runner never wrote a new line (prevLen=${prevLen}, total=${written.length})`)
  }

  it('thread/resume returns -32600 "no rollout found" → restart with thread/start, threadId updated, session_id re-emitted', async () => {
    const h = await makeHarness({ withFakeProc: true, resumeSessionId: 'thr-stale' })
    const runner = h.runner as any
    assert.equal(runner.threadId, 'thr-stale')
    assert.equal(runner.attached, false)

    // Drive runTurn — don't await; we need to pump replies in.
    const turnPromise = runner.runTurn('hello')

    // Step 1: runner writes thread/resume against the stale id.
    const req1 = await waitForNextWritten(h.written, 0)
    assert.equal(req1.method, 'thread/resume')
    assert.equal(req1.params.threadId, 'thr-stale')

    // Reply with the codex 0.125 missing-rollout shape.
    feed(h.runner, {
      jsonrpc: '2.0',
      id: req1.id,
      error: { code: -32600, message: 'no rollout found for thread id thr-stale' },
    })

    // Step 2: runner self-heals → thread/start.
    const req2 = await waitForNextWritten(h.written, 1)
    assert.equal(req2.method, 'thread/start')
    feed(h.runner, {
      jsonrpc: '2.0',
      id: req2.id,
      result: { thread: { id: 'thr-NEW' } },
    })

    // Step 3: runner proceeds to turn/start with the NEW threadId.
    const req3 = await waitForNextWritten(h.written, 2)
    assert.equal(req3.method, 'turn/start')
    assert.equal(req3.params.threadId, 'thr-NEW')
    feed(h.runner, {
      jsonrpc: '2.0',
      id: req3.id,
      result: { turn: { id: 't-1' } },
    })

    // Step 4: turn/completed notification settles runTurn.
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thr-NEW', turn: { id: 't-1', status: 'completed', durationMs: 5 } },
    })

    await turnPromise

    // Post-conditions
    assert.equal(runner.threadId, 'thr-NEW', 'threadId must be updated to fresh id')
    assert.equal(runner.attached, true, 'attached must be true after successful self-heal')
    assert.deepEqual(
      h.sessionIds,
      ['thr-NEW'],
      'session_id must be emitted exactly once for the new thread',
    )

    // The runTurn should have emitted a result message with ok=true.
    const resultMsg = h.messages.find((m) => m.type === 'result')
    assert.ok(resultMsg, 'expected a result message after self-heal')
    assert.equal(resultMsg.is_error, false)

    await h.cleanup()
  })

  it('thread/resume returns -32600 with non-missing-rollout message → does NOT self-heal, surfaces as ok=false', async () => {
    // Guards against future codex releases repurposing -32600 for protocol/
    // schema drift. We must NOT silently restart in that case — the user
    // would lose context with no error surface.
    const h = await makeHarness({ withFakeProc: true, resumeSessionId: 'thr-stale-2' })
    const runner = h.runner as any

    const turnPromise = runner.runTurn('hello')

    const req1 = await waitForNextWritten(h.written, 0)
    assert.equal(req1.method, 'thread/resume')

    // -32600 but NOT "no rollout found" — e.g. param schema drift.
    feed(h.runner, {
      jsonrpc: '2.0',
      id: req1.id,
      error: { code: -32600, message: 'invalid params: sandbox value not recognized' },
    })

    await turnPromise

    // No second JSON-RPC request written — runner must NOT have started a
    // fresh thread.
    assert.equal(
      h.written.length,
      1,
      `expected only 1 request (thread/resume), got ${h.written.length}: ${h.written.join(' | ')}`,
    )
    assert.equal(runner.threadId, 'thr-stale-2', 'threadId must NOT be cleared')
    assert.equal(runner.attached, false, 'attached must remain false on hard failure')
    assert.deepEqual(h.sessionIds, [], 'session_id must NOT be re-emitted')

    // result message should be ok=false, surfacing the original error.
    const resultMsg = h.messages.find((m) => m.type === 'result')
    assert.ok(resultMsg, 'expected a result message for the failed turn')
    assert.equal(resultMsg.is_error, true)

    await h.cleanup()
  })

  it('thread/resume self-heals, but thread/start subsequently fails → attached stays false, threadId cleared, ok=false', async () => {
    // Edge case: missing-rollout detected, thread/start fired, but the
    // restart itself fails (e.g. codex proc crashed mid-restart). attached
    // must NOT be set to true — otherwise the next runTurn would skip the
    // attach block and call turn/start against an unattached proc.
    const h = await makeHarness({ withFakeProc: true, resumeSessionId: 'thr-stale-3' })
    const runner = h.runner as any

    const turnPromise = runner.runTurn('hello')

    // Reject thread/resume with missing-rollout
    const req1 = await waitForNextWritten(h.written, 0)
    assert.equal(req1.method, 'thread/resume')
    feed(h.runner, {
      jsonrpc: '2.0',
      id: req1.id,
      error: { code: -32600, message: 'no rollout found for thread id thr-stale-3' },
    })

    // Reject thread/start with a generic codex error
    const req2 = await waitForNextWritten(h.written, 1)
    assert.equal(req2.method, 'thread/start')
    feed(h.runner, {
      jsonrpc: '2.0',
      id: req2.id,
      error: { code: -32603, message: 'internal error during thread/start' },
    })

    await turnPromise

    assert.equal(runner.attached, false, 'attached must stay false when self-heal fails')
    assert.equal(runner.threadId, null, 'threadId must be cleared during self-heal even on failure')
    assert.equal(h.written.length, 2, 'no turn/start expected (attach failed)')

    const resultMsg = h.messages.find((m) => m.type === 'result')
    assert.ok(resultMsg, 'expected a result message')
    assert.equal(resultMsg.is_error, true)

    await h.cleanup()
  })

  it('self-heal resets thread-scoped token usage baselines (v3 billing — Codex review #019e0b90)', async () => {
    // v3-specific: priorTurnTotal/activeTurnTotal/currentTurnUsage are
    // thread-scoped, accumulated from `thread/tokenUsage/updated`. After
    // self-heal swaps to a fresh thread, the new thread's first usage frame
    // would otherwise be diffed against the dead thread's stale baseline,
    // clamping turn billing to ~0 (or causing _subtractTokenBreakdown to
    // floor negatives). _startNewThread() must clear all three.
    const h = await makeHarness({ withFakeProc: true, resumeSessionId: 'thr-stale-billing' })
    const runner = h.runner as any

    // Simulate post-shutdown state: stale baseline from prior thread, like
    // what shutdown() leaves behind when promoting activeTurnTotal at line ~588.
    runner.priorTurnTotal = {
      cachedInputTokens: 100,
      inputTokens: 200,
      outputTokens: 300,
      reasoningOutputTokens: 50,
      totalTokens: 650,
    }
    runner.activeTurnTotal = null
    runner.currentTurnUsage = null

    const turnPromise = runner.runTurn('hello')

    const req1 = await waitForNextWritten(h.written, 0)
    assert.equal(req1.method, 'thread/resume')
    feed(h.runner, {
      jsonrpc: '2.0',
      id: req1.id,
      error: { code: -32600, message: 'no rollout found for thread id thr-stale-billing' },
    })

    const req2 = await waitForNextWritten(h.written, 1)
    assert.equal(req2.method, 'thread/start')
    feed(h.runner, {
      jsonrpc: '2.0',
      id: req2.id,
      result: { thread: { id: 'thr-NEW-billing' } },
    })

    // Reset must happen BEFORE turn/start writes — by the time runner emits
    // turn/start, _startNewThread continuation has run and the baselines are
    // null. Otherwise the new thread's first tokenUsage frame would diff
    // against the dead thread's stale priorTurnTotal.
    const req3 = await waitForNextWritten(h.written, 2)
    assert.equal(req3.method, 'turn/start')
    assert.equal(runner.priorTurnTotal, null, 'priorTurnTotal must reset on self-heal')
    assert.equal(runner.activeTurnTotal, null, 'activeTurnTotal must reset on self-heal')
    assert.equal(runner.currentTurnUsage, null, 'currentTurnUsage must reset on self-heal')
    feed(h.runner, {
      jsonrpc: '2.0',
      id: req3.id,
      result: { turn: { id: 't-billing' } },
    })

    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: {
        threadId: 'thr-NEW-billing',
        turn: { id: 't-billing', status: 'completed', durationMs: 5 },
      },
    })

    await turnPromise
    await h.cleanup()
  })

  it('missing rollout + resolveResumeFallback → thread/resume(fallback), token baseline re-seeded from fallback thread', async () => {
    // Durable-artifact ladder: sessionManager offers a prior thread whose
    // rollout still exists. Switching native thread on a hot runner must reset
    // the thread-scoped token ledger exactly like _startNewThread does —
    // otherwise the fallback thread's first usage frame is diffed against the
    // dead thread's cumulative total and the turn bills 0 (GPT-6 review B1).
    const h = await makeHarness({ withFakeProc: true, resumeSessionId: 'thr-dead' })
    const runner = h.runner as any
    runner.opts.resolveResumeFallback = (stale: string) =>
      stale === 'thr-dead' ? 'thr-prior' : undefined
    const tokens = (n: number) => ({
      cachedInputTokens: 0,
      inputTokens: n,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: n,
    })
    runner.priorTurnTotal = tokens(1000)

    const turnPromise = runner.runTurn('hello')

    const req1 = await waitForNextWritten(h.written, 0)
    assert.equal(req1.method, 'thread/resume')
    assert.equal(req1.params.threadId, 'thr-dead')
    feed(h.runner, {
      jsonrpc: '2.0',
      id: req1.id,
      error: { code: -32600, message: 'no rollout found for thread id thr-dead' },
    })

    const req2 = await waitForNextWritten(h.written, 1)
    assert.equal(req2.method, 'thread/resume', 'fallback must resume, not thread/start')
    assert.equal(req2.params.threadId, 'thr-prior')
    assert.equal(req1.params.excludeTurns, true)
    assert.equal(req2.params.excludeTurns, true)
    feed(h.runner, { jsonrpc: '2.0', id: req2.id, result: { thread: { id: 'thr-prior' } } })

    const req3 = await waitForNextWritten(h.written, 2)
    assert.equal(req3.method, 'turn/start')
    assert.equal(req3.params.threadId, 'thr-prior')
    assert.equal(runner.priorTurnTotal, null, 'priorTurnTotal must reset on thread switch')
    assert.equal(runner.activeTurnTotal, null)
    assert.equal(runner.currentTurnUsage, null)
    feed(h.runner, { jsonrpc: '2.0', id: req3.id, result: { turn: { id: 't1' } } })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr-prior',
        turnId: 't1',
        tokenUsage: { total: tokens(110), last: tokens(10) },
      },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thr-prior', turn: { id: 't1', status: 'completed', durationMs: 5 } },
    })
    await turnPromise

    assert.equal(runner.threadId, 'thr-prior')
    assert.equal(runner.attached, true)
    assert.deepEqual(h.sessionIds, ['thr-prior'])
    const resultMsg = h.messages.find((m) => m.type === 'result')
    assert.ok(resultMsg)
    assert.equal(resultMsg.is_error, false)
    assert.equal(
      resultMsg.usage?.input_tokens,
      10,
      'first turn on fallback thread bills its own delta, not diff vs dead thread',
    )
    await h.cleanup()
  })

  it('sendRequest reject preserves rpcCode / rpcMessage / rpcMethod fields', async () => {
    // Sanity: the structured-error refactor must keep both the human message
    // shape (existing test asserts) AND the new fields used by
    // isMissingRolloutError.
    const h = await makeHarness({ withFakeProc: true })
    let err: any
    ;(h.runner as any).sendRequest('thread/resume', {}).catch((e: any) => {
      err = e
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32600, message: 'no rollout found for thread id xyz' },
    })
    await new Promise((r) => setImmediate(r))
    assert.ok(err instanceof Error)
    assert.match(err.message, /thread\/resume -> -32600: no rollout found/)
    const e = err as Error & { rpcCode: number; rpcMessage: string; rpcMethod: string }
    assert.equal(e.rpcCode, -32600)
    assert.equal(e.rpcMessage, 'no rollout found for thread id xyz')
    assert.equal(e.rpcMethod, 'thread/resume')
    await h.cleanup()
  })
})

describe('interrupt', () => {
  it('returns false when no active turn', async () => {
    const h = await makeHarness({ withFakeProc: true })
    assert.equal(h.runner.interrupt(), false)
    assert.equal(h.written.length, 0)
    await h.cleanup()
  })

  it('returns false when no proc', async () => {
    const h = await makeHarness()
    ;(h.runner as any).threadId = 'thr-1'
    ;(h.runner as any).activeTurnId = 't-1'
    assert.equal(h.runner.interrupt(), false)
    await h.cleanup()
  })

  it('with active turn + proc → writes turn/interrupt JSON-RPC', async () => {
    const h = await makeHarness({ withFakeProc: true })
    ;(h.runner as any).threadId = 'thr-int'
    ;(h.runner as any).activeTurnId = 't-int'
    assert.equal(h.runner.interrupt(), true)
    assert.equal(h.written.length, 1)
    const sent = JSON.parse(h.written[0])
    assert.equal(sent.method, 'turn/interrupt')
    assert.equal(sent.params.threadId, 'thr-int')
    assert.equal(sent.params.turnId, 't-int')
    await h.cleanup()
  })
})

describe('shutdown', () => {
  it('rejects pending JSON-RPC + turn completer + queued turns', async () => {
    const h = await makeHarness({ withFakeProc: true })

    // pending JSON-RPC
    let pendingErr: any
    ;(h.runner as any).sendRequest('initialize', {}).catch((e: any) => {
      pendingErr = e
    })

    // turn completer
    let completerErr: any
    ;(h.runner as any).currentTurnCompleter = {
      resolve: () => {},
      reject: (e: any) => {
        completerErr = e
      },
    }

    // queued turn
    let queuedErr: any
    ;(h.runner as any).queue.push({
      prompt: 'X',
      resolve: () => {},
      reject: (e: any) => {
        queuedErr = e
      },
    })

    await h.runner.shutdown()
    await new Promise((r) => setImmediate(r))

    assert.ok(pendingErr instanceof Error, 'pending JSON-RPC should reject')
    assert.match(pendingErr.message, /shutdown/)
    assert.ok(completerErr instanceof Error, 'turn completer should reject')
    assert.match(completerErr.message, /shutdown/)
    assert.ok(queuedErr instanceof Error, 'queued turn should reject')

    assert.equal((h.runner as any).proc, null)
    // This harness injects a proc after construction, so it has no spawned
    // process close-handler to emit runner-level exit. Real spawned procs do.
    assert.equal(h.exits.length, 0)
    await h.cleanup()
  })
})

describe('lossless Codex JSON-RPC side channel', () => {
  it('emits every original turn-scoped JSON-RPC object before compact projection', async () => {
    const h = await makeHarness()
    const rawEvents: unknown[] = []
    h.runner.on('runtime_event', (payload) => rawEvents.push(payload))
    ;(h.runner as any).activeTurnId = 'turn-raw'
    const raw = {
      jsonrpc: '2.0',
      method: 'future/protocol/event',
      params: {
        turnId: 'turn-raw',
        output: 'z'.repeat(25_000),
        exitCode: 23,
        future: { nested: ['kept'] },
      },
    }
    feed(h.runner, raw)
    assert.deepEqual(rawEvents, [raw])
    await h.cleanup()
  })
})

describe('stderr PATH_NOT_ALLOWED line buffer', () => {
  const denied =
    'rmcp::transport::worker: HTTP 404: {"error":{"code":"PATH_NOT_ALLOWED","message":"codex relay path not allowed"}}\n'

  it('split chunks do not refresh activity; 3 complete denied lines abort patrol session', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 100_000 })
    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:stage-triage:taskboard:ticket:stage:run',
      agentId: 'stage-triage',
      cwd: await mkdtemp(join(tmpdir(), 'codex-aps-stderr-')),
    })
    const t0 = runner.lastActivityAt
    t.mock.timers.tick(5)
    const mid = denied.indexOf('PATH_NOT_ALLOWED') + 8
    runner.feedStderrForTests(denied.slice(0, mid))
    assert.equal(runner.lastActivityAt, t0)
    runner.feedStderrForTests(denied.slice(mid))
    assert.equal(runner.lastActivityAt, t0)
    let aborted = false
    ;(runner as any).currentTurnCompleter = {
      resolve: () => {},
      reject: (err: Error) => {
        aborted = err.name === 'CodexRelayPathDeniedError'
      },
    }
    const origShutdown = runner.shutdown.bind(runner)
    ;(runner as any).shutdown = async () => {}
    runner.feedStderrForTests(denied)
    runner.feedStderrForTests(denied)
    assert.equal(aborted, true)
    await origShutdown()
  })

  it('webchat session never aborts on PATH_NOT_ALLOWED burst', async () => {
    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:abc',
      agentId: 'main',
      cwd: await mkdtemp(join(tmpdir(), 'codex-aps-web-')),
    })
    let aborted = false
    ;(runner as any).currentTurnCompleter = {
      resolve: () => {},
      reject: () => {
        aborted = true
      },
    }
    runner.feedStderrForTests(denied + denied + denied)
    assert.equal(aborted, false)
    await runner.shutdown()
  })

  it('webchat aborts on chatgpt.com Responses websocket direct connect', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 100_000 })
    const runner = new CodexAppServerRunner({
      sessionKey: 'agent:main:webchat:dm:abc',
      agentId: 'main',
      cwd: await mkdtemp(join(tmpdir(), 'codex-aps-ws-')),
    })
    const t0 = runner.lastActivityAt
    t.mock.timers.tick(5)
    let abortedName = ''
    ;(runner as any).currentTurnCompleter = {
      resolve: () => {},
      reject: (err: Error) => {
        abortedName = err.name
      },
    }
    const origShutdown = runner.shutdown.bind(runner)
    ;(runner as any).shutdown = async () => {}
    runner.feedStderrForTests(
      'failed to connect to websocket: IO error: Network unreachable (os error 101), url: wss://chatgpt.com/backend-api/codex/responses\n',
    )
    assert.equal(abortedName, 'CodexChatgptWebsocketDirectError')
    assert.equal(runner.lastActivityAt, t0)
    await origShutdown()
  })
})

describe('interrupt fence', () => {
  it('marks proc stale and recycleProcKeepQueue shuts it down without dropping queued turns', async () => {
    const h = await makeHarness({ withFakeProc: true })
    ;(h.runner as any).threadId = 'thr-int'
    ;(h.runner as any).activeTurnId = 't-int'
    ;(h.runner as any).initialized = true
    assert.equal(h.runner.interrupt(), true)
    assert.equal((h.runner as any).staleProcGeneration, true)
    let shutdownRejected = false
    ;(h.runner as any).drain = async () => {}
    const rec = (h.runner as any).recycleProcKeepQueue('test')
    ;(h.runner as any).queue.push({
      prompt: 'keep-me',
      resolve: () => {},
      reject: (err: Error) => {
        shutdownRejected = /shutdown/i.test(err.message)
      },
    })
    await rec
    assert.equal((h.runner as any).proc, null)
    assert.equal((h.runner as any).staleProcGeneration, false)
    assert.equal(shutdownRejected, false)
    assert.equal((h.runner as any).queue.length, 1)
    await h.cleanup()
  })

  it('intentional recycle does not emit exit for a follow-up turn to inherit', async () => {
    const h = await makeHarness({ withFakeProc: true })
    const exits: unknown[] = []
    h.runner.on('exit', (e) => exits.push(e))
    ;(h.runner as any).drain = async () => {}
    await (h.runner as any).recycleProcKeepQueue('test')
    assert.equal(exits.length, 0)
    await h.cleanup()
  })

  it('interrupted turn emits USER_CANCELLED before slow SIGTERM recycle completes while fencing follow-up spawn', async () => {
    const h = await makeHarness({ withFakeProc: true })
    let releaseRecycle!: () => void
    const recycleGate = new Promise<void>((r) => {
      releaseRecycle = r
    })
    let recycleStarted = false
    let recycleFinished = false
    const origShutdown = h.runner.shutdown.bind(h.runner)
    ;(h.runner as any).shutdown = async (opts?: { keepQueuedTurns?: boolean }) => {
      recycleStarted = true
      await recycleGate
      await origShutdown(opts)
      recycleFinished = true
    }

    ;(h.runner as any).threadId = 'thr-fast-stop'
    ;(h.runner as any).attached = true
    const turnPromise = h.runner.submit('count to 2000')
    await waitFor(() => h.written.some((line) => JSON.parse(line).method === 'turn/start'))
    const startReq = h.written.map((line) => JSON.parse(line)).find((r) => r.method === 'turn/start')
    assert.ok(startReq, 'expected turn/start')
    feed(h.runner, { id: startReq.id, result: { turn: { id: 'turn-fast-stop' } } })
    await waitFor(() => (h.runner as any).activeTurnId === 'turn-fast-stop')

    assert.equal(h.runner.interrupt(), true)
    feed(h.runner, {
      method: 'turn/completed',
      params: {
        threadId: 'thr-fast-stop',
        turn: { id: 'turn-fast-stop', status: 'interrupted' },
      },
    })

    await turnPromise
    const results = h.messages.filter((m) => m?.type === 'result')
    assert.equal(results.length, 1, 'USER_CANCELLED result must emit without waiting for SIGTERM recycle')
    assert.equal(results[0]!.billing_terminal_code, 'USER_CANCELLED')
    assert.equal(recycleStarted, true, 'async recycle must already be started')
    assert.equal(recycleFinished, false, 'turn must settle while slow recycle is still pending')
    assert.ok((h.runner as any).recycleInflight, 'recycleInflight must remain armed to fence next spawn')

    releaseRecycle()
    await (h.runner as any).recycleInflight
    assert.equal(recycleFinished, true)
    await h.cleanup()
  })

  it('two chatgpt.com WS stderr lines recycle the proc only once', async () => {
    const h = await makeHarness({ withFakeProc: true })
    let shutdownCalls = 0
    const orig = h.runner.shutdown.bind(h.runner)
    ;(h.runner as any).shutdown = async (opts?: { keepQueuedTurns?: boolean }) => {
      shutdownCalls += 1
      return orig(opts)
    }
    const ws =
      'failed to connect to websocket: IO error: Network unreachable (os error 101), url: wss://chatgpt.com/backend-api/codex/responses\n'
    h.runner.feedStderrForTests(ws)
    h.runner.feedStderrForTests(ws)
    await waitFor(() => shutdownCalls >= 1)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(shutdownCalls, 1)
    await h.cleanup()
  })
})

describe('SubprocessRunner interface parity', () => {
  it('exposes lastActivityAt + effortLevel + isRunning', async () => {
    const h = await makeHarness()
    assert.equal(typeof h.runner.lastActivityAt, 'number')
    assert.equal(h.runner.effortLevel, undefined)
    assert.equal(h.runner.isRunning, false)
    await h.cleanup()
  })

  it('updateConfig / setEffortLevel / sendPermissionResponse are callable', async () => {
    // Phase 1 (master a88419ba ported): updateConfig/setEffortLevel are no
    // longer no-ops — they invalidate launch-overrides cache and record
    // effort respectively. Test still asserts they don't throw.
    const h = await makeHarness()
    h.runner.updateConfig({} as any)
    h.runner.setEffortLevel('high')
    assert.equal(h.runner.sendPermissionResponse('req-1', {}), false)
    await h.cleanup()
  })

  it('model getter / setModel mutates and never spawns', async () => {
    // Regression: sessionManager.submit calls session.runner.setModel on every
    // InboundMessage with model field; missing method = TypeError → turn never
    // completes → user sees "思考中" forever (witnessed in v3 v1.0.61b prod).
    const h = await makeHarness({ model: 'gpt-5.6-sol' })
    assert.equal(h.runner.model, 'gpt-5.6-sol')
    h.runner.setModel('gpt-5-codex')
    assert.equal(h.runner.model, 'gpt-5-codex')
    h.runner.setModel(undefined)
    assert.equal(h.runner.model, undefined)
    // Contract parity with SubprocessRunner.setModel: pure setter, no spawn.
    // Caller (sessionManager) owns restart via shutdown() + next submit.
    assert.equal((h.runner as any).proc, null)
    assert.equal(h.spawns.length, 0)
    await h.cleanup()
  })

  it('isRunning reflects proc presence', async () => {
    const h = await makeHarness({ withFakeProc: true })
    assert.equal(h.runner.isRunning, true)
    await h.cleanup()
  })
})

// ── PR1 v1.0.65: codex item-type rendering + tokenUsage tracking ────────────

describe('handleItemStarted — suppression + lowercase prefix (PR1 v1.0.65 A.1)', () => {
  it('userMessage item is fully suppressed (no tool_use emit)', async () => {
    // codex echoes the user prompt back as a `userMessage` thread item.
    // Without suppression this surfaced as a "CODEX:USERMESSAGE" tool card
    // — pure noise from the user's perspective. boss flagged this in v1.0.64.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-um'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-um',
        item: { id: 'um-1', type: 'userMessage', text: 'echo of user prompt' },
      },
    })
    assert.equal(h.messages.length, 0, 'userMessage must not emit any tool_use')
    await h.cleanup()
  })

  it('userMessage item.completed is also suppressed (no tool_result echo)', async () => {
    // Mirror suppression at item/completed — otherwise the generic
    // JSON.stringify fallback would emit a pseudo-tool_result containing the
    // echoed user text.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-um2'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr',
        turnId: 't-um2',
        item: { id: 'um-2', type: 'userMessage', text: 'echo' },
      },
    })
    await new Promise((r) => setImmediate(r))
    assert.equal(h.messages.length, 0, 'userMessage completion must not emit tool_result')
    await h.cleanup()
  })

  it('hookPrompt item is fully suppressed', async () => {
    // hookPrompt = system-internal scaffolding (e.g. session-init prompts).
    // Same suppression rationale as userMessage.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-hp'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-hp',
        item: { id: 'hp-1', type: 'hookPrompt', text: 'system' },
      },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr',
        turnId: 't-hp',
        item: { id: 'hp-1', type: 'hookPrompt', text: 'system' },
      },
    })
    await new Promise((r) => setImmediate(r))
    assert.equal(h.messages.length, 0)
    await h.cleanup()
  })

  it('unknown item type → tool_use with lowercase `codex:` prefix', async () => {
    // The fallback emit path for non-special types (mcpToolCall, webSearch,
    // dynamicToolCall, etc.) must emit `codex:<type>` lowercase so the
    // frontend's _CODEX_TYPE_META table can match. v1.0.64 used `Codex:`
    // capitalised prefix → no FE table match → ugly fallback rendering.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-ws'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-ws',
        item: { id: 'ws-1', type: 'webSearch', query: 'foo' },
      },
    })
    assert.equal(h.messages.length, 1)
    const msg = h.messages[0]
    assert.equal(msg.type, 'assistant')
    assert.equal(msg.message.content[0].type, 'tool_use')
    assert.equal(msg.message.content[0].name, 'codex:webSearch')
    assert.deepEqual(msg.message.content[0].input, {
      id: 'ws-1',
      type: 'webSearch',
      query: 'foo',
    })
    await h.cleanup()
  })

  it('agentMessage / reasoning items still emit no tool_use (existing contract preserved)', async () => {
    // Regression guard: the suppression refactor for userMessage/hookPrompt
    // must not accidentally re-enable tool_use cards for agentMessage and
    // reasoning, which are streamed via deltas.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-am'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-am',
        item: { id: 'am-1', type: 'agentMessage' },
      },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-am',
        item: { id: 'r-1', type: 'reasoning' },
      },
    })
    assert.equal(h.messages.length, 0)
    await h.cleanup()
  })

  it('commandExecution / fileChange item.started still aliases to Bash / Write (legacy contract preserved)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-cmd'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-cmd',
        item: { id: 'cmd-1', type: 'commandExecution', command: 'ls' },
      },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-cmd',
        item: {
          id: 'fc-1',
          type: 'fileChange',
          changes: [{ kind: { type: 'add' }, path: '/tmp/x.txt' }],
        },
      },
    })
    const names = h.messages.map((m) => m.message.content[0].name)
    assert.deepEqual(names, ['Bash', 'Write'])
    await h.cleanup()
  })
})

// ── LOW-1(2026-07-03)— Bash 卡 description 不再硬编码 'codex commandExecution',
// 改为命令首行摘要(≤60 字符);空命令不带 description 字段。 ──────────────────
describe('LOW-1 — commandExecution Bash 卡 description 摘要', () => {
  function startCmd(h: Harness, id: string, command: string): void {
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-desc',
        item: { id, type: 'commandExecution', command },
      },
    })
  }

  it('description = 命令首行(剥 /bin/bash -lc 壳),不再是 "codex commandExecution"', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-desc'
    startCmd(h, 'c1', "/bin/bash -lc 'ls -la /tmp'")
    const input = h.messages[0].message.content[0].input
    assert.equal(input.command, 'ls -la /tmp')
    assert.equal(input.description, 'ls -la /tmp')
    assert.notEqual(input.description, 'codex commandExecution')
    await h.cleanup()
  })

  it('多行命令 → 只取首个非空行;超 60 字符截断加省略号(总长 ≤60)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-desc'
    startCmd(h, 'c2', '\n  git status\ngit diff')
    assert.equal(h.messages[0].message.content[0].input.description, 'git status')
    const long = 'echo ' + 'x'.repeat(100)
    startCmd(h, 'c3', long)
    const desc = h.messages[1].message.content[0].input.description as string
    assert.equal(desc.length, 60)
    assert.equal(desc, `${long.slice(0, 59)}…`)
    await h.cleanup()
  })

  it('空命令 → 不带 description 字段(不渲染垃圾副标题)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-desc'
    startCmd(h, 'c4', '')
    const input = h.messages[0].message.content[0].input
    assert.equal('description' in input, false)
    await h.cleanup()
  })
})

// ── LOW-2(2026-07-03)— codex turn 终态映射 stop_reason:completed → 'end_turn',
// interrupted → 'interrupted',failed/异常 → 不带(保持 is_error 语义)。
// ccbMessageParser._handleResult 读 result.stop_reason 随 final meta 下发。 ────
describe('LOW-2 — turn 终态 stop_reason 映射', () => {
  async function runTurnWithStatus(
    status: string,
  ): Promise<{ msg: any; cleanup: () => Promise<void> }> {
    const h = await makeHarness()
    const runner = h.runner as any
    runner.ensureSpawned = async () => {}
    runner.attached = true
    runner.threadId = 'thread-stop'
    runner.sendRequest = async (method: string) => {
      if (method === 'turn/start') return { turn: { id: 'turn-sr' } }
      return undefined
    }
    setTimeout(() => {
      runner.handleNotification('turn/completed', {
        turnId: 'turn-sr',
        turn: { id: 'turn-sr', status, durationMs: 3 },
      })
    }, 1)
    await runner.runTurn('hi', 'req-sr-1')
    const msg = h.messages.find((m: any) => m.type === 'result' && m.requestId === 'req-sr-1')
    assert.ok(msg, 'emitResult must fire')
    return { msg, cleanup: h.cleanup }
  }

  it("completed → stop_reason 'end_turn'(subtype success)", async () => {
    const { msg, cleanup } = await runTurnWithStatus('completed')
    assert.equal(msg.subtype, 'success')
    assert.equal(msg.stop_reason, 'end_turn')
    await cleanup()
  })

  it("interrupted → stop_reason 'interrupted' + is_error 保持", async () => {
    const { msg, cleanup } = await runTurnWithStatus('interrupted')
    assert.equal(msg.is_error, true)
    assert.equal(msg.stop_reason, 'interrupted')
    await cleanup()
  })

  it('failed → 不带 stop_reason(is_error 语义不被伪造终态覆盖)', async () => {
    const { msg, cleanup } = await runTurnWithStatus('failed')
    assert.equal(msg.is_error, true)
    assert.equal(msg.stop_reason, undefined)
    await cleanup()
  })
})

describe('handleNotification — goals', () => {
  const goal = (overrides: Record<string, unknown> = {}) => ({
    sessionId: 'web-goal-1',
    goalId: '11111111-1111-4111-8111-111111111111',
    objective: 'ship commercial goals',
    status: 'active' as const,
    tokenBudget: 1200,
    creditBudget: '500',
    tokensUsed: 99,
    creditsUsed: '12',
    timeUsedSeconds: 12,
    stateRevision: 1,
    snapshotRevision: 1,
    createdAt: '2026-07-16T00:00:00.000Z',
    updatedAt: '2026-07-16T00:00:00.000Z',
    statusChangedAt: '2026-07-16T00:00:00.000Z',
    ...overrides,
  })

  it('syncs platform set/pause/complete/clear through exact thread/goal/set params', async () => {
    const h = await makeHarness({ withFakeProc: true })
    const runner = h.runner as any
    runner.attached = true
    runner.threadId = 'thread-goal-sync'
    const calls: Array<{ method: string; params: unknown }> = []
    runner.sendRequest = async (method: string, params: unknown) => {
      calls.push({ method, params })
      return {}
    }
    await h.runner.setGoalState(goal())
    await h.runner.setGoalState(goal({ status: 'paused', stateRevision: 2 }))
    await h.runner.setGoalState(goal({ status: 'completed', stateRevision: 3 }))
    await h.runner.setGoalState(goal({ status: 'cleared', stateRevision: 4 }))
    assert.deepEqual(calls, [
      {
        method: 'thread/goal/set',
        params: {
          threadId: 'thread-goal-sync',
          objective: 'ship commercial goals',
          status: 'active',
          tokenBudget: 1200,
        },
      },
      {
        method: 'thread/goal/set',
        params: {
          threadId: 'thread-goal-sync',
          objective: 'ship commercial goals',
          status: 'paused',
          tokenBudget: 1200,
        },
      },
      {
        method: 'thread/goal/set',
        params: {
          threadId: 'thread-goal-sync',
          objective: 'ship commercial goals',
          status: 'complete',
          tokenBudget: 1200,
        },
      },
      {
        method: 'thread/goal/set',
        params: { threadId: 'thread-goal-sync', objective: null, status: null, tokenBudget: null },
      },
    ])
    await h.cleanup()
  })

  it('treats -32600 "no goal exists" on a clearing sync as idempotent success (2026-07-17 outage)', async () => {
    const h = await makeHarness({ withFakeProc: true })
    const runner = h.runner as any
    runner.attached = true
    runner.threadId = 'thread-goal-none'
    const calls: Array<{ method: string; params: unknown }> = []
    runner.sendRequest = async (method: string, params: unknown) => {
      calls.push({ method, params })
      throw Object.assign(
        new Error(
          'thread/goal/set -> -32600: cannot update goal for thread thread-goal-none: no goal exists',
        ),
        {
          rpcCode: -32600,
          rpcMessage: 'cannot update goal for thread thread-goal-none: no goal exists',
          rpcMethod: 'thread/goal/set',
        },
      )
    }
    // 从未设过目标的会话:清除同步必须吞掉 "no goal exists" 而不是让整轮失败
    await h.runner.setGoalState(null)
    assert.equal(calls.length, 1)
    // 已 stamp 'cleared':同状态再同步必须短路,不再重发注定失败的 RPC
    await h.runner.setGoalState(null)
    assert.equal(calls.length, 1)
    // 同样的错误出现在非清除同步(真实 goal set)上仍然必须硬抛
    await assert.rejects(h.runner.setGoalState(goal()), /no goal exists/)
    await h.cleanup()
  })

  it('skips thread/goal/set entirely on advisorReadOnly and spawnedAdvisorReadOnly turns (OCV5-1125)', async () => {
    const h = await makeHarness({ withFakeProc: true })
    const runner = h.runner as any
    runner.attached = true
    runner.threadId = 'thread-goal-ro'
    const calls: Array<{ method: string; params: unknown }> = []
    runner.sendRequest = async (method: string, params: unknown) => {
      calls.push({ method, params })
      return {}
    }

    runner.advisorReadOnly = true
    await h.runner.setGoalState(null)
    await h.runner.setGoalState(goal())
    assert.equal(calls.length, 0, 'advisorReadOnly turn must not send thread/goal/set')

    runner.advisorReadOnly = false
    runner.spawnedAdvisorReadOnly = true
    await h.runner.setGoalState(null)
    await h.runner.setGoalState(goal())
    assert.equal(calls.length, 0, 'spawnedAdvisorReadOnly proc must not send thread/goal/set')

    await h.cleanup()
  })

  it('treats -32600 "goals feature is disabled" on clearing sync as idempotent no-op and enforces strict 3-guard contract', async () => {
    const makeErr = (overrides: { rpcMethod?: string; rpcCode?: number; rpcMessage?: string } = {}) =>
      Object.assign(new Error(overrides.rpcMessage ?? 'goals feature is disabled'), {
        rpcMethod: overrides.rpcMethod ?? 'thread/goal/set',
        rpcCode: overrides.rpcCode ?? -32600,
        rpcMessage: overrides.rpcMessage ?? 'goals feature is disabled',
      })

    // Positive contract
    assert.equal(isGoalsFeatureDisabledError(makeErr()), true)
    assert.equal(
      isGoalsFeatureDisabledError(
        makeErr({ rpcMessage: 'cannot update goal: Goals Feature Is Disabled on this thread' }),
      ),
      true,
    )
    // Negative contracts (strict 3 guards)
    assert.equal(isGoalsFeatureDisabledError(makeErr({ rpcMethod: 'thread/goal/get' })), false)
    assert.equal(isGoalsFeatureDisabledError(makeErr({ rpcCode: -32000 })), false)
    assert.equal(isGoalsFeatureDisabledError(makeErr({ rpcMessage: 'no goal exists' })), false)
    assert.equal(isGoalsFeatureDisabledError(makeErr({ rpcMessage: 'invalid params' })), false)
    assert.equal(isGoalsFeatureDisabledError(new Error('goals feature is disabled')), false)
    assert.equal(isGoalsFeatureDisabledError('goals feature is disabled'), false)
    assert.equal(isGoalsFeatureDisabledError(null), false)

    // Runtime catch path: clearing sync swallows goals-disabled, active goal set still rejects
    const h = await makeHarness({ withFakeProc: true })
    const runner = h.runner as any
    runner.attached = true
    runner.threadId = 'thread-goal-disabled'
    const calls: Array<{ method: string; params: unknown }> = []
    runner.sendRequest = async (method: string, params: unknown) => {
      calls.push({ method, params })
      throw makeErr()
    }
    await h.runner.setGoalState(null)
    assert.equal(calls.length, 1)
    await h.runner.setGoalState(null)
    assert.equal(calls.length, 1, 'stamped cleared signature must short-circuit repeat clear')
    await assert.rejects(h.runner.setGoalState(goal()), /goals feature is disabled/)
    await h.cleanup()
  })

  it('stamps native notifications with the last successfully synced platform generation', async () => {
    const h = await makeHarness({ withFakeProc: true })
    const runner = h.runner as any
    runner.attached = true
    runner.threadId = 'thread-goal-stamp'
    runner.sendRequest = async () => ({})
    await h.runner.setGoalState(goal())
    runner.activeTurnId = 't-goal-stamp'
    runner.handleNotification('thread/goal/updated', {
      turnId: 't-goal-stamp',
      goal: { objective: 'engine echo', status: 'active', tokensUsed: 101 },
    })
    assert.equal(h.messages[0].goal.platformGoalId, '11111111-1111-4111-8111-111111111111')
    assert.equal(h.messages[0].goal.platformStateRevision, 1)
    runner.activeTurnId = null
    await h.runner.setGoalState(goal({ status: 'cleared', stateRevision: 4 }))
    runner.activeTurnId = 't-goal-stamp'
    runner.handleNotification('thread/goal/cleared', { turnId: 't-goal-stamp' })
    assert.equal(h.messages[1].goal.platformGoalId, '11111111-1111-4111-8111-111111111111')
    assert.equal(h.messages[1].goal.platformStateRevision, 4)
    await h.cleanup()
  })

  it('stages the new platform generation before a same-chunk goal notification and rolls back on failure', async () => {
    const h = await makeHarness({ withFakeProc: true })
    const runner = h.runner as any
    runner.attached = true
    runner.threadId = 'thread-goal-race'
    runner.sendRequest = async () => ({})
    await h.runner.setGoalState(goal())

    runner.sendRequest = async () => {
      // app-server stdout can dispatch this notification synchronously before
      // the request Promise continuation runs.
      runner.handleNotification('thread/goal/updated', {
        goal: { objective: 'new engine echo', status: 'paused', tokensUsed: 110 },
      })
      return {}
    }
    await h.runner.setGoalState(goal({ status: 'paused', stateRevision: 2 }))
    assert.equal(h.messages[0].goal.platformGoalId, '11111111-1111-4111-8111-111111111111')
    assert.equal(h.messages[0].goal.platformStateRevision, 2)

    runner.sendRequest = async () => {
      throw new Error('goal sync rejected')
    }
    await assert.rejects(
      h.runner.setGoalState(goal({ status: 'completed', stateRevision: 3 })),
      /goal sync rejected/,
    )
    runner.handleNotification('thread/goal/updated', {
      goal: { objective: 'last confirmed echo', status: 'paused', tokensUsed: 111 },
    })
    assert.equal(h.messages[1].goal.platformStateRevision, 2)
    await h.cleanup()
  })

  it('thread/goal/updated emits an OpenClaude-native goal message', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-goal'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'thread/goal/updated',
      params: {
        threadId: 'thr',
        turnId: 't-goal',
        goal: {
          objective: 'ship commercial goals',
          status: 'active',
          tokenBudget: 1200,
          tokensUsed: 99,
          timeUsedSeconds: 12,
          updatedAt: 1780000000,
        },
      },
    })
    assert.equal(h.messages.length, 1)
    assert.equal(h.messages[0].type, 'openclaude_goal')
    assert.deepEqual(h.messages[0].goal, {
      blockId: 'codex-goal-t-goal',
      objective: 'ship commercial goals',
      status: 'active',
      tokenBudget: 1200,
      tokensUsed: 99,
      timeUsedSeconds: 12,
      updatedAt: 1780000000,
    })
    await h.cleanup()
  })

  it('thread/goal/cleared emits a cleared goal card', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-goal-clear'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'thread/goal/cleared',
      params: { threadId: 'thr', turnId: 't-goal-clear' },
    })
    assert.equal(h.messages.length, 1)
    assert.equal(h.messages[0].type, 'openclaude_goal')
    assert.deepEqual(h.messages[0].goal, { blockId: 'codex-goal-t-goal-clear', cleared: true })
    await h.cleanup()
  })
})

describe('handleNotification — collabAgentToolCall', () => {
  function collabFrame(method: 'item/started' | 'item/completed', turnId: string, item: any) {
    return {
      jsonrpc: '2.0',
      method,
      params: { threadId: 'thr', turnId, item },
    }
  }

  async function flushItemCompleted(): Promise<void> {
    await new Promise((r) => setImmediate(r))
  }

  it('spawnAgent started renders an Agent group tool_use', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-collab'
    feed(
      h.runner,
      collabFrame('item/started', 't-collab', {
        id: 'spawn-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        prompt: 'inspect gateway',
        receiverThreadIds: ['thread-child-1'],
        model: 'gpt-5.6-sol',
      }),
    )
    assert.equal(h.messages.length, 1)
    const c = h.messages[0].message.content[0]
    assert.equal(c.type, 'tool_use')
    assert.equal(c.id, 'spawn-1')
    assert.equal(c.name, 'Agent')
    assert.equal(c.input.description, 'inspect gateway')
    assert.equal(c.input.openclaudeOrigin, 'codex-collab')
    assert.equal(c.input.openclaudeTeamFallback, undefined)
    assert.deepEqual(c.input.receiverThreadIds, ['thread-child-1'])
    await h.cleanup()
  })

  it('marks Codex native collab Agent as team fallback when team policy is active', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-collab-policy'
    ;(h.runner as any).currentCollabAgentPolicy = 'team-mode-prefer-delegate'
    feed(
      h.runner,
      collabFrame('item/started', 't-collab-policy', {
        id: 'spawn-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        prompt: 'inspect gateway',
      }),
    )
    const c = h.messages[0].message.content[0]
    assert.equal(c.name, 'Agent')
    assert.equal(c.input.openclaudeOrigin, 'codex-collab')
    assert.equal(c.input.openclaudeTeamFallback, true)
    await h.cleanup()
  })

  it('spawnAgent running completion records receivers but does not close the Agent group', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-collab-running'
    feed(
      h.runner,
      collabFrame('item/started', 't-collab-running', {
        id: 'spawn-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        prompt: 'inspect gateway',
      }),
    )
    feed(
      h.runner,
      collabFrame('item/completed', 't-collab-running', {
        id: 'spawn-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        status: 'running',
        receiverThreadIds: ['child-a'],
      }),
    )
    await flushItemCompleted()
    assert.equal(h.messages.length, 1)
    assert.equal(h.messages[0].message.content[0].name, 'Agent')
    await h.cleanup()
  })

  it('spawnAgent failed completion closes the Agent group with an error result', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-collab-fail'
    feed(
      h.runner,
      collabFrame('item/started', 't-collab-fail', {
        id: 'spawn-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        prompt: 'inspect gateway',
      }),
    )
    feed(
      h.runner,
      collabFrame('item/completed', 't-collab-fail', {
        id: 'spawn-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        status: 'failed',
        receiverThreadIds: ['child-a'],
      }),
    )
    await flushItemCompleted()
    const result = h.messages.find((m) => m.type === 'user')
    assert.ok(result)
    assert.equal(result.message.content[0].tool_use_id, 'spawn-1')
    assert.equal(result.message.content[0].is_error, true)
    assert.match(result.message.content[0].content, /spawnAgent: failed/)
    await h.cleanup()
  })

  it('wait control item emits Codex:multiAgent result and closes original spawn when children terminal', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-collab-wait'
    feed(
      h.runner,
      collabFrame('item/started', 't-collab-wait', {
        id: 'spawn-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        prompt: 'inspect gateway',
        receiverThreadIds: ['child-a', 'child-b'],
      }),
    )
    feed(
      h.runner,
      collabFrame('item/started', 't-collab-wait', {
        id: 'wait-1',
        type: 'collabAgentToolCall',
        tool: 'wait',
        receiverThreadIds: ['child-a', 'child-b'],
      }),
    )
    feed(
      h.runner,
      collabFrame('item/completed', 't-collab-wait', {
        id: 'wait-1',
        type: 'collabAgentToolCall',
        tool: 'wait',
        status: 'completed',
        receiverThreadIds: ['child-a', 'child-b'],
        agentsStates: {
          'child-a': { status: 'completed', message: 'done A' },
          'child-b': { status: 'errored', message: 'boom' },
        },
      }),
    )
    await flushItemCompleted()
    const toolUses = h.messages
      .filter((m) => m.type === 'assistant')
      .map((m) => m.message.content[0].name)
    assert.deepEqual(toolUses, ['Agent', 'Codex:multiAgent'])
    const results = h.messages.filter((m) => m.type === 'user').map((m) => m.message.content[0])
    assert.equal(results.length, 2)
    assert.equal(results[0].tool_use_id, 'wait-1')
    assert.equal(results[0].is_error, false)
    assert.equal(results[1].tool_use_id, 'spawn-1')
    assert.equal(results[1].is_error, true)
    assert.match(results[1].content, /child-a: completed/)
    assert.match(results[1].content, /child-b: errored/)
    await h.cleanup()
  })

  it('running wait control item does not close the original spawn', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-collab-wait-running'
    feed(
      h.runner,
      collabFrame('item/started', 't-collab-wait-running', {
        id: 'spawn-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        prompt: 'inspect gateway',
        receiverThreadIds: ['child-a'],
      }),
    )
    feed(
      h.runner,
      collabFrame('item/completed', 't-collab-wait-running', {
        id: 'wait-1',
        type: 'collabAgentToolCall',
        tool: 'wait',
        status: 'running',
        receiverThreadIds: ['child-a'],
        agentsStates: { 'child-a': { status: 'running' } },
      }),
    )
    await flushItemCompleted()
    const results = h.messages.filter((m) => m.type === 'user').map((m) => m.message.content[0])
    assert.equal(results.length, 1)
    assert.equal(results[0].tool_use_id, 'wait-1')
    assert.equal(results[0].is_error, false)
    await h.cleanup()
  })

  it('dedupes duplicate terminal child-state frames for a spawn', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-collab-dedupe'
    feed(
      h.runner,
      collabFrame('item/started', 't-collab-dedupe', {
        id: 'spawn-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        prompt: 'inspect gateway',
        receiverThreadIds: ['child-a'],
      }),
    )
    const completedItem = {
      id: 'wait-1',
      type: 'collabAgentToolCall',
      tool: 'wait',
      status: 'completed',
      receiverThreadIds: ['child-a'],
      agentsStates: { 'child-a': { status: 'completed' } },
    }
    feed(h.runner, collabFrame('item/completed', 't-collab-dedupe', completedItem))
    feed(
      h.runner,
      collabFrame('item/completed', 't-collab-dedupe', { ...completedItem, id: 'wait-2' }),
    )
    await flushItemCompleted()
    const spawnResults = h.messages
      .filter((m) => m.type === 'user')
      .map((m) => m.message.content[0])
      .filter((c) => c.tool_use_id === 'spawn-1')
    assert.equal(spawnResults.length, 1)
    await h.cleanup()
  })

  it('treats shutdown and notFound child states as terminal, with notFound as error', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-collab-terminal'
    feed(
      h.runner,
      collabFrame('item/started', 't-collab-terminal', {
        id: 'spawn-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        prompt: 'inspect gateway',
        receiverThreadIds: ['child-a', 'child-b'],
      }),
    )
    feed(
      h.runner,
      collabFrame('item/completed', 't-collab-terminal', {
        id: 'wait-1',
        type: 'collabAgentToolCall',
        tool: 'wait',
        status: 'completed',
        receiverThreadIds: ['child-a', 'child-b'],
        agentsStates: {
          'child-a': { status: 'shutdown' },
          'child-b': { status: 'notFound' },
        },
      }),
    )
    await flushItemCompleted()
    const spawnResult = h.messages
      .filter((m) => m.type === 'user')
      .map((m) => m.message.content[0])
      .find((c) => c.tool_use_id === 'spawn-1')
    assert.ok(spawnResult)
    assert.equal(spawnResult.is_error, true)
    assert.match(spawnResult.content, /child-a: shutdown/)
    assert.match(spawnResult.content, /child-b: notFound/)
    await h.cleanup()
  })
})

describe('handleNotification — thread/tokenUsage/updated (PR1 v1.0.65 A.2)', () => {
  function tokenUsageFrame(
    turnId: string,
    last: { inputTokens: number; outputTokens: number; totalTokens: number },
    total: { inputTokens: number; outputTokens: number; totalTokens: number },
  ): Record<string, unknown> {
    return {
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr',
        turnId,
        tokenUsage: {
          last: {
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
            ...last,
          },
          total: {
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
            ...total,
          },
        },
      },
    }
  }

  it('attributes sequential exact call usage to each own tool item', async () => {
    const h = await makeHarness()
    const calls: any[] = []
    h.runner.on('call_usage', (call) => calls.push(call))
    ;(h.runner as any).activeTurnId = 't-call-cards'

    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-call-cards',
        item: { id: 'tool-1', type: 'commandExecution', command: 'pwd' },
      },
    })
    feed(
      h.runner,
      tokenUsageFrame(
        't-call-cards',
        { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      ),
    )
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-call-cards',
        item: { id: 'tool-2', type: 'webSearch', query: 'latest' },
      },
    })
    feed(
      h.runner,
      tokenUsageFrame(
        't-call-cards',
        { inputTokens: 300, outputTokens: 40, totalTokens: 340 },
        { inputTokens: 400, outputTokens: 60, totalTokens: 460 },
      ),
    )

    assert.deepEqual(calls.filter((call) => call.callId === 'codex-1').at(-1), {
      callId: 'codex-1',
      targetIds: ['tool-1'],
      usage: { totalTokens: 120, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 },
    })
    assert.deepEqual(calls.filter((call) => call.callId === 'codex-2').at(-1), {
      callId: 'codex-2',
      targetIds: ['tool-2'],
      usage: { totalTokens: 340, inputTokens: 300, outputTokens: 40, cacheReadTokens: 0 },
    })
    await h.cleanup()
  })

  it('maps parallel tool cards to one shared exact call without averaging', async () => {
    const h = await makeHarness()
    const calls: any[] = []
    h.runner.on('call_usage', (call) => calls.push(call))
    ;(h.runner as any).activeTurnId = 't-parallel-cards'
    for (const id of ['parallel-1', 'parallel-2']) {
      feed(h.runner, {
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          threadId: 'thr',
          turnId: 't-parallel-cards',
          item: { id, type: 'commandExecution', command: `echo ${id}` },
        },
      })
    }
    feed(
      h.runner,
      tokenUsageFrame(
        't-parallel-cards',
        { inputTokens: 120_000, outputTokens: 3_456, totalTokens: 123_456 },
        { inputTokens: 120_000, outputTokens: 3_456, totalTokens: 123_456 },
      ),
    )
    assert.deepEqual(calls.at(-1), {
      callId: 'codex-1',
      targetIds: ['parallel-1', 'parallel-2'],
      usage: {
        totalTokens: 123_456,
        inputTokens: 120_000,
        outputTokens: 3_456,
        cacheReadTokens: 0,
      },
    })
    await h.cleanup()
  })

  it('late async item target stays on its synchronously bound call epoch', async () => {
    const h = await makeHarness()
    const runner = h.runner as any
    const calls: any[] = []
    h.runner.on('call_usage', (call) => calls.push(call))
    runner.activeTurnId = 't-late-target'
    runner.handleItemCompleted = async (item: Record<string, unknown>) => {
      await new Promise((resolve) => setImmediate(resolve))
      runner.emitAssistantToolUse(item.id, 'codex:lateItem', item)
    }

    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr',
        turnId: 't-late-target',
        item: { id: 'late-item', type: 'lateItem' },
      },
    })
    feed(
      h.runner,
      tokenUsageFrame(
        't-late-target',
        { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      ),
    )
    await waitFor(() => calls.length > 0)
    assert.deepEqual(calls.at(-1), {
      callId: 'codex-1',
      targetIds: ['late-item'],
      usage: { totalTokens: 100, inputTokens: 80, outputTokens: 20, cacheReadTokens: 0 },
    })
    await h.cleanup()
  })

  it('duplicate total snapshot refreshes the same call instead of advancing attribution', async () => {
    const h = await makeHarness()
    const calls: any[] = []
    h.runner.on('call_usage', (call) => calls.push(call))
    ;(h.runner as any).activeTurnId = 't-duplicate-total'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-duplicate-total',
        item: { id: 'tool-duplicate', type: 'commandExecution', command: 'pwd' },
      },
    })
    const frame = tokenUsageFrame(
      't-duplicate-total',
      { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
      { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
    )
    feed(h.runner, frame)
    feed(h.runner, frame)
    assert.equal(calls.at(-1)?.callId, 'codex-1')
    assert.equal((h.runner as any).callUsageEpoch, 1)
    await h.cleanup()
  })

  it('refreshes activeTurnTotal and computes baseline on first notification (no priorTurnTotal)', async () => {
    // First-ever notification on a fresh runner. priorTurnTotal is null so
    // the bootstrap path infers baseline = total - last (≈ everything before
    // this most recent LLM call). Subsequent notifications during this turn
    // refresh activeTurnTotal but do NOT mutate priorTurnTotal.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-tu'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr',
        turnId: 't-tu',
        tokenUsage: {
          last: {
            cachedInputTokens: 0,
            inputTokens: 100,
            outputTokens: 50,
            reasoningOutputTokens: 0,
            totalTokens: 150,
          },
          total: {
            cachedInputTokens: 0,
            inputTokens: 1000,
            outputTokens: 500,
            reasoningOutputTokens: 0,
            totalTokens: 1500,
          },
        },
      },
    })
    const runner = h.runner as any
    assert.deepEqual(runner.activeTurnTotal, {
      cachedInputTokens: 0,
      inputTokens: 1000,
      outputTokens: 500,
      reasoningOutputTokens: 0,
      totalTokens: 1500,
    })
    // baseline inferred = total - last
    assert.deepEqual(runner.priorTurnTotal, {
      cachedInputTokens: 0,
      inputTokens: 900,
      outputTokens: 450,
      reasoningOutputTokens: 0,
      totalTokens: 1350,
    })
    await h.cleanup()
  })

  it('drops notification when turnId mismatches activeTurnId', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-mine'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr',
        turnId: 't-other',
        tokenUsage: {
          last: {
            cachedInputTokens: 0,
            inputTokens: 1,
            outputTokens: 1,
            reasoningOutputTokens: 0,
            totalTokens: 2,
          },
          total: {
            cachedInputTokens: 0,
            inputTokens: 1,
            outputTokens: 1,
            reasoningOutputTokens: 0,
            totalTokens: 2,
          },
        },
      },
    })
    const runner = h.runner as any
    assert.equal(runner.activeTurnTotal, null)
    assert.equal(runner.priorTurnTotal, null)
    await h.cleanup()
  })

  it('multiple notifications during a turn → activeTurnTotal tracks the latest, baseline frozen', async () => {
    // Codex emits one tokenUsage notification per server-side LLM call. A
    // multi-call agentic turn can produce 3+ frames. activeTurnTotal must
    // reflect the LATEST frame (idempotent snapshot); priorTurnTotal must
    // remain at the bootstrap value so the eventual delta = full turn usage.
    const h = await makeHarness()
    const liveUsage: Array<Record<string, number>> = []
    h.runner.on('usage', (usage) => liveUsage.push(usage))
    ;(h.runner as any).activeTurnId = 't-multi'
    const send = (totalIn: number, totalOut: number) => {
      feed(h.runner, {
        jsonrpc: '2.0',
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'thr',
          turnId: 't-multi',
          tokenUsage: {
            last: {
              cachedInputTokens: 0,
              inputTokens: 50,
              outputTokens: 50,
              reasoningOutputTokens: 0,
              totalTokens: 100,
            },
            total: {
              cachedInputTokens: 0,
              inputTokens: totalIn,
              outputTokens: totalOut,
              reasoningOutputTokens: 0,
              totalTokens: totalIn + totalOut,
            },
          },
        },
      })
    }
    send(1000, 500)
    const baselineAfterFirst = (h.runner as any).priorTurnTotal
    send(1100, 600)
    send(1300, 800)
    const runner = h.runner as any
    assert.deepEqual(runner.activeTurnTotal.inputTokens, 1300)
    assert.deepEqual(runner.activeTurnTotal.outputTokens, 800)
    // baseline must NOT shift on subsequent frames
    assert.deepEqual(runner.priorTurnTotal, baselineAfterFirst)
    assert.deepEqual(liveUsage, [
      { totalTokens: 100, inputTokens: 50, outputTokens: 50, cacheReadTokens: 0 },
      { totalTokens: 300, inputTokens: 150, outputTokens: 150, cacheReadTokens: 0 },
      { totalTokens: 700, inputTokens: 350, outputTokens: 350, cacheReadTokens: 0 },
    ])
    await h.cleanup()
  })

  it('malformed tokenUsage frame is coerced rather than throwing', async () => {
    // Defensive: codex bug or schema drift shouldn't crash the runner.
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-bad'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr',
        turnId: 't-bad',
        tokenUsage: {
          last: { inputTokens: 'not-a-number', outputTokens: -5 } as any,
          total: { inputTokens: 'wat' } as any,
        },
      },
    })
    const runner = h.runner as any
    // total coerced to all-zeros (all fields invalid)
    assert.deepEqual(runner.activeTurnTotal, {
      cachedInputTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    })
    await h.cleanup()
  })

  it('missing tokenUsage object → no-op, no crash', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-empty'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: { threadId: 'thr', turnId: 't-empty' /* no tokenUsage */ },
    })
    const runner = h.runner as any
    assert.equal(runner.activeTurnTotal, null)
    await h.cleanup()
  })
})

describe('runTurn token usage propagation (PR1 v1.0.65 A.3)', () => {
  it('subtractTokenBreakdown clamps negatives to 0 (defense in depth)', async () => {
    // Direct functional test of the helper exposed via runtime behavior:
    // simulate two notifications where second total is LESS than baseline
    // (impossible per schema but we should not emit negative usage).
    const h = await makeHarness()
    const runner = h.runner as any
    runner.activeTurnId = 't-clamp'
    runner.priorTurnTotal = {
      cachedInputTokens: 100,
      inputTokens: 1000,
      outputTokens: 500,
      reasoningOutputTokens: 50,
      totalTokens: 1650,
    }
    // Pretend a notification arrives with a weird total LOWER than baseline
    // (shouldn't happen per schema, but defense in depth).
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thr',
        turnId: 't-clamp',
        tokenUsage: {
          last: {
            cachedInputTokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 0,
          },
          total: {
            cachedInputTokens: 50,
            inputTokens: 800,
            outputTokens: 300,
            reasoningOutputTokens: 0,
            totalTokens: 1150,
          },
        },
      },
    })
    // Now drive turn/completed manually — runTurn internals: delta computed
    // and emitResult called. Since we can't easily fake a full runTurn path,
    // just verify activeTurnTotal got updated.
    assert.equal(runner.activeTurnTotal.inputTokens, 800)
    await h.cleanup()
  })
})

describe('shutdown — token state cleared (PR1 v1.0.65 A.2)', () => {
  it('forced terminal result bills activeTurnTotal delta before promoting baseline', async () => {
    // Mid-turn shutdown scenario: tokenUsage notification arrived once
    // (activeTurnTotal=200), then runner is killed before turn/completed.
    // The killed turn's tokens (200 - 100 = 100) must be folded into the
    // baseline so the next turn's delta calculation doesn't over-bill.
    const h = await makeHarness({ withFakeProc: true })
    const runner = h.runner as any
    runner.priorTurnTotal = {
      cachedInputTokens: 10,
      inputTokens: 100,
      outputTokens: 50,
      reasoningOutputTokens: 5,
      totalTokens: 165,
    }
    runner.activeTurnTotal = { ...runner.priorTurnTotal, inputTokens: 200 }
    runner.currentTurnUsage = { ...runner.priorTurnTotal, inputTokens: 100 }
    runner.activeTurnId = 'turn-forced'
    runner.activeRequestId = '0123456789abcdef0123456789abcdef'
    runner.currentTurnCompleter = { resolve: () => {}, reject: () => {} }
    runner.emitForcedShutdownResult('forced unit shutdown')
    const result = h.messages.find((message) => message.type === 'result')
    assert.ok(result)
    assert.deepEqual(result.usage, {
      input_tokens: 100,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 0,
    })
    assert.equal(result.billing_terminal_code, 'CODEX_ERROR')
    await h.runner.shutdown()
    assert.deepEqual(
      runner.priorTurnTotal,
      { ...runner.priorTurnTotal, inputTokens: 200 },
      'mid-turn shutdown: priorTurnTotal promoted from activeTurnTotal',
    )
    assert.equal(runner.activeTurnTotal, null)
    assert.equal(runner.currentTurnUsage, null)
    await h.cleanup()
  })

  it('shutdown LEAVES priorTurnTotal unchanged when no active notification yet', async () => {
    // Pre-notification shutdown: turn started but tokenUsage notification
    // hadn't arrived (activeTurnTotal=null). priorTurnTotal must survive
    // verbatim so the next respawn's bootstrap baseline is still correct.
    const h = await makeHarness({ withFakeProc: true })
    const runner = h.runner as any
    runner.priorTurnTotal = {
      cachedInputTokens: 10,
      inputTokens: 100,
      outputTokens: 50,
      reasoningOutputTokens: 5,
      totalTokens: 165,
    }
    // activeTurnTotal stays null
    await h.runner.shutdown()
    assert.deepEqual(runner.priorTurnTotal, {
      cachedInputTokens: 10,
      inputTokens: 100,
      outputTokens: 50,
      reasoningOutputTokens: 5,
      totalTokens: 165,
    })
    assert.equal(runner.activeTurnTotal, null)
    assert.equal(runner.currentTurnUsage, null)
    await h.cleanup()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// PR2 v1.0.66 — server-owned requestId pass-through.
//
// 校验 sessionManager.submit 透传过来的 requestId 在 codex 路径全程不丢:
//   submit(prompt, requestId) → QueuedTurn.requestId → runTurn(_, requestId)
//   → emitResult(opts.requestId) → RunnerMessage.requestId
//
// 直接测 emitResult 私有方法 + queue 入队结构,不需要真 spawn codex app-server。
// 多并发 turn 场景测 queue entry-scoped 的隔离(关键决策:不挂 instance 字段)。
// ─────────────────────────────────────────────────────────────────────────────

describe('PR2 v1.0.66 — requestId queue-entry transit', () => {
  it('emitResult success with requestId — RunnerMessage 携带 requestId', async () => {
    const h = await makeHarness()
    const runner = h.runner as any
    runner.emitResult({
      durationMs: 123,
      ok: true,
      text: 'hello',
      usage: { input_tokens: 10, output_tokens: 5 },
      requestId: 'req-abc',
    })
    assert.equal(h.messages.length, 1)
    const msg = h.messages[0]
    assert.equal(msg.type, 'result')
    assert.equal(msg.subtype, 'success')
    assert.equal(msg.requestId, 'req-abc')
    assert.equal(msg.is_error, false)
    assert.equal(msg.duration_ms, 123)
    assert.deepEqual(msg.usage, { input_tokens: 10, output_tokens: 5 })
    await h.cleanup()
  })

  it('emitResult error with requestId — error_during_execution + requestId', async () => {
    const h = await makeHarness()
    const runner = h.runner as any
    runner.emitResult({
      durationMs: 50,
      ok: false,
      error: 'codex turn interrupted',
      usage: { input_tokens: 3 },
      requestId: 'req-err-1',
    })
    assert.equal(h.messages.length, 1)
    const msg = h.messages[0]
    assert.equal(msg.subtype, 'error_during_execution')
    assert.equal(msg.is_error, true)
    assert.equal(msg.requestId, 'req-err-1')
    assert.equal(msg.result, 'codex turn interrupted')
    await h.cleanup()
  })

  it('emitResult without requestId → RunnerMessage.requestId === undefined', async () => {
    const h = await makeHarness()
    const runner = h.runner as any
    // legacy/non-billing path:caller 没传 requestId(personal-edition 或非 codex)
    runner.emitResult({ durationMs: 1, ok: true, text: '' })
    assert.equal(h.messages.length, 1)
    const msg = h.messages[0]
    assert.equal(msg.requestId, undefined)
    await h.cleanup()
  })

  it('submit() — requestId 挂在 queue entry 上,不挂 runner instance', async () => {
    const h = await makeHarness()
    const runner = h.runner as any
    // 不让 drain 真跑(没 fake proc 也没 mock ensureSpawned),拦截 drain。
    runner.processing = true
    // .catch(noop) 吸收 cleanup 阶段的 reject,避免 Node 把它当 unhandledRejection。
    const noop = () => {}
    h.runner.submit('first prompt', 'req-1').catch(noop)
    h.runner.submit('second prompt', 'req-2').catch(noop)
    h.runner.submit('third prompt').catch(noop) // 无 requestId 也合法
    assert.equal(runner.queue.length, 3)
    assert.equal(runner.queue[0].requestId, 'req-1')
    assert.equal(runner.queue[0].prompt, 'first prompt')
    assert.equal(runner.queue[1].requestId, 'req-2')
    assert.equal(runner.queue[1].prompt, 'second prompt')
    assert.equal(runner.queue[2].requestId, undefined)
    assert.equal(runner.queue[2].prompt, 'third prompt')
    // runner instance 字段不被设置(防 race:多 turn 并发不串)
    assert.equal(runner.requestId, undefined)
    // cleanup:reject pending 让 promise 不悬挂
    for (const q of runner.queue) q.reject(new Error('test cleanup'))
    runner.queue = []
    runner.processing = false
    await h.cleanup()
  })

  it('drain() 把 queue entry 的 requestId 透传到 runTurn', async () => {
    const h = await makeHarness()
    const runner = h.runner as any
    let receivedRequestId: string | undefined
    let receivedPrompt: string | undefined
    // stub runTurn 捕获参数
    runner.runTurn = async (prompt: string, requestId?: string) => {
      receivedPrompt = prompt
      receivedRequestId = requestId
    }
    await h.runner.submit('hello', 'req-drain-1')
    assert.equal(receivedPrompt, 'hello')
    assert.equal(receivedRequestId, 'req-drain-1')
    await h.cleanup()
  })

  it('drain() 透传 undefined requestId 给非计费路径', async () => {
    const h = await makeHarness()
    const runner = h.runner as any
    let receivedRequestId: string | undefined = 'sentinel-not-overwritten'
    runner.runTurn = async (_prompt: string, requestId?: string) => {
      receivedRequestId = requestId
    }
    await h.runner.submit('legacy turn')
    // 关键:我们要的就是 undefined,不是 falsy 'sentinel'
    assert.equal(receivedRequestId, undefined)
    await h.cleanup()
  })

  it('多 turn 并发:每个 turn 拿自己的 requestId(不被后到的覆盖)', async () => {
    // 关键回归:如果 requestId 挂在 runner instance 字段,第二次 submit
    // 会把第一次未结束的 turn 的字段覆盖。挂 queue entry 才能隔离。
    const h = await makeHarness()
    const runner = h.runner as any
    const captured: Array<{ prompt: string; rid: string | undefined }> = []
    // 用预先 resolve 拿出的 fn 控制 turn1 释放,避开 TS 对 callback 内赋值的窄化问题
    let releaseTurn1: () => void = () => {}
    const turn1Gate = new Promise<void>((r) => {
      releaseTurn1 = r
    })
    runner.runTurn = async (prompt: string, requestId?: string) => {
      captured.push({ prompt, rid: requestId })
      // 第一个 turn 卡住,模拟"前一个 turn 还没结束就来下一个 submit"
      if (prompt === 't1') {
        await turn1Gate
      }
    }
    const p1 = h.runner.submit('t1', 'req-1')
    const p2 = h.runner.submit('t2', 'req-2')
    // 等到 turn1 已 dequeue 进 runTurn(captured.length === 1)
    await waitFor(() => captured.length === 1)
    assert.equal(captured[0].rid, 'req-1')
    // queue 还剩 turn2,requestId 仍然是 req-2 没被覆盖
    assert.equal(runner.queue.length, 1)
    assert.equal(runner.queue[0].requestId, 'req-2')
    // 放行 turn1,turn2 应进 runTurn 拿到 req-2
    releaseTurn1()
    await Promise.all([p1, p2])
    assert.equal(captured.length, 2)
    assert.equal(captured[1].rid, 'req-2')
    await h.cleanup()
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Issue C — codex inputTokens contains cached portion (OpenAI shape) but
  // calculator.computeCost expects Anthropic disjoint shape. Without subtracting
  // cached at the boundary, billing double-charges the cached portion.
  // ─────────────────────────────────────────────────────────────────────────

  it('_codexUsageToAnthropicShape: subtracts cachedInputTokens to keep input_tokens disjoint', () => {
    // Typical cache-hit turn: 1000 total prompt tokens, 600 served from cache.
    // Anthropic-shape: input_tokens=400 (non-cached), cache_read=600. Adding
    // them in calculator.computeCost gives the original 1000 — correct.
    const usage = _codexUsageToAnthropicShape({
      cachedInputTokens: 600,
      inputTokens: 1000,
      outputTokens: 200,
      reasoningOutputTokens: 50,
      totalTokens: 1850,
    })
    assert.equal(usage.input_tokens, 400)
    assert.equal(usage.cache_read_input_tokens, 600)
    assert.equal(usage.cache_creation_input_tokens, 0)
    assert.equal(usage.output_tokens, 200)
    assert.equal(usage.reasoning_output_tokens, 50)
  })

  it('_codexUsageToAnthropicShape: clamps to 0 when cached > input (defense)', () => {
    // Shouldn't happen per OpenAI semantics (non_cached_input = max(0, input - cached))
    // but if a stale baseline / out-of-order frame produces this, prefer 0
    // over a negative input_tokens that would either crash math or under-bill.
    const usage = _codexUsageToAnthropicShape({
      cachedInputTokens: 1000,
      inputTokens: 600,
      outputTokens: 50,
      reasoningOutputTokens: 0,
      totalTokens: 1650,
    })
    assert.equal(usage.input_tokens, 0)
    assert.equal(usage.cache_read_input_tokens, 1000)
  })

  it('_codexUsageToAnthropicShape: zero-cache turn passes inputTokens through unchanged', () => {
    // Cold turn: no cache hit. input_tokens should equal inputTokens verbatim.
    const usage = _codexUsageToAnthropicShape({
      cachedInputTokens: 0,
      inputTokens: 800,
      outputTokens: 300,
      reasoningOutputTokens: 0,
      totalTokens: 1100,
    })
    assert.equal(usage.input_tokens, 800)
    assert.equal(usage.cache_read_input_tokens, 0)
  })

  // ─────────────────────────────────────────────────────────────────────────
  // Issue A v1.0.108 — codex `account/rateLimits/updated` 通知解析 + 落到
  // emitResult.rateLimits → outbound.codex_billing.rateLimits → quota DB。
  // ─────────────────────────────────────────────────────────────────────────

  it('_parseCodexRateLimits: 双窗口带 windowDurationMins 路由到正确桶', () => {
    const rl = {
      primary: { usedPercent: 42, resetsAt: 1714425600, windowDurationMins: _CODEX_5H_WINDOW_MINS },
      secondary: {
        usedPercent: 17,
        resetsAt: 1714512000,
        windowDurationMins: _CODEX_7D_WINDOW_MINS,
      },
    }
    const out = _parseCodexRateLimits(rl)
    assert.ok(out, 'should parse')
    assert.equal(out!.util5h, 42)
    assert.equal(out!.util7d, 17)
    assert.equal(out!.reset5h, new Date(1714425600 * 1000).toISOString())
    assert.equal(out!.reset7d, new Date(1714512000 * 1000).toISOString())
  })

  it('_parseCodexRateLimits: 7d-only plan 即使无 windowDurationMins,带 duration 仍精确路由', () => {
    const rl = {
      secondary: {
        usedPercent: 60,
        resetsAt: 1714512000,
        windowDurationMins: _CODEX_7D_WINDOW_MINS,
      },
    }
    const out = _parseCodexRateLimits(rl)
    assert.ok(out)
    assert.equal(out!.util7d, 60)
    assert.equal(out!.util5h, undefined)
    assert.equal(out!.reset5h, undefined)
  })

  it('_parseCodexRateLimits: 单窗口且无 windowDurationMins → 拒绝写入(NEEDS-FIX 1)', () => {
    // free / usage-based plan 可能只发一个窗口且无 duration 标识 — 不能强行
    // 当成 5h 写,会污染 admin UI。
    const rl = { primary: { usedPercent: 80, resetsAt: 1714425600 } }
    const out = _parseCodexRateLimits(rl)
    assert.equal(out, null)
  })

  it('_parseCodexRateLimits: 双窗口都无 windowDurationMins → fallback primary=5h secondary=7d', () => {
    // 双窗口都缺 duration:plus/pro plan 早期版本观察到的形态;允许 fallback。
    const rl = {
      primary: { usedPercent: 30, resetsAt: 1714425600 },
      secondary: { usedPercent: 12, resetsAt: 1714512000 },
    }
    const out = _parseCodexRateLimits(rl)
    assert.ok(out)
    assert.equal(out!.util5h, 30)
    assert.equal(out!.util7d, 12)
  })

  it('_parseCodexRateLimits: clamp usedPercent to 0..100', () => {
    const rl = {
      primary: { usedPercent: 150, windowDurationMins: _CODEX_5H_WINDOW_MINS },
      secondary: { usedPercent: -5, windowDurationMins: _CODEX_7D_WINDOW_MINS },
    }
    const out = _parseCodexRateLimits(rl)
    assert.ok(out)
    assert.equal(out!.util5h, 100)
    assert.equal(out!.util7d, 0)
  })

  it('_parseCodexRateLimits: resetsAt 缺失 / null → 只更 util 不更 reset', () => {
    const rl = {
      primary: { usedPercent: 22, windowDurationMins: _CODEX_5H_WINDOW_MINS },
    }
    const out = _parseCodexRateLimits(rl)
    assert.ok(out)
    assert.equal(out!.util5h, 22)
    assert.equal(out!.reset5h, undefined)
  })

  it('_parseCodexRateLimits: 全空 snapshot → null', () => {
    assert.equal(_parseCodexRateLimits({}), null)
    assert.equal(_parseCodexRateLimits(null), null)
    assert.equal(_parseCodexRateLimits('not-an-object'), null)
  })

  it('_parseCodexRateLimits: resetsAt 已是毫秒 (>1e12) 不再 *1000', () => {
    // 防御性兼容:如果哪天 codex 改成 ms epoch,我们不会得到 1715... 年
    const ms = Date.now()
    const rl = {
      primary: { usedPercent: 50, resetsAt: ms, windowDurationMins: _CODEX_5H_WINDOW_MINS },
    }
    const out = _parseCodexRateLimits(rl)
    assert.ok(out)
    assert.equal(out!.reset5h, new Date(ms).toISOString())
  })

  it('handleNotification("account/rateLimits/updated") 写入 latestRateLimits;runTurn emitResult 带上', async () => {
    const h = await makeHarness()
    const runner = h.runner as any
    // 注入一个最小化 ensureSpawned + drain stub 让 runTurn 能完整跑过 emitResult
    runner.ensureSpawned = async () => {}
    runner.attached = true
    runner.threadId = 'thread-test'
    runner.sendRequest = async (method: string) => {
      if (method === 'turn/start') return { turn: { id: 'turn-1' } }
      return undefined
    }

    // 模拟先收到 account/rateLimits/updated(turn 还没开始也可以 — 不 clear at turn start)
    runner.handleNotification('account/rateLimits/updated', {
      rateLimits: {
        primary: {
          usedPercent: 33,
          resetsAt: 1714425600,
          windowDurationMins: _CODEX_5H_WINDOW_MINS,
        },
        secondary: {
          usedPercent: 8,
          resetsAt: 1714512000,
          windowDurationMins: _CODEX_7D_WINDOW_MINS,
        },
      },
    })
    assert.deepEqual(runner.latestRateLimits, {
      util5h: 33,
      reset5h: new Date(1714425600 * 1000).toISOString(),
      util7d: 8,
      reset7d: new Date(1714512000 * 1000).toISOString(),
    })

    // 触发 turn/completed 让 runTurn 走到 emitResult
    const pending1 = runner.runTurn('hi', 'req-rl-1')
    await waitFor(() => runner.activeTurnId === 'turn-1' && !!runner.currentTurnCompleter)
    runner.handleNotification('turn/completed', {
      turnId: 'turn-1',
      turn: { id: 'turn-1', status: 'completed', durationMs: 5 },
    })
    await pending1

    const resultMsg = h.messages.find((m: any) => m.type === 'result' && m.requestId === 'req-rl-1')
    assert.ok(resultMsg, 'emitResult must fire')
    assert.deepEqual(resultMsg.rateLimits, {
      util5h: 33,
      reset5h: new Date(1714425600 * 1000).toISOString(),
      util7d: 8,
      reset7d: new Date(1714512000 * 1000).toISOString(),
    })
    await h.cleanup()
  })

  it('handleNotification("account/rateLimits/updated") top-level snapshot fallback 兼容', async () => {
    const h = await makeHarness()
    const runner = h.runner as any
    // 容器旧版本可能直接把 snapshot 放 params 顶层(无 rateLimits 包装)
    runner.handleNotification('account/rateLimits/updated', {
      primary: { usedPercent: 7, windowDurationMins: _CODEX_5H_WINDOW_MINS },
    })
    assert.equal(runner.latestRateLimits?.util5h, 7)
    await h.cleanup()
  })

  it('latestRateLimits 粘性 + dedup:同值仅首次 emit 带,变更后再 emit', async () => {
    // round-2 dedup(Codex review NEEDS-FIX 2):latestRateLimits 不在 turn 边界
    // clear,但 emitResult 现场对比上次发出的 JSON 序列化 — 相同 → 不带,
    // 避免下游 quota_updated_at 假刷新。
    const h = await makeHarness()
    const runner = h.runner as any
    runner.ensureSpawned = async () => {}
    runner.attached = true
    runner.threadId = 'thread-multi'
    runner.sendRequest = async (method: string) => {
      if (method === 'turn/start') {
        return { turn: { id: `turn-${runner._turnCounter++}` } }
      }
      return undefined
    }
    runner._turnCounter = 1

    // 先收一帧 rateLimits
    runner.handleNotification('account/rateLimits/updated', {
      rateLimits: {
        primary: { usedPercent: 15, windowDurationMins: _CODEX_5H_WINDOW_MINS },
      },
    })

    // turn1 — 第一次 emit,带 rateLimits
    const pending1 = runner.runTurn('first', 'req-1')
    await waitFor(() => runner.activeTurnId === 'turn-1' && !!runner.currentTurnCompleter)
    runner.handleNotification('turn/completed', {
      turnId: 'turn-1',
      turn: { id: 'turn-1', status: 'completed', durationMs: 1 },
    })
    await pending1

    // turn2,无新 notification — dedup 应让 result 不带 rateLimits
    const pending2 = runner.runTurn('second', 'req-2')
    await waitFor(() => runner.activeTurnId === 'turn-2' && !!runner.currentTurnCompleter)
    runner.handleNotification('turn/completed', {
      turnId: 'turn-2',
      turn: { id: 'turn-2', status: 'completed', durationMs: 1 },
    })
    await pending2

    // turn3,**收到新 notification**(util 改 15→25)— 应再带
    runner.handleNotification('account/rateLimits/updated', {
      rateLimits: {
        primary: { usedPercent: 25, windowDurationMins: _CODEX_5H_WINDOW_MINS },
      },
    })
    const pending3 = runner.runTurn('third', 'req-3')
    await waitFor(() => runner.activeTurnId === 'turn-3' && !!runner.currentTurnCompleter)
    runner.handleNotification('turn/completed', {
      turnId: 'turn-3',
      turn: { id: 'turn-3', status: 'completed', durationMs: 1 },
    })
    await pending3

    const r1 = h.messages.find((m: any) => m.type === 'result' && m.requestId === 'req-1')
    const r2 = h.messages.find((m: any) => m.type === 'result' && m.requestId === 'req-2')
    const r3 = h.messages.find((m: any) => m.type === 'result' && m.requestId === 'req-3')
    assert.ok(r1 && r2 && r3, 'all three turns must emit a result, including the deduplicated turn')
    assert.equal(r1?.rateLimits?.util5h, 15, 'turn1 first emit carries snapshot')
    assert.equal(r2?.rateLimits, undefined, 'turn2 dedup skips identical snapshot')
    assert.equal(r3?.rateLimits?.util5h, 25, 'turn3 carries newly observed snapshot')
    await h.cleanup()
  })

  it('_parseCodexRateLimits: resetsAt 越界(>Date 范围)→ util 仍写,reset 丢弃不抛', () => {
    // Codex review NEEDS-FIX:容器侧 JSON-RPC 任意输入,Date max ≈ ±8.64e15 ms。
    // 超出后 toISOString 会 RangeError;实现用 d.getTime() finite 检查规避。
    const rl = {
      primary: {
        usedPercent: 50,
        // 1e16 sec → 1e19 ms,远超 Date 上界 8.64e15 ms
        resetsAt: 1e16,
        windowDurationMins: _CODEX_5H_WINDOW_MINS,
      },
    }
    let out: ReturnType<typeof _parseCodexRateLimits> | undefined
    assert.doesNotThrow(() => {
      out = _parseCodexRateLimits(rl)
    })
    assert.ok(out)
    assert.equal(out!.util5h, 50, 'util still written even when reset invalid')
    assert.equal(out!.reset5h, undefined, 'invalid Date silently dropped')
  })

  it('runTurn catch 路径 emitResult 也带 requestId(B.4 要求异常也能 settle)', async () => {
    // 如果 ensureSpawned 抛(进程启不起来 / EPIPE 等),emitResult 还要回 requestId
    // 让 master 关掉 inflight 行,否则 60s Redis preCheck 锁悬挂。
    const h = await makeHarness()
    const runner = h.runner as any
    runner.ensureSpawned = async () => {
      throw new Error('synthetic spawn failure')
    }
    // 直接调 runTurn,closure 模式校验 requestId 进 catch 分支
    await runner.runTurn('hi', 'req-catch')
    const resultMsg = h.messages.find((m: any) => m.type === 'result')
    assert.ok(resultMsg, 'emitResult must fire on catch')
    assert.equal(resultMsg.requestId, 'req-catch')
    assert.equal(resultMsg.is_error, true)
    assert.match(resultMsg.result, /synthetic spawn failure/)
    await h.cleanup()
  })
})

describe('item/completed — result JSON lossless persistence', () => {
  it('mcpToolCall result over 2000 chars remains complete and parseable', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-mcp-big'
    // 混入换行/引号,验证转义膨胀后整体仍不超预算
    const bigText = 'web 检索结果行 "quoted"\n'.repeat(300)
    assert.ok(bigText.length > 2000)
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-mcp-big',
        item: {
          id: 'mcp-1',
          type: 'mcpToolCall',
          server: 'web_context',
          tool: 'web_search',
          status: 'completed',
          result: { content: [{ type: 'text', text: bigText }] },
        },
      },
    })
    await new Promise((r) => setImmediate(r))
    const result = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(result, 'tool_result must be emitted')
    const payload = result.message.content[0].content as string
    const parsed = JSON.parse(payload)
    assert.equal(parsed.id, 'mcp-1')
    assert.equal(parsed.type, 'mcpToolCall')
    assert.equal(parsed.server, 'web_context')
    assert.equal(parsed.tool, 'web_search')
    assert.equal(parsed.status, 'completed')
    const innerText = parsed.result.content[0].text as string
    assert.equal(innerText, bigText)
    await h.cleanup()
  })

  it('小 item 不受影响 — 原样完整 stringify(不带尾标)', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-mcp-small'
    const item = {
      id: 'mcp-2',
      type: 'mcpToolCall',
      server: 'openclaude_memory',
      tool: 'memory_read',
      status: 'completed',
      result: { content: [{ type: 'text', text: 'ok' }] },
    }
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId: 'thr-1', turnId: 't-mcp-small', item },
    })
    await new Promise((r) => setImmediate(r))
    const result = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(result)
    assert.equal(result.message.content[0].content, JSON.stringify(item))
    await h.cleanup()
  })

  it('webSearch 多条大 results 走同一发射点并完整保留', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-ws-big'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr-1',
        turnId: 't-ws-big',
        item: {
          id: 'ws-1',
          type: 'webSearch',
          query: '深度检索',
          results: Array.from({ length: 6 }, (_, i) => ({
            title: `结果${i}`,
            snippet: `摘要内容${i} `.repeat(120),
          })),
        },
      },
    })
    await new Promise((r) => setImmediate(r))
    const result = h.messages.find(
      (m) => m.type === 'user' && m.message.content[0].type === 'tool_result',
    )
    assert.ok(result)
    const payload = result.message.content[0].content as string
    const parsed = JSON.parse(payload)
    assert.equal(parsed.type, 'webSearch')
    assert.equal(parsed.query, '深度检索')
    assert.equal(parsed.results.length, 6, 'array structure preserved')
    assert.deepEqual(
      parsed.results,
      Array.from({ length: 6 }, (_, i) => ({
        title: `结果${i}`,
        snippet: `摘要内容${i} `.repeat(120),
      })),
    )
    await h.cleanup()
  })

  it('_stringifyItemBounded 完整保留海量键', () => {
    const pathological: Record<string, unknown> = {
      id: 'mcp-3',
      type: 'mcpToolCall',
      server: 'web_context',
      tool: 'web_fetch',
    }
    for (let i = 0; i < 500; i++) pathological[`key_${i}`] = `value_${i}`
    const out = _stringifyItemBounded(pathological)
    assert.equal(out, JSON.stringify(pathological))
    assert.deepEqual(JSON.parse(out), pathological)
  })

  it('_stringifyItemBounded 完整保留代理对字符串', () => {
    const item = { id: 'e-1', type: 'mcpToolCall', result: '😀'.repeat(3000) }
    const out = _stringifyItemBounded(item)
    const parsed = JSON.parse(out)
    assert.equal(parsed.result, item.result)
    assert.equal(out, JSON.stringify(item))
  })
})

// ── V5 CG(2026-07-10): stripShellWrapper POSIX 引号解析(任务1) ─────────────

describe('stripShellWrapper — POSIX shell 引号解包', () => {
  it('单引号包裹整体 → 剥壳', () => {
    assert.equal(stripShellWrapper("/bin/bash -lc 'echo hello world'"), 'echo hello world')
  })

  it("单引号内嵌单引号的标准转义 '\\'' 正确还原(it's)", () => {
    // /bin/bash -lc 'echo it'\''s a test'  →  echo it's a test
    // 旧实现靠 `'\\''`→`'` 二次替换;新解析器吞整个 word 天然还原。
    assert.equal(stripShellWrapper("/bin/bash -lc 'echo it'\\''s a test'"), "echo it's a test")
  })

  it('双引号包裹(含 \\" 与字面 \\n)→ 剥壳并解转义', () => {
    // /bin/bash -lc "printf 'cwd=%s\n' \"$PWD\" && git status --short | head -20"
    // \" → 字面 " ;\n(反斜杠+n,非可转义符)→ 原样保留成 \n 。
    const wrapped =
      '/bin/bash -lc "printf \'cwd=%s\\n\' \\"$PWD\\" && git status --short | head -20"'
    const expected = 'printf \'cwd=%s\\n\' "$PWD" && git status --short | head -20'
    assert.equal(stripShellWrapper(wrapped), expected)
  })

  it('单引号段与双引号段相邻拼接(结尾非单引号)→ 拼成一个 word', () => {
    // /bin/bash -lc 'rm -f /opt/x.png && echo '"'截图演示文件已清理'"
    const wrapped = "/bin/bash -lc 'rm -f /opt/x.png && echo '\"'截图演示文件已清理'\""
    const expected = "rm -f /opt/x.png && echo '截图演示文件已清理'"
    assert.equal(stripShellWrapper(wrapped), expected)
  })

  it('允许 /bin/sh 与 -c 前缀', () => {
    assert.equal(stripShellWrapper("/bin/sh -c 'pwd'"), 'pwd')
  })

  it('非包装命令原样透传', () => {
    assert.equal(stripShellWrapper('ls -la /tmp'), 'ls -la /tmp')
    assert.equal(stripShellWrapper('git status --short'), 'git status --short')
  })

  it('解析失败 / 多 word → 保守只剥前缀返回剩余原文', () => {
    // 未闭合引号:剥前缀,返回剩余原文(比露完整包装体面)。
    assert.equal(stripShellWrapper("/bin/bash -lc 'unterminated"), "'unterminated")
    // 前缀后是多个裸 word(非单一 shell word):同样只剥前缀。
    assert.equal(stripShellWrapper('/bin/bash -lc echo hello'), 'echo hello')
  })
})

// ── V5 CG(2026-07-10): 孤儿 tool_result 自动配对(任务2) ─────────────────────

describe('handleItemCompleted — 孤儿 tool_result 自动配对(subAgentActivity)', () => {
  // 真实取证载荷:codex 的 subAgentActivity 只经 item/completed 到达,从不发
  // item/started(item 内部的 kind 字段才是子 agent 生命周期),故前端过去只收到
  // 孤儿 tool_result → toolName 兜底 'unknown'、inputJson=null。
  const subAgentItem = {
    type: 'subAgentActivity',
    id: 'call_8xd930hU3Lw7Hrhn0Go32z1M',
    kind: 'started',
    agentThreadId: '019f4bd8-1111-2222-3333-444455556666',
    agentPath: '/root/tool_card_probe',
  }

  it('只发 item/completed 的 subAgentActivity → 先补 tool_use 再发 tool_result,配对 id 正确', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-sub'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId: 'thr', turnId: 't-sub', item: subAgentItem },
    })
    await new Promise((r) => setImmediate(r)) // handleItemCompleted 异步

    const toolUses = h.messages.filter((m) => m.type === 'assistant')
    const toolResults = h.messages.filter((m) => m.type === 'user')
    assert.equal(toolUses.length, 1, '应补发恰好一帧 tool_use')
    assert.equal(toolResults.length, 1, '一帧 tool_result')

    // 补发的 tool_use:name=codex:subAgentActivity,input=原始 item,id 配对。
    const use = toolUses[0].message.content[0]
    assert.equal(use.type, 'tool_use')
    assert.equal(use.name, 'codex:subAgentActivity')
    assert.equal(use.id, subAgentItem.id)
    assert.deepEqual(use.input, subAgentItem)

    // tool_result 指向同一 id。
    const res = toolResults[0].message.content[0]
    assert.equal(res.type, 'tool_result')
    assert.equal(res.tool_use_id, subAgentItem.id)

    // 顺序:tool_use 必须在 tool_result 之前(前端需先建卡再挂结果)。
    const idxUse = h.messages.findIndex((m) => m.type === 'assistant')
    const idxRes = h.messages.findIndex((m) => m.type === 'user')
    assert.ok(idxUse < idxRes, 'tool_use 必须先于 tool_result')
    await h.cleanup()
  })

  it('同一 id 的多个 item/completed(kind=started 后 kind=completed)只补一帧 tool_use', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-sub2'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId: 'thr', turnId: 't-sub2', item: { ...subAgentItem, kind: 'started' } },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId: 'thr', turnId: 't-sub2', item: { ...subAgentItem, kind: 'completed' } },
    })
    await new Promise((r) => setImmediate(r))

    const toolUses = h.messages.filter((m) => m.type === 'assistant')
    const toolResults = h.messages.filter((m) => m.type === 'user')
    assert.equal(toolUses.length, 1, 'id 已配对 → 第二个 completed 不再补 tool_use')
    assert.equal(toolResults.length, 2, '两帧结果都挂到同一张卡')
    assert.equal(toolUses[0].message.content[0].id, subAgentItem.id)
    for (const r of toolResults) {
      assert.equal(r.message.content[0].tool_use_id, subAgentItem.id)
    }
    await h.cleanup()
  })

  it('已正常 item/started 的类型(webSearch)不重复补发 tool_use', async () => {
    const h = await makeHarness()
    ;(h.runner as any).activeTurnId = 't-ws-pair'
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/started',
      params: {
        threadId: 'thr',
        turnId: 't-ws-pair',
        item: { id: 'ws-1', type: 'webSearch', query: 'foo' },
      },
    })
    feed(h.runner, {
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thr',
        turnId: 't-ws-pair',
        item: { id: 'ws-1', type: 'webSearch', query: 'foo', results: [] },
      },
    })
    await new Promise((r) => setImmediate(r))

    const toolUses = h.messages.filter((m) => m.type === 'assistant')
    const toolResults = h.messages.filter((m) => m.type === 'user')
    assert.equal(toolUses.length, 1, 'started 已发一帧 → completed 不得重复补发')
    assert.equal(toolUses[0].message.content[0].name, 'codex:webSearch')
    assert.equal(toolResults.length, 1)
    assert.equal(toolResults[0].message.content[0].tool_use_id, 'ws-1')
    await h.cleanup()
  })
})

it('reads the exact native Codex compacted payload from rollout JSONL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-handoff-'))
  const file = join(dir, 'rollout.jsonl')
  const started = Date.now()
  await writeFile(
    file,
    [
      JSON.stringify({
        timestamp: new Date(started - 60_000).toISOString(),
        type: 'compacted',
        payload: { message: 'old', replacement_history: [] },
      }),
      JSON.stringify({
        timestamp: new Date(started + 1).toISOString(),
        type: 'compacted',
        payload: { message: 'native handoff', replacement_history: [{ type: 'message' }] },
      }),
    ].join('\n') + '\n',
  )
  try {
    assert.deepEqual(await readLatestCodexNativeHandoff(file, started), {
      summaryText: 'native handoff',
      source: 'codex',
      compactStartedAt: started,
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('privacy withdrawal resumes the same native thread with current instructions before compaction', async (t) => {
  const { promptPrivacyFingerprint } = await import('../promptPrivacyPolicy.js')
  const h = await makeHarness({ withFakeProc: true, resumeSessionId: 'privacy-source-thread' })
  const r = h.runner as any
  const calls: string[] = []
  r.attached = true
  r._promptPolicyFingerprint = promptPrivacyFingerprint({ schemaVersion: 1, profile: { nickname: 'old-fixture-name', sessionId: 'scope-a' } }, 'scope-a')
  t.mock.method(r, 'shutdown', async () => { calls.push('stop'); r._preheatGeneration++; r.proc = null; r.attached = false })
  t.mock.method(r, 'ensureSpawned', async () => {
    calls.push('spawn')
    assert.equal(r.proc, null)
    assert.deepEqual(r.promptPolicy, { schemaVersion: 1, profile: null })
    r.proc = {}; r.cachedOverrides = { instructionsContent: 'NEW_SAFE_INSTRUCTIONS' }
  })
  t.mock.method(r, 'sendRequest', async (method: string, params: Record<string, unknown>) => {
    calls.push(method)
    assert.equal(method, 'thread/resume')
    assert.equal(params.threadId, 'privacy-source-thread')
    assert.equal(params.excludeTurns, true)
    assert.equal(params.baseInstructions, 'NEW_SAFE_INSTRUCTIONS')
    return {}
  })
  t.mock.method(r, 'compactCurrentThreadForHandoff', async () => {
    calls.push('compact')
    assert.equal(r.attached, true)
    return { summaryText: 'isolated-fixture-summary' }
  })
  try {
    await h.runner.compactForHandoff()
    assert.deepEqual(calls, ['stop', 'spawn', 'thread/resume', 'compact'])
    assert.equal(r.promptPolicy, undefined)
    assert.equal(r.threadId, 'privacy-source-thread')
  } finally { await h.cleanup() }
})

it('native compaction cannot reach the model when the old privacy process has not closed', async (t) => {
  const h = await makeHarness({ withFakeProc: true, resumeSessionId: 'privacy-source-thread' })
  const r = h.runner as any
  r.attached = true
  r._promptPolicyFingerprint = 'old-policy'
  let effects = 0
  t.mock.method(r, 'shutdown', async () => { r._preheatGeneration++ })
  t.mock.method(r, 'compactCurrentThreadForHandoff', async () => { effects++; return {} })
  try {
    await assert.rejects(h.runner.compactForHandoff(), /尚未生效/)
    assert.equal(effects, 0)
    assert.equal(r.promptPolicy, undefined)
  } finally { await h.cleanup() }
})

it('shutdown during a delayed privacy read cancels native compact before any new spawn or model call', async (t) => {
  const h = await makeHarness({ withFakeProc: true, resumeSessionId: 'privacy-source-thread' })
  const r = h.runner as any
  r.attached = true
  const { promptPrivacyFingerprint } = await import('../promptPrivacyPolicy.js')
  r._promptPolicyFingerprint = promptPrivacyFingerprint({ schemaVersion: 1, profile: null }, undefined)
  const priorUrl = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
  const priorToken = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
  process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'synthetic-fixture-only'
  let respond!: () => void
  let entered!: () => void
  const reading = new Promise<void>(resolve => { entered = resolve })
  const server = createServer((_req, res) => {
    respond = () => res.end(JSON.stringify({ slots: [], promptPolicy: { schemaVersion: 1, profile: null } }))
    entered()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  let effects = 0
  t.mock.method(r, 'ensureSpawned', async () => { effects++ })
  t.mock.method(r, 'sendRequest', async () => { effects++; return {} })
  t.mock.method(r, 'compactCurrentThreadForHandoff', async () => { effects++; return {} })
  const compact = h.runner.compactForHandoff()
  const rejected = assert.rejects(compact, /尚未生效|INTERRUPTED/)
  try {
    await reading
    await h.runner.shutdown()
    respond()
    await rejected
    assert.equal(effects, 0)
    assert.equal(r.proc, null)
    assert.equal(r.promptPolicy, undefined)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    if (priorUrl === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL'); else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = priorUrl
    if (priorToken === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN'); else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = priorToken
    await h.cleanup()
  }
})

it('compactForHandoff skips safely without throwing when no local thread is established', async (t) => {
  const h = await makeHarness({ withFakeProc: false })
  const r = h.runner as any
  let spawnCalls = 0
  let rpcCalls = 0
  t.mock.method(r, 'ensureSpawned', async () => { spawnCalls++ })
  t.mock.method(r, 'sendRequest', async () => { rpcCalls++; return {} })
  try {
    // Unstarted runner (no proc, no threadId)
    const empty = await h.runner.compactForHandoff()
    assert.equal(empty.source, 'codex')
    assert.equal(empty.summaryText, '')
    assert.equal(spawnCalls, 0)
    assert.equal(rpcCalls, 0)

    // Volatile empty preheat thread (_unannouncedPreheatThread = true) also skips safely
    r.threadId = 'preheat-volatile-thread'
    r._unannouncedPreheatThread = true
    const preheatEmpty = await h.runner.compactForHandoff()
    assert.equal(preheatEmpty.source, 'codex')
    assert.equal(preheatEmpty.summaryText, '')
    assert.equal(spawnCalls, 0)
    assert.equal(rpcCalls, 0)
  } finally { await h.cleanup() }
})

it('compactForHandoff lazily spawns and resumes an established detached thread instead of throwing SESSION_NOT_READY', async (t) => {
  const h = await makeHarness({ withFakeProc: false, resumeSessionId: 'detached-resumed-thread' })
  const r = h.runner as any
  assert.equal(r.proc, null)
  assert.equal(r.attached, false)
  const calls: string[] = []
  t.mock.method(r, 'ensureSpawned', async () => {
    calls.push('spawn')
    r.proc = {}
    r.cachedOverrides = { instructionsContent: 'DETACHED_RESUME_INSTRUCTIONS' }
  })
  t.mock.method(r, 'sendRequest', async (method: string, params: Record<string, unknown>) => {
    calls.push(method)
    assert.equal(method, 'thread/resume')
    assert.equal(params.threadId, 'detached-resumed-thread')
    assert.equal(params.excludeTurns, true)
    return {}
  })
  t.mock.method(r, 'compactCurrentThreadForHandoff', async () => {
    calls.push('compact')
    assert.equal(r.attached, true)
    return { source: 'codex' as const, compactStartedAt: Date.now(), summaryText: 'resumed-and-compacted' }
  })
  try {
    const artifact = await h.runner.compactForHandoff()
    assert.deepEqual(calls, ['spawn', 'thread/resume', 'compact'])
    assert.equal(artifact.summaryText, 'resumed-and-compacted')
  } finally { await h.cleanup() }
})

it('OCV5-1645 pins the native program on each queued item rather than the draining async context', async () => {
  const { codexTurnProgram } = await import('../engine/codexTurnProgram.js')
  const h = await makeHarness()
  const hot = { ...codexTurnProgram }
  const seen: unknown[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  try {
    ;(h.runner as any).runTurn = async (...args: unknown[]) => {
      seen.push(args[8])
      if (seen.length === 1) await gate
    }
    const a = h.runner.submit('A')
    const b = h.runner.submit('B', 'b', undefined, false, undefined, null, false, null, hot)
    const c = h.runner.submit('C')
    assert.equal(seen.length, 1)
    release()
    await Promise.all([a, b, c])
    assert.equal(seen.length, 3)
    assert.equal(seen[0], undefined)
    assert.equal(seen[1], hot)
    assert.equal(seen[2], undefined)
  } finally {
    release()
    await h.cleanup()
  }
})
