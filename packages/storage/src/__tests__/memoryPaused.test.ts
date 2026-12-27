import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { createMemoryDirForAgentDir, MEMDIR_INDEX_MARKER, MemoryBoundaryError } from '../memoryDir.js'

const file = 'preference.md'
const content = '---\r\nname: 配色\r\ndescription: 喜欢绿色\r\ntype: user\r\n---\r\n保留原始换行。\r\n'
const stale = '0000000000000000'

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'oc-paused-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const md = createMemoryDirForAgentDir(root)
  const result = await md.write(file, content)
  assert.ok(result.ok)
  const active = join(md.dirPath(), file)
  const store = join(root, '.memory-paused')
  return { root, md, version: result.version, active, store, paused: join(store, file) }
}

it('pause and resume keep original bytes and versions; stale injection rows are suppressed even without repair', async t => {
  const { md, version, active, paused } = await setup(t)
  const index = await readFile(md.indexPath(), 'utf8')
  assert.match(index, /preference\.md/)
  assert.deepEqual(await md.changeState(file, 'pause', version), { ok: true, paused: true, version })
  assert.equal(await readFile(paused, 'utf8'), content)
  await assert.rejects(readFile(active), { code: 'ENOENT' })
  assert.equal((await readFile(md.indexPath(), 'utf8')).trim(), MEMDIR_INDEX_MARKER)
  assert.deepEqual(await md.pausedFileNames(), new Set([file]))
  assert.deepEqual(await md.readPaused(file), { content, version })
  const [row] = await md.listPaused()
  assert.equal(row?.version, version)
  assert.equal(row?.name, '配色')
  assert.equal(row?.paused, true)
  assert.equal(await md.read(file), null)
  assert.deepEqual(await md.listWithContent(), [])
  assert.deepEqual(await md.listReadonly(), [])
  await writeFile(md.indexPath(), index + '- [旧链接](memory/missing.md)\n')
  assert.equal(await md.renderForInjectionReadonly(4096), '- [旧链接](memory/missing.md)')
  assert.equal(await md.renderForInjection(4096), null)
  assert.equal((await md.changeState(file, 'pause', version)).ok, true)
  assert.deepEqual(await md.changeState(file, 'resume', version), { ok: true, paused: false, version })
  assert.equal((await md.changeState(file, 'resume', version)).ok, true)
  assert.deepEqual(await md.read(file), { content, version })
  assert.equal(await md.readPaused(file), null)
  assert.equal(await md.isPaused(file), false)
  assert.match((await md.renderForInjectionReadonly(4096))!, /喜欢绿色/)
})

it('version check and paused name reservation cover writes, deletes, ACE, batch CAS and automatic adds', async t => {
  const { root, md, version } = await setup(t)
  const other = createMemoryDirForAgentDir(root)
  const failed = await md.changeState(file, 'pause', stale)
  assert.ok(!failed.ok && failed.status === 409)
  assert.deepEqual(await md.read(file), { content, version })
  const results = await Promise.all([
    md.changeState(file, 'pause', version), other.changeState(file, 'pause', version),
  ])
  assert.ok(results.every(r => r.ok && r.paused))
  assert.equal((await other.write(file, '覆盖')).ok, false)
  assert.equal((await other.write(file, '新增', null)).ok, false)
  assert.equal((await other.applyAceDelta(file, { deltaHelpful: 1 })).ok, false)
  assert.equal(await other.remove(file), false)
  assert.deepEqual(await other.removeIfVersion(file, version), { ok: true, removed: false })
  const creates = [{ file: 'fresh.md', content: '新记忆' }, { file, content: '覆盖' }]
  const batch = await other.applyBatchCas({
    upserts: creates.map(item => ({ ...item, expectedVersion: null })), deletes: [],
  })
  assert.equal(batch.ok, false)
  const auto = await other.applyAutoAdds({ creates })
  assert.ok(!auto.ok && auto.reason === 'exists')
  assert.equal(await md.read('fresh.md'), null)
  assert.equal((await other.changeState(file, 'resume', stale)).ok, false)
  assert.equal((await other.changeState(file, 'forget-paused', stale)).ok, false)
  assert.deepEqual(await md.readPaused(file), { content, version })
})

it('manual same-name collision never overwrites either copy or revives a suppressed duplicate on forget', async t => {
  const { md, version, active, paused } = await setup(t)
  assert.ok((await md.changeState(file, 'pause', version)).ok)
  await writeFile(active, 'unrelated')
  assert.equal(await md.readReadonly(file), null)
  assert.deepEqual(await md.listWithContent(), [])
  const result = await md.changeState(file, 'resume', version)
  assert.ok(!result.ok && result.status === 409)
  const blocked = await md.changeState(file, 'forget-paused', version)
  assert.ok(!blocked.ok && blocked.status === 409)
  assert.equal(await readFile(active, 'utf8'), 'unrelated')
  assert.equal(await readFile(paused, 'utf8'), content)
  assert.equal(await md.read(file), null)
  await writeFile(active, content)
  const duplicate = await md.changeState(file, 'forget-paused', version)
  assert.ok(!duplicate.ok && duplicate.status === 409)
  assert.equal(await md.read(file), null)
  await rm(active)
  assert.deepEqual(await md.changeState(file, 'forget-paused', version), {
    ok: true, version, paused: false, removed: true,
  })
  assert.equal(await md.readPaused(file), null)
  assert.equal(await md.read(file), null)
  const again = await md.changeState(file, 'forget-paused', version)
  assert.ok(!again.ok && again.status === 404)
})

it('expired or unsafe paused originals may be forgotten, not reactivated', async t => {
  const { md, active } = await setup(t)
  for (const raw of ['---\nexpires: 2001-01-01\n---\n已过期', 'system prompt override']) {
    await writeFile(active, raw)
    const original = await md.read(file)
    assert.ok(original)
    assert.ok((await md.changeState(file, 'pause', original.version)).ok)
    const res = await md.changeState(file, 'resume', original.version)
    assert.ok(!res.ok && res.status === 400)
    assert.equal(await md.read(file), null)
    assert.ok((await md.changeState(file, 'forget-paused', original.version)).ok)
    assert.deepEqual(await md.listPaused(), [])
  }
})

it('traversal, unsafe directories, symlink entries and hardlinks cannot expose or replace another file', async t => {
  const { md, version, root, active, store, paused } = await setup(t)
  const outside = join(root, 'unrelated')
  await mkdir(outside)
  await writeFile(join(outside, file), content)
  assert.equal((await md.changeState('../preference.md', 'pause', version)).ok, false)
  assert.equal(await md.readPaused('../preference.md'), null)
  await symlink(outside, store)
  await assert.rejects(md.changeState(file, 'pause', version), MemoryBoundaryError)
  await assert.rejects(md.listPaused(), MemoryBoundaryError)
  assert.equal(await md.renderForInjectionReadonly(4096), null)
  await rm(store)
  await mkdir(store)
  await symlink(join(outside, file), paused)
  assert.equal(await md.readPaused(file), null)
  assert.equal((await md.changeState(file, 'pause', version)).ok, false)
  assert.equal((await md.changeState(file, 'forget-paused', version)).ok, false)
  await rm(paused)
  await link(join(outside, file), paused)
  assert.equal(await md.readPaused(file), null)
  assert.equal((await md.changeState(file, 'forget-paused', version)).ok, false)
  assert.deepEqual(await md.listPaused(), [])
  await rm(paused)
  await link(active, join(root, 'alias'))
  assert.equal((await md.changeState(file, 'pause', version)).ok, false)
  assert.equal(await readFile(join(outside, file), 'utf8'), content)
})
