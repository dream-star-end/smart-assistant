import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os, { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  isAutoExecutedSqlMigration,
  parseDdlAuditPremergeArgs,
  parseGitNameStatusZ,
  parseGitStatusPorcelainZ,
  runDdlAuditPremerge,
} from '../check-ddl-audit-premerge.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const PREMERGE_SCRIPT = path.join(REPO_ROOT, 'scripts/check-ddl-audit-premerge.ts')
const GH_GUARD_SCRIPT = path.join(REPO_ROOT, 'scripts/harness-gate/gh-pr-merge-guard.sh')
const TSX_CLI = path.join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs')

function makeCleanEnv(homeDir: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDir,
    TMPDIR: homeDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    LC_ALL: 'C.UTF-8',
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) Reflect.deleteProperty(base, k)
    else base[k] = v
  }
  return base
}

function createGitSandbox(
  t: { after: (fn: () => void) => void },
  branch = 'feat/ocv5-1193-sample',
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'oc-ddl-premerge-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repoDir = path.join(dir, 'repo')
  mkdirSync(repoDir, { recursive: true })
  const env = makeCleanEnv(dir)

  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repoDir, ...args], { env, encoding: 'utf8' }).trim()

  git('init', '-q', '-b', branch)
  git('config', 'user.name', 'ddl-test')
  git('config', 'user.email', 'ddl-test@example.invalid')
  writeFileSync(path.join(repoDir, 'package.json'), '{"name":"ddl-premerge-fixture","private":true}\n')
  git('add', 'package.json')
  git('commit', '-qm', 'chore: base commit')
  const baseSha = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/feat/v5-aurora-rewrite', baseSha)

  return { dir, repoDir, env, git, baseSha }
}

function writeMockOcGovernor(
  binPath: string,
  callsLogPath: string,
  bodyBash: string,
) {
  mkdirSync(path.dirname(binPath), { recursive: true })
  const script = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> ${JSON.stringify(callsLogPath)}
sub="\${1:-}"
shift || true
${bodyBash}
`
  writeFileSync(binPath, script)
  chmodSync(binPath, 0o755)
}

function runPremergeCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd = REPO_ROOT,
) {
  return spawnSync(process.execPath, [TSX_CLI, PREMERGE_SCRIPT, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 20_000,
  })
}

describe('check-ddl-audit-premerge: migration path classifier & git -z parsers', () => {
  test('matches auto-executed migrations/*.sql and excludes rollbacks/manual/compensations/deferred/__tests__/test/spec', () => {
    assert.equal(
      isAutoExecutedSqlMigration('packages/commercial/src/db/migrations/0999_drop_legacy.sql'),
      true,
    )
    assert.equal(isAutoExecutedSqlMigration('migrations/0001_init.SQL'), true)
    assert.equal(
      isAutoExecutedSqlMigration('./packages/storage/migrations/0010_add_idx.sql'),
      true,
    )

    // Must exclude non-auto SQL directories and test SQL files
    assert.equal(
      isAutoExecutedSqlMigration('packages/commercial/src/db/rollbacks/0999_rollback.sql'),
      false,
    )
    assert.equal(
      isAutoExecutedSqlMigration('packages/commercial/src/db/migrations/manual/0999_fix.sql'),
      false,
    )
    assert.equal(
      isAutoExecutedSqlMigration('packages/commercial/src/db/migrations/compensations/0999.sql'),
      false,
    )
    assert.equal(
      isAutoExecutedSqlMigration('packages/commercial/src/db/migrations/deferred/0999.sql'),
      false,
    )
    assert.equal(
      isAutoExecutedSqlMigration('packages/commercial/src/db/migrations/__tests__/fixture.sql'),
      false,
    )
    assert.equal(
      isAutoExecutedSqlMigration('packages/commercial/src/db/migrations/0999.test.sql'),
      false,
    )
    assert.equal(
      isAutoExecutedSqlMigration('packages/commercial/src/db/migrations/0999.spec.sql'),
      false,
    )
    assert.equal(isAutoExecutedSqlMigration('packages/commercial/src/db/migrate.ts'), false)
  })

  test('parseGitNameStatusZ and parseGitStatusPorcelainZ preserve both old and new paths on R/C', () => {
    const diffPaths = parseGitNameStatusZ(
      [
        'M',
        'packages/gateway/src/index.ts',
        'R100',
        'packages/commercial/src/db/migrations/0100_old.sql',
        'packages/commercial/src/db/rollbacks/0100_old.sql',
        'C085',
        'docs/template.sql',
        'packages/commercial/src/db/migrations/0101_copy.sql',
        '',
      ].join('\0'),
    )
    assert.deepEqual(diffPaths, [
      'packages/gateway/src/index.ts',
      'packages/commercial/src/db/migrations/0100_old.sql',
      'packages/commercial/src/db/rollbacks/0100_old.sql',
      'docs/template.sql',
      'packages/commercial/src/db/migrations/0101_copy.sql',
    ])

    const statusPaths = parseGitStatusPorcelainZ(
      [
        '?? packages/commercial/src/db/migrations/0200_dirty.sql',
        'R  packages/commercial/src/db/rollbacks/0100.sql',
        'packages/commercial/src/db/migrations/0100.sql',
        '',
      ].join('\0'),
    )
    assert.deepEqual(statusPaths, [
      'packages/commercial/src/db/migrations/0200_dirty.sql',
      'packages/commercial/src/db/rollbacks/0100.sql',
      'packages/commercial/src/db/migrations/0100.sql',
    ])

    const parsed = parseDdlAuditPremergeArgs([
      '--base',
      'origin/feat/v5-aurora-rewrite',
      '--head',
      'abc1234',
      '--branch',
      'feat/my-ddl',
      '--target-branch',
      'feat/v5-aurora-rewrite',
      '--ticket',
      'OCV5-1193',
      '--convergence-key',
      'ck-1',
    ])
    assert.equal(parsed.base, 'origin/feat/v5-aurora-rewrite')
    assert.equal(parsed.head, 'abc1234')
    assert.equal(parsed.explicitNonHead, true)
    assert.equal(parsed.branch, 'feat/my-ddl')
    assert.equal(parsed.ticket, 'OCV5-1193')
    assert.equal(parsed.convergenceKey, 'ck-1')
  })
})

describe('check-ddl-audit-premerge.ts CLI contract', () => {
  test('zero-overhead fast path: exits 0 silently without invoking governor when no auto-executed migrations/*.sql changed', (t) => {
    const sb = createGitSandbox(t)
    const govCalls = path.join(sb.dir, 'gov-calls.log')
    const mockGov = path.join(sb.dir, 'bin/oc-governor')
    writeMockOcGovernor(mockGov, govCalls, 'exit 99')

    // Touch TypeScript + non-auto rollback/manual SQL files (both committed and dirty)
    mkdirSync(path.join(sb.repoDir, 'packages/commercial/src/db/rollbacks'), { recursive: true })
    mkdirSync(path.join(sb.repoDir, 'packages/commercial/src/db/migrations/manual'), {
      recursive: true,
    })
    writeFileSync(
      path.join(sb.repoDir, 'packages/commercial/src/db/rollbacks/0900_down.sql'),
      'DROP TABLE old_tmp;\n',
    )
    writeFileSync(path.join(sb.repoDir, 'src.ts'), 'export const x = 1\n')
    sb.git('add', '.')
    sb.git('commit', '-qm', 'feat: non-migration changes')
    writeFileSync(
      path.join(sb.repoDir, 'packages/commercial/src/db/migrations/manual/0901_manual.sql'),
      'TRUNCATE audit_tmp;\n',
    )

    const res = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, { OC_V5_GOVERNOR_BIN: mockGov }),
    )
    assert.equal(res.status, 0, res.stderr)
    assert.equal(res.stdout, '')
    assert.equal(res.stderr, '')
    assert.equal(existsSync(govCalls), false, 'fast path MUST NOT invoke oc-governor')
  })

  test('GitHub CI / offline sandbox without default governor skips cleanly (exit 0), while enforce/custom governor fails closed (exit 1)', (t) => {
    const sb = createGitSandbox(t)
    const migDir = path.join(sb.repoDir, 'packages/commercial/src/db/migrations')
    mkdirSync(migDir, { recursive: true })
    writeFileSync(path.join(migDir, '0991_drop.sql'), 'ALTER TABLE users DROP COLUMN legacy;\n')
    sb.git('add', '.')
    sb.git('commit', '-qm', 'feat(db): drop legacy column')

    const absentDefaultRoot = path.join(sb.dir, 'uninstalled-harness-gate')

    // 1. Default governor absent (simulating GitHub Actions ubuntu-latest runner) -> logs skip message & exits 0
    const ciSkip = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, {
        OC_V5_DEFAULT_GOVERNOR_ROOT_FOR_TEST: absentDefaultRoot,
      }),
    )
    assert.equal(ciSkip.status, 0, ciSkip.stderr)
    assert.match(
      ciSkip.stdout,
      /\[ddl-audit-premerge\] host harness-gate governor not installed here; skipping host LLM DDL audit \(static check-pg-migration-safety remains active\)/,
    )

    // 2. Explicit OC_V5_PREMERGE_DDL_AUDIT_ENFORCE=1 with missing governor -> fail-closed exit 1
    const enforced = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, {
        OC_V5_DEFAULT_GOVERNOR_ROOT_FOR_TEST: absentDefaultRoot,
        OC_V5_PREMERGE_DDL_AUDIT_ENFORCE: '1',
      }),
    )
    assert.equal(enforced.status, 1)
    assert.match(enforced.stderr, /FAIL-CLOSED.*missing or not executable/)

    // 3. Explicit custom OC_V5_GOVERNOR_BIN pointing to missing binary -> fail-closed exit 1
    const customBinMissing = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, {
        OC_V5_GOVERNOR_BIN: path.join(sb.dir, 'missing-oc-governor'),
      }),
    )
    assert.equal(customBinMissing.status, 1)
    assert.match(customBinMissing.stderr, /FAIL-CLOSED.*missing or not executable/)

    // 4. Explicit custom OC_GOVERNOR_ROOT without bin/oc-governor -> fail-closed exit 1
    const customRootMissing = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, {
        OC_GOVERNOR_ROOT: absentDefaultRoot,
      }),
    )
    assert.equal(customRootMissing.status, 1)
    assert.match(customRootMissing.stderr, /FAIL-CLOSED.*missing or not executable/)
  })

  test('blocks uncommitted dirty non-whitelist migrations/*.sql before premerge-ddl-audit, while allowing uncommitted safe whitelist SQL', (t) => {
    const sb = createGitSandbox(t)
    const govCalls = path.join(sb.dir, 'gov-calls.log')
    const mockGov = path.join(sb.dir, 'bin/oc-governor')
    writeMockOcGovernor(
      mockGov,
      govCalls,
      `if [[ "$sub" == "check-blast-radius" ]]; then
  if [[ "\${MOCK_DIRTY_SAFE:-0}" == "1" ]]; then
    echo '{"ok":true,"classification":"auto_pass"}'
    exit 0
  fi
  echo '{"ok":false,"classification":"human_review_required","code":"DESTRUCTIVE_DDL_LOCKED","semanticReason":"DROP TABLE requires commit-bound voucher"}'
  exit 22
fi
echo '{"ok":true,"status":"approved","voucherId":"bv-unexpected"}'
exit 0`,
    )

    // Untracked migration inside a brand-new untracked directory tree (verifies -uall detection!)
    const migRel = 'packages/commercial/src/db/migrations/0992_dirty_drop.sql'
    const migAbs = path.join(sb.repoDir, migRel)
    mkdirSync(path.dirname(migAbs), { recursive: true })
    writeFileSync(migAbs, 'DROP TABLE obsolete_sessions;\n')

    const blocked = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, { OC_V5_GOVERNOR_BIN: mockGov }),
    )
    assert.equal(blocked.status, 1)
    assert.match(
      blocked.stderr,
      /检测到未提交的非白名单 migrations\/\*\.sql 变更，请先 git commit 固化迁移提交后再执行合前 DDL 自动审计/,
    )
    assert.match(blocked.stderr, /0992_dirty_drop\.sql/)
    const callsAfterBlocked = readFileSync(govCalls, 'utf8').trim().split('\n')
    assert.equal(callsAfterBlocked.length, 1)
    assert.match(callsAfterBlocked[0]!, /^check-blast-radius /)

    // When dirty SQL is purely in the safe additive whitelist (exit 0) and no committed non-whitelist SQL exists -> passes!
    const safeDirty = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, { OC_V5_GOVERNOR_BIN: mockGov, MOCK_DIRTY_SAFE: '1' }),
    )
    assert.equal(safeDirty.status, 0, safeDirty.stderr)
    assert.match(safeDirty.stdout, /auto_pass \(uncommitted safe additive migrations/)
  })

  test('passes on auto_pass, voucher_reused, and approved; formats structured blockers and round info on rejected, cap_reached, and exit 21', (t) => {
    const sb = createGitSandbox(t, 'feat/ocv5-1193-ddl-branch')
    const migRel = 'packages/commercial/src/db/migrations/0993_alter.sql'
    const migAbs = path.join(sb.repoDir, migRel)
    mkdirSync(path.dirname(migAbs), { recursive: true })
    writeFileSync(migAbs, 'ALTER TABLE accounts DROP COLUMN old_tier;\n')
    sb.git('add', '.')
    sb.git('commit', '-qm', 'feat(db): retire old_tier column')
    const headSha = sb.git('rev-parse', 'HEAD')

    const govCalls = path.join(sb.dir, 'gov-calls.log')
    const mockGov = path.join(sb.dir, 'bin/oc-governor')
    writeMockOcGovernor(
      mockGov,
      govCalls,
      `if [[ "$sub" != "premerge-ddl-audit" ]]; then
  echo "unexpected subcommand: $sub" >&2
  exit 2
fi
case "\${MOCK_PREMERGE_MODE:-auto_pass}" in
  auto_pass)
    echo '{"ok":true,"status":"auto_pass","branch":"feat/ocv5-1193-ddl-branch","targetBranch":"feat/v5-aurora-rewrite","sha":"'"$1"'","ddlFiles":[]}'
    exit 0
    ;;
  voucher_reused)
    echo '{"ok":true,"status":"voucher_reused","voucherId":"bv-1122334455667788","voucherAutoDiscovered":true,"ddlFiles":["packages/commercial/src/db/migrations/0993_alter.sql"]}'
    exit 0
    ;;
  approved)
    echo '{"ok":true,"status":"approved","approvalId":"gov-ddl-123456","voucherId":"bv-9988776655443322","auditRound":2,"maxAuditRounds":2,"convergenceId":"conv-abcdef0123456789","model":"gpt-6.2-astra","summary":"All round-1 blockers resolved safely"}'
    exit 0
    ;;
  rejected)
    echo '{"ok":false,"status":"rejected","code":"DESTRUCTIVE_DDL_LOCKED","auditRound":1,"maxAuditRounds":2,"convergenceId":"conv-1111222233334444","summary":"Column old_tier is still referenced by active queries","reason":"Dropping old_tier breaks rolling readers","blockers":[{"id":"B1","file":"packages/commercial/src/db/migrations/0993_alter.sql","issue":"DROP COLUMN old_tier while billing reader still selects it","fix":"Remove SELECT old_tier in a prior Expand release first"},{"id":"B2","file":"packages/commercial/src/db/migrations/0993_alter.sql","issue":"Missing rollback note for archive data","fix":"Document archive table verification before drop"}],"ddlFiles":["packages/commercial/src/db/migrations/0993_alter.sql"]}'
    exit 1
    ;;
  cap_reached)
    echo '{"ok":false,"status":"cap_reached","code":"DDL_AUDIT_CONVERGENCE_CAP_REACHED","auditRound":2,"maxAuditRounds":2,"convergenceId":"conv-1111222233334444","summary":"DDL 自动审计已达 1+1（2 轮）收敛上限仍未闭环，已触发防拉锯熔断拦截","reason":"B1 remains unresolved after round 2","blockers":[{"id":"B1","file":"packages/commercial/src/db/migrations/0993_alter.sql","issue":"DROP COLUMN old_tier still present","fix":"Use Expand-Contract two-step migration"}]}'
    exit 1
    ;;
  hard_lock)
    echo '{"ok":false,"status":"blocked","code":"COMMERCIAL_BRANCH_HARD_LOCK","message":"Production host hard-locked"}'
    exit 21
    ;;
esac`,
    )

    const runMode = (mode: string, extraArgs: string[] = []) =>
      runPremergeCli(
        ['--root', sb.repoDir, '--base', sb.baseSha, ...extraArgs],
        makeCleanEnv(sb.dir, {
          OC_V5_GOVERNOR_BIN: mockGov,
          MOCK_PREMERGE_MODE: mode,
        }),
      )

    // 1. auto_pass
    const rAuto = runMode('auto_pass', ['--ticket', 'OCV5-1193', '--convergence-key', 'conv-key-9'])
    assert.equal(rAuto.status, 0, rAuto.stderr)
    assert.match(rAuto.stdout, /✓ \[ddl-audit-premerge\] auto_pass/)
    const firstCall = readFileSync(govCalls, 'utf8').trim().split('\n')[0]!
    assert.match(firstCall, /premerge-ddl-audit/)
    assert.match(firstCall, /--branch feat\/ocv5-1193-ddl-branch/)
    assert.match(firstCall, /--target-branch feat\/v5-aurora-rewrite/)
    assert.match(firstCall, new RegExp(`--sha ${headSha}`))
    assert.match(firstCall, new RegExp(`--base-ref ${sb.baseSha}`))
    assert.match(firstCall, /--ticket OCV5-1193/)
    assert.match(firstCall, /--convergence-key conv-key-9/)

    // 2. voucher_reused
    const rReuse = runMode('voucher_reused')
    assert.equal(rReuse.status, 0, rReuse.stderr)
    assert.match(rReuse.stdout, /voucher_reused.*bv-1122334455667788/)

    // 3. approved
    const rApproved = runMode('approved')
    assert.equal(rApproved.status, 0, rApproved.stderr)
    assert.match(rApproved.stdout, /approved.*voucher=bv-9988776655443322.*round=2\/2.*convergence=conv-abcdef0123456789/)

    // 4. rejected (Round 1 structured blockers)
    const rRej = runMode('rejected')
    assert.equal(rRej.status, 1)
    assert.match(rRej.stderr, /Pre-merge DDL automatic audit BLOCKED \(status=rejected, code=DESTRUCTIVE_DDL_LOCKED/)
    assert.match(rRej.stderr, /Audit Round\s*: 1\/2/)
    assert.match(rRej.stderr, /Convergence ID: conv-1111222233334444/)
    assert.match(rRej.stderr, /Summary\s*: Column old_tier is still referenced/)
    assert.match(rRej.stderr, /Reason\s*: Dropping old_tier breaks rolling readers/)
    assert.match(
      rRej.stderr,
      /\[B1\] packages\/commercial\/src\/db\/migrations\/0993_alter\.sql: DROP COLUMN old_tier while billing reader still selects it -> 修复要求: Remove SELECT old_tier in a prior Expand release first/,
    )
    assert.match(rRej.stderr, /\[B2\] packages\/commercial\/src\/db\/migrations\/0993_alter\.sql:/)

    // 5. cap_reached (1+1 hard ceiling)
    const rCap = runMode('cap_reached')
    assert.equal(rCap.status, 1)
    assert.match(rCap.stderr, /code=DDL_AUDIT_CONVERGENCE_CAP_REACHED/)
    assert.match(rCap.stderr, /Audit Round\s*: 2\/2/)
    assert.match(rCap.stderr, /\[B1\].*-> 修复要求:/)

    // 6. exit 21 preserved on COMMERCIAL_BRANCH_HARD_LOCK
    const rLock = runMode('hard_lock')
    assert.equal(rLock.status, 21)
    assert.match(rLock.stderr, /code=COMMERCIAL_BRANCH_HARD_LOCK/)
  })
})

describe('scripts/harness-gate/gh-pr-merge-guard.sh host physical wrapper', () => {
  function setupGhGuardFixture(t: { after: (fn: () => void) => void }) {
    const dir = mkdtempSync(path.join(tmpdir(), 'oc-gh-merge-guard-test-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const env = makeCleanEnv(dir)
    const originDir = path.join(dir, 'origin.git')
    const authorDir = path.join(dir, 'author-wt')
    const dogfoodRepoDir = path.join(dir, 'openclaude-v5-selfhost')
    const govRoot = path.join(dir, 'harness-gate')
    const binDir = path.join(dir, 'bin')
    mkdirSync(path.join(govRoot, 'control'), { recursive: true })
    mkdirSync(binDir, { recursive: true })

    execFileSync('git', ['init', '-q', '--bare', originDir], { env })
    execFileSync('git', ['init', '-q', '-b', 'feat/v5-aurora-rewrite', authorDir], { env })
    const gitAuthor = (...args: string[]) =>
      execFileSync('git', ['-C', authorDir, ...args], { env, encoding: 'utf8' }).trim()
    gitAuthor('config', 'user.name', 'pr-author')
    gitAuthor('config', 'user.email', 'pr-author@example.invalid')
    gitAuthor('remote', 'add', 'origin', originDir)
    writeFileSync(path.join(authorDir, 'README.md'), 'trunk v1\n')
    gitAuthor('add', 'README.md')
    gitAuthor('commit', '-qm', 'chore: initial trunk')
    const trunkSha = gitAuthor('rev-parse', 'HEAD')
    gitAuthor('push', '-q', 'origin', 'feat/v5-aurora-rewrite')

    // Clone dogfood host checkout on trunk
    execFileSync('git', ['clone', '-q', '-b', 'feat/v5-aurora-rewrite', originDir, dogfoodRepoDir], {
      env,
    })

    // Create a PR branch with an auto-executed SQL migration pushed to origin
    gitAuthor('checkout', '-q', '-b', 'feat/ocv5-1193-sql-pr')
    const sqlRel = 'packages/commercial/src/db/migrations/0995_drop_old_idx.sql'
    mkdirSync(path.join(authorDir, path.dirname(sqlRel)), { recursive: true })
    writeFileSync(path.join(authorDir, sqlRel), 'DROP TABLE legacy_temp_events;\n')
    gitAuthor('add', '.')
    gitAuthor('commit', '-qm', 'feat(db): drop legacy_temp_events')
    const prHeadSha = gitAuthor('rev-parse', 'HEAD')
    gitAuthor('push', '-q', 'origin', 'feat/ocv5-1193-sql-pr')

    // Activate single-trunk-dogfood.json for current hostname
    const hostNow = os.hostname()
    writeFileSync(
      path.join(govRoot, 'control/single-trunk-dogfood.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          enabled: true,
          host: hostNow,
          trunkBranch: 'feat/v5-aurora-rewrite',
        },
        null,
        2,
      )}\n`,
    )

    const ghLog = path.join(dir, 'real-gh.log')
    const prJsonFile = path.join(dir, 'pr-view.json')
    const fakeRealGh = path.join(binDir, 'real-gh')
    writeFileSync(
      fakeRealGh,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> ${JSON.stringify(ghLog)}
if [[ "\${1:-}" == "pr" && "\${2:-}" == "view" && "$*" == *"number,baseRefName,headRefName,headRefOid,files"* ]]; then
  if [[ "\${MOCK_GH_VIEW_FAIL:-0}" == "1" ]]; then
    echo "GraphQL: Could not resolve to a PullRequest" >&2
    exit 1
  fi
  cat ${JSON.stringify(prJsonFile)}
  exit 0
fi
printf 'REAL_GH_EXECUTED:%s\\n' "$*"
exit 0
`,
    )
    chmodSync(fakeRealGh, 0o755)

    const govLog = path.join(dir, 'gov.log')
    const mockGov = path.join(govRoot, 'bin/oc-governor')
    writeMockOcGovernor(
      mockGov,
      govLog,
      `if [[ "$sub" == "premerge-ddl-audit" ]]; then
  if [[ "\${MOCK_GOV_APPROVE:-0}" == "1" ]]; then
    echo '{"ok":true,"status":"voucher_reused","voucherId":"bv-premerge-ok"}'
    exit 0
  fi
  echo '{"ok":false,"status":"rejected","code":"DESTRUCTIVE_DDL_LOCKED","auditRound":1,"maxAuditRounds":2,"convergenceId":"conv-ghguard00000001","summary":"Unapproved DROP TABLE in PR","reason":"Use Expand-Contract deprecation","blockers":[{"id":"B1","file":"packages/commercial/src/db/migrations/0995_drop_old_idx.sql","issue":"DROP TABLE legacy_temp_events","fix":"Drain readers first"}]}'
  exit 1
fi
exit 2`,
    )

    const runGuard = (args: readonly string[], extraEnv: Record<string, string | undefined> = {}) =>
      spawnSync('bash', [GH_GUARD_SCRIPT, ...args], {
        cwd: dir,
        env: makeCleanEnv(dir, {
          OC_REAL_GH_BIN: fakeRealGh,
          OC_GOVERNOR_ROOT: govRoot,
          OC_V5_GOVERNOR_BIN: mockGov,
          OC_DOGFOOD_REPO_ROOT: dogfoodRepoDir,
          ...extraEnv,
        }),
        encoding: 'utf8',
        timeout: 20_000,
      })

    const readLines = (p: string) =>
      existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean) : []

    return {
      dir,
      govRoot,
      dogfoodRepoDir,
      trunkSha,
      prHeadSha,
      sqlRel,
      ghLog,
      govLog,
      prJsonFile,
      fakeRealGh,
      runGuard,
      readLines,
    }
  }

  test('prevents self-recursion and passes non-merge gh commands through with zero pr-view or governor calls', (t) => {
    const f = setupGhGuardFixture(t)

    // 1. Anti-recursion guard via symlink pointing back to gh-pr-merge-guard.sh
    const selfLink = path.join(f.dir, 'bin/gh-loop')
    symlinkSync(GH_GUARD_SCRIPT, selfLink)
    const loopRes = f.runGuard(['pr', 'merge', '42'], { OC_REAL_GH_BIN: selfLink })
    assert.equal(loopRes.status, 1)
    assert.match(loopRes.stderr, /recursive wrapper detected/)

    // 2. Non-`pr merge` commands & `--help` / `--disable-auto` passthrough directly
    for (const cmdArgs of [
      ['pr', 'view', '42', '--json', 'state'],
      ['issue', 'list', '--limit', '5'],
      ['-R', 'dream-star-end/openclaude', 'pr', 'checks', '42'],
      ['pr', 'merge', '42', '--help'],
      ['pr', 'merge', '42', '--disable-auto'],
    ]) {
      const r = f.runGuard(cmdArgs)
      assert.equal(r.status, 0, r.stderr)
      assert.match(r.stdout, /REAL_GH_EXECUTED:/)
    }
    const ghCalls = f.readLines(f.ghLog)
    assert.equal(ghCalls.length, 5)
    assert.equal(f.readLines(f.govLog).length, 0, 'governor must never run on passthrough commands')
  })

  test('passes through on inactive dogfood hosts, fails closed when gh pr view fails, and skips governor for non-SQL or non-trunk PRs', (t) => {
    const f = setupGhGuardFixture(t)

    // 1. Inactive host (hostname mismatch / kl-mirror blacklist) -> passthrough without `pr view`
    writeFileSync(
      path.join(f.govRoot, 'control/single-trunk-dogfood.json'),
      JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        host: 'kl-mirror',
        trunkBranch: 'feat/v5-aurora-rewrite',
      }),
    )
    const prodHostPass = f.runGuard(['pr', 'merge', '77', '--squash'])
    assert.equal(prodHostPass.status, 0, prodHostPass.stderr)
    assert.deepEqual(f.readLines(f.ghLog), ['pr merge 77 --squash'])
    rmSync(f.ghLog, { force: true })

    // Re-enable active dogfood host config
    writeFileSync(
      path.join(f.govRoot, 'control/single-trunk-dogfood.json'),
      JSON.stringify({
        schemaVersion: 1,
        enabled: true,
        host: os.hostname(),
        trunkBranch: 'feat/v5-aurora-rewrite',
      }),
    )

    // 2. `gh pr view` failure MUST fail closed (never blind-merge!)
    const viewFail = f.runGuard(['pr', 'merge', '77', '--squash'], { MOCK_GH_VIEW_FAIL: '1' })
    assert.notEqual(viewFail.status, 0)
    assert.match(viewFail.stderr, /FAIL-CLOSED: unable to query PR metadata/)
    assert.equal(
      f.readLines(f.ghLog).some((l) => l.startsWith('pr merge')),
      false,
      'must NEVER execute gh pr merge when gh pr view fails',
    )
    rmSync(f.ghLog, { force: true })

    // 3. Non-SQL PR targeting trunk -> passthrough after `pr view` without calling governor
    writeFileSync(
      f.prJsonFile,
      JSON.stringify({
        number: 78,
        baseRefName: 'feat/v5-aurora-rewrite',
        headRefName: 'feat/ui-polish',
        headRefOid: f.prHeadSha,
        files: [
          { path: 'packages/web-react/src/App.tsx' },
          { path: 'packages/commercial/src/db/rollbacks/0995_down.sql' },
        ],
      }),
    )
    const nonSqlRes = f.runGuard(['-R', 'dream-star-end/openclaude', 'pr', 'merge', '78', '--squash'])
    assert.equal(nonSqlRes.status, 0, nonSqlRes.stderr)
    assert.match(nonSqlRes.stdout, /REAL_GH_EXECUTED:-R dream-star-end\/openclaude pr merge 78 --squash/)
    assert.equal(f.readLines(f.govLog).length, 0)
    rmSync(f.ghLog, { force: true })

    // 4. SQL PR targeting a non-trunk feature branch -> passthrough without calling governor
    writeFileSync(
      f.prJsonFile,
      JSON.stringify({
        number: 79,
        baseRefName: 'feat/experimental-branch',
        headRefName: 'feat/ocv5-1193-sql-pr',
        headRefOid: f.prHeadSha,
        files: [{ path: f.sqlRel }],
      }),
    )
    const nonTrunkRes = f.runGuard(['pr', 'merge', '79', '--merge'])
    assert.equal(nonTrunkRes.status, 0, nonTrunkRes.stderr)
    assert.match(nonTrunkRes.stdout, /REAL_GH_EXECUTED:pr merge 79 --merge/)
    assert.equal(f.readLines(f.govLog).length, 0)
  })

  test('intercepts SQL PR merging into trunk: blocks unapproved DDL with structured blockers and allows merge once pre-merge DDL audit passes without mutating local checkout', (t) => {
    const f = setupGhGuardFixture(t)
    writeFileSync(
      f.prJsonFile,
      JSON.stringify({
        number: 1193,
        baseRefName: 'feat/v5-aurora-rewrite',
        headRefName: 'feat/ocv5-1193-sql-pr',
        headRefOid: f.prHeadSha,
        files: [{ path: f.sqlRel }],
      }),
    )

    const dogfoodHeadBefore = execFileSync(
      'git',
      ['-C', f.dogfoodRepoDir, 'rev-parse', 'HEAD'],
      { encoding: 'utf8' },
    ).trim()

    // 1. Unapproved destructive SQL PR -> hard-blocked BEFORE `gh pr merge`!
    const blocked = f.runGuard([
      'pr',
      'merge',
      '1193',
      '-R',
      'dream-star-end/openclaude',
      '--squash',
      '--delete-branch',
    ])
    assert.equal(blocked.status, 1)
    assert.match(blocked.stderr, /BLOCKED merging PR #1193/)
    assert.match(blocked.stderr, /Audit Round\s*: 1\/2/)
    assert.match(blocked.stderr, /Convergence ID: conv-ghguard00000001/)
    assert.match(blocked.stderr, /\[B1\].*0995_drop_old_idx\.sql.*-> 修复要求: Drain readers first/)
    assert.equal(
      f.readLines(f.ghLog).some((l) => l.includes('pr merge')),
      false,
      'REAL_GH pr merge MUST NOT execute when premerge-ddl-audit rejects',
    )

    // Verify governor received exact fetched headRefOid and origin/feat/v5-aurora-rewrite base_sha
    const govCalls = f.readLines(f.govLog)
    assert.equal(govCalls.length, 1)
    assert.match(
      govCalls[0]!,
      new RegExp(
        `^premerge-ddl-audit --branch feat/ocv5-1193-sql-pr --target-branch feat/v5-aurora-rewrite --sha ${f.prHeadSha} --base-ref ${f.trunkSha} --repo-root ${f.dogfoodRepoDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
      ),
    )

    // 2. Approved / voucher_reused SQL PR -> prints verification banner & executes REAL_GH pr merge!
    const allowed = f.runGuard(
      ['pr', 'merge', '1193', '-R', 'dream-star-end/openclaude', '--squash', '--delete-branch'],
      { MOCK_GOV_APPROVE: '1' },
    )
    assert.equal(allowed.status, 0, allowed.stderr)
    assert.match(allowed.stderr, /✓ \[gh-pr-merge-guard\] PR #1193 DDL pre-merge audit verified/)
    assert.match(
      allowed.stdout,
      /REAL_GH_EXECUTED:pr merge 1193 -R dream-star-end\/openclaude --squash --delete-branch/,
    )

    // Verify read-only fetch did NOT mutate dogfood checkout HEAD or working tree
    const dogfoodHeadAfter = execFileSync(
      'git',
      ['-C', f.dogfoodRepoDir, 'rev-parse', 'HEAD'],
      { encoding: 'utf8' },
    ).trim()
    const dogfoodStatusAfter = execFileSync(
      'git',
      ['-C', f.dogfoodRepoDir, 'status', '--porcelain'],
      { encoding: 'utf8' },
    ).trim()
    assert.equal(dogfoodHeadAfter, dogfoodHeadBefore)
    assert.equal(dogfoodStatusAfter, '')

    // 3. Combined short flag `-sb "--help"` MUST NOT bypass the merge guard via `--help` value smuggling
    const smuggleBlocked = f.runGuard(['pr', 'merge', '1193', '-sb', '--help'])
    assert.equal(smuggleBlocked.status, 1)
    assert.match(smuggleBlocked.stderr, /BLOCKED merging PR #1193/)

    // 4. Corrupted or symlinked single-trunk-dogfood.json MUST fail closed (never passthrough!)
    writeFileSync(path.join(f.govRoot, 'control/single-trunk-dogfood.json'), '{corrupt json')
    const corruptCfg = f.runGuard(['pr', 'merge', '1193', '--squash'])
    assert.equal(corruptCfg.status, 1)
    assert.match(corruptCfg.stderr, /FAIL-CLOSED: invalid or tampered single-trunk-dogfood\.json/)
  })

  test('end-to-end real control-plane integration: install-host-control-plane + check-ddl-audit-premerge (1+1 round1->round2) + gh-pr-merge-guard + post-merge trunk voucher reuse', (t) => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-premerge-e2e-real-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))

    const govRoot = path.join(tmp, 'harness-gate')
    const ghDest = path.join(tmp, 'usr-local-bin/gh')
    const installScript = path.join(REPO_ROOT, 'scripts/harness-gate/install-host-control-plane.sh')
    const instRes = spawnSync(
      'bash',
      [installScript, '--root', govRoot, '--install-gh-guard', '--gh-wrapper-dest', ghDest],
      {
        encoding: 'utf8',
        env: { ...process.env, OC_INSTALL_SKIP_CHOWN: '1' },
      },
    )
    assert.equal(instRes.status, 0, instRes.stderr)
    assert.equal(existsSync(ghDest), true)
    assert.equal(existsSync(path.join(govRoot, 'bin/gh-pr-merge-guard')), true)
    assert.equal(existsSync(path.join(govRoot, 'control/audit-convergence')), true)

    writeFileSync(
      path.join(govRoot, 'control/single-trunk-dogfood.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          enabled: true,
          host: os.hostname(),
          trunkBranch: 'feat/v5-aurora-rewrite',
        },
        null,
        2,
      )}\n`,
      { mode: 0o644 },
    )

    // Setup bare origin + dogfood checkout + candidate worktree
    const originDir = path.join(tmp, 'origin.git')
    const repoDir = path.join(tmp, 'repo')
    execFileSync('git', ['init', '--bare', '-b', 'feat/v5-aurora-rewrite', originDir], { stdio: 'pipe' })
    mkdirSync(repoDir, { recursive: true })
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repoDir, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'test',
          GIT_AUTHOR_EMAIL: 'test@openclaude.local',
          GIT_COMMITTER_NAME: 'test',
          GIT_COMMITTER_EMAIL: 'test@openclaude.local',
        },
      }).trim()

    git('init', '-b', 'feat/v5-aurora-rewrite')
    git('remote', 'add', 'origin', originDir)
    writeFileSync(path.join(repoDir, 'README.md'), 'trunk\n')
    git('add', 'README.md')
    git('commit', '-m', 'chore: init trunk')
    const trunkBaseSha = git('rev-parse', 'HEAD')
    git('push', '-u', 'origin', 'feat/v5-aurora-rewrite')

    // Candidate feature branch with non-whitelist SQL migration
    git('checkout', '-b', 'feat/ocv5-1193-e2e')
    const migRel = 'packages/commercial/src/db/migrations/202612109900_pay_acl.sql'
    const migAbs = path.join(repoDir, migRel)
    mkdirSync(path.dirname(migAbs), { recursive: true })
    writeFileSync(
      migAbs,
      'CREATE TABLE IF NOT EXISTS site_demo_balances (id text PRIMARY KEY);\nGRANT SELECT, INSERT, UPDATE, DELETE ON site_demo_balances TO openclaude_app;\n',
    )
    git('add', migRel)
    git('commit', '-m', 'feat(db): initial migration with excessive DELETE grant')
    const shaRound1 = git('rev-parse', 'HEAD')

    const auditInvocationsLog = path.join(tmp, 'audit-model-calls.log')
    const promptDumpFile = path.join(tmp, 'last-prompt.txt')
    const auditMockCmd = `
      cat > ${JSON.stringify(promptDumpFile)}
      printf 'call\\n' >> ${JSON.stringify(auditInvocationsLog)}
      count="$(wc -l < ${JSON.stringify(auditInvocationsLog)} | tr -d ' ')"
      if [[ "$count" == "1" ]]; then
        echo '{"verdict":"reject","summary":"禁止授予运行角色资金表 DELETE 权限","reason":"资金表不得授予 DELETE","riskLevel":"high","blockers":[{"id":"B1","file":"packages/commercial/src/db/migrations/202612109900_pay_acl.sql","issue":"授予了 openclaude_app DELETE 权限","fix":"移除 DELETE，仅保留 SELECT, INSERT, UPDATE"}]}'
      else
        echo '{"verdict":"approve","summary":"首审 B1 已闭环且无新增回归","reason":"已移除 DELETE 授权","riskLevel":"low","blockers":[]}'
      fi
    `

    const baseEnv = makeCleanEnv(tmp, {
      OC_GOVERNOR_ROOT: govRoot,
      OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
      OC_GOVERNOR_AUDIT_CMD: auditMockCmd,
    })

    // Step 1: Pre-merge Round 1 rejects and persists B1
    const r1Logs: string[] = []
    const r1Errs: string[] = []
    const r1 = runDdlAuditPremerge(
      parseDdlAuditPremergeArgs(['--root', repoDir, '--base', trunkBaseSha]),
      { env: baseEnv, log: (l) => r1Logs.push(l), error: (l) => r1Errs.push(l) },
    )
    assert.equal(r1.exitCode, 1)
    assert.equal(r1.payload?.auditRound, 1)
    assert.match(r1Errs.join('\n'), /\[B1\].*移除 DELETE/)

    // Step 2: Author fixes B1 in commit 2 on feature branch -> Round 2 approves & mints content-bound voucher
    writeFileSync(
      migAbs,
      'CREATE TABLE IF NOT EXISTS site_demo_balances (id text PRIMARY KEY);\nGRANT SELECT, INSERT, UPDATE ON site_demo_balances TO openclaude_app;\n',
    )
    git('add', migRel)
    git('commit', '-m', 'fix(db): drop DELETE grant per round-1 B1')
    const shaRound2 = git('rev-parse', 'HEAD')
    git('push', '-u', 'origin', 'feat/ocv5-1193-e2e')

    const r2Logs: string[] = []
    const r2Errs: string[] = []
    const r2 = runDdlAuditPremerge(
      parseDdlAuditPremergeArgs(['--root', repoDir, '--base', trunkBaseSha]),
      { env: baseEnv, log: (l) => r2Logs.push(l), error: (l) => r2Errs.push(l) },
    )
    assert.equal(r2.exitCode, 0, r2Errs.join('\n'))
    assert.equal(r2.payload?.auditRound, 2)
    assert.match(r2.payload?.voucherId ?? '', /^bv-/)
    const r2Prompt = readFileSync(promptDumpFile, 'utf8')
    assert.match(r2Prompt, /1\+1 收敛复核护栏/)
    assert.match(r2Prompt, /Incremental Fix Diff Since Round 1/)

    // Step 3: Installed gh wrapper (`gh pr merge`) reuses the minted voucher with ZERO extra LLM calls!
    const fakeGh = path.join(tmp, 'real-gh')
    const prViewJson = path.join(tmp, 'pr.json')
    writeFileSync(
      prViewJson,
      JSON.stringify({
        number: 1193,
        baseRefName: 'feat/v5-aurora-rewrite',
        headRefName: 'feat/ocv5-1193-e2e',
        headRefOid: shaRound2,
        files: [{ path: migRel }],
      }),
    )
    writeFileSync(
      fakeGh,
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "pr" && "\${2:-}" == "view" ]]; then
  cat ${JSON.stringify(prViewJson)}
  exit 0
fi
printf 'MERGED_OK:%s\\n' "$*"
`,
      { mode: 0o755 },
    )
    chmodSync(fakeGh, 0o755)

    const ghMergeRes = spawnSync(ghDest, ['pr', 'merge', '1193', '--squash'], {
      cwd: repoDir,
      encoding: 'utf8',
      env: {
        ...baseEnv,
        OC_REAL_GH_BIN: fakeGh,
        OC_DOGFOOD_REPO_ROOT: repoDir,
      },
    })
    assert.equal(ghMergeRes.status, 0, ghMergeRes.stderr)
    assert.match(ghMergeRes.stdout, /MERGED_OK:pr merge 1193 --squash/)
    assert.equal(
      readFileSync(auditInvocationsLog, 'utf8').trim().split('\n').length,
      2,
      'gh pr merge MUST reuse pre-merge voucher without a 3rd model call',
    )

    // Step 4: Simulate GitHub squash-merge onto feat/v5-aurora-rewrite (brand-new SHA!) -> post-merge blast-radius check reuses content-bound voucher in 0 LLM calls!
    git('checkout', 'feat/v5-aurora-rewrite')
    git('merge', '--squash', 'feat/ocv5-1193-e2e')
    git('commit', '-m', 'feat(db): site demo balances (#1193)')
    const squashTrunkSha = git('rev-parse', 'HEAD')
    assert.notEqual(squashTrunkSha, shaRound2)

    const postMergeBlast = spawnSync(
      path.join(govRoot, 'bin/oc-governor'),
      [
        'check-blast-radius',
        '--branch',
        'feat/v5-aurora-rewrite',
        '--repo-root',
        repoDir,
        '--sha',
        squashTrunkSha,
        '--base-ref',
        trunkBaseSha,
        '--files',
        migRel,
      ],
      { encoding: 'utf8', env: baseEnv },
    )
    assert.equal(postMergeBlast.status, 0, postMergeBlast.stderr)
    const blastDoc = JSON.parse(postMergeBlast.stdout.trim()) as Record<string, unknown>
    assert.equal(blastDoc.ok, true)
    assert.equal(blastDoc.voucherId, r2.payload?.voucherId)
    assert.equal(blastDoc.voucherAutoDiscovered, true)
    assert.equal(blastDoc.voucherContentMatched, true)
    assert.equal(
      readFileSync(auditInvocationsLog, 'utf8').trim().split('\n').length,
      2,
      'post-merge train check MUST reuse pre-merge content-digest voucher without any extra LLM call',
    )
  })
})
