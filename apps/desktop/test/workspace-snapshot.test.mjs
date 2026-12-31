import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'

import { snapshotWorkspace } from '../src/host/workspace/snapshot.mjs'

const execFile = promisify(execFileCb)

async function git(cwd, args) {
  const result = await execFile('git', ['-C', cwd, ...args], { timeout: 8_000 })
  return String(result.stdout || '').trim()
}

test('snapshot writes refs/clarvy/* without moving HEAD or the current branch', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'clarvy-snap-'))
  try {
    await execFile('git', ['init', '-b', 'main'], { cwd: directory })
    await execFile('git', ['config', 'user.email', 's5@example.com'], { cwd: directory })
    await execFile('git', ['config', 'user.name', 'S5'], { cwd: directory })
    await writeFile(path.join(directory, 'README'), 's5\n')
    await execFile('git', ['add', 'README'], { cwd: directory })
    await execFile('git', ['commit', '-m', 'init'], { cwd: directory })
    const headBefore = await git(directory, ['rev-parse', 'HEAD'])
    const branchBefore = await git(directory, ['symbolic-ref', 'HEAD'])
    const snapped = await snapshotWorkspace(directory, { now: () => new Date('2026-09-06T12:00:00.000Z') })
    assert.equal(snapped.ok, true)
    assert.equal(snapped.ref, 'refs/clarvy/pre-session-2026-09-06T12-00-00-000Z')
    const resolved = await git(directory, ['rev-parse', snapped.ref])
    assert.equal(resolved, headBefore)
    assert.equal(await git(directory, ['rev-parse', 'HEAD']), headBefore)
    assert.equal(await git(directory, ['symbolic-ref', 'HEAD']), branchBefore)
    const branches = await git(directory, ['branch'])
    assert.equal(branches.includes('pre-session'), false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

async function fixtureRepo(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'clarvy-snapshot-repo-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await git(root, ['init', '-b', 'main'])
  await git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', path.basename(root)])
  return root
}

test('selecting a subfolder never creates a snapshot in its parent repository', async t => {
  const root = await fixtureRepo(t)
  const child = path.join(root, 'selected folder')
  await mkdir(child)
  const result = await snapshotWorkspace(child)
  assert.equal(await git(root, ['for-each-ref', '--format=%(refname)', 'refs/clarvy/']), '')
  assert.deepEqual(result, { ok: false, warning: 'not-a-git-repository' })
})

test('a parent .git pointer does not authorize writes to the parent', async t => {
  const root = await fixtureRepo(t)
  const child = path.join(root, 'selected folder')
  await mkdir(child)
  await writeFile(path.join(child, '.git'), 'gitdir: ../.git\n')
  const result = await snapshotWorkspace(child)
  assert.equal(await git(root, ['for-each-ref', '--format=%(refname)', 'refs/clarvy/']), '')
  assert.deepEqual(result, { ok: false, warning: 'not-a-git-repository' })
})

test('selecting a repository ignores inherited Git repository and worktree overrides', async t => {
  const other = await fixtureRepo(t)
  const selected = await fixtureRepo(t)
  const overrides = { GIT_DIR: path.join(other, '.git'), GIT_COMMON_DIR: path.join(other, '.git'), GIT_WORK_TREE: other }
  const saved = { ...process.env }
  let result
  try {
    Object.assign(process.env, overrides)
    result = await snapshotWorkspace(selected)
  } finally {
    for (const key of Object.keys(overrides)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
  assert.equal(await git(other, ['for-each-ref', '--format=%(refname)', 'refs/clarvy/']), '')
  assert.equal(result.ok, true)
  assert.equal(await git(selected, ['rev-parse', result.ref]), await git(selected, ['rev-parse', 'HEAD']))
})

test('explicitly selected linked worktrees retain snapshot support', async t => {
  const root = await fixtureRepo(t)
  const linked = path.join(root, 'selected worktree')
  await git(root, ['worktree', 'add', '--detach', linked, 'HEAD'])
  const result = await snapshotWorkspace(linked)
  assert.equal(result.ok, true)
  assert.equal(await git(linked, ['rev-parse', result.ref]), await git(linked, ['rev-parse', 'HEAD']))
})

test('snapshot of a non-git directory returns a warning and does not throw', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'clarvy-nongit-'))
  try {
    const result = await snapshotWorkspace(directory)
    assert.equal(result.ok, false)
    assert.equal(result.warning, 'not-a-git-repository')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('snapshot warns when git is not on PATH', async () => {
  const result = await snapshotWorkspace('/tmp', {
    execFile: (_cmd, _args, _opts, callback) => {
      const error = new Error('not found')
      error.code = 'ENOENT'
      callback(error, '', '')
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.warning, 'git-not-found')
})
