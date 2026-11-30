import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CORE_GOVERNANCE_GATES,
  parseGovernanceFastArgs,
  runGovernanceFast,
  runTasksParallel,
} from '../run-governance-fast.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function makeCleanGitEnv(homeDir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
}

function makeTempGitRepo(
  t: { after: (fn: () => void) => void },
  identity = { name: 'test', email: 'test@example.invalid' },
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gov-fast-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = makeCleanGitEnv(dir)
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' }).trim()
  git('init', '-q')
  git('config', 'user.name', identity.name)
  git('config', 'user.email', identity.email)
  writeFileSync(path.join(dir, 'package.json'), '{"name":"temp-v5","private":true}\n')
  git('add', 'package.json')
  git('commit', '-qm', 'init')
  return { dir, git }
}

function makeChangelogGateRepo(t: { after: (fn: () => void) => void }) {
  const repo = makeTempGitRepo(t)
  writeFileSync(path.join(repo.dir, 'changelog.json'), '{"entries":[]}\n')
  repo.git('add', 'changelog.json')
  repo.git('commit', '-qm', 'add changelog')
  for (const g of CORE_GOVERNANCE_GATES) {
    mkdirSync(path.join(repo.dir, path.dirname(g.script)), { recursive: true })
    if (g.id === 'changelog-guard') {
      copyFileSync(path.join(REPO_ROOT, g.script), path.join(repo.dir, g.script))
    } else {
      writeFileSync(path.join(repo.dir, g.script), 'process.exit(0)\n')
    }
  }
  repo.git('add', '.')
  repo.git('commit', '-qm', 'add gates')
  return repo
}

describe('run-governance-fast pure 14-gate concurrent executor', () => {
  test('registers all 14 legacy governance fast gates with full literal paths and exact CLI args', () => {
    assert.equal(CORE_GOVERNANCE_GATES.length, 14)
    const srcText = readFileSync(path.join(REPO_ROOT, 'scripts/run-governance-fast.ts'), 'utf8')
    for (const g of CORE_GOVERNANCE_GATES) {
      assert.ok(srcText.includes(`'${g.script}'`), `missing literal '${g.script}'`)
      assert.equal(g.args.includes('--base'), false)
    }
    const ctxGate = CORE_GOVERNANCE_GATES.find((g) => g.id === 'context-static')
    assert.ok(ctxGate)
    assert.equal(ctxGate.script, 'scripts/check-context-static.ts')
    assert.deepEqual(ctxGate.args, ['--skip-sub-evals'])

    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    const npmBackedGates: Record<string, string> = {
      'docs-links': 'check:docs-links',
      'ui-gates': 'check:ui-gates',
      'no-weak-downgrade': 'check:no-weak-downgrade',
      'route-sync': 'check:route-sync',
      'changelog-guard': 'check:changelog-guard',
      'feature-flags-ttl': 'check:feature-flags-ttl',
      'rest-contract': 'check:rest-contract',
      'scheduler-wiring': 'lint:scheduler-wiring',
      'agent-containers-sql': 'lint:agent-containers-sql',
      'test-retries': 'check:test-retries',
      'integ-tiers': 'lint:integ-tiers',
      'e2e-selectors': 'check:v5:e2e-selectors',
      'debt-ttl': 'check:debt-ttl',
    }
    for (const [id, npmKey] of Object.entries(npmBackedGates)) {
      const gate = CORE_GOVERNANCE_GATES.find((g) => g.id === id)
      assert.ok(gate, `missing gate ${id}`)
      const expectedCmd = `tsx ${[gate.script, ...gate.args].join(' ')}`
      assert.equal(pkg.scripts[npmKey], expectedCmd, `drift between ${npmKey} and ${id}`)
    }

    const parsed = parseGovernanceFastArgs(
      ['--concurrency', '4', '--keep-going', '--cwd', REPO_ROOT],
      {},
    )
    assert.equal(parsed.concurrency, 4)
    assert.equal(parsed.keepGoing, true)
    assert.equal(parsed.cwd, REPO_ROOT)
    assert.throws(() => parseGovernanceFastArgs(['--bogus-flag'], {}), /unknown argument/)
    assert.throws(() => parseGovernanceFastArgs(['--base', 'HEAD'], {}), /unknown argument/)
    assert.throws(
      () => parseGovernanceFastArgs(['--concurrency', '0'], {}),
      /invalid --concurrency/,
    )
  })

  test('fails closed on non-root --cwd and missing required gate scripts, and passes when all 14 succeed', async (t) => {
    const { dir } = makeTempGitRepo(t)
    mkdirSync(path.join(dir, 'docs'), { recursive: true })

    assert.equal(
      await runGovernanceFast(parseGovernanceFastArgs(['--cwd', path.join(dir, 'docs')], {})),
      1,
    )

    for (const g of CORE_GOVERNANCE_GATES) {
      mkdirSync(path.join(dir, path.dirname(g.script)), { recursive: true })
      writeFileSync(path.join(dir, g.script), 'process.exit(0)\n')
    }
    rmSync(path.join(dir, 'scripts/check-docs-links.ts'))
    assert.equal(await runGovernanceFast(parseGovernanceFastArgs(['--cwd', dir], {})), 1)

    writeFileSync(path.join(dir, 'scripts/check-docs-links.ts'), 'process.exit(0)\n')
    assert.equal(
      await runGovernanceFast(parseGovernanceFastArgs(['--cwd', dir, '--concurrency', '4'], {})),
      0,
    )
  })

  test('fails fast by terminating slow siblings via SIGTERM and supports --keep-going', async (t) => {
    const { dir } = makeTempGitRepo(t)
    mkdirSync(path.join(dir, 'scripts'), { recursive: true })
    writeFileSync(
      path.join(dir, 'scripts/fast-fail.ts'),
      'console.error("BOOM"); process.exit(1)\n',
    )
    writeFileSync(
      path.join(dir, 'scripts/slow-ok.ts'),
      'setTimeout(() => { console.log("done"); process.exit(0) }, 30000)\n',
    )
    writeFileSync(path.join(dir, 'scripts/fast-fail-2.ts'), 'process.exit(1)\n')

    const t0 = Date.now()
    const fastRes = await runTasksParallel(
      [
        { id: 'fast-fail', script: 'scripts/fast-fail.ts', args: [] },
        { id: 'slow-ok', script: 'scripts/slow-ok.ts', args: [] },
      ],
      { cwd: dir, concurrency: 2, keepGoing: false },
    )
    const elapsed = Date.now() - t0
    assert.equal(fastRes.ok, false)
    assert.deepEqual(fastRes.failedIds, ['fast-fail'])
    assert.ok(elapsed < 20_000, `expected SIGTERM cancellation <20s, took ${elapsed}ms`)

    const keepRes = await runTasksParallel(
      [
        { id: 'f1', script: 'scripts/fast-fail.ts', args: [] },
        { id: 'f2', script: 'scripts/fast-fail-2.ts', args: [] },
      ],
      { cwd: dir, concurrency: 2, keepGoing: true },
    )
    assert.equal(keepRes.ok, false)
    assert.equal(keepRes.failedIds.length, 2)
  })

  test('normalizes symlinked --cwd so real changelog-guard executes and fails on unauthorized edit', async (t) => {
    const { dir } = makeChangelogGateRepo(t)
    writeFileSync(path.join(dir, 'changelog.json'), '{"entries":["unauthorized"]}\n')

    const aliasParent = mkdtempSync(path.join(tmpdir(), 'gov-fast-alias-'))
    t.after(() => rmSync(aliasParent, { recursive: true, force: true }))
    const aliasPath = path.join(aliasParent, 'repo-link')
    symlinkSync(dir, aliasPath)

    const realRes = await runTasksParallel(
      [{ id: 'changelog-guard', script: 'scripts/check-changelog-guard.ts', args: [] }],
      { cwd: dir, concurrency: 1, keepGoing: false },
    )
    assert.equal(realRes.ok, false)
    assert.deepEqual(realRes.failedIds, ['changelog-guard'])

    const aliasRes = await runTasksParallel(
      [{ id: 'changelog-guard', script: 'scripts/check-changelog-guard.ts', args: [] }],
      { cwd: aliasPath, concurrency: 1, keepGoing: false },
    )
    assert.equal(aliasRes.ok, false)
    assert.deepEqual(aliasRes.failedIds, ['changelog-guard'])

    assert.equal(
      await runGovernanceFast(parseGovernanceFastArgs(['--cwd', dir, '--concurrency', '4'], {})),
      1,
    )
    assert.equal(
      await runGovernanceFast(
        parseGovernanceFastArgs(['--cwd', aliasPath, '--concurrency', '4'], {}),
      ),
      1,
    )
  })

  test('fixture git helper isolates from outer GIT_DIR, GIT_WORK_TREE, and GIT_INDEX_FILE', (t) => {
    const outer = makeTempGitRepo(t, { name: 'outer-author', email: 'outer@example.invalid' })
    const beforeName = outer.git('config', 'user.name')
    const beforeEmail = outer.git('config', 'user.email')
    const beforeHead = outer.git('rev-parse', 'HEAD')
    const beforeStatus = outer.git('status', '--porcelain')

    const saved = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
    }
    process.env.GIT_DIR = path.join(outer.dir, '.git')
    process.env.GIT_WORK_TREE = outer.dir
    process.env.GIT_INDEX_FILE = path.join(outer.dir, '.git', 'index')
    try {
      const inner = makeTempGitRepo(t, { name: 'inner-author', email: 'inner@example.invalid' })
      assert.equal(inner.git('config', 'user.name'), 'inner-author')
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }

    assert.equal(outer.git('config', 'user.name'), beforeName)
    assert.equal(outer.git('config', 'user.email'), beforeEmail)
    assert.equal(outer.git('rev-parse', 'HEAD'), beforeHead)
    assert.equal(outer.git('status', '--porcelain'), beforeStatus)
  })

  test('preserves relative GIT_INDEX_FILE when invoked via CLI from a subdirectory of the same worktree', (t) => {
    const { dir, git } = makeChangelogGateRepo(t)
    const altIndex = path.join(dir, '.git', 'alt-index')
    copyFileSync(path.join(dir, '.git', 'index'), altIndex)
    const altEnv = { ...makeCleanGitEnv(dir), GIT_INDEX_FILE: altIndex }
    const blobOid = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], {
      env: altEnv,
      input: '{"entries":["staged-in-alt-index"]}\n',
      encoding: 'utf8',
    }).trim()
    execFileSync(
      'git',
      ['-C', dir, 'update-index', '--cacheinfo', '100644', blobOid, 'changelog.json'],
      { env: altEnv, encoding: 'utf8' },
    )
    assert.equal(git('status', '--porcelain'), '')

    const tsxCli = path.join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs')
    const runner = path.join(REPO_ROOT, 'scripts/run-governance-fast.ts')
    const runCli = (targetCwd: string, runCwd: string, idxVal: string) => {
      try {
        execFileSync(process.execPath, [tsxCli, runner, '--cwd', targetCwd, '--concurrency', '4'], {
          cwd: runCwd,
          env: { ...makeCleanGitEnv(dir), GIT_INDEX_FILE: idxVal },
          encoding: 'utf8',
          stdio: 'pipe',
        })
        return { status: 0, stderr: '' }
      } catch (err) {
        const e = err as { status?: number; stderr?: string | Buffer }
        return { status: e.status ?? 1, stderr: String(e.stderr ?? '') }
      }
    }

    const fromSub = runCli(dir, path.join(dir, 'scripts'), '../.git/alt-index')
    assert.equal(fromSub.status, 1)
    assert.match(fromSub.stderr, /\[changelog-guard\] failed/)

    const fromOutside = runCli(dir, tmpdir(), altIndex)
    assert.equal(fromOutside.status, 1)
    assert.match(fromOutside.stderr, /\[changelog-guard\] failed/)

    const foreignIndex = path.join(tmpdir(), `foreign-index-${process.pid}`)
    const fromForeign = runCli(dir, tmpdir(), foreignIndex)
    assert.equal(fromForeign.status, 1)
    assert.match(fromForeign.stderr, /GIT_INDEX_FILE does not belong to target worktree/)

    const wtDir = path.join(mkdtempSync(path.join(tmpdir(), 'gov-fast-wt-')), 'linked')
    t.after(() => rmSync(path.dirname(wtDir), { recursive: true, force: true }))
    git('worktree', 'add', '-q', '-b', 'wt-idx-test', wtDir)
    const wtGitDir = execFileSync(
      'git',
      ['-C', wtDir, 'rev-parse', '--path-format=absolute', '--git-dir'],
      { env: makeCleanGitEnv(dir), encoding: 'utf8' },
    ).trim()
    const wtAltIndex = path.join(wtGitDir, 'alt-index')
    copyFileSync(path.join(wtGitDir, 'index'), wtAltIndex)
    const wtAltEnv = { ...makeCleanGitEnv(dir), GIT_INDEX_FILE: wtAltIndex }
    execFileSync(
      'git',
      ['-C', wtDir, 'update-index', '--cacheinfo', '100644', blobOid, 'changelog.json'],
      { env: wtAltEnv, encoding: 'utf8' },
    )

    const wtWithMainIdx = runCli(wtDir, tmpdir(), path.join(dir, '.git', 'index'))
    assert.equal(wtWithMainIdx.status, 1)
    assert.match(wtWithMainIdx.stderr, /GIT_INDEX_FILE does not belong to target worktree/)

    const wtSelfWithMainIdx = runCli(wtDir, wtDir, path.join(dir, '.git', 'index'))
    assert.equal(wtSelfWithMainIdx.status, 1)
    assert.match(wtSelfWithMainIdx.stderr, /GIT_INDEX_FILE does not belong to target worktree/)

    const mainWithWtIdx = runCli(dir, tmpdir(), wtAltIndex)
    assert.equal(mainWithWtIdx.status, 1)
    assert.match(mainWithWtIdx.stderr, /GIT_INDEX_FILE does not belong to target worktree/)

    const mainSelfWithWtIdx = runCli(dir, dir, wtAltIndex)
    assert.equal(mainSelfWithWtIdx.status, 1)
    assert.match(mainSelfWithWtIdx.stderr, /GIT_INDEX_FILE does not belong to target worktree/)

    const wtWithOwnAlt = runCli(wtDir, tmpdir(), wtAltIndex)
    assert.equal(wtWithOwnAlt.status, 1)
    assert.match(wtWithOwnAlt.stderr, /\[changelog-guard\] failed/)
  })
})
