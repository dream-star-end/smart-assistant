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

test('default slim fast-forward push runs pg-migration-safety and ddl-audit-premerge and skips trailers/ratchet/A0', (t) => {
  const f = createFixture(t, {
    trailerExit: 1,
    ratchetExit: 1,
    a0Mode: 'fail',
    migrationExit: 0,
    ddlPremergeExit: 0,
  })
  const r = f.runHook(`${TARGET_REF} ${f.headSha} ${TARGET_REF} ${f.baseSha}`)
  assert.equal(r.status, 0, r.stderr)
  const calls = f.readLog()
  assert.deepEqual(calls, [
    `tsx:check-pg-migration-safety.ts:--base ${f.baseSha}`,
    `tsx:check-ddl-audit-premerge.ts:enforce=1:--base ${f.baseSha} --head ${f.headSha}`,
  ])
})

test('default slim push fails closed when check-pg-migration-safety or check-ddl-audit-premerge fails', (t) => {
  const badMig = createFixture(t, { migrationExit: 1 })
  assert.equal(
    badMig.runHook(`${TARGET_REF} ${badMig.headSha} ${TARGET_REF} ${badMig.baseSha}`).status,
    1,
  )

  const badPremerge = createFixture(t, { migrationExit: 0, ddlPremergeExit: 1 })
  assert.equal(
    badPremerge.runHook(`${TARGET_REF} ${badPremerge.headSha} ${TARGET_REF} ${badPremerge.baseSha}`)
      .status,
    1,
  )
})

test('opt-in V5_SELFHOST_FULL_PRE_PUSH=1 runs migration-safety + ddl-audit-premerge + trailers + file-size ratchet + a0-monotonic', (t) => {
  const f = createFixture(t, { a0Mode: 'pass', fullPrePush: true })
  const r = f.runHook(`${TARGET_REF} ${f.headSha} ${TARGET_REF} ${f.baseSha}`)
  assert.equal(r.status, 0, r.stderr)
  const calls = f.readLog()
  assert.equal(calls.length, 5, JSON.stringify(calls))
  assert.equal(calls[0], `tsx:check-pg-migration-safety.ts:--base ${f.baseSha}`)
  assert.equal(
    calls[1],
    `tsx:check-ddl-audit-premerge.ts:enforce=1:--base ${f.baseSha} --head ${f.headSha}`,
  )
  assert.match(calls[2]!, new RegExp(`^trailers:.*--head ${f.headSha}`))
  assert.equal(calls[3], `tsx:check-file-size-ratchet.ts:--base ${f.baseSha} --head ${f.headSha}`)
  assert.equal(calls[4], `tsx:check-a0-monotonic.ts:--base ${f.baseSha}`)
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
    `tsx:check-ddl-audit-premerge.ts:enforce=1:--base origin/feat/v5-aurora-rewrite --head ${f.headSha}`,
  ])
})

test('fails closed when check-ddl-audit-premerge.ts or check-pg-migration-safety.ts is missing, and enforces host audit when single-trunk-dogfood.json exists', (t) => {
  const missingDdlGate = createFixture(t, { omitDdlPremergeScript: true })
  const rMissingDdl = missingDdlGate.runHook(
    `${TARGET_REF} ${missingDdlGate.headSha} ${TARGET_REF} ${missingDdlGate.baseSha}`,
  )
  assert.equal(rMissingDdl.status, 1)
  assert.match(rMissingDdl.stderr, /missing required gate script: scripts\/check-ddl-audit-premerge\.ts/)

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
    `tsx:check-ddl-audit-premerge.ts:enforce=1:--base ${enforcedHost.baseSha} --head ${enforcedHost.headSha}`,
  ])
})
