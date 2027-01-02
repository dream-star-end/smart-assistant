import * as assert from 'node:assert/strict'
import { chmod, lstat, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import {
  currentSkillManuals,
  readSkillManualSnapshot,
  trustedManualFile,
} from '../skillStore/skillManualSnapshot.js'

const home = await mkdtemp(join(tmpdir(), 'oc-skill-manuals-'))
after(() => rm(home, { recursive: true, force: true }))
process.env.OPENCLAUDE_HOME = home
const { SkillStore, searchSkillMetadata } = await import('../skillStore.js')
const { paths } = await import('../paths.js')
const owner = await lstat(home)
const first = 'a'.repeat(64)
const next = 'b'.repeat(64)

async function flip(root: string, rev: string) {
  const staged = join(root, 'next')
  await symlink(rev, staged)
  await rename(staged, join(root, 'current'))
}

async function seal(root: string, rev: string) {
  const dir = join(root, rev)
  await writeFile(join(dir, '.complete'), `${rev}\n`, { mode: 0o444 })
  await chmod(dir, 0o555)
}

async function manual(root: string, name: string, text: string) {
  const dir = join(root, name)
  await mkdir(join(dir, 'references'), { recursive: true })
  await writeFile(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${text}\n---\n\n${text}\n`,
  )
  await writeFile(join(dir, 'references', 'guide.md'), text)
}

test('manual snapshot resolves a relative sealed revision only under a trusted platform root', async (t) => {
  const root = await mkdtemp(join(home, 'publish-'))
  await chmod(root, 0o755)
  const dir = join(root, first)
  const marker = join(dir, '.complete')
  const active = () => readSkillManualSnapshot(root, owner)
  assert.equal(currentSkillManuals(null), null)
  assert.equal(currentSkillManuals(root), null)
  assert.equal(currentSkillManuals('/run/oc/claude-config/skills/.'), null)
  await mkdir(dir)
  t.after(() => chmod(dir, 0o755))
  assert.equal(active(), null)
  await flip(root, first)
  assert.equal(active(), null) // not sealed
  await seal(root, first)
  assert.equal(active(), dir)
  assert.equal(readSkillManualSnapshot(root, { uid: owner.uid + 1, gid: owner.gid }), null)
  assert.equal(readSkillManualSnapshot(root, { uid: owner.uid, gid: owner.gid + 1 }), null)
  await chmod(root, 0o777)
  assert.equal(active(), null)
  await chmod(root, 0o755)
  await chmod(marker, 0o644)
  assert.equal(active(), null)
  await writeFile(marker, `${next}\n`)
  await chmod(marker, 0o444)
  assert.equal(active(), null) // another release's marker
  await chmod(dir, 0o755)
  await rm(marker)
  await seal(root, first)
  await chmod(dir, 0o777)
  assert.equal(active(), null)
  await chmod(dir, 0o555)
  const alias = join(home, 'alias')
  await symlink(root, alias)
  assert.equal(readSkillManualSnapshot(alias, owner), null)
  await symlink(dir, join(root, next))
  for (const bad of [next, dir, `./${first}`, `../publish-${first}`, 'a'.repeat(12)]) {
    await flip(root, bad)
    assert.equal(active(), null)
  }
  const canonical = `/run/oc/platform/skill-manuals/${first}`
  const file = join(canonical, 'media-studio', 'SKILL.md')
  const stat = await lstat(marker)
  assert.equal(trustedManualFile(canonical, file, `${file}-other`, stat), false)
  if (owner.uid !== 0) assert.equal(trustedManualFile(canonical, file, file, stat), false)
})

test('one long-lived store observes commits and rollback without mixing index, main guide or subfiles', async (t) => {
  const root = await mkdtemp(join(home, 'manuals-'))
  await chmod(root, 0o755)
  const mounted = await mkdtemp(join(home, 'fallback-'))
  const name = 'media-studio'
  const guide = 'references/guide.md'
  await manual(mounted, name, 'mounted')
  await manual(mounted, 'previous-only', 'before')
  const user = paths.agentSkillsDir('main')
  await manual(user, name, 'private')
  await manual(user, 'local', 'local')
  for (const [rev, value] of [
    [first, 'vintage'],
    [next, 'modern'],
  ] as const) {
    const dir = join(root, rev)
    await manual(dir, name, value)
    await manual(dir, 'coding-suite', value)
    if (rev === next) {
      await manual(dir, 'brand-new', 'fresh')
      await writeFile(join(dir, name, 'references', 'cast.md'), 'feature')
    }
    await seal(root, rev)
    t.after(() => chmod(dir, 0o755))
  }

  // The fixture simulates only the deployment mount: production does not
  // expose a configurable snapshot path or owner.
  class MountedStore extends SkillStore {
    protected override publishedBaseline() {
      return readSkillManualSnapshot(root, owner)
    }
  }
  const store = new MountedStore('main', { baselineDir: mounted })
  const custom = new SkillStore('main', { baselineDir: mounted })
  await store.withPlatformRead(async () => {
    assert.equal(await store.view(name, guide), 'mounted')
    await flip(root, first)
    assert.equal(await store.view(name, guide), 'mounted')
  })
  assert.equal(await store.view(name, guide), 'vintage')
  assert.equal(await store.view('previous-only'), null)

  let resolve!: () => void
  const barrier = new Promise<void>((done) => {
    resolve = done
  })
  const request = store.withPlatformRead(async () => {
    const rows = await store.list()
    assert.equal(
      searchSkillMetadata(rows, 'vintage').find((s) => s.name === name)?.source,
      'platform',
    )
    await barrier
    const body = await store.view(name)
    assert.ok(body && typeof body !== 'string')
    assert.equal(body.description, 'vintage')
    assert.equal(body.writable, false)
    assert.equal(body.path, join(root, first, name))
    assert.equal((await store.viewFile(name, guide))?.content, 'vintage')
    assert.equal(await store.withPlatformRead(() => store.view(name, 'references/cast.md')), null)
  })
  await flip(root, next)
  await store.withPlatformRead(async () => {
    assert.equal(await store.view(name, guide), 'modern')
    assert.equal(await store.view('coding-suite', guide), 'modern')
    assert.equal((await store.viewFile(name, 'references/cast.md'))?.content, 'feature')
    assert.equal(await store.view(name, '../coding-suite/SKILL.md'), null)
    assert.equal(await store.view(name, guide, { includePlatform: false }), 'private')
    assert.equal(await store.view('local', guide), 'local')
    assert.equal(await custom.view(name, guide), 'mounted')
    assert.equal((await store.list()).filter((item) => item.name === name).length, 1)
    assert.equal((await store.save({ name: 'brand-new', description: 'x' }, 'draft')).ok, false)
    assert.equal((await store.delete('brand-new')).ok, false)
    assert.equal((await store.save({ name: 'previous-only', description: 'x' }, 'draft')).ok, false)
    resolve()
    await request
  })
  await flip(root, first)
  assert.equal(await store.view(name, guide), 'vintage')
  assert.equal(await store.view(name, 'references/cast.md'), null)
  assert.equal(await store.view('brand-new'), null)
  await rm(join(root, 'current'))
  assert.equal(await store.view(name, guide), 'mounted')
})
