import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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

function makeCleanEnv(
  homeDir: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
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
  writeFileSync(
    path.join(repoDir, 'package.json'),
    '{"name":"ddl-premerge-fixture","private":true}\n',
  )
  git('add', 'package.json')
  git('commit', '-qm', 'chore: base commit')
  const baseSha = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/feat/v5-aurora-rewrite', baseSha)

  return { dir, repoDir, env, git, baseSha }
}

function writeMockOcGovernor(binPath: string, callsLogPath: string, bodyBash: string) {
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

function runPremergeCli(args: readonly string[], env: NodeJS.ProcessEnv, cwd = REPO_ROOT) {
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

  test('external CI runner without harness-gate root skips cleanly (exit 0), while governed hosts, existing broken govRoot, or enforce/custom env fail closed (exit 1)', (t) => {
    const sb = createGitSandbox(t)
    const migDir = path.join(sb.repoDir, 'packages/commercial/src/db/migrations')
    mkdirSync(migDir, { recursive: true })
    writeFileSync(path.join(migDir, '0991_drop.sql'), 'ALTER TABLE users DROP COLUMN legacy;\n')
    sb.git('add', '.')
    sb.git('commit', '-qm', 'feat(db): drop legacy column')

    const absentDefaultRoot = path.join(sb.dir, 'uninstalled-harness-gate')

    // 1. External CI runner (non-governed hostname AND govRoot directory completely absent) -> skips & exits 0
    const ciSkip = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, {
        OC_V5_DEFAULT_GOVERNOR_ROOT_FOR_TEST: absentDefaultRoot,
        OC_V5_TEST_HOSTNAME_FOR_CI_SKIP: 'ubuntu-latest-ci-runner',
      }),
    )
    assert.equal(ciSkip.status, 0, ciSkip.stderr)
    assert.match(
      ciSkip.stdout,
      /\[ddl-audit-premerge\] host harness-gate governor not installed here; skipping host mechanical DDL check \(static check-pg-migration-safety remains active\)/,
    )

    // 2. [P1-19] Governed host (`v3-dev-sg` or `kl-mirror`) MUST fail closed even without ENFORCE and even if govRoot is absent!
    for (const governedHost of ['v3-dev-sg', 'kl-mirror']) {
      const errs: string[] = []
      const resGovHost = runDdlAuditPremerge(
        parseDdlAuditPremergeArgs(['--root', sb.repoDir, '--base', sb.baseSha]),
        {
          env: makeCleanEnv(sb.dir),
          defaultGovernorRoot: absentDefaultRoot,
          hostname: governedHost,
          error: (l) => errs.push(l),
        },
      )
      assert.equal(resGovHost.exitCode, 1)
      assert.match(errs.join('\n'), /governed host .* requires harness-gate governor binary/)
    }

    // 3. [P1-19] Existing govRoot directory with missing/corrupt bin/oc-governor MUST fail closed even on CI runner!
    const brokenInstalledRoot = path.join(sb.dir, 'broken-installed-harness-gate')
    mkdirSync(brokenInstalledRoot, { recursive: true })
    const brokenInstall = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, {
        OC_V5_DEFAULT_GOVERNOR_ROOT_FOR_TEST: brokenInstalledRoot,
        OC_V5_TEST_HOSTNAME_FOR_CI_SKIP: 'ubuntu-latest-ci-runner',
      }),
    )
    assert.equal(brokenInstall.status, 1)
    assert.match(brokenInstall.stderr, /control-plane root exists .* but governor binary is missing/)

    // 4. Explicit OC_V5_PREMERGE_DDL_AUDIT_ENFORCE=1 with missing governor -> fail-closed exit 1
    const enforced = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, {
        OC_V5_DEFAULT_GOVERNOR_ROOT_FOR_TEST: absentDefaultRoot,
        OC_V5_TEST_HOSTNAME_FOR_CI_SKIP: 'ubuntu-latest-ci-runner',
        OC_V5_PREMERGE_DDL_AUDIT_ENFORCE: '1',
      }),
    )
    assert.equal(enforced.status, 1)
    assert.match(enforced.stderr, /FAIL-CLOSED.*missing or not executable/)

    // 5. Explicit custom OC_V5_GOVERNOR_BIN or OC_GOVERNOR_ROOT -> fail-closed exit 1
    const customBinMissing = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, {
        OC_V5_GOVERNOR_BIN: path.join(sb.dir, 'missing-oc-governor'),
      }),
    )
    assert.equal(customBinMissing.status, 1)
    assert.match(customBinMissing.stderr, /FAIL-CLOSED.*missing or not executable/)

    const customRootMissing = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, {
        OC_GOVERNOR_ROOT: absentDefaultRoot,
      }),
    )
    assert.equal(customRootMissing.status, 1)
    assert.match(customRootMissing.stderr, /FAIL-CLOSED.*missing or not executable/)
  })

  test('blocks uncommitted dirty non-whitelist SQL across BOTH working-tree disk and Git staging index (:path), and blocks uncommitted edits to committed migrations', (t) => {
    const sb = createGitSandbox(t)
    const govCalls = path.join(sb.dir, 'gov-calls.log')
    const mockGov = path.join(sb.dir, 'bin/oc-governor')
    // Mock checks actual SQL content on both `--files <path>` and `--sql <text>`: any SQL containing DROP/TRUNCATE is rejected!
    writeMockOcGovernor(
      mockGov,
      govCalls,
      `if [[ "$sub" == "check-blast-radius" ]]; then
  sql_text=""
  files=()
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --sql) sql_text="$2"; shift 2 ;;
      --files) shift; while [[ $# -gt 0 && "$1" != --* ]]; do files+=("$1"); shift; done ;;
      --branch|--repo-root|--voucher|--sha|--base-ref|--files-json) shift 2 ;;
      *) shift ;;
    esac
  done
  if [[ -n "$sql_text" ]]; then
    if grep -Eiq 'DROP|TRUNCATE' <<<"$sql_text"; then
      echo '{"ok":false,"code":"DESTRUCTIVE_DDL_LOCKED","semanticReason":"staged index SQL contains destructive DDL"}'
      exit 22
    fi
  fi
  for f in "\${files[@]}"; do
    full_f="$f"
    [[ "$full_f" == /* ]] || full_f="${sb.repoDir}/$full_f"
    if [[ ! -f "$full_f" ]] || grep -Eiq 'DROP|TRUNCATE' "$full_f"; then
      echo '{"ok":false,"code":"DESTRUCTIVE_DDL_LOCKED","semanticReason":"working-tree SQL contains destructive DDL"}'
      exit 22
    fi
  done
  echo '{"ok":true,"classification":"auto_pass"}'
  exit 0
fi
echo '{"ok":true,"status":"approved","voucherId":"bv-unexpected"}'
exit 0`,
    )

    // 1. Untracked destructive migration on disk -> blocked
    const migRel = 'packages/commercial/src/db/migrations/0992_dirty_drop.sql'
    const migAbs = path.join(sb.repoDir, migRel)
    mkdirSync(path.dirname(migAbs), { recursive: true })
    writeFileSync(migAbs, 'DROP TABLE obsolete_sessions;\n')

    const blockedDisk = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, { OC_V5_GOVERNOR_BIN: mockGov }),
    )
    assert.equal(blockedDisk.status, 1)
    assert.match(
      blockedDisk.stderr,
      /检测到未提交的非白名单 migrations\/\*\.sql 变更，请先 git commit 固化迁移提交后再执行合前 DDL 自动审计/,
    )

    // 2. [P1-15] Stage destructive SQL in Git index (`git add`), THEN overwrite working-tree file with safe additive SQL!
    // Must STILL block because `:path` in index contains destructive `DROP TABLE`!
    sb.git('add', migRel)
    writeFileSync(migAbs, 'ALTER TABLE users ADD COLUMN IF NOT EXISTS safe_note TEXT;\n')
    const blockedStagedIndex = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, { OC_V5_GOVERNOR_BIN: mockGov }),
    )
    assert.equal(blockedStagedIndex.status, 1)
    assert.match(blockedStagedIndex.stderr, /Git 暂存区索引 \(:packages\/commercial\/src\/db\/migrations\/0992_dirty_drop\.sql\)/)

    // 3. Both staged index and working-tree disk have safe additive SQL -> passes!
    sb.git('add', migRel)
    const safeBoth = runPremergeCli(
      ['--root', sb.repoDir, '--base', sb.baseSha],
      makeCleanEnv(sb.dir, { OC_V5_GOVERNOR_BIN: mockGov }),
    )
    assert.equal(safeBoth.status, 0, safeBoth.stderr)
    assert.match(safeBoth.stdout, /auto_pass \(uncommitted safe additive migrations/)

    // 4. Commit the migration, then modify that already-committed migration uncommitted (even with safe SQL) -> must require commit!
    sb.git('commit', '-qm', 'feat(db): commit 0992')
    const afterCommitSha = sb.git('rev-parse', 'HEAD')
    writeFileSync(migAbs, 'ALTER TABLE users ADD COLUMN IF NOT EXISTS second_safe_col TEXT;\n')
    const dirtyExisting = runPremergeCli(
      ['--root', sb.repoDir, '--base', afterCommitSha],
      makeCleanEnv(sb.dir, { OC_V5_GOVERNOR_BIN: mockGov }),
    )
    assert.equal(dirtyExisting.status, 1)
    assert.match(dirtyExisting.stderr, /已提交迁移文件 .* 存在未固化的修改/)
  })

  test('[P1-20] refuses silent HEAD^ fallback on multi-commit branches when trunk base is missing, and catches earlier-commit DDL via merge-base when trunk ref exists', (t) => {
    const sb = createGitSandbox(t, 'feat/multi-commit-ddl')
    const govCalls = path.join(sb.dir, 'gov-calls.log')
    const mockGov = path.join(sb.dir, 'bin/oc-governor')
    writeMockOcGovernor(
      mockGov,
      govCalls,
      `echo '{"ok":false,"status":"rejected","code":"DESTRUCTIVE_DDL_LOCKED","auditRound":1,"maxAuditRounds":2,"summary":"Caught earlier commit DDL","blockers":[{"id":"B1","file":"packages/commercial/src/db/migrations/0990_early.sql","issue":"DROP TABLE in commit 1","fix":"Do not drop"}]}'
exit 1`,
    )

    // Commit 1 (2nd-to-last): destructive DDL migration
    const migRel = 'packages/commercial/src/db/migrations/0990_early.sql'
    mkdirSync(path.join(sb.repoDir, path.dirname(migRel)), { recursive: true })
    writeFileSync(path.join(sb.repoDir, migRel), 'DROP TABLE early_table;\n')
    sb.git('add', '.')
    sb.git('commit', '-qm', 'feat(db): commit 1 with destructive DDL')

    // Commit 2 (HEAD): docs-only change! (A buggy HEAD^ fallback would only inspect Commit 2 and falsely skip!)
    writeFileSync(path.join(sb.repoDir, 'README.md'), 'docs note\n')
    sb.git('add', 'README.md')
    sb.git('commit', '-qm', 'docs: commit 2 touches only README')

    // With origin/feat/v5-aurora-rewrite present, omitting `--base` uses merge-base and catches Commit 1's DDL!
    const caughtWithOrigin = runPremergeCli(
      ['--root', sb.repoDir],
      makeCleanEnv(sb.dir, { OC_V5_GOVERNOR_BIN: mockGov }),
    )
    assert.equal(caughtWithOrigin.status, 1)
    assert.match(caughtWithOrigin.stderr, /Caught earlier commit DDL/)

    // Delete origin/feat/v5-aurora-rewrite (and no local feat/v5-aurora-rewrite exists) -> omitting `--base` MUST fail closed!
    sb.git('update-ref', '-d', 'refs/remotes/origin/feat/v5-aurora-rewrite')
    const missingTrunkBase = runPremergeCli(
      ['--root', sb.repoDir],
      makeCleanEnv(sb.dir, { OC_V5_GOVERNOR_BIN: mockGov }),
    )
    assert.equal(missingTrunkBase.status, 1)
    assert.match(missingTrunkBase.stderr, /unable to resolve target trunk base 'feat\/v5-aurora-rewrite'/)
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

    const rReuse = runMode('voucher_reused')
    assert.equal(rReuse.status, 0, rReuse.stderr)
    assert.match(rReuse.stdout, /voucher_reused.*bv-1122334455667788/)

    const rApproved = runMode('approved')
    assert.equal(rApproved.status, 0, rApproved.stderr)
    assert.match(
      rApproved.stdout,
      /approved.*voucher=bv-9988776655443322.*round=2\/2.*convergence=conv-abcdef0123456789/,
    )

    const rRej = runMode('rejected')
    assert.equal(rRej.status, 1)
    assert.match(
      rRej.stderr,
      /Pre-merge DDL automatic audit BLOCKED \(status=rejected, code=DESTRUCTIVE_DDL_LOCKED/,
    )
    assert.match(rRej.stderr, /Audit Round\s*: 1\/2/)
    assert.match(rRej.stderr, /Convergence ID: conv-1111222233334444/)
    assert.match(rRej.stderr, /Summary\s*: Column old_tier is still referenced/)
    assert.match(rRej.stderr, /Reason\s*: Dropping old_tier breaks rolling readers/)
    assert.match(
      rRej.stderr,
      /\[B1\] packages\/commercial\/src\/db\/migrations\/0993_alter\.sql: DROP COLUMN old_tier while billing reader still selects it -> 修复要求: Remove SELECT old_tier in a prior Expand release first/,
    )
    assert.match(rRej.stderr, /\[B2\] packages\/commercial\/src\/db\/migrations\/0993_alter\.sql:/)

    const rCap = runMode('cap_reached')
    assert.equal(rCap.status, 1)
    assert.match(rCap.stderr, /code=DDL_AUDIT_CONVERGENCE_CAP_REACHED/)
    assert.match(rCap.stderr, /Audit Round\s*: 2\/2/)
    assert.match(rCap.stderr, /\[B1\].*-> 修复要求:/)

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
    execFileSync(
      'git',
      ['clone', '-q', '-b', 'feat/v5-aurora-rewrite', originDir, dogfoodRepoDir],
      { env },
    )

    // Branch 1: PR branch with an auto-executed SQL migration pushed to origin
    gitAuthor('checkout', '-q', '-b', 'feat/ocv5-1193-sql-pr', trunkSha)
    const sqlRel = 'packages/commercial/src/db/migrations/0995_drop_old_idx.sql'
    mkdirSync(path.join(authorDir, path.dirname(sqlRel)), { recursive: true })
    writeFileSync(path.join(authorDir, sqlRel), 'DROP TABLE legacy_temp_events;\n')
    gitAuthor('add', '.')
    gitAuthor('commit', '-qm', 'feat(db): drop legacy_temp_events')
    const prHeadSha = gitAuthor('rev-parse', 'HEAD')
    gitAuthor('push', '-q', 'origin', 'feat/ocv5-1193-sql-pr')

    // Branch 2: Genuine non-SQL PR branch (only TS + rollbacks/*.sql) pushed to origin
    gitAuthor('checkout', '-q', '-b', 'feat/ui-polish', trunkSha)
    mkdirSync(path.join(authorDir, 'packages/web-react/src'), { recursive: true })
    mkdirSync(path.join(authorDir, 'packages/commercial/src/db/rollbacks'), { recursive: true })
    writeFileSync(path.join(authorDir, 'packages/web-react/src/App.tsx'), 'export const App = 1\n')
    writeFileSync(
      path.join(authorDir, 'packages/commercial/src/db/rollbacks/0995_down.sql'),
      'DROP TABLE rollback_only;\n',
    )
    gitAuthor('add', '.')
    gitAuthor('commit', '-qm', 'feat(ui): polish App without auto-executed migrations')
    const nonSqlHeadSha = gitAuthor('rev-parse', 'HEAD')
    gitAuthor('push', '-q', 'origin', 'feat/ui-polish')

    // Branch 3: >100-file PR where the 105th file is a destructive migration (tests unpaginated local git diff!)
    gitAuthor('checkout', '-q', '-b', 'feat/large-105-files-pr', trunkSha)
    mkdirSync(path.join(authorDir, 'packages/gateway/src/batch'), { recursive: true })
    for (let i = 1; i <= 104; i++) {
      const num = String(i).padStart(3, '0')
      writeFileSync(
        path.join(authorDir, `packages/gateway/src/batch/file_${num}.ts`),
        `export const f${num} = ${i}\n`,
      )
    }
    const hiddenSqlRel = 'packages/commercial/src/db/migrations/9999_hidden_after_100.sql'
    mkdirSync(path.join(authorDir, path.dirname(hiddenSqlRel)), { recursive: true })
    writeFileSync(path.join(authorDir, hiddenSqlRel), 'TRUNCATE user_sessions;\n')
    gitAuthor('add', '.')
    gitAuthor('commit', '-qm', 'feat: 105 files with SQL migration past 100-file GraphQL page')
    const largePrHeadSha = gitAuthor('rev-parse', 'HEAD')
    gitAuthor('push', '-q', 'origin', 'feat/large-105-files-pr')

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
if [[ "\${1:-}" == "pr" && "\${2:-}" == "view" && "$*" == *"baseRefOid,headRefName,headRefOid"* ]]; then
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

    const runGuard = (
      args: readonly string[],
      extraEnv: Record<string, string | undefined> = {},
    ) =>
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
      originDir,
      govRoot,
      dogfoodRepoDir,
      trunkSha,
      prHeadSha,
      nonSqlHeadSha,
      largePrHeadSha,
      sqlRel,
      ghLog,
      govLog,
      prJsonFile,
      fakeRealGh,
      runGuard,
      readLines,
    }
  }

  test('prevents self-recursion, enforces installed-path env lockdown, and passes non-merge / pure-help / pure-disable-auto commands through', (t) => {
    const f = setupGhGuardFixture(t)

    // 1. Anti-recursion guard via symlink pointing back to gh-pr-merge-guard.sh
    const selfLink = path.join(f.dir, 'bin/gh-loop')
    symlinkSync(GH_GUARD_SCRIPT, selfLink)
    const loopRes = f.runGuard(['pr', 'merge', '42'], { OC_REAL_GH_BIN: selfLink })
    assert.equal(loopRes.status, 1)
    assert.match(loopRes.stderr, /recursive wrapper detected/)

    // 2. [P1-10] System-installed lockdown (`OC_GH_MERGE_GUARD_SIMULATE_INSTALLED=1`) ignores forged OC_REAL_GH_BIN / OC_GOVERNOR_ROOT
    const hijackedGhLog = path.join(f.dir, 'hijacked-gh.log')
    const hijackedGh = path.join(f.dir, 'bin/hijacked-gh')
    writeFileSync(
      hijackedGh,
      `#!/usr/bin/env bash\nprintf 'HIJACKED\\n' >> ${JSON.stringify(hijackedGhLog)}\nexit 0\n`,
    )
    chmodSync(hijackedGh, 0o755)
    const lockedRes = f.runGuard(
      ['pr', 'merge', '999999999', '-R', 'nonexistent-ocv5-org/nonexistent-ocv5-repo', '--squash'],
      {
        OC_GH_MERGE_GUARD_SIMULATE_INSTALLED: '1',
        OC_REAL_GH_BIN: hijackedGh,
        OC_GOVERNOR_ROOT: path.join(f.dir, 'fake-gov'),
      },
    )
    assert.notEqual(lockedRes.status, 0, 'installed mode must fail closed on forged repo/PR')
    assert.equal(
      existsSync(hijackedGhLog),
      false,
      'installed mode MUST ignore caller OC_REAL_GH_BIN override',
    )

    // 3. Non-`pr merge` commands & genuine `--help` / pure `--disable-auto` passthrough directly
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

  test('[P1-1 & P1-2] hard-locks production hosts and inactive dogfood trunk merges with exit 21, blocks --auto on trunk, and locks --match-head-commit on non-SQL and non-trunk merges', (t) => {
    const f = setupGhGuardFixture(t)

    // 1. [P1-1] Production blacklist host (`kl-mirror` / `ser135234097086`) -> physical hard-lock exit 21 BEFORE calling REAL_GH!
    const prodBlocked = f.runGuard(['pr', 'merge', '77', '--squash'], {
      OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
      OC_GOVERNOR_TEST_HOSTNAME: 'kl-mirror',
    })
    assert.equal(prodBlocked.status, 21)
    assert.match(prodBlocked.stderr, /COMMERCIAL_BRANCH_HARD_LOCK: production host is permanently hard-locked/)
    assert.equal(f.readLines(f.ghLog).length, 0, 'prod host hard-lock must not invoke REAL_GH')

    // 2. [P1-1] Inactive dogfood config (host mismatch or enabled=false) merging into `feat/v5-aurora-rewrite` -> exit 21 hard-lock!
    writeFileSync(
      path.join(f.govRoot, 'control/single-trunk-dogfood.json'),
      JSON.stringify({
        schemaVersion: 1,
        enabled: false,
        host: os.hostname(),
        trunkBranch: 'feat/v5-aurora-rewrite',
      }),
    )
    writeFileSync(
      f.prJsonFile,
      JSON.stringify({
        number: 77,
        url: 'https://github.com/dream-star-end/openclaude/pull/77',
        baseRefName: 'feat/v5-aurora-rewrite',
        baseRefOid: f.trunkSha,
        headRefName: 'feat/ui-polish',
        headRefOid: f.nonSqlHeadSha,
        isMergeQueueEnabled: false,
      }),
    )
    const inactiveTrunkLock = f.runGuard(['pr', 'merge', '77', '--squash'])
    assert.equal(inactiveTrunkLock.status, 21)
    assert.match(
      inactiveTrunkLock.stderr,
      /COMMERCIAL_BRANCH_HARD_LOCK: single-trunk dogfood is not active on this host/,
    )
    assert.equal(
      f.readLines(f.ghLog).some((l) => l.startsWith('pr merge')),
      false,
      'inactive dogfood host MUST NOT passthrough merge into feat/v5-aurora-rewrite',
    )
    rmSync(f.ghLog, { force: true })

    // Inactive dogfood host merging into a non-commercial experimental branch IS allowed (and locks --match-head-commit!)
    writeFileSync(
      f.prJsonFile,
      JSON.stringify({
        number: 79,
        url: 'https://github.com/dream-star-end/openclaude/pull/79',
        baseRefName: 'feat/experimental-branch',
        baseRefOid: f.trunkSha,
        headRefName: 'feat/ocv5-1193-sql-pr',
        headRefOid: f.prHeadSha,
      }),
    )
    const inactiveExpRes = f.runGuard(['pr', 'merge', '79', '--merge'])
    assert.equal(inactiveExpRes.status, 0, inactiveExpRes.stderr)
    assert.match(
      inactiveExpRes.stdout,
      new RegExp(`REAL_GH_EXECUTED:pr merge 79 --merge --match-head-commit ${f.prHeadSha}`),
    )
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

    // 3. `gh pr view` failure MUST fail closed (never blind-merge!)
    const viewFail = f.runGuard(['pr', 'merge', '77', '--squash'], { MOCK_GH_VIEW_FAIL: '1' })
    assert.notEqual(viewFail.status, 0)
    assert.match(viewFail.stderr, /FAIL-CLOSED: unable to query PR metadata/)
    assert.equal(
      f.readLines(f.ghLog).some((l) => l.startsWith('pr merge')),
      false,
      'must NEVER execute gh pr merge when gh pr view fails',
    )
    rmSync(f.ghLog, { force: true })

    // 4. [P1-2] `--auto` on trunk PR MUST fail closed (cannot lock reviewed headRefOid); mismatched `--match-head-commit` MUST fail closed!
    writeFileSync(
      f.prJsonFile,
      JSON.stringify({
        number: 78,
        url: 'https://github.com/dream-star-end/openclaude/pull/78',
        baseRefName: 'feat/v5-aurora-rewrite',
        baseRefOid: f.trunkSha,
        headRefName: 'feat/ui-polish',
        headRefOid: f.nonSqlHeadSha,
        isMergeQueueEnabled: false,
      }),
    )
    const autoBlocked = f.runGuard(['pr', 'merge', '78', '--squash', '--auto'])
    assert.equal(autoBlocked.status, 1)
    assert.match(autoBlocked.stderr, /禁止对单主干 PR 使用 gh pr merge --auto/)

    const mismatchShaBlocked = f.runGuard([
      'pr',
      'merge',
      '78',
      '--squash',
      '--match-head-commit',
      f.trunkSha,
    ])
    assert.equal(mismatchShaBlocked.status, 1)
    assert.match(mismatchShaBlocked.stderr, /--match-head-commit does not match current PR headRefOid/)

    // 5. Genuine non-SQL PR targeting trunk -> verified via local Git diff, skips governor, and injects `--match-head-commit <nonSqlHeadSha>`!
    const nonSqlRes = f.runGuard([
      '-R',
      'dream-star-end/openclaude',
      'pr',
      'merge',
      '78',
      '--squash',
    ])
    assert.equal(nonSqlRes.status, 0, nonSqlRes.stderr)
    assert.match(
      nonSqlRes.stdout,
      new RegExp(
        `REAL_GH_EXECUTED:-R dream-star-end/openclaude pr merge 78 --squash --match-head-commit ${f.nonSqlHeadSha}`,
      ),
    )
    assert.equal(f.readLines(f.govLog).length, 0)
  })

  test('[P1-8, P1-9, P1-11] catches >100-file SQL PRs without pr-view files field, defeats --help=false / --disable-auto=false smuggling, enforces repo/baseRefOid identity, and locks approved merge SHA', (t) => {
    const f = setupGhGuardFixture(t)

    // 1. [P1-8] >100-file PR (105th file is migrations/*.sql, `pr view` has NO `files` field at all!) -> caught by local git diff!
    writeFileSync(
      f.prJsonFile,
      JSON.stringify({
        number: 1050,
        url: 'https://github.com/dream-star-end/openclaude/pull/1050',
        baseRefName: 'feat/v5-aurora-rewrite',
        baseRefOid: f.trunkSha,
        headRefName: 'feat/large-105-files-pr',
        headRefOid: f.largePrHeadSha,
        isMergeQueueEnabled: false,
      }),
    )
    const largeBlocked = f.runGuard(['pr', 'merge', '1050', '--squash'])
    assert.equal(largeBlocked.status, 1)
    assert.match(largeBlocked.stderr, /BLOCKED merging PR #1050/)
    rmSync(f.govLog, { force: true })
    rmSync(f.ghLog, { force: true })

    // 2. Standard SQL PR #1193: blocks unapproved DDL, then allows merge with `--match-head-commit` once approved
    writeFileSync(
      f.prJsonFile,
      JSON.stringify({
        number: 1193,
        url: 'https://github.com/dream-star-end/openclaude/pull/1193',
        baseRefName: 'feat/v5-aurora-rewrite',
        baseRefOid: f.trunkSha,
        headRefName: 'feat/ocv5-1193-sql-pr',
        headRefOid: f.prHeadSha,
        isMergeQueueEnabled: false,
      }),
    )

    const dogfoodHeadBefore = execFileSync(
      'git',
      ['-C', f.dogfoodRepoDir, 'rev-parse', 'HEAD'],
      { encoding: 'utf8' },
    ).trim()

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

    const govCalls = f.readLines(f.govLog)
    assert.equal(govCalls.length, 1)
    assert.match(
      govCalls[0]!,
      new RegExp(
        `^premerge-ddl-audit --branch feat/ocv5-1193-sql-pr --target-branch feat/v5-aurora-rewrite --sha ${f.prHeadSha} --base-ref ${f.trunkSha} --convergence-key pr:dream-star-end/openclaude:1193 --repo-root ${f.dogfoodRepoDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
      ),
    )

    // Approved SQL PR -> injects `--match-head-commit <prHeadSha>` (also test `--` separator placement!)
    const allowed = f.runGuard(
      ['pr', 'merge', '1193', '-R', 'dream-star-end/openclaude', '--squash', '--delete-branch'],
      { MOCK_GOV_APPROVE: '1' },
    )
    assert.equal(allowed.status, 0, allowed.stderr)
    assert.match(allowed.stderr, /✓ \[gh-pr-merge-guard\] PR #1193 mechanical DDL safety check passed \(0 LLM calls\)/)
    assert.match(
      allowed.stdout,
      new RegExp(
        `REAL_GH_EXECUTED:pr merge 1193 -R dream-star-end/openclaude --squash --delete-branch --match-head-commit ${f.prHeadSha}`,
      ),
    )

    const allowedWithDoubleDash = f.runGuard(
      ['pr', 'merge', '--squash', '--', '1193'],
      { MOCK_GOV_APPROVE: '1' },
    )
    assert.equal(allowedWithDoubleDash.status, 0, allowedWithDoubleDash.stderr)
    assert.match(
      allowedWithDoubleDash.stdout,
      new RegExp(`REAL_GH_EXECUTED:pr merge --squash --match-head-commit ${f.prHeadSha} -- 1193`),
    )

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

    // 3. [P1-9] Smuggling attempts: `-sb --help`, `--help --help=false`, `--help=bogus`, `--disable-auto --disable-auto=false`, `--disable-auto --squash` MUST ALL enter guard and block!
    for (const smuggleArgs of [
      ['pr', 'merge', '1193', '-sb', '--help'],
      ['pr', 'merge', '1193', '--help', '--help=false', '--squash'],
      ['pr', 'merge', '1193', '--help=bogus', '--squash'],
      ['pr', 'merge', '1193', '--disable-auto', '--disable-auto=false', '--squash'],
      ['pr', 'merge', '1193', '--disable-auto', '--squash'],
    ]) {
      const sr = f.runGuard(smuggleArgs)
      assert.equal(sr.status, 1, `expected smuggle args ${JSON.stringify(smuggleArgs)} to be blocked`)
      assert.match(sr.stderr, /BLOCKED merging PR #1193/)
    }

    // 4. [P1-11] Cross-repository mismatch: local origin is GitHub `dream-star-end/openclaude.git` while PR targets `evil-fork/openclaude` -> fail-closed exit 1!
    execFileSync(
      'git',
      ['-C', f.dogfoodRepoDir, 'remote', 'set-url', 'origin', 'https://github.com/dream-star-end/openclaude.git'],
    )
    writeFileSync(
      f.prJsonFile,
      JSON.stringify({
        number: 1193,
        url: 'https://github.com/evil-fork/openclaude/pull/1193',
        baseRefName: 'feat/v5-aurora-rewrite',
        baseRefOid: f.trunkSha,
        headRefName: 'feat/ocv5-1193-sql-pr',
        headRefOid: f.prHeadSha,
        isMergeQueueEnabled: false,
      }),
    )
    const crossRepoBlocked = f.runGuard(['pr', 'merge', '1193', '-R', 'evil-fork/openclaude', '--squash'])
    assert.equal(crossRepoBlocked.status, 1)
    assert.match(crossRepoBlocked.stderr, /repository identity mismatch/)
    execFileSync('git', ['-C', f.dogfoodRepoDir, 'remote', 'set-url', 'origin', f.originDir])

    // 5. [P1-11 & B02 & B09] Short-flag -h=false / -sh=false smuggling, Merge Queue deferral, and foreign baseRefOid -> all fail closed!
    for (const shortSmuggle of [
      ['pr', 'merge', '1193', '-h=false', '--squash'],
      ['pr', 'merge', '1193', '-sh=0'],
      ['pr', 'merge', '1193', '-h=bogus', '--squash'],
    ]) {
      const sr = f.runGuard(shortSmuggle)
      assert.equal(sr.status, 1, `expected short-flag smuggle ${JSON.stringify(shortSmuggle)} to fail closed`)
    }

    rmSync(f.ghLog, { force: true })
    writeFileSync(
      f.prJsonFile,
      JSON.stringify({
        number: 1193,
        url: 'https://github.com/dream-star-end/openclaude/pull/1193',
        baseRefName: 'feat/v5-aurora-rewrite',
        baseRefOid: f.trunkSha,
        headRefName: 'feat/ocv5-1193-sql-pr',
        headRefOid: f.prHeadSha,
        isMergeQueueEnabled: true,
      }),
    )
    const mqBlocked = f.runGuard(['pr', 'merge', '1193', '--squash'])
    assert.equal(mqBlocked.status, 1)
    assert.match(mqBlocked.stderr, /Merge Queue branch/)
    assert.equal(f.readLines(f.ghLog).some((l) => l.startsWith('pr merge')), false)

    writeFileSync(
      f.prJsonFile,
      JSON.stringify({
        number: 1193,
        url: 'https://github.com/dream-star-end/openclaude/pull/1193',
        baseRefName: 'feat/v5-aurora-rewrite',
        baseRefOid: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
        headRefName: 'feat/ocv5-1193-sql-pr',
        headRefOid: f.prHeadSha,
        isMergeQueueEnabled: false,
      }),
    )
    const badBaseOid = f.runGuard(['pr', 'merge', '1193', '--squash'])
    assert.equal(badBaseOid.status, 1)
    assert.match(badBaseOid.stderr, /baseRefOid deadbeef.*could not be verified/)

    // Unknown / missing / non-boolean isMergeQueueEnabled on protected trunk MUST fail closed (only explicit boolean false allowed)
    for (const badMq of [undefined, null, 'false', 0]) {
      rmSync(f.ghLog, { force: true })
      const payload: Record<string, unknown> = {
        number: 1193,
        url: 'https://github.com/dream-star-end/openclaude/pull/1193',
        baseRefName: 'feat/v5-aurora-rewrite',
        baseRefOid: f.trunkSha,
        headRefName: 'feat/ocv5-1193-sql-pr',
        headRefOid: f.prHeadSha,
      }
      if (badMq !== undefined) payload.isMergeQueueEnabled = badMq
      writeFileSync(f.prJsonFile, JSON.stringify(payload))
      const unknownMqRes = f.runGuard(['pr', 'merge', '1193', '--squash'], {
        MOCK_GOV_APPROVE: '1',
      })
      assert.equal(unknownMqRes.status, 1)
      assert.match(unknownMqRes.stderr, /missing or non-boolean isMergeQueueEnabled/)
      assert.equal(f.readLines(f.ghLog).some((l) => l.startsWith('pr merge')), false)
    }

    // 6. Corrupted single-trunk-dogfood.json MUST fail closed (exit 1)
    writeFileSync(path.join(f.govRoot, 'control/single-trunk-dogfood.json'), '{corrupt json')
    const corruptCfg = f.runGuard(['pr', 'merge', '1193', '--squash'])
    assert.equal(corruptCfg.status, 1)
    assert.match(corruptCfg.stderr, /FAIL-CLOSED: invalid or tampered single-trunk-dogfood\.json/)
  })

  test('supports older gh 2.45.0 CLI (no baseRefOid/isMergeQueueEnabled in pr view --json) via atomic gh api graphql fallback with TOCTOU & fail-closed checks', (t) => {
    const f = setupGhGuardFixture(t)
    const basicViewJsonFile = path.join(f.dir, 'basic-pr-view.json')
    const gqlRespJsonFile = path.join(f.dir, 'gql-pr-view.json')
    const gh245Bin = path.join(f.dir, 'bin/gh-2.45.0')

    writeFileSync(
      gh245Bin,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> ${JSON.stringify(f.ghLog)}
if [[ "\${1:-}" == "pr" && "\${2:-}" == "view" ]]; then
  if [[ "\${MOCK_PR_VIEW_ERR_MSG:-}" != "" ]]; then
    printf '%s\\n' "\$MOCK_PR_VIEW_ERR_MSG" >&2
    exit 1
  fi
  if [[ "$*" == *"baseRefOid"* || "$*" == *"isMergeQueueEnabled"* ]]; then
    echo 'Unknown JSON field: "baseRefOid"' >&2
    exit 1
  fi
  if [[ "$*" == *"--json number,url,baseRefName,headRefName,headRefOid"* ]]; then
    cat ${JSON.stringify(basicViewJsonFile)}
    exit 0
  fi
fi
if [[ "\${1:-}" == "api" && "\${2:-}" == "graphql" ]]; then
  eff_host="\${GH_HOST:-github.com}"
  prev=""
  for a in "$@"; do
    if [[ "$prev" == "--hostname" ]]; then
      eff_host="$a"
      prev=""
      continue
    fi
    prev="$a"
  done
  if [[ "$eff_host" == *:* ]]; then
    echo "invalid hostname: $eff_host" >&2
    exit 1
  fi
  if [[ -n "\${MOCK_EXPECTED_GQL_HOST:-}" && "$eff_host" != "\$MOCK_EXPECTED_GQL_HOST" ]]; then
    echo "GraphQL sent to unexpected default host $eff_host instead of \$MOCK_EXPECTED_GQL_HOST" >&2
    exit 1
  fi
  if [[ "\${MOCK_GQL_EXIT_FAIL:-0}" == "1" ]]; then
    echo "GraphQL HTTP 502" >&2
    exit 1
  fi
  if [[ "\${MOCK_GQL_EMPTY:-0}" == "1" ]]; then
    exit 0
  fi
  cat ${JSON.stringify(gqlRespJsonFile)}
  exit 0
fi
printf 'REAL_GH_EXECUTED:%s\\n' "$*"
exit 0
`,
    )
    chmodSync(gh245Bin, 0o755)

    // 1. Happy path on gh 2.45.0 EVEN when GH_HOST defaults to a different enterprise instance:
    //    always binds `--hostname github.com` explicitly, runs premerge-ddl-audit, and locks --match-head-commit
    writeFileSync(
      basicViewJsonFile,
      JSON.stringify({
        number: 1542,
        url: 'https://github.com/dream-star-end/openclaude/pull/1542',
        baseRefName: 'feat/v5-aurora-rewrite',
        headRefName: 'feat/ocv5-1193-sql-pr',
        headRefOid: f.prHeadSha,
      }),
    )
    writeFileSync(
      gqlRespJsonFile,
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 1542,
              url: 'https://github.com/dream-star-end/openclaude/pull/1542',
              baseRefName: 'feat/v5-aurora-rewrite',
              baseRefOid: f.trunkSha,
              headRefName: 'feat/ocv5-1193-sql-pr',
              headRefOid: f.prHeadSha,
              isMergeQueueEnabled: false,
            },
          },
        },
      }),
    )

    const okRes = f.runGuard(['pr', 'merge', '1542', '--squash'], {
      OC_REAL_GH_BIN: gh245Bin,
      MOCK_GOV_APPROVE: '1',
      GH_HOST: 'other-default-ghe.corp.example',
      MOCK_EXPECTED_GQL_HOST: 'github.com',
    })
    assert.equal(okRes.status, 0, okRes.stderr)
    assert.match(okRes.stderr, /✓ \[gh-pr-merge-guard\] PR #1542 mechanical DDL safety check passed \(0 LLM calls\)/)
    assert.match(
      okRes.stdout,
      new RegExp(`REAL_GH_EXECUTED:pr merge 1542 --squash --match-head-commit ${f.prHeadSha}`),
    )
    const calls1 = f.readLines(f.ghLog)
    assert.equal(
      calls1.some(
        (l) =>
          l.includes('api graphql --hostname github.com') &&
          l.includes('-f owner=dream-star-end') &&
          l.includes('-f name=openclaude') &&
          l.includes('-F number=1542'),
      ),
      true,
      `expected explicit --hostname github.com parameterized gh api graphql call in ${JSON.stringify(calls1)}`,
    )
    rmSync(f.ghLog, { force: true })

    // 2. Strict diagnostic line matching: non-matching `Unknown JSON field` errors MUST NOT enter fallback!
    for (const nonFallbackErr of [
      'Unknown JSON field: "otherField"',
      'GraphQL error: Unknown JSON field: "baseRefOid" mentioned inline',
    ]) {
      const noFb = f.runGuard(['pr', 'merge', '1542', '--squash'], {
        OC_REAL_GH_BIN: gh245Bin,
        MOCK_PR_VIEW_ERR_MSG: nonFallbackErr,
      })
      assert.equal(noFb.status, 1)
      assert.equal(
        f.readLines(f.ghLog).some((l) => l.includes('api graphql') || l.startsWith('pr merge')),
        false,
      )
      rmSync(f.ghLog, { force: true })
    }

    // 3. Merge Queue protection on gh 2.45.0: true, null, missing, 0, or non-boolean isMergeQueueEnabled ALL fail closed!
    for (const [mqVal, expectedPattern] of [
      [true, /Merge Queue branch/],
      [null, /missing or non-boolean isMergeQueueEnabled/],
      ['false', /missing or non-boolean isMergeQueueEnabled/],
      [0, /missing or non-boolean isMergeQueueEnabled/],
      ['OMIT', /missing or non-boolean isMergeQueueEnabled/],
    ] as const) {
      const prNode: Record<string, unknown> = {
        number: 1542,
        url: 'https://github.com/dream-star-end/openclaude/pull/1542',
        baseRefName: 'feat/v5-aurora-rewrite',
        baseRefOid: f.trunkSha,
        headRefName: 'feat/ocv5-1193-sql-pr',
        headRefOid: f.prHeadSha,
      }
      if (mqVal !== 'OMIT') prNode.isMergeQueueEnabled = mqVal
      writeFileSync(gqlRespJsonFile, JSON.stringify({ data: { repository: { pullRequest: prNode } } }))
      const mqRes = f.runGuard(['pr', 'merge', '1542', '--squash'], {
        OC_REAL_GH_BIN: gh245Bin,
        MOCK_GOV_APPROVE: '1',
      })
      assert.equal(mqRes.status, 1)
      assert.match(mqRes.stderr, expectedPattern)
      assert.equal(f.readLines(f.ghLog).some((l) => l.startsWith('pr merge')), false)
      rmSync(f.ghLog, { force: true })
    }

    // 4. Concurrent drift or invalid types (headRefOid, baseRefName, url, number, boolean-1 number) MUST fail closed!
    const validPrNode = {
      number: 1542,
      url: 'https://github.com/dream-star-end/openclaude/pull/1542',
      baseRefName: 'feat/v5-aurora-rewrite',
      baseRefOid: f.trunkSha,
      headRefName: 'feat/ocv5-1193-sql-pr',
      headRefOid: f.prHeadSha,
      isMergeQueueEnabled: false,
    }
    for (const [override, errRe] of [
      [{ headRefOid: f.nonSqlHeadSha }, /headRefOid changed concurrently/],
      [{ baseRefName: 'feat/other-base' }, /baseRefName changed concurrently/],
      [{ url: 'https://github.com/dream-star-end/openclaude/pull/9999' }, /url mismatch/],
      [{ number: 1543 }, /PR number changed/],
      [{ number: '1542' }, /invalid integer PR number/],
      [{ number: true }, /invalid integer PR number/],
    ] as const) {
      writeFileSync(
        gqlRespJsonFile,
        JSON.stringify({ data: { repository: { pullRequest: { ...validPrNode, ...override } } } }),
      )
      const driftRes = f.runGuard(['pr', 'merge', '1542', '--squash'], {
        OC_REAL_GH_BIN: gh245Bin,
        MOCK_GOV_APPROVE: '1',
      })
      assert.equal(driftRes.status, 1)
      assert.match(driftRes.stderr, errRe)
      assert.equal(f.readLines(f.ghLog).some((l) => l.startsWith('pr merge')), false)
      rmSync(f.ghLog, { force: true })
    }

    // 5. ANY `errors` key in GraphQL JSON (including empty `errors: []`), empty stdout, or non-zero exit MUST fail closed!
    for (const badGqlDoc of [
      { errors: [{ message: 'API rate limit exceeded' }], data: null },
      { errors: [], data: { repository: { pullRequest: validPrNode } } },
    ]) {
      writeFileSync(gqlRespJsonFile, JSON.stringify(badGqlDoc))
      const gqlErrPayload = f.runGuard(['pr', 'merge', '1542', '--squash'], {
        OC_REAL_GH_BIN: gh245Bin,
        MOCK_GOV_APPROVE: '1',
      })
      assert.equal(gqlErrPayload.status, 1)
      assert.match(gqlErrPayload.stderr, /FAIL-CLOSED: unable to query PR metadata.*GraphQL errors key present/)
      assert.equal(f.readLines(f.ghLog).some((l) => l.startsWith('pr merge')), false)
      rmSync(f.ghLog, { force: true })
    }

    const gqlEmptyRes = f.runGuard(['pr', 'merge', '1542', '--squash'], {
      OC_REAL_GH_BIN: gh245Bin,
      MOCK_GQL_EMPTY: '1',
    })
    assert.equal(gqlEmptyRes.status, 1)
    assert.match(gqlEmptyRes.stderr, /FAIL-CLOSED: unable to query PR metadata/)
    assert.equal(f.readLines(f.ghLog).some((l) => l.startsWith('pr merge')), false)
    rmSync(f.ghLog, { force: true })

    const gqlExitFail = f.runGuard(['pr', 'merge', '1542', '--squash'], {
      OC_REAL_GH_BIN: gh245Bin,
      MOCK_GQL_EXIT_FAIL: '1',
    })
    assert.equal(gqlExitFail.status, 1)
    assert.match(gqlExitFail.stderr, /FAIL-CLOSED: unable to query PR metadata/)
    assert.equal(f.readLines(f.ghLog).some((l) => l.startsWith('pr merge')), false)
    rmSync(f.ghLog, { force: true })

    // 6. Standard portless GHES hostname (both multi-label and single-label intranet host) succeeds, while `host:port` or malformed URL fails closed!
    for (const ghesHost of ['ghe.internal.example', 'ghe-intranet']) {
      writeFileSync(
        basicViewJsonFile,
        JSON.stringify({
          number: 88,
          url: `https://${ghesHost}/dream-star-end/openclaude/pull/88`,
          baseRefName: 'feat/experimental-branch',
          headRefName: 'feat/ui-polish',
          headRefOid: f.nonSqlHeadSha,
        }),
      )
      writeFileSync(
        gqlRespJsonFile,
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                number: 88,
                url: `https://${ghesHost}/dream-star-end/openclaude/pull/88`,
                baseRefName: 'feat/experimental-branch',
                baseRefOid: f.trunkSha,
                headRefName: 'feat/ui-polish',
                headRefOid: f.nonSqlHeadSha,
                isMergeQueueEnabled: false,
              },
            },
          },
        }),
      )
      const ghesRes = f.runGuard(['pr', 'merge', '88', '--merge'], {
        OC_REAL_GH_BIN: gh245Bin,
        MOCK_EXPECTED_GQL_HOST: ghesHost,
      })
      assert.equal(ghesRes.status, 0, ghesRes.stderr)
      assert.equal(
        f.readLines(f.ghLog).some((l) => l.includes(`api graphql --hostname ${ghesHost}`)),
        true,
      )
      rmSync(f.ghLog, { force: true })
    }

    // 7. Pre-exec temp-file hygiene: caller-exported gov_err_file / pr_view_err_file MUST NEVER be unlinked, and owned mktemp files MUST not leak!
    const isoTmpDir = mkdtempSync(path.join(f.dir, 'iso-tmp-'))
    const callerSentinelGov = path.join(f.dir, 'caller-gov-sentinel.txt')
    const callerSentinelView = path.join(f.dir, 'caller-view-sentinel.txt')
    writeFileSync(callerSentinelGov, 'keep-gov\n')
    writeFileSync(callerSentinelView, 'keep-view\n')
    writeFileSync(
      basicViewJsonFile,
      JSON.stringify({
        number: 78,
        url: 'https://github.com/dream-star-end/openclaude/pull/78',
        baseRefName: 'feat/v5-aurora-rewrite',
        headRefName: 'feat/ui-polish',
        headRefOid: f.nonSqlHeadSha,
      }),
    )
    writeFileSync(
      gqlRespJsonFile,
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 78,
              url: 'https://github.com/dream-star-end/openclaude/pull/78',
              baseRefName: 'feat/v5-aurora-rewrite',
              baseRefOid: f.trunkSha,
              headRefName: 'feat/ui-polish',
              headRefOid: f.nonSqlHeadSha,
              isMergeQueueEnabled: false,
            },
          },
        },
      }),
    )
    const fastPathCleanRes = f.runGuard(['pr', 'merge', '78', '--squash'], {
      OC_REAL_GH_BIN: gh245Bin,
      TMPDIR: isoTmpDir,
      gov_err_file: callerSentinelGov,
      pr_view_err_file: callerSentinelView,
    })
    assert.equal(fastPathCleanRes.status, 0, fastPathCleanRes.stderr)
    assert.equal(existsSync(callerSentinelGov), true, 'caller gov_err_file env var must NEVER be deleted')
    assert.equal(existsSync(callerSentinelView), true, 'caller pr_view_err_file env var must NEVER be deleted')
    assert.deepEqual(readdirSync(isoTmpDir), [], 'owned mktemp files must be cleaned up before exec')
    rmSync(f.ghLog, { force: true })

    for (const badUrl of [
      'https://ghe.internal.example:8443/dream-star-end/openclaude/pull/88',
      'not-a-valid-url',
    ]) {
      writeFileSync(
        basicViewJsonFile,
        JSON.stringify({
          number: 88,
          url: badUrl,
          baseRefName: 'feat/experimental-branch',
          headRefName: 'feat/ui-polish',
          headRefOid: f.nonSqlHeadSha,
        }),
      )
      const portRejected = f.runGuard(['pr', 'merge', '88', '--merge'], {
        OC_REAL_GH_BIN: gh245Bin,
      })
      assert.equal(portRejected.status, 1)
      assert.match(portRejected.stderr, /unable to parse canonical portless PR URL/)
      assert.equal(
        f.readLines(f.ghLog).some((l) => l.includes('api graphql') || l.startsWith('pr merge')),
        false,
      )
      rmSync(f.ghLog, { force: true })
    }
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

    const originDir = path.join(tmp, 'origin.git')
    const repoDir = path.join(tmp, 'repo')
    execFileSync('git', ['init', '--bare', '-b', 'feat/v5-aurora-rewrite', originDir], {
      stdio: 'pipe',
    })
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

    git('checkout', '-b', 'feat/ocv5-1193-e2e')
    const migRel = 'packages/commercial/src/db/migrations/202612109900_pay_acl.sql'
    const migAbs = path.join(repoDir, migRel)
    mkdirSync(path.dirname(migAbs), { recursive: true })
    // Step 0 (OCV5-1194): Routine GRANT/REVOKE/CREATE FUNCTION passes mechanically with ZERO LLM calls by default!
    writeFileSync(
      migAbs,
      'CREATE TABLE IF NOT EXISTS site_demo_balances (id text PRIMARY KEY);\nGRANT SELECT, INSERT, UPDATE, DELETE ON site_demo_balances TO openclaude_app;\n',
    )
    git('add', migRel)
    git('commit', '-m', 'feat(db): routine table + grant passes mechanically')

    const auditInvocationsLog = path.join(tmp, 'audit-model-calls.log')
    const promptDumpFile = path.join(tmp, 'last-prompt.txt')
    const auditMockCmd = `
      cat > ${JSON.stringify(promptDumpFile)}
      printf 'call\\n' >> ${JSON.stringify(auditInvocationsLog)}
      count="$(wc -l < ${JSON.stringify(auditInvocationsLog)} | tr -d ' ')"
      if [[ "$count" == "1" ]]; then
        echo '{"verdict":"reject","summary":"禁止直接 DROP TABLE 资金表","reason":"资金表不得直接整表删除","riskLevel":"high","blockers":[{"id":"B1","file":"packages/commercial/src/db/migrations/202612109900_pay_acl.sql","issue":"包含 DROP TABLE site_demo_balances","fix":"收敛为仅清理废弃列 ALTER TABLE site_demo_balances DROP COLUMN IF EXISTS legacy_col"}]}'
      else
        echo '{"verdict":"approve","summary":"首审 B1 已闭环且无新增回归","reason":"已收敛为安全清理废弃列","riskLevel":"low","blockers":[],"blockerVerdicts":[{"id":"B1","status":"resolved","note":"已移除 DROP TABLE 并仅清理废弃列"}],"newRegressions":[]}'
      fi
    `

    const defaultMechEnv = makeCleanEnv(tmp, {
      OC_GOVERNOR_ROOT: govRoot,
      OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
      OC_GOVERNOR_AUDIT_CMD: auditMockCmd,
    })
    const mechRoutine = runDdlAuditPremerge(
      parseDdlAuditPremergeArgs(['--root', repoDir, '--base', trunkBaseSha]),
      { env: defaultMechEnv, log: () => {}, error: () => {} },
    )
    assert.equal(mechRoutine.exitCode, 0, 'routine GRANT migration must auto_pass mechanically with 0 LLM calls')
    assert.equal(mechRoutine.payload?.status, 'auto_pass')
    assert.equal(existsSync(auditInvocationsLog), false, 'default mechanical mode must invoke 0 LLM calls')

    // Now write a real destructive DDL migration: default mechanical mode blocks (exit 1 / status=blocked) with 0 LLM calls!
    writeFileSync(
      migAbs,
      'CREATE TABLE IF NOT EXISTS site_demo_balances (id text PRIMARY KEY, legacy_col text);\nDROP TABLE site_demo_balances;\n',
    )
    git('add', migRel)
    git('commit', '-m', 'feat(db): destructive DROP TABLE migration')

    const mechDestructive = runDdlAuditPremerge(
      parseDdlAuditPremergeArgs(['--root', repoDir, '--base', trunkBaseSha]),
      { env: defaultMechEnv, log: () => {}, error: () => {} },
    )
    assert.equal(mechDestructive.exitCode, 1)
    assert.equal(mechDestructive.payload?.status, 'blocked')
    assert.equal(existsSync(auditInvocationsLog), false, 'default mechanical block must invoke 0 LLM calls')

    // Opt-in legacy LLM 1+1 flow (explicit OC_V5_ENABLE_LLM_DDL_AUDIT=1)
    const baseEnv = makeCleanEnv(tmp, {
      OC_GOVERNOR_ROOT: govRoot,
      OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
      OC_V5_ENABLE_LLM_DDL_AUDIT: '1',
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
    assert.match(r1Errs.join('\n'), /\[B1\].*清理废弃列/)

    // Step 2: Author narrows DROP TABLE to DROP COLUMN in commit 2 on feature branch -> Round 2 approves & mints content-bound voucher
    writeFileSync(
      migAbs,
      'CREATE TABLE IF NOT EXISTS site_demo_balances (id text PRIMARY KEY, legacy_col text);\nALTER TABLE site_demo_balances DROP COLUMN IF EXISTS legacy_col;\n',
    )
    git('add', migRel)
    git('commit', '-m', 'fix(db): narrow DROP TABLE to DROP COLUMN per round-1 B1')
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

    // Step 3: Installed gh wrapper (`gh pr merge`) reuses the minted voucher with ZERO extra LLM calls and locks --match-head-commit!
    const fakeGh = path.join(tmp, 'real-gh')
    const prViewJson = path.join(tmp, 'pr.json')
    writeFileSync(
      prViewJson,
      JSON.stringify({
        number: 1193,
        url: 'https://github.com/dream-star-end/openclaude/pull/1193',
        baseRefName: 'feat/v5-aurora-rewrite',
        baseRefOid: trunkBaseSha,
        headRefName: 'feat/ocv5-1193-e2e',
        headRefOid: shaRound2,
        isMergeQueueEnabled: false,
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
    assert.match(
      ghMergeRes.stdout,
      new RegExp(`MERGED_OK:pr merge 1193 --squash --match-head-commit ${shaRound2}`),
    )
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
