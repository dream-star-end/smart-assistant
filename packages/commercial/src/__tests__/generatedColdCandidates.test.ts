import assert from 'node:assert/strict'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type TestContext, test } from 'node:test'
import {
  isSafeGeneratedCandidatePath,
  scanGeneratedCandidates,
} from '../../scripts/lib/generatedColdCandidates.js'

const nowMs = Date.UTC(2026, 9, 1)
const day = 86_400_000
const minimum = 64 * 1024
const maximum = 64 * 1024 * 1024

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cold-generated-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const volumeDataDir = join(root, 'volume')
  const dir = join(volumeDataDir, 'generated')
  await mkdir(volumeDataDir)
  const args = { volumeDataDir, nowMs, maxEntries: 100, maxFiles: 20 }
  async function add(rel: string, size = minimum, mDays = 45, aDays = mDays) {
    const file = join(dir, rel)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '')
    await truncate(file, size)
    await utimes(file, new Date(nowMs - day * aDays), new Date(nowMs - day * mDays))
    return file
  }
  return { root, dir, args, add }
}

test('coldness uses both clocks, inclusive size/age limits and exact identity; touches no data', async (t) => {
  const { args, add } = await fixture(t)
  const oldest = await add('报告/图 1.PNG', minimum, 60, 55)
  await add('next.pdf', maximum, 30)
  await add('never-read-but-changed.pdf', minimum, 29, 60)
  await add('read-recently.pdf', minimum, 60, 29)
  await add('too-small.mp3', minimum - 1)
  await add('too-large.mp4', maximum + 1)
  await add('../uploads/not-generated.pdf')
  const before = await lstat(oldest)
  const result = await scanGeneratedCandidates(args)
  assert.equal(result.stopped, false)
  assert.equal(result.nextCursor, undefined)
  assert.deepEqual(
    result.candidates.map((f) => f.relPath),
    ['generated/报告/图 1.PNG', 'generated/next.pdf'],
  )
  const { size, mtimeMs, ctimeMs, atimeMs, ino, dev } = before
  assert.deepEqual(result.candidates[0], {
    relPath: 'generated/报告/图 1.PNG',
    size,
    mtimeMs,
    ctimeMs,
    atimeMs,
    ino,
    dev,
  })
  assert.equal(result.candidates[1].size, maximum)
  assert.deepEqual(await lstat(oldest), before)
})

test('hidden and unsafe names, executable files, links and non-generated paths stay local', async (t) => {
  const { args, add, dir } = await fixture(t)
  for (const name of [
    '.hidden/a.png',
    'node_modules/a.pdf',
    'a/.private.xlsx',
    '~$Draft.docx',
    'file.part.pdf',
    'tmp/a.mp4',
    'a.db',
    'a.sh',
    'x.html',
    'a.zip',
    'a.docm',
    '报告[1].pdf',
    'a?.pdf',
    'a*.png',
    'a\u00a0b.pdf',
    'a.svg',
    'a.pdf.tmp',
    'a\\b.pdf',
  ]) {
    await add(name)
    assert.equal(isSafeGeneratedCandidatePath('generated/' + name), false, name)
  }
  for (const path of [
    'uploads/a.pdf',
    '/generated/a.pdf',
    'generated/../a.pdf',
    'generated/a/./b.pdf',
    'generated//b.png',
    'generated/\na.mp4',
    'generated/b\u0000.pdf',
  ]) {
    assert.equal(isSafeGeneratedCandidatePath(path), false, path)
  }
  await chmod(await add('exec.pdf'), 0o755)
  await link(await add('twice.pdf'), join(dir, 'second.pdf'))
  const outside = await add('../outside/foreign.pdf')
  await symlink(outside, join(dir, 'file.pdf'))
  await symlink(dirname(outside), join(dir, 'subtree'))
  await symlink(dir, join(dir, 'cycle'))
  assert.deepEqual((await scanGeneratedCandidates(args)).candidates, [])
  assert.equal((await lstat(outside)).size, minimum)
})

test('absent generated directory and symlink at any level of the root are not scanned', async (t) => {
  const { args, add, root, dir } = await fixture(t)
  assert.equal((await scanGeneratedCandidates(args)).visited, 0)
  await add('would-be-eligible.pdf')
  assert.equal((await scanGeneratedCandidates(args)).candidates.length, 1)
  const other = join(root, 'other-volume')
  await mkdir(other)
  await symlink(dir, join(other, 'generated'))
  const alias = join(root, 'alias')
  const aliasParent = join(root, 'alias-parent')
  await symlink(args.volumeDataDir, alias)
  await symlink(root, aliasParent)
  for (const volumeDataDir of [other, alias, join(aliasParent, 'volume')]) {
    const result = await scanGeneratedCandidates({ ...args, volumeDataDir })
    assert.equal(result.visited, 0)
  }
})

test('small pages visit nested cold candidates once even when earlier files remain in place', async (t) => {
  const { args, add } = await fixture(t)
  const names = ['a/a/a.png', 'a/a/b.pdf', 'b/b.mp4', 'c.wav', 'd.jpg', 'a/d.docx']
  for (const name of names) await add(name)
  await add('.hidden.png')
  await add('ignored.txt')
  for (const maxEntries of [1, 3, 100]) {
    const seen: string[] = []
    let cursor: string | undefined
    for (let i = 0; i < 30; i++) {
      const page = await scanGeneratedCandidates({ ...args, maxEntries, maxFiles: 1, cursor })
      assert.ok(page.visited <= maxEntries)
      assert.ok(page.candidates.length <= 1)
      seen.push(...page.candidates.map((c) => c.relPath))
      cursor = page.nextCursor
      if (!cursor) break
    }
    assert.equal(cursor, undefined)
    assert.deepEqual(seen.sort(), names.map((n) => 'generated/' + n).sort())
  }
})

test('file cap keeps the oldest by last use, not merely the oldest mtime', async (t) => {
  const { args, add } = await fixture(t)
  await add('low-mtime.pdf', minimum, 80, 31)
  await add('oldest.pdf', minimum, 45, 65)
  const page = await scanGeneratedCandidates({ ...args, maxFiles: 1 })
  assert.deepEqual(
    page.candidates.map((f) => f.relPath),
    ['generated/oldest.pdf'],
  )
  const next = await scanGeneratedCandidates({ ...args, maxFiles: 1, cursor: page.nextCursor })
  assert.deepEqual(
    next.candidates.map((f) => f.relPath),
    ['generated/low-mtime.pdf'],
  )
})

test('pressure stop is resumable and invalid cursors or budgets never expand the scan', async (t) => {
  const { args, add } = await fixture(t)
  for (let i = 0; i < 40; i++) await add('file-' + i + '.pdf')
  let checks = 0
  const result = await scanGeneratedCandidates({ ...args, shouldStop: async () => ++checks > 1 })
  assert.ok(result.visited > 0 && result.visited < 40)
  assert.equal(result.stopped, true)
  assert.deepEqual(result.candidates, [])
  const resumed = await scanGeneratedCandidates({ ...args, cursor: result.nextCursor })
  assert.equal(resumed.visited, 40)
  for (const cursor of [
    '../../uploads',
    '{"offsets":["../"]}',
    '{"offsets":[-1]}',
    '{"offsets":[999999999]}',
    '{"offsets":[0],"after":["x",1]}',
  ]) {
    await assert.rejects(scanGeneratedCandidates({ ...args, cursor }))
  }
  for (const n of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5]) {
    await assert.rejects(scanGeneratedCandidates({ ...args, maxEntries: n }))
    await assert.rejects(scanGeneratedCandidates({ ...args, maxFiles: n }))
  }
})
