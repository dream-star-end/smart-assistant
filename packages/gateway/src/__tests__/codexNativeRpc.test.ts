import assert from 'node:assert/strict'
import childProcess, { type SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleCodexNative } from '../codexNativeHandler.js'
import { PassThrough, Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { withCodexNativeRpc, type CodexNativeRpc } from '../engine/codexNativeRpc.js'

const home = '/home/agent/.codex'
const cwd = '/home/agent/.openclaude/workspace'
type Frame = { id: number; method: string; params: Record<string, unknown> }

function peer(t: TestContext, onRequest: (req: Frame, output: PassThrough) => void, reportHome = home) {
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout })
  const writes: Frame[] = []
  const launches: Array<{ command: string; args: string[]; options: SpawnOptions }> = []
  t.mock.method(childProcess, 'spawn', (command: string, args: string[], options: SpawnOptions) => {
    launches.push({ command, args, options })
    return child
  })
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    child.emit('close')
  })
  stdin.on('data', (chunk: Buffer) => {
    const msg: Frame = JSON.parse(chunk.toString())
    writes.push(msg)
    if (msg.method === 'initialize') {
      stdout.write(JSON.stringify({ id: msg.id, result: { codexHome: reportHome } }) + '\n')
    } else if (msg.method !== 'initialized') onRequest(msg, stdout)
  })
  return { child, launches, writes }
}

test('catalog runs only in the managed volume with fixed relay, no inherited secrets or project startup', async t => {
  const { child, launches, writes } = peer(t, ({ id }, output) => {
    output.write('{"method":"skills/changed"}\n')
    const row = Buffer.from(JSON.stringify({ id, result: '示例' }) + '\n')
    output.write(row.subarray(0, -5))
    output.write(row.subarray(-5))
  })
  await withCodexNativeRpc(cwd, async rpc => {
    assert.equal(await rpc('plugin/list', { cwds: ['/elsewhere'], marketplaceKinds: ['local'] }), '示例')
    await rpc('mcpServerStatus/list', { serverName: 'other' })
    await assert.rejects(rpc('thread/start' as Parameters<CodexNativeRpc>[0], {}), /METHOD_DENIED/)
    await assert.rejects(rpc('app/list', { threadId: 'private' }), /METHOD_DENIED/)
    await assert.rejects(rpc('config/value/write', { keyPath: 'mcp_servers', value: true }), /METHOD_DENIED/)
    await assert.rejects(rpc('config/value/write', {
      keyPath: 'plugins."example@openai-curated".enabled', value: true, filePath: '/x',
    }), /METHOD_DENIED/)
  })
  assert.equal(launches.length, 1)
  const { command, args, options } = launches[0]
  assert.equal(command, '/usr/local/bin/codex')
  assert.ok(args.includes('chatgpt_base_url="http://127.0.0.1:18789/internal/v3/codex-relay/backend-api/codex"'))
  assert.ok(args.includes('features.hooks=false'))
  assert.ok(args.includes('mcp_servers={}'))
  assert.equal(options.cwd, '/')
  assert.deepEqual(Object.keys(options.env ?? {}).sort(), ['CODEX_HOME', 'GIT_TERMINAL_PROMPT', 'HOME', 'LANG', 'PATH'])
  assert.deepEqual(writes.map(m => m.method), ['initialize', 'initialized', 'plugin/list', 'mcpServerStatus/list'])
  assert.deepEqual(writes[2].params, { cwds: [cwd], marketplaceKinds: ['local'] })
  assert.equal(writes[3].params.serverName, 'codex_apps')
  assert.equal(child.stdin.writableEnded, true)
})

test('rejects project cwd, missing managed HOME and a mismatched initialize result', async t => {
  const { launches, writes } = peer(t, () => assert.fail(), '/wrong')
  const run = () => Promise.resolve('unreachable')
  await assert.rejects(withCodexNativeRpc('/tmp', run), /UNAVAILABLE/)
  delete process.env.CODEX_HOME
  await assert.rejects(withCodexNativeRpc(cwd, run), /UNAVAILABLE/)
  assert.equal(launches.length, 0)
  process.env.CODEX_HOME = home
  await assert.rejects(withCodexNativeRpc(cwd, run), /UNAVAILABLE/)
  assert.deepEqual(writes.map(m => m.method), ['initialize'])
})

test('a reverse request cannot consume a pending response ID or obtain an automatic approval', async t => {
  const { writes } = peer(t, ({ id }, output) => {
    output.write(JSON.stringify({ id, method: 'mcpServer/elicitation/request', params: {} }) + '\n')
  })
  await assert.rejects(withCodexNativeRpc(cwd, rpc => rpc('plugin/install', {})), /APPROVAL_REQUIRED/)
  assert.deepEqual(writes.map(m => m.method), ['initialize', 'initialized', 'plugin/install'])
})

test('correlates replies by ID and redacts raw backend error details without retrying', async t => {
  const { writes } = peer(t, ({ id, method }, output) => {
    if (method !== 'skills/list') return
    output.write(JSON.stringify({ id, result: { data: [] } }) + '\n' +
      JSON.stringify({ id: id - 1, error: { message: 'sensitive upstream details' } }) + '\n')
  })
  await withCodexNativeRpc(cwd, async rpc => {
    const [first, second] = await Promise.allSettled([rpc('app/list', {}), rpc('skills/list', {})])
    assert.equal(first.status, 'rejected')
    assert.equal(first.reason.message, 'CODEX_NATIVE_RPC_ERROR')
    assert.deepEqual(second, { status: 'fulfilled', value: { data: [] } })
  })
  assert.equal(writes.length, 4)
})

test('bounds unterminated frames', async t => {
  peer(t, (_req, output) => { output.write('a'.repeat(4 * 1024 * 1024 + 1)) })
  await assert.rejects(withCodexNativeRpc(cwd, rpc => rpc('plugin/list', {})), /LIMIT/)
})

test('rejects an unresponsive peer at the deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { child } = peer(t, () => { t.mock.timers.tick(20_001) })
  await assert.rejects(withCodexNativeRpc(cwd, rpc => rpc('skills/list', {})), /TIMEOUT/)
  assert.equal(child.stdin.writableEnded, true)
})

test('a pending POST excludes only another POST, not a connections GET', async t => {
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const writer = peer(t, () => entered())
  async function request(method: 'POST' | 'GET') {
    const body = { confirmed: true, action: 'skill', id: 'a'.repeat(64), enabled: false }
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method, headers: { 'content-type': 'application/json' },
      url: method === 'POST' ? '/api/codex-native' : '/api/codex-native?view=connections',
    })
    const res = { end() {} } as unknown as ServerResponse
    await handleCodexNative(req as unknown as IncomingMessage, res)
    return res.statusCode
  }
  const pending = request('POST')
  try {
    await started
    assert.equal(await request('POST'), 409)
    peer(t, ({ id }, output) => output.write(`${JSON.stringify({ id, result: { data: [] } })}\n`))
    assert.equal(await request('GET'), 200)
  } finally {
    writer.child.emit('close')
    await pending
  }
})

test('studio toggles are restricted to four exact adapter keys, never an arbitrary local marketplace', async t => {
  const { writes } = peer(t, ({ id }, out) => {
    out.write(JSON.stringify({ id, result: { status: 'ok' } }) + '\n')
  })
  await withCodexNativeRpc(cwd, async rpc => {
    const set = (id: string) => rpc('config/value/write', { keyPath: 'plugins."' + id + '".enabled', value: true })
    for (const name of ['product-design', 'data-analytics', 'creative-production', 'clarvy-svg-3d']) {
      await set(name + '@clarvy-studio')
    }
    for (const id of ['other@clarvy-studio', 'data-analytics@other', 'product-design@clarvy-studio/extra']) {
      await assert.rejects(set(id), /METHOD_DENIED/)
    }
  })
  assert.equal(writes.filter(r => r.method === 'config/value/write').length, 4)
})
