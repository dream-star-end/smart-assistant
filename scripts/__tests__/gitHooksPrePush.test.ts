import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const ROOT = resolve(import.meta.dirname, '../..')
const HOOK_SRC = join(ROOT, '.githooks/pre-push')
const ZERO_SHA = '0000000000000000000000000000000000000000'
const TARGET_REF = 'refs/heads/feat/v5-aurora-rewrite'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

type FixtureOpts = {
  migrationExit?: number
  ddlPremergeExit?: number
  omitMigrationScript?: boolean
  omitDdlPremergeScript?: boolean
  trailerExit?: number
  ratchetExit?: number
  a0Mode?: 'absent' | 'pass' | 'fail'
  fullPrePush?: boolean
  withDogfoodConfig?: boolean
}

function createFixture(t: test.TestContext, opts: FixtureOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oc-pre-push-hook-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  git(dir, 'init', '-b', 'feat/v5-aurora-rewrite')
  mkdirSync(join(dir, '.githooks'), { recursive: true })
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  copyFileSync(HOOK_SRC, join(dir, '.githooks/pre-push'))
  chmodSync(join(dir, '.githooks/pre-push'), 0o755)

  const govRoot = join(dir, '.fake-gov-root')
  if (opts.withDogfoodConfig) {
    mkdirSync(join(govRoot, 'control'), { recursive: true })
    writeFileSync(
      join(govRoot, 'control/single-trunk-dogfood.json'),
      '{"schemaVersion":1,"enabled":true,"host":"v3-dev-sg","trunkBranch":"feat/v5-aurora-rewrite"}\n',
    )
  }

  const logFile = join(dir, '.hook-invocations.log')
  const fakeTsx = join(dir, 'fake-tsx.sh')
  writeFileSync(
    fakeTsx,
    `#!/usr/bin/env bash
set -euo pipefail
script="$1"; shift
base_name="$(basename "$script")"
if [[ "$base_name" == "check-ddl-audit-premerge.ts" && "\${OC_V5_PREMERGE_DDL_AUDIT_ENFORCE:-}" == "1" ]]; then
  printf 'tsx:%s:enforce=1:%s\\n' "$base_name" "$*" >> ${JSON.stringify(logFile)}
else
  printf 'tsx:%s:%s\\n' "$base_name" "$*" >> ${JSON.stringify(logFile)}
fi
case "$base_name" in
  check-pg-migration-safety.ts) exit ${opts.migrationExit ?? 0} ;;
  check-ddl-audit-premerge.ts) exit ${opts.ddlPremergeExit ?? 0} ;;
  check-file-size-ratchet.ts) exit ${opts.ratchetExit ?? 0} ;;
  check-a0-monotonic.ts) exit ${opts.a0Mode === 'fail' ? 1 : 0} ;;
  *) exit 0 ;;
esac
`,
  )
  chmodSync(fakeTsx, 0o755)

  writeFileSync(
    join(dir, 'scripts/check-v5-fix-trailers.sh'),
    `#!/usr/bin/env bash
set -euo pipefail
printf 'trailers:%s\\n' "$*" >> ${JSON.stringify(logFile)}
exit ${opts.trailerExit ?? 0}
`,
  )
  chmodSync(join(dir, 'scripts/check-v5-fix-trailers.sh'), 0o755)

  if (!opts.omitMigrationScript) {
    writeFileSync(join(dir, 'scripts/check-pg-migration-safety.ts'), '// stub\n')
  }
  if (!opts.omitDdlPremergeScript) {
    writeFileSync(join(dir, 'scripts/check-ddl-audit-premerge.ts'), '// stub\n')
  }
  writeFileSync(join(dir, 'scripts/check-file-size-ratchet.ts'), '// stub\n')
  if (opts.a0Mode && opts.a0Mode !== 'absent') {
    writeFileSync(join(dir, 'scripts/check-a0-monotonic.ts'), '// stub\n')
  }
  writeFileSync(join(dir, 'tracked.txt'), 'v1\n')

  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'chore(v5): base commit')
  const baseSha = git(dir, 'rev-parse', 'HEAD')

  writeFileSync(join(dir, 'tracked.txt'), 'v2\n')
  git(dir, 'add', 'tracked.txt')
  git(dir, 'commit', '-m', 'chore(v5): second commit')
  const headSha = git(dir, 'rev-parse', 'HEAD')

  const baseEnv: NodeJS.ProcessEnv = { ...process.env }
  Reflect.deleteProperty(baseEnv, 'OC_V5_PREMERGE_DDL_AUDIT_ENFORCE')

  const runHook = (stdinLine: string) =>
    spawnSync('bash', [join(dir, '.githooks/pre-push'), 'origin', 'https://example.invalid/repo.git'], {
      cwd: dir,
      input: `${stdinLine}\n`,
      encoding: 'utf8',
      env: {
        ...baseEnv,
        OC_GOVERNOR_ROOT: govRoot,
        OC_PRE_PUSH_TSX_BIN: fakeTsx,
        V5_SELFHOST_FULL_PRE_PUSH: opts.fullPrePush ? '1' : '0',
      },
      timeout: 15_000,
    })

  const readLog = () => {
    try {
      return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
    } catch {
      return []
    }
  }

  return { dir, baseSha, headSha, runHook, readLog }
}

test('.githooks/pre-push exists and is executable', () => {
  const st = statSync(HOOK_SRC)
  assert.ok((st.mode & 0o111) !== 0, '.githooks/pre-push must have executable permission bits')
})

test('commit-msg allows fix(v5) without Incident trailer by default and enforces when OC_V5_ENFORCE_FIX_TRAILER_GATE=1', (t) => {
  const { dir, headSha } = createFixture(t)
  const hook = join(ROOT, '.githooks/commit-msg')
  assert.ok((statSync(hook).mode & 0o111) !== 0)
  copyFileSync(hook, join(dir, '.githooks/commit-msg'))
  git(dir, 'config', 'core.hooksPath', '.githooks')
  git(dir, 'config', 'user.name', 'test')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'switch', '-qc', 'fix/producer')
  const subject =
    'fix(v5): recognize pristine Producer editors without mutating music drafts (OCV5-1312)'
  const checker = readFileSync(join(ROOT, 'scripts/check-v5-incident-regressions.ts'), 'utf8')
  const paths = checker.match(/const TRAILER_GATE_SURFACES = (\[[^\]]+\]);/)![1]!
  const surfaces: string[] = JSON.parse(paths.replace(/,\s*\]/, ']'))
  assert.ok(surfaces.includes('packages/commercial/'))

  // Default behavior: fix(v5) without Incident trailer is allowed across all surfaces.
  mkdirSync(join(dir, 'packages/commercial'), { recursive: true })
  writeFileSync(join(dir, 'packages/commercial/default-ok.ts'), 'export {}\n')
  git(dir, 'add', 'packages/commercial/default-ok.ts')
  const defaultEnv = { ...process.env }
  Reflect.deleteProperty(defaultEnv, 'OC_V5_ENFORCE_FIX_TRAILER_GATE')
  const defaultCommit = spawnSync('git', ['commit', '-m', subject], {
    cwd: dir,
    encoding: 'utf8',
    env: defaultEnv,
  })
  assert.equal(defaultCommit.status, 0, defaultCommit.stderr)
  assert.equal(git(dir, 'log', '-1', '--format=%s'), subject)
  git(dir, 'reset', '--hard', headSha)

  // Opt-in enforcement: OC_V5_ENFORCE_FIX_TRAILER_GATE=1 still rejects missing/malformed trailers.
  const optInEnv = { ...defaultEnv, OC_V5_ENFORCE_FIX_TRAILER_GATE: '1' }
  for (const surface of surfaces) {
    mkdirSync(join(dir, surface), { recursive: true })
    writeFileSync(join(dir, surface, 'producer.ts'), 'export {}\n')
    git(dir, 'add', surface)
    for (const suffix of ['', '\n\nIncident: OCV5-1312', '\nIncident: INC-20261215-TEST']) {
      const r = spawnSync('git', ['commit', '-m', subject + suffix], {
        cwd: dir,
        encoding: 'utf8',
        env: optInEnv,
      })
      assert.equal(r.status, 1, surface + r.stderr)
      assert.match(r.stderr, /bug\(v5\).*Incident:/s)
      assert.equal(git(dir, 'rev-parse', 'HEAD'), headSha)
      assert.equal(git(dir, 'diff', '--cached', '--name-only'), `${surface}producer.ts`)
    }
    git(dir, 'reset', '-q', 'HEAD', '--', surface)
  }
  git(dir, 'add', 'packages/commercial/')
  const optInOk = spawnSync('git', ['commit', '-qm', subject, '-m', 'Incident: INC-20261215-TEST'], {
    cwd: dir,
    encoding: 'utf8',
    env: optInEnv,
  })
  assert.equal(optInOk.status, 0, optInOk.stderr)
  assert.equal(git(dir, 'log', '-1', '--format=%b'), 'Incident: INC-20261215-TEST')
  const fix = git(dir, 'rev-parse', 'HEAD')
  const ledger = 'e2e/session-display/incidents.json'
  mkdirSync(join(dir, 'e2e/session-display'), { recursive: true })
  writeFileSync(
    join(dir, ledger),
    JSON.stringify({ incidents: [{ rootFixCommit: fix.slice(0, 8) }] }),
  )
  git(dir, 'add', ledger)
  git(dir, 'commit', '-qm', 'test: bind regression to original SHA')
  const proof = git(dir, 'rev-parse', 'HEAD')
  // Same PR under a neutral title: the ledger alone must prevent SHA loss.
  const canSquash = (head: string) =>
    spawnSync(
      'bash',
      [
        '-c',
        'source "$1"; lease_pr_can_rewrite_history "$2"',
        '--',
        join(ROOT, 'scripts/v5-lease-lib.sh'),
        JSON.stringify({ incidentTitle: false, baseSha: headSha, headSha: head }),
      ],
      { env: { ...process.env, OC_V5_LEASE_REPO_ROOT: dir } },
    ).status
  assert.equal(canSquash(proof), 1)
  git(dir, 'switch', '-qc', 'ordinary', headSha)
  git(dir, 'add', 'packages/web-react/')
  git(dir, 'commit', '-qm', 'bug(v5): ordinary change')
  assert.equal(git(dir, 'log', '-1', '--format=%B'), 'bug(v5): ordinary change')
  assert.equal(canSquash(git(dir, 'rev-parse', 'HEAD')), 0)
  writeFileSync(join(dir, 'tracked.txt'), 'outside the six packages')
  git(dir, 'commit', '-qam', 'fix(v5): documentation only')
  assert.equal(git(dir, 'log', '-1', '--format=%B'), 'fix(v5): documentation only')
})

test('check-v5-fix-trailers.sh and check-v5-incident-regressions.ts skip fix(v5) Incident trailer enforcement by default', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-fix-trailer-default-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, 'init', '-b', 'feat/v5-aurora-rewrite')
  mkdirSync(join(dir, 'packages/commercial'), { recursive: true })
  writeFileSync(join(dir, 'packages/commercial/app.ts'), 'export const a = 1\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'fix(v5): ordinary bug fix without incident trailer')

  const cleanEnv = { ...process.env }
  Reflect.deleteProperty(cleanEnv, 'OC_V5_ENFORCE_FIX_TRAILER_GATE')

  const shRes = spawnSync('bash', [join(ROOT, 'scripts/check-v5-fix-trailers.sh'), '--repo', dir], {
    cwd: ROOT,
    encoding: 'utf8',
    env: cleanEnv,
    timeout: 15_000,
  })
  assert.equal(shRes.status, 0, shRes.stderr)
  assert.match(shRes.stdout, /disabled by default/)

  const tsRes = spawnSync(
    join(ROOT, 'node_modules/.bin/tsx'),
    [join(ROOT, 'scripts/check-v5-incident-regressions.ts'), '--trailer-only'],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: cleanEnv,
      timeout: 20_000,
    },
  )
  assert.equal(tsRes.status, 0, tsRes.stderr)
  assert.match(tsRes.stdout, /disabled by default/)
  assert.match(tsRes.stdout, /PASS \(trailer-only\)/)
})

test('non-protected feature branch push exits 0 without blocking even when worktree is dirty', (t) => {
  const f = createFixture(t, { trailerExit: 1, ratchetExit: 1, a0Mode: 'fail' })
  writeFileSync(join(f.dir, 'tracked.txt'), 'dirty uncommitted edit\n')
  const r = f.runHook(`refs/heads/feat/dev ${f.headSha} refs/heads/feat/dev ${f.baseSha}`)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(f.readLog(), [])
})

test('blocks deleting feat/v5-aurora-rewrite', (t) => {
  const f = createFixture(t)
  const r = f.runHook(`(delete) ${ZERO_SHA} ${TARGET_REF} ${f.baseSha}`)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /refusing to delete protected branch/)
})

test('blocks force-push / non-fast-forward history rewrite to feat/v5-aurora-rewrite', (t) => {
  const f = createFixture(t)
  // Create a diverged commit whose parent is baseSha (so headSha is NOT an ancestor of divergedSha)
  git(f.dir, 'checkout', '-b', 'diverged', f.baseSha)
  writeFileSync(join(f.dir, 'tracked.txt'), 'diverged\n')
  git(f.dir, 'add', 'tracked.txt')
  git(f.dir, 'commit', '-m', 'chore(v5): diverged')
  const divergedSha = git(f.dir, 'rev-parse', 'HEAD')

  const r = f.runHook(`refs/heads/diverged ${divergedSha} ${TARGET_REF} ${f.headSha}`)
  assert.equal(r.status, 1)
  assert.match(r.stderr, /force-push \/ non-fast-forward/)
})

test('blocks pushing feat/v5-aurora-rewrite with dirty tracked files, but allows untracked scratch files', (t) => {
  const f = createFixture(t, { a0Mode: 'absent' })
  // Untracked file should NOT block normal development.
  writeFileSync(join(f.dir, 'scratch-notes.tmp'), 'temporary note\n')
  const okUntracked = f.runHook(`${TARGET_REF} ${f.headSha} ${TARGET_REF} ${f.baseSha}`)
  assert.equal(okUntracked.status, 0, okUntracked.stderr)

  // Unstaged tracked modification MUST block.
  writeFileSync(join(f.dir, 'tracked.txt'), 'uncommitted tracked edit\n')
  const blockedUnstaged = f.runHook(`${TARGET_REF} ${f.headSha} ${TARGET_REF} ${f.baseSha}`)
  assert.equal(blockedUnstaged.status, 1)
  assert.match(blockedUnstaged.stderr, /tracked working tree has uncommitted changes/)

  // Staged uncommitted modification MUST also block.
  git(f.dir, 'add', 'tracked.txt')
  const blockedStaged = f.runHook(`${TARGET_REF} ${f.headSha} ${TARGET_REF} ${f.baseSha}`)
  assert.equal(blockedStaged.status, 1)
  assert.match(blockedStaged.stderr, /tracked working tree has uncommitted changes/)
})

test('default slim fast-forward push runs only deterministic pg-migration-safety and skips ddl-audit-premerge/trailers/ratchet/A0', (t) => {
  const f = createFixture(t, {
    trailerExit: 1,
    ratchetExit: 1,
    a0Mode: 'fail',
    migrationExit: 0,
    ddlPremergeExit: 1,
  })
  const r = f.runHook(`${TARGET_REF} ${f.headSha} ${TARGET_REF} ${f.baseSha}`)
  assert.equal(r.status, 0, r.stderr)
  const calls = f.readLog()
  assert.deepEqual(calls, [`tsx:check-pg-migration-safety.ts:--base ${f.baseSha}`])
})

test('default slim push fails closed when check-pg-migration-safety fails and does not invoke ddl-audit-premerge', (t) => {
  const badMig = createFixture(t, { migrationExit: 1 })
  assert.equal(
    badMig.runHook(`${TARGET_REF} ${badMig.headSha} ${TARGET_REF} ${badMig.baseSha}`).status,
    1,
  )

  const failingLegacyPremerge = createFixture(t, { migrationExit: 0, ddlPremergeExit: 1 })
  assert.equal(
    failingLegacyPremerge.runHook(
      `${TARGET_REF} ${failingLegacyPremerge.headSha} ${TARGET_REF} ${failingLegacyPremerge.baseSha}`,
    ).status,
    0,
  )
})

test('opt-in V5_SELFHOST_FULL_PRE_PUSH=1 runs migration-safety + trailers + file-size ratchet + a0-monotonic (zero LLM ddl-audit-premerge)', (t) => {
  const f = createFixture(t, { a0Mode: 'pass', fullPrePush: true })
  const r = f.runHook(`${TARGET_REF} ${f.headSha} ${TARGET_REF} ${f.baseSha}`)
  assert.equal(r.status, 0, r.stderr)
  const calls = f.readLog()
  assert.equal(calls.length, 4, JSON.stringify(calls))
  assert.equal(calls[0], `tsx:check-pg-migration-safety.ts:--base ${f.baseSha}`)
  assert.match(calls[1]!, new RegExp(`^trailers:.*--head ${f.headSha}`))
  assert.equal(calls[2], `tsx:check-file-size-ratchet.ts:--base ${f.baseSha} --head ${f.headSha}`)
  assert.equal(calls[3], `tsx:check-a0-monotonic.ts:--base ${f.baseSha}`)
})

test('opt-in V5_SELFHOST_FULL_PRE_PUSH=1 fails closed when trailers, ratchet, or a0-monotonic fails', (t) => {
  const badTrailer = createFixture(t, { trailerExit: 1, a0Mode: 'pass', fullPrePush: true })
  assert.equal(
    badTrailer.runHook(`${TARGET_REF} ${badTrailer.headSha} ${TARGET_REF} ${badTrailer.baseSha}`).status,
    1,
  )

  const badRatchet = createFixture(t, { ratchetExit: 1, a0Mode: 'pass', fullPrePush: true })
  assert.equal(
    badRatchet.runHook(`${TARGET_REF} ${badRatchet.headSha} ${TARGET_REF} ${badRatchet.baseSha}`).status,
    1,
  )

  const badA0 = createFixture(t, { a0Mode: 'fail', fullPrePush: true })
  assert.equal(
    badA0.runHook(`${TARGET_REF} ${badA0.headSha} ${TARGET_REF} ${badA0.baseSha}`).status,
    1,
  )
})

test('falls back to origin/feat/v5-aurora-rewrite as base_ref when remote sha is ZERO_SHA, and refuses HEAD~1 fallback when origin trunk is absent', (t) => {
  const f = createFixture(t, { migrationExit: 0 })
  // Without origin/feat/v5-aurora-rewrite on a multi-commit repo, ZERO_SHA push MUST fail closed (never degrade to HEAD~1!)
  const missingBase = f.runHook(`${TARGET_REF} ${f.headSha} ${TARGET_REF} ${ZERO_SHA}`)
  assert.equal(missingBase.status, 1)
  assert.match(missingBase.stderr, /unable to resolve trunk comparison base/)

  git(f.dir, 'update-ref', 'refs/remotes/origin/feat/v5-aurora-rewrite', f.baseSha)
  const r = f.runHook(`${TARGET_REF} ${f.headSha} ${TARGET_REF} ${ZERO_SHA}`)
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(f.readLog(), [
    'tsx:check-pg-migration-safety.ts:--base origin/feat/v5-aurora-rewrite',
  ])
})

test('fails closed when check-pg-migration-safety.ts is missing, and does not depend on check-ddl-audit-premerge.ts', (t) => {
  const missingDdlGate = createFixture(t, { omitDdlPremergeScript: true })
  const rMissingDdl = missingDdlGate.runHook(
    `${TARGET_REF} ${missingDdlGate.headSha} ${TARGET_REF} ${missingDdlGate.baseSha}`,
  )
  assert.equal(rMissingDdl.status, 0, rMissingDdl.stderr)

  const missingPgGate = createFixture(t, { omitMigrationScript: true })
  const rMissingPg = missingPgGate.runHook(
    `${TARGET_REF} ${missingPgGate.headSha} ${TARGET_REF} ${missingPgGate.baseSha}`,
  )
  assert.equal(rMissingPg.status, 1)
  assert.match(rMissingPg.stderr, /missing required gate script: scripts\/check-pg-migration-safety\.ts/)

  const enforcedHost = createFixture(t, { withDogfoodConfig: true })
  const rEnforced = enforcedHost.runHook(
    `${TARGET_REF} ${enforcedHost.headSha} ${TARGET_REF} ${enforcedHost.baseSha}`,
  )
  assert.equal(rEnforced.status, 0, rEnforced.stderr)
  assert.deepEqual(enforcedHost.readLog(), [
    `tsx:check-pg-migration-safety.ts:--base ${enforcedHost.baseSha}`,
  ])
})
