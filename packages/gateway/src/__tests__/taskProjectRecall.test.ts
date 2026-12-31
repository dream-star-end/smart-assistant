import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { after, test } from 'node:test'

Object.assign(process.env, {
  OC_USER_ID: '307', OC_PROJECT_CONTEXT: '1', OC_CONTEXT_FACADE: '1',
  OPENCLAUDE_V3_MASTER_BASE_URL: 'https://master.invalid', OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture',
})
const { ProjectMemoryLedger, ProjectMemoryDir } = await import('@openclaude/storage')
const { closeTaskboardDb, createProject, getTaskboardDb } = await import('../taskboard/db/index.js')
const { contextAuthorities } = await import('../contextAuthority.js')
const { taskProjectCandidates } = await import('../taskProjectRecall.js')
const { invalidateMemoryHints } = await import('../engine/memoryPromptPolicy.js')
const db = getTaskboardDb()
after(closeTaskboardDb)
const ledger = new ProjectMemoryLedger(db)
const projectId = createProject(db, { key: 'RECALL', name: 'one' }).id
const other = createProject(db, { key: 'ELSE', name: 'two' }).id
const dir = new ProjectMemoryDir(projectId)
const peerId = 'current-peer'
const sessionId = `agent:main:webchat:dm:${peerId}`
const binding = { userId: 'c:307', projectId, turnChatProjectId: 'current-chat', peerId }
const query = '帮我制作本周销售周报'
const load = () => taskProjectCandidates(sessionId, query, () => true, binding)

function begin(allowed = true) {
  return contextAuthorities.beginTurn({
    sessionId, agentId: 'main', chatProjectId: binding.turnChatProjectId,
    memoryPolicy: { allowed, reason: allowed ? 'on_demand_session' : 'explicit_ignore' },
    promptPrivacyFingerprint: 'fixture',
  })
}

async function add(slug: string, metadata: string, auto = false, board = projectId) {
  const result = await ledger.createCandidate({
    projectId: board, slug, actor: 'agent:main', auto,
    sourceAgent: 'main', sourceSession: auto ? 'agent:main:webchat:dm:origin' : null,
    content: `---\nname: ${slug}\ntype: project\n${metadata}\n---\nbody sentinel, not a summary\n`,
  })
  assert.ok(result.ok && result.official)
}

test('only current, authorized, matching official files contribute metadata; verify is live and batched', async t => {
  let sourceBoard = projectId
  let board = projectId
  let outage = false
  let replaceDuringCheck = false
  let calls = 0
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async (_url, init) => {
    calls++
    if (outage) return Response.json({}, { status: 503 })
    if (replaceDuringCheck) await writeFile(dir.officialFile('unnamed.md'), 'replacement')
    const { sessionIds } = JSON.parse(String(init?.body)) as { sessionIds: string[] }
    const scopes = Object.fromEntries(sessionIds.map(id => [
      id, { bound: true, boardProjectId: id === peerId ? board : sourceBoard },
    ]))
    return Response.json({ ok: true, scopes })
  }
  await add('weekly.md', 'description: 本周销售周报按地区分组', true)
  await add('unnamed.md', '')
  await add('old.md', 'expires: 2018-01-01')
  await add('retired.md', 'status: superseded')
  await add('changed.md', 'description: 不该出现')
  await add('another.md', 'description: 其他项目', false, other)
  await writeFile(dir.officialFile('changed.md'), 'new bytes')
  await writeFile(dir.officialFile('untracked.md'), '---\nname: forged\n---\nbody')
  assert.deepEqual(await load(), [])
  const denied = begin(false)
  assert.deepEqual(await load(), [])
  denied.end()
  const turn = begin()
  t.after(() => turn.end())
  assert.deepEqual(await taskProjectCandidates(sessionId, query, () => true, { ...binding, userId: '308' }), [])
  assert.deepEqual(await taskProjectCandidates(sessionId, query, () => true, { ...binding, turnChatProjectId: 'rebound' }), [])
  assert.equal(calls, 0)
  const rows = await load()
  assert.deepEqual(rows.map(item => item.row.file), ['project:weekly.md', 'project:unnamed.md'])
  assert.ok(rows[0]!.row.rank > 0)
  assert.equal(rows[1]!.row.hook, '')
  assert.doesNotMatch(JSON.stringify(rows), /sentinel|another|untracked|changed|retired|old\.md/)
  const before = calls
  const verify = () => Promise.all(rows.map(item => item.verify()))
  assert.deepEqual(await verify(), [true, true])
  assert.equal(calls - before, 1)
  binding.userId = '308'
  assert.deepEqual(await verify(), [false, false])
  binding.userId = 'c:307'
  sourceBoard = other
  assert.deepEqual(await verify(), [false, true])
  sourceBoard = projectId
  board = other
  assert.deepEqual(await verify(), [false, false])
  board = projectId
  outage = true
  assert.deepEqual(await verify(), [false, false])
  outage = false
  replaceDuringCheck = true
  assert.deepEqual(await verify(), [true, false])
  replaceDuringCheck = false
  const slug = 'weekly.md'
  assert.ok(ledger.deprecate({
    projectId, slug, expectedVersion: ledger.getOfficial(projectId, slug)!.version, actor: 'agent:main',
  }).ok)
  assert.deepEqual(await verify(), [false, false])
})

test('a candidate cannot survive a new submit, an index revocation or a stopped read', async t => {
  const original = globalThis.fetch
  let stop = false
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async () => Response.json({ ok: true, scopes: { [peerId]: { bound: true, boardProjectId: projectId } } })
  await add('current.md', 'description: 进度周报')
  const turn = begin()
  t.after(() => turn.end())
  const pick = async () => {
    const found = (await taskProjectCandidates(sessionId, query, () => !stop, binding))
      .find(item => item.row.file === 'project:current.md')
    assert.ok(found)
    return found
  }
  const item = await pick()
  turn.rotate()
  assert.equal(await item.verify(), false)
  const next = await pick()
  invalidateMemoryHints('main')
  assert.equal(await next.verify(), false)
  const last = await pick()
  stop = true
  assert.equal(await last.verify(), false)
})

test('5.3: a project rule is tied to its official version and the originating project, not a loose body', async t => {
  const original = globalThis.fetch
  let origin = projectId
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = async () => Response.json({ ok: true, scopes: {
    [peerId]: { bound: true, boardProjectId: projectId },
    'rule-source': { bound: true, boardProjectId: origin },
  } })
  const slug = 'budget53.md'
  const created = await ledger.createCandidate({
    projectId, slug, actor: 'agent:main', auto: true, sourceAgent: 'main',
    sourceSession: 'agent:main:webchat:dm:rule-source',
    content: '---\nname: 交付规范\ntype: project\ndescription: 多项交付约定\n---\n' +
      '- **预算报告**：预算金额统一使用万元。\n\nBodySentinel\n',
  })
  assert.ok(created.ok && created.official)
  const turn = begin()
  t.after(() => turn.end())
  const lookup = async () => (await taskProjectCandidates(sessionId, '请验证项目预算报告的金额', () => true, binding))
    .find(x => x.row.file === `project:${slug}`)
  const item = await lookup()
  assert.ok(item?.clause)
  assert.match(item.row.hook, /预算金额统一使用万元/)
  assert.doesNotMatch(JSON.stringify(item), /BodySentinel/)
  assert.equal(await item.verify(), true)
  origin = other
  assert.equal(await item.verify(), false)
  assert.equal(await lookup(), undefined)
  origin = projectId
  await writeFile(dir.officialFile(slug), 'new bytes')
  assert.equal(await item.verify(), false)
})
