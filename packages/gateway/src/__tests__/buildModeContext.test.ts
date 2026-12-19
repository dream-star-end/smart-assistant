import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { buildModeContext } from '../inbound/buildModeContext.js'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'build-mode-context-'))
  const workspace = join(dir, 'workspace')
  const env = {
    OPENCLAUDE_HOME: dir, OPENCLAUDE_DEFAULT_WORKSPACE: workspace, PATH: dir,
    ANDROID_HOME: join(dir, 'private-sdk-path'),
  }
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(workspace)
  return { dir, workspace, probe: (mode: 'app' | 'website', cwd?: string, owner?: string) =>
    buildModeContext(mode, cwd, owner, env) }
}

test('reports only allowlisted names for the current mode; never scripts, secrets, external tools or paths', async t => {
  const { dir, workspace, probe } = await fixture(t)
  await mkdir(join(workspace, 'dist'))
  await mkdir(join(workspace, 'tests'))
  for (const name of ['dist/index.html', 'package.json', 'vite.config.ts', '.env', 'build-profile.json5', 'gradlew']) {
    await writeFile(join(workspace, name), 'PRIVATE-CONTENT')
  }
  await writeFile(join(dir, 'flutter'), 'not a trusted tool', { mode: 0o755 })
  const website = await probe('website', workspace)
  const app = await probe('app', workspace)
  for (const result of [website, app]) {
    assert.match(result, /package\.json/)
    assert.match(result, /tests\//)
    assert.match(result, /dist\/index\.html/)
    assert.ok(!result.includes(dir))
    assert.doesNotMatch(result, /PRIVATE-CONTENT|\.env|private-sdk-path|flutter/)
  }
  assert.match(website, /vite\.config\.ts/)
  assert.doesNotMatch(website, /ANDROID_HOME|build-profile|gradlew/)
  assert.match(app, /ANDROID_HOME/)
  assert.match(app, /build-profile\.json5/)
  assert.match(app, /gradlew/)
  assert.doesNotMatch(app, /vite\.config/)
})

test('repo and isolated workspaces require their actual owner; no fallback to process cwd or other sessions', async t => {
  const { dir, workspace, probe } = await fixture(t)
  for (const cwd of [join(workspace, 'sessions', 'owner123'), join(dir, 'repos', 'owner123', '7')]) {
    await mkdir(cwd, { recursive: true })
    await writeFile(join(cwd, 'index.html'), 'test')
    assert.match(await probe('website', cwd, 'owner123'), /index\.html/)
    for (const wrong of ['owner', 'owner1234', undefined]) {
      assert.doesNotMatch(await probe('website', cwd, wrong), /index\.html/)
    }
  }
  for (const invalid of [undefined, '.', '/', dir, join(dir, 'workspace-other'), join(dir, 'repos', 'owner123')]) {
    assert.match(await probe('app', invalid, 'owner123'), /项目未探测/)
  }
})

test('does not follow project, output directory, or marker symlinks and does not reuse old facts', async t => {
  const { dir, workspace, probe } = await fixture(t)
  const outside = join(dir, 'private')
  await mkdir(outside)
  await writeFile(join(outside, 'index.html'), 'secret')
  await symlink(outside, join(workspace, 'dist'), 'dir')
  await symlink(join(outside, 'index.html'), join(workspace, 'index.html'))
  assert.doesNotMatch(await probe('website', workspace), /index\.html/)
  assert.match(await probe('website', join(workspace, 'dist')), /项目未探测/)
  await writeFile(join(workspace, 'package.json'), '{}')
  assert.match(await probe('website', workspace), /package\.json/)
  await rm(join(workspace, 'package.json'))
  assert.doesNotMatch(await probe('website', workspace), /package\.json/)
})
