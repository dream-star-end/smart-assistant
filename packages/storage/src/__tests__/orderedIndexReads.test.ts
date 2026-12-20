import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { readIndexEntriesInOrder } from '../orderedIndexReads.js'

const home = await mkdtemp(join(tmpdir(), 'oc-prompt-index-'))
process.env.OPENCLAUDE_HOME = home
const { SkillStore } = await import('../skillStore.js')
const { MemoryDir } = await import('../memoryDir.js')
after(() => rm(home, { recursive: true, force: true }))

test('bounded readers refill a free slot without waiting for the slow head, preserving input order', async () => {
  const entries = Array.from({ length: 37 }, (_, i) => i)
  let release!: () => void
  const head = new Promise<void>(resolve => { release = resolve })
  const started: number[] = []
  let running = 0
  let peak = 0
  const pending = readIndexEntriesInOrder(entries, async entry => {
    started.push(entry)
    peak = Math.max(peak, ++running)
    if (entry === 0) await head
    else await Promise.resolve()
    running--
    return String(entry)
  })
  try {
    assert.deepEqual(started, [0, 1, 2, 3])
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(started.length, entries.length)
    assert.equal(peak, 4)
    assert.equal(running, 1)
  } finally {
    release()
  }
  assert.deepEqual(await pending, entries.map(String))
  assert.equal(running, 0)
  assert.deepEqual(await readIndexEntriesInOrder([], async () => assert.fail()), [])
})

test('skill scans overlap within a layer, retaining first-wins order, fresh reads and per-entry isolation', async () => {
  const root = join(home, 'agents', 'worker', 'skills')
  const save = async (dir: string, name: string, description: string) => {
    await mkdir(join(root, dir), { recursive: true })
    await writeFile(join(root, dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nbody\n`)
  }
  for (const dir of ['red', 'blue', 'green', 'gold', 'pink', 'teal']) await save(dir, dir, dir)
  const dirs = (await readdir(root, { withFileTypes: true })).map(d => d.name)
  const [first, second, bad] = dirs
  await save(first!, 'same', 'winner')
  await save(second!, 'same', 'shadow')
  let active = 0
  let high = 0
  class ControlledStore extends SkillStore {
    protected override async safeReadFile(file: string, base: string) {
      const name = basename(dirname(file))
      high = Math.max(high, ++active)
      try {
        if (name === bad) throw new Error('unreadable')
        if (name === first) await new Promise<void>(resolve => setImmediate(resolve))
        return await super.safeReadFile(file, base)
      } finally {
        active--
      }
    }
  }
  const store = new ControlledStore('worker')
  const list = await store.list()
  assert.equal(high, 4)
  assert.equal(active, 0)
  assert.equal(list.length, 4)
  assert.deepEqual(list.filter(s => s.name === 'same').map(s => s.description), ['winner'])
  assert.equal(list.some(s => s.name === bad), false)
  await save(first!, 'same', 'updated')
  assert.equal((await store.list()).find(s => s.name === 'same')?.description, 'updated')
})

test('read-only injection filters expiry before truncation, keeps missing rows and never caches files', async () => {
  const dir = new MemoryDir('reader')
  await mkdir(dir.dirPath(), { recursive: true })
  const note = async (id: string, expiry: string) => writeFile(join(dir.dirPath(), id + '.md'),
    `---\nname: ${id}\ndescription: test\ntype: project\nexpires: ${expiry}\n---\nbody\n`)
  const lines = ['old', 'missing', 'today', 'future', 'old'].map(id => `- [${id}](memory/${id}.md) — hint`)
  const index = ['<!-- oc-memdir-index v1 -->', ...lines, ''].join('\n')
  await writeFile(dir.indexPath(), index)
  await note('old', '2026-01-01')
  await note('today', '2026-01-02')
  await note('future', '2027-01-01')
  const today = { today: '2026-01-02' }
  assert.equal(await dir.renderForInjectionReadonly(8000, 2, today), lines.slice(1, 3).join('\n') + '\n…（索引已截断，用 `oc-memory core-search` 查完整列表）')
  await note('old', '2027-01-01')
  assert.equal(await dir.renderForInjectionReadonly(8000, 10, today), lines.join('\n'))
  assert.equal(await readFile(dir.indexPath(), 'utf8'), index)
})
