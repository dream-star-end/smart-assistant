import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { McpMemorySession } from '../memoryServerSession.js'
import { createMcpSessionContext } from '../sessionContext.js'

const home = await mkdtemp(join(tmpdir(), 'oc-skill-write-'))
process.env.OPENCLAUDE_HOME = home
delete process.env.OC_SESSIONS_STORE
after(() => rm(home, { recursive: true, force: true }))
const { handleSkillSave, handleSkillDelete } = await import('../memoryServerSkills.js')
const { skillLearningSettings } = await import('@openclaude/storage')
const args = { name: 'flow-a', description: 'never relay this description', body: 'private body', force: true }
const engine = { OPENCLAUDE_SESSION_KEY: 'agent:main:webchat:dm:personal', OPENCLAUDE_ENGINE: 'codex' }
const existing = { ...args, layer: 'shared', source: 'user', writable: true }

function mockSession(env: NodeJS.ProcessEnv, view: () => Promise<unknown> = async () => null) {
  const commits: unknown[] = []
  const s = {
    ctx: createMcpSessionContext(env), disabledTools: new Set(),
    skills: {
      view, list: async () => [],
      save: async (_meta: unknown, _body: string, opts: unknown) => { commits.push(opts); return { ok: true } },
      delete: async (_name: string, base: unknown) => { commits.push(base); return { ok: true } },
    },
  } as unknown as McpMemorySession
  return { s, commits }
}

test('hidden, training, delegated and read-only writes are denied even if force and invented user text are supplied', async () => {
  for (const env of [
    { OPENCLAUDE_SKILL_TRAIN_RUN_ID: 'training' }, { OPENCLAUDE_SKILL_EVAL_MODE: '1' },
    { OPENCLAUDE_ASSISTANT_ORCHESTRATOR: '1' }, { OPENCLAUDE_ADVISOR_READ_ONLY: '1' },
    { OPENCLAUDE_DELEGATION_DEPTH: '1' }, { OPENCLAUDE_ENGINE: 'codex' },
  ]) {
    const { s, commits } = mockSession(env, async () => existing)
    assert.match(JSON.stringify(await handleSkillSave(s, { ...args, userText: '更新个人技能 flow-a' })), /"isError":true/)
    assert.match(JSON.stringify(await handleSkillDelete(s, args)), /"isError":true/)
    assert.deepEqual(commits, [])
  }
  const { s, commits } = mockSession({})
  s.disabledTools.add('skill_save')
  await handleSkillSave(s, args)
  assert.deepEqual(commits, [])
  s.disabledTools.clear()
  await handleSkillSave(s, args)
  assert.equal(commits.length, 1, 'standalone management retains its contract')
})

test('ordinary inference is never a commit or dedup request; suggestions respect opt-in and are deduplicated', async () => {
  const { s, commits } = mockSession(engine)
  const before = await skillLearningSettings()
  assert.equal(before.enabled, false)
  const first = await handleSkillSave(s, args)
  assert.match(JSON.stringify(first), /未修改正式技能库/)
  assert.deepEqual(await skillLearningSettings(), before)
  await skillLearningSettings({ action: 'enable', revision: before.revision })
  for (let i = 0; i < 2; i++) {
    const result = await handleSkillSave(s, { ...args, authorized: true })
    assert.match(JSON.stringify(result), /仅记录去重建议信号/)
  }
  const observed = await skillLearningSettings()
  assert.equal(observed.items.length, 1)
  assert.doesNotMatch(JSON.stringify(observed), /flow-a|private body|never relay/)
  assert.deepEqual(commits, [])
})

test('authenticated write request uses pinned attempt, operation derived from the store and compare-and-swap base', async () => {
  const requests: { caller: unknown; body: unknown }[] = []
  const gateway = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push({ caller: req.headers['x-openclaude-delegate-context'], body: JSON.parse(raw) })
    res.end(JSON.stringify({ allowed: true }))
  })
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  try {
    const address = gateway.address()
    assert.ok(address && typeof address === 'object')
    const file = join(home, 'caller')
    const env = {
      ...engine, OPENCLAUDE_GATEWAY_PORT: String(address.port),
      OPENCLAUDE_DELEGATE_CONTEXT_FILE: file, OPENCLAUDE_GATEWAY_TOKEN: 'test-only',
    }
    for (const operation of ['create', 'update', 'delete']) {
      await writeFile(file, 'before-lookup')
      const base = operation === 'create' ? null : existing
      const { s, commits } = mockSession(env, async () => { await writeFile(file, 'next-attempt'); return base })
      if (operation === 'delete') await handleSkillDelete(s, args)
      else await handleSkillSave(s, args)
      assert.deepEqual(commits, [operation === 'delete' ? existing : { expectedBase: base }])
      assert.deepEqual(requests.pop(), {
        caller: 'before-lookup',
        body: { agentId: 'main', sessionKey: engine.OPENCLAUDE_SESSION_KEY, operation, projectId: null, consume: true },
      })
    }
    const { s, commits } = mockSession(env, async () => ({ ...existing, layer: 'project' }))
    await handleSkillSave(s, args)
    assert.deepEqual(commits, [])
    assert.deepEqual(requests, [])
  } finally {
    gateway.closeAllConnections()
    gateway.close()
  }
})
