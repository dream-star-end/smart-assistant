import assert from 'node:assert/strict'
import fs, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadBuildModeSkills } from '../inbound/buildModeSkills.js'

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
  assert.ok(pack.length < 3200)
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
      assert.ok(body.length < 3200)
      if (!local) assert.doesNotMatch(body, /\/run\/oc\/|K="/)
    }
  }
})
