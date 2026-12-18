import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { currentCodingSuite, readCodingSuiteSnapshot } from '../skillStore/codingSuiteSnapshot.js'

test('coding-suite: no override of custom baselines, incomplete or escaped snapshots', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coding-suite-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const rev = 'a'.repeat(64)
  const active = join(root, 'current')
  const dir = join(root, rev)
  assert.equal(currentCodingSuite(null), null)
  assert.equal(currentCodingSuite(root), null)
  assert.equal(readCodingSuiteSnapshot(root), null)
  await mkdir(join(dir, 'coding-suite'), {recursive: true})
  await symlink(rev, active)
  assert.equal(readCodingSuiteSnapshot(root), null)
  await writeFile(join(dir, 'coding-suite', 'SKILL.md'), 'approved')
  const pinned = readCodingSuiteSnapshot(root)
  assert.equal(pinned, dir)
  await rm(active)
  await symlink('..', active)
  assert.equal(readCodingSuiteSnapshot(root), null)
  await rm(active)
  await mkdir(join(root, 'b'.repeat(64)))
  await symlink(join(dir, 'coding-suite'), join(root, 'b'.repeat(64), 'coding-suite'))
  await symlink('b'.repeat(64), active)
  assert.equal(readCodingSuiteSnapshot(root), null)
})
