import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadBuildModeSkills } from '../inbound/buildModeSkills.js'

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
