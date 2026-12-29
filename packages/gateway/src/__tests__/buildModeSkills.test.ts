import assert from 'node:assert/strict'
import fs, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadBuildModeSkills } from '../inbound/buildModeSkills.js'

const BUILD_MODE_PACK_MAX_CHARS = 8_192

test('build modes read the real testing chapter, pin its snapshot and support the former standalone guide', async t => {
  const baseline = '/run/oc/claude-config/skills'
  const snapshots = '/run/oc/platform/appkit-skills'
  const snapshot = `${snapshots}/${'b'.repeat(64)}`
  const chapter = 'coding-suite/references/testing/SKILL.md'
  const legacy = `${baseline}/testing/SKILL.md`
  const { lstat, realpath, readFile } = fs
  const body = await readFile(join(import.meta.dirname, '../../../commercial/agent-sandbox/ccb-baseline/skills', chapter), 'utf8')
  const [info, standalone] = await Promise.all([lstat(import.meta.filename), lstat(import.meta.filename)])
  for (const file of [info, standalone]) {
    file.uid = 0
    file.mode &= ~0o022
  }
  const files = new Map([
    [legacy, '1. **红**:先写失败用例\n2. **绿**:再使测试通过'],
    [`${baseline}/${chapter}`, body],
    [`${snapshot}/${chapter}`, '- **红**：来自本轮快照'],
  ])
  let overlay = false
  let resolutions = 0
  const missing = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) }
  t.after(() => {
    fs.lstat = lstat
    fs.realpath = realpath
    fs.readFile = readFile
    syncBuiltinESMExports()
  })
  fs.realpath = (async (path: string) => {
    if (path === `${snapshots}/current`) {
      resolutions++
      return overlay ? snapshot : missing()
    }
    return files.has(path) ? path : realpath(path)
  }) as typeof fs.realpath
  fs.lstat = (async (path: string) => {
    if (path === legacy) return standalone
    if (files.has(path)) return info
    if (path === `${snapshots}/current` || path.endsWith(chapter)) return missing()
    return lstat(path)
  }) as typeof fs.lstat
  fs.readFile = (async (path: string) => files.get(path) ?? readFile(path, 'utf8')) as typeof fs.readFile
  syncBuiltinESMExports()
  for (const mode of ['app', 'website'] as const) {
    const pack = await loadBuildModeSkills(mode, false)
    assert.match(pack, /【testing · 本轮已载入节选】/)
    assert.match(pack, /确认用例确实执行/)
    assert.match(pack, /\*\*绿\*\*：/)
    assert.match(pack, /\*\*重构\*\*：/)
    assert.doesNotMatch(pack, /先写失败用例|来自本轮快照/)
  }
  files.delete(`${baseline}/${chapter}`)
  assert.match(await loadBuildModeSkills('website', false), /先写失败用例/)
  overlay = true
  resolutions = 0
  assert.match(await loadBuildModeSkills('app', false), /来自本轮快照/)
  assert.equal(resolutions, 1)
  info.mode |= 0o020
  const rejected = await loadBuildModeSkills('app', false)
  assert.match(rejected, /未能载入 testing/)
  assert.doesNotMatch(rejected, /来自本轮快照|先写失败用例/)
})

test('pin native commands to one trusted snapshot; an untrusted helper never falls back to a demo', async t => {
  const base = '/run/oc/platform/appkit-skills'
  const snapshot = `${base}/${'a'.repeat(64)}`
  const kit = `${snapshot}/coding-suite/scripts/appkit`
  const helper = `${kit}/native_preview.py`
  const { lstat, realpath } = fs
  const [main, file] = await Promise.all([lstat(import.meta.filename), lstat(import.meta.filename)])
  for (const info of [main, file]) {
    info.uid = 0
    info.mode &= ~0o022
  }
  t.after(() => {
    fs.lstat = lstat
    fs.realpath = realpath
    syncBuiltinESMExports()
  })
  fs.realpath = (async (path: string) => {
    if (path === `${base}/current`) return snapshot
    return path.startsWith(`${kit}/`) ? path : realpath(path)
  }) as typeof fs.realpath
  fs.lstat = (async (path: string) => {
    if (path === `${kit}/__main__.py`) return main
    if (path === helper) return file
    return lstat(path)
  }) as typeof fs.lstat
  syncBuiltinESMExports()
  const pack = await loadBuildModeSkills('app', true, true)
  assert.ok(pack.includes(`K="${kit}"`))
  assert.match(pack, /native_preview\.py" --capabilities/)
  assert.match(pack, /--platform android --root .*--platform harmony/)
  assert.match(pack, /Android#.*鸿蒙#/)
  assert.ok(pack.length <= BUILD_MODE_PACK_MAX_CHARS)
  for (const local of [true, false]) {
    assert.doesNotMatch(await loadBuildModeSkills('app', local), /native_preview\.py/)
  }
  file.mode |= 0o020
  const untrusted = await loadBuildModeSkills('app', true, true)
  assert.match(untrusted, /缺少托管项目预览入口/)
  assert.doesNotMatch(untrusted, /native_preview\.py|【设备预览/)
})

test('tool packs never load user overrides or auto-publish, and a remote target gets no local bindings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mode-packs-'))
  const previous = process.env.OPENCLAUDE_BASELINE_SKILLS_DIR
  t.after(async () => {
    if (previous === undefined) delete process.env.OPENCLAUDE_BASELINE_SKILLS_DIR
    else process.env.OPENCLAUDE_BASELINE_SKILLS_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })
  await mkdir(join(dir, 'site-publishing'))
  await writeFile(join(dir, 'site-publishing', 'SKILL.md'), 'oc-site dev ./UNTRUSTED')
  process.env.OPENCLAUDE_BASELINE_SKILLS_DIR = dir
  for (const local of [true, false]) {
    const [site, app] = await Promise.all([loadBuildModeSkills('website', local), loadBuildModeSkills('app', local)])
    assert.match(site, /site-design-craft/)
    assert.match(site, /site-publishing/)
    assert.doesNotMatch(site, /coding-suite|appkit|UNTRUSTED|oc-site publish/)
    assert.match(app, /coding-suite \/ references\/app-development\.md/)
    assert.doesNotMatch(app, /site-design-craft|site-publishing|UNTRUSTED/)
    for (const body of [site, app]) {
      assert.match(body, /testing/)
      assert.ok(body.length <= BUILD_MODE_PACK_MAX_CHARS)
      if (!local) assert.doesNotMatch(body, /\/run\/oc\/|K="/)
    }
  }
})
