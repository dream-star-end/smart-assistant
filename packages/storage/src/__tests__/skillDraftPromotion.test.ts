import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const home = await mkdtemp(join(tmpdir(), 'oc-skill-promotion-'))
process.env.OPENCLAUDE_HOME = home
after(() => rm(home, { recursive: true, force: true }))

const { buildUserSkillStore } = await import('../skillStore.js')
const { SkillDraftStore } = await import('../skillDraftStore.js')
const { listArchivedSkills } = await import('../contextArchive/skillArchive.js')
const { paths } = await import('../paths.js')
const store = buildUserSkillStore()
const drafts = new SkillDraftStore()
const cases = (prompt: string, autoRegression = false) => JSON.stringify({
  version: 1, autoRegression, cases: [{ id: 'order', prompt, assertions: ['only one receipt'] }],
})
const file = 'evals/evals.json'

async function view(name: string) {
  const row = await store.view(name)
  assert.ok(row && typeof row !== 'string')
  return row
}

async function stage(name: string, op: 'update' | 'delete' = 'update') {
  const meta = { name, description: 'orders', tags: ['alias:receipts'] }
  assert.ok((await store.save(meta, 'original', { agentIds: ['main', 'office'] })).ok)
  assert.ok((await store.saveAuxFile(name, file, cases('old'))).ok)
  const baseSkill = await view(name)
  const draft = { runId: name, op, meta, body: 'proposal', evalsJson: cases('new'), baseSkill }
  assert.ok((await drafts.writeDraft(draft)).ok)
  return draft
}

test('confirmed merge binds body and evals to a single version, preserving actual scope on restore', async () => {
  const name = 'orders'
  await stage(name)
  assert.ok((await drafts.mergeDraft(name, name)).ok)
  assert.equal(await drafts.readDraft(name, name), null)
  const next = await view(name)
  assert.equal(next.version, '1.0.1')
  assert.equal(next.body.trim(), 'proposal')
  assert.deepEqual(next.tags, ['alias:receipts'])
  assert.equal(JSON.parse(String(await store.view(name, file))).cases[0].prompt, 'new')
  assert.ok((await store.setAgentScope(name, ['main'])).ok)
  assert.ok((await store.restore(name, '1.0.0')).ok)
  const restored = await view(name)
  assert.equal(restored.version, '1.0.2')
  assert.equal(restored.body.trim(), 'original')
  assert.deepEqual(restored.agentIds, ['main'])
  assert.equal(JSON.parse(String(await store.view(name, file))).cases[0].prompt, 'old')
})

test('restore refuses to overwrite manually revised test cases', async () => {
  const name = 'review-cases'
  await stage(name)
  assert.ok((await drafts.mergeDraft(name, name)).ok)
  await store.saveAuxFile(name, file, cases('handwritten'))
  assert.equal((await store.restore(name, '1.0.0')).ok, false)
  assert.equal((await view(name)).body.trim(), 'proposal')
  assert.equal(await store.view(name, file), cases('handwritten'))
})

test('create pins absence; previous unpinned records and changed draft inputs cannot publish', async () => {
  const name = 'new-order'
  const draft = { runId: name, op: 'create' as const, meta: { name, description: 'draft' }, body: 'candidate' }
  assert.ok((await drafts.writeDraft(draft)).ok)
  assert.equal((await drafts.mergeDraft(name, name)).ok, false)
  assert.equal(await store.view(name), null)
  await drafts.deleteDraft(name, name)
  await drafts.writeDraft({ ...draft, baseSkill: null })
  await store.save(draft.meta, 'manual')
  assert.equal((await drafts.mergeDraft(name, name)).ok, false)
  assert.equal((await view(name)).body.trim(), 'manual')
  await store.delete(name)
  assert.ok((await drafts.mergeDraft(name, name)).ok)
  assert.equal((await view(name)).body.trim(), 'candidate')
})

test('draft revisions keep the original pin and reject later scope, attachment and same-version body changes', async () => {
  for (const change of ['scope', 'attachment', 'body']) {
    const name = 'stale-' + change
    const draft = await stage(name)
    const first = await drafts.readDraft(name, name)
    if (change === 'scope') await store.setAgentScope(name, [])
    if (change === 'attachment') await store.saveAuxFile(name, 'references/rule.md', 'updated')
    if (change === 'body') await store.save({ ...draft.meta, version: '1.0.0' }, 'manual')
    const changed = await view(name)
    assert.equal((await drafts.writeDraft({ ...draft, baseSkill: changed })).ok, false)
    assert.ok((await drafts.writeDraft({ ...draft, baseSkill: undefined, body: 'revised' })).ok)
    assert.equal((await drafts.mergeDraft(name, name)).ok, false)
    assert.equal((await drafts.readDraft(name, name))?.record.baseDigest, first?.record.baseDigest)
    assert.deepEqual(await view(name), changed)
  }
})

test('failed evaluation snapshot write leaves the active revision and the proposed draft intact', async () => {
  const name = 'blocked-write'
  const draft = await stage(name)
  await mkdir(join(draft.baseSkill.path, 'history', '1.0.0.evals.json'), { recursive: true })
  assert.equal((await drafts.mergeDraft(name, name)).ok, false)
  assert.equal((await view(name)).rawContent, draft.baseSkill.rawContent)
  assert.equal(await store.view(name, file), cases('old'))
  assert.equal((await drafts.readDraft(name, name))?.evalsJson, cases('new'))
})

test('torn draft sidecars cannot silently drop or replace eval cases', async () => {
  const name = 'torn'
  await stage(name)
  await writeFile(join(paths.skillDraftRunDir(name), name, 'evals.json'), cases('tampered'))
  assert.equal((await drafts.mergeDraft(name, name)).ok, false)
  assert.equal((await view(name)).version, '1.0.0')
  assert.equal(await store.view(name, file), cases('old'))
})

test('concurrent proposals against one version cannot both publish', async () => {
  const name = 'concurrent'
  const draft = await stage(name)
  await drafts.writeDraft({ ...draft, runId: 'other', body: 'competing' })
  const results = await Promise.all([drafts.mergeDraft(name, name), drafts.mergeDraft('other', name)])
  assert.equal(results.filter(r => r.ok).length, 1)
  assert.equal((await view(name)).version, '1.0.1')
})

test('reviewed delete archives the authorized item without deleting another agent’s same-name skill', async () => {
  const name = 'archivable'
  await stage(name, 'delete')
  const other = join(paths.agentSkillsDir('office'), name)
  await mkdir(other, { recursive: true })
  await writeFile(join(other, 'SKILL.md'), 'private original')
  assert.ok((await drafts.mergeDraft(name, name)).ok)
  const archived = await listArchivedSkills(paths.sharedSkillsDir)
  assert.ok(archived.some(entry => entry.name === name && entry.reason === 'reviewed_skill_draft'))
  assert.equal(await readFile(join(other, 'SKILL.md'), 'utf8'), 'private original')
})

test('compare-and-write rechecks creation, content and scope under the same lock as manual writes', async () => {
  const name = 'compare'
  const meta = { name, description: 'subject' }
  const both = await Promise.all(['one', 'two'].map(body => store.save(meta, body, { expectedBase: null })))
  assert.equal(both.filter(item => item.ok).length, 1)
  const first = await view(name)
  assert.ok((await store.save(meta, 'manual', { expectedBase: first })).ok)
  assert.equal((await store.delete(name, first)).ok, false)
  assert.equal((await store.save(meta, 'overwrite', { expectedBase: first })).ok, false)
  const second = await view(name)
  await store.setAgentScope(name, [])
  assert.equal((await store.delete(name, second)).ok, false)
  assert.ok((await store.delete(name, await view(name))).ok)
})
