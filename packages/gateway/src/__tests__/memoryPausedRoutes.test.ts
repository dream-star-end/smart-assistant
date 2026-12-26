import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { it } from 'node:test'
import { KernelFileLockBusyError, MemoryBarrierTimeoutError, MemoryDir } from '@openclaude/storage'
import { handleMemory, handleMemoryFile, type AgentHandlersHost } from '../agentHandlers.js'
import { installMemoryControlsPort } from '../memoryTurnObserver.js'
installMemoryControlsPort()

interface Reply {
  status: number
  data: {
    file?: string; version?: string; content?: string; paused?: boolean; removed?: boolean
    files?: Array<{ file: string; paused: boolean; version: string; sourceSessionId?: string }>
    kind?: string; sourceSessionId?: string; error?: string; code?: string; retryable?: boolean
  }
}

async function call(method: string, file?: string, body?: unknown, query = '', agentId = 'main'): Promise<Reply> {
  let reply: Reply | undefined
  const url = '/api/agents/' + agentId + '/memory/' + (file ? 'files/' + file : 'memory') + query
  const req = { url, method } as IncomingMessage
  const res = {} as ServerResponse
  const host = {
    getUserId: () => 'test-user',
    readJsonBody: async () => body,
    sendJson: (_res: ServerResponse, status: number, data: Reply['data']) => { reply = { status, data } },
    sendError: (_res: ServerResponse, status: number, error: string) => { reply = { status, data: { error } } },
  } as unknown as AgentHandlersHost
  if (file) await handleMemoryFile.call(host, req, res, agentId, file)
  else await handleMemory.call(host, req, res, agentId, 'memory')
  assert.ok(reply)
  return reply
}

const paused = '?view=paused'
const content = '---\nname: 口味\nsource_session_id: fake-session\n---\n偏爱清淡'

it('a transient turn barrier is retryable, not a version conflict or an ordinary PUT', async t => {
  const file = 'busy.md'
  const md = new MemoryDir('main')
  const saved = await md.write(file, content)
  assert.ok(saved.ok)
  t.mock.method(MemoryDir.prototype, 'changeState', async () => { throw new KernelFileLockBusyError() })
  t.mock.method(MemoryDir.prototype, 'listPaused', async () => { throw new MemoryBarrierTimeoutError('busy') })
  for (const reply of [
    await call('PUT', file, { action: 'pause', version: 'state:' + saved.version }),
    await call('GET', undefined, undefined, paused),
  ]) {
    assert.equal(reply.status, 423)
    assert.equal(reply.data.code, 'memory_busy')
    assert.equal(reply.data.retryable, true)
  }
  assert.deepEqual(await md.read(file), { content, version: saved.version })
})

it('paused management is explicit, main-only and never uses forged frontmatter as the origin', async () => {
  const file = 'flavour.md'
  const md = new MemoryDir('main')
  const saved = await md.write(file, content)
  assert.ok(saved.ok)
  const version = 'state:' + saved.version
  const original = await call('GET', file)
  assert.equal(original.data.content, content)
  assert.equal(original.data.paused, false)
  assert.equal(original.data.sourceSessionId, undefined)
  assert.equal((await call('GET', file, undefined, paused)).status, 404)
  assert.equal((await call('GET', undefined, undefined, paused, 'other')).status, 404)
  assert.equal((await call('GET', file, undefined, paused, 'other')).status, 404)
  assert.equal((await call('PUT', file, { action: 'pause', version }, '', 'other')).status, 404)
  const pause = await call('PUT', file, { action: 'pause', version })
  assert.equal(pause.status, 200)
  assert.equal(pause.data.paused, true)
  assert.equal((await call('GET', file)).status, 404)
  assert.equal((await call('DELETE', file)).status, 404)
  assert.equal((await call('PUT', file, { content: '新内容' })).status, 409)
  const listing = await call('GET', undefined, undefined, paused)
  assert.equal(listing.data.kind, 'paused')
  const row = listing.data.files?.find(f => f.file === file)
  assert.ok(row?.paused)
  assert.equal(row.version, saved.version)
  assert.equal(row.sourceSessionId, undefined)
  const detail = await call('GET', file, undefined, paused)
  assert.equal(detail.data.content, content)
  assert.equal(detail.data.paused, true)
  assert.equal(detail.data.sourceSessionId, undefined)
  assert.equal(detail.data.version, saved.version)
  assert.equal((await call('PUT', file, { action: 'resume', version: 'state:0123456789abcdef' })).status, 409)
  const resumed = await call('PUT', file, { action: 'resume', version })
  assert.equal(resumed.status, 200)
  assert.equal(resumed.data.paused, false)
  assert.equal((await md.read(file))?.content, content)
  assert.equal((await call('PUT', file, { action: 'forget-paused', version })).status, 404)
  assert.equal((await call('PUT', file, { action: 'pause', version })).status, 200)
  const forgotten = await call('PUT', file, { action: 'forget-paused', version })
  assert.equal(forgotten.status, 200)
  assert.equal(forgotten.data.removed, true)
  assert.equal((await call('GET', file, undefined, paused)).status, 404)
  assert.equal(await md.read(file), null)
})

it('malformed actions, missing CAS, ambiguous views and mixed edits are rejected without emptying the file', async () => {
  const file = 'untouched.md'
  const md = new MemoryDir('main')
  const saved = await md.write(file, content)
  assert.ok(saved.ok)
  const version = 'state:' + saved.version
  for (const body of [
    {}, { action: 'pause' }, { action: 'pause', version: saved.version }, { action: 'pause', version: 'state:' },
    { action: 'typo', version }, { action: null, version }, { version }, { content: '', version },
    { action: 'pause', version, content: 'override' }, { action: 'pause', version, description: 'override' },
  ]) {
    assert.equal((await call('PUT', file, body)).status, 400)
  }
  assert.equal((await call('GET', file, undefined, '?view=paused&view=paused')).status, 400)
  assert.equal((await call('GET', file, undefined, '?view=bogus')).status, 400)
  assert.equal((await call('DELETE', file, undefined, paused)).status, 400)
  assert.equal((await call('PUT', '../untouched.md', { action: 'pause', version })).status, 400)
  assert.deepEqual(await md.read(file), { content, version: saved.version })
})
