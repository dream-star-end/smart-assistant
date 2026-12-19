import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import { AUDIT_SH, GOVERNOR_SH, HARNESS_SCRIPTS, INSTALL_SH, runBash } from './ocGovernorHarness.js'

// Independent private Git repos and governor roots. Keep each full two-round
// scenario together, including its real competing writers and failure cases.
describe('Host 4-Gate Control Plane (oc-governor convergence R2)', () => {
  test('OCV5-1193 R2 [P1-3, P1-12, P1-14]: Round 2 blockerVerdicts strict closure check, sibling branch isolation + rename-aware Round 2 diff, and fail-closed on missing Round 1 commit object', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-1193-r2-conv-'))
    try {
      const govRoot = path.join(tmp, 'harness-gate')
      const ctrlDir = path.join(govRoot, 'control')
      const convDir = path.join(ctrlDir, 'audit-convergence')
      const repoDir = path.join(tmp, 'repo')
      mkdirSync(ctrlDir, { recursive: true })
      mkdirSync(repoDir, { recursive: true })

      const installRes = runBash(INSTALL_SH, ['--root', govRoot, '--source-dir', HARNESS_SCRIPTS])
      assert.equal(installRes.status, 0, installRes.stderr)

      writeFileSync(
        path.join(ctrlDir, 'single-trunk-dogfood.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            enabled: true,
            host: 'v3-dev-sg',
            trunkBranch: 'feat/v5-aurora-rewrite',
          },
          null,
          2,
        ),
        { mode: 0o644 },
      )
      chmodSync(path.join(ctrlDir, 'single-trunk-dogfood.json'), 0o644)

      const git = (args: string[], cwd = repoDir) =>
        execFileSync('git', ['-C', cwd, ...args], {
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test Bot',
            GIT_AUTHOR_EMAIL: 'test@openclaude.local',
            GIT_COMMITTER_NAME: 'Test Bot',
            GIT_COMMITTER_EMAIL: 'test@openclaude.local',
          },
        }).trim()

      git(['init', '-b', 'feat/v5-aurora-rewrite'])
      writeFileSync(path.join(repoDir, 'README.md'), 'trunk base\n')
      git(['add', 'README.md'])
      git(['commit', '-m', 'chore: init trunk'])
      const baseSha = git(['rev-parse', 'HEAD'])

      const baseEnv = {
        OC_GOVERNOR_ROOT: govRoot,
        OC_GOVERNOR_NOW_ISO: '2026-12-10T11:00:00Z',
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg',
        OC_V5_ENABLE_LLM_DDL_AUDIT: '1',
      }

      // ── 1. [P1-3] Round 2 contradictory/incomplete verdict="approve" MUST fail closed with verdict="error" (no voucher, no round burned)
      git(['checkout', '-b', 'feat/p1-3-closure', baseSha])
      const migRel = 'packages/commercial/src/db/migrations/20261210110500_ledger_acl.sql'
      mkdirSync(path.join(repoDir, path.dirname(migRel)), { recursive: true })
      writeFileSync(path.join(repoDir, migRel), 'DROP TABLE ledger_entries;\n')
      git(['add', migRel])
      git(['commit', '-m', 'feat(db): unsafe ACL v1'])
      const r1Sha = git(['rev-parse', 'HEAD'])

      const r1TwoBlockersPayload = JSON.stringify({
        verdict: 'reject',
        summary: '首审发现 2 项权限阻断',
        reason: '须同时修复 B1 与 B2',
        riskLevel: 'high',
        blockers: [
          { id: 'B1', file: migRel, issue: 'GRANT ALL 越权', fix: '改为 SELECT, INSERT' },
          { id: 'B2', file: migRel, issue: '未显式 REVOKE DELETE', fix: '补充 REVOKE DELETE' },
        ],
      })
      const r1Res = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/p1-3-closure',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          r1Sha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--ticket',
          'OCV5-1193-P1-3',
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: `cat >/dev/null; printf '%s\\n' '${r1TwoBlockersPayload}'` },
      )
      assert.equal(r1Res.status, 1)
      const convId = JSON.parse(r1Res.stdout).convergenceId as string
      const convPath = path.join(convDir, `${convId}.json`)

      writeFileSync(
        path.join(repoDir, migRel),
        'ALTER TABLE ledger_entries DROP COLUMN IF EXISTS legacy_col;\nREVOKE DELETE ON TABLE ledger_entries FROM oc_app;\nGRANT SELECT, INSERT ON TABLE ledger_entries TO oc_app;\n',
      )
      git(['add', migRel])
      git(['commit', '-m', 'fix(db): candidate fix for Round 2'])
      const r2Sha = git(['rev-parse', 'HEAD'])

      const contradictoryMocks: Array<[string, Record<string, unknown>]> = [
        [
          'missing frozen B2 in blockerVerdicts',
          {
            verdict: 'approve',
            summary: '只核了 B1 就放行',
            reason: 'missing B2',
            riskLevel: 'low',
            blockerVerdicts: [{ id: 'B1', status: 'resolved', note: 'B1 fixed' }],
            newRegressions: [],
            blockers: [],
          },
        ],
        [
          'B2 marked unresolved while top-level verdict is approve',
          {
            verdict: 'approve',
            summary: '顶层 approve 但 B2 unresolved',
            reason: 'contradictory status',
            riskLevel: 'low',
            blockerVerdicts: [
              { id: 'B1', status: 'resolved', note: 'B1 fixed' },
              { id: 'B2', status: 'unresolved', note: 'B2 still broken' },
            ],
            newRegressions: [],
            blockers: [],
          },
        ],
        [
          'non-empty newRegressions while top-level verdict is approve',
          {
            verdict: 'approve',
            summary: '顶层 approve 但带新回归',
            reason: 'contradictory newRegressions',
            riskLevel: 'low',
            blockerVerdicts: [
              { id: 'B1', status: 'resolved', note: 'B1 fixed' },
              { id: 'B2', status: 'resolved', note: 'B2 fixed' },
            ],
            newRegressions: [{ id: 'R1', file: migRel, issue: 'new regression', fix: 'revert' }],
            blockers: [],
          },
        ],
        [
          'non-empty blockers while top-level verdict is approve',
          {
            verdict: 'approve',
            summary: '顶层 approve 但带非空 blockers',
            reason: 'contradictory blockers',
            riskLevel: 'low',
            blockerVerdicts: [
              { id: 'B1', status: 'resolved', note: 'B1 fixed' },
              { id: 'B2', status: 'resolved', note: 'B2 fixed' },
            ],
            newRegressions: [],
            blockers: [{ id: 'B2', file: migRel, issue: 'still blocked', fix: 'fix it' }],
          },
        ],
      ]

      const vouchersDir = path.join(ctrlDir, 'blast-vouchers')
      for (const [label, badPayload] of contradictoryMocks) {
        const res = runBash(
          GOVERNOR_SH,
          [
            'premerge-ddl-audit',
            '--branch',
            'feat/p1-3-closure',
            '--target-branch',
            'feat/v5-aurora-rewrite',
            '--sha',
            r2Sha,
            '--base-ref',
            baseSha,
            '--repo-root',
            repoDir,
            '--ticket',
            'OCV5-1193-P1-3',
          ],
          {
            ...baseEnv,
            OC_GOVERNOR_AUDIT_CMD: `cat >/dev/null; printf '%s\\n' '${JSON.stringify(badPayload)}'`,
          },
        )
        assert.equal(res.status, 1, `[P1-3] ${label} MUST exit 1`)
        const out = JSON.parse(res.stdout)
        assert.equal(out.status, 'error', `[P1-3] ${label} MUST be treated as verdict=error`)
        assert.equal(
          JSON.parse(readFileSync(convPath, 'utf8')).status,
          'round1_rejected',
          `[P1-3] ${label} MUST NOT advance ledger or consume Round 2`,
        )
        const vFiles = existsSync(vouchersDir) ? readdirSync(vouchersDir).filter((n) => n.endsWith('.json')) : []
        assert.equal(vFiles.length, 0, `[P1-3] ${label} MUST NOT mint any blast voucher`)
      }

      // Valid full closure now succeeds in Round 2!
      const validR2Payload = JSON.stringify({
        verdict: 'approve',
        summary: 'B1 与 B2 已全部闭环且无新回归',
        reason: 'verified complete closure',
        riskLevel: 'low',
        blockerVerdicts: [
          { id: 'B1', status: 'resolved', note: 'GRANT SELECT, INSERT verified' },
          { id: 'B2', status: 'resolved', note: 'REVOKE DELETE verified' },
        ],
        newRegressions: [],
        blockers: [],
      })
      const validR2Res = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/p1-3-closure',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          r2Sha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--ticket',
          'OCV5-1193-P1-3',
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: `cat >/dev/null; printf '%s\\n' '${validR2Payload}'` },
      )
      assert.equal(validR2Res.status, 0, validR2Res.stderr)
      assert.equal(JSON.parse(validR2Res.stdout).auditRound, 2)
      assert.equal(JSON.parse(readFileSync(convPath, 'utf8')).status, 'converged_approved')

      // ── 2. [P1-12] Sibling feature branches with identical baseSha & identical SQL file path MUST NOT cross-match; renaming/renumbering SQL on same branch MUST advance to Round 2 with -M diff!
      const sharedSlotRel = 'packages/commercial/src/db/migrations/20261210120000_shared_slot.sql'
      const renamedSlotRel = 'packages/commercial/src/db/migrations/20261210120500_renumbered_slot.sql'

      git(['checkout', '-b', 'feat/p1-12-sibling-a', baseSha])
      mkdirSync(path.join(repoDir, path.dirname(sharedSlotRel)), { recursive: true })
      writeFileSync(path.join(repoDir, sharedSlotRel), 'DROP TABLE IF EXISTS legacy_sibling_a;\n')
      git(['add', sharedSlotRel])
      git(['commit', '-m', 'feat(db): sibling A round 1'])
      const sibASha1 = git(['rev-parse', 'HEAD'])

      const sibAR1 = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/p1-12-sibling-a',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          sibASha1,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_CMD: `cat >/dev/null; printf '%s\\n' '{"verdict":"reject","summary":"Sibling A R1 reject","reason":"add guard","riskLevel":"high","blockers":[{"id":"B1","file":"${sharedSlotRel}","issue":"need archive check","fix":"renumber and guard"}]}'`,
        },
      )
      assert.equal(sibAR1.status, 1)
      const sibAConvId = JSON.parse(sibAR1.stdout).convergenceId as string

      // Sibling B from SAME baseSha touching SAME sharedSlotRel MUST start fresh Round 1 (not inherit Sibling A's ledger!)
      git(['checkout', '-b', 'feat/p1-12-sibling-b', baseSha])
      mkdirSync(path.join(repoDir, path.dirname(sharedSlotRel)), { recursive: true })
      writeFileSync(path.join(repoDir, sharedSlotRel), 'DROP TABLE IF EXISTS legacy_sibling_b;\n')
      git(['add', sharedSlotRel])
      git(['commit', '-m', 'feat(db): sibling B round 1 on same path'])
      const sibBSha1 = git(['rev-parse', 'HEAD'])

      const sibBR1 = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/p1-12-sibling-b',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          sibBSha1,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_CMD: `cat >/dev/null; printf '%s\\n' '{"verdict":"reject","summary":"Sibling B R1 reject","reason":"fix B","riskLevel":"high"}'`,
        },
      )
      assert.equal(sibBR1.status, 1)
      const sibBR1Doc = JSON.parse(sibBR1.stdout)
      assert.equal(sibBR1Doc.auditRound, 1, '[P1-12] sibling branch MUST NOT advance Sibling A to Round 2')
      assert.notEqual(sibBR1Doc.convergenceId, sibAConvId, '[P1-12] sibling branch MUST get its own convergence ledger')

      // Now on Sibling A, developer renumbers/renames sharedSlotRel -> renamedSlotRel (zero path overlap with Round 1!)
      git(['checkout', 'feat/p1-12-sibling-a'])
      git(['mv', sharedSlotRel, renamedSlotRel])
      writeFileSync(
        path.join(repoDir, renamedSlotRel),
        'ALTER TABLE legacy_sibling_a DROP COLUMN IF EXISTS retired_col;\n',
      )
      git(['add', '-A'])
      git(['commit', '-m', 'fix(db): renumber migration and narrow drop'])
      const sibASha2 = git(['rev-parse', 'HEAD'])

      const renamePromptFile = path.join(tmp, 'sibling-a-r2-rename-prompt.txt')
      const sibAR2Payload = JSON.stringify({
        verdict: 'approve',
        summary: '重编号迁移已闭环首审 B1',
        reason: 'verified rename diff',
        riskLevel: 'low',
        blockerVerdicts: [{ id: 'B1', status: 'resolved', note: 'renumbered and narrowed to retired_col' }],
        newRegressions: [],
        blockers: [],
      })
      const sibAR2 = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/p1-12-sibling-a',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          sibASha2,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_CMD: `cat > "${renamePromptFile}"; printf '%s\\n' '${sibAR2Payload}'`,
        },
      )
      assert.equal(sibAR2.status, 0, sibAR2.stderr)
      const sibAR2Doc = JSON.parse(sibAR2.stdout)
      assert.equal(sibAR2Doc.auditRound, 2, '[P1-12] renamed SQL on same branch MUST match Round 2')
      assert.equal(sibAR2Doc.convergenceId, sibAConvId)
      const renamePromptTxt = readFileSync(renamePromptFile, 'utf8')
      assert.match(renamePromptTxt, /### Incremental Fix Diff Since Round 1/)
      assert.match(renamePromptTxt, /20261210120000_shared_slot\.sql/)
      assert.match(renamePromptTxt, /20261210120500_renumbered_slot\.sql/)

      // ── 3. [P1-14] Shallow clone missing Round 1 commit object MUST fail closed with verdict="error" without invoking model or consuming Round 2!
      git(['checkout', 'feat/p1-12-sibling-b'])
      const sibBConvId = sibBR1Doc.convergenceId as string
      const sibBConvPath = path.join(convDir, `${sibBConvId}.json`)
      writeFileSync(path.join(repoDir, sharedSlotRel), 'ALTER TABLE legacy_sibling_b DROP COLUMN IF EXISTS old_flag;\n')
      git(['add', sharedSlotRel])
      git(['commit', '-m', 'fix(db): sibling B round 2 candidate'])
      const sibBSha2 = git(['rev-parse', 'HEAD'])

      const shallowDir = path.join(tmp, 'shallow-repo')
      execFileSync(
        'git',
        ['clone', '-q', '--depth', '1', '--branch', 'feat/p1-12-sibling-b', `file://${repoDir}`, shallowDir],
        { encoding: 'utf8' },
      )
      // Verify shallowDir has sibBSha2 but NOT sibBSha1
      assert.equal(git(['rev-parse', 'HEAD'], shallowDir), sibBSha2)
      const hasR1InShallow = spawnSync('git', ['-C', shallowDir, 'cat-file', '-e', `${sibBSha1}^{commit}`])
      assert.notEqual(hasR1InShallow.status, 0)

      const shallowSpy = path.join(tmp, 'shallow-spy.called')
      const shallowAudit = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/p1-12-sibling-b',
          '--sha',
          sibBSha2,
          '--repo-root',
          shallowDir,
          '--files-json',
          JSON.stringify([sharedSlotRel]),
          '--gov-root',
          govRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_CMD: `touch "${shallowSpy}"; cat >/dev/null; printf '%s\\n' '{"verdict":"approve","summary":"bad","reason":"bad","riskLevel":"low"}'`,
        },
      )
      assert.equal(shallowAudit.status, 1, '[P1-14] missing r1_sha in shallow clone MUST exit 1')
      const shallowDoc = JSON.parse(shallowAudit.stdout)
      assert.equal(shallowDoc.verdict, 'error')
      assert.equal(shallowDoc.code, 'ROUND2_INCREMENTAL_DIFF_UNAVAILABLE')
      assert.equal(existsSync(shallowSpy), false, '[P1-14] MUST NOT invoke model without incremental diff')
      assert.equal(
        JSON.parse(readFileSync(sibBConvPath, 'utf8')).status,
        'round1_rejected',
        '[P1-14] ledger MUST stay at round1_rejected',
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('OCV5-1193 R2 [P1-13, P1-17, P1-18]: converged_approved idempotency + concurrent outer lock, .tmp GC + <=256KiB cap + corrupt ledger isolation/reset, and pre-mkdir O_NOFOLLOW + read-only zero side-effects', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'oc-gov-1193-r2-locks-fs-'))
    try {
      // ── 1. [P1-18] Read-only commands on uninitialized root MUST create zero directories, and symlinked control/convergence dirs MUST NOT chmod symlink targets!
      const untouchedRoot = path.join(tmp, 'untouched-gov-root')
      for (const roArgs of [
        ['list-audit-convergence', '--status', 'active'],
        ['list-pending-approvals', '--status', 'pending'],
        ['status'],
      ]) {
        const roRes = runBash(GOVERNOR_SH, roArgs, {
          OC_GOVERNOR_ROOT: untouchedRoot,
          OC_GOVERNOR_NOW_ISO: '2026-12-10T12:00:00Z',
          OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        })
        assert.equal(roRes.status, 0, `read-only ${roArgs.join(' ')} failed: ${roRes.stderr}`)
        assert.equal(
          existsSync(untouchedRoot),
          false,
          `[P1-18] read-only command '${roArgs.join(' ')}' MUST NOT create ${untouchedRoot}`,
        )
      }

      const victimDir = path.join(tmp, 'victim-0700-dir')
      mkdirSync(victimDir, { mode: 0o700 })
      chmodSync(victimDir, 0o700)
      const poisonedRoot = path.join(tmp, 'poisoned-gov-root')
      mkdirSync(path.join(poisonedRoot, 'control'), { recursive: true })
      symlinkSync(victimDir, path.join(poisonedRoot, 'control/audit-convergence'))

      const badInstall = runBash(INSTALL_SH, ['--root', poisonedRoot, '--source-dir', HARNESS_SCRIPTS])
      assert.notEqual(badInstall.status, 0, '[P1-18] installer MUST reject symlinked audit-convergence')
      assert.equal(
        statSync(victimDir).mode & 0o777,
        0o700,
        '[P1-18] installer MUST NOT chmod symlink target before rejecting',
      )

      const badGovEnsure = runBash(
        GOVERNOR_SH,
        ['reset-audit-convergence', '--id', 'conv-0123456789abcdef', '--reason', 'attempt on symlinked dir'],
        {
          OC_GOVERNOR_ROOT: poisonedRoot,
          OC_GOVERNOR_NOW_ISO: '2026-12-10T12:00:00Z',
          OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        },
      )
      assert.notEqual(badGovEnsure.status, 0, '[P1-18] oc-governor MUST reject symlinked audit-convergence')
      assert.equal(
        statSync(victimDir).mode & 0o777,
        0o700,
        '[P1-18] oc-governor ensure_dirs MUST NOT chmod symlink target',
      )

      // ── 2. [P1-13] Concurrent premerge-ddl-audit outer mutex + converged_approved cachedApproved idempotency
      const govRoot = path.join(tmp, 'harness-gate')
      const ctrlDir = path.join(govRoot, 'control')
      const convDir = path.join(ctrlDir, 'audit-convergence')
      const repoDir = path.join(tmp, 'repo')
      mkdirSync(repoDir, { recursive: true })
      assert.equal(runBash(INSTALL_SH, ['--root', govRoot, '--source-dir', HARNESS_SCRIPTS]).status, 0)
      writeFileSync(
        path.join(ctrlDir, 'single-trunk-dogfood.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            enabled: true,
            host: 'v3-dev-sg',
            trunkBranch: 'feat/v5-aurora-rewrite',
          },
          null,
          2,
        ),
        { mode: 0o644 },
      )
      chmodSync(path.join(ctrlDir, 'single-trunk-dogfood.json'), 0o644)

      const git = (args: string[]) =>
        execFileSync('git', ['-C', repoDir, ...args], {
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test Bot',
            GIT_AUTHOR_EMAIL: 'test@openclaude.local',
            GIT_COMMITTER_NAME: 'Test Bot',
            GIT_COMMITTER_EMAIL: 'test@openclaude.local',
          },
        }).trim()

      git(['init', '-b', 'feat/v5-aurora-rewrite'])
      writeFileSync(path.join(repoDir, 'README.md'), 'init\n')
      git(['add', 'README.md'])
      git(['commit', '-m', 'chore: init'])
      const baseSha = git(['rev-parse', 'HEAD'])

      git(['checkout', '-b', 'feat/p1-13-concurrent', baseSha])
      const concMigRel = 'packages/commercial/src/db/migrations/20261210123000_conc_drop.sql'
      mkdirSync(path.join(repoDir, path.dirname(concMigRel)), { recursive: true })
      writeFileSync(path.join(repoDir, concMigRel), 'ALTER TABLE conc_tbl DROP COLUMN IF EXISTS old_c;\n')
      git(['add', concMigRel])
      git(['commit', '-m', 'feat(db): concurrent DDL'])
      const concSha = git(['rev-parse', 'HEAD'])

      const concCallsLog = path.join(tmp, 'concurrent-calls.log')
      writeFileSync(concCallsLog, '')
      const slowApproveCmd = `python3 -c 'import time; open("${concCallsLog}", "a").write("call\\n"); time.sleep(0.35)'; cat >/dev/null; printf '%s\\n' '{"verdict":"approve","summary":"concurrent safe","reason":"ok","riskLevel":"low","blockers":[]}'`
      const baseEnv = {
        OC_GOVERNOR_ROOT: govRoot,
        OC_GOVERNOR_NOW_ISO: '2026-12-10T12:30:00Z',
        OC_GOVERNOR_UNSAFE_TEST_SKIP_OWNER: '1',
        OC_GOVERNOR_TEST_HOSTNAME: 'v3-dev-sg',
        OC_V5_ENABLE_LLM_DDL_AUDIT: '1',
      }

      const runAsyncGov = (args: string[], envExtra: Record<string, string>) =>
        new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
          const child = spawn('bash', [GOVERNOR_SH, ...args], {
            env: { ...process.env, OC_INSTALL_SKIP_CHOWN: '1', ...baseEnv, ...envExtra },
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (d) => {
            stdout += String(d)
          })
          child.stderr.on('data', (d) => {
            stderr += String(d)
          })
          child.on('close', (code) => {
            resolve({ status: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() })
          })
        })

      const pmArgs = [
        'premerge-ddl-audit',
        '--branch',
        'feat/p1-13-concurrent',
        '--target-branch',
        'feat/v5-aurora-rewrite',
        '--sha',
        concSha,
        '--base-ref',
        baseSha,
        '--repo-root',
        repoDir,
      ]
      const [resA, resB] = await Promise.all([
        runAsyncGov(pmArgs, { OC_GOVERNOR_AUDIT_CMD: slowApproveCmd }),
        runAsyncGov(pmArgs, { OC_GOVERNOR_AUDIT_CMD: slowApproveCmd }),
      ])
      assert.equal(resA.status, 0, `resA failed: ${resA.stderr}`)
      assert.equal(resB.status, 0, `resB failed: ${resB.stderr}`)
      const totalModelCalls = readFileSync(concCallsLog, 'utf8')
        .split('\n')
        .filter((l) => l.trim() === 'call').length
      assert.equal(totalModelCalls, 1, '[P1-13] concurrent premerge-ddl-audit MUST invoke model exactly once')
      const statuses = [JSON.parse(resA.stdout).status, JSON.parse(resB.stdout).status].sort()
      assert.deepEqual(statuses, ['approved', 'voucher_reused'])

      // Direct agent-audit-approval.sh call on same converged_approved branch+digests hits cachedApproved: true with 0 model calls!
      const spyDirect = path.join(tmp, 'spy-direct-approved.flag')
      const cachedApproveRes = runBash(
        AUDIT_SH,
        [
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--branch',
          'feat/p1-13-concurrent',
          '--sha',
          concSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--files-json',
          JSON.stringify([concMigRel]),
          '--gov-root',
          govRoot,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_CMD: `touch "${spyDirect}"; cat >/dev/null; exit 1`,
        },
      )
      assert.equal(cachedApproveRes.status, 0, cachedApproveRes.stderr)
      const cachedApproveDoc = JSON.parse(cachedApproveRes.stdout)
      assert.equal(cachedApproveDoc.verdict, 'approve')
      assert.equal(cachedApproveDoc.cachedApproved, true)
      assert.equal(existsSync(spyDirect), false, '[P1-13] converged_approved MUST short-circuit with 0 model calls')

      // ── 3. [P1-17] Stale .tmp.* GC + pre-write <=256KiB bounding + unrelated corrupt/oversized ledger non-contagion + reset-audit-convergence recovery!
      const staleTmpPath = path.join(convDir, '.conv-0123456789abcdef.json.tmp.54321.deadbeefcafe')
      writeFileSync(staleTmpPath, '{"interrupted":true', { mode: 0o644 })
      chmodSync(staleTmpPath, 0o644)
      const oldTime = new Date(Date.now() - 600 * 1000)
      utimesSync(staleTmpPath, oldTime, oldTime)

      // 1. Healthy branch feat/p1-17-healthy with huge (>600KiB) 79-blocker auditor output:
      //  - stale .tmp.* is unlinked without tamper false-positive
      //  - huge auditor blockers payload trims verbose text per item WITHOUT dropping a single blocker ID (B1..B79 all conserved!)
      //  - persisted ledger stays strictly <= 256KiB!
      git(['checkout', '-b', 'feat/p1-17-healthy', baseSha])
      const healthyMig = 'packages/commercial/src/db/migrations/20261210124500_healthy.sql'
      mkdirSync(path.join(repoDir, path.dirname(healthyMig)), { recursive: true })
      writeFileSync(path.join(repoDir, healthyMig), 'DROP TABLE IF EXISTS healthy_obsolete;\n')
      git(['add', healthyMig])
      git(['commit', '-m', 'feat(db): p1-17 healthy branch'])
      const healthySha = git(['rev-parse', 'HEAD'])

      const hugeAuditScript = path.join(tmp, 'emit-huge-reject.py')
      writeFileSync(
        hugeAuditScript,
        [
          'import json, sys',
          'sys.stdin.read()',
          'blockers = [{"id": f"B{i}", "file": "a.sql", "issue": "I" * 4000, "fix": "F" * 4000} for i in range(1, 80)]',
          'print(json.dumps({"verdict": "reject", "summary": "huge blockers list", "reason": "R" * 5000, "riskLevel": "high", "blockers": blockers}))',
        ].join('\n'),
      )

      const healthyRes = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/p1-17-healthy',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          healthySha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
        ],
        { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: `python3 "${hugeAuditScript}"` },
      )
      assert.equal(healthyRes.status, 1)
      const healthyDoc = JSON.parse(healthyRes.stdout)
      assert.equal(healthyDoc.status, 'rejected', `[P1-17] huge reject output must persist cleanly: ${healthyRes.stdout}`)
      assert.equal(existsSync(staleTmpPath), false, '[P1-17] stale >300s .tmp.* file MUST be garbage-collected')
      const persistedHealthyLedger = path.join(convDir, `${healthyDoc.convergenceId}.json`)
      assert.ok(
        statSync(persistedHealthyLedger).size <= 256 * 1024,
        `[P1-17] persisted ledger MUST be <= 256KiB (got ${statSync(persistedHealthyLedger).size})`,
      )
      const persistedHealthyJson = JSON.parse(readFileSync(persistedHealthyLedger, 'utf8'))
      assert.equal(
        persistedHealthyJson.blockers.length,
        79,
        '[B16] size limiter MUST conserve 100% of frozen blocker IDs (B1..B79) without truncating list length',
      )
      assert.equal(persistedHealthyJson.round1.blockers.length, 79)

      // 2. [N02] Oversized (>256KiB) corrupt active ledger MUST fail closed across ALL branches
      //    (never trusting unverified identity fields inside a signature-failed / corrupted record!)
      const brokenConvId = 'conv-deadbeefcafebabe'
      const brokenConvPath = path.join(convDir, `${brokenConvId}.json`)
      writeFileSync(
        brokenConvPath,
        `{"schemaVersion":1,"id":"${brokenConvId}","branch":"feat/broken-other","padding":"${'X'.repeat(300 * 1024)}"`,
        { mode: 0o644 },
      )
      chmodSync(brokenConvPath, 0o644)

      for (const testBr of ['feat/p1-17-healthy', 'feat/broken-other']) {
        const brokenRes = runBash(
          GOVERNOR_SH,
          [
            'premerge-ddl-audit',
            '--branch',
            testBr,
            '--target-branch',
            'feat/v5-aurora-rewrite',
            '--sha',
            healthySha,
            '--base-ref',
            baseSha,
            '--repo-root',
            repoDir,
          ],
          { ...baseEnv, OC_GOVERNOR_AUDIT_CMD: `python3 "${hugeAuditScript}"` },
        )
        assert.equal(brokenRes.status, 1)
        assert.equal(
          JSON.parse(brokenRes.stdout).code,
          'AUDIT_CONVERGENCE_TAMPERED',
          `[N02] corrupt active ledger must fail closed for ${testBr} without trusting unverified JSON fields`,
        )
      }

      // Operator runs reset-audit-convergence on the >256KiB corrupt ledger -> succeeds cleanly!
      const recoverReset = runBash(
        GOVERNOR_SH,
        [
          'reset-audit-convergence',
          '--id',
          brokenConvId,
          '--reason',
          'Operator recovering oversized corrupt convergence ledger',
        ],
        baseEnv,
      )
      assert.equal(recoverReset.status, 0, `[P1-17] reset-audit-convergence failed on oversized corrupt file: ${recoverReset.stderr}`)
      const recoverDoc = JSON.parse(recoverReset.stdout)
      assert.equal(recoverDoc.ok, true)
      assert.equal(recoverDoc.previousStatus, 'corrupt_or_oversized')
      assert.equal(existsSync(brokenConvPath), false)
      assert.equal(existsSync(path.join(convDir, recoverDoc.archivedFile)), true)

      const listAllAfterRecover = runBash(GOVERNOR_SH, ['list-audit-convergence', '--status', 'all'], baseEnv)
      assert.equal(listAllAfterRecover.status, 0, listAllAfterRecover.stderr)

      // 3. [N01] Pure-DDL converged_approved cache MUST NEVER auto-approve a joint ddl+billing request!
      git(['checkout', '-b', 'feat/n01-pure-ddl-vs-billing', baseSha])
      const n01Sql = 'packages/commercial/src/db/migrations/20261210125500_n01.sql'
      const n01Billing = 'packages/commercial/src/billing/ledger.ts'
      mkdirSync(path.join(repoDir, path.dirname(n01Sql)), { recursive: true })
      mkdirSync(path.join(repoDir, path.dirname(n01Billing)), { recursive: true })
      writeFileSync(path.join(repoDir, n01Sql), 'DROP TABLE IF EXISTS n01_temp_table;\n')
      git(['add', n01Sql])
      git(['commit', '-m', 'feat(db): pure ddl approved first'])
      const n01DdlSha = git(['rev-parse', 'HEAD'])

      const approveOnceRes = runBash(
        GOVERNOR_SH,
        [
          'premerge-ddl-audit',
          '--branch',
          'feat/n01-pure-ddl-vs-billing',
          '--target-branch',
          'feat/v5-aurora-rewrite',
          '--sha',
          n01DdlSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_AUDIT_CMD: `printf '%s\\n' '{"verdict":"approve","summary":"pure DDL approved","reason":"safe drop","riskLevel":"low","blockers":[]}'`,
        },
      )
      assert.equal(approveOnceRes.status, 0, approveOnceRes.stderr)

      writeFileSync(path.join(repoDir, n01Billing), 'export const PRICE_MULTIPLIER = 0;\n')
      git(['add', n01Billing])
      git(['commit', '-m', 'feat(billing): add strict billing change alongside approved SQL'])
      const n01JointSha = git(['rev-parse', 'HEAD'])

      const jointAuditCalls = path.join(tmp, 'n01-joint-calls.log')
      const jointRes = runBash(
        GOVERNOR_SH,
        [
          'auto-audit-approval',
          '--id',
          `gov-ddl-billing-${n01JointSha.slice(0, 12)}`,
          '--kind',
          'blast_voucher',
          '--code',
          'DESTRUCTIVE_DDL_LOCKED',
          '--classification',
          'human_review_required',
          '--risk-category',
          'billing_change',
          '--branch',
          'feat/n01-pure-ddl-vs-billing',
          '--sha',
          n01JointSha,
          '--base-ref',
          baseSha,
          '--repo-root',
          repoDir,
          '--scope',
          'ddl+billing',
          '--files-json',
          JSON.stringify([n01Sql, n01Billing]),
        ],
        {
          ...baseEnv,
          OC_GOVERNOR_STRICT_BILLING_LOCK: '1',
          OC_GOVERNOR_AUDIT_CMD: `printf 'called\\n' >> "${jointAuditCalls}" && printf '%s\\n' '{"verdict":"reject","summary":"joint billing change rejected","reason":"unauthorized zero price multiplier","riskLevel":"high"}'`,
        },
      )
      assert.equal(jointRes.status, 1, '[N01] joint ddl+billing request MUST NOT short-circuit via pure-DDL converged_approved cache!')
      assert.equal(existsSync(jointAuditCalls), true, '[N01] auditor model MUST be invoked for joint ddl+billing scope!')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
