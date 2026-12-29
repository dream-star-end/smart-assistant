import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const home = await mkdtemp(join(tmpdir(), 'oc-skill-proposal-'))
process.env.OPENCLAUDE_HOME = home
after(() => rm(home, { recursive: true, force: true }))

const { createMcpSessionContext } = await import('../sessionContext.js')
const { createMcpMemorySession } = await import('../memoryServerSession.js')
const { handleSkillPropose } = await import('../memoryServerSkills.js')
const session = createMcpMemorySession(createMcpSessionContext({
  OPENCLAUDE_HOME: home, OPENCLAUDE_AGENT_ID: 'main', OPENCLAUDE_SKILL_TRAIN_RUN_ID: 'test-run',
}))
const proposal = { name: 'workflow', op: 'update' as const, description: 'fresh', body: 'proposed', rationale: 'test' }

test('training pins a draft without a live write, rejects paid regression opt-in and refuses to rebase over an edit', async () => {
  const { skills, drafts } = session
  const meta = { name: proposal.name, description: 'before' }
  assert.ok((await skills.save(meta, 'manual')).ok)
  const invalid = await handleSkillPropose(session, {
    ...proposal,
    evals: { version: 1, autoRegression: true, cases: [{ id: 'receipt', prompt: 'read', assertions: ['one'] }] },
  })
  assert.ok('isError' in invalid && invalid.isError)
  assert.equal(await drafts.readDraft('test-run', meta.name), null)
  assert.ok(!('isError' in await handleSkillPropose(session, proposal)))
  const draft = await drafts.readDraft('test-run', meta.name)
  assert.ok(draft?.record.baseDigest)
  assert.equal(draft.record.baseVersion, '1.0.0')
  const live = await skills.view(meta.name)
  assert.ok(live && typeof live !== 'string' && live.body.trim() === 'manual')
  await skills.save(meta, 'newer')
  assert.ok('isError' in await handleSkillPropose(session, { ...proposal, body: 'new plan' }))
  assert.deepEqual(await drafts.readDraft('test-run', meta.name), draft)
})
