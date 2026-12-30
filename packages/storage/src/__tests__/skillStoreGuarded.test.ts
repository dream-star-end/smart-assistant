import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { SkillSaveOptions } from '../skillStore.js'

const previous = process.env.OPENCLAUDE_HOME
const home = mkdtempSync(join(tmpdir(), 'managed-skills-'))
process.env.OPENCLAUDE_HOME = home
after(() => {
  if (previous === undefined) delete process.env.OPENCLAUDE_HOME
  else process.env.OPENCLAUDE_HOME = previous
  rmSync(home, { recursive: true, force: true })
})

const { SkillStore, SKILL_AGENT_SCOPE_FILE } = await import('../skillStore.js')
const sharedDir = join(home, 'skills')
const main = new SkillStore('main', { sharedDir })
const other = new SkillStore('other', { sharedDir })
const accept: NonNullable<SkillSaveOptions['commitManaged']> = (_, publish) => {
  publish()
  return true
}
const create = { agentIds: ['main'], expectedBase: null, commitManaged: accept }
const guide = (name: string) => ({ name, description: 'Review a recurring reconciliation workflow' })
const doc = async (name: string) => {
  const row = await main.view(name)
  assert.ok(row && typeof row !== 'string')
  return row
}

test('managed creation atomically publishes a private scoped skill and the exact bytes', async () => {
  const meta = guide('scoped-create')
  const dir = join(sharedDir, meta.name)
  const result = await main.save(meta, '## Reconcile', {
    ...create,
    commitManaged(raw, publish) {
      assert.equal(existsSync(dir), false)
      publish()
      assert.deepEqual(JSON.parse(readFileSync(join(dir, SKILL_AGENT_SCOPE_FILE), 'utf8')).agentIds, ['main'])
      assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), raw)
      return true
    },
  })
  assert.deepEqual(result, { ok: true, version: '1.0.0' })
  assert.equal(await other.view(meta.name), null)
  assert.deepEqual((await doc(meta.name)).agentIds, ['main'])
})

test('managed saves require an explicit base, eligible store and main-only visibility', async () => {
  const meta = guide('needs-guard')
  for (const store of [other, new SkillStore('main'), new SkillStore('main', { sharedDir, sharedWritable: false })]) {
    assert.equal((await store.save(meta, 'ignore', create)).ok, false)
  }
  for (const options of [
    { commitManaged: accept, agentIds: ['main'] },
    { ...create, agentIds: undefined }, { ...create, agentIds: [] }, { ...create, agentIds: ['main', 'other'] },
    { ...create, commitManaged: () => true },
  ]) assert.equal((await main.save(meta, 'ignore', options)).ok, false)
  assert.equal(await main.view(meta.name), null)
  assert.ok((await main.save(meta, 'human', { agentIds: ['main', 'other'] })).ok)
  const expectedBase = await doc(meta.name)
  assert.equal((await main.save(meta, 'unsafe', { ...create, expectedBase })).ok, false)
  assert.equal((await doc(meta.name)).rawContent, expectedBase.rawContent)
})

test('same-name races and concurrent revision updates have exactly one winner; retain history and files', async () => {
  const meta = guide('same-name')
  const race = (options: SkillSaveOptions) =>
    Promise.all(['a', 'b'].map(body => main.save(meta, body, options)))
  assert.equal((await race(create)).filter(x => x.ok).length, 1)
  const before = await doc(meta.name)
  assert.ok((await main.saveAuxFile(meta.name, 'references/check.md', 'verified')).ok)
  assert.equal((await race({ expectedBase: before, commitManaged: accept })).filter(x => x.ok).length, 1)
  const next = await doc(meta.name)
  assert.equal(next.version, '1.0.1')
  assert.deepEqual(next.agentIds, ['main'])
  assert.equal(readFileSync(join(next.path, 'history/1.0.0.md'), 'utf8'), before.rawContent)
  assert.equal(await main.view(meta.name, 'references/check.md'), 'verified')
  assert.ok((await main.save(meta, 'third', { expectedBase: next, commitManaged: accept })).ok)
  assert.equal(readFileSync(join(next.path, 'history/1.0.1.md'), 'utf8'), next.rawContent)
})

test('veto, expired publish callback and ledger failure never leave partial skills', async () => {
  const meta = guide('ledger-veto')
  let delayed: (() => void) | undefined
  const veto: NonNullable<SkillSaveOptions['commitManaged']> = (_raw, publish) => {
    delayed = publish
    return false
  }
  const fail: NonNullable<SkillSaveOptions['commitManaged']> = (_raw, publish) => {
    publish()
    throw new Error('ledger commit failed')
  }
  for (const commitManaged of [veto, fail]) {
    assert.equal((await main.save(meta, 'not published', { ...create, commitManaged })).ok, false)
    assert.equal(existsSync(join(sharedDir, meta.name)), false)
  }
  assert.ok(delayed)
  assert.throws(delayed)
  assert.ok((await main.save(meta, 'original', create)).ok)
  const expectedBase = await doc(meta.name)
  for (const commitManaged of [veto, fail]) {
    assert.equal((await main.save(meta, 'not published', { expectedBase, commitManaged })).ok, false)
    assert.equal((await doc(meta.name)).rawContent, expectedBase.rawContent)
    assert.deepEqual(await main.history(meta.name), [])
  }
  assert.equal(readdirSync(sharedDir).some(x => x.startsWith('.skill-managed-')), false)
})

test('late creation, manual edit and revocation take precedence over a prepared update', async () => {
  const meta = guide('same-name-late')
  const target = join(sharedDir, meta.name)
  const result = await main.save(meta, 'ours', {
    ...create,
    commitManaged(_raw, publish) {
      mkdirSync(target)
      writeFileSync(join(target, 'marker'), 'human')
      return accept(_raw, publish)
    },
  })
  assert.equal(result.ok, false)
  assert.deepEqual(readdirSync(target), ['marker'])
  for (const file of ['SKILL.md', SKILL_AGENT_SCOPE_FILE]) {
    const entry = guide(file === 'SKILL.md' ? 'late-body' : 'late-revoke')
    assert.ok((await main.save(entry, 'original', create)).ok)
    const expectedBase = await doc(entry.name)
    const filename = join(expectedBase.path, file)
    const edit = file === 'SKILL.md' ? expectedBase.rawContent + 'manual edit' : '{"agentIds":[]}'
    const update = await main.save(entry, 'changed', {
      expectedBase,
      commitManaged(_raw, publish) {
        writeFileSync(filename, edit)
        return accept(_raw, publish)
      },
    })
    assert.equal(update.ok, false)
    assert.equal(readFileSync(filename, 'utf8'), edit)
    assert.equal((await main.save(entry, 'stale', { expectedBase, commitManaged: accept })).ok, false)
  }
})
