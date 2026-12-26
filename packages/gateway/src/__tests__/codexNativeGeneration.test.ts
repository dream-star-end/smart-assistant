import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import type { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import { CodexAppServerRunner, __setCodexAppServerSpawnForTests } from '../engine/codexAppServerRunner.js'
import { bumpCodexNativeGeneration } from '../engine/codexNativeGeneration.js'

type Request = { id: number; method: string; params?: { threadId?: string; cwd?: string } }

// Exercise the normal submit/drain and JSON-RPC paths, without model access.
class CatalogProc extends EventEmitter {
  exitCode: number | null = null
  signalCode = null
  killed = false
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  requests: Request[] = []
  constructor(readonly index: number, readonly args: string[], readonly cwd: string) {
    super()
  }
  private frame(message: object): void {
    this.stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'))
  }
  stdin = Object.assign(new EventEmitter(), {
    write: (line: string, done?: () => void) => {
      const req = JSON.parse(line) as Request
      this.requests.push(req)
      const turn = { id: `turn-${this.index}-${this.requests.length}`, status: 'inProgress' }
      const result = req.method === 'initialize' ? { userAgent: 'openclaude-gateway/0.180.0 (linux)' }
        : req.method === 'thread/start' ? { thread: { id: `thread-${this.index}` } }
        : req.method === 'turn/start' ? { turn } : {}
      if (req.id !== undefined) this.frame({ id: req.id, result })
      if (req.method === 'turn/start') {
        this.emit('started')
        setImmediate(() => this.frame({
          method: 'turn/completed',
          params: { threadId: req.params?.threadId, turn: { ...turn, status: 'completed' } },
        }))
      }
      done?.()
      return true
    },
  })
  kill(): boolean {
    this.killed = true
    this.exitCode = 0
    setImmediate(() => this.emit('close', 0, null))
    return true
  }
}

function harness(agentId = 'main') {
  const launches: CatalogProc[] = []
  const cwd = join(tmpdir(), 'native-catalog-project')
  __setCodexAppServerSpawnForTests(((_cmd: string, args: string[], opts: { cwd: string }) => {
    const proc = new CatalogProc(launches.length, args, opts.cwd)
    launches.push(proc)
    return proc
  }) as unknown as typeof spawn)
  const runner = new CodexAppServerRunner({
    agentId, sessionId: 'native-catalog', sessionKey: `agent:${agentId}:webchat:dm:native-catalog`,
    cwd: tmpdir(), readAuthFingerprint: () => null,
    getRepoSnapshot: () => ({
      workspaceDir: cwd, selectionVersion: 3, status: 'ready', owner: 'team', repo: 'example',
      branch: 'main', headSha: null, errorCode: null, errorMessage: null,
    }),
  })
  return { runner, launches, cwd }
}

afterEach(() => __setCodexAppServerSpawnForTests(null))

test('catalog mutation discards an unclaimed preheated thread, not the next user turn', async (t) => {
  const { runner, launches } = harness()
  t.after(() => runner.shutdown())
  const ids: string[] = []
  runner.on('session_id', (id: string) => ids.push(id))
  await runner.preheat()
  bumpCodexNativeGeneration()
  await runner.submit('first')
  assert.equal(launches.length, 2)
  assert.ok(launches[0]!.killed)
  assert.equal(launches[0]!.requests.some(r => r.method === 'turn/start'), false)
  assert.equal(launches[1]!.requests.some(r => r.method === 'thread/resume'), false)
  assert.deepEqual(ids, ['thread-1'])
})

test('catalog changes during work coalesce at the next queued turn and resume in the bound project', async (t) => {
  const { runner, launches, cwd } = harness()
  t.after(() => runner.shutdown())
  await runner.preheat()
  const first = launches[0]!
  first.once('started', () => {
    bumpCodexNativeGeneration()
    bumpCodexNativeGeneration()
    assert.equal(first.killed, false)
  })
  await Promise.all([runner.submit('first'), runner.submit('second'), runner.submit('third')])
  assert.equal(launches.length, 2)
  const second = launches[1]!
  assert.ok(first.killed)
  assert.equal(first.requests.filter(r => r.method === 'turn/start').length, 1)
  assert.equal(second.cwd, cwd)
  assert.deepEqual(second.requests.filter(r => r.method === 'thread/resume').map(r => r.params?.cwd), [cwd])
  assert.deepEqual(second.requests.filter(r => r.method === 'turn/start').map(r => r.params?.threadId),
    ['thread-0', 'thread-0'])
})

test('a restricted stage runner stays isolated from local catalog updates', async (t) => {
  const { runner, launches } = harness('stage-analysis')
  t.after(() => runner.shutdown())
  await runner.submit('first')
  bumpCodexNativeGeneration()
  await runner.submit('second')
  assert.equal(launches.length, 1)
  assert.ok(launches[0]!.args.includes('features.plugins=false'))
  assert.equal(launches[0]!.requests.filter(r => r.method === 'turn/start').length, 2)
})
