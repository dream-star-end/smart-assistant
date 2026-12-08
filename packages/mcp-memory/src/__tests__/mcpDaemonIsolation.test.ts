/**
 * OCV5-1153 hard gate: cross-session isolation of the shared `oc-memory-daemon`.
 *
 * Several engine sessions with DIFFERENT identity (agent id, session key, gateway
 * token file, delegate-context file, gateway port, delegation depth, engine,
 * skill-train run id) talk to ONE in-process daemon concurrently through the real
 * stdio proxy. The daemon's own `process.env` is deliberately poisoned with
 * `LEAK-*` identity values: any code path that still reads `process.env` instead of
 * its per-connection `McpSessionContext` shows up as a `LEAK` in a gateway request.
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/mcpDaemonIsolation.test.ts
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { type IncomingHttpHeaders, type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, before, describe, test } from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'oc-daemon-iso-'))
const home = join(root, 'home')
mkdirSync(home, { recursive: true })
process.env.OPENCLAUDE_HOME = home

// Clean snapshot of the "container" env BEFORE the daemon process gets poisoned.
const baseEnv: NodeJS.ProcessEnv = {}
for (const [k, v] of Object.entries(process.env)) {
  if (v !== undefined && !k.startsWith('OPENCLAUDE_') && !k.startsWith('OC_')) baseEnv[k] = v
}
baseEnv.OPENCLAUDE_HOME = home

type Captured = { method: string; url: string; headers: IncomingHttpHeaders; body: string }

interface FakeGateway {
  readonly server: Server
  readonly port: number
  readonly seen: Captured[]
}

async function startFakeGateway(): Promise<FakeGateway> {
  const seen: Captured[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      })
      res.setHeader('content-type', 'application/json')
      if (req.url?.startsWith('/api/cron')) return void res.end(JSON.stringify({ jobs: [] }))
      if (req.url?.startsWith('/api/board')) return void res.end(JSON.stringify({ tickets: [] }))
      res.statusCode = 202
      res.end(JSON.stringify({ ok: true, jobId: 'job-1' }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { server, port: (server.address() as AddressInfo).port, seen }
}

interface SessionSpec {
  readonly name: string
  readonly agentId: string
  readonly sessionKey: string
  readonly token: string
  readonly delegateCtx: string
  readonly depth: number
  readonly engine: string
  readonly trainRunId?: string
}

function sessionEnv(spec: SessionSpec, gw: FakeGateway, socketPath: string): NodeJS.ProcessEnv {
  const tokenFile = join(root, `${spec.name}.token`)
  const ctxFile = join(root, `${spec.name}.delegate`)
  writeFileSync(tokenFile, `${spec.token}\n`)
  writeFileSync(ctxFile, `${spec.delegateCtx}\n`)
  return {
    ...baseEnv,
    OC_MCP_MEMORY_DAEMON_SOCKET: socketPath,
    OPENCLAUDE_AGENT_ID: spec.agentId,
    OPENCLAUDE_SESSION_KEY: spec.sessionKey,
    OPENCLAUDE_GATEWAY_PORT: String(gw.port),
    OPENCLAUDE_GATEWAY_TOKEN_FILE: tokenFile,
    OPENCLAUDE_DELEGATE_CONTEXT_FILE: ctxFile,
    OPENCLAUDE_DELEGATION_DEPTH: String(spec.depth),
    OPENCLAUDE_ENGINE: spec.engine,
    ...(spec.trainRunId ? { OPENCLAUDE_SKILL_TRAIN_RUN_ID: spec.trainRunId } : {}),
  }
}

type RpcMessage = { id?: number; result?: any; error?: any }

async function connectClient(env: NodeJS.ProcessEnv) {
  const { runStdioProxy } = await import('../stdioProxy.js')
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let exitCode: number | undefined
  const waiters = new Map<number, (m: RpcMessage) => void>()
  let buf = ''
  stdout.on('data', (c: Buffer) => {
    buf += c.toString('utf8')
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      const msg = JSON.parse(line) as RpcMessage
      if (msg.id !== undefined) waiters.get(msg.id)?.(msg)
    }
  })
  await runStdioProxy({
    env,
    cwd: root,
    stdin,
    stdout,
    // Must never be used: the daemon is already up, a fallback would fail the test.
    serverCmd: [process.execPath, '-e', 'process.exit(99)'],
    onExit: (code) => {
      exitCode = code
    },
  })
  let nextId = 1
  const rpc = (method: string, params: unknown): Promise<RpcMessage> =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const t = setTimeout(() => reject(new Error(`rpc ${method} timed out`)), 20_000)
      waiters.set(id, (m) => {
        clearTimeout(t)
        resolve(m)
      })
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  const init = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'iso-test', version: '1' },
  })
  assert.ok(init.result, `initialize failed: ${JSON.stringify(init)}`)
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  return {
    rpc,
    call: (name: string, args: Record<string, unknown>) => rpc('tools/call', { name, arguments: args }),
    toolNames: async () => ((await rpc('tools/list', {})).result.tools as Array<{ name: string }>).map((t) => t.name),
    exitCode: () => exitCode,
    async close() {
      stdin.end()
      for (let i = 0; i < 100 && exitCode === undefined; i++) await new Promise((r) => setTimeout(r, 20))
    },
  }
}

describe('oc-memory-daemon cross-session isolation', () => {
  let daemon: Awaited<ReturnType<typeof import('../daemon.js').startMemoryDaemon>> = null
  const socketPath = join(root, 'sock', 'mcp.sock')
  const gateways: FakeGateway[] = []

  before(async () => {
    const { startMemoryDaemon } = await import('../daemon.js')
    daemon = await startMemoryDaemon({ socketPath, idleExitMs: 0 })
    assert.ok(daemon, 'daemon must start')
    // Poison the daemon's own ambient env: a handler that falls back to process.env leaks.
    process.env.OPENCLAUDE_AGENT_ID = 'LEAK-AGENT'
    process.env.OPENCLAUDE_SESSION_KEY = 'LEAK-SESSION'
    process.env.OPENCLAUDE_GATEWAY_TOKEN = 'LEAK-TOKEN'
    process.env.OPENCLAUDE_GATEWAY_PORT = '1'
    process.env.OPENCLAUDE_SKILL_TRAIN_RUN_ID = 'LEAK-RUN'
    process.env.OPENCLAUDE_DELEGATION_DEPTH = '9'
    process.env.OPENCLAUDE_ENGINE = 'antigravity'
  })

  after(async () => {
    await daemon?.stop()
    for (const g of gateways) g.server.close()
    rmSync(root, { recursive: true, force: true })
  })

  test('concurrent sessions never see each other (or the daemon env) in gateway requests', async () => {
    const specs: SessionSpec[] = [
      { name: 'a', agentId: 'alpha', sessionKey: 'agent:alpha:A', token: 'tok-A', delegateCtx: 'ctx-A', depth: 0, engine: 'antigravity' },
      { name: 'b', agentId: 'beta', sessionKey: 'agent:beta:B', token: 'tok-B', delegateCtx: 'ctx-B', depth: 2, engine: 'grok' },
      { name: 'c', agentId: 'gamma', sessionKey: 'agent:gamma:C', token: 'tok-C', delegateCtx: 'ctx-C', depth: 1, engine: 'codex' },
      { name: 'd', agentId: 'delta', sessionKey: 'agent:delta:D', token: 'tok-D', delegateCtx: 'ctx-D', depth: 0, engine: 'zcode' },
    ]
    const gws = await Promise.all(specs.map(() => startFakeGateway()))
    gateways.push(...gws)
    const clients = await Promise.all(
      specs.map((spec, i) => connectClient(sessionEnv(spec, gws[i]!, socketPath))),
    )
    assert.equal(daemon!.connectionCount(), specs.length, 'one daemon, four live connections')

    const rounds = 12
    await Promise.all(
      clients.map(async (client, i) => {
        const spec = specs[i]!
        for (let r = 0; r < rounds; r++) {
          await Promise.all([
            client.call('send_to_agent', { agentId: 'target', message: `from ${spec.name} #${r}` }),
            client.call('list_reminders', {}),
            client.call('task_list', {}),
          ])
        }
      }),
    )

    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]!
      const seen = gws[i]!.seen
      assert.ok(seen.length >= rounds * 3, `${spec.name}: gateway saw ${seen.length} requests`)
      for (const req of seen) {
        const blob = JSON.stringify([req.url, req.headers, req.body])
        assert.ok(!blob.includes('LEAK'), `${spec.name} leaked daemon env: ${blob}`)
        assert.equal(req.headers.authorization, `Bearer ${spec.token}`, `${spec.name} auth`)
        for (const other of specs) {
          if (other.name === spec.name) continue
          assert.ok(!blob.includes(other.token) && !blob.includes(other.sessionKey) && !blob.includes(other.agentId), `${spec.name} saw ${other.name}'s identity: ${blob}`)
        }
      }
      const delegates = seen.filter((r) => r.url.endsWith('/delegate'))
      assert.equal(delegates.length, rounds)
      for (const d of delegates) {
        const body = JSON.parse(d.body) as Record<string, unknown>
        assert.equal(body.sourceAgent, spec.agentId)
        assert.equal(body.parentSessionKey, spec.sessionKey)
        assert.equal(d.headers['x-delegation-depth'], String(spec.depth))
        assert.equal(d.headers['x-openclaude-delegate-context'], spec.delegateCtx)
      }
      const board = seen.filter((r) => r.url.startsWith('/api/board'))
      assert.ok(board.length >= rounds)
    }
    await Promise.all(clients.map((c) => c.close()))
    assert.equal(daemon!.connectionCount(), 0, 'all sessions released on disconnect')
  })

  test('tool surface is per-connection: engine / train-run / depth gating does not bleed', async () => {
    const gw = await startFakeGateway()
    gateways.push(gw)
    const mk = (name: string, over: Partial<SessionSpec>) =>
      connectClient(
        sessionEnv(
          { name, agentId: name, sessionKey: `agent:${name}:S`, token: `t-${name}`, delegateCtx: `c-${name}`, depth: 0, engine: 'ccb', ...over },
          gw,
          socketPath,
        ),
      )
    const [agy, plain, train] = await Promise.all([
      mk('agy', { engine: 'antigravity' }),
      mk('plain', {}),
      mk('train', { trainRunId: 'run-train-1' }),
    ])
    const [agyTools, plainTools, trainTools] = await Promise.all([agy.toolNames(), plain.toolNames(), train.toolNames()])
    assert.ok(agyTools.includes('oc_bash'), 'antigravity session exposes oc_bash')
    assert.ok(!plainTools.includes('oc_bash'), 'non-antigravity session must not inherit oc_bash')
    assert.ok(!plainTools.includes('skill_propose'), 'normal session has no skill_propose')
    assert.ok(trainTools.includes('skill_propose'), 'train-run session exposes skill_propose')
    assert.ok(!trainTools.includes('skill_save'), 'train-run session loses skill_save')
    assert.ok(plainTools.includes('skill_save'), 'normal session keeps skill_save')

    // The train run id comes from THAT connection only.
    const [plainRes, trainRes] = await Promise.all([
      plain.call('skill_propose', { name: 'iso-skill', op: 'create', description: 'd', body: 'b', rationale: 'r' }),
      train.call('skill_propose', { name: 'iso-skill', op: 'create', description: 'd', body: 'b', rationale: 'r' }),
    ])
    assert.match(JSON.stringify(plainRes.result), /only available during a skill-training run/)
    assert.match(JSON.stringify(trainRes.result), /run run-train-1/)
    assert.doesNotMatch(JSON.stringify(trainRes.result), /LEAK/)
    await Promise.all([agy.close(), plain.close(), train.close()])
  })
})
