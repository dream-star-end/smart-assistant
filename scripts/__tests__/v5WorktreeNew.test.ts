import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const runner = path.join(root, 'scripts/v5-worktree-new.sh')

test('isolated worktree prechecks: admission, coalescing, guest and preemption', t => {
  if (process.platform !== 'linux') return t.skip('Linux host admission')
  for (const part of ['client', 'peer', 'guard', 'runtime', 'router', 'slots', 'health', 'cold']) {
    execFileSync('python3', ['-I', '-B', path.join(root, 'scripts/lib/v5_pool_' + part + '_checks.py')], {
      cwd: root, timeout: 60000,
    })
  }
})

test('isolated root-ts: cross-project diagnostics and physical seed replay', t => {
  if (process.platform !== 'linux') return t.skip('Linux guest filesystem')
  execFileSync('python3', ['-I', '-B', path.join(root, 'scripts/lib/v5_pool_seed_checks.py')], {
    cwd: root, timeout: 240000,
  })
})

function sh(args: string[], env: NodeJS.ProcessEnv = {}, cwd?: string) {
  return spawnSync('bash', [runner, ...args], {
    cwd: cwd ?? root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

function fakeDonor(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'v5-wt-donor-'))
  const git = (a: string[]) => {
    const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    return r
  }
  git(['init', '-b', 'feat/v5-aurora-rewrite'])
  git(['config', 'user.email', 'wt-b2@example.test'])
  git(['config', 'user.name', 'wt-b2'])
  writeFileSync(path.join(dir, 'README.md'), 'donor\n')
  writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: 'openclaude', private: true, workspaces: ['packages/*'] })}\n`,
  )
  mkdirSync(path.join(dir, 'packages/protocol/src'), { recursive: true })
  writeFileSync(
    path.join(dir, 'packages/protocol/package.json'),
    `${JSON.stringify({ name: '@openclaude/protocol', type: 'module', exports: { '.': './src/index.ts' } })}\n`,
  )
  writeFileSync(path.join(dir, 'packages/protocol/src/index.ts'), 'export const mark = "donor"\n')
  mkdirSync(path.join(dir, 'packages/protocol/dist-types'), { recursive: true })
  writeFileSync(path.join(dir, 'packages/protocol/dist-types/.tsbuildinfo'), '{"version":"fake"}\n')
  writeFileSync(path.join(dir, 'packages/protocol/dist-types/index.d.ts'), 'export {}\n')
  mkdirSync(path.join(dir, 'node_modules/.bin'), { recursive: true })
  mkdirSync(path.join(dir, 'node_modules/typescript/bin'), { recursive: true })
  writeFileSync(
    path.join(dir, 'node_modules/typescript/bin/tsc'),
    '#!/bin/sh\necho "Version 5.0.0-fake"\n',
  )
  chmodSync(path.join(dir, 'node_modules/typescript/bin/tsc'), 0o755)
  mkdirSync(path.join(dir, 'node_modules/tsx/dist'), { recursive: true })
  writeFileSync(
    path.join(dir, 'node_modules/tsx/dist/cli.mjs'),
    '#!/usr/bin/env node\nconsole.log("tsx 4.0.0-fake")\n',
  )
  chmodSync(path.join(dir, 'node_modules/tsx/dist/cli.mjs'), 0o755)
  symlinkSync('../typescript/bin/tsc', path.join(dir, 'node_modules/.bin/tsc'))
  symlinkSync('../tsx/dist/cli.mjs', path.join(dir, 'node_modules/.bin/tsx'))
  // 复现缺陷:相对链接。整棵 node_modules 被软链时会解析进 donor。
  mkdirSync(path.join(dir, 'node_modules/@openclaude'), { recursive: true })
  symlinkSync('../../packages/protocol', path.join(dir, 'node_modules/@openclaude/protocol'))
  writeFileSync(path.join(dir, '.gitignore'), 'node_modules\ndist-types\n')
  git(['add', '.'])
  git(['commit', '-m', 'donor'])
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('personal disk budget, verified Web scopes and read-only inventory guards', () => {
  for (const suite of [
    'web_scopes_cache', 'v5_space_budget', 'selfhost_image_space', 'v5_tape_storage_report', 'v5_disk_gc_admission',
  ]) {
    execFileSync('python3', ['-I', '-B', path.join(root, 'scripts/__tests__/test_' + suite + '.py')], {
      cwd: root, timeout: 30000,
    })
  }
})

test('private Web scopes: exact lock and nested manifests, no links to live, no partial fallback', () => {
  const source = path.join(root, 'scripts/lib/v5-worktree-web-scopes.py')
  assert.match(readFileSync(runner, 'utf8'), /lib\/v5-worktree-web-scopes\.py" "\$wt"/)
  const result = spawnSync('python3', ['-I', '-B', '-', source], {
    encoding: 'utf8', input: `
import json, runpy, sys, tempfile
from pathlib import Path
restore = runpy.run_path(sys.argv[1])['supplement']
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp).resolve()
    tree = base / 'isolated'
    rel = base / 'rel-abcdef123-test'
    root = 'node_modules/@ui/core'
    web = 'packages/web-react/node_modules/@ui/view'
    nested = web + '/node_modules/icons'
    def put(name, value):
        name.parent.mkdir(parents=True, exist_ok=True)
        name.write_text(json.dumps(value))
    put(tree / '.git', {})
    (tree / 'node_modules').mkdir()
    (tree / 'packages/web-react').mkdir(parents=True)
    pkgs = {p: {'version':'1.0.0'} for p in [root, web, nested]}
    for key in pkgs:
        put(rel / key / 'package.json', dict(pkgs[key], name=key.split('node_modules/')[-1]))
    pkgs['packages/web-react'] = {'dependencies': {'@ui/core':'1', '@ui/view':'1', '@openclaude/foo':'*'}}
    put(tree / 'package-lock.json', {'packages':pkgs})
    put(rel / '.complete', {'schemaVersion':2,'sourceCommit':'abcdef123'+'0'*31,'artifactSha256':'a'*64})
    def denied():
        try:
            restore(tree, rel, base)
        except (ValueError, OSError):
            assert not (tree / root).exists() and not (tree / web).exists()
            return
        raise AssertionError('unsafe release accepted')
    put(rel / 'package-lock.json', {})
    denied()
    put(rel / 'package-lock.json', {'packages':pkgs})
    put(rel / nested / 'package.json', {'name':'icons','version':'2'})
    denied()
    put(rel / nested / 'package.json', {'name':'icons','version':'1.0.0'})
    link = rel / root / 'linked'
    link.symlink_to(tree)
    denied()
    link.unlink()
    target = tree / 'packages/web-react/node_modules'
    target.symlink_to(base)
    denied()
    assert not (base / '@ui').exists()
    target.unlink()
    poison = rel / '.poisoned'
    poison.touch()
    denied()
    poison.unlink()
    restore(tree, rel, base)
    for key in [root, web, nested]:
        actual = tree / key / 'package.json'
        assert actual.is_file() and not actual.samefile(rel / key / 'package.json')
        assert actual.resolve() == actual
    rel.rename(base / 'retired')
    restore(tree, rel, base)
    assert (tree / nested / 'package.json').is_file()
`,
  })
  assert.equal(result.status, 0, result.stderr)
})

test('refuses to clobber an existing path and rejects a bad name', () => {
  const bad = sh(['../escape'])
  assert.equal(bad.status, 2)
  assert.match(bad.stderr, /非法 name/)

  const help = sh(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--fresh/)
  assert.match(help.stdout, /--report/)
  assert.match(help.stdout, /--self-check/)
})

test('personal trunk uses the exact remote head, not a shared checkout, stale tracking ref or tag', () => {
  const donor = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-wt-trunk-'))
  const remote = path.join(base, 'upstream')
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
  const trunk = 'feat/v5-aurora-rewrite'
  try {
    const old = git(donor.dir, 'rev-parse', 'HEAD')
    git(base, 'clone', '-q', donor.dir, remote)
    git(remote, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'new')
    const tip = git(remote, 'rev-parse', 'HEAD')
    git(remote, 'tag', trunk, old)
    git(donor.dir, 'remote', 'add', 'origin', remote)
    git(donor.dir, 'update-ref', 'refs/remotes/origin/' + trunk, old)
    git(donor.dir, 'tag', trunk, old)
    // Even a refspec aimed at the other controller must not update it.
    git(donor.dir, 'switch', '--quiet', '--detach', old)
    git(donor.dir, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*')

    // Relocate only the personal donor and substitute the admission boundary:
    // use real Git worktrees, without the host disk lock, SDKs or cache setup.
    const fixture = path.join(base, 'new.sh')
    writeFileSync(fixture, readFileSync(runner, 'utf8').replaceAll('/opt/openclaude/openclaude-v5-selfhost', donor.dir))
    mkdirSync(path.join(base, 'lib'))
    writeFileSync(path.join(base, 'lib/v5-worktree-admission.sh'), `
v5_worktree_admit() {
  [[ "$2" == materialize_worktree ]]
  git -C "$3" worktree add -q -b "$4" "$5" "$6"
}
`)
    const run = (name: string, ...args: string[]) =>
      spawnSync('bash', [fixture, '--donor', donor.dir + '/', '--base-dir', base, name, ...args], {
        encoding: 'utf8', env: { ...process.env, OC_V5_WORKTREE_BASE_BRANCH: '' },
      })
    const tree = (name: string) => path.join(base, 'openclaude-v5-' + name)
    for (const [i, args] of [[], [trunk], ['origin/' + trunk], ['refs/heads/' + trunk],
      ['remotes/origin/' + trunk], ['refs/remotes/origin/' + trunk]].entries()) {
      const name = 'probe' + i
      const made = run(name, ...args)
      assert.equal(made.status, 0, made.stderr)
      assert.equal(git(tree(name), 'rev-parse', 'HEAD'), tip)
    }
    assert.equal(git(donor.dir, 'show-ref', '--verify', '--hash', 'refs/heads/' + trunk), old)
    const tracking = 'refs/remotes/origin/' + trunk
    assert.equal(git(donor.dir, 'show-ref', '--verify', '--hash', tracking), tip)
    git(donor.dir, 'symbolic-ref', tracking, 'refs/heads/' + trunk)
    assert.equal(run('alias').status, 2)
    assert.equal(existsSync(tree('alias')), false)
    assert.equal(git(donor.dir, 'show-ref', '--verify', '--hash', 'refs/heads/' + trunk), old)
    git(donor.dir, 'symbolic-ref', '--delete', tracking)
    git(donor.dir, 'update-ref', tracking, tip)
    git(remote, 'branch', '-m', 'other')
    assert.equal(run('tagonly').status, 2)
    assert.equal(existsSync(tree('tagonly')), false)
    git(donor.dir, 'remote', 'set-url', 'origin', path.join(base, 'missing'))
    assert.equal(run('offline', 'origin/' + trunk).status, 2)
    assert.equal(existsSync(tree('offline')), false)
    const pinned = run('pinned', old)
    assert.equal(pinned.status, 0, pinned.stderr)
    assert.equal(git(tree('pinned'), 'rev-parse', 'HEAD'), old)
  } finally {
    rmSync(base, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('shared tree self-points @openclaude/* and keeps third-party on donor', () => {
  const donor = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-wt-base-'))
  const cache = mkdtempSync(path.join(tmpdir(), 'v5-wt-cache-'))
  try {
    mkdirSync(path.join(donor.dir, 'node_modules/.cache'))
    mkdirSync(path.join(donor.dir, 'packages/protocol/node_modules/.vite'), { recursive: true })
    mkdirSync(path.join(donor.dir, 'packages/protocol/node_modules/local-dep'))
    const created = sh(['probe1', 'feat/v5-aurora-rewrite'], {
      OC_V5_CANONICAL: donor.dir,
      OC_V5_WORKTREE_BASE_DIR: base,
      OC_V5_WORKTREE_CACHE: cache,
    })
    assert.equal(created.status, 0, created.stderr + created.stdout)
    assert.match(created.stdout, /symlink/)
    assert.match(created.stdout, /\.bin 可用/)
    assert.match(created.stdout, /tsc cold:/)
    assert.equal(existsSync(path.join(base, 'openclaude-v5-probe1/packages/protocol/dist-types')), false)
    assert.match(created.stdout, /自检通过/)

    const wt = path.join(base, 'openclaude-v5-probe1')
    assert.equal(existsSync(path.join(wt, 'node_modules/.cache')), false)
    const nested = path.join(wt, 'packages/protocol/node_modules')
    assert.ok(lstatSync(nested).isDirectory())
    assert.equal(existsSync(path.join(nested, '.vite')), false)
    assert.equal(
      realpathSync(path.join(nested, 'local-dep')),
      path.join(donor.dir, 'packages/protocol/node_modules/local-dep'),
    )
    mkdirSync(path.join(donor.dir, 'packages/protocol/node_modules/@openclaude'))
    assert.equal(existsSync(path.join(nested, '@openclaude')), false)
    const proto = realpathSync(path.join(wt, 'node_modules/@openclaude/protocol'))
    assert.equal(
      readlinkSync(path.join(wt, 'node_modules/@openclaude/protocol')),
      '../../packages/protocol',
    )
    const tscPkg = realpathSync(path.join(wt, 'node_modules/typescript'))
    assert.equal(proto, realpathSync(path.join(wt, 'packages/protocol')))
    assert.ok(tscPkg.startsWith(realpathSync(donor.dir) + path.sep), tscPkg)
    assert.notEqual(proto, realpathSync(path.join(donor.dir, 'packages/protocol')))

    const tsc = spawnSync(path.join(wt, 'node_modules/.bin/tsc'), ['--version'], {
      encoding: 'utf8',
    })
    assert.equal(tsc.status, 0, tsc.stderr)
    assert.match(tsc.stdout, /5\.0\.0-fake/)

    const check = sh(['--self-check', wt], { OC_V5_CANONICAL: donor.dir })
    assert.equal(check.status, 0, check.stderr + check.stdout)

    const again = sh(['probe1', 'feat/v5-aurora-rewrite'], {
      OC_V5_CANONICAL: donor.dir,
      OC_V5_WORKTREE_BASE_DIR: base,
      OC_V5_WORKTREE_CACHE: cache,
    })
    assert.equal(again.status, 2, again.stdout + again.stderr)
    assert.match(again.stderr, /目标路径已存在/)

    const report = sh(['--report'], { OC_V5_WORKTREE_BASE_DIR: base })
    assert.equal(report.status, 0, report.stderr)
    assert.match(report.stdout, /只列不删/)
    assert.match(report.stdout, /openclaude-v5-probe1/)
  } finally {
    const wt = path.join(base, 'openclaude-v5-probe1')
    spawnSync('git', ['-C', donor.dir, 'worktree', 'remove', '--force', wt], { encoding: 'utf8' })
    rmSync(base, { recursive: true, force: true })
    rmSync(cache, { recursive: true, force: true })
    donor.cleanup()
  }
})

const seedScript = path.join(root, 'scripts/lib/build-v5-worktree-tsc-seed.mjs')
const tsc = path.join(root, 'node_modules/typescript/bin/tsc')

function project(dir: string) {
  // The donor's ordinary output remains stale. Use the real TS API and CLI,
  // not its --version stub, for a two-project solution and a real dependency.
  const put = (name: string, value: unknown) => {
    const file = path.join(dir, name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
  }
  symlinkSync(realpathSync(path.join(root, 'node_modules/typescript/lib')), path.join(dir, 'node_modules/typescript/lib'))
  put('node_modules/typescript/package.json', { main: './lib/typescript.js' })
  put('node_modules/fixture-dep/index.d.ts', 'export type Id = number\n')
  put('tsconfig.json', { files: [], references: [{ path: 'packages/client' }] })
  put('tsconfig.base.json', {
    compilerOptions: {
      composite: true, declaration: true, emitDeclarationOnly: true, strict: true,
      moduleResolution: 'node', types: [], lib: ['es5'],
    },
  })
  for (const pkg of ['protocol', 'client']) {
    put('packages/' + pkg + '/tsconfig.json', {
      extends: '../../tsconfig.base.json',
      compilerOptions: { outDir: 'dist-types', tsBuildInfoFile: 'dist-types/.tsbuildinfo' },
      include: ['src'], references: pkg === 'client' ? [{ path: '../protocol' }] : [],
    })
  }
  put('packages/protocol/src/index.ts', 'import type { Id } from "fixture-dep"; export const getFenceState = (): Id => 42\n')
  put('packages/client/package.json', { name: '@openclaude/client' })
  put('packages/client/src/index.ts', 'import { getFenceState } from "../../protocol/src/index"; export const n: number = getFenceState()\n')
  for (const args of [['add', '.'], ['commit', '-m', 'real solution']]) {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  return put
}

test('only a complete verified build seeds parallel siblings, even on the same HEAD', async () => {
  const donor = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-wt-seeds-'))
  const cache = path.join(base, 'legacy')
  const env = {
    ...process.env, OC_V5_CANONICAL: donor.dir, OC_V5_WORKTREE_BASE_DIR: base,
    OC_V5_WORKTREE_CACHE: cache, HOME: path.join(base, 'home'),
  }
  const tree = (name: string) => path.join(base, 'openclaude-v5-' + name)
  const seed = 'packages/protocol/dist-types/.tsbuildinfo'
  const decl = 'packages/protocol/dist-types/src/index.d.ts'
  const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8' })
  const create = (name: string) => {
    const r = sh([name, 'HEAD'], env)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    return tree(name)
  }
  try {
    const put = project(donor.dir)
    put('packages/protocol/node_modules/local/dist-types/.tsbuildinfo', 'third-party')
    const producer = create('producer')
    assert.equal(existsSync(path.join(producer, seed)), false, 'uncertified donor output')
    const publish = () => run(producer, seedScript, 'publish')
    const first = publish()
    assert.equal(first.status, 0, first.stdout + first.stderr)
    assert.equal(existsSync(path.join(producer, seed)), false, 'publisher does not write to checkout')
    const vault = path.join(env.HOME, '.cache/oc-v5-worktree-tsc-v1')
    const slot = path.join(vault, readdirSync(vault).find(f => f.endsWith('.gz'))!)
    const bytes = readFileSync(slot)
    writeFileSync(slot + '.tmp', bytes.subarray(0, 100))
    const results = await Promise.allSettled(['left', 'right'].map(name =>
      promisify(execFile)('bash', [runner, name, 'HEAD'], { env })))
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
      assert.match(result.value.stdout, /verified private seed: 2 packages/)
    }
    assert.equal(existsSync(cache), false)
    const left = tree('left'), right = tree('right')
    for (const wt of [left, right]) {
      assert.match(readFileSync(path.join(wt, decl), 'utf8'), /getFenceState/)
      assert.ok(existsSync(path.join(wt, 'packages/client/dist-types/.tsbuildinfo')))
      assert.equal(run(wt, tsc, '--build').status, 0)
    }
    const prior = readFileSync(path.join(right, seed))
    writeFileSync(path.join(left, seed), 'changed')
    assert.deepEqual(readFileSync(path.join(right, seed)), prior)
    assert.equal(readFileSync(path.join(donor.dir, seed), 'utf8'), '{"version":"fake"}' + '\n')
    writeFileSync(path.join(right, decl), 'developer data')
    assert.notEqual(run(right, seedScript, 'restore').status, 0)
    assert.equal(readFileSync(path.join(right, decl), 'utf8'), 'developer data')

    const cold = () => {
      const r = run(producer, seedScript, 'restore')
      assert.equal(r.status, 0, r.stderr)
      assert.match(r.stdout, /cold:/)
      assert.equal(existsSync(path.join(producer, seed)), false)
    }
    writeFileSync(slot, bytes.subarray(0, 100))
    cold()
    writeFileSync(slot, bytes)
    for (const f of ['tsconfig.base.json', 'packages/client/tsconfig.json', 'node_modules/fixture-dep/index.d.ts']) {
      const p = path.join(producer, f)
      const old = readFileSync(p)
      try {
        writeFileSync(p, old.toString() + '\n')
        cold()
      } finally { writeFileSync(p, old) }
    }
    writeFileSync(path.join(producer, 'packages/protocol/src/new.ts'), 'export const bad: number = "oops"\n')
    cold()
    const failed = publish()
    assert.notEqual(failed.status, 0)
    assert.match(failed.stdout + failed.stderr, /TS2322/)
    assert.deepEqual(readFileSync(slot), bytes, 'no partial or failed publication')
    const real = run(producer, tsc, '--build')
    assert.notEqual(real.status, 0)
    assert.match(real.stdout, /TS2322/)
  } finally {
    rmSync(base, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('web-only noEmit seed: verify inputs, isolate siblings and keep real tsc authoritative', async () => {
  const donor = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-wt-web-'))
  const env = { ...process.env, OC_V5_CANONICAL: donor.dir, OC_V5_WORKTREE_BASE_DIR: base, HOME: path.join(base, 'home') }
  const tree = (name: string) => path.join(base, 'openclaude-v5-' + name)
  const info = 'packages/web-react/tsconfig.tsbuildinfo'
  const src = 'packages/web-react/src/index.ts'
  const config = 'packages/web-react/tsconfig.json'
  const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8' })
  try {
    const put = project(donor.dir)
    put('packages/web-react/package.json', { name: '@openclaude/web-react' })
    put(config, {
      compilerOptions: { noEmit: true, incremental: true, tsBuildInfoFile: 'tsconfig.tsbuildinfo',
        strict: true, moduleResolution: 'node', types: [], lib: ['es5'] },
      include: ['src'], references: [],
    })
    put(src, 'import type { Id } from "fixture-dep"; export const n: Id = 1\n')
    for (const args of [['add', 'packages/web-react'], ['commit', '-m', 'web']]) {
      execFileSync('git', args, { cwd: donor.dir })
    }
    put(info, 'untrusted donor')
    const created = sh(['web', 'HEAD'], env)
    assert.equal(created.status, 0, created.stdout + created.stderr)
    const publisher = tree('web')
    assert.equal(existsSync(path.join(publisher, info)), false)
    const publish = () => run(publisher, seedScript, 'publish-web')
    const first = publish()
    assert.equal(first.status, 0, first.stdout + first.stderr)
    assert.match(first.stdout, /published web:/)
    assert.equal(existsSync(path.join(publisher, info)), false)
    const vault = path.join(env.HOME, '.cache/oc-v5-worktree-tsc-v1')
    const slot = path.join(vault, readdirSync(vault).find(f => f.endsWith('.web.gz'))!)
    const bytes = readFileSync(slot)
    const trees = await Promise.all(['web-a', 'web-b'].map(async name => {
      const result = await promisify(execFile)('bash', [runner, name, 'HEAD'], { env })
      assert.match(result.stdout, /verified private web seed/)
      return tree(name)
    }))
    const [left, right] = trees as [string, string]
    const check = (dir: string) => run(dir, tsc, '-b', 'packages/web-react', '--verbose')
    for (const wt of trees) {
      const file = path.join(wt, info)
      assert.equal(lstatSync(file).nlink, 1)
      assert.equal(existsSync(path.join(wt, 'packages/protocol/dist-types/.tsbuildinfo')), false)
      const warm = check(wt)
      assert.equal(warm.status, 0, warm.stdout + warm.stderr)
      assert.match(warm.stdout, /is up to date/)
    }
    assert.notEqual(lstatSync(path.join(left, info)).ino, lstatSync(path.join(right, info)).ino)
    writeFileSync(path.join(left, info), 'developer output')
    assert.notEqual(run(left, seedScript, 'restore-web').status, 0)
    assert.equal(readFileSync(path.join(left, info), 'utf8'), 'developer output')
    assert.equal(readFileSync(path.join(donor.dir, info), 'utf8'), 'untrusted donor')
    const cold = () => {
      const r = run(publisher, seedScript, 'restore')
      assert.equal(r.status, 0, r.stderr)
      assert.match(r.stdout, /web tsc cold:/)
      assert.equal(existsSync(path.join(publisher, info)), false)
    }
    writeFileSync(slot, bytes.subarray(0, 100))
    cold()
    writeFileSync(slot, bytes)
    for (const f of [config, src, 'node_modules/fixture-dep/index.d.ts']) {
      const file = path.join(publisher, f)
      const old = readFileSync(file)
      try { writeFileSync(file, old.toString() + '\n'); cold() } finally { writeFileSync(file, old) }
    }
    const publisherInfo = path.join(publisher, info)
    symlinkSync(path.join(donor.dir, info), publisherInfo)
    assert.notEqual(run(publisher, seedScript, 'restore-web').status, 0)
    assert.equal(readFileSync(path.join(donor.dir, info), 'utf8'), 'untrusted donor')
    rmSync(publisherInfo)
    const bad = 'export const bad: number = "oops"\n'
    writeFileSync(path.join(publisher, 'packages/web-react/src/new.ts'), bad)
    cold()
    const failed = publish()
    assert.notEqual(failed.status, 0)
    assert.match(failed.stdout + failed.stderr, /TS2322/)
    assert.deepEqual(readFileSync(slot), bytes)
    writeFileSync(path.join(right, src), bad)
    const real = check(right)
    assert.notEqual(real.status, 0)
    assert.match(real.stdout + real.stderr, /TS2322/)
  } finally {
    rmSync(base, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('--heal rebinds a whole-tree node_modules symlink back onto this worktree', () => {
  const donor = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-wt-heal-bug-'))
  const cache = mkdtempSync(path.join(tmpdir(), 'v5-wt-cache-'))
  try {
    const created = sh(['healbug', 'feat/v5-aurora-rewrite'], {
      OC_V5_CANONICAL: donor.dir,
      OC_V5_WORKTREE_BASE_DIR: base,
      OC_V5_WORKTREE_CACHE: cache,
    })
    assert.equal(created.status, 0, created.stderr + created.stdout)
    const wt = path.join(base, 'openclaude-v5-healbug')

    rmSync(path.join(wt, 'node_modules'), { recursive: true, force: true })
    symlinkSync(path.join(donor.dir, 'node_modules'), path.join(wt, 'node_modules'))
    const leaked = realpathSync(path.join(wt, 'node_modules/@openclaude/protocol'))
    assert.equal(leaked, realpathSync(path.join(donor.dir, 'packages/protocol')))

    const broken = sh(['--self-check', wt], { OC_V5_CANONICAL: donor.dir })
    assert.equal(broken.status, 2, broken.stdout + broken.stderr)
    assert.match(broken.stderr, /不在本树/)

    const heal = sh(['--heal', wt], { OC_V5_CANONICAL: donor.dir })
    assert.equal(heal.status, 0, heal.stdout + heal.stderr)
    assert.match(heal.stdout, /拆开重绑|自指/)
    const fixed = realpathSync(path.join(wt, 'node_modules/@openclaude/protocol'))
    assert.equal(fixed, realpathSync(path.join(wt, 'packages/protocol')))
    const tscPkg = realpathSync(path.join(wt, 'node_modules/typescript'))
    assert.ok(tscPkg.startsWith(realpathSync(donor.dir) + path.sep), tscPkg)
  } finally {
    const wt = path.join(base, 'openclaude-v5-healbug')
    spawnSync('git', ['-C', donor.dir, 'worktree', 'remove', '--force', wt], { encoding: 'utf8' })
    rmSync(base, { recursive: true, force: true })
    rmSync(cache, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('self-check rejects a wrong in-tree package, unreadable metadata and mismatched locks', () => {
  const donor = fakeDonor()
  const wt = mkdtempSync(path.join(tmpdir(), 'v5-wt-isolation-'))
  const env = { OC_V5_CANONICAL: donor.dir }
  const check = () => sh(['--self-check', wt], env)
  try {
    mkdirSync(path.join(wt, 'packages/a'), { recursive: true })
    mkdirSync(path.join(wt, 'packages/b'), { recursive: true })
    mkdirSync(path.join(wt, 'node_modules/@openclaude'), { recursive: true })
    writeFileSync(path.join(wt, 'package.json'), '{"workspaces":["packages/*"]}')
    for (const name of ['a', 'b']) {
      writeFileSync(
        path.join(wt, 'packages', name, 'package.json'),
        JSON.stringify({ name: `@openclaude/${name}` }),
      )
      symlinkSync('../../packages/b', path.join(wt, 'node_modules/@openclaude', name))
    }
    assert.equal(check().status, 2, 'link to the wrong package must fail even inside this tree')
    const link = path.join(wt, 'node_modules/@openclaude/a')
    rmSync(link)
    symlinkSync('../../packages/a', link)
    const good = check()
    assert.equal(good.status, 0, good.stderr)
    writeFileSync(path.join(wt, 'package-lock.json'), '{"lockfileVersion":3}')
    writeFileSync(path.join(donor.dir, 'package-lock.json'), '{"lockfileVersion":2}')
    assert.equal(check().status, 2, 'donor dependency graph differs')
    rmSync(path.join(wt, 'package-lock.json'))
    rmSync(path.join(donor.dir, 'package-lock.json'))
    writeFileSync(path.join(wt, 'packages/b/package.json'), '{')
    assert.equal(check().status, 2, 'metadata failure must not become an empty workspace list')
  } finally {
    rmSync(wt, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('--heal drops stale tsbuildinfo when HEAD left the cache bucket', () => {
  const donor = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-wt-heal-'))
  const cache = mkdtempSync(path.join(tmpdir(), 'v5-wt-cache-'))
  try {
    const created = sh(['healme', 'feat/v5-aurora-rewrite'], {
      OC_V5_CANONICAL: donor.dir,
      OC_V5_WORKTREE_BASE_DIR: base,
      OC_V5_WORKTREE_CACHE: cache,
    })
    assert.equal(created.status, 0, created.stderr + created.stdout)
    const wt = path.join(base, 'openclaude-v5-healme')
    writeFileSync(path.join(wt, 'extra.txt'), 'moved\n')
    const commit = spawnSync('git', ['-C', wt, 'add', 'extra.txt'], { encoding: 'utf8' })
    assert.equal(commit.status, 0, commit.stderr)
    const c2 = spawnSync(
      'git',
      ['-C', wt, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'move'],
      { encoding: 'utf8' },
    )
    assert.equal(c2.status, 0, c2.stderr)
    const heal = sh(['--heal', wt], { OC_V5_CANONICAL: donor.dir })
    assert.equal(heal.status, 0, heal.stdout + heal.stderr)
    assert.match(heal.stdout, /丢弃本树 tsbuildinfo/)
  } finally {
    const wt = path.join(base, 'openclaude-v5-healme')
    spawnSync('git', ['-C', donor.dir, 'worktree', 'remove', '--force', wt], { encoding: 'utf8' })
    rmSync(base, { recursive: true, force: true })
    rmSync(cache, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('worktree npm hooks: one cold pass, late sibling reuse, real CLI and changed diagnostics', () => {
  const donor = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-web-hooks-'))
  const env = { ...process.env, CI: '', GITHUB_ACTIONS: '', OC_V5_WORKTREE_AUTO_WEB: '1',
    HOME: path.join(base, 'home'), OC_V5_CANONICAL: donor.dir, OC_V5_WORKTREE_BASE_DIR: base }
  const web = 'packages/web-react'
  const info = web + '/tsconfig.tsbuildinfo'
  const run = (cwd: string, cmd: string, extra = {}) => spawnSync('npm',
    ['run', cmd, '--workspace', web, ...(cmd === 'typecheck' ? ['--', '--verbose'] : [])],
    { cwd, env: { ...env, ...extra }, encoding: 'utf8' })
  try {
    const put = project(donor.dir)
    const rootScripts = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts
    assert.equal(
      rootScripts.typecheck,
      'NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=4608" tsc --build && NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=4608" npm run typecheck --workspace packages/web-react',
    )
    const scripts = JSON.parse(readFileSync(path.join(root, web, 'package.json'), 'utf8')).scripts
    assert.equal(scripts.typecheck, 'NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4608}" tsc -b')
    assert.equal(scripts.bundle, 'NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4608}" vite build')
    assert.equal(
      scripts.build,
      'NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4608}" tsc -b && NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=4608}" vite build',
    )
    put(web + '/package.json', { name: '@openclaude/web-react', scripts })
    put(web + '/tsconfig.json', { compilerOptions: { noEmit: true, incremental: true,
      tsBuildInfoFile: 'tsconfig.tsbuildinfo', strict: true, types: [], lib: ['es5'] }, include: ['src'] })
    put(web + '/src/index.ts', 'export const value: number = 3\n')
    put('scripts/lib/build-v5-worktree-tsc-seed.mjs', readFileSync(seedScript, 'utf8'))
    // Use the actual CLI for both lifecycles. A failed bundle must remain fatal.
    rmSync(path.join(donor.dir, 'node_modules/.bin/tsc'))
    symlinkSync(realpathSync(tsc), path.join(donor.dir, 'node_modules/.bin/tsc'))
    put('node_modules/.bin/vite', '#!/bin/sh\necho VITE_EXECUTED\nexit 34\n')
    chmodSync(path.join(donor.dir, 'node_modules/.bin/vite'), 0o755)
    execFileSync('git', ['add', web, 'scripts'], { cwd: donor.dir })
    execFileSync('git', ['commit', '-m', 'web-hooks'], { cwd: donor.dir })
    const [a, b, c] = ['producer', 'delayed', 'disabled'].map(name => {
      const r = sh([name, 'HEAD'], env)
      assert.equal(r.status, 0, r.stdout + r.stderr)
      return path.join(base, 'openclaude-v5-' + name)
    }) as [string, string, string]
    const no = run(c, 'typecheck', { CI: 'true' })
    assert.equal(no.status, 0, no.stdout + no.stderr)
    assert.match(no.stdout, /Building project/)
    assert.doesNotMatch(no.stdout, /published web/)
    rmSync(path.join(c, info))
    const off = run(c, 'typecheck', { OC_V5_WORKTREE_AUTO_WEB: '0' })
    assert.equal(off.status, 0, off.stdout + off.stderr)
    assert.match(off.stdout, /Building project/)
    const first = run(a, 'typecheck')
    assert.equal(first.status, 0, first.stdout + first.stderr)
    assert.match(first.stdout, /published web:/)
    assert.match(first.stdout, /is up to date/)
    const vault = path.join(env.HOME, '.cache/oc-v5-worktree-tsc-v1')
    const slot = path.join(vault, readdirSync(vault).find(f => f.endsWith('.web.gz'))!)
    const bytes = readFileSync(slot)
    const second = run(b, 'build')
    assert.notEqual(second.status, 0)
    assert.match(second.stdout, /verified private web seed/)
    assert.match(second.stdout, /VITE_EXECUTED/)
    assert.notEqual(lstatSync(path.join(a, info)).ino, lstatSync(path.join(b, info)).ino)
    const again = run(a, 'typecheck')
    assert.equal(again.status, 0, again.stdout + again.stderr)
    assert.doesNotMatch(again.stdout, /published web|verified private web/)
    for (const dir of [a, b]) {
      if (dir === b) rmSync(path.join(b, info))
      writeFileSync(path.join(dir, web, 'src/index.ts'), 'export const wrong: number = "wrong"\n')
      const broken = run(dir, 'typecheck')
      assert.notEqual(broken.status, 0)
      assert.match(broken.stdout + broken.stderr, /TS2322/)
      assert.deepEqual(readFileSync(slot), bytes)
    }
    assert.equal(existsSync(path.join(b, info)), false)
    assert.equal(existsSync(path.join(donor.dir, info)), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('managed tsc CLI: one cold publisher, isolated delayed restores, A/B/A replay, no false green', async t => {
  if (process.platform !== 'linux') return t.skip('Linux host admission')
  const donor = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-cold-siblings-'))
  const vault = path.join(base, 'home/.cache/oc-v5-worktree-tsc-v1')
  const env: NodeJS.ProcessEnv = {
    ...process.env, CI: '', GITHUB_ACTIONS: '', OC_V5_WORKTREE_AUTO_ROOT: '1',
    OC_V5_CANONICAL: donor.dir, OC_V5_WORKTREE_BASE_DIR: base, HOME: path.join(base, 'home'),
    OC_HOST_GATE_SLOTS_DIR: path.join(base, 'slots'), OC_HOST_LEASE_DB_PATH: path.join(base, 'lease.db'),
    OC_HOST_DEPLOY_LOCK_PATH: path.join(base, 'deploy.lock'), OC_HOST_SYSTEMCTL_BIN: 'none',
    OC_HOST_SYSTEMD_RUN_BIN: 'none', OC_HOST_OOM_SCORE_ADJ_FILE: path.join(base, 'oom'),
    OC_HOST_MEMINFO_FILE: path.join(base, 'meminfo'), OC_HOST_POLL_INTERVAL_SEC: '0.1',
  }
  delete env.OC_HOST_GATE_ACTIVE
  const cli = 'node_modules/.bin/tsc'
  const gate = path.join(root, 'scripts/host/oc-host-cmd-gate.sh')
  const src = 'packages/protocol/src/index.ts'
  const file = 'packages/protocol/dist-types/src/index.d.ts'
  const create = (name: string) => {
    const r = sh([name, 'HEAD'], env)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    return path.join(base, 'openclaude-v5-' + name)
  }
  try {
    const put = project(donor.dir)
    const donorBin = path.join(donor.dir, 'node_modules/typescript/bin/tsc')
    rmSync(donorBin)
    symlinkSync(realpathSync(tsc), donorBin)
    for (const file of ['lib/build-v5-worktree-tsc-seed.mjs', 'lib/v5-worktree-tsc.cjs']) {
      put('scripts/' + file, readFileSync(path.join(root, 'scripts', file), 'utf8'))
    }
    execFileSync('git', ['add', 'scripts'], { cwd: donor.dir })
    execFileSync('git', ['commit', '-m', 'managed root build'], { cwd: donor.dir })
    writeFileSync(path.join(base, 'meminfo'), 'MemAvailable: 16000000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n')
    writeFileSync(path.join(base, 'deploy.lock'), '')
    execFileSync('sqlite3', [path.join(base, 'lease.db'),
      'CREATE TABLE train(resource TEXT,status TEXT); CREATE TABLE lease(resource TEXT,status TEXT);'])
    const [a, b, c, d, invalid] = ['a', 'b', 'c', 'd', 'invalid'].map(create)
    assert.ok(lstatSync(path.join(a, cli)).isFile())
    assert.equal(realpathSync(path.join(a, 'node_modules/.bin/tsx')), realpathSync(path.join(donor.dir, 'node_modules/.bin/tsx')))
    assert.ok(lstatSync(path.join(donor.dir, cli)).isSymbolicLink())
    const throughGate = (tree: string) => promisify(execFile)('bash', [gate], {
      env: { ...env, SSH_ORIGINAL_COMMAND: 'cd ' + tree + ' && ' + cli + ' -b' },
    })
    const both = await Promise.allSettled([throughGate(a), throughGate(b)])
    const logs = both.map(r => {
      if (r.status === 'rejected') throw r.reason
      return r.value.stdout
    }).join('\n')
    assert.equal(logs.match(/root tsc published:/g)?.length, 1, logs)
    assert.equal(logs.match(/verified private seed: 2 packages/g)?.length, 1, logs)
    assert.notEqual(lstatSync(path.join(a, file)).ino, lstatSync(path.join(b, file)).ino)
    assert.deepEqual(readFileSync(path.join(a, file)), readFileSync(path.join(b, file)))
    const run = (cwd: string, args: string[] = ['--build', '--verbose'], extra = {}) =>
      spawnSync(path.join(cwd, cli), args, { cwd, encoding: 'utf8', env: { ...env, ...extra } })
    const next = run(a)
    assert.equal(next.status, 0, next.stdout + next.stderr)
    assert.match(next.stdout, /is up to date/)
    assert.doesNotMatch(next.stdout, /published:|Building project/)
    writeFileSync(path.join(c, src), 'export const getFenceState = (): number => 43\n')
    const changed = run(c)
    assert.equal(changed.status, 0, changed.stdout + changed.stderr)
    assert.match(changed.stdout, /root tsc published:/)
    assert.match(changed.stdout, /rechecked root delta: 1 source/)
    const delayed = run(d)
    assert.equal(delayed.status, 0, delayed.stdout + delayed.stderr)
    assert.match(delayed.stdout, /verified private seed: 2 packages/)
    assert.match(delayed.stdout, /is up to date/)
    const generations = readdirSync(vault)
    assert.equal(generations.filter(n => n.endsWith('.previous')).length, 1)
    const prior = generations.map(f => readFileSync(path.join(vault, f)))
    for (const tree of [invalid, d]) {
      writeFileSync(path.join(tree, src), 'export const getFenceState = (): number => "bad"\n')
      const bad = run(tree)
      assert.notEqual(bad.status, 0)
      assert.match(bad.stdout + bad.stderr, /TS2322/)
    }
    assert.equal(existsSync(path.join(invalid, file)), false)
    assert.deepEqual(generations.map(f => readFileSync(path.join(vault, f))), prior)
    const ci = run(invalid, ['--build', '--verbose'], { CI: 'true' })
    assert.notEqual(ci.status, 0)
    assert.match(ci.stdout, /Building project/)
    assert.doesNotMatch(ci.stdout, /root tsc/)
    assert.equal(run(a, ['-b', '--clean']).status, 0)
    assert.equal(existsSync(path.join(a, file)), false)
    assert.equal(existsSync(path.join(b, file)), true)
    assert.equal(readFileSync(path.join(donor.dir, 'packages/protocol/dist-types/.tsbuildinfo'), 'utf8'), '{"version":"fake"}\n')
  } finally {
    rmSync(base, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('cold A/B/A/C/A keeps the verified hot TS generation without copying it or trusting recency', () => {
  const donor = fakeDonor()
  const home = mkdtempSync(path.join(tmpdir(), 'v5-hot-seeds-'))
  const run = (mode: string) => execFileSync(process.execPath, [seedScript, mode], {
    cwd: donor.dir, encoding: 'utf8', env: { ...process.env, HOME: home },
  })
  const web = 'packages/web-react'
  const info = path.join(donor.dir, web, 'tsconfig.tsbuildinfo')
  try {
    const put = project(donor.dir)
    put(web + '/tsconfig.json', { compilerOptions: {
      noEmit: true, incremental: true, tsBuildInfoFile: 'tsconfig.tsbuildinfo', types: [], lib: ['es5'],
    }, include: ['src'] })
    const source = (value: string) => put(web + '/src/index.ts', 'export const x: number = ' + value + '\n')
    source('1')
    run('publish-web')
    source('2')
    run('publish-web')
    const vault = path.join(home, '.cache/oc-v5-worktree-tsc-v1')
    const previous = path.join(vault, readdirSync(vault).find(f => f.endsWith('.previous'))!)
    const inode = lstatSync(previous).ino
    const bytes = readFileSync(previous)
    source('1')
    assert.match(run('restore-web'), /verified private web seed/)
    rmSync(info)
    source('3')
    run('publish-web')
    assert.equal(lstatSync(previous).ino, inode)
    assert.deepEqual(readFileSync(previous), bytes)
    source('1')
    assert.match(run('restore-web'), /verified private web seed/)
    rmSync(info)
    source('"bad"')
    assert.match(run('restore-web'), /cold: input changed/)
    assert.equal(existsSync(info), false)
    assert.equal(readdirSync(vault).length, 2)
  } finally {
    rmSync(home, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('Web delta: recheck changed TS in memory, invalidate consumers, prefer exact, keep config and resolution cold', () => {
  const donor = fakeDonor()
  const home = mkdtempSync(path.join(tmpdir(), 'v5-delta-home-'))
  const web = 'packages/web-react'
  const env = { ...process.env, HOME: home, CI: '', GITHUB_ACTIONS: '', OC_V5_WORKTREE_AUTO_WEB: '1',
    OC_V5_CANONICAL: donor.dir, OC_V5_WORKTREE_BASE_DIR: home, npm_lifecycle_event: 'pretypecheck' }
  const info = web + '/tsconfig.tsbuildinfo'
  try {
    const put = project(donor.dir)
    put(web + '/package.json', { name: '@openclaude/web-react' })
    const opts = { noEmit: true, incremental: true, tsBuildInfoFile: 'tsconfig.tsbuildinfo',
      strict: true, types: [], lib: ['es5'] }
    put(web + '/tsconfig.json', {compilerOptions: opts, include: ['src']})
    put(web + '/src/values.ts', 'export const value: number = 1\n')
    put(web + '/src/index.ts', 'import {value} from "./values"; export const ok: number = value\n')
    execFileSync('git', ['add', web], {cwd: donor.dir})
    execFileSync('git', ['commit', '-m', 'web-delta'], {cwd: donor.dir})
    const [a, b] = ['deltaA', 'deltaB'].map(name => {
      const r = sh([name, 'HEAD'], env)
      assert.equal(r.status, 0, r.stdout + r.stderr)
      return path.join(home, 'openclaude-v5-' + name)
    }) as [string, string]
    const run = (cwd: string, cmd = 'warm-web') =>
      spawnSync(process.execPath, [seedScript, cmd], { cwd, env, encoding: 'utf8' })
    const warm = (cwd: string) => {
      const r = run(cwd)
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.ok(existsSync(path.join(cwd, info)))
      return r.stdout
    }
    const file = path.join(b, web + '/src/values.ts')
    const dest = path.join(b, info)
    assert.match(warm(a), /published web:/)
    const vault = path.join(home, '.cache/oc-v5-worktree-tsc-v1')
    const slot = path.join(vault, readdirSync(vault).find(n => n.endsWith('.web.gz'))!)
    const original = readFileSync(slot)
    writeFileSync(file, 'export const value = "not a number"\n')
    assert.match(run(b, 'restore-web').stdout, /cold: input changed/)
    assert.equal(existsSync(dest), false)
    const fail = run(b)
    assert.notEqual(fail.status, 0)
    assert.match(fail.stdout + fail.stderr, /index\.ts.*TS2322/)
    assert.equal(existsSync(dest), false)
    assert.deepEqual(readFileSync(slot), original)
    writeFileSync(file, 'export const value: number = 2\n')
    assert.match(warm(b), /rechecked delta: 1 source/)
    const cli = spawnSync(process.execPath, [tsc, '-b', web, '--verbose'], { cwd: b, env, encoding: 'utf8' })
    assert.equal(cli.status, 0, cli.stdout + cli.stderr)
    assert.match(cli.stdout, /is up to date/)
    rmSync(dest)
    assert.match(warm(b), /verified private web seed/)
    rmSync(dest)
    writeFileSync(file, 'export const value: number = 1\n')
    assert.match(warm(b), /verified private web seed/)
    rmSync(dest)
    writeFileSync(file, 'export const value: number = 3\n')
    writeFileSync(path.join(b, web, 'src/new.ts'), 'export const another = true\n')
    assert.doesNotMatch(warm(b), /delta:|verified private/)
    rmSync(dest)
    writeFileSync(file, 'export const value: number = 4\n')
    writeFileSync(path.join(b, web, 'tsconfig.json'), JSON.stringify({compilerOptions: {...opts, strict: false}, include: ['src']}))
    assert.doesNotMatch(warm(b), /delta:|verified private/)
  } finally {
    rmSync(home, {recursive: true, force: true})
    donor.cleanup()
  }
})

test('root delta: type changes cross references, bad consumers never install, exact and cold paths stay distinct', () => {
  const donor = fakeDonor()
  const home = mkdtempSync(path.join(tmpdir(), 'v5-root-delta-'))
  const env = { ...process.env, HOME: home, CI: '', GITHUB_ACTIONS: '', OC_V5_WORKTREE_AUTO_ROOT: '1',
    OC_V5_CANONICAL: donor.dir, OC_V5_WORKTREE_BASE_DIR: home }
  try {
    const put = project(donor.dir)
    put('packages/client/src/unchanged.ts', 'export const unchanged = 42\n')
    put('packages/client/src/index.ts', 'import { getFenceState } from "../../protocol/src/index"; export const n = getFenceState()\n')
    put('packages/client/src/consumer.ts', 'import { n } from "./index"; export const checked: number = n\n')
    const cfg = path.join(donor.dir, 'tsconfig.base.json')
    const opts = JSON.parse(readFileSync(cfg, 'utf8'))
    opts.compilerOptions.declarationMap = true
    put('tsconfig.base.json', opts)
    execFileSync('git', ['add', 'packages/client/src', 'tsconfig.base.json'], {cwd: donor.dir})
    execFileSync('git', ['commit', '-m', 'cross-project delta'], {cwd: donor.dir})
    const make = (name: string) => {
      const r = sh([name, 'HEAD'], env)
      assert.equal(r.status, 0, r.stdout + r.stderr)
      return path.join(home, 'openclaude-v5-' + name)
    }
    const a = make('baseline'), b = make('candidate'), c = make('cold')
    const run = (cwd: string, mode = 'warm-root') =>
      spawnSync(process.execPath, [seedScript, mode], { cwd, env, encoding: 'utf8' })
    const warm = (cwd: string) => {
      const r = run(cwd)
      assert.equal(r.status, 0, r.stdout + r.stderr)
      return r.stdout
    }
    assert.match(warm(a), /published: 2 packages/)
    const vault = path.join(home, '.cache/oc-v5-worktree-tsc-v1')
    const slot = path.join(vault, readdirSync(vault).find(n => n.endsWith('.gz'))!)
    const original = readFileSync(slot)
    const src = 'packages/protocol/src/index.ts'
    writeFileSync(path.join(b, src), 'export const getFenceState = (): string => "x"\n')
    assert.match(run(b, 'restore').stdout, /cold: input changed/)
    const failed = run(b)
    assert.notEqual(failed.status, 0)
    assert.match(failed.stdout + failed.stderr, /consumer\.ts.*TS2322/)
    for (const pkg of ['protocol', 'client']) assert.equal(existsSync(path.join(b, 'packages', pkg, 'dist-types')), false)
    assert.deepEqual(readFileSync(slot), original)
    const consumer = 'packages/client/src/consumer.ts'
    writeFileSync(path.join(b, consumer), 'import { n } from "./index"; export const checked: string = n\n')
    assert.match(warm(b), /rechecked root delta: 2 source/)
    for (const file of [src, consumer]) writeFileSync(path.join(c, file), readFileSync(path.join(b, file)))
    const cold = spawnSync(process.execPath, [tsc, '-b', '--force'], { cwd: c, env, encoding: 'utf8' })
    assert.equal(cold.status, 0, cold.stdout + cold.stderr)
    for (const name of ['protocol/index', 'client/consumer', 'client/index', 'client/unchanged']) {
      for (const suffix of ['.d.ts', '.d.ts.map']) {
        const f = 'packages/' + name.replace('/', '/dist-types/src/') + suffix
        assert.deepEqual(readFileSync(path.join(b, f)), readFileSync(path.join(c, f)), f)
      }
    }
    for (const pkg of ['protocol', 'client']) rmSync(path.join(b, 'packages', pkg, 'dist-types'), { recursive: true })
    assert.match(warm(b), /verified private seed/)
    for (const pkg of ['protocol', 'client']) rmSync(path.join(b, 'packages', pkg, 'dist-types'), { recursive: true })
    // Unchanged upstream: TS requests a timestamp update on its build info.
    // Downstream: move a declaration without changing its public signature.
    writeFileSync(path.join(b, consumer), '\nimport { n } from "./index"; export const checked: string = n\n')
    assert.match(warm(b), /rechecked root delta: 1 source/)
    assert.deepEqual(readFileSync(path.join(b, 'packages/protocol/dist-types/src/index.d.ts')),
      readFileSync(path.join(c, 'packages/protocol/dist-types/src/index.d.ts')))
    assert.notDeepEqual(readFileSync(path.join(b, 'packages/client/dist-types/src/consumer.d.ts.map')),
      readFileSync(path.join(c, 'packages/client/dist-types/src/consumer.d.ts.map')))
    for (const pkg of ['protocol', 'client']) rmSync(path.join(b, 'packages', pkg, 'dist-types'), { recursive: true })
    // Direct checkout restore still requires exact match; warm-root rechecks isolated new modules incrementally.
    const addedMod = 'packages/protocol/src/extra.ts'
    writeFileSync(path.join(b, addedMod), 'export interface Extra { readonly tag: string }\nexport const extraTag = (): Extra => ({ tag: "v5" })\n')
    assert.match(run(b, 'restore').stdout, /cold: input changed/)
    assert.match(warm(b), /rechecked root delta: 1 source/)
    writeFileSync(path.join(c, consumer), readFileSync(path.join(b, consumer)))
    writeFileSync(path.join(c, addedMod), readFileSync(path.join(b, addedMod)))
    for (const pkg of ['protocol', 'client']) rmSync(path.join(c, 'packages', pkg, 'dist-types'), { recursive: true, force: true })
    const coldAdded = spawnSync(process.execPath, [tsc, '-b', '--force'], { cwd: c, env, encoding: 'utf8' })
    assert.equal(coldAdded.status, 0, coldAdded.stdout + coldAdded.stderr)
    for (const name of ['protocol/index', 'protocol/extra', 'client/consumer', 'client/index', 'client/unchanged']) {
      for (const suffix of ['.d.ts', '.d.ts.map']) {
        const f = 'packages/' + name.replace('/', '/dist-types/src/') + suffix
        assert.deepEqual(readFileSync(path.join(b, f)), readFileSync(path.join(c, f)), f)
      }
    }
    const afterAddedSlot = readFileSync(slot)
    // Erroneous new isolated or ambient module must never install outputs or overwrite the published snapshot.
    for (const badBody of [
      'export const broken: number = "not-a-number"\n',
      'export {}; declare global { const brokenGlobal: UnknownAmbientType }\n',
    ]) {
      for (const pkg of ['protocol', 'client']) rmSync(path.join(b, 'packages', pkg, 'dist-types'), { recursive: true, force: true })
      writeFileSync(path.join(b, 'packages/client/src/badNew.ts'), badBody)
      const badRun = run(b)
      assert.notEqual(badRun.status, 0)
      assert.match(badRun.stdout + badRun.stderr, /TS2322|TS2304/)
      for (const pkg of ['protocol', 'client']) assert.equal(existsSync(path.join(b, 'packages', pkg, 'dist-types')), false)
      assert.deepEqual(readFileSync(slot), afterAddedSlot)
      rmSync(path.join(b, 'packages/client/src/badNew.ts'))
    }
    // Valid non-isolated / ambient new file refuses delta reuse and falls back to cold compile.
    writeFileSync(path.join(b, 'packages/client/src/ambient.ts'), 'declare const globalFlag: boolean\n')
    assert.doesNotMatch(warm(b), /delta:|verified private/)
  } finally {
    rmSync(home, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('rejects stale donor missing non-optional lockfile packages while tolerating optional entries', () => {
  const donor = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-wt-stale-donor-'))
  const cache = mkdtempSync(path.join(tmpdir(), 'v5-wt-cache-'))
  try {
    const lock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'openclaude' },
        'node_modules/@openuidev/lang-core': { version: '1.3.1' },
        'node_modules/@esbuild/darwin-arm64': { version: '0.27.7', optional: true },
        'node_modules/@openclaude/protocol': { resolved: 'packages/protocol', link: true },
      },
    }
    writeFileSync(path.join(donor.dir, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`)
    execFileSync('git', ['add', 'package-lock.json'], { cwd: donor.dir })
    execFileSync('git', ['commit', '-m', 'add lockfile'], { cwd: donor.dir })

    // Missing non-optional @openuidev/lang-core in donor/node_modules must fail fast before delivery.
    const rejected = sh(['stale', 'HEAD'], {
      OC_V5_CANONICAL: donor.dir,
      OC_V5_WORKTREE_BASE_DIR: base,
      OC_V5_WORKTREE_CACHE: cache,
    })
    assert.notEqual(rejected.status, 0, 'stale donor must be rejected')
    assert.match(`${rejected.stderr}${rejected.stdout}`, /@openuidev\/lang-core/)

    // Installing only the non-optional package (leaving optional darwin binary absent) succeeds.
    mkdirSync(path.join(donor.dir, 'node_modules/@openuidev/lang-core'), { recursive: true })
    writeFileSync(
      path.join(donor.dir, 'node_modules/@openuidev/lang-core/package.json'),
      '{"name":"@openuidev/lang-core","version":"1.3.1"}\n',
    )
    const ok = sh(['fresh-ok', 'HEAD'], {
      OC_V5_CANONICAL: donor.dir,
      OC_V5_WORKTREE_BASE_DIR: base,
      OC_V5_WORKTREE_CACHE: cache,
    })
    assert.equal(ok.status, 0, `${ok.stderr}${ok.stdout}`)
    assert.match(ok.stdout, /自检通过/)
  } finally {
    rmSync(base, { recursive: true, force: true })
    rmSync(cache, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('--heal --donor rebinds stale donor symlinks and updates worktree stamp without manual rm', () => {
  const oldDonor = fakeDonor()
  const newDonor = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-wt-rebind-donor-'))
  const cache = mkdtempSync(path.join(tmpdir(), 'v5-wt-cache-'))
  try {
    mkdirSync(path.join(newDonor.dir, 'node_modules/@openuidev/lang-core'), { recursive: true })
    writeFileSync(
      path.join(newDonor.dir, 'node_modules/@openuidev/lang-core/package.json'),
      '{"name":"@openuidev/lang-core","version":"1.3.1"}\n',
    )
    const created = sh(['rebind1', 'HEAD'], {
      OC_V5_CANONICAL: oldDonor.dir,
      OC_V5_WORKTREE_BASE_DIR: base,
      OC_V5_WORKTREE_CACHE: cache,
    })
    assert.equal(created.status, 0, `${created.stderr}${created.stdout}`)
    const wt = path.join(base, 'openclaude-v5-rebind1')
    assert.ok(
      realpathSync(path.join(wt, 'node_modules/typescript')).startsWith(`${realpathSync(oldDonor.dir)}${path.sep}`),
    )

    const healed = sh(['--donor', newDonor.dir, '--heal', wt], {
      OC_V5_WORKTREE_CACHE: cache,
    })
    assert.equal(healed.status, 0, `${healed.stderr}${healed.stdout}`)
    assert.ok(
      realpathSync(path.join(wt, 'node_modules/typescript')).startsWith(`${realpathSync(newDonor.dir)}${path.sep}`),
    )
    assert.ok(
      realpathSync(path.join(wt, 'node_modules/@openuidev/lang-core')).startsWith(
        `${realpathSync(newDonor.dir)}${path.sep}`,
      ),
    )
    const stamp = JSON.parse(readFileSync(path.join(wt, '.v5-worktree-cache.json'), 'utf8'))
    assert.equal(stamp.donor, newDonor.dir)
  } finally {
    const wt = path.join(base, 'openclaude-v5-rebind1')
    spawnSync('git', ['-C', oldDonor.dir, 'worktree', 'remove', '--force', wt], { encoding: 'utf8' })
    rmSync(base, { recursive: true, force: true })
    rmSync(cache, { recursive: true, force: true })
    oldDonor.cleanup()
    newDonor.cleanup()
  }
})

test('default donor prefers selfhost canonical when present and falls back to aurora canonical otherwise', () => {
  const selfhost = fakeDonor()
  const aurora = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-wt-default-donor-'))
  try {
    const patched = readFileSync(runner, 'utf8')
      .replaceAll('/opt/openclaude/openclaude-v5-selfhost', selfhost.dir)
      .replaceAll('/opt/openclaude/openclaude-v5-aurora', aurora.dir)
    const fixture = path.join(base, 'v5-worktree-new.sh')
    writeFileSync(fixture, patched)
    const probe = () => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => k !== 'OC_V5_CANONICAL'),
      )
      return spawnSync(
        'bash',
        ['-c', 'source <(sed \'/^FRESH=0/q\' "$1"); printf \'%s\' "$CANONICAL"', '_', fixture],
        { encoding: 'utf8', env },
      )
    }
    const withSelfhost = probe()
    assert.equal(withSelfhost.status, 0, withSelfhost.stderr)
    assert.equal(withSelfhost.stdout, selfhost.dir)

    rmSync(path.join(selfhost.dir, 'node_modules'), { recursive: true, force: true })
    const withoutSelfhost = probe()
    assert.equal(withoutSelfhost.status, 0, withoutSelfhost.stderr)
    assert.equal(withoutSelfhost.stdout, aurora.dir)
  } finally {
    rmSync(base, { recursive: true, force: true })
    selfhost.cleanup()
    aurora.cleanup()
  }
})

test('v5-worktree-tsc.cjs injects 4608 MiB default heap when unset and preserves explicit heap limits', () => {
  const tree = mkdtempSync(path.join(tmpdir(), 'v5-tsc-heap-'))
  try {
    const launcher = path.join(tree, 'node_modules/.bin/tsc')
    const seed = path.join(tree, 'scripts/lib/build-v5-worktree-tsc-seed.mjs')
    const realTsc = path.join(tree, 'node_modules/typescript/bin/tsc')
    for (const f of [launcher, seed, realTsc]) mkdirSync(path.dirname(f), { recursive: true })
    writeFileSync(launcher, readFileSync(path.join(root, 'scripts/lib/v5-worktree-tsc.cjs')))
    chmodSync(launcher, 0o755)
    writeFileSync(seed, "import v8 from 'node:v8'; console.log('seed:' + Math.floor(v8.getHeapStatistics().heap_size_limit / 1048576))\n")
    writeFileSync(realTsc, "console.log('tsc:' + Math.floor(require('node:v8').getHeapStatistics().heap_size_limit / 1048576) + ':' + process.argv.slice(2).join(','))\n")

    const baseEnv: NodeJS.ProcessEnv = { ...process.env, CI: '', GITHUB_ACTIONS: '', OC_V5_WORKTREE_AUTO_ROOT: '1' }
    delete baseEnv.NODE_OPTIONS

    const parseLimits = (out: string) =>
      out.trim().split('\n').filter(Boolean).map(line => {
        const [tag, mib, rest] = line.split(':')
        return { tag, mib: Number(mib), rest }
      })

    // 1. No NODE_OPTIONS / no execArgv -> both warm-root and tsc run with 4608 MiB.
    const rootDefault = spawnSync(launcher, ['-b'], { cwd: tree, env: baseEnv, encoding: 'utf8' })
    assert.equal(rootDefault.status, 0, rootDefault.stderr)
    const rootLimits = parseLimits(rootDefault.stdout)
    assert.equal(rootLimits.length, 2, rootDefault.stdout)
    assert.equal(rootLimits[0]?.tag, 'seed')
    assert.equal(rootLimits[1]?.tag, 'tsc')
    assert.equal(rootLimits[1]?.rest, '-b')
    for (const item of rootLimits) {
      assert.ok(item.mib >= 4608 && item.mib <= 4736, `expected ~4608 MiB, got ${item.mib}`)
    }

    // Single-package tsc -b without NODE_OPTIONS also gets 4608 MiB without running warm-root.
    const pkgDefault = spawnSync(launcher, ['-b', 'packages/protocol'], { cwd: tree, env: baseEnv, encoding: 'utf8' })
    assert.equal(pkgDefault.status, 0, pkgDefault.stderr)
    const pkgLimits = parseLimits(pkgDefault.stdout)
    assert.equal(pkgLimits.length, 1, pkgDefault.stdout)
    assert.equal(pkgLimits[0]?.tag, 'tsc')
    assert.equal(pkgLimits[0]?.rest, '-b,packages/protocol')
    assert.ok(pkgLimits[0]!.mib >= 4608 && pkgLimits[0]!.mib <= 4736, `expected ~4608 MiB, got ${pkgLimits[0]?.mib}`)

    // 2. Explicit NODE_OPTIONS=--max-old-space-size=2048 must never be overridden.
    const explicitEnv = spawnSync(launcher, ['-b'], {
      cwd: tree,
      env: { ...baseEnv, NODE_OPTIONS: '--max-old-space-size=2048' },
      encoding: 'utf8',
    })
    assert.equal(explicitEnv.status, 0, explicitEnv.stderr)
    const envLimits = parseLimits(explicitEnv.stdout)
    assert.equal(envLimits.length, 2, explicitEnv.stdout)
    for (const item of envLimits) {
      assert.ok(item.mib >= 2048 && item.mib <= 2176, `expected ~2048 MiB, got ${item.mib}`)
    }

    // 3. Explicit underscore variant NODE_OPTIONS=--max_old_space_size=1536 is also respected.
    const underscoreEnv = spawnSync(launcher, ['-b'], {
      cwd: tree,
      env: { ...baseEnv, NODE_OPTIONS: '--max_old_space_size=1536' },
      encoding: 'utf8',
    })
    assert.equal(underscoreEnv.status, 0, underscoreEnv.stderr)
    for (const item of parseLimits(underscoreEnv.stdout)) {
      assert.ok(item.mib >= 1536 && item.mib <= 1664, `expected ~1536 MiB, got ${item.mib}`)
    }

    // 4. Explicit process.execArgv (--max-old-space-size=2048) without NODE_OPTIONS is respected by both.
    const explicitArgv = spawnSync(process.execPath, ['--max-old-space-size=2048', launcher, '-b'], {
      cwd: tree,
      env: baseEnv,
      encoding: 'utf8',
    })
    assert.equal(explicitArgv.status, 0, explicitArgv.stderr)
    const argvLimits = parseLimits(explicitArgv.stdout)
    assert.equal(argvLimits.length, 2, explicitArgv.stdout)
    for (const item of argvLimits) {
      assert.ok(item.mib >= 2048 && item.mib <= 2176, `expected ~2048 MiB, got ${item.mib}`)
    }
  } finally {
    rmSync(tree, { recursive: true, force: true })
  }
})

test('--heal repairs a hand-made worktree (package node_modules, .bin/tsc wrapper, stamp, tsc seed) and validates --chown', () => {
  const donor = fakeDonor()
  const home = mkdtempSync(path.join(tmpdir(), 'v5-wt-heal-manual-'))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    CI: '',
    GITHUB_ACTIONS: '',
    OC_V5_CANONICAL: donor.dir,
    OC_V5_WORKTREE_BASE_DIR: home,
    OC_V5_WORKTREE_AUTO_ROOT: '1',
  }
  try {
    const put = project(donor.dir)
    const donorTsc = path.join(donor.dir, 'node_modules/typescript/bin/tsc')
    rmSync(donorTsc)
    symlinkSync(realpathSync(tsc), donorTsc)
    put('packages/web-react/package.json', { name: '@openclaude/web-react', private: true })
    for (const file of ['lib/build-v5-worktree-tsc-seed.mjs', 'lib/v5-worktree-tsc.cjs']) {
      put('scripts/' + file, readFileSync(path.join(root, 'scripts', file), 'utf8'))
    }
    execFileSync('git', ['add', 'packages/web-react', 'scripts'], { cwd: donor.dir })
    execFileSync('git', ['commit', '-m', 'manual-heal-fixture'], { cwd: donor.dir })
    // Package-level dependency in donor (gitignored) such as @openuidev under packages/web-react/node_modules.
    put('packages/web-react/node_modules/@openuidev/react-lang/package.json', {
      name: '@openuidev/react-lang',
      version: '1.3.1',
    })

    // Seed the private tsc cache from a normal producer tree first.
    const seeded = sh(['seedsrc', 'HEAD'], env)
    assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr)
    const producer = path.join(home, 'openclaude-v5-seedsrc')
    const pub = spawnSync(process.execPath, [seedScript, 'publish'], { cwd: producer, env, encoding: 'utf8' })
    assert.equal(pub.status, 0, pub.stdout + pub.stderr)

    // Hand-create a worktree with raw `git worktree add`, donor-symlinked .bin, partial web node_modules, and no stamp.
    const manual = path.join(home, 'wt-handmade')
    execFileSync('git', ['-C', donor.dir, 'worktree', 'add', '-b', 'feat/handmade', manual, 'HEAD'])
    mkdirSync(path.join(manual, 'node_modules'), { recursive: true })
    symlinkSync(path.join(donor.dir, 'node_modules/.bin'), path.join(manual, 'node_modules/.bin'))
    symlinkSync(path.join(donor.dir, 'node_modules/typescript'), path.join(manual, 'node_modules/typescript'))
    mkdirSync(path.join(manual, 'packages/web-react/node_modules/existing-local'), { recursive: true })
    writeFileSync(path.join(manual, 'packages/web-react/node_modules/existing-local/package.json'), '{"name":"existing-local"}')
    assert.equal(existsSync(path.join(manual, '.v5-worktree-cache.json')), false)
    assert.ok(lstatSync(path.join(manual, 'node_modules/.bin')).isSymbolicLink())

    // --chown validation rejects missing, malformed, non-numeric or wrong-mode invocations.
    for (const badArgs of [
      ['--chown'],
      ['--chown', '', 'x'],
      ['--chown', '1000', 'x'],
      ['--chown', '1000:', 'x'],
      ['--chown', ':1000', 'x'],
      ['--chown', 'agent:agent', 'x'],
      ['--chown', '-1:1000', 'x'],
      ['--report', '--chown', '1000:1000'],
      ['--self-check', manual, '--chown', '1000:1000'],
      ['--gc-stale', '--chown', '1000:1000'],
    ]) {
      const rejected = sh(badArgs, env)
      assert.equal(rejected.status, 2, `expected exit 2 for ${JSON.stringify(badArgs)}: ${rejected.stdout}${rejected.stderr}`)
    }

    const selfOwner = `${process.getuid!()}:${process.getgid!()}`
    const healed = sh(['--heal', manual, '--chown', selfOwner], env)
    assert.equal(healed.status, 0, healed.stdout + healed.stderr)
    assert.match(healed.stdout, /补写 \.v5-worktree-cache\.json/)
    assert.match(healed.stdout, /verified private seed: 2 packages/)
    assert.match(healed.stdout, new RegExp(`已归属 worktree → ${selfOwner}`))

    // 1. Package-level node_modules supplemented without clobbering existing entries.
    const webNm = path.join(manual, 'packages/web-react/node_modules')
    assert.ok(lstatSync(webNm).isDirectory() && !lstatSync(webNm).isSymbolicLink())
    assert.equal(
      realpathSync(path.join(webNm, '@openuidev')),
      realpathSync(path.join(donor.dir, 'packages/web-react/node_modules/@openuidev')),
    )
    assert.ok(existsSync(path.join(webNm, 'existing-local/package.json')))

    // 2. Donor .bin symlink was split and v5-worktree-tsc.cjs installed, leaving donor .bin untouched.
    assert.ok(lstatSync(path.join(manual, 'node_modules/.bin')).isDirectory())
    assert.ok(!lstatSync(path.join(manual, 'node_modules/.bin')).isSymbolicLink())
    assert.ok(lstatSync(path.join(manual, 'node_modules/.bin/tsc')).isFile())
    assert.equal(
      readFileSync(path.join(manual, 'node_modules/.bin/tsc'), 'utf8'),
      readFileSync(path.join(root, 'scripts/lib/v5-worktree-tsc.cjs'), 'utf8'),
    )
    assert.equal(
      realpathSync(path.join(manual, 'node_modules/.bin/tsx')),
      realpathSync(path.join(donor.dir, 'node_modules/.bin/tsx')),
    )
    assert.ok(lstatSync(path.join(donor.dir, 'node_modules/.bin/tsc')).isSymbolicLink())

    // 3. Stamp and dist-types restored.
    const stamp = JSON.parse(readFileSync(path.join(manual, '.v5-worktree-cache.json'), 'utf8'))
    assert.equal(stamp.fresh, 0)
    assert.equal(stamp.method, 'symlink')
    assert.equal(stamp.donor, donor.dir)
    assert.match(stamp.head, /^[0-9a-f]{40}$/)
    assert.ok(existsSync(path.join(manual, 'packages/protocol/dist-types/src/index.d.ts')))

    // 4. Non-donor custom .bin must NOT be overwritten on --heal.
    const customBin = path.join(home, 'custom-bin')
    mkdirSync(customBin, { recursive: true })
    symlinkSync(realpathSync(tsc), path.join(customBin, 'tsc'))
    symlinkSync(realpathSync(path.join(donor.dir, 'node_modules/.bin/tsx')), path.join(customBin, 'tsx'))
    rmSync(path.join(manual, 'node_modules/.bin'), { recursive: true, force: true })
    symlinkSync(customBin, path.join(manual, 'node_modules/.bin'))
    const reHeal = sh(['--heal', manual], env)
    assert.equal(reHeal.status, 0, reHeal.stdout + reHeal.stderr)
    assert.ok(lstatSync(path.join(manual, 'node_modules/.bin')).isSymbolicLink())
    assert.equal(readlinkSync(path.join(manual, 'node_modules/.bin')), customBin)
  } finally {
    for (const dir of ['openclaude-v5-seedsrc', 'wt-handmade']) {
      spawnSync('git', ['-C', donor.dir, 'worktree', 'remove', '--force', path.join(home, dir)], { encoding: 'utf8' })
    }
    rmSync(home, { recursive: true, force: true })
    donor.cleanup()
  }
})

function listenUnixSocket(sockPath: string) {
  return new Promise<ReturnType<typeof createServer>>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(sockPath, () => resolve(server))
  })
}

function omitEnv(keys: string[]): NodeJS.ProcessEnv {
  const drop = new Set(keys)
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop.has(k)))
}

test('warm-web defers cold publish when build-pool is ready, keeps hot cache hit and local publish without pool', async t => {
  if (process.platform !== 'linux') return t.skip('Linux warm-web hook')
  const donor = fakeDonor()
  const base = mkdtempSync(path.join(tmpdir(), 'v5-wwp-'))
  const sockPath = path.join(base, 'g.sock')
  const fakeHost = path.join(base, 'fake-host')
  const missingHost = path.join(base, 'no-host')
  const missingSock = path.join(base, 'no.sock')
  writeFileSync(fakeHost, '#!/bin/sh\nexit 0\n')
  chmodSync(fakeHost, 0o755)
  const server = await listenUnixSocket(sockPath)
  const web = 'packages/web-react'
  const info = `${web}/tsconfig.tsbuildinfo`
  const baseEnv: NodeJS.ProcessEnv = {
    ...omitEnv(['OC_V5_WORKTREE_AUTO_POOL', 'OC_V5_WORKTREE_AUTO_POOL_ACTIVE', 'OC_V5_WORKTREE_SKIP_WEB_TSC']),
    CI: '',
    GITHUB_ACTIONS: '',
    OC_V5_WORKTREE_AUTO_WEB: '1',
    HOME: path.join(base, 'home'),
    OC_V5_CANONICAL: donor.dir,
    OC_V5_WORKTREE_BASE_DIR: base,
    npm_lifecycle_event: 'pretypecheck',
  }
  const runWarmWeb = (cwd: string, extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [path.join(cwd, 'scripts/lib/build-v5-worktree-tsc-seed.mjs'), 'warm-web'], {
      cwd,
      env: { ...baseEnv, ...extra },
      encoding: 'utf8',
    })
  try {
    const put = project(donor.dir)
    put(`${web}/package.json`, { name: '@openclaude/web-react', private: true })
    put(`${web}/tsconfig.json`, {
      compilerOptions: {
        noEmit: true, incremental: true, tsBuildInfoFile: 'tsconfig.tsbuildinfo',
        strict: true, types: [], lib: ['es5'],
      },
      include: ['src'],
    })
    put(`${web}/src/index.ts`, 'export const value: number = 3\n')
    put('scripts/lib/build-v5-worktree-tsc-seed.mjs', readFileSync(seedScript, 'utf8'))
    execFileSync('git', ['add', web, 'scripts'], { cwd: donor.dir })
    execFileSync('git', ['commit', '-m', 'warm-web-pool-fixture'], { cwd: donor.dir })

    const [wtA, wtB] = ['a', 'b'].map(name => {
      const r = sh([name, 'HEAD'], baseEnv)
      assert.equal(r.status, 0, r.stdout + r.stderr)
      return path.join(base, `openclaude-v5-${name}`)
    }) as [string, string]

    // 1. No scripts/v5-build-pool.py -> preserves local publish.
    const noPool = runWarmWeb(wtA, { OC_V5_POOL_HOST_BIN: fakeHost, OC_V5_POOL_SOCK: missingSock })
    assert.equal(noPool.status, 0, noPool.stdout + noPool.stderr)
    assert.match(noPool.stdout, /published web:/)
    assert.equal(existsSync(path.join(wtA, info)), true)

    // Add pool script to wtB to enable build-pool deferral checks.
    writeFileSync(path.join(wtB, 'scripts/v5-build-pool.py'), '#!/usr/bin/env python3\n')

    // 2. Private cache exact hit still restores immediately even when pool is ready.
    const hotHit = runWarmWeb(wtB, { OC_V5_POOL_HOST_BIN: fakeHost, OC_V5_POOL_SOCK: missingSock })
    assert.equal(hotHit.status, 0, hotHit.stdout + hotHit.stderr)
    assert.match(hotHit.stdout, /verified private web seed/)
    assert.doesNotMatch(hotHit.stdout, /deferring to build-pool/)
    assert.equal(existsSync(path.join(wtB, info)), true)

    // 3. Cold cache + container host binary ready -> defers without local publish.
    rmSync(path.join(wtB, info))
    writeFileSync(path.join(wtB, web, 'src/index.ts'), 'export const value: number = 99\n')
    const deferHost = runWarmWeb(wtB, { OC_V5_POOL_HOST_BIN: fakeHost, OC_V5_POOL_SOCK: missingSock })
    assert.equal(deferHost.status, 0, deferHost.stdout + deferHost.stderr)
    assert.match(deferHost.stdout, /web tsc cold: deferring to build-pool/)
    assert.doesNotMatch(deferHost.stdout, /published web:/)
    assert.equal(existsSync(path.join(wtB, info)), false)

    // 4. Cold cache + host-direct unix socket ready -> defers without local publish.
    const deferSock = runWarmWeb(wtB, { OC_V5_POOL_HOST_BIN: missingHost, OC_V5_POOL_SOCK: sockPath })
    assert.equal(deferSock.status, 0, deferSock.stdout + deferSock.stderr)
    assert.match(deferSock.stdout, /web tsc cold: deferring to build-pool/)
    assert.equal(existsSync(path.join(wtB, info)), false)

    // 5. OC_V5_WORKTREE_SKIP_WEB_TSC=1 exits early without restoring even on hot cache match.
    writeFileSync(path.join(wtB, web, 'src/index.ts'), 'export const value: number = 3\n')
    const skipped = runWarmWeb(wtB, {
      OC_V5_WORKTREE_SKIP_WEB_TSC: '1',
      OC_V5_POOL_HOST_BIN: fakeHost,
    })
    assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr)
    assert.equal(skipped.stdout.trim(), '')
    assert.equal(existsSync(path.join(wtB, info)), false)

    // 6. OC_V5_WORKTREE_AUTO_POOL=0 falls back to local publish on cold cache.
    writeFileSync(path.join(wtB, web, 'src/index.ts'), 'export const value: number = 101\n')
    const poolDisabled = runWarmWeb(wtB, {
      OC_V5_WORKTREE_AUTO_POOL: '0',
      OC_V5_POOL_HOST_BIN: fakeHost,
      OC_V5_POOL_SOCK: sockPath,
    })
    assert.equal(poolDisabled.status, 0, poolDisabled.stdout + poolDisabled.stderr)
    assert.match(poolDisabled.stdout, /published web:/)
    assert.equal(existsSync(path.join(wtB, info)), true)

    // 7. Neither host binary nor unix socket available -> falls back to local publish.
    rmSync(path.join(wtB, info))
    writeFileSync(path.join(wtB, web, 'src/index.ts'), 'export const value: number = 102\n')
    const noChannel = runWarmWeb(wtB, {
      OC_V5_POOL_HOST_BIN: missingHost,
      OC_V5_POOL_SOCK: missingSock,
    })
    assert.equal(noChannel.status, 0, noChannel.stdout + noChannel.stderr)
    assert.match(noChannel.stdout, /published web:/)
    assert.equal(existsSync(path.join(wtB, info)), true)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(base, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('v5-worktree-tsc.cjs offloads cold web-ts/root-ts via container or host-direct pool and falls back safely', async t => {
  if (process.platform !== 'linux') return t.skip('Linux unix socket')
  const tree = mkdtempSync(path.join(tmpdir(), 'v5-tsc-pool-'))
  const sockPath = path.join(tree, 'g.sock')
  const fakeHost = path.join(tree, 'fake-host')
  const missingHost = path.join(tree, 'no-host')
  const missingSock = path.join(tree, 'no.sock')
  writeFileSync(fakeHost, '#!/bin/sh\nexit 0\n')
  chmodSync(fakeHost, 0o755)
  const server = await listenUnixSocket(sockPath)
  try {
    const launcher = path.join(tree, 'node_modules/.bin/tsc')
    const realTsc = path.join(tree, 'node_modules/typescript/bin/tsc')
    const seed = path.join(tree, 'scripts/lib/build-v5-worktree-tsc-seed.mjs')
    const pool = path.join(tree, 'scripts/v5-build-pool.py')
    const webDir = path.join(tree, 'packages/web-react')
    const protoDir = path.join(tree, 'packages/protocol')
    for (const f of [launcher, realTsc, seed, pool, path.join(webDir, 'tsconfig.json'), path.join(protoDir, 'tsconfig.json')]) {
      mkdirSync(path.dirname(f), { recursive: true })
    }
    writeFileSync(launcher, readFileSync(path.join(root, 'scripts/lib/v5-worktree-tsc.cjs')))
    chmodSync(launcher, 0o755)
    writeFileSync(path.join(webDir, 'tsconfig.json'), '{"compilerOptions":{"noEmit":true}}\n')
    writeFileSync(path.join(protoDir, 'tsconfig.json'), '{"compilerOptions":{"composite":true}}\n')
    writeFileSync(seed, "console.log('WARM_ROOT')\n")
    writeFileSync(
      realTsc,
      [
        "console.log('LOCAL_TSC:' + process.cwd() + ':' + process.argv.slice(2).join(','))",
        "if (process.env.MOCK_LOCAL_FAIL === '1') {",
        "  console.error('src/index.ts(1,1): error TS2322: mock local error')",
        '  process.exit(2)',
        '}',
        '',
      ].join('\n'),
    )
    writeFileSync(
      pool,
      [
        'import os, sys',
        "print('POOL:' + ','.join(sys.argv[1:]) + ':active=' + os.environ.get('OC_V5_WORKTREE_AUTO_POOL_ACTIVE', ''))",
        "sys.exit(int(os.environ.get('MOCK_POOL_RC', '0')))",
        '',
      ].join('\n'),
    )

    const baseEnv: NodeJS.ProcessEnv = {
      ...omitEnv([
        'OC_V5_WORKTREE_AUTO_POOL',
        'OC_V5_WORKTREE_AUTO_POOL_ACTIVE',
        'OC_V5_WORKTREE_AUTO_POOL_FORCE',
        'OC_V5_WORKTREE_SKIP_WEB_TSC',
        'MOCK_POOL_RC',
        'MOCK_LOCAL_FAIL',
      ]),
      CI: '',
      GITHUB_ACTIONS: '',
      OC_V5_WORKTREE_AUTO_ROOT: '1',
      OC_V5_POOL_HOST_BIN: fakeHost,
      OC_V5_POOL_SOCK: missingSock,
    }

    const run = (cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}) =>
      spawnSync(launcher, args, { cwd, env: { ...baseEnv, ...extra }, encoding: 'utf8' })

    // 1. Container mode: web-ts variants from root and packages/web-react.
    for (const [cwd, args] of [
      [tree, ['-p', 'packages/web-react/tsconfig.json', '--noEmit']],
      [tree, ['--noEmit', '--project', './packages/web-react/tsconfig.json']],
      [tree, ['--noEmit', '-p', 'packages/web-react']],
      [tree, ['-b', 'packages/web-react']],
      [tree, ['--build', 'packages/web-react/tsconfig.json', '--verbose']],
      [webDir, ['-b']],
      [webDir, ['--build']],
      [webDir, ['-b', '--verbose']],
      [webDir, ['--noEmit']],
      [webDir, []],
      [webDir, ['-p', 'tsconfig.json', '--noEmit']],
      [webDir, ['--noEmit', '--project', './tsconfig.json']],
    ] as [string, string[]][]) {
      const r = run(cwd, args)
      assert.equal(r.status, 0, `${cwd} ${args.join(' ')}: ${r.stdout}${r.stderr}`)
      assert.equal(r.stdout.trim(), 'POOL:--remote-only,--allow-dirty,web-ts:active=1', `${cwd} ${args.join(' ')}`)
    }

    // 2. Container mode: cold root tsc -b / --build offloads to root-ts and skips warm-root.
    for (const args of [['-b'], ['--build'], ['-b', '--verbose'], ['--build', '--verbose']]) {
      const r = run(tree, args)
      assert.equal(r.status, 0, r.stdout + r.stderr)
      assert.equal(r.stdout.trim(), 'POOL:--remote-only,--allow-dirty,root-ts:active=1', args.join(' '))
    }

    // 3. Host-direct mode: no host bin, unix socket present -> passes --host-direct.
    const hostDirectEnv = { OC_V5_POOL_HOST_BIN: missingHost, OC_V5_POOL_SOCK: sockPath }
    const hdWeb = run(tree, ['-p', 'packages/web-react/tsconfig.json', '--noEmit'], hostDirectEnv)
    assert.equal(hdWeb.status, 0, hdWeb.stdout + hdWeb.stderr)
    assert.equal(hdWeb.stdout.trim(), 'POOL:--host-direct,--remote-only,--allow-dirty,web-ts:active=1')

    const hdRoot = run(tree, ['-b'], hostDirectEnv)
    assert.equal(hdRoot.status, 0, hdRoot.stdout + hdRoot.stderr)
    assert.equal(hdRoot.stdout.trim(), 'POOL:--host-direct,--remote-only,--allow-dirty,root-ts:active=1')

    // 4. Warm local outputs stay on fast local path unless OC_V5_WORKTREE_AUTO_POOL_FORCE=1.
    const webInfo = path.join(webDir, 'tsconfig.tsbuildinfo')
    writeFileSync(webInfo, '{}\n')
    const warmWeb = run(tree, ['-p', 'packages/web-react/tsconfig.json', '--noEmit'])
    assert.equal(warmWeb.status, 0, warmWeb.stdout + warmWeb.stderr)
    assert.match(warmWeb.stdout, /^LOCAL_TSC:/)
    assert.doesNotMatch(warmWeb.stdout, /POOL:/)

    const forcedWeb = run(tree, ['-p', 'packages/web-react/tsconfig.json', '--noEmit'], { OC_V5_WORKTREE_AUTO_POOL_FORCE: '1' })
    assert.equal(forcedWeb.status, 0, forcedWeb.stdout + forcedWeb.stderr)
    assert.equal(forcedWeb.stdout.trim(), 'POOL:--remote-only,--allow-dirty,web-ts:active=1')
    rmSync(webInfo)

    const protoDist = path.join(protoDir, 'dist-types')
    mkdirSync(protoDist, { recursive: true })
    const warmRoot = run(tree, ['-b'])
    assert.equal(warmRoot.status, 0, warmRoot.stdout + warmRoot.stderr)
    assert.match(warmRoot.stdout, /WARM_ROOT/)
    assert.match(warmRoot.stdout, /LOCAL_TSC:/)
    assert.doesNotMatch(warmRoot.stdout, /POOL:/)
    rmSync(protoDist, { recursive: true, force: true })

    const chanDist = path.join(tree, 'packages/channels/wechat/dist-types')
    mkdirSync(chanDist, { recursive: true })
    const warmChanRoot = run(tree, ['-b'])
    assert.equal(warmChanRoot.status, 0, warmChanRoot.stdout + warmChanRoot.stderr)
    assert.doesNotMatch(warmChanRoot.stdout, /POOL:/)
    const forcedRoot = run(tree, ['-b'], { OC_V5_WORKTREE_AUTO_POOL_FORCE: '1' })
    assert.equal(forcedRoot.status, 0, forcedRoot.stdout + forcedRoot.stderr)
    assert.equal(forcedRoot.stdout.trim(), 'POOL:--remote-only,--allow-dirty,root-ts:active=1')
    rmSync(path.join(tree, 'packages/channels'), { recursive: true, force: true })

    // 5. Backend single-package invocations and incompatible options NEVER offload.
    for (const [cwd, args] of [
      [tree, ['-p', 'packages/protocol/tsconfig.json', '--noEmit']],
      [tree, ['-b', 'packages/protocol']],
      [tree, ['-p', 'tsconfig.json', '--noEmit']],
      [tree, ['--noEmit']],
      [tree, []],
      [webDir, ['-p', 'tsconfig.browser-tests.json', '--noEmit']],
      [tree, ['-b', '--watch']],
      [tree, ['-b', '-w']],
      [tree, ['-b', '--clean']],
      [tree, ['--version']],
      [tree, ['-v']],
      [tree, ['--help']],
      [webDir, ['-b', '--watch']],
      [webDir, ['-b', '--clean']],
      [webDir, ['--showConfig']],
      [webDir, ['--diagnostics']],
      [webDir, ['--extendedDiagnostics']],
      [webDir, ['--listFiles']],
      [webDir, ['--generateTrace', 'trace']],
    ] as [string, string[]][]) {
      const r = run(cwd, args)
      assert.equal(r.status, 0, `${cwd} ${args.join(' ')}: ${r.stdout}${r.stderr}`)
      assert.match(r.stdout, /LOCAL_TSC:/, `${cwd} ${args.join(' ')}`)
      assert.doesNotMatch(r.stdout, /POOL:/, `${cwd} ${args.join(' ')}`)
    }

    // 6. Remote non-0 (75 unavailable or real TS error) falls back locally and prints full TS diagnostics.
    const fb75 = run(tree, ['-p', 'packages/web-react/tsconfig.json', '--noEmit'], { MOCK_POOL_RC: '75' })
    assert.equal(fb75.status, 0, fb75.stdout + fb75.stderr)
    assert.match(fb75.stdout, /POOL:--remote-only,--allow-dirty,web-ts/)
    assert.match(fb75.stdout, /LOCAL_TSC:/)

    const fbErrWeb = run(tree, ['-p', 'packages/web-react/tsconfig.json', '--noEmit'], {
      MOCK_POOL_RC: '2',
      MOCK_LOCAL_FAIL: '1',
    })
    assert.equal(fbErrWeb.status, 2)
    assert.match(fbErrWeb.stdout, /POOL:--remote-only,--allow-dirty,web-ts/)
    assert.match(fbErrWeb.stderr, /TS2322: mock local error/)

    const fbErrRoot = run(tree, ['-b'], { MOCK_POOL_RC: '1', MOCK_LOCAL_FAIL: '1' })
    assert.equal(fbErrRoot.status, 2)
    assert.match(fbErrRoot.stdout, /POOL:--remote-only,--allow-dirty,root-ts/)
    assert.match(fbErrRoot.stdout, /WARM_ROOT/)
    assert.match(fbErrRoot.stderr, /TS2322: mock local error/)

    // 7. Env controls: AUTO_POOL=0 disables offload, AUTO_POOL_ACTIVE=1 blocks recursion, SKIP_WEB_TSC=1 skips web-ts only.
    const disabledWeb = run(tree, ['-p', 'packages/web-react/tsconfig.json', '--noEmit'], { OC_V5_WORKTREE_AUTO_POOL: '0' })
    assert.equal(disabledWeb.status, 0)
    assert.doesNotMatch(disabledWeb.stdout, /POOL:/)
    assert.match(disabledWeb.stdout, /LOCAL_TSC:/)

    const disabledRoot = run(tree, ['-b'], { OC_V5_WORKTREE_AUTO_POOL: '0' })
    assert.equal(disabledRoot.status, 0)
    assert.doesNotMatch(disabledRoot.stdout, /POOL:/)
    assert.match(disabledRoot.stdout, /WARM_ROOT/)

    const activeGuard = run(tree, ['-b'], { OC_V5_WORKTREE_AUTO_POOL_ACTIVE: '1' })
    assert.equal(activeGuard.status, 0)
    assert.doesNotMatch(activeGuard.stdout, /POOL:/)

    const skipWeb = run(tree, ['-p', 'packages/web-react/tsconfig.json', '--noEmit'], { OC_V5_WORKTREE_SKIP_WEB_TSC: '1' })
    assert.equal(skipWeb.status, 0)
    assert.equal(skipWeb.stdout.trim(), '')

    const skipWebB = run(webDir, ['-b'], { OC_V5_WORKTREE_SKIP_WEB_TSC: '1' })
    assert.equal(skipWebB.status, 0)
    assert.equal(skipWebB.stdout.trim(), '')

    const skipDoesNotAffectRoot = run(tree, ['-b'], { OC_V5_WORKTREE_SKIP_WEB_TSC: '1' })
    assert.equal(skipDoesNotAffectRoot.status, 0)
    assert.equal(skipDoesNotAffectRoot.stdout.trim(), 'POOL:--remote-only,--allow-dirty,root-ts:active=1')

    const skipDoesNotAffectProto = run(tree, ['-p', 'packages/protocol/tsconfig.json', '--noEmit'], { OC_V5_WORKTREE_SKIP_WEB_TSC: '1' })
    assert.equal(skipDoesNotAffectProto.status, 0)
    assert.match(skipDoesNotAffectProto.stdout, /LOCAL_TSC:/)

    const ciBypass = run(webDir, ['-b'], { CI: 'true', OC_V5_WORKTREE_SKIP_WEB_TSC: '1' })
    assert.equal(ciBypass.status, 0)
    assert.match(ciBypass.stdout, /LOCAL_TSC:/)
    assert.doesNotMatch(ciBypass.stdout, /POOL:/)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(tree, { recursive: true, force: true })
  }
})

test('--heal refreshes a stale private node_modules/.bin/tsc wrapper and preserves symlinked custom tsc', () => {
  const donor = fakeDonor()
  const home = mkdtempSync(path.join(tmpdir(), 'v5-wt-heal-tsc-'))
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    CI: '',
    GITHUB_ACTIONS: '',
    OC_V5_CANONICAL: donor.dir,
    OC_V5_WORKTREE_BASE_DIR: home,
    OC_V5_WORKTREE_AUTO_ROOT: '1',
  }
  try {
    const put = project(donor.dir)
    const donorTsc = path.join(donor.dir, 'node_modules/typescript/bin/tsc')
    rmSync(donorTsc)
    symlinkSync(realpathSync(tsc), donorTsc)
    for (const file of ['lib/build-v5-worktree-tsc-seed.mjs', 'lib/v5-worktree-tsc.cjs']) {
      put(`scripts/${file}`, readFileSync(path.join(root, 'scripts', file), 'utf8'))
    }
    execFileSync('git', ['add', 'scripts'], { cwd: donor.dir })
    execFileSync('git', ['commit', '-m', 'heal-tsc-wrapper-fixture'], { cwd: donor.dir })

    const created = sh(['stale', 'HEAD'], env)
    assert.equal(created.status, 0, created.stdout + created.stderr)
    const wt = path.join(home, 'openclaude-v5-stale')
    const binTsc = path.join(wt, 'node_modules/.bin/tsc')
    const latestWrapper = readFileSync(path.join(root, 'scripts/lib/v5-worktree-tsc.cjs'), 'utf8')
    assert.equal(readFileSync(binTsc, 'utf8'), latestWrapper)

    // Simulate an older worktree carrying a stale wrapper file inside private .bin.
    writeFileSync(binTsc, '#!/usr/bin/env node\n// stale v1 wrapper\nconsole.log("Version 0.0.0-stale")\n')
    chmodSync(binTsc, 0o644)

    const healed = sh(['--heal', wt], env)
    assert.equal(healed.status, 0, healed.stdout + healed.stderr)
    assert.match(healed.stdout, /已刷新 \.bin\/tsc 包装器/)
    assert.ok(lstatSync(binTsc).isFile() && !lstatSync(binTsc).isSymbolicLink())
    assert.equal(readFileSync(binTsc, 'utf8'), latestWrapper)
    assert.equal(lstatSync(binTsc).mode & 0o111, 0o111)

    // Second --heal is idempotent (no redundant refresh).
    const healedAgain = sh(['--heal', wt], env)
    assert.equal(healedAgain.status, 0, healedAgain.stdout + healedAgain.stderr)
    assert.doesNotMatch(healedAgain.stdout, /已刷新 \.bin\/tsc 包装器/)

    // A symlinked custom .bin/tsc inside private .bin is left untouched.
    const customTsc = path.join(home, 'custom-tsc')
    writeFileSync(customTsc, '#!/bin/sh\necho Version custom\n')
    chmodSync(customTsc, 0o755)
    rmSync(binTsc)
    symlinkSync(customTsc, binTsc)
    const healCustom = sh(['--heal', wt], env)
    assert.equal(healCustom.status, 0, healCustom.stdout + healCustom.stderr)
    assert.ok(lstatSync(binTsc).isSymbolicLink())
    assert.equal(readlinkSync(binTsc), customTsc)
  } finally {
    spawnSync('git', ['-C', donor.dir, 'worktree', 'remove', '--force', path.join(home, 'openclaude-v5-stale')], {
      encoding: 'utf8',
    })
    rmSync(home, { recursive: true, force: true })
    donor.cleanup()
  }
})

test('container unit lane uses this checkout, not a linked donor, and refuses broad inputs', t => {
  if (process.platform !== 'linux') return t.skip('Linux development container')
  const dir = mkdtempSync(path.join(tmpdir(), 'v5-unit-lane-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const snapshot = process.env.OC_V5_LOCAL_TEST_RUNTIME ?? root
  const run = (...files: string[]) =>
    spawnSync('bash', [path.join(root, 'scripts/v5-local-test.sh'), ...files], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, OC_V5_LOCAL_TEST_RUNTIME: snapshot },
      timeout: 30000,
    })
  const file = 'packages/protocol/check.test.ts'
  mkdirSync(path.join(dir, 'packages/protocol'), { recursive: true })
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ workspaces: ['packages/protocol'] }))
  writeFileSync(path.join(dir, 'package-lock.json'), readFileSync(path.join(snapshot, 'package-lock.json')))
  writeFileSync(
    path.join(dir, 'packages/protocol/package.json'),
    JSON.stringify({ name: '@openclaude/protocol', type: 'module', exports: { './sessionKey': './index.ts' } }),
  )
  writeFileSync(path.join(dir, 'packages/protocol/index.ts'), 'export const mark: string = "local"')
  symlinkSync(path.join(snapshot, 'node_modules'), path.join(dir, 'node_modules'))
  writeFileSync(
    path.join(dir, file),
    `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mark } from '@openclaude/protocol/sessionKey'
import { z } from 'zod'
test('own tree', () => {
  assert.equal(mark, 'local')
  assert.equal(z.string().parse(mark), 'local')
  assert.equal(createRequire(import.meta.url)('@openclaude/protocol/sessionKey').mark, 'local')
})`,
  )
  assert.equal(run().status, 2)
  assert.equal(run('packages').status, 2)
  assert.equal(run(...Array(9).fill(file)).status, 2)
  assert.equal(run(path.join(root, 'scripts/__tests__/v5WorktreeNew.test.ts')).status, 2)
  writeFileSync(path.join(dir, 'package-lock.json'), '{}')
  assert.equal(run(file).status, 2)
  writeFileSync(path.join(dir, 'package-lock.json'), readFileSync(path.join(snapshot, 'package-lock.json')))
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 15)) return
  const first = run(file)
  assert.equal(first.status, 0, first.stdout + first.stderr)
  assert.match(first.stdout, /own tree/)
  writeFileSync(path.join(dir, 'packages/protocol/index.ts'), 'export const mark: string = "other"')
  const changed = run(file)
  assert.equal(changed.status, 1, changed.stdout + changed.stderr)
  assert.match(changed.stdout, /other/)
  assert.equal(readlinkSync(path.join(dir, 'node_modules')), path.join(snapshot, 'node_modules'))
})
