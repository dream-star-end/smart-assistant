import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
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
  ALL_LEGACY_GOVERNANCE_GATES,
  CORE_GOVERNANCE_GATES,
  LEGACY_GOVERNANCE_GATES,
  parseGovernanceFastArgs,
  resolveDefaultBaseRef,
  runGovernanceFast,
  runTasksParallel,
  selectGovernanceGates,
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

function writeStubGates(
  dir: string,
  gates: readonly { id: string; script: string }[],
  realIds: ReadonlySet<string> = new Set(),
) {
  for (const g of gates) {
    mkdirSync(path.join(dir, path.dirname(g.script)), { recursive: true })
    if (realIds.has(g.id)) {
      copyFileSync(path.join(REPO_ROOT, g.script), path.join(dir, g.script))
    } else if (g.script.endsWith('.sh')) {
      writeFileSync(path.join(dir, g.script), '#!/usr/bin/env bash\nexit 0\n')
    } else {
      writeFileSync(path.join(dir, g.script), 'process.exit(0)\n')
    }
  }
}

function makeChangelogGateRepo(t: { after: (fn: () => void) => void }) {
  const repo = makeTempGitRepo(t)
  writeFileSync(path.join(repo.dir, 'changelog.json'), '{"entries":[]}\n')
  repo.git('add', 'changelog.json')
  repo.git('commit', '-qm', 'add changelog')
  writeStubGates(repo.dir, ALL_LEGACY_GOVERNANCE_GATES, new Set(['changelog-guard']))
  repo.git('add', '.')
  repo.git('commit', '-qm', 'add gates')
  return repo
}

describe('run-governance-fast lean safety-first concurrent executor (OCV5-955)', () => {
  test('default CORE_GOVERNANCE_GATES keeps core safety gates and excludes heavy legacy governance gates unless --legacy-all', () => {
    const srcText = readFileSync(path.join(REPO_ROOT, 'scripts/run-governance-fast.ts'), 'utf8')
    const coreIds = new Set(CORE_GOVERNANCE_GATES.map((g) => g.id))
    const legacyIds = new Set(LEGACY_GOVERNANCE_GATES.map((g) => g.id))

    // Must retain hard mechanical safety bottom lines in default fast gate (OCV5-1194: zero LLM audit gates)
    assert.ok(coreIds.has('security-sast'), 'missing check-security-sast in default gates')
    assert.ok(coreIds.has('pg-migration-safety'), 'missing check-pg-migration-safety in default gates')
    assert.equal(
      coreIds.has('ddl-audit-premerge'),
      false,
      'ddl-audit-premerge must NOT be in default CORE_GOVERNANCE_GATES',
    )
    assert.equal(
      legacyIds.has('ddl-audit-premerge'),
      true,
      'ddl-audit-premerge should remain opt-in via --legacy-all',
    )
    assert.ok(coreIds.has('context-static'), 'missing check-context-static in default gates')

    const sastGate = CORE_GOVERNANCE_GATES.find((g) => g.id === 'security-sast')
    assert.equal(sastGate?.script, 'scripts/check-security-sast.ts')
    assert.deepEqual(sastGate?.args, ['--enforce'])

    const pgGate = CORE_GOVERNANCE_GATES.find((g) => g.id === 'pg-migration-safety')
    assert.equal(pgGate?.script, 'scripts/check-pg-migration-safety.ts')
    assert.equal(pgGate?.needsBase, true)

    const ddlPremergeGate = LEGACY_GOVERNANCE_GATES.find((g) => g.id === 'ddl-audit-premerge')
    assert.equal(ddlPremergeGate?.script, 'scripts/check-ddl-audit-premerge.ts')
    assert.deepEqual(ddlPremergeGate?.args, [])
    assert.equal(ddlPremergeGate?.needsBase, true)

    const ctxGate = CORE_GOVERNANCE_GATES.find((g) => g.id === 'context-static')
    assert.equal(ctxGate?.script, 'scripts/check-context-static.ts')
    assert.deepEqual(ctxGate?.args, ['--skip-sub-evals'])

    // Heavy/advisory governance gates MUST be excluded from default CORE_GOVERNANCE_GATES
    // and available via --legacy-all (LEGACY_GOVERNANCE_GATES).
    const movedOut = [
      'debt-ttl',
      'monotonic-baselines',
      'file-size-ratchet',
      'ai-smells-ratchet',
      'complexity-ratchet',
      'clones-ratchet',
      'incident-regressions',
      'fix-trailers',
      'a0-monotonic',
      'cross-family-audit',
    ]
    for (const id of movedOut) {
      assert.equal(coreIds.has(id), false, `${id} must NOT be in default CORE_GOVERNANCE_GATES`)
      assert.equal(legacyIds.has(id), true, `${id} should remain opt-in via --legacy-all`)
    }

    for (const g of ALL_LEGACY_GOVERNANCE_GATES) {
      assert.ok(srcText.includes(`'${g.script}'`), `missing literal '${g.script}'`)
      assert.equal(g.args.includes('--base'), false)
    }

    assert.equal(selectGovernanceGates({ legacyAll: false }).length, CORE_GOVERNANCE_GATES.length)
    assert.equal(
      selectGovernanceGates({ legacyAll: true }).length,
      CORE_GOVERNANCE_GATES.length + LEGACY_GOVERNANCE_GATES.length,
    )

    const parsed = parseGovernanceFastArgs(
      ['--concurrency', '4', '--keep-going', '--legacy-all', '--base', 'HEAD', '--cwd', REPO_ROOT],
      {},
    )
    assert.equal(parsed.concurrency, 4)
    assert.equal(parsed.keepGoing, true)
    assert.equal(parsed.legacyAll, true)
    assert.equal(parsed.base, 'HEAD')
    assert.equal(parsed.cwd, REPO_ROOT)
    assert.throws(() => parseGovernanceFastArgs(['--bogus-flag'], {}), /unknown argument/)
    assert.throws(() => parseGovernanceFastArgs(['--base'], {}), /--base requires a value/)
    assert.throws(
      () => parseGovernanceFastArgs(['--concurrency', '0'], {}),
      /invalid --concurrency/,
    )
  })

  test('fails closed on non-root --cwd and missing required gate scripts, passes when core gates succeed, and catches destructive DDL', async (t) => {
    const { dir, git } = makeTempGitRepo(t)
    mkdirSync(path.join(dir, 'docs'), { recursive: true })

    assert.equal(
      await runGovernanceFast(parseGovernanceFastArgs(['--cwd', path.join(dir, 'docs')], {})),
      1,
    )

    writeStubGates(dir, CORE_GOVERNANCE_GATES, new Set(['pg-migration-safety']))
    rmSync(path.join(dir, 'scripts/check-security-sast.ts'))
    assert.equal(await runGovernanceFast(parseGovernanceFastArgs(['--cwd', dir], {})), 1)

    writeFileSync(path.join(dir, 'scripts/check-security-sast.ts'), 'process.exit(0)\n')
    git('add', '.')
    git('commit', '-qm', 'seed core gates')

    assert.equal(
      await runGovernanceFast(parseGovernanceFastArgs(['--cwd', dir, '--concurrency', '4'], {})),
      0,
    )

    // Destructive PG DDL MUST block default fast gate!
    const migDir = path.join(dir, 'packages/commercial/src/db/migrations')
    mkdirSync(migDir, { recursive: true })
    writeFileSync(path.join(migDir, '9999_drop.sql'), 'ALTER TABLE users DROP COLUMN legacy;\n')
    assert.equal(
      await runGovernanceFast(parseGovernanceFastArgs(['--cwd', dir, '--concurrency', '4'], {})),
      1,
      'destructive PG DDL must fail default fast gate',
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

  test('normalizes symlinked --cwd so real changelog-guard executes under --legacy-all and fails on unauthorized edit', async (t) => {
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
      await runGovernanceFast(
        parseGovernanceFastArgs(['--cwd', dir, '--concurrency', '4', '--legacy-all'], {}),
      ),
      1,
    )
    assert.equal(
      await runGovernanceFast(
        parseGovernanceFastArgs(['--cwd', aliasPath, '--concurrency', '4', '--legacy-all'], {}),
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
        execFileSync(
          process.execPath,
          [tsxCli, runner, '--cwd', targetCwd, '--concurrency', '4', '--legacy-all'],
          {
            cwd: runCwd,
            env: { ...makeCleanGitEnv(dir), GIT_INDEX_FILE: idxVal },
            encoding: 'utf8',
            stdio: 'pipe',
          },
        )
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

  test('resolveDefaultBaseRef prefers origin/feat/v5-aurora-rewrite and skips self-comparison on clean trunk HEAD', (t) => {
    const { dir, git } = makeTempGitRepo(t)
    const firstSha = git('rev-parse', 'HEAD')
    assert.equal(resolveDefaultBaseRef(dir), 'HEAD')

    // Root commit with origin/feat/v5-aurora-rewrite === HEAD and clean worktree falls back to HEAD
    git('update-ref', 'refs/remotes/origin/feat/v5-aurora-rewrite', firstSha)
    assert.equal(resolveDefaultBaseRef(dir), 'HEAD')

    writeFileSync(path.join(dir, 'README.md'), 'second\n')
    git('add', 'README.md')
    git('commit', '-qm', 'second')
    const secondSha = git('rev-parse', 'HEAD')

    // Clean branch ahead of origin/feat/v5-aurora-rewrite -> picks origin/feat/v5-aurora-rewrite
    assert.equal(resolveDefaultBaseRef(dir), 'origin/feat/v5-aurora-rewrite')

    // Clean trunk where HEAD === origin/feat/v5-aurora-rewrite -> skips self-comparison, falls back to HEAD~1
    git('update-ref', 'refs/remotes/origin/feat/v5-aurora-rewrite', secondSha)
    assert.equal(resolveDefaultBaseRef(dir), 'HEAD~1')

    // Dirty worktree when HEAD === origin/feat/v5-aurora-rewrite -> keeps origin/feat/v5-aurora-rewrite
    writeFileSync(path.join(dir, 'README.md'), 'dirty\n')
    assert.equal(resolveDefaultBaseRef(dir), 'origin/feat/v5-aurora-rewrite')

    // Explicit base always wins
    assert.equal(resolveDefaultBaseRef(dir, 'custom-ref'), 'custom-ref')

    // Ignores archived origin/feat/v5-selfhost when origin/feat/v5-aurora-rewrite is absent
    git('checkout', '--', 'README.md')
    git('update-ref', '-d', 'refs/remotes/origin/feat/v5-aurora-rewrite')
    git('update-ref', 'refs/remotes/origin/feat/v5-selfhost', firstSha)
    assert.equal(resolveDefaultBaseRef(dir), 'HEAD~1')
  })

  test('ddl-audit-premerge is excluded from default CORE_GOVERNANCE_GATES and still runs under --legacy-all', async (t) => {
    const { dir, git } = makeTempGitRepo(t)
    writeStubGates(dir, ALL_LEGACY_GOVERNANCE_GATES, new Set(['ddl-audit-premerge']))
    git('add', '.')
    git('commit', '-qm', 'seed gates with real ddl-audit-premerge in legacy suite')
    const baseSha = git('rev-parse', 'HEAD')
    git('update-ref', 'refs/remotes/origin/feat/v5-aurora-rewrite', baseSha)

    const mockGov = path.join(dir, 'mock-oc-governor.sh')
    writeFileSync(
      mockGov,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${MOCK_DDL_OK:-0}" == "1" ]]; then
  echo '{"ok":true,"status":"auto_pass"}'
  exit 0
fi
echo '{"ok":false,"status":"blocked","code":"DESTRUCTIVE_DDL_LOCKED","summary":"Blocked destructive DDL"}'
exit 22
`,
    )
    chmodSync(mockGov, 0o755)
    git('add', 'mock-oc-governor.sh')
    git('commit', '-qm', 'add mock governor')

    const prevGovBin = process.env.OC_V5_GOVERNOR_BIN
    const prevMockOk = process.env.MOCK_DDL_OK
    process.env.OC_V5_GOVERNOR_BIN = mockGov
    try {
      // 1. Committed SQL migration: default core mode does NOT invoke host ddl-audit-premerge
      const migDir = path.join(dir, 'packages/commercial/src/db/migrations')
      mkdirSync(migDir, { recursive: true })
      writeFileSync(
        path.join(migDir, '9998_non_whitelist.sql'),
        'UPDATE accounts SET tier = NULL WHERE tier = \'legacy\';\n',
      )
      git('add', 'packages/commercial/src/db/migrations/9998_non_whitelist.sql')
      git('commit', '-qm', 'feat(db): update migration')

      process.env.MOCK_DDL_OK = '0'
      assert.equal(
        await runGovernanceFast(parseGovernanceFastArgs(['--cwd', dir, '--concurrency', '4'], {})),
        0,
        'default core mode must not invoke host ddl-audit-premerge',
      )

      // 2. Explicit --legacy-all still runs ddl-audit-premerge and fails when governor blocks
      assert.equal(
        await runGovernanceFast(
          parseGovernanceFastArgs(['--cwd', dir, '--concurrency', '4', '--legacy-all'], {}),
        ),
        1,
      )

      // 3. Once governor passes, --legacy-all passes
      process.env.MOCK_DDL_OK = '1'
      assert.equal(
        await runGovernanceFast(
          parseGovernanceFastArgs(['--cwd', dir, '--concurrency', '4', '--legacy-all'], {}),
        ),
        0,
      )
    } finally {
      if (prevGovBin === undefined) Reflect.deleteProperty(process.env, 'OC_V5_GOVERNOR_BIN')
      else process.env.OC_V5_GOVERNOR_BIN = prevGovBin
      if (prevMockOk === undefined) Reflect.deleteProperty(process.env, 'MOCK_DDL_OK')
      else process.env.MOCK_DDL_OK = prevMockOk
    }
  })
})
