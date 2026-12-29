import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sha256Hex } from '@openclaude/kernel'
import {
  getSessionsDb, indexTurn, loadAutoDreamQueue, MemoryDir, recordAutoDreamSuccessfulSession,
} from '@openclaude/storage'
import { forgetMemoryOrigin, rememberMemoryOrigin, retireMemorySource, verifiedMemoryOrigin } from '../memoryProvenance.js'

const uid = '307'
const tenant = `c:${uid}`
const file = 'layout.md'
const personal = { bound: false, boardProjectId: null }
const project = { bound: true, boardProjectId: 'board' }

async function fixture(id: string, body: (params: {
  peer: string
  source: Awaited<ReturnType<typeof loadAutoDreamQueue>>['sources'][number]
  dir: MemoryDir
  content: string
  read: (owner?: string) => ReturnType<typeof verifiedMemoryOrigin>
  calls: string[]
}) => Promise<void>) {
  const peer = `peer-${id}`
  const session = `agent:${id}:webchat:dm:${peer}`
  const text = '以后每份周报先写结论再列证据'
  await indexTurn(session, 1, text, 'done')
  await recordAutoDreamSuccessfulSession({
    agentId: id, sessionId: session, channel: 'webchat', completedAt: Date.now(),
    source: { userId: 'default', projectId: null, turnIdx: 1, userHash: sha256Hex(text), peerId: peer },
  })
  const { sources } = await loadAutoDreamQueue({ agentId: id, userId: 'default', afterSeq: 0, limit: 1 })
  const source = sources[0]!
  assert.equal(source.peerId, peer)
  const dir = new MemoryDir(id)
  const note = '---\nname: 周报排版\ndescription: 排版顺序\ntype: feedback\n---\n周报结论置顶'
  assert.ok((await dir.applyAutoAdds({ creates: [{ file, content: note }] })).ok)
  const content = (await dir.read(file))!.content
  const read = (owner = 'default') => verifiedMemoryOrigin(owner, id, file, content)
  const env = {
    OC_USER_ID: uid, OPENCLAUDE_V3_MASTER_BASE_URL: 'https://master.invalid',
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture',
  }
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const)
  const network = globalThis.fetch
  const calls: string[] = []
  try {
    Object.assign(process.env, env)
    globalThis.fetch = async (_url, init) => {
      calls.push(String(init?.body))
      return Response.json({ ok: true, scopes: { [peer]: personal } })
    }
    await body({ source, peer, dir, content, read, calls })
  } finally {
    globalThis.fetch = network
    for (const [key, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
  }
}

test('managed default is a tenant alias, not a grant or a local sidebar lookup', async () => {
  const id = 'origin-managed'
  await fixture(id, async ({ peer, source, dir, content, read, calls }) => {
    await rememberMemoryOrigin('default', id, file, content, source, new Map([[peer, personal]]))
    assert.equal(calls.length, 0, 'use the batch instead of one RPC per new note')
    const db = await getSessionsDb()
    assert.deepEqual(db.prepare('SELECT owner_id FROM memory_note_origins WHERE agent_id=?').get(id),
      { owner_id: tenant })
    for (const owner of ['default', uid, tenant]) {
      assert.deepEqual(await read(owner), { sourceSessionId: peer, sourceSessionVerified: true })
    }
    assert.equal(calls.length, 3)
    assert.deepEqual(JSON.parse(calls[0]!), { action: 'dream_scope', sessionIds: [peer] })
    assert.deepEqual(await read('c:308'), {})
    assert.deepEqual(await verifiedMemoryOrigin(tenant, id, file, `${content}edited`), {})
    await retireMemorySource('c:308', peer)
    await rememberMemoryOrigin('c:308', id, file, content, source, new Map())
    assert.equal(calls.length, 3)
    assert.ok((await read()).sourceSessionVerified)
    await retireMemorySource(uid, peer)
    assert.deepEqual(await read(), {})
    assert.equal(await dir.read(file), null)
    assert.ok(await dir.readPaused(file))
  })
})

test('unavailable master hides the citation, never deletes a note; cannot rely on stale local ownership', async () => {
  const id = 'origin-unavailable'
  await fixture(id, async ({ peer, source, dir, content, read, calls }) => {
    const db = await getSessionsDb()
    db.prepare('INSERT INTO client_sessions(id,user_id,agent_id,created_at,last_at,updated_at) VALUES (?,?,?,1,1,1)')
      .run(peer, tenant, id)
    await rememberMemoryOrigin('default', id, file, content, source, null)
    assert.equal(calls.length, 0)
    const success = globalThis.fetch
    globalThis.fetch = async () => Response.json({}, { status: 503 })
    assert.deepEqual(await read(), {})
    await rememberMemoryOrigin(tenant, id, file, content, source)
    assert.ok(await dir.read(file))
    globalThis.fetch = async () => Response.json({ ok: true, scopes: { [peer]: project } })
    assert.deepEqual(await read(), {})
    globalThis.fetch = success
    assert.ok((await read()).sourceSessionVerified)
    globalThis.fetch = async (...args) => {
      await forgetMemoryOrigin(id, file)
      return success(...args)
    }
    assert.deepEqual(await read(), {}, 'revocation while awaiting scope invalidates the earlier record')
  })
})

for (const kind of ['project', 'missing']) {
  test(`a confirmed ${kind} at commit withdraws the unchanged derived note`, async () => {
    const id = `origin-${kind}`
    await fixture(id, async ({ peer, source, dir, content, read, calls }) => {
      const scopes = kind === 'project' ? new Map([[peer, project]]) : new Map()
      await rememberMemoryOrigin('default', id, file, content, source, scopes)
      assert.equal(await dir.read(file), null)
      assert.ok(await dir.readPaused(file))
      assert.deepEqual(await read(), {})
      assert.equal(calls.length, 0)
    })
  })
}

test('neither an unbound master nor standalone default may infer the owner', async () => {
  const id = 'origin-unbound'
  await fixture(id, async ({ peer, source, dir, content, read, calls }) => {
    const scopes = new Map([[peer, personal]])
    Reflect.deleteProperty(process.env, 'OC_USER_ID')
    await rememberMemoryOrigin('default', id, file, content, source, scopes)
    process.env.OC_USER_ID = uid
    assert.deepEqual(await read(), {})
    const base = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
    Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
    await rememberMemoryOrigin('default', id, file, content, source)
    assert.deepEqual(await read(), {})
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = base
    assert.deepEqual(await read(), {})
    assert.ok(await dir.read(file))
    assert.equal(calls.length, 0)
  })
})
