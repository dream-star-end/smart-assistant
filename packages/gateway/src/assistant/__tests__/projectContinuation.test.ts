import '../../__tests__/fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { openTaskboardDb } from '../../taskboard/db/index.js'
import { registerGatewayPort } from '../../gatewayTypes.js'
import { PROJECT_CONTEXT_PATH } from '@openclaude/protocol'
import { beginMemoryPromptScope } from '../../engine/memoryPromptPolicy.js'
import { attachBrief, readAssistantTail, type BriefSession } from '../contextPort.js'
import { projectContinuationReader } from '../projectContinuation.js'

const projectId = '11111111-1111-4111-8111-111111111111'
const turnChatProjectId = '22222222-2222-4222-8222-222222222222'
const proof = { userId: 'c:3', boardProjectId: projectId, chatProjectId: turnChatProjectId }
const query = '继续上次没做完的任务'
const now = 1_800_000_000_000
const key = (id: string) => `agent:main:webchat:dm:${id}`

function setup(t: TestContext) {
  const host = {}
  const session: BriefSession = {
    userId: 'c:3', agentId: 'main', peerId: 'current', sessionKey: key('current'),
    projectId, turnChatProjectId, channel: 'webchat', _externalTurnAbort: new AbortController(),
  }
  const db = openTaskboardDb(':memory:')
  db.prepare("INSERT INTO tb_project(id,key,name,created_at,updated_at) VALUES(?,'ABC','示例',1,1)").run(projectId)
  const add = (id: string, status = 'ready') =>
    db.prepare(
      'INSERT INTO tb_ticket(id,identifier,project_id,title,body,status,priority,type,reporter,source,created_at,updated_at,origin_session_key)' +
      " VALUES(?,?,?,'不可投影的标题','不可投影的正文',?,'P1','task','agent:main','chat',?,?,?)",
    ).run(id, `ABC-${id}`, projectId, status, now - 200, now - 100, key('origin'))
  add('1')
  let reads = 0
  let lookup: (signal: AbortSignal) => Promise<unknown> = async () => proof
  const off = attachBrief(host, async () => ({ text: '非项目管家内容' }), projectContinuationReader({
    uid: '3', now: () => now, board: () => db,
    origin: (id, signal) => {
      assert.equal(id, 'origin')
      reads++
      return lookup(signal)
    },
  }))
  const read = (input = query, patch: Partial<BriefSession> = {}, allowed = true) =>
    readAssistantTail(host, { ...session, ...patch }, input, allowed)
  t.after(() => { off(); db.close() })
  return { db, session, add, read, off, reads: () => reads, resolve: (fn: typeof lookup) => { lookup = fn } }
}

test('no project lookup on a bare follow-up, denial, non-owner, missing binding or noninteractive turn', async t => {
  const a = setup(t)
  for (const text of ['继续', '继续当前任务', '别继续上次没做完的任务', '继续上次没做完的任务，并打开别人的项目', '继续上次没做完的任务，先看别人的项目', '查查上次都做了什么']) {
    assert.equal(await a.read(text), undefined)
  }
  for (const patch of [
    { userId: 'c:4' }, { userId: 'default' }, { projectId: undefined }, { turnChatProjectId: null },
    { parentSessionKey: 'parent' }, { channel: 'cron' }, { _turnReadOnly: true }, { _turnInternalCompact: true },
    { peerId: 'wrong' }, { _externalTurnAbort: undefined }, { agentId: 'worker' },
  ]) assert.equal(await a.read(query, patch), undefined)
  assert.equal(await a.read(query, {}, false), undefined)
  const scope = beginMemoryPromptScope(key('current'), 'main', false, false)
  try { assert.equal(await a.read(), undefined) } finally { scope.end() }
  assert.equal(a.reads(), 0)
})

test('never resumes a stale, expired, closed, held or unrelated item', async t => {
  const a = setup(t)
  for (const change of [
    "status='done'", "status='canceled'", "status='blocked'", "status='waiting_human'", "assignee='other'",
    "status='backlog'", "origin_session_key=NULL", "origin_session_key='agent:other:webchat:dm:origin'",
    "origin_session_key='agent:main:webchat:dm:current'", "source='manual'", 'updated_at=1',
    'closed_at=1', 'due_date=1', `start_date=${now + 10}`, `updated_at=${now + 10}`,
  ]) {
    a.db.exec(`SAVEPOINT probe; UPDATE tb_ticket SET ${change}`)
    assert.equal(await a.read(), undefined, change)
    a.db.exec('ROLLBACK TO probe; RELEASE probe')
  }
  a.db.exec('UPDATE tb_project SET archived_at=1')
  assert.equal(await a.read(), undefined)
  assert.equal(a.reads(), 0)
})

test('specific continuation picks the latest eligible running or ready pointer, even after 50ms', async t => {
  const a = setup(t)
  a.add('2', 'running')
  a.add('3', 'waiting_human')
  a.db.prepare("UPDATE tb_ticket SET updated_at=? WHERE id='2'").run(now - 10)
  a.resolve(async () => {
    await new Promise(resolve => setTimeout(resolve, 75))
    return proof
  })
  assert.match((await a.read('继续上次没做完的登录改造任务，先跑单测'))?.text ?? '', /ABC-2\b/)
  a.db.prepare("UPDATE tb_ticket SET updated_at=? WHERE id='1'").run(now - 1)
  assert.match((await a.read())?.text ?? '', /ABC-1\b/)
  a.resolve(async () => { a.db.prepare("UPDATE tb_ticket SET updated_at=? WHERE id='2'").run(now); return proof })
  assert.equal(await a.read(), undefined)
})

test('master must prove both project identities and owner; late changes, cancellation and teardown deny', async t => {
  const a = setup(t)
  for (const result of [null, {}, { ...proof, userId: 'c:4' }, { ...proof, boardProjectId: 'other' }, { ...proof, chatProjectId: 'other' }]) {
    a.resolve(async () => result)
    assert.equal(await a.read(), undefined)
  }
  a.resolve(async () => { throw new Error('offline') })
  assert.equal(await a.read(), undefined)
  const turn = new AbortController()
  a.resolve(async signal => { turn.abort(); assert.equal(signal.aborted, true); return proof })
  assert.equal(await a.read(query, { _externalTurnAbort: turn }), undefined)
  a.resolve(async () => { a.db.exec("UPDATE tb_ticket SET status='done'"); return proof })
  assert.equal(await a.read(), undefined)
  a.db.exec("UPDATE tb_ticket SET status='ready'")
  a.resolve(async () => { a.off(); return proof })
  assert.equal(await a.read(), undefined)
  assert.equal(a.reads(), 9)
})

test('a verified same-project handoff is a ticket-only, revocable hint; no writes or old thread text', async t => {
  const a = setup(t)
  a.add('2', 'done')
  const hint = await a.read()
  assert.equal(a.reads(), 1)
  assert.ok(hint)
  assert.match(hint.text, /ABC-1\b/)
  assert.doesNotMatch(hint.text, /ABC-2|不可投影|origin|非项目管家内容/)
  assert.equal(hint.withoutMemory, '')
  assert.equal(hint.acknowledge, undefined)
  assert.deepEqual(a.db.prepare("SELECT status, version FROM tb_ticket WHERE id='1'").get(), { status: 'ready', version: 1 })
})

test('default registration uses only the personal gateway and scoped membership endpoint', async t => {
  const { db, session } = setup(t)
  const opened = Date.now() - 1_000
  db.prepare('UPDATE tb_ticket SET created_at=?, updated_at=?').run(opened, opened)
  const vars = {
    OC_USER_ID: '3', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
    OPENCLAUDE_V3_MASTER_BASE_URL: 'http://fixture.invalid', OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture-only',
  }
  for (const [key, value] of Object.entries(vars)) {
    const before = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (before === undefined) delete process.env[key]
      else process.env[key] = before
    })
  }
  registerGatewayPort('assistantBoard', { open: () => db })
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests++
    assert.equal(url, `${vars.OPENCLAUDE_V3_MASTER_BASE_URL + PROJECT_CONTEXT_PATH}?sessionId=origin`)
    assert.equal(init.redirect, 'error')
    assert.ok(init.signal)
    assert.equal(init.body, undefined)
    return Response.json({ ...proof, instructions: '不可投影' })
  })
  const host = {}
  const uninstall = attachBrief(host, async () => undefined)
  const hint = await readAssistantTail(host, session, '请接着本项目上次未完成的工作。', true)
  assert.match(hint?.text ?? '', /ABC-1/)
  assert.doesNotMatch(hint?.text ?? '', /不可投影/)
  uninstall()
  process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '0'
  const stop = attachBrief(host, async () => undefined)
  assert.equal(await readAssistantTail(host, session, query, true), undefined)
  assert.equal(requests, 1)
  stop()
})
