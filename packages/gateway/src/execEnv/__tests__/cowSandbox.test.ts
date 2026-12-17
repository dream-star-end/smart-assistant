import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createArtifactStore } from '@openclaude/storage'
import {
  buildCleanSandboxEnv, buildCowSandboxBwrapArgs, captureDiffToArtifactStore,
  detectBwrapInfo, runInCowSandbox,
} from '../cowSandbox.js'

const digest = (data: string) => 'sha256:' + createHash('sha256').update(data).digest('hex')

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'cow-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const workspaceDir = join(dir, 'src'), stagingParent = join(dir, 'stage')
  await mkdir(workspaceDir)
  await mkdir(stagingParent)
  const store = createArtifactStore({ rootDir: join(dir, 'blobs') })
  const options = { workspaceDir, stagingParent, command: '/bin/sh', artifactStore: store }
  const run = (script: string) => runInCowSandbox({ ...options, args: ['-ec', script] })
  return { dir, workspaceDir, stagingParent, options, run, store }
}

test('only literal allowlisted environment values enter spawn', () => {
  assert.deepEqual(buildCleanSandboxEnv(), {
    PATH: '/usr/bin:/bin', HOME: '/tmp', TMPDIR: '/tmp', LANG: 'C.UTF-8', TZ: 'UTC',
  })
})

test('pure args: RO system, one staged workspace, PID + net isolation even for proxy-only', () => {
  const opts = { stagingDir: '/stage', command: '/bin/echo', args: ['--share-net', 'a b'] }
  const args = buildCowSandboxBwrapArgs(opts)
  assert.deepEqual(args.slice(-4), ['--', opts.command, ...opts.args])
  for (const flag of ['--unshare-user', '--unshare-pid', '--die-with-parent', '--unshare-net']) {
    assert.ok(args.includes(flag))
  }
  assert.equal(args.includes('--clearenv'), false)
  assert.ok(args.join(' ').includes('--ro-bind /usr /usr'))
  assert.ok(args.join(' ').includes('--bind /stage /workspace --chdir /workspace'))
  assert.throws(() => buildCowSandboxBwrapArgs({ ...opts, stagingDir: '/stage/../etc' }))
  assert.throws(() => buildCowSandboxBwrapArgs({ ...opts, networkMode: 'proxy-only' }))
  const proxy = buildCowSandboxBwrapArgs({
    ...opts, args: [], networkMode: 'proxy-only', proxySocketPath: '/run/private.sock',
  })
  assert.ok(proxy.includes('--unshare-net') && !proxy.includes('--share-net'))
  assert.ok(proxy.join(' ').includes('--ro-bind /run/private.sock /run/ocp.sock'))
})

test('version probe accepts 0.4.1 and 0.9.0 only above minimum, rejects missing/invalid binaries', async t => {
  const { dir } = await setup(t)
  const file = join(dir, 'probe')
  await assert.rejects(detectBwrapInfo(file), /Missing bwrap/)
  for (const version of ['0.4.0', '0.4.1', '0.9.0', 'unknown']) {
    await writeFile(file, '#!/bin/sh\necho "bubblewrap ' + version + '"\n', { mode: 0o700 })
    if (version === '0.4.1' || version === '0.9.0') {
      assert.equal((await detectBwrapInfo(file)).version, version)
    } else await assert.rejects(detectBwrapInfo(file), /version/)
  }
  await writeFile(file, '#!/bin/sh\necho bubblewrap 0.9.0\n')
  await assert.rejects(detectBwrapInfo(file, { maxProbeBytes: 1 }), /output limit/)
})

test('invalid configuration, traversal and missing bwrap fail closed before executing', async t => {
  const { dir, options } = await setup(t)
  await assert.rejects(runInCowSandbox({ ...options, workspaceDir: dir + '/../src' }), /Invalid/)
  await assert.rejects(runInCowSandbox({ ...options, stagingParent: options.workspaceDir }), /inside/)
  await assert.rejects(runInCowSandbox({ ...options, limits: { timeoutMs: NaN } }), /timeoutMs/)
  await assert.rejects(runInCowSandbox({ ...options, bwrapPath: join(dir, 'missing') }), /Missing bwrap/)
})

test('capture cannot consume forged paths, changed content, links or oversized files', async t => {
  const { dir, workspaceDir, store } = await setup(t)
  const put = (path: string) => captureDiffToArtifactStore(store, workspaceDir, {
    created: [{ path, digest: digest('data'), bytes: 4, executable: false }], modified: [], deleted: [],
  })
  for (const path of ['../src/x', '/etc/passwd', 'a/../../x', '..\\x']) await assert.rejects(put(path), /path/)
  await assert.rejects(put('x'), /Missing/)
  const x = join(workspaceDir, 'x')
  await writeFile(x, 'more')
  await assert.rejects(put('x'), /Stale/)
  await link(x, join(dir, 'hard'))
  await assert.rejects(put('x'), /link/)
  await rm(x)
  await symlink('/etc', x)
  await assert.rejects(put('x/passwd'), /link/)
  await rm(x)
  await writeFile(x, 'data')
  await assert.rejects(captureDiffToArtifactStore(store, workspaceDir, {
    created: [], modified: [], deleted: [],
  }, { maxWorkspaceBytes: 3 }), /byte limit/)
  await put('x')
  assert.deepEqual(await store.get(digest('data')), Buffer.from('data'))
})

async function real(t: TestContext) {
  try {
    await access('/usr/bin/bwrap')
    execFileSync('/usr/bin/bwrap', ['--unshare-user', '--ro-bind', '/', '/', '/bin/true'], {
      stdio: 'ignore', timeout: 3000,
    })
  } catch {
    t.skip('host bwrap with unprivileged userns required')
    return
  }
  return setup(t)
}

test('real bwrap: sorted diff, original immutable, whole artifact roundtrip, cleanup', async t => {
  const f = await real(t)
  if (!f) return
  const { workspaceDir, stagingParent, run, store } = f
  for (const name of ['edit', 'remove', 'same']) await writeFile(join(workspaceDir, name), 'before')
  const script = 'printf after > edit; rm remove; mkdir sub; printf z > z; printf x > sub/x; pwd'
  const { stdout, manifest } = await run(script)
  assert.equal(stdout, '/workspace\n')
  assert.deepEqual(manifest, (await run(script)).manifest)
  assert.deepEqual(manifest.created.map(e => e.path), ['sub/x', 'z'])
  assert.deepEqual(manifest.modified.map(e => e.path), ['edit'])
  assert.deepEqual(manifest.deleted.map(e => e.path), ['remove'])
  assert.equal(manifest.deleted[0].digest, digest('before'))
  assert.equal(manifest.modified[0].digest, digest('after'))
  for (const e of [...manifest.created, ...manifest.modified]) assert.equal((await store.get(e.digest)).length, e.bytes)
  assert.equal(await readFile(join(workspaceDir, 'edit'), 'utf8'), 'before')
  assert.deepEqual((await readdir(workspaceDir)).sort(), ['edit', 'remove', 'same'])
  assert.deepEqual(await readdir(stagingParent), [])
})

test('real bwrap: no host secrets or root files; no output symlinks, FIFO, input links', async t => {
  const f = await real(t)
  if (!f) return
  const { run, workspaceDir, stagingParent } = f
  process.env.COW_TEST_COOKIE = 'must-not-appear'
  try {
    const { stdout } = await run('test ! -r /etc/passwd; env')
    assert.doesNotMatch(stdout, /COW_TEST_COOKIE|must-not-appear/)
  } finally { delete process.env.COW_TEST_COOKIE }
  await assert.rejects(run('ln -s ../../etc/passwd escape'), /link/)
  await assert.rejects(run('mkfifo pipe'), /special/)
  await symlink('/etc', join(workspaceDir, 'link'))
  await assert.rejects(run('exit 0'), /link/)
  assert.deepEqual(await readdir(stagingParent), [])
})

test('real bwrap: timeout reaps group, combined output overflow, nonzero exit and blob errors clean stage', async t => {
  const f = await real(t)
  if (!f) return
  const { dir, options, stagingParent, run } = f
  await assert.rejects(runInCowSandbox({
    ...options, args: ['-c', 'sleep 30 & wait'], limits: { timeoutMs: 200 },
  }), /timeout/)
  await assert.rejects(runInCowSandbox({
    ...options, args: ['-c', 'printf 123; printf 456 >&2'], limits: { maxOutputBytes: 5 },
  }), /output limit/)
  await assert.rejects(run('exit 7'), /code 7/)
  await assert.rejects(run('mkdir d; touch d/x; chmod 000 d; exit 4'), /code 4/)
  await assert.rejects(runInCowSandbox({
    ...options, args: ['-c', 'printf ab > large'], limits: { maxWorkspaceBytes: 1 },
  }), /byte limit/)
  const tiny = createArtifactStore({ rootDir: join(dir, 'tiny'), limits: { maxArtifactBytes: 1 } })
  await assert.rejects(runInCowSandbox({
    ...options, args: ['-c', 'printf abc > output'], artifactStore: tiny,
  }), /exceeds/)
  assert.deepEqual(await readdir(stagingParent), [])
})
